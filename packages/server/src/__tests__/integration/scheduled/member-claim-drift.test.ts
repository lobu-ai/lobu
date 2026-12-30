import { beforeEach, describe, expect, test } from "vitest";
import { provisionMemberAndCoreIdentities } from "../../../auth/subject-identities";
import { resolvableMemberClaimExists } from "../../../authz/member-claim-predicate";
import { getDb } from "../../../db/client";
import { runMemberClaimRepair } from "../../../scheduled/member-claim-drift";
import { ensureMemberEntity } from "../../../utils/member-entity";
import { initWorkspaceProvider } from "../../../workspace";
import { requestWorkspaceDeletion } from "../../../workspace/deletion";
import { cleanupTestDatabase } from "../../setup/test-db";
import { createTestSession } from "../../setup/test-fixtures";
import { post } from "../../setup/test-helpers";

const ORG_ID = "member-drift-org";

async function seedUser(userId: string, email: string): Promise<void> {
	await getDb()`
    INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
    VALUES (${userId}, ${email}, ${email}, true, now(), now())
  `;
}

async function seedUserAndMember(userId: string, email: string, role = "member"): Promise<void> {
	await seedUser(userId, email);
	await getDb()`
    INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt")
    VALUES (${`m_${userId}`}, ${ORG_ID}, ${userId}, ${role}, now())
  `;
}

/** What every ACL gate asks: does this member resolve to their own record? */
async function resolves(userId: string): Promise<boolean> {
	const sql = getDb();
	const [row] = await sql<{ found: boolean }>`
    SELECT ${resolvableMemberClaimExists(sql, sql`${ORG_ID}`, sql`${userId}`)} AS found
  `;
	return row.found;
}

async function memberRecords(email: string) {
	return getDb()<{ id: number; role: string; status: string }>`
    SELECT e.id::int AS id, e.metadata->>'role' AS role, e.metadata->>'status' AS status
    FROM entities e JOIN entity_types et ON et.id = e.entity_type_id
    WHERE e.organization_id = ${ORG_ID} AND et.slug = '$member'
      AND e.metadata->>'email' = ${email} AND e.deleted_at IS NULL
  `;
}

