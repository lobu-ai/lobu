/**
 * Who a signed event attachment link was made for.
 *
 * A link is handed out by a read that was allowed at that moment and lives for a
 * day. The download route asks again, as the same caller, so losing access to
 * the event also ends the links already given out.
 */
import { getDb } from '../db/client';
import { isInProcessSystemCall } from '../tools/access-control';
import type { ToolContext } from '../tools/registry';
import { getMembershipRole } from '../workspace/multi-tenant';
import { eventReadScopeFromToolContext, eventReadSql } from './event-read-scope';

type ReaderIdentity = Pick<
  ToolContext,
  | 'organizationId' | 'userId' | 'agentId' | 'actingAutomationId' | 'automationReadPrincipalId'
  | 'personalMemoryPrincipal' | 'isAuthenticated' | 'tokenType'
>;

export interface EventAttachmentReader extends ReaderIdentity {
  eventId: number;
}

/** Only the identity: roles and policies are looked up again at download. */
export function eventAttachmentReader(ctx: ReaderIdentity, eventId: number): EventAttachmentReader {
  return {
    eventId,
    organizationId: ctx.organizationId,
    userId: ctx.userId,
    isAuthenticated: ctx.isAuthenticated,
    tokenType: ctx.tokenType,
    ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
    ...(ctx.actingAutomationId != null ? { actingAutomationId: ctx.actingAutomationId } : {}),
    ...(ctx.automationReadPrincipalId ? { automationReadPrincipalId: ctx.automationReadPrincipalId } : {}),
    ...(ctx.personalMemoryPrincipal ? { personalMemoryPrincipal: ctx.personalMemoryPrincipal } : {}),
  };
}

/** Whether the caller a link was made for may still read its event. */
export async function canStillReadEvent(reader: EventAttachmentReader): Promise<boolean> {
  const sql = getDb();
  const { eventId, ...identity } = reader;
  const ctx: ToolContext = {
    ...identity,
    memberRole: await getMembershipRole(identity.organizationId, identity.userId),
    sourceContext: null, scopedToOrg: true, allowCrossOrg: false, scopes: null,
    grantedOrganizationIds: null, directSearchFederation: false,
  };
  // Someone who left reads what any visitor may: nothing, unless it is public.
  if (!ctx.memberRole && !isInProcessSystemCall(ctx)) {
    const [open] = await sql`SELECT 1 FROM organization WHERE id = ${ctx.organizationId} AND visibility = 'public'`;
    if (!open) return false;
  }
  const read = await eventReadScopeFromToolContext(sql, ctx);
  const params: unknown[] = [eventId];
  const readable = eventReadSql(read, 'e', params);
  return (await sql.unsafe(`SELECT 1 FROM events e WHERE e.id = $1::bigint ${readable}`, params)).length > 0;
}
