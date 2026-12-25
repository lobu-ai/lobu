/**
 * Registry-driven, model-free coverage for EVERY agent MCP tool.
 *
 * Why this exists: the only durable guarantee that "all agent tools work" is a
 * test that actually invokes each one end-to-end. This file iterates the live
 * tool registry (`getAllTools`) and calls every tool through the exact seam the
 * REST proxy uses — `executeTool(name, args, env, authCtx)` — with a real org,
 * a real owner, and a real embedded Postgres. No LLM is involved: each tool is
 * driven with valid minimal arguments and asserted to return a structured
 * result without throwing — anything thrown (validation rejection on valid
 * args, TypeError, DB crash, "Tool not found") fails the test.
 *
 * Auto-coverage of future tools: the test fails if any registry tool is missing
 * from the per-tool args fixture below. Adding a tool to the registry without
 * adding coverage here turns this suite red — by design, so nobody can ship an
 * un-exercised agent tool.
 */

import { beforeAll, describe, expect, it } from "vitest";
import type { AuthContext } from "../../../tools/execute";
import { executeTool } from "../../../tools/execute";
import { getAllTools } from "../../../tools/registry";
import { initWorkspaceProvider } from "../../../workspace";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import {
	addUserToOrganization,
	createTestAgent,
	createTestEnv,
	createTestOrganization,
	createTestUser,
	ownerAuthContext,
} from "../../setup/test-fixtures";
import { viewModule } from "../views/view-module";

import { useViewValidator } from "../../setup/view-validator";

const TEST_ENV = createTestEnv();
useViewValidator(TEST_ENV);

