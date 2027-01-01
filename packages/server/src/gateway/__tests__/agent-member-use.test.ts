/**
 * Surface B (agent chat) authorizes an ORG MEMBER, not only the agent's owner.
 *
 * Prod repro (org `umit-unal`, agent `nasdaq-tracker`): a fellow member could
 * `GET /api/<org>/agents/<id>/config` → 200 (soulMd, guardrails, tools) but got
 * `POST /lobu/api/v1/agents` → 403, because chat authorized on the per-user
 * `agent_users` ownership mapping while everything else authorized on org
 * membership. The composer rendered anyway, so every send failed.
 *
 * An agent is an org-level object, so a member may USE it. `manage` stays
 * owner/admin on the org-scoped REST routes (`lobu/agent-routes.ts`), and this
 * file pins the two halves that make member-use safe:
 *   1. membership is verified against a PROVEN org (the `x-lobu-org` workspace
 *      the request names, or the existing session's org) — never the caller's
 *      ambient default org, and the agent must exist in that org;
 *   2. a member reaches only their OWN conversation: session keys are guessable
 *      (`agentId_userId_org_thread`) and the `userId` half is caller-supplied,
 *      so without the `createdByUserId` check one member could attach to a
 *      colleague's stream, message into their thread, or clobber it.
 */

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { encrypt, generateWorkerToken, initTracing, shutdownTracing, verifyWorkerToken } from "@lobu/core";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-node";
import { Hono } from "hono";
import { AgentMetadataStore } from "../auth/agent-metadata-store.js";
import type { SettingsTokenPayload } from "../auth/settings/token-service.js";
import { UserAgentsStore } from "../auth/user-agents-store.js";
import { getDb } from "../../db/client.js";
import { createPostgresAgentConfigStore } from "../../lobu/stores/postgres-stores.js";
import { orgContext } from "../../lobu/stores/org-context.js";
import { buildApiConversationId } from "../services/api-conversation-id.js";
import { QueueProducer } from "../infrastructure/queue/queue-producer.js";
import { RunsQueue } from "../infrastructure/queue/runs-queue.js";
import { createAgentApi } from "../routes/public/agent.js";
import { setAuthProvider } from "../routes/public/settings-auth.js";
import type { ThreadSession } from "../session.js";
import {
  ensureDbForGatewayTests,
  resetTestDatabase,
  seedAgentRow,
  seedOrgMembership,
} from "./helpers/db-setup.js";

const AGENT_ORG = "org-agent-use-test";
// The SPA pins the ambient org to the caller's DEFAULT org, which is not where
// the agent lives — the workspace comes in as `x-lobu-org`.
const CALLER_DEFAULT_ORG = "org-caller-default-use-test";
const OUTSIDER_ORG = "org-outsider-use-test";

const AGENT_ID = "nasdaq-tracker";
const AGENT_OWNER_ID = "user-agent-owner-use";
const MEMBER_ID = "user-plain-member-use";
const ADMIN_ID = "user-org-admin-use";
const OUTSIDER_ID = "user-outsider-use";

function sessionFor(userId: string): SettingsTokenPayload {
  // Mirrors the embedded authProvider: better-auth user → external identity,
  // no oauthUserId, so the lookup key is `userId`.
  return { userId, platform: "external", exp: Date.now() + 60_000 };
}

function makeSessionManager() {
  const store = new Map<string, ThreadSession>();
  let lastStored: ThreadSession | null = null;
  return {
    mgr: {
      async getSession(key: string) {
        return store.get(key) ?? null;
      },
      async setSession(session: ThreadSession) {
        store.set(session.conversationId, session);
        lastStored = session;
      },
      async touchSession() {},
      async deleteSession(key: string) {
        store.delete(key);
      },
    } as never,
    getStored: () => lastStored,
    store,
  };
}

/**
 * One app instance per test, sharing a session store so a follow-up request can
 * resolve the row an earlier POST created. Reproduces the production ambient
 * org-context (`createLobuOrgContextMiddleware` sets it AND wraps the request
 * in `orgContext.run`).
 */
function makeApp(
  userAgentsStore: UserAgentsStore,
  agentMetadataStore: AgentMetadataStore,
  ambientOrg: string,
  sessions = makeSessionManager(),
  queueProducer = {} as never,
  agentSettingsStore?: Parameters<typeof createAgentApi>[0]["agentSettingsStore"]
) {
  const agentApi = createAgentApi({
    queueProducer,
    agentSettingsStore,
    sessionManager: sessions.mgr,
    sseManager: { hasActiveConnection: () => false } as never,
    publicGatewayUrl: "http://localhost:8787",
    artifactStore: {} as never,
    userAgentsStore,
    agentMetadataStore: agentMetadataStore as never,
  });

  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("organizationId", ambientOrg);
    return orgContext.run({ organizationId: ambientOrg }, () => next());
  });
  app.route("/", agentApi);

  return { app, sessions };
}

async function postCreate(
  app: Hono,
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<Response> {
  return app.request("/api/v1/agents", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ agentId: AGENT_ID, ...body }),
  });
}

