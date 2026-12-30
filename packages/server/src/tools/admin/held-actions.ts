/**
 * A tool action the workspace policy held for a person: how it is stored and
 * shown, who sees its arguments, and how it runs once approved, as the
 * principal that asked.
 */
import { deepRedactSecrets, getToolResultFailure } from '@lobu/core';
import { SCOPE_CHECK_NOT_APPLICABLE } from '../../auth/tool-access';
import { governanceOf } from '../../authz/action-governance';
import { type ActingPrincipal, automationIdFromPrincipalId, resolveStoredActingPrincipal } from '../../authz/entity-policy';
import { type DbClient, getDb, pgBigintArray } from '../../db/client';
import type { Env } from '../../index';
import { ApprovalKind, approvalContext, highApprovalImpact, normalApprovalImpact } from '../../utils/approval-context';
import { ToolUserError } from '../../utils/errors';
import { isAdminOrOwnerRole } from '../access-control';
import type { ToolContext, ToolSourceContext } from '../registry';
import { enforceActionAccess } from './action-router';
import { type ActionHold, approvedActionRunner, HELD_ACTION_KEY, registerActionHolder } from './action-tool-registry';
import { ACTION_NOUNS, decideAction, type PendingActionApproval } from './govern-action';
import { holdInternalApproval, resolveApprovalDelivery } from './hold-internal-approval';

/** A held call (`runs.action_input`), checked again when a person approves it. */
interface HeldAction {
  tool: string;
  action: string;
  args: Record<string, unknown>;
  label: string;
  requester: {
    kind: ActingPrincipal['kind'];
    id: string | null;
    user_id: string | null;
    /** The verified conversation and private-notes reader of the call, so the approved one keeps both. */
    source_context?: ToolSourceContext | null;
    personal_memory_principal?: string | null;
  };
}

export function isHeldAction(value: unknown): value is HeldAction {
  if (!value || typeof value !== 'object') return false;
  const held = value as Partial<HeldAction>;
  return (
    typeof held.tool === 'string' &&
    typeof held.action === 'string' &&
    typeof held.label === 'string' &&
    !!held.args && typeof held.args === 'object' &&
    !!held.requester && typeof held.requester.kind === 'string' &&
    typeof governanceOf(held.tool, held.action) === 'object'
  );
}

/** Arguments that name the thing a call acts on, best first. */
const NAMING_ARGS = ['slug', 'key', 'connector_key', 'name', 'id', 'schedule_id', 'classifier_id', 'content_id'];

/**
 * The thing a call names, as every member may read it on the card: a private
 * connection keeps its number, and a sign-in or a connection still to be
 * created, which may turn out private, goes by its connector.
 */
async function describeTarget(organizationId: string, tool: string, args: Record<string, unknown>): Promise<string> {
  const connectionId = args.connection_id;
  const feedId = args.feed_id;
  if (typeof connectionId === 'number' || typeof feedId === 'number') {
    const [row] = await getDb()<{ name: string | null; feed: string | null }>`
      SELECT c.display_name AS name, COALESCE(f.display_name, f.feed_key) AS feed
      FROM connections c LEFT JOIN feeds f ON f.connection_id = c.id AND f.id = ${(feedId as number) ?? null}
      WHERE c.organization_id = ${organizationId} AND c.visibility <> 'private'
        AND ${typeof feedId === 'number' ? getDb()`f.id IS NOT NULL` : getDb()`c.id = ${connectionId as number}`}
    `;
    const name = typeof feedId === 'number' ? row?.feed : row?.name;
    return name ? `"${name}"` : `#${feedId ?? connectionId}`;
  }
  for (const key of NAMING_ARGS) {
    if (key === 'slug' && (tool === 'manage_auth_profiles' || tool === 'manage_connections')) continue;
    const value = args[key];
    if (typeof value === 'string' && value) return `"${value.slice(0, 80)}"`;
    if (typeof value === 'number') return `#${value}`;
  }
  return '';
}

/** What a workspace reader sees of a held call; `revealHeldActions` adds the arguments for a reviewer. */
function publicCopy(held: HeldAction): Record<string, unknown> {
  return {
    tool: held.tool,
    action: held.action,
    label: held.label,
    fields: Object.keys(held.args).filter((key) => key !== 'action'),
  };
}

