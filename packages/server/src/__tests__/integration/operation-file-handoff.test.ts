import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fileInputSchema } from '@lobu/connector-sdk';
import { executeCompiledConnector } from '@lobu/connector-worker/executor/runtime';
import * as egress from '@lobu/connector-worker/egress';
import { upsertEntityApprovalPolicy } from '../../authz/entity-policy';
import { app, type Env } from '../../index';
import * as gateway from '../../lobu/gateway';
import { ArtifactStore } from '../../gateway/files/artifact-store';
import { inputArtifactId } from '../../gateway/files/input-files';
import { prepareOperationFiles, resolveOperationFiles } from '../../operations/file-inputs';
import { describeOperationFailure } from '../../runs/operation-failure';
import { ingestMcpFiles } from '../../mcp-file-inputs';
import { manageOperations } from '../../tools/admin/manage_operations';
import type { ToolContext } from '../../tools/registry';
import { initWorkspaceProvider } from '../../workspace';
import { cleanupTestDatabase, getTestDb } from '../setup/test-db';
import {
  addUserToOrganization,
  createTestAccessToken,
  createTestConnection,
  createTestConnectorDefinition,
  createTestOAuthClient,
  createTestOrganization,
  createTestSession,
  seedOwnerContext,
} from '../setup/test-fixtures';
import { mcpToolsCall, post } from '../setup/test-helpers';

const CONNECTOR = 'demo.file.handoff';

