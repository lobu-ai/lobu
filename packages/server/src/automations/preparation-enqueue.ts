import type { DbClient } from '../db/client';
import { AUTOMATION_PREPARATION_TASK } from '../scheduled/task-definitions';
import { enqueueAutomationTask } from './enqueue-task';
import type { AutomationScriptTaskPayload } from './script-enqueue';

/** Commit preparation with its parent run; no agent is admitted until it succeeds. */
export async function enqueueAutomationPreparation(
  tx: DbClient,
  payload: AutomationScriptTaskPayload,
): Promise<void> {
  const taskRunId = await enqueueAutomationTask(
    tx, AUTOMATION_PREPARATION_TASK, `${AUTOMATION_PREPARATION_TASK}:${payload.sourceRunId}`, payload,
  );
  await tx`
    UPDATE runs SET run_metadata = COALESCE(run_metadata, '{}'::jsonb) ||
      ${tx.json({ preparation_task_run_id: taskRunId })}::jsonb
    WHERE id = ${payload.sourceRunId} AND organization_id = ${payload.organizationId}
      AND automation_id = ${payload.automationId}
  `;
}
