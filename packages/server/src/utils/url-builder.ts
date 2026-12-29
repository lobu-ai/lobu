/**
 * URL Builder for Frontend Links
 *
 * Generates consistent URLs for the frontend application.
 */

import {
  AGENT_ERRORS,
  type AgentErrorCode,
  type AgentErrorContext,
} from '@lobu/core';
import type { SourceAttribution } from '@lobu/core/contracts/worker/protocol';
import { INFERENCE_ROW_KEY_PREFIX } from '@lobu/core/reserved';
import { getLiveOrganizationSlug } from '../workspace/organization-slug';
import {
  extractSubdomainOrg,
  getConfiguredPublicOrigin,
  getSubdomainZone,
  HOSTED_UI_FALLBACK_ORIGIN,
  hasLocalFrontend,
  RESERVED_SUBDOMAINS,
} from './public-origin';

function normalizeBaseUrl(baseUrl?: string): string | undefined {
  if (!baseUrl) return undefined;
  return baseUrl.replace(/\/+$/, '');
}

function withBaseUrl(baseUrl: string | undefined, path: string): string {
  if (!baseUrl) return path;
  return `${baseUrl}${path}`;
}

/**
 * Absolutise a permalink for a destination that cannot resolve a relative one.
 *
 * In-app links are built relative on purpose so the inbox resolves them against
 * whatever origin the user is on. Chat has no origin: Slack rejects a relative
 * `url` on a button with `invalid_blocks` and drops the WHOLE message, so a
 * relative link there costs the notification its delivery.
 *
 * Returns undefined when no public origin is configured — a card with no button
 * still delivers, which a rejected message does not.
 */
export function toAbsolutePermalink(
  url: string | null | undefined,
  baseUrl?: string
): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  // Refused BEFORE the origin join, because the join is what makes them
  // dangerous. `//evil.example/x` and `javascript:alert(1)` both carry no
  // `http` prefix, so without this they come back out as
  // `https://app.lobu.ai//evil.example/x` — a link wearing our domain and
  // going nowhere — from a card the reader trusts. Every caller needs this,
  // not just the ones that remembered: `notify`'s `resource_url` is an
  // agent-supplied tool argument.
  if (trimmed.startsWith('//')) return undefined;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return undefined;
  const origin = getPublicWebUrl(undefined, baseUrl);
  if (!origin) return undefined;
  return `${origin}${trimmed.startsWith('/') ? '' : '/'}${trimmed}`;
}

export function getPublicWebUrl(requestUrl?: string, baseUrl?: string): string | undefined {
  const base = baseUrl || getConfiguredPublicOrigin();
  if (base) return normalizeBaseUrl(base);
  // Backend-only self-hosters (no PUBLIC_GATEWAY_URL, no bundled frontend) should
  // still produce usable links by pointing at the hosted UI.
  if (!hasLocalFrontend()) return HOSTED_UI_FALLBACK_ORIGIN;
  if (requestUrl) return normalizeBaseUrl(new URL(requestUrl).origin);
  return undefined;
}

export async function getOrganizationSlug(
  organizationId: string | null | undefined
): Promise<string | null> {
  if (!organizationId) return null;
  return getLiveOrganizationSlug(organizationId);
}

/**
 * The workspace root a view's relative links resolve against
 * (`<web origin>/<org slug>/`). The shell carries it, so every host — the web
 * app, Claude, any MCP Apps host — receives an absolute URL to open.
 *
 * A shell fetched on the workspace's own subdomain (`acme.lobu.ai`) gets that
 * host as its origin: the web app opens a same-origin link inside the
 * workspace (peek or navigation) and any other origin in a new tab, so the
 * canonical origin would send every record link out of the workspace.
 * `requestHost` is the raw Host header; any other host keeps the configured
 * public origin.
 */
export async function viewWorkspaceUrl(
  organizationId: string,
  requestUrl: string,
  requestHost?: string
): Promise<string> {
  const slug = (await getOrganizationSlug(organizationId)) ?? organizationId;
  const publicOrigin = getPublicWebUrl(requestUrl) ?? new URL(requestUrl).origin;
  const origin = workspaceHostOrigin(requestHost, slug, publicOrigin) ?? publicOrigin;
  return `${origin}/${encodeURIComponent(slug)}/`;
}

