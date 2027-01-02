import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as database from '../../../db/client';
import type { DbClient } from '../../../db/client';
import type { ToolContext } from '../../../tools/registry';
import { initWorkspaceProvider } from '../../../workspace';
import { materializeDueAutomationRuns, dispatchPendingAutomationRuns, sweepStaleAutomationRuns } from '../../../automations/automation';
import { handleListDue } from '../../../tools/admin/manage_automations/list-due';
import { handleClaimNextWindow } from '../../../tools/admin/manage_automations/claim-next-window';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import { addUserToOrganization, arrivalsSettled, createAccountAccessToken, createTestAccessToken, createTestAgent, createTestEvent, createTestOAuthClient, createTestUser, seedOwnerContext, settledArrival } from '../../setup/test-fixtures';
import { mcpRequest, mcpToolsCall } from '../../setup/test-helpers';
import { createNotificationForUsers, markAsRead } from '../../../notifications/service';
import * as workspaceGrants from '../../../auth/oauth/workspace-grants';
import { TestApiClient } from '../../setup/test-mcp-client';
import type { Env } from '../../../index';
import { handleAutomationMode } from '../../../tools/get_content/automation-mode';
import { handleCompleteWindow } from '../../../tools/admin/manage_automations/complete-window';
import { createAutomationRun } from '../../../runs/queue-service';
import { handleTrigger } from '../../../tools/admin/manage_automations/trigger';
import { listDueExternalWork } from '../../../automations/external-activity';
import { type AttentionEntry, describeAttention } from '../../../mcp-attention-notice';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';

const ENV = { JWT_SECRET: 'test-jwt-secret-for-testing-only' } as Env;
const EXTERNAL = { executor: { kind: 'external' } };
// The claim mechanics below run on an empty source. `skip_if_unchanged` (the
// schedule default) would book such a window as a no-op before any claim, so
// these suites opt out; the skip itself is covered by its own tests.
const SCHEDULE = [{ kind: 'schedule', cron: '*/5 * * * *', timezone: 'UTC', skip_if_unchanged: false }];
const SKIPPING_SCHEDULE = [{ kind: 'schedule', cron: '*/5 * * * *', timezone: 'UTC', skip_if_unchanged: true }];
const CONTENT_SOURCE = [{ name: 'content', query: "SELECT id, occurred_at, payload_text FROM events WHERE semantic_type = 'content' ORDER BY occurred_at DESC, id DESC" }];

