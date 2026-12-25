/**
 * What a failed action of a bundled connector is recorded as. Each case runs the
 * shipped connector source in the isolate through manage_operations, with the
 * upstream or the paired browser answering the way the real one does.
 */
import { fileURLToPath } from "node:url";
import { createIsolateConnectorCompiler } from "@lobu/connector-worker/compile";
import GmailConnector from "@lobu/connectors/google_gmail";
import GoogleDriveConnector from "@lobu/connectors/google_drive";
import LinkedInConnector from "@lobu/connectors/linkedin";
import RedditConnector from "@lobu/connectors/reddit";
import TikTokConnector from "@lobu/connectors/tiktok_web";
import WhatsAppWebConnector from "@lobu/connectors/whatsapp_web";
import XConnector from "@lobu/connectors/x";
import YouTubeConnector from "@lobu/connectors/youtube";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { upsertEntityApprovalPolicy } from "../../../authz/entity-policy";
import type { Env } from "../../../index";
import { manageOperations } from "../../../tools/admin/manage_operations";
import type { ToolContext } from "../../../tools/registry";
import { createAuthProfile } from "../../../utils/auth-profiles";
import { initWorkspaceProvider } from "../../../workspace";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import { createTestConnection, createTestConnectorDefinition, seedOwnerContext } from "../../setup/test-fixtures";
import { post } from "../../setup/test-helpers";
import { serveWorkerJobs } from "../../setup/worker-poll";

const GOOGLE = { google_drive: GoogleDriveConnector, google_gmail: GmailConnector, youtube: YouTubeConnector };
const BROWSER = { linkedin: LinkedInConnector, reddit: RedditConnector, tiktok_web: TikTokConnector, whatsapp_web: WhatsAppWebConnector, x: XConnector };
type Source = keyof typeof GOOGLE | keyof typeof BROWSER;

const WORKER_ID = "failure-codes-browser";
/** The browser as the extension reports it on every poll. */
const EXTENSION = {
	worker_id: WORKER_ID, platform: "chrome-extension", app_version: "9.9.0",
	capabilities: { "browser.debugger": true, "browser.tabs": true },
};
/** The account each browser connection was saved for. */
const ACCOUNTS = {
	linkedin: "urn:li:fs_miniProfile:synthetic-member", whatsapp_web: "15550000001@c.us", x: "1000",
};
const TIKTOK_POST = "https://www.tiktok.com/@example_creator/video/7000000000000000001";

/** How the paired browser answers one Chrome step. */
type StepReport = Record<string, unknown> & { status: "success" | "failed" };
const done = (action_output: Record<string, unknown> = {}): StepReport => ({ status: "success", action_output });
const refused = (error_code: string, error_message: string): StepReport => ({ status: "failed", error_code, error_message });

