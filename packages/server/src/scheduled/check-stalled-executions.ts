import { sweepAbandonedDeviceQueryResults } from '../lib/device-query-result';
/**
 * Stale-run reaper for the connector lanes.
 *
 * `reapStaleRuns()` marks runs as `timeout` when they are never claimed before
 * the configured threshold, or are stuck `claimed`/`running` with a stale
 * liveness timestamp. Connector workers
 * heartbeat every 30s via `/api/workers/heartbeat`; a missed heartbeat means
 * the worker crashed, was OOM-killed, or was scaled down mid-run. Without the
 * reaper those rows sit "running" forever and the feed never gets a retry.
 *
 * Scope:
 *  - `sync`, `action`, `embed_backfill`, `auth` — all driven by the
 *    out-of-process connector-worker daemon and all emit
 *    `client.heartbeat()` from their executors in
 *    packages/connector-worker/src/daemon/executor.ts. PR lobu#859
 *    temporarily narrowed this set to `sync` + `auth` because the action
 *    and embed_backfill executors were silent; lobu#860 wired heartbeats
 *    into both, so the WHERE clause + partial index widen back to the
 *    full four-lane set here. The browser-worker (Chrome) lane runs out
 *    of a service-worker and also heartbeats now (owletto#186) but uses
 *    its own `chrome.alarms` cadence — it shares this WHERE clause.
 *  - `agent_turn` — the isolate turn lane, on the same fleet worker with the
 *    same claim + heartbeat contract, so it shares the staleness predicate
 *    but not the bulk CTE: an authoritative turn has a client waiting on its
 *    reply, so its timeout must publish a `thread_response` in the same
 *    transaction. `sweepStaleAgentTurnRuns` (worker-api/agent-turn.ts) owns
 *    that.
 *  - `automation` — driven in-process by the embedded gateway. Lifecycle is
 *    handled by the durable terminal-event resolution (run-completion.ts)
 *    + the dedicated `sweepStaleAutomationRuns` / `resetOrphanedAutomationRuns`
 *    helpers in automations/automation.ts.
 *  - `internal` rows a human APPROVED (agent, Automation and question
 *    proposals) — applied by the approving request itself under a
 *    `gateway-inline-*` lease with the same heartbeat contract. If that
 *    gateway dies, the approved-run lane below settles them.
 *  - lobu-queue lanes (`chat_message`, `schedule`, `agent_run`, `internal`,
 *    `task`) — claimed by RunsQueue with its own per-claim heartbeat on
 *    `claimed_at` and own 5-min stale sweep. Not touched here.
 *
 * Multi-pod safety: wrapped in `pg_try_advisory_lock`. A second gateway pod
 * trying to reap concurrently no-ops instead of double-failing rows.
 *
 * Cadence: `reapStaleRuns()` is owned by exactly ONE caller — the 30s
 * `setInterval` started by `startStaleRunReaper` in the gateway boot path
 * (server-lifecycle.ts). The 5-minute `checkStalledExecutions` cron no longer
 * calls it (the two firing it was redundant); the cron now only does the
 * surrounding housekeeping (automation reconcile/sweep, connect-token expiry,
 * 30-day retention).
 */

import {
  EMBEDDING_OUTBOX_RETRY_ALERT_THRESHOLD,
  EMBEDDING_OUTBOX_RETRY_ASSIGNMENTS,
  recordEmbeddingOutboxRetriesAtThreshold,
} from './embedding-outbox-retry';
import type { ReservedSql } from 'postgres';
import { intervals } from '../config/intervals';
import {
  announceFeedAutoPause,
  feedSyncFailureAssignments,
} from '../connectors/feed-sync-failure';
import { type DbClient, getDb } from '../db/client';
import { incrementCounter } from '../gateway/metrics/prometheus';
import type { Env } from '../index';
import {
  delegatedBrowserAffinitySql,
  selectedConnectorVersionArtifactSql,
} from '../utils/connector-execution-placement';
import { queueApprovalNotificationCardRefresh } from '../notifications/service';
import { classifyRunOutcome } from '../runs/run-outcome';
import {
  supersedeActionEvent,
  terminalizeApprovalRunCompleted,
} from '../tools/admin/approval-events';
import {
  interruptedBuilderCard,
  recoveredApprovalCard,
} from '../tools/admin/manage_operations/handlers/approvals';
import { expireStaleConnectTokens } from '../utils/connect-tokens';
import logger from '../utils/logger';
import { reconcileAutomationRuns, sweepStaleAutomationRuns } from '../automations/automation';
import {
  DEVICE_FEED_READ_ACTION_KEY,
  DEVICE_FEED_READ_SCRUB_GRACE_SECONDS,
  SOURCE_FEED_READ_METADATA_KEY,
  sourceReadScrubAssignmentsSql,
} from '../lib/device-feed-read-protocol';
import { buildStaleRunWhereSql } from './stale-run-sweeper';
import { sweepStaleAgentTurnRuns } from '../worker-api/agent-turn';

/** Advisory-lock key for cross-pod coordination of the stale-run reaper.
 *  Picked from the >2^31 range to avoid collisions with the queue-NOTIFY
 *  channel ids and the due-feeds lock; the high bits are arbitrary. */
