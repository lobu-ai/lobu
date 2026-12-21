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
 *  - {@link compileConnectionFkVisibilityLiteral} — the same FK predicate with
 *    server-derived values escaped into the SQL, for tagged-template queries
 *    with no `$n` param list.
 *  - {@link compileConnectionRowVisibility} — for the `connections` row itself.
 *  - {@link compileRunConnectionVisibility} — for a `runs` row: the row rule
 *    applied to the run's connection, soft-deleted connections included.
 *
 * Rule: a connection is visible when `visibility = 'org'` OR it is the
 * principal's own private connection (`created_by = principal`). A `null`
 * principal (headless / service) sees only org-visible connections. The FK
 * form also excludes soft-deleted connections, matching the recall/content
 * seams' two-step flow.
 */
import { resourceVisibilitySql } from './resource-visibility';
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
function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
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
function connectionFkVisibilitySql(
  tableAlias: string,
  orgSql: string,
  principalSql: string | null,
): string {
  return `AND (${tableAlias}.connection_id IS NULL OR ${tableAlias}.connection_id IN (
      SELECT vc.id FROM public.connections vc
      WHERE vc.organization_id = ${orgSql}
        AND vc.deleted_at IS NULL
        AND ${connectionVisibilityPredicate('vc', principalSql)}
    ))`;
}

export function compileConnectionFkVisibility(
  scope: AuthzScope,
  baseParamIndex: number,
  tableAlias: string
): { sql: string; params: Array<string | null> } {
  const orgParam = `$${baseParamIndex}::text`;
  const userParam = `$${baseParamIndex + 1}::text`;
  return {
    sql: connectionFkVisibilitySql(tableAlias, orgParam, userParam),
    params: [scope.organizationId, scope.principal],
  };
}

/**
 * The same FK predicate, with the org id and principal escaped into the SQL.
 * For tagged-template queries (`sql.unsafe(fragment)`) where `$n` placeholders
 * have no parameter list to bind against.
 */
export function compileConnectionFkVisibilityLiteral(scope: AuthzScope, tableAlias: string): string {
  return connectionFkVisibilitySql(
    tableAlias,
    sqlLiteral(scope.organizationId),
    scope.principal == null ? null : sqlLiteral(scope.principal),
  );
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
 * Predicate for a `runs` row. A run that targets a connection carries that
 * connection's operation input and output (attachments included), so it is
 * readable exactly when the connection row is: the
 * {@link compileConnectionRowVisibility} rule, with no role bypass. An Automation run also
 * requires current read access to its source and produced events.
 *
 * Unlike the FK form, a soft-deleted connection does not hide its runs:
 * deleting a connection neither exposes a private connection's history nor
 * erases an org connection's. Same plain-SQL `AND (...)` shape as the row form,
 * usable in tagged templates via `sql.unsafe(fragment)`.
 */
export function compileRunConnectionVisibility(scope: AuthzScope, runAlias: string): string {
  const resources = resourceVisibilitySql(
    'evidence',
    sqlLiteral(scope.organizationId),
    scope.principal == null ? 'NULL::text' : sqlLiteral(scope.principal),
    scope.personalMemoryPrincipal == null ? 'NULL::text' : sqlLiteral(scope.personalMemoryPrincipal),
  );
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
        SELECT src.connection_id, src.entity_ids, src.interaction_type
        FROM public.automation_run_events link
        JOIN public.events src ON src.id = link.event_id
        WHERE link.run_id = ${runAlias}.id AND src.organization_id = ${runAlias}.organization_id
        UNION ALL
        SELECT dest.connection_id, dest.entity_ids, dest.interaction_type
        FROM public.events dest
        WHERE dest.run_id = ${runAlias}.id AND dest.organization_id = ${runAlias}.organization_id
      ) evidence
      WHERE (TRUE ${compileConnectionFkVisibilityLiteral(scope, 'evidence')} ${resources}) IS NOT TRUE
    ))`;
}
