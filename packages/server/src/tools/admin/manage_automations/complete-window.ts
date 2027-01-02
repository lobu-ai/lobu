/**
 * complete_window action handler for manage_automations.
 *
 * Validates token, writes the run result + content links,
 * marks run completed, advances schedule, and queues the reaction script as a
 * durable task inside the same transaction (see automations/reaction-enqueue).
 */

import { summarizeSourceWindowPages } from '../../../automations/source-window-pages';
import { normalizeAutomationSources } from '../../../automations/source-refs';
import {
  enqueueWorkspaceEventActivations,
  findSubscribedWorkspaceEventTypes,
} from '../../../automations/workspace-event-enqueue';
import {
  automationTriggerSignals,
  deriveWorkspaceEventCausality,
  type WorkspaceEventActivationTaskPayload,
} from '../../../automations/workspace-event-contract';
import { getDb, parsePgNumberArray, pgBigintArray } from '../../../db/client';
import type { Env } from '../../../index';
import { createSchemaCompiler } from '../../../utils/ajv-singleton';
import { ToolUserError } from '../../../utils/errors';
import { verifyWindowToken } from '../../../utils/jwt';
import logger from '../../../utils/logger';
import { promoteAutomationEntityOutput } from '../../../utils/promote-keyed-entities';
import type { DeferredMutation } from '../../../authz/entity-mutation-gate';
import { insertEvent } from '../../../utils/insert-event';
import { logPrivateRunChange } from '../../../authz/private-reads';
import { inheritEventAccess, loadAutomationRunAccess, recordCompletedReads, RUN_READ_SOURCES_KEY } from '../../../authz/event-inheritance';
import { persistAutomationEventOutput } from '../../../utils/persist-automation-event-output';
import { validateStableKeyComponents } from '../../../utils/stable-keys';
import { deriveAutomationExtractionSchema } from '../../../utils/automation-extraction-schema';
import { dispatchNextPendingAutomationRuns } from '../../../automations/automation';
import { bookCompletedArrivalWindow } from '../../../automations/schedule-cursor';
import { enqueueAutomationReaction } from '../../../automations/reaction-enqueue';
import { enqueueAutomationDigest } from '../../../automations/digest-enqueue';
import {
  automationChangeSetIdempotencyKey,
  fingerprintMaterialDigestChanges,
  materialDigestChanges,
} from '../../../automations/digest';
import { getNextNumericId } from '../helpers/db-helpers';
import type { Outputs } from '../../../types/automations';
import type { ToolContext } from '../../registry';
import type { ManageAutomationsArgs } from '../manage_automations';
import { isExternallyExecutedRun } from './executors';
import { normalizeExtractedData, parseJson, requireAutomationAccess, requireExplanation } from './shared';
import { getErrorMessage } from '@lobu/core';
import { createAjv } from '@lobu/core/ajv';
import { classifyRunOutcome } from "../../../runs/run-outcome";
import { claimPendingAutomationRun } from '../../../runs/queue-service';
import { encodeExternalAutomationClaimOwner } from './claim-next-window';
import { AUTOMATION_EVAL_RUN_TYPE, AUTOMATION_RUN_TYPE } from "../../../runs/run-types.js";
import { automationOutputOccurredAt } from '../../../utils/window-utils';

/** Cap on the content ids echoed into `dry_run_preview` — the preview exists to
 *  be read, and an unbounded id list on a wide window is neither useful nor
 *  cheap to store. Mirrors the capping rationale in worker-api/run-lifecycle. */
const CAPTURE_PREVIEW_CONTENT_CAP = 200;

// Initialize AJV for JSON Schema validation
// removeAdditional: true strips fields like 'embedding' that workers add but aren't in the schema
// This allows workers to add internal fields while still validating the core schema
const compileExtractionSchema = createSchemaCompiler(() =>
  createAjv({ allErrors: true, strict: false, removeAdditional: true })
);

function validateEntityOutputKeys(
  extractedData: Record<string, unknown>,
  outputs: Outputs | null
): void {
  for (const [outputName, output] of Object.entries(outputs ?? {})) {
    if (!('entity' in output)) continue;
    const rows = extractedData[outputName];
    if (!Array.isArray(rows)) continue;
    for (const [index, row] of rows.entries()) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      try {
        validateStableKeyComponents(row as Record<string, unknown>, output.key);
      } catch (error) {
        throw new ToolUserError(
          `Invalid stable key in entity output '${outputName}' row ${index + 1}: ${getErrorMessage(error)}`,
          422
        );
      }
    }
  }
}

/** No content anywhere: only empty text, lists, objects and nulls. A number or boolean is content. */
function isEmptyResult(value: unknown): boolean {
  if (value == null) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (typeof value === 'object') return Object.values(value).every(isEmptyResult);
  return false;
}

// ============================================
// handleCompleteWindow
// ============================================

