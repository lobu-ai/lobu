/**
 * The exact-model allow-list is enforced on the payload model when a message
 * is dispatched. This drives `handleMessage` with a deployment manager
 * exposing a model policy, and asserts the model the turn is enqueued with was
 * gated to the agent's allow-list.
 */

import {
  afterAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import type { MessagePayload } from "@lobu/core";
import type { IMessageQueue } from "../infrastructure/queue/index.js";
import type {
  DeploymentManager,
} from "../orchestration/deployment-manager.js";
import { enforceModelAllowList } from "../auth/settings/model-selection.js";
import { generateDeploymentName } from "../orchestration/deployment-manager.js";
import * as producer from "../orchestration/agent-turn-producer.js";
import type { MessageConsumer } from "../orchestration/message-consumer.js";
import { TestMessageConsumer } from "./helpers/test-message-consumer.js";

// The producer needs Postgres. Stand in for it, and snapshot the payload it is
// handed: that is the model the turn would run on.
const turns: MessagePayload[] = [];
const enqueueTurn = spyOn(producer, "enqueueAgentTurn").mockImplementation(
  async (data) => {
    turns.push({ ...data, agentOptions: { ...data.agentOptions } });
    return null;
  }
);
beforeEach(() => {
  turns.length = 0;
});
afterAll(() => {
  enqueueTurn.mockRestore();
});

// The deployment names the consumer derives for makePayload()'s routing keys.
const FIRST_AGENT_DEPLOYMENT_NAME = generateDeploymentName({
  userId: "user-1",
  platform: "slack",
  channelId: "chan-1",
  conversationId: "conv-1",
  agentId: "agent-1",
  organizationId: "org-1",
});
const SECOND_AGENT_DEPLOYMENT_NAME = generateDeploymentName({
  userId: "user-1",
  platform: "slack",
  channelId: "chan-1",
  conversationId: "conv-1",
  agentId: "agent-2",
  organizationId: "org-1",
});

process.env.ENCRYPTION_KEY ||=
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function makeQueue(): IMessageQueue {
  return {
    start: mock(async () => {}),
    stop: mock(async () => {}),
    createQueue: mock(async () => {}),
    send: mock(async () => "job-1"),
    work: mock(async () => {}),
    pauseWorker: mock(async () => {}),
    resumeWorker: mock(async () => {}),
    getQueueStats: mock(async () => ({
      waiting: 0,
      active: 0,
      completed: 0,
      failed: 0,
    })),
    isHealthy: mock(() => true),
  } as unknown as IMessageQueue;
}

/** A deployment manager exposing a model policy. */
function makePolicyDeploymentManager(
  allowedRefs: string[] | null
): DeploymentManager {
  return {
    syncNetworkConfigGrants: mock(async () => {}),
    getProviderCatalogService: () => ({
      // Mirror the real resolveDispatchModel: gate + (here) treat every listed
      // ref as routable, so replacement picks the first listed real model.
      resolveDispatchModel: async (
        _agentId: string,
        _org: string | undefined,
        requested: string | undefined
      ) => {
        const gate = enforceModelAllowList(requested, allowedRefs, () => true);
        return { ...gate, modules: [], allowedRefs };
      },
    }),
  } as unknown as DeploymentManager;
}

/** Deployment manager with NO ProviderCatalogService wired — for R5 #3. */
function makeUnwiredCatalogDeploymentManager(): DeploymentManager {
  return {
    syncNetworkConfigGrants: mock(async () => {}),
    getProviderCatalogService: () => undefined,
  } as unknown as DeploymentManager;
}

/** Deployment manager whose policy lookup THROWS — for the #1 fail-closed test. */
function makeThrowingDeploymentManager(): DeploymentManager {
  return {
    syncNetworkConfigGrants: mock(async () => {}),
    getProviderCatalogService: () => ({
      resolveDispatchModel: async () => {
        throw new Error("db down");
      },
    }),
  } as unknown as DeploymentManager;
}

/**
 * Deployment manager whose resolveDispatchModel applies routability: only the
 * refs in `routable` are considered routable. Mirrors the real resolver's
 * "first non-sentinel AND routable" replacement — for the #4 test.
 */
function makeRoutableDeploymentManager(
  allowedRefs: string[] | null,
  routable: Set<string>
): DeploymentManager {
  return {
    syncNetworkConfigGrants: mock(async () => {}),
    getProviderCatalogService: () => ({
      resolveDispatchModel: async (
        _agentId: string,
        _org: string | undefined,
        requested: string | undefined
      ) => {
        const gate = enforceModelAllowList(requested, allowedRefs, (r) =>
          routable.has(r)
        );
        return { ...gate, modules: [], allowedRefs };
      },
    }),
  } as unknown as DeploymentManager;
}

function makePayload(model: string | undefined): MessagePayload {
  return {
    messageId: "msg-1",
    userId: "user-1",
    channelId: "chan-1",
    conversationId: "conv-1",
    platform: "slack",
    organizationId: "org-1",
    agentId: "agent-1",
    messageText: "hi",
    platformMetadata: {},
    agentOptions: model ? { model } : {},
  } as unknown as MessagePayload;
}

async function drive(
  consumer: MessageConsumer,
  model: string | undefined
): Promise<void> {
  await (
    consumer as unknown as { handleMessage: (job: unknown) => Promise<void> }
  ).handleMessage({ id: "1", data: makePayload(model) });
}

describe("#1: exact-model gate enforced at ENQUEUE time", () => {
  test("a disallowed model is gated BEFORE the payload is persisted", async () => {
    // agent.models = ["openai/gpt-5"]; the request asks for openai/gpt-4o.
    const consumer = new TestMessageConsumer(
      makePolicyDeploymentManager(["openai/gpt-5"]),
      makeQueue()
    );

    await drive(consumer, "openai/gpt-4o");

    // The PERSISTED payload's model was gated to the listed ref — not gpt-4o.
    expect(turns).toHaveLength(1);
    expect(turns[0]?.agentOptions?.model).toBe("openai/gpt-5");
    expect(turns[0]?.agentOptions?.model).not.toBe("openai/gpt-4o");
  });

  test("every dispatch reconciles egress grants", async () => {
    // The HTTP proxy reads grants written by this dispatch-time sync. Keep the
    // unconditional call so config changes reach every turn.
    const manager = makePolicyDeploymentManager(["openai/gpt-5"]);
    const consumer = new TestMessageConsumer(manager, makeQueue());

    await drive(consumer, "openai/gpt-5");

    const sync = (manager as unknown as {
      syncNetworkConfigGrants: { mock: { calls: unknown[][] } };
    }).syncNetworkConfigGrants;
    expect(sync.mock.calls.length).toBeGreaterThan(0);
  });

  test("an in-list model passes through unchanged", async () => {
    const consumer = new TestMessageConsumer(
      makePolicyDeploymentManager(["openai/gpt-5", "claude/claude-sonnet-5"]),
      makeQueue()
    );

    await drive(consumer, "claude/claude-sonnet-5");

    expect(turns[0]?.agentOptions?.model).toBe("claude/claude-sonnet-5");
  });

  test("allow-all (null policy) leaves the requested model unchanged", async () => {
    const consumer = new TestMessageConsumer(
      makePolicyDeploymentManager(null),
      makeQueue()
    );

    await drive(consumer, "anything/goes");

    expect(turns[0]?.agentOptions?.model).toBe("anything/goes");
  });

  test("a sentinel-only policy drops the model (fails closed) before persistence", async () => {
    const consumer = new TestMessageConsumer(
      makePolicyDeploymentManager(["chatgpt/__unresolved__"]),
      makeQueue()
    );

    await drive(consumer, "chatgpt/gpt-4o");

    // The disallowed model was dropped; no sentinel/real model reaches the queue.
    expect(turns).toHaveLength(1);
    expect(turns[0]?.agentOptions?.model).toBeUndefined();
  });

  test("#1 FAIL CLOSED: a policy-lookup ERROR drops the requested model", async () => {
    // resolveDispatchModel throws "db down". The disallowed model MUST NOT
    // survive on the persisted payload — nothing re-gates it later.
    const consumer = new TestMessageConsumer(
      makeThrowingDeploymentManager(),
      makeQueue()
    );

    await drive(consumer, "openai/forbidden");

    expect(turns).toHaveLength(1);
    expect(turns[0]?.agentOptions?.model).toBeUndefined();
  });

  test("#2 CROSS-TENANT GUARD: a payload with NO organizationId is rejected before enqueue", async () => {
    const consumer = new TestMessageConsumer(
      makePolicyDeploymentManager(["openai/gpt-5"]),
      makeQueue()
    );

    // No org → the gate must fail closed rather than query the agent id across
    // orgs (a declared agent exists in every org → wrong-tenant policy). Build
    // the payload directly with no organizationId (passing undefined to the
    // helper would trigger its default).
    const payload = makePayload("openai/gpt-4o");
    delete (payload as { organizationId?: string }).organizationId;
    const dispatch = (
      consumer as unknown as { handleMessage: (job: unknown) => Promise<void> }
    ).handleMessage({ id: "1", data: payload });

    await expect(dispatch).rejects.toThrow(
      "organizationId is required for message routing"
    );
    expect(turns).toHaveLength(0);
  });

  test("a payload with no agentId is rejected before enqueue", async () => {
    const consumer = new TestMessageConsumer(
      makePolicyDeploymentManager(["openai/gpt-5"]),
      makeQueue()
    );

    const payload = makePayload("openai/gpt-4o");
    delete (payload as { agentId?: string }).agentId;
    const dispatch = (
      consumer as unknown as { handleMessage: (job: unknown) => Promise<void> }
    ).handleMessage({ id: "1", data: payload });

    await expect(dispatch).rejects.toThrow(
      "agentId is required for message routing"
    );
    expect(turns).toHaveLength(0);
  });

  test("the same channel thread keeps different agents' turns apart", async () => {
    const queue = makeQueue();
    const consumer = new TestMessageConsumer(
      makePolicyDeploymentManager(null),
      queue
    );
    const handleMessage = (
      consumer as unknown as { handleMessage: (job: unknown) => Promise<void> }
    ).handleMessage.bind(consumer);

    await handleMessage({ id: "1", data: makePayload(undefined) });
    await handleMessage({
      id: "2",
      data: { ...makePayload(undefined), messageId: "msg-2", agentId: "agent-2" },
    });

    // Two agents in ONE channel thread stay separated: each turn's liveness
    // marker is armed under its own deployment name, keyed on (org, agent,
    // user, platform, channel, conversation).
    const armed = (
      queue.send as unknown as {
        mock: { calls: Array<[string, { deploymentName: string }]> };
      }
    ).mock.calls.map(([, marker]) => marker.deploymentName);
    expect(armed).toEqual([
      FIRST_AGENT_DEPLOYMENT_NAME,
      SECOND_AGENT_DEPLOYMENT_NAME,
    ]);
    expect(armed[0]).not.toBe(armed[1]);
  });

  test("#4 ROUTABILITY: replacement picks the first non-sentinel ROUTABLE ref, not just non-sentinel", async () => {
    // allow=["xai/grok-4","openai/gpt-5"]; xai UNCREDENTIALED, openai routable.
    // A disallowed request must replace onto openai/gpt-5 (routable), NOT the
    // first non-sentinel xai/grok-4 (which would fail at run).
    const consumer = new TestMessageConsumer(
      makeRoutableDeploymentManager(
        ["xai/grok-4", "openai/gpt-5"],
        new Set(["openai/gpt-5"])
      ),
      makeQueue()
    );

    await drive(consumer, "claude/forbidden");

    expect(turns[0]?.agentOptions?.model).toBe("openai/gpt-5");
    expect(turns[0]?.agentOptions?.model).not.toBe("xai/grok-4");
  });

  test("R5 #3: an UNWIRED ProviderCatalogService drops the requested model (fail closed)", async () => {
    // The catalog isn't injected yet (startup / a persisted job drained before
    // wiring). The unvalidated model MUST NOT survive to the turn.
    const consumer = new TestMessageConsumer(
      makeUnwiredCatalogDeploymentManager(),
      makeQueue()
    );

    await drive(consumer, "openai/forbidden");

    expect(turns).toHaveLength(1);
    expect(turns[0]?.agentOptions?.model).toBeUndefined();
  });
});
