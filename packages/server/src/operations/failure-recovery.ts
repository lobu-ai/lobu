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

type FailureRecovery = { fix?: OperationFix; repairVersion?: string; repairAccessInstruction?: string };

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
				if (!remedy || remedy.kind === "grant_workspace") return { repairAccessInstruction: error.message };
				const { ownerSlug: workspace } = await getOrgUrlContext(ctx);
				if (remedy.kind === "ask_admin") return { fix: { action: "ask_admin", who: "workspace_admin", workspace } };
				const url = workspace && loginGrantUrl(workspace, remedy.level, ctx);
				const fix: OperationFix = { action: "raise_access", who: "you", workspace, ...(url ? { url } : {}) };
				return {
					fix,
					...(ctx.tokenType === "pat" ? { repairAccessInstruction: operationFixInstruction(fix, ctx.tokenType) } : {}),
				};
			}
		}
		if (!ctx.userId) return {};
		const visible = compileConnectionRowVisibility(authzScopeFromToolContext(ctx), "c");
		const [row] = await sql`
			SELECT c.id, c.created_by, ap.profile_kind, ap.status AS auth_status, c.status,
				dw.id AS device_id, dw.user_id AS device_owner,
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