function workspaceHostOrigin(
  requestHost: string | undefined,
  slug: string,
  publicOrigin: string
): string | null {
  if (!requestHost) return null;
  let url: URL;
  try {
    url = new URL(`${new URL(publicOrigin).protocol}//${requestHost}`);
  } catch {
    return null;
  }
  // Judge the host the URL parser actually produced, never the raw header:
  // `acme.lobu.ai:443@evil.example` reads as `acme` to a prefix split but
  // parses as userinfo plus `evil.example`.
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    return null;
  }
  if (extractSubdomainOrg(url.hostname, getSubdomainZone(), RESERVED_SUBDOMAINS) !== slug) {
    return null;
  }
  return url.origin;
}

/**
 * Build the agent's model/provider settings URL —
 * `<webOrigin>/<orgSlug>/agents/<agentId>/settings` — the CTA target for
 * provider/model errors (connect a provider, choose a model, reconnect
 * credentials). Returns null when any required piece is missing; callers fall
 * back to a non-linked message.
 *
 * The `/settings` suffix names the exact configuration surface instead of
 * relying on the bare agent route's default destination. Proposal reviews use
 * the run permalink instead.
 *
 * `publicGatewayUrl` is the gateway base, which in embedded mode carries the
 * `/lobu` path suffix (the gateway is mounted at `/lobu` under the web app).
 * Admin UI routes live at the web origin (`/<slug>/agents/...`) NOT under
 * `/lobu`, so a trailing `/lobu` is stripped before composing the link.
 */
export async function buildAgentSettingsUrl(
  publicGatewayUrl: string | undefined,
  organizationId: string | undefined,
  agentId: string | undefined
): Promise<string | null> {
  if (!publicGatewayUrl || !organizationId || !agentId) return null;
  const slug = await getOrganizationSlug(organizationId).catch(() => null);
  if (!slug) return null;
  const webOrigin = publicGatewayUrl.replace(/\/+$/, '').replace(/\/lobu$/, '');
  return `${webOrigin}/${encodeURIComponent(slug)}/agents/${encodeURIComponent(agentId)}/settings`;
}

/**
 * The provider's connector-detail path under an org: `/<orgSlug>/connectors/
 * <INFERENCE_ROW_KEY_PREFIX><provider>` — model providers are ordinary
 * connectors, so both provider CTAs land on the shared connector detail page.
 * The prefixed key is one path segment and contains `:`, so it is
 * percent-encoded (`inference-provider%3A…`); the SPA router decodes the param.
 * No provider → the connectors list.
 */
function providerConnectorPath(slug: string, provider?: string): string {
  const base = `/${encodeURIComponent(slug)}/connectors`;
  if (!provider) return base;
  return `${base}/${encodeURIComponent(`${INFERENCE_ROW_KEY_PREFIX}${provider}`)}`;
}

/**
 * Build the org's "connect a provider" URL — the provider's connector detail
 * page (which hosts the create-provider form while the provider is not
 * connected yet) — as opposed to *picking a model* on an agent (which is
 * {@link buildAgentSettingsUrl}). This is the same live route the pre-enqueue
 * model-provider preflight links to.
 *
 * `model`/`reason`/`agentId` prefill the connect form and drive the agent
 * explainer banner. Returns null when any required piece is missing; callers
 * fall back to a non-linked message. The `/lobu` embedded-mode suffix is
 * stripped like the sibling builders.
 */
export async function buildProviderConnectUrl(
  publicGatewayUrl: string | undefined,
  organizationId: string | undefined,
  prefill?: {
    provider?: string;
    model?: string;
    reason?: string;
    agentId?: string;
  }
): Promise<string | null> {
  if (!publicGatewayUrl || !organizationId) return null;
  const slug = await getOrganizationSlug(organizationId).catch(() => null);
  if (!slug) return null;
  const webOrigin = publicGatewayUrl.replace(/\/+$/, '').replace(/\/lobu$/, '');
  const url = new URL(providerConnectorPath(slug, prefill?.provider), `${webOrigin}/`);
  if (prefill?.provider) {
    if (prefill.model) url.searchParams.set('model', prefill.model);
    if (prefill.reason) url.searchParams.set('reason', prefill.reason);
    if (prefill.agentId) url.searchParams.set('agentId', prefill.agentId);
  }
  return url.toString();
}

/**
 * Build the org's existing-provider management URL — the same connector detail
 * page as {@link buildProviderConnectUrl} (a connected provider renders its
 * management body there). `model` is non-secret targeting context carried from
 * the worker; it opens the provider's edit controls.
 */
