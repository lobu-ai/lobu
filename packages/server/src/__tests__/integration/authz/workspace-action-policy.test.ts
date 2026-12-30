/**
 * Workspace policy on setup actions, driven through the tool boundary and the
 * run_sdk client: a rule blocks or holds an agent, an Automation and a
 * connected app wherever the call comes from, a held call runs as its requester
 * once a person approves it, and people are never stopped.
 */
import { REDACTED_SENTINEL } from '@lobu/core';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getRequiredAccessLevel } from '../../../auth/tool-access';
import { ACTION_GOVERNANCE, governanceOf } from '../../../authz/action-governance';
import { upsertEntityApprovalPolicy, type WriteResourceClass } from '../../../authz/entity-policy';
import { isLegalActionEffect } from '../../../authz/write-action-manifest';
import type { Env } from '../../../index';
import { buildClientSDK } from '../../../sandbox/client-sdk';
import { ADMIN_TOOLS } from '../../../tools/admin';
import { approvedActionRunner } from '../../../tools/admin/action-tool-registry';
import { type AuthContext, executeTool, toToolContext } from '../../../tools/execute';
import type { ToolContext } from '../../../tools/registry';
import { initWorkspaceProvider } from '../../../workspace';
import { expectHeldWithItsNotification } from '../../setup/held-approval';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestAgent,
  createTestConnection,
  createTestConnectorDefinition,
  createTestEntity,
  createTestOrganization,
  createTestUser,
  insertChatConnectionRow,
  linkChatIdentityInGraph,
} from '../../setup/test-fixtures';

const ENV = {
  ENVIRONMENT: 'test',
  DATABASE_URL: process.env.DATABASE_URL,
  JWT_SECRET: 'test-jwt-secret-for-testing-only',
  BETTER_AUTH_SECRET: 'test-auth-secret-for-testing-only',
  RATE_LIMIT_ENABLED: 'false',
} as Env;

const CONNECTOR = 'policy.demo';
const APP_KEY = 'pat:policy-app';
const CHANGE = ['create', 'update', 'delete'] as const;
type Effect = 'auto' | 'approval' | 'deny';

interface Pending {
  status: string;
  run_id: number;
}

function actionsOf(schema: any): string[] {
  const variants = schema.anyOf ?? [schema];
  return variants.flatMap((variant: any) => {
    const action = variant.properties?.action;
    if (!action) return [];
    return action.const !== undefined ? [action.const] : (action.enum ?? action.anyOf.map((entry: any) => entry.const));
  });
}

describe('policy table', () => {
  it('has a decision for every tool action that is not a read, and none for an action that is gone', () => {
    const declared = new Map(ADMIN_TOOLS.map((tool) => [tool.name, actionsOf(tool.inputSchema)]));
    const ungoverned = [...declared].flatMap(([tool, actions]) =>
      actions
        .filter((action) => getRequiredAccessLevel(tool, { action }, false) !== 'read' && governanceOf(tool, action) === undefined)
        .map((action) => `${tool}.${action}`)
    );
    expect(ungoverned).toEqual([]);
    const stale = Object.entries(ACTION_GOVERNANCE)
      .filter(([tool]) => declared.has(tool))
      .flatMap(([tool, actions]) =>
        Object.keys(actions).filter((action) => !declared.get(tool)!.includes(action)).map((action) => `${tool}.${action}`)
      );
    expect(stale).toEqual([]);
    const cannotApply = Object.entries(ACTION_GOVERNANCE)
      .filter(([tool, actions]) =>
        Object.values(actions).some((entry) => typeof entry === 'object' &&
          entry.actions.some((action) => isLegalActionEffect(entry.resourceClass, action, 'approval'))) &&
        !approvedActionRunner(tool)
      )
      .map(([tool]) => tool);
    expect(cannotApply).toEqual([]);
  });
});

