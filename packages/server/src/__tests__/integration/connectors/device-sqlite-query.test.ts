import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { DEVICE_MANIFESTS_BY_PLATFORM } from '@lobu/connector-worker/daemon/device-manifests';
import { executeDaemonBuiltin } from '../../../../../connector-worker/src/daemon/builtins';
import { upsertEntityApprovalPolicy } from '../../../authz/entity-policy';
import type { Env } from '../../../index';
import { sweepAbandonedDeviceQueryResults } from '../../../lib/device-query-result';
import { handleCreate, handleUpdate } from '../../../tools/admin/manage_connections/handlers/crud';
import { handleApprove } from '../../../tools/admin/manage_operations/handlers/approvals';
import { handleExecute } from '../../../tools/admin/manage_operations/handlers/execute';
import { handleGetRun, handleListRuns } from '../../../tools/admin/manage_operations/handlers/runs';
import { querySql } from '../../../tools/admin/query_sql';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import { createTestAgent, seedOwnerContext } from '../../setup/test-fixtures';
import { post } from '../../setup/test-helpers';

const db = getTestDb();
const env = {} as Env;
const worker = 'fixture-sqlite-device';
const marker = 'synthetic device row';
const manifest = DEVICE_MANIFESTS_BY_PLATFORM.headless.find((m) => m.key === 'sqlite.file');
if (!manifest) throw new Error('Missing shipped sqlite.file connector manifest');

function poll(capacity: number) {
  return post('/api/workers/poll', { body: {
    worker_id: worker,
    platform: 'headless',
    app_version: '99.0.0',
    capabilities: { 'sqlite.read': true },
    connector_manifests: [manifest],
    capacity_available: capacity,
  } });
}

