import { COMPILE_CONFIG_HASH } from '@lobu/connector-worker/compile';
import { compileConnectorSource } from '../../../utils/connector-compiler';
import { generateWindowToken, verifyWindowToken } from '../../../utils/jwt';
import { fingerprintAutomationSources } from '../../../tools/get_content/automation-mode';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as unchangedWindow from '../../../automations/unchanged-window';
import { clearAuthCacheForTests } from '../../../auth';
import { closeDbSingleton, parsePgNumberArray, pgBigintArray, type DbClient } from '../../../db/client';
import type { Env } from '../../../index';
import { runAutomationReactionTask } from '../../../automations/reaction-task';
import { createAutomationRun, planBoundedExternalWindow } from '../../../runs/queue-service';
import { manageAutomations } from '../../../tools/admin/manage_automations';
import { notify } from '../../../tools/admin/notify';
import type { ToolContext } from '../../../tools/registry';
import { listNotifications } from '../../../notifications/service';
import { handleClaimNextWindow } from '../../../tools/admin/manage_automations/claim-next-window';
import { computePendingWindow } from '../../../utils/window-utils';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestAgent,
  createTestConnectorDefinition,
  createTestConnection,
  createTestEntity,
  createTestEvent,
  createTestUser,
  grantTestResource,
  settledArrival,
  seedOwnerContext,
} from '../../setup/test-fixtures';
import { TestApiClient } from '../../setup/test-mcp-client';
import { SUPERSEDED_BY_ARRIVAL_MARK } from '../../../runs/run-outcome';

const ENV = { JWT_SECRET: 'test-jwt-secret-for-testing-only' } as Env;
const DAY_MS = 86_400_000;
let referenceNow = new Date();

function dayStart(daysAgo: number): Date {
  return new Date(referenceNow.getTime() - daysAgo * DAY_MS);
}

type ClaimContext = {
  content: Array<{ id: number }>;
  extraction_schema?: {
    properties?: Record<string, unknown>;
  };
  sources?: Record<string, Array<Record<string, unknown>>>;
  sources_page?: Record<string, { returned: number; limit: number; has_more: boolean; next_cursor?: string; window_axis?: string }>;
  window_start: string;
  window_end: string;
  window_token: string;
  window_axis?: string;
  window_lag?: {
    last_window_start: string | null;
    unclaimed_from: string | null;
    unclaimed_to: string | null;
  };
  page: {
    has_more: boolean;
    next_cursor?: { occurred_at: string; id: number };
  };
};

type ClaimResult = {
  action: 'claim_next_window';
  automation_id: string;
  run_id: number;
  lease_expires_at: string;
  context: ClaimContext;
};

