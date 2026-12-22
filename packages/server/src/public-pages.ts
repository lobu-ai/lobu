import { publicVisitorContext } from './authz/public-browse-context';
import { publicHomeHref } from './views/public-home';
import { getDb, pgTextArray } from './db/client';
import type { Env } from './index';
import type { ToolContext } from './tools/registry';
import { type ResolvePathResult, resolvePath } from './tools/resolve_path';
import {
  batchLoadRelationships,
  listEntities,
  type RelationshipColumnSpec,
} from './utils/entity-management';
import { entityLinkMatchSql } from './utils/content-search';
import { orderedSchemaFields } from './utils/default-entity-template';
import { ToolUserError } from './utils/errors';
import { escapeHtml } from './utils/html';
import { VIEW_PATH_MARKER, workspaceViewPath } from '@lobu/core/contracts/tools/view-path';
import {
  listedPublicOrganizationSql,
  listedPublicOrganizationsParam,
} from './workspace/discoverable-workspaces';
import {
  getConfiguredPublicOrigin,
  getConfiguredSubdomainZone,
} from './utils/public-origin';
import {
  OWNER_ROUTE_SEGMENTS,
  REMOVED_OWNER_SEGMENTS,
  RESERVED_PATHS_SET,
} from './utils/reserved';

interface PublicOrganization {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  logo: string | null;
  /** Advertised to non-members (`LOBU_DISCOVERABLE_ORGS`); an unlisted workspace is not indexed. */
  listed: boolean;
}

interface PublicEntityTypeDetails {
  id: number;
  slug: string;
  name: string;
  description: string | null;
  icon: string | null;
  color: string | null;
  /** Absent for a derived type whose source reports no total. */
  entity_count?: number;
  metadata_schema: Record<string, unknown> | null;
}

type PublicEntityTypeDefinition = Omit<PublicEntityTypeDetails, 'entity_count'>;

interface PublicEntityListItem {
  id: number;
  entity_type: string;
  name: string;
  slug: string;
  parent_id: number | null;
  parent_name: string | null;
  parent_slug: string | null;
  parent_entity_type: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  total_content: number;
  active_connections: number;
  automations_count: number;
  children_count: number;
}

interface PublicEntityListResult {
  entities: PublicEntityListItem[];
  metadata: {
    page_size: number;
    has_more: boolean;
    total_count?: number;
    limit: number;
    offset: number;
    sort_by: string;
    sort_order: 'asc' | 'desc';
  };
}

interface PublicPageBootstrap {
  path: string;
  ownerSlug: string;
  kind: 'workspace' | 'entity' | 'entity-type';
  resolvedPath?: ResolvePathResult;
  ownerResolvedPath?: ResolvePathResult;
  entityTypeSlug?: string;
  entityType?: PublicEntityTypeDetails | null;
  entityList?: PublicEntityListResult;
}

interface PublicPageModel {
  status: number;
  title: string;
  description: string;
  canonicalUrl: string;
  robots: string;
  openGraphImage: string | null;
  structuredData: Array<Record<string, unknown>>;
  bodyHtml: string;
  bootstrap: PublicPageBootstrap;
  cacheControl: string;
}

interface SitemapEntry {
  loc: string;
  lastmod: string | null;
}

const PUBLIC_HTML_CACHE_CONTROL = 'public, max-age=300, stale-while-revalidate=86400';
const PUBLIC_XML_CACHE_CONTROL = 'public, max-age=1800, stale-while-revalidate=86400';
const PUBLIC_LIST_LIMIT = 50;
// Owner-level app sections (and removed legacy pages) the SPA owns: new entity
// types cannot take these slugs and the SPA splat guard 404s old ones, so a
// path through one is never public content.
const PUBLIC_APP_ROUTE_PREFIXES: ReadonlySet<string> = new Set([
  ...OWNER_ROUTE_SEGMENTS,
  ...REMOVED_OWNER_SEGMENTS,
]);
// Top-level SPA routes that stay outside `/$owner` on an org subdomain; mirrors
// NON_OWNER_TOP_LEVELS in packages/owletto/src/lib/subdomain-history.ts.
const SUBDOMAIN_GLOBAL_ROUTES: ReadonlySet<string> = new Set(['auth', 'oauth', 'account', 'me']);

function getPublicOrigin(requestUrl: string): string {
  return getConfiguredPublicOrigin() ?? new URL(requestUrl).origin;
}

/**
 * `$`-prefixed entity types are per-tenant system internals.
 * They must never surface on a public page — not as a route, not as a bootstrap
 * entry, and not as a rendered child link.
 */
function isSystemEntityTypeSlug(slug: string | null | undefined): boolean {
  return typeof slug === 'string' && slug.startsWith('$');
}

/**
 * `resolvePath` is authorization-aware but not public-page-aware: it happily
 * returns system types and their entities. Public pages both RENDER from this
 * result and serialize it into `window.__LOBU_PUBLIC_BOOTSTRAP__`, so filtering
 * at the source cleans the HTML and the bootstrap together. Wrapping the call
 * (rather than each render site) means a future page kind cannot forget it.
 */
async function resolvePublicPath(
  ...args: Parameters<typeof resolvePath>
): Promise<ResolvePathResult> {
  const resolved = (await resolvePath(...args)) as ResolvePathResult & {
    bootstrap?: {
      entity_types?: Array<{ slug?: string }>;
      recent_content?: Array<{ entity_ids?: number[] }>;
    };
    children?: Array<{ entity_type?: string }>;
  };
  // The type list the workspace page renders and serializes.
  if (Array.isArray(resolved.bootstrap?.entity_types)) {
    resolved.bootstrap.entity_types = resolved.bootstrap.entity_types.filter(
      (type) => !isSystemEntityTypeSlug(type?.slug)
    );
  }
  // Child links on an entity page may include internal system entities.
  if (Array.isArray(resolved.children)) {
    resolved.children = resolved.children.filter(
      (child) => !isSystemEntityTypeSlug(child?.entity_type)
    );
  }
  // Recent knowledge is org-wide and carries entity_name + payload text. An
  // event attached to a system entity would
  // otherwise publish that entity's name and internal content. `entity_ids` is
  // empty for connector/identity-linked events, so resolve the link with the
  // same predicate the read path uses rather than trusting that column.
  const recent = resolved.bootstrap?.recent_content;
  if (Array.isArray(recent) && recent.length > 0) {
    const eventIds = recent
      .map((item) => Number((item as { id?: unknown }).id))
      .filter((id) => Number.isSafeInteger(id) && id > 0);
    if (eventIds.length > 0) {
      // IDs are integer-validated above, so inlining them is safe and avoids the
      // driver flattening a bigint[] bind parameter. Resolve the link the same
      // way the read path does (entity_ids OR an identity-namespace stamp).
      // Deleted system entities are deliberately NOT excluded: `events` is
      // append-only, so soft-deleting a system entity leaves its events behind — an
      // `e.deleted_at IS NULL` filter here would un-hide their titles/payloads.
      // Bound every attribution branch to the preview before materializing it.
      // An outer id filter alone still expands each system entity's full
      // history inside entityLinkMatchSql, starving the shared database pool.
      const systemRows = await getDb().unsafe<{ id: number }>(
        `WITH preview_events AS MATERIALIZED (
           SELECT id, organization_id, entity_ids, metadata
           FROM events WHERE id IN (${eventIds.join(',')})
         )
         SELECT DISTINCT ev.id
           FROM preview_events ev
           JOIN entities e
             ON e.organization_id = ev.organization_id
           JOIN entity_types et
             ON et.id = e.entity_type_id
            AND et.slug LIKE '$%'
          WHERE ${entityLinkMatchSql('e.id', 'ev', 'preview_events')}`,
        []
      );
      const systemEventIds = new Set(systemRows.map((row) => Number(row.id)));
      if (systemEventIds.size > 0) {
        resolved.bootstrap.recent_content = recent.filter(
          (item) => !systemEventIds.has(Number((item as { id?: unknown }).id))
        );
      }
    }
  }
  return resolved;
}

