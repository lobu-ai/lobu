/**
 * Computed health derivation for automations (item 3, #2033).
 *
 * The automation reaper (automations/automation.ts) already times out stuck pending
 * runs and self-heals `next_run_at`, but nothing SURFACED that an automation was
 * unhealthy: get_automation / list returned `next_run_at` / run status raw and
 * the caller had to eyeball it. This helper turns those already-selected fields
 * into a single `health` verdict + a `last_scheduling_error` so the API and UI
 * can flag an automation that stopped firing or whose latest run failed.
 *
 * Pure + input-only: the caller selects every field it reads, so this stays a
 * projection kept in one place and both call sites agree on the verdict.
 */

import type {
  AutomationEventTrigger,
  AutomationTrigger,
} from '@lobu/core/contracts/tools/manage-automations';
import { AGENT_ERRORS } from '@lobu/core';
import { intervals } from '../config/intervals';
import { runErrorCode } from '../runs/run-outcome';
import { referenceCaptureTriggers } from './event-trigger';
import { scheduleOverdueGraceMs, scheduleTriggerOf } from './schedule-overdue-grace';

export type AutomationHealthStatus = 'healthy' | 'degraded';

/**
 * Grace past `next_run_at` before an active automation is judged as having
 * missed a firing. The automation scheduler (reconcileAutomationRuns) runs on a
 * 5-minute cron, so an automation legitimately sits up to one 5-minute cron
 * period past its `next_run_at` between ticks. We add a 60s buffer on top so an
 * automation mid-dispatch (or a tick that just barely slipped) is never
 * false-flagged. Overridable for tests/operators.
 */
