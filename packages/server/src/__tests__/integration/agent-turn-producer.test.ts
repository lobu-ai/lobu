/**
 * The agent-turn producer end to end: a message produces an
 * `agent_turn` run, only a fleet worker that advertises the lane can claim it,
 * and the turn is reported back on the lane's own completion route. This is the
 * seam that makes the isolate turn lane REACHABLE — the executor suite proves
 * the turn runs, this proves a real message reaches it and comes back.
 */
import { getModel } from '@mariozechner/pi-ai';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { createSlackAdapter } from '@chat-adapter/slack';
import { Chat } from 'chat';
import { executeRun, WorkerClient } from '@lobu/connector-worker/daemon';
import type { SyncExecutor } from '@lobu/connector-worker/executor/interface';
import { IsolateExecutor } from '@lobu/connector-worker/executor/isolate';
import {
  AgentTurnPollPayloadSchema,
  PollResponseSchema,
} from '@lobu/core/contracts/worker/protocol';
import { AGENT_ERRORS, AgentErrorCode, flushTracing, initTracing, mintGatewayMcpToken, parseSessionEntries, type MessagePayload, type ThreadResponsePayload, renderBaselineAgentPolicy, shutdownTracing, verifyWorkerToken } from '@lobu/core';
import { FOLLOW_UP_SUGGESTIONS_PROMPT } from '@lobu/core/agent-tooling';
import { Value } from '@sinclair/typebox/value';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { MessageConsumer } from '../../gateway/orchestration/message-consumer';
import { RunsQueue, insertQueueJob } from '../../gateway/infrastructure/queue/runs-queue';
import { resolveRunInitiator } from '../../tools/initiator';
import { UnifiedThreadResponseConsumer } from '../../gateway/platform/unified-thread-consumer';
import { startOtelWorker, startTestCollector, unusedLoopbackPort, type TransportSpan } from '../setup/otel-transport';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as db from '../../db/client';
import { ApiKeyProviderModule } from '../../gateway/auth/api-key-provider-module';
import { __resetModelsDevCacheForTests } from '../../gateway/auth/models-dev';
import { ApiPlatform } from '../../gateway/api/platform';
import type { AuthProfilesManager } from '../../gateway/auth/settings/auth-profiles-manager';
import { ChatGPTOAuthModule } from '../../gateway/auth/chatgpt/chatgpt-oauth-module';
import { ChatResponseBridge } from '../../gateway/connections/chat-response-bridge';
import { createConnectedGatewayStateAdapter } from '../../gateway/connections/state-adapter';
import type { PlatformConnection } from '../../gateway/connections/types';
import { WHATSAPP_WEB_PLATFORM } from '../../gateway/connections/platforms/whatsapp-web-adapter';
import { type AssembledChatBridge, startAssembledChatBridge, waitFor } from '../../gateway/__tests__/helpers/chat-bridge-harness';
import { resetRateLimiterForTests } from '../../utils/rate-limiter';
import { __resetPublicOriginCachesForTests } from '../../utils/public-origin';
import { createTestAutomationSubscription } from '../setup/automation-subscriptions';
import { buildDispatchMessage } from '../../automations/automation';
import { createInteractionRoutes } from '../../gateway/routes/internal/interactions';
import { enqueueAgentTurn,
  cancelAgentTurn,
} from '../../gateway/orchestration/agent-turn-producer';
import { armTurnTimeout, failTurnIfPending, markTurnProviderFailed, sweepExpiredTurns } from '../../gateway/orchestration/turn-liveness';
import { generateDeploymentName } from '../../gateway/orchestration/deployment-identity';
import { intervals } from '../../config/intervals';
import { chatTurnAccessInstructions, chatTurnAccessOf, chatTurnSender, chatTurnSenderContext, chatTurnUnlinkedSenderContext } from '../../gateway/orchestration/chat-turn-actor';
import { decideDeviceAccess } from '../../authz/device-access';
import { runWakeAgentTask, type WakeAgentTaskPayload } from '../../scheduled/jobs';
import { registerScheduledJobsTicker } from '../../scheduled/scheduled-jobs-service';
import { WAKE_AGENT_TASK } from '../../scheduled/task-definitions';
import { TaskScheduler } from '../../scheduled/task-scheduler';
import { ConversationStateStore } from '../../gateway/connections/conversation-state-store';
import { QueueProducer } from '../../gateway/infrastructure/queue/queue-producer';
import { SessionManager, StateAdapterSessionStore } from '../../gateway/services/session-manager';
import { manageSchedules } from '../../tools/admin/manage_schedules';
import { reapStaleRuns } from '../../scheduled/check-stalled-executions';
import { sweepStaleAgentTurnRuns } from '../../worker-api/agent-turn';
import { failClaimedWorkerRun } from '../../worker-api/poll';
import { newGatewayInlineOwner } from '../../runs/run-lease';
import { lockAgentTurnRun } from '../../runs/agent-turn-inputs';
import { Hono } from 'hono';
import { authenticateWorker } from '../../gateway/routes/internal/middleware';
import { McpProxy } from '../../gateway/auth/mcp/proxy';
import { isAuthorizationReadOnlyToolName } from '../../tools/registry';
import { AgentSettingsStore } from '../../gateway/auth/settings/agent-settings-store';
import { createPostgresAgentConfigStore } from '../../lobu/stores/postgres-stores';
import { buildAgentsNamespace } from '../../sandbox/namespaces/agents';
import type { ProviderCatalogService } from '../../gateway/auth/provider-catalog';
import { McpConfigService } from '../../gateway/auth/mcp/config-service';
import type { ModelProviderModule } from '../../gateway/modules/module-system';
import { cleanupTestDatabase, getTestDb } from '../setup/test-db';
import {
  addUserToOrganization,
  createTestAgent,
  createTestConnection,
  createTestConnectorDefinition,
  createTestOrganization,
  createTestPAT,
  createTestUser,
  createTestWorkspaceSkill,
  insertChatConnectionRow,
  linkChatIdentityInGraph,
  seedSystemEntityTypes,
} from '../setup/test-fixtures';
import { post } from '../setup/test-helpers';

const GATEWAY_URL = 'https://gateway.test.invalid/lobu';
// The worker's follow-up chips side call: the turn's transcript plus this
// instruction as the last user message. Mocks scripted per tool step answer it
// separately so the chips call never shifts their script.
const isFollowUpChipsRequest = (body: unknown) =>
  JSON.stringify(body).includes(FOLLOW_UP_SUGGESTIONS_PROMPT.split('\n')[0]!);

const AGENT_ID = 'turn-agent';

/**
 * A provider module shaped like the real Claude one: a Lobu id that differs
 * from its upstream slug, so the model-prefix strip is actually exercised.
 */
function claudeModule(overrides: Partial<ModelProviderModule> = {}): ModelProviderModule {
  return {
    providerId: 'claude',
    sdkCompat: 'anthropic',
    getUpstreamConfig: () => ({
      slug: 'anthropic',
      upstreamBaseUrl: 'https://api.anthropic.com',
      apiKeyHeader: 'x-api-key' as const,
    }),
    getProxyBaseUrlMappings: (
      proxyUrl: string,
      agentId?: string,
      context?: { organizationId?: string; userId?: string }
    ) => ({
      ANTHROPIC_BASE_URL: `${proxyUrl}/anthropic/a/${agentId}/o/${context?.organizationId}${context?.userId ? `/u/${context.userId}` : ""}`,
    }),
    buildCredentialPlaceholder: (_agentId: string, context?: { workerToken?: string }) => context?.workerToken,
    ...overrides,
  } as unknown as ModelProviderModule;
}

/**
 * The base provider module answers the worker token it is handed as the
 * credential — that is what lets one credential serve the proxy and the MCP
 * route. `claudeModule` above answers a fixed placeholder to pin the
 * lifting; this one behaves like production.
 */
function tokenEchoingModule(): ModelProviderModule {
  return claudeModule({
    buildCredentialPlaceholder: (_agentId: string, context?: { workerToken?: string }) =>
      context?.workerToken ?? 'lobu-proxy',
  } as Partial<ModelProviderModule>);
}

interface McpFixture {
  mcp: { configService: McpConfigService; proxy: McpProxy };
  /** Every (mcpId, agentId, bearer) `fetchToolsForMcp` was asked for. */
  listed: Array<{ mcpId: string; agentId: string; token: string | undefined }>;
}

/**
 * An MCP surface with one server publishing three tools and an instruction
 * block; `alsoPublish` adds one more tool by name.
 */
function mcpFixture(options: { fail?: boolean; serverId?: string; empty?: boolean; alsoPublish?: string } = {}): McpFixture {
  const listed: McpFixture['listed'] = [];
  const configService = {
    getMcpStatus: async () => [
      { id: options.serverId ?? 'lobu-memory', name: 'lobu-memory', requiresAuth: false, requiresInput: false },
    ],
  } as unknown as McpConfigService;
  const proxy = {
    fetchToolsForMcp: async (mcpId: string, agentId: string, _tokenData: unknown, token?: string) => {
      listed.push({ mcpId, agentId, token });
      if (options.fail) throw new Error('upstream MCP is down');
      return {
        instructions: 'Use query_sdk before run_sdk.',
        tools: options.empty ? [] : [
          { name: 'query_sdk', description: 'Read data', inputSchema: { type: 'object', properties: { code: { type: 'string' } } } },
          { name: 'run_sdk', description: 'Write data', inputSchema: { type: 'object', properties: { code: { type: 'string' } } } },
          { name: 'query_sql', inputSchema: undefined },
          ...(options.alsoPublish ? [{ name: options.alsoPublish, inputSchema: undefined }] : []),
        ],
      };
    },
  } as unknown as McpProxy;
  return { mcp: { configService, proxy }, listed };
}

function catalogFor(module: ModelProviderModule | undefined): ProviderCatalogService {
  return {
    getInstalledModules: async () => (module ? [module] : []),
    findProviderForModel: async () => module,
  } as unknown as ProviderCatalogService;
}

const settingsStore = {
  getSettings: async () => ({
    identityMd: 'I am the turn agent.',
    soulMd: 'Answer briefly.',
    userMd: '',
  }),
} as unknown as AgentSettingsStore;

function messageFor(organizationId: string): MessagePayload {
  return {
    userId: 'user-turn',
    conversationId: 'conv-turn',
    messageId: 'msg-turn',
    channelId: 'api_user-turn',
    agentId: AGENT_ID,
    organizationId,
    botId: 'bot-turn',
    platform: 'api',
    messageText: 'what is the isolate lane?',
    platformMetadata: {},
    agentOptions: { model: 'claude/claude-opus-4-8' },
  } as MessagePayload;
}

/**
 * The metadata shape the chat bridge (`message-handler-bridge.ts`) stores on a
 * chat-link Automation turn: routing that every message in the thread shares,
 * plus values that are new for every message (trace, reply target, link,
 * history, delivery id).
 */
function chatBridgeMetadata(n: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agentId: AGENT_ID, connectionId: 'synthetic-chat-connection', chatId: 'C_SYNTH', responseChannel: 'C_SYNTH',
    responseThreadId: 'slack:C_SYNTH:1.0', senderId: 'user-turn', teamId: 'T_SYNTH', isGroup: true,
    automationId: 42, automationActiveRunPolicy: 'steer',
    traceId: `trace-${n}`, responseId: `msg-${n}`, conversationUrl: `https://chat.example.test/C_SYNTH/p${n}`,
    conversationHistory: [{ role: 'user', content: `earlier message ${n}` }], automationDeliveryId: `delivery-${n}`,
    ...overrides,
  };
}

async function admittedMessage(message: MessagePayload): Promise<MessagePayload> {
  const sql = getTestDb();
  const [input] = await sql`
    INSERT INTO runs (organization_id, run_type, queue_name, status, action_input)
    VALUES (${message.organizationId}, 'chat_message', 'messages', 'claimed', ${sql.json(message)}) RETURNING id
  `;
  return { ...message, runId: Number(input.id) };
}

/**
 * The producer receives an already admitted queue message in production.
 * Returns the producer's outcome: a `TurnFailure` when the agent cannot run,
 * `undefined` when the turn was produced or nothing is owed a reply.
 */
async function enqueueMessage(message: MessagePayload, deps: Parameters<typeof enqueueAgentTurn>[1]) {
  return await enqueueAgentTurn(await admittedMessage(message), deps);
}

/**
 * An artifact store holding exactly the fixtures the attachment tests publish.
 * Stands in for the gateway's real one so the producer's resolution path is
 * exercised without the filesystem — what matters is that it resolves by
 * ARTIFACT ID, which is the only key this fake answers to.
 */
function fakeArtifacts() {
  const held: Record<string, { contentType: string; bytes: Buffer }> = {
    'art-image': { contentType: 'image/png', bytes: Buffer.from('PNG!') },
    'art-doc': { contentType: 'application/pdf', bytes: Buffer.from('%PDF') },
  };
  const metadataFor = (artifactId: string) => {
    const fixture = held[artifactId];
    if (!fixture) return null;
    return {
      artifactId,
      filename: 'stored',
      contentType: fixture.contentType,
      size: fixture.bytes.length,
      createdAt: 0,
      sha256: '0'.repeat(64),
    };
  };
  return {
    inspect: async (artifactId: string) => metadataFor(artifactId) as never,
    read: async (artifactId: string) => {
      const fixture = held[artifactId];
      const metadata = metadataFor(artifactId);
      return fixture && metadata ? ({ metadata, bytes: fixture.bytes } as never) : null;
    },
  };
}

/** Queued `thread_response` payloads, oldest first, across the whole db. */
async function threadResponsesGlobal(): Promise<Array<Record<string, unknown>>> {
  const sql = getTestDb();
  const rows = (await sql`
    SELECT action_input FROM runs
    WHERE queue_name = 'thread_response' AND run_type = 'chat_message'
    ORDER BY id ASC
  `) as unknown as Array<{ action_input: Record<string, unknown> }>;
  return rows.map((row) => row.action_input);
}

async function agentTurnRuns() {
  const sql = getTestDb();
  return (await sql`
    SELECT id, run_type, status, approval_status, organization_id, action_input, parent_run_id,
           initiator_kind, initiator_ref, created_by_user_id
    FROM runs
    WHERE run_type = 'agent_turn'
    ORDER BY id
  `) as unknown as Array<{
    id: number;
    run_type: string;
    status: string;
    approval_status: string;
    organization_id: string;
    action_input: Record<string, unknown>;
    parent_run_id: number | null;
    initiator_kind: string | null;
    initiator_ref: Record<string, unknown> | null;
    created_by_user_id: string | null;
  }>;
}

/** A default the agent row carries, distinct from the model `messageFor` names. */
const AGENT_DEFAULT_MODEL = 'claude/claude-sonnet-4-5-20250929';

async function setAgentDefaultModel(organizationId: string, model: string) {
  const sql = getTestDb();
  await sql`
    UPDATE agents SET models = ${sql.json([model])}
    WHERE organization_id = ${organizationId} AND id = ${AGENT_ID}
  `;
}

/** The settings store production reads an agent's default model from. */
const storedAgentSettings = () => new AgentSettingsStore(createPostgresAgentConfigStore());

const modelIdOf = (modelRef: string) => modelRef.slice(modelRef.indexOf('/') + 1);

function turnModelOf(run: { action_input: Record<string, unknown> }): string {
  return (run.action_input as { turn: { provider: { model_id: string } } }).turn.provider.model_id;
}

async function pollFleet(workerId: string, capabilities: Record<string, boolean>) {
  return post('/api/workers/poll', {
    body: { worker_id: workerId, capabilities },
    token: 'test-fleet-token',
    env: { WORKER_API_TOKEN: 'test-fleet-token' },
  });
}

async function postAsFleet(path: string, body: Record<string, unknown>) {
  return post(path, {
    body: path === '/api/workers/complete-agent-turn' && body.status === 'completed'
      ? { consumed_inputs: [], ...body } : body,
    token: 'test-fleet-token',
    env: { WORKER_API_TOKEN: 'test-fleet-token' },
  });
}

/** Enqueue a turn and claim it, as the fleet worker would. */
async function claimedTurnRun(workerId: string, platform: 'api' | 'slack' = 'api', opts: { legacy?: boolean; mcp?: McpFixture['mcp'] } = {}): Promise<number> {
  const org = await createTestOrganization();
  await enqueueMessage({ ...messageFor(org.id), platform }, {
    agentSettings: settingsStore,
    catalog: catalogFor(claudeModule()),
    gatewayUrl: GATEWAY_URL,
    ...(opts.mcp ? { mcp: opts.mcp } : {}),
  });
  const response = await pollFleet(workerId, { agent_turn: true });
  const body = await response.json();
  // A current worker's first beat carries the credential it was claimed with,
  // which is what makes its attempt eligible for a re-run. `legacy` is a
  // worker binary that predates `turn_credential`.
  // An empty tool-event list keeps the beat from publishing a status reply.
  if (!opts.legacy) {
    const beat = await postAsFleet('/api/workers/heartbeat', {
      run_id: body.run_id, worker_id: workerId, turn_credential: body.credentials.accessToken, turn_tool_events: [],
    });
    expect(beat.status).toBe(200);
  }
  return body.run_id as number;
}

async function runRow(runId: number) {
  const sql = getTestDb();
  const [row] = (await sql`
    SELECT status, outcome, error_message, exit_reason, output_tail, action_input
    FROM runs WHERE id = ${runId}
  `) as unknown as Array<{
    status: string;
    outcome: string | null;
    error_message: string | null;
    exit_reason: string | null;
    output_tail: string | null;
    action_input: { turn?: unknown; result?: Record<string, unknown> };
  }>;
  return row;
}

/**
 * The turn already used its one re-run, so its next worker death is terminal.
 * For tests about what the client is told when a turn ends on a dead worker.
 */
async function spendRerun(runId: number) {
  const sql = getTestDb();
  await sql`UPDATE runs SET run_metadata = COALESCE(run_metadata, '{}'::jsonb) || '{"turn_requeue_count": 1}'::jsonb WHERE id = ${runId}`;
}

/** Native session fixture: entry IDs and parent links belong to Pi, not the gateway. */
function nativeSession(entries: Array<Record<string, unknown>> = [
  { type: 'message', id: 'native-user', parentId: null,
    message: { role: 'user', content: 'what is the isolate lane?', timestamp: 1 } },
  { type: 'message', id: 'native-answer', parentId: 'native-user',
    message: { role: 'assistant', content: [{ type: 'text', text: 'the isolate answer' }], timestamp: 2 } },
]): string {
  const timestamp = '2026-01-01T00:00:00.000Z';
  return [
    { type: 'session', version: 3, id: 'native-session', timestamp, cwd: '/workspace' },
    ...entries.map((entry) => ({ timestamp, ...entry })),
  ].map((entry) => JSON.stringify(entry)).join('\n') + '\n';
}

describe('agent turn producer', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
    delete process.env.WORKER_API_TOKEN;
  });

  afterEach(() => {
  });

  it('inherits an admitted API human without granting the turn a human principal', async () => {
    const org = await createTestOrganization();
    const actor = await createTestUser();
    const message = { ...messageFor(org.id), platformMetadata: { source: 'direct-api' } };
    const options = { singletonKey: 'api-human-message', initiator: resolveRunInitiator({ userId: actor.id }) };
    const sql = getTestDb();
    const id = await sql.begin((tx) => insertQueueJob(tx as never, 'messages', message, options));
    await enqueueAgentTurn({ ...message, runId: Number(id) }, {
      agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL,
    });
    const [run] = await agentTurnRuns();
    expect(run).toMatchObject({
      initiator_kind: 'agent_session', created_by_user_id: actor.id,
      initiator_ref: { agent_id: AGENT_ID, user_id: actor.id },
    });
    const claims = verifyWorkerToken(run.action_input.credential);
    expect(chatTurnAccessOf(claims!)).toBeNull();
    expect(claims).not.toHaveProperty('actorUserId');
  });

  it('EXECUTES a real HTTP interaction live with the producer-minted turn credential', async () => {
    const org = await createTestOrganization();
    await enqueueMessage(messageFor(org.id), {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      gatewayUrl: GATEWAY_URL,
    });
    // A worker holds the credential only once it claims the run; the gateway
    // refuses a side-effecting call from an attempt that does not own it.
    expect((await pollFleet('fleet-interaction', { agent_turn: true })).status).toBe(200);
    const [run] = await agentTurnRuns();
    const postLinkButton = vi.fn(async () => ({ id: 'synthetic-post' }));
    // An API credential authorizes this turn; it does not establish a human sender.
    expect(run).toMatchObject({ initiator_kind: 'agent_session', created_by_user_id: null, initiator_ref: { user_id: null } });
    expect(run.initiator_ref).not.toHaveProperty('platform_user_id');
    const app = createInteractionRoutes({ postLinkButton } as never);
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    try {
      if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/interactions/create`, {
        method: 'POST',
        headers: { authorization: `Bearer ${run.action_input.credential}`, 'content-type': 'application/json' },
        body: JSON.stringify({ interactionType: 'link_button', url: 'https://example.invalid', label: 'Interaction attempt' }),
      });
      expect(response.status).toBe(200);
      // LIVE, because an ordinary turn is authoritative now. This asserted the
      // opposite while the lane produced a discardable copy: the effect was
      // captured and `postLinkButton` was never called. Inverting it is the
      // point of activation — `captureEffect` answers `success: true` without
      // performing the effect, so a turn left in capture mode would tell the
      // user it posted while posting nothing.
      expect(postLinkButton).toHaveBeenCalledTimes(1);
      expect(verifyWorkerToken(run.action_input.credential as string)).toMatchObject({
        runId: run.id, organizationId: org.id,
      });
      // No capture claim at all: absent means live, exactly as the subprocess
      // lane's token derivation means it.
      expect(
        (verifyWorkerToken(run.action_input.credential as string) as { executionMode?: string })
          .executionMode
      ).toBeUndefined();
      const [captured] = await getTestDb()`SELECT dry_run_preview FROM runs WHERE id = ${run.id}`;
      expect(captured.dry_run_preview).toBeNull();
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('CAPTURES side effects for a dry-run chat turn instead of performing them', async () => {
    // `lobu chat --dry-run` (lobu issue: dry-run created a real entity): the
    // session flag rides platformMetadata.dryRun, and the turn credential must
    // carry it as a capture claim — otherwise the flag survives the whole
    // enqueue path and is dropped exactly where it could have been enforced.
    const org = await createTestOrganization();
    const message = { ...messageFor(org.id), platformMetadata: { dryRun: true } } as MessagePayload;
    await enqueueMessage(message, {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      gatewayUrl: GATEWAY_URL,
    });
    const [run] = await agentTurnRuns();
    expect(verifyWorkerToken(run.action_input.credential as string)).toMatchObject({
      runId: run.id,
      organizationId: org.id,
      executionMode: 'capture',
    });
    const postLinkButton = vi.fn(async () => ({ id: 'synthetic-post' }));
    const app = createInteractionRoutes({ postLinkButton } as never);
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    try {
      if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/interactions/create`, {
        method: 'POST',
        headers: { authorization: `Bearer ${run.action_input.credential}`, 'content-type': 'application/json' },
        body: JSON.stringify({ interactionType: 'link_button', url: 'https://example.invalid', label: 'Interaction attempt' }),
      });
      expect(response.status).toBe(200);
      // The mirror of the live-turn assertion above: captured, NOT performed,
      // and the attempt is recorded on the turn run for the dry-run preview.
      expect(postLinkButton).not.toHaveBeenCalled();
      const [captured] = await getTestDb()`SELECT dry_run_preview FROM runs WHERE id = ${run.id}`;
      const sideEffects = (captured?.dry_run_preview as { side_effects?: Array<{ action: string }> } | null)?.side_effects ?? [];
      expect(sideEffects.map((entry) => entry.action)).toContain('interactions.create');
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it.each(['compatible', 'codex'])('executes a %s tool round trip through worker HTTP and an isolate', async (protocol) => {
    const requests: Array<Record<string, any>> = [];
    const serverErrors: string[] = [];
    const server = createServer(async (req, res) => {
      try {
        const path = new URL(req.url!, 'http://localhost').pathname;
        const chunks = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (path.startsWith('/lobu/api/proxy/compatible/') || path.startsWith('/lobu/api/proxy/openai-codex/')) {
          requests.push(body);
          expect(verifyWorkerToken(req.headers.authorization!.slice(7))).toMatchObject({ agentId: AGENT_ID, userId: 'user-turn' });
          if (protocol === 'codex') {
            expect(path.endsWith('/codex/responses')).toBe(true);
            expect(req.headers['chatgpt-account-id']).toBe('lobu-proxy');
            expect(body.store).toBe(false);
            expect(body.model).toBe('gpt-5.6-luna');
            const tool = requests.length === 1;
            const item = tool
              ? { type: 'function_call', id: 'fc_probe', call_id: 'call_probe', name: 'write', arguments: JSON.stringify({ file_path: 'probe.txt', content: 'codex verified' }), status: 'completed' }
              : { type: 'message', id: 'msg_probe', role: 'assistant', content: [{ type: 'output_text', text: 'Codex verified.', annotations: [] }], status: 'completed' };
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            const send = (event: Record<string, unknown>) => res.write(`data: ${JSON.stringify(event)}\n\n`);
            send({ type: 'response.created', response: { id: 'resp_probe', status: 'in_progress' } });
            send({ type: 'response.output_item.added', item: { ...item, arguments: '', content: [], status: 'in_progress' } });
            if (tool) send({ type: 'response.function_call_arguments.delta', delta: item.arguments });
            else {
              send({ type: 'response.content_part.added', part: { type: 'output_text', text: '', annotations: [] } });
              send({ type: 'response.output_text.delta', delta: 'Codex verified.' });
            }
            send({ type: 'response.output_item.done', item });
            send({ type: 'response.completed', response: { id: 'resp_probe', status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
            res.end();
            return;
          }
          // Gemini rejects even store:false. This stub enforces that wire
          // contract while the real producer, daemon and Pi guest execute.
          if (Object.hasOwn(body, 'store')) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: "Unknown name 'store'" } }));
            return;
          }
          const toolCall = requests.length === 1;
          const delta = toolCall
            ? { role: 'assistant', tool_calls: [{ index: 0, id: 'synthetic-write', type: 'function',
                function: { name: 'write', arguments: JSON.stringify({ file_path: 'probe.txt', content: 'compatibility verified' }) } }] }
            : { role: 'assistant', content: 'Compatibility verified.' };
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`data: ${JSON.stringify({ id: 'synthetic-completion', object: 'chat.completion.chunk', created: 1,
            model: 'compatible-model', choices: [{ index: 0, delta, finish_reason: toolCall ? 'tool_calls' : 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`);
          return;
        }
        const response = await post(path, { body, headers: { authorization: req.headers.authorization ?? '' },
          env: { WORKER_API_TOKEN: 'synthetic-compat-fleet' } });
        res.writeHead(response.status, { 'content-type': 'application/json' });
        res.end(await response.text());
      } catch (error) {
        serverErrors.push(String(error));
        res.writeHead(500).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const org = await createTestOrganization();
      const message = messageFor(org.id);
      message.agentOptions!.model = protocol === 'codex' ? 'chatgpt/gpt-5.6-luna' : 'compatible/compatible-model';
      const storedCredential = 'synthetic-stored-provider-secret';
      const profiles = {
        hasProviderProfiles: async () => true,
        getBestProfile: async () => ({ credential: storedCredential, authType: 'oauth' }),
      } as unknown as AuthProfilesManager;
      const provider = protocol === 'codex' ? new ChatGPTOAuthModule(profiles) : new ApiKeyProviderModule({
        providerId: 'compatible', providerDisplayName: 'Synthetic compatible provider', providerIconUrl: '',
        envVarName: 'SYNTHETIC_PROVIDER_API_KEY', sdkCompat: 'openai',
        upstreamBaseUrl: 'https://compatible.example.test/v1', authProfilesManager: profiles,
      });
      expect(await provider.hasCredentials(AGENT_ID, { organizationId: org.id, userId: message.userId })).toBe(true);
      await enqueueMessage(message, {
        agentSettings: settingsStore, gatewayUrl: `${origin}/lobu`, catalog: catalogFor(provider),
      });
      const [run] = await agentTurnRuns();
      const client = new WorkerClient({ apiUrl: origin, workerId: 'synthetic-compat-worker',
        authToken: 'synthetic-compat-fleet', capabilities: { agent_turn: true } });
      const job = await client.poll();
      expect(job.run_id).toBe(Number(run.id));
      expect(job.credentials?.accessToken).toBe(run.action_input.credential);
      expect(verifyWorkerToken(job.credentials!.accessToken as string)).toMatchObject({ organizationId: org.id, agentId: AGENT_ID, userId: message.userId });
      expect(JSON.stringify(job)).not.toContain(storedCredential);
      const result = await executeRun(client, job, {}, {
        executor: new IsolateExecutor({ allowedDomains: ['127.0.0.1'], timeoutMs: 20_000 }), timeoutMs: 20_000,
      });
      expect(serverErrors).toEqual([]);
      expect(result.error).toBeUndefined();
      // Two turn calls, then the chips side call on the same provider route.
      expect(requests).toHaveLength(3);
      expect(requests.map(isFollowUpChipsRequest)).toEqual([false, false, true]);
      if (protocol === 'codex') {
        expect(requests[1].input.some((item: { type: string }) => item.type === 'function_call_output')).toBe(true);
      } else {
        expect(requests.every((request) => !Object.hasOwn(request, 'store'))).toBe(true);
        expect(requests[1].messages.some((message: { role: string }) => message.role === 'tool')).toBe(true);
      }
      expect((await runRow(Number(run.id))).status).toBe('completed');
      // The terminal row names the agent_turn run that produced it, which is
      // what orders its chips against newer turns of the conversation.
      const replies = await threadResponsesGlobal();
      expect(replies.at(-1)).toMatchObject({ turnRunId: Number(run.id) });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 30_000);

  it('captures memory through the real MCP mount and recalls it in a fresh conversation', async () => {
    await seedSystemEntityTypes();
    const org = await createTestOrganization();
    const owner = await createTestUser();
    await addUserToOrganization(owner.id, org.id, 'owner');
    await createTestAgent({ organizationId: org.id, agentId: AGENT_ID, ownerUserId: owner.id });
    const previousDispatcher = process.env.DISPATCHER_URL;
    const requests: Array<Record<string, any>> = [];
    const steps: string[] = [];
    const searches: string[] = [];
    const serverErrors: string[] = [];
    const configService = new McpConfigService({
      lobuMemory: { resolveOrgSlug: async (_agentId, organizationId) => {
        if (!organizationId) return null;
        const [row] = await getTestDb()`SELECT slug FROM organization WHERE id = ${organizationId}`;
        return row?.slug ?? null;
      } },
    });
    const proxy = new McpProxy(configService, { isReadOnlyLobuTool: isAuthorizationReadOnlyToolName });
    const app = new Hono();
    app.onError((error, c) => { serverErrors.push(String(error)); return c.json({ error: String(error) }, 500); });
    app.use('/lobu/mcp/*', async (c, next) => {
      const name = c.req.path.split('/').at(-1);
      if (name === 'search_memory' || name === 'read_knowledge' || name === 'save_memory') steps.push(name);
      if (name === 'search_memory') searches.push(String((await c.req.raw.clone().json()).query));
      await next();
    });
    app.route('/lobu/mcp', proxy.getApp());
    // Only inference is scripted. Discovery, authorization, save, search and
    // worker lifecycle requests reach the actual gateway and test Postgres.
    app.post('/lobu/api/proxy/compatible/*', async (c) => {
      requests.push(await c.req.json());
      steps.push('provider');
      return c.body(`data: ${JSON.stringify({
        id: 'synthetic-memory-answer', object: 'chat.completion.chunk', created: 1, model: 'compatible-model',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Acknowledged.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      })}\n\ndata: [DONE]\n\n`, 200, { 'content-type': 'text/event-stream' });
    });
    app.post('*', async (c) => {
      const response = await post(c.req.path, {
        rawBody: await c.req.text(),
        headers: { ...c.req.header(), 'accept-encoding': 'identity' },
        env: { WORKER_API_TOKEN: 'synthetic-memory-fleet', EMBEDDINGS_SERVICE_URL: undefined },
      });
      return new Response(await response.text(), { status: response.status, headers: response.headers });
    });
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      process.env.DISPATCHER_URL = `${origin}/lobu`;
      const provider = new ApiKeyProviderModule({
        providerId: 'compatible', providerDisplayName: 'Synthetic provider', providerIconUrl: '',
        envVarName: 'SYNTHETIC_PROVIDER_API_KEY', sdkCompat: 'openai',
        upstreamBaseUrl: 'https://provider.example.test/v1',
      });
      const client = new WorkerClient({
        apiUrl: origin, workerId: 'synthetic-memory-worker', authToken: 'synthetic-memory-fleet',
        capabilities: { agent_turn: true },
      });
      // Longer than a search snippet: its last sentence reaches the model only
      // when recall reads the remembered record whole.
      const firstMessage = `The Cerulean sentinel deadline is Tuesday. ${'Planning notes follow here. '.repeat(80)}Last step: bring the violet folder.`;
      const prompts = [firstMessage, 'Cerulean sentinel deadline'];
      for (const [index, prompt] of prompts.entries()) {
        const conversationId = `synthetic-memory-conversation-${index}`;
        expect(await enqueueMessage({
          ...messageFor(org.id), userId: owner.id, messageId: `synthetic-memory-message-${index}`,
          conversationId, messageText: prompt, platformMetadata: { source: 'internal' },
          agentOptions: { model: 'compatible/compatible-model' },
        }, {
          agentSettings: settingsStore, gatewayUrl: `${origin}/lobu`,
          catalog: catalogFor(provider), mcp: { configService, proxy },
        })).toBeUndefined();
        const run = (await agentTurnRuns()).at(-1)!;
        const job = await client.poll();
        expect(job.run_id).toBe(Number(run.id));
        // Nothing from the first native session is supplied to the next one.
        expect((job.payload as { turn: { session_jsonl: string } }).turn.session_jsonl).toBe('');
        const result = await executeRun(client, job, {}, {
          executor: new IsolateExecutor({ allowedDomains: ['127.0.0.1'], timeoutMs: 20_000 }),
          timeoutMs: 20_000,
        });
        expect(result.error).toBeUndefined();
        expect(serverErrors).toEqual([]);
        expect((await runRow(Number(run.id))).status).toBe('completed');
        const captures = await getTestDb()`
          SELECT id, payload_text, metadata FROM events
          WHERE organization_id = ${org.id} AND semantic_type = 'observation'
            AND payload_data->>'conversation_id' = ${conversationId}
        `;
        expect(captures).toHaveLength(1);
        expect(captures[0].metadata.agent_id).toBe(AGENT_ID);
        expect(captures[0].payload_text).toContain(prompt);
        expect(captures[0].payload_text).not.toContain('<lobu-memory>');
        if (index === 1) {
          const remembered = JSON.stringify(requests[1].messages);
          expect(requests[1].messages.filter((message: { role: string }) => message.role === 'user')).toHaveLength(1);
          expect(remembered).toContain('<lobu-memory>');
          expect(remembered).toContain('bring the violet folder');
          expect(captures[0].payload_text).not.toContain('Tuesday');
          expect(captures[0].payload_text).not.toContain('violet folder');
          const snapshot = (await runRow(Number(run.id))).action_input.result?.session_jsonl;
          expect(snapshot).toEqual(expect.any(String));
          expect(snapshot).not.toContain('Tuesday');
        }
      }
      expect(requests).toHaveLength(2);
      // The first search finds nothing to read; the second reads its ranked hit.
      expect(steps).toEqual([
        'search_memory', 'provider', 'save_memory',
        'search_memory', 'read_knowledge', 'provider', 'save_memory',
      ]);

      // An Automation run's message is its dispatch prompt, whose opening is
      // the same for every run. Its recall searches for the event instead.
      const event = { ...connectorSignal, label: 'Cerulean sentinel deadline', input_text: '' };
      const dispatched = await automationMessage('turn', { organizationId: org.id, instructions: '', signals: [event] });
      expect(await enqueueMessage({
        ...dispatched, userId: owner.id, messageId: 'synthetic-memory-message-automation',
        agentOptions: { model: 'compatible/compatible-model' },
      }, {
        agentSettings: settingsStore, gatewayUrl: `${origin}/lobu`,
        catalog: catalogFor(provider), mcp: { configService, proxy },
      })).toBeUndefined();
      const result = await executeRun(client, await client.poll(), {}, {
        executor: new IsolateExecutor({ allowedDomains: ['127.0.0.1'], timeoutMs: 20_000 }),
        timeoutMs: 20_000,
      });
      expect(result.error).toBeUndefined();
      expect(serverErrors).toEqual([]);
      expect(searches.at(-1)).toBe(event.label);
      // The model still receives the dispatch prompt, now with what the
      // event is about recalled beside it.
      const sent = JSON.stringify(requests.at(-1)!.messages);
      expect(sent).toContain(JSON.stringify(dispatched.messageText).slice(1, -1));
      expect(sent).toContain('bring the violet folder');
    } finally {
      if (previousDispatcher === undefined) delete process.env.DISPATCHER_URL;
      else process.env.DISPATCHER_URL = previousDispatcher;
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 60_000);

  it('delivers an empty provider response as a Slack error through the isolate and durable outbox', async () => {
    const serverErrors: string[] = [];
    const completions: Array<Record<string, unknown>> = [];
    let providerRequests = 0;
    const server = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const path = new URL(req.url!, 'http://localhost').pathname;
        if (path.startsWith('/lobu/api/proxy/compatible/')) {
          providerRequests++;
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`data: ${JSON.stringify({ id: 'synthetic-empty', object: 'chat.completion.chunk', created: 1,
            model: 'compatible-model', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
          })}\n\ndata: [DONE]\n\n`);
          return;
        }
        if (path.endsWith('/complete-agent-turn')) completions.push(body);
        const response = await post(path, { body, headers: { authorization: req.headers.authorization ?? '' },
          env: { WORKER_API_TOKEN: 'synthetic-empty-fleet' } });
        res.writeHead(response.status, { 'content-type': 'application/json' });
        res.end(await response.text());
      } catch (error) {
        serverErrors.push(String(error));
        res.writeHead(500).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const org = await createTestOrganization();
      const channelId = 'slack:C_SYNTHETIC';
      const message: MessagePayload = { ...messageFor(org.id), platform: 'slack', channelId, conversationId: channelId,
        platformMetadata: { connectionId: 'synthetic-slack', chatId: channelId },
        agentOptions: { model: 'compatible/compatible-model' } };
      const provider = new ApiKeyProviderModule({ providerId: 'compatible', providerDisplayName: 'Synthetic provider',
        providerIconUrl: '', envVarName: 'SYNTHETIC_PROVIDER_API_KEY', sdkCompat: 'openai',
        upstreamBaseUrl: 'https://provider.example.test/v1' });
      await enqueueMessage(message, { agentSettings: settingsStore, gatewayUrl: `${origin}/lobu`, catalog: catalogFor(provider) });
      const [run] = await agentTurnRuns();
      const client = new WorkerClient({ apiUrl: origin, workerId: 'synthetic-empty-worker',
        authToken: 'synthetic-empty-fleet', capabilities: { agent_turn: true } });
      const job = await client.poll();
      expect(job.run_id).toBe(Number(run.id));
      const result = await executeRun(client, job, {}, {
        executor: new IsolateExecutor({ allowedDomains: ['127.0.0.1'], timeoutMs: 20_000 }), timeoutMs: 20_000,
      });
      const error = 'The model returned no response. Please try again.';
      expect(serverErrors).toEqual([]);
      expect(providerRequests).toBe(1);
      expect(result.error).toBe(error);
      expect(completions).toHaveLength(1);
      expect(completions[0]).toMatchObject({ status: 'failed', error });
      expect(await runRow(Number(run.id))).toMatchObject({ status: 'failed', error_message: error });
      const replies = await threadResponsesGlobal();
      expect(replies).toHaveLength(1);
      expect(replies[0]).toMatchObject({ platform: 'slack', channelId, error });
      expect(replies[0]).not.toHaveProperty('finalText');

      // A fresh renderer has no pod-local stream. Only the persisted terminal
      // payload carries the error across replicas; fake the outbound SDK post.
      const postMessage = vi.fn(async () => ({ id: 'synthetic-error-message' }));
      const bridge = new ChatResponseBridge({ getInstance: () => ({
        connection: { platform: 'slack' }, chat: { channel: () => ({ post: postMessage }) },
      }) } as never);
      await bridge.handleError(replies[0] as unknown as ThreadResponsePayload, 'synthetic-session');
      expect(postMessage).toHaveBeenCalledExactlyOnceWith(`Error: ${error}`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 30_000);

  it('executes write/edit over worker HTTP with admitted history', async () => {
    const calls = [
      { name: 'write', input: { file_path: 'a.txt', content: '\ufeffbefore\r\n' } },
      { name: 'edit', input: { file_path: 'a.txt', old_string: 'before', new_string: 'after' } },
      { name: 'edit', input: { file_path: 'a.txt', old_string: 'absent', new_string: 'must not appear' } },
      { name: 'read', input: { file_path: 'a.txt' } },
      { name: 'bash', input: { command: 'base64 a.txt' } },
    ];
    const providerRequests: Array<{ tools: Array<{ name: string; input_schema: unknown }>; messages: unknown[] }> = [];
    const workerRequests: Array<{ path: string; body: Record<string, any> }> = [];
    const serverErrors: string[] = [];
    let chipsRequests = 0;
    // Only the external model is scripted. Worker requests cross real HTTP,
    // then the real Hono routes, lease checks, and Postgres writes.
    const server = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const path = new URL(req.url!, 'http://localhost').pathname;
        if (path.startsWith('/lobu/api/proxy/anthropic/')) {
          const chips = isFollowUpChipsRequest(body);
          if (chips) chipsRequests++;
          else providerRequests.push(body);
          const step = chips ? calls.length : providerRequests.length - 1;
          if (step > calls.length) throw new Error('unexpected extra provider request');
          const call = calls[step];
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const send = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
          send('message_start', { type: 'message_start', message: {
            id: `msg_${step}`, type: 'message', role: 'assistant', model: 'claude-test',
            content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 },
          } });
          send('content_block_start', { type: 'content_block_start', index: 0, content_block: call
            ? { type: 'tool_use', id: `tool_${step}`, name: call.name, input: {} }
            : { type: 'text', text: '' } });
          send('content_block_delta', { type: 'content_block_delta', index: 0, delta: call
            ? { type: 'input_json_delta', partial_json: JSON.stringify(call.input) }
            : { type: 'text_delta', text: 'File edited; failed edit preserved its contents.' } });
          send('content_block_stop', { type: 'content_block_stop', index: 0 });
          send('message_delta', { type: 'message_delta', delta: {
            stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null,
          }, usage: { output_tokens: 3 } });
          send('message_stop', { type: 'message_stop' });
          res.end();
          return;
        }
        workerRequests.push({ path, body });
        const response = await post(path, {
          body,
          headers: { authorization: req.headers.authorization ?? '' },
          env: { WORKER_API_TOKEN: 'test-file-tools-fleet' },
        });
        res.writeHead(response.status, { 'content-type': 'application/json' });
        res.end(await response.text());
      } catch (error) {
        serverErrors.push(String(error));
        res.writeHead(500).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const org = await createTestOrganization();
      const sql = getTestDb();
      const [prior] = await sql<{ id: number }>`
        INSERT INTO runs (run_type, status, organization_id, run_at)
        VALUES ('chat_message', 'completed', ${org.id}, now()) RETURNING id
      `;
      const timestamp = '2026-01-01T00:00:00.000Z';
      const history = nativeSession([
        { type: 'message', id: 'old-root', parentId: null, timestamp,
          message: { role: 'user', content: 'discarded-branch-history', timestamp: 1 } },
        { type: 'custom', id: 'old-flush', parentId: 'old-root', timestamp,
          customType: 'lobu.memory_flush_state', data: { compactionCount: 0 } },
        { type: 'message', id: 'new-root', parentId: null, timestamp,
          message: { role: 'user', content: 'retained-branch-history', timestamp: 2 } },
      ]);
      await sql`
        INSERT INTO agent_transcript_snapshot
          (organization_id, agent_id, conversation_id, run_id, snapshot_jsonl, byte_size, terminal_status)
        VALUES (${org.id}, ${AGENT_ID}, 'conv-turn', ${prior.id}, ${history}, ${Buffer.byteLength(history)}, 'completed')
      `;
      const source = await admittedMessage(messageFor(org.id));
      await enqueueAgentTurn(source, {
        agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: `${origin}/lobu`,
      });
      const [run] = await agentTurnRuns();
      expect(run.action_input.turn).toMatchObject({ session_jsonl: '' });
      // There is no shadow lane and no managed counterpart snapshot to
      // exclude: the assertions below are the whole contract.
      expect(run.action_input.turn).not.toHaveProperty('shadow');
      const client = new WorkerClient({
        apiUrl: origin, workerId: 'fleet-file-tools', authToken: 'test-file-tools-fleet', capabilities: { agent_turn: true },
      });
      const job = await client.poll();
      expect(job.run_id).toBe(Number(run.id));
      expect((job.payload as { turn: { session_jsonl: string } }).turn.session_jsonl).toBe(history);
      const result = await executeRun(client, job, {}, {
        executor: new IsolateExecutor({ allowedDomains: ['127.0.0.1'], timeoutMs: 20_000 }),
        timeoutMs: 20_000,
      });
      expect(serverErrors).toEqual([]);
      expect(result.error).toBeUndefined();
      expect(providerRequests).toHaveLength(6);
      expect(chipsRequests).toBe(1);
      expect(JSON.stringify(providerRequests[0].messages)).toContain('retained-branch-history');
      expect(JSON.stringify(providerRequests[0].messages)).not.toContain('discarded-branch-history');
      expect(providerRequests[0].tools.find((tool) => tool.name === 'edit')?.input_schema).toMatchObject({
        required: ['file_path', 'old_string', 'new_string'],
      });
      expect(workerRequests.map((request) => request.path)).toContain('/api/workers/heartbeat');
      const completion = workerRequests.find((request) => request.path === '/api/workers/complete-agent-turn')!.body;
      expect(completion.status).toBe('completed');
      expect((await runRow(Number(run.id))).status).toBe('completed');
      const [snapshot] = await sql`SELECT snapshot_jsonl FROM agent_transcript_snapshot WHERE run_id = ${run.id}`;
      expect(completion.session_jsonl.startsWith(history)).toBe(true);
      expect(snapshot.snapshot_jsonl).toBe(completion.session_jsonl);
      expect((await runRow(Number(run.id))).action_input.result?.session_jsonl).toBe(completion.session_jsonl);
      const messages = parseSessionEntries(completion.session_jsonl).entries.map((entry) => entry.message).filter(Boolean) as any[];
      const toolResults = messages.filter((message) => message.role === 'toolResult');
      expect(toolResults.map((message) => [message.toolName, message.isError])).toEqual([
        ['write', false], ['edit', false], ['edit', true], ['read', false], ['bash', false],
      ]);
      expect(toolResults[1].details).toMatchObject({ firstChangedLine: 1 });
      expect(toolResults[2].content[0].text).toContain('Could not find the exact text in a.txt');
      // Pi's read preserves the BOM as well as the CRLF bytes retained by edit.
      expect(toolResults[3].content).toEqual([{ type: 'text', text: '\ufeffafter\r\n' }]);
      expect(toolResults[4].content).toEqual([{ type: 'text', text: `${Buffer.from('\ufeffafter\r\n').toString('base64')}\n` }]);
      const [reply] = await sql`SELECT action_input FROM runs WHERE queue_name = 'thread_response' AND action_input->>'finalText' = ${completion.text}`;
      // The turn is authoritative: its answer IS the conversation's reply.
      expect(reply.action_input).toMatchObject({ conversationId: 'conv-turn', finalText: completion.text });
      // A lost completion response must not append the same transcript twice.
      await client.completeAgentTurn(completion as never);
      const snapshots = await sql`SELECT id FROM agent_transcript_snapshot WHERE run_id = ${run.id}`;
      expect(snapshots).toHaveLength(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }, 30_000);

  it.each(['mid', 'late', 'cancel'] as const)(
    'preserves accepted input across real HTTP and isolates (%s)', async (timing) => {
    const org = await createTestOrganization();
    const sql = getTestDb();
    const first = messageFor(org.id);
    const followUp = { ...first, messageId: 'http-follow-up', messageText: 'durable-http-follow-up' };
    const providerRequests: Array<{ messages: unknown[] }> = [];
    let chipsRequests = 0;
    const completions: Array<Record<string, any>> = [];
    const errors: string[] = [];
    let origin = '';
    let followerId = 0;
    let offered = 0;
    let droppedBeat = false;
    let droppedCompletion = false;
    let guestExited = false;
    let lateOffer = false;
    let releaseProvider!: () => void;
    const providerGate = new Promise<void>((resolve) => { releaseProvider = resolve; });
    let cleanupStarted!: () => void;
    const cleanupReady = new Promise<void>((resolve) => { cleanupStarted = resolve; });
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    const enqueue = async (message: MessagePayload) => {
      const source = await admittedMessage(message);
      if (!await cancelAgentTurn(source)) await enqueueAgentTurn(source, {
        agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: `${origin}/lobu`,
      });
      const run = (await agentTurnRuns()).at(-1)!;
      return Number(run.id);
    };
    const server = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const path = new URL(req.url!, 'http://localhost').pathname;
        if (path.startsWith('/lobu/api/proxy/anthropic/') && isFollowUpChipsRequest(body)) {
          chipsRequests++;
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const send = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
          send('message_start', { type: 'message_start', message: { id: `chips_${chipsRequests}`, type: 'message', role: 'assistant',
            model: 'claude-test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } });
          send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
          send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '{"prompts":[]}' } });
          send('content_block_stop', { type: 'content_block_stop', index: 0 });
          send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } });
          send('message_stop', { type: 'message_stop' });
          res.end();
          return;
        }
        if (path.startsWith('/lobu/api/proxy/anthropic/')) {
          const step = providerRequests.length;
          providerRequests.push(body);
          if (step > 1) throw new Error('duplicate or unexpected provider execution');
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const send = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
          send('message_start', { type: 'message_start', message: { id: `native_${step}`, type: 'message', role: 'assistant',
            model: 'claude-test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } });
          send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
          send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: step ? 'Follow-up answered.' : 'Initial answer.' } });
          if (step === 0 && timing !== 'late') {
            followerId = await enqueue(followUp);
            if (timing === 'cancel') {
              await cancelAgentTurn(await admittedMessage({ ...first, messageId: 'http-cancel', messageText: '/cancel' }));
              await new Promise<void>((resolve) => res.once('close', resolve));
              return;
            }
            await providerGate;
          }
          send('content_block_stop', { type: 'content_block_stop', index: 0 });
          send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } });
          send('message_stop', { type: 'message_stop' });
          res.end();
          return;
        }
        const response = await post(path, { body, headers: { authorization: req.headers.authorization ?? '' },
          env: { WORKER_API_TOKEN: 'test-input-fleet' } });
        const payload = await response.json();
        if (path.endsWith('/heartbeat') && payload.steer?.length) {
          offered++;
          if (guestExited && timing === 'late') lateOffer = true;
          if (timing === 'mid' && !droppedBeat) { droppedBeat = true; res.destroy(); return; }
        }
        if (path.endsWith('/complete-agent-turn')) {
          completions.push({ request: body, response: payload });
          if (timing === 'mid' && !droppedCompletion) { droppedCompletion = true; res.destroy(); return; }
        }
        res.writeHead(response.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      } catch (error) { errors.push(String(error)); res.writeHead(500).end(); }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const ownerId = await enqueue(first);
      const client = new WorkerClient({ apiUrl: origin, workerId: 'fleet-http-input', authToken: 'test-input-fleet', capabilities: { agent_turn: true } });
      const heartbeat = client.heartbeat.bind(client);
      let receivedOffers = 0;
      client.heartbeat = async (...args) => {
        // Keep the delta unacknowledged until late admission so the final
        // drain deterministically makes the real HTTP request under test.
        if (timing === 'late' && !guestExited) return { continue: true };
        const response = await heartbeat(...args);
        if (response.steer?.length && ++receivedOffers === 2) setTimeout(releaseProvider, 0);
        return response;
      };
      const real = new IsolateExecutor({ allowedDomains: ['127.0.0.1'], timeoutMs: 15_000 });
      let executions = 0;
      const executor: SyncExecutor = { execute: async (...args) => {
        const execution = ++executions;
        try { return await real.execute(...args); }
        finally {
          if (execution === 1) {
            if (timing === 'late') followerId = await enqueue(followUp);
            guestExited = true;
            if (timing === 'cancel') { cleanupStarted(); await cleanupGate; }
          }
        }
      } };
      const config = { executor, timeoutMs: 15_000, heartbeatIntervalMs: 20 };
      const running = executeRun(client, await client.poll(), {}, config);
      if (timing === 'cancel') {
        await cleanupReady;
        // The real isolate has disposed; the daemon has not reported cleanup.
        expect((await (await pollFleet('fleet-before-cleanup', { agent_turn: true })).json()).run_id).toBeUndefined();
        expect((await runRow(ownerId)).status).toBe('running');
        releaseCleanup();
      }
      const result = await running;
      if (timing === 'cancel') {
        expect(result.error).toBeTruthy();
        expect(completions[0].response.status).toBe('cancelled');
        expect((await runRow(ownerId)).status).toBe('cancelled');
      } else if (timing === 'mid') {
        // The first completion landed (terminal stored, reply delivered) but
        // its response was destroyed, so the worker never heard the ack. It
        // re-sends the SAME completion, which the gateway acknowledges by its
        // completion hash, so the finished turn is reported as finished.
        expect(result.error).toBeUndefined();
      }
      else expect(result.error).toBeUndefined();
      if (timing === 'mid') {
        expect(droppedBeat && droppedCompletion).toBe(true);
        expect(offered).toBeGreaterThanOrEqual(3);
        expect((await runRow(followerId)).status).toBe('completed');
        const [row] = await sql`SELECT run_metadata, action_input FROM runs WHERE id = ${followerId}`;
        const completion = completions[0].request;
        // Per-input receipts (#3662): the steered input carries its own
        // answer, never the execution text.
        expect(completion.consumed_inputs).toEqual([{ run_id: followerId,
          session_entry_id: row.run_metadata.session_entry_id, response_text: 'Follow-up answered.', tools_used: [] }]);
        expect(row.run_metadata.consumed_by_run_id).toBe(ownerId);
        expect(row.action_input).not.toHaveProperty('result');
        const entry = completion.session_jsonl.trim().split('\n').map((line: string) => JSON.parse(line))
          .find((entry: { id: string }) => entry.id === row.run_metadata.session_entry_id);
        expect(entry.message).toMatchObject({ role: 'user', content: [{ type: 'text', text: followUp.messageText }] });
        // The retry is an exact re-send of the completed payload — never a
        // contradictory failure report — and is acknowledged as idempotent
        // without a second terminal.
        expect(completions).toHaveLength(2);
        expect(completions[1].request).toEqual(completions[0].request);
        expect(completions[1].response).toMatchObject({ status: 'completed', idempotent: true });
      } else {
        const [follower] = await sql`SELECT status, run_at <= now() AS due FROM runs WHERE id = ${followerId}`;
        expect(follower).toMatchObject({ status: 'pending', due: true });
        if (timing === 'late') {
          expect(lateOffer).toBe(true);
          expect(completions[0].request.consumed_inputs).toEqual([]);
        } else {
          // A heartbeat already in flight can take the conversation lock
          // after cleanup commits. A one-shot claim must skip that lock.
          await db.getDb().begin(async (tx) => {
            await lockAgentTurnRun(tx, ownerId);
            expect((await client.poll()).run_id).toBeUndefined();
          });
        }
        // Use the fleet's held poll for the handoff in both cases.
        const successor = await client.poll(undefined, { waitSeconds: 5 });
        expect(successor.run_id).toBe(followerId);
        const history = (successor.payload as { turn: { session_jsonl: string } }).turn.session_jsonl;
        if (timing === 'late') expect(history).toContain('Initial answer.');
        else expect(history).toBe('');
        expect((await executeRun(client, successor, {}, config)).error).toBeUndefined();
        expect(executions).toBe(2);
      }
      expect(providerRequests).toHaveLength(2);
      // Chips follow each answered turn that consumed no steered input: the
      // steered (mid) execution answers both inputs and offers none, and a
      // cancelled owner offers none.
      expect(chipsRequests).toBe({ mid: 0, late: 2, cancel: 1 }[timing]);
      expect(JSON.stringify(providerRequests[0].messages)).not.toContain(followUp.messageText);
      expect(JSON.stringify(providerRequests[1].messages).split(followUp.messageText)).toHaveLength(2);
      const replies = await sql`SELECT action_input FROM runs WHERE queue_name = 'thread_response' AND action_input->'processedMessageIds' ? 'http-follow-up'`;
      expect(replies).toHaveLength(1);
      if (timing === 'mid') {
        // Per-input terminals (#3662): the follower's row covers its own
        // message with its own answer; the owner's row covers the prompt with
        // the initial answer — never one row covering both.
        expect(replies[0].action_input.processedMessageIds).toEqual([followUp.messageId]);
        expect(replies[0].action_input.finalText).toBe('Follow-up answered.');
        const ownerReplies = await sql`SELECT action_input FROM runs WHERE queue_name = 'thread_response' AND action_input->>'messageId' = ${first.messageId} AND action_input ? 'processedMessageIds'`;
        expect(ownerReplies).toHaveLength(1);
        expect(ownerReplies[0].action_input.processedMessageIds).toEqual([first.messageId]);
        expect(ownerReplies[0].action_input.finalText).toBe('Initial answer.');
      }
      expect(errors).toEqual([]);
    } finally {
      releaseProvider(); releaseCleanup(); server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 25_000);

  it('produces a claimable, schema-valid envelope with the credential lifted off the turn', async () => {
    const org = await createTestOrganization();
    await enqueueMessage(messageFor(org.id), {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
    });

    const rows = await agentTurnRuns();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      run_type: 'agent_turn',
      status: 'pending',
      approval_status: 'auto',
      organization_id: org.id,
    });

    const envelope = rows[0].action_input as {
      turn: Record<string, unknown>;
      credential: string;
    };
    // Enqueued turns carry an empty native session; the claim supplies history.
    expect(Value.Check(AgentTurnPollPayloadSchema, { turn: envelope.turn })).toBe(true);

    expect(envelope.turn).toMatchObject({
      agent_id: AGENT_ID,
      conversation_id: 'conv-turn',
      message_id: 'msg-turn',
      message_text: 'what is the isolate lane?',
      provider: {
        api: 'anthropic-messages',
        provider: 'anthropic',
        // Lobu stores "claude/…"; the upstream only knows the bare id.
        model_id: 'claude-opus-4-8',
        base_url: `${GATEWAY_URL}/api/proxy/anthropic/a/${AGENT_ID}/o/${org.id}/u/user-turn`,
      },
      // Deny-all: the gateway proxy and nothing else.
      allowed_hosts: ['gateway.test.invalid'],
    });
    expect(envelope.turn.system_prompt).toBe(
      // The anti-fabrication and disclosure rules lead every turn, whatever
      // tools it carries: "do not claim you checked something unless you did".
      renderBaselineAgentPolicy() +
        '\n\n## Agent Identity\n\nI am the turn agent.\n\n## Agent Instructions\n\nAnswer briefly.\n\n' +
        // Policy text must match the tools this envelope actually offers.
        '## Built-In Tool Policies\n\n' +
        '### Structured User Choices\nTools: `ask_user`\n' +
        '- Use ask_user when you need the user to choose from a short list of options or approvals.\n' +
        '- Use plain text only for open-ended clarifications or when you need a free-form value.\n' +
        "- After calling ask_user, stop. The user's answer arrives as the next message.\n\n" +
        '### Share Created Files\nTools: `upload_file`\n' +
        '- If you create a file that helps answer the request, use upload_file so the user can access it in-thread.\n' +
        '- Never claim a file was sent unless upload_file actually succeeded in this turn.\n' +
        '- Never show sandbox:, workspace, or local filesystem links to the user as if they are downloadable attachments.\n\n' +
        '### Participate In Your Channels\nTools: `list_conversations`, `read_conversation`, `send_message`\n' +
        '- You can participate in chat channels you are bound to, even on a scheduled/automated run with no one messaging you. Call list_conversations to see them.\n' +
        '- To act in a channel: read_conversation to catch up on what people said, then send_message to post. Pass a conversation handle to post to the channel, or a thread handle (returned by a previous send_message) to reply in that thread.\n' +
        '- Only what you send_message reaches the channel — your normal reply text does not. Decide deliberately what and where to post; it is fine to post nothing.\n\n' +
        '## Workspace\n\n' +
        'Your in-memory file workspace is at /workspace; file tools act there when available.\n' +
        'Nothing written to that in-memory workspace persists after the turn ends.\n' +
        'Your bash tool uses the same in-memory workspace when available.\n' +
        'The in-memory environment has no network access and no package manager; use your other tools to reach data.\n' +
        'Nothing in the workspace is visible to the user: to show them a file you produced, call upload_file before the turn ends.\n\n' +
        // The guest applies this prompt verbatim, so Pi's own date line never
        // reaches the model; the retired lane sent one on every turn.
        `Current date: ${new Date().toISOString().slice(0, 10)}`
    );
    expect(envelope.turn.session_jsonl).toBe('');
    // Standard workspace tools are present; fixed shell safety lives in the guest.
    const tools = envelope.turn.tools as {
      definitions: unknown[];
      media: string[];
      builtin: string[];
    };
    expect(tools.definitions).toEqual([]);
    expect(tools.media).toEqual(['upload_file', 'generate_image', 'generate_audio']);
    expect(tools.builtin).toEqual(['bash', 'read', 'write', 'edit', 'grep', 'ls', 'find']);
    expect(tools).not.toHaveProperty('bash_policy');

    // The credential rides OUTSIDE the turn so the poll can lift it onto the
    // response's `credentials` and the worker can conceal it before the guest
    // ever sees a provider key.
    // No `executionMode` on an authoritative turn: `capture` suppresses side
    // effects and reports success anyway, so pinning it here would make the
    // agent claim it sent the message while doing nothing. Only a server-side
    // eval run carries it, derived by `buildWorkerTokenClaims` from the run row.
    const claims = verifyWorkerToken(envelope.credential);
    expect(claims).toMatchObject({ runId: rows[0].id });
    expect(claims).not.toHaveProperty('executionMode');
    expect(JSON.stringify(envelope.turn)).not.toContain('lobu_secret_');
  });

  it('seeds the enabled library skills that apply to the agent, in (sort_order, name) order', async () => {
    const org = await createTestOrganization();
    const content = 'x'.repeat(64_000);
    const owner = await createTestUser();
    await addUserToOrganization(owner.id, org.id, 'owner');
    const sdk = buildAgentsNamespace({
      organizationId: org.id, userId: owner.id, memberRole: 'owner', agentId: null,
      sourceContext: null, isAuthenticated: true, tokenType: 'session',
      scopedToOrg: true, allowCrossOrg: false, grantedOrganizationIds: null,
      directSearchFederation: false, scopes: ["mcp:read", "mcp:write", "mcp:admin"],
    }, {});
    await sdk.create({ agent_id: AGENT_ID, name: 'Skill execution' });
    await sdk.create({ agent_id: 'other-agent', name: 'Other agent' });
    const skill = (name: string, extra: Partial<Parameters<typeof createTestWorkspaceSkill>[0]> = {}) =>
      createTestWorkspaceSkill({ organizationId: org.id, name, ...extra });
    // Sort order wins over name; ties break by name.
    await skill('triage', { content, sortOrder: 0, appliesTo: [{ kind: 'agent', id: AGENT_ID }] });
    await skill('alpha-everyone', { content: 'Everyone.', sortOrder: 0 });
    await skill('kind-wide', { content: 'Every agent.', sortOrder: 0, appliesTo: [{ kind: 'agent', id: null }] });
    // Not delivered: disabled, archived, another agent's, an app's.
    await skill('disabled', { enabled: false, sortOrder: 0 });
    const archived = await skill('archived', { sortOrder: 0 });
    await getTestDb()`UPDATE workspace_skills SET archived_at = now() WHERE id = ${archived.id}`;
    await skill('other-agents', { sortOrder: 0, appliesTo: [{ kind: 'agent', id: 'other-agent' }] });
    await skill('apps-only', { sortOrder: 0, appliesTo: [{ kind: 'app', id: null }] });
    // 64 more behind them: the 64-skill cap cuts the tail.
    const extras = Array.from({ length: 64 }, (_, i) => ({
      name: `extra-${String(i).padStart(2, '0')}`, content: `Extra ${i}.`,
    }));
    for (const extra of extras) await skill(extra.name, { content: extra.content, sortOrder: 1 });

    const agentSettings = new AgentSettingsStore(createPostgresAgentConfigStore());
    await enqueueMessage(messageFor(org.id), {
      agentSettings,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    const turn = run.action_input.turn;
    expect(turn.skills).toEqual([
      { name: 'alpha-everyone', content: 'Everyone.' },
      { name: 'kind-wide', content: 'Every agent.' },
      { name: 'triage', content },
      ...extras.slice(0, 61),
    ]);
    expect(turn.system_prompt).toContain('/workspace/.skills');
    expect(Value.Check(AgentTurnPollPayloadSchema, { turn })).toBe(true);
  });

  it.each([
    { label: 'normal', skills: [{ name: 'frozen', content: 'Frozen instructions.' }], readable: true },
    { label: 'empty', skills: [], readable: true },
    { label: 'maximum name', skills: [{ name: 'x'.repeat(128), content: 'Frozen instructions.' }], readable: true },
    { label: 'dot', skills: [{ name: '.', content: 'Frozen instructions.' }], readable: false },
    { label: 'parent', skills: [{ name: '..', content: 'Frozen instructions.' }], readable: false },
    { label: 'long name', skills: [{ name: 'x'.repeat(129), content: 'Frozen instructions.' }], readable: false },
    { label: 'maximum UTF-8 bytes', skills: [{ name: 'utf8-a', content: 'é'.repeat(32_768) }, { name: 'utf8-b', content: 'é'.repeat(32_768) }], readable: true },
    { label: 'maximum count and bytes', skills: Array.from({ length: 16 }, (_, i) => ({ name: `pin-${i}`, content: 'x'.repeat(8_192) })), readable: true },
    { label: 'excess UTF-8 bytes', skills: [{ name: 'utf8-a', content: 'é'.repeat(32_768) }, { name: 'utf8-b', content: 'é'.repeat(32_769) }], readable: false },
    { label: 'excess count', skills: Array.from({ length: 17 }, (_, i) => ({ name: `pin-${i}`, content: 'Frozen instructions.' })), readable: false },
    { label: 'legacy oversized body', skills: [{ name: 'oversized', content: 'x'.repeat(64_001) }], readable: false },
    { label: 'legacy excess count', skills: Array.from({ length: 65 }, (_, i) => ({ name: `pin-${i}`, content: 'Frozen instructions.' })), readable: false },
    { label: 'duplicate names', skills: [{ name: 'same', content: 'First.' }, { name: 'same', content: 'Second.' }], readable: false },
  ])('an Automation run seeds its pinned skills or rejects an unreadable snapshot: $label', async ({ skills, readable }) => {
    // The live library must not re-enter a frozen Automation: editing or
    // disabling a skill after approval would change the instructions an
    // already-approved Automation runs, and unrelated live skills would join
    // the run. The isolate producer once read the agent's live skills
    // unconditionally, so both happened.
    const sql = getTestDb();
    const org = await createTestOrganization();
    const author = await createTestUser({ name: 'Pinned Author' });
    const [automation] = await sql<{ id: number }>`
      INSERT INTO automations (organization_id, created_by, automation_group_id, name, slug, managed_agent_id)
      VALUES (${org.id}, ${author.id}, 0, 'Pinned skills', 'pinned-skills', ${AGENT_ID})
      RETURNING id
    `;
    const automationId = Number(automation!.id);
    await sql`UPDATE automations SET automation_group_id = ${automationId} WHERE id = ${automationId}`;
    const [version] = await sql<{ id: number }>`
      INSERT INTO automation_versions (automation_id, version, name, created_by, prompt, skills)
      VALUES (${automationId}, 1, 'Pinned skills', ${author.id}, 'prompt',
        ${sql.json(skills)})
      RETURNING id
    `;
    const [runRow] = await sql<{ id: number }>`
      INSERT INTO runs (organization_id, run_type, queue_name, status, automation_id, approved_input)
      VALUES (${org.id}, 'automation', 'automations', 'running', ${automationId},
        ${sql.json({ version_id: Number(version!.id) })})
      RETURNING id
    `;

    // The live library holds a DIFFERENT skill that applies to everyone; it must not appear.
    await createTestWorkspaceSkill({ organizationId: org.id, name: 'edited-after-approval', content: 'Live drift.' });
    const liveSettings = {
      getSettings: async () => ({ identityMd: '', soulMd: '', userMd: '' }),
    } as unknown as AgentSettingsStore;

    const message = {
      ...messageFor(org.id),
      // The canonical correlation the resolver scopes its query by.
      conversationId: `${AGENT_ID}_automation_${automationId}_run_${Number(runRow!.id)}`,
    };
    // Even a human-admitted kickoff remains an Automation execution.
    const inputId = await sql.begin((tx) => insertQueueJob(tx as never, 'messages', message, {
      initiator: resolveRunInitiator({ userId: author.id }),
    }));
    const enqueue = () => enqueueAgentTurn(
      { ...message, runId: Number(inputId) },
      { agentSettings: liveSettings, catalog: catalogFor(claudeModule()), mcp: mcpFixture().mcp, gatewayUrl: GATEWAY_URL },
    );
    if (!readable) {
      await expect(enqueue()).rejects.toThrow(/malformed pinned skills/);
      expect(await agentTurnRuns()).toHaveLength(0);
      return;
    }
    await enqueue();

    const runs = await agentTurnRuns();
    const turn = runs[runs.length - 1]!.action_input.turn as { skills?: Array<{ name: string; content: string }> };
    expect(turn.skills ?? []).toEqual(skills);
    expect(runs.at(-1)).toMatchObject({
      initiator_kind: 'automation',
      initiator_ref: { automation_id: automationId, run_id: Number(runRow!.id) },
      created_by_user_id: null,
    });
  });

  it('advertises seeded inputs with the standard workspace tools', async () => {
    const org = await createTestOrganization();
    const message = messageFor(org.id);
    message.platformMetadata = {
      files: [{ id: 'art-doc', name: 'report.pdf', mimetype: 'application/pdf' }],
    };
    await enqueueMessage(message, {
      agentSettings: settingsStore,
      artifacts: fakeArtifacts(),
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    const turn = run.action_input.turn;
    expect(turn.tools.builtin).toContain('read');
    expect(turn.message_files[0].data).toBe(Buffer.from('%PDF').toString('base64'));
    expect(turn.system_prompt).toContain('/workspace/input');
  });

  it('hands the turn its tools, its one credential being a worker token both gateway routes accept', async () => {
    const org = await createTestOrganization();
    const fixture = mcpFixture();
    fixture.mcp.configService = new McpConfigService({
      lobuMemory: {
        resolveOrgSlug: async (_agentId, organizationId) =>
          organizationId === org.id ? org.slug : null,
      },
    });
    const message = messageFor(org.id);
    message.platformMetadata = { connectionId: 'conn-turn' };
    await enqueueMessage(message, {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      mcp: fixture.mcp,
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    const envelope = run.action_input as {
      turn: { tools?: Record<string, unknown>; system_prompt: string; memory?: { mcp_id: string; agent_id: string } };
      credential: string;
    };
    expect(Value.Check(AgentTurnPollPayloadSchema, { turn: envelope.turn })).toBe(true);
    // Derive the mount through the real config service so a producer-side
    // identifier mismatch cannot silently disable automatic recall/capture.
    expect(envelope.turn.memory).toEqual({ mcp_id: 'lobu-memory', agent_id: AGENT_ID });
    expect(await fixture.mcp.configService.getHttpServer(
      envelope.turn.memory!.mcp_id, AGENT_ID, org.id,
    )).toMatchObject({ id: 'lobu-memory', internal: true });

    // The credential is a worker token minted for THIS agent, user, org and
    // conversation: the secret proxy binds it to the agent in the proxy URL and
    // the MCP route authenticates it, so the guest holds exactly one secret.
    const claims = verifyWorkerToken(envelope.credential);
    expect(claims).toMatchObject({
      agentId: AGENT_ID,
      userId: 'user-turn',
      organizationId: org.id,
      conversationId: 'conv-turn',
      channelId: 'api_user-turn',
      connectionId: 'conn-turn',
      messageId: 'msg-turn',
      deploymentName: 'agent-turn:msg-turn',
    });
    expect(JSON.stringify(envelope.turn)).not.toContain(envelope.credential);

    // Discovery ran as the turn's own identity, with the same token.
    expect(fixture.listed).toEqual([
      { mcpId: 'lobu-memory', agentId: AGENT_ID, token: envelope.credential },
    ]);
    expect(envelope.turn.tools).toMatchObject({
      gateway_url: GATEWAY_URL,
      builtin: ['bash', 'read', 'write', 'edit', 'grep', 'ls', 'find'],
      definitions: [
        {
          mcp_id: 'lobu-memory',
          name: 'query_sdk',
          description: 'Read data',
          input_schema: { type: 'object', properties: { code: { type: 'string' } } },
        },
        {
          mcp_id: 'lobu-memory',
          name: 'run_sdk',
          description: 'Write data',
          input_schema: { type: 'object', properties: { code: { type: 'string' } } },
        },
        // No description and no schema published: the same defaults
        // `@lobu/plugin-mcp` fills in.
        {
          mcp_id: 'lobu-memory',
          name: 'query_sql',
          description: 'MCP tool from lobu-memory',
          input_schema: { type: 'object', properties: {} },
        },
      ],
    });
    // The server's own instructions join the prompt after the agent layers.
    expect(envelope.turn.system_prompt.endsWith(
      `\n\nUse query_sdk before run_sdk.\n\nCurrent date: ${new Date().toISOString().slice(0, 10)}`,
    )).toBe(true);
  });

  it('makes an unlinked chat sender reply-only: no actor, no Lobu tools, and a link instruction', async () => {
    const org = await createTestOrganization();
    const fixture = mcpFixture();
    await enqueueMessage({
      ...messageFor(org.id),
      userId: 'U0UNLINKED',
      platform: 'slack',
      platformMetadata: { connectionId: 'conn-slack-1', teamId: 'T0REPLYONLY' },
    }, {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      mcp: fixture.mcp,
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    const envelope = run.action_input as {
      turn: { tools?: { definitions?: unknown[] }; system_prompt: string; memory?: unknown };
      credential: string;
    };
    expect(verifyWorkerToken(envelope.credential)).toMatchObject({ userId: 'U0UNLINKED', platform: 'slack' });
    expect(verifyWorkerToken(envelope.credential)?.actorUserId).toBeUndefined();
    // Nothing was discovered against a token the MCP lane would refuse.
    expect(fixture.listed).toEqual([]);
    expect(envelope.turn.tools?.definitions).toEqual([]);
    expect(envelope.turn.memory).toBeUndefined();
    expect(envelope.turn.system_prompt).toContain(chatTurnAccessInstructions('reply_only'));
    expect(verifyWorkerToken(envelope.credential)?.chatAccess).toBe('reply_only');
    expect(run).toMatchObject({
      initiator_kind: 'agent_session', created_by_user_id: null,
      initiator_ref: { agent_id: AGENT_ID, user_id: null, platform_user_id: 'U0UNLINKED', platform_team_id: 'T0REPLYONLY' },
    });
    expect(run.initiator_ref).not.toHaveProperty('member_user_id');
  });

  it('runs a vouched unlinked sender with org-shared tools and the org-shared access section', async () => {
    const org = await createTestOrganization();
    const fixture = mcpFixture();
    await enqueueMessage({
      ...messageFor(org.id),
      userId: 'U0TEAMMATE',
      platform: 'slack',
      teamId: 'slack:T0TEAMBOT',
      platformMetadata: { connectionId: 'conn-slack-1', teamId: 'T0TEAMBOT', isDirect: false, senderVouched: true },
    }, {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      mcp: fixture.mcp,
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    const envelope = run.action_input as {
      turn: { system_prompt: string; tools?: { gateway?: string[]; media?: string[] } };
      credential: string;
    };
    const claims = verifyWorkerToken(envelope.credential);
    expect(claims).toMatchObject({ userId: 'U0TEAMMATE', chatAccess: 'org_shared' });
    expect(claims?.actorUserId).toBeUndefined();
    expect(fixture.listed).toEqual([{ mcpId: 'lobu-memory', agentId: AGENT_ID, token: envelope.credential }]);
    expect(envelope.turn.system_prompt).toContain(chatTurnAccessInstructions('org_shared'));
    // Unchanged gateway surface: the relay tools a team bot uses stay offered.
    expect(envelope.turn.tools?.gateway).toEqual(expect.arrayContaining(['list_conversations', 'read_conversation', 'send_message']));
  });

  it('confines a public-org stranger to its own thread: no conversation, media, or memory hooks', async () => {
    const org = await createTestOrganization({ visibility: 'public' });
    const fixture = mcpFixture();
    await enqueueMessage({
      ...messageFor(org.id),
      userId: 'U0VISITOR',
      platform: 'slack',
      platformMetadata: { connectionId: 'conn-slack-1', teamId: 'T0OTHER', isDirect: true },
    }, {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      mcp: fixture.mcp,
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    const envelope = run.action_input as {
      turn: { system_prompt: string; memory?: unknown; tools?: { gateway?: string[]; media?: string[] } };
      credential: string;
    };
    expect(verifyWorkerToken(envelope.credential)?.chatAccess).toBe('public_visitor');
    expect(envelope.turn.system_prompt).toContain(chatTurnAccessInstructions('public_visitor'));
    expect(envelope.turn.memory).toBeUndefined();
    expect(envelope.turn.tools?.media).toEqual([]);
    expect(envelope.turn.tools?.gateway).not.toContain('read_conversation');
    expect(envelope.turn.tools?.gateway).not.toContain('send_message');
  });

  it.each([
    ['public', 'public_visitor'],
    ['private', 'reply_only'],
  ] as const)('a %s workspace %s turn names its unlinked sender per turn, never in the cached prompt', async (visibility, access) => {
    const org = await createTestOrganization({ visibility });
    await enqueueMessage({
      ...messageFor(org.id),
      userId: 'U0UNLINKED',
      platform: 'slack',
      platformMetadata: {
        connectionId: 'conn-slack-1', teamId: 'T0OTHER', isDirect: true,
        senderDisplayName: 'Synthetic Visitor',
      },
    }, {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      mcp: mcpFixture().mcp,
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    const envelope = run.action_input as { turn: { system_prompt: string; ephemeral_context?: string }; credential: string };
    expect(verifyWorkerToken(envelope.credential)?.chatAccess).toBe(access);
    expect(envelope.turn.ephemeral_context).toBe(chatTurnUnlinkedSenderContext('Synthetic Visitor'));
    expect(envelope.turn.system_prompt).not.toContain('Synthetic Visitor');
    expect(envelope.turn.system_prompt).toContain('do not give linking or joining instructions');
  });

  it('signs a linked channel sender as org_shared with the member as attribution, and discovers tools', async () => {
    await seedSystemEntityTypes();
    const org = await createTestOrganization();
    const member = await createTestUser({ email: 'turn-linked-member@example.test' });
    await addUserToOrganization(member.id, org.id, 'member');
    await linkChatIdentityInGraph({
      organizationId: org.id, userId: member.id, platform: 'slack', teamId: 'T0LINKED', platformUserId: 'U0LINKED',
    });
    const fixture = mcpFixture();
    await enqueueMessage({
      ...messageFor(org.id),
      userId: 'U0LINKED',
      platform: 'slack',
      // The bridge's top-level team is a routing key; the native team rides metadata.
      teamId: 'slack:T0LINKED',
      platformMetadata: { connectionId: 'conn-slack-1', teamId: 'T0LINKED' },
    }, {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      mcp: fixture.mcp,
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    const envelope = run.action_input as { turn: { system_prompt: string; provider: { base_url: string } }; credential: string };
    expect(envelope.turn.provider.base_url).not.toContain('/u/');
    // A channel turn: the member is attribution only; the turn is org_shared.
    expect(verifyWorkerToken(envelope.credential)).toMatchObject({ userId: 'U0LINKED', actorUserId: member.id, chatAccess: 'org_shared' });
    expect(verifyWorkerToken(envelope.credential)?.chatSenderWorkspaces).toBeUndefined();
    expect(fixture.listed).toEqual([{ mcpId: 'lobu-memory', agentId: AGENT_ID, token: envelope.credential }]);
    expect(envelope.turn.system_prompt).toContain(chatTurnAccessInstructions('org_shared'));
    expect(envelope.turn.system_prompt).not.toContain('workspace by default');
    expect(run).toMatchObject({
      initiator_kind: 'agent_session', created_by_user_id: null,
      initiator_ref: { agent_id: AGENT_ID, user_id: null, member_user_id: member.id, platform_user_id: 'U0LINKED', platform_team_id: 'T0LINKED' },
    });
  });

  it('tells a linked DM member turn who is speaking and that its tools act as them', async () => {
    await seedSystemEntityTypes();
    const org = await createTestOrganization();
    const member = await createTestUser({ email: 'turn-dm-member@example.test', name: 'Synthetic Member' });
    await addUserToOrganization(member.id, org.id, 'member');
    await linkChatIdentityInGraph({
      organizationId: org.id, userId: member.id, platform: 'slack', teamId: 'T0DMMEMBER', platformUserId: 'U0DMMEMBER',
    });
    await enqueueMessage({
      ...messageFor(org.id),
      userId: 'U0DMMEMBER',
      platform: 'slack',
      teamId: 'slack:T0DMMEMBER',
      platformMetadata: { connectionId: 'conn-slack-1', teamId: 'T0DMMEMBER', isDirect: true },
    }, {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      mcp: mcpFixture().mcp,
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    const envelope = run.action_input as { turn: { system_prompt: string; ephemeral_context?: string }; credential: string };
    const provider = (run.action_input as { turn: { provider: { base_url: string } } }).turn.provider;
    expect(provider.base_url).toContain(`/u/${member.id}`);
    expect(provider.base_url).not.toContain('U0DMMEMBER');
    expect(verifyWorkerToken(envelope.credential)).toMatchObject({
      actorUserId: member.id, chatAccess: 'member', chatSenderWorkspaces: true,
    });
    // A DM member's turn may reach the sender's other workspaces, so it is
    // told which workspace is home.
    expect(envelope.turn.system_prompt).toContain(chatTurnAccessInstructions('member', { homeWorkspaceSlug: org.slug }));
    expect(envelope.turn.system_prompt).toContain(`work in the ${JSON.stringify(org.slug)} workspace by default`);
    // The sender is conversation-scoped, so it rides the per-turn context, never the cached prompt.
    expect(envelope.turn.system_prompt).not.toContain('Synthetic Member');
    expect(envelope.turn.ephemeral_context).toBe(chatTurnSenderContext({ name: 'Synthetic Member', role: 'member' }));
    expect(run).toMatchObject({
      initiator_kind: 'agent_session', created_by_user_id: member.id,
      initiator_ref: { agent_id: AGENT_ID, user_id: member.id, platform_user_id: 'U0DMMEMBER', platform_team_id: 'T0DMMEMBER' },
    });
    // Attribution is frozen even if today's membership changes later.
    await getTestDb()`DELETE FROM member WHERE "userId" = ${member.id} AND "organizationId" = ${org.id}`;
    expect((await agentTurnRuns())[0]).toMatchObject({ created_by_user_id: member.id, initiator_ref: { user_id: member.id } });
  });

  it.each([
    ['owner', 'Synthetic Owner', '"Synthetic Owner", an owner'],
    ['admin', 'Synthetic Admin', '"Synthetic Admin", an admin'],
    ['admin', '   ', 'a person, an admin'],
  ])('names a linked %s with display name %j', async (role, name, senderDescription) => {
    await seedSystemEntityTypes();
    const org = await createTestOrganization();
    const member = await createTestUser({ email: 'turn-dm-role@example.test', name });
    const otherOrg = await createTestOrganization();
    await addUserToOrganization(member.id, otherOrg.id, 'member');
    await addUserToOrganization(member.id, org.id, role);
    await linkChatIdentityInGraph({
      organizationId: org.id, userId: member.id, platform: 'slack', teamId: 'T0DMROLE', platformUserId: 'U0DMROLE',
    });
    await enqueueMessage({
      ...messageFor(org.id),
      userId: 'U0DMROLE',
      platform: 'slack',
      teamId: 'slack:T0DMROLE',
      platformMetadata: { connectionId: 'conn-slack-1', teamId: 'T0DMROLE', isDirect: true },
    }, {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      mcp: mcpFixture().mcp,
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    const { turn } = run.action_input as { turn: { system_prompt: string; ephemeral_context?: string } };
    expect(turn.ephemeral_context).toBe(
      `This message is from ${senderDescription} of this workspace, verified through their linked chat account.`,
    );
    expect(turn.system_prompt).not.toContain(senderDescription);
  });

  it('refreshes the sender role and omits senders whose membership was removed', async () => {
    const org = await createTestOrganization();
    const member = await createTestUser({ name: 'Synthetic Sender' });
    await addUserToOrganization(member.id, org.id, 'owner');
    expect(await chatTurnSender(member.id, org.id)).toEqual({ name: 'Synthetic Sender', role: 'owner' });

    const sql = getTestDb();
    await sql`UPDATE member SET role = 'member' WHERE "userId" = ${member.id} AND "organizationId" = ${org.id}`;
    expect(await chatTurnSender(member.id, org.id)).toEqual({ name: 'Synthetic Sender', role: 'member' });

    await sql`DELETE FROM member WHERE "userId" = ${member.id} AND "organizationId" = ${org.id}`;
    expect(await chatTurnSender(member.id, org.id)).toBeUndefined();
    expect(await chatTurnSender(undefined, org.id)).toBeUndefined();
  });

  it('never cuts an admitted Automation preamble to fit the sender line', async () => {
    await seedSystemEntityTypes();
    const org = await createTestOrganization();
    const member = await createTestUser({ email: 'turn-dm-automation@example.test', name: 'Synthetic Member' });
    await addUserToOrganization(member.id, org.id, 'member');
    await linkChatIdentityInGraph({
      organizationId: org.id, userId: member.id, platform: 'slack', teamId: 'T0DMAUTO', platformUserId: 'U0DMAUTO',
    });
    const short = 'Automation ID: 1\nFollow these Automation instructions for this turn:\nreply';
    // The planner admits a preamble up to the full cap; the name must not displace any of it.
    const full = `Automation ID: 2\n${'x'.repeat(2_048 - 'Automation ID: 2\n'.length)}`;
    await enqueueMessage({
      ...messageFor(org.id),
      userId: 'U0DMAUTO',
      platform: 'slack',
      teamId: 'slack:T0DMAUTO',
      platformMetadata: { connectionId: 'conn-slack-1', teamId: 'T0DMAUTO', isDirect: true },
      ephemeralContext: short,
    }, {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      mcp: mcpFixture().mcp,
      gatewayUrl: GATEWAY_URL,
    });

    await enqueueMessage({
      ...messageFor(org.id),
      messageId: 'msg-turn-full',
      userId: 'U0DMAUTO',
      platform: 'slack',
      teamId: 'slack:T0DMAUTO',
      platformMetadata: { connectionId: 'conn-slack-1', teamId: 'T0DMAUTO', isDirect: true },
      ephemeralContext: full,
    }, {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      mcp: mcpFixture().mcp,
      gatewayUrl: GATEWAY_URL,
    });

    const contexts = (await agentTurnRuns()).map((run) =>
      (run.action_input as { turn: { ephemeral_context?: string } }).turn.ephemeral_context);
    expect(contexts).toEqual([`${short}\n\n${chatTurnSenderContext({ name: 'Synthetic Member', role: 'member' })}`, full]);
  });

  it('gives a turn with no chat sender no access section and no sender line', async () => {
    const org = await createTestOrganization();
    await enqueueMessage(messageFor(org.id), {
      agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()),
      mcp: mcpFixture().mcp, gatewayUrl: GATEWAY_URL,
    });
    const [run] = await agentTurnRuns();
    const turn = (run.action_input as { turn: { system_prompt: string; ephemeral_context?: string } }).turn;
    expect(turn.system_prompt).not.toContain('## Workspace access');
    expect(turn.ephemeral_context).toBeUndefined();
  });

  it('omits instructions from an MCP server with no tools', async () => {
    const org = await createTestOrganization();
    expect(await enqueueMessage(messageFor(org.id), {
      agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()),
      mcp: mcpFixture({ empty: true }).mcp, gatewayUrl: GATEWAY_URL,
    })).toBeUndefined();
    const [run] = await agentTurnRuns();
    expect(run.action_input.turn.tools.definitions).toEqual([]);
    expect(run.action_input.turn.system_prompt).not.toContain('Use query_sdk before run_sdk.');
  });

  /**
   * One queued Automation run and the message its dispatcher posts for it,
   * built by the dispatcher's own `buildDispatchMessage`.
   */
  async function automationMessage(
    execution: 'window' | 'turn' = 'window',
    run: { organizationId?: string; instructions?: string; signals?: Array<Record<string, unknown>> } = {},
  ) {
    const sql = getTestDb();
    const org = run.organizationId ? { id: run.organizationId } : await createTestOrganization();
    const author = await createTestUser({ name: 'Tool Policy Author' });
    const instructions = run.instructions ?? 'Complete the window.';
    const [automation] = await sql<{ id: number }>`
      INSERT INTO automations (organization_id, created_by, automation_group_id, name, slug, managed_agent_id)
      VALUES (${org.id}, ${author.id}, 0, 'Tool policy', 'tool-policy', ${AGENT_ID}) RETURNING id
    `;
    const automationId = Number(automation!.id);
    await sql`UPDATE automations SET automation_group_id = ${automationId} WHERE id = ${automationId}`;
    const [version] = await sql<{ id: number }>`
      INSERT INTO automation_versions (automation_id, version, name, created_by, prompt, skills)
      VALUES (${automationId}, 1, 'Tool policy', ${author.id}, ${instructions}, ${sql.json([])}) RETURNING id
    `;
    const payload = {
      automation_id: automationId, agent_id: AGENT_ID, version_id: Number(version!.id),
      window_start: '2026-01-01T00:00:00.000Z', window_end: '2026-01-02T00:00:00.000Z',
      dispatch_source: run.signals ? 'event' as const : 'scheduled' as const,
      trigger_execution: execution,
      ...(run.signals ? { trigger_signals: run.signals } : {}),
    };
    const [queued] = await sql<{ id: number }>`
      INSERT INTO runs (organization_id, run_type, queue_name, status, automation_id, approved_input)
      VALUES (${org.id}, 'automation', 'automations', 'running', ${automationId}, ${sql.json(payload)}) RETURNING id
    `;
    return {
      ...messageFor(org.id),
      conversationId: `${AGENT_ID}_automation_${automationId}_run_${Number(queued!.id)}`,
      platformMetadata: { source: 'automation-run' },
      messageText: buildDispatchMessage({
        automationId, runId: Number(queued!.id), agentId: AGENT_ID,
        payload: payload as Parameters<typeof buildDispatchMessage>[0]['payload'],
        automationInstructions: instructions,
      }),
    };
  }

  const connectorSignal = {
    connector_key: 'synthetic', event_type: 'message', delivery_id: 'synthetic-delivery',
    label: 'Quarterly vendor report', input_text: 'The Cerulean contract renewal is due on 31 March.',
  };
  const workspaceSignal = {
    kind: 'event', source: 'workspace', event_id: 7, event_type: 'note', delivery_id: 'synthetic-pointer',
    occurred_at: '2026-01-01T00:00:00.000Z', root_event_ids: [7], causal_automation_ids: [], depth: 1,
  };
  const instructions = 'Flag reports that mention a renewal deadline.';

  it.each([
    { label: 'a connector event by what the event says, then its instructions', execution: 'turn' as const,
      signals: [connectorSignal], instructions,
      expected: [connectorSignal.label, connectorSignal.input_text, instructions] },
    { label: 'a workspace event pointer by its instructions', execution: 'turn' as const,
      signals: [workspaceSignal], instructions, expected: [instructions] },
    { label: 'a window by its instructions', execution: 'window' as const, instructions, expected: [instructions] },
    { label: 'nothing when it has neither event text nor instructions', execution: 'window' as const,
      instructions: '', expected: [] },
  ])('an Automation run recalls $label', async ({ execution, signals, instructions, expected }) => {
    const message = await automationMessage(execution, { instructions, ...(signals ? { signals } : {}) });
    expect(await enqueueMessage(message, {
      agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()),
      mcp: mcpFixture().mcp, gatewayUrl: GATEWAY_URL,
    })).toBeUndefined();
    const [run] = await agentTurnRuns();
    const { message_text: prompt, memory } = run.action_input.turn as {
      message_text: string; memory: { recall_query?: string };
    };
    // The whole query, in order: every run of one Automation no longer
    // searches with the same opening lines of its dispatch prompt.
    expect(memory.recall_query).toBe(expected.join('\n'));
    if (expected.length > 0) expect(prompt.startsWith(memory.recall_query!)).toBe(false);
  });

  it.each(['toolsConfig', 'allowedTools', 'disallowedTools'])('rejects retired %s settings before inference', async (key) => {
    const message = await automationMessage();
    message.agentOptions = { ...message.agentOptions, [key]: {} };
    const result = await enqueueMessage(message, {
      agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()),
      mcp: mcpFixture().mcp, gatewayUrl: GATEWAY_URL,
    });
    expect(result).toEqual({ error: expect.stringContaining(`${key} was removed`) });
    expect(await agentTurnRuns()).toEqual([]);
  });

  it('reports failed Automation tool discovery', async () => {
    const result = await enqueueMessage(await automationMessage(), {
      agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()),
      mcp: mcpFixture({ fail: true }).mcp, gatewayUrl: GATEWAY_URL,
    });
    expect(result).toEqual({ error: expect.stringContaining('tool discovery failed') });
    expect(await agentTurnRuns()).toEqual([]);
  });

  it.each(['absent', 'other server'] as const)('refuses a missing memory mount (%s) even though other tools are available', async (kind) => {
    const result = await enqueueMessage(await automationMessage(), {
      agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL,
      ...(kind === 'other server' ? { mcp: mcpFixture({ serverId: 'synthetic-other' }).mcp } : {}),
    });
    expect(result).toEqual({ error: expect.stringContaining('required tools are unavailable') });
    expect(await agentTurnRuns()).toEqual([]);
  });

  it.each(['ordinary', 'turn'] as const)('provides standard tools for %s execution', async (kind) => {
    const message = kind === 'turn' ? await automationMessage('turn') : messageFor((await createTestOrganization()).id);
    expect(await enqueueMessage(message, {
      agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()),
      mcp: mcpFixture().mcp, gatewayUrl: GATEWAY_URL,
    })).toBeUndefined();
    const [run] = await agentTurnRuns();
    expect(run.action_input.turn.tools.definitions.map((tool: { name: string }) => tool.name)).toEqual(['query_sdk', 'run_sdk', 'query_sql']);
    expect(run.action_input.turn.tools.builtin).toContain('read');
    expect(run.action_input.turn.tools.builtin).toContain('bash');
  });

  it('admits a window with discovered memory tools', async () => {
    const message = await automationMessage();
    expect(await enqueueMessage(message, {
      agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()),
      mcp: mcpFixture().mcp, gatewayUrl: GATEWAY_URL,
    })).toBeUndefined();
    const [run] = await agentTurnRuns();
    expect(run.action_input.turn.tools.definitions.map((tool: { name: string }) => tool.name)).toEqual(['query_sdk', 'run_sdk', 'query_sql']);
  });

  it('hands the turn standard conversation tools addressed at this conversation', async () => {
    const org = await createTestOrganization();
    const message = messageFor(org.id);
    await enqueueMessage(message, {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    const turn = run.action_input.turn as {
      tools?: { gateway?: string[]; conversation?: Record<string, string> };
    };
    expect(Value.Check(AgentTurnPollPayloadSchema, { turn })).toBe(true);
    // Standard conversation tools travel as names only: the
    // routing and the schemas live in `@lobu/plugin-conversations`, which the
    // guest runs directly, so nothing about the tools crosses this wire.
    expect(turn.tools?.gateway).toEqual([
      'list_conversations',
      'read_conversation',
      'send_message',
      'present_event',
      'schedule_followup',
      'react',
      'edit_message',
      'delete_message',
      'ask_user',
    ]);
    // Every one of them addresses a channel, so the routing travels with them
    // rather than being inferred inside the isolate.
    expect(turn.tools?.conversation).toEqual({
      channel_id: message.channelId,
      conversation_id: message.conversationId,
      platform: message.platform,
    });
    // A person sent this message, so the guest asks for follow-up chips.
    expect((turn.tools as { follow_ups?: true }).follow_ups).toBe(true);
  });

  it.each([
    ['a scheduled job', { platformMetadata: { source: 'scheduled-job' } }],
    ['an internal thread', { platformMetadata: { source: 'internal' } }],
    ['an Automation run', { platformMetadata: { source: 'automation-run' } }],
  ])('offers no follow-up chips to %s, which no person is waiting on', async (_label, overrides) => {
    const org = await createTestOrganization();
    await enqueueMessage({ ...messageFor(org.id), ...overrides } as MessagePayload, {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    const turn = run.action_input.turn as { tools?: { follow_ups?: true } };
    expect(turn.tools?.follow_ups).toBeUndefined();
    expect(run).toMatchObject({ initiator_kind: 'agent_session', created_by_user_id: null, initiator_ref: { user_id: null } });
    expect(run.initiator_ref).not.toHaveProperty('member_user_id');
  });

  it.each([
    [WHATSAPP_WEB_PLATFORM, undefined],
    ['whatsapp', true],
  ])('asks for follow-up chips on %s only where it can show them as buttons', async (platform, expected) => {
    const org = await createTestOrganization();
    await enqueueMessage({ ...messageFor(org.id), platform } as MessagePayload, {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    const turn = run.action_input.turn as { tools?: { follow_ups?: true } };
    expect(turn.tools?.follow_ups).toBe(expected);
  });

  it('retains workspace tools when MCP is unavailable', async () => {
    const org = await createTestOrganization();
    const base = {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      gatewayUrl: GATEWAY_URL,
    };
    let produced = 0;
    const standardToolsOnly = async (memory?: { mcp_id: string; agent_id: string }) => {
      const rows = await agentTurnRuns();
      produced += 1;
      expect(rows).toHaveLength(produced);
      const turn = rows[produced - 1].action_input.turn as { tools?: { definitions: unknown[]; builtin?: string[] } };
      // Workspace tools ship independently of MCP discovery.
      // A configured memory mount survives discovery failure; no mount
      // leaves hooks absent. Recall/capture call the server independently.
      expect((turn as { memory?: unknown }).memory).toEqual(memory);
      expect(turn.tools?.definitions).toEqual([]);
      expect(turn.tools?.builtin).toEqual(['bash', 'read', 'write', 'edit', 'grep', 'ls', 'find']);
    };

    // No MCP surface wired.
    await enqueueMessage(messageFor(org.id), base);
    await standardToolsOnly();

    // A separate placeholder cannot enforce the signed capture policy.
    const before = (await agentTurnRuns()).length;
    await enqueueMessage(messageFor(org.id), {
      ...base,
      catalog: catalogFor(claudeModule({ buildCredentialPlaceholder: () => 'lobu_secret_11111111-2222-3333-4444-555555555555' })),
      mcp: mcpFixture().mcp,
    });
    expect(await agentTurnRuns()).toHaveLength(before);

    // Discovery failed: the turn still receives the standard tools.
    await enqueueMessage(messageFor(org.id), { ...base, mcp: mcpFixture({ fail: true }).mcp });
    await standardToolsOnly({ mcp_id: 'lobu-memory', agent_id: AGENT_ID });
  });

  it('uses provider-owned metadata for a model missing from the bundled registry', async () => {
    const org = await createTestOrganization();
    const metadata = vi.fn(async () => ({ contextWindow: 272000, reasoning: true, input: ['text', 'image'] as ('text' | 'image')[] }));
    const module = Object.assign(tokenEchoingModule(), { getModelMetadata: metadata });
    const message = messageFor(org.id);
    message.agentOptions = { model: 'claude/synthetic-new-model' };
    await enqueueMessage(message, { agentSettings: settingsStore, catalog: catalogFor(module), gatewayUrl: GATEWAY_URL });
    const [run] = await agentTurnRuns();
    expect(run.action_input.turn.compaction.context_window).toBe(272000);
    expect(run.action_input.turn.provider.reasoning).toBe(true);
    expect(metadata).toHaveBeenCalledWith(AGENT_ID, 'synthetic-new-model', expect.objectContaining({ organizationId: org.id, userId: 'user-turn' }));
  });

  it.each(['failure', 'invalid'])('retains registry defaults when provider metadata is %s', async (mode) => {
    const org = await createTestOrganization();
    const module = Object.assign(tokenEchoingModule(), { getModelMetadata: async () => {
      if (mode === 'failure') throw new Error('Synthetic catalog failure');
      return { contextWindow: -1, maxTokens: Number.NaN, input: [] };
    } });
    const message = messageFor(org.id);
    message.agentOptions = { model: 'claude/synthetic-new-model' };
    await enqueueMessage(message, { agentSettings: settingsStore, catalog: catalogFor(module), gatewayUrl: GATEWAY_URL });
    const [run] = await agentTurnRuns();
    // The producer's own DEFAULT_CONTEXT_WINDOW, unchanged by the junk answer.
    expect(run.action_input.turn.compaction.context_window).toBe(128000);
    expect(run.action_input.turn.provider.max_tokens).toBeUndefined();
    expect(run.action_input.turn.provider.reasoning).toBeUndefined();
  });

  it.each([
    { model: 'synthetic-new-model', fromProvider: undefined, expected: 65536 },
    { model: 'synthetic-new-model', fromProvider: 1000, expected: 1000 },
    { model: 'synthetic-invalid-limit', fromProvider: undefined, expected: undefined },
    { model: 'synthetic-unlisted', fromProvider: undefined, expected: undefined },
  ])('caps $model at $expected output tokens when its provider says $fromProvider', async ({ model, fromProvider, expected }) => {
    const org = await createTestOrganization();
    __resetModelsDevCacheForTests();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ 'synthetic-provider': { models: {
      'synthetic-new-model': { limit: { context: 1048576, output: 65536 } },
      'synthetic-invalid-limit': { limit: { output: '65536' } },
    } } })));
    try {
      const module = Object.assign(tokenEchoingModule(), {
        modelsDevId: 'synthetic-provider', getModelMetadata: async () => ({ maxTokens: fromProvider }),
      });
      const message = messageFor(org.id);
      message.agentOptions = { model: `claude/${model}` };
      await enqueueMessage(message, { agentSettings: settingsStore, catalog: catalogFor(module), gatewayUrl: GATEWAY_URL });
      const [run] = await agentTurnRuns();
      expect(run.action_input.turn.provider.max_tokens).toBe(expected);
    } finally {
      vi.unstubAllGlobals();
      __resetModelsDevCacheForTests();
    }
  });

  it('admits turns without refetching while the public model catalog is down', async () => {
    const org = await createTestOrganization();
    __resetModelsDevCacheForTests();
    let requests = 0;
    vi.stubGlobal('fetch', async () => { requests += 1; throw new Error('Synthetic outage'); });
    try {
      const module = Object.assign(tokenEchoingModule(), { modelsDevId: 'synthetic-provider' });
      for (const model of ['synthetic-new-model', 'synthetic-other-model']) {
        const message = messageFor(org.id);
        message.agentOptions = { model: `claude/${model}` };
        await enqueueMessage(message, { agentSettings: settingsStore, catalog: catalogFor(module), gatewayUrl: GATEWAY_URL });
      }
      const runs = await agentTurnRuns();
      expect(runs.map((run) => run.action_input.turn.provider.max_tokens)).toEqual([undefined, undefined]);
      expect(requests).toBe(1);
    } finally {
      vi.unstubAllGlobals();
      __resetModelsDevCacheForTests();
    }
  });

  it('never asks the provider about a model the registry already carries', async () => {
    // The lookup is a live call to the provider's own catalog on the
    // per-message admission path; a registry hit answers the same four fields
    // without it.
    const org = await createTestOrganization();
    const metadata = vi.fn(async () => ({ contextWindow: 999 }));
    const module = Object.assign(tokenEchoingModule(), { getModelMetadata: metadata });
    const message = messageFor(org.id);
    message.agentOptions = { model: 'claude/claude-sonnet-4-5-20250929' };
    await enqueueMessage(message, { agentSettings: settingsStore, catalog: catalogFor(module), gatewayUrl: GATEWAY_URL });
    const [run] = await agentTurnRuns();
    expect(metadata).not.toHaveBeenCalled();
    const registryModel = getModel('anthropic' as never, 'claude-sonnet-4-5-20250929' as never) as
      | { contextWindow?: number }
      | undefined;
    expect(run.action_input.turn.compaction.context_window).toBe(registryModel?.contextWindow);
  });

  it('passes native tool history and provider metadata to Pi without gateway rewriting', async () => {
    const org = await createTestOrganization();
    const sql = getTestDb();
    const at = new Date(Date.now() - 60_000).toISOString();
    let parentId: string | null = null;
    const entry = (id: string, message: Record<string, unknown>) => {
      const line = JSON.stringify({ type: 'message', id, parentId, timestamp: at, message });
      parentId = id;
      return line;
    };
    const assistant = (content: unknown[]) => ({
      role: 'assistant',
      content,
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude-opus-4-8',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'toolUse',
      timestamp: 1,
    });
    const snapshot = [
      JSON.stringify({ type: 'session', version: 3, id: 'prior', timestamp: at, cwd: '/w' }),
      // Interrupted tool history is passed through for Pi to repair.
      entry('orphan', { role: 'toolResult', toolCallId: 'toolu_00', toolName: 'query_sdk', content: [{ type: 'text', text: 'stale' }], isError: false, timestamp: 1 }),
      entry('u1', { role: 'user', content: 'how many entities?', timestamp: 1 }),
      entry('a1', assistant([
        { type: 'thinking', thinking: 'let me count', thinkingSignature: 'sig' },
        { type: 'toolCall', id: 'toolu_01', name: 'query_sdk', arguments: { code: 'entities.count()' } },
      ])),
      entry('t1', { role: 'toolResult', toolCallId: 'toolu_01', toolName: 'query_sdk', content: [{ type: 'text', text: '3 entities' }], isError: false, timestamp: 1 }),
      entry('a2', { ...assistant([{ type: 'text', text: 'There are 3.' }]), stopReason: 'stop' }),
      entry('u2', { role: 'user', content: 'and companies?', timestamp: 1 }),
      // The last turn died mid-call; the gateway must preserve this entry too.
      entry('a3', assistant([{ type: 'toolCall', id: 'toolu_02', name: 'query_sdk', arguments: {} }])),
      '',
    ].join('\n');
    const [prior] = await sql<{ id: number }>`
      INSERT INTO runs (run_type, status, organization_id, created_at, completed_at, run_at)
      VALUES ('chat_message', 'completed', ${org.id}, ${at}, ${at}, ${at})
      RETURNING id
    `;
    await sql`
      INSERT INTO agent_transcript_snapshot
        (organization_id, agent_id, conversation_id, run_id, snapshot_jsonl, byte_size, terminal_status, created_at)
      VALUES (${org.id}, ${AGENT_ID}, 'conv-turn', ${prior.id}, ${snapshot}, ${Buffer.byteLength(snapshot)}, 'completed', ${at})
    `;

    await enqueueMessage(messageFor(org.id), {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      mcp: mcpFixture().mcp,
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    expect((run.action_input.turn as Record<string, unknown>).session_jsonl).toBe('');
    const claimed = await (await pollFleet('fleet-native-history', { agent_turn: true })).json();
    // Pi owns branch replay, provider conversion and interrupted tool repair.
    // The gateway preserves the complete native session, including signatures.
    expect(claimed.payload.turn.session_jsonl).toBe(snapshot);
    expect(claimed.payload.turn).not.toHaveProperty('messages');
    expect(claimed.payload.turn).not.toHaveProperty('message_entry_ids');
    expect(claimed.payload.turn.memory_flush).not.toHaveProperty('due');
  });

  it('passes the whole native session with compaction and memory state at claim time', async () => {
    const org = await createTestOrganization();
    const sql = getTestDb();
    const at = new Date(Date.now() - 60_000).toISOString();
    const entry = (id: string, parentId: string | null, message: Record<string, unknown>) =>
      JSON.stringify({ type: 'message', id, parentId, timestamp: at, message });
    const reply = (text: string) => ({
      role: 'assistant',
      content: [{ type: 'text', text }],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude-opus-4-8',
      stopReason: 'stop',
      timestamp: 1,
    });
    // Forty turns — far past the twelve messages the lane used to keep — with a
    // compaction in the middle, exactly as pi's SessionManager writes one.
    const lines: string[] = [JSON.stringify({ type: 'session', version: 3, id: 'long', timestamp: at, cwd: '/w' })];
    let parent: string | null = null;
    for (let i = 0; i < 10; i++) {
      lines.push(entry(`u${i}`, parent, { role: 'user', content: `question ${i}`, timestamp: 1 }));
      lines.push(entry(`a${i}`, `u${i}`, reply(`answer ${i}`)));
      parent = `a${i}`;
    }
    lines.push(
      JSON.stringify({
        type: 'compaction',
        id: 'c1',
        parentId: parent,
        timestamp: at,
        summary: 'The first eight exchanges were small talk.',
        firstKeptEntryId: 'u8',
        tokensBefore: 90000,
      })
    );
    // This cycle already flushed: the subprocess lane's own state entry.
    lines.push(
      JSON.stringify({
        type: 'custom',
        id: 'flush1',
        parentId: 'c1',
        timestamp: at,
        customType: 'lobu.memory_flush_state',
        data: { compactionCount: 1, outcome: 'stored', timestamp: 1 },
      })
    );
    parent = 'flush1';
    for (let i = 10; i < 40; i++) {
      lines.push(entry(`u${i}`, parent, { role: 'user', content: `question ${i}`, timestamp: 1 }));
      lines.push(entry(`a${i}`, `u${i}`, reply(`answer ${i}`)));
      parent = `a${i}`;
    }
    const snapshot = `${lines.join('\n')}\n`;
    const [prior] = await sql<{ id: number }>`
      INSERT INTO runs (run_type, status, organization_id, created_at, completed_at, run_at)
      VALUES ('chat_message', 'completed', ${org.id}, ${at}, ${at}, ${at})
      RETURNING id
    `;
    await sql`
      INSERT INTO agent_transcript_snapshot
        (organization_id, agent_id, conversation_id, run_id, snapshot_jsonl, byte_size, terminal_status, created_at)
      VALUES (${org.id}, ${AGENT_ID}, 'conv-turn', ${prior.id}, ${snapshot}, ${Buffer.byteLength(snapshot)}, 'completed', ${at})
    `;

    await enqueueMessage(messageFor(org.id), {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      mcp: mcpFixture().mcp,
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    expect((run.action_input.turn as Record<string, unknown>).session_jsonl).toBe('');
    const claimed = await (await pollFleet('fleet-native-compacted', { agent_turn: true })).json();
    const turn = claimed.payload.turn;
    expect(turn.session_jsonl).toBe(snapshot);
    expect(turn.compaction).toMatchObject({ enabled: true, reserve_tokens: 16384, keep_recent_tokens: 20000 });
    expect(turn.compaction.context_window).toBeGreaterThan(16384);
    expect(turn.memory_flush).toMatchObject({ enabled: true, soft_threshold_tokens: 4000 });
    expect(turn.memory_flush).not.toHaveProperty('due');
  });

  it('reads the latest native snapshot when a queued turn is claimed', async () => {
    const org = await createTestOrganization();
    const sql = getTestDb();
    const dependencies = { agentSettings: settingsStore, catalog: catalogFor(claudeModule()), gatewayUrl: GATEWAY_URL };
    const firstSource = await admittedMessage(messageFor(org.id));
    const secondSource = await admittedMessage({ ...messageFor(org.id), messageId: 'queued-second' });
    await enqueueAgentTurn(firstSource, dependencies);
    await enqueueAgentTurn(secondSource, dependencies);
    const [first, second] = await agentTurnRuns();
    expect(first.id).toBeGreaterThan(secondSource.runId!);
    const firstClaim = await pollFleet('fleet-native-first', { agent_turn: true });
    expect((await firstClaim.json()).run_id).toBe(first.id);
    const session = nativeSession();
    const completed = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: first.id, worker_id: 'fleet-native-first', status: 'completed', text: 'the isolate answer', session_jsonl: session,
    });
    expect((await completed.json()).status).toBe('completed');
    const secondClaim = await pollFleet('fleet-native-second', { agent_turn: true });
    const claimed = await secondClaim.json();
    expect(claimed.run_id).toBe(second.id);
    expect(claimed.payload.turn.session_jsonl).toBe(session);
    expect(claimed.payload.turn).not.toHaveProperty('messages');
    expect(claimed.payload.turn).not.toHaveProperty('message_entry_ids');
    expect(claimed.payload.turn.memory_flush).not.toHaveProperty('due');
  });

  it('trims the persisted session to its latest compaction when it outgrows the cap', async () => {
    // Pi's session log is append-only, so a conversation that has crossed the
    // cap crosses it again on every later turn: failing the completion here
    // handed the user a raw internal error and then failed every message
    // after it, since each one re-hydrated the same last stored snapshot.
    const org = await createTestOrganization();
    const sql = getTestDb();
    const dependencies = { agentSettings: settingsStore, catalog: catalogFor(claudeModule()), gatewayUrl: GATEWAY_URL };
    await enqueueAgentTurn(await admittedMessage(messageFor(org.id)), dependencies);
    await enqueueAgentTurn(await admittedMessage({ ...messageFor(org.id), messageId: 'after-trim' }), dependencies);
    const [first, second] = await agentTurnRuns();
    expect((await (await pollFleet('fleet-oversize', { agent_turn: true })).json()).run_id).toBe(first.id);
    const message = (id: string, parentId: string | null, role: string, text: string) => ({
      type: 'message', id, parentId, message: { role, content: [{ type: 'text', text }], timestamp: 1 },
    });
    // Ten exchanges, one of them alone larger than the cap, then the compaction
    // pi wrote for them: it keeps `u8` onward and summarised the rest.
    const before = Array.from({ length: 10 }, (_v, i) => [
      message(`u${i}`, i === 0 ? null : `a${i - 1}`, 'user', i === 3 ? 'x'.repeat(4 * 1024 * 1024) : `question ${i}`),
      message(`a${i}`, `u${i}`, 'assistant', `answer ${i}`),
    ]).flat();
    const compaction = { type: 'compaction', id: 'c1', parentId: 'a9', summary: 'The first eight exchanges were small talk.', firstKeptEntryId: 'u8', tokensBefore: 90_000 };
    const after = [message('u10', 'c1', 'user', 'what is the isolate lane?'), message('a10', 'u10', 'assistant', 'the isolate answer')];
    const completed = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: first.id, worker_id: 'fleet-oversize', status: 'completed', text: 'the isolate answer',
      session_jsonl: nativeSession([...before, compaction, ...after]),
    });
    expect((await completed.json()).status).toBe('completed');

    // Exactly what pi still sends the model, and nothing it no longer does: the
    // kept exchanges from `u8` (now the root), the summary, and everything
    // after it. The row is the trimmed log, and the run row keeps the same.
    const trimmed = nativeSession([{ ...before[16]!, parentId: null }, ...before.slice(17), compaction, ...after]);
    const [snapshot] = await sql`SELECT snapshot_jsonl, byte_size FROM agent_transcript_snapshot WHERE run_id = ${first.id}`;
    expect(snapshot.snapshot_jsonl).toBe(trimmed);
    expect(snapshot.byte_size).toBe(Buffer.byteLength(trimmed));
    const row = await runRow(first.id);
    expect(row.status).toBe('completed');
    expect(row.output_tail).toBe('the isolate answer');
    expect(row.action_input.result).toMatchObject({ session_jsonl: trimmed });
    const [reply] = await sql`SELECT action_input FROM runs WHERE queue_name = 'thread_response' AND action_input->>'finalText' = 'the isolate answer'`;
    expect(reply.action_input).toMatchObject({ conversationId: 'conv-turn', finalText: 'the isolate answer' });
    // And the next turn resumes from it rather than failing the same way.
    const claimed = await (await pollFleet('fleet-after-trim', { agent_turn: true })).json();
    expect(claimed.run_id).toBe(second.id);
    expect(claimed.payload.turn.session_jsonl).toBe(trimmed);
  });

  it.each(['user', 'toolResult'])('preserves conversation text when %s images outgrow the snapshot cap', async (role) => {
    const org = await createTestOrganization();
    const sql = getTestDb();
    const dependencies = { agentSettings: settingsStore, catalog: catalogFor(claudeModule()), gatewayUrl: GATEWAY_URL };
    await enqueueAgentTurn(await admittedMessage(messageFor(org.id)), dependencies);
    await enqueueAgentTurn(await admittedMessage({ ...messageFor(org.id), messageId: 'after-image' }), dependencies);
    const [first, second] = await agentTurnRuns();
    expect((await (await pollFleet('fleet-image', { agent_turn: true })).json()).run_id).toBe(first.id);
    const data = Buffer.alloc(4 * 1024 * 1024).toString('base64');
    const oversized = nativeSession([
      { type: 'message', id: 'native-user', parentId: null,
        message: { role: 'user', content: 'what is the isolate lane?', timestamp: 1 } },
      { type: 'message', id: 'native-image', parentId: 'native-user',
        message: { role, toolCallId: 'synthetic-call', toolName: 'observe', content: [{ type: 'text', text: 'Observation metadata retained.' }, { type: 'image', mimeType: 'image/png', data }], timestamp: 2 } },
      { type: 'message', id: 'native-answer', parentId: 'native-image',
        message: { role: 'assistant', content: [{ type: 'text', text: 'the isolate answer' }], timestamp: 3 } },
    ]);
    const completed = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: first.id, worker_id: 'fleet-image', status: 'completed', text: 'the isolate answer', session_jsonl: oversized,
    });
    expect((await completed.json()).status).toBe('completed');
    const [snapshot] = await sql`SELECT snapshot_jsonl, byte_size FROM agent_transcript_snapshot WHERE run_id = ${first.id}`;
    expect(snapshot.snapshot_jsonl).toContain('Observation metadata retained.');
    expect(snapshot.snapshot_jsonl).toContain('what is the isolate lane?');
    expect(snapshot.snapshot_jsonl).toContain('the isolate answer');
    expect(snapshot.snapshot_jsonl).toContain('Image omitted from saved history');
    expect(snapshot.snapshot_jsonl).not.toContain(data);
    expect(snapshot.byte_size).toBeLessThan(4 * 1024 * 1024);
    const entries = snapshot.snapshot_jsonl.trim().split('\n').map((line: string) => JSON.parse(line));
    expect(entries.slice(1).map((entry: { id: string }) => entry.id)).toEqual(['native-user', 'native-image', 'native-answer']);
    expect((await runRow(first.id)).action_input.result.session_jsonl).toBe(snapshot.snapshot_jsonl);
    const claimed = await (await pollFleet('fleet-after-image', { agent_turn: true })).json();
    expect(claimed.run_id).toBe(second.id);
    expect(claimed.payload.turn.session_jsonl).toBe(snapshot.snapshot_jsonl);
  });

  it('resets the native session when an oversize snapshot has no compaction to trim to', async () => {
    const org = await createTestOrganization();
    const sql = getTestDb();
    const dependencies = { agentSettings: settingsStore, catalog: catalogFor(claudeModule()), gatewayUrl: GATEWAY_URL };
    await enqueueAgentTurn(await admittedMessage(messageFor(org.id)), dependencies);
    await enqueueAgentTurn(await admittedMessage({ ...messageFor(org.id), messageId: 'after-reset' }), dependencies);
    const [first, second] = await agentTurnRuns();
    expect((await (await pollFleet('fleet-oversize', { agent_turn: true })).json()).run_id).toBe(first.id);
    const oversized = nativeSession([
      { type: 'message', id: 'native-user', parentId: null,
        message: { role: 'user', content: 'what is the isolate lane?', timestamp: 1 } },
      { type: 'message', id: 'native-answer', parentId: 'native-user',
        message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(4 * 1024 * 1024) }], timestamp: 2 } },
    ]);
    const completed = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: first.id, worker_id: 'fleet-oversize', status: 'completed', text: 'the isolate answer', session_jsonl: oversized,
    });
    expect((await completed.json()).status).toBe('completed');

    // The turn still delivered; the session row exists, empty, and the next
    // turn starts fresh instead of failing.
    const row = await runRow(first.id);
    expect(row.status).toBe('completed');
    expect(row.output_tail).toBe('the isolate answer');
    expect(row.action_input.result).toMatchObject({ session_jsonl: '' });
    const [snapshot] = await sql`SELECT byte_size FROM agent_transcript_snapshot WHERE run_id = ${first.id}`;
    expect(snapshot.byte_size).toBe(0);
    const claimed = await (await pollFleet('fleet-after-reset', { agent_turn: true })).json();
    expect(claimed.run_id).toBe(second.id);
    expect(claimed.payload.turn.session_jsonl).toBe('');
  });

  it('carries the platform identity block the platform adapter registered', async () => {
    // The retired lane's `platformInstructions` — "you are reachable in Slack
    // as `@bot`; mentions of `<@U…>` are you". Without it a chat agent has
    // only third-person identity markdown and guesses whether the message is
    // addressed to it.
    const org = await createTestOrganization();
    const asked: Array<{ platform: string; connectionId?: string; organizationId?: string }> = [];
    await enqueueMessage({ ...messageFor(org.id), platform: 'slack', platformMetadata: { connectionId: 'conn-slack-1' } }, {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
      instructions: {
        getPlatformInstructions: async (platform, context) => {
          asked.push({ platform, connectionId: context.connectionId, organizationId: context.organizationId });
          return '**Slack identity:**\n- You are reachable in Slack as `@lobu` (user ID `U123`).';
        },
      },
    });
    const [run] = await agentTurnRuns();
    const prompt = (run.action_input.turn as { system_prompt: string }).system_prompt;
    expect(asked).toEqual([{ platform: 'slack', connectionId: 'conn-slack-1', organizationId: org.id }]);
    // After the agent's own layers, before the tool policies.
    expect(prompt).toContain('## Agent Instructions\n\nAnswer briefly.\n\n**Slack identity:**\n- You are reachable in Slack as `@lobu` (user ID `U123`).\n\n## Built-In Tool Policies');
  });

  it('rolls back the claim when its native snapshot cannot be read', async () => {
    const org = await createTestOrganization();
    await enqueueMessage(messageFor(org.id), {
      agentSettings: settingsStore, catalog: catalogFor(claudeModule()), gatewayUrl: GATEWAY_URL,
    });
    const [run] = await agentTurnRuns();
    const realDb = db.getDb();
    let attemptedRead = false;
    const unavailable = new Proxy(realDb, {
      get(target, property) {
        if (property === 'begin') return (fn: (tx: db.DbClient) => Promise<unknown>) =>
          target.begin((tx) => fn(new Proxy(tx, {
            apply(query, thisArg, args: unknown[]) {
              const parts = args[0] as TemplateStringsArray;
              if (Array.isArray(parts) && parts.join('').includes('FROM public.agent_transcript_snapshot')) {
                attemptedRead = true;
                throw new Error('synthetic snapshot read failure');
              }
              return Reflect.apply(query, thisArg, args);
            },
          })));
        return Reflect.get(target, property);
      },
    });
    const spy = vi.spyOn(db, 'getDb').mockReturnValue(unavailable);
    try {
      const response = await pollFleet('fleet-snapshot-unavailable', { agent_turn: true });
      expect(response.status).toBe(500);
      expect(attemptedRead).toBe(true);
      expect((await runRow(run.id)).status).toBe('pending');
    } finally {
      spy.mockRestore();
    }
    const sql = getTestDb();
    const current = nativeSession();
    await sql`
      INSERT INTO agent_transcript_snapshot
        (organization_id, agent_id, conversation_id, run_id, snapshot_jsonl, byte_size, terminal_status)
      VALUES (${org.id}, ${AGENT_ID}, 'conv-turn', ${run.parent_run_id}, ${current}, ${Buffer.byteLength(current)}, 'completed')
    `;
    const retry = await pollFleet('fleet-snapshot-retry', { agent_turn: true });
    const claimed = await retry.json();
    expect(claimed.run_id).toBe(run.id);
    // The retry reads the conversation's whole snapshot. It used to be bounded
    // to before the source message, which made this `''`; a turn that answers
    // the conversation replays all of it.
    expect(claimed.payload.turn.session_jsonl).toBe(current);
  });

  it('repeats durable pending inputs after a lost heartbeat response', async () => {
    const org = await createTestOrganization();
    const first = messageFor(org.id);
    const deps = { agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL };
    await enqueueMessage(first, deps);
    const { run_id } = await (await pollFleet('fleet-repeat-input', { agent_turn: true })).json();
    await enqueueMessage({ ...first, messageId: 'durable-follow-up', messageText: 'keep this input' }, deps);
    const follower = (await agentTurnRuns())[1];
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await postAsFleet('/api/workers/heartbeat', { run_id, worker_id: 'fleet-repeat-input' });
      expect(await response.json()).toMatchObject({ continue: true, steer: [
        { run_id: follower.id, message_id: 'durable-follow-up', text: 'keep this input' },
      ] });
    }
    expect((await runRow(follower.id)).status).toBe('pending');
  });

  it.each([
    ['different traces', '00-11111111111111111111111111111111-1111111111111111-01', '00-22222222222222222222222222222222-2222222222222222-01'],
    ['tracing enabled mid-turn', undefined, '00-22222222222222222222222222222222-2222222222222222-01'],
    ['tracing disabled mid-turn', '00-11111111111111111111111111111111-1111111111111111-01', undefined],
  ])('offers a compatible follow-up with %s', async (_case, ownerTraceparent, followerTraceparent) => {
    const org = await createTestOrganization();
    const routing = { connectionId: 'synthetic-steer-connection', chatId: 'synthetic-steer-channel' };
    const first = { ...messageFor(org.id), platformMetadata: {
      ...routing, ...(ownerTraceparent ? { traceparent: ownerTraceparent } : {}),
    } };
    const deps = { agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL };
    await enqueueMessage(first, deps);
    const { run_id } = await (await pollFleet('fleet-traced-follow-up', { agent_turn: true })).json();
    await enqueueMessage({ ...first, messageId: 'traced-follow-up', messageText: 'keep this input',
      platformMetadata: { ...routing, ...(followerTraceparent ? { traceparent: followerTraceparent } : {}) },
    }, deps);
    const [owner, follower] = await agentTurnRuns();
    expect((owner.action_input.reply as { platform_metadata: Record<string, unknown> }).platform_metadata.traceparent).toBe(ownerTraceparent);
    expect((follower.action_input.reply as { platform_metadata: Record<string, unknown> }).platform_metadata.traceparent).toBe(followerTraceparent);
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await postAsFleet('/api/workers/heartbeat', { run_id, worker_id: 'fleet-traced-follow-up' });
      expect(await response.json()).toMatchObject({ continue: true, steer: [
        { run_id: follower.id, message_id: 'traced-follow-up', text: 'keep this input' },
      ] });
    }
    // Comparing execution policy must not erase the persisted delivery context.
    expect(((await agentTurnRuns())[1].action_input.reply as { platform_metadata: Record<string, unknown> }).platform_metadata).toEqual({
      ...routing, ...(followerTraceparent ? { traceparent: followerTraceparent } : {}),
    });
    expect((await runRow(follower.id)).status).toBe('pending');
  });

  it('offers a chat follow-up whose per-message delivery metadata differs', async () => {
    const org = await createTestOrganization();
    const first = { ...messageFor(org.id), platformMetadata: chatBridgeMetadata(1) };
    const deps = { agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL };
    await enqueueMessage(first, deps);
    const { run_id } = await (await pollFleet('fleet-chat-follow-up', { agent_turn: true })).json();
    await enqueueMessage({ ...first, messageId: 'chat-follow-up', messageText: 'only the UK ones', platformMetadata: chatBridgeMetadata(2) }, deps);
    const [, follower] = await agentTurnRuns();
    const response = await postAsFleet('/api/workers/heartbeat', { run_id, worker_id: 'fleet-chat-follow-up' });
    expect(await response.json()).toMatchObject({ continue: true, steer: [
      { run_id: follower.id, message_id: 'chat-follow-up', text: 'only the UK ones' },
    ] });
    // The follower keeps its own delivery metadata for its own reply.
    expect(((await agentTurnRuns())[1].action_input.reply as { platform_metadata: Record<string, unknown> }).platform_metadata)
      .toEqual(chatBridgeMetadata(2));
  });

  it.each([
    ['from another sender in the same thread', {}, { userId: 'user-other' }, { senderId: 'user-other' }],
    ['on another connection', {}, {}, { connectionId: 'other-chat-connection' }],
    ['in another reply thread', {}, {}, { responseThreadId: 'slack:C_SYNTH:2.0' }],
    ['for a direct link behind an Automation turn', {}, {}, { automationId: undefined, automationActiveRunPolicy: undefined }],
    ['for an Automation behind a direct-link turn', { automationId: undefined, automationActiveRunPolicy: undefined }, {}, {}],
    ['behind a session-reset turn', { sessionReset: true }, {}, {}],
  ])('does not offer a chat follow-up %s', async (_case, ownerMetadata, followerFields, followerMetadata) => {
    const org = await createTestOrganization();
    const first = { ...messageFor(org.id), platformMetadata: chatBridgeMetadata(1, ownerMetadata) };
    const deps = { agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL };
    await enqueueMessage(first, deps);
    const { run_id } = await (await pollFleet('fleet-chat-policy', { agent_turn: true })).json();
    await enqueueMessage({
      ...first, ...followerFields, messageId: 'chat-policy-follow-up', messageText: 'keep this input',
      platformMetadata: chatBridgeMetadata(2, followerMetadata),
    }, deps);
    const response = await postAsFleet('/api/workers/heartbeat', { run_id, worker_id: 'fleet-chat-policy' });
    expect(await response.json()).toEqual({ continue: true });
    expect((await agentTurnRuns())[1]!.status).toBe('pending');
  });

  it('offers a follow-up whose transient context differs, and carries that context', async () => {
    // The API route attaches a live workspace-attention block, and it changes
    // as runs appear, so two messages sent seconds apart almost never carry
    // the same one. Per-message content is not execution policy, so the
    // follow-up is still offered — AND the offer carries the follower's own
    // block, so the guest can show the model the context that belongs beside
    // that message. Dropping it here would have meant the offer policy had to
    // refuse any message carrying one, which is the same data loss moved
    // earlier.
    const org = await createTestOrganization();
    const first = { ...messageFor(org.id), ephemeralContext: '## Workspace attention (recent)\n- Run #1 [pending]' };
    const deps = { agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL };
    await enqueueMessage(first, deps);
    const { run_id } = await (await pollFleet('fleet-transient-context', { agent_turn: true })).json();
    await enqueueMessage({
      ...first, messageId: 'context-follow-up', messageText: 'and this too',
      ephemeralContext: '## Workspace attention (recent)\n- Run #1 [pending]\n- Run #2 [pending]',
    }, deps);
    const [owner, follower] = await agentTurnRuns();
    expect(owner.action_input.turn.ephemeral_context).not.toBe(follower.action_input.turn.ephemeral_context);
    const response = await postAsFleet('/api/workers/heartbeat', { run_id, worker_id: 'fleet-transient-context' });
    expect(await response.json()).toMatchObject({ continue: true, steer: [
      {
        run_id: follower.id,
        message_id: 'context-follow-up',
        text: 'and this too',
        // The FOLLOWER's block, not the owner's: this is the message the model
        // is about to answer.
        ephemeral_context: '## Workspace attention (recent)\n- Run #1 [pending]\n- Run #2 [pending]',
      },
    ] });
  });

  it('offers a follow-up with no transient context without inventing one', async () => {
    // The owner carries a block and the follower does not. The offer must omit
    // the field rather than inherit the owner's, or the model would be told
    // stale context belongs beside a message that never had any.
    const org = await createTestOrganization();
    const first = { ...messageFor(org.id), ephemeralContext: '## Workspace attention (recent)\n- Run #1 [pending]' };
    const deps = { agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL };
    await enqueueMessage(first, deps);
    const { run_id } = await (await pollFleet('fleet-no-context', { agent_turn: true })).json();
    await enqueueMessage({ ...first, messageId: 'bare-follow-up', messageText: 'no context here', ephemeralContext: undefined }, deps);
    const [, follower] = await agentTurnRuns();

    const response = await postAsFleet('/api/workers/heartbeat', { run_id, worker_id: 'fleet-no-context' });
    const body = (await response.json()) as { steer?: Array<Record<string, unknown>> };
    expect(body.steer?.[0]).toMatchObject({ run_id: follower.id, message_id: 'bare-follow-up' });
    expect(body.steer?.[0]).not.toHaveProperty('ephemeral_context');
  });

  it('does not offer a follow-up admitted under a different model', async () => {
    const org = await createTestOrganization();
    const first = messageFor(org.id);
    const deps = { agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL };
    await enqueueMessage(first, deps);
    const { run_id } = await (await pollFleet('fleet-policy-model', { agent_turn: true })).json();
    await enqueueMessage({
      ...first, messageId: 'other-model-follow-up', agentOptions: { model: 'claude/claude-sonnet-4-5' },
    }, deps);
    const response = await postAsFleet('/api/workers/heartbeat', { run_id, worker_id: 'fleet-policy-model' });
    expect(await response.json()).toEqual({ continue: true });
    expect((await agentTurnRuns())[1]!.status).toBe('pending');
  });

  it('does not offer an input whose signed credential belongs to another run', async () => {
    const org = await createTestOrganization();
    const first = messageFor(org.id);
    const deps = { agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL };
    await enqueueMessage(first, deps);
    const { run_id } = await (await pollFleet('fleet-input-token-scope', { agent_turn: true })).json();
    await enqueueMessage({ ...first, messageId: 'wrong-token-input' }, deps);
    const [owner, follower] = await agentTurnRuns();
    const sql = getTestDb();
    await sql`UPDATE runs SET action_input = jsonb_set(action_input, '{credential}',
      (SELECT action_input->'credential' FROM runs WHERE id = ${owner.id})) WHERE id = ${follower.id}`;
    const response = await postAsFleet('/api/workers/heartbeat', {
      run_id, worker_id: 'fleet-input-token-scope',
    });
    expect(await response.json()).toEqual({ continue: true });
    expect((await runRow(follower.id)).status).toBe('pending');
  });

  it('deduplicates concurrent admission and replay after native completion', async () => {
    const org = await createTestOrganization();
    const source = await admittedMessage(messageFor(org.id));
    const deps = { agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL };
    await Promise.all([enqueueAgentTurn(source, deps), enqueueAgentTurn(source, deps)]);
    expect(await agentTurnRuns()).toHaveLength(1);
    const sql = getTestDb();
    await sql`UPDATE runs SET status = 'completed' WHERE run_type = 'agent_turn' AND organization_id = ${org.id}`;
    await enqueueAgentTurn(source, deps);
    expect(await agentTurnRuns()).toHaveLength(1);
  });

  it('keeps cancellation nonterminal until its worker reports cleanup', async () => {
    const org = await createTestOrganization();
    const first = messageFor(org.id);
    const deps = { agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL };
    await enqueueMessage(first, deps);
    const { run_id } = await (await pollFleet('fleet-stop-report', { agent_turn: true })).json();
    await enqueueMessage({ ...first, messageId: 'after-cancel' }, deps);
    const cancel = await admittedMessage({ ...first, messageId: 'stop-request', messageText: '/cancel' });
    await cancelAgentTurn(cancel);
    expect((await runRow(run_id)).status).toBe('running');
    expect((await (await pollFleet('fleet-next', { agent_turn: true })).json()).run_id).toBeUndefined();
    const report = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id, worker_id: 'fleet-stop-report', status: 'failed', error: 'aborted',
    });
    expect(await report.json()).toMatchObject({ status: 'cancelled' });
    expect((await (await pollFleet('fleet-next', { agent_turn: true })).json()).run_type).toBe('agent_turn');
  });

  async function inputScenario(texts = ['same text', 'same text'], base = '') {
    const org = await createTestOrganization();
    const first = messageFor(org.id);
    const sql = getTestDb();
    if (base) {
      const prior = await admittedMessage({ ...first, messageId: 'prior-source' });
      await sql`INSERT INTO agent_transcript_snapshot
        (organization_id, agent_id, conversation_id, run_id, snapshot_jsonl, byte_size, terminal_status)
        VALUES (${org.id}, ${AGENT_ID}, ${first.conversationId}, ${prior.runId!}, ${base}, ${Buffer.byteLength(base)}, 'completed')`;
    }
    const deps = { agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL };
    await enqueueMessage(first, deps);
    const [owner] = await agentTurnRuns();
    const worker_id = 'fleet-input-receipts';
    const job = await (await pollFleet(worker_id, { agent_turn: true })).json();
    for (const [index, text] of texts.entries()) {
      await enqueueMessage({ ...first, messageId: `input-${index}`, messageText: text }, deps);
    }
    const followers = (await agentTurnRuns()).slice(1);
    const entries = [
      ...(base ? base.trim().split('\n').slice(1).map((line) => JSON.parse(line)) : []),
      { type: 'message', id: 'current-user', parentId: base ? JSON.parse(base.trim().split('\n').at(-1)!).id : null,
        message: { role: 'user', content: first.messageText, timestamp: 1 } },
      ...texts.map((text, index) => ({ type: 'message', id: `input-entry-${index}`,
        parentId: index ? `input-entry-${index - 1}` : 'current-user', message: { role: 'user', content: text, timestamp: 2 + index } })),
    ];
    const body = { run_id: owner.id, worker_id, status: 'completed', text: 'all inputs answered',
      session_jsonl: nativeSession(entries), consumed_inputs: followers.map((row, index) => ({ run_id: row.id, session_entry_id: `input-entry-${index}` })) };
    return { sql, org, first, deps, owner, followers, job, body };
  }

  it('commits identical-text inputs by distinct native identities, once', async () => {
    const { sql, owner, followers, body } = await inputScenario();
    const response = await postAsFleet('/api/workers/complete-agent-turn', body);
    expect(await response.json()).toEqual({ ok: true, status: 'completed' });
    const rows = await sql`SELECT status, claimed_by, claimed_at, completed_at, output_tail, outcome, exit_reason, run_metadata, action_input
      FROM runs WHERE id IN (${followers[0].id}, ${followers[1].id}) ORDER BY id`;
    for (const [index, row] of rows.entries()) {
      expect(row).toMatchObject({ status: 'completed', claimed_by: null, claimed_at: null, outcome: 'scoreable', exit_reason: 'ok',
        output_tail: body.text, run_metadata: { consumed_by_run_id: owner.id, session_entry_id: `input-entry-${index}` } });
      expect(row.completed_at).not.toBeNull();
      expect(row.action_input).not.toHaveProperty('result');
    }
    const exact = await postAsFleet('/api/workers/complete-agent-turn', body);
    expect(await exact.json()).toEqual({ ok: true, status: 'completed', idempotent: true });
    // A conflicting retry (flipped status, new error) is rejected without a
    // second terminal — not acknowledged as idempotent.
    const retry = await postAsFleet('/api/workers/complete-agent-turn', { ...body, status: 'failed', error: 'lost response' });
    expect(retry.status).toBe(409);
    expect(await retry.json()).toMatchObject({ error: expect.stringMatching(/conflict/i) });
    expect(await sql`SELECT id FROM agent_transcript_snapshot WHERE run_id = ${owner.id}`).toHaveLength(1);
    const replies = await sql`SELECT action_input FROM runs WHERE queue_name = 'thread_response' AND action_input->>'messageId' = 'msg-turn'`;
    expect(replies).toHaveLength(1);
    expect(replies[0].action_input.processedMessageIds).toEqual(['msg-turn', 'input-0', 'input-1']);
    // This scenario arms no marker and queues no pending input, so these two
    // assert that completion INVENTS neither — not that discharge works. Real
    // discharge (arm, extend, discharge) is proven in the dedicated
    // `agent-turn-marker-discharge` suite, which calls `armTurnTimeout`.
    expect(await sql`SELECT id FROM runs WHERE queue_name = 'internal:turn_timeout'`).toHaveLength(0);
    expect(await sql`SELECT message_id FROM agent_run_input`).toHaveLength(0);
  });

  it.each(['missing', 'duplicate-run', 'duplicate-entry', 'wrong-run', 'wrong-entry', 'wrong-text', 'out-of-order', 'initial-entry', 'abandoned-branch'])(
    'rejects %s receipts without completing any pending input', async (kind) => {
      const { body, followers } = await inputScenario();
      if (kind === 'missing') body.consumed_inputs = undefined as never;
      if (kind === 'duplicate-run') body.consumed_inputs[1].run_id = followers[0].id;
      if (kind === 'duplicate-entry') body.consumed_inputs[1].session_entry_id = 'input-entry-0';
      if (kind === 'wrong-run') body.consumed_inputs[0].run_id = body.run_id;
      if (kind === 'wrong-entry') body.consumed_inputs[0].session_entry_id = 'missing-entry';
      if (kind === 'wrong-text') body.session_jsonl = body.session_jsonl.replace('same text', 'different text');
      if (kind === 'out-of-order') body.consumed_inputs.reverse();
      if (kind === 'initial-entry') body.consumed_inputs[0].session_entry_id = 'current-user';
      if (kind === 'abandoned-branch') body.session_jsonl += JSON.stringify({ type: 'message', id: 'new-branch', parentId: 'current-user',
        timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'assistant', content: 'different branch' } }) + '\n';
      const response = await postAsFleet('/api/workers/complete-agent-turn', body);
      expect(await response.json()).toMatchObject({ status: 'failed' });
      expect((await agentTurnRuns()).map((run) => run.status)).toEqual(['failed', 'pending', 'pending']);
    },
  );

  it.each(['current', 'older', 'pre-existing-entry', 'wrong-session', 'missing-boundary', 'compaction'])(
    'checks %s native base identity before consuming follow-ups', async (kind) => {
      const base = nativeSession().replace('what is the isolate lane?', 'same text').replace('"version":3', kind === 'older' ? '"version":2' : '"version":3');
      const { body, job } = await inputScenario(undefined, base);
      expect(job.payload.turn.session_jsonl).toBe(base);
      const beat = await postAsFleet('/api/workers/heartbeat', { run_id: body.run_id, worker_id: body.worker_id });
      expect((await beat.json()).steer?.length ?? 0).toBe(kind === 'older' ? 0 : 2);
      if (kind === 'pre-existing-entry') body.consumed_inputs[0].session_entry_id = 'native-user';
      if (kind === 'wrong-session') body.session_jsonl = body.session_jsonl.replace('"id":"native-session"', '"id":"different-session"');
      if (kind === 'missing-boundary') body.session_jsonl = body.session_jsonl.replaceAll('native-answer', 'renamed-base-entry');
      if (kind === 'compaction') body.session_jsonl += JSON.stringify({ type: 'compaction', id: 'compact-inputs', parentId: 'input-entry-1',
        timestamp: '2026-01-01T00:00:00.000Z', firstKeptEntryId: 'input-entry-1', summary: 'Earlier input summarized', tokensBefore: 100 }) + '\n';
      const response = await postAsFleet('/api/workers/complete-agent-turn', body);
      expect((await response.json()).status).toBe(['current', 'compaction'].includes(kind) ? 'completed' : 'failed');
    },
  );

  it('rolls back owner, input receipts, snapshot and delivery together', async () => {
    const { sql, owner, body } = await inputScenario();
    const realDb = db.getDb();
    const broken = new Proxy(realDb, { get(target, property) {
      if (property === 'begin') return (fn: (tx: db.DbClient) => Promise<unknown>) => target.begin((tx) => fn(new Proxy(tx, {
        apply(query, thisArg, args: unknown[]) {
          if (Array.from(args[0] as TemplateStringsArray).join(' ').includes("outcome = 'scoreable'")) throw new Error('synthetic input commit failure');
          return Reflect.apply(query, thisArg, args);
        },
      })));
      return Reflect.get(target, property);
    } });
    const spy = vi.spyOn(db, 'getDb').mockReturnValue(broken);
    try { expect((await postAsFleet('/api/workers/complete-agent-turn', body)).status).toBe(500); }
    finally { spy.mockRestore(); }
    expect((await agentTurnRuns()).map((run) => run.status)).toEqual(['running', 'pending', 'pending']);
    expect(await sql`SELECT id FROM agent_transcript_snapshot WHERE run_id = ${owner.id}`).toHaveLength(0);
    expect(await sql`SELECT id FROM runs WHERE queue_name = 'thread_response'`).toHaveLength(0);
    expect((await (await postAsFleet('/api/workers/complete-agent-turn', body)).json()).status).toBe('completed');
  });

  it.each(['completed', 'failed', 'cancelled', 'timeout', 'malformed'])(
    '%s releases only the next pending startup deadline', async (terminal) => {
      const { sql, owner, followers, body, first } = await inputScenario();
      await sql`UPDATE runs SET run_at = now() - interval '1 hour' WHERE id IN (${followers[0].id}, ${followers[1].id})`;
      expect(await sweepStaleAgentTurnRuns(60)).toEqual({ reaped: 0, delivered: 0, requeued: 0 });
      if (terminal === 'timeout') {
        await sql`UPDATE runs SET last_heartbeat_at = now() - interval '1 hour' WHERE id = ${owner.id}`;
        await spendRerun(owner.id);
        // A reaped turn is the conversation's answer, so its error is
        // delivered rather than merely recorded on the run row.
        expect(await sweepStaleAgentTurnRuns(60)).toEqual({ reaped: 1, delivered: 1, requeued: 0 });
      } else if (terminal === 'malformed') {
        await failClaimedWorkerRun({ runId: owner.id, workerId: body.worker_id, errorMessage: 'malformed envelope' });
      } else {
        if (terminal === 'cancelled') {
          await cancelAgentTurn(await admittedMessage({ ...first, messageId: 'cancel-head', messageText: '/cancel' }));
          expect(await sweepStaleAgentTurnRuns(60)).toEqual({ reaped: 0, delivered: 0, requeued: 0 });
        }
        await postAsFleet('/api/workers/complete-agent-turn', { ...body, status: terminal === 'failed' ? 'failed' : 'completed', consumed_inputs: [] });
      }
      const ready = await sql`SELECT id, run_at > now() - interval '10 seconds' AS fresh FROM runs
        WHERE id IN (${followers[0].id}, ${followers[1].id}) ORDER BY id`;
      expect(ready.map((row) => row.fresh)).toEqual([true, false]);
      expect(await sweepStaleAgentTurnRuns(60)).toEqual({ reaped: 0, delivered: 0, requeued: 0 });
      await sql`UPDATE runs SET run_at = now() - interval '1 hour' WHERE id = ${followers[0].id}`;
      expect(await sweepStaleAgentTurnRuns(60)).toEqual({ reaped: 1, delivered: 1, requeued: 0 });
      expect((await (await pollFleet('fleet-released', { agent_turn: true })).json()).run_id).toBe(followers[1].id);
    },
  );

  it('expires an unresponsive cancellation despite heartbeats and fences late reports', async () => {
    const { sql, owner, followers, body, first } = await inputScenario();
    await cancelAgentTurn(await admittedMessage({ ...first, messageId: 'cancel-head', messageText: '/cancel' }));
    await sql`UPDATE runs SET run_metadata = jsonb_set(run_metadata, '{cancel_requested_at}', to_jsonb(now() - interval '1 hour')) WHERE id = ${owner.id}`;
    const beat = await postAsFleet('/api/workers/heartbeat', { run_id: owner.id, worker_id: body.worker_id });
    expect(await beat.json()).toMatchObject({ continue: false, stop_reason: 'cancelled' });
    // The user asked to cancel, so they are told the turn ended that way.
    expect(await sweepStaleAgentTurnRuns(60)).toEqual({ reaped: 1, delivered: 1, requeued: 0 });
    expect((await (await pollFleet('fleet-successor', { agent_turn: true })).json()).run_id).toBe(followers[0].id);
    const late = await postAsFleet('/api/workers/complete-agent-turn', body);
    expect(await late.json()).toEqual({ ok: true, status: 'cancelled', idempotent: true });
    expect((await agentTurnRuns()).map((run) => run.status)).toEqual(['cancelled', 'running', 'pending']);
  });

  it('delivers pending cancellation and malformed dispatch errors atomically', async () => {
    const { sql, owner, followers, body, first } = await inputScenario();
    await postAsFleet('/api/workers/complete-agent-turn', { ...body, consumed_inputs: [] });
    await cancelAgentTurn(await admittedMessage({ ...first, messageId: 'cancel-pending', messageText: '/cancel' }));
    expect((await runRow(followers[0].id)).status).toBe('cancelled');
    const next = await (await pollFleet('fleet-malformed-response', { agent_turn: true })).json();
    await failClaimedWorkerRun({ runId: next.run_id, workerId: 'fleet-malformed-response', errorMessage: 'incomplete envelope' });
    const replies = await sql`SELECT action_input FROM runs WHERE queue_name = 'thread_response' ORDER BY id`;
    expect(replies.map((row) => row.action_input.processedMessageIds)).toEqual([['msg-turn'], ['input-0'], ['input-1']]);
    expect(replies.slice(1).map((row) => row.action_input.error)).toEqual(['agent turn cancelled', 'incomplete envelope']);
    expect((await runRow(owner.id)).status).toBe('completed');
  });

  it('rechecks a refreshed startup deadline after the reaper candidate read', async () => {
    const { sql, body, followers } = await inputScenario();
    await postAsFleet('/api/workers/complete-agent-turn', { ...body, consumed_inputs: [] });
    await sql`UPDATE runs SET run_at = now() - interval '1 hour' WHERE id = ${followers[0].id}`;
    const realDb = db.getDb();
    let refreshed = false;
    const racingDb = new Proxy(realDb, { apply(query, thisArg, args: unknown[]) {
      const result = Reflect.apply(query, thisArg, args);
      if (!refreshed && Array.from(args[0] as TemplateStringsArray).join(' ').startsWith('SELECT r.id FROM runs r WHERE')) {
        return Promise.resolve(result).then(async (rows) => {
          refreshed = true;
          await sql`UPDATE runs SET run_at = now() WHERE id = ${followers[0].id}`;
          return rows;
        });
      }
      return result;
    } });
    const spy = vi.spyOn(db, 'getDb').mockReturnValue(racingDb);
    try { expect(await sweepStaleAgentTurnRuns(60)).toEqual({ reaped: 0, delivered: 0, requeued: 0 }); }
    finally { spy.mockRestore(); }
    expect(refreshed).toBe(true);
    expect((await runRow(followers[0].id)).status).toBe('pending');
  });

  it('serializes admission with an empty terminal handoff', async () => {
    const { sql, first, deps, body } = await inputScenario([]);
    await Promise.all([
      postAsFleet('/api/workers/complete-agent-turn', body),
      enqueueMessage({ ...first, messageId: 'concurrent-admission' }, deps),
    ]);
    const [pending] = await sql`SELECT run_at > now() - interval '10 seconds' AS fresh FROM runs WHERE run_type = 'agent_turn' AND status = 'pending'`;
    expect(pending.fresh).toBe(true);
    const next = await (await pollFleet('fleet-concurrent-input', { agent_turn: true })).json();
    expect(next.payload.turn.message_id).toBe('concurrent-admission');
  });

  it('upgrades an older base alone and offers followers on the next current-version turn', async () => {
    const { body, followers } = await inputScenario(['second', 'third'], nativeSession().replace('"version":3', '"version":2'));
    body.session_jsonl = body.session_jsonl.trim().split('\n').filter((line) => !JSON.parse(line).id?.startsWith('input-entry-')).join('\n') + '\n';
    const response = await postAsFleet('/api/workers/complete-agent-turn', { ...body, consumed_inputs: [] });
    expect((await response.json()).status).toBe('completed');
    const next = await (await pollFleet('fleet-current-base', { agent_turn: true })).json();
    expect(next.payload.turn.session_jsonl).toBe(body.session_jsonl);
    const beat = await postAsFleet('/api/workers/heartbeat', { run_id: next.run_id, worker_id: 'fleet-current-base' });
    expect((await beat.json()).steer).toEqual([{ run_id: followers[1].id, message_id: 'input-1', text: 'third' }]);
  });

  it.each(['count', 'bytes', 'single-large'])('keeps inputs beyond the %s offer bound intact', async (kind) => {
    const texts = kind === 'count' ? Array.from({ length: 34 }, (_, index) => `input ${index}`)
      : kind === 'bytes' ? ['🌍'.repeat(12000), '🌍'.repeat(12000), 'intact tail'] : ['界'.repeat(24000), 'intact tail'];
    const { body, followers, sql } = await inputScenario(texts);
    const response = await postAsFleet('/api/workers/heartbeat', { run_id: body.run_id, worker_id: body.worker_id });
    const offered = (await response.json()).steer ?? [];
    expect(offered.length).toBe(kind === 'count' ? 32 : kind === 'bytes' ? 1 : 0);
    expect(Buffer.byteLength(JSON.stringify(offered))).toBeLessThanOrEqual(65536);
    const rows = await sql`SELECT action_input->'turn'->>'message_text' AS text FROM runs WHERE id > ${body.run_id} AND run_type = 'agent_turn' ORDER BY id`;
    expect(rows.map((row) => row.text)).toEqual(texts);
    await postAsFleet('/api/workers/complete-agent-turn', { ...body, session_jsonl: nativeSession(), consumed_inputs: [] });
    expect((await (await pollFleet('fleet-bound-next', { agent_turn: true })).json()).run_id).toBe(followers[0].id);
  });

  it.each([
    ['organization', { organizationId: 'different-org' }],
    ['agent', { agentId: 'other-selected-agent' }],
    ['conversation', { conversationId: 'other-conversation' }],
    ['user', { userId: 'other-user' }],
    ['model', { agentOptions: { model: 'claude/different-model' } }],
    ['routing', { channelId: 'different-channel' }],
    ['grants', { networkConfig: { allowedDomains: ['different.example'] } }],
    ['packages', { nixConfig: { packages: ['git'] } }],
    ['traced routing', { platformMetadata: { connectionId: 'different-connection', traceparent: '00-22222222222222222222222222222222-2222222222222222-01' } }],
    ['attachment', { platformMetadata: { files: [{ name: 'notes.txt', mimetype: 'text/plain' }] } }],
    ['reset', { platformMetadata: { sessionReset: true } }],
    ['automation', { platformMetadata: { source: 'automation-run' } }],
  ])('keeps incompatible %s input separate and preserves FIFO barriers', async (kind, changes) => {
    const org = await createTestOrganization();
    const first = messageFor(org.id);
    if (kind === 'organization') changes = { organizationId: (await createTestOrganization()).id };
    const deps = { agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL };
    await enqueueMessage(first, deps);
    const { run_id } = await (await pollFleet('fleet-barrier', { agent_turn: true })).json();
    await enqueueMessage({ ...first, ...changes, messageId: 'barrier' } as MessagePayload, deps);
    await enqueueMessage({ ...first, messageId: 'after-barrier' }, deps);
    const response = await postAsFleet('/api/workers/heartbeat', { run_id, worker_id: 'fleet-barrier' });
    const offered = (await response.json()).steer ?? [];
    if (['organization', 'agent', 'conversation'].includes(kind)) {
      expect(offered.map((input: { message_id: string }) => input.message_id)).toEqual(['after-barrier']);
    } else expect(offered).toEqual([]);
    expect((await agentTurnRuns()).map((run) => run.status)).toEqual(['running', 'pending', 'pending']);
  });

  it('cancels a native turn on explicit cancel admission instead of steering', async () => {
    const org = await createTestOrganization();
    const first = messageFor(org.id);
    await enqueueMessage(first, {
      agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL,
    });
    const { run_id: runId } = await (await pollFleet('fleet-explicit-cancel', { agent_turn: true })).json();
    const cancel = await admittedMessage({ ...first, messageId: 'cancel-message', messageText: ' /CANCEL ' });
    expect(await cancelAgentTurn(cancel)).toBe(true);
    expect((await runRow(runId)).status).toBe('running');
    const response = await postAsFleet('/api/workers/heartbeat', { worker_id: 'fleet-explicit-cancel', run_id: runId });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ continue: false, stop_reason: 'cancelled' });
  });

  it.each([
    { name: 'text', messageText: '/cancel', platformMetadata: {} },
    { name: 'control metadata without text', messageText: '', platformMetadata: { control: 'cancel' } },
    { name: 'intent metadata without text', messageText: '', platformMetadata: { intent: { kind: 'cancel' } } },
  ])('honors $name cancellation in every nonterminal native state', async (command) => {
    const org = await createTestOrganization();
    const sql = getTestDb();
    for (const status of ['pending', 'claimed', 'running']) {
      const first = { ...messageFor(org.id), messageId: `original-${status}`, conversationId: `cancel-${status}` };
      await enqueueMessage(first, {
        agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL,
      });
      const run = (await agentTurnRuns()).at(-1)!;
      await sql`UPDATE runs SET status = ${status}, claimed_by = 'fleet-cancel-state' WHERE id = ${run.id}`;
      const cancel = await admittedMessage({ ...first, ...command, messageId: `cancel-${status}` });
      expect(await cancelAgentTurn(cancel)).toBe(true);
      const [row] = await sql`SELECT status, completed_at, exit_reason, run_metadata FROM runs WHERE id = ${run.id}`;
      if (status === 'pending') {
        expect(row).toMatchObject({ status: 'cancelled', exit_reason: 'cancelled' });
        expect(row.completed_at).not.toBeNull();
      } else {
        expect(row.status).toBe(status);
        expect(row.completed_at).toBeNull();
        expect(row.run_metadata.cancel_requested_at).toBeTruthy();
        const report = await postAsFleet('/api/workers/complete-agent-turn', {
          run_id: run.id, worker_id: 'fleet-cancel-state', status: 'failed', error: 'stopped',
        });
        expect(await report.json()).toMatchObject({ status: 'cancelled' });
      }
    }
  });

  it('answers a cancellation without producing a turn to be blamed for', async () => {
    const org = await createTestOrganization();
    const sql = getTestDb();
    const first = messageFor(org.id);
    await enqueueMessage(first, {
      agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL,
    });
    const before = (await agentTurnRuns()).length;

    // A cancel is the one admitted message that becomes NO turn: it reports
    // handled, and `enqueueAgentTurn` is never reached for it. That is what
    // makes the consumer's ordering load-bearing — a liveness marker armed
    // before this point would be a standing promise of a terminal event that
    // nothing can ever discharge, and the deadline sweep would blame an
    // unresponsive worker for a cancellation that worked. The consumer
    // therefore answers the cancel first and returns; these two facts are what
    // let it do that safely.
    const cancel = await admittedMessage({ ...first, messageId: 'cancel-no-turn', messageText: '/cancel' });
    expect(await cancelAgentTurn(cancel)).toBe(true);

    // No new turn was admitted for the control message, so there is nothing a
    // marker could be waiting on.
    expect(await agentTurnRuns()).toHaveLength(before);
    const [own] = (await sql`
      SELECT count(*)::int AS n FROM runs
      WHERE run_type = 'agent_turn' AND action_input->'reply'->>'message_id' = ${cancel.messageId}
    `) as unknown as Array<{ n: number }>;
    expect(own!.n).toBe(0);
  });

  it('keeps cancellation within its organization, agent, conversation and posting user', async () => {
    const org = await createTestOrganization();
    const otherOrg = await createTestOrganization();
    const first = messageFor(org.id);
    const variants = [first, { ...first, organizationId: otherOrg.id }, { ...first, agentId: 'other-selected-agent' },
      { ...first, conversationId: 'other-conversation' }, { ...first, userId: 'other-user' }];
    for (const [i, message] of variants.entries()) {
      await enqueueMessage({ ...message, messageId: `scope-${i}` }, {
        agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL,
      });
    }
    const cancel = await admittedMessage({ ...first, messageId: 'scoped-cancel', messageText: '/cancel' });
    expect(await cancelAgentTurn(cancel)).toBe(true);
    expect((await agentTurnRuns()).map((run) => run.status)).toEqual(['cancelled', 'pending', 'pending', 'pending', 'pending']);
  });

  it('controls the active turn before queued work and consumes duplicate cancellation across workers', async () => {
    const org = await createTestOrganization();
    const sql = getTestDb();
    const first = messageFor(org.id);
    const deps = { agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL };
    await enqueueMessage(first, deps);
    const { run_id: activeId } = await (await pollFleet('fleet-control-active', { agent_turn: true })).json();
    await enqueueMessage({ ...first, messageId: 'queued-after-active' }, deps);
    const queued = (await agentTurnRuns())[1];
    const cancel = await admittedMessage({ ...first, messageId: 'replayed-cancel', messageText: '/cancel' });
    expect(await Promise.all([cancelAgentTurn(cancel), cancelAgentTurn(cancel)])).toEqual([true, true]);
    expect((await runRow(activeId)).status).toBe('running');
    expect((await runRow(queued.id)).status).toBe('pending');
    expect((await (await pollFleet('fleet-control-next', { agent_turn: true })).json()).run_id).toBeUndefined();
    await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: activeId, worker_id: 'fleet-control-active', status: 'failed', error: 'cancelled',
    });
    expect((await (await pollFleet('fleet-control-next', { agent_turn: true })).json()).run_id).toBe(queued.id);
    expect(await cancelAgentTurn(cancel)).toBe(true);
    expect((await runRow(queued.id)).status).toBe('running');
  });

  it('consumes a no-active cancellation without cancelling a future turn on replay', async () => {
    const org = await createTestOrganization();
    const first = messageFor(org.id);
    const cancel = await admittedMessage({ ...first, messageId: 'early-cancel', messageText: '/cancel' });
    expect(await cancelAgentTurn(cancel)).toBe(true);
    expect(await agentTurnRuns()).toHaveLength(0);
    await enqueueMessage(first, {
      agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL,
    });
    expect(await cancelAgentTurn(cancel)).toBe(true);
    expect((await agentTurnRuns())[0].status).toBe('pending');
  });

  it('does not let a delayed cancellation stop a turn admitted after it', async () => {
    const org = await createTestOrganization();
    const first = messageFor(org.id);
    const cancel = await admittedMessage({ ...first, messageId: 'delayed-cancel', messageText: '/cancel' });
    await enqueueMessage(first, {
      agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL,
    });
    const [later] = await agentTurnRuns();
    expect((await (await pollFleet('fleet-after-delayed-cancel', { agent_turn: true })).json()).run_id).toBe(later.id);
    expect(await cancelAgentTurn(cancel)).toBe(true);
    const heartbeat = await postAsFleet('/api/workers/heartbeat', {
      run_id: later.id, worker_id: 'fleet-after-delayed-cancel',
    });
    expect(await heartbeat.json()).toEqual({ continue: true });
  });

  it('propagates database failures and refuses an unbound cancellation receipt', async () => {
    const org = await createTestOrganization();
    const first = messageFor(org.id);
    await enqueueMessage(first, {
      agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL,
    });
    const cancel = await admittedMessage({ ...first, messageId: 'retryable-cancel', messageText: '/cancel' });
    const spy = vi.spyOn(db, 'getDb').mockImplementationOnce(() => { throw new Error('synthetic database failure'); });
    try { await expect(cancelAgentTurn(cancel)).rejects.toThrow('synthetic database failure'); }
    finally { spy.mockRestore(); }
    await expect(cancelAgentTurn({ ...cancel, runId: 0 })).rejects.toThrow('admitted message run ID');
    await expect(cancelAgentTurn({ ...cancel, messageId: 'wrong-message' })).rejects.toThrow('no matching admitted message');
    expect((await agentTurnRuns())[0].status).toBe('pending');
    expect(await cancelAgentTurn(cancel)).toBe(true);
    expect((await agentTurnRuns())[0].status).toBe('cancelled');
  });

  it('preserves a completion committed while cancellation waits for the active row', async () => {
    const org = await createTestOrganization();
    const sql = getTestDb();
    const first = messageFor(org.id);
    const deps = { agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL };
    await enqueueMessage(first, deps);
    const { run_id: activeId } = await (await pollFleet('fleet-completing-control', { agent_turn: true })).json();
    await enqueueMessage({ ...first, messageId: 'queued-after-completion' }, deps);
    const queued = (await agentTurnRuns())[1];
    const cancel = await admittedMessage({ ...first, messageId: 'completion-race-cancel', messageText: '/cancel' });
    let locked!: () => void;
    const lockReady = new Promise<void>((resolve) => { locked = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const completion = sql.begin(async (tx) => {
      await tx`UPDATE runs SET status = 'completed', completed_at = now(), exit_reason = 'ok' WHERE id = ${activeId}`;
      locked();
      await gate;
    });
    await lockReady;
    const control = cancelAgentTurn(cancel);
    try {
      await vi.waitFor(async () => {
        const waiting = await sql`
          SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%ORDER BY id FOR UPDATE%'
        `;
        expect(waiting.length).toBeGreaterThan(0);
      }, { timeout: 5_000, interval: 20 });
    } finally {
      release();
      await completion;
      await control;
    }
    expect((await runRow(activeId))).toMatchObject({ status: 'completed', exit_reason: 'ok' });
    expect((await runRow(queued.id)).status).toBe('pending');
  });

  it('carries a pinned sandbox as signed token claims and a remote-bash marker', async () => {
    const org = await createTestOrganization();
    await enqueueMessage(
      { ...messageFor(org.id), networkConfig: { allowedDomains: ['example.com'] }, nixConfig: { packages: ['ripgrep'] } } as MessagePayload,
      {
        agentSettings: settingsStore,
        catalog: catalogFor(tokenEchoingModule()),
        mcp: mcpFixture().mcp,
        gatewayUrl: GATEWAY_URL,
        runtime: { runtimeProviderId: 'vercel', sandboxId: 'sandbox-1' },
      }
    );
    const [run] = await agentTurnRuns();
    const turn = run.action_input.turn as { system_prompt: string; tools?: { remote_runtime?: unknown } };
    expect(turn.tools?.remote_runtime).toEqual({ provider_id: 'vercel' });
    expect(turn.system_prompt).toContain(
      "Your bash tool runs in the conversation's pinned remote sandbox and does not share the in-memory file workspace."
    );
    expect(turn.system_prompt).toContain(
      'Network access and installed tools in that sandbox follow its runtime configuration; direct package installation is blocked.'
    );
    expect(turn.system_prompt).not.toContain('The in-memory environment has no network access');
    // The exec route trusts only the signed token for these — never a body.
    const claims = verifyWorkerToken((run.action_input as { credential: string }).credential) as Record<string, unknown>;
    expect(claims).toMatchObject({
      runtimeProviderId: 'vercel',
      sandboxId: 'sandbox-1',
      allowedDomains: ['example.com'],
      nixPackages: ['ripgrep'],
    });
  });

  it('marks no remote bash for an unpinned conversation', async () => {
    const org = await createTestOrganization();
    await enqueueMessage(messageFor(org.id), {
      agentSettings: settingsStore,
      catalog: catalogFor(tokenEchoingModule()),
      mcp: mcpFixture().mcp,
      gatewayUrl: GATEWAY_URL,
    });
    const [run] = await agentTurnRuns();
    expect((run.action_input.turn as { tools?: { remote_runtime?: unknown } }).tools?.remote_runtime).toBeUndefined();
  });

  it('arms no turn marker and journals no run input', async () => {
    const org = await createTestOrganization();
    await enqueueMessage(messageFor(org.id), {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
    });

    const sql = getTestDb();
    // The PRODUCER writes neither. Both are keyed (deploymentName, messageId)
    // and first-writer-wins, and `handleMessage` already armed the marker and
    // journaled the input before calling the producer — a second write here
    // would let one turn terminate or replay another.
    const [markers] = (await sql`
      SELECT count(*)::int AS n FROM runs WHERE queue_name = 'internal:turn_timeout'
    `) as unknown as Array<{ n: number }>;
    expect(markers.n).toBe(0);
    const [journal] = (await sql`
      SELECT count(*)::int AS n FROM agent_run_input WHERE message_id = 'msg-turn'
    `) as unknown as Array<{ n: number }>;
    expect(journal.n).toBe(0);
  });

  it('serializes concurrent fleet claims for one conversation until completion', async () => {
    const org = await createTestOrganization();
    for (const messageId of ['claim-first', 'claim-second']) {
      await enqueueMessage({ ...messageFor(org.id), messageId }, {
        agentSettings: settingsStore, catalog: catalogFor(claudeModule()), gatewayUrl: GATEWAY_URL,
      });
    }
    const [first, second] = await agentTurnRuns();
    const workers = ['fleet-claim-a', 'fleet-claim-b', 'fleet-claim-c'];
    const responses = await Promise.all(workers.map((worker) => pollFleet(worker, { agent_turn: true })));
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
    const claims = await Promise.all(responses.map((response) => response.json()));
    expect(claims.filter((claim) => claim.run_id).map((claim) => claim.run_id)).toEqual([first.id]);
    expect((await runRow(second.id)).status).toBe('pending');

    const owner = workers[claims.findIndex((claim) => claim.run_id === first.id)];
    const complete = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: first.id, worker_id: owner, status: 'completed', session_jsonl: nativeSession(), text: 'first finished',
    });
    expect(complete.status).toBe(200);
    expect((await (await pollFleet('fleet-claim-next', { agent_turn: true })).json()).run_id).toBe(second.id);
  });

  it('does not skip a locked earlier turn to claim its later sibling', async () => {
    const org = await createTestOrganization();
    for (const messageId of ['locked-first', 'locked-second']) {
      await enqueueMessage({ ...messageFor(org.id), messageId }, {
        agentSettings: settingsStore, catalog: catalogFor(claudeModule()), gatewayUrl: GATEWAY_URL,
      });
    }
    const [first, second] = await agentTurnRuns();
    const sql = getTestDb();
    await sql.begin(async (tx) => {
      await tx`SELECT id FROM runs WHERE id = ${first.id} FOR UPDATE`;
      const response = await pollFleet('fleet-locked-claim', { agent_turn: true });
      expect(response.status).toBe(200);
      expect((await response.json()).run_id).toBeUndefined();
      expect((await runRow(second.id)).status).toBe('pending');
    });
    expect((await (await pollFleet('fleet-after-unlock', { agent_turn: true })).json()).run_id).toBe(first.id);
  });

  it.each(['before', 'after'])('serializes an earlier insert committed %s the locked recheck', async (position) => {
    const org = await createTestOrganization();
    await enqueueMessage(messageFor(org.id), {
      agentSettings: settingsStore, catalog: catalogFor(claudeModule()), gatewayUrl: GATEWAY_URL,
    });
    const [template] = await agentTurnRuns();
    const sql = getTestDb();
    await sql`UPDATE runs SET status = 'completed' WHERE id = ${template.id}`;
    let releaseInsert!: () => void;
    const insertGate = new Promise<void>((resolve) => { releaseInsert = resolve; });
    let inserted!: (id: number) => void;
    const earlierId = new Promise<number>((resolve) => { inserted = resolve; });
    const earlierCommit = sql.begin(async (tx) => {
      const [run] = await tx`
        INSERT INTO runs (organization_id, run_type, status, approval_status, action_input, parent_run_id)
        SELECT organization_id, run_type, 'pending', 'auto', action_input, parent_run_id FROM runs WHERE id = ${template.id}
        RETURNING id
      `;
      inserted(run.id);
      await insertGate;
    });
    const firstId = await earlierId;
    const realDb = db.getDb();
    let interleaved = false;
    let competingClaim: Record<string, unknown> | undefined;
    const barrierQuery = position === 'before'
      ? "SELECT pg_try_advisory_xact_lock"
      : 'SELECT r.id FROM runs r';
    const gatedDb = new Proxy(realDb, {
      get(target, property) {
        if (property === 'begin') return (fn: (tx: db.DbClient) => Promise<unknown>) =>
          target.begin((tx) => fn(new Proxy(tx, {
            apply(query, thisArg, args: unknown[]) {
              const result = Reflect.apply(query, thisArg, args);
              if (!interleaved && Array.from(args[0] as TemplateStringsArray).join(' ').includes(barrierQuery)) {
                return Promise.resolve(result).then(async (rows) => {
                  interleaved = true;
                  releaseInsert();
                  await earlierCommit;
                  if (position === 'after') {
                    // The later candidate is still pending in other snapshots.
                    // A row lock cannot stop a claimant of this earlier row.
                    const response = await pollFleet('fleet-during-recheck', { agent_turn: true });
                    expect(response.status).toBe(200);
                    competingClaim = await response.json();
                  }
                  return rows;
                });
              }
              return result;
            },
          })));
        return Reflect.get(target, property);
      },
    });
    const spy = vi.spyOn(db, 'getDb').mockReturnValue(gatedDb);
    try {
      const [later] = await sql`
        INSERT INTO runs (organization_id, run_type, status, approval_status, action_input, parent_run_id)
        SELECT organization_id, run_type, 'pending', 'auto', action_input, parent_run_id FROM runs WHERE id = ${template.id}
        RETURNING id
      `;
      const response = await pollFleet('fleet-insert-race', { agent_turn: true });
      expect(response.status).toBe(200);
      expect(interleaved).toBe(true);
      // Before recheck, the poll's second attempt picks the earlier row.
      // After recheck, the lock prevents overlapping claims of different rows.
      const claimedId = (await response.json()).run_id;
      expect(claimedId).toBe(position === 'before' ? firstId : later.id);
      if (position === 'after') {
        expect(competingClaim).toBeDefined();
        expect(competingClaim!.run_id).toBeUndefined();
      }
      expect((await agentTurnRuns()).filter((run) => run.status === 'pending')).toHaveLength(1);
      const complete = await postAsFleet('/api/workers/complete-agent-turn', {
        run_id: claimedId, worker_id: 'fleet-insert-race', status: 'completed', session_jsonl: nativeSession(), text: 'finished',
      });
      expect(complete.status).toBe(200);
      expect((await (await pollFleet('fleet-after-insert', { agent_turn: true })).json()).run_id)
        .toBe(position === 'before' ? later.id : firstId);
    } finally {
      spy.mockRestore();
      releaseInsert();
      await earlierCommit;
    }
  });

  it.each(['claimed', 'running'])(
    'keeps a crashed %s owner fenced until the reaper makes it terminal', async (status) => {
      const org = await createTestOrganization();
      for (const messageId of ['crashed-first', 'crashed-second']) {
        await enqueueMessage({ ...messageFor(org.id), messageId }, {
          agentSettings: settingsStore, catalog: catalogFor(claudeModule()), gatewayUrl: GATEWAY_URL,
        });
      }
      const [first, second] = await agentTurnRuns();
      const sql = getTestDb();
      await sql`
        UPDATE runs SET status = ${status}, claimed_by = 'fleet-crashed',
          claimed_at = now() - interval '1 hour', last_heartbeat_at = now() - interval '1 hour'
        WHERE id = ${first.id}
      `;
      expect((await (await pollFleet('fleet-before-reap', { agent_turn: true })).json()).run_id).toBeUndefined();
      expect(await sweepStaleAgentTurnRuns(60)).toEqual({ reaped: 1, delivered: 1, requeued: 0 });
      expect((await runRow(first.id)).status).toBe('timeout');
      expect((await (await pollFleet('fleet-after-reap', { agent_turn: true })).json()).run_id).toBe(second.id);
    }
  );

  it.each(['agent_id', 'conversation_id'])(
    'fails a turn with missing %s instead of executing without its conversation fence', async (field) => {
      const org = await createTestOrganization();
      await enqueueMessage(messageFor(org.id), {
        agentSettings: settingsStore, catalog: catalogFor(claudeModule()), gatewayUrl: GATEWAY_URL,
      });
      const [run] = await agentTurnRuns();
      const sql = getTestDb();
      await sql`
        UPDATE runs SET action_input = jsonb_set(action_input, '{turn}', (action_input->'turn') - ${field})
        WHERE id = ${run.id}
      `;
      const response = await pollFleet('fleet-invalid-scope', { agent_turn: true });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ skipped_run_id: run.id, error: 'agent turn run has an incomplete execution envelope' });
      expect((await runRow(run.id)).status).toBe('failed');
    }
  );

  it.each(['completed', 'failed', 'cancelled', 'timeout'])(
    'waits for an already-running later turn to become %s', async (terminalStatus) => {
      const org = await createTestOrganization();
      for (const messageId of ['waiting-first', 'running-second']) {
        await enqueueMessage({ ...messageFor(org.id), messageId }, {
          agentSettings: settingsStore, catalog: catalogFor(claudeModule()), gatewayUrl: GATEWAY_URL,
        });
      }
      const [first, second] = await agentTurnRuns();
      const sql = getTestDb();
      // Existing/out-of-order work must also fence the older pending row.
      await sql`UPDATE runs SET status = 'running', claimed_by = 'fleet-existing-owner' WHERE id = ${second.id}`;
      expect((await (await pollFleet('fleet-waiting', { agent_turn: true })).json()).run_id).toBeUndefined();
      await sql`UPDATE runs SET status = ${terminalStatus}, completed_at = now() WHERE id = ${second.id}`;
      expect((await (await pollFleet('fleet-released', { agent_turn: true })).json()).run_id).toBe(first.id);
    }
  );

  it('claims distinct organization, agent and conversation scopes independently', async () => {
    const org = await createTestOrganization();
    const otherOrg = await createTestOrganization();
    const base = messageFor(org.id);
    for (const message of [
      { ...base, messageId: 'scope-base' },
      { ...base, messageId: 'scope-org', organizationId: otherOrg.id },
      { ...base, messageId: 'scope-agent', agentId: 'other-agent' },
      { ...base, messageId: 'scope-conversation', conversationId: 'other-conversation' },
    ]) {
      await enqueueMessage(message, {
        agentSettings: settingsStore, catalog: catalogFor(claudeModule()), gatewayUrl: GATEWAY_URL,
      });
    }
    const runs = await agentTurnRuns();
    expect(runs).toHaveLength(4);
    const claims = await Promise.all(runs.map(async (_, index) =>
      (await pollFleet(`fleet-scope-${index}`, { agent_turn: true })).json()
    ));
    expect(claims.map((claim) => claim.run_id).sort()).toEqual(runs.map((run) => run.id).sort());
  });

  it('a fleet worker that advertises the lane claims it and receives the turn plus the credential', async () => {
    const org = await createTestOrganization();
    await enqueueMessage(messageFor(org.id), {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
    });
    const [run] = await agentTurnRuns();

    const response = await pollFleet('fleet-agent-turn', { agent_turn: true });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(Value.Check(PollResponseSchema, body)).toBe(true);
    expect(body.run_id).toBe(run.id);
    expect(body.run_type).toBe('agent_turn');
    expect(body.organization_id).toBe(org.id);
    expect(body.payload.turn.provider.model_id).toBe('claude-opus-4-8');
    // T2: `expect.any(String)` accepted ANY token here, so this would have
    // passed on a credential minted for another run or another org. The polled
    // token must be the one persisted on this run's envelope, and its claims
    // must scope it to this run and org — that scoping is what the secret
    // proxy and the MCP route authorize against.
    expect(body.credentials.provider).toBe('anthropic');
    expect(body.credentials.accessToken).toBe(run.action_input.credential);
    expect(verifyWorkerToken(body.credentials.accessToken)).toMatchObject({
      runId: run.id,
      organizationId: org.id,
      conversationId: 'conv-turn',
    });
    // A token from a DIFFERENT run must not verify as this one: proves the
    // assertion above is discriminating and not just re-reading one value.
    await enqueueMessage({ ...messageFor(org.id), messageId: 'msg-other' }, {
      agentSettings: settingsStore, catalog: catalogFor(claudeModule()), gatewayUrl: GATEWAY_URL,
    });
    const other = (await agentTurnRuns()).find((candidate) => candidate.id !== run.id);
    expect(other).toBeDefined();
    expect(verifyWorkerToken(other?.action_input.credential as string)?.runId).not.toBe(run.id);

    const sql = getTestDb();
    const [claimed] = (await sql`
      SELECT status, claimed_by FROM runs WHERE id = ${run.id}
    `) as unknown as Array<{ status: string; claimed_by: string }>;
    expect(claimed).toEqual({ status: 'running', claimed_by: 'fleet-agent-turn' });
  });

  it('a fleet worker without the capability leaves the run pending', async () => {
    const org = await createTestOrganization();
    await enqueueMessage(messageFor(org.id), {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
    });
    const [run] = await agentTurnRuns();

    // An older daemon advertises no `agent_turn`. If it could claim the row it
    // would fall through `executeRun`'s default arm into `executeSyncRun`.
    const response = await pollFleet('fleet-old-daemon', { db_egress_hardening: true });
    const body = await response.json();
    expect(body.run_id).toBeUndefined();

    const sql = getTestDb();
    const [still] = (await sql`
      SELECT status FROM runs WHERE id = ${run.id}
    `) as unknown as Array<{ status: string }>;
    expect(still.status).toBe('pending');
  });

  it('a user-scoped device worker cannot claim an agent turn', async () => {
    const org = await createTestOrganization();
    const user = await createTestUser();
    await addUserToOrganization(user.id, org.id, 'owner');
    await enqueueMessage(messageFor(org.id), {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
    });
    const [run] = await agentTurnRuns();

    const sql = getTestDb();
    await sql`
      INSERT INTO device_workers (user_id, worker_id, platform, capabilities, organization_id)
      VALUES (${user.id}, 'device-agent-turn', 'macos', ${sql.json([])}, ${org.id})
    `;
    const pat = await createTestPAT(user.id, org.id, { scope: 'device_worker:run' });
    const response = await post('/api/workers/poll', {
      token: pat.token,
      body: {
        worker_id: 'device-agent-turn',
        platform: 'macos',
        capabilities: { agent_turn: true },
      },
    });
    const body = await response.json();
    expect(body.run_id).toBeUndefined();

    const [still] = (await sql`
      SELECT status FROM runs WHERE id = ${run.id}
    `) as unknown as Array<{ status: string }>;
    expect(still.status).toBe('pending');
  });

  it('enqueues an AUTHORITATIVE turn: no selection gate, and the reply is delivered', async () => {
    const org = await createTestOrganization();
    const deps = {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
    };
    // No env var is set at all. Every agent runs natively now, so the turn is
    // produced anyway, and it owns the conversation's reply.
    await enqueueMessage(messageFor(org.id), deps);

    const [run] = await agentTurnRuns();
    expect(run).toBeDefined();
    // The completion route 409s a turn with no reply envelope, so the
    // producer must always stamp one.
    expect(run.action_input.reply).toMatchObject({
      message_id: expect.any(String),
      channel_id: expect.any(String),
      user_id: expect.any(String),
      platform: expect.any(String),
    });
  });

  it('THROWS when the enqueue fails unexpectedly, rather than swallowing it', async () => {
    const org = await createTestOrganization();
    // Two different failure shapes, two different contracts:
    //  - A misconfiguration the producer can NAME is returned as a code, so
    //    the caller discharges the armed marker with the real reason (see the
    //    misconfiguration tests below).
    //  - An UNEXPECTED failure has no user-facing explanation, so it must
    //    propagate into the queue's retry/fail handling instead of vanishing.
    // Here the settings store itself blows up, which is neither anticipated
    // nor explainable to the user.
    await expect(
      enqueueMessage(messageFor(org.id), {
        agentSettings: {
          getSettings: () => {
            throw new Error('settings store unreachable');
          },
        } as unknown as AgentSettingsStore,
        catalog: catalogFor(claudeModule()),
        gatewayUrl: GATEWAY_URL,
      })
    ).rejects.toThrow('settings store unreachable');
  });

  it('names the misconfiguration when the agent cannot run, instead of dropping the message', async () => {
    const org = await createTestOrganization();
    const deps = {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
    };

    // Each of these used to be a silent `return`. That was right while a
    // managed subprocess still answered the user. This lane is now the ONLY
    // execution path AND `handleMessage` arms the turn-liveness marker before
    // enqueueing, so a silent skip spends the whole deadline and then blames
    // an unresponsive worker for what is really a misconfiguration. The
    // producer must name the cause so the marker can carry its remediation.

    const noModel = messageFor(org.id);
    noModel.agentOptions = {};
    expect(await enqueueMessage(noModel, deps)).toBe(AgentErrorCode.NO_MODEL_CONFIGURED);
    expect(await agentTurnRuns()).toHaveLength(0);

    // Google speaks a protocol whose pi-ai adapter is not fetch-native, so it
    // cannot be bundled for the isolate. The user's fix is the model choice.
    expect(
      await enqueueMessage(messageFor(org.id), {
        ...deps,
        catalog: catalogFor(claudeModule({ sdkCompat: 'google' })),
      })
    ).toBe(AgentErrorCode.NO_MODEL_CONFIGURED);
    expect(await agentTurnRuns()).toHaveLength(0);

    // No public gateway URL means no URL a fleet worker could reach the proxy on.
    expect(await enqueueMessage(messageFor(org.id), { ...deps, gatewayUrl: undefined })).toBe(
      AgentErrorCode.NO_MODEL_CONFIGURED
    );
    expect(await agentTurnRuns()).toHaveLength(0);

    // Whatever code the producer reports MUST carry its own prose. The four
    // `PROVIDER_*` codes deliberately do not — they exist to relay the
    // provider's error text — so reporting one of those from here would render
    // an empty message with a lone CTA button. Assert the text, not just the
    // code, because the code alone looks right while showing the user nothing.
    expect(AGENT_ERRORS[AgentErrorCode.NO_MODEL_CONFIGURED].message).toBeTruthy();
  });

  it.each([
    ['https://generativelanguage.googleapis.com/v1beta/openai', false],
    ['https://compatible.example.test/v1', false],
    ['https://api.openai.com.evil.example/v1', false],
    ['http://api.openai.com/v1', false],
    ['https://api.openai.com/v1', true],
  ])('carries storage capability from upstream %s through the proxy', async (upstreamBaseUrl, supportsStore) => {
    const org = await createTestOrganization();
    await enqueueMessage(messageFor(org.id), {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule({
        sdkCompat: 'openai',
        getUpstreamConfig: () => ({ slug: 'compatible', upstreamBaseUrl }),
      })),
      gatewayUrl: GATEWAY_URL,
    });
    const [run] = await agentTurnRuns();
    expect(run.action_input.turn.provider).toMatchObject({
      api: 'openai-completions', compat: { supportsStore },
    });
    expect(run.action_input.turn.provider.base_url).toContain('gateway.test.invalid');
  });

  it('routes every fetch-native protocol, including OpenAI Responses', async () => {
    // `provider-catalog` promotes the OFFICIAL OpenAI provider from the
    // generic `openai` (Chat Completions) to `openai-responses`, so current
    // reasoning models can use tools. `openai-responses` was missing from
    // LANE_APIS, so that promotion made every official-OpenAI agent
    // unroutable — the producer returned NO_MODEL_CONFIGURED and the agent
    // could not run at all. pi-ai implements Responses on the same `openai`
    // package as completions, so it is isolate-compatible for the same
    // reason; the omission was the bug, not the promotion.
    const org = await createTestOrganization();
    for (const sdkCompat of ['anthropic', 'openai', 'openai-responses', 'openai-codex'] as const) {
      expect(
        await enqueueMessage(messageFor(org.id), {
          agentSettings: settingsStore,
          catalog: catalogFor(claudeModule({ sdkCompat })),
          gatewayUrl: GATEWAY_URL,
        })
      ).toBeUndefined();
    }
    // One admitted run per protocol — none silently dropped.
    expect(await agentTurnRuns()).toHaveLength(4);
  });

  it.each(['model', 'window tools'] as const)("delivers the %s misconfiguration to the client, not a deadline timeout", async (kind) => {
    const sql = getTestDb();
    const message = kind === 'model' ? messageFor((await createTestOrganization()).id) : await automationMessage();
    const organizationId = message.organizationId!;
    message.agentOptions = kind === 'model' ? {} : message.agentOptions;
    const deploymentName = 'agent-turn-unrunnable-fixture';

    // Exactly the sequence `handleMessage` runs: arm the liveness marker, then
    // produce the turn. Arming FIRST is what makes a silent skip dangerous —
    // the marker is a standing promise of a terminal event, and after the
    // managed lane's deletion nothing else can discharge it.
    const queue = {
      createQueue: async () => {},
      send: async (_q: string, body: unknown, opts?: { singletonKey?: string }) => {
        await sql`
          INSERT INTO runs (organization_id, run_type, queue_name, status, action_input, idempotency_key)
          VALUES (${organizationId}, 'chat_message', 'internal:turn_timeout', 'pending',
                  ${sql.json(body as Record<string, unknown>)}, ${opts?.singletonKey ?? null})
        `;
      },
    };
    await armTurnTimeout(queue as never, {
      messageId: message.messageId,
      channelId: message.channelId,
      conversationId: message.conversationId,
      userId: message.userId,
      platform: message.platform,
      platformMetadata: message.platformMetadata,
      deploymentName,
      organizationId,
    });

    const unrunnable = await enqueueMessage(message, {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
    });
    expect(unrunnable).toEqual(kind === 'model' ? AgentErrorCode.NO_MODEL_CONFIGURED
      : { error: expect.stringContaining('required tools are unavailable') });
    expect(await agentTurnRuns()).toHaveLength(0);

    // The consumer discharges the marker it armed, with the producer's reason.
    expect(await failTurnIfPending(deploymentName, message.messageId, unrunnable!)).toBe(true);
    expect(await failTurnIfPending(deploymentName, message.messageId, unrunnable!)).toBe(false);

    // The marker is gone, so the deadline sweep can never fire a second,
    // wrong-cause error for this turn.
    const [marker] = (await sql`
      SELECT count(*)::int AS n FROM runs
      WHERE queue_name = 'internal:turn_timeout' AND status = 'pending'
    `) as unknown as Array<{ n: number }>;
    expect(marker!.n).toBe(0);

    // What the user actually receives: the real cause, with prose and a CTA —
    // not WORKER_UNRESPONSIVE after the turn-liveness deadline of silence.
    const delivered = await threadResponsesGlobal();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      messageId: message.messageId,
      ...(kind === 'model' ? { errorCode: AgentErrorCode.NO_MODEL_CONFIGURED } : {}),
    });
    expect(delivered[0]!.errorCode).not.toBe(AgentErrorCode.WORKER_UNRESPONSIVE);
    expect(String(delivered[0]!.error)).toContain(kind === 'model' ? 'model' : 'required tools are unavailable');
  });

  it('stays silent when no turn is owed a reply at all', async () => {
    const org = await createTestOrganization();
    const deps = {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
    };

    // A message with neither text nor a resolvable attachment: both providers
    // reject an empty user turn, so enqueueing one could only ever produce a
    // failed run. Nothing is owed a reply, so this reports NO error code —
    // a terminal error here would invent a failure the user did not cause.
    const noText = messageFor(org.id);
    noText.messageText = '   ';
    expect(await enqueueMessage(noText, deps)).toBeUndefined();
    expect(await agentTurnRuns()).toHaveLength(0);
  });

  it('produces the turn for every agent, with no selection gate', async () => {
    const org = await createTestOrganization();
    // There is no env var and no allow-list any more: every agent runs
    // natively. The turn is produced and owns the conversation's reply.
    expect(
      await enqueueMessage(messageFor(org.id), {
        agentSettings: settingsStore,
        catalog: catalogFor(claudeModule()),
        gatewayUrl: GATEWAY_URL,
      })
    ).toBeUndefined();
    const runs = await agentTurnRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.action_input.reply).toBeDefined();
  });

  it("carries the message's image and non-image attachments as bytes", async () => {
    const org = await createTestOrganization();
    const message = messageFor(org.id);
    message.platformMetadata = {
      files: [
        {
          id: 'art-image',
          name: 'shot.png',
          mimetype: 'image/png',
          size: 4,
          // Inert: the producer resolves by artifact id, never by URL.
          downloadUrl: 'https://attacker.invalid/pwn.png',
        },
        { id: 'art-doc', name: 'report.pdf', mimetype: 'application/pdf', size: 2048 },
      ],
    };

    await enqueueMessage(message, {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
      artifacts: fakeArtifacts(),
    });

    const [run] = await agentTurnRuns();
    const turn = (run?.action_input as { turn: Record<string, unknown> }).turn;
    expect(turn.message_images).toEqual([
      { mime_type: 'image/png', data: Buffer.from('PNG!').toString('base64') },
    ]);
    // The non-image attachment now carries its BYTES too: the guest seeds them
    // into the turn's `input/` directory, which is what the subprocess lane's
    // mimetype-blind download gave the model on disk.
    expect(turn.message_files).toEqual([
      {
        name: 'report.pdf',
        mime_type: 'application/pdf',
        size: 2048,
        data: Buffer.from('%PDF').toString('base64'),
      },
    ]);
    // No attachment URL is anywhere in the envelope the guest will be handed.
    expect(JSON.stringify(turn)).not.toContain('attacker.invalid');
  });

  it.each(['application/pdf', 'image/png'])('claims an envelope with bounded %s attachment metadata', async (mimetype) => {
    const org = await createTestOrganization();
    const message = messageFor(org.id);
    message.platformMetadata = {
      files: [
        { name: 'n'.repeat(513), mimetype: 't'.repeat(129), size: -1 },
        { name: 'fractional', mimetype, size: 1.5 },
        ...Array.from({ length: 31 }, (_, i) => ({ name: `file-${i}`, mimetype, size: 0 })),
        { id: 'art-image', name: 'valid.png', mimetype: 'image/png' },
      ],
    };
    await enqueueMessage(message, {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
      artifacts: fakeArtifacts(),
    });
    const [run] = await agentTurnRuns();
    expect(Value.Check(AgentTurnPollPayloadSchema, { turn: run.action_input.turn })).toBe(true);
    const response = await pollFleet('fleet-attachment-boundary', { agent_turn: true });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.run_id).toBe(run.id);
    expect(Value.Check(AgentTurnPollPayloadSchema, body.payload)).toBe(true);
    expect(body.payload.turn.message_files).toHaveLength(32);
    expect(body.payload.turn.message_files.slice(0, 2)).toEqual([
      { name: 'n'.repeat(512), mime_type: 't'.repeat(128) },
      { name: 'fractional', mime_type: mimetype },
    ]);
    expect(body.payload.turn.message_images).toEqual([{ mime_type: 'image/png', data: Buffer.from('PNG!').toString('base64') }]);
    const [claimed] = await getTestDb()`SELECT status, claimed_by FROM runs WHERE id = ${run.id}`;
    expect(claimed).toMatchObject({ status: 'running', claimed_by: 'fleet-attachment-boundary' });
  });

  it('enqueues an attachment-only message once its image resolves, and refuses one whose image does not', async () => {
    const org = await createTestOrganization();
    const withImage = messageFor(org.id);
    withImage.messageText = '';
    withImage.platformMetadata = {
      files: [{ id: 'art-image', name: 'shot.png', mimetype: 'image/png', size: 4 }],
    };

    await enqueueMessage(withImage, {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
      artifacts: fakeArtifacts(),
    });

    const [run] = await agentTurnRuns();
    const turn = (run?.action_input as { turn: Record<string, unknown> }).turn;
    expect(turn.message_text).toBe('');
    expect(turn.message_images).toHaveLength(1);

    // The same message against a store that holds nothing: no image resolves,
    // no name survives either, so there is no turn to send.
    const unresolvable = messageFor(org.id);
    unresolvable.messageText = '';
    unresolvable.platformMetadata = {
      files: [{ name: 'shot.png', mimetype: 'image/png' }],
    };
    await enqueueMessage(unresolvable, {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
      artifacts: fakeArtifacts(),
    });
    // Still just the first run: the unresolvable one names the file, so it DOES
    // enqueue — what must never enqueue is a message with nothing at all.
    expect(await agentTurnRuns()).toHaveLength(2);
    const second = (await agentTurnRuns())[1];
    const secondTurn = (second?.action_input as { turn: Record<string, unknown> }).turn;
    expect(secondTurn.message_images).toBeUndefined();
    expect(secondTurn.message_files).toEqual([{ name: 'shot.png', mime_type: 'image/png' }]);
  });

  it("puts the model's own modalities on the envelope, from pi-ai's registry", async () => {
    const org = await createTestOrganization();
    await enqueueMessage(messageFor(org.id), {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    const turn = (run?.action_input as { turn: { provider: { input?: string[] } } }).turn;
    // Whatever pi-ai says this model accepts — asserted as a non-empty list
    // that always contains text, because the registry's per-model answer is
    // pi-ai's to change, not this test's to pin.
    expect(turn.provider.input).toContain('text');
  });

  // R7: the guest builds its `Model` from this envelope and has no registry to
  // ask, so a field the producer omits becomes a hardcoded default there. The
  // lane ran every agent with `reasoning:false` and an 8192-token ceiling
  // while the registry said otherwise for the same model.
  it("carries the registry's reasoning support and output ceiling for a known model", async () => {
    const org = await createTestOrganization();
    const message = messageFor(org.id);
    // A model pi-ai's registry actually carries, unlike the suite's default.
    message.agentOptions = { ...message.agentOptions, model: 'claude/claude-sonnet-4-5-20250929' };
    await enqueueMessage(message, {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    const turn = (run?.action_input as {
      turn: { provider: { model_id: string; reasoning?: boolean; max_tokens?: number } };
    }).turn;
    expect(turn.provider.model_id).toBe('claude-sonnet-4-5-20250929');
    // Asserted against the registry rather than a literal: pinning 64000 here
    // would keep passing after pi-ai revised the model.
    const registryModel = getModel('anthropic' as never, 'claude-sonnet-4-5-20250929' as never) as
      | { reasoning?: boolean; maxTokens?: number }
      | undefined;
    expect(registryModel).toBeDefined();
    expect(turn.provider.reasoning).toBe(registryModel?.reasoning === true);
    expect(turn.provider.max_tokens).toBe(registryModel?.maxTokens);
    // The regression this replaces: a reasoning model described as incapable.
    expect(turn.provider.reasoning).toBe(true);
  });

  // gpt-5-mini cannot turn reasoning off. Without the registry's level map the
  // guest's pi-ai sends `effort: "none"` for an unconfigured turn, and OpenAI
  // 400s the turn and its follow-up suggestions request.
  it("carries the registry's thinking level map", async () => {
    const org = await createTestOrganization();
    const message = messageFor(org.id);
    message.agentOptions = { ...message.agentOptions, model: 'openai/gpt-5-mini' };
    await enqueueMessage(message, {
      agentSettings: settingsStore,
      catalog: catalogFor(
        claudeModule({
          providerId: 'openai',
          sdkCompat: 'openai-responses',
          getUpstreamConfig: () => ({ slug: 'openai', upstreamBaseUrl: 'https://api.openai.com/v1' }),
        })
      ),
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    const turn = (run?.action_input as {
      turn: { effort?: string; provider: { thinking_level_map?: Record<string, string | null> } };
    }).turn;
    const registryModel = getModel('openai' as never, 'gpt-5-mini' as never) as
      | { thinkingLevelMap?: Record<string, string | null> }
      | undefined;
    expect(registryModel?.thinkingLevelMap?.off).toBeNull();
    expect(turn.provider.thinking_level_map).toEqual(registryModel?.thinkingLevelMap);
    expect(turn.effort).toBeUndefined();
  });

  it("preserves explicit effort without inventing capabilities for an unknown model", async () => {
    // `claude-opus-4-8` is not in pi-ai's registry, so there is no ceiling and
    // no reasoning flag to state — and an absent field is how the envelope says
    // "let the adapter decide" instead of inventing an answer on either side.
    // Claiming `reasoning: false` here would make the guest reject the effort
    // the caller configured, for a model that very likely supports it.
    const org = await createTestOrganization();
    const message = messageFor(org.id);
    message.agentOptions = { ...message.agentOptions, effort: 'medium' };
    await enqueueMessage(message, {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
    });

    const [run] = await agentTurnRuns();
    const turn = (run?.action_input as {
      turn: { effort?: string; provider: { model_id: string; reasoning?: boolean; max_tokens?: number } };
    }).turn;
    expect(turn.provider.model_id).toBe('claude-opus-4-8');
    expect(turn.provider.max_tokens).toBeUndefined();
    expect(turn.provider.reasoning).toBeUndefined();
    expect(turn.effort).toBe('medium');
  });

  it('carries ephemeralContext on the turn-scoped channel, NOT the durable message', async () => {
    // Both producers populate `ephemeralContext` (API body, and the chat
    // bridge's first-turn attention digest) and nothing read it, so a user
    // could supply context and get an answer that never saw it.
    const org = await createTestOrganization();
    await enqueueMessage(
      { ...messageFor(org.id), ephemeralContext: 'the deploy is frozen until Friday' },
      { agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL },
    );
    const [run] = await agentTurnRuns();
    const turn = run.action_input.turn as { message_text: string; ephemeral_context?: string };
    expect(turn.ephemeral_context).toBe('the deploy is frozen until Friday');
    // The durable user message replays on EVERY later turn, so folding a
    // one-turn hint into it would make it permanent history.
    expect(turn.message_text).toBe('what is the isolate lane?');
    expect(turn.message_text).not.toContain('frozen until Friday');
  });

  it('omits ephemeral_context entirely when the caller supplied none', async () => {
    const org = await createTestOrganization();
    await enqueueMessage(messageFor(org.id), {
      agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), gatewayUrl: GATEWAY_URL,
    });
    const [run] = await agentTurnRuns();
    expect(run.action_input.turn).not.toHaveProperty('ephemeral_context');
  });

  it('REGRESSION: /new starts the native session empty instead of replaying history', async () => {
    // The chat bridge turns `/new` into an ordinary turn stamped
    // `sessionReset`. Nothing consumed it, so poll hydrated the latest
    // snapshot and the reset became a normal prompt with the old context
    // still loaded — the user asked to start over and did not.
    const sql = getTestDb();
    const org = await createTestOrganization();
    const [prior] = await sql<{ id: number }>`
      INSERT INTO runs (run_type, status, organization_id, run_at)
      VALUES ('chat_message', 'completed', ${org.id}, now()) RETURNING id
    `;
    const history = nativeSession([
      { type: 'message', id: 'pre-reset', parentId: null,
        message: { role: 'user', content: 'history-the-user-asked-to-drop', timestamp: 1 } },
    ]);
    await sql`
      INSERT INTO agent_transcript_snapshot
        (organization_id, agent_id, conversation_id, run_id, snapshot_jsonl, byte_size, terminal_status)
      VALUES (${org.id}, ${AGENT_ID}, 'conv-turn', ${prior!.id}, ${history}, ${Buffer.byteLength(history)}, 'completed')
    `;

    const reset = { ...messageFor(org.id), platformMetadata: { sessionReset: true } };
    await enqueueMessage(reset, {
      agentSettings: settingsStore, catalog: catalogFor(claudeModule()), gatewayUrl: GATEWAY_URL,
    });
    const claimed = await (await pollFleet('fleet-reset', { agent_turn: true })).json();
    // Hydration is SKIPPED: the guest starts from an empty native session even
    // though a snapshot for this conversation exists.
    expect(claimed.payload.turn.session_jsonl).toBe('');
    // Nothing was deleted to achieve it — the prior snapshot row still stands,
    // so the reset stays forward-only and `events` is untouched.
    const [kept] = (await sql`
      SELECT snapshot_jsonl FROM agent_transcript_snapshot WHERE run_id = ${prior!.id}
    `) as unknown as Array<{ snapshot_jsonl: string }>;
    expect(kept?.snapshot_jsonl).toBe(history);
  });

  it('an ordinary turn in that same conversation still replays its history', async () => {
    // The control for the reset case above: without the flag, the snapshot is
    // hydrated. Asserting only the reset would pass if hydration broke wholesale.
    const sql = getTestDb();
    const org = await createTestOrganization();
    const [prior] = await sql<{ id: number }>`
      INSERT INTO runs (run_type, status, organization_id, run_at)
      VALUES ('chat_message', 'completed', ${org.id}, now()) RETURNING id
    `;
    const history = nativeSession();
    await sql`
      INSERT INTO agent_transcript_snapshot
        (organization_id, agent_id, conversation_id, run_id, snapshot_jsonl, byte_size, terminal_status)
      VALUES (${org.id}, ${AGENT_ID}, 'conv-turn', ${prior!.id}, ${history}, ${Buffer.byteLength(history)}, 'completed')
    `;
    await enqueueMessage(messageFor(org.id), {
      agentSettings: settingsStore, catalog: catalogFor(claudeModule()), gatewayUrl: GATEWAY_URL,
    });
    const claimed = await (await pollFleet('fleet-no-reset', { agent_turn: true })).json();
    expect(claimed.payload.turn.session_jsonl).toBe(history);
  });

});


describe('agent turn completion', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
    delete process.env.WORKER_API_TOKEN;
  });

  afterEach(() => {
  });

  it('stamps the tool ledger onto the terminal reply the guardrails read', async () => {
    // The middle of the ledger chain: the guest produces `tools_used` and the
    // output guardrail context carries `payload.toolsUsed` off the
    // thread_response row. This is the hop between them.
    const workerId = 'fleet-ledger';
    const runId = await claimedTurnRun(workerId);
    const response = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId, worker_id: workerId, status: 'completed',
      text: 'the isolate answer', stop_reason: 'stop',
      session_jsonl: nativeSession(), tools_used: ['query_sdk', 'send_message'],
      exit_reason: 'ok',
    });
    expect(response.status).toBe(200);
    const [reply] = await getTestDb()`
      SELECT action_input FROM runs
      WHERE queue_name = 'thread_response' AND action_input->>'messageId' = 'msg-turn'
    ` as unknown as Array<{ action_input: { toolsUsed?: string[] } }>;
    expect(reply?.action_input.toolsUsed).toEqual(['query_sdk', 'send_message']);
  });

  it('stamps an EMPTY ledger for a turn that called nothing', async () => {
    // `[]` and absent are different answers downstream: absent cannot prove a
    // miss, empty asserts one. A turn that called nothing must therefore report
    // `[]`, not omit the field.
    const workerId = 'fleet-ledger-empty';
    const runId = await claimedTurnRun(workerId);
    await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId, worker_id: workerId, status: 'completed',
      text: 'answered without tools', stop_reason: 'stop',
      session_jsonl: nativeSession(), tools_used: [], exit_reason: 'ok',
    });
    const [reply] = await getTestDb()`
      SELECT action_input FROM runs
      WHERE queue_name = 'thread_response' AND action_input->>'messageId' = 'msg-turn'
    ` as unknown as Array<{ action_input: Record<string, unknown> }>;
    expect(reply?.action_input.toolsUsed).toEqual([]);
    expect(reply?.action_input).toHaveProperty('toolsUsed');
  });

  it('leaves toolsUsed ABSENT when a worker reports none, rather than inventing []', async () => {
    // A completion with no ledger must not be recorded as "called nothing":
    // that would assert a miss on a turn we have no evidence about.
    const workerId = 'fleet-ledger-none';
    const runId = await claimedTurnRun(workerId);
    await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId, worker_id: workerId, status: 'completed',
      text: 'from an older worker', stop_reason: 'stop',
      session_jsonl: nativeSession(), exit_reason: 'ok',
    });
    const [reply] = await getTestDb()`
      SELECT action_input FROM runs
      WHERE queue_name = 'thread_response' AND action_input->>'messageId' = 'msg-turn'
    ` as unknown as Array<{ action_input: Record<string, unknown> }>;
    expect(reply?.action_input).not.toHaveProperty('toolsUsed');
  });

  it('records the native session on the run row and is idempotent on a retry', async () => {
    const workerId = 'fleet-complete';
    const runId = await claimedTurnRun(workerId);

    const session_jsonl = nativeSession();
    const response = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId,
      worker_id: workerId,
      status: 'completed',
      text: 'the isolate answer',
      stop_reason: 'stop',
      usage: { input: 11, output: 7 },
      session_jsonl,
      exit_reason: 'ok',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, status: 'completed' });

    const row = await runRow(runId);
    expect(row.status).toBe('completed');
    expect(row.exit_reason).toBe('ok');
    expect(row.output_tail).toBe('the isolate answer');
    expect(row.error_message).toBe(null);
    // The turn envelope survives alongside the result, so a completed run
    // still shows what it was asked to do, not only what it answered.
    expect(row.action_input.turn).toBeDefined();
    expect(row.action_input.result).toEqual({
      text: 'the isolate answer',
      stop_reason: 'stop',
      usage: { input: 11, output: 7 },
      session_jsonl,
    });

    // An exact retry (worker reconnect, at-least-once delivery) is
    // acknowledged without re-transitioning.
    const exact = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId,
      worker_id: workerId,
      status: 'completed',
      text: 'the isolate answer',
      stop_reason: 'stop',
      usage: { input: 11, output: 7 },
      session_jsonl,
      exit_reason: 'ok',
    });
    expect(await exact.json()).toEqual({
      ok: true,
      status: 'completed',
      idempotent: true,
    });
    // A conflicting retry (flipped status, new error) is rejected without a
    // second terminal — never acknowledged as idempotent.
    const retry = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId,
      worker_id: workerId,
      status: 'failed',
      error: 'a late duplicate report',
    });
    expect(retry.status).toBe(409);
    expect(await retry.json()).toMatchObject({ error: expect.stringMatching(/conflict/i) });
    expect((await runRow(runId)).status).toBe('completed');
  });

  it('persists native IDs, tool pairs and summaries verbatim under the completion fence', async () => {
    const workerId = 'fleet-native-snapshot';
    const runId = await claimedTurnRun(workerId);
    const session = nativeSession([
      { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'count' } },
      { type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: [
        { type: 'toolCall', id: 'call-count', name: 'query_sdk', arguments: { code: 'entities.count()' } },
      ], stopReason: 'toolUse' } },
      { type: 'message', id: 't1', parentId: 'a1', message: { role: 'toolResult', toolCallId: 'call-count', toolName: 'query_sdk', content: [{ type: 'text', text: '3' }], isError: false } },
      { type: 'message', id: 'a2', parentId: 't1', message: { role: 'assistant', content: [{ type: 'text', text: 'there are 3' }], stopReason: 'stop' } },
      { type: 'custom', id: 'flush1', parentId: 'a2', customType: 'lobu.memory_flush_state', data: { compactionCount: 0, outcome: 'stored' } },
      { type: 'compaction', id: 'c1', parentId: 'flush1', firstKeptEntryId: 'u1', summary: 'Counted three.', tokensBefore: 900, details: { readFiles: ['a.txt'], modifiedFiles: ['b.txt'] } },
    ]);
    const response = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId, worker_id: workerId, status: 'completed', text: 'there are 3', session_jsonl: session,
    });
    expect(await response.json()).toMatchObject({ status: 'completed' });
    const sql = getTestDb();
    const [snapshot] = await sql`SELECT snapshot_jsonl, byte_size FROM agent_transcript_snapshot WHERE run_id = ${runId}`;
    expect(snapshot.snapshot_jsonl).toBe(session);
    expect(snapshot.byte_size).toBe(Buffer.byteLength(session));
    const late = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId, worker_id: workerId, status: 'completed', text: 'late overwrite', session_jsonl: nativeSession(),
    });
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: expect.stringMatching(/conflict/i) });
    const snapshots = await sql`SELECT snapshot_jsonl FROM agent_transcript_snapshot WHERE run_id = ${runId}`;
    expect(snapshots.map((row) => row.snapshot_jsonl)).toEqual([session]);
    expect(await threadResponses()).toHaveLength(1);
  });

  it('does not persist a stale completion after its lease changes during the request', async () => {
    const workerId = 'fleet-lost-lease';
    const runId = await claimedTurnRun(workerId);
    const realDb = db.getDb();
    let leaseChanged = false;
    const stolenLease = new Proxy(realDb, {
      get(target, property) {
        if (property === 'begin') return async (fn: (tx: db.DbClient) => Promise<unknown>) => {
          if (!leaseChanged) {
            leaseChanged = true;
            await realDb`UPDATE runs SET claimed_by = 'fleet-new-owner' WHERE id = ${runId}`;
          }
          return target.begin(fn);
        };
        return Reflect.get(target, property);
      },
    });
    const spy = vi.spyOn(db, 'getDb').mockReturnValue(stolenLease);
    try {
      const response = await postAsFleet('/api/workers/complete-agent-turn', {
        run_id: runId, worker_id: workerId, status: 'completed', text: 'stale answer', session_jsonl: nativeSession(),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toHaveProperty('error');
      expect(leaseChanged).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect((await runRow(runId)).status).toBe('running');
    expect(await realDb`SELECT id FROM agent_transcript_snapshot WHERE run_id = ${runId}`).toHaveLength(0);
    expect(await threadResponses()).toHaveLength(0);
    const completion = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId, worker_id: 'fleet-new-owner', status: 'completed', text: 'current answer', session_jsonl: nativeSession(),
    });
    expect(await completion.json()).toEqual({ ok: true, status: 'completed' });
    expect(await realDb`SELECT id FROM agent_transcript_snapshot WHERE run_id = ${runId}`).toHaveLength(1);
  });

  it('fails the run when the worker reports a failed turn', async () => {
    const workerId = 'fleet-fail';
    const runId = await claimedTurnRun(workerId);

    const response = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId,
      worker_id: workerId,
      status: 'failed',
      error: 'the provider refused the request',
      exit_reason: 'error_message',
    });
    expect(await response.json()).toEqual({ ok: true, status: 'failed' });

    const row = await runRow(runId);
    expect(row.status).toBe('failed');
    expect(row.error_message).toBe('the provider refused the request');
    expect(row.exit_reason).toBe('error_message');
  });

  it('refuses a worker that did not claim the run', async () => {
    const runId = await claimedTurnRun('fleet-claimant');

    const response = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId,
      worker_id: 'fleet-impostor',
      status: 'completed',
      session_jsonl: nativeSession(),
      text: 'not mine to report',
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toHaveProperty('error');
    expect((await runRow(runId)).status).toBe('running');
  });

  it('an authoritative turn publishes the reply and persists its native session', async () => {
    const workerId = 'fleet-delivers';
    const runId = await claimedTurnRun(workerId);
    const sql = getTestDb();
    const response = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId,
      worker_id: workerId,
      status: 'completed',
      text: 'the isolate lane answered',
      session_jsonl: nativeSession(),
    });
    expect(response.status).toBe(200);

    const row = await runRow(runId);
    expect(row.status).toBe('completed');

    // The reply is queued for the same thread_response delivery the subprocess
    // lane uses, addressed from the run's own reply envelope.
    const [reply] = (await sql`
      SELECT action_input FROM runs
      WHERE queue_name = 'thread_response' AND run_type = 'chat_message'
      ORDER BY id DESC LIMIT 1
    `) as unknown as Array<{ action_input: Record<string, unknown> }>;
    expect(reply.action_input).toMatchObject({
      messageId: 'msg-turn',
      channelId: 'api_user-turn',
      conversationId: 'conv-turn',
      userId: 'user-turn',
      platform: 'api',
      finalText: 'the isolate lane answered',
    });

    // And the turn joins the conversation's transcript, so the next turn's
    // history includes it.
    const [snapshot] = (await sql`
      SELECT snapshot_jsonl FROM agent_transcript_snapshot WHERE run_id = ${runId}
    `) as unknown as Array<{ snapshot_jsonl: string }>;
    expect(snapshot.snapshot_jsonl).toBe(nativeSession());
  });

  it.each([
    ['missing', undefined],
    ['malformed JSON', '{invalid'],
    ['missing header', JSON.stringify({ type: 'message', id: 'x', parentId: null, message: { role: 'user' } })],
    ['duplicate IDs', nativeSession([
      { type: 'message', id: 'x', parentId: null, message: { role: 'user' } },
      { type: 'message', id: 'x', parentId: 'x', message: { role: 'assistant' } },
    ])],
    ['dangling parent', nativeSession([{ type: 'message', id: 'x', parentId: 'missing', message: { role: 'user' } }])],
    ['dangling summary', nativeSession([{ type: 'compaction', id: 'x', parentId: null, firstKeptEntryId: 'missing', summary: 'lost history', tokensBefore: 1 }])],
    ['NUL byte', nativeSession() + '\0'],
    // Not in this table: an OVERSIZE snapshot. It is valid, and failing it
    // failed every later turn of the conversation too (the log is append-only,
    // so each one re-hydrated and outgrew the same stored snapshot). It is
    // trimmed to its latest compaction instead — see "trims the persisted
    // session to its latest compaction".
  ])('fails a %s snapshot visibly and preserves the previous session', async (_kind, session_jsonl) => {
    const workerId = 'fleet-invalid-snapshot';
    const runId = await claimedTurnRun(workerId);
    const sql = getTestDb();
    const [run] = await sql`SELECT organization_id FROM runs WHERE id = ${runId}`;
    const [prior] = await sql`
      INSERT INTO runs (organization_id, run_type, status, action_input)
      VALUES (${run.organization_id}, 'chat_message', 'completed', '{}'::jsonb) RETURNING id
    `;
    const previous = nativeSession();
    await sql`
      INSERT INTO agent_transcript_snapshot
        (organization_id, agent_id, conversation_id, run_id, snapshot_jsonl, byte_size, terminal_status)
      VALUES (${run.organization_id}, ${AGENT_ID}, 'conv-turn', ${prior.id}, ${previous}, ${Buffer.byteLength(previous)}, 'completed')
    `;
    const response = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId, worker_id: workerId, status: 'completed', text: 'unpersisted answer', session_jsonl,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, status: 'failed' });
    const result = await runRow(runId);
    expect(result.status).toBe('failed');
    expect(result.error_message).toContain('snapshot');
    expect(result.exit_reason).toBe('error_message');
    expect(result.action_input.result).not.toHaveProperty('session_jsonl');
    const snapshots = await sql`SELECT run_id, snapshot_jsonl FROM agent_transcript_snapshot`;
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({ run_id: prior.id, snapshot_jsonl: previous });
    const replies = await threadResponses();
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ messageId: 'msg-turn', error: result.error_message });
    expect(replies[0]).not.toHaveProperty('finalText');
  });

  it('a failed authoritative turn delivers the error instead of hanging the client', async () => {
    const workerId = 'fleet-delivers-error';
    const runId = await claimedTurnRun(workerId);
    const sql = getTestDb();
    const response = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId,
      worker_id: workerId,
      status: 'failed',
      error: 'the provider refused',
    });
    expect(response.status).toBe(200);

    const [reply] = (await sql`
      SELECT action_input FROM runs
      WHERE queue_name = 'thread_response' AND run_type = 'chat_message'
      ORDER BY id DESC LIMIT 1
    `) as unknown as Array<{ action_input: Record<string, unknown> }>;
    expect(reply.action_input).toMatchObject({ messageId: 'msg-turn', error: 'the provider refused' });
    // A failed turn writes no transcript: there is no answer to remember.
    const [{ n }] = (await sql`
      SELECT count(*)::int AS n FROM agent_transcript_snapshot WHERE run_id = ${runId}
    `) as unknown as Array<{ n: number }>;
    expect(n).toBe(0);
  });

  /** Just the delta spans of a set of thread_response rows, in order. */
  function rows_delta(rows: Array<Record<string, unknown>>): unknown[] {
    return rows.filter((row) => row.delta !== undefined).map((row) => row.delta);
  }

  /** The queued thread_response rows, oldest first. */
  async function threadResponses(): Promise<Array<Record<string, unknown>>> {
    const sql = getTestDb();
    const rows = (await sql`
      SELECT action_input FROM runs
      WHERE queue_name = 'thread_response' AND run_type = 'chat_message'
      ORDER BY id ASC
    `) as unknown as Array<{ action_input: Record<string, unknown> }>;
    return rows.map((row) => row.action_input);
  }

  it('drops an oversize or malformed span unpublished and unacknowledged, and keeps the beat', async () => {
    const workerId = 'fleet-oversize-span';
    const runId = await claimedTurnRun(workerId);
    // One past TURN_DELTA_MAX_CHARS (24_000): the schema bound, now enforced.
    const oversize = await postAsFleet('/api/workers/heartbeat', {
      run_id: runId,
      worker_id: workerId,
      turn_delta: { text: 'x'.repeat(24_001), sequence: 1 },
    });
    expect(oversize.status).toBe(200);
    expect(await oversize.json()).toEqual({ continue: true });
    const malformed = await postAsFleet('/api/workers/heartbeat', {
      run_id: runId,
      worker_id: workerId,
      turn_tool_events: [{ tool_call_id: 'c', name: 'x', is_error: 'yes', output: 'o' }],
    });
    expect(malformed.status).toBe(200);
    expect(await threadResponses()).toHaveLength(0);
    // A well-formed span still streams.
    const fine = await postAsFleet('/api/workers/heartbeat', {
      run_id: runId,
      worker_id: workerId,
      turn_delta: { text: 'ok', sequence: 1 },
    });
    expect(await fine.json()).toMatchObject({ turn_delta_ack: { sequence: 1, published: true } });
    // The liveness status is published off the beat's reply path (`void`), so
    // an immediate read cannot see it land — the check above is only as strong
    // as the race. Wait for the well-formed span's row, issued two round trips
    // AFTER the dropped beats, and assert those beats still contributed
    // nothing. A dropped payload means the beat carried something the server
    // refused, not that the beat was silent, so it must publish neither the
    // span nor a status standing in for it.
    await vi.waitFor(async () => {
      expect(await threadResponses()).toHaveLength(1);
    }, { timeout: 5_000, interval: 20 });
    expect((await threadResponses()).every((row) => row.statusUpdate === undefined)).toBe(true);
  });

  it('streams an in-flight turn to the client on the heartbeat it already sends', async () => {
    const workerId = 'fleet-streams';
    const runId = await claimedTurnRun(workerId);

    // The worker beats twice as the reply grows. The text is INCREMENTAL: the
    // second beat CONTINUES the first rather than restating it, because every
    // renderer of a delta appends (`ApiResponseRenderer` -> the SPA's
    // `textOut += content`), exactly as the subprocess lane's
    // `sendStreamDelta(delta, false)` intends.
    const first = await postAsFleet('/api/workers/heartbeat', {
      run_id: runId,
      worker_id: workerId,
      turn_delta: { text: 'the isolate', sequence: 1 },
    });
    expect(first.status).toBe(200);
    // The ack is what lets the worker retire the span it sent. Without one it
    // must re-send the same text under the same sequence.
    expect(await first.json()).toMatchObject({
      turn_delta_ack: { sequence: 1, published: true },
    });
    const second = await postAsFleet('/api/workers/heartbeat', {
      run_id: runId,
      worker_id: workerId,
      turn_delta: { text: ' lane answered', sequence: 2 },
    });
    expect(second.status).toBe(200);

    const rows = await threadResponses();
    expect(rows).toHaveLength(2);
    // Addressed from the RUN's own reply envelope, never from the heartbeat
    // body — the worker names no destination and cannot.
    expect(rows[0]).toMatchObject({
      messageId: 'msg-turn',
      channelId: 'api_user-turn',
      conversationId: 'conv-turn',
      userId: 'user-turn',
      platform: 'api',
      delta: 'the isolate',
      // Not a replacement: the client appends this span to what it has.
      isFullReplacement: false,
    });
    expect(rows[1]).toMatchObject({
      delta: ' lane answered',
      isFullReplacement: false,
    });
    // Appending the spans — all the client does — rebuilds the reply exactly.
    expect(rows.map((row) => row.delta).join('')).toBe('the isolate lane answered');
    // A delta is not terminal: it carries no finalText and discharges nothing,
    // so the turn is still awaiting its completion.
    expect(rows[1].finalText).toBeUndefined();
    expect(rows[1].processedMessageIds).toBeUndefined();
    const row = await runRow(runId);
    expect(row.status).toBe('running');
  });

  it('never publishes the same span twice on a retried or reordered heartbeat', async () => {
    const workerId = 'fleet-reorder';
    const runId = await claimedTurnRun(workerId);

    await postAsFleet('/api/workers/heartbeat', {
      run_id: runId,
      worker_id: workerId,
      turn_delta: { text: 'the isolate', sequence: 1 },
    });
    await postAsFleet('/api/workers/heartbeat', {
      run_id: runId,
      worker_id: workerId,
      turn_delta: { text: ' lane answered', sequence: 2 },
    });
    // An older sequence arriving late (at-least-once delivery) would otherwise
    // append a span the client has already read, a second time.
    const stale = await postAsFleet('/api/workers/heartbeat', {
      run_id: runId,
      worker_id: workerId,
      turn_delta: { text: 'the isolate', sequence: 1 },
    });
    // The heartbeat itself still succeeds — liveness is its job, and a dropped
    // delta must never get a live turn reaped.
    expect(stale.status).toBe(200);
    // And it is ACKNOWLEDGED, as not-published: there is nothing more the
    // worker can do about a sequence the run has already passed, so it retires
    // the batch rather than re-sending it forever.
    expect(await stale.json()).toMatchObject({
      turn_delta_ack: { sequence: 1, published: false },
    });
    // A redelivery of the newest sequence is likewise not republished.
    const redelivered = await postAsFleet('/api/workers/heartbeat', {
      run_id: runId,
      worker_id: workerId,
      turn_delta: { text: ' lane answered', sequence: 2 },
    });
    expect(await redelivered.json()).toMatchObject({
      turn_delta_ack: { sequence: 2, published: false },
    });

    // Exactly the two spans, each once: the retry duplicated nothing and the
    // reorder erased nothing.
    expect(rows_delta(await threadResponses())).toEqual([
      'the isolate',
      ' lane answered',
    ]);
  });

  it('answers a SILENT beat with a liveness status, and a carrying beat with none', async () => {
    // The subprocess lane's unconditional `status_update` is gone with that
    // lane, so a turn that is thinking or waiting on a tool says nothing on the
    // wire — indistinguishable from a dead worker to the SPA's stream and to
    // the chat platforms' typing indicator, which this row alone drives.
    const workerId = 'fleet-silent-beat';
    const runId = await claimedTurnRun(workerId);

    const silent = await postAsFleet('/api/workers/heartbeat', {
      run_id: runId,
      worker_id: workerId,
    });
    expect(silent.status).toBe(200);

    // The publish is fired off the beat's reply path on purpose, so it is
    // observed rather than awaited.
    await vi.waitFor(async () => {
      expect(await threadResponses()).toHaveLength(1);
    }, { timeout: 5_000, interval: 20 });
    const [status] = await threadResponses();
    // Addressed from the RUN's envelope, exactly like the delta path — the
    // worker names no destination on a heartbeat and cannot.
    expect(status).toMatchObject({
      messageId: 'msg-turn',
      channelId: 'api_user-turn',
      conversationId: 'conv-turn',
      userId: 'user-turn',
      platform: 'api',
      statusUpdate: { state: 'is working' },
    });
    // Non-terminal: it must not look like an answer to any consumer.
    expect(status.finalText).toBeUndefined();
    expect(status.processedMessageIds).toBeUndefined();
    expect(status.delta).toBeUndefined();

    // A beat that carries progress is already proof of it; a status alongside
    // would be write amplification for no extra signal.
    await postAsFleet('/api/workers/heartbeat', {
      run_id: runId,
      worker_id: workerId,
      turn_delta: { text: 'the isolate', sequence: 1 },
    });
    await postAsFleet('/api/workers/heartbeat', {
      run_id: runId,
      worker_id: workerId,
      turn_tool_events: [
        { tool_call_id: 'call-1', name: 'search_memory', is_error: false, output: 'ok' },
      ],
    });
    const rows = await threadResponses();
    expect(rows.filter((row) => row.statusUpdate !== undefined)).toHaveLength(1);
  });

  it('refuses a delta from a worker that did not claim the run', async () => {
    const claimantRunId = await claimedTurnRun('fleet-claimant-stream');
    // Not this worker's run: its text must not reach another turn's client.
    // The lease fence refuses it, and — critically — it gets NO ack, because
    // an ack would tell a worker to drop text it may legitimately still owe.
    const impostor = await postAsFleet('/api/workers/heartbeat', {
      run_id: claimantRunId,
      worker_id: 'fleet-impostor-stream',
      turn_delta: { text: 'not mine to publish', sequence: 1 },
    });
    expect(await impostor.json()).not.toMatchObject({
      turn_delta_ack: { published: true },
    });

    expect(await threadResponses()).toEqual([]);
  });

  it('publishes a finished tool call as the tool_use event both lanes use', async () => {
    const workerId = 'fleet-tool-trace';
    const runId = await claimedTurnRun(workerId);

    const beat = await postAsFleet('/api/workers/heartbeat', {
      run_id: runId,
      worker_id: workerId,
      turn_tool_events: [
        {
          tool_call_id: 'call-1',
          name: 'search_memory',
          input: { query: 'pricing' },
          is_error: false,
          output: '3 results',
        },
      ],
    });
    expect(beat.status).toBe(200);

    const rows = await threadResponses();
    expect(rows).toHaveLength(1);
    // The SAME customEvent name the subprocess lane emits per
    // `tool_execution_end`, so every consumer already subscribed to `tool_use`
    // sees this lane's tools without learning a second shape.
    expect(rows[0]).toMatchObject({
      conversationId: 'conv-turn',
      customEvent: {
        name: 'tool_use',
        // `input` is what the SPA renders as the tool row's args, as on the subprocess lane.
        data: { toolCallId: 'call-1', name: 'search_memory', input: { query: 'pricing' }, isError: false },
      },
    });
  });

  it('delivers a trace that arrives with the completion, not just on a beat', async () => {
    const workerId = 'fleet-tool-trace-trailing';
    const runId = await claimedTurnRun(workerId);

    // A turn's LAST tool call finishes after its final heartbeat, so its trace
    // has no beat left to ride. The heartbeat publish is fenced on the run
    // still being `running` and completion is what ends that, so before this
    // was carried on the completion body the trace was dropped every time —
    // a single-tool turn traced nothing at all.
    const response = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId,
      worker_id: workerId,
      status: 'completed',
      session_jsonl: nativeSession(),
      text: 'Saved that for you.',
      turn_tool_events: [
        {
          tool_call_id: 'call-save-1',
          name: 'save_memory',
          input: { title: 'release freeze' },
          is_error: false,
          output: 'saved',
        },
      ],
    });
    expect(response.status).toBe(200);

    const rows = await threadResponses();
    // The trace AND the answer, in that order: the tool row explains the reply,
    // so a client reading them in id order sees the work before the conclusion.
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      customEvent: {
        name: 'tool_use',
        data: { toolCallId: 'call-save-1', name: 'save_memory', isError: false },
      },
    });
    expect(rows[1]).toMatchObject({ finalText: 'Saved that for you.' });
  });

  it('completes without a trace batch when the turn called nothing', async () => {
    const workerId = 'fleet-tool-trace-none';
    const runId = await claimedTurnRun(workerId);

    // The field is optional and absent here: a turn that called no tool must
    // not manufacture an empty trace row beside its answer.
    const response = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId,
      worker_id: workerId,
      status: 'completed',
      session_jsonl: nativeSession(),
      text: 'No tools needed.',
    });
    expect(response.status).toBe(200);

    const rows = await threadResponses();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ finalText: 'No tools needed.' });
  });

  it('stamps repliedInBand so an in-band reply is not delivered twice', async () => {
    const workerId = 'fleet-in-band';
    const runId = await claimedTurnRun(workerId);

    // The agent called `send_message` into the conversation it is answering,
    // so the user has already READ the answer. The guest reports it; without
    // this flag the completion route would queue `text` as well and the user
    // would see the same answer twice.
    const response = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId,
      worker_id: workerId,
      status: 'completed',
      session_jsonl: nativeSession(),
      text: 'I posted the summary above.',
      replied_in_band: true,
    });
    expect(response.status).toBe(200);

    const rows = await threadResponses();
    expect(rows).toHaveLength(1);
    // The row still carries the reply — it is the authoritative record and
    // other consumers read it — but it is marked, and the renderers' existing
    // suppression (`chat-response-bridge`) is what drops the delivery.
    expect(rows[0]).toMatchObject({
      finalText: 'I posted the summary above.',
      repliedInBand: true,
    });
  });

  it('leaves an ordinary turn unmarked, so only a positive signal suppresses', async () => {
    const workerId = 'fleet-not-in-band';
    const runId = await claimedTurnRun(workerId);

    await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId,
      worker_id: workerId,
      status: 'completed',
      session_jsonl: nativeSession(),
      text: 'here is the answer',
    });

    const rows = await threadResponses();
    expect(rows).toHaveLength(1);
    // Absent, not false: suppression acts on a positive signal only, never on
    // silence, so an older worker still gets its reply delivered.
    expect(rows[0].repliedInBand).toBeUndefined();
  });

  it('never marks a FAILED turn as replied in band', async () => {
    const workerId = 'fleet-in-band-failed';
    const runId = await claimedTurnRun(workerId);

    await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId,
      worker_id: workerId,
      status: 'failed',
      error: 'provider refused',
      replied_in_band: true,
    });

    const rows = await threadResponses();
    expect(rows).toHaveLength(1);
    // An error is not a duplicate of the reply and must always surface, so the
    // flag never rides an error row — suppressing it would leave the user with
    // no message at all.
    expect(rows[0].repliedInBand).toBeUndefined();
    expect(rows[0].error).toBe('provider refused');
  });

  it('classifies a native provider failure and preserves its CTA context', async () => {
    const workerId = 'fleet-provider-quota';
    const runId = await claimedTurnRun(workerId);
    const raw = '429 Weekly/Monthly Limit Exhausted';

    await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId,
      worker_id: workerId,
      status: 'failed',
      error: raw,
    });

    const rows = await threadResponses();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      error: raw,
      errorCode: AgentErrorCode.PROVIDER_QUOTA_EXHAUSTED,
      errorContext: { provider: 'claude', model: 'claude-opus-4-8' },
    });
    // The provider refused the request, so the run is NOT agent evidence.
    // Asserted here and not only in the classifier's unit test because
    // `outcome` is what the quality reads and Automation health actually
    // consume, and this route is the only writer for an agent turn.
    expect((await runRow(runId)).outcome).toBe('infra_error');
  });

  /**
   * The wording that was actually breaking in prod. Codex on a ChatGPT plan
   * reports its own subscription limit as prose — there is no HTTP status to
   * read, because the CLI talks to the provider itself and hands the adapter a
   * sentence. Over the 30 days to 2026-09-15 this shape accounted for 47 of
   * the 52 runs that a provider had refused and the platform recorded as the
   * agent's fault, with no remediation CTA for the user.
   *
   * Driven through the real completion route rather than the classifier alone:
   * the defect was never in the catalog's ability to match, it was that this
   * path's `outcome` write consulted a different, drifted list.
   */
  it.each([
    'You have hit your ChatGPT usage limit (pro plan). Try again in ~8700 minutes.',
    'codex exited with status 1: ERROR: You\'ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits.',
    '403 Access to model denied. Please make sure you are eligible for using the model.',
  ])('charges a prose provider refusal to infra and gives the user a CTA: %s', async (raw) => {
    const workerId = `fleet-refusal-${raw.slice(0, 12).replace(/\W+/g, '-')}`;
    const runId = await claimedTurnRun(workerId);

    await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId,
      worker_id: workerId,
      status: 'failed',
      error: raw,
    });

    const rows = await threadResponses();
    expect(rows).toHaveLength(1);
    // A code at all is the CTA: `AGENT_ERRORS` resolves every PROVIDER_* entry
    // to a remediation link, and an unclassified failure resolves to none.
    const code = (rows[0] as { errorCode?: AgentErrorCode }).errorCode;
    expect(code).toBeDefined();
    expect(AGENT_ERRORS[code!].cta).not.toBe('none');
    expect((await runRow(runId)).outcome).toBe('infra_error');
  });

  it('refuses an authoritative turn that carries nowhere to deliver', async () => {
    const workerId = 'fleet-authoritative';
    const runId = await claimedTurnRun(workerId);
    // Authoritative, but with the reply envelope removed — the deploy-skew
    // shape where a newer producer marks turns authoritative and an older one
    // stamped no address. Completing it would transition the run and drop the
    // answer, leaving the client waiting forever, so it stays claimable.
    const sql = getTestDb();
    await sql`
      UPDATE runs
      SET action_input = action_input - 'reply'
      WHERE id = ${runId}
    `;

    const response = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId,
      worker_id: workerId,
      status: 'completed',
      session_jsonl: nativeSession(),
      text: 'a reply nobody would deliver',
    });
    expect(response.status).toBe(409);
    const row = await runRow(runId);
    expect(row.status).toBe('running');
    expect(row.action_input.result).toBeUndefined();
  });

  it('the generic complete route refuses an agent turn and leaves it running', async () => {
    const workerId = 'fleet-generic';
    const runId = await claimedTurnRun(workerId);

    // A daemon that predates the lane would finalize the turn with sync
    // semantics, dropping the transcript and the reply. The reaper terminalizes
    // it instead.
    const response = await postAsFleet('/api/workers/complete', {
      run_id: runId,
      worker_id: workerId,
      status: 'completed',
      items_collected: 0,
    });
    expect(response.status).toBe(409);
    expect((await runRow(runId)).status).toBe('running');
  });
});

/**
 * The reaper's side of delivery: a fleet worker that crashes mid-turn never
 * reaches the completion route, so the run reaper is the only thing left that
 * can tell the client. It publishes the error the completion route would have,
 * as long as the run says where the reply goes.
 */
describe('agent turn reaper', () => {
  const STALE_THRESHOLD_SECONDS = 60;

  beforeEach(async () => {
    await cleanupTestDatabase();
    delete process.env.WORKER_API_TOKEN;
  });

  afterEach(() => {
  });

  /** The worker died: its last heartbeat is well past any threshold. */
  async function loseHeartbeat(runId: number) {
    const sql = getTestDb();
    await sql`
      UPDATE runs
      SET claimed_at = now() - interval '1 hour',
          last_heartbeat_at = now() - interval '1 hour'
      WHERE id = ${runId}
    `;
  }

  async function threadResponses() {
    const sql = getTestDb();
    return (await sql`
      SELECT action_input FROM runs
      WHERE queue_name = 'thread_response' AND run_type = 'chat_message'
      ORDER BY id
    `) as unknown as Array<{ action_input: Record<string, unknown> }>;
  }

  it('a crashed worker on an authoritative turn delivers the error instead of hanging the client', async () => {
    const runId = await claimedTurnRun('fleet-crashed');
    await loseHeartbeat(runId);
    await spendRerun(runId);

    // Through the real reaper tick, so the lane is proven reachable from the
    // 30s interval and not just from its own helper.
    const result = await reapStaleRuns();
    expect(result.acquired).toBe(true);
    expect(result.reaped).toBe(1);
    // The turn already had its one re-run, and connector retries never apply.
    expect(result.retriesCreated).toBe(0);

    const row = await runRow(runId);
    expect(row.status).toBe('timeout');
    expect(row.error_message).toBe('worker_heartbeat_lost');

    // The client gets the same thread_response the completion route publishes
    // on failure, addressed from the run's own reply envelope and rendered
    // through the shared error catalog.
    const replies = await threadResponses();
    expect(replies).toHaveLength(1);
    expect(replies[0].action_input).toMatchObject({
      messageId: 'msg-turn',
      channelId: 'api_user-turn',
      conversationId: 'conv-turn',
      userId: 'user-turn',
      platform: 'api',
      error: AGENT_ERRORS[AgentErrorCode.WORKER_DIED].message,
      errorCode: AgentErrorCode.WORKER_DIED,
      processedMessageIds: ['msg-turn'],
    });
    expect(replies[0].action_input.finalText).toBeUndefined();

    // A second tick finds nothing: the row is terminal, so no duplicate error.
    const again = await reapStaleRuns();
    expect(again.reaped).toBe(0);
    expect(await threadResponses()).toHaveLength(1);
  });

  it('a turn no worker ever claimed times out and tells the client it never started', async () => {
    const org = await createTestOrganization();
    await enqueueMessage(messageFor(org.id), {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
    });
    const [run] = await agentTurnRuns();
    const sql = getTestDb();
    await sql`UPDATE runs SET created_at = now() - interval '1 hour', run_at = now() - interval '1 hour' WHERE id = ${run.id}`;

    expect(await sweepStaleAgentTurnRuns(STALE_THRESHOLD_SECONDS)).toEqual({
      reaped: 1,
      delivered: 1, requeued: 0,
    });
    const row = await runRow(run.id);
    expect(row.status).toBe('timeout');
    expect(row.error_message).toBe('worker_claim_timeout');
    const replies = await threadResponses();
    expect(replies).toHaveLength(1);
    expect(replies[0].action_input).toMatchObject({
      messageId: 'msg-turn',
      errorCode: AgentErrorCode.WORKER_STARTUP_FAILED,
      error: AGENT_ERRORS[AgentErrorCode.WORKER_STARTUP_FAILED].message,
    });
  });

  it('reaps a stale turn and delivers its error, leaving a heartbeating turn alone', async () => {
    // Each claimed run is its own org and worker. A stale turn next to a fresh
    // one shows the sweep terminalizing the former — and telling its client
    // why — while leaving the latter untouched.
    const stale = await claimedTurnRun('fleet-stale');
    await loseHeartbeat(stale);
    await spendRerun(stale);
    const live = await claimedTurnRun('fleet-live');

    expect(await sweepStaleAgentTurnRuns(STALE_THRESHOLD_SECONDS)).toEqual({
      reaped: 1,
      delivered: 1, requeued: 0,
    });
    const staleRow = await runRow(stale);
    expect(staleRow.status).toBe('timeout');
    expect(staleRow.error_message).toBe('worker_heartbeat_lost');
    // The turn owed this client an answer and the worker died, so the client
    // is told rather than left waiting.
    const [delivered] = await threadResponses();
    expect(delivered!.action_input).toMatchObject({ errorCode: AgentErrorCode.WORKER_DIED });
    // The live turn just claimed, so its heartbeat is fresh.
    expect((await runRow(live)).status).toBe('running');
  });

  it('an authoritative turn with no reply address terminalizes without delivering', async () => {
    // The deploy-skew case the completion route's 409 covers: a producer that
    // stamped an authoritative turn without saying where the reply goes. The
    // reaper has nowhere to deliver to, but the row must not wedge the lane.
    const runId = await claimedTurnRun('fleet-unaddressed');
    await loseHeartbeat(runId);
    await spendRerun(runId);
    const sql = getTestDb();
    await sql`UPDATE runs SET action_input = action_input - 'reply' WHERE id = ${runId}`;

    expect(await sweepStaleAgentTurnRuns(STALE_THRESHOLD_SECONDS)).toEqual({
      reaped: 1,
      delivered: 0, requeued: 0,
    });
    expect((await runRow(runId)).status).toBe('timeout');
    expect(await threadResponses()).toHaveLength(0);
  });

  /** Arm the turn's liveness marker under the deployment the run derives. */
  async function armMarkerFor(runId: number) {
    const sql = getTestDb();
    const [run] = (await sql`SELECT organization_id, action_input FROM runs WHERE id = ${runId}`) as unknown as Array<{
      organization_id: string;
      action_input: { turn: { agent_id: string; conversation_id: string; message_id: string }; reply: { user_id: string; platform: string; channel_id: string } };
    }>;
    const deploymentName = generateDeploymentName({
      organizationId: run!.organization_id,
      agentId: run!.action_input.turn.agent_id,
      userId: run!.action_input.reply.user_id,
      platform: run!.action_input.reply.platform,
      channelId: run!.action_input.reply.channel_id,
      conversationId: run!.action_input.turn.conversation_id,
    });
    const queue = {
      createQueue: async () => {},
      send: async (_q: string, body: unknown, opts?: { singletonKey?: string; delayMs?: number }) => {
        await sql`
          INSERT INTO runs (organization_id, run_type, queue_name, status, action_input, idempotency_key, run_at)
          VALUES (${run!.organization_id}, 'internal', 'internal:turn_timeout', 'pending',
                  ${sql.json(body as Record<string, unknown>)}, ${opts?.singletonKey ?? null},
                  now() + ${Math.ceil((opts?.delayMs ?? 0) / 1000)} * interval '1 second')
        `;
      },
    };
    await armTurnTimeout(queue as never, {
      messageId: run!.action_input.turn.message_id,
      conversationId: run!.action_input.turn.conversation_id,
      userId: run!.action_input.reply.user_id,
      platform: run!.action_input.reply.platform,
      channelId: run!.action_input.reply.channel_id,
      deploymentName,
      organizationId: run!.organization_id,
    });
    return deploymentName;
  }

  /**
   * Anthropic's subscription rate limit reaches the worker as the bare word
   * "Error": the runtime keeps only the provider's message. The proxy still saw
   * the 429 and recorded it on the turn's marker, so the completion route takes
   * the code and status from there instead of charging the agent.
   */
  it('takes the provider failure the proxy recorded when the worker reports only "Error"', async () => {
    const workerId = 'fleet-bare-provider-error';
    const runId = await claimedTurnRun(workerId);
    const deploymentName = await armMarkerFor(runId);
    await markTurnProviderFailed(deploymentName, AgentErrorCode.PROVIDER_QUOTA_EXHAUSTED,
      'claude: HTTP 429 — PROVIDER_QUOTA_EXHAUSTED', 429);

    await postAsFleet('/api/workers/complete-agent-turn', { run_id: runId, worker_id: workerId, status: 'failed', error: 'Error' });

    const replies = await threadResponses();
    expect(replies).toHaveLength(1);
    expect(replies[0].action_input).toMatchObject({
      error: 'Error (HTTP 429)',
      errorCode: AgentErrorCode.PROVIDER_QUOTA_EXHAUSTED,
    });
    expect(await runRow(runId)).toMatchObject({ error_message: 'Error (HTTP 429)', outcome: 'infra_error' });
  });

  it('delivers upstream unavailability as an infrastructure failure', async () => {
    const workerId = 'fleet-provider-unavailable';
    const runId = await claimedTurnRun(workerId);
    const deploymentName = await armMarkerFor(runId);
    await markTurnProviderFailed(deploymentName, AgentErrorCode.PROVIDER_UNAVAILABLE,
      'example: HTTP 503 — PROVIDER_UNAVAILABLE', 503);

    await postAsFleet('/api/workers/complete-agent-turn', { run_id: runId, worker_id: workerId, status: 'failed', error: 'Error' });

    const replies = await threadResponses();
    expect(replies).toHaveLength(1);
    expect(replies[0].action_input).toMatchObject({
      errorCode: AgentErrorCode.PROVIDER_UNAVAILABLE,
    });
    expect(await runRow(runId)).toMatchObject({ error_message: 'Error (HTTP 503)', outcome: 'infra_error' });
  });

  it('leaves a bare worker error with the agent when the proxy recorded no provider failure', async () => {
    const workerId = 'fleet-bare-agent-error';
    const runId = await claimedTurnRun(workerId);
    await armMarkerFor(runId);

    await postAsFleet('/api/workers/complete-agent-turn', { run_id: runId, worker_id: workerId, status: 'failed', error: 'Error' });

    const replies = await threadResponses();
    expect(replies).toHaveLength(1);
    expect(replies[0].action_input).toMatchObject({ error: 'Error' });
    expect(replies[0].action_input.errorCode).toBeUndefined();
    expect(await runRow(runId)).toMatchObject({ error_message: 'Error', outcome: 'agent_error' });
  });

  async function markerSecondsLeft(): Promise<number | null> {
    const sql = getTestDb();
    const [row] = (await sql`
      SELECT EXTRACT(EPOCH FROM (run_at - now()))::int AS left FROM runs
      WHERE queue_name = 'internal:turn_timeout' AND status = 'pending'
    `) as unknown as Array<{ left: number }>;
    return row ? Number(row.left) : null;
  }

  async function turnRow(runId: number) {
    const sql = getTestDb();
    const [row] = (await sql`
      SELECT status, claimed_by, claimed_at, last_heartbeat_at, run_metadata, error_message
      FROM runs WHERE id = ${runId}
    `) as unknown as Array<{
      status: string;
      claimed_by: string | null;
      claimed_at: Date | null;
      last_heartbeat_at: Date | null;
      run_metadata: Record<string, unknown> | null;
      error_message: string | null;
    }>;
    return row!;
  }

  it.each(['api', 'slack'] as const)('re-runs a turn without a stored tool trace on %s', async (platform) => {
    const workerId = 'fleet-died-early';
    const runId = await claimedTurnRun(workerId, platform);
    await armMarkerFor(runId);
    // The dead attempt streamed part of an answer before it went silent.
    const partial = await postAsFleet('/api/workers/heartbeat', {
      run_id: runId, worker_id: workerId, turn_delta: { text: 'half an ans', sequence: 1 },
    });
    expect(await partial.json()).toMatchObject({ turn_delta_ack: { sequence: 1, published: true } });
    await loseHeartbeat(runId);

    expect(await sweepStaleAgentTurnRuns(STALE_THRESHOLD_SECONDS)).toEqual({ reaped: 0, delivered: 0, requeued: 1 });

    const requeued = await turnRow(runId);
    expect(requeued.status).toBe('pending');
    expect(requeued.claimed_by).toBeNull();
    expect(requeued.claimed_at).toBeNull();
    expect(requeued.last_heartbeat_at).toBeNull();
    expect(requeued.run_metadata?.turn_requeue_count).toBe(1);
    // The next attempt's worker numbers its deltas from 1 again.
    expect(requeued.run_metadata?.turn_delta_sequence).toBeUndefined();
    // No error reached the client: only the partial delta is on the wire.
    const replies = await threadResponses();
    expect(replies).toHaveLength(1);
    expect(replies[0].action_input.error).toBeUndefined();
    // The marker is back on the admission window, so the re-run waiting for a
    // worker is not failed as WORKER_UNRESPONSIVE before it is claimed.
    expect(await markerSecondsLeft()).toBeGreaterThan(intervals.runsReaperStaleAfterSeconds);

    // Claimable again, by any fleet worker.
    const again = await (await pollFleet('fleet-rerun', { agent_turn: true })).json();
    expect(again.run_id).toBe(runId);

    // Chat renderers replace the dead attempt's partial text. API clients only
    // append output events, so their retry waits for the authoritative final.
    for (const [sequence, text] of [[1, 'the whole'], [2, ' answer']] as const) {
      const beat = await postAsFleet('/api/workers/heartbeat', {
        run_id: runId, worker_id: 'fleet-rerun', turn_credential: again.credentials.accessToken, turn_delta: { text, sequence },
      });
      expect(await beat.json()).toMatchObject({ turn_delta_ack: { sequence, published: platform !== 'api' } });
    }
    const streamed = (await threadResponses()).slice(1).map((row) => row.action_input);
    expect(streamed.map((row) => [row.delta, row.isFullReplacement])).toEqual(platform === 'api' ? [] : [
      ['the whole', true],
      [' answer', false],
    ]);
    const completed = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId, worker_id: 'fleet-rerun', turn_credential: again.credentials.accessToken, status: 'completed',
      session_jsonl: nativeSession(), text: 'the whole answer',
    });
    expect(completed.status).toBe(200);
    expect((await threadResponses()).at(-1)?.action_input).toMatchObject({ finalText: 'the whole answer' });
  });

  // A trace is the only evidence for a call that reached no gateway route, so
  // it still counts for anything the turn's stored catalog does not route
  // through the gateway, even beside an MCP catalog of read-only tools.
  it.each([
    ['a tool the turn was not offered', 'search', undefined],
    ['a workspace tool', 'write', undefined],
    ['a workspace tool an MCP server also publishes', 'write', 'write'],
  ])('terminalizes a dead turn that already ran %s, as before', async (_kind, tool, alsoPublish) => {
    const workerId = 'fleet-died-after-tool';
    const runId = await claimedTurnRun(workerId, 'api', { mcp: mcpFixture({ alsoPublish }).mcp });
    const beat = await postAsFleet('/api/workers/heartbeat', {
      run_id: runId, worker_id: workerId,
      turn_tool_events: [{ tool_call_id: 'call-1', name: tool, is_error: false, output: 'ok' }],
    });
    expect(await beat.json()).toMatchObject({ turn_tool_ack: { received: 1 } });
    await loseHeartbeat(runId);

    expect(await sweepStaleAgentTurnRuns(STALE_THRESHOLD_SECONDS)).toEqual({ reaped: 1, delivered: 1, requeued: 0 });
    const row = await turnRow(runId);
    expect(row.status).toBe('timeout');
    expect(row.error_message).toBe('worker_heartbeat_lost');
    const errors = (await threadResponses()).filter((reply) => reply.action_input.error);
    expect(errors).toHaveLength(1);
    expect(errors[0].action_input).toMatchObject({ errorCode: AgentErrorCode.WORKER_DIED });
  });

  it('re-runs a dead turn at most once', async () => {
    const runId = await claimedTurnRun('fleet-first-death');
    await loseHeartbeat(runId);
    expect(await sweepStaleAgentTurnRuns(STALE_THRESHOLD_SECONDS)).toEqual({ reaped: 0, delivered: 0, requeued: 1 });
    expect((await (await pollFleet('fleet-second-attempt', { agent_turn: true })).json()).run_id).toBe(runId);
    await loseHeartbeat(runId);

    expect(await sweepStaleAgentTurnRuns(STALE_THRESHOLD_SECONDS)).toEqual({ reaped: 1, delivered: 1, requeued: 0 });
    expect((await turnRow(runId)).status).toBe('timeout');
    const [reply] = await threadResponses();
    expect(reply!.action_input).toMatchObject({ errorCode: AgentErrorCode.WORKER_DIED });
  });

  it('ends a heartbeating turn that outlives the executor timeout, without re-running it', async () => {
    const runId = await claimedTurnRun('fleet-wedged');
    const sql = getTestDb();
    // Heartbeat is fresh — the host interval keeps beating — but the attempt
    // started longer ago than any healthy execution can last.
    await sql`
      UPDATE runs
      SET claimed_at = now() - ${intervals.isolateTurnTimeoutMs / 1000 + STALE_THRESHOLD_SECONDS + 5} * interval '1 second',
          last_heartbeat_at = now()
      WHERE id = ${runId}
    `;

    expect(await sweepStaleAgentTurnRuns(STALE_THRESHOLD_SECONDS)).toEqual({ reaped: 1, delivered: 1, requeued: 0 });
    const row = await turnRow(runId);
    expect(row.status).toBe('timeout');
    expect(row.error_message).toBe('turn_max_age_exceeded');
    const [reply] = await threadResponses();
    expect(reply!.action_input).toMatchObject({ errorCode: AgentErrorCode.WORKER_UNRESPONSIVE });
  });

  it('leaves a heartbeating turn inside the executor timeout alone', async () => {
    const runId = await claimedTurnRun('fleet-slow');
    const sql = getTestDb();
    await sql`
      UPDATE runs
      SET claimed_at = now() - ${intervals.isolateTurnTimeoutMs / 1000 - 5} * interval '1 second',
          last_heartbeat_at = now()
      WHERE id = ${runId}
    `;
    expect(await sweepStaleAgentTurnRuns(STALE_THRESHOLD_SECONDS)).toEqual({ reaped: 0, delivered: 0, requeued: 0 });
    expect((await turnRow(runId)).status).toBe('running');
  });

  /**
   * The gateway routes a turn's tools reach, mounted as production mounts
   * them: `authenticateWorker` in front of `/internal/*`, and the MCP proxy's
   * REST tool route. `effects` counts calls that reached the handler.
   */
  function gatewayRoutes() {
    const effects = vi.fn();
    const app = new Hono();
    app.post('/lobu/internal/effect', authenticateWorker, (c) => { effects(); return c.json({ ok: true }); });
    app.get('/lobu/internal/read', authenticateWorker, (c) => { effects(); return c.json({ ok: true }); });
    const proxy = new McpProxy({
      getHttpServer: async (id: string) => ({ id, internal: id === 'lobu-memory', upstreamUrl: 'http://127.0.0.1:9/unreachable' }),
    } as never, { isReadOnlyLobuTool: isAuthorizationReadOnlyToolName });
    app.route('/lobu/mcp', proxy.getApp());
    return { app, effects };
  }

  async function credentialOf(runId: number): Promise<string> {
    const sql = getTestDb();
    const [run] = (await sql`SELECT action_input->>'credential' AS credential FROM runs WHERE id = ${runId}`) as unknown as Array<{ credential: string }>;
    return run!.credential;
  }

  function call(app: Hono, method: 'GET' | 'POST', path: string, credential: string, body: unknown = {}) {
    return app.fetch(new Request(`http://gateway.test${path}`, {
      method,
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
    }));
  }

  it.each([
    ['an internal route', '/lobu/internal/effect', {}],
    ['an MCP tool', '/lobu/mcp/external/tools/mutate', {}],
    ['an MCP JSON-RPC tool', '/lobu/mcp/external', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mutate', arguments: {} } }],
  ])('never re-runs an attempt whose call to %s reached the gateway but whose trace never arrived', async (_kind, path, body) => {
    const runId = await claimedTurnRun('fleet-tool-in-flight');
    const { app } = gatewayRoutes();
    // The tool acted at the gateway; the worker died before reporting it.
    await call(app, 'POST', path, await credentialOf(runId), body);
    expect((await turnRow(runId)).run_metadata?.turn_tool_started).toBe(true);
    await loseHeartbeat(runId);

    expect(await sweepStaleAgentTurnRuns(STALE_THRESHOLD_SECONDS)).toEqual({ reaped: 1, delivered: 1, requeued: 0 });
    expect((await turnRow(runId)).status).toBe('timeout');
    const [reply] = await threadResponses();
    expect(reply!.action_input).toMatchObject({ errorCode: AgentErrorCode.WORKER_DIED });
  });

  // A deploy restarting the worker mid-turn: every call so far was a read the
  // gateway passed without stamping, and the worker reported each one as a
  // trace on its heartbeat before it went away. The trace is not new evidence
  // of an effect, so the reaper tick re-runs the turn and it completes.
  it.each([
    ['a GET read', 'GET', '/lobu/internal/read', 'read_conversation'],
    ['a read-only Lobu tool', 'POST', '/lobu/mcp/lobu-memory/tools/query_sql', 'query_sql'],
  ] as const)('still re-runs an attempt that only made %s', async (_kind, method, path, tool) => {
    const workerId = 'fleet-read-only';
    const runId = await claimedTurnRun(workerId, 'api', { mcp: mcpFixture().mcp });
    const credential = await credentialOf(runId);
    const { app } = gatewayRoutes();
    await call(app, method, path, credential);
    expect((await turnRow(runId)).run_metadata?.turn_tool_started).toBe(false);
    const beat = await postAsFleet('/api/workers/heartbeat', {
      run_id: runId, worker_id: workerId, turn_credential: credential,
      turn_tool_events: [{ tool_call_id: 'call-read', name: tool, is_error: false, output: 'ok' }],
    });
    expect(await beat.json()).toMatchObject({ turn_tool_ack: { received: 1 } });
    expect((await turnRow(runId)).run_metadata?.turn_tool_started).toBe(false);
    await loseHeartbeat(runId);

    // Through the real reaper tick: nothing is reaped, nothing is delivered.
    expect(await reapStaleRuns()).toMatchObject({ acquired: true, reaped: 0 });
    const requeued = await turnRow(runId);
    expect(requeued.status).toBe('pending');
    expect(requeued.run_metadata?.turn_requeue_count).toBe(1);
    expect((await threadResponses()).filter((reply) => reply.action_input.error)).toEqual([]);

    // The next worker claims the same turn and answers it.
    const again = await (await pollFleet('fleet-after-deploy', { agent_turn: true })).json();
    expect(again.run_id).toBe(runId);
    const completed = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId, worker_id: 'fleet-after-deploy', turn_credential: again.credentials.accessToken,
      status: 'completed', session_jsonl: nativeSession(), text: 'the isolate answer',
    });
    expect(completed.status).toBe(200);
    expect((await threadResponses()).at(-1)?.action_input).toMatchObject({ finalText: 'the isolate answer' });
  });

  it('refuses a side-effecting call from an attempt the reaper already re-queued', async () => {
    const runId = await claimedTurnRun('fleet-zombie');
    const oldCredential = await credentialOf(runId);
    await loseHeartbeat(runId);
    expect(await sweepStaleAgentTurnRuns(STALE_THRESHOLD_SECONDS)).toEqual({ reaped: 0, delivered: 0, requeued: 1 });
    const { app, effects } = gatewayRoutes();
    // The "dead" worker was only stalled; it comes back and calls a tool while
    // the re-run is waiting for a worker. Acting now would duplicate it.
    const response = await call(app, 'POST', '/lobu/internal/effect', oldCredential);
    expect(response.status).toBe(409);
    expect(effects).not.toHaveBeenCalled();
    expect((await turnRow(runId)).run_metadata?.turn_tool_started).toBe(false);
  });

  it('fences the old credential after the retry is claimed, while letting the new attempt act', async () => {
    const runId = await claimedTurnRun('fleet-zombie-after-claim');
    const oldCredential = await credentialOf(runId);
    await loseHeartbeat(runId);
    expect(await sweepStaleAgentTurnRuns(STALE_THRESHOLD_SECONDS)).toEqual({ reaped: 0, delivered: 0, requeued: 1 });
    const retry = await (await pollFleet('fleet-retry-owner', { agent_turn: true })).json();
    expect(retry.run_id).toBe(runId);
    expect(retry.credentials.accessToken).not.toBe(oldCredential);
    const { app, effects } = gatewayRoutes();
    expect((await call(app, 'POST', '/lobu/internal/effect', oldCredential)).status).toBe(409);
    expect(effects).not.toHaveBeenCalled();
    expect((await turnRow(runId)).run_metadata?.turn_tool_started).toBe(false);
    expect((await call(app, 'POST', '/lobu/internal/effect', retry.credentials.accessToken)).status).toBe(200);
    expect(effects).toHaveBeenCalledTimes(1);
  });

  it('fences a stalled attempt\'s late heartbeat and completion after the same worker re-claims the re-run', async () => {
    const worker_id = 'fleet-same-worker';
    const runId = await claimedTurnRun(worker_id, 'slack');
    const oldCredential = await credentialOf(runId);
    await loseHeartbeat(runId);
    expect(await sweepStaleAgentTurnRuns(STALE_THRESHOLD_SECONDS)).toEqual({ reaped: 0, delivered: 0, requeued: 1 });
    // The SAME worker id claims the re-run, so `claimed_by` alone cannot tell
    // the stalled first attempt from the new one.
    const retry = await (await pollFleet(worker_id, { agent_turn: true })).json();
    expect(retry.run_id).toBe(runId);
    const newCredential = retry.credentials.accessToken as string;
    expect(newCredential).not.toBe(oldCredential);

    const lateBeat = await postAsFleet('/api/workers/heartbeat', {
      run_id: runId, worker_id, turn_credential: oldCredential, turn_delta: { text: 'stale span', sequence: 1 },
    });
    expect(lateBeat.status).toBe(409);
    const lateCompletion = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId, worker_id, turn_credential: oldCredential, status: 'failed', error: 'stale attempt failed',
    });
    expect(lateCompletion.status).toBe(409);
    expect((await turnRow(runId)).status).toBe('running');
    expect(await threadResponses()).toHaveLength(0);

    const beat = await postAsFleet('/api/workers/heartbeat', { run_id: runId, worker_id, turn_credential: newCredential });
    expect(await beat.json()).toMatchObject({ continue: true });
    const done = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId, worker_id, turn_credential: newCredential, status: 'completed', text: 'the isolate answer', session_jsonl: nativeSession(),
    });
    expect(await done.json()).toMatchObject({ ok: true, status: 'completed' });
    expect((await turnRow(runId)).status).toBe('completed');
  });

  /** Let the turn's liveness marker lapse, as the provider-failure clamp or an admission deadline would. */
  async function lapseMarker(extra: Record<string, unknown> = {}) {
    const sql = getTestDb();
    await sql`UPDATE runs SET run_at = now() - interval '1 second', action_input = action_input || ${sql.json(extra)}::jsonb
      WHERE queue_name = 'internal:turn_timeout' AND status = 'pending'`;
  }

  it('never re-runs a turn whose provider-failure error the marker already showed', async () => {
    const worker_id = 'fleet-provider-failed';
    const runId = await claimedTurnRun(worker_id);
    await armMarkerFor(runId);
    await lapseMarker({ providerFailed: true, providerFailedCode: AgentErrorCode.PROVIDER_QUOTA_EXHAUSTED });
    expect(await sweepExpiredTurns()).toBe(1);
    // The user has been shown the error, so the turn is over: the reaper finds
    // nothing to re-run even though no tool ran and the heartbeat is lost.
    expect((await turnRow(runId)).status).toBe('timeout');
    await loseHeartbeat(runId);
    expect(await sweepStaleAgentTurnRuns(STALE_THRESHOLD_SECONDS)).toEqual({ reaped: 0, delivered: 0, requeued: 0 });
    // A completion the worker sends afterwards is answered by the terminal
    // handling, and publishes no second reply.
    const late = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId, worker_id, status: 'completed', text: 'too late', session_jsonl: nativeSession(),
    });
    expect(await late.json()).toMatchObject({ status: 'failed', idempotent: true });
    const replies = await threadResponses();
    expect(replies).toHaveLength(1);
    expect(replies[0]!.action_input).toMatchObject({ errorCode: AgentErrorCode.PROVIDER_QUOTA_EXHAUSTED, turnRunId: runId });
  });

  it('closes a turn whose admission deadline fired and releases the follower queued behind it', async () => {
    const org = await createTestOrganization();
    const first = messageFor(org.id);
    const deps = { agentSettings: settingsStore, catalog: catalogFor(claudeModule()), gatewayUrl: GATEWAY_URL };
    await enqueueMessage(first, deps);
    const { run_id: ownerId } = await (await pollFleet('fleet-admission', { agent_turn: true })).json();
    await enqueueMessage({ ...first, messageId: 'queued-follower', messageText: 'next question' }, deps);
    const follower = (await agentTurnRuns())[1]!;
    expect((await (await pollFleet('fleet-other', { agent_turn: true })).json()).run_id).toBeUndefined();
    await armMarkerFor(ownerId);
    await lapseMarker();
    expect(await sweepExpiredTurns()).toBe(1);
    expect((await turnRow(ownerId)).status).toBe('timeout');
    const replies = await threadResponses();
    expect(replies).toHaveLength(1);
    expect(replies[0]!.action_input).toMatchObject({ messageId: first.messageId, errorCode: AgentErrorCode.WORKER_UNRESPONSIVE, turnRunId: ownerId });
    // The follower is claimable now, not stuck behind a turn nobody runs.
    expect((await (await pollFleet('fleet-other', { agent_turn: true })).json()).run_id).toBe(follower.id);
  });

  it('never re-runs a turn whose worker never sent its attempt credential (an older worker binary)', async () => {
    const runId = await claimedTurnRun('fleet-legacy', 'api', { legacy: true });
    const beat = await postAsFleet('/api/workers/heartbeat', { run_id: runId, worker_id: 'fleet-legacy', turn_tool_events: [] });
    expect(await beat.json()).toMatchObject({ continue: true });
    await loseHeartbeat(runId);
    expect(await sweepStaleAgentTurnRuns(STALE_THRESHOLD_SECONDS)).toEqual({ reaped: 1, delivered: 1, requeued: 0 });
    expect((await turnRow(runId)).status).toBe('timeout');
    const [reply] = await threadResponses();
    expect(reply!.action_input).toMatchObject({ errorCode: AgentErrorCode.WORKER_DIED });
  });

  it('refuses a credential-less heartbeat and completion for a re-run turn, even from the same worker id', async () => {
    const worker_id = 'fleet-mixed-version';
    const runId = await claimedTurnRun(worker_id, 'slack');
    await loseHeartbeat(runId);
    expect(await sweepStaleAgentTurnRuns(STALE_THRESHOLD_SECONDS)).toEqual({ reaped: 0, delivered: 0, requeued: 1 });
    const retry = await (await pollFleet(worker_id, { agent_turn: true })).json();
    expect(retry.run_id).toBe(runId);
    // An older binary sharing the worker id cannot say which attempt it is.
    const lateBeat = await postAsFleet('/api/workers/heartbeat', {
      run_id: runId, worker_id, turn_delta: { text: 'stale span', sequence: 1 },
    });
    expect(lateBeat.status).toBe(409);
    const lateCompletion = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId, worker_id, status: 'failed', error: 'stale attempt failed',
    });
    expect(lateCompletion.status).toBe(409);
    expect((await turnRow(runId)).status).toBe('running');
    expect(await threadResponses()).toHaveLength(0);
    const done = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId, worker_id, turn_credential: retry.credentials.accessToken, status: 'completed', text: 'the isolate answer', session_jsonl: nativeSession(),
    });
    expect(await done.json()).toMatchObject({ ok: true, status: 'completed' });
  });

  it('never re-runs a cancelled turn', async () => {
    const runId = await claimedTurnRun('fleet-cancelled');
    await loseHeartbeat(runId);
    const sql = getTestDb();
    await sql`UPDATE runs SET run_metadata = jsonb_set(run_metadata, '{cancel_requested_at}', to_jsonb(now() - interval '1 hour')) WHERE id = ${runId}`;

    expect(await sweepStaleAgentTurnRuns(STALE_THRESHOLD_SECONDS)).toEqual({ reaped: 1, delivered: 1, requeued: 0 });
    expect((await turnRow(runId)).status).toBe('cancelled');
    const [reply] = await threadResponses();
    expect(reply!.action_input).toMatchObject({ error: 'agent turn cancelled' });
  });

  it('a worker that completes between the candidate read and the timeout wins', async () => {
    // The fenced UPDATE re-asserts the staleness predicate, so a heartbeat or
    // completion that lands after the candidate read makes the reap a no-op
    // rather than an overwrite of a live answer.
    const workerId = 'fleet-late';
    const runId = await claimedTurnRun(workerId);
    await loseHeartbeat(runId);
    const completion = await postAsFleet('/api/workers/complete-agent-turn', {
      run_id: runId,
      worker_id: workerId,
      status: 'completed',
      session_jsonl: nativeSession(),
      text: 'made it just in time',
    });
    expect(completion.status).toBe(200);

    expect(await sweepStaleAgentTurnRuns(STALE_THRESHOLD_SECONDS)).toEqual({
      reaped: 0,
      delivered: 0, requeued: 0,
    });
    expect((await runRow(runId)).status).toBe('completed');
    // Exactly the reply the worker delivered, no timeout error beside it.
    const replies = await threadResponses();
    expect(replies).toHaveLength(1);
    expect(replies[0].action_input).toMatchObject({ finalText: 'made it just in time' });
  });
});

/**
 * The existing team bot, replayed with synthetic ids: a single-workspace Slack
 * install whose channel members talk to the agent without ever linking a Lobu
 * account. The real Chat SDK bridge ingests the event, the real producer mints
 * the turn, and the minted credential calls Lobu's own MCP. Nothing about the
 * bot's conduct should change for a same-team sender: a turn, no extra
 * Slack post, no reply-only prompt, org-shared connections, and never the
 * owner's private ones.
 */
describe('existing team bot replay (single-workspace Slack, unlinked channel sender)', () => {
  const SIGNING_SECRET = 'team-bot-replay-signing-secret';
  const TEAM = 'T0SYNTHTEAM';
  const BOT_USER = 'U0SYNTHBOT';
  const CHANNEL = 'C0SYNTHCHAN';
  const CONNECTION_ID = 'slackinst-team-bot-replay';
  let bridge: AssembledChatBridge | undefined;

  beforeEach(async () => {
    await cleanupTestDatabase();
    resetRateLimiterForTests();
  });

  afterEach(async () => {
    await bridge?.stop();
    bridge = undefined;
  });

  function signed(payload: Record<string, unknown>): Request {
    const body = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = `v0=${createHmac('sha256', SIGNING_SECRET).update(`v0:${timestamp}:${body}`).digest('hex')}`;
    return new Request('https://gateway.example.test/slack/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature },
      body,
    });
  }

  function channelMessage(eventId: string, ts: string, user: string, extra: Record<string, unknown> = {}) {
    return {
      token: 'legacy-verification-token',
      type: 'event_callback',
      api_app_id: 'A0SYNTH',
      event_id: eventId,
      event_time: Math.floor(Number(ts)),
      team_id: TEAM,
      event: {
        type: 'app_mention',
        team: TEAM,
        channel: CHANNEL,
        channel_type: 'channel',
        ts,
        text: `<@${BOT_USER}> what is on the roadmap?`,
        user,
        ...extra,
      },
    };
  }

  async function startTeamBot(model?: string) {
    const org = await createTestOrganization();
    const owner = await createTestUser({ email: 'team-bot-owner@example.test' });
    await addUserToOrganization(owner.id, org.id, 'owner');
    await createTestAgent({ organizationId: org.id, agentId: AGENT_ID, ownerUserId: owner.id });
    const metadata = { teamId: TEAM, botUserId: BOT_USER };
    await insertChatConnectionRow({ id: CONNECTION_ID, organizationId: org.id, platform: 'slack', settings: { allowGroups: true }, metadata });
    const [row] = await getTestDb()<{ id: number }>`
      SELECT id FROM connections WHERE organization_id = ${org.id} AND connector_key = 'slack'
    `;
    await createTestAutomationSubscription({
      organizationId: org.id, agentId: AGENT_ID, connectionId: Number(row.id), platform: 'slack', channelId: CHANNEL, teamId: TEAM, model,
    });
    await createTestConnection({
      organization_id: org.id, connector_key: 'github', display_name: 'Team shared conn', visibility: 'org', created_by: owner.id,
    });
    await createTestConnection({
      organization_id: org.id, connector_key: 'github', display_name: 'Owner private conn', visibility: 'private', created_by: owner.id,
    });

    const adapter = createSlackAdapter({ signingSecret: SIGNING_SECRET, botToken: 'xoxb-synthetic', botUserId: BOT_USER, userName: 'lobu' });
    const posts = vi.fn(async () => ({ ts: '1787292000.999999' }));
    (adapter as any).fetchMessages = async () => ({ messages: [] });
    (adapter as any).lookupUser = async (userId: string) => ({ userId, userName: 'synthetic-user', fullName: 'Synthetic User', isBot: false, isMe: false });
    (adapter as any).startTyping = async () => undefined;
    (adapter as any).postMessage = posts;
    (adapter as any).client.chat.postMessage = posts;
    (adapter as any).client.apiCall = async () => { throw new Error('Unexpected external Slack API in test'); };
    const state = await createConnectedGatewayStateAdapter();
    const chat = new Chat({ userName: 'lobu', adapters: { slack: adapter }, state, logger: 'silent' });
    const connection: PlatformConnection = {
      id: CONNECTION_ID,
      platform: 'slack',
      organizationId: org.id,
      config: { platform: 'slack', signingSecret: SIGNING_SECRET, botToken: 'xoxb-synthetic', botUserId: BOT_USER },
      settings: { allowGroups: true },
      metadata,
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
    } as PlatformConnection;
    bridge = await startAssembledChatBridge(chat, state, connection);
    const deliver = async (payload: Record<string, unknown>) => {
      const tasks: Promise<unknown>[] = [];
      const response = await chat.webhooks.slack(signed(payload), { waitUntil: (task) => tasks.push(task) });
      await Promise.all(tasks);
      return response.status;
    };
    return { org, deliver, posts };
  }

  async function queuedChatMessages(): Promise<MessagePayload[]> {
    const rows = await getTestDb()<{ action_input: MessagePayload }>`
      SELECT action_input FROM runs WHERE run_type = 'chat_message' ORDER BY id
    `;
    return rows.map((r) => r.action_input);
  }

  type TraceTransportMode = 'memory' | 'collector' | 'disabled' | 'unavailable';

  async function runTracedChatTurn(mode: TraceTransportMode, providerFails: boolean) {
    const collectorBinary = process.env.LOBU_OTEL_COLLECTOR_BINARY;
    const collector = mode === 'collector' ? await startTestCollector(collectorBinary!) : undefined;
    const endpoint = collector?.endpoint ?? (mode === 'unavailable'
      ? `http://127.0.0.1:${await unusedLoopbackPort()}` : undefined);
    const previousEnv = {
      endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
      gateway: process.env.PUBLIC_GATEWAY_URL,
    };
    const exporter = new InMemorySpanExporter();
    const serverErrors: string[] = [];
    let pollBody: unknown;
    let pollTraceparent: string | null = null;
    let worker: ReturnType<typeof startOtelWorker> | undefined;
    let consumer: MessageConsumer | undefined;
    let responses: UnifiedThreadResponseConsumer | undefined;
    const server = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const path = new URL(req.url!, 'http://localhost').pathname;
        if (path.startsWith('/lobu/api/proxy/compatible/')) {
          if (providerFails) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'synthetic provider failure' } }));
            return;
          }
          const text = isFollowUpChipsRequest(body) ? '[]' : 'OTLP pipeline verified.';
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`data: ${JSON.stringify({ id: 'synthetic-otel-completion', object: 'chat.completion.chunk', created: 1,
            model: 'compatible-model', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`);
          return;
        }
        const response = await post(path, { body, headers: { authorization: req.headers.authorization ?? '' },
          env: { WORKER_API_TOKEN: 'synthetic-otel-fleet' } });
        const responseText = await response.text();
        if (path.endsWith('/poll')) {
          pollBody = JSON.parse(responseText);
          pollTraceparent = response.headers.get('traceparent');
        }
        // The actual poll header crosses HTTP. Reconstructing it from the job
        // would mask a broken header/body boundary.
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(responseText);
      } catch (error) {
        serverErrors.push(String(error));
        res.writeHead(500).end();
      }
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      process.env.PUBLIC_GATEWAY_URL = `${origin}/lobu`;
      __resetPublicOriginCachesForTests();
      if (endpoint) process.env.OTEL_EXPORTER_OTLP_ENDPOINT = endpoint;
      else delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      await shutdownTracing();
      initTracing({
        serviceName: 'lobu-server', otlpEndpoint: endpoint,
        ...(mode === 'memory' ? { spanProcessors: [new SimpleSpanProcessor(exporter)] } : {}),
      });
      const provider = new ApiKeyProviderModule({
        providerId: 'compatible', providerDisplayName: 'Synthetic OTLP provider', providerIconUrl: '',
        envVarName: 'SYNTHETIC_PROVIDER_API_KEY', sdkCompat: 'openai',
        upstreamBaseUrl: 'https://provider.example.test/v1',
      });
      const catalog = { ...catalogFor(provider), resolveDispatchModel: async () => ({ replaced: false }) };
      consumer = new MessageConsumer({
        getProviderCatalogService: () => catalog,
        syncNetworkConfigGrants: async () => {},
      } as never);
      consumer.setAgentSettingsStore(settingsStore);
      await consumer.start();
      const { org, deliver, posts } = await startTeamBot('compatible/compatible-model');
      responses = new UnifiedThreadResponseConsumer(new RunsQueue(), {} as never, {} as never);
      responses.setChatResponseBridge(new ChatResponseBridge(bridge!.manager as never));
      await responses.start();

      const started = Date.now();
      expect(await deliver(channelMessage('Ev0OTELSMOKE', '1787292000.000701', 'U0TEAMMATE'))).toBe(200);
      let run: Awaited<ReturnType<typeof agentTurnRuns>>[number] | undefined;
      await waitFor(async () => {
        [run] = await agentTurnRuns();
        expect(run?.status).toBe('pending');
      });
      worker = startOtelWorker({ apiUrl: origin, authToken: 'synthetic-otel-fleet', runId: Number(run!.id), mode, endpoint });
      const completed = await worker.completed.catch(error => {
        throw new Error(`${String(error)}; gateway fixture errors: ${serverErrors.join('; ')}`);
      });
      const expectedText = providerFails ? 'synthetic provider failure' : 'OTLP pipeline verified.';
      expect(completed.runId).toBe(Number(run!.id));
      expect(completed.tracingEnabled).toBe(mode !== 'disabled');
      if (providerFails) expect(completed.error).toContain(expectedText);
      else expect(completed.error).toBeUndefined();
      expect((await runRow(Number(run!.id))).status).toBe(providerFails ? 'failed' : 'completed');
      await waitFor(async () => {
        const terminal = await getTestDb()`
          SELECT status, action_input FROM runs WHERE queue_name = 'thread_response'
            AND action_input->>'turnRunId' = ${String(run!.id)}
            AND (action_input ? 'finalText' OR action_input ? 'error') ORDER BY id DESC LIMIT 1
        `;
        expect(terminal[0]?.status).toBe('completed');
        expect(JSON.stringify(posts.mock.calls)).toContain(expectedText);
      }, 10_000);
      // A failed exporter must never make the user wait its 30s RPC timeout.
      if (mode === 'unavailable') {
        expect(completed.elapsedMs).toBeLessThan(20_000);
        expect(Date.now() - started).toBeLessThan(20_000);
      }
      expect(serverErrors).toEqual([]);
      expect(Value.Check(PollResponseSchema, pollBody)).toBe(true);
      expect(pollBody).not.toHaveProperty('traceparent');
      expect(pollBody).not.toHaveProperty('payload.traceparent');
      expect(pollBody).not.toHaveProperty('payload.turn.traceparent');

      if (mode === 'disabled') {
        expect(pollTraceparent).toBeNull();
        expect(completed.spans).toEqual([]);
        expect(exporter.getFinishedSpans()).toEqual([]);
        return;
      }
      expect(pollTraceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
      if (mode === 'unavailable') return;
      await flushTracing();
      const memorySpans = (): TransportSpan[] => exporter.getFinishedSpans().map(span => ({
        name: span.name, traceId: span.spanContext().traceId, spanId: span.spanContext().spanId,
        parentSpanId: span.parentSpanContext?.spanId,
        serviceName: String(span.resource.attributes['service.name']), status: span.status.code,
        orgId: span.attributes['lobu.org_id'] as string | undefined,
      }));
      await waitFor(async () => {
        const spans = collector ? await collector.spans() : [...memorySpans(), ...completed.spans];
        const roots = spans.filter(span => span.name === 'message_received');
        const queues = spans.filter(span => span.name === 'queue_processing');
        const turns = spans.filter(span => span.name === 'agent_turn');
        const deliveries = spans.filter(span => span.name === 'response_delivery');
        expect(roots).toHaveLength(1);
        expect(queues).toHaveLength(1);
        expect(turns).toHaveLength(1);
        expect(deliveries.length).toBeGreaterThanOrEqual(1);
        const [root] = roots;
        const [queue] = queues;
        const [turn] = turns;
        expect(new Set(spans.map(span => span.traceId))).toEqual(new Set([root.traceId]));
        expect(queue.parentSpanId).toBe(root.spanId);
        expect(turn.parentSpanId).toBe(queue.spanId);
        expect(deliveries.every(span => span.parentSpanId === queue.spanId)).toBe(true);
        expect(pollTraceparent).toBe(`00-${queue.traceId}-${queue.spanId}-01`);
        expect(root.serviceName).toBe('lobu-server');
        expect(queue.serviceName).toBe('lobu-server');
        expect(turn.serviceName).toBe('lobu-worker');
        expect(deliveries.every(span => span.serviceName === 'lobu-server')).toBe(true);
        expect(turn.status).toBe(providerFails ? 2 : 1);
        // The background job and the worker's turn carry the run's org, so a
        // failure in either counts toward the issue's affected orgs.
        const jobRuns = spans.filter(span => span.name === 'run messages');
        expect(jobRuns.length).toBeGreaterThanOrEqual(1);
        expect(jobRuns.map(span => span.orgId)).toEqual(jobRuns.map(() => org.id));
        expect(queue.orgId).toBe(org.id);
        expect(turn.orgId).toBe(org.id);
      }, 10_000);
    } finally {
      const cleanupErrors: unknown[] = [];
      for (const dispose of [
        () => consumer?.stop(), () => responses?.stop(), () => worker?.stop(),
        // The final batch cannot reach an unavailable collector; production
        // callers log that rejection, and so does nothing here.
        () => mode === 'unavailable' ? shutdownTracing().catch(() => undefined) : shutdownTracing(),
        () => collector?.stop(),
        async () => {
          server.closeAllConnections();
          await new Promise<void>(resolve => server.close(() => resolve()));
        },
      ]) {
        try { await dispose(); } catch (error) { cleanupErrors.push(error); }
      }
      for (const [name, value] of [
        ['OTEL_EXPORTER_OTLP_ENDPOINT', previousEnv.endpoint],
        ['PUBLIC_GATEWAY_URL', previousEnv.gateway],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      __resetPublicOriginCachesForTests();
      if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'Tracing smoke cleanup failed');
    }
  }

  const traceTransportCases: Array<[TraceTransportMode, boolean]> = [
    ['memory', false], ['memory', true], ['disabled', false], ['unavailable', false],
    ...(process.env.LOBU_OTEL_COLLECTOR_BINARY
      ? [['collector', false], ['collector', true]] as Array<[TraceTransportMode, boolean]> : []),
  ];
  it.each(traceTransportCases)('tracing pipeline via %s (provider failure: %s)', async (mode, providerFails) => {
    await runTracedChatTurn(mode, providerFails);
  }, 65_000);

  it('a same-team unlinked sender gets a turn with org-shared tools, no extra post, no reply-only prompt', async () => {
    const { org, deliver, posts } = await startTeamBot();
    expect(await deliver(channelMessage('Ev0REPLAY1', '1787292000.000101', 'U0TEAMMATE'))).toBe(200);
    let message: MessagePayload | undefined;
    await waitFor(async () => {
      [message] = await queuedChatMessages();
      expect(message).toBeDefined();
    });
    expect(message?.platformMetadata).toMatchObject({ senderVouched: true });
    expect(message?.platformMetadata?.isDirect).not.toBe(true);
    expect(posts).not.toHaveBeenCalled();

    // The real producer, fed exactly what the bridge queued.
    await getTestDb()`DELETE FROM runs WHERE run_type = 'chat_message'`;
    const fixture = mcpFixture();
    await enqueueMessage(
      { ...(message as MessagePayload), agentOptions: { model: 'claude/claude-opus-4-8' } },
      { agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), mcp: fixture.mcp, gatewayUrl: GATEWAY_URL },
    );
    const [run] = await agentTurnRuns();
    const envelope = run.action_input as { turn: { system_prompt: string; tools?: { gateway?: string[] } }; credential: string };
    const claims = verifyWorkerToken(envelope.credential);
    expect(claims).toMatchObject({ userId: 'U0TEAMMATE', chatAccess: 'org_shared' });
    expect(claims?.actorUserId).toBeUndefined();
    expect(envelope.turn.system_prompt).toContain(chatTurnAccessInstructions('org_shared'));
    expect(envelope.turn.tools?.gateway).toEqual(expect.arrayContaining(['list_conversations', 'read_conversation', 'send_message']));

    // The minted credential on Lobu's own MCP: org-shared visible, owner-private not.
    const gatewayToken = mintGatewayMcpToken(envelope.credential);
    if (!gatewayToken) throw new Error('turn credential did not narrow');
    const headers = { 'X-Lobu-Memory-Direct-Auth': '1' };
    const init = await post(`/mcp/${org.slug}`, {
      body: { jsonrpc: '2.0', method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'replay', version: '1' } }, id: 0 },
      token: gatewayToken,
      headers,
    });
    expect(init.status).toBe(200);
    const sessionId = init.headers.get('mcp-session-id') as string;
    await post(`/mcp/${org.slug}`, { body: { jsonrpc: '2.0', method: 'notifications/initialized' }, token: gatewayToken, headers: { ...headers, 'mcp-session-id': sessionId } });
    const listed = await post(`/mcp/${org.slug}`, {
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'manage_connections', arguments: { action: 'list' } } },
      token: gatewayToken,
      headers: { ...headers, 'mcp-session-id': sessionId },
    });
    expect(listed.status).toBe(200);
    const text = JSON.stringify(await listed.json());
    expect(text).toContain('Team shared conn');
    expect(text).not.toContain('Owner private conn');
    expect(posts).not.toHaveBeenCalled();
  });

  /** Mint the queued chat message through the real producer and list its MCP connections. */
  async function mintAndListConnections(orgSlug: string, message: MessagePayload) {
    await getTestDb()`DELETE FROM runs`;
    await enqueueMessage(
      { ...message, agentOptions: { model: 'claude/claude-opus-4-8' } },
      { agentSettings: settingsStore, catalog: catalogFor(tokenEchoingModule()), mcp: mcpFixture().mcp, gatewayUrl: GATEWAY_URL },
    );
    const [run] = await agentTurnRuns();
    const credential = (run.action_input as { credential: string }).credential;
    const gatewayToken = mintGatewayMcpToken(credential);
    if (!gatewayToken) throw new Error('turn credential did not narrow');
    const headers = { 'X-Lobu-Memory-Direct-Auth': '1' };
    const init = await post(`/mcp/${orgSlug}`, {
      body: { jsonrpc: '2.0', method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'replay', version: '1' } }, id: 0 },
      token: gatewayToken,
      headers,
    });
    expect(init.status).toBe(200);
    const sessionId = init.headers.get('mcp-session-id') as string;
    await post(`/mcp/${orgSlug}`, { body: { jsonrpc: '2.0', method: 'notifications/initialized' }, token: gatewayToken, headers: { ...headers, 'mcp-session-id': sessionId } });
    const listed = await post(`/mcp/${orgSlug}`, {
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'manage_connections', arguments: { action: 'list' } } },
      token: gatewayToken,
      headers: { ...headers, 'mcp-session-id': sessionId },
    });
    expect(listed.status).toBe(200);
    return { claims: verifyWorkerToken(credential), listed: JSON.stringify(await listed.json()) };
  }

  it("a linked member's click keeps the DM evidence of the thread it was clicked in", async () => {
    const { org } = await startTeamBot();
    await seedSystemEntityTypes();
    const member = await createTestUser({ email: 'team-bot-member@example.test' });
    await addUserToOrganization(member.id, org.id, 'member');
    await linkChatIdentityInGraph({ organizationId: org.id, userId: member.id, platform: 'slack', teamId: TEAM, platformUserId: 'U0LINKEDMEMBER' });
    await createTestConnection({
      organization_id: org.id, connector_key: 'github', display_name: 'Member private conn', visibility: 'private', created_by: member.id,
    });
    const DM = 'D0SYNTHDM';
    const [row] = await getTestDb()<{ id: number }>`
      SELECT id FROM connections WHERE organization_id = ${org.id} AND connector_key = 'slack'
    `;
    await createTestAutomationSubscription({
      organizationId: org.id, agentId: AGENT_ID, connectionId: Number(row.id), platform: 'slack', channelId: DM, teamId: TEAM,
    });
    const messageBridge = bridge?.manager.getInstance(CONNECTION_ID)?.messageBridge;
    if (!messageBridge) throw new Error('bridge not registered');

    // The click carries the SDK thread it happened in; its `isDM` is the
    // adapter's structured verdict, the same one a typed message gets.
    const click = async (channel: string, isDM: boolean) => {
      await getTestDb()`DELETE FROM runs`;
      await messageBridge.ingestClick({
        userId: 'U0LINKEDMEMBER',
        channelId: `slack:${channel}`,
        conversationId: `slack:${channel}:1787292000.000500`,
        teamId: TEAM,
        value: 'Continue',
        thread: { id: `slack:${channel}:1787292000.000500`, channelId: `slack:${channel}`, isDM, post: async () => ({}), startTyping: async () => undefined },
      });
      let message: MessagePayload | undefined;
      await waitFor(async () => {
        [message] = await queuedChatMessages();
        expect(message).toBeDefined();
      });
      return message as MessagePayload;
    };

    const dm = await mintAndListConnections(org.slug, await click(DM, true));
    expect(dm.claims).toMatchObject({ actorUserId: member.id, chatAccess: 'member' });
    expect(dm.listed).toContain('Member private conn');

    const channel = await mintAndListConnections(org.slug, await click(CHANNEL, false));
    expect(channel.claims).toMatchObject({ actorUserId: member.id, chatAccess: 'org_shared' });
    expect(channel.listed).toContain('Team shared conn');
    expect(channel.listed).not.toContain('Member private conn');
  });

  it('a Slack Connect sender from another team is not vouched: reply-only and one notice', async () => {
    const { deliver, posts } = await startTeamBot();
    expect(await deliver(channelMessage('Ev0REPLAY2', '1787292000.000202', 'U0EXTERNAL', { user_team: 'T0OTHERTEAM', source_team: 'T0OTHERTEAM' }))).toBe(200);
    let message: MessagePayload | undefined;
    await waitFor(async () => {
      [message] = await queuedChatMessages();
      expect(message).toBeDefined();
    });
    expect(message?.platformMetadata?.senderVouched).toBeUndefined();
    await waitFor(() => expect(posts).toHaveBeenCalledTimes(1));
    expect(String(posts.mock.calls[0]?.[1])).toMatch(/direct/i);
  });
});

describe('chat follow-up turns run as the sender who asked', () => {
  const CONNECTION = 'conn-followup';
  const CHANNEL = 'C0FOLLOW';
  const CONVERSATION = 'slack:C0FOLLOW:1700000000.000100';

  beforeEach(async () => {
    await cleanupTestDatabase();
    delete process.env.WORKER_API_TOKEN;
  });

  const deps = () => ({
    agentSettings: settingsStore,
    catalog: catalogFor(tokenEchoingModule()),
    mcp: mcpFixture().mcp,
    gatewayUrl: GATEWAY_URL,
  });

  /**
   * Drive the real chain: a human chat message produces a turn; that turn
   * schedules a follow-up through the same `manage_schedules` call the
   * `schedule_followup` route makes; the wake fires through `runWakeAgentTask`;
   * its message produces the follow-up turn. Returns both turns' claims.
   */
  async function followupClaims(params: {
    role: 'member' | 'owner';
    teamId: string;
    senderId: string;
    isDirect: boolean;
    /** A platform-CLI turn speaks for a Lobu user, not a chat sender. */
    cli?: boolean;
  }) {
    const org = await createTestOrganization();
    const member = await createTestUser({ email: `${params.senderId.toLowerCase()}@example.test` });
    await addUserToOrganization(member.id, org.id, params.role);
    await linkChatIdentityInGraph({
      organizationId: org.id, userId: member.id, platform: 'slack', teamId: params.teamId, platformUserId: params.senderId,
    });
    await createTestAgent({ organizationId: org.id, agentId: AGENT_ID, ownerUserId: member.id });
    await setAgentDefaultModel(org.id, AGENT_DEFAULT_MODEL);
    await insertChatConnectionRow({ id: CONNECTION, organizationId: org.id, agentId: AGENT_ID, platform: 'slack' });

    // The CLI routes a message as the Lobu user (`routePlatformMessage`); a
    // chat bridge routes it as the platform sender.
    const originUserId = params.cli ? member.id : params.senderId;
    const originSource = params.cli ? 'platform-cli' : undefined;
    await enqueueMessage({
      ...messageFor(org.id),
      userId: originUserId,
      platform: 'slack',
      channelId: CHANNEL,
      conversationId: CONVERSATION,
      teamId: `slack:${params.teamId}`,
      platformMetadata: {
        connectionId: CONNECTION, teamId: params.teamId, isDirect: params.isDirect,
        ...(originSource ? { source: originSource } : {}),
      },
    }, deps());
    const [origin] = await agentTurnRuns();

    const scheduled = await manageSchedules(
      {
        action: 'create',
        description: 'Follow up in slack conversation',
        run_at: new Date(Date.now() + 60_000).toISOString(),
        idempotency_key: `followup-${params.senderId}`,
        source_thread_id: CONVERSATION,
        payload: { type: 'wake_agent', agent_id: AGENT_ID, prompt: 'check back in' },
      } as never,
      {} as never,
      {
        organizationId: org.id,
        userId: null,
        memberRole: null,
        agentId: AGENT_ID,
        sourceContext: {
          platform: 'slack',
          connectionId: CONNECTION,
          channelId: CHANNEL,
          conversationId: CONVERSATION,
          teamId: params.teamId,
          userId: originUserId,
          ...(originSource ? { source: originSource } : {}),
          turnRunId: Number(origin.id),
        },
        isAuthenticated: true,
        clientId: 'lobu-worker',
        scopes: null,
        tokenType: 'session',
        scopedToOrg: true,
        allowCrossOrg: false,
        grantedOrganizationIds: null,
        directSearchFederation: false,
      } as never,
    ) as { error?: string };
    expect(scheduled.error).toBeUndefined();
    const [job] = await getTestDb()`
      SELECT id, delivery_context, created_by_agent FROM scheduled_jobs WHERE organization_id = ${org.id}
    `;

    const enqueued: MessagePayload[] = [];
    await runWakeAgentTask({
      getQueueProducer: () => ({ enqueueMessage: async (payload: MessagePayload) => { enqueued.push(payload); return 'queued'; } }),
      // Any touch of the API-thread path is a failure: a follow-up must reply in its chat.
      getSessionManager: () => new Proxy({}, { get() { throw new Error('API_PATH_REACHED'); } }),
      getAgentSettingsStore: () => storedAgentSettings(),
    } as never, {
      __organization_id: org.id,
      __created_by_agent: job.created_by_agent,
      __created_by_user: null,
      __scheduled_job_id: job.id,
      __delivery_context: job.delivery_context,
      agent_id: AGENT_ID,
      prompt: 'check back in',
    });
    expect(enqueued).toHaveLength(1);

    // The originating turn has answered by the time its follow-up fires.
    await getTestDb()`UPDATE runs SET status = 'completed', completed_at = now() WHERE id = ${origin.id}`;
    // The follow-up names no model of its own: it runs on the agent's default.
    const produced = await enqueueMessage(enqueued[0], deps());
    expect(produced).toBeUndefined();
    const turns = await agentTurnRuns();
    expect(turns).toHaveLength(2);
    expect(turnModelOf(turns[1])).toBe(modelIdOf(AGENT_DEFAULT_MODEL));
    const claimsOf = (run: (typeof turns)[number]) =>
      verifyWorkerToken((run.action_input as { credential: string }).credential)!;
    return { member, original: claimsOf(turns[0]), followup: claimsOf(turns[1]), wake: enqueued[0] };
  }

  it("runs a group member's follow-up with that member's org-shared access, so a device asks its owner", async () => {
    const { member, original, followup, wake } = await followupClaims({
      role: 'member', teamId: 'T0FOLLOWGROUP', senderId: 'U0FOLLOWGROUP', isDirect: false,
    });
    expect(original).toMatchObject({ chatAccess: 'org_shared', actorUserId: member.id });
    expect(wake.platformMetadata).toMatchObject({ source: 'followup', isDirect: false, senderVouched: false });
    expect(followup).toMatchObject({
      userId: 'U0FOLLOWGROUP', chatAccess: 'org_shared', actorUserId: member.id, source: 'followup',
    });
    expect(decideDeviceAccess(chatTurnAccessOf(followup))).toBe('ask_owner');
  });

  it("keeps an owner's direct-message follow-up acting as that owner", async () => {
    const { member, followup } = await followupClaims({
      role: 'owner', teamId: 'T0FOLLOWOWNER', senderId: 'U0FOLLOWOWNER', isDirect: true,
    });
    expect(followup).toMatchObject({ chatAccess: 'member', actorUserId: member.id });
    expect(decideDeviceAccess(chatTurnAccessOf(followup))).toBe('run');
  });

  it("keeps a platform-CLI turn's follow-up headless with its workspace tools", async () => {
    const { member, original, followup, wake } = await followupClaims({
      role: 'owner', teamId: 'T0FOLLOWCLI', senderId: 'U0FOLLOWCLI', isDirect: true, cli: true,
    });
    expect(original).toMatchObject({ userId: member.id, source: 'platform-cli' });
    expect(chatTurnAccessOf(original)).toBeNull();
    expect(wake.platformMetadata).toMatchObject({ source: 'scheduled-job' });
    expect(followup).toMatchObject({ userId: member.id, source: 'scheduled-job' });
    expect(followup.chatAccess).toBeUndefined();
    expect(chatTurnAccessOf(followup)).toBeNull();
  });

  it('keeps a scheduled job with no chat sender headless', async () => {
    const org = await createTestOrganization();
    await enqueueMessage({
      ...messageFor(org.id),
      userId: 'scheduled',
      platform: 'slack',
      channelId: CHANNEL,
      conversationId: CONVERSATION,
      platformMetadata: { connectionId: CONNECTION, source: 'scheduled-job' },
    }, deps());
    const [run] = await agentTurnRuns();
    const claims = verifyWorkerToken((run.action_input as { credential: string }).credential)!;
    expect(claims.source).toBe('scheduled-job');
    expect(claims.chatAccess).toBeUndefined();
    expect(chatTurnAccessOf(claims)).toBeNull();
  });
});

describe('an entry point that names no model of its own', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
    delete process.env.WORKER_API_TOKEN;
  });

  const realSessions = async () =>
    new SessionManager(
      new StateAdapterSessionStore(new ConversationStateStore(await createConnectedGatewayStateAdapter())),
    );
  const producerDeps = () => ({
    agentSettings: settingsStore,
    catalog: catalogFor(tokenEchoingModule()),
    gatewayUrl: GATEWAY_URL,
  });

  /**
   * An admin (or the agent itself, from a turn outside any chat) schedules a
   * wake for the agent, due now, naming no model. Then fire it the way
   * production does: the real ticker claims the row and spawns its task run,
   * and the real scheduler runs the `wake_agent` handler off the runs queue
   * with a real session store and message queue.
   */
  async function fireScheduledWake(
    agentDefaultModel: string | null,
    options: { cron?: string; agentDeletedBeforeFiring?: boolean; scheduledByAgent?: boolean } = {},
  ) {
    const sql = getTestDb();
    const org = await createTestOrganization();
    const creator = await createTestUser();
    await addUserToOrganization(creator.id, org.id, 'admin');
    // Another admin who did not create the schedule.
    const otherAdmin = await createTestUser();
    await addUserToOrganization(otherAdmin.id, org.id, 'owner');
    await createTestAgent({ organizationId: org.id, agentId: AGENT_ID, ownerUserId: creator.id });
    if (agentDefaultModel) await setAgentDefaultModel(org.id, agentDefaultModel);

    const scheduled = await manageSchedules(
      {
        action: 'create',
        description: 'Check the inbox',
        run_at: new Date(Date.now() - 60_000).toISOString(),
        ...(options.cron ? { cron: options.cron } : {}),
        payload: { type: 'wake_agent', agent_id: AGENT_ID, prompt: 'check the inbox' },
      } as never,
      {} as never,
      {
        organizationId: org.id,
        ...(options.scheduledByAgent
          ? { userId: null, memberRole: null, agentId: AGENT_ID, clientId: 'lobu-worker', scopes: null, tokenType: 'session' }
          : {
              userId: creator.id, memberRole: 'admin', agentId: null, clientId: 'synthetic-client',
              scopes: ['mcp:read', 'mcp:write', 'mcp:admin'], tokenType: 'pat',
            }),
        sourceContext: null,
        isAuthenticated: true,
        scopedToOrg: true,
        allowCrossOrg: false,
      } as never,
    ) as { error?: string };
    expect(scheduled.error).toBeUndefined();
    if (options.agentDeletedBeforeFiring) {
      await sql`DELETE FROM agents WHERE organization_id = ${org.id} AND id = ${AGENT_ID}`;
    }

    const queue = new RunsQueue();
    const scheduler = new TaskScheduler(queue);
    const producer = new QueueProducer(queue);
    const sessions = await realSessions();
    const services = {
      getQueueProducer: () => producer,
      getSessionManager: () => sessions,
      getAgentSettingsStore: () => storedAgentSettings(),
      getPublicGatewayUrl: () => GATEWAY_URL,
    };
    scheduler.register(WAKE_AGENT_TASK, (ctx) =>
      runWakeAgentTask(services as never, ctx.payload as WakeAgentTaskPayload));
    // The ticker registers one handler and spawns through the real scheduler.
    const ticks = new Map<string, (ctx: { payload: unknown; taskRunId: number }) => Promise<void>>();
    registerScheduledJobsTicker({
      register: (name: string, handler: (ctx: { payload: unknown; taskRunId: number }) => Promise<void>) =>
        ticks.set(name, handler),
      spawn: scheduler.spawn.bind(scheduler),
    } as never);

    const scheduleRow = async () =>
      (await sql<Array<{ paused: boolean; last_fired_run_id: number | string | null }>>`
        SELECT paused, last_fired_run_id FROM scheduled_jobs WHERE organization_id = ${org.id}
      `)[0]!;
    // The run the schedule itself names as its last firing.
    const wakeRun = async () =>
      (await sql`
        SELECT status, error_message, attempts FROM runs
        WHERE id = ${Number((await scheduleRow()).last_fired_run_id)}
      `)[0]!;
    await queue.start();
    try {
      await producer.start();
      await ticks.get('scheduled-jobs-tick')!({ payload: {}, taskRunId: 0 });
      const fired = (await scheduleRow()).last_fired_run_id;
      expect(fired).not.toBeNull();
      // A failing task run is retried on the queue's backoff; retry at once here.
      await sql`UPDATE runs SET retry_delay_seconds = 0 WHERE id = ${Number(fired)}`;
      await scheduler.start();
      await waitFor(async () => expect(['completed', 'failed']).toContain((await wakeRun()).status), 15_000);
    } finally {
      scheduler.stop();
      await queue.stop();
    }

    const queued = (await sql`
      SELECT action_input FROM runs WHERE queue_name = 'messages' AND run_type = 'chat_message' ORDER BY id
    `).map((row) => row.action_input as MessagePayload);
    const notices = await sql`
      SELECT e.id, to_jsonb(array_agg(t.user_id ORDER BY t.user_id)) AS user_ids
      FROM events e
      JOIN notification_targets t ON t.event_id = e.id
      WHERE e.organization_id = ${org.id}
      GROUP BY e.id
    `;
    return { creator, otherAdmin, schedule: await scheduleRow(), wakeRun: await wakeRun(), queued, notices };
  }

  it("runs a scheduled wake on the agent's default model", async () => {
    const { wakeRun, queued, notices } = await fireScheduledWake(AGENT_DEFAULT_MODEL);
    expect(wakeRun.status).toBe('completed');
    expect(queued).toHaveLength(1);
    expect(queued[0].platformMetadata).toMatchObject({ source: 'scheduled-job' });

    // The wake's own message reaches the producer exactly as it was queued.
    const produced = await enqueueMessage(queued[0], producerDeps());
    expect(produced).toBeUndefined();
    const turns = await agentTurnRuns();
    expect(turns).toHaveLength(1);
    expect(turnModelOf(turns[0])).toBe(modelIdOf(AGENT_DEFAULT_MODEL));
    expect(notices).toHaveLength(0);
  });

  it('fails a scheduled wake and tells its creator when no model is configured anywhere', async () => {
    const { creator, wakeRun, queued, notices } = await fireScheduledWake(null);
    // The schedule's last fired run says what went wrong.
    expect(wakeRun.status).toBe('failed');
    expect(wakeRun.error_message).toBeTruthy();
    // No turn is queued for a refusal nobody would hear.
    expect(queued).toHaveLength(0);
    // The queue retried the run; the creator, not every admin, hears it once.
    expect(Number(wakeRun.attempts)).toBeGreaterThan(0);
    expect(notices).toHaveLength(1);
    expect(notices[0].user_ids).toEqual([creator.id]);
  });

  it("tells the org's admins when the agent scheduled the wake itself", async () => {
    const { creator, otherAdmin, wakeRun, notices } = await fireScheduledWake(null, { scheduledByAgent: true });
    expect(wakeRun.status).toBe('failed');
    expect(notices).toHaveLength(1);
    expect([...notices[0].user_ids].sort()).toEqual([creator.id, otherAdmin.id].sort());
  });

  it('pauses a recurring schedule, fails the wake and tells its creator when the agent is gone', async () => {
    const { creator, schedule, wakeRun, queued, notices } = await fireScheduledWake(AGENT_DEFAULT_MODEL, {
      cron: '* * * * *',
      agentDeletedBeforeFiring: true,
    });
    expect(schedule.paused).toBe(true);
    expect(wakeRun.status).toBe('failed');
    expect(wakeRun.error_message).toBeTruthy();
    expect(queued).toHaveLength(0);
    expect(notices).toHaveLength(1);
    expect(notices[0].user_ids).toEqual([creator.id]);
  });

  it("runs a message sent through the API platform adapter on the agent's default model", async () => {
    const org = await createTestOrganization();
    await createTestAgent({ organizationId: org.id, agentId: AGENT_ID });
    await setAgentDefaultModel(org.id, AGENT_DEFAULT_MODEL);
    const sessions = await realSessions();
    const enqueued: MessagePayload[] = [];
    const platform = new ApiPlatform();
    await platform.initialize({
      getSseManager: () => ({}),
      getInteractionService: () => ({ on: () => {} }),
      getQueue: () => ({}),
      getSessionManager: () => sessions,
      getQueueProducer: () => ({ enqueueMessage: async (payload: MessagePayload) => { enqueued.push(payload); return 'queued'; } }),
      getAgentSettingsStore: () => storedAgentSettings(),
      getPublicGatewayUrl: () => GATEWAY_URL,
    } as never);

    await platform.sendMessage('synthetic-token', 'what is on today?', {
      agentId: AGENT_ID, organizationId: org.id, channelId: AGENT_ID, conversationId: AGENT_ID,
      teamId: 'api', callerUserId: 'user-turn',
    });
    expect(enqueued).toHaveLength(1);

    const produced = await enqueueMessage(enqueued[0], producerDeps());
    expect(produced).toBeUndefined();
    const turns = await agentTurnRuns();
    expect(turns).toHaveLength(1);
    expect(turnModelOf(turns[0])).toBe(modelIdOf(AGENT_DEFAULT_MODEL));
  });
});

describe('fleet claim order', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
    delete process.env.WORKER_API_TOKEN;
  });

  /** The run a fleet worker that also runs agent turns claims next. */
  async function claimNext(workerId: string): Promise<number | undefined> {
    const response = await pollFleet(workerId, { agent_turn: true });
    expect(response.status).toBe(200);
    return (await response.json()).run_id;
  }

  /** A fleet connector source; each call to the result queues one pending sync. */
  async function syncSource(organizationId: string) {
    const sql = getTestDb();
    const connectorKey = `synthetic.claim-order-${organizationId.slice(0, 8)}`;
    await createTestConnectorDefinition({ key: connectorKey, name: 'Claim order source', organization_id: organizationId });
    const connection = await createTestConnection({ organization_id: organizationId, connector_key: connectorKey, createDefaultFeed: false });
    return async (ageSeconds: number): Promise<number> => {
      const [run] = await sql`
        INSERT INTO runs (organization_id, run_type, connection_id, connector_key, connector_version,
          approval_status, status, created_at)
        VALUES (${organizationId}, 'sync', ${connection.id}, ${connectorKey}, '1.0.0', 'auto', 'pending',
          now() - make_interval(secs => ${ageSeconds}))
        RETURNING id
      `;
      return Number(run.id);
    };
  }

  async function queueEmbed(organizationId: string, ageSeconds: number): Promise<number> {
    const [run] = await getTestDb()`
      INSERT INTO runs (organization_id, run_type, status, approval_status, created_at)
      VALUES (${organizationId}, 'embed_backfill', 'pending', 'auto', now() - make_interval(secs => ${ageSeconds}))
      RETURNING id
    `;
    return Number(run.id);
  }

  async function queueTurn(organizationId: string): Promise<number> {
    await enqueueMessage(messageFor(organizationId), {
      agentSettings: settingsStore,
      catalog: catalogFor(claudeModule()),
      gatewayUrl: GATEWAY_URL,
    });
    const turns = await agentTurnRuns();
    return turns.find((turn) => turn.organization_id === organizationId)!.id;
  }

  it('claims a waiting chat turn ahead of a recent connector backlog in another organization', async () => {
    const backlogOrg = await createTestOrganization();
    const chatOrg = await createTestOrganization();
    // Background embedding older than the backlog, still inside its setback.
    const embed = await queueEmbed(backlogOrg.id, 180);
    const queueSync = await syncSource(backlogOrg.id);
    const backlog: number[] = [];
    for (let age = 85; age > 60; age--) backlog.push(await queueSync(age));
    const turn = await queueTurn(chatOrg.id);

    // A person is waiting on the turn; the backlog is not waiting on anyone.
    expect(await claimNext('fleet-claim-order')).toBe(turn);
    // Connector work drains oldest first, still ahead of the older embedding.
    expect(await claimNext('fleet-claim-order')).toBe(backlog[0]);
    const [embedRow] = await getTestDb()`SELECT status FROM runs WHERE id = ${embed}`;
    expect(embedRow.status).toBe('pending');
  });

  it('lets old enough scheduled and background work go ahead of fresh work instead of starving', async () => {
    const org = await createTestOrganization();
    const queueSync = await syncSource(org.id);
    const staleEmbed = await queueEmbed(org.id, 11 * 60);
    const staleSync = await queueSync(6 * 60);
    const turn = await queueTurn(org.id);
    const freshSync = await queueSync(0);

    // A sync queued longer ago than the interactive head start beats a fresh turn.
    expect(await claimNext('fleet-aging')).toBe(staleSync);
    expect(await claimNext('fleet-aging')).toBe(turn);
    // An embedding queued longer ago than its setback beats a fresh sync.
    expect(await claimNext('fleet-aging')).toBe(staleEmbed);
    expect(await claimNext('fleet-aging')).toBe(freshSync);
  });

  it('prefers the organization with less running work over a slightly older backlog', async () => {
    const busyOrg = await createTestOrganization();
    const quietOrg = await createTestOrganization();
    const queueBusy = await syncSource(busyOrg.id);
    // Queued one load penalty before the quiet organization's run: inside
    // the two penalties the busy organization pays once it holds two slots.
    const busy = [await queueBusy(62), await queueBusy(61), await queueBusy(60)];
    // The busy organization takes the first two slots while it is alone.
    expect(await claimNext('fleet-fair-a')).toBe(busy[0]);
    expect(await claimNext('fleet-fair-b')).toBe(busy[1]);

    // A newer run from an organization with nothing running goes next, ahead
    // of the busy organization's older remaining run.
    const quiet = await (await syncSource(quietOrg.id))(0);
    expect(await claimNext('fleet-fair-c')).toBe(quiet);
    expect(await claimNext('fleet-fair-d')).toBe(busy[2]);
  });

  it('keeps a chat turn ahead of quiet organizations\' recent syncs while its own organization has a run in flight', async () => {
    const chatOrg = await createTestOrganization();
    // The chat organization already holds a fleet slot.
    const inFlight = await (await syncSource(chatOrg.id))(30);
    expect(await claimNext('fleet-busy-turn-a')).toBe(inFlight);

    // Three organizations with nothing running, one sync each: one queued
    // before the turn's remaining head start (300s less one 60s load
    // penalty, so 240s), two inside it.
    const [stale, recent, newest] = [
      await (await syncSource((await createTestOrganization()).id))(300),
      await (await syncSource((await createTestOrganization()).id))(180),
      await (await syncSource((await createTestOrganization()).id))(100),
    ];
    const turn = await queueTurn(chatOrg.id);

    expect(await claimNext('fleet-busy-turn-b')).toBe(stale);
    expect(await claimNext('fleet-busy-turn-c')).toBe(turn);
    expect(await claimNext('fleet-busy-turn-d')).toBe(recent);
    expect(await claimNext('fleet-busy-turn-e')).toBe(newest);
  });

  it('does not count device or gateway-inline runs against an organization fleet share', async () => {
    const sql = getTestDb();
    const fleetOrg = await createTestOrganization();
    const deviceOrg = await createTestOrganization();
    const queueFleet = await syncSource(fleetOrg.id);
    // Queued just before the other organization's run, so the one load
    // penalty this organization pays puts it a minute behind.
    const fleetRuns = [await queueFleet(5), await queueFleet(0)];
    // One of the fleet organization's runs holds a fleet slot.
    expect(await claimNext('fleet-share-a')).toBe(fleetRuns[0]);

    // The other organization has plenty in flight, none of it on the fleet:
    // operations its devices execute, and operations the gateway runs inline.
    await sql`
      INSERT INTO runs (organization_id, run_type, status, approval_status, created_at, claimed_at,
        claimed_by, executed_by_device_worker_id, target_device_worker_id)
      SELECT ${deviceOrg.id}, 'action', 'running', 'auto', now(), now(), 'device-share-worker', device, device
      FROM (SELECT gen_random_uuid() AS device FROM generate_series(1, 5)) devices
    `;
    for (let index = 0; index < 2; index++) {
      await sql`
        INSERT INTO runs (organization_id, run_type, status, approval_status, created_at, claimed_at, claimed_by)
        VALUES (${deviceOrg.id}, 'action', 'running', 'auto', now(), now(), ${newGatewayInlineOwner()})
      `;
    }
    const deviceOrgSync = await (await syncSource(deviceOrg.id))(0);

    // Its fleet share is still zero, so its newer sync goes before the fleet
    // organization's older one.
    expect(await claimNext('fleet-share-b')).toBe(deviceOrgSync);
    expect(await claimNext('fleet-share-c')).toBe(fleetRuns[1]);
  });
});