/**
 * One render's whole budget for its live source reads. A source read admitted
 * this late still fits the 30s pushdown cap, and a render that cannot get a read
 * started in time answers a retryable 503 instead of holding the request open.
 */
const PUBLIC_RENDER_DEADLINE_MS = 20_000;

function buildToolContext(requestUrl: string, organizationId: string, signal?: AbortSignal): ToolContext {
  return publicVisitorContext(organizationId, {
    requestUrl,
    baseUrl: getPublicOrigin(requestUrl),
    abortSignal: signal,
    deadlineAt: Date.now() + PUBLIC_RENDER_DEADLINE_MS,
  });
}

function escapeAttribute(value: string): string {
  return escapeHtml(value);
}

function serializeForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function stripTags(value: string): string {
  return value.replace(/<[^>]*>/g, ' ');
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function sentenceCase(value: string): string {
  return value
    .replace(/[-_]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

const COUNT_PLURALS: Record<string, string> = { entity: 'entities' };

function formatCountLabel(value: number, singular: string): string {
  const plural = COUNT_PLURALS[singular] ?? `${singular}s`;
  return `${value} ${value === 1 ? singular : plural}`;
}

/** A derived type with no computed count reads from its source live. */
function formatEntityCountLabel(value: number | undefined): string {
  return value === undefined ? 'Live' : formatCountLabel(value, 'entity');
}

function formatDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

function snippet(value: string | null | undefined, maxLength = 180): string {
  if (!value) return '';
  return truncateText(collapseWhitespace(stripTags(value)), maxLength);
}

function absoluteUrl(path: string, origin: string): string {
  return new URL(path, origin).toString();
}

function buildEntityUrl(
  ownerSlug: string,
  segments: Array<{ entity_type: string; slug: string }>
): string {
  const entityPath = segments
    .flatMap((segment) => [segment.entity_type, encodeURIComponent(segment.slug)])
    .join('/');
  return `/${ownerSlug}/${entityPath}`;
}

function buildEntityUrlFromListItem(ownerSlug: string, entity: PublicEntityListItem): string {
  if (entity.parent_slug && entity.parent_entity_type) {
    return buildEntityUrl(ownerSlug, [
      { entity_type: entity.parent_entity_type, slug: entity.parent_slug },
      { entity_type: entity.entity_type, slug: entity.slug },
    ]);
  }
  return buildEntityUrl(ownerSlug, [{ entity_type: entity.entity_type, slug: entity.slug }]);
}

interface RecordFact {
  key: string;
  label: string;
  value: unknown;
  schema: MetadataSchema;
  text: string;
}

type MetadataSchema = Record<string, unknown> | null | undefined;

/**
 * The fields of a stored object that its schema shows, with the schema's labels
 * and order. A schema that declares fields is the whole list, so an undeclared
 * or hidden key is never rendered; an object without one shows its own keys.
 */
function recordFacts(value: Record<string, unknown>, schema: MetadataSchema): RecordFact[] {
  const declared = Object.keys((schema?.properties as object | undefined) ?? {}).length > 0;
  const fields = declared
    ? (orderedSchemaFields(schema) ?? [])
    : Object.keys(value).map((key) => ({ key, label: sentenceCase(key), def: {} }));
  return fields
    .map(({ key, label, def }) => {
      const fieldSchema = def as Record<string, unknown>;
      return {
        key,
        label,
        value: value[key],
        schema: fieldSchema,
        text: factText(value[key], fieldSchema),
      };
    })
    .filter((fact) => fact.text.length > 0);
}

/** A stored value as a reader would write it; empty when there is nothing to show. */
function factText(value: unknown, schema: MetadataSchema): string {
  if (value == null) return '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) {
    const itemSchema = schema?.items as MetadataSchema;
    const nested = value.some((item) => item !== null && typeof item === 'object');
    return value
      .map((item) => factText(item, itemSchema))
      .filter(Boolean)
      .join(nested ? '; ' : ', ');
  }
  if (typeof value === 'object') {
    return recordFacts(value as Record<string, unknown>, schema)
      .map((fact) => `${fact.label}: ${fact.text}`)
      .join(', ');
  }
  if (schema?.format === 'date-time') return formatDate(String(value)) ?? '';
  return collapseWhitespace(String(value));
}

function isWebUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.includes(' ') || !URL.canParse(value)) return false;
  const { protocol } = new URL(value);
  return protocol === 'https:' || protocol === 'http:';
}

function renderFactValue(value: unknown, schema: MetadataSchema): string {
  if (isWebUrl(value)) {
    return `<a class="break-words underline hover:opacity-80" rel="nofollow noopener" href="${escapeAttribute(value)}">${escapeHtml(value)}</a>`;
  }
  if (Array.isArray(value) && value.some((item) => isWebUrl(item) || typeof item === 'object')) {
    const itemSchema = schema?.items as MetadataSchema;
    const items = value.filter((item) => factText(item, itemSchema));
    return `<ul class="m-0 grid list-none gap-1 p-0">${items
      .map((item) => `<li>${renderFactValue(item, itemSchema)}</li>`)
      .join('')}</ul>`;
  }
  return escapeHtml(factText(value, schema));
}

function renderFactList(facts: RecordFact[]): string {
  return `<dl class="grid gap-3">${facts
    .map(
      (fact) => `
        <div class="rounded-lg bg-card p-4">
          <dt class="text-xs uppercase tracking-wide text-muted-foreground">${escapeHtml(fact.label)}</dt>
          <dd class="mt-2 leading-relaxed text-foreground">${renderFactValue(fact.value, fact.schema)}</dd>
        </div>
      `
    )
    .join('')}</dl>`;
}

const PROSE_KEYS = ['description', 'summary', 'tagline', 'about', 'content'];

/**
 * The record's own prose, when a field it shows holds some. A record without
 * any stays readable but is not offered to search engines: its page is a name
 * and a link or two. {@link recordProseSql} is the same rule for the sitemap.
 */
function recordProse(facts: RecordFact[]): string | null {
  for (const key of PROSE_KEYS) {
    const prose = facts.find((fact) => fact.key === key && typeof fact.value === 'string');
    if (prose) return prose.text;
  }
  return null;
}

