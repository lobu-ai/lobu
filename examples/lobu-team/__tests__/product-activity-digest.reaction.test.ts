import { describe, expect, test } from "bun:test";
import type { ReactionClient, ReactionContext } from "@lobu/connector-sdk";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { notify } from "../../../packages/server/src/tools/admin/notify";
import { getArgsValidator } from "../../../packages/server/src/tools/validate-args";
import reaction, { input } from "../product-activity-digest.reaction";

// The options complete-window validates extracted_data with.
const validate = addFormats(
  new Ajv({ allErrors: true, strict: false, removeAdditional: true })
).compile(input);

const FP = "0123456789abcdef0123456789abcdef";
const USER = "SyntheticUser0000000000000000001";

type Digest = { title?: string; content: string; metadata?: unknown };
type Issue = Record<string, string>;

/**
 * A workspace as the reaction sees it: Issue tracker records it can read and
 * a notification inbox that, like the server, delivers each idempotency key
 * once and answers a repeat with the existing notification.
 */
function workspace(issues: Record<string, Issue> = {}) {
  const validateSend = getArgsValidator(notify)!;
  const delivered: Array<{ key: string; title: string; body: string }> = [];
  const client = {
    query: async (_sql: string) =>
      Object.entries(issues).map(([fingerprint, metadata]) => ({
        metadata: { fingerprint, ...metadata },
      })),
    notifications: {
      send: async (args: {
        idempotency_key: string;
        title: string;
        body: string;
      }) => {
        validateSend({ action: "send", ...args });
        const prior = delivered.findIndex(
          (d) => d.key === args.idempotency_key
        );
        if (prior >= 0)
          return { event_id: prior, notified_count: 0, url: null };
        delivered.push({
          key: args.idempotency_key,
          title: args.title,
          body: args.body,
        });
        return { event_id: delivered.length - 1, notified_count: 1, url: null };
      },
    },
  } as unknown as ReactionClient;
  let runId = 77;
  const window = (digests: Digest[], day = "2026-10-01") => {
    expect(validate({ digests })).toBe(true);
    return reaction(
      {
        extracted_data: { digests, log_progress: [] },
        window: {
          automation_id: 42,
          run_id: runId++,
          window_start: `${day}T00:00:00.000Z`,
          window_end: `${day}T00:20:00.000Z`,
        },
      } as unknown as ReactionContext,
      client
    );
  };
  return { issues, delivered, window };
}

const issueItem = (content: string, key = FP): Digest => ({
  title: "Production issue",
  content,
  metadata: { topic: { kind: "issue", key } },
});

