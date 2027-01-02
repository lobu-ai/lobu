import type { ReactionClient, ReactionContext } from "@lobu/connector-sdk";
import { TASK_HANDOFF_SQL } from "./task-handoff.sql.ts";
import { TASK_RUNNER } from "./task-runner.ts";

/** What the assistant returns: the one task to hand over, or nothing. */
export const input = {
  type: "object",
  properties: {
    handoff: {
      type: "object",
      description:
        "The one task to hand over. Leave it out when none is ready.",
      additionalProperties: false,
      required: ["task_id", "next_action", "acceptance"],
      properties: {
        task_id: { type: "integer", minimum: 1 },
        next_action: { type: "string", minLength: 20, maxLength: 400 },
        acceptance: { type: "string", minLength: 20, maxLength: 400 },
      },
    },
  },
};

interface Handoff {
  task_id: number;
  next_action: string;
  acceptance: string;
}
type Metadata = Record<string, unknown>;

/** The write is refused if any of these changed since the task was read. */
const GUARDED_FIELDS = [
  "status",
  "home_claimed_by",
  "home_target",
  "home_feedback",
  "home_note",
  "home_result",
  "home_brief",
  "summary",
  "priority",
  "next_action",
  "acceptance",
  "due_at",
  "source_reference",
  "work",
  "home_cycle",
];

/** The task, if it is still offerable and unchanged since the window closed. */
async function readCandidate(
  client: ReactionClient,
  id: number,
  windowEnd: string
): Promise<Metadata | null> {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const [row] = (await client.query(
    `SELECT e.metadata, e.updated_at FROM entities e
      JOIN (${TASK_HANDOFF_SQL.candidates}) allowed ON allowed.task_id = e.id
      WHERE e.id = ${id}`
  )) as Array<{ metadata: Metadata; updated_at: string }>;
  if (!row || !(Date.parse(row.updated_at) <= Date.parse(windowEnd)))
    return null;
  return row.metadata;
}

/** Offers one checked task to the runner, which looks for offers every hour. */
export default async function handOffTask(
  ctx: ReactionContext,
  client: ReactionClient
) {
  const { handoff } = ctx.extracted_data as { handoff?: Handoff };
  if (!handoff) return { state: "none_ready" };
  const id = Number(handoff.task_id);
  const before = await readCandidate(client, id, ctx.window.window_end);
  if (!before) return { state: "not_eligible", task_id: id };

  const offer: Metadata = {
    home_target: TASK_RUNNER,
    next_action: handoff.next_action.trim(),
    acceptance: handoff.acceptance.trim(),
  };
  await client.entities.update({
    entity_id: id,
    expected: Object.fromEntries(
      GUARDED_FIELDS.map((field) => [field, before[field] ?? null])
    ),
    metadata: offer,
    automation_source: {
      automation_id: Number(ctx.window.automation_id),
      run_id: Number(ctx.window.run_id),
    },
  });
  // A write held for approval changes nothing yet, so read the task back.
  const [saved] = (await client.query(
    `SELECT metadata FROM entities
      WHERE entity_type = 'task' AND deleted_at IS NULL AND id = ${id}`
  )) as Array<{ metadata: Metadata }>;
  const offered =
    !!saved &&
    Object.keys(offer).every((key) => saved.metadata[key] === offer[key]);
  return { state: offered ? "handed_over" : "unconfirmed", task_id: id };
}
