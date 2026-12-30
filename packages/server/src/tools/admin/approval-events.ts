import { type DbClient, getDb, parsePgNumberArray } from "../../db/client";
import { queueOperationOutcomeFollowup } from "../../operations/operation-outcome-followup";
import { runOwnerFence } from "../../runs/run-lease";
import { insertEvent } from "../../utils/insert-event";
import { HELD_ACTION_KEY } from "./action-tool-registry";

/**
 * The human who decided an approval. Threaded from the approve/reject handler
 * into every event of the post-decision chain so each state records who
 * authorized it. `null` denotes a later system-driven transition.
 */
function quotaRefusalRetryAt(quota: unknown): string | undefined {
	const refusal = quota as { outcome?: unknown; retry_at?: unknown } | undefined;
	return refusal?.outcome === "refused" && typeof refusal.retry_at === "string" ? refusal.retry_at : undefined;
}

export interface ApprovalReviewer {
	userId: string;
	name: string | null;
}

/**
 * What an operation card is called: the connector operation's display name
 * stamped on the card when it was queued ("Search Emails"), falling back to its
 * action key — the card's, else the run's — for a card that never recorded one.
 */
export function operationCardLabel(
	metadata: Record<string, unknown>,
	runActionKey?: string | null,
): string {
	const label =
		metadata.operation_name ??
		metadata.action_name ??
		metadata.operation_key ??
		metadata.action_key ??
		runActionKey;
	return typeof label === "string" && label !== "" ? label : "Operation";
}

/**
 * Card title or content. A callback receives the card's
 * {@link operationCardLabel}, so a caller holding only `runs.action_key` still
 * renders the operation's display name.
 */
export type CardText = string | ((operation: string) => string);

/**
 * Fail-closed guard for a managed approval DECISION's card. {@link
 * supersedeActionEvent} returns `undefined` when the run has NO approval card
 * (`current_event_records` has no matching `interaction_type='approval'` row) —
 * which is legitimate only for auto/no-approval worker actions that never had a
 * card. A managed approval DECISION (approve/reject/expire) must never commit
 * its runs write without the card, or the run goes terminal while the timeline
 * stays stuck at the prior card. Callers throw on `undefined` so the enclosing
 * transaction rolls the runs write back.
 */
export function requireApprovalCard(
	runId: number,
	eventId: number | undefined,
	transition: string,
): asserts eventId is number {
	if (eventId === undefined) {
		throw new Error(
			`Cannot transition approval run ${runId} to '${transition}': its approval card is missing`,
		);
	}
}

/**
 * Atomically persist a claimed run's terminal 'completed' state AND its
 * 'completed' card. The runs write is guarded (status='running' AND
 * approval_status='approved'), so concurrent terminalizations — a human retry
 * and the stale-run reaper — cannot double-finalize: exactly one UPDATE wins,
 * the loser matches zero rows and writes no card. The card guard runs INSIDE
 * the tx, so a missing card rolls the completed write back (fail-closed).
 *
 * `expectedOwner` is the lease this write is allowed to finalize under: the
 * owner the caller claimed, or the one it read off the row when recovering a
 * run someone else claimed. It is required, because a terminalization that
 * skips the owner check is exactly the one that overwrites a re-claim.
 *
 * Returns the completed card event id, or null when the run was no longer in
 * the claimed state (already terminalized concurrently) — the caller returns a
 * "decided concurrently" outcome instead of writing anything.
 */
export async function terminalizeApprovalRunCompleted(
	runId: number,
	organizationId: string,
	output: Record<string, unknown>,
	card: { title: CardText; content: CardText },
	reviewer: ApprovalReviewer | null,
	expectedOwner: string | null,
	db: DbClient = getDb(),
): Promise<number | null> {
	return db.begin(async (tx) => {
		const rows = await tx`
			UPDATE runs
			SET status = 'completed', completed_at = NOW(),
				action_output = ${tx.json(output)}
			WHERE id = ${runId}
				AND organization_id = ${organizationId}
				AND status = 'running'
				AND approval_status = 'approved'
				${runOwnerFence(tx, expectedOwner)}
			RETURNING id
		`;
		if (rows.length === 0) return null;
		const cardId = await supersedeActionEvent(
			runId,
			organizationId,
			"completed",
			card.title,
			card.content,
			{ output },
			reviewer,
			tx,
		);
		requireApprovalCard(runId, cardId, "completed");
		return cardId;
	});
}

/**
 * The `interaction_status` an approval card carries for a run `status`. Shared
 * with writers that insert a card for a run that had none, so both agree.
 */
export function approvalCardInteractionStatus(
	status: string,
	extraMetadata: Record<string, unknown>,
): "approved" | "rejected" | "completed" | "failed" | "pending" {
	if (status === "confirmed" || (status === "running" && extraMetadata.quota !== undefined)) return "approved";
	if (status === "rejected" || status === "completed") return status;
	return status === "failed" || status === "cancelled" ? "failed" : "pending";
}

