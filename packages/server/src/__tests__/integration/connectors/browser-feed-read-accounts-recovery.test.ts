import { describe, expect, it, vi } from 'vitest';
import { resolveRunConnectorPolicy } from '../../../authz/operation-run-policy';
import * as browserResources from '../../../connectors/browser-resource';
import { handleExecute } from '../../../tools/admin/manage_operations/handlers/execute';
import { verifyBrowserConnection } from '../../../tools/admin/helpers/verify-browser-connection';
import { deriveBrowserActionContext } from '../../../worker-api/browser-action-context';
import { authorizeRecoveryAction, claimSourceBrowser, finishSourceBrowser, saveSourceBrowserTab, sourceRecoveryHash, SOURCE_BROWSER_RETENTION_MS } from '../../../lib/browser-recovery';
import * as browserRecovery from '../../../lib/browser-recovery';
import { createSourceReadBridge } from '../../../lib/source-read-bridge';
import type { Env } from '../../../index';
import { upsertEntityApprovalPolicy } from '../../../authz/entity-policy';
import { manageConnections } from '../../../tools/admin/manage_connections';
import { manageAuthProfiles } from '../../../tools/admin/manage_auth_profiles';
import { ensureLiveBrowserProfile } from '../../../utils/live-browser-profile';
import { createAuthProfile } from '../../../utils/auth-profiles';
import * as connectionWrites from '../../../utils/connections';
import * as notifications from '../../../notifications/triggers';
import { createConnectorOperationRun } from '../../../runs/queue-service';
import { dispatchChromeActionToExtension } from '../../../worker-api/dispatch-chrome-action';
import { handleListAvailable } from '../../../tools/admin/manage_operations/handlers/list-available';
import { qualifiedOperationKey } from '../../../tools/admin/manage_operations/handlers/shared';
import { manageFeeds } from '../../../tools/admin/manage_feeds';
import { getTestDb } from '../../setup/test-db';
import { addUserToOrganization, createTestUser } from '../../setup/test-fixtures';
import { post } from '../../setup/test-helpers';
import { serveWorkerJobs } from '../../setup/worker-poll';
import * as connectorCode from '../../../utils/ensure-connector-installed';
import { SOURCE_KEY, VERSION, WORKER_ID, PROBE_URL, ROWS, READ_TIMEOUT_MS, orgId, userId, deviceId, connectionId, feedId, compiled, context, read, pollBrowser, answerBrowser, waitForChild, expectScrubbed, useBrowserSourceFixture, liveDefinition } from './browser-feed-read-fixture';

describe('compiled browser source reads', () => {
  useBrowserSourceFixture();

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

  it.each([
    { name: 'the same verified account', replacement: {}, moves: true },
    { name: 'a different account', replacement: { accountId: 'other-account' }, moves: false },
    { name: 'the same account that was never verified', replacement: { verifiedAt: null }, moves: false },
    { name: 'the same account waiting for sign-in', replacement: { status: 'pending_auth' as const }, moves: false },
    { name: "a colleague's login to the same account", replacement: { colleague: true }, moves: false },
  ])('moves a connection to another browser only with $name (moves: $moves)', async ({ replacement, moves }) => {
    await liveDefinition();
    const sql = getTestDb();
    const verifiedAt = new Date().toISOString();
    const original = await ensureLiveBrowserProfile({ organizationId: orgId, connectorKey: SOURCE_KEY, deviceWorkerId: deviceId, userId });
    await sql`UPDATE auth_profiles SET status = 'active', auth_data = ${sql.json({ mode: 'live', account_id: 'fixture-account', verified_at: verifiedAt })} WHERE id = ${original.id}`;
    await sql`UPDATE connections SET auth_profile_id = ${original.id}, visibility = 'private' WHERE id = ${connectionId}`;
    const colleague = await createTestUser({ email: 'colleague@example.test' });
    await addUserToOrganization(colleague.id, orgId, 'member');
    const [other] = await sql`INSERT INTO device_workers
      (user_id, worker_id, platform, app_version, capabilities, label, organization_id, last_seen_at, connector_manifests)
      SELECT user_id, 'synthetic-second-browser', platform, app_version, capabilities, 'Second browser', organization_id, NOW(), connector_manifests
      FROM device_workers WHERE id = ${deviceId}::uuid RETURNING id`;
    const target = await createAuthProfile({ organizationId: orgId, connectorKey: SOURCE_KEY,
      displayName: 'Second browser account', profileKind: 'browser_session', status: replacement.status ?? 'active',
      createdBy: replacement.colleague ? colleague.id : userId, deviceWorkerId: other.id,
      authData: { mode: 'live', account_id: replacement.accountId ?? 'fixture-account',
        ...(replacement.verifiedAt === null ? {} : { verified_at: verifiedAt }) } });

    const result = await manageConnections({ action: 'update', connection_id: connectionId,
      device_worker_id: other.id, auth_profile_slug: target.slug }, {} as Env, context());

    const [saved] = await sql`SELECT auth_profile_id, device_worker_id, status, visibility FROM connections WHERE id = ${connectionId}`;
    if (moves) {
      expect(result).toMatchObject({ action: 'update' });
      expect(saved).toEqual({ auth_profile_id: target.id, device_worker_id: other.id, status: 'active', visibility: 'private' });
    } else {
      expect(result).toMatchObject({ error: expect.any(String) });
      expect(saved).toMatchObject({ auth_profile_id: original.id, device_worker_id: deviceId });
    }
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
    /** This many probes find a page that has not loaded. */
    unloadedProbes?: number;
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
        : probe && probes <= (options.unloadedProbes ?? 0) ? { value: { __lobu_browser_interruption: { reason: 'loading_failure', message: 'Synthetic unloaded page' } } }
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

  it('shows its own tab when the account page only finishes loading in view, then reads', async () => {
    await recoverySetup();
    const reading = recoveryRead();
    const jobs = await serveRecovery(reading, { unloadedProbes: 2 });
    expect((await reading).results[0]).toMatchObject({ ok: true, rows: ROWS });
    expect(jobs.slice(0, 5).map(job => job.operation_key)).toEqual(['navigate', 'evaluate', 'focus_tab', 'evaluate', 'evaluate']);
    expect(jobs[2].action_input).toMatchObject({ tab_id: 77, draw_attention: false });
    await expectScrubbed();
  });
  it('reports an account page that never loads without marking the account signed out', async () => {
    const profile = await recoverySetup();
    const reading = recoveryRead();
    const jobs = await serveRecovery(reading, { unloadedProbes: Infinity });
    expect((await reading).results[0]).toMatchObject({ ok: false, interruption: { reason: 'loading_failure' } });
    expect(jobs.filter(job => job.operation_key === 'focus_tab')).toHaveLength(1);
    expect(jobs.at(-1)?.operation_key).toBe('close_tab');
    expect((await getTestDb()`SELECT status FROM auth_profiles WHERE id = ${profile.id}`)[0].status).toBe('active');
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
