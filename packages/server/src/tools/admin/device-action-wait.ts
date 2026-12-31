/**
 * Wait for a device-bound action run (approval_mode='device') to finish.
 *
 * Extracted from manage_operations so dispatch-chrome-action can await device
 * completion without importing the full manage_operations module (breaks a
 * circular init cycle: manage_operations → dispatch-chrome-action →
 * manage_operations that left MANAGE_AUTOMATIONS_ACTION_KEY / manageAutomations in
 * TDZ and red-failed CI unit on main).
 */

import { type ToolErrorCode, toToolErrorCode } from '@lobu/core';
import { DEVICE_ACTION_QUEUE_BUDGET_MS } from '../../config/intervals';
import { type DbClient, getDb } from '../../db/client';
import { sourceReadScrubAssignments } from '../../lib/device-feed-read-protocol';
import { subscribeDeviceActionSettled } from '../../runs/device-action-wakeup';
import { operationFailureMessage } from '../../runs/operation-failure';
import { classifyRunOutcome } from '../../runs/run-outcome';
import { supersedeActionEvent } from './approval-events';
import { clientUpdateHint } from '../../worker-api/client-version-floor';
import {
  DEVICE_ONLINE_WINDOW_SECONDS,
  describeDeviceLastSeen,
} from '../../utils/device-liveness';

interface RunDeviceDiagnostic {
  /**
   * The target device is online and executing other work. This alone does
   * not establish that every slot is occupied.
   */
  busy: boolean;
  text: string;
}

/**
 * Why the device this run is pinned to has not claimed it, derived from rows:
 * when the device polled recently and is executing another run, it is busy and
 * the blocking run is named; otherwise, how long it has been silent. Runs only
 * off the happy path (a pre-claim deadline or a caller abort). Never throws: a
 * diagnostic that can fail the operation it is diagnosing is worse than none.
 *
 * The blocking-run lookup reads the in-flight set only (`status` is indexed),
 * never history. A blocking run in another workspace is not named, only timed.
 * A device below RECOMMENDED_CLIENT_VERSION gets an update clause: an outdated
 * daemon is a cause the reader can act on, and nothing else names it.
 */
export async function describeRunDevice(
  runId: number,
  organizationId: string
): Promise<RunDeviceDiagnostic> {
  try {
    const rows = (await getDb()`
      SELECT dw.label, dw.last_seen_at, dw.platform, dw.app_version,
        dw.last_seen_at > now() - ${DEVICE_ONLINE_WINDOW_SECONDS}::int * interval '1 second' AS online,
        blocking.id AS blocking_run_id,
        blocking.organization_id = r.organization_id AS blocking_same_org,
        EXTRACT(EPOCH FROM (now() - blocking.claimed_at))::float AS blocking_seconds
      FROM runs r
      LEFT JOIN connections c ON c.id = r.connection_id
      JOIN device_workers dw ON dw.id = COALESCE(r.target_device_worker_id, c.device_worker_id)
      LEFT JOIN LATERAL (
        SELECT b.id, b.organization_id, b.claimed_at
        FROM runs b
        WHERE b.executed_by_device_worker_id = dw.id
          AND b.status IN ('claimed', 'running')
          AND b.id <> r.id
        ORDER BY b.claimed_at ASC NULLS LAST, b.id
        LIMIT 1
      ) blocking ON true
      WHERE r.id = ${runId} AND r.organization_id = ${organizationId}
      LIMIT 1
    `) as Array<{
      label: string | null;
      last_seen_at: Date | string | null;
      platform: string | null;
      app_version: string | null;
      online: boolean | null;
      blocking_run_id: number | string | null;
      blocking_same_org: boolean | null;
      blocking_seconds: number | null;
    }>;
    const row = rows[0];
    if (!row) return { busy: false, text: 'run has no paired device' };
    const device = row.label ? `device "${row.label}"` : 'device';
    const updateHint = clientUpdateHint(row.platform, row.app_version);
    const withUpdateHint = (text: string) => (updateHint ? `${text}; ${updateHint}` : text);
    if (row.online && row.blocking_run_id != null) {
      const blocking = row.blocking_same_org ? `run ${row.blocking_run_id}` : 'another run';
      const seconds = Math.max(0, Math.round(row.blocking_seconds ?? 0));
      return {
        busy: true,
        text: withUpdateHint(`${device} is busy: ${blocking} has been running for ${seconds}s`),
      };
    }
    return {
      busy: false,
      text: withUpdateHint(`${device} ${describeDeviceLastSeen(row.last_seen_at)}`),
    };
  } catch {
    return { busy: false, text: 'device liveness unavailable' };
  }
}

