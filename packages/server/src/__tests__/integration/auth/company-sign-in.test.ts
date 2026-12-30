/**
 * Company sign-in (SAML and OIDC) through the real app: setup, both protocols,
 * and every way around its two rules. A company sign-in opens only its own
 * workspace, and a workspace that requires it admits nobody but its owners any
 * other way.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAuthCacheForTests } from '../../../auth/index';
import { withRequestPerson } from '../../../auth/sso/access';
import { noteBearerHolder } from '../../../auth/sso/bearer';
import { OAuthProvider } from '../../../auth/oauth/provider';
import { pgTextArray } from '../../../db/client';
import { PersonalAccessTokenService } from '../../../auth/tokens';
import { UserAgentsStore } from '../../../gateway/auth/user-agents-store';
import { verifySettingsToken } from '../../../gateway/routes/public/settings-auth';
import { verifyOwnedAgentAccess } from '../../../gateway/routes/shared/agent-ownership';
import { recordMcpConversationActivity } from '../../../lobu/stores/mcp-client-conversations';
import type { ToolContext } from '../../../tools/registry';
import { cookiesFrom, type Identity, IdentityProvider, OIDC_CLIENT_SECRET, type SignInResult } from '../../setup/identity-provider';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestAccessToken,
  createTestAgent,
  createTestDeviceCode,
  createTestOAuthClient,
  createTestOrganization,
  createTestPAT,
  createTestSession,
  createTestUser,
  type TestOrganization,
  type TestUser,
} from '../../setup/test-fixtures';
import { testRequest } from '../../setup/test-helpers';
import { requestWorkspaceDeletion } from '../../../workspace/deletion';
import * as membership from '../../../workspace/multi-tenant';

const ORIGIN = 'http://localhost';
const DOMAIN = 'acme.example.com';
const EVE: Identity = { subject: 'idp-eve', email: `eve@${DOMAIN}`, name: 'Eve Employee' };

let idp: IdentityProvider;
let acme: TestOrganization;
let owner: TestUser;
let ownerCookie: string;

async function call(method: string, path: string, cookie?: string, body?: unknown, token?: string) {
  const response = await testRequest(method, path, { cookie, body, token, headers: { Origin: ORIGIN } });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not every route answers JSON */ }
  return { status: response.status, headers: response.headers, json, text };
}

async function register(protocol: 'oidc' | 'saml', cookie = ownerCookie, organizationId = acme.id, domain = DOMAIN) {
  return call('POST', '/api/auth/sso/register', cookie, {
    organizationId, domain, ...(protocol === 'oidc' ? idp.oidcSettings : idp.samlSettings),
  });
}

async function setUp(protocol: 'oidc' | 'saml' = 'oidc'): Promise<string> {
  const registered = await register(protocol);
  expect(registered.status, registered.text).toBe(200);
  const { providerId, domainVerificationToken } = registered.json;
  idp.publishTxt(`_lobu-${providerId}.${DOMAIN}`, domainVerificationToken);
  const verified = await call('POST', '/api/auth/sso/verify-domain', ownerCookie, { providerId });
  expect(verified.status, verified.text).toBeLessThan(300);
  return providerId;
}

function arrived(signIn: SignInResult): string {
  expect(signIn).toMatchObject({ error: null });
  expect(signIn.location).toContain('/welcome');
  return signIn.cookie;
}

async function roleIn(email: string, organizationId: string): Promise<string | null> {
  const [row] = await getTestDb()`
    SELECT m.role FROM member m JOIN "user" u ON u.id = m."userId"
    WHERE u.email = ${email} AND m."organizationId" = ${organizationId}
  `;
  return (row?.role as string) ?? null;
}

beforeEach(async () => {
  await cleanupTestDatabase();
  clearAuthCacheForTests();
  idp = new IdentityProvider();
  idp.install();
  acme = await createTestOrganization({ name: 'Acme', slug: 'acme' });
  owner = await createTestUser({ email: `olivia@${DOMAIN}` });
  await addUserToOrganization(owner.id, acme.id, 'owner');
  ownerCookie = (await createTestSession(owner.id)).cookieHeader;
});

afterEach(() => { vi.restoreAllMocks(); idp.uninstall(); });

describe('signing in', () => {
  it.each(['oidc', 'saml'] as const)('opens the workspace for a new employee over %s', async (protocol) => {
    await setUp(protocol);
    const cookie = arrived(await idp.signIn(EVE, { email: EVE.email }));

    expect(await roleIn(EVE.email, acme.id)).toBe('member');
    const session = await call('GET', '/api/auth/get-session', cookie);
    expect(session.json.user).toMatchObject({ email: EVE.email, name: 'Eve Employee', emailVerified: true });
    expect(session.json.session.activeOrganizationId).toBe(acme.id);
    const workspaces = await call('GET', '/api/organizations', cookie);
    expect(workspaces.json.organizations.map((o: { slug: string }) => o.slug)).toEqual(['acme']);

    // The second sign-in is the same person.
    arrived(await idp.signIn(EVE, { organizationSlug: 'acme' }));
    const people = await getTestDb()`SELECT id FROM "user" WHERE email = ${EVE.email}`;
    expect(people).toHaveLength(1);
  });
});

/** A person with a workspace of their own, who also works at Acme. */
async function employeeWithOwnWorkspace(protocol: 'oidc' | 'saml' = 'oidc') {
  await setUp(protocol);
  const person = await createTestUser({ email: EVE.email });
  const side = await createTestOrganization({ name: 'Side project', slug: 'side' });
  await addUserToOrganization(person.id, side.id, 'owner');
  const cookie = arrived(await idp.signIn(EVE, { organizationSlug: 'acme' }));
  return { person, side, cookie };
}

async function requireCompanySignIn(required = true) {
  arrived(await idp.signIn({ subject: 'idp-olivia', email: owner.email }, { organizationSlug: 'acme' }));
  const answer = await call('POST', '/api/auth/sso/set-required', ownerCookie, { organizationId: acme.id, required });
  expect(answer.status, answer.text).toBe(200);
  return answer.json.ssoRequiredAt as string | null;
}

async function auditTrail(organizationId = acme.id): Promise<string[]> {
  const rows = await getTestDb()`
    SELECT title, payload_text FROM events WHERE organization_id = ${organizationId} ORDER BY id
  `;
  return rows.map((row) => `${row.title ?? ''} ${row.payload_text ?? ''}`);
}

