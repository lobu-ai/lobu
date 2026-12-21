import { loadCallerActionAllowlists } from "../../../../authz/caller-action-allowlist";
import { BROWSER_VERIFY_OPERATION } from '@lobu/connector-sdk';
import { BROWSER_EXTENSION_UPDATE_REQUIRED, browserExtensionSupportsOrigins, selectedBrowserRequirement } from '../../../../connectors/browser-resource';
import {
	ListAvailableAction,
	type ManageOperationsResult,
} from "../schemas";
import type { Static } from "@sinclair/typebox";
import {
	readGrantedScopesFromAuthData,
	readRequestedScopesFromAuthData,
} from "../../../../auth/oauth/scopes";
import { limitsForTargets } from "../../../../authz/operation-quota-usage";
import { matchesQuota, readQuotaRules, unreadableLimitText } from "../../../../authz/operation-quota";
import { resolvePolicyPerson } from "../../../../authz/policy-person";
import { qualifiedOperationKey } from "./shared";
import { isPersonInWebApp } from "../../../../auth/direct-user-context";
import { resolveMaxAccessLevel, type ToolAccessLevel } from "../../../../auth/tool-access";
import { resolveAutomationConnectionVisibilityUserId } from "../../../../authz/automation-connection-visibility";
import { compileConnectionRowVisibility } from "../../../../authz/connection-visibility";
import { resolveActingPrincipal, listEntityApprovalPolicies } from "../../../../authz/entity-policy";
import { authzScopeFromToolContext } from "../../../../authz/scope";
import { getDb } from "../../../../db/client";
import { evaluateConnectorPolicy, type ConnectorPolicyResult, requesterPolicyExplanation, type UnknownConditionSide } from "../../../../authz/connector-policy";
import { listOperations } from "../../../../operations/connector-operations";
import { getMissingKnownOAuthScopes } from "../../../../operations/oauth-scope-readiness";
import type { AvailableOperation, OperationDescriptor } from "../../../../operations/types";
import {
	describeMissingBrowserExecutionPin,
	pinnedDeviceConnectorContractSql,
	hashlessManifestArtifactMayBeClaimed,
	isChromeNamespaceConnectorKey,
} from "../../../../utils/connector-execution-placement";
import {
	DEVICE_ONLINE_WINDOW_SECONDS,
	describeDeviceLastSeen,
} from "../../../../utils/device-liveness";
import { withFailureCode } from "../../../../utils/errors";
import { OPERATION_TARGET_NOT_FOUND_ERROR } from "../../helpers/connection-helpers";
import { buildConnectionAuthUrl, buildConnectionsUrl } from "../../../../utils/url-builder";
import {
	DEVICE_CONNECTOR_MANIFEST_UNAVAILABLE,
	describeDeviceConnectorOffline,
	describeDeviceConnectorSetupRequired,
	findDeviceConnectorReadiness,
	loadDeviceConnectorReadiness,
	type DeviceConnectorReadiness,
	type DeviceConnectorReadinessIndex,
} from "../../../../worker-api/device-connector-readiness";
import { isSystemContext, scopeDenialMessage } from "../../../access-control";
import type { ToolContext } from "../../../registry";
import { getOrgUrlContext } from "../../../view-urls";

type ExecutionTarget = {
	connection_id: number;
	slug: string;
	display_name: string;
	status: string;
	executable: boolean;
	reason: string;
	policy?: ConnectorPolicyResult;
};

type InternalExecutionTarget = ExecutionTarget & {
	auth_profile_kind: string | null;
	browserVerificationReady: boolean;
	granted_scopes: string[];
	granted_scopes_known: boolean;
	requested_scopes: string[];
};

