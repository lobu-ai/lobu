import { generateKeyPairSync, verify } from "node:crypto";
import { createServer, type Http2Server, type IncomingHttpHeaders } from "node:http2";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "../../../auth";
import { ssoProviderIdOf, withRequestPerson } from "../../../auth/sso/access";
import type { Env } from "../../../index";
import { sendApns } from "../../../notifications/apns";
import { announceDrafts, pushNotificationTask } from "../../../notifications/push";
import type { PushTaskPayload } from "../../../notifications/push-queue";
import { createNotificationForUsers, listNotifications, markAsRead } from "../../../notifications/service";
import { PUSH_NOTIFICATION_TASK } from "../../../scheduled/task-definitions";
import { type AuthContext, executeTool } from "../../../tools/execute";
import { buildResourcePermalink } from "../../../utils/url-builder";
import { initWorkspaceProvider } from "../../../workspace";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import {
	addUserToOrganization,
	createTestConnection,
	createTestConnectorDefinition,
	createTestEntity,
	createTestEnv,
	createTestOrganization,
	createTestSession,
	createTestUser,
	grantTestResource,
} from "../../setup/test-fixtures";

const sql = getTestDb();
const TOKEN = "ab".repeat(32);
const ADDRESS = `apns:sandbox:app.example.ios:${TOKEN}`;
const POST_URL = "https://site.example/r/topic/comments/1/";

/** Stands in for Apple: records what arrives and answers as told. */
const apple = { server: null as Http2Server | null, origin: "", got: [] as { headers: IncomingHttpHeaders; body: any }[], answer: { status: 200, reason: "" } };
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const deliver = (payload: PushTaskPayload) =>
	pushNotificationTask(payload, (address, alert) => sendApns(address, alert, apple.origin));

beforeAll(async () => {
	await initWorkspaceProvider();
	vi.stubEnv("APNS_KEY", privateKey.export({ type: "pkcs8", format: "pem" }).toString().replaceAll("\n", "\\n"));
	vi.stubEnv("APNS_KEY_ID", "TESTKEY123");
	vi.stubEnv("APNS_TEAM_ID", "TESTTEAM12");
	vi.stubEnv("APNS_APP_IDS", "app.example.mac, app.example.ios");
	apple.server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => { body += chunk; });
		request.on("end", () => {
			apple.got.push({ headers: request.headers, body: JSON.parse(body) });
			response.statusCode = apple.answer.status;
			response.end(apple.answer.reason ? JSON.stringify({ reason: apple.answer.reason }) : "");
		});
	});
	await new Promise<void>((resolve) => apple.server!.listen(0, "127.0.0.1", resolve));
	apple.origin = `http://127.0.0.1:${(apple.server.address() as AddressInfo).port}`;
});
beforeEach(async () => {
	await cleanupTestDatabase();
	apple.got.length = 0;
	apple.answer = { status: 200, reason: "" };
});
afterAll(async () => {
	vi.unstubAllEnvs();
	apple.server?.close();
	await cleanupTestDatabase();
});

async function setup() {
	const org = await createTestOrganization({ name: "Push workspace" });
	const user = await createTestUser();
	await addUserToOrganization(user.id, org.id, "owner");
	const session = await createTestSession(user.id);
	await sql`UPDATE session SET "pushAddress" = ${ADDRESS} WHERE id = ${session.sessionId}`;
	return { org, user, session };
}

