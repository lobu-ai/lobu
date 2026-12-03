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
 *     one batch per tick.
 */

import { getDb, pgTextArray } from '../db/client';
import type { DbClient } from '../db/client';
import type { Env } from '../index';
import { embeddableEventTextSql, getConfiguredEmbeddingModel, needsEmbeddingSql } from '../utils/embeddings';
import logger from '../utils/logger';
import { isQueryCanceled } from '../utils/pg-errors';
import { ACTIVE_RUN_STATUSES, runStatusLiteral } from '../utils/run-statuses';
import { reconcileEmbeddingOutbox } from './reconcile-embedding-outbox';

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
function embedBackfillIntervalMinutes(): number {
  const parsed = Number.parseInt(process.env.EMBED_BACKFILL_INTERVAL_MINUTES || '', 10);
  return Number.isFinite(parsed) ? Math.min(60, Math.max(1, parsed)) : 1;
}

export function embedBackfillCron(): string {
  const minutes = embedBackfillIntervalMinutes();
  if (minutes === 1) return '* * * * *';
  if (minutes === 60) return '0 * * * *';
  return `*/${minutes} * * * *`;
}

// Hard ceiling on every dispatcher statement. The dispatcher's queries are
// index-bounded by design, but the shared single-instance DB node must never again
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

// Bounded recent history is used for service backoff and least-recently served ordering.
const HISTORY_LIMIT = 128;
const HISTORY_RUN_SPAN = 250_000;
const BACKOFF_BASE_SECONDS = 30;
const BACKOFF_MAX_SECONDS = 15 * 60;
const ACTIVE_STATUSES = new Set<string>(ACTIVE_RUN_STATUSES);

interface BackfillResult {
  organizations: number;
  runsCreated: number;
  totalEvents: number;
}

interface HistoryRow {
  organization_id: string;
  status: string;
  claimed: boolean;
  age_seconds: string | number;
}

async function readHistory(tx: DbClient): Promise<HistoryRow[]> {
  return tx<HistoryRow>`
    SELECT r.organization_id, r.status, r.claimed_at IS NOT NULL AS claimed,
      EXTRACT(EPOCH FROM now() - COALESCE(r.completed_at, r.last_heartbeat_at, r.claimed_at, r.created_at)) AS age_seconds
    FROM runs r
    WHERE r.run_type = 'embed_backfill'
      AND r.id > (SELECT COALESCE(max(id), 0) FROM runs) - ${HISTORY_RUN_SPAN}
    ORDER BY r.id DESC
    LIMIT ${HISTORY_LIMIT}
  `;
}

function backoffRemainingSeconds(history: readonly HistoryRow[]): number {
  let failures = 0;
  let latestFailureAge = 0;
  for (const run of history) {
    if (ACTIVE_STATUSES.has(run.status)) continue;
    if (run.status === 'completed') break;
    if ((run.status !== 'failed' && run.status !== 'timeout') || !run.claimed) continue;
    if (failures === 0) latestFailureAge = Number(run.age_seconds);
    failures++;
  }
  if (failures === 0) return 0;
  const backoff = Math.min(BACKOFF_MAX_SECONDS, BACKOFF_BASE_SECONDS * 2 ** (failures - 1));
  return Math.max(0, backoff - latestFailureAge);
}

/** Enumerate distinct orgs with an index seek per org, then probe for a due row.
 * A large or fully deferred backlog still costs one due probe.
 */
async function dueOrganizations(tx: DbClient, active: string[]): Promise<string[]> {
  const rows = await tx<{ organization_id: string }>`
    WITH RECURSIVE queue_orgs(organization_id) AS (
      (SELECT organization_id FROM event_embedding_outbox ORDER BY organization_id LIMIT 1)
      UNION ALL
      SELECT next.organization_id
      FROM queue_orgs previous
      CROSS JOIN LATERAL (
        SELECT organization_id FROM event_embedding_outbox
        WHERE organization_id > previous.organization_id
        ORDER BY organization_id LIMIT 1
      ) next
    )
    SELECT q.organization_id
    FROM queue_orgs q
    JOIN LATERAL (
      SELECT pending.next_attempt_at, pending.enqueued_at FROM event_embedding_outbox pending
      WHERE pending.organization_id = q.organization_id AND pending.next_attempt_at <= now()
      ORDER BY pending.next_attempt_at, pending.enqueued_at, pending.event_id
      LIMIT 1
    ) due ON true
    WHERE NOT (q.organization_id = ANY(${pgTextArray(active)}::text[]))
    ORDER BY due.next_attempt_at, due.enqueued_at, q.organization_id
  `;
  return rows.map((row) => row.organization_id);
}

