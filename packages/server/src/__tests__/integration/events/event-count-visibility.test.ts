/**
 * A total next to a record, an Automation, a connection or a feed counts the
 * events its reader can open. Owners and admins keep the full count of the
 * connections and feeds they manage.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../../../index';
import { type AuthContext, executeTool } from '../../../tools/execute';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestAgent,
  createTestConnection,
  createTestEntity,
  createTestEvent,
  createTestOrganization,
  createTestUser,
  denyAgentRecordRead,
} from '../../setup/test-fixtures';

const FEED_KEY = 'inbox';

describe('event totals follow the reader', () => {
  let orgId: string;
  let ownerId: string;
  let memberId: string;
  let accountId: number;
  let parentId: number;
  let automationId: number;
  let sharedId: number;
  let privateId: number;

  const as = (userId: string, memberRole: string, agentId: string | null = null): AuthContext => ({
    organizationId: orgId, tokenOrganizationId: orgId, userId, memberRole, agentId, requestedAgentId: null,
    isAuthenticated: true, clientId: null, scopes: ['mcp:read', 'mcp:write', 'mcp:admin'], tokenType: 'oauth',
    requestUrl: 'http://localhost/', baseUrl: 'http://localhost', scopedToOrg: true, allowCrossOrg: false,
    grantedOrganizationIds: null, directSearchFederation: false,
  });
  // biome-ignore lint/suspicious/noExplicitAny: each tool has its own result shape.
  const call = async (tool: string, args: Record<string, unknown>, caller: AuthContext): Promise<any> =>
    executeTool(tool, args, { JWT_SECRET: 'event-totals-test-secret-with-32-characters' } as Env, caller);

  beforeAll(async () => {
    await cleanupTestDatabase();
    await initWorkspaceProvider();
    orgId = (await createTestOrganization({ name: 'Event Totals Org' })).id;
    ownerId = (await createTestUser({ name: 'Totals Owner' })).id;
    memberId = (await createTestUser({ name: 'Totals Member' })).id;
    await addUserToOrganization(ownerId, orgId, 'owner');
    await addUserToOrganization(memberId, orgId, 'member');
    await createTestAgent({ organizationId: orgId, agentId: 'totals-agent', ownerUserId: ownerId });

    const entity = (name: string, entity_type: string, parent_id?: number) =>
      createTestEntity({ name, entity_type, organization_id: orgId, created_by: ownerId, parent_id });
    parentId = (await entity('Totals parent', 'account')).id;
    accountId = (await entity('Totals account', 'account', parentId)).id;
    const secret = await entity('Totals secret', 'secret');
    await denyAgentRecordRead(orgId, 'totals-agent', 'secret');

    const connection = async (visibility: 'org' | 'private') => (await createTestConnection({
      organization_id: orgId, connector_key: 'test.mailbox', created_by: memberId, visibility,
      entity_ids: [accountId], feed_key: FEED_KEY,
    } as Parameters<typeof createTestConnection>[0])).id;
    sharedId = await connection('org');
    privateId = await connection('private');
    const sql = getTestDb();
    await sql`UPDATE feeds SET feed_key = ${FEED_KEY}, entity_ids = ARRAY[${accountId}]::bigint[] WHERE connection_id IN (${sharedId}, ${privateId})`;

    automationId = Number((await call('manage_automations', {
      action: 'create', slug: 'totals', entity_id: accountId, prompt: 'Read the account.', managed_agent_id: 'totals-agent',
    }, as(ownerId, 'owner'))).automation_id);

    const add = (content: string, options: Partial<Parameters<typeof createTestEvent>[0]>) =>
      createTestEvent({ organization_id: orgId, content, entity_id: accountId, ...options });
    await add('Shared mail', { connection_id: sharedId, feed_key: FEED_KEY });
    await add('Shared mail about the secret', {
      connection_id: sharedId, feed_key: FEED_KEY, entity_ids: [accountId, secret.id],
    });
    await add('Private mail', { connection_id: privateId, feed_key: FEED_KEY });
    for (const n of [1, 2]) {
      await add(`Workspace history ${n}`, { semantic_type: 'change', metadata: { _lobu_workspace_audit: true } });
    }
  });

  // Two shared events, one private, two for owners and admins only.
  const readers = (): Array<[string, AuthContext, number, { shared: number; private: number | null }]> => [
    ['owner', as(ownerId, 'owner'), 4, { shared: 2, private: 1 }],
    ['member who owns the private connection', as(memberId, 'member'), 3, { shared: 2, private: 1 }],
    ["owner's agent, blocked from the secret record", as(ownerId, 'owner', 'totals-agent'), 3, { shared: 1, private: 0 }],
    ["member's agent, blocked from the secret record", as(memberId, 'member', 'totals-agent'), 2, { shared: 1, private: 1 }],
  ];

  it('on a record: list, sorted list and search', async () => {
    for (const [reader, caller, total] of readers()) {
      const list = async (extra: Record<string, unknown>) =>
        (await call('manage_entity', { action: 'list', entity_type: 'account', parent_id: parentId, ...extra }, caller))
          .entities.map((row: { total_content: number }) => Number(row.total_content));
      const found = await call('search_memory', { entity_id: accountId }, caller);
      const parent = await call('search_memory', { entity_id: parentId }, caller);
      expect({
        list: await list({}),
        sorted: await list({ sort_by: 'total_content' }),
        sortedByOther: await list({ sort_by: 'active_connections' }),
        search: found.entity.stats.content_count,
        child: parent.children.map((row: { content_count: number }) => row.content_count),
      }, reader).toEqual({ list: [total], sorted: [total], sortedByOther: [total], search: total, child: [total] });
    }
  });

  it('on an Automation: pending content in the list and in the detail', async () => {
    for (const [reader, caller, total] of readers()) {
      const listed = await call('manage_automations', { action: 'list', automation_id: automationId }, caller);
      const { pending_analysis: pending } = await call('get_automation', {
        automation_id: String(automationId), include_pending_ranges: true,
      }, caller);
      const sum = (rows: Array<{ unprocessed_content: number }> = []) =>
        rows.reduce((all, row) => all + Number(row.unprocessed_content), 0);
      const content = await call('read_knowledge', { automation_id: automationId }, caller);
      expect({
        list: listed.automations.map((row: { pending_content_count: number }) => row.pending_content_count),
        detail: pending.unprocessed_content_count,
        months: sum(pending.unprocessed_ranges),
        content: sum(content.unprocessed_ranges),
      }, reader).toEqual({ list: [total], detail: total, months: total, content: total });
    }
  });

  it('on a connection and its feed, in full for the owners and admins who manage it', async () => {
    for (const [reader, caller, , mail] of readers()) {
      const count = async (connectionId: number) => {
        const { connection } = await call('manage_connections', { action: 'get', connection_id: connectionId }, caller);
        const { feeds } = await call('manage_feeds', {
          action: 'list_feeds', connection_id: connectionId, include_event_count: true,
        }, caller);
        return [connection.event_count, ...feeds.map((row: { event_count: number }) => row.event_count)];
      };
      const { connections = [] } = await call('search_memory', { entity_id: accountId }, caller);
      const inSearch = Object.fromEntries(connections.map((row: { connection_id: number; content_count: number }) =>
        [Number(row.connection_id), Number(row.content_count)]));
      expect({ shared: await count(sharedId), private: await count(privateId), search: inSearch[sharedId] }, reader)
        .toEqual({ shared: [mail.shared, mail.shared], private: [mail.private, mail.private], search: mail.shared });
    }
  });
});
