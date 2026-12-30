/**
 * Reads and writes that start from one event id (or from a row that names
 * another event) follow the caller's own read access: a thread parent, the
 * connection a memory names, the exact-read policy check, delete_knowledge and
 * classifier labels all treat an unreadable event as a missing one.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../../../index';
import { buildKnowledgeNamespace } from '../../../sandbox/namespaces/knowledge';
import { type AuthContext, executeTool, toToolContext } from '../../../tools/execute';
import { insertEvent } from '../../../utils/insert-event';
import { ensureMemberEntityType } from '../../../utils/member-entity-type';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestAgent,
  createTestConnection,
  createTestEntity,
  createTestEvent,
  createTestOrganization,
  createTestSession,
  createTestUser,
  denyAgentRecordRead,
  grantTestResource,
  seedSystemEntityTypes,
} from '../../setup/test-fixtures';
import { testRequest } from '../../setup/test-helpers';

const ENV = {} as Env;
const MISSING_ID = 99_999_999;

interface ReadItem {
  id: number;
  title: string | null;
  connection_name: string | null;
  parent_context: { title: string | null; text_content: string } | null;
  root_context: { title: string | null } | null;
}

describe('event reads by id', () => {
  let org: Awaited<ReturnType<typeof createTestOrganization>>;
  let aliceId: string;
  let ownerId: string;
  let memberId: string;
  let agentId: string;
  let sharedId: number;
  let otherSharedId: number;
  let privateId: number;
  let removedId: number;
  let resourceId: number;
  let secretId: number;
  let openId: number;

  const ctx = (userId: string | null, memberRole: string | null, agent: string | null = null): AuthContext => ({
    organizationId: org.id,
    tokenOrganizationId: org.id,
    userId,
    memberRole,
    agentId: agent,
    requestedAgentId: null,
    isAuthenticated: userId !== null,
    clientId: null,
    scopes: userId === null ? ['*'] : ['mcp:read', 'mcp:write', 'mcp:admin'],
    tokenType: userId === null ? 'anonymous' : 'oauth',
    requestUrl: `http://localhost/api/${org.slug}`,
    baseUrl: 'http://localhost',
    scopedToOrg: true,
    allowCrossOrg: false,
    grantedOrganizationIds: null,
    directSearchFederation: false,
  });
  /** Holds the private connection and the restricted resource. */
  const alice = () => ctx(aliceId, 'member');
  const owner = () => ctx(ownerId, 'owner');
  const member = () => ctx(memberId, 'member');
  const agent = () => ctx(memberId, 'member', agentId);
  const visitor = () => ctx(null, null);
  const others = { owner, member, visitor };

  const read = async (args: Record<string, unknown>, caller: AuthContext) =>
    ((await executeTool('read_knowledge', args, ENV, caller)) as { content: ReadItem[] }).content;
  const readOne = async (id: number, caller: AuthContext) =>
    (await read({ content_ids: [id] }, caller)).find((item) => Number(item.id) === id);

  const add = async (options: Partial<Parameters<typeof createTestEvent>[0]>) =>
    Number((await createTestEvent({ organization_id: org.id, content: 'Synthetic body', ...options })).id);

  beforeAll(async () => {
    await initWorkspaceProvider();
    await cleanupTestDatabase();
    await seedSystemEntityTypes();
    const sql = getTestDb();

    org = await createTestOrganization({ name: 'Reads By Id Org', visibility: 'public' });
    await ensureMemberEntityType(org.id);
    aliceId = (await createTestUser({ email: 'by-id-alice@test.example.com' })).id;
    ownerId = (await createTestUser({ email: 'by-id-owner@test.example.com' })).id;
    memberId = (await createTestUser({ email: 'by-id-member@test.example.com' })).id;
    await addUserToOrganization(aliceId, org.id, 'member');
    await addUserToOrganization(ownerId, org.id, 'owner');
    await addUserToOrganization(memberId, org.id, 'member');
    agentId = (
      await createTestAgent({ organizationId: org.id, ownerUserId: ownerId, agentId: 'by-id-agent' })
    ).agentId;

    const entity = async (name: string, entityType: string) =>
      (await createTestEntity({ name, entity_type: entityType, organization_id: org.id, created_by: ownerId })).id;
    secretId = await entity('Secret account', 'secret');
    openId = await entity('Open account', 'account');
    resourceId = await entity('Restricted repository', '$resource');
    await denyAgentRecordRead(org.id, agentId, 'secret');

    await grantTestResource({ organizationId: org.id, userId: aliceId, resourceId });

    const connection = async (display_name: string, visibility: 'org' | 'private') =>
      Number((await createTestConnection({
        organization_id: org.id, connector_key: 'test.tracker', display_name, created_by: aliceId, visibility,
        createDefaultFeed: false,
      })).id);
    sharedId = await connection('Shared tracker', 'org');
    otherSharedId = await connection('Other shared tracker', 'org');
    privateId = await connection('Alice private mailbox', 'private');
    removedId = await connection('Removed tracker', 'org');
    await sql`UPDATE connections SET deleted_at = NOW() WHERE id = ${removedId}`;
  });

  describe('thread parents', () => {
    const replies: Record<string, number> = {};
    const HIDDEN = ['legacy', 'crossConnection', 'restricted', 'removed', 'audit'];

    beforeAll(async () => {
      await add({ connection_id: privateId, origin_id: 'thread-private', title: 'Private offer letter' });
      await add({ connection_id: sharedId, entity_id: resourceId, origin_id: 'thread-restricted', title: 'Closed repository issue' });
      await add({ connection_id: removedId, origin_id: 'thread-removed', title: 'Removed connection document' });
      await add({ origin_id: 'thread-audit', title: 'Member invited', semantic_type: 'change', metadata: { _lobu_workspace_audit: true } });
      await add({ connection_id: sharedId, origin_id: 'thread-open', title: 'Open issue' });
      await add({ origin_id: 'thread-workspace', title: 'Workspace note' });
      // The same source id on two connections names two different items.
      await add({ connection_id: privateId, origin_id: 'thread-twin', title: 'Private twin' });
      await add({ connection_id: sharedId, origin_id: 'thread-twin', title: 'Shared twin' });
      await add({ connection_id: otherSharedId, origin_id: 'thread-other', title: 'Other tracker issue' });
      // A readable event with the source id of a hidden root.
      await add({ connection_id: sharedId, entity_id: resourceId, origin_id: 'thread-masked', title: 'Closed root' });
      await add({ origin_id: 'thread-masked', title: 'Readable namesake' });

      const reply = async (key: string, parentOriginId: string, connectionId: number | null) => {
        replies[key] = Number((await insertEvent({
          entityIds: [openId], organizationId: org.id, originId: `reply-${key}`, title: `Reply ${key}`,
          content: `Reply ${key}`, payloadType: 'text', semanticType: 'reply', parentOriginId, connectionId,
        })).id);
      };
      // Replies saved before connections were inherited carry none.
      await reply('legacy', 'thread-private', null);
      await reply('crossConnection', 'thread-private', sharedId);
      await reply('restricted', 'thread-restricted', sharedId);
      await reply('removed', 'thread-removed', null);
      await reply('audit', 'thread-audit', null);
      await reply('open', 'thread-open', sharedId);
      await reply('workspace', 'thread-workspace', sharedId);
      await reply('twin', 'thread-twin', sharedId);
      await reply('legacyTwin', 'thread-twin', null);
      await reply('otherShared', 'thread-other', sharedId);
      await reply('masked', 'thread-masked', sharedId);
    });

    const reads = {
      'exact ids': () => ({ content_ids: Object.values(replies) }),
      list: () => ({ semantic_type: 'reply', limit: 50 }),
      search: () => ({ semantic_type: 'reply', query: 'Reply', limit: 50 }),
      'superseded history': () => ({ entity_id: openId, semantic_type: 'reply', include_superseded: true, limit: 50 }),
    };
    const contexts = async (args: Record<string, unknown>, caller: AuthContext) => {
      const items = new Map((await read(args, caller)).map((item) => [Number(item.id), item]));
      return Object.fromEntries(Object.entries(replies).map(([key, id]) => {
        const item = items.get(id);
        expect(item, key).toBeDefined();
        return [key, item!];
      }));
    };

    it.each(Object.entries(reads))('withholds a parent and root the reader cannot open (%s)', async (_name, args) => {
      for (const [name, caller] of Object.entries(others)) {
        const items = await contexts(args(), caller());
        for (const key of HIDDEN) {
          // An owner may read workspace audit rows.
          const expected = key === 'audit' && name === 'owner' ? 'Member invited' : null;
          expect(items[key].parent_context?.title ?? null, `${name} ${key}`).toBe(expected);
          expect(items[key].root_context ?? null, `${name} ${key}`).toBeNull();
        }
        expect(items.open.parent_context).toMatchObject({ title: 'Open issue', text_content: 'Synthetic body' });
        expect(items.workspace.parent_context?.title).toBe('Workspace note');
        expect(items.twin.parent_context?.title).toBe('Shared twin');
        expect(items.legacyTwin.parent_context?.title).toBe('Shared twin');
        expect(items.otherShared.parent_context?.title).toBe('Other tracker issue');
        expect(items.masked.root_context ?? null, `${name} masked`).toBeNull();
      }
    });

    it.each(Object.entries(reads))('still shows a parent to a reader who can open it (%s)', async (name, args) => {
      const items = await contexts(args(), alice());
      expect(items.legacy.parent_context?.title).toBe('Private offer letter');
      expect(items.restricted.parent_context?.title).toBe('Closed repository issue');
      expect(items.open.parent_context?.title).toBe('Open issue');
      // The reply's own connection decides between two items with one source id.
      expect(items.twin.parent_context?.title).toBe('Shared twin');
      if (name === 'list' || name === 'search') {
        expect(items.restricted.root_context?.title).toBe('Closed repository issue');
        expect(items.open.root_context).toMatchObject({ title: 'Open issue', occurred_at: expect.stringMatching(/\+00:00$/) });
        expect(items.masked.root_context?.title).toBe('Closed root');
      } else {
        // These reads do not walk the thread, so they report no root.
        expect(items.open.root_context).toBeUndefined();
      }
    });
  });

  it('does not name a private connection chosen through memory metadata', async () => {
    const save = async (connectionId: number) =>
      Number(((await executeTool('save_memory',
        { content: 'Attributed memory', metadata: { source_connection_id: connectionId } }, ENV, member()
      )) as { id: number }).id);
    const onPrivate = await save(privateId);
    expect((await readOne(await save(sharedId), member()))?.connection_name).toBe('Shared tracker');
    expect((await readOne(onPrivate, alice()))?.connection_name).toBe('Alice private mailbox');
    for (const caller of [member(), owner()]) {
      expect(await readOne(onPrivate, caller)).toMatchObject({ connection_name: null });
    }
  });

  it('treats an unreadable event linked to a blocked record type as missing', async () => {
    const hidden = await add({ connection_id: privateId, entity_id: secretId });
    const hiddenOpenType = await add({ connection_id: privateId, entity_id: openId });
    const blocked = await add({ connection_id: sharedId, entity_id: secretId });
    const visible = await add({ connection_id: sharedId, entity_id: openId });

    for (const id of [hidden, hiddenOpenType, MISSING_ID]) {
      expect(await read({ content_ids: [id] }, agent())).toEqual([]);
      const found = (await executeTool('search_memory', { query: `event ${id}`, include_content: true }, ENV, agent())) as {
        content?: unknown[];
      };
      expect(found.content ?? []).toEqual([]);
    }
    // A block on an event the agent's user can read is still explained.
    await expect(read({ content_ids: [blocked] }, agent())).rejects.toThrow("type 'secret'");
    expect((await readOne(visible, agent()))?.id).toBe(visible);
  });

  describe('delete_knowledge', () => {
    const remove = (ids: number[], caller: AuthContext, reason?: string) =>
      buildKnowledgeNamespace(toToolContext(caller), ENV).delete(
        { content_ids: ids, ...(reason ? { reason } : {}) } as never
      ) as Promise<{
        deleted_ids: number[];
        tombstone_ids: number[];
        not_found_ids: number[];
        already_superseded_ids: number[];
      }>;

    it('reports events the caller cannot read as missing and leaves them alone', async () => {
      const onPrivate = await add({ connection_id: privateId });
      const restricted = await add({ entity_id: resourceId });
      const audit = await add({ semantic_type: 'change', metadata: { _lobu_workspace_audit: true } });
      const blocked = await add({ entity_id: secretId });
      for (const [caller, ids] of [
        [member(), [onPrivate, restricted, audit]],
        [owner(), [onPrivate, restricted]],
        [agent(), [onPrivate, blocked]],
      ] as const) {
        expect(await remove([...ids, MISSING_ID], caller)).toEqual({
          deleted_ids: [], tombstone_ids: [], not_found_ids: [...ids, MISSING_ID], already_superseded_ids: [],
        });
      }
      const rows = await getTestDb()`
        SELECT id FROM events WHERE supersedes_event_id IN (${onPrivate}, ${restricted}, ${audit}, ${blocked})
      `;
      expect(rows).toHaveLength(0);

      // Its reader still deletes it; others cannot tell that this happened.
      expect(await remove([onPrivate, restricted], alice())).toMatchObject({ deleted_ids: [onPrivate, restricted] });
      expect(await remove([onPrivate], alice())).toMatchObject({ already_superseded_ids: [onPrivate] });
      expect(await remove([onPrivate], member())).toMatchObject({ not_found_ids: [onPrivate], already_superseded_ids: [] });
      const shared = await add({ connection_id: sharedId });
      expect(await remove([shared], member())).toMatchObject({ deleted_ids: [shared], not_found_ids: [] });
    });

    it('shows the deletion record only to readers of the deleted event', async () => {
      const derived = await add({ metadata: {
        _lobu_source_connections: { required: [sharedId, otherSharedId], unstamped: [sharedId, otherSharedId] },
      } });
      await getTestDb()`UPDATE connections SET visibility = 'private' WHERE id = ${otherSharedId}`;
      const targets = [await add({ connection_id: privateId }), await add({ entity_id: resourceId }), derived];
      const { tombstone_ids: hidden } = await remove(targets, alice(), 'Mentions the signing bonus');
      expect(hidden).toHaveLength(3);
      for (const caller of [owner(), member()]) {
        expect(await read({ content_ids: hidden }, caller)).toEqual([]);
        expect(JSON.stringify(await read({ limit: 100 }, caller))).not.toContain('signing bonus');
      }
      const seen = (await read({ content_ids: hidden }, alice())).map((item) => Number(item.id));
      for (const id of [...targets, ...hidden]) expect(seen).toContain(id);
      await getTestDb()`UPDATE connections SET visibility = 'org' WHERE id = ${otherSharedId}`;
      expect((await readOne(hidden[2], member()))?.id).toBe(Number(hidden[2]));

      const shared = await remove([await add({ connection_id: sharedId, entity_id: openId })], member());
      expect((await readOne(shared.tombstone_ids[0], owner()))?.id).toBe(Number(shared.tombstone_ids[0]));
    });
  });

  describe('classifier labels', () => {
    let classifierId: number;
    const labelled = async (options: Partial<Parameters<typeof createTestEvent>[0]>) => {
      const sql = getTestDb();
      const id = await add(options);
      await sql`
        INSERT INTO event_classifications (event_id, classifier_id, "values", source, is_manual, confidences)
        VALUES (${id}, ${classifierId}, ARRAY['acquisition']::text[], 'llm', false, ${sql.json({ acquisition: 0.9 })})
      `;
      return id;
    };
    const patch = async (id: number, value: string | null, userId = ownerId) => {
      const { cookieHeader } = await createTestSession(userId);
      const response = await testRequest('PATCH', `/api/${org.slug}/content/${id}/classifications/deal`, {
        cookie: cookieHeader, headers: { Origin: 'http://localhost' }, body: { value },
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const labels = async (id: number) =>
      (await getTestDb()`SELECT source FROM event_classifications WHERE event_id = ${id}`).map((row) => row.source);

    beforeAll(async () => {
      const [facet] = await getTestDb()<{ id: number }[]>`
        INSERT INTO classify_facet (organization_id, slug, name, attribute_key, status, created_by)
        VALUES (${org.id}, 'deal', 'Deal', 'deal', 'active', ${ownerId}) RETURNING id
      `;
      classifierId = Number(facet.id);
    });

    it('neither reads nor writes a label on an event the owner cannot read', async () => {
      const onPrivate = await labelled({ connection_id: privateId });
      const restricted = await labelled({ entity_id: resourceId });
      for (const id of [onPrivate, restricted, MISSING_ID]) {
        for (const value of [null, 'spam']) {
          expect(await patch(id, value)).toEqual({ status: 400, body: { error: `Content not found: ${id}` } });
        }
      }
      const batch = (await executeTool('manage_classifiers', {
        action: 'classify', classifier_slug: 'deal',
        classifications: [onPrivate, restricted].map((content_id) => ({ content_id, value: 'spam' })),
      }, ENV, owner())) as { data: { updated: number; failed: number } };
      expect(batch.data).toMatchObject({ updated: 0, failed: 2 });
      expect([await labels(onPrivate), await labels(restricted)]).toEqual([['llm'], ['llm']]);
    });

    it('still labels an event the owner can read', async () => {
      const shared = await labelled({ connection_id: sharedId });
      expect(await patch(shared, null)).toMatchObject({
        status: 200, body: { classification: { values: ['acquisition'], source: 'llm' } },
      });
      expect(await patch(shared, 'spam')).toMatchObject({ status: 200, body: { classification: { values: ['spam'] } } });
    });

    it('still labels an admin’s own private event', async () => {
      const sql = getTestDb();
      await sql`UPDATE "member" SET role = 'admin' WHERE "userId" = ${aliceId} AND "organizationId" = ${org.id}`;
      try {
        const own = await labelled({ connection_id: privateId });
        expect(await patch(own, 'spam', aliceId)).toMatchObject({
          status: 200, body: { classification: { values: ['spam'] } },
        });
      } finally {
        await sql`UPDATE "member" SET role = 'member' WHERE "userId" = ${aliceId} AND "organizationId" = ${org.id}`;
      }
    });
  });
});
