/**
 * Trigger and reaction script action handlers for manage_automations:
 *   trigger, set_reaction_script
 */

import { assertAutomationModuleConfiguration } from "../../../automations/preparation";
import { transform } from "esbuild";
import { getDb, type DbClient } from "../../../db/client";
import type { Env } from "../../../index";
import { isLobuGatewayRunning } from "../../../lobu/gateway";
import { planExternalRecoveryWindow } from "../../../runs/queue-service";
import { ToolUserError } from "../../../utils/errors";
import logger from "../../../utils/logger";
import { stableJson } from "../../../utils/insert-event";
import {
  dispatchPendingAutomationRuns,
  enqueueAutomationRunForAutomationInTransaction,
  getAutomationRunInfo,
  parseAutomationRunPayload,
} from "../../../automations/automation";
import {
  compileReactionScript,
  extractReactionInputSchema,
  inspectAutomationScriptExports,
} from "../../../automations/reaction-executor";
import { assertAutomationInstructions } from "../../../automations/triggers";
import type {
  AutomationTrigger,
  AutomationTriggerExecution,
  AutomationTriggerResult,
} from "@lobu/core/contracts/tools/manage-automations";
import type { ToolContext } from "../../registry";
import { insertToolConfigChange } from "../helpers/config-audit";
import { assertAutomationConfigVersionsUnchanged } from "./config-state";
import type { ManageAutomationsArgs } from "../manage_automations";
import {
  autoPausedAutomationError,
  encodeExternalAutomationClaimOwner,
  expireExternalClaims,
  isExternalAutomationClaimOwner,
} from "./claim-next-window";
import { externalAutomationPredicate, resolveAutomationExecutor } from "./executors";
import { isHumanDecision } from "../../../auth/direct-user-context";
import { resetScheduledFailureState } from "../../../automations/scheduled-failure-policy";
import { advanceAutomationSchedule } from "../../../automations/schedule-cursor";

async function loadTriggerExecution(
  sql: DbClient,
  runId: number,
  automationId: number,
  automationIdString: string,
  ctx: ToolContext,
): Promise<{
  execution: AutomationTriggerExecution;
  shouldDispatch: boolean;
  requiresGateway: boolean;
}> {
  const [run] = await sql<{
    approved_input: unknown;
    status: string;
    claimed_by: string | null;
    expires_at: string | Date | null;
    device_claimed_by: string | null;
  }>`
    SELECT r.approved_input, r.status, r.claimed_by, r.expires_at,
           (
             SELECT dw.worker_id
             FROM device_workers dw
             WHERE dw.id::text = r.approved_input->>'device_worker_id'
             LIMIT 1
           ) AS device_claimed_by
    FROM runs r
    WHERE r.id = ${runId}
      AND r.automation_id = ${automationId}
      AND r.run_type = 'automation'
    LIMIT 1
    FOR UPDATE
  `;
  if (!run) {
    throw new Error("Automation run is missing a valid dispatch payload.");
  }
  const payload = parseAutomationRunPayload(run.approved_input);
  if (!payload || payload.automation_id !== automationId) {
    throw new Error("Automation run is missing a valid dispatch payload.");
  }
  const executor = resolveAutomationExecutor({
    agentId: payload.agent_id,
    deviceWorkerId: payload.device_worker_id,
    agentKind: payload.agent_kind,
    executionConfig: { executor: payload.executor },
  });
  let persistedExecution: AutomationTriggerExecution;
  if (executor.kind === "agent") {
    persistedExecution = {
      lane: "managed_agent",
      owner: "lobu",
      managed_agent_id: executor.agentId,
      next_action: { kind: "handled_elsewhere" },
    };
  } else if (executor.kind === "device") {
    persistedExecution = {
      lane: "device_worker",
      owner: "device",
      device_worker_id: executor.deviceWorkerId,
      agent_kind: executor.agentKind,
      next_action: { kind: "handled_elsewhere" },
    };
  } else {
    persistedExecution = {
      lane: "external_client",
      owner: "caller",
      next_action: {
        kind: "complete_window",
        read: {
          method: "knowledge.read",
          input: { automation_id: payload.automation_id, run_id: runId },
        },
        // biome-ignore lint/suspicious/noThenProperty: Public protocol field required by the trigger handoff contract.
        then: "automations.completeWindow",
      },
    };
  }

  if (run.status === "pending") {
    return {
      execution: persistedExecution,
      shouldDispatch: true,
      requiresGateway: executor.kind === "agent" && payload.executor == null,
    };
  }
  if (run.status !== "claimed" && run.status !== "running") {
    throw new ToolUserError(
      `Automation run ${runId} is no longer active.`,
      409,
    );
  }

  const claimedBy = run.claimed_by?.trim();
  if (!claimedBy) {
    throw new ToolUserError(
      `Automation run ${runId} has no recognized active claimant.`,
      409,
    );
  }
  if (isExternalAutomationClaimOwner(claimedBy)) {
    const leaseExpiresAt =
      run.expires_at == null ? Number.NaN : new Date(run.expires_at).getTime();
    if (!Number.isFinite(leaseExpiresAt) || leaseExpiresAt <= Date.now()) {
      throw new ToolUserError(
        `Automation run ${runId} has no recognized active claimant.`,
        409,
      );
    }
    if (claimedBy === encodeExternalAutomationClaimOwner(ctx)) {
      return {
        execution: {
          lane: "external_client",
          owner: "caller",
          next_action: {
            kind: "resume_claim",
            method: "automations.claimNextWindow",
            input: { automation_id: automationIdString, run_id: runId },
          },
        },
        shouldDispatch: false,
        requiresGateway: false,
      };
    }
    return {
      execution: {
        lane: "external_client",
        owner: "another_caller",
        next_action: { kind: "handled_elsewhere" },
      },
      shouldDispatch: false,
      requiresGateway: false,
    };
  }

  const nativeScriptClaim =
    payload.executor?.kind === "script" && claimedBy === "automation-script";
  const nativeManagedClaim =
    executor.kind === "agent" &&
    (claimedBy === "lobu-dispatcher" || claimedBy === `lobu:${executor.agentId}`);
  const nativeDeviceClaim =
    executor.kind === "device" && claimedBy === run.device_claimed_by;
  if (!nativeScriptClaim && !nativeManagedClaim && !nativeDeviceClaim) {
    throw new ToolUserError(
      `Automation run ${runId} has no recognized active claimant.`,
      409,
    );
  }
  return {
    execution: persistedExecution,
    shouldDispatch: false,
    requiresGateway: false,
  };
}