const REAPER_ADVISORY_LOCK_KEY = 0x726e7372; // 'rnsr' — runs-reaper

/** Statuses a live-read run can still be claimed or completed from. */
const FEED_READ_IN_FLIGHT_STATUSES = "('pending', 'claimed', 'running')";

/**
 * The only in-flight status this sweep may terminalize on an expired horizon.
 *
 * `runs.expires_at` on a device action is the UNCLAIMED claim horizon, not an
 * execution deadline — queue-service stamps it so an unclaimed run cannot sit
 * pending forever, and poll.ts enforces it only against `status = 'pending'`
 * (both the candidate scan and the claiming UPDATE). A CLAIMED run is a device
 * actually working: WhatsApp queries a real archive, and one claimed a second
 * before expiry is legitimately still running. Timing it out here would kill
 * live work on a clock that was never about execution.
 *
 * Claimed/running failures stay with the heartbeat/coarse reaper below — the
 * claim stamps `last_heartbeat_at`, so that predicate governs them properly.
 * Once IT terminalizes them, the terminal-grace lane here clears their payload
 * on a later tick, so nothing is left holding rows either way.
 */
const FEED_READ_EXPIRABLE_STATUS = "'pending'";

const FEED_READ_ORPHAN_MESSAGE =
  'Device feed read expired without an answer (swept by the run reaper).';

/**
 * Scrub abandoned device source-read runs, set-wise.
 *
 * A live read carries the caller's recall terms in `action_input` and a page of
 * the device's rows in `action_output` — the transport that lets a result cross
 * from a laptop to whichever replica is waiting. `readDeviceFeed` clears
 * both in a `finally`, which covers every path the gateway process survives. It
 * covers none of the paths where it does not: an OOM kill, a pod eviction, a
 * rolling deploy mid-read. The promise that a source read keeps no copy cannot
 * rest on a process staying alive, so the same guarantee is re-asserted from
 * the reaper, which any replica runs.
 *
 * Two lanes, one statement:
 *   - TERMINAL rows past the grace window are scrubbed, keeping their status,
 *     outcome and timing — the read's verdict belongs to whoever ran it.
 *   - UNCLAIMED (`pending`) rows whose claim horizon (`expires_at`) has lapsed
 *     are timed out AND scrubbed, so a device that wakes up late cannot claim
 *     one and post a fresh page of messages into a row nobody is waiting on.
 *     Only `pending` — see {@link FEED_READ_EXPIRABLE_STATUS}; a claimed run
 *     is a device mid-query and is the heartbeat reaper's to judge.
 *
 * The grace is what keeps this from racing a HEALTHY waiter: a run marked
 * `completed` seconds ago is about to be read by a poller on a 500ms cadence
 * that will scrub it itself, and sweeping instantly would turn an ordinary read
 * into an empty result.
 *
 * Compiled source-read parents and their marked browser children also expire
 * while running: their persisted request deadline, not a worker heartbeat,
 * bounds how long transient source data may survive a gateway crash.
 *
 * Idempotent: a terminal scrubbed row no longer matches (no output and only
 * the scrub receipt remains), so repeat ticks are no-ops. Fenced to the
 * reserved action key or server-owned source-read provenance, so ordinary
 * operations retain their input and output.
 */
export async function sweepAbandonedDeviceFeedReadRuns(
  sql: Pick<DbClient, 'unsafe'>
): Promise<number> {
  const result = await sql.unsafe(
    `UPDATE runs
     SET ${sourceReadScrubAssignmentsSql('$5')},
         status = CASE WHEN status IN ${FEED_READ_IN_FLIGHT_STATUSES}
                    THEN 'timeout' ELSE status END,
         outcome = CASE WHEN status IN ${FEED_READ_IN_FLIGHT_STATUSES}
                     THEN $2 ELSE outcome END,
         completed_at = CASE WHEN status IN ${FEED_READ_IN_FLIGHT_STATUSES}
                          THEN current_timestamp ELSE completed_at END,
         error_message = CASE WHEN run_metadata->>$5 = 'true' THEN NULL
                           WHEN status IN ${FEED_READ_IN_FLIGHT_STATUSES}
                           THEN $3 ELSE error_message END
     WHERE run_type = 'action'
       AND (action_key = $1 OR run_metadata->>$5 = 'true')
       -- Already-clean rows must not match, or every tick would rewrite them.
       AND (
         action_output IS NOT NULL
         OR (action_input IS NOT NULL AND action_input - 'feed_key' <> '{"scrubbed":true}'::jsonb)
         OR (run_metadata->>$5 = 'true' AND action_input <> '{"scrubbed":true}'::jsonb)
         OR (run_metadata->>$5 = 'true'
           AND (error_message IS NOT NULL OR status IN ${FEED_READ_IN_FLIGHT_STATUSES}))
       )
       AND (
         (status NOT IN ${FEED_READ_IN_FLIGHT_STATUSES}
          AND COALESCE(completed_at, created_at)
              <= current_timestamp - ($4::int * interval '1 second'))
         OR (status = ${FEED_READ_EXPIRABLE_STATUS}
             AND expires_at IS NOT NULL
             AND expires_at <= current_timestamp)
         OR (run_metadata->>$5 = 'true' AND expires_at <= current_timestamp)
       )`,
    [
      DEVICE_FEED_READ_ACTION_KEY,
      classifyRunOutcome({ status: 'timeout' }),
      FEED_READ_ORPHAN_MESSAGE,
      DEVICE_FEED_READ_SCRUB_GRACE_SECONDS,
      SOURCE_FEED_READ_METADATA_KEY,
    ]
  );
  return Number(result.count ?? 0);
}

