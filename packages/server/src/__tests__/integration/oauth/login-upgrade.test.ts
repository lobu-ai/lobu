/**
 * A connected app's login is changed by its owner from the Lobu web app, not
 * by reconnecting: a denial the person could lift carries a link to the
 * login's page (`fix.url`), and `POST /api/me/logins/:clientId/access` adds or
 * removes workspaces and sets the level on the live token rows, so the app's next
 * call with the same bearer (and its next refresh) carries it.
 *
 * Driven over a real OAuth MCP session and the real HTTP routes.
 */
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { OAuthProvider } from '../../../auth/oauth/provider';
import { hashToken } from '../../../auth/oauth/utils';
import { parsePgTextArray, pgTextArray } from '../../../db/client';
import { clearMcpSessions } from '../../setup/mcp-session-cache';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestOAuthClient,
  createTestOrganization,
  createTestSession,
  createTestUser,
  seedSystemEntityTypes,
} from '../../setup/test-fixtures';
import { get, mcpRequest, post as requestPost } from '../../setup/test-helpers';

const MULTI = { LOBU_OAUTH_MULTI_WORKSPACE_GRANTS: '1' };

const post = (path: string, options?: Parameters<typeof requestPost>[1]) =>
  requestPost(path, { ...options, headers: { Origin: 'http://localhost', ...options?.headers } });

async function seedLogin() {
  const sql = getTestDb();
  await seedSystemEntityTypes();
  const home = await createTestOrganization({ name: 'Upgrade Home', slug: 'upgrade-home' });
  const other = await createTestOrganization({ name: 'Upgrade Other', slug: 'upgrade-other' });
  const stranger = await createTestOrganization({ name: 'Upgrade Stranger', slug: 'upgrade-stranger' });
  const owner = await createTestUser({ email: 'upgrade-owner@test.example.com' });
  await addUserToOrganization(owner.id, home.id, 'owner');
  await addUserToOrganization(owner.id, other.id, 'member');
  const client = await createTestOAuthClient({
    client_name: 'Upgrade App',
    redirect_uris: ['https://app.example.com/callback'],
  });
  // An account login: no default workspace, one granted workspace.
  const token = 'upgrade-access-token';
  await sql`
    INSERT INTO oauth_tokens (
      id, token_type, token_hash, client_id, user_id, organization_id,
      granted_organization_ids, authorization_grant_type, scope, expires_at
    ) VALUES
      ('upgrade-access', 'access', ${hashToken(token)}, ${client.client_id},
       ${owner.id}, NULL, ${pgTextArray([home.id])}::text[], 'authorization_code',
       'mcp:read mcp:write', NOW() + INTERVAL '1 hour'),
      ('upgrade-refresh', 'refresh', ${hashToken('upgrade-refresh-token')}, ${client.client_id},
       ${owner.id}, NULL, ${pgTextArray([home.id])}::text[], 'authorization_code',
       'mcp:read mcp:write', NOW() + INTERVAL '30 days')
  `;
  const { cookieHeader } = await createTestSession(owner.id);
  return { sql, home, other, stranger, owner, client, token, cookie: cookieHeader };
}

async function callTool(token: string, name: string, args: Record<string, unknown>, orgSlug?: string) {
  const response = await mcpRequest<any>('tools/call', { name, arguments: args }, { token, orgSlug });
  const result = response.result as any;
  return {
    result,
    // A JSON-RPC error (for example a dropped session) is not a tool result.
    rpcError: (response as any).error as { message: string } | undefined,
    text: (result?.content ?? []).map((c: any) => c.text ?? '').join('\n') as string,
    fix: result?.structuredContent?.error?.fix as
      | { action: string; url?: string; who: string; workspace: string | null }
      | undefined,
  };
}

const searchIn = (token: string, workspace: string) =>
  callTool(token, 'search_memory', { query: 'upgrade probe', workspace });

