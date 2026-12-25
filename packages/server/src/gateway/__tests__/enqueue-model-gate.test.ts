/**
 * #1 (round-3): the exact-model allow-list must be enforced at ENQUEUE time, on
 * the payload the turn reads verbatim.
 *
 * This drives `handleMessage` with a capturing `recordRunInput` and a manager
 * exposing a model policy, and asserts the journaled model was gated to the
 * agent's allow-list. Which listed ref is routable is `model-selection.test.ts`.
 */

import { describe, expect, mock, test } from "bun:test";
import type { MessagePayload } from "@lobu/core";
import type { IMessageQueue } from "../infrastructure/queue/index.js";
import type {
  DeploymentManager,
} from "../orchestration/deployment-manager.js";
import { enforceModelAllowList } from "../auth/settings/model-selection.js";
import { generateDeploymentName } from "../orchestration/deployment-manager.js";
import { MessageConsumer } from "../orchestration/message-consumer.js";
import { TestMessageConsumer } from "./helpers/test-message-consumer.js";

// The deployment names the consumer derives for makePayload()'s routing keys.
const DEPLOYMENT_NAME = generateDeploymentName({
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

/**
 * Captures the payload the gate produced. The gate mutates it in place, and
 * `recordRunInput` is the first injectable seam to observe it afterwards.
 */
function makeCapturingQueue(): {
  queue: IMessageQueue;
  sends: Array<{ name: string; data: MessagePayload }>;
  recordInput: (payload: MessagePayload, deploymentName: string) => Promise<void>;
} {
  const sends: Array<{ name: string; data: MessagePayload }> = [];
  const recordInput = async (payload: MessagePayload, deploymentName: string) => {
    if (!payload.organizationId || typeof payload.runId !== "number") {
      throw new Error("Durable agent input requires organizationId and runId");
    }
    // Snapshot agentOptions: the payload object is reused downstream, and the
    // assertions are about what the gate had decided at THIS moment. `name`
    // carries the deployment the input was journaled under, which is how
    // per-agent isolation is observable now that there is no per-agent queue.
    sends.push({
      name: deploymentName,
      data: { ...payload, agentOptions: { ...payload.agentOptions } } as MessagePayload,
    });
  };
  const queue = {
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
  return { queue, sends, recordInput };
}

type ResolveDispatchModel = (
  agentId: string,
  organizationId: string | undefined,
  requested: string | undefined
) => Promise<unknown>;

/** The two manager members `MessageConsumer` reads; no resolver = no catalog. */
function makeManager(
  resolveDispatchModel?: ResolveDispatchModel
): DeploymentManager {
  return {
    syncNetworkConfigGrants: mock(async () => {}),
    getProviderCatalogService: () =>
      resolveDispatchModel && { resolveDispatchModel },
  } as unknown as DeploymentManager;
}

/**
 * Mirrors the real resolver with every listed ref routable, so a replacement
 * picks the first listed real model.
 */
function allowing(allowedRefs: string[] | null): ResolveDispatchModel {
  return async (_agentId, _organizationId, requested) => ({
    ...enforceModelAllowList(requested, allowedRefs, () => true),
    modules: [],
    allowedRefs,
  });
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

const recordValidInput = mock(async (payload: MessagePayload) => {
  if (!payload.organizationId || typeof payload.runId !== "number") {
    throw new Error("Durable agent input requires organizationId and runId");
  }
});

async function drive(
  consumer: MessageConsumer,
  model: string | undefined
): Promise<void> {
  // The gate under test runs BEFORE the turn is produced, and the producer
  // needs Postgres. These tests deliberately have no database, so swallow the
  // failure that follows the gate: what is asserted is the payload the gate
  // had already mutated and the queue had already captured. Letting it
  // propagate would fail every case for a reason that is not the gate.
  await (
    consumer as unknown as { handleMessage: (job: unknown) => Promise<void> }
  )
    .handleMessage({ id: "1", data: makePayload(model) })
    .catch(() => {});
}

describe("#1: exact-model gate enforced at ENQUEUE time", () => {
  test("a disallowed model is gated BEFORE the payload is persisted", async () => {
    const { queue, sends, recordInput } = makeCapturingQueue();
    // agent.models = ["openai/gpt-5"]; the request asks for openai/gpt-4o.
    const consumer = new TestMessageConsumer(
      makeManager(allowing(["openai/gpt-5"])),
      queue,
      recordInput
    );

    await drive(consumer, "openai/gpt-4o");

    // The PERSISTED payload's model was gated to the listed ref — not gpt-4o.
    expect(sends).toHaveLength(1);
    expect(sends[0]?.data.agentOptions?.model).toBe("openai/gpt-5");
    expect(sends[0]?.data.agentOptions?.model).not.toBe("openai/gpt-4o");
  });

  test("every dispatch reconciles egress grants", async () => {
    // The HTTP proxy reads grants written by this dispatch-time sync. Keep the
    // unconditional call so config changes reach every turn.
    const { queue, recordInput } = makeCapturingQueue();
    const manager = makeManager(allowing(["openai/gpt-5"]));
    const consumer = new TestMessageConsumer(manager, queue, recordInput);

    await drive(consumer, "openai/gpt-5");

    const sync = (manager as unknown as {
      syncNetworkConfigGrants: { mock: { calls: unknown[][] } };
    }).syncNetworkConfigGrants;
    expect(sync.mock.calls.length).toBeGreaterThan(0);
  });

  test("an in-list model passes through unchanged", async () => {
    const { queue, sends, recordInput } = makeCapturingQueue();
    const consumer = new TestMessageConsumer(
      makeManager(allowing(["openai/gpt-5", "claude/claude-sonnet-5"])),
      queue,
      recordInput
    );

    await drive(consumer, "claude/claude-sonnet-5");

    expect(sends[0]?.data.agentOptions?.model).toBe("claude/claude-sonnet-5");
  });

  test("allow-all (null policy) leaves the requested model unchanged", async () => {
    const { queue, sends, recordInput } = makeCapturingQueue();
    const consumer = new TestMessageConsumer(
      makeManager(allowing(null)),
      queue,
      recordInput
    );

    await drive(consumer, "anything/goes");

    expect(sends[0]?.data.agentOptions?.model).toBe("anything/goes");
  });

  test("a sentinel-only policy drops the model (fails closed) before persistence", async () => {
    const { queue, sends, recordInput } = makeCapturingQueue();
    const consumer = new TestMessageConsumer(
      makeManager(allowing(["chatgpt/__unresolved__"])),
      queue,
      recordInput
    );

    await drive(consumer, "chatgpt/gpt-4o");

    // The disallowed model was dropped; no sentinel/real model reaches the queue.
    expect(sends).toHaveLength(1);
    expect(sends[0]?.data.agentOptions?.model).toBeUndefined();
  });

  test("#1 FAIL CLOSED: a policy-lookup ERROR drops the requested model", async () => {
    const { queue, sends, recordInput } = makeCapturingQueue();
    // The disallowed model MUST NOT survive on the persisted payload: nothing
    // re-gates it later.
    const consumer = new TestMessageConsumer(
      makeManager(async () => {
        throw new Error("db down");
      }),
      queue,
      recordInput
    );

    await drive(consumer, "openai/forbidden");

    expect(sends).toHaveLength(1);
    expect(sends[0]?.data.agentOptions?.model).toBeUndefined();
  });

  test("#2 CROSS-TENANT GUARD: a payload with NO organizationId is rejected before enqueue", async () => {
    const { queue, sends, recordInput } = makeCapturingQueue();
    const consumer = new TestMessageConsumer(
      makeManager(allowing(["openai/gpt-5"])),
      queue,
      recordInput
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
    expect(sends).toHaveLength(0);
  });

  test("a payload with no agentId is rejected before enqueue", async () => {
    const { queue, sends, recordInput } = makeCapturingQueue();
    const consumer = new TestMessageConsumer(
      makeManager(allowing(["openai/gpt-5"])),
      queue,
      recordInput
    );

    const payload = makePayload("openai/gpt-4o");
    delete (payload as { agentId?: string }).agentId;
    const dispatch = (
      consumer as unknown as { handleMessage: (job: unknown) => Promise<void> }
    ).handleMessage({ id: "1", data: payload });

    await expect(dispatch).rejects.toThrow(
      "agentId is required for message routing"
    );
    expect(sends).toHaveLength(0);
  });

  test("the same channel thread routes different agents to different worker queues", async () => {
    const { queue, sends, recordInput } = makeCapturingQueue();
    const consumer = new TestMessageConsumer(
      makeManager(allowing(null)),
      queue,
      recordInput
    );
    const handleMessage = (
      consumer as unknown as { handleMessage: (job: unknown) => Promise<void> }
    ).handleMessage.bind(consumer);

    // The producer needs Postgres; the isolation under test is decided before
    // it runs (see `drive`).
    await handleMessage({ id: "1", data: makePayload(undefined) }).catch(() => {});
    await handleMessage({
      id: "2",
      data: { ...makePayload(undefined), messageId: "msg-2", agentId: "agent-2" },
    }).catch(() => {});

    // Two agents in ONE channel thread stay separated. The subprocess lane
    // expressed that as two `thread_message_*` queues; the isolate lane
    // journals each under its own deployment, which is the same isolation
    // keyed the same way (org, agent, user, platform, channel, conversation).
    expect(sends.map(({ name }) => name)).toEqual([
      DEPLOYMENT_NAME,
      SECOND_AGENT_DEPLOYMENT_NAME,
    ]);
    expect(sends[0]?.name).not.toBe(sends[1]?.name);
  });

  test("R5 #3: an UNWIRED ProviderCatalogService drops the requested model (fail closed)", async () => {
    const { queue, sends, recordInput } = makeCapturingQueue();
    // The catalog isn't injected yet (startup / a persisted job drained before
    // wiring). The unvalidated model MUST NOT survive.
    const consumer = new TestMessageConsumer(
      makeManager(),
      queue,
      recordInput
    );

    await drive(consumer, "openai/forbidden");

    expect(sends).toHaveLength(1);
    expect(sends[0]?.data.agentOptions?.model).toBeUndefined();
  });
});
