/**
 * The one writer of a configuration change held for human approval.
 *
 * A held change is a pending `runs` row (run_type='internal'), the
 * `run_<id>_pending` card a reviewer decides on, the inbox rows and the
 * delivery task. They commit in the caller's transaction, so a failure leaves
 * no proposal at all, never one that is durably pending with nobody told.
 *
 * Connector operations and entity changes hold their runs through their own
 * creators (`createConnectorOperationRun`, `proposeEntityChange`), which add
 * idempotency and a different card.
 */
import { eventClientId } from '../../auth/event-client-id';
import type { ActingPrincipal } from '../../authz/entity-policy';
import type { DbClient } from '../../db/client';
import {
  currentMcpActivityAttribution,
  currentMcpActivityEventMetadata,
} from '../../lobu/stores/mcp-client-conversations';
import { resolveActionOrigin } from '../../notifications/action-origin';
import { notifyActionApprovalNeeded } from '../../notifications/triggers';
import type { approvalContext } from '../../utils/approval-context';
import { insertEvent } from '../../utils/insert-event';
import { buildResourcePermalink } from '../../utils/url-builder';
import { resolveRunInitiator } from '../initiator';
import type { ToolContext } from '../registry';
import { getOrgUrlContext } from '../view-urls';
import { queueWebChatApprovalCard, resolveApprovalChatOrigin, webChatCardTarget } from './approval-delivery';

/** Where the approval notice links to and which conversation it answers. */
type ApprovalDelivery = Awaited<ReturnType<typeof getOrgUrlContext>> & {
  chatOrigin: Awaited<ReturnType<typeof resolveApprovalChatOrigin>>;
  actionOrigin: Awaited<ReturnType<typeof resolveActionOrigin>>;
};

/**
 * Call before opening the transaction: these reads use their own connections,
 * so running them inside it would hold two at once.
 */
export async function resolveApprovalDelivery(ctx: ToolContext): Promise<ApprovalDelivery> {
  return {
    ...(await getOrgUrlContext(ctx)),
    // At most one chat destination — see resolveApprovalChatOrigin.
    chatOrigin: await resolveApprovalChatOrigin(ctx),
    actionOrigin: await resolveActionOrigin(ctx),
  };
}

export async function holdInternalApproval(
  tx: DbClient,
  ctx: ToolContext,
  held: {
    /** The tool whose write is held; the approve handler dispatches on it. */
    actionKey: string;
    /** What approval applies, stored verbatim on the run. */
    proposal: object;
    /** The principal the write gate decided for: operations.cancel recognizes the proposer by it. */
    proposer: Pick<ActingPrincipal, 'kind' | 'id'>;
    /** Names the change in the card title and the notification. */
    label: string;
    content: string;
    entityIds?: number[];
    /** What the card shows. Redact here what a workspace reader may not see. */
    input: Record<string, unknown>;
    inputSchema?: Record<string, unknown>;
    context: ReturnType<typeof approvalContext>;
    /** Tool-specific card fields, such as the proposed and current state. */
    metadata: Record<string, unknown>;
    /** Card author when the caller has no client id. */
    author?: string;
    delivery: ApprovalDelivery;
  }
): Promise<{ runId: number; eventId: number; approvalUrl: string | undefined; message: string }> {
  const initiator = resolveRunInitiator(ctx);
  const [run] = await tx<{ id: number }>`
    INSERT INTO runs (
      organization_id, run_type, action_key, action_input,
      created_by_user_id, initiator_kind, initiator_ref,
      policy_principal_kind, policy_principal_id,
      approval_status, status, created_at
    ) VALUES (
      ${ctx.organizationId}, 'internal', ${held.actionKey},
      ${tx.json(held.proposal as Record<string, unknown>)},
      ${initiator.createdByUserId},
      ${initiator.initiatorKind},
      ${tx.json(initiator.initiatorRef)},
      ${held.proposer.kind}, ${held.proposer.id},
      'pending', 'pending', current_timestamp
    )
    RETURNING id
  `;
  const runId = Number(run.id);
  const cardTarget = webChatCardTarget(ctx, {
    resource_kind: (held.metadata.resourceKind as string | undefined) ?? null,
    tool: held.actionKey,
  });

  const event = await insertEvent(
    {
      entityIds: held.entityIds ?? [],
      organizationId: ctx.organizationId,
      originId: `run_${runId}_pending`,
      title: `${held.label} — pending approval`,
      content: held.content,
      semanticType: 'operation',
      runId,
      interactionType: 'approval',
      interactionStatus: 'pending',
      interactionInputSchema: held.inputSchema,
      interactionInput: held.input,
      metadata: {
        ...held.metadata,
        ...held.context,
        tool: held.actionKey,
        action_key: held.actionKey,
        initiator: { kind: initiator.initiatorKind, ...initiator.initiatorRef },
        status: 'pending_approval',
        ...(cardTarget ? { conversationId: cardTarget.conversationId } : {}),
        ...currentMcpActivityEventMetadata(ctx),
      },
      authorName: ctx.clientId ?? held.author ?? 'agent',
      clientId: eventClientId(ctx),
    },
    { sql: tx }
  );
  const eventId = Number(event.id);

  // The run is the review subject: its link works before the resource exists
  // and stays valid once the pending card is superseded.
  const { ownerSlug, baseUrl, chatOrigin, actionOrigin } = held.delivery;
  const approvalUrl = buildResourcePermalink(ownerSlug, { kind: 'run', runId }, baseUrl);
  await notifyActionApprovalNeeded({
    orgId: ctx.organizationId,
    runId,
    actionKey: held.actionKey,
    connectionName: held.label,
    eventId,
    approvalUrl,
    connectionId: chatOrigin.connectionId,
    channelId: chatOrigin.channelId,
    teamId: chatOrigin.teamId,
    requesterUserId: ctx.userId ?? null,
    mcpActivity: currentMcpActivityAttribution(ctx),
    actionOrigin,
  }, tx);
  const cardShown = await queueWebChatApprovalCard(tx, cardTarget, eventId);
  return { runId, eventId, approvalUrl, message: heldChangeMessage(ctx, held.label, { runId, approvalUrl, cardShown }) };
}

/** What the caller's model is told: how the person can review the change from where they are. */
function heldChangeMessage(
  ctx: ToolContext,
  label: string,
  held: { runId: number; approvalUrl: string | undefined; cardShown: boolean }
): string {
  const queued = `${label} is queued for approval.`;
  // Narrating a change the card already shows duplicates it and leaves a dead
  // link in the thread once the approval is decided.
  if (held.cardShown) {
    return `${queued} A confirmation card with the change details and Approve/Reject buttons is now shown to the user in the chat — reply with at most one short sentence and do NOT restate the change or include an approval link.`;
  }
  const review = held.approvalUrl
    ? `give the user this link to review it: ${held.approvalUrl}`
    : 'ask a workspace admin to review it in their Lobu inbox';
  // Only an MCP client can draw the get_approval card; an agent turn cannot.
  return ctx.agentTurn
    ? `${queued} No confirmation card is shown in this conversation, so ${review}.`
    : `${queued} Call get_approval with run_id ${held.runId} to show the confirmation card, or ${review}.`;
}