describe('login upgrade links', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  it.each([
    {},
    { Origin: 'http://attacker.localhost' },
    { Origin: 'https://attacker.example.com' },
    { Origin: 'null' },
    { Origin: 'not a URL' },
    { Referer: 'http://attacker.localhost/page' },
    { Origin: 'http://attacker.localhost', Referer: 'http://localhost/page' },
    { Origin: 'null', Referer: 'http://localhost/page' },
  ])('rejects a browser grant with untrusted origin headers %j without changing access', async (headers) => {
    const { sql, other, client, cookie } = await seedLogin();
    const before = await sql`
      SELECT id, scope, granted_organization_ids FROM oauth_tokens
      WHERE client_id = ${client.client_id} ORDER BY id
    `;
    const response = await requestPost(`/api/me/logins/${client.client_id}/access`, {
      cookie,
      // A simple cross-origin fetch can send JSON as text/plain, without preflight.
      rawBody: JSON.stringify({ add: [other.slug], level: 'write' }),
      headers: { 'Content-Type': 'text/plain', ...headers } as Record<string, string>,
      env: MULTI,
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'forbidden' });
    const after = await sql`
      SELECT id, scope, granted_organization_ids FROM oauth_tokens
      WHERE client_id = ${client.client_id} ORDER BY id
    `;
    expect(after).toEqual(before);
  });

  it.each<Record<string, string>>([
    { Referer: 'http://localhost/agents/connected' },
    { Origin: 'https://app.example.com', 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'app.example.com' },
  ])('accepts a same-origin browser grant with headers %j', async (headers) => {
    const { other, client, cookie } = await seedLogin();
    const response = await requestPost(`/api/me/logins/${client.client_id}/access`, {
      cookie,
      body: { add: [other.slug] },
      headers,
      env: MULTI,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      workspaces: [{ slug: 'upgrade-home' }, { slug: other.slug }],
    });
  });

  it('reports the older live admin bearer after a refresh narrows the newest grant', async () => {
    const { sql, home, client, cookie } = await seedLogin();
    await sql`
      UPDATE oauth_tokens SET scope = 'mcp:read mcp:write mcp:admin'
      WHERE client_id = ${client.client_id}
    `;
    // A public client's narrowing refresh rotates the admin refresh row away;
    // a confidential client would keep it.
    await sql`UPDATE oauth_clients SET token_endpoint_auth_method = 'none' WHERE id = ${client.client_id}`;
    const refreshed = await new OAuthProvider(sql, undefined, true).refreshAccessToken({
      grant_type: 'refresh_token',
      client_id: client.client_id,
      client_secret: client.client_secret,
      refresh_token: 'upgrade-refresh-token',
      scope: 'mcp:read',
    });
    expect(refreshed).toMatchObject({ scope: 'mcp:read' });
    const view = await get(`/api/me/logins/${client.client_id}`, { cookie, env: MULTI });
    expect(view.status).toBe(200);
    expect(await view.json()).toMatchObject({ level: 'admin', workspaces: [{ id: home.id }] });

    // The consumed admin refresh row is revoked; only its older bearer still carries admin.
    await sql`UPDATE oauth_tokens SET expires_at = NOW() - INTERVAL '1 second' WHERE id = 'upgrade-access'`;
    const afterExpiry = await get(`/api/me/logins/${client.client_id}`, { cookie, env: MULTI });
    expect(await afterExpiry.json()).toMatchObject({ level: 'read' });
  });

  it('reports workspaces retained by older tokens after reauthorization selects another workspace', async () => {
    const { sql, home, other, owner, client, cookie } = await seedLogin();
    const provider = new OAuthProvider(sql, 'https://lobu.test', true);
    const verifier = 'synthetic-reauthorization-code-verifier';
    const redirectUri = 'https://app.example.com/callback';
    const code = await provider.createAuthorizationCode({
      client_id: client.client_id,
      redirect_uri: redirectUri,
      response_type: 'code',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      scope: 'mcp:read',
    }, owner.id, null, [other.id]);
    const issued = await provider.exchangeAuthorizationCode({
      grant_type: 'authorization_code', client_id: client.client_id,
      client_secret: client.client_secret, code, code_verifier: verifier, redirect_uri: redirectUri,
    });
    expect(issued).not.toHaveProperty('error');

    const view = await get(`/api/me/logins/${client.client_id}`, { cookie, env: MULTI });
    expect(view.status).toBe(200);
    const body = await view.json();
    expect(body.level).toBe('write');
    expect(body.workspaces.map((workspace: { id: string }) => workspace.id).sort())
      .toEqual([home.id, other.id].sort());
  });

  it.each([false, true])('lists and disconnects all live workspaces when separate grants exceed the per-grant workspace limit (home-bound: %s)', async (homeBound) => {
    const { sql, home, other, owner, client, token, cookie } = await seedLogin();
    const olderIds = [home.id];
    for (let i = 0; i < 49; i++) {
      const workspace = await createTestOrganization({ name: `Retained ${i}`, slug: `retained-${i}` });
      await addUserToOrganization(owner.id, workspace.id, 'member');
      olderIds.push(workspace.id);
    }
    await sql`
      UPDATE oauth_tokens SET granted_organization_ids = ${pgTextArray(olderIds)}::text[],
        organization_id = ${homeBound ? home.id : null}
      WHERE id = 'upgrade-access'
    `;
    await sql`
      UPDATE oauth_tokens SET granted_organization_ids = ${pgTextArray([other.id])}::text[],
        organization_id = ${homeBound ? other.id : null}
      WHERE id = 'upgrade-refresh'
    `;
    const view = await get(`/api/me/logins/${client.client_id}`, { cookie, env: MULTI });
    expect(view.status).toBe(200);
    const body = await view.json();
    expect(body.workspaces.map((workspace: { id: string }) => workspace.id).sort())
      .toEqual([...olderIds, other.id].sort());

    const remove = body.workspaces.map((workspace: { slug: string }) => workspace.slug);
    const unconfirmed = await post(`/api/me/logins/${client.client_id}/access`, {
      cookie, body: { remove }, env: MULTI,
    });
    expect(unconfirmed.status).toBe(409);
    expect(await unconfirmed.json()).toMatchObject({ error: 'would_disconnect' });

    const ended = await post(`/api/me/logins/${client.client_id}/access`, {
      cookie, body: { remove, disconnect: true }, env: MULTI,
    });
    expect(ended.status).toBe(200);
    expect(await ended.json()).toMatchObject({ level: null, workspaces: [], disconnected: true });
    const tokens = await sql`SELECT revoked_at FROM oauth_tokens WHERE client_id = ${client.client_id}`;
    expect(tokens.every((row) => row.revoked_at !== null)).toBe(true);
    expect((await get('/oauth/userinfo', { token })).status).toBe(401);
  });

  it('links an ungranted workspace to the login page, and the grant reaches the same bearer and its refresh', async () => {
    const { sql, home, other, client, token, cookie } = await seedLogin();

    const denied = await searchIn(token, other.slug);
    expect(denied.result?.isError).toBe(true);
    expect(denied.fix).toMatchObject({ action: 'grant_workspace', who: 'you', workspace: other.slug });
    expect(denied.fix?.url).toContain(`/${other.slug}/agents/connected/${client.client_id}?grant=1`);
    expect(denied.text).toContain(denied.fix?.url);

    // query_sdk reaching the same workspace carries the same structured fix.
    const sdkDenied = await callTool(token, 'query_sdk', {
      script: `export default async (ctx, client) => (await client.org('${other.slug}')).organizations.current();`,
    });
    expect(sdkDenied.result?.structuredContent).toMatchObject({ success: false, error: { fix: denied.fix } });

    const granted = await post(`/api/me/logins/${client.client_id}/access`, {
      cookie,
      body: { add: [other.slug] },
      env: MULTI,
    });
    expect(granted.status).toBe(200);
    expect(await granted.json()).toMatchObject({
      level: 'write', disconnected: false, workspaces: [{ slug: home.slug }, { slug: other.slug }],
    });

    // The same MCP session carries on with the wider grant.
    const allowed = await searchIn(token, other.slug);
    expect(allowed.rpcError).toBeUndefined();
    expect(allowed.result?.isError).toBeFalsy();
    expect(allowed.result?.structuredContent).toBeDefined();

    // An older request whose token was read before the widen finishes last:
    // it acts with its own narrower grant and leaves the session in place.
    await sql`UPDATE oauth_tokens SET granted_organization_ids = ${pgTextArray([home.id])}::text[] WHERE id = 'upgrade-access'`;
    const stale = await searchIn(token, other.slug);
    expect(stale.rpcError).toBeUndefined();
    expect(stale.result?.isError).toBe(true);
    await sql`UPDATE oauth_tokens SET granted_organization_ids = ${pgTextArray([home.id, other.id])}::text[] WHERE id = 'upgrade-access'`;
    const after = await searchIn(token, other.slug);
    expect(after.rpcError).toBeUndefined();
    expect(after.result?.isError).toBeFalsy();

    const view = await get(`/api/me/logins/${client.client_id}`, { cookie, env: MULTI });
    expect(view.status).toBe(200);
    expect(await view.json()).toMatchObject({
      client_id: client.client_id,
      app_key: 'web:example.com',
      level: 'write',
      workspaces: [{ slug: 'upgrade-home' }, { slug: other.slug }],
      multiple_workspaces_allowed: true,
    });

    const refreshed = await new OAuthProvider(sql, undefined, true).refreshAccessToken({
      grant_type: 'refresh_token',
      client_id: client.client_id,
      client_secret: client.client_secret,
      refresh_token: 'upgrade-refresh-token',
    });
    expect(refreshed).not.toHaveProperty('error');
    const [rotated] = await sql`
      SELECT granted_organization_ids FROM oauth_tokens
      WHERE client_id = ${client.client_id} AND token_type = 'refresh' AND revoked_at IS NULL
    `;
    expect(parsePgTextArray(rotated.granted_organization_ids)).toContain(other.id);
  });

  it('keeps one workspace per login when multiple-workspace grants are off', async () => {
    const { other, client, cookie } = await seedLogin();
    const refused = await post(`/api/me/logins/${client.client_id}/access`, {
      cookie,
      body: { add: [other.slug] },
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: 'single_workspace_login' });
  });

  it('refuses a raise that would push a pending code past the workspace limit', async () => {
    const { sql, home, other, owner, client, cookie } = await seedLogin();
    const provider = new OAuthProvider(sql, 'https://lobu.test');
    const code = await provider.createAuthorizationCode({
      client_id: client.client_id,
      redirect_uri: 'https://app.example.com/callback',
      response_type: 'code',
      code_challenge: createHash('sha256').update('synthetic-pending-code-verifier').digest('base64url'),
      code_challenge_method: 'S256',
      scope: 'mcp:read mcp:write',
    }, owner.id, null, [other.id]);

    const refused = await post(`/api/me/logins/${client.client_id}/access`, {
      cookie,
      body: { add: [home.slug], level: 'admin' },
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: 'single_workspace_login' });
    const [pending] = await sql`
      SELECT scope, granted_organization_ids FROM oauth_authorization_codes WHERE code = ${code}
    `;
    expect(pending.scope).toBe('mcp:read mcp:write');
    expect(parsePgTextArray(pending.granted_organization_ids)).toEqual([other.id]);
  });

  it.each([null, ''])('reads the stored scope %j as the default grant when setting a level', async (scope) => {
    const { sql, client, cookie } = await seedLogin();
    await sql`UPDATE oauth_tokens SET scope = ${scope} WHERE client_id = ${client.client_id}`;
    const setLevel = async (level: string) => {
      const response = await post(`/api/me/logins/${client.client_id}/access`, { cookie, body: { level } });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ level });
      return (await sql`SELECT scope FROM oauth_tokens WHERE client_id = ${client.client_id}`).map((row) => row.scope);
    };
    expect(await setLevel('write')).toEqual([scope, scope]);
    expect(await setLevel('read')).toEqual(['mcp:read', 'mcp:read']);
  });

  describe('narrowing', () => {
    const change = (clientId: string, cookie: string, body: Record<string, unknown>) =>
      post(`/api/me/logins/${clientId}/access`, { cookie, body, env: MULTI });
    const tokensOf = (clientId: string) => getTestDb()`
      SELECT id, user_id, scope, granted_organization_ids, revoked_at FROM oauth_tokens
      WHERE client_id = ${clientId} ORDER BY id
    `;

    it('removes a workspace and lowers every connection in one save, for the same bearer and its refresh', async () => {
      const { sql, home, other, client, token, cookie } = await seedLogin();
      await change(client.client_id, cookie, { add: [other.slug], level: 'admin' });
      // A second connection holds less; one save brings both to the same level.
      await sql`UPDATE oauth_tokens SET scope = 'mcp:read profile:read' WHERE id = 'upgrade-refresh'`;
      expect((await searchIn(token, home.slug)).result?.isError).toBeFalsy();

      const narrowed = await change(client.client_id, cookie, { remove: [home.id], level: 'write' });
      expect(narrowed.status).toBe(200);
      expect(await narrowed.json()).toEqual({
        client_id: client.client_id,
        level: 'write',
        workspaces: [{ id: other.id, slug: other.slug, name: 'Upgrade Other', home: false }],
        disconnected: false,
      });
      expect((await tokensOf(client.client_id)).map((row) => row.scope)).toEqual([
        'mcp:read mcp:write',
        'mcp:read mcp:write profile:read',
      ]);

      // Removing a workspace ends the app's sessions, so it starts a new one.
      clearMcpSessions();
      const denied = await searchIn(token, home.slug);
      expect(denied.rpcError).toBeUndefined();
      expect(denied.result?.isError).toBe(true);
      const kept = await searchIn(token, other.slug);
      expect(kept.rpcError).toBeUndefined();
      expect(kept.result?.isError).toBeFalsy();
      expect(kept.result?.structuredContent).toBeDefined();
      const refreshed = await new OAuthProvider(sql, undefined, true).refreshAccessToken({
        grant_type: 'refresh_token',
        client_id: client.client_id,
        client_secret: client.client_secret,
        refresh_token: 'upgrade-refresh-token',
      });
      expect(refreshed).toMatchObject({ scope: 'mcp:read mcp:write profile:read' });
    });

    it("lets a plain member remove their own access, never another member's login for the same app", async () => {
      const { sql, home, other, client, cookie } = await seedLogin();
      await change(client.client_id, cookie, { add: [other.slug] });
      // The other member's login is newer, which the admin revoke would pick.
      const colleague = await createTestUser({ email: 'upgrade-colleague@test.example.com' });
      await addUserToOrganization(colleague.id, other.id, 'owner');
      await sql`
        INSERT INTO oauth_tokens (
          id, token_type, token_hash, client_id, user_id, granted_organization_ids,
          authorization_grant_type, scope, expires_at
        ) VALUES ('colleague-refresh', 'refresh', ${hashToken('colleague-refresh-token')}, ${client.client_id},
          ${colleague.id}, ${pgTextArray([other.id])}::text[], 'authorization_code', 'mcp:read mcp:write mcp:admin',
          NOW() + INTERVAL '30 days')
      `;
      const theirs = async () => (await tokensOf(client.client_id)).filter((row) => row.user_id === colleague.id);
      const before = await theirs();

      const removed = await change(client.client_id, cookie, { remove: [other.slug], level: 'read' });
      expect(await removed.json()).toMatchObject({ level: 'read', workspaces: [{ id: home.id }] });
      expect(await theirs()).toEqual(before);

      const ended = await change(client.client_id, cookie, { remove: [home.slug], disconnect: true });
      expect(await ended.json()).toMatchObject({ level: null, workspaces: [], disconnected: true });
      expect(await theirs()).toEqual(before);
      expect((await get(`/api/me/logins/${client.client_id}`, { cookie, env: MULTI })).status).toBe(404);
    });

    it('keeps the last workspace until disconnecting is confirmed, then ends the bearer', async () => {
      const { home, client, token, cookie } = await seedLogin();
      const before = await tokensOf(client.client_id);
      const refused = await change(client.client_id, cookie, { remove: [home.slug] });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: 'would_disconnect' });
      expect(await tokensOf(client.client_id)).toEqual(before);

      expect((await change(client.client_id, cookie, { remove: [home.slug], disconnect: true })).status).toBe(200);
      expect((await tokensOf(client.client_id)).every((row) => row.revoked_at !== null)).toBe(true);
      expect((await get('/oauth/userinfo', { token })).status).toBe(401);
    });

    it.each(['id', 'slug'] as const)('removes a workspace the person has left, by %s, so rejoining does not restore it', async (key) => {
      const { sql, home, other, owner, client, cookie } = await seedLogin();
      await change(client.client_id, cookie, { add: [other.slug] });
      await sql`DELETE FROM "member" WHERE "userId" = ${owner.id} AND "organizationId" = ${other.id}`;
      expect((await change(client.client_id, cookie, { remove: [other[key]] })).status).toBe(200);
      for (const row of await tokensOf(client.client_id)) {
        expect(parsePgTextArray(row.granted_organization_ids as string)).toEqual([home.id]);
      }

      await sql`DELETE FROM "member" WHERE "userId" = ${owner.id}`;
      const ended = await change(client.client_id, cookie, { remove: [home[key]], disconnect: true });
      expect(await ended.json()).toMatchObject({ disconnected: true });
      expect((await tokensOf(client.client_id)).every((row) => row.revoked_at !== null)).toBe(true);
    });

    it('disconnects when the same save also asks for admin, but still checks the role while a workspace stays', async () => {
      const { home, other, client, cookie } = await seedLogin();
      await change(client.client_id, cookie, { add: [other.slug] });
      // Only the plain-member workspace would stay.
      const refused = await change(client.client_id, cookie, { remove: [home.slug], level: 'admin', disconnect: true });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: 'admin_role_required' });

      const remove = [home.slug, other.slug];
      const unconfirmed = await change(client.client_id, cookie, { remove, level: 'admin' });
      expect(await unconfirmed.json()).toMatchObject({ error: 'would_disconnect' });
      const ended = await change(client.client_id, cookie, { remove, level: 'admin', disconnect: true });
      expect(await ended.json()).toMatchObject({ level: null, disconnected: true });
    });

    it('changes nothing when one workspace of a save fails, and names it', async () => {
      const { home, other, stranger, client, cookie } = await seedLogin();
      const before = await tokensOf(client.client_id);
      const refused = await change(client.client_id, cookie, {
        add: [other.slug, stranger.slug], remove: [home.slug], level: 'read',
      });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: 'not_a_member', workspace: stranger.slug });
      expect(await tokensOf(client.client_id)).toEqual(before);
    });

    it('marks the workspace a device signed in through, and leaves it only by disconnecting', async () => {
      const { sql, home, other, client, cookie } = await seedLogin();
      await sql`UPDATE oauth_tokens SET organization_id = ${home.id} WHERE client_id = ${client.client_id}`;
      await change(client.client_id, cookie, { add: [other.slug] });
      const view = await get(`/api/me/logins/${client.client_id}`, { cookie, env: MULTI });
      expect(await view.json()).toMatchObject({
        workspaces: [{ id: home.id, home: true }, { id: other.id, home: false }],
      });

      const refused = await change(client.client_id, cookie, { remove: [home.slug], disconnect: true });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: 'home_workspace', workspace: home.slug });
      const ended = await change(client.client_id, cookie, { remove: [home.slug, other.slug], disconnect: true });
      expect(await ended.json()).toMatchObject({ disconnected: true });
    });

    it('narrows a code still in flight, so its exchange cannot bring the old access back', async () => {
      const { sql, home, other, owner, client, cookie } = await seedLogin();
      await change(client.client_id, cookie, { add: [other.slug] });
      const code = await new OAuthProvider(sql, 'https://lobu.test', true).createAuthorizationCode({
        client_id: client.client_id,
        redirect_uri: 'https://app.example.com/callback',
        response_type: 'code',
        code_challenge: createHash('sha256').update('synthetic-narrowed-code-verifier').digest('base64url'),
        code_challenge_method: 'S256',
        scope: 'mcp:read mcp:write',
      }, owner.id, null, [home.id, other.id]);
      expect((await change(client.client_id, cookie, { remove: [other.slug], level: 'read' })).status).toBe(200);
      const [pending] = await sql`
        SELECT scope, granted_organization_ids FROM oauth_authorization_codes WHERE code = ${code}
      `;
      expect(pending.scope).toBe('mcp:read');
      expect(parsePgTextArray(pending.granted_organization_ids)).toEqual([home.id]);
    });

    it.each([
      {},
      { add: 'upgrade-other' },
      { add: [''] },
      { add: Array.from({ length: 51 }, (_, i) => `team-${i}`) },
      { level: 'read', disconnect: 'yes' },
      { add: ['upgrade-home'], remove: ['upgrade-home'] },
    ])('rejects the malformed change %j', async (body) => {
      const { client, cookie } = await seedLogin();
      const response = await change(client.client_id, cookie, body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_request' });
    });
  });

  it.each(['refresh', 'refresh_with_requested_scope', 'authorization_code'])('keeps a scope upgrade when %s issuance has already read the old grant', async (kind) => {
    const { sql, home, client, owner, cookie } = await seedLogin();
    const provider = new OAuthProvider(sql, 'https://lobu.test', true);
    const verifier = 'synthetic-login-upgrade-code-verifier';
    const redirectUri = 'https://app.example.com/callback';
    const code = kind === 'authorization_code' ? await provider.createAuthorizationCode({
      client_id: client.client_id,
      redirect_uri: redirectUri,
      response_type: 'code',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      scope: 'mcp:read mcp:write',
    }, owner.id, null, [home.id]) : undefined;

    const waitForIssuers = async (count: number) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const [row] = await sql`
          SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%SELECT id FROM oauth_clients%FOR UPDATE%'
        `;
        if (row.count >= count) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`Timed out waiting for ${count} token issuers`);
    };
    let upgrade: ReturnType<typeof post> | undefined;
    let issuance: ReturnType<typeof provider.refreshAccessToken> | undefined;
    try {
      await sql.begin(async (tx) => {
        await tx`SELECT id FROM oauth_clients WHERE id = ${client.client_id} FOR UPDATE`;
        upgrade = post(`/api/me/logins/${client.client_id}/access`, {
          cookie, body: { add: [home.slug], level: 'admin' }, env: MULTI,
        });
        await waitForIssuers(1);
        issuance = kind !== 'authorization_code' ? provider.refreshAccessToken({
          grant_type: 'refresh_token', client_id: client.client_id,
          client_secret: client.client_secret, refresh_token: 'upgrade-refresh-token',
          ...(kind === 'refresh_with_requested_scope' ? { scope: 'mcp:read mcp:write mcp:admin' } : {}),
        }) : provider.exchangeAuthorizationCode({
          grant_type: 'authorization_code', client_id: client.client_id,
          client_secret: client.client_secret, code, code_verifier: verifier, redirect_uri: redirectUri,
        });
        await waitForIssuers(2);
      });
      expect((await upgrade!).status).toBe(200);
      const issued = await issuance!;
      expect(issued).not.toHaveProperty('error');
      expect(issued).toMatchObject({ scope: 'mcp:read mcp:write mcp:admin' });
      const live = await sql`
        SELECT scope FROM oauth_tokens WHERE client_id = ${client.client_id} AND revoked_at IS NULL
      `;
      expect(live.length).toBeGreaterThan(2);
      for (const row of live) expect(row.scope).toBe('mcp:read mcp:write mcp:admin');
    } finally {
      await Promise.allSettled([upgrade, issuance]);
    }
  });


  it('only lets the login owner widen it, from their own web session, within their role', async () => {
    const { home, other, stranger, client, token, cookie } = await seedLogin();
    const grant = (body: Record<string, unknown>, auth: { cookie?: string; token?: string }) =>
      post(`/api/me/logins/${client.client_id}/access`, { ...auth, body, env: MULTI });

    // The app's own bearer can never widen the login it calls with.
    expect((await grant({ add: [other.slug] }, { token })).status).toBe(403);

    const someone = await createTestUser({ email: 'upgrade-someone@test.example.com' });
    await addUserToOrganization(someone.id, other.id, 'owner');
    const someoneCookie = (await createTestSession(someone.id)).cookieHeader;
    expect((await grant({ add: [other.slug] }, { cookie: someoneCookie })).status).toBe(404);

    const notMember = await grant({ add: [stranger.slug] }, { cookie });
    expect(notMember.status).toBe(403);
    expect(await notMember.json()).toMatchObject({ error: 'not_a_member' });

    const memberAdmin = await grant({ add: [other.slug], remove: [home.slug], level: 'admin' }, { cookie });
    expect(memberAdmin.status).toBe(403);
    expect(await memberAdmin.json()).toMatchObject({ error: 'admin_role_required' });

    expect((await grant({ add: [home.slug], level: 'owner' }, { cookie })).status).toBe(400);
  });

  it('links a missing level for an owner, sends a member to an admin, and the raise reaches the same bearer', async () => {
    const { home, other, client, token, cookie } = await seedLogin();
    const installConnector = (orgSlug: string) =>
      callTool(
        token,
        'manage_connections',
        { action: 'install_connector', connector_id: '__nonexistent__' },
        orgSlug
      );

    const ownerDenied = await installConnector(home.slug);
    expect(ownerDenied.fix).toMatchObject({ action: 'raise_access', who: 'you', workspace: home.slug });
    expect(ownerDenied.fix?.url).toContain(
      `/${home.slug}/agents/connected/${client.client_id}?grant=1&level=admin`
    );
    // The REST tool surface carries the same fix beside its error message.
    const rest = await post(`/api/${home.slug}/manage_connections`, {
      token,
      body: { action: 'install_connector', connector_id: '__nonexistent__' },
    });
    const restBody = await rest.json();
    expect(rest.status, JSON.stringify(restBody)).toBe(403);
    expect(restBody.fix).toEqual(ownerDenied.fix);
    expect(restBody.error).toContain(ownerDenied.fix?.url);

    // In a workspace where the person is a member, only an admin can do it.
    await post(`/api/me/logins/${client.client_id}/access`, {
      cookie,
      body: { add: [other.slug] },
      env: MULTI,
    });
    const memberDenied = await installConnector(other.slug);
    expect(memberDenied.fix).toEqual({ action: 'ask_admin', who: 'workspace_admin', workspace: other.slug });

    const raised = await post(`/api/me/logins/${client.client_id}/access`, {
      cookie,
      body: { add: [home.slug], level: 'admin' },
      env: MULTI,
    });
    expect(raised.status).toBe(200);
    expect(await raised.json()).toMatchObject({ level: 'admin' });

    const after = await installConnector(home.slug);
    expect(after.rpcError).toBeUndefined();
    expect(after.fix).toBeUndefined();
    expect(after.text).not.toContain('needs admin access');

    // The rotation re-reads the raised scope rather than the one it started from.
    const refreshed = await new OAuthProvider(getTestDb(), undefined, true).refreshAccessToken({
      grant_type: 'refresh_token',
      client_id: client.client_id,
      client_secret: client.client_secret,
      refresh_token: 'upgrade-refresh-token',
    });
    expect(refreshed).toMatchObject({ scope: expect.stringContaining('mcp:admin') });
  });
});
