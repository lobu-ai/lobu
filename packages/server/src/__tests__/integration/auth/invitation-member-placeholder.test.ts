import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import {
	addUserToOrganization,
	createTestOrganization,
	createTestSession,
	createTestUser,
} from "../../setup/test-fixtures";
import { post } from "../../setup/test-helpers";
import { provisionMemberAndCoreIdentities } from "../../../auth/subject-identities";
import { ensureMemberEntity } from "../../../utils/member-entity";

vi.mock("../../../email/send", () => ({
	sendTransactionalEmail: vi.fn().mockResolvedValue({ id: null }),
}));

describe("invitation member placeholder", () => {
	let orgId: string;
	let inviterUserId: string;
	let inviterCookie: string;
	const inviteeEmail = "pending-invitee@test.example.com";

	beforeAll(async () => {
		await cleanupTestDatabase();
		const org = await createTestOrganization({
			name: "Invite Claim Org",
			slug: "invite-claim-org",
			visibility: "private",
		});
		orgId = org.id;
		const inviter = await createTestUser({ email: "inviter@test.example.com" });
		inviterUserId = inviter.id;
		await addUserToOrganization(inviter.id, orgId, "owner");
		inviterCookie = (await createTestSession(inviter.id)).cookieHeader;
	});

	it("does not assign the inviter identity to the invitee placeholder", async () => {
		const response = await post("/api/auth/organization/invite-member", {
			body: {
				organizationId: orgId,
				email: inviteeEmail,
				role: "member",
			},
			cookie: inviterCookie,
		});
		expect(response.status).toBe(200);

		const sql = getTestDb();

		const inviteeRows = await sql<{ id: number; created_by: string | null }>`
      SELECT e.id, e.created_by
      FROM entities e
      JOIN entity_types et ON et.id = e.entity_type_id AND et.organization_id = e.organization_id
      WHERE et.slug = '$member'
        AND e.organization_id = ${orgId}
        AND e.metadata->>'email' = ${inviteeEmail}
        AND e.deleted_at IS NULL
    `;
		expect(inviteeRows).toHaveLength(1);
		const inviteeEntityId = Number(inviteeRows[0].id);
		expect(inviteeRows[0].created_by).toBe(inviterUserId);

		const claims = await sql<{ identifier: string }>`
      SELECT identifier
      FROM entity_identities
      WHERE organization_id = ${orgId}
        AND entity_id = ${inviteeEntityId}
        AND namespace = 'auth_user_id'
        AND deleted_at IS NULL
    `;
		expect(claims).toHaveLength(0);
	});

	it("creates no $member at all when userId does not own the member email", async () => {
		const sql = getTestDb();
		const victimEmail = "victim-invariant@test.example.com";

		await expect(
			ensureMemberEntity({
				organizationId: orgId,
				userId: inviterUserId,
				name: victimEmail,
				email: victimEmail,
				role: "member",
				status: "active",
			}),
		).rejects.toThrow("does not own");

		const victimRows = await sql<{ id: number }>`
      SELECT e.id
      FROM entities e
      JOIN entity_types et ON et.id = e.entity_type_id AND et.organization_id = e.organization_id
      WHERE et.slug = '$member'
        AND e.organization_id = ${orgId}
        AND e.metadata->>'email' = ${victimEmail}
        AND e.deleted_at IS NULL
    `;
		expect(victimRows).toHaveLength(0);
	});

	it("writes the auth:signup claim for a matching user", async () => {
		const sql = getTestDb();
		const owner = await createTestUser({
			email: "atomic-owner@test.example.com",
		});

		await ensureMemberEntity({
			organizationId: orgId,
			userId: owner.id,
			name: "Atomic Owner",
			email: owner.email,
			role: "member",
			status: "active",
		});

		const rows = await sql<{ id: number }>`
      SELECT e.id
      FROM entities e
      JOIN entity_types et ON et.id = e.entity_type_id AND et.organization_id = e.organization_id
      WHERE et.slug = '$member'
        AND e.organization_id = ${orgId}
        AND e.metadata->>'email' = ${owner.email}
        AND e.deleted_at IS NULL
    `;
		expect(rows).toHaveLength(1);

		const claims = await sql<{ identifier: string; source_connector: string }>`
      SELECT identifier, source_connector
      FROM entity_identities
      WHERE organization_id = ${orgId}
        AND entity_id = ${Number(rows[0].id)}
        AND namespace = 'auth_user_id'
        AND deleted_at IS NULL
    `;
		expect(claims).toHaveLength(1);
		expect(claims[0].identifier).toBe(owner.id);
		expect(claims[0].source_connector).toBe("auth:signup");
	});

	it("provisions a fresh $member with the caller's role, not a hardcoded owner", async () => {
		const sql = getTestDb();
		const memberUser = await createTestUser({
			email: "regular-member@test.example.com",
		});
		await addUserToOrganization(memberUser.id, orgId, "member");

		// The backfill path passes the member row's actual role. A drifted
		// non-owner must NOT be minted as an owner.
		await provisionMemberAndCoreIdentities(orgId, {
			userId: memberUser.id,
			email: memberUser.email,
			name: "Regular Member",
			role: "member",
		});

		const rows = await sql<{ role: string | null }>`
      SELECT e.metadata->>'role' AS role
      FROM entities e
      JOIN entity_types et ON et.id = e.entity_type_id AND et.organization_id = e.organization_id
      WHERE et.slug = '$member'
        AND e.organization_id = ${orgId}
        AND e.metadata->>'email' = ${memberUser.email}
        AND e.deleted_at IS NULL
    `;
		expect(rows).toHaveLength(1);
		expect(rows[0].role).toBe("member");
	});
});

