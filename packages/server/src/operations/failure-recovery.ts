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
import { browserReopenInstruction } from "../connectors/browser-reopen";
import { browserConnectionSlot } from "../worker-api/dispatch-chrome-action";

/** `recoveryInstruction` is the next step in words, when no {@link OperationFix} expresses it. */
type FailureRecovery = { fix?: OperationFix; repairVersion?: string; recoveryInstruction?: string };

/** At most this many other browsers are named, so the guidance stays bounded. */
const OTHER_BROWSER_LIMIT = 3;
/** Online browsers read before filtering; one owner's fleet is far smaller. */
const OTHER_BROWSER_SCAN_LIMIT = 20;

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
				dw.id AS device_id, dw.user_id AS device_owner, dw.platform AS device_platform, dw.label AS device_label,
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
			const fix: OperationFix = { action: "wake_device", who: "you", workspace, ...(url ? { url } : {}) };
			if (row.device_platform !== "chrome-extension") return { fix };
			return { fix, recoveryInstruction: await offlineBrowserInstruction({
				connectionId: Number(row.id), connectorKey, offlineDeviceId: String(row.device_id),
				label: row.device_label, profileDeviceId: row.profile_device_id, wakeUrl: url,
				// Only the typed dispatch reason says the bound browser itself is
				// offline; a generic upstream outage never suggests another browser.
				offerOthers: dependencyReason === "browser_offline", ctx,
			}) };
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

/**
 * Reopening the bound browser comes first: it is usually a closed Chrome
 * window or profile. Only for a typed offline browser, and only when the
 * owner has another browser the move would actually work on, a second
 * paragraph names it as an option the user confirms. Several browsers can be
 * signed in to different accounts, so another one is never a substitute and
 * nothing moves on its own. The optional lookups never cost the reopen text.
 */
async function offlineBrowserInstruction(input: {
	connectionId: number; connectorKey: string; offlineDeviceId: string; label: string | null;
	profileDeviceId: string | null; wakeUrl?: string; offerOthers: boolean; ctx: ToolContext;
}): Promise<string> {
	const browser = await connectionBrowserResource(input.ctx.organizationId, input.connectionId).catch(() => null);
	const reopen = `${browserReopenInstruction({ origins: browser?.requirement.origins, label: input.label })}${
		input.wakeUrl ? ` The user can check that browser at ${input.wakeUrl}.` : ""}`;
	if (!input.offerOthers) return reopen;
	// The same bindings `connections.update` refuses to move: a declared
	// account probe, or an auth profile captured on the offline browser.
	const accountBound = !!browser?.requirement.accountProbe || !!input.profileDeviceId;
	const others = await otherOnlineBrowsers({ ...input, accountBound, accountId: browser?.accountId ?? null }).catch(() => []);
	return others.length > 0
		? `${reopen} ${otherBrowserInstruction({ ...input, accountBound, browsers: others })}`
		: reopen;
}

/**
 * The owner's other online browsers this connection could actually use,
 * freshest first. A browser is left out when what holds its slot cannot be
 * used: a connection for this connector that is not active, not visible to
 * the caller, or bound to a different account; or a Chrome connection no
 * explicit target can name (a paused one, for instance). Every live row
 * reserves its device, so such a browser can take neither this connection nor
 * a moved one. The cap applies after that filter.
 */
