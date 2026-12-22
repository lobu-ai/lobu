import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import type { ActionContext } from "@lobu/connector-sdk";
import DataForSeoConnector, {
  type RankTrackingCheckpoint,
  rankEventId,
} from "../dataforseo.connector.ts";
import { runSync } from "./sync-harness";

const credentials = {
  DATAFORSEO_LOGIN: "synthetic-login",
  DATAFORSEO_PASSWORD: "synthetic-password",
};

/**
 * Fake DataForSEO Standard API: every posted keyword becomes a task, and a
 * task is reported ready only once the test marks its keyword ready. A
 * keyword in `rejected` is refused by task_post, and one in `failing` comes
 * back from task_get as a task error. `organic` adds results to every SERP.
 */
function fakeStandardApi() {
  const posts: string[][] = [];
  const ready = new Set<string>();
  const outage = { tasksReady: false };
  const failing = new Set<string>();
  const rejected = new Set<string>();
  const organic: Array<Record<string, unknown>> = [];
  const fetchImpl = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const url = String(input);
    if (url.endsWith("/serp/google/organic/task_post")) {
      const tasks = JSON.parse(String(init?.body)) as Array<{
        keyword: string;
      }>;
      posts.push(tasks.map((task) => task.keyword));
      return Response.json({
        status_code: 20000,
        tasks: tasks.map((task) =>
          rejected.has(task.keyword)
            ? { status_code: 40200, status_message: "Payment Required." }
            : { id: `task-${task.keyword}`, status_code: 20100 }
        ),
      });
    }
    if (url.endsWith("/serp/google/organic/tasks_ready")) {
      if (outage.tasksReady) return new Response("upstream", { status: 503 });
      return Response.json({
        status_code: 20000,
        tasks: [
          { result: [...ready].map((keyword) => ({ id: `task-${keyword}` })) },
        ],
      });
    }
    const got = url.match(/\/task_get\/advanced\/task-(.+)$/);
    if (got && failing.has(got[1])) {
      return Response.json({
        status_code: 20000,
        tasks: [{ status_code: 40102, status_message: "No Search Results." }],
      });
    }
    if (got) {
      return Response.json({
        status_code: 20000,
        tasks: [
          {
            status_code: 20000,
            cost: 0.0006,
            result: [
              {
                items: [
                  { type: "paid", url: "https://ads.example.test" },
                  {
                    type: "organic",
                    rank_group: 2,
                    rank_absolute: 3,
                    domain: "www.example.test",
                    url: `https://www.example.test/${got[1]}`,
                  },
                  {
                    type: "organic",
                    rank_group: 1,
                    rank_absolute: 1,
                    domain: "other.test",
                    url: "https://other.test/",
                  },
                  ...organic,
                ],
              },
            ],
          },
        ],
      });
    }
    throw new Error(`unexpected request ${url}`);
  };
  return { posts, ready, outage, failing, rejected, organic, fetchImpl };
}

function rankConnector(fetchImpl: DataForSeoConnector["fetchImpl"]) {
  const connector = new DataForSeoConnector();
  connector.fetchImpl = fetchImpl;
  connector.pollIntervalMs = 0;
  connector.maxPolls = 1;
  return connector;
}

