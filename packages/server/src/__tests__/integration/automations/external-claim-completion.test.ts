import {
  type AutomationClaimNextWindowResult,
  ManageAutomationsSchema,
} from '@lobu/core/contracts/tools/manage-automations';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DbClient } from '../../../db/client';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import { createTestEntity, createTestEvent, seedOwnerContext, settledArrival } from '../../setup/test-fixtures';
import { TestApiClient } from '../../setup/test-mcp-client';
import type { Env } from '../../../index';
import type { ToolContext } from '../../../tools/registry';
import { handleClaimNextWindow } from '../../../tools/admin/manage_automations/claim-next-window';
import { handleCompleteWindow } from '../../../tools/admin/manage_automations/complete-window';
import { handleReleaseWindow } from '../../../tools/admin/manage_automations/release-window';
import { handleListDue } from '../../../tools/admin/manage_automations/list-due';
import { sweepStaleAutomationRuns } from '../../../automations/automation';
import { createAutomationEventRun } from '../../../runs/queue-service';
import { asReadTimeout } from '../../../utils/bounded-read';

const NOTE = 'Read the whole window; it held nothing to report.';
const ENV = { JWT_SECRET: 'test-jwt-secret-for-testing-only' } as Env;

/**
 * `claim_next_window` writes the run's claim owner and `complete_window`
 * re-derives it to fence the completion, so the two encodings only ever meet on
 * an Automation with NO managed agent and NO device worker that is claimed and
 * then completed by the same external caller. The other claim-then-complete
 * suites seed `managed_agent_id`, which skips the fence; the agentless suites
 * open their runs with `trigger`, where `complete_window` mints the claim
 * itself and therefore agrees with whatever it wrote. Only this shape compares
 * them.
 */
