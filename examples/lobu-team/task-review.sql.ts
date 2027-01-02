/**
 * Reads behind the ranked task list and its helper subtasks. The Automation
 * sources below show an assistant what to judge; the reaction re-reads the same
 * rules when the assistant finishes, so a rule lives here once.
 *
 * A helper subtask is a `task` whose `home_cycle` records one small piece of
 * work: written by one app, checked by a different one.
 */

const live = (alias: string) =>
  `${alias}.entity_type='task' AND ${alias}.deleted_at IS NULL`;
const field = (alias: string, name: string) => `${alias}.metadata->>'${name}'`;
const cycle = (alias: string, name: string) =>
  `${alias}.metadata->'home_cycle'->>'${name}'`;

const RUNNING = "('write','review','revise')";
const CLOSED = "('done','dismissed','deferred')";
const REVIEW_DAY =
  "((current_timestamp AT TIME ZONE 'Europe/London') - interval '7 hours')::date";

const RETRY_TICK = "floor(extract(epoch from current_timestamp)/1800)::bigint";

/** An unfinished task blocks this one. */
const blocked = (task: string) => `EXISTS (
    SELECT 1 FROM entity_relationships r
    JOIN entity_relationship_types k ON k.id=r.relationship_type_id
    LEFT JOIN entities b ON b.id=r.from_entity_id AND ${live("b")}
    WHERE r.to_entity_id=${task}.id AND r.deleted_at IS NULL AND k.deleted_at IS NULL
      AND k.slug='blocks' AND coalesce(${field("b", "status")},'')<>'done')`;

/** A person or an Automation already handed this task to an agent. */
const assigned = (task: string) => `EXISTS (
    SELECT 1 FROM entity_relationships r
    JOIN entity_relationship_types k ON k.id=r.relationship_type_id
    WHERE (r.to_entity_id=${task}.id OR r.from_entity_id=${task}.id)
      AND r.deleted_at IS NULL AND k.deleted_at IS NULL
      AND k.slug IN ('assigned-to-agent','returned-to-agent'))`;

/** "Not now" hides a task for a day; "not relevant" hides it for good. */
const wanted = (task: string) =>
  `coalesce(${field(task, "home_feedback")},'')<>'not_relevant'
    AND (coalesce(${field(task, "home_feedback")},'')<>'later'
      OR (${field(task, "home_feedback_at")})::timestamptz<=current_timestamp-interval '24 hours')`;

/** Work in progress anywhere, which counts towards the limit of three. */
const OCCUPIED = `SELECT q.id FROM entities q
  WHERE ${live("q")} AND (
    (${cycle("q", "phase")} IN ${RUNNING} AND ${field("q", "status")}='in_progress')
    OR (${field("q", "status")} IN ('open','review','in_progress')
      AND (${field("q", "home_target")} IS NOT NULL OR ${field("q", "home_claimed_by")} IS NOT NULL)
      AND ${field("q", "home_result")} IS NULL))
  ORDER BY q.id LIMIT 4`;

/** A helper may start on this task now. */
const CAN_PREPARE = `coalesce((
    ${field("t", "status")}='open' AND length(trim(${field("t", "summary")}))>=25
    AND ${field("t", "home_revision")} IS NULL AND ${field("t", "home_brief")} IS NULL
    AND ${field("t", "home_offered_at")} IS NULL AND ${field("t", "home_claimed_at")} IS NULL
    AND ${field("t", "home_result")} IS NULL
    AND coalesce(${field("t", "home_note")},'')=''
    AND lower(left(trim(t.name),5)) NOT IN ('test ','test:','demo ','demo:','test-','[test','[demo')
    AND NOT EXISTS (SELECT 1 FROM entities d WHERE ${live("d")} AND d.id<>t.id AND d.name=t.name
      AND ${field("d", "status")} NOT IN ('dismissed','deferred'))
    AND NOT EXISTS (SELECT 1 FROM entities c WHERE ${live("c")} AND c.parent_id=t.id
      AND NOT (c.metadata ? 'home_cycle') AND coalesce(${field("c", "status")},'') NOT IN ${CLOSED})
    AND NOT EXISTS (SELECT 1 FROM entities c WHERE ${live("c")} AND c.parent_id=t.id AND ${cycle("c", "v")}='1'
      AND (${cycle("c", "phase")} IN ${RUNNING}
        OR (${cycle("c", "phase")} IN ('done','stopped','decision') AND c.created_at>=current_timestamp-interval '30 days')
        OR (${cycle("c", "phase")}='paused' AND (
          c.created_at>=current_timestamp-interval '24 hours'
          OR (${field("c", "status")} IN ('blocked','deferred') AND ${cycle("c", "draft")} IS NOT NULL
            AND ${cycle("c", "snapshot")}=to_char(t.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))))))
    AND NOT EXISTS (SELECT 1 FROM (${OCCUPIED}) seats OFFSET 2)
    AND NOT ${assigned("t")}
    AND NOT ${blocked("t")}
  ),false)`;