export async function buildProviderManagementUrl(
  publicGatewayUrl: string | undefined,
  organizationId: string | undefined,
  target?: { provider?: string; model?: string }
): Promise<string | null> {
  if (!publicGatewayUrl || !organizationId) return null;
  const slug = await getOrganizationSlug(organizationId).catch(() => null);
  if (!slug) return null;
  const webOrigin = publicGatewayUrl.replace(/\/+$/, '').replace(/\/lobu$/, '');
  const url = new URL(providerConnectorPath(slug, target?.provider), `${webOrigin}/`);
  if (target?.provider && target.model) url.searchParams.set('model', target.model);
  return url.toString();
}

export interface RenderedAgentError {
  /** User-facing body (no link appended — carry `ctaUrl` separately). */
  text: string;
  /** Resolved CTA link, or null when the code has no CTA / it couldn't build. */
  ctaUrl: string | null;
  /** Button/link label for `ctaUrl`. */
  ctaLabel?: string;
  /** True when this code is intentionally silent (no user message emitted). */
  silent: boolean;
}

/**
 * Per-CTA-kind URL resolvers, injected so `renderAgentError` stays free of the
 * per-surface plumbing (org slug / agent id / public origin live in the caller).
 * The catalog's actionable CTA kinds land on DIFFERENT pages:
 *   - `agent-settings`   → the agent's model/provider settings (pick a model).
 *   - `provider-connect` → the org's connect-a-provider page (wire credentials).
 *   - `provider-management` → the existing provider's management surface.
 * A kind whose resolver is absent (or resolves null) renders with no button.
 */
export interface AgentErrorCtaResolvers {
  'agent-settings'?: () => Promise<string | null>;
  'provider-connect'?: () => Promise<string | null>;
  'provider-management'?: () => Promise<string | null>;
}

/**
 * Registry names that cannot be derived by capitalising the slug. This stays
 * static so reporting an error never depends on registry I/O; the contract test
 * pins the values to `config/providers.json`.
 */
const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  chatgpt: 'ChatGPT',
  'together-ai': 'Together AI',
  nvidia: 'NVIDIA NIM',
  fireworks: 'Fireworks AI',
  openrouter: 'OpenRouter',
  'opencode-zen': 'OpenCode Zen',
  deepseek: 'DeepSeek',
  xai: 'xAI',
  openai: 'OpenAI API',
  // SDK vendor alias used before a registry slug is available.
  anthropic: 'Anthropic',
};

function providerDisplayName(slug: string): string {
  const known = PROVIDER_DISPLAY_NAMES[slug.toLowerCase()];
  if (known) return known;
  return slug.charAt(0).toUpperCase() + slug.slice(1);
}

/**
 * Label provider errors and unwrap the common JSON message envelope without
 * rewording plain-text bodies.
 */
export function labelProviderErrorBody(
  body: string | undefined,
  provider: string | undefined
): string | undefined {
  if (!body) return body;
  if (!provider) return body;

  // Bodies arrive as `<status> <json>` (e.g. `400 {...}`) or bare JSON. Find the
  // first brace so the status code does not defeat the parse.
  const braceAt = body.indexOf('{');
  let message = body;
  if (braceAt !== -1) {
    try {
      const parsed: unknown = JSON.parse(body.slice(braceAt));
      const inner =
        typeof parsed === 'object' && parsed !== null
          ? ((parsed as { error?: { message?: unknown }; message?: unknown })
              .error?.message ??
            (parsed as { message?: unknown }).message)
          : undefined;
      if (typeof inner === 'string' && inner.trim()) message = inner.trim();
    } catch {
      // Preserve a plain-text body that happens to contain a brace.
    }
  }

  return `${providerDisplayName(provider)} returned an error:\n${message}`;
}

/**
 * THE renderer: turn an `AgentErrorCode` + the raw provider message into the
 * user-facing body and a resolved CTA link. Every surface — Slack/Telegram
 * bridge, browser SSE — calls this so the same error reads identically
 * everywhere.
 *
 * Provider errors use {@link labelProviderErrorBody}; synthesized worker/config
 * errors use the catalog message. The catalog's CTA kind is resolved to a URL
 * through the matching injected resolver.
 */
