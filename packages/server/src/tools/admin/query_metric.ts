/**
 * query_metric — run a governed declared or derived measure and return its rows.
 *
 * Prefer this over `query_sql` whenever an available measure answers the
 * question. Declared measures enforce their resolution, dedupe, segments, and
 * aggregation; derived measures execute their reusable, precomputed SQL grain.
 * Discover both with `list_metrics`.
 *
 * Thin wrapper over runMetric, which selects the local or backing connection.
 */

import { type Static, Type } from '@sinclair/typebox';
import type { Env } from '../../index';
import { sourceCallerClass } from '../../lib/source-admission';
import { runMetric } from '../../metrics/run-metric';
import { canReadWorkspaceIdentity, isAdminOrOwnerRole } from '../access-control';
import type { ToolContext } from '../registry';
import { authzScopeFromToolContext } from '../../authz/scope';
import { entityReadRestrictions } from '../../authz/entity-read-policy';
import { getDb } from '../../db/client';
import { withValidatedArgs } from '../validate-args';

export const QueryMetricSchema = Type.Object({
  entity_type: Type.String({
    description: 'Entity type slug exposing the measure (e.g. "company"). See list_metrics.',
  }),
  measure: Type.String({
    description: 'Available declared or derived measure name (e.g. "spend" or "net_worth_gbp").',
  }),
  by: Type.Optional(
    Type.Array(Type.String(), {
      description: 'Dimension names to group by (e.g. ["currency","month"]). Omit for a grand total per entity.',
    }),
  ),
  segment: Type.Optional(
    Type.String({ description: 'An extra declared segment (named population filter) to AND in.' }),
  ),
  entity_id: Type.Optional(
    Type.Number({ description: 'Restrict to a single entity (entities.id); omit for all entities of the type.' }),
  ),
});

async function queryMetricImpl(
  args: Static<typeof QueryMetricSchema>,
  _env: Env,
  ctx: ToolContext,
): Promise<{ rows: Record<string, unknown>[]; row_count: number }> {
  if (!ctx.organizationId) {
    throw new Error('query_metric requires a bound organization');
  }
  const rows = await runMetric({
    organizationId: ctx.organizationId,
    entityReadRestrictions: await entityReadRestrictions(getDb(), ctx),
    entityType: args.entity_type,
    measure: args.measure,
    by: args.by,
    segment: args.segment,
    entityId: args.entity_id,
    userId: authzScopeFromToolContext(ctx).principal,
    personalMemoryPrincipal: authzScopeFromToolContext(ctx).personalMemoryPrincipal,
    signal: ctx.abortSignal,
    callerClass: sourceCallerClass(ctx),
    reader: ctx,
    // Workspace-identity audit rows are owner/admin/system-only; ordinary
    // members must not move a declared metric by counting lifecycle events.
    excludeWorkspaceAudit: !canReadWorkspaceIdentity(ctx),
    // $member entity rows carry PII reserved by the manage_entity read
    // policy; ordinary members must not bypass it via a declared measure.
    excludeMemberEntities: !canReadWorkspaceIdentity(ctx),
    // A connection-backed type pushes down to its backing connection under the
    // same owner/admin bypass query_sql grants a derived record read.
    isAdmin: isAdminOrOwnerRole(ctx.memberRole),
  });
  return { rows, row_count: rows.length };
}

export const queryMetric = withValidatedArgs('query_metric', QueryMetricSchema, queryMetricImpl);