type OperationTargetRow = {
  created_by: string|null;
  config: Record<string, unknown> | null;
	browser: unknown;
	auth_schema: unknown;
	device_platform: string | null;
	device_app_version: string | null;
	profile_device_id: string | null;
	profile_status: string | null;
	id: number;
	connector_key: string;
	slug: string;
	display_name: string | null;
	status: string;
	device_worker_id: string | null;
	device_online: boolean;
	device_last_seen_at: Date | string | null;
	device_bound: boolean;
	device_owner_user_id: string | null;
	connector_version: string | null;
	connector_manifest_backed: boolean;
	connector_manifest_hash: string | null;
	connector_runtime: Record<string, unknown> | null;
	auth_profile_kind: string | null;
	auth_data: Record<string, unknown> | null;
};
function executionTargetFromRow(
	row: OperationTargetRow,
	deviceReadiness?: DeviceConnectorReadiness,
): InternalExecutionTarget {
	const capabilityOnly = row.connector_manifest_hash == null &&
		hashlessManifestArtifactMayBeClaimed(row.connector_key, row.connector_runtime);
	if (capabilityOnly) deviceReadiness = undefined;
	const browser = selectedBrowserRequirement(row.browser, row.auth_schema, row.auth_profile_kind, !!row.device_worker_id, row.config);
	const browserBound = !!browser && !!row.device_worker_id && row.device_platform === "chrome-extension" &&
		(!browser.accountProbe || (row.auth_data?.mode === "live" && row.profile_device_id === row.device_worker_id && row.profile_status !== "revoked"));
	const browserVersionReady = browserExtensionSupportsOrigins(row.device_app_version);
	const base = {
		browserVerificationReady: browserBound && browserVersionReady && row.device_online && ["active", "pending_auth"].includes(row.status),
		connection_id: Number(row.id),
		slug: row.slug,
		display_name: row.display_name ?? row.slug,
		auth_profile_kind: row.auth_profile_kind,
		granted_scopes: readGrantedScopesFromAuthData(row.auth_data),
		granted_scopes_known: Object.hasOwn(row.auth_data ?? {}, "granted_scopes"),
		requested_scopes: readRequestedScopesFromAuthData(row.auth_data),
	};
	if (row.status !== "active") {
		return {
			...base,
			status: row.status,
			executable: false,
			reason: `Connection status is ${row.status}.`,
		};
	}
	if (browser && !browserBound) return { ...base, status: "setup_required", executable: false, reason: "Select and verify the connection’s paired Chrome browser account." };
	if (browser && row.device_online && !browserVersionReady) return { ...base, status: "setup_required", executable: false, reason: BROWSER_EXTENSION_UPDATE_REQUIRED };
	if (browser?.accountProbe && (!row.auth_data?.account_id || !row.auth_data?.verified_at || row.profile_status !== "active")) {
		return { ...base, status: "pending_auth", executable: false, reason: "Verify the signed-in account in the selected browser." };
	}
	const pinError = describeMissingBrowserExecutionPin(row.connector_key, row.device_worker_id);
	if (pinError) {
		return { ...base, status: "setup_required", executable: false, reason: pinError };
	}
	if (row.device_worker_id && !row.device_online) {
		// Fleet readiness cannot override an execution pin: dispatch remains
		// restricted to this exact device even when another owner device is ready.
		return {
			...base,
			status: "device_offline",
			executable: false,
			reason: `The connection's paired device is offline (${describeDeviceLastSeen(
				row.device_last_seen_at,
			)}).`,
		};
	}
	if (
		row.connector_manifest_backed && !capabilityOnly &&
		(row.connector_manifest_hash == null || !deviceReadiness)
	) {
		return {
			...base,
			status: "setup_required",
			executable: false,
			reason: DEVICE_CONNECTOR_MANIFEST_UNAVAILABLE,
		};
	}
	if (deviceReadiness?.state === "setup_required") {
		return {
			...base,
			status: "setup_required",
			executable: false,
			reason: describeDeviceConnectorSetupRequired(deviceReadiness),
		};
	}
	if (deviceReadiness?.state === "ready") {
		return {
			...base,
			status: "ready",
			executable: true,
			reason: "Connection is ready for execution.",
		};
	}
	if (deviceReadiness?.state === "device_offline") {
		return {
			...base,
			status: "device_offline",
			executable: false,
			reason: row.device_worker_id
				? "The paired device is not advertising the connector's selected manifest. Update or reconnect that device."
				: describeDeviceConnectorOffline(deviceReadiness),
		};
	}
	if (row.device_bound && !row.device_online) {
		// Say HOW stale, not just "offline". The caller's next question is
		// always "since when" — answering it here is the difference between
		// "my device died 20 minutes ago" and a dispatch that stalls for the
		// queue budget before failing with a guess.
		return {
			...base,
			status: "device_offline",
			executable: false,
			reason: `The connection's paired device is offline (${describeDeviceLastSeen(
				row.device_last_seen_at,
			)}).`,
		};
	}
	return {
		...base,
		status: "ready",
		executable: true,
		reason: "Connection is ready for execution.",
	};
}

