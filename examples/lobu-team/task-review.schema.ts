/**
 * What the ranked task list and its helper subtasks store on a `task`, and the
 * event kinds they write. Spread `taskReviewFields` into the task type's
 * properties and `taskReviewEventKinds` into the `$member` event kinds.
 *
 * The `*_at` stamps are set by the server through the type's `x-lobu-stamps`,
 * which a config cannot declare. Set it once with `entitySchema.updateType`;
 * `lobu apply` keeps it.
 */
import { Type } from "@lobu/cli/config";
import { MAX_PICKS } from "./task-review.ts";

const hidden = (schema: Record<string, unknown>) =>
  Type.Optional(Type.Unsafe({ ...schema, "x-hidden": true }));
const text = (title: string, maxLength: number, description?: string) =>
  hidden({
    type: "string",
    title,
    maxLength,
    ...(description ? { description } : {}),
  });
const stamp = (title: string) =>
  hidden({ type: "string", format: "date-time", title, readOnly: true });

const part = (title: string, maxLength: number) => ({
  type: "string",
  title,
  maxLength,
});
const moment = (title: string) => ({
  type: "string",
  format: "date-time",
  title,
});
const number = (title: string) => ({ type: "integer", minimum: 0, title });
const choice = (title: string, values: string[]) => ({
  type: "string",
  title,
  enum: values,
});

/** Each stamp and the field whose changes it records. */
export const TASK_REVIEW_STAMPS = {
  home_feedback_at: "home_feedback",
  home_offered_at: "home_revision",
  home_claimed_at: "home_claimed_by",
  home_cycle_at: "home_cycle",
  home_response_at: "home_response",
};

export const taskReviewFields = {
  home_feedback: hidden({
    ...choice("Feedback", ["useful", "not_relevant", "later", "note"]),
    description: "Most recent response to the Home recommendation.",
  }),
  home_feedback_at: stamp("Feedback received"),
  home_note: text(
    "Feedback note",
    600,
    "What to change in future priorities. Visible to this workspace."
  ),
  home_target: text(
    "Offered to",
    255,
    "Connected app invited from Home. An open offer can be picked up by any eligible app."
  ),
  home_revision: hidden({ ...part("Offer reference", 80), minLength: 4 }),
  home_offered_at: stamp("Offer changed"),
  home_brief: text("Agent brief", 800, "Scope and result requested in Home."),
  home_claimed_by: text("Claimed by", 255),
  home_claimed_at: stamp("Claim changed"),
  home_result: text(
    "Agent update",
    900,
    "Latest outcome or blocker reported for the current assignment."
  ),
  home_choice: text(
    "Owner’s decision",
    92,
    "A one-use request to retry, stop or accept just this piece of work."
  ),
  home_cycle: hidden({
    type: "object",
    title: "Agent collaboration",
    additionalProperties: false,
    required: [
      "v",
      "origin",
      "snapshot",
      "run",
      "source",
      "kind",
      "phase",
      "started",
      "round",
      "retries",
      "goal",
    ],
    properties: {
      v: { type: "integer", title: "V", enum: [1] },
      origin: number("Origin"),
      snapshot: moment("Snapshot"),
      run: number("Run"),
      source: choice("Source", ["pick", "offer"]),
      kind: choice("Kind", ["analysis", "research", "draft"]),
      phase: choice("Phase", [
        "write",
        "review",
        "revise",
        "paused",
        "decision",
        "done",
        "stopped",
      ]),
      resume: choice("Resume", ["write", "review", "revise"]),
      reason: part("Reason", 200),
      goal: part("Goal", 112),
      started: moment("Started"),
      round: number("Round"),
      retries: number("Retries"),
      draft: part("Draft", 900),
      previous: part("Previous", 900),
      written: moment("Written"),
      writer: part("Writer", 270),
      writer_name: part("Writer name", 100),
      reviewer: part("Reviewer", 270),
      reviewer_name: part("Reviewer name", 100),
      checked: moment("Checked"),
      note: part("Note", 420),
      revision: part("Revision", 80),
      receipt: number("Receipt"),
      acted: part("Acted", 92),
    },
  }),
  home_cycle_at: stamp("Last change to the review"),
  home_response: hidden({
    type: "object",
    title: "Independent app response",
    additionalProperties: false,
    required: ["checkpoint", "action", "text", "app"],
    properties: {
      checkpoint: moment("Checkpoint"),
      action: choice("Action", [
        "claim",
        "write",
        "pass",
        "revise",
        "decision",
        "rewrite",
      ]),
      text: part("Text", 900),
      app: part("App", 255),
    },
  }),
  home_response_at: stamp("Last response from an app"),
};

const line = { type: "string", minLength: 6, maxLength: 200 };

export const taskReviewEventKinds = {
  "task.priority_review": {
    description:
      "A dated, ranked Home review of active tasks in this workspace.",
    metadataSchema: {
      type: "object",
      required: ["picks", "coverage", "reviewed_at", "origin"],
      properties: {
        picks: {
          type: "array",
          maxItems: MAX_PICKS,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["task_id", "why", "step"],
            properties: {
              task_id: { type: "integer", minimum: 1 },
              why: line,
              step: line,
            },
          },
        },
        coverage: { type: "string", minLength: 1, maxLength: 180 },
        reviewed_at: { type: "string", format: "date-time" },
        origin: { type: "string", enum: ["scheduled", "initial"] },
        candidate_count: { type: "integer", minimum: 0 },
      },
    },
  },
  "task.offered": {
    description:
      "A user offered a task to an app from Home. An offer alone is not a claim.",
  },
};
