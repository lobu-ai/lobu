/** What the X, LinkedIn and WhatsApp source-chat suites do identically around their own fake tab. */

import { EventEmitter } from "node:events";
import { CommandRegistry, verifyWorkerToken } from "@lobu/core";
import { expect } from "vitest";
import { ChatInstanceManager } from "../../gateway/connections/chat-instance-manager";
import { ChatResponseBridge } from "../../gateway/connections/chat-response-bridge";
import { handleChatSourceIngress } from "../../gateway/connections/chat-source-ingress";
import { connectorTransportPlatforms } from "../../gateway/connections/platforms/index";
import { RunsQueue } from "../../gateway/infrastructure/queue/runs-queue";
import type { QueueJob } from "../../gateway/infrastructure/queue/types";
import { mintTurnToken } from "../../gateway/orchestration/agent-turn-producer";
import { createPostgresAgentConnectionStore } from "../../lobu/stores/postgres-stores";
import { CHAT_SOURCE_INGRESS_QUEUE, type ChatSourceIngressJob } from "../../runs/chat-ingress-jobs";
import { getTestDb } from "./test-db";

type TurnPayload = Record<string, any>;

export const replyTo = (match?: Record<string, unknown>) =>
  ({ output: "reply_to_source", ...(match ? { match } : {}) });

export async function insertSourceAutomation(
  on: { orgId: string; ownerId: string; agentId: string; connectorKey: string; connectionId: number; configuredAt: Date },
  slug: string,
  ...triggers: Array<Record<string, unknown>>
): Promise<number> {
  const sql = getTestDb();
  const [{ id }] = await sql`SELECT nextval('automations_id_seq') AS id`;
  const automationId = Number(id);
  const configuredAt = on.configuredAt.toISOString();
  await sql`INSERT INTO automations (id, organization_id, slug, name, status, created_by, automation_group_id, managed_agent_id, created_at, updated_at, triggers)
    VALUES (${automationId}, ${on.orgId}, ${slug}, ${slug}, 'active', ${on.ownerId}, ${automationId}, ${on.agentId},
      ${configuredAt}::timestamptz, ${configuredAt}::timestamptz,
      ${sql.json(triggers.map((trigger) => ({ kind: "event", connector_key: on.connectorKey, connection_id: on.connectionId,
        event_types: ["message.created"], execution: "turn", active_run: "queue", ...trigger })))})`;
  const [version] = await sql`INSERT INTO automation_versions (automation_id, version, name, prompt, created_by)
    VALUES (${automationId}, 1, ${slug}, 'Answer the sender.', ${on.ownerId}) RETURNING id`;
  await sql`UPDATE automations SET current_version_id = ${version.id} WHERE id = ${automationId}`;
  return automationId;
}

export const sourceIngressJobs = (orgId: string) => getTestDb()`SELECT id, status, attempts FROM runs
  WHERE organization_id = ${orgId} AND queue_name = ${CHAT_SOURCE_INGRESS_QUEUE} ORDER BY id`;

/** Wait until every ingress job is terminal. */
export async function drainSourceIngress(orgId: string): Promise<void> {
  // Not `expect.poll`: under a faked `Date` it advances the clock by its interval
  // each round, which can carry a test over a rate-limit window it froze.
  for (let round = 0; round < 200; round += 1) {
    const open = (await sourceIngressJobs(orgId)).filter((job) => ["pending", "claimed", "running"].includes(job.status));
    if (open.length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("ingress jobs did not settle within 20s");
}

/** Run the ingress queue. `manager` is read per job: a test may replace it mid-run. */
export async function startIngressWorker(manager: () => ChatInstanceManager): Promise<RunsQueue> {
  const queue = new RunsQueue();
  await queue.start();
  await queue.work(CHAT_SOURCE_INGRESS_QUEUE, (job: QueueJob<ChatSourceIngressJob>) =>
    handleChatSourceIngress(manager(), job));
  return queue;
}

/** The agent answers each dispatched turn; its completion is delivered by the chat bridge. */
export async function completeSourceTurns(
  manager: ChatInstanceManager, enqueued: TurnPayload[], text = "Reply from the agent",
): Promise<void> {
  const bridge = new ChatResponseBridge(manager);
  for (const payload of enqueued.splice(0)) {
    await bridge.handleCompletion({
      messageId: payload.messageId,
      channelId: payload.channelId,
      conversationId: payload.conversationId,
      userId: payload.userId,
      teamId: payload.teamId,
      timestamp: Date.now(),
      platform: payload.platform,
      platformMetadata: payload.platformMetadata,
      finalText: text,
    } as any, "session");
  }
}

/**
 * The worker token the producer signs for a dispatched turn, as the message
 * consumer hands it over: a claimed `messages` run, then the real mint.
 */
export async function mintedClaims(payload: TurnPayload) {
  const sql = getTestDb();
  const [input] = await sql`INSERT INTO runs (organization_id, run_type, queue_name, status, action_input)
    VALUES (${payload.organizationId}, 'chat_message', 'messages', 'claimed', ${sql.json(payload)}) RETURNING id`;
  const claims = verifyWorkerToken(await mintTurnToken(payload as any, Number(input.id)));
  expect(claims).toBeTruthy();
  return claims!;
}

/** A chat manager on the stored connections whose queue producer is `enqueue`. */
export function buildSourceChatManager(
  enqueue: (payload: TurnPayload) => void,
  services: Record<string, () => unknown> = {},
): ChatInstanceManager {
  const built = new ChatInstanceManager();
  const interactions = new EventEmitter();
  Object.assign(built as unknown as Record<string, unknown>, {
    connectionStore: createPostgresAgentConnectionStore({ connectorTransportPlatforms: connectorTransportPlatforms() }),
    publicGatewayUrl: services.getPublicGatewayUrl?.() ?? "",
    services: {
      getAppInstallationStore: () => undefined,
      getSecretStore: () => undefined,
      getCommandRegistry: () => new CommandRegistry(),
      getAutomationSubscriptionService: () => undefined,
      getInteractionService: () => interactions,
      getArtifactStore: () => null,
      getPublicGatewayUrl: () => "",
      getQueueProducer: () => ({ enqueueMessage: async (payload: TurnPayload) => enqueue(payload) }),
      getUserAgentsStore: () => undefined,
      getTranscriptionService: () => undefined,
      getAgentSettingsStore: () => undefined,
      getSessionManager: () => undefined,
      ...services,
    },
  });
  return built;
}