/**
 * An auto-paused external Automation accepts no work from its client: a
 * client that keeps triggering and abandoning windows is the failure the
 * pause exists to stop. A person's Run now is the explicit resume, so it
 * clears the pause and restarts the schedule before queueing the run.
 * Native lanes keep running Run now while paused; their success lifts it.
 */
async function admitAutoPausedExternalTrigger(
  tx: DbClient,
  automationId: number,
  ctx: ToolContext,
): Promise<ToolUserError | null> {
  const [automation] = await tx<{ paused: boolean; external: boolean }>`
    SELECT a.schedule_auto_paused_at IS NOT NULL AS paused,
           ${externalAutomationPredicate(tx, "a")} AS external
    FROM automations a
    WHERE a.id = ${automationId}
      AND a.organization_id = ${ctx.organizationId}
    FOR UPDATE
  `;
  if (!automation?.paused || !automation.external) return null;
  if (!isHumanDecision(ctx)) return autoPausedAutomationError(automationId);
  await resetScheduledFailureState(tx, automationId);
  await advanceAutomationSchedule(tx, automationId);
  return null;
}

// ============================================
// handleTrigger
// ============================================

export async function handleTrigger(
  args: ManageAutomationsArgs,
  _env: Env,
  ctx: ToolContext,
): Promise<AutomationTriggerResult> {
  const sql = getDb();

  if (!args.automation_id) {
    throw new ToolUserError("automation_id is required for trigger action", 400);
  }
  const automationIdString = args.automation_id;
  const automationId = Number(automationIdString);
  const recoveryWindow = await planExternalRecoveryWindow(ctx.organizationId, automationId);

  const queued = await sql.begin(async (tx) => {
    // Manual trigger recovery must reconcile an expired external window lease
    // before enqueueing, otherwise the queue reuses that still-"active" run
    // and loadTriggerExecution fails closed instead of creating fresh work.
    await expireExternalClaims(tx, automationId);
    // Returned, not thrown, so the expiry and its failure count commit.
    const refusal = await admitAutoPausedExternalTrigger(tx, automationId, ctx);
    if (refusal) return refusal;
    const run = await enqueueAutomationRunForAutomationInTransaction(
      automationId,
      "manual",
      tx,
      recoveryWindow,
    );
    const loaded = await loadTriggerExecution(
      tx,
      run.runId,
      automationId,
      automationIdString,
      ctx,
    );
    if (
      loaded.shouldDispatch &&
      loaded.requiresGateway &&
      !isLobuGatewayRunning()
    ) {
      throw new Error("Embedded Lobu is not available.");
    }
    return { ...run, ...loaded };
  });
  if (queued instanceof ToolUserError) throw queued;
  const dispatch = queued.shouldDispatch
    ? await dispatchPendingAutomationRuns({
        db: sql,
        runIds: [queued.runId],
      })
    : { failed: 0 };
  const runInfo = await getAutomationRunInfo(queued.runId, sql);

  if (dispatch.failed > 0) {
    throw new Error(
      runInfo?.error_message || "Failed to dispatch Automation run.",
    );
  }

  return {
    action: "trigger",
    automation_id: automationIdString,
    run_id: queued.runId,
    status: runInfo?.status ?? queued.status,
    created: queued.created,
    execution: queued.execution,
  };
}

