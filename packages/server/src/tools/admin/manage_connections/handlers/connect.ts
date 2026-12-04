import { deviceQueryAction } from "../../../../lib/device-query-contract";
/**
 * Connect action handler: create connection + OAuth flow in one call.
 */

import { completeBrowserConnectionSetup } from '../../helpers/verify-browser-connection';
import { selectedBrowserRequirement } from '../../../../connectors/browser-resource';
import { checkBrowserConnectionSetup } from '../../helpers/browser-connection-setup';
import { deviceAppConnectResult } from '../../../../connectors/device-app-readiness';
import { getDb, pgBigintArray, type DbClient } from "../../../../db/client";
import { OAUTH_ACCOUNT_BINDING_ERROR, oauthAccountOwnershipError } from '../../../../authz/oauth-account-ownership';
import { connectionAccountStamp, lockOAuthAccountBinding } from '../../../../utils/oauth-connection-state';
import { ToolUserError, withFailureCode } from '../../../../utils/errors';
import { notifyConnectionPermissionRequest } from "../../../../notifications/triggers";
import {
	getPrimaryAuthProfileForKind,
	getBrowserSessionReadiness,
	normalizeAuthValues,
} from "../../../../utils/auth-profiles";
import { CredentialService } from "../../../../auth/credentials";
import { resolveConnectorOAuthRefreshConfig } from "../../../../utils/execution-context";
import {
  ConnectionSlugConflictError,
  connectionSlugFormatError,
  insertConnectionWithSlug,
  resolveNewConnectionSlug,
} from "../../../../utils/connections";
import { recordLifecycleEvent } from "../../../../utils/insert-event";
import { insertToolConfigChange } from "../../helpers/config-audit";
import logger from "../../../../utils/logger";
import { ensureConnectorInstalled } from "../../../../utils/ensure-connector-installed";
import {
  buildOAuthConnectConfig,
  issueOAuthReconnectLink,
  resolveOAuthProfileApp,
  ensureEnvBackedOAuthAppProfile,
  getConnectBaseUrl,
	getGatewayBaseUrl,
	getInteractiveMethods,
  personalConnectionScopeWarning,
  resolveConnectionAuthSelection,
  resolveConnectionDisplayName,
  resolveConnectionVisibility,
  recoverPendingOAuthConnection,
} from "../../helpers/connection-helpers";
import { assertEntityIdsInOrg } from "../../helpers/db-helpers";
import {
  buildAppInstallationSetupUrl,
  rejectUnboundAppInstallationCreate,
} from "../../helpers/app-installation-guard";
import { buildOAuthAppProfileSetupError } from "../../helpers/connector-setup-errors";
import {
	type FeedDefinition,
	splitConfigByFeedScope,
} from "../../helpers/feed-helpers";
import { getScopedConnectorDefinition } from "../../../../catalog/connector-definitions";
import { buildConnectionsUrl } from "../../../../utils/url-builder";
import { getOrgUrlContext } from "../../../view-urls";
import {
  CONNECT_TOKEN_EXPIRED_ERROR,
  createConnectToken,
} from "../../../../utils/connect-tokens";
import { registerConnectorWebhook } from "../../../../connect/webhook-registration";
import { resolveUsernames } from "../../../../utils/resolve-usernames";
import type { ToolContext } from "../../../registry";
import type { ManageConnectionsResult, ConnectionsArgs } from "../schemas";
import {
	resolveDeviceBinding,
	isManagedLenderConnect,
} from "./device-binding";
import { getErrorMessage } from "@lobu/core";
import { callerIsAdmin } from "../../helpers/db-helpers";
import {
	activeConnectionPoll,
	appInstallationSetupContinuation,
	buildConnectionSetupContinuation,
	buildSafeConnectionResumeCall,
	oauthAppSetupContinuation,
	type ConnectionSetupFamily,
	type ConnectionSetupNextAction,
} from "../../helpers/connect-setup-continuation";
import { createConnectionSetupBundle } from "../../helpers/interactive-connection-setup";
import { buildCrossWorkspaceAppInstallResult } from "../../helpers/cross-workspace-app-install";
import {
	DEVICE_AUTOWIRE_SUPPRESSION_ERROR,
	hasDeviceAutowireSuppressionMarker,
} from "../../../../utils/device-autowire-suppression";

export async function handleConnect(
	args: Extract<ConnectionsArgs, { action: "connect" }>,
	ctx: ToolContext,
): Promise<ManageConnectionsResult> {
	return handleConnectImpl(args, ctx, false);
}

export async function handleRequiredManagedConnect(
	args: Extract<ConnectionsArgs, { action: "connect" }>,
	ctx: ToolContext,
): Promise<ManageConnectionsResult> {
	return handleConnectImpl(args, ctx, true);
}