export async function handleCompleteWindow(
  args: ManageAutomationsArgs,
  env: Env,
  ctx: ToolContext
): Promise<{
  action: 'complete_window';
  automation_id: string;
  run_id: number;
  window_start: string;
  window_end: string;
  content_linked: number;
  /** Internal reaction gate; false on idempotent replays. */
  completed_now: boolean;
  /**
   * Events this completion persisted (declared event outputs + the run-level
   * change set), in output order. Lets conversation views unfold a
   * complete_window call into the cards it wrote. Absent on capture and
   * already-completed replays; empty when there are no event outputs or changes.
   */
  events_persisted?: Array<{ id: number; semantic_type: string; change: string }>;
  /** `queued` = the reaction handoff committed with the window and the
   *  scheduler owns it from here; `skipped` = this Automation has no compiled
   *  reaction script, or the completion was an idempotent replay / capture. The
   *  script's own success or failure is recorded on `automation_reactions`. */
  reaction_status: 'queued' | 'skipped';
  /** Durable task run that owns the queued reaction. */
  reaction_task_run_id?: number;
  /** Set only on an eval replay (`executionMode = 'capture'`): the extraction
   *  was recorded on the eval run's `dry_run_preview` and nothing was written. */
  captured?: true;
}> {
  const sql = getDb();
  // Provenance comes from the authenticated caller when there is one; a
  // caller-supplied label is only a fallback for callers with no clientId and
  // run_metadata.client_id must never smuggle an unverified client identity.
  const provenanceClientId = ctx.clientId ?? args.client_id ?? null;
  const explicitProvenanceModel =
    typeof args.model === 'string' && args.model.trim() ? args.model : null;
  const provenanceMetadata: Record<string, unknown> =
    args.run_metadata && typeof args.run_metadata === 'object' && !Array.isArray(args.run_metadata)
      ? { ...(args.run_metadata as Record<string, unknown>) }
      : {};
  // Historical runs carry a server-stamped `prompt_rendered` in run_metadata
  // (the pre-literal-prompt templating era), and the run-thread view reads it
  // back. A completion payload must never introduce or replace that key.
  delete provenanceMetadata.prompt_rendered;
  delete provenanceMetadata.preparation_sources;
  delete provenanceMetadata.preparation_task_run_id;
  delete provenanceMetadata.preparation_started_at;
  delete provenanceMetadata.client_id;
  // What the run read decides who may read its saves; the run cannot restate it.
  delete provenanceMetadata[RUN_READ_SOURCES_KEY];
  if (provenanceClientId) provenanceMetadata.client_id = provenanceClientId;
  // `note` is the only way to set the note: an empty result is judged on it.
  delete provenanceMetadata.completion_note;
  const note = args.note == null ? null : requireExplanation(args.note, 'note');
  if (note) provenanceMetadata.completion_note = note;
  // The run row is the identity; never duplicate its id inside run_metadata.
  delete provenanceMetadata.automation_run_id;
  delete provenanceMetadata.run_id;
  const runId = Number(args.run_id);

  // ============================================
  // STEP 1: Validate inputs (no DB calls)
  // ============================================
  const windowTokens =
    Array.isArray(args.window_tokens) && args.window_tokens.length > 0
      ? args.window_tokens
      : args.window_token
        ? [args.window_token]
        : [];
  if (windowTokens.length === 0) {
    throw new ToolUserError(
      'window_token or window_tokens is required for complete_window action. ' +
        'Use the tokens returned by automations.claimNextWindow or the internal Automation read.',
      400
    );
  }
  if (!args.extracted_data) {
    throw new ToolUserError(
      'extracted_data is required for complete_window action. ' +
        'This should contain the LLM analysis results (e.g., { sentiment: "positive", themes: [...] }).',
      400
    );
  }
  if (!Number.isSafeInteger(runId) || runId <= 0) {
    throw new ToolUserError(
      'run_id is required for complete_window. Use the run ID from the dispatch prompt or Automation list.',
      400
    );
  }
  const extractedData = normalizeExtractedData(args.extracted_data);

  // Verify and decode JWT window token(s) (in-memory)
  let tokenPayloads: Awaited<ReturnType<typeof verifyWindowToken>>[];

  try {
    tokenPayloads = await Promise.all(windowTokens.map((token) => verifyWindowToken(token, env)));
  } catch (error) {
    const errorMsg = getErrorMessage(error);
    // Agent-recoverable validation (the message says how) — ToolUserError so
    // it returns 400 and stays out of the error log (was LOBU-BACKEND-D).
    throw new ToolUserError(
        `Invalid window_token: ${errorMsg}. ` +
        'The token may have expired or been tampered with. ' +
        'Claim the expected window again after its lease becomes available.'
    );
  }

  const firstToken = tokenPayloads[0];
  const { automation_id: automationId, window_start, window_end } = firstToken;
  const tokenRunIds = new Set(tokenPayloads.map((token) => token.run_id ?? null));
  if (tokenRunIds.size !== 1) {
    throw new ToolUserError(
      'window_tokens must all carry the same Automation run fence.',
      409
    );
  }
  const tokenRunId = firstToken.run_id ?? null;
  if (tokenRunId !== null && tokenRunId !== runId) {
    throw new ToolUserError(
      `window_token is fenced to Automation run ${tokenRunId}, not ${runId}.`,
      409
    );
  }

  for (const token of tokenPayloads) {
    if (
      token.automation_id !== automationId ||
      token.window_start !== window_start ||
      token.window_end !== window_end
    ) {
      throw new ToolUserError('All window_tokens must belong to the same Automation run/window.', 400);
    }
  }

  const pgSql = getDb();
  await requireAutomationAccess(pgSql, [String(automationId)], ctx, 'write');

  // The lane this caller belongs to. A live session and an eval replay must
  // never resolve to, or claim, each other's run: the mode is derived from the
  // run row at session creation, so a live token carries no capture claim and
  // would execute the real write path for a window the eval only replays.
  const callerRunType =
    ctx.executionMode === 'capture' ? AUTOMATION_EVAL_RUN_TYPE : AUTOMATION_RUN_TYPE;

  // ============================================
  // STEP 2: Combined query - automation + template schema
  // ============================================
  // Resolve the version this run was started against. The agent extracted
  // data using that version's prompt/schema; we MUST validate against the
  // same version even if the group has been edited mid-run.
  //
  // Resolution order:
  //   1. explicit args.template_version_id (the agent passes this back)
  //   2. runs.approved_input.version_id (snapshotted at run-creation)
  //   3. automations.current_version_id (fallback for callers outside a run)
  //
  // The run lookup is scoped by automation_id so a wrong or stale run_id
  // can't read another automation's snapshot.
  let snapshotVersionId: number | null =
    typeof args.template_version_id === 'number' ? args.template_version_id : null;
  let runTriggerSignals: unknown[] = [];
  const runRows = await sql`
    SELECT (r.approved_input->>'version_id')::bigint AS version_id,
           r.status, r.approved_input
    FROM runs r
    JOIN automations a
      ON a.id = r.automation_id
     AND a.organization_id = r.organization_id
    WHERE r.id = ${runId}
      AND r.automation_id = ${automationId}
      AND r.run_type = ${callerRunType}
      AND (r.approved_input->>'window_start')::timestamptz = ${window_start}::timestamptz
      AND (r.approved_input->>'window_end')::timestamptz = ${window_end}::timestamptz
    LIMIT 1
  `;
  if (runRows.length === 0) {
    throw new ToolUserError(
      `Automation run ${runId} does not own the submitted period.`,
      409
    );
  }

  const approvedInput = runRows[0].approved_input;
  const approvedInputRecord =
    approvedInput && typeof approvedInput === 'object' && !Array.isArray(approvedInput)
      ? (approvedInput as Record<string, unknown>)
      : {};
  if (ctx.executionMode === 'capture' &&
      (approvedInputRecord.automation_script as { has_prepare?: boolean } | undefined)?.has_prepare) {
    throw new ToolUserError('Preparation is not supported for captured or evaluation windows.', 422);
  }
  if ((approvedInputRecord.executor as { kind?: string } | undefined)?.kind === 'script') {
    throw new ToolUserError(
      'The runtime completes script Automations after the script succeeds; completeWindow cannot finalize them.',
      409
    );
  }
  const assignedAgentId =
    typeof approvedInputRecord.agent_id === 'string'
      ? approvedInputRecord.agent_id.trim()
      : '';
  const externalExecutor = (approvedInputRecord.executor as { kind?: string } | undefined)?.kind === 'external';
  if (externalExecutor && ctx.agentId && assignedAgentId && assignedAgentId !== ctx.agentId) {
    throw new ToolUserError('This external Automation belongs to another agent.', 403);
  }
  const manualOpenRun = isExternallyExecutedRun(approvedInputRecord);

  if (snapshotVersionId != null && runRows[0].version_id != null && snapshotVersionId !== Number(runRows[0].version_id)) {
    throw new ToolUserError('Completion must use the version pinned to the Automation run.', 409);
  }
  if (snapshotVersionId == null && runRows[0].version_id != null) {
    snapshotVersionId = Number(runRows[0].version_id);
  }
  if (approvedInput && typeof approvedInput === 'object') {
    const input = approvedInput as {
      trigger_signal?: unknown;
      trigger_signals?: unknown[];
    };
    runTriggerSignals = automationTriggerSignals(input);
  }

  // The version row must belong to this automation's group — prevents pinning
  // to another group's version via a forged template_version_id arg.
  const automationRows = await sql`
    SELECT
      i.id,
      i.schedule,
      i.entity_ids,
      i.organization_id,
      i.created_by,
      wv.id as version_id,
      wv.outputs,
      i.sources,
      wv.version_sources
    FROM automations i
    LEFT JOIN automation_versions wv
      ON wv.id = COALESCE(${snapshotVersionId}::bigint, i.current_version_id)
     AND wv.automation_id = i.automation_group_id
    WHERE i.id = ${automationId}
    LIMIT 1
  `;

  if (automationRows.length === 0) {
    throw new ToolUserError(
      `Automation ${automationId} not found. ` +
        'It may have been deleted. Use client.automations.list() via query_sdk to see available Automations.',
      404
    );
  }

  // Completing means the agent processed the window, not that it read every
  // row: it may answer with analytical queries instead. Record how far each
  // pinned live source was read. A completed run already holds its durable
  // coverage; replay must not depend on a feed still existing.
  const versionSources = parseJson(automationRows[0].version_sources) || [];
  const sources = versionSources.length > 0 ? versionSources : parseJson(automationRows[0].sources) || [];
  const requiredSources = runRows[0].status === 'completed'
    ? firstToken.required_sources ?? []
    : (await normalizeAutomationSources(sql, String(automationRows[0].organization_id), sources))
      .filter((source) => source.kind === 'feed')
      .map((source) => ({ name: source.name, feed_id: source.feedId! }));
  if (requiredSources.length && tokenRunId !== runId) {
    throw new ToolUserError('Live source completion requires run-bound window tokens.', 409);
  }
  const sourceCoverage = summarizeSourceWindowPages(tokenPayloads, requiredSources);
  delete provenanceMetadata.source_coverage;
  if (sourceCoverage.length) provenanceMetadata.source_coverage = sourceCoverage;

  const resolvedVersionId =
    automationRows[0].version_id != null ? Number(automationRows[0].version_id) : null;
  const outputs = parseJson(automationRows[0].outputs) as Outputs | null;

  // When everything this completion writes happened — see
  // `automationOutputOccurredAt` for why `window_end` alone hid the row.
  //
  // Clamping does NOT keep the output out of its own window; the future stamp
  // was silently buying that. That job moves to the self-exclusion in
  // `execute-data-sources.ts`. The two changes are a pair, neither safe alone.
  const producedAt = automationOutputOccurredAt(window_end);

  // The org + bound parent entity the promoted child entities hang under. The
  // automation's first bound entity is the parent; unbound automations promote at the
  // root (parent_id NULL). `entities.created_by` is NOT NULL with an
  // ON DELETE RESTRICT FK to user(id); the automation's own `created_by` is a
  // guaranteed-live user (same FK), so it's the correct attribution.
  const automationOrgId = automationRows[0].organization_id as string;
  const automationCreatedBy = (automationRows[0].created_by as string | null) ?? null;
  const workspaceEventCausality = deriveWorkspaceEventCausality(
    runTriggerSignals,
    Number(automationId)
  );
  // entity_ids is bigint[]; the prod pool runs fetch_types:false, so postgres.js
  // hands it back as the literal string "{4}" (NOT a JS array) — parse it.
  const boundEntityIds = parsePgNumberArray(automationRows[0].entity_ids);
  const parentEntityId = boundEntityIds.length > 0 ? boundEntityIds[0] : null;

  // ============================================
  // STEP 2.5: Validate extracted_data against the extraction schema.
  // The schema is composed from declared outputs and the optional reaction
  // input. Entity schemas still live on their entity types; event outputs use
  // the standard event draft. Event metadata stays with the persistence
  // validator so its alternatives and coercion semantics remain authoritative.
  // ============================================
  const extractionSchema: Record<string, any> | null = await deriveAutomationExtractionSchema(
    getDb(),
    automationOrgId,
    outputs,
    automationId,
    {
      includeEventMetadata: false,
      scriptSnapshot: approvedInputRecord.automation_script as import('../../../automations/preparation').AutomationScriptSnapshot | undefined,
    }
  );
  if (extractionSchema) {
    const validate = compileExtractionSchema(extractionSchema);
    // Validate a deep copy since removeAdditional:true mutates the data
    // This allows workers to include internal fields like 'embedding' that aren't in the schema
    const dataCopy = structuredClone(extractedData);
    const isValid = validate(dataCopy);

    if (!isValid) {
      const errors = validate.errors || [];
      const errorMessages = errors.map((e) => {
        const path = e.instancePath || '(root)';
        return `  - ${path}: ${e.message}`;
      });

      throw new ToolUserError(
        `extracted_data does not match the Automation\'s extraction contract (derived from its entity type or reaction \`input\` schema).\n\n` +
          `Validation errors:\n${errorMessages.join('\n')}\n\n` +
          'Expected schema requires:\n' +
          `  - Required fields: ${JSON.stringify(extractionSchema.required || [])}\n` +
          `  - Top-level properties: ${Object.keys(extractionSchema.properties || {}).join(', ')}\n\n` +
          `Received top-level keys: ${Object.keys(extractedData).join(', ')}\n\n` +
          'Please ensure your LLM output matches the template schema exactly.',
        400
      );
    }

    logger.info('[complete_window] extracted_data validated against template schema successfully');
  }

  // JSON Schema maxLength counts characters, while durable stable-key storage
  // is bounded in UTF-8 bytes and also rejects blank strings. Enforce the exact
  // encoder contract before opening the completion transaction or writing the
  // run so invalid model output is an actionable 422, not a mid-write error.
  validateEntityOutputKeys(extractedData, outputs);

  // An external client that did nothing and one that found nothing submit the
  // same empty result, and completing either marks the window handled. Make the
  // client say which it was. A replay of a completed run stays a receipt.
  // The reserved health report describes the run. It is not evidence of work.
  if (manualOpenRun && !note && runRows[0].status !== 'completed' &&
      Object.entries(extractedData).every(([key, value]) => key === '$automation_health' || isEmptyResult(value))) {
    throw new ToolUserError(
      'This result is empty. If you did the work and found nothing, add `note` saying what you checked. ' +
        'If you could not do the work, call `automations.releaseWindow`.',
      400
    );
  }

  // ============================================
  // STEP 3: Resolve the exact content IDs analyzed by the worker
  // ============================================
  const perTokenIds = tokenPayloads.map((token) => {
    if (!Array.isArray(token.content_ids)) {
      throw new ToolUserError(
        'Invalid window_token: content_ids is required. Get a fresh token from read_knowledge({ automation_id: ... }).'
      );
    }
    const ids = [
      ...new Set(
        token.content_ids
          .map((id) => Number(id))
          .filter((id) => Number.isFinite(id) && id > 0)
          .map((id) => Math.trunc(id))
      ),
    ];
    if (ids.length !== token.content_count) {
      throw new ToolUserError(
        `Invalid window_token: content_ids has ${ids.length} IDs, but content_count is ${token.content_count}. ` +
          'Get a fresh token from read_knowledge({ automation_id: ... }).'
      );
    }
    return ids;
  });

  const batchContentIds = [...new Set(perTokenIds.flat())];

  const oldestTokenIssuedAt = Math.min(...tokenPayloads.map((token) => token.iat));
  const tokenAge = Math.floor(Date.now() / 1000) - oldestTokenIssuedAt;
  logger.info(
    `[complete_window] Token valid: ${batchContentIds.length} content items across ${tokenPayloads.length} page(s), oldest token age: ${tokenAge}s`
  );

  // ============================================
  // STEP 5: Capture mode — an eval replay records its output, never commits it
  // ============================================
  // Everything above is validation and reads, so a capture run takes exactly
  // the same 400s a live run would and only the side effect diverges.
  // Everything below is writes: the result run, entity promotion,
  // output events, the schedule cursor, and the reaction
  // script.
  //
  // This return is load-bearing, not defensive. An eval replays the SAME window
  // as the run it scores. Returning here keeps the replay read-only and prevents
  // the reaction script from firing.
  //
  // The extraction is what PR 3 scores, so it is persisted where a captured
  // payload already belongs: `runs.dry_run_preview` (see
  // 20260731020000_runs_dry_run.sql). The `run_type` guard on the UPDATE means
  // a capture claim can never stamp a real Automation run.
  if (ctx.executionMode === 'capture') {
    // MERGE, never assign. The capture guard appends `side_effects` to this
    // same column during the turn, and finalize runs last — assigning here
    // deletes every side effect the agent attempted first.
    await sql`
      UPDATE runs
      SET dry_run = true,
          dry_run_preview = coalesce(dry_run_preview, '{}'::jsonb) || ${sql.json({
            captured: 'complete_window',
            automation_id: String(automationId),
            window_start,
            window_end,
            extracted_data: extractedData as never,
            content_ids: batchContentIds.slice(0, CAPTURE_PREVIEW_CONTENT_CAP),
            content_linked: batchContentIds.length,
            content_ids_truncated: batchContentIds.length > CAPTURE_PREVIEW_CONTENT_CAP,
          })}::jsonb
      WHERE id = ${runId}
        AND run_type = ${AUTOMATION_EVAL_RUN_TYPE}
    `;
    logger.info(
      {
        evalCapture: true,
        runId,
        automationId,
        window_start,
        window_end,
        contentLinked: batchContentIds.length,
      },
      '[evals] Recorded a complete_window extraction without writing it'
    );
    return {
      action: 'complete_window' as const,
      automation_id: String(automationId),
      run_id: runId,
      window_start,
      window_end,
      content_linked: 0,
      completed_now: false,
      reaction_status: 'skipped' as const,
      captured: true as const,
    };
  }

  // Manual-open runs pend for an external MCP client. Only claim after every
  // payload/token/schema validation above succeeds, so recoverable bad output
  // cannot strand the durable run in running state.
  let externalClaimedBy: string | null = null;
  if (manualOpenRun) {
    // Must use the SAME encoding `claim_next_window` wrote, or a run this very
    // caller claimed reads back as owned by someone else and the ownership
    // fence below rejects every completion with a 409 — the lease then expires,
    // the run times out, the arrival mark never moves, and the identical window
    // is served again forever.
    externalClaimedBy = encodeExternalAutomationClaimOwner(ctx, 'complete_window');
  }

  // ============================================
  // STEP 6: Wrap all DB operations in a transaction
  // ============================================
  // Deferred approvals persist a task with the window before their post-commit delivery.
  const deferredApprovals: DeferredMutation[] = [];
  let changedRecords = false;
  const result = await sql.begin(async (tx) => {
    if (externalClaimedBy !== null) {
      // Claim and complete in one transaction. A downstream write failure must
      // return an externally opened run to pending instead of stranding it as
      // running until stale-run recovery.
      const claimed =
        tokenRunId != null
          ? await claimPendingAutomationRun(tx, {
              runId,
              automationId,
              claimedBy: externalClaimedBy,
              status: 'running',
            })
          : false;
      if (!claimed) {
        const [state] = await tx<{ status: string; claimed_by: string | null }>`
          SELECT status, claimed_by
          FROM runs
          WHERE id = ${runId}
            AND automation_id = ${automationId}
            AND run_type = ${callerRunType}
          LIMIT 1
        `;
        if (state?.status === 'pending' && tokenRunId == null) {
          throw new ToolUserError(
            `Automation run ${runId} requires a run-bound window_token. Read it with knowledge.read({ automation_id: ${automationId}, run_id: ${runId} }).`,
            409
          );
        }
        const retryingOwnClaim =
          (state?.status === 'claimed' || state?.status === 'running') &&
          state.claimed_by === externalClaimedBy;
        const alreadyCompleted = state?.status === 'completed';
        if (!retryingOwnClaim && !alreadyCompleted) {
          throw new ToolUserError(
            state?.claimed_by
              ? `Automation run ${runId} is already claimed by another executor.`
              : `Automation run ${runId} could not be claimed; retry after the active run clears.`,
            409
          );
        }
      }
    }

    // `reaction_script_compiled` is read under the same row lock as the
    // schedule so the decision to queue a reaction is made from the state this
    // transaction commits against, not from a post-commit re-read that could
    // observe a script cleared in between.
    const [lockedAutomation] = await tx<{
      schedule: string | null;
      reaction_script_compiled: string | null;
      delivery_target: { connection_id: number; channel_id: string } | null;
    }>`
      SELECT schedule, reaction_script_compiled, delivery_target FROM automations
      WHERE id = ${automationId} AND organization_id = ${automationOrgId}
      FOR UPDATE
    `;
    if (!lockedAutomation) throw new ToolUserError(`Automation ${automationId} not found.`, 404);
    const [lockedRun] = await tx<{
      status: string;
      expires_at: string | Date | null;
      claimed_by: string | null;
    }>`
      SELECT status, expires_at, claimed_by
      FROM runs
      WHERE id = ${runId}
        AND organization_id = ${automationOrgId}
        AND automation_id = ${automationId}
        AND run_type = ${AUTOMATION_RUN_TYPE}
      FOR UPDATE
    `;
    if (!lockedRun) {
      throw new ToolUserError(`Automation run ${runId} not found.`, 404);
    }
    if (lockedRun.status === 'completed') {
      // Idempotent replay. The reaction was queued by whichever transaction won
      // the completion transition; re-queueing here would double-fire it,
      // because the scheduler's idempotency index only covers in-flight rows.
      return {
        action: 'complete_window' as const,
        automation_id: String(automationId),
        run_id: runId,
        window_start,
        window_end,
        content_linked: 0,
        completed_now: false,
        queues_reaction: false,
        reaction_task_run_id: undefined,
      };
    }
    if (lockedRun.expires_at != null) {
      const leaseExpiresAt = new Date(lockedRun.expires_at).toISOString();
      if (!tokenPayloads.some((token) => token.run_id === runId && token.lease_expires_at === leaseExpiresAt)) {
        throw new ToolUserError('window_token does not own the current Automation lease.', 409);
      }
      if (new Date(lockedRun.expires_at).getTime() <= Date.now()) {
        throw new ToolUserError('Automation window lease has expired.', 409);
      }
    }
    if (lockedRun.status !== 'running' && lockedRun.status !== 'claimed') {
      throw new ToolUserError(`Automation run ${runId} is no longer completable.`, 409);
    }
    if (externalClaimedBy !== null && lockedRun.claimed_by !== externalClaimedBy) {
      throw new ToolUserError(
        `Automation run ${runId} is already claimed by another executor.`,
        409
      );
    }

    // ============================================
    // STEP 8: Link content to window
    // ============================================
    if (batchContentIds.length > 0) {
      const firstLinkId = await getNextNumericId(tx, 'automation_run_events');
      // One array parameter keeps the statement below the driver limit
      // regardless of how many signed pages the caller completed.
      await tx`
        INSERT INTO automation_run_events (id, run_id, event_id, automation_id, created_at)
        SELECT ${firstLinkId}::bigint + item.position - 1, ${runId},
          item.event_id, ${automationId}, NOW()
        FROM unnest(${pgBigintArray(batchContentIds)}::bigint[])
          WITH ORDINALITY AS item(event_id, position)
        ON CONFLICT DO NOTHING
      `;
    }

    // The content this window_token actually granted. Promotion (8.5) validates
    // agent-supplied content references against it.
    const validContentIds = new Set(batchContentIds);
    await recordCompletedReads(tx, automationOrgId, runId, tokenPayloads.flatMap((token) => token.source_pages ?? []));
    // All declared event rows and the change set quote the same window. Read
    // under the run's lock, after its events and feeds were recorded above.
    const sourceAccess = Object.keys(outputs ?? {}).length
      ? (await loadAutomationRunAccess(tx, automationOrgId, { automationId: Number(automationId), runId }))?.sources
      : undefined;

    // ============================================
    // STEP 8.5: Persist declared entity and event outputs atomically with the run.
    // ============================================
    const entityChanges = [] as Array<{
      entityId: number;
      name: string;
      kind: 'created' | 'updated' | 'denied';
      applied: Record<string, unknown>;
      denied?: { source: 'policy' | 'rule'; reason: string };
    }>;
    const subscribedWorkspaceEventTypes = await findSubscribedWorkspaceEventTypes(
      automationOrgId,
      Object.values(outputs ?? {}).flatMap((output) =>
        'event' in output ? [output.event] : []
      ),
      tx
    );
    const workspaceEventActivations: WorkspaceEventActivationTaskPayload[] = [];
    const eventsPersisted: Array<{ id: number; semantic_type: string; change: string }> = [];
    for (const [outputName, output] of Object.entries(outputs ?? {})) {
      if ('entity' in output) {
        const promote = await promoteAutomationEntityOutput({
          tx,
          extractedData,
          outputName,
          output,
          automationId: Number(automationId),
          organizationId: automationOrgId,
          runId,
          parentEntityId,
          createdBy: automationCreatedBy,
          validContentIds,
        });
        for (const deferred of promote.deferred) {
          if (!deferred.enqueue) {
            throw new Error('Deferred mutation has no durable handoff');
          }
          await deferred.enqueue(tx, ctx);
          deferredApprovals.push(deferred);
        }
        entityChanges.push(...promote.changes);
      } else {
        const persistedEvents = await persistAutomationEventOutput({
          tx,
          ctx,
          rows: extractedData[outputName],
          outputName,
          output,
          automationId: Number(automationId),
          versionId: resolvedVersionId,
          organizationId: automationOrgId,
          runId,
          boundEntityIds,
          validContentIds,
          sourceAccess,
          occurredAt: producedAt,
          createdBy: automationCreatedBy,
        });
        for (const event of persistedEvents) {
          eventsPersisted.push({
            id: Number(event.id),
            semantic_type: event.semantic_type,
            change: event.change,
          });
          if (
            event.change === 'unchanged' ||
            event.change === 'state_updated' ||
            !subscribedWorkspaceEventTypes.has(output.event)
          ) {
            continue;
          }
          workspaceEventActivations.push({
            organizationId: automationOrgId,
            eventId: Number(event.id),
            rootEventIds:
              workspaceEventCausality.rootEventIds.length > 0
                ? workspaceEventCausality.rootEventIds
                : [Number(event.id)],
            causalAutomationIds: workspaceEventCausality.causalAutomationIds,
            depth: workspaceEventCausality.depth,
          });
        }
      }
    }
    await enqueueWorkspaceEventActivations(tx, workspaceEventActivations);

    // One run-level change set covers every entity output.
    if (entityChanges.length > 0) {
      changedRecords = entityChanges.some((change) => change.kind !== 'denied');
      // Count each kind explicitly. Deriving one by subtraction silently
      // mislabels every kind added later — `denied` would have counted as
      // `updated`, reporting a refusal as a write.
      const createdCount = entityChanges.filter((c) => c.kind === 'created').length;
      const updatedCount = entityChanges.filter((c) => c.kind === 'updated').length;
      const deniedCount = entityChanges.filter((c) => c.kind === 'denied').length;
      const deniedSuffix = deniedCount > 0 ? ` + ${deniedCount} denied` : '';
      // The digest quotes this event. Protect its stored copy as well. A denial
      // can carry no entity (a refused CREATE never got an id), so the timeline
      // links only the rows that exist.
      const access = await inheritEventAccess(
        tx, automationOrgId, entityChanges.map((c) => c.entityId).filter((id) => id > 0),
        undefined, undefined, sourceAccess,
      );
      // The run row is locked and this insert commits with its completion, so no
      // earlier attempt can have written this run's change set.
      const changeSet = await insertEvent(
        {
          ...access,
          organizationId: automationOrgId,
          originId: `run_${runId}_changeset`,
          title: `Automation applied ${createdCount} new + ${updatedCount} updated${deniedSuffix}`,
          content: `This run created ${createdCount} and updated ${updatedCount} entities${
            deniedCount > 0 ? `; ${deniedCount} denied` : ''
          }.`,
          semanticType: 'change_set',
          runId,
          automationId: Number(automationId),
          automationVersionId: resolvedVersionId,
          metadata: {
            ...access.metadata,
            _lobu_idempotency_key: automationChangeSetIdempotencyKey(Number(automationId), runId),
            kind: 'automation_change_set',
            automation_id: Number(automationId),
            created_count: createdCount,
            updated_count: updatedCount,
            denied_count: deniedCount,
            changes: entityChanges,
          },
          createdBy: automationCreatedBy,
        },
        { sql: tx }
      );
      eventsPersisted.push({
        id: Number(changeSet.id),
        semantic_type: 'change_set',
        change: changeSet.change,
      });
    }

    // With no model named, the executor comes from how the run was dispatched:
    // a run pinned to a device ran on that device's CLI, whose own completion
    // report may never arrive to correct a placeholder.
    const [completedRun] = await tx`
      UPDATE runs
      SET status = 'completed',
          outcome = ${classifyRunOutcome({ status: "completed" })},
          action_output = ${tx.json(extractedData)},
          approved_input = COALESCE(approved_input, '{}'::jsonb) || ${tx.json({
            window_start,
            window_end,
          })}::jsonb,
          model_used = COALESCE(
            ${explicitProvenanceModel},
            NULLIF(model_used, 'external-client'),
            CASE
              WHEN dispatched_message_id IS NOT NULL THEN 'lobu-agent'
              WHEN approved_input->>'device_worker_id' IS NOT NULL
                THEN 'device-cli' || COALESCE(
                  ':' || NULLIF(btrim(approved_input->>'agent_kind'), ''),
                  ''
                )
              ELSE 'external-client'
            END
          ),
          run_metadata = COALESCE(run_metadata, '{}'::jsonb) || ${tx.json({
            ...provenanceMetadata,
            content_analyzed: batchContentIds.length,
          })},
          completed_at = current_timestamp,
          error_message = NULL
      WHERE id = ${runId}
        AND automation_id = ${automationId}
        AND run_type = ${AUTOMATION_RUN_TYPE}
        AND status IN ('running', 'claimed')
        AND (
          ${externalClaimedBy}::text IS NULL
          OR claimed_by = ${externalClaimedBy}
        )
      RETURNING approved_input->>'dispatch_source' AS dispatch_source
    `;
    if (!completedRun) {
      throw new ToolUserError(`Automation run ${runId} is no longer completable.`, 409);
    }

    // Book the arrival range and advance the schedule only when we actually
    // did new work. Idempotent replays (no run transitioned) must not push
    // next_run_at forward, or each retry would shift the schedule. An event
    // window is a signal range, not arrival progress, so it never moves the mark.
    if (completedRun.dispatch_source !== 'event') {
      await bookCompletedArrivalWindow(tx, automationId, {
        windowStart: new Date(window_start),
        windowEnd: new Date(window_end),
        truncated: approvedInputRecord.window_truncated === true,
      });
    }

    // Reaction handoff, committed WITH the window. Reaching here means the
    // completion UPDATE matched, i.e. this transaction owns the single
    // `running|claimed -> completed` transition for the run — so the enqueue
    // happens exactly once per run without needing a durable claim of its own.
    const lifecycle = approvedInputRecord.automation_script as import('../../../automations/preparation').AutomationScriptSnapshot | undefined;
    const reactionScriptSnapshot = lifecycle
      ? (lifecycle.has_reaction ? lifecycle.source : null)
      : lockedAutomation.reaction_script_compiled;
    const queuesReaction = Boolean(reactionScriptSnapshot);
    let reactionTaskRunId: number | undefined;
    if (reactionScriptSnapshot) {
      reactionTaskRunId = await enqueueAutomationReaction(
        tx,
        {
          organizationId: automationOrgId,
          automationId: Number(automationId),
          sourceRunId: runId,
        },
        reactionScriptSnapshot
      );
    }

    // Built-in material-change digest (#3663), committed WITH the window under
    // the same single-transition gate: exactly one handoff per material run,
    // idempotent replays never reach here. Only applied writes count — denied
    // rows and zero-change runs enqueue nothing and stay silent. The digest
    // content and channel resolution happen in the post-commit task
    // (`automations/digest-task.ts`), so a delivery failure can never roll
    // back these entity writes.
    const digestTarget = lockedAutomation.delivery_target;
    const digestConnectionId =
      digestTarget && typeof digestTarget.connection_id === 'number'
        ? digestTarget.connection_id
        : null;
    const digestChannelId =
      digestTarget && typeof digestTarget.channel_id === 'string'
        ? digestTarget.channel_id
        : null;
    if (
      digestConnectionId != null &&
      Number.isSafeInteger(digestConnectionId) &&
      digestConnectionId > 0 &&
      digestChannelId
    ) {
      const digestMaterial = materialDigestChanges(entityChanges);
      if (digestMaterial.length > 0) {
        await enqueueAutomationDigest(tx, {
          organizationId: automationOrgId,
          automationId: Number(automationId),
          sourceRunId: runId,
          connectionId: digestConnectionId,
          channelId: digestChannelId,
          fingerprint: fingerprintMaterialDigestChanges(entityChanges),
        });
      }
    }

    logger.info(
      `[manage_automations] Completed run ${runId} for automation ${automationId} ` +
        `(${window_start} - ${window_end}), linked ${batchContentIds.length} content items`
    );

    return {
      action: 'complete_window' as const,
      automation_id: String(automationId),
      run_id: runId,
      window_start,
      window_end,
      content_linked: batchContentIds.length,
      completed_now: true,
      events_persisted: eventsPersisted,
      queues_reaction: queuesReaction,
      reaction_task_run_id: reactionTaskRunId,
    };
  });

  // Preserve immediate cards when delivery is healthy. Every intent already
  // has a transactional task, so a failed/lost response is retried durably.
  for (const deferred of deferredApprovals) {
    await deferred.queue(ctx, env).catch((err) =>
      logger.error(
        { err, automationId },
        '[complete-window] approval task will retry delivery'
      )
    );
  }

  if (changedRecords) {
    await logPrivateRunChange(
      { ...ctx, actingAutomationId: Number(automationId), actingRunId: runId },
      { tool: 'manage_automations', action: 'complete_window' },
    );
  }

  // The window committed, so a run queued behind this one is claimable now.
  if (result.completed_now) {
    await dispatchNextPendingAutomationRuns([Number(automationId)]);
  }

  // `queued` means the handoff committed inside the window transaction above,
  // NOT that the script ran: `automations/reaction-task.ts` executes it and
  // records the outcome on the `automation_reactions` log that `get_automation`
  // already surfaces. The task run id lets callers follow the durable handoff.
  const { queues_reaction: queuesReaction, ...completion } = result;
  return {
    ...completion,
    reaction_status: queuesReaction ? ('queued' as const) : ('skipped' as const),
  };
}
