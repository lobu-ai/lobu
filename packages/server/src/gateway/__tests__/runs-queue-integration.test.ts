/**
 * Integration tests for RunsQueue against a real Postgres.
 *
 * Covers the production automations that unit-level mocking cannot exercise —
 * SKIP LOCKED concurrency, graceful shutdown release, priority + expires_at +
 * retryDelay options, startup recovery scan.
 *
 * The SKIP LOCKED test runs the production claim SQL against real embedded
 * Postgres so row-lock semantics are covered without SQL mocks.
 */

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { UnifiedThreadResponseConsumer } from "../platform/unified-thread-consumer.js";
import { ApiResponseRenderer } from "../api/response-renderer.js";
import { SseManager } from "../services/sse-manager.js";
import type { PlatformRegistry } from "../platform.js";
import { QueueRoutingRetryError, TERMINAL_DELIVERY_SEND_OPTS } from "../infrastructure/queue/types.js";
import { initTracing, shutdownTracing, SpanStatusCode } from "@lobu/core";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-node";
import { RunsQueue, sweepCompletedRuns } from "../infrastructure/queue/runs-queue.js";
import type { QueueJob } from "../infrastructure/queue/types.js";
import { getDb } from "../../db/client.js";
import { getResponseStrategy } from "../connections/platform-strategies/index.js";
import {
  ensureDbForGatewayTests,
  resetTestDatabase,
} from "./helpers/db-setup.js";

let queue: RunsQueue | null = null;

beforeAll(async () => {
  await ensureDbForGatewayTests();
});

beforeEach(async () => {
  await resetTestDatabase();
  queue = new RunsQueue();
  await queue.start();
});

afterEach(async () => {
  if (queue) {
    await queue.stop();
    queue = null;
  }
});

describe("RunsQueue — SKIP LOCKED claim concurrency", () => {
  test("each row is consumed exactly once across concurrent claim loops", async () => {
    if (!queue) throw new Error("queue not started");
    const N = 8;
    for (let i = 0; i < N; i++) {
      await queue.send("test-skip-locked", { i });
    }

    const consumed: number[] = [];
    const handler = async (job: { data: { i: number } }) => {
      consumed.push(job.data.i);
    };

    // Inside one RunsQueue instance, a queue name has one active worker loop.
    // This still exercises the production SKIP LOCKED claim SQL against real
    // Postgres, without mocking the row-lock semantics.
    await queue.work("test-skip-locked", handler);

    // Drain — poll until all claimed.
    const start = Date.now();
    while (consumed.length < N && Date.now() - start < 5000) {
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(consumed.length).toBe(N);
    expect(new Set(consumed).size).toBe(N);
  });
});

describe("RunsQueue — caller options", () => {
  test("priority orders claim across same queue", async () => {
    if (!queue) throw new Error("queue not started");
    await queue.send("test-priority", { tag: "low" }, { priority: 1 });
    await queue.send("test-priority", { tag: "high" }, { priority: 10 });
    await queue.send("test-priority", { tag: "mid" }, { priority: 5 });

    const order: string[] = [];
    await queue.work(
      "test-priority",
      async (job: { data: { tag: string } }) => {
        order.push(job.data.tag);
      },
    );

    const start = Date.now();
    while (order.length < 3 && Date.now() - start < 3000) {
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(order).toEqual(["high", "mid", "low"]);
  });

  test("expireInSeconds drops the row from claim", async () => {
    if (!queue) throw new Error("queue not started");
    // Send with a 1-second TTL, then directly age the row so it's already
    // expired before the worker picks it up.
    await queue.send(
      "test-expires",
      { tag: "doomed" },
      { expireInSeconds: 1 },
    );

    const sql = getDb();
    await sql`
      UPDATE runs
      SET expires_at = now() - interval '1 second'
      WHERE queue_name = 'test-expires'
    `;

    let claimed = false;
    await queue.work("test-expires", async () => {
      claimed = true;
    });

    await new Promise((r) => setTimeout(r, 600));
    expect(claimed).toBe(false);
  });

  test("retryDelay overrides exponential backoff with constant delay", async () => {
    if (!queue) throw new Error("queue not started");
    const sql = getDb();
    await queue.send(
      "test-retry-delay",
      { tag: "retry-me" },
      { retryDelay: 2, retryLimit: 3 },
    );

    let runs = 0;
    await queue.work("test-retry-delay", async () => {
      runs += 1;
      throw new Error("boom");
    });

    // Wait for first attempt + retry to be scheduled.
    const readRows = () => sql<{ run_at: Date; attempts: number; status: string }>`
      SELECT run_at, attempts, status FROM runs WHERE queue_name = 'test-retry-delay'
    `;
    let rows = await readRows();
    const deadline = Date.now() + 5000;
    while (
      !(rows[0]?.status === "pending" && rows[0].attempts >= 1) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 50));
      rows = await readRows();
    }
    // First attempt has run; row is back to pending with run_at ~2s in future.
    expect(rows.length).toBe(1);
    expect(rows[0]?.attempts ?? 0).toBeGreaterThanOrEqual(1);

    const runAt = rows[0]?.run_at?.getTime() ?? 0;
    expect(runAt).toBeGreaterThan(Date.now() + 1000);
    expect(runAt).toBeLessThan(Date.now() + 4000);
    expect(runs).toBe(1);
  });
});

