import { Hono } from "hono";
import type { Context } from "hono";
import { deriveAppPrincipalId, isHostedRedirectUri } from "../auth/app-principal";
import { resolveBaseUrl, safeOrigin } from "../auth/base-url";
import { mcpAuth } from "../auth/middleware";
import { type LiveLogin, OAuthClientsStore, type OAuthMcpLevel } from "../auth/oauth/clients";
import { isTokenDerivedSession } from "../auth/oauth/scopes";
import {
	findUngrantedMemberWorkspace,
	isMultiWorkspaceGrantIssuanceEnabled,
	type LiveGrantMembership,
	listLiveGrantMemberships,
	MAX_GRANTED_ORGANIZATIONS,
} from "../auth/oauth/workspace-grants";
import { getDb, pgTextArray } from "../db/client";
import type { Env } from "../index";
import { isAdminOrOwnerRole } from "../tools/access-control";
import { revokeInMemoryMcpSessionsForClient } from "../mcp-handler";

/**
 * A person's own connected-app logins, read and changed from Lobu's web app.
 * A login is one `(user, client_id)` pair: every DCR registration and every
 * `lobu login` is its own client. A change edits the live token rows in place
 * (`OAuthClientsStore.updateLogin`), so the app's next call carries the new
 * workspaces and level without reconnecting.
 *
 * Only a person's own browser sign-in may use these routes. A bearer, an MCP
 * session, or a token-derived web session is refused, so an agent can never
 * change the login it is calling with.
 */
const routes = new Hono<{ Bindings: Env }>();
const LEVELS: readonly OAuthMcpLevel[] = ["read", "write", "admin"];

function interactiveUserId(c: Context<{ Bindings: Env }>): string | null {
	if (c.get("authSource") !== "session" || c.get("mcpAuthInfo")) return null;
	if (isTokenDerivedSession(c.get("session"))) return null;
	return c.get("user")?.id ?? null;
}

function forbidden(c: Context<{ Bindings: Env }>) {
	return c.json(
		{
			error: "forbidden",
			message: "Only you can change your logins, from the Lobu web app. Connected apps and tokens cannot.",
		},
		403,
	);
}

function notFound(c: Context<{ Bindings: Env }>) {
	return c.json({ error: "not_found", message: "You have no live login for this app." }, 404);
}

function redirectHost(redirectUris: readonly string[]): string | null {
	const hosted = redirectUris.find(isHostedRedirectUri);
	return hosted ? new URL(hosted).hostname : null;
}

/** A request's workspace list: absent is empty, anything malformed is null. */
function workspaceList(value: unknown): string[] | null {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) return null;
	const items = value.map((item) => (typeof item === "string" ? item.trim() : ""));
	return items.every(Boolean) ? items : null;
}

/**
 * The granted workspaces the person can still reach. Separate live grants can
 * retain different workspaces after reauthorization, so their union is
 * resolved in bounded batches: the resolver's limit is per grant.
 */
async function reachableWorkspaces(userId: string, ids: readonly string[]): Promise<LiveGrantMembership[]> {
	const workspaces: LiveGrantMembership[] = [];
	for (let start = 0; start < ids.length; start += MAX_GRANTED_ORGANIZATIONS) {
		workspaces.push(...await listLiveGrantMemberships({
			userId,
			grantedOrganizationIds: ids.slice(start, start + MAX_GRANTED_ORGANIZATIONS),
		}));
	}
	return workspaces;
}

/**
 * The login's stored workspaces named by id or slug. Membership is not needed:
 * leaving a workspace must not keep an app's access to it for a later rejoin.
 * Names the login doesn't hold are already removed.
 */
async function grantedIdsMatching(granted: readonly string[], names: readonly string[]): Promise<string[]> {
	if (names.length === 0) return [];
	const rows = await getDb()`
		SELECT id FROM organization
		WHERE id = ANY(${pgTextArray([...granted])}::text[])
			AND slug = ANY(${pgTextArray([...names])}::text[])
	`;
	const bySlug = rows.map((row) => String(row.id));
	return [...new Set(granted)].filter((id) => names.includes(id) || bySlug.includes(id));
}

async function loginWorkspaces(userId: string, login: LiveLogin) {
	const workspaces = await reachableWorkspaces(userId, login.grantedOrganizationIds);
	return workspaces.map(({ id, slug, name }) => ({
		id,
		slug,
		name,
		home: login.homeOrganizationIds.includes(id),
	}));
}

routes.get("/:clientId", mcpAuth, async (c) => {
	const userId = interactiveUserId(c);
	if (!userId) return c.get("user") ? forbidden(c) : c.json({ error: "unauthorized" }, 401);
	const clientId = c.req.param("clientId");
	if (!clientId) return notFound(c);
	const store = new OAuthClientsStore(getDb());
	const login = await store.getLiveLogin(clientId, userId);
	if (!login) return notFound(c);
	return c.json({
		client_id: login.clientId,
		client_name: login.clientName,
		redirect_host: redirectHost(login.redirectUris),
		app_key: deriveAppPrincipalId({
			kind: "oauth",
			clientId: login.clientId,
			clientName: login.clientName,
			authorizationGrantType: login.authorizationGrantType,
			redirectUris: login.redirectUris,
		}),
		created_at: login.createdAt,
		last_used_at: login.lastUsedAt,
		level: login.level,
		workspaces: await loginWorkspaces(userId, login),
		multiple_workspaces_allowed: isMultiWorkspaceGrantIssuanceEnabled(c.env ?? {}),
	});
});

