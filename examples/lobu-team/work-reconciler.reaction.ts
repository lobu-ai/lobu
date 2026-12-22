import type { ReactionClient, ReactionContext } from "@lobu/connector-sdk";

export type WorkPhase =
  | "working"
  | "ready"
  | "needs_decision"
  | "accepted"
  | "paused"
  | "stopped";

export type WorkKind = "analysis" | "research" | "draft";
export type WorkReviewVerdict = "pass" | "revise" | "needs_decision";

/** The current version of one line of work: what it says now and who built it. */
export interface WorkVersionSummary {
  id: number;
  /** Position in its line; 3 means it replaced two earlier versions. */
  number: number;
  author: string;
  /** Everyone who wrote a version in this line, in order. */
  contributors: string[];
  kind: WorkKind;
  summary: string;
  pass: number;
  revise: number;
  reviewers: string[];
}

export interface TaskWorkState {
  v: 2;
  phase: WorkPhase;
  phase_at: string;
  deadline_at: string | null;
  task_fp: string;
  /** Normally one. More only when assistants took separate approaches. */
  versions: WorkVersionSummary[];
  /** What a person asked to change. */
  steer: string | null;
  ready_event_id: number | null;
  accepted_event_id: number | null;
  accepted_summary: string | null;
  decision_prompt: string | null;
  notified: boolean;
  /** Ask a person once a line grows to this many versions. */
  version_limit: number;
  /** Only versions newer than a person's change request can become ready. */
  versions_after_event_id: number;
  /** Only reviews newer than the task's last edit count. */
  reviews_after_event_id: number;
  acted_decision_id: string | null;
  last_decision_event_id: number;
}

export interface TaskWorkDecision {
  id: string;
  action: "accept" | "revise" | "stop";
  target_event_id?: number | null;
  note?: string | null;
}

export interface ReconcileTaskRecord {
  id: number;
  name: string;
  status: string;
  priority: string | null;
  /** Hash of the fields whose edits need the work checked again (`TASK_FP_SQL`). */
  task_fp: string;
  work: TaskWorkState | null;
  work_decision: TaskWorkDecision | null;
}

export interface ReconcileWorkEvent {
  id: number;
  semantic_type: "work.version" | "work.review" | "work.decision";
  origin_type: string | null;
  payload_text: string | null;
  metadata: Record<string, unknown> | null;
  client_id: string | null;
  client_name?: string | null;
  created_by: string | null;
  /** Earlier versions this one replaced, oldest first. */
  history?: ReconcileWorkEvent[];
  /** Already replaced; loaded because a person accepted it. */
  replaced?: boolean;
}

export interface TaskWorkPlan {
  changed: boolean;
  nextWork: TaskWorkState | null;
  needsNotify: boolean;
  reason: string;
}

export const MAX_LINES = 5;
/** Matches the task schema; one more would fail every later write. */
const MAX_NAMES_STORED = 20;
/** How long the latest version may wait for someone to check or improve it. */
export const WORKING_WINDOW_MS = 60 * 60_000;
export const NEEDS_DECISION_WINDOW_MS = 24 * 60 * 60_000;
/** Assistants that keep replacing each other's work are not converging. */
export const VERSIONS_BEFORE_ASKING = 8;
/** Reads are batched, so plan more tasks than one run may write. */
export const SELECT_LIMIT = 40;
export const WRITE_LIMIT = 15;
/** Per caller and task: enough for a corrected resubmission. */
const EVENTS_PER_CALLER = 10;
const READ_IDS = 25;
const READ_PAGE = 100;
/** Bounds one run's reads; no real line of work gets this long. */
const READ_PAGES_PER_CHUNK = 5;
export const MIN_CONTENT_LENGTH = 100;
export const MAX_CONTENT_LENGTH = 6000;
/**
 * Apps whose clicks count as a person's. OAuth client names are self-declared
 * and any local agent can use the CLI login, so this keeps honest assistants
 * from deciding for a person; it does not stop a hostile one. Decisions
 * therefore only ever change `task.work`.
 */
const DECISION_CLIENTS = new Set(["lobu cli", "bb"]);

const CLOSED_TASK_STATUSES = ["done", "deferred"];
/** Assistants may start work only on these; a person can ask on any task. */
const ELIGIBLE_PRIORITIES = ["critical", "high"];
const VALID_KINDS = new Set<unknown>(["analysis", "research", "draft"]);
const VALID_VERDICTS = new Set<unknown>(["pass", "revise", "needs_decision"]);

