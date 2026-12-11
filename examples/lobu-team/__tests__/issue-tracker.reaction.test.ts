import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildIssueRepair } from "../scripts/build-issue-repair";
import trackIssues, {
  HEALTH_SCOPE,
  type HealthResource,
  healthProblem,
  type IssueRecord,
  type Occurrence,
  planHealthChanges,
  planIssueChanges,
  RULES,
  readHealthSnapshot,
  runIssueTracker,
} from "../issue-tracker.reaction";

const NOW = new Date("2026-11-04T12:00:00.000Z");
const ago = (hours: number) =>
  new Date(NOW.getTime() - hours * 3_600_000).toISOString();
const FP = (n: number) => n.toString(16).padStart(32, "0");

function occ(overrides: Partial<Occurrence> = {}): Occurrence {
  return {
    fingerprint: FP(1),
    kind: "system",
    source: "server",
    title: "Error: boom",
    culprit: "GET /x",
    message: "boom",
    first_seen: ago(3),
    last_seen: ago(0.1),
    seen_2h: 1,
    seen_24h: RULES.systemMinSeen24h,
    seen_14d: RULES.systemMinSeen24h,
    max_orgs: 1,
    max_users: RULES.highMinUsers,
    releases_2h: ["rel-b"],
    last_release: "rel-b",
    sample_trace_id: "trace",
    request: "",
    ...overrides,
  };
}

function issue(overrides: Partial<IssueRecord> = {}): IssueRecord {
  return {
    id: 7,
    fingerprint: FP(1),
    status: "ongoing",
    first_seen: ago(24 * 30),
    last_seen: ago(1),
    ...overrides,
  };
}

const plan = (o: Occurrence[], i: IssueRecord[], created = 0) =>
  planIssueChanges(o, i, NOW, created);

