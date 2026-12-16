/**
 * Approval-run TRANSITION atomicity — a decision's `runs` write and its
 * superseding card event must commit together.
 *
 * #2033 fixed the QUEUE path (run + pending approval event in one tx, pinned
 * in the "connector execute queue path" block below). This also covers the far end: when
 * a human approves and the operation completes inline, the terminal
 * `runs.status='completed'` write and the 'completed' card supersede must be
 * atomic. Forced failure of the completed-event INSERT must roll the run's
 * terminal state back too — today the runs write commits while the card stays
 * at 'confirmed' (the agent reads `runs.action_output` via get_run; the UI card
 * reads the event; they diverge).
 */

import { fileURLToPath } from "node:url";
import { createIsolateConnectorCompiler } from "@lobu/connector-worker/compile";
import { executeCompiledConnector } from "@lobu/connector-worker/executor/runtime";
import { HTTPException } from "hono/http-exception";
import { SCOPE_CHECK_NOT_APPLICABLE } from "../../auth/tool-access";
import { upsertEntityApprovalPolicy } from "../../authz/entity-policy";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Context } from "hono";
import type { Env } from "../../index";
import {
	DEVICE_FEED_READ_ACTION_KEY,
	SOURCE_FEED_READ_METADATA_KEY,
} from "../../lib/device-feed-read-protocol";
import { queueAgentAsk } from "../../notifications/ask";
import { post } from "../setup/test-helpers";
import { manageOperations } from "../../tools/admin/manage_operations";
import { getApproval, resolveApproval } from "../../tools/mcp_app";
import { getMcpResultMeta } from "../../tools/mcp-result-meta";
import type { ToolContext } from "../../tools/registry";
import { createAuthProfile } from "../../utils/auth-profiles";
import { insertEvent } from "../../utils/insert-event";
import { completeActionRun } from "../../worker-api";
import { failClaimedWorkerRun } from "../../worker-api/poll";
import { initWorkspaceProvider } from "../../workspace";
import { cleanupTestDatabase, getTestDb } from "../setup/test-db";
import {
	addUserToOrganization,
	createTestUser,
	createTestAgent,
	createTestConnection,
	createTestConnectorDefinition,
	createTestOAuthClient,
	createTestOrganization,
	ownerToolContext,
	seedOwnerContext,
} from "../setup/test-fixtures";

// Counts how many times the external POST /items mutation actually ran, so a
// retry that re-executes the mutation is detectable (it must run exactly once).
let postItemsCalls = 0;
let replyParent = "original";
const sentReplies: string[] = [];

/**
 * Runs once, inside the external POST — exactly the window between the gateway
 * taking a run's lease and writing the outcome back. A stale-run reaper, a
 * cancel, or another replica re-claiming all land in this window in
 * production, and it is the only place to hit it deterministically: the
 * gateway holds the lease across the whole call.
 */
let duringExternalCall: (() => Promise<void>) | null = null;
/**
 * Make the external POST THROW rather than answer. A thrown request is the one
 * path that reaches `executeHttpOperation`'s `failRun`; a non-2xx response is
 * handled by the already-fenced error lane instead.
 */
let throwOnPostItems = false;
const THIEF = "some-other-replica";

const CONNECTOR = "demo.ops.transition.atomic";

// Force a REAL failure of ONLY the terminal 'completed' card INSERT. The
// 'confirmed' event (the approval claim) writes `interaction_status='approved'`,
// so it must still succeed — the failure is isolated to the terminal phase, the
// exact divergence the two-phase atomicity fixes. This is a DB-level trigger,
// not a module mock, so it works under this suite's `isolate:false` shared
// registry.
const FAIL_COMPLETED_TRIGGER = `
CREATE OR REPLACE FUNCTION test_fail_terminal_approval_event() RETURNS trigger AS $fn$
BEGIN
  IF NEW.interaction_type = 'approval' AND NEW.interaction_status = 'completed' THEN
    RAISE EXCEPTION 'simulated terminal approval-event write failure';
  END IF;
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;
CREATE TRIGGER test_fail_terminal_approval_event_trg
  BEFORE INSERT ON events
  FOR EACH ROW EXECUTE FUNCTION test_fail_terminal_approval_event();
`;
const DROP_FAIL_TRIGGER = `
DROP TRIGGER IF EXISTS test_fail_terminal_approval_event_trg ON events;
DROP FUNCTION IF EXISTS test_fail_terminal_approval_event();
`;
const FAIL_FAILED_TRIGGER = `
CREATE OR REPLACE FUNCTION test_fail_failed_approval_event() RETURNS trigger AS $fn$
BEGIN
  IF NEW.interaction_type = 'approval' AND NEW.interaction_status = 'failed' THEN
    RAISE EXCEPTION 'simulated failed approval-event write failure';
  END IF;
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;
CREATE TRIGGER test_fail_failed_approval_event_trg
  BEFORE INSERT ON events
  FOR EACH ROW EXECUTE FUNCTION test_fail_failed_approval_event();
`;
const DROP_FAIL_FAILED_TRIGGER = `
DROP TRIGGER IF EXISTS test_fail_failed_approval_event_trg ON events;
DROP FUNCTION IF EXISTS test_fail_failed_approval_event();
`;

// Force the QUEUE-path pending card INSERT to fail so the run INSERT + card
// creation must commit atomically (or not at all).
const FAIL_PENDING_TRIGGER = `
CREATE OR REPLACE FUNCTION test_fail_pending_approval_event() RETURNS trigger AS $fn$
BEGIN
  IF NEW.interaction_type = 'approval' AND NEW.interaction_status = 'pending' THEN
    RAISE EXCEPTION 'simulated pending approval-event write failure';
  END IF;
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;
CREATE TRIGGER test_fail_pending_approval_event_trg
  BEFORE INSERT ON events
  FOR EACH ROW EXECUTE FUNCTION test_fail_pending_approval_event();
`;
const DROP_FAIL_PENDING_TRIGGER = `
DROP TRIGGER IF EXISTS test_fail_pending_approval_event_trg ON events;
DROP FUNCTION IF EXISTS test_fail_pending_approval_event();
`;

// Hand a builder run's lease to another owner at the exact instant the claim
// commits. `claimBuilderRun` and the 'confirmed' card INSERT share one
// transaction, so a trigger on that INSERT fires INSIDE it and commits with
// it — reproducing "the reaper took this run while `apply` was in flight"
// without a module mock, which this suite's shared registry cannot isolate.
const STEAL_ON_CONFIRMED_TRIGGER = `
CREATE OR REPLACE FUNCTION test_steal_lease_on_confirmed() RETURNS trigger AS $fn$
BEGIN
  IF NEW.interaction_type = 'approval' AND NEW.interaction_status = 'approved'
     AND NEW.run_id IS NOT NULL THEN
    UPDATE runs SET claimed_by = 'some-other-replica' WHERE id = NEW.run_id;
  END IF;
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;
CREATE TRIGGER test_steal_lease_on_confirmed_trg
  AFTER INSERT ON events
  FOR EACH ROW EXECUTE FUNCTION test_steal_lease_on_confirmed();
`;
const DROP_STEAL_ON_CONFIRMED_TRIGGER = `
DROP TRIGGER IF EXISTS test_steal_lease_on_confirmed_trg ON events;
DROP FUNCTION IF EXISTS test_steal_lease_on_confirmed();
`;

/**
 * Seed a pending agent-ask run + its pending approval card, exactly the shape
 * `queueAgentAsk` produces (legacy ask: no input_schema_validation_version, so
 * approve's validateInput passes without schema enforcement).
 */
async function seedAgentAskRun(
	organizationId: string,
	userId: string,
): Promise<number> {
	const sql = getTestDb();
	const [run] = await sql`
		INSERT INTO runs (
			organization_id, run_type, action_key, action_input,
			created_by_user_id, approval_status, status, created_at
		) VALUES (
			${organizationId}, 'internal', 'agent_ask',
			${sql.json({
				question: "Should we ship the staging change?",
				input_schema: { type: "object" },
			})},
			${userId}, 'pending', 'pending', NOW()
		)
		RETURNING id
	`;
	const runId = Number(run.id);
	await insertEvent({
		entityIds: [],
		organizationId,
		originId: `run_${runId}_pending`,
		title: "Should we ship the staging change?",
		content: null,
		semanticType: "operation",
		runId,
		interactionType: "approval",
		interactionStatus: "pending",
		interactionInputSchema: { type: "object" },
		metadata: {
			tool: "notify",
			action_key: "agent_ask",
			question: "Should we ship the staging change?",
			status: "pending_approval",
			run_id: runId,
		},
		authorName: "agent",
	});
	return runId;
}

