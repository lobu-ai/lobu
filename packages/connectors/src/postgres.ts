/**
 * PostgreSQL Connector (V1 runtime)
 *
 * Brings a user's own Postgres database in as memory. A `query` feed runs a
 * user-authored read-only SELECT on a schedule and emits one event per row.
 *
 * Design (see plan §A):
 *  - Auth is `env_keys` with a single `DATABASE_URL` secret → `ctx.config.DATABASE_URL`.
 *  - The user writes a BARE base SELECT (no WHERE-cursor / ORDER BY / LIMIT). The
 *    connector structurally checks it (single statement, leading SELECT/WITH, no
 *    top-level LIMIT/OFFSET, no positional/named params — the read-only tx is the
 *    real write seal) and WRAPS it — never string-substitutes a cursor — with a
 *    keyset compound-cursor predicate so incremental sync is correct across
 *    equal-cursor ties:
 *      SELECT * FROM (<base>) q
 *      WHERE (q.cur > $1 OR (q.cur = $1 AND q.pk > $2))
 *      ORDER BY q.cur, q.pk LIMIT $3
 *  - Cursor/pk column TYPES are introspected via a `LIMIT 0` probe so the
 *    checkpoint value (round-tripped through jsonb as a string) is re-cast to the
 *    right Postgres type — timestamptz / bigint / uuid all survive.
 *  - origin_id = "<feed>:<pk>" so two feeds on one connection never collide, and
 *    re-emitting a row supersedes (events ingestion dedupes by origin_id).
 *
 * Trust model (plan §G): the connector runs only on the isolate lane, so every
 * socket is dialled by the HOST (`socketOpen`) through the one egress transport
 * after resolving the DATABASE_URL host and applying `LOBU_DB_EGRESS_POLICY`
 * to every address. Under the default `allow-private` (first-party /
 * operator-set URL) private IPs are allowed — the dogfood reaches Lobu's own
 * private PG — and only metadata/link-local space is refused. Under
 * `block-private` (injected by the server in cloud mode) every non-public host
 * is refused and the socket is pinned to the validated address, so the driver
 * never re-resolves DNS (rebind TOCTOU closed). What the connector itself owns
 * is the TLS half (openGuardedPool → db-egress-guard): forced TLS under
 * block-private, and a refusal of verify-* URLs the lane cannot honour. A
 * per-org destination allowlist is a deferred enterprise policy layer — see
 * db-egress-guard's module header.
 */

import {
  ConnectorRuntime,
  type EventEnvelope,
  type FeedReadContext,
  type FeedReadResult,
  type QueryContext,
  type QueryResult,
  type RuntimeConnectorDefinition,
  type SyncContext,
  type SyncResult,
} from '@lobu/connector-sdk';
import postgres from 'postgres';
import { readEgressPolicy, requestedTlsMode, requiredTlsMode } from './db-egress-guard.js';

interface PgQueryConfig {
  /** ONE read-only base SELECT. No WHERE-cursor / ORDER BY / top-level LIMIT — the connector wraps it. */
  query: string;
  /** Result column → EventEnvelope.origin_id (combined with the feed key). Must be a simple identifier. */
  primary_key: string;
  /** Monotonic result column for the incremental watermark. Required in V1 (strictly-incremental only). */
  cursor_column: string;
  /** Optional column → event-field overrides. Result columns named like the fields auto-map. */
  mapping?: {
    title?: string;
    author_name?: string;
    occurred_at?: string;
    payload_text?: string;
    source_url?: string;
  };
  /** Hard cap on rows pulled per sync run. Default 5000. */
  max_rows_per_sync?: number;
  /** Per-query timeout in ms. Default 30000. */
  statement_timeout_ms?: number;
}

interface PgCheckpoint {
  /** Native PostgreSQL text for the last cursor, preserving timestamp microseconds. */
  last_cursor?: string;
  /** Native PostgreSQL text for the last primary-key value. */
  last_pk?: string;
}

const configSchema = {
  type: 'object',
  required: ['query', 'primary_key', 'cursor_column'],
  properties: {
    query: {
      type: 'string',
      description:
        'A read-only base SELECT. Do NOT add a WHERE on the cursor, an ORDER BY, or a LIMIT — the connector adds keyset pagination automatically. Alias mixed-case columns to simple names, and give every output column a distinct name (duplicate names collapse in the row object).',
    },
    primary_key: {
      type: 'string',
      description: 'Result column that uniquely identifies a row (becomes the event origin id).',
    },
    cursor_column: {
      type: 'string',
      description:
        'A monotonically non-decreasing, NOT NULL result column (e.g. created_at, id) used as the incremental watermark. It also dates each row when it is a date; with an id cursor, map occurred_at to a date column.',
    },
    mapping: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        author_name: { type: 'string' },
        occurred_at: { type: 'string' },
        payload_text: { type: 'string' },
        source_url: { type: 'string' },
      },
    },
    max_rows_per_sync: { type: 'integer', minimum: 1, maximum: 50000, default: 5000 },
    statement_timeout_ms: { type: 'integer', minimum: 1000, maximum: 600000, default: 30000 },
  },
};

