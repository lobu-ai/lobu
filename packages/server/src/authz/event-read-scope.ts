/**
 * Which stored event rows a caller may read, as one value and one predicate.
 *
 * {@link EventReadScope} carries every read rule read_knowledge applies: the
 * organization, private connections and restricted resources, the caller's
 * agent/Automation read blocks, workspace-identity audit rows, and the
 * operational trail. All fields are required, so a new read path has to state
 * each rule instead of dropping one by omission. Feedback on an Automation run
 * needs no field: only its author reads it here (`feedbackReadSql`).
 *
 * Discovery filters (corrections, future-dated rows, internal ops, recall
 * bookkeeping) are not access rules and stay with the reader that wants them.
 */
import type { DbClient } from '../db/client';
import { canReadWorkspaceIdentity, isPublicReader } from '../tools/access-control';
import type { ToolContext } from '../tools/registry';
import { operationalTrailExclusionSql } from '../utils/content-search/sql-fragments';
import { buildConnectionVisibilityClause } from '../utils/content-search/visibility';
import { inlineSqlParams } from './connection-visibility';
import { type EntityReadRestrictions, entityReadRestrictions, eventReadPolicySql } from './entity-read-policy';
import { type AuthzScope, authzScopeFromToolContext, headlessScope } from './scope';

export interface EventReadScope {
  /** The organization, and whose private connections and restricted resources may be read. */
  scope: AuthzScope;
  /** The caller's agent/Automation record read blocks. */
  restrictions: EntityReadRestrictions;
  /** Below owner/admin: hide the workspace history of {@link workspaceHistoryVisibilitySql}. */
  excludeWorkspaceAudit: boolean;
  /** Outside the workspace: hide operation cards, approvals and notifications. */
  excludeOperationalTrail: boolean;
}

export async function eventReadScopeFromToolContext(sql: DbClient, ctx: ToolContext): Promise<EventReadScope> {
  return {
    scope: authzScopeFromToolContext(ctx),
    // Agent policy only: a signed-out visitor has no userId and would otherwise
    // be classified as an agent.
    restrictions: ctx.agentId || ctx.actingAutomationId ? await entityReadRestrictions(sql, ctx) : [],
    excludeWorkspaceAudit: !canReadWorkspaceIdentity(ctx),
    excludeOperationalTrail: isPublicReader(ctx),
  };
}

/** What a public workspace shows a signed-out visitor, for surfaces with no caller context. */
export function anonymousEventReadScope(organizationId: string): EventReadScope {
  return {
    scope: headlessScope(organizationId),
    restrictions: [],
    excludeWorkspaceAudit: true,
    excludeOperationalTrail: true,
  };
}

/**
 * `AND …` predicates on an events alias (trusted SQL only), binding their
 * values onto `params`. Includes the organization, so callers need no copy.
 */
export function eventReadSql(read: EventReadScope, alias: string, params: unknown[]): string {
  params.push(read.scope.organizationId);
  const clauses = [`${alias}.organization_id = $${params.length}::text`];
  if (read.excludeOperationalTrail) clauses.push(operationalTrailExclusionSql(alias));
  clauses.push(eventReadPolicySql(read.restrictions, alias, params));
  const visibility = buildConnectionVisibilityClause({
    organizationId: read.scope.organizationId,
    userId: read.scope.principal,
    personalMemoryPrincipal: read.scope.personalMemoryPrincipal,
    excludeWorkspaceAudit: read.excludeWorkspaceAudit,
    baseParamIndex: params.length + 1,
  }, alias);
  params.push(...visibility.params);
  return `${clauses.map((clause) => `AND ${clause}`).join('\n      ')}
      ${visibility.sql}`;
}

/**
 * {@link eventReadSql} with its server-derived values escaped into the SQL, for
 * tagged-template queries (`sql.unsafe(fragment)`) that cannot bind `$n`.
 */
export function eventReadSqlLiteral(read: EventReadScope, alias: string): string {
  const params: unknown[] = [];
  const fragment = eventReadSql(read, alias, params);
  return inlineSqlParams(fragment, params);
}

/**
 * {@link eventReadSqlLiteral} for the event total of a connection or feed. Owners
 * and admins manage every connection, so they get the full total, also of a
 * private connection whose events they cannot open. An agent with record read
 * blocks never does, whoever it acts for.
 */
export function managedEventCountSqlLiteral(read: EventReadScope, alias: string, isAdmin: boolean): string {
  return isAdmin && read.restrictions.length === 0 ? '' : eventReadSqlLiteral(read, alias);
}