/**
 * A pending `manage_agents` builder run whose apply is guaranteed to THROW:
 * the `delete` variant requires `agent_id`, so re-validating the persisted
 * proposal fails, and the family's `isValidProposal` only checks the proposal
 * is non-null — the run claims cleanly and then fails in the out-of-transaction
 * apply, the window `failBuilderRun` writes back into.
 */
async function seedThrowingBuilderRun(
	organizationId: string,
	userId: string,
): Promise<number> {
	const sql = getTestDb();
	const [run] = await sql`
		INSERT INTO runs (
			organization_id, run_type, action_key, action_input,
			created_by_user_id, approval_status, status, created_at
		) VALUES (
			${organizationId}, 'internal', 'manage_agents',
			${sql.json({ action: "delete" })},
			${userId}, 'pending', 'pending', NOW()
		)
		RETURNING id
	`;
	const runId = Number(run.id);
	await insertEvent({
		entityIds: [],
		organizationId,
		originId: `run_${runId}_pending`,
		title: "Agent: delete undefined — pending",
		content: null,
		semanticType: "operation",
		runId,
		interactionType: "approval",
		interactionStatus: "pending",
		metadata: { action_key: "manage_agents", run_id: runId },
		authorName: "agent",
	});
	return runId;
}

/** Minimal worker context for driving the REAL completeActionRun handler. */
function mockWorkerCtx(body: unknown): {
	ctx: Context<{ Bindings: Env }>;
	result: () => { body: unknown; status: number };
} {
	let captured: { body: unknown; status: number } = {
		body: undefined,
		status: 200,
	};
	const ctx = {
		req: { json: async () => body, method: "POST", path: "/", raw: new Request("http://localhost/") },
		var: {},
		get: () => undefined,
		set: () => undefined,
		json: (b: unknown, status?: number) => {
			captured = { body: b, status: status ?? 200 };
			return captured as unknown as Response;
		},
	} as unknown as Context<{ Bindings: Env }>;
	return { ctx, result: () => captured };
}

async function currentApprovalCard(
	runId: number,
	organizationId: string,
): Promise<{ interaction_status: string } | undefined> {
	const rows = await getTestDb()<{ interaction_status: string }>`
		SELECT interaction_status FROM current_event_records
		WHERE run_id = ${runId} AND organization_id = ${organizationId}
			AND semantic_type = 'operation' AND interaction_type = 'approval'
	`;
	return rows[0];
}

