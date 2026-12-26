import { createHash } from "node:crypto";
import type { WorkerTokenData } from "@lobu/core";

export interface DeploymentIdentity {
  conversationId: string;
  channelId?: string;
  platform?: string;
  userId?: string;
  agentId: string;
  organizationId: string;
}

/**
 * Build a canonical conversation identity key for runtime routing.
 * Preferred format: organizationId:agentId:platform:channelId:conversationId
 */
export function buildCanonicalConversationKey(
  identity: DeploymentIdentity
): string {
  const { organizationId, agentId, conversationId, channelId, platform } =
    identity;
  const scope = `${organizationId}:${agentId}`;
  if (platform && channelId) {
    return `${scope}:${platform}:${channelId}:${conversationId}`;
  }
  if (channelId) {
    return `${scope}:${channelId}:${conversationId}`;
  }
  return `${scope}:${conversationId}`;
}

/**
 * Generate a consistent worker runtime ID from canonical conversation identity.
 * Runtime IDs stay lowercase alphanumeric with hyphens for filesystem and
 * process-manager compatibility.
 */
export function generateDeploymentName(identity: DeploymentIdentity): string {
  const canonicalKey = buildCanonicalConversationKey(identity);
  const rawHint = (identity.platform || identity.userId || "").replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  const hint = (rawHint.slice(0, 8) || "ctx").toLowerCase();
  const hash = createHash("sha256")
    .update(canonicalKey)
    .digest("hex")
    .slice(0, 12);
  return `lobu-worker-${hint}-${hash}`;
}

/**
 * The deployment name a turn-liveness marker is addressable under, derived from
 * a VERIFIED worker token's own routing claims.
 *
 * A worker token carries a `deploymentName` claim, and reading it is the
 * obvious thing to do — but for an agent turn that claim is the credential's
 * per-turn scope (`agent-turn:<messageId>`, minted by `mintTurnToken`), not the
 * conversation deployment `MessageConsumer` armed the marker under. The two are
 * different namespaces, so a lookup keyed on the claim matches no marker at
 * all: it fails silently, and the caller sees "this turn has no marker" rather
 * than an error.
 *
 * So the marker's deployment identity is DERIVED here, through the same
 * `generateDeploymentName` the arming site calls, from claims the token signs.
 * A token-holding caller must go through this rather than read the claim —
 * that is what keeps the two sides from drifting again.
 *
 * Returns undefined when the token carries no turn identity (no agent, org or
 * conversation): there is no marker to address, and a name guessed from a
 * partial identity would address a different conversation's.
 */
export function turnMarkerDeploymentFromClaims(
  claims: Pick<
    WorkerTokenData,
    | "userId"
    | "conversationId"
    | "channelId"
    | "platform"
    | "agentId"
    | "organizationId"
  >
): string | undefined {
  if (!claims.agentId || !claims.organizationId || !claims.conversationId)
    return undefined;
  return generateDeploymentName({
    organizationId: claims.organizationId,
    agentId: claims.agentId,
    userId: claims.userId,
    platform: claims.platform,
    channelId: claims.channelId,
    conversationId: claims.conversationId,
  });
}

/**
 * The scope an agent turn's credential is minted under (`mintTurnToken`):
 * per input message, never the conversation deployment.
 */
export function agentTurnTokenScope(messageId: string): string {
  return `agent-turn:${messageId}`;
}

/**
 * The `agent_turn` run a VERIFIED worker token is the credential of, or
 * undefined for any other token. Only a token minted under its own message's
 * {@link agentTurnTokenScope} names a turn; `runId` on any other token means
 * something else (an Automation execution, a connector run).
 */
export function agentTurnRunIdFromClaims(
  claims: Pick<WorkerTokenData, "deploymentName" | "messageId" | "runId">
): number | undefined {
  if (!claims.messageId || typeof claims.runId !== "number") return undefined;
  return claims.deploymentName === agentTurnTokenScope(claims.messageId)
    ? claims.runId
    : undefined;
}
