import type { ReactionClient, ReactionContext } from "@lobu/connector-sdk";
import { runHelpers } from "./task-helpers.ts";
import { MAX_RANKED, TASK_REVIEW_SQL } from "./task-review.sql.ts";

/**
 * Ranks a workspace's open tasks and runs small helper subtasks under them.
 * Any Automation can add this to its own job: give it `TASK_REVIEW_SOURCES`,
 * `taskReviewPrompt` and `taskReviewInput`, then finish with `runTaskReview`.
 * The `action-list` view shows the result. The task type also needs the fields
 * and event kinds in `task-review.schema.ts`.
 */

export interface Pick {
  task_id: number;
  why: string;
  step: string;
}
export interface Suggestion {
  task_id: number;
  kind: "analysis" | "research" | "draft";
  title: string;
  body?: string;
}
export interface TaskReview {
  picks: Pick[];
  coverage: string;
  no_match_ids?: number[];
  subtasks?: Suggestion[];
}
export interface HelperStep {
  job: number;
  checkpoint: string;
  action: "pass" | "revise" | "decision" | "rewrite";
  text?: string;
}
export interface Candidate {
  task_id: number;
  updated_at: string;
  title: string;
  kind: string | null;
  evidence: string | null;
  suggested_next: string | null;
  can_prepare: boolean;
}
/** Reactions run on the full client; this read is missing from its type. */
export interface TaskReviewClient extends ReactionClient {
  automations: {
    get(input: { automation_id: string; page_size: number }): Promise<unknown>;
  };
}
export interface TaskReviewOptions {
  /** The workspace's task status for a helper subtask that was stopped. */
  stoppedStatus: string;
  /**
   * Whether the Automation's own job left room in the 200-call limit. Helpers
   * need up to 80 calls; without room they wait for the next run.
   */
  roomForHelpers?: (result: Record<string, unknown>) => boolean;
}

/** The longest ranking one run may publish. */
export const MAX_PICKS = 40;

const taskId = { type: "integer", minimum: 1 };
const line = { type: "string", minLength: 6, maxLength: 200 };

/** Add these to the Automation's result properties; both are optional. */
export const taskReviewInput = {
  home_review: {
    type: "object",
    description:
      "The ranking of sources.home_tasks. Leave it out when you did not rank.",
    additionalProperties: false,
    required: ["picks", "coverage"],
    properties: {
      picks: {
        type: "array",
        maxItems: MAX_PICKS,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["task_id", "why", "step"],
          properties: { task_id: taskId, why: line, step: line },
        },
      },
      coverage: { type: "string", minLength: 1, maxLength: 180 },
      no_match_ids: {
        type: "array",
        description:
          "Only when no task deserves a pick: every task ID you looked at.",
        maxItems: MAX_RANKED,
        items: taskId,
      },
      subtasks: {
        type: "array",
        description:
          "Up to three finished, safe pieces of work under current picks.",
        maxItems: 3,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["task_id", "kind", "title"],
          properties: {
            task_id: taskId,
            kind: { type: "string", enum: ["analysis", "research", "draft"] },
            title: { type: "string", minLength: 8, maxLength: 112 },
            body: { type: "string", minLength: 100, maxLength: 900 },
          },
        },
      },
    },
  },
  home_steps: {
    type: "array",
    description: "Checks and rewrites of sources.home_queue rows.",
    maxItems: 3,
    items: {
      type: "object",
      additionalProperties: false,
      required: ["job", "checkpoint", "action"],
      properties: {
        job: taskId,
        checkpoint: { type: "string", format: "date-time" },
        action: {
          type: "string",
          enum: ["pass", "revise", "decision", "rewrite"],
        },
        text: { type: "string", maxLength: 900 },
      },
    },
  },
};

const time = (value: unknown) => Date.parse(String(value));

type Ranking =
  | {
      state: "published";
      id: number;
      task_ids: number[];
      discarded: number;
    }
  | { state: "kept"; reason: string; id?: number; task_ids?: number[] }
  | { state: "no_review" };