function missedFiringMarginMs(): number {
  const raw = Number(process.env.AUTOMATION_HEALTH_MISSED_FIRING_MARGIN_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 6 * 60 * 1000;
}

/** Parse a simple `<n> <unit>` Postgres interval literal to milliseconds.
 *  Only the units the interval config emits are handled; anything else falls
 *  back to 2h (the AUTOMATION_RUN_STALE_INTERVAL default). */
function pgIntervalToMs(literal: string): number {
  const match = /^(\d+)\s+(second|minute|hour|day)s?$/.exec(literal.trim());
  if (!match) return 2 * 60 * 60 * 1000;
  const n = Number(match[1]);
  const unitMs: Record<string, number> = {
    second: 1000,
    minute: 60 * 1000,
    hour: 60 * 60 * 1000,
    day: 24 * 60 * 60 * 1000,
  };
  return n * (unitMs[match[2]] ?? 60 * 60 * 1000);
}

/** The latest run status transitions that mean "in flight" (not terminal). */
const IN_FLIGHT_RUN_STATUSES = new Set(['claimed', 'running']);

/** Terminal execution failures that degrade an active automation. */
const FAILED_RUN_STATUSES = new Set(['failed', 'timeout']);

export interface AutomationHealthInput {
  /** Automation `status` (only `active` automations can be degraded). */
  status: string | null | undefined;
  /**
   * External clients own polling, so a due window is judged against the
   * schedule's overdue grace (one missed interval, 1h–6h; the same threshold
   * that notifies admins) instead of the native dispatch margin.
   */
  externalExecutor?: boolean;
  /** `automations.next_run_at` — the scheduler cursor. */
  nextRunAt: string | Date | null | undefined;
  /** Consecutive terminal failures from executed scheduled runs. */
  consecutiveScheduledFailures?: number | null;
  /** Durable circuit-breaker stamp; non-null means the schedule is hard-paused. */
  scheduleAutoPausedAt?: string | Date | null;
  /** Latest run status (from buildLatestAutomationRunJoinSql). */
  latestRunStatus?: string | null;
  /** Latest run `created_at`, used to age a stuck nonterminal run. */
  latestRunCreatedAt?: string | Date | null;
  /** Latest run `error_message`, surfaced as `last_scheduling_error`. */
  latestRunError?: string | null;
  /**
   * Latest run `runs.outcome` (infra_error/agent_error/scoreable), stamped at
   * write time by the terminal-status writers. Separates "the platform broke"
   * from "the agent misbehaved" in the degraded reason — the distinction the
   * July-2026 z.ai quota storm lacked. NULL on pre-backfill rows.
   */
  latestRunOutcome?: string | null;
  /** Persisted triggers, used to distinguish event-driven Automations. */
  triggers?: AutomationTrigger[] | null;
  /** Canonical proof that an event/chat activation dispatched. */
  lastEventActivationAt?: string | Date | null;
  /** Newest-first scored terminal outcomes from the bounded recent-run read. */
  recentTerminalRunStatuses?: string[];
}

export interface AutomationHealth {
  health: AutomationHealthStatus;
  /** Human-readable reasons the automation is degraded (empty when healthy). */
  reasons: string[];
  /** Latest run error, echoed for convenience (null when none). */
  last_scheduling_error: string | null;
  /** Latest run outcome classification, echoed for convenience (null when unstamped). */
  last_run_outcome: string | null;
  /** `AgentErrorCode` of the latest run error; surfaces render its catalog text. */
  last_run_error_code: string | null;
}

function toMs(value: string | Date | null | undefined): number | null {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(value);
  const ms = d.getTime();
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Derive an automation's health from already-selected fields.
 *
 * `degraded` when the automation is `active` AND any of:
 *   - it dispatches on an event but has neither a run nor an activation stamp
 *     (external reference capture deliberately does not dispatch, and a
 *     mention-only trigger waits for its first mention);
 *   - its latest run ended in a terminal failure (`failed`/`timeout`) — the
 *     automation ran and broke, regardless of the scheduler cursor; or
 *   - at least half of a meaningful window of recent terminal runs failed — a
 *     pattern one fresh success must not hide; or
 *   - its `next_run_at` is in the past by more than the missed-firing margin
 *     (a missed firing), UNLESS a run is currently in flight (claimed/running)
 *     — an active dispatch is healthy, we don't false-degrade mid-tick; or
 *   - its latest run is pending, claimed or running past the run stale interval
 *     (AUTOMATION_RUN_STALE_INTERVAL). A renewed lease does not prove that an
 *     old run is making progress.
 * Otherwise `healthy`.
 */
export function computeAutomationHealth(
  input: AutomationHealthInput,
  now: number = Date.now()
): AutomationHealth {
  const reasons: string[] = [];
  const lastError = input.latestRunError ?? null;
  const lastOutcome = input.latestRunOutcome ?? null;
  const lastErrorCode = runErrorCode('automation', lastError);
  const shownError = (lastErrorCode && AGENT_ERRORS[lastErrorCode].message) || lastError;

  // Archived automations are intentionally idle and therefore healthy.
  if (input.status !== 'active') {
    return {
      health: 'healthy',
      reasons,
      last_scheduling_error: lastError,
      last_run_outcome: lastOutcome,
      last_run_error_code: lastErrorCode,
    };
  }

  const runInFlight = IN_FLIGHT_RUN_STATUSES.has(input.latestRunStatus ?? '');

  if (input.scheduleAutoPausedAt != null) {
    const failures = Math.max(0, Number(input.consecutiveScheduledFailures ?? 0));
    reasons.push(
      `schedule auto-paused after ${failures} consecutive execution failures`
    );
  }

  // External reference subscriptions only retain observations. Native
  // subscribers can both capture and dispatch, so only external capture is exempt.
  const captureOnlyTriggers = new Set<AutomationTrigger>(input.externalExecutor
    ? referenceCaptureTriggers(input.triggers ?? []) : []);
  const dispatchTriggers = (input.triggers ?? []).filter(
    (trigger): trigger is AutomationEventTrigger =>
      trigger.kind === 'event' && !captureOnlyTriggers.has(trigger)
  );
  // A mention-only trigger waits for its first mention; silence is expected.
  const waitsForFirstMention =
    dispatchTriggers.length > 0 &&
    dispatchTriggers.every((trigger) => trigger.match?.mention_only === true);
  if (
    dispatchTriggers.length > 0 &&
    !waitsForFirstMention &&
    input.latestRunStatus == null &&
    input.lastEventActivationAt == null
  ) {
    reasons.push('event trigger configured, but no dispatch observed yet');
  }

  if (FAILED_RUN_STATUSES.has(input.latestRunStatus ?? '')) {
    const label = lastOutcome
      ? `latest run ${input.latestRunStatus} (${lastOutcome})`
      : `latest run ${input.latestRunStatus}`;
    reasons.push(shownError ? `${label}: ${shownError}` : label);
  }

  const recentStatuses = input.recentTerminalRunStatuses ?? [];
  const recentFailures = recentStatuses.filter((status) =>
    FAILED_RUN_STATUSES.has(status)
  ).length;
  // Ten outcomes is enough evidence to avoid one-off noise; at least half
  // failing is a severe, explainable pattern. A success recovers immediately
  // only when it brings the bounded window below that threshold.
  if (recentStatuses.length >= 10 && recentFailures * 2 >= recentStatuses.length) {
    reasons.push(
      `${recentFailures} of ${recentStatuses.length} recent terminal runs failed or timed out`
    );
  }

  // Missed firing: next_run_at is well in the past and nothing is dispatching.
  const nextRunMs = toMs(input.nextRunAt);
  if (!runInFlight && nextRunMs != null) {
    if (input.externalExecutor) {
      const schedule = scheduleTriggerOf(input.triggers);
      const graceMs = schedule
        ? scheduleOverdueGraceMs({ schedule: schedule.cron, timezone: schedule.timezone, nextRunAt: nextRunMs })
        : null;
      if (graceMs != null && nextRunMs < now - graceMs) {
        const overdueMin = Math.round((now - nextRunMs) / 60_000);
        reasons.push(`no external client claimed the due window: next_run_at overdue by ~${overdueMin} min`);
      }
    } else if (nextRunMs < now - missedFiringMarginMs()) {
      const overdueMin = Math.round((now - nextRunMs) / 60_000);
      reasons.push(`missed firing: next_run_at overdue by ~${overdueMin} min`);
    }
  }

  // In-flight runs suppress missed-firing noise while they are recent, but
  // cannot hide an uncompleted window indefinitely by renewing its lease.
  if (input.latestRunStatus === 'pending' || runInFlight) {
    const runCreatedMs = toMs(input.latestRunCreatedAt);
    const staleMs = pgIntervalToMs(intervals.automationRunStaleInterval);
    if (runCreatedMs != null && runCreatedMs < now - staleMs) {
      const stuckMin = Math.round((now - runCreatedMs) / 60_000);
      reasons.push(`stuck ${input.latestRunStatus} run: ${input.latestRunStatus} for ~${stuckMin} min`);
    }
  }

  return {
    health: reasons.length > 0 ? 'degraded' : 'healthy',
    reasons,
    last_scheduling_error: lastError,
    last_run_outcome: lastOutcome,
    last_run_error_code: lastErrorCode,
  };
}
