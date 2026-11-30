import { getDb } from '../db/client';
import { automationArrivalSettleMs } from '../utils/window-utils';
import type { ToolContext } from '../tools/registry';
import { encodeExternalAutomationClaimOwner } from './external-claim-owner';
import { externalAutomationPredicate } from '../tools/admin/manage_automations/executors';
import { isAdminOrOwnerRole } from '../tools/access-control';

export type ExternalActivityCaller = Pick<ToolContext, 'userId' | 'agentId' | 'clientId'>;

/**
 * The creator a caller's external Automation work is scoped to. A signed-in
 * member below admin works only the external Automations they created; owners
 * and admins work the whole workspace, and a caller without a user (an agent
 * token) keeps the agent assignment filter instead. Null means no creator scope.
 */
export function externalWorkCreatorScope(caller: Pick<ToolContext, 'userId' | 'memberRole'>): string | null {
  return caller.userId && !isAdminOrOwnerRole(caller.memberRole) ? caller.userId : null;
}

/** Subscription discovery, not a per-client unread count or processing acknowledgment. */
export async function listExternalSourceSubscriptions(params: {
  organizationId: string; caller: ExternalActivityCaller; agentId?: string; limit: number;
}) {
  if (!params.caller.userId && !params.caller.agentId && !params.caller.clientId) return [];
  const sql = getDb();
  return sql<{ id: number; name: string; updated_at: string | Date }>`
    SELECT a.id, a.name, a.updated_at FROM automations a
    WHERE a.organization_id = ${params.organizationId} AND a.status = 'active'
      AND ${externalAutomationPredicate(sql, 'a')}
      ${params.agentId ? sql`AND a.managed_agent_id = ${params.agentId}` : sql``}
      ${params.caller.agentId ? sql`AND (a.managed_agent_id IS NULL OR a.managed_agent_id = ${params.caller.agentId})` : sql``}
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(a.triggers) trigger
        WHERE trigger->>'kind' = 'event' AND trigger->>'source' IS DISTINCT FROM 'workspace'
          AND trigger->>'capture' = 'references')
    ORDER BY a.id LIMIT ${params.limit}`;
}

/** Read current config + active runs only. Discovery never creates a run or renews a lease. */
export async function listExternalAutomationWork(params: {
  organizationId: string;
  caller: ExternalActivityCaller & Pick<ToolContext, 'memberRole'>;
  limit: number;
}) {
  const { caller, organizationId, limit } = params;
  if (!caller.userId && !caller.agentId && !caller.clientId) return [];
  const owner = encodeExternalAutomationClaimOwner(caller);
  const sql = getDb();
  const creator = externalWorkCreatorScope(caller);
  // A lease the caller already holds stays visible so it can be finished.
  const creatorFilter = creator
    ? sql`AND (a.created_by = ${creator} OR active.claimed_by = ${owner})` : sql``;
  const identityFilter = caller.agentId
    ? sql`AND (active.claimed_by = ${owner}
        OR (active.id IS NOT NULL AND (active.agent_id IS NULL OR active.agent_id = ${caller.agentId}))
        OR (active.id IS NULL AND (a.managed_agent_id IS NULL OR a.managed_agent_id = ${caller.agentId})))` : sql``;
  return sql<{
    id: number; name: string; next_run_at: string | Date | null;
    run_id: number | null; run_status: string | null;
    claimed_by: string | null; created_at: string | Date | null;
  }>`
    SELECT a.id, a.name, a.next_run_at,
           active.id AS run_id, active.status AS run_status,
           active.claimed_by, active.created_at
    FROM automations a
    LEFT JOIN LATERAL (
      SELECT r.id, r.status, r.claimed_by, r.created_at, r.expires_at,
             r.approved_input->'executor'->>'kind' AS executor_kind,
             r.approved_input->>'agent_id' AS agent_id
      FROM runs r
      WHERE r.automation_id = a.id AND r.run_type = 'automation'
        AND r.status IN ('pending', 'claimed', 'running')
        AND (r.expires_at IS NULL OR r.expires_at > CURRENT_TIMESTAMP)
      ORDER BY CASE WHEN r.status IN ('claimed', 'running') THEN 0 ELSE 1 END, r.id
      LIMIT 1
    ) active ON true
    WHERE a.organization_id = ${organizationId} AND a.status = 'active'
      -- An auto-paused Automation offers no work, not even a queued run.
      AND a.schedule_auto_paused_at IS NULL
      ${creatorFilter} ${identityFilter}
      AND (
        (active.executor_kind = 'external' AND active.status IN ('claimed', 'running') AND active.claimed_by = ${owner})
        OR (active.executor_kind = 'external' AND active.status = 'pending')
        OR (active.id IS NULL AND ${externalAutomationPredicate(sql, 'a')}
          AND a.next_window_start < CURRENT_TIMESTAMP - (${automationArrivalSettleMs()} * INTERVAL '1 millisecond')
          AND a.schedule IS NOT NULL
          AND a.next_run_at <= CURRENT_TIMESTAMP)
      )
    ORDER BY CASE WHEN active.claimed_by = ${owner} THEN 0 ELSE 1 END,
             a.next_run_at ASC NULLS LAST, a.id
    LIMIT ${limit}
  `;
}
