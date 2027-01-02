/**
 * Files on stored events.
 *
 * An event stores which file it has, never a link to it. A link is made when
 * someone reads the event, names that reader, and lives for a day. Opening it
 * asks again whether they may read the event the file belongs to, so losing
 * access also ends the links already given out.
 */
import { getDb } from '../db/client';
import { ArtifactStore, ownFileId, parseEventArtifactBinding } from '../gateway/files/artifact-store';
import { getLobuCoreServices } from '../lobu/gateway';
import { isInProcessSystemCall } from '../tools/access-control';
import type { ToolContext } from '../tools/registry';
import { resolvePublicGatewayUrl } from '../utils/public-origin';
import { organizationIdLiveSql } from '../workspace/deletion-state';
import { getMembershipRole } from '../workspace/multi-tenant';
import { eventReadScopeFromToolContext, eventReadSql } from './event-read-scope';

/** Only the identity: roles and policies are looked up again at download. */
export type EventFileReader = Pick<
  ToolContext,
  | 'organizationId' | 'userId' | 'agentId' | 'actingAutomationId' | 'automationReadPrincipalId'
  | 'personalMemoryPrincipal' | 'isAuthenticated' | 'tokenType'
>;

function eventFileReader(ctx: EventFileReader): EventFileReader {
  return {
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

/**
 * The attachments of an event as this caller gets them: each of our files with
 * a link of their own. The link grants nothing by itself, so a row may name any
 * file and no lookup is needed here. An outside link is left as it is.
 */
export function withFileLinks<T>(attachments: T[], ctx: EventFileReader): T[] {
  const reader = eventFileReader(ctx);
  return attachments.map((attachment) => {
    const id = ownFileId(attachment);
    if (!id) return attachment;
    const store = getLobuCoreServices()?.getArtifactStore() ?? new ArtifactStore();
    return { ...attachment, download_url: store.buildDownloadUrl(resolvePublicGatewayUrl(), id, undefined, reader) };
  });
}

/**
 * Whether this caller may open a file, given the event it was stored with. A
 * file reused on another event still belongs to the first. The newest version
 * of that event decides, as a resync can move it under other limits.
 */
export async function canReadEventFile(reader: EventFileReader, binding: string | undefined): Promise<boolean> {
  const owner = parseEventArtifactBinding(binding);
  if (!owner || owner.organizationId !== reader.organizationId) return false;
  const sql = getDb();
  const ctx: ToolContext = {
    ...reader,
    memberRole: await getMembershipRole(reader.organizationId, reader.userId),
    sourceContext: null, scopedToOrg: true, allowCrossOrg: false, scopes: null,
    grantedOrganizationIds: null, directSearchFederation: false,
  };
  // Someone who left reads what any visitor may: nothing, unless it is public.
  if (!ctx.memberRole && !isInProcessSystemCall(ctx)) {
    const [open] = await sql`SELECT 1 FROM organization WHERE id = ${ctx.organizationId} AND visibility = 'public'`;
    if (!open) return false;
  }
  const params: unknown[] = [owner.organizationId, owner.originId, owner.connectionId, owner.feedId];
  const readable = eventReadSql(await eventReadScopeFromToolContext(sql, ctx), 'e', params);
  return (await sql.unsafe(`
    SELECT 1 FROM events e
    WHERE e.id = (
      SELECT id FROM events
      WHERE organization_id = $1::text AND origin_id = $2::text
        AND connection_id IS NOT DISTINCT FROM $3::bigint
        AND ($3::bigint IS NOT NULL OR feed_id IS NOT DISTINCT FROM $4::bigint)
      ORDER BY id DESC LIMIT 1
    ) AND ${organizationIdLiveSql('e.organization_id')} ${readable}`, params)).length > 0;
}
