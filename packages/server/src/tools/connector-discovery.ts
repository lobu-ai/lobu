/**
 * Connector intent-search for `search_sdk`.
 *
 * A fresh agent asked to "connect a website" searches by INTENT ("website",
 * "crawl a web page"), not by the exact SDK method path — and a connector may be
 * installed for this org yet absent from the global catalog, so it's easy to
 * wrongly conclude a source is unsupported (the agent-discovery audit's RSS-
 * instead-of-Website failure). This surfaces the matching live connector — with
 * its feed keys and the exact connect→feed→trigger lifecycle — directly in
 * `search_sdk` results, so one discovery call finds the capability whether it's
 * a method or a connector (the "one catalog" idea). Read-only; never emits
 * credentials or raw connector config.
 *
 * Reuses catalog handlers and the shared connection visibility predicate. Handlers are injectable so
 * tests supply fakes without `mock.module` (process-global in Bun, it corrupts
 * sibling suites).
 */

import { manageCatalog } from './admin/manage_catalog';
import { getDb, pgTextArray } from '../db/client';
import { compileConnectionRowVisibility } from '../authz/connection-visibility';
import { authzScopeFromToolContext } from '../authz/scope';
import { resolveCloudOrigin } from '../connect/cloud-credential';
import { publicSetupOptions, type SetupOptionsDeps } from '../connect/setup-options';
import { handleSetupOptions } from './admin/manage_connections/handlers/setup-options';
import type { ConnectionSetupOptions } from '@lobu/core/contracts/tools/manage-connections';
import type { Env } from '../index';
import type { AccountToolContext, ToolContext } from './registry';
import { requireWorkspaceContext } from './access-control';
import { enforceInboundPreToolGuardrails } from './inbound-guardrails';
import { getWorkspaceProvider } from '../workspace';
import type { OrgInfo } from '../workspace/types';
import { METHOD_METADATA } from '../sandbox/method-metadata';
import { resolveSdkAccessGuidance } from '../sandbox/sdk-method-access';
import { listLiveGrantedMemberWorkspaces } from '../auth/oauth/workspace-grants';
import { DEVICE_APPS } from '@lobu/core';
import { resolveDeviceAppReadiness, type DeviceAppReadiness } from '../connectors/device-app-readiness';

// Resolve all matches before pagination without one connection lookup per
// candidate. Management access to another user's private rows is not readiness.
async function visibleStatuses(ctx: ToolContext, keys: string[]): Promise<Map<string, string>> {
  const statuses = new Map<string, string>();
  if (!keys.length) return statuses;
  const sql = getDb();
  const rows = await sql<{ connector_key: string; status: string }>`
    SELECT c.connector_key, c.status FROM connections c
    WHERE c.organization_id = ${ctx.organizationId} AND c.deleted_at IS NULL
      AND c.connector_key = ANY(${pgTextArray(keys)}::text[])
      ${sql.unsafe(compileConnectionRowVisibility(authzScopeFromToolContext(ctx), 'c'))}
    ORDER BY c.created_at DESC, c.id DESC
  `;
  for (const row of rows) {
    if (row.status === 'active' || !statuses.has(row.connector_key)) statuses.set(row.connector_key, row.status);
  }
  return statuses;
}

export interface ConnectorDiscoveryDeps {
  manageCatalog: typeof manageCatalog;
  visibleStatuses: typeof visibleStatuses;
  setupOptions: typeof handleSetupOptions;
  listPublicOrganizations: () => Promise<OrgInfo[]>;
  listOrganizations: (userId: string) => Promise<OrgInfo[]>;
  listLiveGrantedOrganizations: (
    userId: string,
    grantedOrganizationIds: readonly string[]
  ) => ReturnType<typeof listLiveGrantedMemberWorkspaces>;
}

const DEFAULT_DEPS: ConnectorDiscoveryDeps = {
  manageCatalog,
  visibleStatuses,
  setupOptions: handleSetupOptions,
  listPublicOrganizations: () => getWorkspaceProvider().listOrganizations(),
  listOrganizations: async (userId) =>
    getWorkspaceProvider().listOrganizations(undefined, userId),
  listLiveGrantedOrganizations: async (userId, grantedOrganizationIds) =>
    listLiveGrantedMemberWorkspaces({ userId, grantedOrganizationIds }),
};