routes.post("/:clientId/access", mcpAuth, async (c) => {
	const userId = interactiveUserId(c);
	if (!userId) return c.get("user") ? forbidden(c) : c.json({ error: "unauthorized" }, 401);

	// Like OAuth consent, changing a cookie-authenticated grant requires a
	// same-origin browser request. An invalid Origin must not fall back to Referer.
	const origin = safeOrigin(c.req.header("origin") ?? c.req.header("referer"));
	const allowedOrigins = new Set([
		new URL(c.req.url).origin,
		resolveBaseUrl({ request: c.req.raw, skipEnvOverride: true }),
	]);
	if (!origin || !allowedOrigins.has(origin)) {
		return c.json({ error: "forbidden", message: "Invalid request origin." }, 403);
	}

	const invalid = (message: string) => c.json({ error: "invalid_request", message }, 400);
	const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
	const addInput = workspaceList(body?.add);
	const removeInput = workspaceList(body?.remove);
	if (!addInput || !removeInput) {
		return invalid("add and remove must be lists of workspace slugs or ids.");
	}
	// Removal can cover the union of separate grants; issuance limits only additions.
	if (addInput.length > MAX_GRANTED_ORGANIZATIONS) {
		return invalid(`add must be a list of at most ${MAX_GRANTED_ORGANIZATIONS} workspace slugs or ids.`);
	}
	const levelInput = body?.level ?? null;
	if (levelInput !== null && !LEVELS.includes(levelInput as OAuthMcpLevel)) {
		return invalid("level must be read, write, or admin.");
	}
	const level = levelInput as OAuthMcpLevel | null;
	const disconnect = body?.disconnect ?? false;
	if (typeof disconnect !== "boolean") return invalid("disconnect must be true or false.");
	if (addInput.length === 0 && removeInput.length === 0 && !level) {
		return invalid("Nothing to change: pass add, remove, or level.");
	}

	const clientId = c.req.param("clientId");
	if (!clientId) return notFound(c);
	const store = new OAuthClientsStore(getDb());
	// Check the login first so a stranger's client id is a plain 404.
	const login = await store.getLiveLogin(clientId, userId);
	if (!login) return notFound(c);

	const added: LiveGrantMembership[] = [];
	for (const slugOrId of addInput) {
		const workspace = await findUngrantedMemberWorkspace({ userId, slugOrId });
		if (!workspace) {
			return c.json(
				{ error: "not_a_member", message: `You are not a member of ${slugOrId}.`, workspace: slugOrId },
				403,
			);
		}
		added.push(workspace);
	}
	const add = [...new Set(added.map(({ id }) => id))];
	const granted = await reachableWorkspaces(userId, login.grantedOrganizationIds);
	const remove = await grantedIdsMatching(login.grantedOrganizationIds, removeInput);
	if (add.some((id) => remove.includes(id))) {
		return invalid("A workspace cannot be both added and removed.");
	}

	const result = [...added, ...granted.filter(({ id }) => !remove.includes(id))];
	// Removing the last workspace ends the login, so there is no level to set.
	const ending = remove.length > 0 && result.length === 0;
	if (level === "admin" && !ending) {
		const candidates = result.filter(({ role }) => isAdminOrOwnerRole(role));
		let allowed = false;
		for (const { id } of candidates) {
			// Re-read through company sign-in, which can withhold the stored role.
			const workspace = await findUngrantedMemberWorkspace({ userId, slugOrId: id });
			allowed = isAdminOrOwnerRole(workspace?.role ?? null);
			if (allowed) break;
		}
		if (!allowed) {
			return c.json(
				{
					error: "admin_role_required",
					message: "Admin access needs a workspace where you are an owner or admin.",
				},
				403,
			);
		}
	}

	const multiple = isMultiWorkspaceGrantIssuanceEnabled(c.env ?? {});
	const slugOf = (id: string) => [...added, ...granted].find((workspace) => workspace.id === id)?.slug ?? id;
	const saved = await store.updateLogin({
		clientId,
		userId,
		add,
		remove,
		level: ending ? null : level,
		disconnect,
		maxWorkspaces: multiple ? MAX_GRANTED_ORGANIZATIONS : 1,
	});
	switch (saved.status) {
		case "not_found":
			return notFound(c);
		case "sso_required":
			return c.json(
				{ error: "sso_required", message: saved.message, workspace: slugOf(saved.organizationId) },
				403,
			);
		case "would_disconnect":
			return c.json(
				{
					error: "would_disconnect",
					message: "This removes the app's last workspace, which disconnects it. Confirm to go on.",
				},
				409,
			);
		case "home_workspace": {
			const workspace = slugOf(saved.organizationId);
			return c.json(
				{
					error: "home_workspace",
					message: `This app signed in through ${workspace}, so it can only leave it by disconnecting.`,
					workspace,
				},
				409,
			);
		}
		case "too_many_workspaces":
			return multiple
				? c.json(
						{
							error: "too_many_workspaces",
							message: `A login can reach at most ${saved.limit} workspaces. Remove one from this app first.`,
						},
						409,
					)
				: c.json(
						{
							error: "single_workspace_login",
							message:
								"This Lobu server allows one workspace per login. Reconnect the app and choose this workspace instead.",
						},
						409,
					);
		case "ok":
			break;
	}
	// The stored sessions went with the grant; close the live transports too.
	for (const organizationId of remove) {
		await revokeInMemoryMcpSessionsForClient(clientId, organizationId, userId);
	}
	const after = saved.disconnected ? null : await store.getLiveLogin(clientId, userId);
	return c.json({
		client_id: clientId,
		level: after?.level ?? null,
		workspaces: after ? await loginWorkspaces(userId, after) : [],
		disconnected: saved.disconnected,
	});
});

export const loginRoutes = routes;
