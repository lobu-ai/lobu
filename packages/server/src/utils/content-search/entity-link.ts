/**
 * Entity-link SQL helpers: event-recall identity namespaces,
 * entityLinkMatchSql, EntityIdentityScope, fetchEntityIdentityScopes,
 * buildEntityLinkUnion.
 */

import { EVENT_RECALL_IDENTITY_NAMESPACES } from '@lobu/connector-sdk/identity-namespaces';
import { type DbClient, pgTextArray } from '../../db/client';
import { identityMemberIdsSql, identityMembersCteBody } from '../entity-identity';
import { approvalNoticeExclusionSql } from './sql-fragments';
import { CONNECTOR_RECALL_NAMESPACES } from '../../identity/connector-identity-modules';
import {
  IDENTITY_SCOPE_BY_NAMESPACE_METADATA_KEY,
  ORGANIZATION_SCOPE_PROJECTION,
} from '../../identity/scope-projection';

/**
 * Identity namespaces backed by partial BTREE indexes on `events.metadata`.
 *
 * The canonical registry lives in connector-sdk so connectors, the identity
 * engine, and read-time recall share one vocabulary. This server-side export
 * assembles the registry used by event-attribution recall and its index invariant.
 *
 * Non-recall namespaces are intentionally unsupported here: without a matching
 * index the identity branch seq-scans `events`, which blows up the entire
 * content query. If a connector needs a new recall namespace, declare it in the
 * connector's identity module (`recallNamespaces`) and add the matching
 * `idx_events_metadata_<ns>` migration — a startup/CI invariant asserts the two
 * stay in sync.
 *
 * The generic recall namespaces come from connector-sdk; the connector-specific
 * ones are contributed by each connector module and assembled server-side.
 */
export const STANDARD_IDENTITY_NAMESPACES: readonly string[] = [
  ...EVENT_RECALL_IDENTITY_NAMESPACES,
  ...CONNECTOR_RECALL_NAMESPACES,
];

/**
 * SQL predicate: "event `<alias>` is linked to entity `<paramRef>`".
 *
 * Matches two ways:
 *   1. Direct attribution: a group member appears in
 *      `events.entity_ids`.
 *   2. Identity-graph attribution: a group member's live `entity_identities` row claims an
 *      identifier that the event carries in `metadata->>namespace` (stamped
 *      there by `applyEventAttributions` at ingestion; see src/utils/entity-link-upsert.ts).
 *
 * Events are append-only, so (2) is how connector-driven auto-linking is
 * surfaced at read time — `entity_ids` is never mutated post-insert.
 *
 * Every branch matches events owned by one organization only: an event is
 * visible in the workspace that owns it and nowhere else. Identity branches
 * stay inside the entity's organization, because an identifier is a bare value
 * any organization can claim on its own entity. The direct `entity_ids` branch
 * stays inside the reading organization (`buildEntityLinkUnion`'s
 * `ownerOrganizationId`), which defaults to the entity's own; another
 * organization tagging this entity does not put its events on this timeline.
 *
 * The shared `identity_members` CTE resolves the component once for all
 * attribution branches. `entity_link_ids` materializes their candidate-id union.
 * Each standard namespace gets its own UNION branch with a literal
 * `ei.namespace = '<ns>'` so Postgres can evaluate the join against
 * `entity_identities` first, then probe `events` via the per-namespace
 * partial BTREE index `idx_events_metadata_<ns>`. Writing this as a top-level
 * OR of EXISTS branches — or as a single identity branch with `OR` across
 * namespaces — forces Parallel Seq Scan on `events` because the namespace
 * becomes a join filter instead of a restrictable predicate.
 *
 * MATERIALIZED keeps the candidate-id union separate from the outer event
 * scan so the branches can use their attribution indexes.
 */
/** Event `e2` is owned by the organization `orgSql`. */
function ownedByOrgSql(orgSql: string): string {
  return `e2.organization_id = ${orgSql}`;
}

// eventSource is a trusted SQL relation, like paramRef/alias. A caller checking
// an already-selected preview can supply a bounded CTE instead of expanding
// each entity's complete event history behind the materialization barrier.
export function entityLinkMatchSql(paramRef: string, alias = 'f', eventSource = 'events'): string {
  const entityOrgSql = '(SELECT organization_id FROM identity_members LIMIT 1)';
  const directBranch = directEntityLinkBranch(
    'ARRAY(SELECT id FROM identity_members)',
    entityOrgSql,
    eventSource
  );

  const standardBranches = STANDARD_IDENTITY_NAMESPACES.map(
    (ns) => `SELECT e2.id FROM ${eventSource} e2
      JOIN entity_identities ei
        ON ei.entity_id IN (SELECT id FROM identity_members)
       AND ei.namespace = '${ns}'
       AND ei.deleted_at IS NULL
      WHERE e2.metadata ? '${ns}'
        AND e2.metadata->>'${ns}' = ei.identifier
        AND ${ownedByOrgSql(entityOrgSql)}
        AND COALESCE((e2.metadata->'${IDENTITY_SCOPE_BY_NAMESPACE_METADATA_KEY}')->>'${ns}', '${ORGANIZATION_SCOPE_PROJECTION}') = COALESCE(ei.scope_key, '${ORGANIZATION_SCOPE_PROJECTION}')`
  );

  const branches = [directBranch, ...standardBranches].join('\n    UNION\n    ');
  return `${alias}.id IN (WITH RECURSIVE identity_members(id, organization_id, entity_type_id) AS (
    ${identityMembersCteBody(paramRef)}
  ), entity_link_ids AS MATERIALIZED (
    ${branches}
  ) SELECT id FROM entity_link_ids)`;
}