const RANKABLE = `${live("t")} AND NOT (t.metadata ? 'home_cycle')
  AND ${field("t", "status")} IN ('open','review')
  AND ${field("t", "home_target")} IS NULL AND ${field("t", "home_claimed_by")} IS NULL
  AND ${wanted("t")}`;
const RANK_ORDER = `CASE WHEN ${field("t", "home_feedback")} IN ('useful','note') THEN 0
    WHEN ${field("t", "priority")}='critical' THEN 1 WHEN ${field("t", "priority")}='high' THEN 2 ELSE 3 END,
  t.updated_at DESC, t.id DESC`;

const waitingForBlocker = `${cycle("j", "phase")}='paused' AND ${cycle("j", "reason")}='Waiting for a blocker.'
      AND ${field("p", "status")} IS DISTINCT FROM 'blocked'
      AND NOT ${blocked("j")} AND NOT ${blocked("p")} AND NOT ${assigned("p")}`;
const newChoice = `coalesce(${field("j", "home_choice")},'')<>coalesce(${cycle("j", "acted")},'')`;

/** Helper subtasks that need a look: running, just decided, or unblocked. */
const NEEDS_LOOK = `${live("j")} AND ${cycle("j", "v")}='1' AND (
    ${assigned("j")}
    OR (${cycle("j", "phase")} IN ${RUNNING} AND ${field("j", "status")}='in_progress')
    OR (${field("j", "status")}='blocked' AND (${newChoice} OR (${waitingForBlocker}))))
  ORDER BY CASE WHEN ${newChoice} THEN 0 WHEN ${cycle("j", "phase")} IN ${RUNNING} THEN 1 ELSE 2 END,
    j.updated_at, j.id LIMIT 12`;

const LATEST_CHANGE = `SELECT t.id AS latest_task_id, t.updated_at AS last_task_change,
    ${REVIEW_DAY} AS review_date
  FROM entities t WHERE ${live("t")} AND NOT (t.metadata ? 'home_cycle')
  ORDER BY t.updated_at DESC, t.id DESC LIMIT 1`;

/** One more than the assistant is shown, so a longer list is reported. */
export const MAX_RANKED = 120;

const HELPER_JOB = `SELECT j.id, j.parent_id, j.updated_at, j.slug, j.name, j.metadata,
    p.updated_at AS parent_at, ${field("p", "status")} AS parent_status,
    ${field("p", "home_revision")} AS parent_revision, ${field("p", "home_claimed_by")} AS parent_claim,
    ${field("p", "home_target")} AS parent_target,
    (${field("p", "status")} IN ('open','review') AND ${wanted("p")}) AS ok,
    ${blocked("p")} AS parent_blocked, ${blocked("j")} AS child_blocked, ${assigned("p")} AS parent_busy
  FROM entities j LEFT JOIN entities p ON p.id=j.parent_id AND ${live("p")}`;

/** What the reaction reads again before it saves anything. */
export const TASK_REVIEW_SQL = {
  candidates: `SELECT t.id AS task_id, t.updated_at, left(t.name,110) AS title,
    ${field("t", "kind")} AS kind, left(${field("t", "summary")},200) AS evidence,
    left(${field("t", "next_action")},155) AS suggested_next, ${CAN_PREPARE} AS can_prepare
  FROM entities t WHERE ${RANKABLE} ORDER BY ${RANK_ORDER} LIMIT ${MAX_RANKED + 1}`,
  latestChange: LATEST_CHANGE,
  jobs: `${HELPER_JOB} WHERE ${NEEDS_LOOK}`,
  job: (id: number) => `${HELPER_JOB} WHERE ${live("j")} AND j.id=${id}`,
  occupied: OCCUPIED,
  /** Results an app returned for a task a person offered it, not yet checked. */
  offered: `SELECT t.id AS task_id, t.name AS title, t.updated_at, ${field("t", "kind")} AS kind,
    ${field("t", "home_revision")} AS revision,
    ${field("t", "home_claimed_by")} AS app, ${field("t", "home_result")} AS body,
    ${field("t", "home_target")} AS target, ${field("t", "home_claimed_at")} AS claim_time
  FROM entities t WHERE ${live("t")} AND NOT (t.metadata ? 'home_cycle')
    AND ${field("t", "status")} IN ('open','review') AND ${wanted("t")}
    AND ${field("t", "home_revision")} IS NOT NULL AND ${field("t", "home_target")} IS NOT NULL
    AND ${field("t", "home_claimed_by")} IS NOT NULL
    AND length(trim(${field("t", "home_result")})) BETWEEN 100 AND 900
    AND lower(left(trim(${field("t", "home_result")}),7))<>'blocked'
    AND NOT ${blocked("t")} AND NOT ${assigned("t")}
    AND NOT EXISTS (SELECT 1 FROM entities c WHERE ${live("c")} AND c.parent_id=t.id
      AND (${cycle("c", "revision")}=${field("t", "home_revision")}
        OR (NOT (c.metadata ? 'home_cycle') AND ${field("c", "status")} NOT IN ${CLOSED})))
  ORDER BY t.updated_at, t.id LIMIT 4`,
};