function groupExecutionTargets(
	rows: OperationTargetRow[],
	deviceReadiness: DeviceConnectorReadinessIndex,
): Map<string, InternalExecutionTarget[]> {
	const grouped = new Map<string, InternalExecutionTarget[]>();
	for (const row of rows) {
		const targets = grouped.get(row.connector_key) ?? [];
		targets.push(
			executionTargetFromRow(
				row,
				findDeviceConnectorReadiness(deviceReadiness, {
					ownerUserId: row.device_owner_user_id,
					connectorKey: row.connector_key,
					connectorVersion: row.connector_version,
					manifestHash: row.connector_manifest_hash,
					deviceWorkerId: row.device_worker_id,
				}),
			),
		);
		grouped.set(row.connector_key, targets);
	}
	return grouped;
}

function operationReadinessReason(
	readiness: string,
	executable: boolean,
	sessionScopeReason: string,
): string {
	if (executable) return "At least one visible connection is ready.";
	if (readiness === "unsupported") {
		return "This connector's installed code does not implement this action (declared in the catalog but not executable).";
	}
	if (readiness === "disconnected") {
		return "No visible connection exists for this connector.";
	}
	if (readiness === "device_offline") {
		return "Every visible active device-bound connection is offline.";
	}
	if (readiness === "setup_required") {
		return "Connector setup is incomplete on every otherwise-available device.";
	}
	if (readiness === "scope_upgrade_required") {
		return "This operation needs OAuth scopes the connection has not granted. Reauthorize to grant them.";
	}
	if (readiness === "session_scope_required") {
		return sessionScopeReason;
	}
	if (readiness === "membership_required") {
		return MEMBERSHIP_REASON;
	}
	if (readiness === "blocked") {
		return "Organization policy blocks this operation on every visible connection.";
	}
	return `A visible connection has status ${readiness}.`;
}

function resolveOperationReadiness(targets: ExecutionTarget[]): {
	readyTarget: ExecutionTarget | undefined;
	executable: boolean;
	readiness: string;
} {
	const readyTarget = targets.find((target) => target.executable);
	if (readyTarget) {
		return { readyTarget, executable: true, readiness: "ready" };
	}
	if (targets.length === 0) {
		return {
			readyTarget: undefined,
			executable: false,
			readiness: "disconnected",
		};
	}
	if (targets.every((target) => target.status === "blocked")) {
		return { readyTarget: undefined, executable: false, readiness: "blocked" };
	}
	return {
		readyTarget: undefined,
		executable: false,
		readiness:
			targets.find((target) => target.status !== "blocked")?.status ??
			"inactive",
	};
}

/** Shared copy for the caller-membership gate: a non-member can't execute even
 * with mcp:write — routeAction denies at the membership check, so readiness
 * must point at joining the workspace, not upgrading scope. */
const MEMBERSHIP_REASON =
	"Executing operations requires workspace membership with write access. This caller is not a member of the organization.";

// Search only the public operation. A name match outranks descriptive prose,
// which in turn outranks incidental JSON schema text. Keep substring recall.
function operationRelevance(operation: AvailableOperation, tokens: string[]): number {
	if (!tokens.length) return 0;
	const names = [operation.connector_key, operation.connector_name, operation.operation_key, operation.name]
		.join(" ").toLocaleLowerCase();
	const words = names.split(/[^\p{L}\p{N}]+/u);
	const description = operation.description?.toLocaleLowerCase() ?? "";
	let schema: string | undefined;
	let score = 0;
	for (const token of tokens) {
		if (words.includes(token)) score += 5;
		else if (words.some((word) => word.startsWith(token))) score += 4;
		else if (names.includes(token)) score += 3;
		else if (description.includes(token)) score += 2;
		else {
			schema ??= JSON.stringify(operation.input_schema ?? {}).toLocaleLowerCase();
			if (!schema.includes(token)) return -1;
			score += 1;
		}
	}
	return score;
}

