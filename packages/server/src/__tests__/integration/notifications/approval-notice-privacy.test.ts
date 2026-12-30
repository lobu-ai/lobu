/**
 * An approval notice repeats what its card asks: the operation's input or the
 * proposed field values. It is readable by the card's readers only, reaches
 * the people who decide, and is posted to no channel for a private connection.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { upsertEntityApprovalPolicy } from '../../../authz/entity-policy';
import { type DbClient, parsePgNumberArray } from '../../../db/client';
import { activateWorkspaceEventTask } from '../../../automations/workspace-event';
import type { Env } from '../../../index';
import { __setChatInstanceManagerForTests } from '../../../lobu/gateway';
import { readAttention } from '../../../mcp-attention-notice';
import { createNotificationForUsers, deliverNotificationTask, listNotifications } from '../../../notifications/service';
import { buildNotificationsNamespace } from '../../../sandbox/namespaces/notifications';
import { type AuthContext, executeTool } from '../../../tools/execute';
import type { ToolContext, ToolSourceContext } from '../../../tools/registry';
import { executeDataSources } from '../../../utils/execute-data-sources';
import { __setLocalFrontendForTests } from '../../../utils/public-origin';
import { initWorkspaceProvider } from '../../../workspace';
import { createTestAutomationSubscription } from '../../setup/automation-subscriptions';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestAgent,
  createTestConnection,
  createTestConnectorDefinition,
  createTestEntity,
  createTestOrganization,
  createTestUser,
  denyAgentRecordRead,
  insertChatConnectionRow,
  linkChatIdentityInGraph,
} from '../../setup/test-fixtures';
import { TestApiClient } from '../../setup/test-mcp-client';

const ENV = {} as Env;
const CONNECTOR = 'demo.notice.mail';
const BOT = 'notice-bot';
const TEAM = 'T0NOTICE';
const CHANNEL = 'slack:C_NOTICE';
const DM = 'slack:D_NOTICE';

describe('approval notices are as private as their card', () => {
  let orgId: string;
  let ownerId: string;
  let creatorId: string;
  let memberId: string;
  let privateId: number;
  let sharedId: number;
  const channelPost = vi.fn(async (_bot: string, channel: string, _content: unknown) => ({
    messageId: `message-${channel}`, threadId: channel,
  }));
  const directPost = vi.fn(async (_bot: string, user: string, _content: unknown) => ({
    messageId: `direct-${user}`, threadId: user,
  }));

  const as = (userId: string, memberRole: string, extra: Partial<AuthContext> = {}): AuthContext => ({
    organizationId: orgId, tokenOrganizationId: orgId, userId, memberRole,
    agentId: null, requestedAgentId: null, isAuthenticated: true, clientId: null,
    scopes: ['mcp:read', 'mcp:write', 'mcp:admin'], tokenType: 'oauth',
    requestUrl: 'http://localhost/', baseUrl: 'http://localhost',
    scopedToOrg: true, allowCrossOrg: false, grantedOrganizationIds: null, directSearchFederation: false,
    ...extra,
  });
  const chat = (channelId: string, chatAccess?: ToolSourceContext['chatAccess']): Partial<AuthContext> => ({
    agentId: 'notice-agent',
    sourceContext: {
      platform: 'slack', connectionId: BOT, teamId: TEAM, channelId, conversationId: `${channelId}:1.0`, chatAccess,
    },
  });

  beforeAll(async () => {
    await cleanupTestDatabase();
    await initWorkspaceProvider();
    orgId = (await createTestOrganization({ name: 'Notice Privacy Org' })).id;
    ownerId = (await createTestUser({ name: 'Notice Owner' })).id;
    creatorId = (await createTestUser({ name: 'Notice Creator' })).id;
    memberId = (await createTestUser({ name: 'Notice Member' })).id;
    await addUserToOrganization(ownerId, orgId, 'owner');
    await addUserToOrganization(creatorId, orgId, 'member');
    await addUserToOrganization(memberId, orgId, 'member');
    await createTestAgent({ organizationId: orgId, agentId: 'notice-agent', ownerUserId: creatorId });
    await createTestAgent({ organizationId: orgId, agentId: 'blocked-agent', ownerUserId: ownerId });

    const sql = getTestDb();
    await createTestConnectorDefinition({ key: CONNECTOR, name: 'Notice mail', organization_id: orgId });
    await sql`
      UPDATE connector_definitions SET actions_schema = ${sql.json({
        send: {
          name: 'Send mail', kind: 'write',
          input_schema: { type: 'object', properties: { body: { type: 'string' } }, required: ['body'] },
        },
      })} WHERE organization_id = ${orgId} AND key = ${CONNECTOR}
    `;
    await sql`
      UPDATE connector_versions
      SET compiled_code = ${`class ConnectorRuntime {
        async sync() { return { items: [] }; }
        async execute() { return { success: true, output: {} }; }
      }
      module.exports = { ConnectorRuntime };`}
      WHERE connector_key = ${CONNECTOR}
    `;
    const connection = (visibility: 'private' | 'org', display_name: string) => createTestConnection({
      organization_id: orgId, connector_key: CONNECTOR, created_by: creatorId, visibility, display_name,
      createDefaultFeed: false,
    });
    privateId = (await connection('private', 'Creator mailbox')).id;
    sharedId = (await connection('org', 'Team mailbox')).id;
    await upsertEntityApprovalPolicy(orgId, {
      resourceClass: 'connector_action', connectorKey: CONNECTOR, effects: { execute: 'approval' },
    });

    await insertChatConnectionRow({ id: BOT, organizationId: orgId, agentId: 'notice-agent', platform: 'slack' });
    for (const channelId of [CHANNEL, DM]) {
      await createTestAutomationSubscription({
        organizationId: orgId, agentId: 'notice-agent', connectionSlug: `agentconn-${BOT}`, platform: 'slack',
        channelId, teamId: TEAM, configuredBy: ownerId,
      });
    }
    await linkChatIdentityInGraph({
      organizationId: orgId, userId: creatorId, platform: 'slack', teamId: TEAM, platformUserId: 'U0CREATOR',
    });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    __setLocalFrontendForTests(false);
    __setChatInstanceManagerForTests({ postMessageToChannel: channelPost, postDirectMessage: directPost });
  });
  afterEach(() => {
    __setLocalFrontendForTests(undefined);
    __setChatInstanceManagerForTests(null);
  });

  async function hold(connectionId: number, body: string, caller: AuthContext) {
    const held = (await executeTool('manage_operations', {
      action: 'execute', connection_id: connectionId, operation_key: 'send', input: { body },
    }, ENV, caller)) as { status: string; run_id: number; event_id: number };
    expect(held, JSON.stringify(held)).toMatchObject({ status: 'pending_approval' });
    const [notice] = await getTestDb()<{ id: number }[]>`
      SELECT id FROM events WHERE organization_id = ${orgId} AND metadata->>'resource_type' = 'event'
        AND metadata->>'resource_id' = ${String(held.event_id)}
    `;
    return { ...held, noticeId: Number(notice.id) };
  }

  async function read(caller: AuthContext, args: Record<string, unknown>) {
    const result = (await executeTool('read_knowledge', args, ENV, caller)) as { content: Array<{ id: number }> };
    return result.content;
  }
  const readOne = (caller: AuthContext, id: number) => read(caller, { content_ids: [id] });
  const inbox = async (userId: string) =>
    (await listNotifications({ organizationId: orgId, userId })).notifications.map((row) => Number(row.id));

  it("shows a private connection's held operation to its creator and to the deciding admin's inbox only", async () => {
    const held = await hold(privateId, 'Private resignation letter', as(creatorId, 'member'));
    expect(JSON.stringify(await readOne(as(creatorId, 'member'), held.noticeId))).toContain('Private resignation');
    for (const caller of [as(memberId, 'member'), as(ownerId, 'owner'), as(memberId, 'member', { agentId: 'notice-agent' })]) {
      expect(await readOne(caller, held.event_id)).toEqual([]);
      expect(await readOne(caller, held.noticeId)).toEqual([]);
      expect(JSON.stringify(await read(caller, { semantic_type: 'connector_operation_approval' })))
        .not.toContain('Private resignation');
    }
    expect(await inbox(ownerId)).toContain(held.noticeId);
    expect(await inbox(memberId)).not.toContain(held.noticeId);
    const approved = await executeTool('manage_operations', { action: 'approve', run_id: held.run_id }, ENV,
      as(ownerId, 'owner', { tokenType: 'session' }));
    expect(approved).toMatchObject({ approved: true });
  });

  it('posts a private operation to its creator, never to the channel that asked', async () => {
    // A turn that acts as the agent's owner (a scheduled wake, say) has no chat sender.
    const held = await hold(privateId, 'Private channel request', as(creatorId, 'member', chat(CHANNEL)));
    await deliverNotificationTask({ organizationId: orgId, eventId: held.noticeId });
    expect(channelPost).not.toHaveBeenCalled();
    expect(directPost).toHaveBeenCalledTimes(1);
    expect(directPost.mock.calls[0].slice(0, 2)).toEqual([BOT, 'U0CREATOR']);
    expect(JSON.stringify(directPost.mock.calls[0][2])).toContain('Private channel request');
  });

  it("answers in the creator's own direct message when that is where they asked", async () => {
    const held = await hold(privateId, 'Private direct request', as(creatorId, 'member', chat(DM, 'member')));
    await deliverNotificationTask({ organizationId: orgId, eventId: held.noticeId });
    expect(directPost).not.toHaveBeenCalled();
    expect(channelPost.mock.calls.map((call) => call[1])).toEqual([DM]);
  });

  it('leaves the notice of a shared connection readable by members and posted where it was asked', async () => {
    const held = await hold(sharedId, 'Shared newsletter', as(creatorId, 'member', chat(CHANNEL, 'org_shared')));
    for (const caller of [as(creatorId, 'member'), as(memberId, 'member'), as(ownerId, 'owner')]) {
      expect(JSON.stringify(await readOne(caller, held.noticeId))).toContain('Shared newsletter');
    }
    await deliverNotificationTask({ organizationId: orgId, eventId: held.noticeId });
    expect(channelPost.mock.calls.map((call) => call[1])).toEqual([CHANNEL]);
    const [row] = await getTestDb()`
      SELECT connection_id, COALESCE(cardinality(entity_ids), 0) AS links FROM events WHERE id = ${held.noticeId}
    `;
    expect(row).toMatchObject({ connection_id: null, links: 0 });
  });

  describe('about a record an agent is blocked from', () => {
    let recordId: number;
    const blocked = () => as(memberId, 'member', { agentId: 'blocked-agent' });
    const notices = async (caller: AuthContext, semanticType: string) =>
      JSON.stringify(await read(caller, { semantic_type: semanticType }));

    beforeAll(async () => {
      recordId = (await createTestEntity({
        name: 'Sealed deal', entity_type: 'sealed', organization_id: orgId, created_by: ownerId,
      })).id;
      await denyAgentRecordRead(orgId, 'blocked-agent', 'sealed');
    });

    it('withholds the notice of a shared connection that feeds the record', async () => {
      const linked = await createTestConnection({
        organization_id: orgId, connector_key: CONNECTOR, created_by: creatorId, visibility: 'org',
        entity_ids: [recordId],
      });
      await hold(linked.id, 'Sealed attachment', as(creatorId, 'member'));
      expect(await notices(blocked(), 'connector_operation_approval')).not.toContain('Sealed attachment');
      expect(await notices(as(memberId, 'member'), 'connector_operation_approval')).toContain('Sealed attachment');
    });

    it('withholds a change notice, and leaves the card as the only entry for the record', async () => {
      const sql = getTestDb();
      await upsertEntityApprovalPolicy(orgId, { resourceClass: 'entity', effects: { update: 'approval' } });
      const record = await createTestEntity({
        name: 'Second sealed deal', entity_type: 'sealed', organization_id: orgId, created_by: ownerId,
      });
      await executeTool('manage_entity', {
        action: 'update', entity_id: record.id, metadata: { stage: 'Confidential stage' },
      }, ENV, as(ownerId, 'owner', { agentId: 'notice-agent' }));

      expect(await notices(blocked(), 'entity_change_approval')).not.toContain('Confidential stage');
      expect(await notices(as(memberId, 'member'), 'entity_change_approval')).toContain('Confidential stage');
      const { notifications } = await listNotifications({ organizationId: orgId, userId: ownerId });
      expect(JSON.stringify(notifications)).toContain('Second sealed deal');

      const [card] = await sql<{ id: number; run_id: number }[]>`
        SELECT id, run_id FROM events WHERE ${record.id} = ANY(entity_ids) AND interaction_type = 'approval'
      `;
      const timeline = await read(as(memberId, 'member'), { entity_id: record.id });
      expect(timeline.map((row) => Number(row.id))).toEqual([Number(card.id)]);
      const byType = await read(as(memberId, 'member'), { entity_types: ['sealed'], semantic_type: 'entity_change_approval' });
      expect(byType).toEqual([]);
      const [org] = await sql<{ slug: string }[]>`SELECT slug FROM organization WHERE id = ${orgId}`;
      expect(await executeTool('resolve_path', {
        path: `/${org.slug}/sealed/second-sealed-deal`,
      }, ENV, as(ownerId, 'owner')))
        .toMatchObject({ entity: { total_content: 1 } });
      // What an Automation bound to the record reads.
      const input = await executeDataSources([{ name: 'all', query: 'SELECT id FROM events' }], {
        organizationId: orgId, entityIds: [record.id],
      }, sql as unknown as DbClient);
      expect(input.all.map((row) => Number((row as { id: number }).id))).toEqual([Number(card.id)]);

      // Deciding the change writes a new card, which keeps the record link.
      await executeTool('manage_operations', { action: 'reject', run_id: card.run_id, reason: 'no' }, ENV, as(ownerId, 'owner'));
      const [decided] = await sql`SELECT entity_ids, interaction_status FROM events WHERE supersedes_event_id = ${card.id}`;
      expect(parsePgNumberArray(decided.entity_ids)).toEqual([record.id]);
      expect(await notices(blocked(), 'operation')).not.toContain('Confidential stage');
      expect(await notices(as(memberId, 'member'), 'operation')).toContain('Confidential stage');

      // The link is for access: in a workspace that restyles the notice, which
      // makes it a trigger, it starts no Automation that waits for the record.
      await sql`
        UPDATE entity_types SET event_kinds = ${sql.json({ entity_change_approval: { description: 'Our approval' } })}
        WHERE organization_id = ${orgId} AND slug = 'sealed'
      `;
      for (const scope of [{ entity_id: record.id }, { entity_type: 'sealed' }, {}]) {
        const { entity_id, ...filter } = scope as { entity_id?: number; entity_type?: string };
        await executeTool('manage_automations', {
          action: 'create', slug: `on-${Object.keys(scope)[0] ?? 'any'}`.replace('_', '-'), entity_id,
          prompt: 'Look at the approval.', managed_agent_id: 'notice-agent',
          triggers: [{ kind: 'event', source: 'workspace', event_types: ['entity_change_approval'], ...filter }],
        }, ENV, as(ownerId, 'owner'));
      }
      const [notice] = await sql<{ id: number }[]>`
        SELECT id FROM events WHERE organization_id = ${orgId} AND ${record.id} = ANY(entity_ids)
          AND metadata->>'notification_type' = 'action_approval_needed'
      `;
      const eventId = Number(notice.id);
      expect(await activateWorkspaceEventTask({
        organizationId: orgId, eventId, rootEventIds: [eventId], depth: 1, causalAutomationIds: [],
      })).toMatchObject({ matched: 1 });
    });

    it('withholds proposed changes from run lists, activity, cards and notices, held or finished', async () => {
      const sql = getTestDb();
      await upsertEntityApprovalPolicy(orgId, {
        resourceClass: 'entity', effects: { create: 'approval', update: 'approval', delete: 'approval' },
      });
      const sealed = (name: string) => createTestEntity({
        name, entity_type: 'sealed', organization_id: orgId, created_by: ownerId,
      });
      const [changed, removed] = [await sealed('Quiet record'), await sealed('Hushed-delete record')];
      const propose = (args: Record<string, unknown>) =>
        executeTool('manage_entity', args, ENV, as(ownerId, 'owner', { agentId: 'notice-agent' }));
      await propose({ action: 'update', entity_id: changed.id, metadata: { stage: 'Hushed-update' } });
      await propose({ action: 'create', entity_type: 'sealed', name: 'Hushed-create record' });
      await propose({ action: 'delete', entity_id: removed.id });
      const proposals = await sql<{ id: number }[]>`
        SELECT id FROM runs WHERE organization_id = ${orgId} AND run_type = 'internal' AND action_input::text LIKE '%Hushed-%'
        ORDER BY id
      `;
      expect(proposals).toHaveLength(3);
      // Applying one can fail on, and quote, the record's own values.
      await sql`UPDATE runs SET error_message = 'Hushed-error' WHERE id = ${proposals[0].id}`;

      const secrets = ['update', 'create', 'delete', 'error'];
      const seen = (value: unknown) => secrets.filter((key) => JSON.stringify(value).includes(`Hushed-${key}`));
      // Stored ids that are no ids: a run nobody can check, and a notice about something else.
      const [malformed] = await sql<{ id: number }[]>`
        INSERT INTO runs (organization_id, run_type, action_key, action_input, status, approval_status)
        VALUES (${orgId}, 'internal', 'entity_change', ${sql.json({
          operation: 'delete', entity_id: '99999999999999999999', current: { name: 'Hushed-malformed' },
        })}, 'completed', 'approved') RETURNING id
      `;
      await createNotificationForUsers([ownerId], {
        organizationId: orgId, type: 'action_approval_needed', title: 'Odd notice',
        resourceType: 'invitation', resourceId: 'not-a-number',
      });
      const readAs = async (agentId?: string) => {
        const client = await TestApiClient.for({ organizationId: orgId, userId: ownerId, memberRole: 'owner', agentId });
        const { runs } = (await client.operations.listRuns({ run_types: ['internal'] } as never)) as {
          runs: Array<{ id: number; status: string }>;
        };
        const events = as(ownerId, 'owner', { agentId });
        const opened = (await Promise.all(proposals.map(({ id }) => client.operations.getRun(Number(id))))) as Array<{
          run: { status: string };
        }>;
        const bad = JSON.stringify(await client.operations.getRun(Number(malformed.id)));
        const inbox = await buildNotificationsNamespace(events, ENV).list({ limit: 50 });
        const unread = await buildNotificationsNamespace(events, ENV).list({ limit: 50, unread_only: true });
        const attention = await readAttention({ ...events, mcpSessionId: randomUUID() } as ToolContext);
        expect(JSON.stringify(inbox)).toContain('Odd notice');
        expect(bad.includes('Hushed-malformed')).toBe(agentId !== 'blocked-agent');
        expect(attention?.unread_notifications).toBe(unread.notifications.length);
        const { rows } = (await executeTool('query_sql', {
          sql: "SELECT title, payload_text, metadata FROM events WHERE semantic_type IN ('operation', 'entity_change_approval', 'notification')",
        }, ENV, events)) as { rows: unknown[] };
        expect(rows, 'the query itself works').not.toHaveLength(0);
        // The status of a proposal stays readable by run id.
        expect(opened.map(({ run }) => run.status)).toEqual(
          proposals.map(({ id }) => runs.find((run) => Number(run.id) === Number(id))?.status));
        return {
          statuses: opened.map(({ run }) => run.status),
          list: seen(runs),
          open: seen(opened),
          activity: seen(await client.operations.listActivity({ limit: 50 } as never)),
          inbox: seen(inbox),
          cards: seen(await read(events, { semantic_type: 'operation', limit: 50 })),
          notices: seen(await read(events, { semantic_type: 'entity_change_approval', limit: 50 })),
          sql: seen(rows),
          search: seen(await read(events, { query: 'Hushed', limit: 50 })),
        };
      };
      const changes = ['update', 'create', 'delete'];
      const none = { list: [], open: [], activity: [], inbox: [], cards: [], notices: [], sql: [], search: [] };
      const all = {
        list: secrets, open: secrets, activity: secrets, inbox: changes, cards: changes, notices: changes,
        sql: changes, search: changes,
      };
      const pending = ['pending', 'pending', 'pending'];
      expect(await readAs('blocked-agent')).toEqual({ statuses: pending, ...none });
      expect(await readAs('notice-agent')).toEqual({ statuses: pending, ...all });
      expect(await readAs()).toEqual({ statuses: pending, ...all });

      for (const { id } of proposals) {
        expect(await executeTool('manage_operations', { action: 'approve', run_id: Number(id) }, ENV,
          as(ownerId, 'owner', { tokenType: 'session' }))).toMatchObject({ approved: true });
      }
      const finished = ['completed', 'completed', 'completed'];
      expect(await readAs('blocked-agent')).toEqual({ statuses: finished, ...none });
      expect(await readAs()).toMatchObject({ statuses: finished, list: secrets, open: secrets, cards: changes });
    });
  });
});