/** Automation sources: what the assistant sees, and what makes a run due. */
export const TASK_REVIEW_SOURCES = {
  home_signal: LATEST_CHANGE,
  // Twelve tasks to a row keeps the whole list within the source's row limit.
  home_tasks: `SELECT chunk, jsonb_agg(rec ORDER BY (rec->>'task_id')::bigint DESC) AS tasks FROM (
    SELECT ((row_number() OVER (ORDER BY c.task_id DESC)-1)/12)::int AS chunk, jsonb_build_object(
      'task_id', c.task_id, 'title', c.title, 'priority', c.priority, 'due_at', c.due_at, 'status', c.status,
      'evidence', c.evidence, 'suggested_next', c.suggested_next, 'feedback', c.feedback,
      'feedback_note', c.feedback_note, 'can_prepare', c.can_prepare) AS rec FROM (
      SELECT t.id AS task_id, left(t.name,110) AS title, ${field("t", "priority")} AS priority,
        ${field("t", "due_at")} AS due_at, ${field("t", "status")} AS status,
        left(${field("t", "summary")},200) AS evidence, left(${field("t", "next_action")},155) AS suggested_next,
        ${field("t", "home_feedback")} AS feedback, left(${field("t", "home_note")},160) AS feedback_note,
        ${CAN_PREPARE} AS can_prepare
      FROM entities t WHERE ${RANKABLE} ORDER BY ${RANK_ORDER} LIMIT ${MAX_RANKED}
    ) c
  ) r GROUP BY chunk ORDER BY chunk LIMIT 10`,
  agent_offers: `SELECT t.id AS task_id, ${field("t", "home_target")} AS invited_app,
    ${field("t", "home_revision")} AS revision, ${field("t", "home_offered_at")} AS offered_at
  FROM entities t WHERE ${live("t")} AND ${field("t", "status")} IN ('open','review')
    AND ${field("t", "home_target")} IS NOT NULL AND ${field("t", "home_claimed_by")} IS NULL
    AND ${field("t", "home_revision")} IS NOT NULL AND ${field("t", "home_brief")} IS NOT NULL
  ORDER BY ${field("t", "home_offered_at")}, t.id LIMIT 10`,
  /** Drafts another app can check or fix now. */
  home_queue: `SELECT j.id AS job, ${field("j", "home_cycle_at")} AS checkpoint, ${cycle("j", "phase")} AS phase,
    ${cycle("j", "writer_name")} AS writer, ${cycle("j", "reviewer_name")} AS reviewer,
    ${cycle("j", "goal")} AS goal, ${cycle("j", "draft")} AS draft, ${cycle("j", "note")} AS note,
    left(${field("p", "summary")},400) AS evidence, left(${field("p", "next_action")},260) AS context,
    coalesce(${newChoice} OR (j.metadata->'home_response'->>'checkpoint'=${field("j", "home_cycle_at")}
      AND (j.metadata->'home_response'->>'action'<>'claim'
        OR (${field("j", "home_response_at")})::timestamptz>current_timestamp-interval '30 minutes')),false) AS has_response,
    ${RETRY_TICK} AS retry_tick
  FROM entities j JOIN entities p ON p.id=j.parent_id AND ${live("p")}
  WHERE ${live("j")} AND ${cycle("j", "v")}='1' AND ${cycle("j", "phase")} IN ${RUNNING}
    AND ${field("j", "status")}='in_progress'
    AND ${field("p", "status")} IN ('open','review') AND ${wanted("p")}
    AND NOT ${blocked("p")} AND NOT ${blocked("j")}
    AND ${cycle("j", "origin")}=p.id::text
    AND (${cycle("j", "snapshot")})::timestamptz=date_trunc('milliseconds',p.updated_at)
  ORDER BY j.id LIMIT 3`,
  // The half-hour tick makes a run due again when a helper has not answered.
  home_state: `SELECT j.id AS subtask, j.updated_at, p.updated_at AS parent_edit,
    CASE WHEN ${cycle("j", "phase")} IN ${RUNNING}
      THEN ${RETRY_TICK} ELSE 0 END AS retry_tick
  FROM entities j LEFT JOIN entities p ON p.id=j.parent_id AND ${live("p")}
  WHERE ${NEEDS_LOOK}`,
};
