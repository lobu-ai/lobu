import type { ReactionClient, ReactionContext } from "@lobu/connector-sdk";

export type WorkPhase =
  | "collecting"
  | "reviewing"
  | "ready"
  | "needs_decision"
  | "accepted"
  | "paused"
  | "stopped";

export type WorkCandidateKind = "analysis" | "research" | "draft";
export type WorkReviewVerdict = "pass" | "revise" | "needs_decision";

export interface WorkCandidateSummary {
  id: number;
  actor: string;
  actor_name: string;
  kind: WorkCandidateKind;
  summary: string;
  pass: number;
  revise: number;
  reviewers: string[];
}

export interface TaskWorkState {
  v: 2;
  round: number;
  auto_revise_used: boolean;
  phase: WorkPhase;
  phase_at: string;
  deadline_at: string | null;
  task_fp: string;
  steer?: string | null;
  pinned_candidate_ids?: number[];
  winner_event_id?: number | null;
  accepted_event_id?: number | null;
  accepted_summary?: string | null;
  decision_prompt?: string | null;
  acted_decision_id?: string | null;
  last_decision_event_id?: number;
  notified_round?: number;
  candidates: WorkCandidateSummary[];
}

export interface TaskWorkDecision {
  id: string;
  action: "accept" | "retry" | "stop";
  target_event_id?: number | null;
  expected_round?: number | null;
  note?: string | null;
}

export interface ReconcileTaskRecord {
  id: number;
  name: string;
  status: string;
  priority: string | null;
  /** Hash of the fields whose edits obsolete in-flight work (`TASK_FP_SQL`). */
  task_fp: string;
  work: TaskWorkState | null;
  work_decision: TaskWorkDecision | null;
}

export interface ReconcileWorkEvent {
  id: number;
  semantic_type: "work.candidate" | "work.review" | "work.decision";
  origin_type: string | null;
  payload_text: string | null;
  metadata: Record<string, unknown> | null;
  client_id: string | null;
  client_name?: string | null;
  created_by: string | null;
}

export interface TaskWorkPlan {
  changed: boolean;
  nextWork: TaskWorkState | null;
  needsNotify: boolean;
  notifyTitle?: string;
  notifyBody?: string;
  notifyIdempotencyKey?: string;
  reason: string;
}

export const WORK_VERSION = 2 as const;
export const MAX_CANDIDATES_CONVERGE = 3;
export const MAX_CANDIDATES_STORED = 5;
/** Matches the task schema; one more would fail every later write. */
const MAX_REVIEWERS_STORED = 20;
export const COLLECTING_WINDOW_MS = 30 * 60_000;
export const REVIEWING_WINDOW_MS = 30 * 60_000;
export const NEEDS_DECISION_WINDOW_MS = 24 * 60 * 60_000;
/** Reads are batched, so plan more tasks than one run may write. */
export const SELECT_LIMIT = 40;
export const WRITE_LIMIT = 15;
/** Per caller, task and round: enough for a corrected resubmission. */
const EVENTS_PER_CALLER = 10;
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
/** Assistants may open a round only on these; a person can retry on any task. */
const ELIGIBLE_PRIORITIES = ["critical", "high"];
const VALID_CANDIDATE_KINDS = new Set<WorkCandidateKind>([
  "analysis",
  "research",
  "draft",
]);
const VALID_VERDICTS = new Set<WorkReviewVerdict>([
  "pass",
  "revise",
  "needs_decision",
]);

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
// Hygiene, Provenance, and Verification Helpers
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

interface ResolvedActor {
  actor: string;
  actorName: string;
  normalizedName: string;
  /** False for PAT and worker callers, which events record without a client. */
  verified: boolean;
}

function resolveEventActor(
  event: Pick<ReconcileWorkEvent, "client_id" | "client_name">
): ResolvedActor {
  if (!event.client_id) {
    return {
      actor: "unknown",
      actorName: "Unknown",
      normalizedName: "",
      verified: false,
    };
  }
  const name = event.client_name?.trim() || event.client_id;
  return {
    actor: `client:${event.client_id}`,
    actorName: name.slice(0, 160),
    normalizedName: normalizeActorName(name),
    verified: true,
  };
}

