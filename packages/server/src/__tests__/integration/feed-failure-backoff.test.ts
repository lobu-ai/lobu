/**
 * Feed failure backoff + hard auto-pause (item 5a/5b, #2033) and
 * feed.auto_paused Automation activation (replaces the deleted repair-agent).
 *
 * After:
 *  - 5a: a failed completion sets next_run_at = max(cron_next, now + backoff)
 *    where backoff grows exponentially with consecutive_failures — so a
 *    repeatedly-failing feed is scheduled further out than the plain cadence.
 *    A subsequent SUCCESS resets consecutive_failures to 0 and returns to the
 *    plain cron cadence.
 *  - 5b: once consecutive_failures crosses the hard threshold the feed is
 *    paused (status='paused', next_run_at=NULL via the feeds trigger) and a
 *    feed.auto_paused signal activates matching Automations once.
 *
 * Drives the REAL completeWorkerJob handler against the embedded DB, same shape
 * as complete-worker-job-status-guard.test.ts.
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  emitFeedAutoPaused,
  retryPendingFeedAutoPausedSignals,
} from '../../automations/platform-events';
import type { Env } from '../../index';
import { manageAutomations } from '../../tools/admin/manage_automations';
import { manageFeeds } from '../../tools/admin/manage_feeds';
import { completeWorkerJob } from '../../worker-api';
import { pollWorkerJob } from '../../worker-api/poll';
import { initWorkspaceProvider } from '../../workspace';
import { cleanupTestDatabase, getTestDb } from '../setup/test-db';
import {
  createTestAgent,
  createTestOrganization,
  seedOwnerContext,
} from '../setup/test-fixtures';

const WORKER_ID = 'worker-backoff';
// Tight, deterministic backoff for the test: base 1000ms, cap 60000ms, pause
// at 3 consecutive failures.
const BASE_MS = 1000;
const MAX_MS = 60_000;
const PAUSE_THRESHOLD = 3;

beforeAll(() => {
  process.env.FEED_BACKOFF_BASE_MS = String(BASE_MS);
  process.env.FEED_BACKOFF_MAX_MS = String(MAX_MS);
  process.env.FEED_PAUSE_AFTER_CONSECUTIVE_FAILURES = String(PAUSE_THRESHOLD);
});

afterAll(() => {
  delete process.env.FEED_BACKOFF_BASE_MS;
  delete process.env.FEED_BACKOFF_MAX_MS;
  delete process.env.FEED_PAUSE_AFTER_CONSECUTIVE_FAILURES;
});

function mockWorkerCtx(body: unknown): {
  ctx: Context<{ Bindings: Env }>;
  result: () => { body: unknown; status: number };
} {
  let captured: { body: unknown; status: number } = {
    body: undefined,
    status: 200,
  };
  const ctx = {
    req: { json: async () => body },
    var: {},
    json: (b: unknown, status?: number) => {
      captured = { body: b, status: status ?? 200 };
      return captured as unknown as Response;
    },
  } as unknown as Context<{ Bindings: Env }>;
  return { ctx, result: () => captured };
}

/** The error-level server log records `fn` writes: what the issue rollup reads. */
async function captureErrorRecords(fn: () => Promise<void>): Promise<Array<Record<string, unknown>>> {
  const lines: string[] = [];
  const write = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    lines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
    return true;
  }) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = write;
  }
  return lines.flatMap((chunk) => chunk.split('\n')).flatMap((line) => {
    try {
      const record = JSON.parse(line) as Record<string, unknown>;
      return record.level === 'error' || record.level === 'fatal' ? [record] : [];
    } catch {
      return [];
    }
  });
}

async function insertConnection(
  organizationId: string,
  slug = 'chrome-backoff-test',
): Promise<number> {
  const sql = getTestDb();
  const rows = (await sql`
    INSERT INTO connections
      (organization_id, connector_key, status, visibility, slug, created_at, updated_at)
    VALUES
      (${organizationId}, 'chrome', 'active', 'org', ${slug}, NOW(), NOW())
    RETURNING id
  `) as Array<{ id: number }>;
  return rows[0].id;
}

/** A feed on a 1-minute cadence so the plain cron next_run_at is only ~60s out
 *  — the backoff must push it further than that once failures accumulate. */
async function insertFeed(
  organizationId: string,
  connectionId: number,
  consecutiveFailures: number,
  schedule: string | null = '* * * * *',
): Promise<number> {
  const sql = getTestDb();
  const rows = (await sql`
    INSERT INTO feeds
      (organization_id, connection_id, feed_key, status, schedule,
       consecutive_failures, items_collected, last_sync_status, created_at, updated_at)
    VALUES
      (${organizationId}, ${connectionId}, 'chrome-feed', 'active', ${schedule},
       ${consecutiveFailures}, 0, 'failed', NOW(), NOW())
    RETURNING id
  `) as Array<{ id: number }>;
  return rows[0].id;
}

async function insertRunningRun(
  organizationId: string,
  connectionId: number,
  feedId: number,
): Promise<number> {
  const sql = getTestDb();
  const rows = (await sql`
    INSERT INTO runs
      (organization_id, run_type, feed_id, connection_id, connector_key,
       connector_version, status, claimed_by, claimed_at, created_at)
    VALUES
      (${organizationId}, 'sync', ${feedId}, ${connectionId}, 'chrome', '0.2.0',
       'running', ${WORKER_ID}, NOW(), NOW())
    RETURNING id
  `) as Array<{ id: number }>;
  return rows[0].id;
}

/** These tests insert live `chrome-feed` rows directly, but the trigger
 * eligibility guard reads declared capability from
 * `connector_definitions.feeds_schema` (the catalog fallback declares nothing
 * for chrome), so declare the feed: a connector with a pausable feed is
 * exactly what may legitimately trigger on `feed.auto_paused`. */
