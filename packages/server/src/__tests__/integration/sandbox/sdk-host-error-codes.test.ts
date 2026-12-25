/**
 * A host failure caused by the caller's own input must reach the agent with a
 * typed code, not as an untyped ScriptError the run_sdk/query_sdk boundary
 * reports as INTERNAL. Each case drives the real tool through `executeTool`,
 * the same path an MCP client takes.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../../index';
import type { AuthContext } from '../../../tools/execute';
import { asReadTimeout } from '../../../utils/bounded-read';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestConnection,
  createTestConnectorDefinition,
  createTestOAuthClient,
  createTestOrganization,
  createTestUser,
  seedSystemEntityTypes,
} from '../../setup/test-fixtures';

const CONNECTOR_KEY = 'demo.sdk-host-error-codes';
// Runs well past the 5s statement cap, so Postgres stops it with 57014.
const SLOW_SQL = 'SELECT count(*) AS n FROM generate_series(1, 2000000000) AS g';

describe('SDK host user-input errors are typed', () => {
  let auth: AuthContext;
  let connectionId: number;
  let executeTool: typeof import('../../../tools/execute').executeTool;
  let closeDbSingleton: typeof import('../../../db/client').closeDbSingleton;

  beforeAll(async () => {
    // Load sdk_run ahead of the registry that imports it. A cycle between them
    // would leave run_sdk and query_sdk without a handler here.
    vi.resetModules();
    await import('../../../tools/sdk_run');
    ({ executeTool } = await import('../../../tools/execute'));
    ({ closeDbSingleton } = await import('../../../db/client'));
    const { initWorkspaceProvider } = await import('../../../workspace');
    await cleanupTestDatabase();
    await initWorkspaceProvider();
    await seedSystemEntityTypes();
    const org = await createTestOrganization({ name: 'SDK Host Error Codes' });
    const user = await createTestUser({ email: 'sdk-host-error-codes@test.example.com' });
    await addUserToOrganization(user.id, org.id, 'owner');
    const client = await createTestOAuthClient();
    auth = {
      organizationId: org.id,
      tokenOrganizationId: null,
      userId: user.id,
      memberRole: 'owner',
      agentId: null,
      requestedAgentId: null,
      isAuthenticated: true,
      clientId: client.client_id,
      tokenType: 'oauth',
      scopes: ['mcp:read', 'mcp:write', 'mcp:admin'],
      requestUrl: 'http://localhost/mcp',
      baseUrl: 'http://localhost',
      scopedToOrg: false,
      allowCrossOrg: true,
      grantedOrganizationIds: [org.id],
      directSearchFederation: false,
    };

    await createTestConnectorDefinition({
      key: CONNECTOR_KEY,
      name: 'SDK host error codes',
      organization_id: org.id,
    });
    const sql = getTestDb();
    await sql`
      UPDATE connector_definitions
      SET actions_schema = ${sql.json({
        echo: {
          name: 'Echo',
          kind: 'write',
          input_schema: {
            type: 'object',
            properties: { value: { type: 'string' } },
            required: ['value'],
          },
        },
      })}
      WHERE organization_id = ${org.id} AND key = ${CONNECTOR_KEY}
    `;
    const connection = await createTestConnection({
      organization_id: org.id,
      connector_key: CONNECTOR_KEY,
      created_by: user.id,
      visibility: 'org',
    });
    connectionId = connection.id;
  });

  afterAll(async () => {
    await closeDbSingleton?.();
  });

  const call = (tool: string, args: Record<string, unknown>) =>
    executeTool(tool, args, {} as Env, auth) as Promise<any>;
  const script = (body: string) => `export default async (ctx, client) => ${body};`;

  it.each([
    ['an unknown column', 'SELECT nope_column FROM events'],
    ['an unknown table', 'SELECT id FROM nope_table'],
  ])('reports client.query with %s as VALIDATION', async (_label, sql) => {
    const result = await call('query_sdk', { script: script(`client.query(${JSON.stringify(sql)})`) });
    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ name: 'ValidationError', code: 'VALIDATION', retryable: false });
  });

  it('reports a client.query statement timeout with the same code query_sql returns', async () => {
    const viaSql = await call('query_sql', { sql: SLOW_SQL });
    expect(viaSql.error_code).toBe('UPSTREAM_TIMEOUT');

    const viaSdk = await call('query_sdk', { script: script(`client.query(${JSON.stringify(SLOW_SQL)})`) });
    expect(viaSdk.success).toBe(false);
    expect(viaSdk.error).toMatchObject({ code: viaSql.error_code, retryable: true, message: viaSql.error });
  }, 30_000);

  /**
   * Run `call` while `events` is locked, then cancel the read it blocks on.
   * Postgres cancelling the statement raises the same 57014 its statement
   * timeout does, without waiting out the content read cap.
   */
  async function withCanceledEventsRead<T>(call: () => Promise<T>): Promise<T> {
    const db = getTestDb();
    const holder = await db.reserve();
    await holder`BEGIN`;
    await holder`LOCK TABLE events IN ACCESS EXCLUSIVE MODE`;
    const [{ pid }] = await holder<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    const pending = call();
    try {
      const deadline = Date.now() + 5000;
      for (;;) {
        // The call's own audit insert also waits on the lock and must finish.
        const blocked = await db<{ pid: number }[]>`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> ${pid}
            AND ltrim(query, E' \t\n') NOT ILIKE 'insert%'
        `;
        if (blocked.length > 0) {
          for (const row of blocked) await db`SELECT pg_cancel_backend(${row.pid})`;
          break;
        }
        if (Date.now() > deadline) throw new Error('No read blocked on the events lock');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally {
      await holder`ROLLBACK`;
      holder.release();
    }
    return pending;
  }

  it('reports a client.knowledge.read the database stopped as the retryable timeout query_sql returns', async () => {
    const guidance = (asReadTimeout(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })) as Error).message;
    const since = new Date(Date.now() - 90 * 86_400_000).toISOString();
    const read = `client.knowledge.read({ query: 'synthetic timeout probe', since: ${JSON.stringify(since)}, limit: 10 })`;
    // What a script that catches the failure reads off it.
    const caught = await withCanceledEventsRead(() => call('query_sdk', {
      script: script(`${read}.then(() => 'incorrect success', (error) => ({ name: error.name, message: error.message }))`),
    }));
    expect(caught.success, JSON.stringify(caught)).toBe(true);
    expect(caught.return_value).toEqual({ name: 'ToolUserError', message: guidance });

    // What the agent reads when the script lets it propagate.
    const uncaught = await withCanceledEventsRead(() => call('query_sdk', { script: script(read) }));
    expect(uncaught.success).toBe(false);
    expect(uncaught.error).toMatchObject({ code: 'UPSTREAM_TIMEOUT', retryable: true, message: guidance });

    // Member SQL stopped at its cap answers the same.
    const viaSql = await call('query_sql', { sql: SLOW_SQL });
    expect(viaSql).toMatchObject({ error_code: 'UPSTREAM_TIMEOUT', error: guidance });
  }, 30_000);

  it('reports a client.org() target outside the grant as PERMISSION', async () => {
    const result = await call('query_sdk', {
      script: script(`(await client.org('unavailable-synthetic-workspace')).organizations.current()`),
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ name: 'CrossOrgAccessDenied', code: 'PERMISSION', retryable: false });
  });

  it.each(['query_sdk', 'run_sdk'])('reports disabled cross-workspace access through %s as PERMISSION', async (tool) => {
    const result = await executeTool(tool, {
      script: script(`client.org('unavailable-synthetic-workspace')`),
    }, {} as Env, { ...auth, scopedToOrg: true, allowCrossOrg: false }) as any;
    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ name: 'CrossOrgAccessDenied', code: 'PERMISSION', retryable: false });
  });

  describe.each(['query_sdk', 'run_sdk'])('%s sandbox limits', (tool) => {
    it.each([
      ['OutputSizeExceeded', "'x'.repeat(4_200_000)"],
      ['QuotaExceeded', '(async () => { for (let i = 0; i < 201; i++) await client.organizations.current(); })()'],
      ['SleepLimitExceeded', 'ctx.sleep(30001)'],
      ['InvalidSleepDuration', 'ctx.sleep(-1)'],
    ])('reports %s as non-retryable VALIDATION', async (name, body) => {
      const result = await call(tool, { script: script(body) });
      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ name, code: 'VALIDATION', retryable: false });
    });
  });

  it.each(['query_sdk', 'run_sdk'])('returns ctx.fail through %s as a terminal validation failure', async (tool) => {
    const result = await call(tool, { script: script(`{ try { ctx.fail('Synthetic configuration required'); } catch {} return 'incorrect success'; }`) });
    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ name: 'ValidationError', message: 'Synthetic configuration required', code: 'VALIDATION', retryable: false });
  });

  it('reports invalid operation input as VALIDATION', async () => {
    const result = await call('run_sdk', {
      script: script(`client.operations.execute({ connection_id: ${connectionId}, operation_key: 'echo', input: {} })`),
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ name: 'ClientSdkActionError', code: 'VALIDATION', retryable: false });
    expect(result.error.message).toContain("Invalid input for operation 'echo'");
  });

  it('classifies a Postgres runtime error in client.query by SQLSTATE, like query_sql', async () => {
    const divideByZero = 'SELECT 1 / 0 AS n';
    const viaSql = await call('query_sql', { sql: divideByZero });
    expect(viaSql.error_code).toBe('VALIDATION');

    const viaSdk = await call('query_sdk', { script: script(`client.query(${JSON.stringify(divideByZero)})`) });
    expect(viaSdk.success).toBe(false);
    expect(viaSdk.error).toMatchObject({ code: viaSql.error_code, message: viaSql.error });
  });
});
