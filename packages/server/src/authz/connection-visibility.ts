/**
 * THE connection-visibility compiler.
 *
 * Every read seam that can surface connection-sourced data — the SQL
 * `buildScopedQuery` (query_sql / metrics / client.query), recall's
 * search-path/list-path, and `get_content` — produces its "which
 * connection-sourced rows may this principal see?" predicate here, so the rule
 * lives in exactly one place keyed on one {@link AuthzScope}.
 *
 * Two shapes, same rule:
 *  - {@link compileConnectionFkVisibility} — for a table that REFERENCES a
 *    connection via a `connection_id` column (events, event_classifications'
 *    underlying event, feeds). A NULL `connection_id` (system / non-connection
 *    rows) stays visible.
 *  - {@link compileConnectionRowVisibility} — for the `connections` row itself.
 *  - {@link compileRunConnectionVisibility} — for a `runs` row: the row rule
 *    applied to the run's connection, soft-deleted connections included.
 *  - {@link connectionChangeVisibilitySql} — for a change-log row: the row rule
 *    applied to the connection, or the feed's connection, it names.
 *
 * Rule: a connection is visible when `visibility = 'org'` OR it is the
 * principal's own private connection (`created_by = principal`). A `null`
 * principal (headless / service) sees only org-visible connections. The FK
 * form also excludes soft-deleted connections, matching the recall/content
 * seams' two-step flow.
 */
import { compileResourceVisibility } from './resource-visibility';
import { type EntityReadRestrictions, linkedEventReadPolicySql, proposedChangeReadPolicySql } from './entity-read-policy';
import type { AuthzScope } from './scope';
import { aclConnectionIdSql } from './acl-observability';

/**
 * Recorded ownership for chat connections whose source permissions are unknown.
 * Agent ownership and workspace roles are not evidence of source access. The
 * runtime key is derived exactly as ACL sync derives it (including BYO slugs).
 * Parameters are bound SQL expressions supplied by the visibility compilers.
 */
export function ownedChatConnectionsSelectSql(orgParam: string, userParam: string): string {
  return `SELECT ${aclConnectionIdSql('c')} AS connection_id
    FROM public.connections c
    WHERE c.organization_id = ${orgParam}
      AND c.deleted_at IS NULL
      AND c.credential_mode IS NOT NULL
      AND c.created_by = ${userParam}`;
}

/** Quote a value as a SQL string literal (single-quote doubling). */
export function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Inline a fragment's bound `$n` text values, for tagged templates that cannot
 * bind them. One pass, so a `$n` inside an inlined value is never substituted again.
 */
export function inlineSqlParams(sql: string, params: readonly unknown[]): string {
  return sql.replace(/\$(\d+)/g, (_placeholder, index: string) => {
    const value = params[Number(index) - 1];
    if (value === null) return 'NULL';
    if (typeof value !== 'string') throw new Error('Access predicates inline text values only.');
    return sqlLiteral(value);
  });
}

function connectionVisibilityPredicate(tableAlias: string, principalSql: string | null): string {
  return `(${tableAlias}.visibility = 'org'${principalSql === null ? '' : ` OR ${tableAlias}.created_by = ${principalSql}`})`;
}

/** Column names must be static server-owned identifiers, never request values. */
export function compileConnectionColumnVisibility(tableAlias: string, principalColumn: string): string {
  return `AND ${connectionVisibilityPredicate(tableAlias, principalColumn)}`;
}

/**
 * Predicate for a table that references a connection via `connection_id`.
 * Binds two params from `baseParamIndex`: the org id and the principal.
 * Returns an `AND (...)` fragment (no leading space).
 */
export function compileConnectionFkVisibility(
  scope: AuthzScope,
  baseParamIndex: number,
  tableAlias: string
): { sql: string; params: Array<string | null> } {
  return {
    sql: connectionFkVisibilitySql(tableAlias, `$${baseParamIndex}::text`, `$${baseParamIndex + 1}::text`),
    params: [scope.organizationId, scope.principal],
  };
}

