import { type DbClient, pgTextArray } from "../../db/client";
import { ToolUserError } from "../../utils/errors";

/**
 * Confirm the caller owns this activity on one of the Connected App's OAuth
 * registrations, and return the event key to filter on. Matching events by the
 * activity key rather than by a list of transport sessions keeps the read and
 * the per-call write constant-size: a host such as ChatGPT opens a new
 * transport session for every tool call, so a long-lived conversation would
 * otherwise carry tens of thousands of session ids.
 */
export async function resolveMcpActivityKey(
	sql: DbClient,
	userId: string | null,
	clientIds: string[],
	activityId: string,
): Promise<string> {
	const rows = await sql`
    SELECT 1
    FROM public.mcp_client_conversations
    WHERE user_id = ${userId}
      AND client_id = ANY(${pgTextArray(clientIds)}::text[])
      AND conversation_id = ${activityId}
    LIMIT 1
  `;
	if (rows.length === 0) {
		throw new ToolUserError("MCP activity not found.", 404);
	}
	return activityId;
}