describe('Automation window claim and recovery', () => {
  let sql: DbClient;
  let orgId: string;
  let userId: string;
  let automationId: number;
  let agentId: string;
  let entityId: number;
  let api: TestApiClient;
  let ctx: Awaited<ReturnType<typeof seedOwnerContext>>['ctx'];

  beforeAll(async () => {
    await initWorkspaceProvider();
  });

  beforeEach(async () => {
    referenceNow = new Date();
    referenceNow.setUTCHours(0, 0, 0, 0);
    await cleanupTestDatabase();
    const seeded = await seedOwnerContext();
    sql = getTestDb() as unknown as DbClient;
    orgId = seeded.org.id;
    userId = seeded.user.id;
    ctx = seeded.ctx;
    const agent = await createTestAgent({
      organizationId: orgId,
      ownerUserId: userId,
      agentId: 'window-recovery-agent',
    });
    agentId = agent.agentId;
    const entity = await createTestEntity({
      name: 'Window recovery subject',
      organization_id: orgId,
      created_by: userId,
    });
    entityId = entity.id;
    api = await TestApiClient.for({
      organizationId: orgId,
      userId,
      memberRole: 'owner',
    });
    const created = (await api.automations.create({
      entity_id: entityId,
      slug: 'window-recovery',
      name: 'Window recovery',
      prompt: 'Extract durable signals from each completed daily period.',
      sources: [
        {
          name: 'content',
          query:
            "SELECT id, occurred_at, payload_text FROM events WHERE semantic_type = 'content' ORDER BY occurred_at DESC, id DESC",
        },
      ],
      triggers: [{ kind: 'schedule', cron: '0 9 * * *', skip_if_unchanged: false }],
      outputs: { signals: { event: 'observation' } },
      managed_agent_id: agentId,
    })) as { automation_id: string };
    automationId = Number(created.automation_id);
    // Installed external jobs can retain an agent as their permission owner.
    await sql`UPDATE automations SET execution_config = '{"executor":{"kind":"external"}}'::jsonb,
      next_run_at = NOW() - INTERVAL '1 minute' WHERE id = ${automationId}`;
  });

  async function claim(input: Record<string, unknown> = {}): Promise<ClaimResult> {
    return (await api.automations.claimNextWindow({
      automation_id: String(automationId),
      ...input,
    })) as ClaimResult;
  }

  async function failRun(windowStart: Date): Promise<number> {
    const run = await createAutomationRun({
      organizationId: orgId,
      automationId,
      agentId,
      windowStart: windowStart.toISOString(),
      windowEnd: new Date(windowStart.getTime() + DAY_MS).toISOString(),
      dispatchSource: 'scheduled',
    });
    await sql`
      UPDATE runs
      SET status = 'failed', outcome = 'agent_error', completed_at = NOW(),
          error_message = 'simulated internal failure'
      WHERE id = ${run.runId}
    `;
    return run.runId;
  }

  async function addLiveSources(failAt?: number) {
    const key = 'window.read.fixture';
    const sourceCode = `
      import { defineConnector } from '@lobu/connector-sdk';
      export default defineConnector({
        key: '${key}', name: 'Window reader fixture', version: '1.0.0',
        authSchema: { methods: [{ type: 'none' }] },
        feeds: { items: { name: 'Items', readWindowAxis: 'source_at', read: async (ctx) => {
          const offset = Number(ctx.cursor ?? 0);
          if (ctx.config.fail_at === offset) throw new Error('Synthetic page failure');
          const count = Math.min(ctx.limit, ctx.config.count - offset);
          const rows = Array.from({length: count}, (_, i) => ({id: String(offset + i + 1), source_at: ctx.window.start}));
          const next = offset + count;
          return { rows, hasMore: next < ctx.config.count,
            nextCursor: next < ctx.config.count ? String(next) : undefined,
            window: {...ctx.window, axis: 'source_at'} };
        } } }
      });
    `;
    const compiled = await compileConnectorSource(sourceCode);
    await createTestConnectorDefinition({ key, name: 'Window fixture', organization_id: orgId,
      feeds_schema: { items: { operations: ['read'], readWindowAxis: 'source_at' } } });
    await sql`UPDATE connector_versions SET compiled_code = ${compiled.compiledCode},
      compiled_code_hash = ${compiled.compiledCodeHash}, compile_config_hash = ${COMPILE_CONFIG_HASH},
      source_code = ${sourceCode} WHERE connector_key = ${key} AND version = '1.0.0'`;
    const connection = await createTestConnection({ organization_id: orgId, connector_key: key,
      createDefaultFeed: false, created_by: userId, visibility: 'private' });
    const feeds: number[] = [];
    for (const count of [3, 5]) {
      const config = { count, ...(count === 5 && failAt !== undefined ? { fail_at: failAt } : {}) };
      const [feed] = await sql`INSERT INTO feeds (organization_id, connection_id, feed_key, config, status)
        VALUES (${orgId}, ${connection.id}, 'items', ${sql.json(config)}, 'active') RETURNING id`;
      feeds.push(Number(feed.id));
    }
    await api.automations.createVersion({
      automation_id: String(automationId), prompt: 'Extract signals using complete source windows.',
      sources: [
        { name: 'content', query: "SELECT id, occurred_at, payload_text FROM events WHERE semantic_type = 'content' ORDER BY occurred_at DESC, id DESC" },
        { name: 'alpha', query: `@feed:${feeds[0]}` },
        { name: 'İşler 🌍', query: `@feed:${feeds[1]}` },
        { name: 'summary', context: true, query: 'SELECT COUNT(*)::int AS count FROM events' },
      ],
    });
    return feeds;
  }

  it('completes mixed live sources, stored events and SQL aggregates with interleaved cursors', async () => {
    const feeds = await addLiveSources();
    for (let index = 0; index < 3; index++) {
      await createTestEvent({ entity_id: entityId, organization_id: orgId,
        content: `Mixed source ${index}`, occurred_at: dayStart(1), created_at: settledArrival() });
    }
    const first = await claim({ limit: 2 });
    expect(first.context.sources?.alpha).toHaveLength(2);
    expect(first.context.sources?.summary).toHaveLength(1);
    expect(first.context.sources_page?.alpha.window_axis).toBe('source_at');
    expect((await verifyWindowToken(first.context.window_token, ENV)).content_ids).toHaveLength(2);
    const complete = (tokens: string[]) => api.automations.completeWindow({
      automation_id: String(automationId), run_id: first.run_id,
      window_tokens: tokens, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.',
    });
    const local = await claim({ run_id: first.run_id, limit: 2,
      before_occurred_at: first.context.page.next_cursor?.occurred_at,
      before_id: first.context.page.next_cursor?.id });
    const alpha = await claim({ run_id: first.run_id, limit: 2, source_name: 'alpha', source_cursor: first.context.window_token });
    const beta = await claim({ run_id: first.run_id, limit: 2, source_name: 'İşler 🌍', source_cursor: first.context.window_token });
    const betaEnd = await claim({ run_id: first.run_id, limit: 2, source_name: 'İşler 🌍', source_cursor: beta.context.window_token });
    expect(alpha.context.content).toEqual([]);
    expect(alpha.context.sources?.alpha).toHaveLength(1);
    expect(betaEnd.context.sources?.['İşler 🌍']).toHaveLength(1);
    expect((await verifyWindowToken(betaEnd.context.window_token, ENV)).content_ids).toEqual([]);
    const tokens = [betaEnd.context.window_token, first.context.window_token, alpha.context.window_token, local.context.window_token, beta.context.window_token];
    await expect(complete(tokens)).resolves.toMatchObject({ completed_now: true, content_linked: 3 });
    await sql`UPDATE feeds SET deleted_at = NOW() WHERE id IN (${feeds[0]}, ${feeds[1]})`;
    await expect(complete(tokens)).resolves.toMatchObject({ completed_now: false, content_linked: 0 });
    const [row] = await sql`SELECT a.next_window_start, r.run_metadata FROM automations a JOIN runs r ON r.id = ${first.run_id} WHERE a.id = ${automationId}`;
    expect(new Date(row.next_window_start).toISOString()).toBe(first.context.window_end);
    expect(row.run_metadata.source_coverage).toEqual([
      { name: 'alpha', feed_id: feeds[0], axis: 'source_at', rows: 3, complete: true },
      { name: 'İşler 🌍', feed_id: feeds[1], axis: 'source_at', rows: 5, complete: true },
    ]);
    const [persisted] = await sql`SELECT count(*)::int AS n FROM events WHERE feed_id IN (${feeds[0]}, ${feeds[1]})`;
    expect(persisted.n).toBe(0);
  }, 30_000);

  it('records partial live-source coverage when advancing the window', async () => {
    const feeds = await addLiveSources();
    const first = await claim({ limit: 2 });
    expect(first.context.sources_page?.alpha.has_more).toBe(true);
    expect(first.context.sources_page?.['İşler 🌍'].has_more).toBe(true);
    await expect(api.automations.completeWindow({
      automation_id: String(automationId), run_id: first.run_id,
      window_token: first.context.window_token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.',
    })).resolves.toMatchObject({ completed_now: true, content_linked: 0 });
    const [row] = await sql`SELECT a.next_window_start, r.run_metadata FROM automations a
      JOIN runs r ON r.id = ${first.run_id} WHERE a.id = ${automationId}`;
    expect(new Date(row.next_window_start).toISOString()).toBe(first.context.window_end);
    expect(row.run_metadata.source_coverage).toEqual([
      { name: 'alpha', feed_id: feeds[0], axis: 'source_at', rows: 2, complete: false },
      { name: 'İşler 🌍', feed_id: feeds[1], axis: 'source_at', rows: 2, complete: false },
    ]);
  });

  async function queuedLiveRun() {
    await sql`UPDATE automations SET execution_config = NULL WHERE id = ${automationId}`;
    await addLiveSources();
    const pending = await computePendingWindow(sql, automationId);
    const run = await createAutomationRun({ organizationId: orgId, automationId, agentId,
      windowStart: pending.windowStart.toISOString(), windowEnd: pending.windowEnd.toISOString(), dispatchSource: 'scheduled' });
    await sql`UPDATE runs SET status = 'running' WHERE id = ${run.runId}`;
    return { runId: run.runId, windowStart: pending.windowStart.toISOString(), windowEnd: pending.windowEnd.toISOString() };
  }

  it('pages a queued agent run through knowledge.read and completes all live sources', async () => {
    const run = await queuedLiveRun();
    const first = await api.knowledge.read({ automation_id: automationId, run_id: run.runId, limit: 2 }) as ClaimContext;
    const tokens = [first.window_token];
    for (const name of ['alpha', 'İşler 🌍']) {
      let cursor = first.sources_page?.[name].next_cursor;
      while (cursor) {
        const page = await api.knowledge.read({ automation_id: automationId, run_id: run.runId,
          source_name: name, source_cursor: cursor, limit: 2 }) as ClaimContext;
        tokens.push(page.window_token);
        cursor = page.sources_page?.[name].next_cursor;
      }
    }
    await expect(api.automations.completeWindow({ automation_id: String(automationId), run_id: run.runId,
      window_tokens: tokens, extracted_data: { signals: [{ content: 'Live digest' }] } })).resolves.toMatchObject({ completed_now: true });
    // Live rows are never stored, so the output takes the private connection from the feed.
    const [output] = await sql`SELECT c.visibility FROM events e LEFT JOIN connections c ON c.id = e.connection_id
      WHERE e.run_id = ${run.runId} AND e.payload_text = 'Live digest'`;
    expect(output).toEqual({ visibility: 'private' });
  }, 30_000);

  it('keeps live-feed resource stamps readable to their members after completion', async () => {
    const feeds = await addLiveSources();
    const resource = await createTestEntity({
      name: 'Restricted feed', entity_type: '$resource', organization_id: orgId, created_by: userId,
    });
    await grantTestResource({ organizationId: orgId, userId, resourceId: resource.id });
    await sql`UPDATE feeds SET entity_ids = ${pgBigintArray([resource.id])}::bigint[]
      WHERE id = ANY(${pgBigintArray(feeds)}::bigint[])`;
    const [{ connection_id: connectionId }] = await sql`SELECT connection_id FROM feeds WHERE id = ${feeds[0]}`;
    await sql`INSERT INTO authz_source_acl_state (organization_id, connection_id, acl_support, freshness_state, last_synced_at)
      VALUES (${orgId}, ${String(connectionId)}, 'full', 'fresh', NOW())`;
    const claimed = await claim({ limit: 10 });
    expect(claimed.context.sources?.alpha).toHaveLength(3);
    await api.automations.completeWindow({ automation_id: String(automationId), run_id: claimed.run_id,
      window_token: claimed.context.window_token, extracted_data: { signals: [{ content: 'Live resource digest' }] } });
    const [output] = await sql`SELECT id FROM events WHERE run_id = ${claimed.run_id} AND payload_text = 'Live resource digest'`;
    const result = await api.knowledge.read({ content_ids: [Number(output.id)] }) as { content: Array<{ id: number }> };
    expect(result.content.map(row => Number(row.id))).toContain(Number(output.id));
  }, 30_000);

  it('leaves out the group of a feed that a page did not read', async () => {
    const [alpha, beta] = await addLiveSources();
    await sql`UPDATE connections SET visibility = 'org' WHERE id = (SELECT connection_id FROM feeds WHERE id = ${alpha})`;
    const group = await createTestEntity({
      name: 'Briefly linked', entity_type: '$resource', organization_id: orgId, created_by: userId,
    });
    await grantTestResource({ organizationId: orgId, userId, resourceId: group.id });
    const link = (ids: number[]) => sql`UPDATE feeds SET entity_ids = ${pgBigintArray(ids)}::bigint[] WHERE id = ${beta}`;
    const first = await claim({ limit: 2 });
    await link([group.id]);
    await claim({ run_id: first.run_id, limit: 2, source_name: 'alpha', source_cursor: first.context.window_token });
    await link([]);
    const note = await api.knowledge.save({ content: 'Note', semantic_type: 'note',
      automation_source: { automation_id: automationId, run_id: first.run_id } } as never) as { id: number };
    const [{ entity_ids: linked }] = await sql`SELECT entity_ids FROM events WHERE id = ${note.id}`;
    expect(parsePgNumberArray(linked)).not.toContain(Number(group.id));
  }, 30_000);

  it.each(['never read', 'read only in part', 'read before runs kept a list'] as const)(
    'knows a live feed was %s on everything a run makes',
    async (reading) => {
      const run = await queuedLiveRun();
      const group = await createTestEntity({
        name: 'Feed readers', entity_type: '$resource', organization_id: orgId, created_by: userId,
      });
      await grantTestResource({ organizationId: orgId, userId, resourceId: group.id });
      await sql`UPDATE feeds SET entity_ids = ${pgBigintArray([group.id])}::bigint[]
        WHERE id = (SELECT MIN(id) FROM feeds WHERE organization_id = ${orgId})`;
      const read = (page: object, by = api) => by.knowledge.read({
        automation_id: automationId, run_id: run.runId, limit: 2, ...page,
      }) as Promise<ClaimContext>;
      // A page further into the stored events skips the live feeds. Completing
      // with only a feed's second page leaves its coverage without a start, and
      // without a digest the page is all that says what was read.
      const next = (name: string, from: ClaimContext) => ({ source_name: name, source_cursor: from.sources_page?.[name].next_cursor });
      const first = reading === 'never read' ? null : await read({});
      const page = await read(first ? next('alpha', first) : { before_occurred_at: new Date().toISOString(), before_id: 1 });
      await api.automations.completeWindow({ automation_id: String(automationId), run_id: run.runId,
        window_token: page.window_token, extracted_data: { signals: first ? [] : [{ content: 'Digest' }] } });
      const reaction = api.withAuth({ actingAutomationId: automationId, actingRunId: run.runId });
      if (first && reading === 'read before runs kept a list') {
        await sql`UPDATE runs SET run_metadata = run_metadata - 'read_sources' WHERE id = ${run.runId}`;
        await read(next('İşler 🌍', first), reaction);
      }
      const note = await reaction.knowledge.save({ content: 'Note', semantic_type: 'note' } as never) as { id: number };
      const made = await sql`SELECT entity_ids FROM events
        WHERE id = ${note.id} OR (run_id = ${run.runId} AND payload_text = 'Digest')`;
      const carries = made.map((row) => parsePgNumberArray(row.entity_ids).includes(Number(group.id)));
      expect(carries).toEqual(first ? [true] : [false, false]);
    }, 30_000);

  it.each(['its connection carries', 'its feed dropped after the read', 'its feed dropped before a person finished the run'] as const)(
    'keeps the group %s on everything a run makes from a live feed',
    async (when) => {
      // A person can read and finish a run without claiming it.
      const unclaimed = when === 'its feed dropped before a person finished the run' ? await queuedLiveRun() : null;
      const feeds = unclaimed
        ? (await sql`SELECT id FROM feeds WHERE organization_id = ${orgId}`).map((feed) => Number(feed.id))
        : await addLiveSources();
      const [{ connection_id: connectionId }] = await sql`SELECT connection_id FROM feeds WHERE id = ${feeds[0]}`;
      const colleague = await createTestUser({ email: 'live-feed-colleague@example.com' });
      await addUserToOrganization(colleague.id, orgId, 'member');
      const group = (name: string) => createTestEntity({
        name, entity_type: '$resource', organization_id: orgId, created_by: userId,
      });
      const [finance, hr] = [await group('Finance'), await group('HR')];
      const grant = (reader: string, resourceId: number) =>
        grantTestResource({ organizationId: orgId, userId: reader, resourceId });
      await grant(userId, finance.id);
      await grant(userId, hr.id);
      await grant(colleague.id, finance.id);
      const linkFeeds = (ids: number[]) => sql`UPDATE feeds SET entity_ids = ${pgBigintArray(ids)}::bigint[]
        WHERE id = ANY(${pgBigintArray(feeds)}::bigint[])`;
      const onConnection = when === 'its connection carries';
      await linkFeeds(onConnection ? [finance.id] : [finance.id, hr.id]);
      await sql`UPDATE connections SET visibility = 'org',
        entity_ids = ${pgBigintArray(onConnection ? [hr.id] : [])}::bigint[] WHERE id = ${connectionId}`;
      await sql`INSERT INTO authz_source_acl_state (organization_id, connection_id, acl_support, freshness_state, last_synced_at)
        VALUES (${orgId}, ${String(connectionId)}, 'full', 'fresh', NOW())`;

      const claimed = unclaimed
        ? { run_id: unclaimed.runId, context: await api.knowledge.read({
            automation_id: automationId, run_id: unclaimed.runId, limit: 10 }) as ClaimContext }
        : await claim({ limit: 10 });
      expect(claimed.context.sources?.alpha).toHaveLength(3);
      if (!onConnection) await linkFeeds([finance.id]);
      const acting = unclaimed ? { actingAutomationId: automationId, actingRunId: claimed.run_id } : {};
      const source = unclaimed ? {} : { automation_source: { automation_id: automationId, run_id: claimed.run_id } };
      const write = async () => {
        const note = await api.withAuth(acting).knowledge.save({
          content: 'Live note', semantic_type: 'note', ...source } as never) as { id: number };
        const notice = await notify({ action: 'send', title: 'Live notice', recipients: [userId, colleague.id], ...source }, ENV, {
          organizationId: orgId, userId, memberRole: 'owner', isAuthenticated: true, tokenType: 'oauth',
          scopedToOrg: true, allowCrossOrg: false, scopes: ['mcp:admin'], ...acting } as ToolContext);
        return { note: Number(note.id), notice: Number(notice.event_id) };
      };
      const early = unclaimed ? null : await write();
      await api.automations.completeWindow({ automation_id: String(automationId), run_id: claimed.run_id,
        window_token: claimed.context.window_token, extracted_data: { signals: [{ content: 'Live output' }] } });
      const written = early ?? await write();
      const [output] = await sql`SELECT id FROM events WHERE run_id = ${claimed.run_id} AND payload_text = 'Live output'`;

      const made = { ...written, output: Number(output.id) };
      const readable = async (reader: TestApiClient) => {
        const { content } = await reader.knowledge.read({ content_ids: Object.values(made) }) as { content: Array<{ id: number }> };
        const ids = content.map((row) => Number(row.id));
        return Object.entries(made).filter(([, id]) => ids.includes(id)).map(([name]) => name);
      };
      const reader = await TestApiClient.for({ organizationId: orgId, userId: colleague.id, memberRole: 'member' });
      const inbox = async (reader: string) => (await listNotifications({ organizationId: orgId, userId: reader }))
        .notifications.map((row) => Number(row.id));
      expect(await readable(reader)).toEqual([]);
      expect(await inbox(colleague.id)).not.toContain(made.notice);
      expect(await readable(api)).toEqual(['note', 'notice', 'output']);
      await grant(colleague.id, hr.id);
      expect(await readable(reader)).toEqual(['note', 'notice', 'output']);
      expect(await inbox(colleague.id)).toContain(made.notice);
    }, 30_000);

  it('rejects a legacy unbound receipt that omits a queued run live sources', async () => {
    const run = await queuedLiveRun();
    // A valid receipt from an earlier, event-only read of the same range must
    // not substitute for the current run's pinned live source roster.
    const token = await generateWindowToken({ automation_id: automationId, window_start: run.windowStart,
      window_end: run.windowEnd, content_count: 0, content_ids: [] }, ENV);
    await expect(api.automations.completeWindow({ automation_id: String(automationId), run_id: run.runId,
      window_token: token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.' })).rejects.toThrow(/run-bound|source/i);
    const [after] = await sql`SELECT next_window_start FROM automations WHERE id = ${automationId}`;
    expect(new Date(after.next_window_start).toISOString()).toBe(run.windowStart);
  }, 30_000);

  it('does not materialize a scheduler window after its arrival mark advanced', async () => {
    const [before] = await sql`
      SELECT next_window_start FROM automations WHERE id = ${automationId}
    `;
    const observedStart = new Date(before.next_window_start).toISOString();
    await sql`
      UPDATE automations
      SET next_window_start = next_window_start + interval '1 hour'
      WHERE id = ${automationId}
    `;

    const result = await createAutomationRun({
      organizationId: orgId,
      automationId,
      agentId,
      windowStart: observedStart,
      windowEnd: new Date(new Date(observedStart).getTime() + DAY_MS).toISOString(),
      dispatchSource: 'scheduled',
      expectedWindowStart: observedStart,
    });

    expect(result).toEqual({ runId: 0, status: 'superseded', created: false });
    const [runs] = await sql`
      SELECT count(*)::int AS count FROM runs WHERE automation_id = ${automationId}
    `;
    expect(runs.count).toBe(0);
  });

  it('leaves the checkpoint unchanged after page failure and succeeds on a fresh retry', async () => {
    const feeds = await addLiveSources(2);
    const first = await claim({ limit: 2 });
    await expect(claim({ run_id: first.run_id, limit: 2, source_name: 'İşler 🌍', source_cursor: first.context.window_token })).rejects.toThrow(/Synthetic page failure/);
    const [failed] = await sql`SELECT a.next_window_start, r.status FROM automations a JOIN runs r ON r.id = ${first.run_id} WHERE a.id = ${automationId}`;
    expect(new Date(failed.next_window_start).toISOString()).toBe(first.context.window_start);
    expect(failed.status).toBe('failed');
    await sql`UPDATE feeds SET config = config - 'fail_at' WHERE id = ${feeds[1]}`;
    const retry = await claim({ limit: 10 });
    expect(retry.run_id).not.toBe(first.run_id);
    expect(retry.context.window_start).toBe(first.context.window_start);
    await expect(api.automations.completeWindow({ automation_id: String(automationId), run_id: retry.run_id,
      window_token: retry.context.window_token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.' })).resolves.toMatchObject({ completed_now: true, content_linked: 0 });
    const fingerprint = await fingerprintAutomationSources({ sql, automationId,
      windowStart: retry.context.window_start, windowEnd: retry.context.window_end });
    expect(fingerprint).toEqual({ fingerprint: undefined, empty: false });
  }, 30_000);

  it('rejects changed feed configuration and malformed source cursors without booking data', async () => {
    const feeds = await addLiveSources();
    const first = await claim({ limit: 2 });
    await expect(claim({ run_id: first.run_id, source_name: 'other', source_cursor: first.context.window_token })).rejects.toThrow(/Source cursor/);
    const [healthy] = await sql`SELECT status FROM runs WHERE id = ${first.run_id}`;
    expect(healthy.status).toBe('running');
    await sql`UPDATE feeds SET config = config || '{"count":8}'::jsonb WHERE id = ${feeds[0]}`;
    await expect(claim({ run_id: first.run_id, source_name: 'alpha', source_cursor: first.context.window_token })).rejects.toThrow(/configuration changed/);
    const [after] = await sql`SELECT next_window_start FROM automations WHERE id = ${automationId}`;
    expect(new Date(after.next_window_start).toISOString()).toBe(first.context.window_start);
  }, 30_000);

  it('rejects a source cursor from an expired run before touching the new claim', async () => {
    await addLiveSources();
    const stale = await claim({ limit: 2 });
    await sql`UPDATE runs SET expires_at = NOW() - INTERVAL '1 second' WHERE id = ${stale.run_id}`;
    const current = await claim({ limit: 2 });
    expect(current.run_id).not.toBe(stale.run_id);
    await expect(claim({ run_id: current.run_id, source_name: 'alpha', source_cursor: stale.context.window_token })).rejects.toThrow(/cursor|run/i);
    const [run] = await sql`SELECT status FROM runs WHERE id = ${current.run_id}`;
    expect(run.status).toBe('running');
  }, 30_000);

  it('rechecks private-source ownership on continuation and books no progress after revocation', async () => {
    const feeds = await addLiveSources();
    const first = await claim({ limit: 2 });
    await sql`UPDATE connections SET created_by = NULL WHERE id = (SELECT connection_id FROM feeds WHERE id = ${feeds[0]})`;
    await expect(claim({ run_id: first.run_id, source_name: 'alpha', source_cursor: first.context.window_token })).rejects.toThrow(/accessible|access|permission|found/i);
    const [after] = await sql`SELECT next_window_start FROM automations WHERE id = ${automationId}`;
    expect(new Date(after.next_window_start).toISOString()).toBe(first.context.window_start);
  }, 30_000);

  it('recovers a first-ever failed legacy external window with an agent permission owner', async () => {
    const failedStart = dayStart(4);
    const newerFailedRunId = await failRun(dayStart(3));
    const failedRunId = await failRun(failedStart);
    const superseded = await createAutomationRun({
      organizationId: orgId,
      automationId,
      agentId,
      windowStart: dayStart(2).toISOString(),
      windowEnd: dayStart(1).toISOString(),
      dispatchSource: 'scheduled',
    });
    await sql`
      UPDATE automations
      SET next_window_start = ${failedStart.toISOString()}::timestamptz
      WHERE id = ${automationId}
    `;
    const event = await createTestEvent({
      entity_id: entityId,
      organization_id: orgId,
      content: 'Source content from the failed range.',
      occurred_at: new Date(failedStart.getTime() + 3_600_000),
      // Stored inside the unclaimed range, which is what the window selects.
      created_at: new Date(failedStart.getTime() + 3_600_000),
    });

    const pending = await computePendingWindow(sql, automationId);
    expect(pending.windowStart.toISOString()).toBe(failedStart.toISOString());

    const detail = (await api.automations.get({
      automation_id: String(automationId),
    })) as {
      pending_analysis?: {
        unprocessed_content_count: number;
        next_window: { start: string } | null;
      };
    };
    // A failed run books nothing, so the mark still sits at its start and the
    // range a claim would hand out reaches from there to the horizon.
    expect(detail.pending_analysis?.next_window?.start).toBe(failedStart.toISOString());
    expect(detail.pending_analysis?.unprocessed_content_count).toBeGreaterThan(0);

    const claimed = await claim();
    expect(claimed.run_id).not.toBe(failedRunId);
    expect(claimed.run_id).not.toBe(newerFailedRunId);
    expect(claimed.context.window_start).toBe(failedStart.toISOString());
    expect(claimed.context.content.map((row) => row.id)).toContain(event.id);
    const [run] = await sql`
      SELECT status, claimed_by, approved_input->>'agent_id' AS agent_id
      FROM runs WHERE id = ${claimed.run_id}
    `;
    expect(run).toMatchObject({ status: 'running', agent_id: agentId });
    expect(String(run.claimed_by)).toContain(userId);
    const [supersededRun] = await sql`
      SELECT status, outcome, error_message FROM runs WHERE id = ${superseded.runId}
    `;
    expect(supersededRun).toMatchObject({
      status: 'cancelled',
      outcome: 'infra_error',
      error_message: SUPERSEDED_BY_ARRIVAL_MARK,
    });
  });

  // The application is the SINGLE writer of the arrival mark. The two run-row
  // triggers that used to re-derive calendar coverage are dropped, so a run row
  // flipped to `completed` outside `complete_window` books nothing at all.
  //
  // This is the structural evidence for that claim, not a nicety: if a trigger
  // ever comes back it will re-derive coverage from run history, which on this
  // axis is exactly the wrong thing — a range a run merely RECORDED is not a
  // range it read to the end.
  it('does not move the mark for a run row completed outside the completion handler', async () => {
    const staleMark = dayStart(4);
    await sql`
      UPDATE automations
      SET next_window_start = ${staleMark.toISOString()}::timestamptz,
          last_completed_window_start = NULL
      WHERE id = ${automationId}
    `;
    const laterRun = await createAutomationRun({
      organizationId: orgId,
      automationId,
      agentId,
      windowStart: dayStart(2).toISOString(),
      windowEnd: dayStart(1).toISOString(),
      dispatchSource: 'scheduled',
    });

    await sql`
      UPDATE runs
      SET status = 'completed', outcome = 'scoreable', action_output = '{}'::jsonb,
          completed_at = current_timestamp
      WHERE id = ${laterRun.runId}
    `;

    const [projection] = await sql<{
      next_window_start: string | Date;
      last_completed_window_start: string | Date | null;
    }>`
      SELECT next_window_start, last_completed_window_start
      FROM automations WHERE id = ${automationId}
    `;
    expect(new Date(projection.next_window_start).toISOString()).toBe(
      staleMark.toISOString()
    );
    expect(projection.last_completed_window_start).toBeNull();

    // And the claim still hands out the whole unclaimed range.
    expect((await computePendingWindow(sql, automationId)).windowStart.toISOString()).toBe(
      staleMark.toISOString()
    );
  });

  it('allows only one PostgreSQL-mediated claimant for a logical window', async () => {
    const settled = await Promise.allSettled([claim(), claim()]);
    expect(settled.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(settled.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const active = await sql`
      SELECT id FROM runs
      WHERE automation_id = ${automationId}
        AND run_type = 'automation'
        AND status = 'running'
    `;
    expect(active).toHaveLength(1);
  });

  it('rejects source-page cursors without their active run continuation', async () => {
    await expect(
      api.automations.claimNextWindow({
        automation_id: String(automationId),
        before_occurred_at: dayStart(1).toISOString(),
        before_id: 1,
      })
    ).rejects.toThrow('source-page cursors require run_id');
    await expect(
      api.automations.claimNextWindow({
        automation_id: String(automationId),
        run_id: 1,
        before_occurred_at: dayStart(1).toISOString(),
      })
    ).rejects.toThrow('before_occurred_at and before_id must be provided together');

    const active = await sql`
      SELECT id FROM runs
      WHERE automation_id = ${automationId}
        AND run_type = 'automation'
        AND status IN ('claimed', 'running')
    `;
    expect(active).toHaveLength(0);
  });

  it('fences continuations to the identified caller, across sessions, and rejects unidentified claimants', async () => {
    const first = await handleClaimNextWindow(
      { action: 'claim_next_window', automation_id: String(automationId) },
      ENV,
      { ...ctx, mcpSessionId: 'session-a' }
    );

    // A different MCP SESSION of the same caller continues its own claim: an
    // MCP session is a transport artifact that rotates per tool call, so
    // session-scoped ownership would make claim -> complete impossible.
    const continued = await handleClaimNextWindow(
      {
        action: 'claim_next_window',
        automation_id: String(automationId),
        run_id: first.run_id,
      },
      ENV,
      { ...ctx, mcpSessionId: 'session-b' }
    );
    expect(continued.run_id).toBe(first.run_id);

    // A different OAuth CLIENT is a different caller and still cannot take it.
    await expect(
      handleClaimNextWindow(
        {
          action: 'claim_next_window',
          automation_id: String(automationId),
          run_id: first.run_id,
        },
        ENV,
        { ...ctx, clientId: 'someone-elses-client', mcpSessionId: 'session-c' }
      )
    ).rejects.toThrow('Automation window continuation does not own an active lease.');

    await expect(
      handleClaimNextWindow(
        { action: 'claim_next_window', automation_id: String(automationId) },
        ENV,
        {
          ...ctx,
          userId: null,
          agentId: null,
          clientId: null,
          mcpSessionId: null,
        }
      )
    ).rejects.toThrow('claim_next_window requires an identified caller');
  });

  // The claim transaction holds the only pool connection on a one-connection
  // pool, so any read it starts on a second connection deadlocks the claim.
  async function withOneConnectionPool<T>(body: () => Promise<T>): Promise<T> {
    const previousPoolMax = process.env.DB_POOL_MAX;
    await closeDbSingleton();
    clearAuthCacheForTests();
    process.env.DB_POOL_MAX = '1';
    try {
      return await body();
    } finally {
      await closeDbSingleton();
      clearAuthCacheForTests();
      if (previousPoolMax === undefined) delete process.env.DB_POOL_MAX;
      else process.env.DB_POOL_MAX = previousPoolMax;
    }
  }

  it('loads claimed source context with a one-connection database pool', async () => {
    const claimed = (await withOneConnectionPool(() =>
      manageAutomations(
        {
          action: 'claim_next_window',
          automation_id: String(automationId),
          limit: 2,
        },
        ENV,
        ctx
      )
    )) as ClaimResult;
    // The nested lock in `computePendingWindow` has deadlocked here before.
    // The window starts at the live mark (a claim reads it, it does not move
    // it) and reaches the horizon.
    const [automation] = await sql`
      SELECT next_window_start FROM automations WHERE id = ${automationId}
    `;
    expect(claimed.context.window_start).toBe(
      new Date(automation.next_window_start as string).toISOString()
    );
    expect(
      new Date(claimed.context.window_end).getTime()
    ).toBeGreaterThan(new Date(claimed.context.window_start).getTime());
  });

  it('books an unchanged scheduled window as a no-op with a one-connection database pool', async () => {
    await sql`
      UPDATE automations
      SET triggers = '[{"kind":"schedule","cron":"0 9 * * *","skip_if_unchanged":true}]'::jsonb
      WHERE id = ${automationId}
    `;
    // `skip_if_unchanged` fingerprints the window's sources, and those reads
    // need their own connection: they must not run inside the claim transaction.
    const skipped = (await withOneConnectionPool(() =>
      manageAutomations(
        { action: 'claim_next_window', automation_id: String(automationId) },
        ENV,
        ctx
      )
    )) as { status: string; skipped_unchanged?: boolean; run_id: number; window_end: string };
    expect(skipped).toMatchObject({ status: 'completed', skipped_unchanged: true });
    const [automation] = await sql`
      SELECT next_window_start FROM automations WHERE id = ${automationId}
    `;
    expect(new Date(automation.next_window_start as string).toISOString()).toBe(skipped.window_end);
  });

  it('re-inspects an unchanged window when the Automation is edited before it is booked', async () => {
    const versionWithSource = (semanticType: string) => api.automations.createVersion({
      automation_id: String(automationId),
      sources: [{
        name: 'content',
        query: `SELECT id, occurred_at, payload_text FROM events WHERE semantic_type = '${semanticType}' ORDER BY occurred_at DESC, id DESC`,
      }],
    });
    await versionWithSource('unmatched');
    await sql`
      UPDATE automations
      SET triggers = '[{"kind":"schedule","cron":"0 9 * * *","skip_if_unchanged":true}]'::jsonb
      WHERE id = ${automationId}
    `;
    const event = await createTestEvent({
      entity_id: entityId,
      organization_id: orgId,
      content: 'Arrived before the source edit.',
      occurred_at: new Date(dayStart(1).getTime() + 3_600_000),
      created_at: settledArrival(),
    });
    // The first inspection reads the old, empty source. The edit lands before
    // the claim books that window, so the empty read no longer describes it.
    const inspect = unchangedWindow.inspectUnchangedWindow;
    let edited = false;
    const staged = vi.spyOn(unchangedWindow, 'inspectUnchangedWindow').mockImplementationOnce(
      async (...args) => {
        const state = await inspect(...args);
        await versionWithSource('content');
        edited = true;
        return state;
      }
    );
    const [before] = await sql<{ next_window_start: string | Date }>`
      SELECT next_window_start FROM automations WHERE id = ${automationId}
    `;
    const claimed = await claim().finally(() => staged.mockRestore()) as ClaimResult & {
      skipped_unchanged?: boolean;
    };
    expect(edited).toBe(true);
    expect(claimed.skipped_unchanged).toBeUndefined();
    expect(claimed.context.content.map((row) => Number(row.id))).toContain(Number(event.id));
    const [after] = await sql<{ next_window_start: string | Date }>`
      SELECT next_window_start FROM automations WHERE id = ${automationId}
    `;
    expect(new Date(after.next_window_start).getTime()).toBe(new Date(before.next_window_start).getTime());
  });

  it('uses the pending run version snapshot after an Automation edit', async () => {
    // Queued at the live mark, so the claim ADOPTS this pending run rather than
    // cancelling it — that adoption is what carries the version snapshot
    // forward past the edit below.
    const [before] = await sql<{ next_window_start: string | Date }>`
      SELECT next_window_start FROM automations WHERE id = ${automationId}
    `;
    const markBefore = new Date(before.next_window_start);
    const pending = await createAutomationRun({
      organizationId: orgId,
      automationId,
      agentId,
      windowStart: markBefore.toISOString(),
      windowEnd: new Date(markBefore.getTime() + DAY_MS).toISOString(),
      dispatchSource: 'scheduled',
    });
    const [snapshot] = await sql<{ version_id: number | string }>`
      SELECT (approved_input->>'version_id')::bigint AS version_id
      FROM runs WHERE id = ${pending.runId}
    `;

    await api.automations.createVersion({
      automation_id: String(automationId),
      prompt: 'Extract a different contract from future periods.',
      outputs: { findings: { event: 'observation' } },
      change_notes: 'change schema after the pending run was created',
    });
    const [edited] = await sql<{ current_version_id: number | string }>`
      SELECT current_version_id FROM automations WHERE id = ${automationId}
    `;
    expect(Number(edited.current_version_id)).not.toBe(Number(snapshot.version_id));


    const claimed = await claim();
    expect(claimed.run_id).toBe(pending.runId);
    expect(claimed.context.window_axis).toBe('created_at');
    expect(claimed.context.extraction_schema?.properties).toHaveProperty('signals');
    expect(claimed.context.extraction_schema?.properties).not.toHaveProperty('findings');
    await expect(api.automations.completeWindow({ automation_id: String(automationId), run_id: claimed.run_id,
      template_version_id: Number(edited.current_version_id), window_token: claimed.context.window_token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.'
    })).rejects.toThrow(/version pinned/);
    await expect(
      api.automations.completeWindow({
        automation_id: String(automationId),
        run_id: claimed.run_id,
        window_token: claimed.context.window_token,
        extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.',
      })
    ).resolves.toMatchObject({ completed_now: true });
  });

  // A cadence change used to reset the whole cursor, because the stored coverage
  // was expressed in calendar periods the new cadence no longer had. The arrival
  // mark is schedule-independent, so an in-flight claim survives the edit and its
  // completion books exactly the range it read.
  it('books an in-flight claim normally across a cadence change', async () => {
    const claimed = await claim();

    await api.automations.update({
      automation_id: String(automationId),
      triggers: [{ kind: 'schedule', cron: '0 9 * * 1' }],
    });
    const [afterEdit] = await sql<{ next_window_start: string | Date }>`
      SELECT next_window_start FROM automations WHERE id = ${automationId}
    `;
    // The edit left the mark exactly where the claim found it.
    expect(new Date(afterEdit.next_window_start).toISOString()).toBe(
      claimed.context.window_start
    );

    await expect(
      api.automations.completeWindow({
        automation_id: String(automationId),
        run_id: claimed.run_id,
        window_token: claimed.context.window_token,
        extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.',
      })
    ).resolves.toMatchObject({ completed_now: true });

    const [afterCompletion] = await sql<{
      next_window_start: string | Date;
      last_completed_window_start: string | Date | null;
    }>`
      SELECT next_window_start, last_completed_window_start
      FROM automations WHERE id = ${automationId}
    `;
    expect(new Date(afterCompletion.next_window_start).toISOString()).toBe(
      claimed.context.window_end
    );
    expect(
      new Date(afterCompletion.last_completed_window_start as string).toISOString()
    ).toBe(claimed.context.window_start);
  });

  it('reclaims an expired lease, fences the stale run, and replays a committed completion', async () => {
    const stale = await claim();
    await sql`UPDATE runs SET expires_at = NOW() - INTERVAL '1 second' WHERE id = ${stale.run_id}`;

    const current = await claim();
    expect(current.run_id).not.toBe(stale.run_id);
    await expect(
      api.automations.completeWindow({
        automation_id: String(automationId),
        run_id: stale.run_id,
        window_token: stale.context.window_token,
        extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.',
      })
    ).rejects.toMatchObject({ httpStatus: 409 });
    const [unchanged] = await sql`SELECT status, claimed_by FROM runs WHERE id = ${current.run_id}`;
    expect(unchanged.status).toBe('running');
    expect(unchanged.claimed_by).toContain(userId);

    const input = {
      automation_id: String(automationId),
      run_id: current.run_id,
      window_token: current.context.window_token,
      extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.',
    };
    const completed = (await api.automations.completeWindow(input)) as {
      run_id: number;
      completed_now: boolean;
    };
    expect(completed).toMatchObject({ run_id: current.run_id, completed_now: true });

    await sql`UPDATE runs SET expires_at = NOW() - INTERVAL '1 second' WHERE id = ${current.run_id}`;
    const replay = (await api.automations.completeWindow(input)) as {
      run_id: number;
      completed_now: boolean;
    };
    expect(replay).toMatchObject({ run_id: current.run_id, completed_now: false });
  });

  it('completes a window the agent read only partly and advances the mark', async () => {
    const start = dayStart(1);
    for (let index = 0; index < 3; index++) {
      await createTestEvent({
        entity_id: entityId,
        organization_id: orgId,
        content: `Partly read source ${index}`,
        created_at: settledArrival(),
        occurred_at: new Date(start.getTime() + (index + 1) * 3_600_000),
      });
    }

    const first = await claim({ limit: 2 });
    expect(first.context.page.has_more).toBe(true);
    await expect(
      api.automations.completeWindow({
        automation_id: String(automationId),
        run_id: first.run_id,
        window_token: first.context.window_token,
        extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.',
      })
    ).resolves.toMatchObject({ completed_now: true, content_linked: 2 });
    const [afterPartialRead] = await sql`
      SELECT a.next_window_start, r.status
      FROM automations a
      JOIN runs r ON r.id = ${first.run_id}
      WHERE a.id = ${automationId}
    `;
    expect(new Date(afterPartialRead.next_window_start).toISOString()).toBe(
      first.context.window_end
    );
    expect(afterPartialRead.status).toBe('completed');
  });

  it('completes and retains every event link in a large multi-page window', async () => {
    // Four parameters per link used to exceed postgres.js's 65,534 limit.
    const eventCount = 16_384;
    const claimed = await claim();
    const events = await sql<{ id: number | string }>`
      INSERT INTO events (organization_id, entity_ids, origin_id, payload_type,
        payload_text, semantic_type, connector_key, occurred_at, created_at)
      SELECT ${orgId}, ${pgBigintArray([entityId])}::bigint[],
        'large-window-' || item, 'text', 'Window fixture', 'content', 'test.connector',
        ${claimed.context.window_start}::timestamptz, ${claimed.context.window_start}::timestamptz
      FROM generate_series(1, ${eventCount}::int) AS item
      RETURNING id
    `;
    const { iat: _issued, ...receipt } = await verifyWindowToken(claimed.context.window_token, ENV);
    const windowTokens: string[] = [];
    for (let start = 0; start < events.length; start += 500) {
      const ids = events.slice(start, start + 500).map((event) => Number(event.id));
      windowTokens.push(await generateWindowToken({
        ...receipt, content_ids: ids, content_count: ids.length,
      }, ENV));
    }
    const input = {
      automation_id: String(automationId), run_id: claimed.run_id,
      window_tokens: windowTokens, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.',
    };
    await expect(api.automations.completeWindow(input)).resolves.toMatchObject({
      completed_now: true, content_linked: eventCount,
    });
    await expect(api.automations.completeWindow(input)).resolves.toMatchObject({
      completed_now: false, content_linked: 0,
    });
    const links = await sql<{ event_id: number | string }>`
      SELECT event_id FROM automation_run_events
      WHERE run_id = ${claimed.run_id} AND automation_id = ${automationId}
      ORDER BY event_id
    `;
    expect(links.map((link) => Number(link.event_id))).toEqual(
      events.map((event) => Number(event.id)).sort((a, b) => a - b)
    );
    const [after] = await sql`SELECT next_window_start FROM automations WHERE id = ${automationId}`;
    expect(new Date(after.next_window_start).toISOString()).toBe(claimed.context.window_end);
  }, 30_000);

  // 300 unmatched arrivals first, then 250 matched ones a second apart. An
  // org-wide arrival count would end a bounded window inside the unmatched
  // block, handing the client none of its own rows.
  async function seedRecoveryBacklog(): Promise<Date[]> {
    const mark = dayStart(1);
    await sql`UPDATE automations SET next_window_start = ${mark.toISOString()}::timestamptz WHERE id = ${automationId}`;
    await sql`
      INSERT INTO events (organization_id, entity_ids, origin_id, payload_type,
        payload_text, semantic_type, connector_key, occurred_at, created_at)
      SELECT ${orgId}, ${pgBigintArray([entityId])}::bigint[], 'recovery-noise-' || item, 'text',
        'Unmatched arrival', 'note', 'test.connector', t, t
      FROM generate_series(1, 300) AS item,
        LATERAL (SELECT ${mark.toISOString()}::timestamptz + item * interval '1 millisecond' AS t) AS at
    `;
    const matched = await sql<{ created_at: Date }>`
      INSERT INTO events (organization_id, entity_ids, origin_id, payload_type,
        payload_text, semantic_type, connector_key, occurred_at, created_at)
      SELECT ${orgId}, ${pgBigintArray([entityId])}::bigint[], 'recovery-post-' || item, 'text',
        'Matched arrival', 'content', 'test.connector', t, t
      FROM generate_series(1, 250) AS item,
        LATERAL (SELECT ${mark.toISOString()}::timestamptz + item * interval '1 second' AS t) AS at
      RETURNING created_at
    `;
    return matched.map((row) => new Date(row.created_at)).sort((a, b) => a.getTime() - b.getTime());
  }

  async function runWindow(runId: number) {
    const [row] = await sql<{ window_end: string; window_truncated: string | null }>`
      SELECT approved_input->>'window_end' AS window_end,
             approved_input->>'window_truncated' AS window_truncated
      FROM runs WHERE id = ${runId}
    `;
    return row;
  }

  async function completeClaim(claimed: ClaimResult) {
    return api.automations.completeWindow({
      automation_id: String(automationId),
      run_id: claimed.run_id,
      window_token: claimed.context.window_token,
      extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.',
    });
  }

  it('bounds a recovering external window to its own rows and drains the backlog back to back', async () => {
    const matched = await seedRecoveryBacklog();

    // Healthy: the whole range is one window, however large.
    const healthy = await claim();
    expect((await runWindow(healthy.run_id)).window_truncated).toBeNull();
    expect(Date.parse(healthy.context.window_end)).toBeGreaterThan(matched[249].getTime());

    // The client never finishes: the lease expires and the retry is bounded
    // at the 101st matched row, and its token completes.
    await sql`UPDATE runs SET expires_at = NOW() - INTERVAL '1 second' WHERE id = ${healthy.run_id}`;
    const first = await claim();
    expect(first.context.window_start).toBe(healthy.context.window_start);
    expect(first.context.window_end).toBe(matched[100].toISOString());
    expect(await runWindow(first.run_id)).toMatchObject({
      window_end: matched[100].toISOString(),
      window_truncated: 'true',
    });
    await expect(completeClaim(first)).resolves.toMatchObject({ completed_now: true, content_linked: 100 });

    // The remainder is due now, not at the next 09:00 slot, and stays bounded.
    const [due] = await sql`SELECT next_run_at <= NOW() AS due FROM automations WHERE id = ${automationId}`;
    expect(due.due).toBe(true);
    const second = await claim();
    expect(second.context.window_start).toBe(matched[100].toISOString());
    expect(second.context.window_end).toBe(matched[200].toISOString());
    await expect(completeClaim(second)).resolves.toMatchObject({ completed_now: true, content_linked: 100 });

    // The last 50 fit: the drain ends whole and the cron cadence resumes.
    const last = await claim();
    expect((await runWindow(last.run_id)).window_truncated).toBeNull();
    expect(Date.parse(last.context.window_end)).toBeGreaterThan(matched[249].getTime());
    await expect(completeClaim(last)).resolves.toMatchObject({ completed_now: true, content_linked: 50 });
    const [settled] = await sql`SELECT next_run_at > NOW() AS later FROM automations WHERE id = ${automationId}`;
    expect(settled.later).toBe(true);
  }, 30_000);

  it('caps every external window at the schedule ceiling and drains a burst back to back', async () => {
    const matched = await seedRecoveryBacklog();
    await api.automations.update({
      automation_id: String(automationId),
      triggers: [{ kind: 'schedule', cron: '0 9 * * *', skip_if_unchanged: false, max_window_events: 40 }],
    });
    await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '1 minute' WHERE id = ${automationId}`;

    // Nothing has failed: the first claim already ends at the 41st matched row.
    const first = await claim();
    expect(first.context.window_end).toBe(matched[40].toISOString());
    expect(await runWindow(first.run_id)).toMatchObject({
      window_end: matched[40].toISOString(),
      window_truncated: 'true',
    });
    await expect(completeClaim(first)).resolves.toMatchObject({ completed_now: true, content_linked: 40 });

    // The rest is due now, and the next window is cut the same way.
    const [due] = await sql`SELECT next_run_at <= NOW() AS due FROM automations WHERE id = ${automationId}`;
    expect(due.due).toBe(true);
    const second = await claim();
    expect(second.context.window_start).toBe(matched[40].toISOString());
    expect(second.context.window_end).toBe(matched[80].toISOString());

    // An expired lease retries under the ceiling, not the wider recovery bound.
    await sql`UPDATE runs SET expires_at = NOW() - INTERVAL '1 second' WHERE id = ${second.run_id}`;
    const retried = await claim();
    expect(retried.context.window_start).toBe(matched[40].toISOString());
    expect(retried.context.window_end).toBe(matched[80].toISOString());
    await expect(completeClaim(retried)).resolves.toMatchObject({ completed_now: true, content_linked: 40 });
  }, 30_000);

  it('refuses a ceiling bound planned under an older configuration and bounds the retry', async () => {
    const matched = await seedRecoveryBacklog();
    const setCeiling = async (max_window_events: number) => {
      await api.automations.update({
        automation_id: String(automationId),
        triggers: [{ kind: 'schedule', cron: '0 9 * * *', skip_if_unchanged: false, max_window_events }],
      });
      await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '1 minute' WHERE id = ${automationId}`;
    };
    await setCeiling(40);
    const stale = await planBoundedExternalWindow(orgId, automationId);
    expect(stale).toMatchObject({ windowEnd: matched[40].toISOString(), truncated: true });
    // The ceiling drops to one row after the bound was counted.
    await setCeiling(1);
    const admit = (boundedWindow: typeof stale) =>
      createAutomationRun({
        organizationId: orgId,
        automationId,
        agentId,
        windowStart: stale!.windowStart,
        windowEnd: new Date().toISOString(),
        dispatchSource: 'scheduled',
        boundedWindow,
      });
    await expect(admit(stale)).rejects.toMatchObject({ httpStatus: 409 });
    // No plan at all is refused the same way: a ceiling never yields a whole window.
    await expect(admit(undefined)).rejects.toMatchObject({ httpStatus: 409 });
    const retried = await claim();
    expect(retried.context.window_end).toBe(matched[1].toISOString());
    await expect(completeClaim(retried)).resolves.toMatchObject({ completed_now: true, content_linked: 1 });
  }, 30_000);

  it('applies the ceiling to an Automation that reads every stored event by default', async () => {
    const matched = await seedRecoveryBacklog();
    // No authored source: the reader hands out every stored event.
    await api.automations.createVersion({
      automation_id: String(automationId),
      prompt: 'Extract signals from everything stored.',
      sources: [],
    });
    await api.automations.update({
      automation_id: String(automationId),
      triggers: [{ kind: 'schedule', cron: '0 9 * * *', skip_if_unchanged: false, max_window_events: 40 }],
    });
    await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '1 minute' WHERE id = ${automationId}`;
    const claimed = await claim({ limit: 500 });
    expect(claimed.context.sources?.content).toHaveLength(40);
    expect(Date.parse(claimed.context.window_end)).toBeLessThan(matched[0].getTime());
    expect((await runWindow(claimed.run_id)).window_truncated).toBe('true');
  }, 30_000);

  it('bounds a manual Run now that resumes a failed external window', async () => {
    const matched = await seedRecoveryBacklog();
    await failRun(dayStart(1));
    const triggered = (await api.automations.trigger({
      automation_id: String(automationId),
    })) as { run_id: number };
    expect(await runWindow(triggered.run_id)).toMatchObject({
      window_end: matched[100].toISOString(),
      window_truncated: 'true',
    });
    const claimed = await claim();
    expect(claimed.run_id).toBe(triggered.run_id);
    expect(claimed.context.window_end).toBe(matched[100].toISOString());
    await expect(completeClaim(claimed)).resolves.toMatchObject({ completed_now: true, content_linked: 100 });
  }, 30_000);

  it('bounds a recovering claim on a one-connection database pool', async () => {
    const matched = await seedRecoveryBacklog();
    const healthy = await claim();
    await sql`UPDATE runs SET expires_at = NOW() - INTERVAL '1 second' WHERE id = ${healthy.run_id}`;
    // The source read needs a connection of its own, so it must run before
    // the claim's transaction takes the only one.
    const retried = await withOneConnectionPool(() => claim());
    expect(retried.context.window_end).toBe(matched[100].toISOString());
  }, 30_000);

  it('rechecks a newest-first limited source against the shortened recovery range', async () => {
    await seedRecoveryBacklog();
    // Newest 150 first: cutting at the 101st row still selects 150 rows from
    // the shorter range, so the cut must be checked again.
    await api.automations.createVersion({
      automation_id: String(automationId),
      prompt: 'Extract signals from the newest posts.',
      sources: [
        {
          name: 'content',
          query: "SELECT id, occurred_at, payload_text FROM events WHERE semantic_type = 'content' ORDER BY occurred_at DESC, id DESC LIMIT 150",
        },
      ],
    });
    await failRun(dayStart(1));
    const triggered = (await api.automations.trigger({
      automation_id: String(automationId),
    })) as { run_id: number };
    expect((await runWindow(triggered.run_id)).window_truncated).toBe('true');
    const claimed = await claim({ limit: 500 });
    expect(claimed.run_id).toBe(triggered.run_id);
    const count = claimed.context.sources?.content.length ?? 0;
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThanOrEqual(100);
    await expect(completeClaim(claimed)).resolves.toMatchObject({ completed_now: true, content_linked: count });
  }, 30_000);

  it('requires the latest lease token alongside earlier source pages', async () => {
    const start = dayStart(1);
    for (let index = 0; index < 3; index++) {
      await createTestEvent({
        entity_id: entityId,
        organization_id: orgId,
        content: `Paged source ${index}`,
        created_at: settledArrival(),
        occurred_at: new Date(start.getTime() + (index + 1) * 3_600_000),
      });
    }

    const first = await claim({ limit: 2 });
    expect(first.context.page.has_more).toBe(true);
    const cursor = first.context.page.next_cursor;
    expect(cursor).toBeDefined();
    const second = await claim({
      run_id: first.run_id,
      limit: 2,
      before_occurred_at: cursor?.occurred_at,
      before_id: cursor?.id,
    });
    expect(second.run_id).toBe(first.run_id);
    expect(second.context.page.has_more).toBe(false);
    expect(second.lease_expires_at).not.toBe(first.lease_expires_at);

    const refreshedSecond = await claim({
      run_id: first.run_id,
      limit: 2,
      before_occurred_at: cursor?.occurred_at,
      before_id: cursor?.id,
    });
    expect(refreshedSecond.lease_expires_at).not.toBe(second.lease_expires_at);

    await expect(
      api.automations.completeWindow({
        automation_id: String(automationId),
        run_id: first.run_id,
        window_tokens: [first.context.window_token, second.context.window_token],
        extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.',
      })
    ).rejects.toThrow('window_token does not own the current Automation lease.');

    await expect(
      api.automations.completeWindow({
        automation_id: String(automationId),
        run_id: first.run_id,
        window_tokens: [first.context.window_token, refreshedSecond.context.window_token],
        extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.',
      })
    ).resolves.toMatchObject({ completed_now: true, content_linked: 3 });
  });

  it('completes when a non-pageable auxiliary source is truncated', async () => {
    for (let index = 0; index < 3; index++) {
      await createTestEntity({
        name: `Auxiliary context ${index}`,
        organization_id: orgId,
        created_by: userId,
      });
    }
    const created = (await api.automations.create({
      entity_id: entityId,
      slug: 'truncated-auxiliary-source',
      name: 'Truncated auxiliary source',
      prompt: 'Extract durable signals using {{content}} and {{context_rows}}.',
      sources: [
        {
          name: 'content',
          query:
            "SELECT id, occurred_at, payload_text FROM events WHERE semantic_type = 'content' ORDER BY occurred_at DESC, id DESC",
        },
        {
          name: 'context_rows',
          query: 'SELECT id, name FROM entities WHERE deleted_at IS NULL ORDER BY id',
          context: true,
        },
      ],
      triggers: [{ kind: 'schedule', cron: '0 9 * * *', skip_if_unchanged: false }],
      outputs: { signals: { event: 'observation' } },
    })) as { automation_id: string };

    await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '1 minute' WHERE id = ${Number(created.automation_id)}`;
    const truncated = (await api.automations.claimNextWindow({
      automation_id: created.automation_id,
      limit: 2,
    })) as ClaimResult;
    expect(truncated.context.sources_page?.context_rows).toEqual({
      returned: 2,
      limit: 2,
      has_more: true,
    });
    await expect(
      api.automations.completeWindow({
        automation_id: created.automation_id,
        run_id: truncated.run_id,
        window_token: truncated.context.window_token,
        extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.',
      })
    ).resolves.toMatchObject({ completed_now: true });

    const [afterCompletion] = await sql`
      SELECT a.next_window_start, r.status
      FROM automations a
      JOIN runs r ON r.id = ${truncated.run_id}
      WHERE a.id = ${Number(created.automation_id)}
    `;
    expect(new Date(afterCompletion.next_window_start).toISOString()).toBe(
      truncated.context.window_end
    );
    expect(afterCompletion.status).toBe('completed');
  });

  it('completes when a truncated non-event source is named content', async () => {
    for (let index = 0; index < 3; index++) {
      await createTestEntity({
        name: `Named content context ${index}`,
        organization_id: orgId,
        created_by: userId,
      });
    }
    const created = (await api.automations.create({
      entity_id: entityId,
      slug: 'named-content-context-source',
      name: 'Named content context source',
      prompt: 'Extract durable signals from {{primary}} using {{content}}.',
      sources: [
        {
          name: 'primary',
          query:
            "SELECT id, occurred_at, payload_text FROM events WHERE semantic_type = 'content' ORDER BY occurred_at DESC, id DESC",
        },
        {
          name: 'content',
          query: 'SELECT id, name FROM entities WHERE deleted_at IS NULL ORDER BY id',
          context: true,
        },
      ],
      triggers: [{ kind: 'schedule', cron: '0 9 * * *', skip_if_unchanged: false }],
      outputs: { signals: { event: 'observation' } },
    })) as { automation_id: string };

    await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '1 minute' WHERE id = ${Number(created.automation_id)}`;
    const truncated = (await api.automations.claimNextWindow({
      automation_id: created.automation_id,
      limit: 2,
    })) as ClaimResult;
    expect(truncated.context.sources_page?.content?.has_more).toBe(true);
    await expect(
      api.automations.completeWindow({
        automation_id: created.automation_id,
        run_id: truncated.run_id,
        window_token: truncated.context.window_token,
        extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.',
      })
    ).resolves.toMatchObject({ completed_now: true });
  });

  // Coverage on the arrival axis is ONE contiguous range, so there are no holes
  // to recover and no gap list to report. What replaces that machinery is the
  // rule that keeps it contiguous: a completion whose range starts AFTER the
  // mark books nothing, so it can never leave a hole behind it in the first
  // place. The same answer has to come back whatever presentation filters the
  // caller passes, since those page the window HISTORY, not the pending state.
  it('never opens a hole, and reports the same pending state under every presentation filter', async () => {
    const staleMark = dayStart(4);
    await sql`
      UPDATE automations
      SET next_window_start = ${staleMark.toISOString()}::timestamptz,
          last_completed_window_start = NULL
      WHERE id = ${automationId}
    `;

    // A completed run for a LATER range, exactly as an out-of-order backfill
    // leaves one behind.
    await sql`
      INSERT INTO runs (
        organization_id, run_type, automation_id, status, outcome,
        approved_input, action_output, run_metadata, created_at, completed_at
      ) VALUES (
        ${orgId}, 'automation', ${automationId}, 'completed', 'scoreable',
        ${sql.json({
          window_start: dayStart(2).toISOString(),
          window_end: dayStart(1).toISOString(),
        })},
        ${sql.json({ signals: [] })}, ${sql.json({ content_analyzed: 0 })},
        ${dayStart(1)}, ${dayStart(1)}
      )
    `;

    const pending = await computePendingWindow(sql, automationId);
    expect(pending.windowStart.toISOString()).toBe(staleMark.toISOString());

    type PendingDetail = {
      pending_analysis?: {
        unprocessed_content_count: number;
        next_window: { start: string; end: string } | null;
      };
    };
    const detail = (await api.automations.get({
      automation_id: String(automationId),
    })) as PendingDetail;
    expect(detail.pending_analysis?.next_window?.start).toBe(staleMark.toISOString());

    const expectedGlobalDiagnostics = {
      unprocessed_content_count: detail.pending_analysis?.unprocessed_content_count,
      next_window_start: detail.pending_analysis?.next_window?.start,
    };
    for (const presentationFilters of [
      { page: 2, page_size: 1 },
      { page_size: 1 },
      { content_since: dayStart(2).toISOString() },
      { content_until: dayStart(3).toISOString() },
      {
        content_since: dayStart(3).toISOString(),
        content_until: dayStart(1).toISOString(),
      },
    ]) {
      const filtered = (await api.automations.get({
        automation_id: String(automationId),
        ...presentationFilters,
      })) as PendingDetail;
      expect({
        unprocessed_content_count: filtered.pending_analysis?.unprocessed_content_count,
        next_window_start: filtered.pending_analysis?.next_window?.start,
      }).toEqual(expectedGlobalDiagnostics);
    }

    const claimed = await claim();
    expect(claimed.context.window_start).toBe(staleMark.toISOString());
    const [automation] = await sql`
      SELECT next_window_start FROM automations WHERE id = ${automationId}
    `;
    expect(new Date(automation.next_window_start).toISOString()).toBe(
      staleMark.toISOString()
    );
  });

  it('completes empty source windows and keeps output/reaction execution idempotent', async () => {
    await api.automations.setReactionScript({
      automation_id: String(automationId),
      reaction_script: 'export default async function reaction() { return; }',
    });
    const empty = await claim();
    expect(empty.context.content).toEqual([]);

    const completionInput = {
      automation_id: String(automationId),
      run_id: empty.run_id,
      window_token: empty.context.window_token,
      extracted_data: {
        signals: [{ content: 'One durable signal', idempotency_key: 'stable-signal' }],
      },
    };
    const first = (await api.automations.completeWindow(completionInput)) as {
      completed_now: boolean;
      reaction_task_run_id?: number;
    };
    expect(first.completed_now).toBe(true);
    const outputCountAfterFirst = await sql<{ count: number }>`
      SELECT COUNT(*)::int AS count FROM events
      WHERE organization_id = ${orgId}
        AND automation_id = ${automationId}
        AND semantic_type = 'observation'
    `;
    const reactionCountAfterFirst = await sql<{ count: number }>`
      SELECT COUNT(*)::int AS count FROM automation_reactions
      WHERE source_run_id = ${empty.run_id}
    `;

    // The reaction is a durable task now, so drive it the way the scheduler
    // would; the invariant under test is unchanged — a replayed completion must
    // not produce a second execution.
    await runAutomationReactionTask(
      { organizationId: orgId, automationId, sourceRunId: empty.run_id },
      {} as Env,
      Number(first.reaction_task_run_id)
    );
    const reactionCountAfterTask = await sql<{ count: number }>`
      SELECT COUNT(*)::int AS count FROM automation_reactions
      WHERE source_run_id = ${empty.run_id}
    `;
    expect(Number(reactionCountAfterTask[0].count)).toBe(1);

    const replay = (await api.automations.completeWindow(completionInput)) as {
      completed_now: boolean;
    };
    expect(replay.completed_now).toBe(false);
    const outputCountAfterReplay = await sql<{ count: number }>`
      SELECT COUNT(*)::int AS count FROM events
      WHERE organization_id = ${orgId}
        AND automation_id = ${automationId}
        AND semantic_type = 'observation'
    `;
    const reactionCountAfterReplay = await sql<{ count: number }>`
      SELECT COUNT(*)::int AS count FROM automation_reactions
      WHERE source_run_id = ${empty.run_id}
    `;
    expect(Number(outputCountAfterFirst[0].count)).toBe(1);
    // Zero BEFORE the task runs: completion commits the handoff, it no longer
    // executes the script inline.
    expect(Number(reactionCountAfterFirst[0].count)).toBe(0);
    expect(outputCountAfterReplay).toEqual(outputCountAfterFirst);
    // Still exactly one execution after the replay — the replay queued nothing.
    expect(Number(reactionCountAfterReplay[0].count)).toBe(1);
  });
});
