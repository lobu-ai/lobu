/**
 * Workspace deletion and the operator's purge (docs/design/workspace-deletion.md).
 *
 * `POST /api/auth/organization/delete` hides and stops the workspace and keeps
 * its rows. An operator queues the `workspace-purge` task, which removes every
 * org-scoped row in lease-fenced batches. These tests drive the real endpoint,
 * queue the purge as the operator script does, then run the task the way the
 * queue does: claim its `runs` row, then call the handler.
 */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { materializeDueAutomationRuns } from "../../../automations/automation";
import { runAutomationScheduleOverdueNotificationSweep } from "../../../automations/schedule-overdue-notifications";
import { clearAuthCacheForTests, createAuth } from "../../../auth/index";
import { OAuthProvider } from "../../../auth/oauth/provider";
import { resolveGrantedWorkspaceTarget } from "../../../auth/oauth/workspace-grants";
import { PersonalAccessTokenService } from "../../../auth/tokens";
import { parsePgTextArray, pgTextArray } from "../../../db/client";
import { app, type Env } from "../../../index";
import { resolveDefaultOrgId } from "../../../workspace/multi-tenant";
import { createPostgresAgentConnectionStore } from "../../../lobu/stores/postgres-stores";
import { buildPublicPageModel, buildSitemapEntries } from "../../../public-pages";
import { buildEntitiesNamespace } from "../../../sandbox/namespaces/entities";
import { registerScheduledJobsTicker } from "../../../scheduled/scheduled-jobs-service";
import type { TaskScheduler } from "../../../scheduled/task-scheduler";
import { WORKSPACE_PURGE_TASK } from "../../../scheduled/task-definitions";
import { getEnvFromProcess } from "../../../utils/env";
import { initWorkspaceProvider } from "../../../workspace";
import {
	getMembershipRole,
	getOrgBySlug,
	MultiTenantProvider,
} from "../../../workspace/multi-tenant";
import {
	requestWorkspacePurge,
	runWorkspacePurgeTask,
	WORKSPACE_PURGE_BATCH_SIZE,
	WORKSPACE_PURGE_UNLINKED_TABLES,
	WorkspacePurgeLeaseLostError,
} from "../../../workspace/purge";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import {
	addUserToOrganization,
	createTestAccessToken,
	createTestAgent,
	createTestConnection,
	createTestEntity,
	createTestEvent,
	createTestOAuthClient,
	createTestOrganization,
	insertChatConnectionRow,
	ownerToolContext,
} from "../../setup/test-fixtures";
import { TestApiClient, TestWorkspace } from "../../setup/test-mcp-client";
import { post } from "../../setup/test-helpers";

const BASE = "http://localhost/api/auth";

/** A bearer token, or `{ cookie }` for a browser session cookie. */
type Credential = string | { cookie: string };

async function call(
	path: string,
	body: Record<string, unknown>,
	credential?: Credential,
): Promise<{ status: number; body: Record<string, unknown>; cookie: string | null }> {
	const auth = await createAuth(getEnvFromProcess());
	const res = await auth.handler(
		new Request(`${BASE}${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(typeof credential === "string" ? { authorization: `Bearer ${credential}` } : {}),
				...(typeof credential === "object" ? { cookie: credential.cookie } : {}),
			},
			body: JSON.stringify(body),
		}),
	);
	const parsed = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	const setCookie = res.headers.get("set-cookie");
	return { status: res.status, body: parsed, cookie: setCookie ? setCookie.split(";")[0] : null };
}

async function get(path: string, token: string): Promise<{ status: number; body: unknown }> {
	const auth = await createAuth(getEnvFromProcess());
	const res = await auth.handler(
		new Request(`${BASE}${path}`, { headers: { authorization: `Bearer ${token}` } }),
	);
	return { status: res.status, body: await res.json().catch(() => null) };
}

async function signUpOwnerWithWorkspace(label: string) {
	const signUp = await call("/sign-up/email", {
		email: `owner-${label}@workspace-purge.test`,
		password: "ownerpassword99",
		name: `Owner ${label}`,
	});
	expect(signUp.status).toBe(200);
	const token = signUp.body.token as string;
	const userId = (signUp.body.user as { id: string }).id;
	const created = await call(
		"/organization/create",
		{ name: `Purge ${label}`, slug: `purge-${label}` },
		token,
	);
	expect(created.status).toBe(200);
	return {
		token,
		userId,
		organizationId: created.body.id as string,
		slug: created.body.slug as string,
	};
}

/** Every base table with an org-scoping column, read from the live schema. */
async function orgScopedColumns(): Promise<Array<{ table: string; column: string }>> {
	const sql = getTestDb();
	const rows = await sql<{ table_name: string; column_name: string }[]>`
		SELECT c.table_name, c.column_name
		FROM information_schema.columns c
		JOIN information_schema.tables t
		  ON t.table_schema = c.table_schema AND t.table_name = c.table_name
		WHERE c.table_schema = 'public'
		  AND t.table_type = 'BASE TABLE'
		  AND c.column_name IN ('organization_id', 'organizationId')
		ORDER BY c.table_name
	`;
	return rows.map((row) => ({ table: row.table_name, column: row.column_name }));
}

async function rowCountsFor(organizationId: string): Promise<Record<string, number>> {
	const sql = getTestDb();
	const counts: Record<string, number> = {};
	for (const { table, column } of await orgScopedColumns()) {
		const [row] = await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${table}" WHERE "${column}" = $1`,
			[organizationId],
		);
		if (row.n > 0) counts[table] = row.n;
	}
	return counts;
}

/** A synthetic value of the column's type; check-constrained enums get a member. */
function syntheticValue(table: string, column: string, udt: string): string {
	if (table === "connect_tokens" && column === "auth_type") return "oauth";
	if (table === "sandboxes" && column === "provider_kind") return "vercel";
	if (udt.startsWith("_")) return "{}";
	switch (udt) {
		case "int2":
		case "int4":
		case "int8":
			return String(Math.floor(Math.random() * 1_000_000_000));
		case "bool":
			return "false";
		case "json":
		case "jsonb":
			return "{}";
		case "uuid":
			return randomUUID();
		case "timestamptz":
		case "timestamp":
			return new Date().toISOString();
		default:
			return `seed-${randomUUID().slice(0, 8)}`;
	}
}

/**
 * One row in each table the organization FK never reaches, built from the live
 * column list so the seed follows the schema. Foreign keys are suspended for
 * the seeding transaction only: the rows exist to prove the purge removes them,
 * not to model a consistent workspace.
 */
async function seedUnlinkedRows(organizationId: string): Promise<void> {
	const sql = getTestDb();
	await sql.begin(async (tx) => {
		await tx`SET LOCAL session_replication_role = replica`;
		for (const table of WORKSPACE_PURGE_UNLINKED_TABLES) {
			const columns = await tx<{ column_name: string; udt_name: string }[]>`
				SELECT column_name, udt_name FROM information_schema.columns
				WHERE table_schema = 'public' AND table_name = ${table}
				  AND is_nullable = 'NO' AND column_default IS NULL
				  AND is_generated = 'NEVER' AND is_identity = 'NO'
				  AND column_name <> 'organization_id'
			`;
			const names = ["organization_id", ...columns.map((c) => c.column_name)];
			const types = ["text", ...columns.map((c) => c.udt_name)];
			const values = [
				organizationId,
				...columns.map((c) => syntheticValue(table, c.column_name, c.udt_name)),
			];
			await tx.unsafe(
				`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(", ")})
				 VALUES (${types.map((t, i) => `$${i + 1}::${t}`).join(", ")})`,
				values,
			);
		}
	});
}

/** A realistic workspace body: bulk events with embeddings, an entity tree, runs. */
async function seedWorkspace(organizationId: string, userId: string, events: number) {
	const sql = getTestDb();
	await sql`
		INSERT INTO events (organization_id, title, payload_text, origin_id)
		SELECT ${organizationId}, 'seed ' || g, 'body ' || g, 'seed-' || g
		FROM generate_series(1, ${events}::int) g
	`;
	const parent = await createTestEntity({
		name: "Parent",
		organization_id: organizationId,
		created_by: userId,
	});
	const child = await createTestEntity({
		name: "Child",
		organization_id: organizationId,
		created_by: userId,
		parent_id: parent.id,
	});
	await createTestEntity({
		name: "Grandchild",
		organization_id: organizationId,
		created_by: userId,
		parent_id: child.id,
	});
	// A live identity association and an authorization edge: both are guarded
	// against ordinary deletes, so the purge has to retire/clear them through
	// their sanctioned paths. Seeded with triggers suspended, like any fixture
	// that skips the governed writers.
	await sql.begin(async (tx) => {
		await tx`SET LOCAL session_replication_role = replica`;
		for (const purpose of ["identity", "authorization"]) {
			const [type] = await tx<{ id: number }[]>`
				INSERT INTO entity_relationship_types (slug, name, organization_id, purpose)
				VALUES (${`seed-${purpose}`}, ${purpose}, ${organizationId}, ${purpose})
				RETURNING id
			`;
			await tx`
				INSERT INTO entity_relationships (organization_id, from_entity_id, to_entity_id, relationship_type_id, metadata)
				VALUES (${organizationId}, ${parent.id}, ${child.id}, ${type.id},
				        '{"_lobu_claims": {"manual": {}}, "_lobu_identity_decision": {"outcome": "accepted"}}'::jsonb)
			`;
		}
	});
	await createTestEvent({
		organization_id: organizationId,
		entity_id: child.id,
		content: "embedded",
		embedding: Array.from({ length: 768 }, () => 0.1),
	});
	await sql`
		INSERT INTO runs (organization_id, run_type, status)
		SELECT ${organizationId}, 'sync', 'completed' FROM generate_series(1, 3)
	`;
	await seedUnlinkedRows(organizationId);
}