describe("member claim repair", () => {
	beforeEach(async () => {
		await cleanupTestDatabase();
		await initWorkspaceProvider();
		await getDb()`
      INSERT INTO organization (id, name, slug, visibility)
      VALUES (${ORG_ID}, ${ORG_ID}, ${ORG_ID}, 'private')
    `;
	});

	test("repairs a member whose accepted invitation lost its identity write", async () => {
		const sql = getDb();
		await seedUserAndMember("u_owner", "owner@acme.test", "owner");
		await provisionMemberAndCoreIdentities(ORG_ID, {
			userId: "u_owner",
			email: "owner@acme.test",
			name: "Owner",
			role: "owner",
		});
		// The invitee's placeholder record, as creating the invitation leaves it.
		await seedUser("u_invited", "invited@acme.test");
		await ensureMemberEntity({
			organizationId: ORG_ID,
			createdByUserId: "u_owner",
			name: "Invited",
			email: "invited@acme.test",
			role: "admin",
			status: "invited",
		});
		await sql`
      INSERT INTO invitation (id, "organizationId", email, role, status, "expiresAt", "inviterId")
      VALUES ('inv_1', ${ORG_ID}, 'invited@acme.test', 'admin', 'pending', now() + interval '1 day', 'u_owner')
    `;
		// The database refuses the projection while the invitation is accepted.
		await sql.unsafe(`CREATE FUNCTION test_refuse_member_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic projection failure'; END $$`);
		await sql.unsafe(`CREATE TRIGGER test_refuse_member_write BEFORE UPDATE ON entities
      FOR EACH ROW EXECUTE FUNCTION test_refuse_member_write()`);
		try {
			const accepted = await post("/api/auth/organization/accept-invitation", {
				cookie: (await createTestSession("u_invited")).cookieHeader,
				body: { invitationId: "inv_1" },
			});
			expect(accepted.status).toBe(200);
		} finally {
			await sql.unsafe("DROP TRIGGER test_refuse_member_write ON entities");
			await sql.unsafe("DROP FUNCTION test_refuse_member_write()");
		}
		expect(await resolves("u_invited")).toBe(false);
		// Demoted while drifted: the role change finds the record by the lost claim,
		// so the record keeps the invitation's role.
		const [member] = await sql<{ id: string }>`SELECT id FROM "member" WHERE "userId" = 'u_invited'`;
		const demoted = await post("/api/auth/organization/update-member-role", {
			cookie: (await createTestSession("u_owner")).cookieHeader,
			body: { organizationId: ORG_ID, memberId: member.id, role: "member" },
		});
		expect(demoted.status).toBe(200);

		const first = await runMemberClaimRepair();

		expect(await resolves("u_invited")).toBe(true);
		expect(first).toEqual({ repaired: 1, unrepaired: [] });
		// The placeholder was adopted, with the role the member has now.
		expect(await memberRecords("invited@acme.test")).toEqual([
			{ id: expect.any(Number), role: "member", status: "active" },
		]);
		await expect(runMemberClaimRepair()).resolves.toEqual({ repaired: 0, unrepaired: [] });
	});

	test("creates a missing record with the member's real role and skips deleted workspaces", async () => {
		await seedUserAndMember("u_drifted", "drifted@acme.test");
		const sql = getDb();
		await sql`
      INSERT INTO organization (id, name, slug, visibility)
      VALUES ('member-drift-deleted', 'Deleted', 'member-drift-deleted', 'private')
    `;
		await sql`
      INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt")
      VALUES ('m_deleted_org', 'member-drift-deleted', 'u_drifted', 'owner', now())
    `;
		await requestWorkspaceDeletion(sql, {
			organizationId: "member-drift-deleted",
			requestedBy: "u_drifted",
			actorSource: "ui",
		});

		await expect(runMemberClaimRepair()).resolves.toEqual({ repaired: 1, unrepaired: [] });
		expect(await resolves("u_drifted")).toBe(true);
		expect(await memberRecords("drifted@acme.test")).toEqual([
			{ id: expect.any(Number), role: "member", status: "active" },
		]);
	});

	test("names the members it must not repair and leaves the claims in their way alone", async () => {
		const sql = getDb();
		const claims = () => sql`
      SELECT id, entity_id, identifier, source_connector FROM entity_identities
      WHERE organization_id = ${ORG_ID} AND namespace = 'auth_user_id' AND deleted_at IS NULL
      ORDER BY id
    `;

		// Claim held by a record that is not a member.
		await seedUserAndMember("u_person", "person@acme.test");
		await sql`
      INSERT INTO entity_types (organization_id, slug, name, created_at, updated_at)
      VALUES (${ORG_ID}, 'person', 'Person', now(), now())
      ON CONFLICT (organization_id, slug) WHERE organization_id IS NOT NULL AND deleted_at IS NULL
      DO NOTHING
    `;
		const person = await sql<{ id: number }>`
      INSERT INTO entities (organization_id, entity_type_id, name, slug, created_by, created_at, updated_at)
      VALUES (
        ${ORG_ID},
        (SELECT id FROM entity_types WHERE organization_id = ${ORG_ID} AND slug = 'person' AND deleted_at IS NULL LIMIT 1),
        'Poison Person', 'poison-person', 'u_person', now(), now()
      )
      RETURNING id
    `;
		await sql`
      INSERT INTO entity_identities (organization_id, entity_id, namespace, identifier, source_connector)
      VALUES (${ORG_ID}, ${person[0].id}, 'auth_user_id', 'u_person', 'auth:signup')
    `;

		// Claim left live on a deleted member record.
		await seedUserAndMember("u_deleted", "deleted@acme.test");
		const deleted = await provisionMemberAndCoreIdentities(ORG_ID, {
			userId: "u_deleted",
			email: "deleted@acme.test",
			name: "Deleted",
		});
		await sql`
      UPDATE entities SET deleted_at = now() WHERE id = ${deleted.memberEntityId}
    `;

		// Claim written by an untrusted source.
		await seedUserAndMember("u_wrong_source", "wrong-source@acme.test");
		const wrongSource = await provisionMemberAndCoreIdentities(ORG_ID, {
			userId: "u_wrong_source",
			email: "wrong-source@acme.test",
			name: "Wrong Source",
		});
		await sql`
      UPDATE entity_identities
      SET source_connector = 'connector:test'
      WHERE entity_id = ${wrongSource.memberEntityId}
        AND namespace = 'auth_user_id'
        AND deleted_at IS NULL
    `;

		const before = await claims();
		const result = await runMemberClaimRepair();

		expect(result.repaired).toBe(0);
		expect(new Map(result.unrepaired.map((row) => [row.userId, [row.organizationId, row.reason]]))).toEqual(
			new Map([
				["u_person", [ORG_ID, "claim_blocked"]],
				["u_deleted", [ORG_ID, "claim_blocked"]],
				["u_wrong_source", [ORG_ID, "claim_blocked"]],
			]),
		);
		expect(await claims()).toEqual(before);
	});

	test("gives a member their own record when another user's shows their email", async () => {
		const sql = getDb();
		await seedUserAndMember("u_first", "shared@acme.test", "owner");
		const { memberEntityId } = await provisionMemberAndCoreIdentities(ORG_ID, {
			userId: "u_first",
			email: "shared@acme.test",
			name: "First",
			role: "owner",
		});
		await sql`UPDATE "user" SET email = 'moved@acme.test' WHERE id = 'u_first'`;
		await seedUserAndMember("u_second", "shared@acme.test");
		const firstState = () => sql`
      SELECT to_jsonb(e) AS record,
        (SELECT jsonb_agg(to_jsonb(ei) ORDER BY ei.id) FROM entity_identities ei WHERE ei.entity_id = e.id) AS claims
      FROM entities e WHERE e.id = ${memberEntityId}
    `;
		const before = await firstState();

		await expect(runMemberClaimRepair()).resolves.toEqual({ repaired: 1, unrepaired: [] });

		expect(await resolves("u_second")).toBe(true);
		expect(await firstState()).toEqual(before);
		expect((await memberRecords("shared@acme.test")).filter((row) => row.id !== memberEntityId)).toEqual([
			{ id: expect.any(Number), role: "member", status: "active" },
		]);
	});

	test("works past members it cannot repair when a run is limited", async () => {
		const sql = getDb();
		for (const n of [1, 2]) {
			await seedUserAndMember(`u_blocked_${n}`, `blocked-${n}@acme.test`);
			await provisionMemberAndCoreIdentities(ORG_ID, {
				userId: `u_blocked_${n}`,
				email: `blocked-${n}@acme.test`,
				name: "Blocked",
			});
		}
		await sql`UPDATE entity_identities SET source_connector = 'connector:test' WHERE namespace = 'auth_user_id'`;
		await seedUserAndMember("u_repairable", "repairable@acme.test");

		await expect(runMemberClaimRepair(1)).resolves.toEqual({ repaired: 1, unrepaired: [] });
		expect(await resolves("u_repairable")).toBe(true);
	});

	test("does not bring back a member removed while the run is in progress", async () => {
		const sql = getDb();
		await seedUserAndMember("u_removed", "removed@acme.test");
		let commitRemoval!: () => void;
		const hold = new Promise<void>((resolve) => { commitRemoval = resolve; });
		let deleted!: () => void;
		const rowDeleted = new Promise<void>((resolve) => { deleted = resolve; });
		const removal = sql.begin(async (tx) => {
			await tx`DELETE FROM "member" WHERE "userId" = 'u_removed'`;
			deleted();
			await hold;
		});
		await rowDeleted;
		// The removal has not committed, so the run still finds the member drifted.
		const run = runMemberClaimRepair();
		await new Promise((resolve) => setTimeout(resolve, 300));
		commitRemoval();
		await removal;

		await expect(run).resolves.toEqual({ repaired: 0, unrepaired: [] });
		expect(await memberRecords("removed@acme.test")).toEqual([]);
	});
});
