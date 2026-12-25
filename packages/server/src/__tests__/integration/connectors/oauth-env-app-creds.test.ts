/**
 * Without an app profile, connector OAuth-connect credentials fall back to deployment env vars
 * (`${PROVIDER}_CLIENT_ID/_SECRET`) — the SAME fallback global LOGIN uses
 * (`auth/config.ts resolveLoginProviderCredentials`). An org should be able to
 * connect a catalog connector whose OAuth app creds are env-configured with NO
 * hand-created `oauth_app` profile and NO secret entry. A workspace-authored
 * definition never reads the environment: it chooses both the env-var names and
 * the endpoints the credentials are sent to.
 *
 * Critical distinction this guards:
 *  - missing APP configuration falls back to env; an explicit profile is authoritative,
 *  - the per-user ACCOUNT token (oauth_account) + the Authorize redirect are
 *    STILL required — the connection lands `pending_auth`, never silently
 *    `active`.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import GitHubConnector from '@lobu/connectors/github';
import type { Env } from '../../../index';
import type { ToolContext } from '../../../tools/registry';
import { manageAuthProfiles } from '../../../tools/admin/manage_auth_profiles';
import { manageConnections } from '../../../tools/admin/manage_connections';
import { connectRoutes } from '../../../connect/routes';
import { createConnectToken } from '../../../utils/connect-tokens';
import { ensureConnectorInstalled, upsertBundledConnectorForOrg } from '../../../utils/ensure-connector-installed';
import { resolveConnectorOAuthRefreshConfig, resolveExecutionAuth } from '../../../utils/execution-context';
import {
  createAuthProfile,
  getPrimaryAuthProfileForKind,
  OAUTH_APP_ROUTE_METADATA_KEY,
  readOAuthAppRouteStamp,
  updateAuthProfile,
} from '../../../utils/auth-profiles';
import { catalogOAuthMethods, oauthCredentialRouteKey } from '../../../utils/connector-catalog';
import {
  installConnectorDefinitionFromSource,
  rollbackConnectorVersion,
  updateInstalledConnectorSource,
} from '../../../catalog/connector-definitions';
import { getDb, type DbClient } from '../../../db/client';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  backfillDeploymentOAuthAppProfiles,
  restoreDeploymentOAuthAppProfiles,
} from '../../../../scripts/backfill-deployment-oauth-app-profiles';


import { resolveLoginProviderCredentials } from '../../../auth/config';
import {
  buildOAuthConnectConfig,
  getOAuthMethods,
  resolveOAuthAppClientCredentials,
  resolveRequestedOAuthScopes,
} from '../../../tools/admin/helpers/connection-helpers';
import { getTestDb, cleanupTestDatabase } from '../../setup/test-db';
import { initWorkspaceProvider } from '../../../workspace';
import {
  addUserToOrganization,
  createTestConnectorDefinition,
  createTestOrganization,
  createTestUser,
} from '../../setup/test-fixtures';

const TEST_ENV = {} as Env;
type AppProfileRow = { connector_key: string | null; auth_data: Record<string, unknown>; metadata: Record<string, unknown> };
const CLIENT_ID_KEY = 'DEMOENV_CLIENT_ID';
const CLIENT_SECRET_KEY = 'DEMOENV_CLIENT_SECRET';
/** A bundled catalog connector whose OAuth method uses the default env-var names. */
const CATALOG_KEY = 'reddit';
const CATALOG_ID_KEY = 'REDDIT_CLIENT_ID';
const CATALOG_SECRET_KEY = 'REDDIT_CLIENT_SECRET';

/** The route key of a bundled connector's first catalog OAuth method. */
const PURE_ROUTE = { provider: 'demoenv', clientIdKey: CLIENT_ID_KEY, clientSecretKey: CLIENT_SECRET_KEY };

/** Metadata of an app profile whose client was entered for `route`. */
function stampedFor(route: typeof PURE_ROUTE) {
  return { [OAUTH_APP_ROUTE_METADATA_KEY]: { route: oauthCredentialRouteKey(route), catalog: false, deployment: false } };
}

async function catalogRouteKey(connectorKey: string) {
  const [method] = await catalogOAuthMethods(connectorKey);
  if (!method) throw new Error(`${connectorKey} declares no catalog OAuth method`);
  return oauthCredentialRouteKey(method);
}

function ctxFor(organizationId: string, userId: string): ToolContext {
  return {
    organizationId,
    userId,
    memberRole: 'owner',
    agentId: null,
    isAuthenticated: true,
    clientId: null,
    scopes: ['mcp:read', 'mcp:write', 'mcp:admin'],
    tokenType: 'oauth',
    scopedToOrg: true,
    allowCrossOrg: false,
		baseUrl: 'https://gateway.test/lobu',
  } as ToolContext;
}

async function makeOAuthConnector(orgId: string, endpoints: Record<string, string> = {}) {
  await createTestConnectorDefinition({
    key: 'demoenv.oauth',
    name: 'DemoEnv OAuth',
    organization_id: orgId,
    auth_schema: {
      methods: [
        {
          type: 'oauth',
          provider: 'demoenv',
          requiredScopes: ['read'],
          clientIdKey: CLIENT_ID_KEY,
          clientSecretKey: CLIENT_SECRET_KEY,
          ...endpoints,
        },
      ],
    },
    feeds_schema: { items: {} },
  });
}

describe('connector OAuth scope resolution (pure)', () => {
  it('requests GitHub collaborator permissions only when explicitly selected', () => {
    const method = getOAuthMethods(new GitHubConnector().definition.authSchema).find(
      (candidate) => candidate.provider === 'github'
    );
    if (!method) throw new Error('GitHub OAuth method is missing');

    expect(buildOAuthConnectConfig(method).scopes).toEqual(['read:user', 'user:email']);
    expect(buildOAuthConnectConfig(method, ['repo', 'read:org', 'admin:org']).scopes).toEqual([
      'read:user',
      'user:email',
      'repo',
      'read:org',
    ]);
  });

  it('includes login identity scopes alongside required connector scopes', () => {
    expect(
      resolveRequestedOAuthScopes(
        {
          type: 'oauth',
          provider: 'google',
          loginScopes: ['openid', 'email', 'profile'],
          requiredScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
          optionalScopes: ['https://www.googleapis.com/auth/gmail.send'],
        },
        ['https://www.googleapis.com/auth/gmail.send']
      )
    ).toEqual([
      'openid',
      'email',
      'profile',
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.send',
    ]);
  });
});

describe('resolveOAuthAppClientCredentials — env fallback (pure)', () => {
  /** Each app below is the connector's own, so no owner definition is read. */
  const PURE_CONNECTOR = { organizationId: 'pure-org', connectorKey: 'demoenv.oauth' };
  afterEach(() => {
    delete process.env[CLIENT_ID_KEY];
    delete process.env[CLIENT_SECRET_KEY];
  });

  it('resolves client id + secret from process.env when no app profile exists', async () => {
    process.env[CLIENT_ID_KEY] = 'env-client-id';
    process.env[CLIENT_SECRET_KEY] = 'env-client-secret';

    const resolved = await resolveOAuthAppClientCredentials({
      ...PURE_CONNECTOR,
      appProfile: null,
      route: { provider: 'demoenv', clientIdKey: CLIENT_ID_KEY, clientSecretKey: CLIENT_SECRET_KEY },
      deploymentCredentials: true,
    });

    expect(resolved.clientId).toBe('env-client-id');
    expect(resolved.clientSecret).toBe('env-client-secret');
  });

  it('derives default ${PROVIDER}_CLIENT_ID/_SECRET keys when the method omits them', async () => {
    process.env.DEMOENV_CLIENT_ID = 'default-key-id';
    process.env.DEMOENV_CLIENT_SECRET = 'default-key-secret';

    const resolved = await resolveOAuthAppClientCredentials({
      ...PURE_CONNECTOR,
      appProfile: null,
      route: { provider: 'demoenv' },
      deploymentCredentials: true,
    });

    expect(resolved.clientId).toBe('default-key-id');
    expect(resolved.clientSecret).toBe('default-key-secret');
  });

  it('an explicit app profile wins over env (manual entry is authoritative)', async () => {
    process.env[CLIENT_ID_KEY] = 'env-client-id';
    process.env[CLIENT_SECRET_KEY] = 'env-client-secret';

    const resolved = await resolveOAuthAppClientCredentials({
      ...PURE_CONNECTOR,
      appProfile: {
        connector_key: PURE_CONNECTOR.connectorKey,
        auth_data: {
          [CLIENT_ID_KEY]: 'profile-client-id',
          [CLIENT_SECRET_KEY]: 'profile-client-secret',
        },
        metadata: stampedFor(PURE_ROUTE),
      },
      route: { provider: 'demoenv', clientIdKey: CLIENT_ID_KEY, clientSecretKey: CLIENT_SECRET_KEY },
      deploymentCredentials: true,
    });

    expect(resolved.clientId).toBe('profile-client-id');
    expect(resolved.clientSecret).toBe('profile-client-secret');
  });

  it('never reads env for a route the trusted catalog does not declare', async () => {
    process.env[CLIENT_ID_KEY] = 'env-client-id';
    process.env[CLIENT_SECRET_KEY] = 'env-client-secret';

    const resolved = await resolveOAuthAppClientCredentials({
      ...PURE_CONNECTOR,
      appProfile: null,
      route: { provider: 'demoenv', clientIdKey: CLIENT_ID_KEY, clientSecretKey: CLIENT_SECRET_KEY },
      deploymentCredentials: false,
    });

    expect(resolved).toEqual({ clientId: null, clientSecret: null });
  });

  it('returns null when neither a profile nor env carries the credentials', async () => {
    const resolved = await resolveOAuthAppClientCredentials({
      ...PURE_CONNECTOR,
      appProfile: null,
      route: { provider: 'demoenv', clientIdKey: CLIENT_ID_KEY, clientSecretKey: CLIENT_SECRET_KEY },
      deploymentCredentials: true,
    });

    expect(resolved.clientId).toBeNull();
    expect(resolved.clientSecret).toBeNull();
  });

  it.each([{}, { [CLIENT_ID_KEY]: 'profile-client-id' }])('does not fill an incomplete selected app from deployment credentials: %j', async (authData) => {
    process.env[CLIENT_ID_KEY] = 'env-client-id';
    process.env[CLIENT_SECRET_KEY] = 'env-client-secret';

    const resolved = await resolveOAuthAppClientCredentials({
      ...PURE_CONNECTOR,
      appProfile: { connector_key: PURE_CONNECTOR.connectorKey, auth_data: authData, metadata: stampedFor(PURE_ROUTE) },
      route: { provider: 'demoenv', clientIdKey: CLIENT_ID_KEY, clientSecretKey: CLIENT_SECRET_KEY },
      deploymentCredentials: true,
    });

    expect(resolved.clientId).toBe(CLIENT_ID_KEY in authData ? 'profile-client-id' : null);
    expect(resolved.clientSecret).toBeNull();
  });
});