function buildOperationNextAction(args: {
	operation: OperationDescriptor;
	readyTarget: ExecutionTarget | undefined;
	readiness: string;
	remediationTarget: ExecutionTarget | undefined;
	remediationAuthKind: string | null | undefined;
	missingScopes: string[];
	requestedScopes: string[];
	viewUrl: string | undefined;
	sessionScopeReason: string;
}): Record<string, unknown> {
	const {
		operation,
		readyTarget,
		readiness,
		remediationTarget,
		remediationAuthKind,
		missingScopes,
		requestedScopes,
		viewUrl,
		sessionScopeReason,
	} = args;
	if (readiness === "session_scope_required") {
		return {
			action: "elevate_session_scope",
			sdk_method: "operations.execute",
			manual: true,
			reason: sessionScopeReason,
			note: "After reconnecting, call operations.listAvailable again to refresh readiness.",
		};
	}
	if (readiness === "membership_required") {
		return {
			action: "request_membership",
			sdk_method: "operations.execute",
			manual: true,
			reason: MEMBERSHIP_REASON,
			note: "Join the organization or ask an owner to grant membership before executing operations.",
		};
	}
	if (readyTarget) {
		const requiredInput =
			Array.isArray(operation.input_schema?.required) &&
			operation.input_schema.required.length > 0;
		if (requiredInput) {
			return {
				action: "provide_input",
				sdk_method: "operations.execute",
				requires_input: true,
				input_schema: operation.input_schema,
				arguments: [
					{
						connection_id: readyTarget.connection_id,
						operation_key: operation.operation_key,
					},
				],
			};
		}
		return {
			action: "execute",
			sdk_method: "operations.execute",
			arguments: [
				{
					connection_id: readyTarget.connection_id,
					operation_key: operation.operation_key,
					input: {},
				},
			],
		};
	}
	if (readiness === "disconnected") {
		return {
			action: "connect",
			sdk_method: "connections.connect",
			arguments: [{ connector_key: operation.connector_key }],
		};
	}
	if (readiness === "scope_upgrade_required") {
		return {
			action: "reauthorize",
			sdk_method: "connections.reauthenticate",
			connection_id: remediationTarget?.connection_id,
			requested_scopes: missingScopes,
			arguments: [
				remediationTarget?.connection_id,
				{
					requested_scopes: Array.from(
						new Set([...requestedScopes, ...missingScopes]),
					),
				},
			],
			instructions: "Call the returned SDK method to prepare authorization. Show the additional permissions and the exact returned connect_url to the user for consent. After they return, refresh operations.listAvailable for this connection; do not create another connection or feed.",
			...(viewUrl ? { view_url: viewUrl } : {}),
		};
	}
	if (readiness === "blocked") {
		return { action: "edit_policy", manual: true, instructions: "Ask a workspace administrator to change the organization policy." };
	}
	if (readiness === "paused") {
		return {
			action: "resume_connection",
			sdk_method: "connections.update",
			arguments: [
				{ connection_id: remediationTarget?.connection_id, status: "active" },
			],
		};
	}
	if (readiness === "unsupported") {
		// Not a connection/auth problem the caller can fix by wiring — the
		// installed connector code simply lacks an execute() for this action.
		return {
			action: "unsupported",
			manual: true,
			...(viewUrl ? { view_url: viewUrl } : {}),
		};
	}
	if (
		["pending_auth", "error", "revoked"].includes(readiness) &&
		["interactive", "oauth_account"].includes(remediationAuthKind ?? "")
	) {
		return {
			action: "reauthenticate",
			sdk_method: "connections.reauthenticate",
			arguments: [remediationTarget?.connection_id],
			...(viewUrl ? { view_url: viewUrl } : {}),
		};
	}
	return {
		action:
			readiness === "device_offline" ? "bring_device_online" : "open_setup",
		manual: true,
		...(viewUrl ? { view_url: viewUrl } : {}),
	};
}

