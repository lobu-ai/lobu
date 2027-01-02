import { newDraftMetadata } from '../authz/operation-quota-admission';
import { compileConnectionRowVisibility } from "../authz/connection-visibility";
import { type DbClient, getDb, parsePgTextArray } from "../db/client";
import { emit } from "../events/emitter";
import { runClearedHold, runsWithoutHold } from "../authz/connector-policy";
import { applyRunConnectorPolicyAtClaim, evaluateRunPolicies, resolveRunConnectorPolicy } from "../authz/operation-run-policy";
import { getOperationForConnection } from "../operations/connector-operations";
import { validateOperationInput } from "../operations/input-validation";
import { PolicyEvaluationNeeded } from "../policies/custom";
import { DEFAULT_PAGE_ACTIVATION_SECONDS, normalizePageActivationUrl } from "../runs/page-activation";
import { createConnectorOperationRun } from "../runs/queue-service";
import { supersedeActionEvent } from "../tools/admin/approval-events";
import { DEVICE_MOVED_TOMBSTONE } from "../utils/device-pin-tombstones";
import { ToolUserError } from "../utils/errors";

type HandoffSource = {
	event_id: number;
	browser_url: string;
	browser_run_id: number;
	connection_id: number;
	connector_key: string;
	action_key: string;
	action_input: Record<string, unknown> | null;
	automation_id: number | null;
	parent_run_id: number | null;
	policy_principal_kind: "agent" | "automation" | "user" | "app" | null;
	policy_principal_id: string | null;
	status: string;
	approval_status: string;
	activation_kind: string | null;
	activation_target_urls: string | string[] | null;
	run_metadata: Record<string, unknown> | null;
	activated_at: Date | string | null;
	expires_at: Date | string | null;
};

async function loadHandoffSource(
	organizationId: string,
	userId: string,
	eventId: number,
): Promise<HandoffSource> {
	const sql = getDb();
	const visibility = compileConnectionRowVisibility(
		{ organizationId, principal: userId },
		"c",
	);
	let query = sql`
		SELECT
			t.event_id,
			t.browser_url,
			t.browser_run_id,
			r.connection_id,
			r.connector_key,
			r.action_key,
			r.action_input,
			r.automation_id,
			r.parent_run_id,
			r.policy_principal_kind,
			r.policy_principal_id,
			r.status,
			r.approval_status,
			r.activation_kind,
			r.activation_target_urls,
			r.run_metadata,
			r.activated_at,
			r.expires_at
		FROM notification_targets t
		JOIN events e
		  ON e.id = t.event_id
		 AND e.organization_id = ${organizationId}
		JOIN runs r
		  ON r.id = t.browser_run_id
		 AND r.organization_id = e.organization_id
		JOIN connections c
		  ON c.id = r.connection_id
		 AND c.organization_id = e.organization_id
		 AND c.deleted_at IS NULL
		WHERE t.event_id = ${eventId}
		  AND t.user_id = ${userId}
		  AND t.browser_url IS NOT NULL
		  AND r.created_by_user_id = ${userId}
	`;
	query = sql`${query} ${sql.unsafe(visibility)} LIMIT 1`;
	const rows = (await query) as unknown as HandoffSource[];
	const source = rows[0];
	if (!source) {
		throw new ToolUserError("Browser handoff not found.", 404);
	}
	return source;
}

function isReady(source: HandoffSource): boolean {
	return (
		source.run_metadata?.page_activation_identity === "exact" &&
		source.status === "pending" &&
		["auto", "approved"].includes(source.approval_status) &&
		source.activation_kind === "page_visit" &&
		source.activated_at == null &&
		source.expires_at != null &&
		new Date(source.expires_at).getTime() > Date.now()
	);
}

function isFailedOrCancelled(source: HandoffSource): boolean {
	return source.status === "failed" || source.status === "timeout" || source.status === "cancelled";
}

/**
 * Withdraw a draft its owner dismissed before opening its page. A draft that
 * was already opened, finished, or still awaits approval is left as it is. The
 * card, which only an approved run has, settles with the run.
 */
