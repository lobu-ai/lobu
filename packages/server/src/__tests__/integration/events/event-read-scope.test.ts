/**
 * The one event read rule (`authz/event-read-scope`): each kind of row a caller
 * may not read is hidden, by the positional and the literal form alike, and
 * saving a reply to or a replacement of such a row fails like a missing id.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { entityReadRestrictions } from '../../../authz/entity-read-policy';
import {
  anonymousEventReadScope,
  type EventReadScope,
  eventReadScopeFromToolContext,
  eventReadSql,
  eventReadSqlLiteral,
} from '../../../authz/event-read-scope';
import { pgBigintArray } from '../../../db/client';
import type { Env } from '../../../index';
import { type AuthContext, executeTool, toToolContext } from '../../../tools/execute';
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
  createTestUser,
  denyAgentRecordRead,
  grantTestResource,
  seedSystemEntityTypes,
} from '../../setup/test-fixtures';

const NOT_READABLE = /not found or is not readable/;

describe('event read scope', () => {
  let orgId: string;
  let otherOrgId: string;
  let ownerId: string;
  let memberId: string;
  let agentId: string;
  /** Event ids by the rule that hides them. */
  const events: Record<string, number> = {};

  const ctx = (
    userId: string | null,
    memberRole: string | null,
    extra: Partial<AuthContext> = {}
  ): AuthContext => ({
    organizationId: orgId,
    tokenOrganizationId: orgId,
    userId,
    memberRole,
    agentId: null,
    requestedAgentId: null,
    isAuthenticated: userId !== null,
    clientId: null,
    scopes: userId === null ? ['*'] : ['mcp:read', 'mcp:write'],
    tokenType: userId === null ? 'anonymous' : 'oauth',
    requestUrl: 'http://localhost/',
    baseUrl: 'http://localhost',
    scopedToOrg: true,
    allowCrossOrg: false,
    grantedOrganizationIds: null,
    directSearchFederation: false,
    ...extra,
  });
  const owner = () => ctx(ownerId, 'owner');
  const member = () => ctx(memberId, 'member');
  const agent = () => ctx(memberId, 'member', { agentId });
  const visitor = () => ctx(null, null);
  const scopeOf = (caller: AuthContext) =>
    eventReadScopeFromToolContext(getTestDb(), toToolContext(caller));

  beforeAll(async () => {
    await initWorkspaceProvider();
    await cleanupTestDatabase();
    await seedSystemEntityTypes();
    const sql = getTestDb();

    const org = await createTestOrganization({ name: 'Read Scope Org', visibility: 'public' });
    orgId = org.id;
    otherOrgId = (await createTestOrganization({ name: 'Other Scope Org', visibility: 'public' })).id;
    await ensureMemberEntityType(orgId);
    ownerId = (await createTestUser({ email: 'scope-owner@test.example.com' })).id;
    memberId = (await createTestUser({ email: 'scope-member@test.example.com' })).id;
    await addUserToOrganization(ownerId, orgId, 'owner');
    await addUserToOrganization(memberId, orgId, 'member');
    agentId = (
      await createTestAgent({ organizationId: orgId, ownerUserId: ownerId, agentId: 'scope-agent' })
    ).agentId;

    const entity = (name: string, entityType: string) =>
      createTestEntity({ name, entity_type: entityType, organization_id: orgId, created_by: ownerId });
    const open = await entity('Open account', 'account');
    const secret = await entity('Secret account', 'secret');
    const resource = await entity('Restricted repository', '$resource');
    await denyAgentRecordRead(orgId, agentId, 'secret');
    // Names no agent: binds every caller classified as one.
    await denyAgentRecordRead(orgId, null, 'sealed');

    // The member, and only the member, holds the restricted resource.
    await grantTestResource({ organizationId: orgId, userId: memberId, resourceId: resource.id });

    const connection = (visibility: 'org' | 'private') =>
      createTestConnection({
        organization_id: orgId, connector_key: 'test.mailbox', created_by: memberId, visibility,
        createDefaultFeed: false,
      });
    const shared = await connection('org');
    const own = await connection('private');
    const removed = await connection('org');
    await sql`UPDATE connections SET deleted_at = NOW() WHERE id = ${removed.id}`;

    const add = async (key: string, options: Partial<Parameters<typeof createTestEvent>[0]>) => {
      const event = await createTestEvent({
        organization_id: orgId, content: `${key} body`, title: key, origin_id: `scope-${key}`, ...options,
      });
      await sql`UPDATE events SET source_url = ${`https://source.example/${key}`} WHERE id = ${event.id}`;
      events[key] = Number(event.id);
    };
    await add('open', { entity_id: open.id, connection_id: shared.id });
    await add('privateConnection', { connection_id: own.id });
    await add('restrictedResource', { entity_id: resource.id });
    await add('deletedConnection', { connection_id: removed.id });
    await add('blockedRecord', { entity_id: secret.id });
    await add('workspaceAudit', { semantic_type: 'change', metadata: { _lobu_workspace_audit: true } });
    await add('trail', { semantic_type: 'change' });
    await add('otherOrganization', { organization_id: otherOrgId });
  });

  /** Keys readable under `read`; both SQL forms must select the same rows. */
  async function readable(read: EventReadScope): Promise<string[]> {
    const sql = getTestDb();
    const ids = pgBigintArray(Object.values(events));
    // Two bound values come first, so the fragment has to number on from there.
    const params: unknown[] = [ids, 'scope-%'];
    const fragment = eventReadSql(read, 'ev', params);
    const positional = await sql.unsafe<{ id: number }[]>(
      `SELECT ev.id FROM events ev
       WHERE ev.id = ANY($1::bigint[]) AND ev.origin_id LIKE $2 ${fragment} ORDER BY ev.id`,
      params as never[]
    );
    const literal = await sql<{ id: number }[]>`
      SELECT ev.id FROM events ev
      WHERE ev.id = ANY(${ids}::bigint[]) ${sql.unsafe(eventReadSqlLiteral(read, 'ev'))}
        AND ev.origin_id LIKE ${'scope-%'} ORDER BY ev.id
    `;
    const names = (rows: ArrayLike<{ id: number }>) => {
      const found = new Set(Array.from(rows, (row) => Number(row.id)));
      return Object.keys(events).filter((key) => found.has(events[key]));
    };
    expect(names(literal)).toEqual(names(positional));
    return names(positional);
  }

  it('hides each kind of row from the callers it does not belong to, in both forms', async () => {
    expect({
      owner: await readable(await scopeOf(owner())),
      member: await readable(await scopeOf(member())),
      agent: await readable(await scopeOf(agent())),
      visitor: await readable(await scopeOf(visitor())),
      anonymous: await readable(anonymousEventReadScope(orgId)),
    }).toEqual({
      owner: ['open', 'blockedRecord', 'workspaceAudit', 'trail'],
      member: ['open', 'privateConnection', 'restrictedResource', 'blockedRecord', 'trail'],
      agent: ['open', 'privateConnection', 'restrictedResource', 'trail'],
      visitor: ['open', 'blockedRecord'],
      anonymous: ['open', 'blockedRecord'],
    });
  });

  it('keeps quotes and placeholder-like text inside the inlined values', async () => {
    const read = await scopeOf(agent());
    const awkward = "it's $1 or $2";
    const scoped: EventReadScope = {
      ...read,
      scope: { ...read.scope, principal: awkward },
      restrictions: [...read.restrictions, { entity_type_slug: awkward, entity_id: null }],
    };
    expect(eventReadSqlLiteral(scoped, 'ev')).toContain("'it''s $1 or $2'");
    expect(await readable(scoped)).toEqual(['open', 'trail']);
  });

  it('loads agent read blocks for an agent only, never for a signed-out visitor', async () => {
    const sql = getTestDb();
    const slugs = (restrictions: EventReadScope['restrictions']) =>
      restrictions.map((row) => row.entity_type_slug).sort();
    expect(slugs((await scopeOf(agent())).restrictions)).toEqual(['sealed', 'secret']);
    expect(slugs((await scopeOf(member())).restrictions)).toEqual([]);
    // Resolved directly, a visitor is classified as an agent and would be blocked.
    expect(slugs(await entityReadRestrictions(sql, toToolContext(visitor())))).toEqual(['sealed']);
    expect(await scopeOf(visitor())).toMatchObject({
      restrictions: [], excludeWorkspaceAudit: true, excludeOperationalTrail: true,
    });
  });

  describe('save_memory', () => {
    const save = (args: Record<string, unknown>, caller: AuthContext) =>
      executeTool('save_memory', { content: 'Follow-up', ...args }, {} as Env, caller) as Promise<{
        id: number;
        source_url: string | null;
      }>;
    const savedCount = async () =>
      Number((await getTestDb()`
        SELECT COUNT(*)::int AS n FROM events
        WHERE organization_id = ${orgId} AND payload_text = 'Follow-up'
      `)[0].n);

    it.each([
      ['an agent, for a record it is blocked from', 'blockedRecord', agent],
      ['a member, for a workspace audit row', 'workspaceAudit', member],
      ['an owner, for a private connection', 'privateConnection', owner],
    ] as const)('refuses a reply to or replacement of an unreadable event: %s', async (_name, key, caller) => {
      const before = await savedCount();
      await expect(save({ parent_event_id: events[key] }, caller())).rejects.toThrow(NOT_READABLE);
      await expect(save({ supersedes_event_id: events[key] }, caller())).rejects.toThrow(NOT_READABLE);
      expect(await savedCount()).toBe(before);
      const [target] = await getTestDb()`SELECT superseded_by FROM events WHERE id = ${events[key]}`;
      expect(target.superseded_by).toBeNull();
    });

    it('still lets callers reply to and replace what they can read', async () => {
      for (const [key, caller] of [
        ['open', agent],
        ['blockedRecord', member],
        ['workspaceAudit', owner],
        ['privateConnection', member],
        ['trail', member],
      ] as const) {
        const reply = await save({ parent_event_id: events[key] }, caller());
        expect(reply.source_url).toBe(`https://source.example/${key}`);
        await expect(save({ supersedes_event_id: reply.id }, caller())).resolves.toMatchObject({
          id: expect.any(Number),
        });
      }
    });

    it('replays an agent save even when it is since blocked from the record it linked', async () => {
      await createTestEntity({
        name: 'Archived account', entity_type: 'archived', organization_id: orgId, created_by: ownerId,
      });
      const args = { idempotency_key: 'scope-replay', entity_ids: [{ name: 'Archived account' }] };
      const first = await save(args, agent());
      await denyAgentRecordRead(orgId, agentId, 'archived');
      await expect(save({ parent_event_id: first.id }, agent())).rejects.toThrow(NOT_READABLE);
      await expect(save(args, agent())).resolves.toMatchObject({ id: first.id });
    });
  });
});