function buildAvailableOperation(args: {
	operation: OperationDescriptor;
	internalTargets: InternalExecutionTarget[];
	includeInputSchema: boolean;
	viewUrl: string | undefined;
	connectionAuthUrl: (connectionId: number) => string | undefined;
	/** The caller's highest reachable access tier (role × MCP scopes). */
	callerMax: ToolAccessLevel;
	/**
	 * True for authenticated/anonymous non-members (memberRole null) — their
	 * blocker is workspace membership, not MCP scope, so readiness must say so.
	 */
	callerLacksMembership: boolean;
	/** Rendered once per listing: how this caller gets write access (see scopeDenialMessage). */
	sessionScopeReason: string;
	policyFor: (operation: OperationDescriptor, connectionId: number | null, side?: UnknownConditionSide) => ConnectorPolicyResult;
	hideBlocked: boolean;
	/** A matching stored usage limit this version cannot read: every call is refused until an admin fixes it. */
	unreadableLimit: (operation: OperationDescriptor, connectionId: number) => boolean;
}) {
	const { operation, internalTargets, includeInputSchema, viewUrl, callerMax, callerLacksMembership } = args;
	const { backend_config: _privateBackendConfig, discovery_connection_ids: _discoveryConnections, ...publicOperation } =
		operation;
	const requiredScopes = operation.required_scopes ?? [];
	// Only an operation blocked for every input is hidden or marked blocked; the
	// reported policy is the strict side, which a conditional Block may reach.
	const blocked = (connectionId: number) => args.policyFor(operation, connectionId, "lenient").effect === "deny";
	const targets = internalTargets.filter((target) => !args.hideBlocked || !blocked(target.connection_id)).map((target): ExecutionTarget => {
		const {
			auth_profile_kind: _authProfileKind,
			browserVerificationReady,
			granted_scopes,
			granted_scopes_known,
			requested_scopes: _requestedScopes,
			...publicTarget
		} = target;
		if (operation.operation_key === BROWSER_VERIFY_OPERATION && !browserVerificationReady && target.status === "ready") {
			return { ...publicTarget, status: "unsupported", executable: false, reason: "This connection does not use a browser." };
		}
		if (operation.operation_key === BROWSER_VERIFY_OPERATION && browserVerificationReady) {
			publicTarget.status = "ready"; publicTarget.executable = true; publicTarget.reason = "The paired browser can verify this account.";
		}
		publicTarget.policy = requesterPolicyExplanation(args.policyFor(operation, target.connection_id));
		if (publicTarget.policy.effect === "deny" && blocked(target.connection_id)) {
			return { ...publicTarget, status: "blocked", executable: false, reason: "Organization policy blocks this operation." };
		}
		if (args.unreadableLimit(operation, target.connection_id)) {
			return { ...publicTarget, status: "blocked", executable: false, reason: unreadableLimitText() };
		}
		const missing = getMissingKnownOAuthScopes(
			granted_scopes,
			granted_scopes_known,
			requiredScopes,
		);
		if (publicTarget.executable && missing.length > 0) {
			return {
				...publicTarget,
				status: "scope_upgrade_required",
				executable: false,
				reason: `Missing OAuth scope(s): ${missing.join(", ")}. Reauthorize the connection to grant them.`,
			};
		}
		return publicTarget;
	});
	// Capability gate (#2033 item 2): a local_action op whose compiled runtime
	// does NOT override execute() is declared in the catalog but would throw
	// "Actions not supported" at execution, and a chat_transport op is only run
	// by an agent's send_message. Report both unsupported here so readiness
	// agrees with execution — regardless of connection status.
	const executeUnsupported = (operation as OperationDescriptor).supports_execute === false;
	const base = executeUnsupported
		? { readyTarget: undefined as ExecutionTarget | undefined, executable: false, readiness: "unsupported" }
		: resolveOperationReadiness(targets);
	// Caller-awareness: readiness answers "is the TARGET ready", but the same
	// operation must not be advertised as executable to a caller whose session
	// could never invoke it (operations.execute is write-tier). A read-only
	// caller sees the catalog but every op is marked not-executable with a
	// scope-upgrade next_action — the "ready but denied" lie from the
	// prod-readiness review. Execution targets are overridden to match so no
	// per-target row contradicts the top-level verdict.
	const callerCanExecute = callerMax === "write" || callerMax === "admin";
	// Two distinct blockers for a caller who can't execute: missing workspace
	// MEMBERSHIP (authenticated/anon non-member — routeAction denies with
	// "requires workspace membership", not a scope message) vs. a member whose
	// session lacks mcp:write. Emit the right remediation for each.
	const callerBlockedByMembership =
		callerLacksMembership && !callerCanExecute;
	const callerReadiness = callerBlockedByMembership
		? "membership_required"
		: "session_scope_required";
	const callerReason = callerBlockedByMembership
		? MEMBERSHIP_REASON
		: args.sessionScopeReason;
	// Only a caller-blocked op whose TARGET was ready gets downgraded. An op
	// already not-executable for its own reasons (unsupported/disconnected/
	// blocked) keeps its target-state verdict — the caller override must not
	// replace it. Downgraded targets carry the caller readiness as their status
	// too, so no per-target row contradicts the top-level verdict.
	const shouldOverride = !callerCanExecute && base.executable;
	const readyTarget = shouldOverride ? undefined : base.readyTarget;
	const executable = shouldOverride ? false : base.executable;
	const readiness = shouldOverride ? callerReadiness : base.readiness;
	const effectiveTargets = shouldOverride
		? targets.map((target) =>
				target.executable
					? {
							...target,
							executable: false,
							status: callerReadiness,
							reason: callerReason,
						}
					: target,
			)
		: targets;
	const remediationTarget =
		effectiveTargets.find((target) => target.status === readiness) ??
		effectiveTargets[0];
	const remediationInternalTarget = internalTargets.find(
		(target) => target.connection_id === remediationTarget?.connection_id,
	);
	const missingScopes =
		readiness === "scope_upgrade_required"
			? getMissingKnownOAuthScopes(
					remediationInternalTarget?.granted_scopes ?? [],
					remediationInternalTarget?.granted_scopes_known ?? false,
					requiredScopes,
				)
			: [];
	return {
		...(publicOperation as AvailableOperation),
		policy: readyTarget?.policy ?? remediationTarget?.policy ?? requesterPolicyExplanation(args.policyFor(operation, null)),
		...(includeInputSchema ? {} : { input_schema: undefined }),
		executable,
		readiness,
		reason: operationReadinessReason(readiness, executable, args.sessionScopeReason),
		connection_count: targets.length,
		execution_targets: effectiveTargets,
		next_action: buildOperationNextAction({
			operation,
			readyTarget,
			readiness,
			remediationTarget,
			remediationAuthKind: remediationInternalTarget?.auth_profile_kind,
			missingScopes,
			requestedScopes: remediationInternalTarget?.requested_scopes ?? [],
			viewUrl: remediationTarget && ["scope_upgrade_required", "pending_auth", "error", "revoked"].includes(readiness)
				? args.connectionAuthUrl(remediationTarget.connection_id) : viewUrl,
			sessionScopeReason: args.sessionScopeReason,
		}),
	};
}

