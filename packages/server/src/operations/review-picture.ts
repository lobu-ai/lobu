/**
 * The page a held call is about, as it looked when it was held, for the person
 * deciding it. The picture is a help and never a condition: a call is held the
 * same way when none can be taken.
 */
import { eventArtifactBinding, runArtifactBinding } from "../gateway/files/artifact-store";
import { getLobuCoreServices } from "../lobu/gateway";
import { createConnectorOperationRun } from "../runs/queue-service";
import { waitForDeviceActionRun } from "../tools/admin/device-action-wait";
import { errorMessage } from "../utils/errors";
import { MAX_INLINE_ATTACHMENT_BYTES, materializeInlineAttachments } from "../utils/inline-attachments";
import logger from "../utils/logger";

/** The caller waits for its answer meanwhile. */
const PICTURE_BUDGET_MS = 8_000;
/** A page can show private things, so its picture goes long before the request's record does. */
const PICTURE_RETAIN_MS = 7 * 24 * 60 * 60 * 1000;

export interface ReviewPicture {
	contentType: string;
	bytes: Buffer;
}

/**
 * Runs the connector's own picture read as the held call's requester. The
 * caller has checked that policy lets that requester run it without asking.
 */
export async function takeReviewPicture(
	read: Pick<
		Parameters<typeof createConnectorOperationRun>[0],
		| "organizationId" | "connectionId" | "connectorKey" | "operationKey" | "operationInput" | "requireCompiledCode"
		| "policyPrincipalKind" | "policyPrincipalId" | "createdByUserId" | "automationId" | "parentRunId" | "runMetadata"
	>,
	abortSignal: AbortSignal | undefined,
): Promise<ReviewPicture | null> {
	const store = getLobuCoreServices()?.getArtifactStore?.();
	if (!store) return null;
	try {
		const run = await createConnectorOperationRun({ ...read, approvalMode: "device" });
		if (run.status !== "pending") return null;
		const budget = AbortSignal.timeout(PICTURE_BUDGET_MS);
		const result = await waitForDeviceActionRun(
			run.runId,
			read.organizationId,
			abortSignal ? AbortSignal.any([abortSignal, budget]) : budget,
		);
		const files = (result.output as { attachments?: unknown } | undefined)?.attachments;
		const id = Array.isArray(files) ? (files[0] as { artifact_id?: unknown } | undefined)?.artifact_id : undefined;
		if (result.status !== "completed" || typeof id !== "string") return null;
		const stored = await store.read(id, { binding: runArtifactBinding(run.runId), maxBytes: MAX_INLINE_ATTACHMENT_BYTES });
		// The card gets its own copy, which expires. This one would stay for good.
		await store.delete(id);
		return stored?.metadata.contentType.startsWith("image/")
			? { contentType: stored.metadata.contentType, bytes: stored.bytes }
			: null;
	} catch (error) {
		logger.warn({ error: errorMessage(error), connection_id: read.connectionId }, "No picture for a held operation");
		return null;
	}
}

/** The attachments of the held call's card, whose stored event the picture is bound to. */
export async function publishReviewPicture(
	picture: ReviewPicture | null,
	card: { organizationId: string; connectionId: number; originId: string },
): Promise<unknown[]> {
	if (!picture) return [];
	try {
		const { items } = await materializeInlineAttachments(
			[{
				id: card.originId,
				attachments: [{ kind: "image", filename: "page.png", mime_type: picture.contentType, data: picture.bytes.toString("base64") }],
			}],
			() => eventArtifactBinding(card),
			{ retainMs: PICTURE_RETAIN_MS },
		);
		return items[0]?.attachments ?? [];
	} catch (error) {
		logger.warn({ error: errorMessage(error), connection_id: card.connectionId }, "Could not store a held operation's picture");
		return [];
	}
}
