import { upsertEntityApprovalPolicy } from "../../authz/entity-policy";
import { resolveRunConnectorPolicy } from "../../authz/operation-run-policy";
import { connectionOperationsExecutor } from "../../gateway/connections/platforms/connector-chat-platform";
import type { PlatformConnection } from "../../gateway/connections/types";
import GoogleCalendarConnector from "@lobu/connectors/google_calendar";
import { createIsolateConnectorCompiler } from "@lobu/connector-worker/compile";
import { fileInputSchema } from "@lobu/connector-sdk";
import { createHmac } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MCP_PROTOCOL_VERSION, REDACTED_SENTINEL } from "@lobu/core";
import * as egress from "@lobu/connector-worker/egress";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Env } from "../../index";
import * as dbClient from "../../db/client";
import { createAutomationRun, createConnectorOperationRun } from "../../runs/queue-service";
import * as classifier from "../../gateway/inference/predict-classifier";
import { BROWSER_GROUP_TITLE_PREFIX } from "../../worker-api/browser-action-context";
import { manageAuthProfiles } from "../../tools/admin/manage_auth_profiles";
import { manageConnections } from "../../tools/admin/manage_connections";
import { runStandardWebhookDeliveryAttempt } from "../../operations/standard-webhook-delivery";
import { STANDARD_WEBHOOK_DELIVERY_TASK, type StandardWebhookDeliveryTaskPayload } from "../../scheduled/task-definitions";
import { manageOperations } from "../../tools/admin/manage_operations";
import type { ToolContext } from "../../tools/registry";
import { createAuthProfile } from "../../utils/auth-profiles";
import { getAutomation } from "../../tools/get_automation";
import { getContent } from "../../tools/get_content/handler";
import { initWorkspaceProvider } from "../../workspace";
import { cleanupTestDatabase, getTestDb } from "../setup/test-db";
import { post } from "../setup/test-helpers";
import { serveWorkerJobs } from "../setup/worker-poll";
import {
	addUserToOrganization,
	createAutomationResultRun,
	createTestAgent,
	createTestConnection,
	createTestConnectorDefinition,
	createTestUser,
	seedOwnerContext,
} from "../setup/test-fixtures";
import * as gateway from "../../lobu/gateway";
import { ArtifactStore, runArtifactBinding } from "../../gateway/files/artifact-store";
import { ingestInputFiles } from "../../gateway/files/input-files";
import { OPERATION_TARGET_NOT_FOUND_ERROR } from "../../tools/admin/helpers/connection-helpers";

const LOCAL = "demo.ops.backend.local";
const INLINE_FILE_BYTES = Buffer.from("%PDF-1.4 inline attachment bytes");
const MCP = "demo.ops.backend.mcp";
const HTTP = "demo.ops.backend.http";
// The bundled Google Drive connector, compiled for the isolate exactly as the
// catalog ships it, under a test key.
const DRIVE = "demo.ops.backend.drive";
const DRIVE_SOURCE = fileURLToPath(new URL("../../../../connectors/src/google_drive.ts", import.meta.url));
const GOOGLE_CALENDAR_DELETE_ACTION = new GoogleCalendarConnector().definition
	.actions?.events_delete;