export async function withdrawUnopenedDraft(
	tx: DbClient,
	organizationId: string,
	userId: string,
	runId: number,
): Promise<void> {
	const message = "Dismissed before the page was opened.";
	const withdrawn = await tx`
		UPDATE runs
		SET status = 'cancelled', completed_at = current_timestamp,
			outcome = NULL, error_message = ${message}
		WHERE id = ${runId}
			AND organization_id = ${organizationId}
			AND created_by_user_id = ${userId}
			AND activation_kind = 'page_visit'
			AND activated_at IS NULL
			AND status = 'pending'
			AND approval_status IN ('auto', 'approved')
		RETURNING id
	`;
	if (withdrawn.length === 0) return;
	await supersedeActionEvent(
		runId,
		organizationId,
		"failed",
		(operation) => `${operation} — dismissed`,
		message,
		{ run_status: "cancelled", error_message: message },
		null,
		tx,
	);
}

export type OwnBrowserDraftState = "filling" | "filled" | "failed";

/**
 * A draft that its owner fills in their own signed-in browser, as Safari on an
 * iPhone does, instead of in a paired Chrome. The run is claimed before the
 * page changes, under the same policy and usage limits as a worker's claim, so
 * no other browser can fill it too. Only the sign-in that claimed it can finish
 * it, or give it back when nothing was filled. An abandoned claim is timed out
 * by the stale-run reaper. It is never recorded as submitted.
 */
export async function settleOwnBrowserDraft(
	organizationId: string,
	userId: string,
	eventId: number,
	draft: { runId: number; url: string; state: OwnBrowserDraftState; sessionId: string },
): Promise<boolean> {
	// Only the claim needs the notice. Dismissing it meanwhile leaves the run with
	// the browser that holds it, which must still be able to end it.
	if (draft.state === "filling") {
		const source = await loadHandoffSource(organizationId, userId, eventId).catch((error) => {
			if (error instanceof ToolUserError && error.httpStatus === 404) return null;
			throw error;
		});
		if (!source || Number(source.browser_run_id) !== draft.runId) return false;
	}
	const owner = `${OWN_BROWSER_CLAIM_PREFIX}${draft.sessionId}`;
	const settled = draft.state === "filling"
		? await claimOwnBrowserDraft(organizationId, userId, draft.runId, draft.url, owner)
		: await getDb().begin((tx) => draft.state === "filled"
			? completeOwnBrowserDraft(tx, organizationId, userId, draft.runId, draft.url, owner)
			: releaseOwnBrowserDraft(tx, organizationId, userId, draft.runId, draft.url, owner));
	if (settled) emit(organizationId, { keys: ["notifications", "notifications-unread-count", "activity-feed"] });
	return settled;
}

const OWN_BROWSER_CLAIM_PREFIX = "own-browser:";

async function claimOwnBrowserDraft(
	organizationId: string,
	userId: string,
	runId: number,
	url: string,
	owner: string,
): Promise<boolean> {
	const claim = () => getDb().begin(async (tx) => {
		const ready = await tx`
			SELECT r.id FROM runs r
			JOIN connections c ON c.id = r.connection_id AND c.organization_id = r.organization_id
			WHERE r.id = ${runId}
				AND r.organization_id = ${organizationId}
				AND r.created_by_user_id = ${userId}
				AND r.run_type = 'action'
				AND r.activation_kind = 'page_visit'
				AND r.run_metadata->>'page_activation_identity' = 'exact'
				AND r.activated_at IS NULL
				AND r.status = 'pending'
				AND r.approval_status IN ('auto', 'approved')
				AND r.expires_at > current_timestamp
				AND ${url} = ANY(r.activation_target_urls)
				AND c.status = 'active' AND c.deleted_at IS NULL
				AND c.error_message IS DISTINCT FROM ${DEVICE_MOVED_TOMBSTONE}
			FOR UPDATE OF r
		`;
		if (ready.length === 0) return false;
		// Settles or parks the run itself when current policy no longer allows it.
		if (!await applyRunConnectorPolicyAtClaim({ organizationId, runId, sql: tx })) return false;
		const claimed = await tx`
			UPDATE runs
			SET status = 'running', claimed_at = current_timestamp,
				last_heartbeat_at = current_timestamp, claimed_by = ${owner},
				run_metadata = jsonb_set(run_metadata, '{page_activation_url}', to_jsonb(${url}::text))
			WHERE id = ${runId} AND status = 'pending' AND expires_at > clock_timestamp()
			RETURNING id
		`;
		return claimed.length === 1;
	});
	try {
		return await claim();
	} catch (error) {
		// A custom policy is evaluated outside the claim, then claimed once more.
		if (!(error instanceof PolicyEvaluationNeeded)) throw error;
		await evaluateRunPolicies(organizationId, runId);
		return claim();
	}
}