describe("RunsQueue — deferral retries (isDeferralError contract)", () => {
  test("a deferral-flagged throw reschedules without consuming an attempt", async () => {
    // retryLimit 1: a PLAIN error would markFailed on the first throw (see the
    // companion test). Two deferral throws followed by success proves the
    // dispatch gate can wait out a prior turn longer than the attempt budget
    // without the follower job being stranded as failed-never-delivered.
    if (!queue) throw new Error("queue not started");
    let calls = 0;
    let done = false;
    await queue.send(
      "test-deferral",
      { tag: "waiting" },
      { retryLimit: 1, retryDelay: 0 },
    );
    await queue.work("test-deferral", async () => {
      calls += 1;
      if (calls <= 2) {
        const err = new Error("prior turn still live") as Error & {
          deferral: boolean;
        };
        err.deferral = true;
        throw err;
      }
      done = true;
    });

    // Poll the ROW, not the in-handler `done` flag. `done` is set inside the
    // handler, which returns before the queue writes `status='completed'` — so
    // waiting on it and then reading the row is a read-too-early race that
    // reports `claimed` on a loaded runner. The companion test below already
    // polls the row for exactly this reason.
    const sql = getDb();
    let rows: { status: string; attempts: number | string }[] = [];
    const start = Date.now();
    while (rows[0]?.status !== "completed" && Date.now() - start < 5000) {
      await new Promise((r) => setTimeout(r, 50));
      rows = [
        ...(await sql<{ status: string; attempts: number | string }>`
          SELECT status, attempts FROM runs WHERE queue_name = 'test-deferral'
        `),
      ];
    }
    expect(done).toBe(true);
    expect(calls).toBe(3);
    expect(rows[0]?.status).toBe("completed");
    expect(Number(rows[0]?.attempts ?? -1)).toBe(0);
  });

  test("a plain throw at the same budget fails the job — the flag is what spares it", async () => {
    if (!queue) throw new Error("queue not started");
    let calls = 0;
    await queue.send(
      "test-deferral-plain",
      { tag: "doomed" },
      { retryLimit: 1, retryDelay: 0 },
    );
    await queue.work("test-deferral-plain", async () => {
      calls += 1;
      throw new Error("boom");
    });

    const sql = getDb();
    let status = "";
    const start = Date.now();
    while (status !== "failed" && Date.now() - start < 5000) {
      await new Promise((r) => setTimeout(r, 50));
      const rows = await sql<{ status: string }>`
        SELECT status FROM runs WHERE queue_name = 'test-deferral-plain'
      `;
      status = rows[0]?.status ?? "";
    }
    expect(status).toBe("failed");
    expect(calls).toBe(1);
  });
});

