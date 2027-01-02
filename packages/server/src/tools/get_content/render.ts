/**
 * Tool: read_knowledge — turning raw query rows into the canonical
 * ContentItem shape (client/parent-context resolution,
 * row mapping).
 */

import type { ContentItem } from '@lobu/connector-sdk';
import { parseJsonObject } from '@lobu/core';
import { compileConnectionRowVisibility } from '../../authz/connection-visibility';
import { eventAttachmentReader } from '../../authz/event-attachment-reader';
import { type EventReadScope, eventReadSql } from '../../authz/event-read-scope';
import { type DbClient, parsePgNumberArray, pgBigintArray, pgTextArray } from '../../db/client';
import {
  type ArtifactStore,
  eventArtifactBinding,
} from '../../gateway/files/artifact-store';
import { toNumberOrUndefined } from '../../utils/content-search/types';
import { resolveEntityRender } from '../../utils/default-entity-template';
import { getConfiguredEmbeddingModel, indexingStatusSql } from '../../utils/embeddings';
import { resolveEventKindData, resolveEventKindDefinition } from '../../utils/event-kind-validation';
import { buildResourcePermalink } from '../../utils/url-builder';
import { AUDIT_SEMANTIC_TYPE } from '../constants';
import type {
  ContentRow,
  IndexingStatus,
  IndexingStatusFields,
  ReadKnowledgeItem,
} from './types';
import { parseRecordArray, toNullableScore } from './types';

/**
 * True when `url` is this deployment's own download link for `artifactId`.
 * Path-suffix match, so it holds across the gateway's base-path mounts
 * (`/lobu/api/v1/files/...`) without depending on the configured origin.
 */
function isOwnArtifactUrl(url: string, artifactId: string): boolean {
  try {
    return new URL(url).pathname.endsWith(
      `/api/v1/files/${encodeURIComponent(artifactId)}`
    );
  } catch {
    return false;
  }
}

/**
 * Split files a caller took from another event into what the new row may keep,
 * which file it is, and the links they came with. A link is signed for the
 * reader it was given to, so it goes back to that caller and is never stored.
 */