describe('external MCP claim then completion', () => {
  let sql: DbClient;
  let orgId: string;
  let userId: string;
  let entityId: number;
  let automationId: number;
  let api: TestApiClient;
  let ownerCtx: ToolContext;

  beforeAll(async () => {
    await initWorkspaceProvider();
  });

  beforeEach(async () => {
    await cleanupTestDatabase();
    const seeded = await seedOwnerContext();
    ownerCtx = seeded.ctx as ToolContext;
    sql = getTestDb() as unknown as DbClient;
    orgId = seeded.org.id;
    userId = seeded.user.id;
    const entity = await createTestEntity({
      name: 'External claim subject',
      organization_id: orgId,
      created_by: userId,
    });
    entityId = entity.id;
    api = await TestApiClient.for({ organizationId: orgId, userId, memberRole: 'owner' });
    const created = (await api.automations.create({
      entity_id: entityId,
      slug: 'external-claim',
      name: 'External claim',
      prompt: 'Extract durable signals from each arrival window.',
      sources: [
        {
          name: 'content',
          query:
            "SELECT id, occurred_at, payload_text FROM events WHERE semantic_type = 'content' ORDER BY occurred_at DESC, id DESC",
        },
      ],
      outputs: { signals: { event: 'observation' } },
      // Manual-only (no triggers), so no executor is required and both
      // `managed_agent_id` and `device_worker_id` stay null — the shape an
      // external MCP client claims and completes itself.
    })) as { automation_id: string };
    automationId = Number(created.automation_id);
  });

  it('completes a window the same caller claimed', async () => {
    await createTestEvent({
      entity_id: entityId,
      organization_id: orgId,
      content: 'Arrival inside the claimed window',
      created_at: settledArrival(),
    });

    const claimed = (await api.automations.claimNextWindow({
      automation_id: String(automationId),
    })) as AutomationClaimNextWindowResult;

    const [run] = await sql<{ claimed_by: string | null }>`
      SELECT claimed_by FROM runs WHERE id = ${claimed.run_id}
    `;
    // claim_next_window records the caller as `external:{...}`.
    expect(String(run.claimed_by)).toMatch(/^external:/);

    const completed = (await api.automations.completeWindow({
      automation_id: String(automationId),
      run_id: claimed.run_id,
      window_token: claimed.context.window_token,
      extracted_data: { signals: [] }, note: NOTE,
    })) as { run_id: number; completed_now: boolean };

    expect(completed).toMatchObject({ run_id: claimed.run_id, completed_now: true });

    const [after] = await sql<{
      next_window_start: string | Date;
      last_completed_window_start: string | Date | null;
    }>`
      SELECT next_window_start, last_completed_window_start
      FROM automations WHERE id = ${automationId}
    `;
    expect(new Date(after.next_window_start).toISOString()).toBe(claimed.context.window_end);
    expect(new Date(after.last_completed_window_start as string).toISOString()).toBe(
      claimed.context.window_start
    );

    // The completion must leave the claim owner byte-identical to the one the
    // claim wrote — a re-encoding that merely happened to pass the fence would
    // still strand the next caller.
    const [finished] = await sql<{ status: string; claimed_by: string | null }>`
      SELECT status, claimed_by FROM runs WHERE id = ${claimed.run_id}
    `;
    expect(finished).toMatchObject({ status: 'completed', claimed_by: run.claimed_by });
  });

  it('fails a claim whose source Postgres stopped with a timeout naming that source', async () => {
    const created = (await api.automations.create({
      entity_id: entityId,
      slug: 'external-claim-slow-source',
      name: 'External claim slow source',
      prompt: 'Extract durable signals from each arrival window.',
      sources: [
        {
          name: 'content',
          // Runs past the 5s source cap, so Postgres stops it with 57014.
          query:
            "SELECT id, occurred_at, payload_text FROM events WHERE semantic_type = 'content' AND (SELECT count(*) FROM generate_series(1, 2000000000)) > 0",
        },
      ],
      outputs: { signals: { event: 'observation' } },
    })) as { automation_id: string };
    const generic = asReadTimeout(
      Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })
    ) as Error;

    const failure = await api.automations
      .claimNextWindow({ automation_id: created.automation_id })
      .then(() => null, (error: unknown) => error as Error & { code?: string });
    // The claimant cannot narrow the Automation's declared query, so the
    // advice names that source instead of the caller's request.
    expect(failure).toMatchObject({ code: 'UPSTREAM_TIMEOUT', message: expect.stringContaining("data source 'content'") });
    expect(failure?.message).not.toBe(generic.message);
    const [failed] = await sql`SELECT status, error_message FROM runs WHERE automation_id = ${Number(created.automation_id)}`;
    expect(failed).toMatchObject({ status: 'failed', error_message: expect.stringContaining(failure!.message) });
  }, 30_000);

  it('completes a claim opened under a DIFFERENT MCP session', async () => {
    // ChatGPT opens a new MCP session per tool call, so the session that claims
    // a window is never the session that completes it. An owner encoding that
    // included `mcp_session_id` made the pairing structurally impossible.
    // The window is empty, and its completion must still advance the arrival mark.
    const claimSession: ToolContext = { ...ownerCtx, mcpSessionId: 'session-claim' };
    const completeSession: ToolContext = { ...ownerCtx, mcpSessionId: 'session-complete' };

    const claimed = await handleClaimNextWindow(
      { action: 'claim_next_window', automation_id: String(automationId) } as never,
      ENV,
      claimSession
    );

    const completed = (await handleCompleteWindow(
      {
        action: 'complete_window',
        automation_id: String(automationId),
        run_id: claimed.run_id,
        window_token: claimed.context.window_token,
        extracted_data: { signals: [] }, note: NOTE,
      } as never,
      ENV,
      completeSession
    )) as { run_id: number; completed_now: boolean };

    expect(completed).toMatchObject({ run_id: claimed.run_id, completed_now: true });

    const [after] = await sql<{ next_window_start: string | Date }>`
      SELECT next_window_start FROM automations WHERE id = ${automationId}
    `;
    expect(new Date(after.next_window_start).toISOString()).toBe(claimed.context.window_end);
  });

  it.each([
    { label: 'normal', skills: [{ name: 'frozen', content: 'Frozen instructions.' }], readable: true },
    { label: 'empty', skills: [], readable: true },
    { label: 'maximum name', skills: [{ name: 'x'.repeat(128), content: 'Frozen instructions.' }], readable: true },
    { label: 'dot', skills: [{ name: '.', content: 'Frozen instructions.' }], readable: false },
    { label: 'parent', skills: [{ name: '..', content: 'Frozen instructions.' }], readable: false },
    { label: 'long name', skills: [{ name: 'x'.repeat(129), content: 'Frozen instructions.' }], readable: false },
    { label: 'maximum UTF-8 bytes', skills: [{ name: 'utf8-a', content: 'é'.repeat(32_768) }, { name: 'utf8-b', content: 'é'.repeat(32_768) }], readable: true },
    { label: 'maximum count and bytes', skills: Array.from({ length: 16 }, (_, i) => ({ name: `pin-${i}`, content: 'x'.repeat(8_192) })), readable: true },
    { label: 'excess UTF-8 bytes', skills: [{ name: 'utf8-a', content: 'é'.repeat(32_768) }, { name: 'utf8-b', content: 'é'.repeat(32_769) }], readable: false },
    { label: 'excess count', skills: Array.from({ length: 17 }, (_, i) => ({ name: `pin-${i}`, content: 'Frozen instructions.' })), readable: false },
    { label: 'legacy oversized body', skills: [{ name: 'oversized', content: 'x'.repeat(64_001) }], readable: false },
    { label: 'legacy excess count', skills: Array.from({ length: 65 }, (_, i) => ({ name: `pin-${i}`, content: 'Frozen instructions.' })), readable: false },
    { label: 'duplicate names', skills: [{ name: 'same', content: 'First.' }, { name: 'same', content: 'Second.' }], readable: false },
  ])('delivers readable frozen pins or fails the external claim: $label', async ({ label, skills, readable }) => {
    await sql`
      UPDATE automation_versions
      SET skills = ${sql.json(skills)}
      WHERE id = (SELECT current_version_id FROM automations WHERE id = ${automationId})
    `;
    const [pinned] = await sql<{ current_version_id: string | number }>`
      SELECT current_version_id FROM automations WHERE id = ${automationId}
    `;

    if (!readable) {
      await expect(api.automations.claimNextWindow({ automation_id: String(automationId) }))
        .rejects.toMatchObject({ httpStatus: 409 });
      const [failed] = await sql`SELECT status, error_message FROM runs WHERE automation_id = ${automationId}`;
      expect(failed).toMatchObject({ status: 'failed', error_message: expect.stringContaining('malformed pinned skills') });
      if (label === 'legacy oversized body') {
        await api.automations.createVersion({
          automation_id: String(automationId), prompt: 'Repaired instructions.', skills: [],
        });
        const repaired = await api.automations.claimNextWindow({ automation_id: String(automationId) });
        expect(repaired.context.instructions).toMatchObject({ prompt: 'Repaired instructions.', skills: [] });
        await api.automations.completeWindow({
          automation_id: String(automationId), run_id: repaired.run_id,
          window_token: repaired.context.window_token, extracted_data: { signals: [] }, note: NOTE,
        });
        const [original] = await sql`SELECT skills FROM automation_versions WHERE id = ${pinned.current_version_id}`;
        expect(original.skills).toEqual(skills);
      }
      return;
    }
    const claimed = await api.automations.claimNextWindow({
      automation_id: String(automationId), lease_seconds: 1800,
    });
    expect(claimed.context.instructions).toEqual({
      version_id: Number(pinned.current_version_id),
      prompt: 'Extract durable signals from each arrival window.',
      skills,
    });

    // A mid-run edit moves the Automation to a new version; the leased run
    // stays pinned to the one it was claimed with.
    await api.automations.createVersion({
      automation_id: String(automationId),
      prompt: 'A rewritten prompt the running window must not see.',
    });
    const [edited] = await sql<{ current_version_id: string | number }>`
      SELECT current_version_id FROM automations WHERE id = ${automationId}
    `;
    expect(Number(edited.current_version_id)).not.toBe(Number(pinned.current_version_id));

    const renewed = await api.automations.claimNextWindow({
      automation_id: String(automationId), run_id: claimed.run_id, lease_seconds: 1800,
    });
    expect(renewed.context.instructions).toEqual(claimed.context.instructions);
    expect(renewed.context.window_guidance).toBe(claimed.context.window_guidance);
  });

  it('sends how to finish with the work, naming only arguments the calls accept', async () => {
    const triggered = await api.automations.trigger({ automation_id: String(automationId) });
    const claimed = await api.automations.claimNextWindow({ automation_id: String(automationId) });
    const texts = [claimed.context.window_guidance, triggered.execution.next_action.guidance] as string[];
    for (const text of texts) {
      const named = [...text.matchAll(/(?:automations\.(\w+)|or )\(\{ ([^}]+) \}\)/g)];
      expect(named.map(([, method]) => method)).toEqual(expect.arrayContaining(['completeWindow', 'releaseWindow']));
      for (const [, , args] of named) {
        for (const arg of args.split(', ')) expect(ManageAutomationsSchema.properties).toHaveProperty(arg);
      }
    }
    // A run its caller never leased has nothing to renew.
    expect(texts[1]).not.toContain('claimNextWindow');
  });

  it('keeps a paginated external claim completable until its explicit lease expires', async () => {
    for (const content of ['First arrival', 'Second arrival']) {
      await createTestEvent({
        entity_id: entityId, organization_id: orgId, content, created_at: settledArrival(),
      });
    }
    const first = await api.automations.claimNextWindow({
      automation_id: String(automationId), limit: 1, lease_seconds: 1800,
    });
    expect(first.context.page.has_more).toBe(true);
    expect(first.context.instructions?.prompt).toBe('Extract durable signals from each arrival window.');
    const cursor = first.context.page.next_cursor!;
    const second = await api.automations.claimNextWindow({
      automation_id: String(automationId), run_id: first.run_id,
      before_occurred_at: cursor.occurred_at, before_id: cursor.id,
      limit: 1, lease_seconds: 1800,
    });
    expect(second.context.page.has_more).toBe(false);
    // Instructions belong to the window, not each page: continuations omit them.
    expect(second.context).not.toHaveProperty('instructions');
    expect(second.context).not.toHaveProperty('window_guidance');
    // The continuation advances the heartbeat past the claim. A processor can
    // then legitimately spend more than three minutes investigating this window.
    await sql`
      UPDATE runs SET claimed_at = NOW() - INTERVAL '10 minutes',
        last_heartbeat_at = NOW() - INTERVAL '4 minutes'
      WHERE id = ${first.run_id}
    `;
    expect((await sweepStaleAutomationRuns(sql)).timedOut).toBe(0);
    const completed = await api.automations.completeWindow({
      automation_id: String(automationId), run_id: first.run_id,
      window_tokens: [first.context.window_token, second.context.window_token],
      extracted_data: { signals: [] }, note: NOTE,
    });
    expect(completed.completed_now).toBe(true);
    const [after] = await sql`SELECT next_window_start FROM automations WHERE id = ${automationId}`;
    expect(new Date(after.next_window_start).toISOString()).toBe(first.context.window_end);
  });

  it('keeps a live external lease beyond the coarse claim-age backstop', async () => {
    const claimed = await api.automations.claimNextWindow({
      automation_id: String(automationId), lease_seconds: 1800,
    });
    await sql`
      UPDATE runs SET claimed_at = NOW() - INTERVAL '3 hours',
        last_heartbeat_at = NOW() - INTERVAL '3 hours'
      WHERE id = ${claimed.run_id}
    `;
    expect((await sweepStaleAutomationRuns(sql)).timedOut).toBe(0);
    const completed = await api.automations.completeWindow({
      automation_id: String(automationId), run_id: claimed.run_id,
      window_token: claimed.context.window_token, extracted_data: { signals: [] }, note: NOTE,
    });
    expect(completed.completed_now).toBe(true);
  });

  it.each([false, true])('expires a lease exactly once, preserving the mark and fencing old completion (continued=%s)', async (continued) => {
    const claimed = await api.automations.claimNextWindow({
      automation_id: String(automationId), lease_seconds: 1800,
    });
    if (continued) {
      await api.automations.claimNextWindow({
        automation_id: String(automationId), run_id: claimed.run_id,
        lease_seconds: 1800,
      });
    }
    await sql`UPDATE runs SET expires_at = NOW() - INTERVAL '1 second' WHERE id = ${claimed.run_id}`;
    const swept = await Promise.all([sweepStaleAutomationRuns(sql), sweepStaleAutomationRuns(sql)]);
    expect(swept[0].timedOut + swept[1].timedOut).toBe(1);
    const [expired] = await sql`SELECT status, error_message FROM runs WHERE id = ${claimed.run_id}`;
    expect(expired).toMatchObject({ status: 'timeout', error_message: 'External Automation window lease expired' });
    const [mark] = await sql`SELECT next_window_start FROM automations WHERE id = ${automationId}`;
    expect(new Date(mark.next_window_start).toISOString()).toBe(claimed.context.window_start);

    const retry = await api.automations.claimNextWindow({ automation_id: String(automationId) });
    expect(retry.run_id).not.toBe(claimed.run_id);
    expect(retry.context.window_start).toBe(claimed.context.window_start);
    await expect(api.automations.completeWindow({
      automation_id: String(automationId), run_id: claimed.run_id,
      window_token: claimed.context.window_token, extracted_data: { signals: [] }, note: NOTE,
    })).rejects.toThrow(/already claimed by another executor/);
    const completed = await api.automations.completeWindow({
      automation_id: String(automationId), run_id: retry.run_id,
      window_token: retry.context.window_token, extracted_data: { signals: [] }, note: NOTE,
    });
    expect(completed.completed_now).toBe(true);
  });

  // Provider wording on purpose: the client's own words must not be read back as a platform error code.
  const REASON = 'GitHub answered every read with "rate limit exceeded", so no report was checked.';

  /** A second assistant of the same person: another OAuth client, another claim owner. */
  function assistant(clientId: string): ToolContext {
    return { ...ownerCtx, clientId, tokenType: 'oauth' } as ToolContext;
  }

  async function createScheduled(overrides: Record<string, unknown> = {}): Promise<string> {
    const created = (await api.automations.create({
      slug: 'external-scheduled',
      name: 'External scheduled',
      prompt: 'Report what arrived.',
      triggers: [{ kind: 'schedule', cron: '*/5 * * * *', timezone: 'UTC', skip_if_unchanged: false }],
      ...overrides,
    } as never)) as { automation_id: string };
    await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '1 minute',
      next_window_start = NOW() - INTERVAL '1 hour' WHERE id = ${Number(created.automation_id)}`;
    return created.automation_id;
  }

  const claimAs = (id: string, ctx: ToolContext, args: Record<string, unknown> = {}) =>
    handleClaimNextWindow({ action: 'claim_next_window', automation_id: id, ...args } as never, ENV, ctx);
  const releaseAs = (
    id: string,
    claim: { run_id: number; context: { window_token: string } },
    ctx: ToolContext,
    reason: unknown = REASON
  ) =>
    handleReleaseWindow(
      { action: 'release_window', automation_id: id, run_id: claim.run_id,
        window_token: claim.context.window_token, reason } as never,
      ENV,
      ctx
    );
  const dueIds = async (ctx: ToolContext) =>
    (await handleListDue({ action: 'list_due', limit: 20 } as never, ctx)).due.map((item) => String(item.automation_id));

  it.each([
    { label: 'an empty object', data: {} },
    { label: 'only empty lists', data: { reports: [], skipped: [] } },
    { label: 'nested empty values', data: { report: { items: [{}], text: '  ', next: null } } },
  ])('refuses $label without a note and keeps the claim for a retry', async ({ data }) => {
    const id = await createScheduled();
    const claim = await api.automations.claimNextWindow({ automation_id: id });
    const submit = (extra: Record<string, unknown> = {}) => api.automations.completeWindow({
      automation_id: id, run_id: claim.run_id, window_token: claim.context.window_token,
      extracted_data: data, ...extra,
    } as never);

    await expect(submit()).rejects.toMatchObject({
      httpStatus: 400, message: expect.stringMatching(/`note`.*releaseWindow/s),
    });
    await expect(submit({ note: 'nothing' })).rejects.toMatchObject({ httpStatus: 400 });
    await expect(submit({ note: 'x'.repeat(1001) })).rejects.toMatchObject({ httpStatus: 400 });
    // Free-form metadata is not the note, even under the stored key.
    await expect(submit({ run_metadata: { completion_note: REASON } })).rejects.toMatchObject({ httpStatus: 400 });
    const [held] = await sql`SELECT status FROM runs WHERE id = ${claim.run_id}`;
    expect(held.status).toBe('running');

    const note = 'Read all 12 new posts; none of them were bug reports.';
    expect(await submit({ note: `  ${note} ` })).toMatchObject({ completed_now: true });
    const [done] = await sql`SELECT status, run_metadata FROM runs WHERE id = ${claim.run_id}`;
    expect(done).toMatchObject({ status: 'completed', run_metadata: { completion_note: note } });
    // A replay of a completed run stays an idempotent receipt.
    expect(await submit()).toMatchObject({ completed_now: false });
  });

  it.each([{ checked: 0 }, { ok: false }, { reports: [], summary: 'Nothing new.' }])(
    'accepts a result with content and no note: %j',
    async (data) => {
      const id = await createScheduled();
      const claim = await api.automations.claimNextWindow({ automation_id: id });
      expect(await api.automations.completeWindow({
        automation_id: id, run_id: claim.run_id, window_token: claim.context.window_token, extracted_data: data,
      })).toMatchObject({ completed_now: true });
    }
  );

  it('releases a window it could not do: failed with the reason, still due, and nothing booked', async () => {
    const id = await createScheduled();
    const [first, second] = [assistant('assistant-a'), assistant('assistant-b')];
    const claim = await claimAs(id, first);

    const released = await releaseAs(id, claim, first);
    expect(released).toEqual({ action: 'release_window', automation_id: id, run_id: claim.run_id, status: 'released' });

    const [run] = await sql`SELECT status, outcome, error_message, action_output FROM runs WHERE id = ${claim.run_id}`;
    expect(run).toMatchObject({ status: 'failed', outcome: 'infra_error', error_message: expect.stringContaining(REASON), action_output: null });
    const [state] = await sql`SELECT next_window_start, next_run_at <= NOW() AS due, consecutive_scheduled_failures
      FROM automations WHERE id = ${Number(id)}`;
    expect(new Date(state.next_window_start).toISOString()).toBe(claim.context.window_start);
    expect(state).toMatchObject({ due: true, consecutive_scheduled_failures: 1 });
    const listed = (await api.automations.get({ automation_id: id })) as { automation: Record<string, unknown> };
    expect(listed.automation).toMatchObject({ health: 'degraded', automation_run_error_code: null,
      health_reasons: [expect.stringContaining(REASON)] });

    // Repeating the release is a receipt, not a second failure.
    expect(await releaseAs(id, claim, first)).toEqual(released);
    const [repeated] = await sql`SELECT consecutive_scheduled_failures FROM automations WHERE id = ${Number(id)}`;
    expect(repeated.consecutive_scheduled_failures).toBe(1);

    // The assistant that gave it up waits out its own lease; another takes it now.
    expect(await dueIds(first)).not.toContain(id);
    await expect(claimAs(id, first)).rejects.toMatchObject({ httpStatus: 409, message: expect.stringMatching(/released/) });
    expect(await dueIds(second)).toContain(id);
    const taken = await claimAs(id, second);
    expect(taken.context.window_start).toBe(claim.context.window_start);
    await expect(handleCompleteWindow({ action: 'complete_window', automation_id: id, run_id: claim.run_id,
      window_token: claim.context.window_token, extracted_data: { summary: 'late' } } as never, ENV, first))
      .rejects.toMatchObject({ httpStatus: 409 });
  });

  it('lets the releasing assistant claim again once its original lease has passed', async () => {
    const id = await createScheduled();
    const first = assistant('assistant-a');
    const claim = await claimAs(id, first);
    await releaseAs(id, claim, first);
    await sql`UPDATE runs SET expires_at = NOW() - INTERVAL '1 second' WHERE id = ${claim.run_id}`;
    expect(await dueIds(first)).toContain(id);
    expect((await claimAs(id, first)).run_id).not.toBe(claim.run_id);
  });

  it('pauses the Automation on the fifth failure in a row, like an expired lease', async () => {
    const id = await createScheduled();
    await sql`UPDATE automations SET consecutive_scheduled_failures = 4 WHERE id = ${Number(id)}`;
    const first = assistant('assistant-a');
    await releaseAs(id, await claimAs(id, first), first);
    const [state] = await sql`SELECT consecutive_scheduled_failures, schedule_auto_paused_at FROM automations WHERE id = ${Number(id)}`;
    expect(state.consecutive_scheduled_failures).toBe(5);
    expect(state.schedule_auto_paused_at).not.toBeNull();
  });

  it.each([
    { label: 'has no schedule', overrides: { triggers: [] } },
    { label: 'is not due yet on its schedule', overrides: {} },
  ])('hands a run started by hand to another assistant when the Automation $label', async ({ overrides }) => {
    const id = await createScheduled(overrides);
    await sql`UPDATE automations SET next_run_at = CASE WHEN schedule IS NULL THEN NULL ELSE NOW() + INTERVAL '1 day' END
      WHERE id = ${Number(id)}`;
    const [first, second] = [assistant('assistant-a'), assistant('assistant-b')];
    await api.automations.trigger({ automation_id: id });
    const claim = await claimAs(id, first);
    await releaseAs(id, claim, first);
    await releaseAs(id, claim, first);

    const [run] = await sql`SELECT status FROM runs WHERE id = ${claim.run_id}`;
    expect(run.status).toBe('failed');
    expect(await dueIds(first)).not.toContain(id);
    await expect(claimAs(id, first)).rejects.toMatchObject({ httpStatus: 409, message: expect.stringMatching(/released/) });
    expect(await dueIds(second)).toContain(id);
    const taken = await claimAs(id, second);
    expect(taken.run_id).not.toBe(claim.run_id);
    expect(taken.context.window_start).toBe(claim.context.window_start);
    await handleCompleteWindow({ action: 'complete_window', automation_id: id, run_id: taken.run_id,
      window_token: taken.context.window_token, extracted_data: { summary: 'Done by the second assistant.' } } as never, ENV, second);
    expect(await dueIds(second)).not.toContain(id);
  });

  it('lets a person run released work again at once', async () => {
    const id = await createScheduled({ triggers: [] });
    const first = assistant('assistant-a');
    await api.automations.trigger({ automation_id: id });
    await releaseAs(id, await claimAs(id, first), first);
    expect(await dueIds(first)).not.toContain(id);
    await api.automations.trigger({ automation_id: id });
    expect(await dueIds(first)).toContain(id);
    await claimAs(id, first);
  });

  it('does not queue released work again once the Automation is paused', async () => {
    const id = await createScheduled({ triggers: [] });
    await sql`UPDATE automations SET consecutive_scheduled_failures = 4 WHERE id = ${Number(id)}`;
    const first = assistant('assistant-a');
    await api.automations.trigger({ automation_id: id });
    await releaseAs(id, await claimAs(id, first), first);
    const open = await sql`SELECT id FROM runs WHERE automation_id = ${Number(id)} AND status IN ('pending', 'claimed', 'running')`;
    expect(open).toEqual([]);
  });

  it('hands back a triggered run nobody has leased yet, and its event signal with it', async () => {
    const id = await createScheduled({ triggers: [] });
    const [first, second] = [assistant('assistant-a'), assistant('assistant-b')];
    const event = await createAutomationEventRun({
      organizationId: orgId,
      automationId: Number(id),
      trigger: { kind: 'event', connector_key: 'github', event_types: ['pull_request.created'], execution: 'window', output: 'silent' },
      signal: { connector_key: 'github', event_type: 'pull_request.created', delivery_id: 'delivery-1',
        label: 'Synthetic event', occurred_at: '2026-01-01T00:00:00.000Z', labels: {} },
    });
    const context = (await api.knowledge.read({ automation_id: Number(id), run_id: event.runId! })) as { window_token: string };
    await releaseAs(id, { run_id: event.runId!, context }, first);

    const [failed, queued] = await sql`SELECT id, status, approved_input->'delivery_ids' AS deliveries
      FROM runs WHERE automation_id = ${Number(id)} ORDER BY id`;
    expect(failed.status).toBe('failed');
    expect(queued).toMatchObject({ status: 'pending', deliveries: ['delivery-1'] });
    const [state] = await sql`SELECT consecutive_scheduled_failures FROM automations WHERE id = ${Number(id)}`;
    expect(state.consecutive_scheduled_failures).toBe(1);
    expect(await dueIds(first)).not.toContain(id);
    expect(await dueIds(second)).toContain(id);
    const again = (await api.knowledge.read({ automation_id: Number(id), run_id: Number(queued.id) })) as { window_token: string };
    await expect(releaseAs(id, { run_id: Number(queued.id), context: again }, first)).rejects.toMatchObject({ httpStatus: 409 });
  });

  it('refuses a release that is unexplained, foreign, expired or already completed', async () => {
    const id = await createScheduled();
    const [first, second] = [assistant('assistant-a'), assistant('assistant-b')];
    const claim = await claimAs(id, first);
    for (const reason of [null, '', '   too short    ', 'x'.repeat(1001)]) {
      await expect(releaseAs(id, claim, first, reason)).rejects.toMatchObject({ httpStatus: 400 });
    }
    await expect(releaseAs(id, { ...claim, context: { window_token: 'not-a-token' } }, first)).rejects.toMatchObject({ httpStatus: 400 });
    await expect(releaseAs(id, { ...claim, run_id: claim.run_id + 1 }, first)).rejects.toMatchObject({ httpStatus: 409 });
    await expect(releaseAs(String(automationId), claim, first)).rejects.toMatchObject({ httpStatus: 409 });
    await expect(releaseAs(id, claim, second)).rejects.toMatchObject({ httpStatus: 409 });
    const [held] = await sql`SELECT status FROM runs WHERE id = ${claim.run_id}`;
    expect(held.status).toBe('running');

    await handleCompleteWindow({ action: 'complete_window', automation_id: id, run_id: claim.run_id,
      window_token: claim.context.window_token, extracted_data: { summary: 'Done.' } } as never, ENV, first);
    await expect(releaseAs(id, claim, first)).rejects.toMatchObject({ httpStatus: 409 });

    await sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '1 minute',
      next_window_start = NOW() - INTERVAL '1 hour' WHERE id = ${Number(id)}`;
    const next = await claimAs(id, first);
    await sql`UPDATE runs SET expires_at = NOW() - INTERVAL '1 second' WHERE id = ${next.run_id}`;
    await expect(releaseAs(id, next, first)).rejects.toMatchObject({ httpStatus: 409 });
  });

  it('refuses a release from outside the workspace', async () => {
    const id = await createScheduled();
    const claim = await claimAs(id, ownerCtx);
    const outsider = (await seedOwnerContext()).ctx as ToolContext;
    await expect(releaseAs(id, claim, outsider)).rejects.toMatchObject({ httpStatus: 403 });
  });
});