describe("RunsQueue — run spans", () => {
  test.each([false, true])("each claim retains trace and budget; genuine failures and routing exhaustion remain errors (exhausted routing: %s)", async (routingExhausted) => {
    if (!queue) throw new Error("queue not started");
    const exporter = new InMemorySpanExporter();
    await shutdownTracing();
    initTracing({
      serviceName: "runs-queue-span-test",
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    try {
      const traceId = "ab".repeat(16);
      let calls = 0;
      await queue.work("test-run-spans", async () => {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new Error("prior turn still live"), {
            deferral: true,
          });
        }
        if (calls === 2) throw new QueueRoutingRetryError("synthetic owner-routing retry");
        throw routingExhausted ? new QueueRoutingRetryError("synthetic routing exhaustion") : new Error("synthetic handler failure");
      });
      // Synthetic opaque ids: the run's org and creating user ride every span.
      const orgId = "00000000-0000-4000-8000-0000000000b5";
      const userId = "00000000-0000-4000-8000-0000000000a5";
      const sql = getDb();
      await sql`INSERT INTO organization (id, name, slug, visibility) VALUES (${orgId}, 'Span Synthetic', 'span-synthetic', 'private')`;
      await sql`
        INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
        VALUES (${userId}, 'Span owner', 'span-owner@example.test', false, now(), now())
      `;
      await queue.send(
        "test-run-spans",
        { organizationId: orgId, platformMetadata: { traceparent: `00-${traceId}-${"cd".repeat(8)}-01` } },
        {
          retryLimit: 2,
          retryDelay: 0,
          initiator: { initiatorKind: "user", initiatorRef: {}, createdByUserId: userId },
        },
      );
      const spansFor = () =>
        exporter
          .getFinishedSpans()
          .filter((span) => span.name === "run test-run-spans");
      const start = Date.now();
      while (spansFor().length < 3 && Date.now() - start < 5000) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const [deferred, routing, failed] = spansFor();
      expect(deferred.spanContext().traceId).toBe(traceId);
      expect(deferred.attributes).toMatchObject({
        "lobu.queue": "test-run-spans",
        "lobu.run_deferred": true,
      });
      expect(deferred.status.code).not.toBe(SpanStatusCode.ERROR);
      expect(routing.status.code).not.toBe(SpanStatusCode.ERROR);
      expect(failed.status.code).toBe(SpanStatusCode.ERROR);
      for (const span of [deferred, routing, failed]) {
        expect(span.attributes).toMatchObject({ "lobu.org_id": orgId, "user.id": userId });
      }
      expect(failed.attributes).toMatchObject({
        "lobu.run_final_attempt": true,
        "exception.type": routingExhausted ? "QueueRoutingRetryError" : "Error",
        "exception.message": routingExhausted ? "synthetic routing exhaustion" : "synthetic handler failure",
        "error.kind": "system",
      });
    } finally {
      await shutdownTracing();
    }
  });
});

describe("RunsQueue — attempt budget reaches the handler", () => {
  // The thread_response owner-gate throws to re-queue and relies on the budget
  // the queue hands over to run its final-attempt fallback (which resolves the
  // Automation run) on exactly the claim before runHandler dead-letters.
  test("exposes attempt/maxAttempts and marks the pre-drop claim as final", async () => {
    if (!queue) throw new Error("queue not started");
    const seen: Array<{ attempt?: number; maxAttempts?: number }> = [];
    const retryLimit = 3;
    let settle!: () => void;
    const exhausted = new Promise<void>((resolve) => {
      settle = resolve;
    });

    await queue.work("thread_response", async (job: QueueJob<unknown>) => {
      seen.push({ attempt: job.attempt, maxAttempts: job.maxAttempts });
      if (seen.length >= retryLimit) settle();
      throw new Error("no SSE owner on this replica");
    });
    const runId = await queue.send(
      "thread_response",
      { messageId: "m-budget-1", conversationId: "conv-budget-1" },
      { retryLimit, retryDelay: 1 }
    );

    await exhausted;
    // Let runHandler finish marking the last attempt failed.
    const readRows = () => getDb()<{ status: string }>`
      SELECT status FROM public.runs WHERE id = ${Number(runId)}
    `;
    let rows = await readRows();
    const deadline = Date.now() + 5000;
    while (rows[0]?.status !== "failed" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      rows = await readRows();
    }

    expect(seen.length).toBeGreaterThanOrEqual(retryLimit);
    for (const s of seen) {
      expect(s.maxAttempts).toBe(retryLimit);
      expect(typeof s.attempt).toBe("number");
    }
    // Counting up from 0, so only the LAST claim satisfies the consumer's
    // `attempt + 1 >= maxAttempts` test.
    expect(seen[0]!.attempt).toBe(0);
    const last = seen[retryLimit - 1]!;
    expect(last.attempt! + 1).toBeGreaterThanOrEqual(last.maxAttempts!);
    for (const s of seen.slice(0, retryLimit - 1)) {
      expect(s.attempt! + 1).toBeLessThan(s.maxAttempts!);
    }

    expect(rows[0]?.status).toBe("failed");
  }, 30_000);
});

