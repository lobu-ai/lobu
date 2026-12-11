import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	automationScheduleOverdueNotificationKey,
	runAutomationScheduleOverdueNotificationSweep,
} from "../../../automations/schedule-overdue-notifications";
import { listOrgActivity } from "../../../tools/admin/manage_operations/activity-feed";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import { createTestAutomationSubscription } from "../../setup/automation-subscriptions";
import {
	createTestAgent,
	createTestEntity,
	insertChatConnectionRow,
} from "../../setup/test-fixtures";
import { TestWorkspace } from "../../setup/test-mcp-client";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// A channel bound to the org's agent: a system notice must never reach it.
async function bindSlackChannel(organizationId: string, agentId: string) {
	await insertChatConnectionRow({
		id: `conn-${agentId}`,
		organizationId,
		agentId,
		platform: "slack",
	});
	await createTestAutomationSubscription({
		organizationId,
		agentId,
		connectionSlug: `agentconn-conn-${agentId}`,
		platform: "slack",
		channelId: "slack:C_BOUND",
		teamId: "T_TEST",
	});
}

async function createScheduledAutomation(
	name: string,
	cron: string,
	existing?: TestWorkspace,
) {
	const workspace =
		existing ?? (await TestWorkspace.create({ name: `${name} workspace` }));
	const entity = await createTestEntity({
		name: `${name} entity`,
		organization_id: workspace.org.id,
		created_by: workspace.users.owner.id,
	});
	const agent = await createTestAgent({
		organizationId: workspace.org.id,
		ownerUserId: workspace.users.owner.id,
		agentId: `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-agent`,
		name: `${name} agent`,
	});
	await bindSlackChannel(workspace.org.id, agent.agentId);
	const created = (await workspace.owner.automations.create({
		entity_id: entity.id,
		slug: `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-automation`,
		name,
		prompt: "Run the scheduled task.",
		triggers: [{ kind: "schedule", cron }],
		managed_agent_id: agent.agentId,
	})) as { automation_id: string };
	return { workspace, automationId: Number(created.automation_id) };
}

async function setDue(
	automationId: number,
	nextRunAt: Date,
	external = false,
	lastRunCompletedAt: Date | null = null,
) {
	const sql = getTestDb();
	await sql`
		UPDATE automations
		SET next_run_at = ${nextRunAt}::timestamptz,
			last_run_completed_at = ${lastRunCompletedAt}::timestamptz,
			timezone = 'UTC',
			execution_config = CASE
				WHEN ${external} THEN '{"executor":{"kind":"external"}}'::jsonb
				ELSE execution_config
			END
		WHERE id = ${automationId}
	`;
}

async function overdueNotifications(orgId: string, automationId: number) {
	const sql = getTestDb();
	return (await sql`
		SELECT e.id, e.title, e.payload_text,
			to_jsonb(array_agg(t.user_id ORDER BY t.user_id)) AS target_user_ids
		FROM events e
		JOIN notification_targets t ON t.event_id = e.id
		WHERE e.organization_id = ${orgId}
		  AND e.metadata->>'_lobu_idempotency_key' LIKE 'automation:schedule-overdue:%'
		  AND e.metadata->>'resource_id' = ${String(automationId)}
		GROUP BY e.id, e.title, e.payload_text
		ORDER BY e.id
	`) as unknown as Array<{
		id: number;
		title: string;
		payload_text: string | null;
		target_user_ids: string[];
	}>;
}

/** The error-level server log records `fn` writes: what the issue rollup reads. */
async function captureErrorRecords(
	fn: () => Promise<unknown>,
): Promise<Array<Record<string, unknown>>> {
	const lines: string[] = [];
	const write = process.stdout.write;
	process.stdout.write = ((chunk: string | Uint8Array) => {
		lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
		return true;
	}) as typeof process.stdout.write;
	try {
		await fn();
	} finally {
		process.stdout.write = write;
	}
	return lines
		.flatMap((chunk) => chunk.split("\n"))
		.flatMap((line) => {
			try {
				const record = JSON.parse(line) as Record<string, unknown>;
				return record.level === "error" || record.level === "fatal" ? [record] : [];
			} catch {
				return [];
			}
		});
}

