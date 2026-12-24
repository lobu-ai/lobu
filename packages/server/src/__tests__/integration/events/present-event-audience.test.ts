/**
 * Presenting an event posts its title and text into the turn's conversation,
 * so everyone reading that conversation must be allowed to read the event, at
 * the first post and again whenever the posted card is refreshed.
 */
import type { MessagePayload } from '@lobu/core';
import { slackChannelKey } from '@lobu/connectors/slack-identity';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mintTurnToken } from '../../../gateway/orchestration/agent-turn-producer';
import { createConversationsRoutes } from '../../../gateway/routes/internal/conversations';
import type { Env } from '../../../index';
import { __setChatInstanceManagerForTests } from '../../../lobu/gateway';
import { refreshInteractiveEventCardTask } from '../../../notifications/service';
import { type AuthContext, executeTool } from '../../../tools/execute';
import { insertEvent } from '../../../utils/insert-event';
import { __setLocalFrontendForTests } from '../../../utils/public-origin';
import { initWorkspaceProvider } from '../../../workspace';
import { createTestAutomationSubscription } from '../../setup/automation-subscriptions';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestAgent,
  createTestConnection,
  createTestEntity,
  createTestOrganization,
  createTestUser,
  denyAgentRecordRead,
  insertAgentTurnRun,
  insertChatConnectionRow,
  linkChatIdentityInGraph,
  seedSystemEntityTypes,
} from '../../setup/test-fixtures';

const AGENT = 'audience-agent';
const BOT = 'audience-bot';
const TEAM = 'T0AUDIENCE';
const CHANNEL = 'slack:C_AUDIENCE';
const OTHER_CHANNEL = 'slack:C_ELSEWHERE';
const DM = 'slack:D_AUDIENCE';

interface Turn { sender: string; channel: string; direct: boolean }

