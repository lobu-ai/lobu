/**
 * Who sees an event posted into a chat conversation.
 *
 * A post is read by everyone in the conversation, so the event must be readable
 * by that audience, not merely exist in the workspace: the linked member in
 * their own direct message, and otherwise only what the organization shares,
 * plus what already belongs to that very channel.
 */
import { aclConnectionIdSql } from "../authz/acl-observability";
import { resolveChannelEntityId } from "../authz/channel-entity";
import { entityReadRestrictions, eventReadPolicySql } from "../authz/entity-read-policy";
import { eventReadSql } from "../authz/event-read-scope";
import { authzScopeFromToolContext } from "../authz/scope";
import type { DbClient } from "../db/client";
import { isAdminOrOwnerRole } from "../tools/access-control";

/** From the turn's signed claims; stored on the receipt so later edits recheck it. */
export interface ConversationAudience {
	/** The member whose own direct message this is; null for any other conversation. */
	userId: string | null;
	/** The posting agent and Automation, whose record read blocks apply. */
	agentId: string | null;
	automationId: number | null;
	teamId: string | null;
}

interface ConversationTarget {
	organizationId: string;
	connectionId: string;
	platform?: string;
	channelId?: string;
	audience: ConversationAudience;
}

/** Whether the conversation's audience may read this exact event version. */
export async function conversationMayReadEvent(
	sql: DbClient,
	target: ConversationTarget,
	eventId: number,
): Promise<boolean> {
	const { organizationId, audience } = target;
	let memberRole = "member";
	if (audience.userId) {
		const [member] = await sql<{ role: string }>`
			SELECT role FROM "member"
			WHERE "organizationId" = ${organizationId} AND "userId" = ${audience.userId}
		`;
		if (!member) return false;
		memberRole = member.role;
	}
	const actor = {
		organizationId,
		userId: audience.userId,
		agentId: audience.agentId,
		actingAutomationId: audience.automationId,
	};
	const channelEntityId = await resolveChannelEntityId(
		organizationId,
		target.platform,
		audience.teamId,
		target.channelId,
		sql,
	);
	const params: unknown[] = [eventId, organizationId, channelEntityId, target.connectionId];
	// Record blocks are the agent's and see every link. Below that, the channel
	// is its own audience: its resource, and its own connection's rows stamped
	// with that resource, need no member behind the turn.
	const blocks = eventReadPolicySql(await entityReadRestrictions(sql, actor), "e", params);
	const visible = eventReadSql({
		scope: authzScopeFromToolContext({ ...actor, personalMemoryPrincipal: audience.userId }),
		restrictions: [],
		excludeWorkspaceAudit: !isAdminOrOwnerRole(memberRole),
		excludeOperationalTrail: false,
	}, "posted", params);
	const rows = await sql.unsafe(`
		SELECT 1
		FROM events e
		CROSS JOIN LATERAL (
			SELECT e.id, e.organization_id, e.metadata, e.semantic_type, e.created_by, e.interaction_type,
				array_remove(e.entity_ids, $3::bigint) AS entity_ids,
				CASE WHEN $3::bigint = ANY(e.entity_ids) AND EXISTS (
					SELECT 1 FROM connections c
					WHERE c.id = e.connection_id AND c.organization_id = e.organization_id
						AND c.deleted_at IS NULL AND ${aclConnectionIdSql("c")} = $4::text
				) THEN NULL ELSE e.connection_id END AS connection_id
		) posted
		WHERE e.id = $1::bigint AND e.organization_id = $2::text
			AND ${blocks}
			${visible}
	`, params);
	return rows.length > 0;
}
