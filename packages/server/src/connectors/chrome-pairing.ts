/**
 * Getting a user's Chrome paired, for callers that only know "connect Chrome".
 *
 * The `chrome` connector family is advertised by the Lobu Chrome extension's
 * device manifest, so a workspace where this user never paired a browser has
 * no `chrome` definition to connect and `connections.connect` used to answer
 * "connector not found". The step the user actually needs is installing the
 * extension and signing in to pair it; pairing then wires the Chrome
 * connection on the device's next poll (`worker-api/device-reconcile.ts`).
 */

import type { ManageConnectionsResult } from '@lobu/core/contracts/tools/manage-connections';
import { buildConnectionSetupContinuation } from '../tools/admin/helpers/connect-setup-continuation';
import { getDb } from '../db/client';
import { CHROME_WEB_STORE_EXTENSION_ID } from '../utils/cors-origin';
import { DEVICE_WORKER_FRESH_INTERVAL } from '../utils/device-liveness';
import { buildConnectorAppUrl } from '../utils/url-builder';

/** The Chrome app's id in the web connectors catalog (`/connectors/app/{id}`). */
const CHROME_APP_ID = 'owletto-chrome';

export const CHROME_WEB_STORE_URL = `https://chromewebstore.google.com/detail/${CHROME_WEB_STORE_EXTENSION_ID}`;

export const CHROME_INSTALL_INSTRUCTIONS =
  'If no Chrome browser is paired yet, have the user install the Lobu Chrome extension from install_url and sign in to Lobu in it to pair the browser.';

/**
 * Pairing alone creates only the base `chrome` connection. The `chrome.*`
 * sub-connectors (history, bookmarks, downloads) also need an optional
 * extension permission granted after install, so they keep the normal path.
 */
function isBaseChromeRequest(requestedKey: string): boolean {
  return requestedKey === 'chrome' || requestedKey === CHROME_APP_ID;
}

/** Words a connector-discovery query can match to surface Chrome pairing. */
export const CHROME_DISCOVERY_TEXT = 'Chrome browser extension tabs';

/**
 * The pairing continuation for a base Chrome connect by a user with no
 * Chrome browser paired to this workspace, or null when the normal connect
 * path applies (another key, a service caller, or a browser already paired).
 */
export async function chromePairingContinuation(params: {
  connectorKey: string;
  organizationId: string;
  userId: string | null | undefined;
  ownerSlug: string | null | undefined;
  baseUrl: string | undefined;
}): Promise<ManageConnectionsResult | null> {
  if (!isBaseChromeRequest(params.connectorKey) || !params.userId) return null;
  const sql = getDb();
  const [paired] = await sql`
    SELECT 1 FROM device_workers
    WHERE user_id = ${params.userId}
      AND organization_id = ${params.organizationId}
      AND platform = 'chrome-extension'
      AND last_seen_at > now() - ${DEVICE_WORKER_FRESH_INTERVAL}::interval
    LIMIT 1
  `;
  if (paired) return null;
  return buildConnectionSetupContinuation({
    action: 'connect',
    connectorKey: 'chrome',
    setupFamily: 'browser',
    nextAction: 'pair_browser',
    instructions:
      'No Chrome browser is paired to this workspace yet. Give the user both links: install the Lobu Chrome extension from install_url, then open setup_url and sign in to Lobu in the extension to pair this browser. Pairing creates the Chrome connection; completion_check confirms it.',
    installUrl: CHROME_WEB_STORE_URL,
    setupUrl: params.ownerSlug
      ? buildConnectorAppUrl(params.ownerSlug, CHROME_APP_ID, params.baseUrl)
      : undefined,
    completionCheck: {
      call: {
        sdk_method: 'connections.list',
        // The caller's own row: an admin's list also returns teammates'
        // Chrome connections, which say nothing about this user's pairing.
        arguments: [{ connector_key: 'chrome', status: 'active', created_by: params.userId }],
      },
      success_when: { path: 'connections[].connector_key', includes: 'chrome' },
      poll_interval_ms: 5000,
      description: "Poll until pairing creates this user's active Chrome connection.",
    },
  });
}