async function loadVisibleOperationTargets(
	args: Static<typeof ListAvailableAction>,
	ctx: ToolContext,
	visibilityUserId: string | null,
): Promise<OperationTargetRow[]> {
	const sql = getDb();
	const visibility = compileConnectionRowVisibility(
		{
			...authzScopeFromToolContext(ctx),
			principal: visibilityUserId,
		},
		"c",
	);
	return (await sql.unsafe(
		`SELECT c.id,c.created_by,
		        c.connector_key,
		        c.slug,
		        c.display_name,
		        c.status,
		        c.config,
		        c.device_worker_id,
		        COALESCE(dw.user_id, (o.metadata::jsonb)->>'personal_org_for_user_id') AS device_owner_user_id,
		        latest.version AS connector_version,
		        COALESCE(latest.manifest_backed, false) AS connector_manifest_backed,
		        latest.artifact_hash AS connector_manifest_hash,
		        latest.runtime AS connector_runtime,
		        latest.browser, latest.auth_schema, dw.platform AS device_platform, dw.app_version AS device_app_version,
		        ap.device_worker_id AS profile_device_id, ap.status AS profile_status,
		        ap.profile_kind AS auth_profile_kind,
		        ap.auth_data AS auth_data,
		        COALESCE(dw.last_seen_at > now() - make_interval(secs => ${DEVICE_ONLINE_WINDOW_SECONDS}), false) AS device_online,
		        dw.last_seen_at AS device_last_seen_at,
		        (c.device_worker_id IS NOT NULL OR latest.runtime IS NOT NULL) AS device_bound
		 FROM connections c
		 JOIN "organization" o ON o.id = c.organization_id
		 LEFT JOIN device_workers dw ON dw.id = c.device_worker_id
		 LEFT JOIN auth_profiles ap ON ap.id = c.auth_profile_id
		 LEFT JOIN LATERAL (
		   SELECT selected_contract.version, COALESCE(selected_contract.manifest->'runtime', cd.runtime) AS runtime,
		          cd.browser, COALESCE(selected_contract.manifest->'auth_schema', cd.auth_schema) AS auth_schema,
		          artifact.manifest_backed, artifact.artifact_hash
		   FROM connector_definitions cd
           LEFT JOIN LATERAL (${pinnedDeviceConnectorContractSql({ connectorKey: 'c.connector_key',
             organizationId: 'c.organization_id', deviceWorkerId: 'c.device_worker_id',
             defaultVersion: 'cd.version' })}) selected_contract ON TRUE
		   LEFT JOIN LATERAL (
		     SELECT
		       (
		         cv.source_path LIKE 'device-manifest://%'
		         AND cv.compiled_code IS NULL
		         AND cv.compile_config_hash IS NULL
		         AND cv.source_code IS NULL
		       ) AS manifest_backed,
		       cv.compiled_code_hash AS artifact_hash
		     FROM connector_versions cv
		     WHERE cv.connector_key = cd.key
		       AND cv.version = selected_contract.version
		       AND (cv.organization_id = cd.organization_id OR cv.organization_id IS NULL)
		     ORDER BY cv.organization_id NULLS LAST
		     LIMIT 1
		   ) artifact ON TRUE
		   WHERE cd.organization_id = c.organization_id
		     AND cd.key = c.connector_key
		     AND cd.status = 'active'
		   ORDER BY cd.updated_at DESC, cd.id DESC
		   LIMIT 1
		 ) latest ON TRUE
		 WHERE c.organization_id = $1
		   AND c.deleted_at IS NULL
		   ${visibility}
		   AND ($2::bigint IS NULL OR c.id = $2)
		   AND ($3::text IS NULL OR c.connector_key = $3)
		   AND ($4::bigint IS NULL OR EXISTS (
		     SELECT 1 FROM feeds f
		     WHERE f.connection_id = c.id
		       AND f.deleted_at IS NULL
		       AND $4 = ANY(f.entity_ids)
		   ))
		 ORDER BY c.connector_key, c.id`,
		[
			ctx.organizationId,
			args.connection_id ?? null,
			args.connector_key ?? null,
			args.entity_id ?? null,
		],
	)) as unknown as OperationTargetRow[];
}

