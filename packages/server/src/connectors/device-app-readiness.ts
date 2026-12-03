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

export type DeviceAppReadiness =
  /** No device of the app serves this workspace for the caller. */
  | { state: 'not_paired' }
  /** A device serves it, but the caller deleted the connection (auto-wire opt-out). */
  | { state: 'paired_suppressed' }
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
    team_home: boolean;
    connection_id: number | null;
    slug: string | null;
  }>`
    SELECT dw.id, ${deviceHomedInTeamSql(sql)} AS team_home, c.id AS connection_id, c.slug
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
  const suppressionTargets = devices.some((device) => device.team_home)
    ? devices.map((device) => ({ deviceWorkerId: device.id, userId }))
    : [undefined];
  const suppressed = await Promise.all(suppressionTargets.map((teamPin) =>
    isDeviceAutowireSuppressed(sql, { organizationId, connectorKey, teamPin })
  ));
  return suppressed.some(Boolean) ? { state: 'paired_suppressed' } : { state: 'unpinned' };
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
 * be validated and persisted normally. A paired caller whose connection is not
 * runnable also keeps the normal path, which asks for the device to use.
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
  if (readiness.state !== 'not_paired') return null;
  return buildConnectionSetupContinuation({
    action: 'connect',
    connectorKey: args.connector_key,
    setupFamily: app.setupFamily,
    nextAction: app.nextAction,
    instructions:
      `This user has no ${app.name} paired to this workspace yet. Give the user the links: install the app from install_url, then sign in to Lobu in it to pair (setup_url, when present, shows this workspace's setup page). Pairing creates the connection; completion_check confirms it.`,
    installUrl: app.installUrl,
    setupUrl: ownerSlug && baseUrl ? buildConnectorAppUrl(ownerSlug, app.appId, baseUrl) : undefined,
    completionCheck: repeatConnectUntilActive(args.connector_key),
  });
}