/**
 * Sleep between polls, but wake IMMEDIATELY on abort or a completion hint.
 *
 * A plain `setTimeout` would hold an aborted wait for the rest of the poll
 * interval before the loop noticed, and the caller's run stays in flight —
 * claimable, and still holding its payload — for that whole window. Callers
 * with a short deadline (an explicit `read_feeds` source read) measure their
 * budget in a handful of poll intervals, so "up to 500ms late" is a meaningful
 * share of it. A scoped completion hint cuts the same interval short for a
 * settled run; the timer remains the safety poll if the hint is lost.
 *
 * The listener is always removed: this runs once per poll for the life of the
 * wait, and a signal that outlives the loop would otherwise accumulate them.
 */
async function sleepUnlessAborted(
  ms: number,
  abortSignal?: AbortSignal,
  woken?: () => boolean,
  setWake?: (wake: (() => void) | undefined) => void
): Promise<void> {
  if (woken?.() || abortSignal?.aborted) return;
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', finish);
      setWake?.(undefined);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    setWake?.(finish);
    abortSignal?.addEventListener('abort', finish, { once: true });
    if (woken?.() || abortSignal?.aborted) finish();
  });
}

// Deadline strategy: two phases.
//
//   - PRE-CLAIM (status='pending'): how long the device has to even
//     pick the run up. The chrome extension polls /poll every 5s; we
//     allow up to the shared device-action queue budget for it to arrive,
//     and longer while a busy device keeps the run's claim horizon renewed.
//
//   - POST-CLAIM (status='running'): how long the device has to
//     execute, after it claimed the run. The default matches the chrome
//     extension's own per-run watchdog (background.js RUN_TIMEOUT_MS=90s)
//     plus a buffer, so the gateway never times out a legitimately-running
//     tool.
//     An action whose declared input schema bounds a `timeout_ms` budget (a
//     shell command, for one) is allowed the run's requested value, clamped
//     to that declared maximum, plus a completion grace: by contract the
//     device is still executing well past the watchdog, and a flat 95s here
//     terminalized those runs while the device was mid-command, so their
//     output was lost. The caller's abort signal bounds the whole wait
//     regardless of either budget.
//
// Without the two-phase split, a slow poll cycle (worker offline for
// 20-30s) could exhaust a flat-100s deadline before the worker even
// claimed the run, marking it timeout while the worker was about to
// pick it up.
const POST_CLAIM_BUDGET_MS = 95_000; // extension's 90s watchdog + 5s buffer
// After the requested budget elapses the device still has to tear the process
// group down (SIGTERM grace, reaping) and deliver the terminal result.
const ACTION_COMPLETION_GRACE_MS = 30_000;
// Hard ceiling on any derived budget. `timeout_ms.maximum` is declared by a
// connector definition an organization can install, so it is tenant input, not
// a platform constant: without this a definition declaring `maximum: 86400000`
// would hold a gateway request open for a day. 180s is the wall-clock ceiling
// the rest of the product already enforces (`MAX_SCRIPT_TIMEOUT_MS`), and the
// shipped shell contract's 150s maximum plus completion grace lands exactly on
// it, so nothing legitimate is clipped today.
const MAX_POST_CLAIM_BUDGET_MS = 180_000;
const POLL_MS = 500;

/**
 * Post-claim budget for one run, read ONCE before polling: `action_input` is
 * immutable after creation and can be large (a shell action's stdin runs to a
 * megabyte), so it has no business in the 500ms poll.
 *
 * The action's declared input schema is the contract. When it bounds
 * `timeout_ms` with a `maximum`, the device has committed to executing for up
 * to that long, so the wait honors the run's requested value — clamped to the
 * declared maximum, which is also what input validation enforced at creation —
 * plus completion grace. A requested value under an action that declares no
 * maximum is ignored, and a run whose definition no longer resolves keeps the
 * default. Only a JSON number counts as a request; a string "150000" or a
 * fractional value is not a budget. The default is a floor, never a ceiling: a
 * request SHORTER than it leaves the wait as it was, since a device that gives
 * up early reports the failure itself. A declared maximum is tenant input, so
 * the result is capped at {@link MAX_POST_CLAIM_BUDGET_MS} however large the
 * definition claims its action may run.
 */