function isSelfReview(
  reviewer: ResolvedActor,
  candidate: { actor: string; actorName: string; normalizedName: string }
): boolean {
  if (reviewer.actor === candidate.actor) return true;
  if (
    reviewer.normalizedName.length > 0 &&
    candidate.normalizedName.length > 0 &&
    reviewer.normalizedName === candidate.normalizedName
  ) {
    return true;
  }
  return false;
}

function parseDecisionField(raw: unknown): TaskWorkDecision | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) return null;
  if (
    raw.action !== "accept" &&
    raw.action !== "retry" &&
    raw.action !== "stop"
  ) {
    return null;
  }
  const targetEventId =
    typeof raw.target_event_id === "number" &&
    Number.isInteger(raw.target_event_id) &&
    raw.target_event_id >= 1
      ? raw.target_event_id
      : null;
  const expectedRound =
    typeof raw.expected_round === "number" &&
    Number.isInteger(raw.expected_round) &&
    raw.expected_round >= 1
      ? raw.expected_round
      : null;
  const note = typeof raw.note === "string" ? raw.note : null;
  return {
    id: raw.id,
    action: raw.action,
    target_event_id: targetEventId,
    expected_round: expectedRound,
    note,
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
// Candidate & Review Extraction
// ---------------------------------------------------------------------------

interface ParsedCandidate {
  id: number;
  actor: string;
  actorName: string;
  normalizedName: string;
  kind: WorkCandidateKind;
  summary: string;
}

interface ParsedReview {
  id: number;
  targetEventId: number;
  verdict: WorkReviewVerdict;
  score: number;
  summary: string;
  reviewer: ResolvedActor;
}

function collectRoundCandidates(
  events: readonly ReconcileWorkEvent[],
  round: number
): ParsedCandidate[] {
  const out: ParsedCandidate[] = [];
  const seenActors = new Set<string>();
  const seenNormalizedNames = new Set<string>();

  for (const ev of events) {
    if (ev.semantic_type !== "work.candidate") continue;
    if (!isPlainObject(ev.metadata)) continue;
    if (ev.metadata.round !== round) continue;
    const kind = ev.metadata.kind;
    if (
      typeof kind !== "string" ||
      !VALID_CANDIDATE_KINDS.has(kind as WorkCandidateKind)
    ) {
      continue;
    }
    const summary = validateSummaryText(ev.metadata.summary, 240);
    if (!summary) continue;
    if (!validateWorkPayload(ev.payload_text).ok) continue;

    // One candidate per caller; all unidentified callers share one slot.
    const resolved = resolveEventActor(ev);
    if (seenActors.has(resolved.actor)) continue;
    if (
      resolved.normalizedName.length > 0 &&
      seenNormalizedNames.has(resolved.normalizedName)
    ) {
      continue;
    }
    seenActors.add(resolved.actor);
    if (resolved.normalizedName.length > 0) {
      seenNormalizedNames.add(resolved.normalizedName);
    }

    out.push({
      id: ev.id,
      actor: resolved.actor,
      actorName: resolved.actorName,
      normalizedName: resolved.normalizedName,
      kind: kind as WorkCandidateKind,
      summary,
    });
    if (out.length >= MAX_CANDIDATES_STORED) break;
  }

  return out;
}

function collectRoundReviews(
  events: readonly ReconcileWorkEvent[],
  round: number,
  targetCandidates: readonly ParsedCandidate[]
): ParsedReview[] {
  const byId = new Map<number, ParsedCandidate>();
  for (const candidate of targetCandidates) {
    byId.set(candidate.id, candidate);
  }

  const out: ParsedReview[] = [];
  const seenPair = new Set<string>();

  for (const ev of events) {
    if (ev.semantic_type !== "work.review") continue;
    if (!isPlainObject(ev.metadata)) continue;
    // Quarantine wrong-round reviews.
    if (ev.metadata.round !== round) continue;

    const targetEventId = ev.metadata.target_event_id;
    if (
      typeof targetEventId !== "number" ||
      !Number.isInteger(targetEventId) ||
      targetEventId < 1
    ) {
      continue;
    }
    const candidate = byId.get(targetEventId);
    if (!candidate) continue;

    const verdict = ev.metadata.verdict;
    if (
      typeof verdict !== "string" ||
      !VALID_VERDICTS.has(verdict as WorkReviewVerdict)
    ) {
      continue;
    }
    const summary = validateSummaryText(ev.metadata.summary, 240);
    if (!summary) continue;
    if (!validateWorkPayload(ev.payload_text).ok) continue;

    const rawScore = ev.metadata.score;
    const score =
      typeof rawScore === "number" &&
      Number.isFinite(rawScore) &&
      rawScore >= 0 &&
      rawScore <= 1
        ? rawScore
        : 0;

    const reviewer = resolveEventActor(ev);
    // Unknown/null actors (e.g. PATs) count as zero for independent review.
    if (!reviewer.verified) continue;
    if (isSelfReview(reviewer, candidate)) continue;

    const dedupeKey = `${reviewer.actor}:${targetEventId}`;
    if (seenPair.has(dedupeKey)) continue;
    seenPair.add(dedupeKey);

    out.push({
      id: ev.id,
      targetEventId,
      verdict: verdict as WorkReviewVerdict,
      score,
      summary,
      reviewer,
    });
  }

  return out;
}

interface CandidateTally {
  candidate: ParsedCandidate;
  pass: number;
  revise: number;
  needsDecision: number;
  bestScore: number;
  reviewers: string[];
  summary: WorkCandidateSummary;
}

function tallyCandidates(
  candidates: readonly ParsedCandidate[],
  reviews: readonly ParsedReview[]
): CandidateTally[] {
  const reviewsByTarget = new Map<number, ParsedReview[]>();
  for (const review of reviews) {
    const list = reviewsByTarget.get(review.targetEventId);
    if (list) list.push(review);
    else reviewsByTarget.set(review.targetEventId, [review]);
  }

  return candidates.map((candidate) => {
    const targeted = reviewsByTarget.get(candidate.id) ?? [];
    let pass = 0;
    let revise = 0;
    let needsDecision = 0;
    let bestScore = 0;
    const reviewers: string[] = [];

    for (const review of targeted) {
      if (reviewers.length < MAX_REVIEWERS_STORED) {
        reviewers.push(review.reviewer.actor);
      }
      if (review.verdict === "pass") {
        pass++;
        if (review.score > bestScore) bestScore = review.score;
      } else if (review.verdict === "revise") {
        revise++;
      } else if (review.verdict === "needs_decision") {
        needsDecision++;
      }
    }

    return {
      candidate,
      pass,
      revise,
      needsDecision,
      bestScore,
      reviewers,
      summary: {
        id: candidate.id,
        actor: candidate.actor,
        actor_name: candidate.actorName,
        kind: candidate.kind,
        summary: candidate.summary,
        pass,
        revise,
        reviewers,
      },
    };
  });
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

function buildDecisionNotification(
  task: Pick<ReconcileTaskRecord, "id" | "name">,
  round: number,
  prompt: string
): Pick<TaskWorkPlan, "notifyTitle" | "notifyBody" | "notifyIdempotencyKey"> {
  return {
    notifyTitle: truncateText(`Decision needed: ${task.name}`, 200),
    notifyBody: truncateText(
      `Task #${task.id} (${task.name}) round ${round} needs a human decision: ${prompt}`,
      1000
    ),
    notifyIdempotencyKey: `task-work-decision:${task.id}:r${round}`,
  };
}

// ---------------------------------------------------------------------------
// Pure Deterministic Planner
// ---------------------------------------------------------------------------

export function planTaskWork(
  task: ReconcileTaskRecord,
  events: readonly ReconcileWorkEvent[],
  now: Date
): TaskWorkPlan {
  const nowIso = now.toISOString();
  const currentFp = task.task_fp;
  const isClosed = CLOSED_TASK_STATUSES.includes(task.status);
  const prevWork = task.work;

  // 1. Verified human decision takes priority.
  const verifiedDecision = findVerifiedDecision(task, events);

  if (verifiedDecision) {
    const { decision, eventId: decEventId } = verifiedDecision;

    // Stale expected_round: acknowledge without applying.
    if (
      decision.expected_round != null &&
      (prevWork == null || decision.expected_round !== prevWork.round)
    ) {
      if (!prevWork) {
        return {
          changed: false,
          nextWork: null,
          needsNotify: false,
          reason: "stale_decision_without_work",
        };
      }
      return {
        changed: true,
        nextWork: {
          ...prevWork,
          acted_decision_id: decision.id,
          last_decision_event_id: decEventId,
        },
        needsNotify: false,
        reason: "stale_decision_acknowledged",
      };
    }

    if (decision.action === "stop") {
      const nextWork: TaskWorkState = prevWork
        ? {
            ...prevWork,
            phase: "stopped",
            phase_at: nowIso,
            deadline_at: null,
            task_fp: currentFp,
            decision_prompt: null,
            steer:
              decision.note !== undefined && decision.note !== null
                ? sanitizeNote(decision.note)
                : (prevWork.steer ?? null),
            acted_decision_id: decision.id,
            last_decision_event_id: decEventId,
          }
        : {
            v: WORK_VERSION,
            round: 1,
            auto_revise_used: false,
            phase: "stopped",
            phase_at: nowIso,
            deadline_at: null,
            task_fp: currentFp,
            steer: sanitizeNote(decision.note),
            acted_decision_id: decision.id,
            last_decision_event_id: decEventId,
            candidates: [],
          };
      return {
        changed: true,
        nextWork,
        needsNotify: false,
        reason: "human_stop",
      };
    }

    if (decision.action === "retry") {
      if (isClosed) {
        if (!prevWork) {
          return {
            changed: false,
            nextWork: null,
            needsNotify: false,
            reason: "retry_ignored_closed_task",
          };
        }
        return {
          changed: true,
          nextWork: {
            ...prevWork,
            phase: "stopped",
            phase_at: nowIso,
            deadline_at: null,
            task_fp: currentFp,
            decision_prompt: null,
            acted_decision_id: decision.id,
            last_decision_event_id: decEventId,
          },
          needsNotify: false,
          reason: "retry_stopped_closed_task",
        };
      }
      const nextRound = (prevWork?.round ?? 0) + 1;
      const nextWork: TaskWorkState = {
        v: WORK_VERSION,
        round: nextRound,
        auto_revise_used: false,
        phase: "collecting",
        phase_at: nowIso,
        deadline_at: new Date(
          now.getTime() + COLLECTING_WINDOW_MS
        ).toISOString(),
        task_fp: currentFp,
        steer: sanitizeNote(decision.note),
        pinned_candidate_ids: [],
        winner_event_id: null,
        accepted_event_id: null,
        accepted_summary: null,
        decision_prompt: null,
        acted_decision_id: decision.id,
        last_decision_event_id: decEventId,
        ...(prevWork?.notified_round != null
          ? { notified_round: prevWork.notified_round }
          : {}),
        candidates: [],
      };
      return {
        changed: true,
        nextWork,
        needsNotify: false,
        reason: "human_retry",
      };
    }

    if (decision.action === "accept") {
      if (!prevWork) {
        return {
          changed: false,
          nextWork: null,
          needsNotify: false,
          reason: "accept_ignored_no_work",
        };
      }
      const targetId =
        decision.target_event_id ?? prevWork.winner_event_id ?? null;
      const roundCandidates = collectRoundCandidates(events, prevWork.round);
      const chosenFromState = prevWork.candidates.find(
        (c) => c.id === targetId
      );
      const chosenFromEvents = roundCandidates.find((c) => c.id === targetId);
      const chosenSummary =
        chosenFromState?.summary ?? chosenFromEvents?.summary ?? null;

      if (targetId == null || !chosenSummary) {
        return {
          changed: true,
          nextWork: {
            ...prevWork,
            acted_decision_id: decision.id,
            last_decision_event_id: decEventId,
          },
          needsNotify: false,
          reason: "accept_missing_target_acknowledged",
        };
      }

      const note = sanitizeNote(decision.note, 240);
      const acceptedSummary = truncateText(
        note ? `${chosenSummary} — ${note}` : chosenSummary,
        600
      );

      return {
        changed: true,
        nextWork: {
          ...prevWork,
          phase: "accepted",
          phase_at: nowIso,
          deadline_at: null,
          task_fp: currentFp,
          winner_event_id: targetId,
          accepted_event_id: targetId,
          accepted_summary: acceptedSummary,
          decision_prompt: null,
          acted_decision_id: decision.id,
          last_decision_event_id: decEventId,
        },
        needsNotify: false,
        reason: "human_accept",
      };
    }
  }

  // 2. Closed task or edited task fingerprint invalidates active non-terminal work.
  if (isClosed) {
    if (
      !prevWork ||
      prevWork.phase === "accepted" ||
      prevWork.phase === "stopped"
    ) {
      return {
        changed: false,
        nextWork: prevWork,
        needsNotify: false,
        reason: "task_closed_noop",
      };
    }
    return {
      changed: true,
      nextWork: {
        ...prevWork,
        phase: "stopped",
        phase_at: nowIso,
        deadline_at: null,
        task_fp: currentFp,
        decision_prompt: null,
      },
      needsNotify: false,
      reason: "task_closed_stopped",
    };
  }

  if (
    prevWork &&
    prevWork.task_fp !== currentFp &&
    prevWork.phase !== "accepted" &&
    prevWork.phase !== "stopped"
  ) {
    return {
      changed: true,
      nextWork: {
        ...prevWork,
        phase: "stopped",
        phase_at: nowIso,
        deadline_at: null,
        task_fp: currentFp,
        decision_prompt: null,
      },
      needsNotify: false,
      reason: "task_edited_stopped",
    };
  }

  // 3. Frozen/terminal phases never flip on late arrivals.
  if (
    prevWork &&
    (prevWork.phase === "ready" ||
      prevWork.phase === "accepted" ||
      prevWork.phase === "paused" ||
      prevWork.phase === "stopped")
  ) {
    return {
      changed: false,
      nextWork: prevWork,
      needsNotify: false,
      reason: `frozen_${prevWork.phase}`,
    };
  }

  // 4. `needs_decision` expiry -> quiet `paused` (never auto-accept), or notify recovery.
  if (prevWork && prevWork.phase === "needs_decision") {
    const expired =
      prevWork.deadline_at != null &&
      now.getTime() >= Date.parse(prevWork.deadline_at);
    if (expired) {
      return {
        changed: true,
        nextWork: {
          ...prevWork,
          phase: "paused",
          phase_at: nowIso,
          deadline_at: null,
        },
        needsNotify: false,
        reason: "needs_decision_expired_paused",
      };
    }
    if (prevWork.notified_round !== prevWork.round) {
      const prompt =
        prevWork.decision_prompt ?? "Human decision required on task work.";
      return {
        changed: false,
        nextWork: prevWork,
        needsNotify: true,
        ...buildDecisionNotification(task, prevWork.round, prompt),
        reason: "needs_decision_notify_recovery",
      };
    }
    return {
      changed: false,
      nextWork: prevWork,
      needsNotify: false,
      reason: "needs_decision_waiting",
    };
  }

  // 5. Active phases: lazy-open (`null`), `collecting`, or `reviewing`.
  const round = prevWork?.round ?? 1;
  const roundCandidates = collectRoundCandidates(events, round);

  // Lazy open on the first valid candidate for an eligible task.
  let working: TaskWorkState;
  if (!prevWork) {
    if (!ELIGIBLE_PRIORITIES.includes(task.priority ?? "")) {
      return {
        changed: false,
        nextWork: null,
        needsNotify: false,
        reason: "priority_not_eligible",
      };
    }
    if (roundCandidates.length === 0) {
      return {
        changed: false,
        nextWork: null,
        needsNotify: false,
        reason: "no_candidates",
      };
    }
    working = {
      v: WORK_VERSION,
      round: 1,
      auto_revise_used: false,
      phase: "collecting",
      phase_at: nowIso,
      deadline_at: new Date(now.getTime() + COLLECTING_WINDOW_MS).toISOString(),
      task_fp: currentFp,
      steer: null,
      candidates: [],
    };
  } else {
    working = { ...prevWork };
  }

  if (working.phase === "collecting") {
    const collectingExpired =
      working.deadline_at != null &&
      now.getTime() >= Date.parse(working.deadline_at);

    if (roundCandidates.length === 0 && collectingExpired) {
      return {
        changed: true,
        nextWork: {
          ...working,
          phase: "paused",
          phase_at: nowIso,
          deadline_at: null,
          candidates: [],
        },
        needsNotify: false,
        reason: "collecting_empty_paused",
      };
    }

    const shouldEnterReviewing =
      roundCandidates.length >= MAX_CANDIDATES_CONVERGE ||
      (collectingExpired && roundCandidates.length >= 1);

    if (!shouldEnterReviewing) {
      const visibleReviews = collectRoundReviews(
        events,
        round,
        roundCandidates
      );
      const tallies = tallyCandidates(roundCandidates, visibleReviews);
      const nextWork: TaskWorkState = {
        ...working,
        candidates: tallies.map((t) => t.summary),
      };
      const changed = !prevWork || !structuralEqual(prevWork, nextWork);
      return {
        changed,
        nextWork,
        needsNotify: false,
        reason: prevWork ? "collecting_updated" : "collecting_opened",
      };
    }

    // Pin candidate IDs on transition from collecting -> reviewing.
    working = {
      ...working,
      phase: "reviewing",
      phase_at: nowIso,
      deadline_at: new Date(now.getTime() + REVIEWING_WINDOW_MS).toISOString(),
      pinned_candidate_ids: roundCandidates.map((c) => c.id),
    };
  }

  // `reviewing` phase: only pinned candidates participate.
  const pinnedIds =
    working.pinned_candidate_ids && working.pinned_candidate_ids.length > 0
      ? working.pinned_candidate_ids
      : roundCandidates.map((c) => c.id);
  const pinnedSet = new Set(pinnedIds);
  const pinnedCandidates = roundCandidates.filter((c) => pinnedSet.has(c.id));

  const validReviews = collectRoundReviews(events, round, pinnedCandidates);
  const tallies = tallyCandidates(pinnedCandidates, validReviews);
  const candidateSummaries = tallies.map((t) => t.summary);

  const reviewDeadlineReached =
    working.deadline_at != null &&
    now.getTime() >= Date.parse(working.deadline_at);

  const needsDecisionReview = validReviews.find(
    (r) => r.verdict === "needs_decision"
  );
  if (needsDecisionReview) {
    const prompt = truncateText(needsDecisionReview.summary, 400);
    const nextWork: TaskWorkState = {
      ...working,
      phase: "needs_decision",
      phase_at: nowIso,
      deadline_at: new Date(
        now.getTime() + NEEDS_DECISION_WINDOW_MS
      ).toISOString(),
      decision_prompt: prompt,
      pinned_candidate_ids: pinnedIds,
      candidates: candidateSummaries,
    };
    return {
      changed: true,
      nextWork,
      needsNotify: nextWork.notified_round !== round,
      ...buildDecisionNotification(task, round, prompt),
      reason: "review_needs_decision",
    };
  }

  const allPinnedReviewed =
    tallies.length > 0 &&
    tallies.every((t) => t.pass + t.revise + t.needsDecision > 0);

  if (allPinnedReviewed || reviewDeadlineReached) {
    // Clean passing candidates: >= 1 independent verified pass and 0 revise/needs_decision.
    const cleanPassing = tallies
      .filter((t) => t.pass >= 1 && t.revise === 0 && t.needsDecision === 0)
      .sort((a, b) => {
        if (b.pass !== a.pass) return b.pass - a.pass;
        if (b.bestScore !== a.bestScore) return b.bestScore - a.bestScore;
        return a.candidate.id - b.candidate.id;
      });

    if (cleanPassing.length > 0) {
      const winner = cleanPassing[0];
      const nextWork: TaskWorkState = {
        ...working,
        phase: "ready",
        phase_at: nowIso,
        deadline_at: null,
        winner_event_id: winner.candidate.id,
        decision_prompt: null,
        pinned_candidate_ids: pinnedIds,
        candidates: candidateSummaries,
      };
      return {
        changed: true,
        nextWork,
        needsNotify: false,
        reason: "review_converged_ready",
      };
    }

    const hasAnyPass = tallies.some((t) => t.pass > 0);
    const firstRevise = validReviews.find((r) => r.verdict === "revise");

    // Conflicting verdicts (pass + revise on same candidate, no clean winner).
    if (hasAnyPass && firstRevise) {
      const prompt = truncateText(
        `Conflicting reviews: ${firstRevise.summary}`,
        400
      );
      const nextWork: TaskWorkState = {
        ...working,
        phase: "needs_decision",
        phase_at: nowIso,
        deadline_at: new Date(
          now.getTime() + NEEDS_DECISION_WINDOW_MS
        ).toISOString(),
        decision_prompt: prompt,
        pinned_candidate_ids: pinnedIds,
        candidates: candidateSummaries,
      };
      return {
        changed: true,
        nextWork,
        needsNotify: nextWork.notified_round !== round,
        ...buildDecisionNotification(task, round, prompt),
        reason: "review_conflict_needs_decision",
      };
    }

    // Pure revise without a clean winner.
    if (firstRevise) {
      if (!working.auto_revise_used) {
        const nextRound = round + 1;
        const nextWork: TaskWorkState = {
          ...working,
          round: nextRound,
          auto_revise_used: true,
          phase: "collecting",
          phase_at: nowIso,
          deadline_at: new Date(
            now.getTime() + COLLECTING_WINDOW_MS
          ).toISOString(),
          steer: truncateText(firstRevise.summary, 600),
          pinned_candidate_ids: [],
          winner_event_id: null,
          decision_prompt: null,
          candidates: [],
        };
        return {
          changed: true,
          nextWork,
          needsNotify: false,
          reason: "review_auto_revise",
        };
      }

      const prompt = truncateText(
        `Revision requested after auto-revise: ${firstRevise.summary}`,
        400
      );
      const nextWork: TaskWorkState = {
        ...working,
        phase: "needs_decision",
        phase_at: nowIso,
        deadline_at: new Date(
          now.getTime() + NEEDS_DECISION_WINDOW_MS
        ).toISOString(),
        decision_prompt: prompt,
        pinned_candidate_ids: pinnedIds,
        candidates: candidateSummaries,
      };
      return {
        changed: true,
        nextWork,
        needsNotify: nextWork.notified_round !== round,
        ...buildDecisionNotification(task, round, prompt),
        reason: "review_revise_exhausted_needs_decision",
      };
    }

    // Review deadline expired with zero verified independent reviews.
    const prompt =
      "Review window expired without an independent review. Review candidates and accept, retry, or stop.";
    const nextWork: TaskWorkState = {
      ...working,
      phase: "needs_decision",
      phase_at: nowIso,
      deadline_at: new Date(
        now.getTime() + NEEDS_DECISION_WINDOW_MS
      ).toISOString(),
      decision_prompt: prompt,
      pinned_candidate_ids: pinnedIds,
      candidates: candidateSummaries,
    };
    return {
      changed: true,
      nextWork,
      needsNotify: nextWork.notified_round !== round,
      ...buildDecisionNotification(task, round, prompt),
      reason: "review_expired_needs_decision",
    };
  }

  // Still reviewing: persist updated tallies or initial transition to reviewing.
  const nextWork: TaskWorkState = {
    ...working,
    pinned_candidate_ids: pinnedIds,
    candidates: candidateSummaries,
  };
  const changed = !prevWork || !structuralEqual(prevWork, nextWork);
  return {
    changed,
    nextWork,
    needsNotify: false,
    reason:
      prevWork?.phase === "reviewing"
        ? "reviewing_updated"
        : "reviewing_entered",
  };
}

// ---------------------------------------------------------------------------
// Reaction Entrypoint (Bounded Backlog, Batched Queries, CAS, Crash Recovery)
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

const TASK_FP_SQL = `md5(concat_ws(chr(31), e.name, COALESCE(e.metadata->>'status', ''),
  COALESCE(e.metadata->>'summary', ''), COALESCE(e.metadata->>'acceptance', '')))`;

/**
 * Every task that might need a write. The planner decides which do, so this
 * stays broad, and the order is random: a task that matches but can never
 * progress (an inadmissible candidate, an untrusted decision) must not hold a
 * place in every run.
 */
const TASKS_SQL = `
  SELECT e.id, e.name, e.metadata, ${TASK_FP_SQL} AS task_fp
  FROM entities e
  WHERE e.entity_type = 'task'
    AND e.deleted_at IS NULL
    AND (
      e.metadata->'work'->>'phase' IN ('collecting', 'reviewing', 'needs_decision')
      OR e.metadata->'work_decision'->>'id' <> COALESCE(e.metadata->'work'->>'acted_decision_id', '')
      OR (
        e.metadata->'work'->>'phase' IN ('ready', 'paused')
        AND e.metadata->'work'->>'task_fp' IS DISTINCT FROM ${TASK_FP_SQL}
      )
      OR (
        e.metadata->'work'->>'phase' IS NULL
        AND e.metadata->>'priority' IN (${sqlList(ELIGIBLE_PRIORITIES)})
        AND e.metadata->>'status' NOT IN (${sqlList(CLOSED_TASK_STATUSES)})
        AND EXISTS (
          SELECT 1 FROM events ev
          WHERE ev.entity_ids @> ARRAY[e.id]::bigint[]
            AND ev.semantic_type = 'work.candidate'
        )
      )
    )
  ORDER BY random()
  LIMIT ${SELECT_LIMIT}
`;

/**
 * The current round's candidates and reviews plus the receipt of the named
 * decision, for all tasks in one read. The per-caller bound keeps one busy
 * caller or task from crowding out the others.
 */
function eventsSql(tasks: readonly ReconcileTaskRecord[]): string {
  const targets = tasks
    .map(
      (task) =>
        `(${task.id}::bigint, ${task.work?.round ?? 1}, ${sqlLiteral(task.work_decision?.id ?? "")})`
    )
    .join(", ");
  return `
    SELECT * FROM (
      SELECT t.task_id, ev.id, ev.semantic_type, ev.origin_type, ev.payload_text,
        ev.metadata, ev.client_id, ev.created_by,
        row_number() OVER (
          PARTITION BY t.task_id, ev.semantic_type, ev.client_id ORDER BY ev.id
        ) AS caller_rank
      FROM (VALUES ${targets}) AS t(task_id, round, decision_id)
      JOIN events ev ON ev.entity_ids @> ARRAY[t.task_id]
      WHERE (
          ev.semantic_type IN ('work.candidate', 'work.review')
          AND ev.metadata->>'round' = t.round::text
        ) OR (
          ev.semantic_type = 'work.decision'
          AND ev.origin_type = 'view_interaction'
          AND ev.metadata->'value'->'set'->'work_decision'->>'id' = t.decision_id
        )
    ) ranked
    WHERE caller_rank <= ${EVENTS_PER_CALLER}
    ORDER BY id
  `;
}

async function resolveClientNames(
  client: ReactionClient,
  rows: readonly EventQueryRow[]
): Promise<Map<string, string>> {
  const sampleEvents = new Map<string, number>();
  for (const row of rows) {
    if (row.client_id) sampleEvents.set(row.client_id, Number(row.id));
  }
  const clientByEvent = new Map(
    [...sampleEvents].map(([clientId, eventId]) => [eventId, clientId])
  );
  const names = new Map<string, string>();
  const ids = [...clientByEvent.keys()];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const res = (await client.knowledge.read({
      content_ids: chunk,
      limit: chunk.length,
    })) as { content?: Array<{ id: number; client_name?: string | null }> };
    for (const item of res.content ?? []) {
      const clientId = clientByEvent.get(Number(item.id));
      if (clientId && item.client_name) names.set(clientId, item.client_name);
    }
  }
  return names;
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

  const eventRows = (await client.query(eventsSql(tasks))) as EventQueryRow[];
  const clientNames = await resolveClientNames(client, eventRows);
  const eventsByTask = new Map<number, ReconcileWorkEvent[]>();
  for (const row of eventRows) {
    const taskId = Number(row.task_id);
    const list = eventsByTask.get(taskId) ?? [];
    list.push({
      id: Number(row.id),
      semantic_type: row.semantic_type,
      origin_type: row.origin_type,
      payload_text: row.payload_text,
      metadata: parseJsonField(row.metadata),
      client_id: row.client_id,
      client_name: row.client_id ? clientNames.get(row.client_id) : null,
      created_by: row.created_by,
    });
    eventsByTask.set(taskId, list);
  }

  const appliesDecision = ({
    task,
    plan,
  }: {
    task: ReconcileTaskRecord;
    plan: TaskWorkPlan;
  }) =>
    plan.nextWork?.last_decision_event_id !== task.work?.last_decision_event_id;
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
      if (
        plan.needsNotify &&
        plan.notifyTitle &&
        plan.notifyBody &&
        plan.notifyIdempotencyKey
      ) {
        const { entity } = await client.entities.get({ entity_id: task.id });
        await client.notifications.send({
          title: plan.notifyTitle,
          body: plan.notifyBody,
          recipients: "admins",
          resource_url: entity.view_url,
          idempotency_key: plan.notifyIdempotencyKey,
        });
        totals.notified++;
        await writeWork(task, work, { ...work, notified_round: work.round });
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
