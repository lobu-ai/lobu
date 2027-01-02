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
import { EMBEDDED_CONNECTOR, EMBEDDED_CREDENTIAL, governanceOf, SCHEDULED_NOTIFICATION } from '../../authz/action-governance';
import {
  type ActingPrincipal,
  type EntityPolicyDecision,
  resolveActingPrincipal,
  resolveWritePolicyDecision,
} from '../../authz/entity-policy';
import { logPrivateRunChange } from '../../authz/private-reads';
import { feedDefinitionSelection } from '../../connectors/feed-definition-selection';
import { getDb } from '../../db/client';
import { getScheduledJob } from '../../scheduled/scheduled-jobs-service';
import {
  type ConnectorSecretKeys,
  connectorSecretKeysFromSchemas,
  feedSecretKeysFromSchema,
} from '../../utils/connection-config-redaction';
import { findBundledConnectorFile } from '../../utils/connector-catalog';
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

/**
 * Not changes to shared data: a saved note and a notification carry the limits
 * of what the run read, and a message or an operation goes to its connection.
 */
const KEEPS_OWN_LIMITS = new Set(['save_memory', 'notify', 'manage_conversations', 'manage_operations']);

const DECISION_RANK: Record<EntityPolicyDecision, number> = { allow: 0, require_approval: 1, deny: 2 };

interface ActionDecision {
  decision: EntityPolicyDecision;
  resourceClass: Governed['resourceClass'];
  action: string;
}

async function decideClass(
  organizationId: string,
  { resourceClass, actions }: Governed,
  actor: ActingPrincipal
): Promise<ActionDecision> {
  let strictest: ActionDecision = { decision: 'allow', resourceClass, action: actions[0]! };
  for (const action of actions) {
    const decision = await resolveWritePolicyDecision({
      organizationId,
      resourceClass,
      principalKind: actor.kind,
      principalId: actor.id,
      ownerAgentId: actor.ownerAgentId,
      ownerResolved: actor.ownerResolved,
      action,
    });
    strictest = stricter(strictest, { decision, resourceClass, action });
  }
  return strictest;
}

const stricter = (current: ActionDecision, next: ActionDecision): ActionDecision =>
  DECISION_RANK[next.decision] > DECISION_RANK[current.decision] ? next : current;

/** The strictest rule over everything the call would do, and whether it carries a credential when that matters. */
export async function decideAction(
  organizationId: string,
  call: { tool: string; action: string; args: Record<string, unknown>; governance: Governed },
  actor: ActingPrincipal
): Promise<ActionDecision & { secret: boolean }> {
  const { governance, args } = call;
  const { resourceClass } = governance;
  let strictest = await decideClass(organizationId, governance, actor);
  if (call.tool === 'manage_schedules' && await changesNotificationDelivery(organizationId, call.action, args)) {
    strictest = stricter(strictest, await decideClass(organizationId, SCHEDULED_NOTIFICATION, actor));
  }
  // A managed connect uses the lending workspace's connector and installs none.
  if (call.action !== 'connect_managed' && (await installsConnector(organizationId, governance, args))) {
    strictest = stricter(strictest, await decideClass(organizationId, EMBEDDED_CONNECTOR, actor));
  }
  const withCredential = resourceClass === 'connection' || resourceClass === 'connector'
    ? stricter(strictest, await decideClass(organizationId, EMBEDDED_CREDENTIAL, actor))
    : strictest;
  if (strictest.decision === 'deny' || withCredential.decision === 'allow') return { ...strictest, secret: false };
  const secret = await carriesSecret(organizationId, call.tool, call.action, resourceClass, args);
  return { ...(secret ? withCredential : strictest), secret };
}

/** Retiming or resuming a notification schedules sends too, including when a held change is replayed. */
async function changesNotificationDelivery(
  organizationId: string,
  action: string,
  args: Record<string, unknown>
): Promise<boolean> {
  if (action === 'create') {
    return (args.payload as { type?: unknown } | null | undefined)?.type === 'send_notification';
  }
  const resumes = action === 'pause' && args.paused === false;
  const retimes = action === 'update' &&
    ['run_at', 'cron', 'timezone', 'until_at'].some((field) => args[field] !== undefined);
  if ((!resumes && !retimes) || typeof args.id !== 'string') return false;
  // An existing schedule's immutable action type comes from its own workspace,
  // never from a payload the caller supplies alongside an update or resume.
  return (await getScheduledJob(organizationId, args.id))?.action_type === 'send_notification';
}