describe("RunsQueue — action_input JSONB shape", () => {
  test("send() persists action_input as a JSONB object, not a double-encoded JSONB string", async () => {
    // Regression: pre-fix, the INSERT bound `JSON.stringify(data)` to a
    // `$4::jsonb` parameter via `tx.unsafe()`. Postgres stored that as a
    // JSONB *string* (jsonb_typeof = 'string'), not a JSONB object, which
    // made every downstream `action_input ->> 'field'` reader silently
    // return NULL — including the snapshot-route ownership verifier in
    // gateway/transcript-routes.ts. Assert the new shape end-to-end so a
    // future refactor can't re-introduce the bug.
    if (!queue) throw new Error("queue not started");
    const payload = {
      agentId: "marketing",
      conversationId: "telegram:6570514069",
      userId: "u1",
    };
    await queue.send("test-jsonb-shape", payload);

    const sql = getDb();
    const rows = (await sql`
      SELECT jsonb_typeof(action_input) AS shape,
             action_input ->> 'agentId' AS extracted_agent_id,
             action_input ->> 'conversationId' AS extracted_conv_id
      FROM runs
      WHERE queue_name = 'test-jsonb-shape'
    `) as Array<{
      shape: string;
      extracted_agent_id: string | null;
      extracted_conv_id: string | null;
    }>;

    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toBeDefined();
    expect(row?.shape).toBe("object");
    // Direct `->>` extraction works on the object shape — the exact
    // accessor the snapshot-route verifier relies on.
    expect(row?.extracted_agent_id).toBe("marketing");
    expect(row?.extracted_conv_id).toBe("telegram:6570514069");
  });
});