// ============================================
// handleSetReactionScript
// ============================================

// Compare the current compiler output, not just source/schema presence. Parse
// comments/whitespace away so temporary build paths cannot turn a healthy save
// into a write; string literals and executable code remain significant.
async function comparableReactionCode(code: string): Promise<string> {
  return (await transform(code, { minifyWhitespace: true })).code;
}

export async function handleSetReactionScript(
  args: ManageAutomationsArgs,
  _env: Env,
  ctx: ToolContext,
  base?: Record<string, string>,
): Promise<{
  action: "set_reaction_script";
  automation_id: string;
  has_script: boolean;
  message: string;
}> {
  const sql = getDb();

  if (!args.automation_id) {
    throw new ToolUserError("automation_id is required for set_reaction_script", 400);
  }

  // Org-scoped existence: the row, its group, and its preimage are all fenced
  // to the caller's org so a cross-org id reads as not-found (never leaks
  // existence) and can never drive a group UPDATE.
  const ownerRows = await sql`
    SELECT id, automation_group_id, reaction_script FROM automations
    WHERE id = ${args.automation_id} AND organization_id = ${ctx.organizationId}
    LIMIT 1
  `;
  if (ownerRows.length === 0) {
    throw new ToolUserError(`Automation ${args.automation_id} not found`, 404);
  }

  // Reaction script is a group-shared field — every assignment in the
  // group runs the same reactions after completion. Resolve the group once
  // and cascade across all assignments so we don't silently fork.
  const groupId = Number(ownerRows[0].automation_group_id);
  // Group membership is resolved org-scoped: a group id never spans orgs, but
  // the fence keeps a racing cross-tenant insert out of the cascade.
  const groupRows = await sql`
    SELECT id, reaction_script FROM automations
    WHERE automation_group_id = ${groupId} AND organization_id = ${ctx.organizationId}
  `;
  if (groupRows.length === 0) {
    throw new ToolUserError(`Automation ${args.automation_id} not found`, 404);
  }

  const script = args.reaction_script;
  const beforeById = new Map<number, string | null>(
    groupRows.map((r) => [Number(r.id), (r.reaction_script as string | null) ?? null]),
  );

  if (!script || script.trim() === "") {
    if ([...beforeById.values()].every((v) => v == null)) {
      return {
        action: "set_reaction_script",
        automation_id: String(args.automation_id),
        has_script: false,
        message: "Reaction script removed.",
      };
    }
    // Clearing the reaction can orphan a prompt-less Automation: removing the
    // only instruction source leaves a schedule/window/manual Automation with
    // nothing to run on. Re-run the instruction rule against every assignment's
    // final state (triggers per-assignment; prompt/skills group-shared through
    // the current version) and reject the clear if it would leave any
    // assignment invalid.
    const groupState = await sql`
      SELECT w.id, w.triggers, cv.prompt, cv.skills, w.execution_config->'executor'->>'source' AS executor_source
      FROM automations w
      LEFT JOIN automation_versions cv ON cv.id = w.current_version_id
      WHERE w.automation_group_id = ${groupId} AND w.organization_id = ${ctx.organizationId}
    `;
    for (const assignment of groupState) {
      try {
        assertAutomationInstructions(
          (assignment.triggers ?? []) as AutomationTrigger[],
          assignment.prompt as string | null | undefined,
          (assignment.skills ?? null) as Array<{ name: string; content: string }> | null,
          null,
          assignment.executor_source as string | null,
        );
      } catch (err) {
        if (err instanceof ToolUserError) {
          throw new ToolUserError(
            `Cannot remove the reaction script: ${err.message}`,
            422
          );
        }
        throw err;
      }
    }
    await sql.begin(async (tx) => {
      // Lock the group rows first so the UPDATE + per-row audits share one
      // commit and concurrent writers serialize on the same rows.
      const locked = await tx`
        SELECT id, reaction_script, reaction_input_schema FROM automations
        WHERE automation_group_id = ${groupId} AND organization_id = ${ctx.organizationId}
        ORDER BY id
        FOR UPDATE
      `;
      if (base) await assertAutomationConfigVersionsUnchanged(args, ctx.organizationId, base, tx);
      const lockedBefore = new Map<number, string | null>(
        locked.map((r) => [Number(r.id), (r.reaction_script as string | null) ?? null]),
      );
      const lockedBeforeSchema = new Map<number, unknown>(
        locked.map((r) => [Number(r.id), (r.reaction_input_schema as unknown) ?? null]),
      );
      await tx`
      UPDATE automations
      SET reaction_script = NULL, reaction_script_compiled = NULL,
          reaction_input_schema = NULL
      WHERE automation_group_id = ${groupId} AND organization_id = ${ctx.organizationId}
    `;
      const cleared = await tx`
        SELECT id, reaction_script, reaction_input_schema FROM automations
        WHERE automation_group_id = ${groupId} AND organization_id = ${ctx.organizationId}
      `;
      for (const row of cleared) {
        const rowId = Number(row.id);
        await insertToolConfigChange(ctx, {
          resourceKind: "automation",
          resourceId: rowId,
          op: "updated",
          action: "set_reaction_script",
          summary: `Automation ${rowId} reaction script removed`,
          before: {
            id: rowId,
            automation_group_id: groupId,
            reaction_script: lockedBefore.get(rowId) ?? null,
            reaction_input_schema: lockedBeforeSchema.get(rowId) ?? null,
          },
          state: {
            id: rowId,
            automation_group_id: groupId,
            reaction_script: null,
            reaction_input_schema: null,
          },
          changedFields: ["reaction_script", "reaction_input_schema"],
        }, tx);
      }
    });
    return {
      action: "set_reaction_script",
      automation_id: String(args.automation_id),
      has_script: false,
      message: "Reaction script removed.",
    };
  }

  const compiledCode = await compileReactionScript(script);
  const scriptExports = await inspectAutomationScriptExports(compiledCode);
  const targetCode = await comparableReactionCode(compiledCode);
  // Derive the reaction's extraction contract from its exported `input` schema,
  // so the worker is told the exact shape the reaction will Value.Parse. NULL
  // when the reaction declares no `input` (free-form `{ summary }` fallback).
  const reactionInputSchema = await extractReactionInputSchema(script);
  await sql.begin(async (tx) => {
    const locked = await tx`
      SELECT id, reaction_script, reaction_script_compiled, reaction_input_schema,
             execution_config, managed_agent_id, device_worker_id, agent_kind, triggers,
             (SELECT prompt FROM automation_versions WHERE id = current_version_id) AS prompt,
             (SELECT skills FROM automation_versions WHERE id = current_version_id) AS skills,
             (SELECT outputs FROM automation_versions WHERE id = current_version_id) AS outputs FROM automations
      WHERE automation_group_id = ${groupId} AND organization_id = ${ctx.organizationId}
      ORDER BY id
      FOR UPDATE
    `;
    if (base) await assertAutomationConfigVersionsUnchanged(args, ctx.organizationId, base, tx);
    for (const row of locked) assertAutomationModuleConfiguration({ ...row, reaction_input_schema: reactionInputSchema }, scriptExports);
    const targetSchema = reactionInputSchema ?? null;
    for (const row of locked) {
      const rowId = Number(row.id);
      const definitionChanged = row.reaction_script !== script ||
        stableJson(row.reaction_input_schema ?? null) !== stableJson(targetSchema);
      if (!definitionChanged) {
        try {
          if (await comparableReactionCode(row.reaction_script_compiled ?? "") === targetCode) continue;
        } catch {
          // A corrupt artifact must be repaired, not block a valid new save.
        }
      }
      await tx`
        UPDATE automations
        SET reaction_script = ${script}, reaction_script_compiled = ${compiledCode},
            reaction_input_schema = ${reactionInputSchema ? tx.json(reactionInputSchema) : null}
        WHERE id = ${rowId} AND organization_id = ${ctx.organizationId}
      `;
      // Executable refreshes are derived-state repairs, not definition edits.
      if (!definitionChanged) continue;
      await insertToolConfigChange(ctx, {
        resourceKind: "automation",
        resourceId: rowId,
        op: "updated",
        action: "set_reaction_script",
        summary: `Automation ${rowId} reaction script updated`,
        before: {
          id: rowId,
          automation_group_id: groupId,
          reaction_script: row.reaction_script ?? null,
          reaction_input_schema: row.reaction_input_schema ?? null,
        },
        state: {
          id: rowId,
          automation_group_id: groupId,
          reaction_script: script,
          reaction_input_schema: targetSchema,
        },
        changedFields: ["reaction_script", "reaction_input_schema"],
      }, tx);
    }
  });

  logger.info(
    `[manage_automations] Set reaction script for automation ${args.automation_id}`,
  );

  return {
    action: "set_reaction_script",
    automation_id: String(args.automation_id),
    has_script: true,
    message:
      "Automation script compiled and saved. prepare runs before native analysis; the default handler runs after completion.",
  };
}
