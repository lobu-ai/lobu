/**
 * RunsQueue startup recovery must leave human-approval rows alone.
 *
 * A builder approval (manage_agents / manage_automations / agent_ask) is a
 * `run_type='internal'` row that RunsQueue never claims: it has no
 * `queue_name`, and approve flips it to approved + running under a
 * `gateway-inline-*` lease. Startup recovery reset every claimed/running
 * `internal` row older than the recovery window to `pending` with no owner,
 * without looking at `approval_status`. That produced approved + pending +
 * unowned, a state that nothing handles: re-approve can neither reconcile it
 * (needs `running`) nor claim it (needs approval `pending`), TTL expiry skips
 * approved rows, and no queue consumer or reaper picks it up. The run was
 * stranded for good, even when its apply had already succeeded and only the
 * completed card was left to write.
 *
 * The stale-run reaper is the owner those rows were missing: it finishes an
 * approved run from its saved output, or times it out when the gateway died
 * before saving one.
 */

import { Card, CardText } from "chat";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { RunsQueue } from "../../gateway/infrastructure/queue/runs-queue";
import type { Env } from "../../index";
import { __setChatInstanceManagerForTests } from "../../lobu/gateway";
import { reapStaleRuns } from "../../scheduled/check-stalled-executions";
import { manageOperations } from "../../tools/admin/manage_operations";
import type { ToolContext } from "../../tools/registry";
import { insertEvent } from "../../utils/insert-event";
import { initWorkspaceProvider } from "../../workspace";
import { cleanupTestDatabase, getTestDb } from "../setup/test-db";
import { createTestAgent, createTestEvent, ownerToolContext, seedOwnerContext } from "../setup/test-fixtures";

// Fail ONLY the terminal 'completed' card INSERT, so approve's apply succeeds
// and persists its output while phase 2 rolls back — the state a real card
// write failure (or a crash right after the apply) leaves behind.
const FAIL_COMPLETED_TRIGGER = `
CREATE OR REPLACE FUNCTION test_recovery_fail_completed_card() RETURNS trigger AS $fn$
BEGIN
  IF NEW.interaction_type = 'approval' AND NEW.interaction_status = 'completed' THEN
    RAISE EXCEPTION 'simulated terminal approval-event write failure';
  END IF;
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;
CREATE TRIGGER test_recovery_fail_completed_card_trg
  BEFORE INSERT ON events
  FOR EACH ROW EXECUTE FUNCTION test_recovery_fail_completed_card();
`;
const DROP_FAIL_TRIGGER = `
DROP TRIGGER IF EXISTS test_recovery_fail_completed_card_trg ON events;
DROP FUNCTION IF EXISTS test_recovery_fail_completed_card();
`;

// Refuse the write that saves an apply's output, so approve stops exactly where
// a gateway killed during the apply does: approved, running, nothing saved.
const FAIL_OUTPUT_TRIGGER = `
CREATE OR REPLACE FUNCTION test_recovery_fail_output() RETURNS trigger AS $fn$
BEGIN
  IF NEW.action_output IS NOT NULL AND NEW.status = 'running' THEN
    RAISE EXCEPTION 'simulated crash before the output was saved';
  END IF;
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;
CREATE TRIGGER test_recovery_fail_output_trg
  BEFORE UPDATE ON runs
  FOR EACH ROW EXECUTE FUNCTION test_recovery_fail_output();
`;
const DROP_FAIL_OUTPUT_TRIGGER = `
DROP TRIGGER IF EXISTS test_recovery_fail_output_trg ON runs;
DROP FUNCTION IF EXISTS test_recovery_fail_output();
`;

const ASK_PROPOSAL = { question: "Ship it?", input_schema: { type: "object" } };

