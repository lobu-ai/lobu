/**
 * Automation Feedback Utilities
 *
 * Queries user-submitted corrections on automation extraction results
 * and formats them for injection into future LLM prompts.
 */

import { compileRunConnectionVisibility } from '../authz/connection-visibility';
import type { EventReadScope } from '../authz/event-read-scope';
import { recordSourceReads, type RunReader } from '../authz/private-reads';
import { getDb } from '../db/client';
import { CONTENT_TEXT_HEAD_CHARS } from './content-read-bounds';

/** How many of the newest corrections one read looks at. A page is at most 500. */
const FEEDBACK_LOOKBACK = 1000;

type FeedbackReadScope = Pick<EventReadScope, 'scope' | 'restrictions' | 'excludeOperationalTrail'> & {
  /** The Automation the caller is running as. */
  actingAutomationId?: number | null;
  reader: RunReader;
};

// Read the same scoped timeline for the review UI and the next Automation
// window. Corrections in one transaction share NOW(), so the event id breaks
// ties in application order. Never cast untrusted event metadata to bigint.
// A correction quotes its run's result, so it is readable exactly when that run
// is. An Automation without read blocks reads all its own: removing a connection
// must not make it forget what people corrected. Once retention deleted the run there are no sources left to check: only the
// Automation itself, and without read blocks its creator and the correction's
// author, still get it. An old one that lost its run link stays inside the workspace.
export async function readAutomationFeedback(
  read: FeedbackReadScope,
  automationId: number | string,
  limit: number,
  runId?: number | string
) {
  const sql = getDb();
  const isItself = Number(read.actingAutomationId) === Number(automationId);
  const readsDeletedRun = isItself ? sql`TRUE`
    : read.restrictions.length > 0 ? sql`FALSE`
    : sql`${read.scope.principal}::text IN (e.created_by, (SELECT created_by FROM automations WHERE id = ${automationId}))`;
  const feedback = await sql`
    WITH correction AS (
      SELECT e.id, e.origin_id, e.run_id, e.metadata, e.created_by, e.created_at
      FROM events e
      WHERE e.organization_id = ${read.scope.organizationId}
        AND e.semantic_type = 'correction'
        AND e.superseded_by IS NULL
        -- Match the partial index's key bound. All numeric Automation IDs fit.
        AND length(e.metadata->>'automation_id') <= 20
        AND e.metadata->>'automation_id' = ${String(automationId)}
        -- Saved notes use uc_ origins. Keep direct, legacy, and batch-rejection
        -- corrections when retention cleared their run links before the provenance migration.
        AND (
          e.run_id IS NOT NULL OR e.origin_id IS NULL OR left(e.origin_id, 5) = 'wwff_'
          OR (left(e.origin_id, 4) = 'run_' AND right(e.origin_id, 13) = '_batch_reject')
        )
        ${runId == null ? sql`` : sql`AND e.run_id = ${runId}`}
      -- Read from the index in this order, so a long history costs no more.
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT ${FEEDBACK_LOOKBACK}
    ), readable_run AS (
      -- Checking a run reads all its sources, so check each run once, newest
      -- correction first (OFFSET 0 keeps that order), and stop at the limit:
      -- the newest corrections cannot come from more runs than that.
      SELECT c.run_id
      FROM (
        SELECT run_id, max(created_at) AS newest FROM correction GROUP BY run_id ORDER BY newest DESC OFFSET 0
      ) c
      WHERE (
        SELECT TRUE FROM runs r
        WHERE r.id = c.run_id AND r.organization_id = ${read.scope.organizationId} AND r.automation_id = ${automationId}
          ${isItself && read.restrictions.length === 0 ? sql``
            : sql.unsafe(compileRunConnectionVisibility(read.scope, 'r', read.restrictions))}
      )
      ORDER BY c.newest DESC
      LIMIT ${limit}
    )
    SELECT e.id, e.origin_id, e.run_id,
           e.metadata->>'field_path' AS field_path,
           e.metadata->>'mutation' AS mutation,
           e.metadata->'corrected_value' AS corrected_value,
           e.metadata->>'note' AS note,
           e.created_by, e.created_at,
           (w.approved_input->>'window_start')::timestamptz AS window_start,
           (w.approved_input->>'window_end')::timestamptz AS window_end
    FROM correction e
    LEFT JOIN runs w ON w.id = e.run_id
    WHERE CASE
      WHEN e.run_id IS NULL THEN ${!read.excludeOperationalTrail}
      WHEN w.id IS NULL THEN ${readsDeletedRun}
      ELSE w.id IN (SELECT run_id FROM readable_run) END
    ORDER BY e.created_at DESC, e.id DESC
    LIMIT ${limit}
  `;
  const runIds = [...new Set(feedback.flatMap((row) => row.run_id == null ? [] : [Number(row.run_id)]))];
  await recordSourceReads(read.reader, 'earlier_run', { runIds });
  return feedback;
}

/** Prefer recent fields. Bound the lookback even if one field is edited repeatedly. */
export async function getRecentFeedbackSummary(
  read: FeedbackReadScope,
  automationId: number | string,
  limit = 20
): Promise<string | undefined> {
  const feedback = await readAutomationFeedback(read, automationId, limit * 5);
  const seen = new Set<string>();
  const lines: string[] = ['## Past Corrections from User Feedback'];
  for (const row of feedback) {
    const path = row.field_path as string;
    if (!path || seen.has(path)) continue;
    if (seen.size >= limit) break;
    seen.add(path);
    // Guard historical corrections whose source run is no longer available.
    const start = row.window_start
      ? new Date(row.window_start as string).toISOString().split('T')[0]
      : '?';
    const end = row.window_end
      ? new Date(row.window_end as string).toISOString().split('T')[0]
      : '?';
    const mutation = row.mutation as 'set' | 'remove' | 'add';
    const value = row.corrected_value;

    // Never pass a partial value off as a correction. An oversized edit
    // remains readable through getFeedback without blocking the whole window.
    const field = JSON.stringify(path);
    const prefix = `- Window ${start}–${end} (run ${row.run_id ?? '?'})`;
    let line: string;
    // A whole-run rejection (manage_operations.reject_batch) rather than a
    // single-field correction: the user turned down the run's proposals with a
    // reason (in `note`). Render it as guidance for the next run, not a field set.
    if (path === '$batch_reject') {
      line = `${prefix}: proposed changes rejected`;
    } else if (mutation === 'remove') {
      line = `${prefix}: drop ${field}`;
    } else if (mutation === 'add') {
      line = `${prefix}: append to ${field} — ${JSON.stringify(value)}`;
    } else {
      line = `${prefix}: ${field} → ${JSON.stringify(value)}`;
    }
    if (row.note) line += ` (note: ${JSON.stringify(row.note)})`;
    lines.push(line.length <= CONTENT_TEXT_HEAD_CHARS
      ? line
      : `${prefix}: oversized correction ${field.length <= 256 ? field : ''} omitted. Read automations.getFeedback for details.`);
  }

  return seen.size ? lines.join('\n') : undefined;
}