// Block secret tokens, control characters (except \t, \n, \r), and Unicode bidi overrides/isolates.
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}/,
  /\bghp_[A-Za-z0-9]{10,}/,
  /\bgho_[A-Za-z0-9]{10,}/,
  /\bgithub_pat_[A-Za-z0-9_]{10,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}/,
  /-----BEGIN\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
];
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character hygiene check
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const BIDI_CHAR_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;

// ---------------------------------------------------------------------------
// Hygiene, provenance and verification
// ---------------------------------------------------------------------------

export function normalizeActorName(name: string | null | undefined): string {
  if (!name) return "";
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

export function hasDisallowedContent(text: string): string | null {
  if (CONTROL_CHAR_RE.test(text)) return "control_chars";
  if (BIDI_CHAR_RE.test(text)) return "bidi_chars";
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(text)) return "secret_token";
  }
  return null;
}

export function validateWorkPayload(text: string | null | undefined): {
  ok: boolean;
  reason?: string;
} {
  if (typeof text !== "string") {
    return { ok: false, reason: "missing_payload" };
  }
  const trimmed = text.trim();
  if (trimmed.length < MIN_CONTENT_LENGTH) {
    return { ok: false, reason: "payload_too_short" };
  }
  if (trimmed.length > MAX_CONTENT_LENGTH) {
    return { ok: false, reason: "payload_too_long" };
  }
  const problem = hasDisallowedContent(trimmed);
  if (problem) {
    return { ok: false, reason: problem };
  }
  return { ok: true };
}

function validateSummaryText(summary: unknown, maxLength = 240): string | null {
  if (typeof summary !== "string") return null;
  const trimmed = summary.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return null;
  if (hasDisallowedContent(trimmed)) return null;
  return trimmed;
}

function sanitizeNote(note: unknown, maxLength = 600): string | null {
  if (typeof note !== "string") return null;
  const trimmed = note.trim();
  if (trimmed.length === 0) return null;
  if (hasDisallowedContent(trimmed)) return null;
  return trimmed.slice(0, maxLength);
}

function truncateText(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Shown for callers that events record without an app: tokens and workers. */
const UNIDENTIFIED = "Unidentified assistant";

/**
 * Who wrote an event, by app name. A reaction reads a replaced version with
 * the name but not the app id, and two logins of one app are one assistant
 * anyway, so the name is the identity throughout.
 */
function authorOf(
  event: Pick<ReconcileWorkEvent, "client_id" | "client_name">
): string | null {
  const name = event.client_name?.trim() || event.client_id;
  return name ? name.slice(0, 160) : null;
}

const isSameAssistant = (a: string, b: string) =>
  normalizeActorName(a) === normalizeActorName(b);

function parseDecisionField(raw: unknown): TaskWorkDecision | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) return null;
  if (
    raw.action !== "accept" &&
    raw.action !== "revise" &&
    raw.action !== "stop"
  ) {
    return null;
  }
  return {
    id: raw.id,
    action: raw.action,
    target_event_id:
      Number.isInteger(raw.target_event_id) && Number(raw.target_event_id) >= 1
        ? Number(raw.target_event_id)
        : null,
    note: typeof raw.note === "string" ? raw.note : null,
  };
}

interface VerifiedDecision {
  decision: TaskWorkDecision;
  eventId: number;
}

/** Lobu Web, or an app a person clicks in. A PAT also has no client id, but
 * over MCP its receipt says so. Over REST it is indistinguishable from Web. */
function isPersonsClick(
  event: ReconcileWorkEvent,
  interaction: Record<string, unknown>
): boolean {
  if (event.client_id) {
    return DECISION_CLIENTS.has(normalizeActorName(event.client_name));
  }
  return interaction.surface === "web" && !!event.created_by;
}

/**
 * `task.work_decision` only names the decision to act on: any writer can edit
 * it. What was decided comes from the server-written `view_interaction`
 * receipt, and only from one newer than the last acted on, so an edited or
 * restored field can neither change nor replay a decision. A held
 * (`pending_approval`) receipt counts once approval has written the field.
 */
