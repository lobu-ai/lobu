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
/** A conversation row is the last lock a claim takes; it waits this long before the claim retries (55P03). */
const CONVERSATION_LOCK_TIMEOUT = "250ms";

/**
 * Record an admitted operation for its conversation, in the claim transaction
 * of the run that admitted it, after the run row and the usage-limit counters
 * (lock order: run, counters, conversation). The key keeps the first admitting
 * run's id. Past the cap the conversation is marked truncated instead. The
 * conversation's row is created when missing, the way a turn's dispatch
 * creates it. A lock wait past its timeout throws 55P03, which the claim's
 * callers retry in a fresh transaction.
 */
export async function recordConversationOperation(
  sql: DbClient,
  organizationId: string,
  ref: PolicyConversationRef,
  operationKey: string,
  runId: number,
): Promise<void> {
  const [{ previous }] = await sql<{ previous: string }>`
    SELECT current_setting('lock_timeout') AS previous, set_config('lock_timeout', ${CONVERSATION_LOCK_TIMEOUT}, true)`;
  // ON CONFLICT locks the row before its WHERE, so a conversation that already
  // has the key (or is truncated) is locked in order but not rewritten.
  await sql`
    INSERT INTO public.conversations AS c
      (organization_id, agent_id, platform, conversation_id, kind, last_activity_at, policy_operations)
    VALUES (${organizationId}, ${ref.agent_id}, ${ref.platform}, ${ref.conversation_id}, ${ref.kind}, now(),
      jsonb_build_object(${operationKey}::text, ${runId}::bigint))
    ON CONFLICT (organization_id, agent_id, platform, conversation_id) DO UPDATE SET
      policy_operations = CASE
        WHEN (SELECT count(*) FROM jsonb_object_keys(c.policy_operations) k) >= ${MAX_CONVERSATION_POLICY_OPERATIONS}
          THEN c.policy_operations || jsonb_build_object(${CONVERSATION_POLICY_TRUNCATED_KEY}::text, true)
        ELSE c.policy_operations || EXCLUDED.policy_operations END,
      updated_at = now()
    WHERE NOT jsonb_exists(c.policy_operations, ${operationKey}::text)
      AND NOT jsonb_exists(c.policy_operations, ${CONVERSATION_POLICY_TRUNCATED_KEY}::text)`;
  await sql`SELECT set_config('lock_timeout', ${previous}, true)`;
}
