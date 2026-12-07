import { resolveRunConnectorPolicy } from '../../../authz/operation-run-policy';
import { generateSecureToken, hashToken } from '../../../auth/oauth/utils';
import * as browserResources from '../../../connectors/browser-resource';
import { handleExecute } from '../../../tools/admin/manage_operations/handlers/execute';
import { verifyBrowserConnection } from '../../../tools/admin/helpers/verify-browser-connection';
import { deriveBrowserActionContext } from '../../../worker-api/browser-action-context';
import { authorizeRecoveryAction, claimSourceBrowser, finishSourceBrowser, saveSourceBrowserTab, sourceRecoveryHash, SOURCE_BROWSER_RETENTION_MS } from '../../../lib/browser-recovery';
import * as browserRecovery from '../../../lib/browser-recovery';
import { createSourceReadBridge } from '../../../lib/source-read-bridge';
import { COMPILE_CONFIG_HASH } from '@lobu/connector-worker/compile';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../../index';
import { upsertEntityApprovalPolicy } from '../../../authz/entity-policy';
import { sweepAbandonedDeviceFeedReadRuns } from '../../../scheduled/check-stalled-executions';
import { manageConnections } from '../../../tools/admin/manage_connections';
import { manageAuthProfiles } from '../../../tools/admin/manage_auth_profiles';
import { ensureLiveBrowserProfile } from '../../../utils/live-browser-profile';
import { createAuthProfile } from '../../../utils/auth-profiles';
import { initWorkspaceProvider } from '../../../workspace';
import * as connectionWrites from '../../../utils/connections';
import * as notifications from '../../../notifications/triggers';
import { createConnectorOperationRun } from '../../../runs/queue-service';
import { dispatchChromeActionToExtension, resolveOnlineChromeConnection, TARGET_BROWSER_CONNECTION_INPUT_KEY } from '../../../worker-api/dispatch-chrome-action';
import { upsertConnectorDefinitionRecords } from '../../../utils/connector-definition-install';
import { connectionBrowserResource } from '../../../connectors/browser-resource';
import { handleListAvailable } from '../../../tools/admin/manage_operations/handlers/list-available';
import { qualifiedOperationKey } from '../../../tools/admin/manage_operations/handlers/shared';
import { manageFeeds } from '../../../tools/admin/manage_feeds';
import { manageAutomations } from '../../../tools/admin/manage_automations';
import { getContent } from '../../../tools/get_content/handler';
import * as sourceFeedPage from '../../../lib/source-feed-page';
import type { ToolContext } from '../../../tools/registry';
import { compileConnectorSource, extractConnectorMetadata } from '../../../utils/connector-compiler';
import * as inlineAttachments from '../../../utils/inline-attachments';
import { deviceManifestHash, type DeviceConnectorManifest } from '../../../worker-api/device-manifests';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import { addUserToOrganization, createTestAgent, createTestOrganization, createTestUser } from '../../setup/test-fixtures';
import { post } from '../../setup/test-helpers';
import { serveWorkerJobs } from '../../setup/worker-poll';
import * as sourceListeners from '../../../runs/source-feed-listener';
import * as sourceNotifications from '../../../runs/feed-notifications';
import * as cloudCredentials from '../../../connect/cloud-credential';
import * as connectorCode from '../../../utils/ensure-connector-installed';
import { sourceFeedScopeKey } from '../../../runs/source-feed-subscriptions';
import { runAutomationScriptTask } from '../../../automations/script-task';

const SOURCE_KEY = 'browser-read-fixture';
const VERSION = '0.0.1';
const WORKER_ID = 'browser-source-read-worker';
const PROBE_URL = 'https://source.example/account';
const SOURCE = `
  import { defineConnector } from '@lobu/connector-sdk';
  export default defineConnector({
    key: '${SOURCE_KEY}', name: 'Browser read fixture', version: '${VERSION}',
    authSchema: { methods: [{ type: 'none' }] },
    automationEvents: [{ key: 'message.created', label: 'New message', resourceType: 'message' }],
    browser: { origins: ['https://source.example'] },
    actions: { inspect: { name: 'Inspect', kind: 'read', execute: async () => ({ success: true, output: {} }) } },
    feeds: { items: {
      key: 'items', name: 'Items',
      webhook: { mode: 'trigger', events: ['message.created'] },
      observe: async (ctx) => {
        await ctx.browser.dispatch('feed_listen', {});
      },
      read: async (ctx) => {
        if (ctx.query === 'plain') return { rows: [{ id: 'plain' }], hasMore: false };
        const dispatcher = ctx.browser;
        if (!dispatcher) throw new Error('source read has no browser grant');
        if (ctx.config.synthetic_recovery) {
          const tab = await dispatcher.dispatch('navigate', { url: 'about:blank', new_tab: true, retain_on_interruption: true });
          try {
            const page = await dispatcher.dispatch('evaluate', { tab_id: tab.tab_id, expression: ctx.query });
            return { rows: page.rows, hasMore: false };
          } finally {
            if (!ctx.config.synthetic_host_cleanup) await dispatcher.dispatch('close_tab', { tab_id: tab.tab_id });
          }
        }
        const tab = ctx.config.navigate_to_account === true
          ? await dispatcher.dispatch('navigate', { url: '${PROBE_URL}', persistent: true, wait_for_load: true })
          : undefined;
        const page = await dispatcher.dispatch('evaluate', { ...(tab ? { tab_id: tab.tab_id } : {}), expression: ctx.query });
        return { rows: page.rows, hasMore: false };
      },
    } },
  });
`;
const CHROME: DeviceConnectorManifest = {
  key: 'chrome', name: 'Chrome fixture', version: VERSION,
  required_capability: 'browser.debugger', runtime: { platforms: ['chrome-extension'] },
  auth_schema: { methods: [{ type: 'none' }] }, feeds_schema: {},
  actions_schema: {
    evaluate: { key: 'evaluate', name: 'Evaluate', kind: 'read' },
    navigate: { key: 'navigate', name: 'Navigate', kind: 'write' },
    list_tabs: { key: 'list_tabs', name: 'List tabs', kind: 'read' },
    focus_tab: { key: 'focus_tab', name: 'Focus tab', kind: 'write' },
    close_tab: { key: 'close_tab', name: 'Close', kind: 'write' },
    screenshot: { key: 'screenshot', name: 'Screenshot', kind: 'read' },
    feed_listen: { key: 'feed_listen', name: 'Listen', kind: 'read' },
  },
};
const CHROME_HASH = deviceManifestHash(CHROME);
const ROWS = [{ id: 'source-item', text: 'private browser source result' }];
/** Read budget, and the deadline for the worker loop that serves the read. */
const READ_TIMEOUT_MS = 15_000;
let orgId: string;
let userId: string;
let deviceId: string;
let connectionId: number;
let feedId: number;
let compiled: Awaited<ReturnType<typeof compileConnectorSource>>;

function context(): ToolContext {
  return { organizationId: orgId, userId, memberRole: 'owner', scopes: ['mcp:read', 'mcp:write', 'mcp:admin'] } as ToolContext;
}

async function read(ctx = context(), query = 'private query'): Promise<Record<string, any>> {
  return manageFeeds({ action: 'read_feeds', reads: [{ feed_id: feedId, query, limit: 2 }], timeout_ms: READ_TIMEOUT_MS }, {} as Env, ctx) as Promise<Record<string, any>>;
}

function pollBrowser(appVersion = '9.9.0', workerId = WORKER_ID): Promise<Record<string, any> | null> {
  return post('/api/workers/poll', { body: {
    worker_id: workerId, platform: 'chrome-extension', app_version: appVersion,
    capabilities: { 'browser.debugger': true, 'browser.tabs': true },
  } }).then((response) => {
    expect(response.status).toBe(200);
    return response.json();
  });
}

/** The real worker poll/complete routes carry observations across DB connections. */
async function answerBrowser(reading: Promise<Record<string, any>>, answer = true, identity: string | null = 'fixture-account', workerId = WORKER_ID): Promise<number | undefined> {
  return serveWorkerJobs<number>({ until: reading, deadlineMs: READ_TIMEOUT_MS, poll: () => pollBrowser(undefined, workerId), handle: async (job) => {
    if (!['evaluate', 'navigate', 'focus_tab'].includes(job.operation_key)) return undefined;
    const probe = job.operation_key !== 'evaluate' || job.action_input.expression === 'self_probe';
    if (job.operation_key === 'focus_tab') expect(job.action_input).toMatchObject({ tab_id: 77, draw_attention: true });
    if (!probe) expect(job.action_input).toMatchObject({ expression: 'private query' });
    if (!answer) return { done: job.run_id };
    const completion = await post('/api/workers/complete-action', { body: {
      run_id: job.run_id, worker_id: workerId, status: 'success', action_output: job.operation_key === 'navigate' ? {tab_id: 77} : job.operation_key === 'focus_tab' ? {focused: true, tab_id: 77} : probe ? {value: identity ? {accountId: identity} : null} : {
        rows: ROWS, attachments: [{ filename: 'private.txt', data: Buffer.from('private bytes').toString('base64'), mime_type: 'text/plain' }],
      },
    } });
    expect(completion.status).toBe(200);
    return probe ? undefined : { done: job.run_id };
  } });
}

async function waitForChild() {
  const sql = getTestDb();
  await expect.poll(async () => Number((await sql`SELECT count(*) AS n FROM runs
    WHERE organization_id = ${orgId} AND action_key = 'evaluate'`)[0].n)).toBe(1);
  return (await sql`SELECT * FROM runs WHERE organization_id = ${orgId} AND action_key = 'evaluate'`)[0];
}

async function expectScrubbed() {
  const sql = getTestDb();
  await expect.poll(async () => Number((await sql`SELECT count(*) AS n FROM runs WHERE organization_id = ${orgId}
    AND (status IN ('pending', 'running', 'claimed') OR action_output IS NOT NULL
      OR action_input->>'scrubbed' IS DISTINCT FROM 'true')`)[0].n)).toBe(0);
  expect(JSON.stringify(await sql`SELECT action_input, action_output, error_message FROM runs WHERE organization_id = ${orgId}`)).not.toContain('private');
}

