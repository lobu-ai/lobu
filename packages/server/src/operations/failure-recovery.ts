import type { ToolErrorCode } from "@lobu/core";
import type { OperationFix } from "@lobu/core/contracts/tools/manage-operations";
import { compileConnectionRowVisibility } from "../authz/connection-visibility";
import { authzScopeFromToolContext } from "../authz/scope";
import { getDb } from "../db/client";
import { GATEWAY_INLINE_OWNER_PREFIX } from "../runs/run-lease";
import { AccessDeniedError } from "../tools/access-control";
import { accessRemedyOf, loginGrantUrl, operationFixInstruction } from "../tools/access-fix";
import { enforceActionAccess } from "../tools/admin/action-router";
import { callerIsAdmin } from "../tools/admin/helpers/db-helpers";
import type { ToolContext } from "../tools/registry";
import { getOrgUrlContext } from "../tools/view-urls";
import { findBundledConnectorFile } from "../utils/connector-catalog";
import { DEVICE_ONLINE_WINDOW_SECONDS } from "../utils/device-liveness";
import { deviceServesWorkspaceSql } from "../utils/device-home";
import { buildConnectionAuthUrl } from "../utils/url-builder";
import { connectionBrowserResource } from "../connectors/browser-resource";
import { browserConnectionSlot } from "../worker-api/dispatch-chrome-action";

/** `recoveryInstruction` is the next step in words, when no {@link OperationFix} expresses it. */
type FailureRecovery = { fix?: OperationFix; repairVersion?: string; recoveryInstruction?: string };

/** At most this many other browsers are named, so the guidance stays bounded. */
const OTHER_BROWSER_LIMIT = 3;

interface OtherBrowser {
	id: string;
	label: string | null;
	/** A connection for the same connector already on this browser; another one cannot be moved there. */
	connection_id: number | null;
	/** The Chrome connection an explicit browser target names to run in this browser; another one cannot be moved there. */
	browser_connection_id: number | null;
}