describe("all agent MCP tools — registry-driven e2e (model-free)", () => {
	let orgSlug: string;
	let agentId: string;
	let entityId: number;
	let automationId: string;
	let authCtx: AuthContext;

	/** Minimal valid args per tool. A function, so it reads the ids beforeAll seeds. */
	function toolPlan(): Record<string, Record<string, unknown>> {
		return {
			// ── memory ──────────────────────────────────────────────────────────
			search_memory: { query: "coverage probe" },
			save_memory: {
				content: "tools-e2e coverage note",
				semantic_type: "content",
				metadata: {},
			},
			read_knowledge: { entity_id: entityId },
			// ── discovery ─────────────────────────────────────────────────────────
			list_organizations: {},
			list_connected_apps: {},
			search_sdk: { query: "automations" },
			// ── power tools ────────────────────────────────────────────────────────
			query_sdk: {
				script:
					"export default async (_ctx, client) => client.entities.list({});",
			},
			query_sql: { sql: "SELECT id, name FROM entities", sort_by: "id" },
			metric_series: {
				sql: "SELECT date_trunc('day', created_at) AS bucket, count(*)::int AS n FROM entities GROUP BY 1",
			},
			run_sdk: {
				script:
					"export default async (_ctx, client) => client.entities.list({});",
				dry_run: true,
			},
			// ── metric layer ────────────────────────────────────────────────────────
			list_metrics: {},
			query_metric: { entity_type: "metric-co", measure: "n" },
			// ── REST/admin surface ──────────────────────────────────────────────────
			// The create→delete round-trip is asserted in its own dedicated test;
			// here we drive the read path so the registry loop still covers it.
			manage_entity: { action: "list", entity_type: "brand" },
			manage_entity_schema: { schema_type: "entity_type", action: "list" },
			manage_connections: { action: "list" },
			manage_catalog: { action: "list_catalog", kinds: ["connectors"] },
			manage_agents: { action: "list" },
			manage_skills: { action: "list" },
			// `list` drives the read path model-free (send would enqueue a real
			// turn, which needs a model). agent_id is the seeded fixture agent.
			manage_conversations: { action: "list", agent_id: agentId },
			manage_feeds: { action: "list_feeds" },
			manage_inference_providers: { action: "list" },
			manage_auth_profiles: { action: "list_auth_profiles" },
			manage_operations: { action: "list_available" },
			manage_classifiers: { action: "list" },
			manage_schedules: { action: "list" },
			// 'list' returns the org's views as metadata (never bundles) —
			// a structured success, not an error, when empty.
			manage_views: { action: "list" },
			open_view: { key: "coverage-board" },
			// recipients defaults to 'admins' and no connection_id is set, so this
			// writes an in-app notification only — it never reaches an external
			// platform. The seeded owner counts as an admin recipient.
			notify: {
				action: "send",
				title: "tools-e2e coverage",
				recipients: "admins",
			},
			// ── Automations ───────────────────────────────────────────────────────────
			manage_automations: { action: "list", entity_id: entityId },
			get_automation: { automation_id: automationId, entity_id: entityId },
			// ── path resolution ─────────────────────────────────────────────────────
			resolve_path: { path: `/${orgSlug}` },
		};
	}

	beforeAll(async () => {
		await cleanupTestDatabase();
		// Several handlers build public URLs via the workspace provider (slug
		// lookup). The REST proxy initializes it at app boot; do the same here.
		await initWorkspaceProvider();

		const org = await createTestOrganization({ name: "Tools E2E Org" });
		orgSlug = org.slug;
		const user = await createTestUser({ email: "tools-e2e-owner@test.com" });
		await addUserToOrganization(user.id, org.id, "owner");

		const agent = await createTestAgent({
			organizationId: org.id,
			ownerUserId: user.id,
		});
		agentId = agent.agentId;

		// Owner auth context that mirrors the REST proxy: full scopes + internal
		// tools enabled (incl. metric_series / resolve_path).
		authCtx = ownerAuthContext(org.id, user.id, { requestUrl: `http://localhost/api/${org.slug}`, grantedOrganizationIds: [org.id] });

		// Create the entity types this org needs via the real tool path. This also
		// exercises manage_entity_schema(create) end-to-end before the read-path
		// case in the registry loop runs.
		for (const [slug, name] of [
			["brand", "Brand"],
			["product", "Product"],
		] as const) {
			await executeTool(
				"manage_entity_schema",
				{ schema_type: "entity_type", action: "create", slug, name },
				TEST_ENV,
				authCtx
			);
		}

		// Seed one entity (read tools need a target) via the real tool path.
		const created = (await executeTool(
			"manage_entity",
			{ action: "create", entity_type: "brand", name: "Coverage Brand" },
			TEST_ENV,
			authCtx
		)) as { entity?: { id: number } };
		const createdEntityId = created.entity?.id;
		expect(createdEntityId).toBeDefined();
		entityId = createdEntityId as number;

		// Seed a metric-bearing entity type so query_metric/list_metrics are real
		// round-trips (no events → 0 rows, which is a valid, error-free result).
		await executeTool(
			"manage_entity_schema",
			{
				schema_type: "entity_type",
				action: "create",
				slug: "metric-co",
				name: "Metric Co",
				metrics_config: {
					eventSets: {
						charges: { by: "alias", field: "metadata->>'description'" },
					},
					measures: {
						n: {
							eventSet: "charges",
							agg: "count",
							description: "Charge count.",
						},
					},
				},
			},
			TEST_ENV,
			authCtx
		);

		// Seed one Automation so get_automation / manage_automations list are real round-trips.
		const automation = (await executeTool(
			"manage_automations",
			{
				action: "create",
				entity_id: entityId,
				slug: "coverage-automation",
				name: "Coverage Automation",
				prompt: "Track coverage signals.",
				managed_agent_id: agentId,
			},
			TEST_ENV,
			authCtx
		)) as { automation_id: string };
		expect(automation.automation_id).toBeDefined();
		automationId = automation.automation_id;

		// Seed one view so open_view is a real round-trip.
		await executeTool(
			"manage_views",
			{
				action: "set",
				// A workspace view, so the unscoped open resolves to its top-level page.
				source_code: viewModule({ key: "coverage-board", attach: [{ workspace: true }] }),
			},
			TEST_ENV,
			authCtx
		);
	});

	it("covers every registry tool in the args fixture (catches new uncovered tools)", () => {
		const registryToolNames = getAllTools({
			maxAccessLevel: "admin",
		}).map((t) => t.name);
		const planned = new Set(Object.keys(toolPlan()));

		const uncovered = registryToolNames.filter((name) => !planned.has(name));
		expect(
			uncovered,
			`These registry tools have no coverage in all-tools-e2e.test.ts. Add valid minimal ` +
				`args to toolPlan so the agent tool is exercised end-to-end: ${uncovered.join(", ")}`
		).toEqual([]);

		// And the reverse: the fixture must not reference a tool the registry no
		// longer exposes (stale coverage hides a removed tool).
		const stale = [...planned].filter(
			(name) => !registryToolNames.includes(name)
		);
		expect(
			stale,
			`These tools are in toolPlan but no longer in the registry: ${stale.join(", ")}`
		).toEqual([]);

		// Sanity: we expect the full tool surface, not a truncated registry.
		expect(registryToolNames.length).toBeGreaterThanOrEqual(20);
	});

	it("manage_entity does a real create → delete round-trip", async () => {
		const created = (await executeTool(
			"manage_entity",
			{ action: "create", entity_type: "product", name: "Ephemeral Product" },
			TEST_ENV,
			authCtx
		)) as { entity?: { id: number }; next_steps?: string[] };
		expect(created.next_steps?.join("\n")).not.toMatch(/manage_[a-z_]+/);
		expect(created.next_steps?.join("\n")).toContain("client.connections.connect");
		expect(created.next_steps?.join("\n")).toContain("client.feeds.trigger");
		expect(created.next_steps?.join("\n")).toContain("kind: 'schedule'");
		expect(created.next_steps?.join("\n")).toContain("timezone: '<IANA timezone>'");
		const maybeId = created.entity?.id;
		expect(maybeId).toBeDefined();
		const id = maybeId as number;
		expect(created.next_steps?.join("\n")).toContain(`entity_ids: [${id}]`);

		await executeTool(
			"manage_entity",
			{ action: "delete", entity_id: id },
			TEST_ENV,
			authCtx
		);

		// Authoritative check that the delete landed. A non-force `delete` is a
		// SOFT delete by contract (entity-management.ts:deleteEntity) — the row
		// MUST stay present with `deleted_at` set, preserving event history. We
		// enforce that exact contract rather than loosely accepting "gone OR
		// soft-deleted": a row that vanished here would be an unexpected hard
		// delete and a real regression we want this test to catch. Asserting on
		// PG directly avoids re-running a `get` that logs an expected "not found".
		const sql = getTestDb();
		const rows = await sql<{ deleted_at: Date | null }[]>`
      SELECT deleted_at FROM entities WHERE id = ${id}
    `;
		expect(rows, "soft delete must leave the row present").toHaveLength(1);
		expect(
			rows[0].deleted_at,
			"soft delete must stamp deleted_at"
		).not.toBeNull();
	});

	// One test per registry tool, generated from the plan. Every tool is driven
	// with valid minimal args, so it MUST return a structured result — it must
	// not throw at all (an input-validation rejection on valid args is itself a
	// regression we want to catch, not tolerate).
	for (const name of Object.keys(toolPlan())) {
		it(`tool: ${name}`, async () => {
			const result = await executeTool(name, toolPlan()[name], TEST_ENV, authCtx);
			expect(result, `${name} returned undefined`).toBeDefined();
			// Some handlers report a failure in the result instead of throwing.
			const { error, success } = Object(result) as { error?: unknown; success?: unknown };
			expect(error ?? undefined, `${name} returned an error`).toBeUndefined();
			expect(success, `${name} reported failure`).not.toBe(false);
		});
	}
});
