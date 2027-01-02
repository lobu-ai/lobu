import { TASK_RUNNER } from "./task-runner.ts";

/**
 * Open tasks nobody holds, most important first. Empty while an offer younger
 * than an hour waits to be claimed, or once five tasks were offered in 24 hours.
 * The reaction reads this again before it writes, so a rule lives here once.
 */
const CANDIDATES = `SELECT t.id AS task_id, t.updated_at AS snapshot, left(t.metadata->>'home_result',300) AS previous_result, left(t.name,140) AS title, t.metadata->>'priority' AS priority, t.metadata->>'due_at' AS due_at,
  left(t.metadata->>'summary',500) AS summary, left(t.metadata->>'next_action',400) AS next_action,
  left(t.metadata->>'acceptance',400) AS acceptance, left(t.metadata->'work'->'versions'->-1->>'summary',300) AS latest_finding,
  left(t.metadata->>'home_note',300) AS owner_note
FROM entities t
WHERE t.entity_type='task' AND t.deleted_at IS NULL AND t.metadata->>'status'='open' AND NOT (t.metadata ? 'home_cycle')
  AND t.metadata->>'home_target' IS NULL AND t.metadata->>'home_claimed_by' IS NULL
  AND coalesce(t.metadata->>'home_feedback','') NOT IN ('not_relevant','later')
  AND coalesce(t.metadata->'work'->>'phase','') NOT IN ('accepted','stopped','needs_decision')
  AND NOT EXISTS (SELECT 1 FROM entity_relationships r
    JOIN entity_relationship_types k ON k.id=r.relationship_type_id
    LEFT JOIN entities b ON b.id=r.from_entity_id AND b.entity_type='task' AND b.deleted_at IS NULL
    WHERE r.to_entity_id=t.id AND r.deleted_at IS NULL AND k.deleted_at IS NULL
      AND k.slug='blocks' AND coalesce(b.metadata->>'status','')<>'done')
  AND NOT EXISTS (SELECT 1 FROM entities q WHERE q.entity_type='task' AND q.deleted_at IS NULL
    AND q.metadata->>'home_target'='${TASK_RUNNER}' AND q.metadata->>'status'='open'
    AND q.metadata->>'home_claimed_by' IS NULL AND NOT (q.metadata ? 'home_cycle')
    AND coalesce(q.metadata->>'home_feedback','') NOT IN ('not_relevant','later')
    AND coalesce(q.metadata->'work'->>'phase','') NOT IN ('accepted','stopped','needs_decision')
    AND concat_ws('',q.metadata->>'next_action',q.metadata->>'home_brief') ~ '[^[:space:]]'
    AND q.updated_at > current_timestamp - interval '1 hour')
  AND NOT EXISTS (SELECT e.id FROM events e WHERE e.semantic_type='change' AND e.created_at > current_timestamp-interval '24 hours'
  AND e.metadata->>'_lobu_event_type'='entity.updated' AND e.metadata->'changes' @> '[{"field":"home_target","old":null,"new":"${TASK_RUNNER}"}]'::jsonb
  AND EXISTS(SELECT 1 FROM entities t WHERE t.entity_type='task' AND t.id=ANY(e.entity_ids)) LIMIT 1 OFFSET 4)
ORDER BY CASE t.metadata->>'priority' WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, t.id DESC
LIMIT 40`;

export const TASK_HANDOFF_SQL = {
  candidates: CANDIDATES,
  already_handed_over: `SELECT t.id AS task_id, left(t.name,140) AS title, t.metadata->'work'->>'phase' AS work_phase, t.metadata->>'status' AS status, left(t.metadata->>'home_result',400) AS result,
  t.metadata->>'home_feedback' AS feedback, left(t.metadata->>'home_note',300) AS owner_note
FROM entities t
WHERE t.entity_type='task' AND t.deleted_at IS NULL AND NOT (t.metadata ? 'home_cycle') AND (t.metadata->>'home_target' IN ('${TASK_RUNNER}','bb') OR t.metadata->>'home_feedback' IS NOT NULL OR t.metadata->>'home_result' IS NOT NULL OR t.metadata->'work'->>'phase' IN ('accepted','stopped'))
AND EXISTS (SELECT 1 FROM (${CANDIDATES}) ready) ORDER BY t.updated_at DESC, t.id DESC LIMIT 12`,
  related_work: `SELECT t.id AS task_id, left(t.name,120) AS title, t.metadata->>'status' AS status, left(t.metadata->>'summary',160) AS detail, left(t.metadata->>'home_result',200) AS result FROM entities t WHERE t.entity_type='task' AND t.deleted_at IS NULL AND NOT (t.metadata ? 'home_cycle') AND (t.metadata->>'status' IN ('in_progress','blocked','review') OR (t.metadata->>'status'='open' AND t.metadata->>'home_target' IS NOT NULL) OR (t.metadata->>'status' IN ('done','dismissed') AND t.updated_at>=current_timestamp-interval '14 days')) AND EXISTS (SELECT 1 FROM (${CANDIDATES}) ready) ORDER BY (t.metadata->>'status' IN ('in_progress','blocked','review','open')) DESC,t.updated_at DESC LIMIT 40`,
} as const;
