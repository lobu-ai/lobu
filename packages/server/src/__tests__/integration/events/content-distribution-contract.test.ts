/**
 * Compact content-distribution contracts.
 *
 * High-value coverage retained from the deleted timeline suites: entity-scoped
 * distribution must include legacy entity_ids matches, metadata identity-link
 * matches, and undated rows via created_at fallback without leaking unrelated
 * entities/identities.
 *
 * Its counts, and the public connector page's feed totals, cover only events
 * the caller may read.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestAccessToken,
  createTestConnection,
  createTestConnectorDefinition,
  createTestEntity,
  createTestEvent,
  createTestOAuthClient,
  createTestOrganization,
  createTestUser,
  seedSystemEntityTypes,
} from '../../setup/test-fixtures';
import { get } from '../../setup/test-helpers';
import { REDACTED_SENTINEL } from '../../../utils/connection-config-redaction';

describe('content-distribution contract', () => {
  let orgSlug: string;
  let orgId: string;
  let token: string;
  let entityId: number;

  beforeAll(async () => {
    await cleanupTestDatabase();
    const sql = getTestDb();

    const org = await createTestOrganization({ name: 'Distribution Contract Org' });
    orgSlug = org.slug;
    orgId = org.id;

    const user = await createTestUser({ email: 'distribution-contract@test.example.com' });
    await addUserToOrganization(user.id, org.id, 'owner');
    const oauthClient = await createTestOAuthClient();
    token = (await createTestAccessToken(user.id, org.id, oauthClient.client_id)).token;

    const entity = await createTestEntity({ name: 'Alice', organization_id: org.id });
    const otherEntity = await createTestEntity({ name: 'Bob', organization_id: org.id });
    entityId = entity.id;

    await createTestConnectorDefinition({
      key: 'distribution-contract-connector',
      name: 'Distribution Contract Connector',
      organization_id: org.id,
    });
    const connection = await createTestConnection({
      organization_id: org.id,
      connector_key: 'distribution-contract-connector',
      entity_ids: [entity.id],
    });

    await sql`
      INSERT INTO entity_identities (organization_id, entity_id, namespace, identifier)
      VALUES (${org.id}, ${entity.id}, 'email', 'alice@example.com')
    `;

    // Legacy attribution: entity_ids contains Alice, but occurred_at is NULL;
    // the endpoint should fall back to created_at for bucketing.
    const undated = await createTestEvent({
      entity_id: entity.id,
      connection_id: connection.id,
      content: 'Undated Alice event.',
      occurred_at: new Date('2025-06-01T10:00:00Z'),
      organization_id: org.id,
    });
    await sql`
      UPDATE events
      SET occurred_at = NULL, created_at = ${new Date('2025-06-01T10:00:00Z')}
      WHERE id = ${undated.id}
    `;

    // Identity attribution: entity_ids is empty, but metadata.email matches a
    // live entity_identities row for Alice.
    await createTestEvent({
      entity_ids: [],
      connection_id: connection.id,
      content: 'Identity-linked Alice event.',
      occurred_at: new Date('2025-06-02T10:00:00Z'),
      organization_id: org.id,
      metadata: { email: 'alice@example.com' },
    });

    await createTestEvent({
      entity_ids: [],
      connection_id: connection.id,
      content: 'Unrelated email event.',
      occurred_at: new Date('2025-06-03T10:00:00Z'),
      organization_id: org.id,
      metadata: { email: 'carol@example.com' },
    });
    await createTestEvent({
      entity_id: otherEntity.id,
      connection_id: connection.id,
      content: 'Bob event, not Alice.',
      occurred_at: new Date('2025-06-04T10:00:00Z'),
      organization_id: org.id,
    });
  });

  async function distributionByDate() {
    const response = await get(`/api/${orgSlug}/entities/${entityId}/content-distribution`, {
      token,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      distribution: Array<{ date: string; count: number }>;
    };
    return Object.fromEntries(body.distribution.map((row) => [row.date, row.count]));
  }

  it('counts entity_ids matches, identity-link matches, and created_at fallback only', async () => {
    const byDate = await distributionByDate();

    expect(byDate['2025-06-01']).toBe(1);
    expect(byDate['2025-06-02']).toBe(1);
    expect(byDate['2025-06-03']).toBeUndefined();
    expect(byDate['2025-06-04']).toBeUndefined();
    expect(Object.values(byDate).reduce((sum, count) => sum + count, 0)).toBe(2);
  });

  it('does not match events through soft-deleted identity links', async () => {
    const sql = getTestDb();
    await sql`
      UPDATE entity_identities
      SET deleted_at = NOW()
      WHERE organization_id = ${orgId}
        AND entity_id = ${entityId}
        AND namespace = 'email'
        AND identifier = 'alice@example.com'
    `;

    const byDate = await distributionByDate();
    expect(byDate['2025-06-01']).toBe(1);
    expect(byDate['2025-06-02']).toBeUndefined();
    expect(Object.values(byDate).reduce((sum, count) => sum + count, 0)).toBe(1);
  });
});

describe('event counts and the read rule', () => {
  const connector = 'readable-count-connector';
  let org: Awaited<ReturnType<typeof createTestOrganization>>;

  beforeAll(async () => {
    await cleanupTestDatabase();
    await seedSystemEntityTypes();
    org = await createTestOrganization({ name: 'Readable Count Org', visibility: 'public' });
    await createTestConnectorDefinition({ key: connector, name: 'Readable Count', organization_id: org.id });
  });

  it("content-distribution does not count another member's private connection", async () => {
    const oauthClient = await createTestOAuthClient();
    const user = async (role: string) => {
      const { id } = await createTestUser({ email: `readable-count-${role}@test.example.com` });
      await addUserToOrganization(id, org.id, role);
      return { id, token: (await createTestAccessToken(id, org.id, oauthClient.client_id)).token };
    };
    const holder = await user('member');
    const owner = await user('owner');
    const entity = await createTestEntity({ name: 'Counted', organization_id: org.id });
    const connection = async (visibility: 'org' | 'private') => {
      const { id } = await createTestConnection({
        organization_id: org.id, connector_key: connector, created_by: holder.id, visibility,
      });
      await createTestEvent({
        entity_id: entity.id, connection_id: id, organization_id: org.id, content: `${visibility} event`,
      });
      return id;
    };
    await connection('org');
    const privateId = await connection('private');

    const count = async (token: string, query = '') => {
      const response = await get(`/api/${org.slug}/entities/${entity.id}/content-distribution${query}`, { token });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { distribution: Array<{ count: number }> };
      return body.distribution.reduce((sum, row) => sum + row.count, 0);
    };
    const onlyPrivate = `?group_by_platform=true&connection_ids=${privateId}`;
    expect([await count(holder.token), await count(holder.token, onlyPrivate)]).toEqual([2, 1]);
    expect([await count(owner.token), await count(owner.token, onlyPrivate)]).toEqual([1, 0]);
  });

  it('the public connector page does not count events of a restricted resource', async () => {
    const key = 'public-count-connector';
    await createTestConnectorDefinition({ key, name: 'Public Count', organization_id: org.id });
    const connection = await createTestConnection({ organization_id: org.id, connector_key: key });
    const resource = await createTestEntity({
      name: 'Restricted repository', entity_type: '$resource', organization_id: org.id,
    });
    for (const entity_ids of [[], [resource.id]]) {
      await createTestEvent({
        entity_ids, connection_id: connection.id, feed_key: 'default', organization_id: org.id, content: 'Synced event',
      });
    }

    const response = await get(`/api/${org.slug}/public/connectors/${key}`);
    expect(response.status).toBe(200);
    const { feeds } = (await response.json()) as { feeds: Array<{ event_count: number }> };
    expect(feeds.map((feed) => feed.event_count)).toEqual([1]);
  });

  it('the public connector pages mask secrets that people typed into a config', async () => {
    const key = 'public-secret-connector';
    await createTestConnectorDefinition({
      key, name: 'Public Secret', organization_id: org.id,
      feeds_schema: {
        default: { configSchema: { type: 'object', properties: { pin: { type: 'string', format: 'password' } } } },
      },
    });
    const connection = await createTestConnection({ organization_id: org.id, connector_key: key });
    await getTestDb()`
      UPDATE feeds
      SET config = ${getTestDb().json({ pin: 'declared-secret', api_key: 'named-secret', topic: 'news' })}
      WHERE connection_id = ${connection.id}
    `;
    const defaults = { passcode: 'default-secret', region: 'eu' };
    await getTestDb()`
      UPDATE connector_definitions
      SET default_connection_config = ${getTestDb().json(defaults)},
          options_schema = ${getTestDb().json({ properties: { passcode: { format: 'password' } } })},
          mcp_config = ${getTestDb().json({ upstream_url: 'https://mcp.example.com/?key=route-secret' })}
      WHERE organization_id = ${org.id} AND key = ${key}
    `;
    const maskedDefaults = { passcode: REDACTED_SENTINEL, region: 'eu' };

    const page = await get(`/api/${org.slug}/public/connectors/${key}`);
    expect(page.status).toBe(200);
    const detail = (await page.json()) as {
      connector: Record<string, unknown>;
      feeds: Array<{ config: Record<string, unknown> }>;
    };
    expect(detail.feeds.map((feed) => feed.config)).toEqual([
      { pin: REDACTED_SENTINEL, api_key: REDACTED_SENTINEL, topic: 'news' },
    ]);
    expect(detail.connector).toMatchObject({ default_connection_config: maskedDefaults, mcp_config: null });

    type Installed = { installed: { connectors: { items: Array<{ id: string; detail: Record<string, unknown> }> } } };
    const listedDefaults = async (path: string, token?: string) => {
      const response = await get(path, token ? { token } : {});
      expect(response.status).toBe(200);
      const { installed } = (await response.json()) as Installed;
      return installed.connectors.items.find((item) => item.id === key)?.detail.default_connection_config;
    };
    expect(await listedDefaults(`/api/${org.slug}/public/connectors`)).toEqual(maskedDefaults);

    // A member's connection form is prefilled from the real defaults.
    const member = await createTestUser({ email: 'public-secret-member@test.example.com' });
    await addUserToOrganization(member.id, org.id, 'owner');
    const client = await createTestOAuthClient();
    const { token: memberToken } = await createTestAccessToken(member.id, org.id, client.client_id);
    expect(await listedDefaults(`/api/${org.slug}/installed?kinds=connectors`, memberToken)).toEqual(defaults);
  });
});