/** Trusted SQL expressions, including the row's organization in a cross-workspace inbox. */
export function connectionFkVisibilitySql(tableAlias: string, orgParam: string, userParam: string): string {
  return `AND (${tableAlias}.connection_id IS NULL OR ${tableAlias}.connection_id IN (
      SELECT vc.id FROM public.connections vc
      WHERE vc.organization_id = ${orgParam}
        AND vc.deleted_at IS NULL
        AND ${connectionVisibilityPredicate('vc', userParam)}
    ))`;
}

/**
 * Predicate for the `connections` row itself (its own metadata / operation
 * targets). Returns an `AND (...)` fragment (no leading space) of plain SQL
 * text: the principal is a server-derived user id (never client text) embedded
 * as an escaped literal, so the ONE predicate is usable both in positional
 * `sql.unsafe(query, params)` builders and inside tagged-template queries via
 * `sql.unsafe(fragment)` — no per-caller param-index bookkeeping to drift.
 */
export function compileConnectionRowVisibility(scope: AuthzScope, tableAlias: string): string {
  return `AND ${connectionVisibilityPredicate(tableAlias, scope.principal == null ? null : sqlLiteral(scope.principal))}`;
}

/**
 * Predicate for a `semantic_type = 'change'` row. The change log names a
 * connection or feed in `metadata`, not in `connection_id`, so such a row is
 * readable exactly when that connection is. Soft-deleted connections and feeds
 * stay in the lookup, so deleting one neither exposes a private connection's
 * history nor erases an org connection's. Every other change passes.
 * Owners and admins manage every connection, so their reads omit this.
 */
export function connectionChangeVisibilitySql(
  eventAlias: string,
  orgSql: string,
  principalSql: string,
): string {
  const metadata = `${eventAlias}.metadata`;
  const visibleConnection = `c.organization_id = ${orgSql} AND ${connectionVisibilityPredicate('c', principalSql)}`;
  const connectionIds = `SELECT c.id::text FROM public.connections c WHERE ${visibleConnection}`;
  const feedIds = `SELECT f.id::text FROM public.feeds f
        JOIN public.connections c ON c.id = f.connection_id WHERE ${visibleConnection}`;
  // Config and lifecycle rows name their subject; a deletion notice, its action.
  return `CASE CASE WHEN ${metadata}->>'category' IN ('config', 'lifecycle')
        THEN COALESCE(${metadata}->>'resource_kind', ${metadata}->>'entity_type')
        ELSE ${metadata}->>'action' END
      WHEN 'connection' THEN COALESCE(${metadata}->>'resource_id', ${metadata}->>'entity_id') IN (${connectionIds})
      WHEN 'feed' THEN COALESCE(${metadata}->>'resource_id', ${metadata}->>'entity_id') IN (${feedIds})
      WHEN 'connection_deleted' THEN ${metadata}->>'connection_id' IN (${connectionIds})
      WHEN 'feed_deleted' THEN ${metadata}->>'connection_id' IN (${connectionIds})
      ELSE TRUE END`;
}

/**
 * What an events read hides below owner/admin: workspace-identity audit rows
 * (member and invitation lifecycle) and changes to private connections. Both
 * are written as `change`, tested first so other rows cost no JSON read.
 */
export function workspaceHistoryVisibilitySql(
  eventAlias: string,
  orgSql: string,
  principalSql: string,
): string {
  return `(${eventAlias}.semantic_type <> 'change' OR (
        NOT (${eventAlias}.metadata ? '_lobu_workspace_audit')
        AND ${connectionChangeVisibilitySql(eventAlias, orgSql, principalSql)}))`;
}

/**
 * Access rules for one event a stored copy was made from: its connection, its
 * restricted resources and the caller's record read blocks. The alias needs
 * `connection_id`, `entity_ids`, `interaction_type` and `metadata`. `AND ...` SQL text with
 * server-derived values escaped.
 */
export function compileSourceEventVisibility(
  scope: AuthzScope,
  restrictions: EntityReadRestrictions,
  tableAlias: string,
): string {
  const params: unknown[] = [];
  const readBlocks = linkedEventReadPolicySql(restrictions, tableAlias, params);
  const connection = compileConnectionFkVisibility(scope, params.length + 1, tableAlias);
  params.push(...connection.params);
  const resource = compileResourceVisibility(scope, params.length + 1, tableAlias);
  params.push(...resource.params);
  return inlineSqlParams(`AND ${readBlocks} ${connection.sql} ${resource.sql}`, params);
}