type DispatchFailureReason =
  | 'fleet_or_unpinned_no_claim'
  | 'fleet_or_browser_affinity_no_claim'
  | 'pinned_device_missing'
  | 'no_device_poll_during_pending_window'
  | 'device_ineligible_required_capability'
  | 'device_activity_seen_but_unclaimed';

interface DispatchFailureDiagnostic {
  runId: number;
  runType: string;
  connectorKey: string | null;
  connectionId: number | null;
  deviceWorkerId: string | null;
  platform: string | null;
  pendingAgeSeconds: number;
  lastDeviceActivityAt: string | null;
  requiredCapability: string | null;
  reason: DispatchFailureReason;
}

interface ReapStaleRunsResult {
  /** Whether the advisory lock was acquired. False means another pod is
   *  already running the sweep; the caller should treat this as a no-op. */
  acquired: boolean;
  /** Rows transitioned to a terminal state (failed/timeout) this tick. */
  reaped: number;
  /** Retry rows inserted for stalled claimed/running sync runs (never pending). */
  retriesCreated: number;
  /** Never-claimed rows, classified independently from connector/source health. */
  dispatchFailures: DispatchFailureDiagnostic[];
}

/**
 * One pass of the stale-run reaper. Idempotent + cheap (single advisory-lock
 * SELECT plus one indexed UPDATE), safe to call on a 30s setInterval.
 */