describe("issue creation gate", () => {
  test("system errors need three sightings or two workspaces", () => {
    expect(plan([occ({ seen_24h: 2 })], [])).toEqual([]);
    expect(plan([occ({ seen_24h: 1, max_orgs: 2 })], [])[0]?.action).toBe(
      "create"
    );
    const [created] = plan([occ({ max_users: 0, max_orgs: 0 })], []);
    expect(created).toMatchObject({
      action: "create",
      name: "Error: boom",
      metadata: {
        fingerprint: FP(1),
        status: "new",
        kind: "system",
        priority: "medium",
      },
    });
  });

  test("user errors only become issues when they spike", () => {
    expect(plan([occ({ kind: "user", seen_24h: 12 })], [])).toEqual([]);
    expect(
      plan([occ({ kind: "user", seen_24h: RULES.userMinSeen24h })], [])[0]
    ).toMatchObject({
      action: "create",
      metadata: { priority: "low" },
    });
  });

  test("reach makes a system issue high priority; volume alone does not", () => {
    // One crawler walking distinct URLs: a sighting each, nobody attached.
    expect(
      plan([occ({ seen_24h: 500, max_users: 0, max_orgs: 0 })], [])[0]
    ).toMatchObject({
      metadata: { priority: "medium" },
    });
    // One named user is still a single support case, not a page.
    expect(
      plan(
        [occ({ seen_24h: RULES.systemMinSeen24h, max_users: 1, max_orgs: 0 })],
        []
      )[0]
    ).toMatchObject({
      metadata: { priority: "medium" },
    });
    // Two named users in an hour is reach: a tenth of daily actives.
    expect(
      plan(
        [
          occ({
            seen_24h: RULES.systemMinSeen24h,
            max_users: RULES.highMinUsers,
            max_orgs: 0,
          }),
        ],
        []
      )[0]
    ).toMatchObject({
      metadata: { priority: "high" },
    });
    expect(
      plan(
        [
          occ({
            kind: "dependency",
            max_users: 0,
            max_orgs: RULES.highMinOrgs,
          }),
        ],
        []
      )[0]
    ).toMatchObject({
      metadata: { priority: "high" },
    });
  });

  test("a request failing in browsers is an issue only when it spikes", () => {
    const failed = occ({ source: "browser", kind: "dependency" });
    expect(plan([{ ...failed, seen_24h: 500 }], [])).toEqual([]);
    expect(plan([{ ...failed, max_orgs: RULES.highMinOrgs }], [])).toEqual([]);
    const spike = { ...failed, seen_2h: 40, seen_24h: 45, seen_14d: 60 };
    expect(plan([spike], [])[0]).toMatchObject({
      action: "create",
      metadata: { status: "escalating", priority: "high" },
    });
    // A page defect in the browser keeps the system gate.
    expect(plan([occ({ source: "browser" })], [])[0]?.action).toBe("create");
  });

  test("a cross-origin script error carries nothing to fix and is never an issue", () => {
    const opaque = occ({
      source: "browser",
      title: "Error: Script error.",
      message: RULES.opaqueBrowserError,
      seen_24h: 500,
    });
    expect(plan([opaque], [])).toEqual([]);
    expect(plan([{ ...opaque, source: "server" }], [])[0]?.action).toBe(
      "create"
    );
  });

  test("one system error on a sign-in or consent route is a high-priority issue", () => {
    const blocked = occ({
      culprit: "GET /connect/oauth/callback",
      seen_2h: 1,
      seen_24h: 1,
      seen_14d: 1,
      max_orgs: 0,
      max_users: 0,
    });
    expect(plan([blocked], [])[0]).toMatchObject({
      action: "create",
      metadata: { priority: "high" },
    });
    expect(plan([{ ...blocked, kind: "user" }], [])).toEqual([]);
    expect(plan([{ ...blocked, culprit: "GET /x" }], [])).toEqual([]);
    const louder = Array.from({ length: 5 }, (_, n) =>
      occ({ fingerprint: FP(n + 2), seen_24h: 50 })
    );
    const changes = plan([...louder, blocked], [], 1);
    expect(changes.find((c) => c.fingerprint === FP(1))?.action).toBe("create");
  });

  test("a logged error during a sign-in request is a high-priority issue on first sighting", () => {
    const logged = occ({
      culprit: "log lobu-server",
      request: "GET /connect/oauth/callback",
      seen_2h: 1,
      seen_24h: 1,
      seen_14d: 1,
      max_orgs: 0,
      max_users: 0,
    });
    expect(plan([logged], [])[0]).toMatchObject({
      action: "create",
      metadata: { priority: "high", request: "GET /connect/oauth/callback" },
      alert: {
        title:
          "New high-priority issue: Error: boom (GET /connect/oauth/callback)",
      },
    });
    expect(plan([{ ...logged, request: "GET /x" }], [])).toEqual([]);
    expect(plan([{ ...logged, request: "" }], [])).toEqual([]);
  });

  test("a new high-priority issue alerts admins once; medium ones do not", () => {
    const [high] = plan([occ({ max_users: RULES.highMinUsers })], []);
    expect(high).toMatchObject({
      action: "create",
      alert: { kind: "new_high", key: `issue-new:${FP(1)}` },
    });
    expect(high?.alert?.body).toContain(
      `${RULES.highMinUsers} users and 1 workspace affected`
    );
    const [medium] = plan([occ({ max_users: 0, max_orgs: 0 })], []);
    expect(medium).toMatchObject({ action: "create" });
    expect(medium).not.toHaveProperty("alert");
  });

  test("two callers each hitting their own failure in one hour do not page", () => {
    // Two unrelated people whose shell commands outran their own time limits
    // in the same hour paged on-call, though nothing was down for anyone.
    const [pair] = plan([occ({ max_users: 2, max_orgs: 2 })], []);
    expect(pair).toMatchObject({ action: "create" });
    expect(pair).not.toHaveProperty("alert");
  });

  test("an anonymous burst with no user or workspace never alerts", () => {
    // The real case: a crawler walked 221 distinct public pages in seven
    // seconds and source admission refused the reads. Volume was real; reach
    // was zero, and paging on it woke someone for nothing.
    const burst = occ({
      seen_2h: 221,
      seen_24h: 221,
      seen_14d: 221,
      max_users: 0,
      max_orgs: 0,
    });
    const [change] = plan([burst], []);
    expect(change).toMatchObject({
      action: "create",
      metadata: { priority: "medium" },
    });
    expect(change).not.toHaveProperty("alert");
    // It still shows on the board, and an escalation without reach is a
    // status change, not a page.
    const spike = occ({
      seen_2h: 40,
      seen_24h: 45,
      seen_14d: 60,
      max_users: 0,
      max_orgs: 0,
    });
    const [escalated] = plan([spike], [issue()]);
    expect(escalated).toMatchObject({ metadata: { status: "escalating" } });
    expect(escalated).not.toHaveProperty("alert");
  });

  test("a gateway 5xx burst pages on volume, since no user or workspace reaches the server", () => {
    // The real case: the gateway answered 390 worker polls with a 503 in one
    // hour while the app had no ready pod, and the server recorded nothing.
    const edge = {
      source: "edge" as const,
      title: "Traefik 503 at websecure-ci-env-ci-app-ci-example",
      culprit: "edge traefik websecure-ci-env-ci-app-ci-example",
      message: "POST /api/workers/poll",
      max_users: 0,
      max_orgs: 0,
      sample_trace_id: "",
      last_release: "",
      releases_2h: [],
    };
    const n = RULES.edgeBurstMin2h;
    const [burst] = plan(
      [occ({ ...edge, seen_2h: n, seen_24h: n, seen_14d: n })],
      []
    );
    expect(burst).toMatchObject({
      action: "create",
      metadata: { priority: "high", culprit: edge.culprit },
      alert: {
        kind: "new_high",
        key: `issue-new:${FP(1)}`,
        title: expect.stringContaining(`(${edge.message})`),
        body: expect.stringContaining(String(n)),
      },
    });
    expect(burst).not.toMatchObject({
      alert: { body: expect.stringContaining("0 users") },
    });
    // A steady trickle, an origin refusing the odd request, is on the board
    // but never pages.
    const [trickle] = plan(
      [occ({ ...edge, seen_2h: 4, seen_24h: 30, seen_14d: 30 })],
      []
    );
    expect(trickle).toMatchObject({
      action: "create",
      metadata: { priority: "medium" },
    });
    expect(trickle).not.toHaveProperty("alert");
  });

  test("critical reach creates even during a full hour and promotes an open issue", () => {
    const broad = occ({ max_orgs: 10, max_users: 0 });
    expect(plan([broad], [], 5)[0]).toMatchObject({
      action: "create",
      metadata: { priority: "critical" },
    });
    expect(plan([broad], [issue()])[0]).toMatchObject({
      action: "update",
      metadata: { priority: "critical" },
    });
    expect(plan([{ ...broad, max_orgs: 9 }], [])[0]).toMatchObject({
      metadata: { priority: "high" },
    });
    const blocked = occ({
      request: "POST /api/auth/sign-in",
      max_orgs: 0,
      max_users: 2,
    });
    expect(plan([blocked], [])[0]).toMatchObject({
      metadata: { priority: "critical" },
    });
    expect(plan([{ ...blocked, max_users: 1 }], [])[0]).toMatchObject({
      metadata: { priority: "high" },
    });
    expect(
      plan([{ ...blocked, kind: "user", seen_24h: 25 }], [])[0]
    ).toMatchObject({ metadata: { priority: "low" } });
  });

  test("still-qualified deferrals keep FIFO order ahead of a new burst", () => {
    const a = occ({ fingerprint: FP(1), last_seen: ago(3), seen_2h: 0 });
    const b = occ({ ...a, fingerprint: FP(2), seen_24h: 20 });
    const newcomer = occ({ fingerprint: FP(3), seen_24h: 200 });
    const changes = planIssueChanges([newcomer, b, a], [], NOW, 4, [
      a.fingerprint,
      b.fingerprint,
    ]);
    expect(changes.map((c) => [c.fingerprint, c.action])).toEqual([
      [a.fingerprint, "create"],
      [b.fingerprint, "defer"],
      [newcomer.fingerprint, "defer"],
    ]);
    expect(
      planIssueChanges([{ ...a, seen_24h: 1 }], [], NOW, 0, [a.fingerprint])
    ).toEqual([]);
  });

  test("expired reach releases the critical priority on a quiet issue", () => {
    const quiet = issue({ priority: "critical", last_seen: ago(25) });
    expect(plan([], [quiet])[0]).toMatchObject({
      metadata: { priority: "medium", affected_orgs: 0 },
    });
    expect(
      plan([], [{ ...quiet, request: "GET /connect/consent" }])[0]
    ).toMatchObject({ metadata: { priority: "high" } });
  });

  test("the hourly quota defers the quietest new fingerprints", () => {
    const many = Array.from({ length: 7 }, (_, n) =>
      occ({ fingerprint: FP(n + 1), seen_24h: 10 + n })
    );
    const changes = plan(many, [], 3);
    const created = changes
      .filter((c) => c.action === "create")
      .map((c) => c.fingerprint);
    expect(created).toEqual([FP(7), FP(6)]);
    expect(changes.filter((c) => c.action === "defer")).toHaveLength(5);
  });
});