describe('compiled browser source reads', () => {
  beforeAll(async () => { await initWorkspaceProvider(); compiled = await compileConnectorSource(SOURCE); });
  beforeEach(async () => {
    await cleanupTestDatabase();
    const sql = getTestDb();
    const org = await createTestOrganization({ name: 'Browser source fixture' });
    orgId = org.id;
    const user = await createTestUser({ email: 'browser-source@example.test' });
    userId = user.id;
    await addUserToOrganization(userId, orgId, 'owner');
    await sql`UPDATE organization SET metadata = ${sql.json({ personal_org_for_user_id: userId })} WHERE id = ${orgId}`;
    const [device] = await sql`INSERT INTO device_workers
      (user_id, worker_id, platform, app_version, capabilities, label, organization_id, last_seen_at, connector_manifests)
      VALUES (${userId}, ${WORKER_ID}, 'chrome-extension', '9.9.0', ${sql.json(['browser.debugger', 'browser.tabs'])},
        'Browser fixture', ${orgId}, NOW(), ${sql.json({ chrome: { manifest: CHROME, manifest_hash: CHROME_HASH, received_at: new Date().toISOString() } })}) RETURNING id`;
    deviceId = device.id;
    for (const key of [SOURCE_KEY, 'chrome']) {
      const isChrome = key === 'chrome';
      await sql`INSERT INTO connector_definitions
        (key, name, version, organization_id, status, runtime, required_capability, feeds_schema, actions_schema, auth_schema, automation_events, browser)
        VALUES (${key}, ${key}, ${VERSION}, ${orgId}, 'active', ${isChrome ? sql.json(CHROME.runtime!) : null},
          ${isChrome ? 'browser.debugger' : null}, ${sql.json(isChrome ? {} : { items: { key: 'items', operations: ['read'], webhook: { mode: 'trigger', events: ['message.created'] } } })},
          ${sql.json(isChrome ? CHROME.actions_schema! : (await extractConnectorMetadata(compiled.compiledCode)).actions!)}, ${sql.json({ methods: [{ type: 'none' }] })},
          ${sql.json(isChrome ? [] : [{ key: 'message.created', label: 'New message', resourceType: 'message' }])}, ${isChrome ? null : sql.json((await extractConnectorMetadata(compiled.compiledCode)).browser!)})`;
      await sql`INSERT INTO connector_versions
        (organization_id, connector_key, version, compiled_code, compiled_code_hash, compile_config_hash, source_code, source_path)
        VALUES (${orgId}, ${key}, ${VERSION}, ${isChrome ? null : compiled.compiledCode},
          ${isChrome ? CHROME_HASH : compiled.compiledCodeHash}, ${isChrome ? null : COMPILE_CONFIG_HASH}, ${isChrome ? null : SOURCE},
          ${isChrome ? 'device-manifest://chrome-extension/chrome@0.0.1' : null})`;
      const [connection] = await sql`INSERT INTO connections
        (organization_id, connector_key, slug, status, visibility, device_worker_id, created_by)
        VALUES (${orgId}, ${key}, ${key}, 'active', 'private', ${deviceId}::uuid, ${userId}) RETURNING id`;
      if (!isChrome) connectionId = Number(connection.id);
    }
    const [feed] = await sql`INSERT INTO feeds (organization_id, connection_id, feed_key, status, config)
      VALUES (${orgId}, ${connectionId}, 'items', 'active', '{}'::jsonb) RETURNING id`;
    feedId = Number(feed.id);
    await upsertEntityApprovalPolicy(orgId, { resourceClass: 'connector_action', connectorKey: SOURCE_KEY,
      operationCategory: 'read', effects: { execute: 'auto' } });
  });
  afterAll(cleanupTestDatabase);
  afterEach(() => vi.restoreAllMocks());

  it.each([
    { home: 'legacy', targeted: false },
    { home: 'legacy', targeted: true },
    { home: 'departed', targeted: false },
    { home: 'departed', targeted: true },
  ])('executes a browser operation after selecting a $home personal-fleet device (targeted=$targeted)', async ({ home, targeted }) => {
    const sql = getTestDb();
    const departed = home === 'departed' ? await createTestOrganization({ name: 'Departed browser home' }) : null;
    if (departed) {
      await addUserToOrganization(userId, departed.id, 'member');
      await sql`DELETE FROM member WHERE "organizationId" = ${departed.id} AND "userId" = ${userId}`;
    }
    await sql`UPDATE device_workers SET organization_id = ${departed?.id ?? null} WHERE id = ${deviceId}::uuid`;
    await sql`UPDATE connections SET device_worker_id = NULL WHERE id = ${connectionId}`;
    expect(await manageConnections({ action: 'update', connection_id: connectionId, device_worker_id: deviceId }, {} as Env, context()))
      .toMatchObject({ connection: { device_worker_id: deviceId } });
    const [chrome] = await sql`SELECT id FROM connections WHERE organization_id = ${orgId} AND connector_key = 'chrome'`;
    if (departed) {
      await sql`INSERT INTO connections
        (organization_id, connector_key, slug, status, visibility, device_worker_id, created_by)
        VALUES (${departed.id}, 'chrome', 'departed-chrome', 'active', 'private', ${deviceId}::uuid, ${userId})`;
      expect(await resolveOnlineChromeConnection(departed.id, sql, { preferredDeviceWorkerId: deviceId })).toBeNull();
    }
    // Without an explicit target, exercise healing an unpinned Chrome lane as
    // well as the data connection's selected browser dependency.
    if (!targeted) await sql`UPDATE connections SET device_worker_id = NULL WHERE id = ${chrome.id}`;
    const parent = await createConnectorOperationRun({ organizationId: orgId, connectionId, connectorKey: SOURCE_KEY,
      operationKey: 'inspect', operationInput: {}, approvalMode: 'device', policyPrincipalKind: 'user', createdByUserId: userId });
    expect(parent).toMatchObject({ status: 'pending', errorCode: null });
    await sql`UPDATE runs SET status = 'running', claimed_by = 'synthetic-connector-worker', claimed_at = NOW() WHERE id = ${parent.runId}`;
    const controller = new AbortController();
    const operation = dispatchChromeActionToExtension({ organizationId: orgId, parentRunId: parent.runId,
      actionKey: 'evaluate', actionInput: { expression: 'private query',
        ...(targeted ? { [TARGET_BROWSER_CONNECTION_INPUT_KEY]: Number(chrome.id) } : {}) },
      visibilityUserId: userId, abortSignal: controller.signal });
    try {
      // Wait before polling: a poll repairs legacy device homes, which would
      // conceal execution checks that reject the device immediately after selection.
      const child = await waitForChild();
      expect(child.target_device_worker_id).toBe(deviceId);
      expect(Number(child.connection_id)).toBe(Number(chrome.id));
      expect(await answerBrowser(operation)).toBe(Number(child.id));
      expect(await operation).toMatchObject({ status: 'completed', output: { rows: ROWS } });
    } finally { controller.abort(); await operation; }
  });

  it.each(['team-home', 'foreign-owner'])('rejects a saved browser binding that now has a %s boundary', async (change) => {
    const sql = getTestDb();
    if (change === 'team-home') {
      const team = await createTestOrganization({ name: 'Current browser team' });
      await addUserToOrganization(userId, team.id, 'member');
      await sql`UPDATE device_workers SET organization_id = ${team.id} WHERE id = ${deviceId}::uuid`;
    } else {
      const other = await createTestUser({ email: 'other-browser-owner@example.test' });
      await sql`UPDATE device_workers SET user_id = ${other.id}, organization_id = NULL WHERE id = ${deviceId}::uuid`;
    }
    expect((await connectionBrowserResource(orgId, connectionId))?.deviceWorkerId).toBeNull();
    expect(await resolveOnlineChromeConnection(orgId, sql, { preferredDeviceWorkerId: deviceId })).toBeNull();
    const parent = await createConnectorOperationRun({ organizationId: orgId, connectionId, connectorKey: SOURCE_KEY,
      operationKey: 'inspect', operationInput: {}, approvalMode: 'device', policyPrincipalKind: 'user', createdByUserId: userId });
    expect(parent).toMatchObject({ status: 'failed', errorCode: 'PRECONDITION_FAILED' });
  });

  it.each(['auto', 'approval', 'deny', 'archived', 'creator', 'ownership'])('rechecks scheduled source authority before any browser claim: %s', async (change) => {
    const sql = getTestDb();
    const [automation] = await sql`WITH next_id AS (SELECT nextval('automations_id_seq')::integer AS id)
      INSERT INTO automations (id, automation_group_id, organization_id, created_by, name, slug, triggers)
      SELECT id, id, ${orgId}, ${userId}, 'Scheduled source fixture', 'scheduled-source-fixture', '[]'::jsonb FROM next_id RETURNING id`;
    const reading = read({ ...context(), userId: null, memberRole: null, actingAutomationId: Number(automation.id) });
    const child = await waitForChild();
    const revoked = change !== 'auto';
    if (change === 'approval' || change === 'deny') await upsertEntityApprovalPolicy(orgId, { resourceClass: 'connector_action', connectorKey: SOURCE_KEY, operationCategory: 'read', effects: { execute: change } });
    if (change === 'archived') await sql`UPDATE automations SET status = 'archived' WHERE id = ${automation.id}`;
    if (change === 'creator' || change === 'ownership') {
      const other = await createTestUser({ email: 'new-source-owner@example.test' });
      await addUserToOrganization(other.id, orgId, 'owner');
      if (change === 'creator') await sql`UPDATE automations SET created_by = ${other.id} WHERE id = ${automation.id}`;
      else await sql`UPDATE connections SET created_by = ${other.id} WHERE id = ${connectionId}`;
    }
    const executed = await answerBrowser(reading);
    if (revoked) expect(executed).toBeUndefined();
    expect((await reading).results[0].ok).toBe(!revoked);
    if (revoked) expect((await sql`SELECT status FROM runs WHERE id = ${child.id}`)[0].status).toBe('cancelled');
    await expectScrubbed();
  });

  it('publishes only read capability while preserving listener setup', async () => {
    expect((await extractConnectorMetadata(compiled.compiledCode)).feeds).toMatchObject({
      items: { operations: ['read'], webhook: { mode: 'trigger', events: ['message.created'] } },
    });
  });

  it.each(['notification receipts', 'observation reconciliation'])('keeps browser polling available when %s fails', async (phase) => {
    const failed = phase === 'notification receipts'
      ? vi.spyOn(sourceNotifications, 'receiveFeedNotifications')
      : vi.spyOn(sourceListeners, 'reconcileSourceFeedListeners');
    failed.mockRejectedValueOnce(new Error('Synthetic source activity failure'));
    const response = await post('/api/workers/poll', { body: {
      worker_id: WORKER_ID, platform: 'chrome-extension', app_version: '9.9.0', capacity_available: 0,
      capabilities: { 'browser.debugger': true, 'browser.tabs': true },
      feed_notifications: phase === 'notification receipts'
        ? [{ feed_id: feedId, connection_id: connectionId, feed_key: 'items', changed: true, notification_id: 'synthetic-poll-notice' }]
        : [],
    } });
    expect(failed).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ next_poll_seconds: 10, page_activations: [] });
    expect(body.feed_notification_receipts).toBeUndefined();
  });

  it('recovers a public browser binding without resuming paused feeds', async () => {
    const sql = getTestDb();
    await sql`UPDATE connections SET device_worker_id = NULL WHERE id = ${connectionId}`;
    await sql`UPDATE feeds SET status = 'paused' WHERE id = ${feedId}`;
    const metadata = await extractConnectorMetadata(compiled.compiledCode);
    await upsertConnectorDefinitionRecords({ sql, organizationId: orgId, metadata,
      versionScope: 'organization', versionRecord: { compiledCode: compiled.compiledCode, compiledCodeHash: compiled.compiledCodeHash,
        compileConfigHash: COMPILE_CONFIG_HASH, sourceCode: SOURCE, sourcePath: null } });
    expect((await sql`SELECT status FROM connections WHERE id = ${connectionId}`)[0].status).toBe('pending_auth');
    expect(await manageConnections({ action: 'update', connection_id: connectionId, device_worker_id: deviceId }, {} as Env, context()))
      .toMatchObject({ action: 'update', connection: { status: 'pending_auth', device_worker_id: deviceId } });
    expect(await manageConnections({ action: 'test', connection_id: connectionId }, {} as Env, context()))
      .toMatchObject({ status: 'ok' });
    expect((await sql`SELECT status FROM connections WHERE id = ${connectionId}`)[0].status).toBe('active');
    expect((await sql`SELECT status FROM feeds WHERE id = ${feedId}`)[0].status).toBe('paused');
  });

  it.each([
    { failures: 0, rejectDuringSetup: false, editDuringSetup: false, cleanupFails: false },
    { failures: 0, rejectDuringSetup: false, editDuringSetup: true, cleanupFails: false },
    { failures: 2, rejectDuringSetup: false, editDuringSetup: false, cleanupFails: false },
    { failures: 2, rejectDuringSetup: true, editDuringSetup: false, cleanupFails: false },
    { failures: 2, rejectDuringSetup: false, editDuringSetup: false, cleanupFails: true },
  ])('runs compiled observation through browser claim/completion and recovery: %j', async ({ failures, rejectDuringSetup, editDuringSetup, cleanupFails }) => {
    const sql = getTestDb();
    if (cleanupFails) vi.spyOn(browserRecovery, 'finishSourceBrowser').mockRejectedValue(new Error('Synthetic settlement failure'));
    const agent = await createTestAgent({ organizationId: orgId, ownerUserId: userId });
    const [automation] = await sql`WITH next_id AS (SELECT nextval('automations_id_seq')::integer AS id)
      INSERT INTO automations (id, automation_group_id, organization_id, managed_agent_id, created_by, name, slug, triggers)
      SELECT id, id, ${orgId}, ${agent.agentId}, ${userId}, 'Observation fixture', 'source-observation-fixture',
        ${sql.json([{ kind: 'event', connector_key: SOURCE_KEY, connection_id: connectionId,
          event_types: ['message.created'], execution: 'turn', active_run: 'queue', output: 'silent' }])}
      FROM next_id RETURNING id`;
    const [version] = await sql`INSERT INTO automation_versions (automation_id, version, name, prompt, created_by)
      VALUES (${automation.id}, 1, 'Observation fixture', 'Read only the referenced source item.', ${userId}) RETURNING id`;
    await sql`UPDATE automations SET current_version_id = ${version.id} WHERE id = ${automation.id}`;
    const script = `export default async (ctx, client) => {
      const result = await client.feeds.readMany({ reads: [{ feed_id: ${feedId}, query: 'private query' }] });
      const page = result.results[0];
      if (!page.ok) throw new Error('Source read failed: ' + page.error);
      return { message_count: page.rows.length, character_count: page.rows[0].text.length };
    };`;
    await sql`UPDATE automations SET execution_config = ${sql.json({ executor: { kind: 'script', source: script } })}
      WHERE id = ${automation.id}`;
    await sql`UPDATE feeds SET consecutive_failures = ${failures}, next_run_at = now() + interval '1 hour',
      last_error = ${failures ? 'Synthetic prior source failure' : null} WHERE id = ${feedId}`;
    const resolveCode = connectorCode.resolveConnectorCodeForKey;
    const startedBeforeResolution: boolean[] = [];
    vi.spyOn(connectorCode, 'resolveConnectorCodeForKey').mockImplementation(async (...args) => {
      const [state] = await sql`SELECT next_run_at <= now() AS started FROM feeds WHERE id = ${feedId}`;
      startedBeforeResolution.push(state.started);
      return resolveCode(...args);
    });
    const observed = sourceListeners.runSourceFeedListener({ organizationId: orgId, feedId });
    if (editDuringSetup) {
      await expect.poll(async () => (await sql`SELECT id FROM runs
        WHERE organization_id = ${orgId} AND action_key = 'feed_listen'`).length).toBe(1);
      const updated = await manageFeeds({ action: 'update_feed', feed_id: feedId, config: { scope: 'new' } }, {} as Env, context());
      expect(updated).not.toHaveProperty('error');
    }
    let scopeKey = '';
    const ack = { binding_id: 'synthetic-observation-binding', epoch: 'synthetic-epoch', records: [{ id: 'source-item', revision: 1 }] };
    const answered = await serveWorkerJobs<boolean>({ until: observed, deadlineMs: READ_TIMEOUT_MS, poll: () => pollBrowser(), handle: async (job) => {
      if (job.operation_key === 'feed_listen') {
        expect(job.feed_context).toMatchObject({ feed_id: feedId, connection_id: connectionId, dry_run: false });
        scopeKey = job.feed_context.subscription.scope_key;
        expect.soft(scopeKey).toBe(sourceFeedScopeKey({}, VERSION));
        expect((await sql`SELECT next_run_at <= now() AS due FROM feeds WHERE id = ${feedId}`)[0].due).toBe(true);
        if (rejectDuringSetup) {
          await sourceNotifications.receiveFeedNotifications(sql, [{
            feed_id: feedId, connection_id: connectionId, feed_key: 'items', changed: true,
            notification_id: 'synthetic-invalid-during-setup', subscription: {
              scope_key: scopeKey, binding_id: ack.binding_id, epoch: ack.epoch, needs_rebind: false,
              records: [{ revision: 1, payload: { id: 'bad-page', events: [
                { id: 'bad-event', event_type: 'undeclared', resource_ref: 'bad-source' },
              ] } }],
            },
          }], deviceId, [orgId]);
        }
        const completed = await post('/api/workers/complete-action', { body: {
          run_id: job.run_id, worker_id: WORKER_ID, status: 'success', action_output: {
            listening: true,
          },
        } });
        expect(completed.status).toBe(200);
        return { done: true };
      }
      return undefined;
    } });
    expect(startedBeforeResolution).toEqual([true]);
    if (cleanupFails) {
      await expect(observed).rejects.toThrow('Synthetic settlement failure');
      expect((await sql`SELECT consecutive_failures, last_error IS NOT NULL AS failed, next_run_at > now() AS deferred
        FROM feeds WHERE id = ${feedId}`)[0]).toMatchObject({ consecutive_failures: failures + 1, failed: true, deferred: true });
      return;
    }
    await observed;
    expect(answered).toBe(true);
    const [setupState] = await sql`SELECT consecutive_failures, last_error, next_run_at > now() AS deferred
      FROM feeds WHERE id = ${feedId}`;
    expect.soft(setupState.consecutive_failures).toBe(failures + Number(rejectDuringSetup));
    if (rejectDuringSetup) {
      expect(setupState.last_error).toBeTruthy();
      expect(setupState.deferred).toBe(true);
      expect(await sql`SELECT id FROM runs WHERE run_type = 'automation'`).toHaveLength(0);
      return;
    }
    expect(setupState.last_error).toBeNull();
    if (!editDuringSetup) {
      // The setup completed, but the next poll may still omit its binding.
      // Completing its queue task must not turn that omission into a tight loop.
      await sql`UPDATE runs SET status = 'completed' WHERE action_key = 'source-feed-listener'`;
      const setupTasks = await sql`SELECT id FROM runs WHERE action_key = 'source-feed-listener'`;
      expect.soft((await sql`SELECT next_run_at > now() AS cooling_down FROM feeds WHERE id = ${feedId}`)[0].cooling_down).toBe(true);
      await sourceListeners.reconcileSourceFeedListeners(sql, deviceId, [orgId], []);
      await sourceListeners.reconcileSourceFeedListeners(sql, deviceId, [orgId], []);
      expect.soft(await sql`SELECT id FROM runs WHERE action_key = 'source-feed-listener'`).toHaveLength(setupTasks.length);
    }
    const notification = await post('/api/workers/poll', { body: {
      worker_id: WORKER_ID, platform: 'chrome-extension', app_version: '9.9.0',
      capabilities: { 'browser.debugger': true, 'browser.tabs': true },
      feed_notifications: [{ feed_id: feedId, connection_id: connectionId, feed_key: 'items',
        notification_id: 'synthetic-delivery', changed: true, subscription: {
          scope_key: scopeKey, binding_id: ack.binding_id, epoch: ack.epoch, needs_rebind: false,
          records: [{ revision: 1, payload: { id: 'source-item',
            events: [{ id: 'message-1', event_type: 'message.created', resource_type: 'message', resource_ref: 'source-item' }],
            checkpoint: { previous: null, next: { after: 1 } },
          } }],
        } }],
    } });
    expect(notification.status).toBe(200);
    if (editDuringSetup) {
      expect((await notification.json()).feed_notification_receipts).toEqual([
        expect.objectContaining({ active: false }),
      ]);
      expect(await sql`SELECT id FROM runs WHERE run_type = 'automation'`).toHaveLength(0);
      expect((await sql`SELECT checkpoint FROM feeds WHERE id = ${feedId}`)[0].checkpoint).toBeNull();
      return;
    }
    expect((await notification.json()).feed_notification_receipts).toEqual([
      expect.objectContaining({ active: true, ack }),
    ]);
    const [feed] = await sql`SELECT checkpoint, items_collected, schedule, next_run_at, consecutive_failures FROM feeds WHERE id = ${feedId}`;
    expect(feed.checkpoint).toEqual({ cursor: { after: 1 } });
    expect(Number(feed.items_collected)).toBe(0);
    expect(feed.schedule).toBeNull();
    expect(feed.next_run_at).toBeNull();
    expect(feed.consecutive_failures).toBe(0);
    expect(await sql`SELECT id FROM events WHERE organization_id = ${orgId}`).toHaveLength(0);
    const activations = await sql`SELECT id FROM runs WHERE organization_id = ${orgId} AND run_type = 'automation'`;
    expect(activations).toHaveLength(1);
    const steps = await sql`SELECT action_input, action_output, status FROM runs WHERE organization_id = ${orgId} AND run_type = 'action'`;
    expect(steps).toHaveLength(2);
    expect(steps.every(step => step.status === 'completed' && step.action_output === null && step.action_input.scrubbed)).toBe(true);

    const sourceRunId = Number(activations[0].id);
    expect(await sql`SELECT id FROM runs WHERE parent_run_id = ${sourceRunId} AND action_key = 'automation-script'`)
      .toHaveLength(1); // Observation dispatches immediately, without a scheduler tick.
    const [scriptTask] = await sql`UPDATE runs SET status = 'claimed', claimed_by = 'synthetic-script-worker', claimed_at = now()
      WHERE parent_run_id = ${sourceRunId} AND action_key = 'automation-script' RETURNING id`;
    const executing = runAutomationScriptTask({ organizationId: orgId, automationId: Number(automation.id), sourceRunId },
      { ENVIRONMENT: 'test', DATABASE_URL: process.env.DATABASE_URL } as Env, Number(scriptTask.id));
    await answerBrowser(executing.then(() => ({})));
    await executing;
    const [completed] = await sql`SELECT status, action_output FROM runs WHERE id = ${sourceRunId}`;
    expect(completed).toEqual({ status: 'completed', action_output: { message_count: 1, character_count: ROWS[0].text.length } });
    const retained = await sql`SELECT action_input, action_output, error_message FROM runs WHERE organization_id = ${orgId}`;
    expect(JSON.stringify(retained)).not.toContain(ROWS[0].text);
    expect(await sql`SELECT id FROM events WHERE organization_id = ${orgId}`).toHaveLength(0);
    // Revocation removes the delegated private-feed access as well as the listener.
    await sql`UPDATE automations SET status = 'archived' WHERE id = ${automation.id}`;
    const denied = await read({ ...context(), userId: null, actingAutomationId: Number(automation.id) });
    expect(denied.results[0]).toMatchObject({ ok: false, error_code: 'NOT_FOUND' });
  }, 30_000);

  it('reads through Chrome without retaining results, filters, events, or sync state', async () => {
    const materialize = vi.spyOn(inlineAttachments, 'materializeActionOutputAttachments');
    const reading = read();
    await answerBrowser(reading);
    const result = await reading;
    expect(result.results).toEqual([{ feed_id: feedId, ok: true, rows: ROWS, columns: [] }]);
    const sql = getTestDb();
    const runs = await sql`SELECT status, action_input, action_output FROM runs WHERE organization_id = ${orgId} ORDER BY id`;
    expect(runs).toHaveLength(2);
    expect(runs.every((run) => run.status === 'completed' && run.action_output === null)).toBe(true);
    expect(JSON.stringify(runs)).not.toContain('private');
    const [events] = await sql`SELECT count(*)::int AS n FROM events WHERE organization_id = ${orgId}`;
    expect(events.n).toBe(0);
    const [feed] = await sql`SELECT checkpoint, last_sync_at, last_sync_status FROM feeds WHERE id = ${feedId}`;
    expect(feed).toEqual({ checkpoint: null, last_sync_at: null, last_sync_status: null });
    expect(materialize).not.toHaveBeenCalled();
  });

  it('keeps non-browser compiled reads free of operation runs', async () => {
    expect((await read(context(), 'plain')).results).toEqual([{ feed_id: feedId, ok: true, rows: [{ id: 'plain' }], columns: [] }]);
    expect(await getTestDb()`SELECT id FROM runs WHERE organization_id = ${orgId}`).toHaveLength(0);
  });

  it('rejects a private feed before creating browser authority for another user', async () => {
    const other = await createTestUser({ email: 'other-browser@example.test' });
    await addUserToOrganization(other.id, orgId, 'member');
    const result = await read({ ...context(), userId: other.id });
    expect(result.results[0]).toMatchObject({ ok: false, error_code: 'NOT_FOUND' });
    expect(await getTestDb()`SELECT id FROM runs WHERE organization_id = ${orgId}`).toHaveLength(0);
  });

  it.each(['agent', 'automation'] as const)('keeps %s authority and a payload-free policy veto', async (kind) => {
    const sql = getTestDb();
    const agent = await createTestAgent({ organizationId: orgId, agentId: 'source-reader', ownerUserId: userId });
    let automationId: number | undefined;
    if (kind === 'automation') {
      const [automation] = await sql`WITH next_id AS (SELECT nextval('automations_id_seq')::integer AS id)
        INSERT INTO automations (id, automation_group_id, organization_id, managed_agent_id, created_by, name, slug)
        SELECT id, id, ${orgId}, ${agent.agentId}, ${userId}, 'Browser source fixture', 'browser-source-fixture'
        FROM next_id RETURNING id`;
      automationId = Number(automation.id);
    }
    await upsertEntityApprovalPolicy(orgId, { resourceClass: 'connector_action', connectorKey: 'chrome',
      principalKind: 'agent', principalId: agent.agentId, effects: { execute: 'deny' } });
    const result = await read({ ...context(), agentId: agent.agentId, actingAutomationId: automationId });
    expect(result.results[0].ok).toBe(false);
    const runs = await sql`SELECT status, policy_principal_kind, policy_principal_id FROM runs WHERE organization_id = ${orgId} ORDER BY id`;
    expect(runs).toHaveLength(2);
    expect(runs.every((run) => run.policy_principal_kind === kind
      && run.policy_principal_id === (automationId ? `automation:${automationId}` : agent.agentId))).toBe(true);
    expect(runs[1].status).toBe('cancelled');
    await expectScrubbed();
    const events = await sql`SELECT * FROM events WHERE organization_id = ${orgId}`;
    expect(events).toHaveLength(1);
    expect(events[0].interaction_input).toBeNull();
    expect(JSON.stringify(events)).not.toContain('private');
  });

  it('rechecks source visibility before a queued browser step is claimed', async () => {
    const sql = getTestDb();
    const reading = read();
    const child = await waitForChild();
    const other = await createTestUser({ email: 'new-source-owner@example.test' });
    await sql`UPDATE connections SET created_by = ${other.id} WHERE id = ${connectionId}`;
    await answerBrowser(reading);
    expect((await reading).results[0].ok).toBe(false);
    expect((await sql`SELECT status FROM runs WHERE id = ${child.id}`)[0].status).toBe('cancelled');
    await expectScrubbed();
  });

  it.each([false, true])('keeps the verified requester when selecting another Automation (session: %s)', async (hasSession) => {
    const sql = getTestDb();
    const agent = await createTestAgent({ organizationId: orgId, agentId: 'restricted-reader', ownerUserId: userId });
    const otherAgent = await createTestAgent({ organizationId: orgId, agentId: 'source-owner', ownerUserId: userId });
    const automationIds: number[] = [];
    for (const owner of [otherAgent.agentId, agent.agentId]) {
      const [automation] = await sql`WITH next_id AS (SELECT nextval('automations_id_seq')::integer AS id)
        INSERT INTO automations (id, automation_group_id, organization_id, managed_agent_id, created_by, name, slug, sources)
        SELECT id, id, ${orgId}, ${owner}, ${userId}, 'Source authority fixture', ${owner},
          ${sql.json([{ name: 'items', query: `@feed:${feedId}` }])}
        FROM next_id RETURNING id`;
      automationIds.push(Number(automation.id));
    }
    await sql`UPDATE connector_definitions SET feeds_schema = ${sql.json({
      items: { key: 'items', operations: ['read'], readWindowAxis: 'source_at' },
    })} WHERE organization_id = ${orgId} AND key = ${SOURCE_KEY}`;
    const stop = new Error('Stopped at source reader');
    const pageRead = vi.spyOn(sourceFeedPage, 'readSourceFeedPage').mockRejectedValue(stop);
    const controller = new AbortController();
    const actingAutomationId = hasSession ? automationIds[1] : undefined;
    const sourceContext = { chatAccess: 'member' as const };
    await expect(getContent({
      automation_id: automationIds[0], since: '2026-01-01', until: '2026-01-02',
    }, {} as Env, {
      ...context(), agentId: agent.agentId, actingAutomationId, sourceContext, abortSignal: controller.signal,
    })).rejects.toThrow('Stopped at source reader');
    expect(pageRead).toHaveBeenCalledWith(
      expect.objectContaining({ feed_id: feedId }), 30_000,
      { organizationId: orgId, principal: userId, agentId: agent.agentId, chatAccess: 'member', personalMemoryPrincipal: null },
      controller.signal, actingAutomationId,
    );
  });

  it('carries the caller chat tier into the live reads of a claimed Automation window', async () => {
    const sql = getTestDb();
    const [automation] = await sql`WITH next_id AS (SELECT nextval('automations_id_seq')::integer AS id)
      INSERT INTO automations (id, automation_group_id, organization_id, created_by, name, slug, sources, next_window_start)
      SELECT id, id, ${orgId}, ${userId}, 'Claimed source fixture', 'claimed-source-' || id,
        ${sql.json([{ name: 'items', query: `@feed:${feedId}` }])}, now() - interval '2 days'
      FROM next_id RETURNING id`;
    await sql`UPDATE connector_definitions SET feeds_schema = ${sql.json({
      items: { key: 'items', operations: ['read'], readWindowAxis: 'source_at' },
    })} WHERE organization_id = ${orgId} AND key = ${SOURCE_KEY}`;
    const pageRead = vi.spyOn(sourceFeedPage, 'readSourceFeedPage').mockRejectedValue(new Error('Stopped at source reader'));
    try {
      await manageAutomations(
        { action: 'claim_next_window', automation_id: String(automation.id) },
        {} as Env,
        { ...context(), sourceContext: { platform: 'slack', chatAccess: 'org_shared' } },
      ).catch(() => undefined);
      expect(pageRead).toHaveBeenCalled();
      expect(pageRead.mock.calls[0][2]).toMatchObject({ organizationId: orgId, chatAccess: 'org_shared' });
    } finally {
      pageRead.mockRestore();
      await sql`DELETE FROM runs WHERE automation_id = ${automation.id}`;
      await sql`DELETE FROM automations WHERE id = ${automation.id}`;
    }
  });

  it('settles a failed source promptly while an orphaned browser dispatch is pending', async () => {
    const controller = new AbortController();
    const bridge = createSourceReadBridge({ id: feedId, connection_id: connectionId, connector_key: SOURCE_KEY,
      feed_key: 'items', pinned_version: null, definition_version: VERSION, selected_artifact_hash: compiled.compiledCodeHash },
    { scope: { organizationId: orgId, principal: userId }, feedId, deadlineAt: Date.now() + 5000,
      requestHash: sourceRecoveryHash({ feedId, artifact: compiled.compiledCodeHash }) }, controller.signal);
    let dispatch: Promise<unknown> | undefined;
    let requiredAbort = false;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(bridge.run(async () => {
        dispatch = bridge.onChromeDispatch('evaluate', { expression: 'private query' }).catch(() => undefined);
        await waitForChild();
        watchdog = setTimeout(() => { requiredAbort = true; controller.abort(); }, 2000);
        throw new Error('Synthetic source failure');
      })).rejects.toThrow('Synthetic source failure');
      expect(requiredAbort).toBe(false);
      await expectScrubbed();
    } finally {
      clearTimeout(watchdog);
      controller.abort();
      await dispatch;
    }
  });

  it('cancels a claimed step and ignores a late completion without publishing artifacts', async () => {
    const materialize = vi.spyOn(inlineAttachments, 'materializeActionOutputAttachments');
    const controller = new AbortController();
    const reading = read({ ...context(), abortSignal: controller.signal });
    const childId = await answerBrowser(reading, false);
    expect(childId).toBeDefined();
    controller.abort();
    expect((await reading).results[0]).toMatchObject({ ok: false, error_code: 'UPSTREAM_TIMEOUT', retryable: true });
    await expectScrubbed();
    const response = await post('/api/workers/complete-action', { body: {
      run_id: childId, worker_id: WORKER_ID, status: 'success', action_output: {
        rows: ROWS, attachments: [{ filename: 'private.txt', data: Buffer.from('private bytes').toString('base64'), mime_type: 'text/plain' }],
      },
    } });
    expect(await response.json()).toMatchObject({ success: false, reason: 'already_finalized' });
    await expectScrubbed();
    const sql = getTestDb();
    expect(materialize).not.toHaveBeenCalled();
    expect(await sql`SELECT id FROM events WHERE organization_id = ${orgId}`).toHaveLength(0);
  });

  it('guides the caller when a paired browser step is still pending at the read deadline', async () => {
    const reading = manageFeeds({
      action: 'read_feeds', reads: [{ feed_id: feedId, query: 'private query', limit: 2 }], timeout_ms: 3000,
    }, {} as Env, context()) as Promise<Record<string, any>>;
    expect(await answerBrowser(reading, false)).toBeDefined();

    const failure = (await reading).results[0];
    expect(failure).toMatchObject({
      ok: false, error_code: 'UPSTREAM_TIMEOUT', retryable: true,
      error: expect.stringMatching(/\blist_tabs\b/),
    });
    expect(failure.interruption).toBeUndefined();
    expect(failure.rows).toBeUndefined();
    await expectScrubbed();
  });

  it('tells the device owner about a site grant the browser refuses after the read closed its step', async () => {
    const sql = getTestDb();
    // The extension completes with its own device token, as a paired browser does.
    const token = `owl_pat_${generateSecureToken(24)}`;
    await sql`INSERT INTO personal_access_tokens (token_hash, token_prefix, user_id, organization_id, name, scope, worker_id, created_at, updated_at)
      VALUES (${hashToken(token)}, ${token.slice(0, 12)}, ${userId}, ${orgId}, 'Synthetic browser', 'device_worker:run', ${WORKER_ID}, NOW(), NOW())`;
    const reading = manageFeeds({
      action: 'read_feeds', reads: [{ feed_id: feedId, query: 'private query', limit: 2 }], timeout_ms: 3000,
    }, {} as Env, context()) as Promise<Record<string, any>>;
    const childId = await answerBrowser(reading, false);
    expect(childId).toBeDefined();
    expect((await reading).results[0]).toMatchObject({ ok: false, error_code: 'UPSTREAM_TIMEOUT' });
    const closed = async () => (await sql`SELECT status, action_output, run_metadata->>'error_code' AS error_code
      FROM runs WHERE id = ${childId}`)[0];
    await expect.poll(async () => (await closed()).status).toBe('timeout');
    const before = await closed();

    // The browser held the step for the owner's grant longer than the read
    // waited, so its refusal arrives after the read gave up.
    const refuse = () => post('/api/workers/complete-action', { token, body: {
      run_id: childId, worker_id: WORKER_ID, status: 'failed', error_code: 'PRECONDITION_FAILED',
      error_message: 'Lobu for Chrome can\'t access https://source.example yet.',
      action_output: { device_grant: { kind: 'site_access', subject: 'https://source.example' } },
    } });
    for (const _attempt of [1, 2]) {
      const response = await refuse();
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ success: false, reason: 'already_finalized' });
    }
    // The closed step is not rewritten, and the owner hears about it once.
    expect(await closed()).toEqual(before);
    const reminders = await sql`SELECT nt.user_id, e.metadata->>'resource_id' AS resource_id
      FROM events e JOIN notification_targets nt ON nt.event_id = e.id
      WHERE e.organization_id = ${orgId} AND e.metadata->>'_lobu_idempotency_key' LIKE 'device_grant:%'`;
    expect(reminders).toEqual([{ user_id: userId, resource_id: String(childId) }]);
  });

  it('recovers abandoned running parents and browser payloads at their persisted deadline', async () => {
    const sql = getTestDb();
    const reading = read();
    const childId = await answerBrowser(reading, false);
    await sql`UPDATE runs SET expires_at = now() - interval '1 second',
      action_input = action_input || ${sql.json({ scrubbed: true, feed_key: 'private filter' })},
      action_output = CASE WHEN id = ${childId} THEN NULL ELSE ${sql.json({ private: 'orphaned rows' })} END
      WHERE organization_id = ${orgId}`;
    expect(await sweepAbandonedDeviceFeedReadRuns(sql)).toBe(2);
    expect((await reading).results[0].ok).toBe(false);
    await expectScrubbed();
    expect((await sql`SELECT status FROM runs WHERE id = ${childId}`)[0].status).toBe('timeout');
    expect(await sweepAbandonedDeviceFeedReadRuns(sql)).toBe(0);
  });
  async function liveDefinition() {
    const sql = getTestDb();
    await sql`UPDATE connector_definitions SET auth_schema = ${sql.json({methods:[{type:'browser',mode:'live'}]})},
      browser = ${sql.json({origins:['https://source.example'],accountProbe:{url:PROBE_URL,expression:'self_probe'}})}, supports_execute = true
      WHERE organization_id = ${orgId} AND key = ${SOURCE_KEY}`;
    await upsertEntityApprovalPolicy(orgId, { resourceClass:'connector_action',connectorKey:SOURCE_KEY,effects:{execute:'auto'} });
  }

  it.each([
    { status: 'pending_auth', rebind: false },
    { status: 'pending_auth', rebind: true },
    { status: 'active', rebind: false },
  ])('routes a delegated site-access reminder for a $status source (rebind=$rebind)', async ({ status, rebind }) => {
    await liveDefinition();
    const sql = getTestDb();
    const profile = await ensureLiveBrowserProfile({ organizationId: orgId, connectorKey: SOURCE_KEY, deviceWorkerId: deviceId, userId });
    await sql`UPDATE auth_profiles SET status = ${status},
      auth_data = ${sql.json(status === 'active' ? { mode: 'live', account_id: 'fixture-account' } : { mode: 'live' })}
      WHERE id = ${profile.id}`;
    await sql`UPDATE connections SET status = ${status}, auth_profile_id = ${profile.id} WHERE id = ${connectionId}`;
    const checking = verifyBrowserConnection(connectionId, context());
    const childId = await serveWorkerJobs<number>({ until: checking, deadlineMs: READ_TIMEOUT_MS, poll: () => pollBrowser(), handle: async (job) => {
      const [run] = await sql`SELECT c.connector_key, c.status, parent.connection_id AS source_connection_id,
        parent.action_key, r.executed_by_device_worker_id
        FROM runs r JOIN connections c ON c.id = r.connection_id
        JOIN runs parent ON parent.id = r.parent_run_id WHERE r.id = ${job.run_id}`;
      expect(run).toMatchObject({ connector_key: 'chrome', status: 'active', source_connection_id: connectionId,
        action_key: 'verify_browser', executed_by_device_worker_id: deviceId });
      if (rebind) {
        const otherOwner = await createTestUser({ email: 'other-browser-owner@example.test' });
        await addUserToOrganization(otherOwner.id, orgId, 'member');
        const [otherDevice] = await sql`INSERT INTO device_workers (user_id, worker_id, platform, capabilities, organization_id)
          VALUES (${otherOwner.id}, 'other-browser-worker', 'chrome-extension', '["browser.debugger"]'::jsonb, ${orgId}) RETURNING id`;
        await sql`UPDATE connections SET device_worker_id = ${otherDevice.id}::uuid WHERE organization_id = ${orgId}`;
      }
      const response = await post('/api/workers/complete-action', { body: {
        run_id: job.run_id, worker_id: WORKER_ID, status: 'failed', error_code: 'PRECONDITION_FAILED',
        action_output: { device_grant: { kind: 'site_access', subject: 'https://source.example' } },
      } });
      expect(response.status).toBe(200);
      return { done: job.run_id };
    } });
    expect(childId).toBeDefined();
    expect(await checking).toMatchObject({ status: 'failed' });
    const reminders = await sql`SELECT nt.user_id, e.metadata->>'resource_type' AS resource_type,
      e.metadata->>'resource_id' AS resource_id, e.metadata->>'resource_url' AS resource_url
      FROM events e JOIN notification_targets nt ON nt.event_id = e.id
      WHERE e.organization_id = ${orgId} AND e.metadata->>'_lobu_idempotency_key' LIKE 'device_grant:%'`;
    expect(reminders).toEqual([expect.objectContaining({ user_id: userId,
      resource_type: status === 'pending_auth' ? 'connection' : 'run',
      resource_id: String(status === 'pending_auth' ? connectionId : childId),
      ...(status === 'pending_auth' ? { resource_url: expect.stringContaining(`/connectors/${SOURCE_KEY}/${connectionId}`) } : {}),
    })]);
  });

  it('verifies a pending browser connection without a custom action handler', async () => {
    await liveDefinition();
    const sql = getTestDb();
    await sql`UPDATE connector_definitions SET supports_execute = false
      WHERE organization_id = ${orgId} AND key = ${SOURCE_KEY}`;
    await sql`DELETE FROM feeds WHERE id = ${feedId}`;
    await sql`DELETE FROM connections WHERE id = ${connectionId}`;
    const creating = manageConnections({ action: 'create', connector_key: SOURCE_KEY, device_worker_id: deviceId }, {} as Env, context()) as Promise<Record<string, any>>;
    await answerBrowser(creating, true, null);
    const result = await creating;
    expect(result).toMatchObject({ status: 'setup_required' });
    const id = Number(result.connection_id);
    const available = await handleListAvailable({ action: 'list_available', connection_id: id }, context());
    expect(available).toMatchObject({ operations: expect.arrayContaining([
      expect.objectContaining({ operation_key: 'verify_browser', executable: true }),
    ]) });
    const checking = manageConnections({ action: 'test', connection_id: id }, {} as Env, context()) as Promise<Record<string, any>>;
    await answerBrowser(checking);
    expect(await checking).toMatchObject({ status: 'ok' });
    expect((await sql`SELECT status FROM connections WHERE id = ${id}`)[0].status).toBe('active');
    expect(await sql`SELECT id FROM runs WHERE organization_id = ${orgId}
      AND action_key = 'verify_browser' AND status = 'completed'`).toHaveLength(1);
  });

  it.each(['create', 'connect'] as const)('%s requires browser selection before creating any connection or auth profile', async (action) => {
    await liveDefinition();
    const sql = getTestDb();
    const result = await manageConnections({action,connector_key:SOURCE_KEY}, {} as Env, context());
    expect(result).toMatchObject({status:'setup_required',setup_family:'browser',next_action:'pair_browser'});
    expect(new URL(String((result as Record<string, unknown>).install_url)).hostname).toBe('chromewebstore.google.com');
    expect(await sql`SELECT id FROM auth_profiles WHERE organization_id = ${orgId}`).toHaveLength(0);
    expect(await sql`SELECT id FROM connections WHERE organization_id = ${orgId} AND connector_key = ${SOURCE_KEY}`).toHaveLength(1);
  });

  it('requires the scoped-origin extension before declaring a browser usable', async () => {
    const sql = getTestDb();
    await sql`UPDATE device_workers SET app_version = '0.9.1' WHERE id = ${deviceId}::uuid`;
    const available = await handleListAvailable({action:'list_available',connection_id:connectionId},context());
    expect(available).toMatchObject({operations:expect.arrayContaining([expect.objectContaining({operation_key:'verify_browser',executable:false})])});
    expect(await manageConnections({action:'test',connection_id:connectionId}, {} as Env, context())).toMatchObject({ status:'warning',message:expect.stringContaining('0.9.2'),error_code:'PRECONDITION_FAILED',retryable:false });
    expect(await sql`SELECT id FROM runs WHERE organization_id = ${orgId} AND connector_key = 'chrome'`).toHaveLength(0);
  });

  it('upgrades a legacy connection to pending setup without enabling or pausing its feeds', async () => {
    const sql = getTestDb();
    await sql`UPDATE feeds SET status = 'paused' WHERE id = ${feedId}`;
    const metadata = await extractConnectorMetadata(compiled.compiledCode);
    await upsertConnectorDefinitionRecords({ sql, organizationId: orgId,
      metadata: { ...metadata, authSchema: { methods: [{type:'browser',mode:'live'}] },
        browser: {origins:['https://source.example'], accountProbe:{url:'https://source.example/account',expression:'self_probe'}} },
      versionScope: 'organization', versionRecord: { compiledCode: compiled.compiledCode, compiledCodeHash: compiled.compiledCodeHash,
        compileConfigHash: COMPILE_CONFIG_HASH, sourceCode: SOURCE, sourcePath: null } });
    expect((await sql`SELECT status FROM connections WHERE id = ${connectionId}`)[0].status).toBe('pending_auth');
    expect((await sql`SELECT status FROM feeds WHERE id = ${feedId}`)[0].status).toBe('paused');
    expect(await sql`SELECT id FROM auth_profiles WHERE organization_id = ${orgId}`).toHaveLength(0);
  });

  it.each([
    { name: 'managed OAuth without a browser', managedBy: { org: 'synthetic-cloud' }, pinned: false, oauth: true, allModes: false, status: 'active' },
    { name: 'managed OAuth with scrape affinity', managedBy: { org: 'synthetic-cloud' }, pinned: true, oauth: true, allModes: false, status: 'active' },
    { name: 'empty managed organization', managedBy: { org: '   ' }, pinned: false, oauth: true, allModes: false, status: 'pending_auth' },
    { name: 'invalid managed organization', managedBy: { org: 123 }, pinned: false, oauth: true, allModes: false, status: 'pending_auth' },
    { name: 'unbound legacy connection', managedBy: null, pinned: false, oauth: true, allModes: false, status: 'pending_auth' },
    { name: 'browser-only connector with managed config', managedBy: { org: 'synthetic-cloud' }, pinned: false, oauth: false, allModes: false, status: 'pending_auth' },
    { name: 'managed OAuth missing an unconditional browser', managedBy: { org: 'synthetic-cloud' }, pinned: false, oauth: true, allModes: true, status: 'pending_auth' },
    { name: 'managed OAuth with an unconditional browser', managedBy: { org: 'synthetic-cloud' }, pinned: true, oauth: true, allModes: true, status: 'active' },
  ])('definition refresh preserves the selected auth mode: $name', async ({ managedBy, pinned, oauth, allModes, status }) => {
    const sql = getTestDb();
    await sql`UPDATE connections SET config = ${sql.json({ managedBy })}, device_worker_id = ${pinned ? deviceId : null}::uuid
      WHERE id = ${connectionId}`;
    const metadata = await extractConnectorMetadata(compiled.compiledCode);
    await upsertConnectorDefinitionRecords({ sql, organizationId: orgId,
      metadata: { ...metadata, authSchema: { methods: [
        ...(oauth ? [{ type: 'oauth', provider: 'synthetic' }] : []), { type: 'browser', mode: 'live' },
      ] }, browser: allModes ? { origins: ['https://source.example'] } : {
        origins: ['https://source.example'], authMethods: ['browser'],
        accountProbe: { url: 'https://source.example/account', expression: 'self_probe' },
      } },
      versionScope: 'organization', versionRecord: { compiledCode: compiled.compiledCode, compiledCodeHash: compiled.compiledCodeHash,
        compileConfigHash: COMPILE_CONFIG_HASH, sourceCode: SOURCE, sourcePath: null } });
    expect((await sql`SELECT status, auth_profile_id FROM connections WHERE id = ${connectionId}`)[0]).toMatchObject({ status, auth_profile_id: null });
    expect((await sql`SELECT status FROM feeds WHERE id = ${feedId}`)[0].status).toBe('active');
    if (status === 'active' && !allModes) {
      expect(await connectionBrowserResource(orgId, connectionId)).toBeNull();
      expect(await handleListAvailable({ action: 'list_available', connection_id: connectionId }, context())).toMatchObject({
        operations: expect.arrayContaining([expect.objectContaining({ operation_key: 'inspect', executable: true })]),
      });
    }
  });

  it.each([
    { config: { managedBy: null }, replace_config: false },
    { config: { managedBy: { org: '   ' } }, replace_config: false },
    { config: {}, replace_config: true },
  ])('requires a live account when an update removes managed OAuth: %j', async (update) => {
    const sql = getTestDb();
    const config = { managedBy: { org: 'synthetic-cloud' } };
    await sql`UPDATE connections SET config = ${sql.json(config)} WHERE id = ${connectionId}`;
    await sql`UPDATE connector_definitions SET auth_schema = ${sql.json({ methods: [
      { type: 'oauth', provider: 'synthetic' }, { type: 'browser', mode: 'live' },
    ] })}, browser = ${sql.json({ origins: ['https://source.example'], authMethods: ['browser'],
      accountProbe: { url: 'https://source.example/account', expression: 'self_probe' } })}
      WHERE organization_id = ${orgId} AND key = ${SOURCE_KEY}`;
    expect(await manageConnections({ action: 'update', connection_id: connectionId, ...update }, {} as Env, context()))
      .toMatchObject({ error: 'Choose a live browser account bound to this Chrome profile.' });
    expect((await sql`SELECT config, status, auth_profile_id FROM connections WHERE id = ${connectionId}`)[0])
      .toMatchObject({ config, status: 'active', auth_profile_id: null });
  });

  it.each([
    { changePin: false, addManaged: false },
    { changePin: true, addManaged: false },
    { changePin: false, addManaged: true },
    { changePin: true, addManaged: true },
  ])('keeps managed OAuth active when updating browser affinity: %j', async ({ changePin, addManaged }) => {
    const sql = getTestDb();
    const config = { managedBy: { org: 'synthetic-cloud' } };
    await sql`UPDATE connections SET config = ${sql.json(addManaged ? {} : config)} WHERE id = ${connectionId}`;
    await sql`UPDATE connector_definitions SET auth_schema = ${sql.json({ methods: [
      { type: 'oauth', provider: 'synthetic' }, { type: 'browser', mode: 'live' },
    ] })}, browser = ${sql.json({ origins: ['https://source.example'], authMethods: ['browser'],
      accountProbe: { url: 'https://source.example/account', expression: 'self_probe' } })}
      WHERE organization_id = ${orgId} AND key = ${SOURCE_KEY}`;
    const nextDevice = changePin ? (await sql`INSERT INTO device_workers
      (user_id, worker_id, platform, app_version, capabilities, organization_id, last_seen_at, connector_manifests)
      SELECT user_id, 'synthetic-other-browser', platform, app_version, capabilities, organization_id, NOW(), connector_manifests
      FROM device_workers WHERE id = ${deviceId} RETURNING id`)[0].id : deviceId;
    const updated = await manageConnections({ action: 'update', connection_id: connectionId,
      device_worker_id: nextDevice, ...(addManaged ? { config } : {}) }, {} as Env, context());
    expect(updated).toMatchObject({ connection: { status: 'active', auth_profile_id: null, device_worker_id: nextDevice } });
    expect((await sql`SELECT status, auth_profile_id, config FROM connections WHERE id = ${connectionId}`)[0])
      .toMatchObject({ status: 'active', auth_profile_id: null, config });
    expect(await sql`SELECT id FROM auth_profiles WHERE organization_id = ${orgId} AND profile_kind = 'browser_session'`).toHaveLength(0);
    expect((await sql`SELECT status FROM feeds WHERE id = ${feedId}`)[0].status).toBe('active');
    expect(await connectionBrowserResource(orgId, connectionId)).toBeNull();
  });

  it.each([false, true])('rejects a concurrent managed-auth mode change before browser provisioning (initially managed: %s)', async (managed) => {
    const sql = getTestDb();
    const managedConfig = { managedBy: { org: 'synthetic-cloud' } };
    await sql`UPDATE connections SET config = ${sql.json(managed ? managedConfig : {})} WHERE id = ${connectionId}`;
    await sql`UPDATE connector_definitions SET auth_schema = ${sql.json({ methods: [
      { type: 'oauth', provider: 'synthetic' }, { type: 'browser', mode: 'live' },
    ] })}, browser = ${sql.json({ origins: ['https://source.example'], authMethods: ['browser'],
      accountProbe: { url: 'https://source.example/account', expression: 'self_probe' } })}
      WHERE organization_id = ${orgId} AND key = ${SOURCE_KEY}`;
    vi.spyOn(connectionWrites, 'connectionSlugTaken').mockImplementationOnce(async () => {
      await sql`UPDATE connections SET config = ${sql.json(managed ? {} : managedConfig)} WHERE id = ${connectionId}`;
      return false;
    });
    expect(await manageConnections({ action: 'update', connection_id: connectionId,
      slug: 'synthetic-renamed-account', device_worker_id: deviceId }, {} as Env, context()))
      .toMatchObject({ error: expect.stringContaining('configuration changed during the update') });
    expect((await sql`SELECT status, auth_profile_id, slug FROM connections WHERE id = ${connectionId}`)[0])
      .toMatchObject({ status: 'active', auth_profile_id: null, slug: SOURCE_KEY });
    expect(await sql`SELECT id FROM auth_profiles WHERE organization_id = ${orgId} AND profile_kind = 'browser_session'`).toHaveLength(0);
  });

  it('managed OAuth admission and updates enforce an OAuth-scoped browser requirement', async () => {
    vi.spyOn(cloudCredentials, 'resolveCloudCredential').mockResolvedValue(null);
    const sql = getTestDb();
    await sql`UPDATE connector_definitions SET auth_schema = ${sql.json({ methods: [
      { type: 'oauth', provider: 'synthetic' }, { type: 'browser', mode: 'live' },
    ] })}, browser = ${sql.json({ origins: ['https://source.example'], authMethods: ['oauth'] })}
      WHERE organization_id = ${orgId} AND key = ${SOURCE_KEY}`;
    await sql`DELETE FROM feeds WHERE id = ${feedId}`;
    await sql`DELETE FROM connections WHERE id = ${connectionId}`;
    const config = { managedBy: { org: 'synthetic-cloud' } };
    expect(await manageConnections({ action: 'create', connector_key: SOURCE_KEY, config }, {} as Env, context()))
      .toMatchObject({ status: 'setup_required', setup_family: 'browser', next_action: 'pair_browser' });
    expect(await sql`SELECT id FROM connections WHERE organization_id = ${orgId} AND connector_key = ${SOURCE_KEY}`).toHaveLength(0);
    const created = await manageConnections({ action: 'create', connector_key: SOURCE_KEY, config, device_worker_id: deviceId }, {} as Env, context()) as Record<string, any>;
    expect(created).toMatchObject({ connection: { status: 'active', auth_profile_id: null, device_worker_id: deviceId } });
    expect(await manageConnections({ action: 'update', connection_id: Number(created.connection.id), device_worker_id: null }, {} as Env, context()))
      .toMatchObject({ error: expect.stringContaining('browser binding cannot be removed') });
    expect((await sql`SELECT device_worker_id FROM connections WHERE id = ${created.connection.id}`)[0].device_worker_id).toBe(deviceId);
  });

  it.each([
    ['create', 'different-account', 'AUTH_INVALID'],
    ['connect', 'different-account', 'AUTH_INVALID'],
    ['create', null, 'AUTH_MISSING'],
    ['connect', null, 'AUTH_MISSING'],
  ] as const)('%s preserves its verified account and notifies once for %s (%s)', async (action, identity, code) => {
    const notify = vi.spyOn(notifications, 'notifyBrowserAuthExpired').mockResolvedValue();
    await liveDefinition();
    const sql = getTestDb();
    await sql`DELETE FROM feeds WHERE id = ${feedId}`;
    await sql`DELETE FROM connections WHERE id = ${connectionId}`;
    const creating = manageConnections({action,connector_key:SOURCE_KEY,device_worker_id:deviceId}, {} as Env, context()) as Promise<Record<string, any>>;
    await answerBrowser(creating);
    const result = await creating;
    expect(result).toMatchObject(action === 'create' ? {action,connection:{status:'active',device_worker_id:deviceId,visibility:'private'}} : {action,status:'active'});
    connectionId = Number(action === 'create' ? result.connection.id : result.connection_id);
    const [saved] = await sql`SELECT c.status, ap.auth_data, ap.account_id FROM connections c JOIN auth_profiles ap ON ap.id = c.auth_profile_id WHERE c.id = ${connectionId}`;
    expect(saved).toMatchObject({status:'active',account_id:null,auth_data:{mode:'live',account_id:'fixture-account'}});
    await sql`INSERT INTO feeds (organization_id, connection_id, feed_key, status, config) VALUES
      (${orgId}, ${connectionId}, 'items', 'active', '{}'::jsonb),
      (${orgId}, ${connectionId}, 'archive', 'paused', '{}'::jsonb)`;
    const checking = manageConnections({action:'test',connection_id:connectionId}, {} as Env, context()) as Promise<Record<string,any>>;
    await answerBrowser(checking,true,identity);
    expect(await checking).toMatchObject({status:'warning',error_code:code,retryable:false});
    expect(notify).toHaveBeenCalledExactlyOnceWith({ orgId, connectionId, connectorKey: SOURCE_KEY });
    const checkingAgain = manageConnections({action:'test',connection_id:connectionId}, {} as Env, context()) as Promise<Record<string,any>>;
    await answerBrowser(checkingAgain,true,identity);
    expect(await checkingAgain).toMatchObject({status:'warning'});
    expect(notify).toHaveBeenCalledTimes(1);
    const [profile] = await sql`SELECT ap.auth_data FROM connections c JOIN auth_profiles ap ON ap.id = c.auth_profile_id WHERE c.id = ${connectionId}`;
    expect(profile.auth_data.account_id).toBe('fixture-account');
    const recovering = manageConnections({action:'test',connection_id:connectionId}, {} as Env, context()) as Promise<Record<string,any>>;
    await answerBrowser(recovering);
    expect(await recovering).toMatchObject({ status: 'ok' });
    expect(await sql`SELECT feed_key, status FROM feeds WHERE connection_id = ${connectionId} ORDER BY feed_key`).toEqual([
      { feed_key: 'archive', status: 'paused' }, { feed_key: 'items', status: 'active' },
    ]);
  });

  it.each(['create', 'connect'] as const)('%s keeps OAuth pending after its independent browser check passes', async (action) => {
    vi.spyOn(notifications, 'notifyConnectionPermissionRequest').mockResolvedValue();
    const sql = getTestDb();
    await sql`DELETE FROM feeds WHERE id = ${feedId}`;
    await sql`DELETE FROM connections WHERE id = ${connectionId}`;
    await sql`UPDATE connector_definitions SET supports_execute = true, auth_schema = ${sql.json({methods:[{
      type:'oauth',provider:'synthetic',clientIdKey:'client_id',clientSecretKey:'client_secret',
      authorizationUrl:'https://provider.example/authorize',tokenUrl:'https://provider.example/token',
    }]})} WHERE organization_id = ${orgId} AND key = ${SOURCE_KEY}`;
    await upsertEntityApprovalPolicy(orgId, { resourceClass:'connector_action',connectorKey:SOURCE_KEY,effects:{execute:'auto'} });
    const app = await createAuthProfile({ organizationId:orgId,connectorKey:SOURCE_KEY,displayName:'Synthetic app',
      profileKind:'oauth_app',provider:'synthetic',status:'active',createdBy:userId,
      authData:{client_id:'synthetic-client',client_secret:'synthetic-secret'} });
    const account = action === 'create' ? await createAuthProfile({ organizationId:orgId,connectorKey:SOURCE_KEY,
      displayName:'Synthetic account',profileKind:'oauth_account',provider:'synthetic',status:'pending_auth',createdBy:userId }) : null;
    const result = await manageConnections({ action,connector_key:SOURCE_KEY,device_worker_id:deviceId,
      app_auth_profile_slug:app.slug,...(account ? {auth_profile_slug:account.slug} : {}) }, {} as Env, context()) as Record<string,any>;
    expect(result).toMatchObject(action === 'create' ? {connection:{status:'pending_auth'}} : {status:'pending_auth',auth_type:'oauth',connect_url:expect.any(String)});
    const id = action === 'create' ? result.connection.id : result.connection_id;
    expect((await sql`SELECT status FROM connections WHERE id = ${id}`)[0].status).toBe('pending_auth');
    expect(await sql`SELECT id FROM runs WHERE organization_id = ${orgId} AND action_key = 'verify_browser' AND status = 'completed'`).toHaveLength(1);
  });

  it.each(['create', 'connect'] as const)('%s keeps signed-out setup pending and exposes only verification as executable', async (action) => {
    await liveDefinition();
    const sql = getTestDb();
    await sql`DELETE FROM feeds WHERE id = ${feedId}`;
    await sql`DELETE FROM connections WHERE id = ${connectionId}`;
    const creating = manageConnections({action,connector_key:SOURCE_KEY,device_worker_id:deviceId}, {} as Env, context()) as Promise<Record<string,any>>;
    await answerBrowser(creating,true,null);
    const result = await creating;
    expect(result).toMatchObject({status:'setup_required',instructions:expect.stringMatching(/sign in/i)});
    // The person acting on this needs to know which site to sign in to.
    const [definition] = await sql`SELECT name FROM connector_definitions WHERE organization_id = ${orgId} AND key = ${SOURCE_KEY} AND status = 'active'`;
    expect(result.instructions).toContain(definition.name);
    expect(result.instructions).toContain(new URL(PROBE_URL).host);
    const available = await handleListAvailable({action:'list_available',connection_id:result.connection_id},context());
    expect(available).toMatchObject({operations:expect.arrayContaining([expect.objectContaining({operation_key:'verify_browser',executable:true})])});
    const [saved] = await sql`SELECT status FROM connections WHERE id = ${result.connection_id}`;
    expect(saved.status).toBe('pending_auth');
    expect(await sql`SELECT id FROM runs WHERE organization_id = ${orgId} AND action_key = 'focus_tab' AND status = 'completed'`).toHaveLength(1);
  });

  it.each(['create', 'connect'] as const)('%s keeps setup pending when focusing the provider is blocked', async (action) => {
    await liveDefinition();
    const sql = getTestDb();
    await sql`DELETE FROM feeds WHERE id = ${feedId}`;
    await sql`DELETE FROM connections WHERE id = ${connectionId}`;
    await upsertEntityApprovalPolicy(orgId, {
      resourceClass: 'connector_action', connectorKey: 'chrome', operationKey: qualifiedOperationKey('chrome', 'focus_tab'), effects: { execute: 'deny' },
    });
    const creating = manageConnections({ action, connector_key: SOURCE_KEY, device_worker_id: deviceId }, {} as Env, context()) as Promise<Record<string, any>>;
    await answerBrowser(creating);
    const result = await creating;
    expect(result).toMatchObject({ status: 'setup_required', setup_family: 'browser' });
    const [saved] = await sql`SELECT c.status, ap.status AS profile_status, ap.auth_data FROM connections c
      JOIN auth_profiles ap ON ap.id = c.auth_profile_id WHERE c.id = ${result.connection_id}`;
    expect(saved).toMatchObject({ status: 'pending_auth', profile_status: 'pending_auth', auth_data: { mode: 'live' } });
    expect(saved.auth_data.account_id).toBeUndefined();
    expect(await sql`SELECT id FROM runs WHERE organization_id = ${orgId} AND action_key = 'navigate' AND status = 'completed'`).toHaveLength(1);
    expect(await sql`SELECT id FROM runs WHERE organization_id = ${orgId} AND action_key = 'evaluate'`).toHaveLength(0);
  });

  it('checks a live account during a source read without focusing its provider tab', async () => {
    await liveDefinition();
    const sql = getTestDb();
    const profile = await ensureLiveBrowserProfile({ organizationId: orgId, connectorKey: SOURCE_KEY, deviceWorkerId: deviceId, userId });
    await sql`UPDATE auth_profiles SET status = 'active', auth_data = ${sql.json({ mode: 'live', account_id: 'fixture-account' })} WHERE id = ${profile.id}`;
    await sql`UPDATE connections SET auth_profile_id = ${profile.id} WHERE id = ${connectionId}`;
    const reading = read();
    await answerBrowser(reading);
    expect((await reading).results[0]).toMatchObject({ ok: true, rows: ROWS });
    const steps = await sql`SELECT action_key FROM runs WHERE organization_id = ${orgId} AND connector_key = 'chrome' ORDER BY id`;
    expect(steps.map((step) => step.action_key)).toEqual(['navigate', 'evaluate', 'evaluate']);
    await expectScrubbed();
  });

  describe('source tab selection', () => {
    const READINESS = 'readiness_probe';
    type Readiness = { ready: boolean; state: string; reason?: string };
    const READY: Readiness = { ready: true, state: 'ready' };
    const SETTLING: Readiness = { ready: false, state: 'hydrating', reason: 'stores_settling' };
    const STALE: Readiness = { ready: false, state: 'hydrating', reason: 'collections_unavailable' };
    /** One page per tab: each answers its readiness states in order, then repeats the last. */
    type FakeTab = { readiness: Readiness[]; userOwned?: boolean; lastAccessed: number;
      accountId?: string; accountTimeoutOnce?: boolean; unresponsive?: 'readiness' | 'account' };

    async function readinessDefinition(account: 'active' | 'pending') {
      const sql = getTestDb();
      await sql`UPDATE connector_definitions SET auth_schema = ${sql.json({ methods: [{ type: 'browser', mode: 'live' }] })},
        browser = ${sql.json({ origins: ['https://source.example'], accountProbe: { url: PROBE_URL, expression: 'self_probe' },
          readinessProbe: { expression: READINESS } })}, supports_execute = true
        WHERE organization_id = ${orgId} AND key = ${SOURCE_KEY}`;
      await upsertEntityApprovalPolicy(orgId, { resourceClass: 'connector_action', connectorKey: SOURCE_KEY, effects: { execute: 'auto' } });
      const profile = await ensureLiveBrowserProfile({ organizationId: orgId, connectorKey: SOURCE_KEY, deviceWorkerId: deviceId, userId });
      await sql`UPDATE auth_profiles SET status = ${account === 'active' ? 'active' : 'pending_auth'},
        auth_data = ${sql.json(account === 'active' ? { mode: 'live', account_id: 'fixture-account' } : { mode: 'live' })} WHERE id = ${profile.id}`;
      await sql`UPDATE connections SET auth_profile_id = ${profile.id}, status = ${account === 'active' ? 'active' : 'pending_auth'} WHERE id = ${connectionId}`;
      await sql`UPDATE feeds SET config = '{"navigate_to_account":true}'::jsonb WHERE id = ${feedId}`;
    }

    /**
     * The paired browser. Tab 7 is the extension's warm tab (what a persistent
     * navigate returns); every other tab is the user's, which the extension
     * refuses to drive without "Manage open tabs".
     */
    async function serveTabs(until: Promise<unknown>, tabs: Record<number, FakeTab>, manageTabsGranted: boolean) {
      const jobs: Record<string, any>[] = [];
      await serveWorkerJobs({ until, deadlineMs: 40_000, poll: () => pollBrowser(), handle: async (job) => {
        jobs.push(job);
        const input = job.action_input;
        const tab = typeof input.tab_id === 'number' ? tabs[input.tab_id] : undefined;
        if (job.operation_key === 'evaluate' && input.expression === 'self_probe' && tab?.accountTimeoutOnce) {
          tab.accountTimeoutOnce = false;
          return undefined;
        }
        if (job.operation_key === 'evaluate' &&
          ((tab?.unresponsive === 'readiness' && input.expression === READINESS) ||
            (tab?.unresponsive === 'account' && input.expression === 'self_probe'))) return undefined;
        let completion: Record<string, unknown> = { status: 'success', action_output: {} };
        if (job.operation_key === 'navigate') completion.action_output = { tab_id: 7, current_url: input.url };
        else if (job.operation_key === 'list_tabs') completion.action_output = { tabs: Object.entries(tabs).map(([id, entry]) => ({
          tab_id: Number(id), url: 'https://source.example/', last_accessed: entry.lastAccessed,
          label: entry.userOwned ? null : { kind: 'warm' } })) };
        else if (job.operation_key === 'focus_tab') completion.action_output = { focused: true, tab_id: input.tab_id };
        else if (job.operation_key === 'evaluate' && tab?.userOwned && !manageTabsGranted) {
          completion = { status: 'failed', error_message: `evaluate: tab ${input.tab_id} is the user's tab.`, error_code: 'PRECONDITION_FAILED' };
        } else if (job.operation_key === 'evaluate' && input.expression === READINESS) {
          completion.action_output = { value: tab!.readiness.length > 1 ? tab!.readiness.shift() : tab!.readiness[0] };
        } else if (job.operation_key === 'evaluate' && input.expression === 'self_probe') {
          completion.action_output = { value: { accountId: tab?.accountId ?? 'fixture-account' } };
        } else if (job.operation_key === 'evaluate') {
          completion.action_output = { rows: [{ id: `read-in-tab-${input.tab_id}` }] };
        }
        const response = await post('/api/workers/complete-action', { body: { run_id: job.run_id, worker_id: WORKER_ID, ...completion } });
        expect(response.status).toBe(200);
        return undefined;
      } });
      return jobs;
    }

    async function verifyRun() {
      const run = await createConnectorOperationRun({ organizationId: orgId, connectionId, connectorKey: SOURCE_KEY,
        operationKey: 'verify_browser', operationInput: {}, approvalMode: 'inline', policyPrincipalKind: 'user', policyPrincipalId: userId, createdByUserId: userId });
      return run.runId;
    }

    it('reads and verifies through the ready user tab when the warm tab is stale', async () => {
      await readinessDefinition('active');
      const sql = getTestDb();
      const reading = read();
      await serveTabs(reading, {
        7: { readiness: [STALE], lastAccessed: 1 },
        9: { readiness: [SETTLING, READY], userOwned: true, lastAccessed: 2 },
      }, true);
      expect((await reading).results[0]).toMatchObject({ ok: true, rows: [{ id: 'read-in-tab-9' }] });
      const [parent] = await sql`SELECT run_metadata FROM runs WHERE organization_id = ${orgId} AND connector_key = ${SOURCE_KEY} ORDER BY id DESC LIMIT 1`;
      expect(parent.run_metadata.browser_source_tab).toMatchObject({ tab_id: 9, ready: true, state: 'ready', matching_tabs: 2 });
      await expectScrubbed();

      const runId = await verifyRun();
      const verifying = dispatchChromeActionToExtension({ organizationId: orgId, parentRunId: runId, actionKey: 'verify_browser', actionInput: {} });
      await serveTabs(verifying, {
        7: { readiness: [STALE], lastAccessed: 1 },
        9: { readiness: [READY], userOwned: true, lastAccessed: 2 },
      }, true);
      expect(await verifying).toEqual({ status: 'completed', output: { browser_ready: true, account_verified: true,
        source: { ready: true, state: 'ready', tab_id: 9, matching_tabs: 2 } } });
    });

    it('keeps the bound account selected for a read after verification with a ready wrong-account warm tab', async () => {
      await readinessDefinition('active');
      const sql = getTestDb();
      const tabs = {
        7: { readiness: [READY], accountId: 'different-account', lastAccessed: 1 },
        9: { readiness: [READY], userOwned: true, lastAccessed: 2 },
      };
      const runId = await verifyRun();
      const verifying = dispatchChromeActionToExtension({ organizationId: orgId, parentRunId: runId, actionKey: 'verify_browser', actionInput: {} });
      await serveTabs(verifying, tabs, true);
      expect(await verifying).toMatchObject({ status: 'completed', output: { browser_ready: true, account_verified: true,
        source: { tab_id: 9, ready: true, matching_tabs: 2 } } });

      const reading = read();
      await serveTabs(reading, tabs, true);
      expect((await reading).results[0]).toMatchObject({ ok: true, rows: [{ id: 'read-in-tab-9' }] });
      const [saved] = await sql`SELECT c.status, ap.status AS profile_status, ap.auth_data FROM connections c
        JOIN auth_profiles ap ON ap.id = c.auth_profile_id WHERE c.id = ${connectionId}`;
      expect(saved).toMatchObject({ status: 'active', profile_status: 'active', auth_data: { account_id: 'fixture-account' } });
    });

    it.each([
      ['read', 'readiness'], ['read', 'account'], ['verify', 'readiness'], ['verify', 'account'],
    ] as const)('%s uses a ready alternative when the warm tab %s probe is unresponsive', async (action, unresponsive) => {
      await readinessDefinition('active');
      const operation = action === 'read' ? read() : dispatchChromeActionToExtension({
        organizationId: orgId, parentRunId: await verifyRun(), actionKey: 'verify_browser', actionInput: {},
      });
      await serveTabs(operation, {
        7: { readiness: [READY], unresponsive, lastAccessed: 1 },
        9: { readiness: [READY], userOwned: true, lastAccessed: 2 },
      }, true);
      if (action === 'read') {
        expect((await operation).results[0]).toMatchObject({ ok: true, rows: [{ id: 'read-in-tab-9' }] });
        await expectScrubbed();
      } else {
        expect(await operation).toMatchObject({ status: 'completed', output: { browser_ready: true, account_verified: true,
          source: { tab_id: 9, ready: true, matching_tabs: 2 } } });
      }
    });

    it.each(['verify', 'read'] as const)('%s retries a ready tab after a transient account-probe timeout', async (action) => {
      await readinessDefinition('active');
      const sql = getTestDb();
      if (action === 'verify') {
        // Reverification retains the bound identity while the connection awaits recovery.
        await sql`UPDATE auth_profiles SET status = 'pending_auth' WHERE id = (SELECT auth_profile_id FROM connections WHERE id = ${connectionId})`;
        await sql`UPDATE connections SET status = 'pending_auth' WHERE id = ${connectionId}`;
      }
      const runId = action === 'verify' ? await verifyRun() : undefined;
      const operation = action === 'read' ? read() : dispatchChromeActionToExtension({
        organizationId: orgId, parentRunId: runId!, actionKey: 'verify_browser', actionInput: {},
      });
      await serveTabs(operation, action === 'verify' ? {
        7: { readiness: [READY], accountTimeoutOnce: true, lastAccessed: 1 },
      } : {
        7: { readiness: [STALE], lastAccessed: 1 },
        9: { readiness: [READY], accountTimeoutOnce: true, userOwned: true, lastAccessed: 2 },
      }, true);
      if (action === 'read') {
        expect((await operation).results[0]).toMatchObject({ ok: true, rows: [{ id: 'read-in-tab-9' }] });
        await expectScrubbed();
      } else {
        expect(await operation).toMatchObject({ status: 'completed', output: { browser_ready: true, account_verified: true,
          source: { tab_id: 7, ready: true, matching_tabs: 1 } } });
      }
      const [saved] = await sql`SELECT c.status, ap.status AS profile_status, ap.auth_data FROM connections c
        JOIN auth_profiles ap ON ap.id = c.auth_profile_id WHERE c.id = ${connectionId}`;
      expect(saved).toMatchObject({ status: 'active', profile_status: 'active', auth_data: { account_id: 'fixture-account' } });
    }, 60_000);

    it('reports duplicate tabs and leaves the connection pending when no tab is ready', async () => {
      await readinessDefinition('pending');
      const sql = getTestDb();
      const runId = await verifyRun();
      const verifying = dispatchChromeActionToExtension({ organizationId: orgId, parentRunId: runId, actionKey: 'verify_browser', actionInput: {} });
      const jobs = await serveTabs(verifying, {
        7: { readiness: [STALE], lastAccessed: 1 },
        9: { readiness: [READY], userOwned: true, lastAccessed: 2 },
      }, false);
      const result = await verifying;
      expect(result).toMatchObject({ status: 'completed', output: { browser_ready: false, account_verified: false,
        source: { ready: false, reason: 'browser_source_duplicate_tabs', tab_id: 7, matching_tabs: 2 } } });
      // A final probe can time out as the budget expires. A timed-out probe
      // and a tab still hydrating both leave the duplicate-tab decision pending.
      expect(['hydrating', 'unresponsive']).toContain((result.output?.source as { state?: string })?.state);
      // Readiness was polled, not sampled once, and the account probe never ran on an unready tab.
      expect(jobs.filter((job) => job.action_input.expression === READINESS && job.action_input.tab_id === 7).length).toBeGreaterThan(1);
      expect(jobs.some((job) => job.action_input.expression === 'self_probe')).toBe(false);
      const [saved] = await sql`SELECT c.status, ap.status AS profile_status, ap.auth_data FROM connections c
        JOIN auth_profiles ap ON ap.id = c.auth_profile_id WHERE c.id = ${connectionId}`;
      expect(saved).toMatchObject({ status: 'pending_auth', profile_status: 'pending_auth' });
      expect(saved.auth_data.account_id).toBeUndefined();
    }, 60_000);

    it('keeps a single ready warm tab on the ordinary path', async () => {
      await readinessDefinition('active');
      const reading = read();
      const jobs = await serveTabs(reading, { 7: { readiness: [READY], lastAccessed: 1 } }, false);
      expect((await reading).results[0]).toMatchObject({ ok: true, rows: [{ id: 'read-in-tab-7' }] });
      expect(jobs.map((job) => job.operation_key === 'evaluate' ? job.action_input.expression : job.operation_key))
        .toEqual(['navigate', READINESS, 'self_probe', 'private query']);
      await expectScrubbed();
    });

    it('verifies a single tab once its stores settle within the deadline', async () => {
      await readinessDefinition('pending');
      const sql = getTestDb();
      const runId = await verifyRun();
      const verifying = dispatchChromeActionToExtension({ organizationId: orgId, parentRunId: runId, actionKey: 'verify_browser', actionInput: {} });
      await serveTabs(verifying, { 7: { readiness: [STALE, SETTLING, READY], lastAccessed: 1 } }, false);
      expect(await verifying).toEqual({ status: 'completed', output: { browser_ready: true, account_verified: true,
        source: { ready: true, state: 'ready', tab_id: 7, matching_tabs: 1 } } });
      expect((await sql`SELECT status FROM connections WHERE id = ${connectionId}`)[0].status).toBe('active');
    });
  });

  it('refuses a forged live auth profile instead of treating a supplied timestamp as proof', async () => {
    const result = await manageAuthProfiles({action:'create_auth_profile',profile_kind:'browser_session',display_name:'Forged',auth_data:{mode:'live',account_id:'forged',verified_at:new Date().toISOString()}}, {} as Env, context());
    expect(result).toMatchObject({error:expect.stringContaining('created and verified through connections.create')});
  });

  it('does not create a live auth profile when an explicit account clear is rejected', async () => {
    await liveDefinition();
    const result = await manageConnections({ action:'update',connection_id:connectionId,auth_profile_slug:null }, {} as Env, context());
    expect(result).toMatchObject({error:expect.stringContaining('requires an auth profile')});
    expect(await getTestDb()`SELECT id FROM auth_profiles WHERE organization_id = ${orgId}`).toHaveLength(0);
  });

  it.each([0, 8])('resumes a paused browser connection with its retained pin (%s days offline)', async (daysOffline) => {
    const sql = getTestDb();
    await sql`UPDATE connections SET status = 'paused' WHERE id = ${connectionId}`;
    await sql`UPDATE device_workers SET last_seen_at = NOW() - ${daysOffline} * interval '1 day' WHERE id = ${deviceId}::uuid`;
    const result = await manageConnections({ action:'update',connection_id:connectionId,status:'active' }, {} as Env, context());
    expect(result).toMatchObject({ action:'update',connection:{ status:'active',device_worker_id:deviceId } });
  });

  it('rejects explicitly clearing a required browser pin', async () => {
    const result = await manageConnections({ action:'update',connection_id:connectionId,device_worker_id:null }, {} as Env, context());
    expect(result).toMatchObject({ error:expect.stringContaining('browser binding cannot be removed') });
    expect((await getTestDb()`SELECT device_worker_id FROM connections WHERE id = ${connectionId}`)[0].device_worker_id).toBe(deviceId);
  });

  it.each(['create', 'connect', 'update'] as const)('%s rejects invalid setup without leaving a live account profile', async (action) => {
    await liveDefinition();
    const sql = getTestDb();
    if (action !== 'update') {
      await sql`DELETE FROM feeds WHERE id = ${feedId}`;
      await sql`DELETE FROM connections WHERE id = ${connectionId}`;
    }
    const result = await manageConnections({ action,
      ...(action === 'update' ? { connection_id:connectionId } : { connector_key:SOURCE_KEY }),
      device_worker_id:deviceId,entity_ids:[99999999] }, {} as Env, context());
    expect(result).toMatchObject({ error:expect.stringMatching(/entity/i) });
    expect(await sql`SELECT id FROM auth_profiles WHERE organization_id = ${orgId}`).toHaveLength(0);
    expect(await sql`SELECT id FROM connections WHERE organization_id = ${orgId} AND connector_key = ${SOURCE_KEY}`).toHaveLength(action === 'update' ? 1 : 0);
  });

  it.each(['create', 'connect'] as const)('%s rolls back a new browser account when the connection write fails', async (action) => {
    await liveDefinition();
    const sql = getTestDb();
    await sql`DELETE FROM feeds WHERE id = ${feedId}`;
    await sql`DELETE FROM connections WHERE id = ${connectionId}`;
    vi.spyOn(connectionWrites, 'insertConnectionWithSlug').mockRejectedValue(new Error('Synthetic connection write failure'));
    await expect(manageConnections({ action,connector_key:SOURCE_KEY,device_worker_id:deviceId }, {} as Env, context()))
      .rejects.toThrow('Synthetic connection write failure');
    expect(await sql`SELECT id FROM auth_profiles WHERE organization_id = ${orgId}`).toHaveLength(0);
    expect(await sql`SELECT id FROM connections WHERE organization_id = ${orgId} AND connector_key = ${SOURCE_KEY}`).toHaveLength(0);
  });

  it('binds a legacy connection to a pending private browser account without resuming its feeds', async () => {
    await liveDefinition();
    const sql = getTestDb();
    await sql`UPDATE feeds SET status = 'paused' WHERE id = ${feedId}`;
    const result = await manageConnections({ action:'update',connection_id:connectionId,device_worker_id:deviceId }, {} as Env, context());
    expect(result).toMatchObject({ action:'update',connection:{ status:'pending_auth',visibility:'private' } });
    const [saved] = await sql`SELECT ap.status, ap.auth_data, ap.device_worker_id FROM connections c
      JOIN auth_profiles ap ON ap.id = c.auth_profile_id WHERE c.id = ${connectionId}`;
    expect(saved).toMatchObject({ status:'pending_auth',auth_data:{ mode:'live' },device_worker_id:deviceId });
    expect((await sql`SELECT status FROM feeds WHERE id = ${feedId}`)[0].status).toBe('paused');
  });

  it.each([false, true])('refuses to implicitly bind an admin browser account to another owner (existing profile: %s)', async (existingProfile) => {
    await liveDefinition();
    const sql = getTestDb();
    const other = await createTestUser({ email:'other-owner@example.test' });
    await addUserToOrganization(other.id, orgId, 'member');
    await sql`UPDATE connections SET created_by = ${other.id} WHERE id = ${connectionId}`;
    if (existingProfile) await ensureLiveBrowserProfile({ organizationId:orgId,connectorKey:SOURCE_KEY,deviceWorkerId:deviceId,userId });
    const result = await manageConnections({ action:'update',connection_id:connectionId,device_worker_id:deviceId }, {} as Env, context());
    expect(result).toMatchObject({ error:expect.stringContaining('on your own connections') });
    expect((await sql`SELECT auth_profile_id FROM connections WHERE id = ${connectionId}`)[0].auth_profile_id).toBeNull();
    expect(await sql`SELECT id FROM auth_profiles WHERE organization_id = ${orgId}`).toHaveLength(existingProfile ? 1 : 0);
  });

  it.each(['create', 'connect'] as const)('%s lets members select browser auth on a connector with OAuth too', async (action) => {
    await liveDefinition();
    const sql = getTestDb();
    await sql`DELETE FROM feeds WHERE id = ${feedId}`;
    await sql`DELETE FROM connections WHERE id = ${connectionId}`;
    await sql`UPDATE member SET role = 'member' WHERE "organizationId" = ${orgId} AND "userId" = ${userId}`;
    await sql`UPDATE connector_definitions SET auth_schema = ${sql.json({methods:[
      {type:'oauth',provider:'synthetic',clientIdKey:'client_id',clientSecretKey:'client_secret',
        authorizationUrl:'https://provider.example/authorize',tokenUrl:'https://provider.example/token'},
      {type:'browser',mode:'live'},
    ]})}, browser = browser || ${sql.json({authMethods:['browser']})} WHERE key = ${SOURCE_KEY} AND organization_id = ${orgId}`;
    const creating = manageConnections({ action,connector_key:SOURCE_KEY,device_worker_id:deviceId }, {} as Env,
      { ...context(),memberRole:'member' }) as Promise<Record<string, any>>;
    await answerBrowser(creating);
    expect(await creating).toMatchObject(action === 'create' ? { connection:{status:'active',visibility:'private'} } : { status:'active' });
    expect(await sql`SELECT profile_kind, status FROM auth_profiles WHERE organization_id = ${orgId}`)
      .toEqual([{profile_kind:'browser_session',status:'active'}]);
  });

  it('lets a member revoke their live account while preserving its identity and feed lifecycle', async () => {
    const profile = await ensureLiveBrowserProfile({ organizationId: orgId, connectorKey: SOURCE_KEY, deviceWorkerId: deviceId, userId });
    const sql = getTestDb();
    await sql`UPDATE auth_profiles SET status = 'active', auth_data = ${sql.json({ mode: 'live', account_id: 'fixture-account' })} WHERE id = ${profile.id}`;
    await sql`UPDATE connections SET auth_profile_id = ${profile.id} WHERE id = ${connectionId}`;
    const member = { ...context(), memberRole: 'member' as const };
    await sql`UPDATE member SET role = 'member' WHERE "organizationId" = ${orgId} AND "userId" = ${userId}`;
    const revoked = await manageAuthProfiles({ action: 'update_auth_profile', auth_profile_slug: profile.slug, status: 'revoked', display_name: 'Retired account' }, {} as Env, member);
    expect(revoked).toMatchObject({ action: 'update_auth_profile', auth_profile: { status: 'revoked' } });
    expect((await sql`SELECT status, auth_data FROM auth_profiles WHERE id = ${profile.id}`)[0]).toMatchObject({ status: 'revoked', auth_data: { account_id: 'fixture-account' } });
    expect((await sql`SELECT status FROM connections WHERE id = ${connectionId}`)[0].status).toBe('pending_auth');
    expect((await sql`SELECT status FROM feeds WHERE id = ${feedId}`)[0].status).toBe('active');
    expect(await manageAuthProfiles({ action: 'update_auth_profile', auth_profile_slug: profile.slug, status: 'active' }, {} as Env, member)).toMatchObject({ error: expect.stringContaining('gateway-owned') });
  });

  it('does not detach a live identity from retained connections even with force', async () => {
    const profile = await ensureLiveBrowserProfile({ organizationId: orgId, connectorKey: SOURCE_KEY, deviceWorkerId: deviceId, userId });
    const sql = getTestDb();
    await sql`UPDATE connections SET auth_profile_id = ${profile.id}, status = 'revoked' WHERE id = ${connectionId}`;
    expect(await manageAuthProfiles({ action: 'delete_auth_profile', auth_profile_slug: profile.slug, force: true }, {} as Env, context()))
      .toMatchObject({ error: expect.stringContaining('Delete the connections') });
    expect((await sql`SELECT auth_profile_id FROM connections WHERE id = ${connectionId}`)[0].auth_profile_id).toBe(profile.id);
  });

  it.each(['active', 'revoked'] as const)('does not replace a retained %s live account through connection updates', async (status) => {
    await liveDefinition();
    const sql = getTestDb();
    const original = await ensureLiveBrowserProfile({ organizationId: orgId, connectorKey: SOURCE_KEY, deviceWorkerId: deviceId, userId });
    await sql`UPDATE auth_profiles SET status = ${status}, auth_data = ${sql.json({ mode: 'live', account_id: 'original-account', verified_at: new Date().toISOString() })} WHERE id = ${original.id}`;
    await sql`UPDATE connections SET auth_profile_id = ${original.id}, visibility = 'private' WHERE id = ${connectionId}`;
    const replacement = await createAuthProfile({ organizationId: orgId, connectorKey: SOURCE_KEY,
      displayName: 'Replacement browser account', profileKind: 'browser_session', status: 'active', createdBy: userId,
      deviceWorkerId: deviceId, authData: { mode: 'live', account_id: 'different-account', verified_at: new Date().toISOString() } });
    const result = await manageConnections({ action: 'update', connection_id: connectionId,
      auth_profile_slug: replacement.slug, display_name: 'Must not persist' }, {} as Env, context());
    expect(result).toMatchObject({ error: expect.stringContaining('cannot be replaced') });
    const [saved] = await sql`SELECT auth_profile_id, display_name FROM connections WHERE id = ${connectionId}`;
    expect(saved.auth_profile_id).toBe(original.id);
    expect(saved.display_name).not.toBe('Must not persist');
    expect((await sql`SELECT status FROM feeds WHERE id = ${feedId}`)[0].status).toBe('active');
  });

  it.each(['fixture-account', 'other-account'])('keeps an account-bound connection on its offline browser when another is online (%s there)', async (signedIn) => {
    await liveDefinition();
    const sql = getTestDb();
    const profile = await ensureLiveBrowserProfile({ organizationId: orgId, connectorKey: SOURCE_KEY, deviceWorkerId: deviceId, userId });
    await sql`UPDATE auth_profiles SET status = 'active', auth_data = ${sql.json({ mode: 'live', account_id: 'fixture-account', verified_at: new Date().toISOString() })} WHERE id = ${profile.id}`;
    await sql`UPDATE connections SET auth_profile_id = ${profile.id} WHERE id = ${connectionId}`;
    await sql`UPDATE device_workers SET last_seen_at = NOW() - interval '1 day' WHERE id = ${deviceId}::uuid`;
    const repairedWorkerId = 'synthetic-repaired-browser';
    const [repaired] = await sql`INSERT INTO device_workers
      (user_id, worker_id, platform, app_version, capabilities, label, organization_id, last_seen_at, connector_manifests)
      SELECT user_id, ${repairedWorkerId}, platform, app_version, capabilities, 'Repaired browser', organization_id, NOW(), connector_manifests
      FROM device_workers WHERE id = ${deviceId}::uuid RETURNING id`;
    const bound = { device_worker_id: deviceId, auth_profile_id: profile.id, status: 'active' };

    // The bound browser is offline, so the account check fails closed. The
    // guidance names the other browser as a user choice, never as a re-pin.
    const failed = await verifyBrowserConnection(connectionId, { ...context(), baseUrl: 'https://gateway.test/lobu' }) as Record<string, any>;
    expect(failed).toMatchObject({ status: 'failed', error_code: 'UPSTREAM_UNAVAILABLE',
      error_message: expect.stringContaining('source.example'), fix: { action: 'wake_device' } });
    expect(failed.next_action.indexOf('source.example')).toBeLessThan(failed.next_action.indexOf(repaired.id));
    expect(failed.next_action).not.toContain('connections.test');
    expect(failed.next_action).toEqual(expect.stringContaining(repaired.id));
    expect(failed.next_action).toEqual(expect.stringContaining('connections.create'));
    expect(failed.next_action).toEqual(expect.stringContaining(`/connectors/device/${deviceId}`));
    expect(failed.next_action).not.toContain(`connection_id: ${connectionId}`);

    // The account binding refuses to follow a browser change.
    expect(await manageConnections({ action: 'update', connection_id: connectionId, device_worker_id: repaired.id }, {} as Env, context()))
      .toMatchObject({ error: expect.any(String) });
    expect((await sql`SELECT device_worker_id, auth_profile_id, status FROM connections WHERE id = ${connectionId}`)[0]).toMatchObject(bound);

    // The named path, once the user confirms: a separate connection, verified
    // for whatever account that browser is signed in to. A different account
    // there never reaches the original connection or its account.
    const creating = manageConnections({ action: 'create', connector_key: SOURCE_KEY, device_worker_id: repaired.id }, {} as Env, context()) as Promise<Record<string, any>>;
    await answerBrowser(creating, true, signedIn, repairedWorkerId);
    const created = await creating;
    expect(created).toMatchObject({ connection: { status: 'active', device_worker_id: repaired.id } });
    const [verified] = await sql`SELECT ap.auth_data->>'account_id' AS account_id, ap.device_worker_id FROM connections c
      JOIN auth_profiles ap ON ap.id = c.auth_profile_id WHERE c.id = ${created.connection.id}`;
    expect(verified).toEqual({ account_id: signedIn, device_worker_id: repaired.id });
    expect((await sql`SELECT device_worker_id, auth_profile_id, status FROM connections WHERE id = ${connectionId}`)[0]).toMatchObject(bound);
    expect((await sql`SELECT auth_data->>'account_id' AS account_id FROM auth_profiles WHERE id = ${profile.id}`)[0].account_id).toBe('fixture-account');
  });

  it('offers another browser only when its connection for this connector holds the same account', async () => {
    await liveDefinition();
    const sql = getTestDb();
    const bound = await ensureLiveBrowserProfile({ organizationId: orgId, connectorKey: SOURCE_KEY, deviceWorkerId: deviceId, userId });
    await sql`UPDATE auth_profiles SET status = 'active', auth_data = ${sql.json({ mode: 'live', account_id: 'fixture-account', verified_at: new Date().toISOString() })} WHERE id = ${bound.id}`;
    await sql`UPDATE connections SET auth_profile_id = ${bound.id} WHERE id = ${connectionId}`;
    await sql`UPDATE device_workers SET last_seen_at = NOW() - interval '1 day' WHERE id = ${deviceId}::uuid`;
    const [repaired] = await sql`INSERT INTO device_workers
      (user_id, worker_id, platform, app_version, capabilities, label, organization_id, last_seen_at, connector_manifests)
      SELECT user_id, 'synthetic-other-account-browser', platform, app_version, capabilities, 'Other account browser', organization_id, NOW(), connector_manifests
      FROM device_workers WHERE id = ${deviceId}::uuid RETURNING id`;
    const other = await ensureLiveBrowserProfile({ organizationId: orgId, connectorKey: SOURCE_KEY, deviceWorkerId: repaired.id, userId });
    await sql`UPDATE auth_profiles SET status = 'active', auth_data = ${sql.json({ mode: 'live', account_id: 'other-account', verified_at: new Date().toISOString() })} WHERE id = ${other.id}`;
    const [occupant] = await sql`INSERT INTO connections
      (organization_id, connector_key, slug, status, visibility, device_worker_id, created_by, auth_profile_id)
      VALUES (${orgId}, ${SOURCE_KEY}, 'synthetic-other-account', 'active', 'private', ${repaired.id}::uuid, ${userId}, ${other.id}) RETURNING id`;

    // Signed in to a different account there: not offered, and no move is scripted.
    const differs = await verifyBrowserConnection(connectionId, context()) as Record<string, any>;
    expect(differs).toMatchObject({ status: 'failed', fix: { action: 'wake_device' } });
    expect(differs.next_action).not.toContain(repaired.id);
    expect(differs.next_action).not.toContain('connections.create');

    // The same account there: offered, pointing at the connection that already holds it.
    await sql`UPDATE auth_profiles SET auth_data = auth_data || ${sql.json({ account_id: 'fixture-account' })} WHERE id = ${other.id}`;
    const same = await verifyBrowserConnection(connectionId, context()) as Record<string, any>;
    expect(same).toMatchObject({ status: 'failed', fix: { action: 'wake_device' } });
    expect(same.next_action).toEqual(expect.stringContaining(repaired.id));
    expect(same.next_action).toEqual(expect.stringContaining(`connection ${occupant.id}`));
  });

  it('leads with reopening the bound browser on feed reads and connection setup', async () => {
    const sql = getTestDb();
    await sql`UPDATE device_workers SET last_seen_at = NOW() - interval '1 day' WHERE id = ${deviceId}::uuid`;
    const reading = await read();
    // Coded like operations.execute: the typed offline reason, not an upstream 5xx.
    expect(reading.results[0]).toMatchObject({ ok: false, error_code: 'UPSTREAM_UNAVAILABLE', retryable: true,
      error: expect.stringContaining('source.example') });
    expect(reading.results[0].error).toMatch(/^The browser this connection uses is offline/);

    await liveDefinition();
    await sql`DELETE FROM feeds WHERE id = ${feedId}`;
    await sql`DELETE FROM connections WHERE id = ${connectionId}`;
    const setup = await manageConnections({ action: 'create', connector_key: SOURCE_KEY, device_worker_id: deviceId }, {} as Env, context()) as Record<string, any>;
    expect(setup).toMatchObject({ status: 'setup_required' });
    expect(JSON.stringify(setup)).toContain('open Chrome in the profile where they use source.example');
  });

  it('lets a member finish a pending browser setup through its resume_call', async () => {
    await liveDefinition();
    const sql = getTestDb();
    await sql`DELETE FROM feeds WHERE id = ${feedId}`;
    await sql`DELETE FROM connections WHERE id = ${connectionId}`;
    await sql`UPDATE member SET role = 'member' WHERE "organizationId" = ${orgId} AND "userId" = ${userId}`;
    const member = { ...context(), memberRole: 'member' as const };
    const creating = manageConnections({ action: 'create', connector_key: SOURCE_KEY, device_worker_id: deviceId }, {} as Env, member) as Promise<Record<string, any>>;
    await answerBrowser(creating, true, null);
    const pending = await creating;
    expect(pending).toMatchObject({ status: 'setup_required', resume_call: { sdk_method: 'operations.execute' } });
    const verifying = handleExecute({ action: 'execute', ...pending.resume_call.arguments[0] }, member, {} as Env) as Promise<Record<string, any>>;
    await answerBrowser(verifying);
    expect(await verifying).toMatchObject({ status: 'completed' });
    expect((await sql`SELECT status FROM connections WHERE id = ${Number(pending.connection_id)}`)[0].status).toBe('active');
  });

  it('freezes the verified account with the queued browser run and refuses a changed identity', async () => {
    await liveDefinition();
    const profile = await ensureLiveBrowserProfile({ organizationId: orgId, connectorKey: SOURCE_KEY, deviceWorkerId: deviceId, userId });
    const sql = getTestDb();
    await sql`UPDATE auth_profiles SET status = 'active', auth_data = ${sql.json({ mode: 'live', account_id: 'fixture-account', verified_at: new Date().toISOString() })} WHERE id = ${profile.id}`;
    await sql`UPDATE connections SET auth_profile_id = ${profile.id} WHERE id = ${connectionId}`;
    const run = await createConnectorOperationRun({ organizationId: orgId, connectionId, connectorKey: SOURCE_KEY,
      operationKey: 'verify_browser', operationInput: {}, approvalMode: 'inline', policyPrincipalKind: 'user', policyPrincipalId: userId, createdByUserId: userId });
    const [savedRun] = await sql`SELECT run_metadata, target_device_worker_id FROM runs WHERE id = ${run.runId}`;
    expect(savedRun.target_device_worker_id).toBeNull();
    expect(savedRun.run_metadata).toMatchObject({ browser_binding: {
      device_worker_id: deviceId, auth_profile_id: profile.id, account_id: 'fixture-account',
    } });
    const activatedRun = await createConnectorOperationRun({ organizationId: orgId, connectionId, connectorKey: SOURCE_KEY,
      operationKey: 'verify_browser', operationInput: {}, approvalMode: 'inline', policyPrincipalKind: 'user', policyPrincipalId: userId, createdByUserId: userId,
      activation: { kind: 'page_visit', urls: ['https://source.example/account'], expiresInSeconds: 900 } });
    expect((await sql`SELECT status, target_device_worker_id FROM runs WHERE id = ${activatedRun.runId}`)[0])
      .toMatchObject({ status: 'pending', target_device_worker_id: deviceId });
    await sql`UPDATE auth_profiles SET auth_data = auth_data || ${sql.json({ account_id: 'changed-account' })} WHERE id = ${profile.id}`;
    expect(await dispatchChromeActionToExtension({ organizationId: orgId, parentRunId: run.runId, actionKey: 'evaluate', actionInput: { expression: 'self_probe' } }))
      .toMatchObject({ status: 'failed', error_message: expect.stringContaining('browser_binding_mismatch') });
    expect(await sql`SELECT id FROM runs WHERE parent_run_id = ${run.runId}`).toHaveLength(0);
  });

  async function recoverySetup() {
    await liveDefinition();
    const sql = getTestDb();
    await sql`UPDATE feeds SET config = '{"synthetic_recovery":true}'::jsonb WHERE id = ${feedId}`;
    const profile = await ensureLiveBrowserProfile({ organizationId: orgId, connectorKey: SOURCE_KEY, deviceWorkerId: deviceId, userId });
    await sql`UPDATE auth_profiles SET status = 'active', auth_data = ${sql.json({ mode: 'live', account_id: 'fixture-account' })} WHERE id = ${profile.id}`;
    await sql`UPDATE connections SET auth_profile_id = ${profile.id} WHERE id = ${connectionId}`;
    return profile;
  }
  const recoveryContext = () => ({ ...context(), mcpSessionId: 'synthetic-recovery-session', clientId: 'synthetic-recovery-client' });
  const recoveryFlow = () => deriveBrowserActionContext(recoveryContext())!.flow_id;
  async function recoveryRead(recovery_id?: string, query = 'private query') {
    return manageFeeds({ action: 'read_feeds', reads: [{ feed_id: feedId, query, limit: 2, ...(recovery_id ? { recovery_id } : {}) }], timeout_ms: READ_TIMEOUT_MS }, {} as Env, recoveryContext()) as Promise<Record<string, any>>;
  }
  async function serveRecovery(reading: Promise<unknown>, options: {
    navigationFails?: boolean;
    duplicateNavigationFails?: boolean;
    firstNavigationLandsAt?: string;
    missingTabIdentity?: boolean;
    challenge?: 'probe' | 'late';
    changedAccount?: boolean;
    /** Probes after this many return no identity. */
    missingIdentityAfter?: number;
    cleanupFails?: boolean;
    cleanupMarker?: boolean;
    loseOwnershipOnCleanup?: boolean;
    appVersion?: string;
    afterCleanup?: () => void;
  } = {}) {
    let probes = 0;
    let navigations = 0;
    const jobs: Record<string, any>[] = [];
    await serveWorkerJobs({ until: reading, deadlineMs: READ_TIMEOUT_MS, poll: () => pollBrowser(options.appVersion), handle: async (job) => {
      jobs.push(job);
      const probe = job.operation_key === 'evaluate' && job.action_input.expression === 'self_probe';
      if (probe) probes++;
      const challenge = (options.challenge === 'probe' && probe) || (options.challenge === 'late' && job.operation_key === 'evaluate' && !probe);
      if (job.operation_key === 'navigate') navigations++;
      const output = job.operation_key === 'navigate' ? { tab_id: 77,
        current_url: (navigations === 1 ? options.firstNavigationLandsAt : undefined) ?? job.action_input.url,
        ...(!options.missingTabIdentity ? { browser_tab: { tab_id: 77, target_id: 'synthetic-target', window_id: 3 } } : {}) }
        : challenge ? { value: { __lobu_browser_interruption: { reason: 'challenge_required', message: 'Synthetic visible verification' } } }
        : probe ? { value: options.missingIdentityAfter !== undefined && probes > options.missingIdentityAfter ? null
          : { accountId: options.changedAccount && probes > 1 ? 'changed-account' : 'fixture-account' } }
        : job.operation_key === 'close_tab' ? { cleanup_ack: !options.cleanupFails, closed: true,
          ...(options.cleanupMarker ? { value: { __lobu_browser_interruption: { reason: 'account_mismatch', message: 'Synthetic cleanup mismatch' } } } : {}) }
        : { rows: ROWS };
      const navigationFailed = job.operation_key === 'navigate'
        && (options.navigationFails || (options.duplicateNavigationFails && navigations > 1));
      if (navigationFailed) Object.assign(output, { value: { __lobu_browser_interruption: { reason: 'loading_failure', message: 'Synthetic navigation failure' } } });
      if (options.loseOwnershipOnCleanup && job.operation_key === 'close_tab') {
        const sql = getTestDb();
        await sql`UPDATE auth_profiles SET metadata = metadata || ${sql.json({ browser_recovery: { run_id: 2147483000, expires_at: new Date(Date.now() + 60_000).toISOString() } })}
          WHERE id = (SELECT auth_profile_id FROM connections WHERE id = ${connectionId})`;
      }
      const completion = await post('/api/workers/complete-action', { body: { run_id: job.run_id, worker_id: WORKER_ID, status: navigationFailed ? 'failed' : 'success', ...(navigationFailed ? { error_message: 'Synthetic navigation failure' } : {}), action_output: output } });
      expect(completion.status).toBe(200);
      if (job.operation_key === 'close_tab') options.afterCleanup?.();
      return undefined;
    } });
    await reading;
    return jobs;
  }
  it.each(['active', 'cancelled', 'expired'])('finishes from the latest tab lease after waiting for the profile lock (%s)', async state => {
    const profile = await recoverySetup();
    const sql = getTestDb();
    const runId = await sql.begin(async tx => {
      const run = await createConnectorOperationRun({ organizationId: orgId, connectionId, connectorKey: SOURCE_KEY,
        operationKey: 'inspect', operationInput: {}, approvalMode: 'inline', policyPrincipalKind: 'user', policyPrincipalId: userId, createdByUserId: userId, db: tx });
      await claimSourceBrowser({ runId: run.runId, requestHash: 'synthetic-request',
        scope: { organizationId: orgId, principal: userId }, flowId: recoveryFlow(), deadlineAt: Date.now() + 5000 }, tx);
      await tx`UPDATE runs SET status = 'running' WHERE id = ${run.runId}`;
      return run.runId;
    });
    let unlock!: () => void;
    let locked!: (pid: number) => void;
    const acquired = new Promise<number>(resolve => { locked = resolve; });
    const release = new Promise<void>(resolve => { unlock = resolve; });
    const holder = sql.begin(async tx => {
      await tx`SELECT id FROM auth_profiles WHERE id = ${profile.id} FOR UPDATE`;
      locked(Number((await tx`SELECT pg_backend_pid() AS pid`)[0].pid));
      await release;
    });
    const pid = await acquired;
    const controller = new AbortController();
    const finishing = finishSourceBrowser(orgId, runId, { kind: 'retained', expiresAt: new Date(Date.now() + SOURCE_BROWSER_RETENTION_MS).toISOString() }, controller.signal);
    try {
      await expect.poll(async () => (await sql`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))
      ) AS waiting`)[0].waiting).toBe(true);
      const [chrome] = await sql`SELECT id FROM connections WHERE organization_id = ${orgId} AND connector_key = 'chrome'`;
      await saveSourceBrowserTab(orgId, runId, { browser_tab: { tab_id: 77, target_id: 'synthetic-late-target', window_id: 3 } }, Number(chrome.id));
      if (state === 'cancelled') controller.abort();
      if (state === 'expired') await sql`UPDATE runs SET run_metadata = jsonb_set(run_metadata,
        '{browser_recovery,expires_at}', to_jsonb(clock_timestamp() - interval '1 second')) WHERE id = ${runId}`;
    } finally {
      unlock();
      await holder;
    }
    if (state === 'active') {
      expect(await finishing).toMatchObject({ tab_id: 77, target_id: 'synthetic-late-target', window_id: 3 });
    } else {
      expect(await finishing).toBeUndefined();
      expect((await sql`SELECT metadata FROM auth_profiles WHERE id = ${profile.id}`)[0]
        .metadata.browser_recovery).toBeUndefined();
    }
  });
  it.each([
    { name: 'already on the requested page', firstNavigationLandsAt: PROBE_URL, navigations: 1 },
    { name: 'redirected to another page', firstNavigationLandsAt: 'https://source.example/other', navigations: 2 },
  ])('reads from the account-checked tab with the required navigation when $name', async ({ firstNavigationLandsAt, navigations }) => {
    await recoverySetup();
    await getTestDb()`UPDATE feeds SET config = '{"navigate_to_account":true}'::jsonb WHERE id = ${feedId}`;
    const reading = recoveryRead();
    const jobs = await serveRecovery(reading, {
      appVersion: '0.9.9', firstNavigationLandsAt, duplicateNavigationFails: navigations === 1,
    });
    expect((await reading).results[0]).toMatchObject({ ok: true, rows: ROWS });
    expect(jobs.map(job => job.operation_key)).toEqual(
      navigations === 1 ? ['navigate', 'evaluate', 'evaluate'] : ['navigate', 'evaluate', 'navigate', 'evaluate'],
    );
    expect(jobs[1].action_input).toMatchObject({ expression: 'self_probe', tab_id: 77 });
    expect(jobs.at(-1)?.action_input).toMatchObject({ expression: 'private query', tab_id: 77 });
    await expectScrubbed();
  });

  it('preserves structured navigation failure during the account probe and closes its exact created target', async () => {
    await recoverySetup(); const reading = recoveryRead(); const jobs = await serveRecovery(reading, { navigationFails: true });
    const failure = (await reading).results[0];
    expect(failure).toMatchObject({ ok: false, retryable: false, interruption: { reason: 'loading_failure' } });
    expect(failure.interruption.recovery).toBeUndefined();
    expect(jobs.map(job => job.operation_key)).toEqual(['navigate', 'close_tab']);
    expect(jobs.at(-1)?.action_input.browser_recovery_control).toMatchObject({ tab_id: 77, target_id: 'synthetic-target', mode: 'read' });
    await expectScrubbed();
  });
  it('preserves the original interruption without recovery authority when cleanup loses ownership', async () => {
    const profile = await recoverySetup();
    const reading = recoveryRead();
    await serveRecovery(reading, { challenge: 'late', loseOwnershipOnCleanup: true });
    const failure = (await reading).results[0];
    expect(failure).toMatchObject({ ok: false, retryable: false, error_code: 'BROWSER_INTERRUPTED', interruption: { reason: 'challenge_required' } });
    expect(failure.interruption.recovery).toBeUndefined();
    const sql = getTestDb();
    expect((await sql`SELECT metadata FROM auth_profiles WHERE id = ${profile.id}`)[0].metadata.browser_recovery.run_id).toBe(2147483000);
    await expectScrubbed();
  });
  it('records failure when final cleanup throws after a successful source read', async () => {
    const profile = await recoverySetup();
    const reading = recoveryRead();
    await serveRecovery(reading, { loseOwnershipOnCleanup: true });

    const failure = (await reading).results[0];
    expect(failure).toMatchObject({
      ok: false,
      retryable: false,
      interruption: { reason: 'recovery_unavailable' },
    });
    expect(failure.rows).toBeUndefined();
    expect(failure.interruption.recovery).toBeUndefined();
    const sql = getTestDb();
    expect(await sql`SELECT status FROM runs
      WHERE organization_id = ${orgId} AND action_key = '__lobu_feed_read'`)
      .toEqual([{ status: 'failed' }]);
    expect((await sql`SELECT metadata FROM auth_profiles WHERE id = ${profile.id}`)[0]
      .metadata.browser_recovery.run_id).toBe(2147483000);
    await expectScrubbed();
  });
  it('rejects completion when cancellation precedes final account verification', async () => {
    await recoverySetup();
    const controller = new AbortController();
    const bridge = createSourceReadBridge({
      id: feedId, connection_id: connectionId, connector_key: SOURCE_KEY,
      feed_key: 'items', pinned_version: null, definition_version: VERSION,
      selected_artifact_hash: compiled.compiledCodeHash,
    }, {
      scope: { organizationId: orgId, principal: userId }, feedId,
      deadlineAt: Date.now() + 5000, flowId: recoveryFlow(),
      requestHash: sourceRecoveryHash({ feedId, artifact: compiled.compiledCodeHash }),
    }, controller.signal);
    const reading = bridge.run(async () => {
      await bridge.onChromeDispatch('navigate', {
        url: 'about:blank', new_tab: true, retain_on_interruption: true,
      });
      controller.abort();
      return ROWS;
    }).then(() => ({ error: undefined }), error => ({ error }));
    await serveRecovery(reading);
    expect((await reading).error).toMatchObject({ reason: 'timeout' });
    expect((await reading).error?.recovery).toBeUndefined();
    expect(await getTestDb()`SELECT status FROM runs
      WHERE organization_id = ${orgId} AND action_key = '__lobu_feed_read'`)
      .toEqual([{ status: 'timeout' }]);
    const [profile] = await getTestDb()`SELECT metadata FROM auth_profiles WHERE id =
      (SELECT auth_profile_id FROM connections WHERE id = ${connectionId})`;
    expect(Date.parse(profile.metadata.browser_recovery.expires_at)).toBeGreaterThan(Date.now() + 240_000);
    await expectScrubbed();
  });
  it('withholds recovery when cancellation races the cleanup acknowledgement', async () => {
    await recoverySetup();
    const controller = new AbortController();
    const reading = manageFeeds({
      action: 'read_feeds', reads: [{ feed_id: feedId, query: 'private query', limit: 2 }], timeout_ms: READ_TIMEOUT_MS,
    }, {} as Env, { ...recoveryContext(), abortSignal: controller.signal }) as Promise<Record<string, any>>;
    await serveRecovery(reading, { challenge: 'late', afterCleanup: () => controller.abort() });

    const failure = (await reading).results[0];
    expect(failure).toMatchObject({ ok: false, retryable: false, error_code: 'BROWSER_INTERRUPTED' });
    expect(failure.interruption.recovery).toBeUndefined();
    expect(failure.rows).toBeUndefined();
    expect(await getTestDb()`SELECT status FROM runs
      WHERE organization_id = ${orgId} AND action_key = '__lobu_feed_read'`)
      .toEqual([{ status: 'timeout' }]);
    const [profile] = await getTestDb()`SELECT metadata FROM auth_profiles WHERE id =
      (SELECT auth_profile_id FROM connections WHERE id = ${connectionId})`;
    expect(profile.metadata.browser_recovery).toBeUndefined();
    await expectScrubbed();
  });
  it('does not commit a handoff when the caller times out during finalization writes', async () => {
    const profile = await recoverySetup();
    const sql = getTestDb();
    let reached!: () => void;
    let release!: () => void;
    let settled!: () => void;
    const finalizing = new Promise<void>(resolve => { reached = resolve; });
    const proceed = new Promise<void>(resolve => { release = resolve; });
    const finalized = new Promise<void>(resolve => { settled = resolve; });
    const finish = browserRecovery.finishSourceBrowser;
    vi.spyOn(browserRecovery, 'finishSourceBrowser').mockImplementation(async (...args) => {
      expect(args[2].kind).toBe('retained');
      let locked!: (pid: number) => void;
      const acquired = new Promise<number>(resolve => { locked = resolve; });
      const holder = sql.begin(async tx => {
        // SELECT FOR UPDATE can inspect the lease, but its subsequent UPDATE waits.
        await tx`LOCK TABLE runs IN SHARE MODE`;
        locked(Number((await tx`SELECT pg_backend_pid() AS pid`)[0].pid));
        await proceed;
      });
      const pid = await acquired;
      const finishing = finish(...args);
      finishing.catch(() => {});
      try {
        await expect.poll(async () => (await sql`SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))
        ) AS waiting`)[0].waiting).toBe(true);
        reached();
        await proceed;
        await holder;
        return await finishing;
      } finally { release(); await holder; settled(); }
    });
    const reading = recoveryRead();
    const serving = serveRecovery(reading, { challenge: 'late' });
    await finalizing;
    try {
      const failure = (await reading).results[0];
      expect(failure).toMatchObject({ ok: false, interruption: { reason: 'timeout' } });
      expect(failure.interruption.recovery).toBeUndefined();
    } finally {
      release();
      await finalized;
      await serving;
    }
    await expect.poll(async () => (await sql`SELECT status FROM runs
      WHERE organization_id = ${orgId} AND action_key = '__lobu_feed_read'`)[0].status).toBe('timeout');
    expect((await sql`SELECT run_metadata FROM runs
      WHERE organization_id = ${orgId} AND action_key = '__lobu_feed_read'`)[0]
      .run_metadata.browser_recovery.state).not.toBe('ready');
    const [ownership] = await sql`SELECT metadata, clock_timestamp() AS observed_at
      FROM auth_profiles WHERE id = ${profile.id}`;
    expect(Date.parse(ownership.metadata.browser_recovery.expires_at)).toBeLessThanOrEqual(ownership.observed_at.getTime());
    expect(await sql.begin(tx => browserRecovery.browserAccountHeldByOtherRun(
      orgId, profile.id, Number(ownership.metadata.browser_recovery.run_id) + 1, tx,
    ))).toBe(false);
    await expectScrubbed();
  });
  it('admits one feed per browser account in a parallel batch and releases it after success', async () => {
    await recoverySetup();
    const sql = getTestDb();
    const [otherFeed] = await sql`INSERT INTO feeds
      (organization_id, connection_id, feed_key, status, config)
      SELECT organization_id, connection_id, feed_key, status, config
      FROM feeds WHERE id = ${feedId} RETURNING id`;
    const reads = [feedId, Number(otherFeed.id)].map(id => ({
      feed_id: id, query: 'private query', limit: 2,
    }));
    const reading = manageFeeds({ action: 'read_feeds', reads, timeout_ms: READ_TIMEOUT_MS },
      {} as Env, recoveryContext()) as Promise<Record<string, any>>;
    const jobs = await serveRecovery(reading);
    const results = (await reading).results;

    expect(results.filter((result: Record<string, any>) => result.ok)).toHaveLength(1);
    const blocked = results.find((result: Record<string, any>) => !result.ok);
    expect(blocked).toMatchObject({
      retryable: false,
      interruption: { reason: 'recovery_unavailable' },
    });
    expect(blocked.interruption.recovery).toBeUndefined();
    expect(jobs.filter(job => job.operation_key === 'navigate')).toHaveLength(1);

    const next = manageFeeds({
      action: 'read_feeds', reads: reads.filter(read => read.feed_id === blocked.feed_id), timeout_ms: READ_TIMEOUT_MS,
    }, {} as Env, recoveryContext()) as Promise<Record<string, any>>;
    await serveRecovery(next);
    expect((await next).results[0]).toMatchObject({ ok: true, rows: ROWS });
  });
  it('checks account ownership when an older browser step reaches the enqueue transaction', async () => {
    await recoverySetup();
    const parent = await createConnectorOperationRun({ organizationId: orgId, connectionId, connectorKey: SOURCE_KEY,
      operationKey: 'inspect', operationInput: {}, approvalMode: 'inline', policyPrincipalKind: 'user', policyPrincipalId: userId, createdByUserId: userId });
    const original = browserResources.connectionBrowserResource;
    let entered!: () => void, release!: () => void;
    const checked = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    let paused = false;
    vi.spyOn(browserResources, 'connectionBrowserResource').mockImplementation(async (...args) => {
      const resource = await original(...args);
      if (args[1] === connectionId && !paused) {
        paused = true; entered(); await resume;
      }
      return resource;
    });
    const older = dispatchChromeActionToExtension({ organizationId: orgId, parentRunId: parent.runId,
      actionKey: 'evaluate', actionInput: { expression: 'private query' }, skipAccountProbe: true });
    await checked;
    try {
      const reading = recoveryRead();
      await serveRecovery(reading, { challenge: 'late' });
      expect((await reading).results[0].interruption.recovery).toBeDefined();
    } finally { release(); }
    const jobs = await serveRecovery(older);
    expect(await older).toMatchObject({ status: 'failed', interruption: { reason: 'recovery_unavailable' } });
    expect(jobs).toHaveLength(0);
  });
  it.each([{ status: 'pending', legacy: false }, { status: 'running', legacy: false }, { status: 'pending', legacy: true }])('does not take ownership from an already $status browser step (legacy=$legacy)', async ({ status, legacy }) => {
    await recoverySetup();
    const sql = getTestDb();
    const parent = await createConnectorOperationRun({ organizationId: orgId, connectionId, connectorKey: SOURCE_KEY,
      operationKey: 'inspect', operationInput: {}, approvalMode: 'inline', policyPrincipalKind: 'user', policyPrincipalId: userId, createdByUserId: userId });
    if (legacy) await sql`UPDATE runs SET run_metadata = run_metadata - 'browser_binding' WHERE id = ${parent.runId}`;
    const controller = new AbortController();
    const older = dispatchChromeActionToExtension({ organizationId: orgId, parentRunId: parent.runId,
      actionKey: 'evaluate', actionInput: { expression: 'private query' }, skipAccountProbe: true, abortSignal: controller.signal });
    const child = await waitForChild();
    if (status === 'running') expect(await answerBrowser(older, false)).toBe(Number(child.id));
    try {
      await expect(sql.begin(async tx => {
        const run = await createConnectorOperationRun({ organizationId: orgId, connectionId, connectorKey: SOURCE_KEY,
          operationKey: 'inspect', operationInput: {}, approvalMode: 'inline', policyPrincipalKind: 'user', policyPrincipalId: userId, createdByUserId: userId, db: tx });
        await claimSourceBrowser({ runId: run.runId, requestHash: 'synthetic-request',
          scope: { organizationId: orgId, principal: userId }, flowId: recoveryFlow(), deadlineAt: Date.now() + 5000 }, tx);
      })).rejects.toThrow('unfinished browser step');
    } finally { controller.abort(); await older; }
  });
  it('uses the database deadline for source authority when the gateway clock differs', async () => {
    await recoverySetup();
    const reading = recoveryRead();
    const sql = getTestDb();
    let parentId = 0;
    await expect.poll(async () => {
      const [run] = await sql`SELECT id FROM runs WHERE organization_id = ${orgId}
        AND action_key = '__lobu_feed_read' AND status = 'running'`;
      parentId = Number(run?.id ?? 0); return parentId;
    }).toBeGreaterThan(0);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 10 * 60_000);
    try {
      expect((await resolveRunConnectorPolicy({ organizationId: orgId, runId: parentId }))?.effect).toBe('auto');
      await sql`UPDATE runs SET expires_at = clock_timestamp() - interval '1 second' WHERE id = ${parentId}`;
      clock.mockReturnValue(now - 10 * 60_000);
      expect((await resolveRunConnectorPolicy({ organizationId: orgId, runId: parentId }))?.effect).toBe('deny');
    } finally {
      clock.mockRestore();
      await serveRecovery(reading);
    }
  });
  it('does not expire another reader when the gateway clock is ahead of Postgres', async () => {
    const profile = await recoverySetup();
    const reading = recoveryRead(); await serveRecovery(reading, { challenge: 'late' });
    const recovery = (await reading).results[0].interruption.recovery;
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 10 * 60_000);
    expect(await browserRecovery.browserAccountHeldByOtherRun(orgId, profile.id, Number(recovery.recovery_id.split('.')[0]) + 1, getTestDb())).toBe(true);
    await expect(authorizeRecoveryAction({ scope: { organizationId: orgId, principal: userId }, flowId: recoveryFlow(),
      connectionId: recovery.chrome_connection_id, action: 'screenshot', input: { recovery_id: recovery.recovery_id, tab_id: 77 } })).resolves.toMatchObject({ mode: 'observe' });
  });
  it.each(['before_dispatch', 'after_read'] as const)('does not replay a consumed recovery after response loss %s', async point => {
    await recoverySetup();
    const interrupted = recoveryRead(); await serveRecovery(interrupted, { challenge: 'late' });
    const id = (await interrupted).results[0].interruption.recovery.recovery_id;
    const controller = new AbortController();
    const resumed = manageFeeds({ action: 'read_feeds', reads: [{ feed_id: feedId, query: 'private query', limit: 2, recovery_id: id }], timeout_ms: READ_TIMEOUT_MS },
      {} as Env, { ...recoveryContext(), abortSignal: controller.signal }) as Promise<Record<string, any>>;
    if (point === 'before_dispatch') {
      await expect.poll(async () => (await getTestDb()`SELECT EXISTS (SELECT 1 FROM runs
        WHERE organization_id = ${orgId} AND run_metadata->'browser_recovery'->>'resumed' = 'true') AS resumed`)[0].resumed).toBe(true);
      controller.abort();
      await resumed;
    } else await serveRecovery(resumed, { afterCleanup: () => controller.abort() });
    expect((await resumed).results[0]).toMatchObject({ ok: false, retryable: false, interruption: { reason: 'timeout' } });
    expect((await resumed).results[0]).not.toHaveProperty('rows');
    const replay = recoveryRead(id);
    expect(await serveRecovery(replay)).toHaveLength(0);
    expect((await replay).results[0]).toMatchObject({ ok: false, retryable: false, interruption: { reason: 'recovery_unavailable' } });
    await expectScrubbed();
  });
  it.each(['probe', 'late'] as const)('recovery retains an exact interrupted tab during %s and returns a non-retryable handoff', async challenge => {
    await recoverySetup(); const reading = recoveryRead(); const jobs = await serveRecovery(reading, { challenge });
    const failure = (await reading).results[0];
    expect(failure, JSON.stringify(failure)).toMatchObject({ ok: false, retryable: false, error_code: 'BROWSER_INTERRUPTED', interruption: { reason: 'challenge_required', recovery: { tab_id: 77, target_id: 'synthetic-target', window_id: 3, device_worker_id: deviceId } } });
    expect(jobs.at(-1)?.action_input.browser_recovery_control.mode).toBe('retain');
    expect(jobs.at(-1)?.action_input.browser_recovery_control.expires_at).toBe(failure.interruption.recovery.expires_at);
    expect(jobs.at(-1)?.action_input.browser_recovery_control.remaining_ms).toBeGreaterThan(0);
    expect(jobs.at(-1)?.action_input.browser_recovery_control.remaining_ms).toBeLessThanOrEqual(SOURCE_BROWSER_RETENTION_MS);
    expect(jobs.at(-1)?.action_input.browser_recovery_control.poll_elapsed_ms).toBeGreaterThanOrEqual(0);
    await expectScrubbed();
    const [held] = await getTestDb()`SELECT connector_version, run_metadata FROM runs WHERE id = ${Number(failure.interruption.recovery.recovery_id.split('.')[0])} AND organization_id = ${orgId}`;
    expect(held.connector_version).toBe(VERSION);
    expect(held.run_metadata.browser_recovery).not.toHaveProperty('run');
    expect(held.run_metadata.browser_recovery).not.toHaveProperty('connector_version');
    const recovery = failure.interruption.recovery;
    expect(await authorizeRecoveryAction({ scope: { organizationId: orgId, principal: userId }, flowId: recoveryFlow(), connectionId: recovery.chrome_connection_id, action: 'screenshot', input: { recovery_id: recovery.recovery_id, tab_id: 77 } })).toMatchObject({ mode: 'observe', target_id: 'synthetic-target' });
  });
  it('an opted-in recovery read cancels without a retry or handoff', async () => {
    await recoverySetup(); const controller = new AbortController();
    const reading = manageFeeds({ action: 'read_feeds', reads: [{ feed_id: feedId, query: 'private query', limit: 2 }], timeout_ms: READ_TIMEOUT_MS }, {} as Env, { ...recoveryContext(), abortSignal: controller.signal }) as Promise<Record<string, any>>;
    expect(await answerBrowser(reading, false)).toBeDefined(); controller.abort();
    const failure = (await reading).results[0];
    expect(failure).toMatchObject({ ok: false, error_code: 'BROWSER_INTERRUPTED', retryable: false, interruption: { reason: 'timeout' } });
    expect(failure.interruption.recovery).toBeUndefined(); await expectScrubbed();
  });
  it('recovery consumes once, rejects competing claims, and freshly verifies the account before and after reading', async () => {
    await recoverySetup(); const interrupted = recoveryRead(); await serveRecovery(interrupted, { challenge: 'late' });
    const id = (await interrupted).results[0].interruption.recovery.recovery_id;
    const reads = [recoveryRead(id), recoveryRead(id)]; const jobs = await serveRecovery(Promise.all(reads));
    const results = (await Promise.all(reads)).map(r => r.results[0]);
    expect(results.filter(r => r.ok)).toHaveLength(1); expect(results.find(r => !r.ok)).toMatchObject({ retryable: false });
    expect(jobs.filter(j => j.operation_key === 'navigate')).toHaveLength(0);
    expect(jobs.filter(j => j.action_input?.expression === 'self_probe')).toHaveLength(2);
    expect(jobs.filter(j => j.operation_key === 'close_tab')).toHaveLength(1);
    expect(results.find(r => r.ok).rows).toEqual(ROWS);
    expect((await recoveryRead(id)).results[0]).toMatchObject({ ok: false, retryable: false });
  });
  it.each(['timeout', 'cancelled'])('rejects a recovery whose source run became %s after retention', async status => {
    await recoverySetup();
    const interrupted = recoveryRead();
    await serveRecovery(interrupted, { challenge: 'late' });
    const id = (await interrupted).results[0].interruption.recovery.recovery_id;
    await getTestDb()`UPDATE runs SET status = ${status} WHERE id = ${Number(id.split('.')[0])} AND organization_id = ${orgId}`;
    const resumed = recoveryRead(id);
    const jobs = await serveRecovery(resumed);
    expect((await resumed).results[0]).toMatchObject({ ok: false, retryable: false, interruption: { reason: 'recovery_unavailable' } });
    expect(jobs).toHaveLength(0);
  });
  it('recovery refuses a changed request without consuming the original continuation', async () => {
    await recoverySetup(); const interrupted = recoveryRead(); await serveRecovery(interrupted, { challenge: 'probe' });
    const id = (await interrupted).results[0].interruption.recovery.recovery_id;
    expect((await recoveryRead(id, 'plain')).results[0]).toMatchObject({ ok: false, retryable: false });
    const resumed = recoveryRead(id); await serveRecovery(resumed); expect((await resumed).results[0].ok).toBe(true);
  });
  it.each(['observation', 'resume'])('uses the parent run requester for recovery %s authority', async mode => {
    await recoverySetup();
    const interrupted = recoveryRead(); await serveRecovery(interrupted, { challenge: 'late' });
    const recovery = (await interrupted).results[0].interruption.recovery;
    await getTestDb()`UPDATE runs SET created_by_user_id = NULL
      WHERE id = ${Number(recovery.recovery_id.split('.')[0])} AND organization_id = ${orgId}`;
    if (mode === 'observation') {
      await expect(authorizeRecoveryAction({ scope: { organizationId: orgId, principal: userId }, flowId: recoveryFlow(),
        connectionId: recovery.chrome_connection_id, action: 'screenshot',
        input: { recovery_id: recovery.recovery_id, tab_id: 77 } })).rejects.toThrow('requester');
    } else {
      const resumed = recoveryRead(recovery.recovery_id); const jobs = await serveRecovery(resumed);
      expect((await resumed).results[0]).toMatchObject({ ok: false, retryable: false, interruption: { reason: 'recovery_unavailable' } });
      expect(jobs).toHaveLength(0);
    }
  });
  it('recovery accepts the same source sort with reordered JSON keys', async () => {
    await recoverySetup();
    const read = (sort: { column: string; order: 'desc' }, recovery_id?: string) => manageFeeds({
      action: 'read_feeds', reads: [{ feed_id: feedId, query: 'private query', limit: 2, sort, recovery_id }], timeout_ms: READ_TIMEOUT_MS,
    }, {} as Env, recoveryContext()) as Promise<Record<string, any>>;
    const interrupted = read({ column: 'id', order: 'desc' });
    await serveRecovery(interrupted, { challenge: 'late' });
    const resumed = read({ order: 'desc', column: 'id' }, (await interrupted).results[0].interruption.recovery.recovery_id);
    await serveRecovery(resumed);
    expect((await resumed).results[0]).toMatchObject({ ok: true, rows: ROWS });
  });
  it('rejects malformed recovery IDs without dispatching or consuming the valid recovery', async () => {
    await recoverySetup();
    const interrupted = recoveryRead();
    await serveRecovery(interrupted, { challenge: 'late' });
    const id = (await interrupted).results[0].interruption.recovery.recovery_id;
    for (const invalid of ['missing-delimiter', '0.invalid', 'not-a-number.invalid',
      '9007199254740992.invalid', `0${id}`, ` ${id}`, `${id}.extra`, id.split('.')[0]]) {
      const reading = recoveryRead(invalid);
      expect(await serveRecovery(reading)).toHaveLength(0);
      expect((await reading).results[0]).toMatchObject({ ok: false, retryable: false, interruption: { reason: 'recovery_unavailable' } });
    }
    const resumed = recoveryRead(id);
    await serveRecovery(resumed);
    expect((await resumed).results[0]).toMatchObject({ ok: true, rows: ROWS });
  });
  it('refuses recovery when resolved connector bytes change under the same catalog version', async () => {
    await recoverySetup();
    const interrupted = recoveryRead();
    await serveRecovery(interrupted, { challenge: 'late' });
    const id = (await interrupted).results[0].interruption.recovery.recovery_id;
    // A cloud image can replace bundled bytes before catalog metadata refreshes.
    const resolver = vi.spyOn(connectorCode, 'resolveConnectorCodeForKey')
      .mockResolvedValue(`${compiled.compiledCode}\n/* synthetic image revision */`);
    const changed = recoveryRead(id);
    const jobs = await serveRecovery(changed);
    expect(resolver).toHaveBeenCalledWith(SOURCE_KEY, orgId, VERSION);
    expect((await changed).results[0]).toMatchObject({ ok: false, retryable: false, interruption: { reason: 'recovery_unavailable' } });
    expect(jobs).toHaveLength(0);
    resolver.mockRestore();
    const unchanged = recoveryRead(id);
    await serveRecovery(unchanged);
    expect((await unchanged).results[0]).toMatchObject({ ok: true, rows: ROWS });
  });
  it.each([false, true])('rejects missing final identity without inventing a login failure (host cleanup=%s)', async hostCleanup => {
    const profile = await recoverySetup();
    const notify = vi.spyOn(notifications, 'notifyBrowserAuthExpired').mockResolvedValue();
    const sql = getTestDb();
    await sql`UPDATE feeds SET config = config || ${sql.json({ synthetic_host_cleanup: hostCleanup })}::jsonb WHERE id = ${feedId}`;
    const reading = recoveryRead();
    await serveRecovery(reading, { missingIdentityAfter: 1 });
    const failure = (await reading).results[0];
    expect(failure).toMatchObject({ ok: false, retryable: false, interruption: { reason: 'recovery_unavailable' } });
    expect(failure.rows).toBeUndefined();
    expect(failure.interruption.recovery).toBeUndefined();
    expect((await sql`SELECT status FROM auth_profiles WHERE id = ${profile.id}`)[0].status).toBe('active');
    expect((await sql`SELECT status FROM connections WHERE id = ${connectionId}`)[0].status).toBe('active');
    expect(notify).not.toHaveBeenCalled();
    await expectScrubbed();
  });
  it('rejects missing identity on the resumed source tab without inventing a login failure', async () => {
    const profile = await recoverySetup();
    const notify = vi.spyOn(notifications, 'notifyBrowserAuthExpired').mockResolvedValue();
    const sql = getTestDb();
    const interrupted = recoveryRead(); await serveRecovery(interrupted, { challenge: 'late' });
    const resumed = recoveryRead((await interrupted).results[0].interruption.recovery.recovery_id);
    await serveRecovery(resumed, { missingIdentityAfter: 0 });
    const failure = (await resumed).results[0];
    expect(failure).toMatchObject({ ok: false, retryable: false, interruption: { reason: 'recovery_unavailable' } });
    expect(failure.rows).toBeUndefined();
    expect((await sql`SELECT status FROM auth_profiles WHERE id = ${profile.id}`)[0].status).toBe('active');
    expect(notify).not.toHaveBeenCalled();
  });
  it('rejects a leased read without a confirmed exact source tab', async () => {
    await recoverySetup();
    const reading = recoveryRead();
    await serveRecovery(reading, { missingTabIdentity: true });
    const failure = (await reading).results[0];
    expect(failure).toMatchObject({ ok: false, retryable: false, interruption: { reason: 'recovery_unavailable' } });
    expect(failure.rows).toBeUndefined();
    expect(failure.interruption.recovery).toBeUndefined();
  });
  it('records final account verification failure when the host cleans up the source tab', async () => {
    await recoverySetup();
    const sql = getTestDb();
    await sql`UPDATE feeds SET config = config || '{"synthetic_host_cleanup":true}'::jsonb WHERE id = ${feedId}`;
    const reading = recoveryRead();
    await serveRecovery(reading, { changedAccount: true });
    expect((await reading).results[0]).toMatchObject({ ok: false, interruption: { reason: 'account_mismatch' } });
    expect((await reading).results[0].rows).toBeUndefined();
    expect(await sql`SELECT status, action_output, action_input->>'scrubbed' AS scrubbed FROM runs
      WHERE organization_id = ${orgId} AND action_key = '__lobu_feed_read'`)
      .toEqual([{ status: 'failed', action_output: null, scrubbed: 'true' }]);
  });
  it('recovery success requires the expected account after the source returned rows', async () => {
    await recoverySetup(); const interrupted = recoveryRead(); await serveRecovery(interrupted, { challenge: 'late' });
    const resumed = recoveryRead((await interrupted).results[0].interruption.recovery.recovery_id);
    await serveRecovery(resumed, { changedAccount: true });
    expect((await resumed).results[0]).toMatchObject({ ok: false, retryable: false, interruption: { reason: 'account_mismatch' } });
    expect((await resumed).results[0].rows).toBeUndefined();
  });
  it('does not issue a handoff when acknowledged retention also returns an interruption', async () => {
    await recoverySetup();
    const reading = recoveryRead();
    await serveRecovery(reading, { challenge: 'late', cleanupMarker: true });
    const failure = (await reading).results[0];
    expect(failure).toMatchObject({ ok: false, retryable: false, interruption: { reason: 'account_mismatch' } });
    expect(failure.interruption.recovery).toBeUndefined();
    expect(failure.rows).toBeUndefined();
  });
  it('recovery does not issue a handoff without cleanup acknowledgement or after its one retry', async () => {
    await recoverySetup(); const failed = recoveryRead(); await serveRecovery(failed, { challenge: 'late', cleanupFails: true });
    expect((await failed).results[0].interruption.recovery).toBeUndefined();
    expect((await recoveryRead()).results[0]).toMatchObject({ ok: false, retryable: false });
  });
  it('recovery does not grant another handoff after one fresh read', async () => {
    await recoverySetup();
    const interrupted = recoveryRead(); await serveRecovery(interrupted, { challenge: 'late' });
    const resumed = recoveryRead((await interrupted).results[0].interruption.recovery.recovery_id);
    await serveRecovery(resumed, { challenge: 'late' });
    expect((await resumed).results[0].interruption.recovery).toBeUndefined();
  });
  it('recovery rejects another requester, a changed account binding, and an archived source', async () => {
    const profile = await recoverySetup(); const interrupted = recoveryRead(); await serveRecovery(interrupted, { challenge: 'late' });
    const recovery = (await interrupted).results[0].interruption.recovery;
    const request = { scope: { organizationId: orgId, principal: userId }, flowId: recoveryFlow(), connectionId: recovery.chrome_connection_id, action: 'screenshot', input: { recovery_id: recovery.recovery_id, tab_id: 77 } };
    await expect(authorizeRecoveryAction({ ...request, scope: { ...request.scope, agentId: 'synthetic-other-agent' } })).rejects.toThrow('requester');
    await expect(authorizeRecoveryAction({ ...request, flowId: 'another-session' })).rejects.toThrow('requester');
    await getTestDb()`UPDATE auth_profiles SET auth_data = auth_data || '{"account_id":"changed"}'::jsonb WHERE id = ${profile.id}`;
    await expect(authorizeRecoveryAction(request)).rejects.toThrow('binding');
    await getTestDb()`UPDATE auth_profiles SET auth_data = auth_data || '{"account_id":"fixture-account"}'::jsonb WHERE id = ${profile.id}`;
    await getTestDb()`UPDATE feeds SET status = 'paused' WHERE id = ${feedId}`;
    await expect(authorizeRecoveryAction(request)).rejects.toThrow('no longer readable');
  });

  it.each(['0.9.6', '0.9.8'])('an unleased reader on %s closes its scratch tab and is probed once on success', async appVersion => {
    await recoverySetup();
    const oldExtension = () => getTestDb()`UPDATE device_workers SET app_version = ${appVersion} WHERE id = ${deviceId}::uuid`;
    await oldExtension(); const failed = recoveryRead(); const failedJobs = await serveRecovery(failed, { challenge: 'late', appVersion });
    expect((await failed).results[0]).toMatchObject({ ok: false, retryable: false, interruption: { reason: 'challenge_required' } });
    expect((await failed).results[0].interruption.recovery).toBeUndefined();
    expect(failedJobs.at(-1)).toMatchObject({ operation_key: 'close_tab', action_input: { tab_id: 77 } });
    expect(failedJobs.at(-1)?.action_input).not.toHaveProperty('browser_recovery_control');
    await oldExtension(); const read = recoveryRead(); const jobs = await serveRecovery(read, { appVersion });
    expect((await read).results[0]).toMatchObject({ ok: true, rows: ROWS });
    expect(jobs.filter(j => j.action_input?.expression === 'self_probe')).toHaveLength(1);
  });

  it('recovery operations retain normal approval policy and receive only host-stamped authority at poll', async () => {
    await recoverySetup(); const interrupted = recoveryRead(); await serveRecovery(interrupted, { challenge: 'late' });
    const recovery = (await interrupted).results[0].interruption.recovery;
    await upsertEntityApprovalPolicy(orgId, { resourceClass: 'connector_action', connectorKey: 'chrome', effects: { execute: 'auto' } });
    const available = await handleListAvailable({ action: 'list_available', connection_id: recovery.chrome_connection_id }, recoveryContext()) as Record<string, any>;
    const operation = available.operations.find((item: Record<string, any>) => item.operation_key === 'screenshot');
    expect(operation).toBeDefined();
    const args = { action: 'execute' as const, connection_id: recovery.chrome_connection_id, operation_key: operation.operation_key, background: true,
      input: { tab_id: 77, recovery_id: recovery.recovery_id, browser_recovery_control: { mode: 'act', tab_id: 999 } } };
    const queued = await handleExecute(args, recoveryContext(), {} as Env) as Record<string, any>;
    expect(queued, JSON.stringify(queued)).toHaveProperty('run_id');
    const response = await post('/api/workers/poll', { body: { worker_id: WORKER_ID, platform: 'chrome-extension', app_version: '9.9.0', capabilities: { 'browser.debugger': true } } });
    const job = await response.json();
    expect(job).toMatchObject({ run_id: queued.run_id, action_input: { browser_recovery_control: { mode: 'observe', tab_id: 77, target_id: 'synthetic-target' } } });
    await post('/api/workers/complete-action', { body: { run_id: job.run_id, worker_id: WORKER_ID, status: 'success', action_output: {} } });
    await upsertEntityApprovalPolicy(orgId, { resourceClass: 'connector_action', connectorKey: 'chrome', operationKey: qualifiedOperationKey('chrome', 'screenshot'), effects: { execute: 'deny' } });
    const denied = await handleExecute(args, recoveryContext(), {} as Env) as Record<string, any>;
    expect(denied).toHaveProperty('error');
  });

  it('recovery rechecks origin, Chrome device binding, and expiry before observations', async () => {
    await recoverySetup(); const interrupted = recoveryRead(); await serveRecovery(interrupted, { challenge: 'late' });
    const recovery = (await interrupted).results[0].interruption.recovery;
    const request = { scope: { organizationId: orgId, principal: userId }, flowId: recoveryFlow(), connectionId: recovery.chrome_connection_id, action: 'screenshot', input: { recovery_id: recovery.recovery_id, tab_id: 77 } };
    const sql = getTestDb();
    await sql`UPDATE connections SET device_worker_id = NULL WHERE id = ${recovery.chrome_connection_id}`;
    await expect(authorizeRecoveryAction(request)).rejects.toThrow('another device');
    await sql`UPDATE connections SET device_worker_id = ${deviceId}::uuid WHERE id = ${recovery.chrome_connection_id}`;
    await sql`UPDATE connector_definitions SET browser = jsonb_set(browser, '{origins}', '["https://source.example","https://changed.example"]'::jsonb) WHERE organization_id = ${orgId} AND key = ${SOURCE_KEY}`;
    await expect(authorizeRecoveryAction(request)).rejects.toThrow('binding');
    const runId = Number(recovery.recovery_id.split('.')[0]);
    await sql`UPDATE runs SET run_metadata = jsonb_set(run_metadata, '{browser_recovery,expires_at}', to_jsonb('2000-01-01T00:00:00Z'::text)) WHERE id = ${runId} AND organization_id = ${orgId}`;
    await expect(authorizeRecoveryAction(request)).rejects.toThrow('expired');
  });

});
