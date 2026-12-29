/**
 * Google Drive Connector (V1 runtime)
 *
 * Syncs Drive file metadata — and, for text-shaped files, the text itself —
 * via the Drive API v3, and exposes a read action that returns one file's
 * content on demand.
 *
 * Two Drive-specific facts shape this connector:
 *
 * 1. **Google-native files have no bytes.** A Doc/Sheet/Slide is not stored as
 *    a file; `files.get?alt=media` fails on them with a 403. They must go
 *    through `files.export` with a target MIME type, and Google caps an export
 *    at 10 MB. Everything else (PDF, CSV, images, archives) downloads directly.
 *    `EXPORT_MIME_TYPES` is the whole of that branch.
 *
 * 2. **`changes.list` is the incremental axis, and its page token is durable.**
 *    Unlike Calendar's syncToken — handed back at the END of a traversal —
 *    Drive mints the token UP FRONT via `changes.getStartPageToken`. So a full
 *    sync must take the token BEFORE listing, or every file created during the
 *    traversal is missed forever. See `syncFeed`.
 */

import {
  downloadSizeError,
  fileDownloadOutput,
  inlineContentBudget,
  inlineMaxBytesSchema,
  inlineText,
  isTextualMimeType,
  type ActionContext,
  type ActionResult,
  ConnectorRuntime,
  createHttpClient,
  type EventEnvelope,
  type HttpClient,
  HttpStatusError,
  paginateByCursor,
  type FeedReadContext,
  type FeedReadResult,
  type RuntimeConnectorDefinition,
  type SyncContext,
  type SyncResult,
} from '@lobu/connector-sdk';
import { refusalResult } from './action-refusal';
import { compileGoogleActions, executeGoogleAction, oauthScopes } from './_google/actions';
import type { DiscoveryDocument } from './_google/discovery';
import driveDiscovery from './_google/discovery/drive_v3.json';
import { type GoogleErrorCode, requestGoogle } from './_google/errors';
import { GOOGLE_API_POLICIES } from './_google/policies';
import { sourceFileAttachment } from './source-file-attachment';

/**
 * Supported Drive API methods as actions, compiled from the pinned Discovery
 * document. `download_file` and `get_file` stay hand-written: the first picks
 * `files.export` or `alt=media` by MIME type, the second returns the feed's row
 * shape — work the raw methods leave to the caller.
 */
const DRIVE_POLICY = GOOGLE_API_POLICIES.drive_v3;
const DRIVE = compileGoogleActions(driveDiscovery as unknown as DiscoveryDocument, DRIVE_POLICY);

// ---------------------------------------------------------------------------
// Drive API types
// ---------------------------------------------------------------------------

interface DriveFile {
  id: string;
  name?: string;
  mimeType?: string;
  description?: string;
  webViewLink?: string;
  /** int64 as a decimal string — absent for Google-native files, which have no byte size. */
  size?: string;
  createdTime?: string;
  modifiedTime?: string;
  trashed?: boolean;
  owners?: Array<{ emailAddress?: string; displayName?: string }>;
  lastModifyingUser?: { emailAddress?: string; displayName?: string };
  parents?: string[];
}

interface DriveFileListResponse {
  files?: DriveFile[];
  nextPageToken?: string;
  incompleteSearch?: boolean;
}

interface DriveChange {
  fileId?: string;
  removed?: boolean;
  time?: string;
  file?: DriveFile;
}

interface DriveChangeListResponse {
  changes?: DriveChange[];
  nextPageToken?: string;
  newStartPageToken?: string;
}

interface DriveStartPageTokenResponse {
  startPageToken?: string;
}

// ---------------------------------------------------------------------------
// Checkpoint + config
// ---------------------------------------------------------------------------

interface DriveCheckpoint {
  /** `changes.list` page token. Its absence forces a full re-list. */
  page_token?: string;
  /**
   * Resumable-bootstrap state.
   *
   * A Drive larger than `max_results` cannot be listed in one run, and the
   * change token must NOT take over until the listing has actually finished:
   * `changes.list` only reports files that change, so anything never reached by
   * the traversal would never arrive at all. So the token minted at the start of
   * the bootstrap is parked in `pending_page_token` while `list_page_token`
   * walks the remaining pages; only when the walk exhausts is the parked token
   * promoted to `page_token` and the feed allowed to go incremental.
   */
  pending_page_token?: string;
  /** `files.list` cursor for the next bootstrap slice. Absent once complete. */
  list_page_token?: string;
}

interface DriveConfig extends Record<string, unknown> {
  query?: string;
  folder_id?: string;
  include_trashed?: boolean;
  include_content?: boolean;
  max_results?: number;
}

/**
 * Google-native MIME type -> the export format we ask for.
 *
 * Text targets on purpose: this connector's job is to make a file's CONTENT
 * searchable and countable, not to reproduce its formatting. A Sheet exports
 * to CSV because rows are the meaningful unit; a Doc to text/plain because
 * paragraphs are.
 *
 * Types deliberately absent (folder, shortcut, form, map, site) have no
 * useful text export — `exportMimeTypeFor` returns undefined and the sync
 * records metadata only.
 */
const EXPORT_MIME_TYPES: Record<string, string> = {
  'application/vnd.google-apps.document': 'text/plain',
  'application/vnd.google-apps.spreadsheet': 'text/csv',
  'application/vnd.google-apps.presentation': 'text/plain',
  'application/vnd.google-apps.script': 'application/vnd.google-apps.script+json',
};

/**
 * Cap on text inlined into `payload_text`.
 *
 * This is NOT the artifact limit — it is an embedding-cost limit. Every event's
 * payload is chunked and embedded, so a 10 MB CSV inlined here would produce
 * hundreds of vectors of almost no retrieval value. Files above the cap sync as
 * metadata and their content is fetched on demand through `download_file`.
 */
const MAX_INLINE_TEXT_BYTES = 256 * 1024;

/**
 * Refusals of a content read that end on their own or when the user signs in
 * again, with the HTTP status that says so. The run is classified by status,
 * and Google sends 403 for a quota, which would read as a sign-in failure.
 */