async function draft(h: Awaited<ReturnType<typeof setup>>, age = "5 minutes", approval = "auto") {
	await createTestConnectorDefinition({ key: "example.site", name: "Example Site", organization_id: h.org.id });
	await sql`UPDATE connector_definitions SET favicon_domain = 'site.example' WHERE organization_id = ${h.org.id}`;
	const connection = await createTestConnection({ organization_id: h.org.id, connector_key: "example.site", created_by: h.user.id });
	const [run] = await sql<{ id: number }>`
		INSERT INTO runs (organization_id, run_type, connection_id, connector_key, action_key, action_input,
			approval_status, status, created_at, run_at, expires_at, activation_kind, activation_target_urls,
			created_by_user_id, run_metadata)
		VALUES (${h.org.id}, 'action', ${connection.id}, 'example.site', 'prepare_comment', ${sql.json({ text: "secret draft words" })},
			${approval}, 'pending', NOW() - ${age}::interval, NOW() - ${age}::interval, NOW() + interval '1 day', 'page_visit',
			ARRAY[${POST_URL}]::text[], ${h.user.id}, ${sql.json({ page_activation_identity: "exact" })})
		RETURNING id`;
	return Number(run!.id);
}

const queued = async () =>
	(await sql<{ payload: PushTaskPayload }>`
		SELECT action_input->'payload' AS payload FROM runs
		WHERE action_key = ${PUSH_NOTIFICATION_TASK} ORDER BY id`).map((row) => row.payload);

