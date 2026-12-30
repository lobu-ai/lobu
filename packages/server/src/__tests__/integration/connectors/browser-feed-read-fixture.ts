/**
 * Shared fixture for the browser-feed-read*.test.ts files, split from one
 * file so the duration-balanced shard sequencer can place them on different
 * shards. Each test file gets its own module instance.
 */
import { COMPILE_CONFIG_HASH } from '@lobu/connector-worker/compile';
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from 'vitest';
import type { Env } from '../../../index';
import { upsertEntityApprovalPolicy } from '../../../authz/entity-policy';
import { initWorkspaceProvider } from '../../../workspace';
import { manageFeeds } from '../../../tools/admin/manage_feeds';
import type { ToolContext } from '../../../tools/registry';
import { compileConnectorSource, extractConnectorMetadata } from '../../../utils/connector-compiler';
import { deviceManifestHash, type DeviceConnectorManifest } from '../../../worker-api/device-manifests';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import { addUserToOrganization, createTestOrganization, createTestUser } from '../../setup/test-fixtures';
import { post } from '../../setup/test-helpers';
import { serveWorkerJobs } from '../../setup/worker-poll';

export const SOURCE_KEY = 'browser-read-fixture';
export const VERSION = '0.0.1';
export const WORKER_ID = 'browser-source-read-worker';
export const PROBE_URL = 'https://source.example/account';
export const SOURCE = `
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
export const CHROME: DeviceConnectorManifest = {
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
export const CHROME_HASH = deviceManifestHash(CHROME);
export const ROWS = [{ id: 'source-item', text: 'private browser source result' }];
/** Read budget, and the deadline for the worker loop that serves the read. */
export const READ_TIMEOUT_MS = 15_000;
export let orgId: string;
export let userId: string;
export let deviceId: string;
export let connectionId: number;
export let feedId: number;
export let compiled: Awaited<ReturnType<typeof compileConnectorSource>>;
let metadata: Awaited<ReturnType<typeof extractConnectorMetadata>>;

export function context(): ToolContext {
  return { organizationId: orgId, userId, memberRole: 'owner', scopes: ['mcp:read', 'mcp:write', 'mcp:admin'] } as ToolContext;
}

export async function read(ctx = context(), query = 'private query'): Promise<Record<string, any>> {
  return manageFeeds({ action: 'read_feeds', reads: [{ feed_id: feedId, query, limit: 2 }], timeout_ms: READ_TIMEOUT_MS }, {} as Env, ctx) as Promise<Record<string, any>>;
}

export function pollBrowser(appVersion = '9.9.0', workerId = WORKER_ID): Promise<Record<string, any> | null> {
  return post('/api/workers/poll', { body: {
    worker_id: workerId, platform: 'chrome-extension', app_version: appVersion,
    capabilities: { 'browser.debugger': true, 'browser.tabs': true },
  } }).then((response) => {
    expect(response.status).toBe(200);
    return response.json();
  });
}

/** The real worker poll/complete routes carry observations across DB connections. */
export async function answerBrowser(reading: Promise<Record<string, any>>, answer = true, identity: string | null = 'fixture-account', workerId = WORKER_ID): Promise<number | undefined> {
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

export async function waitForChild() {
  const sql = getTestDb();
  await expect.poll(async () => Number((await sql`SELECT count(*) AS n FROM runs
    WHERE organization_id = ${orgId} AND action_key = 'evaluate'`)[0].n)).toBe(1);
  return (await sql`SELECT * FROM runs WHERE organization_id = ${orgId} AND action_key = 'evaluate'`)[0];
}

export async function expectScrubbed() {
  const sql = getTestDb();
  await expect.poll(async () => Number((await sql`SELECT count(*) AS n FROM runs WHERE organization_id = ${orgId}
    AND (status IN ('pending', 'running', 'claimed') OR action_output IS NOT NULL
      OR action_input->>'scrubbed' IS DISTINCT FROM 'true')`)[0].n)).toBe(0);
  expect(JSON.stringify(await sql`SELECT action_input, action_output, error_message FROM runs WHERE organization_id = ${orgId}`)).not.toContain('private');
}

export function setConnectionId(id: number): void {
  connectionId = id;
}

/** The per-test org, Chrome device, compiled source connection and feed every browser read file starts from. */
export function useBrowserSourceFixture(): void {
  beforeAll(async () => { await initWorkspaceProvider(); compiled = await compileConnectorSource(SOURCE); metadata = await extractConnectorMetadata(compiled.compiledCode); });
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
          ${sql.json(isChrome ? CHROME.actions_schema! : metadata.actions!)}, ${sql.json({ methods: [{ type: 'none' }] })},
          ${sql.json(isChrome ? [] : [{ key: 'message.created', label: 'New message', resourceType: 'message' }])}, ${isChrome ? null : sql.json(metadata.browser!)})`;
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
}

export async function liveDefinition() {
  const sql = getTestDb();
  await sql`UPDATE connector_definitions SET auth_schema = ${sql.json({methods:[{type:'browser',mode:'live'}]})},
    browser = ${sql.json({origins:['https://source.example'],accountProbe:{url:PROBE_URL,expression:'self_probe'}})}, supports_execute = true
    WHERE organization_id = ${orgId} AND key = ${SOURCE_KEY}`;
  await upsertEntityApprovalPolicy(orgId, { resourceClass:'connector_action',connectorKey:SOURCE_KEY,effects:{execute:'auto'} });
}