async function publishRanking(
  ctx: ReactionContext,
  client: TaskReviewClient,
  review: TaskReview | undefined
): Promise<Ranking> {
  if (!review) return { state: "no_review" };
  if (!review.picks.length && !review.no_match_ids?.length)
    return { state: "kept", reason: "no_selection" };
  const windowEnd = time(ctx.window.window_end);
  const read = (await client.query(TASK_REVIEW_SQL.candidates)) as Candidate[];
  const candidates = read.slice(0, MAX_RANKED);
  const picks = new Map<number, Pick & { title: string }>();
  for (const pick of review.picks) {
    const task = candidates.find((row) => Number(row.task_id) === pick.task_id);
    // A task edited after the assistant read it was judged on old text.
    if (!task || time(task.updated_at) > windowEnd) continue;
    const why = pick.why.trim();
    const step = pick.step.trim();
    if (why.length < 6 || step.length < 6 || picks.has(pick.task_id)) continue;
    picks.set(pick.task_id, {
      task_id: pick.task_id,
      why,
      step,
      title: task.title,
    });
  }
  if (!picks.size) {
    const checked = new Set(review.no_match_ids);
    const complete =
      !review.picks.length &&
      candidates.length > 0 &&
      read.length <= MAX_RANKED &&
      checked.size === candidates.length &&
      candidates.every(
        (task) =>
          checked.has(Number(task.task_id)) &&
          time(task.updated_at) <= windowEnd
      );
    if (!complete) return { state: "kept", reason: "incomplete_review" };
  }
  const [latest] = (await client.query(TASK_REVIEW_SQL.latestChange)) as Array<{
    latest_task_id: number;
    last_task_change: string;
    review_date: string;
  }>;
  if (!latest || time(latest.last_task_change) > windowEnd)
    return { state: "kept", reason: "snapshot_changed" };
  const cycle = [
    new Date(latest.review_date).toISOString().slice(0, 10),
    latest.latest_task_id,
    new Date(latest.last_task_change).toISOString(),
    candidates.length,
  ].join("/");
  const ids = [...picks.keys()];
  const { content } = (await client.knowledge.read({
    semantic_type: "task.priority_review",
    limit: 1,
  })) as {
    content?: Array<{
      id: number;
      metadata?: { origin?: string; review_cycle?: string; picks?: Pick[] };
    }>;
  };
  const previous = content?.[0];
  if (
    previous?.metadata?.origin === "scheduled" &&
    previous.metadata.review_cycle === cycle &&
    JSON.stringify(previous.metadata.picks?.map((pick) => pick.task_id)) ===
      JSON.stringify(ids)
  )
    return {
      state: "kept",
      reason: "unchanged",
      id: previous.id,
      task_ids: ids,
    };
  const source = {
    automation_id: Number(ctx.window.automation_id),
    run_id: Number(ctx.window.run_id),
  };
  const now = new Date().toISOString();
  const coverage =
    (read.length > MAX_RANKED ? `First ${MAX_RANKED} records only. ` : "") +
    review.coverage.trim().slice(0, 150);
  const saved = await client.knowledge.save({
    title: `Home priorities · ${now.slice(0, 10)}`,
    content: [
      ...[...picks.values()].map((pick, index) =>
        [`${index + 1}. ${pick.title}`, pick.why, pick.step].join("\n")
      ),
      ...(picks.size ? [] : ["No current tasks stood out."]),
      coverage,
    ].join("\n\n"),
    semantic_type: "task.priority_review",
    entity_ids: ids,
    metadata: {
      picks: [...picks.values()].map(({ title: _, ...pick }) => pick),
      coverage,
      reviewed_at: now,
      origin: "scheduled",
      review_cycle: cycle,
      review_run: source.run_id,
      review_automation: source.automation_id,
      candidate_count: candidates.length,
    },
    idempotency_key: `home-priority-review:${source.automation_id}:${source.run_id}`,
    automation_source: source,
  });
  if (!saved.id) throw new Error("The ranking was not saved");
  return {
    state: "published",
    id: saved.id,
    task_ids: ids,
    discarded: review.picks.length - picks.size,
  };
}

/** Ranking and helpers never cost the Automation its own job. */
async function attempt<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    return {
      state: "failed" as const,
      code: (error as { code?: string })?.code ?? "FAILED",
      message: String((error as Error)?.message ?? error).slice(0, 180),
    };
  }
}

/**
 * Finish an Automation run that also reviews tasks. `job` is the Automation's
 * own work. It runs after the ranking, because a task it creates would make the
 * ranking look out of date, and before the helpers, which take the longest.
 */
export async function runTaskReview(
  ctx: ReactionContext,
  client: TaskReviewClient,
  options: TaskReviewOptions,
  job: () => Promise<Record<string, unknown>>
): Promise<Record<string, unknown>> {
  const review = ctx.extracted_data.home_review as TaskReview | undefined;
  const home = await attempt(() => publishRanking(ctx, client, review));
  const result = await job();
  // Only tasks in the ranking that now stands may get a helper.
  const ranked = "task_ids" in home ? home.task_ids : undefined;
  const accepted = review &&
    ranked && {
      ...review,
      picks: review.picks.filter((pick) => ranked.includes(pick.task_id)),
    };
  const collaboration =
    options.roomForHelpers?.(result) === false
      ? { state: "skipped", reason: "call_budget" }
      : await attempt(() => runHelpers(ctx, client, options, accepted));
  return { ...result, home, collaboration };
}
