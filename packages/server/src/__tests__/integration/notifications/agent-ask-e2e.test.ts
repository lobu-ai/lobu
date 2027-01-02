/**
 * notify + input_schema — an agent asks a human a question in their inbox.
 *
 * The whole point is that an ask reuses the approval rail rather than inventing
 * one, so this walks the rail end to end and asserts the things that were
 * silently broken before:
 *   - a bare `{}` schema is a DECISION: the feed marks it inline, so the inbox
 *     renders two buttons (previously gated on an allowlist of two entity-change
 *     action keys, so an ask could never qualify);
 *   - a field-shaped schema is NOT inline: it must route to a form, because two
 *     buttons would discard what the human typed;
 *   - approving with `input` records THAT INPUT as the answer —
 *     `BuilderApprovalHandler.apply()` had no parameter for it, so the human's
 *     values were dropped while approve reported success;
 *   - an agent cannot answer its own question.
 */

import { beforeAll, describe, expect, it, vi } from "vitest";
import { pgTextArray } from "../../../db/client";
import {
	compileReactionScript,
	executeReaction,
} from "../../../automations/reaction-executor";
import type { Env } from "../../../index";
import { createAutomationRun } from "../../../runs/queue-service";
import { buildClientSDK } from "../../../sandbox/client-sdk";
import { sweepCompletedRuns } from "../../../gateway/infrastructure/queue/runs-queue";
import {
	expireApprovalDeadlines,
	expirePendingApprovals,
} from "../../../scheduled/expire-pending-approvals";
import { WORKSPACE_EVENT_ACTIVATION_TASK } from "../../../scheduled/task-definitions";
import { getNextNumericId } from "../../../tools/admin/helpers/db-helpers";
import type { AuthContext } from "../../../tools/execute";
import { executeTool } from "../../../tools/execute";
import { getPastReactionsSummary } from "../../../utils/automation-reactions";
import { initWorkspaceProvider } from "../../../workspace";
import { getTestDb } from "../../setup/test-db";
import {
	addUserToOrganization,
	createTestAgent,
	createTestOrganization,
	createTestUser,
} from "../../setup/test-fixtures";
import { TestApiClient } from "../../setup/test-mcp-client";

const TEST_ENV: Env = {
	ENVIRONMENT: "test",
	DATABASE_URL: process.env.DATABASE_URL,
	JWT_SECRET: "test-jwt-secret-for-testing-only",
	BETTER_AUTH_SECRET: "test-auth-secret-for-testing-only",
	MAX_CONSECUTIVE_FAILURES: "3",
	RATE_LIMIT_ENABLED: "false",
};

type SendResult = {
	notified_count: number;
	event_id: number | null;
	url: string | null;
	run_id?: number;
	expires_at?: string | null;
	on_expire?: string | null;
};

type ActivityResult = {
	items: Array<{
		title: string;
		status: string | null;
		run_id?: number;
		interaction_type?: string;
		interaction_status?: string;
		interaction_inline?: boolean;
		interaction_choice_field?: string;
		interaction_choices?: Array<{ value: string; label: string }>;
		interaction_expires_at?: string;
		interaction_on_expire?: string;
	}>;
};

