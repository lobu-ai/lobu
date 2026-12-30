import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createSpan, initTracing, runInSpanContext, shutdownTracing, SpanKind } from '@lobu/core';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { connectRoutes } from '../../../connect/routes';
import { CredentialService } from '../../../auth/credentials';
import type { Env } from '../../../index';
import { buildConnectionsNamespace } from '../../../sandbox/namespaces/connections';
import { manageAuthProfiles } from '../../../tools/admin/manage_auth_profiles';
import { CONNECTION_NOT_FOUND_ERROR } from '../../../tools/admin/helpers/connection-helpers';
import { manageConnections } from '../../../tools/admin/manage_connections';
// Through the registry, not tools/sdk_run: loading sdk_run first evaluates the
// registry mid-cycle under the shared (isolate:false) module graph, leaving
// run_sdk's handler undefined for later files.
import { getTool } from '../../../tools/registry';
import { createAuthProfile, updateAuthProfile } from '../../../utils/auth-profiles';
import { expireStaleConnectTokens } from '../../../utils/connect-tokens';
import { OAUTH_SCOPE_PAUSE_LAST_ERROR, syncOAuthConnectionsForAuthProfile } from '../../../utils/oauth-connection-state';
import { generateCodeChallenge } from '../../../utils/pkce';
import { initWorkspaceProvider } from '../../../workspace';
import { requestWorkspaceDeletion } from '../../../workspace/deletion';
import { listNotifications } from '../../../notifications/service';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import { addUserToOrganization, createTestConnection, createTestConnectorDefinition, createTestOrganization, createTestSession, createTestUser, seedOwnerContext } from '../../setup/test-fixtures';

const KEY = 'synthetic.oauth-recovery';
const BASE = 'account.read';
const OLD = 'items.read';
const EXTRA = 'items.write';
const originalFetch = globalThis.fetch;

async function seed() {
  const sql = getTestDb();
  const { org, user, ctx } = await seedOwnerContext({ orgName: 'Synthetic OAuth Recovery' });
  ctx.baseUrl = 'https://gateway.example/lobu';
  await createTestConnectorDefinition({
    key: KEY, name: 'Synthetic OAuth', organization_id: org.id,
    auth_schema: { methods: [{ type: 'oauth', provider: 'synthetic', requiredScopes: [BASE],
      optionalScopes: [OLD, EXTRA], clientIdKey: 'client_id', clientSecretKey: 'client_secret', authorizationUrl: 'https://provider.example/authorize',
      tokenUrl: 'https://provider.example/token', userinfoUrl: 'https://provider.example/userinfo' }] },
    feeds_schema: { items: { requiredScopes: [OLD] } },
  });
  const app = await createAuthProfile({ organizationId: org.id, connectorKey: KEY,
    displayName: 'Selected app', profileKind: 'oauth_app', provider: 'synthetic',
    authData: { client_id: 'synthetic-selected-client', client_secret: 'synthetic-selected-secret' },
    status: 'active', createdBy: user.id });
  const otherApp = await createAuthProfile({ organizationId: org.id, connectorKey: KEY,
    displayName: 'Other app', profileKind: 'oauth_app', provider: 'synthetic',
    authData: { client_id: 'synthetic-other-client', client_secret: 'synthetic-other-secret' },
    status: 'active', createdBy: user.id });
  await sql`UPDATE auth_profiles SET is_default_for_connector = true WHERE id = ${otherApp.id}`;
  const accountId = `synthetic-account-${org.id}`;
  await sql`INSERT INTO account (id, "accountId", "providerId", "userId", "accessToken", scope, "createdAt", "updatedAt")
    VALUES (${accountId}, ${`lobu-connector:${org.id}:${KEY}:original`}, 'synthetic', ${user.id}, 'synthetic-original-token', ${[BASE, OLD].join(' ')}, NOW(), NOW())`;
  const profile = await createAuthProfile({ organizationId: org.id, connectorKey: KEY,
    displayName: 'Synthetic account', profileKind: 'oauth_account', provider: 'synthetic',
    accountId, authData: { requested_scopes: [BASE, OLD], granted_scopes: [BASE, OLD] },
    status: 'active', createdBy: user.id });
  const connection = await createTestConnection({ organization_id: org.id, connector_key: KEY,
    created_by: user.id, visibility: 'private', createDefaultFeed: false });
  await sql`UPDATE connections SET auth_profile_id = ${profile.id}, app_auth_profile_id = ${app.id}, account_id = ${accountId} WHERE id = ${connection.id}`;
  await sql`INSERT INTO feeds (organization_id, connection_id, feed_key, display_name, status, schedule, next_run_at)
    VALUES (${org.id}, ${connection.id}, 'items', 'Synthetic items', 'active', '0 * * * *', NOW() + INTERVAL '1 hour'),
      (${org.id}, ${connection.id}, 'paused-items', 'Operator paused', 'paused', NULL, NULL)`;
  const client = buildConnectionsNamespace(ctx, {} as Env);
  return { org, user, ctx, app, otherApp, profile, connection, client };
}

async function state(connectionId: number) {
  const sql = getTestDb();
  const [connection] = await sql`SELECT c.status, c.visibility, c.created_by, c.app_auth_profile_id, c.auth_profile_id, c.account_id, ap.auth_data, a."accessToken"
    FROM connections c JOIN auth_profiles ap ON ap.id = c.auth_profile_id
    JOIN account a ON a.id = c.account_id WHERE c.id = ${connectionId}`;
  const feeds = await sql`SELECT id, status, next_run_at FROM feeds WHERE connection_id = ${connectionId} ORDER BY id`;
  return { connection, feeds };
}