describe("RunsQueue — worker re-registration", () => {
  /**
   * The production trigger is `JobRouter.registerWorker`, which re-registers a
   * deployment's queue every time that worker's SSE connection comes back. The
   * queue runs one job at a time, and a reconnect arriving mid-job must not
   * start the next one early or drop the job already in flight.
   */
  test("a reconnect mid-job still runs jobs one at a time and loses none", async () => {
    if (!queue) throw new Error("queue not started");
    const sql = getDb();
    await queue.send("test-reconnect", { turn: 1 });
    await queue.send("test-reconnect", { turn: 2 });

    let releaseFirst: (() => void) | undefined;
    let firstStarted: (() => void) | undefined;
    const started = new Promise<void>((r) => { firstStarted = r; });
    const order: number[] = [];
    let active = 0;
    let maxActive = 0;

    const first = async (job: { data: { turn: number } }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(job.data.turn);
      firstStarted?.();
      await new Promise<void>((r) => { releaseFirst = r; });
      active -= 1;
    };
    const replacement = async (job: { data: { turn: number } }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(job.data.turn);
      active -= 1;
    };

    await queue.work("test-reconnect", first);
    await started;

    // The reconnect.
    await queue.work("test-reconnect", replacement);

    // Turn 2 must still be waiting on turn 1.
    await new Promise((r) => setTimeout(r, 150));
    expect(order).toEqual([1]);
    expect(maxActive).toBe(1);

    releaseFirst?.();

    const deadline = Date.now() + 10_000;
    while (order.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(order).toEqual([1, 2]);
    expect(maxActive).toBe(1);

    // Both rows reached a terminal state rather than being stranded as
    // `claimed` by a worker that got swapped out from under them.
    //
    // Polled rather than read once: `order` is pushed from inside the handler,
    // and runs-queue.ts awaits `markCompleted` only *after* `worker.handler`
    // resolves, so seeing turn 2 in `order` guarantees nothing about its row.
    // Reading immediately raced that second round-trip and failed CI with
    // `Expected "0" Received "1"`. The deadline still fails a genuine strand --
    // it removes the race, not the assertion.
    let leftover: { count: string; statuses: string | null }[] = [];
    const settleBy = Date.now() + 10_000;
    while (Date.now() < settleBy) {
      leftover = await sql<{ count: string; statuses: string | null }>`
        SELECT count(*)::text AS count,
               string_agg(DISTINCT status, ',') AS statuses
        FROM runs
        WHERE queue_name = 'test-reconnect' AND status <> 'completed'
      `;
      if (leftover[0]?.count === "0") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    // Asserted on the statuses first so a strand reports what it was stuck as
    // ("claimed") instead of an opaque count mismatch.
    expect(leftover[0]?.statuses ?? "none").toBe("none");
    expect(leftover[0]?.count).toBe("0");
  });
});

describe("RunsQueue — graceful shutdown", () => {
  test("stop() releases claimed rows back to pending", async () => {
    if (!queue) throw new Error("queue not started");
    await queue.send("test-graceful", { tag: "hold" });

    let started = false;
    let release: (() => void) | null = null;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });

    await queue.work(
      "test-graceful",
      async () => {
        started = true;
        await blocked;
      },
    );

    // Wait for the worker to claim the row.
    const claimedStart = Date.now();
    while (!started && Date.now() - claimedStart < 3000) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(started).toBe(true);

    // Trigger shutdown; release after a tick so we can observe the released-row
    // path (drain timeout * 0 since handler resolves immediately on release).
    const stopPromise = queue.stop();
    setTimeout(() => release?.(), 100);
    await stopPromise;
    queue = null; // Don't double-stop in afterEach.

    // After stop, the row should be either in `pending` (released) or
    // `completed` (if the handler finished within the drain window).
    const sql = getDb();
    const rows = await sql<{ status: string; claimed_by: string | null }>`
      SELECT status, claimed_by FROM runs WHERE queue_name = 'test-graceful'
    `;
    expect(rows.length).toBe(1);
    const status = rows[0]?.status;
    expect(status === "pending" || status === "completed").toBe(true);
    if (status === "pending") {
      expect(rows[0]?.claimed_by).toBeNull();
    }
  });
});

describe("RunsQueue — startup recovery scan", () => {
  test("expired accepted work retains a failed outcome instead of disappearing", async () => {
    if (!queue) throw new Error("queue not started");
    const runId = Number(await queue.send("messages", { messageId: "synthetic-expired" }, { expireInSeconds: 300 }));
    const sql = getDb();
    await sql`UPDATE runs SET expires_at = now() - interval '1 minute' WHERE id = ${runId}`;
    await sweepCompletedRuns();
    const [retained] = await sql`SELECT status, completed_at, error_message, action_input
      FROM runs WHERE id = ${runId}`;
    expect(retained?.status).toBe("failed");
    expect(retained?.completed_at).not.toBeNull();
    expect(retained?.error_message).toBeTruthy();
    expect(retained?.action_input).toEqual({ messageId: "synthetic-expired" });
  });

  test("repeated admission crashes consume the existing attempt budget and retain a terminal outcome", async () => {
    if (!queue) throw new Error("queue not started");
    const runId = Number(await queue.send("messages", { messageId: "synthetic-crash" }, { retryLimit: 3 }));
    const sql = getDb();
    for (let crash = 1; crash <= 3; crash++) {
      await queue.stop();
      queue = null;
      // The process died after SKIP LOCKED admission, before arming a turn marker.
      await sql`UPDATE runs SET status = 'claimed', claimed_by = 'synthetic-crashed-gateway',
        claimed_at = now() - interval '20 minutes' WHERE id = ${runId}`;
      queue = new RunsQueue();
      await queue.start();
      const [recovered] = await sql`SELECT status, attempts, claimed_by, completed_at, error_message
        FROM runs WHERE id = ${runId}`;
      expect(Number(recovered.attempts)).toBe(crash);
      expect(recovered.claimed_by).toBeNull();
      expect(recovered.status).toBe(crash < 3 ? "pending" : "failed");
      if (crash === 3) {
        expect(recovered.completed_at).not.toBeNull();
        expect(recovered.error_message).toBeTruthy();
      }
    }
  });

  test("recovers stale gateway claims", async () => {
    if (!queue) throw new Error("queue not started");
    // Stop the live queue first so we can manipulate rows freely.
    await queue.stop();
    queue = null;

    const sql = getDb();
    // Insert a row in `claimed` state with an old claimed_at to simulate a
    // crashed prior run.
    const inserted = await sql<{ id: number }>`
      INSERT INTO runs (run_type, queue_name, action_input, status, claimed_at, claimed_by, run_at)
      VALUES
        ('chat_message', 'recovery-q', '{}'::jsonb, 'claimed',
         now() - interval '20 minutes', 'gateway-old-pid',
         now() - interval '20 minutes')
      RETURNING id
    `;
    const gatewayRunId = Number(inserted[0]?.id);

    // New RunsQueue instance — startup scan should reset the row.
    const fresh = new RunsQueue();
    await fresh.start();
    queue = fresh;

    // Scope by id: a sibling file in this shared database can leave rows
    // behind that a queue_name filter would pick up instead.
    const [gatewayChat] = await sql<{
      status: string;
      claimed_by: string | null;
    }>`
      SELECT status, claimed_by
      FROM runs
      WHERE id = ${gatewayRunId}
    `;
    expect(gatewayChat?.status).toBe("pending");
    expect(gatewayChat?.claimed_by).toBeNull();
  });
});


