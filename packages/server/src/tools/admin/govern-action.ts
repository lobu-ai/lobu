/**
 * The workspace policy on a tool action, enforced before its handler runs: the
 * call goes through, is refused, or is held for a person (`held-actions.ts`).
 * Which policy an action answers to is in `authz/action-governance.ts`.
 *
 * Every action tool imports this, so it stays clear of the notification stack,
 * which itself imports tools.
 */
import { deepRedactSecrets, REDACTED_SENTINEL } from '@lobu/core';
import { type Static, Type } from '@sinclair/typebox';
import { getRequiredAccessLevel } from '../../auth/tool-access';
import { EMBEDDED_CREDENTIAL, governanceOf } from '../../authz/action-governance';
import {
  type ActingPrincipal,
  type EntityPolicyDecision,
  resolveActingPrincipal,
  resolveWritePolicyDecision,
} from '../../authz/entity-policy';
import { getDb } from '../../db/client';
import {
  type ConnectorSecretKeys,
  feedSecretKeyLookup,
  loadConnectorSecretKeys,
  loadFeedSecretKeys,
} from '../../utils/connection-config-redaction';
import { ToolUserError } from '../../utils/errors';
import type { ToolContext } from '../registry';
import { holdAction, writeOnlyArgs } from './action-tool-registry';

/** What a held call answers: nothing has changed yet, and `run_id` is the pending approval. */
export const PendingActionApprovalSchema = Type.Object({
  status: Type.Literal('pending_approval'),
  action: Type.String(),
  run_id: Type.Integer(),
  event_id: Type.Integer(),
  message: Type.String(),
});
export type PendingActionApproval = Static<typeof PendingActionApprovalSchema>;

type Governed = Exclude<NonNullable<ReturnType<typeof governanceOf>>, string>;

export const ACTION_NOUNS: Record<string, string> = {
  manage_connections: 'connection',
  manage_feeds: 'feed',
  manage_auth_profiles: 'sign-in',
  manage_inference_providers: 'model provider',
  manage_schedules: 'schedule',
  manage_views: 'view',
  manage_classifiers: 'classifier',
  manage_entity: 'record link',
  manage_conversations: 'message',
  notify: 'notification',
  save_memory: 'saved note',
  delete_knowledge: 'saved note',
};

const DECISION_RANK: Record<EntityPolicyDecision, number> = { allow: 0, require_approval: 1, deny: 2 };

export async function decideAction(
  organizationId: string,
  governance: Governed,
  actor: ActingPrincipal
): Promise<{ decision: EntityPolicyDecision; action: string }> {
  let strictest: { decision: EntityPolicyDecision; action: string } = { decision: 'allow', action: governance.actions[0]! };
  for (const action of governance.actions) {
    const decision = await resolveWritePolicyDecision({
      organizationId,
      resourceClass: governance.resourceClass,
      principalKind: actor.kind,
      principalId: actor.id,
      ownerAgentId: actor.ownerAgentId,
      ownerResolved: actor.ownerResolved,
      action,
    });
    if (DECISION_RANK[decision] > DECISION_RANK[strictest.decision]) strictest = { decision, action };
  }
  return strictest;
}

