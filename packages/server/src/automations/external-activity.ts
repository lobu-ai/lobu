import { type DbClient, getDb } from '../db/client';
import { ToolUserError } from '../utils/errors';
import { canWriteOrg } from '../utils/organization-access';
import { automationArrivalSettleMs } from '../utils/window-utils';
import type { ToolContext } from '../tools/registry';
import { encodeExternalAutomationClaimOwner } from './external-claim-owner';
import { REQUEUED_FROM_RUN_KEY } from '../runs/queue-service';
import { externalAutomationPredicate } from '../tools/admin/manage_automations/executors';

export type ExternalActivityCaller = Pick<ToolContext, 'userId' | 'agentId' | 'clientId'>;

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

/**
 * True while `owner` waits out a lease it released: the window is due again, but
 * for other clients first. Handing it straight back would let one client burn
 * through the failure limit in seconds. Every release counts a failure and any
 * success resets the count, so the zero check skips the runs lookup for healthy
 * Automations. `alias` is a trusted table alias supplied by the caller.
 */
export function releasedByOwnerPredicate(sql: DbClient, alias: string, owner: string) {
  const row = sql.unsafe(alias);
  return sql`(${row}.consecutive_scheduled_failures > 0 AND EXISTS (
    SELECT 1 FROM runs released
    WHERE released.automation_id = ${row}.id AND released.run_type = 'automation'
      AND released.status = 'failed' AND released.claimed_by = ${owner}
      AND released.expires_at > CURRENT_TIMESTAMP
      AND released.run_metadata ? 'released_at'))`;
}

/** Refuse work its own releaser is still waiting out; see `releasedByOwnerPredicate`. */
export async function assertNotReleasedByOwner(sql: DbClient, automationId: number, owner: string): Promise<void> {
  const [cooling] = await sql`
    SELECT 1 FROM automations a
    WHERE a.id = ${automationId} AND ${releasedByOwnerPredicate(sql, 'a', owner)}
  `;
  if (!cooling) return;
  throw new ToolUserError(
    `You released Automation ${automationId}'s window. Another client can claim it now; ` +
      'you can claim it again once the lease you released would have expired.',
    409
  );
}

/** Read current config + active runs only. Discovery never creates a run or renews a lease. */
export async function listExternalAutomationWork(params: {
  organizationId: string;
  caller: ExternalActivityCaller;
  limit: number;
  /** Leave out work the caller already holds a claim on. */
  excludeOwnClaims?: boolean;
}) {
  const { caller, organizationId, limit, excludeOwnClaims = false } = params;
  if (!caller.userId && !caller.agentId && !caller.clientId) return [];
  const owner = encodeExternalAutomationClaimOwner(caller);
  const sql = getDb();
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
             COALESCE(r.run_metadata ? ${REQUEUED_FROM_RUN_KEY}, false) AS requeued,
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
      ${identityFilter}
      AND (
        (${!excludeOwnClaims} AND active.executor_kind = 'external' AND active.status IN ('claimed', 'running') AND active.claimed_by = ${owner})
        OR (active.executor_kind = 'external' AND active.status = 'pending'
          AND NOT (active.requeued AND ${releasedByOwnerPredicate(sql, 'a', owner)}))
        OR (active.id IS NULL AND ${externalAutomationPredicate(sql, 'a')}
          AND a.next_window_start < CURRENT_TIMESTAMP - (${automationArrivalSettleMs()} * INTERVAL '1 millisecond')
          AND a.schedule IS NOT NULL
          AND a.next_run_at <= CURRENT_TIMESTAMP
          AND NOT ${releasedByOwnerPredicate(sql, 'a', owner)})
      )
    ORDER BY CASE WHEN active.claimed_by = ${owner} THEN 0 ELSE 1 END,
             a.next_run_at ASC NULLS LAST, a.id
    LIMIT ${limit}
  `;
}

/**
 * External Automation work due for the authenticated caller. Claiming and
 * completing a window are workspace writes, so a caller without write access
 * (a member below admin) has no due work. `automations.listDue` and the
 * tool-result attention both read this, so they never disagree; attention
 * leaves out work the caller already claimed, before the limit applies.
 */
export async function listDueExternalWork(
  ctx: ToolContext,
  options: { limit: number; excludeOwnClaims?: boolean },
) {
  if (!(await canWriteOrg(getDb(), ctx))) return [];
  return listExternalAutomationWork({
    organizationId: ctx.organizationId,
    caller: { userId: ctx.userId, agentId: ctx.agentId, clientId: ctx.clientId },
    ...options,
  });
}