describe('multipart file → operation approval → connector execution', () => {
  let ctx: ToolContext;
  let orgSlug: string;
  let connectionId: number;
  let cookie: string;
  let token: string;
  let deviceToken: string;
  let directory: string;
  let store: ArtifactStore;
  let receiver: Server;
  let uploadUrl: string;

  beforeAll(async () => {
    vi.stubEnv('LOBU_CLOUD_MODE', 'false');
    vi.stubEnv('WORKER_API_TOKEN', '');
    await cleanupTestDatabase();
    await initWorkspaceProvider();
    const seeded = await seedOwnerContext({ orgName: 'File handoff test' });
    ctx = seeded.ctx;
    orgSlug = seeded.org.slug;
    cookie = (await createTestSession(ctx.userId!)).cookieHeader;
    const oauthClient = await createTestOAuthClient();
    token = (await createTestAccessToken(ctx.userId!, ctx.organizationId, oauthClient.client_id)).token;
    deviceToken = (await createTestAccessToken(ctx.userId!, ctx.organizationId, oauthClient.client_id, {
      scope: 'device_worker:run mcp:read mcp:write mcp:admin',
    })).token;
    directory = await mkdtemp(join(tmpdir(), 'lobu-file-handoff-test-'));
    store = new ArtifactStore(directory);
    vi.spyOn(gateway, 'getLobuCoreServices').mockReturnValue({ getArtifactStore: () => store });
    await createTestConnectorDefinition({ key: CONNECTOR, name: 'File handoff test', organization_id: ctx.organizationId });
    const sql = getTestDb();
    await sql`UPDATE connector_definitions SET actions_schema = ${sql.json({ upload: {
      name: 'Upload test image', kind: 'write',
      input_schema: { type: 'object', properties: {
        image: fileInputSchema({ maxBytes: 5 * 1024 * 1024, contentTypes: ['image/png'] }),
        alt_text: { type: 'string' }, rank: { type: 'integer' },
      }, required: ['image'] },
    }, fetch_copy: {
      name: 'Fetch a source file', kind: 'read', outputFiles: 'source-copy',
      input_schema: { type: 'object', properties: {} },
    } })} WHERE organization_id = ${ctx.organizationId} AND key = ${CONNECTOR}`;
    await sql`UPDATE connector_versions SET compiled_code = ${`
      class ConnectorRuntime {
        async sync() { return { items: [] }; }
        async execute(ctx) {
          if (ctx.actionKey === 'fetch_copy') {
            return { success: true, output: { attachments: [{
              filename: 'notice.pdf', mime_type: 'application/pdf', data: Buffer.from('source-bytes').toString('base64'),
            }] } };
          }
          if (!ctx.config.uploadUrl) return { success: true, output: ctx.input };
          const { image, alt_text, rank } = ctx.input;
          const form = new FormData();
          form.append('image', new Blob([Buffer.from(image.base64, 'base64')], { type: image.content_type }), image.filename);
          form.append('alt_text', alt_text);
          form.append('rank', String(rank));
          const response = await fetch(ctx.config.uploadUrl, { method: 'POST', body: form });
          return { success: response.ok, output: await response.json() };
        }
      }
      module.exports = { ConnectorRuntime };
    `} WHERE connector_key = ${CONNECTOR}`;
    connectionId = (await createTestConnection({ organization_id: ctx.organizationId, connector_key: CONNECTOR, created_by: ctx.userId!, visibility: 'private' })).id;
    // Uploads wait for a human because a rule asks: unruled actions run Auto.
    await upsertEntityApprovalPolicy(ctx.organizationId, { resourceClass: 'connector_action', connectorKey: CONNECTOR, effects: { execute: 'approval' } });
    receiver = createServer(async (request, response) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': request.headers['content-type']! } }).formData();
        const file = form.get('image') as File;
        const bytes = Buffer.from(await file.arrayBuffer());
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ filename: file.name, content_type: file.type, size_bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'), alt_text: form.get('alt_text'), rank: form.get('rank') }));
      } catch {
        response.writeHead(500).end('{}');
      }
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    const address = receiver.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP test receiver');
    uploadUrl = `http://127.0.0.1:${address.port}/image`;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (receiver) await new Promise<void>((resolve, reject) => receiver.close((error) => error ? reject(error) : resolve()));
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  async function upload(authCookie = cookie, bytes: Uint8Array = new TextEncoder().encode('photo-bytes')) {
    const form = new FormData();
    form.append('files', new File([new Uint8Array(bytes)], 'photo.png', { type: 'image/png' }));
    return app.fetch(new Request(`http://localhost/api/${orgSlug}/files`, {
      method: 'POST', headers: { Cookie: authCookie }, body: form,
    }), { ENVIRONMENT: 'test', BETTER_AUTH_SECRET: 'test-auth-secret-for-testing-only', RATE_LIMIT_ENABLED: 'false' } as Env);
  }

  async function completeUpload(runId: number) {
    const approval = await post(`/api/${orgSlug}/manage_operations`, { cookie, body: { action: 'approve', run_id: runId } });
    expect(await approval.json()).toMatchObject({ approved: true });
    const workerId = 'file-handoff-test-worker';
    const job = await (await post('/api/workers/poll', { body: { worker_id: workerId, capabilities: {} } })).json();
    expect(job.run_id).toBe(runId);
    const executed = await executeCompiledConnector({
      compiledCode: job.compiled_code,
      job: { mode: 'action', actionKey: job.action_key, runId: String(job.run_id), actionInput: job.action_input, config: job.config ?? {}, env: {}, credentials: {} },
      allowedDomains: [],
    });
    expect(executed.mode).toBe('action');
    if (executed.mode !== 'action') throw new Error('Expected connector action');
    const completed = await post('/api/workers/complete-action', { body: {
      run_id: runId, worker_id: workerId, status: 'success', action_output: executed.output,
    } });
    expect(await completed.json()).toMatchObject({ success: true });
    return executed;
  }

  it('uploads once, queues reusable metadata, and resolves bytes only when a human approves', async () => {
    const response = await upload();
    expect(response.status).toBe(201);
    const { files } = await response.json() as { files: Record<string, unknown>[] };
    const args = { action: 'execute' as const, connection_id: connectionId, operation_key: 'upload', input: { image: files[0], alt_text: 'A test photograph', rank: 1 }, idempotency_key: 'file-handoff-test-once' };
    const queued = await manageOperations(args, {} as Env, ctx) as { run_id: number; status: string };
    expect(queued.status).toBe('pending_approval');
    const [pending] = await getTestDb()`SELECT action_input, run_metadata, status FROM runs WHERE id = ${queued.run_id}`;
    expect(pending.action_input.image).toEqual(files[0]);
    expect(pending.run_metadata.input_files).toHaveLength(1);
    expect(JSON.stringify(pending)).not.toContain('base64');
    const approval = await post(`/api/${orgSlug}/manage_operations`, {
      cookie, body: { action: 'approve', run_id: queued.run_id },
    });
    expect(approval.status).toBe(200);
    expect(await approval.json()).toMatchObject({ approved: true });
    const workerId = 'file-handoff-test-worker';
    const claim = await post('/api/workers/poll', { body: { worker_id: workerId, capabilities: {} } });
    expect(claim.status).toBe(200);
    const job = await claim.json();
    expect(job.run_id).toBe(queued.run_id);
    expect(job.action_input.image.base64).toBe(Buffer.from('photo-bytes').toString('base64'));
    const executed = await executeCompiledConnector({
      compiledCode: job.compiled_code,
      job: { mode: 'action', actionKey: job.action_key, runId: String(job.run_id), actionInput: job.action_input, config: job.config ?? {}, env: {}, credentials: {} },
      allowedDomains: [],
    });
    expect(executed.mode).toBe('action');
    if (executed.mode !== 'action') throw new Error('Expected connector action');
    const completion = await post('/api/workers/complete-action', { body: {
      run_id: queued.run_id, worker_id: workerId, status: 'success', action_output: executed.output,
    } });
    expect(await completion.json()).toMatchObject({ success: true });
    const [completed] = await getTestDb()`SELECT status, action_output FROM runs WHERE id = ${queued.run_id}`;
    expect(completed.status).toBe('completed');
    expect(completed.action_output).toMatchObject({
      image: { base64: Buffer.from('photo-bytes').toString('base64'), filename: 'photo.png', content_type: 'image/png' },
      alt_text: 'A test photograph', rank: 1,
    });
    const replay = await manageOperations(args, {} as Env, ctx);
    expect(replay).toMatchObject({ run_id: queued.run_id, status: 'completed', output: completed.action_output });
    const [{ count }] = await getTestDb()`SELECT COUNT(*)::integer AS count FROM runs WHERE organization_id = ${ctx.organizationId} AND action_key = 'upload'`;
    expect(count).toBe(1);
  });

  it('refuses anonymous multipart uploads', async () => {
    const response = await upload('');
    expect([401, 403]).toContain(response.status);
  });

  it.each(['human', 'device'])('imports host attachments for %s callers through MCP run_sdk ctx.files and an actual connector', async (principal) => {
    const download = vi.spyOn(egress, 'fetchPublicUrl').mockImplementation(async () => new Response('host-photo', { headers: { 'content-type': 'image/png' } }));
    try {
      const result = await mcpToolsCall('run_sdk', {
        files: [{ download_url: 'https://files.example.test/photo.png', file_id: 'file-handoff-fixture', file_name: 'host.png' }],
        file_workspace: orgSlug,
        script: `export default async (ctx, client) => ({ file: ctx.files[0], operation: await client.operations.execute({ connection_id: ${connectionId}, operation_key: 'upload', input: { image: ctx.files[0] } }) })`,
      }, { token: principal === 'device' ? deviceToken : token, orgSlug });
      expect(result.success).toBe(true);
      expect(result.return_value.file).toEqual(result.files[0]);
      const runId = result.return_value.operation.run_id;
      const [run] = await getTestDb()`SELECT action_input, run_metadata FROM runs WHERE id = ${runId}`;
      expect(run.action_input.image).toEqual(result.files[0]);
      expect(run.run_metadata.input_files).toHaveLength(1);
      expect(await completeUpload(runId)).toMatchObject({ mode: 'action', output: {
        image: { base64: Buffer.from('host-photo').toString('base64'), filename: 'host.png', content_type: 'image/png' },
      } });
    } finally { download.mockRestore(); }
  });

  it('files host attachments under an account grant\'s sole live workspace when no file_workspace is named', async () => {
    const download = vi.spyOn(egress, 'fetchPublicUrl').mockImplementation(async () => new Response('host-photo', { headers: { 'content-type': 'image/png' } }));
    const otherOrg = await createTestOrganization({ name: 'File handoff second grant' });
    await addUserToOrganization(ctx.userId!, otherOrg.id, 'member');
    const oauthClient = await createTestOAuthClient();
    const accountToken = async (grantedOrganizationIds: string[]) => (await createTestAccessToken(ctx.userId!, null, oauthClient.client_id, {
      grantedOrganizationIds, scope: 'mcp:read mcp:write',
    })).token;
    const args = {
      files: [{ download_url: 'https://files.example.test/photo.png', file_id: 'file-handoff-sole-grant', file_name: 'sole.png' }],
      script: 'export default async (ctx) => ctx.files.length',
    };
    try {
      const sole = await mcpToolsCall('run_sdk', args, { token: await accountToken([ctx.organizationId]) });
      expect(sole.success, JSON.stringify(sole.error)).toBe(true);
      expect(sole.files).toHaveLength(1);
      expect(sole.return_value).toBe(1);
      // Storing the files is the run's only work there, and it is attributed.
      const [activity] = await getTestDb()`
        SELECT payload_data FROM events
        WHERE organization_id = ${ctx.organizationId} AND metadata->>'event_type' = 'tool_invocation.workspace_activity'
        ORDER BY id DESC LIMIT 1`;
      expect(activity?.payload_data).toMatchObject({ tool_name: 'run_sdk', sdk_methods: ['ctx.files'] });
      // Two live grants and no file_workspace still have no owner.
      await expect(mcpToolsCall('run_sdk', args, { token: await accountToken([ctx.organizationId, otherOrg.id]) }))
        .rejects.toThrow(/file_workspace/);
    } finally { download.mockRestore(); }
  });

  it('denies a device-worker token access to human uploads while preserving session-to-OAuth reuse', async () => {
    const { files } = await (await upload()).json();
    const args = { script: `export default async (ctx, client) => await client.operations.execute(${JSON.stringify({
      connection_id: connectionId, operation_key: 'upload', input: { image: files[0] },
    })})` };
    const denied = await mcpToolsCall('run_sdk', args, { token: deviceToken, orgSlug });
    expect(denied.success).toBe(false);
    expect(denied.error.message).toContain('outside this caller');
    const allowed = await mcpToolsCall('run_sdk', args, { token, orgSlug });
    expect(allowed.success).toBe(true);
    expect(await completeUpload(allowed.return_value.run_id)).toMatchObject({ mode: 'action', output: {
      image: { base64: Buffer.from('photo-bytes').toString('base64') },
    } });
  });

  it('accepts the current workspace slug and granted account targets without widening scoped access', async () => {
    const download = vi.spyOn(egress, 'fetchPublicUrl').mockImplementation(async () => new Response('photo-bytes', { headers: { 'content-type': 'image/png' } }));
    const attachments = [{ download_url: 'https://files.example.test/photo.png', file_id: 'file-handoff-fixture' }];
    try {
      for (const target of [orgSlug, ctx.organizationId]) {
        expect(await ingestMcpFiles(attachments, target, { ...ctx, allowCrossOrg: false })).toHaveLength(1);
      }
      expect(await ingestMcpFiles(attachments, orgSlug, { ...ctx, organizationId: null, memberRole: undefined, allowCrossOrg: true, grantedOrganizationIds: [ctx.organizationId] })).toHaveLength(1);
      const downloads = download.mock.calls.length;
      // Unknown targets stay indistinguishable. An empty grant naming a
      // workspace the caller belongs to gets the OAuth re-consent hint.
      await expect(ingestMcpFiles(attachments, 'other-workspace-test', { ...ctx, allowCrossOrg: false })).rejects.toThrow('unavailable');
      const grantHint = await ingestMcpFiles(attachments, orgSlug, { ...ctx, organizationId: null, allowCrossOrg: true, grantedOrganizationIds: [] }).catch((e) => e);
      expect(String(grantHint.message)).toContain('Reconnect with OAuth consent');
      // A scoped connection naming another workspace the caller belongs to
      // points at /mcp/{slug} instead of the generic answer.
      const otherOrg = await createTestOrganization({ name: 'File handoff other' });
      await addUserToOrganization(ctx.userId!, otherOrg.id, 'member');
      const scopedHint = await ingestMcpFiles(attachments, otherOrg.slug, { ...ctx, allowCrossOrg: false }).catch((e) => e);
      expect(String(scopedHint.message)).toContain(`Reconnect to /mcp/${otherOrg.slug}`);
      expect(download).toHaveBeenCalledTimes(downloads);
    } finally { download.mockRestore(); }
  });

  it('delivers a 5 MiB photo and its metadata through the real isolate multipart transport', async () => {
    const bytes = randomBytes(5 * 1024 * 1024);
    const response = await upload(cookie, bytes);
    expect(response.status).toBe(201);
    const { files } = await response.json() as { files: Record<string, unknown>[] };
    const queued = await manageOperations({ action: 'execute', connection_id: connectionId, operation_key: 'upload',
      input: { image: files[0], alt_text: 'Full size test photograph', rank: 2 } }, {} as Env, ctx) as { run_id: number };
    const approval = await post(`/api/${orgSlug}/manage_operations`, { cookie, body: { action: 'approve', run_id: queued.run_id } });
    expect(await approval.json()).toMatchObject({ approved: true });
    const workerId = 'file-handoff-test-worker';
    const job = await (await post('/api/workers/poll', { body: { worker_id: workerId, capabilities: {} } })).json();
    expect(job.run_id).toBe(queued.run_id);
    const executed = await executeCompiledConnector({
      compiledCode: job.compiled_code,
      job: { mode: 'action', actionKey: job.action_key, runId: String(job.run_id), actionInput: job.action_input, config: { uploadUrl }, env: {}, credentials: {} },
      allowedDomains: ['127.0.0.1'],
    });
    expect(executed).toMatchObject({ mode: 'action', output: {
      filename: 'photo.png', content_type: 'image/png', size_bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), alt_text: 'Full size test photograph', rank: '2',
    } });
    const completed = await post('/api/workers/complete-action', { body: {
      run_id: queued.run_id, worker_id: workerId, status: 'success', action_output: executed.mode === 'action' ? executed.output : {},
    } });
    expect(await completed.json()).toMatchObject({ success: true });
  });

  it('keeps a device-run source-copy file only as long as its link', async () => {
    const queued = await manageOperations({ action: 'execute', connection_id: connectionId, operation_key: 'fetch_copy', input: {} }, {} as Env, ctx) as { run_id: number };
    const before = Date.now();
    const sql = getTestDb();
    const approval = await post(`/api/${orgSlug}/manage_operations`, { cookie, body: { action: 'approve', run_id: queued.run_id } });
    expect(await approval.json()).toMatchObject({ approved: true });
    const workerId = 'file-handoff-test-worker';
    const job = await (await post('/api/workers/poll', { body: { worker_id: workerId, capabilities: {} } })).json();
    expect(job.run_id).toBe(queued.run_id);
    const executed = await executeCompiledConnector({
      compiledCode: job.compiled_code,
      job: { mode: 'action', actionKey: job.action_key, runId: String(job.run_id), actionInput: job.action_input, config: {}, env: {}, credentials: {} },
      allowedDomains: [],
    });
    if (executed.mode !== 'action') throw new Error('Expected connector action');
    // An upstream MCP outage while the device runs the action must not stop it
    // from completing: completion reads the action's declaration, never discovery.
    await sql`UPDATE connector_definitions SET mcp_config = ${sql.json({ upstream_url: 'http://127.0.0.1:9/mcp' })}
      WHERE organization_id = ${ctx.organizationId} AND key = ${CONNECTOR}`;
    try {
      const completed = await post('/api/workers/complete-action', { body: {
        run_id: queued.run_id, worker_id: workerId, status: 'success', action_output: executed.output,
      } });
      expect(await completed.json()).toMatchObject({ success: true });
    } finally {
      await sql`UPDATE connector_definitions SET mcp_config = NULL WHERE organization_id = ${ctx.organizationId} AND key = ${CONNECTOR}`;
    }
    const [run] = await sql`SELECT action_output FROM runs WHERE id = ${queued.run_id}`;
    const [attachment] = run.action_output.attachments as Array<Record<string, unknown>>;
    expect(attachment).toMatchObject({ filename: 'notice.pdf', size_bytes: 'source-bytes'.length });
    const metadata = await store.inspect(String(attachment.artifact_id));
    expect(metadata?.expiresAt).toBeGreaterThanOrEqual(before + 24 * 60 * 60 * 1000);
    expect(await store.sweepExpired(metadata!.expiresAt!)).toEqual({ deleted: 1 });
    expect(await store.inspect(String(attachment.artifact_id))).toBeNull();
  });

  it.each(['missing', 'substituted', 'inline-replaced'])('fails a %s file before handing the approved run to a worker', async (condition) => {
    const { files } = await (await upload()).json() as { files: Record<string, unknown>[] };
    const queued = await manageOperations({ action: 'execute', connection_id: connectionId, operation_key: 'upload', input: { image: files[0] } }, {} as Env, ctx) as { run_id: number };
    let replacement: Record<string, unknown> | undefined;
    if (condition === 'missing') await store.delete(inputArtifactId(files[0])!);
    else if (condition === 'inline-replaced') replacement = {
      base64: Buffer.from('replacement').toString('base64'), filename: 'replacement.png', content_type: 'image/png',
    };
    else replacement = ((await (await upload()).json()) as { files: Record<string, unknown>[] }).files[0];
    const approval = await post(`/api/${orgSlug}/manage_operations`, {
      cookie, body: { action: 'approve', run_id: queued.run_id, ...(replacement ? { input: { image: replacement } } : {}) },
    });
    expect(await approval.json()).toMatchObject({ approved: true });
    const write = vi.spyOn(process.stdout, 'write');
    let logged: string;
    try {
      const dispatch = await post('/api/workers/poll', { body: { worker_id: 'file-handoff-test-worker', capabilities: {} } });
      expect(await dispatch.json()).toMatchObject({ skipped_run_id: queued.run_id });
      logged = write.mock.calls.map(([line]) => String(line)).join('');
    } finally {
      write.mockRestore();
    }
    const [run] = await getTestDb()`SELECT status, error_message, run_metadata->>'error_code' AS code FROM runs WHERE id = ${queued.run_id}`;
    const code = condition === 'missing' ? 'NOT_FOUND' : 'PRECONDITION_FAILED';
    expect(run).toMatchObject({ status: 'failed', code });
    expect(run.error_message).toContain(condition === 'missing' ? 'missing or changed' : 'changed after authorization');

    // The waiting caller is given this fingerprint to cite, so it must name a
    // recorded issue.
    const recorded = logged
      .split('\n')
      .filter((line) => line.includes('"operation_failure"'))
      .map((line) => JSON.parse(line.slice(line.indexOf('{'))));
    const { fingerprint } = describeOperationFailure({ connectorKey: CONNECTOR, operationKey: 'upload', errorMessage: run.error_message, errorCode: code });
    expect(recorded).toEqual([expect.objectContaining({ run_id: queued.run_id, error_fingerprint: fingerprint })]);
  });
});

/**
 * Connector-to-connector file handoff.
 *
 * A connector action publishes its bytes bound `run:<id>`. Feeding that
 * artifact into another connector's `$file` field used to dead-end: the input
 * path reads under `input:<sha256(principal)>` and the store demands an exact
 * binding match. These pin that the boundary itself did not move — adoption
 * happens only for a run the caller could `get_run`, and only by copying.
 */
describe('adopting a run-produced artifact as connector file input', () => {
  let ctx: ToolContext;
  let otherCtx: ToolContext;
  let directory: string;
  let store: ArtifactStore;
  const schema = { type: 'object', properties: { image: fileInputSchema({ maxBytes: 1024, contentTypes: ['image/png'] }) } };
  const BYTES = Buffer.from('run-produced-bytes');

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'run-adopt-'));
    store = new ArtifactStore(directory);
    ctx = (await seedOwnerContext()).ctx;
    otherCtx = (await seedOwnerContext()).ctx;
  });

  afterAll(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  /** A completed action run in `organizationId`, plus an artifact bound to it. */
  async function runWithArtifact(organizationId: string) {
    const sql = getTestDb();
    const [row] = await sql`
      INSERT INTO runs (organization_id, run_type, status, action_output, created_at, completed_at)
      VALUES (${organizationId}, 'action', 'completed', ${sql.json({})}, NOW(), NOW())
      RETURNING id
    ` as unknown as Array<{ id: number }>;
    const runId = Number(row.id);
    const published = await store.publish({
      buffer: BYTES,
      filename: 'downloaded.png',
      contentType: 'image/png',
      publicGatewayUrl: 'http://localhost/lobu',
      binding: `run:${runId}`,
    });
    return { runId, artifactId: published.artifactId };
  }

  const fileRef = (artifactId: string) => ({ image: { $file: `lobu://file/${artifactId}` } });

  it('adopts a file this caller produced, as a copy that leaves the run artifact intact', async () => {
    const { runId, artifactId } = await runWithArtifact(ctx.organizationId!);

    const prepared = await prepareOperationFiles(fileRef(artifactId), schema, ctx, store);

    // The claim names a NEW artifact, bound to the caller, with identical bytes.
    const adoptedId = prepared.claims[0]!.artifactId;
    expect(adoptedId).not.toBe(artifactId);
    expect(prepared.claims[0]!.binding).toMatch(/^input:[0-9a-f]{64}$/);
    expect(prepared.claims[0]!.sha256).toBe(createHash('sha256').update(BYTES).digest('hex'));
    expect(inputArtifactId(prepared.input.image)).toBe(adoptedId);

    // The run's own artifact still exists under its own binding: adoption is a
    // copy, so the run's output is not mutated and neither side's cleanup can
    // delete the other's file.
    const original = await store.read(artifactId, { binding: `run:${runId}` });
    expect(original?.bytes).toEqual(BYTES);

    // Preparation reserves a reference without copying bytes before admission.
    expect(await store.inspect(adoptedId)).toBeNull();
    await prepared.publishAdoptions();
    // And the adopted copy resolves to the same bytes on execution.
    const resolved = await resolveOperationFiles(prepared.input, JSON.parse(JSON.stringify({ input_files: prepared.claims })), store);
    expect((resolved as { image: { base64: string } }).image.base64).toBe(BYTES.toString('base64'));
  });

  it('refuses a run in another organization', async () => {
    const { artifactId } = await runWithArtifact(otherCtx.organizationId!);
    await expect(prepareOperationFiles(fileRef(artifactId), schema, ctx, store))
      .rejects.toThrow('outside this caller');
  });

  it('refuses an artifact bound to a run that does not exist', async () => {
    const published = await store.publish({
      buffer: BYTES,
      filename: 'orphan.png',
      contentType: 'image/png',
      publicGatewayUrl: 'http://localhost/lobu',
      binding: 'run:987654321',
    });
    await expect(prepareOperationFiles(fileRef(published.artifactId), schema, ctx, store))
      .rejects.toThrow('outside this caller');
  });

  // A field gate that rejects must reject BEFORE the copy is published.
  // Otherwise the caller is left owning an artifact in their own `input:`
  // namespace that no claim references and no cleanup reaches — storage charged
  // to them for a file the operation refused.
  it('publishes no copy when the field rejects the content type', async () => {
    const { runId, artifactId } = await runWithArtifact(ctx.organizationId!);
    const before = await readdir(directory);

    const pdfOnly = {
      type: 'object',
      properties: { image: fileInputSchema({ maxBytes: 1024, contentTypes: ['application/pdf'] }) },
    };
    await expect(prepareOperationFiles(fileRef(artifactId), pdfOnly, ctx, store))
      .rejects.toThrow('is not accepted by this connector field');

    // No new artifact on disk, and the run's own file is untouched.
    expect((await readdir(directory)).sort()).toEqual(before.sort());
    const original = await store.read(artifactId, { binding: `run:${runId}` });
    expect(original?.bytes).toEqual(BYTES);
  });

  // The binding namespace is the boundary; only `run:` is adoptable. An event
  // artifact stays unreachable, so this cannot become a way to launder a feed's
  // stored attachment into an agent's own input namespace.
  it('refuses an event-bound artifact', async () => {
    const published = await store.publish({
      buffer: BYTES,
      filename: 'event.png',
      contentType: 'image/png',
      publicGatewayUrl: 'http://localhost/lobu',
      binding: `event:${ctx.organizationId}:connection:1:origin-1`,
    });
    await expect(prepareOperationFiles(fileRef(published.artifactId), schema, ctx, store))
      .rejects.toThrow('outside this caller');
  });
});
