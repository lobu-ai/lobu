/**
 * Automation Feedback Utilities
 *
 * Queries user-submitted corrections on automation extraction results
 * and formats them for injection into future LLM prompts.
 */

import { getDb } from '../db/client';
import { CONTENT_TEXT_HEAD_CHARS } from './content-read-bounds';

// Read the same scoped timeline for the review UI and the next Automation
// window. Corrections in one transaction share NOW(), so the event id breaks
// ties in application order. Never cast untrusted event metadata to bigint.
export async function readAutomationFeedback(
  organizationId: string,
  automationId: number | string,
  limit: number,
  runId?: number | string
) {
  const sql = getDb();
  return sql`
    SELECT e.id, e.origin_id, e.run_id,
           e.metadata->>'field_path' AS field_path,
           e.metadata->>'mutation' AS mutation,
           e.metadata->'corrected_value' AS corrected_value,
           e.metadata->>'note' AS note,
           e.created_by, e.created_at,
           (w.approved_input->>'window_start')::timestamptz AS window_start,
           (w.approved_input->>'window_end')::timestamptz AS window_end
    FROM events e
    LEFT JOIN runs w ON w.id = e.run_id
    WHERE e.organization_id = ${organizationId}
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
      AND (w.id IS NULL OR (w.organization_id = e.organization_id AND w.automation_id = ${automationId}))
      ${runId == null ? sql`` : sql`AND e.run_id = ${runId}`}
    ORDER BY e.created_at DESC, e.id DESC
    LIMIT ${limit}
  `;
}

/** Prefer recent fields. Bound the lookback even if one field is edited repeatedly. */
export async function getRecentFeedbackSummary(
  organizationId: string,
  automationId: number | string,
  limit = 20
): Promise<string | undefined> {
  const feedback = await readAutomationFeedback(organizationId, automationId, limit * 5);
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