/** Null when the call may run now; the pending approval when a person must decide first. Throws when refused. */
export async function governAction(
  toolName: string,
  action: string,
  args: object,
  ctx: ToolContext
): Promise<PendingActionApproval | null> {
  const governance = governanceOf(toolName, action);
  if (governance === undefined) {
    if (getRequiredAccessLevel(toolName, { action }, false) === 'read') return null;
    throw new Error(`${toolName}.${action} changes the workspace but has no entry in ACTION_GOVERNANCE.`);
  }
  if (typeof governance === 'string') return null;

  const actor = await resolveActingPrincipal(getDb(), {
    organizationId: ctx.organizationId,
    userId: ctx.userId,
    agentId: ctx.agentId,
    appId: ctx.appPrincipalId,
    sessionAutomationId: ctx.actingAutomationId ?? null,
  });
  if (actor.kind === 'user') return null;
  let { resourceClass } = governance;
  let { decision, action: policyAction } = await decideAction(ctx.organizationId, governance, actor);
  const embedded = resourceClass === 'connection' || resourceClass === 'connector'
    ? await decideAction(ctx.organizationId, EMBEDDED_CREDENTIAL, actor)
    : null;
  if (decision === 'allow' && (embedded === null || embedded.decision === 'allow')) return null;
  const input = args as Record<string, unknown>;
  const secret = decision !== 'deny' && (await carriesSecret(ctx.organizationId, toolName, action, resourceClass, input));
  if (secret && embedded && DECISION_RANK[embedded.decision] > DECISION_RANK[decision]) {
    ({ decision, action: policyAction } = embedded);
    ({ resourceClass } = EMBEDDED_CREDENTIAL);
  }
  if (decision === 'allow') return null;
  const noun = ACTION_NOUNS[toolName] ?? toolName;
  if (decision === 'deny') {
    throw new ToolUserError(
      `Policy denies this ${noun} change (${resourceClass}: ${policyAction}) for this principal.`,
      403
    );
  }
  if (secret) {
    throw new ToolUserError(
      `Policy asks a person to approve this ${noun} change, but the request carries a credential, and a pending request never stores one. Ask an owner or admin to do it in the web app.`,
      403
    );
  }
  return holdAction({ tool: toolName, action, policyAction, args: input, actor }, ctx);
}

/**
 * Whether the arguments hold a credential: declared by the tool's contract,
 * recognizable by name, or declared by the connector being configured. A
 * connector whose declaration cannot be read counts as one, because its secret
 * fields are unknown; other areas' `config` arguments configure no connector.
 */
async function carriesSecret(
  organizationId: string,
  toolName: string,
  action: string,
  resourceClass: Governed['resourceClass'],
  args: Record<string, unknown>
): Promise<boolean> {
  if (writeOnlyArgs(toolName, action).some((key) => args[key] != null)) return true;
  if (JSON.stringify(deepRedactSecrets(args)).includes(REDACTED_SENTINEL)) return true;
  if (!['connection', 'connector', 'credential'].includes(resourceClass)) return false;
  const configs = Object.entries(args)
    .filter(([key, value]) => key.endsWith('config') && value !== null && typeof value === 'object')
    .map(([, value]) => value as Record<string, unknown>)
    .filter((config) => Object.keys(config).length > 0);
  if (configs.length === 0) return false;
  const declared = await declaredSecretKeys(organizationId, args);
  return declared === null || configs.some((config) => [...declared].some((key) => config[key] != null));
}

async function declaredSecretKeys(
  organizationId: string,
  args: Record<string, unknown>
): Promise<ConnectorSecretKeys | null> {
  let connectorKey = typeof args.connector_key === 'string' ? args.connector_key : null;
  let feedKey = typeof args.feed_key === 'string' ? args.feed_key : null;
  if (connectorKey === null) {
    const sql = getDb();
    const [row] = typeof args.feed_id === 'number'
      ? await sql<{ connector_key: string; feed_key: string | null }>`
          SELECT c.connector_key, f.feed_key FROM feeds f JOIN connections c ON c.id = f.connection_id
          WHERE f.id = ${args.feed_id} AND f.organization_id = ${organizationId}`
      : typeof args.connection_id === 'number'
        ? await sql<{ connector_key: string; feed_key: string | null }>`
            SELECT connector_key, NULL::text AS feed_key FROM connections
            WHERE id = ${args.connection_id} AND organization_id = ${organizationId}`
        : [];
    connectorKey = row?.connector_key ?? null;
    feedKey = feedKey ?? row?.feed_key ?? null;
  }
  if (connectorKey === null) return null;
  const connector = (await loadConnectorSecretKeys(organizationId, [connectorKey])).get(connectorKey);
  if (!connector) return null;
  if (feedKey === null) return connector;
  const feedRow = { connector_key: connectorKey, feed_key: feedKey };
  const feed = (await loadFeedSecretKeys(organizationId, [feedRow])).get(feedSecretKeyLookup(feedRow));
  return new Set([...connector, ...(feed ?? [])]);
}
