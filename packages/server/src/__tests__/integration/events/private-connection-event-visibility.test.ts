/**
 * An event from a private connection is readable by the connection's owner
 * only, on every surface that lists workspace events: the resolve_path
 * bootstrap (workspace and record pages), the public pages built from it, and
 * Slack App Home. Classification totals never count another workspace's events.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { resolveSlackHomeContext } from '../../../gateway/connections/chat-instance-manager';
import type { Env } from '../../../index';
import { buildPublicPageModel } from '../../../public-pages';
import { getContent } from '../../../tools/get_content';
import type { ToolContext } from '../../../tools/registry';
import { resolvePath } from '../../../tools/resolve_path';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestAgent,
  createTestConnection,
  createTestConnectorDefinition,
  createTestEntity,
  createTestEvent,
  createTestOrganization,
  createTestUser,
  seedSystemEntityTypes,
} from '../../setup/test-fixtures';

const PRIVATE_TITLE = 'Private offer letter';
const PRIVATE_BODY = 'Confidential salary terms';
const PRIVATE_CONNECTION = 'Alice private mailbox';

describe('private connection events', () => {
  let org: Awaited<ReturnType<typeof createTestOrganization>>;
  let alice: Awaited<ReturnType<typeof createTestUser>>;
  let bob: Awaited<ReturnType<typeof createTestUser>>;
  let outsider: Awaited<ReturnType<typeof createTestUser>>;
  let recordId: number;
  let recordPath: string;
  let sharedId: number;
  let privateId: number;

  const ctxFor = (userId: string | null, memberRole: 'owner' | 'member' | null): ToolContext =>
    ({
      organizationId: org.id,
      userId,
      memberRole,
      isAuthenticated: userId !== null,
      tokenType: userId === null ? 'anonymous' : 'oauth',
      scopedToOrg: true,
      allowCrossOrg: false,
      scopes: userId === null ? undefined : ['mcp:read'],
    }) as ToolContext;

  const otherReaders = [
    ['a workspace owner', () => ctxFor(bob.id, 'owner')],
    ['a workspace member', () => ctxFor(bob.id, 'member')],
    ['a signed-in non-member', () => ctxFor(outsider.id, null)],
    ['an anonymous reader', () => ctxFor(null, null)],
  ] as const;

  async function seedFeed(connectionId: number, feedKey: string): Promise<number> {
    const [feed] = await getTestDb()<{ id: number }[]>`
      INSERT INTO feeds (organization_id, connection_id, feed_key, status, entity_ids)
      VALUES (${org.id}, ${connectionId}, ${feedKey}, 'active', ${`{${recordId}}`}::bigint[])
      RETURNING id
    `;
    return Number(feed.id);
  }

  async function bootstrap(ctx: ToolContext, path: string) {
    const result = await resolvePath({ path, include_bootstrap: true } as never, {} as never, ctx);
    const boot = result.bootstrap!;
    return {
      ids: boot.recent_content.map((item) => item.id).sort((a, b) => a - b),
      total: boot.total_content,
      entityTotal: result.entity?.total_content,
      entityConnections: result.entity?.active_connections,
      workspaceConnections: result.counts.connections,
      feeds: boot.recent_feeds.map((feed) => [feed.connection_name, feed.event_count]),
      serialized: JSON.stringify(result),
    };
  }

  beforeAll(async () => {
    await initWorkspaceProvider();
    await cleanupTestDatabase();
    await seedSystemEntityTypes();

    org = await createTestOrganization({ name: 'Private Events Org', visibility: 'public' });
    alice = await createTestUser({ email: 'alice-private-events@example.com' });
    bob = await createTestUser({ email: 'bob-private-events@example.com' });
    outsider = await createTestUser({ email: 'outsider-private-events@example.com' });
    await addUserToOrganization(alice.id, org.id, 'member');
    await addUserToOrganization(bob.id, org.id, 'owner');
    for (const key of ['test.mailbox', 'test.calendar']) {
      await createTestConnectorDefinition({ key, name: key, organization_id: org.id });
    }

    const record = await createTestEntity({ name: 'Acme', organization_id: org.id });
    recordId = record.id;
    recordPath = `/${org.slug}/${record.entity_type}/acme`;
    const shared = await createTestConnection({
      organization_id: org.id,
      connector_key: 'test.mailbox',
      display_name: 'Shared mailbox',
      created_by: alice.id,
      visibility: 'org',
      createDefaultFeed: false,
      entity_ids: [record.id],
    });
    const own = await createTestConnection({
      organization_id: org.id,
      connector_key: 'test.calendar',
      display_name: PRIVATE_CONNECTION,
      created_by: alice.id,
      visibility: 'private',
      createDefaultFeed: false,
      entity_ids: [record.id],
    });
    const sharedFeed = await seedFeed(shared.id, 'shared-items');
    const ownFeed = await seedFeed(own.id, 'private-items');
    sharedId = Number(
      (
        await createTestEvent({
          organization_id: org.id,
          entity_id: record.id,
          connection_id: shared.id,
          feed_id: sharedFeed,
          title: 'Shared price list',
          content: 'Published price list',
        })
      ).id
    );
    privateId = Number(
      (
        await createTestEvent({
          organization_id: org.id,
          entity_id: record.id,
          connection_id: own.id,
          feed_id: ownFeed,
          title: PRIVATE_TITLE,
          content: PRIVATE_BODY,
        })
      ).id
    );
  });

  it('shows the owner their own private events on workspace and record pages', async () => {
    for (const path of [`/${org.slug}`, recordPath]) {
      const boot = await bootstrap(ctxFor(alice.id, 'member'), path);
      expect(boot.ids).toEqual([sharedId, privateId]);
      expect(boot.total).toBe(2);
      expect(boot.serialized).toContain(PRIVATE_CONNECTION);
      expect(boot.workspaceConnections).toBe(2);
      if (path === recordPath) expect(boot.entityConnections).toBe(2);
    }
  });

  it.each(otherReaders)('withholds them from %s', async (_, ctx) => {
    for (const path of [`/${org.slug}`, recordPath]) {
      const boot = await bootstrap(ctx(), path);
      expect(boot.ids).toEqual([sharedId]);
      expect(boot.total).toBe(1);
      // Owners manage every connection, so their count matches the connections list.
      expect(boot.workspaceConnections).toBe(ctx().memberRole === 'owner' ? 2 : 1);
      expect(boot.feeds).toEqual([['Shared mailbox', 1]]);
      if (path === recordPath) {
        expect(boot.entityTotal).toBe(1);
        expect(boot.entityConnections).toBe(1);
      }
      expect(boot.serialized).toContain('Shared mailbox');
      for (const secret of [PRIVATE_TITLE, PRIVATE_BODY, PRIVATE_CONNECTION]) {
        expect(boot.serialized).not.toContain(secret);
      }
    }
  });

  it('keeps them off the public workspace, type and record pages', async () => {
    const typePath = recordPath.split('/').slice(0, 3).join('/');
    for (const path of [`/${org.slug}`, typePath, recordPath]) {
      const model = await buildPublicPageModel(path, {} as Env, `https://app.example.test${path}`);
      expect(model?.status).toBe(200);
      const page = JSON.stringify(model);
      expect(page).toContain('Shared price list');
      for (const secret of [PRIVATE_TITLE, PRIVATE_BODY, PRIVATE_CONNECTION]) {
        expect(page).not.toContain(secret);
      }
    }
  });

  it('keeps them out of Slack App Home, which every linked Slack user sees', async () => {
    const home = await resolveSlackHomeContext(org.id);
    expect(home!.recent.map((item) => item.title)).toEqual(['Shared price list']);
    expect(home!.capturedToday).toBe(1);
  });

  it("does not count another workspace's classifications", async () => {
    const other = await createTestOrganization({ name: 'Other Private Org', visibility: 'private' });
    const sql = getTestDb();
    const classify = async (organizationId: string, eventId: number, slug: string) => {
      const [facet] = await sql<{ id: number }[]>`
        INSERT INTO classify_facet (organization_id, slug, name, attribute_key, status, created_by)
        VALUES (${organizationId}, ${slug}, ${slug}, ${slug}, 'active', ${alice.id})
        RETURNING id
      `;
      await sql`
        INSERT INTO event_classifications (event_id, classifier_id, "values", source, is_manual)
        VALUES (${eventId}, ${facet.id}, ARRAY['yes']::text[], 'user', true)
      `;
    };
    const foreign = await createTestEvent({ organization_id: other.id, content: 'Acquisition note' });
    await classify(other.id, Number(foreign.id), 'other-org-deal-stage');
    await classify(org.id, sharedId, 'topic');

    for (const [, ctx] of otherReaders) {
      const result = await getContent(
        { limit: 10, include_classification: 'summary' } as never,
        {} as never,
        ctx()
      );
      expect(result.classification_stats).toEqual({ topic: { yes: 1 } });
    }
  });

  it('binds an agent read block to agents, not to people or signed-out visitors', async () => {
    const sql = getTestDb();
    const [policy] = await sql<{ id: number }[]>`
      INSERT INTO write_approval_policies (organization_id, resource_class, principal_kind)
      VALUES (${org.id}, 'entity', 'agent')
      RETURNING id
    `;
    await sql`
      INSERT INTO write_policy_action_effects (policy_id, action, effect)
      VALUES (${policy.id}, 'read', 'deny')
    `;
    for (const [, ctx] of otherReaders) {
      const boot = await bootstrap(ctx(), `/${org.slug}`);
      expect(boot.ids).toEqual([sharedId]);
      expect(boot.total).toBe(1);
    }
    const agent = await createTestAgent({ organizationId: org.id, ownerUserId: alice.id });
    const boot = await bootstrap(
      { ...ctxFor(alice.id, 'member'), agentId: agent.agentId } as ToolContext,
      `/${org.slug}`
    );
    expect(boot.ids).toEqual([]);
    expect(boot.total).toBe(0);
    expect(boot.feeds.every(([, events]) => events === 0)).toBe(true);
  });
});