describe("DataForSEO rank_tracking feed", () => {
  it("never re-posts a keyword a previous run already recorded today", async () => {
    const api = fakeStandardApi();
    const connector = rankConnector(api.fetchImpl);
    const config = {
      ...credentials,
      keywords: ["alpha", "beta"],
      target_domain: "example.test",
    };

    api.ready.add("alpha");
    const first = await runSync(connector, {
      feedKey: "rank_tracking",
      config,
      checkpoint: null,
    });
    expect(first.status).toBe("more");
    expect(first.events.map((event) => event.metadata?.keyword)).toEqual([
      "alpha",
    ]);

    api.ready.add("beta");
    const second = await runSync(connector, {
      feedKey: "rank_tracking",
      config,
      checkpoint: first.checkpoint,
    });
    expect(second.status).toBe("complete");
    expect(second.events.map((event) => event.metadata?.keyword)).toEqual([
      "beta",
    ]);
    // Every task_post is billed: each keyword is posted exactly once per day.
    expect(api.posts).toEqual([["alpha", "beta"]]);
    expect(
      (second.checkpoint as RankTrackingCheckpoint).completed?.keywords.sort()
    ).toEqual(["alpha", "beta"]);
  });

  it("keeps paid task ids when the poll after task_post fails", async () => {
    const api = fakeStandardApi();
    const connector = rankConnector(api.fetchImpl);
    const config = { ...credentials, keywords: ["alpha"] };

    api.outage.tasksReady = true;
    const committed: { checkpoint: RankTrackingCheckpoint | null } = {
      checkpoint: null,
    };
    await expect(
      runSync(connector, {
        feedKey: "rank_tracking",
        config,
        checkpoint: null,
        commit: async (_events, next) => {
          committed.checkpoint = next as RankTrackingCheckpoint;
        },
      })
    ).rejects.toThrow("HTTP 503");
    expect(committed.checkpoint?.pending).toMatchObject([
      { keyword: "alpha", task_id: "task-alpha" },
    ]);

    api.outage.tasksReady = false;
    api.ready.add("alpha");
    const retry = await runSync(connector, {
      feedKey: "rank_tracking",
      config,
      checkpoint: committed.checkpoint,
    });
    expect(retry.status).toBe("complete");
    expect(retry.events.map((event) => event.metadata?.keyword)).toEqual([
      "alpha",
    ]);
    expect(api.posts).toEqual([["alpha"]]);
  });

  describe("posts each keyword at most once per UTC day", () => {
    afterEach(() => setSystemTime());

    it.each([
      undefined,
      "invalid",
    ])("collects legacy paid tasks with timestamp %s without reposting", async (posted_at) => {
      setSystemTime(new Date("2026-11-01T12:00:00Z"));
      const api = fakeStandardApi();
      api.ready.add("alpha");
      const run = await runSync(rankConnector(api.fetchImpl), {
        feedKey: "rank_tracking",
        config: { ...credentials, keywords: ["alpha"] },
        checkpoint: {
          pending: [{ keyword: "alpha", task_id: "task-alpha", posted_at }],
          last_sync_at: "2026-11-01T11:30:00Z",
        },
      });
      expect(run.status).toBe("complete");
      expect(run.events.map((event) => event.metadata?.keyword)).toEqual([
        "alpha",
      ]);
      expect(api.posts).toEqual([]);
    });

    it("persists a legacy task's age before a failed poll and expires it without rebilling", async () => {
      setSystemTime(new Date("2026-11-01T12:00:00Z"));
      const api = fakeStandardApi();
      api.outage.tasksReady = true;
      const connector = rankConnector(api.fetchImpl);
      const config = { ...credentials, keywords: ["alpha"] };
      const committed: { checkpoint: RankTrackingCheckpoint | null } = {
        checkpoint: null,
      };
      await expect(
        runSync(connector, {
          feedKey: "rank_tracking",
          config,
          checkpoint: {
            pending: [{ keyword: "alpha", task_id: "task-alpha" }],
            last_sync_at: "invalid",
          },
          commit: async (_events, next) => {
            committed.checkpoint = next as RankTrackingCheckpoint;
          },
        })
      ).rejects.toThrow("HTTP 503");
      expect(committed.checkpoint?.pending).toEqual([
        {
          keyword: "alpha",
          task_id: "task-alpha",
          posted_at: "2026-11-01T12:00:00.000Z",
        },
      ]);
      setSystemTime(new Date("2026-11-01T15:00:00Z"));
      const retry = await runSync(connector, {
        feedKey: "rank_tracking",
        config,
        checkpoint: committed.checkpoint,
      });
      expect(retry.status).toBe("complete");
      expect(retry.metadata?.items_skipped).toBe(1);
      expect((retry.checkpoint as RankTrackingCheckpoint).pending).toEqual([]);
      expect(api.posts).toEqual([]);
    });

    it("drops a task that never becomes ready instead of looping", async () => {
      setSystemTime(new Date("2026-11-01T12:00:00Z"));
      const api = fakeStandardApi();
      const run = await runSync(rankConnector(api.fetchImpl), {
        feedKey: "rank_tracking",
        config: { ...credentials, keywords: ["alpha"] },
        checkpoint: {
          pending: [
            {
              keyword: "alpha",
              task_id: "task-alpha",
              posted_at: "2026-11-01T09:00:00Z",
            },
          ],
        } satisfies RankTrackingCheckpoint,
      });
      expect(run.status).toBe("complete");
      expect(run.metadata?.items_skipped).toBe(1);
      expect((run.checkpoint as RankTrackingCheckpoint).pending).toEqual([]);
      // Already billed today: the lost task is not re-posted.
      expect(api.posts).toEqual([]);
    });

    it("does not re-post a keyword whose task failed", async () => {
      setSystemTime(new Date("2026-11-01T12:00:00Z"));
      const api = fakeStandardApi();
      api.failing.add("alpha");
      api.ready.add("alpha");
      const connector = rankConnector(api.fetchImpl);
      const config = { ...credentials, keywords: ["alpha"] };
      const first = await runSync(connector, {
        feedKey: "rank_tracking",
        config,
        checkpoint: null,
      });
      const second = await runSync(connector, {
        feedKey: "rank_tracking",
        config,
        checkpoint: first.checkpoint,
      });
      expect(first.metadata?.items_skipped).toBe(1);
      expect(second.events).toEqual([]);
      expect(api.posts).toEqual([["alpha"]]);
    });

    it("checks a keyword again today when yesterday's task lands after midnight", async () => {
      setSystemTime(new Date("2026-11-02T00:05:00Z"));
      const api = fakeStandardApi();
      api.ready.add("alpha");
      const run = await runSync(rankConnector(api.fetchImpl), {
        feedKey: "rank_tracking",
        config: { ...credentials, keywords: ["alpha"] },
        checkpoint: {
          pending: [
            {
              keyword: "alpha",
              task_id: "task-alpha",
              posted_at: "2026-11-01T23:58:00Z",
            },
          ],
          completed: { day: "2026-11-01", keywords: [] },
        } satisfies RankTrackingCheckpoint,
      });
      // Yesterday's result is recorded and today's check is still posted.
      expect(run.events[0]?.metadata?.keyword).toBe("alpha");
      expect(api.posts).toEqual([["alpha"]]);
    });
  });

  it("records the target's organic rank under a stable per-day origin_id", async () => {
    const api = fakeStandardApi();
    api.ready.add("Alpha Beta");
    const run = await runSync(rankConnector(api.fetchImpl), {
      feedKey: "rank_tracking",
      config: {
        ...credentials,
        keywords: ["Alpha Beta"],
        target_domain: "example.test",
      },
      checkpoint: null,
    });
    const today = new Date().toISOString().slice(0, 10);
    expect(run.events).toHaveLength(1);
    expect(run.events[0]).toMatchObject({
      origin_id: rankEventId("Alpha Beta", today),
      origin_type: "rank_check",
      payload_text: expect.stringContaining(
        "rank 3 at https://www.example.test/Alpha Beta."
      ),
      metadata: { rank_absolute: 3, organic_total: 2 },
    });
  });

  it("ranks the target behind a Google redirect link by its breadcrumb site", async () => {
    const api = fakeStandardApi();
    api.ready.add("alpha");
    api.organic.push(
      {
        type: "organic",
        rank_group: 3,
        rank_absolute: 4,
        domain: "google.com",
        url: "https://google.com/goto?url=synthetic-a",
        breadcrumb: "https://notlobu.test › lobu.test",
      },
      {
        type: "organic",
        rank_group: 4,
        rank_absolute: 5,
        domain: "google.com",
        url: "https://google.com/goto?url=synthetic-b",
        breadcrumb: "https://docs.lobu.test › guide",
      },
      {
        type: "organic",
        rank_group: 5,
        rank_absolute: 6,
        domain: "google.com",
        url: "https://google.com/goto?url=synthetic-c",
      }
    );
    const track = (target_domain: string) =>
      runSync(rankConnector(api.fetchImpl), {
        feedKey: "rank_tracking",
        config: { ...credentials, keywords: ["alpha"], target_domain },
        checkpoint: null,
      });

    const found = await track("lobu.test");
    expect(found.events[0]).toMatchObject({
      title: "alpha — #5 (docs.lobu.test)",
      payload_text: expect.stringContaining(
        "rank 5 at https://docs.lobu.test › guide."
      ),
      metadata: {
        rank_absolute: 5,
        breadcrumb: "https://docs.lobu.test › guide",
        unidentified_total: 1,
      },
    });
    // The redirect host is never a result's site.
    const google = await track("google.com");
    expect(google.events[0]?.metadata?.rank_absolute).toBeUndefined();
  });

  it("fails with the provider's reason when searches are refused, keeping paid results", async () => {
    const api = fakeStandardApi();
    api.rejected.add("beta");
    api.ready.add("alpha");
    const commits: Array<{
      keywords: unknown[];
      checkpoint: RankTrackingCheckpoint;
    }> = [];
    await expect(
      runSync(rankConnector(api.fetchImpl), {
        feedKey: "rank_tracking",
        config: { ...credentials, keywords: ["alpha", "beta"] },
        checkpoint: null,
        commit: async (events, checkpoint) => {
          commits.push({
            keywords: events.map((event) => event.metadata?.keyword),
            checkpoint: checkpoint as RankTrackingCheckpoint,
          });
        },
      })
    ).rejects.toThrow(/refused 1 of 2 .*beta.*40200.*Payment Required/);
    expect(commits.flatMap((commit) => commit.keywords)).toEqual(["alpha"]);
    // The refused keyword stays open, so the next run posts it again.
    expect(commits.at(-1)?.checkpoint.completed?.keywords).toEqual(["alpha"]);
  });
});

