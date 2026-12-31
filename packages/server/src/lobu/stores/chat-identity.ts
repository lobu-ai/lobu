import { type DbClient, getDb, pgTextArray } from "../../db/client.js";
import { chatUserIdentityFor } from "./chat-identity-sources.js";

/**
 * `entity_identities.source_connector` of a chat identity proven by a redeemed
 * DM link (connect/chat-identity-routes.ts) rather than by the provider's own
 * sign-in. The link only proves what the connection that delivered it
 * reported — and the organization that owns a BYO or device connection can
 * report any sender — so such a row is trusted ONLY inside its own
 * organization. Sign-in rows (`auth:signup`) are provider-proven and global.
 */
export const CHAT_LINK_IDENTITY_SOURCE = "chat:link";

/** `entity_identities.source_connector` of a chat identity proven by the provider's own sign-in. */
const SIGN_IN_IDENTITY_SOURCE = "auth:signup";

/**
 * The one trust rule for a `chat_ei` row read as proof of who a user is:
 * provider-proven rows hold everywhere; a link-proven row holds only in
 * `organizationId`, and nowhere when it is null. Every other row — a chat id a
 * connector attributed onto an entity by matching some other identity, for
 * instance — is data, not proof the member controls that chat account, so it
 * holds nowhere. Every reader that treats a chat identity as proof must apply
 * this, or one org's data becomes proof of identity in every org.
 */
export function chatIdentityTrustedIn(
	sql: DbClient,
	organizationId: string | null,
) {
	return sql`(chat_ei.source_connector = ${SIGN_IN_IDENTITY_SOURCE}
        OR (chat_ei.source_connector = ${CHAT_LINK_IDENTITY_SOURCE}
            AND chat_ei.organization_id = ${organizationId}))`;
}

/**
 * Resolve a chat-platform user to the Lobu `user` they are, using the entity
 * graph as the source of truth.
 *
 * This used to read a dedicated `chat_user_identities` table. It no longer
 * does: the same fact is already recorded, better, by `persistLoginChatIdentity`
 * (auth/subject-identities.ts) on every matching OAuth sign-in and token
 * refresh. That writer stamps `entity_identities` in the platform's own
 * namespace onto the signer's `$member` in each org they belong to — and
 * refuses to write anything it cannot key safely.
 *
 * The KEY SHAPE is per platform and comes from the connector-owned descriptor
 * (`chat-identity-sources.ts`), never from this file. Slack's is the composite
 * `TEAM:USER`, because two workspaces can legitimately contain the same bare
 * `U…` and a lookup keyed on the user id alone would map one workspace's person
 * onto another workspace's Lobu account. Google's is the bare account id,
 * because Google cannot mint that id twice. Callers use this to grant privilege
 * (approval clicks, owner re-bind), so a wrong key is a mis-grant, not merely a
 * wrong answer.
 *
 * NOTE: this is a 1:1 platform-identity → user link, NOT cross-platform identity
 * CONSOLIDATION (one human's Slack + Telegram + custom identities merged to one
 * canonical user). That merge layer is a separate design — see the identity-
 * consolidation RFC.
 */

/**
 * The Lobu user id a chat-platform user has linked to, or null.
 *
 * Registry-driven: a platform resolves only when a connector contributes a
 * `ChatUserIdentity` for it AND that descriptor can key the inbound ids. Every
 * other platform resolves null, which is the correct fail-closed answer — an
 * unlinked id must never resolve to the wrong user.
 *
 * FAILS CLOSED on ambiguity. The identity rows are org-scoped, so one human in
 * several orgs yields several rows; they normally all carry the same
 * `auth_user_id` because the same authenticated human signed in. If two
 * DISTINCT Lobu users are reachable from one workspace principal the graph is
 * inconsistent, and this returns null rather than picking one.
 *
 * Callers that may hold a Grid enterprise id (`E…`) OR a workspace id (`T…`)
 * should try both keys themselves (e.g. message team + connection
 * external_tenant_id) rather than collapsing isolation here.
 */
