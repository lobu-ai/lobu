/**
 * Test Database Utilities
 *
 * Provides setup, cleanup, and connection management for integration tests.
 * Uses a separate test database to avoid affecting development data.
 */

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import postgres from 'postgres';
import { PROD_PG_VALUE_OPTIONS } from '../../db/client';
import {
  executeMigrationSection,
  listMigrationFiles,
  loadMigrationUp,
} from '../../db/migration-loader';
import { clearInMemoryMcpSessionsForTests } from '../../mcp-session-state';
import { clearMcpSessions } from './mcp-session-cache';

/**
 * Walk up from startDir looking for `db/migrations`. Falls back to cwd so the
 * historical semantics (vitest invoked from repo root) still works even when
 * no match is found upstream.
 */
export function resolveMigrationsDir(startDir: string): string {
  let dir = startDir;
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, 'db/migrations');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return join(startDir, 'db/migrations');
}

const TEST_SEED_USER_ID = 'test-seed-user';
const TEST_SEED_USER_EMAIL = 'test-seed-user@example.com';
const SKIP_ON_FRESH_SETUP = new Set<string>();

let sql: postgres.Sql | null = null;

/**
 * Refuse to run the (destructive) test harness against anything that isn't an
 * obvious throwaway test database.
 *
 * `setupTestDatabase()` runs `DROP SCHEMA public CASCADE`. On 2026-05-20 a
 * developer ran the integration suite with `DATABASE_URL` pointed at the
 * production `owletto` database; the test role owns that DB, so the drop
 * succeeded and wiped 49 orgs / 1.15M events. There was no guard.
 *
 * Allow only databases whose name marks them as test/CI (anything containing
 * `test`, or ending `_ci`) — CI uses `lobu_test` / `lobu_ci`. Anything else
 * (e.g. `owletto`) is refused unless `LOBU_ALLOW_DESTRUCTIVE_TEST_DB=1` is set
 * as a deliberate, explicit override.
 */
export function assertSafeTestDatabaseUrl(url: string): void {
  if (process.env.LOBU_ALLOW_DESTRUCTIVE_TEST_DB === '1') return;
  let dbName: string;
  try {
    dbName = new URL(url).pathname.replace(/^\//, '').split('?')[0];
  } catch {
    // Unparseable URL — let the postgres client surface the connection error.
    return;
  }
  const looksLikeTestDb = /test/i.test(dbName) || /_ci$/i.test(dbName);
  if (!looksLikeTestDb) {
    throw new Error(
      `Refusing to run the integration test harness against database "${dbName}": ` +
        `setup runs DROP SCHEMA public CASCADE and would destroy its data. ` +
        `Point DATABASE_URL at a throwaway test database (name must contain "test", ` +
        `e.g. postgresql://localhost:5432/lobu_test). If this really is a disposable ` +
        `database, set LOBU_ALLOW_DESTRUCTIVE_TEST_DB=1 to override.`
    );
  }
}

function pgBool(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === 't' || normalized === 'true' || normalized === '1';
  }
  if (typeof value === 'number') return value !== 0;
  return false;
}

/**
 * Get the test database client (singleton).
 * Reads DATABASE_URL lazily so global setup can validate it first.
 */
export function getTestDb(): postgres.Sql {
  if (!sql) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new Error(
        'DATABASE_URL is required for tests. Set it in your environment or .env file.\n' +
          'Example: DATABASE_URL=postgresql://localhost:5432/lobu_test'
      );
    }
    assertSafeTestDatabaseUrl(url);
    sql = postgres(url, {
      max: 5,
      idle_timeout: 20,
      // Integration tests trigger many CASCADE/TRUNCATE notices; suppress them to
      // reduce noisy output and hook slowdowns.
      onnotice: () => {},
      // Share prod's value-serialization config (fetch_types:false + JSON/bigint
      // handling) so tests exercise the SAME client semantics as production. A
      // forgiving test client masked the `= ANY(${jsArray})` bug that wedged
      // automations for 12 days (it only throws under fetch_types:false).
      ...PROD_PG_VALUE_OPTIONS,
    });
  }
  return sql;
}