/** What `String.prototype.trim` strips, spelled out because `btrim` takes a list. */
const WHITESPACE =
  ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

/** SQL form of {@link recordProse}, given placeholders for PROSE_KEYS and WHITESPACE. */
function recordProseSql(entity: string, entityType: string, keys: string, blanks: string): string {
  const properties = `COALESCE(${entityType}.metadata_schema->'properties', '{}'::jsonb)`;
  return `EXISTS (
    SELECT 1 FROM unnest(${keys}::text[]) AS prose(key)
    WHERE jsonb_typeof(${entity}.metadata->prose.key) = 'string'
      AND btrim(${entity}.metadata->>prose.key, ${blanks}::text) <> ''
      AND (${properties} = '{}'::jsonb OR ${properties}->prose.key IS NOT NULL)
      AND ${properties}->prose.key->'x-hidden' IS DISTINCT FROM 'true'::jsonb
  )`;
}

/**
 * What a record page says about its subject: the record's own prose, else its
 * plain facts, else the title of its latest update.
 */
function describeRecord(
  identity: string,
  facts: RecordFact[],
  latestTitle: string | null | undefined
): string {
  const prose = recordProse(facts);
  if (prose) return prose;
  const plain = facts.filter((fact) =>
    [fact.value].flat().every((item) => typeof item !== 'object' && !isWebUrl(item))
  );
  if (plain.length > 0) {
    return `${identity} ${plain.map((fact) => `${fact.label}: ${fact.text}`).join(' · ')}`;
  }
  return latestTitle ? `${identity} Latest: ${collapseWhitespace(latestTitle)}` : identity;
}

function renderStatList(stats: Array<{ label: string; value: string }>): string {
  return `
    <dl class="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
      ${stats
        .map(
          (stat) => `
            <div class="rounded-lg bg-card p-4">
              <dt class="text-xs uppercase tracking-wide text-muted-foreground">${escapeHtml(stat.label)}</dt>
              <dd class="mt-1.5 text-lg font-bold text-foreground">${escapeHtml(stat.value)}</dd>
            </div>
          `
        )
        .join('')}
    </dl>
  `;
}

/**
 * Maps a canonical site path (`/{org}/...`) to the path that serves it on the
 * current host. On an org subdomain the owner segment is implied by the host,
 * so links drop it instead of taking a 301 per click.
 */
type LocalPath = (path: string) => string;

function renderLinkList(
  items: Array<{ href: string; title: string; meta?: string | null; body?: string | null }>,
  localPath: LocalPath
): string {
  if (items.length === 0) {
    return '<p class="text-muted-foreground">No public items yet.</p>';
  }

  return `
    <ul class="m-0 grid list-none gap-3 p-0">
      ${items
        .map(
          (item) => `
            <li class="m-0">
              <a class="block rounded-lg bg-card p-4 text-muted-foreground no-underline transition-colors hover:bg-accent/50 hover:text-foreground" href="${escapeAttribute(localPath(item.href))}">
                <strong class="block text-base font-semibold">${escapeHtml(item.title)}</strong>
                ${item.meta ? `<span class="mt-1.5 block text-sm text-muted-foreground">${escapeHtml(item.meta)}</span>` : ''}
                ${item.body ? `<span class="mt-2 block leading-relaxed text-muted-foreground">${escapeHtml(item.body)}</span>` : ''}
              </a>
            </li>
          `
        )
        .join('')}
    </ul>
  `;
}

function renderPublicShell(
  heading: string,
  eyebrow: string,
  description: string,
  sections: Array<{ title: string; html: string }>,
  breadcrumbs: Array<{ label: string; href?: string }>,
  localPath: LocalPath,
  includeAttribution = true
): string {
  const breadcrumbHtml =
    breadcrumbs.length > 0
      ? `<nav class="mb-5 flex flex-wrap gap-2 text-sm text-muted-foreground" aria-label="Breadcrumb">${breadcrumbs
          .map((crumb, index) =>
            crumb.href
              ? `<a class="text-foreground no-underline hover:underline" href="${escapeAttribute(localPath(crumb.href))}">${escapeHtml(crumb.label)}</a>${
                  index < breadcrumbs.length - 1
                    ? '<span class="text-muted-foreground/60">/</span>'
                    : ''
                }`
              : `<span aria-current="page">${escapeHtml(crumb.label)}</span>`
          )
          .join('')}</nav>`
      : '';

  return `
    <div class="mx-auto max-w-6xl px-4 pb-16 pt-8 text-foreground sm:px-5 sm:pb-20 sm:pt-12">
      ${breadcrumbHtml}
      <header class="mb-8">
        <p class="mb-3 text-xs font-bold uppercase tracking-wider text-foreground">${escapeHtml(eyebrow)}</p>
        <h1 class="font-display text-3xl font-semibold text-foreground">${escapeHtml(heading)}</h1>
        <p class="mt-3 max-w-2xl text-base leading-relaxed text-muted-foreground">${escapeHtml(description)}</p>
      </header>
      ${sections
        .map(
          (section) => `
            <section class="mt-8 border-t border-border pt-5">
              <h2 class="mb-4 text-lg font-semibold text-foreground">${escapeHtml(section.title)}</h2>
              ${section.html}
            </section>
          `
        )
        .join('')}${
          includeAttribution
            ? `
      <footer class="mt-12 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-5 text-xs text-muted-foreground" data-lobu-attribution="public-page">
        <span>Shared context built on <a class="text-foreground underline hover:opacity-80" href="https://lobu.ai/?utm_source=via_lobu&amp;utm_medium=public_page">Lobu</a></span>
        <a class="text-foreground underline hover:opacity-80" href="https://lobu.ai/mcp/?utm_source=via_lobu&amp;utm_medium=public_page">Connect your agent →</a>
      </footer>`
            : ''
        }
    </div>
  `;
}

function buildStructuredBreadcrumbs(
  origin: string,
  breadcrumbs: Array<{ label: string; href: string }>
): Record<string, unknown> {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: breadcrumbs.map((crumb, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: crumb.label,
      item: absoluteUrl(crumb.href, origin),
    })),
  };
}

/** An unlisted workspace stays readable by URL, but search engines are asked not to index it. */
function publicRobots(organization: PublicOrganization): string {
  return organization.listed ? 'index,follow,max-image-preview:large' : 'noindex,follow';
}

async function getPublicOrganizationBySlug(slug: string): Promise<PublicOrganization | null> {
  const sql = getDb();
  const rows = await sql.unsafe<PublicOrganization>(
    `
      SELECT
        o.id,
        o.slug,
        o.name,
        o.description,
        o.logo,
        ${listedPublicOrganizationSql('o', '$2')} AS listed
      FROM "organization" o
      WHERE o.slug = $1
        AND o.visibility = 'public'
      LIMIT 1
    `,
    [slug, listedPublicOrganizationsParam()]
  );
  return rows[0] ?? null;
}