async function resolvePostClaimBudgetMs(
  sql: DbClient,
  runId: number,
  organizationId: string,
  defaultMs: number
): Promise<number> {
  const rows = (await sql`
    SELECT
      CASE
        WHEN jsonb_typeof(r.action_input->'timeout_ms') = 'number'
          THEN r.action_input->>'timeout_ms'
      END AS requested,
      COALESCE(
        def.actions_schema->r.action_key->'input_schema',
        def.actions_schema->r.action_key->'inputSchema'
      )->'properties'->'timeout_ms'->>'maximum' AS declared_max
    FROM runs r
    LEFT JOIN LATERAL (
      SELECT cd.actions_schema
      FROM connector_definitions cd
      WHERE cd.organization_id = r.organization_id
        AND cd.key = r.connector_key
        AND cd.status = 'active'
        AND (r.connector_version IS NULL OR cd.version = r.connector_version)
      ORDER BY cd.updated_at DESC, cd.id DESC
      LIMIT 1
    ) def ON true
    WHERE r.id = ${runId} AND r.organization_id = ${organizationId}
    LIMIT 1
  `) as Array<{ requested: string | null; declared_max: string | null }>;
  const requested = positiveIntegerMs(rows[0]?.requested);
  const declaredMax = positiveIntegerMs(rows[0]?.declared_max);
  if (requested == null || declaredMax == null) return defaultMs;
  const declared = Math.min(requested, declaredMax) + ACTION_COMPLETION_GRACE_MS;
  return Math.max(defaultMs, Math.min(declared, MAX_POST_CLAIM_BUDGET_MS));
}

