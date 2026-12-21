import type { AutomationClaimNextWindowResult } from '@lobu/core/contracts/tools/manage-automations';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DbClient } from '../../../db/client';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import { createTestEntity, createTestEvent, seedOwnerContext } from '../../setup/test-fixtures';
import { TestApiClient } from '../../setup/test-mcp-client';
import type { Env } from '../../../index';
import type { ToolContext } from '../../../tools/registry';
import { handleClaimNextWindow } from '../../../tools/admin/manage_automations/claim-next-window';
import { handleCompleteWindow } from '../../../tools/admin/manage_automations/complete-window';
import { sweepStaleAutomationRuns } from '../../../automations/automation';
import { asReadTimeout } from '../../../utils/bounded-read';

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
/**
 * An arrival a few seconds old: after the Automation's mark, and behind any
 * write still in flight. The window stops at the oldest open transaction, so a
 * row stamped at this very instant can land just past the horizon when a
 * claim follows it immediately.
 */
function arrivedJustNow(): Date {
  return new Date(Date.now() - 5_000);
}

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
      created_at: arrivedJustNow(),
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
      extracted_data: { signals: [] },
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
        extracted_data: { signals: [] },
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

  it('completes an empty window so the arrival mark still advances', async () => {
    const claimed = (await api.automations.claimNextWindow({
      automation_id: String(automationId),
    })) as AutomationClaimNextWindowResult;

    const completed = (await api.automations.completeWindow({
      automation_id: String(automationId),
      run_id: claimed.run_id,
      window_token: claimed.context.window_token,
      extracted_data: { signals: [] },
    })) as { completed_now: boolean };

    expect(completed.completed_now).toBe(true);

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
          window_token: repaired.context.window_token, extracted_data: { signals: [] },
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
  });

  it('keeps a paginated external claim completable until its explicit lease expires', async () => {
    for (const content of ['First arrival', 'Second arrival']) {
      await createTestEvent({
        entity_id: entityId, organization_id: orgId, content, created_at: arrivedJustNow(),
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
      extracted_data: { signals: [] },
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
      window_token: claimed.context.window_token, extracted_data: { signals: [] },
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
      window_token: claimed.context.window_token, extracted_data: { signals: [] },
    })).rejects.toThrow(/already claimed by another executor/);
    const completed = await api.automations.completeWindow({
      automation_id: String(automationId), run_id: retry.run_id,
      window_token: retry.context.window_token, extracted_data: { signals: [] },
    });
    expect(completed.completed_now).toBe(true);
  });
});