export async function reapStaleRuns(): Promise<ReapStaleRunsResult> {
  const sql = getDb();
  const thresholdSeconds = intervals.runsReaperStaleAfterSeconds;

  // Shared staleness predicate (scheduled/stale-run-sweeper.ts). Connector
  // claims don't stamp a heartbeat, so any non-NULL `last_heartbeat_at` means
  // the executor beat at least once; rows with none are judged on
  // COALESCE(claimed_at, created_at). One threshold covers both paths.
  const staleWhereSql = buildStaleRunWhereSql({
    // `agent_turn` runs on the SAME worker with the same claim + heartbeat
    // contract, but is reaped by `sweepStaleAgentTurnRuns` below rather than
    // the bulk CTE: an authoritative turn's timeout has to publish the
    // thread_response its client is waiting on, in the same transaction.
    runTypes: ['sync', 'action', 'embed_backfill', 'auth'],
    heartbeatSemantics: 'any-heartbeat',
    heartbeatStaleInterval: `${thresholdSeconds} seconds`,
    coarseStaleInterval: `${thresholdSeconds} seconds`,
    includePending: true,
  });

  // An approved run settles with its card. A worker or the gateway holds an
  // approved 'action'; only the approving gateway ever holds an approved
  // 'internal' run, and only while 'running', so its never-claimed rows belong
  // to the queue lanes and are not judged here.
  const staleInternalWhereSql = buildStaleRunWhereSql({
    runTypes: ['internal'],
    heartbeatSemantics: 'any-heartbeat',
    heartbeatStaleInterval: `${thresholdSeconds} seconds`,
    coarseStaleInterval: `${thresholdSeconds} seconds`,
  });
  const staleApprovedWhereSql = `approval_status = 'approved' AND (
    (run_type = 'action' AND ${staleWhereSql}) OR (${staleInternalWhereSql}))`;

  // pg_try_advisory_lock is session-scoped — the connection holds the lock
  // until we explicitly release. With postgres.js any random pool connection
  // could serve the lock SELECT and the unlock; we wrap in a single
  // .reserve() so both run on the same physical connection. DbClient doesn't
  // type `reserve()` (it's only on the raw postgres.js surface), so we cast
  // through `unknown` to the postgres.js ReservedSql shape.
  const reserved = (await (
    sql as unknown as { reserve: () => Promise<ReservedSql> }
  ).reserve()) as ReservedSql;
  try {
    const lockRows = (await reserved`
      SELECT pg_try_advisory_lock(${REAPER_ADVISORY_LOCK_KEY}) AS acquired
    `) as unknown as Array<{ acquired: boolean }>;
    const acquired = !!lockRows[0]?.acquired;
    if (!acquired) {
      return { acquired: false, reaped: 0, retriesCreated: 0, dispatchFailures: [] };
    }

    try {
      // Recover client replies before connector queries: a failed connector
      // sweep must not leave an unrelated turn waiting for its terminal reply.
      // Agent turns share the connector lanes' claim + heartbeat contract but
      // not their terminal semantics: a crashed fleet worker leaves a client
      // waiting on an authoritative turn's reply, so the sweep that times the
      // run out also publishes the thread_response the completion route would
      // have. A stale turn without recorded side-effecting tool activity is
      // instead put back to `pending` once (logged and counted by the sweep
      // itself, not here: it is not reaped). A shadow turn terminalizes silently.
      let agentTurnsReaped = 0;
      let agentTurnErrorsDelivered = 0;
      try {
        const swept = await sweepStaleAgentTurnRuns(thresholdSeconds);
        agentTurnsReaped = swept.reaped;
        agentTurnErrorsDelivered = swept.delivered;
      } catch (err) {
        logger.error(
          { error: String(err) },
          '[reaper] Failed to sweep stale agent turn runs'
        );
      }

      // Independently of the staleness predicate below: a crashed
      // gateway leaves device source reads holding user rows. This is a
      // retention guarantee, not a queue-health one, so it runs even when
      // nothing else is stale.
      try {
        const scrubbed = await sweepAbandonedDeviceFeedReadRuns(reserved);
        if (scrubbed > 0) {
          logger.warn(
            { scrubbed },
            '[reaper] Scrubbed abandoned device feed-read runs'
          );
        }
      } catch (err) {
        logger.error(
          { error: String(err) },
          '[reaper] Failed to scrub abandoned device feed-read runs'
        );
      }

      try {
        const scrubbed = await sweepAbandonedDeviceQueryResults(reserved);
        if (scrubbed > 0) logger.warn({ scrubbed }, '[reaper] Cleared abandoned SQLite results');
      } catch (err) {
        logger.error({ error: String(err) }, '[reaper] Failed to clear abandoned SQLite results');
      }

      const heartbeatErrorMessage = 'worker_heartbeat_lost';
      const claimErrorMessage = 'worker_claim_timeout';
      // A run held for a Check that its requester never confirmed. No worker
      // was ever allowed to claim it, so it is not a dispatch failure.
      const checkExpiredErrorMessage = 'policy_check_not_confirmed';

      // Approval-gated runs have a durable card, so their timeout must
      // supersede that card in the SAME transaction as the runs write. Process
      // this rare lane separately from the bulk connector CTE below: one
      // corrupt/missing card then rolls back only its own run and cannot block
      // sync retries or other stale actions. The UPDATE reasserts the complete
      // staleness predicate, so a worker heartbeat/completion that wins after
      // the candidate read makes this a no-op rather than being overwritten.
      // Copies of the card already sent to chat are refreshed after the commit:
      // the approving request does that when it returns, and here it may not have.
      const approvedCandidates = (await reserved`
        SELECT id, organization_id, run_type, action_key, action_input, action_output, claimed_by
        FROM public.runs
        WHERE ${reserved.unsafe(staleApprovedWhereSql)}
        ORDER BY id
      `) as unknown as Array<{
        id: number | string;
        organization_id: string;
        run_type: string;
        action_key: string | null;
        action_input: unknown;
        action_output: Record<string, unknown> | null;
        claimed_by: string | null;
      }>;
      let approvedRunsReaped = 0;
      for (const candidate of approvedCandidates) {
        const runId = Number(candidate.id);
        try {
          // A claimed run with a DURABLE action_output already persisted
          // is a terminalization-PENDING row: the external mutation succeeded
          // and only the 'completed' card write failed. Complete it from the
          // durable output — reporting a FALSE timeout here would mislabel an
          // already-successful mutation as a failure. The completion is guarded
          // (status='running' AND approval_status='approved') and shares its tx
          // with the card, so a concurrent human retry or another pod's reaper
          // tick cannot double-finalize, and a card failure rolls it back for
          // the next tick to retry.
          if (candidate.action_output != null) {
            const eventId = await terminalizeApprovalRunCompleted(
              runId,
              candidate.organization_id,
              candidate.action_output,
              recoveredApprovalCard(candidate),
              null,
              // Finalize the run exactly as read: if the gateway or another
              // pod re-claims it between this candidate read and the write,
              // the write loses instead of overwriting the new owner.
              candidate.claimed_by,
              sql
            );
            if (eventId !== null) {
              approvedRunsReaped += 1;
              queueApprovalNotificationCardRefresh(candidate.organization_id, [runId]);
            }
            continue;
          }

          const interrupted =
            candidate.run_type === 'internal' ? interruptedBuilderCard(candidate) : null;
          const didReap = await sql.begin(async (tx) => {
            const rows = await tx.unsafe<{
              organization_id: string;
              action_key: string | null;
              error_message: string;
            }>(
              `UPDATE public.runs
               SET status = 'timeout',
                   outcome = $2,
                   completed_at = current_timestamp,
                   error_message = CASE WHEN status = 'pending' THEN $4 ELSE $3 END
               WHERE id = $1
                 AND ${staleApprovedWhereSql}
               RETURNING organization_id, action_key, error_message`,
              [
                runId,
                classifyRunOutcome({ status: 'timeout' }),
                interrupted?.errorMessage ?? heartbeatErrorMessage,
                claimErrorMessage,
              ]
            );
            if (rows.length === 0) return false;

            const errorMessage = rows[0].error_message;
            const eventId = await supersedeActionEvent(
              runId,
              rows[0].organization_id,
              'failed',
              interrupted?.title ?? ((operation) => `${operation} — timed out`),
              interrupted?.content ??
                ((operation) => `Action timed out: ${operation} — ${errorMessage}`),
              {
                error_message: errorMessage,
                run_status: 'timeout',
              },
              null,
              tx
            );
            if (eventId === undefined) {
              throw new Error(
                `Cannot time out approval run ${runId}: its approval card is missing`
              );
            }
            return true;
          });
          if (didReap) {
            approvedRunsReaped += 1;
            queueApprovalNotificationCardRefresh(candidate.organization_id, [runId]);
          }
        } catch (error) {
          logger.error(
            { run_id: runId, error: String(error) },
            '[reaper] Failed to atomically settle approved run'
          );
        }
      }

      // Reap + recover in a single statement using CTEs. A claimed/running
      // sync crossed the worker-claim boundary, so its stale claim is charged
      // to the feed like a worker-reported failure (feed-sync-failure.ts). It
      // gets one fresh retry only when the feed was active and healthy before
      // it — a crash or deploy recovers at once, while a sync that keeps dying
      // backs off and eventually auto-pauses instead of re-queueing itself
      // every interval. Never-claimed rows are audit-only dispatch
      // failures: connector code never ran, so they must not mutate source
      // health, consume its failure budget, or auto-pause its feed. Doing the
      // timeout + charge + retry in one statement makes them atomic — if the
      // process crashes after the statement returns, all writes are durable;
      // if it crashes before, none is. The previous shape (bulk UPDATE
      // RETURNING + per-row INSERT loop) could leave a row in `timeout` with
      // no retry queued when a crash landed between the two writes (lobu#862).
      //
      // The retry INSERT uses `WHERE NOT EXISTS (SELECT 1 FROM runs ...)`
      // to dedupe against any currently-active sync run on the same
      // feed. The partial unique index `idx_runs_active_sync_per_feed`
      // still backs this (it's the same predicate, and the index is
      // what makes the check cheap); the NOT EXISTS shape avoids
      // PostgreSQL `ON CONFLICT` inference quirks against partial
      // unique indexes inside a CTE — which can throw the constraint
      // violation instead of DO NOTHING. NOT EXISTS evaluates the
      // dedup predicate against the same snapshot as the surrounding
      // CTE, so the cross-CTE visibility rule that breaks ON CONFLICT
      // doesn't apply here.
      //
      // The advisory lock still serialises cross-pod sweeps — the CTE
      // narrows the window to "one transaction tick" but doesn't replace
      // the lock.
      const reaped = (await reserved`
        WITH stale_candidates AS (
          SELECT id, status AS stale_status, approval_status AS stale_approval_status
          FROM public.runs
          WHERE ${reserved.unsafe(staleWhereSql)}
            AND NOT (run_type = 'action' AND approval_status = 'approved')
          FOR UPDATE SKIP LOCKED
        ),
        timed_out AS (
          UPDATE public.runs r
          SET status = 'timeout',
              outcome = ${classifyRunOutcome({ status: "timeout" })},
              completed_at = current_timestamp,
              error_message = CASE
                WHEN c.stale_approval_status = 'check' THEN ${checkExpiredErrorMessage}
                WHEN c.stale_status = 'pending' THEN ${claimErrorMessage}
                ELSE ${heartbeatErrorMessage}
              END
          FROM stale_candidates c
          WHERE r.id = c.id
          RETURNING r.id, r.run_type, r.feed_id, r.connection_id, r.connector_key,
                    r.connector_version, r.organization_id, r.dry_run, r.created_at,
                    r.connector_artifact_hash, r.target_device_worker_id,
                    r.action_key, r.action_input, c.stale_status, c.stale_approval_status
        ),
        charged_embedding_events AS (
          UPDATE public.event_embedding_outbox pending
          SET ${reserved.unsafe(EMBEDDING_OUTBOX_RETRY_ASSIGNMENTS)}
          FROM timed_out t
          CROSS JOIN LATERAL jsonb_array_elements_text(
            CASE WHEN t.run_type = 'embed_backfill'
              AND jsonb_typeof(t.action_input->'event_ids') = 'array'
              THEN t.action_input->'event_ids' END
          ) event_id
          WHERE t.run_type = 'embed_backfill'
            AND t.stale_status IN ('claimed', 'running')
            AND pending.organization_id = t.organization_id
            AND pending.event_id = CASE WHEN pg_input_is_valid(event_id.value, 'bigint')
              THEN event_id.value::bigint END
          RETURNING pending.attempts
        ),
        lost_syncs AS (
          SELECT feed_id, id AS run_id
          FROM timed_out
          WHERE run_type = 'sync'
            AND stale_status IN ('claimed', 'running')
            AND feed_id IS NOT NULL
            -- A dry run is a preview, not the feed's sync.
            AND NOT dry_run
        ),
        charged_feeds AS (
          UPDATE public.feeds
          SET ${feedSyncFailureAssignments(reserved, {
            errorMessage: heartbeatErrorMessage,
            errorCode: null,
            // Retain a notification wake hint; enqueue already advanced the
            // ordinary scheduled-feed slot.
            nextRun: reserved`next_run_at`,
          })}
          FROM lost_syncs
          WHERE feeds.id = lost_syncs.feed_id
          RETURNING feeds.id AS feed_id, lost_syncs.run_id,
                    feeds.consecutive_failures, feeds.status, feeds.deleted_at, feeds.connection_id
        ),
        retries AS (
          INSERT INTO public.runs (
            organization_id, run_type, feed_id, connection_id,
            connector_key, connector_version, connector_artifact_hash,
            target_device_worker_id, status, approval_status, created_at
          )
          -- A retry retains the original admitted contract and execution pin;
          -- a mutable catalog entry cannot re-admit it against different bytes.
          SELECT
            t.organization_id, 'sync', t.feed_id, t.connection_id,
            t.connector_key, t.connector_version, t.connector_artifact_hash,
            t.target_device_worker_id, 'pending', 'auto', current_timestamp
          FROM timed_out t
          JOIN charged_feeds f ON f.run_id = t.id
          JOIN public.connections c ON c.id = f.connection_id
            AND c.organization_id = t.organization_id
            AND c.status = 'active' AND c.deleted_at IS NULL
          -- The charged row is the synchronization point for retry eligibility:
          -- consecutive_failures = 1 means the feed was healthy before this
          -- timeout, while its returned status/deletion state incorporates a
          -- concurrent pause or deletion. Never retry a dry run: lost_syncs,
          -- which feeds charged_feeds, excludes them before this join.
          WHERE f.consecutive_failures = 1
            AND f.status = 'active'
            AND f.deleted_at IS NULL
            AND NOT EXISTS (
              -- Look for an unrelated active sync run on the same feed.
              -- Exclude timed_out.id because in PostgreSQL the sibling
              -- CTE UPDATE is not visible here (all CTEs see the same
              -- snapshot), so the row we just reaped still appears as
              -- running. Without this exclusion, every reap would
              -- dedupe against itself and no retries would ever land.
              SELECT 1 FROM public.runs r
              WHERE r.feed_id = t.feed_id
                AND r.run_type = 'sync'
                AND r.status IN ('pending', 'claimed', 'running')
                AND r.id NOT IN (SELECT id FROM timed_out)
            )
          RETURNING id, feed_id
        ),
        dispatch_failures AS (
          SELECT
            t.id,
            t.run_type,
            t.connector_key,
            t.connection_id,
            c.device_worker_id,
            dw.platform,
            EXTRACT(EPOCH FROM (current_timestamp - t.created_at)) AS pending_age_seconds,
            dw.last_seen_at,
            cd.run_required_capability AS required_capability,
            CASE
              WHEN c.device_worker_id IS NULL
                THEN 'fleet_or_unpinned_no_claim'
              WHEN dw.id IS NULL
                THEN 'pinned_device_missing'
              WHEN ${delegatedBrowserAffinitySql(reserved, {
                platform: reserved`dw.platform`,
                connectorKey: reserved`t.connector_key`,
              })}
                THEN 'fleet_or_browser_affinity_no_claim'
              WHEN dw.last_seen_at < t.created_at
                THEN 'no_device_poll_during_pending_window'
              WHEN cd.run_required_capability IS NOT NULL
                AND NOT COALESCE(
                  dw.capabilities @> jsonb_build_array(cd.run_required_capability),
                  false
                )
                THEN 'device_ineligible_required_capability'
              ELSE 'device_activity_seen_but_unclaimed'
            END AS reason
          FROM timed_out t
          LEFT JOIN public.connections c ON c.id = t.connection_id
          LEFT JOIN public.device_workers dw ON dw.id = c.device_worker_id
          LEFT JOIN LATERAL (
            SELECT
              definitions.required_capability AS run_required_capability
            FROM public.connector_definitions definitions
            WHERE definitions.key = t.connector_key
              AND definitions.organization_id = t.organization_id
              AND definitions.version = t.connector_version
              AND definitions.status = 'active'
            ORDER BY definitions.updated_at DESC, definitions.id DESC
            LIMIT 1
          ) cd ON true
          LEFT JOIN LATERAL (
            ${selectedConnectorVersionArtifactSql(reserved, {
              connectorKey: reserved`t.connector_key`,
              version: reserved`t.connector_version`,
              organizationId: reserved`t.organization_id`,
            })}
          ) run_cv ON true
          WHERE t.stale_status = 'pending'
            AND t.stale_approval_status IS DISTINCT FROM 'check'
        )
        SELECT
          (SELECT count(*)::int FROM timed_out) AS reaped,
          (SELECT count(*)::int FROM retries) AS retries_created,
          (SELECT count(*)::int FROM charged_embedding_events
            WHERE attempts >= ${EMBEDDING_OUTBOX_RETRY_ALERT_THRESHOLD}) AS high_embedding_retries,
          (SELECT count(*)::int FROM charged_feeds
            WHERE consecutive_failures = 1
              AND status = 'active'
              AND deleted_at IS NULL) AS sync_eligible,
          (SELECT coalesce(
             json_agg(json_build_object(
               'feedId', feed_id,
               'runId', run_id,
               'consecutiveFailures', consecutive_failures
             )),
             '[]'::json
           )
           FROM charged_feeds
          ) AS charged_feeds,
          (SELECT coalesce(
             json_agg(json_build_object(
               'runId', id,
               'runType', run_type,
               'connectorKey', connector_key,
               'connectionId', connection_id,
               'deviceWorkerId', device_worker_id,
               'platform', platform,
               'pendingAgeSeconds', pending_age_seconds,
               'lastDeviceActivityAt', last_seen_at,
               'requiredCapability', required_capability,
               'reason', reason
             )),
             '[]'::json
           )
           FROM dispatch_failures
          ) AS dispatch_failures,
          -- Auto operation runs carry a dispatch card in the operation ledger
          -- (operations/operation-run-card.ts). Terminalizing the run here
          -- without superseding that card would leave it reading "dispatched"
          -- forever, so the ledger would disagree with the run it describes.
          -- Approval-gated action runs are excluded from this sweep entirely
          -- (see the stale_candidates predicate), so every action row reaped
          -- here is an auto one. A run held for a Check never got a card.
          (SELECT coalesce(
             json_agg(json_build_object(
               'runId', id,
               'organizationId', organization_id,
               'actionKey', action_key,
               'staleStatus', stale_status
             )),
             '[]'::json
           )
           FROM timed_out WHERE run_type = 'action' AND stale_approval_status IS DISTINCT FROM 'check'
          ) AS timed_out_actions
      `) as unknown as Array<{
        reaped: number;
        retries_created: number;
        high_embedding_retries: number;
        sync_eligible: number;
        charged_feeds: unknown;
        dispatch_failures: unknown;
        timed_out_actions: unknown;
      }>;

      const reapedRow = reaped[0];
      const reapedCount =
        agentTurnsReaped +
        approvedRunsReaped +
        (reapedRow?.reaped ?? 0);
      const retriesCreated = reapedRow?.retries_created ?? 0;
      const syncEligible = reapedRow?.sync_eligible ?? 0;
      recordEmbeddingOutboxRetriesAtThreshold(reapedRow?.high_embedding_retries ?? 0);

      if (reapedCount === 0) {
        return { acquired: true, reaped: 0, retriesCreated: 0, dispatchFailures: [] };
      }

      // Close out the operation ledger for every auto run this sweep reaped.
      // Best-effort per row and deliberately outside the reap statement: the
      // UPDATE has already committed, and a card write that throws must not
      // resurrect a run that is durably terminal. `supersedeActionEvent`
      // answers undefined for a run with no card — a run created by a pod that
      // predates the dispatch card — which is not an error here.
      const timedOutActionsRaw = reapedRow?.timed_out_actions;
      const timedOutActions = Array.isArray(timedOutActionsRaw)
        ? timedOutActionsRaw
        : typeof timedOutActionsRaw === 'string'
          ? JSON.parse(timedOutActionsRaw)
          : [];
      for (const row of timedOutActions as Array<{
        runId: number;
        organizationId: string;
        actionKey: string | null;
        staleStatus: string | null;
      }>) {
        // Mirror the CASE that set `runs.error_message` above: a row reaped at
        // 'pending' was never claimed by a worker, so its cause is the claim
        // timeout, not a lost heartbeat. Hardcoding one of the two here made
        // the ledger card contradict the run it describes.
        const reason =
          row.staleStatus === 'pending' ? claimErrorMessage : heartbeatErrorMessage;
        try {
          await supersedeActionEvent(
            row.runId,
            row.organizationId,
            'failed',
            (operation) => `${operation} — timed out`,
            (operation) => `Operation timed out: ${operation} — ${reason}`,
            {
              error_message: reason,
              run_status: 'timeout',
            }
          );
        } catch (err) {
          logger.error(
            { err, runId: row.runId },
            '[reaper] Failed to supersede the operation card for a reaped auto run'
          );
        }
      }

      // After the reap committed, like every other lane: the feed is already
      // paused, and a lost announcement must never undo that.
      const chargedFeedsRaw = reapedRow?.charged_feeds;
      const chargedFeeds = Array.isArray(chargedFeedsRaw)
        ? chargedFeedsRaw
        : typeof chargedFeedsRaw === 'string'
          ? JSON.parse(chargedFeedsRaw)
          : [];
      for (const charged of chargedFeeds as Array<{
        feedId: number;
        runId: number;
        consecutiveFailures: number;
      }>) {
        await announceFeedAutoPause({
          feedId: Number(charged.feedId),
          runId: Number(charged.runId),
          consecutiveFailures: Number(charged.consecutiveFailures),
        });
      }

      const dispatchFailuresRaw = reapedRow?.dispatch_failures;
      const parsedDispatchFailures = Array.isArray(dispatchFailuresRaw)
        ? dispatchFailuresRaw
        : typeof dispatchFailuresRaw === 'string'
          ? JSON.parse(dispatchFailuresRaw)
          : [];
      const dispatchFailures = (parsedDispatchFailures as Array<Record<string, unknown>>).map(
        (failure): DispatchFailureDiagnostic => ({
          runId: Number(failure.runId),
          runType: String(failure.runType),
          connectorKey: failure.connectorKey == null ? null : String(failure.connectorKey),
          connectionId: failure.connectionId == null ? null : Number(failure.connectionId),
          deviceWorkerId:
            failure.deviceWorkerId == null ? null : String(failure.deviceWorkerId),
          platform: failure.platform == null ? null : String(failure.platform),
          pendingAgeSeconds: Number(failure.pendingAgeSeconds),
          lastDeviceActivityAt:
            failure.lastDeviceActivityAt == null
              ? null
              : String(failure.lastDeviceActivityAt),
          requiredCapability:
            failure.requiredCapability == null ? null : String(failure.requiredCapability),
          reason: String(failure.reason) as DispatchFailureReason,
        })
      );
      for (const failure of dispatchFailures) {
        incrementCounter('lobu_worker_dispatch_failures_total', {
          run_type: failure.runType,
          reason: failure.reason,
        });
        logger.warn(
          {
            classification: 'dispatch_unavailable',
            run_id: failure.runId,
            run_type: failure.runType,
            connector_key: failure.connectorKey,
            connection_id: failure.connectionId,
            device_worker_id: failure.deviceWorkerId,
            platform: failure.platform,
            pending_age_seconds: failure.pendingAgeSeconds,
            device_last_activity_at: failure.lastDeviceActivityAt,
            required_capability: failure.requiredCapability,
            claim_eligibility_reject_reason: failure.reason,
          },
          '[reaper] Worker never claimed connector run'
        );
      }

      logger.warn(
        {
          reaped: reapedCount,
          approvedRunsReaped,
          agentTurnsReaped,
          agentTurnErrorsDelivered,
          retriesCreated,
          thresholdSeconds,
        },
        '[reaper] Marked stale connector runs as timeout'
      );

      // The delta is eligible charged feeds that did not produce a retry
      // because the NOT EXISTS guard observed another active sync.
      const skippedRetries = syncEligible - retriesCreated;
      if (skippedRetries > 0) {
        logger.info(
          { count: skippedRetries },
          '[reaper] Skipped sync retries — another active sync run exists'
        );
      }

      return {
        acquired: true,
        reaped: reapedCount,
        retriesCreated,
        dispatchFailures,
      };
    } finally {
      await reserved`SELECT pg_advisory_unlock(${REAPER_ADVISORY_LOCK_KEY})`;
    }
  } finally {
    reserved.release();
  }
}