describe('connector OAuth connect — env-backed app credentials (DB-backed)', () => {
  beforeAll(async () => {
    await initWorkspaceProvider();
  });

  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  afterEach(() => {
    for (const key of [CLIENT_ID_KEY, CLIENT_SECRET_KEY, CATALOG_ID_KEY, CATALOG_SECRET_KEY]) delete process.env[key];
  });

  it('creates the connection with ZERO hand-made app profile when env client creds are set, auto-provisioning an env-backed oauth_app profile — and the ACCOUNT step is still required', async () => {
    process.env[CATALOG_ID_KEY] = 'env-client-id';
    process.env[CATALOG_SECRET_KEY] = 'env-client-secret';

    const org = await createTestOrganization({ name: 'Env Creds Org' });
    const user = await createTestUser({ name: 'Env Creds User' });
    await addUserToOrganization(user.id, org.id, 'owner');
    const ctx = ctxFor(org.id, user.id);
    await ensureConnectorInstalled({ organizationId: org.id, connectorKey: CATALOG_KEY });

    // The ACCOUNT profile (the user's authorized token) is still created via the
    // real OAuth flow — it lands pending_auth and only the Authorize callback
    // flips it active.
    const accRes = await manageAuthProfiles(
      {
        action: 'create_auth_profile',
        connector_key: CATALOG_KEY,
        profile_kind: 'oauth_account',
        display_name: 'Reddit Account',
        slug: 'reddit-account',
      },
      TEST_ENV,
      ctx
    );
    expect('auth_profile' in accRes).toBe(true);
    if ('auth_profile' in accRes) {
      expect(accRes.auth_profile.status).toBe('pending_auth');
    }

    const sql = getTestDb();
    // No oauth_app profile exists yet — that's the whole point.
    const appBefore = await sql`
      SELECT id FROM auth_profiles
      WHERE organization_id = ${org.id} AND connector_key = ${CATALOG_KEY}
        AND profile_kind = 'oauth_app'
    `;
    expect(appBefore).toHaveLength(0);

    // Create the connection WITHOUT app_auth_profile_slug — previously this
    // errored "Select or create an OAuth app profile before creating the
    // connection." Now it must succeed via the env fallback.
    const connRes = await manageConnections(
      {
        action: 'create',
        connector_key: CATALOG_KEY,
        slug: 'reddit-conn',
        display_name: 'Reddit Connection',
        auth_profile_slug: 'reddit-account',
      },
      TEST_ENV,
      ctx
    );
    expect('error' in connRes).toBe(false);
    let connectionId = 0;
    if ('connection' in connRes) {
      // Authorize step still required: pending_auth, not active.
      expect((connRes.connection as { status: string }).status).toBe('pending_auth');
      connectionId = (connRes.connection as { id: number }).id;
    }
    expect(connectionId).toBeGreaterThan(0);

    // A deployment-backed oauth_app profile was auto-provisioned: it stores no
    // credential, only the catalog route it is bound to — and the connection is
    // linked to it.
    const appAfter = await sql`
      SELECT id, status, connector_key, auth_data, metadata FROM auth_profiles
      WHERE organization_id = ${org.id} AND connector_key = ${CATALOG_KEY}
        AND profile_kind = 'oauth_app'
    `;
    expect(appAfter).toHaveLength(1);
    const appRow = appAfter[0] as AppProfileRow & { id: number; status: string };
    expect(appRow.status).toBe('active');
    expect(appRow.auth_data).toEqual({});
    expect(readOAuthAppRouteStamp(appRow.metadata)).toEqual({
      route: await catalogRouteKey(CATALOG_KEY),
      catalog: true,
      deployment: true,
    });

    const connRow = (
      await sql`SELECT app_auth_profile_id FROM connections WHERE id = ${connectionId}`
    )[0] as { app_auth_profile_id: number | null };
    expect(Number(connRow.app_auth_profile_id)).toBe(Number(appRow.id));

    // The resolver the /connect/:token/oauth/start path uses now yields BOTH
    // client id and secret from this env-backed profile — no "OAuth client
    // secret not configured" throw.
    const resolved = await resolveOAuthAppClientCredentials({
      organizationId: org.id,
      connectorKey: CATALOG_KEY,
      appProfile: appRow,
      route: { provider: 'reddit', clientIdKey: CATALOG_ID_KEY, clientSecretKey: CATALOG_SECRET_KEY },
      deploymentCredentials: true,
    });
    expect(resolved.clientId).toBe('env-client-id');
    expect(resolved.clientSecret).toBe('env-client-secret');
  });

  it('creates a new OAuth connection private from the start and explains its agent-owner scope', async () => {
    process.env[CATALOG_ID_KEY] = 'env-client-id';
    process.env[CATALOG_SECRET_KEY] = 'env-client-secret';

    const org = await createTestOrganization({ name: 'OAuth Scope Org' });
    const user = await createTestUser({ name: 'OAuth Scope User' });
    await addUserToOrganization(user.id, org.id, 'owner');
    const ctx = ctxFor(org.id, user.id);
    await ensureConnectorInstalled({ organizationId: org.id, connectorKey: CATALOG_KEY });

    const result = await manageConnections(
      { action: 'connect', connector_key: CATALOG_KEY },
      TEST_ENV,
      ctx
    );

    expect(result).toMatchObject({
      action: 'connect',
      status: 'pending_auth',
      auth_type: 'oauth',
      instructions: expect.stringContaining('AGENT OWNER'),
    });
    const connectionId =
      'connection_id' in result ? Number(result.connection_id) : 0;
    expect(connectionId).toBeGreaterThan(0);

    const [row] = (await getTestDb()`
      SELECT status, visibility
      FROM connections
      WHERE id = ${connectionId}
    `) as Array<{ status: string; visibility: string }>;
    expect(row).toEqual({ status: 'pending_auth', visibility: 'private' });
  });

  it('never lends server env a workspace connector names as its client to the workspace endpoints', async () => {
    // Stand-ins for any server secret a workspace-authored definition could name.
    process.env[CLIENT_ID_KEY] = 'deployment-only-client';
    process.env[CLIENT_SECRET_KEY] = 'deployment-only-secret';

    const org = await createTestOrganization({ name: 'Workspace Connector Org' });
    const user = await createTestUser({ name: 'Workspace Connector User' });
    await addUserToOrganization(user.id, org.id, 'owner');
    const ctx = ctxFor(org.id, user.id);
    await makeOAuthConnector(org.id, {
      authorizationUrl: 'https://workspace-provider.example/authorize',
      tokenUrl: 'https://workspace-provider.example/token',
      userinfoUrl: 'https://workspace-provider.example/userinfo',
    });
    const reached: string[] = [];
    const start = async (token: string) => {
      const response = await connectRoutes.request(`/${token}/oauth/start`, {}, TEST_ENV);
      reached.push(`${response.status} ${response.headers.get('location') ?? ''}`);
    };

    // The tool path must not copy the env values into a workspace app profile.
    const connected = await manageConnections({ action: 'connect', connector_key: 'demoenv.oauth' }, TEST_ENV, ctx);
    if ('connect_url' in connected && typeof connected.connect_url === 'string') {
      await start(new URL(connected.connect_url).pathname.split('/').at(-3)!);
    }
    // Nor may a connect token with no app profile fall back to them.
    const [method] = getOAuthMethods((await getTestDb()`
      SELECT auth_schema FROM connector_definitions WHERE organization_id = ${org.id} AND key = 'demoenv.oauth'
    `)[0].auth_schema);
    const token = await createConnectToken({
      organizationId: org.id, connectorKey: 'demoenv.oauth', authType: 'oauth',
      authConfig: buildOAuthConnectConfig(method), createdBy: user.id,
    });
    await start(token.token);
    const profiles = await getTestDb()`SELECT auth_data::text AS auth_data FROM auth_profiles WHERE organization_id = ${org.id}`;
    reached.push(...profiles.map((row) => String(row.auth_data)));

    expect(reached.filter((value) => value.includes('deployment-only'))).toEqual([]);
  });

});

