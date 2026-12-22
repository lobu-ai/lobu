import { describe, expect, test } from "bun:test";
import taskWorkRules from "../task-work.rules.ts";
import {
  COLLECTING_WINDOW_MS,
  NEEDS_DECISION_WINDOW_MS,
  planTaskWork,
  REVIEWING_WINDOW_MS,
  type ReconcileTaskRecord,
  type ReconcileWorkEvent,
  type TaskWorkDecision,
  type TaskWorkState,
  validateWorkPayload,
  WORK_VERSION,
} from "../work-reconciler.reaction.ts";

const VALID_BODY =
  "Investigated the indexing regression across three recent worker runs and verified the exact SQL plan change causing the latency spike. Proposed patch isolates the batch read without changing public APIs.";

const T0 = new Date("2026-04-01T10:00:00.000Z");

function makeTask(
  overrides: Partial<ReconcileTaskRecord> = {}
): ReconcileTaskRecord {
  return {
    id: 42,
    name: "Fix worker indexing spike",
    status: "open",
    priority: "high",
    task_fp: "fp-1",
    work: null,
    work_decision: null,
    ...overrides,
  };
}

function makeCandidate(
  id: number,
  clientId: string | null,
  clientName: string | null,
  overrides: Partial<ReconcileWorkEvent> & {
    round?: number;
    kind?: "analysis" | "research" | "draft";
    summary?: string;
    confidence?: "verified" | "hypothesis";
  } = {}
): ReconcileWorkEvent {
  const {
    round = 1,
    kind = "analysis",
    summary = `Candidate #${id} summary`,
    confidence = "verified",
    ...rest
  } = overrides;
  return {
    id,
    semantic_type: "work.candidate",
    origin_type: "api",
    payload_text: VALID_BODY,
    metadata: { round, kind, summary, confidence },
    client_id: clientId,
    client_name: clientName,
    created_by: "user_1",
    ...rest,
  };
}

function makeReview(
  id: number,
  targetEventId: number,
  clientId: string | null,
  clientName: string | null,
  verdict: "pass" | "revise" | "needs_decision",
  overrides: Partial<ReconcileWorkEvent> & {
    round?: number;
    score?: number;
    summary?: string;
  } = {}
): ReconcileWorkEvent {
  const {
    round = 1,
    score = 0.9,
    summary = `Review #${id} (${verdict})`,
    ...rest
  } = overrides;
  return {
    id,
    semantic_type: "work.review",
    origin_type: "api",
    payload_text: VALID_BODY,
    metadata: {
      round,
      target_event_id: targetEventId,
      verdict,
      score,
      summary,
    },
    client_id: clientId,
    client_name: clientName,
    created_by: "user_1",
    ...rest,
  };
}

function makeDecisionEvent(
  id: number,
  taskId: number,
  decision: TaskWorkDecision,
  opts: {
    originType?: string;
    view?: string;
    clientId?: string | null;
    clientName?: string | null;
    createdBy?: string | null;
    pendingApproval?: boolean;
  } = {}
): ReconcileWorkEvent {
  const {
    originType = "view_interaction",
    view = "task-work",
    clientId = null,
    clientName = null,
    createdBy = "user_human",
    pendingApproval = false,
  } = opts;
  return {
    id,
    semantic_type: "work.decision",
    origin_type: originType,
    payload_text: "",
    metadata: {
      view,
      action: decision.action,
      value: { entity_id: taskId, set: { work_decision: decision } },
      interaction: {
        action: decision.action,
        interaction_id: `int_${id}`,
        surface: clientId ? "mcp" : "web",
        view,
        actor: { platform: "lobu", id: createdBy ?? "anon" },
        result: pendingApproval
          ? {
              pending_approval: {
                entity_id: taskId,
                fields: { work_decision: decision },
              },
            }
          : {
              applied: {
                entity_id: taskId,
                fields: { work_decision: decision },
              },
            },
      },
    },
    client_id: clientId,
    client_name: clientName,
    created_by: createdBy,
  };
}