function asArray<T = Record<string, unknown>>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** Feed keys are the top-level keys of a connector's feeds_schema object. */
function feedKeysOf(detail: unknown): string[] | undefined {
  const feeds = (detail as { feeds_schema?: unknown } | null)?.feeds_schema;
  if (!feeds || typeof feeds !== 'object' || Array.isArray(feeds)) return undefined;
  const keys = Object.keys(feeds as Record<string, unknown>);
  return keys.length > 0 ? keys : undefined;
}

/** Connector lines this search returns, and the ceiling on per-line enrichment. */
const MAX_LINES = 8;

interface ConnectorDiscoveryHit {
  line: string;
  matchedIdentity: boolean;
  connected: boolean;
}

function compareCrossWorkspaceHits(
  a: ConnectorDiscoveryHit & { personal: boolean; order: number },
  b: ConnectorDiscoveryHit & { personal: boolean; order: number }
): number {
  if (a.matchedIdentity !== b.matchedIdentity) return a.matchedIdentity ? -1 : 1;
  if (a.connected !== b.connected) return a.connected ? -1 : 1;
  if (a.personal !== b.personal) return a.personal ? -1 : 1;
  return a.order - b.order;
}

/**
 * Token-aware match: an agent rarely searches the bare connector name — it
 * searches a phrase like "website connect source" or "crawl a web page". Match
 * when ANY meaningful token of the query hits a connector field, so a multi-word
 * query still finds the connector. Short/stopword tokens are dropped so common
 * filler words don't match every connector.
 */
const STOPWORDS = new Set([
  'a', 'an', 'the', 'my', 'to', 'of', 'in', 'and', 'or', 'for', 'with', 'into',
  'connect', 'connector', 'source', 'data', 'get', 'add', 'set', 'up', 'from',
  'search', 'ingest', 'collect', 'sync', 'read', 'content', 'page', 'pages',
]);
function matchesQueryTokens(query: string, ...fields: Array<string | null | undefined>): boolean {
  const tokens = query
    .normalize('NFC')
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}.]+/u)
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
  if (tokens.length === 0) return false;
  const hay = fields.filter((f): f is string => typeof f === 'string').map((f) => f.normalize('NFC').toLowerCase());
  return tokens.some((t) => hay.some((f) => f.includes(t)));
}

// Only public action labels participate. Examples, input schemas, defaults
// and credential fields must never become part of the search index.
function matchesAction(query: string, actions: unknown): boolean {
  if (!actions || typeof actions !== 'object') return false;
  return Object.entries(actions).some(([key, value]) => {
    const action = value as { name?: string; description?: string } | null;
    return matchesQueryTokens(query, key, action?.name, action?.description);
  });
}

/** Render a lifecycle only when every method in it is callable by this caller. */
function lifecycleForCaller(
  methodPaths: readonly string[],
  lifecycle: string,
  ctx: AccountToolContext
): string {
  // Whole metadata, not the bare `access` marker: a connector lifecycle
  // includes `feeds.trigger`, an `external` method whose manage_feeds action is
  // admin-enforced. Dropping its `enforcedTier` reported the lifecycle as
  // operate-tier and told an mcp:write caller to proceed into a hard rejection.
  const accesses = methodPaths.map((path) => {
    const meta = METHOD_METADATA[path];
    if (!meta) throw new Error(`Missing SDK metadata for lifecycle method: ${path}`);
    return meta;
  });
  const guidance = resolveSdkAccessGuidance(accesses, ctx.memberRole, ctx.scopes, false, ctx.tokenType);
  if (guidance.available) return lifecycle;
  if (guidance.progressivelyAuthorizable) {
    return `${lifecycle} ${guidance.instruction ?? ""}`.trim();
  }
  return guidance.instruction ?? lifecycle;
}

