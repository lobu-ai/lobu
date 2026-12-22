import { describe, expect, test } from "bun:test";
import taskWorkRules from "../task-work.rules.ts";
import {
  NEEDS_DECISION_WINDOW_MS,
  planTaskWork,
  type ReconcileTaskRecord,
  type ReconcileWorkEvent,
  type TaskWorkDecision,
  type TaskWorkPlan,
  VERSIONS_BEFORE_ASKING,
  validateWorkPayload,
  WORKING_WINDOW_MS,
} from "../work-reconciler.reaction.ts";

const VALID_BODY =
  "Investigated the indexing regression across three recent worker runs and verified the exact SQL plan change causing the latency spike. Proposed patch isolates the batch read without changing public APIs.";

const T0 = new Date("2026-04-01T10:00:00.000Z");
const after = (ms: number) => new Date(T0.getTime() + ms);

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

/** `history` is what this version replaced, oldest first. */
function version(
  id: number,
  app: string | null,
  history: ReconcileWorkEvent[] = [],
  body = VALID_BODY
): ReconcileWorkEvent {
  return {
    id,
    semantic_type: "work.version",
    origin_type: null,
    payload_text: body,
    metadata: {
      kind: "analysis",
      summary: `Version ${id}`,
      confidence: "verified",
    },
    client_id: app && `client-${app}`,
    client_name: app,
    created_by: "user_1",
    history,
  };
}