describe("DataForSEO actions", () => {
  it("separates rejected credentials (401) from an intermediary refusal (403)", async () => {
    const connector = new DataForSeoConnector();
    const run = async (status: number) => {
      connector.fetchImpl = async () =>
        new Response("blocked by synthetic proxy", { status });
      return connector.execute({
        actionKey: "account_balance",
        input: {},
        config: credentials,
      } as unknown as ActionContext);
    };
    const unauthorized = await run(401);
    const refused = await run(403);
    expect(unauthorized.success).toBe(false);
    expect(unauthorized.error).toContain("DATAFORSEO_PASSWORD");
    expect(unauthorized.error_code).toBe("AUTH_INVALID");
    expect(refused.success).toBe(false);
    expect(refused.error).not.toContain("DATAFORSEO_PASSWORD");
    expect(refused.error).toContain("blocked by synthetic proxy");

    // A sync stops on the same rejection with a typed code, which connector
    // health reads to ask for new credentials instead of paging an outage.
    await expect(
      runSync(
        rankConnector(async () => new Response("", { status: 401 })),
        {
          feedKey: "rank_tracking",
          config: { ...credentials, keywords: ["alpha"] },
          checkpoint: null,
        }
      )
    ).rejects.toMatchObject({ code: "AUTH_INVALID" });
  });
});

