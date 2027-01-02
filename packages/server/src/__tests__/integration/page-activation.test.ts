import { readFileSync } from "node:fs";
import { activateMatchingPage, replacePageActivations } from "../../../../owletto/apps/chrome/page-activation.js";
import { Hono } from "hono";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../../index";
import { provisionMemberAndCoreIdentities } from "../../auth/subject-identities";
import { upsertEntityApprovalPolicy } from "../../authz/entity-policy";
import { restDeleteNotification, restMarkAsRead, restRecreateBrowserHandoff } from "../../notifications/routes";
import {
	createNotificationForUsers,
	getUnreadCount,
	listNotifications,
} from "../../notifications/service";
import { createConnectorOperationRun } from "../../runs/queue-service";
import { reapStaleRuns } from "../../scheduled/check-stalled-executions";
import { listOrgActivity } from "../../tools/admin/manage_operations/activity-feed";
import { notify } from "../../tools/admin/notify";
import type { ToolContext } from "../../tools/registry";
import { DEVICE_MOVED_TOMBSTONE } from "../../utils/device-pin-tombstones";
import { dispatchChromeActionToExtension } from "../../worker-api/dispatch-chrome-action";
import { activatePageRun } from "../../worker-api/page-activation";
import { cleanupTestDatabase, getTestDb } from "../setup/test-db";
import {
	createTestAgent,
	createTestConnectorDefinition,
	createTestEvent,
	createTestOrganization,
	createTestPAT,
	createTestUser,
} from "../setup/test-fixtures";
import { mcpToolsCall, post } from "../setup/test-helpers";

const sql = getTestDb();

async function seed() {
	const user = await createTestUser({
		email: `page-activation-${Date.now()}@test.com`,
	});
	const org = await createTestOrganization({ name: "Page activation" });
	await createTestConnectorDefinition({
		key: "x",
		name: "X",
		organization_id: org.id,
	});
	await sql`
		UPDATE connector_definitions
		SET browser = ${sql.json({ origins: ["https://x.com"] })}, actions_schema = ${sql.json({
			prepare_reply: { name: "Prepare reply", kind: "write" },
		})}
		WHERE organization_id = ${org.id}
		  AND key = 'x'
	`;
	await upsertEntityApprovalPolicy(org.id, { resourceClass: "connector_action", connectorKey: "x", effects: { execute: "auto" } });
	await sql`
		INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
		VALUES (${`member-${Date.now()}`}, ${org.id}, ${user.id}, 'owner', NOW())
	`;
	const workers = await sql<{ id: string; worker_id: string }>`
		INSERT INTO device_workers (
			user_id, worker_id, platform, capabilities, organization_id, last_seen_at, app_version
		) VALUES
			(${user.id}, 'chrome-mini', 'chrome-extension', ${sql.json(["browser.debugger"])}, ${org.id}, NOW(), '0.6.1'),
			(${user.id}, 'chrome-book', 'chrome-extension', ${sql.json(["browser.debugger"])}, ${org.id}, NOW(), '0.6.1')
		RETURNING id, worker_id
	`;
	const [connection] = await sql<{ id: number }>`
		INSERT INTO connections (
			organization_id, connector_key, slug, display_name, status,
			created_by, visibility, device_worker_id, created_at, updated_at
		) VALUES (
			${org.id}, 'x', 'x-page-activation', 'X', 'active',
			${user.id}, 'org', ${workers[0]?.id}::uuid, NOW(), NOW()
		)
		RETURNING id
	`;
	const [run] = await sql<{ id: number }>`
		INSERT INTO runs (
			organization_id, run_type, connection_id, connector_key, action_key,
			action_input, approval_status, status, created_at, expires_at,
			activation_kind, activation_target_urls, created_by_user_id, run_metadata, policy_principal_kind
		) VALUES (
			${org.id}, 'action', ${connection.id}, 'x', 'prepare_reply',
			${sql.json({ body: "draft" })}, 'auto', 'pending', NOW(), NOW() + interval '1 day',
			'page_visit', ARRAY['https://x.com/ada/status/123']::text[], ${user.id}, ${sql.json({ page_activation_identity: 'exact' })}, 'user'
		)
		RETURNING id
	`;
	return { user, org, workers, connection, run };
}

function appFor(userId: string, orgId: string, boundWorkerId?: string, sessionId?: string) {
	const app = new Hono<{ Bindings: Env }>();
	app.use("*", async (c, next) => {
		c.set("workerAuthMode", "user");
		if (boundWorkerId) c.set("mcpAuthInfo", { workerId: boundWorkerId } as never);
		c.set("workerUserId", userId);
		c.set("workerOrgIds", [orgId]);
		c.set("organizationId", orgId);
		c.set("user", { id: userId } as never);
		if (sessionId) {
			c.set("authSource", "session");
			c.set("session", { id: sessionId, userId } as never);
		}
		await next();
	});
	app.post("/activate", activatePageRun);
	app.delete("/notifications/:id", restDeleteNotification);
	app.patch("/notifications/:id/read", restMarkAsRead);
	app.post(
		"/notifications/:id/browser-handoff/recreate",
		restRecreateBrowserHandoff,
	);
	return app;
}

function request(
	app: ReturnType<typeof appFor>,
	workerId: string,
	runId: number,
	url: string,
) {
	return app.request("/activate", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			worker_id: workerId,
			run_id: runId,
			tab_id: 17,
			url,
		}),
	});
}

