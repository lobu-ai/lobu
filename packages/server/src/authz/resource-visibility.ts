/**
 * THE generic resource-visibility compiler — gates `events` (connector-sourced
 * content AND server-derived knowhow) by RESOURCE membership.
 *
 * Rule — an event is visible when ANY of these hold:
 *   1. it is a server-authored interaction event (`interaction_type <>
 *      'none'`: approvals, suggestions) and the caller is an organization
 *      member, in every graph state (prod run 757649 — hiding an approval
 *      because an ACL sync stalled wedges the operation it gates);
 *   2. it links to NO access resource (`$resource` entity in `entity_ids`)
 *      AND its connection was never graphed (`connection_id IS NULL` or no
 *      `authz_source_acl_state` row). Chat connections additionally require the
 *      recorded connection owner; data connections keep their explicit visibility.
 *      An unattributed row on a graphed connection stays fail-closed — a
 *      missing stamp is not proof of workspace visibility;
 *   3. it links to at least one access resource AND EVERY linked resource is
 *      satisfied by the caller: a live resource and `member_of` edge from the caller's
 *      `$member` entity to the resource whose claim is `manual`, or is owned
 *      by a connection whose ACL graph is currently enforced (`full` +
 *      `fresh` + in-window). Retired resources remain requirements but cannot
 *      satisfy membership, so retirement never publishes their content.
 *
 * Multiple linked resources mean ALL are required (AND). A derived summary of
 * two repos is readable only by a member of both — membership in one is not
 * enough. The envelope is connection-independent: a server-derived event with
 * `connection_id IS NULL` (e.g. a channel-stamped `save_content` summary) is
 * gated by its stamps exactly like a connector-synced row, and a stamped event
 * whose authority went stale (or was never graphed) fails closed rather than
 * falling back to workspace access. An unstamped chat event with no permission
 * state requires the same connection ownership as its source messages; once a
 * connection is graphed, its unattributed rows never fall back.
 *
 * Fail-closed: an edge with no ownership claim, a claim owned by a stale /
 * failed / never-enforced connection, a headless/null principal on stamped
 * content, or a missing resource entity satisfies nothing. Claimless
 * `member_of` rows cannot occur: migration `20260827174500` tombstoned legacy
 * authorization edges and every writer since carries `_lobu_claims`.
 *
 * Connector sync never writes `interaction_type`, so no synced resource
 * content can ride the branch-2 exemption. Generic across sources — GitHub
 * repos and Linear teams gate identically; a new source needs only a registry
 * entry (`./sources`) plus its connector stamping the resource identity on its
 * events so they link to the resource entity.
 */

import { ACL_RESOURCE_TYPE_SLUG } from '@lobu/connector-sdk';
import { CHAT_PLATFORMS } from '@lobu/core';
import { enforcedConnectionsSelectSql } from './acl-state.js';
import { aclConnectionIdSql } from './acl-observability.js';
import { PERSONAL_MEMORY_OWNER_NAMESPACE, PERSONAL_MEMORY_IDENTITY_SOURCE } from '../identity/personal-memory-identity';
import type { AuthzScope } from './scope.js';
import {
  MANUAL_RELATIONSHIP_CLAIM_KEY,
  RELATIONSHIP_CLAIMS_METADATA_KEY,
} from '../utils/relationship-claims.js';

/** Additional connection IDs required alongside the primary events.connection_id. */
export const SOURCE_CONNECTIONS = '_lobu_source_connections';

/** Sole ACL resource type slug, inlined as a SQL string literal (constant). */
const RESOURCE_TYPE_SQL = `'${ACL_RESOURCE_TYPE_SLUG}'`;

/**
 * Chat connector keys, inlined as SQL string literals (constants). Adapterless
 * transports (`webhook`, `rest`) also carry `credential_mode`, so that column
 * alone does not identify chat content.
 */
const CHAT_PLATFORMS_SQL = CHAT_PLATFORMS.map((key) => `'${key}'`).join(', ');

/** A chat connection. Until its source permissions are synced, only its owner reads its events. */
export const chatConnectionSql = (alias: string) =>
  `(${alias}.credential_mode IS NOT NULL AND ${alias}.connector_key IN (${CHAT_PLATFORMS_SQL}))`;

const neverGraphedSql = (alias: 'c', orgSql: string) => `NOT EXISTS (
              SELECT 1
              FROM public.authz_source_acl_state s
              WHERE s.organization_id = ${orgSql}
                AND s.connection_id = ${aclConnectionIdSql(alias)}
            )`;

/**
 * Predicate for a table holding events (alias has `connection_id` + `entity_ids`).
 * Binds three params from `baseParamIndex`: org, source principal, and verified
 * personal-memory principal. Returns an
 * `AND (...)` fragment (no leading space). Compose alongside
 * `compileConnectionFkVisibility` at the same seam.
 */