export async function handleListAvailable(
	args: Static<typeof ListAvailableAction>,
	ctx: ToolContext,
): Promise<ManageOperationsResult> {
	const visibilityUserId = await resolveAutomationConnectionVisibilityUserId(ctx, getDb());
	const targetRows = await loadVisibleOperationTargets(args, ctx, visibilityUserId);

	// An explicit connection filter is also an authorization lookup. Fail with
	// execute's exact not-found error instead of a silent empty list: `[]` is
	// indistinguishable from "this connection declares no operations", and the
	// shared message keeps a hidden/private connection's connector key out of
	// the catalog without revealing whether the id exists at all. The
	// existence/visibility check is independent of the secondary filters: a
	// VISIBLE connection excluded by connector_key/entity_id is a normal empty
	// compound-filter match, while a hidden/missing id errors either way — so
	// the same visibility-compiled query is re-run with the secondary filters
	// stripped, only on this already-empty branch.
	if (args.connection_id !== undefined && targetRows.length === 0) {
		const bareRows =
			args.connector_key === undefined && args.entity_id === undefined
				? targetRows
				: await loadVisibleOperationTargets(
						{ ...args, connector_key: undefined, entity_id: undefined },
						ctx,
						visibilityUserId,
					);
		if (bareRows.length === 0) {
			return withFailureCode({ error: OPERATION_TARGET_NOT_FOUND_ERROR }, "NOT_FOUND");
		}
		return {
			action: "list_available",
			operations: [],
			total: 0,
			limit: args.limit ?? 100,
			offset: args.offset ?? 0,
		};
	}

	const deviceReadiness = await loadDeviceConnectorReadiness({
		sql: getDb(),
		targets: targetRows.flatMap((row) =>
			row.connector_manifest_backed || isChromeNamespaceConnectorKey(row.connector_key)
				? [{
						ownerUserId: row.device_owner_user_id,
						connectorKey: row.connector_key,
						connectorVersion: row.connector_version,
						manifestHash: row.connector_manifest_hash,
						deviceWorkerId: row.device_worker_id,
					}]
				: [],
		),
	});
	const targetsByConnector = groupExecutionTargets(targetRows, deviceReadiness);

  const actor = await resolveActingPrincipal(getDb(), {
    organizationId: ctx.organizationId,
    userId: ctx.userId,
    agentId: ctx.agentId,
    sessionAutomationId: ctx.actingAutomationId ?? null,
    appId: ctx.appPrincipalId ?? null,
  });
	// Apply policy to the complete catalog before pagination.
	const catalogConnectorKey =
		args.connection_id !== undefined
			? targetRows[0]?.connector_key
			: args.connector_key;
  const full = await listOperations({
    organizationId: ctx.organizationId,
		discoveryUserId: visibilityUserId,
		connectorKey: catalogConnectorKey,
		connectionId: args.connection_id,
    entityId: args.entity_id,
    kind: args.kind,
    backend: args.backend,
		// Required-input detection still needs the schema when the caller hides the
		// descriptor copy from the public response.
		includeInputSchema: true,
    includeOutputSchema: args.include_output_schema ?? false,
    limit: Number.MAX_SAFE_INTEGER,
    offset: 0,
  });
	const [policies, allowlists, { invalid: unreadableLimits }] = await Promise.all([
		listEntityApprovalPolicies(ctx.organizationId, "connector_action"),
		loadCallerActionAllowlists(ctx.organizationId, actor, ctx.appPrincipalId),
		readQuotaRules(getDb(), ctx.organizationId),
	]);
	const unreadableLimit = (operation: OperationDescriptor, connectionId: number) => unreadableLimits.some((rule) =>
		matchesQuota(rule, qualifiedOperationKey(operation.connector_key, operation.operation_key), connectionId));
	const person = isPersonInWebApp(ctx);
	const policyFor = (operation: OperationDescriptor, connectionId: number | null, side: UnknownConditionSide = "strict") =>
		evaluateConnectorPolicy({ organizationId: ctx.organizationId, connectionId, operation, actor, policies, allowlists, person,
			unknownConditions: side });
	const operationTargets = (operation: OperationDescriptor) =>
		(targetsByConnector.get(operation.connector_key) ?? []).filter((target) =>
			operation.discovery_connection_ids === undefined || operation.discovery_connection_ids.includes(target.connection_id),
		);
	// An app acts with its user's authority, so like its user it still sees what it cannot run.
	const hideBlocked = actor.kind !== "user" && actor.kind !== "app";
	const policyVisible = full.operations.filter((operation) => {
		if (!hideBlocked) return true;
		const targets = operationTargets(operation);
		return targets.length
			? targets.some((target) => policyFor(operation, target.connection_id, "lenient").effect !== "deny")
			: policyFor(operation, null, "lenient").effect !== "deny";
	});

	const queryTokens = (args.query ?? "")
		.toLocaleLowerCase()
		.split(/\s+/)
		.filter(Boolean);
	// The caller's own reachable tier (role × MCP scopes) feeds the readiness
	// mapper: operations.execute is write-tier, so a read-only session must not
	// be told an op is ready to execute. System/reaction contexts (userId null,
	// memberRole null) bypass role/scope entirely at routeAction, so they must
	// be treated as fully capable here — downgrading them would hide ready ops
	// from Automation reactions.
	const isSystem = isSystemContext(ctx);
	const callerMax = isSystem
		? "admin"
		: resolveMaxAccessLevel(ctx.memberRole, ctx.scopes);
	// A non-member (memberRole null, and not a system context) is blocked by
	// membership, not by MCP scope — the readiness copy must say so.
	const callerLacksMembership = !isSystem && ctx.memberRole == null;
	const { ownerSlug, baseUrl } = await getOrgUrlContext(ctx);
	const sessionScopeReason = scopeDenialMessage({
		subject: "operations.execute",
		requiredAccess: "write",
		memberRole: ctx.memberRole,
		tokenType: ctx.tokenType,
		workspace: ownerSlug ?? null,
	});
	const connectorViewUrl = (connectorKey: string): string | undefined =>
		ownerSlug && baseUrl
			? buildConnectionsUrl(ownerSlug, baseUrl, connectorKey)
			: undefined;
	const matches = policyVisible
		.map((operation) =>
			buildAvailableOperation({
				operation,
				internalTargets: operationTargets(operation),
				includeInputSchema: args.include_input_schema !== false,
				viewUrl: connectorViewUrl(operation.connector_key),
				connectionAuthUrl: (id) => ownerSlug && baseUrl
					? buildConnectionAuthUrl(ownerSlug, operation.connector_key, id, baseUrl) : undefined,
				callerMax,
				callerLacksMembership,
				sessionScopeReason,
				policyFor,
				hideBlocked,
				unreadableLimit,
			}),
		)
		.filter((op) => args.include_disconnected !== false || op.executable)
		.map((op) => ({ op, score: operationRelevance(op, queryTokens) }))
		.filter(({ score }) => score >= 0);

	// Rank the full visible set once so offsets are stable across page sizes.
	if (queryTokens.length) {
		matches.sort((a, b) => b.score - a.score || Number(b.op.executable) - Number(a.op.executable));
	} else if (args.include_disconnected === false && !catalogConnectorKey) {
		// Interleave connected services while preserving each service's order.
		const counts = new Map<string, number>();
		for (const match of matches) {
			const key = match.op.connector_key;
			match.score = counts.get(key) ?? 0;
			counts.set(key, match.score + 1);
		}
		matches.sort((a, b) => a.score - b.score);
	}
	const publicOperations = matches.map(({ op }) => op);

  const offset = args.offset ?? 0;
	const limit = args.limit ?? 100;
  const page=publicOperations.slice(offset,offset+limit);
  const subjects=page.flatMap(op=>op.execution_targets.map(t=>({key:qualifiedOperationKey(op.connector_key,op.operation_key),connectionId:t.connection_id})));
  const owned=new Set(targetRows.filter(r=>visibilityUserId && r.created_by===visibilityUserId).map(r=>Number(r.id)));
  const limits=await limitsForTargets(getDb(),ctx.organizationId,subjects,person?"owner":"restricted",
    {owned,person:await resolvePolicyPerson(getDb(),ctx,actor)});
  let next=0;
  return {
    action: "list_available",
    operations:page.map(op=>({...op,execution_targets:op.execution_targets.map(target=>({...target,limits:limits[next++]}))})),
		total: publicOperations.length,
    limit,
    offset,
  };
}