/**
 * Events owned by `orgSql` that tag a member of `membersSql` (a bigint[] expression).
 *
 * The owner check is written `organization_id || ''` so it stays a filter on
 * the rows the `entity_ids` GIN scan returns. As a plain equality the planner
 * ANDs in a bitmap of the organization's whole history: 414 ms against 13 ms
 * for a 97-event record in an organization holding two thirds of the table.
 */
function directEntityLinkBranch(membersSql: string, orgSql: string, eventSource = 'events'): string {
  return `SELECT e2.id FROM ${eventSource} e2
    WHERE e2.entity_ids && ${membersSql}
      AND e2.organization_id || '' = ${orgSql}
      AND ${approvalNoticeExclusionSql('e2')}`;
}

/**
 * One identity claim for an entity — `(namespace, identifier, scope key)`.
 *
 * Used by `fetchEntityIdentityScopes` + `buildEntityLinkUnion` to skip the
 * UNION branches that would never match for this entity. On a 4.7GB events
 * table the empty-branches-still-cost-real-time issue is the difference
 * between 200ms and 1.2s on the candidate_set scan alone.
 */
export interface EntityIdentityScope {
  namespace: string;
  identifier: string;
  scopeKey: string | null;
}

/**
 * Pre-fetch live identity claims for the current group, restricted to
 * the namespaces we have backing indexes for (`STANDARD_IDENTITY_NAMESPACES`).
 *
 * Cheap: indexed scan via `idx_entity_identities_by_entity`. Typical entity
 * has 0-3 rows. Run once per request, not per query.
 */
export async function fetchEntityIdentityScopes(
  sql: DbClient,
  entityId: number
): Promise<EntityIdentityScope[]> {
  const rows = (await sql.unsafe(`
    SELECT identity.namespace,
           identity.identifier,
           identity.scope_key
    FROM entity_identities identity
    WHERE identity.entity_id IN (${identityMemberIdsSql('$1::bigint')})
      AND identity.deleted_at IS NULL
      AND identity.namespace = ANY($2::text[])
  `, [entityId, pgTextArray([...STANDARD_IDENTITY_NAMESPACES])])) as Array<{ namespace: unknown; identifier: unknown; scope_key: unknown }>;
  return rows.map((r) => ({
    namespace: String(r.namespace),
    identifier: String(r.identifier),
    scopeKey: r.scope_key == null ? null : String(r.scope_key),
  }));
}

/**
 * Build the same materialized candidate-id predicate as `entityLinkMatchSql`,
 * but emit only the branches an entity actually needs.
 *
 * Differences from `entityLinkMatchSql`:
 *  - The direct `entity_ids && ARRAY[group members]` branch is always included.
 *  - One `metadata->>'<ns>' = $N` branch per pre-fetched scope (no JOIN to
 *    `entity_identities`; the identifier is bound as a parameter). For an
 *    entity with no identities, that's zero extra branches — Postgres only
 *    plans the direct scan.
 *  - Uses an inline `entityIdLiteral` (already validated as a numeric id) so
 *    the planner sees the actual id and picks the entity-specific GIN scan
 *    instead of building a generic plan.
 *
 * Identifier values are bound params (caller appends them to its params
 * array), defending against tampering even though `entity_identities` is
 * write-controlled.
 */
export function buildEntityLinkUnion(opts: {
  /** Already-validated entity id, will be inlined as `<id>::bigint`. */
  entityIdLiteral: number;
  scopes: EntityIdentityScope[];
  alias?: string;
  baseParamIndex: number;
  /** See {@link buildEntityLinkBranches}. */
  ownerOrganizationId?: string;
}): { sql: string; params: string[] } {
  const alias = opts.alias ?? 'f';
  const { branches, params } = buildEntityLinkBranches({
    entityIdLiteral: opts.entityIdLiteral,
    scopes: opts.scopes,
    baseParamIndex: opts.baseParamIndex,
    ownerOrganizationId: opts.ownerOrganizationId,
  });
  return {
    sql: `${alias}.id IN (WITH entity_link_ids AS MATERIALIZED (\n    ${branches.join('\n    UNION\n    ')}\n  ) SELECT id FROM entity_link_ids)`,
    params,
  };
}