/** `->>` renders a JSON number as its literal text; anything else is not a budget. */
function positiveIntegerMs(value: string | null | undefined): number | null {
  if (value == null) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

interface DeviceActionRunOutcome {
  status: 'completed' | 'failed' | 'timeout' | 'pending_approval';
  // `action_output` is arbitrary connector/device JSON — object, array, or
  // scalar — so the completed output is `unknown`, not an object.
  output?: unknown;
  error_message?: string;
  /** The run was cancelled rather than failed by the action, so no failure was recorded. */
  cancelled?: boolean;
  /** Cancelled because its approval was rejected or a policy blocked it at its claim: it never started. */
  rejected?: boolean;
  /** The typed code the device reported with its failure, when it sent one. */
  error_code?: ToolErrorCode;
  /**
   * On a timeout: whether a device had claimed the run when it was finalized.
   * A claimed run may have acted before the wait ended; an unclaimed one never
   * started and, being terminal, never will.
   */
  claimed?: boolean;
  /** The offline pin was still silent at the atomic, pending-only timeout. */
  offlineRefusal?: true;
}

interface WaitForDeviceActionRunOptions {
  queueMs: number;
  /** Absolute SDK pickup deadline. A busy worker can renew its queue slot,
   * but never extend the caller's script. Does not shorten a claimed run. */
  claimByMs?: number;
  /**
   * Default post-claim budget. An action whose declared schema bounds a
   * `timeout_ms` budget may extend it; see {@link resolvePostClaimBudgetMs}.
   */
  postClaimMs: number;
  pollMs: number;
  /** Clock the deadlines are measured against. Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Poll delay. Defaults to an abort-aware sleep over `abortSignal`; a
   * replacement is responsible for its own abort handling.
   */
  sleep?: (ms: number) => Promise<void>;
  abortSignal?: AbortSignal;
  /** Called on claim and when an undelivered claim returns to the queue. */
  onClaimChange?: (claimed: boolean) => void;
}

interface WaitedRun {
  status: string;
  approval_status: string;
  action_output: unknown;
  error_message: string | null;
  claimed_at: Date | string | null;
  error_code: string | null;
  offline_refusal: boolean | null;
  claim_horizon_open: boolean;
  pinned_device_offline: boolean;
}

// A real heartbeat on another run is evidence of life even without a poll.
// Check only a pending interactive action's explicit pin, never a connection
// that could have been reassigned since dispatch. Reuse at finalization.
function offlinePin(sql: DbClient) {
  return sql`EXISTS (
    SELECT 1 FROM device_workers dw
    WHERE dw.id = runs.target_device_worker_id
      AND dw.last_seen_at <= now() - ${DEVICE_ONLINE_WINDOW_SECONDS}::int * interval '1 second'
      AND NOT EXISTS (
        SELECT 1 FROM runs busy
        WHERE busy.executed_by_device_worker_id = dw.id
          AND busy.status IN ('claimed', 'running')
          AND COALESCE(busy.last_heartbeat_at, busy.claimed_at)
            > now() - ${DEVICE_ONLINE_WINDOW_SECONDS}::int * interval '1 second'
      )
  )`;
}

async function readWaitedRun(
  sql: DbClient,
  runId: number,
  organizationId: string,
  checkPin = false
): Promise<WaitedRun | undefined> {
  const rows = (await sql`
    SELECT status, approval_status, action_output, error_message, claimed_at,
      run_metadata->>'error_code' AS error_code,
      run_metadata->'offline_refusal' AS offline_refusal,
      COALESCE(expires_at > now(), false) AS claim_horizon_open,
      ${checkPin ? sql`CASE WHEN status = 'pending' THEN ${offlinePin(sql)} ELSE false END` : sql`false`} AS pinned_device_offline
    FROM runs
    WHERE id = ${runId} AND organization_id = ${organizationId}
    LIMIT 1
  `) as WaitedRun[];
  return rows[0];
}

function disappearedOutcome(runId: number): DeviceActionRunOutcome {
  return {
    status: 'failed',
    error_message: `Run ${runId} disappeared from runs table while waiting.`,
  };
}

/**
 * The caller's outcome for a run that has settled, or null while it is still
 * pending or running. The poll loop and the timeout-race re-read both answer
 * through this, so the two cannot drift on what a settled row means.
 */
function settledOutcome(runId: number, row: WaitedRun): DeviceActionRunOutcome | null {
  if (row.status === 'completed') {
    return { status: 'completed', output: row.action_output ?? {} };
  }
  if (row.status === 'pending' && row.approval_status === 'pending') {
    return { status: 'pending_approval' };
  }
  if (row.status === 'failed' || row.status === 'timeout' || row.status === 'cancelled') {
    const errorCode = toToolErrorCode(row.error_code);
    return {
      status: row.status === 'timeout' ? 'timeout' : 'failed',
      output: row.action_output ?? {},
      error_message:
        row.status === 'failed'
          ? operationFailureMessage(runId, row.error_message)
          : row.error_message ?? `Run ${runId} ${row.status}`,
      ...(row.status === 'cancelled' ? { cancelled: true } : {}),
      ...(row.status === 'cancelled' && row.approval_status === 'rejected' ? { rejected: true } : {}),
      ...(row.status === 'timeout' ? { claimed: row.claimed_at != null } : {}),
      ...(row.status === 'timeout' && row.offline_refusal === true ? { offlineRefusal: true as const } : {}),
      ...(errorCode ? { error_code: errorCode } : {}),
    };
  }
  return null;
}

export function waitForDeviceActionRun(
  runId: number,
  organizationId: string,
  /**
   * Abort the wait early (e.g. an automation reaction hit its wall-clock budget).
   * On abort we stop polling and finalize the run as `timeout` so the orphaned
   * poll loop and any in-flight device work don't leak past the caller.
   */
  abortSignal?: AbortSignal,
  onClaimChange?: (claimed: boolean) => void,
  claimByMs?: number
): Promise<DeviceActionRunOutcome> {
  return waitForDeviceActionRunWithOptions(runId, organizationId, {
    queueMs: DEVICE_ACTION_QUEUE_BUDGET_MS,
    claimByMs,
    postClaimMs: POST_CLAIM_BUDGET_MS,
    pollMs: POLL_MS,
    abortSignal,
    onClaimChange,
  });
}

/**
 * The waiter itself, with its budgets and timing boundary supplied by the
 * caller. Tests use it to shrink the budgets — and, for the phase switch, to
 * drive the clock — while running the same database reads and timeout
 * finalization as production. Runtime callers should use
 * {@link waitForDeviceActionRun}, which supplies the production budgets.
 */
export async function waitForDeviceActionRunWithOptions(
  runId: number,
  organizationId: string,
  options: WaitForDeviceActionRunOptions
): Promise<DeviceActionRunOutcome> {
  const sql = getDb();
  const now = options.now ?? Date.now;
  const waitStartedAtMs = now();
  const queueDeadline = waitStartedAtMs + options.queueMs;
  const claimBy = options.claimByMs ?? Infinity;
  let claimedAtMs: number | null = null;
  let callerAbortMessage: string | undefined;
  const postClaimMs = await resolvePostClaimBudgetMs(
    sql,
    runId,
    organizationId,
    options.postClaimMs
  );
  let wakeRevision = 0;
  let wakeCurrentSleep: (() => void) | undefined;
  const wake = () => {
    wakeRevision += 1;
    wakeCurrentSleep?.();
  };
  const unsubscribe = subscribeDeviceActionSettled(runId, wake, wake);

  try {
    while (true) {
      const observedWakeRevision = wakeRevision;
      const row = await readWaitedRun(sql, runId, organizationId, options.claimByMs != null);
      if (!row) return disappearedOutcome(runId);
      const outcome = settledOutcome(runId, row);
      if (outcome) return outcome;
      // Still pending or running. Check the right deadline for this phase.
      // A disconnected poll can release an undelivered claim. Follow the
      // durable row back to the pickup phase, and use a new claim's own clock.
      const wasClaimed = claimedAtMs != null;
      claimedAtMs = row.claimed_at == null ? null : new Date(row.claimed_at).getTime();
      if (wasClaimed !== (claimedAtMs != null)) options.onClaimChange?.(claimedAtMs != null);
      // Caller aborted (e.g. reaction timeout) — stop polling and let the
      // timeout finalization below mark the run, so we don't leak this loop.
      // The run is still finalized: a caller whose wait ended (run_sdk's wall
      // clock, a reaction budget) can no longer receive a run id, so leaving the
      // run claimable would let a cancelled operation execute unobserved. When a
      // busy device is why nothing claimed it, the message names the blocking run.
      if (options.abortSignal?.aborted) {
        const phase =
          claimedAtMs == null
            ? 'before any device claimed the run'
            : 'while the device was executing';
        const waitedMs = Math.max(0, now() - waitStartedAtMs);
        const device =
          claimedAtMs == null ? await describeRunDevice(runId, organizationId) : null;
        const blocker = device?.busy ? ` (${device.text})` : '';
        callerAbortMessage = `Run ${runId}: caller cancelled the wait or reached its deadline after ${waitedMs}ms, ${phase}${blocker}.`;
        break;
      }
      const currentTimeMs = now();
      if (claimedAtMs != null) {
        if (currentTimeMs - claimedAtMs >= postClaimMs) break;
      } else if (row.status === 'pending' && (row.pinned_device_offline || currentTimeMs >= claimBy)) {
        // Only a pending run can lose its pickup window. If a claim or a
        // fresh poll won the race, read again with the original budgets.
        const device = await describeRunDevice(runId, organizationId);
        const elapsed = Math.max(0, Math.round(now() - waitStartedAtMs));
        const outcome = await finalizeTimeout(
          sql, runId, organizationId,
          `Run ${runId} was never claimed within ${elapsed}ms — ${device.text}.`,
          row.pinned_device_offline ? 'offline' : 'pickup'
        );
        if (outcome) return outcome;
        continue;
      } else if (currentTimeMs >= queueDeadline && !row.claim_horizon_open) {
        // The queue budget is a floor. A device that polls while its slots are
        // full renews the run's claim horizon (runs/device-claim-horizon.ts), up
        // to a ceiling, so a run queued behind work the device is executing is
        // waited for until that horizon lapses, not cut off at the budget.
        break;
      }
      const delayMs = row.status === 'pending'
        ? Math.min(options.pollMs, claimBy - currentTimeMs)
        : options.pollMs;
      if (options.sleep) {
        await options.sleep(delayMs);
      } else {
        // A hint that landed during the read is already visible in the
        // revision captured before it; re-read instead of sleeping.
        if (wakeRevision !== observedWakeRevision) continue;
        await sleepUnlessAborted(
          delayMs,
          options.abortSignal,
          () => wakeRevision !== observedWakeRevision,
          (wake) => {
            wakeCurrentSleep = wake;
          }
        );
      }
    }
  } finally {
    unsubscribe();
  }

  // Which phase timed out decides what the operator needs to hear. A run that
  // was never CLAIMED failed because no device asked for it, and the server
  // knows exactly how long that device has been quiet — say so instead of
  // "the device may be offline", which sends the reader looking for a fault
  // that is already measured here. A run that WAS claimed died mid-execution
  // on the device, where last_seen tells you nothing.
  // Looked up ONCE, into the one message that is both stored on the run and
  // returned to the caller: a later `operations.getRun` or a keyed replay reads
  // the stored copy, and must be told the same thing. A caller abort
  // does not prove a phase timeout: skip the device lookup and report only
  // how long the caller waited.
  const deviceDiagnostic =
    callerAbortMessage != null || claimedAtMs != null
      ? null
      : (await describeRunDevice(runId, organizationId)).text;
  // A busy device can carry the wait past the queue budget; quote what it was.
  const claimWaitMs = Math.max(options.queueMs, Math.round((now() - waitStartedAtMs) / 1000) * 1000);
  const timeoutMessage =
    callerAbortMessage ??
    (deviceDiagnostic == null
      ? `Run ${runId} claimed but the device worker didn't finish within ${postClaimMs}ms.`
      : `Run ${runId} was never claimed within ${claimWaitMs}ms — ${deviceDiagnostic}.`);

  return finalizeTimeout(sql, runId, organizationId, timeoutMessage, callerAbortMessage == null ? 'timeout' : 'abort');
}

function finalizeTimeout(
  sql: DbClient, runId: number, organizationId: string, timeoutMessage: string, reason: 'timeout' | 'abort'
): Promise<DeviceActionRunOutcome>;
function finalizeTimeout(
  sql: DbClient, runId: number, organizationId: string, timeoutMessage: string, reason: 'pickup' | 'offline'
): Promise<DeviceActionRunOutcome | null>;
async function finalizeTimeout(
  sql: DbClient,
  runId: number,
  organizationId: string,
  timeoutMessage: string,
  reason: 'timeout' | 'abort' | 'pickup' | 'offline'
): Promise<DeviceActionRunOutcome | null> {
  const pendingOnly = reason === 'pickup' || reason === 'offline';
  // Atomic timeout finalization, with the operation card supersede in the SAME
  // transaction: a gateway-side timeout is the run's terminal state, and the
  // ledger must not keep showing it as dispatched. The WHERE clause matches
  // only non-terminal states; if the worker raced us and posted completion
  // between our last SELECT and this UPDATE, this UPDATE is a no-op and we
  // re-read the row to surface the worker's verdict. No fail-closed card guard
  // here, unlike the approval-gated writers in worker-api: every caller of this
  // waiter dispatches an auto run, and an auto run created before the dispatch
  // card existed has none and must still reach a terminal state.
  // Scrub source-read payloads in this write so the terminal row cannot expose
  // them while the caller's finally cleanup is still pending.
  const updated = (await sql.begin(async (tx) => {
    const rows = (await tx`
      UPDATE runs
      SET status = 'timeout',
          outcome = ${classifyRunOutcome({ status: 'timeout' })},
          completed_at = current_timestamp,
          error_message = ${timeoutMessage},
          ${reason === 'offline' ? tx`run_metadata = COALESCE(run_metadata, '{}'::jsonb) || '{"offline_refusal":true}'::jsonb,` : tx``}
          ${sourceReadScrubAssignments(tx)}
      WHERE id = ${runId}
        AND organization_id = ${organizationId}
        AND approval_status IS DISTINCT FROM 'pending'
        AND ${pendingOnly ? tx`status = 'pending' AND claimed_at IS NULL` : tx`status IN ('pending', 'running')`}
        ${reason === 'offline' ? tx`AND ${offlinePin(tx)}` : tx``}
      RETURNING id, action_key, claimed_at
    `) as Array<{ id: number; action_key: string | null; claimed_at: Date | string | null }>;
    if (rows.length === 0) return rows;
    await supersedeActionEvent(
      runId,
      organizationId,
      'failed',
      (operation) => `${operation} — ${reason === 'abort' ? 'caller wait ended' : 'timed out'}`,
      (operation) => `Operation ${reason === 'abort' ? 'wait ended' : 'timed out'}: ${operation} — ${timeoutMessage}`,
      { error_message: timeoutMessage, run_status: 'timeout' },
      null,
      tx
    );
    return rows;
  })) as Array<{ id: number; claimed_at: Date | string | null }>;

  if (updated.length === 0) {
    if (pendingOnly) return null;
    // Someone else settled the run first (the device's verdict, or another
    // finalizer). Return what the row says, read exactly as the poll loop
    // reads it.
    const final = await readWaitedRun(sql, runId, organizationId);
    if (!final) return disappearedOutcome(runId);
    const outcome = settledOutcome(runId, final);
    if (outcome) return outcome;
    // Shouldn't reach here, but fall through to timeout.
  }

  return {
    status: 'timeout',
    error_message: timeoutMessage,
    ...(reason === 'offline' ? { offlineRefusal: true as const } : {}),
    // Read off the finalized row, not the last poll: a device that claimed the
    // run between that poll and the write above had started it. A run this
    // write did not finalize is in a state the waiter cannot name, so it is
    // reported as possibly started.
    claimed: updated[0] ? updated[0].claimed_at != null : true,
  };
}