async function getPublicEntityType(
  organizationId: string,
  slug: string
): Promise<PublicEntityTypeDefinition | null> {
  const sql = getDb();
  const rows = await sql.unsafe<PublicEntityTypeDefinition>(
    `
      SELECT
        et.id,
        et.slug,
        et.name,
        et.description,
        et.icon,
        et.color,
        et.metadata_schema
      FROM entity_types et
      WHERE et.organization_id = $1
        AND et.slug = $2
        AND et.deleted_at IS NULL
        -- $-prefixed types are per-tenant system internals.
        -- Returning null here 404s both the type listing page and every entity
        -- page beneath it, matching what the sitemap advertises.
        AND et.slug NOT LIKE '$%'
      LIMIT 1
    `,
    [organizationId, slug]
  );
  return rows[0] ?? null;
}

/**
 * The type and owning workspace of the record a path resolved to. A path can
 * reach another public workspace's record, so neither follows from the URL.
 */
async function getRecordType(
  organizationId: string,
  entity: NonNullable<ResolvePathResult['entity']>
): Promise<{ type: PublicEntityTypeDefinition | null; ownerId: string }> {
  // A derived record is a row of this workspace's own type, not a stored entity.
  if (entity.is_derived) {
    return {
      type: await getPublicEntityType(organizationId, entity.entity_type),
      ownerId: organizationId,
    };
  }
  const sql = getDb();
  const [row] = await sql<PublicEntityTypeDefinition & { owner_id: string }>`
    SELECT et.id, et.slug, et.name, et.description, et.icon, et.color, et.metadata_schema,
      e.organization_id AS owner_id
    FROM entities e
    JOIN entity_types et ON et.id = e.entity_type_id
    WHERE e.id = ${entity.id}
  `;
  return { type: row ?? null, ownerId: row?.owner_id ?? organizationId };
}

async function getPublicEntityTypeList(
  organizationId: string,
  env: Env,
  ctx: ToolContext,
  entityTypeSlug: string
): Promise<PublicEntityListResult> {
  const sql = getDb();

  const [result, entityTypeRow] = await Promise.all([
    listEntities(
      {
        entity_type: entityTypeSlug,
        limit: PUBLIC_LIST_LIMIT,
        offset: 0,
        sort_by: 'created_at',
        sort_order: 'desc',
      },
      env,
      ctx
    ),
    sql`SELECT metadata_schema FROM entity_types WHERE slug = ${entityTypeSlug} AND organization_id = ${organizationId} AND deleted_at IS NULL LIMIT 1`.then(
      (r) => r[0] ?? null
    ),
  ]);

  const schema = entityTypeRow?.metadata_schema as Record<string, unknown> | null;
  const relSpecs = (schema?.['x-table-relationships'] ?? []) as RelationshipColumnSpec[];
  const entityIds = result.entities.map((e) => e.id);
  const relMap =
    relSpecs.length > 0 && entityIds.length > 0
      ? await batchLoadRelationships(entityIds, relSpecs, ctx)
      : new Map();

  return {
    entities: result.entities.map((entity) => ({
      id: entity.id,
      entity_type: entity.entity_type,
      name: entity.name,
      slug: entity.slug,
      parent_id: entity.parent_id ?? null,
      parent_name: entity.parent_name ?? null,
      parent_slug: entity.parent_slug ?? null,
      parent_entity_type: entity.parent_entity_type ?? null,
      metadata: entity.metadata ?? {},
      created_at: new Date(entity.created_at).toISOString(),
      total_content: Number(entity.total_content) || 0,
      active_connections: Number(entity.active_connections) || 0,
      automations_count: Number(entity.automations_count) || 0,
      children_count: Number(entity.children_count) || 0,
      ...(relMap.size > 0 && relMap.has(entity.id) ? { relationships: relMap.get(entity.id) } : {}),
    })),
    metadata: {
      page_size: result.entities.length,
      has_more: result.hasMore,
      total_count: result.totalCount,
      limit: result.limit,
      offset: result.offset,
      sort_by: result.sortBy,
      sort_order: result.sortOrder,
    },
  };
}

function buildWorkspaceModel(
  organization: PublicOrganization,
  resolvedPath: ResolvePathResult,
  requestUrl: string,
  localPath: LocalPath
): PublicPageModel {
  const origin = getPublicOrigin(requestUrl);
  const canonicalPath = `/${organization.slug}`;
  const canonicalUrl = absoluteUrl(canonicalPath, origin);
  const bootstrap = resolvedPath.bootstrap;
  const totalContent = bootstrap?.total_content ?? 0;
  const counts = resolvedPath.counts;
  const description = truncateText(
    organization.description?.trim() ||
      `Public workspace for ${organization.name} with ${formatCountLabel(
        totalContent,
        'knowledge item'
      )}, ${formatCountLabel(counts.connections, 'connector')}, and ${formatCountLabel(
        counts.automations,
        'automation'
      )}.`,
    180
  );

  const sections = [
    {
      title: 'Workspace Summary',
      html: renderStatList([
        { label: 'Knowledge', value: formatCountLabel(totalContent, 'item') },
        {
          label: 'Connectors',
          value: formatCountLabel(counts.connections, 'connector'),
        },
        {
          label: 'Automations',
          value: formatCountLabel(counts.automations, 'active automation'),
        },
      ]),
    },
    {
      title: 'Entity Types',
      html: renderLinkList(
        (bootstrap?.entity_types ?? []).map((entityType) => ({
          href: `/${organization.slug}/${entityType.slug}`,
          title: entityType.name,
          meta: formatEntityCountLabel(entityType.entity_count),
          body: entityType.description ? snippet(entityType.description, 140) : null,
        })),
        localPath
      ),
    },
    {
      title: 'Recent Knowledge',
      html: renderLinkList(
        (bootstrap?.recent_content ?? []).map((item) => ({
          href: item.source_url || canonicalPath,
          title: item.title || item.entity_name || `Knowledge item #${item.id}`,
          meta: [item.platform, item.author_name, formatDate(item.occurred_at || item.created_at)]
            .filter(Boolean)
            .join(' • '),
          body: snippet(item.text_content, 180),
        })),
        localPath
      ),
    },
  ];

  return {
    status: 200,
    title: `${organization.name} | Lobu`,
    description,
    canonicalUrl,
    robots: publicRobots(organization),
    openGraphImage: organization.logo,
    structuredData: [
      {
        '@context': 'https://schema.org',
        '@type': 'Organization',
        name: organization.name,
        description,
        url: canonicalUrl,
        logo: organization.logo || undefined,
      },
      {
        '@context': 'https://schema.org',
        '@type': 'CollectionPage',
        name: `${organization.name} workspace`,
        description,
        url: canonicalUrl,
      },
    ],
    bodyHtml: renderPublicShell(
      organization.name,
      'Public Workspace',
      description,
      sections,
      [],
      localPath
    ),
    bootstrap: {
      path: canonicalPath,
      ownerSlug: organization.slug,
      kind: 'workspace',
      resolvedPath,
    },
    cacheControl: PUBLIC_HTML_CACHE_CONTROL,
  };
}