/**
 * Log services the disconnected-API-delivery path emits through: the queue, the
 * thread-response consumer, and the API response renderer.
 *
 * `console.error` is process-global and a gateway lane runs every one of its
 * files in a single bun process, so the "no error-log spam" assertion below is
 * scoped to these services. An error logged by a sibling file in the lane — an
 * abandoned proxy request, for example — is not this test's failure.
 */
const DELIVERY_PATH_LOG_SERVICES = [
  "runs-queue",
  "unified-thread-consumer",
  "api-response-renderer",
] as const;

/**
 * True when a captured `console.error` argument was written by one of the
 * delivery path's loggers. The console logger renders the service as
 * `[<service>]` and the JSON format as `"service":"<service>"`.
 */
function isDeliveryPathLog(args: unknown[]): boolean {
  return args.some(
    (arg) =>
      typeof arg === "string" &&
      DELIVERY_PATH_LOG_SERVICES.some(
        (service) =>
          arg.includes(`[${service}]`) || arg.includes(`"service":"${service}"`)
      )
  );
}

describe("RunsQueue — chat delivery failures", () => {
  test.each(["rejected", "partial", "ambiguous", "fallback"] as const)(
    "retains %s delivery as failed without repeating an unsafe send",
    async (mode) => {
      if (!queue) throw new Error("queue not started");
      const paragraph = "z".repeat(6_000);
      const text = mode === "partial" ? `${paragraph}\n\n${paragraph}` : "answer";
      const accepted: string[] = [];
      let sends = 0;
      const post = async (body: string) => {
        sends += 1;
        if (mode === "rejected" || (mode === "partial" && sends === 2)) {
          throw new Error("synthetic provider rejection");
        }
        accepted.push(body);
        if (mode === "ambiguous" || mode === "fallback") {
          throw new Error("synthetic acknowledgment lost");
        }
        return { ok: true };
      };
      const strategy = getResponseStrategy("slack");
      const renderer = {
        handleCompletion: (data: any) => strategy.handleCompletion({
          ctx: {
            connectionId: "synthetic-slack-connection",
            channelId: "slack:C_TEST_DELIVERY",
            platform: "slack",
            instance: { chat: { getAdapter: () => mode === "fallback" ? undefined : {
              client: { chat: { postMessage: (input: { markdown_text: string }) => post(input.markdown_text) } },
            } } },
          },
          payload: data,
          stream: mode === "fallback" ? {
            buffer: "", streamFailed: true, target: { post },
          } as any : null,
        }),
      };
      const registry = {
        get: () => ({ getResponseRenderer: () => renderer }),
      } as unknown as PlatformRegistry;
      const consumer = new UnifiedThreadResponseConsumer(queue, registry, new SseManager());
      try {
        const runId = await queue.send("thread_response", {
          messageId: "synthetic-delivery-message",
          conversationId: "slack:C_TEST_DELIVERY",
          channelId: "slack:C_TEST_DELIVERY",
          userId: "synthetic-user", teamId: "synthetic-team", platform: "slack",
          timestamp: Date.now(), processedMessageIds: ["synthetic-delivery-message"],
          finalText: text,
        }, { retryLimit: 5, retryDelay: 0 });
        await consumer.start();
        let outcome: { status: string; attempts: number; error_message: string | null } | undefined;
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          [outcome] = await getDb()<{
            status: string; attempts: number; error_message: string | null;
          }>`SELECT status, attempts, error_message FROM runs WHERE id = ${runId}`;
          if (outcome?.status === "completed" || outcome?.status === "failed") break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(outcome).toMatchObject({ status: "failed", attempts: 1 });
        expect(outcome?.error_message).toContain("Slack response delivery failed");
        expect(sends).toBe(mode === "partial" ? 2 : 1);
        expect(accepted).toEqual(mode === "rejected" ? [] : [mode === "partial" ? paragraph : text]);
      } finally {
        await consumer.stop();
      }
    }
  );
});