const REFUSED_FOR_NOW_STATUS: Partial<Record<GoogleErrorCode, number>> = {
  rate_limited: 429,
  quota_exhausted: 429,
  auth_expired: 401,
  server_error: 503,
};

/** Field mask for files.list / changes.list. Drive v3 returns almost nothing without it. */
const FILE_FIELDS =
  'id,name,mimeType,description,webViewLink,size,createdTime,modifiedTime,trashed,owners(emailAddress,displayName),lastModifyingUser(emailAddress,displayName),parents';

const DRIVE_FILE_COLUMNS = [
  { name: 'id', type: 'text' },
  { name: 'name', type: 'text' },
  { name: 'mime_type', type: 'text' },
  { name: 'size_bytes', type: 'number' },
  { name: 'owner', type: 'text' },
  { name: 'last_modified_by', type: 'text' },
  { name: 'created_at', type: 'text' },
  { name: 'modified_at', type: 'text' },
  { name: 'trashed', type: 'boolean' },
  { name: 'url', type: 'text' },
] as const;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Does this `changes.list` failure mean "the stored page token is unusable"
 * rather than "your credentials are wrong"?
 *
 * Drive answers a dead token with 404 NOT FOUND (Calendar uses 410 for the
 * same condition — see `google_calendar.ts`). 410 is accepted here too because
 * Drive documents it for a token that has aged out of the change log, and the
 * recovery is identical either way: drop the token and re-list once.
 *
 * Deliberately NOT matched: 401/403. Those are credential or scope problems,
 * and treating them as a stale token would turn a missing-scope install into an
 * unbounded full-resync loop.
 */
function isPageTokenRejection(status: number): boolean {
  return status === 404 || status === 410;
}

function exportMimeTypeFor(mimeType: string | undefined): string | undefined {
  if (!mimeType) return undefined;
  return EXPORT_MIME_TYPES[mimeType];
}

function isGoogleNative(mimeType: string | undefined): boolean {
  return Boolean(mimeType?.startsWith('application/vnd.google-apps.'));
}

