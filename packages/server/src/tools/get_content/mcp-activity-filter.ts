import { type DbClient, pgTextArray } from "../../db/client";
import type { McpActivityScope } from "../../utils/content-search/sql-fragments";
import { ToolUserError } from "../../utils/errors";

/**
 * Confirm the caller owns this activity on one of the Connected App's OAuth
 * registrations. `clientIds` contains the registrations grouped on that app
 * page.
 */
export async function resolveMcpActivityScope(
	sql: DbClient,
	userId: string | null,
	clientIds: string[],
	activityId: string,
): Promise<McpActivityScope> {
	const rows = userId
		? await sql`
    SELECT 1
    FROM public.mcp_client_conversations
    WHERE user_id = ${userId}
      AND client_id = ANY(${pgTextArray(clientIds)}::text[])
      AND conversation_id = ${activityId}
    LIMIT 1
  `
		: [];
	if (!userId || rows.length === 0) {
		throw new ToolUserError("MCP activity not found.", 404);
	}
	return { userId, activityId };
}
