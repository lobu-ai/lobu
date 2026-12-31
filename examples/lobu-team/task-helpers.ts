import type { ReactionContext } from "@lobu/connector-sdk";
import { MAX_RANKED, TASK_REVIEW_SQL } from "./task-review.sql.ts";
import type {
  Candidate,
  HelperStep,
  Pick,
  Suggestion,
  TaskReview,
  TaskReviewClient,
  TaskReviewOptions,
} from "./task-review.ts";

/**
 * Helper subtasks: one app writes a small private piece of text under a task,
 * a different app checks it. The subtask's `home_cycle` holds the state; its
 * result never changes the parent task.
 *
 *   write -> review -> done
 *              |  \-> decision (a person must choose)
 *              v
 *            revise -> review
 *
 * A change to the parent stops the subtask. Only a different app can miss
 * a review or revision. If none arrives, release the slot after the same
 * total wait as a first attempt and two retries, preserving the draft.
 */

const MAX_RUNNING = 3;
const ANSWER_DUE_MS = 45 * 60_000;
const MAX_RETRIES = 2;
const CLAIM_MS = 30 * 60_000;
const BLOCKED_REASON = "Waiting for a blocker.";

type RunningPhase = "write" | "review" | "revise";
type Phase = RunningPhase | "paused" | "decision" | "done" | "stopped";

interface Cycle {
  v: 1;
  /** Parent task, and its last edit when this work started. */
  origin: number;
  snapshot: string;
  source: "pick" | "offer";
  kind: Suggestion["kind"];
  goal: string;
  run: number;
  started: string;
  phase: Phase;
  resume?: RunningPhase;
  round: number;
  retries: number;
  reason?: string;
  writer?: string;
  writer_name?: string;
  written?: string;
  draft?: string;
  previous?: string;
  reviewer?: string;
  reviewer_name?: string;
  checked?: string;
  note?: string;
  /** The person's last choice that was carried out. */
  acted?: string;
  revision?: string;
  receipt?: number;
}
interface JobMetadata {
  status?: string;
  summary?: string;
  next_action?: string;
  home_cycle: Cycle;
  home_cycle_at: string;
  /** `accept|retry|stop/<nonce>`, written by the view. */
  home_choice?: string;
  home_response?: {
    app: string;
    action: "claim" | "write" | HelperStep["action"];
    checkpoint: string;
    text: string;
  };
  home_response_at?: string;
  home_target?: string;
  home_claimed_by?: string;
  home_feedback?: string;
  home_note?: string;
}
interface Job {
  id: number;
  parent_id: number;
  slug: string;
  metadata: JobMetadata;
  parent_at: string | null;
  parent_status: string | null;
  parent_revision: string | null;
  parent_claim: string | null;
  parent_target: string | null;
  ok: boolean;
  parent_blocked: boolean;
  child_blocked: boolean;
  parent_busy: boolean;
}
interface OfferedTask {
  task_id: number;
  kind: string | null;
  title: string;
  updated_at: string;
  revision: string;
  app: string;
  body: string;
  target: string;
  claim_time: string | null;
}
interface Actor {
  id: string;
  name: string;
  receipt?: number;
}
interface Edit {
  id: number;
  created_at: string;
  client_id?: string | null;
  client_name?: string | null;
  metadata?: {
    _lobu_event_type?: string;
    changes?: Array<{ field: string; new?: unknown }>;
  };
}

const isRunning = (phase: Phase): phase is RunningPhase =>
  phase === "write" || phase === "review" || phase === "revise";
const time = (value: unknown) =>
  value instanceof Date ? value.getTime() : Date.parse(String(value));