/** Drive reports size as a decimal string, and omits it entirely for native files. */
function parseSize(size: string | undefined): number | undefined {
  if (typeof size !== 'string' || size.length === 0) return undefined;
  const parsed = Number.parseInt(size, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function personLabel(
  person: { emailAddress?: string; displayName?: string } | undefined
): string | undefined {
  return person?.displayName || person?.emailAddress || undefined;
}

/**
 * Drive models a folder as a file with a reserved MIME type, so an unfiltered
 * `files.list` returns the directory tree interleaved with the documents. A
 * folder carries no content and no `size`, so every one of them lands as a
 * name-only event: on a real Drive that measured 8,258 of 9,200 rows — 90%
 * noise that costs an embedding each, dilutes search, and stretches the
 * bootstrap over ten times as many runs as the documents alone need.
 *
 * Excluded at the QUERY, not after the fetch, so the pages Drive returns are
 * documents and the per-run cap counts things worth storing.
 */
const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';

/** Where the host kills a feed run, discarding its checkpoint with it. */
const HOST_RUN_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Wall-clock budget for one sync run, tested at page boundaries.
 *
 * A killed run persists NO checkpoint, so a traversal that overruns does not
 * merely stall: it throws away the work it just did, the next run repeats it
 * and overruns again — a bootstrap that can never finish. The item cap cannot
 * prevent that, because it cannot see what an item costs. Measured per item on
 * one real Drive: 0.61-0.86s when a content export is involved, 0.01-0.03s for
 * metadata only. A 30x spread means the same cap is either wasteful or fatal.
 *
 * The budget cannot stop a page already in flight, so the true worst case is
 * budget + one page. A page of `CONTENT_PAGE_SIZE` PDFs that each use the
 * reader's full 20s is 240s + 200s = 440s, leaving the rest as headroom for
 * the downloads and the client's 429/5xx backoff — which is unbounded in
 * principle and is why this keeps a wide margin rather than creeping toward
 * the limit.
 */
const SYNC_TIME_BUDGET_MS = HOST_RUN_TIMEOUT_MS * 0.4;

/**
 * Files per page when a file's text is fetched. A page commits whole, so it
 * bounds both the time above and the size of one commit: 100 texts of
 * `MAX_INLINE_TEXT_BYTES` would not fit the 16 MiB a commit may carry, and the
 * same page would fail on every run.
 */
const CONTENT_PAGE_SIZE = 10;

/**
 * Escapes a value for a single-quoted Drive query literal.
 *
 * Backslashes go FIRST: escaping quotes first would then double-escape the
 * backslashes it just introduced. Escaping quotes ALONE is not enough — a value
 * ending in a backslash would escape its own closing quote and run on into
 * query syntax (`js/incomplete-sanitization`).
 */
function escapeQueryLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Build the `q` for files.list.
 *
 * Always non-empty: the folder exclusion is unconditional. `trashed = false` is
 * applied on top unless the feed opts in, because a trashed file is still
 * returned by an unqualified query and would otherwise resurface on every full
 * sync as if it were live.
 */
function buildListQuery(config: DriveConfig): string {
  const clauses: string[] = [`mimeType != '${FOLDER_MIME_TYPE}'`];
  if (!config.include_trashed) clauses.push('trashed = false');
  if (typeof config.folder_id === 'string' && config.folder_id.trim()) {
    clauses.push(`'${escapeQueryLiteral(config.folder_id.trim())}' in parents`);
  }
  const raw = typeof config.query === 'string' ? config.query.trim() : '';
  if (raw) clauses.push(`(${raw})`);
  return clauses.join(' and ');
}

// ---------------------------------------------------------------------------
// Connector
// ---------------------------------------------------------------------------

const PDF_MIME_TYPE = 'application/pdf';

/** How a sync reads file contents; null for a metadata-only feed. */
type ContentReader = Pick<SyncContext, 'extractPdfText'> | null;

type DriveCommit = (events: EventEnvelope[], checkpoint: DriveCheckpoint) => Promise<void>;

/**
 * Checkpoint for a bootstrap with list pages still unread.
 *
 * `page_token` is deliberately absent: while it is missing the feed cannot go
 * incremental, which is exactly the property that keeps the unread files
 * reachable.
 */
function bootstrapCheckpoint(
  pendingPageToken: string,
  listPageToken: string
): DriveCheckpoint {
  return {
    pending_page_token: pendingPageToken,
    list_page_token: listPageToken,
  };
}

export default class GoogleDriveConnector extends ConnectorRuntime<
  Record<string, unknown>,
  DriveConfig
> {
  private readonly BASE_URL = 'https://www.googleapis.com/drive/v3';

  readonly definition: RuntimeConnectorDefinition<Record<string, unknown>, DriveConfig> = {
    key: 'google.drive',
    name: 'Google Drive',
    description:
      'Syncs Google Drive file metadata and text content, and reads a file on demand.',
    version: '1.1.0',
    faviconDomain: 'drive.google.com',
    authSchema: {
      methods: [
        {
          type: 'oauth',
          provider: 'google',
          ...oauthScopes(DRIVE_POLICY),
          loginScopes: ['openid', 'email', 'profile'],
          clientIdKey: 'GOOGLE_CLIENT_ID',
          clientSecretKey: 'GOOGLE_CLIENT_SECRET',
          tokenUrl: 'https://oauth2.googleapis.com/token',
          tokenEndpointAuthMethod: 'client_secret_post',
          loginProvisioning: {
            autoCreateConnection: true,
          },
        },
      ],
    },
    feeds: {
      files: {
        key: 'files',
        name: 'Files',
        requiredScopes: ['https://www.googleapis.com/auth/drive.readonly'],
        description:
          'Google Drive files can sync into memory and be read directly from Drive.',
        sync: (ctx) => this.syncFeed(ctx),
        read: (ctx) => this.readFeed(ctx),
        readWindowAxis: 'modified_at',
        configSchema: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description:
                'Optional Drive query in Google\'s `q` syntax, e.g. "mimeType = \'application/pdf\'". Combined with the feed\'s own filters using AND. Drive cannot apply a query to its change log, so a feed that sets one keeps re-listing instead of switching to incremental sync.',
            },
            folder_id: {
              type: 'string',
              description:
                'Restrict to files whose parent is this folder ID. Enforced on both the initial listing and every later change.',
            },
            include_trashed: {
              type: 'boolean',
              default: false,
              description: 'Include files in the trash.',
            },
            include_content: {
              type: 'boolean',
              default: true,
              description:
                'Fetch text content for text files, PDFs with a text layer and exportable Google Docs/Sheets/Slides. Disable for a metadata-only feed.',
            },
            max_results: {
              type: 'integer',
              minimum: 1,
              maximum: 2000,
              default: 500,
              description:
                'Files collected per run. Initial collection resumes across runs until the whole Drive is walked, so this bounds one run rather than the total.',
            },
          },
        },
        eventKinds: {
          drive_file: {
            description: 'A Google Drive file',
            metadataSchema: {
              type: 'object',
              properties: {
                mime_type: { type: 'string' },
                size_bytes: { type: 'number' },
                owner: { type: 'string' },
                last_modified_by: { type: 'string' },
                created_at: { type: 'string' },
                modified_at: { type: 'string' },
                trashed: { type: 'boolean' },
                content_included: { type: 'boolean' },
                content_truncated: { type: 'boolean' },
                content_error: { type: 'string' },
                change_type: { type: 'string' },
              },
            },
          },
        },
      },
    },
    actions: {
      ...DRIVE.actions,
      download_file: {
        key: 'download_file',
        kind: 'read',
        outputFiles: 'source-copy',
        name: 'Download File',
        description:
          'Download one Drive file. Google Docs/Sheets/Slides are exported (text/plain, CSV); everything else is downloaded as-is, binary included. The bytes are published as an attachment with a `download_url` a device can fetch, and small text files are ALSO returned inline as `content` so they can be read without a second call.',
        requiredScopes: ['https://www.googleapis.com/auth/drive.readonly'],
        inputSchema: {
          type: 'object',
          required: ['file_id'],
          properties: {
            file_id: {
              type: 'string',
              description: 'Drive file ID to download.',
            },
            inline_max_bytes: inlineMaxBytesSchema(),
          },
        },
      },
      get_file: {
        key: 'get_file',
        kind: 'read',
        name: 'Get File Metadata',
        description: 'Get one Drive file\'s metadata without fetching its content.',
        requiredScopes: ['https://www.googleapis.com/auth/drive.readonly'],
        inputSchema: {
          type: 'object',
          required: ['file_id'],
          properties: {
            file_id: { type: 'string', description: 'Drive file ID.' },
          },
        },
      },
    },
  };

  // -------------------------------------------------------------------------
  // read (live, non-persisting)
  // -------------------------------------------------------------------------

  private async readFeed(ctx: FeedReadContext<DriveConfig>): Promise<FeedReadResult> {
    const token = ctx.credentials?.accessToken;
    if (!token) {
      throw new Error('Google Drive requires Google OAuth credentials.');
    }

    const http = this.client(token);
    const config = (ctx.config ?? {}) as DriveConfig;

    if ((ctx.offset ?? 0) > 0) throw new Error('Drive source reads paginate with a cursor, not an offset.');
    if (ctx.sort && !(ctx.sort.column === 'modified_at' && ctx.sort.order === 'desc')) {
      throw new Error('Drive source reads support modified_at descending sort only.');
    }
    const query = [buildListQuery(config), ctx.query].filter(Boolean).map((q) => `(${q})`);
    if (ctx.window) query.push(`modifiedTime >= '${new Date(ctx.window.start).toISOString()}' AND modifiedTime < '${new Date(ctx.window.end).toISOString()}'`);
    const params = new URLSearchParams({
      // Nothing materialises configSchema defaults, so the fallback here is
      // what `max_results` actually defaults to and must match what the schema
      // advertises. 1000 is Drive's own pageSize ceiling.
      pageSize: String(Math.max(1, Math.min(ctx.limit ?? config.max_results ?? 500, 1000))),
      fields: `files(${FILE_FIELDS}),nextPageToken,incompleteSearch`,
      orderBy: 'modifiedTime desc',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      q: query.join(' AND '),
    });
    if (ctx.cursor) params.set('pageToken', ctx.cursor);

    const response = await http.request(`${this.BASE_URL}/files?${params.toString()}`);
    const data = (await response.json()) as DriveFileListResponse;
    if (data.incompleteSearch) throw new Error('Drive returned an incomplete search; the window was not processed.');
    if (ctx.window && (data.files ?? []).some((file) => !file.id || !Number.isFinite(Date.parse(file.modifiedTime ?? '')))) {
      throw new Error('Drive returned malformed file identity or modified timestamp.');
    }
    const rows = (data.files ?? []).map((file) => this.driveFileToRow(file));

    return {
      rows,
      columns: [...DRIVE_FILE_COLUMNS],
      ...(ctx.window ? { window: { ...ctx.window, axis: 'modified_at' } } : {}),
      nextCursor: data.nextPageToken,
      hasMore: Boolean(data.nextPageToken),
    };
  }

  // -------------------------------------------------------------------------
  // sync
  // -------------------------------------------------------------------------

  private async syncFeed(ctx: SyncContext): Promise<SyncResult> {
    const token = ctx.credentials?.accessToken;
    if (!token) {
      throw new Error('Google Drive requires Google OAuth credentials.');
    }

    const http = this.client(token);
    const config = (ctx.config ?? {}) as DriveConfig;
    const checkpoint = (ctx.checkpoint ?? {}) as DriveCheckpoint;
    const reader: ContentReader =
      config.include_content !== false ? { extractPdfText: ctx.extractPdfText } : null;

    // An unfinished bootstrap outranks everything: going incremental with pages
    // still unread would strand every file the traversal never reached.
    const commit = (events: EventEnvelope[], next: DriveCheckpoint) =>
      ctx.commit(events, next as Record<string, unknown>);

    if (checkpoint.list_page_token && checkpoint.pending_page_token) {
      return this.fullSync(http, config, reader, commit, {
        startToken: checkpoint.pending_page_token,
        listPageToken: checkpoint.list_page_token,
      });
    }

    if (checkpoint.page_token) {
      const result = await this.syncWithPageToken(http, checkpoint.page_token, config, reader, commit);
      if (result) return result;
      // Token rejected (see isPageTokenRejection). Fall through to ONE full
      // re-list, exactly as the Calendar connector does — never a retry loop.
    }

    return this.fullSync(http, config, reader, commit);
  }

  /**
   * Full re-list.
   *
   * The start page token is taken BEFORE listing, not after. Drive's change log
   * is a moving cursor: a token minted after the traversal would silently skip
   * every file created or edited while the traversal ran. Taking it first can
   * only cause the next incremental run to re-report a file we already have,
   * and a re-report supersedes on `origin_id` rather than duplicating.
   */
  private async fullSync(
    http: HttpClient,
    config: DriveConfig,
    reader: ContentReader,
    commit: DriveCommit,
    resume?: { startToken: string; listPageToken: string }
  ): Promise<SyncResult> {
    // A resumed bootstrap keeps the token minted when the traversal STARTED —
    // re-minting here would open a gap covering everything changed since.
    const startToken = resume?.startToken ?? (await this.fetchStartPageToken(http));

    const maxResults = Math.min(config.max_results ?? 500, 2000);
    const q = buildListQuery(config);
    let collected = 0;

    // 1000 is Drive's max pageSize, so 200 pages is 200k files — far past any
    // configurable max_results. Defensive bound against a self-referential
    // page token, matching the Calendar connector's MAX_PAGES.
    const MAX_PAGES = 200;

    // Where the traversal stopped, so the next run can pick it up. `undefined`
    // once the listing is exhausted — that is what completes the bootstrap.
    let nextListPageToken: string | undefined;
    let searchIncomplete = false;

    const pages = paginateByCursor<DriveFile, string>(
      async (cursor) => {
        const params = new URLSearchParams({
          // Drive's list cursor addresses PAGES, not offsets: stopping
          // mid-page and resuming at the next cursor drops the rest of that
          // page permanently, because the change feed only ever replays what
          // changes after the bootstrap. So the page is the unit for BOTH the
          // item cap and the time budget, and its size tracks what an item
          // costs — a content-fetching run does real work per file and must
          // re-check the clock often; a metadata-only run does not.
          pageSize: String(Math.min(reader ? CONTENT_PAGE_SIZE : 1000, Math.max(1, maxResults))),
          fields: `files(${FILE_FIELDS}),nextPageToken,incompleteSearch`,
          orderBy: 'modifiedTime desc',
          supportsAllDrives: 'true',
          includeItemsFromAllDrives: 'true',
          q,
        });
        if (cursor) params.set('pageToken', cursor);

        const response = await http.request(`${this.BASE_URL}/files?${params.toString()}`);
        const data = (await response.json()) as DriveFileListResponse;
        nextListPageToken = data.nextPageToken;
        // Google sets this when an `allDrives` search could not reach every
        // corpus — the listing is then NOT authoritative, and files missing
        // from it are indistinguishable from files that do not exist. We list
        // across all drives, so this is reachable; record it rather than let a
        // partial traversal look like a complete one.
        if (data.incompleteSearch) searchIncomplete = true;
        return { items: data.files ?? [], nextCursor: data.nextPageToken };
      },
      { maxPages: MAX_PAGES, initialCursor: resume?.listPageToken ?? null }
    );

    // A Drive `q` has no equivalent on `changes.list` and cannot be re-evaluated
    // client-side against a change record, so the only way to keep honouring it
    // is to keep listing. Withholding the token re-lists next run; promoting it
    // would silently widen the feed to every changed file in the Drive.
    const hasCustomQuery = typeof config.query === 'string' && config.query.trim() !== '';

    const deadline = this.now() + SYNC_TIME_BUDGET_MS;
    for await (const items of pages) {
      const events: EventEnvelope[] = [];
      for (const file of items) {
        events.push(await this.driveFileToEnvelope(http, file, reader, 'upserted'));
      }
      collected += events.length;
      // Only Drive withholding a nextPageToken proves the traversal exhausted,
      // so that — not the reason a run stops — is what may promote the change
      // token. Until then each page commits with the bootstrap parked on the
      // next unread page: a page is consumed whole or not at all, so the list
      // token always addresses the first file not yet stored.
      if (!nextListPageToken) {
        await commit(events, hasCustomQuery ? {} : { page_token: startToken });
        return {
          status: 'complete',
          metadata: {
            items_found: collected,
            bootstrap_complete: true,
            ...(searchIncomplete ? { search_incomplete: true } : {}),
          },
        };
      }
      await commit(events, bootstrapCheckpoint(startToken, nextListPageToken));
      if (collected >= maxResults || this.now() >= deadline) break;
    }

    // Unread pages remain, and WHY this run stopped is irrelevant: the item
    // cap, the clock, and the paginator's own MAX_PAGES ceiling all leave files
    // the change feed will never replay. The bootstrap resumes next run.
    return {
      status: 'more',
      metadata: {
        items_found: collected,
        bootstrap_complete: false,
        ...(searchIncomplete ? { search_incomplete: true } : {}),
      },
    };
  }

  /**
   * Incremental pass over `changes.list`.
   *
   * Returns null when the stored token was rejected, so the caller can fall
   * through to one full re-list.
   */
  private async syncWithPageToken(
    http: HttpClient,
    pageToken: string,
    config: DriveConfig,
    reader: ContentReader,
    commit: DriveCommit
  ): Promise<SyncResult | null> {
    const includeTrashed = Boolean(config.include_trashed);
    const folderId =
      typeof config.folder_id === 'string' && config.folder_id.trim()
        ? config.folder_id.trim()
        : undefined;
    const maxResults = Math.min(config.max_results ?? 500, 2000);
    let collected = 0;
    let nextPageToken: string | undefined;
    // The cursor for the page AFTER the one just consumed. A run that stops
    // early persists this instead of dropping back to a full re-list — a
    // `changes.list` page token is a resumable position in the change stream,
    // so the next run continues from exactly where this one stopped.
    let resumeCursor: string | undefined;
    let rejected = false;

    const MAX_PAGES = 200;

    const pages = paginateByCursor<DriveChange, string>(
      async (cursor) => {
        const params = new URLSearchParams({
          pageToken: cursor ?? pageToken,
          // Aligned to the cap so a bounded run does not overshoot by most of
          // a 1000-change page, and capped tighter when each change carries a
          // content fetch so the time budget is re-checked often enough.
          pageSize: String(
            Math.min(reader ? CONTENT_PAGE_SIZE : 1000, Math.max(reader ? 1 : 100, maxResults))
          ),
          fields: `changes(fileId,removed,time,file(${FILE_FIELDS})),nextPageToken,newStartPageToken`,
          supportsAllDrives: 'true',
          includeItemsFromAllDrives: 'true',
        });

        let response: Response;
        try {
          response = await http.request(`${this.BASE_URL}/changes?${params.toString()}`);
        } catch (error) {
          if (error instanceof HttpStatusError && isPageTokenRejection(error.status)) {
            rejected = true;
            return { items: [], nextCursor: undefined };
          }
          throw error;
        }

        const data = (await response.json()) as DriveChangeListResponse;
        // Drive returns newStartPageToken only on the final page. Capture it
        // whenever present so the trailing value is the one we persist.
        if (data.newStartPageToken) nextPageToken = data.newStartPageToken;
        resumeCursor = data.nextPageToken;
        return { items: data.changes ?? [], nextCursor: data.nextPageToken };
      },
      { maxPages: MAX_PAGES }
    );

    // Bounded at PAGE boundaries, never mid-page: `resumeCursor` addresses the
    // start of the next page, so stopping part-way through one would skip the
    // changes still in it.
    const deadline = this.now() + SYNC_TIME_BUDGET_MS;
    for await (const items of pages) {
      if (rejected) return null;
      const events: EventEnvelope[] = [];
      for (const change of items) {
        const envelope = await this.changeToEnvelope(
          http,
          change,
          reader,
          includeTrashed,
          folderId
        );
        if (envelope) events.push(envelope);
      }
      collected += events.length;
      if (!resumeCursor) {
        // The stream is caught up: the page that carried `newStartPageToken`
        // commits it. Rebuilt rather than spread over the
        // previous checkpoint so a run that recovered from a rejected token
        // cannot leave that token behind; without a new token the key is
        // absent and the next run correctly re-lists.
        await commit(events, nextPageToken ? { page_token: nextPageToken } : {});
        return {
          status: 'complete',
          metadata: { items_found: collected, bootstrap_complete: true },
        };
      }
      // Mid-stream: commit with the cursor of the next page, a resumable
      // position in the change stream.
      await commit(events, { page_token: resumeCursor });
      if (collected >= maxResults || this.now() >= deadline) break;
    }
    if (rejected) return null;

    // Stopped on the cap or the clock, or the paginator ran out of pages
    // (MAX_PAGES) with the stream still open. The committed cursor resumes it.
    return {
      status: 'more',
      metadata: { items_found: collected, bootstrap_complete: true, changes_pending: true },
    };
  }

  private async fetchStartPageToken(http: HttpClient): Promise<string> {
    const params = new URLSearchParams({ supportsAllDrives: 'true' });
    const response = await http.request(
      `${this.BASE_URL}/changes/startPageToken?${params.toString()}`
    );
    const data = (await response.json()) as DriveStartPageTokenResponse;
    // Failing here is the honest outcome: without a token the traversal cannot
    // hand off to the change stream, and reporting it as a finished bootstrap
    // would hide a broken feed behind a permanent full re-list.
    if (!data.startPageToken) {
      throw new Error('Drive changes.getStartPageToken returned no startPageToken.');
    }
    return data.startPageToken;
  }

  // -------------------------------------------------------------------------
  // execute
  // -------------------------------------------------------------------------

  async execute(ctx: ActionContext): Promise<ActionResult> {
    try {
      const token = ctx.credentials?.accessToken;
      if (!token) {
        return {
          success: false,
          error: 'Google Drive actions require Google OAuth credentials.',
          error_code: 'AUTH_MISSING',
        };
      }

      const http = this.client(token);

      switch (ctx.actionKey) {
        case 'download_file':
          return await this.downloadFile(http, ctx.input);
        case 'get_file':
          return await this.getFile(http, ctx.input);
        default:
          return await executeGoogleAction(DRIVE, ctx, http);
      }
    } catch (error) {
      return refusalResult(error);
    }
  }

  private async getFile(
    http: HttpClient,
    input: Record<string, unknown>
  ): Promise<ActionResult> {
    const fileId = input.file_id as string;
    if (!fileId) return { success: false, error: 'file_id is required.', error_code: 'VALIDATION' };

    const file = await this.fetchFileMetadata(http, fileId);
    if (!file) {
      return { success: false, error: `Drive file not found: ${fileId}`, error_code: 'NOT_FOUND' };
    }
    return { success: true, output: this.driveFileToRow(file) };
  }

  /**
   * Download a file's bytes and publish them as an attachment.
   *
   * The bytes always go out as an attachment, so the gateway stores them and
   * hands back a `download_url` — that is the path a device or sandbox uses,
   * and it is why binary is no longer refused here. Inline `content` is an
   * extra for the small-text case only: a caller that just wants to read a
   * config file should not have to make a second request for it.
   *
   * Nothing here enforces the gateway's attachment size cap. The gateway owns
   * that limit and reports what it refused in `attachments_rejected`;
   * duplicating the number on this side of the boundary would just let the two
   * drift apart.
   */
  private async downloadFile(
    http: HttpClient,
    input: Record<string, unknown>
  ): Promise<ActionResult> {
    const fileId = input.file_id as string;
    if (!fileId) return { success: false, error: 'file_id is required.', error_code: 'VALIDATION' };

    const inlineMaxBytes = inlineContentBudget(input.inline_max_bytes);

    const file = await this.fetchFileMetadata(http, fileId);
    if (!file) {
      return { success: false, error: `Drive file not found: ${fileId}`, error_code: 'NOT_FOUND' };
    }

    const fetched = await this.fetchFileBytes(http, file);
    if (!fetched.ok) {
      return { success: false, error: fetched.error, error_code: 'ACTION_FAILED' };
    }

    const filename = file.name ?? file.id;

    return {
      success: true,
      output: {
        file_id: file.id,
        name: filename,
        mime_type: file.mimeType ?? '',
        exported_as: fetched.exportedAs,
        ...fileDownloadOutput({
          bytes: fetched.bytes,
          filename,
          mimeType: fetched.contentType,
          inlineMaxBytes,
          // Always decide textuality from Drive's DECLARED `file.mimeType`,
          // never from `fetched.contentType`: the latter is the alt=media
          // response header, which Drive routinely serves as
          // `application/octet-stream` even for a text file. Letting the
          // default rule read `contentType` would silently stop inlining those.
          // An Apps Script exports as `...script+json`, which no generic
          // media-type rule reads as text; the other exports already land on a
          // `text/*` type and need no override.
          textual:
            fetched.exportedAs !== undefined || isTextualMimeType(file.mimeType),
        }),
      },
    };
  }

  // -------------------------------------------------------------------------
  // Content fetching
  // -------------------------------------------------------------------------

  /**
   * Decide how a file's content is retrieved: `files.export` for a Google-native
   * doc, `alt=media` for everything else.
   *
   * Shared by the bytes and text paths so the two can never disagree about
   * which URL a given file needs, or about which items have no content at all.
   */
  private contentRequest(
    file: DriveFile
  ): { ok: true; url: string; exportMime?: string } | { ok: false; error: string } {
    const exportMime = exportMimeTypeFor(file.mimeType);

    if (isGoogleNative(file.mimeType) && !exportMime) {
      return {
        ok: false,
        error: `Google Drive item of type ${file.mimeType} has no text export (folders, shortcuts and forms carry no content).`,
      };
    }

    return {
      ok: true,
      url: exportMime
        ? `${this.BASE_URL}/files/${encodeURIComponent(file.id)}/export?mimeType=${encodeURIComponent(exportMime)}`
        : `${this.BASE_URL}/files/${encodeURIComponent(file.id)}?alt=media&supportsAllDrives=true`,
      ...(exportMime ? { exportMime } : {}),
    };
  }

  /**
   * Fetch a file's raw bytes, binary included.
   *
   * Unlike `fetchTextContent` this never decodes, so a PDF or an image survives
   * intact on its way to the artifact store. Google-native docs still go through
   * `files.export`, because their "raw" bytes are not a document.
   */
  private async fetchFileBytes(
    http: HttpClient,
    file: DriveFile
  ): Promise<
    | { ok: true; bytes: Buffer; contentType: string; exportedAs?: string }
    | { ok: false; error: string }
  > {
    const request = this.contentRequest(file);
    if (!request.ok) return request;

    // Refuse before fetching, so a 2 GB file costs nothing. The shared ceiling
    // (MAX_CONNECTOR_DOWNLOAD_BYTES, rationale there) happens to coincide with
    // Google's own hard cap on `files.export` — requesting more returns a 403 —
    // so both content paths refuse at the size Drive refuses at anyway.
    const declaredTooBig = downloadSizeError(parseSize(file.size), file.name ?? file.id);
    if (declaredTooBig) return { ok: false, error: declaredTooBig };

    const response = await http.request(request.url);
    const bytes = Buffer.from(await response.arrayBuffer());
    // Drive omits `size` for native docs, so the export path only learns the
    // real size here. Same refusal, after the fact.
    const receivedTooBig = downloadSizeError(bytes.length, file.name ?? file.id);
    if (receivedTooBig) return { ok: false, error: receivedTooBig };
    if (bytes.length === 0) {
      return { ok: false, error: `Drive file ${file.name ?? file.id} is empty.` };
    }

    return {
      ok: true,
      bytes,
      contentType:
        request.exportMime ??
        response.headers.get('content-type')?.split(';')[0]?.trim() ??
        file.mimeType ??
        'application/octet-stream',
      ...(request.exportMime ? { exportedAs: request.exportMime } : {}),
    };
  }

  private async requestContent(
    http: HttpClient,
    request: { url: string; exportMime?: string }
  ): Promise<{ ok: true; response: Response } | { ok: false; error: string }> {
    const { response, error } = await requestGoogle(http, request.url);
    if (!error) return { ok: true, response };
    const operation = request.exportMime ? 'files.export' : 'files.get';
    // Drive refused for now, not for good. Fail the run, which leaves this
    // page uncommitted for the next one: an envelope without the text would
    // replace the stored text, and nothing would ever fetch it again.
    const status = REFUSED_FOR_NOW_STATUS[error.code];
    if (status !== undefined) {
      throw new HttpStatusError({
        prefix: `Drive ${operation}`,
        method: 'GET',
        url: request.url,
        status,
        statusText: error.code,
        bodyText: `${error.code}: ${error.message}`,
      });
    }
    return {
      ok: false,
      error: `Drive ${operation} error (${error.status} ${error.code}): ${error.message}`,
    };
  }

  /** A PDF's text, or why it has none. */
  private async fetchPdfText(
    http: HttpClient,
    file: DriveFile,
    extractPdfText: NonNullable<SyncContext['extractPdfText']>
  ): Promise<{ ok: true; text: string; truncated: boolean } | { ok: false; error: string }> {
    const name = file.name ?? file.id;
    // Refuse before fetching, so a 2 GB file costs nothing.
    const declaredTooBig = downloadSizeError(parseSize(file.size), name);
    if (declaredTooBig) return { ok: false, error: declaredTooBig };
    const request = this.contentRequest(file);
    if (!request.ok) return request;
    const content = await this.requestContent(http, request);
    if (!content.ok) return content;
    const data = new Uint8Array(await content.response.arrayBuffer());

    let pdf: Awaited<ReturnType<typeof extractPdfText>>;
    try {
      pdf = await extractPdfText(data, { maxBytes: MAX_INLINE_TEXT_BYTES });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `The text of ${name} could not be read: ${reason}.` };
    }
    const truncated = pdf.pagesRead < pdf.pages;
    if (!pdf.text) {
      return {
        ok: false,
        error: truncated
          ? `The text of ${name} is over the ${MAX_INLINE_TEXT_BYTES}-byte limit.`
          : `${name} has no text layer, so it is probably a scan and its text cannot be read.`,
      };
    }
    return { ok: true, text: pdf.text, truncated };
  }

  /**
   * Fetch a file's text, choosing export vs. direct download by MIME type.
   *
   * Binary files are refused rather than decoded: running an image through
   * `response.text()` yields replacement characters that look like content to
   * a model and would be indistinguishable from a genuinely empty file. This
   * path feeds the FEED, where the text is embedded; `download_file` uses
   * `fetchFileBytes` and has no such restriction.
   */
  private async fetchTextContent(
    http: HttpClient,
    file: DriveFile,
    maxBytes: number
  ): Promise<
    | {
        ok: true;
        text: string;
        truncated: boolean;
        byteCount: number;
        exportedAs?: string;
      }
    | { ok: false; error: string }
  > {
    const request = this.contentRequest(file);
    if (!request.ok) return request;
    const exportMime = request.exportMime;

    if (!exportMime && !isTextualMimeType(file.mimeType)) {
      return {
        ok: false,
        error: `File ${file.name ?? file.id} is binary (${file.mimeType ?? 'unknown type'}); its bytes are not text and were not decoded. Use download_file to fetch it.`,
      };
    }

    const content = await this.requestContent(http, request);
    if (!content.ok) return content;

    const raw = await content.response.text();
    const { content: text, truncated } = inlineText(raw, maxBytes);

    return {
      ok: true,
      text,
      truncated,
      byteCount: Buffer.byteLength(raw, 'utf8'),
      ...(exportMime ? { exportedAs: exportMime } : {}),
    };
  }

  private async fetchFileMetadata(
    http: HttpClient,
    fileId: string
  ): Promise<DriveFile | null> {
    const params = new URLSearchParams({
      fields: FILE_FIELDS,
      supportsAllDrives: 'true',
    });
    try {
      return await http.json<DriveFile>(
        `${this.BASE_URL}/files/${encodeURIComponent(fileId)}?${params.toString()}`
      );
    } catch (error) {
      if (error instanceof HttpStatusError && error.status === 404) return null;
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Envelope construction
  // -------------------------------------------------------------------------

  private async changeToEnvelope(
    http: HttpClient,
    change: DriveChange,
    reader: ContentReader,
    includeTrashed: boolean,
    folderId: string | undefined
  ): Promise<EventEnvelope | null> {
    const fileId = change.fileId ?? change.file?.id;
    if (!fileId) return null;

    // A removed file (deleted outright, or moved out of scope) has no metadata
    // in the change record. Emit a tombstone that supersedes the prior version
    // on origin_id rather than dropping it, so a deleted file stops looking
    // live in memory.
    //
    // Accepted noise: with no `file` on the change record, a removed FOLDER is
    // indistinguishable from a removed file, so deleting one writes a tombstone
    // for an origin_id we never stored. Suppressing it would need prior state
    // the connector cannot see. The row supersedes nothing and is bounded by
    // the deletion rate, which is why this is tolerated rather than guessed at.
    if (change.removed || !change.file) {
      const removedAt = change.time ? new Date(change.time) : new Date();
      return {
        origin_id: fileId,
        origin_type: 'drive_file',
        title: '(removed Drive file)',
        payload_text: '',
        occurred_at: Number.isNaN(removedAt.getTime()) ? new Date() : removedAt,
        metadata: { change_type: 'removed' },
      };
    }

    // `changes.list` has no query parameter, so the folder exclusion the
    // bootstrap applies at the listing has to be re-applied here or folders
    // would leak back in one edit at a time. Checked before the trashed
    // branch: a trashed folder is still a folder, and tombstoning one we
    // never stored would write a row for something that was never there.
    if (change.file.mimeType === FOLDER_MIME_TYPE) return null;

    // `changes.list` takes no `q`, so the feed's folder scope has to be
    // re-applied here or the feed widens to the whole Drive the moment the
    // bootstrap completes — quietly inlining the text of documents the
    // operator never scoped it to. `parents` is already in FILE_FIELDS.
    //
    // Dropped, never tombstoned: a change for a file that MOVED OUT of the
    // folder is indistinguishable from one that was never in it, so emitting a
    // tombstone would write a row for every changed file in the Drive and leak
    // the existence of out-of-scope files in the very corpus the scope exists
    // to bound.
    if (folderId && !change.file.parents?.includes(folderId)) return null;

    if (change.file.trashed && !includeTrashed) {
      const trashedAt = change.time ? new Date(change.time) : new Date();
      return {
        origin_id: fileId,
        origin_type: 'drive_file',
        title: change.file.name ?? '(trashed Drive file)',
        payload_text: '',
        occurred_at: Number.isNaN(trashedAt.getTime()) ? new Date() : trashedAt,
        metadata: { change_type: 'trashed', trashed: true },
      };
    }

    return this.driveFileToEnvelope(http, change.file, reader, 'upserted');
  }

  private async driveFileToEnvelope(
    http: HttpClient,
    file: DriveFile,
    reader: ContentReader,
    changeType: string
  ): Promise<EventEnvelope> {
    const modified = file.modifiedTime || file.createdTime;
    const occurredAt = modified ? new Date(modified) : new Date();

    let payloadText = file.description ?? '';
    let contentIncluded = false;
    let contentTruncated = false;
    let contentError: string | undefined;

    // Content is best-effort: a file Drive will not hand over must not fail the
    // whole sync, so a refusal degrades to metadata-only rather than throwing.
    //
    // The failure is RECORDED rather than retried. A file that syncs once and
    // never changes again is never revisited, so a silent miss would be
    // permanent and indistinguishable from "this file has no text by design".
    // `content_error` makes the two tellable apart, and the `download_file`
    // action can still fetch on demand — which is the recovery path, not a
    // retry queue whose state would grow without bound.
    //
    // Every emitted file carries its content, changed or not: Drive reports a
    // file somebody merely OPENED, and an envelope without the text would
    // supersede the stored text with nothing. With it, ingestion sees the
    // stored version again and writes no row.
    const extractPdfText =
      file.mimeType === PDF_MIME_TYPE ? reader?.extractPdfText : undefined;
    if (extractPdfText || (reader && this.shouldInlineContent(file))) {
      const fetched = extractPdfText
        ? await this.fetchPdfText(http, file, extractPdfText)
        : await this.fetchTextContent(http, file, MAX_INLINE_TEXT_BYTES);
      if (fetched.ok) {
        payloadText = fetched.text;
        contentIncluded = true;
        contentTruncated = fetched.truncated;
      } else {
        contentError = fetched.error;
      }
    }

    const sizeBytes = parseSize(file.size);
    const owner = personLabel(file.owners?.[0]);
    const lastModifiedBy = personLabel(file.lastModifyingUser);
    // The file stays in Drive: the event names it so download_file can fetch
    // it when someone opens it. Only stored files qualify, which download_file
    // returns byte for byte. A Google Doc, Sheet or Slides deck would come back
    // as a plain-text export the event already carries; the real document
    // opens in Google through `source_url`. Folders and shortcuts are native
    // too and hold no file.
    const attachments = file.mimeType && !isGoogleNative(file.mimeType)
      ? [
          sourceFileAttachment({
            filename: file.name ?? file.id,
            mimeType: file.mimeType,
            sizeBytes,
            operation: 'download_file',
            input: { file_id: file.id },
          }),
        ]
      : undefined;

    return {
      origin_id: file.id,
      origin_type: 'drive_file',
      title: file.name ?? '(untitled)',
      payload_text: payloadText,
      ...(attachments ? { attachments } : {}),
      author_name: owner,
      source_url: file.webViewLink,
      occurred_at: Number.isNaN(occurredAt.getTime()) ? new Date() : occurredAt,
      metadata: {
        change_type: changeType,
        ...(file.mimeType ? { mime_type: file.mimeType } : {}),
        ...(sizeBytes !== undefined ? { size_bytes: sizeBytes } : {}),
        ...(owner ? { owner } : {}),
        ...(lastModifiedBy ? { last_modified_by: lastModifiedBy } : {}),
        ...(file.createdTime ? { created_at: file.createdTime } : {}),
        ...(file.modifiedTime ? { modified_at: file.modifiedTime } : {}),
        trashed: Boolean(file.trashed),
        content_included: contentIncluded,
        content_truncated: contentTruncated,
        ...(contentError ? { content_error: contentError } : {}),
      },
    };
  }

  /**
   * Worth spending an HTTP round trip on this file's content? (PDFs are read
   * by `fetchPdfText`, when the worker has a reader.)
   *
   * Size is checked against the byte cap for real files only — Google-native
   * files report no size at all, so an exportable Doc always qualifies and its
   * export is bounded by `fetchTextContent`'s own cap instead.
   */
  private shouldInlineContent(file: DriveFile): boolean {
    if (exportMimeTypeFor(file.mimeType)) return true;
    if (isGoogleNative(file.mimeType)) return false;
    if (!isTextualMimeType(file.mimeType)) return false;
    const size = parseSize(file.size);
    return size === undefined || size <= MAX_INLINE_TEXT_BYTES;
  }

  private driveFileToRow(file: DriveFile): Record<string, unknown> {
    return {
      id: file.id,
      name: file.name ?? '',
      mime_type: file.mimeType ?? '',
      size_bytes: parseSize(file.size) ?? 0,
      owner: personLabel(file.owners?.[0]) ?? '',
      last_modified_by: personLabel(file.lastModifyingUser) ?? '',
      created_at: file.createdTime ?? '',
      modified_at: file.modifiedTime ?? '',
      trashed: Boolean(file.trashed),
      url: file.webViewLink ?? '',
    };
  }

  /** Overridable so a test can drive the time budget without sleeping. */
  protected now(): number {
    return Date.now();
  }

  // Auth-aware client (Bearer + retry/backoff on transient 429/5xx). Built per
  // token so each sync/action uses its own credentials. A non-2xx throws
  // HttpStatusError; `.raw()` is kept only for the best-effort content read.
  private client(token: string): HttpClient {
    return createHttpClient({ token, errorPrefix: 'Drive API' });
  }
}