export async function resolveChatUserIdentity(
	platform: string,
	teamId: string | undefined,
	platformUserId: string,
	/** Admits link-proven rows from this organization only; omitted = none. */
	organizationId?: string,
): Promise<string | null> {
	const identity = chatUserIdentityFor(platform);
	if (!identity) return null;
	// Same key builder the writer uses, so the key matches byte-for-byte. Returns
	// null when the platform's scoping requirements aren't met (e.g. Slack
	// without a team id) — never a bare, unscoped id for a platform that needs one.
	const combined = identity.buildUserKey(teamId, platformUserId);
	if (!combined) return null;

	const rows = await getDb()<{ lobu_user_id: string }>`
    SELECT DISTINCT auth_ei.identifier AS lobu_user_id
    FROM entity_identities chat_ei
    JOIN entities e
      ON e.id = chat_ei.entity_id
     AND e.organization_id = chat_ei.organization_id
     AND e.deleted_at IS NULL
    JOIN entity_identities auth_ei
      ON auth_ei.organization_id = chat_ei.organization_id
     AND auth_ei.entity_id = chat_ei.entity_id
     AND auth_ei.namespace = 'auth_user_id'
     AND auth_ei.scope_key IS NULL
     AND auth_ei.source_connector = 'auth:signup'
     AND auth_ei.deleted_at IS NULL
    WHERE chat_ei.namespace = ${identity.namespace}
      AND chat_ei.identifier = ${combined}
      AND chat_ei.scope_key IS NULL
      AND chat_ei.deleted_at IS NULL
      AND ${chatIdentityTrustedIn(getDb(), organizationId ?? null)}
    LIMIT 2
  `;
	if (rows.length !== 1) return null;
	return rows[0].lobu_user_id;
}

/**
 * The member of `organizationId` a chat sender is, with their CURRENT role, or
 * null when the sender is unlinked, ambiguous, or linked to a Lobu user who is
 * not a member of that organization.
 *
 * The one place "chat sender → org member" is decided: approval clicks and the
 * principal a chat turn acts as both call this, so they can never disagree
 * about who a sender is. Callers layer their own role policy on the result.
 */
export async function resolveChatSenderMember(
	platform: string,
	teamId: string | undefined,
	platformUserId: string,
	organizationId: string,
): Promise<{ userId: string; role: string } | null> {
	const userId = await resolveChatUserIdentity(platform, teamId, platformUserId, organizationId);
	if (!userId) return null;
	const rows = await getDb()<{ role: string }>`
    SELECT m.role
    FROM "member" m
    WHERE m."userId" = ${userId}
      AND m."organizationId" = ${organizationId}
    LIMIT 2
  `;
	if (rows.length !== 1) return null;
	return { userId, role: rows[0].role };
}

/**
 * {@link resolveChatSenderMember} for a whole listing in one read. `inside`
 * says any user this sender could be is a current member of `organizationId`;
 * `userId` names the member, and stays null when more than one user claims the
 * chat id, member or not.
 */
export async function chatSenderMembers(
	senders: readonly { platform: string; teamId: string | undefined; platformUserId: string }[],
	organizationId: string,
): Promise<{ inside: boolean; userId: string | null }[]> {
	const keys = senders.map((sender) => {
		const identity = chatUserIdentityFor(sender.platform);
		const key = identity?.buildUserKey(sender.teamId, sender.platformUserId);
		return identity && key ? { namespace: identity.namespace, key } : null;
	});
	const claims = senders.map((): { userId: string; isMember: boolean }[] => []);
	const rows = !keys.some(Boolean) ? [] : await getDb()<{ position: number; user_id: string; is_member: boolean }>`
    SELECT DISTINCT wanted.position::int AS position, auth_ei.identifier AS user_id, m."userId" IS NOT NULL AS is_member
    FROM unnest(
      ${pgTextArray(keys.map((k) => k?.namespace ?? null))}::text[],
      ${pgTextArray(keys.map((k) => k?.key ?? null))}::text[]
    ) WITH ORDINALITY AS wanted(namespace, identifier, position)
    JOIN entity_identities chat_ei
      ON chat_ei.namespace = wanted.namespace
     AND chat_ei.identifier = wanted.identifier
     AND chat_ei.scope_key IS NULL
     AND chat_ei.deleted_at IS NULL
    JOIN entities e
      ON e.id = chat_ei.entity_id
     AND e.organization_id = chat_ei.organization_id
     AND e.deleted_at IS NULL
    JOIN entity_identities auth_ei
      ON auth_ei.organization_id = chat_ei.organization_id
     AND auth_ei.entity_id = chat_ei.entity_id
     AND auth_ei.namespace = 'auth_user_id'
     AND auth_ei.scope_key IS NULL
     AND auth_ei.source_connector = 'auth:signup'
     AND auth_ei.deleted_at IS NULL
    LEFT JOIN "member" m
      ON m."userId" = auth_ei.identifier
     AND m."organizationId" = ${organizationId}
    WHERE ${chatIdentityTrustedIn(getDb(), organizationId)}
  `;
	for (const row of rows) claims[row.position - 1]?.push({ userId: row.user_id, isMember: row.is_member });
	return claims.map((users) => ({
		inside: users.some((user) => user.isMember),
		userId: users.length === 1 && users[0].isMember ? users[0].userId : null,
	}));
}

