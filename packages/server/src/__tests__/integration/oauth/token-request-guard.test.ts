import { Hono } from 'hono';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashClientSecret, OAuthClientsStore } from '../../../auth/oauth/clients';
import { OAuthProvider } from '../../../auth/oauth/provider';
import { oauthRoutes } from '../../../auth/oauth/routes';
import { hashToken } from '../../../auth/oauth/utils';
import { type DbClient, pgTextArray } from '../../../db/client';
import type { Env } from '../../../index';
import { resetRateLimiterForTests } from '../../../utils/rate-limiter';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import { captureLogEvents } from '../../setup/test-helpers';
import {
  addUserToOrganization,
  createTestOrganization,
  createTestSession,
  createTestUser,
} from '../../setup/test-fixtures';

const TOKEN_PATHS = ['/oauth/token', '/mcp/oauth/token'];
const TEST_ENV = {
  ENVIRONMENT: 'test',
  JWT_SECRET: 'test-token-guard-jwt-secret',
  BETTER_AUTH_SECRET: 'test-token-guard-auth-secret',
} as Env;
const INVALID_GRANT = { grant_type: 'unsupported', client_id: 'public-client' };

function appForPeer(peer = '203.0.113.9') {
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    c.set('peerRemoteAddress', peer);
    await next();
  });
  app.route('/', oauthRoutes);
  app.route('/mcp', oauthRoutes);
  return app;
}

function post(
  app: ReturnType<typeof appForPeer>,
  path: string,
  body: BodyInit = JSON.stringify(INVALID_GRANT),
  headers: Record<string, string> = {},
  env: Env = TEST_ENV
) {
  return app.fetch(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
    duplex: 'half',
  } as RequestInit), { ...env, DATABASE_URL: process.env.DATABASE_URL });
}

async function seedRefreshGrant(
  authMethod: 'none' | 'client_secret_basic' | 'client_secret_post' = 'none'
) {
  const sql = getTestDb();
  const user = await createTestUser({ name: 'Token Guard User' });
  const org = await createTestOrganization({ name: 'Token Guard Workspace' });
  await addUserToOrganization(user.id, org.id, 'owner');
  const client = await new OAuthClientsStore(sql).registerClient({
    client_name: 'Token Guard Client',
    redirect_uris: ['https://client.example/callback'],
    grant_types: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_method: authMethod,
  });
  const refreshToken = 'test-token-guard-refresh';
  await sql`
    INSERT INTO oauth_tokens (
      id, token_type, token_hash, client_id, user_id, organization_id,
      granted_organization_ids, authorization_grant_type, scope, expires_at
    ) VALUES (
      'token-guard-refresh-row', 'refresh', ${hashToken(refreshToken)},
      ${client.client_id}, ${user.id}, ${org.id},
      ${pgTextArray([org.id])}::text[], 'authorization_code', 'mcp:read profile:read',
      NOW() + INTERVAL '30 days'
    )
  `;
  return { sql, org, user, client, refreshToken, provider: new OAuthProvider(sql) };
}

