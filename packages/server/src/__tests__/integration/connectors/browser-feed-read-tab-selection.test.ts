import { describe, expect, it } from 'vitest';
import { upsertEntityApprovalPolicy } from '../../../authz/entity-policy';
import { ensureLiveBrowserProfile } from '../../../utils/live-browser-profile';
import { createConnectorOperationRun } from '../../../runs/queue-service';
import { dispatchChromeActionToExtension } from '../../../worker-api/dispatch-chrome-action';
import { getTestDb } from '../../setup/test-db';
import { post } from '../../setup/test-helpers';
import { serveWorkerJobs } from '../../setup/worker-poll';
import { SOURCE_KEY, WORKER_ID, PROBE_URL, orgId, userId, deviceId, connectionId, feedId, read, pollBrowser, expectScrubbed, useBrowserSourceFixture } from './browser-feed-read-fixture';

describe('compiled browser source reads', () => {
  useBrowserSourceFixture();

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
});
