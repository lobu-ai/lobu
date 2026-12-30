/**
 * Social-login connection auto-provisioning must dedupe by the STABLE account
 * identity, not by the auth-profile row.
 *
 * Duplicate profiles and null-profile connections must be reconciled only
 * within the stored grant owner.
 *
 * Foreign-owner rows stay unchanged, and a login event cannot claim another
 * user's stored grant.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../../index';
import { createAuthProfile } from '../../../utils/auth-profiles';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestConnectorDefinition,
  createTestOrganization,
  createTestUser,
} from '../../setup/test-fixtures';

const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
/** A workspace-authored connector controls this URL, so the login token must never reach it. */
const TENANT_USERINFO_URL = 'https://userinfo.tenant.example.test/v1/userinfo';

describe('social-login connection provisioning dedupes by account', () => {
  let provisionCalls: number;
  let userinfoUrls: Array<string | undefined>;

  let provisionConnectorFromSocialLogin: typeof import('../../../auth/social-login-provisioning').provisionConnectorFromSocialLogin;

  // One module graph for the file: a fresh one per case would also recompile
  // the connector catalog every time.
  beforeAll(async () => {
    vi.resetModules();
    vi.doMock('../../../connect/oauth-providers', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../connect/oauth-providers')>()),
      fetchUserInfoWithRaw: async (params: { userinfoUrl?: string }) => {
        userinfoUrls.push(params.userinfoUrl);
        return {
        raw: { sub: 'google-sub-1', name: 'Synthetic User', email: 'synthetic-user@example.test' },
        normalized: { name: 'Synthetic User', email: 'synthetic-user@example.test' },
        };
      },
    }));
    vi.doMock('../../../utils/provisioned-connection', () => ({
      createProvisionedConnection: async () => {
        provisionCalls += 1;
        return { connectionId: null, error: null };
      },
    }));
    ({ provisionConnectorFromSocialLogin } = await import('../../../auth/social-login-provisioning'));
  });

  afterAll(() => {
    // The integration suite runs with isolate:false (shared module graph) —
    // clear these mocks so they cannot leak into sibling test files.
    vi.resetModules();
    vi.doUnmock('../../../connect/oauth-providers');
    vi.doUnmock('../../../utils/provisioned-connection');
  });

  beforeEach(async () => {
    await cleanupTestDatabase();
    provisionCalls = 0;
    userinfoUrls = [];
  });

  /** Org + connector definition + app profile + account row shared by every case. */
  async function seedBase() {
    const org = await createTestOrganization({ slug: 'acme' });
    const user = await createTestUser();
    await addUserToOrganization(user.id, org.id);
    const sql = getTestDb();

    // Grant the connector's required scope so a synced connection is usable
    // (active), not pending.
    await sql`
      INSERT INTO "account" (id, "accountId", "providerId", "userId", scope, "createdAt", "updatedAt")
      VALUES ('google-sub-1', 'google-sub-1', 'google', ${user.id}, ${`openid email ${GMAIL_SCOPE}`}, NOW(), NOW())
    `;

    const gmailMethod = {
      type: 'oauth' as const,
      provider: 'google',
      requiredScopes: [GMAIL_SCOPE],
      loginProvisioning: { autoCreateConnection: true },
      clientIdKey: 'GOOGLE_CLIENT_ID',
      clientSecretKey: 'GOOGLE_CLIENT_SECRET',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      userinfoUrl: TENANT_USERINFO_URL,
    };
    await createTestConnectorDefinition({
      key: 'google.gmail',
      name: 'Gmail',
      organization_id: org.id,
      auth_schema: { methods: [gmailMethod] },
      feeds_schema: { threads: {} },
    });

    // OAuth app profile — required for the auto-provision path.
    await createAuthProfile({
      organizationId: org.id,
      connectorKey: 'google.gmail',
      displayName: 'Google App',
      profileKind: 'oauth_app',
      provider: 'google',
      authData: { GOOGLE_CLIENT_ID: 'client-id', GOOGLE_CLIENT_SECRET: 'client-secret' },
      // Entered for this workspace's Gmail route, which is not the catalog's.
      oauthAppRoute: { method: gmailMethod },
    });

    return { org, user, sql };
  }

  /** The historical duplication: two oauth_account profiles for the SAME Google account. */
  async function seedDuplicateProfiles(orgId: string, userId: string) {
    const older = await createAuthProfile({
      organizationId: orgId,
      connectorKey: 'google.gmail',
      displayName: 'personal',
      slug: 'personal',
      profileKind: 'oauth_account',
      accountId: 'google-sub-1',
      createdBy: userId,
      provider: 'google',
      status: 'active',
    });
    await createAuthProfile({
      organizationId: orgId,
      connectorKey: 'google.gmail',
      displayName: 'gmail-account',
      slug: 'gmail-account',
      profileKind: 'oauth_account',
      accountId: 'google-sub-1',
      createdBy: userId,
      provider: 'google',
      status: 'active',
    });
    return older;
  }

  async function runProvision(organizationId: string, userId: string) {
    await provisionConnectorFromSocialLogin({
      env: {} as Env,
      organizationId,
      request: new Request('https://example.test/acme/oauth2/callback/google'),
      account: {
        id: 'google-sub-1',
        userId,
        providerId: 'google',
        accessToken: 'tok',
        scope: `openid email ${GMAIL_SCOPE}`,
      },
    });
  }

  async function connectionRows(sql: ReturnType<typeof getTestDb>, orgId: string) {
    return sql<{ id: number; auth_profile_id: number | null; status: string }[]>`
      SELECT id, auth_profile_id, status FROM connections
      WHERE organization_id = ${orgId}
        AND connector_key = 'google.gmail'
        AND deleted_at IS NULL
      ORDER BY id
    `;
  }

  it('does not reuse a profile or connection owned by somebody else', async () => {
    const { org, user, sql } = await seedBase();
    const older = await seedDuplicateProfiles(org.id, user.id);
    const other = await createTestUser({ name: 'Synthetic other owner' });
    // Model legacy corruption directly; normal profile writers must reject it.
    await sql`UPDATE auth_profiles SET created_by = ${other.id} WHERE organization_id = ${org.id} AND profile_kind = 'oauth_account'`;
    const [connection] = await sql`INSERT INTO connections
      (organization_id, connector_key, slug, display_name, status, auth_profile_id, account_id, created_by, visibility)
      VALUES (${org.id}, 'google.gmail', 'synthetic-other-mail', 'Synthetic other mail', 'pending_auth',
        ${older.id}, 'google-sub-1', ${other.id}, 'private') RETURNING *`;
    const profilesBefore = await sql`SELECT * FROM auth_profiles WHERE profile_kind = 'oauth_account' ORDER BY id`;
    await runProvision(org.id, user.id);
    expect(provisionCalls).toBe(1);
    expect(await sql`SELECT * FROM connections WHERE id = ${connection.id}`).toEqual([connection]);
    expect(await sql`SELECT * FROM auth_profiles WHERE created_by = ${other.id} ORDER BY id`).toEqual(profilesBefore);
    const [own] = await sql`SELECT created_by, account_id FROM auth_profiles WHERE profile_kind = 'oauth_account' AND created_by = ${user.id}`;
    expect(own).toMatchObject({ created_by: user.id, account_id: 'google-sub-1' });
  });

  it('checks the stored grant owner before provisioning from a login event', async () => {
    const { org, sql } = await seedBase();
    const other = await createTestUser({ name: 'Synthetic forged login owner' });
    await addUserToOrganization(other.id, org.id);
    await expect(runProvision(org.id, other.id)).rejects.toThrow();
    expect(provisionCalls).toBe(0);
    expect(await sql`SELECT id FROM auth_profiles WHERE profile_kind = 'oauth_account'`).toHaveLength(0);
  });

  it('provisions a member without sending the login token to the connector-configured userinfo URL', async () => {
    const { org, user, sql } = await seedBase();
    await runProvision(org.id, user.id);
    expect(userinfoUrls).toHaveLength(1);
    expect(userinfoUrls).not.toContain(TENANT_USERINFO_URL);
    const profiles = await sql`SELECT created_by, status FROM auth_profiles WHERE organization_id = ${org.id} AND profile_kind = 'oauth_account'`;
    expect(profiles).toEqual([{ created_by: user.id, status: 'active' }]);
  });

  it.each(['non-member', 'removed member'])('writes nothing and sends no token for a %s', async (kind) => {
    const { org, user, sql } = await seedBase();
    if (kind === 'removed member') await seedDuplicateProfiles(org.id, user.id);
    await sql`DELETE FROM member WHERE "organizationId" = ${org.id} AND "userId" = ${user.id}`;
    const profilesBefore = await sql`SELECT * FROM auth_profiles WHERE organization_id = ${org.id} ORDER BY id`;
    await runProvision(org.id, user.id);
    expect(userinfoUrls).toEqual([]);
    expect(provisionCalls).toBe(0);
    expect(await sql`SELECT * FROM auth_profiles WHERE organization_id = ${org.id} ORDER BY id`).toEqual(profilesBefore);
    expect(await connectionRows(sql, org.id)).toEqual([]);
  });

  it('reuses the connection of a duplicate older profile for the same account', async () => {
    const { org, user, sql } = await seedBase();
    const older = await seedDuplicateProfiles(org.id, user.id);

    await sql`
      INSERT INTO connections (
        organization_id, connector_key, slug, display_name, status, auth_profile_id, created_by, visibility, created_at, updated_at
      ) VALUES (
        ${org.id}, 'google.gmail', 'synthetic-mail', 'Gmail', 'active', ${older.id}, ${user.id}, 'private', NOW(), NOW()
      )
    `;

    await runProvision(org.id, user.id);

    expect(provisionCalls).toBe(0);
    const rows = await connectionRows(sql, org.id);
    expect(rows).toHaveLength(1);
    // Rebound onto the resolved (newer) profile, then synced usable.
    expect(rows[0].status).toBe('active');
  });

  it('reuses a connection whose auth_profile_id is null but account_id is materialized', async () => {
    const { org, user, sql } = await seedBase();
    // No duplicate profiles needed — the connection carries the identity itself.
    await createAuthProfile({
      organizationId: org.id,
      connectorKey: 'google.gmail',
      displayName: 'gmail-account',
      slug: 'gmail-account',
      profileKind: 'oauth_account',
      accountId: 'google-sub-1',
      createdBy: user.id,
      provider: 'google',
      status: 'active',
    });

    await sql`
      INSERT INTO connections (
        organization_id, connector_key, slug, display_name, status, auth_profile_id, created_by, account_id, visibility, created_at, updated_at
      ) VALUES (
        ${org.id}, 'google.gmail', 'synthetic-mail', 'Gmail', 'active', NULL, ${user.id}, 'google-sub-1', 'private', NOW(), NOW()
      )
    `;

    await runProvision(org.id, user.id);

    expect(provisionCalls).toBe(0);
    const rows = await connectionRows(sql, org.id);
    expect(rows).toHaveLength(1);
    // Rebound onto the resolved profile and synced usable.
    expect(rows[0].auth_profile_id).not.toBeNull();
    expect(rows[0].status).toBe('active');
  });

  it('reconciles a pending connection on the older profile instead of leaving it stranded', async () => {
    const { org, user, sql } = await seedBase();
    const older = await seedDuplicateProfiles(org.id, user.id);

    await sql`
      INSERT INTO connections (
        organization_id, connector_key, slug, display_name, status, auth_profile_id, created_by, visibility, created_at, updated_at
      ) VALUES (
        ${org.id}, 'google.gmail', 'synthetic-mail', 'Gmail', 'pending_auth', ${older.id}, ${user.id}, 'private', NOW(), NOW()
      )
    `;

    await runProvision(org.id, user.id);

    expect(provisionCalls).toBe(0);
    const rows = await connectionRows(sql, org.id);
    expect(rows).toHaveLength(1);
    // No duplicate, and the pending connection was reconciled to usable.
    expect(rows[0].status).toBe('active');
  });

  it('floors an org-visible null-profile connection to private when rebinding a personal credential', async () => {
    const { org, user, sql } = await seedBase();
    await createAuthProfile({
      organizationId: org.id,
      connectorKey: 'google.gmail',
      displayName: 'gmail-account',
      slug: 'gmail-account',
      profileKind: 'oauth_account',
      accountId: 'google-sub-1',
      createdBy: user.id,
      provider: 'google',
      status: 'active',
    });

    // A null-auth_profile connection may legally be org-visible; the
    // personal-credential trigger rejects attaching an oauth_account profile
    // at org visibility, so the rebind must floor visibility to private.
    await sql`
      INSERT INTO connections (
        organization_id, connector_key, slug, display_name, status, auth_profile_id, created_by, account_id, visibility, created_at, updated_at
      ) VALUES (
        ${org.id}, 'google.gmail', 'synthetic-mail', 'Gmail', 'active', NULL, ${user.id}, 'google-sub-1', 'org', NOW(), NOW()
      )
    `;

    await runProvision(org.id, user.id);

    expect(provisionCalls).toBe(0);
    const rows = await sql<{ id: number; auth_profile_id: number | null; status: string; visibility: string }[]>`
      SELECT id, auth_profile_id, status, visibility FROM connections
      WHERE organization_id = ${org.id}
        AND connector_key = 'google.gmail'
        AND deleted_at IS NULL
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0].auth_profile_id).not.toBeNull();
    expect(rows[0].visibility).toBe('private');
    expect(rows[0].status).toBe('active');
  });
});
