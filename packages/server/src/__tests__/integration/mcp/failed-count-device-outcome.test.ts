import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { upsertEntityApprovalPolicy } from '../../../authz/entity-policy';
import type { Env } from '../../../index';
import { reapStaleRuns } from '../../../scheduled/check-stalled-executions';
import { type AuthContext, executeTool } from '../../../tools/execute';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  createTestConnection,
  createTestConnectorDefinition,
  seedOwnerContext,
} from '../../setup/test-fixtures';

const CONNECTOR = 'demo.device.failedcount';
const WORKER = 'synthetic-failedcount-worker';
const CONVERSATION = 'failed-count-device-timeout';

/**
 * A device action that ends without a result reaches its MCP caller as
 * `{ action, run_id, status: 'timeout', error_message, next_action }` — an
 * `error_message`, never a top-level `error` string. The tool-invocation audit
 * records that call as failed; the conversation's failed_count used to record
 * it as a success, because it was decided by `isSoftErrorResult` alone.
 */
describe('a timed-out device action is a failed MCP call', () => {
  let authCtx: AuthContext;
  let connectionId: number;
  const savedEnv = new Map<string, string | undefined>();

  beforeAll(async () => {
    for (const key of ['RUNS_REAPER_STALE_AFTER_SECONDS', 'WORKER_API_TOKEN', 'LOBU_CLOUD_MODE']) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    process.env.RUNS_REAPER_STALE_AFTER_SECONDS = '120';
    await initWorkspaceProvider();
  });

  afterAll(async () => {
    await cleanupTestDatabase();
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  beforeEach(async () => {
    await cleanupTestDatabase();
    const seeded = await seedOwnerContext({ orgName: 'Failed Count Fixture' });
    authCtx = {
      organizationId: seeded.ctx.organizationId,
      tokenOrganizationId: seeded.ctx.organizationId,
      userId: seeded.ctx.userId,
      memberRole: 'owner',
      agentId: null,
      requestedAgentId: null,
      isAuthenticated: true,
      clientId: null,
      scopes: ['mcp:read', 'mcp:write', 'mcp:admin'],
      tokenType: 'pat',
      requestUrl: 'http://localhost/lobu/tools/test',
      baseUrl: 'http://localhost',
      scopedToOrg: false,
      allowCrossOrg: false,
      grantedOrganizationIds: null,
      directSearchFederation: false,
      mcpSessionId: `${CONVERSATION}-transport`,
      mcpConversationId: CONVERSATION,
    } as AuthContext;
    const sql = getTestDb();
    await createTestConnectorDefinition({
      key: CONNECTOR, name: 'Failed count fixture', organization_id: authCtx.organizationId!,
      auth_schema: { methods: [{ type: 'none' }] },
    });
    await sql`UPDATE connector_definitions SET actions_schema = ${sql.json({
      echo: { name: 'Echo', kind: 'write', input_schema: { type: 'object' } },
    })}, supports_execute = true WHERE organization_id = ${authCtx.organizationId} AND key = ${CONNECTOR}`;
    const [device] = await sql`
      INSERT INTO device_workers (user_id, worker_id, platform, app_version, capabilities, label, organization_id, last_seen_at)
      VALUES (${authCtx.userId}, ${WORKER}, 'macos', '0.1.0', '[]'::jsonb, 'Failed count device', ${authCtx.organizationId}, NOW())
      RETURNING id
    `;
    const connection = await createTestConnection({
      organization_id: authCtx.organizationId!, connector_key: CONNECTOR,
      created_by: authCtx.userId!, visibility: 'private',
    });
    connectionId = connection.id;
    await sql`UPDATE connections SET device_worker_id = ${String(device.id)}::uuid WHERE id = ${connectionId}`;
    await upsertEntityApprovalPolicy(authCtx.organizationId!, {
      resourceClass: 'connector_action', connectionId, effects: { execute: 'auto' },
    });
  });

  function run(key = 'synthetic-failedcount-request') {
    return executeTool(
      'manage_operations',
      { action: 'execute', connection_id: connectionId, operation_key: 'echo', input: {}, background: true, idempotency_key: key },
      {} as Env,
      authCtx
    ) as Promise<{ run_id: number; status: string; error_message?: string }>;
  }

  it('counts the timed-out call as failed and leaves the in-progress call a success', async () => {
    const queued = await run();
    expect(queued.status).toBe('in_progress');

    const sql = getTestDb();
    await sql`UPDATE runs SET expires_at = now() - interval '1 second' WHERE id = ${queued.run_id}`;
    await reapStaleRuns();

    const timedOut = await run();
    expect(timedOut).toMatchObject({ run_id: queued.run_id, status: 'timeout' });
    expect(timedOut).not.toHaveProperty('error');

    const [conversation] = await sql`
      SELECT call_count::int AS call_count, failed_count::int AS failed_count
      FROM mcp_client_conversations
      WHERE conversation_id = ${CONVERSATION}
    `;
    expect(conversation).toMatchObject({ call_count: 2, failed_count: 1 });
  });
});
