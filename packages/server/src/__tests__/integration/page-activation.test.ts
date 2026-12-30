import { readFileSync } from "node:fs";
import { activateMatchingPage, replacePageActivations } from "../../../../owletto/apps/chrome/page-activation.js";
import { Hono } from "hono";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../../index";
import { upsertEntityApprovalPolicy } from "../../authz/entity-policy";
import { restDeleteNotification, restRecreateBrowserHandoff } from "../../notifications/routes";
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
import { dispatchChromeActionToExtension } from "../../worker-api/dispatch-chrome-action";
import { activatePageRun } from "../../worker-api/page-activation";
import { cleanupTestDatabase, getTestDb } from "../setup/test-db";
import {
	createTestAgent,
	createTestConnectorDefinition,
	createTestEvent,
	createTestOrganization,
	createTestUser,
} from "../setup/test-fixtures";
import { post } from "../setup/test-helpers";
import { serveWorkerJobs } from "../setup/worker-poll";
import { CHROME, CHROME_HASH, VERSION as CHROME_VERSION } from "./connectors/browser-feed-read-fixture";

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

/** Both of the owner's browsers connected in the workspace, the draft bound to chrome-mini and its account. */
async function pairBothBrowsers(seeded: Awaited<ReturnType<typeof seed>>) {
	const { org, user, workers, connection, run } = seeded;
	await sql`UPDATE device_workers SET app_version = '9.9.0', connector_manifests = ${sql.json({
		chrome: { manifest: CHROME, manifest_hash: CHROME_HASH, received_at: new Date().toISOString() },
	})} WHERE organization_id = ${org.id}`;
	await sql`INSERT INTO connector_definitions
		(key, name, version, organization_id, status, runtime, required_capability, feeds_schema, actions_schema, auth_schema)
		VALUES ('chrome', 'Chrome', ${CHROME_VERSION}, ${org.id}, 'active', ${sql.json(CHROME.runtime!)}, 'browser.debugger', '{}'::jsonb,
			${sql.json(CHROME.actions_schema!)}, ${sql.json({ methods: [{ type: "none" }] })})`;
	await sql`INSERT INTO connector_versions (organization_id, connector_key, version, compiled_code_hash, source_path)
		VALUES (${org.id}, 'chrome', ${CHROME_VERSION}, ${CHROME_HASH}, ${`device-manifest://chrome-extension/chrome@${CHROME_VERSION}`})`;
	await upsertEntityApprovalPolicy(org.id, { resourceClass: "connector_action", connectorKey: "chrome", effects: { execute: "auto" } });
	for (const worker of workers) {
		await sql`INSERT INTO connections (organization_id, connector_key, slug, status, visibility, device_worker_id, created_by)
			VALUES (${org.id}, 'chrome', ${`browser-${worker.worker_id}`}, 'active', 'private', ${worker.id}::uuid, ${user.id})`;
	}
	const [mini, book] = ["chrome-mini", "chrome-book"].map((id) => workers.find((worker) => worker.worker_id === id)!);
	const [profile] = await sql<{ id: number }>`INSERT INTO auth_profiles
		(organization_id, slug, display_name, connector_key, profile_kind, status, auth_data, device_worker_id, created_by)
		VALUES (${org.id}, 'x-account', 'X account', 'x', 'browser_session', 'active', ${sql.json({ mode: "live", account_id: "ada" })}, ${mini.id}::uuid, ${user.id})
		RETURNING id`;
	await sql`UPDATE connector_definitions SET auth_schema = ${sql.json({ methods: [{ type: "browser", mode: "live" }] })},
		browser = ${sql.json({ origins: ["https://x.com"], accountProbe: { url: "https://x.com/settings/account", expression: "self_probe" } })}
		WHERE organization_id = ${org.id} AND key = 'x'`;
	await sql`UPDATE connections SET auth_profile_id = ${profile.id} WHERE id = ${connection.id}`;
	await sql`UPDATE runs SET target_device_worker_id = ${mini.id}::uuid WHERE id = ${run.id}`;
	return { mini, book, profileId: profile.id };
}