function review(
  id: number,
  target: number,
  app: string | null,
  verdict: "pass" | "revise" | "needs_decision",
  clientId = app && `client-${app}`
): ReconcileWorkEvent {
  return {
    id,
    semantic_type: "work.review",
    origin_type: null,
    payload_text: VALID_BODY,
    metadata: {
      target_event_id: target,
      verdict,
      summary: `Review ${id}: ${verdict}`,
    },
    client_id: clientId,
    client_name: app,
    created_by: "user_1",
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

describe("task work planning", () => {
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

  test("assistants build on one version until someone other than its author passes it", () => {
    const v1 = version(10, "Claude Code");
    const opened = planTaskWork(makeTask(), [v1], T0).nextWork;
    expect(opened?.phase).toBe("working");

    // Codex improves it. A pass of the old version says nothing about the new one.
    const v2 = version(12, "Codex CLI", [v1]);
    const improved = planTaskWork(
      makeTask({ work: opened }),
      [v2, review(11, 10, "Gemini CLI", "pass")],
      after(60_000)
    ).nextWork;
    expect(improved).toMatchObject({
      phase: "working",
      deadline_at: after(60_000 + WORKING_WINDOW_MS).toISOString(),
      versions: [
        {
          id: 12,
          number: 2,
          author: "Codex CLI",
          contributors: ["Claude Code", "Codex CLI"],
          pass: 0,
        },
      ],
    });

    // Its author, another login of its author, and an unidentified caller don't count.
    const notIndependent = [
      review(13, 12, "Codex CLI", "pass"),
      review(14, 12, " codex   cli! ", "pass", "client-other"),
      review(15, 12, null, "pass"),
    ];
    expect(
      planTaskWork(
        makeTask({ work: improved }),
        [v2, ...notIndependent],
        after(120_000)
      ).nextWork?.versions[0]?.pass
    ).toBe(0);

    // The assistant whose version was replaced may pass the replacement.
    const ready = planTaskWork(
      makeTask({ work: improved }),
      [v2, review(16, 12, "Claude Code", "pass")],
      after(120_000)
    ).nextWork;
    expect(ready).toMatchObject({ phase: "ready", ready_event_id: 12 });

    // Someone still improves it: back to work, now waiting for a check of v3.
    const reopened = planTaskWork(
      makeTask({ work: ready }),
      [version(17, "Gemini CLI", [v1, v2])],
      after(180_000)
    ).nextWork;
    expect(reopened).toMatchObject({
      phase: "working",
      ready_event_id: null,
      versions: [{ id: 17, number: 3 }],
    });
  });

  test("an objection blocks a version until it is replaced or a reviewer changes their mind", () => {
    const v1 = version(10, "Claude Code");
    const work = planTaskWork(makeTask(), [v1], T0).nextWork;
    const objection = review(11, 10, "Codex CLI", "revise");
    const pass = review(12, 10, "Gemini CLI", "pass");
    const blocked = planTaskWork(
      makeTask({ work }),
      [v1, objection, pass],
      after(60_000)
    ).nextWork;
    expect(blocked).toMatchObject({
      phase: "working",
      versions: [{ pass: 1, revise: 1 }],
    });

    expect(
      planTaskWork(
        makeTask({ work: blocked }),
        [v1, objection, pass, review(13, 10, "Codex CLI", "pass")],
        after(120_000)
      ).nextWork?.phase
    ).toBe("ready");

    const asked = planTaskWork(
      makeTask({ work: blocked }),
      [v1, objection, pass],
      after(WORKING_WINDOW_MS)
    );
    expect(asked.nextWork?.phase).toBe("needs_decision");
    expect(asked.nextWork?.decision_prompt).toContain("Review 11: revise");
    expect(asked.needsNotify).toBe(true);
  });

  test("a person picks only when separate approaches both pass", () => {
    const a = version(10, "Claude Code");
    const b = version(11, "Codex CLI");
    const work = planTaskWork(makeTask(), [a, b], T0).nextWork;
    expect(work?.versions).toHaveLength(2);
    const passA = review(12, 10, "Codex CLI", "pass");
    const passB = review(13, 11, "Claude Code", "pass");
    const next = (events: ReconcileWorkEvent[], now = after(60_000)) =>
      planTaskWork(makeTask({ work }), events, now).nextWork;

    // The other approach still deserves its check, but not forever.
    expect(next([a, b, passA])?.phase).toBe("working");
    expect(next([a, b, passA], after(WORKING_WINDOW_MS))).toMatchObject({
      phase: "ready",
      ready_event_id: 10,
    });
    expect(next([a, b, passA, passB])?.phase).toBe("needs_decision");

    // Claude Code moves over to build on Codex's approach: one line again.
    expect(next([a, version(14, "Claude Code", [b])])?.versions).toMatchObject([
      { id: 14, contributors: ["Codex CLI", "Claude Code"] },
    ]);
  });

  test("an unusable replacement does not take the good version with it", () => {
    const v1 = version(10, "Claude Code");
    const broken = version(11, "Codex CLI", [v1], "Same, fixed a typo.");
    expect(
      planTaskWork(makeTask(), [broken], T0).nextWork?.versions
    ).toMatchObject([{ id: 10, number: 1, author: "Claude Code" }]);
  });

  test("assistants that keep replacing each other end up asking a person", () => {
    const chain: ReconcileWorkEvent[] = [];
    let plan: TaskWorkPlan | null = null;
    for (let i = 0; i < VERSIONS_BEFORE_ASKING; i++) {
      const app = i % 2 === 0 ? "Claude Code" : "Codex CLI";
      const tip = version(10 + i, app, [...chain]);
      chain.push(tip);
      plan = planTaskWork(
        makeTask({ work: plan?.nextWork ?? null }),
        [tip],
        after(i * 60_000)
      );
      expect(plan.nextWork?.phase).toBe(
        i === VERSIONS_BEFORE_ASKING - 1 ? "needs_decision" : "working"
      );
    }
  });

  test("an open question outlives newer versions, then goes quiet and wakes on new work", () => {
    const v1 = version(10, "Claude Code");
    const work = planTaskWork(makeTask(), [v1], T0).nextWork;
    const asked = planTaskWork(
      makeTask({ work }),
      [v1, review(11, 10, "Codex CLI", "needs_decision")],
      T0
    ).nextWork;
    expect(asked?.phase).toBe("needs_decision");

    const v2 = version(12, "Codex CLI", [v1]);
    const waiting = planTaskWork(
      makeTask({ work: asked }),
      [v2],
      after(60_000)
    ).nextWork;
    expect(waiting).toMatchObject({
      phase: "needs_decision",
      versions: [{ id: 12 }],
    });

    const paused = planTaskWork(
      makeTask({ work: waiting }),
      [v2],
      after(NEEDS_DECISION_WINDOW_MS)
    ).nextWork;
    expect(paused).toMatchObject({ phase: "paused", accepted_event_id: null });
    expect(
      planTaskWork(
        makeTask({ work: paused }),
        [version(13, "Claude Code", [v1, v2])],
        after(NEEDS_DECISION_WINDOW_MS + 60_000)
      ).nextWork?.phase
    ).toBe("working");
  });

  test("editing the task asks for a fresh check, not new work", () => {
    const v1 = version(10, "Claude Code");
    const pass = review(11, 10, "Codex CLI", "pass");
    const ready = planTaskWork(makeTask(), [v1, pass], T0).nextWork;
    expect(ready?.phase).toBe("ready");

    const edited = planTaskWork(
      makeTask({ work: ready, task_fp: "fp-2" }),
      [v1, pass],
      after(60_000)
    ).nextWork;
    expect(edited).toMatchObject({ phase: "working", versions: [{ pass: 0 }] });
    expect(
      planTaskWork(
        makeTask({ work: edited, task_fp: "fp-2" }),
        [v1, pass, review(12, 10, "Codex CLI", "pass")],
        after(120_000)
      ).nextWork?.phase
    ).toBe("ready");
  });

  test("only a person's own click decides, and a change request needs a newer version", () => {
    const v1 = version(50, "Claude Code");
    const pass = review(51, 50, "Codex CLI", "pass");
    const ready = planTaskWork(makeTask(), [v1, pass], T0).nextWork;
    const decide = (
      decision: TaskWorkDecision,
      opts: Parameters<typeof makeDecisionEvent>[3] = {},
      field: TaskWorkDecision | null = decision
    ) =>
      planTaskWork(
        makeTask({ work: ready, work_decision: field }),
        [v1, pass, makeDecisionEvent(60, 42, decision, opts)],
        T0
      );
    const accept: TaskWorkDecision = {
      id: "dec_1",
      action: "accept",
      target_event_id: 50,
    };

    // Saved as knowledge instead of clicked, still awaiting approval, or by an unknown app.
    expect(decide(accept, { originType: "api" }).changed).toBe(false);
    expect(decide(accept, { pendingApproval: true }, null).changed).toBe(false);
    expect(
      decide(accept, { clientId: "x", clientName: "Some App" }).changed
    ).toBe(false);

    for (const opts of [
      {},
      { pendingApproval: true },
      { clientId: "cli", clientName: "Lobu CLI" },
    ]) {
      expect(decide(accept, opts).nextWork).toMatchObject({
        phase: "accepted",
        accepted_event_id: 50,
        acted_decision_id: "dec_1",
        last_decision_event_id: 60,
      });
    }
    expect(decide({ ...accept, target_event_id: 999 }).nextWork).toMatchObject({
      phase: "ready",
      acted_decision_id: "dec_1",
    });

    const revised = decide({
      id: "dec_2",
      action: "revise",
      note: "Cover empty queues",
    }).nextWork;
    expect(revised).toMatchObject({
      phase: "working",
      steer: "Cover empty queues",
    });
    const next = (events: ReconcileWorkEvent[]) =>
      planTaskWork(makeTask({ work: revised }), events, after(60_000)).nextWork;
    // Another pass of the version the person sent back changes nothing.
    expect(next([v1, pass, review(61, 50, "Gemini CLI", "pass")])?.phase).toBe(
      "working"
    );
    expect(
      next([
        version(62, "Codex CLI", [v1]),
        review(63, 62, "Claude Code", "pass"),
      ])
    ).toMatchObject({ phase: "ready", ready_event_id: 62 });
  });

  test("the task rules require the event a ready or accepted state points at", () => {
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
    expect(runRule({}, { work: { v: 1, phase: "working" } })).toMatch(
      /v must be 2/
    );
    expect(runRule({}, { work: { v: 2, phase: "ready" } })).toMatch(
      /ready_event_id/
    );
    expect(runRule({}, { work: { v: 2, phase: "accepted" } })).toMatch(
      /accepted_event_id/
    );
    expect(
      runRule({}, { work: { v: 2, phase: "ready", ready_event_id: 99 } })
    ).toBeNull();
  });
});