async function waitForBlockedQueries(table: 'account' | 'auth_profiles' | 'connect_tokens' | 'connections' | 'feeds', count: number): Promise<void> {
  const sql = getTestDb();
  for (let attempt = 0; attempt < 200; attempt++) {
    const rows = await sql`SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND state = 'active' AND wait_event_type = 'Lock'
        AND query ILIKE ${`%${table}%`}`;
    if (rows.length >= count) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Expected ${count} blocked ${table} queries`);
}

describe('OAuth reconnect preserves the existing connection until consent', () => {
  beforeAll(async () => { await cleanupTestDatabase(); await initWorkspaceProvider(); });
  afterEach(() => { globalThis.fetch = originalFetch; delete process.env.LOBU_MANAGED_AUTH_ORGS; });

  it.each(['owner', 'provider'] as const)('rejects a mismatched grant %s before creating or updating a profile', async (target) => {
    const s = await seed();
    const other = await createTestUser({ name: 'Synthetic grant owner' });
    const sql = getTestDb();
    const accountId = `synthetic-foreign-grant-${s.org.id}`;
    await sql`INSERT INTO account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
      VALUES (${accountId}, ${accountId}, ${target === 'provider' ? 'other-provider' : 'synthetic'},
        ${target === 'owner' ? other.id : s.user.id}, NOW(), NOW())`;
    const before = await state(s.connection.id);
    await expect(createAuthProfile({ organizationId: s.org.id, connectorKey: KEY,
      displayName: 'Rejected grant', profileKind: 'oauth_account', provider: 'synthetic',
      accountId, createdBy: s.user.id })).rejects.toThrow();
    await expect(updateAuthProfile({ organizationId: s.org.id, slug: s.profile.slug,
      accountId })).rejects.toThrow();
    expect(await sql`SELECT id FROM auth_profiles WHERE account_id = ${accountId}`).toHaveLength(0);
    expect(await state(s.connection.id)).toEqual(before);
  });

  it.each(['connection', 'profile', 'grant', 'provider', 'app', 'stale-account', 'deleted'] as const)(
    'does not release credentials from a legacy %s mismatch', async (target) => {
      const s = await seed();
      const other = await createTestUser({ name: 'Synthetic legacy owner' });
      const sql = getTestDb();
      const service = new CredentialService(sql);
      expect(await service.getConnectionTokens(s.connection.id, s.profile.account_id!)).toMatchObject({ accessToken: 'synthetic-original-token' });
      if (target === 'connection') await sql`UPDATE connections SET created_by = ${other.id} WHERE id = ${s.connection.id}`;
      if (target === 'profile') await sql`UPDATE auth_profiles SET created_by = ${other.id} WHERE id = ${s.profile.id}`;
      if (target === 'grant') await sql`UPDATE account SET "userId" = ${other.id} WHERE id = ${s.profile.account_id}`;
      if (target === 'provider') await sql`UPDATE auth_profiles SET provider = 'other-provider' WHERE id = ${s.profile.id}`;
      if (target === 'app') await sql`UPDATE auth_profiles SET auth_data = auth_data || ${sql.json({ app_auth_profile_id: s.otherApp.id })}::jsonb WHERE id = ${s.profile.id}`;
      if (target === 'stale-account') await sql`UPDATE connections SET auth_profile_id = NULL WHERE id = ${s.connection.id}`;
      if (target === 'deleted') await sql`UPDATE connections SET deleted_at = NOW() WHERE id = ${s.connection.id}`;
      expect(await service.getConnectionTokens(s.connection.id, s.profile.account_id!)).toBeNull();
    });

  it.each(['create', 'connect', 'reuse', 'update'] as const)('refuses a legacy foreign grant during %s', async (action) => {
    const s = await seed();
    const other = await createTestUser({ name: 'Synthetic legacy grant owner' });
    const sql = getTestDb();
    await sql`UPDATE account SET "userId" = ${other.id} WHERE id = ${s.profile.account_id}`;
    const own = await createTestConnection({ organization_id: s.org.id, connector_key: KEY,
      created_by: s.user.id, visibility: 'private', createDefaultFeed: false });
    const binding = { auth_profile_slug: s.profile.slug, app_auth_profile_slug: s.app.slug };
    const attempt = action === 'reuse'
      ? manageConnections({ action: 'connect', connector_key: KEY, ...binding }, {} as Env, s.ctx)
      : action === 'connect'
        ? manageConnections({ action: 'connect', connector_key: KEY, ...binding, slug: 'synthetic-additional-connection' }, {} as Env, s.ctx)
        : action === 'create'
          ? manageConnections({ action: 'create', connector_key: KEY, ...binding }, {} as Env, s.ctx)
          : manageConnections({ action: 'update', connection_id: own.id, ...binding }, {} as Env, s.ctx);
    const result = await attempt.catch(error => {
      expect(error).toMatchObject({ name: 'ToolUserError', httpStatus: 409 });
      return { error: error.message };
    });
    expect(result).toHaveProperty('error');
    const [row] = await sql`SELECT auth_profile_id, account_id FROM connections WHERE id = ${own.id}`;
    expect(row).toMatchObject({ auth_profile_id: null, account_id: null });
    expect(await sql`SELECT id FROM connections WHERE organization_id = ${s.org.id}`).toHaveLength(2);
  });

  it('atomically rebinds to an owned grant and returns the new binding while preserving feeds', async () => {
    const s = await seed();
    const sql = getTestDb();
    const before = await state(s.connection.id);
    const accountId = `synthetic-replacement-grant-${s.org.id}`;
    await sql`INSERT INTO account (id, "accountId", "providerId", "userId", "accessToken", scope, "createdAt", "updatedAt")
      VALUES (${accountId}, ${`lobu-connector:${s.org.id}:${KEY}:replacement`}, 'synthetic', ${s.user.id},
        'synthetic-replacement-token', ${[BASE, OLD].join(' ')}, NOW(), NOW())`;
    const profile = await createAuthProfile({ organizationId: s.org.id, connectorKey: KEY,
      displayName: 'Synthetic replacement account', profileKind: 'oauth_account', provider: 'synthetic',
      accountId, createdBy: s.user.id,
      authData: { app_auth_profile_id: s.app.id, requested_scopes: [BASE, OLD], granted_scopes: [BASE, OLD] } });
    expect(await manageConnections({ action: 'update', connection_id: s.connection.id,
      auth_profile_slug: profile.slug }, {} as Env, s.ctx)).toMatchObject({
        action: 'update', connection: { id: s.connection.id, auth_profile_id: profile.id,
          account_id: accountId, app_auth_profile_id: s.app.id, visibility: 'private' },
      });
    const after = await state(s.connection.id);
    expect(after.feeds).toEqual(before.feeds);
    expect(after.connection).toMatchObject({ account_id: accountId, created_by: s.user.id,
      auth_profile_id: profile.id, app_auth_profile_id: s.app.id, status: 'active' });
    expect(await new CredentialService(sql).getConnectionTokens(s.connection.id, s.profile.account_id!)).toBeNull();
    expect(await new CredentialService(sql).getConnectionTokens(s.connection.id, accountId)).toMatchObject({ accessToken: 'synthetic-replacement-token' });
  });

  it('does not restore a stale binding when a metadata edit waits behind a rebind', async () => {
    const s = await seed();
    const sql = getTestDb();
    const replacement = await createAuthProfile({ organizationId: s.org.id, connectorKey: KEY,
      displayName: 'Synthetic new pending account', profileKind: 'oauth_account', provider: 'synthetic',
      createdBy: s.user.id, status: 'pending_auth' });
    let release!: () => void;
    let ready!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const held = new Promise<void>(resolve => { ready = resolve; });
    const holder = sql.begin(async (tx: typeof sql) => {
      await tx`SELECT id FROM connections WHERE id = ${s.connection.id} FOR UPDATE`;
      ready();
      await gate;
      await tx`UPDATE connections SET auth_profile_id = ${replacement.id},
        app_auth_profile_id = ${s.otherApp.id}, account_id = NULL, status = 'pending_auth'
        WHERE id = ${s.connection.id}`;
    });
    await held;
    const editing = manageConnections({ action: 'update', connection_id: s.connection.id,
      display_name: 'Synthetic concurrent rename' }, {} as Env, s.ctx);
    try {
      await waitForBlockedQueries('connections', 1);
    } finally { release(); }
    await holder;
    expect(await editing).toHaveProperty('error');
    const [current] = await sql`SELECT auth_profile_id, app_auth_profile_id, account_id, status
      FROM connections WHERE id = ${s.connection.id}`;
    expect(current).toMatchObject({ auth_profile_id: replacement.id,
      app_auth_profile_id: s.otherApp.id, account_id: null, status: 'pending_auth' });
  });

  it('does not reserve a pending account when its target is deleted while rebinding', async () => {
    const s = await seed();
    const sql = getTestDb();
    const profile = await createAuthProfile({ organizationId: s.org.id, connectorKey: KEY,
      displayName: 'Synthetic pending rebind', profileKind: 'oauth_account', provider: 'synthetic',
      createdBy: s.user.id, status: 'pending_auth' });
    const [before] = await sql`SELECT * FROM auth_profiles WHERE id = ${profile.id}`;
    let release!: () => void;
    let ready!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const held = new Promise<void>(resolve => { ready = resolve; });
    const holder = sql.begin(async (tx: typeof sql) => {
      await tx`SELECT id FROM connections WHERE id = ${s.connection.id} FOR UPDATE`;
      ready();
      await gate;
      await tx`UPDATE connections SET deleted_at = NOW() WHERE id = ${s.connection.id}`;
    });
    await held;
    const editing = manageConnections({ action: 'update', connection_id: s.connection.id,
      auth_profile_slug: profile.slug, app_auth_profile_slug: s.app.slug }, {} as Env, s.ctx);
    try {
      await waitForBlockedQueries('connections', 1);
    } finally { release(); }
    await holder;
    expect(await editing).toMatchObject({ error: CONNECTION_NOT_FOUND_ERROR });
    expect(await sql`SELECT * FROM auth_profiles WHERE id = ${profile.id}`).toEqual([before]);
  });

  it.each([undefined, {}])('reuses an active connection for the selected personal account with config %j', async (config) => {
    const s = await seed();
    const before = await state(s.connection.id);
    const result = await s.client.connect({ connector_key: KEY, auth_profile_slug: s.profile.slug, app_auth_profile_slug: s.app.slug, config }) as { connection_id: number };
    expect(result.connection_id).toBe(s.connection.id);
    expect(await state(s.connection.id)).toEqual(before);
    const [count] = await getTestDb()`SELECT COUNT(*)::int AS count FROM connections WHERE organization_id = ${s.org.id} AND deleted_at IS NULL`;
    expect(count.count).toBe(1);
  });

  it('reuses the same connection while requesting additional authorization', async () => {
    const s = await seed();
    const before = await state(s.connection.id);
    const result = await s.client.connect({ connector_key: KEY, auth_profile_slug: s.profile.slug,
      app_auth_profile_slug: s.app.slug, requested_scopes: [EXTRA] }) as { connection_id: number; connect_url: string };
    expect(result.connection_id).toBe(s.connection.id);
    expect(result.connect_url).toContain('/oauth/start');
    expect(await state(s.connection.id)).toEqual(before);
  });

  it('completes a first connect whose connector key derives an over-long profile slug', async () => {
    const s = await seed();
    const sql = getTestDb();
    const longKey = `synthetic.${'long-connector-name-'.repeat(7)}end`;
    await createTestConnectorDefinition({
      key: longKey, name: 'Synthetic long OAuth', organization_id: s.org.id,
      auth_schema: { methods: [{ type: 'oauth', provider: 'synthetic', requiredScopes: [BASE],
        clientIdKey: 'client_id', clientSecretKey: 'client_secret', authorizationUrl: 'https://provider.example/authorize',
        tokenUrl: 'https://provider.example/token', userinfoUrl: 'https://provider.example/userinfo' }] },
    });
    const app = await createAuthProfile({ organizationId: s.org.id, connectorKey: longKey,
      displayName: 'Long key app', profileKind: 'oauth_app', provider: 'synthetic',
      authData: { client_id: 'synthetic-long-client', client_secret: 'synthetic-long-secret' },
      status: 'active', createdBy: s.user.id });
    const result = await s.client.connect({ connector_key: longKey, app_auth_profile_slug: app.slug }) as
      { connection_id: number; connect_url: string };
    const token = new URL(result.connect_url).pathname.split('/').at(-3)!;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return Response.json({ access_token: 'synthetic-long-token', scope: BASE });
      if (url === 'https://provider.example/userinfo') return Response.json({ id: 'synthetic-long-user' });
      return originalFetch(input, init);
    }) as typeof fetch;
    const response = await connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-long-code`, {}, {} as Env);
    expect(response.headers.get('location')).toContain('auth_result=connected');
    const [row] = await sql`SELECT c.status, ap.slug FROM connections c
      JOIN auth_profiles ap ON ap.id = c.auth_profile_id WHERE c.id = ${result.connection_id}`;
    expect(row.status).toBe('active');
    expect(row.slug.length).toBeLessThanOrEqual(80);
  });

  // Microsoft's identity platform issues a refresh token for `offline_access`
  // but leaves that scope out of the token response's `scope`. A sign-in that
  // ends pending must return as failed and record the missing scope.
  it.each([
    ['activates', 'synthetic-refresh-token', 'active'],
    ['keeps pending', undefined, 'pending_auth'],
  ] as const)('%s a required offline_access grant evidenced by refresh token %s', async (_label, refreshToken, expected) => {
    const s = await seed();
    const sql = getTestDb();
    const offlineKey = 'synthetic.offline-access';
    await createTestConnectorDefinition({
      key: offlineKey, name: 'Synthetic offline OAuth', organization_id: s.org.id,
      auth_schema: { methods: [{ type: 'oauth', provider: 'synthetic', requiredScopes: [BASE, 'offline_access'],
        clientIdKey: 'client_id', clientSecretKey: 'client_secret', authorizationUrl: 'https://provider.example/authorize',
        tokenUrl: 'https://provider.example/token', userinfoUrl: 'https://provider.example/userinfo' }] },
    });
    const app = await createAuthProfile({ organizationId: s.org.id, connectorKey: offlineKey,
      displayName: 'Offline app', profileKind: 'oauth_app', provider: 'synthetic',
      authData: { client_id: 'synthetic-offline-client', client_secret: 'synthetic-offline-secret' },
      status: 'active', createdBy: s.user.id });
    const result = await s.client.connect({ connector_key: offlineKey, app_auth_profile_slug: app.slug }) as
      { connection_id: number; connect_url: string };
    const token = new URL(result.connect_url).pathname.split('/').at(-3)!;
    const provider = (grantRefreshToken: string | undefined) => (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') {
        return Response.json({ access_token: 'synthetic-offline-token', scope: BASE, ...(grantRefreshToken ? { refresh_token: grantRefreshToken } : {}) });
      }
      if (url === 'https://provider.example/userinfo') return Response.json({ id: 'synthetic-offline-user' });
      return originalFetch(input, init);
    }) as typeof fetch;
    const returned = (response: Response, param: string) =>
      new URL(response.headers.get('location')!, 'https://gateway.example').searchParams.get(param);
    const outcome = async () => (await sql`SELECT c.status, c.error_message, ap.status AS profile_status FROM connections c
      JOIN auth_profiles ap ON ap.id = c.auth_profile_id WHERE c.id = ${result.connection_id}`)[0];
    globalThis.fetch = provider(refreshToken);
    const callback = await connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-offline-code`, {}, {} as Env);
    expect(callback.status).toBe(302);
    expect(returned(callback, 'auth_result')).toBe(expected === 'active' ? 'connected' : 'failed');
    const row = await outcome();
    expect(row).toMatchObject({ status: expected, profile_status: expected });
    if (expected === 'active') expect(row.error_message).toBeNull();
    else {
      expect(row.error_message).toContain('offline_access');
      expect(row.error_message).not.toContain(BASE);
      // The same connection gets a fresh link, and a sign-in that completes clears the error.
      const retry = await s.client.reauthenticate(result.connection_id) as { connection_id: number; connect_url: string };
      expect(retry.connection_id).toBe(result.connection_id);
      globalThis.fetch = provider('synthetic-refresh-token');
      const retried = await connectRoutes.request(`/oauth/callback?state=${new URL(retry.connect_url).pathname.split('/').at(-3)}&code=synthetic-retry-code`, {}, {} as Env);
      expect(returned(retried, 'auth_result')).toBe('connected');
      expect(await outcome()).toEqual({ status: 'active', error_message: null, profile_status: 'active' });
      globalThis.fetch = provider(refreshToken);
    }

    // A standalone account sign-in, bound to no connection, reports its profile's outcome.
    const standalone = await manageAuthProfiles({ action: 'create_auth_profile', connector_key: offlineKey,
      profile_kind: 'oauth_account', display_name: 'Synthetic offline account', app_auth_profile_slug: app.slug },
      {} as Env, s.ctx) as { connect_url: string; auth_profile: { slug: string } };
    const standaloneCallback = await connectRoutes.request(
      `/oauth/callback?state=${new URL(standalone.connect_url).pathname.split('/').at(-3)}&code=synthetic-standalone-code`, {}, {} as Env);
    expect(returned(standaloneCallback, 'error')).toBe(expected === 'active' ? null : 'failed');
    const [profile] = await sql`SELECT status FROM auth_profiles WHERE organization_id = ${s.org.id} AND slug = ${standalone.auth_profile.slug}`;
    expect(profile.status).toBe(expected);
  });

  it('keeps ordinary connections and feeds intact when managed OAuth is enabled', async () => {
    const s = await seed();
    const sql = getTestDb();
    const before = await state(s.connection.id);
    await sql`UPDATE "organization" SET visibility = 'public' WHERE id = ${s.org.id}`;
    process.env.LOBU_MANAGED_AUTH_ORGS = s.org.slug;
    await sql`UPDATE auth_profiles SET is_default_for_connector = false WHERE id = ${s.otherApp.id}`;
    await sql`UPDATE auth_profiles SET is_default_for_connector = true WHERE id = ${s.app.id}`;
    const args = { connector_key: KEY, managed_by_org: s.org.slug };
    const result = await s.client.connectManaged(args) as { connection_id: number; status: string };
    expect(result.connection_id).toBeDefined();
    expect(result.connection_id).not.toBe(s.connection.id);
    expect(result.status).toBe('active');
    const [managed] = await sql`SELECT config FROM connections WHERE id = ${result.connection_id}`;
    expect(managed.config.consent_only).toBe(true);
    expect(await sql`SELECT id FROM feeds WHERE connection_id = ${result.connection_id}`).toHaveLength(0);
    expect(await s.client.connectManaged(args)).toMatchObject({ connection_id: result.connection_id, status: 'active' });
    expect(await state(s.connection.id)).toEqual(before);
    const [ordinary] = await sql`SELECT config FROM connections WHERE id = ${s.connection.id}`;
    expect(ordinary.config?.consent_only).not.toBe(true);
  });

  it.each(['admin', 'owner'] as const)('does not let another %s rotate or rebind a personal grant', async (role) => {
    const s = await seed();
    const other = await createTestUser({ name: 'Synthetic other administrator' });
    await addUserToOrganization(other.id, s.org.id, role);
    const ctx = { ...s.ctx, userId: other.id, memberRole: role };
    const before = await state(s.connection.id);
    const reconnect = await manageConnections({ action: 'reauthenticate', connection_id: s.connection.id }, {} as Env, ctx);
    expect(reconnect).toHaveProperty('error');
    const profileReconnect = await manageAuthProfiles({ action: 'update_auth_profile', auth_profile_slug: s.profile.slug, reconnect: true }, {} as Env, ctx);
    expect(profileReconnect).toHaveProperty('error');
    for (const patch of [{ config: { synthetic: true } }, { app_auth_profile_slug: s.otherApp.slug }, { device_worker_id: null }]) {
      expect(await manageConnections({ action: 'update', connection_id: s.connection.id, ...patch }, {} as Env, ctx)).toHaveProperty('error');
    }
    expect(await manageAuthProfiles({ action: 'delete_auth_profile', auth_profile_slug: s.profile.slug }, {} as Env, ctx)).toHaveProperty('error');
    const own = await createTestConnection({ organization_id: s.org.id, connector_key: KEY, created_by: other.id, visibility: 'private', createDefaultFeed: false });
    const rebind = await manageConnections({ action: 'update', connection_id: own.id, auth_profile_slug: s.profile.slug }, {} as Env, ctx);
    expect(rebind).toHaveProperty('error');
    const [count] = await getTestDb()`SELECT COUNT(*)::int AS count FROM connect_tokens WHERE auth_profile_id = ${s.profile.id}`;
    expect(count.count).toBe(0);
    expect(await state(s.connection.id)).toEqual(before);
  });

  it.each(['connection', 'profile', 'grant'] as const)('rejects a stale reconnect after the %s owner changes', async (target) => {
    const s = await seed();
    const result = await s.client.reauthenticate(s.connection.id) as { connect_url: string };
    const token = new URL(result.connect_url).pathname.split('/').at(-3)!;
    const other = await createTestUser({ name: 'Synthetic replacement owner' });
    await addUserToOrganization(other.id, s.org.id, 'owner');
    const sql = getTestDb();
    if (target === 'connection') await sql`UPDATE connections SET created_by = ${other.id} WHERE id = ${s.connection.id}`;
    if (target === 'profile') await sql`UPDATE auth_profiles SET created_by = ${other.id} WHERE id = ${s.profile.id}`;
    if (target === 'grant') await sql`UPDATE account SET "userId" = ${other.id} WHERE id = ${s.profile.account_id}`;
    const before = await state(s.connection.id);
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return Response.json({ access_token: 'synthetic-stale-owner-token', scope: [BASE, OLD].join(' ') });
      if (url === 'https://provider.example/userinfo') return Response.json({ id: 'synthetic-provider-user' });
      return originalFetch(input, init);
    }) as typeof fetch;
    const response = await connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-stale-code`, {}, {} as Env);
    expect(response.headers.get('location')).toContain('auth_result=failed');
    expect(await state(s.connection.id)).toEqual(before);
  });

  it.each(['reconnect', 'new account'] as const)('refuses a %s sign-in whose workspace is deleted before it returns', async (flow) => {
    const s = await seed();
    const sql = getTestDb();
    const { connect_url } = (flow === 'reconnect'
      ? await s.client.reauthenticate(s.connection.id)
      : await manageAuthProfiles({ action: 'create_auth_profile', connector_key: KEY, profile_kind: 'oauth_account',
          display_name: 'Synthetic late account', app_auth_profile_slug: s.app.slug }, {} as Env, s.ctx)) as { connect_url: string };
    const token = new URL(connect_url).pathname.split('/').at(-3)!;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') {
        await requestWorkspaceDeletion(sql, { organizationId: s.org.id, requestedBy: s.user.id, actorSource: 'ui' });
        return Response.json({ access_token: 'synthetic-late-token', refresh_token: 'synthetic-late-refresh', scope: [BASE, OLD].join(' ') });
      }
      if (url === 'https://provider.example/userinfo') return Response.json({ id: 'synthetic-provider-user' });
      return originalFetch(input, init);
    }) as typeof fetch;
    const response = await connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-late-code`, {}, {} as Env);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toMatch(/(auth_result|error)=failed/);
    expect(await sql`SELECT id FROM account WHERE "userId" = ${s.user.id} AND "providerId" = 'synthetic'`).toHaveLength(0);
    expect(await sql`SELECT id FROM auth_profiles WHERE organization_id = ${s.org.id}
      AND (status <> 'revoked' OR account_id IS NOT NULL OR auth_data <> '{}'::jsonb)`).toHaveLength(0);
    expect(await sql`SELECT id FROM connections WHERE organization_id = ${s.org.id} AND status <> 'paused'`).toHaveLength(0);
  });

  it('rejects a different upstream identity without replacing the existing grant', async () => {
    const s = await seed();
    const sql = getTestDb();
    await sql`UPDATE auth_profiles SET auth_data = auth_data || ${sql.json({ identity: { id: 'synthetic-original-user' } })}::jsonb WHERE id = ${s.profile.id}`;
    const before = await state(s.connection.id);
    const result = await s.client.reauthenticate(s.connection.id) as { connect_url: string };
    const token = new URL(result.connect_url).pathname.split('/').at(-3)!;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return Response.json({ access_token: 'synthetic-different-account-token', scope: [BASE, OLD].join(' ') });
      if (url === 'https://provider.example/userinfo') return Response.json({ id: 'synthetic-different-user' });
      return originalFetch(input, init);
    }) as typeof fetch;
    const response = await connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-different-code`, {}, {} as Env);
    expect(response.headers.get('location')).toContain('auth_result=failed');
    expect(await state(s.connection.id)).toEqual(before);
  });

  it('reopening the same PKCE authorization link keeps its challenge matched to the stored verifier', async () => {
    const s = await seed();
    await getTestDb()`UPDATE connector_definitions SET auth_schema = jsonb_set(auth_schema, '{methods,0,usePkce}', 'true') WHERE organization_id = ${s.org.id} AND key = ${KEY}`;
    const result = await s.client.reauthenticate(s.connection.id) as { connect_url: string };
    const path = new URL(result.connect_url).pathname.replace('/lobu/connect', '');
    const first = await connectRoutes.request(path, {}, {} as Env);
    const second = await connectRoutes.request(path, {}, {} as Env);
    const challenge = new URL(first.headers.get('location')!).searchParams.get('code_challenge');
    expect(challenge).toBeTruthy();
    expect(new URL(second.headers.get('location')!).searchParams.get('code_challenge')).toBe(challenge);
  });

  it('concurrent first opens of a PKCE link use the same saved challenge', async () => {
    const s = await seed();
    await getTestDb()`UPDATE connector_definitions SET auth_schema = jsonb_set(auth_schema, '{methods,0,usePkce}', 'true') WHERE organization_id = ${s.org.id} AND key = ${KEY}`;
    const result = await s.client.reauthenticate(s.connection.id) as { connect_url: string };
    const path = new URL(result.connect_url).pathname.replace('/lobu/connect', '');
    const responses = await Promise.all(Array.from({ length: 3 }, () => connectRoutes.request(path, {}, {} as Env)));
    const saved = await connectRoutes.request(path, {}, {} as Env);
    expect(saved.status).toBe(302);
    const challenge = new URL(saved.headers.get('location')!).searchParams.get('code_challenge');
    expect(challenge).toBeTruthy();
    for (const response of responses) {
      expect(response.status).toBe(302);
      expect(new URL(response.headers.get('location')!).searchParams.get('code_challenge')).toBe(challenge);
    }
  });

  it.each([
    { scopeResponse: 'explicit', consent: 'original' },
    { scopeResponse: 'omitted', consent: 'original' },
    { scopeResponse: 'omitted', consent: 'reopened' },
    { scopeResponse: 'omitted', consent: 'legacy' },
    { scopeResponse: 'empty', consent: 'original' },
  ])('preserves an open PKCE flow with $scopeResponse scopes from $consent consent when pending setup is retried concurrently', async ({ scopeResponse, consent }) => {
    const s = await seed();
    const sql = getTestDb();
    await sql`UPDATE connector_definitions SET auth_schema = jsonb_set(auth_schema, '{methods,0,usePkce}', 'true') WHERE organization_id = ${s.org.id} AND key = ${KEY}`;
    const user = await createTestUser({ name: 'Synthetic concurrent consent owner' });
    await addUserToOrganization(user.id, s.org.id, 'owner');
    const client = buildConnectionsNamespace({ ...s.ctx, userId: user.id }, {} as Env);
    const args = { connector_key: KEY, app_auth_profile_slug: s.app.slug };
    const initial = await client.connect(args) as { connection_id: number; connect_url: string };
    const path = new URL(initial.connect_url).pathname.replace('/lobu/connect', '');
    const token = path.split('/')[1];
    let release!: () => void;
    let ready!: () => void;
    const held = new Promise<void>(resolve => { ready = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const holder = sql.begin(async (tx: typeof sql) => {
      await tx`SELECT token FROM connect_tokens WHERE token = ${token} FOR UPDATE`;
      ready();
      await gate;
    });
    await held;
    const opening = connectRoutes.request(path, {}, {} as Env);
    const retries: Array<Promise<unknown>> = [];
    try {
      // Queue /oauth/start first. The retries read the pre-initialization
      // snapshot before start saves its verifier on the held token row.
      await waitForBlockedQueries('connect_tokens', 1);
      retries.push(client.connect({ ...args, requested_scopes: [OLD] }));
      await waitForBlockedQueries('connect_tokens', 2);
      retries.push(client.connect({ ...args, requested_scopes: [EXTRA] }));
      await waitForBlockedQueries('connect_tokens', 3);
    } finally {
      release();
      await Promise.allSettled([holder, opening, ...retries]);
    }
    const response = await opening;
    expect(response.status).toBe(302);
    for (const retry of retries) expect(await retry).toMatchObject({ connection_id: initial.connection_id });
    const [saved] = await sql`SELECT auth_config FROM connect_tokens WHERE token = ${token}`;
    expect(saved.auth_config.pkceCodeVerifier).toEqual(expect.any(String));
    expect(saved.auth_config.redirectUri).toBeTruthy();
    expect(saved.auth_config.appAuthProfileId).toBe(s.app.id);
    expect(saved.auth_config.requestedScopes).toEqual(expect.arrayContaining([BASE, OLD, EXTRA]));
    expect(saved.auth_config.scopes).toEqual(saved.auth_config.requestedScopes);
    const authorization = new URL(response.headers.get('location')!);
    expect(authorization.searchParams.get('scope')!.split(' ')).toEqual([BASE]);
    const challenge = authorization.searchParams.get('code_challenge');
    expect(generateCodeChallenge(saved.auth_config.pkceCodeVerifier)).toBe(challenge);
    const reopened = await connectRoutes.request(path, {}, {} as Env);
    expect(reopened.status).toBe(302);
    const nextAuthorization = new URL(reopened.headers.get('location')!);
    expect(nextAuthorization.searchParams.get('scope')?.split(' ').sort()).toEqual([BASE, OLD, EXTRA].sort());
    expect(nextAuthorization.searchParams.get('code_challenge')).toBe(challenge);
    const completedAuthorization = consent === 'reopened' ? nextAuthorization : authorization;
    const authorizedScopes = consent === 'legacy' || scopeResponse === 'empty'
      ? [] : completedAuthorization.searchParams.get('scope')!.split(' ');
    let exchanged = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') {
        exchanged = true;
        const verifier = new URLSearchParams(String(init?.body)).get('code_verifier');
        if (!verifier || generateCodeChallenge(verifier) !== challenge) return Response.json({ error: 'invalid_grant' }, { status: 400 });
        return Response.json({ access_token: 'synthetic-concurrent-token',
          ...(scopeResponse === 'omitted' ? {} : { scope: authorizedScopes.join(' ') }) });
      }
      if (url === 'https://provider.example/userinfo') return Response.json({ id: 'synthetic-concurrent-user' });
      return originalFetch(input, init);
    }) as typeof fetch;
    if (scopeResponse === 'explicit') {
      for (const invalidState of [`${token}.unknown-attempt`, `${token}.`, `${completedAuthorization.searchParams.get('state')}.extra`]) {
        const rejected = await connectRoutes.request(`/oauth/callback?state=${invalidState}&code=synthetic-concurrent-code`, {}, {} as Env);
        expect(rejected.status).toBe(400);
        const [unchanged] = await sql`SELECT auth_profile_id, account_id FROM connections WHERE id = ${initial.connection_id}`;
        expect(unchanged).toMatchObject({ auth_profile_id: null, account_id: null });
      }
    }
    const callbackState = consent === 'legacy' ? token : completedAuthorization.searchParams.get('state');
    const callback = await connectRoutes.request(`/oauth/callback?state=${callbackState}&code=synthetic-concurrent-code`, {}, {} as Env);
    expect(exchanged).toBe(true);
    expect(callback.status).toBe(302);
    // A grant left pending returns as failed, never as connected.
    expect(new URL(callback.headers.get('location')!).searchParams.get('auth_result'))
      .toBe(authorizedScopes.length ? 'connected' : 'failed');
    const connected = await state(initial.connection_id);
    expect(connected.connection.status).toBe(authorizedScopes.length ? 'active' : 'pending_auth');
    expect(connected.connection.auth_data.granted_scopes).toEqual(authorizedScopes);
    expect(connected.connection.auth_data.requested_scopes).toEqual(saved.auth_config.requestedScopes);
    const [account] = await sql`SELECT scope FROM account WHERE id = ${connected.connection.account_id}`;
    expect(account.scope).toBe(consent === 'legacy' ? null : authorizedScopes.join(' '));
  });

  it('answers an expired link in a browser with a page, or the connection for a signed-in member', async () => {
    const s = await seed();
    const env = { ...process.env, BETTER_AUTH_SECRET: 'test-auth-secret-for-testing-only' } as unknown as Env;
    const result = await s.client.reauthenticate({ connection_id: s.connection.id }) as { connect_url: string };
    const token = new URL(result.connect_url).pathname.split('/').at(-3)!;
    await getTestDb()`UPDATE connect_tokens SET expires_at = NOW() - INTERVAL '1 minute' WHERE token = ${token}`;
    const html = { Accept: 'text/html,application/xhtml+xml' };
    const open = (path: string, headers: Record<string, string> = {}) => connectRoutes.request(path, { headers }, env);

    const api = await open(`/${token}/oauth/start`);
    expect(api.status).toBe(404);
    expect(api.headers.get('cache-control')).toBe('no-store');
    expect(await api.json()).toEqual({ error: 'Invalid or expired connect token' });

    for (const path of [`/${token}/oauth/start`, `/${token}`, `/oauth/callback?state=${token}&code=late`]) {
      const anonymous = await open(path, html);
      expect(anonymous.status).toBe(410);
      expect(anonymous.headers.get('cache-control')).toBe('no-store');
      const page = await anonymous.text();
      expect(page).toContain('Link expired');
      expect(page).toContain(`/auth/login?${new URLSearchParams({ callbackUrl: `/connect/${token}/oauth/start` })}`);
    }

    const member = await createTestSession(s.user.id);
    const signedIn = await open(`/${token}/oauth/start`, { ...html, Cookie: member.cookieHeader });
    expect(signedIn.status).toBe(302);
    expect(signedIn.headers.get('cache-control')).toBe('no-store');
    const location = new URL(signedIn.headers.get('location')!, 'https://app.example');
    expect(location.pathname).toContain(`/connectors/${KEY}/`);
    expect(location.pathname).toContain(String(s.connection.id));
    expect(location.hash).toBe('#connection-auth');

    await getTestDb()`UPDATE connections SET deleted_at = NOW() WHERE id = ${s.connection.id}`;
    const deleted = await open(`/${token}/oauth/start`, { ...html, Cookie: member.cookieHeader });
    expect(deleted.status).toBe(302);
    const listing = new URL(deleted.headers.get('location')!, 'https://app.example');
    expect(listing.pathname.endsWith(`/connectors/${KEY}`)).toBe(true);
    expect(listing.hash).toBe('');

    const outsider = await createTestUser({ name: 'Synthetic outsider' });
    const other = await createTestSession(outsider.id);
    const refused = await open(`/${token}/oauth/start`, { ...html, Cookie: other.cookieHeader });
    expect(refused.status).toBe(410);
    const refusedPage = await refused.text();
    expect(refusedPage).not.toContain('/auth/login');
    expect(refusedPage).not.toContain('/connectors/');

    const unknown = await open('/synthetic-unknown-token/oauth/start', html);
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toContain('Link expired');
  });

  it.each(['app', 'account', 'provider'] as const)('renews stale pending tokens after changing the selected %s', async (target) => {
    const s = await seed();
    const sql = getTestDb();
    const user = await createTestUser({ name: 'Synthetic pending owner' });
    await addUserToOrganization(user.id, s.org.id, 'owner');
    const client = buildConnectionsNamespace({ ...s.ctx, userId: user.id }, {} as Env);
    const initial = await client.connect({ connector_key: KEY, app_auth_profile_slug: s.app.slug, requested_scopes: [OLD] }) as { connection_id: number; connect_url: string };
    await connectRoutes.request(new URL(initial.connect_url).pathname.replace('/lobu/connect', ''), {}, {} as Env);
    let profileId: number | null = null;
    const app = target !== 'account' ? s.otherApp : s.app;
    const provider = target === 'provider' ? 'alternate' : 'synthetic';
    const providerOrigin = target === 'provider' ? 'https://alternate.example' : 'https://provider.example';
    if (target === 'provider') {
      await sql`UPDATE connector_definitions SET auth_schema = jsonb_set(auth_schema, '{methods}',
        (auth_schema->'methods') || ${sql.json([{ type: 'oauth', provider, requiredScopes: [BASE], optionalScopes: [OLD, EXTRA],
          clientIdKey: 'client_id', clientSecretKey: 'client_secret', authorizationUrl: `${providerOrigin}/authorize`,
          tokenUrl: `${providerOrigin}/token`, userinfoUrl: `${providerOrigin}/userinfo` }])}::jsonb)
        WHERE organization_id = ${s.org.id} AND key = ${KEY}`;
      await sql`UPDATE auth_profiles SET provider = ${provider} WHERE id = ${app.id}`;
    }
    if (target !== 'account') {
      await client.update({ connection_id: initial.connection_id, app_auth_profile_slug: app.slug });
    } else {
      const profile = await createAuthProfile({ organizationId: s.org.id, connectorKey: KEY,
        displayName: 'Replacement pending account', profileKind: 'oauth_account', provider: 'synthetic',
        authData: { app_auth_profile_id: app.id }, status: 'pending_auth', createdBy: user.id });
      profileId = profile.id;
      await client.update({ connection_id: initial.connection_id, auth_profile_slug: profile.slug });
    }
    const retried = await client.connect({ connector_key: KEY, app_auth_profile_slug: app.slug, requested_scopes: [EXTRA] }) as { connection_id: number; connect_url: string };
    expect(retried.connection_id).toBe(initial.connection_id);
    expect(retried.connect_url).not.toBe(initial.connect_url);
    expect((await connectRoutes.request(new URL(initial.connect_url).pathname.replace('/lobu/connect', ''), {}, {} as Env)).status).toBe(404);
    const start = await connectRoutes.request(new URL(retried.connect_url).pathname.replace('/lobu/connect', ''), {}, {} as Env);
    const authorization = new URL(start.headers.get('location')!);
    expect(authorization.origin).toBe(providerOrigin);
    expect(authorization.searchParams.get('client_id')).toBe(target !== 'account' ? 'synthetic-other-client' : 'synthetic-selected-client');
    expect(authorization.searchParams.get('scope')?.split(' ')).toEqual(expect.arrayContaining(target === 'provider' ? [BASE, EXTRA] : [BASE, OLD, EXTRA]));
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === `${providerOrigin}/token`) return Response.json({ access_token: 'synthetic-rebound-token', scope: [BASE, OLD, EXTRA].join(' ') });
      if (url === `${providerOrigin}/userinfo`) return Response.json({ id: 'synthetic-rebound-user' });
      return originalFetch(input, init);
    }) as typeof fetch;
    const token = authorization.searchParams.get('state');
    const callback = await connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-rebound-code`, {}, {} as Env);
    expect(callback.headers.get('location')).not.toContain('auth_result=failed');
    const [connection] = await sql`SELECT status, auth_profile_id, app_auth_profile_id FROM connections WHERE id = ${initial.connection_id}`;
    expect(connection.status).toBe('active');
    expect(connection.app_auth_profile_id).toBe(app.id);
    if (profileId) expect(connection.auth_profile_id).toBe(profileId);
    const [account] = await sql`SELECT ap.provider, ap.connector_key, a."providerId" FROM auth_profiles ap
      JOIN account a ON a.id = ap.account_id WHERE ap.id = ${connection.auth_profile_id}`;
    expect(account).toMatchObject({ provider, connector_key: KEY, providerId: provider });
  });

  it('does not renew a superseded token when expired setup retries queue together', async () => {
    const s = await seed();
    const sql = getTestDb();
    await sql`UPDATE connections SET status = 'pending_auth' WHERE id = ${s.connection.id}`;
    const initial = await s.client.reauthenticate(s.connection.id) as { connect_url: string };
    const token = new URL(initial.connect_url).pathname.split('/').at(-3)!;
    await sql`UPDATE connect_tokens SET expires_at = NOW() - INTERVAL '1 hour' WHERE token = ${token}`;
    let release!: () => void;
    let ready!: () => void;
    const held = new Promise<void>(resolve => { ready = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const holder = sql.begin(async (tx: typeof sql) => {
      await tx`SELECT token FROM connect_tokens WHERE token = ${token} FOR UPDATE`;
      ready();
      await gate;
    });
    await held;
    const first = s.client.connect({ connector_key: KEY, requested_scopes: [OLD] });
    let second: Promise<unknown> | undefined;
    try {
      await waitForBlockedQueries('connect_tokens', 1);
      second = s.client.connect({ connector_key: KEY, requested_scopes: [EXTRA] });
      await waitForBlockedQueries('connect_tokens', 2);
    } finally {
      release();
      await Promise.allSettled([holder, first, second]);
    }
    const renewed = await first as { connect_url: string };
    await expect(second).rejects.toThrow('Connection setup changed. Retry connecting this account.');
    const retried = await s.client.connect({ connector_key: KEY, requested_scopes: [EXTRA] }) as { connect_url: string };
    expect(retried.connect_url).toBe(renewed.connect_url);
    expect(retried.connect_url).not.toBe(initial.connect_url);
    const pending = await sql`SELECT auth_config FROM connect_tokens WHERE connection_id = ${s.connection.id} AND status = 'pending'`;
    expect(pending).toHaveLength(1);
    expect(pending[0].auth_config.requestedScopes).toEqual(expect.arrayContaining([BASE, OLD, EXTRA]));
    expect((await connectRoutes.request(new URL(initial.connect_url).pathname.replace('/lobu/connect', ''), {}, {} as Env)).status).toBe(404);
  });

  it.each(['connection', 'profile'] as const)('filters %s reconnect history while retaining feed requirements', async (target) => {
    const s = await seed();
    const sql = getTestDb();
    const legacy = 'legacy.not-declared';
    await sql`UPDATE connector_definitions SET auth_schema = jsonb_set(auth_schema, '{methods,0,optionalScopes}', ${sql.json([EXTRA])}::jsonb)
      WHERE organization_id = ${s.org.id} AND key = ${KEY}`;
    await sql`UPDATE auth_profiles SET auth_data = auth_data || ${sql.json({ granted_scopes: [BASE, OLD, legacy] })}::jsonb WHERE id = ${s.profile.id}`;
    const before = await state(s.connection.id);
    const result = (target === 'connection'
      ? await s.client.reauthenticate(s.connection.id, { requested_scopes: [EXTRA] })
      : await manageAuthProfiles({ action: 'update_auth_profile', auth_profile_slug: s.profile.slug,
        requested_scopes: [EXTRA], reconnect: true }, {} as Env, s.ctx)) as { connect_url: string };
    const token = new URL(result.connect_url).pathname.split('/').at(-3)!;
    const start = await connectRoutes.request(`/${token}/oauth/start`, {}, {} as Env);
    expect(new URL(start.headers.get('location')!).searchParams.get('scope')?.split(' ').sort()).toEqual([BASE, OLD, EXTRA].sort());
    const [row] = await sql`SELECT auth_config FROM connect_tokens WHERE token = ${token}`;
    expect(row.auth_config.droppedHistoricalScopes).toEqual([legacy]);
    expect(await state(s.connection.id)).toEqual(before);
  });

  it.each([
    [false, undefined], [false, [EXTRA]], [true, undefined], [true, [EXTRA]],
  ] as const)('drops undeclared history on retry (expired=%s, requested=%j)', async (expired, requestedScopes) => {
    const s = await seed();
    const sql = getTestDb();
    const legacy = 'legacy.not-declared';
    await sql`UPDATE account SET scope = ${[BASE, OLD, legacy].join(' ')} WHERE id = ${s.profile.account_id}`;
    await sql`UPDATE connections SET status = 'pending_auth' WHERE id = ${s.connection.id}`;
    const initial = await s.client.reauthenticate(s.connection.id) as { connect_url: string };
    // Simulate a link issued before the definition stopped declaring this scope.
    await sql`UPDATE connect_tokens SET auth_config = auth_config || ${sql.json({
      scopes: [BASE, OLD, legacy], requestedScopes: [BASE, OLD, legacy],
    })}::jsonb WHERE connection_id = ${s.connection.id} AND status = 'pending'`;
    if (expired) await sql`UPDATE connect_tokens SET expires_at = NOW() - INTERVAL '1 hour'
      WHERE connection_id = ${s.connection.id} AND status = 'pending'`;
    const retry = await s.client.connect({ connector_key: KEY, requested_scopes: requestedScopes ? [...requestedScopes] : undefined }) as { connect_url: string };
    if (expired) expect(retry.connect_url).not.toBe(initial.connect_url);
    else expect(retry.connect_url).toBe(initial.connect_url);
    const start = await connectRoutes.request(new URL(retry.connect_url).pathname.replace('/lobu/connect', ''), {}, {} as Env);
    const scope = new URL(start.headers.get('location')!).searchParams.get('scope')?.split(' ');
    expect(scope?.sort()).toEqual([BASE, OLD, ...(requestedScopes ?? [])].sort());
    expect(scope).not.toContain(legacy);
    const [token] = await sql`SELECT auth_config FROM connect_tokens WHERE connection_id = ${s.connection.id} AND status = 'pending'`;
    expect(token.auth_config.droppedHistoricalScopes).toEqual([legacy]);
    expect(typeof token.auth_config.scopeSelection).toBe('string');
  });

  it('clears a stale omission audit when the current definition declares the scope again', async () => {
    const s = await seed();
    const sql = getTestDb();
    await sql`UPDATE connections SET status = 'pending_auth' WHERE id = ${s.connection.id}`;
    await s.client.reauthenticate(s.connection.id);
    await sql`UPDATE connect_tokens SET auth_config = auth_config || ${sql.json({
      droppedHistoricalScopes: [OLD], scopeSelection: 'previous-selection',
    })}::jsonb WHERE connection_id = ${s.connection.id} AND status = 'pending'`;
    const retry = await s.client.connect({ connector_key: KEY, requested_scopes: [EXTRA] }) as { connect_url: string };
    const start = await connectRoutes.request(new URL(retry.connect_url).pathname.replace('/lobu/connect', ''), {}, {} as Env);
    expect(new URL(start.headers.get('location')!).searchParams.get('scope')?.split(' ')).toContain(OLD);
    const [token] = await sql`SELECT auth_config FROM connect_tokens WHERE connection_id = ${s.connection.id} AND status = 'pending'`;
    expect(token.auth_config.droppedHistoricalScopes).toEqual([]);
    expect(token.auth_config.scopeSelection).not.toBe('previous-selection');
  });

  it('does not expose a different member profile-bound reconnect token through pending connect retries', async () => {
    const s = await seed();
    const sql = getTestDb();
    const member = await createTestUser({ name: 'Synthetic connection owner' });
    await addUserToOrganization(member.id, s.org.id, 'member');
    await s.client.reauthenticate(s.connection.id);
    await sql`UPDATE connections SET created_by = ${member.id}, status = 'pending_auth' WHERE id = ${s.connection.id}`;
    const before = await sql`SELECT token, status, auth_config FROM connect_tokens WHERE connection_id = ${s.connection.id}`;
    const memberClient = buildConnectionsNamespace({ ...s.ctx, userId: member.id, memberRole: 'member' }, {} as Env);
    await expect(memberClient.connect({ connector_key: KEY, requested_scopes: [EXTRA] })).rejects.toThrow('OAuth account profiles you created');
    expect(await sql`SELECT token, status, auth_config FROM connect_tokens WHERE connection_id = ${s.connection.id}`).toEqual(before);
  });

  it('keeps a connection active when its callback finishes ahead of a queued setup retry', async () => {
    const s = await seed();
    const sql = getTestDb();
    await sql`UPDATE connections SET status = 'pending_auth' WHERE id = ${s.connection.id}`;
    const initial = await s.client.reauthenticate(s.connection.id) as { connect_url: string };
    const token = new URL(initial.connect_url).pathname.split('/').at(-3)!;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return Response.json({ access_token: 'synthetic-completed-token', scope: [BASE, OLD].join(' ') });
      if (url === 'https://provider.example/userinfo') return Response.json({ id: 'synthetic-completed-user' });
      return originalFetch(input, init);
    }) as typeof fetch;
    let release!: () => void;
    let ready!: () => void;
    const held = new Promise<void>(resolve => { ready = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const holder = sql.begin(async (tx: typeof sql) => {
      await tx`SELECT token FROM connect_tokens WHERE token = ${token} FOR UPDATE`;
      ready();
      await gate;
    });
    await held;
    const callback = connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-completed-code`, {}, {} as Env);
    let retry: Promise<unknown> | undefined;
    try {
      await waitForBlockedQueries('connect_tokens', 1);
      retry = s.client.connect({ connector_key: KEY, requested_scopes: [EXTRA] });
      await waitForBlockedQueries('connect_tokens', 2);
    } finally {
      release();
      await Promise.allSettled([holder, callback, retry]);
    }
    expect((await callback).headers.get('location')).not.toContain('auth_result=failed');
    expect(await retry).toMatchObject({ connection_id: s.connection.id, status: 'active' });
    expect(await retry).not.toHaveProperty('connect_url');
    expect((await state(s.connection.id)).connection.status).toBe('active');
    expect(await sql`SELECT status FROM connect_tokens WHERE connection_id = ${s.connection.id}`).toEqual([{ status: 'completed' }]);
  });

  it('rebuilds renewed OAuth configuration from the current connector method', async () => {
    const s = await seed();
    const sql = getTestDb();
    await sql`UPDATE connections SET status = 'pending_auth' WHERE id = ${s.connection.id}`;
    const initial = await s.client.reauthenticate(s.connection.id) as { connect_url: string };
    const token = new URL(initial.connect_url).pathname.split('/').at(-3)!;
    await sql`UPDATE connect_tokens SET expires_at = NOW() - INTERVAL '1 hour',
      auth_config = auth_config || ${sql.json({ authParams: { retired_parameter: 'old' }, resource: 'https://retired.example' })}::jsonb
      WHERE token = ${token}`;
    await sql`UPDATE connector_definitions SET auth_schema = auth_schema #- '{methods,0,userinfoUrl}'
      WHERE organization_id = ${s.org.id} AND key = ${KEY}`;
    const renewed = await s.client.connect({ connector_key: KEY }) as { connect_url: string };
    const nextToken = new URL(renewed.connect_url).pathname.split('/').at(-3)!;
    const [row] = await sql`SELECT auth_config FROM connect_tokens WHERE token = ${nextToken}`;
    expect(row.auth_config).not.toHaveProperty('userinfoUrl');
    expect(row.auth_config).not.toHaveProperty('authParams');
    expect(row.auth_config).not.toHaveProperty('resource');
    expect(row.auth_config.requestedScopes).toEqual(expect.arrayContaining([BASE, OLD]));
    const start = await connectRoutes.request(new URL(renewed.connect_url).pathname.replace('/lobu/connect', ''), {}, {} as Env);
    expect(start.status).toBe(302);
    expect(new URL(start.headers.get('location')!).searchParams.has('retired_parameter')).toBe(false);
  });

  it('does not rebind a legacy grant through connection update', async () => {
    const s = await seed();
    const before = await state(s.connection.id);
    await expect(s.client.update({ connection_id: s.connection.id, app_auth_profile_slug: s.otherApp.slug })).rejects.toThrow('already bound');
    expect(await state(s.connection.id)).toEqual(before);
  });

  it('validates the retained account on app-only updates even when another account is primary', async () => {
    const s = await seed();
    const other = await createAuthProfile({ organizationId: s.org.id, connectorKey: KEY,
      displayName: 'Newer account', profileKind: 'oauth_account', provider: 'synthetic',
      authData: { app_auth_profile_id: s.otherApp.id }, status: 'active', createdBy: s.user.id });
    await getTestDb()`UPDATE auth_profiles SET updated_at = NOW() + INTERVAL '1 minute' WHERE id = ${other.id}`;
    const before = await state(s.connection.id);
    await expect(s.client.update({ connection_id: s.connection.id, app_auth_profile_slug: s.otherApp.slug })).rejects.toThrow('already bound');
    expect(await state(s.connection.id)).toEqual(before);
    await s.client.update({ connection_id: s.connection.id, app_auth_profile_slug: s.app.slug });
    expect((await state(s.connection.id)).connection.app_auth_profile_id).toBe(s.app.id);
  });

  it('preserves an unbound pending account on app-only updates instead of selecting another account', async () => {
    const s = await seed();
    const sql = getTestDb();
    const other = await createAuthProfile({ organizationId: s.org.id, connectorKey: KEY,
      displayName: 'Unrelated primary account', profileKind: 'oauth_account', provider: 'synthetic',
      authData: { app_auth_profile_id: s.otherApp.id }, status: 'active', createdBy: s.user.id });
    await sql`UPDATE auth_profiles SET updated_at = NOW() + INTERVAL '1 minute' WHERE id = ${other.id}`;
    const pending = await createTestConnection({ organization_id: s.org.id, connector_key: KEY,
      created_by: s.user.id, visibility: 'private', createDefaultFeed: false });
    await sql`UPDATE connections SET status = 'pending_auth', auth_profile_id = NULL,
      account_id = NULL, app_auth_profile_id = ${s.app.id} WHERE id = ${pending.id}`;
    for (const app of [s.app, s.otherApp]) {
      await s.client.update({ connection_id: pending.id, app_auth_profile_slug: app.slug });
      const [row] = await sql`SELECT auth_profile_id, account_id, app_auth_profile_id, status FROM connections WHERE id = ${pending.id}`;
      expect(row).toMatchObject({ auth_profile_id: null, account_id: null, app_auth_profile_id: app.id, status: 'pending_auth' });
    }
  });

  it.each([
    ['account', 'active'], ['account', 'pending_auth'], ['app', 'active'], ['app', 'pending_auth'],
    ['account', 'revoked'], ['account', 'error'], ['app', 'revoked'], ['app', 'error'],
  ] as const)('allows unrelated edits and unchanged profile round-trips with an %s in %s state', async (kind, status) => {
    const s = await seed();
    const sql = getTestDb();
    const profile = kind === 'account' ? s.profile : s.app;
    await sql`UPDATE auth_profiles SET status = ${status} WHERE id = ${profile.id}`;
    await sql`UPDATE connections SET status = ${status} WHERE id = ${s.connection.id}`;
    const before = await state(s.connection.id);
    await s.client.update({ connection_id: s.connection.id, display_name: 'Renamed synthetic account' });
    expect(await state(s.connection.id)).toEqual(before);
    const humanClient = buildConnectionsNamespace({ ...s.ctx, tokenType: 'session' }, {} as Env);
    await humanClient.update({ connection_id: s.connection.id, config: { fetch_limit: 25 } });
    expect(await state(s.connection.id)).toEqual(before);
    await s.client.update({ connection_id: s.connection.id,
      auth_profile_slug: s.profile.slug, app_auth_profile_slug: s.app.slug });
    expect(await state(s.connection.id)).toEqual(before);
    const [row] = await sql`SELECT display_name, config, auth_profile_id, app_auth_profile_id FROM connections WHERE id = ${s.connection.id}`;
    expect(row).toMatchObject({ display_name: 'Renamed synthetic account',
      config: { fetch_limit: 25 }, auth_profile_id: s.profile.id, app_auth_profile_id: s.app.id });
    expect((await sql`SELECT status FROM auth_profiles WHERE id = ${profile.id}`)[0].status).toBe(status);
  });

  it.each([
    ['account', 'revoked'], ['account', 'error'], ['app', 'revoked'], ['app', 'error'], ['app', 'pending_auth'],
  ] as const)('still rejects selecting a new %s in %s state', async (kind, status) => {
    const s = await seed();
    if (kind === 'account') {
      const profile = await createAuthProfile({ organizationId: s.org.id, connectorKey: KEY,
        displayName: 'Unusable synthetic account', profileKind: 'oauth_account', provider: 'synthetic',
        authData: { app_auth_profile_id: s.app.id }, status, createdBy: s.user.id });
      await expect(s.client.update({ connection_id: s.connection.id, auth_profile_slug: profile.slug })).rejects.toThrow('must be active or pending_auth');
    } else {
      const sql = getTestDb();
      await sql`UPDATE auth_profiles SET status = ${status} WHERE id = ${s.otherApp.id}`;
      const pending = await createTestConnection({ organization_id: s.org.id, connector_key: KEY,
        created_by: s.user.id, visibility: 'private', createDefaultFeed: false });
      await sql`UPDATE connections SET auth_profile_id = NULL, account_id = NULL, app_auth_profile_id = ${s.app.id} WHERE id = ${pending.id}`;
      await expect(s.client.update({ connection_id: pending.id, app_auth_profile_slug: s.otherApp.slug })).rejects.toThrow('must be active');
    }
  });

  it('retains the selected app when attaching a pending account before consent', async () => {
    const s = await seed();
    const created = await manageAuthProfiles({ action: 'create_auth_profile', connector_key: KEY,
      profile_kind: 'oauth_account', display_name: 'Pending selected app', app_auth_profile_slug: s.app.slug }, {} as Env, s.ctx);
    expect(created).toHaveProperty('auth_profile');
    if (!('auth_profile' in created)) throw new Error('Expected pending profile');
    const attached = await manageConnections({ action: 'create', connector_key: KEY,
      slug: 'synthetic-pending-selected-app', auth_profile_slug: created.auth_profile.slug }, {} as Env, s.ctx);
    expect(attached).not.toHaveProperty('error');
    const [row] = await getTestDb()`SELECT app_auth_profile_id FROM connections WHERE organization_id = ${s.org.id} AND slug = 'synthetic-pending-selected-app'`;
    expect(row.app_auth_profile_id).toBe(s.app.id);
    const retry = await manageAuthProfiles({ action: 'create_auth_profile', connector_key: KEY,
      profile_kind: 'oauth_account', display_name: 'Pending selected app', slug: created.auth_profile.slug, app_auth_profile_slug: s.otherApp.slug }, {} as Env, s.ctx);
    expect(retry).toHaveProperty('error', expect.stringContaining('already bound'));
  });

  it('SDK reconnect requests additional scopes, retains existing grants and uses the bound app', async () => {
    const s = await seed();
    const result = await s.client.reauthenticate(s.connection.id, { requested_scopes: [EXTRA] }) as { connect_url: string };
    expect(result.connect_url).toBeTypeOf('string');
    const response = await connectRoutes.request(new URL(result.connect_url).pathname.replace('/lobu/connect', ''), {}, {} as Env);
    expect(response.status).toBe(302);
    const url = new URL(response.headers.get('location')!);
    expect(url.searchParams.get('client_id')).toBe('synthetic-selected-client');
    expect(url.searchParams.get('scope')?.split(' ')).toEqual(expect.arrayContaining([BASE, OLD, EXTRA]));
  });

  it('rejects a stale callback for another app before replacing credentials or feeds', async () => {
    const s = await seed();
    const before = await state(s.connection.id);
    const result = await s.client.reauthenticate(s.connection.id) as { connect_url: string };
    const token = new URL(result.connect_url).pathname.split('/').at(-3)!;
    // Simulate a pre-fix link issued with a conflicting app choice.
    await getTestDb()`UPDATE connect_tokens SET auth_config = auth_config || ${getTestDb().json({ appAuthProfileId: s.otherApp.id })}::jsonb WHERE token = ${token}`;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return Response.json({ access_token: 'synthetic-wrong-app-token', scope: [BASE, EXTRA].join(' ') });
      if (url === 'https://provider.example/userinfo') return Response.json({ id: 'synthetic-provider-user' });
      return originalFetch(input, init);
    }) as typeof fetch;
    const response = await connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-stale-code`, {}, {} as Env);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('auth_result=failed');
    expect(await state(s.connection.id)).toEqual(before);
  });

  it.each(['rebound', 'deleted'] as const)('rejects a reconnect callback after its connection is %s', async (change) => {
    const s = await seed();
    const result = await s.client.reauthenticate(s.connection.id) as { connect_url: string };
    const token = new URL(result.connect_url).pathname.split('/').at(-3)!;
    const sql = getTestDb();
    if (change === 'rebound') {
      const replacement = await createAuthProfile({ organizationId: s.org.id, connectorKey: KEY,
        displayName: 'Replacement account', profileKind: 'oauth_account', provider: 'synthetic',
        authData: { app_auth_profile_id: s.app.id }, status: 'active', createdBy: s.user.id });
      await sql`UPDATE connections SET auth_profile_id = ${replacement.id} WHERE id = ${s.connection.id}`;
    } else {
      await sql`UPDATE connections SET deleted_at = NOW() WHERE id = ${s.connection.id}`;
    }
    const beforeConnection = await sql`SELECT * FROM connections WHERE id = ${s.connection.id}`;
    const beforeProfile = await sql`SELECT * FROM auth_profiles WHERE id = ${s.profile.id}`;
    const beforeAccount = await sql`SELECT * FROM account WHERE id = ${s.profile.account_id}`;
    const beforeFeeds = await sql`SELECT * FROM feeds WHERE connection_id = ${s.connection.id} ORDER BY id`;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return Response.json({ access_token: 'synthetic-stale-token', scope: [BASE, OLD, EXTRA].join(' ') });
      if (url === 'https://provider.example/userinfo') return Response.json({ id: 'synthetic-provider-user' });
      return originalFetch(input, init);
    }) as typeof fetch;
    const response = await connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-stale-code`, {}, {} as Env);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('auth_result=failed');
    expect(await sql`SELECT * FROM connections WHERE id = ${s.connection.id}`).toEqual(beforeConnection);
    expect(await sql`SELECT * FROM auth_profiles WHERE id = ${s.profile.id}`).toEqual(beforeProfile);
    expect(await sql`SELECT * FROM account WHERE id = ${s.profile.account_id}`).toEqual(beforeAccount);
    expect(await sql`SELECT * FROM feeds WHERE connection_id = ${s.connection.id} ORDER BY id`).toEqual(beforeFeeds);
  });

  it("names the connector from the link's own workspace when others define the same key", async () => {
    await createTestConnectorDefinition({ key: KEY, name: 'Foreign connector',
      organization_id: (await createTestOrganization({ name: 'Foreign workspace' })).id });
    const s = await seed();
    const sql = getTestDb();
    await sql`UPDATE connector_definitions SET name = 'Own connector' WHERE organization_id = ${s.org.id} AND key = ${KEY}`;
    await sql`UPDATE connections SET display_name = NULL WHERE id = ${s.connection.id}`;
    const result = await s.client.reauthenticate(s.connection.id, { requested_scopes: [EXTRA] }) as { connect_url: string };
    const token = new URL(result.connect_url).pathname.split('/').at(-3)!;
    const page = await connectRoutes.request(`/${token}`, { headers: { accept: 'application/json' } }, {} as Env);
    expect(await page.json()).toMatchObject({ connector_key: KEY, connector_name: 'Own connector' });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return Response.json({ access_token: 'synthetic-named-token', scope: [BASE, OLD, EXTRA].join(' ') });
      if (url === 'https://provider.example/userinfo') return Response.json({ id: 'synthetic-provider-user', name: 'Synthetic user' });
      return originalFetch(input, init);
    }) as typeof fetch;
    await connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-code`, {}, {} as Env);
    const [row] = await sql`SELECT display_name FROM connections WHERE id = ${s.connection.id}`;
    expect(row.display_name).toBe('Own connector (Synthetic user)');
  });

  it('cancelling an upgrade leaves credentials, capability state and feeds untouched', async () => {
    const s = await seed();
    const before = await state(s.connection.id);
    const result = await manageAuthProfiles({ action: 'update_auth_profile', auth_profile_slug: s.profile.slug,
      requested_scopes: [EXTRA], reconnect: true }, {} as Env, s.ctx);
    expect(result).toHaveProperty('connect_url');
    const token = new URL((result as { connect_url: string }).connect_url).pathname.split('/').at(-3)!;
    // The credential-form cancel clears the profile, so it must refuse an OAuth link.
    const cancelled = await connectRoutes.request(`/${token}/cancel`, { method: 'POST' }, {} as Env);
    expect(await state(s.connection.id)).toEqual(before);
    expect(cancelled.status).toBe(400);
    const response = await connectRoutes.request(`/oauth/callback?state=${token}&error=access_denied`, {}, {} as Env);
    expect(response.status).toBe(302);
    await syncOAuthConnectionsForAuthProfile(s.org.id, s.profile.id);
    expect(await state(s.connection.id)).toEqual(before);
  });

  it('successful return updates the same records and preserves an operator-paused feed', async () => {
    const s = await seed();
    const before = await state(s.connection.id);
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return Response.json({ access_token: 'synthetic-upgraded-token', refresh_token: 'synthetic-refresh', scope: [BASE, OLD, EXTRA].join(' '), expires_in: 3600 });
      if (url === 'https://provider.example/userinfo') return Response.json({ id: 'synthetic-provider-user', name: 'Synthetic user' });
      return originalFetch(input, init);
    }) as typeof fetch;
    const result = await s.client.reauthenticate(s.connection.id, { requested_scopes: [EXTRA] }) as { connect_url: string };
    const token = new URL(result.connect_url).pathname.split('/').at(-3)!;
    const response = await connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-code`, {}, {} as Env);
    expect(response.status).toBe(302);
    const after = await state(s.connection.id);
    expect(after.connection.status).toBe('active');
    expect(after.connection.auth_data.granted_scopes).toEqual([BASE, OLD, EXTRA]);
    expect(after.connection.auth_data.requested_scopes).toEqual(expect.arrayContaining([BASE, OLD, EXTRA]));
    expect(after.connection.account_id).toBe(before.connection.account_id);
    expect(after.feeds).toEqual(before.feeds);
    expect(response.headers.get('location')).toContain(`/connectors/${KEY}/${s.connection.id}`);
  });

  it.each(['connection', 'profile'] as const)('reconnecting through a shared %s renews the account and clears only missing-permissions errors', async (target) => {
    const s = await seed();
    const sql = getTestDb();
    const second = await manageConnections({ action: 'connect', connector_key: KEY, auth_profile_slug: s.profile.slug,
      app_auth_profile_slug: s.app.slug, slug: 'synthetic-shared-account-connection' }, {} as Env, s.ctx) as { connection_id: number };
    const unrelated = await manageConnections({ action: 'connect', connector_key: KEY, auth_profile_slug: s.profile.slug,
      app_auth_profile_slug: s.app.slug, slug: 'synthetic-unrelated-error-connection' }, {} as Env, s.ctx) as { connection_id: number };
    const unrelatedError = 'Synthetic upstream sync failure';
    await sql`UPDATE connections SET error_message = ${unrelatedError} WHERE id = ${unrelated.connection_id}`;
    const ids = [s.connection.id, second.connection_id];
    await sql`UPDATE connections SET status = 'revoked' WHERE id IN (${ids[0]}, ${ids[1]})`;
    let grantedScopes = [OLD];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return Response.json({ access_token: 'synthetic-renewed-token', refresh_token: 'synthetic-renewed-refresh', scope: grantedScopes.join(' '), expires_in: 3600 });
      if (url === 'https://provider.example/userinfo') return Response.json({ id: 'synthetic-provider-user' });
      return originalFetch(input, init);
    }) as typeof fetch;
    const partial = await s.client.reauthenticate(s.connection.id) as { connect_url: string };
    const failed = await connectRoutes.request(`/oauth/callback?state=${new URL(partial.connect_url).pathname.split('/').at(-3)}&code=synthetic-partial-code`, {}, {} as Env);
    expect(new URL(failed.headers.get('location')!).searchParams.get('auth_result')).toBe('failed');
    const [pending] = await sql`SELECT status, error_message FROM connections WHERE id = ${s.connection.id}`;
    expect(pending.status).toBe('pending_auth');
    expect(pending.error_message).toContain(BASE);
    // Reconciliation must retain this diagnostic while the grant is incomplete.
    await syncOAuthConnectionsForAuthProfile(s.org.id, s.profile.id);
    expect((await sql`SELECT error_message FROM connections WHERE id = ${s.connection.id}`)[0].error_message).toBe(pending.error_message);
    grantedScopes = [BASE, OLD];
    const result = await (target === 'connection'
      ? s.client.reauthenticate(second.connection_id)
      : manageAuthProfiles({ action: 'update_auth_profile', auth_profile_slug: s.profile.slug, reconnect: true }, {} as Env, s.ctx)) as { connect_url: string };
    const token = new URL(result.connect_url).pathname.split('/').at(-3)!;
    const response = await connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-code`, {}, {} as Env);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).not.toContain('auth_result=failed');
    const service = new CredentialService(sql);
    for (const id of ids) {
      const [row] = await sql`SELECT status, auth_profile_id, error_message FROM connections WHERE id = ${id}`;
      expect(row).toMatchObject({ status: 'active', auth_profile_id: s.profile.id, error_message: null });
      expect(await service.getConnectionTokens(id, s.profile.account_id!)).toMatchObject({ accessToken: 'synthetic-renewed-token' });
    }
    expect((await sql`SELECT status, error_message FROM connections WHERE id = ${unrelated.connection_id}`)[0])
      .toEqual({ status: 'active', error_message: unrelatedError });
    const stamped = await sql`SELECT id FROM connections WHERE id IN (${ids[0]}, ${ids[1]}) AND account_id = ${s.profile.account_id}`;
    expect(stamped).toEqual([{ id: s.connection.id }]);
  });

  it('new account setup honors the explicitly selected app and optional scopes', async () => {
    const s = await seed();
    const user = await createTestUser({ name: 'Synthetic new account owner' });
    await addUserToOrganization(user.id, s.org.id, 'owner');
    const client = buildConnectionsNamespace({ ...s.ctx, userId: user.id }, {} as Env);
    const result = await client.connect({ connector_key: KEY, app_auth_profile_slug: s.app.slug, requested_scopes: [EXTRA] }) as { connection_id: number; connect_url: string };
    const response = await connectRoutes.request(new URL(result.connect_url).pathname.replace('/lobu/connect', ''), {}, {} as Env);
    const url = new URL(response.headers.get('location')!);
    expect(url.searchParams.get('client_id')).toBe('synthetic-selected-client');
    expect(url.searchParams.get('scope')?.split(' ')).toEqual(expect.arrayContaining([BASE, EXTRA]));
    const again = await client.connect({ connector_key: KEY, app_auth_profile_slug: s.app.slug, requested_scopes: [EXTRA] }) as { connection_id: number };
    expect(again.connection_id).toBe(result.connection_id);
  });

  it('does not fall back to a different app when the selected app is revoked', async () => {
    const s = await seed();
    const result = await s.client.reauthenticate(s.connection.id) as { connect_url: string };
    await updateAuthProfile({ organizationId: s.org.id, slug: s.app.slug, status: 'revoked' });
    const response = await connectRoutes.request(new URL(result.connect_url).pathname.replace('/lobu/connect', ''), {}, {} as Env);
    expect(response.status).toBe(500);
    expect(response.headers.get('location')).toBeNull();
  });

  it('rejects another member and another workspace before issuing a token', async () => {
    const s = await seed();
    const member = await createTestUser({ name: 'Synthetic other member' });
    await addUserToOrganization(member.id, s.org.id, 'member');
    const memberClient = buildConnectionsNamespace({ ...s.ctx, userId: member.id, memberRole: 'member' }, {} as Env);
    await expect(memberClient.reauthenticate(s.connection.id)).rejects.toThrow('connections you created');
    const other = await seedOwnerContext({ orgName: 'Synthetic other workspace' });
    const otherClient = buildConnectionsNamespace(other.ctx, {} as Env);
    await expect(otherClient.reauthenticate(s.connection.id)).rejects.toThrow('Connection not found');
    const [row] = await getTestDb()`SELECT COUNT(*)::int AS count FROM connect_tokens WHERE auth_profile_id = ${s.profile.id}`;
    expect(row.count).toBe(0);
  });

  it('failed token exchange preserves the working grant and returns to the exact connection', async () => {
    const s = await seed();
    const before = await state(s.connection.id);
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return originalFetch(input, init);
    }) as typeof fetch;
    const result = await s.client.reauthenticate(s.connection.id, { requested_scopes: [EXTRA] }) as { connect_url: string };
    const token = new URL(result.connect_url).pathname.split('/').at(-3)!;
    const response = await connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-failed`, {}, {} as Env);
    expect(response.headers.get('location')).toContain(`/${s.connection.id}?settings=true&auth_result=failed`);
    expect(await state(s.connection.id)).toEqual(before);
  });
  it('attributes a callback to the connect token workspace and user, so its failures count who they hit', async () => {
    const s = await seed();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return originalFetch(input, init);
    }) as typeof fetch;
    const result = await s.client.reauthenticate(s.connection.id) as { connect_url: string };
    const token = new URL(result.connect_url).pathname.split('/').at(-3)!;
    const exporter = new InMemorySpanExporter();
    await shutdownTracing();
    initTracing({ serviceName: 'oauth-callback-attribution-test', spanProcessors: [new SimpleSpanProcessor(exporter)] });
    try {
      // The callback is unauthenticated: the request span has no session to read.
      const request = createSpan('HTTP request', { 'http.request.method': 'GET' }, SpanKind.SERVER);
      await runInSpanContext(request, () => connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-failed`, {}, {} as Env));
      request?.end();
      const [span] = exporter.getFinishedSpans().filter((finished) => finished.kind === SpanKind.SERVER);
      expect(span?.attributes).toMatchObject({ 'lobu.org_id': s.org.id, 'user.id': s.user.id });
    } finally {
      await shutdownTracing();
    }
  });

  it.each([
    ['profile-owner', 200], ['profile-owner', 400],
    ['grant-owner', 200], ['grant-owner', 400],
    ['provider', 200], ['provider', 400],
  ] as const)('refuses a %s mismatch before an expired grant refresh returning HTTP %i can mutate credentials', async (target, status) => {
    const s = await seed();
    const sql = getTestDb();
    const other = await createTestUser({ name: 'Synthetic foreign grant owner' });
    if (target === 'profile-owner') {
      await sql`UPDATE auth_profiles SET created_by = ${other.id} WHERE id = ${s.profile.id}`;
      await sql`UPDATE connections SET created_by = ${other.id} WHERE id = ${s.connection.id}`;
    }
    if (target !== 'provider') await sql`UPDATE account SET "userId" = ${other.id} WHERE id = ${s.profile.account_id}`;
    if (target === 'provider') await sql`UPDATE account SET "providerId" = 'other-provider' WHERE id = ${s.profile.account_id}`;
    await sql`UPDATE account SET "refreshToken" = 'synthetic-stored-refresh', "accessTokenExpiresAt" = NOW() - INTERVAL '90 days'
      WHERE id = ${s.profile.account_id}`;
    const before = await state(s.connection.id);
    const accounts = await sql`SELECT * FROM account WHERE id = ${s.profile.account_id}`;
    const profiles = await sql`SELECT * FROM auth_profiles WHERE id = ${s.profile.id}`;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url !== 'https://provider.example/token') return originalFetch(input, init);
      return status === 200
        ? Response.json({ access_token: 'synthetic-rotated-token', refresh_token: 'synthetic-rotated-refresh', expires_in: 3600 })
        : Response.json({ error: 'invalid_grant' }, { status });
    }) as typeof fetch;

    await expect(s.client.connect({ connector_key: KEY, auth_profile_slug: s.profile.slug,
      app_auth_profile_slug: s.app.slug })).rejects.toThrow();

    expect(await sql`SELECT * FROM account WHERE id = ${s.profile.account_id}`).toEqual(accounts);
    expect(await sql`SELECT * FROM auth_profiles WHERE id = ${s.profile.id}`).toEqual(profiles);
    expect(await state(s.connection.id)).toEqual(before);
    expect(await sql`SELECT id FROM connect_tokens WHERE connection_id = ${s.connection.id}`).toHaveLength(0);
  });

  it.each(['active', 'paused'])('asks which source to renew when a rejected grant backs several %s connections', async (initial) => {
    const s = await seed();
    const sql = getTestDb();
    await sql`UPDATE connections SET status = ${initial} WHERE id = ${s.connection.id}`;
    const second = await createTestConnection({ organization_id: s.org.id, connector_key: KEY,
      created_by: s.user.id, visibility: 'private', createDefaultFeed: false });
    await sql`UPDATE connections SET auth_profile_id = ${s.profile.id}, app_auth_profile_id = ${s.app.id}, status = ${initial}
      WHERE id = ${second.id}`;
    await sql`UPDATE account SET "refreshToken" = 'synthetic-stored-refresh', "accessTokenExpiresAt" = NOW() - INTERVAL '90 days'
      WHERE id = ${s.profile.account_id}`;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return originalFetch(input, init);
    }) as typeof fetch;

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(s.client.connect({ connector_key: KEY })).rejects.toThrow(/multiple connections/);
    }
    expect(await sql`SELECT id FROM connections WHERE organization_id = ${s.org.id}`).toHaveLength(2);
  });

  it.each([
    ['active', false], ['active', true], ['paused', false], ['paused', true],
  ] as const)('renews a rejected ordinary grant on its original %s connection and feeds (select slug=%s)', async (initial, selectSlug) => {
    const s = await seed();
    const sql = getTestDb();
    await sql`UPDATE connections SET status = ${initial} WHERE id = ${s.connection.id}`;
    const before = await state(s.connection.id);
    const [original] = await sql`SELECT slug FROM connections WHERE id = ${s.connection.id}`;
    await sql`UPDATE account SET "refreshToken" = 'synthetic-stored-refresh', "accessTokenExpiresAt" = NOW() - INTERVAL '90 days'
      WHERE id = ${s.profile.account_id}`;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') {
        if (new URLSearchParams(String(init?.body)).get('grant_type') === 'refresh_token') {
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        return Response.json({ access_token: 'synthetic-renewed-token', refresh_token: 'synthetic-renewed-refresh',
          scope: [BASE, OLD].join(' '), expires_in: 3600 });
      }
      if (url === 'https://provider.example/userinfo') return Response.json({ id: 'synthetic-provider-user' });
      return originalFetch(input, init);
    }) as typeof fetch;
    const request = { connector_key: KEY, ...(selectSlug ? { slug: original.slug } : {}) };
    const result = await s.client.connect(request) as { connection_id: number; connect_url: string };
    expect(result.connection_id).toBe(s.connection.id);
    expect((await state(s.connection.id)).feeds).toEqual(before.feeds);
    const retry = await s.client.connect(request) as { connection_id: number; connect_url: string };
    expect(retry.connection_id).toBe(s.connection.id);
    const token = new URL(retry.connect_url).pathname.split('/').at(-3)!;
    const [pending] = await sql`SELECT auth_profile_id FROM connect_tokens WHERE token = ${token}`;
    expect(pending.auth_profile_id).toBe(s.profile.id);

    const response = await connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-renewal`, {}, {} as Env);

    expect(response.headers.get('location')).toContain('auth_result=connected');
    const after = await state(s.connection.id);
    expect(after.connection).toMatchObject({ status: initial, auth_profile_id: s.profile.id,
      app_auth_profile_id: s.app.id, account_id: s.profile.account_id, accessToken: 'synthetic-renewed-token' });
    expect(after.feeds).toEqual(before.feeds);
    expect(await sql`SELECT id FROM connections WHERE organization_id = ${s.org.id}`).toHaveLength(1);
    expect(await sql`SELECT id FROM auth_profiles WHERE organization_id = ${s.org.id} AND profile_kind = 'oauth_account'`).toHaveLength(1);
  });

  it.each([
    ['rejects', 'pending_auth', 400],
    ['refreshes', 'active', 200],
    ['is unavailable for', 'active', 503],
  ] as const)('connect on a saved account whose provider %s its expired grant reports %s', async (_, expected, status) => {
    const s = await seed();
    const sql = getTestDb();
    await sql`UPDATE connections SET deleted_at = NOW() WHERE id = ${s.connection.id}`;
    await sql`UPDATE account SET "refreshToken" = 'synthetic-stored-refresh', "accessTokenExpiresAt" = NOW() - INTERVAL '90 days'
      WHERE id = ${s.profile.account_id}`;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url !== 'https://provider.example/token') return originalFetch(input, init);
      return status === 200
        ? Response.json({ access_token: 'synthetic-refreshed-token', expires_in: 3600 })
        : Response.json({ error: status === 400 ? 'invalid_grant' : 'temporarily_unavailable' }, { status });
    }) as typeof fetch;

    const result = await s.client.connect({ connector_key: KEY, app_auth_profile_slug: s.app.slug }) as
      { connection_id: number; status: string; connect_url?: string };

    expect(result.status).toBe(expected);
    const [connection] = await sql`SELECT status, auth_profile_id FROM connections WHERE id = ${result.connection_id}`;
    expect(connection.status).toBe(expected);
    if (expected === 'pending_auth') {
      expect(result.connect_url).toContain('/oauth/start');
      const [profile] = await sql`SELECT status FROM auth_profiles WHERE id = ${s.profile.id}`;
      expect(profile.status).toBe('revoked');
    } else {
      expect(connection.auth_profile_id).toBe(s.profile.id);
    }
  });

  it('uses the persisted rotated refresh token on the next expiry', async () => {
    const s = await seed();
    const sql = getTestDb();
    await sql`UPDATE account SET "refreshToken" = 'synthetic-first-refresh', "accessTokenExpiresAt" = NOW() - INTERVAL '1 hour'
      WHERE id = ${s.profile.account_id}`;
    let expectedRefresh = 'synthetic-first-refresh';
    let generation = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url !== 'https://provider.example/token') return originalFetch(input, init);
      if (new URLSearchParams(String(init?.body)).get('refresh_token') !== expectedRefresh) {
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      generation++;
      expectedRefresh = `synthetic-rotated-${generation}`;
      return Response.json({ access_token: `synthetic-access-${generation}`, refresh_token: expectedRefresh, expires_in: 3600 });
    }) as typeof fetch;
    const service = new CredentialService(sql);
    const config = { tokenUrl: 'https://provider.example/token', clientId: 'synthetic-selected-client' };
    for (let step = 1; step <= 2; step++) {
      const tokens = await service.getConnectionTokens(s.connection.id, s.profile.account_id!, config);
      expect(tokens).toMatchObject({ accessToken: `synthetic-access-${step}`, refreshToken: `synthetic-rotated-${step}` });
      const [stored] = await sql`SELECT "refreshToken" FROM account WHERE id = ${s.profile.account_id}`;
      expect(stored.refreshToken).toBe(`synthetic-rotated-${step}`);
      await sql`UPDATE account SET "accessTokenExpiresAt" = NOW() - INTERVAL '1 hour' WHERE id = ${s.profile.account_id}`;
    }
  });

  it.each([
    ['invalid_grant', 400, 'revoked'],
    ['invalid_client', 401, 'active'],
    ['temporarily_unavailable', 503, 'active'],
  ] as const)('a refresh rejected with %s (HTTP %i) leaves the connection %s', async (error, status, expected) => {
    const s = await seed();
    const sql = getTestDb();
    await sql`UPDATE account SET "refreshToken" = 'synthetic-stored-refresh', "accessTokenExpiresAt" = NOW() - INTERVAL '1 hour'
      WHERE id = ${s.profile.account_id}`;
    let tokenResponse = () => Response.json({ error }, { status });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return tokenResponse();
      if (url === 'https://provider.example/userinfo') return Response.json({ id: 'synthetic-provider-user' });
      return originalFetch(input, init);
    }) as typeof fetch;
    const oauthConfig = { tokenUrl: 'https://provider.example/token', clientId: 'synthetic-selected-client',
      clientSecret: 'synthetic-selected-secret' };
    const tokens = await new CredentialService(sql).getConnectionTokens(s.connection.id, s.profile.account_id!, oauthConfig);
    if (expected === 'revoked') expect(tokens).toBeNull();
    const [row] = await sql`SELECT status FROM connections WHERE id = ${s.connection.id}`;
    expect(row.status).toBe(expected);
    const { notifications } = await listNotifications({ organizationId: s.org.id, userId: s.user.id });
    expect(notifications.some((n) => n.resource_id === String(s.connection.id))).toBe(expected === 'revoked');
    if (expected !== 'revoked') return;

    tokenResponse = () => Response.json({ access_token: 'synthetic-renewed-token', refresh_token: 'synthetic-renewed-refresh',
      scope: [BASE, OLD].join(' '), expires_in: 3600 });
    const result = await s.client.reauthenticate(s.connection.id) as { connect_url: string };
    const token = new URL(result.connect_url).pathname.split('/').at(-3)!;
    const response = await connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-code`, {}, {} as Env);
    expect(response.headers.get('location')).not.toContain('auth_result=failed');
    const [recovered] = await sql`SELECT status FROM connections WHERE id = ${s.connection.id}`;
    expect(recovered.status).toBe('active');
  });

  it('a rejected grant stays revoked through scope reconciliation until the account consents again', async () => {
    const s = await seed();
    const sql = getTestDb();
    await sql`UPDATE account SET "refreshToken" = 'synthetic-stored-refresh', "accessTokenExpiresAt" = NOW() - INTERVAL '1 hour'
      WHERE id = ${s.profile.account_id}`;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return originalFetch(input, init);
    }) as typeof fetch;
    await new CredentialService(sql).getConnectionTokens(s.connection.id, s.profile.account_id!, {
      tokenUrl: 'https://provider.example/token', clientId: 'synthetic-selected-client', clientSecret: 'synthetic-selected-secret',
    }, { rejectedAccessToken: 'synthetic-original-token' });
    // Feed and connection edits reconcile scopes; the stored scopes still look sufficient.
    await syncOAuthConnectionsForAuthProfile(s.org.id, s.profile.id);
    const [row] = await sql`SELECT status FROM connections WHERE id = ${s.connection.id}`;
    expect(row.status).toBe('revoked');
  });

  it('a rejected grant keeps its connections revoked whatever path reactivates them', async () => {
    const s = await seed();
    const sql = getTestDb();
    await sql`UPDATE account SET "refreshToken" = 'synthetic-stored-refresh', "accessTokenExpiresAt" = NOW() - INTERVAL '1 hour'
      WHERE id = ${s.profile.account_id}`;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return originalFetch(input, init);
    }) as typeof fetch;
    await new CredentialService(sql).getConnectionTokens(s.connection.id, s.profile.account_id!, {
      tokenUrl: 'https://provider.example/token', clientId: 'synthetic-selected-client', clientSecret: 'synthetic-selected-secret',
    }, { rejectedAccessToken: 'synthetic-original-token' });
    // An activation path (a status edit, or a new connection on this profile)
    // writes active, then reconciles; ordinary feed edits reconcile again.
    await sql`UPDATE connections SET status = 'active' WHERE id = ${s.connection.id}`;
    await syncOAuthConnectionsForAuthProfile(s.org.id, s.profile.id);
    await syncOAuthConnectionsForAuthProfile(s.org.id, s.profile.id);
    const [row] = await sql`SELECT c.status, ap.status AS profile_status FROM connections c
      JOIN auth_profiles ap ON ap.id = c.auth_profile_id WHERE c.id = ${s.connection.id}`;
    expect(row).toEqual({ status: 'revoked', profile_status: 'revoked' });
  });

  it('a rejected refresh racing a reconnect that holds the profile neither deadlocks nor revokes it', async () => {
    const s = await seed();
    const sql = getTestDb();
    await sql`UPDATE account SET "refreshToken" = 'synthetic-stored-refresh', "accessTokenExpiresAt" = NOW() - INTERVAL '1 hour'
      WHERE id = ${s.profile.account_id}`;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return originalFetch(input, init);
    }) as typeof fetch;
    // The reconnect callback locks the account profile first, then the connection.
    let lockConnection!: () => void;
    const mayLockConnection = new Promise<void>((resolve) => { lockConnection = resolve; });
    const reconnect = sql.begin(async (tx) => {
      await tx`SELECT id FROM auth_profiles WHERE id = ${s.profile.id} FOR UPDATE`;
      await mayLockConnection;
      await tx`SELECT id FROM connections WHERE id = ${s.connection.id} FOR UPDATE`;
      await tx`UPDATE account SET "accessToken" = 'synthetic-renewed-token', "refreshToken" = 'synthetic-renewed-refresh',
        "accessTokenExpiresAt" = NOW() + INTERVAL '1 hour', "updatedAt" = NOW() WHERE id = ${s.profile.account_id}`;
      await tx`UPDATE auth_profiles SET status = 'active' WHERE id = ${s.profile.id}`;
      await tx`UPDATE connections SET status = 'active' WHERE id = ${s.connection.id}`;
    });
    const refresh = new CredentialService(sql).getConnectionTokens(s.connection.id, s.profile.account_id!, {
      tokenUrl: 'https://provider.example/token', clientId: 'synthetic-selected-client', clientSecret: 'synthetic-selected-secret',
    }, { rejectedAccessToken: 'synthetic-original-token' });
    // The rejected refresh has committed and its revoke now waits on the profile the reconnect holds.
    await waitForBlockedQueries('auth_profiles', 1);
    lockConnection();
    const [refreshed, reconnected] = await Promise.allSettled([refresh, reconnect]);
    expect(reconnected.status).toBe('fulfilled');
    expect(refreshed.status).toBe('fulfilled');
    const [row] = await sql`SELECT c.status, ap.status AS profile_status, a."accessToken" FROM connections c
      JOIN auth_profiles ap ON ap.id = c.auth_profile_id JOIN account a ON a.id = c.account_id WHERE c.id = ${s.connection.id}`;
    expect(row).toEqual({ status: 'active', profile_status: 'active', accessToken: 'synthetic-renewed-token' });
  });

  it('reconciliation that read a connection before a revoke does not overwrite it', async () => {
    const s = await seed();
    const sql = getTestDb();
    // A rejected refresh is revoking this connection but has not committed.
    // It takes the profile, then the connection, as markGrantRejected does.
    let commitRevoke!: () => void;
    let revokeHolds!: () => void;
    const revokeMayCommit = new Promise<void>((resolve) => { commitRevoke = resolve; });
    const revokeHeld = new Promise<void>((resolve) => { revokeHolds = resolve; });
    const revoke = sql.begin(async (tx) => {
      await tx`UPDATE auth_profiles SET status = 'revoked' WHERE id = ${s.profile.id}`;
      await tx`UPDATE connections SET status = 'revoked' WHERE id = ${s.connection.id}`;
      revokeHolds();
      await revokeMayCommit;
    });
    await revokeHeld;
    // Reconciliation reads the profile as active, then waits on its lock.
    const reconcile = syncOAuthConnectionsForAuthProfile(s.org.id, s.profile.id);
    await waitForBlockedQueries('auth_profiles', 1);
    commitRevoke();
    await Promise.all([revoke, reconcile]);
    const [row] = await sql`SELECT status FROM connections WHERE id = ${s.connection.id}`;
    expect(row.status).toBe('revoked');
  });

  it('reconciliation that read a revoked profile before a reconnect does not revoke the renewed connection', async () => {
    const s = await seed();
    const sql = getTestDb();
    await sql`UPDATE auth_profiles SET status = 'revoked' WHERE id = ${s.profile.id}`;
    await sql`UPDATE connections SET status = 'revoked' WHERE id = ${s.connection.id}`;
    const [feed] = await sql`UPDATE feeds SET status = 'paused', last_error = ${OAUTH_SCOPE_PAUSE_LAST_ERROR}
      WHERE connection_id = ${s.connection.id} AND feed_key = 'items' RETURNING id`;
    // Something else holds the feed, so reconciliation stops after reading the revoked profile.
    let releaseFeed!: () => void;
    const feedMayCommit = new Promise<void>((resolve) => { releaseFeed = resolve; });
    const feedHolder = sql.begin(async (tx) => {
      await tx`SELECT id FROM feeds WHERE id = ${feed.id} FOR UPDATE`;
      await feedMayCommit;
    });
    const reconcile = syncOAuthConnectionsForAuthProfile(s.org.id, s.profile.id);
    await waitForBlockedQueries('feeds', 1);
    // Consent completes meanwhile: the callback renews the profile and its connection.
    await sql.begin(async (tx) => {
      await tx`UPDATE auth_profiles SET status = 'active', updated_at = NOW() WHERE id = ${s.profile.id}`;
      await tx`UPDATE connections SET status = 'active', updated_at = NOW() WHERE id = ${s.connection.id}`;
    });
    releaseFeed();
    await Promise.all([feedHolder, reconcile]);
    const [row] = await sql`SELECT c.status, ap.status AS profile_status FROM connections c
      JOIN auth_profiles ap ON ap.id = c.auth_profile_id WHERE c.id = ${s.connection.id}`;
    expect(row).toEqual({ status: 'active', profile_status: 'active' });
  });

  it('reconciliation that read the grant before a reconnect keeps the newly granted scopes', async () => {
    const s = await seed();
    const sql = getTestDb();
    const [feed] = await sql`UPDATE feeds SET status = 'paused', last_error = ${OAUTH_SCOPE_PAUSE_LAST_ERROR}
      WHERE connection_id = ${s.connection.id} AND feed_key = 'items' RETURNING id`;
    // Something else holds the feed, so reconciliation stops after reading the old grant.
    let releaseFeed!: () => void;
    const feedMayCommit = new Promise<void>((resolve) => { releaseFeed = resolve; });
    const feedHolder = sql.begin(async (tx) => {
      await tx`SELECT id FROM feeds WHERE id = ${feed.id} FOR UPDATE`;
      await feedMayCommit;
    });
    const reconcile = syncOAuthConnectionsForAuthProfile(s.org.id, s.profile.id);
    await waitForBlockedQueries('feeds', 1);
    // Consent adds an optional scope to the same account and profile meanwhile.
    await sql.begin(async (tx) => {
      await tx`UPDATE account SET scope = ${[BASE, OLD, EXTRA].join(' ')} WHERE id = ${s.profile.account_id}`;
      await tx`UPDATE auth_profiles SET auth_data = auth_data || ${tx.json({ granted_scopes: [BASE, OLD, EXTRA] })}
        WHERE id = ${s.profile.id}`;
    });
    releaseFeed();
    await Promise.all([feedHolder, reconcile]);
    const [profile] = await sql`SELECT status, auth_data FROM auth_profiles WHERE id = ${s.profile.id}`;
    expect(profile.status).toBe('active');
    expect([...profile.auth_data.granted_scopes].sort()).toEqual([BASE, OLD, EXTRA].sort());
  });

  it('an owner cannot reactivate a connection whose grant the provider rejected without reconnecting', async () => {
    const s = await seed();
    const sql = getTestDb();
    await sql`UPDATE account SET "accessToken" = NULL, "refreshToken" = NULL WHERE id = ${s.profile.account_id}`;
    await sql`UPDATE auth_profiles SET status = 'revoked' WHERE id = ${s.profile.id}`;
    await sql`UPDATE connections SET status = 'revoked' WHERE id = ${s.connection.id}`;
    await expect(s.client.update({ connection_id: s.connection.id, status: 'active' })).rejects.toThrow('Reconnect the connection');
    const [row] = await sql`SELECT c.status, ap.status AS profile_status FROM connections c
      JOIN auth_profiles ap ON ap.id = c.auth_profile_id WHERE c.id = ${s.connection.id}`;
    expect(row).toEqual({ status: 'revoked', profile_status: 'revoked' });
  });

  it('a rejected refresh racing a reconnect neither deadlocks nor revokes the renewed grant', async () => {
    const s = await seed();
    const sql = getTestDb();
    await sql`UPDATE account SET "refreshToken" = 'synthetic-stored-refresh', "accessTokenExpiresAt" = NOW() - INTERVAL '1 hour'
      WHERE id = ${s.profile.account_id}`;
    let started!: () => void;
    let release!: () => void;
    const providerCalled = new Promise<void>((resolve) => { started = resolve; });
    const providerAnswers = new Promise<void>((resolve) => { release = resolve; });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url !== 'https://provider.example/token') return originalFetch(input, init);
      started();
      await providerAnswers;
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    }) as typeof fetch;
    // The refresh holds the account lock while it waits for the provider.
    const refresh = new CredentialService(sql).getConnectionTokens(s.connection.id, s.profile.account_id!, {
      tokenUrl: 'https://provider.example/token', clientId: 'synthetic-selected-client', clientSecret: 'synthetic-selected-secret',
    }, { rejectedAccessToken: 'synthetic-original-token' });
    await providerCalled;
    // A reconnect callback locks the connection first, then stores the renewed grant on the account.
    let finish!: () => void;
    const reconnectMayCommit = new Promise<void>((resolve) => { finish = resolve; });
    const reconnect = sql.begin(async (tx) => {
      await tx`SELECT id FROM connections WHERE id = ${s.connection.id} FOR UPDATE`;
      await tx`UPDATE account SET "accessToken" = 'synthetic-renewed-token', "refreshToken" = 'synthetic-renewed-refresh',
        "accessTokenExpiresAt" = NOW() + INTERVAL '1 hour', "updatedAt" = NOW() WHERE id = ${s.profile.account_id}`;
      await reconnectMayCommit;
      await tx`UPDATE connections SET status = 'active', updated_at = NOW() WHERE id = ${s.connection.id}`;
    });
    await waitForBlockedQueries('account', 1);
    release();
    // The rejected refresh has committed and now waits on the connection the
    // reconnect still holds, whose renewed tokens are not yet committed.
    await waitForBlockedQueries('connections', 1);
    finish();
    const [refreshed, reconnected] = await Promise.allSettled([refresh, reconnect]);
    expect(reconnected.status).toBe('fulfilled');
    expect(refreshed.status).toBe('fulfilled');
    const [row] = await sql`SELECT c.status, a."accessToken" FROM connections c JOIN account a ON a.id = c.account_id
      WHERE c.id = ${s.connection.id}`;
    expect(row).toEqual({ status: 'active', accessToken: 'synthetic-renewed-token' });
  });

  it('members connect their own account with the workspace default, without configuring an app', async () => {
    const s = await seed();
    const member = await createTestUser({ name: 'Synthetic consenting member' });
    await addUserToOrganization(member.id, s.org.id, 'member');
    const client = buildConnectionsNamespace({ ...s.ctx, userId: member.id, memberRole: 'member' }, {} as Env);
    const denied = await client.connect({ connector_key: KEY, app_auth_profile_slug: s.app.slug }) as { status: string; setup_url: string };
    expect(denied.status).toBe('setup_required');
    expect(new URL(denied.setup_url).hash).toBe('#connector-oauth-apps');
    const result = await client.connect({ connector_key: KEY, requested_scopes: [EXTRA] }) as { connection_id: number; connect_url: string };
    const response = await connectRoutes.request(new URL(result.connect_url).pathname.replace('/lobu/connect', ''), {}, {} as Env);
    expect(new URL(response.headers.get('location')!).searchParams.get('client_id')).toBe('synthetic-other-client');
    const [row] = await getTestDb()`SELECT created_by, auth_profile_id, app_auth_profile_id, visibility FROM connections WHERE id = ${result.connection_id}`;
    expect(row.created_by).toBe(member.id);
    expect(row.auth_profile_id).toBeNull();
    expect(Number(row.app_auth_profile_id)).toBe(s.otherApp.id);
    expect(row.visibility).toBe('private');
  });

  it('multiple apps without a default require an explicit choice and create no connection', async () => {
    const s = await seed();
    await getTestDb()`UPDATE auth_profiles SET is_default_for_connector = false WHERE organization_id = ${s.org.id}`;
    const user = await createTestUser({ name: 'Synthetic choosing owner' });
    await addUserToOrganization(user.id, s.org.id, 'owner');
    const client = buildConnectionsNamespace({ ...s.ctx, userId: user.id }, {} as Env);
    const result = await client.connect({ connector_key: KEY }) as { status: string; instructions: string; setup_url: string };
    expect(result.status).toBe('setup_required');
    expect(result.instructions).toContain('Multiple OAuth apps');
    expect(new URL(result.setup_url).hash).toBe('#connector-oauth-apps');
    const [row] = await getTestDb()`SELECT COUNT(*)::int AS count FROM connections WHERE organization_id = ${s.org.id}`;
    expect(row.count).toBe(1);
  });

  it('partial consent retains connected state and reports only the missing capability scopes', async () => {
    const s = await seed();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return Response.json({ access_token: 'synthetic-partial-token', scope: [BASE, OLD].join(' '), expires_in: 3600 });
      if (url === 'https://provider.example/userinfo') return Response.json({ id: 'synthetic-provider-user' });
      return originalFetch(input, init);
    }) as typeof fetch;
    const before = await state(s.connection.id);
    const result = await s.client.reauthenticate(s.connection.id, { requested_scopes: [EXTRA] }) as { connect_url: string };
    const token = new URL(result.connect_url).pathname.split('/').at(-3)!;
    await connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-partial`, {}, {} as Env);
    const after = await state(s.connection.id);
    expect(after.connection.status).toBe('active');
    expect(after.connection.auth_data.granted_scopes).toEqual([BASE, OLD]);
    expect(after.connection.visibility).toBe(before.connection.visibility);
    expect(after.connection.created_by).toBe(before.connection.created_by);
    expect(after.connection.app_auth_profile_id).toBe(before.connection.app_auth_profile_id);
    expect(after.connection.auth_profile_id).toBe(before.connection.auth_profile_id);
    expect(after.feeds).toEqual(before.feeds);
  });

  it('renews an expired new-account authorization on the same connection', async () => {
    const s = await seed();
    const member = await createTestUser({ name: 'Synthetic retry member' });
    await addUserToOrganization(member.id, s.org.id, 'member');
    const client = buildConnectionsNamespace({ ...s.ctx, userId: member.id, memberRole: 'member' }, {} as Env);
    const first = await client.connect({ connector_key: KEY }) as { connection_id: number; connect_url: string };
    await getTestDb()`UPDATE connect_tokens SET expires_at = NOW() - INTERVAL '1 hour' WHERE connection_id = ${first.connection_id}`;
    await expireStaleConnectTokens();
    const next = await client.connect({ connector_key: KEY, requested_scopes: [EXTRA] }) as { connection_id: number; connect_url: string };
    expect(next.connection_id).toBe(first.connection_id);
    expect(next.connect_url).not.toBe(first.connect_url);
    const response = await connectRoutes.request(new URL(next.connect_url).pathname.replace('/lobu/connect', ''), {}, {} as Env);
    expect(new URL(response.headers.get('location')!).searchParams.get('scope')?.split(' ')).toContain(EXTRA);
    const [row] = await getTestDb()`SELECT COUNT(*)::int AS count FROM connections WHERE organization_id = ${s.org.id} AND created_by = ${member.id}`;
    expect(row.count).toBe(1);
  });

  it.each(['pending_auth', 'revoked', 'paused'])('reauthenticates expired profile-less OAuth in %s state', async (status) => {
    const s = await seed();
    const member = await createTestUser({ name: 'Synthetic unfinished OAuth owner' });
    await addUserToOrganization(member.id, s.org.id, 'member');
    await getTestDb()`UPDATE auth_profiles SET is_default_for_connector = false WHERE organization_id = ${s.org.id}`;
    await getTestDb()`UPDATE auth_profiles SET is_default_for_connector = true WHERE id = ${s.app.id}`;
    const client = buildConnectionsNamespace({ ...s.ctx, userId: member.id, memberRole: 'member' }, {} as Env);
    const first = await client.connect({ connector_key: KEY, app_auth_profile_slug: s.app.slug,
      requested_scopes: [OLD] }) as { connection_id: number; connect_url: string };
    expect(first).toMatchObject({ connection_id: expect.any(Number), connect_url: expect.any(String) });
    const sql = getTestDb();
    await sql`UPDATE connect_tokens SET expires_at = NOW() - INTERVAL '1 hour' WHERE connection_id = ${first.connection_id}`;
    await expireStaleConnectTokens();
    await sql`UPDATE connections SET status = ${status} WHERE id = ${first.connection_id}`;
    const [before] = await sql`SELECT auth_profile_id FROM connections WHERE id = ${first.connection_id}`;
    expect(before.auth_profile_id).toBeNull();

    const next = await client.reauthenticate(first.connection_id, { requested_scopes: [EXTRA] }) as {
      action: string; connection_id: number; status: string; connect_url: string; connect_token: string; expires_at: string;
    };
    // No auth profile exists to reference, so the recovery reuses the connect
    // action's pending-recovery contract (action:'connect', pending_auth)
    // instead of the reauthenticate shape (which requires auth_profile_slug).
    expect(next).toMatchObject({ action: 'connect', connection_id: first.connection_id,
      status: 'pending_auth', auth_type: 'oauth', connect_url: expect.any(String),
      connect_token: expect.any(String), expires_at: expect.any(String) });
    expect(next.connect_url).not.toBe(first.connect_url);
    expect(Date.parse(next.expires_at)).toBeGreaterThan(Date.now());
    const tokens = await sql`SELECT status, auth_profile_id, auth_config FROM connect_tokens
      WHERE connection_id = ${first.connection_id} ORDER BY id`;
    expect(tokens.map(token => token.status)).toEqual(['expired', 'pending']);
    expect(tokens[1].auth_profile_id).toBeNull();
    expect(tokens[1].auth_config.requestedScopes).toEqual(expect.arrayContaining([BASE, OLD, EXTRA]));
    const [after] = await sql`SELECT status, error_message, auth_profile_id, app_auth_profile_id FROM connections WHERE id = ${first.connection_id}`;
    expect(after).toMatchObject({ status: 'pending_auth', error_message: null, auth_profile_id: null,
      app_auth_profile_id: s.app.id });
    const started = await connectRoutes.request(new URL(next.connect_url).pathname.replace('/lobu/connect', ''), {}, {} as Env);
    expect(started.status).toBe(302);
    expect(new URL(started.headers.get('location')!).searchParams.get('client_id')).toBe('synthetic-selected-client');
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return Response.json({ access_token: 'synthetic-recovered-token', scope: [BASE, OLD, EXTRA].join(' ') });
      if (url === 'https://provider.example/userinfo') return Response.json({ id: 'synthetic-recovered-user' });
      return originalFetch(input, init);
    }) as typeof fetch;
    const callback = await connectRoutes.request(`/oauth/callback?state=${next.connect_token}&code=synthetic-recovered-code`, {}, {} as Env);
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).not.toContain('auth_result=failed');
    const [linked] = await sql`SELECT c.status, c.auth_profile_id, ap.profile_kind
      FROM connections c LEFT JOIN auth_profiles ap ON ap.id = c.auth_profile_id
      WHERE c.id = ${first.connection_id}`;
    expect(linked.auth_profile_id).not.toBeNull();
    expect(linked).toMatchObject({ status: 'active', profile_kind: 'oauth_account' });
    const [count] = await sql`SELECT COUNT(*)::int AS count FROM connections WHERE organization_id = ${s.org.id} AND created_by = ${member.id}`;
    expect(count.count).toBe(1);
  });

  it.each(['connect', 'reauthenticate'] as const)('rejects %s recovery when the selected OAuth provider was removed', async (action) => {
    const s = await seed();
    const sql = getTestDb();
    const user = await createTestUser({ name: 'Synthetic removed provider owner' });
    await addUserToOrganization(user.id, s.org.id, 'owner');
    const client = buildConnectionsNamespace({ ...s.ctx, userId: user.id }, {} as Env);
    const first = await client.connect({ connector_key: KEY, app_auth_profile_slug: s.app.slug }) as { connection_id: number };
    await sql`UPDATE connect_tokens SET expires_at = NOW() - INTERVAL '1 hour' WHERE connection_id = ${first.connection_id}`;
    await expireStaleConnectTokens();
    await sql`UPDATE connector_definitions SET auth_schema = jsonb_set(auth_schema, '{methods,0,provider}', '"alternate"'::jsonb)
      WHERE organization_id = ${s.org.id} AND key = ${KEY}`;
    const before = await sql`SELECT * FROM connect_tokens WHERE connection_id = ${first.connection_id} ORDER BY id`;

    await expect(action === 'connect'
      ? client.connect({ connector_key: KEY })
      : client.reauthenticate(first.connection_id)).rejects.toThrow('The OAuth provider is no longer available');

    expect(await sql`SELECT * FROM connect_tokens WHERE connection_id = ${first.connection_id} ORDER BY id`).toEqual(before);
    const [connection] = await sql`SELECT status, app_auth_profile_id FROM connections WHERE id = ${first.connection_id}`;
    expect(connection).toMatchObject({ status: 'revoked', app_auth_profile_id: s.app.id });
  });

  it('issues only one pending connect token for concurrent profile-less reauthentication', async () => {
    const s = await seed();
    const sql = getTestDb();
    const user = await createTestUser({ name: 'Synthetic concurrent reauthentication owner' });
    await addUserToOrganization(user.id, s.org.id, 'owner');
    const client = buildConnectionsNamespace({ ...s.ctx, userId: user.id }, {} as Env);
    const first = await client.connect({ connector_key: KEY, app_auth_profile_slug: s.app.slug }) as {
      connection_id: number; connect_url: string;
    };
    expect(await client.reauthenticate(first.connection_id)).toMatchObject({ connect_url: first.connect_url });
    await sql`UPDATE connect_tokens SET expires_at = NOW() - INTERVAL '1 hour' WHERE connection_id = ${first.connection_id}`;
    await expireStaleConnectTokens();
    let release!: () => void;
    let ready!: () => void;
    const held = new Promise<void>(resolve => { ready = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const holder = sql.begin(async (tx: typeof sql) => {
      await tx`SELECT id FROM connect_tokens WHERE connection_id = ${first.connection_id} FOR UPDATE`;
      ready();
      await gate;
    });
    await held;
    const replies = Promise.allSettled([
      client.reauthenticate(first.connection_id),
      client.reauthenticate(first.connection_id),
    ]);
    try {
      // Both requests must discover the expired token before either can renew it.
      await waitForBlockedQueries('connect_tokens', 2);
    } finally {
      release();
      await Promise.allSettled([holder, replies]);
    }
    const [pending] = await sql`SELECT COUNT(*)::int AS count FROM connect_tokens
      WHERE connection_id = ${first.connection_id} AND status = 'pending'`;
    expect(pending.count).toBe(1);
    const results = await replies;
    const successful = results.filter(result => result.status === 'fulfilled');
    expect(successful).toHaveLength(1);
    expect(successful[0].value).toMatchObject({ action: 'connect', connection_id: first.connection_id, status: 'pending_auth' });
    const rejected = results.find(result => result.status === 'rejected');
    expect(rejected?.reason.message).toBe('Connection setup changed. Retry connecting this account.');
    // Retrying after the competing request commits rediscovers its live link.
    expect(await client.reauthenticate(first.connection_id)).toMatchObject(successful[0].value as object);
  });

  it('keeps a clear reauthentication error for a profile-less connector without OAuth', async () => {
    const s = await seed();
    const key = 'synthetic.no-oauth';
    await createTestConnectorDefinition({ key, name: 'Synthetic no OAuth', organization_id: s.org.id,
      auth_schema: { methods: [{ type: 'none' }] } });
    const connection = await createTestConnection({ organization_id: s.org.id, connector_key: key,
      created_by: s.user.id, createDefaultFeed: false });
    await expect(s.client.reauthenticate(connection.id)).rejects.toThrow(/does not support OAuth reauthentication/);
  });

  it('surfaces get on a soft-deleted connection as a non-retryable user failure through query_sdk', async () => {
    const s = await seed();
    await getTestDb()`UPDATE connections SET status = 'paused', deleted_at = NOW() WHERE id = ${s.connection.id}`;
    const raw = await manageConnections({ action: 'get', connection_id: s.connection.id }, {} as Env, s.ctx);
    expect(JSON.parse(JSON.stringify(raw))).toEqual({ error: CONNECTION_NOT_FOUND_ERROR });
    expect(JSON.stringify(raw)).toBe(JSON.stringify({ error: CONNECTION_NOT_FOUND_ERROR }));
    const result = await getTool('query_sdk')!.handler({
      script: `export default async (_ctx, client) => client.connections.get(${s.connection.id});`,
    }, {} as Env, s.ctx);
    expect(result).toMatchObject({ success: false, error: {
      name: 'ClientSdkActionError', message: CONNECTION_NOT_FOUND_ERROR, code: 'NOT_FOUND', retryable: false,
    } });
  });

  it('retains an app binding whose connector differs from the account connector but shares its OAuth route', async () => {
    const s = await seed();
    const [{ auth_schema: route }] = await getTestDb()`
      SELECT auth_schema FROM connector_definitions WHERE organization_id = ${s.org.id} AND key = ${KEY} AND status = 'active'`;
    await createTestConnectorDefinition({ key: 'synthetic.provider-app', name: 'Synthetic app owner', organization_id: s.org.id, auth_schema: route });
    await getTestDb()`UPDATE auth_profiles SET connector_key = 'synthetic.provider-app' WHERE id = ${s.app.id}`;
    const result = await s.client.reauthenticate(s.connection.id) as { connect_url: string };
    const response = await connectRoutes.request(new URL(result.connect_url).pathname.replace('/lobu/connect', ''), {}, {} as Env);
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get('location')!).searchParams.get('client_id')).toBe('synthetic-selected-client');
  });

  it('standalone profile creation and reconnect honor an explicit app, without modifying an existing grant', async () => {
    const s = await seed();
    const created = await manageAuthProfiles({ action: 'create_auth_profile', connector_key: KEY,
      profile_kind: 'oauth_account', display_name: 'Synthetic standalone account', app_auth_profile_slug: s.app.slug,
      requested_scopes: [EXTRA] }, {} as Env, s.ctx) as { connect_url: string; auth_profile: { slug: string } };
    const started = await connectRoutes.request(new URL(created.connect_url).pathname.replace('/lobu/connect', ''), {}, {} as Env);
    expect(new URL(started.headers.get('location')!).searchParams.get('client_id')).toBe('synthetic-selected-client');
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://provider.example/token') return Response.json({ access_token: 'synthetic-standalone-token', scope: [BASE, EXTRA].join(' ') });
      if (url === 'https://provider.example/userinfo') return Response.json({ id: 'synthetic-standalone-user' });
      return originalFetch(input, init);
    }) as typeof fetch;
    const token = new URL(created.connect_url).pathname.split('/').at(-3)!;
    const completed = await connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-code`, {}, {} as Env);
    expect(completed.status).toBe(302);
    const [standalone] = await getTestDb()`SELECT auth_data FROM auth_profiles WHERE organization_id = ${s.org.id} AND slug = ${created.auth_profile.slug}`;
    expect(standalone.auth_data.app_auth_profile_id).toBe(s.app.id);
    const reconnect = await manageAuthProfiles({ action: 'update_auth_profile', auth_profile_slug: created.auth_profile.slug, reconnect: true }, {} as Env, s.ctx) as { connect_url: string };
    const restarted = await connectRoutes.request(new URL(reconnect.connect_url).pathname.replace('/lobu/connect', ''), {}, {} as Env);
    expect(new URL(restarted.headers.get('location')!).searchParams.get('client_id')).toBe('synthetic-selected-client');
    const before = await state(s.connection.id);
    const rejected = await manageAuthProfiles({ action: 'update_auth_profile', auth_profile_slug: s.profile.slug,
      app_auth_profile_slug: s.otherApp.slug, requested_scopes: [EXTRA], reconnect: true }, {} as Env, s.ctx);
    expect(rejected).toHaveProperty('error', expect.stringContaining('already bound'));
    expect(await state(s.connection.id)).toEqual(before);
  });

  describe('removing a sign-in', () => {
    const grant = async (accountId: string) => (await getTestDb()`
      SELECT "accountId", "userId", "accessToken", "refreshToken", "idToken", "accessTokenExpiresAt" FROM account WHERE id = ${accountId}`)[0];
    const remove = (s: Awaited<ReturnType<typeof seed>>, slug = s.profile.slug) =>
      manageAuthProfiles({ action: 'delete_auth_profile', auth_profile_slug: slug, force: true }, {} as Env, s.ctx);
    const storeTokens = (accountId: string, expiry = '1 hour') => getTestDb()`
      UPDATE account SET "refreshToken" = 'synthetic-stored-refresh', "idToken" = 'synthetic-id-token',
        "accessTokenExpiresAt" = NOW() + ${expiry}::interval WHERE id = ${accountId}`;
    const cleared = { accessToken: null, refreshToken: null, idToken: null, accessTokenExpiresAt: null };

    it('clears its tokens and still refuses a sign-in link issued before the removal', async () => {
      const s = await seed();
      const accountId = s.profile.account_id!;
      await storeTokens(accountId);
      const { connect_url } = await s.client.reauthenticate(s.connection.id) as { connect_url: string };
      expect(await remove(s)).toHaveProperty('deleted', true);
      // The row stays: a live connection pointing at it is what refuses the old link.
      expect(await grant(accountId)).toMatchObject({ ...cleared, userId: s.user.id });
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://provider.example/token') return Response.json({ access_token: 'synthetic-late-token', refresh_token: 'synthetic-late-refresh', scope: BASE });
        if (url === 'https://provider.example/userinfo') return Response.json({ id: 'synthetic-other-provider-user' });
        return originalFetch(input, init);
      }) as typeof fetch;
      const token = new URL(connect_url).pathname.split('/').at(-3)!;
      const late = await connectRoutes.request(`/oauth/callback?state=${token}&code=synthetic-late-code`, {}, {} as Env);
      expect(late.headers.get('location')).toContain('failed');
      const [connection] = await getTestDb()`SELECT account_id, auth_profile_id FROM connections WHERE id = ${s.connection.id}`;
      expect(connection).toEqual({ account_id: accountId, auth_profile_id: null });
      expect(await grant(accountId)).toMatchObject(cleared);
    });

    it('keeps tokens another sign-in uses until the last one is removed', async () => {
      const s = await seed();
      const accountId = s.profile.account_id!;
      await storeTokens(accountId);
      const second = await createAuthProfile({ organizationId: s.org.id, connectorKey: KEY, displayName: 'Synthetic second account',
        profileKind: 'oauth_account', provider: 'synthetic', accountId, status: 'active', createdBy: s.user.id });
      const before = await grant(accountId);
      expect(await remove(s)).toHaveProperty('deleted', true);
      expect(await grant(accountId)).toEqual(before);
      expect(await remove(s, second.slug)).toHaveProperty('deleted', true);
      expect(await grant(accountId)).toMatchObject(cleared);
    });

    it("never clears a person's own Lobu sign-in", async () => {
      const s = await seed();
      const accountId = s.profile.account_id!;
      await storeTokens(accountId);
      await getTestDb()`UPDATE account SET "accountId" = ${`synthetic-provider-user-${s.org.id}`} WHERE id = ${accountId}`;
      const before = await grant(accountId);
      expect(await remove(s)).toHaveProperty('deleted', true);
      expect(await grant(accountId)).toEqual(before);
    });

    it('clears the token a refresh stores while the removal waits for it', async () => {
      const s = await seed();
      const accountId = s.profile.account_id!;
      await storeTokens(accountId, '-1 hour');
      let answer!: () => void;
      const mayAnswer = new Promise<void>((resolve) => { answer = resolve; });
      let asked!: () => void;
      const providerAsked = new Promise<void>((resolve) => { asked = resolve; });
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url !== 'https://provider.example/token') return originalFetch(input, init);
        asked();
        await mayAnswer;
        return Response.json({ access_token: 'synthetic-rotated-token', refresh_token: 'synthetic-rotated-refresh', expires_in: 3600 });
      }) as typeof fetch;
      const refresh = new CredentialService(getTestDb()).getConnectionTokens(s.connection.id, accountId, {
        tokenUrl: 'https://provider.example/token', clientId: 'synthetic-selected-client', clientSecret: 'synthetic-selected-secret' });
      await providerAsked;
      const removal = remove(s);
      const blocked = await waitForBlockedQueries('account', 1).then(() => true, () => false);
      answer();
      expect(await refresh).toMatchObject({ accessToken: 'synthetic-rotated-token' });
      expect(await removal).toHaveProperty('deleted', true);
      expect(await grant(accountId)).toMatchObject(cleared);
      expect(blocked).toBe(true);
    });
  });

});