function buildEntityTypeModel(params: {
  organization: PublicOrganization;
  entityType: PublicEntityTypeDetails;
  entityList: PublicEntityListResult;
  ownerResolvedPath: ResolvePathResult;
  requestUrl: string;
  localPath: LocalPath;
}): PublicPageModel {
  const origin = getPublicOrigin(params.requestUrl);
  const canonicalPath = `/${params.organization.slug}/${params.entityType.slug}`;
  const canonicalUrl = absoluteUrl(canonicalPath, origin);
  const entityCount = params.entityType.entity_count;
  const countLabel = formatEntityCountLabel(entityCount);
  const description = truncateText(
    params.entityType.description?.trim() ||
      `${params.entityType.name} in ${params.organization.name}.${
        entityCount === undefined ? '' : ` ${countLabel} publicly visible in this workspace.`
      }`,
    180
  );

  const sections = [
    {
      title: 'Overview',
      html: renderStatList([
        { label: 'Entities', value: countLabel },
        {
          label: 'Shown',
          value: formatCountLabel(params.entityList.entities.length, 'entity'),
        },
      ]),
    },
    {
      title: `${params.entityType.name} Directory`,
      html: renderLinkList(
        params.entityList.entities.map((entity) => {
          const facts = recordFacts(entity.metadata ?? {}, params.entityType.metadata_schema);
          return {
            href: buildEntityUrlFromListItem(params.organization.slug, entity),
            title: entity.name,
            meta: [
              formatCountLabel(entity.total_content, 'knowledge item'),
              entity.parent_name ? `Parent: ${entity.parent_name}` : null,
            ]
              .filter(Boolean)
              .join(' • '),
            body: recordProse(facts) ?? facts.find((fact) => fact.key === 'domain')?.text,
          };
        }),
        params.localPath
      ),
    },
  ];

  return {
    status: 200,
    title: `${params.entityType.name} | ${params.organization.name} | Lobu`,
    description,
    canonicalUrl,
    robots: publicRobots(params.organization),
    openGraphImage: params.organization.logo,
    structuredData: [
      buildStructuredBreadcrumbs(origin, [
        { label: params.organization.name, href: `/${params.organization.slug}` },
        { label: params.entityType.name, href: canonicalPath },
      ]),
      {
        '@context': 'https://schema.org',
        '@type': 'CollectionPage',
        name: `${params.entityType.name} in ${params.organization.name}`,
        description,
        url: canonicalUrl,
      },
    ],
    bodyHtml: renderPublicShell(
      params.entityType.name,
      `Public ${sentenceCase(params.entityType.slug)} Listing`,
      description,
      sections,
      [
        { label: params.organization.name, href: `/${params.organization.slug}` },
        { label: params.entityType.name },
      ],
      params.localPath
    ),
    bootstrap: {
      path: canonicalPath,
      ownerSlug: params.organization.slug,
      kind: 'entity-type',
      ownerResolvedPath: params.ownerResolvedPath,
      entityTypeSlug: params.entityType.slug,
      entityType: params.entityType,
      entityList: params.entityList,
    },
    cacheControl: PUBLIC_HTML_CACHE_CONTROL,
  };
}

function buildEntityModel(
  organization: PublicOrganization,
  resolvedPath: ResolvePathResult,
  record: Awaited<ReturnType<typeof getRecordType>>,
  requestUrl: string,
  localPath: LocalPath
): PublicPageModel {
  if (!resolvedPath.entity) {
    throw new Error('Entity page requires a resolved entity');
  }

  const origin = getPublicOrigin(requestUrl);
  const canonicalPath = buildEntityUrl(
    organization.slug,
    resolvedPath.path.map((item) => ({ entity_type: item.entity_type, slug: item.slug }))
  );
  const canonicalUrl = absoluteUrl(canonicalPath, origin);
  const entity = resolvedPath.entity;
  const typeName = record.type?.name ?? sentenceCase(entity.entity_type);
  const facts = recordFacts(entity.metadata ?? {}, record.type?.metadata_schema);
  // Matches the sitemap: described records, under their own workspace only.
  const offered = recordProse(facts) !== null && record.ownerId === organization.id;
  const recentContent = resolvedPath.bootstrap?.recent_content ?? [];
  const description = truncateText(
    describeRecord(
      `${entity.name}, ${typeName} in ${organization.name}.`,
      facts,
      recentContent.find((item) => item.title)?.title
    ),
    180
  );

  const sections = [
    { title: 'Details', shown: facts.length > 0, html: renderFactList(facts) },
    {
      title: 'Child Entities',
      shown: resolvedPath.children.length > 0,
      html: renderLinkList(
        resolvedPath.children.map((child) => ({
          href: buildEntityUrl(organization.slug, [
            ...resolvedPath.path.map((segment) => ({
              entity_type: segment.entity_type,
              slug: segment.slug,
            })),
            { entity_type: child.entity_type, slug: child.slug },
          ]),
          title: child.name,
          meta: child.market ? child.market.toUpperCase() : null,
          body:
            child.content_count > 0
              ? formatCountLabel(child.content_count, 'knowledge item')
              : null,
        })),
        localPath
      ),
    },
    {
      title: 'Recent Knowledge',
      shown: recentContent.length > 0,
      html: renderLinkList(
        recentContent.map((item) => ({
          href: item.source_url || canonicalPath,
          title: item.title || `Knowledge item #${item.id}`,
          meta: [item.platform, item.author_name, formatDate(item.occurred_at || item.created_at)]
            .filter(Boolean)
            .join(' • '),
          body: snippet(item.text_content, 180),
        })),
        localPath
      ),
    },
  ].filter((section) => section.shown);

  return {
    status: 200,
    title: `${entity.name} | ${organization.name} | Lobu`,
    description,
    canonicalUrl,
    robots: offered ? publicRobots(organization) : 'noindex,follow',
    openGraphImage: organization.logo,
    structuredData: [
      buildStructuredBreadcrumbs(origin, [
        { label: organization.name, href: `/${organization.slug}` },
        ...resolvedPath.path.map((item, index) => ({
          label: item.name,
          href: buildEntityUrl(
            organization.slug,
            resolvedPath.path.slice(0, index + 1).map((segment) => ({
              entity_type: segment.entity_type,
              slug: segment.slug,
            }))
          ),
        })),
      ]),
      {
        '@context': 'https://schema.org',
        '@type': 'Thing',
        name: entity.name,
        description,
        url: canonicalUrl,
      },
    ],
    bodyHtml: renderPublicShell(
      entity.name,
      typeName,
      description,
      sections,
      [
        { label: organization.name, href: `/${organization.slug}` },
        ...resolvedPath.path.slice(0, -1).map((item, index) => ({
          label: item.name,
          href: buildEntityUrl(
            organization.slug,
            resolvedPath.path.slice(0, index + 1).map((segment) => ({
              entity_type: segment.entity_type,
              slug: segment.slug,
            }))
          ),
        })),
        { label: entity.name },
      ],
      localPath
    ),
    bootstrap: {
      path: canonicalPath,
      ownerSlug: organization.slug,
      kind: 'entity',
      resolvedPath,
    },
    cacheControl: PUBLIC_HTML_CACHE_CONTROL,
  };
}

