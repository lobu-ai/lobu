import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createSpan, initTracing, MCP_PROTOCOL_VERSION, runInSpanContext, shutdownTracing, SpanKind, SpanStatusCode } from '@lobu/core';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import * as egress from '@lobu/connector-worker/egress';
import { ArtifactStore } from '../../../gateway/files/artifact-store';
import { inputArtifactId } from '../../../gateway/files/input-files';
import * as gateway from '../../../lobu/gateway';
import { initWorkspaceProvider } from '../../../workspace';
import { getDb } from '../../../db/client';
import { app, type Env } from '../../../index';
import { proposeEntityCreate } from '../../../tools/admin/entity-field-approval';
import { type AuthContext, executeTool } from '../../../tools/execute';
import type { ToolContext } from '../../../tools/registry';
import * as workspaceGrants from '../../../auth/oauth/workspace-grants';
import { ensureMcpSession, get, post, mcpRequest, mcpToolsCall } from '../../setup/test-helpers';
import { cleanupTestDatabase } from '../../setup/test-db';
import { addUserToOrganization, createTestAccessToken, createTestConnectorDefinition, createTestSession, createTestOAuthClient, createTestOrganization, createTestUser } from '../../setup/test-fixtures';

describe('account MCP dispatch', () => {
  let auth: AuthContext;
  let first: { id: string; slug: string };
  let second: { id: string; slug: string };
  beforeAll(async () => {
    await initWorkspaceProvider();
    await cleanupTestDatabase();
    first = await createTestOrganization({ slug: 'account-dispatch-first' });
    second = await createTestOrganization({ slug: 'account-dispatch-second' });
    const user = await createTestUser({ email: 'account-dispatch@example.test' });
    await addUserToOrganization(user.id, first.id, 'owner');
    await addUserToOrganization(user.id, second.id, 'member');
    const client = await createTestOAuthClient();
    auth = {
      organizationId: null, tokenOrganizationId: null, userId: user.id,
      memberRole: null, agentId: null, requestedAgentId: null, isAuthenticated: true,
      clientId: client.client_id, tokenType: 'oauth', scopes: ['mcp:read', 'mcp:write', 'mcp:admin'],
      requestUrl: 'http://localhost/mcp', baseUrl: 'http://localhost', scopedToOrg: false,
      allowCrossOrg: true, grantedOrganizationIds: [first.id, second.id], directSearchFederation: true,
      mcpSessionId: 'account-transport', mcpConversationId: 'account-conversation',
    };
  });
  const call = (tool: string, args: Record<string, unknown>, ctx = auth) => executeTool(tool, args, {} as Env, ctx) as Promise<any>;

  it('traces each cached MCP call with its current parent, authorized workspace and result status', async () => {
    const token = await createTestAccessToken(auth.userId!, null, auth.clientId!, {
      grantedOrganizationIds: [first.id, second.id], scope: 'mcp:read mcp:write',
    });
    // Warm the real transport so later calls reuse a server session.
    await mcpRequest('tools/list', {}, { token: token.token });
    const exporter = new InMemorySpanExporter();
    await shutdownTracing();
    initTracing({ serviceName: 'mcp-dispatch-tracing-test', spanProcessors: [new SimpleSpanProcessor(exporter)] });
    try {
      const parents: string[] = [];
      const tracedCall = async (name: string, args: Record<string, unknown>) => {
        const parent = createSpan('request work');
        parents.push(parent!.spanContext().spanId);
        try { return await runInSpanContext(parent, () => mcpRequest('tools/call', { name, arguments: args }, { token: token.token })); }
        finally { parent?.end(); }
      };
      const firstResult = await tracedCall('query_sql', { workspace: first.slug, sql: 'SELECT 7 AS value' });
      const secondResult = await tracedCall('query_sql', { workspace: second.slug, sql: 'SELECT 8 AS value' });
      expect(firstResult.result.structuredContent.rows).toEqual([{ value: 7 }]);
      expect(secondResult.result.structuredContent.rows).toEqual([{ value: 8 }]);
      const denied = await tracedCall('save_memory', { workspace: 'private-unavailable-target', content: 'private-denied-body' });
      expect(denied.result.isError).toBe(true);
      const missing = await tracedCall('save_memory', { content: 'private-missing-target-body' });
      expect(missing.result.isError).toBe(true);
      const invalidSql = await tracedCall('query_sql', { workspace: first.slug, sql: 'SELECT private_missing_column' });
      expect(invalidSql.result.isError).toBe(true);
      const scriptFailure = await tracedCall('query_sdk', { script: 'export default async () => { function privateGuestFunction() { throw new Error("private-script-error"); } privateGuestFunction(); };' });
      expect(scriptFailure.result.isError ?? false).toBe(false);
      expect(scriptFailure.result.structuredContent.success).toBe(false);
      const spans = exporter.getFinishedSpans().filter((span) => span.attributes['lobu.tool_name']);
      expect(spans).toHaveLength(6);
      expect(spans.map((span) => span.parentSpanContext?.spanId)).toEqual(parents);
      expect(spans.map((span) => span.attributes['lobu.org_id'])).toEqual([first.id, second.id, undefined, undefined, first.id, undefined]);
      expect(spans.map((span) => span.attributes['user.id'])).toEqual(Array(6).fill(auth.userId));
      expect(spans.map((span) => span.status.code)).toEqual([
        SpanStatusCode.OK, SpanStatusCode.OK, SpanStatusCode.ERROR,
        SpanStatusCode.ERROR, SpanStatusCode.ERROR, SpanStatusCode.ERROR,
      ]);
      // Failures are recorded as grouped, typed errors. Only the tool's own
      // message text is kept, parameterized; argument values never reach a span.
      expect(spans.map((span) => [span.attributes['exception.type'], span.attributes['error.kind'], span.attributes['error.code']])).toEqual([
        [undefined, undefined, undefined], [undefined, undefined, undefined],
        ['ToolUserError', 'user', 'PERMISSION'], ['ToolUserError', 'user', 'VALIDATION'],
        ['ToolResultError', 'user', 'VALIDATION'], ['ScriptError', 'user', 'VALIDATION'],
      ]);
      expect(JSON.stringify(spans.map((span) => ({ name: span.name, attributes: span.attributes, events: span.events, status: span.status })))).not.toMatch(/private|SELECT|throw new Error/);

      // Exercise the production wrapper too: the shared helper above mounts the
      // bare app. A cached MCP server must use each HTTP request's active span.
      const { buildWrapperApp } = await import('../../../server-lifecycle');
      const wrapper = buildWrapperApp({
        ENVIRONMENT: 'test', DATABASE_URL: process.env.DATABASE_URL,
        JWT_SECRET: 'test-jwt-secret-for-testing-only', BETTER_AUTH_SECRET: 'test-auth-secret-for-testing-only',
        RATE_LIMIT_ENABLED: 'false',
      } as Env, null, app);
      const sessionId = await ensureMcpSession({ token: token.token });
      const cases = [
        { traceId: '33333333333333333333333333333333', parentId: '4444444444444444', org: first, value: 9 },
        { traceId: '55555555555555555555555555555555', parentId: '6666666666666666', org: second, value: 10 },
      ];
      const responses = await Promise.all(cases.map((item, index) => wrapper.request('/mcp', {
        method: 'POST', headers: {
          'content-type': 'application/json', accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token.token}`, 'mcp-session-id': sessionId,
          'mcp-protocol-version': MCP_PROTOCOL_VERSION, traceparent: `00-${item.traceId}-${item.parentId}-01`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: index + 10, method: 'tools/call', params: {
          name: 'query_sql', arguments: { workspace: item.org.slug, sql: `SELECT ${item.value} AS value` },
        } }),
      })));
      for (const [index, item] of cases.entries()) {
        expect(responses[index]!.status).toBe(200);
        expect((await responses[index]!.json()).result.structuredContent.rows).toEqual([{ value: item.value }]);
        const current = exporter.getFinishedSpans().filter((span) => span.spanContext().traceId === item.traceId);
        const request = current.find((span) => span.kind === SpanKind.SERVER)!;
        const tool = current.find((span) => span.attributes['lobu.tool_name'] === 'query_sql')!;
        expect(request.parentSpanContext?.spanId).toBe(item.parentId);
        expect(request.attributes['user.id']).toBe(auth.userId);
        expect(request.attributes['lobu.org_id']).toBeUndefined();
        expect(tool.parentSpanContext?.spanId).toBe(request.spanContext().spanId);
        expect(tool.attributes['lobu.org_id']).toBe(item.org.id);
      }

      // A caller that disconnected mid-read is not a failure of anyone's.
      exporter.reset();
      const cancelled = new AbortController();
      cancelled.abort();
      const abandoned = await executeTool('query_sql', { workspace: first.slug, sql: 'SELECT 11 AS value' }, {} as Env, { ...auth, mcpConversationId: 'abandoned-read' }, cancelled.signal);
      expect(abandoned).toHaveProperty('error');
      const [abandonedSpan] = exporter.getFinishedSpans().filter((span) => span.attributes['lobu.tool_name'] === 'query_sql');
      expect(abandonedSpan?.status.code).toBe(SpanStatusCode.UNSET);
      expect(abandonedSpan?.attributes['exception.type']).toBeUndefined();
      // A write never receives the caller's signal and finishes after it
      // leaves, so its own failure is still a failure.
      exporter.reset();
      await expect(executeTool('save_memory', { content: 'private-abandoned-write' }, {} as Env,
        { ...auth, mcpConversationId: 'abandoned-write' }, cancelled.signal)).rejects.toThrow();
      const [writeSpan] = exporter.getFinishedSpans().filter((span) => span.attributes['lobu.tool_name'] === 'save_memory');
      expect(writeSpan?.status.code).toBe(SpanStatusCode.ERROR);
      expect(writeSpan?.attributes['exception.type']).toBe('ToolUserError');
      // A retired argument name is evidence of a client on an old published schema.
      exporter.reset();
      const legacy = await tracedCall('query_sql', { org_slug: first.slug, sql: 'SELECT 12 AS value' });
      expect(legacy.result.structuredContent.rows).toEqual([{ value: 12 }]);
      const [legacySpan] = exporter.getFinishedSpans().filter((span) => span.attributes['lobu.tool_name'] === 'query_sql');
      expect(legacySpan?.attributes['lobu.retired_args']).toEqual(['org_slug']);
      // A null retired name is still a client on the old schema.
      exporter.reset();
      const nullLegacy = await tracedCall('query_sql', { org_slug: null, workspace: first.slug, sql: 'SELECT 13 AS value' });
      expect(nullLegacy.result.structuredContent.rows).toEqual([{ value: 13 }]);
      const [nullLegacySpan] = exporter.getFinishedSpans().filter((span) => span.attributes['lobu.tool_name'] === 'query_sql');
      expect(nullLegacySpan?.attributes['lobu.retired_args']).toEqual(['org_slug']);
      // A null current name alone is omission on MCP: the bound workspace, and no retired name.
      exporter.reset();
      const scopedToken = await createTestAccessToken(auth.userId!, first.id, auth.clientId!, {
        resource: `http://localhost/mcp/${first.slug}`, grantedOrganizationIds: [first.id], scope: 'mcp:read mcp:write',
      });
      const nullCurrent = await mcpRequest('tools/call', { name: 'query_sql', arguments: { workspace: null, sql: 'SELECT 14 AS value' } }, { token: scopedToken.token, orgSlug: first.slug });
      expect(nullCurrent.result.structuredContent?.rows, JSON.stringify(nullCurrent.result)).toEqual([{ value: 14 }]);
      const [nullCurrentSpan] = exporter.getFinishedSpans().filter((span) => span.attributes['lobu.tool_name'] === 'query_sql');
      expect(nullCurrentSpan).toBeDefined();
      expect(nullCurrentSpan!.attributes['lobu.retired_args']).toBeUndefined();
      // A resolved view pin is trace and audit identity even when the call is then refused.
      exporter.reset();
      const pinnedRefusal = await mcpRequest('tools/call', {
        name: 'save_memory', arguments: { workspace: second.slug, semantic_type: 'note', content: 'Synthetic pinned refusal note' },
        _meta: { 'lobu/view-workspace': first.slug },
      }, { token: token.token });
      expect(pinnedRefusal.result.isError, JSON.stringify(pinnedRefusal.result)).toBe(true);
      const [pinnedSpan] = exporter.getFinishedSpans().filter((span) => span.attributes['lobu.tool_name'] === 'save_memory');
      expect(pinnedSpan?.attributes['lobu.org_id']).toBe(first.id);
      const [pinnedAudit] = await getDb()`SELECT organization_id, payload_data->>'success' AS success FROM events WHERE client_id=${auth.clientId} AND origin_type='tool_invocation' AND payload_data->>'tool_name'='save_memory' ORDER BY id DESC LIMIT 1`;
      expect(pinnedAudit).toEqual({ organization_id: first.id, success: 'false' });
    } finally {
      await shutdownTracing();
    }
  });

  it('discovers SDK methods and runs account methods with no implicit workspace', async () => {
    const docs = await call('search_sdk', { query: 'organizations.list' });
    expect(docs.results.length).toBeGreaterThan(0);
    const result = await call('query_sdk', { script: 'export default async (ctx, client) => ({ current: await client.organizations.current(), count: (await client.organizations.list()).length, workspace: ctx.organization_id });' });
    expect(result.success, JSON.stringify(result.error)).toBe(true);
    expect(result).toMatchObject({ success: true, return_value: { current: null, count: 2, workspace: null } });
    const title = await call('run_sdk', { script: 'export default async (ctx, client) => client.conversations.setTitle({ title: "Account activity" });' });
    expect(title).toMatchObject({ success: true, return_value: { title: 'Account activity' } });
    const [activity] = await getDb()`SELECT title FROM mcp_client_conversations WHERE user_id=${auth.userId} AND conversation_id='account-conversation'`;
    expect(activity).toMatchObject({ title: 'Account activity' });
    expect(await getDb()`SELECT 1 FROM mcp_client_conversation_workspaces WHERE user_id=${auth.userId} AND conversation_id='account-conversation'`).toHaveLength(0);
    const [audit] = await getDb()`SELECT organization_id, created_by FROM events WHERE client_id=${auth.clientId} AND payload_data->>'tool_name'='run_sdk' ORDER BY id DESC LIMIT 1`;
    expect(audit).toMatchObject({ organization_id: null, created_by: auth.userId });
  });

  it.each(['query_sdk', 'run_sdk'])('counts a failed %s script once in its conversation and workspace', async (tool) => {
    const conversationId = `account-failed-${tool}`;
    const ctx = { ...auth, mcpConversationId: conversationId };
    const script = (body: string) => `export default async (_ctx, client) => {
      await (await client.org('${first.slug}')).query("SELECT 1 AS ok");
      ${body}
    };`;
    // A successful script may return arbitrary data, including a failure it handled.
    const handled = await call(tool, { script: script('return { success: false };') }, ctx);
    expect(handled).toMatchObject({ success: true, return_value: { success: false } });
    const failed = await call(tool, { script: script('throw new Error("script stopped");') }, ctx);
    expect(failed).toMatchObject({ success: false });

    const [conversation] = await getDb()`
      SELECT call_count::int, failed_count::int FROM mcp_client_conversations
      WHERE user_id=${auth.userId} AND client_identity=${auth.clientId} AND conversation_id=${conversationId}
    `;
    expect(conversation).toMatchObject({ call_count: 2, failed_count: 1 });
    const activity = await getDb()`
      SELECT payload_data->>'success' AS success FROM events
      WHERE organization_id=${first.id} AND metadata->>'mcp_conversation_id'=${conversationId}
        AND metadata->>'event_type'='tool_invocation.workspace_activity'
      ORDER BY id
    `;
    expect(activity.map(row => row.success)).toEqual(['true', 'false']);
  });

  it('requires explicit SDK targets and composes two authorized workspaces', async () => {
    const missing = await call('query_sdk', { script: 'export default async (ctx, client) => client.entities.list({});' });
    expect(missing.success).toBe(false);
    expect(missing.error.message).toMatch(/client\.org/);
    expect(missing.error.message).toContain(first.slug);
    expect(missing.error.message).toContain(second.slug);
    const selected = await call('query_sdk', { script: `export default async (ctx, client) => { const a = await client.org('${first.slug}'); const b = await client.org('${second.slug}'); return [(await a.organizations.current()).id, (await b.organizations.current()).id]; };` });
    expect(selected.success, JSON.stringify(selected.error)).toBe(true);
    expect(selected).toMatchObject({ success: true, return_value: [first.id, second.id] });
    const denied = await call('query_sdk', { script: `export default async (ctx, client) => (await client.org('${second.slug}')).organizations.current();` }, { ...auth, grantedOrganizationIds: [first.id] });
    expect(denied.success).toBe(false);
  });

  it('searches grants even without an anchor and refuses untargeted writes/SQL', async () => {
    const result = await call('search_memory', { query: 'account dispatch probe' });
    expect(result.coverage?.scope).toBe('all_granted');
    // A search with nothing to search for is the caller's mistake in every
    // workspace, not a fan-out where each shard fails and the merge says 503.
    await expect(call('search_memory', {})).rejects.toMatchObject({ httpStatus: 400 });
    for (const [name, args] of [['save_memory', { content: 'No target' }], ['query_sql', { sql: 'SELECT 1' }]] as const) {
      const error = await call(name, args).then(() => null, (e) => e);
      expect(error?.message, name).toMatch(/`workspace`/);
      expect(error?.message, name).toContain(first.slug);
      expect(error?.message, name).toContain(second.slug);
    }
  });

  it('runs untargeted calls in the sole live granted workspace and keeps every other workspace explicit', async () => {
    const sole = { ...auth, grantedOrganizationIds: [first.id] };
    const saved = await call('save_memory', { semantic_type: 'note', content: 'Sole grant memory', title: 'Sole grant note' }, sole);
    const [event] = await getDb()`SELECT organization_id FROM events WHERE id=${saved.id}`;
    expect(event.organization_id).toBe(first.id);
    const elsewhere = await call('save_memory', { workspace: second.slug, semantic_type: 'note', content: 'Other workspace memory', title: 'Other note' });
    const visible = `SELECT id FROM events WHERE id IN (${saved.id}, ${elsewhere.id})`;
    const queried = await call('query_sql', { sql: visible }, sole);
    expect(queried.rows.map((row: { id: unknown }) => String(row.id))).toEqual([String(saved.id)]);
    const sdk = await call('query_sdk', { script: `export default async (ctx, client) => ({ rows: await client.query('${visible}'), entities: Array.isArray((await client.entities.list({ limit: 1 })).entities) });` }, sole);
    expect(sdk.success, JSON.stringify(sdk.error)).toBe(true);
    expect(sdk.return_value.rows.map((row: { id: unknown }) => String(row.id))).toEqual([String(saved.id)]);
    expect(sdk.return_value.entities).toBe(true);
    // The caller belongs to `second`, but this grant does not name it.
    const ungranted = await call('query_sdk', { script: `export default async (ctx, client) => (await client.org('${second.slug}')).organizations.current();` }, sole);
    expect(ungranted.success).toBe(false);
    await expect(call('query_sql', { workspace: second.slug, sql: 'SELECT 1' }, sole)).rejects.toMatchObject({ httpStatus: 403 });

    // The grant is read live: a granted workspace the caller has since left
    // does not count, so the one that remains is the sole grant, and none
    // remaining is the selection error again.
    const left = await createTestOrganization({ slug: 'account-dispatch-left' });
    await addUserToOrganization(auth.userId!, left.id, 'owner');
    await getDb()`DELETE FROM "member" WHERE "organizationId"=${left.id} AND "userId"=${auth.userId}`;
    const remaining = await call('query_sql', { sql: visible }, { ...auth, grantedOrganizationIds: [left.id, first.id] });
    expect(remaining.rows.map((row: { id: unknown }) => String(row.id))).toEqual([String(saved.id)]);
    const revoked = { ...auth, grantedOrganizationIds: [left.id] };
    const unbound = await call('query_sdk', { script: 'export default async (ctx, client) => client.entities.list({ limit: 1 });' }, revoked);
    expect(unbound.success).toBe(false);
    expect(unbound.error.code).toBe('VALIDATION');
    expect(unbound.error.message).not.toContain(left.slug);
    await expect(call('save_memory', { content: 'Revoked grant memory' }, revoked)).rejects.toMatchObject({ httpStatus: 400 });
    const [leaked] = await getDb()`SELECT count(*)::int AS n FROM events WHERE organization_id=${left.id}`;
    expect(leaked.n).toBe(0);
  });
  it('targets direct saves and SQL with the selected workspace role and audit target', async () => {
    const saved = await call('save_memory', { workspace: second.slug, semantic_type: 'note', content: 'Explicit account memory', title: 'Targeted note' });
    expect(saved.id).toBeDefined();
    const [event] = await getDb()`SELECT organization_id FROM events WHERE id=${saved.id}`;
    expect(event.organization_id).toBe(second.id);
    const queried = await call('query_sql', { workspace: second.slug, sql: 'SELECT 7 AS value' });
    expect(queried.rows).toEqual([{ value: 7 }]);
    const [audit] = await getDb()`SELECT organization_id FROM events WHERE client_id=${auth.clientId} AND payload_data->>'tool_name'='query_sql' ORDER BY id DESC LIMIT 1`;
    expect(audit.organization_id).toBe(second.id);
    // The caller is a member of `second` — the grant just excludes it — so the
    // denial names the workspace with a re-consent hint (visible only to
    // members), not the indistinguishable answer for unknown targets.
    const hinted = await call('save_memory', { workspace: second.slug, content: 'Denied target' }, { ...auth, grantedOrganizationIds: [first.id] }).catch((e) => e);
    expect(String(hinted.message)).toContain(second.slug);
    expect(String(hinted.message)).toContain('Reconnect');
  });

  it('re-resolves the sole grant for every root SDK call and keeps account methods account-level', async () => {
    const org = await createTestOrganization({ slug: 'account-dispatch-sole-live' });
    const user = await createTestUser({});
    await addUserToOrganization(user.id, org.id, 'owner');
    const sole = { ...auth, userId: user.id, grantedOrganizationIds: [org.id], mcpConversationId: 'sole-live-conversation' };

    // Account methods stay on the account: no workspace selected, no activity.
    const account = await call('run_sdk', { script: 'export default async (ctx, client) => { await client.conversations.setTitle({ title: "Sole account" }); return { current: await client.organizations.current(), count: (await client.organizations.list()).length }; };' }, sole);
    expect(account).toMatchObject({ success: true, return_value: { current: null } });
    expect(await getDb()`SELECT 1 FROM events WHERE organization_id=${org.id}`).toHaveLength(0);

    // A workspace method on the root client records activity where it ran.
    const workspaceCall = await call('query_sdk', { script: 'export default async (ctx, client) => client.query("SELECT 1 AS ok");' }, sole);
    expect(workspaceCall).toMatchObject({ success: true, return_value: [{ ok: 1 }] });
    const [activity] = await getDb()`SELECT payload_data FROM events WHERE organization_id=${org.id} AND metadata->>'event_type'='tool_invocation.workspace_activity' ORDER BY id DESC LIMIT 1`;
    expect(activity?.payload_data.sdk_methods).toEqual(['query']);

    // Runs `probe`, then an account-level organizations.list step where the
    // test lands `change`, then `probe` again and a plain member read. The
    // script's own step orders the change, not timing or read counts.
    const afterChange = async (probe: string, change: () => Promise<unknown>) => {
      const listGrant = workspaceGrants.listLiveGrantedMemberWorkspaces;
      const hook = vi.spyOn(workspaceGrants, 'listLiveGrantedMemberWorkspaces').mockImplementation(async (args) => {
        await change();
        return listGrant(args);
      });
      try {
        const run = await call('run_sdk', { script: `export default async (ctx, client) => {
          const ok = async (sql) => { try { await client.query(sql); return true; } catch { return false; } };
          if (!(await ok(${JSON.stringify(probe)}))) throw new Error('probe failed before the change');
          await client.organizations.list();
          return { probe: await ok(${JSON.stringify(probe)}), memberRead: await ok('SELECT 1 AS ok') };
        };` }, sole);
        expect(run.success, JSON.stringify(run.error)).toBe(true);
        return run.return_value;
      } finally { hook.mockRestore(); }
    };
    // An owner downgraded mid-script loses admin-only reads on the next call
    // but keeps member reads.
    expect(await afterChange('SELECT count(*) AS n FROM oauth_tokens',
      () => getDb()`UPDATE "member" SET role='member' WHERE "organizationId"=${org.id} AND "userId"=${user.id}`))
      .toEqual({ probe: false, memberRead: true });
    // A membership removed mid-script leaves no workspace to default to.
    expect(await afterChange('SELECT 1 AS ok',
      () => getDb()`DELETE FROM "member" WHERE "organizationId"=${org.id} AND "userId"=${user.id}`))
      .toEqual({ probe: false, memberRead: false });
  });

  it('runs flat workspace tools on bare /mcp in a sole live grant only', async () => {
    const single = await createTestAccessToken(auth.userId!, null, auth.clientId!, {
      grantedOrganizationIds: [first.id], scope: 'mcp:read mcp:write',
    });
    const several = await createTestAccessToken(auth.userId!, null, auth.clientId!, {
      grantedOrganizationIds: [first.id, second.id], scope: 'mcp:read mcp:write',
    });
    const listed = await mcpRequest('tools/call', { name: 'list_metrics', arguments: {} }, { token: single.token });
    expect(listed.result.isError ?? false, JSON.stringify(listed.result)).toBe(false);
    // The saved-memory card carries the role in the workspace the call ran in.
    const saved = await mcpRequest('tools/call', { name: 'save_memory', arguments: { semantic_type: 'note', content: 'Sole grant card note', title: 'Sole card' } }, { token: single.token });
    expect(saved.result.isError ?? false, JSON.stringify(saved.result)).toBe(false);
    expect(saved.result._meta?.['lobu/member-role']).toBe('owner');
    // The advertised schema leaves semantic_type optional: an untyped save is a
    // note, an explicit kind is kept, and an unknown explicit kind still fails.
    const saveAs = (args: Record<string, unknown>) =>
      mcpRequest('tools/call', { name: 'save_memory', arguments: { content: 'Synthetic sole grant fact', ...args } }, { token: single.token });
    const untyped = await saveAs({ title: 'Synthetic untyped fact' });
    expect(untyped.result.isError ?? false, JSON.stringify(untyped.result)).toBe(false);
    const typed = await saveAs({ semantic_type: 'summary', title: 'Synthetic summary fact' });
    expect(typed.result.isError ?? false, JSON.stringify(typed.result)).toBe(false);
    const unknown = await saveAs({ semantic_type: 'synthetic-unknown-kind', title: 'Synthetic unknown kind fact' });
    expect(unknown.result.isError).toBe(true);
    const stored = await getDb()`
      SELECT title, semantic_type FROM events
      WHERE organization_id=${first.id}
        AND title IN ('Synthetic untyped fact', 'Synthetic summary fact', 'Synthetic unknown kind fact')
      ORDER BY title`;
    expect(stored.map((row) => [row.title, row.semantic_type])).toEqual([
      ['Synthetic summary fact', 'summary'],
      ['Synthetic untyped fact', 'note'],
    ]);
    // Views stay explicit: an untargeted view action is refused before it acts.
    const [before] = await getDb()`SELECT count(*)::int AS n FROM events WHERE organization_id=${first.id}`;
    // A defaulted call would reach the view lookup (404 for this key); the
    // untargeted one stops at workspace selection (400).
    await expect(call('invoke_view_action', { view: 'sole-grant-view', action: 'approve', interaction_id: 'sole-grant-interaction' },
      { ...auth, grantedOrganizationIds: [first.id] })).rejects.toMatchObject({ httpStatus: 400 });
    const [after] = await getDb()`SELECT count(*)::int AS n FROM events WHERE organization_id=${first.id}`;
    expect(after.n).toBe(before.n);
    // A failing membership reader keeps selectors required on an existing
    // session instead of failing the listing.
    const failure = new Error('synthetic membership read failure');
    const readers = [
      vi.spyOn(workspaceGrants, 'listLiveGrantMemberships').mockRejectedValue(failure),
      vi.spyOn(workspaceGrants, 'listLiveGrantedMemberWorkspaces').mockRejectedValue(failure),
    ];
    try {
      const fallback = await mcpRequest('tools/list', {}, { token: single.token });
      const saveMemory = fallback.result.tools.find((tool: any) => tool.name === 'save_memory');
      expect(saveMemory.inputSchema.required).toContain('workspace');
    } finally { for (const reader of readers) reader.mockRestore(); }
    const refused = await mcpRequest('tools/call', { name: 'list_metrics', arguments: {} }, { token: several.token });
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toContain(first.slug);
    expect(refused.result.content[0].text).toContain(second.slug);
  });

  it('advertises workspace targets only when no bound or sole live grant exists and returns actionable errors', async ({ onTestFinished }) => {
    onTestFinished(() => { vi.unstubAllEnvs(); });
    vi.stubEnv('LOBU_ISSUE_INBOX', 'synthetic-support/issue.report');
    const user = await createTestUser({});
    await addUserToOrganization(user.id, first.id, 'owner');
    await addUserToOrganization(user.id, second.id, 'member');
    const token = await createTestAccessToken(user.id, null, auth.clientId!, {
      grantedOrganizationIds: [first.id, second.id], scope: 'mcp:read mcp:write',
    });
    const singleton = await createTestAccessToken(user.id, null, auth.clientId!, {
      grantedOrganizationIds: [first.id], scope: 'mcp:read mcp:write',
    });
    const checkSelectors = async (bearer: string, required: boolean, orgSlug?: string) => {
      const listed = await mcpRequest('tools/list', {}, { token: bearer, orgSlug });
      for (const [name, field] of [['save_memory', 'workspace'], ['query_sql', 'workspace'], ['get_approval', 'workspace'], ['send_feedback', 'workspace']]) {
        const tool = listed.result.tools.find((item: any) => item.name === name);
        expect(tool, name).toBeDefined();
        // A required key absent from `properties` is an invalid schema hosts reject.
        expect(tool.inputSchema.properties?.[field!], name).toBeDefined();
        expect(tool.inputSchema.required?.includes(field) ?? false, name).toBe(required);
      }
    };
    await checkSelectors(token.token, true);
    await checkSelectors(token.token, false, first.slug);
    await checkSelectors(singleton.token, false);
    await checkSelectors(token.token, true);
    const failed = await mcpRequest('tools/call', {
      name: 'save_memory', arguments: { content: 'Synthetic untargeted note', semantic_type: 'note' },
    }, { token: token.token });
    expect(failed.result.isError).toBe(true);
    expect(failed.result.content[0].text).toMatch(/`workspace`/);
    expect(failed.result.structuredContent.error).toMatchObject({
      code: 'VALIDATION', retryable: false, call_id: expect.any(String),
    });
    // An ungranted target is a denial, not malformed input: it must carry the
    // same correlated taxonomy rather than the SDK's untranslated typed error.
    const denied = await mcpRequest('tools/call', {
      name: 'save_memory',
      arguments: { workspace: 'unavailable-synthetic-workspace', content: 'Synthetic untargeted note', semantic_type: 'note' },
    }, { token: token.token });
    expect(denied.result.isError).toBe(true);
    expect(denied.result.structuredContent.error).toMatchObject({
      code: 'PERMISSION', retryable: false, call_id: expect.any(String),
    });
    // Reuse the session while live memberships change, without changing the
    // token's two-workspace snapshot or caching the initial requirements.
    await getDb()`DELETE FROM "member" WHERE "organizationId"=${second.id} AND "userId"=${user.id}`;
    await checkSelectors(token.token, false);
    await getDb()`DELETE FROM "member" WHERE "organizationId"=${first.id} AND "userId"=${user.id}`;
    await checkSelectors(token.token, true);
  });

  it('accepts the workspace names published ChatGPT schemas still send without advertising them', async () => {
    const token = await createTestAccessToken(auth.userId!, null, auth.clientId!, {
      grantedOrganizationIds: [first.id, second.id], scope: 'mcp:read mcp:write',
    });
    const listed = await mcpRequest('tools/list', {}, { token: token.token });
    for (const name of ['save_memory', 'query_sql', 'get_approval', 'open_view', 'search_memory']) {
      const properties = listed.result.tools.find((item: any) => item.name === name)?.inputSchema.properties ?? {};
      expect(Object.keys(properties), name).toContain('workspace');
      expect(properties.org_slug, name).toBeUndefined();
      expect(properties.organization, name).toBeUndefined();
    }
    const runSdk = listed.result.tools.find((item: any) => item.name === 'run_sdk');
    expect(Object.keys(runSdk.inputSchema.properties)).toContain('file_workspace');
    expect(runSdk.inputSchema.properties.file_organization).toBeUndefined();

    const bare = (name: string, args: Record<string, unknown>) => mcpRequest('tools/call', { name, arguments: args }, { token: token.token });
    const ok = (response: any, label: string) => {
      expect(response.result?.isError ?? false, `${label} ${JSON.stringify(response)}`).toBe(false);
      return response.result.structuredContent;
    };
    const saved = ok(await bare('save_memory', { org_slug: second.slug, semantic_type: 'note', content: 'Synthetic legacy target note' }), 'save_memory');
    const [event] = await getDb()`SELECT organization_id FROM events WHERE id=${saved.id}`;
    expect(event.organization_id).toBe(second.id);
    const sql = `SELECT id FROM events WHERE id = ${saved.id}`;
    const legacyRows = ok(await bare('query_sql', { org_slug: second.slug, sql }), 'query_sql').rows;
    expect(legacyRows).toHaveLength(1);
    expect(legacyRows).toEqual(ok(await bare('query_sql', { workspace: second.slug, sql }), 'query_sql').rows);
    expect(ok(await bare('query_sql', { org_slug: first.slug, sql }), 'query_sql').rows).toEqual([]);
    const nullCurrent = ok(await bare('save_memory', { org_slug: second.slug, workspace: null, semantic_type: 'note', content: 'Synthetic null current target note' }), 'save_memory');
    const [nullCurrentEvent] = await getDb()`SELECT organization_id FROM events WHERE id=${nullCurrent.id}`;
    expect(nullCurrentEvent.organization_id).toBe(second.id);
    const { runId } = await proposeEntityCreate({
      organizationId: second.id, userId: null, memberRole: null, agentId: 'account-dispatch-agent', isAuthenticated: true,
      clientId: null, scopes: ['mcp:read', 'mcp:write'], tokenType: 'oauth', scopedToOrg: true, allowCrossOrg: false,
    } as unknown as ToolContext, {
      entity_data: { entity_type: '$member', name: 'Synthetic invitee', organization_id: second.id, created_by: auth.userId!, metadata: { email: 'legacy-invitee@example.test', role: 'member' } },
      proposal: { entity_type: '$member', name: 'Synthetic invitee' },
      attribution: 'agent',
    });
    const approval = ok(await bare('get_approval', { run_id: runId, organization: second.slug }), 'get_approval');
    const review = new URL(approval.actions.find((action: { href?: string }) => action.href).href);
    expect([review.pathname.split('/')[1], review.searchParams.get('run_ids')]).toEqual([second.slug, String(runId)]);
    expect(approval).toEqual(ok(await bare('get_approval', { run_id: runId, workspace: second.slug }), 'get_approval'));
    const picker = ok(await bare('open_view', { organization: second.slug }), 'open_view');
    expect(picker.picker.organization).toBe(second.slug);
    expect(picker).toEqual(ok(await bare('open_view', { workspace: second.slug }), 'open_view'));

    const directory = await mkdtemp(join(tmpdir(), 'lobu-account-dispatch-files-'));
    const store = new ArtifactStore(directory);
    const services = vi.spyOn(gateway, 'getLobuCoreServices').mockReturnValue({ getArtifactStore: () => store } as any);
    const download = vi.spyOn(egress, 'fetchPublicUrl').mockImplementation(async () => new Response('legacy-bytes', { headers: { 'content-type': 'text/plain' } }));
    try {
      const uploadedBinding = async (args: Record<string, unknown>) => {
        const result = await mcpToolsCall('run_sdk', {
          files: [{ download_url: 'https://files.example.test/legacy.txt', file_id: 'legacy-file-fixture', file_name: 'legacy.txt' }],
          script: 'export default async (ctx) => ctx.files.length;',
          ...args,
        }, { token: token.token });
        expect(result.success, JSON.stringify(result)).toBe(true);
        return (await store.inspect(inputArtifactId(result.files[0])!))?.binding;
      };
      const legacyBinding = await uploadedBinding({ file_organization: second.slug });
      expect(legacyBinding).toBeDefined();
      expect(legacyBinding).toBe(await uploadedBinding({ file_workspace: second.slug }));
      expect(legacyBinding).not.toBe(await uploadedBinding({ file_workspace: first.slug }));
    } finally {
      services.mockRestore();
      download.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }

    // Naming both with the same value is one target; different values are
    // refused before either target is resolved, and the refusal is audited.
    ok(await bare('save_memory', { org_slug: second.slug, workspace: second.slug, semantic_type: 'note', content: 'Synthetic agreeing target note' }), 'save_memory');
    const conflictingScript = `export default async (ctx, client) => (await client.org('${second.slug}')).knowledge.save({ content: 'Synthetic conflicting target note' });`;
    for (const [name, args] of [
      ['save_memory', { org_slug: first.slug, workspace: second.slug, semantic_type: 'note', content: 'Synthetic conflicting target note' }],
      ['save_memory', { org_slug: first.slug, workspace: 'unavailable-synthetic-workspace', semantic_type: 'note', content: 'Synthetic conflicting target note' }],
      ['query_sql', { org_slug: first.slug, workspace: second.slug, sql: 'SELECT 1' }],
      ['get_approval', { run_id: runId, organization: first.slug, workspace: second.slug }],
      ['open_view', { organization: first.slug, workspace: second.slug }],
      ['run_sdk', { script: conflictingScript, file_organization: first.slug, file_workspace: second.slug }],
    ] as const) {
      const [before] = await getDb()`SELECT count(*)::int AS n FROM events WHERE client_id=${auth.clientId} AND origin_type='tool_invocation' AND payload_data->>'tool_name'=${name}`;
      const failed = await bare(name, args);
      expect(failed.result?.isError, `${name} ${JSON.stringify(failed)}`).toBe(true);
      expect(failed.result.structuredContent.error, name).toMatchObject({ code: 'VALIDATION' });
      const audits = await getDb()`SELECT payload_data->>'success' AS success FROM events WHERE client_id=${auth.clientId} AND origin_type='tool_invocation' AND payload_data->>'tool_name'=${name} ORDER BY id DESC`;
      expect(audits, name).toHaveLength(before.n + 1);
      expect(audits[0].success, name).toBe('false');
    }
    // A view pin is resolved inside the audited dispatch: conflicting names
    // are refused before an unavailable pin, and a bad pin alone is audited too.
    const unavailablePin = { 'lobu/view-workspace': 'unavailable-synthetic-workspace' };
    const pinnedLegacy = await mcpRequest('tools/call', {
      name: 'save_memory', arguments: { org_slug: second.slug, semantic_type: 'note', content: 'Synthetic pinned legacy note' },
      _meta: { 'lobu/view-workspace': second.slug },
    }, { token: token.token });
    const [pinnedLegacyEvent] = await getDb()`SELECT organization_id FROM events WHERE id=${ok(pinnedLegacy, 'save_memory').id}`;
    expect(pinnedLegacyEvent.organization_id).toBe(second.id);
    for (const [args, code] of [
      [{ org_slug: first.slug, workspace: second.slug, semantic_type: 'note', content: 'Synthetic conflicting target note' }, 'VALIDATION'],
      [{ workspace: second.slug, semantic_type: 'note', content: 'Synthetic conflicting target note' }, 'PERMISSION'],
    ] as const) {
      const [before] = await getDb()`SELECT count(*)::int AS n FROM events WHERE client_id=${auth.clientId} AND origin_type='tool_invocation' AND payload_data->>'tool_name'='save_memory'`;
      const failed = await mcpRequest('tools/call', { name: 'save_memory', arguments: args, _meta: unavailablePin }, { token: token.token });
      expect(failed.result?.isError, JSON.stringify(failed)).toBe(true);
      expect(failed.result.structuredContent.error).toMatchObject({ code });
      const audits = await getDb()`SELECT payload_data->>'success' AS success FROM events WHERE client_id=${auth.clientId} AND origin_type='tool_invocation' AND payload_data->>'tool_name'='save_memory' ORDER BY id DESC`;
      expect(audits).toHaveLength(before.n + 1);
      expect(audits[0].success).toBe('false');
    }
    const [conflicting] = await getDb()`SELECT count(*)::int AS n FROM events WHERE payload_text = 'Synthetic conflicting target note'`;
    expect(conflicting.n).toBe(0);

    // The published contract is MCP's: REST keeps the renamed arguments only.
    const session = await createTestSession(auth.userId!);
    const restSql = (body: Record<string, unknown>) => post(`/api/${first.slug}/query_sql`, { cookie: session.cookieHeader, body });
    expect((await restSql({ sql: 'SELECT 1 AS value' })).status).toBe(200);
    expect((await restSql({ sql: 'SELECT 1 AS value', org_slug: first.slug })).status).toBe(400);
  });

  it('lets a retired explicit target win over a sole-grant default and refuses a conflicting pair', async () => {
    const sole = await createTestAccessToken(auth.userId!, null, auth.clientId!, {
      grantedOrganizationIds: [first.id], scope: 'mcp:read mcp:write',
    });
    const callSole = (name: string, args: Record<string, unknown>) =>
      mcpRequest('tools/call', { name, arguments: args }, { token: sole.token });
    // A retired name naming the sole workspace is that target.
    const saved = await callSole('save_memory', { org_slug: first.slug, semantic_type: 'note', content: 'Synthetic sole retired note' });
    expect(saved.result.isError ?? false, JSON.stringify(saved.result)).toBe(false);
    const [event] = await getDb()`SELECT organization_id FROM events WHERE id=${saved.result.structuredContent.id}`;
    expect(event.organization_id).toBe(first.id);
    // A retired name naming another workspace is a target too: it is refused
    // for this grant rather than defaulted into the sole workspace.
    const elsewhere = await callSole('save_memory', { org_slug: second.slug, semantic_type: 'note', content: 'Synthetic sole retired elsewhere note' });
    expect(elsewhere.result.isError).toBe(true);
    expect(elsewhere.result.structuredContent.error).toMatchObject({ code: 'PERMISSION' });
    // A retired and a current name that disagree are refused before either resolves.
    const conflicting = await callSole('save_memory', { org_slug: first.slug, workspace: second.slug, semantic_type: 'note', content: 'Synthetic sole retired elsewhere note' });
    expect(conflicting.result.isError).toBe(true);
    expect(conflicting.result.structuredContent.error).toMatchObject({ code: 'VALIDATION' });
    const [leaked] = await getDb()`SELECT count(*)::int AS n FROM events WHERE payload_text = 'Synthetic sole retired elsewhere note'`;
    expect(leaked.n).toBe(0);
  });

  it('accepts the bound workspace as an explicit target on scoped /mcp/<slug> and still refuses another', async () => {
    const token = await createTestAccessToken(auth.userId!, first.id, auth.clientId!, {
      resource: `http://localhost/mcp/${first.slug}`, grantedOrganizationIds: [first.id], scope: 'mcp:read mcp:write',
    });
    const scopedCall = (name: string, args: Record<string, unknown>) =>
      mcpRequest('tools/call', { name, arguments: args }, { token: token.token, orgSlug: first.slug });
    for (const target of [first.slug, first.id]) {
      const saved = await scopedCall('save_memory', { workspace: target, semantic_type: 'note', content: 'Synthetic scoped self-target note', title: 'Scoped self target' });
      expect(saved.result.isError ?? false, JSON.stringify(saved.result)).toBe(false);
      const [event] = await getDb()`SELECT organization_id FROM events WHERE id=${saved.result.structuredContent.id}`;
      expect(event.organization_id).toBe(first.id);
      const queried = await scopedCall('query_sql', { workspace: target, sql: 'SELECT 7 AS value' });
      expect(queried.result.isError ?? false, JSON.stringify(queried.result)).toBe(false);
      expect(queried.result.structuredContent.rows).toEqual([{ value: 7 }]);
      const searched = await scopedCall('search_memory', { workspace: target, query: 'scoped self target' });
      expect(searched.result.isError ?? false, JSON.stringify(searched.result)).toBe(false);
      // No such run: the lookup must reach the bound workspace, not stop at a cross-org denial.
      const approval = await scopedCall('get_approval', { run_id: 987654321, workspace: target });
      expect(approval.result.isError, JSON.stringify(approval.result)).toBe(true);
      expect(approval.result.content[0].text).toBe('Approval run 987654321 was not found');
    }
    // Both names sent as null behave like omitting them: the bound workspace.
    const omitted = await scopedCall('query_sql', { org_slug: null, workspace: null, sql: 'SELECT 7 AS value' });
    expect(omitted.result.isError ?? false, JSON.stringify(omitted.result)).toBe(false);
    expect(omitted.result.structuredContent.rows).toEqual([{ value: 7 }]);
    // Naming another workspace — even one the user belongs to — is still a switch.
    for (const name of ['save_memory', 'query_sql'] as const) {
      const denied = await scopedCall(name, name === 'save_memory'
        ? { workspace: second.slug, semantic_type: 'note', content: 'Synthetic scoped cross-target note' }
        : { workspace: second.slug, sql: 'SELECT 1' });
      expect(denied.result.isError, name).toBe(true);
      expect(denied.result.structuredContent.error, name).toMatchObject({ code: 'PERMISSION' });
    }
    const [leaked] = await getDb()`SELECT count(*)::int AS n FROM events WHERE organization_id=${second.id} AND payload_text LIKE 'Synthetic scoped cross-target%'`;
    expect(leaked.n).toBe(0);
  });

  it('audits early missing, invalid, and unauthorized targets privately without saving content', async () => {
    for (const args of [
      { content: 'Synthetic rejected note', semantic_type: 'note' },
      { workspace: '', content: 'Synthetic rejected note', semantic_type: 'note' },
      { workspace: 'unavailable-synthetic-workspace', content: 'Synthetic rejected note', semantic_type: 'note' },
    ]) {
      const [before] = await getDb()`SELECT count(*)::int AS n FROM events WHERE client_id=${auth.clientId} AND origin_type='tool_invocation'`;
      await expect(call('save_memory', args)).rejects.toThrow();
      const [after] = await getDb()`SELECT count(*)::int AS n FROM events WHERE client_id=${auth.clientId} AND origin_type='tool_invocation'`;
      expect(after.n).toBe(before.n + 1);
      const [audit] = await getDb()`SELECT organization_id, created_by, payload_data FROM events WHERE client_id=${auth.clientId} AND origin_type='tool_invocation' ORDER BY id DESC LIMIT 1`;
      expect(audit.organization_id).toBeNull();
      expect(audit.created_by).toBe(auth.userId);
      expect(audit.payload_data.success).toBe(false);
      expect(JSON.stringify(audit.payload_data)).not.toContain('Synthetic rejected note');
    }
  });

  it('opens actor history through the account HTTP route without inheriting a token workspace', async () => {
    await call('query_sdk', { script: 'export default async () => "Actor private history";' });
    const [event] = await getDb()`SELECT id FROM events WHERE client_id=${auth.clientId} AND created_by=${auth.userId} ORDER BY id DESC LIMIT 1`;
    const session = await createTestSession(auth.userId!);
    const accountToken = await createTestAccessToken(auth.userId!, null, auth.clientId!, {
      grantedOrganizationIds: [first.id, second.id], scope: 'mcp:read',
    });
    const boundToken = await createTestAccessToken(auth.userId!, first.id, auth.clientId!, {
      grantedOrganizationIds: [first.id], scope: 'mcp:read',
    });
    for (const credentials of [{ cookie: session.cookieHeader }, { token: accountToken.token }, { token: boundToken.token }]) {
      const response = await post('/api/me/read_knowledge', { ...credentials, body: { content_ids: [Number(event.id)] } });
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(body.content.map((item: { id: number }) => item.id)).toEqual([Number(event.id)]);
      expect(JSON.stringify(body)).toContain('Actor private history');
      const recent = await get('/api/me/clients/activity-scopes', credentials);
      expect(recent.status).toBe(200);
      expect((await recent.json()).scopes.some((row: { activityId: string }) => row.activityId === 'account-conversation')).toBe(true);
    }
    const stranger = await createTestUser({ email: 'account-reader-other@example.test' });
    await addUserToOrganization(stranger.id, first.id, 'owner');
    const strangerSession = await createTestSession(stranger.id);
    const denied = await post('/api/me/read_knowledge', { cookie: strangerSession.cookieHeader, body: { content_ids: [Number(event.id)] } });
    expect(denied.status).toBe(200);
    expect((await denied.json()).content).toEqual([]);
    const anonymous = await post('/api/me/read_knowledge', { body: { content_ids: [Number(event.id)] } });
    expect(anonymous.status).not.toBe(200);
    const profile = await createTestAccessToken(auth.userId!, null, auth.clientId!, { scope: 'profile:read' });
    expect((await get('/api/me/clients/activity-scopes', { token: profile.token })).status).toBe(403);
    expect((await post('/api/me/read_knowledge', { token: profile.token, body: { content_ids: [Number(event.id)] } })).status).not.toBe(200);
    const scoped = await createTestAccessToken(auth.userId!, first.id, auth.clientId!, {
      resource: `http://localhost/mcp/${first.slug}`, scope: 'mcp:read',
    });
    const replay = await post('/api/me/read_knowledge', { token: scoped.token, body: { content_ids: [Number(event.id)] } });
    expect(replay.status).toBe(401);
  });
  it('keeps shared-work method discovery visible when federated connectors fill the result limit', async () => {
    for (const workspace of [first, second]) {
      for (let index = 0; index < 4; index++) {
        await createTestConnectorDefinition({
          key: `synthetic.whats-next-${workspace.slug}-${index}`,
          name: 'WhatsNext Tasks Plate',
          organization_id: workspace.id,
        });
      }
    }
    const token = await createTestAccessToken(auth.userId!, null, auth.clientId!, {
      grantedOrganizationIds: [first.id, second.id], scope: 'mcp:read',
    });
    const discover = (query: string) => mcpToolsCall<any>('search_sdk', {
      query, mode: 'read', limit: 6,
    }, { token: token.token });
    const connectors = await discover('synthetic.whats-next');
    expect(connectors.results).toHaveLength(6);
    expect(connectors.results.every((entry: string) => entry.includes('synthetic.whats-next'))).toBe(true);
    for (const query of ['tasks', 'plate', 'what-next', 'what next']) {
      const result = await discover(query);
      expect(result.results.length).toBeLessThanOrEqual(6);
      for (const path of ['entities.list', 'automations.list', 'operations.listActivity']) {
        expect(result.results.some((entry: string) => entry.startsWith(`${path} —`)), query).toBe(true);
      }
    }
  });

});