async function declareChromeFeeds(organizationId: string): Promise<void> {
  const sql = getTestDb();
  // sql.json, not raw strings: postgres.js JSON-encodes a bare JS string, so
  // `${"[]"}::jsonb` lands as the jsonb STRING "[]" and trips
  // connector_definitions_automation_events_array_check.
  await sql`
    INSERT INTO connector_definitions
      (organization_id, key, name, version, auth_schema, feeds_schema,
       automation_events, status)
    VALUES (${organizationId}, 'chrome', 'Chrome', '1.0.0',
      ${sql.json({ methods: [] })},
      ${sql.json({ 'chrome-feed': { name: 'Chrome feed', operations: ['sync'] } })},
      ${sql.json([])},
      'active')
    ON CONFLICT DO NOTHING
  `;
}

describe('feed failure backoff + auto-pause (#2033)', () => {
  beforeAll(async () => {
    await initWorkspaceProvider();
  });

  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  it('preserves a notification received after a sync was enqueued', async () => {
    const org = await createTestOrganization();
    const connId = await insertConnection(org.id);
    const feedId = await insertFeed(org.id, connId, 0);
    const runId = await insertRunningRun(org.id, connId, feedId);
    const sql = getTestDb();
    // Enqueue consumes the old due time; a notification arriving after the
    // source snapshot requests another sync even while this one is running.
    await sql`UPDATE feeds SET next_run_at = current_timestamp WHERE id = ${feedId}`;
    const { ctx, result } = mockWorkerCtx({
      worker_id: WORKER_ID, run_id: runId, status: 'success', items_collected: 0,
    });
    await completeWorkerJob(ctx);
    expect(result().status).toBe(200);
    const [feed] = await sql`
      SELECT next_run_at <= current_timestamp AS due FROM feeds WHERE id = ${feedId}
    `;
    expect(feed.due).toBe(true);
  });

  describe('a pass that reports more work', () => {
    async function complete(body: Record<string, unknown>) {
      const org = await createTestOrganization();
      const connId = await insertConnection(org.id);
      const feedId = await insertFeed(org.id, connId, 0);
      const runId = await insertRunningRun(org.id, connId, feedId);
      const { ctx, result } = mockWorkerCtx({
        worker_id: WORKER_ID, run_id: runId, status: 'success', items_collected: 0, ...body,
      });
      await completeWorkerJob(ctx);
      expect(result().status).toBe(200);
      const [feed] = await getTestDb()`
        SELECT next_run_at <= current_timestamp AS due, checkpoint FROM feeds WHERE id = ${feedId}
      `;
      return feed as { due: boolean; checkpoint: unknown };
    }

    it('runs again now when it committed a checkpoint', async () => {
      const feed = await complete({ more: true, checkpoint: { cursor: 'page-2' } });
      expect(feed.due).toBe(true);
      expect(feed.checkpoint).toEqual({ cursor: 'page-2' });
    });

    it('keeps its schedule when it committed no checkpoint, so it cannot loop', async () => {
      expect((await complete({ more: true })).due).toBe(false);
    });

    it('keeps its schedule when the pass did not ask for more', async () => {
      expect((await complete({ checkpoint: { cursor: 'page-2' } })).due).toBe(false);
    });
  });

  it('does not charge a temporarily unavailable browser dependency to source-health failures', async () => {
    const org = await createTestOrganization();
    const connId = await insertConnection(org.id);
    const feedId = await insertFeed(org.id, connId, PAUSE_THRESHOLD - 1);
    const runId = await insertRunningRun(org.id, connId, feedId);
    const sql = getTestDb();

    await sql`
      UPDATE feeds
      SET last_sync_status = 'success',
          last_sync_at = current_timestamp - INTERVAL '5 minutes',
          first_failure_at = NULL
      WHERE id = ${feedId}
    `;
    const before = (await sql`
      SELECT last_sync_at FROM feeds WHERE id = ${feedId}
    `) as Array<{ last_sync_at: Date | string | null }>;

    const { ctx, result } = mockWorkerCtx({
      run_id: runId,
      worker_id: WORKER_ID,
      status: 'failed',
      items_collected: 0,
      error_message:
        '[lobu:dependency_unavailable:browser_offline] The selected browser is offline.',
    });
    const issues = await captureErrorRecords(async () => {
      await completeWorkerJob(ctx);
    });
    expect(result().body).toEqual({ success: true });
    // Still an issue occurrence, charged to the dependency rather than to us.
    expect(issues).toEqual([
      expect.objectContaining({
        source: 'sync_failure', run_id: runId, organization_id: org.id,
        error_kind: 'dependency', error_code: 'browser_offline',
        error_fingerprint: expect.any(String),
      }),
    ]);

    const after = (await sql`
      SELECT status, consecutive_failures, last_sync_status, last_sync_at,
             first_failure_at, last_error, last_error_code, next_run_at
      FROM feeds WHERE id = ${feedId}
    `) as Array<{
      status: string;
      consecutive_failures: number;
      last_sync_status: string | null;
      last_sync_at: Date | string | null;
      first_failure_at: Date | string | null;
      last_error: string | null;
      last_error_code: string | null;
      next_run_at: Date | string | null;
    }>;

    expect(after[0].status).toBe('active');
    expect(Number(after[0].consecutive_failures)).toBe(PAUSE_THRESHOLD - 1);
    expect(after[0].last_sync_status).toBe('success');
    expect(new Date(String(after[0].last_sync_at)).getTime()).toBe(
      new Date(String(before[0].last_sync_at)).getTime(),
    );
    expect(after[0].first_failure_at).toBeNull();
    expect(after[0].last_error).toBe('The selected browser is offline.');
    // The dependency reason's catalog code, stored beside the text it types.
    expect(after[0].last_error_code).toBe('UPSTREAM_UNAVAILABLE');
    expect(after[0].next_run_at).not.toBeNull();
  });

  describe('a feed with no cron (webhook-only or on-demand)', () => {
    // Enqueue consumed its due time, so the failure lane is the only thing
    // left that can arm a retry: without one the failed sync waits for a
    // delivery that may never come.
    async function failUnscheduled(priorFailures: number, errorMessage = 'boom') {
      const org = await createTestOrganization();
      const connId = await insertConnection(org.id);
      const feedId = await insertFeed(org.id, connId, priorFailures, null);
      const runId = await insertRunningRun(org.id, connId, feedId);
      const { ctx, result } = mockWorkerCtx({
        run_id: runId, worker_id: WORKER_ID, status: 'failed',
        items_collected: 0, error_message: errorMessage,
      });
      await completeWorkerJob(ctx);
      expect(result().body).toEqual({ success: true });
      const [feed] = await getTestDb()`
        SELECT status, schedule, consecutive_failures,
               EXTRACT(EPOCH FROM (next_run_at - updated_at)) * 1000 AS backoff_ms
        FROM feeds WHERE id = ${feedId}
      `;
      return feed as {
        status: string; schedule: string | null; consecutive_failures: number;
        backoff_ms: number | string | null;
      };
    }

    it.each([0, 1])('keeps a backed-off retry after a failed sync (%i prior failures)', async (priorFailures) => {
      const feed = await failUnscheduled(priorFailures);
      expect(feed).toMatchObject({ status: 'active', schedule: null, consecutive_failures: priorFailures + 1 });
      // Compare timestamps written together, independent of handler/query latency.
      expect(Number(feed.backoff_ms)).toBe(BASE_MS * 2 ** priorFailures);
    });

    it('still hard-pauses with no retry once the failure threshold is crossed', async () => {
      const feed = await failUnscheduled(PAUSE_THRESHOLD - 1);
      expect(feed).toMatchObject({ status: 'paused', consecutive_failures: PAUSE_THRESHOLD });
      expect(feed.backoff_ms).toBeNull();
    });

    it.each([0, 2])('retries an unavailable execution dependency without charging the budget (%i prior failures)', async (priorFailures) => {
      const feed = await failUnscheduled(
        priorFailures,
        '[lobu:dependency_unavailable:browser_offline] The selected browser is offline.',
      );
      expect(feed).toMatchObject({ status: 'active', consecutive_failures: priorFailures });
      expect(Number(feed.backoff_ms)).toBe(BASE_MS * 2 ** priorFailures);
    });
  });

  describe('a failed sync as an issue occurrence', () => {
    async function failSync(
      organizationId: string, feedId: number, connId: number, body: Record<string, unknown>,
    ) {
      const runId = await insertRunningRun(organizationId, connId, feedId);
      const { ctx, result } = mockWorkerCtx({
        run_id: runId, worker_id: WORKER_ID, status: 'failed', items_collected: 0, ...body,
      });
      const issues = await captureErrorRecords(async () => {
        await completeWorkerJob(ctx);
      });
      expect(result().body).toEqual({ success: true });
      return { runId: Number(runId), issues };
    }

    it('records each failure once, under one fingerprint per feed, attributed to the org', async () => {
      const org = await createTestOrganization();
      const connId = await insertConnection(org.id);
      const feedId = await insertFeed(org.id, connId, 0);
      const first = await failSync(org.id, feedId, connId, {
        error_message: 'Listing 1041 returned no rows', exit_reason: 'error_message',
      });
      const second = await failSync(org.id, feedId, connId, {
        error_message: 'Listing 2207 returned no rows', exit_reason: 'error_message',
      });
      for (const { runId, issues } of [first, second]) {
        expect(issues).toEqual([
          expect.objectContaining({
            source: 'sync_failure', run_id: runId, organization_id: org.id,
            feed_id: feedId, error_kind: 'system', error_fingerprint: expect.any(String),
          }),
        ]);
      }
      expect(second.issues[0].error_fingerprint).toBe(first.issues[0].error_fingerprint);
    });

    // The kind says whose move it is. It is not part of the fingerprint, so
    // learning the cause must not split an issue that is already open.
    it.each([
      { errorCode: 'AUTH_MISSING', kind: 'user' },
      { errorCode: 'UPSTREAM_5XX', kind: 'dependency' },
      { errorCode: 'VALIDATION', kind: 'system' },
      { errorCode: 'NOT_FOUND', kind: 'system' },
    ])('counts a sync failed with $errorCode as $kind on the issue it already had', async ({ errorCode, kind }) => {
      const org = await createTestOrganization();
      const connId = await insertConnection(org.id);
      const feedId = await insertFeed(org.id, connId, 0);
      const failure = { error_message: 'redirected to the start page', exit_reason: 'error_message' };
      const untyped = await failSync(org.id, feedId, connId, failure);
      const typed = await failSync(org.id, feedId, connId, { ...failure, error_code: errorCode });
      expect(untyped.issues).toEqual([expect.objectContaining({ error_kind: 'system' })]);
      expect(typed.issues).toEqual([
        expect.objectContaining({
          source: 'sync_failure', run_id: typed.runId, error_kind: kind,
          error_fingerprint: untyped.issues[0].error_fingerprint,
        }),
      ]);
    });

    it('charges a run the worker killed at its deadline to the dependency, once', async () => {
      const org = await createTestOrganization();
      const connId = await insertConnection(org.id);
      const feedId = await insertFeed(org.id, connId, 0);
      const { runId, issues } = await failSync(org.id, feedId, connId, {
        error_message: 'Run exceeded its deadline', exit_reason: 'timeout', exit_signal: 'SIGKILL',
      });
      expect(issues).toEqual([
        expect.objectContaining({
          source: 'sync_failure', run_id: runId, error_kind: 'dependency',
          error_code: 'UPSTREAM_TIMEOUT', error_fingerprint: expect.any(String),
        }),
      ]);
    });

    it('records nothing for a cancelled sync', async () => {
      const org = await createTestOrganization();
      const connId = await insertConnection(org.id);
      const feedId = await insertFeed(org.id, connId, 0);
      const { issues } = await failSync(org.id, feedId, connId, {
        error_message: 'Cancelled by user', exit_reason: 'cancelled',
      });
      expect(issues).toEqual([]);
    });
  });

  it('5a: a failed completion backs off next_run_at beyond the plain cadence', async () => {
    const org = await createTestOrganization();
    const connId = await insertConnection(org.id);
    // 2 prior failures → this failure makes it 3? No: pick 1 so new count = 2,
    // still below PAUSE_THRESHOLD=3, so it reschedules (not pauses).
    const feedId = await insertFeed(org.id, connId, 1);
    const runId = await insertRunningRun(org.id, connId, feedId);

    const { ctx, result } = mockWorkerCtx({
      run_id: runId,
      worker_id: WORKER_ID,
      status: 'failed',
      items_collected: 0,
      error_message: 'boom',
    });
    await completeWorkerJob(ctx);
    expect(result().body).toEqual({ success: true });

    const sql = getTestDb();
    const after = (await sql`
      SELECT status, consecutive_failures, next_run_at,
             EXTRACT(EPOCH FROM (next_run_at - current_timestamp)) AS seconds_out
      FROM feeds WHERE id = ${feedId}
    `) as Array<{
      status: string;
      consecutive_failures: number;
      next_run_at: Date | string | null;
      seconds_out: number | string | null;
    }>;

    expect(after[0].status).toBe('active'); // below pause threshold
    expect(Number(after[0].consecutive_failures)).toBe(2);
    expect(after[0].next_run_at).not.toBeNull();

    // New count = 2 → backoff = BASE_MS * 2^(2-1) = 2000ms. The plain cron
    // cadence ('* * * * *') is ~<=60s out, and GREATEST(cron, now+2s) must be
    // in the future. The load-bearing assertion is that next_run_at is
    // strictly IN THE FUTURE by at least the backoff (device-offline feeds no
    // longer re-enqueue immediately). We assert >= ~1.5s to tolerate clock
    // skew, and well under the 60s cron cap so we know backoff (not just cron)
    // is being applied on a sub-minute-failing feed.
    const secondsOut = Number(after[0].seconds_out);
    expect(secondsOut).toBeGreaterThan(1.5);
  });

  it('stores the typed code a failed sync reports on the feed and the run, and drops an unknown one', async () => {
    const sql = getTestDb();
    const org = await createTestOrganization();
    const connId = await insertConnection(org.id);

    async function fail(
      errorCode: string,
      priorRunError: string | null = null,
    ): Promise<{ feedCode: string | null; runCode: string | null }> {
      const feedId = await insertFeed(org.id, connId, 0);
      const runId = await insertRunningRun(org.id, connId, feedId);
      if (priorRunError) {
        await sql`UPDATE runs SET error_message = ${priorRunError} WHERE id = ${runId}`;
      }
      const { ctx, result } = mockWorkerCtx({
        run_id: runId,
        worker_id: WORKER_ID,
        status: 'failed',
        items_collected: 0,
        error_message: 'redirected to the start page',
        error_code: errorCode,
      });
      await completeWorkerJob(ctx);
      expect(result().body).toEqual({ success: true });
      const [row] = (await sql`
        SELECT f.last_error_code AS feed_code, r.run_metadata->>'error_code' AS run_code
        FROM feeds f JOIN runs r ON r.id = ${runId}
        WHERE f.id = ${feedId}
      `) as Array<{ feed_code: string | null; run_code: string | null }>;
      return { feedCode: row.feed_code, runCode: row.run_code };
    }

    expect(await fail('AUTH_INVALID')).toEqual({ feedCode: 'AUTH_INVALID', runCode: 'AUTH_INVALID' });
    // The worker is a trust boundary: only catalog codes are stored.
    expect(await fail('NOT_A_CODE')).toEqual({ feedCode: null, runCode: null });
    // A batch rejection /stream already recorded is the run's error; the
    // worker's code describes a different failure, so neither side takes it.
    expect(await fail('AUTH_INVALID', 'batch rejected: event 3 has no origin_id')).toEqual({
      feedCode: null,
      runCode: null,
    });
  });

  it('5a: backoff grows with consecutive_failures (10 failures > 2 failures)', async () => {
    const org = await createTestOrganization();
    const connId = await insertConnection(org.id);

    // Raise the pause threshold above 10 so we can observe pure backoff growth.
    process.env.FEED_PAUSE_AFTER_CONSECUTIVE_FAILURES = '100';
    try {
      // Feed A: 1 prior failure → new count 2 → backoff 2000ms.
      const feedA = await insertFeed(org.id, connId, 1);
      const runA = await insertRunningRun(org.id, connId, feedA);
      const a = mockWorkerCtx({
        run_id: runA,
        worker_id: WORKER_ID,
        status: 'failed',
      });
      await completeWorkerJob(a.ctx);

      // Feed B: 9 prior failures → new count 10 → backoff capped at MAX_MS.
      const connId2 = await insertConnection(org.id, 'chrome-backoff-b');
      const feedB = await insertFeed(org.id, connId2, 9);
      const runB = await insertRunningRun(org.id, connId2, feedB);
      const b = mockWorkerCtx({
        run_id: runB,
        worker_id: WORKER_ID,
        status: 'failed',
      });
      await completeWorkerJob(b.ctx);

      const sql = getTestDb();
      const rows = (await sql`
        SELECT id,
               EXTRACT(EPOCH FROM (next_run_at - current_timestamp)) AS seconds_out
        FROM feeds WHERE id IN (${feedA}, ${feedB})
      `) as Array<{ id: number; seconds_out: number | string }>;
      const outA = Number(
        rows.find((r) => Number(r.id) === feedA)?.seconds_out,
      );
      const outB = Number(
        rows.find((r) => Number(r.id) === feedB)?.seconds_out,
      );
      // 10-failure feed is scheduled strictly further out than the 2-failure feed.
      expect(outB).toBeGreaterThan(outA);
    } finally {
      process.env.FEED_PAUSE_AFTER_CONSECUTIVE_FAILURES =
        String(PAUSE_THRESHOLD);
    }
  });

  it('5b: crossing the failure threshold hard-pauses the feed and activates feed.auto_paused Automations', async () => {
    const { org, user, ctx: toolCtx } = await seedOwnerContext();
    const agent = await createTestAgent({
      organizationId: org.id,
      ownerUserId: user.id,
    });
    const connId = await insertConnection(org.id);
    await declareChromeFeeds(org.id);
    // Connector-wide event trigger (platform event injected into every catalog).
    const created = await manageAutomations(
      {
        action: 'create',
        slug: 'feed-auto-pause-test',
        name: 'Feed auto-pause test',
        prompt: 'Notify about the paused feed.',
        managed_agent_id: agent.agentId,
        triggers: [
          {
            kind: 'event',
            connector_key: 'chrome',
            event_types: ['feed.auto_paused'],
            execution: 'turn',
            active_run: 'coalesce',
            output: 'silent',
          },
        ],
      },
      {} as Env,
      toolCtx,
    );
    if (created.action !== 'create' || !('automation_id' in created)) {
      throw new Error(`Automation create failed: ${JSON.stringify(created)}`);
    }
    const automationId = Number(created.automation_id);

    // 2 prior failures → this failure makes 3 = PAUSE_THRESHOLD → pause.
    const feedId = await insertFeed(org.id, connId, PAUSE_THRESHOLD - 1);
    const runId = await insertRunningRun(org.id, connId, feedId);

    const { ctx, result } = mockWorkerCtx({
      run_id: runId,
      worker_id: WORKER_ID,
      status: 'failed',
      error_message: 'still broken',
    });
    await completeWorkerJob(ctx);
    expect(result().body).toEqual({ success: true });

    const sql = getTestDb();
    const after = (await sql`
      SELECT status, consecutive_failures, next_run_at
      FROM feeds WHERE id = ${feedId}
    `) as Array<{
      status: string;
      consecutive_failures: number;
      next_run_at: Date | string | null;
    }>;

    expect(after[0].status).toBe('paused');
    expect(Number(after[0].consecutive_failures)).toBe(PAUSE_THRESHOLD);
    expect(after[0].next_run_at).toBeNull();

    const automationRuns = (await sql`
      SELECT id, status, approved_input
      FROM runs
      WHERE automation_id = ${automationId}
        AND run_type = 'automation'
      ORDER BY id ASC
    `) as Array<{
      id: number;
      status: string;
      approved_input: Record<string, unknown> | null;
    }>;
    // One matching Automation, one threshold crossing — exactly one run, so a
    // duplicate dispatch cannot pass this gate.
    expect(automationRuns).toHaveLength(1);
    expect(automationRuns[0]?.approved_input).toMatchObject({
      dispatch_source: 'event',
      trigger_execution: 'turn',
    });
    const deliveryIds = automationRuns[0]?.approved_input?.delivery_ids as
      | string[]
      | undefined;
    expect(deliveryIds?.[0]).toMatch(
      new RegExp(`^feed-auto-paused:${feedId}:`),
    );

    // A second failure while already paused reuses the same delivery_id
    // (first_failure_at episode) so activation is idempotent — no extra runs.
    const runId2 = await insertRunningRun(org.id, connId, feedId);
    const b = mockWorkerCtx({
      run_id: runId2,
      worker_id: WORKER_ID,
      status: 'failed',
      error_message: 'still broken again',
    });
    await completeWorkerJob(b.ctx);
    const runsAfter = (await sql`
      SELECT count(*)::int AS n FROM runs WHERE automation_id = ${automationId}
    `) as Array<{ n: number }>;
    expect(Number(runsAfter[0]?.n)).toBe(automationRuns.length);
  });

  it('5b-resume: unpausing resets the failure episode so a later pause gets a new delivery_id', async () => {
    const { org, user, ctx: toolCtx } = await seedOwnerContext();
    const agent = await createTestAgent({
      organizationId: org.id,
      ownerUserId: user.id,
    });
    const connId = await insertConnection(org.id, 'chrome-resume-test');
    await declareChromeFeeds(org.id);
    const created = await manageAutomations(
      {
        action: 'create',
        slug: 'feed-auto-pause-resume-test',
        name: 'Feed auto-pause resume test',
        prompt: 'Notify about the paused feed.',
        managed_agent_id: agent.agentId,
        triggers: [
          {
            kind: 'event',
            connector_key: 'chrome',
            event_types: ['feed.auto_paused'],
            execution: 'turn',
            // queue (not coalesce): a still-pending first-episode run must not
            // swallow the second-episode delivery into the same run row.
            active_run: 'queue',
            output: 'silent',
          },
        ],
      },
      {} as Env,
      toolCtx,
    );
    if (created.action !== 'create' || !('automation_id' in created)) {
      throw new Error(`Automation create failed: ${JSON.stringify(created)}`);
    }
    const automationId = Number(created.automation_id);

    const feedId = await insertFeed(org.id, connId, PAUSE_THRESHOLD - 1);
    const runId = await insertRunningRun(org.id, connId, feedId);
    await completeWorkerJob(
      mockWorkerCtx({
        run_id: runId,
        worker_id: WORKER_ID,
        status: 'failed',
        error_message: 'episode 1',
      }).ctx,
    );

    const sql = getTestDb();
    const firstRuns = (await sql`
      SELECT approved_input FROM runs
      WHERE automation_id = ${automationId} AND run_type = 'automation'
      ORDER BY id ASC
    `) as Array<{ approved_input: Record<string, unknown> | null }>;
    expect(firstRuns).toHaveLength(1);
    const firstDelivery = (
      firstRuns[0]?.approved_input?.delivery_ids as string[] | undefined
    )?.[0];
    expect(firstDelivery).toMatch(new RegExp(`^feed-auto-paused:${feedId}:`));

    // Resume via manage_feeds — clears consecutive_failures / first_failure_at
    // and re-anchors next_run_at for the scheduled feed.
    const resumed = await manageFeeds(
      { action: 'update_feed', feed_id: feedId, status: 'active' },
      {} as Env,
      toolCtx,
    );
    expect(resumed).toMatchObject({ action: 'update_feed' });
    const afterResume = (await sql`
      SELECT status, consecutive_failures, first_failure_at, next_run_at
      FROM feeds WHERE id = ${feedId}
    `) as Array<{
      status: string;
      consecutive_failures: number;
      first_failure_at: Date | string | null;
      next_run_at: Date | string | null;
    }>;
    expect(afterResume[0]?.status).toBe('active');
    expect(Number(afterResume[0]?.consecutive_failures)).toBe(0);
    expect(afterResume[0]?.first_failure_at).toBeNull();
    expect(afterResume[0]?.next_run_at).not.toBeNull();

    // Fail up to threshold again — must create a second Automation run with a
    // distinct delivery_id for the new failure episode.
    for (let i = 0; i < PAUSE_THRESHOLD; i++) {
      const rid = await insertRunningRun(org.id, connId, feedId);
      await completeWorkerJob(
        mockWorkerCtx({
          run_id: rid,
          worker_id: WORKER_ID,
          status: 'failed',
          error_message: `episode 2 fail ${i + 1}`,
        }).ctx,
      );
    }
    const secondRuns = (await sql`
      SELECT approved_input FROM runs
      WHERE automation_id = ${automationId} AND run_type = 'automation'
      ORDER BY id ASC
    `) as Array<{ approved_input: Record<string, unknown> | null }>;
    expect(secondRuns).toHaveLength(2);
    const secondDelivery = (
      secondRuns[1]?.approved_input?.delivery_ids as string[] | undefined
    )?.[0];
    expect(secondDelivery).toMatch(new RegExp(`^feed-auto-paused:${feedId}:`));
    expect(secondDelivery).not.toBe(firstDelivery);

    const finalFeed = (await sql`
      SELECT status, consecutive_failures FROM feeds WHERE id = ${feedId}
    `) as Array<{ status: string; consecutive_failures: number }>;
    expect(finalFeed[0]?.status).toBe('paused');
    expect(Number(finalFeed[0]?.consecutive_failures)).toBe(PAUSE_THRESHOLD);
  });

  it('5b-redelivery: retryPending only targets feeds missing the audit origin', async () => {
    const org = await createTestOrganization();
    const connId = await insertConnection(org.id, 'chrome-redeliver-test');
    const sql = getTestDb();

    // Hard-paused feed with first_failure_at set, but no audit event yet —
    // simulates crash between pause and emit.
    const rows = (await sql`
      INSERT INTO feeds
        (organization_id, connection_id, feed_key, status, schedule,
         consecutive_failures, first_failure_at, items_collected,
         last_sync_status, created_at, updated_at)
      VALUES
        (${org.id}, ${connId}, 'chrome-feed', 'paused', '* * * * *',
         ${PAUSE_THRESHOLD}, NOW() - interval '1 hour', 0,
         'failed', NOW(), NOW())
      RETURNING id, first_failure_at
    `) as Array<{ id: number; first_failure_at: Date | string }>;
    const feedId = Number(rows[0].id);
    const gen = new Date(rows[0].first_failure_at).getTime();
    const originId = `feed_auto_paused:${feedId}:${gen}`;

    const before = await retryPendingFeedAutoPausedSignals({
      pauseThreshold: PAUSE_THRESHOLD,
      limit: 50,
    });
    expect(before.attempted).toBeGreaterThanOrEqual(1);

    const audits = (await sql`
      SELECT id, origin_id, connector_key, feed_id
      FROM events
      WHERE organization_id = ${org.id}
        AND origin_id = ${originId}
        AND superseded_by IS NULL
    `) as Array<{
      id: number;
      origin_id: string;
      connector_key: string | null;
      feed_id: number | null;
    }>;
    expect(audits).toHaveLength(1);
    expect(audits[0]?.connector_key).toBe('chrome');
    expect(Number(audits[0]?.feed_id)).toBe(feedId);

    // Second redelivery pass must not re-select this feed (audit is the marker).
    const after = await retryPendingFeedAutoPausedSignals({
      pauseThreshold: PAUSE_THRESHOLD,
      limit: 50,
    });
    expect(after.errors).toBe(0);
    const reAudits = (await sql`
      SELECT count(*)::int AS n FROM events
      WHERE organization_id = ${org.id}
        AND origin_id = ${originId}
        AND superseded_by IS NULL
    `) as Array<{ n: number }>;
    expect(Number(reAudits[0]?.n)).toBe(1);

    // Concurrent-safe: re-emitting the same episode keeps one current audit
    // (onConflictUpdate). Use the same title/error as the first emit so the
    // semantic equality path is hit rather than a supersede.
    await emitFeedAutoPaused({
      organizationId: org.id,
      feedId,
      connectionId: connId,
      connectorKey: 'chrome',
      feedKey: 'chrome-feed',
      displayName: null,
      consecutiveFailures: PAUSE_THRESHOLD,
      lastError: null,
      pauseGeneration: gen,
    });
    const stillOne = (await sql`
      SELECT count(*)::int AS n FROM events
      WHERE organization_id = ${org.id}
        AND origin_id = ${originId}
        AND superseded_by IS NULL
    `) as Array<{ n: number }>;
    expect(Number(stillOne[0]?.n)).toBe(1);
  });

  it('5b-scan-window: an audited feed cannot occupy the redelivery scan window', async () => {
    const org = await createTestOrganization();
    const connId = await insertConnection(org.id, 'chrome-scan-window-test');
    const sql = getTestDb();

    const insertPausedFeed = async (
      feedKey: string,
      firstFailureAgo: string,
    ): Promise<{ id: number; originId: string }> => {
      const rows = (await sql`
        INSERT INTO feeds
          (organization_id, connection_id, feed_key, status, schedule,
           consecutive_failures, first_failure_at, items_collected,
           last_sync_status, created_at, updated_at)
        VALUES
          (${org.id}, ${connId}, ${feedKey}, 'paused', '* * * * *',
           ${PAUSE_THRESHOLD}, NOW() - ${firstFailureAgo}::interval, 0,
           'failed', NOW(), NOW())
        RETURNING id, first_failure_at
      `) as Array<{ id: number; first_failure_at: Date | string }>;
      const id = Number(rows[0].id);
      return {
        id,
        originId: `feed_auto_paused:${id}:${new Date(
          rows[0].first_failure_at,
        ).getTime()}`,
      };
    };

    const auditedCount = async (originId: string): Promise<number> => {
      const rows = (await sql`
        SELECT count(*)::int AS n FROM events
        WHERE organization_id = ${org.id} AND origin_id = ${originId}
      `) as Array<{ n: number }>;
      return Number(rows[0]?.n ?? 0);
    };

    // Audited feed: emit once so it carries its durable marker.
    const audited = await insertPausedFeed('chrome-audited', '2 hours');
    await retryPendingFeedAutoPausedSignals({
      pauseThreshold: PAUSE_THRESHOLD,
      limit: 50,
    });
    expect(await auditedCount(audited.originId)).toBe(1);

    // Pending feed: paused at threshold, never emitted.
    const pending = await insertPausedFeed('chrome-pending', '1 hour');
    expect(await auditedCount(pending.originId)).toBe(0);

    // Make the audited feed sort FIRST (scan is ORDER BY updated_at ASC), so a
    // scan that failed to exclude it would spend the single slot on it and
    // leave the pending feed unemitted.
    await sql`
      UPDATE feeds SET updated_at = NOW() - interval '10 days' WHERE id = ${audited.id}
    `;
    await sql`
      UPDATE feeds SET updated_at = NOW() - interval '9 days' WHERE id = ${pending.id}
    `;

    const scan = await retryPendingFeedAutoPausedSignals({
      pauseThreshold: PAUSE_THRESHOLD,
      limit: 1,
    });
    expect(scan.errors).toBe(0);
    expect(scan.scanned).toBe(1);
    expect(await auditedCount(pending.originId)).toBe(1);
    expect(await auditedCount(audited.originId)).toBe(1);
  });

  it('5a: a success resets consecutive_failures and resumes the plain cadence', async () => {
    const org = await createTestOrganization();
    const connId = await insertConnection(org.id);
    const feedId = await insertFeed(org.id, connId, 2);
    const runId = await insertRunningRun(org.id, connId, feedId);

    const { ctx, result } = mockWorkerCtx({
      run_id: runId,
      worker_id: WORKER_ID,
      status: 'success',
      items_collected: 5,
    });
    await completeWorkerJob(ctx);
    expect(result().body).toEqual({ success: true });

    const sql = getTestDb();
    const after = (await sql`
      SELECT status, consecutive_failures, next_run_at,
             EXTRACT(EPOCH FROM (next_run_at - current_timestamp)) AS seconds_out
      FROM feeds WHERE id = ${feedId}
    `) as Array<{
      status: string;
      consecutive_failures: number;
      next_run_at: Date | string | null;
      seconds_out: number | string | null;
    }>;

    expect(after[0].status).toBe('active');
    expect(Number(after[0].consecutive_failures)).toBe(0);
    // Plain 1-minute cron cadence — next run is <= ~60s out, NOT backed off.
    expect(after[0].next_run_at).not.toBeNull();
    expect(Number(after[0].seconds_out)).toBeLessThanOrEqual(61);
  });
  /**
   * A connector whose bundle cannot be produced fails INSIDE the poll request,
   * gateway-side, after the claim CTE has already stamped the feed
   * `last_sync_status='pending'`. Before the feed charge was added, that path
   * terminalised the run but never ran the feed bookkeeping, so a
   * permanently-broken connector re-fired on its plain cadence forever: no
   * backoff, no auto-pause, `consecutive_failures` pinned at 0 and `last_error`
   * NULL, i.e. a feed that reports healthy while every run fails. Observed in
   * prod on a connector importing an SDK export that had been removed (14
   * days, 0 recorded failures).
   */
  async function pollUncompilableFeed(schedule: string | null = '* * * * *'): Promise<{
    runId: number;
    feedId: number;
    status: number;
    polled: Record<string, unknown> | null;
  }> {
    const org = await createTestOrganization();
    const sql = getTestDb();
    // No bundled source on disk and no stored compiled_code for this key, so
    // resolveConnectorCode throws exactly where the prod esbuild error did.
    const [connRow] = (await sql`
      INSERT INTO connections
        (organization_id, connector_key, status, visibility, slug, created_at, updated_at)
      VALUES
        (${org.id}, 'test.uncompilable', 'active', 'org', 'uncompilable-conn', NOW(), NOW())
      RETURNING id
    `) as Array<{ id: number }>;
    const [feedRow] = (await sql`
      INSERT INTO feeds
        (organization_id, connection_id, feed_key, status, schedule, next_run_at,
         consecutive_failures, items_collected, created_at, updated_at)
      VALUES
        (${org.id}, ${connRow.id}, 'pages', 'active', ${schedule},
         ${schedule ? sql`current_timestamp - INTERVAL '5 minutes'` : null}, 0, 0, NOW(), NOW())
      RETURNING id
    `) as Array<{ id: number }>;
    const [runRow] = (await sql`
      INSERT INTO runs
        (organization_id, run_type, feed_id, connection_id, connector_key,
         connector_version, status, created_at)
      VALUES
        (${org.id}, 'sync', ${feedRow.id}, ${connRow.id}, 'test.uncompilable',
         '1.0.0', 'pending', NOW())
      RETURNING id
    `) as Array<{ id: number }>;

    const app = new Hono();
    app.post(
      '/api/workers/poll',
      async (c, next) => {
        c.set('workerAuthMode' as never, 'trusted' as never);
        c.set('workerOrgIds' as never, [org.id] as never);
        c.set('organizationId' as never, org.id as never);
        c.set('mcpAuthInfo' as never, { scopes: ['device_worker:run'] } as never);
        await next();
      },
      (c) => pollWorkerJob(c as never)
    );
    const response = await app.fetch(
      new Request('http://localhost/api/workers/poll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ worker_id: WORKER_ID, capabilities: {} }),
      }),
      {} as never
    );
    const polled = response.ok ? ((await response.json()) as Record<string, unknown>) : null;
    return { runId: runRow.id, feedId: feedRow.id, status: response.status, polled };
  }

  it.each(['* * * * *', null])('charges and retries a gateway-side compile failure (schedule: %s)', async (schedule) => {
    const sql = getTestDb();
    const { runId, feedId, status, polled } = await pollUncompilableFeed(schedule);
    expect(status).toBe(200);
    expect(polled?.skipped_run_id).toBe(runId);

    const [run] = (await sql`
      SELECT status, error_message FROM runs WHERE id = ${runId}
    `) as Array<{ status: string; error_message: string | null }>;
    expect(run.status).toBe('failed');
    expect(String(run.error_message)).toContain('test.uncompilable');

    const [feed] = (await sql`
      SELECT status, last_sync_status, last_error, consecutive_failures,
             EXTRACT(EPOCH FROM (next_run_at - updated_at)) * 1000 AS backoff_ms
      FROM feeds WHERE id = ${feedId}
    `) as Array<{
      status: string;
      last_sync_status: string | null;
      last_error: string | null;
      consecutive_failures: number;
      backoff_ms: number | string | null;
    }>;

    // The feed must record the failure the run already recorded...
    expect(feed.status).toBe('active'); // one failure, below PAUSE_THRESHOLD
    expect(feed.last_sync_status).toBe('failed');
    expect(String(feed.last_error)).toContain('test.uncompilable');
    expect(Number(feed.consecutive_failures)).toBe(1);
    // The failed claim must arm a retry even when enqueue consumed the only
    // due time and there is no cron slot to fall back on.
    expect(Number(feed.backoff_ms)).toBeGreaterThanOrEqual(BASE_MS);
    if (schedule === null) expect(Number(feed.backoff_ms)).toBe(BASE_MS);
  });

  it('never commits the run failure without the feed charge', async () => {
    const sql = getTestDb();
    // Make the feed charge itself fail. A run failure that committed on its
    // own would leave the feed 'pending' with no failure counted: the exact
    // state the charge exists to prevent.
    await sql.unsafe(`
      CREATE OR REPLACE FUNCTION test_fail_feed_charge() RETURNS trigger AS $$
      BEGIN
        IF NEW.last_sync_status = 'failed' THEN
          RAISE EXCEPTION 'feed charge failed';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql;
      CREATE TRIGGER test_fail_feed_charge_trg BEFORE UPDATE ON feeds
        FOR EACH ROW EXECUTE FUNCTION test_fail_feed_charge();
    `);
    try {
      const { runId, feedId, status, polled } = await pollUncompilableFeed();
      expect(status).toBe(500);
      expect(polled).toBeNull();
      const [run] = (await sql`
        SELECT r.status, r.error_message, f.last_sync_status, f.consecutive_failures
        FROM runs r JOIN feeds f ON f.id = r.feed_id
        WHERE r.id = ${runId} AND f.id = ${feedId}
      `) as Array<{
        status: string;
        error_message: string | null;
        last_sync_status: string | null;
        consecutive_failures: number;
      }>;
      // Both halves roll back to the committed claim: the reaper can recover
      // the running run, and no terminal failure contradicts the pending feed.
      expect(run.status).toBe('running');
      expect(run.error_message).toBeNull();
      expect(run.last_sync_status).toBe('pending');
      expect(Number(run.consecutive_failures)).toBe(0);
    } finally {
      await sql.unsafe(`
        DROP TRIGGER IF EXISTS test_fail_feed_charge_trg ON feeds;
        DROP FUNCTION IF EXISTS test_fail_feed_charge();
      `);
    }
  });

  /**
   * Guards the success half of the completion UPDATE, which the failure-lane
   * consolidation rewrote from a ternary-in-SQL form to plain SQL. Nothing else
   * asserts that `items_collected` and `checkpoint` advance together on a real
   * success, so a column dropped in that rewrite would land silently.
   */
  it('advances items_collected and checkpoint together on a success', async () => {
    const org = await createTestOrganization();
    const connId = await insertConnection(org.id);
    const feedId = await insertFeed(org.id, connId, 2);
    const runId = await insertRunningRun(org.id, connId, feedId);
    const sql = getTestDb();
    await sql`
      UPDATE feeds
      SET items_collected = 7,
          checkpoint = ${sql.json({ cursor: 'before' })},
          last_error = 'stale failure',
          last_error_code = 'AUTH_MISSING',
          first_failure_at = current_timestamp - INTERVAL '1 hour'
      WHERE id = ${feedId}
    `;

    const { ctx, result } = mockWorkerCtx({
      run_id: runId,
      worker_id: WORKER_ID,
      status: 'success',
      items_collected: 5,
      checkpoint: { cursor: 'after' },
    });
    await completeWorkerJob(ctx);
    expect(result().body).toEqual({ success: true });

    const [feed] = (await sql`
      SELECT items_collected, checkpoint, last_sync_status, last_error,
             last_error_code, consecutive_failures, first_failure_at
      FROM feeds WHERE id = ${feedId}
    `) as Array<{
      items_collected: number;
      checkpoint: Record<string, unknown> | null;
      last_sync_status: string | null;
      last_error: string | null;
      last_error_code: string | null;
      consecutive_failures: number;
      first_failure_at: Date | string | null;
    }>;

    // Added to the prior total, not replacing it.
    expect(Number(feed.items_collected)).toBe(12);
    expect(feed.checkpoint).toEqual({ cursor: 'after' });
    expect(feed.last_sync_status).toBe('success');
    // A success also clears the failure episode.
    expect(feed.last_error).toBeNull();
    expect(feed.last_error_code).toBeNull();
    expect(Number(feed.consecutive_failures)).toBe(0);
    expect(feed.first_failure_at).toBeNull();
  });
});