async function completeOwnBrowserDraft(
	tx: DbClient,
	organizationId: string,
	userId: string,
	runId: number,
	url: string,
	owner: string,
): Promise<boolean> {
	const output = { prepared: true, submitted: false, page_url: url };
	const [run] = await tx<{ approval_status: string }>`
		UPDATE runs
		SET status = 'completed', completed_at = current_timestamp, action_output = ${tx.json(output)}
		WHERE id = ${runId} AND organization_id = ${organizationId}
			AND created_by_user_id = ${userId}
			AND status = 'running' AND claimed_by = ${owner}
			AND run_metadata->>'page_activation_url' = ${url}
		RETURNING approval_status
	`;
	if (!run) return false;
	const card = await supersedeActionEvent(
		runId,
		organizationId,
		"completed",
		(operation) => `${operation} — completed`,
		(operation) => `Action completed: ${operation}`,
		{ action_output: output },
		null,
		tx,
	);
	if (card === undefined && run.approval_status === "approved") {
		throw new Error(`Cannot complete approval run ${runId}: its approval card is missing`);
	}
	return true;
}

async function releaseOwnBrowserDraft(
	tx: DbClient,
	organizationId: string,
	userId: string,
	runId: number,
	url: string,
	owner: string,
): Promise<boolean> {
	const released = await tx`
		UPDATE runs
		SET status = 'pending', claimed_at = NULL, last_heartbeat_at = NULL, claimed_by = NULL,
			run_metadata = run_metadata - 'page_activation_url'
		WHERE id = ${runId} AND organization_id = ${organizationId}
			AND created_by_user_id = ${userId}
			AND status = 'running' AND claimed_by = ${owner}
			AND run_metadata->>'page_activation_url' = ${url}
		RETURNING id
	`;
	if (released.length === 0) return false;
	// Dismissed while it was being filled: the owner no longer wants it offered.
	const offered = await tx`
		SELECT 1 FROM notification_targets
		WHERE browser_run_id = ${runId} AND user_id = ${userId}
		LIMIT 1
	`;
	if (offered.length === 0) await withdrawUnopenedDraft(tx, organizationId, userId, runId);
	return true;
}

/** The page a browser reports, in the form activation targets are stored in. */
export function draftPageUrl(value: unknown): string | null {
	if (typeof value !== "string") return null;
	try {
		return normalizePageActivationUrl(value);
	} catch {
		return null;
	}
}

/**
 * Recreate an expired page-activation run from the exact notification the
 * signed-in owner clicked. The target row is the serialization point: two app
 * replicas racing the same click either reuse the newly-ready run or converge
 * through the per-old-run idempotency key.
 */