async function otherOnlineBrowsers(input: {
	connectionId: number; connectorKey: string; offlineDeviceId: string; accountBound: boolean;
	accountId: string | null; ctx: ToolContext;
}): Promise<OtherBrowser[]> {
	const { ctx } = input;
	const sql = getDb();
	const visible = compileConnectionRowVisibility(authzScopeFromToolContext(ctx), "seen");
	const browsers = await sql<{
		id: string; label: string | null; occupant_id: number | null; occupant_status: string | null;
		occupant_account: string | null; occupant_visible: boolean | null;
	}>`
		SELECT dw.id, dw.label, occupant.id AS occupant_id, occupant.status AS occupant_status,
			occupant.account_id AS occupant_account, occupant.visible AS occupant_visible
		FROM device_workers dw
		LEFT JOIN LATERAL (
			SELECT other.id, other.status, ap.auth_data->>'account_id' AS account_id,
				EXISTS (SELECT 1 FROM connections seen WHERE seen.id = other.id ${sql.unsafe(visible)}) AS visible
			FROM connections other
			LEFT JOIN auth_profiles ap ON ap.id = other.auth_profile_id AND ap.organization_id = other.organization_id
			WHERE other.organization_id = ${ctx.organizationId} AND other.connector_key = ${input.connectorKey}
				AND other.device_worker_id = dw.id AND other.id <> ${input.connectionId} AND other.deleted_at IS NULL
			ORDER BY other.id LIMIT 1
		) occupant ON TRUE
		WHERE dw.user_id = ${ctx.userId ?? null} AND dw.id <> ${input.offlineDeviceId}::uuid
			AND dw.platform = 'chrome-extension' AND dw.capabilities::jsonb @> '["browser.debugger"]'::jsonb
			AND ${deviceServesWorkspaceSql(sql, ctx.organizationId)}
			AND dw.last_seen_at > now() - make_interval(secs => ${DEVICE_ONLINE_WINDOW_SECONDS})
		ORDER BY dw.last_seen_at DESC, dw.id
		LIMIT ${OTHER_BROWSER_SCAN_LIMIT}
	`;
	const usable: OtherBrowser[] = [];
	for (const browser of browsers) {
		if (usable.length >= OTHER_BROWSER_LIMIT) break;
		if (browser.occupant_id != null && (browser.occupant_status !== "active" || browser.occupant_visible !== true ||
			(input.accountBound && (!input.accountId || browser.occupant_account !== input.accountId)))) continue;
		const slot = await browserConnectionSlot(ctx.organizationId, ctx.userId ?? null, browser.id, sql);
		if (!slot) continue;
		usable.push({ id: browser.id, label: browser.label,
			connection_id: browser.occupant_id == null ? null : Number(browser.occupant_id), browser_connection_id: slot.connectionId });
	}
	return usable;
}

/** The option paragraph naming the owner's other usable browsers. */
function otherBrowserInstruction(input: {
	connectionId: number; connectorKey: string; browsers: OtherBrowser[]; accountBound: boolean;
}): string {
	const named = input.browsers.map((browser) => `${browser.label ? `${JSON.stringify(browser.label)} ` : ""}(device_worker_id ${browser.id}${
		browser.connection_id != null ? `, already used by connection ${browser.connection_id} for this connector` : ""}${
		browser.browser_connection_id != null ? `, Chrome connection ${browser.browser_connection_id}` : ""})`).join(", ");
	const intro = `Only if the user says that browser was replaced (for example, they re-paired the Lobu extension) and wants another one used: they also have another browser online in this workspace, ${named}. It may be a different Chrome profile signed in to different accounts, so it is not a substitute and nothing moves on its own; confirm with the user before any change.`;
	// An explicit browser target must name the chosen browser's own Chrome
	// connection, or the run fails closed as a binding mismatch.
	const target = "If the operation's input names a Chrome connection, name the chosen browser's Chrome connection listed above instead; only if that browser has none, move the named Chrome connection to it with client.connections.update the same way.";
	const taken = input.browsers.some((browser) => browser.connection_id != null)
		? " A browser that already has a connection for this connector cannot take this one; with the user's confirmation, run the operation on that connection instead."
		: "";
	if (input.accountBound) {
		return `${intro} This connection's account is bound to the offline browser and cannot be moved. Using another browser is a new account binding: have the user sign in to the intended account in that browser first, then create a connection there with client.connections.create({ connector_key: ${JSON.stringify(input.connectorKey)}, device_worker_id: "<chosen id>" }); creating it verifies the account signed in there. If setup ends pending, run its returned resume_call once the user is signed in. Confirm with the user that the verified account is the one they meant before running the operation on the new connection. ${target}${taken}`;
	}
	return `${intro} Once the user confirms the browser, move this connection with client.connections.update({ connection_id: ${input.connectionId}, device_worker_id: "<chosen id>" }) and run the operation again. ${target}${taken}`;
}
