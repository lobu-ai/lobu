/**
 * A change held for approval while someone chats on the web shows its card in
 * that chat: once live, and again when the thread is reloaded.
 *
 * Driven through the production turn mint and the embedded MCP lane, the way an
 * agent turn calls its tools, then through the real response consumer and the
 * thread history route the web app reads.
 */

import { mintGatewayMcpToken, type MessagePayload } from '@lobu/core';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { upsertEntityApprovalPolicy } from '../../authz/entity-policy';
import { mintTurnToken } from '../../gateway/orchestration/agent-turn-producer';
import { buildAutomationRunConversationId } from '../../gateway/permissions/automation-run-intent';
import { UnifiedThreadResponseConsumer } from '../../gateway/platform/unified-thread-consumer';
import { createAgentHistoryRoutes } from '../../gateway/routes/public/agent-history';
import { setAuthProvider } from '../../gateway/routes/public/settings-auth';
import { buildApiConversationId } from '../../gateway/services/api-conversation-id';
import { orgContext } from '../../lobu/stores/org-context';
import { initWorkspaceProvider } from '../../workspace';
import { createTestAutomationSubscription } from '../setup/automation-subscriptions';
import { cleanupTestDatabase, getTestDb } from '../setup/test-db';
import {
  addUserToOrganization,
  createTestAgent,
  createTestOrganization,
  createTestUser,
  insertAgentTurnRun,
  insertChatConnectionRow,
  linkChatIdentityInGraph,
  seedSystemEntityTypes,
} from '../setup/test-fixtures';
import { post } from '../setup/test-helpers';

const AGENT = 'web-card-agent';
const THREAD = 'web-card-thread';
const CONNECTION = 'web-card-connection';
const TEAM = 'T0WEBCARD';
const SENDER = 'U0WEBCARD';
const SLACK_CONVERSATION = 'slack:C_WEBCARD:1787292000.000100';

let org: Awaited<ReturnType<typeof createTestOrganization>>;
let owner: Awaited<ReturnType<typeof createTestUser>>;
let webConversation: string;

function webMessage(messageId: string, overrides: Partial<MessagePayload> = {}): MessagePayload {
  return {
    userId: owner.id, conversationId: webConversation, messageId, channelId: webConversation, teamId: 'api',
    agentId: AGENT, organizationId: org.id, platform: 'api', messageText: 'change it',
    platformMetadata: { source: 'direct-api' }, agentOptions: {},
    ...overrides,
  } as MessagePayload;
}

/** One tool call made with the credential of a turn answering `message`. */
async function callTool(message: MessagePayload, name: string, args: Record<string, unknown>) {
  const token = mintGatewayMcpToken(await mintTurnToken(message, await insertAgentTurnRun(message)))!;
  const headers = { 'X-Lobu-Memory-Direct-Auth': '1' };
  const init = await post(`/mcp/${org.slug}`, {
    body: { jsonrpc: '2.0', method: 'initialize', id: 0, params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'turn', version: '1' } } },
    token, headers,
  });
  const response = await post(`/mcp/${org.slug}`, {
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    token, headers: { ...headers, 'mcp-session-id': init.headers.get('mcp-session-id') as string, 'X-MCP-Format': 'json' },
  });
  const body = (await response.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  expect(body.result?.isError, JSON.stringify(body)).not.toBe(true);
  return JSON.parse(body.result?.content?.[0]?.text ?? '{}') as Record<string, any>;
}

async function queuedCards() {
  const rows = await getTestDb()<{ action_input: Record<string, any> }>`
    SELECT action_input FROM runs
    WHERE organization_id = ${org.id} AND queue_name = 'thread_response'
      AND action_input->'customEvent'->>'name' = 'tool-approval'
    ORDER BY id
  `;
  return rows.map((row) => row.action_input);
}

