/**
 * F12 end-to-end: an interaction card raised from a HEADLESS run is stamped
 * with its origin and DELIVERED on first claim, instead of owner-gating →
 * re-queueing 30x → dead-lettering (which hangs the worker).
 *
 * This drives the REAL chain with a REAL per-run worker token — exactly the
 * token the worker now sends (gwParams.workerToken = runJobToken):
 *
 *   POST /internal/interactions/create  (real authenticateWorker verifies the
 *     token and exposes its `source`)
 *     → InteractionService.postQuestion
 *     → ApiPlatform enqueues a thread_response stamped platformMetadata.source
 *     → UnifiedThreadResponseConsumer delivers it WITHOUT an SSE owner.
 *
 * The token's `source` comes from `generateWorkerToken({ source })` round-
 * tripped through real encryption + verifyWorkerToken, so this also proves the
 * new WorkerTokenData.source field survives the wire.
 */

import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import {
  createRootSpan,
  generateWorkerToken,
  initTracing,
  shutdownTracing,
} from "@lobu/core";
import { TURN_INPUT_RUN_HEADER } from "@lobu/core/agent-tooling";
import type { ReadableSpan, SpanProcessor } from "@opentelemetry/sdk-trace-node";
import { getDb, getDbListener } from "../../../db/client";
import { agentTurnTokenScope } from "../../../gateway/orchestration/deployment-identity";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiPlatform } from "../../../gateway/api/platform";
import { ApiResponseRenderer } from "../../../gateway/api/response-renderer";
import { InteractionService } from "../../../gateway/interactions";
import { UnifiedThreadResponseConsumer } from "../../../gateway/platform/unified-thread-consumer";
import { createFileRoutes } from "../../../gateway/routes/internal/files";
import { createInteractionRoutes } from "../../../gateway/routes/internal/interactions";
import { SseFanout } from "../../../gateway/services/sse-fanout";
import { SseManager } from "../../../gateway/services/sse-manager";
import { cleanupTestDatabase } from "../../setup/test-db";
import { insertAgentTurnRun } from "../../setup/test-fixtures";