describe("page-activated operation runs", () => {
	beforeEach(cleanupTestDatabase);
	afterAll(cleanupTestDatabase);

	it.each([
		{ name: "plain text", reason: "Already answered", storedReason: "Already answered" },
		{ name: "truncated emoji", reason: ("a".repeat(499) + "😀").slice(0, 500), storedReason: "a".repeat(499) + "\uFFFD" },
		{ name: "lone low surrogate", reason: "\uDE00", storedReason: "\uFFFD" },
	])("records a private decision only on the owner's exact completed page and keeps retries idempotent ($name)", async ({ reason, storedReason }) => {
		const { user, org, run } = await seed();
		await provisionMemberAndCoreIdentities(org.id, { userId: user.id, email: user.email });
		const worker = await createTestPAT(user.id, org.id, { scope: "device_worker:run", workerId: "chrome-mini" });
		const owner = await createTestPAT(user.id, org.id, { scope: "mcp:read mcp:write" });
		const url = "https://x.com/ada/status/123";
		const body = { worker_id: "chrome-mini", run_id: Number(run.id), tab_id: 17, url };
		const activated = await post("/api/workers/activate-page", { token: worker.token, body });
		expect(await activated.json()).toMatchObject({ status: "activated" });
		const rate = (overrides = {}, token = worker.token) => post("/api/workers/page-feedback", {
			token, body: { ...body, decision: "reject", reason, ...overrides },
		});
		expect((await rate()).status).toBe(404);
		await sql`UPDATE runs SET status='completed', completed_at=now(),
			action_output=${sql.json({ prepared: true, submitted: false, staged_text: "draft" })}
			WHERE id=${run.id}`;
		expect((await rate({}, owner.token)).status).toBe(403);
		expect((await rate({ worker_id: "chrome-book" })).status).toBe(403);
		for (const invalid of [{ decision: undefined }, { decision: "dismiss" }, { reason: "a".repeat(501) }, { tab_id: -1 }]) {
			expect((await rate(invalid)).status).toBe(400);
		}
		expect((await rate({ url: url + "?other" })).status).toBe(404);
		expect((await rate({ tab_id: 18 })).status).toBe(404);
		const results = await Promise.all([rate(), rate()]);
		expect(results.map(r => r.status)).toEqual([200, 200]);
		expect((await Promise.all(results.map(r => r.json()))).map(r => r.status).sort()).toEqual(["already_saved", "saved"]);
		expect(await (await rate()).json()).toEqual({ status: "already_saved" });
		expect((await rate({ decision: "useful" })).status).toBe(409);
		expect((await rate({ reason: "Different" })).status).toBe(409);
		const other = await createTestUser({ email: "second-admin@example.test" });
		await sql`INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
			VALUES ('second-admin', ${org.id}, ${other.id}, 'admin', NOW())`;
		const outsider = await createTestPAT(other.id, org.id, { scope: "mcp:read mcp:write mcp:admin" });
		const read = async (token: string) => (await mcpToolsCall<any>("query_sql", {
			sql: "SELECT payload_text,metadata FROM events WHERE title='Draft feedback' AND semantic_type='note' ORDER BY id DESC LIMIT 4",
		}, { token, orgSlug: org.slug })).rows;
		expect(await read(owner.token)).toMatchObject([{ payload_text: storedReason, metadata: {
			decision: "reject", run_id: Number(run.id), connector_key: "x", operation_key: "prepare_reply",
		} }]);
		expect(await read(outsider.token)).toEqual([]);
		await sql`UPDATE runs SET completed_at=now()-interval '8 days' WHERE id=${run.id}`;
		expect((await rate()).status).toBe(404);
	});

	it("accepts useful without a reason, never for a different worker or an unverified fill", async () => {
		const { user, org, run } = await seed();
		await provisionMemberAndCoreIdentities(org.id, { userId: user.id, email: user.email });
		const token = (await createTestPAT(user.id, org.id, { scope: "device_worker:run" })).token;
		const body = { worker_id: "chrome-mini", run_id: Number(run.id), tab_id: 17, url: "https://x.com/ada/status/123" };
		await post("/api/workers/activate-page", { token, body });
		const rate = (worker_id = body.worker_id) => post("/api/workers/page-feedback", {
			token, body: { ...body, worker_id, decision: "useful" },
		});
		for (const output of [{}, { prepared: false }, { prepared: true, submitted: true }]) {
			await sql`UPDATE runs SET status='completed', completed_at=now(), action_output=${sql.json(output)}
				WHERE id=${run.id}`;
			expect((await rate()).status).toBe(404);
		}
		await sql`UPDATE runs SET action_output=${sql.json({ prepared: true, submitted: false })}
			WHERE id=${run.id}`;
		expect((await rate("chrome-book")).status).toBe(404);
		expect(await (await rate()).json()).toEqual({ status: "saved" });
		expect(await (await rate()).json()).toEqual({ status: "already_saved" });
	});

	it("keeps an approved Ask draft actionable after its notification is read", async () => {
		const seeded = await seed();
		await sql`UPDATE runs SET approval_status = 'approved' WHERE id = ${seeded.run.id}`;
		const result = await notify({
			action: "send", title: "Approved draft", recipients: [seeded.user.id],
			browser_url: "https://x.com/ada/status/123", browser_handoff_run_id: seeded.run.id,
		}, {} as never, {
			organizationId: seeded.org.id, userId: seeded.user.id, memberRole: "owner",
			isAuthenticated: true, tokenType: "oauth", scopedToOrg: false,
			allowCrossOrg: true, scopes: ["mcp:admin"], sourceContext: null,
		} as ToolContext);
		await sql`UPDATE notification_targets SET read_at = now() WHERE event_id = ${result.event_id}`;
		const notifications = await listNotifications({
			organizationId: seeded.org.id, userId: seeded.user.id, attentionOnly: true,
		});
		expect(notifications.notifications[0]?.browser_handoff).toMatchObject({ run_id: seeded.run.id, state: "ready" });
		const feed = await listOrgActivity({
			organizationId: seeded.org.id, userId: seeded.user.id, ownerSlug: seeded.org.slug,
			includeRuns: false, aggregate: false,
		});
		expect(feed.items.find(item => item.notification_id === result.event_id)?.browser_handoff?.state).toBe("ready");
	});

	it("keeps a draft in the inbox while it is being filled, and drops it once the box is filled", async () => {
		const seeded = await seed();
		const created = await createNotificationForUsers([seeded.user.id], {
			organizationId: seeded.org.id, type: "agent_message", title: "Prepare a draft",
			browserUrl: "https://x.com/ada/status/123", browserRunId: seeded.run.id,
		});
		const inbox = { organizationId: seeded.org.id, userId: seeded.user.id };
		const activityCard = async () => (await listOrgActivity({ ...inbox, ownerSlug: seeded.org.slug, includeRuns: false }))
			.items.find(item => item.notification_id === created.eventId);
		const activated = await request(appFor(seeded.user.id, seeded.org.id), "chrome-mini", seeded.run.id, "https://x.com/ada/status/123");
		expect(activated.status).toBe(200);
		for (const status of ["pending", "running"] as const) {
			await sql`UPDATE runs SET status = ${status} WHERE id = ${seeded.run.id}`;
			const listed = await listNotifications({ ...inbox, attentionOnly: true });
			expect(listed.notifications[0]?.browser_handoff).toMatchObject({ run_id: seeded.run.id, state: "preparing" });
			// The card names the app the draft is for, so its row can show that app's icon.
			expect(await activityCard()).toMatchObject({ unread: true, platform: "x", browser_handoff: { state: "preparing" } });
			expect(await getUnreadCount(seeded.org.id, seeded.user.id)).toBe(1);
		}

		// The filled tab is the reminder now, so nobody has to dismiss the notice.
		await sql`UPDATE runs SET status = 'completed' WHERE id = ${seeded.run.id}`;
		expect((await listNotifications({ ...inbox, attentionOnly: true })).notifications).toEqual([]);
		expect((await listNotifications({ ...inbox, unreadOnly: true })).notifications).toEqual([]);
		expect(await getUnreadCount(seeded.org.id, seeded.user.id)).toBe(0);
		// It stays in history.
		expect((await listNotifications(inbox)).notifications[0]?.browser_handoff).toMatchObject({ state: "completed" });
		expect(await activityCard()).toMatchObject({ unread: false, browser_handoff: { state: "completed" } });

		// A question on the same kind of notice is not answered by filling the box.
		const [question] = await sql<{ id: number }>`
			INSERT INTO runs (organization_id, run_type, connector_key, action_key, approval_status, status, created_at)
			VALUES (${seeded.org.id}, 'action', 'x', 'ask', 'pending', 'pending', NOW()) RETURNING id
		`;
		const proposal = await createTestEvent({
			organization_id: seeded.org.id, title: "Post it?", content: "Synthetic question", semantic_type: "operation",
		});
		await sql`UPDATE events SET run_id = ${question.id}, interaction_type = 'approval' WHERE id = ${proposal.id}`;
		const asked = await createNotificationForUsers([seeded.user.id], {
			organizationId: seeded.org.id, type: "action_approval_needed", title: "Post it?",
			resourceType: "event", resourceId: String(proposal.id),
			browserUrl: "https://x.com/ada/status/123", browserRunId: seeded.run.id,
		});
		expect(await getUnreadCount(seeded.org.id, seeded.user.id)).toBe(1);
		expect((await listNotifications({ ...inbox, attentionOnly: true })).notifications.map(row => row.id)).toEqual([asked.eventId]);
		await sql`UPDATE runs SET approval_status = 'approved' WHERE id = ${question.id}`;
		expect(await getUnreadCount(seeded.org.id, seeded.user.id)).toBe(0);

		// A draft that could not be filled still needs its reader.
		await sql`UPDATE runs SET status = 'failed', error_message = 'Composer text did not match' WHERE id = ${seeded.run.id}`;
		expect(await getUnreadCount(seeded.org.id, seeded.user.id)).toBe(1);
		const failed = await listNotifications({ organizationId: seeded.org.id, userId: seeded.user.id });
		expect(failed.notifications[0]?.browser_handoff).toMatchObject({ state: "expired", error_message: "Composer text did not match" });
	});

	it.each(["auto", "approved"] as const)("lets an unopened %s draft leave the inbox when it expires, and brings it back when recreated", async (approvalStatus) => {
		const seeded = await seed();
		const created = await createNotificationForUsers([seeded.user.id], {
			organizationId: seeded.org.id, type: "agent_message", title: "Prepare a draft",
			browserUrl: "https://x.com/ada/status/123", browserRunId: seeded.run.id,
		});
		const inbox = { organizationId: seeded.org.id, userId: seeded.user.id };
		const activityCard = async () => (await listOrgActivity({ ...inbox, ownerSlug: seeded.org.slug, includeRuns: false }))
			.items.find(item => item.notification_id === created.eventId);
		expect(await getUnreadCount(seeded.org.id, seeded.user.id)).toBe(1);

		const card = await createTestEvent({
			organization_id: seeded.org.id, title: "Prepare reply", content: "Synthetic draft", semantic_type: "operation",
		});
		await sql`UPDATE events SET run_id = ${seeded.run.id}, interaction_type = 'approval', interaction_status = 'approved' WHERE id = ${card.id}`;
		await sql`UPDATE runs SET approval_status = ${approvalStatus}, expires_at = NOW() - interval '1 minute' WHERE id = ${seeded.run.id}`;
		// Settled from its deadline, before and after the sweep records it.
		for (const status of ["pending", "timeout"]) {
			if (status === "timeout") await reapStaleRuns();
			const [run] = await sql`SELECT status FROM runs WHERE id = ${seeded.run.id}`;
			expect(run.status).toBe(status);
			expect(await getUnreadCount(seeded.org.id, seeded.user.id)).toBe(0);
			expect((await listNotifications({ ...inbox, attentionOnly: true })).notifications).toEqual([]);
			const expired = { state: "expired", error_message: expect.stringContaining("expired before the page was opened") };
			expect((await listNotifications(inbox)).notifications[0]).toMatchObject({ is_read: true, browser_handoff: expired });
			expect(await activityCard()).toMatchObject({ unread: false, browser_handoff: expired });
		}

		await sql`UPDATE notification_targets SET read_at = now() WHERE event_id = ${created.eventId}`;
		const app = appFor(seeded.user.id, seeded.org.id);
		const recreated = await (await app.request(`/notifications/${created.eventId}/browser-handoff/recreate`, { method: "POST" })).json() as { browser_handoff: { run_id: number } };
		expect(await activityCard()).toMatchObject({ unread: true, browser_handoff: { state: "ready" } });
		// Opened this time, but the box could not be filled: its reader has to know.
		expect((await request(app, "chrome-mini", recreated.browser_handoff.run_id, "https://x.com/ada/status/123")).status).toBe(200);
		await sql`UPDATE runs SET status = 'timeout', error_message = 'worker_heartbeat_lost' WHERE id = ${recreated.browser_handoff.run_id}`;
		expect(await getUnreadCount(seeded.org.id, seeded.user.id)).toBe(1);
		expect(await activityCard()).toMatchObject({ browser_handoff: { state: "expired", error_message: "worker_heartbeat_lost" } });
	});

	it("withdraws a waiting draft when its owner dismisses the notice, but not one already opened", async () => {
		const seeded = await seed();
		const app = appFor(seeded.user.id, seeded.org.id);
		const draftNotice = async (userId: string) => (await createNotificationForUsers([userId], {
			organizationId: seeded.org.id, type: "agent_message", title: "Prepare a draft",
			browserUrl: "https://x.com/ada/status/123", browserRunId: seeded.run.id,
		})).eventId;
		const dismiss = async (asUser: string, eventId: number | null) =>
			expect((await appFor(asUser, seeded.org.id).request(`/notifications/${eventId}`, { method: "DELETE" })).status).toBe(200);
		const draft = async () => (await sql`SELECT status, activated_at, completed_at FROM runs WHERE id = ${seeded.run.id}`)[0];

		// Someone else clearing their copy leaves the owner's draft waiting.
		const other = await createTestUser({ email: `page-activation-copy-${Date.now()}@test.com` });
		await dismiss(other.id, await draftNotice(other.id));
		expect(await draft()).toMatchObject({ status: "pending" });

		await dismiss(seeded.user.id, await draftNotice(seeded.user.id));
		expect(await draft()).toMatchObject({ status: "cancelled", activated_at: null, completed_at: expect.any(Date) });
		expect(await (await request(app, "chrome-mini", seeded.run.id, "https://x.com/ada/status/123")).json()).toEqual({ status: "unavailable" });

		await sql`UPDATE runs SET status = 'pending', completed_at = NULL, error_message = NULL WHERE id = ${seeded.run.id}`;
		expect(await (await request(app, "chrome-mini", seeded.run.id, "https://x.com/ada/status/123")).json()).toEqual({ status: "activated" });
		await dismiss(seeded.user.id, await draftNotice(seeded.user.id));
		expect(await draft()).toMatchObject({ status: "pending", completed_at: null });
	});

	async function ownBrowserDraft(approvalStatus: "auto" | "approved" = "auto", otherRecipients: string[] = []) {
		const seeded = await seed();
		const page = "https://x.com/ada/status/123";
		const card = await createTestEvent({
			organization_id: seeded.org.id, title: "Prepare reply", content: "Synthetic draft", semantic_type: "operation",
		});
		await sql`UPDATE events SET run_id = ${seeded.run.id}, interaction_type = 'approval', interaction_status = 'approved' WHERE id = ${card.id}`;
		await sql`UPDATE runs SET approval_status = ${approvalStatus} WHERE id = ${seeded.run.id}`;
		const notice = async (userId: string, ...otherUserIds: string[]) => (await createNotificationForUsers([userId, ...otherUserIds], {
			organizationId: seeded.org.id, type: "agent_message", title: "Prepare a draft",
			browserUrl: page, browserRunId: seeded.run.id,
		})).eventId;
		const own = await notice(seeded.user.id, ...otherRecipients);
		const phone = appFor(seeded.user.id, seeded.org.id, undefined, "phone");
		const send = (body: object, app = phone, id = own) => app.request(`/notifications/${id}/read`, {
			method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ draft: body }),
		});
		const say = async (state: string, app = phone, change: object = {}) =>
			(await (await send({ run_id: seeded.run.id, url: page, state, ...change }, app)).json() as { success: boolean }).success;
		const run = async () => (await sql`SELECT status, approval_status, claimed_by, activated_at, action_output FROM runs WHERE id = ${seeded.run.id}`)[0];
		const handoff = async () => (await listNotifications({ organizationId: seeded.org.id, userId: seeded.user.id })).notifications[0]?.browser_handoff;
		const chrome = async () => (await (await request(phone, "chrome-mini", seeded.run.id, page)).json() as { status: string }).status;
		return { ...seeded, runId: seeded.run.id, page, own, phone, notice, send, say, run, handoff, chrome };
	}

	it.each(["auto", "approved"] as const)("lets its owner's own browser claim, give back and finish an %s draft", async (approvalStatus) => {
		const d = await ownBrowserDraft(approvalStatus);
		expect(await d.say("filling")).toBe(true);
		expect(await d.handoff()).toMatchObject({ state: "preparing" });
		expect((await d.phone.request(`/notifications/${d.own}/browser-handoff/recreate`, { method: "POST" })).status).toBe(409);
		// Nobody else fills it meanwhile: not Chrome, another tab, or another sign-in.
		const laptop = appFor(d.user.id, d.org.id, undefined, "laptop");
		expect(await d.chrome()).toBe("unavailable");
		for (const state of ["filling", "filled", "failed"]) expect(await d.say(state, laptop)).toBe(false);
		expect(await d.say("filling")).toBe(false);

		expect(await d.say("failed")).toBe(true);
		expect(await d.run()).toMatchObject({ status: "pending", claimed_by: null });
		expect(await d.handoff()).toMatchObject({ state: "ready" });
		expect(await d.say("filled")).toBe(false);

		expect(await d.say("filling")).toBe(true);
		expect(await d.say("filled")).toBe(true);
		expect(await d.run()).toMatchObject({ status: "completed", action_output: { prepared: true, submitted: false } });
		expect(await d.handoff()).toMatchObject({ state: "completed" });
		expect(await getUnreadCount(d.org.id, d.user.id)).toBe(0);
		// Taking it off the list keeps what happened.
		for (const state of ["filling", "filled", "failed"]) expect(await d.say(state)).toBe(false);
		expect((await d.phone.request(`/notifications/${d.own}`, { method: "DELETE" })).status).toBe(200);
		expect(await d.run()).toMatchObject({ status: "completed" });
	});

	it.each([
		{ state: "filled", shared: false },
		{ state: "failed", shared: false },
		{ state: "filled", shared: true },
		{ state: "failed", shared: true },
	] as const)("lets only the claiming browser report $state after the notice is dismissed (shared: $shared)", async ({ state, shared }) => {
		const other = await createTestUser({ email: `page-dismissed-${Date.now()}@test.com` });
		const d = await ownBrowserDraft("approved", shared ? [other.id] : []);
		expect(await d.say("filling")).toBe(true);
		expect((await d.phone.request(`/notifications/${d.own}`, { method: "DELETE" })).status).toBe(200);
		expect(await d.run()).toMatchObject({ status: "running" });
		const elsewhere = await createTestOrganization({ name: "Other browser workspace" });
		for (const app of [
			appFor(d.user.id, d.org.id, undefined, "laptop"),
			appFor(other.id, d.org.id, undefined, "phone"),
			appFor(d.user.id, elsewhere.id, undefined, "phone"),
		]) expect(await d.say(state, app)).toBe(false);
		expect(await d.say(state, d.phone, { url: `${d.page}?other` })).toBe(false);
		expect(await d.say(state)).toBe(true);
		// Given back, it is withdrawn: its owner no longer wants it offered.
		expect(await d.run()).toMatchObject({ status: state === "filled" ? "completed" : "cancelled" });
		expect(await d.chrome()).toBe("unavailable");
		expect(await sql`SELECT user_id FROM notification_targets WHERE browser_run_id = ${d.runId}`)
			.toEqual(shared ? [{ user_id: other.id }] : []);
		expect(await d.say(state)).toBe(false);
		expect(await d.say("filling")).toBe(false);
	});

	it("keeps a draft its owner's own browser opened but never finished", async () => {
		const d = await ownBrowserDraft();
		expect(await d.say("filling")).toBe(true);
		await sql`UPDATE runs SET claimed_at = NOW() - interval '1 day', last_heartbeat_at = NOW() - interval '1 day' WHERE id = ${d.runId}`;
		await reapStaleRuns();
		expect(await d.run()).toMatchObject({ status: "timeout" });
		expect(await d.handoff()).toMatchObject({ state: "expired", error_message: expect.stringContaining("could not be populated") });
		await sql`UPDATE notification_targets SET read_at = NULL WHERE event_id = ${d.own}`;
		expect(await getUnreadCount(d.org.id, d.user.id)).toBe(1);
	});

	it("lets only the owner's signed-in browser claim a draft, for its exact page and while it waits", async () => {
		const d = await ownBrowserDraft();
		const body = { run_id: d.runId, url: d.page, state: "filling" };
		for (const wrong of [{}, { ...body, url: undefined }, { ...body, run_id: "1" }, { ...body, url: "javascript:1" }, { ...body, state: "sent" }]) {
			expect((await d.send(wrong)).status).toBe(400);
		}
		// A token has no browser of its own.
		expect((await d.send(body, appFor(d.user.id, d.org.id))).status).toBe(403);
		const other = await createTestUser({ email: `page-filled-${Date.now()}@test.com` });
		const copy = await d.notice(other.id);
		expect(await (await d.send(body, appFor(other.id, d.org.id, undefined, "other"), copy)).json()).toEqual({ success: false });
		expect(await d.say("filling", d.phone, { url: `${d.page}?s=20` })).toBe(false);
		expect(await d.say("filling", d.phone, { run_id: d.runId + 1 })).toBe(false);
		await sql`UPDATE runs SET expires_at = NOW() - interval '1 minute' WHERE id = ${d.runId}`;
		expect(await d.say("filling")).toBe(false);
		await sql`UPDATE runs SET expires_at = NOW() + interval '1 hour' WHERE id = ${d.runId}`;
		await sql`UPDATE connections SET error_message = ${DEVICE_MOVED_TOMBSTONE} WHERE id = ${d.connection.id}`;
		expect(await d.say("filling")).toBe(false);
		await sql`UPDATE connections SET error_message = NULL WHERE id = ${d.connection.id}`;
		expect(await d.chrome()).toBe("activated");
		expect(await d.say("filling")).toBe(false);
		expect(await d.run()).toMatchObject({ status: "pending", claimed_by: null });
	});

	it.each([
		{ effect: "deny", status: "cancelled", approval_status: "rejected" },
		{ effect: "approval", status: "pending", approval_status: "pending" },
	] as const)("applies the current $effect policy before an own browser fills", async ({ effect, ...left }) => {
		const d = await ownBrowserDraft();
		await upsertEntityApprovalPolicy(d.org.id, { resourceClass: "connector_action", connectorKey: "x", effects: { execute: effect } });
		expect(await d.say("filling")).toBe(false);
		expect(await d.run()).toMatchObject({ ...left, claimed_by: null });
	});

	it("runs the real Chrome activation entry through the server handler with exact query identity", async () => {
		const seeded = await seed();
		await sql`UPDATE runs SET activation_target_urls = ARRAY['https://example.test/item?id=111']::text[] WHERE id = ${seeded.run.id}`;
		const app = appFor(seeded.user.id, seeded.org.id);
		const local: Record<string, unknown> = {
			"owletto.gatewayUrl": "https://gateway.example.test",
			"owletto.workerId": "chrome-mini",
			"owletto.accessToken": "synthetic-token",
		};
		const area = (store: Record<string, unknown>) => ({
			get: async (keys: string | string[]) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(key => [key, store[key]])),
			set: async (values: Record<string, unknown>) => { Object.assign(store, values); },
		});
		const chrome = {
			storage: { local: area(local), session: area({}) },
			debugger: { getTargets: async () => [{ type: "page", tabId: 17, id: "synthetic-target" }] },
			action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
			tabs: { query: async () => [], get: async (id: number) => ({ id, groupId: -1, windowId: 1 }) },
			tabGroups: { query: async () => [] },
		};
		(globalThis as any).chrome = chrome;
		let calls = 0;
		try {
			await replacePageActivations(chrome, [{ run_id: seeded.run.id, urls: ["https://example.test/item?id=111"] }]);
			const fetchServer = async (_url: string, init: RequestInit) => { calls++; return app.request("/activate", init); };
			expect(await activateMatchingPage(chrome, { id: 17, active: true, url: "https://example.test/item?id=222" }, fetchServer)).toBe(false);
			expect(calls).toBe(0);
			// Even an old client that mistakenly matches locally cannot unlock it.
			expect(await (await request(app, "chrome-mini", seeded.run.id, "https://example.test/item?id=222")).json()).toEqual({ status: "unavailable" });
			expect(await activateMatchingPage(chrome, { id: 17, active: true, url: "https://EXAMPLE.TEST:443/item?id=111" }, fetchServer)).toBe(true);
			expect(calls).toBe(1);
			const [activated] = await sql`SELECT run_metadata FROM runs WHERE id = ${seeded.run.id}`;
			expect(activated.run_metadata.page_activation_url).toBe("https://example.test/item?id=111");
		} finally { delete (globalThis as any).chrome; }
	});

	it.each(["expired", "wrong-org", "wrong-device", "old-extension", "unmarked", "invalid-url"])("keeps the %s activation guard closed", async (scenario) => {
		const seeded = await seed();
		if (scenario === "expired") await sql`UPDATE runs SET expires_at = NOW() - interval '1 second' WHERE id = ${seeded.run.id}`;
		if (scenario === "unmarked") await sql`UPDATE runs SET run_metadata = NULL WHERE id = ${seeded.run.id}`;
		if (scenario === "old-extension") await sql`UPDATE device_workers SET app_version = '0.6.0' WHERE id = ${seeded.workers[0].id}`;
		// Scope is the device's placement (home, pins), not the token's org: a run
		// in a workspace the device is neither homed nor pinned in stays closed.
		if (scenario === "wrong-org") {
			const other = await createTestOrganization({ name: "Elsewhere" });
			await sql`UPDATE runs SET organization_id = ${other.id} WHERE id = ${seeded.run.id}`;
		}
		const response = await request(appFor(seeded.user.id, scenario === "wrong-org" ? "synthetic-other-org" : seeded.org.id, scenario === "wrong-device" ? "synthetic-other-device" : undefined), "chrome-mini", seeded.run.id, scenario === "invalid-url" ? "file:///tmp/example" : "https://x.com/ada/status/123");
		expect(await response.json()).not.toEqual({ status: "activated" });
		const [row] = await sql`SELECT activated_at FROM runs WHERE id = ${seeded.run.id}`;
		expect(row.activated_at).toBeNull();
	});

	it("only activates a queued operation in its selected browser", async () => {
		const seeded = await seed();
		const mini = seeded.workers.find(worker => worker.worker_id === "chrome-mini")!;
		await sql`UPDATE runs SET target_device_worker_id = ${mini.id}::uuid WHERE id = ${seeded.run.id}`;
		const app = appFor(seeded.user.id, seeded.org.id);
		expect(await (await request(app, "chrome-book", seeded.run.id, "https://x.com/ada/status/123")).json()).toEqual({ status: "unavailable" });
		expect(await (await request(app, "chrome-mini", seeded.run.id, "https://x.com/ada/status/123")).json()).toMatchObject({ status: "activated" });
	});

	it("retires lossy pending state repeat-safely and refuses recreation from its stripped target", async () => {
		const seeded = await seed();
		const created = await createNotificationForUsers([seeded.user.id], {
			organizationId: seeded.org.id, type: "agent_message", title: "Synthetic draft", body: "Draft",
			browserUrl: "https://x.com/ada/status/123", browserRunId: seeded.run.id,
		});
		await sql`UPDATE runs SET run_metadata = NULL WHERE id = ${seeded.run.id}`;
		// Still pending, as an old replica would have written it mid-rollout: the
		// card must already refuse to promise a page visit that cannot activate.
		const beforeRetirement = await listNotifications({ organizationId: seeded.org.id, userId: seeded.user.id });
		expect(beforeRetirement.notifications[0]?.browser_handoff).toMatchObject({
			run_id: seeded.run.id, state: "expired",
			error_message: "The original page target was lost. Create a new draft with its full URL.",
		});
		const migration = readFileSync(new URL("../../../../../db/migrations/20260910020000_retire_lossy_page_activations.sql", import.meta.url), "utf8").split("-- migrate:down")[0];
		await sql.unsafe(migration);
		const [first] = await sql`SELECT status, completed_at, expires_at, error_message FROM runs WHERE id = ${seeded.run.id}`;
		await sql.unsafe(migration);
		const [second] = await sql`SELECT status, completed_at, expires_at, error_message FROM runs WHERE id = ${seeded.run.id}`;
		expect(second).toEqual(first);
		expect(first.status).toBe("failed");
		const response = await appFor(seeded.user.id, seeded.org.id).request(`/notifications/${created.eventId}/browser-handoff/recreate`, { method: "POST" });
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({ error: expect.stringContaining("original page target was lost") });
	});

	it("atomically lets the first matching browser win across devices", async () => {
		const seeded = await seed();
		const app = appFor(seeded.user.id, seeded.org.id);
		const [a, b] = await Promise.all([
			request(
				app,
				"chrome-mini",
				seeded.run.id,
				"https://x.com/ada/status/123",
			),
			request(
				app,
				"chrome-book",
				seeded.run.id,
				"https://x.com/ada/status/123",
			),
		]);
		const statuses = await Promise.all([a.json(), b.json()]);
		expect(statuses.map((body) => body.status).sort()).toEqual([
			"activated",
			"unavailable",
		]);
		const [row] = await sql<{
			activated_at: Date | null;
			activated_by_device_worker_id: string | null;
			activation_tab_id: number | null;
		}>`
			SELECT activated_at, activated_by_device_worker_id, activation_tab_id
			FROM runs WHERE id = ${seeded.run.id}
		`;
		expect(row.activated_at).not.toBeNull();
		expect(row.activation_tab_id).toBe(17);
		expect(seeded.workers.map((worker) => worker.id)).toContain(
			row.activated_by_device_worker_id,
		);
	});

	it("does not consume a run for a different page", async () => {
		const seeded = await seed();
		const response = await request(
			appFor(seeded.user.id, seeded.org.id),
			"chrome-mini",
			seeded.run.id,
			"https://x.com/home",
		);
		await expect(response.json()).resolves.toEqual({ status: "unavailable" });
		const [row] = await sql<{ activated_at: Date | null }>`
			SELECT activated_at FROM runs WHERE id = ${seeded.run.id}
		`;
		expect(row.activated_at).toBeNull();
	});

	it("does not reveal or activate another member's page draft", async () => {
		const seeded = await seed();
		const other = await createTestUser({
			email: `page-activation-other-${Date.now()}@test.com`,
		});
		await sql`
			INSERT INTO member (id, "organizationId", "userId", role, "createdAt")
			VALUES (${`member-other-${Date.now()}`}, ${seeded.org.id}, ${other.id}, 'member', NOW())
		`;
		await sql`
			INSERT INTO device_workers (
				user_id, worker_id, platform, capabilities, organization_id, last_seen_at, app_version
			) VALUES (
				${other.id}, 'chrome-other', 'chrome-extension',
				${sql.json(["browser.debugger"])}, ${seeded.org.id}, NOW(), '0.6.1'
			)
		`;
		const poll = await post("/api/workers/poll", {
			body: {
				worker_id: "chrome-other",
				platform: "chrome-extension",
				app_version: "0.6.1",
				capabilities: { "browser.debugger": true },
			},
		});
		expect(poll.status).toBe(200);
		await expect(poll.json()).resolves.toMatchObject({ page_activations: [] });
		const activation = await request(
			appFor(other.id, seeded.org.id),
			"chrome-other",
			seeded.run.id,
			"https://x.com/ada/status/123",
		);
		await expect(activation.json()).resolves.toEqual({ status: "unavailable" });
	});

	it("returns URL-only hints to Chrome without letting the extension claim the parked run", async () => {
		const seeded = await seed();
		const response = await post("/api/workers/poll", {
			body: {
				worker_id: "chrome-mini",
				platform: "chrome-extension",
				app_version: "0.6.1",
				capabilities: { "browser.debugger": true },
			},
		});
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toMatchObject({
			page_activations: [
				{
					run_id: seeded.run.id,
					urls: ["https://x.com/ada/status/123"],
				},
			],
		});
		const [row] = await sql<{ status: string; claimed_by: string | null }>`
			SELECT status, claimed_by FROM runs WHERE id = ${seeded.run.id}
		`;
		expect(row).toEqual({ status: "pending", claimed_by: null });
	});

	it("includes a page activation created while the poll was held open", async () => {
		const seeded = await seed();
		// The handler reads activations once before it parks. A hold that answers
		// from that snapshot drops every activation raised during the hold, and
		// the extension REPLACES its cached hints from this field — so the hint
		// would be lost entirely rather than merely arriving late.
		const held = post("/api/workers/poll", {
			body: {
				worker_id: "chrome-mini",
				platform: "chrome-extension",
				app_version: "0.6.1",
				capabilities: { "browser.debugger": true },
				wait_seconds: 1,
			},
		});
		await new Promise((resolve) => setTimeout(resolve, 300));
		const [late] = await sql<{ id: number }>`
			INSERT INTO runs (
				organization_id, run_type, connection_id, connector_key, action_key,
				action_input, approval_status, status, created_at, expires_at,
				activation_kind, activation_target_urls, created_by_user_id, run_metadata, policy_principal_kind
			) VALUES (
				${seeded.org.id}, 'action', ${seeded.connection.id}, 'x', 'prepare_reply',
				${sql.json({ body: "raised mid-hold" })}, 'auto', 'pending', NOW(), NOW() + interval '1 day',
				'page_visit', ARRAY['https://x.com/ada/status/456']::text[], ${seeded.user.id},
				${sql.json({ page_activation_identity: "exact" })}, 'user'
			)
			RETURNING id
		`;
		const body = (await (await held).json()) as {
			page_activations: Array<{ run_id: number }>;
		};
		expect(body.page_activations.map((hint) => hint.run_id)).toContain(late.id);
	});

	it("runs the activated parent on the fleet without changing the winning device", async () => {
		const seeded = await seed();
		const activation = await request(
			appFor(seeded.user.id, seeded.org.id),
			"chrome-book",
			seeded.run.id,
			"https://x.com/ada/status/123",
		);
		await expect(activation.json()).resolves.toEqual({ status: "activated" });

		const pinnedBrowserPoll = await post("/api/workers/poll", {
			body: {
				worker_id: "chrome-mini",
				platform: "chrome-extension",
				app_version: "0.6.1",
				capabilities: { "browser.debugger": true },
			},
		});
		expect(pinnedBrowserPoll.status).toBe(200);
		const pinnedBrowserBody = await pinnedBrowserPoll.json();
		expect(pinnedBrowserBody).toMatchObject({
			page_activations: [],
		});
		expect(pinnedBrowserBody).not.toHaveProperty("run_id");
		const fleetPoll = await post("/api/workers/poll", {
			body: {
				worker_id: "fleet-page-activation",
				capabilities: {},
			},
		});
		expect(fleetPoll.status).toBe(200);
		await expect(fleetPoll.json()).resolves.toMatchObject({
			run_id: seeded.run.id,
			run_type: "action",
		});
		const [row] = await sql<{
			status: string;
			claimed_by: string | null;
			activated_by_device_worker_id: string | null;
		}>`
			SELECT status, claimed_by, activated_by_device_worker_id
			FROM runs WHERE id = ${seeded.run.id}
		`;
		expect(row).toMatchObject({
			status: "running",
			claimed_by: "fleet-page-activation",
			activated_by_device_worker_id: seeded.workers[1]?.id,
		});
	});

	it("requires live Chrome verification and refuses navigation to a different target", async () => {
		const seeded = await seed();
		await sql`UPDATE device_workers SET app_version = '9.9.0' WHERE organization_id = ${seeded.org.id}`;
		const mini = seeded.workers.find(
			(worker) => worker.worker_id === "chrome-mini",
		);
		await sql`
			UPDATE runs
			SET status = 'running',
			    activated_at = NOW(),
			    activated_by_device_worker_id = ${mini?.id}::uuid,
			    activation_tab_id = 23
			WHERE id = ${seeded.run.id}
		`;
		const navigation = await dispatchChromeActionToExtension({
			organizationId: seeded.org.id,
			parentRunId: seeded.run.id,
			actionKey: "navigate",
			actionInput: { url: "https://x.com/ada/status/123" },
		});
		// No online Chrome is seeded: the gateway must not manufacture success
		// from the stored tab id without asking the extension about its live URL.
		expect(navigation.status).toBe("failed");
		const wrongPage = await dispatchChromeActionToExtension({
			organizationId: seeded.org.id,
			parentRunId: seeded.run.id,
			actionKey: "navigate",
			actionInput: { url: "https://x.com/home" },
		});
		expect(wrongPage).toMatchObject({
			status: "failed",
			error_message: expect.stringContaining("may not navigate"),
		});
	});

	it("rejects a page-required navigate until its parent runs from an exact page visit", async () => {
		const seeded = await seed();
		await sql`UPDATE device_workers SET app_version = '9.9.0' WHERE organization_id = ${seeded.org.id}`;
		const navigate = () => dispatchChromeActionToExtension({
			organizationId: seeded.org.id,
			parentRunId: seeded.run.id,
			actionKey: "navigate",
			actionInput: {
				url: "https://x.com/ada/status/123",
				require_page_activation: true,
				new_tab: true,
			},
		});
		expect(await navigate()).toEqual({
			status: "failed",
			error_message:
				"The parent connector run is no longer authorized to execute.",
		});
		// Running, but no user-owned tab activated it.
		await sql`UPDATE runs SET status = 'running' WHERE id = ${seeded.run.id}`;
		expect(await navigate()).toEqual({
			status: "failed",
			error_message:
				"This browser operation requires an exact user page visit before it can run.",
		});
		const childRuns = await sql<{ count: number }[]>`
			SELECT count(*)::int AS count FROM runs WHERE connector_key = 'chrome'
		`;
		expect(childRuns[0]?.count).toBe(0);
	});

	it("creates a durable parked operation instead of entering inline execution", async () => {
		const seeded = await seed();
		const request = {
			organizationId: seeded.org.id,
			connectionId: seeded.connection.id,
			connectorKey: "x",
			operationKey: "prepare_reply",
			operationInput: {
				tweet_url: "https://x.com/grace/status/456",
				body: "Draft",
			},
			idempotencyKey: "page-activation-replay",
			approvalMode: "inline",
			policyPrincipalKind: "user",
			activation: {
				kind: "page_visit",
				urls: ["https://x.com/grace/status/456"],
				expiresInSeconds: 86_400,
			},
		} as const;
		const created = await createConnectorOperationRun(request);
		expect(created.status).toBe("pending");
		await expect(createConnectorOperationRun(request)).resolves.toMatchObject({
			runId: created.runId,
			created: false,
			status: "pending",
		});
		await expect(
			createConnectorOperationRun({
				...request,
				activation: {
					...request.activation,
					urls: ["https://x.com/grace/status/999"],
				},
			}),
		).rejects.toThrow("already bound to a different request");
		const [row] = await sql<{
			status: string;
			activation_kind: string | null;
			activation_target_urls: string | string[];
		}>`
			SELECT status, activation_kind, activation_target_urls
			FROM runs WHERE id = ${created.runId}
		`;
		expect(row.status).toBe("pending");
		expect(row.activation_kind).toBe("page_visit");
		expect(String(row.activation_target_urls)).toContain(
			"https://x.com/grace/status/456",
		);
	});

	it("refuses to park an operation that must execute on a device", async () => {
		const seeded = await seed();
		await expect(
			createConnectorOperationRun({
				organizationId: seeded.org.id,
				connectionId: seeded.connection.id,
				connectorKey: "x",
				operationKey: "prepare_reply",
				operationInput: { body: "Draft" },
				approvalMode: "device",
				activation: {
					kind: "page_visit",
					urls: ["https://x.com/ada/status/123"],
					expiresInSeconds: 86_400,
				},
			}),
		).rejects.toThrow("Page activation requires a server-executed connector operation");
	});

	it.each(["failed", "timeout", "cancelled"] as const)("recreates a %s browser handoff through notifications and the shared activity feed", async (status) => {
		const seeded = await seed();
		const agent = await createTestAgent({ organizationId: seeded.org.id, agentId: "page-draft-agent" });
		await sql`UPDATE runs SET policy_principal_kind = 'agent', policy_principal_id = ${agent.agentId} WHERE id = ${seeded.run.id}`;
		const ctx = {
			organizationId: seeded.org.id,
			userId: seeded.user.id,
			memberRole: "owner",
			isAuthenticated: true,
			tokenType: "oauth",
			scopedToOrg: false,
			allowCrossOrg: true,
			scopes: ["mcp:admin"],
			sourceContext: null,
		} as ToolContext;
		await expect(
			notify(
				{
					action: "send",
					title: "Mismatched draft",
					browser_url: "https://x.com/home",
					browser_handoff_run_id: seeded.run.id,
				},
				{} as never,
				ctx,
			),
		).rejects.toThrow("must match the linked page-activation run");
		const createdNotification = (await notify(
			{
				action: "send",
				title: "Draft ready for Ada on X",
				body: "Draft: Hello",
				resource_url: `/${seeded.org.slug}/memory?content_ids=1`,
				browser_url: "https://x.com/ada/status/123",
				browser_handoff_run_id: seeded.run.id,
			},
			{} as never,
			ctx,
		)) as { event_id: number };
		const listed = await listNotifications({
			organizationId: seeded.org.id,
			userId: seeded.user.id,
		});
		expect(listed.notifications[0]?.browser_url).toBe(
			"https://x.com/ada/status/123",
		);
		expect(listed.notifications[0]?.browser_handoff).toMatchObject({
			run_id: seeded.run.id,
			state: "ready",
		});
		const activity = await listOrgActivity({
			organizationId: seeded.org.id,
			userId: seeded.user.id,
			ownerSlug: seeded.org.slug,
			includeRuns: false,
		});
		expect(activity.items[0]?.browser_url).toBe("https://x.com/ada/status/123");
		expect(activity.items[0]?.browser_handoff).toMatchObject({
			run_id: seeded.run.id,
			state: "ready",
		});

		await sql`
			UPDATE runs
			SET status = ${status},
			    error_message = 'Composer controls changed',
			    activated_at = NOW(),
			    activated_by_device_worker_id = ${seeded.workers[0]?.id}::uuid,
			    activation_tab_id = 17,
			    completed_at = NOW(),
			    expires_at = NOW() - interval '1 minute'
			WHERE id = ${seeded.run.id}
		`;
		const expired = await listNotifications({
			organizationId: seeded.org.id,
			userId: seeded.user.id,
		});
		expect(expired.notifications[0]?.browser_handoff).toMatchObject({
			run_id: seeded.run.id,
			state: "expired",
			error_message: "Composer controls changed",
		});

		const recreatePath = `/notifications/${createdNotification.event_id}/browser-handoff/recreate`;
		const recreateApp = appFor(seeded.user.id, seeded.org.id);
		const recreateResponses = await Promise.all([
			recreateApp.request(recreatePath, { method: "POST" }),
			recreateApp.request(recreatePath, { method: "POST" }),
		]);
		expect(recreateResponses.map((response) => response.status)).toEqual([
			200, 200,
		]);
		const recreatedResults = (await Promise.all(
			recreateResponses.map((response) => response.json()),
		)) as Array<{
			browser_url: string;
			browser_handoff: { run_id: number; state: string };
		}>;
		expect(recreatedResults[1]?.browser_handoff.run_id).toBe(
			recreatedResults[0]?.browser_handoff.run_id,
		);
		const recreated = recreatedResults[0]!;
		expect(recreated).toMatchObject({
			browser_url: "https://x.com/ada/status/123",
			browser_handoff: { state: "ready" },
		});
		expect(recreated.browser_handoff.run_id).not.toBe(seeded.run.id);
		const [target] = await sql<{ browser_run_id: number }>`
			SELECT browser_run_id
			FROM notification_targets
			WHERE event_id = ${createdNotification.event_id}
			  AND user_id = ${seeded.user.id}
		`;
		expect(target?.browser_run_id).toBe(recreated.browser_handoff.run_id);
		const [requester] = await sql`SELECT policy_principal_kind, policy_principal_id FROM runs WHERE id = ${recreated.browser_handoff.run_id}`;
		expect(requester).toMatchObject({ policy_principal_kind: "agent", policy_principal_id: agent.agentId });
		const recreatedList = await listNotifications({
			organizationId: seeded.org.id,
			userId: seeded.user.id,
		});
		expect(recreatedList.notifications[0]?.browser_handoff).toMatchObject({
			run_id: recreated.browser_handoff.run_id,
			state: "ready",
		});
		for (const effect of ["deny", "approval"] as const) {
			await upsertEntityApprovalPolicy(seeded.org.id, { resourceClass: "connector_action", connectorKey: "x", effects: { execute: effect } });
			const refused = await recreateApp.request(recreatePath, { method: "POST" });
			expect(refused.status).toBe(409);
			expect(await refused.json()).toMatchObject({ error: expect.stringContaining(effect === "deny" ? "blocks" : "requires approval") });
		}
		await upsertEntityApprovalPolicy(seeded.org.id, { resourceClass: "connector_action", connectorKey: "x", effects: { execute: "auto" } });

		await sql`
			UPDATE runs
			SET status = 'running',
			    activated_at = NOW(),
			    activated_by_device_worker_id = ${seeded.workers[0]?.id}::uuid,
			    activation_tab_id = 29
			WHERE id = ${recreated.browser_handoff.run_id}
		`;
		const preparingList = await listNotifications({
			organizationId: seeded.org.id,
			userId: seeded.user.id,
		});
		expect(preparingList.notifications[0]?.browser_handoff).toMatchObject({
			run_id: recreated.browser_handoff.run_id,
			state: "preparing",
		});
		const preparingResponse = await appFor(
			seeded.user.id,
			seeded.org.id,
		).request(
			`/notifications/${createdNotification.event_id}/browser-handoff/recreate`,
			{ method: "POST" },
		);
		expect(preparingResponse.status).toBe(409);
		await expect(preparingResponse.json()).resolves.toMatchObject({
			error: expect.stringContaining("already activated"),
		});
	});

	it("reports a browser handoff with no linked run as expired, with nothing to retry", async () => {
		const seeded = await seed();
		const created = await createNotificationForUsers([seeded.user.id], {
			organizationId: seeded.org.id,
			type: "agent_message",
			title: "Draft ready for Ada on X",
			body: "Draft: Hello",
			browserUrl: "https://x.com/ada/status/123",
		});
		const listed = await listNotifications({
			organizationId: seeded.org.id,
			userId: seeded.user.id,
		});
		expect(listed.notifications[0]?.browser_handoff).toMatchObject({
			run_id: null,
			state: "expired",
		});
		// There is no saved action input to rebuild from, so the state's message
		// must not offer a recreate the endpoint can only answer with 404.
		expect(
			String(
				(listed.notifications[0]?.browser_handoff as { error_message: string })
					.error_message,
			),
		).not.toMatch(/recreate/i);
		if (created.eventId == null)
			throw new Error("Notification was not created");
		const missingResponse = await appFor(seeded.user.id, seeded.org.id).request(
			`/notifications/${created.eventId}/browser-handoff/recreate`,
			{ method: "POST" },
		);
		expect(missingResponse.status).toBe(404);
		await expect(missingResponse.json()).resolves.toEqual({
			error: "Browser handoff not found.",
		});
	});

	it("keeps an undismissed browser-handoff draft beyond the recent-window cap", async () => {
		const seeded = await seed();
		// An older undismissed draft that predates 55 newer notifications: the
		// recent-window slice would drop it, but an unopened draft
		// must stay in the lens regardless.
		//
		// Waiting and preparing drafts remain until filled or dismissed. A draft
		// with no linked run resolves `expired`; once read, it must not consume
		// an attention slot. Seed both a ready draft and an expired one here.
		await createNotificationForUsers([seeded.user.id], {
			organizationId: seeded.org.id,
			type: "agent_message",
			title: "Draft ready for Ada on X",
			body: "Draft: Hello",
			resourceUrl: `/${seeded.org.slug}/memory?content_ids=1`,
			browserUrl: "https://x.com/ada/status/123",
			browserRunId: seeded.run.id,
		});
		const [draft] = await sql<{ id: number }>`
			SELECT id FROM events ORDER BY id ASC LIMIT 1
		`;
		await createNotificationForUsers([seeded.user.id], {
			organizationId: seeded.org.id,
			type: "agent_message",
			title: "Draft ready for Grace on X",
			body: "Draft: Hi",
			resourceUrl: `/${seeded.org.slug}/memory?content_ids=2`,
			browserUrl: "https://x.com/grace/status/456",
		});
		const [deadDraft] = await sql<{ id: number }>`
			SELECT id FROM events ORDER BY id DESC LIMIT 1
		`;
		// Read, so the ONLY thing that could still pin it is its handoff state.
		// Left unread it would qualify as an ordinary unread card and the
		// expired/ready distinction under test would never be exercised.
		await sql`
			UPDATE notification_targets SET read_at = now()
			WHERE user_id = ${seeded.user.id} AND event_id = ${deadDraft.id}
		`;
		for (let i = 0; i < 55; i++) {
			await createNotificationForUsers([seeded.user.id], {
				organizationId: seeded.org.id,
				type: "agent_message",
				title: `Newer notification ${i}`,
				body: "noise",
				resourceUrl: `/${seeded.org.slug}/memory?content_ids=99`,
			});
		}
		// Backdate both drafts below the recent window (newest 50), still undismissed.
		await sql`
			UPDATE events
			SET created_at = created_at - interval '7 days'
			WHERE id IN (${draft.id}, ${deadDraft.id})
		`;
		const activity = await listOrgActivity({
			organizationId: seeded.org.id,
			userId: seeded.user.id,
			ownerSlug: seeded.org.slug,
			includeRuns: false,
			limit: 50,
		});
		expect(
			activity.items.some(
				(item) => item.browser_url === "https://x.com/ada/status/123",
			),
		).toBe(true);
		// The unlinkable draft resolves `expired`, so — already read — it falls
		// out of the window like any other settled card instead of holding a
		// slot forever.
		expect(
			activity.items.some(
				(item) => item.browser_url === "https://x.com/grace/status/456",
			),
		).toBe(false);
		// Respects the declared limit even when the undismissed draft is pinned.
		expect(activity.items.length).toBeLessThanOrEqual(50);
		// Items stay in chronological order (oldest first).
		const ats = activity.items.map((item) => new Date(item.at).getTime());
		expect([...ats].sort((a, b) => a - b)).toEqual(ats);
		// RawCard-only fields never leak to the public shape.
		for (const item of activity.items) {
			expect(item).not.toHaveProperty("atMs");
			expect(item).not.toHaveProperty("collapseKey");
			expect(item).not.toHaveProperty("itemsCollected");
		}
	});

	it("keeps an unread notification beyond the recent-window cap", async () => {
		const seeded = await seed();
		// The general contract the draft pin is one case of: anything that still
		// needs the reader stays reachable no matter how much newer activity
		// arrived. Before this, "Needs attention" was a filter over the newest N
		// activity cards, so an unread notification older than the window
		// vanished from the lens while the unread badge kept counting it.
		await createNotificationForUsers([seeded.user.id], {
			organizationId: seeded.org.id,
			type: "action_approval_needed",
			title: "Action \"manage_entity_schema\" needs approval",
			body: "Still undecided",
			resourceUrl: `/${seeded.org.slug}/memory?content_ids=1`,
		});
		const [unreadOld] = await sql<{ id: number }>`
			SELECT id FROM events ORDER BY id DESC LIMIT 1
		`;
		for (let i = 0; i < 55; i++) {
			await createNotificationForUsers([seeded.user.id], {
				organizationId: seeded.org.id,
				type: "agent_message",
				title: `Newer notification ${i}`,
				body: "noise",
				resourceUrl: `/${seeded.org.slug}/memory?content_ids=99`,
			});
		}
		// Read every newer card, and backdate the unread one below the window.
		await sql`
			UPDATE notification_targets SET read_at = now()
			WHERE user_id = ${seeded.user.id} AND event_id <> ${unreadOld.id}
		`;
		await sql`
			UPDATE events SET created_at = created_at - interval '18 days'
			WHERE id = ${unreadOld.id}
		`;
		const activity = await listOrgActivity({
			organizationId: seeded.org.id,
			userId: seeded.user.id,
			ownerSlug: seeded.org.slug,
			includeRuns: false,
			limit: 10,
		});
		expect(activity.items.length).toBeLessThanOrEqual(10);
		expect(
			activity.items.some(
				(item) => item.notification_id === unreadOld.id && item.unread,
			),
		).toBe(true);
	});

	it("does not pin a settled notification past the window", async () => {
		const seeded = await seed();
		// The other half: a read notification with no undecided interaction is
		// history. Pinning it would spend one of the caller's `limit` slots
		// forever, which is what dead drafts used to do.
		await createNotificationForUsers([seeded.user.id], {
			organizationId: seeded.org.id,
			type: "agent_message",
			title: "Old settled message",
			body: "nothing to do",
			resourceUrl: `/${seeded.org.slug}/memory?content_ids=1`,
		});
		const [settledOld] = await sql<{ id: number }>`
			SELECT id FROM events ORDER BY id DESC LIMIT 1
		`;
		for (let i = 0; i < 55; i++) {
			await createNotificationForUsers([seeded.user.id], {
				organizationId: seeded.org.id,
				type: "agent_message",
				title: `Newer notification ${i}`,
				body: "noise",
				resourceUrl: `/${seeded.org.slug}/memory?content_ids=99`,
			});
		}
		await sql`
			UPDATE notification_targets SET read_at = now()
			WHERE user_id = ${seeded.user.id}
		`;
		await sql`
			UPDATE events SET created_at = created_at - interval '18 days'
			WHERE id = ${settledOld.id}
		`;
		const activity = await listOrgActivity({
			organizationId: seeded.org.id,
			userId: seeded.user.id,
			ownerSlug: seeded.org.slug,
			includeRuns: false,
			limit: 10,
		});
		expect(
			activity.items.some((item) => item.notification_id === settledOld.id),
		).toBe(false);
	});

	it.each(["draft", "approval"] as const)(
		"keeps a pending %s ahead of newer unread cards at a smaller response limit",
		async (kind) => {
			const seeded = await seed();
			let proposalId: number | undefined;
			if (kind === "approval") {
				await sql`UPDATE runs SET approval_status = 'pending' WHERE id = ${seeded.run.id}`;
				const proposal = await createTestEvent({
					organization_id: seeded.org.id,
					title: "Review proposal",
					content: "Synthetic proposal",
					semantic_type: "operation",
				});
				proposalId = proposal.id;
				await sql`
					UPDATE events SET run_id = ${seeded.run.id}, interaction_type = 'approval'
					WHERE id = ${proposalId}
				`;
			}
			await createNotificationForUsers([seeded.user.id], {
				organizationId: seeded.org.id,
				type: kind === "draft" ? "agent_message" : "action_approval_needed",
				title: "Pending decision",
				body: "Review this decision",
				browserUrl: kind === "draft" ? "https://x.com/ada/status/123" : undefined,
				browserRunId: kind === "draft" ? seeded.run.id : undefined,
				resourceType: kind === "approval" ? "event" : undefined,
				resourceId: proposalId == null ? undefined : String(proposalId),
			});
			await sql`
				UPDATE notification_targets SET read_at = now() WHERE user_id = ${seeded.user.id}
			`;
			for (let i = 0; i < 15; i++) {
				await createNotificationForUsers([seeded.user.id], {
					organizationId: seeded.org.id,
					type: "agent_message",
					title: `Unread notice ${i}`,
					body: "Unread history",
				});
			}
			const activity = await listOrgActivity({
				organizationId: seeded.org.id,
				userId: seeded.user.id,
				ownerSlug: seeded.org.slug,
				includeRuns: false,
				limit: 10,
			});
			expect(activity.items).toHaveLength(10);
			const decision = activity.items.find((item) => item.title === "Pending decision");
			expect(decision).toBeDefined();
			if (kind === "draft") expect(decision?.browser_handoff?.state).toBe("ready");
			else expect(decision?.interaction_status).toBe("pending");
		},
	);

	it.each(["missing run", "lost page identity"] as const)(
		"does not let drafts with %s exhaust the attention query budget",
		async (reason) => {
			const seeded = await seed();
			await createNotificationForUsers([seeded.user.id], {
				organizationId: seeded.org.id,
				type: "agent_message",
				title: "Old unread notice",
				body: "Still unread",
			});
			// Two ways a draft becomes unopenable, and both must be filtered in
			// SQL: no linked run at all, and a linked run whose exact page target
			// was never recorded (so page activation would reject it).
			const lostIdentity = reason === "lost page identity";
			if (lostIdentity) {
				await sql`UPDATE runs SET run_metadata = '{}'::jsonb WHERE id = ${seeded.run.id}`;
			}
			for (let i = 0; i < 55; i++) {
				await createNotificationForUsers([seeded.user.id], {
					organizationId: seeded.org.id,
					type: "agent_message",
					title: `Settled draft ${i}`,
					body: "Unavailable draft",
					browserRunId: lostIdentity ? seeded.run.id : undefined,
					browserUrl: `https://example.test/draft/${i}`,
				});
			}
			await sql`
				UPDATE notification_targets SET read_at = now()
				WHERE user_id = ${seeded.user.id} AND browser_url IS NOT NULL
			`;
			const activity = await listOrgActivity({
				organizationId: seeded.org.id,
				userId: seeded.user.id,
				ownerSlug: seeded.org.slug,
				includeRuns: false,
				limit: 10,
			});
			expect(activity.items.length).toBeLessThanOrEqual(10);
			expect(
				activity.items.some(
					(item) => item.title === "Old unread notice" && item.unread,
				),
			).toBe(true);
		},
	);

	it("holds the declared limit when the attention set alone fills it", async () => {
		const seeded = await seed();
		// The pinned cards can exhaust the budget on their own, and the filler
		// slice has to notice: `slice(-0)` is `slice(0)` — the WHOLE array — so a
		// spent budget used to append every settled card on top of the cap.
		for (let i = 0; i < 12; i++) {
			await createNotificationForUsers([seeded.user.id], {
				organizationId: seeded.org.id,
				type: "agent_message",
				title: `Unread ${i}`,
				body: "needs you",
				resourceUrl: `/${seeded.org.slug}/memory?content_ids=1`,
			});
		}
		for (let i = 0; i < 8; i++) {
			await createNotificationForUsers([seeded.user.id], {
				organizationId: seeded.org.id,
				type: "agent_message",
				title: `Settled ${i}`,
				body: "history",
				resourceUrl: `/${seeded.org.slug}/memory?content_ids=99`,
			});
		}
		// Read only the second batch, leaving 12 pinned unread cards against a
		// limit of 10 and 8 settled cards competing for a budget of zero.
		await sql`
			UPDATE notification_targets SET read_at = now()
			WHERE user_id = ${seeded.user.id}
			  AND event_id IN (SELECT id FROM events ORDER BY id DESC LIMIT 8)
		`;
		const activity = await listOrgActivity({
			organizationId: seeded.org.id,
			userId: seeded.user.id,
			ownerSlug: seeded.org.slug,
			includeRuns: false,
			limit: 10,
		});
		expect(activity.items.length).toBe(10);
		expect(activity.items.every((item) => item.unread)).toBe(true);
	});

	it("excludes browser-handoff drafts when the kind filter omits notifications", async () => {
		const seeded = await seed();
		await createNotificationForUsers([seeded.user.id], {
			organizationId: seeded.org.id,
			type: "agent_message",
			title: "Draft ready for Ada on X",
			body: "Draft: Hello",
			resourceUrl: `/${seeded.org.slug}/memory?content_ids=1`,
			browserUrl: "https://x.com/ada/status/123",
		});
		const activity = await listOrgActivity({
			organizationId: seeded.org.id,
			userId: seeded.user.id,
			ownerSlug: seeded.org.slug,
			includeRuns: false,
			kinds: ["sync"],
			limit: 50,
		});
		expect(
			activity.items.some(
				(item) => item.browser_url === "https://x.com/ada/status/123",
			),
		).toBe(false);
	});
});