async function hold(
  { tool, action, policyAction, args, actor }: ActionHold,
  ctx: ToolContext
): Promise<PendingActionApproval> {
  const noun = ACTION_NOUNS[tool] ?? tool;
  const target = await describeTarget(ctx.organizationId, tool, args);
  const title = noun.charAt(0).toUpperCase() + noun.slice(1);
  const named = new Set(['action', 'connection_id', 'feed_id', ...NAMING_ARGS]);
  const fields = policyAction === 'delete' ? [] : Object.keys(args).filter((key) => !named.has(key));
  const label = `${title}: ${action.replaceAll('_', ' ')}${target && ` ${target}`}${fields.length ? ` (${fields.join(', ')})` : ''}`;
  const proposal: HeldAction = {
    tool,
    action,
    args,
    label,
    requester: {
      kind: actor.kind,
      id: actor.id,
      user_id: ctx.userId,
      source_context: ctx.sourceContext,
      personal_memory_principal: ctx.personalMemoryPrincipal ?? null,
    },
  };
  const delivery = await resolveApprovalDelivery(ctx);
  const { runId, eventId } = await getDb().begin((tx) =>
    holdInternalApproval(tx, ctx, {
      actionKey: HELD_ACTION_KEY,
      proposal,
      proposer: actor,
      label,
      content: `Requested: ${label}`,
      input: publicCopy(proposal),
      context: approvalContext(
        ApprovalKind.Approval,
        policyAction === 'delete' ? highApprovalImpact(`This removes the ${noun}.`) : normalApprovalImpact()
      ),
      metadata: { action, proposal: publicCopy(proposal) },
      delivery,
    })
  );
  return {
    status: 'pending_approval',
    action,
    run_id: runId,
    event_id: eventId,
    message: `${label} is queued for approval. Call get_approval with run_id ${runId} to show the confirmation card.`,
  };
}

registerActionHolder(hold);

/** The context the approved call runs with: the requester's identity and current role, never the approver's. */
async function requesterContext(held: HeldAction, ctx: ToolContext): Promise<ToolContext> {
  const { kind, id, user_id: userId } = held.requester;
  const [member] = userId
    ? await getDb()<{ role: string }>`
        SELECT role FROM "member" WHERE "organizationId" = ${ctx.organizationId} AND "userId" = ${userId} LIMIT 1`
    : [];
  return {
    organizationId: ctx.organizationId,
    userId,
    memberRole: member?.role ?? null,
    agentId: kind === 'agent' ? id : null,
    actingAutomationId: kind === 'automation' ? automationIdFromPrincipalId(id) : null,
    appPrincipalId: kind === 'app' ? id : null,
    isAuthenticated: true,
    // Only an Automation runs as an in-process call. An app acts through its
    // user's token, never as that person in the web app.
    tokenType: kind === 'automation' ? 'session' : 'pat',
    tokenDerivedSession: kind === 'app',
    scopes: [...SCOPE_CHECK_NOT_APPLICABLE],
    sourceContext: held.requester.source_context ?? null,
    personalMemoryPrincipal: held.requester.personal_memory_principal ?? null,
    scopedToOrg: true,
    allowCrossOrg: false,
    grantedOrganizationIds: null,
    directSearchFederation: false,
    requestUrl: ctx.requestUrl,
    baseUrl: ctx.baseUrl,
    approvalRunId: ctx.approvalRunId ?? null,
    approvalRequesterId: userId,
    approvalApproverId: ctx.approvalApproverId ?? null,
  };
}

