import { newDraftMetadata } from '../authz/operation-quota-admission';
import { compileConnectionRowVisibility } from "../authz/connection-visibility";
import { type DbClient, getDb, parsePgTextArray } from "../db/client";
import { emit } from "../events/emitter";
import { runClearedHold, runsWithoutHold } from "../authz/connector-policy";
import { resolveRunConnectorPolicy } from "../authz/operation-run-policy";
import { getOperationForConnection } from "../operations/connector-operations";
import { validateOperationInput } from "../operations/input-validation";
import { DEFAULT_PAGE_ACTIVATION_SECONDS, normalizePageActivationUrl } from "../runs/page-activation";
import { createConnectorOperationRun } from "../runs/queue-service";
import { supersedeActionEvent } from "../tools/admin/approval-events";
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

/**
 * Record a draft its owner's own browser filled without claiming the run, as
 * Safari on an iPhone does. It ends like a run Chrome filled: prepared, never
 * submitted, but with no activating device. A draft no longer waiting for this
 * exact page is left alone.
 */
export async function completeFilledHandoff(
	organizationId: string,
	userId: string,
	eventId: number,
	filled: { runId: number; url: string },
): Promise<"completed" | "unavailable"> {
	const source = await loadHandoffSource(organizationId, userId, eventId).catch((error) => {
		if (error instanceof ToolUserError && error.httpStatus === 404) return null;
		throw error;
	});
	if (!source || Number(source.browser_run_id) !== filled.runId || !isReady(source)) return "unavailable";
	const output = { prepared: true, submitted: false, page_url: filled.url };
	const completed = await getDb().begin(async (tx) => {
		const rows = await tx<{ approval_status: string }>`
			UPDATE runs
			SET status = 'completed', completed_at = current_timestamp,
				action_output = ${tx.json(output)},
				run_metadata = jsonb_set(run_metadata, '{page_activation_url}', to_jsonb(${filled.url}::text))
			WHERE id = ${filled.runId}
				AND organization_id = ${organizationId}
				AND created_by_user_id = ${userId}
				AND run_type = 'action'
				AND activation_kind = 'page_visit'
				AND run_metadata->>'page_activation_identity' = 'exact'
				AND activated_at IS NULL
				AND status = 'pending'
				AND approval_status IN ('auto', 'approved')
				AND expires_at > current_timestamp
				AND ${filled.url} = ANY(activation_target_urls)
			RETURNING approval_status
		`;
		if (rows.length === 0) return false;
		const card = await supersedeActionEvent(
			filled.runId,
			organizationId,
			"completed",
			(operation) => `${operation} — completed`,
			(operation) => `Action completed: ${operation}`,
			{ action_output: output },
			null,
			tx,
		);
		if (card === undefined && rows[0]?.approval_status === "approved") {
			throw new Error(`Cannot complete approval run ${filled.runId}: its approval card is missing`);
		}
		return true;
	});
	if (!completed) return "unavailable";
	emit(organizationId, { keys: ["notifications", "notifications-unread-count"] });
	return "completed";
}

/** The page a browser reports, in the form activation targets are stored in. */
export function filledPageUrl(value: unknown): string | null {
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
		(source.status === "completed" || source.activated_at != null)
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