/**
 * The REVERSE lookup: the platform user id a Lobu user has on `platform`
 * within `teamId`, or null. Used to address an owner directly on a platform
 * one of the org's bot connections lives in.
 *
 * Same source of truth as `resolveChatUserIdentity`, walked the other way:
 * from the `$member` carrying this `auth_user_id` to the platform id stamped
 * on it. Registry-driven like the forward direction — the platform's own
 * `ChatUserIdentity` supplies the namespace, how the search must be narrowed
 * (`userKeyScope`), and how a stored key turns back into an ADDRESSABLE id
 * (`platformUserIdFromKey`). The last one is not cosmetic: Slack stores
 * `TEAM:U…` and addresses `U…`, Google stores a bare account id and addresses
 * `users/<id>`, so a key handed to a DM call unconverted does not route.
 *
 * REFUSES rather than widens. A `team-prefix` platform with no usable team
 * yields null, never an unconstrained scan: Slack ids repeat across
 * workspaces, so an unnarrowed match could address the wrong person entirely.
 */
export async function resolveChatUserIdForUser(
	userId: string,
	platform: string,
	teamId: string | null | undefined,
	/** Admits link-proven rows from this organization only. */
	organizationId: string,
	sql: DbClient = getDb(),
): Promise<string | null> {
	const identity = chatUserIdentityFor(platform);
	if (!identity) return null;
	const scope = identity.userKeyScope(teamId);
	if (!scope) return null;
	const prefix = scope.kind === "team-prefix" ? scope.prefix : "";
	// `_` is a LIKE wildcard AND a character a team id may contain, so an
	// unescaped pattern like `T_ACME:%` would also match `TXACME:…` — returning
	// a user id from the wrong workspace. Escape all LIKE metacharacters so the
	// prefix matches literally. A `global` scope needs no pattern at all.
	const likePrefix = prefix.replace(/([\\%_])/g, "\\$1");
	const rows = await sql<{ identifier: string }>`
    SELECT DISTINCT chat_ei.identifier
    FROM entity_identities auth_ei
    JOIN entities e
      ON e.id = auth_ei.entity_id
     AND e.organization_id = auth_ei.organization_id
     AND e.deleted_at IS NULL
    JOIN entity_identities chat_ei
      ON chat_ei.organization_id = auth_ei.organization_id
     AND chat_ei.entity_id = auth_ei.entity_id
     AND chat_ei.namespace = ${identity.namespace}
     AND chat_ei.scope_key IS NULL
     AND chat_ei.deleted_at IS NULL
    WHERE auth_ei.namespace = 'auth_user_id'
      AND auth_ei.identifier = ${userId}
      AND auth_ei.scope_key IS NULL
      AND auth_ei.source_connector = 'auth:signup'
      AND auth_ei.deleted_at IS NULL
      AND chat_ei.identifier LIKE ${`${likePrefix}%`}
      AND ${chatIdentityTrustedIn(sql, organizationId)}
    LIMIT 2
  `;
	// FAILS CLOSED on ambiguity, exactly like `resolveChatUserIdentity`. The
	// stamps are org-scoped rows and are never deleted when superseded, so a user
	// who joins a second org, or whose Slack account id changes inside one
	// workspace, can hold two DISTINCT ids under the same `TEAM:` prefix. The
	// caller uses this as a DM recipient — picking arbitrarily sends the owner DM
	// to a stale chat account and loses it silently.
	if (rows.length !== 1) return null;
	return identity.platformUserIdFromKey(rows[0].identifier);
}