async function dueBatch(tx: DbClient, organizationId: string, limit: number, model: string): Promise<number[]> {
  // Bound cleanup while looking past stale rows left by mixed-version writers.
  const scanLimit = Math.max(32, limit * 4);
  const rows = await tx<{ event_id: string | number }>`
    WITH pending AS MATERIALIZED (
      SELECT event_id, next_attempt_at, enqueued_at FROM event_embedding_outbox
      WHERE organization_id = ${organizationId} AND next_attempt_at <= now()
      ORDER BY next_attempt_at, enqueued_at, event_id
      LIMIT ${scanLimit}
    ), eligible AS MATERIALIZED (
      SELECT p.event_id, p.next_attempt_at, p.enqueued_at
      FROM pending p
      JOIN events e ON e.id = p.event_id AND e.organization_id = ${organizationId}
      WHERE e.superseded_by IS NULL AND e.payload_text <> ''
        AND ${tx.unsafe(embeddableEventTextSql('e'))}
        AND ${tx.unsafe(needsEmbeddingSql('e', model))}
    ), removed AS (
      DELETE FROM event_embedding_outbox outbox
      USING pending p
      WHERE outbox.event_id = p.event_id
        AND NOT EXISTS (SELECT 1 FROM eligible WHERE eligible.event_id = p.event_id)
        AND NOT EXISTS (
          SELECT 1 FROM event_embedding_reconcile WHERE embedding_model <> ${model}
        )
    )
    SELECT event_id FROM eligible ORDER BY next_attempt_at, enqueued_at, event_id LIMIT ${limit}
  `;
  return rows.map(({ event_id }) => Number(event_id));
}

async function countActiveRuns(tx: DbClient): Promise<string[]> {
  const rows = await tx<{ organization_id: string }>`
    SELECT organization_id
    FROM runs
    WHERE run_type = 'embed_backfill'
      AND status = ANY(${runStatusLiteral(ACTIVE_RUN_STATUSES)}::text[])
  `;
  return rows.map((row) => row.organization_id);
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
      -- The insert time, not the transaction start: the reaper ages a pending
      -- run from created_at, and the walks above may take seconds.
      clock_timestamp()
    )
    ON CONFLICT DO NOTHING
    RETURNING id
  `;
  return inserted.length > 0;
}

/** Create the next runs under the existing cross-replica dispatch lock. */
async function dispatchEmbedBackfill(): Promise<BackfillResult> {
  const empty = { organizations: 0, runsCreated: 0, totalEvents: 0 };
  const budget = maxConcurrentRuns();
  const batchSize = embedBackfillBatchSize();
  const model = getConfiguredEmbeddingModel();
  try {
    return await getDb().begin(async (tx) => {
      await tx`SELECT set_config('statement_timeout', ${STATEMENT_TIMEOUT}, true)`;
      await tx`SELECT pg_advisory_xact_lock(hashtext('lobu:embed_backfill'), hashtext('dispatch'))`;
      const active = await countActiveRuns(tx);
      if (active.length >= budget) return empty;

      const history = await readHistory(tx);
      const waitSeconds = backoffRemainingSeconds(history);
      if (waitSeconds > 0) {
        logger.info({ wait_seconds: Math.ceil(waitSeconds) }, '[EmbedBackfill] Backing off after failed runs');
        return empty;
      }

      const lastServed = new Map<string, number>();
      history.forEach((row, index) => {
        if (!lastServed.has(row.organization_id)) lastServed.set(row.organization_id, index);
      });
      const candidates = await dueOrganizations(tx, active);
      // Stable sort keeps the oldest due row first among equally served orgs.
      candidates.sort((a, b) => (lastServed.get(b) ?? HISTORY_LIMIT) - (lastServed.get(a) ?? HISTORY_LIMIT));

      let runsCreated = 0;
      let totalEvents = 0;
      for (const organizationId of candidates) {
        if (active.length + runsCreated >= budget) break;
        const eventIds = await dueBatch(tx, organizationId, batchSize, model);
        if (!eventIds.length || !(await insertRun(tx, organizationId, eventIds))) continue;
        runsCreated++;
        totalEvents += eventIds.length;
        logger.info({ organization_id: organizationId, event_count: eventIds.length }, '[EmbedBackfill] Created run');
      }
      return { organizations: candidates.length, runsCreated, totalEvents };
    });
  } catch (error) {
    if (!isQueryCanceled(error)) throw error;
    logger.warn({ timeout: STATEMENT_TIMEOUT }, '[EmbedBackfill] Outbox dispatch timed out; the next tick retries');
    return empty;
  }
}

/** Scheduled tick entrypoint. */
export async function triggerEmbedBackfill(_env: Env): Promise<BackfillResult> {
  try {
    await reconcileEmbeddingOutbox();
    return await dispatchEmbedBackfill();
  } catch (error) {
    logger.error({ error }, '[EmbedBackfill] Dispatch failed');
    throw error;
  }
}

/** Retry through the next scheduled tick if the opportunistic dispatch fails. */
export function dispatchNextEmbedBackfill(): void {
  dispatchEmbedBackfill().catch((error: unknown) => {
    logger.error({ error }, '[EmbedBackfill] Dispatch after completion failed; the next tick retries');
  });
}
