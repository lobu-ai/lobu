/**
 * release_window: an external client gives back a window it could not process.
 *
 * The explicit form of letting a lease expire. The run fails with the client's
 * reason and counts as one failure; the arrival mark and the schedule cursor
 * stay put, and work the schedule would not offer again is queued again, so
 * another client can take it at once. Without it a client that cannot
 * do the work has only two moves: wait in silence, or complete the window and
 * lose its input.
 */

import type { AutomationReleaseWindowResult } from '@lobu/core/contracts/tools/manage-automations';
import { getErrorMessage } from '@lobu/core';
import { assertNotReleasedByOwner } from '../../../automations/external-activity';
import { encodeExternalAutomationClaimOwner } from '../../../automations/external-claim-owner';
import { recordAutomationRunFailure } from '../../../automations/scheduled-failure-policy';
import { getDb } from '../../../db/client';
import type { Env } from '../../../index';
import { claimPendingAutomationRun, REQUEUED_FROM_RUN_KEY, requeueReleasedAutomationRun } from '../../../runs/queue-service';
import { classifyRunOutcome, RELEASED_RUN_ERROR_PREFIX } from '../../../runs/run-outcome';
import { AUTOMATION_RUN_TYPE } from '../../../runs/run-types.js';
import { ToolUserError } from '../../../utils/errors';
import { verifyWindowToken } from '../../../utils/jwt';
import type { ToolContext } from '../../registry';
import type { ManageAutomationsArgs } from '../manage_automations';
import { DEFAULT_LEASE_SECONDS } from './claim-next-window';
import { isExternallyExecutedRun } from './executors';
import { requireAutomationAccess, requireExplanation } from './shared';

export async function handleReleaseWindow(
  args: ManageAutomationsArgs,
  env: Env,
  ctx: ToolContext
): Promise<AutomationReleaseWindowResult> {
  const automationId = Number(args.automation_id);
  const runId = Number(args.run_id);
  if (!Number.isSafeInteger(automationId) || automationId < 1) {
    throw new ToolUserError('automation_id is required for release_window.', 400);
  }
  if (!Number.isSafeInteger(runId) || runId < 1) {
    throw new ToolUserError('run_id is required for release_window.', 400);
  }
  if (!args.window_token) {
    throw new ToolUserError('window_token is required for release_window.', 400);
  }
  const reason = requireExplanation(args.reason, 'reason');
  const token = await verifyWindowToken(args.window_token, env).catch((error) => {
    throw new ToolUserError(`Invalid window_token: ${getErrorMessage(error)}.`, 400);
  });

  const sql = getDb();
  await requireAutomationAccess(sql, [String(automationId)], ctx, 'write');
  if (Number(token.automation_id) !== automationId || token.run_id !== runId) {
    throw new ToolUserError(`window_token does not belong to Automation run ${runId}.`, 409);
  }

  const owner = encodeExternalAutomationClaimOwner(ctx, 'release_window');
  const receipt: AutomationReleaseWindowResult = {
    action: 'release_window',
    automation_id: String(automationId),
    run_id: runId,
    status: 'released',
  };

  return sql.begin(async (tx) => {
    // Automation before run, the order every claim and completion locks in.
    await tx`
      SELECT id FROM automations
      WHERE id = ${automationId} AND organization_id = ${ctx.organizationId}
      FOR UPDATE
    `;
    const [run] = await tx<{
      status: string;
      claimed_by: string | null;
      expires_at: string | Date | null;
      released: boolean;
      requeued: boolean;
      approved_input: Record<string, unknown> | null;
    }>`
      SELECT status, claimed_by, expires_at, approved_input,
             COALESCE(run_metadata ? 'released_at', false) AS released,
             COALESCE(run_metadata ? ${REQUEUED_FROM_RUN_KEY}, false) AS requeued
      FROM runs
      WHERE id = ${runId}
        AND organization_id = ${ctx.organizationId}
        AND automation_id = ${automationId}
        AND run_type = ${AUTOMATION_RUN_TYPE}
      FOR UPDATE
    `;
    if (!run) throw new ToolUserError(`Automation run ${runId} not found.`, 404);
    const approvedInput = run.approved_input ?? {};
    if (!isExternallyExecutedRun(approvedInput)) {
      throw new ToolUserError(
        `Automation run ${runId} executes through Lobu and cannot be released by an external client.`,
        409
      );
    }
    if (run.status === 'failed' && run.released && run.claimed_by === owner) return receipt;

    if (run.status === 'pending') {
      // A triggered run is completed without a separate claim, so it is
      // released the same way: claimed and failed in one transaction. It gets
      // the lease a claim would have had, so its releaser waits just as long.
      if (run.requeued) await assertNotReleasedByOwner(tx, automationId, owner);
      const agentId = approvedInput.agent_id;
      if (ctx.agentId && agentId && agentId !== ctx.agentId) {
        throw new ToolUserError('This external Automation belongs to another agent.', 403);
      }
      const claimed = await claimPendingAutomationRun(tx, {
        runId,
        automationId,
        claimedBy: owner,
        status: 'running',
        expiresAt: new Date(Date.now() + DEFAULT_LEASE_SECONDS * 1000),
      });
      if (!claimed) {
        throw new ToolUserError(
          `Automation run ${runId} could not be claimed; retry after the active run clears.`,
          409
        );
      }
    } else if (run.status !== 'running' && run.status !== 'claimed') {
      throw new ToolUserError(`Automation run ${runId} has already finished.`, 409);
    } else if (run.claimed_by !== owner) {
      throw new ToolUserError(`Automation run ${runId} is claimed by another caller.`, 409);
    } else if (run.expires_at != null) {
      const leaseExpiresAt = new Date(run.expires_at);
      if (token.lease_expires_at !== leaseExpiresAt.toISOString()) {
        throw new ToolUserError('window_token does not own the current Automation lease.', 409);
      }
      if (leaseExpiresAt.getTime() <= Date.now()) {
        throw new ToolUserError('Automation window lease has expired.', 409);
      }
    }

    // `claimed_by` and `expires_at` stay: they tell who waits, and until when
    // (releasedByOwnerPredicate).
    const errorMessage = `${RELEASED_RUN_ERROR_PREFIX}${reason}`;
    await tx`
      UPDATE runs
      SET status = 'failed',
          outcome = ${classifyRunOutcome({ status: 'failed', errorMessage })},
          completed_at = current_timestamp,
          error_message = ${errorMessage},
          run_metadata = COALESCE(run_metadata, '{}'::jsonb)
            || jsonb_build_object('released_at', current_timestamp)
      WHERE id = ${runId}
    `;
    await recordAutomationRunFailure(tx, automationId, {
      dispatchSource: approvedInput.dispatch_source as string | undefined,
      // An event run carries no executor when the lane was inferred.
      executorKind: 'external',
    });
    await requeueReleasedAutomationRun(tx, runId);
    return receipt;
  });
}