async function handleConnectImpl(
	args: Extract<ConnectionsArgs, { action: "connect" }>,
	ctx: ToolContext,
	requireManaged: boolean,
): Promise<ManageConnectionsResult> {
  if (hasDeviceAutowireSuppressionMarker(args.config)) {
    return withFailureCode({ error: DEVICE_AUTOWIRE_SUPPRESSION_ERROR }, 'VALIDATION');
  }
  const sql = getDb();
  const { organizationId, userId } = ctx;
  const isAdmin = await callerIsAdmin(sql, ctx);
	const resumeCall = buildSafeConnectionResumeCall(
		"connections.connect",
		args,
	);

  const { ownerSlug, baseUrl } = await getOrgUrlContext(ctx);
  const buildSetupUrl = (opts?: { connectorKey?: string; install?: string }) =>
    ownerSlug && baseUrl
      ? buildConnectionsUrl(
          ownerSlug,
          baseUrl,
          opts?.connectorKey,
					opts?.install ? { install: opts.install } : undefined,
        )
      : undefined;

  // A device app's connectors exist only once the caller's device pairs and
  // advertises them: a bare connect returns the caller's ready connection or
  // the pairing step. Anything else keeps the normal validation/create path.
  const deviceAppResult = await deviceAppConnectResult({
    args,
    organizationId,
    userId,
    ownerSlug,
    baseUrl,
  });
  if (deviceAppResult) return deviceAppResult;

  // Ensure connector is installed from bundled catalog if needed
	await ensureConnectorInstalled({
		organizationId,
		connectorKey: args.connector_key,
	});

  // Verify connector exists
  const connector = await getScopedConnectorDefinition({
    organizationId,
    connectorKey: args.connector_key,
  });

  if (!connector) {
    return withFailureCode({
      error: `Connector '${args.connector_key}' not found. Install it first from the connections page.`,
      setup_url: buildSetupUrl({ install: args.connector_key }),
    }, 'NOT_FOUND');
  }

  const setupUrl = buildSetupUrl({ connectorKey: args.connector_key });

  if (deviceQueryAction(connector.options_schema)) {
    return withFailureCode({
      error: "Use connections.create in a device-owner web session to bind the SQLite file and its approval policy.",
    }, "VALIDATION");
  }

  // Reject a direct connect of an UNBOUND app_installation connection (no
  // installation_ref AND no other auth intent) — those are created only by the
  // App install callback. Selection-aware: a connect that supplies an auth
  // profile / app profile / env creds / managedBy resolves to a different method
  // and is allowed through.
  // connect_managed is already an explicit, live-validated OAuth selection.
  // A connector may prefer app_installation for ordinary bare connects while
  // still exposing OAuth as its first account-auth method; do not redirect the
  // managed route into the app-install flow.
  const appInstallGuard = requireManaged
    ? null
    : await rejectUnboundAppInstallationCreate({
        organizationId,
        authSchema: connector.auth_schema,
        config: args.config,
        connectorKey: args.connector_key,
        authProfileSlug: args.auth_profile_slug,
        appAuthProfileSlug: args.app_auth_profile_slug,
        gatewayBaseUrl: getGatewayBaseUrl(ctx),
        setupUrl,
      });
  if (appInstallGuard) {
		// Setup-required continuation: the App install callback creates the active
		// connection itself, so do NOT instruct a retry of connect. The guard's
		// ConnectorSetupError already carries the absolute install_url.
		const setupContinuation = appInstallationSetupContinuation({
			action: "connect",
			connectorKey: args.connector_key,
			setup: appInstallGuard,
			setupUrl: await buildAppInstallationSetupUrl(ctx, args.connector_key),
		});
		return buildCrossWorkspaceAppInstallResult({
			connectorKey: args.connector_key,
			ctx,
			setup: appInstallGuard,
			setupContinuation,
			ownerSlug,
			baseUrl,
		});
  }

  const deviceBinding = await resolveDeviceBinding({
    organizationId,
    userId,
    connector,
    deviceWorkerId: args.device_worker_id,
  });
	if ("error" in deviceBinding) {
		if (connector.required_capability && !args.device_worker_id) {
			return buildConnectionSetupContinuation({
				action: "connect",
				connectorKey: args.connector_key,
				setupFamily: "device_bound",
				nextAction: "connect_device",
				instructions: deviceBinding.error,
				setupUrl,
			});
		}
		return deviceBinding;
	}
  if (deviceBinding.deviceWorkerId) {
    const dup = (await sql`
      SELECT id FROM connections
      WHERE organization_id = ${organizationId}
        AND connector_key = ${args.connector_key}
        AND device_worker_id = ${deviceBinding.deviceWorkerId}
        AND deleted_at IS NULL
      LIMIT 1
    `) as unknown as Array<{ id: number }>;
    if (dup.length > 0) {
      return withFailureCode({
        error: `A ${connector.name} connection (id: ${dup[0].id}) is already assigned to that device in this org.`,
      }, 'VALIDATION');
    }
  }

  // Validate an explicit slug up-front (same boundary check create does).
  const explicitSlug = args.slug?.trim();
  if (explicitSlug) {
    const fmtErr = connectionSlugFormatError(explicitSlug);
    if (fmtErr) return withFailureCode({ error: fmtErr }, 'VALIDATION');
  }

  // Idempotent: reuse the existing OAuth connection for the same connector/user
  // instead of stacking duplicates. A connect token that lapsed before the user
  // consented is reissued below, so a row parked at pending_auth — or revoked by
  // the token reaper — recovers on the same connection. When the caller asked
  // for a specific slug, only reuse a row whose slug matches — otherwise we'd
  // hand back a connection under the wrong stable identity, so fall through and
  // create a fresh row with the requested slug instead.
  const pendingRows = await sql`
    SELECT c.id, ct.id AS connect_token_id
    FROM connections c
    JOIN connect_tokens ct ON ct.connection_id = c.id
      AND ct.auth_type = 'oauth' AND ct.status IN ('pending', 'expired')
    WHERE c.organization_id = ${organizationId}
      AND c.connector_key = ${args.connector_key}
      AND (c.status = 'pending_auth' OR (c.status = 'revoked' AND c.auth_profile_id IS NULL
        AND c.error_message = ${CONNECT_TOKEN_EXPIRED_ERROR}))
      AND c.deleted_at IS NULL
			${requireManaged ? sql`AND c.config->>'consent_only' = 'true'` : sql``}
      ${explicitSlug ? sql`AND c.slug = ${explicitSlug}` : sql``}
      ${args.config ? sql`AND COALESCE(c.config, '{}'::jsonb) @> ${sql.json(args.config)}::jsonb` : sql``}
      ${args.auth_profile_slug ? sql`AND c.auth_profile_id = (SELECT id FROM auth_profiles WHERE organization_id = ${organizationId} AND slug = ${args.auth_profile_slug})` : sql``}
      ${deviceBinding.deviceWorkerId ? sql`AND c.device_worker_id = ${deviceBinding.deviceWorkerId}` : sql``}
      ${userId ? sql`AND c.created_by = ${userId}` : sql``}
    ORDER BY ct.created_at DESC, ct.id DESC
    LIMIT 1
  `;
  if (pendingRows.length > 0) {
    const candidate = pendingRows[0] as { id: number; connect_token_id: number };
    const recovered = await recoverPendingOAuthConnection({
      connectionId: candidate.id,
      connectTokenId: candidate.connect_token_id,
      connector,
      connectorKey: args.connector_key,
      ctx,
      requestedScopes: args.requested_scopes,
      appAuthProfileSlug: args.app_auth_profile_slug,
    });
    return 'error' in recovered ? Object.assign(recovered, { setup_url: setupUrl }) : recovered;
  }

  let authSelection = await resolveConnectionAuthSelection({
    organizationId,
    connectorKey: args.connector_key,
    authSchema: connector.auth_schema,
    authProfileSlug: args.auth_profile_slug,
    appAuthProfileSlug: args.app_auth_profile_slug,
    deviceWorkerId: deviceBinding.deviceWorkerId,
    oauthAccountCreatedBy: userId,
  });

  // An account profile's `active` status only records that its grant worked
  // when last used, which can be months ago. Check the grant the way a sync
  // would before this connection is reported active on it. A grant the
  // provider rejects is revoked by that check. Keep it selected so every
  // source still on it, whatever its status, is found and renewed below.
  const selectedAccount = authSelection.authProfile;
  let grantRejected = false;
  if (selectedAccount?.profile_kind === 'oauth_account' && selectedAccount.status === 'active' &&
      selectedAccount.account_id && authSelection.appAuthProfile?.profile_kind === 'oauth_app') {
    // Refresh can rotate credentials or revoke every linked connection. Apply
    // the same ownership and backing-grant checks as connection writes first.
    const ownershipError = oauthAccountOwnershipError(selectedAccount, userId);
    if (ownershipError) return withFailureCode({ error: ownershipError }, 'PERMISSION');
    const bindingValid = await sql.begin(tx => lockOAuthAccountBinding(tx, {
      organizationId, authProfileId: selectedAccount.id,
      appAuthProfileId: authSelection.appAuthProfile!.id, ownerUserId: userId ?? null,
    }));
    if (!bindingValid) return withFailureCode({ error: OAUTH_ACCOUNT_BINDING_ERROR }, 'VALIDATION');
    const refreshConfig = await resolveConnectorOAuthRefreshConfig(organizationId, args.connector_key,
      normalizeAuthValues(authSelection.appAuthProfile.auth_data ?? {}));
    if (refreshConfig && !(await new CredentialService(sql).confirmGrantUsable(selectedAccount.account_id, refreshConfig))) {
      grantRejected = true;
      authSelection.authProfile = { ...selectedAccount, status: 'revoked' };
    }
  }

  // Primary profile selection excludes revoked grants. Select the caller's
  // revoked account again so the reconnect flow below renews its existing
  // sources and feeds instead of creating replacements. Managed callers also
  // need this because they cannot enter the lender to use reauthenticate.
  // An explicit connection slug takes precedence over another active account;
  // without one, retain normal primary selection and only recover a unique grant.
  if (userId && args.auth_profile_slug === undefined &&
      (explicitSlug || !authSelection.authProfile)) {
    const revoked = await sql`
      SELECT DISTINCT ap.slug FROM connections c
      JOIN auth_profiles ap ON ap.id = c.auth_profile_id AND ap.organization_id = c.organization_id
        AND ap.profile_kind = 'oauth_account' AND ap.connector_key = c.connector_key
      WHERE c.organization_id = ${organizationId} AND c.connector_key = ${args.connector_key}
        AND c.created_by = ${userId} AND ap.created_by = ${userId}
        AND c.deleted_at IS NULL
        ${requireManaged ? sql`AND c.status = 'revoked' AND c.config->>'consent_only' = 'true'` : sql`AND ap.status = 'revoked'`}
        ${explicitSlug ? sql`AND c.slug = ${explicitSlug}` : sql``}
        ${args.config ? sql`AND COALESCE(c.config, '{}'::jsonb) @> ${sql.json(args.config)}::jsonb` : sql``}
      ORDER BY ap.slug LIMIT 2
    `;
    if (revoked.length > 1) return withFailureCode({ error: 'This account has multiple connections. Select the existing connection by slug before retrying.' }, 'VALIDATION');
    if (revoked.length === 1) {
      authSelection = await resolveConnectionAuthSelection({
        organizationId,
        connectorKey: args.connector_key,
        authSchema: connector.auth_schema,
        authProfileSlug: revoked[0].slug,
        appAuthProfileSlug: args.app_auth_profile_slug,
        deviceWorkerId: deviceBinding.deviceWorkerId,
        oauthAccountCreatedBy: userId,
      });
    }
  }

	const isOAuthConnect =
		authSelection.preferredMethodType === "oauth" &&
		(authSelection.selectedKind === "none" ||
			authSelection.selectedKind === "oauth_account");
  const acceptsManagedApp = isOAuthConnect && authSelection.oauthMethod
    ? await isManagedLenderConnect({ organizationId, connectorKey: args.connector_key, provider: authSelection.oauthMethod.provider })
    : false;
  if (isOAuthConnect && authSelection.oauthMethod) {
    const app = await resolveOAuthProfileApp({ ctx, connectorKey: args.connector_key,
      method: authSelection.oauthMethod, appAuthProfileSlug: args.app_auth_profile_slug,
      authProfile: authSelection.authProfile ?? undefined, allowManagedApp: acceptsManagedApp });
    if ('error' in app) {
      const setup = buildOAuthAppProfileSetupError({ connectorKey: args.connector_key, method: authSelection.oauthMethod, setupUrl });
      return oauthAppSetupContinuation({ action: 'connect', connectorKey: args.connector_key, resumeCall,
        setup: { ...setup, error: app.error + ' Open setup_url to review the app configuration.' } });
    }
    authSelection.appAuthProfile = app.appAuthProfile;
  }

	// Resolve/provision the app before deriving managed-connector policy. On the
	// first env-backed connect there is no oauth_app row yet; doing this only
	// after INSERT meant that first grant missed consent_only even though every
	// later grant was managed. Persist the app first so the same durable signal
	// drives both the policy decision and OAuth token creation.
	if (isOAuthConnect && authSelection.oauthMethod && !authSelection.appAuthProfile) {
		authSelection.appAuthProfile =
			(await getPrimaryAuthProfileForKind({
				organizationId,
				connectorKey: args.connector_key,
				profileKind: "oauth_app",
				provider: authSelection.oauthMethod.provider,
			})) ??
			(isAdmin ? await ensureEnvBackedOAuthAppProfile({
				organizationId,
				connectorKey: args.connector_key,
				connectorName: connector.name,
				method: authSelection.oauthMethod,
				createdBy: userId,
			}) : null);
	}

  if (authSelection.authProfile) {
    const ownershipError = oauthAccountOwnershipError(authSelection.authProfile, userId);
    if (ownershipError) return withFailureCode({ error: ownershipError }, 'PERMISSION');
  }

  const isOwnLiveBrowser = (authSelection.pendingLiveBrowser && authSelection.pendingLiveBrowser.userId === userId) ||
    (authSelection.authProfile?.auth_data?.mode === 'live' && authSelection.authProfile.created_by === userId);
  if (!isAdmin && !isOwnLiveBrowser) {
    if (!isOAuthConnect || (authSelection.authProfile && authSelection.authProfile.created_by !== userId)) {
      return withFailureCode({ error: 'Members can only connect their own OAuth accounts. Ask an administrator to configure shared credentials.' }, 'PERMISSION');
    }
    const app = authSelection.appAuthProfile;
    const appIsWorkspaceDefault = app?.is_default_for_connector && app.connector_key === args.connector_key;
    const needsWorkspaceDefault = !authSelection.authProfile && !acceptsManagedApp;
    if (!app || app.status !== 'active' || (needsWorkspaceDefault && !appIsWorkspaceDefault)) {
      const setup = buildOAuthAppProfileSetupError({ connectorKey: args.connector_key, method: authSelection.oauthMethod!, setupUrl });
      return oauthAppSetupContinuation({ action: 'connect', connectorKey: args.connector_key,
        setup: { ...setup, error: 'Ask an administrator to configure and set the workspace-default OAuth app at setup_url. Then resume this call to authorize your own account.' }, resumeCall });
    }
  }

  // An identified account already has a durable connection. Retry that
  // connection instead of creating another owner/profile/history chain.
  // An explicit new slug or different source config still selects a new source.
  if (isOAuthConnect && authSelection.authProfile) {
    const existing = await sql`
      SELECT id, slug, status FROM connections
      WHERE organization_id = ${organizationId} AND connector_key = ${args.connector_key}
        AND created_by = ${userId} AND auth_profile_id = ${authSelection.authProfile.id}
        AND app_auth_profile_id IS NOT DISTINCT FROM ${authSelection.appAuthProfile?.id ?? null}::bigint
        AND deleted_at IS NULL
        ${requireManaged ? sql`AND config->>'consent_only' = 'true'` : sql``}
        ${explicitSlug ? sql`AND slug = ${explicitSlug}` : sql``}
        ${args.config ? sql`AND COALESCE(config, '{}'::jsonb) @> ${sql.json(args.config)}::jsonb` : sql``}
        ${deviceBinding.deviceWorkerId ? sql`AND device_worker_id = ${deviceBinding.deviceWorkerId}` : sql``}
      ORDER BY id LIMIT 2
    `;
    if (existing.length > 1) return withFailureCode({ error: 'This account has multiple connections. Select the existing connection by slug before retrying.' }, 'VALIDATION');
    if (existing.length === 1) {
      const bindingValid = await sql.begin(tx => lockOAuthAccountBinding(tx, {
        organizationId, authProfileId: authSelection.authProfile!.id,
        appAuthProfileId: authSelection.appAuthProfile?.id ?? null, ownerUserId: userId ?? null,
      }));
      if (!bindingValid) return withFailureCode({ error: OAUTH_ACCOUNT_BINDING_ERROR }, 'VALIDATION');
      const target = existing[0];
      const needsAuthorization = target.status === 'pending_auth' || target.status === 'revoked' ||
        authSelection.authProfile.status !== 'active' || Boolean(args.requested_scopes?.length);
      if (needsAuthorization) {
        const reconnect = await issueOAuthReconnectLink({ authProfile: authSelection.authProfile, ctx,
          connectionId: Number(target.id), requestedScopes: args.requested_scopes,
          appAuthProfileSlug: authSelection.appAuthProfile?.slug });
        if ('error' in reconnect) return reconnect;
        return { action: 'connect', connection_id: Number(target.id), slug: target.slug, status: target.status,
          auth_type: 'oauth', instructions: 'Open the authorization link to renew access for this account.',
          connect_url: reconnect.connectUrl, expires_at: reconnect.expiresAt };
      }
      return {
      action: 'connect', connection_id: Number(existing[0].id), slug: existing[0].slug, status: existing[0].status,
      message: 'This account already has a connection. Reuse it and check operations.listAvailable for capability readiness; use connections.reauthenticate if additional authorization is needed.',
      };
    }
  }

  // No source remains on the rejected account, so authorize a fresh one.
  if (grantRejected) {
    authSelection.authProfile = null;
    authSelection.selectedKind = 'none';
  }

  const browserSetup = await checkBrowserConnectionSetup({ action: 'connect', connector,
    config: args.config,
    pendingLiveBrowser: Boolean(authSelection.pendingLiveBrowser),
    profile: authSelection.authProfile, deviceWorkerId: deviceBinding.deviceWorkerId, ctx, setupUrl });
  if (browserSetup) return browserSetup;

  const hasNoAuth =
		!authSelection.oauthMethod &&
		!authSelection.envMethod &&
		!authSelection.browserMethod;
	const profileDeviceWorkerIdConnect =
		authSelection.authProfile?.device_worker_id ?? null;
	let effectiveDeviceWorkerIdConnect = deviceBinding.deviceWorkerId;
	if (profileDeviceWorkerIdConnect) {
		if (!effectiveDeviceWorkerIdConnect) {
			effectiveDeviceWorkerIdConnect = profileDeviceWorkerIdConnect;
		} else if (
			effectiveDeviceWorkerIdConnect !== profileDeviceWorkerIdConnect
		) {
			return withFailureCode({
				error: `Auth profile '${authSelection.authProfile!.slug}' lives on a different device than the one selected; pick that device or a different profile.`,
				setup_url: setupUrl,
			}, 'VALIDATION');
		}
	}
	// Same guard as create-path: when the profile contributed a device we
	// didn't already check against, re-run the duplicate-connection check now
	// so the partial unique index never decides the outcome with a raw error.
	if (
		effectiveDeviceWorkerIdConnect &&
		effectiveDeviceWorkerIdConnect !== deviceBinding.deviceWorkerId
	) {
    const dup = (await sql`
      SELECT id FROM connections
      WHERE organization_id = ${organizationId}
        AND connector_key = ${args.connector_key}
        AND device_worker_id = ${effectiveDeviceWorkerIdConnect}
        AND deleted_at IS NULL
      LIMIT 1
    `) as unknown as Array<{ id: number }>;
    if (dup.length > 0) {
      return withFailureCode({
        error: `A ${connector.name} connection (id: ${dup[0].id}) is already assigned to that device in this org.`,
        setup_url: setupUrl,
      }, 'VALIDATION');
    }
  }
  const browserProfileUsable =
		authSelection.authProfile?.profile_kind === "browser_session"
			? (
					await getBrowserSessionReadiness(
						authSelection.authProfile.auth_data,
						args.connector_key,
					)
				).usable
      : false;
  const hasReadySelection =
    !!authSelection.authProfile &&
		(authSelection.authProfile.profile_kind === "browser_session"
      ? browserProfileUsable
			: authSelection.authProfile.status === "active") &&
		(authSelection.selectedKind !== "oauth_account" ||
			(authSelection.appAuthProfile?.status === "active" &&
				!!authSelection.appAuthProfile));

  const needsConnectFlow =
		isOAuthConnect &&
    !!authSelection.oauthMethod &&
    !hasReadySelection &&
    !args.auth_profile_slug;
  const needsBrowserAuth =
    !!authSelection.pendingLiveBrowser ||
    !!authSelection.browserMethod &&
    !!authSelection.authProfile &&
		authSelection.authProfile.profile_kind === "browser_session" &&
    !browserProfileUsable;
	// Interactive-auth connectors (e.g. WhatsApp QR) bypass standard auth-profile
	// selection: the connection starts pending_auth and an auth run drives the
	// interactive pairing. Without this, an interactive connector looks like
	// no-auth (oauth/env/browser methods all absent) and connect would wrongly
	// create an ACTIVE, unauthenticated connection.
	const interactiveMethod =
		getInteractiveMethods(connector.auth_schema)[0] ?? null;
	const isInteractiveConnect = !!interactiveMethod && !hasReadySelection;
	const connectionStatus =
		needsConnectFlow || needsBrowserAuth || isInteractiveConnect
			? "pending_auth"
			: "active";

	if (isInteractiveConnect && !userId) {
    return withFailureCode({
			error: "Interactive pairing requires an authenticated user.",
      setup_url: setupUrl,
    }, 'PERMISSION');
  }

	if (
		!hasNoAuth &&
		!needsConnectFlow &&
		!needsBrowserAuth &&
		!hasReadySelection &&
		!isInteractiveConnect
	) {
		// Setup-required continuation: a known auth method needs a profile/config
		// the caller hasn't supplied. Non-terminal — the caller fixes it then retries.
		const family: ConnectionSetupFamily = authSelection.browserMethod
			? "browser"
			: authSelection.envMethod
				? "env_keys"
				: "oauth";
		const nextAction: ConnectionSetupNextAction = authSelection.browserMethod
			? "pair_browser"
			: "select_auth_profile";
		return buildConnectionSetupContinuation({
			action: "connect",
			connectorKey: args.connector_key,
			setupFamily: family,
			nextAction,
			instructions: authSelection.browserMethod
				? "Select or create a browser auth profile before connecting."
				: authSelection.oauthMethod &&
						authSelection.selectedKind !== "oauth_account"
					? "Select or create an OAuth account profile before connecting."
					: authSelection.envMethod
						? "Select or create an auth profile (or pass env credentials) before connecting."
						: "Selected auth profile is not ready yet.",
			setupUrl,
			resumeCall,
		});
	}

  // Create the connection
  const connectDisplayName = await resolveConnectionDisplayName({
    explicitName: args.display_name,
    connectorName: connector.name,
    username: userId
      ? ((
					(
						await resolveUsernames([{ created_by: userId }], "created_by")
					)[0] as {
            created_by_username?: string;
          }
        )?.created_by_username ?? null)
      : null,
  });

  // A newly authorized OAuth account is personal even though its profile does
  // not exist yet. Apply the private scope from creation rather than waiting
  // for the OAuth callback to downgrade it.
  const connectionProfileKind =
    authSelection.authProfile?.profile_kind ??
    (authSelection.pendingLiveBrowser ? 'browser_session' : needsConnectFlow ? "oauth_account" : undefined);
  const connectVisibility = await resolveConnectionVisibility(
    organizationId,
    userId,
		connectionProfileKind,
  );
  const personalScopeWarning = personalConnectionScopeWarning({
    visibility: connectVisibility,
    profileKind: connectionProfileKind,
  });
  const connectorFeedsSchema = (connector.feeds_schema ?? null) as Record<
    string,
    FeedDefinition
  > | null;
  const mergedConfig = {
    ...((connector.default_connection_config as Record<string, unknown>) ?? {}),
    ...(args.config ?? {}),
  };
  const splitConfig = splitConfigByFeedScope(
    Object.keys(mergedConfig).length > 0 ? mergedConfig : null,
		connectorFeedsSchema,
  );

  if (splitConfig.feedConfig) {
    return {
      error:
        'Feed-scoped config belongs on feeds. Create the connection first, then use client.feeds.create({ connection_id, feed_key, config }) for sync target settings.',
      setup_url: setupUrl,
    };
  }

  // Managed-connector path: a member connecting a managed connector in a PUBLIC
  // org gets a CONSENT-ONLY connection — it holds the OAuth grant for delegation
  // but has no feeds, so the cloud never syncs a copy (the data lives only on
  // the member's local instance). The consent_only flag lives in the trusted
  // connection `config` (where managedBy lives), and the manage_feeds guard
  // already refuses to create feeds on a consent_only connection.
  const isManagedConnect = isOAuthConnect && authSelection.oauthMethod
    ? await isManagedLenderConnect({
        organizationId,
        connectorKey: args.connector_key,
        provider: authSelection.oauthMethod.provider,
      })
    : false;
	if (requireManaged && !isManagedConnect) {
		return {
			error:
				"Managed OAuth is no longer available for this connector. Discover managed_auth offers again before retrying.",
		};
	}
  const connectionConfigToInsert =
    isManagedConnect || splitConfig.connectionConfig
      ? {
          ...(splitConfig.connectionConfig ?? {}),
          ...(isManagedConnect ? { consent_only: true } : {}),
        }
      : null;

  // Reject cross-org entity_ids (mirrors handleCreate / manage_feeds).
  try {
    await assertEntityIdsInOrg(sql, organizationId, args.entity_ids);
  } catch (err) {
    const failure = { error: getErrorMessage(err), setup_url: setupUrl };
    return err instanceof ToolUserError && err.code ? withFailureCode(failure, err.code) : failure;
  }
  const connectEntityIdsValue =
		args.entity_ids && args.entity_ids.length > 0
			? pgBigintArray(args.entity_ids)
			: null;

  const connectSlugResult = await resolveNewConnectionSlug({
    organizationId,
    connectorKey: args.connector_key,
    explicitSlug: args.slug,
    displayName: connectDisplayName,
  });
	if ("error" in connectSlugResult)
		return withFailureCode({ error: connectSlugResult.error, setup_url: setupUrl }, 'VALIDATION');

	const insertConnection = async (
		db: DbClient,
		authProfileId: number | null,
		useSavepoint: boolean,
	) => {
    if (authSelection.authProfile?.profile_kind === 'oauth_account' &&
      !await lockOAuthAccountBinding(db, { organizationId, authProfileId: authSelection.authProfile.id,
        appAuthProfileId: authSelection.appAuthProfile?.id ?? null, ownerUserId: userId ?? null, reservePending: true })) {
      throw new ToolUserError(OAUTH_ACCOUNT_BINDING_ERROR, 409);
    }
    const rows = await
		insertConnectionWithSlug({
      organizationId,
      connectorKey: args.connector_key,
      displayName: connectDisplayName,
      initialSlug: connectSlugResult.slug,
      explicit: !!args.slug?.trim(),
			db,
			doInsert: (slug) => {
				const insert = () => db`
        INSERT INTO connections (
          organization_id, connector_key, slug, display_name, status,
          auth_profile_id, app_auth_profile_id, account_id, config, created_by, visibility, device_worker_id,
          entity_ids
        ) VALUES (
          ${organizationId}, ${args.connector_key},
          ${slug},
          ${connectDisplayName},
          ${connectionStatus},
            ${authProfileId ?? authSelection.authProfile?.id ?? null},
          ${authSelection.appAuthProfile?.id ?? null},
          ${connectionAccountStamp(db, { organizationId, connectorKey: args.connector_key,
            account: db`(SELECT account_id FROM auth_profiles WHERE id = ${authProfileId ?? authSelection.authProfile?.id ?? null}
              AND organization_id = ${organizationId} AND NOT ${isManagedConnect})` })},
            ${connectionConfigToInsert ? db.json(connectionConfigToInsert) : null},
          ${userId},
          ${connectVisibility},
          ${effectiveDeviceWorkerIdConnect},
          ${connectEntityIdsValue}::bigint[]
        )
        RETURNING *
        `;
				return useSavepoint ? db.savepoint(insert) : insert();
			},
    });
    await insertToolConfigChange(ctx, { resourceKind: "connection", resourceId: Number(rows[0].id), op: "created", summary: `Connection '${connectDisplayName}' created`, before: null, state: rows[0] as Record<string, unknown> }, db);
    return rows;
  };

	// Profile, connection, and auth run are one durable unit. A failed run
	// creation rolls back both rows, so another replica can never observe an
	// orphaned pending connection that has no pairing work queued.
	let insertedConn: Record<string, unknown>[];
	let interactiveAuthRunId: number | null;
	try {
		const bundle = await createConnectionSetupBundle({
			db: sql,
			interactive: isInteractiveConnect,
      pendingLiveBrowser: authSelection.pendingLiveBrowser,
			organizationId,
			connectorKey: args.connector_key,
			displayName: connectDisplayName,
			createdByUserId: userId!,
			insertConnection,
		});
		insertedConn = bundle.rows;
		interactiveAuthRunId = bundle.authRunId;
  } catch (err) {
		if (err instanceof ConnectionSlugConflictError)
			return withFailureCode({ error: err.message, setup_url: setupUrl }, 'VALIDATION');
    throw err;
  }

  const connection = insertedConn[0] as {
    id: number;
    slug: string;
    status: string;
  };

  logger.info(
    {
      connection_id: connection.id,
      connector_key: args.connector_key,
      status: connectionStatus,
    },
		"Connection created via connect flow",
  );

  recordLifecycleEvent({
    organizationId,
		entityType: "connection",
		op: "created",
    entityId: connection.id,
    summary: `Connection "${connectDisplayName}" created`,
		extra: {
			connector_key: args.connector_key,
			slug: connection.slug,
			via: "connect",
		},
    createdBy: userId ?? null,
  });



	// Interactive pairing: the connection is pending_auth with a fresh
	// interactive profile. Kick off the auth run (the lifecycle that emits QR /
	// code artifacts) and return a setup_required continuation. The auth run —
	// not a connect retry — completes the connection.
	if (isInteractiveConnect) {
		return buildConnectionSetupContinuation({
			action: "connect",
			connectorKey: args.connector_key,
			setupFamily: "interactive",
			nextAction: "pair_interactive",
			instructions:
				"Connection created as pending_auth. Complete interactive pairing (e.g. scan the QR code) via the auth run, then poll connections.get until status=active.",
			setupUrl: buildSetupUrl({ connectorKey: args.connector_key }),
			connectionId: connection.id,
			slug: connection.slug,
			completionCheck: activeConnectionPoll(connection.id),
			authRunId: interactiveAuthRunId!,
		});
	}

  const browserRequirement = selectedBrowserRequirement(connector.browser, connector.auth_schema,
    authSelection.pendingLiveBrowser ? 'browser_session' : authSelection.authProfile?.profile_kind, false, args.config);
  if (browserRequirement) {
    const pending = await completeBrowserConnectionSetup({ action: 'connect', connectionId: Number(connection.id),
      connectorKey: args.connector_key, slug: connection.slug, ctx, setupUrl, origins: browserRequirement.origins });
    if (pending) return pending;
    // A browser check does not complete another pending method such as OAuth.
    const [verified] = await sql`SELECT status FROM connections WHERE id = ${connection.id} AND organization_id = ${organizationId}`;
    if (verified?.status === 'active') {
      return { action: 'connect', connection_id: connection.id, slug: connection.slug, status: 'active',
        message: 'Browser connection verified.', view_url: setupUrl };
    }
  }

  // If active immediately, return simple result
  if (!needsConnectFlow && !needsBrowserAuth) {
    // Active now with resolvable credentials (env/PAT path) — if the connector
    // declares a webhook block and a feed target is configured, subscribe with
    // the provider once. Best-effort; failures are logged, not fatal.
		await registerConnectorWebhook({
			organizationId,
			connectionId: connection.id,
		});
    return {
			action: "connect",
      connection_id: connection.id,
      slug: connection.slug,
			status: "active",
			message: personalScopeWarning
        ? `Connection created and active. Note: ${personalScopeWarning}`
        : "Connection created and active.",
      view_url: buildSetupUrl({ connectorKey: args.connector_key }),
    };
  }

  if (needsBrowserAuth) {
    return {
			action: "connect",
      connection_id: connection.id,
      slug: connection.slug,
			status: "pending_auth",
			auth_type: "browser",
      auth_profile_slug: authSelection.authProfile?.slug ?? undefined,
      instructions:
        `Complete browser auth for profile '${authSelection.authProfile?.slug}'. ` +
        `Refresh auth profile ${authSelection.authProfile?.slug} using the connector’s authorization instructions.`,
      view_url: buildSetupUrl({ connectorKey: args.connector_key }),
    };
  }

  const rollbackConnection = async () => {
    await sql`DELETE FROM feeds WHERE connection_id = ${connection.id}`;
    await sql`DELETE FROM connections WHERE id = ${connection.id}`;
  };

  if (!authSelection.oauthMethod) {
    await rollbackConnection();
		// Reached when a non-oauth method still needs setup (e.g. browser pairing
		// whose profile wasn't ready). Surface a continuation, not a prose error.
		return buildConnectionSetupContinuation({
			action: "connect",
			connectorKey: args.connector_key,
			setupFamily: authSelection.browserMethod ? "browser" : "env_keys",
			nextAction: authSelection.browserMethod
				? "pair_browser"
				: "select_auth_profile",
			instructions:
				"This connection still needs an auth profile or pairing step before it can run. Complete it, then retry connect.",
			setupUrl,
			resumeCall,
		});
  }

  const oauthMethod = authSelection.oauthMethod;
  const appAuthProfile =
    authSelection.appAuthProfile ??
    (await getPrimaryAuthProfileForKind({
      organizationId,
      connectorKey: args.connector_key,
			profileKind: "oauth_app",
      provider: oauthMethod.provider,
    })) ??
    // Auto-provision an env-backed app profile from deployment env vars
    // (GITHUB_CLIENT_ID/GITHUB_CLIENT_SECRET etc.) — the same client GitHub
    // LOGIN already uses — so connecting a connector whose OAuth app creds are
    // env-configured needs zero manual secret entry. No-op (null) when those
    // env vars are absent, falling through to the original guidance below.
    (await ensureEnvBackedOAuthAppProfile({
      organizationId,
      connectorKey: args.connector_key,
      connectorName: connector.name,
      method: oauthMethod,
      createdBy: userId,
    }));

	if (!appAuthProfile || appAuthProfile.status !== "active") {
    await rollbackConnection();

		const setupError = buildOAuthAppProfileSetupError({
      connectorKey: args.connector_key,
      method: oauthMethod,
      setupUrl,
    });
		// OAuth app credentials are a setup step, not a business error. Surface a
		// continuation so an agent can read next_action and drive the admin to
		// configure the OAuth app, then retry connect.
		return oauthAppSetupContinuation({
			action: "connect",
			connectorKey: args.connector_key,
			setup: setupError,
			fallbackSetupUrl: setupUrl,
			resumeCall,
		});
  }

  // Link app auth profile to connection; user auth profile will be created
  // when the OAuth callback completes (avoids orphaned pending_auth profiles).
  await sql`
    UPDATE connections
    SET app_auth_profile_id = ${appAuthProfile.id},
        updated_at = NOW()
    WHERE id = ${connection.id}
  `;

  const connectToken = await createConnectToken({
    connectionId: connection.id,
    organizationId,
    connectorKey: args.connector_key,
		authType: "oauth",
    authConfig: {
      ...buildOAuthConnectConfig(oauthMethod, args.requested_scopes),
      appAuthProfileId: appAuthProfile.id,
      // Profile metadata — callback creates the real profile on success
      pendingProfileMeta: {
        displayName: `${args.display_name ?? connector.name} Account`,
        slug: `${args.connector_key}-${oauthMethod.provider}-account`,
        connectorKey: args.connector_key,
        provider: oauthMethod.provider,
      },
    },
    createdBy: userId,
  });

  const connectUrl = `${getConnectBaseUrl(ctx)}/connect/${connectToken.token}/oauth/start`;

  // Notify the personal connection owner.
  notifyConnectionPermissionRequest({
    orgId: organizationId,
    connectionId: connection.id,
    connectorKey: args.connector_key,
	}).catch((err) =>
		logger.error(err, "Failed to send connection permission notification"),
	);

  return {
		action: "connect",
    connection_id: connection.id,
    slug: connection.slug,
		status: "pending_auth",
		auth_type: "oauth",
    connect_url: connectUrl,
    connect_token: connectToken.token,
    expires_at: new Date(connectToken.expires_at).toISOString(),
    instructions:
      `Open the exact connect_url to let the user authorize their account with ${oauthMethod.provider} using the selected app "${appAuthProfile.display_name}". Explain the requested permissions before the user continues.` +
      (personalScopeWarning ? ` ${personalScopeWarning}` : "") +
      " Poll with client.connections.get(connection_id) via query_sdk until status='active', then check client.operations.listAvailable({ connection_id }) for the requested capabilities before resuming the original task. Reuse this connection; do not create duplicate connections or feeds.",
  };
}