describe('OAuth token request guards', () => {
  beforeAll(async () => {
    await initWorkspaceProvider();
  });

  beforeEach(async () => {
    resetRateLimiterForTests();
    await cleanupTestDatabase();
    vi.stubEnv('TRUSTED_PROXY', '');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
  });

  afterEach(() => {
    resetRateLimiterForTests();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('returns the same replacement for concurrent public refreshes across both token endpoints', async () => {
    const { client, refreshToken, provider } = await seedRefreshGrant();
    const body = JSON.stringify({
      grant_type: 'refresh_token',
      client_id: client.client_id,
      refresh_token: refreshToken,
    });

    const responses = await Promise.all(
      TOKEN_PATHS.map((path) => post(appForPeer(), path, body))
    );
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const [first, second] = await Promise.all(responses.map((response) => response.json()));
    expect(first.refresh_token).not.toBe(refreshToken);
    expect(second.refresh_token).toBe(first.refresh_token);
    expect(second.access_token).not.toBe(first.access_token);
    for (const token of [first.access_token, second.access_token]) {
      expect(await provider.verifyAccessToken(token)).toMatchObject({
        clientId: client.client_id,
      });
    }
  });

  it('shares the IP budget across both mounts and survives a fresh replica cache', async () => {
    vi.stubEnv('TRUSTED_PROXY', '2');
    const app = appForPeer('10.0.0.2');
    const headers = { 'X-Forwarded-For': '192.0.2.99, 203.0.113.44, 192.0.2.10' };
    // Exercise the public route, including its real shared PostgreSQL counter.
    for (let i = 0; i < 600; i++) {
      const response = await post(app, TOKEN_PATHS[i % 2], undefined, headers);
      expect(response.status).toBe(400);
    }
    resetRateLimiterForTests();
    for (const path of TOKEN_PATHS) {
      const response = await post(app, path, undefined, {
        ...headers,
        'X-Forwarded-For': '198.51.100.80, 203.0.113.44, 192.0.2.10',
        'CF-Connecting-IP': '198.51.100.81',
      });
      expect(response.status).toBe(429);
      expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(0);
      expect(Number(response.headers.get('Retry-After'))).toBeLessThanOrEqual(60);
      expect(await response.json()).toMatchObject({ error: 'temporarily_unavailable' });
    }
    expect((await post(app, TOKEN_PATHS[0], undefined, {
      'X-Forwarded-For': '203.0.113.45, 192.0.2.10',
    })).status).toBe(400);
  });

  it('ignores spoofed forwarded headers when proxy trust is disabled', async () => {
    const app = appForPeer();
    // A different replica can have spent the budget; route admission must await
    // the existing atomic counter rather than rely on an empty local cache.
    const sql = getTestDb();
    const windowStart = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    await sql`
      INSERT INTO rate_limit_counters (key, window_start, count)
      VALUES ('rate:oauth:token:203.0.113.9', ${windowStart}, 600)
    `;
    const response = await post(app, TOKEN_PATHS[0], undefined, {
      'X-Forwarded-For': '198.51.100.99',
      'CF-Connecting-IP': '198.51.100.98',
      'X-Real-IP': '198.51.100.97',
    });
    expect(response.status).toBe(429);
    expect((await post(appForPeer('203.0.113.10'), TOKEN_PATHS[0])).status).toBe(400);
  });

  it('tells a client that registers too often when to come back', async () => {
    const app = appForPeer('203.0.113.77');
    const register = () => post(app, '/oauth/register', JSON.stringify({
      client_name: 'Loop Client', redirect_uris: ['https://client.example/callback'],
    }));
    for (let i = 0; i < 10; i++) expect((await register()).status).toBe(201);
    const refused = await register();
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(Number(refused.headers.get('Retry-After'))).toBeLessThanOrEqual(3600);
  });

  it.each(TOKEN_PATHS)('rejects oversized bodies at %s before grant processing', async (path) => {
    const response = await post(appForPeer(), path, JSON.stringify({
      ...INVALID_GRANT, extension: 'x'.repeat(32 * 1024),
    }));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: 'invalid_request' });
  });

  it.each([undefined, '1'])('bounds chunked bytes with Content-Length=%s and cancels overflow', async (length) => {
    let cancelled = false;
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(8 * 1024).fill(120));
        // Finite source lets the old, unbounded parser finish for the red test.
        if (pulls === 12) controller.close();
      },
      cancel() { cancelled = true; },
    });
    const response = await post(appForPeer(), TOKEN_PATHS[0], stream, {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(length ? { 'Content-Length': length } : {}),
    });
    expect(response.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(12);
  });

  it.each([null, [], { grant_type: ['refresh_token'] }, { ...INVALID_GRANT, client_secret: 123 }])(
    'returns an OAuth error for non-object or non-string JSON parameters',
    async (body) => {
      const response = await post(appForPeer(), TOKEN_PATHS[0], JSON.stringify(body));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_request' });
    }
  );

  it.each([
    '/oauth/register',
    '/oauth/device_authorization',
    '/oauth/device/email',
    '/oauth/device/approve',
    '/oauth/revoke',
  ])('rejects a JSON body that is not an object at %s', async (path) => {
    const { cookieHeader } = await createTestSession((await createTestUser()).id);
    for (const body of ['null', '[]', '"text"', '5']) {
      const response = await post(appForPeer(), path, body, { Cookie: cookieHeader, Origin: 'http://localhost' }, {
        ...TEST_ENV,
        // The secret the test session cookie is signed with.
        BETTER_AUTH_SECRET: 'test-auth-secret-for-testing-only',
      });
      const text = await response.text();
      expect(response.status, `${body}: ${text}`).toBe(400);
      expect(JSON.parse(text)).toMatchObject({ error: 'invalid_request' });
    }
  });

  it('rejects duplicate form parameters instead of choosing an ambiguous credential', async () => {
    const response = await post(appForPeer(), TOKEN_PATHS[0],
      'grant_type=refresh_token&client_id=one&client_id=two&refresh_token=fake',
      { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_request' });
  });

  it('bounds individual credentials and Basic authorization before client authentication', async () => {
    const app = appForPeer();
    const field = await post(app, TOKEN_PATHS[0], JSON.stringify({
      grant_type: 'refresh_token', client_id: 'public-client', refresh_token: 'fake', client_secret: 'x'.repeat(4097),
    }));
    expect(field.status).toBe(400);
    expect(await field.json()).toMatchObject({ error: 'invalid_request' });
    const basic = await post(app, TOKEN_PATHS[1], 'grant_type=refresh_token&refresh_token=fake', {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${Buffer.from(`client:${'x'.repeat(8192)}`).toString('base64')}`,
    });
    expect(basic.status).toBe(400);
    expect(await basic.json()).toMatchObject({ error: 'invalid_request' });
  });

  it.each(['json', 'form'])('keeps successful %s refresh and rotation working through both mounts', async (encoding) => {
    const { client, refreshToken, provider } = await seedRefreshGrant();
    const app = appForPeer();
    let nextRefresh = refreshToken;
    for (const path of TOKEN_PATHS) {
      const params = { grant_type: 'refresh_token', client_id: client.client_id, refresh_token: nextRefresh };
      const response = await post(app, path,
        encoding === 'json' ? JSON.stringify({ ...params, vendor_context: { trace: 'synthetic' } }) : new URLSearchParams(params),
        { 'Content-Type': encoding === 'json' ? 'application/json' : 'application/x-www-form-urlencoded' });
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('Pragma')).toBe('no-cache');
      const tokens = await response.json() as { access_token: string; refresh_token: string };
      expect(tokens.refresh_token).not.toBe(nextRefresh);
      expect(await provider.verifyAccessToken(tokens.access_token)).not.toBeNull();
      nextRefresh = tokens.refresh_token;
    }
    const stale = await post(app, TOKEN_PATHS[0], JSON.stringify({
      grant_type: 'refresh_token', client_id: client.client_id, refresh_token: refreshToken,
    }));
    expect(stale.status).toBe(400);
    expect(await stale.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('keeps confidential Basic client authentication working and rejects a fake refresh token', async () => {
    const { client, refreshToken } = await seedRefreshGrant('client_secret_basic');
    const app = appForPeer();
    const headers = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString('base64')}`,
    };
    const fake = await post(app, TOKEN_PATHS[0],
      new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'fake-refresh' }), headers);
    expect(fake.status).toBe(400);
    expect(await fake.json()).toMatchObject({ error: 'invalid_grant' });
    const valid = await post(app, TOKEN_PATHS[1],
      new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }), headers);
    expect(valid.status).toBe(200);
  });

  it('checks a client secret without blocking other requests', async () => {
    const stored = { client_secret: await hashClientSecret('right-secret'), client_secret_expires_at: null };
    // Answers without I/O, so only the hash itself can let other work run.
    const store = new OAuthClientsStore((async () => [stored]) as unknown as DbClient);
    for (const [secret, valid] of [['right-secret', true], ['wrong-secret', false]] as const) {
      let otherWorkRan = false;
      setImmediate(() => { otherWorkRan = true; });
      expect(await store.verifyClientCredentials('client', secret)).toBe(valid);
      expect(otherWorkRan).toBe(true);
    }
    stored.client_secret = 'not-a-hash';
    expect(await store.verifyClientCredentials('client', 'right-secret')).toBe(false);
  });

  describe('refused token requests', () => {
    async function refuse(
      params: Record<string, string>,
      headers: Record<string, string> = {}
    ) {
      const { result: response, logs } = await captureLogEvents('oauth.token.rejected', () =>
        post(appForPeer(), TOKEN_PATHS[0], JSON.stringify(params), headers));
      return {
        status: response.status,
        body: await response.json() as Record<string, unknown>,
        logs,
      };
    }

    it.each([
      ['non-web', 'custom:alice:synthetic-uri-password@host.example/mcp', null],
      ['long', `https://alice:synthetic-uri-password${'x'.repeat(400)}@host.example/mcp`, 'https://host.example/mcp'],
      ['spaced', 'https://alice:synthetic-uri-password x@host.example/mcp', 'https://host.example/mcp'],
      ['slashless', 'https:alice:synthetic-uri-password@host.example/mcp', 'https://host.example/mcp'],
      ['backslashed', 'https:\\\\alice:synthetic-uri-password@host.example/mcp', 'https://host.example/mcp'],
    ])('never logs a credential from a refused %s resource', async (_name, resource, logged) => {
      const { status, logs } = await refuse({
        grant_type: 'refresh_token',
        client_id: 'public-client',
        refresh_token: 'fake-refresh',
        resource,
      });
      expect(status).toBe(400);
      expect(logs).toHaveLength(1);
      expect(JSON.stringify(logs)).not.toContain('synthetic-uri-password');
      expect(logs[0]).toMatchObject({ resource: logged });
    });

    it('tells a replaced refresh token apart from an unknown, expired or revoked one', async () => {
      const { sql, user, client, refreshToken } = await seedRefreshGrant();
      const params = {
        grant_type: 'refresh_token', client_id: client.client_id, refresh_token: refreshToken,
      };
      const setRow = (revoked: string | null, rotated: string | null, expires: string) => sql`
        UPDATE oauth_tokens SET revoked_at = ${revoked}::timestamptz,
          rotated_at = ${rotated}::timestamptz, expires_at = ${expires}::timestamptz
        WHERE id = 'token-guard-refresh-row'
      `;
      const past = new Date(Date.now() - 3_600_000).toISOString();
      const future = new Date(Date.now() + 3_600_000).toISOString();

      await setRow(past, past, future);
      await sql`UPDATE oauth_tokens SET resource = 'https://app.example/mcp' WHERE id = 'token-guard-refresh-row'`;
      // Without the bound resource too: a replaced token is never called still valid.
      const replaced = await refuse(params);
      await sql`UPDATE oauth_tokens SET resource = NULL WHERE id = 'token-guard-refresh-row'`;
      await setRow(past, null, future);
      const revoked = await refuse(params);
      await setRow(null, null, past);
      const expired = await refuse(params);
      const unknown = await refuse({ ...params, refresh_token: 'never-issued' });

      const cases = { replaced, revoked, expired, unknown };
      for (const [name, result] of Object.entries(cases)) {
        expect(result.status, name).toBe(400);
        // The body stays a standard OAuth error (RFC 6749 section 5.2).
        expect(Object.keys(result.body).sort(), name).toEqual([
          'error', 'error_description', 'error_uri',
        ]);
        expect(result.body.error, name).toBe('invalid_grant');
        expect(new URL(String(result.body.error_uri)).pathname, name).toBe('/auth.md');
        expect(result.logs, name).toEqual([expect.objectContaining({
          reason: `refresh_token_${name}`,
          clientId: client.client_id,
          grantType: 'refresh_token',
          ...(name === 'unknown' ? {} : { userId: user.id }),
        })]);
        expect(JSON.stringify(result.logs), name).not.toContain(refreshToken);
        expect(JSON.stringify(result.logs), name).not.toContain('never-issued');
      }
      // A caller can act on this: the newest saved token may still work.
      expect(replaced.body.error_description).not.toBe(unknown.body.error_description);
    });

    it('names the refused client, resource and parameter failures', async () => {
      const { sql, client, refreshToken } = await seedRefreshGrant('client_secret_post');
      const params = {
        grant_type: 'refresh_token', client_id: client.client_id,
        client_secret: client.client_secret as string, refresh_token: refreshToken,
      };
      const { client_secret: _omitted, ...withoutSecret } = params;
      await sql`
        UPDATE oauth_tokens SET resource = 'https://app.example/mcp' WHERE id = 'token-guard-refresh-row'
      `;
      const results = [
        [await refuse({ ...params, client_id: 'no-such-client' }), 'invalid_client', 'client_unknown'],
        [await refuse(withoutSecret), 'invalid_client', 'client_secret_missing'],
        [await refuse({ ...params, client_secret: 'wrong-secret' }), 'invalid_client', 'client_secret_invalid'],
        [await refuse(params), 'invalid_grant', 'resource_mismatch'],
        [await refuse({ grant_type: 'refresh_token' }), 'invalid_request', 'client_id_missing'],
        [await refuse({ ...params, grant_type: 'password' }), 'unsupported_grant_type', 'grant_type_unsupported'],
      ] as const;
      for (const [result, error, reason] of results) {
        expect(result.status, reason).toBe(400);
        expect(result.body, reason).toMatchObject({ error });
        expect(result.body, reason).not.toHaveProperty('reason');
        expect(result.logs, reason).toEqual([expect.objectContaining({ error, reason })]);
        expect(JSON.stringify(result.logs), reason).not.toContain('wrong-secret');
      }
      // A refused refresh leaves the stored grant usable.
      const [row] = await sql`SELECT revoked_at FROM oauth_tokens WHERE id = 'token-guard-refresh-row'`;
      expect(row.revoked_at).toBeNull();
    });
  });

  it('refuses every refresh token of a person who deleted their account', async () => {
    const { sql, user, client, refreshToken } = await seedRefreshGrant();
    const refresh = (token: string) => post(appForPeer(), TOKEN_PATHS[0], JSON.stringify({
      grant_type: 'refresh_token', client_id: client.client_id, refresh_token: token,
    }));
    const rotated = await refresh(refreshToken);
    expect(rotated.status).toBe(200);
    const { refresh_token: newest } = await rotated.json() as { refresh_token: string };
    await sql`UPDATE "user" SET deletion_requested_at = NOW() WHERE id = ${user.id}`;
    // The replaced token is still inside its retry window.
    for (const token of [refreshToken, newest]) {
      const refused = await refresh(token);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: 'invalid_grant' });
    }
  });

  it('revokes a public client\'s rotated access token with its refresh token', async () => {
    const { client, refreshToken, provider } = await seedRefreshGrant();
    const rotated = await post(appForPeer(), TOKEN_PATHS[0], JSON.stringify({
      grant_type: 'refresh_token', client_id: client.client_id, refresh_token: refreshToken,
    }));
    const tokens = await rotated.json() as { access_token: string; refresh_token: string };
    expect(tokens.refresh_token).not.toBe(refreshToken);
    expect(await provider.revokeToken(tokens.refresh_token, client.client_id)).toBe(true);
    expect(await provider.verifyAccessToken(tokens.access_token)).toBeNull();
  });

  it('closes the retry window when the public client explicitly revokes the old token', async () => {
    const { client, refreshToken } = await seedRefreshGrant();
    const app = appForPeer();
    const body = JSON.stringify({
      grant_type: 'refresh_token',
      client_id: client.client_id,
      refresh_token: refreshToken,
    });

    expect((await post(app, TOKEN_PATHS[0], body)).status).toBe(200);
    const revoke = await post(app, '/oauth/revoke', JSON.stringify({
      client_id: client.client_id,
      token: refreshToken,
    }));
    expect(revoke.status).toBe(200);
    const retry = await post(app, TOKEN_PATHS[1], body);
    expect(retry.status).toBe(400);
    expect(await retry.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('keeps a confidential client\'s refresh token, slides it 30 days, and revokes it with the client', async () => {
    const { sql, org, user, client, refreshToken, provider } = await seedRefreshGrant('client_secret_post');
    await sql`UPDATE oauth_tokens SET expires_at = NOW() + INTERVAL '1 day' WHERE id = 'token-guard-refresh-row'`;
    const app = appForPeer();
    const refresh = async () => {
      const response = await post(app, TOKEN_PATHS[0], JSON.stringify({
        grant_type: 'refresh_token', client_id: client.client_id,
        client_secret: client.client_secret, refresh_token: refreshToken,
      }));
      expect(response.status).toBe(200);
      return await response.json() as { access_token: string; refresh_token: string };
    };

    const first = await refresh();
    expect(first.refresh_token).toBe(refreshToken);
    const [row] = await sql`SELECT expires_at FROM oauth_tokens WHERE id = 'token-guard-refresh-row'`;
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    expect(Math.abs((row.expires_at as Date).getTime() - (Date.now() + thirtyDaysMs))).toBeLessThan(60_000);

    // Revoking an access token revokes only that token.
    expect(await provider.revokeToken(first.access_token, client.client_id)).toBe(true);
    const second = await refresh();
    expect(second.refresh_token).toBe(refreshToken);
    expect(await provider.verifyAccessToken(second.access_token)).not.toBeNull();

    // The connected-app revoke ends every token the client holds there.
    expect(await provider.clientsStore.revokeClientForOrganization(client.client_id, org.id, user.id)).toBe(true);
    const live = await sql`
      SELECT id FROM oauth_tokens WHERE client_id = ${client.client_id} AND revoked_at IS NULL
    `;
    expect(live).toHaveLength(0);
    const after = await post(app, TOKEN_PATHS[0], JSON.stringify({
      grant_type: 'refresh_token', client_id: client.client_id,
      client_secret: client.client_secret, refresh_token: refreshToken,
    }));
    expect(await after.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('revokes access tokens minted by an in-flight confidential refresh', async () => {
    vi.useRealTimers();
    const { sql, client, refreshToken, provider } = await seedRefreshGrant('client_secret_post');
    const app = appForPeer();
    const refresh = () => post(app, TOKEN_PATHS[0], JSON.stringify({
      grant_type: 'refresh_token', client_id: client.client_id,
      client_secret: client.client_secret, refresh_token: refreshToken,
    }));
    const advisoryKey = 8272712;
    await sql.unsafe(`
      CREATE FUNCTION test_pause_token_revoke_refresh() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(${advisoryKey});
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER test_pause_token_revoke_refresh_trigger
      BEFORE INSERT ON oauth_tokens FOR EACH ROW WHEN (NEW.token_type = 'access')
      EXECUTE FUNCTION test_pause_token_revoke_refresh();
    `);

    let release!: () => void;
    let ready!: (pid: number) => void;
    const held = new Promise<number>((resolve) => { ready = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    const holder = sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${advisoryKey})`;
      const [row] = await tx`SELECT pg_backend_pid() AS pid`;
      ready(Number(row.pid));
      await released;
    });
    const waitForBlocked = async (blockerPid: number): Promise<number> => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const [row] = await sql`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database()
            AND ${blockerPid}::int = ANY(pg_blocking_pids(pid))
          LIMIT 1
        `;
        if (row) return Number(row.pid);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`Timed out waiting for a query blocked by backend ${blockerPid}`);
    };
    let refreshing: Promise<Response> | undefined;
    let revoking: Promise<Response> | undefined;
    try {
      const holderPid = await held;
      refreshing = refresh();
      // The refresh has renewed its row but cannot insert or commit yet.
      const refreshPid = await waitForBlocked(holderPid);
      revoking = post(app, '/oauth/revoke', JSON.stringify({
        token: refreshToken, client_id: client.client_id, client_secret: client.client_secret,
      }));
      await waitForBlocked(refreshPid);
      release();
      await holder;
      const [refreshed, revoked] = await Promise.all([refreshing, revoking]);
      expect(refreshed.status).toBe(200);
      expect(revoked.status).toBe(200);
      const tokens = await refreshed.json() as { access_token: string; refresh_token: string };
      expect(tokens.refresh_token).toBe(refreshToken);
      expect(await provider.verifyAccessToken(tokens.access_token)).toBeNull();
      const after = await refresh();
      expect(after.status).toBe(400);
      expect(await after.json()).toMatchObject({ error: 'invalid_grant' });
    } finally {
      release();
      await Promise.allSettled([holder, refreshing, revoking]);
      await sql.unsafe('DROP TRIGGER test_pause_token_revoke_refresh_trigger ON oauth_tokens');
      await sql.unsafe('DROP FUNCTION test_pause_token_revoke_refresh()');
    }
  });

  it('requires possession of a valid refresh token even for a registered public client', async () => {
    const { client } = await seedRefreshGrant();
    const response = await post(appForPeer(), TOKEN_PATHS[0], JSON.stringify({
      grant_type: 'refresh_token', client_id: client.client_id, refresh_token: 'fake-refresh',
    }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_grant' });
  });
});
