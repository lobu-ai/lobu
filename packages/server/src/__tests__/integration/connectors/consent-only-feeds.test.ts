/**
 * Consent-only connections — the by-construction "data stays local" guarantee.
 *
 * A managed connector's OAuth grant is held by a connection in a PUBLIC cloud
 * org. That cloud grant-holder must be CONSENT-ONLY: it exists solely to hold
 * the grant for delegation (the local instance fetches a short-lived token from
 * it via POST /oauth/connection-token), and it can NEVER have feeds — so the
 * cloud worker never syncs, so the data only ever lives on the local instance.
 *
 * This is enforced by construction, not convention: a connection whose
 * persisted `config.consent_only === true` rejects feed creation. These tests
 * pin that invariant:
 *   1. Creating a feed on a consent-only connection → rejected with a clear error.
 *   2. Creating a feed on a normal connection → still works (unchanged).
 * That such a connection still resolves an access token is covered by
 * connection-token.test.ts, whose seeded grant is consent-only.
 */

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../../../index';
import { manageConnections } from '../../../tools/admin/manage_connections';
import { manageFeeds } from '../../../tools/admin/manage_feeds';
import type { ToolContext } from '../../../tools/registry';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestConnectorDefinition,
  createTestOrganization,
  createTestUser,
  ownerToolContext as ctxFor,
} from '../../setup/test-fixtures';

const TEST_ENV = {
  ENVIRONMENT: 'test',
  DATABASE_URL: process.env.DATABASE_URL,
} as unknown as Env;

beforeAll(async () => {
  await initWorkspaceProvider();
});

describe('consent-only connections — feed creation is rejected by construction', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  it('rejects creating a feed on a consent-only connection with a clear error', async () => {
    const org = await createTestOrganization({ name: 'Consent Only Org' });
    const user = await createTestUser({ name: 'Consent Only User' });
    await addUserToOrganization(user.id, org.id, 'owner');
    const ctx = ctxFor(org.id, user.id);

    await createTestConnectorDefinition({
      key: 'demo.oauth',
      name: 'Demo OAuth',
      organization_id: org.id,
      auth_schema: {
        methods: [{ type: 'oauth', provider: 'demo', requiredScopes: ['read'] }],
      },
      feeds_schema: { items: {} },
    });

    const sql = getTestDb();
    // A consent-only connection: holds the grant for delegation, no feeds ever.
    const connRows = (await sql`
      INSERT INTO connections (
        organization_id, connector_key, slug, display_name, status, config, created_by,
        created_at, updated_at
      ) VALUES (
        ${org.id}, 'demo.oauth', 'demo-consent', 'Consent Only Connection', 'active',
        ${sql.json({ consent_only: true })}, ${user.id}, NOW(), NOW()
      )
      RETURNING id
    `) as unknown as Array<{ id: number }>;

    const res = await manageFeeds(
      {
        action: 'create_feed',
        connection_id: Number(connRows[0].id),
        feed_key: 'items',
        display_name: 'Should Not Exist',
      },
      TEST_ENV,
      ctx
    );

    expect('error' in res).toBe(true);
    if ('error' in res) {
      expect(res.error).toBe(
        'This connection is consent-only (holds an OAuth grant for delegation) and cannot have feeds.'
      );
    }

    // No feed row was created.
    const feedRows = await sql`
      SELECT id FROM feeds WHERE organization_id = ${org.id} AND connection_id = ${Number(connRows[0].id)}
    `;
    expect(feedRows).toHaveLength(0);
  });

  it('still allows creating a feed on a normal (non-consent-only) connection', async () => {
    const org = await createTestOrganization({ name: 'Normal Org' });
    const user = await createTestUser({ name: 'Normal User' });
    await addUserToOrganization(user.id, org.id, 'owner');
    const ctx = ctxFor(org.id, user.id);

    await createTestConnectorDefinition({
      key: 'demo.oauth',
      name: 'Demo OAuth',
      organization_id: org.id,
      auth_schema: {
        methods: [{ type: 'oauth', provider: 'demo', requiredScopes: ['read'] }],
      },
      feeds_schema: { items: {} },
    });

    const sql = getTestDb();
    // A normal connection: no consent_only flag (config carries an unrelated key).
    const connRows = (await sql`
      INSERT INTO connections (
        organization_id, connector_key, slug, display_name, status, config, created_by,
        created_at, updated_at
      ) VALUES (
        ${org.id}, 'demo.oauth', 'demo-normal', 'Normal Connection', 'active',
        ${sql.json({ some_setting: 'x' })}, ${user.id}, NOW(), NOW()
      )
      RETURNING id
    `) as unknown as Array<{ id: number }>;

    const res = await manageFeeds(
      {
        action: 'create_feed',
        connection_id: Number(connRows[0].id),
        feed_key: 'items',
        display_name: 'Normal Feed',
      },
      TEST_ENV,
      ctx
    );

    expect('error' in res).toBe(false);
    if ('feed' in res) {
      expect((res.feed as { status: string }).status).toBe('active');
    }

    const feedRows = await sql`
      SELECT id FROM feeds WHERE organization_id = ${org.id} AND connection_id = ${Number(connRows[0].id)} AND deleted_at IS NULL
    `;
    expect(feedRows).toHaveLength(1);
  });
});