describe("F12 headless interaction-card delivery (e2e)", () => {
  const prevKey = process.env.ENCRYPTION_KEY;
  const finished: ReadableSpan[] = [];

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = randomBytes(32).toString("base64");
    // The route's authenticateWorker checks a DB-backed revoked-token store.
    await cleanupTestDatabase();
    await shutdownTracing();
    const processor: SpanProcessor = {
      onStart() {},
      onEnd(span) { finished.push(span); },
      forceFlush: async () => {},
      shutdown: async () => {},
    };
    initTracing({ serviceName: "api-interaction-test", spanProcessors: [processor] });
  });

  afterAll(async () => {
    await shutdownTracing();
    await cleanupTestDatabase();
    if (prevKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = prevKey;
  });

  it("delivers a headless ask_user card on first claim and preserves its stored turn trace", async () => {
    const conversationId = "agent_user_thread-1";
    const organizationId = "test-org-headless-trace";
    const messageId = "message-headless-trace";
    const origin = createRootSpan("queue_processing");
    expect(origin.span).not.toBeNull();
    const traceId = origin.span!.spanContext().traceId;
    origin.span!.end();
    const sql = getDb();
    await sql`INSERT INTO organization (id, name, slug)
      VALUES (${organizationId}, ${organizationId}, ${organizationId})`;
    const [allocated] = await sql<{ id: number }>`
      SELECT nextval(pg_get_serial_sequence('runs', 'id')) AS id
    `;
    const runId = Number(allocated!.id);

    // 1) Real InteractionService + ApiPlatform wired to a capturing queue.
    const interactionService = new InteractionService();
    const sends: Array<{ topic: string; payload: any }> = [];
    const apiServices = {
      getInteractionService: () => interactionService,
      getQueue: () => ({
        send: vi.fn(async (topic: string, payload: any) => {
          sends.push({ topic, payload: JSON.parse(JSON.stringify(payload)) });
        }),
      }),
      getSseManager: () => ({
        broadcast: vi.fn(),
        hasActiveConnection: vi.fn(() => false),
      }),
    };
    const apiPlatform = new ApiPlatform();
    await apiPlatform.initialize(apiServices as never);

    // 2) Mount the REAL interaction route and POST with a REAL per-run worker
    //    token whose `source` marks the run headless (an automation run).
    const app = new Hono();
    app.route("/", createInteractionRoutes(interactionService));
    const runJobToken = generateWorkerToken("user", conversationId, agentTurnTokenScope(messageId), {
      channelId: conversationId,
      agentId: "agent",
      organizationId,
      platform: "api",
      source: "automation-run",
      messageId,
      runId,
    });
    await sql`
      INSERT INTO runs (id, organization_id, run_type, status, action_input)
      VALUES (${runId}, ${organizationId}, 'agent_turn', 'running', ${sql.json({
        credential: runJobToken,
        turn: { agent_id: "agent", conversation_id: conversationId, message_id: messageId },
        reply: {
          message_id: messageId, channel_id: conversationId, user_id: "user", platform: "api",
          platform_metadata: { source: "automation-run", traceparent: origin.traceparent },
        },
      })})
    `;

    const res = await app.request("/internal/interactions/create", {
      method: "POST",
      headers: {
        authorization: `Bearer ${runJobToken}`,
        "content-type": "application/json",
        // A caller header cannot choose another trace over the authenticated turn.
        traceparent: `00-${"ff".repeat(16)}-${"ee".repeat(8)}-01`,
      },
      body: JSON.stringify({
        interactionType: "question",
        question: "Proceed with the automation action?",
        options: ["yes", "no"],
      }),
    });
    expect(res.status).toBe(200);
    const posted = await res.json();
    expect(posted).toEqual({ id: expect.any(String), status: "posted" });

    // 3) ApiPlatform enqueued the card stamped with the headless source.
    expect(sends).toHaveLength(1);
    const cardPayload = sends[0]!.payload;
    expect(sends[0]!.topic).toBe("thread_response");
    expect(cardPayload.platformMetadata.source).toBe("automation-run");
    expect(cardPayload.customEvent?.requireSseOwner).toBe(true);

    // 4) The owner-gate consumer (no SSE connection anywhere) DELIVERS it on
    //    first claim instead of throwing to re-queue.
    const broadcast = vi.fn();
    const consumer = new UnifiedThreadResponseConsumer(
      {
        start: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        createQueue: vi.fn(async () => undefined),
        work: vi.fn(async () => undefined),
      } as never,
      {
        get: vi.fn(() => ({
          getResponseRenderer: () => ({
            handleCompletion: vi.fn(async () => undefined),
            handleError: vi.fn(async () => undefined),
          }),
        })),
      } as never,
      { broadcast, hasActiveConnection: vi.fn(() => false) } as never
    ) as any;

    await expect(
      consumer.handleThreadResponse({ id: "job-1", data: cardPayload })
    ).resolves.toBeUndefined();

    const questionBroadcasts = broadcast.mock.calls.filter(
      (call: any[]) => call[1] === "question"
    );
    expect(questionBroadcasts.length).toBe(1);
    expect(questionBroadcasts[0][0]).toBe(conversationId);
    const delivery = finished.find((span) =>
      span.name === "response_delivery" && span.attributes["lobu.message_id"] === cardPayload.messageId
    );
    expect(delivery?.spanContext().traceId).toBe(traceId);
    const queuedParent = cardPayload.platformMetadata.traceparent as string;
    expect(queuedParent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(delivery?.parentSpanContext?.spanId).toBe(queuedParent.split("-")[2]);
  });

  it("still owner-gates a card from an INTERACTIVE run (no source) so it routes to the browser's pod", async () => {
    const conversationId = "agent_user_thread-2";
    const interactionService = new InteractionService();
    const sends: Array<{ topic: string; payload: any }> = [];
    const apiPlatform = new ApiPlatform();
    await apiPlatform.initialize({
      getInteractionService: () => interactionService,
      getQueue: () => ({
        send: vi.fn(async (topic: string, payload: any) => {
          sends.push({ topic, payload });
        }),
      }),
      getSseManager: () => ({
        broadcast: vi.fn(),
        hasActiveConnection: vi.fn(() => false),
      }),
    } as never);

    const app = new Hono();
    app.route("/", createInteractionRoutes(interactionService));
    // Interactive run: token carries NO source.
    const token = generateWorkerToken("user", conversationId, "deploy-1", {
      channelId: conversationId,
      agentId: "agent",
      organizationId: "org",
      platform: "api",
      runId: 2,
    });
    await app.request("/internal/interactions/create", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        interactionType: "question",
        question: "Proceed?",
        options: ["yes"],
      }),
    });

    expect(sends).toHaveLength(1);
    expect(sends[0]!.payload.platformMetadata).toBeUndefined();

    // No SSE owner on this pod → must re-queue for the owning pod, NOT deliver.
    const broadcast = vi.fn();
    const consumer = new UnifiedThreadResponseConsumer(
      {
        start: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        createQueue: vi.fn(async () => undefined),
        work: vi.fn(async () => undefined),
      } as never,
      {
        get: vi.fn(() => ({
          getResponseRenderer: () => ({
            handleCompletion: vi.fn(async () => undefined),
            handleError: vi.fn(async () => undefined),
          }),
        })),
      } as never,
      { broadcast, hasActiveConnection: vi.fn(() => false) } as never
    ) as any;

    await expect(
      consumer.handleThreadResponse({ id: "job-2", data: sends[0]!.payload })
    ).rejects.toThrow(/not owned by this gateway instance/);
    expect(broadcast).not.toHaveBeenCalled();
  });

  // An API client is told about an uploaded file only by this event; without it
  // the agent says "uploaded" and the client has no file and no link.
  it.each(["upload", "upload-batch"].flatMap((path) =>
    ["legacy", "owner", "steered"].map((input) => ({ path, input }))
  ))("tells an API client about a file delivered through $path for the $input input", async ({ path, input }) => {
    const conversationId = "agent_user_thread-3";
    const organizationId = `test-org-file-${path}-${input}`;
    const messageId = "message-file";
    const sql = getDb();
    let token: string;
    const headers: Record<string, string> = {};
    if (input === "legacy") {
      token = generateWorkerToken("user", conversationId, "deploy-1", {
        channelId: conversationId, agentId: "agent", organizationId, platform: "api", messageId,
      });
    } else {
      await sql`INSERT INTO organization (id, name, slug)
        VALUES (${organizationId}, ${organizationId}, ${organizationId})`;
      const ownerMessageId = input === "steered" ? "message-owner" : messageId;
      const identity = { organizationId, agentId: "agent", conversationId };
      const runId = await insertAgentTurnRun({ ...identity, messageId: ownerMessageId });
      token = generateWorkerToken("user", conversationId, agentTurnTokenScope(ownerMessageId), {
        channelId: conversationId, agentId: "agent", organizationId, platform: "api", messageId: ownerMessageId, runId,
      });
      await sql`UPDATE runs SET action_input = action_input || ${sql.json({ credential: token })}::jsonb WHERE id = ${runId}`;
      if (input === "steered") {
        const follower = await insertAgentTurnRun({ ...identity, messageId });
        await sql`UPDATE runs SET run_metadata = jsonb_build_object('consumed_by_run_id', ${runId}::bigint) WHERE id = ${follower}`;
        headers[TURN_INPUT_RUN_HEADER] = String(follower);
      }
    }
    // The upload runs on one pod while the client is connected to another.
    const workerPod = new SseManager();
    const clientPod = new SseManager();
    const fanouts = [new SseFanout(workerPod), new SseFanout(clientPod)];
    await Promise.all(fanouts.map((fanout) => fanout.start()));
    const events: Array<{ event: string; data: any }> = [];
    clientPod.addConnection(conversationId, {
      writeSSE: ({ event, data }) => events.push({ event, data: JSON.parse(data) }),
    });
    // Queue wakeups for `complete` reach a pod over the same listener socket.
    let announceComplete: () => void = () => undefined;
    const completeAnnounced = new Promise<void>((resolve) => { announceComplete = resolve; });
    const wakeup = await getDbListener().listen("test_complete_row", () => announceComplete());
    try {
      // Reply text still being published when the file is uploaded.
      for (let i = 0; i < 200; i++) void workerPod.broadcast("another-conversation", "output", { i });
      const apiPlatform = new ApiPlatform();
      await apiPlatform.initialize({
        getInteractionService: () => new InteractionService(),
        getQueue: () => ({ send: async () => undefined }),
        getSseManager: () => workerPod,
      } as never);
      const permalink = "https://gateway.example.test/api/v1/files/artifact-1?token=signed";
      const app = new Hono();
      app.route("/internal/files", createFileRoutes(
        { get: (name: string) => (name === "api" ? apiPlatform : undefined) } as never,
        { publish: async () => ({ artifactId: "artifact-1", downloadUrl: permalink, filename: "report.csv", size: 4 }) } as never,
        "https://gateway.example.test"
      ));
      const form = new FormData();
      form.set(path === "upload" ? "file" : "files", new File(["a,b\n"], "report.csv"));
      const res = await app.request(`/internal/files/${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, ...headers },
        body: form,
      });
      expect(res.status).toBe(200);
      // The turn finishes as soon as the upload returns. `lobu chat` closes its
      // stream on `complete`, so the notice must already have been published.
      await sql`SELECT pg_notify('test_complete_row', '')`;
      await completeAnnounced;

      const consumer = new UnifiedThreadResponseConsumer(
        { start: vi.fn(), stop: vi.fn(), createQueue: vi.fn(), work: vi.fn() } as never,
        { get: () => ({ getResponseRenderer: () => new ApiResponseRenderer(clientPod) }) } as never,
        clientPod
      ) as any;
      await consumer.handleThreadResponse({
        id: "job-3",
        data: {
          messageId, conversationId, channelId: conversationId, userId: "user",
          platform: "api", teamId: "api", timestamp: Date.now(),
          processedMessageIds: [messageId], finalText: "Uploaded report.csv.",
        },
      });
      expect(events.map(({ event }) => event)).toEqual(["file-uploaded", "complete"]);
      // `lobu chat` drops an event whose messageId is not the message it sent.
      expect(events[0]!.data).toMatchObject({
        messageId, platform: "api", fileId: "artifact-1", name: "report.csv", permalink, size: 4,
      });
    } finally {
      await wakeup.unlisten();
      await Promise.all(fanouts.map((fanout) => fanout.stop()));
    }
  });

  // The notice cannot leave the pod: Postgres refuses one this large, or the
  // pod never managed to LISTEN and so has no fan-out at all.
  it.each(["too-large", "no-fanout"].flatMap((cause) => [
    { cause, path: "upload", client: "elsewhere", delivered: false },
    { cause, path: "upload-batch", client: "elsewhere", delivered: false },
    { cause, path: "upload", client: "here", delivered: true },
    { cause, path: "upload", client: "headless", delivered: true },
  ]))("reports $path delivered=$delivered on $cause when the client is $client", async ({ cause, path, client, delivered }) => {
    const conversationId = `agent_user_unpublished-${cause}-${path}-${client}`;
    const workerPod = new SseManager();
    const fanout = new SseFanout(workerPod);
    if (cause === "too-large") await fanout.start();
    const events: string[] = [];
    if (client === "here") {
      workerPod.addConnection(conversationId, { writeSSE: ({ event }) => events.push(event) });
    }
    try {
      const apiPlatform = new ApiPlatform();
      await apiPlatform.initialize({
        getInteractionService: () => new InteractionService(),
        getQueue: () => ({ send: async () => undefined }),
        getSseManager: () => workerPod,
      } as never);
      const app = new Hono();
      app.route("/internal/files", createFileRoutes(
        { get: () => apiPlatform } as never,
        { publish: async () => ({ artifactId: "artifact-1", downloadUrl: "https://gateway.example.test/f", filename: cause === "too-large" ? "x".repeat(8000) : "report.csv", size: 4 }) } as never,
        "https://gateway.example.test"
      ));
      const form = new FormData();
      form.set(path === "upload" ? "file" : "files", new File(["a,b\n"], "report.csv"));
      const res = await app.request(`/internal/files/${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${generateWorkerToken("user", conversationId, "deploy-1", {
          channelId: conversationId, agentId: "agent", organizationId: "org", platform: "api", messageId: "message-file",
          ...(client === "headless" ? { source: "automation-run" } : {}),
        })}` },
        body: form,
      });
      const body = await res.json().catch(() => ({})) as any;
      const reported = path === "upload" ? res.ok && body.success === true : body.results[0].success;
      expect(reported).toBe(delivered);
      expect(events).toEqual(client === "here" ? ["file-uploaded"] : []);
    } finally {
      await fanout.stop();
    }
  });
});