/** What the browser holding the conversation's stream receives for a queued card. */
async function deliver(card: Record<string, any>) {
  const sent: Array<{ key: string; event: string; data: any }> = [];
  const idle = async () => undefined;
  const consumer = new UnifiedThreadResponseConsumer(
    { start: idle, stop: idle, createQueue: idle, work: idle } as never,
    { get: () => ({ getResponseRenderer: () => ({ handleCompletion: idle, handleError: idle }) }) } as never,
    {
      hasActiveConnection: (key: string) => key === webConversation,
      broadcast: (key: string, event: string, data: unknown) => sent.push({ key, event, data }),
    } as never,
  ) as unknown as { handleThreadResponse(job: { id: string; data: unknown }): Promise<void> };
  await consumer.handleThreadResponse({ id: 'card', data: card });
  return sent;
}

/** The approval cards the web app redraws when it reopens the thread. */
async function replayedCards(threadId = THREAD) {
  const app = new Hono();
  app.route('/api/v1/agents/:agentId/history', createAgentHistoryRoutes({}));
  setAuthProvider(() => ({ userId: owner.id, platform: 'external', exp: Date.now() + 60_000 }));
  try {
    const response = await orgContext.run({ organizationId: org.id }, () =>
      app.request(`/api/v1/agents/${AGENT}/history/threads/${threadId}/messages`));
    expect(response.status, await response.clone().text()).toBe(200);
    const body = (await response.json()) as { interactions: Array<Record<string, any>> };
    return body.interactions.filter((interaction) => interaction.type === 'tool-approval');
  } finally {
    setAuthProvider(null);
  }
}

async function stampedConversation(runId: number) {
  const [event] = await getTestDb()<{ conversation: string | null }>`
    SELECT metadata->>'conversationId' AS conversation FROM events
    WHERE run_id = ${runId} AND interaction_type = 'approval' AND interaction_status = 'pending'
  `;
  return event!.conversation;
}

beforeAll(async () => {
  await cleanupTestDatabase();
  await initWorkspaceProvider();
  await seedSystemEntityTypes();
  org = await createTestOrganization();
  owner = await createTestUser();
  await addUserToOrganization(owner.id, org.id, 'owner');
  webConversation = buildApiConversationId({ agentId: AGENT, userId: owner.id, organizationId: org.id, threadId: THREAD });
  await linkChatIdentityInGraph({ organizationId: org.id, userId: owner.id, platform: 'slack', teamId: TEAM, platformUserId: SENDER });
  await createTestAgent({ organizationId: org.id, agentId: AGENT, ownerUserId: owner.id });
  await insertChatConnectionRow({ id: CONNECTION, organizationId: org.id, agentId: AGENT, platform: 'slack' });
  await createTestAutomationSubscription({ organizationId: org.id, agentId: AGENT, connectionSlug: `agentconn-${CONNECTION}`, platform: 'slack', channelId: 'slack:C_WEBCARD' });
  await getTestDb()`
    INSERT INTO entity_types (organization_id, slug, name, created_at, updated_at)
    VALUES (${org.id}, 'company', 'Company', now(), now())
  `;
  for (const resourceClass of ['entity', 'agent_config', 'skill_config'] as const) {
    await upsertEntityApprovalPolicy(org.id, { resourceClass, effects: { create: 'approval', update: 'approval' } });
  }
  await upsertEntityApprovalPolicy(org.id, { resourceClass: 'entity_schema', principalKind: 'agent', effects: { create_type: 'approval' } });
});

afterAll(cleanupTestDatabase);

beforeEach(async () => {
  await getTestDb()`DELETE FROM runs WHERE organization_id = ${org.id} AND queue_name = 'thread_response'`;
});

const createAgent = (id: string) => ({ action: 'create', agent_id: id, name: `Agent ${id}` });