function getStatus(app: Hono, sessionKey: string): Promise<Response> {
  return app.request(`/api/v1/agents/${encodeURIComponent(sessionKey)}`, {
    method: "GET",
  });
}

function deleteSession(app: Hono, sessionKey: string): Promise<Response> {
  return app.request(`/api/v1/agents/${encodeURIComponent(sessionKey)}`, {
    method: "DELETE",
  });
}

describe("POST /api/v1/agents — org member using an agent they don't own", () => {
  let userAgentsStore: UserAgentsStore;
  let agentMetadataStore: AgentMetadataStore;

  beforeAll(async () => {
    await ensureDbForGatewayTests();
  }, 120_000);

  beforeEach(async () => {
    await resetTestDatabase();
    const configStore = createPostgresAgentConfigStore();
    agentMetadataStore = new AgentMetadataStore(configStore);
    userAgentsStore = new UserAgentsStore();

    // The agent + its per-user owner mapping live in AGENT_ORG only.
    await orgContext.run({ organizationId: AGENT_ORG }, async () => {
      await seedAgentRow(AGENT_ID, {
        organizationId: AGENT_ORG,
        ownerPlatform: "external",
        ownerUserId: AGENT_OWNER_ID,
      });
      await userAgentsStore.addAgent("external", AGENT_OWNER_ID, AGENT_ID);
    });
    await seedAgentRow("placeholder-default", {
      organizationId: CALLER_DEFAULT_ORG,
    });
    await seedAgentRow("placeholder-outsider", {
      organizationId: OUTSIDER_ORG,
    });
    await seedAgentRow(AGENT_ID, {
      organizationId: OUTSIDER_ORG,
      ownerPlatform: "external",
      ownerUserId: OUTSIDER_ID,
    });

    // The agent's owner is deliberately a plain member: `use` follows
    // membership, `manage` follows role, and the two are independent.
    await seedOrgMembership(AGENT_ORG, AGENT_OWNER_ID, "member");
    await seedOrgMembership(AGENT_ORG, MEMBER_ID, "member");
    await seedOrgMembership(AGENT_ORG, ADMIN_ID, "admin");
    await seedOrgMembership(OUTSIDER_ORG, OUTSIDER_ID, "owner");
    await seedOrgMembership(OUTSIDER_ORG, MEMBER_ID, "member");
  }, 60_000);

  afterEach(() => {
    setAuthProvider(null);
  });

  test("a plain member naming the workspace is authorized (was 403)", async () => {
    setAuthProvider(() => sessionFor(MEMBER_ID));
    const { app, sessions } = makeApp(
      userAgentsStore,
      agentMetadataStore,
      CALLER_DEFAULT_ORG
    );

    const res = await postCreate(
      app,
      { thread: "member-thread" },
      { "x-lobu-org": AGENT_ORG }
    );

    expect(res.status).toBe(201);
    const expectedKey = buildApiConversationId({
      agentId: AGENT_ID,
      userId: MEMBER_ID,
      organizationId: AGENT_ORG,
      threadId: "member-thread",
    });
    expect(((await res.json()) as { agentId: string }).agentId).toBe(
      expectedKey
    );
    const stored = sessions.getStored();
    // Stamped with the AGENT's org (not the caller's ambient default), and with
    // the authenticated human — the field the own-conversation check reads.
    expect(stored?.organizationId).toBe(AGENT_ORG);
    expect(stored?.createdByUserId).toBe(MEMBER_ID);
    expect(stored?.conversationId).toBe(expectedKey);
    expect(sessions.store.get(expectedKey)).toBe(stored);
  });

  test("a session token names the person it was issued to, and so do the sessions it opens", async () => {
    setAuthProvider(() => sessionFor(MEMBER_ID));
    const { app } = makeApp(userAgentsStore, agentMetadataStore, CALLER_DEFAULT_ORG);
    const first = (await (await postCreate(app, { thread: "first" }, { "x-lobu-org": AGENT_ORG })).json()) as { token: string };
    expect(verifyWorkerToken(first.token)?.actorUserId).toBe(MEMBER_ID);
    setAuthProvider(null);
    const opened = await postCreate(app, { thread: "second" }, { authorization: `Bearer ${first.token}` });
    expect(opened.status).toBe(201);
    expect(verifyWorkerToken(((await opened.json()) as { token: string }).token)?.actorUserId).toBe(MEMBER_ID);
  });

  for (const chatAccess of ["member", "org_shared", "public_visitor", "reply_only", undefined] as const) {
    test(`a chat turn's credential cannot open or continue a web conversation (${chatAccess ?? "no tier"})`, async () => {
      setAuthProvider(() => sessionFor(MEMBER_ID));
      const { app, sessions } = makeApp(userAgentsStore, agentMetadataStore, CALLER_DEFAULT_ORG);
      expect((await postCreate(app, { thread: "existing" }, { "x-lobu-org": AGENT_ORG })).status).toBe(201);
      const existing = sessions.getStored();
      if (!existing) throw new Error("Missing session");
      setAuthProvider(null);
      const token = generateWorkerToken("U0SENDER", "slack:C1:1", "chat-deployment", {
        channelId: "slack:C1", agentId: AGENT_ID, organizationId: AGENT_ORG, platform: "slack", chatAccess,
        ...(chatAccess === "member" || chatAccess === "org_shared" ? { actorUserId: MEMBER_ID } : {}),
      });
      const headers = { authorization: `Bearer ${token}` };
      expect((await postCreate(app, { thread: "from-chat" }, headers)).status).toBe(403);
      const sent = await app.request(`/api/v1/agents/${encodeURIComponent(existing.conversationId)}/messages`, {
        method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ content: "hello" }),
      });
      expect(sent.status).toBe(403);
    });
  }

  type AdmissionRequest = { session: ThreadSession; headers: Record<string, string>; url: string };
  type AdmissionCase = {
    caller: string;
    auth: (() => SettingsTokenPayload) | null;
    expectedStatus: number;
    expectedUser: string | null;
    /** Who the turn acts as, when that differs from `expectedUser`. */
    expectedActor?: string | null;
    setup?: (request: AdmissionRequest) => unknown;
    repeatAs?: string;
    /** The conversation belongs to the caller rather than carrying a routing-only id. */
    ownConversation?: boolean;
  };
  const workerAuthorization = (session: ThreadSession, actorUserId?: string) => `Bearer ${generateWorkerToken(AGENT_ID, session.conversationId, "initiator-deployment", {
    channelId: "api", agentId: AGENT_ID, organizationId: AGENT_ORG, platform: "api", actorUserId,
  })}`;
  const admissionCases: AdmissionCase[] = [
    { caller: "member", auth: () => sessionFor(MEMBER_ID), expectedStatus: 200, expectedUser: MEMBER_ID },
    { caller: "member in their own conversation", auth: () => sessionFor(MEMBER_ID), expectedStatus: 200, expectedUser: MEMBER_ID, ownConversation: true },
    { caller: "admin in a member's conversation", auth: () => sessionFor(ADMIN_ID), expectedStatus: 200, expectedUser: ADMIN_ID,
      setup: ({ session }) => { session.userId = MEMBER_ID; } },
    { caller: "admin", auth: () => sessionFor(ADMIN_ID), expectedStatus: 200, expectedUser: ADMIN_ID, repeatAs: AGENT_OWNER_ID },
    { caller: "owner", auth: () => sessionFor(AGENT_OWNER_ID), expectedStatus: 200, expectedUser: AGENT_OWNER_ID },
    { caller: "unmapped owner", auth: () => sessionFor("legacy-provider-subject"), expectedStatus: 200, expectedUser: null,
      setup: () => orgContext.run({ organizationId: AGENT_ORG }, () => userAgentsStore.addAgent("external", "legacy-provider-subject", AGENT_ID)) },
    { caller: "legacy OAuth session", auth: () => ({ ...sessionFor(AGENT_OWNER_ID), oauthUserId: AGENT_OWNER_ID }), expectedStatus: 200, expectedUser: null, expectedActor: AGENT_OWNER_ID },
    { caller: "SSE ticket", auth: null, expectedStatus: 401, expectedUser: null,
      setup: (request) => { request.url += `?token=${encodeURIComponent(encrypt(JSON.stringify(sessionFor(AGENT_OWNER_ID))))}`; } },
    { caller: "bearer with cookie", auth: () => sessionFor(AGENT_OWNER_ID), expectedStatus: 403, expectedUser: null,
      setup: ({ session, headers }) => { headers.authorization = workerAuthorization(session); } },
    { caller: "agent session", auth: () => ({ ...sessionFor(AGENT_OWNER_ID), agentId: AGENT_ID }), expectedStatus: 200, expectedUser: null, expectedActor: AGENT_OWNER_ID },
    { caller: "worker", auth: null, expectedStatus: 200, expectedUser: null,
      setup: ({ session, headers }) => { headers.authorization = workerAuthorization(session); } },
    { caller: "session token issued to a member", auth: null, expectedStatus: 200, expectedUser: null, expectedActor: MEMBER_ID, ownConversation: true,
      setup: ({ session, headers }) => { headers.authorization = workerAuthorization(session, MEMBER_ID); } },
    { caller: "automation", auth: () => sessionFor(AGENT_OWNER_ID), expectedStatus: 200, expectedUser: null,
      setup: ({ session }) => { session.intent = { kind: "automation_run", runId: 123, automationId: 456 }; } },
  ];
  for (const caller of admissionCases) {
    test(`message admission freezes the current human only (${caller.caller})`, async () => {
      const queue = new RunsQueue();
      await queue.start();
      const producer = new QueueProducer(queue);
      await producer.start();
      try {
        setAuthProvider(() => sessionFor(MEMBER_ID));
        const { app, sessions } = makeApp(
          userAgentsStore, agentMetadataStore, CALLER_DEFAULT_ORG,
          makeSessionManager(), producer as never,
          { getSettings: async () => ({ models: ["test-provider/test-model"] }) } as never,
        );
        expect((await postCreate(app, { thread: "initiator", ...(caller.ownConversation ? {} : { userId: "routing-only" }) }, { "x-lobu-org": AGENT_ORG })).status).toBe(201);
        const session = sessions.getStored();
        if (!session) throw new Error("Missing initiator session");
        const request = {
          session,
          headers: { "content-type": "application/json", "x-lobu-org": AGENT_ORG } as Record<string, string>,
          url: `/api/v1/agents/${encodeURIComponent(session.conversationId)}/messages`,
        };
        setAuthProvider(caller.auth);
        await caller.setup?.(request);
        const send = () => app.request(request.url, {
          method: "POST", headers: request.headers,
          body: JSON.stringify({ content: "hello", messageId: "frozen-actor", actorUserId: MEMBER_ID, webActorUserId: MEMBER_ID, webPersonalReader: true }),
        });
        const sent = await send();
        expect(sent.status).toBe(caller.expectedStatus);
        if (caller.expectedStatus !== 200) {
          expect(await getDb()`SELECT id FROM runs WHERE queue_name = 'messages'`).toHaveLength(0);
          return;
        }
        const expectedUser = caller.expectedUser;
        const sql = getDb();
        const read = () => sql`SELECT id, initiator_kind, initiator_ref, created_by_user_id,
            action_input->'platformMetadata'->>'webActorUserId' AS acts_as,
            action_input->'platformMetadata'->'webPersonalReader' AS personal_reader FROM runs
          WHERE organization_id = ${AGENT_ORG} AND queue_name = 'messages' AND action_input->>'messageId' = 'frozen-actor'`;
        const [admitted] = await read();
        expect(admitted).toMatchObject(expectedUser ? {
          initiator_kind: "user", initiator_ref: { user_id: expectedUser }, created_by_user_id: expectedUser,
        } : { initiator_kind: null, initiator_ref: null, created_by_user_id: null });
        expect(admitted).toMatchObject({
          acts_as: caller.expectedActor === undefined ? expectedUser : caller.expectedActor,
          // Personal memory opens only for a signed-in person in their own conversation.
          personal_reader: expectedUser && caller.ownConversation ? true : null,
        });
        const repeatAs = caller.repeatAs;
        if (repeatAs) {
          // A later duplicate from another authorized person cannot retag the first admission.
          setAuthProvider(() => sessionFor(repeatAs));
          expect((await send()).status).toBe(200);
          expect(await read()).toEqual([admitted]);
        }
      } finally {
        await producer.stop();
        await queue.stop();
      }
    });
  }

  for (const source of ["direct-api", "automation_run"] as const) {
    test(`${source} preserves org-scoped settings without forwarding MCP grants`, async () => {
      const enqueued: Array<Record<string, unknown>> = [];
      const reads: Array<unknown> = [];
      setAuthProvider(() => sessionFor(MEMBER_ID));
      const { app, sessions } = makeApp(
        userAgentsStore,
        agentMetadataStore,
        CALLER_DEFAULT_ORG,
        makeSessionManager(),
        {
          enqueueMessage: async (payload: Record<string, unknown>) => {
            enqueued.push(payload);
            return "tool-grants-job";
          },
        } as never,
        {
          getSettings: async (agentId: string, options: unknown) => {
            reads.push({ agentId, options });
            return { models: ["test-provider/test-model"] };
          },
        } as never,
      );
      const created = await postCreate(app, { thread: "tool-grants" }, {
        "x-lobu-org": AGENT_ORG,
      });
      expect(created.status).toBe(201);
      const session = sessions.getStored();
      if (!session) throw new Error("Missing tool grants session");
      // Session creation separately verifies Automation intent. Exercise the
      // message route with the resulting persisted intent here.
      if (source === "automation_run") {
        session.intent = { kind: "automation_run", runId: 123, automationId: 456 };
      }
      const sent = await app.request(
        `/api/v1/agents/${encodeURIComponent(session.conversationId)}/messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-lobu-org": AGENT_ORG },
          // Removed grant fields cannot authorize a worker through request input.
          body: JSON.stringify({
            content: "Use the configured tools",
            ephemeralContext: "Test context",
            preApprovedTools: ["*"],
          }),
        },
      );
      expect(sent.status).toBe(200);
      expect(reads).toContainEqual({ agentId: AGENT_ID, options: { organizationId: AGENT_ORG } });
      expect(enqueued).toHaveLength(1);
      expect(enqueued[0]).not.toHaveProperty("preApprovedTools");
      expect(enqueued[0]?.agentOptions).not.toHaveProperty("preApprovedTools");
      expect(enqueued[0]?.organizationId).toBe(AGENT_ORG);
    });
  }

  // A worker token names an agent, not a user, so it adds no `user.id`.
  for (const caller of ["auth bridge", "settings session", "worker token"] as const) {
    test(`the message_received span names the principal and the agent's org (${caller})`, async () => {
      const exporter = new InMemorySpanExporter();
      await shutdownTracing();
      initTracing({
        serviceName: "lobu-server-test",
        spanProcessors: [new SimpleSpanProcessor(exporter)],
      });
      try {
        setAuthProvider(() => sessionFor(MEMBER_ID));
        const { app, sessions } = makeApp(
          userAgentsStore,
          agentMetadataStore,
          CALLER_DEFAULT_ORG,
          makeSessionManager(),
          { enqueueMessage: async () => "span-job" } as never,
          { getSettings: async () => ({ models: ["test-provider/test-model"] }) } as never,
        );
        const created = await postCreate(app, { thread: "span-thread" }, {
          "x-lobu-org": AGENT_ORG,
        });
        expect(created.status).toBe(201);
        const session = sessions.getStored();
        if (!session) throw new Error("Missing span session");

        // "auth bridge": the principal production's `createLobuAuthBridge`
        // sets. "settings session": only the agent API's own auth check
        // (`authContext`) knows the caller.
        const authenticated = new Hono();
        authenticated.use("*", async (c, next) => {
          if (caller === "auth bridge") {
            c.set("user", {
              id: MEMBER_ID,
              name: "Member",
              email: "member@agent-use.test",
              emailVerified: true,
            });
          }
          return next();
        });
        authenticated.route("/", app);
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "x-lobu-org": AGENT_ORG,
        };
        if (caller === "worker token") {
          setAuthProvider(null);
          headers.authorization = `Bearer ${generateWorkerToken(
            AGENT_ID,
            session.conversationId,
            "span-deployment",
            { channelId: "api", agentId: AGENT_ID, organizationId: AGENT_ORG, platform: "api" },
          )}`;
        }
        const sent = await authenticated.request(
          `/api/v1/agents/${encodeURIComponent(session.conversationId)}/messages`,
          { method: "POST", headers, body: JSON.stringify({ content: "hello" }) },
        );
        expect(sent.status).toBe(200);
        const spans = exporter
          .getFinishedSpans()
          .filter((span) => span.name === "message_received");
        expect(spans).toHaveLength(1);
        // The caller's ambient default org is not the tenant the turn runs in.
        expect(spans[0]?.attributes["lobu.org_id"]).toBe(AGENT_ORG);
        expect(spans[0]?.attributes["user.id"]).toBe(
          caller === "worker token" ? undefined : MEMBER_ID,
        );
      } finally {
        await shutdownTracing();
      }
    });
  }

  // `executionTarget` is no longer part of the create contract. The route
  // validator strips undeclared keys (Value.Clean), so an older client that
  // still sends one gets an ordinary cloud session: nothing is stored, echoed,
  // or enqueued with device placement, not even from a transcript header an
  // earlier device turn left behind.
  test("a stale executionTarget is ignored and every turn runs on the cloud agent", async () => {
    const sql = getDb();
    const enqueuedMessages: Array<Record<string, unknown>> = [];
    const queueProducer = {
      enqueueMessage: async (payload: Record<string, unknown>) => {
        enqueuedMessages.push(payload);
        return "cloud-chat-job";
      },
    } as never;
    const [memberDevice] = await sql<{ id: string }>`
      INSERT INTO device_workers (
        user_id, worker_id, platform, capabilities, label, organization_id, agent_kinds
      ) VALUES (
        ${MEMBER_ID}, 'member-stale-target', 'macos', ${sql.json(["automations.execute"])},
        'Member Mac', ${AGENT_ORG}, '{pi}'::text[]
      )
      RETURNING id
    `;
    if (!memberDevice) throw new Error("Failed to seed device");

    setAuthProvider(() => sessionFor(MEMBER_ID));
    const { app, sessions } = makeApp(
      userAgentsStore,
      agentMetadataStore,
      CALLER_DEFAULT_ORG,
      makeSessionManager(),
      queueProducer,
    );
    const staleTarget = {
      kind: "device",
      deviceWorkerId: memberDevice.id,
      agentKind: "pi",
    };

    const created = await postCreate(
      app,
      { thread: "stale-target-thread", executionTarget: staleTarget },
      { "x-lobu-org": AGENT_ORG },
    );
    expect(created.status).toBe(201);
    expect(await created.json()).not.toHaveProperty("executionTarget");
    expect(sessions.getStored()).not.toHaveProperty("executionTarget");

    const conversationId = sessions.getStored()?.conversationId;
    if (!conversationId) throw new Error("Missing chat session");
    const sent = await app.request(
      `/api/v1/agents/${encodeURIComponent(conversationId)}/messages`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-lobu-org": AGENT_ORG,
        },
        body: JSON.stringify({ content: "Answer in the cloud" }),
      },
    );
    expect(sent.status).toBe(200);
    expect(enqueuedMessages).toHaveLength(1);
    expect(enqueuedMessages[0]).toMatchObject({
      conversationId,
      messageText: "Answer in the cloud",
    });
    expect(enqueuedMessages[0]).not.toHaveProperty("executionTarget");

    // A transcript header written by an earlier device turn no longer pins
    // the conversation once its session expires.
    const [historyRun] = await sql<{ id: number }>`
      INSERT INTO runs (
        organization_id, run_type, queue_name, status, run_at, action_input
      ) VALUES (
        ${AGENT_ORG}, 'chat_message', 'messages', 'completed', now(), ${sql.json({})}
      )
      RETURNING id
    `;
    const snapshot = `${JSON.stringify({
      type: "session",
      version: 3,
      id: `device-chat-${conversationId}`,
      timestamp: new Date().toISOString(),
      cwd: "/device",
      executionTarget: staleTarget,
    })}\n`;
    await sql`
      INSERT INTO agent_transcript_snapshot (
        organization_id, agent_id, conversation_id, run_id,
        snapshot_jsonl, byte_size, terminal_status
      ) VALUES (
        ${AGENT_ORG}, ${AGENT_ID}, ${conversationId}, ${historyRun.id},
        ${snapshot}, ${Buffer.byteLength(snapshot)}, 'completed'
      )
    `;
    sessions.store.clear();
    const recovered = await postCreate(
      app,
      { thread: "stale-target-thread" },
      { "x-lobu-org": AGENT_ORG },
    );
    expect(recovered.status).toBe(201);
    expect(await recovered.json()).not.toHaveProperty("executionTarget");
    expect(sessions.getStored()).not.toHaveProperty("executionTarget");
  });

  test("the same agent id remains isolated across organizations", async () => {
    setAuthProvider(() => sessionFor(MEMBER_ID));
    const shared = makeSessionManager();
    const { app } = makeApp(
      userAgentsStore,
      agentMetadataStore,
      CALLER_DEFAULT_ORG,
      shared
    );

    const inAgentOrg = await postCreate(
      app,
      { thread: "same-thread" },
      { "x-lobu-org": AGENT_ORG }
    );
    const inOutsiderOrg = await postCreate(
      app,
      { thread: "same-thread" },
      { "x-lobu-org": OUTSIDER_ORG }
    );

    expect(inAgentOrg.status).toBe(201);
    expect(inOutsiderOrg.status).toBe(201);
    const agentOrgKey = buildApiConversationId({
      agentId: AGENT_ID,
      userId: MEMBER_ID,
      organizationId: AGENT_ORG,
      threadId: "same-thread",
    });
    const outsiderOrgKey = buildApiConversationId({
      agentId: AGENT_ID,
      userId: MEMBER_ID,
      organizationId: OUTSIDER_ORG,
      threadId: "same-thread",
    });
    expect(((await inAgentOrg.json()) as { agentId: string }).agentId).toBe(
      agentOrgKey
    );
    expect(((await inOutsiderOrg.json()) as { agentId: string }).agentId).toBe(
      outsiderOrgKey
    );
    expect(shared.store.get(agentOrgKey)?.organizationId).toBe(AGENT_ORG);
    expect(shared.store.get(outsiderOrgKey)?.organizationId).toBe(OUTSIDER_ORG);
    expect(shared.store.size).toBe(2);
  });

  // Agent ownership (`agent_users`) authorizes chat without workspace
  // membership, and every direct-API turn is auto-injected with a workspace
  // attention digest. That digest must be read as the CALLER may see the
  // agent's org: runs on a private connection reach only the person who made
  // it. Another member, and an owner who is not a member, never see its name
  // or error snippet.
  for (const reader of [
    { caller: "connection creator", userId: ADMIN_ID, seesPrivate: true },
    { caller: "member", userId: MEMBER_ID, seesPrivate: false },
    { caller: "non-member agent owner", userId: "user-nonmember-owner-attention", seesPrivate: false },
  ] as const) {
    test(`attention digest honors private connections (${reader.caller})`, async () => {
      const sql = getDb();
      await orgContext.run({ organizationId: AGENT_ORG }, () =>
        userAgentsStore.addAgent("external", "user-nonmember-owner-attention", AGENT_ID)
      );
      for (const conn of [
        { slug: "attention-private", name: "Admin Private Inbox", visibility: "private", error: "private-error-snippet" },
        { slug: "attention-shared", name: "Shared Tracker", visibility: "org", error: "shared-error-snippet" },
      ]) {
        const [row] = await sql<{ id: number }>`
          INSERT INTO connections (organization_id, connector_key, slug, display_name, status, config, visibility, created_by)
          VALUES (${AGENT_ORG}, 'github', ${conn.slug}, ${conn.name}, 'active', ${sql.json({})}, ${conn.visibility}, ${ADMIN_ID})
          RETURNING id
        `;
        await sql`
          INSERT INTO runs (organization_id, run_type, connection_id, connector_key, status, error_message)
          VALUES (${AGENT_ORG}, 'sync', ${row?.id}, 'github', 'failed', ${conn.error})
        `;
      }
      const enqueued: Array<Record<string, unknown>> = [];
      setAuthProvider(() => sessionFor(reader.userId));
      const { app, sessions } = makeApp(
        userAgentsStore,
        agentMetadataStore,
        CALLER_DEFAULT_ORG,
        makeSessionManager(),
        {
          enqueueMessage: async (payload: Record<string, unknown>) => {
            enqueued.push(payload);
            return "attention-job";
          },
        } as never,
      );
      const created = await postCreate(app, { thread: "attention" }, { "x-lobu-org": AGENT_ORG });
      expect(created.status).toBe(201);
      const session = sessions.getStored();
      expect(session?.organizationId).toBe(AGENT_ORG);
      if (!session) throw new Error("Missing attention session");

      const sent = await app.request(
        `/api/v1/agents/${encodeURIComponent(session.conversationId)}/messages`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-lobu-org": AGENT_ORG },
          body: JSON.stringify({ content: "What needs attention?" }),
        },
      );
      expect(sent.status).toBe(200);
      expect(enqueued).toHaveLength(1);
      const digest = String(enqueued[0]?.ephemeralContext ?? "");
      expect(digest).toContain("Shared Tracker");
      expect(digest).toContain("shared-error-snippet");
      if (reader.seesPrivate) {
        expect(digest).toContain("Admin Private Inbox");
        expect(digest).toContain("private-error-snippet");
      } else {
        expect(digest).not.toContain("Admin Private Inbox");
        expect(digest).not.toContain("private-error-snippet");
      }
    });
  }

  test("the agent's owner is still authorized (regression)", async () => {
    setAuthProvider(() => sessionFor(AGENT_OWNER_ID));
    const { app, sessions } = makeApp(
      userAgentsStore,
      agentMetadataStore,
      CALLER_DEFAULT_ORG
    );

    const res = await postCreate(app, { thread: "owner-thread" });

    expect(res.status).toBe(201);
    expect(sessions.getStored()?.organizationId).toBe(AGENT_ORG);
    expect(sessions.getStored()?.createdByUserId).toBe(AGENT_OWNER_ID);
  });

  test("a member is denied without a workspace selector — no proven org", async () => {
    // No `x-lobu-org` and no Bearer: nothing authoritative names the org the
    // membership would be checked against, and the ambient default org is the
    // caller's own, not the agent's. Declining is the only tenant-safe answer.
    setAuthProvider(() => sessionFor(MEMBER_ID));
    const { app, sessions } = makeApp(
      userAgentsStore,
      agentMetadataStore,
      CALLER_DEFAULT_ORG
    );

    const res = await postCreate(app, { thread: "no-workspace" });

    expect(res.status).toBe(403);
    expect(sessions.getStored()).toBeNull();
  });

  test("a Bearer request cannot borrow a settings cookie's membership", async () => {
    setAuthProvider(() => sessionFor(MEMBER_ID));
    const { app, sessions } = makeApp(
      userAgentsStore,
      agentMetadataStore,
      AGENT_ORG
    );

    const res = await postCreate(
      app,
      { thread: "mixed-auth" },
      {
        "x-lobu-org": AGENT_ORG,
        Authorization: "Bearer pat-or-oauth-token",
      }
    );

    expect(res.status).toBe(403);
    expect(sessions.store.size).toBe(0);
  });

  test("a non-member naming the workspace is still denied", async () => {
    setAuthProvider(() => sessionFor(OUTSIDER_ID));
    const { app, sessions } = makeApp(
      userAgentsStore,
      agentMetadataStore,
      OUTSIDER_ORG
    );

    const res = await postCreate(
      app,
      { thread: "outsider-thread" },
      { "x-lobu-org": AGENT_ORG }
    );

    expect(res.status).toBe(403);
    expect(sessions.getStored()).toBeNull();
  });

  test("a member is denied an agent id that does not exist in the named workspace", async () => {
    // Membership alone must not authorize: the same agent id string can exist
    // in every org, so the row has to be pinned to the named workspace.
    setAuthProvider(() => sessionFor(MEMBER_ID));
    const { app } = makeApp(
      userAgentsStore,
      agentMetadataStore,
      CALLER_DEFAULT_ORG
    );

    const res = await app.request("/api/v1/agents", {
      method: "POST",
      headers: { "content-type": "application/json", "x-lobu-org": AGENT_ORG },
      body: JSON.stringify({ agentId: "not-in-this-org", thread: "t" }),
    });

    expect(res.status).toBe(403);
  });

  test("a member may drive their OWN session but not another member's", async () => {
    const shared = makeSessionManager();

    // The agent's owner opens a conversation.
    setAuthProvider(() => sessionFor(AGENT_OWNER_ID));
    const owner = makeApp(
      userAgentsStore,
      agentMetadataStore,
      CALLER_DEFAULT_ORG,
      shared
    );
    const ownerCreate = await postCreate(owner.app, { thread: "owners-own" });
    expect(ownerCreate.status).toBe(201);
    const ownerKey = ((await ownerCreate.json()) as { agentId: string }).agentId;

    // The member opens their own conversation with the same agent.
    setAuthProvider(() => sessionFor(MEMBER_ID));
    const member = makeApp(
      userAgentsStore,
      agentMetadataStore,
      CALLER_DEFAULT_ORG,
      shared
    );
    const memberCreate = await postCreate(
      member.app,
      { thread: "members-own" },
      { "x-lobu-org": AGENT_ORG }
    );
    expect(memberCreate.status).toBe(201);
    const memberKey = ((await memberCreate.json()) as { agentId: string })
      .agentId;

    // Their own session: fine.
    expect((await getStatus(member.app, memberKey)).status).toBe(200);

    // The owner's session: denied, even though the member may use the agent.
    expect((await getStatus(member.app, ownerKey)).status).toBe(403);
    expect((await deleteSession(member.app, ownerKey)).status).toBe(403);
    // …and the denial did not delete it.
    expect(shared.store.has(ownerKey)).toBe(true);
  });

  test("a member cannot hijack another member's thread by naming their userId", async () => {
    // `conversationId` is `agentId_userId_org_thread` and the `userId` half
    // comes from the request body, so the session key is forgeable. The
    // createdBy check is what stops a resume (which hands back a worker token
    // scoped to that conversation) and a `forceNew` clobber.
    const shared = makeSessionManager();

    setAuthProvider(() => sessionFor(AGENT_OWNER_ID));
    const owner = makeApp(
      userAgentsStore,
      agentMetadataStore,
      CALLER_DEFAULT_ORG,
      shared
    );
    expect(
      (await postCreate(owner.app, { thread: "shared-thread" })).status
    ).toBe(201);

    setAuthProvider(() => sessionFor(MEMBER_ID));
    const member = makeApp(
      userAgentsStore,
      agentMetadataStore,
      CALLER_DEFAULT_ORG,
      shared
    );
    const resume = await postCreate(
      member.app,
      { userId: AGENT_OWNER_ID, thread: "shared-thread" },
      { "x-lobu-org": AGENT_ORG }
    );
    expect(resume.status).toBe(403);

    const clobber = await postCreate(
      member.app,
      { userId: AGENT_OWNER_ID, thread: "shared-thread", forceNew: true },
      { "x-lobu-org": AGENT_ORG }
    );
    expect(clobber.status).toBe(403);
    const ownerKey = buildApiConversationId({
      agentId: AGENT_ID,
      userId: AGENT_OWNER_ID,
      organizationId: AGENT_ORG,
      threadId: "shared-thread",
    });
    // The owner's exact session is untouched.
    expect(shared.store.get(ownerKey)?.createdByUserId).toBe(AGENT_OWNER_ID);
  });

  test("a member cannot resume or replace an unstamped legacy session", async () => {
    const shared = makeSessionManager();
    const legacyKey = buildApiConversationId({
      agentId: AGENT_ID,
      userId: AGENT_OWNER_ID,
      organizationId: AGENT_ORG,
      threadId: "legacy-thread",
    });
    const legacySession: ThreadSession = {
      conversationId: legacyKey,
      channelId: `api_${AGENT_OWNER_ID}`,
      userId: AGENT_OWNER_ID,
      threadCreator: AGENT_OWNER_ID,
      lastActivity: 123,
      createdAt: 100,
      status: "active",
      agentId: AGENT_ID,
      organizationId: AGENT_ORG,
    };
    shared.store.set(legacyKey, legacySession);

    setAuthProvider(() => sessionFor(MEMBER_ID));
    const member = makeApp(
      userAgentsStore,
      agentMetadataStore,
      CALLER_DEFAULT_ORG,
      shared
    );
    const body = { userId: AGENT_OWNER_ID, thread: "legacy-thread" };

    expect(
      (await postCreate(member.app, body, { "x-lobu-org": AGENT_ORG })).status
    ).toBe(403);
    expect(
      (
        await postCreate(
          member.app,
          { ...body, forceNew: true },
          { "x-lobu-org": AGENT_ORG }
        )
      ).status
    ).toBe(403);
    expect(shared.store.get(legacyKey)).toBe(legacySession);
    expect(shared.store.size).toBe(1);
  });

  test("an org admin keeps oversight of a member's session", async () => {
    const sql = getDb();
    const shared = makeSessionManager();

    setAuthProvider(() => sessionFor(MEMBER_ID));
    const member = makeApp(
      userAgentsStore,
      agentMetadataStore,
      CALLER_DEFAULT_ORG,
      shared
    );
    const created = await postCreate(
      member.app,
      { thread: "member-thread" },
      { "x-lobu-org": AGENT_ORG }
    );
    expect(created.status).toBe(201);
    const memberKey = ((await created.json()) as { agentId: string }).agentId;

    setAuthProvider(() => sessionFor(ADMIN_ID));
    const admin = makeApp(
      userAgentsStore,
      agentMetadataStore,
      CALLER_DEFAULT_ORG,
      shared
    );

    expect((await getStatus(admin.app, memberKey)).status).toBe(200);
    const resumed = await postCreate(
      admin.app,
      { userId: MEMBER_ID, thread: "member-thread" },
      { "x-lobu-org": AGENT_ORG }
    );
    expect(resumed.status).toBe(201);
    expect(((await resumed.json()) as { agentId: string }).agentId).toBe(
      memberKey
    );
  });
});