/**
 * Postgres type OID → `cast` (SQL cast we re-apply to a string-bound checkpoint
 * value) and `display` (human type name surfaced on query() columns). The two
 * diverge for the integer/bool OIDs — `::int8` is the cast syntax, `bigint` is
 * the name — so the display column matches query_sql's PG_OID_TYPE_MAP rather
 * than leaking cast aliases (int8/int4/bool) to callers.
 */
const PG_OID: Record<number, { cast: string; display: string }> = {
  1184: { cast: 'timestamptz', display: 'timestamptz' },
  1114: { cast: 'timestamp', display: 'timestamp' },
  1082: { cast: 'date', display: 'date' },
  1083: { cast: 'time', display: 'time' },
  1186: { cast: 'interval', display: 'interval' },
  20: { cast: 'int8', display: 'bigint' },
  23: { cast: 'int4', display: 'integer' },
  21: { cast: 'int2', display: 'smallint' },
  26: { cast: 'oid', display: 'oid' },
  1700: { cast: 'numeric', display: 'numeric' },
  700: { cast: 'float4', display: 'float4' },
  701: { cast: 'float8', display: 'float8' },
  25: { cast: 'text', display: 'text' },
  1043: { cast: 'varchar', display: 'varchar' },
  1042: { cast: 'bpchar', display: 'bpchar' },
  19: { cast: 'name', display: 'name' },
  2950: { cast: 'uuid', display: 'uuid' },
  16: { cast: 'bool', display: 'boolean' },
  17: { cast: 'bytea', display: 'bytea' },
  114: { cast: 'json', display: 'json' },
  3802: { cast: 'jsonb', display: 'jsonb' },
};

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_$]*$/;

function assertIdentifier(value: string, label: string): string {
  if (!IDENT_RE.test(value)) {
    throw new Error(
      `${label} must be a simple identifier (got "${value}"). Alias mixed-case/expression columns to a simple name in your SELECT.`,
    );
  }
  return value;
}

/** Double embedded quotes so a probed column name is safe inside `q."…"`. */
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Escape LIKE/ILIKE wildcards so a user search term matches literally — the
 * default Postgres escape char is backslash, so `\%` / `\_` / `\\` are literals.
 */
function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Opening `$$` / `$tag$` of a dollar-quoted string, matched at `lastIndex`. */
const DOLLAR_QUOTE_RE = /\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/y;

/**
 * Blank out string literals, quoted identifiers, dollar-quoted strings and
 * comments (same length, so positions survive) so the structural checks only
 * see executable tokens — a `';'`, `':name'`, `'$1'` or `"limit"` inside a
 * literal must never trip them. Unterminated literals/comments mask to the end;
 * Postgres reports those itself.
 */
function executableSql(sql: string): string {
  const n = sql.length;
  let result = '';
  let i = 0;
  while (i < n) {
    const start = i;
    const c = sql[i];
    if (c === "'" || c === '"') {
      // E'…' strings escape with backslash; plain ones only double the quote.
      const backslashEscapes =
        c === "'" &&
        /[eE]/.test(sql[i - 1] ?? '') &&
        !/[A-Za-z0-9_$]/.test(sql[i - 2] ?? '');
      i++;
      while (i < n) {
        if (backslashEscapes && sql[i] === '\\') {
          i += 2;
          continue;
        }
        if (sql[i++] === c) {
          if (sql[i] !== c) break;
          i++;
        }
      }
    } else if (c === '$' && !/[A-Za-z0-9_$]/.test(sql[i - 1] ?? '')) {
      DOLLAR_QUOTE_RE.lastIndex = i;
      const delimiter = DOLLAR_QUOTE_RE.exec(sql)?.[0];
      if (!delimiter) {
        result += c;
        i++;
        continue;
      }
      const end = sql.indexOf(delimiter, i + delimiter.length);
      i = end < 0 ? n : end + delimiter.length;
    } else if (c === '-' && sql[i + 1] === '-') {
      while (i < n && sql[i] !== '\n') i++;
    } else if (c === '/' && sql[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
    } else {
      result += c;
      i++;
      continue;
    }
    result += ' '.repeat(Math.min(i, n) - start);
  }
  return result;
}

/**
 * True if `sql` (already masked by executableSql) has a LIMIT/OFFSET keyword
 * at paren-depth 0. An inner LIMIT inside a subquery sits at depth > 0 and is
 * allowed.
 */
function hasTopLevelLimitOrOffset(sql: string): boolean {
  let depth = 0;
  for (const [token] of sql.matchAll(/[A-Za-z_][A-Za-z0-9_$]*|[()]/g)) {
    if (token === '(') {
      depth++;
    } else if (token === ')') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && /^(limit|offset)$/i.test(token)) {
      return true;
    }
  }
  return false;
}