describe('who a company may speak for', () => {
  it('refuses an email outside the verified domain, and one that only looks inside it', async () => {
    await setUp();
    for (const email of ['ceo@other.example.com', `eve@sub.${DOMAIN}`, `eve@not${DOMAIN}`, `eve@${DOMAIN}@other.example.com`]) {
      const signIn = await idp.signIn({ subject: 'x', email }, { organizationSlug: 'acme' });
      expect(signIn.error, email).toBe('sso_email_domain');
      expect(signIn.cookie).not.toContain('session_token');
    }
    expect(await getTestDb()`SELECT 1 FROM "user" WHERE email LIKE '%other%' OR email LIKE 'eve@%'`).toHaveLength(0);
  });

  it.each(['oidc', 'saml'] as const)('admits nobody over %s to a workspace deleted while they signed in', async (protocol) => {
    await setUp(protocol);
    const signIn = await idp.signIn(EVE, { organizationSlug: 'acme' }, {
      meanwhile: () => requestWorkspaceDeletion(getTestDb(), { organizationId: acme.id, requestedBy: owner.id, actorSource: 'ui' }),
    });
    expect(signIn.location ?? '').not.toContain('/welcome');
    expect(signIn.cookie).not.toContain('session_token');
    expect(await getTestDb()`SELECT 1 FROM "user" WHERE email = ${EVE.email}`).toHaveLength(0);
  });

  it('does not join an account whose email was never confirmed', async () => {
    await setUp();
    const squatter = await createTestUser({ email: EVE.email });
    await getTestDb()`UPDATE "user" SET "emailVerified" = false WHERE id = ${squatter.id}`;
    const signIn = await idp.signIn(EVE, { organizationSlug: 'acme' });
    expect(signIn.error).toBe('sso_email_unverified');
    expect(await roleIn(EVE.email, acme.id)).toBeNull();
  });

  it('does nothing until the domain is verified', async () => {
    const registered = await register('oidc');
    const answer = await call('POST', '/api/auth/sign-in/sso', undefined, {
      email: EVE.email, callbackURL: '/welcome',
    });
    expect(answer).toMatchObject({ status: 404, json: { code: 'SSO_NOT_SET_UP' } });
    const verify = await call('POST', '/api/auth/sso/verify-domain', ownerCookie, { providerId: registered.json.providerId });
    // Not a 5xx: Cloudflare replaces those with a page of its own, and the admin
    // would never learn that the DNS record is missing.
    expect(verify).toMatchObject({ status: 409, json: { code: 'DOMAIN_VERIFICATION_FAILED' } });
    const [row] = await getTestDb()`SELECT "domainVerified" FROM "ssoProvider"`;
    expect(row!.domainVerified).toBe(false);
  });

  it('gives an invited person the role they were invited with', async () => {
    await setUp();
    await getTestDb()`
      INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "inviterId", "createdAt")
      VALUES ('inv-1', ${acme.id}, ${EVE.email}, 'admin', 'pending', NOW() + interval '1 day', ${owner.id}, NOW())
    `;
    arrived(await idp.signIn(EVE, { organizationSlug: 'acme' }));
    expect(await roleIn(EVE.email, acme.id)).toBe('admin');
    const [invitation] = await getTestDb()`SELECT status FROM invitation WHERE id = 'inv-1'`;
    expect(invitation!.status).toBe('accepted');
  });

  it('keeps an existing member\'s role', async () => {
    await setUp();
    arrived(await idp.signIn({ subject: 'idp-olivia', email: owner.email }, { organizationSlug: 'acme' }));
    expect(await roleIn(owner.email, acme.id)).toBe('owner');
  });
});

describe('SAML responses', () => {
  beforeEach(() => setUp('saml'));

  it.each([
    ['signed by somebody else', { signedBy: 'impostor' as const }],
    ['changed after signing', { tamper: (xml: string) => xml.replace(EVE.email, owner.email) }],
    ['with the signature removed', { tamper: (xml: string) => xml.replace(/<Signature[\s\S]*<\/Signature>/, '') }],
  ])('refuses one %s', async (_name, options) => {
    const signIn = await idp.signIn(EVE, { organizationSlug: 'acme' }, options);
    expect(signIn.cookie).not.toContain('session_token');
    expect(await roleIn(EVE.email, acme.id)).toBeNull();
  });

  it('accepts one only once', async () => {
    arrived(await idp.signIn(EVE, { organizationSlug: 'acme' }));
    const replay = await idp.postSaml(idp.lastSamlPost!);
    expect(replay.error).toBeTruthy();
    expect(replay.cookie).not.toContain('session_token');
  });
});