interface PublicWorkspaceView {
  key: string;
  name: string;
  description: string;
  updated_at: string | null;
}

/**
 * A workspace view serves /<org>/<key>. The database keeps its key apart from
 * every live entity type slug, so the type lookup and this one never both hit.
 * Views carry no per-view visibility: a public workspace shows all of them.
 */
async function getPublicWorkspaceView(
  organizationId: string,
  key: string
): Promise<PublicWorkspaceView | null> {
  const sql = getDb();
  const rows = await sql.unsafe<PublicWorkspaceView>(
    `
      SELECT key, name, description, updated_at::text AS updated_at
      FROM views
      WHERE organization_id = $1
        AND key = $2
        AND attach @> '[{"workspace": true}]'::jsonb
      LIMIT 1
    `,
    [organizationId, key]
  );
  return rows[0] ?? null;
}

function buildWorkspaceViewModel(params: {
  organization: PublicOrganization;
  view: PublicWorkspaceView;
  ownerResolvedPath: ResolvePathResult;
  requestUrl: string;
  localPath: LocalPath;
}): PublicPageModel {
  const origin = getPublicOrigin(params.requestUrl);
  const canonicalPath = workspaceViewPath(params.organization.slug, params.view.key);
  const canonicalUrl = absoluteUrl(canonicalPath, origin);
  const description = truncateText(
    params.view.description.trim() || `${params.view.name} in ${params.organization.name}.`,
    180
  );
  return {
    status: 200,
    title: `${params.view.name} | ${params.organization.name} | Lobu`,
    description,
    canonicalUrl,
    robots: publicRobots(params.organization),
    openGraphImage: params.organization.logo,
    structuredData: [
      buildStructuredBreadcrumbs(origin, [
        { label: params.organization.name, href: `/${params.organization.slug}` },
        { label: params.view.name, href: canonicalPath },
      ]),
      {
        '@context': 'https://schema.org',
        '@type': 'WebPage',
        name: params.view.name,
        description,
        url: canonicalUrl,
      },
    ],
    bodyHtml: renderPublicShell(
      params.view.name,
      params.organization.name,
      description,
      [],
      [
        { label: params.organization.name, href: `/${params.organization.slug}` },
        { label: params.view.name },
      ],
      params.localPath
    ),
    bootstrap: {
      path: canonicalPath,
      ownerSlug: params.organization.slug,
      kind: 'workspace',
      ownerResolvedPath: params.ownerResolvedPath,
    },
    cacheControl: PUBLIC_HTML_CACHE_CONTROL,
  };
}

function buildNotFoundModel(
  organization: PublicOrganization,
  requestUrl: string,
  path: string,
  localPath: LocalPath
): PublicPageModel {
  const origin = getPublicOrigin(requestUrl);
  const canonicalUrl = absoluteUrl(path, origin);
  const description = `The public page at ${path} could not be found in ${organization.name}.`;

  return {
    status: 404,
    title: `Not Found | ${organization.name} | Lobu`,
    description,
    canonicalUrl,
    robots: 'noindex,nofollow',
    openGraphImage: organization.logo,
    structuredData: [],
    bodyHtml: renderPublicShell(
      'Page Not Found',
      '404',
      description,
      [
        {
          title: 'Next Step',
          html: `<p><a class="ow-link-card" href="${escapeAttribute(
            localPath(`/${organization.slug}`)
          )}">Return to ${escapeHtml(organization.name)}</a></p>`,
        },
      ],
      [],
      localPath,
      false
    ),
    bootstrap: {
      path,
      ownerSlug: organization.slug,
      kind: 'workspace',
    },
    cacheControl: 'public, max-age=60, stale-while-revalidate=300',
  };
}

// Per-page meta the base index.html ships sensible defaults for; we replace
// rather than append so a public page never ends up with two of each.
const OVERRIDDEN_META = [
  'description',
  'og:title',
  'og:description',
  'og:type',
  'og:url',
  'og:image',
  'twitter:card',
  'twitter:title',
  'twitter:description',
  'twitter:image',
];

function stripOverriddenHead(templateHtml: string): string {
  const metaPattern = new RegExp(
    `<meta\\s+(?:name|property)="(?:${OVERRIDDEN_META.join('|')})"[^>]*>\\s*`,
    'gi'
  );
  return templateHtml
    .replace(metaPattern, '')
    .replace(/<link\s+rel="canonical"[^>]*>\s*/gi, '');
}

function injectIntoTemplate(templateHtml: string, model: PublicPageModel): string {
  const ogImage = model.openGraphImage || `${new URL(model.canonicalUrl).origin}/lobu-og.png?v=c4cf0dfc`;
  const headTags = [
    `<meta name="description" content="${escapeAttribute(model.description)}" />`,
    `<meta name="robots" content="${escapeAttribute(model.robots)}" />`,
    `<link rel="canonical" href="${escapeAttribute(model.canonicalUrl)}" />`,
    `<meta property="og:title" content="${escapeAttribute(model.title)}" />`,
    `<meta property="og:description" content="${escapeAttribute(model.description)}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:url" content="${escapeAttribute(model.canonicalUrl)}" />`,
    `<meta property="og:image" content="${escapeAttribute(ogImage)}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${escapeAttribute(model.title)}" />`,
    `<meta name="twitter:description" content="${escapeAttribute(model.description)}" />`,
    `<meta name="twitter:image" content="${escapeAttribute(ogImage)}" />`,
    ...model.structuredData.map(
      (item) => `<script type="application/ld+json">${serializeForScript(item)}</script>`
    ),
  ]
    .filter(Boolean)
    .join('\n');

  const withTitle = stripOverriddenHead(templateHtml).replace(
    /<title>.*?<\/title>/is,
    `<title>${escapeHtml(model.title)}</title>`
  );
  const withHead = withTitle.includes('</head>')
    ? withTitle.replace('</head>', `${headTags}\n</head>`)
    : `${withTitle}${headTags}`;
  const withRoot = withHead.replace(
    /<div id="root"><\/div>/i,
    `<div id="ssr-hydrate-shell" data-public-ssr>${model.bodyHtml}</div><div id="root"></div>`
  );
  const bootstrapScript = `<script>window.__LOBU_PUBLIC_BOOTSTRAP__=${serializeForScript(
    model.bootstrap
  )};</script>`;

  return withRoot.includes('</body>')
    ? withRoot.replace('</body>', `${bootstrapScript}\n</body>`)
    : `${withRoot}${bootstrapScript}`;
}

function stripSubdomainPrefix(path: string, sub: string | null | undefined): string {
  if (!sub) return path;
  const prefix = `/${sub}`;
  if (path === prefix) return '/';
  if (path.startsWith(`${prefix}/`)) return path.slice(prefix.length);
  return path;
}

function applyBootstrapStrip<T extends PublicPageModel>(model: T, sub: string | null | undefined): T {
  if (!sub) return model;
  return {
    ...model,
    bootstrap: { ...model.bootstrap, path: stripSubdomainPrefix(model.bootstrap.path, sub) },
  };
}

