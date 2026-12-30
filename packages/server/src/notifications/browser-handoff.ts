import { newDraftMetadata } from '../authz/operation-quota-admission';
import { compileConnectionRowVisibility } from "../authz/connection-visibility";
import { type DbClient, getDb, parsePgNumberArray, parsePgTextArray } from "../db/client";
import { emit } from "../events/emitter";
import { runClearedHold, runsWithoutHold } from "../authz/connector-policy";
import { resolveRunConnectorPolicy } from "../authz/operation-run-policy";
import { getOperationForConnection } from "../operations/connector-operations";
import { validateOperationInput } from "../operations/input-validation";
import { DEFAULT_PAGE_ACTIVATION_SECONDS, PAGE_ACTIVATION_REFUSED_BY_KEY } from "../runs/page-activation";
import { createConnectorOperationRun } from "../runs/queue-service";
import { requireApprovalCard, supersedeActionEvent } from "../tools/admin/approval-events";
import { errorMessage, ToolUserError } from "../utils/errors";
import { insertEvent } from "../utils/insert-event";
import logger from "../utils/logger";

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
 * Recreate an expired page-activation run from the exact notification the
 * signed-in owner clicked. The target row is the serialization point: two app
 * replicas racing the same click either reuse the newly-ready run or converge
 * through the per-old-run idempotency key. The owner asking again offers it to
 * every browser; `keepRefusals` leaves out those that use another account.
 */
export async function recreateBrowserHandoff(
	organizationId: string,
	userId: string,
	eventId: number,
	{ attempt = 0, keepRefusals = false }: { attempt?: number; keepRefusals?: boolean } = {},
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
	// An account refusal settles the attempt without revoking its cleared hold.
	// Manual retries still require a ready run or current no-hold authority.
	if (!runsWithoutHold(policy.effect) && ((!keepRefusals && !isReady(source)) || !runClearedHold(policy.effect, source))) {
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

	const runMetadata = { ...newDraftMetadata(source.run_metadata) };
	if (!keepRefusals) delete runMetadata[PAGE_ACTIVATION_REFUSED_BY_KEY];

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
			runMetadata,
			idempotencyKey: `notification-browser-handoff:${eventId}:retry:${source.browser_run_id}`,
			db: tx,
		});
		if (keepRefusals && source.approval_status === "approved") {
			const [card] = await tx`
				SELECT id, entity_ids, metadata, author_name
				FROM current_event_records
				WHERE run_id = ${source.browser_run_id}
				  AND organization_id = ${organizationId}
				  AND semantic_type = 'operation'
				  AND interaction_type = 'approval'
				LIMIT 1
			`;
			requireApprovalCard(source.browser_run_id, card ? Number(card.id) : undefined, "reoffered");
			await tx`UPDATE runs SET approval_status = 'approved' WHERE id = ${created.runId}`;
			const metadata: Record<string, unknown> = { ...card.metadata, status: "running", run_id: created.runId };
			delete metadata.error_message;
			delete metadata.action_output;
			await insertEvent({
				entityIds: parsePgNumberArray(card.entity_ids),
				organizationId,
				originId: `run_${created.runId}_reoffered`,
				title: `${resolved.operation.name} — dispatched`,
				content: `Operation dispatched: ${resolved.operation.name}`,
				semanticType: "operation",
				connectorKey: source.connector_key,
				connectionId: source.connection_id,
				runId: created.runId,
				automationId: source.automation_id,
				interactionType: "approval",
				interactionStatus: "approved",
				interactionInputSchema: resolved.operation.input_schema ?? null,
				interactionInput: source.action_input,
				metadata,
				authorName: card.author_name ?? null,
			}, { sql: tx });
		}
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
		return recreateBrowserHandoff(organizationId, userId, eventId, { attempt: attempt + 1, keepRefusals });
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

/**
 * A draft refused by the browser that opened it waits again for its owner's
 * others, as a run of its own: a late report of the refused attempt can then
 * never settle the next one. Without a notification, or when policy or the
 * connector changed meanwhile, the draft stays failed.
 */
export async function reofferRefusedDraft(organizationId: string, runId: number): Promise<void> {
	try {
		const [refused] = await getDb()<{ event_id: number; user_id: string }>`
			SELECT t.event_id, t.user_id
			FROM runs r
			JOIN notification_targets t ON t.browser_run_id = r.id AND t.user_id = r.created_by_user_id
			WHERE r.id = ${runId}
			  AND r.organization_id = ${organizationId}
			  AND r.status = 'failed'
			  AND r.activation_kind = 'page_visit'
			  AND r.run_metadata->${PAGE_ACTIVATION_REFUSED_BY_KEY}::text ? r.activated_by_device_worker_id::text
			ORDER BY t.event_id DESC
			LIMIT 1
		`;
		if (refused) await recreateBrowserHandoff(organizationId, refused.user_id, Number(refused.event_id), { keepRefusals: true });
	} catch (error) {
		// The refused run is already settled; its notification still offers a retry.
		logger.warn({ run_id: runId, error: errorMessage(error) }, "[reofferRefusedDraft] draft not offered to another browser");
	}
}
