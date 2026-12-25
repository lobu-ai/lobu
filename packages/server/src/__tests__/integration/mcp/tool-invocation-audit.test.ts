import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ContentItem } from '@lobu/connector-sdk';
import { mintGatewayMcpToken, REDACTED_SENTINEL } from '@lobu/core';
import { beforeAll, describe, expect, it } from 'vitest';
import { SCOPE_CHECK_NOT_APPLICABLE } from '../../../auth/tool-access';
import { recordToolInvocationAudit } from '../../../tools/audit';
import { getDb } from '../../../db/client';
import type { Env } from '../../../index';
import { type AuthContext, executeTool } from '../../../tools/execute';
import { hydrateToolInvocationRequests } from '../../../tools/get_content/render';
import { cleanupTestDatabase } from '../../setup/test-db';
import { mintTurnToken } from '../../../gateway/orchestration/agent-turn-producer';
import {
  addUserToOrganization,
  createTestAccessToken,
  createTestAgent,
  createTestOAuthClient,
  createTestOrganization,
  createTestUser,
  seedSystemEntityTypes,
} from '../../setup/test-fixtures';
import { ensureMcpSession, mcpToolsCall, post } from '../../setup/test-helpers';

interface AuditRow {
  id: string | number;
  run_id: string | number | null;
  payload_data: Record<string, unknown>;
  metadata: Record<string, unknown>;
}

async function latestAuditRow(orgId: string, toolName: string): Promise<AuditRow | null> {
  const sql = getDb();
  const rows = await sql<AuditRow[]>`
    SELECT id, run_id, payload_data, metadata
    FROM events
    WHERE organization_id = ${orgId}
      AND semantic_type = 'audit'
      AND origin_type = 'tool_invocation'
      AND payload_data->>'tool_name' = ${toolName}
    ORDER BY id DESC
    LIMIT 1
  `;
  return rows[0] ?? null;
}

async function readAuditEvent(eventId: string | number, ctx: AuthContext) {
  const result = (await executeTool(
    'read_knowledge',
    { content_ids: [Number(eventId)], limit: 1 },
    {} as Env,
    ctx
  )) as { content: Array<{ payload_data: Record<string, unknown> }> };
  return result.content[0]?.payload_data ?? {};
}

