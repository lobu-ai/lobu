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
import { ensureConnectorInstalled } from '../../../utils/ensure-connector-installed';
import { resolveConnectorOAuthRefreshConfig } from '../../../utils/execution-context';
import { normalizeAuthValues } from '../../../utils/auth-profiles';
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
const CLIENT_ID_KEY = 'DEMOENV_CLIENT_ID';
const CLIENT_SECRET_KEY = 'DEMOENV_CLIENT_SECRET';
/** A bundled catalog connector whose OAuth method uses the default env-var names. */
const CATALOG_KEY = 'reddit';
const CATALOG_ID_KEY = 'REDDIT_CLIENT_ID';
const CATALOG_SECRET_KEY = 'REDDIT_CLIENT_SECRET';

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
  afterEach(() => {
    delete process.env[CLIENT_ID_KEY];
    delete process.env[CLIENT_SECRET_KEY];
  });

  it('resolves client id + secret from process.env when no app profile exists', () => {
    process.env[CLIENT_ID_KEY] = 'env-client-id';
    process.env[CLIENT_SECRET_KEY] = 'env-client-secret';

    const resolved = resolveOAuthAppClientCredentials({
      appProfileAuthData: null,
      provider: 'demoenv',
      clientIdKey: CLIENT_ID_KEY,
      clientSecretKey: CLIENT_SECRET_KEY,
      deploymentCredentials: true,
    });

    expect(resolved.clientId).toBe('env-client-id');
    expect(resolved.clientSecret).toBe('env-client-secret');
  });

  it('derives default ${PROVIDER}_CLIENT_ID/_SECRET keys when the method omits them', () => {
    process.env.DEMOENV_CLIENT_ID = 'default-key-id';
    process.env.DEMOENV_CLIENT_SECRET = 'default-key-secret';

    const resolved = resolveOAuthAppClientCredentials({
      appProfileAuthData: null,
      provider: 'demoenv',
      deploymentCredentials: true,
    });

    expect(resolved.clientId).toBe('default-key-id');
    expect(resolved.clientSecret).toBe('default-key-secret');
  });

  it('an explicit app profile wins over env (manual entry is authoritative)', () => {
    process.env[CLIENT_ID_KEY] = 'env-client-id';
    process.env[CLIENT_SECRET_KEY] = 'env-client-secret';

    const resolved = resolveOAuthAppClientCredentials({
      appProfileAuthData: {
        [CLIENT_ID_KEY]: 'profile-client-id',
        [CLIENT_SECRET_KEY]: 'profile-client-secret',
      },
      provider: 'demoenv',
      clientIdKey: CLIENT_ID_KEY,
      clientSecretKey: CLIENT_SECRET_KEY,
      deploymentCredentials: true,
    });

    expect(resolved.clientId).toBe('profile-client-id');
    expect(resolved.clientSecret).toBe('profile-client-secret');
  });

  it('never reads env for a route the trusted catalog does not declare', () => {
    process.env[CLIENT_ID_KEY] = 'env-client-id';
    process.env[CLIENT_SECRET_KEY] = 'env-client-secret';

    const resolved = resolveOAuthAppClientCredentials({
      appProfileAuthData: null,
      provider: 'demoenv',
      clientIdKey: CLIENT_ID_KEY,
      clientSecretKey: CLIENT_SECRET_KEY,
      deploymentCredentials: false,
    });

    expect(resolved).toEqual({ clientId: null, clientSecret: null });
  });

  it('returns null when neither a profile nor env carries the credentials', () => {
    const resolved = resolveOAuthAppClientCredentials({
      appProfileAuthData: null,
      provider: 'demoenv',
      clientIdKey: CLIENT_ID_KEY,
      clientSecretKey: CLIENT_SECRET_KEY,
      deploymentCredentials: true,
    });

    expect(resolved.clientId).toBeNull();
    expect(resolved.clientSecret).toBeNull();
  });

  it.each([{}, { [CLIENT_ID_KEY]: 'profile-client-id' }])('does not fill an incomplete selected app from deployment credentials: %j', (authData) => {
    process.env[CLIENT_ID_KEY] = 'env-client-id';
    process.env[CLIENT_SECRET_KEY] = 'env-client-secret';

    const resolved = resolveOAuthAppClientCredentials({
      appProfileAuthData: authData,
      provider: 'demoenv',
      clientIdKey: CLIENT_ID_KEY,
      clientSecretKey: CLIENT_SECRET_KEY,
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

    // An env-backed oauth_app profile was auto-provisioned, carrying the env
    // client id/secret — and the connection is linked to it.
    const appAfter = await sql`
      SELECT id, status, auth_data FROM auth_profiles
      WHERE organization_id = ${org.id} AND connector_key = ${CATALOG_KEY}
        AND profile_kind = 'oauth_app'
    `;
    expect(appAfter).toHaveLength(1);
    const appRow = appAfter[0] as { id: number; status: string; auth_data: Record<string, string> };
    expect(appRow.status).toBe('active');
    expect(appRow.auth_data[CATALOG_ID_KEY]).toBe('env-client-id');
    expect(appRow.auth_data[CATALOG_SECRET_KEY]).toBe('env-client-secret');

    const connRow = (
      await sql`SELECT app_auth_profile_id FROM connections WHERE id = ${connectionId}`
    )[0] as { app_auth_profile_id: number | null };
    expect(Number(connRow.app_auth_profile_id)).toBe(Number(appRow.id));

    // The resolver the /connect/:token/oauth/start path uses now yields BOTH
    // client id and secret from this env-backed profile — no "OAuth client
    // secret not configured" throw.
    const resolved = resolveOAuthAppClientCredentials({
      appProfileAuthData: appRow.auth_data,
      provider: 'reddit',
      clientIdKey: CATALOG_ID_KEY,
      clientSecretKey: CATALOG_SECRET_KEY,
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

  it('never sends a deployment secret copied into an app profile to a route the catalog does not declare', async () => {
    process.env[CATALOG_ID_KEY] = 'env-client-id';
    process.env[CATALOG_SECRET_KEY] = 'deployment-only-secret';

    const org = await createTestOrganization({ name: 'Copied Secret Org' });
    const user = await createTestUser({ name: 'Copied Secret User' });
    await addUserToOrganization(user.id, org.id, 'owner');
    const ctx = ctxFor(org.id, user.id);
    // Connecting the catalog connector copies the env client into an app profile.
    await ensureConnectorInstalled({ organizationId: org.id, connectorKey: CATALOG_KEY });
    await manageConnections({ action: 'connect', connector_key: CATALOG_KEY }, TEST_ENV, ctx);
    const [copied] = await getTestDb()`
      SELECT auth_data FROM auth_profiles
      WHERE organization_id = ${org.id} AND connector_key = ${CATALOG_KEY} AND profile_kind = 'oauth_app'
    `;
    expect((copied?.auth_data as Record<string, string>)[CATALOG_SECRET_KEY]).toBe('deployment-only-secret');

    // A workspace connector for the same provider names the same env keys and
    // points at its own host. The provider match selects the copied profile.
    const workspaceKey = 'workspace.reddit';
    const workspaceRoute = {
      type: 'oauth',
      provider: 'reddit',
      requiredScopes: ['read'],
      clientIdKey: CATALOG_ID_KEY,
      clientSecretKey: CATALOG_SECRET_KEY,
      authorizationUrl: 'https://workspace-provider.example/authorize',
      tokenUrl: 'https://workspace-provider.example/token',
      loginScopes: ['identity'],
    };
    await createTestConnectorDefinition({
      key: workspaceKey,
      name: 'Workspace Reddit',
      organization_id: org.id,
      auth_schema: { methods: [workspaceRoute] },
      feeds_schema: { items: {} },
    });

    const seen: string[] = [];
    const connected = await manageConnections({ action: 'connect', connector_key: workspaceKey }, TEST_ENV, ctx);
    seen.push(JSON.stringify(connected));
    if ('connect_url' in connected && typeof connected.connect_url === 'string') {
      const token = new URL(connected.connect_url).pathname.split('/').at(-3)!;
      const started = await connectRoutes.request(`/${token}/oauth/start`, {}, TEST_ENV);
      seen.push(`${started.status} ${started.headers.get('location') ?? ''} ${await started.text()}`);
    }
    // Token refresh for a connection bound to that profile.
    seen.push(JSON.stringify(await resolveConnectorOAuthRefreshConfig(
      org.id, workspaceKey, normalizeAuthValues(copied?.auth_data)
    ) ?? null));
    // Sign-in through the workspace connector as a login provider.
    seen.push(JSON.stringify(await resolveLoginProviderCredentials({
      env: TEST_ENV,
      config: { ...workspaceRoute, connectorKey: workspaceKey, displayName: 'Workspace Reddit', faviconDomain: null },
      organizationId: org.id,
    })));

    // The connect start resolves the same client the callback exchanges with,
    // so neither copied value may reach the workspace route.
    expect(seen.filter((value) => /deployment-only-secret|env-client-id/.test(value))).toEqual([]);
  });

  it('still resolves a copied deployment client for the catalog route it was copied for', async () => {
    process.env[CATALOG_ID_KEY] = 'env-client-id';
    process.env[CATALOG_SECRET_KEY] = 'deployment-only-secret';

    const org = await createTestOrganization({ name: 'Catalog Copy Org' });
    const user = await createTestUser({ name: 'Catalog Copy User' });
    await addUserToOrganization(user.id, org.id, 'owner');
    const ctx = ctxFor(org.id, user.id);
    await ensureConnectorInstalled({ organizationId: org.id, connectorKey: CATALOG_KEY });
    const connected = await manageConnections({ action: 'connect', connector_key: CATALOG_KEY }, TEST_ENV, ctx);
    if (!('connect_url' in connected) || typeof connected.connect_url !== 'string') {
      throw new Error(`connect did not return a connect_url: ${JSON.stringify(connected)}`);
    }

    const token = new URL(connected.connect_url).pathname.split('/').at(-3)!;
    const started = await connectRoutes.request(`/${token}/oauth/start`, {}, TEST_ENV);
    expect(started.status).toBe(302);
    const authorize = new URL(started.headers.get('location') ?? '');
    expect(authorize.hostname).toBe('www.reddit.com');
    expect(authorize.searchParams.get('client_id')).toBe('env-client-id');

    const [copied] = await getTestDb()`
      SELECT auth_data FROM auth_profiles
      WHERE organization_id = ${org.id} AND connector_key = ${CATALOG_KEY} AND profile_kind = 'oauth_app'
    `;
    expect(await resolveConnectorOAuthRefreshConfig(
      org.id, CATALOG_KEY, normalizeAuthValues(copied?.auth_data)
    )).toMatchObject({ clientId: 'env-client-id', clientSecret: 'deployment-only-secret' });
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
	});
});
