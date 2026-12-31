import { randomUUID } from 'node:crypto';
import { describeError, initTracing, shutdownTracing } from '@lobu/core';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../../index';
import { upsertEntityApprovalPolicy } from '../../authz/entity-policy';
import { createConnectorOperationRun, createSyncRun } from '../../runs/queue-service';
import { scriptFailureTelemetry } from '../../sandbox/run-script';
import { manageOperations } from '../../tools/admin/manage_operations';
import { type AuthContext, executeTool } from '../../tools/execute';
import '../../tools/registry';
import { runSdkScript, toMcpPublicSdkScriptResult } from '../../tools/sdk_run';
import type { DeviceWaitActivity, ToolContext } from '../../tools/registry';
import {
  deviceManifestHash,
  type DeviceConnectorManifest,
} from '../../worker-api/device-manifests';
import { DEVICE_CONNECTOR_MANIFEST_UNAVAILABLE } from '../../worker-api/device-connector-readiness';
import { initWorkspaceProvider } from '../../workspace';
import { cleanupTestDatabase, getTestDb } from '../setup/test-db';
import {
  addUserToOrganization,
  createTestConnection,
  createTestConnectorDefinition,
  createTestUser,
  seedOwnerContext,
} from '../setup/test-fixtures';
import { captureOperationFailures, post } from '../setup/test-helpers';

const KEY = 'chrome.test_admission';
const CAPABILITY = 'browser.scripting';

function manifest(version = '1.0.0', name = 'Admission test browser'): DeviceConnectorManifest {
  return {
    key: KEY,
    version,
    name,
    description: 'Synthetic device admission test connector.',
    required_capability: CAPABILITY,
    runtime: { platforms: ['chrome-extension'] },
    auth_schema: { methods: [{ type: 'none' }] },
    actions_schema: {
      echo: {
        name: 'Echo',
        kind: 'read',
        input_schema: { type: 'object', properties: {} },
      },
      submit: {
        name: 'Submit',
        kind: 'write',
        input_schema: { type: 'object', properties: {} },
      },
    },
    feeds_schema: {
      default: { key: 'default', name: 'Snapshots', operations: ['sync'] },
    },
  };
}

async function seedDevice(userId: string, orgId: string, advertised: DeviceConnectorManifest) {
  const sql = getTestDb();
  const workerId = `admission-test-${randomUUID()}`;
  const [device] = await sql<{ id: string }[]>`
    INSERT INTO device_workers (
      user_id, worker_id, platform, capabilities, connector_manifests,
      label, organization_id, last_seen_at
    ) VALUES (
      ${userId}, ${workerId}, ${advertised.runtime.platforms[0]}, ${sql.json([advertised.required_capability])},
      ${sql.json({
        [advertised.key]: {
          manifest: advertised,
          manifest_hash: deviceManifestHash(advertised),
          received_at: new Date().toISOString(),
        },
      })}, 'Synthetic admission device', ${orgId}, NOW()
    ) RETURNING id
  `;
  return { id: device.id, workerId };
}