/** A pending builder-gate run + its pending card, the shape its queue path makes. */
async function seedPendingRun(
	organizationId: string,
	userId: string,
	actionKey = "agent_ask",
	proposal: Record<string, unknown> = ASK_PROPOSAL,
): Promise<number> {
	const sql = getTestDb();
	const [run] = await sql`
		INSERT INTO runs (
			organization_id, run_type, action_key, action_input,
			created_by_user_id, approval_status, status, created_at
		) VALUES (
			${organizationId}, 'internal', ${actionKey}, ${sql.json(proposal)},
			${userId}, 'pending', 'pending', NOW()
		)
		RETURNING id
	`;
	const runId = Number(run.id);
	await insertEvent({
		entityIds: [],
		organizationId,
		originId: `run_${runId}_pending`,
		title: "Ship it?",
		content: null,
		semanticType: "operation",
		runId,
		interactionType: "approval",
		interactionStatus: "pending",
		interactionInputSchema: { type: "object" },
		metadata: { action_key: actionKey, run_id: runId },
		authorName: "agent",
	});
	return runId;
}

/** Run RunsQueue's startup recovery the way a restarted pod does. */
async function restartQueue(): Promise<void> {
	const queue = new RunsQueue();
	await queue.start();
	await queue.stop();
}

describe("RunsQueue startup recovery and builder approvals", () => {
	let orgId: string;
	let humanCtx: ToolContext;
	let userId: string;

	beforeAll(async () => {
		await cleanupTestDatabase();
		await initWorkspaceProvider();
		const { org, user } = await seedOwnerContext({
			orgName: "Builder Recovery Org",
		});
		orgId = org.id;
		userId = user.id;
		humanCtx = ownerToolContext(orgId, userId);
		humanCtx.baseUrl = "https://gateway.test/lobu";
	});

	afterEach(async () => {
		await getTestDb().unsafe(DROP_FAIL_TRIGGER);
		await getTestDb().unsafe(DROP_FAIL_OUTPUT_TRIGGER);
		__setChatInstanceManagerForTests(null);
	});

	/** The approval as already delivered to a chat, with edits to it recorded. */
	async function deliverToChat(runId: number) {
		const [proposal] = await getTestDb()`
			SELECT id FROM events WHERE run_id = ${runId} AND interaction_type = 'approval' AND interaction_status = 'pending'
		`;
		await createTestEvent({
			organization_id: orgId, title: "Ship it?", content: "Review this", semantic_type: "notification",
			metadata: {
				notification_type: "action_approval_needed", resource_type: "event", resource_id: String(proposal.id),
				card: Card({ title: "Ship it?", children: [CardText("Awaiting review")] }),
				delivery: [{ connectionId: "conn-slack", channelKey: "slack:C1", messageId: "1.1", threadId: "C1" }],
			},
		});
		const editMessageContent = vi.fn(async () => undefined);
		__setChatInstanceManagerForTests({ editMessageContent });
		return {
			/** The delivered copy was settled once, by the sweep. */
			expectSettled: async () => {
				await vi.waitFor(() => expect(editMessageContent).toHaveBeenCalledTimes(1));
				expect(JSON.stringify(editMessageContent.mock.calls[0])).toContain("*Approved*");
			},
			editMessageContent,
		};
	}

	async function currentCard(runId: number) {
		const [card] = await getTestDb()<{ title: string; interaction_status: string; payload_text: string }>`
			SELECT title, interaction_status, payload_text FROM current_event_records
			WHERE run_id = ${runId} AND organization_id = ${orgId}
			  AND semantic_type = 'operation' AND interaction_type = 'approval'
		`;
		return card;
	}

	/** Make the run's last sign of life older than the reaper threshold. */
	async function silence(runId: number): Promise<void> {
		await getTestDb()`
			UPDATE runs SET claimed_at = NOW() - INTERVAL '10 minutes',
			    last_heartbeat_at = NOW() - INTERVAL '10 minutes'
			WHERE id = ${runId}
		`;
	}

	it("times out an approved run whose gateway died before saving a result", async () => {
		const sql = getTestDb();
		const agent = await createTestAgent({ organizationId: orgId, ownerUserId: userId, name: "Crash agent" });
		const runId = await seedPendingRun(orgId, userId, "manage_agents", {
			action: "update", agent_id: agent.agentId, name: "Renamed", base: { name: "Crash agent" },
		});
		const chat = await deliverToChat(runId);
		await sql.unsafe(FAIL_OUTPUT_TRIGGER);
		await expect(
			manageOperations({ action: "approve", run_id: runId }, {} as Env, humanCtx),
		).rejects.toThrow(/crash before the output was saved/);
		await sql.unsafe(DROP_FAIL_OUTPUT_TRIGGER);

		// The gateway may still be applying it, so a fresh lease is left alone.
		await reapStaleRuns();
		const [fresh] = await sql`SELECT status FROM runs WHERE id = ${runId}`;
		expect(fresh.status).toBe("running");
		expect(chat.editMessageContent).not.toHaveBeenCalled();

		await silence(runId);
		await reapStaleRuns();
		const [run] = await sql<{ status: string; error_message: string; completed_at: Date | null }>`
			SELECT status, error_message, completed_at FROM runs WHERE id = ${runId}
		`;
		expect(run.status).toBe("timeout");
		expect(run.completed_at).not.toBeNull();
		// The rename did land here, so neither the run nor its card may claim
		// that nothing happened.
		expect(run.error_message).toContain("may have been applied");
		const card = await currentCard(runId);
		expect(card.interaction_status).toBe("failed");
		expect(card.title).toContain(agent.agentId);
		expect(card.payload_text).toContain("may have been applied");
		await chat.expectSettled();
	});

	it("finishes an approved run from its saved output without a second approve", async () => {
		const sql = getTestDb();
		const runId = await seedPendingRun(orgId, userId);
		const chat = await deliverToChat(runId);
		await sql.unsafe(FAIL_COMPLETED_TRIGGER);
		await expect(
			manageOperations(
				{ action: "approve", run_id: runId, input: { decision: "ship it" } },
				{} as Env,
				humanCtx,
			),
		).rejects.toThrow(/terminal approval-event write failure/);
		await sql.unsafe(DROP_FAIL_TRIGGER);

		await silence(runId);
		await reapStaleRuns();
		const [run] = await sql`SELECT status, action_output FROM runs WHERE id = ${runId}`;
		expect(run).toEqual({ status: "completed", action_output: { answer: { decision: "ship it" } } });
		// Named as its own approve would have named it, not as a connector operation.
		expect(await currentCard(runId)).toMatchObject({
			interaction_status: "completed", title: expect.stringContaining("Ship it?"),
		});
		await chat.expectSettled();
	});

	it("settles the chat copy when an approved connector action times out", async () => {
		const runId = await seedPendingRun(orgId, userId, "search_items");
		const chat = await deliverToChat(runId);
		await getTestDb()`
			UPDATE runs SET run_type = 'action', approval_status = 'approved', status = 'running',
			    claimed_by = 'gateway-inline-synthetic'
			WHERE id = ${runId}
		`;
		await silence(runId);
		await reapStaleRuns();
		expect((await currentCard(runId)).interaction_status).toBe("failed");
		await chat.expectSettled();
	});

	it("keeps a slow apply alive past the reaper threshold", async () => {
		const sql = getTestDb();
		const previousThreshold = process.env.RUNS_REAPER_STALE_AFTER_SECONDS;
		// The heartbeat period follows this threshold, so 1s keeps the test fast.
		process.env.RUNS_REAPER_STALE_AFTER_SECONDS = "1";
		const agent = await createTestAgent({ organizationId: orgId, ownerUserId: userId, name: "Slow agent" });
		const runId = await seedPendingRun(orgId, userId, "manage_agents", {
			action: "update", agent_id: agent.agentId, name: "Renamed slowly", base: { name: "Slow agent" },
		});
		let release = () => {};
		const held = new Promise<void>((resolve) => { release = resolve; });
		let approval: Promise<unknown> | undefined;
		try {
			// Another writer holds the agent row, so the apply waits on it.
			let locked = () => {};
			const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
			const blocker = sql.begin(async (tx) => {
				await tx`SELECT 1 FROM agents WHERE id = ${agent.agentId} AND organization_id = ${orgId} FOR UPDATE`;
				locked();
				await held;
			});
			await lockTaken;
			approval = manageOperations({ action: "approve", run_id: runId }, {} as Env, humanCtx);
			await vi.waitFor(async () => {
				const [run] = await sql`SELECT status FROM runs WHERE id = ${runId}`;
				expect(run.status).toBe("running");
			});
			await silence(runId);
			// Longer than two heartbeat periods at the 1s threshold.
			await new Promise((resolve) => setTimeout(resolve, 700));
			await reapStaleRuns();
			const [midFlight] = await sql`SELECT status FROM runs WHERE id = ${runId}`;
			expect(midFlight.status).toBe("running");
			release();
			await blocker;
			expect(await approval).toMatchObject({ approved: true, run_id: runId });
			const [finished] = await sql`SELECT status FROM runs WHERE id = ${runId}`;
			expect(finished.status).toBe("completed");
		} finally {
			release();
			await approval?.catch(() => undefined);
			if (previousThreshold === undefined) delete process.env.RUNS_REAPER_STALE_AFTER_SECONDS;
			else process.env.RUNS_REAPER_STALE_AFTER_SECONDS = previousThreshold;
		}
	});

	it("a restart does not strand an approved builder run; re-approve reconciles it", async () => {
		const sql = getTestDb();
		const runId = await seedPendingRun(orgId, userId);

		await sql.unsafe(FAIL_COMPLETED_TRIGGER);
		await expect(
			manageOperations(
				{ action: "approve", run_id: runId, input: { decision: "ship it" } },
				{} as Env,
				humanCtx,
			),
		).rejects.toThrow(/terminal approval-event write failure/);
		await sql.unsafe(DROP_FAIL_TRIGGER);

		const [claimed] = await sql<{ claimed_by: string | null }>`
			SELECT claimed_by FROM runs WHERE id = ${runId}
		`;
		expect(claimed.claimed_by).toMatch(/^gateway-inline-/);

		// Older than the 10-minute startup recovery window, then a pod restarts.
		await sql`
			UPDATE runs SET claimed_at = NOW() - INTERVAL '11 minutes'
			WHERE id = ${runId}
		`;
		await restartQueue();

		const [afterRestart] = await sql<{
			status: string;
			approval_status: string;
			claimed_by: string | null;
			action_output: Record<string, unknown> | null;
		}>`
			SELECT status, approval_status, claimed_by, action_output
			FROM runs WHERE id = ${runId}
		`;
		expect(afterRestart.approval_status).toBe("approved");
		expect(afterRestart.status).toBe("running");
		expect(afterRestart.claimed_by).toBe(claimed.claimed_by);
		expect(afterRestart.action_output).toEqual({
			answer: { decision: "ship it" },
		});

		// The existing reconcile path finishes it from the durable output.
		const retried = (await manageOperations(
			{ action: "approve", run_id: runId },
			{} as Env,
			humanCtx,
		)) as { approved?: boolean; error?: string };
		expect(retried.error).toBeUndefined();
		expect(retried.approved).toBe(true);
		const [finalRow] = await sql<{
			status: string;
			action_output: Record<string, unknown> | null;
		}>`SELECT status, action_output FROM runs WHERE id = ${runId}`;
		expect(finalRow.status).toBe("completed");
		expect(finalRow.action_output).toEqual({ answer: { decision: "ship it" } });
		const [card] = await sql<{ interaction_status: string }>`
			SELECT interaction_status FROM current_event_records
			WHERE run_id = ${runId} AND organization_id = ${orgId}
			  AND semantic_type = 'operation' AND interaction_type = 'approval'
		`;
		expect(card.interaction_status).toBe("completed");
	});

	it("still resets a stale queue-claimed internal row for a fresh claim", async () => {
		const sql = getTestDb();
		const [row] = await sql<{ id: number }>`
			INSERT INTO runs (
				organization_id, run_type, queue_name, action_input,
				status, claimed_by, claimed_at, created_at
			) VALUES (
				${orgId}, 'internal', 'test-recovery-queue', ${sql.json({})},
				'claimed', 'gateway-crashed-pod', NOW() - INTERVAL '11 minutes', NOW()
			)
			RETURNING id
		`;
		await restartQueue();
		const [recovered] = await sql<{ status: string; claimed_by: string | null }>`
			SELECT status, claimed_by FROM runs WHERE id = ${row.id}
		`;
		expect(recovered.status).toBe("pending");
		expect(recovered.claimed_by).toBeNull();
	});
});