describe('consent-only connections — making a connection consent-only is bidirectional', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  async function seedNormalConnection(orgName: string): Promise<{
    orgId: string;
    userId: string;
    ctx: ToolContext;
    connectionId: number;
  }> {
    const org = await createTestOrganization({ name: orgName });
    const user = await createTestUser({ name: `${orgName} User` });
    await addUserToOrganization(user.id, org.id, 'owner');
    const ctx = ctxFor(org.id, user.id);

    await createTestConnectorDefinition({
      key: 'demo.oauth',
      name: 'Demo OAuth',
      organization_id: org.id,
      auth_schema: {
        methods: [{ type: 'oauth', provider: 'demo', requiredScopes: ['read'] }],
      },
      feeds_schema: { items: {} },
    });

    const sql = getTestDb();
    const connRows = (await sql`
      INSERT INTO connections (
        organization_id, connector_key, slug, display_name, status, config, created_by,
        created_at, updated_at
      ) VALUES (
        ${org.id}, 'demo.oauth', ${`demo-${org.id}`}, 'Demo Connection', 'active',
        ${sql.json({})}, ${user.id}, NOW(), NOW()
      )
      RETURNING id
    `) as unknown as Array<{ id: number }>;
    return { orgId: org.id, userId: user.id, ctx, connectionId: Number(connRows[0].id) };
  }

  it('rejects making a connection that HAS a feed consent-only; the feed stays untouched', async () => {
    const { orgId, ctx, connectionId } = await seedNormalConnection('Has Feed Org');

    // Give the connection an active feed.
    const feedRes = await manageFeeds(
      { action: 'create_feed', connection_id: connectionId, feed_key: 'items', display_name: 'A Feed' },
      TEST_ENV,
      ctx
    );
    expect('error' in feedRes).toBe(false);

    // Attempt to flip it to consent-only → must be rejected.
    const updateRes = await manageConnections(
      { action: 'update', connection_id: connectionId, config: { consent_only: true } },
      TEST_ENV,
      ctx
    );
    expect('error' in updateRes).toBe(true);
    if ('error' in updateRes) {
      expect(updateRes.error).toBe(
        'This connection has feeds; a consent-only connection cannot have feeds. Remove its feeds first.'
      );
    }

    const sql = getTestDb();
    // The connection was NOT flipped to consent_only.
    const connRows = await sql`
      SELECT config FROM connections WHERE id = ${connectionId} AND organization_id = ${orgId}
    `;
    expect((connRows[0] as { config: Record<string, unknown> | null }).config?.consent_only).not.toBe(
      true
    );
    // The feed is untouched (still present + active).
    const feedRows = await sql`
      SELECT status FROM feeds WHERE connection_id = ${connectionId} AND deleted_at IS NULL
    `;
    expect(feedRows).toHaveLength(1);
    expect((feedRows[0] as { status: string }).status).toBe('active');
  });

  it('allows making a connection with NO feeds consent-only', async () => {
    const { orgId, ctx, connectionId } = await seedNormalConnection('No Feed Org');

    const updateRes = await manageConnections(
      { action: 'update', connection_id: connectionId, config: { consent_only: true } },
      TEST_ENV,
      ctx
    );
    expect('error' in updateRes).toBe(false);

    const sql = getTestDb();
    const connRows = await sql`
      SELECT config FROM connections WHERE id = ${connectionId} AND organization_id = ${orgId}
    `;
    expect((connRows[0] as { config: Record<string, unknown> | null }).config?.consent_only).toBe(true);

    // And now feed creation on it is rejected too (the other direction).
    const feedRes = await manageFeeds(
      { action: 'create_feed', connection_id: connectionId, feed_key: 'items', display_name: 'Nope' },
      TEST_ENV,
      ctx
    );
    expect('error' in feedRes).toBe(true);
    if ('error' in feedRes) {
      expect(feedRes.error).toBe(
        'This connection is consent-only (holds an OAuth grant for delegation) and cannot have feeds.'
      );
    }
  });
});
