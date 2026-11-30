/**
 * The one pending → expired transition for a human gate.
 *
 * Two clocks can expire an undecided approval: the long-horizon TTL
 * (`intervals.pendingApprovalTtlDays`, swept daily) and a caller-chosen
 * deadline (`runs.expires_at`, set by `notifications.send({ input_schema,
 * expires_at })`, swept every minute and enforced at decision time). Both end
 * in the SAME state — `approval_status='expired', status='cancelled'` plus a
 * superseded, non-actionable card — so both go through `expireApprovalRun`.
 *
 * Deadline scope: `expires_at` already carries other meanings on pending
 * approval rows. A page-activated browser draft (`activation_kind IS NOT NULL`)
 * holds its activation window there and its own activation path owns that
 * clock, so the deadline lapse excludes every activated run. Queue jobs
 * (`approval_status='auto'`) and check holds (`approval_status='check'`) never
 * match `approval_status='pending'`.
 *
 * Race safety: the UPDATE re-asserts `approval_status='pending'` and the lapse
 * predicate, so a human decision committed first wins, and a decision claim
 * that re-asserts the open deadline (see `approvalDeadlineOpen`) loses once
 * the deadline has passed. Only one writer can commit the expiry.
 */

import type { DbClient } from "../db/client";
import { pgTextArray } from "../db/client";
import { supersedeActionEvent } from "../tools/admin/approval-events";
import { APPROVAL_RUN_TYPES } from "../utils/run-statuses";

export type ApprovalLapse =
	| { kind: "ttl"; ttlDays: number }
	| { kind: "deadline" };

export interface ExpiredApprovalRun {
	id: number;
	organizationId: string;
	expiresAt: string | null;
}

const DEADLINE_REASON = "Approval expired: nobody decided before its deadline.";

export function approvalLapseReason(lapse: ApprovalLapse): string {
	if (lapse.kind === "deadline") return DEADLINE_REASON;
	return `Approval expired: nobody decided within ${lapse.ttlDays} day${lapse.ttlDays === 1 ? "" : "s"}.`;
}

/** The lapse half of the candidate predicate; the caller supplies the pending-approval half. */
export function approvalLapsePredicate(db: DbClient, lapse: ApprovalLapse) {
	return lapse.kind === "ttl"
		? db`created_at < NOW() - (${lapse.ttlDays}::int * interval '1 day')`
		: db`activation_kind IS NULL AND expires_at IS NOT NULL AND expires_at <= current_timestamp`;
}

function toIso(value: unknown): string | null {
	if (value == null) return null;
	return new Date(value as string | Date).toISOString();
}

/**
 * Expire one pending approval run if `lapse` holds for it, and supersede its
 * card in the same transaction. Returns null when the run is not (or no longer)
 * a pending approval matching `lapse`. Throws when the card is missing so the
 * caller's transaction rolls the expiry back instead of committing a terminal
 * run whose card still asks for a decision.
 */
export async function expireApprovalRun(
	tx: DbClient,
	runId: number,
	organizationId: string,
	lapse: ApprovalLapse,
): Promise<ExpiredApprovalRun | null> {
	const reason = approvalLapseReason(lapse);
	const rows = (await tx`
    UPDATE runs
    SET approval_status = 'expired',
        status = 'cancelled',
        error_message = ${reason},
        completed_at = NOW()
    WHERE id = ${runId}
      AND organization_id = ${organizationId}
      AND approval_status = 'pending'
      AND run_type = ANY(${pgTextArray([...APPROVAL_RUN_TYPES])}::text[])
      AND ${approvalLapsePredicate(tx, lapse)}
    RETURNING id, organization_id, expires_at
  `) as unknown as Array<{ id: string | number; organization_id: string; expires_at: unknown }>;
	const row = rows[0];
	if (!row) return null;
	const expiresAt = toIso(row.expires_at);

	// `events` stays append-only. interaction_status has no 'expired' member, so
	// the card uses 'rejected' as its non-actionable UI state while run status
	// and metadata retain the precise expiry reason.
	const eventId = await supersedeActionEvent(
		Number(row.id),
		row.organization_id,
		"rejected",
		(operation) => `${operation} — expired`,
		reason,
		lapse.kind === "ttl"
			? { reason, expired: true, expired_after_days: lapse.ttlDays }
			: { reason, expired: true, expires_at: expiresAt },
		null,
		tx,
	);
	if (eventId === undefined) {
		throw new Error(`Cannot expire approval run ${Number(row.id)}: its approval card is missing`);
	}
	return { id: Number(row.id), organizationId: row.organization_id, expiresAt };
}

/**
 * Decision-time half of the deadline: a run whose deadline passed is expired
 * now, before the minute sweep reaches it, so approve/reject/cancel never
 * decide it. Returns the deadline of a run that this call or an earlier sweep
 * expired, else null (the run is not a deadline-carrying expired approval).
 */
export async function settleLapsedApprovalDeadline(
	db: DbClient,
	runId: number,
	organizationId: string,
): Promise<{ expiresAt: string; expiredNow: boolean } | null> {
	const expired = await expireApprovalRun(db, runId, organizationId, { kind: "deadline" });
	if (expired?.expiresAt) return { expiresAt: expired.expiresAt, expiredNow: true };
	const [run] = (await db`
    SELECT expires_at FROM runs
    WHERE id = ${runId} AND organization_id = ${organizationId}
      AND approval_status = 'expired'
      AND run_type = ANY(${pgTextArray([...APPROVAL_RUN_TYPES])}::text[])
      AND activation_kind IS NULL AND expires_at IS NOT NULL
  `) as unknown as Array<{ expires_at: unknown }>;
	const expiresAt = toIso(run?.expires_at);
	return expiresAt ? { expiresAt, expiredNow: false } : null;
}

/**
 * Re-asserted by every claim that decides a pending approval: once the
 * deadline has passed, the decision matches zero rows and expiry wins.
 * Activated runs are excluded because their `expires_at` is an activation
 * window, not a decision deadline.
 */
export function approvalDeadlineOpen(db: DbClient) {
	return db`(activation_kind IS NOT NULL OR expires_at IS NULL OR expires_at > current_timestamp)`;
}