export async function renderAgentError(
  code: AgentErrorCode,
  providerMessage: string | undefined,
  resolvers: AgentErrorCtaResolvers,
  errorContext?: AgentErrorContext
): Promise<RenderedAgentError> {
  const spec = AGENT_ERRORS[code];
  const text =
    spec.message ??
    labelProviderErrorBody(providerMessage, errorContext?.provider) ??
    '';
  let ctaUrl: string | null = null;
  const resolve =
    spec.cta === 'agent-settings' ||
    spec.cta === 'provider-connect' ||
    spec.cta === 'provider-management'
      ? resolvers[spec.cta]
      : undefined;
  if (resolve) {
    ctaUrl = await resolve().catch(() => null);
  }
  return {
    text,
    ctaUrl,
    ctaLabel: spec.ctaLabel,
    silent: spec.silent ?? false,
  };
}

export interface EntityInfo {
  ownerSlug: string;
  entityType: string;
  slug: string;
  parentType?: string | null;
  parentSlug?: string | null;
}

/**
 * Build URL to view an entity
 * Pattern: /{ownerSlug}/{type}/{slug}/[{type}/{slug}]
 * Slugs are percent-encoded: `resolve_path` decodes each segment, so a source
 * key containing `/` or `%` must arrive encoded to keep its identity.
 */
export function buildEntityUrl(info: EntityInfo, baseUrl?: string): string {
  const segments: string[] = [];
  if (info.parentType && info.parentSlug) {
    segments.push(`${info.parentType}/${encodeURIComponent(info.parentSlug)}`);
  }
  segments.push(`${info.entityType}/${encodeURIComponent(info.slug)}`);
  return withBaseUrl(normalizeBaseUrl(baseUrl), `/${info.ownerSlug}/${segments.join('/')}`);
}

/** Build the canonical Automation detail URL (workspace-level Automations section). */
export function buildAutomationUrl(
  ownerSlug: string,
  automationId: string | number,
  baseUrl?: string
): string {
  const webOrigin = normalizeBaseUrl(baseUrl)?.replace(/\/lobu$/, '');
  const path = `/${encodeURIComponent(ownerSlug)}/automations/${encodeURIComponent(String(automationId))}`;
  return withBaseUrl(webOrigin, path);
}

/** Build the page of an app connected to a workspace (an MCP client's login). */
export function buildConnectedClientUrl(
  ownerSlug: string,
  clientId: string,
  baseUrl?: string
): string {
  return withBaseUrl(
    normalizeBaseUrl(baseUrl),
    `/${encodeURIComponent(ownerSlug)}/agents/connected/${encodeURIComponent(clientId)}`
  );
}

/**
 * Build URL to view connections (data sources) for a workspace.
 *
 * - No connectorKey → list page: `/{ownerSlug}/connectors`
 * - With connectorKey → detail page: `/{ownerSlug}/connectors/{connectorKey}`
 * - `query.install` adds `?install=…` (useful with or without a connector key)
 */
export function buildConnectionsUrl(
  ownerSlug: string,
  baseUrl?: string,
  connectorKey?: string | null,
  query?: { install?: string } | null
): string {
  const detailSegment = connectorKey ? `/${connectorKey}` : '';
  const params = new URLSearchParams();
  if (query?.install) params.set('install', query.install);
  const queryString = params.toString();
  const queryPart = queryString ? `?${queryString}` : '';
  return withBaseUrl(
    normalizeBaseUrl(baseUrl),
    `/${ownerSlug}/connectors${detailSegment}${queryPart}`
  );
}

/** A first-party app's setup page: `/{ownerSlug}/connectors/app/{appId}`. */
export function buildConnectorAppUrl(
  ownerSlug: string,
  appId: string,
  baseUrl?: string
): string {
  return withBaseUrl(
    normalizeBaseUrl(baseUrl),
    `/${encodeURIComponent(ownerSlug)}/connectors/app/${encodeURIComponent(appId)}`
  );
}

/** Build the exact installed-connection detail route. */
export function buildConnectionUrl(
  ownerSlug: string,
  connectorKey: string,
  connectionId: number,
  baseUrl?: string
): string {
  return withBaseUrl(
    normalizeBaseUrl(baseUrl),
    `/${ownerSlug}/connectors/${connectorKey}/${connectionId}`
  );
}

/** Open the existing connection's authorization controls, preserving workspace identity. */
export function buildConnectionAuthUrl(
  ownerSlug: string,
  connectorKey: string,
  connectionId: number,
  baseUrl?: string,
  result?: 'connected' | 'cancelled' | 'failed'
): string {
  const params = new URLSearchParams({ settings: 'true' });
  if (result) params.set('auth_result', result);
  return `${buildConnectionUrl(ownerSlug, connectorKey, connectionId, baseUrl)}?${params}#connection-auth`;
}