describe('tool invocation audit coverage', () => {
  let token: string;
  let orgId: string;
  let orgSlug: string;
  let ownerId: string;
  let clientId: string;

  beforeAll(async () => {
    await cleanupTestDatabase();
    await seedSystemEntityTypes();
    const org = await createTestOrganization({
      name: 'Audit Coverage Org',
      slug: 'audit-coverage-org',
    });
    orgId = org.id;
    orgSlug = org.slug;
    const owner = await createTestUser({ email: 'audit-coverage@test.example.com' });
    ownerId = owner.id;
    await addUserToOrganization(owner.id, org.id, 'owner');
    const oauthClient = await createTestOAuthClient();
    clientId = oauthClient.client_id;
    token = (
      await createTestAccessToken(owner.id, org.id, oauthClient.client_id, {
        scope: 'mcp:read mcp:write mcp:admin',
      })
    ).token;
  });

  function authCtxFor(tokenType: 'oauth' | 'pat' | 'session'): AuthContext {
    return {
      organizationId: orgId,
      tokenOrganizationId: tokenType === 'session' ? null : orgId,
      userId: ownerId,
      memberRole: 'owner',
      agentId: null,
      requestedAgentId: null,
      isAuthenticated: true,
      clientId: tokenType === 'oauth' ? clientId : null,
      scopes:
        tokenType === 'session'
          ? [...SCOPE_CHECK_NOT_APPLICABLE]
          : ['mcp:read', 'mcp:write', 'mcp:admin'],
      tokenType,
      requestUrl: 'http://localhost/lobu/tools/test',
      baseUrl: 'http://localhost',
      scopedToOrg: false,
      allowCrossOrg: tokenType === 'oauth',
      grantedOrganizationIds: tokenType === 'oauth' ? [orgId] : null,
      directSearchFederation: false,
    };
  }

  it('audits a generic OAuth MCP call with its session id', async () => {
    await mcpToolsCall(
      'search_memory',
      { query: 'audit coverage probe', limit: 1 },
      { token, orgSlug }
    );
    const sessionId = await ensureMcpSession({ token, orgSlug });

    const row = await latestAuditRow(orgId, 'search_memory');
    expect(row).not.toBeNull();
    expect(row!.payload_data.success).toBe(true);
    expect(row!.payload_data.args_sha256).toEqual(expect.any(String));
    // The preview keeps the call SHAPE (keys), never free-text values — a
    // search query is user content and could carry a pasted secret.
    expect(row!.payload_data.args_preview_redacted).toContain('"query"');
    expect(row!.payload_data.args_preview_redacted).not.toContain('audit coverage probe');
    expect(row!.payload_data.args_preview_redacted).toContain(REDACTED_SENTINEL);
    expect(row!.payload_data).not.toHaveProperty('content');
    expect(row!.payload_data).not.toHaveProperty('request');
    expect(row!.metadata.mcp_session_id).toBe(sessionId);
  });

  it('links a source-read audit to the current verified native turn across a reused MCP session', async () => {
    const sql = getDb();
    const agent = await createTestAgent({ agentId: 'audit-native-agent', organizationId: orgId, ownerUserId: ownerId });
    const turns = await sql`INSERT INTO runs (organization_id, run_type, status)
      VALUES (${orgId}, 'agent_turn', 'running'), (${orgId}, 'agent_turn', 'running') RETURNING id`;
    const workerTokens = await Promise.all(turns.map(async (turn, index) => {
      const raw = await mintTurnToken({
        userId: ownerId, conversationId: 'audit-native-conversation', channelId: 'audit-native-channel',
        teamId: 'api', platform: 'api', messageId: `audit-input-${index}`, messageText: 'Read source data',
        agentId: agent.agentId, organizationId: orgId, platformMetadata: { source: 'direct-api' },
      }, Number(turn.id));
      return mintGatewayMcpToken(raw)!;
    }));
    async function request(method: string, params: Record<string, unknown>, workerToken: string, sessionId?: string) {
      const response = await post(`/mcp/${orgSlug}`, {
        token: workerToken,
        headers: { 'X-Lobu-Memory-Direct-Auth': '1', 'X-MCP-Format': 'json',
          ...(sessionId ? { 'mcp-session-id': sessionId } : {}) },
        body: { jsonrpc: '2.0', id: 1, method, params },
      });
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      return { headers: response.headers, body };
    }
    const initialized = await request('initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'audit-native-worker', version: '1' },
    }, workerTokens[0]!);
    const sessionId = initialized.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();
    for (const [index, workerToken] of workerTokens.entries()) {
      const response = await request('tools/call', { name: 'query_sql', arguments: {
        sql: 'SELECT 1 AS useful_value', limit: 1,
      }, _meta: { turnRunId: Number(turns[1 - index]!.id) } }, workerToken, sessionId!);
      const body = response.body;
      expect(body.result?.isError).not.toBe(true);
      const row = await latestAuditRow(orgId, 'query_sql');
      expect(row!.payload_data).toMatchObject({ success: true, row_count: 1 });
      expect(Number(row!.run_id)).toBe(Number(turns[index]!.id));
    }
    // A signed but pruned run must not drop a successful read's audit on its FK.
    await sql`DELETE FROM runs WHERE id = ${turns[1]!.id}`;
    await request('tools/call', { name: 'query_sql', arguments: { sql: 'SELECT 1', limit: 1 } }, workerTokens[1]!, sessionId!);
    const stale = await latestAuditRow(orgId, 'query_sql');
    expect(stale!.payload_data.success).toBe(true);
    expect(stale!.run_id).toBeNull();
  });

  it('records the requested workspace on query_sql audit rows', async () => {
    const result = (await executeTool(
      'query_sql',
      { sql: 'SELECT id FROM events', sort_by: 'id', limit: 1, workspace: orgSlug },
      {} as Env,
      authCtxFor('oauth')
    )) as { error?: string };
    expect(result.error).toBeUndefined();

    const row = await latestAuditRow(orgId, 'query_sql');
    expect(row).not.toBeNull();
    expect(row!.payload_data.workspace).toBe(orgSlug);
    expect(row!.payload_data.request_status).toBe('complete');
    expect(row!.payload_data.request).toEqual({
      sql: 'SELECT id FROM events',
      sort_by: 'id',
      limit: 1,
      workspace: orgSlug,
    });
    expect(row!.payload_data).not.toHaveProperty('response');
    expect(row!.metadata).toHaveProperty('mcp_session_id', null);
    expect(row!.run_id).toBeNull();

    expect(await readAuditEvent(row!.id, authCtxFor('session'))).toMatchObject({
      request_status: 'complete',
      request: {
        sql: 'SELECT id FROM events',
        sort_by: 'id',
        limit: 1,
        workspace: orgSlug,
      },
    });
  });

  it('uses an existing same-workspace reaction run and leaves foreign run claims unattributed', async () => {
    const sql = getDb();
    const foreignOrg = await createTestOrganization({ name: 'Foreign Audit Run Org' });
    const [reaction] = await sql`INSERT INTO runs (organization_id, run_type, status)
      VALUES (${orgId}, 'automation', 'running') RETURNING id`;
    const [foreign] = await sql`INSERT INTO runs (organization_id, run_type, status)
      VALUES (${foreignOrg.id}, 'agent_turn', 'running') RETURNING id`;
    for (const [context, expected] of [
      [{ ...authCtxFor('session'), actingRunId: Number(reaction.id) }, Number(reaction.id)],
      [{ ...authCtxFor('session'), sourceContext: { turnRunId: Number(foreign.id) } }, null],
    ] as const) {
      await executeTool('query_sql', { sql: 'SELECT 1', limit: 1 }, {} as Env, context);
      const row = await latestAuditRow(orgId, 'query_sql');
      expect(row!.payload_data).toMatchObject({ success: true, row_count: 1 });
      expect(row!.run_id == null ? null : Number(row!.run_id)).toBe(expected);
    }
  });

  it('keeps the request on the event but exposes it only through the authorized event read path', async () => {
    const row = await latestAuditRow(orgId, 'query_sql');
    expect(row).not.toBeNull();
    const eventId = String(row!.id);

    const sqlResult = (await executeTool(
      'query_sql',
      {
        sql: `SELECT payload_data FROM events WHERE id = ${eventId}`,
        limit: 1,
      },
      {} as Env,
      authCtxFor('session')
    )) as { rows: Array<{ payload_data: Record<string, unknown> }> };
    expect(sqlResult.rows[0].payload_data).not.toHaveProperty('request');

    const memberPayload = await readAuditEvent(eventId, {
      ...authCtxFor('session'),
      userId: 'another-user',
      memberRole: 'member',
    });
    // A non-author member gets no request and no size — only the retention
    // outcome, which names what the ledger did rather than any part of the call.
    expect(memberPayload).not.toHaveProperty('request');
    expect(memberPayload).not.toHaveProperty('request_bytes');
    expect(memberPayload.request_status).toBe('complete');

    const adminPayload = await readAuditEvent(eventId, {
      ...authCtxFor('session'),
      userId: 'another-user',
      memberRole: 'admin',
    });
    expect(adminPayload).not.toHaveProperty('request');
    expect(adminPayload).not.toHaveProperty('request_bytes');
  });

  it('does not inline exact requests into audit list results', async () => {
    const row = await latestAuditRow(orgId, 'query_sql');
    expect(row).not.toBeNull();
    // Guard the guard: the stored row must actually carry a request, or the
    // absence assertions below would pass on a row that never had one.
    expect(row!.payload_data).toHaveProperty('request');

    const result = (await executeTool(
      'read_knowledge',
      { semantic_type: 'audit', sort_by: 'date', sort_order: 'desc', limit: 100 },
      {} as Env,
      authCtxFor('session')
    )) as {
      content: Array<{ id: string | number; payload_data: Record<string, unknown> }>;
    };
    const listed = result.content.find((item) => String(item.id) === String(row!.id));
    expect(listed).toBeDefined();
    expect(listed!.payload_data).not.toHaveProperty('request');
    expect(listed!.payload_data).not.toHaveProperty('request_bytes');
    // `request_status` DOES survive a list read: it is the only signal a card
    // has that a body exists to open, and without it the UI cannot offer any
    // route to the exact-id read that serves one (to the author).
    expect(listed!.payload_data.request_status).toBe('complete');
  });

  it('restores every copy when an exact read contains duplicate event ids', async () => {
    const row = await latestAuditRow(orgId, 'query_sql');
    expect(row).not.toBeNull();
    const firstPayload = structuredClone(row!.payload_data);
    const secondPayload = structuredClone(row!.payload_data);
    const items = [
      {
        id: Number(row!.id),
        semantic_type: 'audit',
        origin_type: 'tool_invocation',
        payload_data: firstPayload,
      },
      {
        id: Number(row!.id),
        semantic_type: 'audit',
        origin_type: 'tool_invocation',
        payload_data: secondPayload,
      },
    ];

    await hydrateToolInvocationRequests({
      sql: getDb(),
      // Only the four discriminating fields above are read; the rest of
      // ContentItem is irrelevant to the strip/restore index.
      items: items as unknown as ContentItem[],
      userId: ownerId,
      restoreRequests: true,
    });

    expect(firstPayload).toHaveProperty('request');
    expect(secondPayload).toHaveProperty('request');
  });

  it('strips `request` from audit rows ONLY, leaving other events untouched', async () => {
    // `payload_data` is caller-shaped everywhere else (connector payloads,
    // save_memory structured data), so the query_sql projection must key off
    // the audit discriminators rather than deleting the name globally.
    const sql = getDb();
    const [own] = await sql<Array<{ id: string }>>`
      INSERT INTO events (organization_id, origin_id, semantic_type, payload_type, payload_data)
      VALUES (${orgId}, ${`audit-strip-scope:${Date.now()}`}, 'note', 'empty',
              ${sql.json({ request: { method: 'GET' } })})
      RETURNING id
    `;

    const result = (await executeTool(
      'query_sql',
      { sql: `SELECT payload_data FROM events WHERE id = ${own.id}`, limit: 1 },
      {} as Env,
      authCtxFor('session')
    )) as { rows: Array<{ payload_data: Record<string, unknown> }> };
    expect(result.rows[0].payload_data).toEqual({ request: { method: 'GET' } });
  });

  it('retains the exact request while the preview keeps its redaction policy', async () => {
    const sql = "SELECT id, secret FROM events WHERE title = 'the token bucket'";
    await recordToolInvocationAudit({
      toolName: 'query_sql',
      args: {
        sql: `${sql}; -- sk_live_ABCDEFGHIJKLMNOP`,
        api_key: 'sk-live-STORED-VERBATIM',
      },
      result: { rows: [] },
      durationMs: 1,
      ctx: authCtxFor('pat') as never,
    });

    const row = await latestAuditRow(orgId, 'query_sql');
    expect(row!.payload_data.request).toEqual({
      sql: `${sql}; -- sk_live_ABCDEFGHIJKLMNOP`,
      api_key: 'sk-live-STORED-VERBATIM',
    });
    const sqlResult = (await executeTool(
      'query_sql',
      { sql: `SELECT payload_data FROM events WHERE id = ${row!.id}`, limit: 1 },
      {} as Env,
      authCtxFor('session')
    )) as { rows: Array<{ payload_data: Record<string, unknown> }> };
    expect(JSON.stringify(sqlResult.rows[0].payload_data)).not.toContain(
      'sk_live_ABCDEFGHIJKLMNOP'
    );
    expect(JSON.stringify(sqlResult.rows[0].payload_data)).not.toContain(
      'sk-live-STORED-VERBATIM'
    );
    expect(await readAuditEvent(row!.id, authCtxFor('pat'))).toMatchObject({
      request: {
        sql: `${sql}; -- sk_live_ABCDEFGHIJKLMNOP`,
        api_key: 'sk-live-STORED-VERBATIM',
      },
    });

    // The DISPLAY preview on the same row is unaffected by that contract: it
    // still drops secret shapes, and still leaves ordinary SQL vocabulary
    // (`secret`, `token`) intact rather than mangling the statement.
    const preview = row!.payload_data.sql_preview_redacted as string;
    expect(preview).toContain(sql);
    expect(preview).not.toContain('sk_live_ABCDEFGHIJKLMNOP');
    expect(preview).toContain('[redacted]');
  });

  it('does NOT write generic audit rows for browser-session tool calls', async () => {
    const before = await latestAuditRow(orgId, 'list_metrics');
    expect(before).toBeNull();

    await executeTool('list_metrics', {}, {} as Env, authCtxFor('session'));

    expect(await latestAuditRow(orgId, 'list_metrics')).toBeNull();
  });

  it('still audits query_sql for browser-session callers (detailed audit is token-type independent)', async () => {
    await executeTool(
      'query_sql',
      { sql: 'SELECT id FROM entities', sort_by: 'id', limit: 1 },
      {} as Env,
      authCtxFor('session')
    );

    const sql = getDb();
    const rows = await sql`
      SELECT id FROM events
      WHERE organization_id = ${orgId}
        AND semantic_type = 'audit'
        AND payload_data->>'tool_name' = 'query_sql'
        AND payload_data->>'sql_preview_redacted' LIKE '%FROM entities%'
    `;
    expect(rows).toHaveLength(1);
  });

  it('lists the caller title on run_sdk, query_sdk, query_sql and search_sdk rows, redacted', async () => {
    const script = 'export default async () => 1;';
    const calls: Array<[string, Record<string, unknown>]> = [
      ['run_sdk', { script, title: '  Mark stale password=hunter2 read ' }],
      ['query_sdk', { script, title: 'Failing feeds' }],
      ['query_sql', { sql: 'SELECT 1 AS n', title: 'Feed health' }],
      ['search_sdk', { query: 'feeds', title: ' Feed methods ' }],
    ];
    const ids: string[] = [];
    for (const [tool, args] of calls) {
      const output = await executeTool(tool, args, {} as Env, authCtxFor('pat'));
      if (tool === 'search_sdk') expect(output).toMatchObject({ title: 'Feed methods' });
      ids.push(String((await latestAuditRow(orgId, tool))!.id));
    }
    await executeTool('query_sdk', { script }, {} as Env, authCtxFor('pat'));
    const untitled = String((await latestAuditRow(orgId, 'query_sdk'))!.id);

    const result = (await executeTool(
      'read_knowledge',
      { semantic_type: 'audit', sort_by: 'date', sort_order: 'desc', limit: 100 },
      {} as Env,
      authCtxFor('session')
    )) as {
      content: Array<{ id: string | number; payload_data: Record<string, unknown> }>;
    };
    const titleOf = (id: string) =>
      result.content.find((item) => String(item.id) === id)?.payload_data.title;
    expect(ids.map(titleOf)).toEqual([
      'Mark stale password=[redacted] read',
      'Failing feeds',
      'Feed health',
      'Feed methods',
    ]);
    expect(titleOf(untitled)).toBeNull();
  });

  it.each([null, undefined])('audits query_sdk with %s arguments without a title', async (args) => {
    const before = await latestAuditRow(orgId, 'query_sdk');
    await expect(
      executeTool('query_sdk', args as unknown as Record<string, unknown>, {} as Env, authCtxFor('pat'))
    ).rejects.toThrow();

    const row = await latestAuditRow(orgId, 'query_sdk');
    expect(row).not.toBeNull();
    expect(row!.id).not.toBe(before?.id);
    expect(row!.payload_data.success).toBe(false);
    expect(row!.payload_data.title).toBeNull();
  });

  it('retains query_sdk requests for browser-session callers', async () => {
    const script = 'export default async () => ({ answer: 42 });';
    const result = (await executeTool(
      'query_sdk',
      { script },
      {} as Env,
      authCtxFor('session')
    )) as { success: boolean };
    expect(result.success).toBe(true);

    const row = await latestAuditRow(orgId, 'query_sdk');
    expect(row!.payload_data.request).toEqual({ script });
    expect(await readAuditEvent(row!.id, authCtxFor('session'))).toMatchObject({
      request: { script },
    });
  });

  it('keeps a redacted, capped error message on failed query_sdk rows', async () => {
    const failing = (message: string) =>
      `export default async () => { throw new Error(${JSON.stringify(message)}); };`;
    const secret = 'sk-live-0123456789abcdef';

    const result = (await executeTool(
      'query_sdk',
      { script: failing(`column nope_column does not exist; key=${secret}`) },
      {} as Env,
      authCtxFor('pat')
    )) as { success: boolean; error: { name: string; code: string } };
    expect(result.success).toBe(false);

    const row = await latestAuditRow(orgId, 'query_sdk');
    expect(row!.payload_data.success).toBe(false);
    expect(row!.payload_data.error).toMatchObject({
      name: result.error.name,
      code: result.error.code,
      message: expect.stringContaining('column nope_column does not exist'),
    });
    expect(JSON.stringify(row!.payload_data.error)).not.toContain(secret);

    await executeTool('query_sdk', { script: failing('x'.repeat(2_000)) }, {} as Env, authCtxFor('pat'));
    const capped = await latestAuditRow(orgId, 'query_sdk');
    expect((capped!.payload_data.error as { message: string }).message).toHaveLength(500);
  });

  it.each(['password="', "password='", 'Digest username="', "Digest username='"])(
    'redacts %s credentials even when the sandbox truncates the error',
    async (prefix) => {
      const message = `${prefix}${'sensitive-phrase '.repeat(1_100)}${prefix.at(-1)}`;
      await executeTool(
        'query_sdk',
        { script: `export default async () => { throw new Error(${JSON.stringify(message)}); };` },
        {} as Env,
        authCtxFor('pat')
      );

      const row = await latestAuditRow(orgId, 'query_sdk');
      expect(row!.payload_data.success).toBe(false);
      expect((row!.payload_data.error as { message: string }).message).toContain('[redacted]');
      expect(JSON.stringify(row!.payload_data.error)).not.toContain('sensitive-phrase');
    }
  );

  it('preserves Unicode at the query_sdk audit message and token-name caps', async () => {
    const before = await latestAuditRow(orgId, 'query_sdk');
    const message = `${'x'.repeat(499)}😀more`;
    await executeTool(
      'query_sdk',
      { script: `export default async () => { throw new Error(${JSON.stringify(message)}); };` },
      {} as Env,
      { ...authCtxFor('pat'), tokenName: `${'x'.repeat(119)}😀more` }
    );

    const row = await latestAuditRow(orgId, 'query_sdk');
    expect(row!.id).not.toBe(before!.id);
    expect(row!.payload_data.success).toBe(false);
    expect((row!.payload_data.error as { message: string }).message).toBe(`${'x'.repeat(499)}😀`);
    expect(row!.metadata.token_name).toBe(`${'x'.repeat(119)}😀`);
  });

  it('keeps query_sdk validation errors name-only when they echo caller-controlled keys', async () => {
    const privateKey = 'opaque-private-credential-as-key';
    await expect(
      executeTool(
        'query_sdk',
        { script: 'export default async () => 1;', [privateKey]: true },
        {} as Env,
        authCtxFor('pat')
      )
    ).rejects.toThrow(privateKey);

    const row = await latestAuditRow(orgId, 'query_sdk');
    expect(row!.payload_data.success).toBe(false);
    expect(row!.payload_data.error).toMatchObject({ name: 'ToolUserError' });
    expect(row!.payload_data.error).not.toHaveProperty('message');
    expect(JSON.stringify(row!.payload_data.error)).not.toContain(privateKey);
  });

  it('audits a failed generic call with the error captured', async () => {
    await expect(
      executeTool(
        'manage_connections',
        { action: 'nope', token: 'must-not-reach-the-audit-log' },
        {} as Env,
        authCtxFor('pat')
      )
    ).rejects.toThrow();

    const row = await latestAuditRow(orgId, 'manage_connections');
    expect(row).not.toBeNull();
    expect(row!.payload_data.success).toBe(false);
    expect(row!.payload_data.error).toBeTruthy();
    expect(row!.payload_data.args_preview_redacted).not.toContain(
      'must-not-reach-the-audit-log'
    );
    expect(row!.payload_data.args_preview_redacted).toContain(REDACTED_SENTINEL);
    // Audit fires on FAILED validation, so `action` here carries a value the
    // schema never declared. Only DECLARED literals survive, so it must not.
    expect(row!.payload_data.args_preview_redacted).not.toContain('nope');
  });

  it('retains the declared action discriminator against the real tool schema', async () => {
    await executeTool('manage_connections', { action: 'list' }, {} as Env, authCtxFor('pat'));

    const row = await latestAuditRow(orgId, 'manage_connections');
    expect(row).not.toBeNull();
    expect(row!.payload_data.success).toBe(true);
    // `action: 'list'` is one of the tool's own compile-time literals, so it
    // carries no caller content and is readable in the ledger.
    expect(row!.payload_data.args_preview_redacted).toContain('"action":"list"');
  });

  it('records the action of every declared manage_automations call, and no other', async () => {
    await executeTool('manage_automations', { action: 'list_due' }, {} as Env, authCtxFor('pat'));
    const declared = await latestAuditRow(orgId, 'manage_automations');
    expect(declared!.payload_data.action).toBe('list_due');
    expect(declared!.metadata.action).toBe('list_due');

    await executeTool('manage_automations', { action: 'pasted text' }, {} as Env, authCtxFor('pat')).catch(() => null);
    const unknown = await latestAuditRow(orgId, 'manage_automations');
    expect(unknown!.id).not.toBe(declared!.id);
    expect(unknown!.payload_data.action).toBeNull();
    expect(JSON.stringify(unknown!.payload_data)).not.toContain('pasted text');
  });

  it('args_sha256 is computed over SANITIZED args — a secret value cannot be verified against the hash', async () => {
    const argsWithSecretA = { query: 'probe', token: 'candidate-secret-A' };
    const argsWithSecretB = { query: 'probe', token: 'candidate-secret-B' };
    // `token` is not a search_sdk argument: validation rejects both calls, and
    // the audit fires on the catch path with the raw args — the exact moment a
    // raw-args hash would persist a credential-derived verifier.
    await expect(
      executeTool('search_sdk', argsWithSecretA, {} as Env, authCtxFor('pat'))
    ).rejects.toThrow();
    await expect(
      executeTool('search_sdk', argsWithSecretB, {} as Env, authCtxFor('pat'))
    ).rejects.toThrow();

    const sql = getDb();
    const rows = await sql<Array<{ payload_data: Record<string, unknown> }>>`
      SELECT payload_data FROM events
      WHERE organization_id = ${orgId}
        AND semantic_type = 'audit'
        AND payload_data->>'tool_name' = 'search_sdk'
      ORDER BY id DESC
      LIMIT 2
    `;
    expect(rows).toHaveLength(2);
    // Same call shape, different secret value → identical hash. If the raw
    // args fed the hash, the two digests would differ and either could be
    // used as an offline verifier for candidate secrets.
    expect(rows[0].payload_data.args_sha256).toBe(rows[1].payload_data.args_sha256);
    const rawHashA = createHash('sha256')
      .update(JSON.stringify(argsWithSecretA))
      .digest('hex');
    expect(rows[0].payload_data.args_sha256).not.toBe(rawHashA);
  });

  it('sentinels every caller-controlled leaf AND key — PINs, identifier-shaped values, credential-shaped keys', async () => {
    await recordToolInvocationAudit({
      toolName: 'probe_leaf_sanitization',
      args: {
        input: { pin: 123456 },
        kind: 'sk-live-credential-value',
        'sk-live-secret-as-a-key': 1,
        dry_run: true,
      },
      result: { ok: true },
      durationMs: 2,
      ctx: {
        organizationId: orgId,
        userId: ownerId,
        memberRole: 'owner',
        isAuthenticated: true,
        tokenType: 'pat',
        scopedToOrg: false,
        allowCrossOrg: false,
      } as never,
    });

    const row = await latestAuditRow(orgId, 'probe_leaf_sanitization');
    expect(row).not.toBeNull();
    const preview = String(row!.payload_data.args_preview_redacted);
    expect(preview).not.toContain('123456');
    expect(preview).not.toContain('sk-live-credential-value');
    expect(preview).not.toContain('sk-live-secret-as-a-key');
    // This probe tool has no registered schema, so NO key is trusted: the
    // whole preview collapses to sentinel structure with the boolean kept
    // (repeated sentinel keys merge; first key position, last value wins).
    expect(preview).toBe(`{"${REDACTED_SENTINEL}":true}`);
  });

  it.each(['error', 'timeout'] as const)(
    'records a result with status=%s as a failed invocation',
    async (status) => {
      const toolName = `probe_status_${status}`;
      await recordToolInvocationAudit({
        toolName,
        args: { probe: true },
        result: { status, message: `soft ${status} outcome` },
        durationMs: 5,
        ctx: {
          organizationId: orgId,
          userId: ownerId,
          memberRole: 'owner',
          isAuthenticated: true,
          tokenType: 'pat',
          scopedToOrg: false,
          allowCrossOrg: false,
        } as never,
      });

      const row = await latestAuditRow(orgId, toolName);
      expect(row).not.toBeNull();
      expect(row!.payload_data.success).toBe(false);
      // Name only — handler-supplied error text never reaches the ledger.
      expect(row!.payload_data.error).toEqual({ name: 'ToolError' });
    }
  );

  it.each([true, false])('omits host file capabilities from persisted requests (valid: %s)', async (valid) => {
    const downloadUrl = 'https://files.example.test/photo?signature=synthetic-private-file-capability';
    const args = {
      script: 'export default async (ctx) => ctx.files.length',
      files: valid ? [{ download_url: downloadUrl, file_id: 'synthetic-private-file-id' }] : downloadUrl,
    };
    await recordToolInvocationAudit({
      toolName: 'run_sdk', args,
      result: { success: valid },
      error: valid ? undefined : new Error('Invalid attachment input'),
      durationMs: 1, ctx: authCtxFor('pat') as never,
    });
    const row = await latestAuditRow(orgId, 'run_sdk');
    expect(row!.payload_data.request).toEqual({ script: args.script, files: REDACTED_SENTINEL });
    expect(JSON.stringify(row)).not.toContain('synthetic-private-file');
    expect(await readAuditEvent(row!.id, authCtxFor('pat'))).toMatchObject({
      request: { script: args.script, files: REDACTED_SENTINEL },
    });
    // Audit redaction must not mutate the live tool's intake arguments.
    expect(JSON.stringify(args.files)).toContain(downloadUrl);
  });

  it('bounds large requests directly on their audit event', async () => {
    const script = 'x'.repeat(300 * 1024);
    await recordToolInvocationAudit({
      toolName: 'run_sdk',
      args: { script },
      result: { success: true },
      durationMs: 1,
      ctx: authCtxFor('pat') as never,
    });
    const row = await latestAuditRow(orgId, 'run_sdk');
    expect(row!.payload_data).toMatchObject({
      request_status: 'too_large',
      request_bytes: expect.any(Number),
    });
    // Over the cap the body is dropped, not truncated — a partial script is a
    // misleading reconstruction surface.
    expect(row!.payload_data).not.toHaveProperty('request');
    expect(await readAuditEvent(row!.id, authCtxFor('pat'))).toMatchObject({
      request_status: 'too_large',
      request_bytes: expect.any(Number),
    });
  });

  it('fully redacts secrets embedded in NON-secret string fields (quoted values, Basic auth, comma-delimited)', async () => {
    // deepRedactSecrets only covers denylisted KEYS; secrets pasted into free
    // text (a note, a script arg) rely on the text patterns, which must consume
    // the complete credential — not stop at the first space, comma, or scheme
    // word and leak the remainder into the preview.
    await recordToolInvocationAudit({
      toolName: 'probe_freetext_redaction',
      args: {
        // token= sits BEFORE authorization: the header pattern consumes the
        // rest of the value, so a later position would not prove the
        // comma-delimited assignment branch on its own.
        note: [
          'token=part1,part2',
          'password="my secret value"',
          'authorization: Basic dXNlcjpwYXNz',
          'curl --token sk-live-1234567890',
          'the token is sk-live-abcdef',
        ].join(' | '),
        digest_header:
          'authorization: Digest username="mufasa", realm="testrealm", nonce="dcd98b7102dd", response="6629fae49393"',
        bare_digest: 'Digest username="scar", uri="/dir/index.html", response="abc9f8de77"',
      },
      result: { ok: true },
      durationMs: 3,
      ctx: {
        organizationId: orgId,
        userId: ownerId,
        memberRole: 'owner',
        isAuthenticated: true,
        tokenType: 'pat',
        scopedToOrg: false,
        allowCrossOrg: false,
      } as never,
    });

    const row = await latestAuditRow(orgId, 'probe_freetext_redaction');
    expect(row).not.toBeNull();
    const preview = String(row!.payload_data.args_preview_redacted);
    expect(preview).not.toContain('my secret value');
    expect(preview).not.toContain('secret value');
    expect(preview).not.toContain('dXNlcjpwYXNz');
    expect(preview).not.toContain('part2');
    // Digest parameters are credential material end to end — none of the
    // quoted values may survive, with or without the authorization: prefix.
    for (const fragment of [
      'mufasa',
      'testrealm',
      'dcd98b7102dd',
      '6629fae49393',
      'scar',
      'abc9f8de77',
      'sk-live-1234567890',
      'sk-live-abcdef',
    ]) {
      expect(preview).not.toContain(fragment);
    }
  });

  it('query_sql preview redaction consumes complete credentials (the pattern path the generic sentinel does not cover)', async () => {
    // The generic path sentinels everything before the regexes run; query_sql
    // and run_sdk previews are where pattern redaction still carries the load.
    const sql = [
      "SELECT /* redaction-probe */ 'password=\"my secret value\"',",
      "'authorization: Basic dXNlcjpwYXNz',",
      '\'Digest username="mufasa", realm="testrealm", response="6629fae49393"\',',
      "'token=part1,part2' FROM events",
    ].join(' ');
    await executeTool('query_sql', { sql, limit: 1 }, {} as Env, authCtxFor('oauth'));

    const db = getDb();
    const rows = await db<Array<{ payload_data: Record<string, unknown> }>>`
      SELECT payload_data FROM events
      WHERE organization_id = ${orgId}
        AND semantic_type = 'audit'
        AND payload_data->>'tool_name' = 'query_sql'
        AND payload_data->>'sql_preview_redacted' LIKE '%redaction-probe%'
      ORDER BY id DESC
      LIMIT 1
    `;
    expect(rows).toHaveLength(1);
    const preview = String(rows[0].payload_data.sql_preview_redacted);
    for (const fragment of [
      'my secret value',
      'dXNlcjpwYXNz',
      'mufasa',
      'testrealm',
      '6629fae49393',
      'part2',
    ]) {
      expect(preview).not.toContain(fragment);
    }
  });

  it('audits org-agnostic list_organizations under the bound org (early-return path)', async () => {
    const conversationId = 'list-organizations-only-session';
    await executeTool(
      'list_organizations',
      {},
      {} as Env,
      {
        ...authCtxFor('oauth'),
        mcpSessionId: 'list-organizations-transport',
        mcpConversationId: conversationId,
      }
    );

    const row = await latestAuditRow(orgId, 'list_organizations');
    expect(row).not.toBeNull();
    expect(row!.payload_data.success).toBe(true);

    const db = getDb();
    const conversations = await db<
      Array<{ conversation_id: string; last_action: string; call_count: number }>
    >`
      SELECT mc.conversation_id, mc.last_action, mc.call_count::int AS call_count
      FROM mcp_client_conversations mc
      JOIN mcp_client_conversation_workspaces w
        ON w.user_id = mc.user_id AND w.client_identity = mc.client_identity
        AND w.conversation_id = mc.conversation_id AND w.organization_id = ${orgId}
      WHERE mc.client_identity = ${clientId}
        AND mc.conversation_id = ${conversationId}
    `;
    expect(conversations).toEqual([
      {
        conversation_id: conversationId,
        last_action: 'list_organizations',
        call_count: 1,
      },
    ]);
  });

  it('audits a pre-handler denial under the bound org and keeps the conversation in it', async () => {
    // Every throw before the handler runs — role/scope denial, deployment
    // pause, an unresolvable workspace target — now reaches the audit/activity
    // writers. A bound connection's org is already verified by auth, so the
    // failed call still attributes the conversation to that workspace.
    const conversationId = 'denied-call-session';
    const ctx = {
      ...authCtxFor('oauth'),
      mcpSessionId: 'denied-call-transport',
      mcpConversationId: conversationId,
    };
    await executeTool('list_organizations', {}, {} as Env, ctx);
    await expect(
      executeTool(
        'manage_agents',
        { action: 'create', name: 'denied-agent' },
        {} as Env,
        { ...ctx, memberRole: 'member' }
      )
    ).rejects.toThrow();

    const row = await latestAuditRow(orgId, 'manage_agents');
    expect(row).not.toBeNull();
    expect(row!.payload_data.success).toBe(false);

    const [conversation] = await getDb()`
      SELECT call_count::int AS call_count, failed_count::int AS failed_count,
        (SELECT jsonb_agg(w.organization_id) FROM mcp_client_conversation_workspaces w
          WHERE w.user_id = mc.user_id AND w.client_identity = mc.client_identity
            AND w.conversation_id = mc.conversation_id) AS workspaces
      FROM mcp_client_conversations mc
      WHERE client_identity = ${clientId} AND conversation_id = ${conversationId}
    `;
    expect(conversation).toMatchObject({
      workspaces: [orgId],
      call_count: 2,
      failed_count: 1,
    });
  });

  it('records resolved tool failures as failed', async () => {
    // A failure the HANDLER resolves, not one the arg validator throws:
    // manage_classifiers' per-action schema now supplies `classifier_id`'s
    // required-ness, so an omitted id raises instead of returning a result.
    const result = (await executeTool(
      'manage_classifiers',
      { action: 'delete', classifier_id: 999999 },
      {} as Env,
      authCtxFor('pat')
    )) as { success: boolean };
    expect(result.success).toBe(false);

    const row = await latestAuditRow(orgId, 'manage_classifiers');
    expect(row).not.toBeNull();
    expect(row!.payload_data.success).toBe(false);
    expect(row!.payload_data.error).toMatchObject({ name: expect.any(String) });
    expect(row!.payload_data.error).not.toHaveProperty('message');
  });

  it('records workspace discovery without choosing an organization', async () => {
    const user = await createTestUser({ email: 'unbound-audit@example.test' });
    await executeTool('list_organizations', {}, {} as Env, {
      ...authCtxFor('oauth'),
      userId: user.id,
      organizationId: null,
      tokenOrganizationId: null,
      memberRole: null,
      clientId: null,
      grantedOrganizationIds: [],
      mcpSessionId: 'unbound-audit-session',
    });

    const sql = getDb();
    const [event] = await sql`
      SELECT id, organization_id, created_by, payload_data, metadata
      FROM events WHERE created_by = ${user.id}
        AND origin_type = 'tool_invocation'
    `;
    expect(event).toBeDefined();
    expect(event.organization_id).toBeNull();
    expect(event.payload_data).toMatchObject({ tool_name: 'list_organizations', success: true });
    expect(event.metadata.mcp_session_id).toBe('unbound-audit-session');

    // A workspace role cannot grant access to a call that has no workspace.
    for (const role of ['owner', 'admin', 'member'] as const) {
      const result = await executeTool('read_knowledge', {
        content_ids: [Number(event.id)], limit: 1,
      }, {} as Env, { ...authCtxFor('session'), memberRole: role });
      expect((result as { content: unknown[] }).content).toEqual([]);
    }
    const queried = await executeTool('query_sql', {
      sql: `SELECT id FROM events WHERE id = ${event.id}`, limit: 1,
    }, {} as Env, authCtxFor('session'));
    expect((queried as { rows: unknown[] }).rows).toEqual([]);

    const publicOrg = await createTestOrganization({ slug: 'unbound-audit-public', visibility: 'public' });
    const publicRead = await executeTool('read_knowledge', {
      content_ids: [Number(event.id)], limit: 1,
    }, {} as Env, {
      ...authCtxFor('session'), organizationId: publicOrg.id,
      userId: null, memberRole: null, isAuthenticated: false,
      tokenType: 'anonymous', scopedToOrg: true, allowCrossOrg: false,
    });
    expect((publicRead as { content: unknown[] }).content).toEqual([]);

    // Preserve the existing FK lifecycle: deleting the account anonymizes the
    // actor without deleting or rewriting its append-only event payload.
    await sql`DELETE FROM "user" WHERE id = ${user.id}`;
    const [retained] = await sql`SELECT created_by, payload_data FROM events WHERE id = ${event.id}`;
    expect(retained.created_by).toBeNull();
    expect(retained.payload_data).toEqual(event.payload_data);

    const migration = readFileSync(new URL(
      '../../../../../../db/migrations/20260907160000_unbound_tool_audit_events.sql', import.meta.url,
    ), 'utf8').split('-- migrate:down')[0]!;
    await sql.unsafe(migration);
    const [replayed] = await sql`SELECT created_by, payload_data FROM events WHERE id = ${event.id}`;
    expect(replayed).toEqual(retained);
  });

  it('rejects unattributed or attributed events without a workspace', async () => {
    const sql = getDb();
    await expect(sql`
      INSERT INTO events (semantic_type, origin_type)
      VALUES ('audit', 'tool_invocation')
    `).rejects.toMatchObject({ code: '23514' });
    for (const shape of [
      "'content', 'tool_invocation', NULL, NULL",
      "'audit', NULL, NULL, NULL",
      "'audit', 'tool_invocation', ARRAY[1]::bigint[], NULL",
      "'audit', 'tool_invocation', NULL, 1",
    ]) {
      await expect(sql.unsafe(`
        INSERT INTO events (created_by, semantic_type, origin_type, entity_ids, connection_id)
        VALUES ($1, ${shape})
      `, [ownerId])).rejects.toMatchObject({ code: '23514' });
    }
  });
});