/** Creating a connection or a sign-in first installs its built-in connector when the workspace has none. */
async function installsConnector(
  organizationId: string,
  { resourceClass, actions }: Governed,
  args: Record<string, unknown>
): Promise<boolean> {
  if ((resourceClass !== 'connection' && resourceClass !== 'credential') || !actions.includes('create')) return false;
  const key = args.connector_key;
  if (typeof key !== 'string' || findBundledConnectorFile(key) === null) return false;
  const active = await getDb()`
    SELECT 1 FROM connector_definitions
    WHERE key = ${key} AND organization_id = ${organizationId} AND status = 'active' LIMIT 1`;
  return active.length === 0;
}

/** Log a change that went through, when the Automation run making it read a private account. */
export async function logGovernedChange(toolName: string, action: string, ctx: ToolContext): Promise<void> {
  const governance = governanceOf(toolName, action);
  if (governance === undefined || governance === 'not_a_change' || KEEPS_OWN_LIMITS.has(toolName)) return;
  await logPrivateRunChange(ctx, { tool: toolName, action });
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
    // A chat sender retains the user's access in another workspace, but its
    // absent home-agent binding must not turn this delegated call into a person.
    userId: ctx.chatSenderReach ? null : ctx.userId,
    agentId: ctx.agentId,
    appId: ctx.appPrincipalId,
    sessionAutomationId: ctx.actingAutomationId ?? null,
  });
  if (actor.kind === 'user') return null;
  const input = args as Record<string, unknown>;
  const { decision, resourceClass, action: policyAction, secret } = await decideAction(
    ctx.organizationId,
    { tool: toolName, action, args: input, governance },
    actor
  );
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
 * A value already masked is none: writing it back keeps what is stored.
 */
async function carriesSecret(
  organizationId: string,
  toolName: string,
  action: string,
  resourceClass: Governed['resourceClass'],
  args: Record<string, unknown>
): Promise<boolean> {
  if (writeOnlyArgs(toolName, action).some((key) => args[key] != null)) return true;
  if (JSON.stringify(deepRedactSecrets(args)) !== JSON.stringify(args)) return true;
  if (!['connection', 'connector', 'credential'].includes(resourceClass)) return false;
  const configs = Object.entries(args)
    .filter(([key, value]) => key.endsWith('config') && value !== null && typeof value === 'object')
    .map(([, value]) => value as Record<string, unknown>)
    .filter((config) => Object.keys(config).length > 0);
  if (configs.length === 0) return false;
  const declared = await declaredSecretKeys(organizationId, args);
  return declared === null || configs.some((config) => [...declared].some((key) => config[key] != null && config[key] !== REDACTED_SENTINEL));
}

/**
 * The secret fields of the connector version the change is checked against: the
 * one a feed is pinned to or its device runs, otherwise the active one. Every
 * feed's fields count, because a connection's config can carry them too.
 */
async function declaredSecretKeys(
  organizationId: string,
  args: Record<string, unknown>
): Promise<ConnectorSecretKeys | null> {
  type Contract = { options_schema: unknown; auth_schema: unknown; feeds_schema: Record<string, unknown> | null };
  const sql = getDb();
  const [contract] = typeof args.feed_id === 'number'
    ? await sql<Contract>`
        SELECT d.options_schema, d.auth_schema, d.feeds_schema
        FROM feeds f JOIN connections c ON c.id = f.connection_id
        JOIN LATERAL (${feedDefinitionSelection(sql)}) d ON true
        WHERE f.id = ${args.feed_id} AND f.organization_id = ${organizationId}`
    : await sql<Contract>`
        SELECT options_schema, auth_schema, feeds_schema FROM connector_definitions
        WHERE organization_id = ${organizationId} AND status = 'active' AND key = ${
          typeof args.connection_id === 'number'
            ? sql`(SELECT connector_key FROM connections WHERE id = ${args.connection_id} AND organization_id = ${organizationId})`
            : typeof args.connector_key === 'string' ? args.connector_key : null
        }
        ORDER BY updated_at DESC LIMIT 1`;
  if (!contract) return null;
  return new Set([
    ...connectorSecretKeysFromSchemas({ optionsSchema: contract.options_schema, authSchema: contract.auth_schema }),
    ...Object.keys(contract.feeds_schema ?? {}).flatMap((key) => [...feedSecretKeysFromSchema(contract.feeds_schema, key)]),
  ]);
}
