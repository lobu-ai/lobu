/**
 * Getting a user's Chrome connected, for callers that only know "connect Chrome".
 *
 * The `chrome` connector is advertised by the Lobu Chrome extension's device
 * manifest. Device reconciliation (`worker-api/device-reconcile.ts`) wires an
 * active, caller-owned `chrome` connection once a paired browser serves this
 * workspace, whatever home the device records. That connection is the one
 * readiness signal: connect, its completion check, and connector discovery all
 * read it, so they cannot disagree about whether this user's Chrome is paired;
 * connect and the completion check also require the browser pin execution
 * requires before reporting it ready.
 */

import type {
  ConnectCompletionCheckType,
  ConnectionsArgs,
  ManageConnectionsResult,
} from '@lobu/core/contracts/tools/manage-connections';
import { buildConnectionSetupContinuation } from '../tools/admin/helpers/connect-setup-continuation';
import { getDb } from '../db/client';
import { describeMissingBrowserExecutionPin } from '../utils/connector-execution-placement';
import { buildConnectionUrl, buildConnectorAppUrl } from '../utils/url-builder';
import {
  CHROME_APP_ID,
  CHROME_CONNECTOR_KEY,
  CHROME_WEB_STORE_URL,
} from './chrome-extension';

/**
 * The caller's own active Chrome connection in this workspace, if pairing wired
 * one, preferring one pinned to a browser. `executable` applies the pin check
 * operation execution applies: reconciliation leaves the row unpinned when
 * several of the caller's browsers advertise Chrome, and such a row needs a
 * browser chosen before anything can run on it.
 */
export async function findCallerChromeConnection(
  organizationId: string,
  userId: string
): Promise<{ id: number; slug: string; executable: boolean } | null> {
  const [row] = (await getDb()`
    SELECT id, slug, device_worker_id FROM connections
    WHERE organization_id = ${organizationId}
      AND connector_key = ${CHROME_CONNECTOR_KEY}
      AND created_by = ${userId}
      AND status = 'active'
      AND deleted_at IS NULL
    ORDER BY device_worker_id IS NULL, id ASC
    LIMIT 1
  `) as unknown as Array<{ id: number; slug: string; device_worker_id: string | null }>;
  if (!row) return null;
  return {
    id: Number(row.id),
    slug: row.slug,
    executable: describeMissingBrowserExecutionPin(CHROME_CONNECTOR_KEY, row.device_worker_id) === null,
  };
}

/**
 * The SDK form of an executable {@link findCallerChromeConnection}, for an
 * agent to poll. Only a pinned row joins a device, so only a pinned row lists a
 * `device_platform`.
 */
function callerChromeConnectionPoll(userId: string): ConnectCompletionCheckType {
  return {
    call: {
      sdk_method: 'connections.list',
      arguments: [{ connector_key: CHROME_CONNECTOR_KEY, status: 'active', created_by: userId }],
    },
    success_when: { path: 'connections[].device_platform', includes: 'chrome-extension' },
    poll_interval_ms: 5000,
    description: "Poll until pairing creates this user's active Chrome connection on a paired browser.",
  };
}

/**
 * Words that ask for Chrome pairing in a connector-discovery query: Chrome by
 * name, or the browser together with a connect/pair verb.
 */
const BROWSER_PAIRING_WORDS = new Set([
  'connect', 'pair', 'pairing', 'install', 'extension', 'link', 'setup',
]);
export function asksForChromePairing(query: string): boolean {
  const words = query.toLowerCase().split(/[^a-z0-9]+/);
  if (words.includes('chrome')) return true;
  return words.includes('browser') && words.some((word) => BROWSER_PAIRING_WORDS.has(word));
}

/**
 * The bare connect answer for the base Chrome connector: the caller's existing
 * connection when pairing wired one pinned to a browser, otherwise the
 * install-and-pair continuation. An unpinned connection keeps the normal path,
 * which asks for the browser to use; so do explicit connection settings, other
 * keys, and callers with no user. The `chrome.*` sub-connectors
 * also need an optional extension permission after pairing, so they are not
 * answered here.
 */
export async function chromeConnectResult(params: {
  args: Extract<ConnectionsArgs, { action: 'connect' }>;
  organizationId: string;
  userId: string | null | undefined;
  ownerSlug: string | null | undefined;
  baseUrl: string | undefined;
}): Promise<ManageConnectionsResult | null> {
  if (params.args.connector_key !== CHROME_CONNECTOR_KEY || !params.userId) return null;
  // Reusing an arbitrary paired Chrome must not bypass device binding,
  // validation, or persistence of any explicitly supplied connection settings.
  if (Object.entries(params.args).some(([key, value]) =>
    key !== 'action' && key !== 'connector_key' && value !== undefined
  )) return null;
  const existing = await findCallerChromeConnection(params.organizationId, params.userId);
  // Paired but not pinned: the normal path asks which browser to use.
  if (existing && !existing.executable) return null;
  if (existing) {
    return {
      action: 'connect',
      connection_id: existing.id,
      slug: existing.slug,
      status: 'active',
      message: "This user's paired Chrome is already connected.",
      view_url: params.ownerSlug
        ? buildConnectionUrl(params.ownerSlug, CHROME_CONNECTOR_KEY, existing.id, params.baseUrl)
        : undefined,
    };
  }
  return buildConnectionSetupContinuation({
    action: 'connect',
    connectorKey: CHROME_CONNECTOR_KEY,
    setupFamily: 'browser',
    nextAction: 'pair_browser',
    instructions:
      "This user's Chrome is not paired to this workspace yet. Give the user both links: install the Lobu Chrome extension from install_url, then open setup_url and sign in to Lobu in the extension to pair this browser. Pairing creates the Chrome connection; completion_check confirms it.",
    installUrl: CHROME_WEB_STORE_URL,
    setupUrl: params.ownerSlug
      ? buildConnectorAppUrl(params.ownerSlug, CHROME_APP_ID, params.baseUrl)
      : undefined,
    completionCheck: callerChromeConnectionPoll(params.userId),
  });
}
