/**
 * Managed-auth onboarding must be self-describing and usable by a brand-new
 * Lobu user. The user starts in their own workspace, discovers a lender's
 * managed OAuth offer, and creates their own consent-only grant there without
 * ever becoming a member of the public lender.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CredentialService } from '../../auth/credentials';
import { localSetupOption, publicSetupOptions } from '../../connect/setup-options';
import { primeAppInstallationMethods, getPrimedBundledMethod } from '../../gateway/installation/app-install-credentials';
import { connectRoutes } from '../../connect/routes';
import { setupRoutes } from '../../connect/setup-routes';
import type { Env } from '../../index';
import { createAuthProfile } from '../../utils/auth-profiles';
import { getWorkspaceProvider, initWorkspaceProvider } from '../../workspace';
import { joinPublicOrganization } from '../../workspace/join-public';
import { TestApiClient } from '../setup/test-mcp-client';
import { cleanupTestDatabase, getTestDb } from '../setup/test-db';
import {
  addUserToOrganization,
  createTestConnectorDefinition,
  createTestOrganization,
  createTestUser,
} from '../setup/test-fixtures';

const originalFetch = globalThis.fetch;

/** The lender's Google route: both Gmail and Calendar use it, so one app serves both. */
const MANAGED_GOOGLE_METHOD = {
  type: 'oauth' as const,
  provider: 'google',
  requiredScopes: ['openid'],
  authorizationUrl: 'https://accounts.example/authorize',
  tokenUrl: 'https://accounts.example/token',
  clientIdKey: 'GOOGLE_CLIENT_ID',
  clientSecretKey: 'GOOGLE_CLIENT_SECRET',
};

async function seedManagedGoogleOrg() {
  const org = await createTestOrganization({
    name: 'Managed Connectors',
    slug: 'managed-connectors',
    visibility: 'public',
  });

  for (const [key, name] of [
    ['google.gmail', 'Gmail'],
    ['google.calendar', 'Google Calendar'],
  ] as const) {
    await createTestConnectorDefinition({
      key,
      name,
      organization_id: org.id,
      auth_schema: { methods: [MANAGED_GOOGLE_METHOD] },
      feeds_schema: { items: {} },
    });
  }

  // A connector-bound Google app is provider-wide, so it can serve both Gmail
  // and Calendar. Discovery must mirror the runtime profile resolver.
  await createAuthProfile({
    organizationId: org.id,
    connectorKey: 'google.gmail',
    displayName: 'Managed Google App',
    profileKind: 'oauth_app',
    provider: 'google',
    authData: {
      GOOGLE_CLIENT_ID: 'managed-client-id',
      GOOGLE_CLIENT_SECRET: 'managed-client-secret',
    },
    oauthAppRoute: { method: MANAGED_GOOGLE_METHOD },
  });

  // The OAuth app is provider-wide, but this connector prefers env auth. It
  // must not be advertised because a bare managed connect would follow the env
  // path rather than start provider consent.
  await createTestConnectorDefinition({
    key: 'google.env-first',
    name: 'Google env-first',
    organization_id: org.id,
    auth_schema: {
      methods: [
        { type: 'env_keys', fields: [{ key: 'GOOGLE_TOKEN' }] },
        {
          type: 'oauth',
          provider: 'google',
          requiredScopes: ['openid'],
          authorizationUrl: 'https://accounts.example/authorize',
          tokenUrl: 'https://accounts.example/token',
          clientIdKey: 'GOOGLE_CLIENT_ID',
          clientSecretKey: 'GOOGLE_CLIENT_SECRET',
        },
      ],
    },
    feeds_schema: { items: {} },
  });

  return org;
}

async function seedHybridManagedConnector(organizationId: string) {
  await createTestConnectorDefinition({
    key: 'hybrid.oauth',
    name: 'Hybrid OAuth',
    organization_id: organizationId,
    auth_schema: {
      methods: [
        { type: 'app_installation', provider: 'hybrid' },
        {
          type: 'oauth',
          provider: 'hybrid',
          requiredScopes: ['profile'],
          authorizationUrl: 'https://hybrid.example/authorize',
          tokenUrl: 'https://hybrid.example/token',
          clientIdKey: 'HYBRID_CLIENT_ID',
          clientSecretKey: 'HYBRID_CLIENT_SECRET',
        },
      ],
    },
    feeds_schema: { items: {} },
  });
  await createAuthProfile({
    organizationId,
    connectorKey: 'hybrid.oauth',
    displayName: 'Managed Hybrid App',
    profileKind: 'oauth_app',
    provider: 'hybrid',
    authData: {
      HYBRID_CLIENT_ID: 'hybrid-client-id',
      HYBRID_CLIENT_SECRET: 'hybrid-client-secret',
    },
  });
}