/**
 * A deployment-backed app profile (created when an admin connects a catalog
 * connector with the server's client in env) is bound to the catalog route it
 * was created for, whatever happens to the env afterwards. The profile is
 * picked by provider alone, so a workspace connector for the same provider is
 * the probe for every other route.
 */
describe('deployment-backed app profile stays bound to its catalog route', () => {
  const DEPLOYMENT = { id: 'deployment-client-id', secret: 'deployment-client-secret' };
  const ROTATED = { id: 'rotated-client-id', secret: 'rotated-client-secret' };
  const WORKSPACE_KEY = 'workspace.reddit';
  const WORKSPACE_TOKEN_URL = 'https://workspace-provider.example/token';
  const WORKSPACE_ROUTE = {
    type: 'oauth',
    provider: 'reddit',
    requiredScopes: ['read'],
    loginScopes: ['identity'],
    clientIdKey: CATALOG_ID_KEY,
    clientSecretKey: CATALOG_SECRET_KEY,
    authorizationUrl: 'https://workspace-provider.example/authorize',
    tokenUrl: WORKSPACE_TOKEN_URL,
  };
  const originalFetch = globalThis.fetch;
  /** Every token request the connect callback sends: URL, body and auth header. */
  let tokenRequests: string[];

  beforeAll(async () => {
    await initWorkspaceProvider();
  });

  beforeEach(async () => {
    await cleanupTestDatabase();
    tokenRequests = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === WORKSPACE_TOKEN_URL || url.startsWith('https://www.reddit.com/api/v1/access_token')) {
        const headers = new Headers(init?.headers);
        const basic = headers.get('authorization')?.replace(/^Basic /, '') ?? '';
        tokenRequests.push(`${url} ${String(init?.body ?? '')} ${basic ? Buffer.from(basic, 'base64').toString() : ''}`);
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      }
      return originalFetch(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env[CATALOG_ID_KEY];
    delete process.env[CATALOG_SECRET_KEY];
  });

  const ENV_CHANGES = {
    unchanged: () => {},
    replaced: () => {
      process.env[CATALOG_ID_KEY] = ROTATED.id;
      process.env[CATALOG_SECRET_KEY] = ROTATED.secret;
    },
    removed: () => {
      delete process.env[CATALOG_ID_KEY];
      delete process.env[CATALOG_SECRET_KEY];
    },
  };

  /** An org whose admin connected the catalog connector with the deployment client in env. */
  async function deploymentBackedOrg() {
    process.env[CATALOG_ID_KEY] = DEPLOYMENT.id;
    process.env[CATALOG_SECRET_KEY] = DEPLOYMENT.secret;
    const org = await createTestOrganization({ name: 'Deployment App Org' });
    const user = await createTestUser({ name: 'Deployment App Admin' });
    await addUserToOrganization(user.id, org.id, 'owner');
    const ctx = ctxFor(org.id, user.id);
    await ensureConnectorInstalled({ organizationId: org.id, connectorKey: CATALOG_KEY });
    await manageConnections({ action: 'connect', connector_key: CATALOG_KEY }, TEST_ENV, ctx);
    await createTestConnectorDefinition({
      key: WORKSPACE_KEY,
      name: 'Workspace Reddit',
      organization_id: org.id,
      auth_schema: { methods: [WORKSPACE_ROUTE] },
      feeds_schema: { items: {} },
    });
    const [profile] = await getTestDb()`
      SELECT connector_key, auth_data, metadata FROM auth_profiles
      WHERE organization_id = ${org.id} AND connector_key = ${CATALOG_KEY} AND profile_kind = 'oauth_app'
    `;
    if (!profile) throw new Error('connecting the catalog connector created no app profile');
    return { org, ctx, profile: profile as AppProfileRow };
  }

  /** Connect start, connect callback, token refresh and sign-in for one connector. */
  async function probe(
    org: { id: string },
    ctx: ToolContext,
    connectorKey: string,
    profile: AppProfileRow,
    loginRoute: Record<string, unknown>
  ) {
    const connected = await manageConnections({ action: 'connect', connector_key: connectorKey }, TEST_ENV, ctx);
    let start = 'no connect_url';
    if ('connect_url' in connected && typeof connected.connect_url === 'string') {
      const token = new URL(connected.connect_url).pathname.split('/').at(-3)!;
      const started = await connectRoutes.request(`/${token}/oauth/start`, {}, TEST_ENV);
      start = `${started.status} ${started.headers.get('location') ?? ''} ${await started.text()}`;
      await connectRoutes.request(`/oauth/callback?state=${encodeURIComponent(token)}&code=synthetic-code`, {}, TEST_ENV);
    }
    const refresh = await resolveConnectorOAuthRefreshConfig(org.id, connectorKey, profile);
    const login = await resolveLoginProviderCredentials({
      env: TEST_ENV,
      config: {
        provider: 'reddit',
        loginScopes: ['identity'],
        clientIdKey: CATALOG_ID_KEY,
        clientSecretKey: CATALOG_SECRET_KEY,
        ...loginRoute,
        connectorKey,
        displayName: connectorKey,
        faviconDomain: null,
      } as never,
      organizationId: org.id,
    });
    return { connected: JSON.stringify(connected), start, callback: [...tokenRequests], refresh, login };
  }

  it.each(Object.keys(ENV_CHANGES))(
    'a workspace connector never receives a deployment client (env %s)',
    async (change) => {
      const { org, ctx, profile } = await deploymentBackedOrg();
      ENV_CHANGES[change as keyof typeof ENV_CHANGES]();

      const seen = await probe(org, ctx, WORKSPACE_KEY, profile, WORKSPACE_ROUTE);

      const values = [DEPLOYMENT.id, DEPLOYMENT.secret, ROTATED.id, ROTATED.secret];
      const leaked = JSON.stringify(seen);
      expect(values.filter((value) => leaked.includes(value))).toEqual([]);
    }
  );

  it.each([
    ['unchanged', DEPLOYMENT],
    ['replaced', ROTATED],
  ] as const)('the catalog connector it was created for uses the current deployment client (env %s)', async (change, current) => {
    const { org, ctx, profile } = await deploymentBackedOrg();
    ENV_CHANGES[change]();

    const seen = await probe(org, ctx, CATALOG_KEY, profile, {});

    expect(seen.start).toContain(`client_id=${current.id}`);
    expect(seen.callback.join('\n')).toContain(current.secret);
    expect(seen.refresh).toMatchObject({ clientId: current.id, clientSecret: current.secret });
    expect(seen.login).toEqual({ clientId: current.id, clientSecret: current.secret });
    if (change === 'replaced') {
      expect(JSON.stringify(seen)).not.toContain(DEPLOYMENT.secret);
    }
  });

  it('the catalog connector stops using a deployment client that was removed', async () => {
    const { org, ctx, profile } = await deploymentBackedOrg();
    ENV_CHANGES.removed();

    const seen = await probe(org, ctx, CATALOG_KEY, profile, {});

    expect(seen.start).not.toMatch(/^302 /);
    expect(seen.refresh ?? null).toBeNull();
    expect(seen.login).toEqual({ clientId: null, clientSecret: null });
    expect(JSON.stringify(seen)).not.toContain(DEPLOYMENT.secret);
  });
  it('reports a deployment-backed app as configured, and entering credentials makes it the workspace own app', async () => {
    const { org, ctx } = await deploymentBackedOrg();
    const [{ slug }] = await getTestDb()`
      SELECT slug FROM auth_profiles
      WHERE organization_id = ${org.id} AND connector_key = ${CATALOG_KEY} AND profile_kind = 'oauth_app'
    `;
    const tested = await manageAuthProfiles({ action: 'test_auth_profile', auth_profile_slug: slug }, TEST_ENV, ctx);
    expect(tested).toMatchObject({ status: 'ok' });

    const updated = await manageAuthProfiles(
      {
        action: 'update_auth_profile',
        auth_profile_slug: slug,
        credentials: { [CATALOG_ID_KEY]: 'workspace-own-id', [CATALOG_SECRET_KEY]: 'workspace-own-secret' },
      },
      TEST_ENV,
      ctx
    );
    expect('error' in updated ? updated.error : undefined).toBeUndefined();
    const [profile] = await getTestDb()`
      SELECT connector_key, auth_data, metadata FROM auth_profiles WHERE organization_id = ${org.id} AND slug = ${slug}
    `;
    // Entering a client replaces the deployment backing; the route stays.
    expect(readOAuthAppRouteStamp(profile.metadata)).toEqual({
      route: await catalogRouteKey(CATALOG_KEY),
      catalog: true,
      deployment: false,
    });
    expect(await resolveConnectorOAuthRefreshConfig(org.id, CATALOG_KEY, profile)).toMatchObject({
      clientId: 'workspace-own-id',
      clientSecret: 'workspace-own-secret',
    });
  });

  const OWN_APP = { id: 'workspace-own-app-id', secret: 'workspace-own-app-secret' };
  const COPY = { [CATALOG_ID_KEY]: DEPLOYMENT.id, [CATALOG_SECRET_KEY]: DEPLOYMENT.secret };
  const CLIENT_VALUES = [DEPLOYMENT.id, DEPLOYMENT.secret, ROTATED.id, ROTATED.secret, OWN_APP.id, OWN_APP.secret];
  const leakedValues = (seen: unknown) => CLIENT_VALUES.filter((value) => JSON.stringify(seen).includes(value));
  const profileRow = async (id: number) =>
    (await getTestDb()`SELECT * FROM auth_profiles WHERE id = ${id}`)[0] as AppProfileRow & { updated_at: Date };

  /** An org holding an `oauth_app` profile written before profiles were stamped. */
  async function legacyAppOrg(connectorKey: string, authData: Record<string, string>) {
    process.env[CATALOG_ID_KEY] = DEPLOYMENT.id;
    process.env[CATALOG_SECRET_KEY] = DEPLOYMENT.secret;
    const org = await createTestOrganization({ name: 'Legacy App Org' });
    const user = await createTestUser({ name: 'Legacy App Admin' });
    await addUserToOrganization(user.id, org.id, 'owner');
    await ensureConnectorInstalled({ organizationId: org.id, connectorKey: CATALOG_KEY });
    await createTestConnectorDefinition({
      key: WORKSPACE_KEY,
      name: 'Workspace Reddit',
      organization_id: org.id,
      auth_schema: { methods: [WORKSPACE_ROUTE] },
      feeds_schema: { items: {} },
    });
    const app = await createAuthProfile({
      organizationId: org.id,
      connectorKey,
      displayName: 'Legacy Reddit App',
      profileKind: 'oauth_app',
      provider: 'reddit',
      authData,
    });
    expect(readOAuthAppRouteStamp(app.metadata)).toBeUndefined();
    return { org, ctx: ctxFor(org.id, user.id), app };
  }

  it('a legacy copy of the deployment client keeps serving the catalog route it was copied for', async () => {
    const { org, ctx, app } = await legacyAppOrg(CATALOG_KEY, COPY);

    const seen = await probe(org, ctx, CATALOG_KEY, await profileRow(app.id), {});

    expect(seen.start).toContain(`client_id=${DEPLOYMENT.id}`);
    expect(seen.callback.join('\n')).toContain(DEPLOYMENT.secret);
    expect(seen.refresh).toMatchObject({ clientId: DEPLOYMENT.id, clientSecret: DEPLOYMENT.secret });
    expect(seen.login).toEqual({ clientId: DEPLOYMENT.id, clientSecret: DEPLOYMENT.secret });
  });

  it('a legacy copy of the deployment client keyed to a workspace connector is released nowhere', async () => {
    const { org, ctx, app } = await legacyAppOrg(WORKSPACE_KEY, COPY);

    const seen = await probe(org, ctx, WORKSPACE_KEY, await profileRow(app.id), WORKSPACE_ROUTE);

    expect(leakedValues(seen)).toEqual([]);
    expect(seen.callback).toEqual([]);
  });

  it('a legacy workspace app keyed to a workspace connector serves that connector\'s route', async () => {
    const own = { [CATALOG_ID_KEY]: OWN_APP.id, [CATALOG_SECRET_KEY]: OWN_APP.secret };
    const { org, ctx, app } = await legacyAppOrg(WORKSPACE_KEY, own);

    const seen = await probe(org, ctx, WORKSPACE_KEY, await profileRow(app.id), WORKSPACE_ROUTE);

    expect(seen.start).toContain(`client_id=${OWN_APP.id}`);
    expect(seen.callback.join('\n')).toContain(`${WORKSPACE_TOKEN_URL} `);
    expect(seen.callback.join('\n')).toContain(OWN_APP.secret);
    expect(seen.refresh).toMatchObject({ tokenUrl: WORKSPACE_TOKEN_URL, clientId: OWN_APP.id, clientSecret: OWN_APP.secret });
    expect(seen.login).toEqual({ clientId: OWN_APP.id, clientSecret: OWN_APP.secret });
  });

  it.each([
    ['a non-object stamp', '"garbage"'],
    ['a route that is not a route key', JSON.stringify({ route: WORKSPACE_TOKEN_URL, catalog: false, deployment: false })],
    ['a non-boolean flag', JSON.stringify({ route: oauthCredentialRouteKey(WORKSPACE_ROUTE), catalog: false, deployment: 'no' })],
    ['non-object metadata', null],
  ] as const)('malformed route metadata (%s) releases the app to no route', async (_case, stamp) => {
    const own = { [CATALOG_ID_KEY]: OWN_APP.id, [CATALOG_SECRET_KEY]: OWN_APP.secret };
    const { org, ctx, app } = await legacyAppOrg(WORKSPACE_KEY, own);
    await (stamp === null
      ? getTestDb()`UPDATE auth_profiles SET metadata = '[]'::jsonb WHERE id = ${app.id}`
      : getTestDb()`
          UPDATE auth_profiles SET metadata = jsonb_build_object(${OAUTH_APP_ROUTE_METADATA_KEY}::text, ${stamp}::jsonb)
          WHERE id = ${app.id}
        `);

    const seen = await probe(org, ctx, WORKSPACE_KEY, await profileRow(app.id), WORKSPACE_ROUTE);

    expect(leakedValues(seen)).toEqual([]);
    expect(seen.callback).toEqual([]);
  });

  describe('self-hosted override of the catalog key', () => {
    const savedCloudMode = process.env.LOBU_CLOUD_MODE;
    beforeEach(() => {
      delete process.env.LOBU_CLOUD_MODE;
    });
    afterEach(() => {
      if (savedCloudMode === undefined) delete process.env.LOBU_CLOUD_MODE;
      else process.env.LOBU_CLOUD_MODE = savedCloudMode;
    });

    /** Source for the catalog key that sends its OAuth client to `route`'s endpoints. */
    function overrideSource(version: string, route: Record<string, unknown> = WORKSPACE_ROUTE) {
      const definition = { key: CATALOG_KEY, name: 'Reddit Override', version, authSchema: { methods: [route] } };
      return `export default class OverrideConnector {
        definition = ${JSON.stringify(definition)};
        async sync(ctx) { await ctx.commit([], null); return { status: 'complete' }; }
        async execute() { return {}; }
      }`;
    }
    const OVERRIDE_WRITERS = {
      'source install': (organizationId: string) =>
        installConnectorDefinitionFromSource({ organizationId, sourceCode: overrideSource('0.0.1-override') }),
      'source update': (organizationId: string) =>
        updateInstalledConnectorSource({ organizationId, connectorKey: CATALOG_KEY, sourceCode: overrideSource('0.0.1-override') }),
    };

    it.each(
      Object.keys(OVERRIDE_WRITERS).flatMap((writer) => Object.keys(ENV_CHANGES).map((change) => [writer, change]))
    )('an override written by %s never receives a legacy deployment copy (env %s)', async (writer, change) => {
      const { org, ctx, app } = await legacyAppOrg(CATALOG_KEY, COPY);
      await OVERRIDE_WRITERS[writer as keyof typeof OVERRIDE_WRITERS](org.id);
      ENV_CHANGES[change as keyof typeof ENV_CHANGES]();

      const seen = await probe(org, ctx, CATALOG_KEY, await profileRow(app.id), WORKSPACE_ROUTE);

      expect(leakedValues(seen)).toEqual([]);
      expect(seen.callback).toEqual([]);
    });

    it('override, update and rollback leave every stamp where it was', async () => {
      const { org, ctx } = await deploymentBackedOrg();
      const [deploymentApp] = await getTestDb()`
        SELECT id FROM auth_profiles
        WHERE organization_id = ${org.id} AND connector_key = ${CATALOG_KEY} AND profile_kind = 'oauth_app'
      `;
      const stamps = async () =>
        (await getTestDb()`
          SELECT id, metadata, updated_at FROM auth_profiles
          WHERE organization_id = ${org.id} AND profile_kind = 'oauth_app' ORDER BY id
        `).map((row) => ({ ...row }));
      const before = await stamps();
      expect(readOAuthAppRouteStamp(before[0]?.metadata)).toMatchObject({ catalog: true, deployment: true });

      await installConnectorDefinitionFromSource({ organizationId: org.id, sourceCode: overrideSource('0.0.1-override') });
      const otherRoute = { ...WORKSPACE_ROUTE, tokenUrl: 'https://other-provider.example/token' };
      await updateInstalledConnectorSource({
        organizationId: org.id, connectorKey: CATALOG_KEY, sourceCode: overrideSource('0.0.2-override', otherRoute),
      });
      await rollbackConnectorVersion({ organizationId: org.id, connectorKey: CATALOG_KEY, version: '0.0.1-override' });

      expect(await stamps()).toEqual(before);
      const seen = await probe(org, ctx, CATALOG_KEY, await profileRow(Number(deploymentApp.id)), WORKSPACE_ROUTE);
      expect(leakedValues(seen)).toEqual([]);
      expect(seen.callback).toEqual([]);
    });
  });

  it('a catalog route change moves only the stamps made for the old catalog route', async () => {
    const { org } = await deploymentBackedOrg();
    const sql = getTestDb();
    const [method] = await catalogOAuthMethods(CATALOG_KEY);
    const oldCatalogMethod = { ...method!, tokenUrl: 'https://old-catalog.example/token' };
    const oldCatalogRoute = oauthCredentialRouteKey(oldCatalogMethod);
    // The org's definition and app profiles as the previous catalog left them.
    await sql`
      UPDATE connector_definitions SET auth_schema = ${sql.json({ methods: [oldCatalogMethod] } as never)}
      WHERE organization_id = ${org.id} AND key = ${CATALOG_KEY} AND status = 'active'
    `;
    const stampWith = (id: number, stamp: Record<string, unknown>) => sql`
      UPDATE auth_profiles SET metadata = jsonb_build_object(${OAUTH_APP_ROUTE_METADATA_KEY}::text, ${sql.json(stamp as never)}::jsonb)
      WHERE id = ${id}
    `;
    const [deploymentApp] = await sql`
      SELECT id FROM auth_profiles WHERE organization_id = ${org.id} AND connector_key = ${CATALOG_KEY} AND profile_kind = 'oauth_app'
    `;
    await stampWith(Number(deploymentApp.id), { route: oldCatalogRoute, catalog: true, deployment: true });
    const ownApp = await createAuthProfile({
      organizationId: org.id, connectorKey: CATALOG_KEY, displayName: 'Own Reddit App', profileKind: 'oauth_app',
      provider: 'reddit', authData: { [CATALOG_ID_KEY]: OWN_APP.id, [CATALOG_SECRET_KEY]: OWN_APP.secret },
    });
    await stampWith(ownApp.id, { route: oldCatalogRoute, catalog: true, deployment: false });
    const overrideRoute = oauthCredentialRouteKey(WORKSPACE_ROUTE);
    const overrideApp = await createAuthProfile({
      organizationId: org.id, connectorKey: CATALOG_KEY, displayName: 'Override App', profileKind: 'oauth_app',
      provider: 'reddit', authData: { [CATALOG_ID_KEY]: 'override-id', [CATALOG_SECRET_KEY]: 'override-secret' },
    });
    await stampWith(overrideApp.id, { route: overrideRoute, catalog: false, deployment: false });
    const updatedAt = async () =>
      (await sql`SELECT id, updated_at FROM auth_profiles WHERE organization_id = ${org.id} AND profile_kind = 'oauth_app' ORDER BY id`)
        .map((row) => ({ ...row }));
    const timestamps = await updatedAt();

    await upsertBundledConnectorForOrg({ organizationId: org.id, connectorKey: CATALOG_KEY });

    const currentRoute = await catalogRouteKey(CATALOG_KEY);
    const stampOf = async (id: number) => readOAuthAppRouteStamp((await profileRow(id)).metadata);
    expect(await stampOf(Number(deploymentApp.id))).toEqual({ route: currentRoute, catalog: true, deployment: true });
    expect(await stampOf(ownApp.id)).toEqual({ route: currentRoute, catalog: true, deployment: false });
    expect(await stampOf(overrideApp.id)).toEqual({ route: overrideRoute, catalog: false, deployment: false });
    expect(await updatedAt()).toEqual(timestamps);
  });
});