/**
 * Predicate for reading a source live through a connection. The shared login
 * answers with rows that carry no per-reader permissions, so the read is judged
 * as an event the feed would store: the caller needs every restricted group the
 * feed or its connection is linked to, and a connection that syncs permissions
 * is refused unless the feed names its group. The connection's creator can
 * always read their own source. Aliases are trusted SQL.
 */
export function compileLiveSourceVisibility(scope: AuthzScope, connectionAlias: string, feedAlias?: string): string {
  const links = [connectionAlias, ...(feedAlias ? [feedAlias] : [])]
    .map((alias) => `COALESCE(${alias}.entity_ids, '{}'::bigint[])`).join(' || ');
  return `AND (${scope.principal == null ? 'FALSE' : `${connectionAlias}.created_by = ${sqlLiteral(scope.principal)}`}
    OR EXISTS (
      SELECT 1 FROM (SELECT ${connectionAlias}.id AS connection_id, ${links} AS entity_ids,
        'none' AS interaction_type, NULL::jsonb AS metadata) live
      WHERE TRUE ${inlineResourceVisibility(scope, 'live')}
    ))`;
}

function inlineResourceVisibility(scope: AuthzScope, tableAlias: string): string {
  const { sql, params } = compileResourceVisibility(scope, 1, tableAlias);
  return inlineSqlParams(sql, params);
}

/**
 * {@link proposedChangeReadPolicySql} on a `runs` alias as plain SQL. It decides the
 * content of the change only: the run stays listed, because an agent follows the
 * status of its own proposal by run id.
 */
export function compileProposedChangeVisibility(runAlias: string, restrictions: EntityReadRestrictions): string {
  const params: unknown[] = [];
  const readable = proposedChangeReadPolicySql(restrictions, runAlias, params);
  return inlineSqlParams(readable, params);
}

/**
 * Predicate for a `runs` row. A run that targets a connection carries that
 * connection's operation input and output (attachments included), so it is
 * readable exactly when the connection row is: the
 * {@link compileConnectionRowVisibility} rule, with no role bypass. An Automation run also
 * requires current read access to its source and produced events, under the
 * caller's agent/Automation read blocks too (`restrictions`; `[]` for a person).
 *
 * Unlike the FK form, a soft-deleted connection does not hide its runs:
 * deleting a connection neither exposes a private connection's history nor
 * erases an org connection's. Same plain-SQL `AND (...)` shape as the row form,
 * usable in tagged templates via `sql.unsafe(fragment)`.
 */
export function compileRunConnectionVisibility(
  scope: AuthzScope,
  runAlias: string,
  restrictions: EntityReadRestrictions,
): string {
  // Automation receipts duplicate extracted text. Check the run's indexed
  // inputs (including replays) and outputs (including inherited revisions).
  // Mixing permitted and denied documents must withhold the whole receipt.
  return `AND (${runAlias}.connection_id IS NULL OR ${runAlias}.connection_id IN (
      SELECT rc.id FROM public.connections rc
      WHERE rc.organization_id = ${sqlLiteral(scope.organizationId)}
        ${compileConnectionRowVisibility(scope, 'rc')}
    ))
    AND (${runAlias}.run_type IS DISTINCT FROM 'automation' OR NOT EXISTS (
      SELECT 1 FROM (
        SELECT src.connection_id, src.entity_ids, src.interaction_type, src.metadata
        FROM public.automation_run_events link
        JOIN public.events src ON src.id = link.event_id
        WHERE link.run_id = ${runAlias}.id AND src.organization_id = ${runAlias}.organization_id
        UNION ALL
        SELECT dest.connection_id, dest.entity_ids, dest.interaction_type, dest.metadata
        FROM public.events dest
        WHERE dest.run_id = ${runAlias}.id AND dest.organization_id = ${runAlias}.organization_id
          -- Bookkeeping about the run, not content it produced.
          AND dest.semantic_type NOT IN ('audit', 'correction')
      ) evidence
      WHERE (TRUE ${compileSourceEventVisibility(scope, restrictions, 'evidence')}) IS NOT TRUE
    ))`;
}
