import { listLiveGrantMemberships } from '../auth/oauth/workspace-grants';
import { bindGrantedWorkspace, memberReadRole } from '../tools/access-control';
import { enforceInboundPreToolGuardrails } from '../tools/inbound-guardrails';
import { MEMBER_ENTITY_TYPE_SLUG } from '../tools/constants';
import type { ToolContext } from '../tools/registry';
import { canSeeMemberList } from '../utils/member-entity-type';
import { organizationLiveSql } from '../workspace/deletion-state';
import { type DbClient, getDb } from '../db/client';
import { resolveActingPrincipal } from './entity-policy';
import { type EntityReadRestrictions, entityReadPolicySql, entityReadRestrictions } from './entity-read-policy';

/** Membership alone never widens a scoped call. Revalidate the author as well as the peers. */
export async function relationshipWorkspaces(ctx: ToolContext, sql = getDb()) {
  if (!ctx.allowCrossOrg || ctx.scopedToOrg || ctx.tokenType !== 'oauth' || !ctx.isAuthenticated ||
      !ctx.userId || !ctx.grantedOrganizationIds || ctx.agentId || ctx.actingAutomationId != null ||
      ctx.actingRunId != null || ctx.agentTurn || ctx.sourceContext || ctx.chatSenderReach || ctx.tokenDerivedSession) return [];
  const targets = await listLiveGrantMemberships({ sql, userId: ctx.userId, grantedOrganizationIds: ctx.grantedOrganizationIds });
  if (!targets.some(target => target.id === ctx.organizationId)) return [];
  await Promise.all(targets.map(target => enforceInboundPreToolGuardrails(bindGrantedWorkspace(ctx, target))));
  return targets;
}

// Never infer the audience from today's publishing state. A private note stays
// private when its target is published. Only list_links and direct mutations opt in.
export const PRIVATE_TARGET_SQL = "r.metadata #>> '{_lobu_claims,manual,private_target}'";
export type RelationshipPeers = ReadonlyMap<string, { ctx: ToolContext; restrictions: EntityReadRestrictions }>;

export async function relationshipReadRestrictions(sql: DbClient, ctx: ToolContext) {
  return entityReadRestrictions(sql, ctx, await resolveActingPrincipal(sql, {
    organizationId: ctx.organizationId, userId: ctx.userId, agentId: ctx.agentId,
    appId: ctx.appPrincipalId, sessionAutomationId: ctx.actingAutomationId,
  }));
}

export async function relationshipPeers(ctx: ToolContext, sql = getDb()): Promise<RelationshipPeers> {
  const workspaces = await relationshipWorkspaces(ctx, sql);
  return new Map(await Promise.all(workspaces.filter(w => w.id !== ctx.organizationId).map(async w => {
    const bound = { ...bindGrantedWorkspace(ctx, w), allowCrossOrg: false, directSearchFederation: false };
    return [w.id, { ctx: bound, restrictions: await relationshipReadRestrictions(sql, bound) }] as const;
  })));
}

export const RELATIONSHIP_JOINS = `
  FROM entity_relationships r
  JOIN entity_relationship_types rt ON r.relationship_type_id = rt.id
  LEFT JOIN entities fe ON r.from_entity_id = fe.id
  LEFT JOIN entity_types fet ON fet.id = COALESCE(fe.entity_type_id, r.from_entity_type_id)
  LEFT JOIN entities te ON r.to_entity_id = te.id
  LEFT JOIN entity_types tet ON tet.id = COALESCE(te.entity_type_id, r.to_entity_type_id)
`;

// The first parameter in these queries is always the author's workspace.
function localOrPublic(alias: string): string {
  return `(${alias}.organization_id = $1 OR ${alias}.organization_id IN (
    SELECT o.id FROM organization o WHERE o.visibility = 'public' AND ${organizationLiveSql('o')}
  ))`;
}

/** Stored records use the same check when resolving one ID or filtering a page of edges. */
export function readableStoredEndpointSql(
  alias: 'e' | 'fe' | 'te', ctx: ToolContext, restrictions: EntityReadRestrictions, params: unknown[],
): string {
  const type = `${alias}t`;
  // A workspace role never grants access to another workspace's member directory.
  const member = canSeeMemberList(memberReadRole(ctx)) ? ` OR ${alias}.organization_id = $1` : '';
  return `${alias}.deleted_at IS NULL AND ${type}.deleted_at IS NULL AND ${localOrPublic(alias)}
    AND (${type}.slug <> '${MEMBER_ENTITY_TYPE_SLUG}'${member})
    AND ${entityReadPolicySql(restrictions, alias, params)}`;
}

/** Filter before paging or counting. Only list_links can authorize live source records. */
export function readableRelationshipSql(
  ctx: ToolContext, restrictions: EntityReadRestrictions, params: unknown[],
  options: { resolveSources?: boolean; includeDeleted?: boolean; peers?: RelationshipPeers } = {},
): string {
  const conditions = ['r.organization_id = $1', 'rt.deleted_at IS NULL', localOrPublic('rt')];
  if (!options.includeDeleted) conditions.push('r.deleted_at IS NULL');
  for (const [side, alias] of [['from', 'fe'], ['to', 'te']] as const) {
    const stored = `r.${side}_entity_id IS NOT NULL AND ${readableStoredEndpointSql(alias, ctx, restrictions, params)}`;
    // Unlinked source history can outlive its addressing contract. Match the
    // persisted type ID, never a replacement type which reused the slug.
    const type = `${alias}t`;
    const normal = options.resolveSources ? `((${stored}) OR (
      r.${side}_entity_type_id IS NOT NULL AND ${type}.deleted_at IS NULL AND ${localOrPublic(type)}
      AND ${type}.backing_sql IS NOT NULL
      AND jsonb_typeof(${type}.metadata_schema -> 'x-lobu-record-key') = 'string'
    ))` : stored;
    if (side === 'from') {
      conditions.push(normal);
      continue;
    }
    const target = [`(${PRIVATE_TARGET_SQL} IS NULL AND (${normal}))`];
    for (const [id, peer] of options.peers ?? []) {
      params.push(id);
      const org = `$${params.length}`;
      target.push(`(${PRIVATE_TARGET_SQL} = ${org} AND rt.purpose IS NULL AND rt.slug <> 'member_of'
        AND left(fet.slug, 1) <> '$' AND left(tet.slug, 1) <> '$' AND tet.deleted_at IS NULL
        AND ((te.organization_id = ${org} AND te.deleted_at IS NULL AND ${entityReadPolicySql(peer.restrictions, 'te', params)})
          OR (r.to_entity_type_id IS NOT NULL AND tet.organization_id = ${org} AND tet.backing_sql IS NOT NULL)))`);
    }
    conditions.push(`(${target.join(' OR ')})`);
  }
  return `${RELATIONSHIP_JOINS} WHERE ${conditions.join(' AND ')}`;
}
