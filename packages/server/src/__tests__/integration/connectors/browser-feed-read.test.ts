import { describe, expect, it, vi } from 'vitest';
import { generateSecureToken, hashToken } from '../../../auth/oauth/utils';
import { verifyBrowserConnection } from '../../../tools/admin/helpers/verify-browser-connection';
import { sourceRecoveryHash } from '../../../lib/browser-recovery';
import * as browserRecovery from '../../../lib/browser-recovery';
import { createSourceReadBridge } from '../../../lib/source-read-bridge';
import { COMPILE_CONFIG_HASH } from '@lobu/connector-worker/compile';
import type { Env } from '../../../index';
import { upsertEntityApprovalPolicy } from '../../../authz/entity-policy';
import { sweepAbandonedDeviceFeedReadRuns } from '../../../scheduled/check-stalled-executions';
import { manageConnections } from '../../../tools/admin/manage_connections';
import { ensureLiveBrowserProfile } from '../../../utils/live-browser-profile';
import { createAuthProfile } from '../../../utils/auth-profiles';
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
import { extractConnectorMetadata } from '../../../utils/connector-compiler';
import * as inlineAttachments from '../../../utils/inline-attachments';
import { getTestDb } from '../../setup/test-db';
import { addUserToOrganization, createTestAgent, createTestOrganization, createTestUser } from '../../setup/test-fixtures';
import { post } from '../../setup/test-helpers';
import { serveWorkerJobs } from '../../setup/worker-poll';
import * as sourceListeners from '../../../runs/source-feed-listener';
import * as sourceNotifications from '../../../runs/feed-notifications';
import * as cloudCredentials from '../../../connect/cloud-credential';
import * as connectorCode from '../../../utils/ensure-connector-installed';
import { sourceFeedScopeKey } from '../../../runs/source-feed-subscriptions';
import { runAutomationScriptTask } from '../../../automations/script-task';
import { SOURCE_KEY, VERSION, WORKER_ID, PROBE_URL, SOURCE, ROWS, READ_TIMEOUT_MS, orgId, userId, deviceId, connectionId, feedId, compiled, context, read, pollBrowser, answerBrowser, waitForChild, expectScrubbed, setConnectionId, useBrowserSourceFixture, liveDefinition } from './browser-feed-read-fixture';

describe('compiled browser source reads', () => {
  useBrowserSourceFixture();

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
    setConnectionId(Number(action === 'create' ? result.connection.id : result.connection_id));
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
});