async function seedFixture(advertised = manifest(), selected = manifest()) {
  const { org, user, ctx } = await seedOwnerContext();
  await upsertEntityApprovalPolicy(org.id, {
    resourceClass: 'connector_action', connectorKey: selected.key, effects: { execute: 'auto' },
  });
  ctx.baseUrl = 'https://gateway.test/lobu';
  const sql = getTestDb();
  await sql`
    UPDATE organization SET metadata = ${sql.json({ personal_org_for_user_id: user.id })}
    WHERE id = ${org.id}
  `;
  await createTestConnectorDefinition({
    organization_id: org.id,
    key: selected.key,
    name: selected.name,
    version: selected.version,
    auth_schema: selected.auth_schema,
    feeds_schema: selected.feeds_schema,
  });
  await sql`
    UPDATE connector_definitions
    SET required_capability = ${selected.required_capability!}, runtime = ${sql.json(selected.runtime)},
        actions_schema = ${sql.json(selected.actions_schema!)}
    WHERE organization_id = ${org.id} AND key = ${selected.key}
  `;
  await sql`
    UPDATE connector_versions
    SET source_path = ${`device-manifest://${selected.runtime.platforms[0]}/${selected.key}@${selected.version}`},
        compiled_code = NULL, compile_config_hash = NULL, source_code = NULL,
        compiled_code_hash = ${deviceManifestHash(selected)}
    WHERE connector_key = ${selected.key} AND version = ${selected.version}
  `;
  const device = await seedDevice(user.id, org.id, advertised);
  const connection = await createTestConnection({
    organization_id: org.id,
    connector_key: selected.key,
    created_by: user.id,
    visibility: 'private',
  });
  await sql`UPDATE connections SET device_worker_id = ${device.id}::uuid WHERE id = ${connection.id}`;
  await sql`UPDATE feeds SET next_run_at = '2099-01-01' WHERE connection_id = ${connection.id}`;
  return { org, user, ctx, connection, device, selected, advertised };
}

type Fixture = Awaited<ReturnType<typeof seedFixture>>;

function queueOperation(fixture: Fixture, idempotencyKey?: string) {
  return createConnectorOperationRun({
    organizationId: fixture.org.id,
    connectionId: fixture.connection.id,
    connectorKey: fixture.selected.key,
    operationKey: 'echo',
    operationInput: {},
    approvalMode: 'device',
    createdByUserId: fixture.user.id,
    policyPrincipalKind: 'user',
    idempotencyKey,
  });
}

async function readiness(connectionId: number, ctx: ToolContext) {
  const result = await manageOperations(
    { action: 'list_available', connection_id: connectionId },
    {} as Env,
    ctx,
  ) as {
    operations: Array<{
      operation_key: string;
      executable: boolean;
      execution_targets: Array<{ executable: boolean; reason: string }>;
    }>;
  };
  const operation = result.operations.find((candidate) => candidate.operation_key === 'echo');
  expect(operation).toBeDefined();
  return operation!;
}

async function pollDevice(device: { workerId: string }, advertised: DeviceConnectorManifest) {
  const response = await post('/api/workers/poll', {
    body: {
      worker_id: device.workerId,
      platform: 'chrome-extension',
      app_version: '1.0.0',
      capabilities: { [CAPABILITY]: true },
      connector_manifests: [advertised],
      capacity_available: 1,
    },
  });
  expect(response.status).toBe(200);
  return response.json() as Promise<{ run_id?: number }>;
}

describe('manifest-backed device pin admission', () => {
  beforeAll(async () => {
    await initWorkspaceProvider();
  });

  beforeEach(async () => {
    await cleanupTestDatabase();
    delete process.env.LOBU_CLOUD_MODE;
    delete process.env.WORKER_API_TOKEN;
  });

  afterAll(cleanupTestDatabase);

  it('rejects unpinned browser operations despite two eligible browsers', async () => {
    const fixture = await seedFixture();
    await seedDevice(fixture.user.id, fixture.org.id, fixture.advertised);
    const sql = getTestDb();
    await sql`UPDATE connections SET device_worker_id = NULL WHERE id = ${fixture.connection.id}`;
    const available = await readiness(fixture.connection.id, fixture.ctx);
    expect(available.executable).toBe(false);
    expect(available.execution_targets[0].reason).toMatch(/paired.*device/i);
    const result = await queueOperation(fixture);
    expect(result.status).toBe('failed');
    expect(result.errorMessage).toMatch(/paired.*device/i);
    const [feed] = await sql`SELECT id FROM feeds WHERE connection_id = ${fixture.connection.id}`;
    await expect(createSyncRun(Number(feed.id), {} as Env)).rejects.toThrow(/paired.*device/i);
  });

  it('neither browser claims an unpinned run queued before the upgrade', async () => {
    const fixture = await seedFixture();
    const secondDevice = await seedDevice(fixture.user.id, fixture.org.id, fixture.advertised);
    const queued = await queueOperation(fixture);
    expect(queued.status).toBe('pending');
    const sql = getTestDb();
    await sql`UPDATE connections SET device_worker_id = NULL WHERE id = ${fixture.connection.id}`;
    await sql`UPDATE runs SET target_device_worker_id = NULL WHERE id = ${queued.runId}`;
    expect((await pollDevice(fixture.device, fixture.advertised)).run_id).not.toBe(queued.runId);
    expect((await pollDevice(secondDevice, fixture.advertised)).run_id).not.toBe(queued.runId);
    const [run] = await sql`SELECT status, claimed_by FROM runs WHERE id = ${queued.runId}`;
    expect(run).toEqual({ status: 'pending', claimed_by: null });
  });

  it.each([
    ['different version', manifest('0.9.0')],
    ['different hash at the same version', manifest('1.0.0', 'Other implementation')],
  ])('blocks a pin advertising a %s even when another device matches', async (_case, advertised) => {
    const fixture = await seedFixture(advertised as DeviceConnectorManifest);
    await seedDevice(fixture.user.id, fixture.org.id, fixture.selected);
    const available = await readiness(fixture.connection.id, fixture.ctx);
    expect(available.executable).toBe(false);
    expect(available.execution_targets[0]).toMatchObject({ executable: false });
    expect(available.execution_targets[0].reason).toMatch(/manifest|setup|implementation|version/i);

    const result = await queueOperation(fixture);
    expect(result.status).toBe('failed');
    expect(result.errorMessage).toMatch(/device|manifest|setup|implementation|version/i);
    const rows = await getTestDb()`
      SELECT id FROM runs WHERE connection_id = ${fixture.connection.id}
        AND status IN ('pending', 'claimed', 'running')
    `;
    expect(rows).toHaveLength(0);
  });

  it('does not report ready when no device advertises the selected exact artifact', async () => {
    const fixture = await seedFixture(manifest('0.9.0'));
    const available = await readiness(fixture.connection.id, fixture.ctx);
    expect(available.executable).toBe(false);
    expect(available.execution_targets[0].reason).toMatch(/manifest|setup|implementation|version/i);
    const result = await queueOperation(fixture);
    expect(result.status).toBe('failed');
    expect(result.errorMessage).toMatch(/device|manifest|setup|implementation|version/i);
  });

  it.each([true, false])('rejects a manifest artifact without a hash (pinned=%s)', async (pinned) => {
    const fixture = await seedFixture(manifest('1.0.0', 'Unverified build'));
    const sql = getTestDb();
    await sql`
      UPDATE connector_versions SET compiled_code_hash = NULL
      WHERE connector_key = ${KEY} AND version = ${fixture.selected.version}
    `;
    if (!pinned) {
      await sql`UPDATE connections SET device_worker_id = NULL WHERE id = ${fixture.connection.id}`;
    }

    expect((await queueOperation(fixture)).status).toBe('failed');
    expect((await readiness(fixture.connection.id, fixture.ctx)).executable).toBe(false);
    const [feed] = await sql`SELECT id FROM feeds WHERE connection_id = ${fixture.connection.id}`;
    await expect(createSyncRun(Number(feed.id), {} as Env)).rejects.toThrow(
      pinned ? /manifest/i : /paired.*device/i
    );
  });

  it('returns the admission failure through operations.execute without waiting for a worker', async () => {
    const fixture = await seedFixture(manifest('0.9.0'));
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 3_000);
    try {
      const result = await manageOperations(
        { action: 'execute', connection_id: fixture.connection.id, operation_key: 'echo', input: {} },
        {} as Env,
        { ...fixture.ctx, abortSignal: controller.signal },
      ) as { status?: string; error_message?: string };
      expect(controller.signal.aborted).toBe(false);
      expect(result.status).toBe('failed');
      expect(result.error_message).toMatch(/device|manifest|setup|implementation|version/i);
      const runnable = await getTestDb()`
        SELECT id FROM runs WHERE connection_id = ${fixture.connection.id}
          AND status IN ('pending', 'claimed', 'running')
      `;
      expect(runnable).toHaveLength(0);
    } finally {
      clearTimeout(deadline);
    }
  });

  // The span a run_sdk failure records derives error.kind from this code, so a
  // device that is offline or out of date reads as a dependency and a
  // connection the caller has not finished setting up as the caller's fault.
  // Both dependency refusals share a code, so the message is what tells the
  // caller whether to wake the device or update it: an asleep device that
  // serves the selected artifact must not read as a missing manifest. Being
  // asleep is also not a defect, so it alone is not an issue occurrence.
  it.each([
    { refusal: 'an unpinned browser connection', code: 'PRECONDITION_FAILED', kind: 'user' },
    { refusal: 'a device missing the required permission', code: 'PRECONDITION_FAILED', kind: 'user' },
    { refusal: 'no device advertising the selected artifact', code: 'UPSTREAM_UNAVAILABLE', kind: 'dependency', manifestMissing: true },
    { refusal: 'an offline device serving the selected artifact', code: 'UPSTREAM_UNAVAILABLE', kind: 'dependency', manifestMissing: false },
  ])('classifies an admission refusal for $refusal as $kind', async ({ refusal, code, kind, manifestMissing }) => {
    const fixture = await seedFixture(
      refusal.startsWith('no device') ? manifest('0.9.0') : manifest(),
    );
    const sql = getTestDb();
    if (refusal.startsWith('an unpinned')) {
      await sql`UPDATE connections SET device_worker_id = NULL WHERE id = ${fixture.connection.id}`;
    }
    if (refusal.startsWith('a device missing')) {
      await sql`UPDATE device_workers SET capabilities = '[]'::jsonb WHERE id = ${fixture.device.id}::uuid`;
    }
    if (refusal.startsWith('an offline device')) {
      await sql`UPDATE device_workers SET last_seen_at = NOW() - INTERVAL '1 hour' WHERE id = ${fixture.device.id}::uuid`;
    }

    const execute = () => runSdkScript(
      {
        script: `export default async (_ctx, client) => client.operations.execute({
          connection_id: ${fixture.connection.id}, operation_key: 'echo', input: {},
          idempotency_key: 'admission-refusal',
        });`,
      },
      {} as Env,
      fixture.ctx,
    ) as Promise<{ success: boolean; error?: { name: string; code?: string } }>;
    let replay!: Awaited<ReturnType<typeof manageOperations>>;
    const { recorded } = await captureOperationFailures(async () => {
      const result = await execute();

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ name: 'ClientSdkActionError', code });
      expect(describeError(scriptFailureTelemetry(result.error!).error, { scope: 'tool run_sdk' }).kind).toBe(kind);
      // A keyed replay returns the stored refusal with the same code.
      expect((await execute()).error).toMatchObject({ name: 'ClientSdkActionError', code });
      replay = await manageOperations(
        { action: 'execute', connection_id: fixture.connection.id, operation_key: 'echo', input: {}, idempotency_key: 'admission-refusal' },
        {} as Env,
        fixture.ctx,
      );
    });

    const [run] = await sql`SELECT id, error_message FROM runs WHERE connection_id = ${fixture.connection.id} AND run_type = 'action'`;
    if (manifestMissing !== undefined) {
      expect(run.error_message === DEVICE_CONNECTOR_MANIFEST_UNAVAILABLE).toBe(manifestMissing);
    }
    if (refusal.startsWith('an offline device')) {
      expect(recorded).toEqual([]);
      expect(replay).toMatchObject({ status: 'failed' });
      expect(replay).not.toHaveProperty('failure_fingerprint');
      return;
    }
    // Any other refusal is the run's issue occurrence, logged once under its
    // typed code; replays hand back that fingerprint without logging it again.
    expect(recorded).toEqual([
      expect.objectContaining({ run_id: Number(run.id), error_code: code, error_kind: kind }),
    ]);
    expect(replay).toMatchObject({ status: 'failed', failure_fingerprint: recorded[0].error_fingerprint });
  });

  // Nothing ran, so a write must not be reported as one that may have changed
  // its target, and the agent needs both halves of the way out: which device
  // to wake, and a new key, because the refused one replays the refusal.
  it.each([
    { device: 'browser', background: false, selected: manifest() },
    { device: 'browser', background: true, selected: manifest() },
    {
      device: 'Mac', background: true,
      selected: { ...manifest(), key: 'local.test_admission', required_capability: 'local_directory', runtime: { platforms: ['macos'] } },
    },
  ])('reports a write refused by an offline $device as not started (background=$background)', async ({ background, selected }) => {
    const fixture = await seedFixture(selected, selected);
    const sql = getTestDb();
    const setLastSeen = (age: string) => sql`
      UPDATE device_workers SET last_seen_at = NOW() - ${age}::interval WHERE id = ${fixture.device.id}::uuid`;
    const submit = (idempotencyKey: string) => manageOperations(
      { action: 'execute', connection_id: fixture.connection.id, operation_key: 'submit', input: {}, idempotency_key: idempotencyKey, background },
      {} as Env,
      fixture.ctx,
    ) as Promise<{ run_id: number; status: string; next_action: string }>;
    const deviceUrl = `/connectors/device/${fixture.device.id}`;

    await setLastSeen('1 hour');
    let refused!: Awaited<ReturnType<typeof submit>>;
    let replayed!: Awaited<ReturnType<typeof submit>>;
    const { recorded } = await captureOperationFailures(async () => {
      refused = await submit('offline-write');
      replayed = await submit('offline-write');
    });
    expect(recorded).toEqual([]);

    expect(refused).toMatchObject({
      status: 'failed',
      error_code: 'UPSTREAM_UNAVAILABLE',
      fix: { action: 'wake_device', who: 'you', url: expect.stringContaining(deviceUrl) },
    });
    expect(refused).not.toHaveProperty('failure_fingerprint');
    expect(refused.next_action).toContain('did not start');
    expect(refused.next_action).toContain(deviceUrl);
    expect(refused.next_action).toContain('new idempotency_key');
    expect(refused.next_action).not.toContain('current state');
    expect(replayed).toEqual(refused);

    // Once the device is back there is nothing left to wake: the same key still
    // replays the refusal, and a new one runs.
    await setLastSeen('0 seconds');
    const awake = await submit('offline-write');
    expect(awake).toMatchObject({ status: 'failed', run_id: refused.run_id });
    expect(awake).not.toHaveProperty('fix');
    expect(awake.next_action).toContain('new idempotency_key');
    const [pending] = await sql`SELECT id FROM runs WHERE connection_id = ${fixture.connection.id} AND status = 'pending'`;
    expect(pending).toBeUndefined();
    expect((await queueOperation(fixture, 'after-wake')).status).toBe('pending');
  });

  // Agents execute operations from scripts, and an error on the script's tool
  // span is an issue occurrence too.
  it.each([
    { refusal: 'an offline device', advertised: manifest(), occurrence: false },
    { refusal: 'a missing manifest', advertised: manifest('0.9.0'), occurrence: true },
  ])('counts a run_sdk script stopped by $refusal as an issue only when someone must fix it', async ({ advertised, occurrence }) => {
    const fixture = await seedFixture(advertised);
    await getTestDb()`UPDATE device_workers SET last_seen_at = NOW() - INTERVAL '1 hour' WHERE id = ${fixture.device.id}::uuid`;
    const exporter = new InMemorySpanExporter();
    await shutdownTracing();
    initTracing({ serviceName: 'device-admission-test', spanProcessors: [new SimpleSpanProcessor(exporter)] });
    try {
      const result = await executeTool('run_sdk', {
        script: `export default async (_ctx, client) => client.operations.execute({
          connection_id: ${fixture.connection.id}, operation_key: 'submit', input: {},
        });`,
      }, {} as Env, fixture.ctx as unknown as AuthContext) as { success: boolean; error?: { code?: string } };
      expect(result).toMatchObject({ success: false, error: { code: 'UPSTREAM_UNAVAILABLE' } });
      if (!occurrence) {
        expect(toMcpPublicSdkScriptResult(result)).toMatchObject({
          error: { retryable: false, fix: { action: 'wake_device' } },
        });
      }
      const occurrences = exporter.getFinishedSpans().filter((span) => span.attributes['error.fingerprint'] !== undefined);
      expect(occurrences.map((span) => span.name)).toEqual(occurrence ? [`operation ${KEY}.submit`] : []);
    } finally {
      await shutdownTracing();
    }
  });

  it('records a background admission refusal under the fingerprint it returns', async () => {
    const fixture = await seedFixture(manifest('0.9.0'));
    let result!: Awaited<ReturnType<typeof manageOperations>>;
    const { recorded } = await captureOperationFailures(async () => {
      result = await manageOperations(
        { action: 'execute', connection_id: fixture.connection.id, operation_key: 'submit', input: {}, background: true },
        {} as Env,
        fixture.ctx,
      );
    });
    // Refused before it started, so there is no write to check for.
    expect(result).toMatchObject({ status: 'failed', next_action: expect.stringContaining('did not start') });
    expect((result as { next_action: string }).next_action).not.toContain('current state');
    expect(recorded).toEqual([
      expect.objectContaining({
        run_id: (result as { run_id: number }).run_id,
        error_code: 'UPSTREAM_UNAVAILABLE',
        error_fingerprint: (result as { failure_fingerprint: string }).failure_fingerprint,
      }),
    ]);
  });

  // A device that can tell why its action failed reports a typed code with
  // the failure; run_sdk's span derives error.kind from it, and a keyed replay
  // of the run reports it again. A code the gateway does not know is dropped.
  // The run's issue occurrence takes the same code, and the replay hands back
  // the fingerprint that occurrence was logged under.
  it.each([
    { reported: 'ACTION_FAILED', code: 'ACTION_FAILED', kind: 'user' },
    { reported: 'NOT_A_TOOL_ERROR_CODE', code: 'INTERNAL', kind: 'system' },
  ])('classifies a device failure reported as $reported as $kind', async ({ reported, code, kind }) => {
    const fixture = await seedFixture();
    const execute = () => runSdkScript(
      {
        script: `export default async (_ctx, client) => client.operations.execute({
          connection_id: ${fixture.connection.id}, operation_key: 'echo', input: {},
          idempotency_key: 'device-failure',
        });`,
      },
      {} as Env,
      fixture.ctx,
    ) as Promise<{ success: boolean; error?: { name: string; code?: string } }>;

    const execution = execute();
    let runId: number | undefined;
    for (let attempt = 0; attempt < 200 && runId === undefined; attempt++) {
      runId = (await pollDevice(fixture.device, fixture.selected)).run_id;
      if (runId === undefined) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(runId).toBeDefined();
    const { recorded } = await captureOperationFailures(async () => {
      const completion = await post('/api/workers/complete-action', {
        body: {
          run_id: runId,
          worker_id: fixture.device.workerId,
          status: 'failed',
          error_message: 'The element to click is covered by another element.',
          error_code: reported,
        },
      });
      expect(completion.status).toBe(200);
    });
    const result = await execution;

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ name: 'ClientSdkActionError', code });
    expect(describeError(scriptFailureTelemetry(result.error!).error, { scope: 'tool run_sdk' }).kind).toBe(kind);
    expect((await execute()).error).toMatchObject({ name: 'ClientSdkActionError', code });

    expect(recorded).toEqual([expect.objectContaining({ run_id: runId, error_kind: kind })]);
    const replay = await manageOperations(
      { action: 'execute', connection_id: fixture.connection.id, operation_key: 'echo', input: {}, idempotency_key: 'device-failure' },
      {} as Env,
      fixture.ctx,
    );
    expect(replay).toMatchObject({ status: 'failed', failure_fingerprint: recorded[0].error_fingerprint });
  });

  it('records an in-flight device wait and its phase for a script deadline to report', async () => {
    const fixture = await seedFixture();
    const deviceWaits: DeviceWaitActivity = new Map();
    const controller = new AbortController();
    let atDeadline: Array<[number, string]> = [];
    controller.signal.addEventListener('abort', () => {
      atDeadline = [...deviceWaits];
    });
    const until = async (condition: () => boolean) => {
      for (let attempt = 0; attempt < 200 && !condition(); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(condition()).toBe(true);
    };

    const execution = manageOperations(
      { action: 'execute', connection_id: fixture.connection.id, operation_key: 'echo', input: {} },
      {} as Env,
      { ...fixture.ctx, abortSignal: controller.signal, deviceWaits },
    ) as Promise<{ status?: string; run_id?: number }>;

    await until(() => deviceWaits.size === 1);
    const [[runId, phase]] = [...deviceWaits];
    expect(phase).toBe('waiting for claim');
    expect((await pollDevice(fixture.device, fixture.selected)).run_id).toBe(runId);
    await until(() => deviceWaits.get(runId) === 'executing');

    controller.abort();
    const result = await execution;

    expect(atDeadline).toEqual([[runId, 'executing']]);
    expect(result).toMatchObject({ status: 'timeout', run_id: runId });
    expect(deviceWaits.size).toBe(0);
  });

  it('run_sdk does not recommend retry or report an issue when a pinned Mac goes offline after admission', async () => {
    const native = {
      ...manifest(), key: 'local.test_admission', required_capability: 'local_directory', runtime: { platforms: ['macos'] },
    };
    const fixture = await seedFixture(native, native);
    const sql = getTestDb();
    const exporter = new InMemorySpanExporter();
    await shutdownTracing();
    initTracing({ serviceName: 'device-admission-test', spanProcessors: [new SimpleSpanProcessor(exporter)] });
    try {
      const submit = () => executeTool('run_sdk', {
        timeout_ms: 8_000,
        script: `export default async (_ctx, client) => client.operations.execute({
          connection_id: ${fixture.connection.id}, operation_key: 'submit', input: {}, idempotency_key: 'offline-after-admission',
        });`,
      }, {} as Env, fixture.ctx as unknown as AuthContext);

      const execution = submit();
      // Age the pin only once a committed job exists, so an admission refusal
      // cannot accidentally satisfy this test of the waiting path.
      let queuedId: number | undefined;
      for (let attempt = 0; attempt < 200 && queuedId === undefined; attempt++) {
        const [queued] = await sql`
          UPDATE device_workers dw SET last_seen_at = NOW() - INTERVAL '3 minutes'
          FROM runs r WHERE dw.id = ${fixture.device.id}::uuid AND r.target_device_worker_id = dw.id
            AND r.connection_id = ${fixture.connection.id} AND r.status = 'pending'
          RETURNING r.id
        `;
        if (queued) queuedId = queued.id;
        else await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const result = await execution;
      expect(queuedId).toBeDefined();
      expect(toMcpPublicSdkScriptResult(result)).toMatchObject({
        success: false,
        error: {
          retryable: false,
          details: { run_id: queuedId, status: 'timeout', next_action: expect.stringContaining('did not run') },
        },
      });
      expect(exporter.getFinishedSpans().filter((span) => span.attributes['error.fingerprint'] !== undefined)).toEqual([]);
      const [run] = await sql`SELECT status, claimed_at FROM runs WHERE id = ${queuedId}`;
      expect(run).toMatchObject({ status: 'timeout', claimed_at: null });
      const poll = await post('/api/workers/poll', {
        body: {
          worker_id: fixture.device.workerId, platform: 'macos', capabilities: { local_directory: true },
          connector_manifests: [native], capacity_available: 1,
        },
      });
      expect(poll.status).toBe(200);
      expect((await poll.json()).run_id).toBeUndefined();

      // The same key must preserve the original refusal even after the Mac
      // comes back. It must neither enqueue another job nor report a defect.
      expect(toMcpPublicSdkScriptResult(await submit())).toMatchObject({
        success: false,
        error: {
          retryable: false,
          details: { run_id: queuedId, status: 'timeout', next_action: expect.stringContaining('did not run') },
        },
      });
      expect(await sql`SELECT id FROM runs WHERE connection_id = ${fixture.connection.id}`).toEqual([{ id: queuedId }]);
      expect(exporter.getFinishedSpans().filter((span) => span.attributes['error.fingerprint'] !== undefined)).toEqual([]);
    } finally {
      await shutdownTracing();
    }
  });

  it('run_sdk finalizes an unclaimed action before the script deadline with a definitive outcome', async () => {
    const fixture = await seedFixture();
    const result = await runSdkScript(
      {
        script: `export default async (_ctx, client) => client.operations.execute({
          connection_id: ${fixture.connection.id}, operation_key: 'echo', input: {},
        });`,
        timeout_ms: 2_500,
      },
      {} as Env,
      fixture.ctx,
    );
    const [run] = await getTestDb()`
      SELECT id, status, claimed_at FROM runs WHERE connection_id = ${fixture.connection.id}
    `;
    expect(result).toMatchObject({
      success: false,
      error: {
        name: 'ClientSdkActionError',
        details: { run_id: run.id, status: 'timeout', next_action: expect.stringContaining('did not run') },
      },
    });
    expect(run).toMatchObject({ status: 'timeout', claimed_at: null });
    expect((await pollDevice(fixture.device, fixture.selected)).run_id).toBeUndefined();
  });

  it('run_sdk still warns about possible effects if the device claimed the run', async () => {
    const fixture = await seedFixture();
    const pending = runSdkScript(
      {
        script: `export default async (_ctx, client) => client.operations.execute({
          connection_id: ${fixture.connection.id}, operation_key: 'echo', input: {},
        });`,
        timeout_ms: 2_500,
      },
      {} as Env,
      fixture.ctx,
    );
    let claimed: number | undefined;
    for (let i = 0; i < 40 && !claimed; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const [queued] = await getTestDb()`SELECT id FROM runs WHERE connection_id = ${fixture.connection.id}`;
      if (queued) claimed = (await pollDevice(fixture.device, fixture.selected)).run_id;
    }
    const result = (await pending) as { success: boolean; error?: { name: string; message: string } };
    expect(claimed).toBeTruthy();

    const [run] = await getTestDb()<{ id: number; status: string }[]>`
      SELECT id, status FROM runs WHERE connection_id = ${fixture.connection.id}
    `;
    expect(result.success).toBe(false);
    expect(result.error?.name).toBe('TimeoutError');
    expect(result.error?.message).toContain(
      `operations.execute run ${run.id} reached the script deadline (phase: executing).`,
    );
    expect(result.error?.message).toContain('its output is discarded');
    expect(result.error?.message).toContain(
      `Don't rerun it blindly: read operations.getRun(${run.id}) first.`,
    );
    expect(result.error?.message).toContain('pass background: true and an idempotency_key');
  });

  it('returns a completed keyed result unchanged after its device goes offline', async () => {
    const fixture = await seedFixture();
    const first = await queueOperation(fixture, 'admission-completed-replay');
    expect(first.status).toBe('pending');
    const sql = getTestDb();
    await sql`
      UPDATE runs SET status = 'completed', completed_at = NOW(), action_output = ${sql.json({ original: true })}
      WHERE id = ${first.runId}
    `;
    await sql`UPDATE device_workers SET last_seen_at = NOW() - INTERVAL '10 minutes' WHERE id = ${fixture.device.id}::uuid`;

    const replay = await queueOperation(fixture, 'admission-completed-replay');
    expect(replay).toMatchObject({
      created: false,
      runId: first.runId,
      status: 'completed',
      actionOutput: { original: true },
      errorMessage: null,
    });
    const fresh = await queueOperation(fixture, 'admission-after-offline');
    expect(fresh.status).toBe('failed');
  });

  // A device action that waited for a grant only the device's owner can make
  // names it on its failed completion. The owner is asked once per device,
  // grant and window, however often an agent retries; a malformed grant asks
  // nobody.
  it('asks the device owner once for a grant a failed action names', async () => {
    const fixture = await seedFixture();
    const completeFailed = async (actionOutput: Record<string, unknown>) => {
      const run = await queueOperation(fixture);
      expect((await pollDevice(fixture.device, fixture.selected)).run_id).toBe(run.runId);
      const completion = await post('/api/workers/complete-action', {
        body: {
          run_id: run.runId,
          worker_id: fixture.device.workerId,
          status: 'failed',
          error_message: 'Lobu for Chrome can\'t access https://sub.example.test yet.',
          error_code: 'PRECONDITION_FAILED',
          action_output: actionOutput,
        },
      });
      expect(completion.status).toBe(200);
      return run.runId;
    };
    const grantNotifications = () => getTestDb()<{ user_id: string; title: string; key: string }[]>`
      SELECT nt.user_id, e.title, e.metadata->>'_lobu_idempotency_key' AS key
      FROM events e JOIN notification_targets nt ON nt.event_id = e.id
      WHERE e.organization_id = ${fixture.org.id}
        AND e.metadata->>'_lobu_idempotency_key' LIKE 'device_grant:%'
    `;

    const firstRunId = await completeFailed({ device_grant: { kind: 'site_access', subject: 'https://sub.example.test' } });
    await completeFailed({ device_grant: { kind: 'site_access', subject: 'https://sub.example.test' } });
    await completeFailed({ device_grant: { kind: 'site_access', subject: 'https://sub.example.test/path' } });
    await completeFailed({ device_grant: { kind: 'unknown_grant', subject: 'https://other.example.test' } });

    expect(await grantNotifications()).toEqual([
      {
        user_id: fixture.user.id,
        title: 'Allow Lobu on sub.example.test',
        key: expect.stringContaining(`device_grant:${fixture.device.id}:site_access:https://sub.example.test:`),
      },
    ]);
    const [stored] = await getTestDb()`SELECT status, action_output FROM runs WHERE id = ${firstRunId}`;
    expect(stored).toMatchObject({
      status: 'failed',
      action_output: { device_grant: { kind: 'site_access', subject: 'https://sub.example.test' } },
    });

    // The connection moves to another person's device while an action is in
    // flight. The device that ran it is the one missing the grant, so its
    // owner hears about it, not the new pin's.
    const otherOwner = await createTestUser({ email: `grant-rebind-${randomUUID()}@test.example.com` });
    await addUserToOrganization(otherOwner.id, fixture.org.id, 'member');
    const otherDevice = await seedDevice(otherOwner.id, fixture.org.id, fixture.selected);
    const rebound = await queueOperation(fixture);
    expect((await pollDevice(fixture.device, fixture.selected)).run_id).toBe(rebound.runId);
    await getTestDb()`UPDATE connections SET device_worker_id = ${otherDevice.id} WHERE id = ${fixture.connection.id}`;
    const completion = await post('/api/workers/complete-action', {
      body: {
        run_id: rebound.runId,
        worker_id: fixture.device.workerId,
        status: 'failed',
        error_code: 'PRECONDITION_FAILED',
        action_output: { device_grant: { kind: 'site_access', subject: 'https://rebound.example.test' } },
      },
    });
    expect(completion.status).toBe(200);
    expect((await grantNotifications()).filter((n) => n.title === 'Allow Lobu on rebound.example.test')).toEqual([
      {
        user_id: fixture.user.id,
        title: 'Allow Lobu on rebound.example.test',
        key: expect.stringContaining(`device_grant:${fixture.device.id}:site_access:https://rebound.example.test:`),
      },
    ]);
  });

  // An agent's action on a working connection is retried by the agent, so its
  // reminder points at the failed run. A connection whose setup is still
  // waiting on that grant is finished from the connection itself, so its
  // reminder points there instead of at a run nobody will retry.
  it('points a grant reminder at the connection while its setup is unfinished', async () => {
    const fixture = await seedFixture();
    // Only the setup check itself runs on an unfinished connection, so the
    // fixture action is claimed first and the connection is left unfinished
    // while it runs.
    const completeFailed = async (subject: string, connectionStatus?: string) => {
      const run = await queueOperation(fixture);
      expect((await pollDevice(fixture.device, fixture.selected)).run_id).toBe(run.runId);
      if (connectionStatus) {
        await getTestDb()`UPDATE connections SET status = ${connectionStatus} WHERE id = ${fixture.connection.id}`;
      }
      const completion = await post('/api/workers/complete-action', {
        body: {
          run_id: run.runId,
          worker_id: fixture.device.workerId,
          status: 'failed',
          error_code: 'PRECONDITION_FAILED',
          action_output: { device_grant: { kind: 'site_access', subject } },
        },
      });
      expect(completion.status).toBe(200);
      return run.runId;
    };
    const reminderFor = async (host: string) => {
      const [row] = await getTestDb()<{ resource_type: string; resource_id: string; resource_url: string | null }[]>`
        SELECT e.metadata->>'resource_type' AS resource_type,
               e.metadata->>'resource_id' AS resource_id,
               e.metadata->>'resource_url' AS resource_url
        FROM events e
        WHERE e.organization_id = ${fixture.org.id} AND e.title = ${`Allow Lobu on ${host}`}
      `;
      return row;
    };

    const activeRunId = await completeFailed('https://working.example.test');
    expect(await reminderFor('working.example.test')).toMatchObject({
      resource_type: 'run',
      resource_id: String(activeRunId),
    });

    await completeFailed('https://setup.example.test', 'pending_auth');
    const setupReminder = await reminderFor('setup.example.test');
    expect(setupReminder).toMatchObject({
      resource_type: 'connection',
      resource_id: String(fixture.connection.id),
    });
    expect(setupReminder.resource_url).toContain(`/${fixture.connection.id}`);
  });

  it('admits a compatible operation only to the exact pinned device', async () => {
    const fixture = await seedFixture();
    const other = await seedDevice(fixture.user.id, fixture.org.id, fixture.selected);
    expect((await readiness(fixture.connection.id, fixture.ctx)).executable).toBe(true);
    const run = await queueOperation(fixture);
    expect(run.status).toBe('pending');
    const [stored] = await getTestDb()`SELECT target_device_worker_id FROM runs WHERE id = ${run.runId}`;
    expect(stored.target_device_worker_id).toBe(fixture.device.id);
    expect((await pollDevice(other, fixture.selected)).run_id).toBeUndefined();
    expect((await pollDevice(fixture.device, fixture.selected)).run_id).toBe(run.runId);
  });

  it('admits native capability-only actions and manual sync without a manifest hash', async () => {
    const native = {
      ...manifest(),
      key: 'local.test_admission',
      required_capability: 'local_directory',
      runtime: { platforms: ['macos'] },
    };
    const fixture = await seedFixture(native, native);
    const sql = getTestDb();
    await sql`
      UPDATE connector_versions SET compiled_code_hash = NULL
      WHERE connector_key = ${native.key} AND version = ${native.version}
    `;
    await sql`UPDATE device_workers SET connector_manifests = '{}'::jsonb WHERE id = ${fixture.device.id}::uuid`;
    expect((await readiness(fixture.connection.id, fixture.ctx)).executable).toBe(true);
    const run = await queueOperation(fixture);
    expect(run.status).toBe('pending');
    const response = await post('/api/workers/poll', {
      body: {
        worker_id: fixture.device.workerId,
        platform: 'macos',
        capabilities: { local_directory: true },
        capacity_available: 1,
      },
    });
    expect(response.status).toBe(200);
    expect((await response.json()).run_id).toBe(run.runId);
    const [feed] = await sql`SELECT id FROM feeds WHERE connection_id = ${fixture.connection.id}`;
    expect((await createSyncRun(Number(feed.id), {} as Env)).ok).toBe(true);
  });

  it('rejects a hashless artifact whose platform cannot use the legacy capability lane', async () => {
    // `headless` and `chrome-extension` are excluded from
    // `legacyHashlessManifestAuthorization`, so a hashless artifact confined to
    // them is unclaimable — admitting it would park a run nothing can pick up.
    const shell = {
      ...manifest(),
      key: 'local.test_headless_admission',
      required_capability: 'local_directory',
      runtime: { platforms: ['headless'] },
    };
    const fixture = await seedFixture(shell, shell);
    const sql = getTestDb();
    await sql`
      UPDATE connector_versions SET compiled_code_hash = NULL
      WHERE connector_key = ${shell.key} AND version = ${shell.version}
    `;
    await sql`UPDATE device_workers SET connector_manifests = '{}'::jsonb WHERE id = ${fixture.device.id}::uuid`;
    expect((await readiness(fixture.connection.id, fixture.ctx)).executable).toBe(false);
    const run = await queueOperation(fixture);
    expect(run.status).toBe('failed');
    const [stored] = await sql`SELECT error_message FROM runs WHERE id = ${run.runId}`;
    expect(String(stored.error_message)).toMatch(/selected connector manifest.*eligible device/i);
    const [feed] = await sql`SELECT id FROM feeds WHERE connection_id = ${fixture.connection.id}`;
    await expect(createSyncRun(Number(feed.id), {} as Env)).rejects.toThrow(/selected connector manifest.*eligible device/i);
  });

  it('rejects a manual sync whose selected artifact cannot run on its pinned device', async () => {
    const fixture = await seedFixture(manifest('0.9.0'));
    const [feed] = await getTestDb()`SELECT id FROM feeds WHERE connection_id = ${fixture.connection.id}`;
    await expect(createSyncRun(Number(feed.id), {} as Env)).rejects.toThrow(/device|manifest|setup|implementation|version/i);
    const runs = await getTestDb()`SELECT id FROM runs WHERE connection_id = ${fixture.connection.id}`;
    expect(runs).toHaveLength(0);
  });

  it('admits a team pin whose connection a teammate created', async () => {
    // The readiness owner is the fleet whose manifests are compared, so it is
    // the DEVICE's owner. Resolving it from `connections.created_by` instead
    // looked up the creator's fleet: in a team org a connection created by a
    // teammate who owns no advertising device matched no manifest source at
    // all, so a perfectly healthy pin was refused. `list_available` and
    // `manage_feeds` always resolved it from the device, which is how the
    // catalog could report the operation ready while queuing refused it.
    const fixture = await seedFixture();
    const sql = getTestDb();
    const teammateId = `user_teammate_${randomUUID()}`;
    await sql`
      INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
      VALUES (${teammateId}, 'Teammate', ${`${teammateId}@test.local`}, true, NOW(), NOW())
    `;
    await sql`
      INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
      VALUES (${`mem_${randomUUID()}`}, ${fixture.org.id}, ${teammateId}, 'admin', NOW())
    `;
    // A team org, not anyone's personal org, with the pin created by a
    // teammate who owns no device.
    await sql`UPDATE organization SET metadata = ${sql.json({})} WHERE id = ${fixture.org.id}`;
    await sql`
      UPDATE connections SET created_by = ${teammateId}, visibility = 'org'
      WHERE id = ${fixture.connection.id}
    `;

    expect((await readiness(fixture.connection.id, fixture.ctx)).executable).toBe(true);

    const run = await queueOperation(fixture);
    expect(run.status).toBe('pending');
    const [stored] = await sql`SELECT target_device_worker_id FROM runs WHERE id = ${run.runId}`;
    expect(stored.target_device_worker_id).toBe(fixture.device.id);

    const [feed] = await sql`SELECT id FROM feeds WHERE connection_id = ${fixture.connection.id}`;
    expect((await createSyncRun(Number(feed.id), {} as Env)).ok).toBe(true);
  });

  it('admits a sync on a pinned device whose registered artifact lost the active definition slot', async () => {
    // Same class as the action-run case in device-pinned-artifact-selection:
    // the org's single active definition is the newer 1.0.0 contract, but the
    // pinned device advertises a registered 0.9.0. A feed with no explicit
    // pinned_version must still be created against the device's own artifact.
    const oldManifest = manifest('0.9.0');
    const fixture = await seedFixture(oldManifest);
    const sql = getTestDb();
    await sql`
      INSERT INTO connector_versions (
        organization_id, connector_key, version, source_path, compiled_code_hash, created_at
      ) VALUES (
        ${fixture.org.id}, ${KEY}, ${oldManifest.version},
        ${`device-manifest://chrome-extension/${KEY}@${oldManifest.version}`},
        ${deviceManifestHash(oldManifest)}, NOW()
      )
    `;
    const [feed] = await sql`
      SELECT id, pinned_version FROM feeds WHERE connection_id = ${fixture.connection.id}
    `;
    expect(feed.pinned_version).toBeNull();
    const result = await createSyncRun(Number(feed.id), {} as Env);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`Sync was skipped: ${result.reason}`);
    const [run] = await sql`
      SELECT connector_version, target_device_worker_id, status FROM runs WHERE id = ${result.runId}
    `;
    expect(run).toMatchObject({
      connector_version: oldManifest.version,
      target_device_worker_id: fixture.device.id,
      status: 'pending',
    });
  });

  it('admits a retained pinned_version sync despite an incompatible newer active definition', async () => {
    const oldManifest = manifest('0.9.0');
    const fixture = await seedFixture(oldManifest);
    const sql = getTestDb();
    await sql`
      INSERT INTO connector_versions (
        organization_id, connector_key, version, source_path, compiled_code_hash, created_at
      ) VALUES (
        ${fixture.org.id}, ${KEY}, ${oldManifest.version},
        ${`device-manifest://chrome-extension/${KEY}@${oldManifest.version}`},
        ${deviceManifestHash(oldManifest)}, NOW()
      )
    `;
    const [feed] = await sql`
      UPDATE feeds SET pinned_version = ${oldManifest.version}
      WHERE connection_id = ${fixture.connection.id} RETURNING id
    `;
    const result = await createSyncRun(Number(feed.id), {} as Env);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`Sync was skipped: ${result.reason}`);
    const [run] = await sql`
      SELECT connector_version, target_device_worker_id, status FROM runs WHERE id = ${result.runId}
    `;
    expect(run).toMatchObject({
      connector_version: oldManifest.version,
      target_device_worker_id: fixture.device.id,
      status: 'pending',
    });
  });
});
