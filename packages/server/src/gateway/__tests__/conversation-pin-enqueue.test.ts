/**
 * Conversation sandbox pins are a dispatch boundary: a remote runtime trusts
 * the turn's signed token and does not resolve the conversation realm again.
 * A resolver error must therefore retry the durable message before any turn is
 * produced. A successful resolution hands the immutable provider + sandbox pin
 * to the producer, which signs it into that token (`mintTurnToken`).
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
import { ErrorCode, type MessagePayload } from "@lobu/core";
import type { AgentRuntimeSelection } from "../../lobu/stores/sandbox-store.js";
import type { IMessageQueue } from "../infrastructure/queue/index.js";
import * as producer from "../orchestration/agent-turn-producer.js";
import type { DeploymentManager } from "../orchestration/deployment-manager.js";
import { TestMessageConsumer } from "./helpers/test-message-consumer.js";

// The producer needs Postgres; stand in for it and keep the pin it is handed.
const turnPins: Array<AgentRuntimeSelection | undefined> = [];
const enqueueTurn = spyOn(producer, "enqueueAgentTurn").mockImplementation(
  async (_data, deps) => {
    turnPins.push(deps.runtime);
    return null;
  },
);
const resolveRuntimeSelection = mock(
  async (): Promise<AgentRuntimeSelection> => ({}),
);

class PinTestMessageConsumer extends TestMessageConsumer {
  protected resolveRuntimeSelection(): Promise<AgentRuntimeSelection> {
    return resolveRuntimeSelection();
  }
}

function payload(): MessagePayload {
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
  } as MessagePayload;
}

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

function makeDeploymentManager(): DeploymentManager {
  return {
    syncNetworkConfigGrants: mock(async () => {}),
    getProviderCatalogService: () => undefined,
  } as unknown as DeploymentManager;
}

async function handle(
  consumer: PinTestMessageConsumer,
  data: MessagePayload,
): Promise<void> {
  await (
    consumer as unknown as {
      handleMessage: (job: unknown) => Promise<void>;
    }
  ).handleMessage({ id: "1", data });
}

beforeEach(() => {
  resolveRuntimeSelection.mockReset();
  turnPins.length = 0;
});

afterAll(() => {
  enqueueTurn.mockRestore();
});

describe("conversation pin at the message-consumer chokepoint", () => {
  const consumer = () =>
    new PinTestMessageConsumer(makeDeploymentManager(), makeQueue());

  test("resolver failure retries before any turn is produced", async () => {
    resolveRuntimeSelection.mockRejectedValue(
      new Error("pin database unavailable"),
    );

    await expect(handle(consumer(), payload())).rejects.toMatchObject({
      code: ErrorCode.QUEUE_JOB_PROCESSING_FAILED,
      shouldRetry: true,
    });
    expect(turnPins).toHaveLength(0);
  });

  test("the resolved realm reaches the turn", async () => {
    resolveRuntimeSelection.mockResolvedValue({
      runtimeProviderId: "vercel",
      sandboxId: "sbx-pinned",
    });

    await handle(consumer(), payload());

    expect(turnPins).toEqual([
      { runtimeProviderId: "vercel", sandboxId: "sbx-pinned" },
    ]);
  });

  test("a successful no-realm resolution still produces an unpinned turn", async () => {
    resolveRuntimeSelection.mockResolvedValue({});

    await handle(consumer(), payload());

    expect(turnPins).toEqual([{}]);
  });
});