async function pendingPurgeTask(organizationId: string) {
	const sql = getTestDb();
	const rows = await sql<{ id: number; organization_id: string | null }[]>`
		SELECT id, organization_id FROM runs
		WHERE run_type = 'task' AND action_key = ${WORKSPACE_PURGE_TASK}
		  AND action_input->'payload'->>'organizationId' = ${organizationId}
		  AND status = 'pending'
	`;
	return rows;
}

/** Claim the task row exactly as the runs queue does, as holder `owner`. */
async function claimPurgeTask(taskRunId: number, owner: string): Promise<void> {
	const sql = getTestDb();
	await sql`
		UPDATE runs SET status = 'claimed', claimed_at = now(), claimed_by = ${owner}
		WHERE id = ${taskRunId}
	`;
}

const LENDER_SCHEMA = { type: "object", properties: { ticker: { type: "string", title: "Ticker" } } };

/** A public workspace whose entity and relationship types others can use. */
async function seedPublicTypeLender(label: string) {
	const sql = getTestDb();
	const lender = await signUpOwnerWithWorkspace(label);
	await sql`UPDATE organization SET visibility = 'public' WHERE id = ${lender.organizationId}`;
	const [entityType] = await sql<{ id: number }[]>`
		INSERT INTO entity_types (organization_id, slug, name, description, icon, metadata_schema)
		VALUES (${lender.organizationId}, 'listed-company', 'Listed company', 'A company with public shares',
		        'building', ${sql.json(LENDER_SCHEMA)})
		RETURNING id
	`;
	const [relType] = await sql<{ id: number }[]>`
		INSERT INTO entity_relationship_types (organization_id, slug, name, is_symmetric)
		VALUES (${lender.organizationId}, 'competes-with', 'Competes with', true)
		RETURNING id
	`;
	await sql`
		INSERT INTO entity_relationship_type_rules (relationship_type_id, source_entity_type_slug, target_entity_type_slug)
		VALUES (${relType.id}, 'listed-company', 'listed-company')
	`;
	return { ...lender, entityTypeId: Number(entityType.id) };
}

/** Two records created through the real fallback onto the public type. */
async function createBorrowedPair(workspace: TestWorkspace): Promise<[number, number]> {
	const ids: number[] = [];
	for (const name of ["Alpha Corp", "Beta Corp"]) {
		const created = (await workspace.owner.entities.create({ entity_type: "listed-company", name })) as {
			entity: { id: number };
		};
		ids.push(created.entity.id);
	}
	return [ids[0], ids[1]];
}

async function deleteAndPurge(target: { organizationId: string; token: string }) {
	const deleted = await call("/organization/delete", { organizationId: target.organizationId }, target.token);
	expect(deleted.status).toBe(200);
	expect(await pendingPurgeTask(target.organizationId)).toHaveLength(0);
	const taskRunId = await requestWorkspacePurge(getTestDb(), target.organizationId);
	await claimPurgeTask(taskRunId, "test-holder");
	return runWorkspacePurgeTask(
		{ organizationId: target.organizationId },
		{ taskRunId, claimedBy: "test-holder" },
	);
}