function findVerifiedDecision(
  task: ReconcileTaskRecord,
  events: readonly ReconcileWorkEvent[]
): VerifiedDecision | null {
  const decisionId = task.work_decision?.id;
  if (!decisionId || task.work?.acted_decision_id === decisionId) return null;

  for (const ev of events) {
    if (ev.semantic_type !== "work.decision") continue;
    if (ev.origin_type !== "view_interaction") continue;
    if (ev.id <= (task.work?.last_decision_event_id ?? 0)) continue;
    const interaction = ev.metadata?.interaction;
    if (!isPlainObject(interaction) || interaction.view !== "task-work") {
      continue;
    }
    if (!isPlainObject(interaction.result)) continue;
    const outcome =
      interaction.result.applied ?? interaction.result.pending_approval;
    if (!isPlainObject(outcome) || Number(outcome.entity_id) !== task.id) {
      continue;
    }
    if (!isPlainObject(outcome.fields)) continue;
    const decision = parseDecisionField(outcome.fields.work_decision);
    if (decision?.id !== decisionId || decision.action !== interaction.action) {
      continue;
    }
    if (!isPersonsClick(ev, interaction)) continue;
    return { decision, eventId: ev.id };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Versions and reviews
// ---------------------------------------------------------------------------

function isUsableVersion(event: ReconcileWorkEvent): boolean {
  return (
    event.semantic_type === "work.version" &&
    VALID_KINDS.has(event.metadata?.kind) &&
    validateSummaryText(event.metadata?.summary) !== null &&
    validateWorkPayload(event.payload_text).ok
  );
}

/**
 * A line of work, described by its newest usable version: a careless
 * replacement (too short, a leaked key) must not take the good work with it.
 */
function describeLine(tip: ReconcileWorkEvent): WorkVersionSummary | null {
  const chain = [...(tip.history ?? []), tip].filter(isUsableVersion);
  const latest = chain.at(-1);
  if (!latest) return null;
  const contributors = new Set(
    chain.map((event) => authorOf(event) ?? UNIDENTIFIED)
  );
  return {
    id: latest.id,
    number: chain.length,
    author: authorOf(latest) ?? UNIDENTIFIED,
    contributors: [...contributors].slice(0, MAX_NAMES_STORED),
    kind: latest.metadata?.kind as WorkKind,
    summary: validateSummaryText(latest.metadata?.summary) ?? "",
    pass: 0,
    revise: 0,
    reviewers: [],
  };
}

/**
 * The current version of every line. An assistant has at most one line, its
 * newest, and callers without an identity share one between them.
 */
function currentLines(
  events: readonly ReconcileWorkEvent[],
  known: readonly WorkVersionSummary[]
): WorkVersionSummary[] {
  const lines: WorkVersionSummary[] = [];
  const tips = events
    .filter((ev) => ev.semantic_type === "work.version" && !ev.replaced)
    .sort((a, b) => b.id - a.id);
  for (const tip of tips) {
    const line = known.find((v) => v.id === tip.id) ?? describeLine(tip);
    if (!line) continue;
    if (lines.some((other) => isSameAssistant(other.author, line.author))) {
      continue;
    }
    lines.push(line);
    if (lines.length === MAX_LINES) break;
  }
  return lines.reverse();
}

interface ReviewedVersion {
  version: WorkVersionSummary;
  reviseSummary: string | null;
  decisionSummary: string | null;
}

/**
 * Counts each other assistant's newest verdict on exactly this version. A
 * review of a version that has since been replaced says nothing about this one.
 */
function applyReviews(
  version: WorkVersionSummary,
  events: readonly ReconcileWorkEvent[],
  afterEventId: number
): ReviewedVersion {
  const verdicts = new Map<
    string,
    { verdict: WorkReviewVerdict; summary: string; name: string }
  >();
  for (const ev of [...events].sort((a, b) => a.id - b.id)) {
    if (ev.semantic_type !== "work.review" || ev.id <= afterEventId) continue;
    if (ev.metadata?.target_event_id !== version.id) continue;
    if (!VALID_VERDICTS.has(ev.metadata.verdict)) continue;
    const summary = validateSummaryText(ev.metadata.summary);
    if (!summary || !validateWorkPayload(ev.payload_text).ok) continue;
    const reviewer = authorOf(ev);
    if (!reviewer || isSameAssistant(reviewer, version.author)) continue;
    verdicts.set(normalizeActorName(reviewer), {
      verdict: ev.metadata.verdict as WorkReviewVerdict,
      summary,
      name: reviewer,
    });
  }
  const all = [...verdicts.values()];
  const summaryOf = (verdict: WorkReviewVerdict) =>
    all.find((review) => review.verdict === verdict)?.summary ?? null;
  return {
    version: {
      ...version,
      pass: all.filter((review) => review.verdict === "pass").length,
      revise: all.filter((review) => review.verdict === "revise").length,
      reviewers: all.map((review) => review.name).slice(0, MAX_NAMES_STORED),
    },
    reviseSummary: summaryOf("revise"),
    decisionSummary: summaryOf("needs_decision"),
  };
}

function structuralEqual(a: unknown, b: unknown): boolean {
  const normA = a === undefined ? null : a;
  const normB = b === undefined ? null : b;
  if (normA === normB) return true;
  if (
    normA === null ||
    normB === null ||
    typeof normA !== "object" ||
    typeof normB !== "object"
  ) {
    return false;
  }
  if (Array.isArray(normA) || Array.isArray(normB)) {
    if (!Array.isArray(normA) || !Array.isArray(normB)) return false;
    if (normA.length !== normB.length) return false;
    for (let i = 0; i < normA.length; i++) {
      if (!structuralEqual(normA[i], normB[i])) return false;
    }
    return true;
  }
  const recA = normA as Record<string, unknown>;
  const recB = normB as Record<string, unknown>;
  const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
  const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(recB, key)) return false;
    if (!structuralEqual(recA[key], recB[key])) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Pure planner
// ---------------------------------------------------------------------------

const unchanged = (
  work: TaskWorkState | null,
  reason: string
): TaskWorkPlan => ({
  changed: false,
  nextWork: work,
  needsNotify: false,
  reason,
});

/** A person's decision, applied exactly as they made it. */
function planDecision(
  task: ReconcileTaskRecord,
  events: readonly ReconcileWorkEvent[],
  now: Date,
  { decision, eventId }: VerifiedDecision
): TaskWorkPlan {
  const prev = task.work ?? newWork(task, now);
  const acted = {
    ...prev,
    acted_decision_id: decision.id,
    last_decision_event_id: eventId,
  };
  const decided: TaskWorkState = {
    ...acted,
    phase_at: now.toISOString(),
    deadline_at: null,
    task_fp: task.task_fp,
    decision_prompt: null,
    steer: sanitizeNote(decision.note),
  };
  const apply = (nextWork: TaskWorkState, reason: string): TaskWorkPlan => ({
    changed: true,
    nextWork,
    needsNotify: false,
    reason,
  });

  if (decision.action === "stop") {
    return apply({ ...decided, phase: "stopped" }, "human_stop");
  }

  if (decision.action === "revise") {
    if (CLOSED_TASK_STATUSES.includes(task.status)) {
      return apply({ ...decided, phase: "stopped" }, "revise_on_closed_task");
    }
    const versions = currentLines(events, prev.versions);
    const longest = Math.max(0, ...versions.map((v) => v.number));
    return apply(
      {
        ...decided,
        phase: "working",
        deadline_at: later(now, WORKING_WINDOW_MS),
        versions,
        ready_event_id: null,
        accepted_event_id: null,
        accepted_summary: null,
        version_limit: longest + VERSIONS_BEFORE_ASKING,
        versions_after_event_id: eventId,
      },
      "human_revise"
    );
  }

  // The version the person read, even if it was replaced a moment earlier.
  const targetId = decision.target_event_id ?? prev.ready_event_id;
  const target =
    prev.versions.find((v) => v.id === targetId) ??
    events
      .filter((ev) => ev.id === targetId && isUsableVersion(ev))
      .map(describeLine)[0];
  if (!target) {
    return task.work
      ? apply(acted, "accept_missing_target")
      : unchanged(null, "accept_without_work");
  }
  const note = sanitizeNote(decision.note, 240);
  return apply(
    {
      ...decided,
      phase: "accepted",
      steer: null,
      ready_event_id: target.id,
      accepted_event_id: target.id,
      accepted_summary: truncateText(
        note ? `${target.summary} — ${note}` : target.summary,
        600
      ),
    },
    "human_accept"
  );
}

const later = (now: Date, ms: number) =>
  new Date(now.getTime() + ms).toISOString();

function newWork(task: ReconcileTaskRecord, now: Date): TaskWorkState {
  return {
    v: 2,
    phase: "working",
    phase_at: now.toISOString(),
    deadline_at: later(now, WORKING_WINDOW_MS),
    task_fp: task.task_fp,
    versions: [],
    steer: null,
    ready_event_id: null,
    accepted_event_id: null,
    accepted_summary: null,
    decision_prompt: null,
    notified: false,
    version_limit: VERSIONS_BEFORE_ASKING,
    versions_after_event_id: 0,
    reviews_after_event_id: 0,
    acted_decision_id: null,
    last_decision_event_id: 0,
  };
}

/**
 * Assistants build on each other: each version replaces the one before it, so
 * a task normally has one current version. It is ready once an assistant other
 * than its author passes it. A person is asked only when that cannot settle it.
 */
export function planTaskWork(
  task: ReconcileTaskRecord,
  events: readonly ReconcileWorkEvent[],
  now: Date
): TaskWorkPlan {
  const prev = task.work;
  const verified = findVerifiedDecision(task, events);
  if (verified) return planDecision(task, events, now, verified);

  if (prev?.phase === "accepted" || prev?.phase === "stopped") {
    return unchanged(prev, `closed_${prev.phase}`);
  }
  if (CLOSED_TASK_STATUSES.includes(task.status)) {
    if (!prev) return unchanged(null, "task_closed");
    return {
      changed: true,
      nextWork: {
        ...prev,
        phase: "stopped",
        phase_at: now.toISOString(),
        deadline_at: null,
        decision_prompt: null,
      },
      needsNotify: false,
      reason: "task_closed_stopped",
    };
  }

  const lines = currentLines(events, prev?.versions ?? []);
  if (!prev) {
    if (!ELIGIBLE_PRIORITIES.includes(task.priority ?? "")) {
      return unchanged(null, "priority_not_eligible");
    }
    if (lines.length === 0) return unchanged(null, "no_work");
  }

  let work: TaskWorkState = prev ?? newWork(task, now);
  const candidates = lines.filter((v) => v.id > work.versions_after_event_id);
  const shown = candidates.length > 0 ? candidates : lines;
  const hasNewVersion = shown.some(
    (v) => !prev?.versions.some((known) => known.id === v.id)
  );
  const taskEdited = work.task_fp !== task.task_fp;
  if (taskEdited) {
    const reviewIds = events
      .filter((ev) => ev.semantic_type === "work.review")
      .map((ev) => ev.id);
    work = {
      ...work,
      task_fp: task.task_fp,
      reviews_after_event_id: Math.max(
        work.reviews_after_event_id,
        ...reviewIds
      ),
    };
  }

  const reviewed = shown.map((v) =>
    applyReviews(v, events, work.reviews_after_event_id)
  );
  work = { ...work, versions: reviewed.map((r) => r.version) };

  const moveTo = (
    phase: WorkPhase,
    reason: string,
    fields: Partial<TaskWorkState> = {}
  ): TaskWorkPlan => ({
    changed: true,
    nextWork: {
      ...work,
      phase,
      phase_at: now.toISOString(),
      deadline_at: null,
      ready_event_id: null,
      decision_prompt: null,
      ...fields,
    },
    needsNotify: phase === "needs_decision",
    reason,
  });
  const ask = (prompt: string, reason: string) =>
    moveTo("needs_decision", reason, {
      deadline_at: later(now, NEEDS_DECISION_WINDOW_MS),
      decision_prompt: truncateText(prompt, 400),
      notified: false,
    });
  const expired =
    work.deadline_at !== null && now.getTime() >= Date.parse(work.deadline_at);

  // A person's question stays open: newer versions show up, but only the
  // person (or a day of silence) closes it.
  if (work.phase === "needs_decision") {
    if (expired) return moveTo("paused", "decision_expired");
    return {
      changed: !structuralEqual(prev, work),
      nextWork: work,
      needsNotify: !work.notified,
      reason: "decision_waiting",
    };
  }

  // Paused work wakes up, and ready work reopens, when someone builds on it.
  // An edited task also needs ready work checked again.
  if (work.phase === "paused" && !hasNewVersion) {
    return unchanged(prev, "paused");
  }
  if (work.phase === "ready" && !hasNewVersion && !taskEdited) {
    return unchanged(prev, "ready");
  }

  const eligible = reviewed.filter((r) =>
    candidates.some((v) => v.id === r.version.id)
  );
  const passed = eligible.filter(
    (r) => r.version.pass > 0 && !r.reviseSummary && !r.decisionSummary
  );
  const moved = work.phase !== "working" || hasNewVersion || taskEdited;
  const timedOut = expired && !moved;
  const settled =
    timedOut || eligible.every((r) => r.version.reviewers.length > 0);

  const question = eligible.find((r) => r.decisionSummary)?.decisionSummary;
  if (question) return ask(question, "reviewer_asked");
  if (settled && passed.length === 1) {
    return moveTo("ready", "passed", { ready_event_id: passed[0].version.id });
  }
  if (settled && passed.length > 1) {
    return ask(
      "Assistants took different approaches and more than one passed review. Pick one.",
      "several_passed"
    );
  }
  if (eligible.some((r) => r.version.number >= work.version_limit)) {
    return ask(
      "Assistants keep replacing each other's work without agreeing. Accept it, say what to change, or stop.",
      "too_many_versions"
    );
  }
  if (timedOut) {
    if (eligible.length === 0) return moveTo("paused", "no_work_paused");
    const objection = eligible.find((r) => r.reviseSummary)?.reviseSummary;
    return objection
      ? ask(
          `Changes were asked for and nobody made them: ${objection}`,
          "revise_expired"
        )
      : ask("Nobody else has checked this work yet.", "review_expired");
  }

  const nextWork: TaskWorkState = moved
    ? {
        ...work,
        phase: "working",
        phase_at: work.phase === "working" ? work.phase_at : now.toISOString(),
        deadline_at: later(now, WORKING_WINDOW_MS),
        ready_event_id: null,
      }
    : work;
  return {
    changed: !structuralEqual(prev, nextWork),
    nextWork,
    needsNotify: false,
    reason: prev ? "working" : "opened",
  };
}

// ---------------------------------------------------------------------------
// Entrypoint: bounded backlog, batched reads, compare-and-swap writes
// ---------------------------------------------------------------------------

interface TaskQueryRow {
  id: number | string;
  name: string;
  metadata: Record<string, unknown> | string | null;
  task_fp: string;
}

interface EventQueryRow {
  task_id: number | string;
  id: number | string;
  semantic_type: ReconcileWorkEvent["semantic_type"];
  origin_type: string | null;
  payload_text: string | null;
  metadata: Record<string, unknown> | string | null;
  client_id: string | null;
  created_by: string | null;
  supersedes_event_id: number | string | null;
}

interface KnowledgeRow {
  id: number;
  entity_ids: number[];
  semantic_type: string;
  payload_text: string | null;
  metadata: Record<string, unknown> | null;
  client_name: string | null;
  supersedes_event_id: number | null;
}

function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function parseJsonField(value: unknown): Record<string, unknown> | null {
  if (isPlainObject(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** The reaction runtime passes an error's details to a script, not its code. */
function isPreconditionFailed(error: unknown): boolean {
  const details = (error as { details?: unknown } | null)?.details;
  return isPlainObject(details) && Array.isArray(details.mismatched_fields);
}

function observedNow(ctx: ReactionContext): Date {
  const clock = ctx.sources?.clock?.[0];
  const observed = isPlainObject(clock)
    ? new Date(String(clock.observed_at))
    : null;
  return observed && !Number.isNaN(observed.getTime()) ? observed : new Date();
}

const sqlList = (values: readonly string[]) =>
  values.map(sqlLiteral).join(", ");

const TASK_FP_SQL = `md5(concat_ws(chr(31), e.name,
  COALESCE(e.metadata->>'summary', ''), COALESCE(e.metadata->>'acceptance', '')))`;

/** A current version the task does not show yet. */
const NEW_VERSION_SQL = `EXISTS (
  SELECT 1 FROM events ev
  WHERE ev.entity_ids @> ARRAY[e.id]::bigint[]
    AND ev.semantic_type = 'work.version'
    AND NOT COALESCE(
      e.metadata->'work'->'versions' @> jsonb_build_array(jsonb_build_object('id', ev.id)),
      false
    )
)`;

/**
 * Every task that might need a write. The planner decides which do, so this
 * stays broad, and the order is random: a task that matches but can never
 * progress (an unusable version, an untrusted decision) must not hold a place
 * in every run.
 */
const TASKS_SQL = `
  SELECT e.id, e.name, e.metadata, ${TASK_FP_SQL} AS task_fp
  FROM entities e
  WHERE e.entity_type = 'task'
    AND e.deleted_at IS NULL
    AND (
      e.metadata->'work'->>'phase' IN ('working', 'needs_decision')
      OR e.metadata->'work_decision'->>'id' <> COALESCE(e.metadata->'work'->>'acted_decision_id', '')
      OR (
        e.metadata->'work'->>'phase' = 'ready'
        AND e.metadata->'work'->>'task_fp' IS DISTINCT FROM ${TASK_FP_SQL}
      )
      OR (
        e.metadata->'work'->>'phase' IN ('ready', 'paused')
        AND (e.metadata->>'status' IN (${sqlList(CLOSED_TASK_STATUSES)}) OR ${NEW_VERSION_SQL})
      )
      OR (
        e.metadata->'work'->>'phase' IS NULL
        AND e.metadata->>'priority' IN (${sqlList(ELIGIBLE_PRIORITIES)})
        AND e.metadata->>'status' NOT IN (${sqlList(CLOSED_TASK_STATUSES)})
        AND ${NEW_VERSION_SQL}
      )
    )
  ORDER BY random()
  LIMIT ${SELECT_LIMIT}
`;

/**
 * Current versions, reviews and the receipt of the named decision, for all
 * tasks in one read. Replaced versions are not in `events` here. The
 * per-caller bound keeps one busy caller or task from crowding out the others.
 */
function eventsSql(tasks: readonly ReconcileTaskRecord[]): string {
  const targets = tasks
    .map(
      (task) =>
        `(${task.id}::bigint, ${sqlLiteral(task.work_decision?.id ?? "")})`
    )
    .join(", ");
  return `
    SELECT * FROM (
      SELECT t.task_id, ev.id, ev.semantic_type, ev.origin_type, ev.payload_text,
        ev.metadata, ev.client_id, ev.created_by, ev.supersedes_event_id,
        row_number() OVER (
          PARTITION BY t.task_id, ev.semantic_type, ev.client_id ORDER BY ev.id DESC
        ) AS caller_rank
      FROM (VALUES ${targets}) AS t(task_id, decision_id)
      JOIN events ev ON ev.entity_ids @> ARRAY[t.task_id]
      WHERE ev.semantic_type IN ('work.version', 'work.review')
        OR (
          ev.semantic_type = 'work.decision'
          AND ev.origin_type = 'view_interaction'
          AND ev.metadata->'value'->'set'->'work_decision'->>'id' = t.decision_id
        )
    ) ranked
    WHERE caller_rank <= ${EVENTS_PER_CALLER}
    ORDER BY id
  `;
}

/** Reads events by id. Each id also returns every version it replaced. */
async function readWithHistory(
  client: ReactionClient,
  ids: readonly number[]
): Promise<Map<number, KnowledgeRow>> {
  const rows = new Map<number, KnowledgeRow>();
  for (let i = 0; i < ids.length; i += READ_IDS) {
    const content_ids = ids.slice(i, i + READ_IDS);
    for (let page = 0; page < READ_PAGES_PER_CHUNK; page++) {
      const res = (await client.knowledge.read({
        content_ids,
        limit: READ_PAGE,
        offset: page * READ_PAGE,
      })) as unknown as {
        content?: KnowledgeRow[];
        page?: { has_more?: boolean };
      };
      for (const row of res.content ?? []) rows.set(Number(row.id), row);
      if (!res.page?.has_more) break;
    }
  }
  return rows;
}

const toWorkEvent = (row: KnowledgeRow): ReconcileWorkEvent => ({
  id: Number(row.id),
  semantic_type: row.semantic_type as ReconcileWorkEvent["semantic_type"],
  origin_type: null,
  payload_text: row.payload_text,
  metadata: row.metadata,
  client_id: null,
  client_name: row.client_name,
  created_by: null,
});

/** The versions `id` replaced, oldest first, as far as they were read. */
function historyOf(
  id: number,
  rows: ReadonlyMap<number, KnowledgeRow>
): ReconcileWorkEvent[] {
  const history: ReconcileWorkEvent[] = [];
  let previous = rows.get(rows.get(id)?.supersedes_event_id ?? 0);
  while (previous) {
    history.unshift(toWorkEvent(previous));
    previous = rows.get(previous.supersedes_event_id ?? 0);
  }
  return history;
}

async function loadEvents(
  client: ReactionClient,
  tasks: readonly ReconcileTaskRecord[]
): Promise<Map<number, ReconcileWorkEvent[]>> {
  const queried = (await client.query(eventsSql(tasks))) as EventQueryRow[];
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const isKnown = (taskId: number, eventId: number) =>
    taskById.get(taskId)?.work?.versions.some((v) => v.id === eventId) ?? false;

  // One event per app names it; replacements not shown yet need their history;
  // an accepted version may have been replaced since the person read it.
  const sampleByClient = new Map<string, number>();
  const ids = new Set<number>();
  for (const row of queried) {
    if (row.client_id) sampleByClient.set(row.client_id, Number(row.id));
    if (
      row.semantic_type === "work.version" &&
      row.supersedes_event_id !== null &&
      !isKnown(Number(row.task_id), Number(row.id))
    ) {
      ids.add(Number(row.id));
    }
  }
  for (const id of sampleByClient.values()) ids.add(id);
  for (const { id, work_decision } of tasks) {
    const target = work_decision?.target_event_id;
    if (target && !isKnown(id, target)) ids.add(target);
  }
  const rows = await readWithHistory(client, [...ids]);

  const byTask = new Map<number, ReconcileWorkEvent[]>(
    tasks.map((task) => [task.id, []])
  );
  for (const row of queried) {
    const id = Number(row.id);
    byTask.get(Number(row.task_id))?.push({
      id,
      semantic_type: row.semantic_type,
      origin_type: row.origin_type,
      payload_text: row.payload_text,
      metadata: parseJsonField(row.metadata),
      client_id: row.client_id,
      client_name: row.client_id
        ? rows.get(sampleByClient.get(row.client_id) ?? 0)?.client_name
        : null,
      created_by: row.created_by,
      ...(row.semantic_type === "work.version"
        ? { history: historyOf(id, rows) }
        : {}),
    });
  }
  for (const { id: taskId, work_decision } of tasks) {
    const events = byTask.get(taskId) ?? [];
    const target = rows.get(work_decision?.target_event_id ?? 0);
    if (
      target?.entity_ids.map(Number).includes(taskId) &&
      !events.some((ev) => ev.id === Number(target.id))
    ) {
      events.push({ ...toWorkEvent(target), replaced: true });
    }
  }
  return byTask;
}

export default async function reconcileTaskWork(
  ctx: ReactionContext,
  client: ReactionClient
): Promise<Record<string, unknown>> {
  const now = observedNow(ctx);
  const totals = {
    selected: 0,
    updated: 0,
    notified: 0,
    conflicts: 0,
    errors: 0,
  };

  const taskRows = (await client.query(TASKS_SQL)) as TaskQueryRow[];
  totals.selected = taskRows.length;
  if (taskRows.length === 0) return totals;

  const tasks: ReconcileTaskRecord[] = taskRows.map((row) => {
    const meta = parseJsonField(row.metadata) ?? {};
    return {
      id: Number(row.id),
      name: String(row.name),
      status: String(meta.status),
      priority: typeof meta.priority === "string" ? meta.priority : null,
      task_fp: row.task_fp,
      work: isPlainObject(meta.work)
        ? (meta.work as unknown as TaskWorkState)
        : null,
      work_decision: parseDecisionField(meta.work_decision),
    };
  });

  const eventsByTask = await loadEvents(client, tasks);

  const appliesDecision = ({
    task,
    plan,
  }: {
    task: ReconcileTaskRecord;
    plan: TaskWorkPlan;
  }) =>
    (plan.nextWork?.last_decision_event_id ?? 0) !==
    (task.work?.last_decision_event_id ?? 0);
  // People's decisions first; the rest waits for the next run past the limit.
  const due = tasks
    .map((task) => ({
      task,
      plan: planTaskWork(task, eventsByTask.get(task.id) ?? [], now),
    }))
    .filter(({ plan }) => plan.changed || plan.needsNotify)
    .sort((a, b) => Number(appliesDecision(b)) - Number(appliesDecision(a)))
    .slice(0, WRITE_LIMIT);

  const writeWork = async (
    task: ReconcileTaskRecord,
    previous: TaskWorkState | null,
    next: TaskWorkState
  ): Promise<boolean> => {
    try {
      await client.entities.update({
        entity_id: task.id,
        metadata: { work: next },
        expected: { work: previous, status: task.status },
      });
      return true;
    } catch (err) {
      if (!isPreconditionFailed(err)) throw err;
      totals.conflicts++;
      return false;
    }
  };

  for (const { task, plan } of due) {
    try {
      const work = plan.nextWork;
      if (!work) continue;
      if (plan.changed) {
        if (!(await writeWork(task, task.work, work))) continue;
        totals.updated++;
      }
      if (plan.needsNotify) {
        const { entity } = await client.entities.get({ entity_id: task.id });
        await client.notifications.send({
          title: truncateText(`Decision needed: ${task.name}`, 200),
          body: work.decision_prompt ?? "Assistants need your decision.",
          recipients: "admins",
          resource_url: entity.view_url,
          // One per question, also when a crash makes a later run send it.
          idempotency_key: `task-work-decision:${task.id}:${work.phase_at}`,
        });
        totals.notified++;
        await writeWork(task, work, { ...work, notified: true });
      }
    } catch (err) {
      totals.errors++;
      client.log("task-work-reconciler task error", {
        task_id: task.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return totals;
}