describe('a company sign-in opens only its own workspace', () => {
  it('shows nothing of the person\'s other workspaces', async () => {
    const { side, cookie } = await employeeWithOwnWorkspace();
    expect((await call('GET', '/api/acme/tokens', cookie)).status).toBe(200);
    expect((await call('GET', '/api/side/tokens', cookie)).status).toBe(403);
    expect((await call('POST', '/api/side/list_feeds', cookie, {})).status).toBe(403);

    const slugs = (list: Array<{ slug: string }>) => list.map((o) => o.slug);
    expect(slugs((await call('GET', '/api/organizations', cookie)).json.organizations)).toEqual(['acme']);
    const listed = await call('GET', '/api/auth/organization/list', cookie);
    expect(slugs(listed.json)).toEqual(['acme']);
    const session = await call('GET', '/api/auth/get-session', cookie);
    expect(listed.text + session.text).not.toMatch(/ssoRequiredAt|deletionRequestedAt/);
    for (const [method, path, body] of [
      ['POST', '/api/auth/organization/set-active', { organizationId: side.id }],
      ['GET', `/api/auth/organization/get-full-organization?organizationId=${side.id}`],
      ['GET', '/api/auth/organization/get-full-organization?organizationSlug=side'],
      ['GET', `/api/auth/organization/list-members?organizationId=${side.id}`],
      ['POST', '/api/auth/organization/invite-member', { organizationId: side.id, email: 'x@example.com', role: 'owner' }],
      ['POST', '/api/auth/organization/update', { organizationId: side.id, data: { name: 'Taken' } }],
      ['POST', '/api/auth/organization/delete', { organizationId: side.id }],
      ['POST', '/api/auth/organization/create', { name: 'New', slug: 'new-one' }],
    ] as const) {
      const answer = await call(method, path, cookie, body);
      expect(answer.status, `${method} ${path}: ${answer.text}`).toBe(403);
    }
    expect((await call('GET', '/api/me/logins/any-app', cookie)).status).toBe(403);
  });

  it('lists the assistants used in its workspace, and nothing they did elsewhere', async () => {
    const { person, side, cookie } = await employeeWithOwnWorkspace();
    const { client_id: clientId } = await createTestOAuthClient({ client_name: 'ChatGPT', owner_user_id: person.id });
    const act = (mcpConversationId: string, organizationId: string | null, toolName: string) => recordMcpConversationActivity({
      ctx: { organizationId, userId: person.id, tokenType: 'oauth', clientId, mcpConversationId } as ToolContext,
      toolName, failed: false,
    });
    await act('at-both', acme.id, 'query_sdk');
    // The conversation goes on in another workspace, then in the account, which no workspace is recorded for.
    await act('at-both', side.id, 'side_tool');
    await act('at-both', null, 'account_tool');
    await getTestDb()`UPDATE mcp_client_conversations SET title = 'Private plans' WHERE conversation_id = 'at-both'`;
    await act('at-side', side.id, 'side_tool');
    await getTestDb()`
      INSERT INTO mcp_sessions (session_id, user_id, client_id, organization_id, expires_at)
      VALUES ('side-transport', ${person.id}, ${clientId}, ${side.id}, NOW() + interval '1 hour')
    `;
    await getTestDb()`UPDATE mcp_client_conversations SET transport_session_ids = '["side-transport"]' WHERE conversation_id = 'at-both'`;

    const activity = (query: string, as: string) => call('GET', `/api/me/clients/activity-scopes${query}`, as);
    const listed = await activity(`?organization_id=${acme.id}`, cookie);
    expect(listed.json.scopes).toEqual([{
      activityId: 'at-both', activityKind: 'conversation', organizationId: acme.id, isLive: null,
      clientId, clientName: 'ChatGPT', lastCallAt: expect.any(Number), tools: [], lastAction: '',
      title: null, firstCallAt: null, callCount: null, failedCount: null, unreadNotificationCount: null,
    }]);
    expect((await activity(`?organization_id=${side.id}`, cookie)).status).toBe(403);
    expect((await activity('', cookie)).status).toBe(403);
    const { cookieHeader } = await createTestSession(person.id);
    expect((await activity(`?organization_id=${acme.id}`, cookieHeader)).json.scopes).toMatchObject([
      { activityId: 'at-both', title: 'Private plans', callCount: 3, isLive: true },
    ]);
  });

  it('cannot change how the person signs in', async () => {
    const { person, cookie } = await employeeWithOwnWorkspace();
    for (const [method, path, body] of [
      ['GET', '/api/auth/passkey/generate-register-options'],
      ['POST', '/api/auth/two-factor/enable', {}],
      ['POST', '/api/auth/two-factor/disable', {}],
      ['POST', '/api/auth/change-email', { newEmail: 'attacker@example.com' }],
      ['POST', '/api/auth/change-password', { newPassword: 'a-new-password', currentPassword: 'x' }],
      ['POST', '/api/auth/set-password', { newPassword: 'a-new-password' }],
      ['POST', '/api/auth/link-social', { provider: 'google', callbackURL: '/' }],
      ['POST', '/api/auth/update-user', { name: 'Someone else' }],
      ['GET', '/api/auth/list-sessions'],
      ['GET', '/api/auth/list-accounts'],
      ['POST', '/api/auth/unlink-account', { providerId: `sso-${acme.id}` }],
    ] as const) {
      const answer = await call(method, path, cookie, body);
      expect([401, 403, 404], `${method} ${path}: ${answer.text}`).toContain(answer.status);
    }
    const [user] = await getTestDb()`SELECT name, email FROM "user" WHERE id = ${person.id}`;
    expect(user).toMatchObject({ name: person.name, email: person.email });
    // Nor may an ordinary sign-in shed the account that limits its tokens.
    const ordinary = (await createTestSession(person.id)).cookieHeader;
    const unlink = await call('POST', '/api/auth/unlink-account', ordinary, { providerId: `sso-${acme.id}` });
    expect(unlink).toMatchObject({ status: 403, json: { code: 'SSO_ACCOUNT_MANAGED' } });
  });

  it('keeps the limit on every session and token made from it', async () => {
    const { person, side, cookie } = await employeeWithOwnWorkspace();
    await getTestDb()`UPDATE member SET role = 'owner' WHERE "userId" = ${person.id} AND "organizationId" = ${acme.id}`;
    const [session] = await getTestDb()`SELECT token, "createdAt" FROM session WHERE "ssoProviderId" IS NOT NULL`;

    // The session's own token, exchanged for another session.
    const hop = await testRequest('GET', `/api/exchange-token?token=${session!.token}&next=/`);
    const hopped = cookiesFrom(hop.headers);
    expect((await call('GET', '/api/acme/tokens', hopped)).status).toBe(200);
    expect((await call('GET', '/api/side/tokens', hopped)).status).toBe(403);
    const starts = await getTestDb()`SELECT DISTINCT "createdAt" FROM session WHERE "ssoProviderId" IS NOT NULL`;
    expect(starts).toHaveLength(1);

    // A personal token for Acme, exchanged for a session.
    const minted = await call('POST', '/api/acme/tokens', cookie, { name: 'ci', scope: 'mcp:read mcp:write mcp:admin' });
    expect(minted.status, minted.text).toBe(201);
    const pat = minted.json.token.token as string;
    expect((await call('GET', '/api/side/tokens', undefined, undefined, pat)).status).toBeGreaterThanOrEqual(401);
    const viaPat = cookiesFrom((await testRequest('GET', `/api/exchange-token?token=${pat}&next=/`)).headers);
    expect((await call('GET', '/api/acme/tokens', viaPat)).status).toBe(200);
    expect((await call('GET', '/api/side/tokens', viaPat)).status).toBe(403);

    // A token for the other workspace.
    expect((await call('POST', '/api/side/tokens', cookie, { name: 'steal' })).status).toBe(403);
    const tokens = await getTestDb()`SELECT 1 FROM personal_access_tokens WHERE organization_id = ${side.id}`;
    expect(tokens).toHaveLength(0);
  });

  // The side panel compares these two sessions before it opens on the web one.
  it('is told apart from the side panel sign-in that opens every workspace', async () => {
    const { person, side, cookie } = await employeeWithOwnWorkspace();
    const client = await createTestOAuthClient();
    const paired = await createTestAccessToken(person.id, side.id, client.client_id, {
      scope: 'mcp:read mcp:write mcp:admin device_worker:run', grantedOrganizationIds: [side.id, acme.id],
    });
    const exchanged = await testRequest('POST', '/api/extension-session', {
      rawBody: `token=${paired.token}`, headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    const { session_token: panel } = (await exchanged.json()) as { session_token: string };
    const slugs = async (cookies?: string, token?: string) =>
      (await call('GET', '/api/organizations', cookies, undefined, token)).json.organizations.map((o: { slug: string }) => o.slug).sort();
    expect(await slugs(undefined, panel)).toEqual(['acme', 'side']);
    expect(await slugs(cookie)).toEqual(['acme']);

    const session = async (cookies?: string, token?: string) =>
      (await call('GET', '/api/auth/get-session', cookies, undefined, token)).json;
    const [fromPanel, fromWeb] = [await session(undefined, panel), await session(cookie)];
    expect(fromPanel.user.id).toBe(fromWeb.user.id);
    expect(fromPanel.session.ssoProviderId).toBeNull();
    expect(fromWeb.session.ssoProviderId).toBe(`sso-${acme.id}`);
  });

  it('approves a device or command line for its own workspace only', async () => {
    const { side, cookie } = await employeeWithOwnWorkspace();
    const client = await createTestOAuthClient({ grant_types: ['urn:ietf:params:oauth:grant-type:device_code', 'refresh_token'] });
    const approve = async (organizationIds: string[], as = cookie) => {
      const { userCode } = await createTestDeviceCode(client.client_id, { resource: `${ORIGIN}/mcp` });
      const info = await call('GET', `/oauth/device/info?user_code=${userCode}`, as);
      expect(info.status, info.text).toBe(200);
      return {
        info,
        answer: await call('POST', '/oauth/device/approve', as, {
          user_code: userCode, approved: true, organization_ids: organizationIds, workspace_access: 'selected',
        }),
      };
    };
    const refused = await approve([side.id]);
    expect(refused.answer.status, refused.answer.text).toBe(403);
    expect(refused.info.text).not.toContain('Side project');
    const allowed = await approve([acme.id]);
    expect(allowed.answer.status, allowed.answer.text).toBe(200);
  });

  it('opens no agent, stream or device elsewhere', async () => {
    const { person, side, cookie } = await employeeWithOwnWorkspace();
    const sql = getTestDb();
    const [session] = await sql`SELECT token FROM session WHERE "ssoProviderId" IS NOT NULL`;
    const store = new UserAgentsStore();
    const agents = {
      acme: await createTestAgent({ organizationId: acme.id, ownerUserId: person.id }),
      side: await createTestAgent({ organizationId: side.id, ownerUserId: person.id }),
    };
    for (const agent of Object.values(agents)) await store.addAgent('external', person.id, agent.agentId, agent.organizationId);

    // The ticket the embedded chat opens its streams with.
    const ticketed = await call('GET', '/api/sse-ticket', undefined, undefined, session!.token as string);
    expect(ticketed.status, ticketed.text).toBe(200);
    const ticket = ticketed.json.ticket as string;
    const reachable = await withRequestPerson(async () => {
      const holder = (await verifySettingsToken(ticket))!;
      const owns = async (agentId: string) => (await verifyOwnedAgentAccess(holder, agentId, { userAgentsStore: store })).authorized;
      return { acme: await owns(agents.acme.agentId), side: await owns(agents.side.agentId) };
    });
    expect(reachable).toEqual({ acme: true, side: false });
    const stream = async (slug: string) => {
      const abort = new AbortController();
      const { status } = await testRequest('GET', `/api/${slug}/events?token=${encodeURIComponent(ticket)}`, { signal: abort.signal });
      abort.abort();
      return status;
    };
    expect(await stream('acme')).toBe(200);
    expect(await stream('side')).toBe(401);

    const device = async (organizationId: string, label: string) => {
      const [row] = await sql`
        INSERT INTO device_workers (user_id, worker_id, platform, capabilities, label, organization_id)
        VALUES (${person.id}, ${label}, 'macos', ${sql.json({})}, ${label}, ${organizationId}) RETURNING id
      `;
      return String(row!.id);
    };
    await device(acme.id, 'work-laptop');
    const home = await device(side.id, 'home-laptop');
    const devices = await call('GET', '/api/me/devices', cookie);
    expect(devices.text).toContain('work-laptop');
    expect(devices.text).not.toContain('home-laptop');
    expect((await call('DELETE', `/api/me/devices/${home}`, cookie)).status).toBe(404);
    expect((await call('PATCH', `/api/me/devices/${home}`, cookie, { organization_id: acme.id })).status).toBe(404);
  });

  it('leaves the person\'s own two-factor sign-in alone', async () => {
    const { person } = await employeeWithOwnWorkspace();
    await getTestDb()`UPDATE "user" SET "twoFactorEnabled" = true WHERE id = ${person.id}`;
    // The company decides how its people prove who they are, and gets no further with it.
    const cookie = arrived(await idp.signIn(EVE, { organizationSlug: 'acme' }));
    expect((await call('GET', '/api/acme/tokens', cookie)).status).toBe(200);
    expect((await call('GET', '/api/side/tokens', cookie)).status).toBe(403);
    expect((await call('POST', '/api/auth/two-factor/disable', cookie, {})).status).toBe(403);
  });

  it('ends a day after it began, through hops too', async () => {
    const { cookie } = await employeeWithOwnWorkspace();
    const [{ token }] = await getTestDb()`SELECT token FROM session WHERE "ssoProviderId" IS NOT NULL` as unknown as [{ token: string }];
    await getTestDb()`UPDATE session SET "createdAt" = NOW() - interval '25 hours' WHERE token = ${token}`;
    expect((await call('GET', '/api/acme/tokens', cookie)).status).toBe(401);
    expect((await testRequest('GET', `/api/exchange-token?token=${token}&next=/`)).status).toBe(401);
    expect((await call('GET', '/api/auth/get-session', cookie)).json).toBeNull();
  });
});

describe('requiring company sign-in', () => {
  let bob: TestUser;
  let bobCookie: string;

  beforeEach(async () => {
    await setUp();
    bob = await createTestUser({ email: `bob@${DOMAIN}` });
    await addUserToOrganization(bob.id, acme.id, 'admin');
    bobCookie = (await createTestSession(bob.id)).cookieHeader;
  });

  it('closes every other way in, and opens again when it is switched off', async () => {
    const other = await createTestOrganization({ slug: 'other' });
    await addUserToOrganization(bob.id, other.id, 'owner');
    const pat = (await createTestPAT(bob.id, acme.id, { scope: 'mcp:read mcp:write mcp:admin' })).token;
    const client = await createTestOAuthClient();
    const app = await createTestAccessToken(bob.id, acme.id, client.client_id);
    const wide = await createTestAccessToken(bob.id, other.id, client.client_id, { grantedOrganizationIds: [other.id, acme.id] });
    expect((await call('GET', '/api/acme/tokens', undefined, undefined, pat)).status).toBe(200);

    expect(await requireCompanySignIn()).toBeTruthy();

    for (const token of [pat, app.token]) {
      expect((await call('GET', '/api/acme/tokens', undefined, undefined, token)).status).toBe(401);
    }
    expect((await call('GET', '/api/acme/tokens', undefined, undefined, wide.token)).status).toBeGreaterThanOrEqual(401);
    expect((await testRequest('GET', `/api/exchange-token?token=${pat}&next=/`)).status).toBe(401);
    const browser = await call('GET', '/api/acme/tokens', bobCookie);
    expect(browser).toMatchObject({ status: 403, json: { error: 'sso_required' } });
    const members = await call('GET', `/api/auth/organization/list-members?organizationId=${acme.id}`, bobCookie);
    expect(members).toMatchObject({ status: 403, json: { code: 'SSO_REQUIRED' } });
    expect((await call('GET', '/api/other/tokens', bobCookie)).status).toBe(200);

    const company = arrived(await idp.signIn({ subject: 'idp-bob', email: bob.email }, { email: bob.email }));
    expect((await call('GET', '/api/acme/tokens', company)).status).toBe(200);
    expect(await roleIn(bob.email, acme.id)).toBe('admin');
    const minted = await call('POST', '/api/acme/tokens', company, { name: 'ci', scope: 'mcp:read' });
    expect(minted.status, minted.text).toBe(201);
    expect((await call('GET', '/api/acme/tokens', undefined, undefined, minted.json.token.token)).status).toBe(200);

    expect(await requireCompanySignIn(false)).toBeNull();
    expect((await call('GET', '/api/acme/tokens', bobCookie)).status).toBe(200);
    expect((await call('GET', '/api/acme/tokens', undefined, undefined, pat)).status).toBe(401);
  });

  it('lets an owner in to fix it, on the record, without handing out tokens', async () => {
    await requireCompanySignIn();
    for (let i = 0; i < 3; i++) expect((await call('GET', '/api/acme/tokens', ownerCookie)).status).toBe(200);
    const token = await call('POST', '/api/acme/tokens', ownerCookie, { name: 'back door', scope: 'mcp:read' });
    expect(token.status, token.text).toBe(403);
    const bypasses = (await auditTrail()).filter((entry) => entry.includes('without company sign-in'));
    expect(bypasses).toHaveLength(1);
  });

  it.each(['token', 'authorization_code', 'device_code'] as const)(
    'requires company sign-in to raise a retained workspace on a login %s', async (kind) => {
      await requireCompanySignIn();
      const sql = getTestDb();
      const client = await createTestOAuthClient();
      const other = await createTestOrganization({ slug: 'other' });
      await addUserToOrganization(bob.id, other.id, 'owner');
      await createTestAccessToken(bob.id, kind === 'token' ? acme.id : other.id, client.client_id, {
        scope: kind === 'token' ? 'mcp:read' : 'mcp:read mcp:write',
      });
      if (kind === 'authorization_code') {
        await new OAuthProvider(sql, ORIGIN).createAuthorizationCode({
          client_id: client.client_id, redirect_uri: 'https://app.example.com/callback',
          response_type: 'code', code_challenge: 'synthetic-challenge', code_challenge_method: 'S256',
          scope: 'mcp:read',
        }, bob.id, null, [acme.id]);
      } else if (kind === 'device_code') {
        const device = await createTestDeviceCode(client.client_id, { scope: 'mcp:read' });
        await sql`
          UPDATE oauth_device_codes SET user_id = ${bob.id}, status = 'approved',
            granted_organization_ids = ${pgTextArray([acme.id])}::text[]
          WHERE device_code = ${device.deviceCode}
        `;
      }
      const scopes = () => sql`
        SELECT 'token' AS kind, id AS key, scope FROM oauth_tokens WHERE client_id = ${client.client_id}
        UNION ALL SELECT 'authorization_code', code, scope FROM oauth_authorization_codes WHERE client_id = ${client.client_id}
        UNION ALL SELECT 'device_code', device_code, scope FROM oauth_device_codes WHERE client_id = ${client.client_id}
        ORDER BY kind, key
      `;
      const change = (level: string) =>
        call('POST', `/api/me/logins/${client.client_id}/access`, bobCookie, { level });
      const before = await scopes();
      const refused = await change('write');
      expect(refused).toMatchObject({ status: 403, json: { error: 'sso_required' } });
      expect(await scopes()).toEqual(before);

      // Keeping or lowering access never needs company sign-in.
      const lowered = await change('read');
      expect(lowered.status, lowered.text).toBe(200);
      expect((await scopes()).every((row) => row.scope === 'mcp:read')).toBe(true);
    },
  );

  it('lets ordinary sign-in remove a company workspace while raising only the retained workspace', async () => {
    await requireCompanySignIn();
    const sql = getTestDb();
    const other = await createTestOrganization({ slug: 'other' });
    await addUserToOrganization(bob.id, other.id, 'owner');
    const client = await createTestOAuthClient();
    await createTestAccessToken(bob.id, acme.id, client.client_id, {
      scope: 'mcp:read', grantedOrganizationIds: [acme.id, other.id],
    });
    await sql`UPDATE oauth_tokens SET organization_id = NULL WHERE client_id = ${client.client_id}`;
    const changed = await call('POST', `/api/me/logins/${client.client_id}/access`, bobCookie, {
      remove: [acme.slug], level: 'write',
    });
    expect(changed.status, changed.text).toBe(200);
    expect(changed.json).toMatchObject({ level: 'write', workspaces: [{ id: other.id }] });
    expect(changed.json.workspaces).toHaveLength(1);
  });

  it.each(['pat', 'sso-pat', 'oauth', 'wide-oauth'] as const)('rechecks an in-flight %s before minting a replacement', async (kind) => {
    const sql = getTestDb();
    const other = await createTestOrganization({ slug: 'other' });
    await addUserToOrganization(bob.id, other.id, 'owner');
    const client = await createTestOAuthClient();
    if (kind === 'sso-pat') arrived(await idp.signIn({ subject: 'idp-bob', email: bob.email }, { email: bob.email }));
    const source = kind === 'pat' || kind === 'sso-pat'
      ? await createTestPAT(bob.id, acme.id)
      : await createTestAccessToken(bob.id, kind === 'wide-oauth' ? other.id : acme.id, client.client_id, {
        grantedOrganizationIds: kind === 'wide-oauth' ? [other.id, acme.id] : [acme.id],
      });

    await withRequestPerson(async () => {
      await noteBearerHolder(new Request(ORIGIN), source.token);
      // The request authenticated before the owner locked the workspace and
      // revoked its grant. Minting must check the credential again after that.
      await requireCompanySignIn();
      const provider = new OAuthProvider(sql, ORIGIN);
      const current = await provider.verifyAccessToken(source.token);
      if (kind === 'wide-oauth') expect(current?.grantedOrganizationIds).toEqual([other.id]);
      else expect(current).toBeNull();
      await expect(new PersonalAccessTokenService(sql).create(bob.id, acme.id, 'replacement'))
        .rejects.toMatchObject({ httpStatus: kind === 'wide-oauth' ? 403 : 401 });
    });
    expect(await sql`
      SELECT id FROM personal_access_tokens
      WHERE user_id = ${bob.id} AND organization_id = ${acme.id} AND revoked_at IS NULL
    `).toHaveLength(0);
  });

  it('lets a current company-issued PAT mint a device child in its workspace', async () => {
    await requireCompanySignIn();
    arrived(await idp.signIn({ subject: 'idp-bob', email: bob.email }, { email: bob.email }));
    const minted = await createTestPAT(bob.id, acme.id, { scope: 'device_worker:run' });
    const child = await call('POST', '/api/me/devices/mint-child-token', undefined, { platform: 'headless' }, minted.token);
    expect(child.status, child.text).toBe(200);
    const verified = await new PersonalAccessTokenService(getTestDb()).verify(child.json.access_token);
    expect(verified?.organizationId).toBe(acme.id);
    expect(verified?.workerId).toBe(child.json.worker_id);
  });

  it('is for owners, and only once it is known to work', async () => {
    const require = (cookie: string) => call('POST', '/api/auth/sso/set-required', cookie, { organizationId: acme.id, required: true });
    expect((await require(bobCookie)).status).toBe(403);
    expect(await require(ownerCookie)).toMatchObject({ status: 409, json: { code: 'SSO_NOT_TESTED' } });
    const pat = (await createTestPAT(owner.id, acme.id, { scope: 'mcp:read mcp:write mcp:admin' })).token;
    const viaPat = cookiesFrom((await testRequest('GET', `/api/exchange-token?token=${pat}&next=/`)).headers);
    expect(await require(viaPat)).toMatchObject({ status: 403, json: { code: 'HUMAN_SESSION_REQUIRED' } });
    await getTestDb()`UPDATE "ssoProvider" SET "domainVerified" = false`;
    expect(await require(ownerCookie)).toMatchObject({ status: 409, json: { code: 'SSO_NOT_VERIFIED' } });
  });

  it('refuses to remove the provider everyone depends on', async () => {
    const requiredAt = await requireCompanySignIn();
    const shown = await call('GET', `/api/auth/sso/get-provider?providerId=sso-${acme.id}`, ownerCookie);
    expect(shown.json.ssoRequiredAt, shown.text).toBe(requiredAt);
    const removed = await call('POST', '/api/auth/sso/delete-provider', ownerCookie, { providerId: `sso-${acme.id}` });
    expect(removed).toMatchObject({ status: 409, json: { code: 'SSO_STILL_REQUIRED' } });
    const moved = await call('POST', '/api/auth/sso/update-provider', ownerCookie, { providerId: `sso-${acme.id}`, domain: 'new.example.com' });
    expect(moved).toMatchObject({ status: 409, json: { code: 'SSO_STILL_REQUIRED' } });
    const rotated = await call('POST', '/api/auth/sso/update-provider', ownerCookie, {
      providerId: `sso-${acme.id}`, oidcConfig: { clientSecret: 'rotated-secret' },
    });
    expect(rotated.status, rotated.text).toBe(200);
    const [row] = await getTestDb()`SELECT "domainVerified" FROM "ssoProvider"`;
    expect(row!.domainVerified).toBe(true);
  });

  it('keeps required sign-in discoverable after a casing-only domain update', async () => {
    await requireCompanySignIn();
    const updated = await call('POST', '/api/auth/sso/update-provider', ownerCookie, {
      providerId: `sso-${acme.id}`, domain: DOMAIN.toUpperCase(),
    });
    expect(updated.status, updated.text).toBe(200);
    const [row] = await getTestDb()`SELECT domain, "domainVerified" FROM "ssoProvider"`;
    expect(row).toMatchObject({ domain: DOMAIN, domainVerified: true });
    arrived(await idp.signIn(EVE, { email: EVE.email }));
  });
});

describe('setting it up', () => {
  it('never shows the secret again, and stores it encrypted', async () => {
    const registered = await register('oidc');
    expect(registered.text).not.toContain(OIDC_CLIENT_SECRET);
    const shown = await call('GET', `/api/auth/sso/get-provider?providerId=${registered.json.providerId}`, ownerCookie);
    expect(shown.status, shown.text).toBe(200);
    expect(shown.text).not.toContain(OIDC_CLIENT_SECRET);
    expect(shown.json.ssoRequiredAt).toBeNull();
    const [row] = await getTestDb()`SELECT * FROM "ssoProvider"`;
    expect(JSON.stringify(row)).not.toContain(OIDC_CLIENT_SECRET);
    expect(String(row!.oidcConfig)).not.toContain('clientSecret');
    expect((await auditTrail()).join('\n')).not.toContain(OIDC_CLIENT_SECRET);
  });

  it('is for owners and admins, and for owners alone once the domain is verified', async () => {
    const admin = await createTestUser();
    const member = await createTestUser();
    const stranger = await createTestUser();
    await addUserToOrganization(admin.id, acme.id, 'admin');
    await addUserToOrganization(member.id, acme.id, 'member');
    const cookieOf = async (user: TestUser) => (await createTestSession(user.id)).cookieHeader;
    const adminCookie = await cookieOf(admin);
    expect((await register('oidc', '')).status).toBe(401);
    for (const user of [member, stranger]) expect((await register('oidc', await cookieOf(user))).status).toBe(403);
    const providerId = `sso-${acme.id}`;
    for (const user of [member, stranger]) {
      expect((await call('GET', `/api/auth/sso/get-provider?providerId=${providerId}`, await cookieOf(user))).status).toBe(403);
    }
    await getTestDb()`DELETE FROM "ssoProvider"`;
    expect((await register('oidc', adminCookie)).status).toBe(200);
    const change = { providerId, oidcConfig: { clientId: 'another' } };
    expect((await call('POST', '/api/auth/sso/update-provider', adminCookie, change)).status).toBe(200);
    await getTestDb()`UPDATE "ssoProvider" SET "domainVerified" = true`;
    expect((await call('POST', '/api/auth/sso/update-provider', adminCookie, change)).status).toBe(403);
    expect((await call('POST', '/api/auth/sso/delete-provider', adminCookie, { providerId })).status).toBe(403);
    expect((await call('POST', '/api/auth/sso/update-provider', ownerCookie, change)).status).toBe(200);
  });

  it('gives a domain to one workspace', async () => {
    const rival = await createTestOrganization({ slug: 'rival' });
    await addUserToOrganization(owner.id, rival.id, 'owner');
    await setUp();
    const second = await register('oidc', ownerCookie, rival.id);
    expect(second.status, second.text).toBe(200);
    const verify = await call('POST', '/api/auth/sso/verify-domain', ownerCookie, { providerId: second.json.providerId });
    expect(verify).toMatchObject({ status: 409, json: { code: 'SSO_DOMAIN_TAKEN' } });
    expect(await register('oidc')).toMatchObject({ status: 409, json: { code: 'SSO_ALREADY_SET_UP' } });
  });

  it('gives the domain back when its workspace is deleted, and ends what it opened', async () => {
    const { person, side, cookie } = await employeeWithOwnWorkspace();
    const pat = (await createTestPAT(person.id, acme.id, { scope: 'mcp:admin' })).token;
    const own = (await createTestPAT(person.id, side.id, { scope: 'mcp:read' })).token;
    const next = await createTestOrganization({ slug: 'acme-again' });
    await addUserToOrganization(owner.id, next.id, 'owner');
    const { providerId, domainVerificationToken } = (await register('oidc', ownerCookie, next.id)).json;
    idp.publishTxt(`_lobu-${providerId}.${DOMAIN}`, domainVerificationToken);

    const deleted = await call('POST', '/api/auth/organization/delete', ownerCookie, { organizationId: acme.id });
    expect(deleted.status, deleted.text).toBe(200);
    expect(await getTestDb()`SELECT 1 FROM "ssoProvider" WHERE "organizationId" = ${acme.id}`).toHaveLength(0);
    expect((await call('GET', '/api/auth/get-session', cookie)).json).toBeNull();
    expect((await testRequest('GET', `/api/exchange-token?token=${pat}&next=/`)).status).toBe(401);
    expect((await call('GET', '/api/side/tokens', undefined, undefined, own)).status).toBe(200);

    const verified = await call('POST', '/api/auth/sso/verify-domain', ownerCookie, { providerId });
    expect(verified.status, verified.text).toBeLessThan(300);
    arrived(await idp.signIn(EVE, { email: EVE.email }));
    expect(await roleIn(EVE.email, next.id)).toBe('member');
  });

  it('proves a changed domain again', async () => {
    const providerId = await setUp();
    const changed = await call('POST', '/api/auth/sso/update-provider', ownerCookie, { providerId, domain: 'victim.example.com' });
    expect(changed.status, changed.text).toBe(200);
    const signIn = await call('POST', '/api/auth/sign-in/sso', undefined, { email: 'ceo@victim.example.com', callbackURL: '/' });
    expect(signIn).toMatchObject({ status: 404, json: { code: 'SSO_NOT_SET_UP' } });
  });

  it.each([
    ['a private token address', { token_endpoint: 'https://10.0.0.5/token' }],
    ['a private key address', { jwks_uri: 'https://169.254.169.254/keys' }],
    ['another issuer', { issuer: 'https://elsewhere.example.com' }],
  ])('refuses a provider that names %s', async (_name, discovery) => {
    idp.discovery = discovery;
    const answer = await register('oidc');
    expect(answer.status, answer.text).toBe(400);
    expect(await getTestDb()`SELECT 1 FROM "ssoProvider"`).toHaveLength(0);
  });

  it('refuses settings Lobu does not offer', async () => {
    const answer = await call('POST', '/api/auth/sso/register', ownerCookie, {
      organizationId: acme.id, domain: DOMAIN, issuer: idp.oidcSettings.issuer,
      oidcConfig: { ...idp.oidcSettings.oidcConfig, tokenEndpoint: 'https://10.0.0.5/token', skipDiscovery: true },
    });
    expect(answer).toMatchObject({ status: 400, json: { code: 'INVALID_SSO_SETTINGS' } });
  });

  it('ends the sessions and tokens it gave when it is removed', async () => {
    const { person, side, cookie } = await employeeWithOwnWorkspace();
    const pat = (await createTestPAT(person.id, acme.id, { scope: 'mcp:read' })).token;
    const own = (await createTestPAT(person.id, side.id, { scope: 'mcp:read' })).token;
    const removed = await call('POST', '/api/auth/sso/delete-provider', ownerCookie, { providerId: `sso-${acme.id}` });
    expect(removed.status, removed.text).toBe(200);
    expect((await call('GET', '/api/acme/tokens', cookie)).status).toBe(401);
    expect((await call('GET', '/api/acme/tokens', undefined, undefined, pat)).status).toBe(401);
    expect((await call('GET', '/api/side/tokens', undefined, undefined, own)).status).toBe(200);
    expect(await roleIn(EVE.email, acme.id)).toBe('member');
  });

  it('records each change for the workspace', async () => {
    await setUp();
    await requireCompanySignIn();
    await expect.poll(async () => (await auditTrail()).join('\n')).toContain('Company sign-in is now required');
    const trail = (await auditTrail()).join('\n');
    expect(trail).toContain(`Company sign-in set up for ${DOMAIN}`);
    expect(trail).toContain(`Company sign-in domain ${DOMAIN} verified`);
  });
});

describe('concurrent provider changes', () => {
  it.each([
    ['GET', '/api/exchange-token?token=', 'pat'],
    ['POST', '/api/extension-session', 'pat'],
    ['GET', '/api/sse-ticket', 'pat'],
    ['GET', '/api/exchange-token?token=', 'oauth'],
    ['POST', '/api/extension-session', 'oauth'],
    ['GET', '/api/sse-ticket', 'oauth'],
  ] as const)('rejects %s %s when removal revokes its %s during verification', async (method, path, kind) => {
    const { person } = await employeeWithOwnWorkspace();
    const source = kind === 'pat'
      ? await createTestPAT(person.id, acme.id, { scope: 'mcp:admin' })
      : await createTestAccessToken(person.id, acme.id, (await createTestOAuthClient()).client_id, { scope: 'mcp:admin', authorizationGrantType: 'device_code' });
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const verify = OAuthProvider.prototype.verifyAccessToken;
    let paused = false;
    vi.spyOn(OAuthProvider.prototype, 'verifyAccessToken').mockImplementation(async function (token) {
      const result = await verify.call(this, token);
      if (token === source.token && !paused) {
        paused = true;
        entered.resolve();
        await resume.promise;
      }
      return result;
    });
    const pending = path.endsWith('=')
      ? call(method, path + encodeURIComponent(source.token))
      : path.endsWith('extension-session')
        ? testRequest(method, path, { rawBody: new URLSearchParams({ token: source.token }).toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }).then(async (response) => ({ status: response.status, headers: response.headers, json: await response.json(), text: '' }))
        : call(method, path, undefined, undefined, source.token);
    try {
      await entered.promise;
      const removed = await call('POST', '/api/auth/sso/delete-provider', ownerCookie, { providerId: `sso-${acme.id}` });
      expect(removed.status, removed.text).toBe(200);
    } finally { resume.resolve(); }
    const result = await pending;
    expect(result).toMatchObject({ status: 401, json: { error: 'invalid_token' } });
    expect(result.headers.get('set-cookie')).toBeNull();
    expect(await getTestDb()`SELECT id FROM session WHERE "userId" = ${person.id}`).toHaveLength(0);
  });

  it.each(['before', 'during'] as const)('ends a session made from a revoked token %s sign-in is required', async (when) => {
    const { person } = await employeeWithOwnWorkspace();
    const { token } = await createTestPAT(person.id, acme.id, { scope: 'mcp:admin' });
    const exchange = () => testRequest('POST', '/api/extension-session', {
      rawBody: new URLSearchParams({ token }).toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    const requireSignIn = () => call('POST', '/api/auth/sso/set-required', ownerCookie, { organizationId: acme.id, required: true });
    const sessions = () => getTestDb()`SELECT id FROM session WHERE "userId" = ${person.id} AND "userAgent" LIKE 'lobu-token-exchange%'`;
    if (when === 'before') {
      expect((await exchange()).status).toBe(200);
      expect(await sessions()).toHaveLength(1);
      await requireCompanySignIn();
    } else {
      arrived(await idp.signIn({ subject: 'idp-olivia', email: owner.email }, { organizationSlug: 'acme' }));
      const verify = OAuthProvider.prototype.verifyAccessToken;
      let required = false;
      vi.spyOn(OAuthProvider.prototype, 'verifyAccessToken').mockImplementation(async function (value) {
        const result = await verify.call(this, value);
        if (value === token && !required) {
          required = true;
          expect(await requireSignIn()).toMatchObject({ status: 200 });
        }
        return result;
      });
      expect((await exchange()).status).toBe(401);
      expect(required).toBe(true);
    }
    expect(await sessions()).toHaveLength(0);
  });

  it('waits for a requirement in progress before handing over a session', async () => {
    const { person } = await employeeWithOwnWorkspace();
    const { token } = await createTestPAT(person.id, acme.id, { scope: 'mcp:admin' });
    let exchanged: ReturnType<typeof testRequest> | undefined;
    // `set-required` after its last statement, before it commits.
    await getTestDb().begin(async (tx) => {
      await tx`SELECT 1 FROM organization WHERE id = ${acme.id} FOR NO KEY UPDATE`;
      await tx`UPDATE personal_access_tokens SET revoked_at = NOW() WHERE user_id = ${person.id}`;
      exchanged = testRequest('GET', `/api/exchange-token?token=${token}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    expect((await exchanged)?.status).toBe(401);
    expect(await getTestDb()`SELECT id FROM session WHERE "userId" = ${person.id} AND "userAgent" LIKE 'lobu-token-exchange%'`).toHaveLength(0);
  });

  it('serves more sign-ins, exchanges and changes at once than there are database connections', async () => {
    const { person } = await employeeWithOwnWorkspace();
    const { token } = await createTestPAT(person.id, acme.id, { scope: 'mcp:admin' });
    const atOnce = <T>(run: () => Promise<T>) => Promise.all(Array.from({ length: 30 }, run));

    for (const signIn of await atOnce(() => idp.signIn(EVE, { organizationSlug: 'acme' }))) arrived(signIn);
    const exchanges = await atOnce(() => testRequest('GET', `/api/exchange-token?token=${token}`));
    expect(new Set(exchanges.map(({ status }) => status))).toEqual(new Set([302]));
    const changes = await atOnce(() => call('POST', '/api/auth/sso/update-provider', ownerCookie, {
      providerId: `sso-${acme.id}`, oidcConfig: { clientSecret: 'rotated' },
    }));
    expect(new Set(changes.map(({ status }) => status))).toEqual(new Set([200]));
  });

  it.each([
    ['starts requiring it', '/api/auth/sso/set-required', { required: true }, 1],
    ['is deleted', '/api/auth/organization/delete', {}, 0],
  ] as const)('lets a sign-in finish while the workspace %s', async (_name, path, body, sessionsLeft) => {
    await setUp();
    arrived(await idp.signIn({ subject: 'idp-olivia', email: owner.email }, { organizationSlug: 'acme' }));
    let change: ReturnType<typeof call> | undefined;
    // What the sign-in callback does in one transaction: lock the provider,
    // then insert a session that refers to the workspace.
    await getTestDb().begin(async (tx) => {
      await tx`UPDATE "ssoProvider" SET "providerId" = "providerId" WHERE "organizationId" = ${acme.id}`;
      change = call('POST', path, ownerCookie, { organizationId: acme.id, ...body });
      await new Promise((resolve) => setTimeout(resolve, 500));
      await tx`
        INSERT INTO session (id, "userId", token, "expiresAt", "createdAt", "updatedAt", "activeOrganizationId", "ssoProviderId")
        VALUES ('racing', ${owner.id}, 'racing', NOW() + interval '1 day', NOW(), NOW(), ${acme.id}, ${`sso-${acme.id}`})
      `;
    });
    expect(await change).toMatchObject({ status: 200 });
    expect(await getTestDb()`SELECT id FROM session WHERE id = 'racing'`).toHaveLength(sessionsLeft);
  });

  it('lets an app refresh its token while the workspace is deleted', async () => {
    const { person } = await employeeWithOwnWorkspace();
    const { client_id: clientId } = await createTestOAuthClient();
    await createTestAccessToken(person.id, acme.id, clientId, { scope: 'mcp:read' });
    let deleted: ReturnType<typeof call> | undefined;
    // What a refresh does in one transaction: lock the registration, then
    // insert a token that refers to the workspace.
    await getTestDb().begin(async (tx) => {
      await tx`SELECT 1 FROM oauth_clients WHERE id = ${clientId} FOR UPDATE`;
      deleted = call('POST', '/api/auth/organization/delete', ownerCookie, { organizationId: acme.id });
      await new Promise((resolve) => setTimeout(resolve, 500));
      await tx`SELECT 1 FROM organization WHERE id = ${acme.id} FOR KEY SHARE`;
    });
    expect(await deleted).toMatchObject({ status: 200 });
    expect(await getTestDb()`SELECT 1 FROM oauth_tokens WHERE client_id = ${clientId} AND revoked_at IS NULL`).toHaveLength(0);
  });

  it('rechecks required sign-in after the initial update authorization', async () => {
    await setUp();
    arrived(await idp.signIn({ subject: 'idp-olivia', email: owner.email }, { organizationSlug: 'acme' }));
    const readRole = membership.getMembershipRole;
    let transitioned = false;
    vi.spyOn(membership, 'getMembershipRole').mockImplementation(async (org, user) => {
      const role = await readRole(org, user);
      if (org === acme.id && user === owner.id && !transitioned) {
        transitioned = true;
        const required = await call('POST', '/api/auth/sso/set-required', ownerCookie, { organizationId: acme.id, required: true });
        expect(required.status, required.text).toBe(200);
      }
      return role;
    });
    const changed = await call('POST', '/api/auth/sso/update-provider', ownerCookie, { providerId: `sso-${acme.id}`, domain: 'other.example.com' });
    expect(changed).toMatchObject({ status: 409, json: { code: 'SSO_PROVIDER_MUTATION_REJECTED' } });
    const [provider] = await getTestDb()`SELECT domain, "domainVerified" FROM "ssoProvider"`;
    expect(provider).toMatchObject({ domain: DOMAIN, domainVerified: true });
  });

  it.each(['update', 'delete'] as const)('refuses an admin %s when the owner verifies the domain meanwhile', async (action) => {
    const registered = await register('oidc');
    expect(registered.status, registered.text).toBe(200);
    const { providerId, domainVerificationToken } = registered.json;
    idp.publishTxt(`_lobu-${providerId}.${DOMAIN}`, domainVerificationToken);
    const admin = await createTestUser();
    await addUserToOrganization(admin.id, acme.id, 'admin');
    const adminCookie = (await createTestSession(admin.id)).cookieHeader;
    const readRole = membership.getMembershipRole;
    let transitioned = false;
    vi.spyOn(membership, 'getMembershipRole').mockImplementation(async (org, user) => {
      const role = await readRole(org, user);
      if (org === acme.id && user === admin.id && !transitioned) {
        transitioned = true;
        const verified = await call('POST', '/api/auth/sso/verify-domain', ownerCookie, { providerId });
        expect(verified.status, verified.text).toBe(204);
      }
      return role;
    });
    const changed = await call('POST', `/api/auth/sso/${action}-provider`, adminCookie, {
      providerId, ...(action === 'update' ? { oidcConfig: { clientSecret: 'changed-secret' } } : {}),
    });
    expect(changed.status, changed.text).toBe(409);
    const shown = await call('GET', `/api/auth/sso/get-provider?providerId=${providerId}`, ownerCookie);
    expect(shown.status, shown.text).toBe(200);
    expect(shown.json.domainVerified).toBe(true);
  });
});
