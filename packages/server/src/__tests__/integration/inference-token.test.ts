import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { type AuthProfile, generateWorkerToken } from '@lobu/core';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProfilesManager } from '../../gateway/auth/settings/auth-profiles-manager';
import { orgBucketAgentId, UserAuthProfileStore } from '../../gateway/auth/settings/user-auth-profile-store';
import { createGatewayApp } from '../../gateway/cli/gateway';
import { SecretProxy } from '../../gateway/proxy/secret-proxy';
import type { Env } from '../../index';
import { createLobuAuthBridge, createLobuOrgContextMiddleware } from '../../lobu/gateway';
import { orgContext } from '../../lobu/stores/org-context';
import { PostgresSecretStore } from '../../lobu/stores/postgres-secret-store';
import { createInferenceProvider } from '../../lobu/stores/provider-secrets';
import { buildWrapperApp } from '../../server-lifecycle';
import { cleanupTestDatabase, getTestDb } from '../setup/test-db';
import {
  addUserToOrganization, createTestAgent, createTestOrganization, createTestPAT, createTestUser,
} from '../setup/test-fixtures';
import { get, post } from '../setup/test-helpers';

const SLUG = 'openai-codex';
const MODEL = 'synthetic-codex-model';
const PROMPT = 'synthetic-secret-prompt';