describe('native SQLite connection and query_sql', () => {
  let dir: string;
  let fixturePath: string;

  beforeEach(async () => {
    await cleanupTestDatabase();
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'lobu-sqlite-query-test-')));
    fixturePath = join(dir, 'fixture.db');
    execFileSync(process.execPath, ['--input-type=commonjs', '-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('synthetic device row')");
      db.close();
    `, fixturePath]);
  });
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  async function bind() {
    const { org, user, ctx } = await seedOwnerContext();
    await db`UPDATE organization SET metadata = ${db.json({ personal_org_for_user_id: user.id })} WHERE id = ${org.id}`;
    const [device] = await db`
      INSERT INTO device_workers(user_id,worker_id,platform,app_version,capabilities,organization_id,last_seen_at)
      VALUES (${user.id}, ${worker}, 'headless', '99.0.0', '["sqlite.read"]'::jsonb, ${org.id}, now())
      RETURNING id
    `;
    expect((await poll(0)).status).toBe(200);
    expect(await db`SELECT id FROM connections WHERE organization_id = ${org.id} AND connector_key = 'sqlite.file'`).toHaveLength(0);
    const web = { ...ctx, tokenType: 'session' as const };
    const created = await handleCreate({
      action: 'create', connector_key: 'sqlite.file', display_name: 'SQLite fixture',
      slug: 'sqlite-fixture', config: { path: fixturePath }, device_worker_id: device.id,
    }, web);
    const [connection] = await db`SELECT id, visibility FROM connections WHERE organization_id = ${org.id} AND slug = 'sqlite-fixture'`;
    expect(connection, JSON.stringify(created)).toMatchObject({ visibility: 'private' });
    const agent = await createTestAgent({ organizationId: org.id, ownerUserId: user.id });
    const caller = { ...ctx, tokenType: 'oauth' as const, agentId: agent.agentId };
    return { org, web, caller, connectionId: Number(connection.id) };
  }

  async function completeNextRun(runId: number) {
    const response = await poll(1);
    const claim = await response.json();
    expect(claim).toMatchObject({ run_id: runId, action_key: 'query', config: { path: fixturePath } });
    const result = await executeDaemonBuiltin({
      connectorKey: claim.connector_key,
      actionKey: claim.action_key,
      config: claim.config,
      input: claim.action_input,
    });
    expect(result).toMatchObject({ ok: true, output: { rows: [[marker]] } });
    if (!result.ok) throw new Error(result.error);
    const completed = await post('/api/workers/complete-action', {
      body: { run_id: runId, worker_id: worker, status: 'success', action_output: result.output },
    });
    expect(completed.status).toBe(200);
  }

  it('keeps the bound path immutable and refuses synchronous Ask and Block', async () => {
    const { org, caller, web, connectionId } = await bind();
    const changed = await handleUpdate({ action: 'update', connection_id: connectionId, config: { path: '/other.db' } }, web);
    expect(changed.error).toMatch(/new connection/i);
    const input = { connection: 'sqlite-fixture', sql: 'SELECT value FROM sample', limit: 1 };
    await expect(querySql(input, env, caller)).rejects.toMatchObject({ code: 'PERMISSION' });
    expect(await db`SELECT id FROM runs WHERE connection_id = ${connectionId}`).toHaveLength(0);
    await expect(handleExecute({
      action: 'execute', connection_id: connectionId, operation_key: 'query', input: { sql: input.sql },
    }, caller, env)).resolves.toMatchObject({ status: 'pending_approval' });
    await upsertEntityApprovalPolicy(org.id, {
      resourceClass: 'connector_action', connectionId, operationCategory: 'read', effects: { execute: 'deny' },
    });
    await expect(querySql(input, env, caller)).rejects.toMatchObject({ code: 'PERMISSION' });
    expect(await db`SELECT id FROM runs WHERE connection_id = ${connectionId}`).toHaveLength(1);
  });

  it('delivers rows to the requester after the device owner approves a query', async () => {
    const { caller, web, connectionId } = await bind();
    const pending = await handleExecute({
      action: 'execute', connection_id: connectionId, operation_key: 'query',
      input: { sql: 'SELECT value FROM sample' },
    }, caller, env);
    expect(pending).toMatchObject({ status: 'pending_approval' });
    if (!('run_id' in pending)) throw new Error(JSON.stringify(pending));
    const runId = pending.run_id;
    await expect(handleApprove({ action: 'approve', run_id: runId }, web, env))
      .resolves.toMatchObject({ approved: true });
    await completeNextRun(runId);
    await expect(handleGetRun({ action: 'get_run', run_id: runId }, caller))
      .resolves.toMatchObject({ run: { output: { rows: [[marker]] } } });
    await expect(handleGetRun({ action: 'get_run', run_id: runId }, caller))
      .resolves.toMatchObject({ run: { output: null } });
  });

  it('refuses synchronous reads in shared chats even when workspace policy is Auto', async () => {
    const { org, caller, connectionId } = await bind();
    await upsertEntityApprovalPolicy(org.id, {
      resourceClass: 'connector_action', connectionId, operationCategory: 'read', effects: { execute: 'auto' },
    });
    const shared = { ...caller, sourceContext: { platform: 'slack', chatAccess: 'org_shared' as const } };
    await expect(querySql({ connection: 'sqlite-fixture', sql: 'SELECT value FROM sample' }, env, shared))
      .rejects.toMatchObject({ code: 'PERMISSION' });
    expect(await db`SELECT id FROM runs WHERE connection_id = ${connectionId}`).toHaveLength(0);
  });

  it('returns real SQLite rows through query_sql and removes them from run storage', async () => {
    const { org, caller, connectionId } = await bind();
    await upsertEntityApprovalPolicy(org.id, {
      resourceClass: 'connector_action', connectionId, operationCategory: 'read', effects: { execute: 'auto' },
    });
    const response = querySql({ connection: 'sqlite-fixture', sql: 'SELECT value FROM sample', limit: 1 }, env, caller);
    const id = await vi.waitFor(async () => {
      const [run] = await db`SELECT id FROM runs WHERE connection_id = ${connectionId} AND status = 'pending'`;
      expect(run).toBeDefined();
      return Number(run.id);
    });
    await completeNextRun(id);
    await expect(response).resolves.toMatchObject({
      rows: [{ value: marker }], columns: [{ name: 'value' }], has_more: false,
    });
    const [run] = await db`SELECT action_output FROM runs WHERE id = ${id}`;
    expect(run.action_output).toBeNull();
    const events = await db`SELECT payload_data, interaction_output FROM events WHERE run_id = ${id}`;
    expect(JSON.stringify(events)).not.toContain(marker);
  });

  it('delivers deferred results once and sweeps abandoned results after the grace period', async () => {
    const { org, caller, connectionId } = await bind();
    await upsertEntityApprovalPolicy(org.id, {
      resourceClass: 'connector_action', connectionId, operationCategory: 'read', effects: { execute: 'auto' },
    });
    async function submit() {
      const result = await handleExecute({
        action: 'execute', connection_id: connectionId, operation_key: 'query', background: true,
        input: { sql: 'SELECT value FROM sample' },
      }, caller, env);
      expect(result).toMatchObject({ status: 'in_progress' });
      if (!('run_id' in result)) throw new Error(JSON.stringify(result));
      await completeNextRun(result.run_id);
      return result.run_id;
    }
    const runId = await submit();
    const list = await handleListRuns({ action: 'list_runs', connection_id: connectionId }, caller);
    expect(JSON.stringify(list)).not.toContain(marker);
    await expect(handleGetRun({ action: 'get_run', run_id: runId }, caller))
      .resolves.toMatchObject({ run: { output: { rows: [[marker]] } } });
    await expect(handleGetRun({ action: 'get_run', run_id: runId }, caller))
      .resolves.toMatchObject({ run: { output: null } });

    const abandoned = await submit();
    expect(await sweepAbandonedDeviceQueryResults(db)).toBe(0);
    await db`UPDATE runs SET completed_at = now() - interval '31 seconds' WHERE id = ${abandoned}`;
    expect(await sweepAbandonedDeviceQueryResults(db)).toBe(1);
    await expect(handleGetRun({ action: 'get_run', run_id: abandoned }, caller))
      .resolves.toMatchObject({ run: { output: null } });
  });

  it('rejects alternate paths, writes, stacked SQL and runaway queries on the device', async () => {
    async function execute(input: Record<string, unknown>, path = fixturePath) {
      return executeDaemonBuiltin({ connectorKey: 'sqlite.file', actionKey: 'query', input, config: { path } });
    }
    for (const sql of [
      'PRAGMA query_only=OFF', 'SELECT 1; SELECT 2',
      "ATTACH DATABASE 'unapproved.db' AS second",
      "WITH t AS (SELECT 1) INSERT INTO sample VALUES ('unauthorized')",
    ]) {
      await expect(execute({ sql })).resolves.toMatchObject({ ok: false, errorCode: 'VALIDATION' });
    }
    const symlink = join(dir, 'alternate.db');
    symlinkSync(fixturePath, symlink);
    await expect(execute({ sql: 'SELECT value FROM sample' }, symlink))
      .resolves.toMatchObject({ ok: false, errorCode: 'PERMISSION' });
    await expect(execute({ sql: 'SELECT 1', path: symlink }))
      .resolves.toMatchObject({ ok: false, errorCode: 'VALIDATION' });
    await expect(execute({
      sql: 'WITH RECURSIVE c(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM c) SELECT sum(n) FROM c',
      timeout_ms: 100,
    })).resolves.toMatchObject({ ok: false, errorCode: 'UPSTREAM_TIMEOUT' });
    await expect(execute({ sql: 'SELECT value, hex(zeroblob(600000)) FROM sample' }))
      .resolves.toMatchObject({ ok: true, output: { rows: [], truncated_reason: 'max_bytes' } });
  });
});