export function compileResourceVisibility(
  scope: AuthzScope,
  baseParamIndex: number,
  tableAlias: string,
): { sql: string; params: Array<string | null> } {
  const orgParam = `$${baseParamIndex}::text`;
  const userParam = `$${baseParamIndex + 1}::text`;
  const humanParam = `$${baseParamIndex + 2}::text`;

  return {
    sql: resourceVisibilitySql(tableAlias, orgParam, userParam, humanParam),
    params: [scope.organizationId, scope.principal, scope.personalMemoryPrincipal ?? null],
  };
}

/** Trusted SQL expressions, including the row's organization in a cross-workspace inbox. */
export function resourceVisibilitySql(
  tableAlias: string, orgParam: string, userParam: string, humanParam: string,
): string {
  // The caller's verified `$member` entity — the `from` side of every
  // membership edge below.
  const memberSubquery = `(
            SELECT mei.entity_id
            FROM public.entity_identities mei
            JOIN public.entities me
              ON me.id = mei.entity_id
              AND me.organization_id = mei.organization_id
              AND me.deleted_at IS NULL
            JOIN public.entity_types met
              ON met.id = me.entity_type_id
              AND met.organization_id = me.organization_id
              AND met.slug = '$member'
            WHERE mei.organization_id = ${orgParam}
              AND mei.namespace = 'auth_user_id'
              AND mei.identifier = ${userParam}
              AND mei.scope_key IS NULL
              AND mei.source_connector = 'auth:signup'
              AND mei.deleted_at IS NULL
            LIMIT 1
          )`;

  // Keep these sets independent of the event row so the planner can reuse
  // them across candidates. The chosen plan still depends on how each set
  // is consumed and on its estimated size.

  // The org's access resources, including retired `$resource` entities. Scoped so the
  // coarse person→`company` (org) `member_of` edge never counts — org
  // membership must NOT grant resource-level read. A soft-deleted resource
  // still marks a requirement on existing events; dropping it from this set
  // would turn connectionless derived content into ordinary workspace data.
  // Missing and non-resource links still contribute no requirement.
  const resourceIds = `SELECT re.id
      FROM public.entities re
      JOIN public.entity_types ret
        ON ret.id = re.entity_type_id
        AND ret.organization_id = re.organization_id
        AND ret.slug = ${RESOURCE_TYPE_SQL}
      WHERE re.organization_id = ${orgParam}
        AND re.deleted_at IS NULL
      UNION ALL
      SELECT re.id
      FROM public.entities re
      JOIN public.entity_types ret
        ON ret.id = re.entity_type_id
        AND ret.organization_id = re.organization_id
        AND ret.slug = ${RESOURCE_TYPE_SQL}
      WHERE re.organization_id = ${orgParam}
        AND re.deleted_at IS NOT NULL`;

  // The resources the caller satisfies: a live `member_of` edge from the
  // caller's `$member` carries `manual` ownership, or ownership by a
  // connection whose ACL graph is currently enforced. `left(ck, 11)` avoids a
  // LIKE pattern (identifiers may contain `_`/`%`); the connection id is the
  // second `:`-separated segment of `connection:<id>:<owner>`.
  //
  // That segment is the STORED numeric row (`connections.id`, written by
  // `buildAccessGraph` via `identityConnectionId`), while the ACL state is
  // keyed by the RUNTIME id (`connections.id::text` for data connectors,
  // the `slackinst-…`/`agentconn-…` slug for chat) — so the segment is
  // resolved through the `connections` row and compared with the same
  // `aclConnectionIdSql` expression the sync stamps. Comparing the raw
  // segment would never match a chat runtime id and would fail closed for
  // channel members on their own channel-stamped saves.
  const satisfiedResourceIds = `SELECT rr.to_entity_id
        FROM public.entity_relationships rr
        JOIN public.entity_relationship_types rt
          ON rt.id = rr.relationship_type_id
          AND rt.organization_id = rr.organization_id
          AND rt.slug = 'member_of'
        JOIN public.entities resource
          ON resource.id = rr.to_entity_id
          AND resource.organization_id = rr.organization_id
          AND resource.deleted_at IS NULL
        WHERE rr.organization_id = ${orgParam}
          AND rr.deleted_at IS NULL
          AND rr.from_entity_id = ${memberSubquery}
          AND (
            NOT EXISTS (
              SELECT 1 FROM public.entity_identities owner
              WHERE owner.organization_id = ${orgParam} AND owner.entity_id = rr.to_entity_id
                AND owner.namespace = '${PERSONAL_MEMORY_OWNER_NAMESPACE}'
            )
            OR (${humanParam} = ${userParam} AND EXISTS (
              SELECT 1 FROM public.entity_identities owner
              JOIN public."member" human ON human."organizationId" = owner.organization_id AND human."userId" = owner.identifier
              WHERE owner.organization_id = ${orgParam} AND owner.entity_id = rr.to_entity_id
                AND owner.namespace = '${PERSONAL_MEMORY_OWNER_NAMESPACE}' AND owner.scope_key IS NULL
                AND owner.source_connector = '${PERSONAL_MEMORY_IDENTITY_SOURCE}' AND owner.deleted_at IS NULL
                AND owner.identifier = ${humanParam}
            ))
          )
          AND (
            (rr.metadata -> '${RELATIONSHIP_CLAIMS_METADATA_KEY}') ? '${MANUAL_RELATIONSHIP_CLAIM_KEY}'
            OR EXISTS (
              SELECT 1
              FROM jsonb_object_keys(rr.metadata -> '${RELATIONSHIP_CLAIMS_METADATA_KEY}') AS ck
              WHERE left(ck, 11) = 'connection:'
                AND EXISTS (
                  SELECT 1
                  FROM public.connections c
                  WHERE c.organization_id = ${orgParam}
                    AND c.deleted_at IS NULL
                    AND c.id::text = split_part(ck, ':', 2)
                    AND ${aclConnectionIdSql('c')} IN (${enforcedConnectionsSelectSql(orgParam)})
                )
            )
          )`;

  // Connections whose unstamped rows are visible: never graphed. `events.connection_id`
  // is the bigint `connections.id`, but `authz_source_acl_state.connection_id`
  // is the RUNTIME id (`connections.id::text` for data connectors, the
  // `slackinst-…` / `agentconn-…` slug for chat) — so the "was this connection
  // ever graphed?" check resolves through the `connections` row with the same
  // `aclConnectionIdSql` expression the sync stamps. An unstamped NULL-connection
  // row (a server-authored save) is ordinary workspace content. An ungraphed chat
  // connection additionally requires its recorded owner, matching transcript
  // reads; a Slack data connector (no `credential_mode`) keeps connection
  // visibility.
  const unstampedVisibleConnectionIds = `SELECT c.id
          FROM public.connections c
          WHERE c.organization_id = ${orgParam}
            AND c.deleted_at IS NULL
            AND (NOT ${chatConnectionSql('c')} OR c.created_by = ${userParam})
            AND ${neverGraphedSql('c', orgParam)}`;

  const linkedIds = `COALESCE(${tableAlias}.entity_ids, '{}'::bigint[])`;

  // Unstamped content follows its source visibility; stamped content faces the
  // all-required envelope: no linked resource may be missing from the
  // satisfied set, i.e. the row links none of the caller's UNSATISFIED
  // resources. Both sets are uncorrelated ARRAYs, so each is one InitPlan per
  // statement and the per-row test is two array overlaps. Keep it that way: a
  // correlated per-row subquery over `entity_ids` is parallel-restricted and
  // forces every events read that composes this gate onto a single-process
  // scan. `to_entity_id` is nullable since federated (source) endpoints, so
  // the satisfied set may carry a NULL. `EXCEPT` is deliberately fail-closed
  // there: a NULL never subtracts a resource, whereas `NOT (x IN (...))` turns
  // NULL and reads as a grant. The `lobu_guard_source_relationships` trigger
  // already rejects source endpoints on `member_of`; this keeps the gate safe
  // without relying on it.
  //
  // `compileConnectionFkVisibility` is also composed at every read seam to
  // enforce connection visibility on stamped content and interaction events.
  // Build the visible connection set once, independently of event history.
  // The primary connection still has its own FK gate. Every additional one
  // must also exist, be live, and permit this principal.
  const additional = `${tableAlias}.metadata->'${SOURCE_CONNECTIONS}'`;
  return `AND (CASE WHEN ${additional} IS NULL THEN TRUE ELSE
      jsonb_build_object(
        'required', ARRAY(SELECT c.id FROM public.connections c
          WHERE c.organization_id = ${orgParam} AND c.deleted_at IS NULL
            AND (c.created_by = ${userParam} OR c.visibility = 'org')),
        'unstamped', ARRAY(${unstampedVisibleConnectionIds})
      ) @> (${additional})
    END)
    AND (
      (${tableAlias}.interaction_type <> 'none'
      AND EXISTS (
        SELECT 1
        FROM public."member" om
        WHERE om."organizationId" = ${orgParam}
          AND om."userId" = ${userParam}
      ))
      OR (CASE WHEN ${linkedIds} && ARRAY(${resourceIds})
        THEN NOT (${linkedIds} && ARRAY(${resourceIds}
          EXCEPT ${satisfiedResourceIds}))
        ELSE (${tableAlias}.connection_id IS NULL
          OR ${tableAlias}.connection_id IN (${unstampedVisibleConnectionIds}))
      END)
    )`;
}
