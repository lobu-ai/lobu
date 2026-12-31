/**
 * Who may read a direct message with an agent.
 *
 * An admin reads the DMs of outside contacts: whoever runs a support bot has to
 * see what customers wrote to it. A DM from inside the organization, sent by a
 * linked member or by someone the platform vouches for as same-tenant, belongs
 * to that person, so no role opens it.
 */

import { getDb, pgTextArray } from "../../db/client.js";
import { chatSenderMembers } from "../../lobu/stores/chat-identity.js";
import { chatUserIdentityFor } from "../../lobu/stores/chat-identity-sources.js";
import { chatTurnEvidenceFrom } from "../orchestration/chat-turn-actor.js";
import { interactionTeamId } from "../orchestration/worker-token-claims.js";
import type { ConversationListRow } from "./conversations-store.js";

/** The parts of a stored agent turn that say who sent it. */
interface StoredReply {
	user_id?: string;
	team_id?: string;
	platform_metadata?: Record<string, unknown>;
}

/**
 * The ids of the direct messages in `conversations` that `userId` may read.
 * Every other direct message keeps the caller's channel fence.
 */
export async function readableDirectConversations(args: {
	organizationId: string;
	agentId: string;
	userId: string;
	isAdmin: boolean;
	conversations: readonly ConversationListRow[];
}): Promise<Set<string>> {
	const { organizationId, agentId, userId, isAdmin } = args;
	const direct = args.conversations.filter(
		(row) => row.kind === "platform" && row.isDirect === true,
	);
	const readable = new Set<string>();
	if (direct.length === 0) return readable;

	// The conversation row keeps the sender but not their native team or the
	// platform's same-tenant verdict. Both are on the conversation's latest turn.
	const turns = await getDb()<{ conversation_id: string; reply: StoredReply | null }>`
    SELECT wanted.conversation_id, latest.reply
    FROM unnest(${pgTextArray(direct.map((row) => row.conversationId))}::text[]) AS wanted(conversation_id)
    CROSS JOIN LATERAL (
      SELECT r.action_input->'reply' AS reply
      FROM public.agent_transcript_snapshot s
      JOIN public.runs r ON r.id = s.run_id AND r.organization_id = s.organization_id
      WHERE s.organization_id = ${organizationId}
        AND s.agent_id = ${agentId}
        AND s.conversation_id = wanted.conversation_id
      ORDER BY s.run_id DESC
      LIMIT 1
    ) latest
  `;
	const replies = new Map(turns.map((turn) => [turn.conversation_id, turn.reply]));

	const senders = direct.map((row) => {
		const reply = replies.get(row.conversationId);
		return {
			platform: row.platform,
			teamId: interactionTeamId(reply?.platform_metadata, reply?.team_id),
			platformUserId: row.userId ?? reply?.user_id ?? "",
			vouched: chatTurnEvidenceFrom(reply?.platform_metadata).senderVouched,
		};
	});
	const members = await chatSenderMembers(senders, organizationId);

	direct.forEach((row, index) => {
		const sender = senders[index];
		const candidates = members[index];
		const identity = chatUserIdentityFor(sender.platform);
		// A platform whose senders can be members, with an id that cannot be
		// looked up, leaves the question open. Treat that as inside.
		const unknown = identity !== null && !identity.buildUserKey(sender.teamId, sender.platformUserId);
		const inside = candidates.length > 0 || sender.vouched || unknown;
		if (inside ? candidates.length === 1 && candidates[0] === userId : isAdmin) {
			readable.add(row.conversationId);
		}
	});
	return readable;
}