export async function recreateBrowserHandoff(
	organizationId: string,
	userId: string,
	eventId: number,
	attempt = 0,
): Promise<{
	browser_url: string;
	browser_handoff: {
		run_id: number;
		state: "ready";
		expires_at: string;
		error_message: null;
	};
}> {
	const source = await loadHandoffSource(organizationId, userId, eventId);
	const policy = await resolveRunConnectorPolicy({ organizationId, runId: source.browser_run_id });
	if (!policy || policy.effect === "deny") {
		throw new ToolUserError("Current policy blocks this draft operation.", 409);
	}
	if (!runsWithoutHold(policy.effect) && (!isReady(source) || !runClearedHold(policy.effect, source))) {
		throw new ToolUserError("Current policy requires approval. Request this draft again and approve it before visiting its page.", 409);
	}
	if (isReady(source)) {
		return {
			browser_url: source.browser_url,
			browser_handoff: {
				run_id: source.browser_run_id,
				state: "ready",
				expires_at: new Date(source.expires_at!).toISOString(),
				error_message: null,
			},
		};
	}
	if (
		!isFailedOrCancelled(source) &&
		(source.status === "running" || source.status === "completed" || source.activated_at != null)
	) {
		throw new ToolUserError(
			"This draft handoff was already activated. Open the existing browser tab or dismiss the card.",
			409,
		);
	}
	if (
		source.activation_kind !== "page_visit" ||
		!["auto", "approved"].includes(source.approval_status) ||
		!source.action_input
	) {
		throw new ToolUserError(
			"This notification is not a recreatable page-activated draft.",
			409,
		);
	}

	const resolved = await getOperationForConnection(
		organizationId,
		source.connection_id,
		source.action_key,
	);
	if (!resolved || resolved.connection.status !== "active") {
		throw new ToolUserError(
			"The connector for this draft is no longer available.",
			409,
		);
	}
	if (resolved.operation.backend !== "local_action") {
		throw new ToolUserError(
			"This draft action is no longer enabled for automatic page activation.",
			409,
		);
	}
	const validationError = validateOperationInput(
		resolved.operation,
		source.action_input,
	);
	if (validationError) {
		throw new ToolUserError(
			`This saved draft no longer matches the connector action: ${validationError}`,
			409,
		);
	}
	if (source.run_metadata?.page_activation_identity !== "exact") {
		throw new ToolUserError("This draft's original page target was lost. Create a new draft with its full URL.", 409);
	}
	const activationUrls = parsePgTextArray(source.activation_target_urls);
	if (activationUrls.length === 0) {
		throw new ToolUserError("This draft has no page-activation target.", 409);
	}

	const sql = getDb();
	const result = await sql.begin(async (tx) => {
		const locked = await tx<{
			browser_run_id: number | null;
		}>`
			SELECT browser_run_id
			FROM notification_targets
			WHERE event_id = ${eventId}
			  AND user_id = ${userId}
			FOR UPDATE
		`;
		if (locked.length === 0) {
			throw new ToolUserError("Browser handoff not found.", 404);
		}
		if (locked[0]?.browser_run_id !== source.browser_run_id) {
			return null;
		}
		const created = await createConnectorOperationRun({
			organizationId,
			connectionId: source.connection_id,
			connectorKey: source.connector_key,
			operationKey: source.action_key,
			operationInput: source.action_input!,
			approvalMode: "inline",
			activation: {
				kind: "page_visit",
				urls: activationUrls,
				expiresInSeconds: DEFAULT_PAGE_ACTIVATION_SECONDS,
			},
			requireCompiledCode: true,
			createdByUserId: userId,
			policyPrincipalKind: source.policy_principal_kind,
			policyPrincipalId: source.policy_principal_id,
			automationId: source.automation_id,
			parentRunId: source.parent_run_id,
			runMetadata: newDraftMetadata(source.run_metadata),
			idempotencyKey: `notification-browser-handoff:${eventId}:retry:${source.browser_run_id}`,
			db: tx,
		});
		await tx`
			UPDATE notification_targets
			SET browser_run_id = ${created.runId}, read_at = NULL
			WHERE event_id = ${eventId}
			  AND user_id = ${userId}
		`;
		const [newRun] = await tx<{ id: number; expires_at: Date | string }>`
			SELECT id, expires_at
			FROM runs
			WHERE id = ${created.runId}
		`;
		if (!newRun?.expires_at) {
			throw new Error("Recreated browser handoff has no expiry.");
		}
		return newRun;
	});

	if (result === null) {
		// A concurrent click already swapped browser_run_id: re-read and settle on
		// whatever that request created. Bounded so a pathological swap loop fails
		// the request instead of spinning it.
		if (attempt >= 3) {
			throw new ToolUserError(
				"This draft handoff is being recreated by another request. Reload and try again.",
				409,
			);
		}
		return recreateBrowserHandoff(organizationId, userId, eventId, attempt + 1);
	}
	emit(organizationId, { keys: ["notifications", "activity-feed"] });
	return {
		browser_url: source.browser_url,
		browser_handoff: {
			run_id: result.id,
			state: "ready",
			expires_at: new Date(result.expires_at).toISOString(),
			error_message: null,
		},
	};
}
