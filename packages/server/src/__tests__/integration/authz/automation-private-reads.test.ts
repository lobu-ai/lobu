/**
 * An Automation run that looks something up in one of its creator's private
 * accounts has that account on its list, whichever way it read it. Nothing is
 * hidden or refused.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { upsertEntityApprovalPolicy } from '../../../authz/entity-policy';
import { pgBigintArray } from '../../../db/client';
import { encodeExternalAutomationClaimOwner } from '../../../automations/external-claim-owner';
import { buildClientSDK } from '../../../sandbox/client-sdk';
import type { ToolContext } from '../../../tools/registry';
import { resolvePath } from '../../../tools/resolve_path';
import logger from '../../../utils/logger';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  arrivalsSettled,
  createAutomationResultRun,
  createTestConnection,
  createTestConnectorDefinition,
  createTestEnv,
  createTestEvent,
} from '../../setup/test-fixtures';
import { TestWorkspace } from '../../setup/test-mcp-client';

const SOURCE = 'demo.private.reads';

describe('private accounts an Automation run reads', () => {
  const sql = getTestDb();
  let workspace: TestWorkspace;
  let automationId: number;
  let connections: { private: Source; org: Source };

  interface Source { id: number; slug: string; feedId: number; eventId: number }

  async function addSource(visibility: 'private' | 'org'): Promise<Source> {
    const { id } = await createTestConnection({
      organization_id: workspace.org.id, connector_key: SOURCE, slug: `${visibility}-source`,
      created_by: workspace.users.owner.id, visibility,
    });
    const event = await createTestEvent({
      organization_id: workspace.org.id, connection_id: id, title: `${visibility} renewal terms`,
      content: `The ${visibility} renewal terms mention quokka pricing`,
    });
    const [feed] = await sql`SELECT id FROM feeds WHERE connection_id = ${id}`;
    await upsertEntityApprovalPolicy(workspace.org.id, {
      resourceClass: 'connector_action', connectionId: id, effects: { execute: 'auto' },
    });
    return { id, slug: `${visibility}-source`, feedId: Number(feed.id), eventId: event.id };
  }

  async function addRun(claimedBy: string | null = null, automation = automationId): Promise<number> {
    const [run] = await sql`
      INSERT INTO runs (organization_id, run_type, automation_id, status, claimed_by, expires_at)
      VALUES (${workspace.org.id}, 'automation', ${automation}, 'running', ${claimedBy}, NOW() + INTERVAL '10 minutes')
      RETURNING id`;
    return Number(run.id);
  }

  async function finish(runId: number) {
    await sql`UPDATE runs SET status = 'completed', completed_at = NOW() WHERE id = ${runId}`;
  }

  async function connectionIds(runId: number): Promise<number[]> {
    const [run] = await sql`SELECT run_metadata->'read_sources'->'connection_ids' AS ids FROM runs WHERE id = ${runId}`;
    return run.ids ?? [];
  }

  /** The SDK of an Automation script, as the executor builds it. */
  const script = (runId: number) => buildClientSDK({
    organizationId: workspace.org.id, userId: null, memberRole: null, isAuthenticated: true,
    tokenType: 'session', scopedToOrg: true, allowCrossOrg: false, grantedOrganizationIds: null,
    directSearchFederation: false, sourceContext: null, actingAutomationId: automationId, actingRunId: runId,
    automationReadPrincipalId: workspace.users.owner.id,
    automationReadMemberRole: { organizationId: workspace.org.id, role: 'owner' },
  }, createTestEnv());

  /** An app that works through Automation windows for its user, and its SDK. */
  const appContext = (clientId: string) => ({
    organizationId: workspace.org.id, userId: workspace.users.owner.id, memberRole: 'owner', isAuthenticated: true,
    tokenType: 'oauth', clientId, scopes: ['mcp:read', 'mcp:write', 'mcp:admin'], scopedToOrg: true,
    allowCrossOrg: false, grantedOrganizationIds: null, directSearchFederation: false, sourceContext: null,
  }) as ToolContext;
  const app = (clientId: string) => buildClientSDK(appContext(clientId), createTestEnv());
  const leaseOf = (clientId: string) =>
    encodeExternalAutomationClaimOwner({ userId: workspace.users.owner.id, agentId: null, clientId });

  type Sdk = ReturnType<typeof script>;

  beforeAll(async () => {
    await cleanupTestDatabase();
    await initWorkspaceProvider();
    workspace = await TestWorkspace.create({ name: 'Private Reads' });
    await createTestConnectorDefinition({
      key: SOURCE, name: 'Private reads source', organization_id: workspace.org.id,
      feeds_schema: { default: { operations: ['sync', 'read'], readWindowAxis: 'occurred_at' } },
      actions_schema: {
        look_up: { name: 'Look up', kind: 'read', input_schema: { type: 'object', properties: {} } },
        send: { name: 'Send', kind: 'write', input_schema: { type: 'object', properties: {} } },
      },
    });
    await sql`UPDATE connector_versions SET compiled_code = ${`
      class ConnectorRuntime {
        async sync() { return { items: [] }; }
        async read(ctx) {
          return { rows: [{ id: 'q', name: 'quokka' }], columns: [{ name: 'name', type: 'text' }], total: 1, hasMore: false,
            window: ctx.window && { ...ctx.window, axis: 'occurred_at' } };
        }
        async query() { return { rows: [{ name: 'quokka' }], columns: [{ name: 'name', type: 'text' }], total: 1 }; }
        async execute() { return { success: true, output: { found: 'quokka' } }; }
      }
      module.exports = { ConnectorRuntime };`} WHERE connector_key = ${SOURCE}`;
    connections = { private: await addSource('private'), org: await addSource('org') };
    await workspace.owner.entity_schema.createType({
      slug: 'deal', name: 'Deal',
      metadata_schema: { type: 'object', properties: { name: { type: 'string' } }, additionalProperties: true },
    });
    const created = await workspace.owner.automations.create({
      slug: 'renewal-check', prompt: 'Check the renewals.', triggers: [{ kind: 'schedule', cron: '0 9 * * 1' }],
    }) as { automation_id: string };
    automationId = Number(created.automation_id);
  }, 120_000);

  // One Automation runs one window at a time.
  afterEach(async () => {
    await sql`UPDATE runs SET status = 'completed' WHERE automation_id = ${automationId} AND status = 'running'`;
  });

  const reads: Array<[string, (client: Sdk, source: Source) => Promise<unknown>]> = [
    ['a read operation', (client, source) =>
      client.operations.execute({ connection_id: source.id, operation_key: 'look_up', input: {} })],
    ['a live query', (client, source) => client.query('SELECT 1', { connection: source.slug })],
    ['a live feed read', (client, source) => client.feeds.readMany({ reads: [{ feed_id: source.feedId }] })],
    ['a stored item read by id', (client, source) => client.knowledge.read({ content_ids: [source.eventId] })],
    ['a search that finds its item', (client, source) =>
      client.knowledge.search({ query: source === connections.private ? 'private renewal terms' : 'org renewal terms', content_limit: 1 })],
  ];

  it.each(reads)('lists a private account after %s, never a shared one', async (_name, read) => {
    const runId = await addRun();
    await read(script(runId), connections.org);
    expect(await connectionIds(runId)).toEqual([]);
    await read(script(runId), connections.private);
    expect(await connectionIds(runId)).toEqual([connections.private.id]);
  });

  it.each([
    ['client.query', (client: Sdk, statement: string) => client.query(statement)],
    ['metrics.series', (client: Sdk, statement: string) => client.metrics.series({ sql: statement })],
  ])('counts every private account with stored items when %s reads events', async (_name, query) => {
    const perDay = (table: string) => `SELECT date_trunc('day', created_at) AS bucket, COUNT(*) AS n FROM ${table} GROUP BY 1`;
    const runId = await addRun();
    await query(script(runId), perDay('entities'));
    expect(await connectionIds(runId)).toEqual([]);
    await query(script(runId), perDay('events'));
    expect(await connectionIds(runId)).toEqual([connections.private.id]);
  });

  it('counts an unsynced shared chat, and an account that is only read live, when SQL reads events', async () => {
    const add = async (connector_key: string, visibility: 'org' | 'private', createDefaultFeed: boolean) =>
      (await createTestConnection({
        organization_id: workspace.org.id, connector_key, created_by: workspace.users.owner.id, visibility, createDefaultFeed,
      })).id;
    const live = await add(SOURCE, 'private', true);
    const unused = await add(SOURCE, 'private', false);
    const chat = await add('slack', 'org', false);
    await sql`UPDATE connections SET credential_mode = 'managed' WHERE id = ${chat}`;
    await createTestEvent({ organization_id: workspace.org.id, connection_id: chat, content: 'A chat message' });
    try {
      const runId = await addRun();
      await script(runId).query('SELECT COUNT(*) AS n FROM events');
      expect(await connectionIds(runId)).toEqual([connections.private.id, live, chat]);
    } finally {
      await sql`UPDATE connections SET deleted_at = NOW() WHERE id = ANY(${pgBigintArray([live, unused, chat])}::bigint[])`;
    }
  });

  it('answers a live read within its own time limit when the list cannot be written', async () => {
    const runId = await addRun();
    const failed = vi.spyOn(logger, 'error');
    try {
      await sql.begin(async (tx) => {
        await tx`SELECT id FROM runs WHERE id = ${runId} FOR UPDATE`;
        const read = await script(runId).feeds.readMany({ reads: [{ feed_id: connections.private.feedId }], timeout_ms: 1000 });
        expect(read).toMatchObject({ failures: 0 });
        await vi.waitFor(() => expect(failed.mock.calls.map(([, message]) => message))
          .toContain('Private reads of an Automation run could not be recorded'), { timeout: 5000 });
      });
      expect(await connectionIds(runId)).toEqual([]);
    } finally {
      failed.mockRestore();
    }
  });

  it('returns the list to nobody, as it can name accounts of someone else', async () => {
    const runId = await addRun();
    await script(runId).operations.execute({ connection_id: connections.private.id, operation_key: 'look_up', input: {} });
    await createAutomationResultRun({
      automationId, organizationId: workspace.org.id, runId,
      windowStart: '2026-02-01T00:00:00Z', windowEnd: '2026-02-02T00:00:00Z', extractedData: { summary: 'quokka' },
    });
    expect(await connectionIds(runId)).toEqual([connections.private.id]);
    for (const client of [workspace.owner, workspace.member]) {
      const { windows } = await client.automations.get({ automation_id: automationId } as never) as unknown as
        { windows: Array<{ run_id: number; run_metadata: { read_sources: object } }> };
      const { read_sources } = windows.find((window) => window.run_id === runId)!.run_metadata;
      expect(read_sources).toBeDefined();
      expect(read_sources).not.toHaveProperty('connection_ids');
    }
  });

  it('does not count a lookup or a live read that was held or refused, and counts the lookup once it is approved', async () => {
    const policy = (effect: 'auto' | 'approval') => upsertEntityApprovalPolicy(workspace.org.id, {
      resourceClass: 'connector_action', connectionId: connections.private.id, effects: { execute: effect },
    });
    await policy('approval');
    try {
      const runId = await addRun();
      const client = script(runId);
      const held = await client.operations.execute({ connection_id: connections.private.id, operation_key: 'look_up', input: {} }) as { run_id: number; status: string };
      expect(held.status).toBe('pending_approval');
      expect(await client.feeds.readMany({ reads: [{ feed_id: connections.private.feedId }] })).toMatchObject({ failures: 1 });
      expect(await connectionIds(runId)).toEqual([]);
      await workspace.owner.operations.approve({ run_id: held.run_id } as never);
      const [approved] = await sql`UPDATE runs SET status = 'completed', action_output = ${sql.json({ found: 'quokka' })}
        WHERE id = ${held.run_id} RETURNING approval_status`;
      expect(approved.approval_status).toBe('approved');
      await client.operations.getRun(held.run_id);
      expect(await connectionIds(runId)).toEqual([connections.private.id]);
    } finally {
      await policy('auto');
    }
  });

  it('counts a feed test whose preview shows private items', async () => {
    const runId = await addRun();
    await sql`INSERT INTO runs (organization_id, run_type, feed_id, connection_id, status, dry_run, dry_run_preview)
      VALUES (${workspace.org.id}, 'sync', ${connections.private.feedId}, ${connections.private.id}, 'completed', TRUE,
        ${sql.json({ total: 1, items: [{ title: 'quokka' }] })})`;
    await script(runId).feeds.get({ feed_id: connections.org.feedId });
    expect(await connectionIds(runId)).toEqual([]);
    await script(runId).feeds.get({ feed_id: connections.private.feedId });
    expect(await connectionIds(runId)).toEqual([connections.private.id]);
  });

  it('does not count sending through a private account', async () => {
    const runId = await addRun();
    await script(runId).operations.execute({ connection_id: connections.private.id, operation_key: 'send', input: {} });
    const [sent] = await sql`SELECT id FROM runs WHERE parent_run_id = ${runId}`;
    await script(runId).operations.getRun(Number(sent.id));
    expect(await connectionIds(runId)).toEqual([]);
  });

  it('counts the result of an earlier run that read a private account', async () => {
    const earlier = await addRun();
    await script(earlier).operations.execute({ connection_id: connections.private.id, operation_key: 'look_up', input: {} });
    await createAutomationResultRun({
      automationId, organizationId: workspace.org.id, runId: earlier,
      windowStart: '2026-01-01T00:00:00Z', windowEnd: '2026-01-02T00:00:00Z', extractedData: { summary: 'quokka' },
    });
    const [lookup] = await sql`SELECT id FROM runs WHERE parent_run_id = ${earlier}`;
    for (const read of [
      (client: Sdk) => client.automations.get({ automation_id: automationId } as never),
      (client: Sdk) => client.operations.getRun(earlier),
      (client: Sdk) => client.operations.getRun(Number(lookup.id)),
      (client: Sdk) => client.operations.listRuns({ limit: 50 }),
    ]) {
      const runId = await addRun();
      await read(script(runId));
      expect(await connectionIds(runId)).toEqual([connections.private.id]);
      await finish(runId);
    }
  });

  it('lists what an app reads on the windows it holds, and on no other', async () => {
    const held = await addRun(leaseOf('app-one'));
    await finish(held);
    await app('app-one').knowledge.read({ content_ids: [connections.private.eventId] });
    expect(await connectionIds(held)).toEqual([]);
    await sql`UPDATE runs SET status = 'running', expires_at = NOW() - INTERVAL '1 minute' WHERE id = ${held}`;
    await app('app-one').knowledge.read({ content_ids: [connections.private.eventId] });
    expect(await connectionIds(held)).toEqual([]);
    await sql`UPDATE runs SET expires_at = NOW() + INTERVAL '10 minutes' WHERE id = ${held}`;
    await app('app-two').knowledge.read({ content_ids: [connections.private.eventId] });
    expect(await connectionIds(held)).toEqual([]);
    await app('app-one').knowledge.read({ content_ids: [connections.private.eventId] });
    expect(await connectionIds(held)).toEqual([connections.private.id]);
  });

  it('does not list what an app reads in another workspace than the window it holds', async () => {
    const elsewhere = await TestWorkspace.create({ name: 'Elsewhere' });
    const created = await elsewhere.owner.automations.create({
      slug: 'elsewhere', prompt: 'Check.', triggers: [{ kind: 'schedule', cron: '0 9 * * 1' }],
    }) as { automation_id: string };
    const [held] = await sql`
      INSERT INTO runs (organization_id, run_type, automation_id, status, claimed_by, expires_at)
      VALUES (${elsewhere.org.id}, 'automation', ${Number(created.automation_id)}, 'running', ${leaseOf('app-one')}, NOW() + INTERVAL '10 minutes')
      RETURNING id`;
    await app('app-one').knowledge.read({ content_ids: [connections.private.eventId] });
    expect(await connectionIds(Number(held.id))).toEqual([]);
  });

  it('lists the recent items an app gets with a workspace overview', async () => {
    const held = await addRun(leaseOf('app-one'));
    await resolvePath({ path: `/${workspace.org.slug}`, include_bootstrap: true }, createTestEnv(), appContext('app-one'));
    expect(await connectionIds(held)).toEqual([connections.private.id]);
  });

  it('counts what a later window is shown of a private one: its reactions and its corrections', async () => {
    const { automation_id } = await workspace.owner.automations.create({
      slug: 'deal-tracker', prompt: 'List the deals.', triggers: [{ kind: 'schedule', cron: '0 9 * * 1' }],
      sources: [{ name: 'shared', query: `SELECT * FROM events WHERE connection_id = ${connections.org.id}` }],
      outputs: { deals: { entity: 'deal', key: ['name'] } },
    }) as { automation_id: string };
    const client = app('window-app');
    const complete = async (name: string, lookUp: boolean) => {
      await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '10 minutes' WHERE id = ${Number(automation_id)}`;
      await createTestEvent({ organization_id: workspace.org.id, connection_id: connections.org.id, content: `${name} arrived` });
      await arrivalsSettled();
      const window = await client.automations.claimNextWindow({ automation_id }) as { run_id: number; context: { window_token: string } };
      if (lookUp) await client.knowledge.read({ content_ids: [connections.private.eventId] });
      await client.automations.completeWindow({ automation_id, run_id: window.run_id, window_token: window.context.window_token, extracted_data: { deals: [{ name }] } });
      return Number(window.run_id);
    };
    expect(await connectionIds(await complete('Shared deal', false))).toEqual([]);
    const earlier = await complete('Private deal', true);
    const shownAfter = async (name: string) => {
      const later = await complete(name, false);
      const ids = await connectionIds(later);
      await sql`UPDATE runs SET run_metadata = run_metadata - 'read_sources' WHERE id = ${later}`;
      return ids;
    };
    expect(await shownAfter('Unrelated deal')).toEqual([]);
    await workspace.owner.automations.submitFeedback({
      automation_id, run_id: earlier, corrections: [{ field_path: 'deals[0].name', mutation: 'set', value: 'Quokka deal' }],
    } as never);
    expect(await shownAfter('Corrected deal')).toEqual([connections.private.id]);
    const reading = await addRun();
    await script(reading).automations.getFeedback({ automation_id } as never);
    expect(await connectionIds(reading)).toEqual([connections.private.id]);
    await sql`UPDATE events SET run_id = NULL WHERE organization_id = ${workspace.org.id} AND semantic_type = 'correction'`;
    await sql`INSERT INTO automation_reactions (organization_id, automation_id, source_run_id, reaction_type, tool_name, tool_args)
      VALUES (${workspace.org.id}, ${Number(automation_id)}, ${earlier}, 'script_execution', 'reaction_script', ${sql.json({ found: 'quokka' })})`;
    expect(await shownAfter('Later deal')).toEqual([connections.private.id]);
  });

  it('counts a declared context query over events, which returns no item to go by', async () => {
    const { automation_id } = await workspace.owner.automations.create({
      slug: 'event-count', prompt: 'Report the count.', triggers: [{ kind: 'schedule', cron: '0 9 * * 1' }],
      sources: [
        { name: 'content', query: `SELECT * FROM events WHERE connection_id = ${connections.org.id}` },
        { name: 'total', context: true, query: 'SELECT COUNT(*) AS n FROM events' },
      ],
    }) as { automation_id: string };
    await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '10 minutes' WHERE id = ${Number(automation_id)}`;
    await createTestEvent({ organization_id: workspace.org.id, connection_id: connections.org.id, content: 'One more' });
    await arrivalsSettled();
    const window = await app('count-app').automations.claimNextWindow({ automation_id }) as { run_id: number };
    expect(await connectionIds(Number(window.run_id))).toEqual([connections.private.id]);
  });

  it('counts event SQL that can show one event under the id of another', async () => {
    const shown = async (slug: string, query: string) => {
      const { automation_id } = await workspace.owner.automations.create({
        slug, prompt: 'Read.', triggers: [{ kind: 'schedule', cron: '0 9 * * 1' }], sources: [{ name: 'content', query }],
      }) as { automation_id: string };
      await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '10 minutes' WHERE id = ${Number(automation_id)}`;
      await createTestEvent({ organization_id: workspace.org.id, connection_id: connections.org.id, content: `News for ${slug}` });
      await arrivalsSettled();
      const window = await app(slug).automations.claimNextWindow({ automation_id }) as { run_id: number };
      return connectionIds(Number(window.run_id));
    };
    const fromShared = `FROM events WHERE connection_id = ${connections.org.id}`;
    expect(await shown('own-rows', `SELECT id, upper(payload_text) AS payload_text ${fromShared}`)).toEqual([]);
    expect(await shown('other-rows', `SELECT id, (SELECT max(p.payload_text) FROM events p) AS payload_text ${fromShared}`))
      .toEqual([connections.private.id]);
  });

  it('lists a live source on the run that reads the window, not only on the window', async () => {
    const { automation_id } = await workspace.owner.automations.create({
      slug: 'live-source', prompt: 'Read.', triggers: [{ kind: 'schedule', cron: '0 9 * * 1' }],
      sources: [{ name: 'live', query: `@feed:${connections.private.feedId}` }],
    }) as { automation_id: string };
    const runId = await addRun();
    await script(runId).knowledge.read({ automation_id: Number(automation_id) } as never);
    expect(await connectionIds(runId)).toEqual([connections.private.id]);
  });
});