describe("phone alerts", () => {
	it("announces a draft nobody announced, once, without saying what it says", async () => {
		const h = await setup();
		const runId = await draft(h);
		expect(await announceDrafts()).toBe(1);
		expect(await announceDrafts()).toBe(0);
		const inbox = await listNotifications({ organizationId: h.org.id, userId: h.user.id });
		expect(inbox.notifications).toMatchObject([{ title: "Example Site draft ready", browser_url: POST_URL, browser_handoff: { run_id: runId, state: "ready" } }]);

		const tasks = await queued();
		expect(tasks).toHaveLength(1);
		expect(await deliver(tasks[0]!)).toBe("sent");
		const [{ headers, body }] = apple.got as [(typeof apple.got)[0]];
		expect(headers).toMatchObject({
			":path": `/3/device/${TOKEN}`, "apns-topic": "app.example.ios", "apns-push-type": "alert",
			"apns-priority": "10", "apns-collapse-id": `draft-${runId}`,
		});
		const [head, claims, signature] = String(headers.authorization).replace("bearer ", "").split(".") as [string, string, string];
		expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toMatchObject({ iss: "TESTTEAM12" });
		expect(verify("sha256", Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))).toBe(true);
		expect(body.aps).toMatchObject({ alert: { title: "Example Site draft ready", body: "Push workspace" }, sound: "default", "mutable-content": 1, "thread-id": "draft:example.site" });
		expect(body.lobu).toMatchObject({ run: runId, workspace: h.org.slug });
		expect(body.lobu.icon).toContain("domain=site.example");
		expect(JSON.stringify(body)).not.toContain("secret draft words");

		// An agent that announces it later adds its words to the inbox, not a second alert.
		const late = await createNotificationForUsers([h.user.id], {
			organizationId: h.org.id, type: "agent_message", title: "I wrote a reply", browserUrl: POST_URL, browserRunId: runId,
		});
		expect(await deliver({ ...tasks[0]!, eventId: late.eventId! })).toBe("skipped");
	});

	it("leaves a draft alone while its agent may announce it, or while it waits for approval", async () => {
		const h = await setup();
		await draft(h, "30 seconds");
		expect(await announceDrafts()).toBe(0);
		await sql`UPDATE runs SET approval_status = 'pending', created_at = NOW() - interval '1 hour', run_at = NOW() - interval '1 hour' WHERE activation_kind = 'page_visit'`;
		expect(await announceDrafts()).toBe(0);
		await sql`UPDATE runs SET approval_status = 'approved' WHERE activation_kind = 'page_visit'`;
		expect(await announceDrafts()).toBe(1);
	});

	it.each(["private", "feed", "card"] as const)("preserves the draft's %s access restrictions on the stored notice", async (restriction) => {
		const h = await setup();
		const other = await createTestUser();
		await addUserToOrganization(other.id, h.org.id, "member");
		const runId = await draft(h);
		const [run] = await sql<{ connection_id: number }>`SELECT connection_id FROM runs WHERE id = ${runId}`;
		if (restriction === "private") {
			await sql`UPDATE connections SET visibility = 'private' WHERE id = ${run!.connection_id}`;
		} else {
			const resource = await createTestEntity({ name: "Restricted draft", entity_type: "$resource", organization_id: h.org.id, created_by: h.user.id });
			await grantTestResource({ organizationId: h.org.id, userId: h.user.id, resourceId: resource.id });
			if (restriction === "feed") {
				await sql`UPDATE feeds SET entity_ids = ARRAY[${resource.id}]::bigint[] WHERE connection_id = ${run!.connection_id}`;
			} else {
				await sql`
					INSERT INTO events (organization_id, connection_id, run_id, entity_ids, origin_id, title, semantic_type, occurred_at)
					VALUES (${h.org.id}, ${run!.connection_id}, ${runId}, ARRAY[${resource.id}]::bigint[], 'restricted-draft-card', 'Draft', 'operation', NOW())
				`;
			}
		}
		expect(await announceDrafts()).toBe(1);
		const [task] = (await queued()) as [PushTaskPayload];
		const read = async (userId: string, memberRole: "owner" | "member") => {
			const caller: AuthContext = {
				organizationId: h.org.id, tokenOrganizationId: h.org.id, userId, memberRole,
				agentId: null, requestedAgentId: null, isAuthenticated: true, clientId: null,
				scopes: ["mcp:read"], tokenType: "session", requestUrl: "http://localhost/", baseUrl: "http://localhost",
				scopedToOrg: true, allowCrossOrg: false, grantedOrganizationIds: null, directSearchFederation: false,
			};
			return executeTool("read_knowledge", { content_ids: [task.eventId] }, createTestEnv() as Env, caller) as Promise<{ content: unknown[] }>;
		};
		expect((await read(other.id, "member")).content).toEqual([]);
		expect(JSON.stringify((await read(h.user.id, "owner")).content)).toContain(POST_URL);
		expect(await deliver(task)).toBe("sent");
		// Access that ended after the notice was written ends the alert and the notice.
		if (restriction === "private") {
			await sql`UPDATE connections SET created_by = ${other.id} WHERE id = ${run!.connection_id}`;
			expect(await deliver(task)).toBe("skipped");
			expect((await listNotifications({ organizationId: h.org.id, userId: h.user.id })).notifications).toEqual([]);
		}
	});

	it("says nothing of a draft whose connection was paused", async () => {
		const h = await setup();
		await draft(h);
		await sql`UPDATE connections SET status = 'paused' WHERE organization_id = ${h.org.id}`;
		expect(await announceDrafts()).toBe(0);
		await sql`UPDATE connections SET status = 'active' WHERE organization_id = ${h.org.id}`;
		expect(await announceDrafts()).toBe(1);
		const [task] = (await queued()) as [PushTaskPayload];
		await sql`UPDATE connections SET status = 'paused' WHERE organization_id = ${h.org.id}`;
		expect(await deliver(task)).toBe("skipped");
	});

	it.each([
		{ status: "failed", activated: false, identity: "exact", approval: "auto", expired: false },
		{ status: "failed", activated: true, identity: "exact", approval: "auto", expired: false },
		{ status: "claimed", activated: false, identity: "exact", approval: "auto", expired: false },
		{ status: "running", activated: true, identity: "exact", approval: "auto", expired: false },
		{ status: "pending", activated: true, identity: "exact", approval: "auto", expired: false },
		{ status: "pending", activated: false, identity: "legacy", approval: "auto", expired: false },
		{ status: "pending", activated: false, identity: "exact", approval: "pending", expired: false },
		{ status: "pending", activated: false, identity: "exact", approval: "rejected", expired: false },
		{ status: "pending", activated: false, identity: "exact", approval: "auto", expired: true },
	])("skips a queued draft that is no longer ready: %j", async (state) => {
		const h = await setup();
		const runId = await draft(h);
		expect(await announceDrafts()).toBe(1);
		const [task] = (await queued()) as [PushTaskPayload];
		const [worker] = state.activated ? await sql<{ id: string }>`
			INSERT INTO device_workers (user_id, worker_id, platform, capabilities, organization_id, last_seen_at)
			VALUES (${h.user.id}, 'push-test-browser', 'chrome-extension', '[]'::jsonb, ${h.org.id}, NOW()) RETURNING id
		` : [];
		await sql`
			UPDATE runs SET status = ${state.status}, activated_at = ${state.activated ? new Date() : null},
				activated_by_device_worker_id = ${worker?.id ?? null}::uuid, activation_tab_id = ${state.activated ? 17 : null},
				run_metadata = ${sql.json({ page_activation_identity: state.identity })}, approval_status = ${state.approval},
				expires_at = ${state.expired ? new Date(Date.now() - 60_000) : new Date(Date.now() + 60_000)}
			WHERE id = ${runId}
		`;
		expect(await deliver(task)).toBe("skipped");
		expect(apple.got).toHaveLength(0);
	});

	it("rings for a decision, stays quiet for a message, and skips what was handled", async () => {
		const h = await setup();
		const [run] = await sql<{ id: number }>`
			INSERT INTO runs (organization_id, run_type, action_key, approval_status, status)
			VALUES (${h.org.id}, 'action', 'send', 'pending', 'pending') RETURNING id`;
		const [card] = await sql<{ id: number }>`
			INSERT INTO events (organization_id, run_id, origin_id, title, semantic_type, interaction_type, interaction_status, occurred_at)
			VALUES (${h.org.id}, ${run!.id}, 'push-approval', 'Send', 'operation', 'approval', 'pending', NOW()) RETURNING id`;
		await createNotificationForUsers([h.user.id], {
			organizationId: h.org.id, type: "action_approval_needed", title: "Private subject line",
			resourceType: "event", resourceId: String(card!.id), resourceUrl: `/${h.org.slug}/search?q=confidential-budget`,
		});
		const message = await createNotificationForUsers([h.user.id], {
			organizationId: h.org.id, type: "agent_message", title: "Weekly numbers", resourceUrl: "/another/search?q=private-words",
		});
		const [approvalTask, messageTask] = (await queued()) as [PushTaskPayload, PushTaskPayload];
		expect(await deliver(approvalTask)).toBe("sent");
		expect(await deliver(messageTask)).toBe("sent");
		expect(apple.got[0]!.body).toMatchObject({ aps: { alert: { title: "Approval needed" }, sound: "default", "interruption-level": "active" }, lobu: { page: buildResourcePermalink(h.org.slug, { kind: "run", runId: Number(run!.id) }) } });
		expect(JSON.stringify(apple.got[0]!.body)).not.toContain("Private subject line");
		expect(JSON.stringify(apple.got[0]!.body)).not.toContain("confidential-budget");
		expect(apple.got[1]!.headers["apns-priority"]).toBe("5");
		expect(apple.got[1]!.body.aps).not.toHaveProperty("sound");
		expect(apple.got[1]!.body.lobu.page).toContain(`/${h.org.slug}/`);

		await sql`UPDATE runs SET approval_status = 'approved' WHERE id = ${run!.id}`;
		await markAsRead(h.org.id, h.user.id, message.eventId!);
		expect(await deliver(approvalTask)).toBe("skipped");
		expect(await deliver(messageTask)).toBe("skipped");
		expect(apple.got).toHaveLength(2);
	});

	it.each([
		{},
		{ type: "object", properties: { answer: { type: "string", title: "Answer" } }, required: ["answer"] },
	])("keeps a question's supplied URL out of Apple with schema %j", async (inputSchema) => {
		const h = await setup();
		const caller: AuthContext = {
			organizationId: h.org.id, tokenOrganizationId: h.org.id, userId: h.user.id, memberRole: "owner",
			agentId: null, requestedAgentId: null, isAuthenticated: true, clientId: null,
			scopes: ["mcp:read", "mcp:write", "mcp:admin"], tokenType: "session", requestUrl: "http://localhost/", baseUrl: "http://localhost",
			scopedToOrg: true, allowCrossOrg: false, grantedOrganizationIds: null, directSearchFederation: false,
		};
		const privateUrl = `/${h.org.slug}/search?q=confidential-budget`;
		const sent = await executeTool("notify", {
			action: "send", title: "Private question", input_schema: inputSchema, resource_url: privateUrl,
		}, createTestEnv() as Env, caller) as { event_id: number; run_id: number };
		expect(sent.run_id).toBeGreaterThan(0);
		const [notification] = await sql`SELECT metadata FROM events WHERE id = ${sent.event_id}`;
		expect(notification!.metadata.resource_url).toBe(privateUrl);
		const [task] = (await queued()) as [PushTaskPayload];
		expect(await deliver(task)).toBe("sent");
		expect(apple.got[0]!.body.lobu.page).toBe(buildResourcePermalink(h.org.slug, { kind: "run", runId: sent.run_id }));
		expect(JSON.stringify(apple.got[0]!.body)).not.toContain("confidential-budget");
	});

	it("opens the notification event when an approval has no linked decision", async () => {
		const h = await setup();
		const notification = await createNotificationForUsers([h.user.id], {
			organizationId: h.org.id, type: "action_approval_needed", title: "Private question",
			resourceUrl: `/${h.org.slug}/search?q=confidential-budget`,
		});
		const [task] = (await queued()) as [PushTaskPayload];
		expect(await deliver(task)).toBe("sent");
		expect(apple.got[0]!.body.lobu.page).toBe(buildResourcePermalink(h.org.slug, { kind: "event", eventId: notification.eventId! }));
		expect(JSON.stringify(apple.got[0]!.body)).not.toContain("confidential-budget");
	});

	it("forgets a phone Apple no longer knows, and retries when Apple is busy", async () => {
		const h = await setup();
		await createNotificationForUsers([h.user.id], { organizationId: h.org.id, type: "agent_message", title: "One" });
		const [task] = (await queued()) as [PushTaskPayload];
		apple.answer = { status: 503, reason: "ServiceUnavailable" };
		await expect(deliver(task)).rejects.toThrow("503");
		apple.answer = { status: 410, reason: "Unregistered" };
		expect(await deliver(task)).toBe("gone");
		expect(await deliver(task)).toBe("skipped");
		await createNotificationForUsers([h.user.id], { organizationId: h.org.id, type: "agent_message", title: "Two" });
		expect(await queued()).toHaveLength(1);
	});

	it("alerts only a sign-in that may open the workspace", async () => {
		const h = await setup();
		await createNotificationForUsers([h.user.id], { organizationId: h.org.id, type: "agent_message", title: "One" });
		const [task] = (await queued()) as [PushTaskPayload];
		const other = await createTestOrganization();
		const sso = async (organizationId: string | null) => {
			if (organizationId) {
				await sql`INSERT INTO "ssoProvider" (id, "providerId", issuer, domain, "organizationId")
					VALUES (${`p-${organizationId}`}, ${`sso-${organizationId}`}, 'https://idp.example', ${`${organizationId}.example`}, ${organizationId})`;
			}
			await sql`UPDATE session SET "ssoProviderId" = ${organizationId ? `sso-${organizationId}` : null} WHERE id = ${h.session.sessionId}`;
		};
		await sso(other.id);
		expect(await deliver(task)).toBe("skipped");
		await sso(h.org.id);
		expect(await deliver(task)).toBe("sent");
		await sso(null);
		await sql`UPDATE organization SET "ssoRequiredAt" = NOW() WHERE id = ${h.org.id}`;
		expect(await deliver(task)).toBe("sent"); // an owner keeps a way in
		await sql`UPDATE member SET role = 'member' WHERE "userId" = ${h.user.id}`;
		expect(await deliver(task)).toBe("skipped");
		await sql`UPDATE organization SET "ssoRequiredAt" = NULL WHERE id = ${h.org.id}`;
		expect(await deliver(task)).toBe("sent");
		await sql`DELETE FROM member WHERE "userId" = ${h.user.id}`;
		expect(await deliver(task)).toBe("skipped");
	});
});