describe("issue lifecycle", () => {
  test("an ongoing issue only gets its counters refreshed", () => {
    const [change] = plan([occ()], [issue()]);
    expect(change).toMatchObject({ action: "update", id: 7 });
    expect(
      change && "metadata" in change && change.metadata.status
    ).toBeUndefined();
  });

  test("a new issue becomes ongoing after a week", () => {
    expect(
      plan([occ()], [issue({ status: "new", first_seen: ago(24 * 6) })])[0]
    ).not.toHaveProperty("metadata.status");
    expect(
      plan([occ()], [issue({ status: "new", first_seen: ago(24 * 8) })])[0]
    ).toMatchObject({
      metadata: { status: "ongoing" },
    });
  });

  test("a resolved issue seen again regresses once per resolution", () => {
    const [change] = plan(
      [occ()],
      [issue({ status: "resolved", resolved_at: ago(2) })]
    );
    expect(change).toMatchObject({
      metadata: { status: "regressed", regressed_at: NOW.toISOString() },
      alert: { kind: "regressed", key: `issue:${FP(1)}:regressed:${ago(2)}` },
    });
  });

  test("a fix release regresses only when that release still emits it", () => {
    const resolved = issue({
      status: "resolved",
      resolved_at: ago(2),
      resolved_in_release: "rel-c",
    });
    expect(
      plan([occ({ releases_2h: ["rel-b"] })], [resolved])[0]
    ).not.toHaveProperty("alert");
    expect(
      plan([occ({ releases_2h: ["rel-b", "rel-c"] })], [resolved])[0]
    ).toMatchObject({
      metadata: { status: "regressed" },
    });
    // A gateway's own answer carries no release, so it cannot wait for one:
    // any occurrence after the resolution regresses, and a high one pages.
    const unreleased = { releases_2h: [""], last_release: "" };
    expect(plan([occ(unreleased)], [resolved])[0]).toMatchObject({
      metadata: { status: "regressed" },
      alert: { kind: "regressed" },
    });
    expect(
      plan([occ({ ...unreleased, last_seen: ago(3) })], [resolved])[0]
    ).not.toHaveProperty("metadata.status");
  });

  test("an occurrence from before the resolution is not a regression", () => {
    const [change] = plan(
      [occ({ last_seen: ago(3) })],
      [issue({ status: "resolved", resolved_at: ago(2) })]
    );
    expect(change).not.toHaveProperty("alert");
    expect(change).not.toHaveProperty("metadata.status");
  });

  test("ignored issues stay ignored until ignore_until passes", () => {
    expect(
      plan([occ()], [issue({ status: "ignored", ignore_until: ago(-1) })])[0]
    ).not.toHaveProperty("metadata.status");
    expect(
      plan([occ()], [issue({ status: "ignored", ignore_until: ago(1) })])[0]
    ).toMatchObject({
      metadata: { status: "ongoing" },
    });
  });

  test("a rate far above the baseline escalates and alerts once a day", () => {
    const spike = occ({ seen_2h: 40, seen_24h: 45, seen_14d: 60 });
    const [change] = plan([spike], [issue()]);
    expect(change).toMatchObject({
      metadata: { status: "escalating", escalated_at: NOW.toISOString() },
      alert: { kind: "escalating", key: `issue:${FP(1)}:escalating:first` },
    });
    // A steady high rate is the baseline, not an escalation.
    const steady = occ({ seen_2h: 40, seen_24h: 480, seen_14d: 480 * 14 });
    expect(plan([steady], [issue()])[0]).not.toHaveProperty("alert");
    // Already escalating: no second alert.
    expect(
      plan([spike], [issue({ status: "escalating" })])[0]
    ).not.toHaveProperty("alert");
    // Escalating again within a day of the last alert: status only, and the
    // last alert's time is kept, so repeated flaps cannot postpone the next.
    const flapped = plan([spike], [issue({ escalated_at: ago(5) })])[0];
    expect(flapped).toMatchObject({ metadata: { status: "escalating" } });
    expect(flapped).not.toHaveProperty("alert");
    expect(flapped).not.toHaveProperty("metadata.escalated_at");
    // A later episode is keyed by the escalation it follows, so a retry of
    // the same run, even past midnight, repeats the key instead of a new one.
    const later = issue({ escalated_at: ago(30) });
    expect(plan([spike], [later])[0]).toMatchObject({
      alert: { key: `issue:${FP(1)}:escalating:${ago(30)}` },
    });
    const pastMidnight = new Date(NOW.getTime() + 13 * 3_600_000);
    expect(
      planIssueChanges([spike], [later], pastMidnight, 0)[0]
    ).toMatchObject({
      alert: { key: `issue:${FP(1)}:escalating:${ago(30)}` },
    });
  });

  test("a fingerprint with no history before today is new, never escalating", () => {
    // A steady error seen only since this morning (or regrouped by a release).
    const unseenBefore = occ({ seen_2h: 24, seen_24h: 40, seen_14d: 40 });
    expect(plan([unseenBefore], [])[0]).toMatchObject({
      action: "create",
      metadata: { status: "new" },
    });
    expect(plan([unseenBefore], [issue()])[0]).not.toHaveProperty("alert");
  });

  test("an escalating issue calms down when the rate drops or it goes quiet", () => {
    expect(plan([occ()], [issue({ status: "escalating" })])[0]).toMatchObject({
      metadata: { status: "ongoing" },
    });
    expect(
      plan([], [issue({ status: "escalating", last_seen: ago(5) })])
    ).toEqual([
      {
        action: "update",
        id: 7,
        fingerprint: FP(1),
        metadata: { status: "ongoing" },
      },
    ]);
  });

  test("a quiet issue's 24h count drops to zero a day after its last sighting", () => {
    // Counters refresh only for fingerprints seen in the last two hours, so a
    // quiet issue would keep its last seen_24h and outrank live ones forever.
    expect(plan([], [issue({ last_seen: ago(25), seen_24h: 197 })])).toEqual([
      {
        action: "update",
        id: 7,
        fingerprint: FP(1),
        metadata: { seen_24h: 0 },
      },
    ]);
    expect(plan([], [issue({ last_seen: ago(5), seen_24h: 197 })])).toEqual([]);
    expect(plan([], [issue({ last_seen: ago(25), seen_24h: 0 })])).toEqual([]);
    expect(
      plan(
        [],
        [issue({ status: "escalating", last_seen: ago(25), seen_24h: 40 })]
      )
    ).toEqual([
      {
        action: "update",
        id: 7,
        fingerprint: FP(1),
        metadata: { status: "ongoing", seen_24h: 0 },
      },
    ]);
  });

  test("open issues quiet for two weeks auto-resolve; others are left alone", () => {
    const quiet = ago(24 * RULES.resolveAfterQuietDays);
    expect(
      plan([], [issue({ status: "regressed", last_seen: quiet })])
    ).toEqual([
      {
        action: "update",
        id: 7,
        fingerprint: FP(1),
        metadata: {
          status: "resolved",
          resolved_at: NOW.toISOString(),
          resolution: "auto",
        },
      },
    ]);
    expect(plan([], [issue({ last_seen: ago(24 * 13) })])).toEqual([]);
    expect(plan([], [issue({ status: "ignored", last_seen: quiet })])).toEqual(
      []
    );
    expect(
      plan(
        [],
        [issue({ status: "resolved", last_seen: quiet, resolved_at: quiet })]
      )
    ).toEqual([]);
  });

  test("a board resolution without its time is stamped, then can regress", () => {
    const stamped = {
      resolved_at: NOW.toISOString(),
      status_changed_at: NOW.toISOString(),
    };
    // Resolved on the board: only status changed.
    const [seen] = plan([occ()], [issue({ status: "resolved" })]);
    expect(seen).toMatchObject({ metadata: stamped });
    expect(seen).not.toHaveProperty("alert");
    expect(seen).not.toHaveProperty("metadata.status");
    expect(plan([], [issue({ status: "resolved" })])).toEqual([
      { action: "update", id: 7, fingerprint: FP(1), metadata: stamped },
    ]);
    // Re-resolved after a regression: the old resolved_at is stale.
    const reResolved = issue({
      status: "resolved",
      resolved_at: ago(48),
      regressed_at: ago(24),
    });
    expect(plan([], [reResolved])[0]).toMatchObject({ metadata: stamped });
    // Once stamped, a later occurrence regresses.
    expect(
      plan([occ()], [{ ...reResolved, resolved_at: ago(0.5) }])[0]
    ).toMatchObject({
      metadata: { status: "regressed" },
      alert: { kind: "regressed" },
    });
  });

  test("a deleted issue suppresses its fingerprint", () => {
    const deleted = issue({ deleted: true });
    expect(plan([occ()], [deleted])).toEqual([]);
    expect(
      plan([], [{ ...deleted, status: "regressed", last_seen: ago(24 * 30) }])
    ).toEqual([]);
    // A live record for the same fingerprint wins over a tombstone.
    expect(plan([occ()], [deleted, issue({ id: 8 })])[0]).toMatchObject({
      action: "update",
      id: 8,
    });
  });
});

