/**
 * Embedding backfill dispatcher.
 *
 * Fills the configured model's vector space for events that have none (agent
 * memory is never embedded inline, so this is its only embedding path). Each
 * dispatch creates at most one 'embed_backfill' run per organization; the
 * worker claims it, embeds the batch through the embeddings service, and
 * reports back through /api/workers/complete-embeddings.
 *
 * Two callers drive it:
 *   - the scheduled tick (`embedBackfillCron()`), which finds new backlog and
 *     retries after a failure once its backoff has elapsed;
 *   - every successful batch completion, which queues the next batch at once.
 *     A backlog therefore drains at the embeddings service's pace instead of
 *     one batch per tick, and keeps draining when the discovery scan below is
 *     skipped.
 */

import { getDb, pgBigintArray } from '../db/client';
import type { DbClient } from '../db/client';
import type { Env } from '../index';
import { getConfiguredEmbeddingModel, needsEmbeddingSql } from '../utils/embeddings';
import logger from '../utils/logger';
import { isQueryCanceled } from '../utils/pg-errors';
import { ACTIVE_RUN_STATUSES, runStatusLiteral } from '../utils/run-statuses';

// The embeddings service rejects a request with more than 256 texts
// (MAX_TEXTS_PER_REQUEST in packages/embeddings/src/server.ts). The worker
// splits a run into smaller requests itself, but a run never asks for more
// than the service could take in one.
const MAX_BATCH_SIZE = 256;
const DEFAULT_BATCH_SIZE = 256;

/** Events per embed_backfill run: EMBED_BACKFILL_BATCH_SIZE, clamped to [1, 256]. */
function embedBackfillBatchSize(): number {
  const parsed = Number.parseInt(process.env.EMBED_BACKFILL_BATCH_SIZE || '', 10);
  if (!Number.isFinite(parsed)) return DEFAULT_BATCH_SIZE;
  return Math.min(MAX_BATCH_SIZE, Math.max(1, parsed));
}

/**
 * Cron for the scheduled tick: every EMBED_BACKFILL_INTERVAL_MINUTES minutes,
 * clamped to [1, 60], default 1. The tick is discovery and failure recovery;
 * a backlog already being drained does not wait for it.
 */
export function embedBackfillCron(): string {
  const parsed = Number.parseInt(process.env.EMBED_BACKFILL_INTERVAL_MINUTES || '', 10);
  const minutes = Number.isFinite(parsed) ? Math.min(60, Math.max(1, parsed)) : 1;
  if (minutes === 1) return '* * * * *';
  if (minutes === 60) return '0 * * * *';
  return `*/${minutes} * * * *`;
}

// Discovery examines a fixed number of the newest text events rather than
// searching for a fixed number of unembedded ones. The old "newest N
// unembedded rows" scan had no bound on the rows it walked: with fewer than N
// unembedded rows in the table (a fresh 3,400-event import, or an org whose
// rows all have an active run excluded) it read the entire events table and
// hit its statement_timeout every cycle, so nothing was dispatched at all.
// Examining a fixed window costs the same whatever the backlog looks like.
// Every other walk here is bounded the same way: a continuing org's next batch
// examines the RECENT_WINDOW text events just below its previous batch, so a
// backlog deeper than the window drains one window at a time.
const RECENT_WINDOW = 5000;

// An org whose backlog lies entirely below the window and that has no recent
// run to continue (a dormant org after an embedding model swap, say) is found
// by the original scan: the newest DORMANT_SCAN_LIMIT unembedded rows,
// grouped by org. Its walk is unbounded by design, which is why the window
// replaced it as discovery, so it runs only on a scheduled tick with nothing
// else to dispatch, at most every DORMANT_SCAN_EVERY_MINUTES (the old
// cadence), under the same statement_timeout. Its rows seed the org's first
// batch, and continuation drains the rest.
const DORMANT_SCAN_LIMIT = 5000;
const DORMANT_SCAN_EVERY_MINUTES = 5;

// Hard ceiling on every dispatcher statement. The dispatcher's queries are
// bounded by design, but the shared single-instance DB node must never again
// take a scan heavy enough to starve the Postgres liveness probe, which CNPG
// answers by RESTARTING the primary (incident 2026-06-22: the old discovery
// scan hit 14.5s and took prod down). A statement that hits the ceiling is
// cancelled and its step is skipped; the next dispatch retries it.
// Overridable for ops/tests.
const STATEMENT_TIMEOUT = process.env.EMBED_BACKFILL_SCAN_TIMEOUT || '8s';