describe("approval-run transition atomicity", () => {
	let orgId: string;
	let userId: string;
	let humanCtx: ToolContext;
	let connectionId: number;
	// Same connector, `create_item` set to `auto`: `execute` runs the operation
	// inline with no approval round-trip, the other path that takes a lease.
	let autoConnectionId: number;

	beforeAll(async () => {
		await cleanupTestDatabase();
		await initWorkspaceProvider();
		const { org, user } = await seedOwnerContext({
			orgName: "Approval Transition Org",
		});
		orgId = org.id;
		userId = user.id;
		humanCtx = ownerToolContext(orgId, userId);
		humanCtx.baseUrl = "https://gateway.test/lobu";

		await createTestConnectorDefinition({
			key: CONNECTOR,
			name: "Approval Transition",
			organization_id: orgId,
			auth_schema: { methods: [{ type: "oauth", provider: "test" }] },
		});

		const sql = getTestDb();
		await sql`
			UPDATE connector_definitions
			SET openapi_config = ${sql.json({
				specUrl: "https://api.example.test/openapi.json",
				serverUrl: "https://api.example.test",
			})}
			WHERE organization_id = ${orgId} AND key = ${CONNECTOR}
		`;

		const conn = await createTestConnection({
			organization_id: orgId,
			connector_key: CONNECTOR,
			created_by: userId,
			visibility: "private",
		});
		connectionId = conn.id;
		await upsertEntityApprovalPolicy(orgId, {
			resourceClass: "connector_action",
			connectionId: connectionId,
			effects: { execute: "approval" },
		});

		const accountId = `acct_${connectionId}_transition`;
		await sql`
			INSERT INTO "account" (
			  id, "accountId", "providerId", "userId",
			  "accessToken", "accessTokenExpiresAt", scope, "createdAt", "updatedAt"
			) VALUES (
			  ${accountId}, ${accountId}, 'test', ${userId},
			  'tok', ${new Date(Date.now() + 3_600_000).toISOString()}, 'read write', NOW(), NOW()
			)
		`;
		const profile = await createAuthProfile({
			organizationId: orgId,
			connectorKey: CONNECTOR,
			displayName: "transition test OAuth",
			profileKind: "oauth_account",
			provider: "test",
			accountId,
			status: "active",
			createdBy: userId,
		});
		await sql`
			UPDATE connections
			SET auth_profile_id = ${profile.id}
			WHERE id = ${connectionId}
		`;

		const autoConn = await createTestConnection({
			organization_id: orgId,
			connector_key: CONNECTOR,
			created_by: userId,
			visibility: "private",
		});
		autoConnectionId = autoConn.id;
		await upsertEntityApprovalPolicy(orgId, {
			resourceClass: "connector_action",
			connectionId: autoConnectionId,
			effects: { execute: "auto" },
		});
		await sql`
			UPDATE connections
			SET auth_profile_id = ${profile.id}
			WHERE id = ${autoConnectionId}
		`;

		vi.stubGlobal(
			"fetch",
			vi.fn(
				async (input: string | URL | Request, init?: RequestInit) => {
					const url = String(input);
					if (url === "https://www.googleapis.com/gmail/v1/users/me/profile") {
						if (!replyParent) return new Response(null, { status: 503 });
						return Response.json({ emailAddress: "mailbox@example.com" });
					}
					if (url.startsWith("https://www.googleapis.com/gmail/v1/users/me/threads/thread-1?")) {
						return Response.json({ id: "thread-1", messages: [{
							id: replyParent, internalDate: "1000", payload: { headers: [
								{ name: "Reply-To", value: "reply@example.com" },
								{ name: "Subject", value: "Contract" },
							] },
						}] });
					}
					if (url === "https://www.googleapis.com/gmail/v1/users/me/messages/send" && init?.method === "POST") {
						const message = await new Response(init.body).json();
						sentReplies.push(Buffer.from(message.raw, "base64url").toString("utf8"));
						return Response.json({ id: "sent", threadId: "thread-1" });
					}
					if (url === "https://api.example.test/openapi.json") {
						return new Response(
							JSON.stringify({
								openapi: "3.0.0",
								servers: [{ url: "https://api.example.test" }],
								paths: {
									"/items": {
										post: {
											operationId: "create_item",
											requestBody: {
												content: {
													"application/json": {
														schema: { type: "object" },
													},
												},
											},
											responses: { "200": { description: "ok" } },
										},
									},
								},
							}),
							{
								status: 200,
								headers: { "content-type": "application/json" },
							},
						);
					}
					if (url === "https://api.example.test/items") {
						postItemsCalls += 1;
						if (duringExternalCall) {
							const hook = duringExternalCall;
							duringExternalCall = null;
							await hook();
						}
						if (throwOnPostItems) {
							throwOnPostItems = false;
							throw new Error("upstream socket hang up");
						}
						return new Response(JSON.stringify({ created: true }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					}
					throw new Error(`Unexpected fetch: ${url}`);
				},
			),
		);
	});

	afterEach(async () => {
		duringExternalCall = null;
		throwOnPostItems = false;
		await getTestDb().unsafe(DROP_STEAL_ON_CONFIRMED_TRIGGER);
		// Always drop the failure triggers so they can't leak into other tests
		// that share this DB under the suite's single-fork registry.
		await getTestDb().unsafe(DROP_FAIL_TRIGGER);
		await getTestDb().unsafe(DROP_FAIL_PENDING_TRIGGER);
		await getTestDb().unsafe(DROP_FAIL_FAILED_TRIGGER);
	});

	afterAll(async () => {
		await getTestDb().unsafe(DROP_FAIL_TRIGGER);
		await getTestDb().unsafe(DROP_FAIL_PENDING_TRIGGER);
		await getTestDb().unsafe(DROP_FAIL_FAILED_TRIGGER);
		vi.unstubAllGlobals();
	});

	it("binds a queued Gmail reply to its mailbox owner, exact message and single decision", async () => {
		const sql = getTestDb();
		const key = "google.gmail";
		const version = "1.0.0-test-approval";
		const source = fileURLToPath(new URL("../../../../connectors/src/google_gmail.ts", import.meta.url));
		await createTestConnectorDefinition({
			key, version, name: "Gmail", organization_id: orgId, auth_schema: { methods: [{ type: "oauth", provider: "test" }] },
		});
		await sql`UPDATE connector_definitions SET actions_schema = ${sql.json({
			reply: { name: "Reply", kind: "write", input_schema: { type: "object", required: ["thread_id", "body"] } },
		})} WHERE organization_id = ${orgId} AND key = ${key}`;
		const compiled = await createIsolateConnectorCompiler().compileConnectorForIsolateFromFile(source);
		await sql`UPDATE connector_versions SET compiled_code = ${compiled}
			WHERE connector_key = ${key} AND version = ${version}`;
		const mail = await createTestConnection({
			organization_id: orgId, connector_key: key, created_by: userId, visibility: "private",
		});
		await sql`UPDATE connections SET auth_profile_id = (SELECT auth_profile_id FROM connections WHERE id = ${connectionId})
			WHERE id = ${mail.id}`;
		await upsertEntityApprovalPolicy(orgId, {
			resourceClass: "connector_action", connectionId: mail.id, effects: { execute: "approval" },
		});
		const input = { thread_id: "thread-1", body: "Confirmed.", cc: "copy@example.com" };
		const queue = (idempotency_key: string) => manageOperations({
			action: "execute", connection_id: mail.id, operation_key: "reply", input, idempotency_key,
		}, {} as Env, humanCtx) as Promise<{ run_id: number; status: string }>;
		const session: ToolContext = { ...humanCtx, tokenType: "session", scopes: [...SCOPE_CHECK_NOT_APPLICABLE] };
		const client = await createTestOAuthClient({ redirect_uris: ["https://chat.example.test/oauth/callback"] });
		const hostedCtx: ToolContext = {
			...humanCtx, clientId: client.client_id, mcpSessionId: "gmail-owner-app-session",
			authorizationGrantType: "authorization_code",
		};
		const appContext = async (run_id: number): Promise<ToolContext> => {
			const view = await getApproval({ run_id }, {} as Env, hostedCtx);
			const capability = getMcpResultMeta(view)?.["lobu/approval-capability"];
			expect(typeof capability).toBe("string");
			return { ...hostedCtx, mcpAppApprovalCapability: capability as string };
		};
		const approve = (run_id: number, ctx = session, edit?: Record<string, unknown>) =>
			manageOperations({ action: "approve", run_id, input: edit }, {} as Env, ctx) as Promise<{ approved?: boolean; error?: string }>;
		const queued = await queue("reply-1");
		expect(queued.status).toBe("pending_approval");
		const id = queued.run_id;
		const [card] = await sql`SELECT metadata, interaction_input, interaction_input_schema FROM current_event_records
			WHERE run_id = ${id} AND interaction_type = 'approval' AND semantic_type = 'operation'`;
		expect(Object.fromEntries(card.metadata.review_fields.map((f: { key: string; value: string }) => [f.key, f.value])))
			.toMatchObject({ input_from: "mailbox@example.com", input_to: "reply@example.com", input_cc: input.cc,
				input_subject: "Re: Contract", input_parent_message_id: "original", input_thread_id: input.thread_id, input_body: input.body });
		for (const field of Object.keys(card.interaction_input)) {
			expect(card.interaction_input_schema.properties[field].readOnly).toBe(true);
		}
		const admin = await createTestUser({});
		await addUserToOrganization(admin.id, orgId, "admin");
		const otherAdmin = { ...session, userId: admin.id, memberRole: "admin" } as ToolContext;
		expect((await approve(id, hostedCtx)).approved).not.toBe(true);
		expect(await manageOperations({ action: "reject", run_id: id }, {} as Env, hostedCtx)).toHaveProperty("error");
		expect((await approve(id, otherAdmin)).approved).not.toBe(true);
		expect(await manageOperations({ action: "reject", run_id: id }, {} as Env, otherAdmin)).toHaveProperty("error");
		expect(await manageOperations({
			action: "approve_batch", scope: { connection_id: mail.id },
		}, {} as Env, session)).toHaveProperty("error");
		expect((await approve(id, { ...session, clientId: "delegated" })).approved).not.toBe(true);
		expect((await approve(id, session, { ...input, body: "Changed" })).approved).not.toBe(true);
		expect((await approve(id, session, { ...card.interaction_input, to: "other@example.com" })).approved).not.toBe(true);
		const rejected = await queue("reply-app-reject");
		await resolveApproval({ run_id: rejected.run_id, decision: "reject" }, {} as Env, await appContext(rejected.run_id));
		const [rejectedRun] = await sql`SELECT approval_status, status FROM runs WHERE id = ${rejected.run_id}`;
		expect(rejectedRun).toMatchObject({ approval_status: "rejected", status: "cancelled" });
		expect((await currentApprovalCard(rejected.run_id, orgId))?.interaction_status).toBe("rejected");
		replyParent = "changed";
		expect((await queue("reply-1")).run_id).toBe(id);
		expect((await approve(id)).approved).not.toBe(true);
		const expired = await queue("reply-expired");
		await sql`UPDATE runs SET created_at = NOW() - interval '30 days' WHERE id = ${expired.run_id}`;
		expect((await approve(expired.run_id)).approved).not.toBe(true);
		const legacy = await queue("reply-legacy");
		await sql`UPDATE runs SET run_metadata = '{}'::jsonb WHERE id = ${legacy.run_id}`;
		expect((await approve(legacy.run_id)).approved).not.toBe(true);
		const fresh = await queue("reply-2");
		const [freshCard] = await sql`SELECT interaction_input FROM current_event_records
			WHERE run_id = ${fresh.run_id} AND interaction_type = 'approval' AND semantic_type = 'operation'`;
		const owner = { ...await appContext(fresh.run_id), memberRole: "member" } as ToolContext;
		const click = () => resolveApproval({
			run_id: fresh.run_id, decision: "approve", input: freshCard.interaction_input,
		}, {} as Env, owner);
		const outcomes = await Promise.allSettled([click(), click()]);
		expect(outcomes.filter(outcome => outcome.status === "fulfilled")).toHaveLength(1);
		expect((await queue("reply-2")).run_id).toBe(fresh.run_id);
		const worker = {
			headers: { authorization: "Bearer test-approval-fleet" },
			env: { WORKER_API_TOKEN: "test-approval-fleet" },
		};
		const worker_id = "approval-worker";
		const poll = async () => (await post("/api/workers/poll", { ...worker, body: { worker_id } })).json();
		const job = await poll();
		expect(job.run_id).toBe(fresh.run_id);
		expect(job.action_input.approved_reply.review).toMatchObject({ ...input, to: "reply@example.com", parent_message_id: "changed" });
		expect((await poll()).run_id).toBeUndefined();
		const result = await executeCompiledConnector({
			compiledCode: job.compiled_code ?? compiled,
			job: {
				mode: "action", runId: String(job.run_id), actionKey: job.action_key, actionInput: job.action_input,
				credentials: job.credentials, config: {}, env: {},
			},
		});
		if (result.mode !== "action") throw new Error("Expected an action result");
		expect(result.error).toBeUndefined();
		expect(result.output.message_id).toBe("sent");
		expect(sentReplies).toHaveLength(1);
		expect(sentReplies[0]).toContain("To: reply@example.com");
		expect(sentReplies[0]).toContain("Subject: Re: Contract");
		const completed = await post("/api/workers/complete-action", {
			...worker, body: { worker_id, run_id: fresh.run_id, status: "success", action_output: result.output },
		});
		expect(completed.status).toBe(200);
		// A pre-upgrade server could approve a run without the frozen dispatch
		// envelope. A new worker claim must never fall back to the raw input.
		await sql`UPDATE runs SET approval_status = 'approved' WHERE id = ${legacy.run_id}`;
		expect((await poll()).run_id).toBeUndefined();
		const [old] = await sql`SELECT status FROM runs WHERE id = ${legacy.run_id}`;
		expect(old.status).toBe("cancelled");
		replyParent = "";
		expect(await queue("reply-2")).toMatchObject({ status: "completed", run_id: fresh.run_id });
		expect((await poll()).run_id).toBeUndefined();
		expect(sentReplies).toHaveLength(1);
	});

	it("terminal event write failure rolls back the run's completed state", async () => {
		const sql = getTestDb();
		const queued = (await manageOperations(
			{
				action: "execute",
				connection_id: connectionId,
				operation_key: "create_item",
				input: { body: { value: "transition-test" } },
			},
			{} as Env,
			humanCtx,
		)) as { run_id: number; status: string; event_id: number };
		expect(queued.status).toBe("pending_approval");

		// Before the approve, the card is pending (the queue path is already atomic).
		const before = await sql`
			SELECT interaction_status FROM current_event_records
			WHERE run_id = ${queued.run_id} AND organization_id = ${orgId}
				AND semantic_type = 'operation' AND interaction_type = 'approval'
		`;
		expect(before[0]?.interaction_status).toBe("pending");

		// Force ONLY the terminal 'completed' card INSERT to fail; the 'confirmed'
		// event must still write so the failure is isolated to the terminal phase.
		await sql.unsafe(FAIL_COMPLETED_TRIGGER);

		await expect(
			manageOperations(
				{ action: "approve", run_id: queued.run_id },
				{} as Env,
				humanCtx,
			),
		).rejects.toThrow(/terminal approval-event write failure/);

		// RED today: the `runs.status='completed'` write commits before the card
		// INSERT throws, so the run is left terminal-completed while the card is
		// stuck at 'confirmed'. GREEN after the fix: both writes share one
		// transaction, so the terminal state rolls back and the run is NOT
		// completed (or failed) — it stays in the approved/running claim state.
		const [run] = await sql`
			SELECT approval_status, status, action_output
			FROM runs
			WHERE id = ${queued.run_id} AND organization_id = ${orgId}
		`;
		expect(run.status).not.toBe("completed");
		expect(run.status).not.toBe("failed");
		expect(run.approval_status).toBe("approved");

		// No completed card was ever written; the card stays at the confirmed
		// claim — consistent with a run that never reached terminal state.
		const [card] = await sql`
			SELECT interaction_status FROM current_event_records
			WHERE run_id = ${queued.run_id} AND organization_id = ${orgId}
				AND semantic_type = 'operation' AND interaction_type = 'approval'
		`;
		expect(card?.interaction_status).toBe("approved");
	});

	it.each(['approve', 'reject'] as const)('malformed builder %s leaves its run and card pending and recoverable', async (action) => {
		const sql = getTestDb();
		const runId = await seedAgentAskRun(orgId, userId);
		await sql`UPDATE runs SET action_input = '{}'::jsonb WHERE id = ${runId}`;
		const result = await manageOperations({ action, run_id: runId }, {} as Env, humanCtx)
			.catch((error: Error) => ({ error: error.message }));
		expect(result.error).toBeTruthy();
		const [run] = await sql`SELECT approval_status, status, claimed_by, claimed_at, completed_at, action_output
			FROM runs WHERE id = ${runId} AND organization_id = ${orgId}`;
		expect(run).toEqual({ approval_status: 'pending', status: 'pending', claimed_by: null,
			claimed_at: null, completed_at: null, action_output: null });
		expect((await currentApprovalCard(runId, orgId))?.interaction_status).toBe('pending');
		await sql`UPDATE runs SET action_input = ${sql.json({ question: 'Synthetic recovery?', input_schema: { type: 'object' } })}
			WHERE id = ${runId}`;
		const retry = await manageOperations(action === 'approve'
			? { action, run_id: runId, input: { decision: 'synthetic' } }
			: { action, run_id: runId }, {} as Env, humanCtx);
		expect(retry.error).toBeUndefined();
		expect((await currentApprovalCard(runId, orgId))?.interaction_status).toBe(action === 'approve' ? 'completed' : 'rejected');
	});

	it("builder completion card failure does NOT convert a successful apply into a business failure", async () => {
		const sql = getTestDb();
		const runId = await seedAgentAskRun(orgId, userId);

		// Force ONLY the terminal 'completed' card INSERT to fail; the 'confirmed'
		// claim must still succeed so the failure lands in phase 2 (after apply).
		await sql.unsafe(FAIL_COMPLETED_TRIGGER);

		// The apply (agent-ask returns the human's answer) SUCCEEDED — only the
		// terminal card persistence failed. The persistence error must propagate,
		// not be re-recorded as a business 'failed' via failBuilderRun.
		await expect(
			manageOperations(
				{ action: "approve", run_id: runId, input: { decision: "ship it" } },
				{} as Env,
				humanCtx,
			),
		).rejects.toThrow(/terminal approval-event write failure/);

		const [run] = await sql`
			SELECT approval_status, status, action_output
			FROM runs WHERE id = ${runId} AND organization_id = ${orgId}
		`;
		// The claim committed (approved/running) and phase 2 rolled back: the run
		// is NOT marked 'failed' (a false business failure) and NOT 'completed'.
		expect(run.status).not.toBe("failed");
		expect(run.status).not.toBe("completed");
		expect(run.status).toBe("running");
		expect(run.approval_status).toBe("approved");
		// The successful apply result (the human's ANSWER) is the entire outcome
		// of an agent_ask — it must have been persisted DURABLY before the
		// terminalization attempt, so a failed card write cannot lose it.
		// (RED today: it rolls back with the completed write and reads null.)
		expect(run.action_output).toEqual({ answer: { decision: "ship it" } });

		// Card is still the 'confirmed' claim — no completed card, no failed card.
		expect((await currentApprovalCard(runId, orgId))?.interaction_status).toBe(
			"approved",
		);
	});

	it("agent_ask: a retry after a card-write failure completes the run without losing the answer", async () => {
		const sql = getTestDb();
		const runId = await seedAgentAskRun(orgId, userId);

		await sql.unsafe(FAIL_COMPLETED_TRIGGER);
		await expect(
			manageOperations(
				{ action: "approve", run_id: runId, input: { decision: "ship it" } },
				{} as Env,
				humanCtx,
			),
		).rejects.toThrow(/terminal approval-event write failure/);

		// The run is stuck in the claimed state with the answer durably retained.
		const [stuck] = await sql`
			SELECT status, action_output FROM runs WHERE id = ${runId}
		`;
		expect(stuck.status).toBe("running");
		expect(stuck.action_output).toEqual({ answer: { decision: "ship it" } });

		// Drop the failure trigger; a re-approve must RECONCILE the stuck run —
		// terminalize it from the durable output — instead of reporting "not
		// pending approval" (RED today: the run can never be approved again).
		await sql.unsafe(DROP_FAIL_TRIGGER);
		const retried = (await manageOperations(
			{ action: "approve", run_id: runId },
			{} as Env,
			humanCtx,
		)) as { approved?: boolean; error?: string };
		expect(retried.error).toBeUndefined();
		expect(retried.approved).toBe(true);

		const [run] = await sql`
			SELECT status, action_output FROM runs WHERE id = ${runId}
		`;
		expect(run.status).toBe("completed");
		expect(run.action_output).toEqual({ answer: { decision: "ship it" } });
		expect((await currentApprovalCard(runId, orgId))?.interaction_status).toBe(
			"completed",
		);
	});

	it("inline action: a card-write failure retains the output and a retry completes WITHOUT re-executing the mutation", async () => {
		const sql = getTestDb();
		const postItemsBefore = postItemsCalls;
		const queued = (await manageOperations(
			{
				action: "execute",
				connection_id: connectionId,
				operation_key: "create_item",
				input: { body: { value: "retry-no-rexec" } },
			},
			{} as Env,
			humanCtx,
		)) as { run_id: number };
		expect(queued.status).toBe("pending_approval");

		await sql.unsafe(FAIL_COMPLETED_TRIGGER);
		await expect(
			manageOperations(
				{ action: "approve", run_id: queued.run_id },
				{} as Env,
				humanCtx,
			),
		).rejects.toThrow(/terminal approval-event write failure/);

		// The external POST ran exactly once and its result was retained.
		expect(postItemsCalls).toBe(postItemsBefore + 1);
		const [stuck] = await sql`
			SELECT status, approval_status, action_output FROM runs WHERE id = ${queued.run_id}
		`;
		expect(stuck.status).toBe("running");
		expect(stuck.approval_status).toBe("approved");
		expect(stuck.action_output).toEqual({ body: { created: true } });

		// Re-approve after the trigger is gone: the run completes from the
		// durable output — the external mutation is NOT repeated.
		await sql.unsafe(DROP_FAIL_TRIGGER);
		const retried = (await manageOperations(
			{ action: "approve", run_id: queued.run_id },
			{} as Env,
			humanCtx,
		)) as { approved?: boolean; error?: string };
		expect(retried.error).toBeUndefined();
		expect(retried.approved).toBe(true);

		expect(postItemsCalls).toBe(postItemsBefore + 1);
		const [run] = await sql`
			SELECT status, action_output FROM runs WHERE id = ${queued.run_id}
		`;
		expect(run.status).toBe("completed");
		expect(run.action_output).toEqual({ body: { created: true } });
		expect((await currentApprovalCard(queued.run_id, orgId))?.interaction_status).toBe(
			"completed",
		);
	});

	it("auto-mode execute reports the lost lease instead of overwriting the run", async () => {
		const sql = getTestDb();
		const postItemsBefore = postItemsCalls;
		// An auto-mode `execute` claims the run in the same INSERT that sets it
		// `running`, so the lease is already held when the external call goes
		// out. The run id is not knowable before that INSERT, so the thief
		// targets the connection's one running run.
		duringExternalCall = async () => {
			await sql`
				UPDATE runs SET claimed_by = ${THIEF}
				WHERE connection_id = ${autoConnectionId}
					AND run_type = 'action'
					AND status = 'running'
			`;
		};
		const result = (await manageOperations(
			{
				action: "execute",
				connection_id: autoConnectionId,
				operation_key: "create_item",
				input: { body: { value: "auto-stolen-lease" } },
			},
			{} as Env,
			humanCtx,
		)) as { run_id: number; status: string; error_message?: string };

		expect(postItemsCalls).toBe(postItemsBefore + 1);
		expect(result.status).toBe("failed");
		expect(result.error_message).toMatch(/lost its run lease/i);

		const [run] = await sql`
			SELECT status, claimed_by, action_output, completed_at
			FROM runs WHERE id = ${result.run_id}
		`;
		expect(run.claimed_by).toBe(THIEF);
		expect(run.status).toBe("running");
		expect(run.action_output).toBeNull();
		expect(run.completed_at).toBeNull();
	});

	it("approve does not overwrite a run whose lease was stolen mid-execution", async () => {
		const sql = getTestDb();
		const postItemsBefore = postItemsCalls;
		const queued = (await manageOperations(
			{
				action: "execute",
				connection_id: connectionId,
				operation_key: "create_item",
				input: { body: { value: "stolen-lease" } },
			},
			{} as Env,
			humanCtx,
		)) as { run_id: number };
		expect(queued.status).toBe("pending_approval");

		// Approve claims the run under a `gateway-inline-<uuid>` owner. The POST
		// then hands it to another owner before the terminal write lands.
		duringExternalCall = async () => {
			await sql`UPDATE runs SET claimed_by = ${THIEF} WHERE id = ${queued.run_id}`;
		};
		const approved = (await manageOperations(
			{ action: "approve", run_id: queued.run_id },
			{} as Env,
			humanCtx,
		)) as { approved?: boolean; error?: string };

		// The external mutation still ran exactly once — the fence guards the
		// WRITE-BACK, not the call.
		expect(postItemsCalls).toBe(postItemsBefore + 1);
		expect(approved.approved).toBeUndefined();
		expect(approved.error).toMatch(/already decided while this request was in flight/i);

		const [run] = await sql`
			SELECT status, claimed_by, action_output, completed_at
			FROM runs WHERE id = ${queued.run_id}
		`;
		// Neither phase wrote: the durable output stays untouched and the run is
		// left to whoever holds it now.
		expect(run.claimed_by).toBe(THIEF);
		expect(run.status).toBe("running");
		expect(run.action_output).toBeNull();
		expect(run.completed_at).toBeNull();
		expect((await currentApprovalCard(queued.run_id, orgId))?.interaction_status).toBe(
			"approved",
		);
	});

	it("a THROWN external call does not overwrite a run whose lease moved", async () => {
		const sql = getTestDb();
		// A thrown request terminalizes through `failRun`, the last unfenced
		// terminal write on the inline path: it fired on id + organization_id
		// alone, so it relabelled whatever the new owner had already recorded.
		throwOnPostItems = true;
		duringExternalCall = async () => {
			await sql`
				UPDATE runs SET claimed_by = ${THIEF}
				WHERE connection_id = ${autoConnectionId}
					AND run_type = 'action'
					AND status = 'running'
			`;
		};
		const result = (await manageOperations(
			{
				action: "execute",
				connection_id: autoConnectionId,
				operation_key: "create_item",
				input: { body: { value: "auto-thrown-stolen" } },
			},
			{} as Env,
			humanCtx,
		)) as { run_id: number; status: string; error_message?: string };

		expect(result.status).toBe("failed");
		expect(result.error_message).toMatch(/lost its run lease/i);
		const [run] = await sql`
			SELECT status, claimed_by, error_message, completed_at
			FROM runs WHERE id = ${result.run_id}
		`;
		expect(run.claimed_by).toBe(THIEF);
		expect(run.status).toBe("running");
		expect(run.error_message).toBeNull();
		expect(run.completed_at).toBeNull();
	});

	it("a THROWN external call still terminalizes a run its owner still holds", async () => {
		const sql = getTestDb();
		throwOnPostItems = true;
		const result = (await manageOperations(
			{
				action: "execute",
				connection_id: autoConnectionId,
				operation_key: "create_item",
				input: { body: { value: "auto-thrown-kept" } },
			},
			{} as Env,
			humanCtx,
		)) as { run_id: number; status: string; error_message?: string };

		// The fence blocks a LOST lease, never the ordinary failure path.
		expect(result.status).toBe("failed");
		expect(result.error_message).toMatch(/socket hang up/i);
		const [run] = await sql`
			SELECT status, error_message FROM runs WHERE id = ${result.run_id}
		`;
		expect(run.status).toBe("failed");
		expect(String(run.error_message)).toMatch(/socket hang up/i);
	});

	it("approve does not record a FAILURE on a run whose lease was stolen", async () => {
		const sql = getTestDb();
		const queued = (await manageOperations(
			{
				action: "execute",
				connection_id: connectionId,
				operation_key: "create_item",
				input: { body: { value: "approve-fail-stolen" } },
			},
			{} as Env,
			humanCtx,
		)) as { run_id: number; status: string };
		expect(queued.status).toBe("pending_approval");

		// deferTerminalWrite means the inline execution wrote nothing, so
		// handleApprove's failure lane is the ONLY terminal write for this run.
		throwOnPostItems = true;
		duringExternalCall = async () => {
			await sql`UPDATE runs SET claimed_by = ${THIEF} WHERE id = ${queued.run_id}`;
		};
		const approved = (await manageOperations(
			{ action: "approve", run_id: queued.run_id },
			{} as Env,
			humanCtx,
		)) as { approved?: boolean; error?: string };

		expect(approved.approved).toBeUndefined();
		expect(approved.error).toMatch(
			/already decided while this request was in flight/i,
		);
		const [run] = await sql`
			SELECT status, claimed_by, error_message, completed_at
			FROM runs WHERE id = ${queued.run_id}
		`;
		expect(run.claimed_by).toBe(THIEF);
		expect(run.status).toBe("running");
		expect(run.error_message).toBeNull();
		expect(run.completed_at).toBeNull();
		// The card must NOT be superseded to 'failed' on a run we no longer own.
		expect(
			(await currentApprovalCard(queued.run_id, orgId))?.interaction_status,
		).toBe("approved");
	});

	it("a failed builder apply does not overwrite a run whose lease was stolen", async () => {
		const sql = getTestDb();
		const runId = await seedThrowingBuilderRun(orgId, userId);
		await sql.unsafe(STEAL_ON_CONFIRMED_TRIGGER);

		const result = (await manageOperations(
			{ action: "approve", run_id: runId },
			{} as Env,
			humanCtx,
		)) as { approved?: boolean; error?: string };

		expect(result.approved).toBeUndefined();
		expect(result.error).toMatch(
			/already decided while this request was in flight/i,
		);
		const [run] = await sql`
			SELECT status, claimed_by, error_message, completed_at
			FROM runs WHERE id = ${runId}
		`;
		expect(run.claimed_by).toBe(THIEF);
		expect(run.status).toBe("running");
		expect(run.error_message).toBeNull();
		expect(run.completed_at).toBeNull();
		expect((await currentApprovalCard(runId, orgId))?.interaction_status).toBe(
			"approved",
		);
	});

	it("a failed builder apply terminalizes a run its owner still holds", async () => {
		const sql = getTestDb();
		const runId = await seedThrowingBuilderRun(orgId, userId);

		const result = (await manageOperations(
			{ action: "approve", run_id: runId },
			{} as Env,
			humanCtx,
		)) as { approved?: boolean; message?: string; error?: string };

		expect(result.error).toBeUndefined();
		expect(result.approved).toBe(true);
		expect(result.message).toMatch(/approved but failed/i);
		const [run] = await sql`
			SELECT status, claimed_by, error_message FROM runs WHERE id = ${runId}
		`;
		expect(run.status).toBe("failed");
		expect(String(run.claimed_by)).toMatch(/^gateway-inline-/);
		expect(String(run.error_message)).toMatch(/Invalid arguments for manage_agents: .*agent_id/);
		expect((await currentApprovalCard(runId, orgId))?.interaction_status).toBe(
			"failed",
		);
	});

	describe("connector execute queue path (#2033 item 16)", () => {
		const countRuns = async () =>
			(await getTestDb()`SELECT count(*)::int AS n FROM runs WHERE organization_id = ${orgId} AND connector_key = ${CONNECTOR}`)[0].n;
		const countApprovalCards = async () =>
			(await getTestDb()`
				SELECT count(*)::int AS n FROM events
				WHERE organization_id = ${orgId} AND interaction_type = 'approval' AND connector_key = ${CONNECTOR}
			`)[0].n;
		const queue = (ctx: ToolContext = humanCtx) =>
			manageOperations(
				{ action: "execute", connection_id: connectionId, operation_key: "create_item", input: { body: {} } },
				{} as Env,
				ctx,
			);

		it("commits the pending run and its approval card together, readable by run id", async () => {
			const sql = getTestDb();
			const runsBefore = await countRuns();
			const result = (await queue({ ...humanCtx, mcpSessionId: "session-approval-atomicity" })) as {
				status: string; run_id: number; event_id: number; approval_url?: string;
			};

			expect(result.status).toBe("pending_approval");
			expect(result.event_id).toBeGreaterThan(0);
			expect(result.approval_url).toBeTruthy();
			const [run] = await sql`
				SELECT status, approval_status, created_by_user_id FROM runs
				WHERE id = ${result.run_id} AND organization_id = ${orgId}
			`;
			expect(run).toMatchObject({ status: "pending", approval_status: "pending", created_by_user_id: userId });

			// What the /memory?run_ids= page reads; a stranded run would have none.
			const cards = await sql`
				SELECT id, interaction_type, interaction_status, metadata FROM events
				WHERE run_id = ${result.run_id} AND organization_id = ${orgId}
			`;
			expect(cards).toHaveLength(1);
			expect(cards[0]).toMatchObject({
				id: result.event_id,
				interaction_type: "approval",
				interaction_status: "pending",
				metadata: {
					mcp_session_id: "session-approval-atomicity",
					initiator: { kind: "user", user_id: userId },
				},
			});
			expect(await countRuns()).toBe(runsBefore + 1);
		});

		it.each([
			["approval card", "NEW.interaction_type = 'approval' AND NEW.interaction_status = 'pending'"],
			["admin inbox notification", "NEW.metadata->>'notification_type' = 'action_approval_needed'"],
		])("a failed %s write rolls back the pending run and card", async (_label, condition) => {
			const sql = getTestDb();
			const runsBefore = await countRuns();
			const cardsBefore = await countApprovalCards();

			await sql.unsafe(
				FAIL_PENDING_TRIGGER.replace(
					"NEW.interaction_type = 'approval' AND NEW.interaction_status = 'pending'",
					condition,
				),
			);
			await expect(queue()).rejects.toThrow(/pending approval-event write failure/);

			expect(await countRuns()).toBe(runsBefore);
			expect(await countApprovalCards()).toBe(cardsBefore);
		});
	});

	it("queueAgentAsk run + pending card commit atomically (card failure leaves no run)", async () => {
		const sql = getTestDb();
		const runsBefore = await sql`
			SELECT count(*)::int AS n FROM runs WHERE organization_id = ${orgId} AND run_type = 'internal'
		`;
		const eventsBefore = await sql`
			SELECT count(*)::int AS n FROM events
			WHERE organization_id = ${orgId} AND interaction_type = 'approval'
		`;

		await sql.unsafe(FAIL_PENDING_TRIGGER);
		await expect(
			queueAgentAsk({
				ctx: humanCtx,
				question: "Queue-path atomicity check",
				body: null,
				inputSchema: { type: "object" },
			}),
		).rejects.toThrow(/pending approval-event write failure/);

		// The run INSERT shared the rolled-back transaction: no stranded pending
		// run and no orphaned card.
		const runsAfter = await sql`
			SELECT count(*)::int AS n FROM runs WHERE organization_id = ${orgId} AND run_type = 'internal'
		`;
		expect(runsAfter[0].n).toBe(runsBefore[0].n);
		const eventsAfter = await sql`
			SELECT count(*)::int AS n FROM events
			WHERE organization_id = ${orgId} AND interaction_type = 'approval'
		`;
		expect(eventsAfter[0].n).toBe(eventsBefore[0].n);
	});

	it.each(["question", "connector"] as const)(
		"reject preserves the proposer rationale and exposes the reviewer reason for %s approvals",
		async (kind) => {
			const runId = kind === "question"
				? (await queueAgentAsk({
					ctx: humanCtx,
					question: "Approve this preview?",
					body: "Review the source before deciding.",
					inputSchema: { type: "object" },
				})).runId
				: ((await manageOperations(
					{
						action: "execute",
						connection_id: connectionId,
						operation_key: "create_item",
						input: { body: { value: "rejection-preview" } },
					},
					{} as Env,
					humanCtx,
				)) as { run_id: number }).run_id;
			const sql = getTestDb();
			const [before] = await sql`
				SELECT metadata FROM current_event_records
				WHERE run_id = ${runId} AND organization_id = ${orgId}
					AND interaction_type = 'approval'
			`;
			const rejected = await manageOperations(
				{ action: "reject", run_id: runId, reason: "Missing source indicators." },
				{} as Env,
				humanCtx,
			);
			expect(rejected).toMatchObject({ rejected: true, run_id: runId });
			const [after] = await sql`
				SELECT metadata, interaction_status FROM current_event_records
				WHERE run_id = ${runId} AND organization_id = ${orgId}
					AND interaction_type = 'approval'
			`;
			expect(after.interaction_status).toBe("rejected");
			expect(after.metadata.reject_reason).toBe("Missing source indicators.");
			expect(after.metadata.reason).toBe(before.metadata.reason);
		},
	);

	it("policy rejection preserves the proposal reason and records why approval was blocked", async () => {
		const queued = await manageOperations(
			{ action: "execute", connection_id: connectionId, operation_key: "create_item", input: { name: "blocked item" } },
			{} as Env,
			humanCtx,
		) as { run_id: number };
		const sql = getTestDb();
		const [before] = await sql`
			SELECT metadata FROM current_event_records
			WHERE run_id = ${queued.run_id} AND organization_id = ${orgId}
				AND interaction_type = 'approval'
		`;
		try {
			await upsertEntityApprovalPolicy(orgId, {
				resourceClass: "connector_action",
				connectionId,
				effects: { execute: "deny" },
			});
			const result = await manageOperations(
				{ action: "approve", run_id: queued.run_id },
				{} as Env,
				humanCtx,
			);
			expect(result).toMatchObject({ error: expect.stringContaining("Policy now blocks") });
			const [after] = await sql`
				SELECT metadata, interaction_status FROM current_event_records
				WHERE run_id = ${queued.run_id} AND organization_id = ${orgId}
					AND interaction_type = 'approval'
			`;
			expect(after.interaction_status).toBe("rejected");
			expect(after.metadata.reject_reason).toBe("Policy now blocks 'create_item' for the requesting principal.");
			expect(after.metadata.reason).toBe(before.metadata.reason);
		} finally {
			await upsertEntityApprovalPolicy(orgId, {
				resourceClass: "connector_action",
				connectionId,
				effects: { execute: "approval" },
			});
		}
	});

	it("reject on a run with no approval card fails closed — the cancelled run write rolls back", async () => {
		const sql = getTestDb();
		// Corruption case: a pending connector-operation run whose approval card
		// was never written (bypasses the #2033 atomic queue). The reject must
		// NOT commit the cancelled write without a card.
		const [run] = await sql`
			INSERT INTO runs (
				organization_id, run_type, status, approval_status, action_key, created_at
			) VALUES (
				${orgId}, 'action', 'pending', 'pending', 'create_issue', NOW()
			)
			RETURNING id
		`;
		const runId = Number(run.id);

		await expect(
			manageOperations(
				{ action: "reject", run_id: runId, reason: "no card" },
				{} as Env,
				humanCtx,
			),
		).rejects.toThrow(/approval card is missing/);

		// The cancelled write shared the rolled-back transaction (the guard runs
		// INSIDE it): the run is still pending/pending, not cancelled.
		const [row] = await sql`
			SELECT approval_status, status FROM runs WHERE id = ${runId}
		`;
		expect(row.approval_status).toBe("pending");
		expect(row.status).toBe("pending");
	});

	it.each(["approval", "check"] as const)("%s queueing is serialized against connection deletion", async (effect) => {
		// The runs FK lock alone lets an insert proceed after the tombstone.
		// Queueing must recheck that the connection is live under its lock.
		const lockConn = await createTestConnection({
			organization_id: orgId,
			connector_key: CONNECTOR,
			created_by: userId,
			visibility: "private",
		});

		const actorCtx = effect === "check"
			? { ...humanCtx, agentId: (await createTestAgent({ organizationId: orgId, ownerUserId: userId })).agentId }
			: humanCtx;
		await upsertEntityApprovalPolicy(orgId, {
			resourceClass: "connector_action",
			connectionId: lockConn.id,
			...(effect === "check" ? { kind: "guardrail", note: "Verify the request." } : {}),
			effects: { execute: effect },
		});

		const locker = postgres(process.env.DATABASE_URL as string, { max: 1 });
		let executePromise: Promise<Record<string, unknown>> | undefined;
		let outcome: Record<string, unknown> | undefined;
		try {
			await locker.begin(async (tx) => {
				// Simulate an in-flight delete holding the exclusive lock.
				await tx`
					SELECT 1 FROM connections
					WHERE id = ${lockConn.id} AND organization_id = ${orgId}
						AND deleted_at IS NULL
					FOR UPDATE
				`;

				// A queue request races the delete. It is NOT awaited inside the
				// delete transaction: its connection-row lock (or the FK's
				// key-share lock) blocks until the delete commits, and the delete
				// must not wait on it or the pair deadlocks.
				executePromise = manageOperations(
					{
						action: "execute",
						connection_id: lockConn.id,
						operation_key: "create_item",
						input: { body: { value: "lock-gap" } },
					},
					{} as Env,
					actorCtx,
				).then(
					(result) => ({ ok: result as Record<string, unknown> }),
					(error) => ({ rejected: String((error as Error).message) }),
				);

				const [{ pid }] = await tx`SELECT pg_backend_pid() AS pid`;
				await vi.waitFor(async () => {
					const [waiting] = await getTestDb()`
						SELECT EXISTS (
							SELECT 1 FROM pg_stat_activity
							WHERE ${pid} = ANY(pg_blocking_pids(pg_stat_activity.pid))
						) AS blocked
					`;
					expect(waiting.blocked).toBe(true);
				});

				// The delete commits its tombstone; only then may the queue
				// proceed — and it must be refused because the connection is gone.
				await tx`
					UPDATE connections
					SET deleted_at = NOW(), status = 'paused', updated_at = NOW()
					WHERE id = ${lockConn.id}
				`;
			});
			// locker.begin committed here: the FOR UPDATE is released and the
			// queue either completed (RED) or was refused (GREEN).
			outcome = await executePromise;
		} finally {
			await locker.end();
		}
		// The queue did NOT create a pending approval on the deleted connection:
		// either an error result or a rejection is the accepted outcome.
		const record = (outcome ?? {}) as Record<string, unknown>;
		expect("rejected" in record || "error" in record).toBe(true);

		const runs = await getTestDb()`
			SELECT count(*)::int AS n FROM runs
			WHERE connection_id = ${lockConn.id}
				AND run_type = 'action'
				AND approval_status = ${effect === 'check' ? 'check' : 'pending'}
		`;
		expect(runs[0].n).toBe(0);
	});
});

describe("worker completeActionRun card atomicity", () => {
	let orgId: string;
	let connectionId: number;

	beforeAll(async () => {
		await cleanupTestDatabase();
		const org = await createTestOrganization({ name: "complete action atomicity" });
		orgId = org.id;
		const [conn] = (await getTestDb()`
			INSERT INTO connections (
				organization_id, connector_key, status, visibility, slug,
				created_at, updated_at
			) VALUES (
				${orgId}, 'chrome', 'active', 'org', 'complete-action-test', NOW(), NOW()
			)
			RETURNING id
		`) as unknown as Array<{ id: number }>;
		connectionId = Number(conn.id);
	});

	afterEach(async () => {
		await getTestDb().unsafe(DROP_FAIL_TRIGGER);
		await getTestDb().unsafe(DROP_FAIL_FAILED_TRIGGER);
	});

	afterAll(async () => {
		await getTestDb().unsafe(DROP_FAIL_TRIGGER);
		await getTestDb().unsafe(DROP_FAIL_FAILED_TRIGGER);
	});

	async function seedClaimedRun(opts: {
		approvalStatus: string;
		withCard: boolean;
	}): Promise<number> {
		const sql = getTestDb();
		const [run] = (await sql`
			INSERT INTO runs (
				organization_id, run_type, connection_id, connector_key,
				connector_version, action_key, approval_status, status,
				claimed_by, claimed_at, created_at
			) VALUES (
				${orgId}, 'action', ${connectionId}, 'chrome',
				'0.2.0', 'navigate', ${opts.approvalStatus}, 'running',
				'worker-complete-test', NOW(), NOW()
			)
			RETURNING id
		`) as unknown as Array<{ id: number }>;
		const runId = Number(run.id);
		if (opts.withCard) {
			await insertEvent({
				entityIds: [],
				organizationId: orgId,
				originId: `run_${runId}_confirmed`,
				title: "navigate — executing",
				content: null,
				semanticType: "operation",
				connectorKey: "chrome",
				runId,
				interactionType: "approval",
				interactionStatus: "approved",
				interactionInputSchema: null,
				metadata: {
					action_key: "navigate",
					status: "confirmed",
					run_id: runId,
				},
				authorName: "agent",
			});
		}
		return runId;
	}

	it("auto/no-approval run finalizes normally with no card (worker action preserved)", async () => {
		const runId = await seedClaimedRun({
			approvalStatus: "auto",
			withCard: false,
		});
		const { ctx, result } = mockWorkerCtx({
			run_id: runId,
			worker_id: "worker-complete-test",
			status: "success",
			action_output: { ok: true },
		});
		await completeActionRun(ctx);
		expect((result().body as { success?: boolean }).success).toBe(true);

		const [run] = await getTestDb()`
			SELECT status, action_output FROM runs WHERE id = ${runId}
		`;
		expect(run.status).toBe("completed");
		expect(run.action_output).toEqual({ ok: true });
	});

	it("strips NUL bytes from worker action output before persisting it", async () => {
		const runId = await seedClaimedRun({
			approvalStatus: "auto",
			withCard: false,
		});
		const { ctx, result } = mockWorkerCtx({
			run_id: runId,
			worker_id: "worker-complete-test",
			status: "success",
			action_output: {
				["std\u0000out"]: "before\u0000after",
				nested: ["x\u0000y"],
			},
		});
		await completeActionRun(ctx);
		expect((result().body as { success?: boolean }).success).toBe(true);

		const [run] = await getTestDb()`
			SELECT status, action_output FROM runs WHERE id = ${runId}
		`;
		expect(run.status).toBe("completed");
		expect(run.action_output).toEqual({
			stdout: "beforeafter",
			nested: ["xy"],
		});
	});

	it("strips NUL bytes from worker action errors before persisting them", async () => {
		const runId = await seedClaimedRun({
			approvalStatus: "auto",
			withCard: false,
		});
		const { ctx, result } = mockWorkerCtx({
			run_id: runId,
			worker_id: "worker-complete-test",
			status: "failed",
			error_message: "Bad\u0000 file descriptor",
		});
		await completeActionRun(ctx);
		expect((result().body as { success?: boolean }).success).toBe(true);

		const [run] = await getTestDb()`
			SELECT status, error_message FROM runs WHERE id = ${runId}
		`;
		expect(run.status).toBe("failed");
		expect(run.error_message).toBe("Bad file descriptor");
	});

	it("approval run terminal card write failure rolls the terminal state back", async () => {
		const runId = await seedClaimedRun({
			approvalStatus: "approved",
			withCard: true,
		});
		await getTestDb().unsafe(FAIL_COMPLETED_TRIGGER);

		const { ctx, result } = mockWorkerCtx({
			run_id: runId,
			worker_id: "worker-complete-test",
			status: "success",
			action_output: { ok: true },
		});
		await expect(completeActionRun(ctx)).rejects.toBeInstanceOf(HTTPException);
		expect((result().body as { error?: string }).error).toMatch(
			/terminal approval-event write failure/,
		);
		expect(result().status).toBe(500);

		// The finalizeRun write shared the rolled-back transaction: the run is
		// still running (not completed) and the card is untouched.
		const [run] = await getTestDb()`
			SELECT status FROM runs WHERE id = ${runId}
		`;
		expect(run.status).toBe("running");
		expect((await currentApprovalCard(runId, orgId))?.interaction_status).toBe(
			"approved",
		);
	});

	it("approval run with a missing card fails closed (terminal state rolled back)", async () => {
		// Corruption case: approval-gated run whose card was never written or was
		// lost. The completion must NOT commit the terminal state without a card.
		const runId = await seedClaimedRun({
			approvalStatus: "approved",
			withCard: false,
		});
		const { ctx, result } = mockWorkerCtx({
			run_id: runId,
			worker_id: "worker-complete-test",
			status: "success",
			action_output: { ok: true },
		});
		await expect(completeActionRun(ctx)).rejects.toBeInstanceOf(HTTPException);
		expect((result().body as { error?: string }).error).toMatch(
			/approval card is missing/,
		);
		expect(result().status).toBe(500);

		const [run] = await getTestDb()`
			SELECT status FROM runs WHERE id = ${runId}
		`;
		expect(run.status).toBe("running");
	});

	it("worker pre-dispatch failure supersedes the approved card atomically", async () => {
		const runId = await seedClaimedRun({
			approvalStatus: "approved",
			withCard: true,
		});

		const changed = await failClaimedWorkerRun({
			runId,
			workerId: "worker-complete-test",
			errorMessage: "connector code unavailable",
		});

		expect(changed).toBe(true);
		const [run] = await getTestDb()`
			SELECT status, error_message FROM runs WHERE id = ${runId}
		`;
		expect(run.status).toBe("failed");
		expect(run.error_message).toBe("connector code unavailable");
		expect((await currentApprovalCard(runId, orgId))?.interaction_status).toBe(
			"failed",
		);
	});

	describe.each([false, true])("source-read payload on worker failure (cancel=%s)", (cancel) => {
		it.each([
			{ kind: "device feed read", actionKey: DEVICE_FEED_READ_ACTION_KEY, sourceRead: false,
				expectedInput: { scrubbed: true, feed_key: "files" } },
			{ kind: "metadata source read", actionKey: "navigate", sourceRead: true,
				expectedInput: { scrubbed: true } },
			{ kind: "device feed read with source metadata", actionKey: DEVICE_FEED_READ_ACTION_KEY, sourceRead: true,
				expectedInput: { scrubbed: true } },
			{ kind: "ordinary action", actionKey: "navigate", sourceRead: false, expectedInput: null },
		])("atomically finalizes $kind", async ({ actionKey, sourceRead, expectedInput }) => {
			const sql = getTestDb();
			const runId = await seedClaimedRun({ approvalStatus: "auto", withCard: false });
			const actionInput = { feed_key: "files", query: "private caller query", limit: 10 };
			const actionOutput = { rows: [{ name: "private source row" }] };
			// Cancellation is read by lockAgentTurnRun only for native agent turns.
			await sql`
				UPDATE runs SET run_type = ${cancel ? "agent_turn" : "action"},
					action_key = ${actionKey}, action_input = ${sql.json(actionInput)},
					action_output = ${sql.json(actionOutput)},
					run_metadata = ${sql.json({
						[SOURCE_FEED_READ_METADATA_KEY]: sourceRead,
						...(cancel ? { cancel_requested_at: "2026-01-01T00:00:00Z" } : {}),
					})}
				WHERE id = ${runId}
			`;

			// A non-deferred trigger checks NEW at the terminal UPDATE, so a later
			// scrub cannot hide a privacy window, even within the same transaction.
			await sql.unsafe(`
CREATE FUNCTION test_require_claim_failure_scrub() RETURNS trigger AS $fn$
BEGIN
  IF OLD.status IS DISTINCT FROM NEW.status
     AND NEW.status IN ('completed', 'failed', 'cancelled', 'timeout')
     AND (OLD.action_key = '${DEVICE_FEED_READ_ACTION_KEY}'
       OR OLD.run_metadata->>'${SOURCE_FEED_READ_METADATA_KEY}' = 'true')
     AND (NEW.action_output IS NOT NULL OR NEW.action_input IS DISTINCT FROM
       CASE WHEN OLD.run_metadata->>'${SOURCE_FEED_READ_METADATA_KEY}' = 'true'
         THEN '{"scrubbed":true}'::jsonb
         ELSE jsonb_build_object('scrubbed', true, 'feed_key', OLD.action_input->>'feed_key') END) THEN
    RAISE EXCEPTION 'source-read terminal UPDATE must scrub input and SQL-null output';
  END IF;
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;
CREATE TRIGGER test_require_claim_failure_scrub_trg BEFORE UPDATE ON runs
  FOR EACH ROW EXECUTE FUNCTION test_require_claim_failure_scrub();
`);
			try {
				if (expectedInput) {
					await expect(sql`UPDATE runs SET status = ${cancel ? "cancelled" : "failed"} WHERE id = ${runId}`)
						.rejects.toThrow("source-read terminal UPDATE must scrub input and SQL-null output");
				}
				expect(await failClaimedWorkerRun({
					runId, workerId: "worker-complete-test", errorMessage: "connector code unavailable",
				})).toBe(true);
			} finally {
				await sql.unsafe(`DROP TRIGGER test_require_claim_failure_scrub_trg ON runs;
DROP FUNCTION test_require_claim_failure_scrub();`);
			}
			const [row] = await sql`
				SELECT status, outcome, action_input, action_output FROM runs WHERE id = ${runId}
			`;
			expect(row).toEqual({
				status: cancel ? "cancelled" : "failed",
				outcome: cancel ? null : "infra_error",
				action_input: expectedInput ?? actionInput,
				action_output: expectedInput ? null : actionOutput,
			});
		});
	});

	it("worker pre-dispatch failure rolls back when the failed card write fails", async () => {
		const runId = await seedClaimedRun({
			approvalStatus: "approved",
			withCard: true,
		});
		await getTestDb().unsafe(FAIL_FAILED_TRIGGER);

		await expect(
			failClaimedWorkerRun({
				runId,
				workerId: "worker-complete-test",
				errorMessage: "connector code unavailable",
			}),
		).rejects.toThrow(/failed approval-event write failure/);

		const [run] = await getTestDb()`
			SELECT status, error_message FROM runs WHERE id = ${runId}
		`;
		expect(run.status).toBe("running");
		expect(run.error_message).toBeNull();
		expect((await currentApprovalCard(runId, orgId))?.interaction_status).toBe(
			"approved",
		);
	});
});