describe("runIssueTracker", () => {
  test("looks up the request behind a logged error from its sample trace", async () => {
    const trace = "a".repeat(32);
    const sql: string[] = [];
    const client = {
      operations: { listRuns: async () => ({ runs: [] }) },
      query: async (text: string) => {
        sql.push(text);
        if (text.includes("issue_occurrences_hourly"))
          return [
            {
              fingerprint: FP(1),
              kind: "system",
              issue_title: "LoggedError: OAuth token exchange failed",
              issue_culprit: "log lobu-server",
              seen_2h: 1,
              seen_24h: 1,
              seen_14d: 1,
              max_orgs: 0,
              max_users: 0,
              releases_2h: [],
              last_release: "rel",
              sample_trace_id: trace,
              first_seen_at: ago(1),
              last_seen_at: ago(0.5),
            },
            {
              fingerprint: FP(2),
              kind: "system",
              issue_title: "LoggedError: unrelated",
              issue_culprit: "log lobu-server",
              seen_2h: 1,
              seen_24h: 1,
              seen_14d: 1,
              max_orgs: 0,
              max_users: 0,
              releases_2h: [],
              last_release: "rel",
              sample_trace_id: "not-a-trace-id'",
              first_seen_at: ago(1),
              last_seen_at: ago(0.5),
            },
            {
              fingerprint: FP(3),
              kind: "dependency",
              issue_source: "browser",
              issue_title: "TypeError: Load failed",
              issue_culprit: "browser GET /api/:s/x",
              seen_2h: 2,
              seen_24h: 25,
              seen_14d: 25,
              max_orgs: 0,
              max_users: 0,
              releases_2h: [],
              last_release: "rel",
              sample_trace_id: "",
              first_seen_at: ago(20),
              last_seen_at: ago(0.5),
            },
            {
              fingerprint: FP(4),
              kind: "system",
              issue_source: "edge",
              issue_title: "Cloudflare 521 at app.ci.example",
              issue_culprit: "edge cloudflare app.ci.example",
              message: "GET /ci/:id",
              seen_2h: RULES.edgeBurstMin2h,
              seen_24h: RULES.edgeBurstMin2h,
              seen_14d: RULES.edgeBurstMin2h,
              max_orgs: 0,
              max_users: 0,
              releases_2h: [],
              last_release: "",
              sample_trace_id: "",
              first_seen_at: ago(1),
              last_seen_at: ago(0.5),
            },
          ];
        if (text.includes("otel_traces"))
          return [{ trace_id: trace, request: "GET /connect/oauth/callback" }];
        if (text.includes("count(*)")) return [{ n: 0 }];
        return [];
      },
    };
    const result = (await runIssueTracker(
      { window: { automation_id: 1, run_id: 1 } } as never,
      client as never,
      true
    )) as {
      created: number;
      changes: Array<{
        fingerprint: string;
        metadata?: Record<string, unknown>;
      }>;
    };
    // The browser request failure has volume but no spike, so only FP(1) and
    // the gateway burst are new; the burst is high with nobody attached.
    expect(result.created).toBe(2);
    expect(result.changes[0]).toMatchObject({
      fingerprint: FP(1),
      metadata: { priority: "high" },
    });
    expect(result.changes).toContainEqual(
      expect.objectContaining({
        fingerprint: FP(4),
        metadata: expect.objectContaining({ priority: "high" }),
      })
    );
    // Only well-formed trace ids reach the lookup.
    const lookup = sql.find((text) => text.includes("otel_traces"));
    expect(lookup).toContain(`'${trace}'`);
    expect(lookup).not.toContain("not-a-trace-id");
  });

  test("a failed health sweep never blocks occurrence ingestion", async () => {
    const client = {
      operations: { listRuns: async () => ({ runs: [] }) },
      query: async (text: string) => {
        if (text.includes("issue_occurrences_hourly"))
          return [
            {
              fingerprint: FP(1),
              kind: "system",
              issue_title: "Error: boom",
              issue_culprit: "GET /x",
              seen_2h: 1,
              seen_24h: RULES.systemMinSeen24h,
              seen_14d: RULES.systemMinSeen24h,
              max_orgs: 1,
              max_users: 1,
              releases_2h: ["rel-b"],
              last_release: "rel-b",
              sample_trace_id: "",
              first_seen_at: ago(3),
              last_seen_at: ago(0.1),
            },
          ];
        if (text.includes("health_snapshot"))
          throw new Error("health source unavailable");
        if (text.includes("count(*)")) return [{ n: 0 }];
        return [];
      },
    };
    const result = (await runIssueTracker(
      { window: { automation_id: 1, run_id: 1 } } as never,
      client as never,
      true,
      {
        ownerUserId: "synthetic-owner",
        connection: "synthetic",
        workspaces: ["kept"],
      }
    )) as {
      created: number;
      health_error: string | null;
      changes: Array<{ action: string; fingerprint: string }>;
    };
    expect(result.health_error).toContain("health source unavailable");
    expect(result.created).toBe(1);
    expect(result.changes[0]).toMatchObject({
      action: "create",
      fingerprint: FP(1),
    });
  });

  test("the default entrypoint keeps ingesting when the owner lookup fails", async () => {
    const notices: Array<{ title?: string }> = [];
    const created: Array<{ entity_type?: string }> = [];
    const client = {
      operations: { listRuns: async () => ({ runs: [] }) },
      query: async (text: string) => {
        if (text.includes("SELECT created_by FROM automations"))
          throw new Error(
            "the source is busy (3 reads running, 4 waiting); retry in 5s"
          );
        if (text.includes("issue_occurrences_hourly"))
          return [
            {
              fingerprint: FP(1),
              kind: "system",
              issue_title: "Error: boom",
              issue_culprit: "GET /x",
              seen_2h: 1,
              seen_24h: RULES.systemMinSeen24h,
              seen_14d: RULES.systemMinSeen24h,
              max_orgs: 1,
              max_users: 1,
              releases_2h: ["rel-b"],
              last_release: "rel-b",
              sample_trace_id: "",
              first_seen_at: ago(3),
              last_seen_at: ago(0.1),
            },
          ];
        if (text.includes("count(*)")) return [{ n: 0 }];
        return [];
      },
      notifications: {
        send: async (input: { title?: string }) => {
          notices.push(input);
          return { delivered: true };
        },
      },
      entities: {
        create: async (input: { entity_type?: string }) => {
          created.push(input);
          return { entity: { id: 1 } };
        },
        update: async () => ({}),
      },
    };
    const result = (await trackIssues(
      {
        window: { automation_id: 1, run_id: 1 },
        organization_id: "synthetic-org",
      } as never,
      client as never,
      { health: { connection: "synthetic", workspaces: ["kept"] } }
    )) as { created: number; health_error: string | null };
    expect(result.health_error).toContain("the source is busy");
    expect(result.created).toBe(1);
    expect(created).toHaveLength(1);
    expect(notices).toContainEqual(
      expect.objectContaining({ title: "Issue tracker health sweep failed" })
    );
  });

  test("the default entrypoint sweeps the shipped scope when the runtime passes no params", async () => {
    const client = {
      operations: { listRuns: async () => ({ runs: [] }) },
      query: async (text: string, options?: { connection?: string }) => {
        if (options?.connection === HEALTH_SCOPE.connection) {
          if (text.includes("SELECT created_by FROM automations"))
            return [{ created_by: "synthetic-owner" }];
          if (text.includes("health_snapshot"))
            return HEALTH_SCOPE.workspaces.map((workspace) => ({
              workspace,
              kind: "scope",
              resource_id: workspace,
              fingerprint: FP(0),
              name: workspace,
              state: {},
            }));
        }
        if (text.includes("count(*)")) return [{ n: 0 }];
        return [];
      },
    };
    // The production executor calls the default export with (ctx, client).
    const result = (await trackIssues(
      {
        window: { automation_id: 1, run_id: 1 },
        organization_id: "synthetic-org",
      } as never,
      client as never
    )) as { health_error: string | null; health_workspaces: string[] };
    expect(result.health_error).toBeNull();
    expect(result.health_workspaces).toEqual(HEALTH_SCOPE.workspaces);
  });
});

