/**
 * Whether a caller's first-party device app (`DEVICE_APPS` in `@lobu/core`) is
 * ready to serve one of its pairing connectors in a workspace.
 *
 * Until a device pairs, the gateway has no definition for the connectors its
 * app advertises, so a connect or a search would otherwise answer "not found".
 * This is the one resolver connect, its completion check, and connector
 * discovery read. It is built from the rules execution and reconciliation
 * already apply rather than a definition of its own:
 *   - a connection is the caller's when they created it (reconciliation wires
 *     it as the device owner);
 *   - its pin must name one of the caller's devices serving this workspace;
 *   - a device serves this workspace under the shared device-home rule;
 *   - an explicit delete opts the connector out (`isDeviceAutowireSuppressed`).
 */

import { deviceAppForConnector, type DeviceApp } from '@lobu/core';
import type {
  ConnectCompletionCheckType,
  ConnectionsArgs,
  ManageConnectionsResult,
} from '@lobu/core/contracts/tools/manage-connections';
import { getDb } from '../db/client';
import { buildConnectionSetupContinuation } from '../tools/admin/helpers/connect-setup-continuation';
import { isDeviceAutowireSuppressed } from '../utils/device-autowire-suppression';
import { deviceHomedInTeamSql, deviceServesWorkspaceSql } from '../utils/device-home';
import { DEVICE_WORKER_FRESH_INTERVAL } from '../utils/device-liveness';
import { buildConnectionUrl, buildConnectorAppUrl } from '../utils/url-builder';
import { getDeviceManifestSourcesForUser } from '../worker-api/device-manifests';
import { selectTeamDeviceArtifacts } from '../worker-api/team-device-action';

export type DeviceAppReadiness =
  /** No device of the app serves this workspace for the caller. */
  | { state: 'not_paired' }
  /** A device serves it, but the workspace has no active connector definition yet. */
  | { state: 'connector_pending' }
  /** The caller opted out of automatic connection for all eligible devices. */
  | { state: 'paired_suppressed'; connectorInstalled: boolean }
  /** A device serves it, but no runnable connection is chosen yet. */
  | { state: 'unpinned' }
  | { state: 'ready'; connection: { id: number; slug: string } };

export async function resolveDeviceAppReadiness(params: {
  app: DeviceApp;
  connectorKey: string;
  organizationId: string;
  userId: string;
}): Promise<DeviceAppReadiness> {
  const { app, connectorKey, organizationId, userId } = params;
  const sql = getDb();
  const devices = await sql<{
    id: string;
    connector_version: string | null;
    team_home: boolean;
    connection_id: number | null;
    slug: string | null;
  }>`
    SELECT dw.id, cd.version AS connector_version,
      ${deviceHomedInTeamSql(sql)} AS team_home, c.id AS connection_id, c.slug
    FROM device_workers dw
    LEFT JOIN connector_definitions cd
      ON cd.organization_id = ${organizationId}
      AND cd.key = ${connectorKey} AND cd.status = 'active'
    LEFT JOIN connections c
      ON c.organization_id = cd.organization_id AND c.connector_key = cd.key
      AND c.created_by = dw.user_id AND c.device_worker_id = dw.id
      AND c.status = 'active' AND c.deleted_at IS NULL
      AND dw.last_seen_at > now() - ${DEVICE_WORKER_FRESH_INTERVAL}::interval
      AND (cd.required_capability IS NULL OR dw.capabilities ? cd.required_capability)
    WHERE dw.user_id = ${userId} AND dw.platform = ${app.platform}
      AND ${deviceServesWorkspaceSql(sql, organizationId)}
    ORDER BY c.id NULLS LAST, dw.id
  `;
  const ready = devices.find((device) => device.connection_id !== null && device.slug !== null);
  if (ready?.connection_id != null && ready.slug != null) {
    return { state: 'ready', connection: { id: Number(ready.connection_id), slug: ready.slug } };
  }
  if (devices.length === 0) return { state: 'not_paired' };
  const connectorVersion = devices[0].connector_version;
  const connectorInstalled = connectorVersion !== null;
  const teamDeviceIds = new Set(devices.filter((device) => device.team_home).map((device) => device.id));
  let suppressionTargets: Array<{ deviceWorkerId: string; userId: string } | undefined> = [undefined];
  if (teamDeviceIds.size > 0) {
    const artifacts = await getDeviceManifestSourcesForUser({
      sql, userId, connectorKey, workspaceId: organizationId, includeRetainedVersions: true,
    });
    const installed = new Map(connectorVersion === null ? [] : [[connectorKey, connectorVersion]]);
    suppressionTargets = selectTeamDeviceArtifacts(
      artifacts.filter((artifact) => artifact.key === connectorKey),
      installed
    ).filter(({ deviceId }) => teamDeviceIds.has(deviceId))
      .map(({ deviceId }) => ({ deviceWorkerId: deviceId, userId }));
  }
  const suppressed = await Promise.all(suppressionTargets.map((teamPin) =>
    isDeviceAutowireSuppressed(sql, { organizationId, connectorKey, teamPin })
  ));
  if (suppressed.length > 0 && suppressed.every(Boolean)) return { state: 'paired_suppressed', connectorInstalled };
  return connectorInstalled ? { state: 'unpinned' } : { state: 'connector_pending' };
}

