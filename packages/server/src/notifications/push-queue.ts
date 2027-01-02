import { type DbClient, pgTextArray } from "../db/client";
import { PUSH_NOTIFICATION_TASK } from "../scheduled/task-definitions";
import { enqueueTasksInTransaction } from "../scheduled/task-scheduler";
import { pushConfigured } from "./apns";

export interface PushTaskPayload {
	organizationId: string;
	eventId: number;
	sessionId: string;
}

/**
 * Queue one task per signed-in phone in the transaction that writes the
 * notification. Each phone keeps its own retries, so one that Apple cannot
 * reach never makes another buzz twice.
 */
export async function enqueuePush(
	tx: DbClient,
	organizationId: string,
	eventId: number,
	userIds: string[],
): Promise<void> {
	if (!pushConfigured()) return;
	const sessions = await tx<{ id: string }>`
		SELECT id FROM session
		WHERE "userId" = ANY(${pgTextArray(userIds)}::text[])
			AND "pushAddress" IS NOT NULL AND "expiresAt" > current_timestamp
	`;
	await enqueueTasksInTransaction(tx, sessions.map(({ id }) => ({
		name: PUSH_NOTIFICATION_TASK,
		payload: { organizationId, eventId, sessionId: id } satisfies PushTaskPayload,
		opts: { idempotencyKey: `${PUSH_NOTIFICATION_TASK}:${eventId}:${id}`, organizationId },
	})));
}