/** An unsigned JWT in the shape the Codex account lookup decodes. */
function subscriptionToken(account: string): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ 'https://api.openai.com/auth': { chatgpt_account_id: account } })}.sig`;
}

describe('inference:run tokens over HTTP and Postgres', () => {
  const upstream: Array<{ url: string; headers: Headers; body: string }> = [];
  let upstreamStatus = 200;
  let server: ReturnType<typeof serve>;
  let origin: string;
  let profiles: UserAuthProfileStore;
  let org: { id: string; slug: string };
  let otherOrg: { id: string };
  let caller: { id: string };
  let agentOwner: { id: string };
  let token: Awaited<ReturnType<typeof createTestPAT>>;
  const AGENT = 'synthetic-agent';

  function connect(userId: string, organizationId: string, agentId: string, account: string, expiresAt?: number) {
    const profile: AuthProfile = {
      id: `profile-${account}`, provider: 'chatgpt', model: '*', label: account,
      credential: subscriptionToken(account), authType: 'device-code', createdAt: Date.now(),
      metadata: { expiresAt: expiresAt ?? Date.now() + 86_400_000 },
    };
    return orgContext.run({ organizationId }, () => profiles.upsert(userId, agentId, profile));
  }

  beforeAll(async () => {
    const secretStore = new PostgresSecretStore();
    profiles = new UserAuthProfileStore(secretStore);
    const manager = new AuthProfilesManager({
      ephemeralProfiles: { get: () => undefined } as never,
      declaredAgents: { get: () => undefined } as never,
      userAuthProfiles: profiles,
      secretStore,
      agentOwnerResolver: async () => agentOwner.id,
      agentOrgResolver: async () => org.id,
    });
    const proxy = new SecretProxy({ defaultUpstreamUrl: 'https://default.example.com' }, secretStore);
    proxy.registerUpstream({ slug: SLUG, upstreamBaseUrl: 'https://chatgpt.example.com/backend-api' }, 'chatgpt');
    proxy.registerUpstream({ slug: 'openai', upstreamBaseUrl: 'https://openai.example.com/v1' }, 'openai');
    proxy.setAuthProfilesManager(manager);
    proxy.setSystemKeyResolver(() => ({ value: subscriptionToken('system'), kind: 'oauth' }));

    const gateway = new Hono();
    gateway.use('*', createLobuAuthBridge());
    gateway.use('*', createLobuOrgContextMiddleware());
    gateway.route('/', createGatewayApp({ secretProxy: proxy, mcpProxy: null }));
    gateway.get('/api/v1/whoami', (c) => c.json({ user: (c.get('user' as never) as { id?: string } | null)?.id ?? null }));
    const wrapper = buildWrapperApp({ ENVIRONMENT: 'test', RATE_LIMIT_ENABLED: 'false',
      BETTER_AUTH_SECRET: 'test-auth-secret-for-testing-only' } as Env, gateway);
    server = serve({ fetch: wrapper.fetch, port: 0, hostname: '127.0.0.1' });
    if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith(`${origin}/`)) return realFetch(input, init);
      upstream.push({ url, headers: new Headers(init?.headers), body: String(init?.body) });
      return new Response('data: [DONE]\n\n', { status: upstreamStatus, headers: { 'content-type': 'text/event-stream' } });
    });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cleanupTestDatabase();
  });

  beforeEach(async () => {
    await cleanupTestDatabase();
    upstream.length = 0;
    upstreamStatus = 200;
    org = await createTestOrganization({ name: 'Synthetic org' });
    otherOrg = await createTestOrganization({ name: 'Synthetic other org' });
    caller = await createTestUser({ email: 'caller@test.example.com' });
    agentOwner = await createTestUser({ email: 'agent-owner@test.example.com' });
    for (const member of [caller, agentOwner]) {
      await addUserToOrganization(member.id, org.id, 'admin');
      await addUserToOrganization(member.id, otherOrg.id, 'admin');
    }
    for (const organizationId of [org.id, otherOrg.id]) {
      await createTestAgent({ organizationId, agentId: AGENT, ownerUserId: agentOwner.id });
      await getTestDb()`
        UPDATE agents SET models = ${getTestDb().json([`chatgpt/${MODEL}`, 'openai/other-model'])}
        WHERE organization_id = ${organizationId} AND id = ${AGENT}`;
    }
    token = await createTestPAT(caller.id, org.id, { scope: 'inference:run' });
  });

  type Overrides = Partial<{
    slug: string; agent: string; org: string; user: string; model: unknown; path: string;
    token: string; method: string; body: string; headers: Record<string, string>;
  }>;
  async function call(o: Overrides = {}) {
    const method = o.method ?? 'POST';
    const response = await fetch(
      `${origin}/lobu/api/proxy/${o.slug ?? SLUG}/a/${o.agent ?? AGENT}/o/${o.org ?? org.id}/u/${o.user ?? caller.id}${o.path ?? '/codex/responses'}`,
      {
        method,
        headers: { authorization: `Bearer ${o.token ?? token.token}`, 'content-type': 'application/json', ...o.headers },
        ...(method === 'GET' ? {} : { body: o.body ?? JSON.stringify({ model: o.model ?? MODEL, input: PROMPT, stream: true }) }),
      },
    );
    return { status: response.status, text: await response.text() };
  }

  async function usageEvents() {
    return getTestDb()`
      SELECT * FROM events WHERE organization_id = ${org.id} AND origin_type = 'access_token_used' ORDER BY id`;
  }

  it("spends the token owner's own sign-in and logs the call without its prompt", async () => {
    await connect(agentOwner.id, org.id, AGENT, 'agent-owner');
    await connect(caller.id, org.id, orgBucketAgentId(org.id), 'caller-bucket');

    const ok = await call({ headers: { 'chatgpt-account-id': 'spoofed' } });
    expect(ok).toEqual({ status: 200, text: 'data: [DONE]\n\n' });
    expect(upstream).toHaveLength(1);
    expect(upstream[0]!.url).toBe('https://chatgpt.example.com/backend-api/codex/responses');
    expect(upstream[0]!.headers.get('authorization')).toBe(`Bearer ${subscriptionToken('caller-bucket')}`);
    expect(upstream[0]!.headers.get('chatgpt-account-id')).toBe('caller-bucket');
    expect(JSON.parse(upstream[0]!.body)).toEqual({ model: MODEL, input: PROMPT, stream: true });

    // A sign-in for this one agent wins over the workspace-wide one.
    await connect(caller.id, org.id, AGENT, 'caller-agent');
    upstreamStatus = 429;
    expect((await call()).status).toBe(429);
    expect(upstream[1]!.headers.get('chatgpt-account-id')).toBe('caller-agent');

    await vi.waitFor(async () => expect(await usageEvents()).toHaveLength(2));
    const events = await usageEvents();
    expect(events.map((e) => (e.metadata as { extra: unknown }).extra)).toEqual([
      { provider: SLUG, agent_id: AGENT, model: MODEL, status: 200 },
      { provider: SLUG, agent_id: AGENT, model: MODEL, status: 429 },
    ]);
    expect(events[0]).toMatchObject({ created_by: caller.id, metadata: { entity_id: String(token.id) } });
    expect(events[0]!.created_at).toBeTruthy();
    const logged = JSON.stringify(events);
    expect(logged).not.toContain(PROMPT);
    expect(logged).not.toContain(token.token);
  });

  it("never falls back to another person's, the workspace's or the system credential", async () => {
    await connect(agentOwner.id, org.id, AGENT, 'agent-owner');
    await connect(agentOwner.id, org.id, orgBucketAgentId(org.id), 'agent-owner-bucket');
    // The caller's own sign-in, but made in a different workspace.
    await connect(caller.id, otherOrg.id, orgBucketAgentId(otherOrg.id), 'caller-other-workspace');
    await createInferenceProvider({ organizationId: org.id, slug: SLUG, kind: 'openai', apiKey: subscriptionToken('workspace'),
      capabilities: { text: { model: MODEL } } });
    expect((await call()).status).toBe(401);

    // An expired sign-in that cannot be refreshed is not usable either.
    await connect(caller.id, org.id, orgBucketAgentId(org.id), 'caller-expired', Date.now() - 1000);
    expect((await call()).status).toBe(401);
    expect(upstream).toHaveLength(0);
  });

  it('refuses everything the token does not cover before spending anything', async () => {
    await connect(caller.id, org.id, orgBucketAgentId(org.id), 'caller');
    await connect(caller.id, otherOrg.id, orgBucketAgentId(otherOrg.id), 'caller-other');
    const sql = getTestDb();
    const wrongScope = await createTestPAT(caller.id, org.id, { scope: 'mcp:read mcp:write mcp:admin policies:write' });
    const revoked = await createTestPAT(caller.id, org.id, { scope: 'inference:run' });
    await sql`UPDATE personal_access_tokens SET revoked_at = now() WHERE id = ${revoked.id}`;
    const expired = await createTestPAT(caller.id, org.id, { scope: 'inference:run' });
    await sql`UPDATE personal_access_tokens SET expires_at = now() - interval '1 second' WHERE id = ${expired.id}`;

    const refusals: Array<[string, Overrides, number]> = [
      ['unknown token', { token: 'owl_pat_synthetic-unknown' }, 401],
      ['revoked token', { token: revoked.token }, 401],
      ['expired token', { token: expired.token }, 401],
      ['wrong scope', { token: wrongScope.token }, 403],
      ['another user', { user: agentOwner.id }, 403],
      ['another workspace', { org: otherOrg.id }, 403],
      ['unknown agent', { agent: 'no-such-agent' }, 403],
      ['unlisted model', { model: 'unlisted-model' }, 403],
      ["another provider's model", { model: 'other-model' }, 403],
      ['non-string model', { model: [MODEL] }, 400],
      ['malformed body', { body: '{' }, 400],
      ['another provider', { slug: 'openai', path: '/responses', model: 'other-model' }, 403],
      ['another endpoint', { path: '/me' }, 403],
      ['a longer path', { path: '/codex/responses/compact' }, 403],
      ['a query string', { path: '/codex/responses?x=1' }, 403],
      ['another method', { method: 'GET' }, 403],
    ];
    for (const [label, overrides, status] of refusals) {
      expect([label, (await call(overrides)).status]).toEqual([label, status]);
    }
    for (const path of [`/${SLUG}/codex/responses`, `/${SLUG}/a/${AGENT}/codex/responses`,
      `/${SLUG}/a/${AGENT}/o/${org.id}/codex/responses`, `/${SLUG}/a/${AGENT}/u/${caller.id}/codex/responses`]) {
      const response = await fetch(`${origin}/lobu/api/proxy${path}`, {
        method: 'POST', headers: { authorization: `Bearer ${token.token}` }, body: JSON.stringify({ model: MODEL }),
      });
      expect([path, response.status]).toEqual([path, 403]);
    }
    // No explicit model list means "any model" for an agent run, never for a token.
    await sql`UPDATE agents SET models = NULL WHERE organization_id = ${org.id}`;
    expect((await call()).status).toBe(403);
    // Leaving the workspace ends the token's reach.
    await sql`DELETE FROM "member" WHERE "userId" = ${caller.id} AND "organizationId" = ${org.id}`;
    expect((await call()).status).toBe(403);

    expect(upstream).toHaveLength(0);
    expect(await usageEvents()).toHaveLength(0);
  });

  it('opens nothing but the model route', async () => {
    const bearer = (value: string) => ({ headers: { authorization: `Bearer ${value}` } });
    // Even a row that also carries workspace scopes stays inference-only.
    const mixed = await createTestPAT(caller.id, org.id, { scope: 'mcp:read mcp:write mcp:admin inference:run' });
    for (const value of [token.token, mixed.token]) {
      expect((await fetch(`${origin}/lobu/api/v1/whoami`, bearer(value))).status).toBe(401);
      expect((await get(`/api/${org.slug}/tokens`, { token: value })).status).toBe(401);
      expect((await post('/mcp', { token: value, body: {} })).status).toBe(401);
    }
    const ordinary = await createTestPAT(caller.id, org.id, { scope: 'mcp:read' });
    const response = await fetch(`${origin}/lobu/api/v1/whoami`, bearer(ordinary.token));
    expect(await response.json()).toEqual({ user: caller.id });
  });

  it("leaves an agent run's own fallback and model handling unchanged", async () => {
    await connect(agentOwner.id, org.id, AGENT, 'agent-owner');
    const worker = generateWorkerToken(caller.id, 'synthetic-conversation', 'synthetic-deployment', {
      organizationId: org.id, agentId: AGENT, channelId: 'synthetic-channel',
    });
    expect((await call({ token: worker, model: 'unlisted-model' })).status).toBe(200);
    expect(upstream[0]!.headers.get('chatgpt-account-id')).toBe('agent-owner');
    expect(await usageEvents()).toHaveLength(0);
  });
});