/** Repeat the same bare connect until it reports the connection ready. */
function repeatConnectUntilActive(connectorKey: string): ConnectCompletionCheckType {
  return {
    call: { sdk_method: 'connections.connect', arguments: [{ connector_key: connectorKey }] },
    success_when: { path: 'status', equals: 'active' },
    poll_interval_ms: 5000,
    description: 'Repeat this connect until it returns status active.',
  };
}

/**
 * The connect answer for a device app's pairing connector, or null to keep the
 * normal connect path. Only a bare connect is answered: explicit settings must
 * be validated and persisted normally. Once the connector is installed, a caller
 * without a runnable connection follows the normal device-selection path.
 */
export async function deviceAppConnectResult(params: {
  args: Extract<ConnectionsArgs, { action: 'connect' }>;
  organizationId: string;
  userId: string | null | undefined;
  ownerSlug: string | null | undefined;
  baseUrl: string | undefined;
}): Promise<ManageConnectionsResult | null> {
  const { args, organizationId, userId, ownerSlug, baseUrl } = params;
  const app = deviceAppForConnector(args.connector_key);
  if (!app || !userId) return null;
  if (Object.entries(args).some(([key, value]) =>
    key !== 'action' && key !== 'connector_key' && value !== undefined
  )) return null;
  const readiness = await resolveDeviceAppReadiness({
    app,
    connectorKey: args.connector_key,
    organizationId,
    userId,
  });
  if (readiness.state === 'ready') {
    return {
      action: 'connect',
      connection_id: readiness.connection.id,
      slug: readiness.connection.slug,
      status: 'active',
      message: `This user's paired ${app.name} is already connected.`,
      view_url: ownerSlug
        ? buildConnectionUrl(ownerSlug, args.connector_key, readiness.connection.id, baseUrl)
        : undefined,
    };
  }
  const setupUrl = ownerSlug && baseUrl ? buildConnectorAppUrl(ownerSlug, app.appId, baseUrl) : undefined;
  if (readiness.state === 'paired_suppressed' && !readiness.connectorInstalled) {
    return buildConnectionSetupContinuation({
      action: 'connect',
      connectorKey: args.connector_key,
      setupFamily: app.setupFamily,
      nextAction: 'open_setup',
      instructions: `Automatic connection for ${app.name} is turned off and its workspace connector was removed. Ask Lobu support to restore the connector definition, then select the paired device in this workspace.`,
      setupUrl,
    });
  }
  if (readiness.state !== 'not_paired' && readiness.state !== 'connector_pending') return null;
  const needsInstall = readiness.state === 'not_paired';
  return buildConnectionSetupContinuation({
    action: 'connect',
    connectorKey: args.connector_key,
    setupFamily: app.setupFamily,
    nextAction: app.nextAction,
    instructions: needsInstall
      ? `This user has no ${app.name} paired to this workspace yet. Give the user the links: install the app from install_url, then sign in to Lobu in it to pair (setup_url, when present, shows this workspace's setup page). Pairing creates the connection; completion_check confirms it.`
      : `This user's ${app.name} is paired, but its connector is not available in this workspace yet. Ask the user to open the paired app and check setup_url when present. Use completion_check to confirm when the connection is active.`,
    installUrl: needsInstall ? app.installUrl : undefined,
    setupUrl,
    completionCheck: repeatConnectUntilActive(args.connector_key),
  });
}