/** Only an anonymous document request for a workspace root can opt into a landing view. */
export async function publicWorkspaceHomeRedirect(path: string, sub?: string | null): Promise<string | undefined> {
  const segments = path.split('/').filter(Boolean);
  const owner = sub ? (segments.length === 0 ? sub : undefined) : (segments.length === 1 ? segments[0] : undefined);
  if (!owner || owner.startsWith('@') || RESERVED_PATHS_SET.has(owner)) return;
  const href = await publicHomeHref(owner);
  return href && stripSubdomainPrefix(href, sub);
}

export async function buildPublicPageModel(
  path: string,
  env: Env,
  requestUrl: string,
  subdomainOrg?: string | null,
  /** The request's lifetime: a visitor who leaves stops the render's source reads. */
  signal?: AbortSignal
): Promise<PublicPageModel | null> {
  const rawPath = `/${path.replace(/^\/+|\/+$/g, '')}`;
  // Global routes on org subdomains belong to the SPA. Prefixing them first
  // would resolve /account/settings as an entity path and cache a public 404
  // for an otherwise valid app page.
  if (subdomainOrg && SUBDOMAIN_GLOBAL_ROUTES.has(rawPath.split('/')[1] ?? '')) return null;
  // On a subdomain host, synthesize the owner segment when the request path
  // doesn't already carry it, so downstream segment-based routing works
  // identically to the canonical-host (`app.lobu.ai/{org}/...`) form.
  const normalizedPath =
    subdomainOrg && rawPath !== `/${subdomainOrg}` && !rawPath.startsWith(`/${subdomainOrg}/`)
      ? `/${subdomainOrg}${rawPath === '/' ? '' : rawPath}`
      : rawPath;
  const segments = normalizedPath.split('/').filter(Boolean);
  if (segments.length === 0) return null;

  const ownerSlug = segments[0]!;
  if (ownerSlug.startsWith('@')) return null;
  if (RESERVED_PATHS_SET.has(ownerSlug)) return null;
  if (segments[1] && PUBLIC_APP_ROUTE_PREFIXES.has(segments[1])) return null;

  const organization = await getPublicOrganizationBySlug(ownerSlug);
  if (!organization) return null;

  const toolCtx = buildToolContext(requestUrl, organization.id, signal);
  // Canonical and structured-data URLs stay absolute on the public origin;
  // only the links rendered into the page follow the host.
  const localPath: LocalPath = (target) => stripSubdomainPrefix(target, subdomainOrg);

  try {
    if (segments.length === 1) {
      const resolvedPath = await resolvePublicPath(
        { path: normalizedPath, include_bootstrap: true },
        env,
        toolCtx
      );
      return applyBootstrapStrip(
        buildWorkspaceModel(organization, resolvedPath, requestUrl, localPath),
        subdomainOrg
      );
    }

    if (segments.length === 2) {
      const entityTypeDefinition = await getPublicEntityType(organization.id, segments[1]!);
      if (!entityTypeDefinition) {
        const view = await getPublicWorkspaceView(organization.id, segments[1]!);
        if (view) {
          const ownerResolvedPath = await resolvePublicPath(
            { path: `/${organization.slug}`, include_bootstrap: true },
            env,
            toolCtx
          );
          return applyBootstrapStrip(
            buildWorkspaceViewModel({ organization, view, ownerResolvedPath, requestUrl, localPath }),
            subdomainOrg
          );
        }
        return applyBootstrapStrip(
          buildNotFoundModel(organization, requestUrl, normalizedPath, localPath),
          subdomainOrg
        );
      }
      const [ownerResolvedPath, entityList] = await Promise.all([
        resolvePublicPath({ path: `/${organization.slug}`, include_bootstrap: true }, env, toolCtx),
        getPublicEntityTypeList(organization.id, env, toolCtx, entityTypeDefinition.slug),
      ]);
      const totalCount = entityList.metadata.total_count;
      const entityType: PublicEntityTypeDetails = {
        ...entityTypeDefinition,
        ...(totalCount !== undefined ? { entity_count: totalCount } : {}),
      };
      return applyBootstrapStrip(
        buildEntityTypeModel({
          organization,
          entityType,
          entityList,
          ownerResolvedPath,
          requestUrl,
          localPath,
        }),
        subdomainOrg
      );
    }

    // If any segment after the owner is a known app-route prefix (e.g. agents),
    // this is a deep SPA route — let the client handle it entirely.
    const entitySegments = segments.slice(1);
    for (let i = 0; i < entitySegments.length; i += 2) {
      if (PUBLIC_APP_ROUTE_PREFIXES.has(entitySegments[i]!)) {
        return null;
      }
      // Every even segment is an entity-type slug. A system type anywhere in
      // the path 404s the whole route — the two-segment type lookup alone
      // doesn't cover deep paths that contain a system entity type.
      if (isSystemEntityTypeSlug(entitySegments[i])) {
        return applyBootstrapStrip(
          buildNotFoundModel(organization, requestUrl, normalizedPath, localPath),
          subdomainOrg
        );
      }
    }

    if ((segments.length - 1) % 2 === 0) {
      const resolvedPath = await resolvePublicPath(
        { path: normalizedPath, include_bootstrap: true },
        env,
        toolCtx
      );
      if (!resolvedPath.entity) {
        throw new Error('Entity page requires a resolved entity');
      }
      // The resolver decodes segments the check above saw raw (`%24canvas`).
      if (resolvedPath.path.some((item) => isSystemEntityTypeSlug(item.entity_type))) {
        return applyBootstrapStrip(
          buildNotFoundModel(organization, requestUrl, normalizedPath, localPath),
          subdomainOrg
        );
      }
      const record = await getRecordType(organization.id, resolvedPath.entity);
      return applyBootstrapStrip(
        buildEntityModel(organization, resolvedPath, record, requestUrl, localPath),
        subdomainOrg
      );
    }

    return applyBootstrapStrip(
      buildNotFoundModel(organization, requestUrl, normalizedPath, localPath),
      subdomainOrg
    );
  } catch (error) {
    // A path the tools reject (unknown entity, invalid segment) is a real,
    // cacheable 404. Anything else — a database timeout, a rate limit, a bug —
    // says nothing about whether the page exists, so it must not be cached as
    // one.
    if (error instanceof ToolUserError && error.httpStatus < 500 && !error.retryable) {
      return applyBootstrapStrip(
        buildNotFoundModel(organization, requestUrl, normalizedPath, localPath),
        subdomainOrg
      );
    }
    throw error;
  }
}

/**
 * Workspace views used to live on the Data hub at `/<org>/data/-/views/<key>`
 * (`/data/-/views/<key>` on an org subdomain). Links to that form sit in chat
 * history and bookmarks, so it redirects to the view's own `/<org>/<key>` page.
 */
export function legacyWorkspaceViewRedirect(
  path: string,
  subdomainOrg: string | null | undefined
): string | null {
  const segments = path.split('/').filter(Boolean);
  const [owner, ...rest] = subdomainOrg ? [null, ...segments] : segments;
  if (owner && RESERVED_PATHS_SET.has(owner)) return null;
  if (rest.length !== 4) return null;
  const [hub, marker, views, key] = rest;
  if (hub !== 'data' || marker !== VIEW_PATH_MARKER || views !== 'views' || !key) return null;
  return owner ? workspaceViewPath(owner, key) : `/${key}`;
}

