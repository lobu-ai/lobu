/**
 * A connection approved at a lower access level than an action needs must say
 * exactly how to get that level. Refresh never widens an OAuth grant, so the
 * only fix is to reconnect and pick a higher level on the Lobu consent screen
 * — and "Administer workspaces" only takes effect for an owner/admin. A member
 * must be told that reconnecting cannot help.
 *
 * Exercised over a real OAuth MCP session, the way ChatGPT/Claude reach it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { hashToken } from '../../../auth/oauth/utils';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestAccessToken,
  createTestOAuthClient,
  createTestOrganization,
  createTestPAT,
  createTestUser,
  seedSystemEntityTypes,
} from '../../setup/test-fixtures';
import { ensureMcpSession, mcpRequest, post } from '../../setup/test-helpers';

const ORG_SLUG = 'scope-guidance-org';
const ADMIN_SCRIPT =
  'export default async (_c, client) => { await client.connections.installConnector({ connector_id: "__nonexistent__" }); return { ok: true }; }';

describe('MCP scope denial guidance', () => {
  let org: Awaited<ReturnType<typeof createTestOrganization>>;
  let owner: Awaited<ReturnType<typeof createTestUser>>;
  let member: Awaited<ReturnType<typeof createTestUser>>;
  let client: Awaited<ReturnType<typeof createTestOAuthClient>>;

  beforeAll(async () => {
    await cleanupTestDatabase();
    await seedSystemEntityTypes();
    org = await createTestOrganization({ name: 'Scope Guidance Org', slug: ORG_SLUG });
    owner = await createTestUser({ email: 'scope-owner@test.example.com' });
    member = await createTestUser({ email: 'scope-member@test.example.com' });
    await addUserToOrganization(owner.id, org.id, 'owner');
    await addUserToOrganization(member.id, org.id, 'member');
    client = await createTestOAuthClient();
  });

  async function oauthToken(userId: string, scope: string) {
    const { token } = await createTestAccessToken(userId, org.id, client.client_id, { scope });
    return token;
  }

  const call = (id: string, name: string, args: Record<string, unknown>, _meta?: Record<string, unknown>) =>
    ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, _meta } });
  const save = call('save', 'save_memory', { content: 'scope probe' });
  const install = call('install', 'manage_connections', {
    action: 'install_connector', connector_id: '__nonexistent__',
  });

  async function send(token: string, body: unknown, path = `/mcp/${ORG_SLUG}`) {
    const session = await ensureMcpSession({ token, orgSlug: path === '/mcp' ? undefined : ORG_SLUG });
    const response = await post(path, { token, body, headers: { 'mcp-session-id': session } });
    expect(response.headers.get('mcp-session-id')).toBe(session);
    return { status: response.status, challenge: response.headers.get('www-authenticate'), body: await response.json() };
  }

  async function toolErrorText(token: string, name: string, args: Record<string, unknown>) {
    const response = await mcpRequest<any>(
      'tools/call',
      { name, arguments: args },
      { token, orgSlug: ORG_SLUG }
    );
    const result = response.result as any;
    expect(result?.isError).toBe(true);
    return (result?.content ?? []).map((c: any) => c.text ?? '').join('\n');
  }

  const saveMemoryText = (token: string) =>
    toolErrorText(token, 'save_memory', { content: 'scope guidance probe' });
  const installConnectorText = (token: string) =>
    toolErrorText(token, 'manage_connections', {
      action: 'install_connector',
      connector_id: '__nonexistent__',
    });

  // The remediation wording is pinned by unit/scope-denial-message.test.ts;
  // this suite pins the wire shape over a real OAuth MCP session.
  it.each(['/mcp', `/mcp/${ORG_SLUG}`])('challenges a single OAuth call at %s without losing its result', async path => {
    const token = await oauthToken(owner.id, 'mcp:read');
    if (path === '/mcp') {
      // Account grants select from the grant set and have no default target.
      await getTestDb()`UPDATE oauth_tokens SET organization_id = NULL WHERE token_hash = ${hashToken(token)}`;
    }
    const { status, challenge, body } = await send(token, save, path);
    expect(status).toBe(403);
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain('scope="mcp:read mcp:write profile:read"');
    expect(challenge).toContain(`/.well-known/oauth-protected-resource${path}"`);
    expect(body.id).toBe(save.id);
    expect(body.result.isError).toBe(true);
    expect(body.result._meta['mcp/www_authenticate'][0]).toContain('mcp:write');
  });

  it('challenges direct and nested admin denials only for a role that can use the grant', async () => {
    const token = await oauthToken(owner.id, 'mcp:read mcp:write connections:token');
    const memberToken = await oauthToken(member.id, 'mcp:read mcp:write');
    for (const request of [install, call('nested', 'run_sdk', { script: ADMIN_SCRIPT })]) {
      const { status, body, challenge } = await send(token, request);
      expect(status).toBe(403);
      expect(challenge).toContain('scope="mcp:read mcp:write mcp:admin profile:read"');
      expect(challenge).not.toContain('connections:token');
      expect(body.id).toBe(request.id);
      expect(body.result.isError).toBe(true);
      expect(body.result._meta['mcp/www_authenticate'][0]).toContain('mcp:admin');
      if (request.id === 'nested') {
        expect(body.result.structuredContent.error.message).toContain('manage_connections.install_connector');
      }
      const denied = await send(memberToken, request);
      expect(denied.status).toBe(200);
      expect(denied.challenge).toBeNull();
      if (request.id === 'nested') expect(denied.body.result.structuredContent.success).toBe(false);
      else expect(denied.body.result.isError).toBe(true);
    }
  });

  it('keeps a PAT denial at tool level and rejects invalid credentials before dispatch', async () => {
    const { token } = await createTestPAT(owner.id, org.id, { scope: 'mcp:read' });
    const response = await send(token, save);
    expect(response.status).toBe(200);
    expect(response.challenge).toBeNull();
    expect(response.body.result._meta['mcp/www_authenticate'][0]).toContain('mcp:write');
    const invalid = await post(`/mcp/${ORG_SLUG}`, { token: 'invalid-token', body: save });
    expect(invalid.status).toBe(401);
    expect(invalid.headers.get('www-authenticate')).not.toContain('insufficient_scope');
  });

  it('lets the transport reject malformed JSON on an authenticated session', async () => {
    const token = await oauthToken(owner.id, 'mcp:read');
    const session = await ensureMcpSession({ token, orgSlug: ORG_SLUG });
    const response = await post(`/mcp/${ORG_SLUG}`, {
      token, rawBody: '{', headers: { 'content-type': 'application/json', 'mcp-session-id': session },
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe(-32700);
  });

  it('keeps batches and ChatGPT challenges at tool level on the same session', async () => {
    const token = await oauthToken(owner.id, 'mcp:read');
    for (const body of [
      [save],
      [save, { jsonrpc: '2.0', id: 'list', method: 'tools/list' }],
      call('app', 'save_memory', save.params.arguments, { 'openai/session': 'test-conversation' }),
    ]) {
      const response = await send(token, body);
      expect(response.status).toBe(200);
      expect(response.challenge).toBeNull();
      const replies = [response.body].flat();
      expect(replies).toHaveLength(Array.isArray(body) ? body.length : 1);
      expect(replies.find(reply => reply.result.isError).result._meta['mcp/www_authenticate'][0]).toContain('mcp:write');
    }
    const [denied, listed] = await Promise.all([
      send(token, save),
      send(token, { jsonrpc: '2.0', id: 'listed', method: 'tools/list' }),
    ]);
    expect(denied.status).toBe(403);
    expect(listed.status).toBe(200);
    expect(listed.challenge).toBeNull();
    expect(listed.body.id).toBe('listed');
  });

  it('does not challenge caught denials, unrelated failures or a script that may have written', async () => {
    const token = await oauthToken(owner.id, 'mcp:read mcp:write');
    const denied = 'await client.connections.installConnector({ connector_id: "__nonexistent__" })';
    for (const [code, failed] of [
      [`try { ${denied} } catch { return 42 }`, false],
      [`try { ${denied} } catch { throw new Error("different failure") }`, true],
      [`try { ${denied} } catch (error) { throw { name: error.name, message: error.message } }`, true],
      [`await client.knowledge.save({ content: "scope test", semantic_type: "observation" }); ${denied}`, true],
    ] as const) {
      const script = `export default async (_c, client) => { ${code} }`;
      const response = await send(token, call('script', 'run_sdk', { script }));
      expect(response.status).toBe(200);
      expect(response.challenge).toBeNull();
      expect(Boolean(response.body.result.isError)).toBe(failed);
      if (failed) expect(response.body.result._meta['mcp/www_authenticate'][0]).toContain('mcp:admin');
    }
  });

  it.each([
    ['owner', 'mcp:read mcp:write', 'install_connector'],
    ['member', 'mcp:read mcp:write', 'install_connector'],
    ['member', 'mcp:read', 'save_memory'],
    ['owner', 'mcp:read', 'save_memory'],
  ] as const)('denies a direct call as a tool error (%s, %s, %s)', async (role, scope, tool) => {
    const token = await oauthToken(role === 'owner' ? owner.id : member.id, scope);
    const text = tool === 'save_memory' ? await saveMemoryText(token) : await installConnectorText(token);
    expect(text).toContain(tool === 'save_memory' ? 'save_memory' : 'manage_connections.install_connector');
  });
});