test("a workspace no longer owned is reported while owned ones stay swept", async () => {
  const laneFingerprint = "66639378994d08c81fbc81875f4e58d7";
  const overdue: HealthResource = {
    workspace: "kept",
    kind: "automation",
    resource_id: "1",
    fingerprint: FP(51),
    name: "Kept work",
    state: { triggers: [{}], next_run_at: ago(2) },
  };
  const client = {
    operations: { listRuns: async () => ({ runs: [] }) },
    query: async (text: string) => {
      if (text.includes("health_snapshot"))
        return [
          { ...overdue, kind: "scope", resource_id: "kept" },
          overdue,
          {
            ...overdue,
            resource_id: "2",
            fingerprint: FP(52),
            state: {
              unassigned: true,
              next_run_at: ago(-1),
              success_at: ago(0.1),
            },
          },
        ];
      if (text.includes("count(*)")) return [{ n: 0 }];
      if (text.includes("FROM entities"))
        return [
          {
            id: 7,
            metadata: {
              fingerprint: laneFingerprint,
              culprit: "workspace-health:external-lane",
              status: "new",
              priority: "critical",
              last_seen: ago(1),
            },
          },
        ];
      return [];
    },
  };
  const scope = {
    ownerUserId: "synthetic-owner",
    connection: "synthetic",
    workspaces: ["kept", "removed"],
  };
  const snapshot = await readHealthSnapshot(client as never, scope);
  expect(snapshot.resources.map((r) => r.workspace)).toEqual([
    "kept",
    "kept",
    "kept",
  ]);
  expect(snapshot.error).toContain("removed");
  expect(snapshot.error).not.toContain("kept");
  const result = (await runIssueTracker(
    { window: { automation_id: 1, run_id: 1 } } as never,
    client as never,
    true,
    scope
  )) as {
    health_error: string | null;
    health_workspaces: string[];
    changes: Array<{ action: string; fingerprint: string }>;
  };
  expect(result.health_error).toContain("removed");
  expect(result.health_workspaces).toEqual(["kept"]);
  expect(result.changes).toContainEqual(
    expect.objectContaining({ action: "create", fingerprint: FP(51) })
  );
  expect(result.changes.some((c) => c.fingerprint === laneFingerprint)).toBe(
    false
  );
});