const EMAIL_ENV = {
	CLOUDFLARE_EMAIL_ACCOUNT_ID: "synthetic-account",
	CLOUDFLARE_EMAIL_API_TOKEN: "synthetic-token",
	EMAIL_FROM_AUTH: "Lobu <notices@test.example.com>",
};

/** Emails leaving through the provider API while `fn` runs. */
async function captureEmails(
	fn: () => Promise<unknown>,
): Promise<Array<{ to: string; subject: string; text: string }>> {
	const sent: Array<{ to: string; subject: string; text: string }> = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		if (!url.startsWith("https://api.cloudflare.com/")) return original(input, init);
		sent.push(JSON.parse(String(init?.body)));
		return Response.json({
			success: true,
			errors: [],
			messages: [],
			result: {
				delivered: [],
				message_id: `synthetic-${sent.length}`,
				permanent_bounces: [],
				queued: [],
				suppressed_recipients: [],
			},
		});
	}) as typeof fetch;
	try {
		await fn();
	} finally {
		globalThis.fetch = original;
	}
	return sent;
}

async function userEmail(userId: string): Promise<string> {
	const [row] = await getTestDb()`SELECT email FROM "user" WHERE id = ${userId}`;
	return row.email as string;
}

describe("Automation schedule overdue notifications", () => {
	const savedEnv = { ...process.env };
	beforeEach(async () => {
		await cleanupTestDatabase();
	});
	afterEach(() => {
		for (const key of Object.keys(EMAIL_ENV)) {
			if (savedEnv[key] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[key];
		}
	});

	// A lane outage: clients in several workspaces stop claiming at once. Each
	// sweep reports every stalled schedule under one fingerprint, attributed to
	// its workspace and owner, so the issue rollup counts how many are stuck in
	// the same hour.
	it("reports each stalled external schedule on every sweep under one fingerprint", async () => {
		const due = new Date(Date.now() - 3 * HOUR);
		const ranBefore = new Date(due.getTime() - 20 * MINUTE);
		const digest = await createScheduledAutomation("Morning digest", "*/20 * * * *");
		const sync = await createScheduledAutomation("Lead sync", "0 * * * *");
		const native = await createScheduledAutomation("Native report", "*/20 * * * *");
		await setDue(digest.automationId, due, true, ranBefore);
		await setDue(sync.automationId, due, true, ranBefore);
		await setDue(native.automationId, due, false, ranBefore);

		const expected = [digest, sync].map(({ workspace, automationId }) =>
			expect.objectContaining({
				organization_id: workspace.org.id,
				user_id: workspace.users.owner.id,
				automation_id: automationId,
				error_kind: "dependency",
				error_fingerprint: expect.stringMatching(/^[0-9a-f]{32}$/),
			}),
		);
		const first = await captureErrorRecords(() =>
			runAutomationScheduleOverdueNotificationSweep(),
		);
		expect(first).toEqual(expected);
		expect(first[1].error_fingerprint).toBe(first[0].error_fingerprint);

		// Still stuck on the next tick: reported again, though admins were told once.
		let result: unknown;
		const second = await captureErrorRecords(async () => {
			result = await runAutomationScheduleOverdueNotificationSweep();
		});
		expect(result).toMatchObject({ notified: 0, errors: 0 });
		expect(second).toEqual(expected);
	});

	// Neither is a lane outage: a schedule no client ever claimed was never
	// connected, and one stuck for over a day is abandoned. Admins are still told.
	it("leaves never-claimed and long-stalled schedules to the admin notice", async () => {
		const never = await createScheduledAutomation("Never claimed", "*/20 * * * *");
		const abandoned = await createScheduledAutomation("Abandoned", "*/20 * * * *");
		await setDue(never.automationId, new Date(Date.now() - 3 * HOUR), true);
		const longAgo = new Date(Date.now() - 30 * HOUR);
		await setDue(abandoned.automationId, longAgo, true, new Date(longAgo.getTime() - 20 * MINUTE));

		let result: unknown;
		const records = await captureErrorRecords(async () => {
			result = await runAutomationScheduleOverdueNotificationSweep();
		});
		expect(result).toMatchObject({ notified: 2, errors: 0 });
		expect(records).toEqual([]);
	});

	// The owner's client is what stopped, so the in-app inbox it reads through
	// may never be opened. One email per sweep names everything that just stalled.
	it("emails the owner once when their external schedules stop being claimed", async () => {
		Object.assign(process.env, EMAIL_ENV);
		const due = new Date(Date.now() - 3 * HOUR);
		const digest = await createScheduledAutomation("Morning digest", "*/20 * * * *");
		const sync = await createScheduledAutomation("Lead sync", "0 * * * *", digest.workspace);
		const native = await createScheduledAutomation("Native report", "*/20 * * * *", digest.workspace);
		await setDue(digest.automationId, due, true);
		await setDue(sync.automationId, due, true);
		await setDue(native.automationId, due);

		const first = await captureEmails(() => runAutomationScheduleOverdueNotificationSweep());
		expect(first).toHaveLength(1);
		expect(first[0].to).toBe(await userEmail(digest.workspace.users.owner.id));
		expect(first[0].text).toContain("Morning digest");
		expect(first[0].text).toContain("Lead sync");
		expect(first[0].text).not.toContain("Native report");

		expect(await captureEmails(() => runAutomationScheduleOverdueNotificationSweep())).toEqual([]);
	});

	// The production digest shape: an external-executor schedule that no client
	// claimed. Nothing fails, nothing pauses — only the cursor sits in the past.
	it("tells the admins once per missed due time when nothing runs", async () => {
		const { workspace, automationId } = await createScheduledAutomation(
			"Unclaimed digest",
			"*/20 * * * *",
		);
		const due = new Date(Date.now() - 3 * HOUR);
		await setDue(automationId, due, true);

		const first = await runAutomationScheduleOverdueNotificationSweep();
		expect(first).toMatchObject({ notified: 1, errors: 0 });
		expect(await runAutomationScheduleOverdueNotificationSweep()).toMatchObject({
			notified: 0,
			errors: 0,
		});

		const sent = await overdueNotifications(workspace.org.id, automationId);
		expect(sent).toHaveLength(1);
		expect(sent[0].title).toBe('Automation "Unclaimed digest" has not run');
		expect(sent[0].payload_text).toContain("external client");
		expect(sent[0].target_user_ids).toContain(workspace.users.owner.id);
		const [request] = await getTestDb()`
			SELECT metadata->'delivery_request' AS delivery_request
			FROM events WHERE id = ${sent[0].id}
		`;
		expect(request.delivery_request.targets).toEqual([]);

		// Home files the notice under the Automation it is about.
		const feed = await listOrgActivity({
			organizationId: workspace.org.id,
			userId: workspace.users.owner.id,
			ownerSlug: workspace.org.slug,
			includeRuns: false,
			kinds: ["notification"],
		});
		const card = feed.items.find(
			(item) => item.notification_id === sent[0].id,
		);
		expect(card?.automation_id).toBe(automationId);

		// A client claimed once, then went quiet again: a new episode.
		await setDue(automationId, new Date(Date.now() - 2 * HOUR), true);
		expect(await runAutomationScheduleOverdueNotificationSweep()).toMatchObject({
			notified: 1,
		});
		expect(await overdueNotifications(workspace.org.id, automationId)).toHaveLength(2);
		expect(automationScheduleOverdueNotificationKey(automationId, due)).toBe(
			`automation:schedule-overdue:${automationId}:${due.getTime()}`,
		);
	});

	it("waits one missed interval, at least an hour, before reporting", async () => {
		const { workspace, automationId } = await createScheduledAutomation(
			"Briefly late",
			"*/20 * * * *",
		);
		await setDue(automationId, new Date(Date.now() - 40 * MINUTE), true);

		expect(await runAutomationScheduleOverdueNotificationSweep()).toMatchObject({
			notified: 0,
		});
		expect(await overdueNotifications(workspace.org.id, automationId)).toHaveLength(0);
	});

	it("gives a daily schedule hours, not a whole day, of grace", async () => {
		const { workspace, automationId } = await createScheduledAutomation(
			"Daily report",
			"0 9 * * *",
		);
		const due = new Date("2026-10-11T09:00:00Z");
		await setDue(automationId, due);
		expect(await runAutomationScheduleOverdueNotificationSweep({
			now: due.getTime() + 3 * HOUR,
		})).toMatchObject({
			notified: 0,
		});

		expect(await runAutomationScheduleOverdueNotificationSweep({
			now: due.getTime() + 7 * HOUR,
		})).toMatchObject({
			notified: 1,
		});
		const sent = await overdueNotifications(workspace.org.id, automationId);
		expect(sent).toHaveLength(1);
		expect(sent[0].payload_text).not.toContain("external client");
	});

	it.each(["running", "grace", "invalid"])(
		"does not let an earlier %s schedule consume the delivery limit",
		async (reason) => {
			const now = Date.parse("2026-10-11T12:00:00Z");
			const earlier = await createScheduledAutomation("Earlier schedule", "0 9 * * *");
			const later = await createScheduledAutomation("Overdue schedule", "0 * * * *");
			const another = await createScheduledAutomation("Another overdue schedule", "0 * * * *");
			await setDue(earlier.automationId, new Date(now - 3 * HOUR));
			await setDue(later.automationId, new Date(now - 2 * HOUR));
			await setDue(another.automationId, new Date(now - 90 * MINUTE));
			const sql = getTestDb();
			if (reason === "running") {
				await sql`
					UPDATE automations SET schedule = '0 * * * *' WHERE id = ${earlier.automationId}
				`;
				await sql`
					INSERT INTO runs (organization_id, run_type, automation_id, status, approval_status)
					VALUES (${earlier.workspace.org.id}, 'automation', ${earlier.automationId}, 'running', 'auto')
				`;
			} else if (reason === "invalid") {
				await sql`UPDATE automations SET schedule = 'invalid' WHERE id = ${earlier.automationId}`;
			}

			expect(await runAutomationScheduleOverdueNotificationSweep({ now, limit: 1 }))
				.toMatchObject({ notified: 1, errors: 0 });
			expect(await overdueNotifications(earlier.workspace.org.id, earlier.automationId)).toHaveLength(0);
			expect(await overdueNotifications(later.workspace.org.id, later.automationId)).toHaveLength(1);
			expect(await overdueNotifications(another.workspace.org.id, another.automationId)).toHaveLength(0);
		},
	);

	// A managed run that is still working legitimately holds the cursor back:
	// the schedule advances when its window completes.
	it("does not report a schedule whose run is still in flight", async () => {
		const { workspace, automationId } = await createScheduledAutomation(
			"Long run",
			"*/20 * * * *",
		);
		await setDue(automationId, new Date(Date.now() - 90 * MINUTE));
		const sql = getTestDb();
		await sql`
			INSERT INTO runs
				(organization_id, run_type, automation_id, status, approval_status, created_at)
			VALUES
				(${workspace.org.id}, 'automation', ${automationId}, 'running', 'auto',
				 current_timestamp - interval '80 minutes')
		`;

		expect(await runAutomationScheduleOverdueNotificationSweep()).toMatchObject({
			notified: 0,
		});
		expect(await overdueNotifications(workspace.org.id, automationId)).toHaveLength(0);
	});

	// The auto-pause sweep already tells the admins about this one.
	it("leaves an auto-paused schedule to the auto-pause notice", async () => {
		const { workspace, automationId } = await createScheduledAutomation(
			"Paused schedule",
			"*/20 * * * *",
		);
		await setDue(automationId, new Date(Date.now() - 3 * HOUR));
		const sql = getTestDb();
		await sql`
			UPDATE automations
			SET consecutive_scheduled_failures = 5,
				schedule_auto_paused_at = current_timestamp
			WHERE id = ${automationId}
		`;

		expect(await runAutomationScheduleOverdueNotificationSweep()).toMatchObject({
			notified: 0,
		});
		expect(await overdueNotifications(workspace.org.id, automationId)).toHaveLength(0);
	});
});
