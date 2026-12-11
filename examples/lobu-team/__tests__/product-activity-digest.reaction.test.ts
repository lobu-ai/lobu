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
const OTHER = "fedcba9876543210fedcba9876543210";
const USER = "SyntheticUser0000000000000000001";

type Digest = { title?: string; content: string; metadata?: unknown };
type Issue = Record<string, string>;

/**
 * A workspace as the reaction sees it: the Issue tracker's records, and a
 * notification inbox that, like the server, delivers each idempotency key
 * once and answers a repeat with the existing notification.
 */
function workspace(issues: Record<string, Issue> = { [FP]: {} }) {
  const validateSend = getArgsValidator(notify)!;
  const delivered: Array<{ key: string; title: string; body: string }> = [];
  let unavailableFor: string | null = null;
  const client = {
    query: async (_sql: string) =>
      Object.entries(issues).map(([fingerprint, metadata]) => ({
        slug: `issue-${fingerprint}`,
        metadata: { fingerprint, ...metadata },
      })),
    notifications: {
      send: async (args: {
        idempotency_key: string;
        title: string;
        body: string;
      }) => {
        validateSend({ action: "send", ...args });
        if (args.body === unavailableFor) {
          unavailableFor = null;
          throw new Error("delivery unavailable");
        }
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
  /** A completed run; calling it again is the reaction task's retry. */
  const run = (digests: Digest[], windowEnd = "2026-10-01T00:20:00.000Z") => {
    expect(validate({ digests })).toBe(true);
    const end = Date.parse(windowEnd);
    const context = {
      extracted_data: { digests, log_progress: [] },
      window: {
        automation_id: 42,
        run_id: runId++,
        window_start: new Date(end - 1_200_000).toISOString(),
        window_end: windowEnd,
      },
    } as unknown as ReactionContext;
    return () => reaction(context, client);
  };
  return {
    issues,
    delivered,
    run,
    window: (digests: Digest[], windowEnd?: string) =>
      run(digests, windowEnd)(),
    /** The next send of this body fails, as a transient outage would. */
    failNext: (body: string) => {
      unavailableFor = body;
    },
  };
}

const issue = (
  content: string,
  state: string,
  since: string,
  priority = "medium",
  key = FP
): Digest => ({
  title: "Production issue",
  content,
  metadata: { topic: { kind: "issue", key, state, since, priority } },
});
const gap = (content: string, state: string, since: string): Digest => ({
  content,
  metadata: {
    topic: { kind: "monitoring_gap", key: "clickhouse_logs", state, since },
  },
});
const bodies = (w: ReturnType<typeof workspace>) =>
  w.delivered.map((d) => d.body);

describe("production digest delivery", () => {
  test("an uneventful check sends nothing", async () => {
    const w = workspace();
    await w.window([]);
    expect(w.delivered).toEqual([]);
  });

  test("an unchanged issue speaks once, then at most once per 24 hours after it began", async () => {
    const w = workspace();
    const since = "2026-10-01T23:00:00.000Z";
    await w.window(
      [issue("Quota failures are spreading.", "escalating", since)],
      "2026-10-01T23:20:00.000Z"
    );
    // Reworded, past UTC midnight, and with the same instant in another offset.
    await w.window(
      [
        issue(
          "Quota failures keep spreading.",
          "escalating",
          "2026-10-02T01:00:00+02:00"
        ),
      ],
      "2026-10-02T00:20:00.000Z"
    );
    await w.window(
      [issue("Still spreading.", "escalating", since)],
      "2026-10-02T22:40:00.000Z"
    );
    await w.window(
      [issue("Still spreading a day later.", "escalating", since)],
      "2026-10-02T23:20:00.000Z"
    );
    expect(bodies(w)).toEqual([
      "Quota failures are spreading.",
      "Still spreading a day later.",
    ]);
  });

  test("a low-priority issue speaks only when its lifecycle changes", async () => {
    const w = workspace();
    const since = "2026-09-30T04:00:00.000Z";
    for (const end of [
      "2026-10-01T00:20:00.000Z",
      "2026-10-02T00:20:00.000Z",
      "2026-10-03T00:20:00.000Z",
    ])
      await w.window(
        [issue(`Quota hit again by ${end}.`, "new", since, "low")],
        end
      );
    await w.window(
      [
        issue(
          "Quota hits are back.",
          "regressed",
          "2026-10-20T01:00:00.000Z",
          "low"
        ),
      ],
      "2026-10-20T01:20:00.000Z"
    );
    expect(bodies(w)).toEqual([
      "Quota hit again by 2026-10-01T00:20:00.000Z.",
      "Quota hits are back.",
    ]);
  });

  test("a regression after a same-day recovery is a new episode", async () => {
    const w = workspace();
    await w.window(
      [
        issue(
          "Run failures are back.",
          "regressed",
          "2026-10-01T01:00:00.000Z"
        ),
      ],
      "2026-10-01T01:20:00.000Z"
    );
    await w.window(
      [issue("Repaired and verified.", "resolved", "2026-10-01T02:00:00.000Z")],
      "2026-10-01T02:20:00.000Z"
    );
    await w.window(
      [
        issue(
          "Run failures returned.",
          "regressed",
          "2026-10-01T03:00:00.000Z"
        ),
      ],
      "2026-10-01T03:20:00.000Z"
    );
    await w.window(
      [
        issue(
          "Run failures continue.",
          "regressed",
          "2026-10-01T03:00:00.000Z"
        ),
      ],
      "2026-10-01T03:40:00.000Z"
    );
    expect(bodies(w)).toEqual([
      "Run failures are back.",
      "Repaired and verified.",
      "Run failures returned.",
    ]);
  });

  test("a gap that returns after a recovery is a new gap; only an open gap reminds", async () => {
    const w = workspace({});
    const first = "2026-10-01T01:00:00.000Z";
    const second = "2026-10-01T03:00:00.000Z";
    await w.window(
      [gap("Logs stale.", "gap", first)],
      "2026-10-01T01:20:00.000Z"
    );
    await w.window(
      [gap("Logs still stale.", "gap", first)],
      "2026-10-01T01:40:00.000Z"
    );
    await w.window(
      [gap("Logs are fresh again.", "recovered", first)],
      "2026-10-01T02:20:00.000Z"
    );
    await w.window(
      [gap("Logs stale again.", "gap", second)],
      "2026-10-01T03:20:00.000Z"
    );
    await w.window(
      [gap("Logs stale for a day.", "gap", second)],
      "2026-10-02T03:20:00.000Z"
    );
    await w.window(
      [gap("Logs recovered yesterday.", "recovered", first)],
      "2026-10-02T03:40:00.000Z"
    );
    expect(bodies(w)).toEqual([
      "Logs stale.",
      "Logs are fresh again.",
      "Logs stale again.",
      "Logs stale for a day.",
    ]);
  });

  test("a retried run repeats its own keys, whatever the tracker did since", async () => {
    const w = workspace({
      [FP]: { status: "new", priority: "medium" },
      [OTHER]: { status: "new", priority: "medium" },
    });
    const since = "2026-10-01T00:05:00.000Z";
    const completed = w.run([
      issue("Quota failures started.", "new", since),
      issue("Exports started failing.", "new", since, "medium", OTHER),
    ]);
    w.failNext("Exports started failing.");
    await expect(completed()).rejects.toThrow("delivery unavailable");
    // Before the retry the tracker escalates one and the board ignores the other.
    Object.assign(w.issues[FP]!, {
      status: "escalating",
      status_changed_at: "2026-10-01T00:30:00.000Z",
    });
    w.issues[OTHER]!.status = "ignored";
    const retried = await completed();
    expect(retried.repeated).toHaveLength(1);
    expect(retried.delivered).toHaveLength(1);
    // The escalation's own key is still free for the run that reports it.
    await w.window(
      [
        issue(
          "Quota failures are spreading.",
          "escalating",
          "2026-10-01T00:30:00.000Z"
        ),
      ],
      "2026-10-01T00:40:00.000Z"
    );
    expect(bodies(w)).toEqual([
      "Quota failures started.",
      "Exports started failing.",
      "Quota failures are spreading.",
    ]);
  });

  test("an issue item names a tracker record and an episode begun by the window's end", async () => {
    const w = workspace();
    const result = await w.window(
      [
        issue("Not tracked.", "new", "2026-10-01T00:00:00.000Z", "high", OTHER),
        issue("From the future.", "new", "2026-10-01T00:30:00.000Z"),
      ],
      "2026-10-01T00:20:00.000Z"
    );
    expect(result.dropped.map((d) => d.reason)).toEqual([
      "no_issue_record",
      "since_after_window",
    ]);
    expect(w.delivered).toEqual([]);
  });

  test("one-time facts are delivered once per state; usage once per counted day", async () => {
    const w = workspace({});
    const firstUse = (state: string, content: string): Digest => ({
      content,
      metadata: { topic: { kind: "new_user", key: USER, state } },
    });
    const usage = (since: string, content: string): Digest => ({
      content,
      metadata: {
        topic: { kind: "usage", key: "active_users", state: "up", since },
      },
    });
    const pr = (content: string): Digest => ({
      content,
      metadata: {
        topic: {
          kind: "pull_request",
          key: "synthetic-org/synthetic.repo#42",
          state: "merged",
        },
      },
    });
    const day1 = "2026-10-01T00:00:00.000Z";
    await w.window([
      firstUse("worked", "First calls succeeded."),
      usage(day1, "More people active."),
      pr("The fix merged."),
    ]);
    await w.window(
      [
        firstUse("worked", "First use, reworded."),
        usage(day1, "Still more active."),
        pr("The fix merged, reworded."),
      ],
      "2026-10-02T00:20:00.000Z"
    );
    await w.window(
      [
        firstUse("failed", "Their next run failed."),
        usage("2026-10-02T00:00:00.000Z", "More again today."),
      ],
      "2026-10-02T00:40:00.000Z"
    );
    expect(bodies(w)).toEqual([
      "First calls succeeded.",
      "More people active.",
      "The fix merged.",
      "Their next run failed.",
      "More again today.",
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
      const digests = [issue(content, "new", "2026-10-01T00:00:00.000Z")];
      if (!validate({ digests })) continue;
      const w = workspace();
      await w.window(digests);
      expect(w.delivered[0]!.body.length).toBeLessThanOrEqual(1000);
      expect(w.delivered[0]!.body.endsWith("\ud83d")).toBe(false);
    }
  });

  test("accepted Unicode titles pass the real notification validator", async () => {
    const w = workspace();
    await w.window([
      {
        ...issue("A meaningful update.", "new", "2026-10-01T00:00:00.000Z"),
        title: "😀".repeat(160),
      },
    ]);
    expect(w.delivered).toHaveLength(1);
  });

  test("the declared output requires a closed topic on every digest", () => {
    const item = (topic: unknown, content = "update") => ({
      content,
      metadata: { topic },
    });
    const since = "2026-10-01T00:00:00.000Z";
    const tracked = {
      kind: "issue",
      key: FP,
      state: "new",
      since,
      priority: "low",
    };
    expect(validate({ digests: [] })).toBe(true);
    for (const topic of [
      tracked,
      { ...tracked, since: "2026-10-01T02:00:00+02:00" },
      { kind: "new_user", key: USER, state: "failed" },
      { kind: "usage", key: "active_users", state: "up", since },
      {
        kind: "monitoring_gap",
        key: "github_feeds",
        state: "recovered",
        since,
      },
      {
        kind: "pull_request",
        key: "synthetic-org/synthetic.repo#42",
        state: "merged",
      },
    ])
      expect(validate({ digests: [item(topic)] })).toBe(true);
    const { since: _since, ...unmarked } = tracked;
    const { priority: _priority, ...unranked } = tracked;
    for (const digests of [
      [{ content: "no topic" }],
      [{ content: "no topic", metadata: {} }],
      [item(tracked, "")],
      [item(tracked, "x".repeat(1001))],
      [item({ ...tracked, key: "quota-series" })],
      [item(unmarked)],
      [item(unranked)],
      [item({ ...tracked, state: "ongoing" })],
      [item({ ...tracked, state: "ignored" })],
      [item({ ...tracked, since: "yesterday" })],
      [item({ kind: "error", key: "quota", state: "new" })],
      [item({ kind: "new_user", key: USER })],
      [item({ kind: "new_user", key: USER, state: "worked", since })],
      [item({ kind: "usage", key: "active_users", state: "up" })],
      [item({ kind: "usage", key: "signups", state: "up", since })],
      [
        item({
          kind: "usage",
          key: "active_users",
          state: "up",
          since,
          priority: "high",
        }),
      ],
      [
        item({
          kind: "monitoring_gap",
          key: "clickhouse_logs",
          state: "fixed",
          since,
        }),
      ],
      [item({ kind: "pull_request", key: "42", state: "merged" })],
      Array.from({ length: 4 }, () => item(tracked)),
    ])
      expect(validate({ digests })).toBe(false);
  });
});