/**
 * A slice of the memory/events log to permalink into. One discriminated union
 * so every caller (approval_url, notification resourceUrl, agent output) picks a
 * *kind* and the URL shape is decided in exactly one place — no caller
 * hand-assembles `?content_ids=`/`?run_ids=`/`?feed_ids=` strings.
 *
 * Which kind to use:
 *  - `run`   — the link's identity is one execution (an operation approval, an
 *    automation/scheduled run). Survives the supersede chain by construction: a
 *    run's events share one run_id and run-scoped reads were never masked by
 *    `superseded_by IS NULL`.
 *  - `event` — a point in the log (a specific card), at the event's own page
 *    `/{owner}/events/<id>` (where its attached views mount). Read-side chain
 *    resolution (get_content) resolves a superseded id to its full lineage, so
 *    a frozen event permalink still lands even after it's superseded.
 *  - `feed`  — a channel / conversational stream (all activity in #leads).
 *  - `automation_run` — one execution scoped to its Automation drill-down. Requires
 *    both route identifiers: the owning agent and the Automation.
 */
export type MemoryResource =
  | { kind: 'run'; runId: number }
  | { kind: 'automation_run'; runId: number; agentId: string; automationId: number }
  | { kind: 'event'; eventId: number }
  | { kind: 'feed'; feedId: number };

/** The events-log path + query for a {@link MemoryResource}. An event is a
 *  subject with a page of its own; every other kind is a filter of the log. */
function memoryResourcePath(resource: MemoryResource): string {
  switch (resource.kind) {
    case 'run':
      // `run_ids` scopes the log and is what links inside the app are read by;
      // the peek keys open the run itself, where its Approve and Reject are.
      return `events?run_ids=${resource.runId}&peek=1&peek_run_id=${resource.runId}`;
    case 'automation_run':
      return `events?agent=${encodeURIComponent(resource.agentId)}&automation=${resource.automationId}&run_ids=${resource.runId}`;
    case 'event':
      return `events/${resource.eventId}`;
    case 'feed':
      return `events?feed_ids=${resource.feedId}`;
  }
}

/**
 * Build a permalink into the events log for a {@link MemoryResource}.
 * Pattern: /{ownerSlug}/events/<id> for an event, else
 * /{ownerSlug}/events?<resource query>
 *
 * This is the ONE place a memory permalink is assembled. `ownerSlug` empty →
 * returns undefined (no org context, can't build a usable link).
 */
export function buildResourcePermalink(
  ownerSlug: string | null | undefined,
  resource: MemoryResource,
  baseUrl?: string
): string | undefined {
  if (!ownerSlug) return undefined;
  return withBaseUrl(
    normalizeBaseUrl(baseUrl),
    `/${ownerSlug}/${memoryResourcePath(resource)}`
  );
}

/**
 * Build the page of whoever a run works for: the agent, else the MCP client,
 * else the Automation. The Chrome extension names the requester in the same
 * order, so the page a name opens is the one it names. A run with none of them
 * recorded links to the run itself.
 */
export function buildRequesterUrl(
  ownerSlug: string | null | undefined,
  source: Pick<SourceAttribution, 'agent_id' | 'client_id' | 'automation_id'>,
  runId: number,
  baseUrl?: string
): string | undefined {
  if (!ownerSlug) return undefined;
  if (source.agent_id) {
    return withBaseUrl(
      normalizeBaseUrl(baseUrl),
      `/${encodeURIComponent(ownerSlug)}/agents/${encodeURIComponent(source.agent_id)}`
    );
  }
  if (source.client_id) return buildConnectedClientUrl(ownerSlug, source.client_id, baseUrl);
  if (source.automation_id) return buildAutomationUrl(ownerSlug, source.automation_id, baseUrl);
  return buildResourcePermalink(ownerSlug, { kind: 'run', runId }, baseUrl);
}

/**
 * Build URL to view entity content
 */
export function buildContentUrl(
  info: EntityInfo,
  filters?: {
    platform?: string;
    since?: string;
    until?: string;
    connectionId?: number;
  },
  baseUrl?: string
): string {
  const basePath = `${buildEntityUrl(info, baseUrl)}/content`;

  if (!filters) return basePath;

  const params = new URLSearchParams();
  if (filters.platform) params.set('platform', filters.platform);
  if (filters.since) params.set('since', filters.since);
  if (filters.until) params.set('until', filters.until);
  if (filters.connectionId) params.set('connection_id', String(filters.connectionId));

  const queryString = params.toString();
  return queryString ? `${basePath}?${queryString}` : basePath;
}