/** Recheck the saved run, current connection and device ownership before generating a human link. */
export async function failureRecovery(
	runId: number, connectorKey: string, ctx: ToolContext,
	code: ToolErrorCode | null | undefined, dependencyReason: string | undefined, local: boolean,
): Promise<FailureRecovery> {
	const auth = code === "AUTH_MISSING" || code === "AUTH_INVALID";
	const offline = dependencyReason === "browser_offline" || code === "UPSTREAM_UNAVAILABLE";
	const source = local && !dependencyReason && (!code || code === "INTERNAL");
	if (!auth && !offline && !source) return {};
	const sql = getDb();
	try {
		if (source) {
			if (findBundledConnectorFile(connectorKey)) return {};
			const [row] = await sql<{ version: string }>`
				SELECT cv.version FROM runs r JOIN connector_versions cv ON cv.organization_id = r.organization_id
					AND cv.connector_key = r.connector_key AND cv.version = r.connector_version
				WHERE r.organization_id = ${ctx.organizationId} AND r.id = ${runId}
					AND starts_with(r.claimed_by, ${GATEWAY_INLINE_OWNER_PREFIX}) AND r.exit_reason = 'error_message'
					AND cv.created_at <= r.created_at AND cv.source_code IS NOT NULL AND cv.source_complete IS TRUE AND cv.compiled_code IS NOT NULL
			`;
			if (!row) return {};
			try {
				await enforceActionAccess("manage_connections", "update_connector_source", ctx);
				return { repairVersion: row.version };
			} catch (error) {
				if (!(error instanceof AccessDeniedError)) throw error;
				const remedy = accessRemedyOf(error);
				if (!remedy || remedy.kind === "grant_workspace") return { recoveryInstruction: error.message };
				const { ownerSlug: workspace } = await getOrgUrlContext(ctx);
				if (remedy.kind === "ask_admin") return { fix: { action: "ask_admin", who: "workspace_admin", workspace } };
				const url = workspace && loginGrantUrl(workspace, remedy.level, ctx);
				const fix: OperationFix = { action: "raise_access", who: "you", workspace, ...(url ? { url } : {}) };
				return {
					fix,
					...(ctx.tokenType === "pat" ? { recoveryInstruction: operationFixInstruction(fix, ctx.tokenType) } : {}),
				};
			}
		}
		if (!ctx.userId) return {};
		const visible = compileConnectionRowVisibility(authzScopeFromToolContext(ctx), "c");
		const [row] = await sql`
			SELECT c.id, c.created_by, ap.profile_kind, ap.status AS auth_status, c.status,
				dw.id AS device_id, dw.user_id AS device_owner, dw.platform AS device_platform,
				ap.device_worker_id AS profile_device_id,
				dw.last_seen_at > now() - make_interval(secs => ${DEVICE_ONLINE_WINDOW_SECONDS}) AS online
			FROM runs r JOIN connections c ON c.id = r.connection_id AND c.organization_id = r.organization_id
			LEFT JOIN auth_profiles ap ON ap.id = c.auth_profile_id AND ap.organization_id = c.organization_id
			LEFT JOIN device_workers dw ON dw.id = c.device_worker_id
				AND ${deviceServesWorkspaceSql(sql, sql`c.organization_id`)}
				AND dw.id::text = COALESCE(r.run_metadata->'browser_binding'->>'device_worker_id', r.target_device_worker_id::text)
			WHERE r.organization_id = ${ctx.organizationId} AND r.id = ${runId}
				AND c.deleted_at IS NULL ${sql.unsafe(visible)}
		`;
		if (!row) return {};
		const { ownerSlug: workspace, baseUrl } = await getOrgUrlContext(ctx);
		if (offline && row.device_id && row.device_owner === ctx.userId && row.online !== true) {
			const url = workspace && baseUrl ? `${baseUrl}/${encodeURIComponent(workspace)}/connectors/device/${encodeURIComponent(row.device_id)}` : undefined;
			// Several browsers can be signed in to different accounts, so another
			// online one is never a substitute: name it so the agent can ask the
			// user, and leave the offline binding in place.
			const others = row.device_platform === "chrome-extension"
				? await otherOnlineBrowsers(Number(row.id), String(row.device_id), connectorKey, ctx)
				: [];
			if (others.length > 0) {
				const browser = await connectionBrowserResource(ctx.organizationId, Number(row.id));
				return { recoveryInstruction: otherBrowserInstruction({
					connectionId: Number(row.id), connectorKey, browsers: others, wakeUrl: url,
					// The same bindings `connections.update` refuses to move: a declared
					// account probe, or an auth profile captured on the offline browser.
					accountBound: !!browser?.requirement.accountProbe || !!row.profile_device_id,
				}) };
			}
			return { fix: { action: "wake_device", who: "you", workspace, ...(url ? { url } : {}) } };
		}
		if (auth && ["oauth_account", "interactive"].includes(row.profile_kind) &&
			(["revoked", "pending_auth"].includes(row.auth_status) || ["revoked", "pending_auth"].includes(row.status))) {
			if (row.created_by !== ctx.userId && !await callerIsAdmin(sql, ctx))
				return { fix: { action: "ask_admin", who: "workspace_admin", workspace } };
			const url = workspace && baseUrl ? buildConnectionAuthUrl(workspace, connectorKey, Number(row.id), baseUrl) : undefined;
			return { fix: { action: "reconnect", who: "you", workspace, ...(url ? { url } : {}) } };
		}
	} catch {
		// The original failure remains actionable even if optional recovery metadata is unavailable.
	}
	return {};
}