/**
 * The standalone `SELECT e2.id ...` branches behind {@link buildEntityLinkUnion}:
 * always the direct `entity_ids` branch, plus one indexed probe per pre-fetched
 * identity scope.
 */
function buildEntityLinkBranches(opts: {
  /** Already-validated entity id, will be inlined as `<id>::bigint`. */
  entityIdLiteral: number;
  scopes: EntityIdentityScope[];
  baseParamIndex: number;
  /**
   * The organization reading the timeline, bound as the first param. Pass it
   * when the reader is workspace-scoped and the entity may belong elsewhere (a
   * public catalog record), so the reader's own events that tag it still
   * match. Defaults to the entity's organization.
   */
  ownerOrganizationId?: string;
}): { branches: string[]; params: string[] } {
  const params: string[] = [];
  let paramIndex = opts.baseParamIndex;
  // Identity probes stay inside the entity's organization (see
  // entityLinkMatchSql), derived from the entity rather than the caller.
  const entityOrgSql = `(SELECT organization_id FROM entities WHERE id = ${opts.entityIdLiteral}::bigint)`;
  let ownerOrgSql = entityOrgSql;
  if (opts.ownerOrganizationId) {
    params.push(opts.ownerOrganizationId);
    ownerOrgSql = `$${paramIndex}::text`;
    paramIndex += 1;
  }
  const direct = directEntityLinkBranch(
    `ARRAY(\n      ${identityMemberIdsSql(`${opts.entityIdLiteral}::bigint`)}\n    )`,
    ownerOrgSql
  );

  // Skip namespaces we have no backing index for (e.g. anything outside
  // STANDARD_IDENTITY_NAMESPACES) — they'd seq-scan events. The fetch helper
  // already filters to the standard list, but we double-check here so a
  // future caller that builds scopes manually can't blow up the scan.
  const indexed = new Set<string>(STANDARD_IDENTITY_NAMESPACES);
  const scopeBranches: string[] = [];
  for (const scope of opts.scopes) {
    if (!indexed.has(scope.namespace)) continue;
    params.push(scope.identifier, scope.scopeKey ?? ORGANIZATION_SCOPE_PROJECTION);
    scopeBranches.push(
      `SELECT e2.id FROM events e2 WHERE e2.metadata ? '${scope.namespace}' AND e2.metadata->>'${scope.namespace}' = $${paramIndex} AND ${ownedByOrgSql(entityOrgSql)} AND COALESCE((e2.metadata->'${IDENTITY_SCOPE_BY_NAMESPACE_METADATA_KEY}')->>'${scope.namespace}', '${ORGANIZATION_SCOPE_PROJECTION}') = $${paramIndex + 1}`
    );
    paramIndex += 2;
  }

  return { branches: [direct, ...scopeBranches], params };
}

/**
 * Linked-event branches correlated to one row of a page relation, so one
 * statement can count many entities with SQL text and planning cost that do
 * not grow with the page. `<page>.members` is the row's identity group
 * (`bigint[]`) and `<page>.scopes` its pre-fetched claims as a jsonb array of
 * `{ namespace, identifier, scope_key }`.
 *
 * Every branch is a parameterized index probe executed per page row: the
 * direct branch probes the `entity_ids` GIN index, and each standard namespace
 * gets one branch that probes its `idx_events_metadata_<ns>` expression index
 * once per claim. The namespace list is a fixed constant, and a row without a
 * claim in a namespace never reaches that branch's probe.
 *
 * The owner check stays an `|| ''` filter on every branch (see
 * {@link directEntityLinkBranch}): the probe values are run-time params here,
 * so the planner cannot see how selective they are and would otherwise AND in
 * a bitmap of the organization's whole history.
 */
export function correlatedEntityLinkBranches(page: string, orgSql: string): string[] {
  const direct = directEntityLinkBranch(`${page}.members`, orgSql);
  const scopeBranches = STANDARD_IDENTITY_NAMESPACES.map(
    (ns) => `SELECT e2.id FROM jsonb_to_recordset(${page}.scopes) scope(namespace text, identifier text, scope_key text)
    JOIN events e2 ON e2.metadata ? '${ns}' AND e2.metadata->>'${ns}' = scope.identifier
    WHERE scope.namespace = '${ns}'
      AND e2.organization_id || '' = ${orgSql}
      AND COALESCE((e2.metadata->'${IDENTITY_SCOPE_BY_NAMESPACE_METADATA_KEY}')->>'${ns}', '${ORGANIZATION_SCOPE_PROJECTION}') = COALESCE(scope.scope_key, '${ORGANIZATION_SCOPE_PROJECTION}')`
  );
  return [direct, ...scopeBranches];
}