if (!GOOGLE_CALENDAR_DELETE_ACTION) {
	throw new Error("Google Calendar events_delete action is missing");
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

describe("operations.execute backend lifecycle", () => {
	let orgId: string;
	let userId: string;
	let ctx: ToolContext;
	let localConnectionId: number;
	let mcpConnectionId: number;
	let secondMcpConnectionId: number;
	let httpConnectionId: number;
	let driveConnectionId: number;
	let automationId: number;
	let sourceRunId: number;
	let failedTransportCallCount = 0;
	let failDiscoveryConnectionId: number | null = null;

	beforeAll(async () => {
		await cleanupTestDatabase();
		await initWorkspaceProvider();
		const {
			org,
			user,
			ctx: ownerCtx,
		} = await seedOwnerContext({
			orgName: "Operation Backends Org",
		});
		ownerCtx.baseUrl = "https://gateway.test/lobu";
		orgId = org.id;
		userId = user.id;
		ctx = ownerCtx;
		const automationAgent = await createTestAgent({
			organizationId: orgId,
			ownerUserId: userId,
		});

		for (const [key, name] of [
			[LOCAL, "Local backend"],
			[MCP, "MCP backend"],
			[HTTP, "HTTP backend"],
			[DRIVE, "Drive backend"],
		] as const) {
			await createTestConnectorDefinition({
				key,
				name,
				organization_id: orgId,
				auth_schema: { methods: [{ type: "oauth", provider: "test" }] },
			});
		}
		// The paired browser's own connector, which browser steps run through.
		await createTestConnectorDefinition({ key: "chrome", name: "Chrome", organization_id: orgId });

		const sql = getTestDb();
		const [automation] = await sql`
			WITH next_id AS (SELECT nextval('automations_id_seq')::integer AS id)
			INSERT INTO automations (
				id, automation_group_id, organization_id, managed_agent_id, created_by, name, slug
			)
			SELECT id, id, ${orgId}, ${automationAgent.agentId}, ${userId},
				'Operation provenance automation', 'operation-provenance-automation'
			FROM next_id
			RETURNING id
		`;
		automationId = Number(automation.id);
		const sourceRun = await createAutomationRun({
			organizationId: orgId,
			automationId,
			agentId: automationAgent.agentId,
			windowStart: "2026-08-10T00:00:00.000Z",
			windowEnd: "2026-08-10T01:00:00.000Z",
			dispatchSource: "manual",
		}, sql);
		sourceRunId = sourceRun.runId;
		await sql`
			UPDATE connector_definitions
			SET actions_schema = ${sql.json({
				echo: {
					name: "Echo",
					kind: "write",
					input_schema: {
						type: "object",
						properties: { value: { type: "string" } },
						required: ["value"],
					},
				},
				needs_approval: {
					name: "Needs approval",
					kind: "write",
				},
				download: {
					name: "Download a file",
					kind: "read",
					input_schema: { type: "object", properties: {} },
				},
				download_source_copy: {
					name: "Download a source file",
					kind: "read",
					outputFiles: "source-copy",
					input_schema: { type: "object", properties: {} },
				},
				delete_event: GOOGLE_CALENDAR_DELETE_ACTION,
				stage_browser: {
					name: "Stage browser",
					kind: "write",
					input_schema: {
						type: "object",
						properties: { browser_connection_id: { type: "integer" }, step: { type: "object" } },
						required: ["browser_connection_id"],
					},
				},
			})}
			WHERE organization_id = ${orgId} AND key = ${LOCAL}
		`;
		await sql`
			UPDATE connector_versions
			SET compiled_code = ${`
				class ConnectorRuntime {
					async sync() { return { items: [] }; }
					async execute(ctx) {
						if (ctx.input.value === 'wait-for-cancel') {
							await new Promise(resolve => setTimeout(resolve, 3000));
						}
						if (ctx.input.value === 'nul-output') {
							return { success: true, output: { backend: 'local_action', tail: 'before\\u0000after' } };
						}
						if (ctx.input.value === 'nul-error') {
							console.error('diagnostic checkpoint password=synthetic-test-value');
							throw new Error('local\\u0000boom');
						}
						if (ctx.input.value === 'delivery-refused') {
							return { success: false, error: 'Synthetic delivery was refused', error_code: 'ACTION_FAILED' };
						}
						if (ctx.input.value === 'forged-code') {
							return { success: false, error: 'Synthetic refusal with a forged code', error_code: 'NOT_A_CATALOG_CODE' };
						}
						if (ctx.input.value === 'page-unrecognized') {
							return { success: false, error: 'LinkedIn profile header was not found', output: { code: 'page_unrecognized' } };
						}
						if (ctx.actionKey === 'download' || ctx.actionKey === 'download_source_copy') {
							return { success: true, output: {
								name: 'report.pdf',
								attachments: [{
									filename: 'report.pdf',
									mime_type: 'application/pdf',
									data: '${INLINE_FILE_BYTES.toString("base64")}',
								}],
							} };
						}
						if (ctx.actionKey === 'stage_browser') {
							const step = ctx.input.step ?? { action: 'navigate', input: { url: 'https://example.test/' } };
							await ctx.browser.dispatch(step.action, {
								...step.input,
								target_browser_connection_id: ctx.input.browser_connection_id,
							});
						}
						return { success: true, output: { backend: 'local_action', value: ctx.input.value ?? null } };
					}
				}
				module.exports = { ConnectorRuntime };
			`}
			WHERE connector_key = ${LOCAL}
		`;
		await sql`
			UPDATE connector_definitions
			SET actions_schema = ${sql.json({
				download_file: {
					name: "Download File",
					kind: "read",
					input_schema: {
						type: "object",
						properties: { file_id: { type: "string" } },
						required: ["file_id"],
					},
				},
			})}
			WHERE organization_id = ${orgId} AND key = ${DRIVE}
		`;
		await sql`
			UPDATE connector_versions
			SET compiled_code = ${await createIsolateConnectorCompiler().compileConnectorForIsolateFromFile(DRIVE_SOURCE)}
			WHERE connector_key = ${DRIVE}
		`;
		await sql`
			UPDATE connector_definitions
			SET mcp_config = ${sql.json({ upstream_url: "https://mcp.example.test/mcp" })}
			WHERE organization_id = ${orgId} AND key = ${MCP}
		`;
		await sql`
			UPDATE connector_definitions
			SET openapi_config = ${sql.json({
				// Suite-specific URL: connector-operations caches specs by URL in
				// a module-level map, and vitest shares that module across files.
				specUrl: "https://api.example.test/openapi-execute-backends.json",
				serverUrl: "https://api.example.test",
			})}
			WHERE organization_id = ${orgId} AND key = ${HTTP}
		`;

		const local = await createTestConnection({
			organization_id: orgId,
			connector_key: LOCAL,
			created_by: userId,
			visibility: "private",
		});
		const mcp = await createTestConnection({
			organization_id: orgId,
			connector_key: MCP,
			created_by: userId,
			visibility: "private",
		});
		const secondMcp = await createTestConnection({
			organization_id: orgId,
			connector_key: MCP,
			created_by: userId,
			visibility: "private",
		});
		const http = await createTestConnection({
			organization_id: orgId,
			connector_key: HTTP,
			created_by: userId,
			visibility: "private",
		});
		const drive = await createTestConnection({
			organization_id: orgId,
			connector_key: DRIVE,
			created_by: userId,
			visibility: "private",
		});
		localConnectionId = local.id;
		driveConnectionId = drive.id;
		mcpConnectionId = mcp.id;
		secondMcpConnectionId = secondMcp.id;
		httpConnectionId = http.id;
		for (const [connectorKey, keys] of [[LOCAL, ["echo", "stage_browser", "download", "download_source_copy"]], [MCP, ["remote_echo"]], [HTTP, ["create_item", "get_repo", "get_content", "get_environment"]], [DRIVE, ["download_file"]]] as const) {
			// Every other action of these connectors asks, so the approval cases have something to hold.
			await upsertEntityApprovalPolicy(orgId, {
				resourceClass: "connector_action", connectorKey, effects: { execute: "approval" },
			});
			for (const operationKey of keys) await upsertEntityApprovalPolicy(orgId, {
				resourceClass: "connector_action", operationKey: `${connectorKey}::${operationKey}`, effects: { execute: "auto" },
			});
		}

		for (const [connectorKey, connectionId] of [
			[LOCAL, local.id],
			[MCP, mcp.id],
			[MCP, secondMcp.id],
			[HTTP, http.id],
			[DRIVE, drive.id],
		] as const) {
			const accountId = `acct_${connectionId}_${connectorKey}`;
			await sql`
				INSERT INTO "account" (
				  id, "accountId", "providerId", "userId",
				  "accessToken", "accessTokenExpiresAt", scope,
				  "createdAt", "updatedAt"
				) VALUES (
				  ${accountId}, ${accountId}, 'test', ${userId},
				  ${`backend-test-token-${connectionId}`}, ${new Date(Date.now() + 60 * 60 * 1000).toISOString()}, 'read write',
				  NOW(), NOW()
				)
			`;
			const profile = await createAuthProfile({
				organizationId: orgId,
				connectorKey,
				displayName: `${connectorKey} test OAuth`,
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
		}

		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
				const url = String(input);
				if (url.startsWith("https://www.googleapis.com/drive/v3/files/deleted-file")) {
					// Drive still lists the file; its content is gone by the time it is read.
					if (!url.includes("alt=media")) {
						return jsonResponse({ id: "deleted-file", name: "notes.txt", mimeType: "text/plain", size: "12" });
					}
					return jsonResponse({ error: { code: 404, message: "File not found: deleted-file.", status: "NOT_FOUND" } }, 404);
				}
				if (url === "https://api.example.test/openapi-execute-backends.json") {
					return jsonResponse({
						openapi: "3.0.0",
						servers: [{ url: "https://api.example.test" }],
						paths: {
							"/items": {
								post: {
									operationId: "create_item",
									requestBody: {
										content: {
											"application/json": {
												schema: { type: "object", properties: { image: fileInputSchema({ maxBytes: 1024 }) } },
											},
										},
									},
									responses: { "200": { description: "ok" } },
								},
							},
							"/repos/{owner}/{repo}": {
								parameters: [
									{ name: "owner", in: "path", required: true, schema: { type: "string" } },
									{ name: "repo", in: "path", required: true, schema: { type: "string" } },
								],
								get: { operationId: "get_repo", responses: { "200": { description: "ok" } } },
							},
							"/repos/{owner}/{repo}/contents/{path}": {
								get: {
									operationId: "get_content",
									parameters: [
										{ name: "owner", in: "path", required: true, schema: { type: "string" } },
										{ name: "repo", in: "path", required: true, schema: { type: "string" } },
										{ name: "path", in: "path", required: true, "x-multi-segment": true, schema: { type: "string" } },
									],
									responses: { "200": { description: "ok" } },
								},
							},
							"/repos/{owner}/{repo}/environments/{environment_name}": {
								get: {
									operationId: "get_environment",
									parameters: [
										{ name: "owner", in: "path", required: true, schema: { type: "string" } },
										{ name: "repo", in: "path", required: true, schema: { type: "string" } },
										{ name: "environment_name", in: "path", required: true, schema: { type: "string" } },
									],
									responses: { "200": { description: "ok" } },
								},
							},
							"/items/{id}": {
								get: {
									operationId: "get_item",
									parameters: [
										{
											name: "id",
											in: "path",
											required: true,
											schema: { type: "string" },
										},
									],
									responses: { "200": { description: "ok" } },
								},
								delete: {
									operationId: "delete_item",
									parameters: [
										{
											name: "id",
											in: "path",
											required: true,
											schema: { type: "string" },
										},
									],
									responses: { "204": { description: "deleted" } },
								},
							},
						},
					});
				}
				if (url.startsWith("https://api.example.test/repos/redirect/")) {
					// GitHub's log downloads answer 302 with a pre-signed URL.
					const target = {
						signed: "https://signed.example.test/logs?sig=synthetic",
						private: "https://127.0.0.1/logs",
					}[url.slice("https://api.example.test/repos/redirect/".length)];
					return new Response(null, { status: 302, headers: { location: target ?? "" } });
				}
				if (url.startsWith("https://signed.example.test/")) {
					const headers = new Headers(init?.headers);
					return new Response(
						`step log; authorization=${headers.get("authorization")}; x-trace=${headers.get("x-trace")}`,
						{ status: 200, headers: { "content-type": "text/plain" } },
					);
				}
				if (url.startsWith("https://api.example.test/repos/")) {
					const headers = new Headers(init?.headers);
					return jsonResponse({
						fetched: url,
						authorization: headers.get("authorization"),
						api_key: headers.get("x-api-key"),
					});
				}
				if (url === "https://api.example.test/items") {
					const body = JSON.parse(String(init?.body)) as { value?: string };
					if (body.value === "nul-success") {
						return new Response('{"nul\\u0000key":"value\\u0000with-nul"}', {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					}
					if (body.value === "echo-authorization") {
						return jsonResponse({
							authorization: new Headers(init?.headers).get("authorization"),
						});
					}
					if (body.value === "auth-rejected") return new Response("Credential rejected", { status: 401 });
				if (body.value === "rate-limit") return new Response("Slow down", { status: 429 });
				if (body.value === "nul-failure") {
						return new Response("upstream\u0000failed", { status: 500 });
					}
					if (body.value === "redirect") {
						return new Response(null, {
							status: 302,
							headers: { location: "https://signed.example.test/blob" },
						});
					}
					if (
						body.value === "wait-for-abort" ||
						body.value === "wait-for-timeout"
					) {
						const signal = init?.signal;
						if (!signal)
							throw new Error("HTTP operation request has no abort signal");
						if (signal.aborted) throw signal.reason;
						return await new Promise<Response>((_resolve, reject) => {
							signal.addEventListener("abort", () => reject(signal.reason), {
								once: true,
							});
						});
					}
					return jsonResponse({ created: true, body });
				}
				if (url === "https://mcp.example.test/mcp") {
					const request = JSON.parse(String(init?.body)) as {
						id?: number;
						method: string;
						params?: Record<string, unknown>;
					};
					if (request.method === "initialize") {
						return new Response(
							JSON.stringify({
								jsonrpc: "2.0",
								id: request.id,
								result: {
									protocolVersion: MCP_PROTOCOL_VERSION,
									capabilities: { tools: {} },
								},
							}),
							{
								status: 200,
								headers: {
									"content-type": "application/json",
									"mcp-session-id": "operations-backend-session",
								},
							},
						);
					}
					if (request.method === "tools/list") {
						const authorization = new Headers(init?.headers).get("authorization");
						if (
							failDiscoveryConnectionId != null &&
							authorization ===
								`Bearer backend-test-token-${failDiscoveryConnectionId}`
						) {
							return new Response("discovery unavailable", { status: 503 });
						}
						expect(new Headers(init?.headers).get("mcp-protocol-version")).toBe(
							MCP_PROTOCOL_VERSION,
						);
						return jsonResponse({
							jsonrpc: "2.0",
							id: request.id,
							result: {
								tools: [
									{
										name: "remote_echo",
										description: "Echo through MCP",
										inputSchema: { type: "object" },
										annotations: { readOnlyHint: true },
									},
								],
							},
						});
					}
					if (request.method === "tools/call") {
						if (
							(request.params?.arguments as Record<string, unknown> | undefined)
								?.value === "nul-output"
						) {
							return jsonResponse({
								jsonrpc: "2.0",
								id: request.id,
								result: {
									content: [{ type: "text", text: "remote\u0000echo" }],
									isError: false,
								},
							});
						}
						if (
							(request.params?.arguments as Record<string, unknown> | undefined)
								?.value === "upstream-502"
						) {
							return new Response("bad gateway", { status: 502 });
						}
						if (
							(request.params?.arguments as Record<string, unknown> | undefined)
								?.value === "tool-error"
						) {
							return jsonResponse({
								jsonrpc: "2.0",
								id: request.id,
								result: {
									content: [{ type: "text", text: "Synthetic tool refused the call" }, { type: "text", text: "Check record state" }],
									structuredContent: { reason: "closed", access_token: "synthetic-test-value" },
									isError: true,
								},
							});
						}
						if (
							(request.params?.arguments as Record<string, unknown> | undefined)
								?.value === "protocol-error"
						) {
							return jsonResponse({
								jsonrpc: "2.0",
								id: request.id,
								error: { code: -32603, message: "Synthetic internal error" },
							});
						}
						if (
							(request.params?.arguments as Record<string, unknown> | undefined)
								?.value === "session-expired"
						) {
							expect(new Headers(init?.headers).get("mcp-session-id")).toBe("operations-backend-session");
							return new Response("Session not found", { status: 404 });
						}
						if (
							(request.params?.arguments as Record<string, unknown> | undefined)
								?.fail_transport === true
						) {
							failedTransportCallCount++;
							throw new Error("upstream transport failed");
						}
						const authorization = new Headers(init?.headers).get(
							"authorization",
						);
						return jsonResponse({
							jsonrpc: "2.0",
							id: request.id,
							result: {
								content: [{ type: "text", text: authorization }],
								isError: false,
							},
						});
					}
					return jsonResponse({ jsonrpc: "2.0", id: request.id, result: {} });
				}
				throw new Error(`Unexpected fetch: ${url}`);
			}),
		);
	});

	afterAll(() => {
		vi.unstubAllGlobals();
	});

	it("executes a server-side local action inline without a worker claim wait", async () => {
		const started = Date.now();
		const result = await manageOperations(
			{
				action: "execute",
				connection_id: localConnectionId,
				operation_key: "echo",
				input: { value: "local-ok" },
			},
			{} as Env,
			ctx,
		);
		expect(result).toMatchObject({
			action: "execute",
			status: "completed",
			output: { backend: "local_action", value: "local-ok" },
		});
		expect(Date.now() - started).toBeLessThan(10_000);
	});

	it.each([false, true])("terminalizes a cancelled local isolate (alreadyAborted=%s)", async (alreadyAborted) => {
		const sql = getTestDb();
		const controller = new AbortController();
		if (alreadyAborted) controller.abort();
		const execution = manageOperations({
			action: "execute", connection_id: localConnectionId,
			operation_key: "echo", input: { value: "wait-for-cancel" },
		}, {} as Env, { ...ctx, abortSignal: controller.signal }) as Promise<Record<string, unknown>>;
		if (!alreadyAborted) {
			await vi.waitFor(async () => {
				const rows = await sql`SELECT id FROM runs WHERE connection_id = ${localConnectionId} AND status = 'running'`;
				expect(rows).toHaveLength(1);
			});
			controller.abort();
		}
		const cancelledAt = Date.now();
		const result = await execution;
		expect(result).toMatchObject({ status: "failed" });
		expect(Date.now() - cancelledAt).toBeLessThan(2000);
		const [run] = await sql`SELECT status, completed_at FROM runs WHERE id = ${result.run_id as number}`;
		expect(run.status).toBe("failed");
		expect(run.completed_at).not.toBeNull();
		const cards = await sql`SELECT interaction_status FROM current_event_records WHERE run_id = ${result.run_id as number} AND organization_id = ${orgId}`;
		expect(cards).toHaveLength(1);
		expect(cards[0].interaction_status).toBe("failed");
	});

	it("executes an inline action without rereading its run metadata", async () => {
		const metadataReads: string[] = [];
		const sql = getTestDb();
		const trackedSql = new Proxy(sql, {
			apply(target, thisArg, args) {
				if (Array.isArray(args[0])) {
					const query = args[0].join("?").replace(/\s+/g, " ").trim();
					if (/^SELECT run_metadata FROM runs WHERE id =/i.test(query)) {
						metadataReads.push(query);
					}
				}
				return Reflect.apply(target, thisArg, args);
			},
		});
		const getDb = vi.spyOn(dbClient, "getDb").mockReturnValue(trackedSql);
		try {
			const result = await manageOperations({
				action: "execute", connection_id: localConnectionId,
				operation_key: "echo", input: { value: "no-metadata-reread" },
			}, {} as Env, ctx);
			expect(result).toMatchObject({ status: "completed" });
			expect(metadataReads).toEqual([]);
		} finally {
			getDb.mockRestore();
		}
	});

	it.each(["auto", "approval", "substituted", "removed"])("preserves file authorization through %s inline execution", async (mode) => {
		const directory = await mkdtemp(join(tmpdir(), "lobu-inline-files-test-"));
		const store = new ArtifactStore(directory);
		const services = vi.spyOn(gateway, "getLobuCoreServices").mockReturnValue({ getArtifactStore: () => store });
		const sql = getTestDb();

		try {
			const files = await ingestInputFiles([
				{ name: "photo.png", mimeType: "image/png", data: Buffer.from("photo") },
				{ name: "other.png", mimeType: "image/png", data: Buffer.from("other") },
			], ctx, store, "https://gateway.test/lobu");
			if (mode !== "auto") {
				await upsertEntityApprovalPolicy(orgId, { resourceClass: "connector_action", operationKey: `${HTTP}::create_item`, effects: { execute: "approval" } });
			}
			const queued = await manageOperations({
				action: "execute", connection_id: httpConnectionId, operation_key: "create_item",
				input: { body: { image: files[0] } },
			}, {} as Env, ctx) as { status: string; run_id: number };
			if (mode !== "auto") {
				expect(queued.status).toBe("pending_approval");
				await manageOperations({
					action: "approve", run_id: queued.run_id,
					...(mode === "substituted" ? { input: { body: { image: files[1] } } } : {}),
					...(mode === "removed" ? { input: { body: {} } } : {}),
				}, {} as Env, ctx);
			}
			const [run] = await sql`SELECT status, action_output, error_message FROM runs WHERE id = ${queued.run_id}`;
			if (mode === "removed" || mode === "substituted") {
				expect(run).toMatchObject({ status: "failed", error_message: expect.stringContaining("changed after authorization") });
			} else {
				expect(run).toMatchObject({ status: "completed", action_output: { body: { body: { image: {
					base64: Buffer.from("photo").toString("base64"), filename: "photo.png", content_type: "image/png",
				} } } } });
			}
		} finally {
			services.mockRestore();
			await upsertEntityApprovalPolicy(orgId, { resourceClass: "connector_action", operationKey: `${HTTP}::create_item`, effects: { execute: "auto" } });
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("carries one SDK invocation owner through real sandbox calls without sharing across invocations", async () => {
		// Import after fixtures: loading this handler eagerly leaves undefined MCP
		// registry entries when Vitest 4 runs this suite before the handoff/audit suites.
		const { runSdkScript } = await import("../../tools/sdk_run");
		const script = `export default async (ctx, client) => {
			return await Promise.all(['first', 'second'].map(value => client.operations.execute({
				connection_id: ${localConnectionId}, operation_key: 'echo',
				input: { value: 'synthetic-sdk-owner-' + value }
			})));
		}`;
		for (let i = 0; i < 2; i++) {
			await runSdkScript({ script, title: "Check notifications" }, {} as Env, ctx);
		}
		const sql = getTestDb();
		const rows = await sql`
			SELECT run_metadata FROM runs
			WHERE organization_id = ${orgId}
				AND action_input->>'value' IN ('synthetic-sdk-owner-first', 'synthetic-sdk-owner-second')
			ORDER BY id
		`;
		expect(rows).toHaveLength(4);
		const owners = rows.map((row) => row.run_metadata.browser_context);
		expect(owners[0]).toEqual(owners[1]);
		expect(owners[2]).toEqual(owners[3]);
		expect(owners[0].flow_id).not.toBe(owners[2].flow_id);
		expect(owners[0].title).toMatch(
			new RegExp(
				`^${BROWSER_GROUP_TITLE_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} · Check notifications · [a-f0-9]{12}$`,
			),
		);
	});

	it("publishes inline action file bytes as an artifact instead of returning base64", async () => {
		// A server-executed action never touches /api/workers/complete-action, so
		// the inline lane must publish attachment bytes itself.
		const directory = await mkdtemp(join(tmpdir(), "lobu-inline-attachment-test-"));
		const store = new ArtifactStore(directory);
		const services = vi.spyOn(gateway, "getLobuCoreServices").mockReturnValue({ getArtifactStore: () => store });
		try {
			const result = (await manageOperations({
				action: "execute", connection_id: localConnectionId, operation_key: "download", input: {},
			}, {} as Env, ctx)) as { run_id: number; status: string; output: Record<string, unknown> };

			expect(result.status).toBe("completed");
			const [attachment] = result.output.attachments as Array<Record<string, unknown>>;
			expect(attachment).toMatchObject({
				kind: "file",
				filename: "report.pdf",
				mime_type: "application/pdf",
				size_bytes: INLINE_FILE_BYTES.length,
			});
			expect(attachment.data).toBeUndefined();
			expect(String(attachment.download_url)).toContain(String(attachment.artifact_id));

			// Stored bytes are the connector's, bound to the producing run.
			const stored = await store.read(String(attachment.artifact_id), {
				binding: runArtifactBinding(result.run_id),
			});
			expect(stored?.bytes).toEqual(INLINE_FILE_BYTES);

			// The durable row carries the reference, not the blob.
			const [run] = await getTestDb()`SELECT action_output FROM runs WHERE id = ${result.run_id}`;
			expect(JSON.stringify(run.action_output)).not.toContain(INLINE_FILE_BYTES.toString("base64"));
			expect(run.action_output.attachments[0].artifact_id).toBe(attachment.artifact_id);
		} finally {
			services.mockRestore();
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("keeps a source-copy action's file only as long as its link", async () => {
		const directory = await mkdtemp(join(tmpdir(), "lobu-source-copy-test-"));
		const store = new ArtifactStore(directory);
		const services = vi.spyOn(gateway, "getLobuCoreServices").mockReturnValue({ getArtifactStore: () => store });
		try {
			const execute = async (operation_key: string) => {
				const result = (await manageOperations({
					action: "execute", connection_id: localConnectionId, operation_key, input: {},
				}, {} as Env, ctx)) as { run_id: number; status: string; output: Record<string, unknown> };
				expect(result.status).toBe("completed");
				const [attachment] = result.output.attachments as Array<Record<string, unknown>>;
				return { runId: result.run_id, attachment, artifactId: String(attachment.artifact_id) };
			};
			const before = Date.now();
			const copy = await execute("download_source_copy");
			const kept = await execute("download");

			const copyMetadata = await store.inspect(copy.artifactId);
			expect(copyMetadata?.expiresAt).toBeGreaterThanOrEqual(before + 24 * 60 * 60 * 1000);
			expect(copyMetadata?.expiresAt).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60 * 1000);
			expect((await store.inspect(kept.artifactId))?.expiresAt).toBeUndefined();
			const expiresAt = copyMetadata!.expiresAt!;
			const token = new URL(String(copy.attachment.download_url)).searchParams.get("token")!;
			expect(store.validateDownloadToken(token, copy.artifactId).valid).toBe(true);

			// Past expiry the copy reads as missing even before any sweep runs.
			const clock = vi.spyOn(Date, "now").mockReturnValue(expiresAt);
			expect(await store.read(copy.artifactId)).toBeNull();
			clock.mockRestore();

			expect(await store.sweepExpired(expiresAt - 1)).toEqual({ deleted: 0 });
			expect(await store.sweepExpired(expiresAt)).toEqual({ deleted: 1 });
			expect(await store.sweepExpired(expiresAt)).toEqual({ deleted: 0 });
			expect(await readdir(directory)).not.toContain(copy.artifactId);
			expect((await store.read(kept.artifactId))?.bytes).toEqual(INLINE_FILE_BYTES);

			// The run still describes the file it returned.
			const [run] = await getTestDb()`SELECT action_output FROM runs WHERE id = ${copy.runId}`;
			expect(run.action_output.attachments[0]).toMatchObject({
				artifact_id: copy.artifactId,
				filename: "report.pdf",
				mime_type: "application/pdf",
				size_bytes: INLINE_FILE_BYTES.length,
				sha256: copy.attachment.sha256,
			});
		} finally {
			services.mockRestore();
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("replays a completed action instead of executing an idempotency key twice", async () => {
		const execute = () =>
			manageOperations(
				{
					action: "execute",
					connection_id: localConnectionId,
					operation_key: "echo",
					input: { value: "durable-once" },
					idempotency_key: "operation-backend-test:durable-once",
				},
				{} as Env,
				ctx,
			);

		const first = (await execute()) as { run_id: number; status: string };
		const retry = (await execute()) as { run_id: number; status: string };

		expect(first.status).toBe("completed");
		expect(retry).toMatchObject({ status: "completed", run_id: first.run_id });
		const runs = await getTestDb()`
			SELECT id FROM runs
			WHERE organization_id = ${orgId}
			  AND run_type = 'action'
			  AND action_idempotency_key = 'operation-backend-test:durable-once'
		`;
		expect(runs).toHaveLength(1);
	});

	it("replays a keyed run_sdk execute retried from a new MCP session instead of rejecting it", async () => {
		// An external agent whose first call ended ambiguously usually retries
		// from a reconnected MCP session or a new conversation. Same principal,
		// same input, same key: it must get the original run back, not a 409
		// that invites it to mint a fresh key and send twice.
		const { runSdkScript } = await import("../../tools/sdk_run");
		const key = "operation-backend-test:cross-session-replay";
		const script = `export default async (ctx, client) => client.operations.execute({
			connection_id: ${localConnectionId}, operation_key: 'echo',
			input: { value: 'cross-session-once' }, idempotency_key: '${key}'
		})`;
		const run = (mcpSessionId: string) =>
			runSdkScript({ script, title: "Send once" }, {} as Env, { ...ctx, mcpSessionId }) as Promise<{
				success: boolean;
				return_value?: { run_id: number; status: string };
				error?: unknown;
			}>;

		const first = await run("synthetic-session-first");
		const retry = await run("synthetic-session-retry");

		expect(first.return_value?.status).toBe("completed");
		expect(retry.error).toBeUndefined();
		expect(retry.return_value).toMatchObject({ status: "completed", run_id: first.return_value?.run_id });
		const runs = await getTestDb()`
			SELECT run_metadata->'browser_context'->>'flow_id' AS flow_id FROM runs
			WHERE organization_id = ${orgId}
			  AND run_type = 'action'
			  AND action_idempotency_key = ${key}
		`;
		expect(runs).toHaveLength(1);
		// The replay keeps the original run's browser owner.
		expect(runs[0].flow_id).toMatch(/^mcp:/);
	});

	it("binds an action and its feedback record to the trusted Automation window", async () => {
		const feedbackRunId = await createAutomationResultRun({
			organizationId: orgId, automationId,
			windowStart: new Date(Date.now() - 60_000), windowEnd: new Date(),
			createdBy: userId, extractedData: { summary: "Ready" },
		});
		const execute = () =>
			manageOperations(
				{
				action: "execute",
				connection_id: localConnectionId,
				operation_key: "echo",
				input: { value: "automation-provenance" },
				idempotency_key: "operation-backend-test:automation-provenance",
				},
				{} as Env,
				{ ...ctx, actingAutomationId: automationId, actingRunId: feedbackRunId },
			);
		const result = (await execute()) as { run_id: number; status: string };
		const replay = (await execute()) as { run_id: number; status: string };

		expect(result).toMatchObject({ status: "completed" });
		expect(replay.run_id).toBe(result.run_id);
		const sql = getTestDb();
		const [run] = await sql`
			SELECT automation_id, parent_run_id, run_metadata
			FROM runs WHERE id = ${result.run_id}
		`;
		expect(Number(run.automation_id)).toBe(automationId);
		expect(Number(run.parent_run_id)).toBe(feedbackRunId);
		expect(run.run_metadata).toMatchObject({
			approval_notification: {
				requesterUserId: userId,
				actionOrigin: { kind: "automation", label: "Operation provenance automation" },
			},
			browser_context: {
				title: `${BROWSER_GROUP_TITLE_PREFIX} · Automation ${automationId} · Run ${feedbackRunId}`,
				flow_id: String(feedbackRunId),
				kind: "automation",
			},
		});
		expect(run.run_metadata.browser_context).not.toHaveProperty("id");
		const reactions = await sql`
			SELECT run_id FROM automation_reactions
			WHERE automation_id = ${automationId}
			  AND source_run_id = ${feedbackRunId}
			  AND run_id = ${result.run_id}
		`;
		expect(reactions).toHaveLength(1);
		expect(Number(reactions[0]?.run_id)).toBe(result.run_id);

		// The ledger cards name the same Automation the run row records: the
		// dispatch card and the terminal card that supersedes it.
		const cardAutomations = async (runId: number) =>
			(await sql`
				SELECT title, automation_id FROM events
				WHERE organization_id = ${orgId} AND run_id = ${runId}
				  AND semantic_type = 'operation'
				ORDER BY id
			`).map((card) => [card.title, card.automation_id == null ? null : Number(card.automation_id)]);
		expect(await cardAutomations(result.run_id)).toEqual([
			["Echo — dispatched", automationId],
			["Echo — completed", automationId],
		]);
		// So does the pending card of an operation the window queued for approval.
		const queued = (await manageOperations(
			{
				action: "execute",
				connection_id: localConnectionId,
				operation_key: "needs_approval",
				input: {},
			},
			{} as Env,
			{ ...ctx, actingAutomationId: automationId, actingRunId: feedbackRunId },
		)) as { run_id: number; status: string };
		expect(queued.status).toBe("pending_approval");
		expect(await cardAutomations(queued.run_id)).toEqual([
			["Needs approval — pending approval", automationId],
		]);

		const readHistory = async (principal: string) => (await getContent(
			{ automation_id: automationId, since: "today", until: "today" },
			{ JWT_SECRET: "synthetic-operation-feedback-test" } as Env,
			{ ...ctx, userId: principal },
		)).past_reactions;
		const pending = await readHistory(userId);
		expect(pending).toContain("pending");
		expect(pending).toContain("completed");
		const reason = "Only include changes since the last review";
		const rejected = await manageOperations(
			{ action: "reject", run_id: queued.run_id, reason },
			{} as Env,
			{ ...ctx, tokenType: "session" },
		);
		expect(rejected).toMatchObject({ rejected: true });
		const next = await readHistory(userId);
		expect(next).toContain(reason);
		expect(next).toContain("rejected");
		expect(next).not.toContain("action_executed");

		const other = await createTestUser();
		await addUserToOrganization(other.id, orgId, "owner");
		expect(await readHistory(other.id)).toBeUndefined();

		const detail = async (principal: string) => (await getAutomation(
			{ automation_id: String(automationId) }, {} as Env, { ...ctx, userId: principal },
		)).windows.flatMap(window => window.reactions ?? []);
		expect(await detail(userId)).toHaveLength(2);
		expect(await detail(other.id)).toEqual([]);
	});

	it("lets a headless Automation execute through its author's private connection", async () => {
		const result = (await manageOperations(
			{
				action: "execute",
				connection_id: localConnectionId,
				operation_key: "echo",
				input: { value: "automation-private-connection" },
				idempotency_key: "operation-backend-test:automation-private-connection",
			},
			{} as Env,
			{
				...ctx,
				userId: null,
				memberRole: null,
				actingAutomationId: automationId,
				actingRunId: sourceRunId,
				sourceContext: { source: "automation-run" },
			},
		)) as { run_id: number; status: string };

		expect(result.status).toBe("completed");
		const [run] = await getTestDb()`
			SELECT created_by_user_id, automation_id, parent_run_id
			FROM runs
			WHERE id = ${result.run_id}
		`;
		expect(run.created_by_user_id).toBeNull();
		expect(Number(run.automation_id)).toBe(automationId);
		expect(Number(run.parent_run_id)).toBe(sourceRunId);
	});

	it("lets a headless Automation discover its author's private operation target", async () => {
		const otherUser = await createTestUser();
		await addUserToOrganization(otherUser.id, orgId);
		const otherPrivate = await createTestConnection({
			organization_id: orgId,
			connector_key: LOCAL,
			created_by: otherUser.id,
			visibility: "private",
		});
		const result = (await manageOperations(
			{
				action: "list_available",
				connector_key: LOCAL,
			},
			{} as Env,
			{
				...ctx,
				userId: null,
				memberRole: null,
				actingAutomationId: automationId,
				actingRunId: sourceRunId,
				sourceContext: { source: "automation-run" },
			},
		)) as {
			operations: Array<{
				operation_key: string;
				execution_targets: Array<{ connection_id: number }>;
			}>;
		};

		const echo = result.operations.find(
			(operation) => operation.operation_key === "echo",
		);
		expect(echo?.execution_targets.map((target) => target.connection_id)).toContain(
			localConnectionId,
		);
		expect(echo?.execution_targets.map((target) => target.connection_id)).not.toContain(
			otherPrivate.id,
		);
	});

	it("carries the Automation author through private browser target authorization", async () => {
		const sql = getTestDb();
		const [worker] = await sql`
			INSERT INTO device_workers (
				user_id, worker_id, platform, capabilities, label,
				organization_id, last_seen_at
			) VALUES (
				${userId}, 'automation-private-browser', 'chrome-extension',
				${sql.json(["browser.tabs", "browser.debugger"])}, 'Automation Browser',
				${orgId}, NOW() - INTERVAL '1 day'
			)
			RETURNING id
		`;
		const [browserConnection] = await sql`
			INSERT INTO connections (
				organization_id, connector_key, slug, display_name, status,
				created_by, visibility, device_worker_id, created_at, updated_at
			) VALUES (
				${orgId}, 'chrome', 'automation-private-browser', 'Automation Browser', 'active',
				${userId}, 'private', ${worker.id}::uuid, NOW(), NOW()
			)
			RETURNING id
		`;

		await sql`UPDATE connector_definitions SET browser = ${sql.json({ origins: ["https://example.test"] })} WHERE organization_id = ${orgId} AND key = ${LOCAL}`;
		await sql`UPDATE connections SET device_worker_id = ${worker.id}::uuid WHERE id = ${localConnectionId}`;

		const execution = {
			action: "execute",
			connection_id: localConnectionId,
			operation_key: "stage_browser",
			input: { browser_connection_id: Number(browserConnection.id) },
		};
		const result = (await manageOperations(execution, {} as Env, {
			...ctx,
			userId: null,
			memberRole: null,
			actingAutomationId: automationId,
			actingRunId: sourceRunId,
			sourceContext: { source: "automation-run" },
		})) as Record<string, unknown>;

		// The offline browser is a typed, retryable failure for the caller and
		// for anyone who reads the run later.
		expect(result).toMatchObject({
			status: "failed",
			error_code: "UPSTREAM_UNAVAILABLE",
			error_message: expect.stringContaining(
				"The browser this action is set to open in is offline",
			),
		});
		const [stored] = await sql`SELECT run_metadata->>'error_code' AS error_code FROM runs WHERE id = ${Number(result.run_id)}`;
		expect(stored.error_code).toBe("UPSTREAM_UNAVAILABLE");
		expect(
			await manageOperations({ action: "get_run", run_id: Number(result.run_id) }, {} as Env, ctx),
		).toMatchObject({ run: { status: "failed", error_code: "UPSTREAM_UNAVAILABLE" } });

		// A person's own run is the one counted as an issue, and it stays under
		// the reason it was already grouped by.
		const write = vi.spyOn(process.stdout, "write");
		let logged: string;
		let direct: Record<string, unknown>;
		try {
			direct = (await manageOperations(execution, {} as Env, ctx)) as Record<string, unknown>;
			logged = write.mock.calls.map(([line]) => String(line)).join("");
		} finally {
			write.mockRestore();
		}
		const recorded = logged
			.split("\n")
			.filter((line) => line.includes('"operation_failure"'))
			.map((line) => JSON.parse(line.slice(line.indexOf("{"))));
		expect(direct).toMatchObject({ status: "failed", error_code: "UPSTREAM_UNAVAILABLE" });
		expect(recorded).toEqual([
			expect.objectContaining({ run_id: direct.run_id, error_code: "browser_offline", error_kind: "dependency" }),
		]);
		expect((result as { error_message: string }).error_message).not.toContain("[lobu:");
		expect((result as { next_action: string }).next_action).toMatch(/open Chrome/);
		const read = await manageOperations({ action: "get_run", run_id: (result as { run_id: number }).run_id }, {} as Env, ctx);
		expect(read).toMatchObject({ run: { error_message: (result as { error_message: string }).error_message } });
		const { runSdkScript } = await import("../../tools/sdk_run");
		const invoke = (body: string) => runSdkScript({
			title: "Inspect browser failure", script: `export default async (_ctx, client) => { ${body} }`,
		}, {} as Env, ctx);
		const call = `await client.operations.execute({ connection_id: ${localConnectionId}, operation_key: "stage_browser",
			input: { browser_connection_id: ${Number(browserConnection.id)} }, idempotency_key: "offline-browser-fix" })`;
		const owner = await invoke(call);
		expect(owner.error).toMatchObject({
			fix: { action: "wake_device", who: "you", url: expect.stringContaining(`/connectors/device/${worker.id}`) },
			details: { next_action: expect.stringContaining(`/connectors/device/${worker.id}`) },
		});
		const unrelated = await invoke(`try { ${call} } catch {} throw new Error("separate error");`);
		expect(unrelated.error).not.toHaveProperty("fix");
		expect(result).not.toHaveProperty("fix.url");

		// The user re-pairs Chrome, so another browser of theirs comes online. It
		// may be a different profile signed in to other accounts: the run still
		// fails closed, and the guidance offers it as the user's choice next to
		// waking the bound browser.
		const repairedWorkerId = "automation-repaired-browser";
		const [repaired] = await sql`
			INSERT INTO device_workers (
				user_id, worker_id, platform, app_version, capabilities, label,
				organization_id, last_seen_at
			) VALUES (
				${userId}, ${repairedWorkerId}, 'chrome-extension', '9.9.0',
				${sql.json(["browser.tabs", "browser.debugger"])}, 'Repaired Browser',
				${orgId}, NOW()
			)
			RETURNING id
		`;
		await sql`UPDATE connector_definitions SET actions_schema = ${sql.json({ navigate: { name: "Navigate", kind: "write" } })}
			WHERE organization_id = ${orgId} AND key = 'chrome'`;
		const choice = (await manageOperations(execution, {} as Env, ctx)) as Record<string, unknown>;
		// The structured wake fix stays; the text leads with reopening the bound
		// browser, named by its site, and offers the other one second.
		expect(choice).toMatchObject({
			status: "failed",
			error_code: "UPSTREAM_UNAVAILABLE",
			error_message: expect.stringContaining("example.test"),
			fix: { action: "wake_device", url: expect.stringContaining(`/connectors/device/${worker.id}`) },
		});
		expect(String(choice.next_action).indexOf("example.test")).toBeLessThan(String(choice.next_action).indexOf(repaired.id));
		expect(choice.next_action).toEqual(expect.stringContaining(repaired.id));
		expect(choice.next_action).toEqual(expect.stringContaining(`/connectors/device/${worker.id}`));
		expect((await sql`SELECT device_worker_id FROM connections WHERE id = ${localConnectionId}`)[0].device_worker_id).toBe(worker.id);

		// Once the user confirms, the named call moves both pins and the same
		// operation runs in the chosen browser.
		try {
			for (const connectionId of [localConnectionId, Number(browserConnection.id)]) {
				expect(await manageConnections({ action: "update", connection_id: connectionId, device_worker_id: repaired.id }, {} as Env, ctx))
					.toMatchObject({ action: "update", connection: { device_worker_id: repaired.id } });
			}
			const executing = manageOperations(execution, {} as Env, ctx) as Promise<Record<string, unknown>>;
			const navigated = await serveWorkerJobs<boolean>({
				until: executing,
				deadlineMs: 15_000,
				poll: async () => (await post("/api/workers/poll", { body: {
					worker_id: repairedWorkerId, platform: "chrome-extension", app_version: "9.9.0",
					capabilities: { "browser.debugger": true, "browser.tabs": true },
				} })).json(),
				handle: async (job) => {
					expect(job.operation_key).toBe("navigate");
					const completion = await post("/api/workers/complete-action", { body: {
						run_id: job.run_id, worker_id: repairedWorkerId, status: "success", action_output: { tab_id: 1 },
					} });
					expect(completion.status).toBe(200);
					return { done: true };
				},
			});
			expect(navigated).toBe(true);
			expect(await executing).toMatchObject({ status: "completed" });
		} finally {
			await sql`UPDATE device_workers SET last_seen_at = NOW() - INTERVAL '1 day' WHERE id = ${repaired.id}`;
		}

		// Re-paired again, onto a browser that already has its own Chrome
		// connection. The old Chrome connection cannot move there, so the
		// guidance names the browser's own one as the explicit target.
		const occupiedWorkerId = "automation-occupied-browser";
		const [occupied] = await sql`
			INSERT INTO device_workers (
				user_id, worker_id, platform, app_version, capabilities, label,
				organization_id, last_seen_at
			) VALUES (
				${userId}, ${occupiedWorkerId}, 'chrome-extension', '9.9.0',
				${sql.json(["browser.tabs", "browser.debugger"])}, 'Occupied Browser',
				${orgId}, NOW()
			)
			RETURNING id
		`;
		const [occupiedChrome] = await sql`
			INSERT INTO connections (
				organization_id, connector_key, slug, display_name, status,
				created_by, visibility, device_worker_id, created_at, updated_at
			) VALUES (
				${orgId}, 'chrome', 'automation-occupied-browser', 'Occupied Browser', 'active',
				${userId}, 'private', ${occupied.id}::uuid, NOW(), NOW()
			)
			RETURNING id
		`;
		try {
			const occupiedChoice = (await manageOperations(execution, {} as Env, ctx)) as Record<string, unknown>;
			expect(occupiedChoice).toMatchObject({ status: "failed", error_code: "UPSTREAM_UNAVAILABLE", fix: { action: "wake_device" } });
			expect(occupiedChoice.next_action).toEqual(expect.stringContaining(`Chrome connection ${occupiedChrome.id}`));
			expect(await manageConnections({ action: "update", connection_id: Number(browserConnection.id), device_worker_id: occupied.id }, {} as Env, ctx))
				.toMatchObject({ error: expect.stringContaining("already assigned to that device") });
			expect(await manageConnections({ action: "update", connection_id: localConnectionId, device_worker_id: occupied.id }, {} as Env, ctx))
				.toMatchObject({ action: "update", connection: { device_worker_id: occupied.id } });
			const retargeted = { ...execution, input: { browser_connection_id: Number(occupiedChrome.id) } };
			const executing = manageOperations(retargeted, {} as Env, ctx) as Promise<Record<string, unknown>>;
			const navigated = await serveWorkerJobs<boolean>({
				until: executing,
				deadlineMs: 15_000,
				poll: async () => (await post("/api/workers/poll", { body: {
					worker_id: occupiedWorkerId, platform: "chrome-extension", app_version: "9.9.0",
					capabilities: { "browser.debugger": true, "browser.tabs": true },
				} })).json(),
				handle: async (job) => {
					expect(job.operation_key).toBe("navigate");
					const completion = await post("/api/workers/complete-action", { body: {
						run_id: job.run_id, worker_id: occupiedWorkerId, status: "success", action_output: { tab_id: 1 },
					} });
					expect(completion.status).toBe(200);
					return { done: true };
				},
			});
			expect(navigated).toBe(true);
			expect(await executing).toMatchObject({ status: "completed" });
		} finally {
			await sql`UPDATE device_workers SET last_seen_at = NOW() - INTERVAL '1 day' WHERE id = ${occupied.id}`;
		}

		// A browser whose Chrome slot is held by a paused connection can take
		// neither an explicit target nor a moved Chrome connection: it is not
		// offered, and the owner is sent to wake the bound browser as before.
		const [held] = await sql`
			INSERT INTO device_workers (
				user_id, worker_id, platform, app_version, capabilities, label,
				organization_id, last_seen_at
			) VALUES (
				${userId}, 'automation-held-browser', 'chrome-extension', '9.9.0',
				${sql.json(["browser.tabs", "browser.debugger"])}, 'Held Browser',
				${orgId}, NOW()
			)
			RETURNING id
		`;
		await sql`
			INSERT INTO connections (
				organization_id, connector_key, slug, display_name, status,
				created_by, visibility, device_worker_id, created_at, updated_at
			) VALUES (
				${orgId}, 'chrome', 'automation-held-browser', 'Held Browser', 'paused',
				${userId}, 'private', ${held.id}::uuid, NOW(), NOW()
			)
		`;
		try {
			const onOccupied = { ...execution, input: { browser_connection_id: Number(occupiedChrome.id) } };
			const heldChoice = (await manageOperations(onOccupied, {} as Env, ctx)) as Record<string, unknown>;
			expect(heldChoice).toMatchObject({
				status: "failed",
				error_code: "UPSTREAM_UNAVAILABLE",
				fix: { action: "wake_device", url: expect.stringContaining(`/connectors/device/${occupied.id}`) },
			});
			expect(heldChoice.next_action).not.toContain(held.id);
			expect(heldChoice.next_action).not.toContain("client.connections.update");
		} finally {
			await sql`UPDATE device_workers SET last_seen_at = NOW() - INTERVAL '1 day' WHERE id = ${held.id}`;
		}
	});

	it("records an action under the code its Chrome step failed with", async () => {
		const sql = getTestDb();
		const workerId = "coded-step-browser";
		await sql`UPDATE connector_definitions SET actions_schema = ${sql.json({ navigate: { name: "Navigate", kind: "write" } })}
			WHERE organization_id = ${orgId} AND key = 'chrome'`;
		const [worker] = await sql`
			INSERT INTO device_workers (
				user_id, worker_id, platform, app_version, capabilities, label,
				organization_id, last_seen_at
			) VALUES (
				${userId}, ${workerId}, 'chrome-extension', '9.9.0',
				${sql.json(["browser.tabs", "browser.debugger"])}, 'Coded Step Browser',
				${orgId}, NOW()
			)
			RETURNING id
		`;
		const [browserConnection] = await sql`
			INSERT INTO connections (
				organization_id, connector_key, slug, display_name, status,
				created_by, visibility, device_worker_id, created_at, updated_at
			) VALUES (
				${orgId}, 'chrome', 'coded-step-browser', 'Coded Step Browser', 'active',
				${userId}, 'private', ${worker.id}::uuid, NOW(), NOW()
			)
			RETURNING id
		`;
		await sql`UPDATE connector_definitions SET browser = ${sql.json({ origins: ["https://example.test"] })} WHERE organization_id = ${orgId} AND key = ${LOCAL}`;
		await sql`UPDATE connections SET device_worker_id = ${worker.id}::uuid WHERE id = ${localConnectionId}`;

		const write = vi.spyOn(process.stdout, "write");
		let result: Record<string, unknown>;
		let logged: string;
		try {
			const executing = manageOperations(
				{
					action: "execute",
					connection_id: localConnectionId,
					operation_key: "stage_browser",
					input: { browser_connection_id: Number(browserConnection.id) },
					idempotency_key: "operation-backend-test:coded-chrome-step",
				},
				{} as Env,
				ctx,
			) as Promise<Record<string, unknown>>;
			// The paired extension claims the step and reports Chrome's refusal
			// through the real completion route, code and all.
			const stepped = await serveWorkerJobs<boolean>({
				until: executing,
				deadlineMs: 15_000,
				poll: async () => (await post("/api/workers/poll", { body: {
					worker_id: workerId, platform: "chrome-extension", app_version: "9.9.0",
					capabilities: { "browser.debugger": true, "browser.tabs": true },
				} })).json(),
				handle: async (job) => {
					expect(job.operation_key).toBe("navigate");
					const completion = await post("/api/workers/complete-action", { body: {
						run_id: job.run_id, worker_id: workerId, status: "failed",
						error_message: "navigate: Chrome refused to open https://example.test/: Not allowed",
						error_code: "ACTION_FAILED",
					} });
					expect(completion.status).toBe(200);
					return { done: true };
				},
			});
			expect(stepped).toBe(true);
			result = await executing;
			logged = write.mock.calls.map(([line]) => String(line)).join("");
		} finally {
			write.mockRestore();
		}
		const recorded = logged
			.split("\n")
			.filter((line) => line.includes('"operation_failure"'))
			.map((line) => JSON.parse(line.slice(line.indexOf("{"))));
		expect(result).toMatchObject({
			status: "failed",
			error_code: "ACTION_FAILED",
			error_message: expect.stringContaining("Chrome refused to open"),
		});
		expect(recorded).toEqual([
			expect.objectContaining({ run_id: result.run_id, error_code: "ACTION_FAILED", error_kind: "user" }),
		]);
	});

	// An extension older than a Chrome input's floor would ignore the input and
	// act without it: type into a draft require_empty was sent to protect, or
	// snapshot only the viewport. The step is refused before any device sees it.
	it("refuses a version-gated Chrome input for an older extension instead of sending it", async () => {
		const sql = getTestDb();
		const workerId = "ref-contract-browser";
		await sql`UPDATE connector_definitions SET actions_schema = ${sql.json({
			navigate: { name: "Navigate", kind: "write" },
			type_ref: { name: "Type into element by ref", kind: "write" },
			get_accessibility_tree: { name: "Get accessibility tree", kind: "read" },
			screenshot: { name: "Screenshot", kind: "read" },
		})} WHERE organization_id = ${orgId} AND key = 'chrome'`;
		const [worker] = await sql`
			INSERT INTO device_workers (
				user_id, worker_id, platform, app_version, capabilities, label,
				organization_id, last_seen_at
			) VALUES (
				${userId}, ${workerId}, 'chrome-extension', '0.9.20',
				${sql.json(["browser.tabs", "browser.debugger"])}, 'Ref Contract Browser',
				${orgId}, NOW()
			)
			RETURNING id
		`;
		const [browserConnection] = await sql`
			INSERT INTO connections (
				organization_id, connector_key, slug, display_name, status,
				created_by, visibility, device_worker_id, created_at, updated_at
			) VALUES (
				${orgId}, 'chrome', 'ref-contract-browser', 'Ref Contract Browser', 'active',
				${userId}, 'private', ${worker.id}::uuid, NOW(), NOW()
			)
			RETURNING id
		`;
		await sql`UPDATE connector_definitions SET browser = ${sql.json({ origins: ["https://example.test"] })} WHERE organization_id = ${orgId} AND key = ${LOCAL}`;
		await sql`UPDATE connections SET device_worker_id = ${worker.id}::uuid WHERE id = ${localConnectionId}`;

		const typeRef = (input: Record<string, unknown>) =>
			({ action: "type_ref", input: { ref: { document_epoch: 1, ref_id: 2 }, text: "hello", ...input } });
		// One stage_browser run whose Chrome step the extension, reporting
		// appVersion, answers as done. Returns the run's result and the steps
		// the extension was handed.
		const stage = async (key: string, step: Record<string, unknown>, appVersion: string) => {
			const handed: string[] = [];
			const executing = manageOperations(
				{
					action: "execute",
					connection_id: localConnectionId,
					operation_key: "stage_browser",
					input: {
						browser_connection_id: Number(browserConnection.id),
						step,
					},
					idempotency_key: `operation-backend-test:ref-contract:${key}`,
				},
				{} as Env,
				ctx,
			) as Promise<Record<string, unknown>>;
			await serveWorkerJobs<boolean>({
				until: executing,
				deadlineMs: 15_000,
				poll: async () => (await post("/api/workers/poll", { body: {
					worker_id: workerId, platform: "chrome-extension", app_version: appVersion,
					capabilities: { "browser.debugger": true, "browser.tabs": true },
				} })).json(),
				handle: async (job) => {
					handed.push(job.operation_key);
					const completion = await post("/api/workers/complete-action", { body: {
						run_id: job.run_id, worker_id: workerId, status: "success",
						action_output: { tab_id: 1, outcome: "confirmed" },
					} });
					expect(completion.status).toBe(200);
					return undefined;
				},
			});
			return { result: await executing, handed };
		};

		const refused = await stage("old-gated", typeRef({ require_empty: true, clear_first: false }), "0.9.20");
		expect(refused.handed).toEqual([]);
		expect(refused.result).toMatchObject({
			status: "failed",
			error_code: "PRECONDITION_FAILED",
			error_message: expect.stringContaining("Update the Lobu Chrome extension to version 0.9.24"),
		});
		// The step was recorded, terminal and typed, and never claimable.
		const [step] = await sql`
			SELECT status, claimed_by, error_message, run_metadata->>'error_code' AS error_code
			FROM runs WHERE parent_run_id = ${refused.result.run_id as number} AND action_key = 'type_ref'
		`;
		expect(step).toMatchObject({ status: "failed", claimed_by: null, error_code: "PRECONDITION_FAILED" });
		expect(step.error_message).toContain("require_empty");

		const offscreen = await stage("old-offscreen", { action: "get_accessibility_tree", input: { include_offscreen: true } }, "0.9.20");
		expect(offscreen).toMatchObject({ result: { status: "failed", error_code: "PRECONDITION_FAILED" }, handed: [] });

		// Each input has its own floor: 0.9.23 serves include_offscreen, but not
		// a require_empty that is only kept from 0.9.24 on.
		const offscreenServed = await stage("mid-offscreen", { action: "get_accessibility_tree", input: { include_offscreen: true } }, "0.9.23");
		expect(offscreenServed).toMatchObject({ result: { status: "completed" }, handed: ["get_accessibility_tree"] });
		const requireEmptyRefused = await stage("mid-gated", typeRef({ require_empty: true, clear_first: false }), "0.9.23");
		expect(requireEmptyRefused).toMatchObject({ result: { status: "failed", error_code: "PRECONDITION_FAILED" }, handed: [] });

		// An extension before 0.9.27 would answer full_page with the visible part.
		const fullPage = (full_page: boolean) => ({ action: "screenshot", input: { tab_id: 1, full_page } });
		const fullPageRefused = await stage("old-full-page", fullPage(true), "0.9.26");
		expect(fullPageRefused).toMatchObject({ result: { status: "failed", error_code: "PRECONDITION_FAILED" }, handed: [] });
		const visiblePart = await stage("old-visible-part", fullPage(false), "0.9.26");
		expect(visiblePart).toMatchObject({ result: { status: "completed" }, handed: ["screenshot"] });
		const fullPageServed = await stage("new-full-page", fullPage(true), "0.9.27");
		expect(fullPageServed).toMatchObject({ result: { status: "completed" }, handed: ["screenshot"] });

		// The same extension still serves type_ref without the gated input, and
		// an updated one serves it with it.
		const ungated = await stage("old-ungated", typeRef({ require_empty: false, clear_first: false }), "0.9.20");
		expect(ungated).toMatchObject({ result: { status: "completed" }, handed: ["type_ref"] });
		const updated = await stage("new-gated", typeRef({ require_empty: true, clear_first: false }), "0.9.24");
		expect(updated).toMatchObject({ result: { status: "completed" }, handed: ["type_ref"] });

		// A held type_ref is released under the input its reviewer approves, not
		// the one it was saved with: an edit adding require_empty is refused for
		// an older extension, and the run stays held, unchanged.
		await sql`UPDATE device_workers SET app_version = '0.9.20' WHERE id = ${worker.id}::uuid`;
		await upsertEntityApprovalPolicy(orgId, { resourceClass: "connector_action", operationKey: "chrome::type_ref", effects: { execute: "approval" } });
		try {
			const held = await manageOperations({
				action: "execute", connection_id: Number(browserConnection.id), operation_key: "type_ref",
				input: typeRef({ clear_first: false }).input, idempotency_key: "operation-backend-test:ref-contract:held",
			}, {} as Env, ctx) as { status: string; run_id: number };
			expect(held.status).toBe("pending_approval");
			const approved = await manageOperations({
				action: "approve", run_id: held.run_id, input: typeRef({ require_empty: true, clear_first: false }).input,
			}, {} as Env, ctx) as Record<string, unknown>;
			expect(approved.error).toContain("Update the Lobu Chrome extension to version 0.9.24");
			expect(approved.error_code).toBe("PRECONDITION_FAILED");
			const [heldRun] = await sql`SELECT status, approval_status, claimed_by, action_input FROM runs WHERE id = ${held.run_id}`;
			expect(heldRun).toMatchObject({ status: "pending", approval_status: "pending", claimed_by: null });
			expect(heldRun.action_input).not.toHaveProperty("require_empty");
		} finally {
			await upsertEntityApprovalPolicy(orgId, { resourceClass: "connector_action", operationKey: "chrome::type_ref", effects: { execute: "auto" } });
		}
	});

	it.each(["org_shared", "classified"] as const)("respects %s admission when taking an approval review picture", async (mode) => {
		const sql = getTestDb();
		const workerId = `review-picture-${mode}`;
		const [worker] = await sql`INSERT INTO device_workers (
			user_id, worker_id, platform, app_version, capabilities, label, organization_id, last_seen_at
		) VALUES (${userId}, ${workerId}, 'chrome-extension', '0.9.27', ${sql.json(["browser.tabs", "browser.debugger"])},
			'Review picture browser', ${orgId}, NOW()) RETURNING id`;
		await sql`UPDATE connector_definitions SET actions_schema = ${sql.json({
			click_ref: { name: "Click", kind: "write", input_schema: { type: "object", properties: {
				tab_id: { type: "integer" }, ref: { type: "object" },
			} } },
			screenshot: { name: "Screenshot", kind: "read", input_schema: { type: "object", properties: { tab_id: { type: "integer" } } } },
		})} WHERE organization_id = ${orgId} AND key = 'chrome'`;
		const connection = await createTestConnection({
			organization_id: orgId, connector_key: "chrome", created_by: userId,
			visibility: "private",
		});
		await sql`UPDATE connections SET device_worker_id = ${worker.id}::uuid WHERE id = ${connection.id}`;
		await upsertEntityApprovalPolicy(orgId, {
			resourceClass: "connector_action", connectionId: connection.id, effects: { execute: "auto" },
		});
		await upsertEntityApprovalPolicy(orgId, {
			resourceClass: "connector_action", connectionId: connection.id, operationKey: "chrome::click_ref", effects: { execute: "approval" },
		});
		if (mode === "classified") await upsertEntityApprovalPolicy(orgId, {
			resourceClass: "connector_action", connectionId: connection.id, operationKey: "chrome::screenshot",
			kind: "guardrail", effects: { execute: "approval" },
			condition: [{ classify: "review-page", field: "/tab_id", is: ["private"], model: "fixture/model" }],
		});
		const snapshot = await createConnectorOperationRun({
			organizationId: orgId, connectionId: connection.id, connectorKey: "chrome",
			operationKey: "get_accessibility_tree", operationInput: { tab_id: 1 }, approvalMode: "device",
			policyPrincipalKind: "user", policyPrincipalId: userId, createdByUserId: userId,
		});
		await sql`UPDATE runs SET status = 'completed', action_output = ${sql.json({
			document_epoch: 1, tab_id: 1, current_url: "https://example.test/", title: "Review fixture",
			tree: [{ ref_id: 2, role: "button", name: "Submit" }],
		})} WHERE id = ${snapshot.runId}`;
		const directory = await mkdtemp(join(tmpdir(), "lobu-review-picture-test-"));
		const store = new ArtifactStore(directory);
		const services = vi.spyOn(gateway, "getLobuCoreServices").mockReturnValue({ getArtifactStore: () => store });
		// Only inference is synthetic; admission, persistence, claim and completion use the real paths.
		const prediction = vi.spyOn(classifier, "predictClassifier").mockResolvedValue({
			ok: true, value: "public", reasoning: "", model: "fixture/model", classifierHash: "fixture-classifier",
		});
		try {
			const executing = manageOperations({
				action: "execute", connection_id: connection.id, operation_key: "click_ref",
				input: { tab_id: 1, ref: { document_epoch: 1, ref_id: 2 } },
			}, {} as Env, mode === "org_shared" ? {
				...ctx, sourceContext: { platform: "slack", chatAccess: "org_shared" },
			} as ToolContext : ctx) as Promise<{ status: string; run_id: number }>;
			await serveWorkerJobs({
				until: executing, deadlineMs: 10_000,
				poll: async () => (await post("/api/workers/poll", { body: {
					worker_id: workerId, platform: "chrome-extension", app_version: "0.9.27",
					capabilities: { "browser.debugger": true, "browser.tabs": true },
				} })).json(),
				handle: async (job) => {
					expect(job.operation_key).toBe("screenshot");
					const artifact = await store.publish({
						binding: runArtifactBinding(job.run_id), contentType: "image/png", buffer: Buffer.from("review picture"),
						filename: "page.png", publicGatewayUrl: "https://gateway.test/lobu",
					});
					const completion = await post("/api/workers/complete-action", { body: {
						run_id: job.run_id, worker_id: workerId, status: "success",
						action_output: { attachments: [{ artifact_id: artifact.artifactId }] },
					} });
					expect(completion.status).toBe(200);
					return undefined;
				},
			});
			const result = await executing;
			expect(result.status).toBe("pending_approval");
			const pictures = await sql`SELECT status, approval_status, run_metadata FROM runs
				WHERE connection_id = ${connection.id} AND action_key = 'screenshot'`;
			const [card] = await sql`SELECT attachments FROM current_event_records
				WHERE run_id = ${result.run_id} AND interaction_type = 'approval'`;
			if (mode === "org_shared") {
				expect(pictures).toEqual([]);
				expect(card.attachments).toEqual([]);
			} else {
				expect(pictures).toMatchObject([{ status: "completed", approval_status: "auto",
					run_metadata: { policy_classify: [{ result: "not" }], policy_person_id: userId },
				}]);
				expect(card.attachments).toHaveLength(1);
			}
		} finally {
			prediction.mockRestore();
			services.mockRestore();
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("does not let an Automation use another member's private connection", async () => {
		const otherUser = await createTestUser();
		await addUserToOrganization(otherUser.id, orgId);
		const otherPrivate = await createTestConnection({
			organization_id: orgId,
			connector_key: LOCAL,
			created_by: otherUser.id,
			visibility: "private",
		});

		const result = await manageOperations(
			{
				action: "execute",
				connection_id: otherPrivate.id,
				operation_key: "echo",
				input: { value: "must-not-run" },
			},
			{} as Env,
			{
				...ctx,
				userId: null,
				memberRole: null,
				actingAutomationId: automationId,
				actingRunId: sourceRunId,
				sourceContext: { source: "automation-run" },
			},
		);

		expect(result).toEqual({ error: OPERATION_TARGET_NOT_FOUND_ERROR });
	});

	it("keeps organization-visible operations available to a headless Automation", async () => {
		const orgConnection = await createTestConnection({
			organization_id: orgId,
			connector_key: LOCAL,
			visibility: "org",
		});

		const result = await manageOperations(
			{
				action: "execute",
				connection_id: orgConnection.id,
				operation_key: "echo",
				input: { value: "automation-org-connection" },
			},
			{} as Env,
			{
				...ctx,
				userId: null,
				memberRole: null,
				actingAutomationId: automationId,
				actingRunId: sourceRunId,
				sourceContext: { source: "automation-run" },
			},
		);

		expect(result).toMatchObject({
			status: "completed",
			output: { backend: "local_action", value: "automation-org-connection" },
		});
	});

	it("fails closed when the stamped Automation no longer exists", async () => {
		const result = await manageOperations(
			{
				action: "execute",
				connection_id: localConnectionId,
				operation_key: "echo",
				input: { value: "must-not-run" },
			},
			{} as Env,
			{
				...ctx,
				userId: null,
				memberRole: null,
				actingAutomationId: 2_147_483_647,
				actingRunId: sourceRunId,
				sourceContext: { source: "automation-run" },
			},
		);

		expect(result).toEqual({ error: OPERATION_TARGET_NOT_FOUND_ERROR });
	});

	it("repairs a failed feedback link without stranding or repeating an inline action", async () => {
		const sql = getTestDb();
		await sql.unsafe(`
			CREATE SEQUENCE operation_reaction_failure_seq;
			CREATE FUNCTION fail_first_operation_reaction() RETURNS trigger AS $$
			BEGIN
				IF NEW.automation_id = ${automationId}
					AND NEW.tool_name = 'manage_operations'
					AND nextval('operation_reaction_failure_seq') = 1 THEN
					RAISE EXCEPTION 'forced operation reaction failure';
				END IF;
				RETURN NEW;
			END;
			$$ LANGUAGE plpgsql;
			CREATE TRIGGER fail_first_operation_reaction_trigger
				BEFORE INSERT ON automation_reactions
				FOR EACH ROW EXECUTE FUNCTION fail_first_operation_reaction();
		`);

		const execute = () =>
			manageOperations(
				{
					action: "execute",
					connection_id: localConnectionId,
					operation_key: "echo",
					input: { value: "repair-feedback" },
					idempotency_key: "operation-backend-test:repair-feedback",
				},
				{} as Env,
				{ ...ctx, actingAutomationId: automationId, actingRunId: sourceRunId },
			);

		try {
			await expect(execute()).rejects.toThrow(
				"forced operation reaction failure",
			);
			const [persisted] = await sql`
				SELECT id, status, action_output FROM runs
				WHERE organization_id = ${orgId}
				  AND action_idempotency_key = 'operation-backend-test:repair-feedback'
			`;
			expect(persisted.status).toBe("completed");
			expect(persisted.action_output).toMatchObject({
				backend: "local_action",
				value: "repair-feedback",
			});

			const replay = (await execute()) as { run_id: number; status: string };
			expect(replay).toMatchObject({
				run_id: Number(persisted.id),
				status: "completed",
			});
			const runs = await sql`
				SELECT id FROM runs
				WHERE organization_id = ${orgId}
				  AND action_idempotency_key = 'operation-backend-test:repair-feedback'
			`;
			expect(runs).toHaveLength(1);
			const reactions = await sql`
				SELECT run_id FROM automation_reactions
				WHERE automation_id = ${automationId}
				  AND source_run_id = ${sourceRunId}
				  AND run_id = ${Number(persisted.id)}
			`;
			expect(reactions).toHaveLength(1);
		} finally {
			await sql.unsafe(`
				DROP TRIGGER IF EXISTS fail_first_operation_reaction_trigger ON automation_reactions;
				DROP FUNCTION IF EXISTS fail_first_operation_reaction();
				DROP SEQUENCE IF EXISTS operation_reaction_failure_seq;
			`);
		}
	});

	it("concurrent action retries converge and mismatched key reuse fails closed", async () => {
		const key = "operation-backend-test:concurrent";
		const execute = (value: string) =>
			manageOperations(
				{
					action: "execute",
					connection_id: localConnectionId,
					operation_key: "echo",
					input: { value },
					idempotency_key: key,
				},
				{} as Env,
				ctx,
			);

		const results = (await Promise.all(
			Array.from({ length: 4 }, () => execute("same-request")),
		)) as Array<{ run_id: number; status: string }>;
		expect(new Set(results.map((result) => result.run_id)).size).toBe(1);
		expect(results.some((result) => result.status === "completed")).toBe(true);
		expect(
			results.every((result) =>
				["completed", "in_progress"].includes(result.status),
			),
		).toBe(true);

		await expect(execute("different-request")).rejects.toMatchObject({
			httpStatus: 409,
		});
	});

	it("applies a broad guardrail over a narrower Auto grant and explains the decision", async () => {
		const sql = getTestDb();
		const note = "Never send credentials through this connector";
		const guardrail = await upsertEntityApprovalPolicy(orgId, {
			resourceClass: "connector_action", connectorKey: LOCAL, kind: "guardrail", note,
			effects: { execute: "deny" },
		});
		try {
			const blocked = await manageOperations({
				action: "execute", connection_id: localConnectionId, operation_key: "echo",
				input: { value: "guardrail-blocked" },
			}, {} as Env, ctx);
			const requester = { kind: "user", id: null, label: null };
			// An owner gets the Policies page narrowed to this connection; a member
			// is told to ask an admin, since only admins manage rules.
			const [{ slug }] = await sql`SELECT slug FROM organization WHERE id = ${orgId}`;
			const rulesUrl = `https://gateway.test/lobu/${slug}/settings/policies?connection=${localConnectionId}`;
			expect(blocked).toEqual({
				error: `Policy blocks 'echo' for this principal: ${note}. To change the rule in ${slug}, open ${rulesUrl}`,
				policy: { reason: "guardrail", rules: [{ id: guardrail.id, kind: "guardrail", note }], principal: requester },
				fix: { action: "edit_rule", url: rulesUrl, who: "you", workspace: slug },
			});
			const memberBlocked = await manageOperations({
				action: "execute", connection_id: localConnectionId, operation_key: "echo",
				input: { value: "guardrail-blocked" },
			}, {} as Env, { ...ctx, memberRole: "member" } as ToolContext);
			expect(memberBlocked).toMatchObject({
				error: `Policy blocks 'echo' for this principal: ${note}.`,
				fix: { action: "ask_admin", who: "workspace_admin", workspace: slug },
			});
			// A person in the web app is not stopped by a rule, and the run records
			// it so every later recheck agrees.
			const personRun = await manageOperations({
				action: "execute", connection_id: localConnectionId, operation_key: "echo", input: { value: "person" },
			}, {} as Env, { ...ctx, tokenType: "session" } as ToolContext) as { status: string; run_id: number };
			expect(personRun.status).toBe("completed");
			const [personRow] = await sql`SELECT run_metadata->'policy_person' AS person FROM runs WHERE id = ${personRun.run_id}`;
			expect(personRow.person).toBe(true);
			expect(await resolveRunConnectorPolicy({ organizationId: orgId, runId: personRun.run_id, sql })).toMatchObject({ effect: "auto" });
			// A connection's chat send acts for its owner but has no web session, so the rule still applies.
			const chatSend = connectionOperationsExecutor({ id: String(localConnectionId), organizationId: orgId, createdBy: userId } as PlatformConnection);
			expect(await chatSend({ operationKey: "echo", input: { value: "chat-send" }, idempotencyKey: "operation-backend-test:chat-blocked" }))
				.toMatchObject({ status: "failed", error: expect.stringContaining("Policy blocks 'echo'") });

			await upsertEntityApprovalPolicy(orgId, {
				resourceClass: "connector_action", connectorKey: LOCAL, kind: "guardrail", note,
				effects: { execute: "approval" },
			});
			// The rule's condition reaches the approver's card, never the requester.
			const when = [{ field: "/value", op: "exists" }];
			await sql`UPDATE write_approval_policies SET condition = ${sql.json(when)} WHERE id = ${guardrail.id}`;
			const held = await manageOperations({
				action: "execute", connection_id: localConnectionId, operation_key: "echo",
				input: { value: "guardrail-held" }, idempotency_key: "operation-backend-test:guardrail-held",
			}, {} as Env, ctx) as { status: string; run_id: number; message: string; policy: unknown };
			const policy = { reason: "guardrail", rules: [{ id: guardrail.id, kind: "guardrail", note }], principal: requester };
			expect(held).toMatchObject({ status: "pending_approval", policy });
			expect(held.message).toContain(note);
			const [card] = await sql`
				SELECT metadata->'policy' AS policy FROM current_event_records
				WHERE organization_id = ${orgId} AND run_id = ${held.run_id} AND interaction_type = 'approval'
			`;
			expect(card.policy).toEqual({ ...policy, rules: [{ ...policy.rules[0], when }] });
			const replay = await manageOperations({
				action: "execute", connection_id: localConnectionId, operation_key: "echo",
				input: { value: "guardrail-held" }, idempotency_key: "operation-backend-test:guardrail-held",
			}, {} as Env, ctx);
			expect(replay).toMatchObject({ status: "pending_approval", run_id: held.run_id });
			expect((replay as typeof held).policy).toEqual(policy);
			await sql`UPDATE write_approval_policies SET condition = NULL WHERE id = ${guardrail.id}`;
			expect(await chatSend({ operationKey: "echo", input: { value: "chat-send" }, idempotencyKey: "operation-backend-test:chat-held" }))
				.toMatchObject({ status: "pending_approval" });
			// The person's completed run still reads as theirs under the stricter rule.
			expect(await resolveRunConnectorPolicy({ organizationId: orgId, runId: personRun.run_id, sql })).toMatchObject({ effect: "auto" });

			// The approver edits the input; the policy, guardrails included, is
			// evaluated again before dispatch, and a guardrail that now blocks wins.
			await upsertEntityApprovalPolicy(orgId, {
				resourceClass: "connector_action", connectorKey: LOCAL, kind: "guardrail", note,
				effects: { execute: "deny" },
			});
			const approved = await manageOperations({
				action: "approve", run_id: held.run_id, input: { value: "guardrail-edited" },
			}, {} as Env, ctx);
			expect(approved).toEqual({
				error: `Policy now blocks 'echo' for the requesting principal: ${note}. The approval was cancelled.`,
				policy: { reason: "guardrail", rules: [{ id: guardrail.id, kind: "guardrail", note }], principal: requester },
			});
			const [run] = await sql`SELECT status, approval_status FROM runs WHERE id = ${held.run_id}`;
			expect(run).toMatchObject({ status: "cancelled", approval_status: "rejected" });
		} finally {
			await sql`DELETE FROM write_approval_policies WHERE id = ${guardrail.id}`;
		}
	});

	it("replays one pending approval and does not create another approval event", async () => {
		const execute = () =>
			manageOperations(
				{
					action: "execute",
					connection_id: localConnectionId,
					operation_key: "needs_approval",
					input: {},
					idempotency_key: "operation-backend-test:approval",
				},
				{} as Env,
				ctx,
			);
		const first = (await execute()) as {
			run_id: number;
			event_id: number;
			status: string;
		};
		const retry = (await execute()) as {
			run_id: number;
			event_id: number;
			status: string;
		};

		expect(retry).toMatchObject({
			status: "pending_approval",
			run_id: first.run_id,
			event_id: first.event_id,
		});
		const events = await getTestDb()`
			SELECT id FROM events
			WHERE organization_id = ${orgId}
			  AND run_id = ${first.run_id}
			  AND interaction_type = 'approval'
		`;
		expect(events).toHaveLength(1);
	});

	it("does not equate required approval with high impact", async () => {
		const result = await manageOperations(
			{
				action: "execute",
				connection_id: localConnectionId,
				operation_key: "needs_approval",
				input: {},
			},
			{} as Env,
			ctx,
		);
		expect(result).toMatchObject({
			action: "execute",
			status: "pending_approval",
		});
		expect(result).toHaveProperty("approval_url");
		const [approval] = await getTestDb()`
			SELECT metadata->'approval_context' AS approval_context,
			       metadata->'review_fields' AS review_fields
			FROM current_event_records
			WHERE organization_id = ${orgId}
			  AND run_id = ${result.run_id}
			  AND interaction_type = 'approval'
		`;
		expect(approval.approval_context).toEqual({
			kind: "connector",
			impact: { level: "normal" },
		});
		expect(approval.review_fields).toEqual([
			{ key: "resource", value: "Connector operation" },
			{ key: "connection", value: `Test Connection ${LOCAL}` },
			{ key: "operation", value: "Needs approval" },
		]);
	});

	it("keeps the caller's own heading on the card of a held and of an admitted request, and none when it gave none", async () => {
		const { runSdkScript } = await import("../../tools/sdk_run");
		const cardOf = async (runId: number) => (await getTestDb()`
			SELECT metadata FROM current_event_records
			WHERE organization_id = ${orgId} AND run_id = ${runId} AND interaction_type = 'approval'
		`)[0].metadata as Record<string, unknown>;
		const outcome = (await runSdkScript({
			title: "  Send the\nsynthetic report ",
			script: `export default async (_ctx, client) => {
				const run = (operation_key, input) => client.operations.execute({ connection_id: ${localConnectionId}, operation_key, input });
				return [await run("needs_approval", {}), await run("echo", { value: "titled" })].map((result) => result.run_id);
			}`,
		}, {} as Env, ctx)) as { return_value: [number, number] };
		const [heldId, admittedId] = outcome.return_value;
		const held = await cardOf(heldId);
		expect(held).toMatchObject({
			status: "pending_approval",
			request_title: "Send the synthetic report",
			operation_name: "Needs approval",
		});
		// The heading is the caller's claim, so it never joins the fields that say what the request does.
		expect(JSON.stringify(held.review_fields)).not.toContain("synthetic report");
		expect((await cardOf(admittedId)).request_title).toBe("Send the synthetic report");

		const direct = await manageOperations({
			action: "execute", connection_id: localConnectionId, operation_key: "needs_approval", input: {},
		}, {} as Env, ctx) as { run_id: number };
		expect(await cardOf(direct.run_id)).not.toHaveProperty("request_title");
	});

	it("keeps connector inputs that collide with review headers visible", async () => {
		const result = await manageOperations(
			{
				action: "execute",
				connection_id: localConnectionId,
				operation_key: "needs_approval",
				input: {
					resource: "customer-record",
					input_resource: "already-prefixed-customer-record",
					connection: "input-connection",
					operation: "preview",
					issue: "synthetic-issue-001",
				},
			},
			{} as Env,
			ctx,
		);
		const [approval] = await getTestDb()`
			SELECT metadata->'review_fields' AS review_fields
			FROM current_event_records
			WHERE organization_id = ${orgId}
			  AND run_id = ${result.run_id}
			  AND interaction_type = 'approval'
		`;
		expect(approval.review_fields).toEqual([
			{ key: "resource", value: "Connector operation" },
			{ key: "connection", value: `Test Connection ${LOCAL}` },
			{ key: "operation", value: "Needs approval" },
			{ key: "input_resource", value: "customer-record" },
			{
				key: "input_input_resource",
				value: "already-prefixed-customer-record",
			},
			{ key: "input_connection", value: "input-connection" },
			{ key: "input_operation", value: "preview" },
			{ key: "input_issue", value: "synthetic-issue-001" },
		]);
	});

	it("redacts connector credentials before prefixing approval review keys", async () => {
		const result = await manageOperations(
			{
				action: "execute",
				connection_id: localConnectionId,
				operation_key: "needs_approval",
				input: {
					authorization: "Bearer plaintext-authorization",
					cookie: "session=plaintext-cookie",
					database_url: "postgres://user:plaintext-password@db.example/app",
					settings: {
						client_secret: "plaintext-nested-secret",
						region: "eu-west-1",
					},
				},
			},
			{} as Env,
			ctx,
		);
		const [approval] = await getTestDb()`
			SELECT metadata->'review_fields' AS review_fields
			FROM current_event_records
			WHERE organization_id = ${orgId}
			  AND run_id = ${result.run_id}
			  AND interaction_type = 'approval'
		`;
		expect(approval.review_fields).toEqual([
			{ key: "resource", value: "Connector operation" },
			{ key: "connection", value: `Test Connection ${LOCAL}` },
			{ key: "operation", value: "Needs approval" },
			{ key: "input_authorization", value: REDACTED_SENTINEL },
			{ key: "input_cookie", value: REDACTED_SENTINEL },
			{ key: "input_database_url", value: REDACTED_SENTINEL },
			{
				key: "input_settings",
				value: {
					client_secret: REDACTED_SENTINEL,
					region: "eu-west-1",
				},
			},
		]);
	});

	it("marks a real destructive connector action as high impact", async () => {
		const result = await manageOperations(
			{
				action: "execute",
				connection_id: localConnectionId,
				operation_key: "delete_event",
				input: { eventId: "calendar-event-123" },
			},
			{} as Env,
			ctx,
		);
		const [approval] = await getTestDb()`
			SELECT metadata->'approval_context' AS approval_context
			FROM current_event_records
			WHERE organization_id = ${orgId}
			  AND run_id = ${result.run_id}
			  AND interaction_type = 'approval'
		`;
		expect(approval.approval_context).toEqual({
			kind: "connector",
			impact: {
				level: "high",
				reason:
					"This action can remove or irreversibly change data in the connected service.",
				consequences: ["Lobu may not be able to undo the external change."],
			},
		});
	});

	it("surfaces MCP discovery failure for an explicit connection", async () => {
		failDiscoveryConnectionId = mcpConnectionId;
		try {
			await expect(
				manageOperations(
					{ action: "list_available", connection_id: mcpConnectionId },
					{} as Env,
					ctx,
				),
			).rejects.toThrow(/503.*discovery unavailable/);
		} finally {
			failDiscoveryConnectionId = null;
		}
	});

	it("executes an upstream MCP tool with the selected connection's credentials and session", async () => {
		const listed = await manageOperations(
			{ action: "list_available", connection_id: mcpConnectionId },
			{} as Env,
			ctx,
		);
		expect(listed).toMatchObject({
			action: "list_available",
			operations: [
				expect.objectContaining({
					operation_key: "remote_echo",
					backend: "mcp_tool",
				}),
			],
		});
		const result = await manageOperations(
			{
				action: "execute",
				connection_id: mcpConnectionId,
				operation_key: "remote_echo",
				input: { value: "mcp" },
			},
			{} as Env,
			ctx,
		);
		expect(result).toMatchObject({
			action: "execute",
			status: "completed",
			output: {
				content: [
					{
						type: "text",
						text: `Bearer backend-test-token-${mcpConnectionId}`,
					},
				],
			},
		});

		const secondResult = await manageOperations(
			{
				action: "execute",
				connection_id: secondMcpConnectionId,
				operation_key: "remote_echo",
				input: { value: "second-account" },
			},
			{} as Env,
			ctx,
		);
		expect(secondResult).toMatchObject({
			action: "execute",
			status: "completed",
			output: {
				content: [
					{
						type: "text",
						text: `Bearer backend-test-token-${secondMcpConnectionId}`,
					},
				],
			},
		});
	});

	it("finalizes an upstream MCP run as failed when transport setup throws", async () => {
		failedTransportCallCount = 0;
		const write = vi.spyOn(process.stdout, "write");
		let result: Awaited<ReturnType<typeof manageOperations>>;
		let logged: string;
		try {
			result = await manageOperations(
				{
					action: "execute",
					connection_id: mcpConnectionId,
					operation_key: "remote_echo",
					input: { fail_transport: true },
				},
				{} as Env,
				ctx,
			);
			logged = write.mock.calls.map(([line]) => String(line)).join("");
		} finally {
			write.mockRestore();
		}
		expect(result).toMatchObject({
			action: "execute",
			status: "failed",
			error_message: "upstream transport failed",
			failure_fingerprint: expect.stringMatching(/^[0-9a-f]{32}$/),
			next_action: expect.stringContaining("Retrying the same input rarely helps"),
		});
		// The terminal write recorded the failure under the fingerprint the caller got.
		const recorded = logged
			.split("\n")
			.filter((line) => line.includes('"operation_failure"'))
			.map((line) => JSON.parse(line.slice(line.indexOf("{"))));
		expect(recorded).toEqual([
			expect.objectContaining({
				run_id: (result as { run_id: number }).run_id,
				error_fingerprint: (result as { failure_fingerprint: string }).failure_fingerprint,
			}),
		]);
		const [run] = await getTestDb()`
			SELECT status, error_message
			FROM runs
			WHERE id = ${(result as { run_id: number }).run_id}
		`;
		expect(run).toMatchObject({
			status: "failed",
			error_message: "upstream transport failed",
		});
		// A transport exception is ambiguous: the upstream may have executed the
		// destructive action before the response was lost. Never retry it here.
		expect(failedTransportCallCount).toBe(1);
	});

	it("records an approved run's failure under the fingerprint a replay returns, and gives a cancelled run none", async () => {
		const policyKey = `${MCP}::remote_echo`;
		await upsertEntityApprovalPolicy(orgId, { resourceClass: "connector_action", operationKey: policyKey, effects: { execute: "approval" } });
		const execute = () => manageOperations({
			action: "execute", connection_id: mcpConnectionId, operation_key: "remote_echo",
			input: { fail_transport: true }, idempotency_key: "operation-backend-test:approved-failure",
		}, {} as Env, ctx) as Promise<Record<string, unknown>>;
		const write = vi.spyOn(process.stdout, "write");
		let logged: string;
		let runId: number;
		try {
			const queued = await execute();
			expect(queued.status).toBe("pending_approval");
			runId = queued.run_id as number;
			await manageOperations({ action: "approve", run_id: runId }, {} as Env, ctx);
			logged = write.mock.calls.map(([line]) => String(line)).join("");
		} finally {
			write.mockRestore();
			await upsertEntityApprovalPolicy(orgId, { resourceClass: "connector_action", operationKey: policyKey, effects: { execute: "auto" } });
		}
		const recorded = logged
			.split("\n")
			.filter((line) => line.includes('"operation_failure"'))
			.map((line) => JSON.parse(line.slice(line.indexOf("{"))));
		expect(recorded).toEqual([expect.objectContaining({ run_id: runId })]);

		const replay = await execute();
		expect(replay).toMatchObject({
			run_id: runId,
			status: "failed",
			failure_fingerprint: recorded[0].error_fingerprint,
		});

		// A cancelled run was never recorded; it is not a Lobu defect to report.
		await getTestDb()`UPDATE runs SET status = 'cancelled' WHERE id = ${runId}`;
		const cancelled = await execute();
		expect(cancelled).toMatchObject({ run_id: runId, status: "failed" });
		expect(cancelled).not.toHaveProperty("failure_fingerprint");
		expect(cancelled.next_action).not.toContain("issue report");
	});

	it.each([
		["a bundled connector's upstream HTTP status", "drive", { file_id: "deleted-file" }, "NOT_FOUND", "user"],
		["the code a refused action names", "local", { value: "delivery-refused" }, "ACTION_FAILED", "user"],
		["no cause for a refusal naming a code outside the catalog", "local", { value: "forged-code" }, undefined, "system"],
		["an upstream rate limit", "http", { body: { value: "rate-limit" } }, "RATE_LIMITED", "dependency"],
		["an upstream HTTP status", "http", { body: { value: "nul-failure" } }, "UPSTREAM_5XX", "dependency"],
		["an upstream MCP server's HTTP status", "mcp", { value: "upstream-502" }, "UPSTREAM_5XX", "dependency"],
		["an upstream MCP session rejection", "mcp", { value: "session-expired" }, "UPSTREAM_UNAVAILABLE", "dependency"],
		["an MCP tool's own isError result", "mcp", { value: "tool-error" }, "ACTION_FAILED", "user"],
		["no cause for an MCP JSON-RPC protocol error", "mcp", { value: "protocol-error" }, undefined, "system"],
		["no cause for a redirect the request did not follow", "http", { body: { value: "redirect" } }, undefined, "system"],
	] as const)("records an inline failure under %s", async (_label, backend, input, code, kind) => {
		const target = {
			local: { connection_id: localConnectionId, operation_key: "echo" },
			drive: { connection_id: driveConnectionId, operation_key: "download_file" },
			http: { connection_id: httpConnectionId, operation_key: "create_item" },
			mcp: { connection_id: mcpConnectionId, operation_key: "remote_echo" },
		}[backend];
		const args = {
			action: "execute" as const,
			...target,
			input,
			idempotency_key: `operation-backend-test:failure-code:${backend}:${JSON.stringify(input)}`,
		};
		const write = vi.spyOn(process.stdout, "write");
		let result: Record<string, unknown>;
		let logged: string;
		try {
			result = (await manageOperations(args, {} as Env, ctx)) as Record<string, unknown>;
			logged = write.mock.calls.map(([line]) => String(line)).join("");
		} finally {
			write.mockRestore();
		}
		const recorded = logged
			.split("\n")
			.filter((line) => line.includes('"operation_failure"'))
			.map((line) => JSON.parse(line.slice(line.indexOf("{"))));
		expect(result).toMatchObject({ status: "failed" });
		expect(result.error_code).toBe(code);
		if (backend === "mcp" && "value" in input && input.value === "tool-error") {
			expect(result.output).toEqual({
				content: [
					{ type: "text", text: "Synthetic tool refused the call" },
					{ type: "text", text: "Check record state" },
				],
				structuredContent: { reason: "closed", access_token: "[redacted]" },
			});
		}
		if (code === "RATE_LIMITED") expect(result.next_action).toMatch(/back off|rate limit/i);
		expect(recorded).toHaveLength(1);
		expect(recorded[0]).toMatchObject({
			run_id: result.run_id,
			error_kind: kind,
			error_fingerprint: result.failure_fingerprint,
		});
		expect(recorded[0].error_code).toBe(code);
		const [run] = await getTestDb()`
			SELECT run_metadata->>'error_code' AS error_code FROM runs WHERE id = ${result.run_id as number}
		`;
		expect(run.error_code ?? undefined).toBe(code);
		// A replay reports the failure under the fingerprint the terminal write recorded.
		const replay = (await manageOperations(args, {} as Env, ctx)) as Record<string, unknown>;
		expect(replay).toMatchObject({ run_id: result.run_id, failure_fingerprint: result.failure_fingerprint, next_action: result.next_action });
	});

	it("discovers and executes an OpenAPI HTTP operation", async () => {
		const listed = await manageOperations(
			{ action: "list_available", connection_id: httpConnectionId },
			{} as Env,
			ctx,
		);
		expect(listed).toMatchObject({
			action: "list_available",
			operations: expect.arrayContaining([
				expect.objectContaining({
					operation_key: "create_item",
					backend: "http_operation",
				}),
				expect.objectContaining({
					operation_key: "delete_item",
					backend: "http_operation",
					annotations: expect.objectContaining({ destructiveHint: true }),
				}),
			]),
		});
		const result = await manageOperations(
			{
				action: "execute",
				connection_id: httpConnectionId,
				operation_key: "create_item",
				input: { body: { value: "http-ok" } },
			},
			{} as Env,
			ctx,
		);
		expect(result).toMatchObject({
			action: "execute",
			status: "completed",
			output: {
				body: { created: true, body: { value: "http-ok" } },
			},
		});
	});

	it("exposes only the OpenAPI methods the connector declares", async () => {
		const sql = getTestDb();
		const [{ openapi_config: original }] = await sql<{
			openapi_config: Record<string, unknown>;
		}>`
			SELECT openapi_config FROM connector_definitions
			WHERE organization_id = ${orgId} AND key = ${HTTP} AND status = 'active'
		`;
		await sql`
			UPDATE connector_definitions
			SET openapi_config = ${sql.json({ ...original, includeMethods: ["GET"] })}
			WHERE organization_id = ${orgId} AND key = ${HTTP}
		`;
		try {
			const listed = (await manageOperations(
				{ action: "list_available", connection_id: httpConnectionId },
				{} as Env,
				ctx,
			)) as { operations: Array<{ operation_key: string; kind: string; backend: string }> };
			expect(
				listed.operations
					.filter((operation) => operation.backend === "http_operation")
					.map((operation) => [operation.operation_key, operation.kind]),
			).toEqual([
				["get_repo", "read"],
				["get_content", "read"],
				["get_environment", "read"],
				["get_item", "read"],
			]);

			const excluded = await manageOperations(
				{
					action: "execute",
					connection_id: httpConnectionId,
					operation_key: "create_item",
					input: { body: { value: "http-ok" } },
				},
				{} as Env,
				ctx,
			);
			expect(excluded).toMatchObject({
				error: expect.stringContaining("Invalid operation_key 'create_item'"),
			});
		} finally {
			await sql`
				UPDATE connector_definitions
				SET openapi_config = ${sql.json(original)}
				WHERE organization_id = ${orgId} AND key = ${HTTP}
			`;
		}
	});

	it("follows a read's redirect without the connection's credentials", async () => {
		const execute = (repo: string) =>
			manageOperations(
				{
					action: "execute",
					connection_id: httpConnectionId,
					operation_key: "get_repo",
					input: { path: { owner: "redirect", repo }, headers: { "x-trace": "caller" } },
				},
				{} as Env,
				ctx,
			) as Promise<Record<string, unknown>>;

		expect(await execute("signed")).toMatchObject({
			status: "completed",
			output: { body: "step log; authorization=null; x-trace=null" },
		});

		const fetchMock = vi.mocked(globalThis.fetch);
		const before = fetchMock.mock.calls.length;
		expect(await execute("private")).toMatchObject({ status: "failed" });
		expect(
			fetchMock.mock.calls.slice(before).map(([input]) => new URL(String(input)).hostname),
		).toEqual(["api.example.test"]);
	});

	it("keeps every OpenAPI path parameter inside its template segment", async () => {
		const fetchMock = vi.mocked(globalThis.fetch);
		const repoFetches = () =>
			fetchMock.mock.calls
				.map(([input]) => String(input))
				.filter((url) => url.startsWith("https://api.example.test/repos/") || url === "https://api.example.test/user");
		const before = repoFetches().length;
		const execute = (operation_key: string, path: Record<string, string>) =>
			manageOperations(
				{ action: "execute", connection_id: httpConnectionId, operation_key, input: { path } },
				{} as Env,
				ctx,
			);

		for (const [operationKey, path] of [
			["get_repo", { owner: "..", repo: "user" }],
			["get_repo", { owner: "%2e%2e", repo: "user" }],
			["get_repo", { owner: "", repo: "user" }],
			["get_content", { owner: "acme", repo: "app", path: "docs/../../../user" }],
			["get_content", { owner: "acme", repo: "app", path: "docs/%2E%2E/%2e%2e/user" }],
		] as const) {
			expect(await execute(operationKey, path), JSON.stringify(path)).toMatchObject({
				status: "failed",
				error_message: expect.stringMatching(/Path parameter '(owner|path)'/),
			});
		}
		expect(repoFetches().length).toBe(before);

		// A single-segment value keeps its `/` inside the segment, and a
		// pre-encoded `%2F` is not double-encoded.
		for (const [operationKey, path, url] of [
			["get_environment", { owner: "acme", repo: "app", environment_name: "prod/eu" }, "/repos/acme/app/environments/prod%2Feu"],
			["get_environment", { owner: "acme", repo: "app", environment_name: "prod%2Feu" }, "/repos/acme/app/environments/prod%2Feu"],
			["get_repo", { owner: "acme", repo: "a..b" }, "/repos/acme/a..b"],
			["get_repo", { owner: "lobu/../..", repo: "user" }, "/repos/lobu%2F..%2F../user"],
			["get_content", { owner: "acme", repo: "app", path: "packages/owletto" }, "/repos/acme/app/contents/packages/owletto"],
			["get_content", { owner: "acme", repo: "app", path: "" }, "/repos/acme/app/contents/"],
			["get_content", { owner: "acme", repo: "app", path: "docs/" }, "/repos/acme/app/contents/docs/"],
		] as const) {
			expect(await execute(operationKey, path), JSON.stringify(path)).toMatchObject({
				status: "completed",
				output: { body: { fetched: `https://api.example.test${url}` } },
			});
		}
	});

	it("authenticates generated operations with the connector's declared env credential", async () => {
		const sql = getTestDb();
		const [{ auth_schema: originalAuthSchema }] = await sql<{ auth_schema: unknown }>`
			SELECT auth_schema FROM connector_definitions
			WHERE organization_id = ${orgId} AND key = ${HTTP} AND status = 'active'
		`;
		const setEnvCredential = (httpCredential: Record<string, string>) => sql`
			UPDATE connector_definitions
			SET auth_schema = ${sql.json({
				methods: [
					{ type: "oauth", provider: "test", requiredScopes: [] },
					{ type: "env_keys", fields: [
						{ key: "API_REGION", secret: false },
						{ key: "API_TOKEN", secret: true, httpCredential },
					] },
				],
			})}
			WHERE organization_id = ${orgId} AND key = ${HTTP}
		`;
		const envConnection = await createTestConnection({
			organization_id: orgId,
			connector_key: HTTP,
			created_by: userId,
			visibility: "private",
		});
		const envProfile = await createAuthProfile({
			organizationId: orgId,
			connectorKey: HTTP,
			displayName: "HTTP env token",
			profileKind: "env",
			authData: { API_REGION: "eu", API_TOKEN: "env-secret-value" },
			status: "active",
			createdBy: userId,
		});
		await sql`UPDATE connections SET auth_profile_id = ${envProfile.id} WHERE id = ${envConnection.id}`;
		const readRepo = (connectionId: number) =>
			manageOperations(
				{ action: "execute", connection_id: connectionId, operation_key: "get_repo", input: { path: { owner: "acme", repo: "app" } } },
				{} as Env,
				ctx,
			);

		try {
			await setEnvCredential({});
			expect(await readRepo(envConnection.id)).toMatchObject({
				status: "completed",
				output: { body: { authorization: "Bearer env-secret-value", api_key: null } },
			});
			// An OAuth connection on the same connector keeps its own token.
			expect(await readRepo(httpConnectionId)).toMatchObject({
				status: "completed",
				output: { body: { authorization: `Bearer backend-test-token-${httpConnectionId}` } },
			});

			await setEnvCredential({ header: "X-Api-Key", scheme: "Token" });
			expect(await readRepo(envConnection.id)).toMatchObject({
				status: "completed",
				output: { body: { authorization: null, api_key: "Token env-secret-value" } },
			});
		} finally {
			await sql`
				UPDATE connector_definitions SET auth_schema = ${sql.json(originalAuthSchema as never)}
				WHERE organization_id = ${orgId} AND key = ${HTTP}
			`;
		}
	});

	it("marks an OpenAPI DELETE approval as high impact", async () => {
		const result = await manageOperations(
			{
				action: "execute",
				connection_id: httpConnectionId,
				operation_key: "delete_item",
				input: { path: { id: "item-123" } },
			},
			{} as Env,
			ctx,
		);
		expect(result).toMatchObject({
			action: "execute",
			status: "pending_approval",
		});
		const [approval] = await getTestDb()`
			SELECT metadata->'approval_context' AS approval_context
			FROM current_event_records
			WHERE organization_id = ${orgId}
			  AND run_id = ${result.run_id}
			  AND interaction_type = 'approval'
		`;
		expect(approval.approval_context).toEqual({
			kind: "connector",
			impact: {
				level: "high",
				reason:
					"This action can remove or irreversibly change data in the connected service.",
				consequences: ["Lobu may not be able to undo the external change."],
			},
		});
	});

	it("strips NUL from local action output", async () => {
		const result = await manageOperations(
			{
				action: "execute",
				connection_id: localConnectionId,
				operation_key: "echo",
				input: { value: "nul-output" },
			},
			{} as Env,
			ctx,
		);
		expect(result).toMatchObject({
			action: "execute",
			status: "completed",
			output: { backend: "local_action", tail: "beforeafter" },
		});
		const [run] = await getTestDb()`
			SELECT action_output FROM runs
			WHERE id = ${(result as { run_id: number }).run_id}
		`;
		expect(run.action_output).toEqual({
			backend: "local_action",
			tail: "beforeafter",
		});
	});

	it("strips NUL from a local action failure message", async () => {
		const result = await manageOperations(
			{
				action: "execute",
				connection_id: localConnectionId,
				operation_key: "echo",
				input: { value: "nul-error" },
			},
			{} as Env,
			ctx,
		);
		expect(result).toMatchObject({
			action: "execute",
			status: "failed",
			error_message: "localboom",
		});
		const detail = await manageOperations(
			{ action: "get_run", run_id: (result as { run_id: number }).run_id }, {} as Env, ctx,
		);
		expect(detail).toMatchObject({
			run: {
				error_message: "localboom",
				exit_reason: "error_message",
				output_tail: expect.stringContaining("diagnostic checkpoint"),
			},
		});
		expect(JSON.stringify(detail)).not.toContain("synthetic-test-value");
	});

	it("links to reauthorization only while the failed connection needs it", async () => {
		const sql = getTestDb();
		const args = { action: "execute" as const, connection_id: httpConnectionId, operation_key: "create_item",
			input: { body: { value: "auth-rejected" } }, idempotency_key: "revoked-auth-replay" };
		const first = await manageOperations(args, {} as Env, ctx);
		expect(first).toMatchObject({ status: "failed", error_code: "AUTH_INVALID" });
		expect(first).not.toHaveProperty("fix");
		const [profile] = await sql`SELECT ap.id, ap.status FROM auth_profiles ap
			JOIN connections c ON c.auth_profile_id = ap.id WHERE c.id = ${httpConnectionId}`;
		await sql`UPDATE auth_profiles SET status = 'revoked' WHERE id = ${profile.id}`;
		try {
			expect(await manageOperations(args, {} as Env, ctx)).toMatchObject({
				fix: { action: "reconnect", who: "you", url: expect.stringContaining(`/${httpConnectionId}?settings=true#connection-auth`) },
				next_action: expect.stringContaining("#connection-auth"),
			});
		} finally {
			await sql`UPDATE auth_profiles SET status = ${profile.status} WHERE id = ${profile.id}`;
		}
		expect(await manageOperations(args, {} as Env, ctx)).not.toHaveProperty("fix");
	});

	it("limits source repair advice on a retained isolate failure to callers who can update its source", async () => {
		const sql = getTestDb();
		const args = {
			action: "execute" as const, connection_id: localConnectionId, operation_key: "echo",
			input: { value: "nul-error" }, idempotency_key: "retained-isolate-failure",
		};
		const shared = await manageOperations(args, {} as Env, ctx) as { run_id: number; next_action: string };
		expect(shared.next_action).not.toContain("getConnectorSource");
		const replay = async (caller: ToolContext) => await manageOperations({
			...args, idempotency_key: "workspace-source-failure",
		}, {} as Env, caller) as { run_id: number; next_action: string; fix?: { url?: string } };
		// Install this workspace's editable source at the exact version the run used.
		const [owned] = await sql`
			INSERT INTO connector_versions (organization_id, connector_key, version, compiled_code,
				compile_config_hash, source_code, source_complete)
			SELECT ${orgId}, cv.connector_key, cv.version, cv.compiled_code, cv.compile_config_hash,
				cv.compiled_code, true FROM connector_versions cv
			JOIN runs r ON r.connector_key = cv.connector_key AND r.connector_version = cv.version
			WHERE cv.organization_id IS NULL AND r.id = ${shared.run_id}
			RETURNING id
		`;
		try {
			// A later install cannot turn the earlier shared run into an editable failure.
			expect(await manageOperations(args, {} as Env, ctx)).toMatchObject({ next_action: shared.next_action });
			const failed = await replay(ctx);
			expect(failed.next_action).toContain("getConnectorSource");
			expect(await replay({ ...ctx, memberRole: "member" })).toMatchObject({
				fix: { action: "ask_admin", who: "workspace_admin" },
				next_action: expect.not.stringContaining("getConnectorSource"),
			});
			const restricted = { ...ctx, scopes: ["mcp:read", "mcp:write"] };
			const oauth = { ...restricted, tokenType: "oauth" as const, clientId: "test-source-app" };
			const login = await replay(oauth);
			expect(login).toMatchObject({
				run_id: failed.run_id,
				fix: { action: "raise_access", who: "you", url: expect.stringContaining("/agents/connected/test-source-app?grant=1&level=admin") },
			});
			const url = login.fix?.url;
			expect(login.next_action).toContain(url);
			const { runSdkScript } = await import("../../tools/sdk_run");
			const sdkReplay = (caller: ToolContext) => runSdkScript({
				title: "Read failed run recovery",
				script: `export default async (_, client) => client.operations.execute(${JSON.stringify({
					...args, idempotency_key: "workspace-source-failure",
				})})`,
			}, {} as Env, caller);
			const sdk = await sdkReplay(oauth);
			expect(sdk.error).toMatchObject({ fix: { action: "raise_access", who: "you", url } });
			expect(sdk.error?.message).toContain(url);
			expect(sdk.error?.message).toMatch(/repair/i);
			const pat = await replay({ ...restricted, tokenType: "pat" });
			expect(pat).toMatchObject({ fix: { action: "raise_access", who: "you" } });
			expect(pat).not.toHaveProperty("fix.url");
			expect(pat.next_action).toContain("mcp:admin");
			const sdkPat = await sdkReplay({ ...restricted, tokenType: "pat" });
			expect(sdkPat.error?.message).toContain("mcp:admin");
			expect(sdkPat.error?.message).toMatch(/repair/i);
			const unlinked = await replay({ ...oauth, clientId: null });
			expect(unlinked).toMatchObject({ fix: { action: "raise_access", who: "you" } });
			expect(unlinked).not.toHaveProperty("fix.url");
			expect((await sdkReplay({ ...oauth, clientId: null })).error?.message).toMatch(/repair/i);
			const limited = await replay({ ...oauth, adminTools: ["manage_agents"] });
			expect(limited).not.toHaveProperty("fix");
			expect(limited.next_action).toContain("manage_connections");
			await sql`UPDATE runs SET claimed_by = 'synthetic-device-worker' WHERE id = ${failed.run_id}`;
			expect((await replay(ctx)).next_action).not.toContain("getConnectorSource");
		} finally {
			await sql`DELETE FROM connector_versions WHERE id = ${owned.id}`;
		}
	});

	it("lets the agent finish a browser connector's action in Chrome only when it did not recognize the page", async () => {
		const sql = getTestDb();
		const execute = (value: string) =>
			manageOperations(
				{ action: "execute", connection_id: localConnectionId, operation_key: "echo", input: { value } },
				{} as Env,
				ctx,
			);
		await sql`UPDATE connector_definitions SET browser = NULL WHERE organization_id = ${orgId} AND key = ${LOCAL}`;
		const plain = await execute("page-unrecognized");
		await sql`UPDATE connector_definitions SET browser = ${sql.json({ origins: ["https://example.test"] })} WHERE organization_id = ${orgId} AND key = ${LOCAL}`;
		const browser = await execute("page-unrecognized");
		const other = await execute("nul-error");

		expect(browser).toMatchObject({
			status: "failed",
			error_message: "LinkedIn profile header was not found",
			failure_fingerprint: expect.stringMatching(/^[0-9a-f]{32}$/),
			output: { code: "page_unrecognized" },
			next_action: expect.stringContaining("this workspace's chrome connection"),
		});
		// The same refusal from a connector without a browser, and any other
		// failure of a browser connector, keep the agent off raw browser steps.
		expect(plain).toMatchObject({ status: "failed", next_action: expect.stringContaining("Do not substitute raw browser") });
		expect(other).toMatchObject({ status: "failed", next_action: expect.stringContaining("Do not substitute raw browser") });
	});

	it("strips NUL from upstream MCP tool output", async () => {
		const result = await manageOperations(
			{
				action: "execute",
				connection_id: mcpConnectionId,
				operation_key: "remote_echo",
				input: { value: "nul-output" },
			},
			{} as Env,
			ctx,
		);
		expect(result).toMatchObject({
			action: "execute",
			status: "completed",
			output: { content: [{ type: "text", text: "remoteecho" }] },
		});
		const [run] = await getTestDb()`
			SELECT action_output FROM runs
			WHERE id = ${(result as { run_id: number }).run_id}
		`;
		expect(run.action_output).toEqual({
			content: [{ type: "text", text: "remoteecho" }],
		});
	});

	it("strips NUL from successful HTTP operation output", async () => {
		const result = await manageOperations(
			{
				action: "execute",
				connection_id: httpConnectionId,
				operation_key: "create_item",
				input: { body: { value: "nul-success" } },
			},
			{} as Env,
			ctx,
		);
		expect(result).toMatchObject({
			action: "execute",
			status: "completed",
			output: { body: { nulkey: "valuewith-nul" } },
		});
		const [run] = await getTestDb()`
			SELECT action_output FROM runs
			WHERE id = ${(result as { run_id: number }).run_id}
		`;
		expect(run.action_output).toEqual({ body: { nulkey: "valuewith-nul" } });
	});

	it("preserves sanitized failed HTTP output in initial and replayed responses", async () => {
		const args = {
			action: "execute" as const,
			connection_id: httpConnectionId,
			operation_key: "create_item",
			input: { body: { value: "nul-failure" } },
			idempotency_key: "synthetic-failed-http-output",
		};
		const result = await manageOperations(args, {} as Env, ctx);
		expect(result).toMatchObject({
			action: "execute",
			status: "failed",
			error_message: "upstreamfailed",
			output: { body: "upstreamfailed" },
		});
		expect(await manageOperations(args, {} as Env, ctx)).toEqual(result);
		const [run] = await getTestDb()`
			SELECT action_output, error_message FROM runs
			WHERE id = ${(result as { run_id: number }).run_id}
		`;
		expect(run).toMatchObject({
			action_output: { body: "upstreamfailed" },
			error_message: "upstreamfailed",
		});
	});

	it.each([
		["OAuth", { methods: [{ type: "oauth", provider: "test" }] }],
		["missing methods", {}],
		["empty methods", { methods: [] }],
		["malformed OAuth", { methods: [{ type: "oauth" }] }],
		["unknown method", { methods: [{ type: "unknown" }] }],
	])("finalizes the run when HTTP credentials are missing (%s)", async (_label, authSchema) => {
		const sql = getTestDb();
		const [connection] = await sql<{ auth_profile_id: string }>`
			SELECT auth_profile_id FROM connections WHERE id = ${httpConnectionId}
		`;
		const [definition] = await sql<{ auth_schema: Record<string, unknown> }>`
			SELECT auth_schema FROM connector_definitions
			WHERE organization_id = ${orgId} AND key = ${HTTP}
		`;

		try {
			await sql`UPDATE connections SET auth_profile_id = NULL WHERE id = ${httpConnectionId}`;
			await sql`
				UPDATE connector_definitions SET auth_schema = ${sql.json(authSchema)}
				WHERE organization_id = ${orgId} AND key = ${HTTP}
			`;
			const fetchCallsBefore = vi.mocked(fetch).mock.calls.length;
			const result = await manageOperations(
				{
					action: "execute",
					connection_id: httpConnectionId,
					operation_key: "create_item",
					input: { body: { value: "missing-credentials" } },
				},
				{} as Env,
				ctx,
			);
			expect(result).toMatchObject({
				action: "execute",
				status: "failed",
				error_message: `MCP credentials are unavailable for connection ${httpConnectionId}`,
			});
			expect(
				vi.mocked(fetch).mock.calls.slice(fetchCallsBefore).filter(
					([url]) => String(url) === "https://api.example.test/items",
				),
			).toHaveLength(0);
			const [run] = await sql<{ status: string; completed_at: Date | null }>`
				SELECT status, completed_at FROM runs
				WHERE id = ${(result as { run_id: number }).run_id}
			`;
			expect(run.status).toBe("failed");
			expect(run.completed_at).not.toBeNull();
		} finally {
			await sql`
				UPDATE connector_definitions SET auth_schema = ${sql.json(definition.auth_schema)}
				WHERE organization_id = ${orgId} AND key = ${HTTP}
			`;
			await sql`
				UPDATE connections SET auth_profile_id = ${connection.auth_profile_id}
				WHERE id = ${httpConnectionId}
			`;
		}
	});

	it.each([false, true])("executes an HTTP operation declaring no auth (credentials attached: %s)", async (withCredentials) => {
		const sql = getTestDb();
		const [connection] = await sql<{ auth_profile_id: string }>`
			SELECT auth_profile_id FROM connections WHERE id = ${httpConnectionId}
		`;
		const [definition] = await sql<{ auth_schema: Record<string, unknown> }>`
			SELECT auth_schema FROM connector_definitions
			WHERE organization_id = ${orgId} AND key = ${HTTP}
		`;
		try {
			if (!withCredentials) {
				await sql`UPDATE connections SET auth_profile_id = NULL WHERE id = ${httpConnectionId}`;
			}
			await sql`
				UPDATE connector_definitions SET auth_schema = ${sql.json({ methods: [{ type: "none" }] })}
				WHERE organization_id = ${orgId} AND key = ${HTTP}
			`;
			const result = await manageOperations(
				{
					action: "execute",
					connection_id: httpConnectionId,
					operation_key: "create_item",
					input: {
						body: { value: "echo-authorization" },
						headers: { Authorization: "Bearer caller-supplied-token" },
					},
				},
				{} as Env,
				ctx,
			);
			expect(result).toMatchObject({
				action: "execute",
				status: "completed",
				output: {
					body: {
						authorization: withCredentials
							? `Bearer backend-test-token-${httpConnectionId}`
							: null,
					},
				},
			});
		} finally {
			await sql`
				UPDATE connector_definitions SET auth_schema = ${sql.json(definition.auth_schema)}
				WHERE organization_id = ${orgId} AND key = ${HTTP}
			`;
			await sql`
				UPDATE connections SET auth_profile_id = ${connection.auth_profile_id}
				WHERE id = ${httpConnectionId}
			`;
		}
	});

	it("propagates caller cancellation to an HTTP operation and finalizes the run", async () => {
		const controller = new AbortController();
		const pending = manageOperations(
			{
				action: "execute",
				connection_id: httpConnectionId,
				operation_key: "create_item",
				input: { body: { value: "wait-for-abort" } },
			},
			{} as Env,
			{ ...ctx, abortSignal: controller.signal },
		);
		setTimeout(() => controller.abort(new Error("cancelled by test")), 10);

		const result = await pending;
		expect(result).toMatchObject({
			action: "execute",
			status: "failed",
			error_message: "cancelled by test",
		});
		const [run] = await getTestDb()<{
			status: string;
			completed_at: Date | null;
		}>`
			SELECT status, completed_at FROM runs
			WHERE id = ${(result as { run_id: number }).run_id}
		`;
		expect(run.status).toBe("failed");
		expect(run.completed_at).not.toBeNull();
	});

	it("times out a stalled HTTP operation and finalizes the run", async () => {
		const previousTimeout = process.env.HTTP_OPERATION_FETCH_TIMEOUT_MS;
		process.env.HTTP_OPERATION_FETCH_TIMEOUT_MS = "10";
		try {
			const result = await manageOperations(
				{
					action: "execute",
					connection_id: httpConnectionId,
					operation_key: "create_item",
					input: { body: { value: "wait-for-timeout" } },
				},
				{} as Env,
				ctx,
			);
			expect(result).toMatchObject({
				action: "execute",
				status: "failed",
				error_message: "HTTP operation timed out after 10ms",
			});
			expect((result as { error_code?: string }).error_code).toBe("UPSTREAM_TIMEOUT");
			const [run] = await getTestDb()<{
				status: string;
				completed_at: Date | null;
			}>`
				SELECT status, completed_at FROM runs
				WHERE id = ${(result as { run_id: number }).run_id}
			`;
			expect(run.status).toBe("failed");
			expect(run.completed_at).not.toBeNull();
		} finally {
			if (previousTimeout === undefined) {
				delete process.env.HTTP_OPERATION_FETCH_TIMEOUT_MS;
			} else {
				process.env.HTTP_OPERATION_FETCH_TIMEOUT_MS = previousTimeout;
			}
		}
	});
});

describe("operations.execute standard_webhook delivery", () => {
	// Synthetic: 32 bytes, base64-encoded behind the Standard Webhooks prefix.
	const SIGNING_KEY = Buffer.from("synthetic-standard-webhook-key!!");
	const SECRET = `whsec_${SIGNING_KEY.toString("base64")}`;
	const RECEIVER_HOST = "hooks.example.test";
	const RECEIVER_BODY = "receiver-response-body-is-never-stored";
	let orgId: string;
	let ownerId: string;
	let whCtx: ToolContext;
	let receiverPort: number;
	let closeReceiver: () => Promise<void>;
	let restoreEgress: () => void;
	let destinationSeq = 0;
	const received: Array<{ path: string; headers: IncomingHttpHeaders; body: string }> = [];
	const replies: number[] = [];
	let readLogs: () => string;

	beforeAll(async () => {
		const seeded = await seedOwnerContext({ orgName: "Standard Webhook Org" });
		orgId = seeded.org.id;
		ownerId = seeded.user.id;
		whCtx = { ...seeded.ctx, baseUrl: "https://gateway.test/lobu" } as ToolContext;
		const server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => chunks.push(chunk));
			req.on("end", () => {
				received.push({ path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
				res.statusCode = replies.shift() ?? 200;
				res.end(RECEIVER_BODY);
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		receiverPort = (server.address() as AddressInfo).port;
		closeReceiver = () => new Promise((resolve) => server.close(() => resolve()));
		// The guarded transport refuses loopback, so the public test host is
		// forwarded to the local receiver; every other URL takes the real guard.
		const guarded = egress.fetchCredentialedPublicUrl;
		const spy = vi.spyOn(egress, "fetchCredentialedPublicUrl").mockImplementation(async (input, init) => {
			const url = new URL(String(input));
			if (url.hostname !== RECEIVER_HOST) return guarded(input, init);
			return fetch(`http://127.0.0.1:${receiverPort}${url.pathname}`, init);
		});
		const stdout = vi.spyOn(process.stdout, "write");
		const stderr = vi.spyOn(process.stderr, "write");
		readLogs = () => [...stdout.mock.calls, ...stderr.mock.calls].map(([chunk]) => String(chunk)).join("");
		restoreEgress = () => {
			spy.mockRestore();
			stdout.mockRestore();
			stderr.mockRestore();
		};
	});

	afterAll(async () => {
		restoreEgress();
		await closeReceiver();
	});

	async function createDestination(url = `https://${RECEIVER_HOST}/hooks/${destinationSeq + 1}`): Promise<number> {
		destinationSeq += 1;
		const profile = await manageAuthProfiles({
			action: "create_auth_profile", connector_key: "outbound-webhook", profile_kind: "env",
			display_name: `Destination ${destinationSeq}`, slug: `destination-${destinationSeq}`,
			credentials: { url, signing_secret: SECRET },
		}, {} as Env, whCtx);
		if (!("auth_profile" in profile)) throw new Error(JSON.stringify(profile));
		const created = await manageConnections({
			action: "create", connector_key: "outbound-webhook",
			auth_profile_slug: profile.auth_profile.slug, display_name: `Destination ${destinationSeq}`,
		}, {} as Env, whCtx);
		if (!("connection" in created)) throw new Error(JSON.stringify(created));
		return Number((created.connection as { id: number }).id);
	}

	function deliver(connectionId: number, eventId: number, idempotencyKey?: string) {
		return manageOperations({
			action: "execute", connection_id: connectionId, operation_key: "deliver",
			input: { event_id: eventId, name: "relationship.linked" },
			...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
		}, {} as Env, whCtx) as Promise<{ status: string; run_id: number; error?: string }>;
	}

	/** Work the run's attempt tasks the way the scheduler does, ignoring their delay. */
	async function drainAttempts(runId: number, between?: (attempt: number) => Promise<void>): Promise<number> {
		const sql = getTestDb();
		for (let worked = 0; worked < 20; worked++) {
			const [task] = await sql<{ id: number; action_input: { payload: StandardWebhookDeliveryTaskPayload } }>`
				SELECT id, action_input FROM runs
				WHERE run_type = 'task' AND action_key = ${STANDARD_WEBHOOK_DELIVERY_TASK} AND status = 'pending'
					AND (action_input->'payload'->>'runId')::bigint = ${runId}
				ORDER BY id LIMIT 1
			`;
			if (!task) return worked;
			await sql`UPDATE runs SET status = 'completed', completed_at = now() WHERE id = ${task.id}`;
			if (worked > 0) await between?.(task.action_input.payload.attempt);
			await runStandardWebhookDeliveryAttempt(task.action_input.payload);
		}
		throw new Error("Delivery kept scheduling attempts");
	}

	async function runRow(runId: number) {
		const [run] = await getTestDb()<{
			status: string;
			action_output: Record<string, unknown> | null;
			error_code: string | null;
		}>`SELECT status, action_output, run_metadata->>'error_code' AS error_code FROM runs WHERE id = ${runId}`;
		return run;
	}

	function standardWebhookSignature(key: Buffer, headers: IncomingHttpHeaders, body: string): string {
		return `v1,${createHmac("sha256", key).update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`).digest("base64")}`;
	}

	it("signs every attempt, keeps one webhook-id and body across 503, 503, 200, and replays a repeated key", async () => {
		const connectionId = await createDestination();
		received.length = 0;
		replies.length = 0;
		replies.push(503, 503, 200);
		const queued = await deliver(connectionId, 4242, "zap:1:4242");
		expect(queued).toMatchObject({ status: "in_progress", run_id: expect.any(Number) });
		// Non-terminal until the delivery ends, and parked for the gateway only.
		expect(await runRow(queued.run_id)).toMatchObject({ status: "pending", action_output: null });

		expect(await drainAttempts(queued.run_id)).toBe(3);
		expect(received).toHaveLength(3);
		const [first] = received;
		const body = JSON.parse(first.body);
		expect(body).toEqual({
			eventId: first.headers["webhook-id"], name: "relationship.linked",
			timestamp: expect.any(String), data: { event_id: 4242 },
		});
		for (const request of received) {
			expect(request.path).toBe(`/hooks/${destinationSeq}`);
			expect(request.headers["content-type"]).toBe("application/json");
			expect(request.headers["webhook-id"]).toBe(first.headers["webhook-id"]);
			expect(request.body).toBe(first.body);
			expect(Number(request.headers["webhook-timestamp"])).toBeGreaterThan(Date.now() / 1000 - 300);
			// A Standard Webhooks verifier accepts it under this secret only.
			expect(request.headers["webhook-signature"]).toBe(standardWebhookSignature(SIGNING_KEY, request.headers, request.body));
			expect(request.headers["webhook-signature"]).not.toBe(
				standardWebhookSignature(Buffer.from("another-synthetic-signing-key!!!"), request.headers, request.body));
		}
		expect(await runRow(queued.run_id)).toEqual({
			status: "completed",
			action_output: { webhook_id: first.headers["webhook-id"], attempts: 3, last_status: 200, outcome: "received" },
			error_code: null,
		});
		const fetched = await manageOperations({ action: "get_run", run_id: queued.run_id }, {} as Env, whCtx);
		expect(fetched).toMatchObject({ run: { status: "completed", output: { outcome: "received", attempts: 3 } } });

		// The same idempotency key is the same delivery: no second run, no POST.
		const replay = await deliver(connectionId, 4242, "zap:1:4242");
		expect(replay).toMatchObject({ status: "completed", run_id: queued.run_id });
		expect(await drainAttempts(queued.run_id)).toBe(0);
		expect(received).toHaveLength(3);
	});

	it("retries 429 and 5xx, then ends exhausted after eight attempts", async () => {
		const connectionId = await createDestination();
		received.length = 0;
		replies.length = 0;
		replies.push(429, 500, 502, 503, 504, 500, 500, 500);
		const queued = await deliver(connectionId, 7);
		expect(await drainAttempts(queued.run_id)).toBe(8);
		expect(received).toHaveLength(8);
		expect(new Set(received.map((request) => request.headers["webhook-id"])).size).toBe(1);
		expect(await runRow(queued.run_id)).toMatchObject({
			status: "failed",
			action_output: { attempts: 8, last_status: 500, outcome: "exhausted", code: "delivery_exhausted" },
			error_code: "UPSTREAM_UNAVAILABLE",
		});
	});

	it("ends a delivery on 410 as revoked for good, and refuses later deliveries to that destination", async () => {
		const connectionId = await createDestination();
		received.length = 0;
		replies.length = 0;
		replies.push(503, 410);
		const queued = await deliver(connectionId, 8);
		expect(await drainAttempts(queued.run_id)).toBe(2);
		expect(await runRow(queued.run_id)).toMatchObject({
			status: "failed",
			action_output: { attempts: 2, last_status: 410, outcome: "revoked", code: "destination_revoked" },
			error_code: "PRECONDITION_FAILED",
		});
		const [connection] = await getTestDb()`SELECT status FROM connections WHERE id = ${connectionId}`;
		expect(connection.status).toBe("revoked");
		const later = await deliver(connectionId, 9);
		expect(later).toMatchObject({ error: "Connection is revoked, must be active" });
		expect(received).toHaveLength(2);
	});

	it("ends any other 4xx as rejected after one attempt", async () => {
		const connectionId = await createDestination();
		received.length = 0;
		replies.length = 0;
		replies.push(413);
		const queued = await deliver(connectionId, 10);
		expect(await drainAttempts(queued.run_id)).toBe(1);
		expect(await runRow(queued.run_id)).toMatchObject({
			status: "failed",
			action_output: { attempts: 1, last_status: 413, outcome: "rejected", code: "destination_rejected" },
			error_code: "ACTION_FAILED",
		});
	});

	it("queues a delivery only once an Ask rule's approval lands, then delivers it", async () => {
		const connectionId = await createDestination();
		received.length = 0;
		replies.length = 0;
		await upsertEntityApprovalPolicy(orgId, {
			resourceClass: "connector_action", connectionId, effects: { execute: "approval" },
		});
		const queued = await deliver(connectionId, 13);
		expect(queued).toMatchObject({ status: "pending_approval" });
		expect(await drainAttempts(queued.run_id)).toBe(0);
		expect(received).toHaveLength(0);

		const approved = await manageOperations({ action: "approve", run_id: queued.run_id }, {} as Env, whCtx);
		expect(approved).toMatchObject({ run_id: queued.run_id, message: "Operation approved and queued, waiting for execution." });
		expect(await runRow(queued.run_id)).toMatchObject({ status: "pending", action_output: null });
		expect(await drainAttempts(queued.run_id)).toBe(1);
		expect(received).toHaveLength(1);
		expect(await runRow(queued.run_id)).toMatchObject({
			status: "completed",
			action_output: { attempts: 1, last_status: 200, outcome: "received" },
		});
	});

	it("blocks a private destination in the guarded transport before any connection opens", async () => {
		const connectionId = await createDestination(`https://127.0.0.1:${receiverPort}/private`);
		received.length = 0;
		replies.length = 0;
		const queued = await deliver(connectionId, 11);
		expect(await drainAttempts(queued.run_id)).toBe(1);
		expect(received).toHaveLength(0);
		expect(await runRow(queued.run_id)).toMatchObject({
			status: "failed",
			action_output: { attempts: 0, last_status: null, outcome: "rejected", code: "egress_blocked" },
			error_code: "PRECONDITION_FAILED",
		});
	});

	it("refuses a delivery on a device-pinned connection, so no worker sees its destination", async () => {
		const connectionId = await createDestination();
		const sql = getTestDb();
		const [device] = await sql`
			INSERT INTO device_workers (user_id, worker_id, platform, capabilities, label, organization_id, last_seen_at)
			VALUES (${ownerId}, 'standard-webhook-pinned-mac', 'macos', ${sql.json(["computer_use"])}, 'Pinned Mac', ${orgId}, NOW())
			RETURNING id
		`;
		await sql`UPDATE connections SET device_worker_id = ${device.id}::uuid WHERE id = ${connectionId}`;
		await expect(deliver(connectionId, 14)).rejects.toThrow("The gateway sends this delivery. Clear the connection's device pin to deliver.");
		const runs = await sql`SELECT id FROM runs WHERE connection_id = ${connectionId}`;
		expect(runs).toHaveLength(0);
	});

	it.each(["policy block", "url change", "connection delete"] as const)(
		"stops a delivery as revoked when its access ends between attempts (%s)",
		async (revocation) => {
			const connectionId = await createDestination();
			received.length = 0;
			replies.length = 0;
			replies.push(503, 200);
			const queued = await deliver(connectionId, 12);
			const sql = getTestDb();
			expect(await drainAttempts(queued.run_id, async () => {
				if (revocation === "policy block") {
					await upsertEntityApprovalPolicy(orgId, {
						resourceClass: "connector_action", connectionId, effects: { execute: "deny" },
					});
				} else if (revocation === "url change") {
					const [row] = await sql`SELECT ap.slug FROM auth_profiles ap JOIN connections c ON c.auth_profile_id = ap.id WHERE c.id = ${connectionId}`;
					const updated = await manageAuthProfiles({
						action: "update_auth_profile", auth_profile_slug: row.slug,
						credentials: { url: `https://${RECEIVER_HOST}/moved`, signing_secret: SECRET },
					}, {} as Env, whCtx);
					expect(updated).not.toHaveProperty("error");
				} else {
					const deleted = await manageConnections({ action: "delete", connection_id: connectionId }, {} as Env, whCtx);
					expect(deleted).toMatchObject({ deleted: true });
				}
			})).toBe(2);
			expect(received).toHaveLength(1);
			// Deleting the connection cancels its active runs in the same commit,
			// so the parked delivery is never claimed again; otherwise the
			// recheck before the next attempt ends it.
			expect(await runRow(queued.run_id)).toMatchObject(revocation === "connection delete"
				? { status: "cancelled", action_output: null }
				: {
						status: "failed",
						action_output: { attempts: 1, last_status: 503, outcome: "revoked", code: "destination_revoked" },
						error_code: "PRECONDITION_FAILED",
					});
		},
	);

	it("keeps the destination url and signing secret out of run output, events, task payloads and logs", async () => {
		const sql = getTestDb();
		const rows = await sql<{ text: string }>`
			SELECT row_to_json(r)::text AS text FROM runs r WHERE r.organization_id = ${orgId}
			UNION ALL
			SELECT row_to_json(e)::text FROM events e WHERE e.organization_id = ${orgId}
		`;
		expect(rows.length).toBeGreaterThan(0);
		const persisted = rows.map((row) => row.text).join("\n");
		const logs = readLogs();
		for (const forbidden of [SECRET, SIGNING_KEY.toString("base64"), RECEIVER_HOST, RECEIVER_BODY]) {
			expect(persisted).not.toContain(forbidden);
			expect(logs).not.toContain(forbidden);
		}
	});
});
