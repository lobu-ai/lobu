/**
 * Shared helpers for automation reaction queries and tracking.
 */

import { getDb } from '../db/client';
import { compileRunConnectionVisibility } from '../authz/connection-visibility';
import type { EventReadScope } from '../authz/event-read-scope';
import { recordSourceReads, type RunReader } from '../authz/private-reads';
import { CONTENT_TEXT_HEAD_CHARS } from './content-read-bounds';
import { resolveActingPrincipal, listEntityApprovalPolicies } from '../authz/entity-policy';
import { evaluateConnectorPolicy } from '../authz/connector-policy';
import { listOperations } from '../operations/connector-operations';
import logger from './logger';
import { toPgTextDeep } from './pg-text';

/**
 * Fetch available connection operations for a set of entity IDs.
 */
export async function getAvailableOperations(
  entityIds: number[],
  organizationId: string,
  automationId: number
): Promise<
  Array<{
    connection_id: number;
    operation_key: string;
    name: string;
    kind: 'read' | 'write';
  }>
> {
  if (entityIds.length === 0) return [];
  const sql = getDb();
  const idsLiteral = `{${entityIds.map(Number).join(',')}}`;
  const rows = await sql`
    SELECT DISTINCT c.id as connection_id
    FROM connections c JOIN feeds f ON f.connection_id = c.id
    WHERE c.status = 'active' AND c.deleted_at IS NULL
      AND f.entity_ids && ${idsLiteral}::bigint[] AND f.deleted_at IS NULL
      AND c.organization_id = ${organizationId}
  `;
  const actor = await resolveActingPrincipal(sql, { organizationId, sessionAutomationId: automationId });
  const policies = await listEntityApprovalPolicies(organizationId, 'connector_action');

  const result: Array<{
    connection_id: number;
    operation_key: string;
    name: string;
    kind: 'read' | 'write';
  }> = [];
  for (const row of rows as Array<{ connection_id: number }>) {
    let operations: Awaited<ReturnType<typeof listOperations>>['operations'];
    try {
      ({ operations } = await listOperations({
        organizationId,
        connectionId: Number(row.connection_id),
        includeInputSchema: false,
        includeOutputSchema: false,
        limit: 1000,
        offset: 0,
      }));
    } catch (err) {
      // Reaction context is best-effort: one connection's unreachable MCP
      // upstream must not hide every other connection's operations.
      logger.warn(
        { err, connectionId: row.connection_id },
        'Skipping unavailable operations for reaction context'
      );
      continue;
    }
    for (const operation of operations) {
      // Skip only what is blocked for every input; a conditional Block still lets other inputs through.
      if (evaluateConnectorPolicy({ organizationId, connectionId: Number(row.connection_id), operation, actor, policies,
        unknownConditions: 'lenient' }).effect === 'deny') continue;
      result.push({
        connection_id: Number(row.connection_id),
        operation_key: operation.operation_key,
        name: operation.name,
        kind: operation.kind,
      });
    }
  }
  return result;
}

/** The window detail and next-run prompt share the same visibility boundary.
 * A proposal can include private inputs even if its run never executed.
 * Without the linked action we cannot establish the connection's visibility.
 */
export function visibleAutomationReactions(
  { scope, restrictions }: Pick<EventReadScope, 'scope' | 'restrictions'>,
  automationId: number | string
) {
  const sql = getDb();
  return sql`
    FROM automation_reactions wr
    JOIN automations owning_automation
      ON owning_automation.id = wr.automation_id
     AND owning_automation.organization_id = wr.organization_id
    JOIN runs source
      ON source.id = wr.source_run_id
     AND source.automation_id = wr.automation_id
     AND source.organization_id = wr.organization_id
    LEFT JOIN runs linked_run
      ON linked_run.id = wr.run_id
     AND linked_run.organization_id = wr.organization_id
     AND linked_run.automation_id = wr.automation_id
     AND linked_run.parent_run_id = wr.source_run_id
    LEFT JOIN runs decision
      ON decision.id = linked_run.id
     AND decision.run_type = 'internal'
     AND decision.action_key = 'agent_ask'
    WHERE wr.organization_id = ${scope.organizationId}
      AND wr.automation_id = ${automationId}
      ${sql.unsafe(compileRunConnectionVisibility(scope, 'source', restrictions))}
      ${sql.unsafe(compileRunConnectionVisibility(scope, 'linked_run', restrictions))}
      AND (wr.reaction_type <> 'action_executed' OR linked_run.run_type = 'action')
      AND (wr.run_id IS NULL OR linked_run.id IS NOT NULL)
  `;
}