const iso = (value: string) => new Date(value).toISOString();
const plain = (value: unknown) =>
  String(value ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/** Text safe to store and show, or "" when it is not. */
function clean(value: unknown, min: number, max: number): string {
  if (typeof value !== "string") return "";
  const text = value.replace(/\r\n?/g, "\n").trim();
  // Links, addresses, control and bidi characters, credentials, long numbers.
  const unsafe =
    // biome-ignore lint/suspicious/noControlCharactersInRegex: rejects control and bidi characters in model output
    /(?:https?:\/\/|www\.|mailto:|[\w.+-]+@[\w.-]+\.[a-z]{2,}|[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]|-----BEGIN |(?:sk-|gh[oprsu]_|xox[baprs]-)[\w-]{12,}|\b\d{9,}\b)/i;
  return text.length < min || text.length > max || unsafe.test(text)
    ? ""
    : text;
}

/** A write that was held for approval or refused did not happen. */
function acknowledged<T extends object>(result: T): T {
  const outcome = result as {
    approval_queued?: boolean;
    blocked_fields?: unknown[];
    error?: unknown;
  };
  if (
    outcome.approval_queued ||
    outcome.blocked_fields?.length ||
    outcome.error
  )
    throw new Error("Write held or unconfirmed");
  return result;
}

/** Why this subtask may not continue as it is, if anything. */
function jobState(job: Job) {
  const meta = job.metadata;
  const cycle = meta.home_cycle;
  if (
    cycle.origin !== Number(job.parent_id) ||
    !job.slug.startsWith(`home-work-${cycle.origin}-`)
  )
    return "invalid";
  if (cycle.phase === "done" || cycle.phase === "stopped") return "closed";
  if (
    meta.status !== (isRunning(cycle.phase) ? "in_progress" : "blocked") ||
    meta.home_target ||
    meta.home_claimed_by ||
    meta.home_note ||
    meta.home_feedback
  )
    return "edited";
  if (
    !job.parent_at ||
    ["done", "dismissed", "deferred"].includes(job.parent_status ?? "")
  )
    return "obsolete";
  if (
    job.parent_status === "blocked" ||
    job.parent_blocked ||
    job.child_blocked ||
    job.parent_busy
  )
    return "blocked";
  const sameAssignment =
    cycle.source === "pick"
      ? !job.parent_target && !job.parent_claim
      : job.parent_target &&
        job.parent_claim &&
        job.parent_revision === cycle.revision;
  return job.ok &&
    sameAssignment &&
    time(job.parent_at) === time(cycle.snapshot)
    ? "ok"
    : "obsolete";
}

const nextStep = (cycle: Cycle) =>
  ({
    write: "Waiting for the first draft.",
    review: "A different app checks this draft.",
    revise: "Correct the draft from the review note.",
    paused: cycle.reason,
    decision: cycle.reason,
    done: "Review complete. The original task stays open.",
    stopped: cycle.reason,
  })[cycle.phase] ?? "";

async function saveJob(
  client: TaskReviewClient,
  job: { id: number; metadata: JobMetadata },
  next: Cycle,
  { stoppedStatus }: TaskReviewOptions
) {
  const status = isRunning(next.phase)
    ? "in_progress"
    : next.phase === "done"
      ? "done"
      : next.phase === "stopped"
        ? stoppedStatus
        : "blocked";
  const summary =
    [next.draft, next.note && `Review · ${next.note}`]
      .filter(Boolean)
      .join("\n\n") || next.goal;
  // Every field a person or another app could have changed meanwhile.
  const expected = Object.fromEntries(
    (
      [
        "home_cycle",
        "home_cycle_at",
        "home_response",
        "home_response_at",
        "home_choice",
        "home_target",
        "home_claimed_by",
        "home_feedback",
        "home_note",
        "status",
        "summary",
        "next_action",
      ] as const
    ).map((key) => [key, job.metadata[key] ?? null])
  );
  // One update, so an interrupted run never leaves half a step behind.
  acknowledged(
    await client.entities.update({
      entity_id: Number(job.id),
      expected,
      metadata: {
        home_cycle: next,
        summary,
        next_action: nextStep(next),
        status,
      },
    })
  );
}

/**
 * The same app counts as one even from another device or sign-in, and an app
 * that cannot be told apart counts as the same.
 */
function sameApp(a: Actor, id: string | undefined, name: string | undefined) {
  const app = (value: string | undefined) =>
    plain(value)
      .replace(/\s*\(lobu\)$/, "")
      .replace(/\s+on .*$/, "")
      .replace(/[^a-z0-9]/g, "");
  return (
    !id ||
    !app(name) ||
    !app(a.name) ||
    a.id === id ||
    app(a.name) === app(name)
  );
}

/** An app that cannot answer must not use up a retry or invalidate a checkpoint. */
function canAnswer(cycle: Cycle, actor: Actor) {
  if (cycle.phase === "review")
    return !sameApp(actor, cycle.writer, cycle.writer_name);
  return (
    isRunning(cycle.phase) &&
    (!cycle.reviewer || !sameApp(actor, cycle.reviewer, cycle.reviewer_name))
  );
}

/** The state after an app's answer, or null when the answer does not count. */
function answer(
  cycle: Cycle,
  actor: Actor,
  action: string,
  body: unknown,
  when: string,
  receipt?: number
): Cycle | null {
  if (!canAnswer(cycle, actor)) return null;
  const evidence = receipt ? { receipt } : {};
  if (cycle.phase === "review") {
    const note = clean(body, 32, 420);
    if (
      !["pass", "revise", "decision"].includes(action) ||
      !cycle.draft ||
      !note ||
      plain(note) === plain(cycle.draft)
    )
      return null;
    const checked = {
      ...cycle,
      reviewer: actor.id,
      reviewer_name: actor.name,
      note,
      checked: when,
      retries: 0,
      ...evidence,
    };
    if (action === "pass")
      return { ...checked, phase: "done", reason: "Checked independently" };
    if (action === "decision" || cycle.round >= 2)
      return {
        ...checked,
        phase: "decision",
        resume: "revise",
        reason:
          action === "decision"
            ? "The reviewer needs a decision."
            : "The second review still found a problem.",
      };
    return { ...checked, phase: "revise", reason: "Changes requested" };
  }
  const draft = clean(body, 100, 900);
  if (
    !(
      action === "rewrite" ||
      (action === "write" && cycle.phase === "write")
    ) ||
    !draft ||
    plain(draft) === plain(cycle.draft) ||
    plain(draft) === plain(cycle.goal)
  )
    return null;
  return {
    ...cycle,
    phase: "review",
    round: cycle.round + 1,
    retries: 0,
    writer: actor.id,
    writer_name: actor.name,
    draft,
    written: when,
    reason: "Awaiting an independent check",
    ...(cycle.draft ? { previous: cycle.draft } : {}),
    ...evidence,
  };
}

/**
 * The app that completed this run, as the run records it. The server records the
 * signed-in client, so one app cannot complete a run under another app's ID.
 */
async function runActor(
  client: TaskReviewClient,
  clientId: string | null | undefined
): Promise<Actor | null> {
  if (!clientId) return null;
  const id = `app:${clientId}`;
  // A token has no app registration; its calls carry the token's name instead.
  // With several tokens at work the name is a guess, so nobody is named.
  if (/^pat_\d+$/.test(clientId)) {
    const rows = (await client.query(
      `SELECT DISTINCT metadata->>'token_name' AS name FROM events
       WHERE created_at>=current_timestamp-interval '30 minutes' AND semantic_type='audit'
         AND origin_type='tool_invocation' AND title='run_sdk completed'
         AND metadata->>'token_type'='pat' AND metadata->>'token_name' IS NOT NULL LIMIT 2`
    )) as Array<{ name: string }>;
    return rows.length === 1 ? { id, name: rows[0]!.name.trim() } : null;
  }
  const calls = (await client.query(
    `SELECT id FROM events WHERE semantic_type='audit' AND origin_type='tool_invocation'
       AND client_id='${clientId.replaceAll("'", "''")}'
       AND created_at>=current_timestamp-interval '7 days' ORDER BY created_at DESC LIMIT 3`
  )) as Array<{ id: number }>;
  if (!calls.length) return null;
  const { content } = (await client.knowledge.read({
    content_ids: calls.map((call) => Number(call.id)),
  })) as { content?: Edit[] };
  const name = content?.find((call) => call.client_name)?.client_name?.trim();
  return name ? { id, name } : null;
}

/** A record's edits, newest first, with the app that made each one. */
async function editsOf(client: TaskReviewClient, id: number): Promise<Edit[]> {
  const { content } = (await client.knowledge.read({
    entity_id: id,
    semantic_type: "change",
    limit: 24,
    sort_by: "date",
    sort_order: "desc",
  })) as { content?: Edit[] };
  const edits = (content ?? []).filter(
    (edit) => edit.metadata?._lobu_event_type === "entity.updated"
  );
  if (!edits.length) return [];
  const rows = (await client.query(
    `SELECT id, client_id FROM events WHERE semantic_type='change'
       AND id IN (${edits.map((edit) => Number(edit.id)).join(",")}) LIMIT 24`
  )) as Array<{ id: number; client_id: string | null }>;
  const apps = new Map(rows.map((row) => [Number(row.id), row.client_id]));
  return edits.map((edit) => ({
    ...edit,
    client_id: apps.get(Number(edit.id)),
  }));
}
const changeTo = (edit: Edit, field: string) =>
  edit.metadata?.changes?.find((change) => change.field === field)?.new;

/** Who returned a result for an offered task: the app that also claimed it. */
async function offerWriter(
  client: TaskReviewClient,
  task: OfferedTask
): Promise<Actor | null> {
  if (
    !task.claim_time ||
    (task.target !== "open" && task.target !== task.app) ||
    !clean(task.body, 100, 900)
  )
    return null;
  const edits = await editsOf(client, Number(task.task_id));
  const claim = edits.find(
    (edit) =>
      changeTo(edit, "home_claimed_at") === task.claim_time &&
      changeTo(edit, "home_claimed_by") === task.app
  );
  const result = edits.find(
    (edit) => changeTo(edit, "home_result") === task.body
  );
  if (
    !claim?.client_id ||
    !claim.client_name ||
    result?.client_id !== claim.client_id ||
    Number(result.id) < Number(claim.id)
  )
    return null;
  return {
    id: `app:${claim.client_id}`,
    name: claim.client_name,
    receipt: Number(result.id),
  };
}

const responded = ({ home_response, home_cycle_at }: JobMetadata) =>
  home_response?.checkpoint === home_cycle_at ? home_response : undefined;

/**
 * The field only names a choice: apps can edit it too. Only a server-written
 * receipt of a signed-in person's click on Home authorizes the decision.
 * A receipt from before this checkpoint cannot be replayed against later work.
 */
async function verifiedChoice(
  client: TaskReviewClient,
  job: Job
): Promise<string | undefined> {
  const {
    home_choice: choice,
    home_cycle: cycle,
    home_cycle_at,
  } = job.metadata;
  if (
    !choice ||
    choice === cycle.acted ||
    !/^(accept|retry|stop)\/[^/]+$/.test(choice)
  )
    return undefined;
  const outcomes = ["applied", "pending_approval"]
    .map((outcome) => {
      const path = `metadata->'interaction'->'result'->'${outcome}'`;
      return `(${path}->>'entity_id'='${Number(job.id)}'
        AND ${path}->'fields'->>'home_choice'='${choice.replaceAll("'", "''")}')`;
    })
    .join(" OR ");
  const [receipt] = await client.query(
    `SELECT id FROM events
     WHERE semantic_type='audit' AND origin_type='view_interaction'
       AND entity_ids @> ARRAY[${Number(job.id)}]::bigint[]
       AND client_id IS NULL AND created_by IS NOT NULL
       AND created_at >= '${iso(home_cycle_at)}'::timestamptz
       AND metadata->'interaction'->>'surface'='web'
       AND metadata->'interaction'->>'view'='action-list'
       AND metadata->'interaction'->>'action'='decideWork'
       AND (${outcomes})
     ORDER BY id DESC LIMIT 1`
  );
  return receipt ? choice : undefined;
}

/** An answer an app saved on the subtask itself, after claiming it. */
async function savedAnswer(
  client: TaskReviewClient,
  job: Job
): Promise<Cycle | null> {
  const meta = job.metadata;
  const response = responded(meta);
  if (!response || response.action === "claim") return null;
  const edits = await editsOf(client, Number(job.id));
  const receipt = edits.find(
    (edit) => changeTo(edit, "home_response_at") === meta.home_response_at
  );
  if (!receipt?.client_id || !receipt.client_name) return null;
  const before = edits.find(
    (edit) =>
      Number(edit.id) < Number(receipt.id) && changeTo(edit, "home_response")
  );
  const claim =
    before && (changeTo(before, "home_response") as typeof response);
  if (
    claim?.action !== "claim" ||
    claim.checkpoint !== response.checkpoint ||
    claim.app !== response.app ||
    before?.client_id !== receipt.client_id ||
    time(receipt.created_at) - time(before.created_at) > CLAIM_MS
  )
    return null;
  return answer(
    meta.home_cycle,
    { id: `app:${receipt.client_id}`, name: receipt.client_name },
    response.action,
    response.text,
    iso(receipt.created_at),
    Number(receipt.id)
  );
}

/** Move one subtask along. Returns its phase, or why it stayed put. */
async function advance(
  client: TaskReviewClient,
  job: Job,
  steps: HelperStep[],
  actor: Actor | null,
  now: string,
  hasRoom: boolean,
  options: TaskReviewOptions
): Promise<string> {
  const meta = job.metadata;
  const cycle = meta.home_cycle;
  const state = jobState(job);
  if (state === "invalid" || state === "closed" || state === "edited")
    return state;
  const choice = await verifiedChoice(client, job);
  const command = choice?.split("/")[0];
  // An ignored choice counts as handled too, or Home would show it as queued
  // forever and hide the buttons a person needs to decide.
  const handled = !!meta.home_choice && meta.home_choice !== cycle.acted;
  const acted = handled ? { acted: meta.home_choice } : {};
  const waitsForBlocker = cycle.reason === BLOCKED_REASON;
  let next: Cycle | null = null;
  if (state === "obsolete" || command === "stop") {
    next = {
      ...cycle,
      ...acted,
      phase: "stopped",
      reason:
        command === "stop"
          ? "Stopped from Home."
          : "Parent or assignment changed. Check the current task.",
    };
  } else if (
    cycle.phase === "decision" &&
    command === "accept" &&
    cycle.draft
  ) {
    // The draft is finished either way, so a blocked parent does not matter.
    next = { ...cycle, ...acted, phase: "done", reason: "Accepted on Home" };
  } else if (
    !isRunning(cycle.phase) &&
    command !== "retry" &&
    (state === "blocked" || !waitsForBlocker)
  ) {
    // Nobody restarted it, so work waiting for a person keeps waiting.
    if (!handled) return cycle.phase;
    next = { ...cycle, ...acted };
  } else if (state === "blocked") {
    next = {
      ...cycle,
      ...acted,
      phase: "paused",
      resume: isRunning(cycle.phase) ? cycle.phase : (cycle.resume ?? "review"),
      reason: BLOCKED_REASON,
    };
  } else if (!isRunning(cycle.phase)) {
    if (!hasRoom) return "capacity";
    next = {
      ...cycle,
      ...acted,
      phase: cycle.resume ?? (cycle.draft ? "review" : "write"),
      retries: 0,
      reason: "Resumed",
    };
  } else {
    const claimed =
      responded(meta)?.action === "claim" &&
      time(now) - time(meta.home_response_at) < CLAIM_MS;
    if (claimed) return "claimed";
    next = await savedAnswer(client, job);
    const step = steps.find(
      (item) =>
        item.job === Number(job.id) && item.checkpoint === meta.home_cycle_at
    );
    if (!next && actor && step)
      next = answer(cycle, actor, step.action, step.text, now);
    if (!next) {
      // A verified response saved directly on the task takes precedence over
      // the app running triage, even when the writer picked up this window.
      const eligible = actor && canAnswer(cycle, actor);
      const attempts = eligible ? 1 : 1 + MAX_RETRIES - cycle.retries;
      if (time(now) - time(meta.home_cycle_at) < attempts * ANSWER_DUE_MS)
        return cycle.phase;
      next =
        eligible && cycle.retries < MAX_RETRIES
          ? {
              ...cycle,
              retries: cycle.retries + 1,
              reason: "Retrying after a missed handoff.",
            }
          : {
              ...cycle,
              phase: "paused",
              resume: cycle.phase,
              reason: eligible
                ? "No valid response after two retries."
                : "No eligible app available. Resume when another app can help.",
            };
    }
  }
  await saveJob(client, job, { ...next, ...acted }, options);
  return next.phase;
}

interface Plan {
  task: Candidate | OfferedTask;
  start: () => Cycle | null;
}

/** Work suggested with the ranking, written by the app that ranked. */
function suggestedPlans(
  review: TaskReview,
  candidates: Candidate[],
  actor: Actor | null,
  deadline: number,
  run: number,
  now: string
): Plan[] {
  const taken = new Set<string>();
  const plans: Plan[] = [];
  for (const work of review.subtasks ?? []) {
    const task = candidates.find((row) => Number(row.task_id) === work.task_id);
    const pick = review.picks.find((item) => item.task_id === work.task_id);
    const keys = [
      `${work.task_id}:${work.kind}`,
      plain(work.title),
      plain(work.body),
    ];
    if (
      !task?.can_prepare ||
      !pick ||
      time(task.updated_at) > deadline ||
      keys.some((key) => taken.has(key)) ||
      plans.filter((plan) => plan.task === task).length >= 2
    )
      continue;
    for (const key of keys) taken.add(key);
    plans.push({
      task,
      start: () => actor && suggestedCycle(task, pick, work, actor, run, now),
    });
  }
  return plans;
}

function suggestedCycle(
  task: Candidate,
  pick: Pick,
  work: Suggestion,
  actor: Actor,
  run: number,
  now: string
): Cycle | null {
  const goal = clean(work.title, 8, 112);
  const echoes = [
    task.evidence,
    task.suggested_next,
    task.title,
    work.title,
    pick.step,
    pick.why,
  ];
  if (
    !goal ||
    goal.includes("\n") ||
    plain(goal) === plain(task.title) ||
    echoes.some((text) => plain(text) === plain(work.body))
  )
    return null;
  return answer(
    {
      v: 1,
      origin: Number(task.task_id),
      snapshot: iso(task.updated_at),
      source: "pick",
      kind: work.kind,
      goal,
      run,
      started: now,
      phase: "write",
      round: 0,
      retries: 0,
    },
    actor,
    "write",
    work.body,
    now
  );
}

const offeredCycle = (
  task: OfferedTask,
  writer: Actor,
  run: number,
  now: string
): Cycle => ({
  v: 1,
  origin: Number(task.task_id),
  snapshot: iso(task.updated_at),
  source: "offer",
  kind: "analysis",
  goal: "Check the assigned result",
  run,
  started: now,
  phase: "review",
  revision: task.revision,
  round: 1,
  retries: 0,
  draft: task.body,
  writer: writer.id,
  writer_name: writer.name,
  written: iso(task.updated_at),
  receipt: writer.receipt,
});

async function createJob(
  client: TaskReviewClient,
  cycle: Cycle,
  kind: string | null,
  options: TaskReviewOptions
) {
  const token =
    cycle.source === "offer"
      ? `offer-${cycle.receipt}`
      : `${time(cycle.snapshot).toString(36)}-${cycle.kind}`;
  const slug = `home-work-${cycle.origin}-${token}`;
  const existing = await client.query(
    `SELECT id FROM entities WHERE parent_id=${cycle.origin} AND slug='${slug}' LIMIT 1`
  );
  if (existing.length) return { state: "duplicate" };
  const created = acknowledged(
    await client.entities.create({
      entity_type: "task",
      name: cycle.goal,
      parent_id: cycle.origin,
      slug,
      metadata: {
        ...(kind ? { kind } : {}),
        status: "in_progress",
        home_cycle: cycle,
        summary: cycle.draft || cycle.goal,
        next_action: nextStep(cycle),
      },
    })
  );
  const id = Number(created.entity?.id);
  const [job] = (await client.query(TASK_REVIEW_SQL.job(id))) as Job[];
  if (!job) throw new Error("The new subtask could not be read back");
  // Two runs can both see a free place. The lowest IDs keep theirs.
  const seats = (await client.query(TASK_REVIEW_SQL.occupied)) as Job[];
  const admitted = seats
    .slice(0, MAX_RUNNING)
    .some((seat) => Number(seat.id) === id);
  if (jobState(job) !== "ok" || !admitted) {
    await saveJob(
      client,
      job,
      {
        ...cycle,
        phase: "stopped",
        reason: "Parent or queue changed during pickup.",
      },
      options
    );
    return { id, state: "stopped" };
  }
  return { id, state: cycle.phase, parent: cycle.origin };
}

/** Advance existing helper subtasks, then start new ones while there is room. */
export async function runHelpers(
  ctx: ReactionContext,
  client: TaskReviewClient,
  options: TaskReviewOptions,
  review: TaskReview | undefined
) {
  const run = Number(ctx.window.run_id);
  const now = new Date().toISOString();
  const deadline = time(ctx.window.window_end);
  const { windows } = (await client.automations.get({
    automation_id: String(ctx.window.automation_id),
    page_size: 1,
  })) as { windows?: Array<{ run_id: number; client_id?: string | null }> };
  const latest = windows?.[0];
  if (Number(latest?.run_id) !== run) return { state: "stale_run" };
  const actor = await runActor(client, latest?.client_id);
  const issues: Array<{ id: number; code: string; detail?: string }> = [];
  const held = (id: number, error: unknown) =>
    issues.push({
      id: Number(id),
      code: (error as { code?: string })?.code ?? "HELD",
      detail: String((error as Error)?.message ?? error).slice(0, 110),
    });
  const room = async () =>
    MAX_RUNNING - (await client.query(TASK_REVIEW_SQL.occupied)).length;

  const steps = (ctx.extracted_data.home_steps ?? []) as HelperStep[];
  const changes: Array<[number, string]> = [];
  let free = await room();
  const jobs = (await client.query(TASK_REVIEW_SQL.jobs)) as Job[];
  for (const job of jobs.slice(0, 8)) {
    try {
      const phase = await advance(
        client,
        job,
        steps,
        actor,
        now,
        free > 0,
        options
      );
      const resumed =
        !isRunning(job.metadata.home_cycle.phase) &&
        ["write", "review", "revise"].includes(phase);
      if (resumed) free -= 1;
      changes.push([Number(job.id), phase]);
    } catch (error) {
      held(job.id, error);
    }
  }

  const plans: Plan[] = [];
  const offered = (await client.query(
    TASK_REVIEW_SQL.offered
  )) as OfferedTask[];
  for (const task of offered) {
    if (time(task.updated_at) > deadline) continue;
    try {
      const writer = await offerWriter(client, task);
      if (writer)
        plans.push({ task, start: () => offeredCycle(task, writer, run, now) });
    } catch (error) {
      held(task.task_id, error);
    }
  }
  if (review) {
    const candidates = (await client.query(
      TASK_REVIEW_SQL.candidates
    )) as Candidate[];
    plans.push(
      ...suggestedPlans(
        review,
        candidates.slice(0, MAX_RANKED),
        actor,
        deadline,
        run,
        now
      )
    );
  }

  const created: Array<Record<string, unknown>> = [];
  for (const { task, start } of plans) {
    if ((await room()) <= 0) break;
    try {
      const cycle = start();
      if (!cycle) {
        issues.push({
          id: Number(task.task_id),
          code: actor ? "CHECK_TEXT" : "NO_VERIFIED_WRITER",
        });
        continue;
      }
      created.push(await createJob(client, cycle, task.kind, options));
    } catch (error) {
      held(task.task_id, error);
    }
  }
  return { state: "ran", changes, created, issues, free: await room() };
}