/**
 * Close the test database connection and reset the singleton.
 * Used by global setup to free the connection for test workers.
 */
export async function closeTestDb(): Promise<void> {
  if (sql) {
    await sql.end();
    sql = null;
  }
}

/**
 * Setup the test database by running all migrations
 * Called once before all tests
 */
export async function setupTestDatabase(): Promise<void> {
  const db = getTestDb();

  // Reset the public schema to a clean slate before running migrations.
  //
  // Postgres 15+ removed the implicit CREATE privilege on schema `public` from
  // the `public` role: only the schema OWNER can run DDL there (including
  // DROP/CREATE SCHEMA). Embedded Postgres and superuser/owner connections can recreate
  // the whole schema; a plain (non-owner) connection user against a real PG15+
  // server cannot, and `DROP SCHEMA IF EXISTS public CASCADE` fails with
  // `must be owner of schema public`. Reset gracefully across all three.
  const ownsPublicSchema = await resetPublicSchema(db);

  // Enable required extensions. On a non-superuser connection these must already
  // be installed by the DBA; the IF NOT EXISTS guards make that a no-op rather
  // than a privilege error.
  await db`CREATE EXTENSION IF NOT EXISTS "vector"`;
  await db`CREATE EXTENSION IF NOT EXISTS "pg_trgm"`;

  // Run migrations in order. Resolves `db/migrations` by walking up from the
  // current working directory so vitest works whether invoked at the repo
  // root or inside the package.
  const migrationsDir = resolveMigrationsDir(process.cwd());

  let migrationFiles: string[];
  try {
    migrationFiles = listMigrationFiles(migrationsDir);
  } catch (_err) {
    console.warn('No migrations directory found, skipping migrations');
    return;
  }

  for (const file of migrationFiles) {
    if (SKIP_ON_FRESH_SETUP.has(file)) {
      continue;
    }

    // Baseline migration comes from pg_dump and sets search_path to ''.
    // Reset it before each migration so follow-up files can use unqualified names.
    await db`SET search_path TO public`;

    await ensureSeedUserIfPossible(db);

    const loaded = loadMigrationUp(migrationsDir, file);
    // When the connection user doesn't own schema `public` (PG15+ fresh
    // `createdb` where the postgres superuser still owns it), the baseline's
    // cosmetic `COMMENT ON SCHEMA public` / `COMMENT ON EXTENSION ...` lines
    // throw `must be owner of schema/extension`. These comments carry no
    // functional weight for tests, so drop them rather than require the test
    // role to be the schema owner.
    const up = ownsPublicSchema
      ? loaded
      : { ...loaded, sql: stripOwnerOnlyComments(loaded.sql) };

    if (up.sql) {
      try {
        // transaction:false sections (CONCURRENTLY + heal DO) must run
        // statement-at-a-time — see migration-loader.executeMigrationSection.
        await executeMigrationSection((statement) => db.unsafe(statement), up);
      } catch (err) {
        console.error(`Migration failed for ${file}:`, err);
        throw err;
      }
    }
  }
}

/**
 * Reset schema `public` to a clean slate, working whether the connection user
 * owns the schema or not. Returns whether the connection user ends up owning
 * `public` (true on embedded Postgres / superuser / schema-owner connections).
 *
 * Preferred path (owner / superuser): take ownership of `public` if we can,
 * then DROP/CREATE the whole schema — the historical semantics, which also
 * clears objects left by *other* roles.
 *
 * Fallback path (non-owner on PG15+): the user can't drop the schema, so drop
 * everything the test role owns inside `public` via `DROP OWNED BY CURRENT_USER`
 * (clears tables/types/sequences from prior runs) without touching the schema
 * object itself. Migrations re-create everything as the same role, so the next
 * run owns them again. Returns false so the caller strips the baseline's
 * owner-only `COMMENT ON SCHEMA/EXTENSION` lines, which would otherwise throw.
 */