/** One discovery line for a device app's connector, from the caller's readiness. */
function deviceAppLine(
  connectorKey: string,
  name: string,
  description: string,
  readiness: DeviceAppReadiness,
  ctx: AccountToolContext
): string {
  const connect = `run_sdk → client.connections.connect({ connector_key: '${connectorKey}' })`;
  switch (readiness.state) {
    case 'ready':
      return `connector '${connectorKey}' (${name}) — CONNECTED for this user (connection_id ${readiness.connection.id}). ${lifecycleForCaller(
        ['operations.listAvailable', 'operations.execute'],
        `Discover its operations via query_sdk → client.operations.listAvailable({ connector_key: '${connectorKey}' }) and run them with client.operations.execute.`,
        ctx
      )}`;
    case 'not_paired':
      return `connector '${connectorKey}' (${name}) — NOT PAIRED for this user in this workspace. ${description} ${lifecycleForCaller(
        ['connections.connect'],
        `Start with ${connect}: it returns status 'setup_required' with install_url and, when available, setup_url to give the user, plus a completion_check to repeat until the connection is active.`,
        ctx
      )}`;
    case 'connector_pending':
      return `connector '${connectorKey}' (${name}) — PAIRED, waiting for its connector to become available in this workspace. ${lifecycleForCaller(
        ['connections.connect'],
        `${connect} returns setup guidance for the paired app and a completion_check.`,
        ctx
      )}`;
    case 'paired_suppressed':
    case 'unpinned': {
      const status = readiness.state === 'paired_suppressed'
        ? 'automatic connection is turned off for this user in this workspace'
        : `this user has no ${name} chosen to run it on in this workspace`;
      const needsRestore = readiness.state === 'paired_suppressed' && !readiness.connectorInstalled;
      return `connector '${connectorKey}' (${name}) — PAIRED, but ${status}. ${lifecycleForCaller(
        ['connections.connect'],
        needsRestore
          ? `${connect} returns instructions to restore the connector before selecting the device.`
          : `${connect} returns the device-selection step.`,
        ctx
      )}`;
    }
  }
}

/**
 * Search live connectors (installed + global catalog) for an intent keyword,
 * returning rendered lines in `search_sdk`'s result shape. Installed connectors
 * come first (ready to configure, or already configured), then catalog offerings
 * (installable). Empty for a blank query or no match.
 */
export async function searchLiveConnectors(
  query: string,
  env: Env,
  ctx: AccountToolContext,
  deps: ConnectorDiscoveryDeps = DEFAULT_DEPS
): Promise<string[]> {
  const hits = await searchLiveConnectorHits(query, env, ctx, deps);
  return hits.map((hit) => hit.line);
}