describe('approval cards for changes held in a web chat', () => {
  it.each([
    {
      kind: 'an agent change', messageId: 'web-agent', tool: 'manage_agents', args: createAgent('held-agent'),
      card: { action: 'create', resourceKind: 'agent', proposal: { agent_id: 'held-agent', name: 'Agent held-agent' } },
    },
    {
      kind: 'an Automation change', messageId: 'web-automation', tool: 'manage_automations',
      args: { action: 'create', slug: 'held-automation', name: 'Held Automation', prompt: 'Track things.', managed_agent_id: AGENT },
      card: { action: 'create', resourceKind: 'automation', proposal: { slug: 'held-automation' } },
    },
    {
      kind: 'an entity change', messageId: 'web-entity', tool: 'manage_entity',
      args: { action: 'create', entity_type: 'company', name: 'Held Co' },
      card: { action: 'create', resourceKind: 'entity', attribution: 'agent', proposal: { name: 'Held Co' } },
    },
  ])('shows $kind live and again on reload', async ({ messageId, tool, args, card }) => {
    const held = await callTool(webMessage(messageId), tool, args);
    const runId = Number(held.run_id ?? held.approval_run_id);
    expect(runId, JSON.stringify(held)).toBeGreaterThan(0);

    const cards = await queuedCards();
    expect(cards).toHaveLength(1);
    const expected = { type: 'tool-approval', runId, ...card };
    expect(await deliver(cards[0]!)).toEqual([
      { key: webConversation, event: 'tool-approval', data: expect.objectContaining({ ...expected, proposal: expect.objectContaining(card.proposal), turnMessageId: messageId }) },
    ]);

    const replayed = (await replayedCards()).filter((interaction) => interaction.runId === runId);
    expect(replayed).toEqual([expect.objectContaining({ ...expected, proposal: expect.objectContaining(card.proposal) })]);
    // Another thread of the same person and agent does not redraw it.
    expect(await replayedCards('another-thread')).toEqual([]);
  });

  it('shows the card for a change held inside run_sdk', async () => {
    const result = await callTool(webMessage('web-sdk'), 'run_sdk', {
      script: "export default async (_ctx, client) => client.agents.create({ agent_id: 'held-by-sdk', name: 'Held by SDK' });",
    });
    const cards = await queuedCards();
    expect(cards, JSON.stringify(result)).toHaveLength(1);
    expect(cards[0]!.customEvent.data).toMatchObject({ resourceKind: 'agent', proposal: { agent_id: 'held-by-sdk' }, turnMessageId: 'web-sdk' });
    expect(await stampedConversation(cards[0]!.customEvent.data.runId)).toBe(webConversation);
  });

  it('shows one card when a turn repeats an entity change that is already waiting', async () => {
    const args = { action: 'create', entity_type: 'company', name: 'Asked Twice Co' };
    const first = await callTool(webMessage('web-repeat'), 'manage_entity', args);
    const again = await callTool(webMessage('web-repeat'), 'manage_entity', args);
    expect(again.approval_run_id).toBe(first.approval_run_id);
    expect(await queuedCards()).toHaveLength(1);
  });

  it('holds the change and hands over the link when the card cannot be queued', async () => {
    const sql = getTestDb();
    await sql.unsafe(`
      CREATE FUNCTION test_reject_card() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic queue failure'; END $$;
      CREATE TRIGGER test_reject_card BEFORE INSERT ON runs
        FOR EACH ROW WHEN (NEW.queue_name = 'thread_response') EXECUTE FUNCTION test_reject_card();
    `);
    try {
      const held = await callTool(webMessage('web-queue-down'), 'manage_agents', createAgent('held-queue-down'));
      expect(held.status).toBe('pending_approval');
      expect(await queuedCards()).toHaveLength(0);
      expect(held.message).toMatch(/https?:\/\/\S+/);
      // The reloaded thread still has it.
      expect(await stampedConversation(held.run_id)).toBe(webConversation);
    } finally {
      await sql.unsafe('DROP TRIGGER test_reject_card ON runs; DROP FUNCTION test_reject_card();');
    }
  });
});