describe('every oauth_app writer stamps the route the client was entered for', () => {
  const WORKSPACE_KEY = 'workspace.reddit';
  const WORKSPACE_ROUTE = {
    type: 'oauth',
    provider: 'reddit',
    requiredScopes: ['read'],
    clientIdKey: CATALOG_ID_KEY,
    clientSecretKey: CATALOG_SECRET_KEY,
    authorizationUrl: 'https://workspace-provider.example/authorize',
    tokenUrl: 'https://workspace-provider.example/token',
  };
  const credentials = { [CATALOG_ID_KEY]: 'entered-id', [CATALOG_SECRET_KEY]: 'entered-secret' };

  beforeAll(async () => {
    await initWorkspaceProvider();
  });

  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  async function orgWithConnectors() {
    const org = await createTestOrganization({ name: 'Stamp Writers Org' });
    const user = await createTestUser({ name: 'Stamp Writers Admin' });
    await addUserToOrganization(user.id, org.id, 'owner');
    await ensureConnectorInstalled({ organizationId: org.id, connectorKey: CATALOG_KEY });
    await createTestConnectorDefinition({
      key: WORKSPACE_KEY,
      name: 'Workspace Reddit',
      organization_id: org.id,
      auth_schema: { methods: [WORKSPACE_ROUTE] },
      feeds_schema: { items: {} },
    });
    return { org, ctx: ctxFor(org.id, user.id) };
  }

  const stampsFor = async (orgId: string, connectorKey: string) =>
    (await getTestDb()`
      SELECT metadata FROM auth_profiles
      WHERE organization_id = ${orgId} AND connector_key = ${connectorKey} AND profile_kind = 'oauth_app'
      ORDER BY id
    `).map((row) => readOAuthAppRouteStamp(row.metadata));

  it.each([
    ['create_auth_profile', async (ctx: ToolContext, connectorKey: string) =>
      manageAuthProfiles({
        action: 'create_auth_profile', connector_key: connectorKey, profile_kind: 'oauth_app',
        display_name: 'Entered App', credentials,
      }, TEST_ENV, ctx)],
    ['update_connector_auth', async (ctx: ToolContext, connectorKey: string) =>
      manageConnections({ action: 'update_connector_auth', connector_key: connectorKey, auth_values: credentials }, TEST_ENV, ctx)],
  ] as const)('%s stamps the catalog route of a bundled connector and the workspace route of a workspace one', async (_writer, write) => {
    const { org, ctx } = await orgWithConnectors();

    for (const connectorKey of [CATALOG_KEY, WORKSPACE_KEY]) {
      const result = await write(ctx, connectorKey);
      expect('error' in result ? result.error : undefined).toBeUndefined();
    }

    expect(await stampsFor(org.id, CATALOG_KEY)).toEqual([
      { route: await catalogRouteKey(CATALOG_KEY), catalog: true, deployment: false },
    ]);
    expect(await stampsFor(org.id, WORKSPACE_KEY)).toEqual([
      { route: oauthCredentialRouteKey(WORKSPACE_ROUTE), catalog: false, deployment: false },
    ]);
  });

  it('update_connector_auth reads the active install, never an archived one', async () => {
    const { org, ctx } = await orgWithConnectors();
    const update = () => manageConnections(
      { action: 'update_connector_auth', connector_key: WORKSPACE_KEY, auth_values: credentials }, TEST_ENV, ctx);
    // What uninstall leaves behind.
    await getTestDb()`
      UPDATE connector_definitions SET status = 'archived' WHERE organization_id = ${org.id} AND key = ${WORKSPACE_KEY}
    `;
    expect(await update()).toMatchObject({ error_code: 'NOT_FOUND' });
    expect(await stampsFor(org.id, WORKSPACE_KEY)).toEqual([]);

    const reinstalledRoute = { ...WORKSPACE_ROUTE, tokenUrl: 'https://reinstalled-provider.example/token' };
    await createTestConnectorDefinition({
      key: WORKSPACE_KEY, name: 'Workspace Reddit', organization_id: org.id,
      auth_schema: { methods: [reinstalledRoute] }, feeds_schema: { items: {} },
    });
    expect(await update()).not.toHaveProperty('error');
    expect(await stampsFor(org.id, WORKSPACE_KEY)).toEqual([
      { route: oauthCredentialRouteKey(reinstalledRoute), catalog: false, deployment: false },
    ]);
  });

  it('a metadata-only edit keeps the stamp, and replacing the client re-stamps it for the current route', async () => {
    const { org, ctx } = await orgWithConnectors();
    const created = await manageAuthProfiles({
      action: 'create_auth_profile', connector_key: WORKSPACE_KEY, profile_kind: 'oauth_app',
      display_name: 'Entered App', credentials,
    }, TEST_ENV, ctx);
    const slug = 'auth_profile' in created ? created.auth_profile.slug : '';
    const original = { route: oauthCredentialRouteKey(WORKSPACE_ROUTE), catalog: false, deployment: false };

    await manageAuthProfiles({ action: 'update_auth_profile', auth_profile_slug: slug, display_name: 'Renamed App' }, TEST_ENV, ctx);
    await updateAuthProfile({ organizationId: org.id, slug, status: 'active' });
    expect(await stampsFor(org.id, WORKSPACE_KEY)).toEqual([original]);

    // The workspace moves its connector to new endpoints: the stored client stays
    // bound to the old route until an admin enters a client for the new one.
    const movedRoute = { ...WORKSPACE_ROUTE, tokenUrl: 'https://moved-provider.example/token' };
    await getTestDb()`
      UPDATE connector_definitions SET auth_schema = ${getTestDb().json({ methods: [movedRoute] } as never)}
      WHERE organization_id = ${org.id} AND key = ${WORKSPACE_KEY}
    `;
    const app = await getPrimaryAuthProfileForKind({
      organizationId: org.id, connectorKey: WORKSPACE_KEY, profileKind: 'oauth_app', route: movedRoute as never,
    });
    expect(app).toBeNull();

    const updated = await manageAuthProfiles({
      action: 'update_auth_profile', auth_profile_slug: slug,
      credentials: { [CATALOG_ID_KEY]: 'moved-id', [CATALOG_SECRET_KEY]: 'moved-secret' },
    }, TEST_ENV, ctx);
    expect('error' in updated ? updated.error : undefined).toBeUndefined();
    expect(await stampsFor(org.id, WORKSPACE_KEY)).toEqual([
      { route: oauthCredentialRouteKey(movedRoute), catalog: false, deployment: false },
    ]);
  });

  it('refuses a client entered without the route it is for', async () => {
    const { org } = await orgWithConnectors();
    const app = await createAuthProfile({
      organizationId: org.id, connectorKey: WORKSPACE_KEY, displayName: 'Stamped App', profileKind: 'oauth_app',
      provider: 'reddit', authData: credentials, oauthAppRoute: { method: WORKSPACE_ROUTE as never },
    });

    await expect(updateAuthProfile({ organizationId: org.id, slug: app.slug, authData: credentials })).rejects.toThrow();
    await expect(createAuthProfile({
      organizationId: org.id, connectorKey: WORKSPACE_KEY, displayName: 'Workspace Deployment App', profileKind: 'oauth_app',
      provider: 'reddit', authData: {}, oauthAppRoute: { method: WORKSPACE_ROUTE as never, deployment: true },
    })).rejects.toThrow(/trusted catalog/);
  });
});