/** Run a held call once a person approved it, unless the policy now blocks it or its requester lost access. */
export async function applyHeldAction(held: HeldAction, ctx: ToolContext, env: Env): Promise<Record<string, unknown>> {
  const governance = governanceOf(held.tool, held.action);
  const runner = approvedActionRunner(held.tool);
  if (typeof governance !== 'object' || !runner) {
    throw new ToolUserError(`${held.tool}.${held.action} can no longer be approved.`, 409);
  }
  const actor = await resolveStoredActingPrincipal(getDb(), ctx.organizationId, held.requester.kind, held.requester.id);
  if ((await decideAction(ctx.organizationId, { ...held, governance }, actor)).decision === 'deny') {
    throw new ToolUserError(`Policy now denies this change; the approved request was not applied.`, 403);
  }
  const requester = await requesterContext(held, ctx);
  if (held.requester.user_id && requester.memberRole === null) {
    throw new ToolUserError('The member who requested this has left the workspace; it was not applied.', 403);
  }
  await enforceActionAccess(held.tool, held.action, requester);
  const result = await runner.run(held.args as never, env, requester);
  const failure = getToolResultFailure(held.action, result);
  if (failure) throw new ToolUserError(failure.message, 422);
  // Admins read this output too (`heldActionResultFor`); a sign-in or setup link is for the requester alone.
  return JSON.parse(
    JSON.stringify(deepRedactSecrets(result ?? {}), (key, value) => (/_url$/.test(key) && key !== 'view_url' ? undefined : value))
  );
}

export function describeHeldAction(proposal: unknown): string {
  return isHeldAction(proposal) ? proposal.label : HELD_ACTION_KEY;
}

/** Admins, who decide a held call, and the member or Automation that asked see its arguments and its result. */
type HeldActionReader = Pick<ToolContext, 'userId' | 'memberRole' | 'actingAutomationId'>;

function mayReadHeldAction(ctx: HeldActionReader, held: HeldAction): boolean {
  const { kind, id, user_id: userId } = held.requester;
  return (
    isAdminOrOwnerRole(ctx.memberRole) ||
    (ctx.userId !== null && ctx.userId === userId) ||
    (kind === 'automation' && ctx.actingAutomationId != null && ctx.actingAutomationId === automationIdFromPrincipalId(id))
  );
}

/** A run's stored input as this reader may see it. */
export function heldActionFor(ctx: ToolContext, input: unknown): Record<string, unknown> | null {
  if (!isHeldAction(input)) return null;
  return mayReadHeldAction(ctx, input) ? { ...publicCopy(input), args: input.args } : publicCopy(input);
}

/** A run's stored output or error, for the readers of its arguments: either can quote a private connection. */
export function heldActionResultFor<T>(ctx: HeldActionReader, input: unknown, result: T): T | null {
  return isHeldAction(input) && mayReadHeldAction(ctx, input) ? result : null;
}

/** Put the held arguments and the result or error, which the card itself never stores, on approval events for a reader allowed to see them. */
export async function revealHeldActions(
  sql: DbClient,
  ctx: ToolContext,
  items: Array<{
    metadata: Record<string, unknown> | null;
    interaction_status?: string | null;
    interaction_input?: Record<string, unknown> | null;
    interaction_output?: Record<string, unknown> | null;
    interaction_error?: string | null;
    run_id?: number | string | null;
  }>
): Promise<void> {
  const held = items.filter((item) => item.metadata?.action_key === HELD_ACTION_KEY && item.run_id != null);
  if (held.length === 0) return;
  const rows = await sql<{
    id: string;
    action_input: unknown;
    action_output: Record<string, unknown> | null;
    error_message: string | null;
  }>`
    SELECT id::text AS id, action_input, action_output, error_message FROM runs
    WHERE organization_id = ${ctx.organizationId} AND action_key = ${HELD_ACTION_KEY}
      AND id = ANY(${pgBigintArray(held.map((item) => Number(item.run_id)))}::bigint[])
  `;
  const runs = new Map(rows.map((row) => [row.id, row]));
  for (const item of held) {
    const run = runs.get(String(item.run_id));
    const proposal = heldActionFor(ctx, run?.action_input);
    if (!run || !proposal) continue;
    item.interaction_input = proposal;
    item.metadata = { ...item.metadata, proposal };
    if (item.interaction_status === 'completed') {
      item.interaction_output = heldActionResultFor(ctx, run.action_input, run.action_output);
    } else if (item.interaction_status === 'failed') {
      item.interaction_error = heldActionResultFor(ctx, run.action_input, run.error_message);
    }
  }
}