describe('changes held where no card is drawn', () => {
  /** No card, no replay, and the result hands the model the review link. */
  async function expectLinkOnly(held: Record<string, any>) {
    expect(held.status).toBe('pending_approval');
    expect(await queuedCards()).toHaveLength(0);
    expect(await stampedConversation(held.run_id)).toBeNull();
    expect(held.message).toMatch(/https?:\/\/\S+/);
  }

  it.each([
    { kind: 'a skill', messageId: 'web-skill', tool: 'manage_skills', args: { action: 'put', expected_revision: 0, skill: { name: 'held-skill', description: 'Held.', content: 'Do it.', enabled: true, applies_to: [] } } },
    { kind: 'an entity type', messageId: 'web-schema', tool: 'manage_entity_schema', args: { schema_type: 'entity_type', action: 'create', slug: 'held-type', name: 'Held type' } },
  ])('$kind held in a web chat, which the web app has no card for', async ({ messageId, tool, args }) => {
    await expectLinkOnly(await callTool(webMessage(messageId), tool, args));
  });

  it('a turn asked from Slack, whose approval the notification already posts there', async () => {
    const held = await callTool(webMessage('slack-agent', {
      userId: SENDER, conversationId: SLACK_CONVERSATION, channelId: 'slack:C_WEBCARD', teamId: `slack:${TEAM}`, platform: 'slack',
      platformMetadata: { connectionId: CONNECTION, teamId: TEAM, senderId: SENDER, responseThreadId: SLACK_CONVERSATION },
    }), 'manage_entity', { action: 'create', entity_type: 'company', name: 'Held From Slack Co' });
    expect(held.approval_queued).toBe(true);
    expect(await queuedCards()).toHaveLength(0);
    expect(await stampedConversation(held.approval_run_id)).toBeNull();
    const [notice] = await getTestDb()<{ metadata: unknown }>`
      SELECT metadata FROM events
      WHERE organization_id = ${org.id} AND metadata->>'notification_type' = 'action_approval_needed'
      ORDER BY id DESC LIMIT 1
    `;
    expect(JSON.stringify(notice!.metadata)).toContain('C_WEBCARD');
  });

  it('an Automation run, which has no chat to draw it in', async () => {
    const sql = getTestDb();
    const [automation] = await sql<{ id: number }>`SELECT id FROM automations WHERE organization_id = ${org.id} AND managed_agent_id = ${AGENT} ORDER BY id LIMIT 1`;
    const [run] = await sql<{ id: number }>`
      INSERT INTO runs (organization_id, run_type, automation_id, status, approved_input, created_at)
      VALUES (${org.id}, 'automation', ${automation!.id}, 'running', ${sql.json({ trigger_execution: 'turn' })}, NOW())
      RETURNING id
    `;
    const conversationId = buildAutomationRunConversationId(AGENT, Number(automation!.id), Number(run!.id));
    await expectLinkOnly(await callTool(
      webMessage('headless-agent', { conversationId, channelId: conversationId, platformMetadata: { source: 'automation-run' } }),
      'manage_agents', createAgent('held-headless'),
    ));
  });

  it('a capture turn holds nothing and sends nothing', async () => {
    const before = await getTestDb()`SELECT id FROM runs WHERE organization_id = ${org.id} AND approval_status = 'pending'`;
    const message = webMessage('web-capture', { platformMetadata: { source: 'direct-api', executionMode: 'capture' } });
    await callTool(message, 'manage_agents', createAgent('captured-agent'));
    await callTool(message, 'run_sdk', {
      script: "export default async (_ctx, client) => client.agents.create({ agent_id: 'captured-by-sdk', name: 'Captured' });",
    });
    expect(await getTestDb()`SELECT id FROM runs WHERE organization_id = ${org.id} AND approval_status = 'pending'`).toHaveLength(before.length);
    expect(await queuedCards()).toHaveLength(0);
  });
});