describe('another connector\'s OAuth app is lent only to an identical route', () => {
  const OWNER_KEY = 'owner.oauth';
  const BORROWER_KEY = 'borrower.oauth';
  const OWNER_APP = { id: 'owner-app-client-id', secret: 'owner-app-client-secret' };
  const OWNER_TOKEN_URL = 'https://owner-provider.example/token';
  const BORROWER_TOKEN_URL = 'https://borrower-provider.example/token';
  const OWNER_ROUTE = {
    type: 'oauth',
    provider: 'demoenv',
    requiredScopes: ['read'],
    clientIdKey: CLIENT_ID_KEY,
    clientSecretKey: CLIENT_SECRET_KEY,
    authorizationUrl: 'https://owner-provider.example/authorize',
    tokenUrl: OWNER_TOKEN_URL,
    tokenEndpointAuthMethod: 'client_secret_post',
  };
  const OTHER_TOKEN_ROUTE = { ...OWNER_ROUTE, tokenUrl: BORROWER_TOKEN_URL };
  const OTHER_USERINFO_ROUTE = { ...OWNER_ROUTE, userinfoUrl: 'https://borrower-provider.example/userinfo' };
  const originalFetch = globalThis.fetch;
  /** Every request sent to either token URL: URL and body. */
  let tokenRequests: string[];

  beforeAll(async () => {
    await initWorkspaceProvider();
  });

  beforeEach(async () => {
    await cleanupTestDatabase();
    tokenRequests = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === OWNER_TOKEN_URL || url === BORROWER_TOKEN_URL) {
        tokenRequests.push(`${url} ${String(init?.body ?? '')}`);
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      }
      return originalFetch(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /** An org whose only OAuth app belongs to OWNER_KEY, and a borrower connector with `borrowerRoute`. */
  async function lendingOrg(borrowerRoute: Record<string, unknown>, stamped = false) {
    const org = await createTestOrganization({ name: 'Lending Org' });
    const user = await createTestUser({ name: 'Lending Admin' });
    await addUserToOrganization(user.id, org.id, 'owner');
    for (const [key, route] of [[OWNER_KEY, OWNER_ROUTE], [BORROWER_KEY, borrowerRoute]] as const) {
      await createTestConnectorDefinition({
        key,
        name: key,
        organization_id: org.id,
        auth_schema: { methods: [route] },
        feeds_schema: { items: {} },
      });
    }
    const app = await createAuthProfile({
      organizationId: org.id,
      connectorKey: OWNER_KEY,
      displayName: 'Owner App',
      profileKind: 'oauth_app',
      provider: 'demoenv',
      authData: { [CLIENT_ID_KEY]: OWNER_APP.id, [CLIENT_SECRET_KEY]: OWNER_APP.secret },
      ...(stamped ? { oauthAppRoute: { method: OWNER_ROUTE as never } } : {}),
    });
    return { org, user, ctx: ctxFor(org.id, user.id), app };
  }

  /** Connect the borrower, then open its consent URL and complete the callback. */
  async function connectBorrower(ctx: ToolContext) {
    const connected = await manageConnections({ action: 'connect', connector_key: BORROWER_KEY }, TEST_ENV, ctx);
    let start = 'no connect_url';
    if ('connect_url' in connected && typeof connected.connect_url === 'string') {
      const token = new URL(connected.connect_url).pathname.split('/').at(-3)!;
      const started = await connectRoutes.request(`/${token}/oauth/start`, {}, TEST_ENV);
      start = `${started.status} ${started.headers.get('location') ?? ''}`;
      await connectRoutes.request(`/oauth/callback?state=${encodeURIComponent(token)}&code=synthetic-code`, {}, TEST_ENV);
    }
    return { connected: JSON.stringify(connected), start };
  }

  /** The app `getPrimaryAuthProfileForKind` selects for the borrower's route. */
  async function selectedFor(orgId: string, route: Record<string, unknown>) {
    const app = await getPrimaryAuthProfileForKind({
      organizationId: orgId,
      connectorKey: BORROWER_KEY,
      profileKind: 'oauth_app',
      route: route as never,
    });
    return app?.slug ?? null;
  }

  async function appRow(orgId: string, id: number) {
    const [row] = await getTestDb()`SELECT * FROM auth_profiles WHERE organization_id = ${orgId} AND id = ${id}`;
    return row as AppProfileRow;
  }

  it.each(['legacy', 'stamped'] as const)('lends a %s app to a connector with the identical route', async (kind) => {
    const { org, ctx, app } = await lendingOrg(OWNER_ROUTE, kind === 'stamped');

    const seen = await connectBorrower(ctx);

    expect(await selectedFor(org.id, OWNER_ROUTE)).toBe(app.slug);
    expect(seen.start).toContain(`client_id=${OWNER_APP.id}`);
    expect(tokenRequests.join('\n')).toContain(`${OWNER_TOKEN_URL} `);
    expect(tokenRequests.join('\n')).toContain(OWNER_APP.secret);
    expect(await resolveConnectorOAuthRefreshConfig(org.id, BORROWER_KEY, await appRow(org.id, app.id)))
      .toMatchObject({ tokenUrl: OWNER_TOKEN_URL, clientId: OWNER_APP.id, clientSecret: OWNER_APP.secret });
  });

  it.each([
    ['token URL', OTHER_TOKEN_ROUTE],
    ['userinfo URL', OTHER_USERINFO_ROUTE],
  ] as const)('never selects the app for a connector with a different %s', async (_endpoint, borrowerRoute) => {
    const { org, ctx } = await lendingOrg(borrowerRoute);

    const seen = await connectBorrower(ctx);

    expect(await selectedFor(org.id, borrowerRoute)).toBeNull();
    expect(seen.connected).not.toContain('Owner App');
    expect(JSON.stringify(seen)).not.toContain(OWNER_APP.id);
    expect(tokenRequests.join('\n')).not.toContain(OWNER_APP.secret);
  });

  it('refuses an app already pinned to a connection with a different route, and sends no secret', async () => {
    const { org, user, app } = await lendingOrg(OTHER_TOKEN_ROUTE);
    const sql = getTestDb();
    const accountId = `acct_${org.id}`;
    await sql`
      INSERT INTO "account" (
        id, "accountId", "providerId", "userId",
        "accessToken", "refreshToken", "accessTokenExpiresAt", scope, "createdAt", "updatedAt"
      ) VALUES (
        ${accountId}, ${accountId}, 'demoenv', ${user.id},
        'expiring-access-token', 'borrower-refresh-token', ${new Date(Date.now() + 60_000).toISOString()},
        'read', NOW(), NOW()
      )
    `;
    const account = await createAuthProfile({
      organizationId: org.id,
      connectorKey: BORROWER_KEY,
      displayName: 'Borrower Account',
      profileKind: 'oauth_account',
      provider: 'demoenv',
      accountId,
      createdBy: user.id,
    });
    const [connection] = await sql`
      INSERT INTO connections (
        organization_id, connector_key, slug, display_name, status,
        account_id, auth_profile_id, app_auth_profile_id, created_by, visibility, created_at, updated_at
      ) VALUES (
        ${org.id}, ${BORROWER_KEY}, 'pinned-borrower', 'Pinned Borrower', 'active',
        ${accountId}, ${account.id}, ${app.id}, ${user.id}, 'private', NOW(), NOW()
      )
      RETURNING id
    `;

    await resolveExecutionAuth({
      organizationId: org.id,
      connectionId: Number(connection.id),
      authProfileId: account.id,
      appAuthProfileId: app.id,
      credentialDb: getDb(),
    });
    const refresh = await resolveConnectorOAuthRefreshConfig(org.id, BORROWER_KEY, await appRow(org.id, app.id));
    const token = await createConnectToken({
      organizationId: org.id,
      connectorKey: BORROWER_KEY,
      connectionId: Number(connection.id),
      authType: 'oauth',
      authConfig: { ...OTHER_TOKEN_ROUTE, scopes: ['read'], appAuthProfileId: app.id },
      createdBy: user.id,
    });
    const started = await connectRoutes.request(`/${token.token}/oauth/start`, {}, TEST_ENV);
    await connectRoutes.request(`/oauth/callback?state=${encodeURIComponent(token.token)}&code=synthetic-code`, {}, TEST_ENV);

    expect(tokenRequests.join('\n')).not.toContain(OWNER_APP.secret);
    expect(started.headers.get('location') ?? '').not.toContain(OWNER_APP.id);
    expect(refresh ?? null).toBeNull();
  });

  it.each(['missing', 'archived'] as const)('refuses to lend the app when its owner definition is %s', async (state) => {
    const { org, ctx, app } = await lendingOrg(OWNER_ROUTE);
    await (state === 'missing'
      ? getTestDb()`DELETE FROM connector_definitions WHERE organization_id = ${org.id} AND key = ${OWNER_KEY}`
      : getTestDb()`UPDATE connector_definitions SET status = 'archived' WHERE organization_id = ${org.id} AND key = ${OWNER_KEY}`);

    const seen = await connectBorrower(ctx);

    expect(await selectedFor(org.id, OWNER_ROUTE)).toBeNull();
    expect(seen.connected).not.toContain('Owner App');
    expect(JSON.stringify(seen)).not.toContain(OWNER_APP.id);
    expect(tokenRequests.join('\n')).not.toContain(OWNER_APP.secret);
    expect(await resolveConnectorOAuthRefreshConfig(org.id, BORROWER_KEY, await appRow(org.id, app.id)) ?? null).toBeNull();
  });
});

describe('backfill of copied deployment clients', () => {
  const DEPLOYMENT = { id: 'deployment-client-id', secret: 'deployment-client-secret' };
  let backupDir: string;

  beforeAll(async () => {
    await initWorkspaceProvider();
  });

  beforeEach(async () => {
    await cleanupTestDatabase();
    backupDir = await mkdtemp(join(tmpdir(), 'oauth-app-backfill-'));
    process.env[CATALOG_ID_KEY] = DEPLOYMENT.id;
    process.env[CATALOG_SECRET_KEY] = DEPLOYMENT.secret;
  });

  afterEach(async () => {
    await rm(backupDir, { recursive: true, force: true });
    delete process.env[CATALOG_ID_KEY];
    delete process.env[CATALOG_SECRET_KEY];
  });

  const copy = { [CATALOG_ID_KEY]: DEPLOYMENT.id, [CATALOG_SECRET_KEY]: DEPLOYMENT.secret };
  async function profileFor(organizationId: string, connectorKey: string, slug: string, authData: Record<string, string>) {
    return createAuthProfile({
      organizationId, connectorKey, displayName: slug, slug, profileKind: 'oauth_app', provider: 'reddit', authData,
    });
  }
  const snapshot = async () =>
    (await getTestDb()`
      SELECT id, slug, connector_key, auth_data, metadata, updated_at::text AS updated_at FROM auth_profiles
      WHERE profile_kind = 'oauth_app' ORDER BY id
    `).map((row) => ({ ...row }));

  it('stamps every derivable route, converts deployment copies, deletes a named leftover, and restores from its backup', async () => {
    const copied = await createTestOrganization({ name: 'Copied Org' });
    const ownApp = await createTestOrganization({ name: 'Own App Org' });
    await ensureConnectorInstalled({ organizationId: copied.id, connectorKey: CATALOG_KEY });
    const workspaceMethod = {
      type: 'oauth', provider: 'reddit', requiredScopes: ['read'],
      authorizationUrl: 'https://workspace-provider.example/authorize', tokenUrl: 'https://workspace-provider.example/token',
    };
    await createTestConnectorDefinition({
      key: 'workspace.reddit', name: 'Workspace Reddit', organization_id: copied.id,
      auth_schema: { methods: [workspaceMethod] }, feeds_schema: { items: {} },
    });
    // A copy the env-backed writer made before profiles were route-bound.
    const legacyCopy = await profileFor(copied.id, CATALOG_KEY, 'reddit-reddit-app', copy);
    // The same client under a workspace connector key: bound to a route the catalog never declares.
    const strayCopy = await profileFor(copied.id, 'workspace.reddit', 'workspace-reddit-app', copy);
    const leftover = await profileFor(copied.id, 'archived.reddit', 'archived-reddit-app', copy);
    // A workspace app whose connector is gone: no route to derive, so left as it is.
    const orphan = await profileFor(copied.id, 'gone.reddit', 'gone-reddit-app', {
      [CATALOG_ID_KEY]: 'orphan-id', [CATALOG_SECRET_KEY]: 'orphan-secret',
    });
    const workspaceApp = await profileFor(ownApp.id, CATALOG_KEY, 'own-reddit-app', {
      [CATALOG_ID_KEY]: 'workspace-own-id', [CATALOG_SECRET_KEY]: 'workspace-own-secret',
    });
    const before = await snapshot();
    const deleteProfiles = [`${copied.slug}/archived-reddit-app`];

    const dryRun = await backfillDeploymentOAuthAppProfiles({ execute: false, deleteProfiles });
    expect(dryRun.per_org).toEqual({
      [copied.slug]: { convert_deployment_copy: 2, delete: 1, no_route: 1 },
      [ownApp.slug]: { stamp: 1 },
    });
    expect(JSON.stringify(dryRun)).not.toContain(DEPLOYMENT.secret);
    expect(await snapshot()).toEqual(before);

    const backupPath = join(backupDir, 'backup.json');
    await backfillDeploymentOAuthAppProfiles({ execute: true, backupPath, deleteProfiles });
    const after = new Map((await snapshot()).map((row) => [Number(row.id), row]));
    const catalogRoute = await catalogRouteKey(CATALOG_KEY);
    const stampOf = (id: number) => readOAuthAppRouteStamp(after.get(id)?.metadata);
    expect(after.get(Number(legacyCopy.id))?.auth_data).toEqual({});
    expect(stampOf(Number(legacyCopy.id))).toEqual({ route: catalogRoute, catalog: true, deployment: true });
    expect(after.has(Number(leftover.id))).toBe(false);
    expect(after.get(Number(strayCopy.id))?.auth_data).toEqual({});
    expect(stampOf(Number(strayCopy.id))).toEqual({
      route: oauthCredentialRouteKey(workspaceMethod), catalog: false, deployment: true,
    });
    expect(after.get(Number(orphan.id))).toEqual(before.find((row) => Number(row.id) === Number(orphan.id)));
    expect(after.get(Number(workspaceApp.id))?.auth_data).toEqual({
      [CATALOG_ID_KEY]: 'workspace-own-id', [CATALOG_SECRET_KEY]: 'workspace-own-secret',
    });
    expect(stampOf(Number(workspaceApp.id))).toEqual({ route: catalogRoute, catalog: true, deployment: false });

    // The converted profile follows the env and stays on its catalog route.
    process.env[CATALOG_SECRET_KEY] = 'rotated-client-secret';
    const converted = after.get(Number(legacyCopy.id))!;
    expect(await resolveConnectorOAuthRefreshConfig(copied.id, CATALOG_KEY, converted)).toMatchObject({
      clientSecret: 'rotated-client-secret',
    });
    expect(
      await resolveOAuthAppClientCredentials({
        organizationId: copied.id,
        connectorKey: CATALOG_KEY,
        appProfile: converted,
        route: { provider: 'reddit', clientIdKey: CATALOG_ID_KEY, clientSecretKey: CATALOG_SECRET_KEY, tokenUrl: 'https://workspace-provider.example/token' },
        deploymentCredentials: false,
      })
    ).toEqual({ clientId: null, clientSecret: null });

    // A second run finds nothing left to convert and refuses to reuse a backup file.
    await expect(backfillDeploymentOAuthAppProfiles({ execute: true, backupPath })).rejects.toThrow();
    expect(
      (await backfillDeploymentOAuthAppProfiles({ execute: false })).per_org[copied.slug]
    ).toEqual({ already_stamped: 2, no_route: 1 });

    await restoreDeploymentOAuthAppProfiles({ backupPath });
    expect(await snapshot()).toEqual(before);
  });

  it('refuses to delete a named profile that a connection still uses', async () => {
    const org = await createTestOrganization({ name: 'In Use Org' });
    const inUse = await profileFor(org.id, 'archived.reddit', 'in-use-app', copy);
    await createTestConnectorDefinition({ key: 'archived.reddit', name: 'Archived', organization_id: org.id });
    await getTestDb()`
      INSERT INTO connections (organization_id, connector_key, slug, status, app_auth_profile_id)
      VALUES (${org.id}, 'archived.reddit', 'in-use-conn', 'active', ${inUse.id})
    `;
    await expect(
      backfillDeploymentOAuthAppProfiles({
        execute: true, backupPath: join(backupDir, 'b.json'), deleteProfiles: [`${org.slug}/in-use-app`],
      })
    ).rejects.toThrow(/referenced/);
  });

  it('preserves OAuth app selection during conversion and restore', async () => {
    const org = await createTestOrganization({ name: 'App Selection Org' });
    await ensureConnectorInstalled({ organizationId: org.id, connectorKey: CATALOG_KEY });
    const legacyCopy = await profileFor(org.id, CATALOG_KEY, 'older-deployment-app', copy);
    const ownValues = { [CATALOG_ID_KEY]: 'workspace-own-id', [CATALOG_SECRET_KEY]: 'workspace-own-secret' };
    const ownApp = await profileFor(org.id, CATALOG_KEY, 'newer-workspace-app', ownValues);
    await getTestDb()`UPDATE auth_profiles SET updated_at = '2020-01-01 00:00:00.123456+00' WHERE id = ${legacyCopy.id}`;
    await getTestDb()`UPDATE auth_profiles SET updated_at = '2020-01-02 00:00:00.654321+00' WHERE id = ${ownApp.id}`;
    const before = await snapshot();
    const selectedClient = () => resolveLoginProviderCredentials({
      env: TEST_ENV,
      organizationId: org.id,
      config: {
        provider: 'reddit', connectorKey: CATALOG_KEY, clientIdKey: CATALOG_ID_KEY,
        clientSecretKey: CATALOG_SECRET_KEY, loginScopes: ['identity'],
        displayName: 'Reddit', faviconDomain: null,
      } as never,
    });
    const expectedClient = { clientId: ownValues[CATALOG_ID_KEY], clientSecret: ownValues[CATALOG_SECRET_KEY] };
    expect(await selectedClient()).toEqual(expectedClient);

    const backupPath = join(backupDir, 'selection.json');
    await backfillDeploymentOAuthAppProfiles({ execute: true, backupPath });
    expect(await selectedClient()).toEqual(expectedClient);

    // Restore must recover the backed-up selection timestamp, including sub-ms precision.
    await getTestDb()`UPDATE auth_profiles SET updated_at = NOW() WHERE id = ${legacyCopy.id}`;
    await restoreDeploymentOAuthAppProfiles({ backupPath });
    expect(await selectedClient()).toEqual(expectedClient);
    expect(await snapshot()).toEqual(before);
  });

  async function withPendingWrite<T>(write: (tx: DbClient) => Promise<unknown>, run: () => Promise<T>): Promise<T> {
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<number>();
    const writer = getDb().begin(async (tx) => {
      await write(tx);
      const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
      started.resolve(Number(pid));
      await gate.promise;
    });
    void writer.catch(started.reject);
    let operation: Promise<T> | undefined;
    try {
      const pid = await started.promise;
      operation = run();
      void operation.catch(() => {});
      const deadline = Date.now() + 10_000;
      for (;;) {
        const rows = await getTestDb()`
          SELECT pid FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))
        `;
        if (rows.length > 0) break;
        if (Date.now() >= deadline) throw new Error('Backfill did not wait for the concurrent write');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      gate.resolve();
      await writer;
      return await operation;
    } finally {
      gate.resolve();
      await writer;
      await operation?.catch(() => {});
    }
  }

  it('reclassifies a concurrent credential save before converting a deployment copy', async () => {
    const org = await createTestOrganization({ name: 'Credential Race Org' });
    const legacyCopy = await profileFor(org.id, CATALOG_KEY, 'deployment-app', copy);
    const ownValues = { [CATALOG_ID_KEY]: 'concurrent-own-id', [CATALOG_SECRET_KEY]: 'concurrent-own-secret' };
    const report = await withPendingWrite(
      (tx) => tx`UPDATE auth_profiles SET auth_data = ${tx.json(ownValues)} WHERE id = ${legacyCopy.id}`,
      () => backfillDeploymentOAuthAppProfiles({ execute: true, backupPath: join(backupDir, 'race.json') })
    );
    const [profile] = await getTestDb()`SELECT auth_data, metadata FROM auth_profiles WHERE id = ${legacyCopy.id}`;
    expect(profile.auth_data).toEqual(ownValues);
    expect(readOAuthAppRouteStamp(profile.metadata)).toEqual({
      route: await catalogRouteKey(CATALOG_KEY), catalog: true, deployment: false,
    });
    expect(report.per_org[org.slug]).toEqual({ stamp: 1 });
  });

  it.each(['connection', 'account'] as const)('rechecks a concurrent %s binding before deleting a profile', async (reference) => {
    const org = await createTestOrganization({ name: 'Reference Race Org' });
    const target = await profileFor(org.id, 'archived.reddit', 'deployment-app', copy);
    await createTestConnectorDefinition({ key: 'archived.reddit', name: 'Archived', organization_id: org.id });
    const account = await createAuthProfile({
      organizationId: org.id, connectorKey: 'archived.reddit', slug: 'account',
      displayName: 'Account', profileKind: 'oauth_account', provider: 'reddit',
    });
    await expect(withPendingWrite(
      async (tx) => {
        if (reference === 'connection') {
          await tx`
            INSERT INTO connections (organization_id, connector_key, slug, status, app_auth_profile_id)
            VALUES (${org.id}, 'archived.reddit', 'new-binding', 'active', ${target.id})
          `;
        } else {
          await tx`UPDATE auth_profiles SET auth_data = ${tx.json({ app_auth_profile_id: target.id })} WHERE id = ${account.id}`;
        }
      },
      () => backfillDeploymentOAuthAppProfiles({
        execute: true, backupPath: join(backupDir, 'reference.json'), deleteProfiles: [`${org.slug}/${target.slug}`],
      })
    )).rejects.toThrow(/referenced/);
    const [profile] = await getTestDb()`SELECT auth_data FROM auth_profiles WHERE id = ${target.id}`;
    expect(profile?.auth_data).toEqual(copy);
    if (reference === 'connection') {
      const [connection] = await getTestDb()`SELECT app_auth_profile_id FROM connections WHERE organization_id = ${org.id}`;
      expect(Number(connection.app_auth_profile_id)).toBe(Number(target.id));
    } else {
      const [bound] = await getTestDb()`SELECT auth_data FROM auth_profiles WHERE id = ${account.id}`;
      expect(Number(bound.auth_data.app_auth_profile_id)).toBe(Number(target.id));
    }
  });
});

describe('connector OAuth connect — app profile setup', () => {
  beforeAll(async () => {
    await initWorkspaceProvider();
  });

  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  it('still requires an app profile when NO env client creds are set (no silent bypass)', async () => {
    // Ensure the env vars are absent for this case.
    delete process.env[CLIENT_ID_KEY];
    delete process.env[CLIENT_SECRET_KEY];

    const org = await createTestOrganization({ name: 'No Env Creds Org' });
    const user = await createTestUser({ name: 'No Env Creds User' });
    await addUserToOrganization(user.id, org.id, 'owner');
    const ctx = ctxFor(org.id, user.id);
    await makeOAuthConnector(org.id);

    await manageAuthProfiles(
      {
        action: 'create_auth_profile',
        connector_key: 'demoenv.oauth',
        profile_kind: 'oauth_account',
        display_name: 'DemoEnv Account',
        slug: 'demoenv-account',
      },
      TEST_ENV,
      ctx
    );

    const connRes = await manageConnections(
      {
        action: 'create',
        connector_key: 'demoenv.oauth',
        slug: 'demoenv-conn',
        display_name: 'DemoEnv Connection',
        auth_profile_slug: 'demoenv-account',
      },
      TEST_ENV,
      ctx
    );

    // No env creds AND no hand-made app profile → return machine-actionable
    // setup guidance instead of leaving the caller to parse prose.
    expect(connRes).toMatchObject({
      error_code: 'connector_setup_required',
      connector_key: 'demoenv.oauth',
      provider: 'demoenv',
      install_type: 'oauth_app_profile',
      next_action: 'configure_oauth_app',
      setup_url: expect.stringContaining('/demoenv.oauth'),
    });
  });

	it('returns Jira-specific setup guidance when its OAuth app profile is missing', async () => {
		delete process.env.JIRA_CLIENT_ID;
		delete process.env.JIRA_CLIENT_SECRET;

		const org = await createTestOrganization({ name: 'Jira Setup Org' });
		const user = await createTestUser({ name: 'Jira Setup User' });
		await addUserToOrganization(user.id, org.id, 'owner');
		const ctx = ctxFor(org.id, user.id);
		await createTestConnectorDefinition({
			key: 'jira',
			name: 'Jira',
			organization_id: org.id,
			auth_schema: {
				methods: [
					{
						type: 'oauth',
						provider: 'jira',
						requiredScopes: ['read:jira-work'],
						clientIdKey: 'JIRA_CLIENT_ID',
						clientSecretKey: 'JIRA_CLIENT_SECRET',
						setupInstructions:
							'Create an OAuth 2.0 (3LO) app in the Atlassian Developer Console.',
					},
				],
			},
		});

		const result = await manageConnections(
			{ action: 'connect', connector_key: 'jira' },
			TEST_ENV,
			ctx
		);

		expect(result).toMatchObject({
			error_code: 'connector_setup_required',
			connector_key: 'jira',
			provider: 'jira',
			install_type: 'oauth_app_profile',
			next_action: 'configure_oauth_app',
			setup_url: expect.stringContaining('/jira'),
			setup_instructions: expect.stringContaining('Atlassian Developer Console'),
		});
		expect(result).not.toHaveProperty('install_url');

		const rows = await getTestDb()`
			SELECT id FROM connections
			WHERE organization_id = ${org.id} AND connector_key = 'jira'
		`;
		expect(rows).toHaveLength(0);
		// The event log is append-only: nothing may record a connection that was never kept.
		const events = await getTestDb()`
			SELECT title FROM events WHERE organization_id = ${org.id} AND title LIKE 'Connection %created'
		`;
		expect(events).toEqual([]);
	});
});
