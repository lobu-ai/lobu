import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import type { ToolErrorCode } from '@lobu/core/connector-query-errors';

const MAX_RESULT_BYTES = 1_048_576;
const MAX_REQUEST_BYTES = 1_048_576;
export const INTERNAL_SQLITE_QUERY_ARG = '--internal-sqlite-query';
let packagedChildArgs: string[] | undefined;

export function configurePackagedSqliteChild(args: string[]): void {
  packagedChildArgs = args;
}

export function runPackagedSqliteChild(): void {
  sqliteQueryChild(createRequire(import.meta.url), MAX_RESULT_BYTES);
}

type SqliteValue = string | number | null;
type QueryResult = Record<string, unknown> & {
  columns: string[];
  rows: SqliteValue[][];
  truncated: boolean;
  truncated_reason?: 'max_rows' | 'max_bytes';
  elapsed_ms: number;
};

type SqliteQuery = {
  path: string;
  sql: string;
  params: SqliteValue[];
  maxRows: number;
};

type ChildFailure = 'VALIDATION' | 'NOT_FOUND' | 'PERMISSION' | 'ACTION_FAILED';
type ChildResponse = { output: QueryResult } | { code: ChildFailure; message: string };

export class SqliteQueryError extends Error {
  constructor(readonly code: ToolErrorCode, message: string) {
    super(message);
  }
}

// The worker still uses Node declarations that predate node:sqlite. Keep
// the declaration of the child runtime's SQLite surface local to that seam.
interface NativeSqlite {
  constants: Record<string, number>;
  DatabaseSync: new (path: string, options: {
    readOnly: true;
    allowExtension: false;
    enableDefensive: true;
  }) => NativeDatabase;
}

interface NativeDatabase {
  isOpen: boolean;
  close(): void;
  location(): string | null;
  limits: { attach: number; length: number; variableNumber: number };
  exec(sql: string): void;
  setAuthorizer(authorize: (action: number, first: string | null, second: string | null, schema: string | null) => number): void;
  prepare(sql: string): {
    sourceSQL: string;
    setReadBigInts(enabled: boolean): void;
    setReturnArrays(enabled: boolean): void;
    columns(): Array<{ name: string }>;
    iterate(...params: SqliteValue[]): Iterable<Array<SqliteValue | bigint | Uint8Array>>;
  };
}

// This function runs in an isolated subprocess. It receives only one bound path
// and a query over stdin. Keep its dependencies local to the child.
function sqliteQueryChild(load: NodeRequire, maxBytes: number): void {
  const fs = load('node:fs') as typeof import('node:fs');
  const sqlite = load('node:sqlite') as NativeSqlite;
  const c = sqlite.constants;
  const start = performance.now();
  let input: SqliteQuery;
  let db: NativeDatabase | undefined;
  let fd: number | undefined;
  let response: ChildResponse;
  let phase: 'open' | 'query' = 'open';
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8')) as SqliteQuery;
    if (fs.realpathSync(input.path) !== input.path) {
      process.stdout.write(JSON.stringify({ code: 'PERMISSION', message: 'The bound SQLite path no longer resolves to itself.' }));
      return;
    }

    fd = fs.openSync(input.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile()) {
      process.stdout.write(JSON.stringify({ code: 'VALIDATION', message: 'The bound SQLite path must be a regular file.' }));
      return;
    }
    db = new sqlite.DatabaseSync(input.path, {
      readOnly: true,
      allowExtension: false,
      enableDefensive: true,
    });
    // SQLite reports its resolved path. Compare that and the file identity
    // before allowing a read, including if an ancestor was replaced during open.
    const after = fs.statSync(input.path, { bigint: true });
    if (db.location() !== input.path || fs.realpathSync(input.path) !== input.path ||
        before.dev !== after.dev || before.ino !== after.ino) {
      process.stdout.write(JSON.stringify({ code: 'PERMISSION', message: 'The bound SQLite file changed while opening.' }));
      return;
    }

    db.limits.attach = 0;
    db.limits.variableNumber = 100;
    // Bound values SQLite materializes even before the JSON payload cap applies.
    db.limits.length = 8 * maxBytes;
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
    db.setAuthorizer((action, _table, arg, schema) => {
      if (action === c.SQLITE_READ) return schema === 'main' ? c.SQLITE_OK : c.SQLITE_DENY;
      if (action === c.SQLITE_FUNCTION) return arg === 'load_extension' ? c.SQLITE_DENY : c.SQLITE_OK;
      return action === c.SQLITE_SELECT || action === c.SQLITE_RECURSIVE ? c.SQLITE_OK : c.SQLITE_DENY;
    });
    phase = 'query';
    const statement = db.prepare(input.sql);
    // sourceSQL uses SQLite's statement boundary. Allow trailing whitespace
    // and comments or a terminator already consumed by SQLite.
    const trailingSql = input.sql.slice(statement.sourceSQL.length)
      .replace(/^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/, '');
    if (trailingSql.length) {
      process.stdout.write(JSON.stringify({ code: 'VALIDATION', message: 'Only one read-only SQLite statement may be submitted.' }));
      return;
    }
    statement.setReadBigInts(true);
    statement.setReturnArrays(true);
    const columns = statement.columns().map((column) => column.name);
    const rows: SqliteValue[][] = [];
    // Reserve space for the enclosing object and its status fields.
    let bytes = Buffer.byteLength(JSON.stringify(columns)) + 256;
    let truncatedReason: QueryResult['truncated_reason'];
    for (const raw of statement.iterate(...input.params)) {
      if (rows.length === input.maxRows) {
        truncatedReason = 'max_rows';
        break;
      }
      const row = raw.map((value) => {
        if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
        if (typeof value !== 'bigint') return value;
        const n = Number(value);
        return Number.isSafeInteger(n) ? n : value.toString();
      });
      bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (bytes > maxBytes) {
        truncatedReason = 'max_bytes';
        break;
      }
      rows.push(row);
    }
    response = { output: {
      columns, rows,
      truncated: truncatedReason !== undefined,
      ...(truncatedReason && { truncated_reason: truncatedReason }),
      elapsed_ms: Math.round(performance.now() - start),
    } };
  } catch (err) {
    const { code, errcode } = err as { code?: string; errcode?: number };
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      response = { code: 'NOT_FOUND', message: 'The bound SQLite file does not exist.' };
    } else if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP' || code === 'ERR_ACCESS_DENIED') {
      response = { code: 'PERMISSION', message: 'The device could not read the bound SQLite file. Check file permissions and macOS privacy settings.' };
    } else if (phase === 'query' && errcode === 18) {
      response = { code: 'VALIDATION', message: 'SQLite exceeded the value-size limit. Select smaller values.' };
    } else if (phase === 'query') {
      response = { code: 'VALIDATION', message: 'SQLite could not execute the read-only query. Check the SQL, tables, and bound parameters.' };
    } else {
      response = { code: 'ACTION_FAILED', message: 'The bound file could not be opened as a SQLite database.' };
    }
  } finally {
    if (db?.isOpen) db.close();
    if (fd !== undefined) fs.closeSync(fd);
  }
  process.stdout.write(JSON.stringify(response));
}