/**
 * Build a human-readable summary of past automation reactions.
 */
export async function getPastReactionsSummary(
  read: Pick<EventReadScope, 'scope' | 'restrictions'> & { reader: RunReader | null },
  automationId: number | string,
  limit = 20
): Promise<string | undefined> {
  const sql = getDb();
  const reactions = await sql`
    SELECT wr.source_run_id, wr.reaction_type, wr.tool_name, wr.tool_args, wr.created_at,
           (source.approved_input->>'window_start')::timestamptz AS window_start,
           linked_run.id AS linked_id,
           linked_run.status, linked_run.approval_status,
           CASE WHEN linked_run.run_type = 'action'
                  AND linked_run.approval_status = 'rejected'
                  AND linked_run.status = 'cancelled'
                  AND NOT COALESCE(linked_run.run_metadata ? 'owner_review', false)
                THEN CASE WHEN length(linked_run.error_message) > 600
                          THEN '[oversized reason omitted]'
                          ELSE linked_run.error_message END
           END AS rejection_reason,
           decision.action_key AS decision_action_key,
           decision.action_input AS decision_input,
           decision.action_output AS decision_output,
           decision.error_message AS decision_error
    ${visibleAutomationReactions(read, automationId)}
    ORDER BY wr.created_at DESC, wr.id DESC
    LIMIT ${limit}
  `;
  if (reactions.length === 0) return undefined;
  if (read.reader) {
    const runIds = [...new Set(reactions.map((r) => Number(r.source_run_id)))];
    await recordSourceReads(read.reader, 'earlier_run', { runIds });
  }
  const lines: string[] = ['## Past Reactions'];
  for (const r of reactions) {
    const date = r.window_start
      ? new Date(r.window_start as string).toISOString().split('T')[0]
      : '?';
    const toolArgs = r.tool_args as Record<string, unknown> | null;
    const detail = toolArgs ? JSON.stringify(toolArgs) : '';
    // action_executed is the historical reaction name even for a proposal
    // still awaiting review. The linked run owns both independent outcomes.
    // Policy can also reject an action, so never infer a human preference.
    if (r.reaction_type === 'action_executed') {
      const outcome = `run ${r.linked_id}, approval=${r.approval_status}, status=${r.status}`;
      const request = detail.length <= CONTENT_TEXT_HEAD_CHARS
        ? detail
        : '[oversized request omitted]';
      const reason = r.rejection_reason ? ` — rejection reason: ${JSON.stringify(r.rejection_reason)}` : '';
      lines.push(`- Run ${date}: operation (${outcome})${reason} — requested: ${request}`);
      continue;
    }
    let decision = '';
    if (r.decision_action_key === 'agent_ask') {
      const proposal = r.decision_input as
        | { question?: string; context?: string }
        | null;
      const question = String(proposal?.question ?? 'Human review');
      const context = String(proposal?.context ?? '');
      decision = ` — Asked: ${question}`;
      if (context) {
        decision += ` | Context: ${context.slice(0, 600)}${context.length > 600 ? '…' : ''}`;
      }
      const approval = String(r.approval_status ?? '');
      const status = String(r.status ?? '');
      if (approval === 'approved' && status === 'completed') {
        const output = r.decision_output as
          | { answer?: Record<string, unknown> }
          | null;
        const answer = output?.answer ?? {};
        decision += ` — Human answered: ${JSON.stringify(answer)}`;
        if (answer.outcome === 'posted_edited' && !answer.final_text) {
          decision += ' (edited final text was not provided)';
        }
      } else if (approval === 'rejected') {
        decision += ` — Human rejected: ${String(r.decision_error ?? 'Rejected by user')}`;
      } else if (approval === 'expired') {
        // Expiry means no decision. Keep it explicit so the model never learns
        // an unattended question as negative preference feedback.
        decision += ' — Question expired without a human decision (neutral)';
      } else if (approval === 'withdrawn') {
        decision += ' — Withdrawn before a human decision (neutral)';
      } else {
        decision += ' — Awaiting human decision';
      }
    }
    lines.push(
      `- Run ${date}: ${r.reaction_type} via ${r.tool_name} ${detail}${decision}`
    );
  }
  return lines.join('\n');
}