/** The caller's other online browsers serving this workspace, freshest first. */
async function otherOnlineBrowsers(connectionId: number, offlineDeviceId: string, connectorKey: string, ctx: ToolContext): Promise<OtherBrowser[]> {
	const sql = getDb();
	const visible = compileConnectionRowVisibility(authzScopeFromToolContext(ctx), "other");
	const browsers = await sql<Omit<OtherBrowser, "browser_connection_id">>`
		SELECT dw.id, dw.label, (
			SELECT other.id FROM connections other
			WHERE other.organization_id = ${ctx.organizationId} AND other.connector_key = ${connectorKey}
				AND other.device_worker_id = dw.id AND other.id <> ${connectionId} AND other.deleted_at IS NULL
				${sql.unsafe(visible)}
			ORDER BY other.id LIMIT 1
		) AS connection_id
		FROM device_workers dw
		WHERE dw.user_id = ${ctx.userId ?? null} AND dw.id <> ${offlineDeviceId}::uuid
			AND dw.platform = 'chrome-extension' AND dw.capabilities::jsonb @> '["browser.debugger"]'::jsonb
			AND ${deviceServesWorkspaceSql(sql, ctx.organizationId)}
			AND dw.last_seen_at > now() - make_interval(secs => ${DEVICE_ONLINE_WINDOW_SECONDS})
		ORDER BY dw.last_seen_at DESC, dw.id
		LIMIT ${OTHER_BROWSER_LIMIT}
	`;
	// A browser whose Chrome slot is held by a connection no operation can
	// target (a paused one, for instance) can take neither an explicit target
	// nor a moved Chrome connection, so it is not offered.
	const slotted = await Promise.all(browsers.map(async (browser) => {
		const slot = await browserConnectionSlot(ctx.organizationId, ctx.userId ?? null, browser.id, sql);
		return slot ? { ...browser, browser_connection_id: slot.connectionId } : null;
	}));
	return slotted.filter((browser): browser is OtherBrowser => browser !== null);
}

/**
 * What to do when the bound browser is offline and the owner has another one
 * online. Moving a connection changes which browser, and so which signed-in
 * account, runs it: the agent asks the user and never decides alone.
 */
function otherBrowserInstruction(input: {
	connectionId: number; connectorKey: string; browsers: OtherBrowser[]; wakeUrl?: string; accountBound: boolean;
}): string {
	const named = input.browsers.map((browser) => `${browser.label ? `${JSON.stringify(browser.label)} ` : ""}(device_worker_id ${browser.id}${
		browser.connection_id != null ? `, already used by connection ${browser.connection_id} for this connector` : ""}${
		browser.browser_connection_id != null ? `, Chrome connection ${browser.browser_connection_id}` : ""})`).join(", ");
	// An explicit browser target must name the chosen browser's own Chrome
	// connection, or the run fails closed as a binding mismatch.
	const target = "If the operation's input names a Chrome connection, name the chosen browser's Chrome connection listed above instead; only if that browser has none, move the named Chrome connection to it with client.connections.update the same way.";
	const wake = `bring the bound browser online${input.wakeUrl ? ` using ${input.wakeUrl}` : ""}`;
	const taken = input.browsers.some((browser) => browser.connection_id != null)
		? " A browser that already has a connection for this connector cannot take this one; with the user's confirmation, run the operation on that connection instead."
		: "";
	const intro = `The browser this connection is bound to is offline. The user also has another browser online in this workspace: ${named}. It may be a different Chrome profile signed in to different accounts, so it is not a substitute and nothing moves on its own.`;
	if (input.accountBound) {
		return `${intro} This connection's account is bound to the offline browser and cannot be moved to another browser. Ask the user to ${wake}, then try again. If the user instead wants to use one of the other browsers, that is a new account binding: only after the user confirms, create a connection there with client.connections.create({ connector_key: ${JSON.stringify(input.connectorKey)}, device_worker_id: "<chosen id>" }), have the user sign in to the intended account in that browser, verify it with client.connections.test(<new connection_id>), and confirm with the user that the verified account is the one they meant before running the operation on the new connection. ${target}${taken}`;
	}
	return `${intro} Ask the user whether to ${wake}, or to move this connection to one of those browsers. Only after the user confirms the browser, move it with client.connections.update({ connection_id: ${input.connectionId}, device_worker_id: "<chosen id>" }) and run the operation again. ${target}${taken}`;
}