function validateQuery(input: Record<string, unknown>, config: Record<string, unknown>) {
  const { path } = config;
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) {
    throw new SqliteQueryError('VALIDATION', 'Bind this connection to a canonical absolute SQLite path.');
  }
  if (Object.keys(input).some((key) => !['sql', 'params', 'max_rows', 'timeout_ms'].includes(key))) {
    throw new SqliteQueryError('VALIDATION', 'Use sql, params, max_rows, or timeout_ms as SQLite query inputs.');
  }
  const { sql, params = [], max_rows: maxRows = 1000, timeout_ms: timeoutMs = 10_000 } = input;
  if (typeof sql !== 'string' || !sql.trim() || sql.length > 20_000 || sql.includes('\0')) {
    throw new SqliteQueryError('VALIDATION', 'Provide a SQLite statement of at most 20,000 characters.');
  }
  if (!Array.isArray(params) || params.length > 100 || !params.every((v) =>
    v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)))) {
    throw new SqliteQueryError('VALIDATION', 'Provide up to 100 positional parameters as strings, finite numbers, or null.');
  }
  if (typeof maxRows !== 'number' || !Number.isInteger(maxRows) || maxRows < 1 || maxRows > 5000) {
    throw new SqliteQueryError('VALIDATION', 'max_rows must be an integer between 1 and 5000.');
  }
  if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 25_000) {
    throw new SqliteQueryError('VALIDATION', 'timeout_ms must be an integer between 100 and 25000.');
  }
  const request: SqliteQuery = { path, sql, params, maxRows };
  const payload = JSON.stringify(request);
  if (Buffer.byteLength(payload) > MAX_REQUEST_BYTES) {
    throw new SqliteQueryError('VALIDATION', 'SQLite query inputs exceed 1 MiB.');
  }
  return { payload, timeoutMs };
}

export async function runSqliteBuiltin(
  input: Record<string, unknown>,
  config: Record<string, unknown>,
  shutdownSignal?: AbortSignal,
): Promise<QueryResult> {
  const { payload, timeoutMs } = validateQuery(input, config);
  const signal = shutdownSignal
    ? AbortSignal.any([shutdownSignal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  const childArgs = packagedChildArgs ?? [
    '--input-type=commonjs',
    '-e', '(' + sqliteQueryChild.toString() + ')(require, ' + MAX_RESULT_BYTES + ')',
  ];
  const child = spawn(process.execPath, childArgs, {
    env: {}, stdio: ['pipe', 'pipe', 'ignore'], signal, killSignal: 'SIGKILL',
  });
  // A child can exit or be killed before it has consumed stdin.
  child.stdin.on('error', () => {});
  child.stdin.end(payload);
  return await new Promise<QueryResult>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    child.on('error', () => {
      reject(new SqliteQueryError(
        signal.aborted ? 'UPSTREAM_TIMEOUT' : 'ACTION_FAILED',
        signal.aborted ? 'The device SQLite query stopped before it returned.' : 'Unable to start the SQLite query process.',
      ));
    });
    child.stdout.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > MAX_RESULT_BYTES) {
        child.kill('SIGKILL');
        reject(new SqliteQueryError('VALIDATION', 'The SQLite result exceeded 1 MiB.'));
      } else {
        chunks.push(chunk);
      }
    });
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new SqliteQueryError('ACTION_FAILED', 'The SQLite query process exited without a result.'));
        return;
      }
      try {
        const response = JSON.parse(Buffer.concat(chunks).toString()) as ChildResponse;
        if ('output' in response) resolve(response.output);
        else reject(new SqliteQueryError(response.code, response.message));
      } catch {
        reject(new SqliteQueryError('ACTION_FAILED', 'The SQLite query process returned an invalid result.'));
      }
    });
  });
}