async function searchLiveConnectorHits(
  query: string,
  env: Env,
  ctx: AccountToolContext,
  deps: ConnectorDiscoveryDeps
): Promise<ConnectorDiscoveryHit[]> {
  const { manageCatalog } = deps;
  const q = query.trim();
  if (!q) return [];
  // Connector inventory is workspace-member context, not anonymous public data.
  // `search_sdk` is publicly readable (method docs are org-independent), so an
  // anonymous session on a public workspace can reach here — it must NOT be
  // handed the org's connectors. Gate on an authenticated user only: the
  // shared connection visibility predicate scopes status to the user. The role is
  // NOT reliably populated on scoped `/mcp/{slug}` sessions, so gating on it
  // would wrongly suppress discovery for a legitimate member.
  if (!ctx.userId) return [];
  if (!ctx.organizationId) {
    if (!ctx.allowCrossOrg || !Array.isArray(ctx.grantedOrganizationIds)) return [];
    const liveGrants = await deps.listLiveGrantedOrganizations(ctx.userId, ctx.grantedOrganizationIds);
    const workspaces = liveGrants
      .map((workspace) => ({
        workspace,
        workspaceCtx: { ...ctx, organizationId: workspace.id, memberRole: workspace.role },
      }));
    // Each workspace's inbound guardrails run before its inventory is read, and
    // a block in any of them refuses the whole call (the same rule federated
    // search_memory follows), outside the per-workspace catch below.
    await Promise.all(workspaces.map(({ workspaceCtx }) => enforceInboundPreToolGuardrails(workspaceCtx)));
    // These depend on the user and the grants only, so every workspace shares one read.
    const organizations = deps.listOrganizations(ctx.userId).catch(() => []);
    let publicOrganizations: Promise<OrgInfo[]> | undefined;
    const sharedDeps: ConnectorDiscoveryDeps = {
      ...deps,
      listOrganizations: () => organizations,
      listLiveGrantedOrganizations: async () => liveGrants,
      listPublicOrganizations: () => (publicOrganizations ??= deps.listPublicOrganizations()),
    };
    const matches = await Promise.all(workspaces.map(async ({ workspace, workspaceCtx }) => {
      const hits = await searchLiveConnectorHits(query, env, workspaceCtx, sharedDeps);
      return hits.map((hit) => ({
        line: `Workspace ${workspace.slug}: use await client.org(${JSON.stringify(workspace.slug)}); the lifecycle below assumes that selected client. ${hit.line}`,
        matchedIdentity: hit.matchedIdentity,
        connected: hit.connected,
        personal: workspace.personal,
      }));
    }));
    return matches
      .flat()
      .map((hit, order) => ({ ...hit, order }))
      .sort(compareCrossWorkspaceHits);
  }
  const workspaceCtx = requireWorkspaceContext(ctx);
  const hits: ConnectorDiscoveryHit[] = [];
  try {
    const [inst, cat, organizations] = await Promise.all([
      manageCatalog({ action: 'list_installed', kinds: ['connectors'] } as never, env, workspaceCtx) as Promise<{
        installed?: { connectors?: { items?: unknown } };
      }>,
      manageCatalog({ action: 'list_catalog', kinds: ['connectors'] } as never, env, workspaceCtx) as Promise<{
        catalogs?: { connectors?: { entries?: unknown } };
      }>,
      // Managed-auth offers enrich the normal connector result, but they are
      // not required to discover connectors that are already installed or in
      // the catalog. Keep that base path available if org discovery fails.
      deps.listOrganizations(ctx.userId).catch(() => []),
    ]);
    const liveGrantIds =
      Array.isArray(ctx.grantedOrganizationIds)
        ? new Set(
            (
              await deps.listLiveGrantedOrganizations(
                ctx.userId,
                ctx.grantedOrganizationIds
              )
            ).map((workspace) => workspace.id)
          )
        : null;
    // Only PRIVATE memberships outside the grant snapshot are confidential;
    // managed-auth offers stay discoverable to people outside the lender.
    const visibleOrganizations = organizations.filter(
      (organization) =>
        liveGrantIds === null ||
        !organization.is_member ||
        organization.visibility === 'public' ||
        liveGrantIds.has(organization.id)
    );
    const installed = asArray<{
      id: string;
      name?: string;
      detail?: { description?: string; feeds_schema?: unknown; actions_schema?: unknown };
    }>(inst.installed?.connectors?.items);
    const catalog = asArray<{
      id: string;
      name?: string;
      description?: string;
      detail?: { installable?: boolean; installability_message?: string; installability_reason?: string };
    }>(cat.catalogs?.connectors?.entries);
    const installedIds = new Set(installed.map((i) => i.id));
    const managedOffers = new Map<
      string,
      Array<{
        organizationSlug: string;
        connectMethod: 'connections.connectManaged';
      }>
    >();
    for (const organization of visibleOrganizations) {
      for (const offer of organization.managed_auth?.connectors ?? []) {
        const entries = managedOffers.get(offer.connector_key) ?? [];
        entries.push({
          organizationSlug: offer.managed_by_org,
          connectMethod: organization.managed_auth!.connect_method,
        });
        managedOffers.set(offer.connector_key, entries);
      }
    }
    // Share public metadata within this request; never cache mutable offers across requests.
    let publicOrganizations: Promise<OrgInfo[]> | undefined;
    let cloudOrigin: Promise<string | null> | undefined;
    const setupDeps: Partial<SetupOptionsDeps> = {
      cloudOrigin: () => (cloudOrigin ??= resolveCloudOrigin()),
      publicOptions: async (key, origin) =>
        publicSetupOptions(key, origin, await (publicOrganizations ??= deps.listPublicOrganizations())),
    };
    const setupByKey = new Map<string, ConnectionSetupOptions>();
    const withManagedAuth = (connectorKey: string, line: string): string => {
      const setup = setupByKey.get(connectorKey);
      const choices = (setup?.options ?? []).filter(
        (option) => option.kind !== 'local' && !!option.url
      );
      if (choices.length) {
        const options = choices.map(option => `${option.label} (${option.kind}, execution: ${option.execution}): ${option.description} Open ${option.url} for human setup. ${option.instructions}`).join(' ');
        return bestStatusByKey.has(connectorKey)
          ? `${line} Other setup options: ${options}`
          : `${options} Alternative local setup: ${line}`;
      }
      // A discovery outage is not "no managed offer exists" — say so, but never
      // INSTEAD of an offer already known from the visible organizations, which
      // are read independently of cloud setup discovery.
      const outage = setup?.cloud_status === 'unavailable'
        ? 'Cloud setup discovery is unavailable; this does not mean no managed offer exists. Retry connections.setupOptions before requesting app credentials. '
        : '';
      const offer = managedOffers.get(connectorKey)?.[0];
      if (!offer) return outage ? `${line} ${outage}`.trimEnd() : line;
      const managedLifecycle = lifecycleForCaller(
        ['connections.connectManaged'],
        `Start it with run_sdk → client.${offer.connectMethod}({ managed_by_org: '${offer.organizationSlug}', connector_key: '${connectorKey}' }); after consent, declare the connection in the local lobu.config.ts with managedBy: { org: '${offer.organizationSlug}', connectionSlug: <the returned slug> } and run lobu apply so provider data stays local.`,
        ctx
      );
      const managed = `${outage}Managed OAuth is available from '${offer.organizationSlug}' (Lobu login and one-time provider consent required; the user does not join that workspace). ${managedLifecycle}`;
      // An existing connection needs use/repair guidance, never a recommendation
      // to create another grant. For a new setup, show the managed route first.
      return bestStatusByKey.has(connectorKey)
        ? `${line} ${managed}`
        : `${managed} Alternative local setup (if the user chooses their own app): ${line}`;
    };

    // A device app's connectors are rendered from the caller's own readiness,
    // the same resolver connect reads: another member's connection, or one with
    // no device chosen, never reads as connected for this caller. They are
    // matched like any connector, by key, name, and description.
    const deviceAppKeys = new Set<string>();
    for (const app of DEVICE_APPS) {
      for (const connectorKey of app.pairingConnectorKeys) {
        deviceAppKeys.add(connectorKey);
        const definition = installed.find((item) => item.id === connectorKey);
        const matchedIdentity = matchesQueryTokens(q, connectorKey, app.name, definition?.name);
        if (!matchedIdentity && !matchesQueryTokens(q, app.description, definition?.detail?.description)
          && !matchesAction(q, definition?.detail?.actions_schema)) continue;
        const readiness = await resolveDeviceAppReadiness({
          app,
          connectorKey,
          organizationId: workspaceCtx.organizationId,
          userId: ctx.userId,
        });
        const line = deviceAppLine(connectorKey, app.name, app.description, readiness, ctx);
        const feeds = feedKeysOf(definition?.detail);
        hits.push({
          line: feeds ? `${line} Feed keys: ${feeds.join(', ')}.` : line,
          matchedIdentity,
          connected: readiness.state === 'ready',
        });
      }
    }
    const candidates = installed.filter((i) =>
      !deviceAppKeys.has(i.id) && (matchesQueryTokens(q, i.id, i.name, i.detail?.description)
        || matchesAction(q, i.detail?.actions_schema))
    );
    const bestStatusByKey = await deps.visibleStatuses(workspaceCtx, candidates.map(i => i.id));
    const matchedInstalled = candidates.sort((a, b) =>
      Number(bestStatusByKey.get(b.id) === 'active') - Number(bestStatusByKey.get(a.id) === 'active') ||
      Number(matchesQueryTokens(q, b.id, b.name)) - Number(matchesQueryTokens(q, a.id, a.name))
    ).slice(0, MAX_LINES);
    const matchedCatalog = catalog.filter((c) =>
      !installedIds.has(c.id) && !deviceAppKeys.has(c.id) &&
      matchesQueryTokens(q, c.id, c.name, c.description)
    ).slice(0, Math.max(0, MAX_LINES - matchedInstalled.length - hits.length));
    // Use the same bounded rows for rendering and setup discovery. Unavailable
    // catalog entries consume a display slot but need no setup request.
    const setupKeys = new Set([
      ...matchedInstalled.map(i => i.id),
      ...matchedCatalog.filter(c => c.detail?.installable !== false).map(c => c.id),
    ]);
    await Promise.all(
      [...setupKeys]
        .map(async (connector_key) => {
          try {
            setupByKey.set(
              connector_key,
              await deps.setupOptions({ connector_key }, workspaceCtx, setupDeps)
            );
          } catch {
            // Base discovery stays available when setup discovery fails.
          }
        })
    );
    const USABLE = new Set(['active']);
    const bestStatus = (key: string): string | undefined => bestStatusByKey.get(key);

    for (const i of matchedInstalled) {
      const feeds = feedKeysOf(i.detail);
      const feedKeyHint = feeds?.[0] ? `'${feeds[0]}'` : '<feed_key>';
      const feedKeysNote = feeds ? ` Feed keys: ${feeds.join(', ')}.` : '';
      // A connector with NO feeds_schema (e.g. an action/chat connector like
      // Slack) does not sync via feeds — telling the agent to feeds.create would
      // send it down an invalid lifecycle. Point it at operations instead.
      const hasFeeds = !!feeds;
      const useHint = hasFeeds
        ? lifecycleForCaller(
            ['feeds.create'],
            `To add a feed: run_sdk → client.feeds.create({ connection_id, feed_key: ${feedKeyHint}, config }); then query_sql on events or search_memory to read.`,
            ctx
          )
        : lifecycleForCaller(
            ['operations.listAvailable', 'operations.execute'],
            `This connector has no data feeds — it exposes operations/actions. Discover them via query_sdk → client.operations.listAvailable({ connector_key: '${i.id}' }) and run with client.operations.execute.`,
            ctx
          );
      const status = bestStatus(i.id);
      const matchedIdentity = matchesQueryTokens(q, i.id, i.name);
      if (status && USABLE.has(status)) {
        hits.push({
          line: withManagedAuth(i.id,
            `connector '${i.id}' (${i.name ?? i.id}) — INSTALLED and CONNECTED (active connection).${feedKeysNote} ${useHint} Get the connection_id via query_sdk → client.connections.list({ connector_key: '${i.id}' }).`
          ),
          matchedIdentity,
          connected: true,
        });
      } else if (status) {
        // Connection exists but is NOT usable (revoked/error/paused/pending) —
        // repair it before use.
        hits.push({
          line: withManagedAuth(i.id,
            `connector '${i.id}' (${i.name ?? i.id}) — INSTALLED with a connection that needs attention (status: ${status}).${feedKeysNote} ${lifecycleForCaller(
              ['connections.reauthenticate'],
              `Reauthenticate/repair before use: run_sdk → client.connections.reauthenticate(<connection_id>) (or reconnect). Find the connection via query_sdk → client.connections.list({ connector_key: '${i.id}' }).`,
              ctx
            )}`
          ),
          matchedIdentity,
          connected: false,
        });
      } else if (hasFeeds) {
        hits.push({
          line: withManagedAuth(i.id,
            `connector '${i.id}' (${i.name ?? i.id}) — INSTALLED, not yet configured.${feedKeysNote} ${lifecycleForCaller(
              ['connections.connect', 'feeds.create', 'feeds.trigger'],
              `Lifecycle: run_sdk → client.connections.connect({ connector_key: '${i.id}' }) → client.feeds.create({ connection_id, feed_key: ${feedKeyHint}, config }) → client.feeds.trigger({ feed_id }); then query_sql on events or search_memory to read. Use search_sdk 'feeds.create feeds.trigger' for signatures.`,
              ctx
            )}`
          ),
          matchedIdentity,
          connected: false,
        });
      } else {
        // Feedless connector, not yet connected — connect, then use operations.
        hits.push({
          line: withManagedAuth(i.id,
            `connector '${i.id}' (${i.name ?? i.id}) — INSTALLED, not yet connected. It has no data feeds — it exposes operations/actions. ${lifecycleForCaller(
              ['connections.connect', 'operations.listAvailable', 'operations.execute'],
              `Lifecycle: run_sdk → client.connections.connect({ connector_key: '${i.id}' }); then query_sdk → client.operations.listAvailable({ connector_key: '${i.id}' }) and run with client.operations.execute.`,
              ctx
            )}`
          ),
          matchedIdentity,
          connected: false,
        });
      }
    }
    for (const c of matchedCatalog) {
      const matchedIdentity = matchesQueryTokens(q, c.id, c.name);
      // A catalog entry can be non-installable (e.g. a stale/unavailable
      // connector). installConnector on it is guaranteed to fail, so surface the
      // reason instead of the install lifecycle.
      if (c.detail?.installable === false) {
        const why = c.detail.installability_message ?? c.detail.installability_reason;
        hits.push({
          line:
            `connector '${c.id}' (${c.name ?? c.id}) — in the global CATALOG but NOT currently installable${
              why ? `: ${why}` : ' here'
            }. It cannot be configured right now.`,
          matchedIdentity,
          connected: false,
        });
        continue;
      }
      hits.push({
        line: withManagedAuth(c.id,
          `connector '${c.id}' (${c.name ?? c.id}) — in the global CATALOG, not yet installed here. ${lifecycleForCaller(
            ['connections.installConnector'],
            `Install with run_sdk → client.connections.installConnector({ connector_id: '${c.id}' }), then repeat search_sdk for the live connect/use lifecycle.`,
            ctx
          )}`
        ),
        matchedIdentity,
        connected: false,
      });
    }
  } catch {
    return [];
  }
  return hits.sort((a, b) => Number(b.connected) - Number(a.connected)).slice(0, MAX_LINES);
}