describe("workspace purge", () => {
	const originalSecret = process.env.BETTER_AUTH_SECRET;

	// The public-page assertions resolve paths through the workspace provider.
	beforeAll(async () => {
		await initWorkspaceProvider();
	});

	beforeEach(async () => {
		await cleanupTestDatabase();
		process.env.BETTER_AUTH_SECRET = "c".repeat(64);
		clearAuthCacheForTests();
	});

	afterEach(async () => {
		const sql = getTestDb();
		await sql`DROP TRIGGER IF EXISTS test_purge_steal_lease ON events`;
		await sql`DROP FUNCTION IF EXISTS test_purge_steal_lease()`;
		await sql`DROP TRIGGER IF EXISTS test_purge_fail_edge_repoint ON entity_relationships`;
		await sql`DROP FUNCTION IF EXISTS test_purge_fail_edge_repoint()`;
		if (originalSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
		else process.env.BETTER_AUTH_SECRET = originalSecret;
		clearAuthCacheForTests();
	});

	it("removes every org-scoped row and touches no other workspace", async () => {
		const sql = getTestDb();
		const target = await signUpOwnerWithWorkspace("target");
		const bystander = await createTestOrganization();
		await addUserToOrganization(target.userId, bystander.id, "owner");
		await seedWorkspace(target.organizationId, target.userId, 50);
		await seedWorkspace(bystander.id, target.userId, 50);
		// Connector sign-ins live on the user's `account` rows, which no
		// organization key reaches. Deleting removes them; one written by a
		// request that raced the delete is left for the erase.
		const connectorAccount = (organizationId: string) => sql`
			INSERT INTO account (id, "accountId", "providerId", "userId", "refreshToken", "createdAt", "updatedAt")
			VALUES (${`grant-${organizationId}`}, ${`lobu-connector:${organizationId}:synthetic.source:1`}, 'synthetic',
			        ${target.userId}, 'synthetic-refresh', now(), now())
		`;
		await connectorAccount(bystander.id);
		const bystanderBefore = await rowCountsFor(bystander.id);

		const deleted = await call(
			"/organization/delete",
			{ organizationId: target.organizationId },
			target.token,
		);
		expect(deleted.status).toBe(200);
		expect(deleted.body.id).toBe(target.organizationId);

		// Deleting alone queues no erase and keeps the workspace's events.
		expect(await pendingPurgeTask(target.organizationId)).toHaveLength(0);
		expect((await rowCountsFor(target.organizationId)).events).toBeGreaterThan(50);
		await connectorAccount(target.organizationId);
		const taskRunId = await requestWorkspacePurge(sql, target.organizationId);
		const tasks = await pendingPurgeTask(target.organizationId);
		expect(tasks.map((task) => Number(task.id))).toEqual([taskRunId]);
		// The task row must outlive the organization it purges.
		expect(tasks[0].organization_id).toBeNull();
		const before = await rowCountsFor(target.organizationId);
		const eventsBefore = before.events;
		expect(eventsBefore).toBeGreaterThan(50);
		// The seeded tree (parent → child → grandchild) plus any platform rows.
		expect(before.entities).toBeGreaterThanOrEqual(3);
		await claimPurgeTask(tasks[0].id, "test-holder");
		const counts = await runWorkspacePurgeTask(
			{ organizationId: target.organizationId },
			{ taskRunId: tasks[0].id, claimedBy: "test-holder" },
		);
		expect(counts?.events).toBe(eventsBefore);
		expect(counts?.entities).toBe(before.entities);

		expect(await rowCountsFor(target.organizationId)).toEqual({});
		const [org] = await sql`SELECT 1 FROM organization WHERE id = ${target.organizationId}`;
		expect(org).toBeUndefined();
		expect(await rowCountsFor(bystander.id)).toEqual(bystanderBefore);
		const grants = await sql`SELECT id FROM account WHERE "providerId" = 'synthetic'`;
		expect(grants.map((grant) => grant.id)).toEqual([`grant-${bystander.id}`]);
		const logins = await sql`SELECT 1 FROM account WHERE "userId" = ${target.userId} AND "providerId" = 'credential'`;
		expect(logins).toHaveLength(1);

		const [task] = await sql`SELECT action_output FROM runs WHERE id = ${tasks[0].id}`;
		expect(task.action_output.removed.events).toBe(eventsBefore);
	});

	it("revokes workspace PATs before detaching them without revoking another workspace's PAT", async () => {
		const sql = getTestDb();
		const target = await signUpOwnerWithWorkspace("pat-scope");
		const bystander = await createTestOrganization();
		await addUserToOrganization(target.userId, bystander.id, "owner");
		const tokens = new PersonalAccessTokenService(sql);
		const targetPat = await tokens.create(target.userId, target.organizationId, "Deleted workspace");
		const bystanderPat = await tokens.create(target.userId, bystander.id, "Other workspace");
		const probe = (slug: string, token: string) => post(`/api/${slug}/query_sql`, {
			token,
			body: { sql: "SELECT 1 AS pat_scope_probe" },
		});
		expect((await probe(target.slug, targetPat.token)).status).toBe(200);
		expect((await probe(bystander.slug, bystanderPat.token)).status).toBe(200);

		const deleted = await call("/organization/delete", { organizationId: target.organizationId }, target.token);
		expect(deleted.status).toBe(200);
		await requestWorkspacePurge(sql, target.organizationId);
		const [task] = await pendingPurgeTask(target.organizationId);
		await claimPurgeTask(task.id, "pat-purge-holder");
		await runWorkspacePurgeTask(
			{ organizationId: target.organizationId },
			{ taskRunId: task.id, claimedBy: "pat-purge-holder" },
		);

		expect((await probe(bystander.slug, targetPat.token)).status).toBe(401);
		expect((await probe(bystander.slug, bystanderPat.token)).status).toBe(200);
		const [revoked] = await sql`SELECT organization_id, revoked_at FROM personal_access_tokens WHERE id = ${targetPat.id}`;
		expect(revoked.organization_id).toBeNull();
		expect(revoked.revoked_at).not.toBeNull();
		expect(await tokens.verify(bystanderPat.token)).not.toBeNull();
	});

	it("removes other workspaces' edges to its public records, stored and source-backed alike", async () => {
		const sql = getTestDb();
		const target = await signUpOwnerWithWorkspace("public-catalog");
		const reader = await createTestOrganization();
		await sql`UPDATE organization SET visibility = 'public' WHERE id = ${target.organizationId}`;
		const [sourceType] = await sql<{ id: number }[]>`
			INSERT INTO entity_types (organization_id, slug, name, backing_sql, metadata_schema)
			VALUES (${target.organizationId}, 'catalog-item', 'Catalog item', 'SELECT ''k'' AS id',
			        '{"type": "object", "x-lobu-record-key": "id"}'::jsonb)
			RETURNING id
		`;
		const publicEntity = await createTestEntity({ name: "Public record", organization_id: target.organizationId, created_by: target.userId });
		const own = await createTestEntity({ name: "Reader record", organization_id: reader.id });
		const [relType] = await sql<{ id: number }[]>`
			INSERT INTO entity_relationship_types (slug, name, organization_id)
			VALUES ('cites', 'Cites', ${reader.id}) RETURNING id
		`;
		await sql`
			INSERT INTO entity_relationships (organization_id, from_entity_id, to_entity_type_id, to_source_key, relationship_type_id)
			VALUES (${reader.id}, ${own.id}, ${sourceType.id}, 'k', ${relType.id})
		`;
		await sql`
			INSERT INTO entity_relationships (organization_id, from_entity_id, to_entity_id, relationship_type_id)
			VALUES (${reader.id}, ${own.id}, ${publicEntity.id}, ${relType.id})
		`;

		const deleted = await call("/organization/delete", { organizationId: target.organizationId }, target.token);
		expect(deleted.status).toBe(200);
		await requestWorkspacePurge(sql, target.organizationId);
		const [task] = await pendingPurgeTask(target.organizationId);
		await claimPurgeTask(task.id, "test-holder");
		await runWorkspacePurgeTask(
			{ organizationId: target.organizationId },
			{ taskRunId: task.id, claimedBy: "test-holder" },
		);

		expect(await sql`SELECT 1 FROM organization WHERE id = ${target.organizationId}`).toHaveLength(0);
		expect(await sql`SELECT 1 FROM entity_relationships WHERE organization_id = ${reader.id}`).toHaveLength(0);
		expect(await sql`SELECT 1 FROM entities WHERE id = ${own.id}`).toHaveLength(1);
	});

	it("gives workspaces that borrowed its public types their own copies before deleting them", async () => {
		const sql = getTestDb();
		const lender = await seedPublicTypeLender("type-lender");
		// A workspace that only ever used the public types.
		const borrower = await TestWorkspace.create({ name: "Type borrower" });
		const [alpha, beta] = await createBorrowedPair(borrower);
		const link = (await borrower.owner.entities.link({
			from_entity_id: alpha,
			to_entity_id: beta,
			relationship_type_slug: "competes-with",
		})) as { relationship: { id: number } };
		// The lender deletes and recreates its relationship type; the borrower's
		// edge on the deleted one stays live, and linking the same pair again
		// lands on the new one. Both edges move in one batch onto one copy.
		await sql`
			UPDATE entity_relationship_types SET status = 'archived', deleted_at = now()
			WHERE organization_id = ${lender.organizationId} AND slug = 'competes-with'
		`;
		const [recreated] = await sql<{ id: number }[]>`
			INSERT INTO entity_relationship_types (organization_id, slug, name, is_symmetric)
			VALUES (${lender.organizationId}, 'competes-with', 'Competes with', true)
			RETURNING id
		`;
		await sql`
			INSERT INTO entity_relationship_type_rules (relationship_type_id, source_entity_type_slug, target_entity_type_slug)
			VALUES (${recreated.id}, 'listed-company', 'listed-company')
		`;
		const relink = (await borrower.owner.entities.link({
			from_entity_id: alpha,
			to_entity_id: beta,
			relationship_type_slug: "competes-with",
		})) as { relationship: { id: number } };
		expect(relink.relationship.id).not.toBe(link.relationship.id);
		const retired = (await borrower.owner.entities.create({ entity_type: "listed-company", name: "Retired" })) as {
			entity: { id: number };
		};
		await sql`UPDATE entities SET deleted_at = now() WHERE id = ${retired.entity.id}`;
		const [before] = await sql`SELECT entity_type_id FROM entities WHERE id = ${alpha}`;
		expect(Number(before.entity_type_id)).toBe(lender.entityTypeId);

		// A workspace that borrowed first and later defined the same keys itself:
		// it keeps its own types, and the edge already present on its own type
		// retires the borrowed duplicate instead of colliding with it.
		const adopter = await TestWorkspace.create({ name: "Type adopter" });
		const [gamma, delta] = await createBorrowedPair(adopter);
		const borrowedLink = (await adopter.owner.entities.link({
			from_entity_id: gamma,
			to_entity_id: delta,
			relationship_type_slug: "competes-with",
		})) as { relationship: { id: number } };
		const [adopterType] = await sql<{ id: number }[]>`
			INSERT INTO entity_types (organization_id, slug, name)
			VALUES (${adopter.org.id}, 'listed-company', 'Own listed company') RETURNING id
		`;
		const [adopterRelType] = await sql<{ id: number }[]>`
			INSERT INTO entity_relationship_types (organization_id, slug, name)
			VALUES (${adopter.org.id}, 'competes-with', 'Own competes with') RETURNING id
		`;
		const ownLink = (await adopter.owner.entities.link({
			from_entity_id: gamma,
			to_entity_id: delta,
			relationship_type_slug: "competes-with",
		})) as { relationship: { id: number } };
		expect(ownLink.relationship.id).not.toBe(borrowedLink.relationship.id);

		// The delete hands the types over at once: with nothing erased, the
		// borrower still creates and finds records of the type it borrowed.
		const deleted = await call("/organization/delete", { organizationId: lender.organizationId }, lender.token);
		expect(deleted.status).toBe(200);
		expect(await sql`SELECT 1 FROM entity_types WHERE organization_id = ${lender.organizationId}`).not.toHaveLength(0);
		const later = (await borrower.owner.entities.create({ entity_type: "listed-company", name: "Later Corp" })) as {
			entity: { id: number };
		};
		const found = (await borrower.owner.entities.list({ entity_type: "listed-company" })) as {
			entities: { id: number }[];
		};
		expect(found.entities.map((row) => Number(row.id)).sort()).toEqual([alpha, beta, later.entity.id].sort());

		await deleteAndPurge(lender);

		expect(await sql`SELECT 1 FROM organization WHERE id = ${lender.organizationId}`).toHaveLength(0);
		expect(await sql`SELECT 1 FROM entity_types WHERE organization_id = ${lender.organizationId}`).toHaveLength(0);
		expect(
			await sql`SELECT 1 FROM entity_relationship_types WHERE organization_id = ${lender.organizationId}`,
		).toHaveLength(0);

		const copies = await sql`
			SELECT id, name, description, icon, metadata_schema FROM entity_types
			WHERE organization_id = ${borrower.org.id} AND slug = 'listed-company'
		`;
		expect(copies).toHaveLength(1);
		expect(copies[0]).toMatchObject({
			name: "Listed company",
			description: "A company with public shares",
			icon: "building",
			metadata_schema: LENDER_SCHEMA,
		});
		const borrowerEntities = await sql`
			SELECT DISTINCT entity_type_id FROM entities WHERE id IN (${alpha}, ${beta}, ${retired.entity.id})
		`;
		expect(borrowerEntities.map((row) => Number(row.entity_type_id))).toEqual([Number(copies[0].id)]);
		const relCopies = await sql`
			SELECT id, name, is_symmetric FROM entity_relationship_types
			WHERE organization_id = ${borrower.org.id} AND slug = 'competes-with'
		`;
		expect(relCopies).toHaveLength(1);
		expect(relCopies[0]).toMatchObject({ name: "Competes with", is_symmetric: true });
		const rules = await sql`
			SELECT source_entity_type_slug, target_entity_type_slug FROM entity_relationship_type_rules
			WHERE relationship_type_id = ${relCopies[0].id} AND deleted_at IS NULL
		`;
		expect(rules).toEqual([{ source_entity_type_slug: "listed-company", target_entity_type_slug: "listed-company" }]);
		// One edge per pair stays live: the one on the type the lender kept.
		const borrowerEdges = await sql`
			SELECT id, relationship_type_id, deleted_at FROM entity_relationships
			WHERE organization_id = ${borrower.org.id} ORDER BY id
		`;
		expect(borrowerEdges.map((row) => Number(row.relationship_type_id))).toEqual([
			Number(relCopies[0].id),
			Number(relCopies[0].id),
		]);
		const borrowerById = new Map(borrowerEdges.map((row) => [Number(row.id), row.deleted_at]));
		expect(borrowerById.get(link.relationship.id)).not.toBeNull();
		expect(borrowerById.get(relink.relationship.id)).toBeNull();

		expect(await sql`SELECT 1 FROM entity_types WHERE organization_id = ${adopter.org.id}`).toHaveLength(1);
		const adopterEntities = await sql`SELECT DISTINCT entity_type_id FROM entities WHERE id IN (${gamma}, ${delta})`;
		expect(adopterEntities.map((row) => Number(row.entity_type_id))).toEqual([adopterType.id]);
		expect(
			await sql`SELECT 1 FROM entity_relationship_types WHERE organization_id = ${adopter.org.id}`,
		).toHaveLength(1);
		const adopterEdges = await sql`
			SELECT id, relationship_type_id, deleted_at FROM entity_relationships
			WHERE organization_id = ${adopter.org.id} ORDER BY id
		`;
		expect(adopterEdges).toHaveLength(2);
		expect(adopterEdges.map((row) => Number(row.relationship_type_id))).toEqual([adopterRelType.id, adopterRelType.id]);
		const byId = new Map(adopterEdges.map((row) => [Number(row.id), row.deleted_at]));
		expect(byId.get(borrowedLink.relationship.id)).not.toBeNull();
		expect(byId.get(ownLink.relationship.id)).toBeNull();
	});

	it.each(["from", "to", "virtual"] as const)("rehomes private relationships with a retired %s endpoint", async (deletedSide) => {
		const sql = getTestDb();
		const lender = await seedPublicTypeLender(`private-type-lender-${deletedSide}`);
		const borrower = await TestWorkspace.create({ name: "Private type borrower" });
		const peer = await TestWorkspace.create({ name: "Private peer", visibility: "private" });
		const [from] = await createBorrowedPair(borrower);
		let to: number | string;
		let sourceTypeId: number | undefined;
		if (deletedSide === "virtual") {
			await peer.owner.entity_schema.createType({
				slug: "listed-company", name: "Live companies",
				backing: { sql: "SELECT 'k1' AS id, 'Live company' AS name" },
				metadata_schema: { type: "object", "x-lobu-record-key": "id" },
			});
			const [type] = await sql`SELECT id FROM entity_types WHERE organization_id = ${peer.org.id} AND slug = 'listed-company'`;
			sourceTypeId = Number(type.id);
			to = "k1";
		} else {
			[to] = await createBorrowedPair(peer);
		}
		const userId = borrower.users.owner.id;
		await addUserToOrganization(userId, peer.org.id, "member");
		const account = buildEntitiesNamespace({
			...ownerToolContext(borrower.org.id, userId),
			allowCrossOrg: true,
			scopedToOrg: false,
			grantedOrganizationIds: [borrower.org.id, peer.org.id],
		}, {} as Env);
		const { relationship } = await account.link({
			from_entity_id: from,
			to_entity_id: to,
			to_entity_type: sourceTypeId,
			relationship_type_slug: "competes-with",
			metadata: { memo: "Private annotation" },
		});
		const relationshipId = Number(relationship.id);
		if (typeof to === "string") {
			await peer.owner.entity_schema.manage({ schema_type: "entity_type", action: "delete", slug: "listed-company" });
		} else {
			const endpoint = deletedSide === "from" ? borrower : peer;
			await endpoint.owner.entities.delete({ entity_id: deletedSide === "from" ? from : to });
		}
		const [retained] = await sql`
			SELECT r.metadata, r.deleted_at, t.organization_id AS type_owner
			FROM entity_relationships r JOIN entity_relationship_types t ON t.id = r.relationship_type_id
			WHERE r.id = ${relationshipId}
		`;
		expect(retained).toMatchObject({
			deleted_at: null,
			type_owner: lender.organizationId,
			metadata: { _lobu_claims: { manual: { private_target: peer.org.id } } },
		});

		await deleteAndPurge(lender);

		expect(await sql`SELECT 1 FROM organization WHERE id = ${lender.organizationId}`).toHaveLength(0);
		const [rehomed] = await sql`
			SELECT r.organization_id, r.from_entity_id, r.to_entity_id, r.to_entity_type_id, r.to_source_key, r.metadata, r.deleted_at,
			       t.organization_id AS type_owner, t.slug, t.purpose
			FROM entity_relationships r JOIN entity_relationship_types t ON t.id = r.relationship_type_id
			WHERE r.id = ${relationshipId}
		`;
		expect(rehomed).toMatchObject({
			organization_id: borrower.org.id,
			from_entity_id: from,
			to_entity_id: typeof to === "number" ? to : null,
			to_entity_type_id: sourceTypeId ?? null,
			to_source_key: typeof to === "string" ? to : null,
			metadata: retained.metadata,
			deleted_at: null,
			type_owner: borrower.org.id,
			slug: "competes-with",
			purpose: null,
		});
		expect((await account.listLinks({ entity_id: deletedSide === "from" ? to : from })).relationships).toEqual([]);
		// Rehoming retained history must not permit restoring an edge to a dead endpoint.
		await sql`UPDATE entity_relationships SET deleted_at = now() WHERE id = ${relationshipId}`;
		await expect(sql`UPDATE entity_relationships SET deleted_at = NULL WHERE id = ${relationshipId}`)
			.rejects.toThrow(/ordinary endpoints and type/);
	});

	it("leaves the workspace live when borrowed types cannot be copied", async () => {
		const sql = getTestDb();
		const lender = await seedPublicTypeLender("type-lender-retry");
		const borrower = await TestWorkspace.create({ name: "Type borrower retry" });
		const [alpha, beta] = await createBorrowedPair(borrower);
		await borrower.owner.entities.link({
			from_entity_id: alpha,
			to_entity_id: beta,
			relationship_type_slug: "competes-with",
		});

		// The edge repoint fails after the entity copies were written.
		await sql.unsafe(`
			CREATE FUNCTION test_purge_fail_edge_repoint() RETURNS trigger AS $$
			BEGIN
				RAISE EXCEPTION 'test-injected repoint failure';
			END;
			$$ LANGUAGE plpgsql
		`);
		await sql.unsafe(`
			CREATE TRIGGER test_purge_fail_edge_repoint BEFORE UPDATE OF relationship_type_id ON entity_relationships
			FOR EACH ROW EXECUTE FUNCTION test_purge_fail_edge_repoint()
		`);
		const failed = await call("/organization/delete", { organizationId: lender.organizationId }, lender.token);
		expect(failed.status).toBe(500);
		expect((await getOrgBySlug(lender.slug))?.id).toBe(lender.organizationId);
		const [untouched] = await sql`SELECT entity_type_id FROM entities WHERE id = ${alpha}`;
		expect(Number(untouched.entity_type_id)).toBe(lender.entityTypeId);

		await sql`DROP TRIGGER test_purge_fail_edge_repoint ON entity_relationships`;
		const again = await call("/organization/delete", { organizationId: lender.organizationId }, lender.token);
		expect(again.status).toBe(200);
		const [moved] = await sql`
			SELECT t.organization_id FROM entities e JOIN entity_types t ON t.id = e.entity_type_id WHERE e.id = ${alpha}
		`;
		expect(moved.organization_id).toBe(borrower.org.id);
	});

	it("erases only when an operator runs the script, and again after the task gave up", async () => {
		const sql = getTestDb();
		const target = await signUpOwnerWithWorkspace("operator");
		const live = await createTestOrganization();
		await seedWorkspace(target.organizationId, target.userId, 5);
		const script = fileURLToPath(new URL("../../../../scripts/purge-deleted-workspace.ts", import.meta.url));
		const run = (...args: string[]) => {
			const result = spawnSync("bun", [script, ...args], { encoding: "utf8", env: process.env });
			const json = result.stdout.indexOf("{\n");
			return {
				status: result.status,
				stderr: result.stderr,
				output: json < 0 ? null : JSON.parse(result.stdout.slice(json)),
			};
		};

		// A live workspace is refused, whoever asks.
		const refused = run("--organization", target.organizationId, "--execute");
		expect(refused.status).not.toBe(0);
		expect(refused.stderr).toContain("is not deleted");
		expect(run("--organization", "no-such-workspace", "--execute").status).not.toBe(0);

		const deleted = await call("/organization/delete", { organizationId: target.organizationId }, target.token);
		expect(deleted.status).toBe(200);
		const kept = await rowCountsFor(target.organizationId);

		const listed = run().output.deleted_workspaces as { id: string; purge_run_id: number | null }[];
		expect(listed.map((row) => row.id)).toEqual([target.organizationId]);
		expect(listed.map((row) => row.id)).not.toContain(live.id);
		expect(listed[0].purge_run_id).toBeNull();
		const preview = run("--organization", target.organizationId);
		expect(preview.output).toMatchObject({ queued: false, would_erase: { events: kept.events, entities: kept.entities } });
		expect(await pendingPurgeTask(target.organizationId)).toHaveLength(0);

		const first = run("--organization", target.organizationId, "--execute").output.run_id as number;
		// Queued once however often it is asked for.
		expect(Number(run("--organization", target.organizationId, "--execute").output.run_id)).toBe(Number(first));
		await sql`UPDATE runs SET status = 'failed' WHERE id = ${first}`;
		const second = run("--organization", target.organizationId, "--execute").output.run_id as number;
		expect(Number(second)).not.toBe(Number(first));
		await claimPurgeTask(second, "test-holder");
		await runWorkspacePurgeTask(
			{ organizationId: target.organizationId },
			{ taskRunId: Number(second), claimedBy: "test-holder" },
		);
		expect(await rowCountsFor(target.organizationId)).toEqual({});

		// An erase that stopped after the workspace row went can still resume.
		await sql`UPDATE runs SET status = 'failed' WHERE id = ${second}`;
		expect(run("--organization", target.organizationId, "--execute").output).toMatchObject({ queued: true, workspace: null });
	});

	it("keeps an OAuth registration other workspaces use and deletes one only it used", async () => {
		const sql = getTestDb();
		const target = await signUpOwnerWithWorkspace("oauth-home");
		const other = await createTestOrganization();
		await addUserToOrganization(target.userId, other.id, "owner");
		const provider = new OAuthProvider(sql, "http://localhost", true);
		const shared = await createTestOAuthClient({
			client_name: "Shared registration",
			grant_types: ["authorization_code", "urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],
		});
		const historic = await createTestOAuthClient({ client_name: "Historic registration" });
		const solo = await createTestOAuthClient({ client_name: "Solo registration" });
		// A registration is homed in the first workspace that authorizes it; a
		// later workspace only adds grants.
		for (const client of [shared, historic, solo]) {
			await provider.clientsStore.touchClientActivity({
				clientId: client.client_id,
				organizationId: target.organizationId,
				userId: target.userId,
			});
		}
		await provider.clientsStore.touchClientActivity({
			clientId: shared.client_id,
			organizationId: other.id,
			userId: target.userId,
		});
		const homes = await sql`
			SELECT DISTINCT organization_id FROM oauth_clients
			WHERE id IN (${shared.client_id}, ${historic.client_id}, ${solo.client_id})
		`;
		expect(homes.map((row) => row.organization_id)).toEqual([target.organizationId]);

		const targetToken = await createTestAccessToken(target.userId, target.organizationId, shared.client_id);
		const otherToken = await createTestAccessToken(target.userId, other.id, shared.client_id);
		const bothToken = await createTestAccessToken(target.userId, other.id, shared.client_id, {
			grantedOrganizationIds: [other.id, target.organizationId],
		});
		await createTestAccessToken(target.userId, target.organizationId, historic.client_id);
		await createTestAccessToken(target.userId, target.organizationId, solo.client_id);
		// One grant bound to the deleted workspace and one for the other workspace
		// that also names it, as an authorization code and as a device code.
		const grants = [
			{ primary: target.organizationId, granted: [target.organizationId] },
			{ primary: other.id, granted: [other.id, target.organizationId] },
		];
		for (const grant of grants) {
			await provider.createAuthorizationCode(
				{
					client_id: shared.client_id,
					redirect_uri: shared.redirect_uris[0],
					response_type: "code",
					code_challenge: "synthetic-challenge",
					code_challenge_method: "S256",
					scope: "mcp:read",
					resource: "http://localhost/mcp",
				},
				target.userId,
				grant.primary,
				grant.granted,
			);
			const device = await provider.createDeviceAuthorization(shared.client_id, undefined, "mcp:read", "http://localhost/mcp");
			if ("error" in device) throw new Error(device.error);
			expect(await provider.claimDeviceCodeForUser(device.user_code, target.userId)).toBeTruthy();
			expect(
				await provider.approveDeviceCode(device.user_code, target.userId, grant.primary, 'mcp:read', grant.granted),
			).toBe(device.user_code);
		}
		await sql`
			INSERT INTO mcp_sessions (
				session_id, user_id, client_id, organization_id, member_role,
				is_authenticated, scoped_to_org, expires_at
			) VALUES
				('purge-oauth-target-session', ${target.userId}, ${shared.client_id}, ${target.organizationId},
				 'owner', true, true, NOW() + INTERVAL '1 hour'),
				('purge-oauth-other-session', ${target.userId}, ${shared.client_id}, ${other.id},
				 'owner', true, true, NOW() + INTERVAL '1 hour')
		`;
		await sql`
			INSERT INTO events (organization_id, title, payload_text, origin_id, client_id)
			SELECT org.id, 'call ' || g, 'body ' || g, 'oauth-' || org.id || '-' || g, ${shared.client_id}
			FROM (VALUES (${target.organizationId}), (${other.id})) AS org(id), generate_series(1, 3) g
		`;
		// No live grant outside the deleted workspace, only another workspace's
		// past events.
		await sql`
			INSERT INTO events (organization_id, title, payload_text, origin_id, client_id)
			VALUES
				(${target.organizationId}, 'solo call', 'body', 'oauth-solo', ${solo.client_id}),
				(${other.id}, 'historic call', 'body', 'oauth-historic', ${historic.client_id})
		`;

		const deleted = await call("/organization/delete", { organizationId: target.organizationId }, target.token);
		expect(deleted.status).toBe(200);
		await requestWorkspacePurge(sql, target.organizationId);
		const [task] = await pendingPurgeTask(target.organizationId);
		await claimPurgeTask(task.id, "test-holder");
		const counts = await runWorkspacePurgeTask(
			{ organizationId: target.organizationId },
			{ taskRunId: task.id, claimedBy: "test-holder" },
		);
		expect(await sql`SELECT 1 FROM organization WHERE id = ${target.organizationId}`).toHaveLength(0);

		// The other workspace keeps the registration, its grants, its session and
		// the attribution of its events. Only the deleted workspace's entry in a
		// multi-workspace grant is gone.
		const [registration] = await sql`
			SELECT organization_id FROM oauth_clients WHERE id = ${shared.client_id}
		`;
		const otherAuth = await provider.verifyAccessToken(otherToken.token);
		const bothAuth = await provider.verifyAccessToken(bothToken.token);
		const [{ attributed }] = await sql`
			SELECT count(*)::int AS attributed FROM events
			WHERE organization_id = ${other.id} AND client_id = ${shared.client_id}
		`;
		const [historicRegistration] = await sql`
			SELECT r.organization_id, e.client_id AS event_client_id
			FROM events e LEFT JOIN oauth_clients r ON r.id = ${historic.client_id}
			WHERE e.origin_id = 'oauth-historic'
		`;
		const keptSessions = await sql`
			SELECT session_id FROM mcp_sessions WHERE client_id = ${shared.client_id}
		`;
		const keptCodes = await sql`
			SELECT granted_organization_ids FROM oauth_authorization_codes WHERE client_id = ${shared.client_id}
			UNION ALL
			SELECT granted_organization_ids FROM oauth_device_codes WHERE client_id = ${shared.client_id}
		`;
		expect({
			registration: registration ? { home: registration.organization_id } : "deleted",
			otherTokenGrants: otherAuth?.grantedOrganizationIds ?? "rejected",
			bothTokenGrants: bothAuth?.grantedOrganizationIds ?? "rejected",
			otherEventsAttributed: attributed,
			sessions: keptSessions.map((row) => row.session_id),
			codeGrants: keptCodes.map((row) => parsePgTextArray(row.granted_organization_ids as string | null)),
			historic: historicRegistration,
		}).toEqual({
			registration: { home: null },
			otherTokenGrants: [other.id],
			bothTokenGrants: [other.id],
			otherEventsAttributed: 3,
			sessions: ["purge-oauth-other-session"],
			codeGrants: [[other.id], [other.id]],
			historic: { organization_id: null, event_client_id: historic.client_id },
		});
		// The kept token still opens the other workspace through the live path.
		const reachable = await resolveGrantedWorkspaceTarget({
			sql,
			userId: target.userId,
			grantedOrganizationIds: otherAuth?.grantedOrganizationIds ?? [],
			slugOrId: other.id,
		});
		expect(reachable?.id).toBe(other.id);

		// Nothing still grants the deleted workspace: no live token is bound to
		// it or names it, and no code or session for it survives.
		const namesTarget = sql`(
			organization_id = ${target.organizationId}
			OR granted_organization_ids @> ${pgTextArray([target.organizationId])}::text[]
		)`;
		expect(await provider.verifyAccessToken(targetToken.token)).toBeNull();
		expect(await sql`SELECT id FROM oauth_tokens WHERE revoked_at IS NULL AND ${namesTarget}`).toHaveLength(0);
		expect(await sql`SELECT code FROM oauth_authorization_codes WHERE ${namesTarget}`).toHaveLength(0);
		expect(await sql`SELECT device_code FROM oauth_device_codes WHERE ${namesTarget}`).toHaveLength(0);
		expect(
			await sql`SELECT session_id FROM mcp_sessions WHERE organization_id = ${target.organizationId}`,
		).toHaveLength(0);

		// The registration only the deleted workspace used goes with it.
		expect(await sql`SELECT 1 FROM oauth_clients WHERE id = ${solo.client_id}`).toHaveLength(0);
		expect(await sql`SELECT 1 FROM oauth_tokens WHERE client_id = ${solo.client_id}`).toHaveLength(0);
		expect(counts).toMatchObject({ oauth_clients: 1, oauth_clients_detached: 2 });
	});

	it("resumes after losing its lease mid-batch and completes", async () => {
		const sql = getTestDb();
		const target = await signUpOwnerWithWorkspace("resume");
		await seedWorkspace(target.organizationId, target.userId, WORKSPACE_PURGE_BATCH_SIZE + 500);

		const deleted = await call(
			"/organization/delete",
			{ organizationId: target.organizationId },
			target.token,
		);
		expect(deleted.status).toBe(200);
		await requestWorkspacePurge(sql, target.organizationId);
		const [task] = await pendingPurgeTask(target.organizationId);

		// Another holder takes the lease while the first events batch runs: the
		// batch that observed the steal commits, the next one must not.
		await sql.unsafe(`
			CREATE FUNCTION test_purge_steal_lease() RETURNS trigger AS $$
			BEGIN
				UPDATE runs SET claimed_by = 'second-holder' WHERE id = ${task.id};
				RETURN NULL;
			END;
			$$ LANGUAGE plpgsql
		`);
		await sql.unsafe(`
			CREATE TRIGGER test_purge_steal_lease AFTER DELETE ON events
			FOR EACH STATEMENT EXECUTE FUNCTION test_purge_steal_lease()
		`);
		await claimPurgeTask(task.id, "first-holder");
		await expect(
			runWorkspacePurgeTask({ organizationId: target.organizationId }, { taskRunId: task.id, claimedBy: "first-holder" }),
		).rejects.toBeInstanceOf(WorkspacePurgeLeaseLostError);

		const [{ remaining }] = await sql`
			SELECT count(*)::int AS remaining FROM events WHERE organization_id = ${target.organizationId}
		`;
		// Exactly one batch committed before the steal was noticed.
		expect(remaining).toBeGreaterThan(500);
		expect(remaining).toBeLessThan(WORKSPACE_PURGE_BATCH_SIZE);
		await sql`DROP TRIGGER test_purge_steal_lease ON events`;

		// The retry claims the same row again and finishes the job.
		await claimPurgeTask(task.id, "retry-holder");
		const counts = await runWorkspacePurgeTask(
			{ organizationId: target.organizationId },
			{ taskRunId: task.id, claimedBy: "retry-holder" },
		);
		expect(counts?.events).toBe(remaining + WORKSPACE_PURGE_BATCH_SIZE);
		const [progress] = await sql`SELECT action_output FROM runs WHERE id = ${task.id}`;
		expect(progress.action_output.removed.events).toBe(counts?.events);
		expect(await rowCountsFor(target.organizationId)).toEqual({});

		// A further retry after the organization row is gone is a clean no-op.
		await claimPurgeTask(task.id, "late-holder");
		expect(
			await runWorkspacePurgeTask({ organizationId: target.organizationId }, { taskRunId: task.id, claimedBy: "late-holder" }),
		).toEqual(counts);
	});

	it("refuses to purge a workspace nobody asked to delete", async () => {
		const sql = getTestDb();
		const org = await createTestOrganization();
		const [task] = await sql<{ id: number }[]>`
			INSERT INTO runs (run_type, queue_name, action_key, status, claimed_by, claimed_at)
			VALUES ('task', 'task:workspace-purge', ${WORKSPACE_PURGE_TASK}, 'claimed', 'holder', now())
			RETURNING id
		`;
		expect(
			await runWorkspacePurgeTask({ organizationId: org.id }, { taskRunId: task.id, claimedBy: "holder" }),
		).toBeNull();
		const [still] = await sql`SELECT 1 AS ok FROM organization WHERE id = ${org.id}`;
		expect(still.ok).toBe(1);
	});

	it("keeps owner-only and personal-workspace refusals", async () => {
		const sql = getTestDb();
		const target = await signUpOwnerWithWorkspace("refusals");
		const memberSignUp = await call("/sign-up/email", {
			email: "member-refusals@workspace-purge.test",
			password: "memberpassword99",
			name: "Member",
		});
		const memberId = (memberSignUp.body.user as { id: string }).id;
		await addUserToOrganization(memberId, target.organizationId, "admin");

		const byAdmin = await call(
			"/organization/delete",
			{ organizationId: target.organizationId },
			memberSignUp.body.token as string,
		);
		expect(byAdmin.status).toBe(403);

		await sql`
			UPDATE organization
			SET metadata = jsonb_build_object('personal_org_for_user_id', ${target.userId}::text)::text
			WHERE id = ${target.organizationId}
		`;
		const personal = await call(
			"/organization/delete",
			{ organizationId: target.organizationId },
			target.token,
		);
		expect(personal.status).toBe(403);
		expect(personal.body.code).toBe("PERSONAL_ORGANIZATION_CANNOT_BE_DELETED");
		expect(await pendingPurgeTask(target.organizationId)).toHaveLength(0);
	});

	it("refuses a client-supplied deletion marker on create and update", async () => {
		const sql = getTestDb();
		const target = await signUpOwnerWithWorkspace("injection");
		const adminSignUp = await call("/sign-up/email", {
			email: "admin-injection@workspace-purge.test",
			password: "adminpassword99",
			name: "Admin",
		});
		const adminToken = adminSignUp.body.token as string;
		const adminId = (adminSignUp.body.user as { id: string }).id;
		await addUserToOrganization(adminId, target.organizationId, "admin");

		const refusedDelete = await call(
			"/organization/delete",
			{ organizationId: target.organizationId },
			adminToken,
		);
		expect(refusedDelete.status).toBe(403);
		const injected = await call(
			"/organization/update",
			{
				organizationId: target.organizationId,
				data: { metadata: { deletion_requested_at: "2026-01-01T00:00:00.000Z" } },
			},
			adminToken,
		);
		expect(injected.status).toBe(400);
		expect(injected.body.code).toBe("ORGANIZATION_METADATA_KEY_RESERVED");
		const injectedBy = await call(
			"/organization/update",
			{
				organizationId: target.organizationId,
				data: { metadata: { deletion_requested_by: adminId } },
			},
			adminToken,
		);
		expect(injectedBy.status).toBe(400);
		const [org] = await sql`
			SELECT metadata FROM organization WHERE id = ${target.organizationId}
		`;
		expect(String(org.metadata ?? "")).not.toContain("deletion_requested");
		expect(await getOrgBySlug(target.slug)).not.toBeNull();

		const created = await call(
			"/organization/create",
			{
				name: "Born deleting",
				slug: "purge-born-deleting",
				metadata: { deletion_requested_at: "2026-01-01T00:00:00.000Z" },
			},
			adminToken,
		);
		expect(created.status).toBe(400);
		const born = await sql`SELECT 1 FROM organization WHERE slug = 'purge-born-deleting'`;
		expect(born).toHaveLength(0);

		// An ordinary metadata update still goes through.
		const ordinary = await call(
			"/organization/update",
			{ organizationId: target.organizationId, data: { metadata: { theme: "dark" } } },
			adminToken,
		);
		expect(ordinary.status).toBe(200);
	});

	it("refuses org-scoped Better Auth endpoints before they mutate anything", async () => {
		const sql = getTestDb();
		const target = await signUpOwnerWithWorkspace("scoped");
		const live = await createTestOrganization();
		const adminSignUp = await call("/sign-up/email", {
			email: "admin-scoped@workspace-purge.test",
			password: "adminpassword99",
			name: "Admin",
		});
		const adminToken = adminSignUp.body.token as string;
		const adminId = (adminSignUp.body.user as { id: string }).id;
		await addUserToOrganization(adminId, target.organizationId, "admin");
		await addUserToOrganization(adminId, live.id, "member");
		const plainSignUp = await call("/sign-up/email", {
			email: "plain-scoped@workspace-purge.test",
			password: "plainpassword99",
			name: "Plain",
		});
		const plainMemberId = await addUserToOrganization(
			(plainSignUp.body.user as { id: string }).id,
			target.organizationId,
			"member",
		);
		const invitationId = "invitation-workspace-purge-scoped";
		await sql`
			INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "inviterId")
			VALUES (${invitationId}, ${target.organizationId}, 'invitee-scoped@workspace-purge.test',
				'member', 'pending', now() + interval '1 day', ${target.userId})
		`;
		const inviteeSignUp = await call("/sign-up/email", {
			email: "invitee-scoped@workspace-purge.test",
			password: "inviteepassword99",
			name: "Invitee",
		});
		const inviteeToken = inviteeSignUp.body.token as string;
		const inviteeId = (inviteeSignUp.body.user as { id: string }).id;

		const activated = await call(
			"/organization/set-active",
			{ organizationId: target.organizationId },
			adminToken,
		);
		expect(activated.status).toBe(200);
		const deleted = await call(
			"/organization/delete",
			{ organizationId: target.organizationId },
			target.token,
		);
		expect(deleted.status).toBe(200);
		// The request moved every session off the workspace, not only the owner's.
		const activeOrgs = async () =>
			(
				await sql<{ activeOrganizationId: string | null }[]>`
					SELECT "activeOrganizationId" FROM session WHERE "userId" = ${adminId}
				`
			).map((row) => row.activeOrganizationId);
		expect(await activeOrgs()).toEqual([null]);
		// A session that set the workspace active concurrently with the request
		// can still point at it; every fallback below must refuse it.
		await sql`
			UPDATE session SET "activeOrganizationId" = ${target.organizationId}
			WHERE "userId" = ${adminId}
		`;

		const memberRows = async () =>
			sql<{ userId: string; role: string }[]>`
				SELECT "userId", role FROM member
				WHERE "organizationId" = ${target.organizationId} ORDER BY "userId"
			`;
		const membersBefore = await memberRows();

		// Named by id, by slug, and through the session's active organization.
		expect(
			(await get(`/organization/list-members?organizationId=${target.organizationId}`, adminToken))
				.status,
		).toBe(404);
		expect(
			(await get(`/organization/list-members?organizationSlug=${target.slug}`, adminToken)).status,
		).toBe(404);
		expect((await get("/organization/list-members", adminToken)).status).toBe(404);
		expect((await get("/organization/get-full-organization", adminToken)).status).toBe(404);

		const invite = await call(
			"/organization/invite-member",
			{
				organizationId: target.organizationId,
				email: "late-invitee@workspace-purge.test",
				role: "member",
			},
			adminToken,
		);
		expect(invite.status).toBe(404);
		for (const credential of [adminToken, { cookie: adminSignUp.cookie as string }]) {
			const roleChange = await call(
				"/organization/update-member-role",
				{ memberId: plainMemberId, role: "admin" },
				credential,
			);
			expect(roleChange.status).toBe(404);
		}
		const removal = await call(
			"/organization/remove-member",
			{ memberIdOrEmail: plainMemberId, organizationId: target.organizationId },
			adminToken,
		);
		expect(removal.status).toBe(404);
		const left = await call(
			"/organization/leave",
			{ organizationId: target.organizationId },
			adminToken,
		);
		expect(left.status).toBe(404);
		expect(await memberRows()).toEqual(membersBefore);
		const invitations = await sql`
			SELECT email, status FROM invitation WHERE "organizationId" = ${target.organizationId}
		`;
		expect(invitations).toEqual([
			{ email: "invitee-scoped@workspace-purge.test", status: "pending" },
		]);

		// An invitation into the deleting workspace can be neither read nor accepted.
		expect((await get(`/organization/get-invitation?id=${invitationId}`, inviteeToken)).status).toBe(
			404,
		);
		const accepted = await call("/organization/accept-invitation", { invitationId }, inviteeToken);
		expect(accepted.status).toBe(404);
		const inviteeMembership = await sql`
			SELECT 1 FROM member WHERE "userId" = ${inviteeId}
				AND "organizationId" = ${target.organizationId}
		`;
		expect(inviteeMembership).toHaveLength(0);

		// A selector the endpoint ignores does not hide the active organization
		// it acts on: the update and the email removal both act on it.
		for (const smuggled of [
			{ path: "/organization/update", body: { memberId: plainMemberId } },
			{ path: "/organization/update", body: { organizationSlug: live.slug } },
			{ path: `/organization/update?organizationId=${live.id}`, body: {} },
		]) {
			const smuggledUpdate = await call(
				smuggled.path,
				{ ...smuggled.body, data: { metadata: { theme: "dark" } } },
				adminToken,
			);
			expect(smuggledUpdate.status).toBe(404);
		}
		const removalByEmail = await call(
			"/organization/remove-member",
			{ memberIdOrEmail: "plain-scoped@workspace-purge.test" },
			adminToken,
		);
		expect(removalByEmail.status).toBe(404);
		expect(await memberRows()).toEqual(membersBefore);
		const [marker] = await sql`
			SELECT (metadata)::jsonb ->> 'deletion_requested_at' AS requested_at
			FROM organization WHERE id = ${target.organizationId}
		`;
		expect(marker.requested_at).not.toBeNull();

		// set-active with no target falls back to the deleting workspace too.
		expect((await call("/organization/set-active", {}, adminToken)).status).toBe(404);
		expect(await activeOrgs()).toEqual([target.organizationId]);

		// Switching away and clearing still work; switching back is refused and
		// leaves the session where it was.
		const cleared = await call("/organization/set-active", { organizationId: null }, adminToken);
		expect(cleared.status).toBe(200);
		expect(await activeOrgs()).toEqual([null]);
		const toLive = await call("/organization/set-active", { organizationId: live.id }, adminToken);
		expect(toLive.status).toBe(200);
		const back = await call(
			"/organization/set-active",
			{ organizationId: target.organizationId },
			adminToken,
		);
		expect(back.status).toBe(404);
		expect(await activeOrgs()).toEqual([live.id]);
		expect((await get("/organization/list-members", adminToken)).status).toBe(200);
	});

	it("refuses every Better Auth organization endpoint for a session still on a deleting workspace", async () => {
		const sql = getTestDb();
		const target = await signUpOwnerWithWorkspace("every-endpoint");
		const adminSignUp = await call("/sign-up/email", {
			email: "admin-every-endpoint@workspace-purge.test",
			password: "adminpassword99",
			name: "Admin",
		});
		const adminToken = adminSignUp.body.token as string;
		const adminId = (adminSignUp.body.user as { id: string }).id;
		await addUserToOrganization(adminId, target.organizationId, "admin");
		expect(
			(
				await call(
					"/organization/delete",
					{ organizationId: target.organizationId },
					target.token,
				)
			).status,
		).toBe(200);
		// A session that set the workspace active concurrently with the request.
		await sql`
			UPDATE session SET "activeOrganizationId" = ${target.organizationId}
			WHERE "userId" = ${adminId}
		`;
		const snapshot = async () => ({
			members: await sql`
				SELECT id, "userId", role FROM member
				WHERE "organizationId" = ${target.organizationId} ORDER BY id
			`,
			invitations: await sql`
				SELECT id, status FROM invitation WHERE "organizationId" = ${target.organizationId}
			`,
			organization: await sql`
				SELECT name, slug, metadata FROM organization WHERE id = ${target.organizationId}
			`,
			sessions: await sql`
				SELECT "activeOrganizationId" FROM session WHERE "userId" = ${adminId}
			`,
		});
		const before = await snapshot();

		// Every organization endpoint Better Auth registers, read off the live
		// auth instance so a new endpoint is covered without editing this test.
		const auth = await createAuth(getEnvFromProcess());
		const endpoints = Object.values(auth.api as Record<string, unknown>)
			.map((endpoint) => endpoint as { path?: unknown; options?: { method?: unknown } })
			.filter(
				(endpoint) =>
					typeof endpoint.path === "string" &&
					endpoint.path.startsWith("/organization/") &&
					endpoint.path !== "/organization/delete",
			);
		expect(endpoints.map((endpoint) => endpoint.path)).toEqual(
			expect.arrayContaining([
				"/organization/set-active",
				"/organization/update",
				"/organization/list",
				"/organization/list-members",
				"/organization/invite-member",
				"/organization/accept-invitation",
				"/organization/update-member-role",
			]),
		);

		const leaks: string[] = [];
		for (const endpoint of endpoints) {
			const path = endpoint.path as string;
			const declared = endpoint.options?.method;
			const method = (Array.isArray(declared) ? declared[0] : declared) === "GET" ? "GET" : "POST";
			const res = await auth.handler(
				new Request(`${BASE}${path}`, {
					method,
					headers: {
						authorization: `Bearer ${adminToken}`,
						...(method === "POST" ? { "content-type": "application/json" } : {}),
					},
					...(method === "POST" ? { body: "{}" } : {}),
				}),
			);
			const text = await res.text();
			if (res.status < 400 || text.includes(target.organizationId)) {
				leaks.push(`${method} ${path} -> ${res.status}`);
			}
		}
		expect(leaks).toEqual([]);
		expect(await snapshot()).toEqual(before);
	});

	it("drops a deleting workspace from cross-workspace invitation listings", async () => {
		const sql = getTestDb();
		const target = await signUpOwnerWithWorkspace("invitations");
		const live = await createTestOrganization();
		const inviteeEmail = "invitee-listing@workspace-purge.test";
		const inviteeSignUp = await call("/sign-up/email", {
			email: inviteeEmail,
			password: "inviteepassword99",
			name: "Invitee",
		});
		const inviteeToken = inviteeSignUp.body.token as string;
		// Better Auth lists invitations only for a verified email.
		await sql`UPDATE "user" SET "emailVerified" = true WHERE email = ${inviteeEmail}`;
		for (const [id, organizationId] of [
			["invitation-listing-deleting", target.organizationId],
			["invitation-listing-live", live.id],
		]) {
			await sql`
				INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "inviterId")
				VALUES (${id}, ${organizationId}, ${inviteeEmail}, 'member', 'pending',
					now() + interval '1 day', ${target.userId})
			`;
		}
		const preview = async (id: string) =>
			(
				await app.fetch(new Request(`http://localhost/api/invitation-preview?id=${id}`), {
					ENVIRONMENT: "test",
					BETTER_AUTH_SECRET: "test-auth-secret-for-testing-only",
					RATE_LIMIT_ENABLED: "false",
				} as Env)
			).status;
		const listed = async () => {
			const res = await get("/organization/list-user-invitations", inviteeToken);
			expect(res).toMatchObject({ status: 200 });
			return (res.body as Array<{ organizationId: string }>).map(
				(invitation) => invitation.organizationId,
			);
		};
		expect((await listed()).sort()).toEqual([live.id, target.organizationId].sort());
		expect(await preview("invitation-listing-deleting")).toBe(200);

		expect(
			(
				await call(
					"/organization/delete",
					{ organizationId: target.organizationId },
					target.token,
				)
			).status,
		).toBe(200);
		expect(await listed()).toEqual([live.id]);
		expect(await preview("invitation-listing-deleting")).toBe(404);
		expect(await preview("invitation-listing-live")).toBe(200);
	});

	it("takes a deleted public workspace off every anonymous surface", async () => {
		const sql = getTestDb();
		const target = await signUpOwnerWithWorkspace("public");
		await sql`UPDATE organization SET visibility = 'public' WHERE id = ${target.organizationId}`;
		const env = {
			ENVIRONMENT: "test",
			BETTER_AUTH_SECRET: "test-auth-secret-for-testing-only",
			RATE_LIMIT_ENABLED: "false",
		} as Env;
		const publicRest = async () =>
			(
				await app.fetch(
					new Request(`http://localhost/api/${target.slug}/public/organization`),
					env,
				)
			).status;
		const publicPage = () =>
			buildPublicPageModel(`/${target.slug}`, env, `https://example.test/${target.slug}`);
		const sitemapLocs = async () =>
			(await buildSitemapEntries("https://example.test")).map((entry) => entry.loc);

		expect(await publicRest()).toBe(200);
		expect(await publicPage()).not.toBeNull();
		expect((await sitemapLocs()).some((loc) => loc.includes(`/${target.slug}`))).toBe(true);

		expect(
			(
				await call(
					"/organization/delete",
					{ organizationId: target.organizationId },
					target.token,
				)
			).status,
		).toBe(200);
		expect(await publicRest()).toBe(404);
		expect(await publicPage()).toBeNull();
		expect((await sitemapLocs()).some((loc) => loc.includes(`/${target.slug}`))).toBe(false);
	});

	it("stops resolving a deleting or left workspace as the default on the very next request", async () => {
		const sql = getTestDb();
		const target = await signUpOwnerWithWorkspace("default-org");
		const live = await createTestOrganization();
		const memberSignUp = await call("/sign-up/email", {
			email: "member-default-org@workspace-purge.test",
			password: "memberpassword99",
			name: "Member",
		});
		const memberId = (memberSignUp.body.user as { id: string }).id;
		// Oldest membership wins: the deleting workspace, then the live one,
		// then anything the member joined at sign-up.
		const targetMembership = await addUserToOrganization(memberId, target.organizationId, "member");
		const liveMembership = await addUserToOrganization(memberId, live.id, "member");
		await sql`UPDATE member SET "createdAt" = now() - interval '10 years' WHERE id = ${targetMembership}`;
		await sql`UPDATE member SET "createdAt" = now() - interval '5 years' WHERE id = ${liveMembership}`;

		// Resolved once (a warm cache, if one existed), then deletion requested.
		expect(await resolveDefaultOrgId(memberId)).toBe(target.organizationId);
		expect(
			(
				await call(
					"/organization/delete",
					{ organizationId: target.organizationId },
					target.token,
				)
			).status,
		).toBe(200);
		expect(await resolveDefaultOrgId(memberId)).toBe(live.id);

		// Removed from the live workspace: no longer its default either.
		await sql`DELETE FROM member WHERE id = ${liveMembership}`;
		const after = await resolveDefaultOrgId(memberId);
		expect(after).not.toBe(live.id);
		expect(after).not.toBe(target.organizationId);
	});

	it("hides and stops a deleted workspace", async () => {
		const sql = getTestDb();
		const target = await signUpOwnerWithWorkspace("hidden");
		const live = await createTestOrganization();
		await addUserToOrganization(target.userId, live.id, "owner");

		// A due scheduled Automation, a due scheduled job, a chat connection and
		// a queued run in each workspace.
		const seedSchedules = async (organizationId: string) => {
			const agent = await createTestAgent({ organizationId, ownerUserId: target.userId });
			const entity = await createTestEntity({
				name: "Scheduled",
				organization_id: organizationId,
				created_by: target.userId,
			});
			const client = await TestApiClient.for({
				organizationId,
				userId: target.userId,
				memberRole: "owner",
				scopes: ["mcp:read", "mcp:write", "mcp:admin"],
			});
			const created = (await client.automations.create({
				entity_id: entity.id,
				slug: "nightly",
				name: "Nightly",
				prompt: "Summarize {{entities}}.",
				triggers: [{ kind: "schedule", cron: "0 * * * *", execution: "window" }],
				managed_agent_id: agent.agentId,
			})) as { automation_id: string };
			const automation = { id: Number(created.automation_id) };
			await sql`
				UPDATE automations SET next_run_at = now() - interval '1 minute' WHERE id = ${automation.id}
			`;
			await sql`
				INSERT INTO scheduled_jobs (organization_id, action_type, action_args, next_run_at, description, created_by_user)
				VALUES (${organizationId}, 'send_notification', '{}'::jsonb, now() - interval '1 minute', 'due', ${target.userId})
			`;
			const connectionId = `chat-${organizationId.slice(-8)}`;
			await insertChatConnectionRow({
				id: connectionId,
				organizationId,
				agentId: agent.agentId,
				platform: "telegram",
			});
			await sql`
				INSERT INTO runs (organization_id, run_type, status) VALUES (${organizationId}, 'sync', 'pending')
			`;
			const source = await createTestConnection({ organization_id: organizationId, connector_key: "test.source" });
			return { automationId: Number(automation.id), connectionId, sourceId: source.id };
		};
		const hidden = await seedSchedules(target.organizationId);
		const visible = await seedSchedules(live.id);

		const deleted = await call(
			"/organization/delete",
			{ organizationId: target.organizationId },
			target.token,
		);
		expect(deleted.status).toBe(200);

		// Better Auth's own organization endpoints: hidden, and read-only so an
		// owner's metadata update cannot clear the marker mid-purge.
		const baList = await get("/organization/list", target.token);
		expect(baList.status).toBe(200);
		const baIds = (baList.body as Array<{ id: string }>).map((org) => org.id);
		expect(baIds).toContain(live.id);
		expect(baIds).not.toContain(target.organizationId);
		const full = await get(
			`/organization/get-full-organization?organizationId=${target.organizationId}`,
			target.token,
		);
		expect(full.status).toBe(404);
		const update = await call(
			"/organization/update",
			{ organizationId: target.organizationId, data: { metadata: {} } },
			target.token,
		);
		expect(update.status).toBe(404);
		const [marker] = await sql`
			SELECT (metadata)::jsonb ->> 'deletion_requested_at' AS requested_at
			FROM organization WHERE id = ${target.organizationId}
		`;
		expect(marker.requested_at).not.toBeNull();

		// Listings and access.
		const listed = await new MultiTenantProvider().listOrganizations(undefined, target.userId);
		const listedIds = listed.map((org) => org.id);
		expect(listedIds).toContain(live.id);
		expect(listedIds).not.toContain(target.organizationId);
		expect(await getOrgBySlug(target.slug)).toBeNull();
		expect(await getMembershipRole(target.organizationId, target.userId)).toBeNull();
		expect(await getMembershipRole(live.id, target.userId)).toBe("owner");

		// Queued work was dropped; nothing new is materialized.
		const [{ pending }] = await sql`
			SELECT count(*)::int AS pending FROM runs
			WHERE organization_id = ${target.organizationId} AND status = 'pending'
		`;
		expect(pending).toBe(0);
		const env = {} as Env;
		expect((await materializeDueAutomationRuns(env, sql, hidden.automationId)).dueAutomations).toBe(0);
		expect((await materializeDueAutomationRuns(env, sql, visible.automationId)).dueAutomations).toBe(1);

		const spawned: string[] = [];
		let tick: (() => Promise<void>) | null = null;
		const scheduler = {
			register: (_name: string, handler: () => Promise<void>) => {
				tick = handler;
			},
			spawn: async (_name: string, payload: { organizationId?: string }) => {
				spawned.push(String(payload.organizationId ?? ""));
				return "1";
			},
		} as unknown as TaskScheduler;
		registerScheduledJobsTicker(scheduler);
		await (tick as unknown as () => Promise<void>)();
		const [{ due }] = await sql`
			SELECT count(*)::int AS due FROM scheduled_jobs
			WHERE organization_id = ${target.organizationId} AND last_fired_at IS NULL
		`;
		expect(due).toBe(1);
		const [{ fired }] = await sql`
			SELECT count(*)::int AS fired FROM scheduled_jobs
			WHERE organization_id = ${live.id} AND last_fired_at IS NOT NULL
		`;
		expect(fired).toBe(1);

		// Its sources and Automations are off, so nothing that acts on active rows
		// (live listeners, webhooks, membership syncs, event triggers, health and
		// overdue notices) reaches a workspace that now stays in the database.
		const states = async (seeded: typeof hidden) => {
			const [row] = await sql`
				SELECT
					(SELECT status FROM connections WHERE id = ${seeded.sourceId}) AS source,
					(SELECT status FROM feeds WHERE connection_id = ${seeded.sourceId}) AS feed,
					(SELECT status FROM automations WHERE id = ${seeded.automationId}) AS automation
			`;
			return row;
		};
		expect(await states(hidden)).toEqual({ source: "paused", feed: "paused", automation: "archived" });
		expect(await states(visible)).toEqual({ source: "active", feed: "active", automation: "active" });
		await sql`DELETE FROM runs WHERE run_type = 'automation'`;
		await sql`
			UPDATE automations SET next_run_at = now() - interval '7 days'
			WHERE id IN (${hidden.automationId}, ${visible.automationId})
		`;
		expect(await runAutomationScheduleOverdueNotificationSweep()).toMatchObject({ scanned: 1, notified: 1 });

		// Chat routing no longer resolves the workspace's connections.
		const store = createPostgresAgentConnectionStore();
		const routed = (await store.listConnections()).map((c) => c.id);
		expect(routed.some((id) => id.includes(hidden.connectionId))).toBe(false);
		expect(routed.some((id) => id.includes(visible.connectionId))).toBe(true);
	});
});