describe('managed-auth onboarding', () => {
  beforeAll(async () => {
    await initWorkspaceProvider();
  });

  beforeEach(async () => {
    await cleanupTestDatabase();
    process.env.LOBU_MANAGED_AUTH_ORGS = 'managed-connectors';
  });

  afterEach(() => {
    delete process.env.LOBU_MANAGED_AUTH_ORGS;
    globalThis.fetch = originalFetch;
  });

  it('offers a configured bundled app before the catalog connector is installed', async () => {
    const org = await createTestOrganization({ slug: 'catalog-setup-test' });
    await primeAppInstallationMethods([{ connectorKey: 'github', provider: 'github' }]);
    const method = getPrimedBundledMethod('github', 'github');
    expect(method).toBeTruthy();
    const keys = [method!.appIdKey!, method!.privateKeyKey!, method!.appSlugKey!];
    const previous = keys.map((key) => process.env[key]);
    try {
      for (const key of keys) process.env[key] = 'synthetic-app-value';
      expect(await localSetupOption(org.id, 'github', 'https://gateway.example')).toMatchObject({
        kind: 'local',
        configured: true,
        url: 'https://gateway.example/lobu/github/app/install',
      });
      delete process.env[keys[0]];
      expect(await localSetupOption(org.id, 'github', 'https://gateway.example')).toMatchObject({
        configured: false,
      });
      await createTestConnectorDefinition({
        key: 'github',
        name: 'Org override',
        organization_id: org.id,
        auth_schema: { methods: [] },
      });
      expect(await localSetupOption(org.id, 'github', 'https://gateway.example')).toBeNull();
    } finally {
      keys.forEach((key, i) => {
        if (previous[i] === undefined) delete process.env[key];
        else process.env[key] = previous[i];
      });
    }
  });

  it('reports local OAuth readiness from active provider-wide app profiles', async () => {
    const org = await seedManagedGoogleOrg();
    expect(
      await localSetupOption(org.id, 'google.calendar', 'https://gateway.example')
    ).toMatchObject({
      kind: 'local',
      configured: true,
      url: `https://gateway.example/${org.slug}/connectors/google.calendar`,
    });
    const sql = getTestDb();
    await sql`UPDATE auth_profiles SET status = 'revoked' WHERE organization_id = ${org.id} AND provider = 'google'`;
    expect(
      await localSetupOption(org.id, 'google.calendar', 'https://gateway.example')
    ).toMatchObject({ configured: false });
  });

  it('publishes only named lenders\' live setup offers with no app secrets', async () => {
    const managed = await seedManagedGoogleOrg();
    const first = await publicSetupOptions('google.gmail', 'https://gateway.example');
    expect(first.options).toHaveLength(1);
    expect(first.options[0]).toMatchObject({
      kind: 'managed_oauth',
      configured: true,
      execution: 'local',
      managed_by_org: managed.slug,
    });
    expect(first.options[0].url).toContain('/connect/managed?');
    expect(JSON.stringify(first)).not.toContain('managed-client-secret');
    expect(JSON.stringify(first)).not.toContain('managed-client-id');
    // A private lender makes no offer.
    const sql = getTestDb();
    await sql`UPDATE "organization" SET visibility = 'private' WHERE id = ${managed.id}`;
    expect((await publicSetupOptions('google.gmail', 'https://gateway.example')).options).toEqual([]);
    await sql`UPDATE "organization" SET visibility = 'public' WHERE id = ${managed.id}`;
    process.env.LOBU_MANAGED_AUTH_ORGS = 'some-other-lender';
    expect((await publicSetupOptions('google.gmail', 'https://gateway.example')).options).toEqual([]);
  });

  it('removes the advertised choice when its app is disabled', async () => {
    const managed = await seedManagedGoogleOrg();
    const sql = getTestDb();
    await sql`UPDATE auth_profiles SET status = 'revoked' WHERE organization_id = ${managed.id}`;
    expect((await publicSetupOptions('google.gmail', 'https://gateway.example')).options).toEqual([]);
  });

  it('serves public setup metadata over HTTP without an account session', async () => {
    await seedManagedGoogleOrg();
    const response = await setupRoutes.request(
      'https://gateway.example/api/connection-options?connector_key=google.gmail'
    );
    expect(response.status).toBe(200);
    expect((await response.json()).options[0].kind).toBe('managed_oauth');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('discovers live managed OAuth offers before login without knowing the org slug', async () => {
    const managed = await seedManagedGoogleOrg();

    const client = await TestApiClient.for({
      organizationId: managed.id,
      userId: null,
      memberRole: null,
      scopedToOrg: false,
    });
    const organizations = await client.organizations.list();
    const offer = organizations.find((organization) => organization.slug === managed.slug);

    expect(offer).toMatchObject({
      slug: 'managed-connectors',
      is_member: false,
      managed_auth: {
        credential_mode: 'managed',
        requires_user_login: true,
        requires_user_consent: true,
        join_required: false,
        connect_method: 'connections.connectManaged',
        local_bootstrap_command: 'npx @lobu/cli@latest init',
        connectors: [
          {
            connector_key: 'google.calendar',
            provider: 'google',
            managed_by_org: 'managed-connectors',
          },
          {
            connector_key: 'google.gmail',
            provider: 'google',
            managed_by_org: 'managed-connectors',
          },
        ],
      },
    });
    expect(JSON.stringify(offer)).not.toContain('managed-client-secret');
    await expect(
      client.connections.connectManaged({
        managed_by_org: managed.slug,
        connector_key: 'google.gmail',
      })
    ).rejects.toThrow(/requires workspace membership with write access/i);
  });

  it('starts a grant for a non-member and never enrols them in the lender', async () => {
    const home = await createTestOrganization({ name: 'Fresh User Home' });
    const user = await createTestUser({ email: 'fresh-user@example.com' });
    await addUserToOrganization(user.id, home.id, 'owner');
    const managed = await seedManagedGoogleOrg();

    const client = await TestApiClient.for({
      organizationId: home.id,
      userId: user.id,
      memberRole: 'owner',
      scopedToOrg: false,
    });

    const first = (await client.connections.connectManaged({
      managed_by_org: managed.slug,
      connector_key: 'google.gmail',
    })) as Record<string, unknown> & { connection_id: number; slug: string };
    expect(first).toMatchObject({
      connection_id: expect.any(Number),
      slug: expect.any(String),
      status: 'pending_auth',
      connect_url: expect.any(String),
    });
    // The grant owner cannot open the lender's pages, so the result carries
    // the local next step instead of a link into the lender.
    expect(first.view_url).toBeUndefined();
    expect(first.instructions).toContain(
      `managedBy: { org: '${managed.slug}', connectionSlug: '${first.slug}' }`
    );
    await expect(
      client.connections.connectManaged({
        managed_by_org: managed.slug,
        connector_key: 'google.gmail',
      })
    ).resolves.toMatchObject({
      connection_id: first.connection_id,
      slug: first.slug,
      status: 'pending_auth',
    });

    const sql = getTestDb();
    const memberships = await sql`
      SELECT 1 FROM "member"
      WHERE "organizationId" = ${managed.id} AND "userId" = ${user.id}
    `;
    expect(memberships).toHaveLength(0);
    const organizations = await client.organizations.list();
    expect(organizations.find((organization) => organization.slug === managed.slug)).toMatchObject({
      is_member: false,
      visibility: 'public',
      managed_auth: { join_required: false },
    });
  });

  it('reports the ready grant to its owner on a repeat call', async () => {
    const home = await createTestOrganization({ name: 'Fresh User Home' });
    const user = await createTestUser({ email: 'fresh-user@example.com' });
    await addUserToOrganization(user.id, home.id, 'owner');
    const managed = await seedManagedGoogleOrg();
    const client = await TestApiClient.for({
      organizationId: home.id,
      userId: user.id,
      memberRole: 'owner',
      scopedToOrg: false,
    });
    const args = { managed_by_org: managed.slug, connector_key: 'google.gmail' };
    const pending = (await client.connections.connectManaged(args)) as {
      connection_id: number;
      slug: string;
    };

    // What the OAuth callback leaves behind once the user has consented.
    const account = await createAuthProfile({
      organizationId: managed.id,
      connectorKey: 'google.gmail',
      displayName: 'Fresh User Gmail',
      profileKind: 'oauth_account',
      provider: 'google',
      authData: { access_token: 'synthetic-access-token' },
      createdBy: user.id,
    });
    const sql = getTestDb();
    await sql`
      UPDATE connections SET status = 'active', auth_profile_id = ${account.id}
      WHERE id = ${pending.connection_id}
    `;
    await sql`
      UPDATE connect_tokens SET status = 'completed', completed_at = NOW()
      WHERE connection_id = ${pending.connection_id}
    `;

    const ready = (await client.connections.connectManaged(args)) as Record<string, unknown>;
    expect(ready).toMatchObject({
      connection_id: pending.connection_id,
      slug: pending.slug,
      status: 'active',
    });
    expect(ready.connect_url).toBeUndefined();
    expect(ready.view_url).toBeUndefined();
    expect(ready.message).toContain(
      `managedBy: { org: '${managed.slug}', connectionSlug: '${pending.slug}' }`
    );
  });

  it.each([true, false])('recovers a provider-revoked managed grant in place (explicit slug: %s)', async (explicitSlug) => {
    const home = await createTestOrganization({ name: 'Grant Owner Home' });
    const user = await createTestUser({ email: 'grant-owner@example.com' });
    await addUserToOrganization(user.id, home.id, 'owner');
    const managed = await seedManagedGoogleOrg();
    const client = await TestApiClient.for({
      organizationId: home.id,
      userId: user.id,
      memberRole: 'owner',
      scopedToOrg: false,
    });
    const args = {
      managed_by_org: managed.slug,
      connector_key: 'google.gmail',
      ...(explicitSlug ? { slug: 'stable-mail-grant' } : {}),
    };
    let rejectRefresh = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://accounts.example/token') {
        return rejectRefresh
          ? Response.json({ error: 'invalid_grant' }, { status: 400 })
          : Response.json({ access_token: 'synthetic-access', refresh_token: 'synthetic-refresh',
              scope: 'openid', expires_in: 3600 });
      }
      if (url === 'https://www.googleapis.com/oauth2/v2/userinfo')
        return Response.json({ id: 'synthetic-grant-owner' });
      return originalFetch(input, init);
    }) as typeof fetch;
    const grant = await client.connections.connectManaged(args) as {
      connection_id: number; slug: string; connect_token: string;
    };
    await connectRoutes.request(`/oauth/callback?state=${grant.connect_token}&code=synthetic-first-code`, {}, {} as Env);
    const sql = getTestDb();
    const [original] = await sql`
      SELECT c.auth_profile_id, c.account_id, c.app_auth_profile_id, c.status
      FROM connections c WHERE c.id = ${grant.connection_id}
    `;
    expect(original.status).toBe('active');
    rejectRefresh = true;
    await new CredentialService(sql).getConnectionTokens(grant.connection_id, original.account_id, {
      tokenUrl: 'https://accounts.example/token', clientId: 'managed-client-id', clientSecret: 'managed-client-secret',
    }, { rejectedAccessToken: 'synthetic-access' });
    const [revoked] = await sql`
      SELECT c.status, ap.status AS profile_status FROM connections c
      JOIN auth_profiles ap ON ap.id = c.auth_profile_id WHERE c.id = ${grant.connection_id}
    `;
    expect(revoked).toEqual({ status: 'revoked', profile_status: 'revoked' });

    const other = await createTestUser({ email: 'other-grant-owner@example.com' });
    await addUserToOrganization(other.id, home.id, 'owner');
    const otherClient = await TestApiClient.for({
      organizationId: home.id, userId: other.id, memberRole: 'owner', scopedToOrg: false,
    });
    await expect(otherClient.connections.connectManaged({ ...args, slug: grant.slug })).rejects.toThrow(/already exists/i);

    const recovered = await client.connections.connectManaged(args) as {
      connection_id: number; slug: string; connect_url: string;
    };
    expect(recovered).toMatchObject({ connection_id: grant.connection_id, slug: grant.slug });
    expect(recovered.connect_url).toEqual(expect.any(String));
    const reconnectToken = new URL(recovered.connect_url, 'https://gateway.example').pathname.split('/').at(-3)!;
    const [token] = await sql`
      SELECT auth_profile_id, connection_id FROM connect_tokens WHERE token = ${reconnectToken}
    `;
    expect(token).toMatchObject({ auth_profile_id: original.auth_profile_id, connection_id: grant.connection_id });
    rejectRefresh = false;
    await connectRoutes.request(`/oauth/callback?state=${reconnectToken}&code=synthetic-renewed-code`, {}, {} as Env);
    expect(await client.connections.connectManaged(args)).toMatchObject({
      connection_id: grant.connection_id, slug: grant.slug, status: 'active',
    });
    const connections = await sql`
      SELECT id, slug, status, auth_profile_id, account_id, app_auth_profile_id, config
      FROM connections WHERE organization_id = ${managed.id} AND created_by = ${user.id}
    `;
    expect(connections).toHaveLength(1);
    expect(connections[0]).toMatchObject({
      id: grant.connection_id, slug: grant.slug, status: 'active',
      auth_profile_id: original.auth_profile_id, account_id: original.account_id,
      app_auth_profile_id: original.app_auth_profile_id, config: { consent_only: true },
    });
    expect(await sql`SELECT 1 FROM feeds WHERE connection_id = ${grant.connection_id}`).toHaveLength(0);
    expect(await sql`SELECT 1 FROM "member" WHERE "organizationId" = ${managed.id} AND "userId" = ${user.id}`).toHaveLength(0);
  });

  it('requires a slug when the owner has multiple revoked managed grants', async () => {
    const home = await createTestOrganization({ name: 'Grant Owner Home' });
    const user = await createTestUser({ email: 'grant-owner@example.com' });
    await addUserToOrganization(user.id, home.id, 'owner');
    const managed = await seedManagedGoogleOrg();
    const client = await TestApiClient.for({
      organizationId: home.id, userId: user.id, memberRole: 'owner', scopedToOrg: false,
    });
    const args = { managed_by_org: managed.slug, connector_key: 'google.gmail' };
    const sql = getTestDb();
    const grants = [];
    for (const slug of ['first-mail-grant', 'second-mail-grant']) {
      const grant = await client.connections.connectManaged({ ...args, slug }) as { connection_id: number };
      const account = await createAuthProfile({
        organizationId: managed.id, connectorKey: args.connector_key, displayName: slug,
        profileKind: 'oauth_account', provider: 'google', createdBy: user.id, status: 'revoked',
      });
      await sql`UPDATE connections SET auth_profile_id = ${account.id}, status = 'revoked' WHERE id = ${grant.connection_id}`;
      await sql`UPDATE connect_tokens SET status = 'completed' WHERE connection_id = ${grant.connection_id}`;
      grants.push(grant);
    }
    await expect(client.connections.connectManaged(args)).rejects.toThrow(/multiple connections.*slug/i);
    expect(await sql`SELECT 1 FROM connect_tokens WHERE organization_id = ${managed.id} AND status = 'pending'`).toHaveLength(0);
    expect(await client.connections.connectManaged({ ...args, slug: 'first-mail-grant' })).toMatchObject({
      connection_id: grants[0].connection_id, slug: 'first-mail-grant', connect_url: expect.any(String),
    });
    expect(await sql`SELECT 1 FROM connections WHERE organization_id = ${managed.id}`).toHaveLength(2);
  });

  it('lands consent on a page that hands the owner their managedBy value', async () => {
    const home = await createTestOrganization({ name: 'Fresh User Home' });
    const user = await createTestUser({ email: 'fresh-user@example.com' });
    await addUserToOrganization(user.id, home.id, 'owner');
    const managed = await seedManagedGoogleOrg();
    const client = await TestApiClient.for({
      organizationId: home.id,
      userId: user.id,
      memberRole: 'owner',
      scopedToOrg: false,
    });
    const grant = (await client.connections.connectManaged({
      managed_by_org: managed.slug,
      connector_key: 'google.gmail',
    })) as { connection_id: number; slug: string; connect_token: string };
    const resultUrl = `https://gateway.example/connect/managed/result?token=${grant.connect_token}`;

    // Consent abandoned or refused: nothing is claimed, and there is a way back.
    const unfinished = await setupRoutes.request(resultUrl);
    expect(unfinished.status).toBe(200);
    const unfinishedHtml = await unfinished.text();
    expect(unfinishedHtml).toContain('Authorization not completed');
    expect(unfinishedHtml).not.toContain('managedBy');

    // The real provider callback, for a user who holds no role in the lender.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://accounts.example/token')
        return Response.json({ access_token: 'synthetic-access-token', scope: 'openid' });
      return originalFetch(input, init);
    }) as typeof fetch;
    const callback = await connectRoutes.request(
      `/oauth/callback?state=${grant.connect_token}&code=synthetic-code`,
      {},
      {} as Env
    );
    const landing = new URL(callback.headers.get('location')!);
    expect(landing.pathname).toBe('/connect/managed/result');
    expect(landing.searchParams.get('token')).toBe(grant.connect_token);

    const sql = getTestDb();
    const rows = (await sql`
      SELECT status, created_by, config FROM connections WHERE id = ${grant.connection_id}
    `) as unknown as Array<{ status: string; created_by: string; config: Record<string, unknown> }>;
    expect(rows[0]).toMatchObject({
      status: 'active',
      created_by: user.id,
      config: { consent_only: true },
    });
    const memberships = await sql`
      SELECT 1 FROM "member"
      WHERE "organizationId" = ${managed.id} AND "userId" = ${user.id}
    `;
    expect(memberships).toHaveLength(0);

    const ready = await setupRoutes.request(resultUrl);
    expect(ready.status).toBe(200);
    expect(ready.headers.get('cache-control')).toBe('no-store');
    const html = await ready.text();
    expect(html).toContain('Managed connection ready');
    expect(html).toContain(grant.slug);
    expect(html).toContain('managedBy');
    expect(html).toContain('lobu apply');

    // A token for anything but a lender grant reveals nothing.
    const ordinary = await sql`
      INSERT INTO connections (organization_id, connector_key, slug, display_name, status, created_by, config)
      VALUES (${home.id}, 'google.gmail', 'ordinary-mail', 'Ordinary', 'active', ${user.id}, '{}'::jsonb)
      RETURNING id
    `;
    await sql`
      UPDATE connect_tokens SET connection_id = ${(ordinary[0] as { id: number }).id}
      WHERE token = ${grant.connect_token}
    `;
    expect((await setupRoutes.request(resultUrl)).status).toBe(404);
    expect(
      (await setupRoutes.request('https://gateway.example/connect/managed/result?token=unknown'))
        .status
    ).toBe(404);
  });

  it('is never joinable or listed as a workspace although it is public', async () => {
    const user = await createTestUser({ email: 'fresh-user@example.com' });
    const managed = await seedManagedGoogleOrg();
    const sql = getTestDb();

    await expect(
      joinPublicOrganization({ userId: user.id, orgSlug: managed.slug })
    ).resolves.toEqual({ status: 'not_public' });
    const memberships = await sql`
      SELECT 1 FROM "member"
      WHERE "organizationId" = ${managed.id} AND "userId" = ${user.id}
    `;
    expect(memberships).toHaveLength(0);

    // Offers ride on the provider listing; the app's workspace picker is REST.
    const listed = await getWorkspaceProvider().listOrganizations(undefined, user.id);
    expect(listed.map((organization) => organization.slug)).toContain(managed.slug);
  });

  it('never reuses another user\'s managed OAuth account', async () => {
    const home = await createTestOrganization({ name: 'Second User Home' });
    const firstUser = await createTestUser({ email: 'first-user@example.com' });
    const secondUser = await createTestUser({ email: 'second-user@example.com' });
    await addUserToOrganization(secondUser.id, home.id, 'owner');
    const managed = await seedManagedGoogleOrg();
    const firstUsersProfile = await createAuthProfile({
      organizationId: managed.id,
      connectorKey: 'google.gmail',
      displayName: 'First User Gmail',
      profileKind: 'oauth_account',
      provider: 'google',
      authData: { access_token: 'first-user-token' },
      createdBy: firstUser.id,
    });

    const client = await TestApiClient.for({
      organizationId: home.id,
      userId: secondUser.id,
      memberRole: 'owner',
      scopedToOrg: false,
    });
    const result = (await client.connections.connectManaged({
      managed_by_org: managed.slug,
      connector_key: 'google.gmail',
    })) as { connection_id?: number; status?: string; connect_url?: string };

    expect(result).toMatchObject({
      connection_id: expect.any(Number),
      status: 'pending_auth',
      connect_url: expect.any(String),
    });
    const sql = getTestDb();
    const rows = (await sql`
      SELECT auth_profile_id, created_by
      FROM connections
      WHERE id = ${result.connection_id}
    `) as unknown as Array<{ auth_profile_id: number | null; created_by: string }>;
    expect(rows[0]).toEqual({ auth_profile_id: null, created_by: secondUser.id });
    expect(rows[0]?.auth_profile_id).not.toBe(firstUsersProfile.id);
  });

  it('uses managed OAuth when ordinary bare connects prefer app installation', async () => {
    const home = await createTestOrganization({ name: 'Fresh User Home' });
    const user = await createTestUser({ email: 'fresh-user@example.com' });
    await addUserToOrganization(user.id, home.id, 'owner');
    const managed = await seedManagedGoogleOrg();
    await seedHybridManagedConnector(managed.id);

    const client = await TestApiClient.for({
      organizationId: home.id,
      userId: user.id,
      memberRole: 'owner',
      scopedToOrg: false,
    });
    await expect(
      client.connections.connectManaged({
        managed_by_org: managed.slug,
        connector_key: 'hybrid.oauth',
      })
    ).resolves.toMatchObject({
      connection_id: expect.any(Number),
      status: 'pending_auth',
    });
  });

  it('creates only the caller-owned consent grant and no cloud feeds', async () => {
    const home = await createTestOrganization({ name: 'Fresh User Home' });
    const user = await createTestUser({ email: 'fresh-user@example.com' });
    await addUserToOrganization(user.id, home.id, 'owner');
    const managed = await seedManagedGoogleOrg();

    const homeClient = await TestApiClient.for({
      organizationId: home.id,
      userId: user.id,
      memberRole: 'owner',
      scopedToOrg: false,
    });
    const result = (await homeClient.connections.connectManaged({
      managed_by_org: managed.slug,
      connector_key: 'google.gmail',
    })) as { connection_id?: number; status?: string };

    expect(result).toMatchObject({
      connection_id: expect.any(Number),
      status: 'pending_auth',
    });

    const sql = getTestDb();
    const rows = (await sql`
      SELECT created_by, visibility, config
      FROM connections
      WHERE id = ${result.connection_id}
      LIMIT 1
    `) as unknown as Array<{
      created_by: string;
      visibility: string;
      config: Record<string, unknown> | null;
    }>;
    expect(rows[0]).toMatchObject({
      created_by: user.id,
      visibility: 'private',
      config: { consent_only: true },
    });

    const feeds = await sql`SELECT 1 FROM feeds WHERE connection_id = ${result.connection_id}`;
    expect(feeds).toHaveLength(0);
  });

  it('rejects a connector that the lender does not actively offer', async () => {
    const home = await createTestOrganization({ name: 'Fresh User Home' });
    const user = await createTestUser({ email: 'fresh-user@example.com' });
    await addUserToOrganization(user.id, home.id, 'owner');
    const managed = await seedManagedGoogleOrg();

    const client = await TestApiClient.for({
      organizationId: home.id,
      userId: user.id,
      memberRole: 'owner',
      scopedToOrg: false,
    });
    await expect(
      client.connections.connectManaged({
        managed_by_org: managed.slug,
        connector_key: 'github',
      })
    ).rejects.toThrow(/No active managed OAuth offer/i);

    const sql = getTestDb();
    const memberships = await sql`
      SELECT 1
      FROM "member"
      WHERE "organizationId" = ${managed.id}
        AND "userId" = ${user.id}
    `;
    expect(memberships).toHaveLength(0);
  });
});
