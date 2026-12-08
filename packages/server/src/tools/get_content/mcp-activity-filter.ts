import { type DbClient, pgTextArray } from "../../db/client";
import type { McpActivityScope } from "../../utils/content-search/sql-fragments";
import { ToolUserError } from "../../utils/errors";

/**
 * Confirm the caller owns this activity on one of the Connected App's OAuth
 * registrations, and read its kind. `clientIds` contains the registrations
 * grouped on that app page; the activity counts as a session only when every
 * matching row is one, so a conversation row always keeps the owner check.
 */
export async function resolveMcpActivityScope(
	sql: DbClient,
	userId: string | null,
	clientIds: string[],
	activityId: string,
): Promise<McpActivityScope> {
	const [row] = userId
		? await sql<{ rows: number; session_only: boolean }>`
    SELECT count(*)::int AS rows, bool_and(activity_kind = 'session') AS session_only
    FROM public.mcp_client_conversations
    WHERE user_id = ${userId}
      AND client_id = ANY(${pgTextArray(clientIds)}::text[])
      AND conversation_id = ${activityId}
  `
		: [];
	if (!userId || !row || row.rows === 0) {
		throw new ToolUserError("MCP activity not found.", 404);
	}
	return {
		userId,
		activityId,
		kind: row.session_only ? "session" : "conversation",
	};
}
