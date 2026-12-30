import type { DbClient } from '../db/client';
import { enqueueTasksInTransaction } from '../scheduled/task-scheduler';

/**
 * Queue one follow-up task of an Automation run on `tx` and return its run id.
 * Import-light on purpose: the queueing end must not pull in the sandbox executor.
 */
export async function enqueueAutomationTask(
  tx: DbClient,
  name: string,
  idempotencyKey: string,
  payload: { organizationId: string; automationId: number; sourceRunId: number },
): Promise<number> {
  const taskRunIds = await enqueueTasksInTransaction(tx, [{
    name,
    payload,
    opts: {
      idempotencyKey,
      maxAttempts: 3,
      organizationId: payload.organizationId,
      automationId: payload.automationId,
      parentRunId: payload.sourceRunId,
    },
  }]);
  // enqueueTasksInTransaction throws when a requested key has no row.
  return taskRunIds.get(idempotencyKey) as number;
}
