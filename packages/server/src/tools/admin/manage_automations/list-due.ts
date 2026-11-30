import type { AutomationListDueResult } from '@lobu/core/contracts/tools/manage-automations';
import { listExternalAutomationWork } from '../../../automations/external-activity';
import { getDb } from '../../../db/client';
import { canWriteOrg } from '../../../utils/organization-access';
import type { ToolContext } from '../../registry';
import type { ManageAutomationsArgs } from '../manage_automations';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

/**
 * External Automation work due for the authenticated caller. A read: it never
 * creates a run or renews a lease. Completing the claimed window is what
 * removes an item, not an acknowledgement. Claiming and completing a window
 * are workspace writes, so a caller without write access (a member below
 * admin) has no due work.
 */
export async function handleListDue(
  args: ManageAutomationsArgs,
  ctx: ToolContext
): Promise<AutomationListDueResult> {
  if (!(await canWriteOrg(getDb(), ctx))) return { action: 'list_due', due: [] };
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(args.limit ?? DEFAULT_LIMIT)));
  const work = await listExternalAutomationWork({
    organizationId: ctx.organizationId,
    caller: { userId: ctx.userId, agentId: ctx.agentId, clientId: ctx.clientId },
    limit,
  });
  return {
    action: 'list_due',
    due: work.map((entry) => {
      const claimed = entry.run_status === 'running' || entry.run_status === 'claimed';
      const runId = entry.run_id == null ? undefined : Number(entry.run_id);
      const at = entry.created_at ?? entry.next_run_at;
      return {
        automation_id: Number(entry.id),
        name: entry.name,
        state: claimed ? 'claimed_by_you' : 'due',
        ...(runId != null ? { run_id: runId } : {}),
        due_at: at instanceof Date ? at.toISOString() : new Date(String(at)).toISOString(),
        next_action: {
          method: 'automations.claimNextWindow',
          input: { automation_id: String(entry.id), ...(claimed && runId != null ? { run_id: runId } : {}) },
        },
      };
    }),
  };
}