describe("AI answer observations", () => {
  const cited = { url: "https://cited.example.test/article" };
  const cases = [
    [
      "chatgpt",
      {
        markdown: "Answer",
        sources: [cited],
        search_results: [{ url: "https://uncited.example.test" }],
      },
    ],
    ["gemini", { markdown: "Answer", sources: [cited] }],
    [
      "google_ai_mode",
      {
        items: [
          { type: "organic", markdown: "Ignore" },
          {
            type: "ai_overview",
            markdown: "Answer",
            items: [{ type: "ai_overview_element", references: [cited] }],
          },
        ],
      },
    ],
    ...["claude", "perplexity"].map((engine) => [
      engine,
      {
        items: [
          { type: "reasoning", sections: [{ type: "text", text: "Ignore" }] },
          {
            type: "message",
            sections: [
              { type: "text", text: "Answer", annotations: [cited, cited] },
            ],
          },
        ],
      },
    ]),
  ] as const;
  for (const [engine, result] of cases) {
    it(`returns sourced answer text and cost from ${engine}`, async () => {
      const connector = new DataForSeoConnector();
      connector.fetchImpl = async () =>
        Response.json({
          status_code: 20000,
          tasks: [{ status_code: 20000, result: [result], cost: 0.004 }],
        });
      const record = await connector.execute({
        actionKey: "ai_answer",
        config: credentials,
        input: { engine, question: "Which tools work?" },
      } as unknown as ActionContext);
      expect(record).toMatchObject({
        success: true,
        output: {
          status: "answered",
          answer: "Answer",
          citations: [cited.url],
          cost: 0.004,
        },
      });
    });
  }
  it("retains billed cost and task evidence for unavailable answers", async () => {
    const connector = new DataForSeoConnector();
    connector.fetchImpl = async () =>
      Response.json({
        status_code: 20000,
        tasks: [
          { id: "synthetic-id", status_code: 40102, result: null, cost: 0.002 },
        ],
      });
    const record = await connector.execute({
      actionKey: "ai_answer",
      config: credentials,
      input: { engine: "google_ai_mode", question: "Which tools work?" },
    } as unknown as ActionContext);
    expect(record.output).toMatchObject({
      status: "unavailable",
      answer: null,
      provider_status: 40102,
      provider_task_id: "synthetic-id",
      cost: 0.002,
    });
  });
});
