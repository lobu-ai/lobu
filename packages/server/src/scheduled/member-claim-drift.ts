/**
 * Hourly repair of members that do not resolve to their `$member` record.
 *
 * The authz gates resolve a signed-in user to their `$member` entity via an
 * `entity_identities` row: namespace `auth_user_id`, source `auth:signup`, on
 * an entity of type `$member`. When a better-auth `member` row exists WITHOUT
 * that claim, they resolve the user to nothing and hide every enforced channel
 * and resource from them. Provisioning hooks run after membership is committed
 * and swallow identity write failures, so nothing else retries a lost one.
 *
 * Repair goes through the same `provisionMemberAndCoreIdentities` a sign-up
 * uses. It never takes a claim or a `$member` record from another holder: that
 * would let one user act as another, so those rows are reported, not repaired.
 *
 * Single-claimant per tick via the runs-queue (registered in
 * scheduled/jobs.ts); a row two runs reach is provisioned idempotently.
 */

import { provisionMemberAndCoreIdentities } from "../auth/subject-identities";
import { resolvableMemberClaimExists } from "../authz/member-claim-predicate";
import { getDb, getLockDb } from "../db/client";
import { errorMessage } from "../utils/errors";
import { resolveMemberSchemaFields, updateMemberEntityStatus } from "../utils/member-entity";
import { organizationLiveSql } from "../workspace/deletion-state";

type UnrepairedReason =
	/** A live `auth_user_id` claim for this user is on another entity or from another source. */
	| "claim_blocked"
	/** The `$member` record with this user's email already belongs to another user. */
	| "email_held_by_another_member"
	| "missing_email"
	/** Provisioning failed; the next run tries again. */
	| "provisioning_failed";

interface UnrepairedMember {
	organizationId: string;
	userId: string;
	reason: UnrepairedReason;
	error?: string;
}

interface MemberClaimRepairResult {
	repaired: number;
	unrepaired: UnrepairedMember[];
}

type RepairOutcome = "repaired" | "not_a_member" | "missing_email" | "email_held_by_another_member";

/** Bounds one run; the rest wait for the next. */
const REPAIR_LIMIT = 100;

export async function runMemberClaimRepair(limit = REPAIR_LIMIT): Promise<MemberClaimRepairResult> {
	const sql = getDb();
	// Repairable rows first, in random order, so rows that keep failing cannot
	// fill every run and starve the others.
	const drifted = await sql<{ organization_id: string; user_id: string; blocked: boolean }>`
    SELECT m."organizationId" AS organization_id, m."userId" AS user_id, b.blocked
    FROM "member" m
    JOIN organization o ON o.id = m."organizationId"
    CROSS JOIN LATERAL (
      SELECT EXISTS (
        SELECT 1 FROM entity_identities ei
        WHERE ei.organization_id = m."organizationId"
          AND ei.namespace = 'auth_user_id'
          AND ei.identifier = m."userId"
          AND ei.scope_key IS NULL
          AND ei.deleted_at IS NULL
      ) AS blocked
    ) b
    WHERE ${sql.unsafe(organizationLiveSql("o"))}
      AND NOT ${resolvableMemberClaimExists(sql, sql`m."organizationId"`, sql`m."userId"`)}
    ORDER BY b.blocked, random()
    LIMIT ${limit}
  `;

	const result: MemberClaimRepairResult = { repaired: 0, unrepaired: [] };
	for (const row of drifted) {
		const member = { organizationId: row.organization_id, userId: row.user_id };
		if (row.blocked) {
			result.unrepaired.push({ ...member, reason: "claim_blocked" });
			continue;
		}
		try {
			const outcome = await repairMember(member.organizationId, member.userId);
			if (outcome === "repaired") result.repaired++;
			else if (outcome !== "not_a_member") result.unrepaired.push({ ...member, reason: outcome });
		} catch (error) {
			result.unrepaired.push({ ...member, reason: "provisioning_failed", error: errorMessage(error) });
		}
	}
	return result;
}

/**
 * Provision one member while their membership row is locked, so a removal either
 * is seen here or waits and then deletes the record this creates. The lock sits
 * on the dedicated pool because provisioning runs its own transactions on the
 * main one.
 */
async function repairMember(
	organizationId: string,
	userId: string,
): Promise<RepairOutcome> {
	return getLockDb().begin<Promise<RepairOutcome>>(async (lock) => {
		const [member] = await lock<{ role: string; name: string; email: string; image: string | null }[]>`
      SELECT m.role, u.name, u.email, u.image
      FROM "member" m JOIN "user" u ON u.id = m."userId"
      WHERE m."organizationId" = ${organizationId} AND m."userId" = ${userId}
      FOR KEY SHARE OF m
    `;
		if (!member) return "not_a_member";
		if (!member.email.trim()) return "missing_email";
		if (await emailRecordIsClaimed(organizationId, userId, member.email)) {
			return "email_held_by_another_member";
		}
		// Provisioning adopts an existing record, such as the placeholder created for
		// an invitation, but leaves its status and role alone. A role changed while
		// the claim was missing never reached that record. This runs first so that a
		// failure leaves the member drifted and the next run tries again.
		await updateMemberEntityStatus(organizationId, member.email, "active", member.role);
		await provisionMemberAndCoreIdentities(organizationId, {
			userId,
			email: member.email,
			name: member.name,
			image: member.image,
			role: member.role,
		});
		return "repaired";
	});
}

/**
 * Provisioning finds the `$member` record by email. An email can be on another
 * user's record (they changed theirs, or the record was edited), and adopting
 * that record would make both users the same member.
 */
async function emailRecordIsClaimed(organizationId: string, userId: string, email: string): Promise<boolean> {
	const { emailField } = await resolveMemberSchemaFields(organizationId);
	const rows = await getDb()`
    SELECT 1
    FROM entities e
    JOIN entity_types et ON et.id = e.entity_type_id AND et.slug = '$member'
    JOIN entity_identities ei ON ei.entity_id = e.id AND ei.organization_id = e.organization_id
    WHERE e.organization_id = ${organizationId}
      AND e.deleted_at IS NULL
      AND e.metadata->>${emailField} = ${email}
      AND ei.namespace = 'auth_user_id'
      AND ei.identifier <> ${userId}
      AND ei.deleted_at IS NULL
    LIMIT 1
  `;
	return rows.length > 0;
}