describe("workspace health conditions", () => {
  const resource = (
    state: HealthResource["state"],
    kind: HealthResource["kind"] = "automation"
  ): HealthResource => ({
    workspace: "synthetic-owned",
    kind,
    resource_id: "42",
    fingerprint: FP(42),
    name: "Synthetic work",
    state,
  });
  test("detects silent, paused and repeated failures without charging transient retries", () => {
    expect(
      healthProblem(resource({ triggers: [{}], next_run_at: ago(2) }), NOW)
    ).toBe("overdue");
    expect(
      healthProblem(
        resource({ triggers: [{}], next_run_at: ago(0.5), failures: 1 }),
        NOW
      )
    ).toBeNull();
    expect(
      healthProblem(resource({ triggers: [{}], paused_at: ago(2) }), NOW)
    ).toBe("schedule_auto_paused");
    expect(
      healthProblem(resource({ triggers: [], tags: ["manual"] }), NOW)
    ).toBeNull();
    expect(healthProblem(resource({ triggers: [] }), NOW)).toBeNull();
    expect(healthProblem(resource({ triggers: [{}], failures: 3 }), NOW)).toBe(
      "repeated_failures"
    );
    expect(
      healthProblem(resource({ status: "active", failures: 1 }, "feed"), NOW)
    ).toBeNull();
    expect(
      healthProblem(resource({ status: "paused", failures: 3 }, "feed"), NOW)
    ).toBe("paused_after_failures");
    expect(
      healthProblem(resource({ status: "paused", failures: 0 }, "feed"), NOW)
    ).toBeNull();
    expect(
      healthProblem(
        resource({ status: "active", next_run_at: ago(2) }, "feed"),
        NOW
      )
    ).toBeNull();
    expect(
      healthProblem(
        resource(
          { status: "active", schedule: "* * * * *", next_run_at: ago(2) },
          "feed"
        ),
        NOW
      )
    ).toBe("overdue");
    expect(
      healthProblem(
        resource({ status: "active", auth_status: "revoked" }, "connection"),
        NOW
      )
    ).toBe("connection_unavailable");
  });
  test("ignores remain suppressed and telemetry quiet never resolves a health issue", () => {
    const i = issue({
      fingerprint: FP(42),
      status: "ignored",
      culprit: "workspace-health:synthetic-owned:automation:42",
    });
    const [change] = planHealthChanges(
      [resource({ triggers: [], failures: 3 })],
      [i],
      NOW
    );
    expect(change).not.toHaveProperty("metadata.status");
    expect(
      plan([], [{ ...i, status: "ongoing", last_seen: ago(24 * 30) }])
    ).toEqual([]);
    expect(
      planHealthChanges(
        [resource({ triggers: [{}], success_at: ago(2) })],
        [{ ...i, status: "ongoing" }],
        NOW
      )
    ).toEqual([]);
    expect(
      planHealthChanges(
        [resource({ triggers: [{}], success_at: ago(0.1) })],
        [{ ...i, status: "ongoing" }],
        NOW
      )[0]
    ).toMatchObject({ metadata: { status: "resolved" } });
    expect(
      planHealthChanges(
        [resource({ triggers: [] })],
        [{ ...i, deleted: true }],
        NOW
      )
    ).toEqual([]);
  });
});