describe('the audience of a presented event', () => {
  let orgId: string;
  let creatorId: string;
  let peerId: string;
  let privateId: number;
  let channelEntity: number;
  let elsewhereEntity: number;
  let sealedEntity: number;
  let step = 0;
  const posted = vi.fn(async (_bot: string, request: { channelId: string }) => ({
    messageId: `card-${++step}`, threadId: request.channelId,
  }));
  const edited = vi.fn(async (_bot: string, _edit: { threadId: string; content: unknown }) => undefined);
  const app = new Hono();

  const creatorDm: Turn = { sender: 'U0CREATOR', channel: DM, direct: true };
  const creatorInChannel: Turn = { ...creatorDm, channel: CHANNEL, direct: false };
  const peerDm: Turn = { sender: 'U0PEER', channel: 'slack:D_PEER', direct: true };

  beforeAll(async () => {
    await cleanupTestDatabase();
    await initWorkspaceProvider();
    await seedSystemEntityTypes();
    const sql = getTestDb();
    orgId = (await createTestOrganization({ name: 'Audience Org' })).id;
    creatorId = (await createTestUser({ name: 'Audience Creator' })).id;
    peerId = (await createTestUser({ name: 'Audience Peer' })).id;
    await addUserToOrganization(creatorId, orgId, 'owner');
    await addUserToOrganization(peerId, orgId, 'member');
    for (const [userId, platformUserId] of [[creatorId, 'U0CREATOR'], [peerId, 'U0PEER']]) {
      await linkChatIdentityInGraph({ organizationId: orgId, userId, platform: 'slack', teamId: TEAM, platformUserId });
    }
    await createTestAgent({ organizationId: orgId, agentId: AGENT, ownerUserId: creatorId });
    await insertChatConnectionRow({ id: BOT, organizationId: orgId, agentId: AGENT, platform: 'slack' });
    await createTestAutomationSubscription({
      organizationId: orgId, agentId: AGENT, connectionSlug: `agentconn-${BOT}`, platform: 'slack',
      channelId: CHANNEL, teamId: TEAM, configuredBy: creatorId,
    });
    privateId = (await createTestConnection({
      organization_id: orgId, connector_key: 'test.mailbox', created_by: creatorId, visibility: 'private',
      createDefaultFeed: false,
    })).id;
    const entity = async (name: string, entity_type: string) =>
      (await createTestEntity({ name, entity_type, organization_id: orgId, created_by: creatorId })).id;
    channelEntity = await entity('audience channel', '$resource');
    elsewhereEntity = await entity('elsewhere channel', '$resource');
    sealedEntity = await entity('Sealed record', 'sealed');
    for (const [id, channelId] of [[channelEntity, 'C_AUDIENCE'], [elsewhereEntity, 'C_ELSEWHERE']] as const) {
      await sql`
        INSERT INTO entity_identities (organization_id, entity_id, namespace, identifier, source_connector)
        VALUES (${orgId}, ${id}, 'slack_channel_id', ${slackChannelKey(TEAM, channelId)}, 'slack')
      `;
    }
    await denyAgentRecordRead(orgId, AGENT, 'sealed');
    __setLocalFrontendForTests(false);
    __setChatInstanceManagerForTests({ postToConversation: posted, editMessageContent: edited });
    app.route('/internal', createConversationsRoutes());
  });
  afterAll(async () => {
    __setLocalFrontendForTests(undefined);
    __setChatInstanceManagerForTests(null);
    await cleanupTestDatabase();
  });
  beforeEach(() => vi.clearAllMocks());

  async function event(title: string, options: Partial<Parameters<typeof insertEvent>[0]> = {}) {
    const row = await insertEvent({
      organizationId: orgId, entityIds: [], originId: `audience-${++step}`, semanticType: 'synthetic.report',
      title, content: `${title} text`, ...options,
    });
    return Number(row.id);
  }

  async function present(turn: Turn, eventId: number) {
    const messageId = `audience-message-${++step}`;
    const conversationId = `${turn.channel}:${step}.000100`;
    const payload = {
      userId: turn.sender, conversationId, messageId, channelId: turn.channel, teamId: `slack:${TEAM}`,
      agentId: AGENT, organizationId: orgId, platform: 'slack', messageText: 'show it',
      platformMetadata: {
        connectionId: BOT, teamId: TEAM, senderId: turn.sender, responseThreadId: conversationId, isDirect: turn.direct,
      },
      agentOptions: {},
    } as unknown as MessagePayload;
    const runId = await insertAgentTurnRun(payload);
    const token = await mintTurnToken(payload, runId);
    const sql = getTestDb();
    await sql`UPDATE runs SET action_input = action_input || ${sql.json({ credential: token })}::jsonb WHERE id = ${runId}`;
    const response = await app.request('/internal/conversations/present-event', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ eventId }),
    });
    return { status: response.status, body: await response.json() };
  }

  /** What an agent turn in this conversation saves, stamped with its audience. */
  async function save(turn: Turn, userId: string | null, content: string): Promise<number> {
    const caller: AuthContext = {
      organizationId: orgId, tokenOrganizationId: orgId, userId, memberRole: 'member',
      personalMemoryPrincipal: userId, agentId: AGENT, requestedAgentId: AGENT, isAuthenticated: true, clientId: null,
      scopes: ['mcp:read', 'mcp:write'], tokenType: 'session', requestUrl: 'http://localhost/', baseUrl: 'http://localhost',
      scopedToOrg: true, allowCrossOrg: false, grantedOrganizationIds: null, directSearchFederation: false,
      sourceContext: {
        platform: 'slack', connectionId: BOT, teamId: TEAM, channelId: turn.channel,
        conversationId: `${turn.channel}:1.0`, chatAccess: turn.direct ? 'member' : 'org_shared',
      },
    };
    const saved = (await executeTool('save_memory', { content, semantic_type: 'note' }, {} as Env, caller)) as { id: number };
    return saved.id;
  }

  it('answers for an event the conversation may not read like a missing one, and posts nothing', async () => {
    const privateEvent = await event('Private message', { connectionId: privateId });
    const feedback = await event('Rejected', {
      semanticType: 'correction', createdBy: creatorId, metadata: { field_path: '$batch_reject' },
    });
    const hidden: Array<[Turn, number]> = [
      [creatorInChannel, privateEvent],
      [peerDm, privateEvent],
      [creatorInChannel, await event('Elsewhere only', { entityIds: [elsewhereEntity] })],
      [creatorInChannel, await event('Sealed facts', { entityIds: [sealedEntity] })],
      [creatorDm, await event('Sealed facts again', { entityIds: [sealedEntity] })],
      // Linking this channel does not open a private connection to it.
      [creatorInChannel, await event('Private here', { connectionId: privateId, entityIds: [channelEntity] })],
      [creatorInChannel, await event('Member removed', { semanticType: 'change', metadata: { _lobu_workspace_audit: true } })],
      [creatorInChannel, feedback],
      [peerDm, feedback],
      [peerDm, await event('Member removed again', { semanticType: 'change', metadata: { _lobu_workspace_audit: true } })],
    ];
    const missing = await present(creatorInChannel, 999_999_999);
    expect(missing.status).toBe(404);
    for (const [turn, id] of hidden) expect(await present(turn, id)).toEqual(missing);
    expect(posted).not.toHaveBeenCalled();
  });

  it("presents what the organization shares, and a member's own private event in their direct message", async () => {
    expect((await present(creatorInChannel, await event('Shared report'))).status).toBe(200);
    expect((await present(peerDm, await event('Shared again'))).status).toBe(200);
    expect((await present(creatorDm, await event('My message', { connectionId: privateId }))).status).toBe(200);
    expect(JSON.stringify(posted.mock.calls)).toContain('My message text');
    expect(posted).toHaveBeenCalledTimes(3);
  });

  it('presents what the agent saved in the same conversation', async () => {
    const inChannel = await save(creatorInChannel, null, 'Decided in this channel');
    expect((await present(creatorInChannel, inChannel)).status).toBe(200);
    expect((await present({ ...creatorInChannel, channel: OTHER_CHANNEL }, inChannel)).status).toBe(404);

    const inDirect = await save(creatorDm, creatorId, 'Remember this for me');
    expect((await present(creatorDm, inDirect)).status).toBe(200);
    expect((await present(creatorInChannel, inDirect)).status).toBe(404);
    expect((await present(peerDm, inDirect)).status).toBe(404);
  });

  it('refreshes a posted card only where the newest version is still readable', async () => {
    const first = await event('Open poll', { entityIds: [channelEntity] });
    // One receipt from the route, one stored before audiences were recorded.
    expect((await present(creatorInChannel, first)).status).toBe(200);
    const sql = getTestDb();
    await sql`
      UPDATE events SET metadata = jsonb_set(metadata, '{delivery}', metadata->'delivery' || ${sql.json([
        { connectionId: BOT, channelKey: CHANNEL, conversationId: 'older', messageId: 'older-card', threadId: 'older-thread' },
      ])}::jsonb) WHERE id = ${first}
    `;
    const second = await event('Poll updated', { entityIds: [channelEntity], supersedesEventId: first });
    await refreshInteractiveEventCardTask({ organizationId: orgId, replacementEventId: second });
    expect(edited).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(edited.mock.calls)).toContain('Poll updated text');

    edited.mockClear();
    const third = await event('Moved elsewhere', { entityIds: [elsewhereEntity], supersedesEventId: second });
    await refreshInteractiveEventCardTask({ organizationId: orgId, replacementEventId: third });
    // The older receipt names no audience to check, so its card keeps updating.
    expect(edited.mock.calls.map((call) => call[1].threadId)).toEqual(['older-thread']);

    // The receipts stay, so a later readable version still reaches both cards.
    edited.mockClear();
    const fourth = await event('Poll closed', { entityIds: [channelEntity], supersedesEventId: third });
    await refreshInteractiveEventCardTask({ organizationId: orgId, replacementEventId: fourth });
    expect(edited).toHaveBeenCalledTimes(2);
  });

  it("stops refreshing a direct message once its member leaves the workspace", async () => {
    const leaverId = (await createTestUser({ name: 'Audience Leaver' })).id;
    await addUserToOrganization(leaverId, orgId, 'member');
    await linkChatIdentityInGraph({
      organizationId: orgId, userId: leaverId, platform: 'slack', teamId: TEAM, platformUserId: 'U0LEAVER',
    });
    const first = await event('Team update');
    expect((await present({ sender: 'U0LEAVER', channel: 'slack:D_LEAVER', direct: true }, first)).status).toBe(200);
    await getTestDb()`DELETE FROM "member" WHERE "userId" = ${leaverId} AND "organizationId" = ${orgId}`;
    const second = await event('Team update two', { supersedesEventId: first });
    await refreshInteractiveEventCardTask({ organizationId: orgId, replacementEventId: second });
    expect(edited).not.toHaveBeenCalled();
  });
});