describe("a $member record that shows another person's email", () => {
	const email = "taken-over@test.example.com";
	let org: { id: string; slug: string };
	let ownerCookie: string;
	let holderRecordId: number;
	let newcomer: { id: string; cookie: string };

	/** Everything of the holder's that must survive: the record and its claims. */
	const holderState = async () => ({
		record: await getTestDb()`SELECT * FROM entities WHERE id = ${holderRecordId}`,
		claims: await getTestDb()`
      SELECT * FROM entity_identities WHERE entity_id = ${holderRecordId} ORDER BY id
    `,
	});

	/** Live `$member` records showing the email, other than the holder's. */
	const otherRecords = () => getTestDb()<{
		id: number;
		role: string;
		status: string;
		user_ids: string[] | null;
	}>`
    SELECT e.id::int AS id, e.metadata->>'role' AS role, e.metadata->>'status' AS status,
      (SELECT json_agg(ei.identifier) FROM entity_identities ei
       WHERE ei.entity_id = e.id AND ei.namespace = 'auth_user_id' AND ei.deleted_at IS NULL) AS user_ids
    FROM entities e JOIN entity_types et ON et.id = e.entity_type_id
    WHERE et.slug = '$member' AND e.organization_id = ${org.id} AND e.deleted_at IS NULL
      AND e.metadata->>'email' = ${email} AND e.id <> ${holderRecordId}
  `;

	async function invite(): Promise<string> {
		const response = await post("/api/auth/organization/invite-member", {
			cookie: ownerCookie,
			body: { organizationId: org.id, email, role: "member" },
		});
		expect(response.status).toBe(200);
		return ((await response.json()) as { id: string }).id;
	}

	beforeEach(async () => {
		await cleanupTestDatabase();
		org = await createTestOrganization({
			name: "Record Ownership Org",
			slug: "record-ownership-org",
			visibility: "public",
		});
		const owner = await createTestUser({ email: "owner@test.example.com" });
		await addUserToOrganization(owner.id, org.id, "owner");
		ownerCookie = (await createTestSession(owner.id)).cookieHeader;

		// An admin who no longer has the address their record still shows. The
		// suspended status makes any status write visible.
		const holder = await createTestUser({ email });
		await addUserToOrganization(holder.id, org.id, "admin");
		const provisioned = await provisionMemberAndCoreIdentities(org.id, {
			userId: holder.id,
			email,
			name: "Holder",
			role: "admin",
		});
		holderRecordId = provisioned.memberEntityId;
		const sql = getTestDb();
		await sql`UPDATE "user" SET email = 'moved@test.example.com' WHERE id = ${holder.id}`;
		await sql`
      UPDATE entities SET metadata = metadata || '{"status":"suspended"}'::jsonb
      WHERE id = ${holderRecordId}
    `;

		const user = await createTestUser({ email });
		newcomer = { id: user.id, cookie: (await createTestSession(user.id)).cookieHeader };
	});

	it("gives a public joiner a record of their own", async () => {
		const before = await holderState();

		for (const status of ["joined", "already_member"]) {
			const response = await post(`/api/${org.slug}/join`, { cookie: newcomer.cookie, body: {} });
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ status, role: "member" });
			expect(await holderState()).toEqual(before);
			expect(await otherRecords()).toEqual([
				{ id: expect.any(Number), role: "member", status: "active", user_ids: [newcomer.id] },
			]);
		}
	});

	it("provisions a person onto the record they already resolve to", async () => {
		const sql = getTestDb();
		const provision = (userId: string, address: string) =>
			provisionMemberAndCoreIdentities(org.id, { userId, email: address, name: "Member", role: "admin" });
		const [holder] = await sql`SELECT id FROM "user" WHERE email = 'moved@test.example.com'`;

		// Under a new address, which the record does not show.
		expect((await provision(holder.id, "moved@test.example.com")).memberEntityId).toBe(holderRecordId);

		// A record two people already share, from before ownership was checked.
		await sql`
      INSERT INTO entity_identities (organization_id, entity_id, namespace, identifier, source_connector)
      VALUES (${org.id}, ${holderRecordId}, 'auth_user_id', ${newcomer.id}, 'auth:signup')
    `;
		expect((await provision(newcomer.id, email)).memberEntityId).toBe(holderRecordId);

		const members = await sql`
      SELECT e.id FROM entities e JOIN entity_types et ON et.id = e.entity_type_id
      WHERE et.slug = '$member' AND e.organization_id = ${org.id} AND e.deleted_at IS NULL
        AND e.metadata->>'email' IN (${email}, 'moved@test.example.com')
    `;
		expect(members.map((row) => Number(row.id))).toEqual([holderRecordId]);
	});

	it("keeps the holder's record through an invitation, its acceptance and a removal", async () => {
		const before = await holderState();

		const invitationId = await invite();
		expect(await holderState()).toEqual(before);
		const [placeholder] = await otherRecords();
		expect(placeholder).toMatchObject({ role: "member", status: "invited", user_ids: null });

		const accepted = await post("/api/auth/organization/accept-invitation", {
			cookie: newcomer.cookie,
			body: { invitationId },
		});
		expect(accepted.status).toBe(200);
		expect(await holderState()).toEqual(before);
		// The unclaimed placeholder is still adopted.
		expect(await otherRecords()).toEqual([
			{ ...placeholder, status: "active", user_ids: [newcomer.id] },
		]);

		const removed = await post("/api/auth/organization/remove-member", {
			cookie: ownerCookie,
			body: { organizationId: org.id, memberIdOrEmail: email },
		});
		expect(removed.status).toBe(200);
		expect(await holderState()).toEqual(before);
		expect(await otherRecords()).toEqual([]);
	});

	it.each(["reject", "cancel"])("keeps the holder's record after a %s of the invitation", async (action) => {
		const before = await holderState();

		const invitationId = await invite();
		const response = await post(`/api/auth/organization/${action}-invitation`, {
			cookie: action === "reject" ? newcomer.cookie : ownerCookie,
			body: { invitationId },
		});

		expect(response.status).toBe(200);
		expect(await holderState()).toEqual(before);
		expect(await otherRecords()).toEqual([]);
	});

	it.each(["remove-member", "leave"])("retires the record of a person who goes through %s, whatever address it shows", async (path) => {
		const sql = getTestDb();
		const [holder] = await sql<{ id: string }>`SELECT id FROM "user" WHERE email = 'moved@test.example.com'`;
		const joined = await post(`/api/${org.slug}/join`, { cookie: newcomer.cookie, body: {} });
		expect(joined.status).toBe(200);
		const newcomerRecord = await otherRecords();

		const response = await post(`/api/auth/organization/${path}`, {
			cookie: path === "leave" ? (await createTestSession(holder.id)).cookieHeader : ownerCookie,
			body: { organizationId: org.id, memberIdOrEmail: "moved@test.example.com" },
		});

		expect(response.status).toBe(200);
		const { record, claims } = await holderState();
		expect(record[0].deleted_at).not.toBeNull();
		expect(claims.every((claim) => claim.deleted_at !== null)).toBe(true);
		// The person who has the address now keeps theirs.
		expect(newcomerRecord).toHaveLength(1);
		expect(await otherRecords()).toEqual(newcomerRecord);
		const audit = await sql`
      SELECT origin_type FROM events WHERE organization_id = ${org.id} AND origin_type = 'workspace_member_deleted'
    `;
		expect(audit).toHaveLength(1);
	});

	it.each(["reject", "cancel"])("keeps the record of a person who joined on their own before the %s of their invitation", async (action) => {
		const invitationId = await invite();
		const joined = await post(`/api/${org.slug}/join`, { cookie: newcomer.cookie, body: {} });
		expect(joined.status).toBe(200);
		const before = await otherRecords();
		expect(before).toMatchObject([{ user_ids: [newcomer.id] }]);

		const response = await post(`/api/auth/organization/${action}-invitation`, {
			cookie: action === "reject" ? newcomer.cookie : ownerCookie,
			body: { invitationId },
		});

		expect(response.status).toBe(200);
		expect(await otherRecords()).toEqual(before);
	});
});