// Concurrent embed_backfill runs across all organizations. Each run POSTs to
// the SINGLE embeddings service, which runs one inference at a time. N
// concurrent runs serialize there and, on a CPU-constrained node, blew past
// the worker's embed timeout: every run aborted, the events re-queued, and the
// backlog never drained (congestion collapse: incident 2026-06-24,
// embed_backfill 0-completed for hours, EmbedBackfillFailing firing). Default
// 1 keeps embed pressure serial; raise it only where the embeddings tier is
// genuinely horizontally scaled. Enforced under an advisory lock, so the
// scheduled tick and completions on any replica never exceed it together.
function maxConcurrentRuns(): number {
  const parsed = Number.parseInt(process.env.EMBED_BACKFILL_MAX_ORGS_PER_TICK || '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

// Recent embed_backfill runs, newest first, are the dispatcher's only state:
// they say which org was served last, which batch to continue below, and
// whether the embeddings service has been failing. Read from the newest
// HISTORY_RUN_SPAN runs of any type, so the read stays bounded when
// embed_backfill runs are rare among them.
const HISTORY_LIMIT = 128;
const HISTORY_RUN_SPAN = 250_000;

// Backoff after failed runs, from the latest failure: 30s, 1m, 2m, ... capped
// at 15 minutes. It follows failures only, never backlog size; one successful
// run resets it. A failure is any failed or timed-out run: the worker fails a
// run when the embeddings service errors or exceeds its timeout.
const BACKOFF_BASE_SECONDS = 30;
const BACKOFF_MAX_SECONDS = 15 * 60;

const FAILED_STATUSES = new Set(['failed', 'timeout']);
const ACTIVE_STATUSES = new Set<string>(ACTIVE_RUN_STATUSES);

interface BackfillResult {
  organizations: number;
  runsCreated: number;
  totalEvents: number;
}

interface HistoryRow {
  id: number;
  organization_id: string;
  status: string;
  batch_len: number;
  age_seconds: number;
}

/** How an org's next batch relates to its latest run. */
interface Continuation {
  previousRunId: number;
  /** The latest run failed: its unembedded events go first. */
  retry: boolean;
}

interface Candidate {
  organizationId: string;
  /** Index of the org's latest run in history; Infinity when absent. */
  servedRank: number;
  /** Unembedded events already found for the org (window or dormant scan), newest first. */
  foundIds: number[];
  continuation?: Continuation;
}

// A row needs (re)embedding when it has no representative (chunk 0) vector for
// the configured model. The shared predicate (utils/embeddings) keeps this
// identical to the worker fetch. The deployment's configured model, not a
// caller override: this job fills the default space, and the run it creates is
// drained by a worker reading the same env var.
function needsEmbeddingPredicate(alias: string): string {
  return needsEmbeddingSql(alias, getConfiguredEmbeddingModel());
}

/** Run `fn` in a savepoint; a cancelled statement yields null instead of aborting the transaction. */
async function bounded<T>(tx: DbClient, step: string, fn: (sp: DbClient) => Promise<T>): Promise<T | null> {
  try {
    return await tx.savepoint(fn);
  } catch (error) {
    if (!isQueryCanceled(error)) throw error;
    logger.warn(
      { timeout: STATEMENT_TIMEOUT, step },
      '[EmbedBackfill] Statement exceeded statement_timeout — step skipped to protect DB CPU'
    );
    return null;
  }
}

/**
 * Unembedded, live events among the newest RECENT_WINDOW text events, newest
 * first, grouped by org. Read-only and bounded by STATEMENT_TIMEOUT; a
 * cancelled scan returns no fresh backlog and the dispatch still continues
 * existing drains.
 */
async function scanRecentWindow(): Promise<Map<string, number[]>> {
  const sql = getDb();
  try {
    const rows = await sql.begin(async (tx) => {
      await tx`SET TRANSACTION READ ONLY`;
      await tx.unsafe(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
      return await tx<{ id: string | number; organization_id: string }>`
        SELECT w.id, w.organization_id
        FROM (
          SELECT e.id, e.organization_id, e.created_at, e.superseded_by
          FROM events e
          WHERE e.payload_text IS NOT NULL
            AND e.payload_text != ''
          ORDER BY e.created_at DESC, e.id DESC
          LIMIT ${RECENT_WINDOW}
        ) w
        WHERE w.superseded_by IS NULL
          AND ${tx.unsafe(needsEmbeddingPredicate('w'))}
        ORDER BY w.created_at DESC, w.id DESC
      `;
    });
    return groupByOrg(rows);
  } catch (error) {
    if (!isQueryCanceled(error)) throw error;
    logger.warn(
      { timeout: STATEMENT_TIMEOUT },
      '[EmbedBackfill] Recent-window scan exceeded statement_timeout — no new backlog this dispatch; drains in progress continue'
    );
    return new Map();
  }
}

function groupByOrg(rows: ReadonlyArray<{ id: string | number; organization_id: string }>): Map<string, number[]> {
  const byOrg = new Map<string, number[]>();
  for (const row of rows) {
    const ids = byOrg.get(row.organization_id);
    if (ids) ids.push(Number(row.id));
    else byOrg.set(row.organization_id, [Number(row.id)]);
  }
  return byOrg;
}

/** The newest unembedded, live events anywhere, newest first, grouped by org. */
async function scanDormantBacklog(tx: DbClient): Promise<Map<string, number[]>> {
  const rows = await tx<{ id: string | number; organization_id: string }>`
    SELECT e.id, e.organization_id
    FROM events e
    WHERE e.payload_text IS NOT NULL
      AND e.payload_text != ''
      AND e.superseded_by IS NULL
      AND ${tx.unsafe(needsEmbeddingPredicate('e'))}
    ORDER BY e.created_at DESC, e.id DESC
    LIMIT ${DORMANT_SCAN_LIMIT}
  `;
  return groupByOrg(rows);
}

async function readHistory(tx: DbClient): Promise<HistoryRow[]> {
  const rows = await tx<{
    id: string | number;
    organization_id: string;
    status: string;
    batch_len: string | number;
    age_seconds: string | number;
  }>`
    SELECT r.id, r.organization_id, r.status,
           CASE WHEN jsonb_typeof(r.action_input->'event_ids') = 'array'
                THEN jsonb_array_length(r.action_input->'event_ids') ELSE 0 END AS batch_len,
           EXTRACT(EPOCH FROM now() - COALESCE(r.completed_at, r.last_heartbeat_at, r.claimed_at, r.created_at))
             AS age_seconds
    FROM runs r
    WHERE r.run_type = 'embed_backfill'
      AND r.id > (SELECT COALESCE(max(id), 0) FROM runs) - ${HISTORY_RUN_SPAN}
    ORDER BY r.id DESC
    LIMIT ${HISTORY_LIMIT}
  `;
  return rows.map((row) => ({
    id: Number(row.id),
    organization_id: row.organization_id,
    status: row.status,
    batch_len: Number(row.batch_len),
    age_seconds: Number(row.age_seconds),
  }));
}

/** Seconds still to wait after the latest run of a failure streak, or 0. */
function backoffRemainingSeconds(history: readonly HistoryRow[]): number {
  let failures = 0;
  let latestFailureAge = 0;
  for (const run of history) {
    if (ACTIVE_STATUSES.has(run.status)) continue;
    if (!FAILED_STATUSES.has(run.status)) {
      if (run.status === 'completed') break;
      continue;
    }
    if (failures === 0) latestFailureAge = run.age_seconds;
    failures++;
  }
  if (failures === 0) return 0;
  const backoff = Math.min(BACKOFF_MAX_SECONDS, BACKOFF_BASE_SECONDS * 2 ** (failures - 1));
  return Math.max(0, backoff - latestFailureAge);
}

/**
 * Orgs that may receive the next run, least recently served first. Each org
 * with backlog gets one batch per rotation, so a huge backlog cannot starve a
 * small one: a newly arrived org is served before the next batch of an org
 * already draining.
 */
function rankCandidates(
  history: readonly HistoryRow[],
  fresh: ReadonlyMap<string, number[]>,
  activeOrgs: ReadonlySet<string>,
  batchSize: number
): Candidate[] {
  const candidates = new Map<string, Candidate>();
  history.forEach((run, rank) => {
    if (candidates.has(run.organization_id) || activeOrgs.has(run.organization_id)) return;
    // The org's latest run decides whether to continue it: a full completed
    // batch means more is likely below it; a failed one is retried.
    const failed = FAILED_STATUSES.has(run.status);
    const full = run.status === 'completed' && run.batch_len >= batchSize;
    candidates.set(run.organization_id, {
      organizationId: run.organization_id,
      servedRank: rank,
      foundIds: [],
      ...(failed || full ? { continuation: { previousRunId: run.id, retry: failed } } : {}),
    });
  });
  for (const [organizationId, ids] of fresh) {
    if (activeOrgs.has(organizationId)) continue;
    const known = candidates.get(organizationId);
    if (known) known.foundIds = ids;
    else candidates.set(organizationId, { organizationId, servedRank: Number.POSITIVE_INFINITY, foundIds: ids });
  }
  return [...candidates.values()]
    .filter((candidate) => candidate.continuation || candidate.foundIds.length > 0)
    .sort(
      (a, b) =>
        b.servedRank - a.servedRank ||
        a.foundIds.length - b.foundIds.length ||
        a.organizationId.localeCompare(b.organizationId)
    );
}

// The previous run's events. Shared by the keyset walk and the retry, so both
// read the batch exactly as the run recorded it.
function previousBatch(tx: DbClient, runId: number) {
  return tx`
    SELECT e.id, e.created_at, e.superseded_by
    FROM runs r
    CROSS JOIN LATERAL jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(r.action_input->'event_ids') = 'array'
           THEN r.action_input->'event_ids' ELSE '[]'::jsonb END
    ) AS batch(event_id)
    JOIN events e ON e.id = batch.event_id::bigint
    WHERE r.id = ${runId}
  `;
}

/** The edge of the previous batch as a (created_at, id) row, compared inside SQL. */
function previousBatchEdge(tx: DbClient, runId: number, edge: 'newest' | 'oldest') {
  return tx`(
    SELECT b.created_at, b.id
    FROM (${previousBatch(tx, runId)}) b
    ORDER BY ${edge === 'newest' ? tx`b.created_at DESC, b.id DESC` : tx`b.created_at ASC, b.id ASC`}
    LIMIT 1
  )`;
}

/**
 * Unembedded, live events of one org among the RECENT_WINDOW text events just
 * older than the previous batch, newest first. The keyset bound is computed in
 * the same statement so it keeps Postgres' microsecond precision (a bound read
 * back into JS loses it and skips rows).
 */
async function collectBelow(tx: DbClient, organizationId: string, previousRunId: number, limit: number): Promise<number[]> {
  const rows = await tx<{ id: string | number }>`
    SELECT w.id
    FROM (
      SELECT e.id, e.organization_id, e.created_at, e.superseded_by
      FROM events e
      WHERE e.payload_text IS NOT NULL
        AND e.payload_text != ''
        AND (e.created_at, e.id) < ${previousBatchEdge(tx, previousRunId, 'oldest')}
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT ${RECENT_WINDOW}
    ) w
    WHERE w.organization_id = ${organizationId}
      AND w.superseded_by IS NULL
      AND ${tx.unsafe(needsEmbeddingPredicate('w'))}
    ORDER BY w.created_at DESC, w.id DESC
    LIMIT ${limit}
  `;
  return rows.map((row) => Number(row.id));
}

/** Of `ids` (already known unembedded), those newer than the previous batch, newest first. */
async function newerThanPrevious(tx: DbClient, ids: readonly number[], previousRunId: number): Promise<number[]> {
  if (ids.length === 0) return [];
  const rows = await tx<{ id: string | number }>`
    SELECT e.id
    FROM events e
    WHERE e.id = ANY(${pgBigintArray([...ids])}::bigint[])
      AND (e.created_at, e.id) > ${previousBatchEdge(tx, previousRunId, 'newest')}
    ORDER BY e.created_at DESC, e.id DESC
  `;
  return rows.map((row) => Number(row.id));
}

/** The previous run's events that still need embedding, newest first. */
async function stillUnembedded(tx: DbClient, previousRunId: number): Promise<number[]> {
  const rows = await tx<{ id: string | number }>`
    SELECT b.id
    FROM (${previousBatch(tx, previousRunId)}) b
    WHERE b.superseded_by IS NULL
      AND ${tx.unsafe(needsEmbeddingPredicate('b'))}
    ORDER BY b.created_at DESC, b.id DESC
  `;
  return rows.map((row) => Number(row.id));
}

/**
 * The next batch for one org, newest first. Every source is bounded: ids the
 * window or dormant scan already found, the previous batch itself, and one
 * window of rows below the previous batch.
 *
 * New org: the unembedded events the scan found for it.
 *
 * Continuing org: the failed run's leftovers, then its newly found events
 * newer than the previous batch, then the next ones older than it. The older
 * part walks down from the previous batch, so a deep backlog drains in linear
 * time instead of re-reading everything already embedded above it.
 */
async function buildBatch(tx: DbClient, candidate: Candidate, batchSize: number): Promise<number[]> {
  const { organizationId, continuation, foundIds } = candidate;
  if (!continuation) return foundIds.slice(0, batchSize);

  const ids: number[] = [];
  const add = (more: readonly number[] | null) => {
    for (const id of more ?? []) {
      if (ids.length >= batchSize) return;
      if (!ids.includes(id)) ids.push(id);
    }
  };
  const previous = continuation.previousRunId;
  if (continuation.retry) add(await bounded(tx, 'retry', (sp) => stillUnembedded(sp, previous)));
  if (ids.length < batchSize) add(await bounded(tx, 'newer', (sp) => newerThanPrevious(sp, foundIds, previous)));
  // A full limit, not just the room left: rows already taken above are
  // deduplicated, and a short result is what ends the drain.
  if (ids.length < batchSize) add(await bounded(tx, 'older', (sp) => collectBelow(sp, organizationId, previous, batchSize)));
  return ids;
}

async function insertRun(tx: DbClient, organizationId: string, eventIds: number[]): Promise<boolean> {
  // ON CONFLICT covers idx_runs_active_embed_backfill_per_org against a writer
  // outside this lock (e.g. an older replica mid-rollout).
  const inserted = await tx`
    INSERT INTO runs (
      organization_id, run_type, status,
      approval_status, action_input, created_at
    ) VALUES (
      ${organizationId}, 'embed_backfill', 'pending',
      'auto', ${tx.json({ event_ids: eventIds })},
      current_timestamp
    )
    ON CONFLICT DO NOTHING
    RETURNING id
  `;
  return inserted.length > 0;
}

/**
 * Create the next embed_backfill run(s), up to the concurrency budget.
 * Serialized across replicas by a transaction-scoped advisory lock.
 */
async function dispatchEmbedBackfill(options: { dormantScan: boolean }): Promise<BackfillResult> {
  const fresh = await scanRecentWindow();
  const batchSize = embedBackfillBatchSize();
  const budget = maxConcurrentRuns();

  return await getDb().begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`);
    await tx`SELECT pg_advisory_xact_lock(hashtext('lobu:embed_backfill'), hashtext('dispatch'))`;

    const active = await tx<{ organization_id: string }>`
      SELECT organization_id
      FROM runs
      WHERE run_type = 'embed_backfill'
        AND status = ANY(${runStatusLiteral(ACTIVE_RUN_STATUSES)}::text[])
    `;
    const empty = { organizations: 0, runsCreated: 0, totalEvents: 0 };
    if (active.length >= budget) return empty;

    // Without history the dispatcher cannot honour backoff or fairness, so a
    // cancelled read skips this dispatch; the next one retries.
    const history = await bounded(tx, 'history', readHistory);
    if (!history) return empty;
    const waitSeconds = backoffRemainingSeconds(history);
    if (waitSeconds > 0) {
      logger.info({ wait_seconds: Math.ceil(waitSeconds) }, '[EmbedBackfill] Backing off after failed runs');
      return empty;
    }

    let candidates = rankCandidates(
      history,
      fresh,
      new Set(active.map((row) => row.organization_id)),
      batchSize
    );
    if (candidates.length === 0 && active.length === 0 && options.dormantScan) {
      const dormant = await bounded(tx, 'dormant-scan', scanDormantBacklog);
      candidates = [...(dormant ?? new Map<string, number[]>())]
        .map(([organizationId, foundIds]) => ({
          organizationId,
          servedRank: Number.POSITIVE_INFINITY,
          foundIds,
        }))
        .sort((a, b) => b.foundIds.length - a.foundIds.length);
    }
    let runsCreated = 0;
    let totalEvents = 0;
    for (const candidate of candidates) {
      if (active.length + runsCreated >= budget) break;
      const eventIds = await buildBatch(tx, candidate, batchSize);
      if (eventIds.length === 0) continue;
      if (!(await insertRun(tx, candidate.organizationId, eventIds))) continue;
      runsCreated++;
      totalEvents += eventIds.length;
      logger.info(
        {
          organization_id: candidate.organizationId,
          event_count: eventIds.length,
          continued_from_run_id: candidate.continuation?.previousRunId,
        },
        '[EmbedBackfill] Created run'
      );
    }
    return { organizations: candidates.length, runsCreated, totalEvents };
  });
}

/** Scheduled tick entrypoint. */
export async function triggerEmbedBackfill(_env: Env): Promise<BackfillResult> {
  try {
    return await dispatchEmbedBackfill({
      dormantScan: new Date().getUTCMinutes() % DORMANT_SCAN_EVERY_MINUTES === 0,
    });
  } catch (error) {
    logger.error({ error }, '[EmbedBackfill] Dispatch failed');
    throw error;
  }
}

/**
 * Queue the next batch after a run completed successfully. Fire-and-forget:
 * the worker's completion is acknowledged without waiting, and a dispatch that
 * fails here is retried by the next scheduled tick.
 */
export function dispatchNextEmbedBackfill(): void {
  dispatchEmbedBackfill({ dormantScan: false }).catch((error: unknown) => {
    logger.error({ error }, '[EmbedBackfill] Dispatch after completion failed; the next tick retries');
  });
}