describe("a phone's address on its sign-in", () => {
	const update = async (cookie: string, body: object) => {
		const url = "http://localhost:8787/api/auth/update-session";
		const request = new Request(url, {
			method: "POST",
			headers: { "content-type": "application/json", origin: "http://localhost:8787", cookie },
			body: JSON.stringify(body),
		});
		const auth = await createAuth({ ...createTestEnv(), PUBLIC_WEB_URL: "http://localhost:8787" } as Env, request);
		return withRequestPerson(() => auth.handler(request));
	};
	const stored = async (id: string) =>
		(await sql<{ address: string | null }>`SELECT "pushAddress" AS address FROM session WHERE id = ${id}`)[0]?.address;

	it("lets a company sign-in register and clear its own address while retaining its confinement", async () => {
		const h = await setup();
		const providerId = ssoProviderIdOf(h.org.id);
		await sql`INSERT INTO "ssoProvider" (id, "providerId", issuer, domain, "organizationId")
			VALUES ('push-sso-provider', ${providerId}, 'https://idp.example', 'push.example', ${h.org.id})`;
		await sql`UPDATE session SET "ssoProviderId" = ${providerId}, "activeOrganizationId" = ${h.org.id}, "pushAddress" = NULL WHERE id = ${h.session.sessionId}`;
		expect((await update(h.session.cookieHeader, { pushAddress: ADDRESS })).status).toBe(200);
		expect(await stored(h.session.sessionId)).toBe(ADDRESS);
		expect((await update(h.session.cookieHeader, { pushAddress: null })).status).toBe(200);
		expect(await stored(h.session.sessionId)).toBeNull();
		await update(h.session.cookieHeader, { pushAddress: ADDRESS, ssoProviderId: null, activeOrganizationId: "other-workspace" });
		const [session] = await sql`SELECT "ssoProviderId", "activeOrganizationId" FROM session WHERE id = ${h.session.sessionId}`;
		expect(session).toMatchObject({ ssoProviderId: providerId, activeOrganizationId: h.org.id });
	});

	it("is set by its own session, moves with the phone, and is never returned", async () => {
		const first = await createTestSession((await createTestUser()).id);
		const second = await createTestSession((await createTestUser()).id);
		const answer = await update(first.cookieHeader, { pushAddress: ADDRESS });
		expect(answer.status).toBe(200);
		expect(await answer.text()).not.toContain(TOKEN);
		expect(await stored(first.sessionId)).toBe(ADDRESS);
		// Setting it again, as the app does at every start, changes nothing.
		expect((await update(first.cookieHeader, { pushAddress: ADDRESS })).status).toBe(200);

		expect((await update(second.cookieHeader, { pushAddress: ADDRESS })).status).toBe(200);
		expect(await stored(first.sessionId)).toBeNull();
		expect(await stored(second.sessionId)).toBe(ADDRESS);

		expect((await update(second.cookieHeader, { pushAddress: "https://elsewhere.example" })).status).toBe(400);
		expect((await update("", { pushAddress: ADDRESS })).status).toBe(401);
		// Apple's key signs for every app of its team; this server alerts only its own.
		expect((await update(second.cookieHeader, { pushAddress: ADDRESS.replace("app.example.ios", "app.example.other") })).status).toBe(400);
		expect(await stored(second.sessionId)).toBe(ADDRESS);
		expect((await update(second.cookieHeader, { pushAddress: null })).status).toBe(200);
		expect(await stored(second.sessionId)).toBeNull();
	});
});