function queryValidationError(message: string) {
  return Object.assign(new Error(message), { status: 400 });
}

/**
 * Shared read-only gate for both the memory feed (sync) and live query(). It is
 * a structural check, NOT a SQL parser: the HARD write seal is the read-only
 * transaction (`SET TRANSACTION READ ONLY`), which rejects every write — incl. a
 * data-modifying CTE — at execution; and the connector always runs the query as
 * `SELECT * FROM (<sql>) q …`, so a top-level data-modifying CTE is also a syntax
 * error (Postgres forbids it inside a subquery). So this only enforces what makes
 * the wrap valid and the cursor correct:
 *  - one statement (no embedded `;`), no bind params (the connector binds its own);
 *  - it reads (`SELECT`, or `WITH … SELECT`, or a parenthesized select) — not a
 *    leading `SET`/`CALL`/`DO`/DDL that a read-only tx would still happily run;
 *  - for a stored feed query, no TOP-level LIMIT/OFFSET: sync wraps it in a
 *    keyset cursor, and a capped base would return the same rows forever. A live
 *    query() may cap itself — the wrap makes its LIMIT an inner one, so the caller's
 *    LIMIT bounds the population that the outer page and count run over.
 *
 * Deliberately no AST parser: a Postgres-grammar parser lags real Postgres and
 * would false-reject valid SQL (FTS `@@`, jsonpath, `GROUPING SETS`, …) while
 * adding nothing the read-only transaction doesn't already guarantee.
 */