describe("work-reconciler pure planning and hygiene", () => {
  test("content hygiene rejects short/long payloads, secrets, control chars, and bidi overrides", () => {
    expect(validateWorkPayload(VALID_BODY).ok).toBe(true);
    expect(validateWorkPayload("too short").ok).toBe(false);
    expect(validateWorkPayload("a".repeat(6001)).ok).toBe(false);
    expect(
      validateWorkPayload(`${VALID_BODY} sk-proj-1234567890abcdef`).ok
    ).toBe(false);
    expect(validateWorkPayload(`${VALID_BODY} ghp_1234567890abcdef`).ok).toBe(
      false
    );
    expect(
      validateWorkPayload(`${VALID_BODY} xoxb-123456-789012-abcdef`).ok
    ).toBe(false);
    expect(
      validateWorkPayload(`${VALID_BODY} -----BEGIN PRIVATE KEY-----`).ok
    ).toBe(false);
    expect(validateWorkPayload(`${VALID_BODY}\u0007bell`).ok).toBe(false);
    expect(validateWorkPayload(`${VALID_BODY}\u202Ebidi`).ok).toBe(false);
  });

  test("lazy opens round 1, pins candidates at 3 or deadline, and converges deterministically", () => {
    const task = makeTask();
    const c1 = makeCandidate(10, "cli_a", "Claude Code", { summary: "Plan A" });
    const c2 = makeCandidate(11, "cli_b", "Codex CLI", { summary: "Plan B" });

    // 2 candidates before deadline -> stays collecting.
    const step1 = planTaskWork(task, [c1, c2], T0);
    expect(step1.changed).toBe(true);
    expect(step1.nextWork).toMatchObject({
      v: WORK_VERSION,
      round: 1,
      auto_revise_used: false,
      phase: "collecting",
      deadline_at: new Date(T0.getTime() + COLLECTING_WINDOW_MS).toISOString(),
    });
    expect(step1.nextWork?.candidates).toHaveLength(2);

    // Collecting deadline expires -> transitions to reviewing with pinned_candidate_ids.
    const tAfterCollect = new Date(T0.getTime() + COLLECTING_WINDOW_MS);
    const step2 = planTaskWork(
      makeTask({ work: step1.nextWork }),
      [c1, c2],
      tAfterCollect
    );
    expect(step2.nextWork?.phase).toBe("reviewing");
    expect(step2.nextWork?.pinned_candidate_ids).toEqual([10, 11]);
    expect(step2.nextWork?.deadline_at).toBe(
      new Date(tAfterCollect.getTime() + REVIEWING_WINDOW_MS).toISOString()
    );

    // Late candidate during reviewing is NOT pinned, and a review targeting it is ignored.
    const c3Late = makeCandidate(12, "cli_c", "Gemini CLI", {
      summary: "Late C",
    });
    const rLate = makeReview(20, 12, "cli_a", "Claude Code", "pass", {
      score: 1,
    });
    // Self-review (same client_id) and same normalized name across another client_id are rejected.
    const rSelfId = makeReview(21, 10, "cli_a", "Claude Code", "pass", {
      score: 1,
    });
    const rSelfName = makeReview(
      22,
      10,
      "cli_a_dup",
      "  claude   code! ",
      "pass",
      { score: 1 }
    );
    // PAT (client_id = null) review is excluded from independent review.
    const rPat = makeReview(23, 10, null, null, "pass", { score: 1 });
    // Wrong-round review is quarantined.
    const rWrongRound = makeReview(24, 10, "cli_b", "Codex CLI", "pass", {
      round: 2,
      score: 1,
    });

    const step3 = planTaskWork(
      makeTask({ work: step2.nextWork }),
      [c1, c2, c3Late, rLate, rSelfId, rSelfName, rPat, rWrongRound],
      new Date(tAfterCollect.getTime() + 60_000)
    );
    expect(step3.nextWork?.phase).toBe("reviewing");
    expect(step3.nextWork?.candidates.map((c) => c.pass)).toEqual([0, 0]);

    // Independent verified reviews arrive for both pinned candidates; higher score wins deterministically.
    const r1 = makeReview(25, 10, "cli_b", "Codex CLI", "pass", { score: 0.8 });
    const r2 = makeReview(26, 11, "cli_a", "Claude Code", "pass", {
      score: 0.95,
    });
    const step4 = planTaskWork(
      makeTask({ work: step2.nextWork }),
      [c1, c2, r1, r2],
      new Date(tAfterCollect.getTime() + 120_000)
    );
    expect(step4.nextWork?.phase).toBe("ready");
    expect(step4.nextWork?.winner_event_id).toBe(11);
    expect(step4.nextWork?.deadline_at).toBeNull();

    // Late revise after ready NEVER flips ready.
    const rLateRevise = makeReview(27, 11, "cli_c", "Gemini CLI", "revise");
    const step5 = planTaskWork(
      makeTask({ work: step4.nextWork }),
      [c1, c2, r1, r2, rLateRevise],
      new Date(tAfterCollect.getTime() + 180_000)
    );
    expect(step5.changed).toBe(false);
    expect(step5.nextWork?.phase).toBe("ready");
    expect(step5.nextWork?.winner_event_id).toBe(11);
  });

  test("auto-revise triggers at most once per retry, then escalates to needs_decision and expires to paused", () => {
    const c1 = makeCandidate(10, "cli_a", "Claude Code");
    const reviewingWork: TaskWorkState = {
      v: 2,
      round: 1,
      auto_revise_used: false,
      phase: "reviewing",
      phase_at: T0.toISOString(),
      deadline_at: new Date(T0.getTime() + REVIEWING_WINDOW_MS).toISOString(),
      task_fp: "fp-1",
      pinned_candidate_ids: [10],
      candidates: [],
    };
    const revise1 = makeReview(11, 10, "cli_b", "Codex CLI", "revise", {
      summary: "Add retry bounds for empty queues",
    });

    const autoRevised = planTaskWork(
      makeTask({ work: reviewingWork }),
      [c1, revise1],
      new Date(T0.getTime() + 60_000)
    );
    expect(autoRevised.nextWork).toMatchObject({
      round: 2,
      auto_revise_used: true,
      phase: "collecting",
      steer: "Add retry bounds for empty queues",
    });

    // Round 2 revised again -> needs_decision with deduplicated notification key.
    const c2 = makeCandidate(20, "cli_a", "Claude Code", { round: 2 });
    const reviewingR2: TaskWorkState = {
      ...autoRevised.nextWork!,
      phase: "reviewing",
      pinned_candidate_ids: [20],
      deadline_at: new Date(
        T0.getTime() + 2 * REVIEWING_WINDOW_MS
      ).toISOString(),
    };
    const revise2 = makeReview(21, 20, "cli_b", "Codex CLI", "revise", {
      round: 2,
      summary: "Still disagrees on failure policy",
    });
    const tR2 = new Date(T0.getTime() + 90_000);
    const escalated = planTaskWork(
      makeTask({ work: reviewingR2 }),
      [c1, revise1, c2, revise2],
      tR2
    );
    expect(escalated.nextWork?.phase).toBe("needs_decision");
    expect(escalated.nextWork?.deadline_at).toBe(
      new Date(tR2.getTime() + NEEDS_DECISION_WINDOW_MS).toISOString()
    );
    expect(escalated.needsNotify).toBe(true);
    expect(escalated.notifyIdempotencyKey).toBe("task-work-decision:42:r2");

    // Expiry of needs_decision -> quiet paused (never auto-accept).
    const tExpired = new Date(tR2.getTime() + NEEDS_DECISION_WINDOW_MS);
    const paused = planTaskWork(
      makeTask({ work: { ...escalated.nextWork!, notified_round: 2 } }),
      [c1, revise1, c2, revise2],
      tExpired
    );
    expect(paused.nextWork?.phase).toBe("paused");
    expect(paused.nextWork?.accepted_event_id ?? null).toBeNull();
    expect(paused.needsNotify).toBe(false);
  });

  test("honors verified human decisions (Web + allowlisted CLI), rejects forged/pending/third-party, and handles stale expected_round", () => {
    const readyWork: TaskWorkState = {
      v: 2,
      round: 2,
      auto_revise_used: true,
      phase: "ready",
      phase_at: T0.toISOString(),
      deadline_at: null,
      task_fp: "fp-1",
      winner_event_id: 50,
      candidates: [
        {
          id: 50,
          actor: "client:cli_a",
          actor_name: "Claude Code",
          kind: "analysis",
          summary: "Winner summary",
          pass: 1,
          revise: 0,
          reviewers: ["client:cli_b"],
        },
      ],
    };

    const decision: TaskWorkDecision = {
      id: "dec_1",
      action: "accept",
      target_event_id: 50,
      expected_round: 2,
    };

    // Forged knowledge.save (origin_type = 'api') -> ignored.
    const forged = planTaskWork(
      makeTask({ work: readyWork, work_decision: decision }),
      [makeDecisionEvent(60, 42, decision, { originType: "api" })],
      T0
    );
    expect(forged.changed).toBe(false);

    // Pending approval receipt while work_decision has not yet been written -> ignored.
    const pending = planTaskWork(
      makeTask({ work: readyWork, work_decision: null }),
      [makeDecisionEvent(61, 42, decision, { pendingApproval: true })],
      T0
    );
    expect(pending.changed).toBe(false);

    // Once approved, task.metadata.work_decision carries decision.id matching the held receipt -> accepted.
    const approvedAfterPending = planTaskWork(
      makeTask({ work: readyWork, work_decision: decision }),
      [makeDecisionEvent(61, 42, decision, { pendingApproval: true })],
      T0
    );
    expect(approvedAfterPending.changed).toBe(true);
    expect(approvedAfterPending.nextWork?.phase).toBe("accepted");
    expect(approvedAfterPending.nextWork?.accepted_event_id).toBe(50);

    // Unauthorized third-party OAuth client -> ignored.
    const thirdParty = planTaskWork(
      makeTask({ work: readyWork, work_decision: decision }),
      [
        makeDecisionEvent(62, 42, decision, {
          clientId: "cli_evil",
          clientName: "Random Third Party App",
        }),
      ],
      T0
    );
    expect(thirdParty.changed).toBe(false);

    // Allowlisted CLI client with stale expected_round -> acknowledged without applying.
    const staleDecision: TaskWorkDecision = {
      ...decision,
      id: "dec_stale",
      expected_round: 1,
    };
    const stale = planTaskWork(
      makeTask({ work: readyWork, work_decision: staleDecision }),
      [
        makeDecisionEvent(63, 42, staleDecision, {
          clientId: "cli_lobu",
          clientName: "Lobu CLI",
        }),
      ],
      T0
    );
    expect(stale.changed).toBe(true);
    expect(stale.nextWork?.phase).toBe("ready");
    expect(stale.nextWork?.acted_decision_id).toBe("dec_stale");

    // Lobu Web session (client_id = null) -> accepted!
    const accepted = planTaskWork(
      makeTask({ work: readyWork, work_decision: decision }),
      [makeDecisionEvent(64, 42, decision, { clientId: null })],
      T0
    );
    expect(accepted.changed).toBe(true);
    expect(accepted.nextWork?.phase).toBe("accepted");
    expect(accepted.nextWork?.accepted_event_id).toBe(50);
    expect(accepted.nextWork?.acted_decision_id).toBe("dec_1");
    expect(accepted.nextWork?.last_decision_event_id).toBe(64);
  });

  test("task-work.rules.ts enforces v=2, monotonic round, and winner/accepted invariants", () => {
    const runRule = (
      committed: Record<string, unknown>,
      next: Record<string, unknown>
    ) => {
      let denied: string | null = null;
      try {
        taskWorkRules({
          op: "update",
          committed,
          patch: next,
          next: { ...committed, ...next },
          changed: (f) =>
            JSON.stringify(committed[f]) !== JSON.stringify(next[f]),
          deny: (reason) => {
            denied = reason;
            throw new Error(reason);
          },
          escalate: () => undefined,
        });
      } catch {
        // expected on deny
      }
      return denied;
    };

    expect(runRule({}, {})).toBeNull();
    expect(
      runRule({}, { work: { v: 1, round: 1, phase: "collecting" } })
    ).toMatch(/v must be 2/);
    expect(
      runRule({}, { work: { v: 2, round: 0, phase: "collecting" } })
    ).toMatch(/round must be an integer >= 1/);
    expect(
      runRule(
        { work: { v: 2, round: 3, phase: "collecting" } },
        { work: { v: 2, round: 2, phase: "collecting" } }
      )
    ).toMatch(/cannot decrease/);
    expect(runRule({}, { work: { v: 2, round: 1, phase: "ready" } })).toMatch(
      /winner_event_id/
    );
    expect(
      runRule({}, { work: { v: 2, round: 1, phase: "accepted" } })
    ).toMatch(/accepted_event_id/);
    expect(
      runRule(
        { work: { v: 2, round: 1, phase: "reviewing" } },
        { work: { v: 2, round: 1, phase: "ready", winner_event_id: 99 } }
      )
    ).toBeNull();
  });
});