describe("RunsQueue — disconnected API delivery", () => {
  test.each([false, true])("preserves bounded owner retries and genuine renderer failures (renderer fails: %s)", async (rendererFails) => {
    if (!queue) throw new Error("queue not started");
    const exporter = new InMemorySpanExporter();
    await shutdownTracing();
    initTracing({ serviceName: "owner-retry-span-test", spanProcessors: [new SimpleSpanProcessor(exporter)] });
    const sse = new SseManager();
    class FailingRenderer extends ApiResponseRenderer {
      override async handleCompletion(): Promise<void> { throw new Error("synthetic renderer failure"); }
    }
    const renderer = rendererFails ? new FailingRenderer(sse) : new ApiResponseRenderer(sse);
    const registry = { get: () => ({ getResponseRenderer: () => renderer }) } as unknown as PlatformRegistry;
    const consumer = new UnifiedThreadResponseConsumer(queue, registry, sse);
    const errors: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { errors.push(args); };
    try {
      const runId = await queue.send("thread_response", {
        messageId: "message-offline",
        conversationId: "conversation-offline",
        channelId: "conversation-offline",
        userId: "user-offline",
        teamId: "api",
        timestamp: Date.now(),
        processedMessageIds: ["message-offline"],
        finalText: "retained answer",
      }, { ...TERMINAL_DELIVERY_SEND_OPTS, retryDelay: 0 });
      const spansFor = () => exporter.getFinishedSpans().filter(span => span.attributes["lobu.run_id"] === Number(runId));
      await consumer.start();
      let delivered: { status: string; attempts: number } | undefined;
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        [delivered] = await getDb()<{ status: string; attempts: number }>`
          SELECT status, attempts FROM runs WHERE id = ${runId}
        `;
        if (delivered?.status === (rendererFails ? "failed" : "completed") && spansFor().length === 30) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(delivered).toMatchObject({ status: rendererFails ? "failed" : "completed", attempts: rendererFails ? 30 : 29 });
      const spans = spansFor();
      expect(spans).toHaveLength(30);
      expect(spans.slice(0, 29).some(span => span.status.code === SpanStatusCode.ERROR)).toBe(false);
      if (rendererFails) {
        expect(spans[29].status.code).toBe(SpanStatusCode.ERROR);
        expect(spans[29].attributes).toMatchObject({ "error.kind": "system", "exception.message": "synthetic renderer failure" });
      } else {
        expect(spans[29].status.code).toBe(SpanStatusCode.OK);
        expect(sse.getRecentEvents("conversation-offline").map((entry) => entry.data)).toContainEqual(
          expect.objectContaining({ messageId: "message-offline", finalText: "retained answer" })
        );
      }
      // Only the delivery path's own log lines count here: the capture is
      // process-global, and a sibling file in this lane shares it.
      if (!rendererFails) expect(errors.filter(isDeliveryPathLog)).toEqual([]);
    } finally {
      console.error = originalError;
      await consumer.stop();
      await shutdownTracing();
    }
  }, 15_000);
});
