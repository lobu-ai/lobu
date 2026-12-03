/**
 * Getting a user's Chrome connected, for callers that only know "connect Chrome".
 *
 * The `chrome` connector is advertised by the Lobu Chrome extension's device
 * manifest. Device reconciliation (`worker-api/device-reconcile.ts`) wires an
 * active, caller-owned `chrome` connection once a paired browser serves this
 * workspace, whatever home the device records. That connection is the one
 * readiness signal: connect, its completion check, and connector discovery all
 * read it, so they cannot disagree about whether this user's Chrome is ready.
 */

import type {
  ConnectCompletionCheckType,
  ConnectionsArgs,
  ManageConnectionsResult,
} from '@lobu/core/contracts/tools/manage-connections';
import { buildConnectionSetupContinuation } from '../tools/admin/helpers/connect-setup-continuation';
import { getDb } from '../db/client';
import { buildConnectionUrl, buildConnectorAppUrl } from '../utils/url-builder';
import {
  CHROME_APP_ID,
  CHROME_CONNECTOR_KEY,
  CHROME_WEB_STORE_URL,
} from './chrome-extension';

/** The caller's own active Chrome connection in this workspace, if pairing wired one. */
export async function findCallerChromeConnection(
  organizationId: string,
  userId: string
): Promise<{ id: number; slug: string } | null> {
  const [row] = (await getDb()`
    SELECT id, slug FROM connections
    WHERE organization_id = ${organizationId}
      AND connector_key = ${CHROME_CONNECTOR_KEY}
      AND created_by = ${userId}
      AND status = 'active'
      AND deleted_at IS NULL
    ORDER BY id ASC
    LIMIT 1
  `) as unknown as Array<{ id: number; slug: string }>;
  return row ? { id: Number(row.id), slug: row.slug } : null;
}

/** The SDK form of {@link findCallerChromeConnection}, for an agent to poll. */
function callerChromeConnectionPoll(userId: string): ConnectCompletionCheckType {
  return {
    call: {
      sdk_method: 'connections.list',
      arguments: [{ connector_key: CHROME_CONNECTOR_KEY, status: 'active', created_by: userId }],
    },
    success_when: { path: 'connections[].connector_key', includes: CHROME_CONNECTOR_KEY },
    poll_interval_ms: 5000,
    description: "Poll until pairing creates this user's active Chrome connection.",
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
 * connection when pairing already wired one, otherwise the install-and-pair
 * continuation. Explicit connection settings keep the normal connect path,
 * as do other keys and callers with no user. The `chrome.*` sub-connectors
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