function validateReadOnlySelect(raw: string, { allowTopLevelLimit = false } = {}): string {
  const stripped = raw.trim().replace(/;\s*$/, '');
  if (!stripped) throw queryValidationError('query is empty');
  const executable = executableSql(stripped);
  if (executable.includes(';')) {
    throw queryValidationError('query must be a single statement (no embedded ";").');
  }
  if (/\$\d/.test(executable) || /(^|[^:]):[A-Za-z_]/.test(executable)) {
    throw queryValidationError('query must not contain bind parameters ($1, :name).');
  }
  // Allow a leading "(" for "(SELECT …) UNION …" / parenthesized selects.
  const head = executable.replace(/^\s*\(+\s*/, '').trimStart();
  if (!/^(select|with)\b/i.test(head)) {
    throw queryValidationError('query must be a single read-only SELECT (or WITH … SELECT).');
  }
  if (!allowTopLevelLimit && hasTopLevelLimitOrOffset(executable)) {
    throw queryValidationError(
      'a feed query must not include a top-level LIMIT/OFFSET — sync adds keyset pagination automatically (an inner LIMIT inside a subquery is fine).',
    );
  }
  return stripped;
}

/** postgres.js client options shared by sync() and query(): a tiny capped pool
 *  that never prepares (so `.unsafe` simple-protocol queries work) and swallows
 *  NOTICEs so a connection string can never reach a log line. */
const POOL_OPTS = {
  max: 2,
  idle_timeout: 5,
  connect_timeout: 15,
  prepare: false,
  onnotice: () => {},
} as const;

/**
 * The TLS half of DB egress, applied before any socket opens on sync(),
 * query(), and direct feed reads. The server injects `block-private` under
 * cloud mode; everything else defaults to trusted `allow-private`.
 *
 * The ADDRESS half is the host's job, not ours: the connector runs only on the
 * isolate lane, where the guest cannot resolve a name, and `socketOpen`
 * (`connector-worker/src/executor/isolate.ts`) resolves once through the one
 * egress transport, applies the policy and the operator's exemptions to every
 * resolved address, and dials the address it validated. The TLS half is NOT
 * the host's job: nothing on the wire tells `socketOpen` whether this
 * connection must be encrypted, and postgres.js only upgrades when the pool
 * was given `ssl`. So block-private resolves `requiredTlsMode` here and passes
 * it through, after POOL_OPTS so nothing can shadow it — without this the
 * cloud lane would send credentials in cleartext.
 *
 * What the lane CANNOT do yet is verify the chain on the tenant's behalf:
 * postgres.js's WinterCG polyfill upgrades with `startTls({ servername })`,
 * dropping `rejectUnauthorized` and `ca`, so the host learns the SNI name and
 * nothing else — it encrypts at the libpq `require` floor. A `verify-ca` /
 * `verify-full` (or `sslrootcert=system`) URL would therefore connect
 * unverified while reading as verified, the silent downgrade
 * `requiredTlsMode` exists to prevent. Those modes fail closed here, under
 * every egress policy, until the trust decision can ride the upgrade.
 */
function openGuardedPool(connectionString: string, config: Record<string, unknown>): postgres.Sql {
  const requested = requestedTlsMode(connectionString);
  if (requested === 'verify-ca' || requested === 'verify-full') {
    throw new Error(
      `DATABASE_URL asks for sslmode=${requested}, but this execution lane cannot verify server certificates yet: its TLS upgrade carries only the server name, so the session would be encrypted but unverified. Use sslmode=require (encrypted, unverified) until certificate verification lands on the isolate lane.`,
    );
  }
  const policy = readEgressPolicy(config.LOBU_DB_EGRESS_POLICY);
  const ssl = policy === 'block-private' ? requiredTlsMode(connectionString) : undefined;
  return postgres(connectionString, {
    ...POOL_OPTS,
    ...(ssl ? { ssl } : {}),
  } as unknown as postgres.Options<Record<string, never>>);
}

/** Seal a transaction read-only with a statement timeout — the hard write/time
 *  boundary both sync() and query() rely on. */
async function setReadOnly(
  tx: { unsafe: (q: string) => Promise<unknown> },
  timeoutMs: number,
): Promise<void> {
  await tx.unsafe('SET TRANSACTION READ ONLY');
  await tx.unsafe(`SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}`);
}

function toDate(v: unknown): Date | null {
  if (v instanceof Date) return v;
  if (typeof v === 'number') return new Date(v);
  if (typeof v === 'string') {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/** Rows per `ctx.commit` during a sync. */
const COMMIT_ROWS = 500;

export default class PostgresConnector extends ConnectorRuntime {
  readonly definition: RuntimeConnectorDefinition = {
    key: 'postgres',
    name: 'PostgreSQL',
    description:
      'Bring your own PostgreSQL database as memory, read a configured feed directly, or run governed connection-level SQL.',
    version: '1.1.1',
    queryCapabilities: { exactMatch: true, verbatimExactMatch: true, exactMatchAny: true, selection: true },
    faviconDomain: 'postgresql.org',
    authSchema: {
      methods: [
        {
          type: 'env_keys',
          required: true,
          scope: 'connection',
          fields: [
            {
              key: 'DATABASE_URL',
              label: 'PostgreSQL connection string',
              description: 'postgres://user:pass@host:5432/db — use a least-privilege READ-ONLY role.',
              secret: true,
              required: true,
            },
          ],
        },
      ],
    },
    feeds: {
      query: {
        key: 'query',
        name: 'SQL Query',
        description:
          'A read-only SELECT that can sync rows into memory and be read directly without copying.',
        sync: (ctx) => this.syncFeed(ctx),
        read: (ctx) => this.readFeed(ctx),
        // Every instance carries a required user-authored query, so it cannot be auto-wired.
        userManaged: true,
        configSchema,
        displayNameTemplate: '{name}',
        eventKinds: {
          row: {
            description: 'A row returned by the configured SQL query.',
          },
        },
      },
    },
  };

  private async syncFeed(ctx: SyncContext): Promise<SyncResult> {
    const connectionString = ctx.config.DATABASE_URL as string | undefined;
    if (!connectionString) {
      throw new Error('DATABASE_URL is required');
    }
    const config = ctx.config as unknown as PgQueryConfig;

    const baseSql = validateReadOnlySelect(config.query);
    const cursorCol = assertIdentifier(config.cursor_column, 'cursor_column');
    const pkCol = assertIdentifier(config.primary_key, 'primary_key');
    const limit = Math.min(Math.max(config.max_rows_per_sync ?? 5000, 1), 50000);
    const timeoutMs = Math.min(Math.max(config.statement_timeout_ms ?? 30000, 1000), 600000);

    const checkpoint = (ctx.checkpoint as PgCheckpoint | null) ?? {};

    const sql = openGuardedPool(connectionString, ctx.config as Record<string, unknown>);

    try {
      // Everything runs inside ONE read-only transaction — the probe included —
      // so even a crafted query (e.g. a data-modifying CTE that slipped past
      // validation) cannot write while we introspect or read.
      const rows = await sql.begin(async (tx) => {
        await setReadOnly(tx, timeoutMs);

        // 1. Probe column types so the string-serialized checkpoint can be re-cast.
        const probe = await tx.unsafe(`SELECT * FROM (\n${baseSql}\n) q LIMIT 0`);
        const cols =
          (probe as unknown as { columns?: Array<{ name: string; type: number }> }).columns ?? [];
        const colByName = new Map(cols.map((c) => [c.name, c]));
        if (cols.length > 0 && !colByName.has(cursorCol)) {
          throw new Error(`cursor_column "${cursorCol}" is not a column in the query result.`);
        }
        if (cols.length > 0 && !colByName.has(pkCol)) {
          throw new Error(`primary_key "${pkCol}" is not a column in the query result.`);
        }
        const castFor = (name: string): string => {
          const t = colByName.get(name)?.type;
          const cast = t !== undefined ? PG_OID[t]?.cast : undefined;
          return cast ? `::${cast}` : '';
        };
        const curCast = castFor(cursorCol);
        const pkCast = castFor(pkCol);
        // Bind as text before the native cast: binding directly as a timestamp
        // makes postgres.js serialize the string through Date, losing precision again.
        const curBound = curCast ? `$1::text${curCast}` : '$1';
        const pkBound = pkCast ? `$2::text${pkCast}` : '$2';

        // Keep checkpoints separate from driver-decoded payloads: Date loses
        // microseconds, which can make a capped page repeat forever. Native
        // text round-trips through the same type casts used by the predicate.
        // Choose unused aliases so source columns with these names survive.
        const checkpointAlias = (base: string): string => {
          let name = base;
          let suffix = 0;
          while (colByName.has(name)) name = `${base}_${++suffix}`;
          return name;
        };
        const cursorAlias = checkpointAlias('__lobu_checkpoint_cursor');
        const pkAlias = checkpointAlias('__lobu_checkpoint_pk');
        const colCur = `q."${cursorCol}"`;
        const colPk = `q."${pkCol}"`;
        const projection = `q.*, ${colCur}::text AS "${cursorAlias}", ${colPk}::text AS "${pkAlias}"`;

        // 2. Build the keyset-paginated query.
        const haveCursor =
          checkpoint.last_cursor !== undefined && checkpoint.last_pk !== undefined;

        let wrapped: string;
        let params: unknown[];
        if (haveCursor) {
          // security-allowed: colCur/colPk are assertIdentifier-validated + quoted;
          // the cursor/pk values are bound parameters ($1/$2/$3), not interpolated.
          wrapped =
            `SELECT ${projection} FROM (\n${baseSql}\n) q\n` +
            `WHERE (${colCur} > ${curBound} ` +
            `OR (${colCur} = ${curBound} AND ${colPk} > ${pkBound}))\n` +
            `ORDER BY ${colCur}, ${colPk} LIMIT $3`;
          params = [checkpoint.last_cursor, checkpoint.last_pk, limit];
        } else {
          wrapped = `SELECT ${projection} FROM (\n${baseSql}\n) q\nORDER BY ${colCur}, ${colPk} LIMIT $1`;
          params = [limit];
        }

        const page = await tx.unsafe(wrapped, params as never[]);
        return page.map((source) => {
          const { [cursorAlias]: cursor, [pkAlias]: pk, ...row } = source;
          return {
            row,
            checkpoint: { last_cursor: String(cursor), last_pk: String(pk) } satisfies PgCheckpoint,
          };
        });
      });

      // Namespace origin_ids by the feed INSTANCE, not the feed key: every
      // postgres feed shares feedKey 'query', so two feeds on one connection with
      // overlapping primary keys would otherwise emit the same origin_id and
      // supersede each other's events. feedId is unique per feeds row; fall back
      // to feedKey only for direct/programmatic sync calls (no feedId).
      const originPrefix = ctx.feedId != null ? String(ctx.feedId) : ctx.feedKey;

      // Map rows → events and commit them in slices, each with the keyset
      // checkpoint of its last row: that checkpoint resumes exactly after it,
      // so a run cut short keeps every slice it committed.
      for (let start = 0; start < rows.length; start += COMMIT_ROWS) {
        const slice = rows.slice(start, start + COMMIT_ROWS);
        await ctx.commit(
          slice.map(({ row }) => this.rowToEvent(originPrefix, row, config, cursorCol, pkCol)),
          slice[slice.length - 1].checkpoint
        );
      }

      return {
        // A full page means rows remain past the cursor: run again now.
        status: rows.length >= limit ? 'more' : 'complete',
        metadata: { items_found: rows.length },
      };
    } finally {
      await sql.end({ timeout: 5 });
    }
  }

  /**
   * Connection-level governed SQL read. The query is wrapped and paginated on the
   * outside, so its own ORDER BY/LIMIT/OFFSET — top-level or inner — defines the
   * population that the page, filters and total count run over.
   */
  async query(ctx: QueryContext): Promise<QueryResult> {
    const connectionString = (ctx.config as Record<string, unknown>).DATABASE_URL as
      | string
      | undefined;
    if (!connectionString) {
      throw new Error('DATABASE_URL is required');
    }
    const baseSql = validateReadOnlySelect(ctx.query, { allowTopLevelLimit: true });
    const limit =
      ctx.limit !== undefined ? Math.min(Math.max(Math.trunc(ctx.limit), 1), 5000) : 1000;
    const offset = ctx.offset !== undefined ? Math.max(Math.trunc(ctx.offset), 0) : 0;
    let orderBy = '';
    if (ctx.sort?.column) {
      const col = assertIdentifier(ctx.sort.column, 'sort.column');
      orderBy = `ORDER BY q."${col}" ${ctx.sort.order === 'desc' ? 'DESC' : 'ASC'}`;
    }
    // Real total over the whole (un-paginated) result, so the aggregator reports
    // an accurate total_count / has_more — parity with the internal query_sql
    // path. A LIMIT in baseSql caps this count along with the rows.
    const countSql = `SELECT count(*)::int AS n FROM (\n${baseSql}\n) q`;

    const sql = openGuardedPool(connectionString, ctx.config as Record<string, unknown>);
    try {
      const { data, total } = (await sql.begin(async (tx) => {
        await setReadOnly(tx, 30000);
        const params: string[] = [];
        const bind = (value: string) => { params.push(value); return `$${params.length}::text`; };
        let where = '';
        if (ctx.exactMatch) {
          const { columns, verbatim } = ctx.exactMatch;
          const values = ctx.exactMatch.values ?? [ctx.exactMatch.value];
          if (!columns.length) throw new Error('exactMatch.columns must not be empty');
          if (!values.length) throw new Error('exactMatch.values must not be empty');
          for (const column of columns) assertIdentifier(column, 'exactMatch.column');
          const projection = await tx.unsafe(`SELECT * FROM (\n${baseSql}\n) q LIMIT 0`);
          const projected = projection.columns as Array<{ name: string; type: number; parser?: { array?: boolean } }>;
          const candidates = columns.flatMap((name) => projected.filter((column) => column.name === name));
          if (!candidates.length) return { data: projection, total: 0 };
          const isScalar = (column: (typeof projected)[number]) => !column.parser?.array && column.type !== 17;
          if (!candidates.some(isScalar)) {
            throw Object.assign(new Error('Exact-match identity must be a scalar; project a text key in the source query'), { status: 400 });
          }
          // One bound array literal per comparison: a page of keys stays one statement.
          const bindArray = (items: string[]) =>
            bind(`{${items.map((item) => `"${item.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`).join(',')}}`);
          const textMatch = (ref: string) => verbatim
            ? `${ref} = ANY(${bindArray(values)}::text[])`
            : `btrim(${ref}, ${bind('\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')}) = ANY(${bindArray(values)}::text[])`;
          const numbers = values.filter((value) => Number.isFinite(Number(value)) && String(Number(value)) === value);
          const numberMatch = (ref: string, cast: string) => numbers.length
            ? `${ref} = ANY(${bindArray(numbers)}::${cast}[])` : 'FALSE';
          const cases = candidates.map((column) => {
            const ref = `q.${quoteIdent(column.name)}`;
            const jsonType = [114, 3802].includes(column.type) ? `${column.type === 114 ? 'json' : 'jsonb'}_typeof(${ref})` : undefined;
            let present = `${ref} IS NOT NULL`;
            let match: string;
            if (!isScalar(column)) {
              // Null falls through; a non-null complex key cannot use a later scalar.
              match = 'FALSE';
            } else if (jsonType) {
              // JSON decoding yields JS scalars; objects/arrays are not routing keys.
              const decoded = `(${ref} #>> '{}')`;
              // PG12+ soft conversion guards the raw cast without losing precision.
              // JS underflow is zero; overflow becomes null in isolate serialization.
              const number = `(CASE WHEN jsonb_path_query_first(to_jsonb(${decoded}), '$.double()', '{}', true) IS NOT NULL THEN ${decoded} WHEN abs(${decoded}::numeric) < 1 THEN '0' ELSE NULL END)::float8`;
              match = `CASE WHEN ${jsonType} IN ('string', 'boolean') THEN (${textMatch(decoded)}) WHEN ${jsonType} = 'number' THEN (${numberMatch(`(${number})`, 'float8')}) ELSE FALSE END`;
              present = `CASE WHEN ${jsonType} = 'number' THEN (${number}) IS NOT NULL ELSE ${jsonType} <> 'null' END`;
            } else if ([700, 701].includes(column.type)) {
              // The driver parses floats as JS numbers: 0.0000001 routes as 1e-7.
              match = numberMatch(ref, PG_OID[column.type].cast);
              present = `abs(${ref}) < 'Infinity'::float8`;
            } else if ([1082, 1114, 1184].includes(column.type)) {
              // The driver returns Date values; the isolate serializes them as ISO.
              present = `isfinite(${ref})`;
              const dateMatches = values.flatMap((value) => {
                const date = new Date(value);
                if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) return [];
                if (column.type === 1082) {
                  return value.endsWith('T00:00:00.000Z') ? [`${ref} = ${bind(value.slice(0, 10))}::date`] : [];
                }
                // Timestamp without zone is parsed in the worker's local zone.
                const key = column.type === 1114
                  ? new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, -1)
                  : value;
                const bound = `${bind(key)}::${PG_OID[column.type].cast}`;
                // Date drops source microseconds, so retain its full millisecond.
                return [`(${ref} >= ${bound} AND ${ref} < ${bound} + INTERVAL '1 millisecond')`];
              });
              match = dateMatches.length ? dateMatches.join(' OR ') : 'FALSE';
            } else {
              match = textMatch(`${ref}::text`);
            }
            return `WHEN ${present} THEN (${match})`;
          });
          where = `WHERE CASE ${cases.join(' ')} ELSE FALSE END`;
        }
        if (ctx.selection?.search || ctx.selection?.filters?.length) {
          const projection = await tx.unsafe(`SELECT * FROM (\n${baseSql}\n) q LIMIT 0`);
          const names = new Set(projection.columns.map((column) => column.name));
          const requireColumn = (field: string) => {
            if (!names.has(field)) throw Object.assign(new Error(`Unknown selection attribute: ${field}`), { status: 400 });
          };
          const predicates: string[] = [];
          if (ctx.selection.search) {
            requireColumn('name');
            const escaped = ctx.selection.search.replace(/[!%_]/g, '!$&');
            predicates.push(`q."name"::text ILIKE ${bind(`%${escaped}%`)} ESCAPE '!'`);
          }
          for (const filter of ctx.selection.filters ?? []) {
            requireColumn(filter.field);
            const actual = `COALESCE(to_jsonb(q) -> ${bind(filter.field)}, 'null'::jsonb)`;
            const expected = `${bind(JSON.stringify(filter.value))}::jsonb`;
            if (filter.op === 'eq' || filter.op === 'neq') {
              predicates.push(`${actual} ${filter.op === 'eq' ? '=' : '<>'} ${expected}`);
            } else {
              const operator = { lt: '<', lte: '<=', gt: '>', gte: '>=' }[filter.op];
              predicates.push(`(jsonb_typeof(${actual}) = jsonb_typeof(${expected}) AND ${actual} ${operator} ${expected})`);
            }
          }
          if (predicates.length) where += `${where ? ' AND' : 'WHERE'} ${predicates.join(' AND ')}`;
        }
        const wrapped = `SELECT * FROM (\n${baseSql}\n) q\n${where}\n${orderBy}\nLIMIT ${limit} OFFSET ${offset}`;
        const rows = await tx.unsafe(wrapped, params);
        // Record lookup needs only its bounded result, never a full-source count.
        if (ctx.exactMatch) return { data: rows, total: undefined };
        const counted = (await tx.unsafe(`${countSql}\n${where}`, params)) as unknown as Array<{ n: number }>;
        return { data: rows, total: counted[0]?.n };
      })) as unknown as {
        data: Array<Record<string, unknown>> & { columns?: Array<{ name: string; type: number }> };
        total: number | undefined;
      };
      const rows = Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
      const cols = data.columns ?? [];
      const names = cols.map((c) => c.name);
      if (new Set(names).size !== names.length) {
        throw new Error(
          'query has duplicate output column names — alias each selected column to a distinct name (the row object would otherwise drop a value).',
        );
      }
      const columns = cols.map((c) => ({ name: c.name, type: PG_OID[c.type]?.display ?? 'unknown' }));
      return { rows, columns, total };
    } finally {
      await sql.end({ timeout: 5 });
    }
  }

  /**
   * Configured feed read with the caller's optional query pushed DOWN
   * as an `ILIKE` predicate over the validated subquery, inside the SAME
   * read-only transaction + egress guard as query(). The output columns are
   * probed (LIMIT 0) so each term is matched against EVERY column cast to text;
   * a row matches when every term hits at least one column. Terms are bound
   * parameters (never interpolated) and wildcard-escaped, so a term like `50%`
   * matches literally. Empty `terms` ⇒ behaves like query() (no predicate).
   */
  private async readFeed(ctx: FeedReadContext): Promise<FeedReadResult> {
    const connectionString = (ctx.config as Record<string, unknown>).DATABASE_URL as
      | string
      | undefined;
    if (!connectionString) {
      throw new Error('DATABASE_URL is required');
    }
    const baseSql = validateReadOnlySelect(String(ctx.config.query ?? ''));
    const terms = ctx.query?.trim() ? [ctx.query.trim()] : [];
    const limit =
      ctx.limit !== undefined ? Math.min(Math.max(Math.trunc(ctx.limit), 1), 5000) : 1000;
    const offset = ctx.offset !== undefined ? Math.max(Math.trunc(ctx.offset), 0) : 0;
    let orderBy = '';
    if (ctx.sort?.column) {
      const col = assertIdentifier(ctx.sort.column, 'sort.column');
      orderBy = `ORDER BY q."${col}" ${ctx.sort.order === 'desc' ? 'DESC' : 'ASC'}`;
    }

    const sql = openGuardedPool(connectionString, ctx.config as Record<string, unknown>);
    try {
      const { data, columns, total } = (await sql.begin(async (tx) => {
        await setReadOnly(tx, 30000);
        // Probe output columns so recall spans every column (cast to text).
        const probe = await tx.unsafe(`SELECT * FROM (\n${baseSql}\n) q LIMIT 0`);
        const cols =
          (probe as unknown as { columns?: Array<{ name: string; type: number }> }).columns ?? [];
        const names = cols.map((c) => c.name);
        if (new Set(names).size !== names.length) {
          throw new Error(
            'query has duplicate output column names — alias each selected column to a distinct name (the row object would otherwise drop a value).',
          );
        }

        // Each term → an OR across all columns; terms AND together. Terms are
        // bound params ($1..$n); column identifiers come from the live result
        // set and are quote-escaped. No columns or no terms ⇒ no predicate.
        const params: unknown[] = [];
        let whereClause = '';
        if (terms.length > 0 && names.length > 0) {
          const perTerm = terms.map((term) => {
            params.push(`%${escapeLike(term)}%`);
            const idx = params.length;
            const ors = names.map((n) => `q.${quoteIdent(n)}::text ILIKE $${idx}`).join(' OR ');
            return `(${ors})`;
          });
          whereClause = `WHERE ${perTerm.join(' AND ')}`;
        }

        const wrapped = `SELECT * FROM (\n${baseSql}\n) q\n${whereClause}\n${orderBy}\nLIMIT ${limit} OFFSET ${offset}`;
        const countSql = `SELECT count(*)::int AS n FROM (\n${baseSql}\n) q\n${whereClause}`;
        const rows = await tx.unsafe(wrapped, params as never[]);
        const counted = (await tx.unsafe(countSql, params as never[])) as unknown as Array<{
          n: number;
        }>;
        return { data: rows, columns: cols, total: counted[0]?.n };
      })) as unknown as {
        data: Array<Record<string, unknown>>;
        columns: Array<{ name: string; type: number }>;
        total: number | undefined;
      };
      const rows = Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
      const outCols = columns.map((c) => ({
        name: c.name,
        type: PG_OID[c.type]?.display ?? 'unknown',
      }));
      return { rows, columns: outCols, total };
    } finally {
      await sql.end({ timeout: 5 });
    }
  }

  private rowToEvent(
    originPrefix: string,
    row: Record<string, unknown>,
    config: PgQueryConfig,
    cursorCol: string,
    pkCol: string,
  ): EventEnvelope {
    const m = config.mapping ?? {};
    const pick = (key: string | undefined, fallbackCol: string): unknown =>
      key ? row[key] : row[fallbackCol];

    // A cursor can be a row id, which parses as a date in 1970 or the year 5000.
    // bigint and numeric ids arrive as strings of digits.
    const cursor = row[cursorCol];
    const cursorDate = cursor instanceof Date || Number.isNaN(Number(cursor)) ? cursor : undefined;
    const occurredRaw = m.occurred_at ? row[m.occurred_at] : (row.occurred_at ?? cursorDate);
    const titleRaw = pick(m.title, 'title');
    const authorRaw = pick(m.author_name, 'author_name');
    const sourceRaw = pick(m.source_url, 'source_url');
    const payloadText = m.payload_text ? row[m.payload_text] : row.payload_text;

    return {
      origin_id: `${originPrefix}:${String(row[pkCol])}`,
      origin_type: 'row',
      title: titleRaw != null ? String(titleRaw) : undefined,
      author_name: authorRaw != null ? String(authorRaw) : undefined,
      source_url: sourceRaw != null ? String(sourceRaw) : undefined,
      payload_text: payloadText != null ? String(payloadText) : JSON.stringify(row),
      payload_data: row,
      occurred_at: toDate(occurredRaw) ?? new Date(),
    };
  }
}