async function resetPublicSchema(db: postgres.Sql): Promise<boolean> {
  // Best-effort: become the owner so the fast DROP/CREATE path works. Only the
  // current owner or a superuser may run this; if we lack the right it errors,
  // which is fine — we fall through to the non-owner path below.
  try {
    await db`ALTER SCHEMA public OWNER TO CURRENT_USER`;
  } catch {
    // not owner/superuser — handled by the fallback below
  }

  // `DROP SCHEMA public CASCADE` takes `AccessExclusiveLock` on every table.
  // When an earlier co-run file leaked a background DB poller (task-scheduler,
  // stale-run reaper, ChatInstanceManager tick), its concurrent FK-checked
  // INSERT/UPDATE holds a child `RowExclusiveLock` while waiting on a parent
  // `RowShareLock` the DROP already took → `40P01 deadlock detected`. This is
  // the exact same cause `truncateAllTables` retries; the conflicting statement
  // finishes in milliseconds, so a short backoff is deterministic recovery.
  for (let attempt = 0; ; attempt++) {
    try {
      await db`DROP SCHEMA IF EXISTS public CASCADE`;
      await db`CREATE SCHEMA public`;
      return true;
    } catch (err) {
      // 42501 = insufficient_privilege ("must be owner of schema public").
      // Break to the non-owner fallback below.
      const code = (err as { code?: string } | null)?.code;
      if (code === '42501') break;
      // 40P01 = deadlock vs a leaked poller's DML. Retry after a short backoff.
      if (code === '40P01' && attempt < TRUNCATE_DEADLOCK_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      // Any other error is a real problem and should surface.
      throw err;
    }
  }

  // Non-owner fallback: ensure the schema exists, then drop everything this
  // role owns inside it. DROP OWNED BY only touches objects owned by the
  // current role, so it never trips the schema-ownership check. It takes the
  // same table-level exclusive locks, so retry it on deadlock too.
  await db`CREATE SCHEMA IF NOT EXISTS public`;
  for (let attempt = 0; ; attempt++) {
    try {
      await db`DROP OWNED BY CURRENT_USER`;
      break;
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === '40P01' && attempt < TRUNCATE_DEADLOCK_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  return false;
}

/**
 * Remove `COMMENT ON SCHEMA`/`COMMENT ON EXTENSION` statements from a migration
 * body. These are cosmetic metadata that require schema/extension ownership;
 * stripping them lets a non-owner test role apply the baseline. Matches a
 * statement-leading `COMMENT ON {SCHEMA,EXTENSION}` through its terminating
 * semicolon (the comment text itself never contains a `;` in our baseline).
 */
function stripOwnerOnlyComments(sql: string): string {
  return sql.replace(/^\s*COMMENT ON (?:SCHEMA|EXTENSION)\b[^;]*;\s*$/gim, '');
}

async function ensureSeedUserIfPossible(db: postgres.Sql): Promise<void> {
  // Some migrations backfill `created_by` by selecting any user. Tests start with
  // an empty DB, so we seed one deterministic user once the auth table exists.
  try {
    const userTableRows = await db.unsafe<{ exists: boolean }[]>(
      `
        SELECT EXISTS (
          SELECT 1
          FROM information_schema.tables
          WHERE table_schema = 'public'
            AND table_name = 'user'
        ) AS exists
      `
    );
    if (!pgBool(userTableRows[0]?.exists)) return;

    const usernameColRows = await db.unsafe<{ exists: boolean }[]>(
      `
        SELECT EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'user'
            AND column_name = 'username'
        ) AS exists
      `
    );
    const hasUsernameColumn = pgBool(usernameColRows[0]?.exists);

    if (hasUsernameColumn) {
      // Insert both the test seed user and the 'system' user that migrations reference
      await db.unsafe(
        `
          INSERT INTO "user" (
            "id",
            "name",
            "email",
            "username",
            "emailVerified",
            "createdAt",
            "updatedAt"
          ) VALUES
            ($1, $2, $3, $4, true, NOW(), NOW()),
            ('system', 'System', 'system@localhost', 'system', true, NOW(), NOW())
          ON CONFLICT (id) DO NOTHING
        `,
        [TEST_SEED_USER_ID, 'Test Seed User', TEST_SEED_USER_EMAIL, 'test-seed-user']
      );
    } else {
      await db.unsafe(
        `
          INSERT INTO "user" (
            "id",
            "name",
            "email",
            "emailVerified",
            "createdAt",
            "updatedAt"
          ) VALUES
            ($1, $2, $3, true, NOW(), NOW()),
            ('system', 'System', 'system@localhost', true, NOW(), NOW())
          ON CONFLICT (id) DO NOTHING
        `,
        [TEST_SEED_USER_ID, 'Test Seed User', TEST_SEED_USER_EMAIL]
      );
    }
  } catch (error: unknown) {
    // The auth table may not exist yet when early migrations run.
    const code = (error as { code?: string } | null)?.code;
    if (code === '42P01' || code === '42703') {
      return;
    }
    throw error;
  }
}

/**
 * Clean up test database by truncating all tables
 * Called between tests to ensure isolation
 */
export async function cleanupTestDatabase(): Promise<void> {
  // Both clearers live in dedicated leaf modules so this path never
  // statically (or dynamically) loads `test-helpers`, `mcp-handler`, or
  // `workspace/multi-tenant` — those files transitively pull in
  // `@lobu/connector-sdk` via the full app graph, which breaks gateway-only
  // `bun:test` runs that don't have the workspace `dist/` built.
  clearMcpSessions();
  clearInMemoryMcpSessionsForTests();

  const db = getTestDb();

  // Get all tables in public schema
  const tables = await db`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public'
    AND tablename NOT LIKE 'pg_%'
    AND tablename NOT LIKE 'schema_migrations%'
  `;

  if (tables.length > 0) {
    const quotedTables = tables.map(({ tablename }) => `"${tablename}"`).join(', ');
    // Truncate every table, retrying on deadlock. See `truncateAllTables` for
    // why the trigger-disable runs via `SET LOCAL` inside a transaction (#1607)
    // and why a co-running background poller's DML can deadlock the cleanup.
    const canDisableTriggers = await connectionCanDisableTriggers(db);
    await truncateAllTables(db, quotedTables, canDisableTriggers);
  }

  // Fix check constraints that are out-of-date relative to the app code
  await fixSchemaConstraints(db);
}

/**
 * Max times to re-attempt the cleanup TRUNCATE after a deadlock (40P01).
 */
const TRUNCATE_DEADLOCK_RETRIES = 8;

/**
 * Ceiling on each cleanup TRUNCATE lock wait (#2818). Deadlock detection does
 * not help when another session holds a conflicting lock without forming a
 * cycle. The 8s timeout is far above the measured whole-database truncate cost
 * (~150ms for 76 tables in `run-gateway-test-lanes.mjs`) and within the 30s
 * per-test timeout.
 */
const TRUNCATE_LOCK_TIMEOUT_MS = 8_000;

/**
 * Best-effort non-idle session snapshot for an exhausted lock timeout. The
 * original wait has ended by the time this runs, so the rows are diagnostic
 * context rather than a guaranteed list of blockers.
 */
async function describeNonIdleDbSessions(db: postgres.Sql): Promise<string> {
  try {
    const rows = await db.unsafe(`
      SELECT pid, state, wait_event_type, wait_event,
             left(regexp_replace(query, '\\s+', ' ', 'g'), 200) AS query
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND pid <> pg_backend_pid()
        AND state IS DISTINCT FROM 'idle'
      ORDER BY xact_start NULLS LAST
      LIMIT 10
    `);
    if (rows.length === 0) return 'no non-idle sessions visible in pg_stat_activity';
    return rows
      .map(
        (r) =>
          `pid=${r.pid} state=${r.state} wait=${r.wait_event_type ?? '-'}/${r.wait_event ?? '-'} query=${r.query}`
      )
      .join('\n  ');
  } catch (err) {
    return `could not read pg_stat_activity: ${(err as Error)?.message ?? err}`;
  }
}

/**
 * Run the (whole-database) cleanup `TRUNCATE … CASCADE`, retrying on deadlock.
 *
 * These bun:test suites co-run many files in ONE process against a SHARED
 * database, and several of them start background DB pollers that are never
 * stopped — e.g. `ChatInstanceManager`'s 15s exclusive-lease tick
 * (`EXCLUSIVE_TICK_MS`, `chat-instance-manager.ts:264`, driven by the
 * `exclusiveTimer` interval at `:327`), the task-scheduler, and the stale-run
 * reaper. Those timers keep firing `INSERT`/`UPDATE` statements on the app
 * connection pool AFTER the test that created them has finished, overlapping
 * the NEXT test's `beforeEach` `cleanupTestDatabase()`.
 *
 * That overlap is a textbook deadlock cycle:
 *   - `TRUNCATE … CASCADE` grabs `AccessExclusiveLock` on every table, one at a
 *     time, in the order they appear in the list (≈ pg_class order).
 *   - A concurrent `INSERT` into a child table grabs `RowExclusiveLock` on the
 *     child, then needs a `RowShareLock` on each FK-referenced PARENT to
 *     validate foreign keys (for example
 *     `agent_connections → organization/agents`).
 *   - If TRUNCATE has already locked the parent and the INSERT already holds the
 *     child, each waits on a lock the other holds → `40P01 deadlock detected`.
 *     Postgres aborts one victim; when the victim is OUR `db.begin(…)` TRUNCATE
 *     transaction, the error propagates out of `cleanupTestDatabase()` and fails
 *     whichever test's `beforeEach` ran it.
 *
 * The conflicting background statement completes in milliseconds, so retrying
 * the begin/TRUNCATE after a short backoff is deterministic recovery (the lock
 * the INSERT held is gone by the next attempt) — NOT a probabilistic
 * odds-lowering hack. We also bound non-cyclic lock waits below, tolerate
 * 42P01 when a listed table vanished mid-truncate, and re-throw every other
 * error and the final deadlock so a genuinely stuck cleanup still surfaces.
 */
export async function truncateAllTables(
  db: postgres.Sql,
  quotedTables: string,
  canDisableTriggers: boolean
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      // Both branches run inside `db.begin` so `SET LOCAL lock_timeout` applies
      // to the TRUNCATE and reverts on COMMIT without touching the pooled
      // connection's session state. TRUNCATE is transactional in Postgres, so
      // wrapping the non-trigger branch changes nothing about its effect.
      await db.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL lock_timeout = ${TRUNCATE_LOCK_TIMEOUT_MS}`);
        if (canDisableTriggers) {
          // Disable triggers for faster truncation, but ONLY via `SET LOCAL`.
          // `SET LOCAL` is scoped to the transaction and reverts on COMMIT, and
          // the whole `db.begin` callback runs on ONE reserved connection — so
          // the `replica` role can never leak back onto a pooled connection
          // (the bug fixed in #1607).
          //
          // `session_replication_role` is superuser-only; on a non-superuser
          // test role (the PG15+ fresh-`createdb` shape from #950) we skip the
          // disable entirely. `TRUNCATE … CASCADE` respects FK ordering on its
          // own, so this only forgoes the speedup, never correctness.
          await tx.unsafe(`SET LOCAL session_replication_role = 'replica'`);
        }
        await tx.unsafe(`TRUNCATE ${quotedTables} CASCADE`);
      });
      return;
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      // 42P01 (undefined_table): a listed table disappeared mid-truncate.
      // Tolerated — the next test re-runs migrations/cleanup anyway.
      if (code === '42P01') return;
      // 40P01 (deadlock_detected): a leaked background poller's DML held FK
      // row-share locks in the opposite order. Retry after a short backoff.
      if (code === '40P01' && attempt < TRUNCATE_DEADLOCK_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      // 55P03 (lock_not_available): our `lock_timeout` fired because another
      // session holds a conflicting lock without forming a deadlock cycle.
      // Fail with enough session context to diagnose the holder (#2818).
      if (code === '55P03') {
        const activity = await describeNonIdleDbSessions(db);
        throw Object.assign(
          new Error(
            `cleanup TRUNCATE waited ${TRUNCATE_LOCK_TIMEOUT_MS}ms for a conflicting lock. ` +
              `Non-idle database sessions:\n  ${activity}`
          ),
          { code, cause: err }
        );
      }
      // Anything else — a permission error, a failed `SET LOCAL`, a transaction
      // abort — or a deadlock that survived every retry is a real cleanup
      // failure that would leave the DB dirty for the next test, so re-throw
      // rather than silently swallow.
      throw err;
    }
  }
}

/**
 * Whether this connection's role may set `session_replication_role` (superuser
 * only). Cached for the process — the DATABASE_URL user never changes mid-run.
 * Embedded Postgres / CI's `postgres` role are superusers; the #950 non-owner
 * test role is not.
 */
let cachedCanDisableTriggers: boolean | null = null;
async function connectionCanDisableTriggers(db: postgres.Sql): Promise<boolean> {
  if (cachedCanDisableTriggers !== null) return cachedCanDisableTriggers;
  try {
    const [row] = await db`SELECT current_setting('is_superuser') AS is_superuser`;
    cachedCanDisableTriggers = String(row?.is_superuser).toLowerCase() === 'on';
  } catch {
    cachedCanDisableTriggers = false;
  }
  return cachedCanDisableTriggers;
}

/**
 * Patch check constraints that the baseline migration defines too narrowly.
 * These ALTER statements are idempotent (drop + re-add).
 */
async function fixSchemaConstraints(db: postgres.Sql): Promise<void> {
  try {
    // runs.run_type needs the connector lanes plus the lobu-queue lanes. Keep
    // this in sync with the latest constraint definition in
    // db/migrations/20260905220000_runs_agent_turn_run_type.sql.
    //
    // This runs on every cleanupTestDatabase(), so a lane missing here is
    // re-narrowed away between tests: the migration applies at setup, the first
    // cleanup silently reverts it, and the INSERT fails with
    // `runs_run_type_check` long after the migration looked fine.
    await db.unsafe(`
      ALTER TABLE IF EXISTS runs DROP CONSTRAINT IF EXISTS runs_run_type_check;
      ALTER TABLE IF EXISTS runs ADD CONSTRAINT runs_run_type_check
        CHECK (run_type IN (
          'sync','action','automation','automation_eval','embed_backfill','auth',
          'chat_message','agent_turn','schedule','agent_run','internal','task'
        ));
    `);
    // connections.status needs 'pending_auth'
    await db.unsafe(`
      ALTER TABLE IF EXISTS connections DROP CONSTRAINT IF EXISTS connections_status_check;
      ALTER TABLE IF EXISTS connections ADD CONSTRAINT connections_status_check
        CHECK (status IN ('active','paused','error','revoked','pending_auth'));
    `);
    // feeds.pinned_version column for trigger_feed
    await db.unsafe(`
      ALTER TABLE IF EXISTS feeds ADD COLUMN IF NOT EXISTS pinned_version text;
    `);
    // connect_tokens table for connect flow
    await db.unsafe(`
      CREATE TABLE IF NOT EXISTS connect_tokens (
        id bigserial PRIMARY KEY,
        token text NOT NULL UNIQUE,
        connection_id bigint NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
        organization_id text NOT NULL,
        connector_key text NOT NULL,
        auth_type text NOT NULL CHECK (auth_type IN ('oauth', 'env_keys')),
        auth_config jsonb,
        status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'expired')),
        created_by text,
        expires_at timestamp with time zone NOT NULL DEFAULT (now() + interval '1 hour'),
        completed_at timestamp with time zone,
        created_at timestamp with time zone NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_connect_tokens_connection_id ON connect_tokens (connection_id);
    `);
  } catch {
    // Ignore if tables don't exist yet
  }
}

/** Wait until a query matching `queryLike` is blocked on a lock; throws if none ever is. */
export async function waitForLockWait(queryLike: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const blocked = await getTestDb()`
      SELECT 1 FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
        AND pid <> pg_backend_pid() AND query ILIKE ${queryLike}
      LIMIT 1
    `;
    if (blocked.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`no query like ${queryLike} ever waited for a lock, so the race was not reached`);
}
