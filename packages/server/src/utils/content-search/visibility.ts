/**
 * Visibility and org-scope WHERE clause helpers:
 * buildOrgScopeWhere, buildConnectionVisibilityClause, buildExcludeAutomationClause,
 * buildAnalyzedByAutomationClause, buildProducedByAutomationClause.
 */

import { compileConnectionFkVisibility, workspaceHistoryVisibilitySql } from '../../authz/connection-visibility';
import { type EntityReadRestrictions, eventReadPolicySql, feedbackReadSql } from '../../authz/entity-read-policy';
import { compileResourceVisibility } from '../../authz/resource-visibility';
import type { AuthzScope } from '../../authz/scope';
import { validateNumericId } from '../sql-validation';

/**
 * The caller's agent/Automation record read blocks as an `AND ...` fragment on
 * `tableAlias` (see {@link eventReadPolicySql}): an event linked to a record the
 * caller may not read is withheld. Humans resolve to no restrictions, which
 * compiles to nothing. `predicate(alias)` compiles the same check for another
 * events alias against the same bound parameter, for the thread walk.
 *
 * Every content read takes the restrictions as a required input, so a new read
 * path cannot skip them by omission; a missing value throws.
 */
export function buildEventReadPolicyClause(
  restrictions: EntityReadRestrictions,
  baseParamIndex: number,
  tableAlias = 'f'
): { sql: string; params: string[]; predicate: (alias: string) => string } {
  if (!Array.isArray(restrictions)) {
    throw new Error('Content reads require the caller\'s entity read restrictions.');
  }
  // eventReadPolicySql binds the restrictions as one JSON text at the next slot
  // of the array it is handed, so a prefix of baseParamIndex - 1 slots puts
  // every alias on the same parameter.
  const compile = (alias: string) => {
    const slots: unknown[] = new Array(baseParamIndex - 1);
    const sql = eventReadPolicySql(restrictions, alias, slots);
    return { sql, params: slots.slice(baseParamIndex - 1) as string[] };
  };
  const own = compile(tableAlias);
  return {
    sql: own.sql === 'TRUE' ? '' : ` AND ${own.sql}`,
    params: own.params,
    predicate: (alias) => compile(alias).sql,
  };
}

/**
 * Exclude content already analyzed by any run of an automation. The id is bound as
 * a query parameter; `validateNumericId` is the belt to that suspenders.
 *
 * Returns empty strings/arrays when no filter is applied.
 */
export function buildExcludeAutomationClause(
  excludeAutomationId: number | undefined,
  baseParamIndex: number
): { sql: string; params: unknown[] } {
  if (excludeAutomationId === undefined) return { sql: '', params: [] };
  const validated = validateNumericId(excludeAutomationId, 'exclude_automation_id');
  return {
    sql: ` AND NOT EXISTS (
    SELECT 1 FROM automation_run_events exc_iwe
    WHERE exc_iwe.event_id = f.id AND exc_iwe.automation_id = $${baseParamIndex}::bigint
  )`,
    params: [validated],
  };
}

/**
 * Restrict to events an Automation ANALYZED — rows linked to one of its runs in
 * `automation_run_events`. The opposite direction to
 * {@link buildProducedByAutomationClause}.
 *
 * Shared by the two builders that had each dropped it: the chronological list
 * path applied it only inside its classification-filter branch, and the search
 * path never applied it at all. (The score and include-superseded builders
 * bind their own equivalent EXISTS.) A dropped filter is worse than a rejected
 * one: the request returns 200 with the org's ENTIRE activity stream, which
 * looks plausible — an unqualified `?automation=<id>` drill lands on the
 * standard list branch, so that drill was unscoped for exactly this reason.
 */
export function buildAnalyzedByAutomationClause(
  analyzedByAutomationId: number | undefined,
  baseParamIndex: number
): { sql: string; params: unknown[] } {
  if (analyzedByAutomationId === undefined) return { sql: '', params: [] };
  const validated = validateNumericId(analyzedByAutomationId, 'analyzed_by_automation_id');
  return {
    sql: ` AND EXISTS (
    SELECT 1 FROM automation_run_events ana_iwe
    WHERE ana_iwe.event_id = f.id AND ana_iwe.automation_id = $${baseParamIndex}::bigint
  )`,
    params: [validated],
  };
}