/**
 * Start the 30s reaper interval. Returns a teardown function — call it from
 * the gateway's shutdown path so the interval doesn't keep the process alive.
 * Repeat invocations are a no-op; one interval per process.
 */
let activeInterval: ReturnType<typeof setInterval> | null = null;

export function startStaleRunReaper(): () => void {
  if (activeInterval) {
    return () => stopStaleRunReaper();
  }
  const tick = async () => {
    try {
      await reapStaleRuns();
    } catch (err) {
      logger.warn({ err }, '[reaper] tick failed');
    }
  };
  // Fire once on boot so a crash-recovered gateway clears the queue without
  // waiting a full interval.
  void tick();
  activeInterval = setInterval(tick, intervals.runsReaperTickMs);
  if (typeof activeInterval.unref === 'function') {
    activeInterval.unref();
  }
  return stopStaleRunReaper;
}

function stopStaleRunReaper(): void {
  if (activeInterval) {
    clearInterval(activeInterval);
    activeInterval = null;
  }
}

/**
 * Periodic housekeeping run by the 5-minute `check-stalled-executions`
 * TaskScheduler cron: automation reconcile + stale automation sweep + connect-token
 * expiry + 30-day retention. These don't justify a dedicated interval each.
 *
 * Stale-run reaping is NOT done here — it is owned exclusively by the 30s
 * `startStaleRunReaper` setInterval (server-lifecycle.ts), which is the single
 * reaper cadence. Both calling `reapStaleRuns()` was redundant.
 */