/**
 * Append the next durable state of an approval card, optionally on the
 * caller's transaction handle. Returns undefined when the run has no current
 * approval card so managed transitions can fail closed before committing the
 * matching `runs` write.
 */
export async function supersedeActionEvent(
	runId: number,
	organizationId: string,
	status: string,
	titleText: CardText,
	contentText: CardText,
	extraMetadata: Record<string, unknown> = {},
	reviewer: ApprovalReviewer | null = null,
	db: DbClient = getDb(),
	interactionInput?: Record<string, unknown> | null,
): Promise<number | undefined> {
	const sql = db;
	const originalEvent = await sql`
    SELECT id, entity_ids, metadata, author_name, interaction_input_schema, interaction_input,
      (SELECT action_key FROM runs WHERE id = ${runId} AND organization_id = ${organizationId}) AS run_action_key
    FROM current_event_records
    WHERE run_id = ${runId}
      AND organization_id = ${organizationId}
      AND semantic_type = 'operation'
      AND interaction_type = 'approval'
    LIMIT 1
  `;
	if (originalEvent.length === 0) return undefined;

	const orig = originalEvent[0] as any;
	// Carry the reviewer forward. A decision supplies one; later system
	// transitions inherit the reviewer stamped on the prior state.
	const priorMetadata = (orig.metadata ?? {}) as Record<string, unknown>;
	const operationName = operationCardLabel(priorMetadata, orig.run_action_key);
	const title =
		typeof titleText === "function" ? titleText(operationName) : titleText;
	const content =
		typeof contentText === "function" ? contentText(operationName) : contentText;
	const reviewedById =
		reviewer?.userId ??
		(priorMetadata.reviewed_by_id as string | undefined) ??
		null;
	const reviewedByName =
		reviewer?.name ??
		(priorMetadata.reviewed_by_name as string | undefined) ??
		null;
	const reviewedAt = reviewer
		? new Date().toISOString()
		: ((priorMetadata.reviewed_at as string | undefined) ?? null);

	// Every member may read the card, and a held change can answer or fail with
	// the name of a private connection: both stay on the run (`revealHeldActions`).
	const cardMetadata = orig.run_action_key === HELD_ACTION_KEY
		? { ...extraMetadata, output: undefined, action_output: undefined, error_message: undefined }
		: extraMetadata;

	const nextEvent = await insertEvent(
		{
			entityIds: parsePgNumberArray(orig.entity_ids),
			organizationId,
			originId: `run_${runId}_${status}_${Date.now()}`,
			title,
			content,
			semanticType: "operation",
			runId,
			interactionType: "approval",
			interactionStatus: approvalCardInteractionStatus(status, extraMetadata),
			interactionInputSchema:
				(orig.interaction_input_schema as Record<string, unknown> | null) ??
				null,
			interactionInput:
				interactionInput === undefined
					? ((orig.interaction_input as Record<string, unknown> | null) ?? null)
					: interactionInput,
			interactionOutput:
				((cardMetadata.output ?? cardMetadata.action_output) as
					| Record<string, unknown>
					| undefined) ?? null,
			interactionError:
				(cardMetadata.error_message as string | undefined) ?? null,
			supersedesEventId: Number(orig.id),
			createdBy: reviewedById,
			metadata: {
				...priorMetadata,
				status,
				...(reviewedById ? { reviewed_by_id: reviewedById } : {}),
				...(reviewedByName ? { reviewed_by_name: reviewedByName } : {}),
				...(reviewedAt ? { reviewed_at: reviewedAt } : {}),
				...(cardMetadata.output
					? { action_output: cardMetadata.output }
					: {}),
				...(cardMetadata.error_message
					? { error_message: cardMetadata.error_message }
					: {}),
				...cardMetadata,
			},
			authorName: orig.author_name ?? null,
		},
		{ sql },
	);

	// Auto runs also have cards, and a policy veto changes their run status to
	// rejected without ever asking a human. Only an actual approval request
	// carries approval_context (including an auto run later promoted to Ask).
	if (!priorMetadata.approval_context) return Number(nextEvent.id);

	await queueOperationOutcomeFollowup(sql, {
		runId,
		organizationId,
		cardStatus: status,
		operationName,
		connectionName:
			typeof priorMetadata.connection_name === "string"
				? priorMetadata.connection_name
				: null,
		output: extraMetadata.output ?? extraMetadata.action_output ?? null,
		usageLimitRetryAt: status === "cancelled" ? quotaRefusalRetryAt(extraMetadata.quota) : undefined,
		reason: String(
			extraMetadata.error_message ??
				extraMetadata.reject_reason ??
				extraMetadata.expiry_reason ??
				content,
		),
	});

	return Number(nextEvent.id);
}