export function detachArtifactLinks(attachments: unknown[]): { stored: unknown[]; links: Map<string, string> } {
  const links = new Map<string, string>();
  const stored = attachments.map((attachment) => {
    const { artifact_id: id, download_url: url } = attachment as { artifact_id?: unknown; download_url?: unknown };
    if (typeof id !== 'string' || typeof url !== 'string' || !isOwnArtifactUrl(url, id)) return attachment;
    links.set(id, url);
    return { ...(attachment as object), download_url: url.replace(/[?#].*$/, '') };
  });
  return { stored, links };
}

/**
 * Persisted attachment `download_url`s carry an expiring token, so a row read
 * back after the TTL hands out a dead link. Re-mint each one against the
 * event's own binding, for this caller: the download route checks that they
 * may still read the event.
 *
 * Deliberately no filesystem access: `buildDownloadUrl` only encrypts
 * `{artifactId, exp, binding, reader}` with the app key, and the download route
 * verifies the binding against stored metadata when the bytes are actually
 * requested. Verifying here instead would put an lstat + metadata read + JSON
 * parse on every attachment of every listing page — per-row I/O on a
 * user-facing read path, for an answer the download route has to recompute
 * anyway.
 */
export function refreshEventArtifactDownloadUrls(opts: {
  items: Pick<ContentItem, 'id' | 'attachments' | 'origin_id' | 'connection_id' | 'feed_id'>[];
  ctx: Parameters<typeof eventAttachmentReader>[0];
  publicGatewayUrl: string;
  artifactStore: Pick<ArtifactStore, 'buildDownloadUrl'>;
}): void {
  for (const item of opts.items) {
    if (!Array.isArray(item.attachments) || !item.origin_id) continue;
    const binding = eventArtifactBinding({
      organizationId: opts.ctx.organizationId,
      connectionId: item.connection_id,
      feedId: item.feed_id,
      originId: item.origin_id,
    });
    const reader = eventAttachmentReader(opts.ctx, Number(item.id));
    item.attachments = item.attachments.map((attachment) => {
      const artifactId = attachment.artifact_id;
      // Only re-sign a URL this gateway minted for this exact artifact.
      // `attachments` is free-form on the save_content path, so an agent can
      // put anything here; a connector-supplied external link must survive
      // untouched rather than be replaced by a Lobu URL.
      if (
        typeof artifactId !== 'string' ||
        typeof attachment.download_url !== 'string' ||
        !isOwnArtifactUrl(attachment.download_url, artifactId)
      ) {
        return attachment;
      }
      return {
        ...attachment,
        download_url: opts.artifactStore.buildDownloadUrl(
          opts.publicGatewayUrl,
          artifactId,
          undefined,
          binding,
          reader
        ),
      };
    });
  }
}

/**
 * Gated payload keys: the request itself and its size. `request_status` is
 * deliberately NOT here — it names a retention outcome
 * (`complete`/`too_large`/`unavailable`) rather than any part of the call, and
 * a list row must keep it so the UI can tell that a body exists to open. With
 * it stripped, the only affordance for reading a request was a hand-written
 * URL: nothing in the app could know which rows had one.
 */
const AUDIT_REQUEST_KEYS = ['request', 'request_bytes'] as const;

/**
 * A tool-invocation audit row retains the caller's VERBATIM request (see
 * `recordToolInvocationAudit`), which only its author may read. Content rows
 * arrive with those keys still on `payload_data`, so this strips them from
 * EVERY audit item first — list/search results never inline them, and any
 * caller other than the author leaves them stripped.
 * Explicit event-id reads put them back only on rows whose `created_by` clears
 * the gate. Authorship is the one thing the content row does not carry, so it
 * is the only thing re-read here; a failed re-read rejects rather than serving
 * a half-gated page.
 *
 * The strip index maps an id to a LIST of entries, not one. Exact reads normally
 * collapse an explicitly linked supersede lineage to one copy of each row, but
 * hydration is a security boundary and must restore every parsed copy if a
 * caller supplies duplicates. Keying one entry per id would restore only the
 * last copy and leave the rest stripped.
 */
export async function hydrateToolInvocationRequests(opts: {
  sql: DbClient;
  items: ContentItem[];
  userId: string | null;
  restoreRequests: boolean;
}): Promise<void> {
  const { sql, items, userId, restoreRequests } = opts;
  const stripped = new Map<
    number,
    Array<{ payload: Record<string, unknown>; fields: Record<string, unknown> }>
  >();

  for (const item of items) {
    if (item.semantic_type !== AUDIT_SEMANTIC_TYPE || item.origin_type !== 'tool_invocation')
      continue;
    const payload = item.payload_data as Record<string, unknown> | null | undefined;
    if (!payload) continue;
    const fields: Record<string, unknown> = {};
    for (const key of AUDIT_REQUEST_KEYS) {
      if (payload[key] === undefined) continue;
      fields[key] = payload[key];
      delete payload[key];
    }
    if (Object.keys(fields).length === 0) continue;
    const id = Number(item.id);
    const entries = stripped.get(id) ?? [];
    entries.push({ payload, fields });
    stripped.set(id, entries);
  }

  if (!restoreRequests || stripped.size === 0 || userId == null) return;

  const rows = await sql<{ id: number }>`
    SELECT id
    FROM events
    WHERE created_by = ${userId}
      AND id = ANY(${pgBigintArray([...stripped.keys()])}::bigint[])
      AND semantic_type = ${AUDIT_SEMANTIC_TYPE}
      AND origin_type = 'tool_invocation'
  `;

  for (const row of rows) {
    const entries = stripped.get(Number(row.id));
    if (!entries) continue;
    for (const entry of entries) Object.assign(entry.payload, entry.fields);
  }
}

function withoutTokenName(metadata: Record<string, unknown>): Record<string, unknown> {
  if (!('token_name' in metadata)) return metadata;
  const { token_name: _tokenName, ...rest } = metadata;
  return rest;
}

/**
 * A query whose `id` column lists the events a reader may read, with its bound
 * params from `$1`. Built by `buildScopedQuery`, so it is the reader's own event
 * predicate; needed when ids did not come from rows read under it (custom
 * Automation event SQL may project any id).
 */
export interface ReadableEventIds {
  sql: string;
  params: unknown[];
}

/**
 * Semantic-index readiness of events, keyed by id. It looks up only the given
 * ids, only in `organizationId` when one is in scope, and only ids `readable`
 * lists when it is given, so it reveals nothing the caller cannot read.
 */
export async function loadIndexingStatuses(
  sql: DbClient,
  eventIds: number[],
  organizationId: string | null,
  readable?: ReadableEventIds
): Promise<Map<number, IndexingStatus>> {
  const ids = [...new Set(eventIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (ids.length === 0) return new Map();
  const params: unknown[] = [...(readable?.params ?? []), pgBigintArray(ids)];
  const idsParam = `$${params.length}::bigint[]`;
  let from = 'public.events e';
  let where = `e.id = ANY(${idsParam})`;
  if (readable) {
    from = `(${readable.sql}) readable JOIN public.events e ON e.id = readable.id`;
    where = `readable.id = ANY(${idsParam})`;
  }
  if (organizationId !== null) {
    params.push(organizationId);
    where += ` AND e.organization_id = $${params.length}`;
  }
  const status = indexingStatusSql('e', getConfiguredEmbeddingModel(), { superseded: true });
  const rows = await sql.unsafe(
    `SELECT e.id, ${status} AS indexing_status FROM ${from} WHERE ${where}`,
    params as never[]
  );
  return new Map(rows.map((row) => [Number(row.id), row.indexing_status as IndexingStatus]));
}

/**
 * The status fields for one row. A row with no stored event in scope has
 * nothing the embed backfill would index.
 */
export function indexingStatusFields(
  statuses: ReadonlyMap<number, IndexingStatus>,
  eventId: number
): IndexingStatusFields {
  const status = statuses.get(eventId) ?? 'not_applicable';
  return { indexing_status: status, searchable: status === 'completed' };
}

/**
 * Map raw query rows to the canonical content item shape used across the app,
 * batch-resolving client_name, parent_context and indexing status first.
 */
export async function buildContentItems(opts: {
  sql: DbClient;
  rawContent: ContentRow[];
  /**
   * What the caller may read. A row's thread parent and root are other events,
   * so they are hydrated only when this scope admits them. NULL only for
   * actor-owned audit rows; never hydrate workspace references.
   */
  read: EventReadScope | null;
  ownerSlug: string | null;
  baseUrl: string | undefined;
  includePrivateAttribution: boolean;
  /** Status already checked by the same snapshot that selected every row. */
  indexingStatus?: IndexingStatus;
}): Promise<ReadKnowledgeItem[]> {
  const {
    sql,
    rawContent,
    read,
    ownerSlug,
    baseUrl,
    includePrivateAttribution,
    indexingStatus,
  } = opts;
  const organizationId = read?.scope.organizationId ?? null;

  // Score and text-search paths intentionally return slimmer rows than exact
  // reads. Hydrate the attribution contract in one bounded query so all three
  // paths render identically. The mapper below strips private identity fields
  // for anonymous reads.
  const idsNeedingAttribution = rawContent
    .filter(
      (f) =>
        !f.client_name ||
        (includePrivateAttribution && f.semantic_type === 'change' &&
          !f.author_name?.trim()) ||
        (includePrivateAttribution &&
          (!f.connection_name ||
            !f.agent_id ||
            !f.device_worker_id ||
            !f.client_id))
    )
    .map((f) => f.id);
  const pageOriginIds = new Set(rawContent.map((f) => f.origin_id));
  const contextOriginIds = [
    ...new Set(rawContent.flatMap((f) => [f.origin_parent_id, f.root_origin_id])),
  ].filter((id): id is string => !!id && !pageOriginIds.has(id));
  const contextParams: unknown[] = [pgTextArray(contextOriginIds)];
  const contextReadable = read ? eventReadSql(read, 'p', contextParams) : '';

  const [attributionRows, contextRows, indexingStatuses] = await Promise.all([
    read !== null && idsNeedingAttribution.length > 0
      ? sql`
        SELECT
          e.id,
          e.client_id,
          -- Every audited change names the person who made it. An Automation's
          -- own writes carry no created_by, so they stay authorless and render
          -- through automation_name instead.
          CASE WHEN e.semantic_type = 'change'
            THEN COALESCE(NULLIF(creator.username, ''), NULLIF(creator.name, '')) END AS author_name,
          oc.client_name,
          COALESCE(direct_connection.display_name, metadata_connection.display_name)
            AS connection_name,
          COALESCE(
            NULLIF(e.metadata->>'agent_id', ''),
            NULLIF(source_run.approved_input->>'agent_id', '')
          ) AS agent_id,
          ag.name AS agent_name,
          COALESCE(
            NULLIF(e.metadata->>'device_worker_id', ''),
            NULLIF(source_run.approved_input->>'device_worker_id', '')
          ) AS device_worker_id,
          dw.label AS device_label,
          dw.platform AS device_platform
        FROM events e
        LEFT JOIN oauth_clients oc ON oc.id = e.client_id
        LEFT JOIN "user" creator ON creator.id = e.created_by
        LEFT JOIN connections direct_connection
          ON direct_connection.id = e.connection_id
         AND direct_connection.organization_id = e.organization_id
        LEFT JOIN connections metadata_connection
          ON metadata_connection.id = CASE
            WHEN (e.metadata->>'source_connection_id') ~ '^[0-9]{1,18}$'
            THEN (e.metadata->>'source_connection_id')::bigint
          END
         AND metadata_connection.organization_id = e.organization_id
         -- save_memory callers choose this id, so it proves no access.
         ${sql.unsafe(compileConnectionRowVisibility(read.scope, 'metadata_connection'))}
        LEFT JOIN runs source_run
          ON source_run.id = e.run_id
         AND source_run.organization_id = e.organization_id
        LEFT JOIN agents ag
          ON ag.id = COALESCE(
            NULLIF(e.metadata->>'agent_id', ''),
            NULLIF(source_run.approved_input->>'agent_id', '')
          )
         AND ag.organization_id = e.organization_id
        LEFT JOIN device_workers dw
          ON dw.id::text = COALESCE(
            NULLIF(e.metadata->>'device_worker_id', ''),
            NULLIF(source_run.approved_input->>'device_worker_id', '')
          )
         AND dw.organization_id = e.organization_id
        WHERE e.organization_id = ${organizationId}
          AND e.id = ANY(${pgBigintArray(idsNeedingAttribution)}::bigint[])
      `
      : Promise.resolve([] as Array<Record<string, unknown>>),
    read !== null && contextOriginIds.length > 0
      ? sql.unsafe<Record<string, unknown>>(`
        SELECT DISTINCT ON (p.origin_id, p.connection_id)
          p.origin_id, p.connection_id, p.author_name, p.title, p.payload_text, p.occurred_at,
          to_jsonb(p.occurred_at) AS occurred_at_json, p.source_url, p.score
        FROM current_event_records p
        WHERE p.origin_id = ANY($1::text[])
          ${contextReadable}
        ORDER BY p.origin_id, p.connection_id, p.occurred_at DESC NULLS LAST, p.id DESC
      `, contextParams)
      : Promise.resolve([] as Array<Record<string, unknown>>),
    indexingStatus
      ? new Map(rawContent.map((f) => [Number(f.id), indexingStatus]))
      : loadIndexingStatuses(sql, rawContent.map((f) => Number(f.id)), organizationId),
  ]);

  const attributionMap = new Map<number, ContentRow>();
  for (const row of attributionRows) {
    attributionMap.set(Number(row.id), row as unknown as ContentRow);
  }

  // An origin id is unique only within its connection, so the row's own
  // connection wins; older replies kept the parent's id without its connection.
  const ownContext = (f: ContentRow, originId: string | null | undefined) =>
    contextRows.find(
      (row) => row.origin_id === originId && String(row.connection_id) === String(f.connection_id)
    );
  const rootContext = (f: ContentRow): ContentItem['root_context'] => {
    if (f.has_thread_root === undefined) return undefined;
    // The thread walk that finds a root follows one connection.
    const row = f.connection_id != null && f.has_thread_root ? ownContext(f, f.root_origin_id) : undefined;
    return row
      ? {
          author_name: row.author_name as string,
          title: row.title as string,
          occurred_at: row.occurred_at_json as string,
          source_url: row.source_url as string,
          score: toNullableScore(row.score),
        }
      : null;
  };
  const parentContext = (f: ContentRow): ContentItem['parent_context'] => {
    const row = ownContext(f, f.origin_parent_id)
      ?? contextRows.find((candidate) => candidate.origin_id === f.origin_parent_id);
    if (!row) return null;
    const text = String(row.payload_text ?? '');
    return {
      author_name: String(row.author_name ?? ''),
      title: row.title ? String(row.title) : null,
      text_content: text.length > 200 ? `${text.slice(0, 200)}…` : text,
      occurred_at: String(row.occurred_at ?? ''),
      source_url: String(row.source_url ?? ''),
      score: toNullableScore(row.score),
    };
  };

  // Map to the canonical content item shape used across the app.
  const contentItems: ReadKnowledgeItem[] = rawContent.map((f) => {
    const metadata = parseJsonObject(f.metadata);
    const classifications = parseJsonObject(f.classifications);
    const attribution = attributionMap.get(Number(f.id));
    const isPatInvocation =
      f.semantic_type === AUDIT_SEMANTIC_TYPE &&
      f.origin_type === 'tool_invocation' &&
      metadata.token_type === 'pat';

    return {
      id: f.id,
      entity_ids: parsePgNumberArray(f.entity_ids),
      platform: f.platform,
      origin_id: f.origin_id ?? '',
      semantic_type: f.semantic_type ?? 'content',
      origin_type: f.origin_type ?? null,
      payload_type: f.payload_type ?? 'text',
      payload_text: f.payload_text ?? '',
      payload_truncated: f.payload_truncated === true ? true : undefined,
      content_length:
        f.content_length == null ? undefined : Number(f.content_length),
      payload_data: parseJsonObject(f.payload_data),
      payload_template: f.payload_template ? parseJsonObject(f.payload_template) : null,
      attachments: parseRecordArray(f.attachments),
      attachments_truncated: f.attachments_truncated === true ? true : undefined,
      attachments_bytes:
        f.attachments_bytes == null ? undefined : Number(f.attachments_bytes),
      author_name: f.author_name?.trim() ? f.author_name :
        (includePrivateAttribution ? attribution?.author_name ?? null : null),
      client_id: includePrivateAttribution
        ? (f.client_id ?? attribution?.client_id ?? null)
        : null,
      client_name:
        f.client_name ??
        attribution?.client_name ??
        (isPatInvocation && includePrivateAttribution && typeof metadata.token_name === 'string'
          ? metadata.token_name
          : null),
      connection_id: f.connection_id == null ? null : Number(f.connection_id),
      connection_name: includePrivateAttribution
        ? (f.connection_name ?? attribution?.connection_name ?? null)
        : null,
      feed_id: f.feed_id == null ? null : Number(f.feed_id),
      feed_key: f.feed_key ?? null,
      feed_name: f.feed_name ?? null,
      automation_id: f.automation_id == null ? null : Number(f.automation_id),
      automation_name: f.automation_name ?? null,
      agent_id: includePrivateAttribution
        ? (f.agent_id ?? attribution?.agent_id ?? null)
        : null,
      agent_name: includePrivateAttribution
        ? (f.agent_name ?? attribution?.agent_name ?? null)
        : null,
      device_worker_id: includePrivateAttribution
        ? (f.device_worker_id ?? attribution?.device_worker_id ?? null)
        : null,
      device_label: includePrivateAttribution
        ? (f.device_label ?? attribution?.device_label ?? null)
        : null,
      device_platform: includePrivateAttribution
        ? (f.device_platform ?? attribution?.device_platform ?? null)
        : null,
      title: f.title,
      text_content: f.payload_text ?? '',
      rating: (metadata.rating as string) || null,
      source_url: f.source_url ?? null,
      score: toNullableScore(f.score),
      // A PAT's name is private attribution, like the client id above.
      metadata: isPatInvocation && !includePrivateAttribution ? withoutTokenName(metadata) : metadata,
      classifications,
      created_at: f.created_at,
      occurred_at: f.occurred_at || f.created_at,
      content_date: f.occurred_at || f.created_at,
      similarity: toNumberOrUndefined(f.similarity),
      text_rank: toNumberOrUndefined(f.text_rank),
      combined_score: toNumberOrUndefined(f.combined_score),
      score_breakdown: f.score_breakdown as ContentItem['score_breakdown'],
      origin_parent_id: f.origin_parent_id || null,
      root_origin_id: f.root_origin_id || f.origin_id || String(f.id),
      depth: f.depth ?? 0,
      interaction_type: f.interaction_type ?? undefined,
      interaction_status: f.interaction_status ?? undefined,
      interaction_input_schema: f.interaction_input_schema
        ? parseJsonObject(f.interaction_input_schema)
        : undefined,
      interaction_input: f.interaction_input ? parseJsonObject(f.interaction_input) : undefined,
      interaction_output: f.interaction_output
        ? parseJsonObject(f.interaction_output)
        : undefined,
      interaction_error: f.interaction_error ?? undefined,
      supersedes_event_id: f.supersedes_event_id == null ? null : Number(f.supersedes_event_id),
      // `superseded_by` is the denormalized forward edge (the newer row that
      // replaced this one). Its presence is exactly what makes a row the
      // tombstone/stale side of a supersede chain, so `is_superseded` lets a
      // caller reading the full chain (content_ids resolution) tell the live
      // head from the superseded history without re-deriving it.
      superseded_by: f.superseded_by == null ? null : Number(f.superseded_by),
      is_superseded: f.superseded_by != null,
      run_id: f.run_id == null ? null : Number(f.run_id),
      parent_context: parentContext(f),
      root_context: rootContext(f),
      permalink: buildResourcePermalink(ownerSlug, { kind: 'event', eventId: f.id }, baseUrl) ?? null,
      ...indexingStatusFields(indexingStatuses, Number(f.id)),
    };
  });

  // Event rendering resolution tail: a metadata-only event ('empty') with no
  // authored payload_template falls back to a default render synthesized from
  // its event kind — the kind's authored jsonTemplate, else a field card built
  // from the kind's metadataSchema (same generator as entity auto-default). An
  // event with real body content (text/markdown/media) or an explicit template
  // is left untouched. Resolution rides the cached event_kinds registry, so the
  // per-event lookups are cheap and bounded to the metadata-only minority. Structured
  // payloads bind their own data rather than unrelated routing metadata.
  await Promise.all(
    contentItems.map(async (item) => {
      if (organizationId === null || item.payload_template || item.payload_type !== 'empty') return;
      const isNotification = typeof item.metadata?.notification_type === 'string';
      const renderData = resolveEventKindData(item.payload_data, item.metadata);
      if (!isNotification && Object.keys(renderData).length === 0) return;
      const kind = await resolveEventKindDefinition(
        item.semantic_type,
        organizationId,
        item.entity_ids
      );
      if (!kind) return;
      const root = resolveEntityRender(kind.jsonTemplate, kind.metadataSchema);
      if (!root) return;
      item.payload_template = {
        root,
        ...(kind.interactions ? { interactions: kind.interactions } : {}),
      };
      item.payload_type = 'json_template';
      item.payload_data = renderData;
    })
  );

  return contentItems;
}
