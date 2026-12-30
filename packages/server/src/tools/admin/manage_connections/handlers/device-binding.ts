/**
 * Shared helpers for device-worker binding resolution and managed-connector detection.
 */

import { getDb } from '../../../../db/client';
import { withFailureCode } from '../../../../utils/errors';
import { describeNonDeviceWorkerId } from '../../../../utils/device-worker-id';
import { getPrimaryAuthProfileForKind } from '../../../../utils/auth-profiles';
import type { OAuthCredentialRoute } from '../../../../utils/connector-catalog';
import {
  DEVICE_WORKER_FRESH_INTERVAL,
  describeDeviceLastSeen,
} from '../../../../utils/device-liveness';
import { deviceServesWorkspaceSql } from '../../../../utils/device-home';
import type { ScopedConnectorDefinitionRow } from '../../../../catalog/connector-definitions';
import { isManagedAuthLenderSlug } from '../../../../workspace/managed-auth-discovery';

// ============================================
// Managed-connector detection (lender delegation)
// ============================================

/**
 * Is this connect happening against a MANAGED connector in a lender workspace?
 *
 * A lender (named in `LOBU_MANAGED_AUTH_ORGS`) holds a managed org-level
 * `oauth_app` profile whose client secret stays in the cloud. A connection made
 * there must be CONSENT-ONLY: it holds the OAuth grant for delegation (the
 * local instance fetches a fresh access token at runtime via
 * /oauth/connection-token) but has NO feeds, so the cloud never syncs a copy —
 * the managed connector's data lives only on the grant owner's local instance.
 *
 * Signal: the org is named in `LOBU_MANAGED_AUTH_ORGS` AND the connector
 * resolves to an org-level managed `oauth_app` profile for the OAuth method's
 * provider. Visibility plays no part here, so a lender never syncs even if it
 * stops being public (offers do require a public lender). Any other workspace
 * with its own OAuth app is an ordinary workspace whose connections sync. We
 * only mark
 * consent-only on the OAuth path — env-key / browser connectors aren't
 * delegated this way.
 */
export async function isManagedLenderConnect(params: {
  organizationId: string;
  connectorKey: string;
  route: OAuthCredentialRoute;
}): Promise<boolean> {
  const sql = getDb();
  const orgRows = (await sql`
    SELECT slug FROM "organization" WHERE id = ${params.organizationId} LIMIT 1
  `) as unknown as Array<{ slug: string }>;
  if (!isManagedAuthLenderSlug(orgRows[0]?.slug)) return false;

  const managedApp = await getPrimaryAuthProfileForKind({
    organizationId: params.organizationId,
    connectorKey: params.connectorKey,
    profileKind: 'oauth_app',
    route: params.route,
  });
  return !!managedApp && managedApp.status === 'active';
}

// ============================================
// Device-worker binding resolution
// ============================================

/** The error for a second live connection of one connector on one device, or null when it is free. */
export async function findDevicePinConflict(params: {
  organizationId: string;
  connectorKey: string;
  deviceWorkerId: string;
  /** How the error names the connector. */
  label: string;
  excludeConnectionId?: number;
}): Promise<string | null> {
  const [taken] = await getDb()<{ id: number }>`
    SELECT id FROM connections
    WHERE organization_id = ${params.organizationId}
      AND connector_key = ${params.connectorKey}
      AND device_worker_id = ${params.deviceWorkerId}
      AND deleted_at IS NULL
      AND id IS DISTINCT FROM ${params.excludeConnectionId ?? null}
    LIMIT 1
  `;
  return taken
    ? `A ${params.label} connection (id: ${taken.id}) is already assigned to that device in this org.`
    : null;
}

/**
 * Validate + normalize a connection's device-worker binding (the "Run on"
 * target). Returns the resolved id (or `null` = serverless, in the Lobu server) or an error string.
 *
 *  - A connector that declares `required_capability` MUST be pinned to a device,
 *    and that device must currently advertise the capability.
 *  - Any other connector may optionally be pinned to a device (run-on-device).
 *  - The requester may only pin a device they own, and only into a workspace
 *    that device serves — the rule device reconciliation wires by
 *    ({@link deviceServesWorkspaceSql}): its team home, or, for every other
 *    device (NULL home, personal home, a team the owner left), the owner's
 *    personal workspace.
 *  - The device must still be in the fleet freshness window. Every gate here
 *    answers "can this device actually serve this connector", and a device the
 *    fleet no longer contains cannot — see the freshness check below.
 */