export function renderPublicPageTemplate(templateHtml: string, model: PublicPageModel): string {
  return injectIntoTemplate(templateHtml, model);
}

/**
 * Injects deployment config before the first script so it is available when
 * the SPA bundle starts. This is runtime data because Docker serves a prebuilt
 * frontend, and it is separate from the public-page-only bootstrap payload.
 */
export function injectRuntimeConfig(templateHtml: string): string {
  const zone = getConfiguredSubdomainZone();
  const script = `<script>window.__LOBU_RUNTIME_CONFIG__=${serializeForScript({
    subdomainZone: zone,
  })};</script>`;

  const firstScript = templateHtml.search(/<script\b/i);
  if (firstScript !== -1) {
    return `${templateHtml.slice(0, firstScript)}${script}\n${templateHtml.slice(firstScript)}`;
  }
  return /<\/head>/i.test(templateHtml)
    ? templateHtml.replace(/<\/head>/i, `${script}\n</head>`)
    : `${script}${templateHtml}`;
}

export async function buildSitemapEntries(origin: string): Promise<SitemapEntry[]> {
  const sql = getDb();
  // An unlisted public workspace is reachable by URL but never advertised.
  const listedParams = [listedPublicOrganizationsParam()];
  const listed = listedPublicOrganizationSql('o', '$1');
  const organizationRows = await sql.unsafe<{ slug: string; created_at: string | null }>(
    `
      SELECT
        o.slug,
        o."createdAt"::text AS created_at
      FROM "organization" o
      WHERE o.visibility = 'public'
        AND ${listed}
      ORDER BY o.slug ASC
    `,
    listedParams
  );

  const typeRows = await sql.unsafe<{
    organization_slug: string;
    entity_type_slug: string;
    updated_at: string | null;
  }>(
    `
      SELECT
        o.slug AS organization_slug,
        et.slug AS entity_type_slug,
        MAX(et.updated_at)::text AS updated_at
      FROM "organization" o
      JOIN entity_types et ON et.organization_id = o.id AND et.deleted_at IS NULL
      WHERE o.visibility = 'public'
        AND ${listed}
        AND et.slug NOT LIKE '$%'
      GROUP BY o.slug, et.slug
      ORDER BY o.slug ASC, et.slug ASC
    `,
    listedParams
  );

  const entityRows = await sql.unsafe<{
    organization_slug: string;
    path: string;
    described: boolean;
    updated_at: string | null;
  }>(
    `
      WITH RECURSIVE entity_paths AS (
        SELECT
          e.id,
          e.organization_id,
          et.slug AS entity_type,
          e.slug,
          e.parent_id,
          ${recordProseSql('e', 'et', '$2', '$3')} AS described,
          ('/' || o.slug || '/' || et.slug || '/' || e.slug) AS path,
          e.updated_at
        FROM entities e
        JOIN entity_types et ON et.id = e.entity_type_id AND et.deleted_at IS NULL
        JOIN "organization" o ON o.id = e.organization_id
        WHERE o.visibility = 'public'
          AND ${listed}
          AND e.deleted_at IS NULL
          AND e.parent_id IS NULL
          AND et.slug NOT LIKE '$%'

        UNION ALL

        SELECT
          child.id,
          child.organization_id,
          et_child.slug AS entity_type,
          child.slug,
          child.parent_id,
          ${recordProseSql('child', 'et_child', '$2', '$3')} AS described,
          (entity_paths.path || '/' || et_child.slug || '/' || child.slug) AS path,
          child.updated_at
        FROM entities child
        JOIN entity_types et_child
          ON et_child.id = child.entity_type_id AND et_child.deleted_at IS NULL
        JOIN entity_paths ON entity_paths.id = child.parent_id
        WHERE child.deleted_at IS NULL
          AND et_child.slug NOT LIKE '$%'
      )
      SELECT
        o.slug AS organization_slug,
        entity_paths.path,
        entity_paths.described,
        entity_paths.updated_at::text AS updated_at
      FROM entity_paths
      JOIN "organization" o ON o.id = entity_paths.organization_id
      ORDER BY entity_paths.path ASC
    `,
    [...listedParams, pgTextArray(PROSE_KEYS), WHITESPACE]
  );

  const viewRows = await sql.unsafe<{
    organization_slug: string;
    key: string;
    updated_at: string | null;
  }>(
    `
      SELECT o.slug AS organization_slug, v.key, v.updated_at::text AS updated_at
      FROM "organization" o
      JOIN views v ON v.organization_id = o.id
      WHERE o.visibility = 'public'
        AND ${listed}
        AND v.attach @> '[{"workspace": true}]'::jsonb
      ORDER BY o.slug ASC, v.key ASC
    `,
    listedParams
  );

  // `organization` has no update timestamp; its page changes when the types,
  // views and entities it lists do, so it is as fresh as the newest of those.
  const latestByOrganization = new Map<string, string>();
  for (const row of [...typeRows, ...viewRows, ...entityRows]) {
    const current = latestByOrganization.get(row.organization_slug);
    if (row.updated_at && (!current || new Date(row.updated_at) > new Date(current))) {
      latestByOrganization.set(row.organization_slug, row.updated_at);
    }
  }

  return [
    ...organizationRows.map((row) => ({
      loc: absoluteUrl(`/${row.slug}`, origin),
      lastmod: formatDate(latestByOrganization.get(row.slug) ?? row.created_at),
    })),
    ...typeRows.map((row) => ({
      loc: absoluteUrl(`/${row.organization_slug}/${row.entity_type_slug}`, origin),
      lastmod: formatDate(row.updated_at),
    })),
    ...viewRows.map((row) => ({
      loc: absoluteUrl(workspaceViewPath(row.organization_slug, row.key), origin),
      lastmod: formatDate(row.updated_at),
    })),
    ...entityRows.filter((row) => row.described).map((row) => ({
      loc: absoluteUrl(row.path, origin),
      lastmod: formatDate(row.updated_at),
    })),
  ];
}

export function buildRobotsTxt(origin: string): string {
  const lines = [
    'User-agent: *',
    'Allow: /',
    'Disallow: /api/',
    'Disallow: /auth/',
    'Disallow: /connect/',
    'Disallow: /mcp',
    'Disallow: /oauth/',
    '',
    `Sitemap: ${absoluteUrl('/sitemap.xml', origin)}`,
  ];
  return `${lines.join('\n')}\n`;
}

export function buildSitemapXml(entries: SitemapEntry[]): string {
  const items = entries
    .map(
      (entry) => `
  <url>
    <loc>${escapeHtml(entry.loc)}</loc>
    ${entry.lastmod ? `<lastmod>${escapeHtml(entry.lastmod)}</lastmod>` : ''}
  </url>`
    )
    .join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${items}
</urlset>
`;
}

export const PUBLIC_XML_CACHE = PUBLIC_XML_CACHE_CONTROL;