describe("the code a bundled connector's failed action is recorded under", () => {
	let ctx: ToolContext;
	let orgId: string;
	const connections = {} as Record<Source, number>;

	beforeAll(async () => {
		await cleanupTestDatabase();
		await initWorkspaceProvider();
		const seeded = await seedOwnerContext({ orgName: "Failure Codes Org" });
		ctx = seeded.ctx;
		orgId = seeded.org.id;
		const userId = seeded.user.id;
		const sql = getTestDb();

		await createTestConnectorDefinition({ key: "chrome", name: "Chrome", organization_id: orgId });
		await sql`
			UPDATE connector_definitions SET actions_schema = ${sql.json(Object.fromEntries(
				["navigate", "evaluate", "focus_tab", "wait_for_selector", "close_tab"].map((key) => [key, { name: key, kind: "write" }]),
			))}
			WHERE organization_id = ${orgId} AND key = 'chrome'
		`;
		const [worker] = await sql`
			INSERT INTO device_workers (
				user_id, worker_id, platform, app_version, capabilities, label, organization_id, last_seen_at
			) VALUES (
				${userId}, ${WORKER_ID}, 'chrome-extension', '9.9.0',
				${sql.json(["browser.tabs", "browser.debugger"])}, 'Failure Codes Browser', ${orgId}, NOW()
			)
			RETURNING id
		`;
		await sql`
			INSERT INTO connections (
				organization_id, connector_key, slug, display_name, status,
				created_by, visibility, device_worker_id, created_at, updated_at
			) VALUES (
				${orgId}, 'chrome', 'failure-codes-browser', 'Failure Codes Browser', 'active',
				${userId}, 'private', ${worker.id}::uuid, NOW(), NOW()
			)
		`;

		const compiler = createIsolateConnectorCompiler();
		for (const [source, Connector] of Object.entries({ ...GOOGLE, ...BROWSER }) as Array<[Source, typeof TikTokConnector]>) {
			const { definition } = new Connector();
			const key = `demo.failure.${source}`;
			const google = source in GOOGLE;
			await createTestConnectorDefinition({
				key, name: definition.name, organization_id: orgId,
				...(google ? { auth_schema: { methods: [{ type: "oauth", provider: "test" }] } } : {}),
			});
			const actions = Object.fromEntries(Object.entries(definition.actions ?? {}).map(([actionKey, action]) => [
				actionKey, { name: action.name, kind: action.kind, input_schema: action.inputSchema },
			]));
			// The account probe is its own exchange with the browser; these cases are about the action.
			const browser = google ? null : sql.json({ origins: definition.browser?.origins ?? [] });
			await sql`
				UPDATE connector_definitions SET actions_schema = ${sql.json(actions)}, browser = ${browser}
				WHERE organization_id = ${orgId} AND key = ${key}
			`;
			await sql`
				UPDATE connector_versions
				SET compiled_code = ${await compiler.compileConnectorForIsolateFromFile(
					fileURLToPath(new URL(`../../../../../connectors/src/${source}.ts`, import.meta.url)),
				)}
				WHERE connector_key = ${key}
			`;
			await upsertEntityApprovalPolicy(orgId, {
				resourceClass: "connector_action", connectorKey: key, effects: { execute: "auto" },
			});
			const connection = await createTestConnection({
				organization_id: orgId, connector_key: key, created_by: userId, visibility: "private",
			});
			connections[source] = connection.id;
			if (google) {
				const accountId = `acct_${connection.id}`;
				await sql`
					INSERT INTO "account" (
						id, "accountId", "providerId", "userId", "accessToken", "accessTokenExpiresAt", scope, "createdAt", "updatedAt"
					) VALUES (
						${accountId}, ${accountId}, 'test', ${userId}, 'synthetic-token',
						${new Date(Date.now() + 60 * 60 * 1000).toISOString()}, 'read write', NOW(), NOW()
					)
				`;
				const profile = await createAuthProfile({
					organizationId: orgId, connectorKey: key, displayName: `${key} OAuth`,
					profileKind: "oauth_account", provider: "test", accountId, status: "active", createdBy: userId,
				});
				await sql`UPDATE connections SET auth_profile_id = ${profile.id} WHERE id = ${connection.id}`;
			} else {
				await sql`UPDATE connections SET device_worker_id = ${worker.id}::uuid WHERE id = ${connection.id}`;
			}
		}
		for (const [source, account_id] of Object.entries(ACCOUNTS) as Array<[keyof typeof ACCOUNTS, string]>) {
			const profile = await createAuthProfile({
				organizationId: orgId, connectorKey: `demo.failure.${source}`, displayName: `${source} browser`,
				profileKind: "browser_session", authData: { mode: "live", account_id },
				deviceWorkerId: worker.id, status: "active", createdBy: userId,
			});
			await sql`UPDATE connections SET auth_profile_id = ${profile.id} WHERE id = ${connections[source]}`;
		}

		vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			// YouTube answers an unknown id with an empty list; Drive and Gmail answer 404.
			if (url.pathname === "/youtube/v3/videos") return Response.json({ items: [] });
			if (url.pathname === "/drive/v3/files/gone" || url.pathname === "/gmail/v1/users/me/threads/gone") {
				return Response.json({ error: { code: 404, status: "NOT_FOUND", message: "Requested entity was not found." } }, { status: 404 });
			}
			throw new Error(`Unexpected fetch: ${url}`);
		}));
	});

	afterAll(() => {
		vi.unstubAllGlobals();
	});

	/** The Chrome steps the paired browser was handed for the current action. */
	let steps: string[];
	beforeEach(() => {
		steps = [];
	});

	/** Run one action, with the paired browser answering its Chrome steps, and return what was recorded about it. */
	async function run(source: Source, operation_key: string, input: Record<string, unknown>, browser?: (step: string) => StepReport) {
		const write = vi.spyOn(process.stdout, "write");
		try {
			const executing = manageOperations(
				{ action: "execute", connection_id: connections[source], operation_key, input }, {} as Env, ctx,
			) as Promise<Record<string, unknown>>;
			if (browser) {
				await serveWorkerJobs<boolean>({
					until: executing,
					deadlineMs: 20_000,
					poll: async () => (await post("/api/workers/poll", { body: EXTENSION })).json(),
					handle: async (job) => {
						steps.push(job.operation_key);
						const completion = await post("/api/workers/complete-action", {
							body: { run_id: job.run_id, worker_id: WORKER_ID, ...browser(job.operation_key) },
						});
						expect(completion.status).toBe(200);
						return undefined;
					},
				});
			}
			const result = await executing;
			const issue = write.mock.calls.map(([line]) => String(line)).join("").split("\n")
				.filter((line) => line.includes('"operation_failure"'))
				.map((line) => JSON.parse(line.slice(line.indexOf("{"))))
				.find((line) => line.run_id === result.run_id);
			return { status: result.status, code: result.error_code, message: result.error_message, kind: issue?.error_kind };
		} finally {
			write.mockRestore();
		}
	}

	it.each([
		["google_drive", "get_file", { file_id: "gone" }, "Drive file not found: gone"],
		["google_drive", "download_file", { file_id: "gone" }, "Drive file not found: gone"],
		["google_gmail", "get_thread", { thread_id: "gone" }, "thread not found"],
		["youtube", "get_video", { video_id: "dQw4w9WgXcQ" }, "not found"],
	] as const)("%s %s names a missing record as not found", async (source, action, input, message) => {
		expect(await run(source, action, input)).toEqual({
			status: "failed", code: "NOT_FOUND", kind: "user", message: expect.stringContaining(message),
		});
	});

	it.each([
		["tiktok_web", "set_like", { post_url: TIKTOK_POST, liked: true }],
		["linkedin", "list_sent_invitations", {}],
		["linkedin", "send_message", { conversation_id: "synthetic-thread", text: "Hello" }],
		["x", "set_like", { tweet_id: "1234567890", liked: true }],
		["x", "send_message", { conversation_id: "1000-2000", text: "Hello" }],
		["whatsapp_web", "search_messages", { query: "Hello" }],
	] as const)("%s %s keeps the code its Chrome step failed with", async (source, action, input) => {
		const recorded = await run(source, action, input, (step) =>
			step === "navigate" ? refused("UPSTREAM_TIMEOUT", "navigate: the page did not finish loading") : done());
		expect(steps).toEqual(["navigate"]);
		expect(recorded).toEqual({
			status: "failed", code: "UPSTREAM_TIMEOUT", kind: "dependency",
			message: expect.stringContaining("did not finish loading"),
		});
	});

	it.each([
		["login_required", "AUTH_MISSING", "TikTok sign-in is required"],
		["challenge_required", "BROWSER_INTERRUPTED", "TikTok verification required"],
	])("tiktok_web records a %s page as %s", async (reason, code, message) => {
		const recorded = await run("tiktok_web", "set_like", { post_url: TIKTOK_POST, liked: true }, (step) =>
			step === "evaluate" ? done({ value: { __lobu_browser_interruption: { reason, message } } }) : done({ tab_id: 7 }));
		expect(recorded).toEqual({ status: "failed", code, kind: "user", message: expect.stringContaining(message) });
		// The scratch tab is still closed.
		expect(steps.at(-1)).toBe("close_tab");
	});

	it.each([
		["tiktok_web", "set_like", { post_url: "https://www.tiktok.com/explore", liked: true }, "Expected a canonical"],
		["reddit", "prepare_comment", { url: "https://www.reddit.com/r/synthetic/", body: "Draft" }, "exact https://www.reddit.com link"],
		["linkedin", "prepare_message", { conversation_url: "https://www.linkedin.com/messaging/", body: "Draft" }, "conversation_url must be"],
		["linkedin", "set_follow", { target_url: "https://www.linkedin.com/feed/", following: true }, "target_url must be"],
		["linkedin", "set_like", { post_url: "https://www.linkedin.com/feed/", liked: true }, "post_url must identify"],
		["x", "set_like", { tweet_url: "https://x.com/synthetic_peer", liked: true }, "exact X post"],
	] as const)("%s %s refuses an unusable link as the caller's, before any Chrome step", async (source, action, input, message) => {
		expect(await run(source, action, input, () => done())).toEqual({
			status: "failed", code: "VALIDATION", kind: "user", message: expect.stringContaining(message),
		});
		expect(steps).toEqual([]);
	});

	// The member's or LinkedIn's own refusal is the caller's to act on; a page the
	// connector could not read stays ours to repair.
	it.each([
		["not_connectable", "ACTION_FAILED", "user"],
		["page_unrecognized", undefined, "system"],
	])("linkedin records a %s refusal as %s", async (refusal, code, kind) => {
		const recorded = await run("linkedin", "send_connection_request", { profile_url: "https://www.linkedin.com/in/ada-example/" }, (step) =>
			done(step === "evaluate" ? { value: { refused: refusal, message: "LinkedIn offers no Connect option" } } : { tab_id: 7 }));
		expect(recorded).toEqual({ status: "failed", code, kind, message: expect.stringContaining("no Connect option") });
	});

	it("whatsapp_web records a signed-out page as a missing sign-in", async () => {
		const recorded = await run("whatsapp_web", "search_messages", { query: "Hello" }, (step) =>
			done(step === "evaluate" ? { value: { ok: false, error: { state: "logged_out", reason: "signed out" } } } : { tab_id: 7 }));
		expect(recorded).toEqual({ status: "failed", code: "AUTH_MISSING", kind: "user", message: expect.stringContaining("not signed in") });
	});

	it("x records its account check as an interruption", async () => {
		const recorded = await run("x", "send_message", { conversation_id: "1000-2000", text: "Hello" }, () =>
			done({ tab_id: 7, current_url: "https://x.com/account/access" }));
		expect(recorded).toMatchObject({ status: "failed", code: "BROWSER_INTERRUPTED", kind: "user" });
	});

	it.each([
		["linkedin", "list_sent_invitations", {}],
		["linkedin", "send_message", { conversation_id: "synthetic-thread", text: "Hello" }],
		["x", "send_message", { conversation_id: "1000-2000", text: "Hello" }],
		["whatsapp_web", "search_messages", { query: "Hello" }],
	] as const)("%s %s names a connection without its saved account as unfinished setup", async (source, action, input) => {
		const sql = getTestDb();
		const [{ auth_profile_id }] = await sql`SELECT auth_profile_id FROM connections WHERE id = ${connections[source]}`;
		await sql`UPDATE connections SET auth_profile_id = NULL WHERE id = ${connections[source]}`;
		try {
			expect(await run(source, action, input, () => done())).toEqual({
				status: "failed", code: "PRECONDITION_FAILED", kind: "user", message: expect.stringContaining("saved account"),
			});
			expect(steps).toEqual([]);
		} finally {
			await sql`UPDATE connections SET auth_profile_id = ${auth_profile_id} WHERE id = ${connections[source]}`;
		}
	});
});