describe('external Automation activity', () => {
  let sql: DbClient;
  let api: TestApiClient;
  let ctx: ToolContext;
  let agentId: string;
  let orgSlug: string;

  beforeAll(async () => { await initWorkspaceProvider(); });
  beforeEach(async () => {
    await cleanupTestDatabase();
    const seeded = await seedOwnerContext();
    ctx = seeded.ctx;
    orgSlug = seeded.org.slug;
    sql = getTestDb() as unknown as DbClient;
    agentId = (await createTestAgent({ organizationId: ctx.organizationId!, ownerUserId: seeded.user.id })).agentId;
    api = await TestApiClient.for({ organizationId: seeded.org.id, userId: seeded.user.id, memberRole: 'owner' });
  });

  async function createExternal(overrides: Record<string, unknown> = {}) {
    const created = await api.automations.create({
      slug: 'synthetic-external-attention', name: 'Synthetic external attention',
      prompt: 'Review the window and complete it.',
      triggers: SCHEDULE,
      sources: [{ name: 'content', query: 'SELECT id, occurred_at FROM events WHERE FALSE ORDER BY occurred_at DESC, id DESC' }],
      outputs: { signals: { event: 'observation' } },
      ...overrides,
      managed_agent_id: agentId, execution_config: null,
    } as never) as { automation_id: string };
    const config = Object.hasOwn(overrides, 'execution_config') ? overrides.execution_config : EXTERNAL;
    const owner = Object.hasOwn(overrides, 'managed_agent_id') ? overrides.managed_agent_id : agentId;
    await sql`UPDATE automations SET execution_config = ${config == null ? null : sql.json(config)}, managed_agent_id = ${owner as string | null} WHERE id = ${Number(created.automation_id)}`;
    await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '1 minute', next_window_start = NOW() - INTERVAL '1 hour' WHERE id = ${Number(created.automation_id)}`;
    return created.automation_id;
  }

  async function work(caller = ctx) {
    return (await handleListDue({ action: 'list_due', limit: 5 } as never, caller)).due;
  }

  it('runs an unassigned schedule through external claims without an executor setting', async () => {
    const created = await api.automations.create({
      slug: 'unassigned-schedule', name: 'Unassigned schedule',
      prompt: 'Review the window and complete it.', triggers: SCHEDULE,
      execution_config: { model: 'external-client-model' },
      outputs: { signals: { event: 'observation' } },
    } as never) as { automation_id: string };
    const id = created.automation_id;
    await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '1 minute',
      next_window_start = NOW() - INTERVAL '1 hour' WHERE id = ${Number(id)}`;
    expect(await materializeDueAutomationRuns(ENV, sql, Number(id)))
      .toMatchObject({ runsCreated: 0, unrunnable: 0 });
    expect((await work())[0]).toMatchObject({ automation_id: Number(id), state: 'due' });
    const claim = await api.automations.claimNextWindow({ automation_id: id });
    expect((await dispatchPendingAutomationRuns({ db: sql })).claimed).toBe(0);
    await api.automations.completeWindow({ automation_id: id, run_id: claim.run_id,
      window_token: claim.context.window_token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.' });
    expect(await work()).toEqual([]);
    await expect(api.automations.claimNextWindow({ automation_id: id })).rejects.toThrow(/not due/);
  });

  it('rejects inert model configuration writes while preserving installed values on ordinary updates', async () => {
    const id = await createExternal();
    await sql`UPDATE automations SET model_config = '{"model":"legacy"}'::jsonb WHERE id = ${Number(id)}`;
    await expect(api.automations.create({ slug: 'inert-config', prompt: 'Review.', model_config: {} } as never))
      .rejects.toThrow(/model_config is retired/);
    await expect(api.automations.update({ automation_id: id, model_config: null } as never))
      .rejects.toThrow(/model_config is retired/);
    await api.automations.update({ automation_id: id, tags: ['updated'] });
    const listed = await api.automations.list({}) as { automations: Array<Record<string, unknown>> };
    expect(listed.automations.find(a => a.automation_id === id)?.model_config).toEqual({ model: 'legacy' });
  });

  it.each(['external', 'device'])('validates stored provider refs when moving %s analysis to hosted execution', async (lane) => {
    let deviceId: string | null = null;
    if (lane === 'device') {
      const [device] = await sql`INSERT INTO device_workers (user_id, worker_id, platform, capabilities, organization_id)
        VALUES (${ctx.userId}, 'synthetic-model-transition', 'headless', '{}'::jsonb, ${ctx.organizationId}) RETURNING id`;
      deviceId = String(device.id);
    }
    const created = await api.automations.create({ slug: 'provider-transition', prompt: 'Review.',
      device_worker_id: deviceId, execution_config: { model: 'synthetic-unregistered/model' } });
    await expect(api.automations.update({ automation_id: created.automation_id,
      managed_agent_id: agentId, device_worker_id: null })).rejects.toThrow(/cannot route/);
    const [unchanged] = await sql`SELECT managed_agent_id, device_worker_id FROM automations WHERE id = ${Number(created.automation_id)}`;
    expect(unchanged).toMatchObject({ managed_agent_id: null, device_worker_id: deviceId });
    await api.automations.update({ automation_id: created.automation_id,
      managed_agent_id: agentId, device_worker_id: null, execution_config: null });
  });

  it.each(['claim', 'sweep'])('counts an abandoned scheduled external lease once through %s recovery', async (recovery) => {
    const id = await createExternal({ execution_config: null, managed_agent_id: null });
    const claim = await api.automations.claimNextWindow({ automation_id: id });
    await sql`UPDATE automations SET consecutive_scheduled_failures = 4 WHERE id = ${Number(id)}`;
    await sql`UPDATE runs SET expires_at = NOW() - INTERVAL '1 second' WHERE id = ${claim.run_id}`;
    if (recovery === 'claim') {
      await expect(api.automations.claimNextWindow({ automation_id: id })).rejects.toThrow(/paused|not due/);
    } else {
      await sweepStaleAutomationRuns(sql);
    }
    await sweepStaleAutomationRuns(sql);
    const [state] = await sql`SELECT consecutive_scheduled_failures, schedule_auto_paused_at,
      next_run_at, next_window_start FROM automations WHERE id = ${Number(id)}`;
    expect(state.consecutive_scheduled_failures).toBe(5);
    expect(state.schedule_auto_paused_at).not.toBeNull();
    expect(state.next_run_at).toBeNull();
    expect(new Date(state.next_window_start).toISOString()).toBe(claim.context.window_start);
    expect(await work()).toEqual([]);
  });

  // An OAuth/PAT client (the incident's caller), not a person in a web session.
  function delegated(): ToolContext {
    return { ...ctx, clientId: 'pat_synthetic-external-client', tokenType: 'pat' };
  }

  async function abandonManualClaim(id: string, caller: ToolContext) {
    const run = await handleTrigger({ action: 'trigger', automation_id: id } as never, ENV, caller);
    const claim = await handleClaimNextWindow({ action: 'claim_next_window', automation_id: id } as never, ENV, caller);
    expect(claim.run_id).toBe(run.run_id);
    await sql`UPDATE runs SET expires_at = NOW() - INTERVAL '1 second' WHERE id = ${run.run_id}`;
    await sweepStaleAutomationRuns(sql);
  }

  async function pauseState(id: string) {
    const [state] = await sql`SELECT consecutive_scheduled_failures, schedule_auto_paused_at, next_run_at
      FROM automations WHERE id = ${Number(id)}`;
    return state;
  }

  it('auto-pauses an external Automation that a client keeps triggering and abandoning', async () => {
    const id = await createExternal({ execution_config: null, managed_agent_id: null });
    for (let attempt = 1; attempt <= 5; attempt++) await abandonManualClaim(id, delegated());
    const state = await pauseState(id);
    expect(state.consecutive_scheduled_failures).toBe(5);
    expect(state.schedule_auto_paused_at).not.toBeNull();
    expect(state.next_run_at).toBeNull();

    // Paused: no due work, not even for a run that is already queued.
    await createAutomationRun({ organizationId: ctx.organizationId!, automationId: Number(id),
      windowStart: new Date(Date.now() - 60_000).toISOString(), windowEnd: new Date().toISOString(),
      dispatchSource: 'manual' }, sql);
    expect(await work()).toEqual([]);
    await expect(handleClaimNextWindow({ action: 'claim_next_window', automation_id: id } as never, ENV, delegated()))
      .rejects.toMatchObject({ httpStatus: 409, message: expect.stringMatching(/auto-paused/) });
    await expect(handleTrigger({ action: 'trigger', automation_id: id } as never, ENV, delegated()))
      .rejects.toMatchObject({ httpStatus: 409, message: expect.stringMatching(/auto-paused/) });
    expect((await pauseState(id)).schedule_auto_paused_at).not.toBeNull();

    // A person's Run now lifts the pause and restarts the schedule.
    await handleTrigger({ action: 'trigger', automation_id: id } as never, ENV, ctx);
    const resumed = await pauseState(id);
    expect(resumed.consecutive_scheduled_failures).toBe(0);
    expect(resumed.schedule_auto_paused_at).toBeNull();
    expect(resumed.next_run_at).not.toBeNull();
    expect((await work()).map((item) => item.automation_id)).toEqual([Number(id)]);
  });

  it.each(['running', 'claimed'])('auto-pauses an unscheduled external Automation when a %s lease expires', async (status) => {
    const id = await createExternal({ execution_config: null, managed_agent_id: null, triggers: [] });
    await sql`UPDATE automations SET consecutive_scheduled_failures = 4 WHERE id = ${Number(id)}`;
    const run = await handleTrigger({ action: 'trigger', automation_id: id } as never, ENV, delegated());
    await handleClaimNextWindow({ action: 'claim_next_window', automation_id: id } as never, ENV, delegated());
    await sql`UPDATE runs SET status = ${status}, expires_at = NOW() - INTERVAL '1 second' WHERE id = ${run.run_id}`;
    await sweepStaleAutomationRuns(sql);
    const state = await pauseState(id);
    expect(state.consecutive_scheduled_failures).toBe(5);
    expect(state.schedule_auto_paused_at).not.toBeNull();
  });

  it('counts a claimed external window whose source read fails', async () => {
    const id = await createExternal({ execution_config: null, managed_agent_id: null,
      sources: [{ name: 'broken', query: 'SELECT id, 1 / (id - id) AS value FROM events' }] });
    await createTestEvent({ organization_id: ctx.organizationId!, content: 'Source execution must fail', created_at: settledArrival() });
    await sql`UPDATE automations SET consecutive_scheduled_failures = 4 WHERE id = ${Number(id)}`;
    await expect(api.automations.claimNextWindow({ automation_id: id })).rejects.toThrow();
    const [run] = await sql`SELECT status FROM runs WHERE automation_id = ${Number(id)}`;
    expect(run.status).toBe('failed');
    expect((await pauseState(id)).schedule_auto_paused_at).not.toBeNull();
  });

  it.each(['missing', 'malformed'])('fails and counts every claim whose pinned version is %s until it pauses', async (damage) => {
    const id = await createExternal({ execution_config: null, managed_agent_id: null, triggers: [] });
    for (let attempt = 1; attempt <= 5; attempt++) {
      const run = await handleTrigger({ action: 'trigger', automation_id: id } as never, ENV, delegated());
      if (damage === 'missing') {
        await sql`UPDATE runs SET approved_input = jsonb_set(approved_input, '{version_id}', '999999999'::jsonb)
          WHERE id = ${run.run_id}`;
      } else {
        await sql`UPDATE automation_versions SET skills = '{"not":"an array"}'::jsonb
          WHERE id = (SELECT (approved_input->>'version_id')::bigint FROM runs WHERE id = ${run.run_id})`;
      }
      await expect(handleClaimNextWindow({ action: 'claim_next_window', automation_id: id } as never, ENV, delegated()))
        .rejects.toMatchObject({ httpStatus: 409, code: 'PRECONDITION_FAILED', details: { run_id: run.run_id } });
      const [failed] = await sql`SELECT status, error_message FROM runs WHERE id = ${run.run_id}`;
      expect(failed.status).toBe('failed');
      expect(failed.error_message).toMatch(/pinned version/);
      expect((await pauseState(id)).consecutive_scheduled_failures).toBe(attempt);
    }
    expect((await pauseState(id)).schedule_auto_paused_at).not.toBeNull();
    expect(await work(delegated())).toEqual([]);
  });

  it('does not let an external caller take pending native work after the live assignment is cleared', async () => {
    const id = await createExternal({ execution_config: null, triggers: [] });
    const [automation] = await sql`SELECT next_window_start FROM automations WHERE id = ${Number(id)}`;
    const run = await createAutomationRun({ organizationId: ctx.organizationId!, automationId: Number(id),
      agentId, dispatchSource: 'manual', windowStart: new Date(automation.next_window_start).toISOString(),
      windowEnd: new Date(Date.now() - 60_000).toISOString() }, sql);
    await api.automations.update({ automation_id: id, managed_agent_id: null });
    expect(await work()).toEqual([]);
    await expect(api.automations.claimNextWindow({ automation_id: id })).rejects.toThrow(/assigned/);
    const [state] = await sql`SELECT status, claimed_by FROM runs WHERE id = ${run.runId}`;
    expect(state).toMatchObject({ status: 'pending', claimed_by: null });
  });

  it('keeps an unassigned pending run external after assigning a managed agent', async () => {
    const id = await createExternal({ execution_config: null, managed_agent_id: null, triggers: [] });
    const run = await api.automations.trigger({ automation_id: id });
    await api.automations.update({ automation_id: id, managed_agent_id: agentId });
    expect((await work())[0]).toMatchObject({ run_id: run.run_id, state: 'due' });
    expect((await dispatchPendingAutomationRuns({ db: sql, runIds: [run.run_id] })).claimed).toBe(0);
    const claim = await api.automations.claimNextWindow({ automation_id: id });
    expect(claim.run_id).toBe(run.run_id);
    await api.automations.completeWindow({ automation_id: id, run_id: claim.run_id,
      window_token: claim.context.window_token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.' });
  });

  it('advertises scheduled external work without starting the owning managed agent, and completion clears due work', async () => {
    const id = await createExternal();
    const materialized = await materializeDueAutomationRuns(ENV, sql, Number(id));
    expect(materialized).toMatchObject({ runsCreated: 0, unrunnable: 0 });
    expect((await dispatchPendingAutomationRuns({ db: sql })).claimed).toBe(0);
    const items = await work();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ automation_id: Number(id), state: 'due', next_action: {
      method: 'automations.claimNextWindow', input: { automation_id: id },
    } });
    const claim = await api.automations.claimNextWindow({ automation_id: id });
    const own = await work();
    expect(own[0]).toMatchObject({ state: 'claimed_by_you', run_id: claim.run_id, next_action: {
      method: 'automations.claimNextWindow', input: { automation_id: id, run_id: claim.run_id },
    } });
    expect(await work({ ...ctx, clientId: 'synthetic-other-client' })).toEqual([]);
    await api.automations.completeWindow({ automation_id: id, run_id: claim.run_id,
      window_token: claim.context.window_token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.' });
    expect(await work()).toEqual([]);
    const [state] = await sql`SELECT next_run_at > NOW() AS future, next_window_start FROM automations WHERE id = ${Number(id)}`;
    expect(state.future).toBe(true);
    expect(new Date(state.next_window_start).toISOString()).toBe(claim.context.window_end);
  });

  it('books a due window with nothing new as a no-op instead of handing it to the client', async () => {
    const id = await createExternal({ triggers: SKIPPING_SCHEDULE });
    expect(await work()).toHaveLength(1);
    const receipt = await api.automations.claimNextWindow({ automation_id: id });
    const runs = await sql`SELECT id, status, claimed_by, run_metadata, approved_input FROM runs WHERE automation_id = ${Number(id)}`;
    expect(runs).toHaveLength(1);
    expect(receipt).toEqual({
      action: 'claim_next_window', automation_id: id, status: 'completed', run_id: Number(runs[0].id),
      skipped_unchanged: true, window_start: runs[0].approved_input.window_start, window_end: runs[0].approved_input.window_end,
    });
    expect(runs[0]).toMatchObject({ status: 'completed', claimed_by: null });
    expect(runs[0].run_metadata).toMatchObject({ skipped_unchanged: true, content_analyzed: 0 });
    expect(typeof runs[0].approved_input.source_fingerprint).toBe('string');
    const [state] = await sql`SELECT next_run_at > NOW() AS future, next_window_start, last_completed_window_start FROM automations WHERE id = ${Number(id)}`;
    expect(state.future).toBe(true);
    expect(new Date(state.next_window_start).toISOString()).toBe(runs[0].approved_input.window_end);
    expect(new Date(state.last_completed_window_start).toISOString()).toBe(runs[0].approved_input.window_start);
    expect(await work()).toEqual([]);
  });

  it('serializes concurrent empty-window claims without handing either client a no-op run', async () => {
    const id = await createExternal({ triggers: SKIPPING_SCHEDULE });
    const committed = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    // Pause right after the skip commits, where another replica's claim lands:
    // it must find the schedule advanced, not a pending no-op to adopt.
    const observed = new Proxy(sql, {
      get(target, key) {
        // Forward both begin forms: `begin(fn)` and `begin('read only', fn)`.
        if (key === 'begin') return async (...args: Parameters<DbClient['begin']>) => {
          const result = await (target.begin as (...a: unknown[]) => Promise<unknown>)(...args);
          if (result && typeof result === 'object' && 'skipped' in result && result.skipped) {
            committed.resolve();
            await resume.promise;
          }
          return result;
        };
        return Reflect.get(target, key);
      },
    });
    const spy = vi.spyOn(database, 'getDb').mockReturnValue(observed);
    const first = handleClaimNextWindow({ action: 'claim_next_window', automation_id: id }, ENV, ctx);
    let results: PromiseSettledResult<unknown>[];
    try {
      await committed.promise;
      const second = await Promise.allSettled([
        handleClaimNextWindow({ action: 'claim_next_window', automation_id: id }, ENV, { ...ctx, clientId: 'synthetic-other-client' }),
      ]);
      resume.resolve();
      results = [...await Promise.allSettled([first]), ...second];
    } finally {
      resume.resolve();
      spy.mockRestore();
    }
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected']);
    expect(results[0]).toMatchObject({ value: { status: 'completed', skipped_unchanged: true } });
    const runs = await sql`SELECT status, run_metadata FROM runs WHERE automation_id = ${Number(id)}`;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'completed', run_metadata: { skipped_unchanged: true } });
    expect(await work()).toEqual([]);
  });

  it('hands out a window with new content, records its fingerprint, and skips the quiet window after it', async () => {
    const id = await createExternal({ triggers: SKIPPING_SCHEDULE, sources: CONTENT_SOURCE });
    await createTestEvent({ organization_id: ctx.organizationId!, content: 'Arrival inside the due window', created_at: settledArrival() });
    const claim = await api.automations.claimNextWindow({ automation_id: id });
    const [claimed] = await sql`SELECT status, approved_input FROM runs WHERE id = ${claim.run_id}`;
    expect(claimed.status).toBe('running');
    expect(typeof claimed.approved_input.source_fingerprint).toBe('string');
    await api.automations.completeWindow({ automation_id: id, run_id: claim.run_id,
      window_token: claim.context.window_token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.' });
    await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '1 minute' WHERE id = ${Number(id)}`;
    await expect(api.automations.claimNextWindow({ automation_id: id })).resolves.toMatchObject({ status: 'completed', skipped_unchanged: true });
    const [counts] = await sql`SELECT COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE run_metadata->>'skipped_unchanged' = 'true')::int AS skipped
      FROM runs WHERE automation_id = ${Number(id)}`;
    expect(counts).toEqual({ total: 2, skipped: 1 });
  });

  it('treats a changed timestamp in a context source as new, so a clock-driven window is not skipped', async () => {
    // A context source carrying only the run time is how an Automation asks to
    // run on every tick. Timestamps reach the fingerprint as Date values.
    const id = await createExternal({ triggers: SKIPPING_SCHEDULE,
      sources: [{ name: 'run_context', query: 'SELECT CURRENT_TIMESTAMP AS observed_at', context: true }] });
    const first = await api.automations.claimNextWindow({ automation_id: id });
    expect(first).toMatchObject({ status: 'claimed' });
    await api.automations.completeWindow({ automation_id: id, run_id: first.run_id,
      window_token: first.context.window_token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.' });
    await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '1 minute' WHERE id = ${Number(id)}`;
    const second = await api.automations.claimNextWindow({ automation_id: id });
    expect(second).not.toMatchObject({ skipped_unchanged: true });
    expect(second.run_id).not.toBe(first.run_id);
  });

  it('claims a late-arriving old event after a skipped window without losing arrival progress', async () => {
    const id = await createExternal({ triggers: SKIPPING_SCHEDULE, sources: CONTENT_SOURCE });
    await expect(api.automations.claimNextWindow({ automation_id: id })).resolves.toMatchObject({ status: 'completed' });
    const [skipped] = await sql`SELECT approved_input FROM runs WHERE automation_id = ${Number(id)}`;
    await createTestEvent({ organization_id: ctx.organizationId!, content: 'Late source item', occurred_at: new Date('2000-01-01T00:00:00Z') });
    await arrivalsSettled();
    await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '1 minute' WHERE id = ${Number(id)}`;
    const claim = await api.automations.claimNextWindow({ automation_id: id });
    expect(claim.context.window_start).toBe(skipped.approved_input.window_end);
    expect(JSON.stringify(claim.context)).toContain('Late source item');
    await api.automations.completeWindow({ automation_id: id, run_id: claim.run_id,
      window_token: claim.context.window_token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.' });
    const [state] = await sql`SELECT next_window_start FROM automations WHERE id = ${Number(id)}`;
    expect(new Date(state.next_window_start).toISOString()).toBe(claim.context.window_end);
  });

  it('leaves a failed source inspection due with no run or checkpoint advance', async () => {
    const id = await createExternal({ triggers: SKIPPING_SCHEDULE, sources: [{ name: 'broken', query: 'SELECT id, 1 / (id - id) AS value FROM events' }] });
    await createTestEvent({ organization_id: ctx.organizationId!, content: 'Source execution must fail', created_at: settledArrival() });
    const [before] = await sql`SELECT next_window_start, next_run_at FROM automations WHERE id = ${Number(id)}`;
    await expect(api.automations.claimNextWindow({ automation_id: id })).rejects.toThrow();
    const [after] = await sql`SELECT next_window_start, next_run_at FROM automations WHERE id = ${Number(id)}`;
    expect(after).toEqual(before);
    expect(await sql`SELECT id FROM runs WHERE automation_id = ${Number(id)}`).toHaveLength(0);
    expect(await work()).toHaveLength(1);
  });

  it('allows an external schedule without a managed executor and returns nothing before it is due', async () => {
    const id = await createExternal({ managed_agent_id: null });
    expect(await work()).toHaveLength(1);
    await sql`UPDATE automations SET next_run_at = NOW() + INTERVAL '1 hour' WHERE id = ${Number(id)}`;
    expect(await work()).toEqual([]);
    await expect(api.automations.claimNextWindow({ automation_id: id })).rejects.toThrow(/not due/);
  });

  it('isolates workspaces and excludes hosted schedules', async () => {
    const id = await createExternal();
    const other = await seedOwnerContext({ orgName: 'Synthetic other workspace' });
    expect(await work(other.ctx)).toEqual([]);
    await sql`UPDATE automations SET execution_config = NULL WHERE id = ${Number(id)}`;
    expect(await work()).toEqual([]);
  });

  it('offers an expired claim again, with the old completion still fenced', async () => {
    const id = await createExternal();
    const claim = await api.automations.claimNextWindow({ automation_id: id });
    await sql`UPDATE runs SET expires_at = NOW() - INTERVAL '1 second' WHERE id = ${claim.run_id}`;
    expect((await work({ ...ctx, clientId: 'synthetic-next-client' }))[0]).toMatchObject({ state: 'due' });
    const next = await handleClaimNextWindow({ action: 'claim_next_window', automation_id: id } as never, ENV,
      { ...ctx, clientId: 'synthetic-next-client' });
    expect(next.context.window_start).toBe(claim.context.window_start);
    await expect(api.automations.completeWindow({ automation_id: id, run_id: claim.run_id,
      window_token: claim.context.window_token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.' })).rejects.toThrow();
  });

  it.each([
    { agent_kind: 'codex' },
    { device_worker_id: '99999999-8888-7777-6666-555555555555' },
    { execution_config: { ...EXTERNAL, model: 'auto' } },
    { triggers: [{ kind: 'event', source: 'workspace', event_types: ['connection.deleted'] }] },
  ])('rejects incompatible external settings %j', async (overrides) => {
    await expect(api.automations.create({ slug: 'retired-write', name: 'Retired write', managed_agent_id: agentId, prompt: 'Review.', execution_config: EXTERNAL, ...overrides } as never)).rejects.toThrow();
  });

  it('lists due work to a read-only client despite newer completed history, without creating a run', async () => {
    const id = await createExternal();
    await sql`INSERT INTO runs (organization_id, run_type, automation_id, status, created_at)
      SELECT ${ctx.organizationId!}, 'automation', ${Number(id)}, 'completed', NOW()
      FROM generate_series(1, 70)`;
    const reader = await TestApiClient.for({ organizationId: ctx.organizationId!, userId: ctx.userId!,
      memberRole: 'owner', scopes: ['mcp:read'] });
    const result = await reader.automations.listDue({ limit: 1 });
    expect(result.due).toEqual([expect.objectContaining({ automation_id: Number(id), state: 'due' })]);
    const [counts] = await sql`SELECT COUNT(*)::int AS count FROM runs WHERE automation_id = ${Number(id)}`;
    expect(counts.count).toBe(70);
  });

  type McpSession = { token: string; orgSlug?: string; agentId?: string };
  async function mcpSession(userId: string, options: { orgSlug?: string | null; agentId?: string; readOnly?: boolean } = {}) {
    const oauth = await createTestOAuthClient();
    // An account session has no default workspace, only grants.
    const issueToken = options.orgSlug === null ? createAccountAccessToken : createTestAccessToken;
    const { token } = await issueToken(userId, ctx.organizationId!, oauth.client_id,
      { scope: options.readOnly ? 'mcp:read' : 'mcp:read mcp:write mcp:admin' });
    return {
      token,
      ...(options.orgSlug !== null && { orgSlug: options.orgSlug ?? orgSlug }),
      ...(options.agentId && { agentId: options.agentId }),
    } satisfies McpSession;
  }
  /** The text of a tool result, which is a single block: some hosts hand their model only one. */
  function resultText(response: { result: { content: Array<{ type: string; text?: string }> } }): string {
    const texts = response.result.content.filter((block) => block.type === 'text').map((block) => block.text);
    expect(texts).toHaveLength(1);
    return texts[0]!;
  }
  // Neither passive surface should embed executable method calls.
  const methodCall = /\b\w+(?:\.\w+)+\s*\(/;
  /**
   * What a tool call says is waiting in the test workspace. Clients read either
   * structured results or text content, so both must say it, and the
   * structured result must still match the output schema the tool advertises.
   * In text it is a line after the result, inside the result's own block.
   */
  async function attention(session: McpSession, call: { name: string; arguments: Record<string, unknown> } =
    { name: 'query_sql', arguments: { sql: 'SELECT 1 AS one' } }): Promise<AttentionEntry | null> {
    const response = await mcpRequest('tools/call', call, session);
    expect(response.result.isError).not.toBe(true);
    const structured = response.result.structuredContent as { attention?: AttentionEntry[] };
    const listed = await mcpRequest('tools/list', {}, session);
    const advertised = listed.result.tools.find((tool: { name: string }) => tool.name === call.name).outputSchema;
    const validate = addFormats(new Ajv({ strict: false })).compile(advertised);
    expect(validate(structured), JSON.stringify(validate.errors)).toBe(true);
    const entry = structured.attention?.find((item) => item.workspace === orgSlug) ?? null;
    const lines = resultText(response).split('\n');
    const at = lines.findIndex((line) => line.startsWith(`Lobu (${orgSlug}):`));
    expect(at < 0 ? null : lines[at]).toBe(entry && describeAttention(entry));
    if (entry) {
      expect(at).toBeGreaterThan(0);
      expect(lines[at]).not.toMatch(methodCall);
    }
    return entry;
  }
  const waiting = (automations_due: number, unread_notifications: number) =>
    ({ workspace: orgSlug, automations_due, unread_notifications });

  it('gives a text-only MCP client the fields manage_automations returns', async () => {
    const id = await createExternal();
    const session = await mcpSession(ctx.userId!);
    for (const [args, key] of [[{ action: 'list' }, 'automations'], [{ action: 'list_due' }, 'due']] as const) {
      const response = await mcpRequest('tools/call', { name: 'manage_automations', arguments: args }, session);
      expect(response.result.isError).not.toBe(true);
      const text = resultText(response);
      const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
      expect(json[key]).toEqual([expect.objectContaining({ name: expect.any(String) })]);
      expect(String(json[key][0].automation_id)).toBe(id);
    }
  });

  it('tells a direct MCP client what is waiting, once per interval per session', async () => {
    // Each fresh session checks right away; a session that just checked waits.
    const fresh = () => mcpSession(ctx.userId!);
    const owner = await fresh();
    // Every advertised output schema declares it, including each variant of a
    // union, so a client validating structured results never rejects it.
    const variants = (schema: any): any[] =>
      schema.anyOf || schema.oneOf ? (schema.anyOf ?? schema.oneOf).flatMap(variants) : [schema];
    const { tools } = (await mcpRequest('tools/list', {}, owner)).result;
    const objectVariants = tools.flatMap((tool: { outputSchema?: unknown }) =>
      tool.outputSchema ? variants(tool.outputSchema) : []).filter((schema: any) => schema.properties);
    expect(objectVariants.length).toBeGreaterThan(0);
    for (const schema of objectVariants) {
      expect(schema.properties.attention?.type).toBe('array');
      expect(JSON.stringify(schema.properties.attention)).not.toMatch(methodCall);
    }
    expect(await attention(owner)).toBeNull();

    const first = await createExternal();
    expect(await attention(owner)).toBeNull();
    expect(await attention(await fresh())).toEqual(waiting(1, 0));
    // The rows and the notice reach a host that keeps one text block.
    const rows = await mcpRequest('tools/call',
      { name: 'query_sql', arguments: { sql: `SELECT 'synthetic-row' AS marker` } }, await fresh());
    expect(resultText(rows)).toContain('synthetic-row');
    expect(resultText(rows)).toContain(describeAttention(waiting(1, 0)));
    expect(rows.result.structuredContent.attention).toEqual([waiting(1, 0)]);

    const { eventId } = await createNotificationForUsers([ctx.userId!], {
      organizationId: ctx.organizationId!, type: 'generic', title: 'Synthetic attention notice' });
    // Raw-JSON callers are internal machine clients and never carry it.
    const raw = await mcpToolsCall('query_sql', { sql: 'SELECT 1 AS one' }, await fresh());
    expect(JSON.stringify(raw)).not.toContain('Lobu (');
    expect(JSON.stringify(raw)).not.toContain('attention');
    expect(await attention(await fresh())).toEqual(waiting(1, 1));

    // Reading the notification and completing the window clear it.
    expect(await markAsRead(ctx.organizationId!, ctx.userId!, eventId!)).toBe(true);
    const claim = await api.automations.claimNextWindow({ automation_id: first });
    await api.automations.completeWindow({ automation_id: first, run_id: claim.run_id,
      window_token: claim.context.window_token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.' });
    expect(await attention(await fresh())).toBeNull();

    // A member cannot claim or complete external work, so it is never told of
    // any; their own unread notifications still are.
    await sql`UPDATE automations SET next_run_at = NOW() WHERE id = ${Number(first)}`;
    const member = await createTestUser({ name: 'Synthetic attention member' });
    await addUserToOrganization(member.id, ctx.organizationId!, 'member');
    expect(await attention(await mcpSession(member.id))).toBeNull();
    await createNotificationForUsers([member.id], {
      organizationId: ctx.organizationId!, type: 'generic', title: 'Synthetic member notice' });
    expect(await attention(await mcpSession(member.id))).toEqual(waiting(0, 1));
  });

  it('tells a bare account session about the workspaces its call reached', async () => {
    const id = await createExternal();
    const account = await mcpSession(ctx.userId!, { orgSlug: null });
    // Nothing named a workspace, so there is nothing to say yet.
    expect(await attention(account, { name: 'search_sdk', arguments: { query: 'automations' } })).toBeNull();
    expect(await attention(account, { name: 'query_sql', arguments: { sql: 'SELECT 1 AS one', workspace: orgSlug } }))
      .toEqual(waiting(1, 0));
    const { eventId } = await createNotificationForUsers([ctx.userId!], {
      organizationId: ctx.organizationId!, type: 'generic', title: 'Synthetic account notice' });
    expect(await attention(await mcpSession(ctx.userId!, { orgSlug: null }), { name: 'query_sdk', arguments: {
      script: `export default async (_ctx, client) => (await client.org(${JSON.stringify(orgSlug)})).query('SELECT 1 AS one')` } }))
      .toEqual(waiting(1, 1));

    // A requested summary can resolve both counts without a write grant.
    const reader = await mcpSession(ctx.userId!, { orgSlug: null, readOnly: true });
    const read = await mcpRequest('tools/call', { name: 'query_sdk', arguments: {
      title: 'Waiting items',
      script: `export default async (_ctx, client) => {
        const w = await client.org(${JSON.stringify(orgSlug)});
        const inbox = await w.notifications.list({ unread_only: true });
        const work = await w.automations.listDue();
        return {
          unread: inbox.notifications.map(n => Number(n.id)),
          pending: work.due.filter(a => a.state === 'due').map(a => a.automation_id)
        };
      }`,
    } }, reader);
    expect(read.result.structuredContent.return_value).toEqual({ unread: [Number(eventId)], pending: [Number(id)] });
    expect(await attention(await mcpSession(ctx.userId!))).toEqual(waiting(1, 1));
  });

  it('says nothing about a workspace the caller left during the call', async () => {
    const member = await createTestUser({ name: 'Synthetic departing member' });
    await addUserToOrganization(member.id, ctx.organizationId!, 'member');
    await createNotificationForUsers([member.id], {
      organizationId: ctx.organizationId!, type: 'generic', title: 'Synthetic departing notice' });
    const account = await mcpSession(member.id, { orgSlug: null });
    await mcpRequest('tools/list', {}, account);
    // The script acts in the workspace, then loses the membership at its
    // account-level organizations.list step, before the call's attention read.
    const listGrant = workspaceGrants.listLiveGrantedMemberWorkspaces;
    const leave = vi.spyOn(workspaceGrants, 'listLiveGrantedMemberWorkspaces').mockImplementation(async (args) => {
      await sql`DELETE FROM "member" WHERE "organizationId" = ${ctx.organizationId!} AND "userId" = ${member.id}`;
      return listGrant(args);
    });
    try {
      const response = await mcpRequest('tools/call', { name: 'query_sdk', arguments: { script: `export default async (_ctx, client) => {
        await (await client.org(${JSON.stringify(orgSlug)})).query('SELECT 1 AS one');
        await client.organizations.list();
        return 'done';
      }` } }, account);
      expect(response.result.structuredContent.return_value).toBe('done');
      expect(response.result.structuredContent.attention ?? []).toEqual([]);
    } finally { leave.mockRestore(); }
  });

  it("counts only the due work a client's agent binding can claim", async () => {
    const other = (await createTestAgent({ organizationId: ctx.organizationId!, ownerUserId: ctx.userId! })).agentId;
    await createExternal();
    await createExternal({ slug: 'synthetic-other-agent-work', name: 'Synthetic other agent work', managed_agent_id: other });
    expect(await attention(await mcpSession(ctx.userId!))).toEqual(waiting(2, 0));
    expect(await attention(await mcpSession(ctx.userId!, { agentId }))).toEqual(waiting(1, 0));
  });

  it('leaves claimed work out before the notice limit applies', async () => {
    const claimed = await createExternal();
    const due = await createExternal({ slug: 'synthetic-unclaimed-work', name: 'Synthetic unclaimed work' });
    await handleClaimNextWindow({ action: 'claim_next_window', automation_id: claimed } as never, ENV, ctx);
    // Claimed work sorts first, so a limit applied after leaving it out would
    // return nothing.
    expect(await listDueExternalWork(ctx, { limit: 1, excludeOwnClaims: true }))
      .toEqual([expect.objectContaining({ id: Number(due), run_id: null })]);
  });

  it('offers external work only to callers who can claim and complete it', async () => {
    const member = await createTestUser({ name: 'Synthetic member' });
    const admin = await createTestUser({ name: 'Synthetic admin' });
    await addUserToOrganization(member.id, ctx.organizationId!, 'member');
    await addUserToOrganization(admin.id, ctx.organizationId!, 'admin');
    const mine = await createExternal({ slug: 'synthetic-member-work', name: 'Synthetic member work' });
    const theirs = await createExternal({ slug: 'synthetic-owner-work', name: 'Synthetic owner work' });
    await sql`UPDATE automations SET created_by = ${member.id} WHERE id = ${Number(mine)}`;
    await sql`UPDATE automations SET created_by = ${ctx.userId!} WHERE id = ${Number(theirs)}`;
    const memberApi = await TestApiClient.for({ organizationId: ctx.organizationId!, userId: member.id, memberRole: 'member' });
    const adminApi = await TestApiClient.for({ organizationId: ctx.organizationId!, userId: admin.id, memberRole: 'admin' });
    const ids = async (client: TestApiClient) => (await client.automations.listDue()).due.map((item) => item.automation_id).sort();

    // A member cannot write the workspace, so even an Automation they created
    // (as an admin since demoted) is not work they can claim or complete.
    expect(await ids(memberApi)).toEqual([]);
    await expect(memberApi.automations.claimNextWindow({ automation_id: mine })).rejects.toMatchObject({ httpStatus: 403 });
    expect(await sql`SELECT id FROM runs WHERE automation_id = ${Number(mine)}`).toEqual([]);

    expect(await ids(adminApi)).toEqual([Number(mine), Number(theirs)].sort());
    const claim = await adminApi.automations.claimNextWindow({ automation_id: mine });
    expect(claim.status).toBe('claimed');
    expect((await adminApi.automations.listDue()).due).toEqual(expect.arrayContaining([expect.objectContaining({
      automation_id: Number(mine), state: 'claimed_by_you', run_id: claim.run_id })]));
    await adminApi.automations.completeWindow({ automation_id: mine, run_id: claim.run_id,
      window_token: claim.context.window_token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.' });
    expect(await ids(adminApi)).toEqual([Number(theirs)]);
  });

  it.each([true, false])('keeps manual external handoff out of hosted dispatch and completes it (owner=%s)', async (hasOwner) => {
    const id = await createExternal({ triggers: [], managed_agent_id: hasOwner ? agentId : null });
    const result = await api.automations.trigger({ automation_id: id });
    expect(result.execution.lane).toBe('external_client');
    expect((await dispatchPendingAutomationRuns({ db: sql, runIds: [result.run_id] })).claimed).toBe(0);
    expect((await work())[0]).toMatchObject({ run_id: result.run_id, state: 'due' });
    const [snapshot] = await sql`SELECT approved_input FROM runs WHERE id = ${result.run_id}`;
    expect(snapshot.approved_input.agent_id ?? null).toBe(hasOwner ? agentId : null);
    const content = await handleAutomationMode({ automation_id: Number(id), run_id: result.run_id }, ENV, sql, { ...ctx, organizationId: ctx.organizationId!, userId: ctx.userId ?? null });
    await handleCompleteWindow({ action: 'complete_window', automation_id: id, run_id: result.run_id,
      window_token: content.window_token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.' } as never, ENV, ctx);
    expect(await work()).toEqual([]);
  });

  it('keeps a frozen external claim resumable after live config changes to hosted', async () => {
    const id = await createExternal();
    const claim = await api.automations.claimNextWindow({ automation_id: id });
    await api.automations.update({ automation_id: id, execution_config: null });
    expect((await work())[0]).toMatchObject({ state: 'claimed_by_you', run_id: claim.run_id });
    const continued = await api.automations.claimNextWindow({ automation_id: id, run_id: claim.run_id });
    await api.automations.completeWindow({ automation_id: id, run_id: claim.run_id,
      window_token: continued.context.window_token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.' });
    expect(await work()).toEqual([]);
  });

  it('does not advertise an existing hosted snapshot after live config changes to external', async () => {
    const id = await createExternal({ execution_config: null });
    const run = await createAutomationRun({ organizationId: ctx.organizationId!, automationId: Number(id),
      agentId, dispatchSource: 'manual', windowStart: new Date(Date.now() - 3600_000).toISOString(),
      windowEnd: new Date(Date.now() - 60_000).toISOString() }, sql);
    await sql`UPDATE automations SET execution_config = ${sql.json(EXTERNAL)} WHERE id = ${Number(id)}`;
    expect(await work()).toEqual([]);
    const [snapshot] = await sql`SELECT approved_input FROM runs WHERE id = ${run.runId}`;
    expect(snapshot.approved_input.executor).toBeUndefined();
  });

  it.each([EXTERNAL, null])('uses the frozen owner for pending work after reassignment (config=%j)', async (executionConfig) => {
    const id = await createExternal({ triggers: [] });
    const run = await api.automations.trigger({ automation_id: id });
    const replacement = await createTestAgent({ organizationId: ctx.organizationId!, ownerUserId: ctx.userId! });
    await api.automations.update({ automation_id: id, managed_agent_id: replacement.agentId,
      ...(executionConfig === null ? { execution_config: null } : {}) } as never);
    const original = { ...ctx, agentId };
    const other = { ...ctx, agentId: replacement.agentId };
    expect((await work(original))[0]).toMatchObject({ run_id: run.run_id, state: 'due' });
    expect(await work(other)).toEqual([]);
    await expect(handleClaimNextWindow({ action: 'claim_next_window', automation_id: id } as never,
      ENV, other)).rejects.toThrow(/another agent/);
    const claim = await handleClaimNextWindow({ action: 'claim_next_window', automation_id: id } as never,
      ENV, original);
    expect(claim.run_id).toBe(run.run_id);
    await handleCompleteWindow({ action: 'complete_window', automation_id: id, run_id: claim.run_id,
      window_token: claim.context.window_token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.' } as never, ENV, original);
    expect(await work(original)).toEqual([]);
  });

  it('keeps a pending ownerless snapshot open after assigning a live owner', async () => {
    const id = await createExternal({ triggers: [], managed_agent_id: null });
    const run = await api.automations.trigger({ automation_id: id });
    await api.automations.update({ automation_id: id, managed_agent_id: agentId });
    const other = { ...ctx, agentId: 'synthetic-other-agent' };
    expect((await work(other))[0]).toMatchObject({ run_id: run.run_id, state: 'due' });
    const claim = await handleClaimNextWindow({ action: 'claim_next_window', automation_id: id } as never,
      ENV, other);
    expect(claim.run_id).toBe(run.run_id);
  });

  it('does not let another agent bypass the owner check through direct completion', async () => {
    const id = await createExternal({ triggers: [] });
    const run = await api.automations.trigger({ automation_id: id });
    const other = { ...ctx, organizationId: ctx.organizationId!, userId: ctx.userId ?? null,
      agentId: 'synthetic-other-agent' };
    const content = await handleAutomationMode({ automation_id: Number(id), run_id: run.run_id }, ENV, sql, other);
    await expect(handleCompleteWindow({ action: 'complete_window', automation_id: id, run_id: run.run_id,
      window_token: content.window_token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.' } as never, ENV, other)).rejects.toThrow(/another agent/);
    const [state] = await sql`SELECT status FROM runs WHERE id = ${run.run_id}`;
    expect(state.status).toBe('pending');
  });

  it('validates updates and versioned trigger changes against the external executor', async () => {
    const id = await createExternal();
    const triggers = [{ kind: 'event', source: 'workspace', event_types: ['connection.deleted'] }];
    await expect(api.automations.update({ automation_id: id, agent_kind: 'codex' })).rejects.toThrow(/external/);
    await expect(api.automations.createVersion({ automation_id: id, triggers } as never)).rejects.toThrow(/external/);
    const [row] = await sql`SELECT execution_config, triggers FROM automations WHERE id = ${Number(id)}`;
    expect(row.execution_config).toEqual(EXTERNAL);
    expect(row.triggers[0].kind).toBe('schedule');
  });

  it('uses authenticated identity, not the agent display filter, for claims', async () => {
    const id = await createExternal();
    const other = { ...ctx, agentId: 'synthetic-other-agent' };
    expect(await work(other)).toEqual([]);
    await expect(handleClaimNextWindow({ action: 'claim_next_window', automation_id: id } as never, ENV, other)).rejects.toThrow(/another agent/);
  });

  it('records authenticated client provenance instead of caller-supplied client_id or run_metadata.client_id', async () => {
    const id = await createExternal();
    const authenticated = { ...ctx, clientId: 'synthetic-authenticated-client' };
    const claim = await handleClaimNextWindow({ action: 'claim_next_window', automation_id: id } as never, ENV, authenticated);
    await handleCompleteWindow({ action: 'complete_window', automation_id: id, run_id: claim.run_id,
      window_token: claim.context.window_token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.',
      client_id: 'synthetic-spoofed-client',
      run_metadata: { client_id: 'synthetic-smuggled-client' } } as never, ENV, authenticated);
    const [row] = await sql`SELECT run_metadata FROM runs WHERE id = ${claim.run_id}`;
    expect(row.run_metadata.client_id).toBe('synthetic-authenticated-client');

    // Without a clientId or explicit client_id, run_metadata.client_id must not smuggle provenance.
    const id2 = await createExternal({ slug: 'synthetic-external-provenance-2' });
    const sessionOnly = { ...ctx, clientId: null };
    const claim2 = await handleClaimNextWindow({ action: 'claim_next_window', automation_id: id2 } as never, ENV, sessionOnly);
    await handleCompleteWindow({ action: 'complete_window', automation_id: id2, run_id: claim2.run_id,
      window_token: claim2.context.window_token, extracted_data: { signals: [] }, note: 'Read the whole window; it held nothing to report.',
      run_metadata: { client_id: 'synthetic-smuggled-client' } } as never, ENV, sessionOnly);
    const [row2] = await sql`SELECT run_metadata FROM runs WHERE id = ${claim2.run_id}`;
    expect(row2.run_metadata?.client_id).toBeUndefined();
  });
});
