import type { EntityWriteRow } from "@lobu/cli/config";

interface TaskWorkField {
  v?: unknown;
  round?: unknown;
  phase?: unknown;
  winner_event_id?: unknown;
  accepted_event_id?: unknown;
}

interface TaskFields {
  work?: TaskWorkField | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Pure state invariants for `task.metadata.work`.
 *
 * Runs at the entity write seam across every caller (agents, API, views,
 * reconciler). Actor-based field locks live in `write_approval_policies`;
 * this module enforces only structural and monotonicity invariants.
 */
export default function taskWorkRules(row: EntityWriteRow<TaskFields>): void {
  const nextWork = row.next.work;
  if (nextWork === undefined || nextWork === null) {
    return;
  }

  if (!isPlainObject(nextWork)) {
    row.deny("task.work must be an object");
  }

  const work = nextWork as TaskWorkField;

  if (work.v !== 2) {
    row.deny(`task.work.v must be 2 (got ${String(work.v)})`);
  }

  if (
    typeof work.round !== "number" ||
    !Number.isInteger(work.round) ||
    work.round < 1
  ) {
    row.deny(
      `task.work.round must be an integer >= 1 (got ${String(work.round)})`
    );
  }

  const committedWork = row.committed.work;
  if (
    isPlainObject(committedWork) &&
    typeof committedWork.round === "number" &&
    Number.isInteger(committedWork.round) &&
    work.round < committedWork.round
  ) {
    row.deny(
      `task.work.round cannot decrease (${committedWork.round} -> ${work.round})`
    );
  }

  if (work.phase === "ready" && work.winner_event_id == null) {
    row.deny("task.work.phase 'ready' requires winner_event_id");
  }

  if (work.phase === "accepted" && work.accepted_event_id == null) {
    row.deny("task.work.phase 'accepted' requires accepted_event_id");
  }
}