describe("notify input_schema — agent asks a human", () => {
	let orgId: string;
	let humanCtx: AuthContext;
	let agentCtx: AuthContext;
	let automationCtx: AuthContext;
	let automationId: number;
	let sourceRunId: number;

	const baseCtx = (
		userId: string,
		boundAgentId: string | null,
	): AuthContext => ({
		organizationId: orgId,
		tokenOrganizationId: orgId,
		userId,
		memberRole: "owner",
		agentId: boundAgentId,
		requestedAgentId: boundAgentId,
		isAuthenticated: true,
		clientId: null,
		scopes: ["mcp:read", "mcp:write", "mcp:admin"],
		tokenType: "oauth",
		requestUrl: `http://localhost/api/${orgId}`,
		baseUrl: "",
		scopedToOrg: true,
		allowCrossOrg: false,
	});

	beforeAll(async () => {
		// No cleanupTestDatabase: every assertion is scoped to this run's fresh
		// org id, and the full-table wipe alone exceeds the 60s hook budget. Allocate
		// the Automation id with the same transaction-safe MAX(id)+1 path as the
		// production create handler because earlier suites may leave the legacy
		// automations_id_seq behind the table.
		await initWorkspaceProvider();
		const org = await createTestOrganization({ name: "agent ask e2e" });
		orgId = org.id;
		const owner = await createTestUser({ email: "ask-owner@test.com" });
		await addUserToOrganization(owner.id, org.id, "owner");
		await createTestAgent({ organizationId: org.id, ownerUserId: owner.id, agentId: "asking-agent" });
		humanCtx = baseCtx(owner.id, null);
		agentCtx = baseCtx(owner.id, "asking-agent");
		const sql = getTestDb();
		const [automation] = await sql.begin(async (tx) => {
			const id = await getNextNumericId(tx, "automations");
			return tx`
				INSERT INTO automations (
					id, automation_group_id, organization_id, managed_agent_id, created_by, name, slug
				) VALUES (
					${id}, ${id}, ${org.id}, 'asking-agent', ${owner.id},
					'Ask provenance automation', 'ask-provenance-automation'
				)
				RETURNING id
			`;
		});
		automationId = Number(automation.id);
		const sourceRun = await createAutomationRun(
			{
				organizationId: org.id,
				automationId,
				agentId: "asking-agent",
				windowStart: "2026-08-10T00:00:00.000Z",
				windowEnd: "2026-08-10T01:00:00.000Z",
				dispatchSource: "manual",
			},
			sql,
		);
		sourceRunId = sourceRun.runId;
		automationCtx = {
			...baseCtx(owner.id, null),
			actingAutomationId: automationId,
			actingRunId: sourceRunId,
		};
	});

	async function send(args: Record<string, unknown>): Promise<SendResult> {
		return (await executeTool(
			"notify",
			{ action: "send", ...args },
			TEST_ENV,
			agentCtx,
		)) as SendResult;
	}

	async function activity(): Promise<ActivityResult> {
		return (await executeTool(
			"manage_operations",
			{
				action: "list_activity",
				limit: 20,
				kinds: ["notification"],
				include_runs: false,
			},
			TEST_ENV,
			humanCtx,
		)) as ActivityResult;
	}

	it("a bare {} schema is a decision the inbox can settle inline", async () => {
		const sent = await send({
			title: "Ship the pricing change?",
			body: "Revenue +4%, 12 grandfathered accounts.",
			input_schema: {},
		});
		expect(sent.run_id).toBeGreaterThan(0);
		expect(sent.event_id).toBeGreaterThan(0);

		const sql = getTestDb();
		// The notification POINTS at an interaction event; it does not carry the
		// interaction itself. That indirection is what every existing surface
		// already resolves.
		const [notification] = await sql`
			SELECT metadata FROM events WHERE id = ${Number(sent.event_id)}
		`;
		const metadata = notification.metadata as Record<string, string>;
		expect(metadata.notification_type).toBe("action_approval_needed");
		expect(metadata.resource_type).toBe("event");

		const [interaction] = await sql`
			SELECT interaction_type, interaction_status, interaction_input_schema, run_id,
			       metadata AS interaction_metadata
			FROM events WHERE id = ${Number(metadata.resource_id)}
		`;
		expect(interaction.interaction_type).toBe("approval");
		expect(interaction.interaction_status).toBe("pending");
		expect(Number(interaction.run_id)).toBe(sent.run_id);
		expect(interaction.interaction_metadata).toMatchObject({
			approval_context: {
				kind: "question",
				impact: { level: "normal" },
			},
		});

		const card = (await activity()).items.find((i) => i.run_id === sent.run_id);
		expect(card?.status).toBe("action_approval_needed");
		expect(card?.interaction_type).toBe("approval");
		expect(card?.interaction_status).toBe("pending");
		// The assertion that makes the buttons appear.
		expect(card?.interaction_inline).toBe(true);
	});

	it("a single enum field becomes named buttons, not approve/reject", async () => {
		const sent = await send({
			title: "The Acme renewal is at risk — how do we play it?",
			input_schema: {
				$schema: "http://json-schema.org/draft-07/schema#",
				type: "object",
				properties: {
					play: { enum: ["Discount 15%", "Exec sponsor call", "Let it churn"] },
				},
				required: ["play"],
			},
		});
		const card = (await activity()).items.find((i) => i.run_id === sent.run_id);
		expect(card?.interaction_inline).toBe(true);
		// The field travels with the options so a caller can answer without
		// re-reading the schema. Approve/Reject cannot express this question, and
		// a bare approve would leave the required field empty.
		expect(card?.interaction_choice_field).toBe("play");
		expect(card?.interaction_choices?.map((c) => c.label)).toEqual([
			"Discount 15%",
			"Exec sponsor call",
			"Let it churn",
		]);
	});

	it("routes a numeric enum to the form so its JSON type is preserved", async () => {
		const sent = await send({
			title: "How many rollout waves?",
			input_schema: {
				type: "object",
				properties: { waves: { type: "integer", enum: [2, 3] } },
				required: ["waves"],
			},
		});
		const card = (await activity()).items.find((i) => i.run_id === sent.run_id);

		// Inline choices are strings in the Activity contract. Turning `2` into
		// `"2"` would make the complete schema validator refuse every click, so a
		// typed numeric enum must use the form instead.
		expect(card?.interaction_inline).toBeFalsy();
		expect(card?.interaction_choices).toBeUndefined();

		const approved = (await executeTool(
			"manage_operations",
			{ action: "approve", run_id: sent.run_id, input: { waves: 2 } },
			TEST_ENV,
			humanCtx,
		)) as { approved?: boolean };
		expect(approved.approved).toBe(true);
	});

	it("preserves typed values for array enum choices", async () => {
		const sent = await send({
			title: "Which rollout waves should run?",
			input_schema: {
				type: "object",
				properties: {
					waves: {
						type: "array",
						items: { type: "integer", enum: [2, 3] },
					},
				},
				required: ["waves"],
			},
		});

		// DynamicConnectorForm renders item enums as a multi-select and submits
		// the original enum values, rather than comma-separated strings.
		const approved = (await executeTool(
			"manage_operations",
			{ action: "approve", run_id: sent.run_id, input: { waves: [2] } },
			TEST_ENV,
			humanCtx,
		)) as { approved?: boolean };
		expect(approved.approved).toBe(true);
	});

	it("keeps string arrays answerable", async () => {
		const sent = await send({
			title: "Which release tags should run?",
			input_schema: {
				type: "object",
				properties: {
					tags: {
						type: "array",
						items: { type: "string" },
					},
				},
				required: ["tags"],
			},
		});
		const approved = (await executeTool(
			"manage_operations",
			{
				action: "approve",
				run_id: sent.run_id,
				input: { tags: ["beta"] },
			},
			TEST_ENV,
			humanCtx,
		)) as { approved?: boolean };
		expect(approved.approved).toBe(true);
	});

	it("allows a field literally named pattern without treating it as a regex", async () => {
		const sent = await send({
			title: "What naming pattern should we use?",
			input_schema: {
				type: "object",
				properties: { pattern: { type: "string" } },
				required: ["pattern"],
			},
		});
		const approved = (await executeTool(
			"manage_operations",
			{
				action: "approve",
				run_id: sent.run_id,
				input: { pattern: "release-{date}" },
			},
			TEST_ENV,
			humanCtx,
		)) as { approved?: boolean };
		expect(approved.approved).toBe(true);
	});

	it("a lone OPTIONAL enum routes to the form — buttons cannot say 'no answer'", async () => {
		const sent = await send({
			title: "Optional: preferred demo slot?",
			input_schema: {
				type: "object",
				properties: { slot: { enum: ["Monday", "Tuesday"] } },
			},
		});
		const card = (await activity()).items.find((i) => i.run_id === sent.run_id);
		// One-click buttons can only SET the field; an optional field also needs
		// "answered nothing", which only the form can express.
		expect(card?.interaction_inline).toBeFalsy();
		expect(card?.interaction_choices).toBeUndefined();
	});

	it("an idempotent retry returns the SAME run, not a fresh orphan", async () => {
		const args = {
			title: "Approve the Q3 budget?",
			input_schema: {},
			idempotency_key: "ask-retry-e2e",
		};
		const first = await send(args);
		expect(first.run_id).toBeGreaterThan(0);

		// Queue-then-dedupe would strand a second pending run the agent polls
		// forever while the human answers the first — the retry must resolve
		// BEFORE the ask rail queues anything.
		const retry = await send(args);
		expect(retry.notified_count).toBe(0);
		expect(retry.event_id).toBe(first.event_id);
		expect(retry.run_id).toBe(first.run_id);

		const sql = getTestDb();
		const runs = await sql`
			SELECT id FROM runs
			WHERE organization_id = ${orgId}
				AND action_key = 'agent_ask'
				AND action_input->>'question' = ${args.title}
		`;
		expect(runs.length).toBe(1);
	});

	it("a field-shaped schema is NOT inline — it needs a form", async () => {
		const sent = await send({
			title: "How should we price the enterprise tier?",
			input_schema: {
				type: "object",
				properties: { price: { type: "number" } },
				required: ["price"],
			},
		});
		const card = (await activity()).items.find((i) => i.run_id === sent.run_id);
		expect(card?.interaction_status).toBe("pending");
		// Two buttons here would silently discard the number the human typed.
		expect(card?.interaction_inline).toBeFalsy();
	});

	describe("an ask whose every field has a default", () => {
		const defaultedSchema = {
			type: "object",
			properties: {
				channel: { enum: ["email", "sms"], default: "email" },
				send_at: { type: "string", default: "09:00" },
			},
			required: ["channel"],
		};

		it("is decidable in one click, and approving it blank records the defaults", async () => {
			const client = buildClientSDK(agentCtx, TEST_ENV);
			const sent = await send({
				title: "Send the weekly digest as drafted?",
				input_schema: defaultedSchema,
			});
			const card = (await activity()).items.find((i) => i.run_id === sent.run_id);
			// Approve/Reject, not named choices: two fields, both pre-answered.
			expect(card?.interaction_inline).toBe(true);
			expect(card?.interaction_choices).toBeUndefined();

			// What the inbox's Approve and "Approve all" send: no input at all. The
			// required `channel` is answered by its default instead of refused.
			const approved = (await executeTool(
				"manage_operations",
				{ action: "approve", run_id: sent.run_id },
				TEST_ENV,
				humanCtx,
			)) as { approved?: boolean; error?: string };
			expect(approved.error).toBeUndefined();
			expect(approved.approved).toBe(true);

			const completed = (await client.operations.getRun(Number(sent.run_id))) as {
				run: Record<string, unknown>;
			};
			expect(completed.run.output).toEqual({
				answer: { channel: "email", send_at: "09:00" },
			});
		});

		it("keeps a provided value over its default", async () => {
			const sent = await send({
				title: "Send the weekly digest by SMS instead?",
				input_schema: defaultedSchema,
			});
			const approved = (await executeTool(
				"manage_operations",
				{ action: "approve", run_id: sent.run_id, input: { channel: "sms" } },
				TEST_ENV,
				humanCtx,
			)) as { approved?: boolean };
			expect(approved.approved).toBe(true);

			const [run] = await getTestDb()`
				SELECT action_output FROM runs WHERE id = ${sent.run_id}
			`;
			expect(run.action_output).toEqual({
				answer: { channel: "sms", send_at: "09:00" },
			});
		});

		it("one field without a default still needs the form", async () => {
			const sent = await send({
				title: "Send the weekly digest, and to whom?",
				input_schema: {
					...defaultedSchema,
					properties: {
						...defaultedSchema.properties,
						recipient: { type: "string" },
					},
				},
			});
			const card = (await activity()).items.find((i) => i.run_id === sent.run_id);
			expect(card?.interaction_inline).toBeFalsy();
		});
	});

	it("approving with input records THAT input as the answer", async () => {
		const sent = await send({
			title: "Which plan should we grandfather?",
			input_schema: {
				type: "object",
				properties: { plan: { type: "string" } },
				required: ["plan"],
			},
		});

		const approved = (await executeTool(
			"manage_operations",
			{
				action: "approve",
				run_id: sent.run_id,
				input: { plan: "legacy-pro" },
			},
			TEST_ENV,
			humanCtx,
		)) as { approved?: boolean };
		expect(approved.approved).toBe(true);

		const sql = getTestDb();
		const [run] = await sql`
			SELECT approval_status, status, action_output
			FROM runs WHERE id = ${sent.run_id}
		`;
		expect(run.approval_status).toBe("approved");
		expect(run.status).toBe("completed");
		// Drop the `input` argument from handler.apply() and this is `{}` while
		// everything above still passes — which is exactly how the bug hid.
		expect(run.action_output).toEqual({ answer: { plan: "legacy-pro" } });
	});

	it("completes the ClientSDK send → answer → getRun lifecycle", async () => {
		const client = buildClientSDK(agentCtx, TEST_ENV);
		const sent = await client.notifications.send({
			title: "Which release lane should the SDK use?",
			input_schema: {
				type: "object",
				properties: { lane: { enum: ["stable", "canary"] } },
				required: ["lane"],
			},
		});
		expect(sent.event_id).toBeGreaterThan(0);
		expect(sent.run_id).toBeGreaterThan(0);

		const pending = (await client.operations.getRun(Number(sent.run_id))) as {
			run: Record<string, unknown>;
		};
		expect(pending.run.status).toBe("pending");

		const approved = (await executeTool(
			"manage_operations",
			{
				action: "approve",
				run_id: sent.run_id,
				input: { lane: "stable" },
			},
			TEST_ENV,
			humanCtx,
		)) as { approved?: boolean };
		expect(approved.approved).toBe(true);

		const completed = (await client.operations.getRun(Number(sent.run_id))) as {
			run: Record<string, unknown>;
		};
		expect(completed.run.status).toBe("completed");
		expect(completed.run.output).toEqual({ answer: { lane: "stable" } });
	});

	it("can reduce 2-of-3 by polling separate ask runs, but a vote does not wake the reducer", async () => {
		const sql = getTestDb();
		const reducerAgent = await createTestAgent({
			organizationId: orgId,
			ownerUserId: String(humanCtx.userId),
			agentId: `quorum-reducer-${Date.now()}`,
		});
		const api = await TestApiClient.for({
			organizationId: orgId,
			userId: String(humanCtx.userId),
			memberRole: "owner",
		});
		const proofSlug = `quorum-proof-${Date.now()}`;
		await api.entity_schema.createType({
			slug: proofSlug,
			name: "Quorum proof",
			metadata_schema: { type: "object", properties: {} },
			event_kinds: {
				operation: { description: "An approval interaction changed state" },
			},
		});
		await api.automations.create({
			slug: `quorum-reducer-${Date.now()}`,
			prompt: "Recompute the approval quorum.",
			triggers: [
				{
					kind: "event",
					source: "workspace",
					event_types: ["operation"],
					execution: "window",
					active_run: "queue",
				},
			],
			managed_agent_id: reducerAgent.agentId,
		});

		const tasksBefore = await sql`
			SELECT id FROM runs
			WHERE organization_id = ${orgId}
			  AND run_type = 'task'
			  AND action_key = ${WORKSPACE_EVENT_ACTIVATION_TASK}
		`;
		const asks = (await Promise.all(
			["Ada", "Grace", "Linus"].map((reviewer) =>
				executeTool(
					"notify",
					{
						action: "send",
						title: `${reviewer}: approve the production rollout?`,
						input_schema: {
							type: "object",
							properties: { vote: { enum: ["approve", "reject"] } },
							required: ["vote"],
						},
						automation_source: {
							automation_id: automationId,
							run_id: sourceRunId,
						},
					},
					TEST_ENV,
					automationCtx,
				),
			),
		)) as SendResult[];

		for (const ask of asks.slice(0, 2)) {
			await executeTool(
				"manage_operations",
				{
					action: "approve",
					run_id: ask.run_id,
					input: { vote: "approve" },
				},
				TEST_ENV,
				humanCtx,
			);
		}

		const client = buildClientSDK(automationCtx, TEST_ENV);
		const runs = (await Promise.all(
			asks.map((ask) => client.operations.getRun(Number(ask.run_id))),
		)) as Array<{
			run: { status: string; output?: { answer?: { vote?: string } } };
		}>;
		const state = {
			approved: runs.filter(({ run }) => run.output?.answer?.vote === "approve")
				.length,
			pending: runs.filter(({ run }) => run.status === "pending").length,
			required: 2,
		};
		expect({ ...state, reached: state.approved >= state.required }).toEqual({
			approved: 2,
			pending: 1,
			required: 2,
			reached: true,
		});

		const tasksAfter = await sql`
			SELECT id FROM runs
			WHERE organization_id = ${orgId}
			  AND run_type = 'task'
			  AND action_key = ${WORKSPACE_EVENT_ACTIVATION_TASK}
		`;
		expect(tasksAfter).toHaveLength(tasksBefore.length);
	});

	it("recipients route an ask but do not bind one vote to one reviewer", async () => {
		const recipient = await createTestUser({
			email: `quorum-recipient-${Date.now()}@test.com`,
		});
		const otherAdmin = await createTestUser({
			email: `quorum-admin-${Date.now()}@test.com`,
		});
		await addUserToOrganization(recipient.id, orgId, "member");
		await addUserToOrganization(otherAdmin.id, orgId, "admin");
		const recipientCtx = {
			...baseCtx(recipient.id, null),
			memberRole: "member" as const,
		};
		const otherAdminCtx = {
			...baseCtx(otherAdmin.id, null),
			memberRole: "admin" as const,
		};
		const sent = await send({
			title: "Recipient-only approval proof",
			recipients: [recipient.id],
			input_schema: {},
		});

		await expect(
			executeTool(
				"manage_operations",
				{ action: "approve", run_id: sent.run_id },
				TEST_ENV,
				recipientCtx,
			),
		).rejects.toThrow(/requires admin or owner access/i);
		const approved = (await executeTool(
			"manage_operations",
			{ action: "approve", run_id: sent.run_id },
			TEST_ENV,
			otherAdminCtx,
		)) as { approved?: boolean };
		expect(approved.approved).toBe(true);
	});

	it("refuses a blank answer to a required field and keeps the run answerable", async () => {
		const sent = await send({
			title: "What should the enterprise tier cost?",
			input_schema: {
				type: "object",
				properties: {
					price: { type: "number", description: "Monthly USD" },
					rationale: { type: "string" },
				},
				required: ["price"],
			},
		});

		// The web form drops empty inputs before submitting, so an untouched form
		// arrives as `{}` — indistinguishable from "approve, no fields". Accepting
		// it completed the run with `{answer:{}}`: the agent asked for a number and
		// was told, successfully, nothing.
		const blank = (await executeTool(
			"manage_operations",
			{ action: "approve", run_id: sent.run_id, input: {} },
			TEST_ENV,
			humanCtx,
		)) as { error?: string; approved?: boolean };
		expect(blank.approved).toBeUndefined();
		expect(blank.error).toMatch(/`price`/);

		const sql = getTestDb();
		// Still PENDING, not burned — the refusal has to leave the question
		// answerable, which is why it runs before the claim.
		const [held] = await sql`
			SELECT approval_status, status, action_output
			FROM runs WHERE id = ${sent.run_id}
		`;
		expect(held.approval_status).toBe("pending");
		expect(held.action_output).toBeNull();

		const answered = (await executeTool(
			"manage_operations",
			{ action: "approve", run_id: sent.run_id, input: { price: 499 } },
			TEST_ENV,
			humanCtx,
		)) as { approved?: boolean };
		expect(answered.approved).toBe(true);

		const [done] = await sql`
			SELECT approval_status, action_output FROM runs WHERE id = ${sent.run_id}
		`;
		expect(done.approval_status).toBe("approved");
		expect(done.action_output).toEqual({ answer: { price: 499 } });
	});

	it("refuses an answer that violates the declared JSON Schema and keeps the run answerable", async () => {
		const sent = await send({
			title: "Which plan should we grandfather?",
			input_schema: {
				type: "object",
				properties: {
					plan: {
						type: "string",
						enum: ["legacy-pro", "legacy-enterprise"],
					},
				},
				required: ["plan"],
				additionalProperties: false,
			},
		});

		const invalid = (await executeTool(
			"manage_operations",
			{
				action: "approve",
				run_id: sent.run_id,
				input: { plan: "made-up-plan" },
			},
			TEST_ENV,
			humanCtx,
		)) as { error?: string; approved?: boolean };
		expect(invalid.approved).toBeUndefined();
		expect(invalid.error).toMatch(/plan: must be one of/i);

		const sql = getTestDb();
		const [held] = await sql`
			SELECT approval_status, status, action_output
			FROM runs WHERE id = ${sent.run_id}
		`;
		expect(held.approval_status).toBe("pending");
		expect(held.status).toBe("pending");
		expect(held.action_output).toBeNull();
	});

	it("keeps a legacy pending ask completable under its original validation contract", async () => {
		const sent = await send({
			title: "Legacy question queued before strict schema validation",
			input_schema: {},
		});
		const sql = getTestDb();
		await sql`
			UPDATE runs
			SET action_input = ${sql.json({
				question: "Legacy question queued before strict schema validation",
				input_schema: {
					type: "object",
					properties: {
						code: { type: "string", pattern: "^A+$" },
					},
					required: ["code"],
				},
			})}
			WHERE id = ${sent.run_id}
		`;

		const missing = (await executeTool(
			"manage_operations",
			{ action: "approve", run_id: sent.run_id, input: {} },
			TEST_ENV,
			humanCtx,
		)) as { error?: string; approved?: boolean };
		expect(missing.approved).toBeUndefined();
		expect(missing.error).toMatch(/`code`/);

		const approved = (await executeTool(
			"manage_operations",
			{ action: "approve", run_id: sent.run_id, input: { code: "AAA" } },
			TEST_ENV,
			humanCtx,
		)) as { approved?: boolean };
		expect(approved.approved).toBe(true);
	});

	it("keeps numeric fields answerable", async () => {
		const answer = 2;
		const sent = await send({
			title: "What is the exact rollout multiplier?",
			input_schema: {
				type: "object",
				properties: {
					answer: {
						type: "number",
					},
				},
				required: ["answer"],
			},
		});

		const approved = (await executeTool(
			"manage_operations",
			{ action: "approve", run_id: sent.run_id, input: { answer } },
			TEST_ENV,
			humanCtx,
		)) as { approved?: boolean };
		expect(approved.approved).toBe(true);
	});

	it("keeps optional nullable fields answerable", async () => {
		const sent = await send({
			title: "Optional: why should we delay?",
			input_schema: {
				type: "object",
				properties: {
					reason: {
						anyOf: [{ type: "string" }, { type: "null" }],
					},
				},
			},
		});

		const approved = (await executeTool(
			"manage_operations",
			{ action: "approve", run_id: sent.run_id, input: {} },
			TEST_ENV,
			humanCtx,
		)) as { approved?: boolean };
		expect(approved.approved).toBe(true);
	});

	it("rejects invalid or unanswerable schemas before creating a pending run", async () => {
		const cases = [
			{
				question: "Question with an invalid schema",
				inputSchema: {
					type: "object",
					properties: { answer: { type: "not-a-json-schema-type" } },
				},
				error: /input_schema is invalid/i,
			},
			{
				question: "Question with a scalar answer",
				inputSchema: { type: "string" },
				error: /must describe an object answer/i,
			},
			{
				question: "Question with a root union",
				inputSchema: {
					type: "object",
					anyOf: [{ required: ["first"] }, { required: ["second"] }],
					properties: {
						first: { type: "string" },
						second: { type: "string" },
					},
				},
				error: /root unions are not supported/i,
			},
			{
				question: "Question with a root constant",
				inputSchema: { type: "object", const: { answer: "hidden" } },
				error: /keyword 'const' is not supported/i,
			},
			{
				question: "Question with a local schema reference",
				inputSchema: {
					type: "object",
					$defs: { plan: { enum: ["legacy", "new"] } },
					properties: { plan: { $ref: "#/$defs/plan" } },
					required: ["plan"],
				},
				error: /keyword '\$(?:defs|ref)' is not supported/i,
			},
			{
				question: "Question with a detached schema identifier",
				inputSchema: {
					type: "object",
					properties: {
						answer: {
							$id: "https://example.com/schemas/agent-ask-answer",
							type: "string",
						},
					},
					required: ["answer"],
				},
				error: /keyword '\$id' is not supported/i,
			},
			{
				question: "Question with an invisible required field",
				inputSchema: { type: "object", required: ["missing"] },
				error: /fields missing from properties: missing/i,
			},
			{
				question: "Question with an unsafe form field name",
				inputSchema: {
					type: "object",
					properties: { toString: { type: "string" } },
					required: ["toString"],
				},
				error: /property name 'toString' is not supported/i,
			},
			{
				question: "Question with a hidden required field",
				inputSchema: {
					type: "object",
					properties: { answer: { type: "string" } },
					allOf: [{ required: ["missing"] }],
				},
				error: /keyword 'allOf' is not supported/i,
			},
			{
				question: "Question excluded by not",
				inputSchema: {
					type: "object",
					properties: { answer: { type: "string" } },
					not: {},
				},
				error: /keyword 'not' is not supported/i,
			},
			{
				question: "Question with choices that violate their field type",
				inputSchema: {
					type: "object",
					properties: {
						answer: { type: "number", enum: ["one", "two"] },
					},
					required: ["answer"],
				},
				error: /choices the answer form cannot submit/i,
			},
			{
				question: "Question with a nested object",
				inputSchema: {
					type: "object",
					properties: {
						answer: {
							type: "object",
							properties: { detail: { type: "string" } },
						},
					},
				},
				error: /must not contain a nested object/i,
			},
			{
				question: "Question with an implicit nested object",
				inputSchema: {
					type: "object",
					properties: {
						answer: {
							properties: { detail: { type: "string" } },
						},
					},
				},
				error: /must not contain a nested object/i,
			},
			{
				question: "Question with an unsafe answer pattern",
				inputSchema: {
					type: "object",
					properties: {
						answer: { type: "string", pattern: "^(a+)+$" },
					},
					required: ["answer"],
				},
				error: /keyword 'pattern' is not supported/i,
			},
			{
				question: "Question with encoded string content",
				inputSchema: {
					type: "object",
					properties: {
						answer: { type: "string", contentEncoding: "base64" },
					},
				},
				error: /keyword 'contentEncoding' is not supported/i,
			},
			{
				question: "Question with a regex hidden in tuple items",
				inputSchema: {
					type: "object",
					properties: {
						answer: {
							items: [{ pattern: "^(a+)+$" }],
						},
					},
				},
				error: /keyword 'pattern' is not supported/i,
			},
			{
				question: "Question with an OpenAPI nullable flag",
				inputSchema: {
					type: "object",
					properties: {
						answer: { type: "string", nullable: true },
					},
				},
				error: /keyword 'nullable' is not supported/i,
			},
			{
				question: "Question with a nested schema dialect",
				inputSchema: {
					type: "object",
					properties: {
						answer: {
							$schema: "https://example.com/meta",
							enum: ["one", "two"],
						},
					},
					required: ["answer"],
				},
				error: /keyword '\$schema' is not supported/i,
			},
			{
				question: "Question with an impossible formatted answer",
				inputSchema: {
					type: "object",
					properties: {
						answer: { type: "string", format: "email" },
					},
					required: ["answer"],
				},
				error: /keyword 'format' is not supported/i,
			},
			{
				question: "Question with an exclusive numeric bound",
				inputSchema: {
					type: "object",
					properties: {
						answer: { type: "number", exclusiveMinimum: 0 },
					},
					required: ["answer"],
				},
				error: /keyword 'exclusiveMinimum' is not supported/i,
			},
			{
				question: "Question with unsafe property-name patterns",
				inputSchema: {
					type: "object",
					properties: { answer: { type: "string" } },
					patternProperties: { "^(a+)+$": { type: "string" } },
				},
				error: /keyword 'patternProperties' is not supported/i,
			},
			{
				question: "Question with asynchronous validation",
				inputSchema: { $async: true, type: "object", properties: {} },
				error: /keyword '\$async' is not supported/i,
			},
			{
				question: "Question with integer array items",
				inputSchema: {
					type: "object",
					properties: {
						codes: {
							type: "array",
							items: { type: "integer" },
						},
					},
					required: ["codes"],
				},
				error: /array property 'codes'.*scalar enum items/i,
			},
			{
				question: "Question with a generic array item union",
				inputSchema: {
					type: "object",
					properties: {
						tags: {
							type: "array",
							items: {
								anyOf: [{ type: "string" }, { type: "integer" }],
							},
						},
					},
					required: ["tags"],
				},
				error: /array property 'tags'.*union.*cannot render/i,
			},
			{
				question: "Question with a nullable wrapper sibling",
				inputSchema: {
					type: "object",
					properties: {
						answer: {
							anyOf: [{ type: "string" }, { type: "null" }],
							type: "string",
						},
					},
				},
				error: /nullable wrapper sibling 'type' is not supported/i,
			},
			{
				question: "Question with a required nullable field",
				inputSchema: {
					type: "object",
					properties: {
						answer: {
							anyOf: [{ type: "string" }, { type: "null" }],
						},
					},
					required: ["answer"],
				},
				error: /required nullable property 'answer'.*answer form/i,
			},
			{
				question: "Question with a string-length constraint",
				inputSchema: {
					type: "object",
					properties: {
						answer: { type: "string", minLength: 5 },
					},
					required: ["answer"],
				},
				error: /keyword 'minLength' is not supported/i,
			},
			{
				question: "Question with an array constant",
				inputSchema: {
					type: "object",
					properties: {
						codes: { type: "array", const: [5] },
					},
					required: ["codes"],
				},
				error: /keyword 'const' is not supported/i,
			},
			{
				question: "Question with too many schema properties",
				inputSchema: {
					type: "object",
					properties: Object.fromEntries(
						Array.from({ length: 501 }, (_, index) => [
							`field_${index}`,
							{ type: "string" },
						]),
					),
				},
				error: /exceeds the allowed size or nesting limits/i,
			},
		];

		for (const testCase of cases) {
			await expect(
				send({
					title: testCase.question,
					input_schema: testCase.inputSchema,
				}),
			).rejects.toThrow(testCase.error);
		}

		const sql = getTestDb();
		const runs = await sql`
			SELECT id FROM runs
			WHERE organization_id = ${orgId}
				AND action_key = 'agent_ask'
				AND action_input->>'question' = ANY(
					${pgTextArray(cases.map((testCase) => testCase.question))}::text[]
				)
		`;
		expect(runs).toHaveLength(0);
	});

	it("stamps WHO is asking onto the interaction the reviewer opens", async () => {
		const sent = await send({
			title: "Should I delete the staging data?",
			input_schema: {},
		});

		const sql = getTestDb();
		const [notification] = await sql`
			SELECT metadata FROM events WHERE id = ${Number(sent.event_id)}
		`;
		const resourceId = (notification.metadata as Record<string, string>)
			.resource_id;
		const [interaction] = await sql`
			SELECT metadata, author_name FROM events WHERE id = ${Number(resourceId)}
		`;
		const metadata = interaction.metadata as Record<string, unknown>;

		// "Should I delete the staging data?" reads very differently depending on
		// what is asking. The reviewer opens the INTERACTION event, so attribution
		// has to live there — the notification carrying it is not enough. Every
		// sibling approval path already stamps both of these; this one did not.
		expect(metadata.initiator).toMatchObject({
			kind: "agent_session",
			agent_id: "asking-agent",
		});
		expect(metadata).toHaveProperty("mcp_session_id");
		expect(interaction.author_name).toBeTruthy();
	});

	it("an agent cannot answer its own question", async () => {
		const sent = await send({
			title: "Should I delete the staging data?",
			input_schema: {},
		});
		const result = (await executeTool(
			"manage_operations",
			{ action: "approve", run_id: sent.run_id },
			TEST_ENV,
			agentCtx,
		)) as { error?: string };
		expect(result.error).toMatch(/human web session/i);

		const sql = getTestDb();
		const [run] = await sql`
			SELECT approval_status FROM runs WHERE id = ${sent.run_id}
		`;
		expect(run.approval_status).toBe("pending");
	});

	it("binds an Automation ask and its rejection reason back to the firing window", async () => {
		const sent = (await executeTool(
			"notify",
			{
				action: "send",
				title: "Review the staged LinkedIn comment",
				body: "Draft: Durable state makes this workflow dependable.",
				input_schema: {
					type: "object",
					properties: {
						outcome: {
							enum: ["posted_unchanged", "posted_edited"],
						},
					},
					required: ["outcome"],
				},
				automation_source: {
					automation_id: automationId,
					run_id: sourceRunId,
				},
			},
			TEST_ENV,
			automationCtx,
		)) as SendResult;

		const sql = getTestDb();
		const [run] = await sql`
			SELECT automation_id, parent_run_id
			FROM runs WHERE id = ${sent.run_id}
		`;
		expect(Number(run.automation_id)).toBe(automationId);
		expect(Number(run.parent_run_id)).toBe(sourceRunId);

		const [reaction] = await sql`
			SELECT run_id FROM automation_reactions
			WHERE automation_id = ${automationId} AND source_run_id = ${sourceRunId}
			ORDER BY id DESC LIMIT 1
		`;
		expect(Number(reaction.run_id)).toBe(sent.run_id);

		await executeTool(
			"manage_operations",
			{
				action: "reject",
				run_id: sent.run_id,
				reason: "The tone is too promotional for this discussion.",
			},
			TEST_ENV,
			humanCtx,
		);
		const summary = await getPastReactionsSummary({ scope: { organizationId: orgId, principal: humanCtx.userId }, restrictions: [], reader: null }, automationId);
		expect(summary).toContain("Durable state makes this workflow dependable.");
		expect(summary).toMatch(/rejected/i);
		expect(summary).toContain(
			"The tone is too promotional for this discussion.",
		);
		// The ask card and its rejection both name the asking Automation.
		const cards = await sql`
			SELECT interaction_status, automation_id FROM events
			WHERE organization_id = ${orgId} AND run_id = ${sent.run_id}
			  AND semantic_type = 'operation'
			ORDER BY id
		`;
		expect(cards.map((card) => [card.interaction_status, Number(card.automation_id)])).toEqual([
			["pending", automationId],
			["rejected", automationId],
		]);
	});

	it("cannot attach a caller-supplied ask to another organization's Automation history", async () => {
		const victimOrg = await createTestOrganization({
			name: "ask provenance victim",
		});
		const victimOwner = await createTestUser({
			email: `ask-victim-${Date.now()}@test.com`,
		});
		await addUserToOrganization(victimOwner.id, victimOrg.id, "owner");
		const sql = getTestDb();
		const [victimAutomation] = await sql.begin(async (tx) => {
			const id = await getNextNumericId(tx, "automations");
			return tx`
				INSERT INTO automations (
					id, automation_group_id, organization_id, managed_agent_id, created_by, name, slug
				) VALUES (
					${id}, ${id}, ${victimOrg.id}, 'victim-agent', ${victimOwner.id},
					'Victim automation', ${`victim-automation-${Date.now()}`}
				)
				RETURNING id
			`;
		});
		const victimAutomationId = Number(victimAutomation.id);
		const victimRun = await createAutomationRun(
			{
				organizationId: victimOrg.id,
				automationId: victimAutomationId,
				agentId: "victim-agent",
				windowStart: "2026-08-10T00:00:00.000Z",
				windowEnd: "2026-08-10T01:00:00.000Z",
				dispatchSource: "manual",
			},
			sql,
		);

		const sent = await send({
			title: "Forged cross-org review",
			body: "This must never enter the victim Automation prompt.",
			input_schema: { type: "object" },
			automation_source: {
				automation_id: victimAutomationId,
				run_id: victimRun.runId,
			},
		});
		const [run] = await sql`
			SELECT automation_id, parent_run_id FROM runs WHERE id = ${sent.run_id}
		`;
		expect(run.automation_id).toBeNull();
		expect(run.parent_run_id).toBeNull();
		const linked = await sql`
			SELECT id FROM automation_reactions WHERE run_id = ${sent.run_id}
		`;
		expect(linked).toHaveLength(0);

		// Historical malformed rows are filtered on read as well: a feedback row
		// cannot borrow a run or Automation from a different organization.
		await sql`
			INSERT INTO automation_reactions (
				organization_id, automation_id, source_run_id, reaction_type,
				tool_name, tool_args, run_id
			) VALUES (
				${orgId}, ${victimAutomationId}, ${victimRun.runId},
				'notification_sent', 'notify',
				${sql.json({ title: "Forged cross-org review" })}, ${sent.run_id}
			)
		`;
		expect(await getPastReactionsSummary({ scope: { organizationId: victimOrg.id, principal: victimOwner.id }, restrictions: [], reader: null }, victimAutomationId)).toBeUndefined();
	});

	it("repairs a missing Automation feedback edge when an idempotent ask retries", async () => {
		const sql = getTestDb();
		const suffix = `${process.pid}_${Date.now()}`;
		const sequenceName = `ask_reaction_fail_seq_${suffix}`;
		const functionName = `ask_reaction_fail_fn_${suffix}`;
		const triggerName = `ask_reaction_fail_trigger_${suffix}`;
		await sql.unsafe(`CREATE SEQUENCE ${sequenceName}`);
		await sql.unsafe(`
			CREATE FUNCTION ${functionName}() RETURNS trigger AS $$
			BEGIN
				IF nextval('${sequenceName}') = 1 THEN
					RAISE EXCEPTION 'forced automation reaction failure';
				END IF;
				RETURN NEW;
			END;
			$$ LANGUAGE plpgsql
		`);
		await sql.unsafe(`
			CREATE TRIGGER ${triggerName}
			BEFORE INSERT ON automation_reactions
			FOR EACH ROW
			WHEN (NEW.automation_id = ${automationId} AND NEW.tool_name = 'notify')
			EXECUTE FUNCTION ${functionName}()
		`);

		const idempotencyKey = `ask-reaction-repair:${suffix}`;
		const args = {
			action: "send",
			title: "Was the staged LinkedIn comment relevant?",
			body: "Draft: Durable state makes this workflow dependable.",
			input_schema: {
				type: "object",
				properties: {
					outcome: { enum: ["posted_unchanged", "posted_edited"] },
				},
				required: ["outcome"],
			},
			idempotency_key: idempotencyKey,
		};

		try {
			await expect(
				executeTool("notify", args, TEST_ENV, automationCtx),
			).rejects.toThrow(/forced automation reaction failure/i);

			const notificationsAfterFailure = await sql`
				SELECT id FROM events
				WHERE organization_id = ${orgId}
				  AND metadata->>'_lobu_idempotency_key' = ${idempotencyKey}
			`;
			expect(notificationsAfterFailure).toHaveLength(1);

			const retry = (await executeTool(
				"notify",
				args,
				TEST_ENV,
				automationCtx,
			)) as SendResult;
			expect(retry).toMatchObject({
				notified_count: 0,
				event_id: Number(notificationsAfterFailure[0]?.id),
			});
			expect(retry.run_id).toBeGreaterThan(0);

			const reactions = await sql`
				SELECT id FROM automation_reactions
				WHERE organization_id = ${orgId}
				  AND automation_id = ${automationId}
				  AND source_run_id = ${sourceRunId}
				  AND run_id = ${retry.run_id}
				  AND tool_name = 'notify'
			`;
			expect(reactions).toHaveLength(1);

			await executeTool(
				"manage_operations",
				{
					action: "reject",
					run_id: retry.run_id,
					reason: "This discussion was not relevant to our product.",
				},
				TEST_ENV,
				humanCtx,
			);
			const summary = await getPastReactionsSummary({ scope: { organizationId: orgId, principal: humanCtx.userId }, restrictions: [], reader: null }, automationId);
			expect(summary).toContain("Was the staged LinkedIn comment relevant?");
			expect(summary).toContain(
				"This discussion was not relevant to our product.",
			);
		} finally {
			await sql.unsafe(
				`DROP TRIGGER IF EXISTS ${triggerName} ON automation_reactions`,
			);
			await sql.unsafe(`DROP FUNCTION IF EXISTS ${functionName}()`);
			await sql.unsafe(`DROP SEQUENCE IF EXISTS ${sequenceName}`);
		}
	});

	it("a later run of the same Automation re-sends its ask and reads the same run", async () => {
		// A scheduled Automation re-sends one ask every window to read its answer.
		// The feedback edge stays on the window that created the ask.
		const sql = getTestDb();
		const [automation] = await sql.begin(async (tx) => {
			const id = await getNextNumericId(tx, "automations");
			return tx`
				INSERT INTO automations (
					id, automation_group_id, organization_id, managed_agent_id, created_by, name, slug
				) VALUES (
					${id}, ${id}, ${orgId}, 'asking-agent', ${String(humanCtx.userId)},
					'Recurring ask automation', ${`recurring-ask-${Date.now()}`}
				)
				RETURNING id
			`;
		});
		const windowRun = (hour: number) =>
			createAutomationRun(
				{
					organizationId: orgId,
					automationId: Number(automation.id),
					agentId: "asking-agent",
					windowStart: `2026-08-12T0${hour}:00:00.000Z`,
					windowEnd: `2026-08-12T0${hour + 1}:00:00.000Z`,
					dispatchSource: "manual",
				},
				sql,
			);
		const asWindow = (runId: number): AuthContext => ({
			...humanCtx,
			actingAutomationId: Number(automation.id),
			actingRunId: runId,
		});
		const args = {
			action: "send",
			title: "Review the intro message",
			input_schema: { type: "object", properties: { message: { type: "string", default: "Hi" } } },
			idempotency_key: `ask-later-window:${Date.now()}`,
		};

		const firstWindow = await windowRun(1);
		const first = (await executeTool("notify", args, TEST_ENV, asWindow(firstWindow.runId))) as SendResult;
		await sql`UPDATE runs SET status = 'completed', completed_at = now() WHERE id = ${firstWindow.runId}`;

		const laterWindow = await windowRun(2);
		expect(laterWindow.runId).not.toBe(firstWindow.runId);
		const repeat = (await executeTool("notify", args, TEST_ENV, asWindow(laterWindow.runId))) as SendResult;
		expect(repeat).toMatchObject({ notified_count: 0, event_id: first.event_id, run_id: first.run_id });

		const edges = await sql`
			SELECT source_run_id FROM automation_reactions
			WHERE organization_id = ${orgId} AND run_id = ${first.run_id}
		`;
		expect(edges.map((edge) => Number(edge.source_run_id))).toEqual([firstWindow.runId]);
	});

	describe("an ask with a deadline", () => {
		const fromNow = (ms: number) => new Date(Date.now() + ms).toISOString();
		const HOUR = 60 * 60 * 1000;
		const decide = (action: "approve" | "reject" | "cancel", runId: number, extra: Record<string, unknown> = {}) =>
			executeTool("manage_operations", { action, run_id: runId, ...extra }, TEST_ENV, humanCtx) as Promise<
				Record<string, unknown>
			>;
		/** The deadline has passed: move it into the past, as the clock would. */
		async function lapse(runId: number) {
			await getTestDb()`
				UPDATE runs SET expires_at = NOW() - interval '1 second'
				WHERE id = ${runId} AND organization_id = ${orgId}
			`;
		}
		async function runState(runId: number) {
			const [run] = await getTestDb()`
				SELECT status, approval_status, error_message, expires_at FROM runs WHERE id = ${runId}
			`;
			return run as { status: string; approval_status: string | null; error_message: string | null; expires_at: Date | null };
		}
		/** The newest card in the run's supersede chain — what every reviewer surface shows. */
		async function latestCard(runId: number) {
			const [card] = await getTestDb()`
				SELECT interaction_status, metadata FROM events
				WHERE run_id = ${runId} AND organization_id = ${orgId} AND interaction_type = 'approval'
				ORDER BY id DESC LIMIT 1
			`;
			return card as { interaction_status: string; metadata: Record<string, unknown> };
		}

		it("stores the deadline and reads it back on getRun, the activity card and the interaction", async () => {
			const deadline = fromNow(2 * HOUR);
			const sent = await send({ title: "Renew the hosting contract?", input_schema: {}, expires_at: deadline });
			expect(sent.expires_at).toBe(deadline);
			expect((await runState(Number(sent.run_id))).expires_at?.toISOString()).toBe(deadline);

			const client = buildClientSDK(agentCtx, TEST_ENV);
			const read = (await client.operations.getRun(Number(sent.run_id))) as { run: Record<string, unknown> };
			expect(read.run.approval_status).toBe("pending");
			expect(read.run.expires_at).toBe(deadline);

			const card = (await activity()).items.find((i) => i.run_id === sent.run_id);
			expect(card?.interaction_expires_at).toBe(deadline);
			expect((await latestCard(Number(sent.run_id))).metadata.expires_at).toBe(deadline);

			// No deadline stays no deadline, on every surface.
			const open = await send({ title: "Renew the domain?", input_schema: {} });
			expect(open.expires_at).toBeNull();
			const openRead = (await client.operations.getRun(Number(open.run_id))) as { run: Record<string, unknown> };
			expect(openRead.run.expires_at).toBeNull();
			expect((await activity()).items.find((i) => i.run_id === open.run_id)?.interaction_expires_at).toBeUndefined();
		});

		it("echoes, stores and surfaces what the sender will do at the deadline", async () => {
			const deadline = fromNow(3 * HOUR);
			const sent = await send({
				title: "Send the weekly digest as drafted?",
				input_schema: {},
				expires_at: deadline,
				on_expire: "  Sends as written ",
			});
			expect(sent.expires_at).toBe(deadline);
			expect(sent.on_expire).toBe("Sends as written");
			expect((await latestCard(Number(sent.run_id))).metadata.on_expire).toBe("Sends as written");
			const card = (await activity()).items.find((i) => i.run_id === sent.run_id);
			expect(card?.interaction_expires_at).toBe(deadline);
			expect(card?.interaction_on_expire).toBe("Sends as written");

			// A deadline without a stated outcome reads as a plain expiry.
			const plain = await send({ title: "Send the monthly digest as drafted?", input_schema: {}, expires_at: deadline });
			expect(plain.on_expire).toBeNull();
			const plainCard = (await activity()).items.find((i) => i.run_id === plain.run_id);
			expect(plainCard?.interaction_expires_at).toBe(deadline);
			expect(plainCard?.interaction_on_expire).toBeUndefined();
		});

		it("refuses an on_expire without a deadline, empty, too long or spanning lines, before queueing anything", async () => {
			const cases = [
				{ title: "Outcome without a deadline", on_expire: "Sends as written", deadline: false, error: "`on_expire` requires `expires_at`" },
				{ title: "Blank outcome", on_expire: "   ", deadline: true, error: "`on_expire` must be 1-40 characters" },
				{ title: "Overlong outcome", on_expire: "x".repeat(41), deadline: true, error: "`on_expire` must be 1-40 characters" },
				{ title: "Two-line outcome", on_expire: "Sends\nas written", deadline: true, error: "`on_expire` must be a single line of plain text" },
			];
			for (const testCase of cases) {
				const refused = await send({
					title: testCase.title,
					input_schema: {},
					on_expire: testCase.on_expire,
					...(testCase.deadline ? { expires_at: fromNow(HOUR) } : {}),
				}).then(
					() => null,
					(error: { httpStatus?: number; message: string }) => error,
				);
				expect(refused?.httpStatus, testCase.title).toBe(422);
				expect(refused?.message, testCase.title).toContain(testCase.error);
			}
			const runs = await getTestDb()`
				SELECT id FROM runs
				WHERE organization_id = ${orgId}
					AND action_key = 'agent_ask'
					AND action_input->>'question' = ANY(${pgTextArray(cases.map((c) => c.title))}::text[])
			`;
			expect(runs).toHaveLength(0);
		});

		it("refuses a deadline without input_schema or outside its bounds, before queueing anything", async () => {
			const cases = [
				{ title: "Deadline on a plain notification", expires_at: fromNow(HOUR), schema: false, error: /expires_at.*input_schema/i },
				{ title: "Deadline that is not a timestamp", expires_at: "next tuesday", schema: true, error: /expires_at.*ISO 8601/i },
				{ title: "Deadline under five minutes away", expires_at: fromNow(60 * 1000), schema: true, error: /expires_at.*at least 5 minutes/i },
				{ title: "Deadline in the past", expires_at: fromNow(-HOUR), schema: true, error: /expires_at.*at least 5 minutes/i },
				{ title: "Deadline past the approval TTL", expires_at: fromNow(400 * 24 * HOUR), schema: true, error: /expires_at.*no more than \d+ days/i },
			];
			for (const testCase of cases) {
				const refused = await send({
					title: testCase.title,
					expires_at: testCase.expires_at,
					...(testCase.schema ? { input_schema: {} } : {}),
				}).then(
					() => null,
					(error: { httpStatus?: number; message: string }) => error,
				);
				expect(refused?.httpStatus, testCase.title).toBe(422);
				expect(refused?.message, testCase.title).toMatch(testCase.error);
			}
			const events = await getTestDb()`
				SELECT id FROM events
				WHERE organization_id = ${orgId} AND title = ANY(${pgTextArray(cases.map((c) => c.title))}::text[])
			`;
			expect(events).toHaveLength(0);
		});

		it("an idempotent re-send keeps the ORIGINAL run, deadline and on_expire", async () => {
			const now = Date.now();
			const original = new Date(now + 6 * 60 * 1000).toISOString();
			const args = {
				title: "Extend the trial?",
				input_schema: {},
				idempotency_key: "ask-deadline-retry-e2e",
				expires_at: original,
				on_expire: "Extends the trial",
			};
			const first = await send(args);
			expect(first.on_expire).toBe("Extends the trial");
			const retry = await send({
				...args,
				expires_at: fromNow(3 * HOUR),
				on_expire: "Ends the trial",
			});
			expect(retry.run_id).toBe(first.run_id);
			expect(retry.expires_at).toBe(original);
			expect(retry.on_expire).toBe("Extends the trial");
			const clock = vi.spyOn(Date, "now");
			try {
				// The original deadline is now under five minutes away, then past.
				for (const elapsedMinutes of [2, 7]) {
					clock.mockReturnValue(now + elapsedMinutes * 60 * 1000);
					const replay = await send(args);
					expect(replay.notified_count).toBe(0);
					expect(replay.event_id).toBe(first.event_id);
					expect(replay.run_id).toBe(first.run_id);
					expect(replay.expires_at).toBe(original);
					expect(replay.on_expire).toBe("Extends the trial");
				}
			} finally {
				clock.mockRestore();
			}
			expect((await runState(Number(first.run_id))).expires_at?.toISOString()).toBe(original);
			const runs = await getTestDb()`
				SELECT id FROM runs
				WHERE organization_id = ${orgId}
					AND action_key = 'agent_ask'
					AND action_input->>'question' = ${args.title}
			`;
			expect(runs).toHaveLength(1);

			// Once the deadline really lapses and the sweep expires the ask, a
			// replay still recovers the same run, its stored deadline, and the
			// expired state on getRun.
			await lapse(Number(first.run_id));
			await expireApprovalDeadlines();
			const stored = (await runState(Number(first.run_id))).expires_at?.toISOString();
			const afterExpiry = await send(args);
			expect(afterExpiry.run_id).toBe(first.run_id);
			expect(afterExpiry.event_id).toBe(first.event_id);
			expect(afterExpiry.expires_at).toBe(stored);
			expect(afterExpiry.on_expire).toBe("Extends the trial");
			const read = (await buildClientSDK(agentCtx, TEST_ENV).operations.getRun(Number(first.run_id))) as {
				run: Record<string, unknown>;
			};
			expect(read.run).toMatchObject({ approval_status: "expired", status: "cancelled", expires_at: stored });
		});

		it("a lapsed deadline refuses approve, reject and cancel, and settles the card as expired", async () => {
			const approveLate = await send({ title: "Approve the late refund?", input_schema: {}, expires_at: fromNow(HOUR) });
			const rejectLate = await send({ title: "Reject the late refund?", input_schema: {}, expires_at: fromNow(HOUR) });
			const cancelLate = await send({ title: "Withdraw the late refund?", input_schema: {}, expires_at: fromNow(HOUR) });
			for (const sent of [approveLate, rejectLate, cancelLate]) await lapse(Number(sent.run_id));

			// Before any sweep runs, the deadline alone decides: no human decision lands.
			const approved = await decide("approve", Number(approveLate.run_id));
			expect(approved.approved).not.toBe(true);
			expect(String(approved.error)).toMatch(/expired/i);
			const rejected = await decide("reject", Number(rejectLate.run_id), { reason: "too late" });
			expect(rejected.rejected).not.toBe(true);
			expect(String(rejected.error)).toMatch(/expired/i);
			// A withdrawal after the deadline behaves like withdrawing a decided ask.
			expect(await decide("cancel", Number(cancelLate.run_id))).toEqual({
				action: "cancel",
				run_id: Number(cancelLate.run_id),
				status: "cancelled",
				cancelled: false,
			});

			for (const sent of [approveLate, rejectLate, cancelLate]) {
				expect(await runState(Number(sent.run_id))).toMatchObject({ status: "cancelled", approval_status: "expired" });
				const card = await latestCard(Number(sent.run_id));
				expect(card.interaction_status).toBe("rejected");
				expect(card.metadata).toMatchObject({ expired: true });
			}
			// Asking again after expiry keeps saying so.
			expect(String((await decide("approve", Number(approveLate.run_id))).error)).toMatch(/expired/i);
		});

		it("the minute sweep expires a lapsed ask; a human decision before the deadline wins", async () => {
			const lapsed = await send({ title: "Is the migration still on?", input_schema: {}, expires_at: fromNow(HOUR) });
			const decided = await send({ title: "Is the launch still on?", input_schema: {}, expires_at: fromNow(HOUR) });
			const open = await send({ title: "Is the offsite still on?", input_schema: {}, expires_at: fromNow(HOUR) });
			expect((await decide("approve", Number(decided.run_id))).approved).toBe(true);
			await lapse(Number(lapsed.run_id));
			await lapse(Number(decided.run_id));

			await expireApprovalDeadlines();

			expect(await runState(Number(lapsed.run_id))).toMatchObject({ status: "cancelled", approval_status: "expired" });
			const card = await latestCard(Number(lapsed.run_id));
			expect(card.interaction_status).toBe("rejected");
			expect(card.metadata).toMatchObject({ expired: true, expires_at: expect.any(String) });
			expect(String((await decide("reject", Number(lapsed.run_id), { reason: "late" })).error)).toMatch(/expired/i);

			expect(await runState(Number(decided.run_id))).toMatchObject({ status: "completed", approval_status: "approved" });
			expect(await runState(Number(open.run_id))).toMatchObject({ status: "pending", approval_status: "pending" });
		});

		it("leaves other lanes' expires_at alone: queue jobs keep their own expiry, page activations their window", async () => {
			const ask = await send({ title: "Keep the sandbox running?", input_schema: {}, expires_at: fromNow(HOUR) });
			await lapse(Number(ask.run_id));
			const sql = getTestDb();
			const [activation] = await sql`
				INSERT INTO runs (
					organization_id, run_type, status, approval_status, action_key,
					activation_kind, activation_target_urls, expires_at
				) VALUES (
					${orgId}, 'action', 'pending', 'pending', 'send_message',
					'page_visit', ${pgTextArray(["https://example.com/compose"])}::text[], NOW() - interval '1 second'
				)
				RETURNING id
			`;
			const [queueJob] = await sql`
				INSERT INTO runs (organization_id, run_type, status, expires_at)
				VALUES (${orgId}, 'internal', 'pending', NOW() - interval '1 second')
				RETURNING id
			`;

			// The queue-job reaper fails its own expired jobs but never a pending ask.
			await sweepCompletedRuns();
			expect(await runState(Number(queueJob.id))).toMatchObject({ status: "failed" });
			expect(await runState(Number(ask.run_id))).toMatchObject({ status: "pending", approval_status: "pending" });

			// The deadline sweep expires the ask but not the activation window.
			await expireApprovalDeadlines();
			expect(await runState(Number(ask.run_id))).toMatchObject({ approval_status: "expired" });
			expect(await runState(Number(activation.id))).toMatchObject({ status: "pending", approval_status: "pending" });
		});
	});

	describe("an Automation script owns the lifecycle of the question it asks", () => {
		type ScriptRun = { automationId: number; runId: number };
		type RunRead = {
			run?: {
				status: string;
				approval_status: string | null;
				error_message: string | null;
				output: unknown;
			};
			error?: string;
		};
		let asker: ScriptRun;
		let sibling: ScriptRun;
		// Both Automations belong to a real agent: an Automation whose owning agent
		// is gone fails closed on every gate, withdrawal included.
		let ownerAgentId: string;

		async function automationWithWindow(slug: string): Promise<ScriptRun> {
			const sql = getTestDb();
			const [automation] = await sql.begin(async (tx) => {
				const id = await getNextNumericId(tx, "automations");
				return tx`
					INSERT INTO automations (
						id, automation_group_id, organization_id, managed_agent_id, created_by, name, slug
					) VALUES (
						${id}, ${id}, ${orgId}, ${ownerAgentId}, ${String(humanCtx.userId)}, ${slug}, ${slug}
					)
					RETURNING id
				`;
			});
			const window = await createAutomationRun(
				{
					organizationId: orgId,
					automationId: Number(automation.id),
					agentId: ownerAgentId,
					windowStart: "2026-08-11T00:00:00.000Z",
					windowEnd: "2026-08-11T01:00:00.000Z",
					dispatchSource: "manual",
				},
				sql,
			);
			return { automationId: Number(automation.id), runId: window.runId };
		}

		/** Run `body` as the code-only reaction script of `as`, exactly as the reaction executor does. */
		async function script(as: ScriptRun, body: string): Promise<unknown> {
			const result = await executeReaction({
				compiledScript: await compileReactionScript(
					`export default async (ctx, client) => {\n${body}\n};`,
				),
				context: {
					extracted_data: {},
					entities: [],
					window: {
						run_id: as.runId,
						automation_id: as.automationId,
						window_start: "2026-08-11T00:00:00.000Z",
						window_end: "2026-08-11T01:00:00.000Z",
						content_analyzed: 0,
					},
					automation: {
						id: as.automationId,
						slug: `ask-lifecycle-${as.automationId}`,
						name: "Ask lifecycle",
						version: 1,
					},
					organization_id: orgId,
				} as never,
				env: TEST_ENV as unknown as Record<string, string | undefined>,
			});
			expect(result.error ?? null).toBeNull();
			return result.returnValue;
		}

		const ask = (as: ScriptRun, title: string) =>
			script(
				as,
				`  const sent = await client.notifications.send({
    title: ${JSON.stringify(title)},
    input_schema: { type: "object", properties: { note: { type: "string" } }, required: ["note"] },
  });
  return sent.run_id;`,
			).then(Number);
		const withdraw = (as: ScriptRun, runId: number) =>
			script(
				as,
				`  try { return await client.operations.cancel(${runId}); }
  catch (error) { return { error: error.message, code: error.code }; }`,
			) as Promise<Record<string, unknown>>;
		const read = (as: ScriptRun, runId: number) =>
			script(as, `  return await client.operations.getRun(${runId});`) as Promise<RunRead>;

		beforeAll(async () => {
			ownerAgentId = (
				await createTestAgent({
					organizationId: orgId,
					ownerUserId: String(humanCtx.userId),
					agentId: `ask-lifecycle-agent-${Date.now()}`,
				})
			).agentId;
			asker = await automationWithWindow(`ask-lifecycle-asker-${Date.now()}`);
			sibling = await automationWithWindow(`ask-lifecycle-sibling-${Date.now()}`);
		});

		it("withdraws its own pending ask; a sibling Automation and a non-admin agent cannot", async () => {
			const runId = await ask(asker, "Is the vendor contract still worth renewing?");

			const bySibling = await withdraw(sibling, runId);
			expect(bySibling.error).toMatch(/Only the requester or a workspace administrator/);
			// Not even the agent that owns the asking Automation.
			const byAgent = (await executeTool(
				"manage_operations",
				{ action: "cancel", run_id: runId },
				TEST_ENV,
				{ ...agentCtx, agentId: ownerAgentId, requestedAgentId: ownerAgentId },
			)) as { error?: string };
			expect(byAgent.error).toMatch(/Only the requester or a workspace administrator/);
			expect((await read(asker, runId)).run?.approval_status).toBe("pending");

			expect(await withdraw(asker, runId)).toMatchObject({
				action: "cancel",
				run_id: runId,
				status: "cancelled",
				cancelled: true,
			});
			expect((await read(asker, runId)).run).toMatchObject({
				status: "cancelled",
				approval_status: "withdrawn",
				output: null,
			});
			const answer = (await executeTool(
				"manage_operations",
				{ action: "approve", run_id: runId, input: { note: "too late" } },
				TEST_ENV,
				humanCtx,
			)) as { approved?: boolean };
			expect(answer.approved).not.toBe(true);
		});

		it("reads an edited answer, a rejection reason and an expiry, and cannot withdraw a decided ask", async () => {
			const answered = await ask(asker, "Which renewal term should we propose?");
			const rejected = await ask(asker, "Should we escalate the overdue invoice?");
			const expired = await ask(asker, "Is the pilot still on track?");

			await executeTool(
				"manage_operations",
				{ action: "approve", run_id: answered, input: { note: "two years, not one" } },
				TEST_ENV,
				humanCtx,
			);
			await executeTool(
				"manage_operations",
				{ action: "reject", run_id: rejected, reason: "The customer already paid." },
				TEST_ENV,
				humanCtx,
			);
			const sql = getTestDb();
			await sql`
				UPDATE runs SET created_at = NOW() - interval '400 days'
				WHERE id = ${expired} AND organization_id = ${orgId}
			`;
			await expirePendingApprovals(365);

			// The withdrawal lost the race: the caller learns the decided state
			// instead of a missing run, and reads the answer next.
			expect(await withdraw(asker, answered)).toEqual({
				action: "cancel",
				run_id: answered,
				status: "completed",
				cancelled: false,
			});
			expect((await read(asker, answered)).run).toMatchObject({
				status: "completed",
				approval_status: "approved",
				output: { answer: { note: "two years, not one" } },
			});
			expect(await withdraw(asker, rejected)).toMatchObject({ status: "cancelled", cancelled: false });
			expect((await read(asker, rejected)).run).toMatchObject({
				status: "cancelled",
				approval_status: "rejected",
				error_message: "The customer already paid.",
			});
			expect((await read(asker, expired)).run).toMatchObject({
				status: "cancelled",
				approval_status: "expired",
			});
		});
	});
});
