/**
 * Configuration history names connections and feeds, and keeps their stored
 * settings. A private connection hidden from a member by manage_connections is
 * hidden from the history routes, read_knowledge and query_sql too, also after
 * it is deleted; the rest of the history stays readable.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { cleanupTestDatabase, getTestDb } from '../setup/test-db';
import { createTestConnectorDefinition, createTestEntity, createTestEvent, createTestSession } from '../setup/test-fixtures';
import { get, post } from '../setup/test-helpers';
import { TestWorkspace } from '../setup/test-mcp-client';
import { querySql } from '../../tools/admin/query_sql';
import type { ToolContext } from '../../tools/registry';

const APPLY_ID = 'apl_12345678-1234-4234-8234-123456789012';
type Reader = 'owner' | 'admin' | 'member';

describe('connection change history read access', () => {
  let ws: TestWorkspace;
  let entityId: number;
  const cookies = {} as Record<Reader, string>;
  const connections = {} as Record<'shared' | 'secret', { id: number; slug: string; feedId: number }>;

  const read = async (reader: Reader, path: string) => {
    const response = await get(`/api/${ws.org.slug}/deployments${path}`, { cookie: cookies[reader] });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) };
  };
  const changes = async (reader: Reader, kind: string, id: number) =>
    (await read(reader, `?resource_kind=${kind}&resource_id=${id}`)).body.items as Array<{ id: number }>;

  /** The change log as the generic events reads return it. */
  const readEvents = async (reader: Reader) => {
    const listed = await ws[reader].knowledge.read({ semantic_type: 'change', limit: 100 } as never);
    const ids = await getTestDb()`
      SELECT id FROM events WHERE organization_id = ${ws.org.id} AND semantic_type = 'change'
    `;
    const byId = await ws[reader].knowledge.read({ content_ids: ids.map((row) => Number(row.id)) } as never);
    const queried = await querySql(
      { sql: "SELECT title, metadata, payload_data FROM events WHERE semantic_type = 'change'" } as never, {} as never,
      {
        organizationId: ws.org.id, userId: ws.users[reader].id, memberRole: reader, isAuthenticated: true,
        tokenType: 'oauth', scopes: ['mcp:read', 'mcp:write', 'mcp:admin'],
      } as unknown as ToolContext
    ) as { rows: Array<Record<string, unknown>> };
    return { listed, byId, queried };
  };

  beforeAll(async () => {
    await cleanupTestDatabase();
    const sql = getTestDb();
    ws = await TestWorkspace.create({ name: 'Change History Org' });
    await createTestConnectorDefinition({
      key: 'test.mailbox', name: 'Mailbox', organization_id: ws.org.id,
      feeds_schema: { inbox: { key: 'inbox', name: 'Inbox', operations: ['sync'] } },
    } as never);
    for (const reader of ['owner', 'admin', 'member'] as const) {
      cookies[reader] = (await createTestSession(ws.users[reader].id)).cookieHeader;
    }
    // Deleting a connection writes a notice only when its feeds link a record.
    entityId = (await createTestEntity({ name: 'Mail project', organization_id: ws.org.id })).id;
    for (const [key, visibility] of [['shared', 'org'], ['secret', 'private']] as const) {
      const { connection } = (await ws.owner.connections.create({
        connector_key: 'test.mailbox', display_name: `${key} mailbox`, config: { folder: `${key}-folder` },
      } as never)) as { connection: { id: number; slug: string } };
      await ws.owner.connections.update({ connection_id: connection.id, visibility } as never);
      const { feed } = (await ws.owner.feeds.create({
        connection_id: connection.id, feed_key: 'inbox', display_name: `${key} feed`, entity_ids: [entityId],
      } as never)) as { feed: { id: number } };
      connections[key] = { id: Number(connection.id), slug: connection.slug, feedId: Number(feed.id) };
    }
    const posted = await post(`/api/${ws.org.slug}/deployments`, {
      cookie: cookies.owner,
      body: { apply_id: APPLY_ID, status: 'succeeded', counts: {} },
    });
    expect(posted.status).toBe(201);
    // The rows an apply run groups under its id.
    await sql`
      UPDATE events SET metadata = metadata || ${sql.json({ apply_id: APPLY_ID })}
      WHERE organization_id = ${ws.org.id} AND metadata->>'category' = 'config' AND metadata->>'op' = 'updated'
    `;
  });

  it('hides a private connection and its feed from other members, in lists and by id', async () => {
    for (const [kind, id] of [
      ['connection', connections.secret.id],
      ['feed', connections.secret.feedId],
    ] as const) {
      const rows = await changes('owner', kind, id);
      expect(rows.length).toBeGreaterThan(0);
      expect(await changes('admin', kind, id)).toHaveLength(rows.length);
      expect(await changes('member', kind, id)).toEqual([]);
      for (const row of rows) {
        expect((await read('admin', `/changes/${row.id}`)).status).toBe(200);
        expect((await read('member', `/changes/${row.id}`)).status).toBe(404);
      }
    }
    const feed = await read('member', '');
    expect(feed.text).not.toContain('secret');
    expect((await read('owner', '')).text).toContain('secret mailbox');
  });

  it('keeps shared connections, feeds and deployments readable by members', async () => {
    const [created] = (await changes('member', 'connection', connections.shared.id)).slice(-1);
    expect((await read('member', `/changes/${created.id}`)).text).toContain('shared-folder');
    expect(await changes('member', 'feed', connections.shared.feedId)).toHaveLength(1);
    expect((await read('member', '')).body.items.map((item: { type: string }) => item.type)).toContain('deployment');
  });

  it('applies the same rule inside a deployment', async () => {
    for (const reader of ['owner', 'admin'] as const) {
      const { body } = await read(reader, `/${APPLY_ID}`);
      expect(body.changes).toHaveLength(2);
    }
    const member = await read('member', `/${APPLY_ID}`);
    expect(member.body.changes.map((change: { resourceId: string }) => Number(change.resourceId))).toEqual([
      connections.shared.id,
    ]);
  });

  it('gives read_knowledge and query_sql the same history', async () => {
    for (const [name, result] of Object.entries(await readEvents('member'))) {
      expect(JSON.stringify(result), name).toContain('shared mailbox');
      expect(JSON.stringify(result), name).not.toContain('secret');
    }
    for (const [name, result] of Object.entries(await readEvents('admin'))) {
      expect(JSON.stringify(result), name).toContain('secret mailbox');
    }
  });

  it("follows the connection's creator, and still applies after deletion", async () => {
    // A member's own private connection stays visible to them.
    await getTestDb()`UPDATE connections SET created_by = ${ws.users.member.id} WHERE id = ${connections.secret.id}`;
    expect((await changes('member', 'connection', connections.secret.id)).length).toBeGreaterThan(0);
    expect((await changes('member', 'feed', connections.secret.feedId)).length).toBeGreaterThan(0);
    await getTestDb()`UPDATE connections SET created_by = ${ws.users.owner.id} WHERE id = ${connections.secret.id}`;

    for (const key of ['shared', 'secret'] as const) {
      await ws.owner.connections.delete({ connection_id: connections[key].id } as never);
    }
    expect((await changes('owner', 'connection', connections.secret.id)).length).toBeGreaterThan(0);
    expect(await changes('member', 'connection', connections.secret.id)).toEqual([]);
    expect(await changes('member', 'feed', connections.secret.feedId)).toEqual([]);
    expect((await changes('member', 'connection', connections.shared.id)).length).toBeGreaterThan(0);

    // The feed deletion notice, in the shape manage_feeds gives it.
    for (const key of ['shared', 'secret'] as const) {
      await createTestEvent({
        organization_id: ws.org.id, entity_id: entityId, semantic_type: 'change',
        title: `Feed deleted: ${key}`, content: `Feed "${key}" was deleted.`,
        metadata: { action: 'feed_deleted', feed_key: key, connection_id: connections[key].id },
      });
    }

    // Creating and deleting also write notices, shaped unlike the settings rows.
    const notices = async (reader: Reader) =>
      (await readEvents(reader)).queried.rows
        .map((row) => row.metadata as { action?: string; entity_type?: string; connection_id?: unknown; entity_id?: unknown })
        .filter((row) => row.action?.endsWith('_deleted') || row.entity_type === 'connection')
        .map((row) => `${row.action ?? 'lifecycle'} ${Number(row.connection_id ?? row.entity_id)}`)
        .sort();
    const written = (key: 'shared' | 'secret') => ['connection_deleted', 'feed_deleted', 'lifecycle', 'lifecycle']
      .map((kind) => `${kind} ${connections[key].id}`);
    await expect.poll(() => notices('admin')).toEqual([...written('shared'), ...written('secret')].sort());
    expect(await notices('member')).toEqual(written('shared'));
    expect(JSON.stringify(await readEvents('member'))).not.toContain('secret');
  });
});