describe('workspace policy on setup actions', () => {
  let orgId: string;
  let ownerId: string;
  let owner: AuthContext;
  let member: AuthContext;
  let agent: AuthContext;
  let app: AuthContext;
  let automation: ToolContext;

  const sdk = (ctx: AuthContext | ToolContext) =>
    buildClientSDK('tokenOrganizationId' in ctx ? toToolContext(ctx) : ctx, ENV);

  const rule = (resourceClass: WriteResourceClass, effects: Partial<Record<(typeof CHANGE)[number], Effect>>) =>
    upsertEntityApprovalPolicy(orgId, { resourceClass, effects });

  const connection = async (options: { visibility?: 'org' | 'private'; name?: string } = {}) =>
    (await createTestConnection({
      organization_id: orgId,
      connector_key: CONNECTOR,
      created_by: ownerId,
      display_name: options.name ?? 'Team inbox',
      visibility: options.visibility,
      createDefaultFeed: false,
    })).id;

  const isLive = async (connectionId: number) => {
    const [row] = await getTestDb()`SELECT deleted_at FROM connections WHERE id = ${connectionId}`;
    return row.deleted_at === null;
  };

  const heldRuns = async () =>
    (await getTestDb()`SELECT id, action_input FROM runs WHERE organization_id = ${orgId} AND action_key = 'workspace_action' ORDER BY id`);

  const approve = (runId: number) =>
    executeTool('manage_operations', { action: 'approve', run_id: runId }, ENV, owner) as Promise<Record<string, unknown>>;

  /** Approve a held change that can no longer apply; returns why its run failed. */
  const approveInVain = async (runId: number) => {
    await approve(runId);
    const [run] = await getTestDb()`SELECT status, error_message FROM runs WHERE id = ${runId}`;
    expect(run.status).toBe('failed');
    return String(run.error_message);
  };

  beforeAll(async () => {
    await cleanupTestDatabase();
    await initWorkspaceProvider();
  });

  beforeEach(async () => {
    const org = await createTestOrganization({ name: 'Setup policy' });
    orgId = org.id;
    const ownerUser = await createTestUser({});
    const memberUser = await createTestUser({});
    ownerId = ownerUser.id;
    await addUserToOrganization(ownerUser.id, orgId, 'owner');
    await addUserToOrganization(memberUser.id, orgId, 'member');
    const created = await createTestAgent({ organizationId: orgId, ownerUserId: ownerUser.id });
    await createTestConnectorDefinition({
      organization_id: orgId,
      key: CONNECTOR,
      name: 'Policy demo',
    });
    await getTestDb()`UPDATE connector_definitions SET options_schema = ${getTestDb().json({
      type: 'object',
      properties: { region: { type: 'string' }, pass_phrase: { type: 'string', format: 'password' } },
    })} WHERE organization_id = ${orgId} AND key = ${CONNECTOR}`;
    const base: AuthContext = {
      organizationId: orgId,
      tokenOrganizationId: orgId,
      userId: ownerUser.id,
      memberRole: 'owner',
      agentId: null,
      requestedAgentId: null,
      isAuthenticated: true,
      clientId: null,
      scopes: ['mcp:read', 'mcp:write', 'mcp:admin'],
      tokenType: 'oauth',
      requestUrl: `http://localhost/api/${orgId}`,
      baseUrl: '',
      scopedToOrg: true,
      allowCrossOrg: false,
    };
    owner = base;
    member = { ...base, userId: memberUser.id, memberRole: 'member' };
    agent = { ...base, agentId: created.agentId, requestedAgentId: created.agentId };
    app = { ...base, appPrincipalId: APP_KEY };
    const [row] = await getTestDb()`
      INSERT INTO automations (organization_id, managed_agent_id, automation_group_id, name, created_by, status)
      VALUES (${orgId}, ${created.agentId}, 0, 'Setup policy', ${ownerUser.id}, 'active') RETURNING id`;
    automation = {
      ...toToolContext(base),
      userId: null,
      memberRole: null,
      agentId: null,
      tokenType: 'session',
      actingAutomationId: Number(row.id),
    };
  });

  it('blocks every setup area for an agent, an Automation and an app, and changes nothing', async () => {
    const inbox = await connection();
    const record = (name: string) => createTestEntity({ name, entity_type: 'person', organization_id: orgId, created_by: ownerId });
    const left = await record('Left');
    const right = await record('Right');
    const people = sdk(owner);
    await people.entitySchema.createRelType({ slug: 'knows', name: 'Knows' });
    await people.entitySchema.addRule({ slug: 'knows', source_entity_type_slug: 'person', target_entity_type_slug: 'person' });
    const note = (await people.knowledge.save({ content: 'Written by a person' })) as { id: number };

    await rule('connection', { create: 'deny', update: 'deny', delete: 'deny' });
    await rule('connector', { create: 'deny', update: 'deny', delete: 'deny' });
    await rule('credential', { create: 'deny', update: 'deny', delete: 'deny' });
    await rule('workspace_config', { create: 'deny', update: 'deny', delete: 'deny' });
    await rule('relationship', { create: 'deny', update: 'deny', delete: 'deny' });
    await rule('memory', { create: 'deny', update: 'deny', delete: 'deny' });
    await rule('message', { create: 'deny' });

    const count = async () =>
      (await getTestDb()`SELECT
        (SELECT count(*)::int FROM connections WHERE organization_id = ${orgId} AND deleted_at IS NULL) AS connections,
        (SELECT count(*)::int FROM connector_definitions WHERE organization_id = ${orgId} AND status = 'active') AS connectors,
        (SELECT count(*)::int FROM auth_profiles WHERE organization_id = ${orgId}) AS profiles,
        (SELECT count(*)::int FROM scheduled_jobs WHERE organization_id = ${orgId}) AS schedules,
        (SELECT count(*)::int FROM classify_facet WHERE organization_id = ${orgId}) AS classifiers,
        (SELECT count(*)::int FROM entity_relationships WHERE organization_id = ${orgId}) AS links,
        (SELECT count(*)::int FROM events WHERE organization_id = ${orgId} AND semantic_type <> 'audit') AS events,
        (SELECT count(*)::int FROM runs WHERE organization_id = ${orgId}) AS runs`)[0];
    const before = await count();

    for (const caller of [agent, app, automation]) {
      const client = sdk(caller);
      const calls: Record<string, () => Promise<unknown>> = {
        'connections.create': () => client.connections.create({ connector_key: CONNECTOR }),
        'connections.update': () => client.connections.update({ connection_id: inbox, display_name: 'Renamed' }),
        'connections.delete': () => client.connections.delete(inbox),
        'connections.uninstallConnector': () => client.connections.uninstallConnector(CONNECTOR),
        'connections.updateConnectorDefaultConfig': () =>
          client.connections.updateConnectorDefaultConfig({ connector_key: CONNECTOR, default_connection_config: { region: 'eu' } }),
        'feeds.create': () => client.feeds.create({ connection_id: inbox, feed_key: 'default' }),
        'authProfiles.create': () =>
          client.authProfiles.create({ profile_kind: 'env', connector_key: CONNECTOR, display_name: 'Key', credentials: { A: 'b' } }),
        'inferenceProviders.create': () => client.inferenceProviders.create({ slug: 'model-one', kind: 'openrouter', apiKey: 'k' }),
        'schedules.create': () =>
          client.schedules.create({
            description: 'Later',
            run_at: new Date(Date.now() + 3_600_000).toISOString(),
            payload: { type: 'send_notification', title: 'Hi', body: 'There' },
          } as never),
        'classifiers.create': () =>
          client.classifiers.create({ slug: 'mood', name: 'Mood', attribute_key: 'mood', attribute_values: { good: { description: 'Good' } } }),
        'views.setNavigation': () => client.views.setNavigation({ expected_revision: 0, config: null }),
        'entities.link': () =>
          client.entities.link({ from_entity_id: left.id, to_entity_id: right.id, relationship_type_slug: 'knows' }),
        'knowledge.save': () => client.knowledge.save({ content: 'From a machine' }),
        'knowledge.save (replace)': () => client.knowledge.save({ content: 'Rewritten', supersedes_event_id: note.id }),
        'knowledge.delete': () => client.knowledge.delete({ content_id: note.id }),
        'notifications.send': () => client.notifications.send({ title: 'Hi', body: 'There' }),
      };
      for (const [name, call] of Object.entries(calls)) {
        const failure = await call().then(() => null, (error: Error) => error);
        expect(failure?.message ?? 'went through', name).toContain('Policy denies');
      }
    }
    // The direct tool call meets the same rule as the script.
    await expect(
      executeTool('manage_connections', { action: 'delete', connection_id: inbox }, ENV, agent)
    ).rejects.toMatchObject({ httpStatus: 403 });
    expect(await count()).toEqual(before);

    // The same rules never stop a person.
    await executeTool('manage_connections', { action: 'delete', connection_id: inbox }, ENV, owner);
    expect(await isLive(inbox)).toBe(false);
  });

  it('holds a deletion for a person, then runs it as the one who asked', async () => {
    await rule('connection', { delete: 'approval' });
    for (const [caller, kind] of [[agent, 'agent'], [app, 'app'], [automation, 'automation']] as const) {
      const inbox = await connection();
      const pending = (await sdk(caller).connections.delete(inbox)) as Pending;
      expect(pending, kind).toMatchObject({ status: 'pending_approval', run_id: expect.any(Number) });
      expect(await isLive(inbox)).toBe(true);
      const [run] = await getTestDb()`SELECT policy_principal_kind FROM runs WHERE id = ${pending.run_id}`;
      expect(run.policy_principal_kind).toBe(kind);

      expect(await approve(pending.run_id)).toMatchObject({ approved: true });
      expect(await isLive(inbox)).toBe(false);
    }
    // Other actions of the class keep running without a rule.
    const inbox = await connection();
    expect(await sdk(agent).connections.update({ connection_id: inbox, display_name: 'Renamed' })).not.toHaveProperty('run_id');
  });

  it('keeps workspace rules on a chat agent selecting another workspace', async () => {
    const target = await createTestOrganization({ name: 'Chat target policy' });
    await addUserToOrganization(ownerId, target.id, 'owner');
    const inbox = await createTestConnection({
      organization_id: target.id, connector_key: CONNECTOR, created_by: ownerId, createDefaultFeed: false,
    });
    const chat = sdk({
      ...toToolContext(agent),
      chatSenderReach: { homeOrganizationId: orgId, homeAgentId: agent.agentId! },
      sourceContext: { platform: 'slack', connectionId: 'policy-chat', channelId: 'slack:D1' },
    });
    const targetClient = await chat.org(target.id);
    await upsertEntityApprovalPolicy(target.id, { resourceClass: 'connection', effects: { delete: 'deny' } });
    await expect(targetClient.connections.delete(inbox.id)).rejects.toThrow('Policy denies');
    expect(await isLive(inbox.id)).toBe(true);

    await upsertEntityApprovalPolicy(target.id, { resourceClass: 'connection', effects: { delete: 'approval' } });
    const held = (await targetClient.connections.delete(inbox.id)) as Pending;
    expect(held.status).toBe('pending_approval');
    const [run] = await getTestDb()`SELECT policy_principal_kind, policy_principal_id FROM runs WHERE id = ${held.run_id}`;
    expect(run).toMatchObject({ policy_principal_kind: 'agent', policy_principal_id: null });
    await executeTool('manage_operations', { action: 'approve', run_id: held.run_id }, ENV, {
      ...owner, organizationId: target.id, tokenOrganizationId: target.id,
    });
    expect(await isLive(inbox.id)).toBe(false);
  });

  it('applies message rules to scheduled notifications as well as workspace setup rules', async () => {
    const notification = {
      description: 'Later', run_at: new Date(Date.now() + 3_600_000).toISOString(),
      payload: { type: 'send_notification' as const, title: 'Scheduled notice' },
    };
    const schedules = () => getTestDb()`SELECT id FROM scheduled_jobs WHERE organization_id = ${orgId}`;
    await rule('message', { create: 'deny' });
    for (const caller of [agent, app, automation]) {
      await expect(sdk(caller).schedules.create(notification)).rejects.toThrow('Policy denies');
    }
    expect(await schedules()).toHaveLength(0);

    await rule('message', { create: 'auto' });
    await rule('workspace_config', { create: 'approval' });
    const held = (await sdk(agent).schedules.create(notification)) as Pending;
    expect(held.status).toBe('pending_approval');
    expect(await schedules()).toHaveLength(0);
    await rule('message', { create: 'deny' });
    expect(await approveInVain(held.run_id)).toContain('Policy now denies');
    expect(await schedules()).toHaveLength(0);
    await rule('message', { create: 'auto' });
    const allowed = (await sdk(agent).schedules.create(notification)) as Pending;
    await approve(allowed.run_id);
    expect(await schedules()).toHaveLength(1);
    await rule('workspace_config', { create: 'deny' });
    await expect(sdk(agent).schedules.create(notification)).rejects.toThrow('Policy denies');
  });

  const notificationDeliveryChanges = [
    { name: 'resume', change: { action: 'pause', paused: false } },
    { name: 'next firing', change: { action: 'update', run_at: '2100-01-01T00:00:00Z' } },
    { name: 'one-shot to recurring', change: { action: 'update', cron: '* * * * *' } },
    { name: 'timezone', change: { action: 'update', timezone: 'America/New_York' } },
    { name: 'clear timezone', change: { action: 'update', timezone: null } },
    { name: 'extend end bound', change: { action: 'update', until_at: '2100-01-02T00:00:00Z' } },
    { name: 'clear end bound', change: { action: 'update', until_at: null } },
  ] as const;

  const notificationSchedule = async (change: (typeof notificationDeliveryChanges)[number]['change']) => {
    const result = (await sdk(owner).schedules.create({
      description: 'Existing notification',
      run_at: new Date(Date.now() + 3_600_000).toISOString(),
      ...('cron' in change ? {} : { cron: '0 * * * *' }),
      timezone: 'Europe/London',
      until_at: new Date(Date.now() + 7_200_000).toISOString(),
      payload: { type: 'send_notification', title: 'Scheduled notice' },
    })) as { schedule: { id: string } };
    const id = result.schedule.id;
    if (change.action === 'pause') await sdk(owner).schedules.pause({ id });
    return id;
  };

  it.each(notificationDeliveryChanges)('blocks notification delivery changes: $name', async ({ change }) => {
    const id = await notificationSchedule(change);
    const schedule = async () => (await getTestDb()`SELECT * FROM scheduled_jobs WHERE id = ${id}`)[0];
    const before = await schedule();
    await rule('message', { create: 'deny' });
    for (const caller of [agent, app, automation]) {
      await expect(sdk(caller).schedules.manage({ ...change, id })).rejects.toThrow('Policy denies');
      expect(await schedule()).toEqual(before);
    }
    expect(await heldRuns()).toHaveLength(0);
  });

  it.each(notificationDeliveryChanges)('rechecks message Block on approved notification changes: $name', async ({ change }) => {
    const id = await notificationSchedule(change);
    const schedule = async () => (await getTestDb()`SELECT * FROM scheduled_jobs WHERE id = ${id}`)[0];
    const before = await schedule();
    await rule('workspace_config', { update: 'approval' });
    for (const caller of [agent, app, automation]) {
      await rule('message', { create: 'auto' });
      const held = (await sdk(caller).schedules.manage({ ...change, id })) as Pending;
      expect(held.status).toBe('pending_approval');
      expect(await schedule()).toEqual(before);
      await rule('message', { create: 'deny' });
      expect(await approveInVain(held.run_id)).toContain('Policy now denies');
      expect(await schedule()).toEqual(before);
    }
  });

  it('allows notification description edits, pausing and cancellation and wake changes under message Block', async () => {
    const id = await notificationSchedule({ action: 'update', cron: '* * * * *' });
    const wake = (await sdk(owner).schedules.create({
      description: 'Wake later', run_at: new Date(Date.now() + 3_600_000).toISOString(),
      payload: { type: 'wake_agent', agent_id: agent.agentId!, prompt: 'Check again' },
    })) as { schedule: { id: string } };
    await sdk(owner).schedules.pause({ id: wake.schedule.id });
    await rule('message', { create: 'deny' });
    expect(await sdk(agent).schedules.update({ id, description: 'Renamed' })).toMatchObject({ ok: true });
    expect(await sdk(agent).schedules.pause({ id })).toMatchObject({ ok: true, schedule: { paused: true } });
    expect(await sdk(agent).schedules.cancel({ id })).toMatchObject({ ok: true });
    expect(await sdk(agent).schedules.update({ id: wake.schedule.id, cron: '* * * * *' })).toMatchObject({ ok: true });
    expect(await sdk(agent).schedules.pause({ id: wake.schedule.id, paused: false })).toMatchObject({ ok: true });
    // A person's schedule changes retain their existing access under the same rule.
    const humanId = await notificationSchedule({ action: 'pause', paused: false });
    expect(await sdk(owner).schedules.pause({ id: humanId, paused: false })).toMatchObject({ ok: true });
  });

  it('keeps the change out when a person rejects it, or a rule blocks it while it waits', async () => {
    await rule('connection', { delete: 'approval' });
    const inbox = await connection();
    const rejected = (await sdk(agent).connections.delete(inbox)) as Pending;
    await executeTool('manage_operations', { action: 'reject', run_id: rejected.run_id }, ENV, owner);
    expect(await isLive(inbox)).toBe(true);

    const waiting = (await sdk(agent).connections.delete(inbox)) as Pending;
    await rule('connection', { delete: 'deny' });
    expect(await approveInVain(waiting.run_id)).toContain('Policy now denies');
    expect(await isLive(inbox)).toBe(true);
  });

  it('does not run a held change for a requester who lost the access it needs', async () => {
    await rule('connection', { delete: 'approval' });
    const inbox = await connection();
    const admin = await createTestUser({});
    await addUserToOrganization(admin.id, orgId, 'admin');
    const pending = (await sdk({ ...agent, userId: admin.id, memberRole: 'admin' }).connections.delete(inbox)) as Pending;
    await getTestDb()`UPDATE "member" SET role = 'member' WHERE "organizationId" = ${orgId} AND "userId" = ${admin.id}`;
    expect(await approveInVain(pending.run_id)).toMatch(/owner|admin/i);
    expect(await isLive(inbox)).toBe(true);
  });

  it('refuses to hold a request that carries a credential, and stores nothing', async () => {
    await rule('connection', { create: 'approval' });
    await rule('credential', { create: 'approval', update: 'approval' });
    const client = sdk(agent);
    const attempts = [
      () => client.connections.create({ connector_key: CONNECTOR, config: { apiToken: 'secret-by-name' } }),
      // Only the connector's own schema says this field is a password.
      () => client.connections.create({ connector_key: CONNECTOR, config: { pass_phrase: 'secret-by-schema' } }),
      () => client.connections.create({ connector_key: 'not.installed', config: { region: 'eu' } }),
      () => client.authProfiles.create({ profile_kind: 'env', connector_key: CONNECTOR, display_name: 'Key', credentials: { PLAIN: 'secret-in-credentials' } }),
      () => client.inferenceProviders.rotateKey({ slug: 'model-one', value: 'secret-key' }),
    ];
    for (const [index, attempt] of attempts.entries()) {
      const outcome = await attempt().then((result) => JSON.stringify(result), (error: Error) => error.message);
      expect(outcome, `attempt ${index}`).toContain('carries a credential');
    }
    expect(await heldRuns()).toEqual([]);

    expect(await client.connections.create({ connector_key: CONNECTOR, config: { region: 'eu' } }))
      .toMatchObject({ status: 'pending_approval' });
  });

  it('holds a config read back with its credentials masked, and keeps the stored ones when approved', async () => {
    await rule('connection', { update: 'approval' });
    const id = await connection();
    const sql = getTestDb();
    const stored = { pass_phrase: 'stored-secret', apiToken: 'stored-token', region: 'us' };
    await sql`UPDATE connections SET config = ${sql.json(stored)} WHERE id = ${id}`;
    const client = sdk(agent);
    const masked = { pass_phrase: REDACTED_SENTINEL, apiToken: REDACTED_SENTINEL, region: 'eu' };

    await expect(client.connections.update({ connection_id: id, config: { ...masked, apiToken: 'new-token' } }))
      .rejects.toThrow('carries a credential');
    await expect(client.connections.update({ connection_id: id, config: { ...masked, pass_phrase: 'new-secret' } }))
      .rejects.toThrow('carries a credential');
    expect(await heldRuns()).toEqual([]);

    const held = (await client.connections.update({ connection_id: id, config: masked })) as unknown as Pending;
    expect(held.status).toBe('pending_approval');
    expect(JSON.stringify(await heldRuns())).not.toContain('stored-');
    await approve(held.run_id);
    const [row] = await sql`SELECT config FROM connections WHERE id = ${id}`;
    expect(row.config).toEqual({ ...stored, region: 'eu' });
  });

  it('applies the credential rules to a credential that arrives with a connector or connection change', async () => {
    const client = sdk(agent);
    const attempts = [
      () => client.connections.updateConnectorAuth({ connector_key: CONNECTOR, auth_values: { PLAIN: 'value' } }),
      () => client.connections.create({ connector_key: CONNECTOR, config: { pass_phrase: 'value' } }),
    ];
    const outcomes = () =>
      Promise.all(attempts.map((attempt) => attempt().then((result) => JSON.stringify(result), (error: Error) => error.message)));
    await rule('credential', { create: 'deny', update: 'deny' });
    for (const outcome of await outcomes()) expect(outcome).toContain('Policy denies');
    await rule('credential', { create: 'approval', update: 'approval' });
    for (const outcome of await outcomes()) expect(outcome).toContain('carries a credential');
    // Without a credential only the connection's own rules apply.
    expect(await client.connections.create({ connector_key: CONNECTOR, config: { region: 'eu' } })).not.toHaveProperty('error');
  });

  it('reads the credentials of a feed from the connector version it is pinned to', async () => {
    const sql = getTestDb();
    const feeds = (format?: string) => sql.json({
      items: { key: 'items', name: 'Items', configSchema: { type: 'object', properties: { door_phrase: { type: 'string', ...(format && { format }) } } } },
    });
    await sql`UPDATE connector_definitions SET status = 'archived', version = '0.9.0', feeds_schema = ${feeds('password')}
      WHERE organization_id = ${orgId} AND key = ${CONNECTOR}`;
    await createTestConnectorDefinition({ organization_id: orgId, key: CONNECTOR, name: 'Policy demo' });
    await sql`UPDATE connector_definitions SET feeds_schema = ${feeds()}
      WHERE organization_id = ${orgId} AND key = ${CONNECTOR} AND status = 'active'`;
    const id = await connection();
    const [feed] = await sql`
      INSERT INTO feeds (organization_id, connection_id, feed_key, status, pinned_version)
      VALUES (${orgId}, ${id}, 'items', 'active', '0.9.0') RETURNING id`;
    const update = () => sdk(agent).feeds.update({ feed_id: Number(feed.id), config: { door_phrase: 'open-sesame' } });

    await rule('credential', { create: 'deny', update: 'deny' });
    await expect(update()).rejects.toThrow('Policy denies');
    await rule('credential', { create: 'auto', update: 'auto' });
    await rule('connection', { create: 'approval', update: 'approval' });
    await expect(update()).rejects.toThrow('carries a credential');
    // The active version calls it plain text, so an unpinned feed may be held.
    await sql`UPDATE feeds SET pinned_version = NULL WHERE id = ${feed.id}`;
    expect(await update()).toMatchObject({ status: 'pending_approval' });

    // A feed's password sent with the connection is refused too, never stored.
    await sql`UPDATE connector_definitions SET feeds_schema = ${feeds('password')} WHERE organization_id = ${orgId} AND status = 'active'`;
    await expect(sdk(agent).connections.create({ connector_key: CONNECTOR, config: { door_phrase: 'open-sesame' } }))
      .rejects.toThrow('carries a credential');
    expect(await heldRuns()).toHaveLength(1);
  });

  it('needs the update rule to replace an installed connector', async () => {
    await rule('connector', { update: 'deny' });
    await expect(sdk(agent).connections.installConnector({ source_code: 'export default {}' })).rejects.toThrow('Policy denies');
  });

  it('applies the connector rule to a built-in connector that arrives with a connection or a sign-in', async () => {
    const client = sdk(agent);
    const attempts = [
      () => client.connections.connect({ connector_key: 'hackernews' }),
      () => client.connections.create({ connector_key: 'hackernews' }),
      () => client.authProfiles.create({ profile_kind: 'oauth_account', connector_key: 'hackernews', display_name: 'Mine' }),
    ];
    const installed = async () =>
      (await getTestDb()`SELECT key FROM connector_definitions WHERE organization_id = ${orgId} AND status = 'active' ORDER BY key`).map((row) => row.key);
    await rule('connector', { create: 'deny' });
    for (const attempt of attempts) await expect(attempt()).rejects.toThrow('Policy denies this');
    expect(await installed()).toEqual([CONNECTOR]);
    // One that is installed already needs only the connection's own rules.
    expect(await client.connections.create({ connector_key: CONNECTOR })).not.toHaveProperty('error');

    await rule('connector', { create: 'approval' });
    const pending = (await attempts[0]!()) as Pending;
    const late = (await attempts[1]!()) as Pending;
    expect(pending).toMatchObject({ status: 'pending_approval' });
    expect(await installed()).toEqual([CONNECTOR]);
    await rule('connector', { create: 'deny' });
    expect(await approveInVain(late.run_id)).toContain('Policy now denies');
    await rule('connector', { create: 'approval' });
    await approve(pending.run_id);
    expect(await installed()).toEqual(['hackernews', CONNECTOR]);
  });

  it('holds a navigation change like any other', async () => {
    await rule('workspace_config', { update: 'approval' });
    expect(await sdk(agent).views.setNavigation({ expected_revision: 0, config: { schemaVersion: 1, sections: [] } }))
      .toMatchObject({ status: 'pending_approval' });
  });

  it('shows the held arguments to admins and keeps a private connection from other members', async () => {
    await rule('connection', { update: 'approval' });
    const inbox = await connection({ visibility: 'private', name: 'Personal mailbox' });
    const pending = (await sdk(agent).connections.update({ connection_id: inbox, display_name: 'Quiet rename' })) as Pending & { event_id: number };
    const read = async (ctx: AuthContext) => {
      const run = await executeTool('manage_operations', { action: 'get_run', run_id: pending.run_id }, ENV, ctx);
      const card = await executeTool('read_knowledge', { content_ids: [pending.event_id] }, ENV, ctx);
      return [JSON.stringify(run), JSON.stringify(card)];
    };
    for (const seen of await read(owner)) expect(seen).toContain('Quiet rename');
    const expectHidden = async () => {
      for (const seen of await read(member)) {
        expect(seen).not.toContain('Quiet rename');
        expect(seen).not.toContain('Personal mailbox');
      }
    };
    await expectHidden();

    // Its result is the renamed connection, for the same readers only.
    await approve(pending.run_id);
    const [card] = await getTestDb()`
      SELECT id, interaction_output, metadata FROM current_event_records
      WHERE run_id = ${pending.run_id} AND interaction_type = 'approval'`;
    // Member SQL reads the card row itself.
    expect(JSON.stringify(card)).not.toContain('Quiet rename');
    pending.event_id = Number(card.id);
    await expectHidden();
    for (const seen of await read(owner)) expect(seen).toContain('"display_name":"Quiet rename"');
  });

  it('shows the Automation that asked its result, and another Automation nothing', async () => {
    await rule('connection', { update: 'approval' });
    const inbox = await connection({ visibility: 'private' });
    const pending = (await sdk(automation).connections.update({ connection_id: inbox, display_name: 'Quiet rename' })) as Pending;
    await approve(pending.run_id);
    const [other] = await getTestDb()`
      INSERT INTO automations (organization_id, managed_agent_id, automation_group_id, name, created_by, status)
      VALUES (${orgId}, ${agent.agentId}, 0, 'Another', ${ownerId}, 'active') RETURNING id`;
    const read = async (ctx: ToolContext) => JSON.stringify(await sdk(ctx).operations.getRun(pending.run_id));
    expect(await read(automation)).toContain('"display_name":"Quiet rename"');
    expect(await read({ ...automation, actingAutomationId: Number(other.id) })).not.toContain('Quiet rename');
  });

  it('keeps a sign-in name, and the reason an approved change failed, from other members', async () => {
    await rule('credential', { create: 'approval' });
    await rule('connection', { create: 'approval', update: 'approval' });
    const signIn = (await sdk(agent).authProfiles.create({
      profile_kind: 'oauth_account', connector_key: CONNECTOR, slug: 'quiet-sign-in', display_name: 'Mine',
    })) as unknown as Pending;
    const created = (await sdk(agent).connections.create({ connector_key: CONNECTOR, slug: 'quiet-mailbox' })) as unknown as Pending;
    const inbox = await connection({ visibility: 'private' });
    const rename = (await sdk(agent).connections.update({ connection_id: inbox, slug: 'quiet-slug' })) as Pending;
    await getTestDb()`UPDATE connections SET slug = 'quiet-slug' WHERE id = ${await connection()}`;
    expect(await approveInVain(rename.run_id)).toContain('quiet-slug');

    const read = async (ctx: AuthContext, runId: number) => {
      const [card] = await getTestDb()`
        SELECT id FROM current_event_records WHERE run_id = ${runId} AND interaction_type = 'approval'`;
      return JSON.stringify([
        await executeTool('manage_operations', { action: 'get_run', run_id: runId }, ENV, ctx),
        await executeTool('read_knowledge', { content_ids: [Number(card.id)] }, ENV, ctx),
        await sdk(ctx).operations.listActivity({ include_notifications: false, aggregate: false }),
      ]);
    };
    expect(await read(member, signIn.run_id)).not.toContain('quiet-sign-in');
    expect(await read(member, created.run_id)).not.toContain('quiet-mailbox');
    expect(await read(owner, created.run_id)).toContain('quiet-mailbox');
    expect(await read(member, rename.run_id)).not.toContain('quiet-slug');
    expect(await read(owner, rename.run_id)).toContain("slug 'quiet-slug' already exists");
    const activity = (await sdk(owner).operations.listActivity({ include_notifications: false, aggregate: false })) as {
      items: Array<{ run_id: number; body: string }>;
    };
    expect(activity.items.find((item) => Number(item.run_id) === rename.run_id)?.body).toContain('quiet-slug');
    const cards = await getTestDb()`
      SELECT title, payload_text, metadata, interaction_input, interaction_error FROM events
      WHERE organization_id = ${orgId} AND interaction_type = 'approval'`;
    expect(JSON.stringify(cards)).not.toContain('quiet-s');
  });

  it('holds the change and the notice asking for the decision together', async () => {
    await rule('connection', { delete: 'approval' });
    const inbox = await connection();
    await expectHeldWithItsNotification(orgId, () => sdk(agent).connections.delete(inbox));
  });

  it('runs an approved change with the private notes and the conversation of the call that asked', async () => {
    const connectionId = 'policy-chat';
    await insertChatConnectionRow({ id: connectionId, organizationId: orgId, agentId: agent.agentId!, platform: 'slack' });
    await linkChatIdentityInGraph({ organizationId: orgId, userId: ownerId, platform: 'slack', teamId: 'T1', platformUserId: 'U1' });
    const inChat: ToolContext = {
      ...toToolContext(agent),
      personalMemoryPrincipal: ownerId,
      sourceContext: {
        platform: 'slack', connectionId, channelId: 'slack:D1', conversationId: 'slack:D1:1700000000.000100', chatAccess: 'member',
      },
    };
    const note = (await sdk(inChat).knowledge.save({ content: 'Only mine' })) as { id: number };
    await rule('memory', { delete: 'approval' });
    const deletion = (await sdk(inChat).knowledge.delete({ content_id: note.id })) as Pending;
    await approve(deletion.run_id);
    const [run] = await getTestDb()`SELECT action_output FROM runs WHERE id = ${deletion.run_id}`;
    expect(run.action_output).toMatchObject({ deleted_ids: [note.id], not_found_ids: [] });

    await rule('workspace_config', { create: 'approval' });
    const followup = (await sdk(inChat).schedules.create({
      description: 'Follow up',
      run_at: new Date(Date.now() + 3_600_000).toISOString(),
      payload: { type: 'wake_agent', agent_id: agent.agentId!, prompt: 'Check again' },
    })) as unknown as Pending;
    await approve(followup.run_id);
    const [schedule] = await getTestDb()`SELECT delivery_context FROM scheduled_jobs WHERE organization_id = ${orgId}`;
    expect(schedule.delivery_context).toMatchObject({ connectionId, conversationId: 'slack:D1:1700000000.000100' });
  });

  it('asks before a saved note is deleted, and refuses a rule that would hold private text', async () => {
    const note = (await sdk(owner).knowledge.save({ content: 'Keep me' })) as { id: number };
    await rule('memory', { delete: 'approval' });
    const pending = (await sdk(agent).knowledge.delete({ content_id: note.id })) as Pending;
    const superseded = async () =>
      (await getTestDb()`SELECT 1 FROM events WHERE supersedes_event_id = ${note.id}`).length > 0;
    expect(await superseded()).toBe(false);
    expect(await approve(pending.run_id)).toMatchObject({ approved: true });
    expect(await superseded()).toBe(true);
    // The approval card cannot scope new private text to its readers, so asking is refused, never held.
    await rule('memory', { create: 'approval' });
    await expect(sdk(agent).knowledge.save({ content: 'Private' })).rejects.toThrow('Policy denies');
    expect(await heldRuns()).toHaveLength(1);
  });

  it('applies an approved note deletion with the member requester\'s write access', async () => {
    await rule('memory', { delete: 'approval' });
    for (const caller of [
      { ...agent, userId: member.userId, memberRole: 'member' },
      { ...app, userId: member.userId, memberRole: 'member' },
    ]) {
      const note = (await sdk(member).knowledge.save({ content: 'Member note' })) as { id: number };
      const held = (await sdk(caller).knowledge.delete({ content_id: note.id })) as Pending;
      expect(held.status).toBe('pending_approval');
      expect(await getTestDb()`SELECT id FROM events WHERE supersedes_event_id = ${note.id}`).toHaveLength(0);
      await approve(held.run_id);
      const [run] = await getTestDb()`SELECT status, action_output FROM runs WHERE id = ${held.run_id}`;
      expect(run).toMatchObject({ status: 'completed', action_output: { deleted_ids: [note.id] } });
      expect(await getTestDb()`SELECT id FROM events WHERE supersedes_event_id = ${note.id}`).toHaveLength(1);
    }
  });
});
