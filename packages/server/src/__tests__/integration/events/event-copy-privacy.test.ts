/**
 * An action taken on an event emits a second event that repeats its title and
 * data. Only a reader of the source may act on it, and the emitted event stays
 * as private as the source's connection.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { insertEvent } from '../../../utils/insert-event';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  createTestConnection,
  createTestConnectorDefinition,
  createTestEntity,
  createTestSession,
} from '../../setup/test-fixtures';
import { post } from '../../setup/test-helpers';
import { type TestApiClient, type TestWorkspaceRole, TestWorkspace } from '../../setup/test-mcp-client';

describe('event actions over REST on private connections', () => {
  let ws: TestWorkspace;
  let recordId: number;
  let privateId: number;
  let sharedId: number;
  const cookies = {} as Record<TestWorkspaceRole, string>;

  beforeAll(async () => {
    await cleanupTestDatabase();
    await initWorkspaceProvider();
    ws = await TestWorkspace.create({ name: 'Event Copy Org', visibility: 'public' });
    const orgId = ws.org.id;
    for (const role of ['owner', 'admin', 'member'] as const) {
      cookies[role] = (await createTestSession(ws.users[role].id)).cookieHeader;
    }
    recordId = (await createTestEntity({
      name: 'Synthetic offer', entity_type: 'offer', organization_id: orgId, created_by: ws.users.owner.id,
    })).id;
    const sql = getTestDb();
    await sql`
      UPDATE entity_types SET event_kinds = ${sql.json({
        offer_opened: {
          jsonTemplate: { type: 'button', props: { label: 'Accept', value: 'yes', onClick: '@accept' } },
          interactions: { accept: { emits: 'offer_accepted' } },
        },
        offer_accepted: { description: 'A verified acceptance' },
      })}
      WHERE organization_id = ${orgId} AND slug = 'offer'
    `;
    await createTestConnectorDefinition({ key: 'test.mailbox', name: 'Mailbox', organization_id: orgId });
    const connection = (visibility: 'private' | 'org') => createTestConnection({
      organization_id: orgId, connector_key: 'test.mailbox', created_by: ws.users.admin.id, visibility,
      createDefaultFeed: false,
    });
    privateId = (await connection('private')).id;
    sharedId = (await connection('org')).id;
  });

  async function offer(connectionId: number | null, name: string): Promise<number> {
    const event = await insertEvent({
      entityIds: [recordId], organizationId: ws.org.id, connectionId, originId: name, title: name,
      payloadType: 'empty', semanticType: 'offer_opened', payloadData: { terms: `${name} terms` },
    });
    return Number(event.id);
  }

  async function accept(role: TestWorkspaceRole, eventId: number, interactionId: string, action = 'accept') {
    const response = await post(`/api/${ws.org.slug}/events/${eventId}/actions/${action}`, {
      cookie: cookies[role],
      body: { value: 'yes', interaction_id: interactionId },
    });
    return { status: response.status, body: await response.json() };
  }

  async function read(client: TestApiClient, id: number) {
    return (await client.knowledge.read({ content_ids: [id] })).content;
  }

  it('answers for an unreadable event exactly as for a missing one, and writes nothing', async () => {
    const hidden = await offer(privateId, 'Hidden offer');
    const missing = await accept('member', 999_999_999, 'hidden-missing');
    expect(missing.status).toBe(404);
    // The workspace owner is no more a reader of someone's private connection.
    for (const role of ['member', 'owner'] as const) {
      expect(await accept(role, hidden, `hidden-${role}`)).toEqual(missing);
      // An action the kind never declared must not answer differently either.
      expect(await accept(role, hidden, `hidden-undeclared-${role}`, 'decline')).toEqual(missing);
    }
    const emitted = await getTestDb()`
      SELECT id FROM events WHERE organization_id = ${ws.org.id} AND semantic_type = 'offer_accepted'
        AND (metadata->'interaction'->>'source_event_id')::bigint = ${hidden}
    `;
    expect(emitted).toHaveLength(0);
  });

  it("keeps the event emitted from a private connection's event with that connection's creator", async () => {
    const source = await offer(privateId, 'Private offer');
    const accepted = await accept('admin', source, 'private-accept');
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(await accept('admin', source, 'private-accept')).toEqual({
      status: 200, body: { ...accepted.body, created: false },
    });
    const [own] = await read(ws.admin, accepted.body.event_id);
    expect(own).toMatchObject({ title: 'Private offer: accept', metadata: { terms: 'Private offer terms' } });
    expect(await read(ws.owner, accepted.body.event_id)).toEqual([]);
    expect(await read(ws.member, accepted.body.event_id)).toEqual([]);
    expect(await read(ws.asAnonymous(), accepted.body.event_id)).toEqual([]);
  });

  it('leaves shared and connectionless events open to every member', async () => {
    for (const [connectionId, name] of [[sharedId, 'Shared offer'], [null, 'Workspace offer']] as const) {
      const accepted = await accept('member', await offer(connectionId, name), `open-${connectionId}`);
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
      expect(await read(ws.owner, accepted.body.event_id)).toHaveLength(1);
      expect(await read(ws.member, accepted.body.event_id)).toHaveLength(1);
    }
  });
});