/**
 * Restrict to events an Automation PRODUCED (`events.automation_id`).
 *
 * All four `read_knowledge` builders must call it: a filter added to only some
 * is worse than one added to none, since the same scope would then return
 * different rows depending on whether a search term was typed.
 *
 * A column equality, NOT an EXISTS over `automation_run_events` — that table
 * records what an Automation READ. Backed by idx_events_automation_produced.
 */
export function buildProducedByAutomationClause(
  producedByAutomationId: number | undefined,
  baseParamIndex: number
): { sql: string; params: unknown[] } {
  if (producedByAutomationId === undefined) return { sql: '', params: [] };
  const validated = validateNumericId(producedByAutomationId, 'produced_by_automation_id');
  return {
    sql: ` AND f.automation_id = $${baseParamIndex}::bigint`,
    params: [validated],
  };
}

export interface OrgScopeWhere {
  /** `AND ...` fragment for a WHERE body, or '' when no scoping applies. */
  sql: string;
  params: Array<string | number | null>;
}

/**
 * Build the workspace-scoping WHERE clause: an event is in scope when it is
 * owned by the caller's organization (`f.organization_id`), for org-wide and
 * entity-scoped reads alike. Returns an empty fragment only when the caller
 * names no organization.
 * Assumes the query has `f` aliasing events.
 */
export function buildOrgScopeWhere(options: {
  organization_id?: string;
  baseParamIndex: number;
}): OrgScopeWhere {
  if (!options.organization_id) {
    return { sql: '', params: [] };
  }
  return {
    sql: `AND f.organization_id = $${options.baseParamIndex}::text`,
    params: [options.organization_id],
  };
}

/**
 * Build a connection-visibility WHERE clause that lives inline alongside the
 * other content filters, so the list and count queries don't need a separate
 * "which connection ids may I see?" round trip.
 *
 * Semantics (must match `getContent`'s legacy two-step flow):
 *  - Authed user: connections with `visibility='org' OR created_by = $userId`.
 *  - Unauthed:    connections with `visibility='org'`.
 *  - Soft-deleted connections (`deleted_at IS NOT NULL`) are excluded.
 *  - Events with `connection_id IS NULL` (system / non-connection events)
 *    are visible in both authed and unauthed cases.
 *
 * Returns an empty fragment when no scope is requested (callers like the
 * automation-mode path that already select by other constraints).
 *
 * Thin adapter over the one connection-visibility compiler (M1): builds an
 * {@link AuthzScope} from this seam's legacy `{ organizationId, userId }` shape
 * and defers the predicate to {@link compileConnectionFkVisibility}, so the rule
 * lives in exactly one place.
 */
export function buildConnectionVisibilityClause(
  options: {
    organizationId?: string;
    userId?: string | null;
    personalMemoryPrincipal?: string | null;
    /** Below owner/admin: also apply {@link workspaceHistoryVisibilitySql}. */
    excludeWorkspaceAudit?: boolean;
    baseParamIndex: number;
  },
  tableAlias: string = 'f'
): { sql: string; params: Array<string | number | null> } {
  if (!options.organizationId) return { sql: '', params: [] };

  const scope: AuthzScope = {
    organizationId: options.organizationId,
    principal: options.userId ?? null,
    personalMemoryPrincipal: options.personalMemoryPrincipal ?? null,
  };
  // Compose the two read gates: per-connection visibility AND per-resource
  // membership (the latter only constrains ACL-enforced connections). Resource
  // visibility binds its own params AFTER the connection-visibility params, so a
  // single returned `{ sql, params }` keeps every caller's `$N` indexing intact.
  const conn = compileConnectionFkVisibility(scope, options.baseParamIndex, tableAlias);
  const resource = compileResourceVisibility(
    scope,
    options.baseParamIndex + conn.params.length,
    tableAlias,
  );
  const history = options.excludeWorkspaceAudit
    ? ` AND ${workspaceHistoryVisibilitySql(tableAlias, `$${options.baseParamIndex}::text`, `$${options.baseParamIndex + 1}::text`)}`
    : '';
  const feedback = feedbackReadSql(tableAlias, `$${options.baseParamIndex + 1}::text`);
  return {
    sql: `${conn.sql} ${resource.sql}${history} AND ${feedback}`,
    params: [...conn.params, ...resource.params],
  };
}