export async function checkStalledExecutions(_env: Env): Promise<void> {
  const sql = getDb();

  // Isolate each phase so a throw in one (e.g. the `malformed array literal`
  // bug, lobu#1046) doesn't disable the rest of the housekeeping.
  try {
    await reconcileAutomationRuns(sql);
  } catch (error) {
    logger.error({ error }, '[StalledRuns] reconcileAutomationRuns failed');
  }
  try {
    await sweepStaleAutomationRuns(sql);
  } catch (error) {
    logger.error({ error }, '[StalledRuns] sweepStaleAutomationRuns failed');
  }

  try {
    const expiredCount = await expireStaleConnectTokens();
    if (expiredCount > 0) {
      logger.info(`[StalledRuns] Expired ${expiredCount} stale connect tokens`);
    }
  } catch (connectTokenError) {
    logger.error({ error: connectTokenError }, '[StalledRuns] Error expiring connect tokens');
  }

  // Clean up old completed runs (keep last 30 days). Delete in bounded
  // batches to avoid long-held locks.
  const deleted = await sql`
    DELETE FROM runs
    WHERE id IN (
      SELECT id FROM runs
      WHERE status IN ('completed', 'failed', 'timeout', 'cancelled')
        AND completed_at < current_timestamp - INTERVAL '30 days'
      LIMIT 1000
    )
  `;
  if (deleted.count > 0) {
    logger.info(`[StalledRuns] Cleaned up ${deleted.count} old runs (> 30 days)`);
  }
}
