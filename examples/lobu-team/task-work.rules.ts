import type { EntityWriteRow } from "@lobu/cli/config";

interface TaskWorkField {
  v?: unknown;
  phase?: unknown;
  ready_event_id?: unknown;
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
 * this module enforces only structural invariants.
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

  if (work.phase === "ready" && work.ready_event_id == null) {
    row.deny("task.work.phase 'ready' requires ready_event_id");
  }

  if (work.phase === "accepted" && work.accepted_event_id == null) {
    row.deny("task.work.phase 'accepted' requires accepted_event_id");
  }
}