function pollAs(workerId: string) {
	return post("/api/workers/poll", {
		body: { worker_id: workerId, platform: "chrome-extension", app_version: "9.9.0", capabilities: { "browser.debugger": true } },
	}).then((response) => response.json() as Promise<Record<string, any>>);
}

function appFor(userId: string, orgId: string, boundWorkerId?: string) {
	const app = new Hono<{ Bindings: Env }>();
	app.use("*", async (c, next) => {
		c.set("workerAuthMode", "user");
		if (boundWorkerId) c.set("mcpAuthInfo", { workerId: boundWorkerId } as never);
		c.set("workerUserId", userId);
		c.set("workerOrgIds", [orgId]);
		c.set("organizationId", orgId);
		c.set("user", { id: userId } as never);
		await next();
	});
	app.post("/activate", activatePageRun);
	app.delete("/notifications/:id", restDeleteNotification);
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

	it("does not open a draft in a browser that is not connected in its workspace", async () => {
		const seeded = await seed();
		const mini = seeded.workers.find(worker => worker.worker_id === "chrome-mini")!;
		await sql`UPDATE runs SET target_device_worker_id = ${mini.id}::uuid WHERE id = ${seeded.run.id}`;
		const app = appFor(seeded.user.id, seeded.org.id);
		expect(await (await request(app, "chrome-book", seeded.run.id, "https://x.com/ada/status/123")).json()).toEqual({ status: "unavailable" });
		expect(await (await request(app, "chrome-mini", seeded.run.id, "https://x.com/ada/status/123")).json()).toMatchObject({ status: "activated" });
	});

	it.each([
		{ account: "ada", filled: true, effect: "auto", currentEffect: "auto", reoffer: true },
		{ account: "someone-else", filled: false, effect: "auto", currentEffect: "auto", reoffer: true },
		{ account: null, filled: false, effect: "auto", currentEffect: "auto", reoffer: true },
		{ account: "someone-else", filled: false, effect: "approval", currentEffect: "approval", reoffer: true },
		{ account: "someone-else", filled: false, effect: "check", currentEffect: "check", reoffer: true },
		{ account: "someone-else", filled: false, effect: "approval", currentEffect: "deny", reoffer: false },
		{ account: "someone-else", filled: false, effect: "check", currentEffect: "approval", reoffer: false },
	] as const)("opens a draft in the owner's other browser, signed in as $account under $effect then $currentEffect", async ({ account, filled, effect, currentEffect, reoffer }) => {
		const seeded = await seed();
		const { mini, book, profileId } = await pairBothBrowsers(seeded);
		if (effect !== "auto") {
			const agent = await createTestAgent({ organizationId: seeded.org.id, agentId: "page-draft-agent", ownerUserId: seeded.user.id });
			await sql`UPDATE runs SET policy_principal_kind = 'agent', policy_principal_id = ${agent.agentId},
				approval_status = ${effect === "approval" ? "approved" : "auto"},
				run_metadata = run_metadata || ${sql.json(effect === "check" ? { policy_check: { statement: "I checked the draft.", confirmed_at: new Date().toISOString() } } : {})}
				WHERE id = ${seeded.run.id}`;
			await upsertEntityApprovalPolicy(seeded.org.id, { resourceClass: "connector_action", connectorKey: "x", kind: "guardrail", effects: { execute: effect } });
			if (effect === "approval") {
				const card = await createTestEvent({ organization_id: seeded.org.id, title: "Prepare reply", content: "Synthetic draft", semantic_type: "operation" });
				await sql`UPDATE events SET run_id = ${seeded.run.id}, interaction_type = 'approval', interaction_status = 'approved' WHERE id = ${card.id}`;
			}
		}
		await createNotificationForUsers([seeded.user.id], {
			organizationId: seeded.org.id, type: "agent_message", title: "Reply to Ada", body: "Why this one, and the draft.",
			browserUrl: "https://x.com/ada/status/123", browserRunId: seeded.run.id,
		});
		const hint = { run_id: seeded.run.id, urls: ["https://x.com/ada/status/123"], title: "Reply to Ada", text: "Why this one, and the draft." };
		for (const browser of ["chrome-mini", "chrome-book"]) expect((await pollAs(browser)).page_activations).toEqual([hint]);

		const app = appFor(seeded.user.id, seeded.org.id);
		expect(await (await request(app, "chrome-book", seeded.run.id, "https://x.com/ada/status/123")).json()).toEqual({ status: "activated" });
		const fleet = await (await post("/api/workers/poll", { body: { worker_id: "fleet-draft", capabilities: {} } })).json() as { run_id?: number };
		expect(fleet.run_id).toBe(seeded.run.id);

		// The connector opens the page the owner is on; the account is checked first, in that browser.
		const steps: Array<{ worker: string; operation: string; tab: unknown }> = [];
		const step = dispatchChromeActionToExtension({
			organizationId: seeded.org.id, parentRunId: seeded.run.id, actionKey: "navigate",
			actionInput: { url: "https://x.com/ada/status/123", require_page_activation: true },
		});
		const serve = (worker: string) => serveWorkerJobs({ until: step, deadlineMs: 15_000, poll: () => pollAs(worker), handle: async (job) => {
			steps.push({ worker, operation: job.operation_key, tab: job.action_input?.tab_id });
			await post("/api/workers/complete-action", { body: { run_id: job.run_id, worker_id: worker, status: "success",
				action_output: job.operation_key === "evaluate" ? { value: account ? { accountId: account } : null } : { tab_id: steps.length === 1 ? 77 : 17 } } });
			return undefined;
		} });
		const [result] = await Promise.all([step, serve("chrome-book"), serve("chrome-mini")]);
		expect(new Set(steps.map((s) => s.worker))).toEqual(new Set(["chrome-book"]));
		expect(result.status).toBe(filled ? "completed" : "failed");
		expect(steps.map((s) => s.operation)).toEqual(filled ? ["navigate", "evaluate", "navigate"] : ["navigate", "evaluate"]);

		// The bound browser's sign-in is untouched either way.
		const [bound] = await sql`SELECT c.status, c.device_worker_id, ap.status AS profile FROM connections c JOIN auth_profiles ap ON ap.id = c.auth_profile_id WHERE ap.id = ${profileId}`;
		expect(bound).toEqual({ status: "active", device_worker_id: mini.id, profile: "active" });

		const complete = () => post("/api/workers/complete-action", { body: { run_id: seeded.run.id, worker_id: "fleet-draft",
			...(filled ? { status: "success", action_output: { prepared: true } } : { status: "failed", error_message: result.error_message }) } });
		if (currentEffect !== effect) {
			await upsertEntityApprovalPolicy(seeded.org.id, { resourceClass: "connector_action", connectorKey: "x", kind: "guardrail", effects: { execute: currentEffect } });
		}
		expect((await complete()).status).toBe(200);
		const [run] = await sql`SELECT status, activated_at, activated_by_device_worker_id, claimed_by FROM runs WHERE id = ${seeded.run.id}`;
		if (filled) return expect(run).toMatchObject({ status: "completed", activated_by_device_worker_id: book.id });

		// Nothing was typed: the draft waits again as a new run, for every browser but the refused one.
		expect(run).toMatchObject({ status: "failed", activated_by_device_worker_id: book.id });
		const [target] = await sql`SELECT browser_run_id FROM notification_targets WHERE user_id = ${seeded.user.id}`;
		const again = Number(target.browser_run_id);
		if (!reoffer) {
			expect(again).toBe(seeded.run.id);
			for (const browser of ["chrome-mini", "chrome-book"]) expect((await pollAs(browser)).page_activations).toEqual([]);
			return;
		}
		expect(again).not.toBe(seeded.run.id);
		const [replacement] = await sql`SELECT approval_status, run_metadata FROM runs WHERE id = ${again}`;
		expect(replacement.approval_status).toBe(effect === "approval" ? "approved" : "auto");
		if (effect === "check") expect(replacement.run_metadata.policy_check).toMatchObject({ statement: "I checked the draft." });
		expect((await pollAs("chrome-book")).page_activations).toEqual([]);
		expect(await (await request(app, "chrome-book", again, "https://x.com/ada/status/123")).json()).toEqual({ status: "unavailable" });
		expect((await pollAs("chrome-mini")).page_activations).toEqual([{ ...hint, run_id: again }]);
		expect(await (await request(app, "chrome-mini", again, "https://x.com/ada/status/123")).json()).toEqual({ status: "activated" });

		// The refused attempt's report, delivered twice, does not settle the next one.
		const next = await (await post("/api/workers/poll", { body: { worker_id: "fleet-draft", capabilities: {} } })).json() as { run_id?: number };
		expect(next.run_id).toBe(again);
		expect((await complete()).status).toBe(200);
		expect(await sql`SELECT status FROM runs WHERE id = ${again}`).toEqual([{ status: "running" }]);
		expect((await post("/api/workers/complete-action", { body: { run_id: again, worker_id: "fleet-draft", status: "success", action_output: { prepared: true } } })).status).toBe(200);
		expect(await sql`SELECT status FROM runs WHERE id = ${again}`).toEqual([{ status: "completed" }]);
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
				${sql.json(["browser.debugger"])}, ${seeded.org.id}, NOW(), '9.9.0'
			)
		`;
		await pairBothBrowsers(seeded);
		await sql`INSERT INTO connections (organization_id, connector_key, slug, status, visibility, device_worker_id, created_by)
			SELECT ${seeded.org.id}, 'chrome', 'browser-other', 'active', 'private', id, ${other.id} FROM device_workers WHERE worker_id = 'chrome-other'`;
		const poll = await post("/api/workers/poll", {
			body: {
				worker_id: "chrome-other",
				platform: "chrome-extension",
				app_version: "9.9.0",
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
				wait_seconds: 3,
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

	it("rejects a page-required navigate before it can create or mutate a tab", async () => {
		const seeded = await seed();
		const result = await dispatchChromeActionToExtension({
			organizationId: seeded.org.id,
			parentRunId: seeded.run.id,
			actionKey: "navigate",
			actionInput: {
				url: "https://x.com/ada/status/123",
				require_page_activation: true,
				new_tab: true,
			},
		});
		expect(result).toEqual({
			status: "failed",
			error_message:
				"The parent connector run is no longer authorized to execute.",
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

	it("pins a draft that sits inside the window but outside the final limit", async () => {
		const seeded = await seed();
		// 30 newer notifications then one draft: with limit 24 the draft is
		// inside the 60-card merge window but outside the final slice, so it
		// must still be pinned and survive.
		for (let i = 0; i < 30; i++) {
			await createNotificationForUsers([seeded.user.id], {
				organizationId: seeded.org.id,
				type: "agent_message",
				title: `Newer notification ${i}`,
				body: "noise",
				resourceUrl: `/${seeded.org.slug}/memory?content_ids=99`,
			});
		}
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
			limit: 24,
		});
		expect(
			activity.items.some(
				(item) => item.browser_url === "https://x.com/ada/status/123",
			),
		).toBe(true);
		expect(activity.items.length).toBeLessThanOrEqual(24);
	});

	it("caps pinned drafts at the declared limit", async () => {
		const seeded = await seed();
		// More undismissed drafts than the limit: the response must stay bounded.
		for (let i = 0; i < 12; i++) {
			await createNotificationForUsers([seeded.user.id], {
				organizationId: seeded.org.id,
				type: "agent_message",
				title: `Draft ${i}`,
				body: "Draft: Hello",
				resourceUrl: `/${seeded.org.slug}/memory?content_ids=${i}`,
				browserUrl: `https://x.com/ada/status/${1000 + i}`,
			});
		}
		const activity = await listOrgActivity({
			organizationId: seeded.org.id,
			userId: seeded.user.id,
			ownerSlug: seeded.org.slug,
			includeRuns: false,
			limit: 5,
		});
		expect(activity.items.length).toBe(5);
		expect(
			activity.items.filter((item) => item.browser_url != null).length,
		).toBe(5);
	});
});