export async function resolveDeviceBinding(params: {
  organizationId: string;
  userId: string | null | undefined;
  connector: ScopedConnectorDefinitionRow;
  deviceWorkerId: string | null | undefined;
  /** Delegated browser requirement, independent of the worker placement declaration. */
  browser?: boolean;
  /**
   * The connection's CURRENT pin, when re-validating an existing connection
   * (`update`). Re-sending the pin the connection already has is not a
   * placement change, so the freshness gate does not apply to it — see below.
   * Ownership, workspace and capability are still re-checked.
   */
  currentDeviceWorkerId?: string | null;
}): Promise<{ error: string } | { deviceWorkerId: string | null }> {
  const sql = getDb();
  const requiredCapability = params.browser ? 'browser.debugger' : params.connector.required_capability ?? null;
  const deviceWorkerId = params.deviceWorkerId?.trim() || null;

  if (!deviceWorkerId) {
    if (requiredCapability) {
      return withFailureCode({
        error: `Connector '${params.connector.key}' runs on a device — pass device_worker_id for one of your devices attached to this workspace that advertises the '${requiredCapability}' permission.`,
      }, 'VALIDATION');
    }
    return { deviceWorkerId: null };
  }

  const notADeviceId = await describeNonDeviceWorkerId(sql, deviceWorkerId, params.userId);
  if (notADeviceId) return withFailureCode({ error: notADeviceId }, 'VALIDATION');

  const rows = (await sql`
    SELECT dw.id, dw.user_id, dw.platform, dw.capabilities, dw.label,
           ${deviceServesWorkspaceSql(sql, params.organizationId)} AS serves_workspace,
           dw.last_seen_at, now() AS db_now,
           dw.last_seen_at > now() - ${DEVICE_WORKER_FRESH_INTERVAL}::interval AS fresh
    FROM device_workers dw
    WHERE dw.id = ${deviceWorkerId}
    LIMIT 1
  `) as unknown as Array<{
    id: string;
    user_id: string;
    platform: string;
    capabilities: unknown;
    label: string | null;
    serves_workspace: boolean;
    // `device_workers.last_seen_at` is NOT NULL; `fresh` is computed from it.
    last_seen_at: Date | string;
    // Postgres' clock, so the age in the message agrees with the `fresh` verdict.
    db_now: Date | string;
    fresh: boolean;
  }>;
  const device = rows[0];
  if (!device) {
    return withFailureCode({ error: `Device worker '${deviceWorkerId}' not found.` }, 'NOT_FOUND');
  }
  if (!params.userId || device.user_id !== params.userId) {
    return withFailureCode({ error: `You can only pin a device you own.` }, 'PERMISSION');
  }
  if (params.browser && device.platform !== 'chrome-extension') {
    return withFailureCode({ error: 'This connection requires a paired Chrome browser.' }, 'VALIDATION');
  }
  if (!device.serves_workspace) {
    return withFailureCode({
      error: `Device '${device.label ?? deviceWorkerId}' isn't attached to this workspace. Re-attach it from Connect › Runtime first.`,
    }, 'VALIDATION');
  }

  if (requiredCapability) {
    const caps = Array.isArray(device.capabilities) ? (device.capabilities as string[]) : [];
    if (!caps.includes(requiredCapability)) {
      return withFailureCode({
        error: `Device '${device.label ?? deviceWorkerId}' hasn't granted the '${requiredCapability}' permission required by '${params.connector.key}'.`,
      }, 'VALIDATION');
    }
  }

  // Freshness is the last gate, so the more specific "not yours" / "wrong
  // workspace" / "permission not granted" answers win when several apply.
  //
  // A device outside the fleet window is one every execution path already
  // treats as absent: it is not in the capability set reconcile computes, the
  // poll's unpinned lane cannot match it, and no run pinned to it will ever be
  // claimed. Accepting the write anyway produced the #3212 report — success
  // returned, the device echoed back as applied, and the only later signal a
  // run that silently never starts. Freshness is knowable here, for the same
  // reason the capability check is, so it is answered here.
  //
  // This is the 7-day fleet window, NOT the 120s "online" one: a pin is
  // placement rather than a liveness claim, and a laptop closed for the
  // weekend must stay pinnable — reconcile is separately required to preserve
  // its placement across exactly that interval.
  //
  // Only a placement CHANGE is gated. An `update` that round-trips the pin the
  // connection already holds (read-modify-write of the whole row, or a rename
  // sent alongside the unchanged `device_worker_id`) is not asking to place
  // anything, and rejecting it would fail the unrelated edit for a device that
  // reconcile is about to repair anyway.
  // Compared on `device.id`, the canonical value postgres returned for this
  // row, not the caller's raw string: postgres normalizes uuids and compares
  // them case-insensitively, so a differently-cased id selects this same device
  // and clears every gate above. Comparing the raw string would disagree with
  // the database about identity and reject a round-trip that moved nothing.
  const unchangedPin = device.id === (params.currentDeviceWorkerId ?? null);
  if (!device.fresh && !unchangedPin) {
    const dbNow = device.db_now instanceof Date ? device.db_now : new Date(device.db_now);
    return withFailureCode({
      error: `Device '${device.label ?? deviceWorkerId}' is offline — it ${describeDeviceLastSeen(device.last_seen_at, dbNow)} and hasn't been seen in the last ${DEVICE_WORKER_FRESH_INTERVAL}, so a run pinned to it would never be claimed. Bring it back online, or pin a device that has checked in within the last ${DEVICE_WORKER_FRESH_INTERVAL}.`,
    }, 'VALIDATION');
  }

  // The canonical id, so the value echoed back matches the one stored.
  return { deviceWorkerId: device.id };
}
