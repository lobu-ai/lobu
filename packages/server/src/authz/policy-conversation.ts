import type { DbClient } from "../db/client";
import { classifyConversation, isAutomationConversationId } from "../gateway/services/conversations-store";
import type { ToolContext } from "../tools/registry";

/**
 * Only operation admission writes this: the `conversations` row a call was made
 * in, as its primary key, and the `call.conversation` policies read. Absent
 * when the call is not part of a Lobu-managed agent turn.
 */
export const POLICY_CONVERSATION_METADATA_KEY = "policy_conversation";

/** The `conversations` primary key of a call's conversation, plus the kind a new row is stored with. */
export interface PolicyConversationRef {
  agent_id: string;
  platform: string;
  conversation_id: string;
  kind: "owned" | "platform";
}

/** What a policy sees of the conversation a call was made in. */
export interface PolicyConversation {
  id: string;
  /** The connector operations admitted in it so far, as `connector::operation`, sorted. */
  operations: string[];
  /** More operations than the cap were admitted: treat every operation as seen. */
  truncated: boolean;
}

/** The reserved key set once a conversation is past the cap. No operation key starts with `$`. */
const CONVERSATION_POLICY_TRUNCATED_KEY = "$truncated";

/**
 * The conversation behind a call, decided at admission from the verified turn
 * context: the signed worker token's agent and its source conversation. It
 * covers Lobu-managed agent turns on every platform, including web. An MCP
 * client's host session id is never one, and an Automation run's conversation
 * never gets a `conversations` row, so both have none.
 */
export function resolvePolicyConversation(
  ctx: Pick<ToolContext, "agentId" | "sourceContext">,
): PolicyConversationRef | null {
  const platform = ctx.sourceContext?.platform;
  const conversationId = ctx.sourceContext?.conversationId;
  if (!ctx.agentId || !platform || !conversationId || isAutomationConversationId(conversationId)) return null;
  const { kind, storedPlatform } = classifyConversation(platform);
  return { agent_id: ctx.agentId, platform: storedPlatform, conversation_id: conversationId, kind };
}

/** The conversation stamped on a run at admission, or null. */
export function storedPolicyConversation(
  metadata: Record<string, unknown> | null | undefined,
): PolicyConversationRef | null {
  const value = metadata?.[POLICY_CONVERSATION_METADATA_KEY] as Partial<PolicyConversationRef> | undefined;
  if (!value || typeof value !== "object") return null;
  const { agent_id, platform, conversation_id, kind } = value;
  if (typeof agent_id !== "string" || typeof platform !== "string" || typeof conversation_id !== "string") return null;
  if (kind !== "owned" && kind !== "platform") return null;
  return { agent_id, platform, conversation_id, kind };
}

/** The operations recorded for a conversation, read as one snapshot. A missing row has none. */
export async function readPolicyConversation(
  sql: DbClient,
  organizationId: string,
  ref: PolicyConversationRef | null,
): Promise<PolicyConversation | null> {
  if (!ref) return null;
  const [row] = await sql<{ policy_operations: Record<string, unknown> | null }>`
    SELECT policy_operations FROM public.conversations
    WHERE organization_id = ${organizationId} AND agent_id = ${ref.agent_id}
      AND platform = ${ref.platform} AND conversation_id = ${ref.conversation_id}`;
  const recorded = row?.policy_operations ?? {};
  return {
    id: ref.conversation_id,
    operations: Object.keys(recorded).filter((key) => key !== CONVERSATION_POLICY_TRUNCATED_KEY).sort(),
    truncated: recorded[CONVERSATION_POLICY_TRUNCATED_KEY] === true,
  };
}

/** At most this many operation keys are kept per conversation; past it the conversation is truncated. */
const MAX_CONVERSATION_POLICY_OPERATIONS = 128;
/** How long a claim waits for its conversation's row before it retries (55P03). */
const CONVERSATION_LOCK_TIMEOUT = "250ms";

/**
 * Lock a claim's conversation row, creating it when missing the way a turn's
 * dispatch does. A claim takes it right after its run row and before it reads
 * the conversation or charges any counter (lock order: run, conversation,
 * counters), so concurrent claims in one conversation decide one at a time,
 * each on the operations the previous one recorded. A lock wait past its
 * timeout throws 55P03, which the claim's callers retry in a fresh transaction.
 */
export async function lockPolicyConversation(
  sql: DbClient,
  organizationId: string,
  ref: PolicyConversationRef,
): Promise<void> {
  const [{ previous }] = await sql<{ previous: string }>`
    SELECT current_setting('lock_timeout') AS previous, set_config('lock_timeout', ${CONVERSATION_LOCK_TIMEOUT}, true)`;
  await sql`
    INSERT INTO public.conversations (organization_id, agent_id, platform, conversation_id, kind, last_activity_at)
    VALUES (${organizationId}, ${ref.agent_id}, ${ref.platform}, ${ref.conversation_id}, ${ref.kind}, now())
    ON CONFLICT (organization_id, agent_id, platform, conversation_id) DO NOTHING`;
  await sql`
    SELECT 1 FROM public.conversations
    WHERE organization_id = ${organizationId} AND agent_id = ${ref.agent_id}
      AND platform = ${ref.platform} AND conversation_id = ${ref.conversation_id}
    FOR UPDATE`;
  await sql`SELECT set_config('lock_timeout', ${previous}, true)`;
}

/**
 * Record an admitted operation for its conversation, in the claim transaction
 * that admitted it, which already holds the conversation's row
 * ({@link lockPolicyConversation}). The key keeps the first admitting run's
 * id. Past the cap the conversation is marked truncated instead.
 */
export async function recordConversationOperation(
  sql: DbClient,
  organizationId: string,
  ref: PolicyConversationRef,
  operationKey: string,
  runId: number,
): Promise<void> {
  await sql`
    UPDATE public.conversations AS c SET
      policy_operations = CASE
        WHEN (SELECT count(*) FROM jsonb_object_keys(c.policy_operations) k) >= ${MAX_CONVERSATION_POLICY_OPERATIONS}
          THEN c.policy_operations || jsonb_build_object(${CONVERSATION_POLICY_TRUNCATED_KEY}::text, true)
        ELSE c.policy_operations || jsonb_build_object(${operationKey}::text, ${runId}::bigint) END,
      updated_at = now()
    WHERE c.organization_id = ${organizationId} AND c.agent_id = ${ref.agent_id}
      AND c.platform = ${ref.platform} AND c.conversation_id = ${ref.conversation_id}
      AND NOT jsonb_exists(c.policy_operations, ${operationKey}::text)
      AND NOT jsonb_exists(c.policy_operations, ${CONVERSATION_POLICY_TRUNCATED_KEY}::text)`;
}