describe("external lane stall", () => {
  // md5('workspace-health:v1:external-lane')
  const LANE = "66639378994d08c81fbc81875f4e58d7";
  const job = (
    n: number,
    state: HealthResource["state"] = {},
    workspace = "synthetic-a"
  ): HealthResource => ({
    workspace,
    kind: "automation",
    resource_id: String(n),
    fingerprint: FP(100 + n),
    name: `External work ${n}`,
    state: {
      triggers: [{}],
      unassigned: true,
      next_run_at: ago(3 + n),
      success_at: ago(4 + n),
      ...state,
    },
  });
  const stalled = [job(1), job(2), job(3, {}, "synthetic-b")];
  const lane = (resources: HealthResource[], issues: IssueRecord[] = []) =>
    planHealthChanges(resources, issues, NOW).filter(
      (c) => c.fingerprint === LANE
    );
  const laneIssue = (overrides: Partial<IssueRecord>) =>
    issue({
      fingerprint: LANE,
      culprit: "workspace-health:external-lane",
      priority: "critical",
      first_seen: ago(5),
      last_seen: ago(1),
      ...overrides,
    });

  test("three recently claimed external Automations overdue at once page once", () => {
    const [created, ...rest] = lane(stalled);
    expect(rest).toEqual([]);
    expect(created).toMatchObject({
      action: "create",
      metadata: {
        fingerprint: LANE,
        culprit: "workspace-health:external-lane",
        kind: "system",
        priority: "critical",
        status: "new",
        affected_orgs: 2,
      },
      alert: { key: `issue-new:${LANE}:${NOW.toISOString()}` },
    });
    if (created?.action !== "create") throw new Error("expected a create");
    expect(JSON.parse(String(created.metadata.message))).toMatchObject({
      overdue: 3,
      since: ago(6),
      workspaces: { "synthetic-a": 2, "synthetic-b": 1 },
    });
    for (const fact of ["synthetic-a", "synthetic-b", ago(6)])
      expect(created.alert?.body).toContain(fact);
    // Each overdue Automation keeps its own issue as well.
    expect(
      planHealthChanges(stalled, [], NOW).filter((c) => c.action === "create")
    ).toHaveLength(4);
  });

  test("two, chronically stale, or assigned and never externally claimed Automations do not page", () => {
    const [a, b] = stalled as [HealthResource, HealthResource];
    expect(lane([a, b])).toEqual([]);
    for (const state of [
      { success_at: ago(24 * 8) },
      { success_at: undefined },
      { unassigned: false },
      { next_run_at: ago(0.5) },
    ])
      expect(lane([a, b, job(3, state)])).toEqual([]);
    // An agent-owned Automation that external clients claim is on the lane.
    const claimed = job(3, { unassigned: false, external_claimed: true });
    expect(lane([a, b, claimed])).toHaveLength(1);
    // And while it is overdue, the lane has not recovered.
    const open = laneIssue({ status: "ongoing" });
    const healthy = job(4, { next_run_at: ago(-1), success_at: ago(0.1) });
    expect(lane([claimed, healthy], [open])).toEqual([]);
  });

  test("active execution leases keep overdue cursors out of the stall count", () => {
    const running = stalled.map((r) => ({
      ...r,
      state: { ...r.state, active_run: true },
    }));
    expect(lane(running)).toEqual([]);
    expect(lane([stalled[0]!, stalled[1]!, running[2]!])).toEqual([]);
    expect(running.map((r) => healthProblem(r, NOW))).toEqual([
      null,
      null,
      null,
    ]);
  });

  test("an open stall refreshes quietly and resolves only on a newer external success", () => {
    const open = laneIssue({ status: "new" });
    const [ongoing] = lane(stalled, [open]);
    expect(ongoing).toMatchObject({
      action: "update",
      metadata: { last_seen: NOW.toISOString() },
    });
    expect(ongoing).not.toHaveProperty("alert");
    expect(ongoing).not.toHaveProperty("metadata.status");
    const caughtUp = (success_at: string) =>
      stalled.map((r) =>
        job(
          Number(r.resource_id),
          { next_run_at: ago(-1), success_at },
          r.workspace
        )
      );
    // Due times moved without a success after last_seen: still open.
    expect(lane(caughtUp(ago(2)), [open])).toEqual([]);
    // A newer success while one is still overdue is not recovery either.
    expect(lane([...caughtUp(ago(0.1)).slice(1), stalled[0]!], [open])).toEqual(
      []
    );
    // An empty snapshot proves nothing.
    expect(lane([], [open])).toEqual([]);
    expect(lane(caughtUp(ago(0.1)), [open])[0]).toMatchObject({
      metadata: { status: "resolved", resolution: "auto" },
    });
    // Occurrence logic never demotes, ages or resolves it.
    expect(plan([], [{ ...open, last_seen: ago(24 * 30) }])).toEqual([]);
  });

  test("expired admission evidence cannot resolve an outstanding stall", () => {
    // Opened two days ago, when these had succeeded within the week.
    const open = laneIssue({ status: "ongoing", first_seen: ago(48) });
    const stale = stalled.map((r) => ({
      ...r,
      state: { ...r.state, success_at: ago(24 * 8) },
    }));
    const healthy = job(4, {
      next_run_at: ago(-1),
      success_at: ago(0.1),
    });
    for (const count of [1, 2, 3])
      expect(lane([...stale.slice(0, count), healthy], [open])).toEqual([]);
    // The admission threshold still applies to a new episode.
    expect(lane([...stale, healthy])).toEqual([]);
  });

  test("work already stale before the episode cannot pin it open", () => {
    const open = laneIssue({ status: "ongoing", first_seen: ago(48) });
    // Last succeeded more than a week before the episode began.
    const chronic = job(5, { success_at: ago(24 * 20) });
    const healthy = job(4, { next_run_at: ago(-1), success_at: ago(0.1) });
    expect(lane([chronic, healthy], [open])[0]).toMatchObject({
      metadata: { status: "resolved", resolution: "auto" },
    });
  });

  test("a resolved stall that returns regresses and pages again", () => {
    const resolved = laneIssue({
      status: "resolved",
      priority: "high",
      resolved_at: ago(2),
      last_seen: ago(3),
    });
    expect(lane(stalled, [resolved])[0]).toMatchObject({
      action: "update",
      metadata: {
        status: "regressed",
        regressed_at: NOW.toISOString(),
        priority: "critical",
      },
      alert: {
        kind: "regressed",
        key: `issue:${LANE}:regressed:${NOW.toISOString()}`,
      },
    });
    expect(lane(stalled, [{ ...resolved, deleted: true }])).toEqual([]);
  });
});

test("installed bundles are portable across build-machine paths", async () => {
  const directory = await mkdtemp(join(tmpdir(), "foreign-build-machine-"));
  try {
    const entrypoint = join(directory, "foreign-entry.ts");
    const source = fileURLToPath(
      new URL("../issue-tracker.reaction.ts", import.meta.url)
    );
    await writeFile(entrypoint, `export * from ${JSON.stringify(source)};`);
    const bundle = await buildIssueRepair(
      {
        ownerUserId: "synthetic-owner",
        workspaces: ["synthetic-owned"],
        connection: "synthetic-health",
      },
      entrypoint
    );
    const bytes = JSON.stringify(bundle);
    for (const path of [directory, source]) {
      expect(bytes).not.toContain(path);
      expect(bytes).not.toContain(pathToFileURL(path).href);
      expect(bytes).not.toContain(encodeURIComponent(path));
    }
    expect(bytes).not.toMatch(/foreign-build-machine|\/Users\/|\/home\//);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