describe("production digest delivery", () => {
  test("an uneventful check sends nothing", async () => {
    const w = workspace();
    await w.window([]);
    expect(w.delivered).toEqual([]);
  });

  test("a reworded repeat of an unchanged issue is delivered once per day", async () => {
    const w = workspace({ [FP]: { status: "ongoing", priority: "medium" } });
    await w.window([issueItem("SDK quota hit again at 02:15.")]);
    await w.window([
      issueItem("SDK quota hit twice more, at 02:30 and 02:45."),
    ]);
    expect(w.delivered.map((d) => d.body)).toEqual([
      "SDK quota hit again at 02:15.",
    ]);
    await w.window([issueItem("SDK quota hit again at 00:15.")], "2026-10-02");
    expect(w.delivered).toHaveLength(2);
  });

  test("a low-priority series speaks only when its tracker state changes", async () => {
    const w = workspace({
      [FP]: {
        status: "ongoing",
        priority: "low",
        first_seen: "2026-09-20T04:34:28.000Z",
      },
    });
    for (const day of ["2026-10-01", "2026-10-02", "2026-10-03"])
      await w.window([issueItem(`Quota hit again on ${day}.`)], day);
    expect(w.delivered).toHaveLength(1);
    // The tracker resolves it after a quiet fortnight: not a recovery.
    Object.assign(w.issues[FP]!, {
      status: "resolved",
      resolution: "auto",
      resolved_at: "2026-10-17T00:00:00.000Z",
    });
    await w.window([issueItem("Quota series recovered.")], "2026-10-17");
    expect(w.delivered).toHaveLength(1);
    Object.assign(w.issues[FP]!, {
      status: "regressed",
      regressed_at: "2026-10-20T01:00:00.000Z",
    });
    await w.window([issueItem("Quota hits are back.")], "2026-10-20");
    await w.window([issueItem("Quota hit again.")], "2026-10-21");
    expect(w.delivered.map((d) => d.body)).toEqual([
      "Quota hit again on 2026-10-01.",
      "Quota hits are back.",
    ]);
  });

  test("a tracker state change gets through the same day", async () => {
    const w = workspace({ [FP]: { status: "new", priority: "high" } });
    await w.window([issueItem("New failure.")]);
    w.issues[FP]!.status = "escalating";
    await w.window([issueItem("Failure is spreading.")]);
    expect(w.delivered).toHaveLength(2);
  });

  test("an issue is reported only from a live tracker record that supports it", async () => {
    const ignored = "11111111111111111111111111111111";
    const fixed = "22222222222222222222222222222222";
    const repaired = "33333333333333333333333333333333";
    const w = workspace({
      [ignored]: { status: "ignored", priority: "medium" },
      [fixed]: { status: "resolved", resolution: "fix", priority: "medium" },
      [repaired]: {
        status: "resolved",
        resolution: "manual",
        priority: "high",
      },
    });
    const result = await w.window([
      issueItem(
        "A failure with no issue record.",
        "ffffffffffffffffffffffffffffffff"
      ),
      issueItem("An ignored failure.", ignored),
      issueItem("A merged fix, not yet observed.", fixed),
    ]);
    expect(result.dropped.map((d) => d.reason)).toEqual([
      "no_issue_record",
      "status_ignored",
      "resolution_without_proof",
    ]);
    await w.window([issueItem("The repaired workflow succeeded.", repaired)]);
    expect(w.delivered.map((d) => d.body)).toEqual([
      "The repaired workflow succeeded.",
    ]);
  });

  test("one-time facts are delivered once per state; gaps remind daily", async () => {
    const w = workspace();
    const firstUse = (state: string, content: string): Digest => ({
      content,
      metadata: { topic: { kind: "new_user", key: USER, state } },
    });
    const gap = (state: string, content: string): Digest => ({
      content,
      metadata: {
        topic: { kind: "monitoring_gap", key: "clickhouse_logs", state },
      },
    });
    await w.window([
      firstUse("worked", "First calls succeeded."),
      gap("gap", "Logs stale."),
    ]);
    await w.window(
      [
        firstUse("worked", "First use, reworded."),
        gap("gap", "Logs still stale."),
      ],
      "2026-10-02"
    );
    await w.window(
      [firstUse("failed", "Their next run failed.")],
      "2026-10-02"
    );
    await w.window([gap("recovered", "Logs are fresh again.")], "2026-10-02");
    expect(w.delivered.map((d) => d.body)).toEqual([
      "First calls succeeded.",
      "Logs stale.",
      "Logs still stale.",
      "Their next run failed.",
      "Logs are fresh again.",
    ]);
  });

  test("every accepted boundary body passes the real notification validator", async () => {
    for (const content of [
      "x".repeat(1000),
      "x".repeat(1001),
      "x".repeat(3500),
      "😀".repeat(1000),
      `${"x".repeat(999)}😀`,
    ]) {
      const digests = [
        { content, metadata: { topic: { kind: "issue", key: FP } } },
      ];
      if (!validate({ digests })) continue;
      const w = workspace({ [FP]: { status: "new", priority: "high" } });
      await w.window(digests);
      expect(w.delivered[0]!.body.length).toBeLessThanOrEqual(1000);
      expect(w.delivered[0]!.body.endsWith("\ud83d")).toBe(false);
    }
  });

  test("accepted Unicode titles pass the real notification validator", async () => {
    const w = workspace({ [FP]: { status: "new", priority: "high" } });
    await w.window([
      { ...issueItem("A meaningful update."), title: "😀".repeat(160) },
    ]);
    expect(w.delivered).toHaveLength(1);
  });

  test("the declared output requires a closed topic on every digest", () => {
    const item = (topic: unknown, content = "update") => ({
      content,
      metadata: { topic },
    });
    expect(validate({ digests: [] })).toBe(true);
    for (const topic of [
      { kind: "issue", key: FP },
      { kind: "new_user", key: USER, state: "failed" },
      { kind: "usage", key: "active_users", state: "up" },
      { kind: "monitoring_gap", key: "github_feeds", state: "recovered" },
      {
        kind: "pull_request",
        key: "synthetic-org/synthetic.repo#42",
        state: "merged",
      },
    ])
      expect(validate({ digests: [item(topic)] })).toBe(true);
    for (const digests of [
      [{ content: "no topic" }],
      [{ content: "no topic", metadata: {} }],
      [item({ kind: "issue", key: FP }, "")],
      [item({ kind: "issue", key: FP }, "x".repeat(1001))],
      [item({ kind: "issue", key: "quota-series" })],
      [item({ kind: "issue", key: FP, state: "resolved" })],
      [item({ kind: "error", key: "quota" })],
      [item({ kind: "new_user", key: USER })],
      [item({ kind: "usage", key: "signups", state: "up" })],
      [
        item({
          kind: "monitoring_gap",
          key: "clickhouse_logs",
          state: "fixed",
        }),
      ],
      [item({ kind: "pull_request", key: "42", state: "merged" })],
      Array.from({ length: 4 }, () => item({ kind: "issue", key: FP })),
    ])
      expect(validate({ digests })).toBe(false);
  });
});