/** Serialized-JSON cap for a reaction script's return value on its log row. */
export const REACTION_RESULT_MAX_BYTES = 16_384;

/**
 * The `tool_result` fields that carry a reaction script's return value:
 * `result` when it fits {@link REACTION_RESULT_MAX_BYTES}, else
 * `result_omitted: { bytes }` (the same shape `get_automation` uses for
 * `extracted_data_omitted`). `sandboxBytes` is the size of a value the sandbox
 * already withheld as over its own output limit. A `null`/`undefined` return
 * records nothing; a value JSON cannot represent records why it is missing.
 */
export function reactionScriptResultFields(
  value: unknown,
  sandboxBytes?: number
): { result?: unknown; result_omitted?: { bytes: number } | { reason: 'unserializable' } } {
  if (sandboxBytes !== undefined) return { result_omitted: { bytes: sandboxBytes } };
  if (value == null) return {};
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    json = undefined;
  }
  if (json === undefined) return { result_omitted: { reason: 'unserializable' } };
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > REACTION_RESULT_MAX_BYTES) return { result_omitted: { bytes } };
  // jsonb rejects NUL, and a failed insert would drop the whole log row.
  return { result: toPgTextDeep(JSON.parse(json)) };
}

/**
 * Track an automation reaction.
 *
 * A run-linked reaction is a durable feedback edge, not best-effort telemetry.
 * Serialize concurrent retries for the same edge and insert only when it is
 * missing. Callers that truly want fire-and-forget semantics can catch/log the
 * propagated error at their own boundary. Entries without a run handle retain
 * their historical best-effort semantics because they cannot be reconciled by a
 * later idempotent replay.
 */
export async function trackAutomationReaction(params: {
  organizationId: string;
  automationId: number;
  sourceRunId: number;
  reactionType: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  toolResult?: Record<string, unknown>;
  entityId?: number;
  runId?: number;
}): Promise<void> {
  const sql = getDb();
  if (params.runId != null) {
    const lockKey = [
      params.organizationId,
      params.automationId,
      params.sourceRunId,
      params.reactionType,
      params.toolName,
      params.runId,
    ].join(':');
    await sql.begin(async (tx) => {
      await tx`
        SELECT pg_advisory_xact_lock(
          hashtext('lobu:automation-reaction'),
          hashtext(${lockKey})
        )
      `;
      const matchingRuns = await tx`
        SELECT id
        FROM runs
        WHERE id = ${params.runId}
          AND organization_id = ${params.organizationId}
          AND automation_id = ${params.automationId}
          AND parent_run_id = ${params.sourceRunId}
        FOR KEY SHARE
      `;
      if (matchingRuns.length === 0) {
        throw new Error('Run provenance does not match the Automation feedback edge.');
      }
      await tx`
        INSERT INTO automation_reactions (
          organization_id, automation_id, source_run_id,
          reaction_type, tool_name, tool_args, tool_result, entity_id, run_id
        )
        SELECT
          ${params.organizationId}, ${params.automationId}, ${params.sourceRunId},
          ${params.reactionType}, ${params.toolName},
          ${tx.json(params.toolArgs)},
          ${params.toolResult ? tx.json(params.toolResult) : null},
          ${params.entityId ?? null},
          ${params.runId}
        WHERE NOT EXISTS (
          SELECT 1
          FROM automation_reactions
          WHERE organization_id = ${params.organizationId}
            AND automation_id = ${params.automationId}
            AND source_run_id = ${params.sourceRunId}
            AND reaction_type = ${params.reactionType}
            AND tool_name = ${params.toolName}
            AND run_id = ${params.runId}
        )
      `;
    });
    return;
  }
  await sql`
    INSERT INTO automation_reactions (
      organization_id, automation_id, source_run_id,
      reaction_type, tool_name, tool_args, tool_result, entity_id, run_id
    ) VALUES (
      ${params.organizationId}, ${params.automationId}, ${params.sourceRunId},
      ${params.reactionType}, ${params.toolName},
      ${sql.json(params.toolArgs)},
      ${params.toolResult ? sql.json(params.toolResult) : null},
      ${params.entityId ?? null},
      ${params.runId ?? null}
    )
  `.catch((err) => logger.error(err, 'Failed to track automation reaction'));
}
