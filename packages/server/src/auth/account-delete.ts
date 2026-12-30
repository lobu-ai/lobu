import { APIError, type BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware, getAuthoritativeSessionFromCtx } from "better-auth/api";
import { type DbClient, getDb } from "../db/client";
import logger from "../utils/logger";
import { requestWorkspaceDeletion } from "../workspace/deletion";
import { organizationLiveSql, userLiveSql } from "../workspace/deletion-state";
import { findExistingPersonalOrg } from "./personal-org-provisioning";

export const ACCOUNT_DELETE_PATH = "/delete-user";

const DELETED = {
	code: "ACCOUNT_DELETED",
	message: "This account has been deleted. Contact support if you need it back.",
};

/** Live team workspaces that would be left without an owner. */
async function soleOwnedWorkspaces(sql: DbClient, userId: string): Promise<string[]> {
	const rows = await sql<{ name: string }>`
		SELECT o.name FROM organization o
		JOIN member m ON m."organizationId" = o.id AND m."userId" = ${userId} AND m.role = 'owner'
		WHERE ${sql.unsafe(organizationLiveSql("o"))}
			AND (o.metadata::jsonb ->> 'personal_org_for_user_id') IS DISTINCT FROM ${userId}
			AND NOT EXISTS (
				SELECT 1 FROM member other JOIN "user" u ON u.id = other."userId"
				WHERE other."organizationId" = o.id AND other.role = 'owner'
					AND other."userId" <> ${userId} AND ${sql.unsafe(userLiveSql("u"))}
			)
		ORDER BY o.name
	`;
	return rows.map((row) => row.name);
}

/**
 * Owns Better Auth's `POST /delete-user`, as `workspaceDeletionPlugin` owns
 * `/organization/delete`: the hook answers the request, and Better Auth's own
 * delete stays disabled. It closes the account and the personal workspace.
 * Erasing the data is a separate step (docs/design/workspace-deletion.md).
 *
 * Register it after `accountSecurity`, which requires a recent browser sign-in
 * for this path.
 */
export function accountDeletionPlugin(): BetterAuthPlugin {
	return {
		id: "account-deletion",
		schema: { user: { fields: { deletionRequestedAt: {
			type: "date", fieldName: "deletion_requested_at", required: false, input: false, returned: false,
		} } } },
		init({ internalAdapter }) {
			return { options: { databaseHooks: { session: { create: { before: async (session, ctx) => {
				// Through Better Auth's adapter: company sign-in creates the session in
				// a transaction, which must not wait for a second connection.
				const user = await internalAdapter.findUserById(session.userId) as { deletionRequestedAt?: Date | null } | null;
				if (!user?.deletionRequestedAt) return;
				// Social and email-link sign-ins are page loads, so show the reason there.
				if (ctx?.method === "GET") {
					throw ctx.redirect(`/auth/login?${new URLSearchParams({ error: DELETED.code, error_description: DELETED.message })}`);
				}
				throw new APIError("FORBIDDEN", DELETED);
			} } } } } };
		},
		hooks: {
			before: [{ matcher: (ctx) => ctx.path === ACCOUNT_DELETE_PATH, handler: createAuthMiddleware(async (ctx) => {
				const incoming = await getAuthoritativeSessionFromCtx(ctx);
				if (!incoming) throw new APIError("UNAUTHORIZED");
				const userId = incoming.user.id;
				const sql = getDb();
				const owned = await soleOwnedWorkspaces(sql, userId);
				if (owned.length > 0) {
					throw new APIError("CONFLICT", {
						code: "ONLY_OWNER_OF_WORKSPACE",
						message: `You are the only owner of ${owned.join(", ")}. Make someone else an owner or delete the workspace first.`,
					});
				}
				const personal = await findExistingPersonalOrg(userId, sql);
				if (personal) {
					await requestWorkspaceDeletion(sql, { organizationId: personal.id, requestedBy: userId, actorSource: "ui" });
				}
				await sql.begin(async (tx) => {
					await tx`
						UPDATE "user" SET deletion_requested_at = COALESCE(deletion_requested_at, now()) WHERE id = ${userId}
					`;
					await tx`DELETE FROM session WHERE "userId" = ${userId}`;
				});
				logger.info({ event: "account_deletion_requested", userId }, "[Auth] Account deletion requested");
				return ctx.json({ success: true, message: "User deleted" });
			}) }],
		},
	};
}
