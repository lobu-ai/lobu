/**
 * Gmail Connector (V1 runtime)
 *
 * Syncs email threads from Gmail and supports sending emails
 * via the Gmail API v1.
 */

import {
  downloadSizeError,
  fileDownloadOutput,
  inlineContentBudget,
  inlineMaxBytesSchema,
  type ActionContext,
  type ActionResult,
  ConnectorRuntime,
  createHttpClient,
  type EventEnvelope,
  type HttpClient,
  HttpStatusError,
  type FeedReadContext,
  type FeedReadResult,
  type RuntimeConnectorDefinition,
  sleep,
  type SyncContext,
  type SyncResult,
} from '@lobu/connector-sdk';
import { compileGoogleActions, executeGoogleAction, oauthScopes } from './_google/actions';
import type { DiscoveryDocument } from './_google/discovery';
import gmailDiscovery from './_google/discovery/gmail_v1.json';
import { GOOGLE_API_POLICIES } from './_google/policies';
import TurndownService from 'turndown';
import { syncGmailReferences, type GmailReferenceState } from './google_gmail_references';
import { sourceFileAttachment } from './source-file-attachment';

/**
 * Supported Gmail API methods as actions, compiled from the pinned Discovery
 * document. The hand-written actions below stay: they compose several calls
 * or decode MIME (`get_thread` returns readable bodies, `send_email` builds the
 * RFC 2822 message) — work the raw methods leave to the caller.
 */
const GMAIL_POLICY = GOOGLE_API_POLICIES.gmail_v1;
const GMAIL = compileGoogleActions(gmailDiscovery as unknown as DiscoveryDocument, GMAIL_POLICY);

function createEmailBodyConverter(): TurndownService {
  const converter = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    preformattedCode: true,
    blankReplacement: (_content, node) =>
      node.nodeName === 'TD' || node.nodeName === 'TH' ? ' | ' : node.isBlock ? '\n\n' : '',
  });
  converter.remove(['head', 'title', 'script', 'style', 'template']);
  // Email layout tables also carry invoices and schedules. Keep every cell
  // boundary instead of joining adjacent amounts or losing empty columns.
  converter.addRule('emailTableCell', {
    filter: ['td', 'th'],
    replacement: (content) => `${content.trim()} | `,
  });
  converter.addRule('emailTableRow', {
    filter: 'tr',
    replacement: (content) => `\n${content.replace(/\s*\|\s*$/, '')}\n`,
  });
  converter.addRule('emailImageDescription', {
    filter: 'img',
    replacement: (_content, node) => node.getAttribute('alt') ?? '',
  });
  return converter;
}

// ---------------------------------------------------------------------------
// Gmail API types
// ---------------------------------------------------------------------------

interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet: string;
  payload: GmailMessagePayload;
  internalDate: string;
}

interface GmailMessagePayload {
  /** Present on the top-level payload; nested MIME parts may omit it. */
  headers?: GmailHeader[];
  mimeType: string;
  filename?: string;
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: GmailMessagePayload[];
}

interface GmailHeader {
  name: string;
  value: string;
}

interface GmailThreadListResponse {
  threads?: Array<{ id: string; historyId: string; snippet: string }>;
  nextPageToken?: string;
  resultSizeEstimate?: number;
}

interface GmailThreadGetResponse {
  id: string;
  historyId: string;
  messages: GmailMessage[];
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface GmailCheckpoint {
  references?: GmailReferenceState;
  /** Bumped when the shape below changes; a mismatch re-runs the lookback. */
  schema_version?: number;
  /** Serialized search + person filter the two fields below were produced under. */
  scope?: string;
  last_sync_at?: string;
  /** Undecodable threads, keyed by thread ID; retained until a later successful read. */
  skipped_threads?: Record<string, { message_id: string; error: string }>;
  /** Set while a window is only part-walked: the run hit `max_results`, or a page came back empty with a cursor. */
  pending?: {
    query: string;
    started_at: string;
    page_token: string;
  };
}

class GmailBodyDecodeError extends Error {
  constructor(readonly messageId: string, encoding: string, cause: unknown) {
    super(`Gmail body decode (${encoding}): ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

interface GmailConfig {
  /**
   * Gmail search scope shared by sync and direct source reads. Takes precedence
   * over `labels` and `label` when set.
   */
  query?: string;
  label?: string;
  /** Non-empty labels to union in the sync query. Overrides `label`. */
  labels?: string[];
  max_results?: number;
  lookback_days?: number;
  /**
   * Only emit person-relevant threads: replied non-role counterparties or
   * unreplied senders/recipients that pass the human-address heuristic. Drives
   * person minting/merging from a narrow subset of the mailbox while everything
   * else remains available only through direct source reads.
   */
  human_senders_only?: boolean;
}

/** Stable column set returned by direct source reads. */
const GMAIL_SEARCH_COLUMNS = [
  { name: 'id', type: 'string' },
  { name: 'thread_id', type: 'string' },
  { name: 'subject', type: 'string' },
  { name: 'from', type: 'string' },
  { name: 'from_name', type: 'string' },
  { name: 'from_email', type: 'string' },
  { name: 'date', type: 'string' },
  { name: 'received_at', type: 'string' },
  { name: 'snippet', type: 'string' },
  { name: 'url', type: 'string' },
  { name: 'labels', type: 'json' },
  { name: 'is_draft', type: 'boolean' },
];

// ---------------------------------------------------------------------------
// Connector
// ---------------------------------------------------------------------------

export default class GmailConnector extends ConnectorRuntime<GmailCheckpoint, GmailConfig> {
  readonly definition: RuntimeConnectorDefinition<GmailCheckpoint, GmailConfig> = {
    key: 'google.gmail',
    name: 'Gmail',
    description:
      'Syncs Gmail threads, live-reads matching messages, and supports sending, drafts, and replies.',
    version: '1.1.0',
    faviconDomain: 'mail.google.com',
    authSchema: {
      methods: [
        {
          type: 'oauth',
          provider: 'google',
          ...oauthScopes(GMAIL_POLICY),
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
      message_references: {
        key: 'message_references',
        name: 'Message references',
        userManaged: true,
        requiredScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        description:
          'ID-only references to available messages and subsequent additions, including spam, trash, imports and drafts. No subjects, senders, snippets, bodies or provider occurrence dates. Use created_at for arrival previews; source_occurred_at is unknown. History expiry is a visible gap; recovery lists currently available messages. Sync-only, explicitly triggered or scheduled. Not a current-state mirror, edit/deletion archive or observer subscription.',
        sync: (ctx) =>
          syncGmailReferences(ctx, (token) => this.createClient(token)),
        configSchema: {
          type: 'object',
          properties: {
            max_results: {
              type: 'integer',
              minimum: 1,
              maximum: 500,
              default: 500,
              description:
                'Maximum message references per pass, without individual message downloads. Unfinished inventory/history resumes immediately from its committed checkpoint, even without a schedule.',
            },
          },
        },
        eventKinds: {
          message_reference: {
            description:
              'An available Gmail message reference, without email content',
            metadataSchema: {
              type: 'object',
              properties: {
                source_id: { type: 'string' },
                thread_id: { type: 'string' },
                source_occurred_at: { type: 'null' },
                timestamp_basis: { type: 'string', enum: ['unknown'] },
              },
            },
          },
          source_gap: {
            description:
              'A retained Gmail history discontinuity; available inventory cannot restore deleted or expired history',
            metadataSchema: {
              type: 'object',
              properties: {
                reason: { type: 'string' },
                from_history_id: { type: 'string' },
                to_history_id: { type: 'string' },
                recovery: { type: 'string' },
                source_occurred_at: { type: 'null' },
                timestamp_basis: { type: 'string', enum: ['unknown'] },
              },
            },
          },
        },
      },
      threads: {
        key: 'threads',
        name: 'Threads',
        requiredScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        description:
          'Gmail threads can sync into memory for attribution and Automations, and be read directly from Gmail.',
        sync: (ctx) => this.syncFeed(ctx),
        read: (ctx) => this.readFeed(ctx),
        readWindowAxis: 'received_at',
        configSchema: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description:
                'Optional Gmail search scope for sync and source reads, e.g. "label:INBOX newer_than:30d". Takes precedence over `labels` and `label`.',
            },
            label: {
              type: 'string',
              default: 'INBOX',
              description: 'Gmail label to sync (e.g. "INBOX", "SENT", "STARRED").',
            },
            labels: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Non-empty labels to union in the sync query, e.g. ["INBOX", "SENT"]. Overrides `label` so outbound-initiated threads are covered; ignored when `query` is set.',
            },
            max_results: {
              type: 'integer',
              minimum: 1,
              maximum: 500,
              default: 50,
              description: 'Maximum threads per sync or source-read page.',
            },
            lookback_days: {
              type: 'integer',
              minimum: 1,
              maximum: 365,
              default: 30,
              description: 'Number of days to look back on initial sync.',
            },
            human_senders_only: {
              type: 'boolean',
              default: false,
              description:
                'Emit only person-relevant threads for person building: replied non-role counterparties or unreplied senders/recipients that pass the human-address heuristic.',
            },
          },
        },
        eventKinds: {
          thread: {
            description: 'A Gmail email thread',
            updatedEvent: true,
            metadataSchema: {
              type: 'object',
              properties: {
                message_count: { type: 'number' },
                label_ids: { type: 'array', items: { type: 'string' } },
                snippet: { type: 'string' },
                from_email: { type: 'string' },
                from_name: { type: 'string' },
                replied: {
                  type: 'boolean',
                  description:
                    'True when the thread contains both a non-self counterparty message and a mailbox-authored SENT-labeled message.',
                },
                person_relevant: {
                  type: 'boolean',
                  description:
                    'True when the selected counterparty qualifies for person minting under the feed mode.',
                },
              },
            },
            attributions: [
              {
                role: 'authored_by',
                // Default mode requires interaction with a non-role counterparty;
                // human_senders_only also admits unreplied heuristic matches.
                // Both reject list/bulk threads for person creation.
                // Missing verdicts from older runs fail closed for creation;
                // a replied-only fallback would override explicit rejections.
                // Rejected or unclassified senders still link to existing contacts.
                autoCreate: true,
                target: {
                  entityType: 'person',
                  createWhen: { path: 'metadata.person_relevant', equals: true },
                  titlePath: 'metadata.from_name',
                  identities: [{ namespace: 'email', eventPath: 'metadata.from_email' }],
                },
                traits: {
                  from_name: {
                    eventPath: 'metadata.from_name',
                    mergeStrategy: 'prefer_non_empty',
                  },
                  last_email_at: {
                    eventPath: 'occurred_at',
                    mergeStrategy: 'overwrite',
                  },
                },
              },
            ],
          },
        },
      },
    },
    actions: {
      ...GMAIL.actions,
      send_email: {
        key: 'send_email',
        name: 'Send Email',
        description: 'Send an email via Gmail.',
        inputSchema: {
          type: 'object',
          required: ['to', 'subject', 'body'],
          properties: {
            to: { type: 'string', description: 'Recipient email address.' },
            subject: { type: 'string', description: 'Email subject line.' },
            body: { type: 'string', description: 'Email body (plain text).', 'x-multiline': true },
            cc: { type: 'string', description: 'CC recipients (comma-separated).' },
            bcc: { type: 'string', description: 'BCC recipients (comma-separated).' },
          },
        },
      },
      create_draft: {
        key: 'create_draft',
        name: 'Create Draft',
        description:
          'Create a draft email in Gmail. With `thread_id` the draft is a threaded reply to the thread\'s newest incoming message.',
        inputSchema: {
          type: 'object',
          required: ['body'],
          properties: {
            to: {
              type: 'string',
              description:
                'Recipient email address. Required without `thread_id`; with it, defaults to the Reply-To (else From) of the newest incoming message.',
            },
            subject: {
              type: 'string',
              description:
                'Email subject line. Required without `thread_id`; with it, defaults to "Re: <original subject>".',
            },
            body: { type: 'string', description: 'Email body (plain text).', 'x-multiline': true },
            cc: { type: 'string', description: 'CC recipients (comma-separated).' },
            bcc: { type: 'string', description: 'BCC recipients (comma-separated).' },
            thread_id: {
              type: 'string',
              description:
                'Thread ID to reply in. Sets In-Reply-To and References from the newest incoming message so Gmail threads the draft.',
            },
          },
        },
      },
      reply: {
        key: 'reply',
        name: 'Reply to Thread',
        description: 'Send a reply to an existing email thread.',
        inputSchema: {
          type: 'object',
          required: ['thread_id', 'body'],
          properties: {
            thread_id: { type: 'string', description: 'Thread ID to reply to.' },
            body: { type: 'string', description: 'Reply body (plain text).', 'x-multiline': true },
            to: {
              type: 'string',
              description: 'Override recipient (defaults to original sender).',
            },
            cc: { type: 'string', description: 'CC recipients (comma-separated).' },
          },
        },
      },
      search: {
        key: 'search',
		kind: 'read',
        name: 'Search Emails',
        description: 'Search emails by query.',
        inputSchema: {
          type: 'object',
          required: ['query'],
          properties: {
            query: {
              type: 'string',
              description: "Gmail search query e.g. 'from:someone subject:hello'.",
            },
            max_results: {
              type: 'integer',
              description: 'Maximum number of results to return (default 10).',
            },
          },
        },
      },
      get_thread: {
        key: 'get_thread',
		kind: 'read',
        name: 'Get Thread',
        description:
          'Read full thread content. Each message lists its Gmail `labels`; `is_draft` marks an unsent draft (its `received_at` is null), which is not a sent reply.',
        inputSchema: {
          type: 'object',
          required: ['thread_id'],
          properties: {
            thread_id: { type: 'string', description: 'Thread ID to read.' },
          },
        },
      },
      download_attachment: {
        key: 'download_attachment',
        kind: 'read',
        outputFiles: 'source-copy',
        name: 'Download Attachment',
        description:
          'Download one attachment from a Gmail message. The bytes are published as an attachment with a `download_url` a device can fetch, and small text files are ALSO returned inline as `content`. Get `attachment_id` from `get_thread`, which lists each message\'s attachments.',
        requiredScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        inputSchema: {
          type: 'object',
          required: ['message_id', 'attachment_id'],
          properties: {
            message_id: {
              type: 'string',
              description: 'Message ID the attachment belongs to (from get_thread).',
            },
            attachment_id: {
              type: 'string',
              description: 'Attachment ID from get_thread. Gmail re-issues these per fetch, so use one from a recent get_thread rather than a stored copy.',
            },
            filename: {
              type: 'string',
              description: 'Name to publish the attachment under. Pass the filename get_thread reported for this attachment; nothing looks it up for you, so omitting it names the file after the attachment ID.',
            },
            mime_type: {
              type: 'string',
              description: 'Media type of the bytes. Pass the type get_thread reported for this attachment; nothing looks it up for you, so omitting it falls back to application/octet-stream, which also stops a text file being returned inline.',
            },
            inline_max_bytes: inlineMaxBytesSchema(),
          },
        },
      },
    },
  };

  private readonly BASE_URL = 'https://www.googleapis.com/gmail/v1/users/me';
  private readonly RATE_LIMIT_MS = 100;

  // -------------------------------------------------------------------------
  // sync
  // -------------------------------------------------------------------------

  private async syncFeed(ctx: SyncContext<GmailCheckpoint, GmailConfig>): Promise<SyncResult> {
    const syncStartedAt = new Date();
    const token = ctx.credentials?.accessToken;
    if (!token) {
      throw new Error('Gmail requires Google OAuth credentials.');
    }

    const maxResults = Math.min(ctx.config.max_results ?? 50, 500);
    const lookbackDays = ctx.config.lookback_days ?? 30;
    const humanSendersOnly = ctx.config.human_senders_only === true;

    const checkpoint = ctx.checkpoint ?? {};
    const scope = this.feedScope(ctx.config);
    const scopeKey = JSON.stringify([scope, humanSendersOnly]);
    // Older checkpoints predate full-body or readable-HTML ingestion. Revisit
    // the configured lookback when upgrading or changing the source filter;
    // stable thread origin IDs let ingestion supersede the previous content.
    const resumable = checkpoint.schema_version === 3 && checkpoint.scope === scopeKey;
    const pending = resumable ? checkpoint.pending : undefined;
    const windowStart = pending?.started_at ?? syncStartedAt.toISOString();
    const afterDate = resumable && checkpoint.last_sync_at
      ? new Date(checkpoint.last_sync_at)
      : new Date(syncStartedAt.getTime() - lookbackDays * 24 * 60 * 60_000);
    // Keep the search window fixed across capped runs. Its second-level overlap
    // covers messages arriving on the boundary; origin_id makes that replay safe.
    const after = Math.floor(afterDate.getTime() / 1000) - 1;
    const before = Math.ceil(Date.parse(windowStart) / 1000);
    const query = pending?.query ?? `after:${after} before:${before} (${scope})`;
    let pageToken = pending?.page_token;
    // A stored cursor outlives the run that issued it and Gmail may retire it.
    // Rejecting it forever would wedge the feed behind a checkpoint only a human
    // could clear, so the first request of the run — the only one using a cursor
    // from a previous run — may fall back to re-walking the same window from its
    // first page. `origin_id` makes that replay a supersede, not a duplicate.
    let staleCursorRecoverable = pageToken !== undefined;
    const http = this.createClient(token);
    const skippedThreads = { ...checkpoint.skipped_threads };
    let itemsFound = 0;
    let itemsSkipped = 0;
    // A part-walked window keeps the previous `last_sync_at`: it may not advance
    // until the whole window has been walked, or the unread tail is skipped.
    const checkpointAt = (cursor: string | undefined): GmailCheckpoint => {
      const next: GmailCheckpoint = cursor
        ? {
            schema_version: 3,
            scope: scopeKey,
            ...(resumable && checkpoint.last_sync_at ? { last_sync_at: checkpoint.last_sync_at } : {}),
            pending: { query, started_at: windowStart, page_token: cursor },
          }
        : { schema_version: 3, scope: scopeKey, last_sync_at: windowStart };
      if (Object.keys(skippedThreads).length) next.skipped_threads = { ...skippedThreads };
      return next;
    };
    // Bounds the threads FETCHED per run (each costs at least one API call),
    // independent of how many survive the person filter — a narrow feed must not
    // scan the whole window just because most threads are rejected. It also sizes
    // each list page, so a page can never push the run past the cap.
    let inspected = 0;

    for (;;) {
      const params = new URLSearchParams({
        q: query,
        maxResults: String(Math.min(100, maxResults - inspected)),
      });
      if (pageToken) params.set('pageToken', pageToken);
      let listResponse: Response;
      try {
        listResponse = await http.request(`${this.BASE_URL}/threads?${params.toString()}`);
      } catch (error) {
        // Retry a stored cursor once on 400/404. Auth, quota and server errors
        // must still fail the run without restarting pagination.
        if (
          staleCursorRecoverable &&
          error instanceof HttpStatusError &&
          (error.status === 400 || error.status === 404)
        ) {
          staleCursorRecoverable = false;
          pageToken = undefined;
          continue;
        }
        throw error;
      }
      staleCursorRecoverable = false;
      const listData = (await listResponse.json()) as GmailThreadListResponse;
      const threads = listData.threads ?? [];
      const events: EventEnvelope[] = [];
      for (const threadStub of threads) {
        inspected++;
        try {
          const thread = await this.loadThread(http, threadStub.id);
          // A thread deleted between list and index has nothing left to sync.
          // A failure fetching any indexed message must retry the whole thread.
          if (!thread) continue;
          const messages = [...thread.messages].sort((a, b) => Number(a.internalDate) - Number(b.internalDate));
          const firstMessage = messages[0];
          const latestMessage = messages[messages.length - 1];
          const occurredAt = new Date(Number(latestMessage.internalDate));
          if (Number.isNaN(occurredAt.getTime())) throw new Error('Gmail returned an invalid message date');
          const attribution = this.resolvePersonAttribution(messages, humanSendersOnly);
          if (humanSendersOnly && !attribution.personRelevant) continue;
          const messageTexts: string[] = [];
          for (const message of messages) {
            const body = await this.extractBody(message.payload, http, message.id, true) || message.snippet || '';
            messageTexts.push([
              `Message: ${message.id}`,
              `From: ${this.getHeader(message, 'From') || 'Unknown'}`,
              `To: ${this.getHeader(message, 'To') || ''}`,
              `Date: ${this.getHeader(message, 'Date') || new Date(Number(message.internalDate)).toISOString()}`,
              '', body,
            ].join('\n'));
          }
          // Files stay in Gmail: each entry names the message and attachment
          // id that download_attachment fetches when someone opens it.
          const attachments = messages.flatMap((message) =>
            this.collectAttachments(message.payload, { filesOnly: true }).map((file) =>
              sourceFileAttachment({
                filename: file.filename,
                mimeType: file.mime_type,
                sizeBytes: file.size_bytes,
                operation: 'download_attachment',
                input: {
                  message_id: message.id,
                  attachment_id: file.attachment_id,
                  // The attachment endpoint returns bare bytes; the name and
                  // media type live on the MIME part and must be passed back.
                  filename: file.filename,
                  mime_type: file.mime_type.toLowerCase(),
                },
              })
            )
          );
          events.push({
            origin_id: thread.id,
            title: this.getHeader(firstMessage, 'Subject') || '(no subject)',
            payload_text: messageTexts.join('\n\n---\n\n'),
            ...(attachments.length > 0 ? { attachments } : {}),
            author_name: attribution.from,
            source_url: `https://mail.google.com/mail/u/0/#inbox/${thread.id}`,
            occurred_at: occurredAt,
            origin_type: 'thread',
            metadata: {
              message_count: messages.length,
              label_ids: [...new Set(messages.flatMap((message) => message.labelIds ?? []))],
              snippet: latestMessage.snippet,
              replied: attribution.replied,
              person_relevant: attribution.personRelevant,
              ...(attribution.fromEmail ? { from_email: attribution.fromEmail } : {}),
              ...(attribution.fromName ? { from_name: attribution.fromName } : {}),
            },
          });
          delete skippedThreads[threadStub.id];
        } catch (error) {
          // Only decoding failures are permanent for these bytes. Fetch and
          // conversion failures must still retry the window without advancing.
          if (!(error instanceof GmailBodyDecodeError)) throw error;
          skippedThreads[threadStub.id] = { message_id: error.messageId, error: error.message };
          itemsSkipped++;
        } finally {
          await sleep(this.RATE_LIMIT_MS);
        }
      }
      if (listData.nextPageToken && listData.nextPageToken === pageToken) {
        throw new Error('Gmail returned a repeated page token');
      }
      pageToken = listData.nextPageToken;
      // The page commits with the cursor of the next one, so a run cut short
      // resumes where it stopped; the last page commits the finished window.
      await ctx.commit(events, checkpointAt(pageToken));
      itemsFound += events.length;
      const metadata = { items_found: itemsFound, items_skipped: itemsSkipped };
      if (!pageToken) return { status: 'complete', metadata };
      // An empty page with a cursor is still incomplete. Its cursor is saved
      // and the next run continues immediately rather than reporting the
      // fixed window as caught up.
      if (threads.length === 0) return { status: 'more', metadata };
      if (inspected >= maxResults) return { status: 'more', metadata };
    }
  }

  // -------------------------------------------------------------------------
  // execute
  // -------------------------------------------------------------------------

  async execute(ctx: ActionContext): Promise<ActionResult> {
    try {
      const token = ctx.credentials?.accessToken;
      if (!token) {
        return { success: false, error: 'Gmail actions require Google OAuth credentials.' };
      }

      const http = this.createClient(token);

      switch (ctx.actionKey) {
        case 'send_email':
          return await this.sendEmail(http, ctx.input);
        case 'create_draft':
          return await this.createDraft(http, ctx.input);
        case 'reply':
          return await this.replyToThread(http, ctx.input);
        case 'search':
          return await this.searchEmails(http, ctx.input);
        case 'get_thread':
          return await this.getThread(http, ctx.input);
        case 'download_attachment':
          return await this.downloadAttachment(http, ctx.input);
        default:
          return await executeGoogleAction(GMAIL, ctx, http);
      }
    } catch (error) {
      // An upstream HTTP failure reaches the runtime with its status, which
      // classifies it; only this connector's own refusals become a result.
      if (error instanceof HttpStatusError) throw error;
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // -------------------------------------------------------------------------
  // Direct source read — read-only, never persisted.
  // -------------------------------------------------------------------------

  /**
   * Shared live read: build a Gmail `q` from the base predicate plus optional
   * keyword terms, list matching messages, then fetch each message's metadata
   * (Subject/From/Date) + snippet. Returns rows + a stable column set.
   */
  private async readFeed(ctx: FeedReadContext<GmailConfig>): Promise<FeedReadResult> {
    const token = ctx.credentials?.accessToken;
    if (!token) {
      throw new Error('Gmail source reads require Google OAuth credentials.');
    }

    // Gmail's `q` is space-separated = AND. Compose the feed's optional scope
    // (config.query) with the caller's terms as raw Gmail search syntax — each
    // feed read owns its query semantics; we do not escape Gmail operators here.
    // An empty string means no `q` filter — list the authenticated mailbox.
    const parts = [ctx.window ? this.feedScope(ctx.config) : ctx.config.query, ctx.query]
      .map((part) => part?.trim()).filter(Boolean)
      .map((part) => ctx.window ? `(${part})` : part);
    if (ctx.window) {
      // Gmail search uses whole seconds. Widen, then enforce exact internalDate bounds below.
      parts.push(`after:${Math.floor(Date.parse(ctx.window.start) / 1000) - 1} before:${Math.ceil(Date.parse(ctx.window.end) / 1000)}`);
    }
    const q = parts.join(' ');

    // Gmail search has no arbitrary sort — results are always reverse-chronological
    // (newest first). Reject a sort we can't honor rather than silently ignore it.
    if (ctx.sort && !(ctx.sort.column === 'date' && ctx.sort.order === 'desc')) {
      throw new Error(
        `Gmail source reads only support sort {column:'date', order:'desc'} (newest first); got ${JSON.stringify(ctx.sort)}.`
      );
    }

    const limit = Math.min(Math.max(Math.trunc(ctx.limit ?? ctx.config.max_results ?? 25), 1), 100);
    const offset = Math.max(Math.trunc(ctx.offset ?? 0), 0);
    if (offset > 0) {
      throw new Error('Gmail source reads paginate with the returned cursor, not an offset.');
    }

    const http = this.createClient(token);
    const page = await this.listMessagePage(http, q, limit, ctx.cursor);
    const fetched = await this.fetchMessageRows(http, page.messages);
    let rows = ctx.window ? fetched.filter((row) => {
      const timestamp = Date.parse(String(row.received_at ?? ''));
      if (!Number.isFinite(timestamp)) throw new Error('Gmail message has no valid internalDate for window processing.');
      return timestamp >= Date.parse(ctx.window!.start) && timestamp < Date.parse(ctx.window!.end);
    }) : fetched;

    if (ctx.window && ctx.config.human_senders_only) {
      // Person relevance depends on the conversation (sent/draft/list headers),
      // so reuse sync's attribution with metadata only, never message bodies.
      const relevant = new Set<string>();
      const threadIds = [...new Set(rows.map((row) => String(row.thread_id)))];
      for (const threadId of threadIds) {
        const params = new URLSearchParams({ format: 'metadata' });
        for (const header of ['From', 'To', 'Cc', 'List-Id', 'Precedence']) params.append('metadataHeaders', header);
        const thread = await http.json<GmailThreadGetResponse>(`${this.BASE_URL}/threads/${threadId}?${params}`);
        if (!thread.messages?.length) throw new Error('Gmail returned a thread without messages');
        const messages = [...thread.messages].sort((a, b) => Number(a.internalDate) - Number(b.internalDate));
        if (this.resolvePersonAttribution(messages, true).personRelevant) relevant.add(threadId);
      }
      rows = rows.filter((row) => relevant.has(String(row.thread_id)));
    }

    // No `total`: Gmail's list endpoint returns no reliable match count, and
    // `resultSizeEstimate` is a coarse estimate — reporting the page length as a
    // total would be wrong. Callers follow the cursor, including empty filtered pages.
    return {
      rows,
      columns: GMAIL_SEARCH_COLUMNS,
      ...(ctx.window ? { window: { ...ctx.window, axis: 'received_at' } } : {}),
      nextCursor: page.nextPageToken,
      hasMore: Boolean(page.nextPageToken),
    };
  }

  private async listMessagePage(
    http: HttpClient,
    q: string,
    limit: number,
    pageToken?: string
  ): Promise<{
    messages: Array<{ id: string; threadId: string }>;
    nextPageToken?: string;
  }> {
    const params = new URLSearchParams({ maxResults: String(Math.min(100, limit)) });
    if (q) params.set('q', q);
    if (pageToken) params.set('pageToken', pageToken);
    const data = await http.json<{
      messages?: Array<{ id: string; threadId: string }>;
      nextPageToken?: string;
    }>(`${this.BASE_URL}/messages?${params.toString()}`);
    return { messages: data.messages ?? [], nextPageToken: data.nextPageToken };
  }

  private async fetchMessageRows(
    http: HttpClient,
    ids: Array<{ id: string; threadId: string }>
  ): Promise<Record<string, unknown>[]> {
    const rows: Record<string, unknown>[] = [];
    for (const m of ids) {
      const url = `${this.BASE_URL}/messages/${m.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`;
      const msg = await http.json<GmailMessage>(url);
      if (!msg.id || !msg.threadId) throw new Error('Gmail returned malformed message identity.');
      const rawFrom = this.getHeader(msg, 'From') || 'Unknown';
      const { name, email } = this.parseFromHeader(rawFrom);
      rows.push({
        id: msg.id,
        thread_id: msg.threadId,
        subject: this.getHeader(msg, 'Subject') || '(no subject)',
        from: rawFrom,
        from_name: name,
        from_email: email,
        date: this.getHeader(msg, 'Date') || '',
        received_at: Number.isFinite(Number(msg.internalDate)) ? new Date(Number(msg.internalDate)).toISOString() : null,
        snippet: msg.snippet || '',
        url: `https://mail.google.com/mail/u/0/#inbox/${msg.threadId}`,
        labels: msg.labelIds ?? [],
        is_draft: isDraftMessage(msg),
      });
    }
    return rows;
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  private async sendEmail(http: HttpClient, input: Record<string, unknown>): Promise<ActionResult> {
    const to = input.to as string;
    const subject = input.subject as string;
    const body = input.body as string;
    const cc = input.cc as string | undefined;
    const bcc = input.bcc as string | undefined;

    if (!to || !subject || !body) {
      return { success: false, error: 'to, subject, and body are required.' };
    }

    const sendUrl = `${this.BASE_URL}/messages/send`;
    const result = await http.post<{ id: string; threadId: string; labelIds: string[] }>(sendUrl, {
      raw: this.buildRawMessage({ to, subject, body, cc, bcc }),
    });

    return {
      success: true,
      output: {
        message_id: result.id,
        thread_id: result.threadId,
        url: `https://mail.google.com/mail/u/0/#inbox/${result.threadId}`,
      },
    };
  }

  private async createDraft(
    http: HttpClient,
    input: Record<string, unknown>
  ): Promise<ActionResult> {
    const to = input.to as string | undefined;
    const subject = input.subject as string | undefined;
    const body = input.body as string;
    const cc = input.cc as string | undefined;
    const bcc = input.bcc as string | undefined;
    const threadId = input.thread_id as string | undefined;

    if (!body) return { success: false, error: 'body is required.' };
    if (!threadId && (!to || !subject)) {
      return { success: false, error: 'to and subject are required unless thread_id is given.' };
    }

    const headers = threadId
      ? this.replyHeaders(await this.loadReplyThread(http, threadId), { to, subject })
      : { to: to as string, subject: subject as string };
    const raw = this.buildRawMessage({ ...headers, body, cc, bcc });
    const draftBody: { message: { raw: string; threadId?: string } } = { message: { raw } };
    if (threadId) draftBody.message.threadId = threadId;

    const result = await http.post<{
      id: string;
      message: { id: string; threadId: string };
    }>(`${this.BASE_URL}/drafts`, draftBody);
    return {
      success: true,
      output: {
        draft_id: result.id,
        message_id: result.message.id,
        thread_id: result.message.threadId,
        url: `https://mail.google.com/mail/u/0/#drafts/${result.message.id}`,
      },
    };
  }

  private async replyToThread(
    http: HttpClient,
    input: Record<string, unknown>
  ): Promise<ActionResult> {
    const threadId = input.thread_id as string;
    const body = input.body as string;
    const cc = input.cc as string | undefined;

    if (!threadId || !body) {
      return { success: false, error: 'thread_id and body are required.' };
    }

    const headers = this.replyHeaders(await this.loadReplyThread(http, threadId), {
      to: input.to as string | undefined,
    });
    const raw = this.buildRawMessage({ ...headers, body, cc });

    const result = await http.post<{ id: string; threadId: string }>(`${this.BASE_URL}/messages/send`, {
      raw,
      threadId,
    });
    return {
      success: true,
      output: {
        message_id: result.id,
        thread_id: result.threadId,
        url: `https://mail.google.com/mail/u/0/#inbox/${result.threadId}`,
      },
    };
  }

  private async searchEmails(
    http: HttpClient,
    input: Record<string, unknown>
  ): Promise<ActionResult> {
    const query = input.query as string;
    const maxResults = (input.max_results as number) || 10;

    if (!query) {
      return { success: false, error: 'query is required.' };
    }

    const params = new URLSearchParams({
      q: query,
      maxResults: String(maxResults),
    });
    const listUrl = `${this.BASE_URL}/messages?${params.toString()}`;
    const listData = await http.json<{
      messages?: Array<{ id: string; threadId: string }>;
    }>(listUrl);

    if (!listData.messages || listData.messages.length === 0) {
      return { success: true, output: { messages: [] } };
    }

    const messages: Array<{
      id: string;
      thread_id: string;
      subject: string;
      from: string;
      date: string;
      url: string;
      labels: string[];
      is_draft: boolean;
    }> = [];

    for (const msg of listData.messages) {
      const msgUrl = `${this.BASE_URL}/messages/${msg.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`;
      const msgResponse = await http.raw(msgUrl);
      if (!msgResponse.ok) continue;

      const msgData = (await msgResponse.json()) as GmailMessage;
      messages.push({
        id: msgData.id,
        thread_id: msgData.threadId,
        subject: this.getHeader(msgData, 'Subject') || '(no subject)',
        from: this.getHeader(msgData, 'From') || 'Unknown',
        date: this.getHeader(msgData, 'Date') || '',
        url: `https://mail.google.com/mail/u/0/#inbox/${msgData.threadId}`,
        labels: msgData.labelIds ?? [],
        is_draft: isDraftMessage(msgData),
      });
    }

    return { success: true, output: { messages } };
  }

  private async getThread(http: HttpClient, input: Record<string, unknown>): Promise<ActionResult> {
    const threadId = input.thread_id as string;

    if (!threadId) {
      return { success: false, error: 'thread_id is required.' };
    }

    const thread = await this.loadThread(http, threadId);
    if (!thread) return { success: false, error: 'Gmail thread error (404): thread not found' };
    const subject = this.getHeader(thread.messages[0], 'Subject') || '(no subject)';

    const messages = [];
    for (const msg of thread.messages) {
      const isDraft = isDraftMessage(msg);
      messages.push({
        id: msg.id,
        from: this.getHeader(msg, 'From') || 'Unknown',
        date: this.getHeader(msg, 'Date') || '',
        labels: msg.labelIds ?? [],
        // A draft was never received or sent: its internalDate is the last edit.
        is_draft: isDraft,
        received_at: !isDraft && Number.isFinite(Number(msg.internalDate)) ? new Date(Number(msg.internalDate)).toISOString() : null,
        snippet: msg.snippet,
        body: await this.extractBody(msg.payload, http, msg.id),
        // Without this an agent can see that a mail HAS an attachment and
        // still have no way to name it: `attachment_id` exists nowhere else in
        // the connector's output, and download_attachment cannot be called
        // without one.
        attachments: this.collectAttachments(msg.payload),
      });
    }

    return {
      success: true,
      output: {
        thread_id: thread.id,
        subject,
        messages,
        url: `https://mail.google.com/mail/u/0/#inbox/${thread.id}`,
      },
    };
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /** The thread's messages with just the headers a reply is derived from. */
  private async loadReplyThread(http: HttpClient, threadId: string): Promise<GmailMessage[]> {
    const params = new URLSearchParams({ format: 'metadata' });
    for (const header of ['Subject', 'From', 'Reply-To', 'Message-ID', 'References', 'In-Reply-To']) {
      params.append('metadataHeaders', header);
    }
    const thread = await http.json<GmailThreadGetResponse>(
      `${this.BASE_URL}/threads/${encodeURIComponent(threadId)}?${params}`
    );
    if (!thread.messages?.length) throw new Error('Gmail returned a thread without messages');
    return thread.messages;
  }

  /**
   * Reply headers for a new message in a thread, derived from its newest
   * incoming message (neither DRAFT nor SENT) so Gmail and the recipient's
   * client thread it: In-Reply-To names that message and References extends
   * its chain (RFC 5322 3.6.4). A thread the mailbox only wrote to threads on
   * its newest sent message, but then has nobody to default the recipient to.
   * Explicit `to`/`subject` win over the derived ones.
   */
  private replyHeaders(
    messages: GmailMessage[],
    explicit: { to?: string; subject?: string }
  ): { to: string; subject: string; inReplyTo?: string; references?: string[] } {
    const delivered = [...messages]
      .filter((message) => !isDraftMessage(message))
      .sort((a, b) => Number(a.internalDate) - Number(b.internalDate));
    const incoming = delivered.filter((message) => !isSentMessage(message)).at(-1);
    const parent = incoming ?? delivered.at(-1);

    const to = explicit.to || (incoming && (this.getHeader(incoming, 'Reply-To') || this.getHeader(incoming, 'From')));
    if (!to) throw new Error('The thread has no incoming message to reply to; pass `to` explicitly.');

    // Gmail's API returns payload header values already RFC 2047-decoded and
    // unfolded (a raw folded `=?UTF-8?B?...?=` Subject arrives as one line of
    // plain text), so the inherited subject needs no decoding before re-encoding.
    const original = (parent && this.getHeader(parent, 'Subject')) || '';
    const subject = explicit.subject
      || (original.trim().slice(0, 3).toLowerCase() === 're:' ? original : `Re: ${original}`);

    const messageId = parent && this.getHeader(parent, 'Message-ID');
    if (!messageId) return { to, subject };
    // A parent without References but with a single In-Reply-To id starts the chain from it.
    const prior = this.getHeader(parent, 'References') || this.getHeader(parent, 'In-Reply-To') || '';
    // Message-IDs in References are whitespace-separated and may arrive folded.
    const chain = new Set([...prior.split(/\s+/), messageId].filter(Boolean));
    return { to, subject, inReplyTo: messageId, references: [...chain] };
  }

  /** A base64url RFC 5322 plain-text message, as Gmail's `raw` field takes it. */
  private buildRawMessage(mail: {
    to: string;
    subject: string;
    body: string;
    cc?: string;
    bcc?: string;
    inReplyTo?: string;
    references?: string[];
  }): string {
    const lines = ['MIME-Version: 1.0', `To: ${mail.to}`];
    if (mail.cc) lines.push(`Cc: ${mail.cc}`);
    if (mail.bcc) lines.push(`Bcc: ${mail.bcc}`);
    lines.push(`Subject: ${encodeHeaderText(mail.subject)}`);
    if (mail.inReplyTo) lines.push(`In-Reply-To: ${mail.inReplyTo}`);
    // One id per folded line: a long conversation's chain would otherwise pass
    // the 998-character line limit (RFC 5322 2.1.1).
    if (mail.references?.length) lines.push(`References: ${mail.references.join('\r\n ')}`);
    lines.push('Content-Type: text/plain; charset=utf-8', '', mail.body);
    return this.base64UrlEncode(lines.join('\r\n'));
  }

  /** Keep each HTTP response bounded by one message, even for long threads. */
  private async loadThread(http: HttpClient, threadId: string): Promise<GmailThreadGetResponse | null> {
    const params = new URLSearchParams({ format: 'minimal', fields: 'id,historyId,messages(id)' });
    let index: { id: string; historyId: string; messages?: Array<{ id: string }> };
    try {
      index = await http.json(`${this.BASE_URL}/threads/${encodeURIComponent(threadId)}?${params}`);
    } catch (error) {
      if (error instanceof HttpStatusError && error.status === 404) return null;
      throw error;
    }
    if (index.id !== threadId || !index.messages?.length) throw new Error('Gmail returned a thread without valid identity or messages');
    const ids = index.messages.map(message => message.id);
    if (ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length) {
      throw new Error('Gmail returned malformed message identities');
    }
    const messages: GmailMessage[] = [];
    // Bound provider concurrency without serializing dozens of independent reads.
    for (let start = 0; start < ids.length; start += 4) {
      messages.push(...await Promise.all(ids.slice(start, start + 4).map(async id => {
        const message = await http.json<GmailMessage>(`${this.BASE_URL}/messages/${encodeURIComponent(id)}?format=full`);
        if (message.id !== id || message.threadId !== threadId || !message.payload) {
          throw new Error('Gmail returned malformed message identity or payload');
        }
        return message;
      })));
    }
    return { id: index.id, historyId: index.historyId, messages };
  }

  private feedScope(config: GmailConfig): string {
    const labels = Array.isArray(config.labels)
      ? config.labels.filter((label) => typeof label === 'string' && label.trim()).map((label) => label.trim())
      : [];
    return config.query?.trim() || (labels.length
      ? `{${labels.map((label) => `label:${label}`).join(' ')}}`
      : `label:${config.label || 'INBOX'}`);
  }

  private resolvePersonAttribution(
    messages: GmailMessage[],
    humanSendersOnly: boolean
  ): {
    replied: boolean;
    personRelevant: boolean;
    from: string;
    fromName: string | null;
    fromEmail: string | null;
  } {
    const sentMessages = messages.filter(isSentMessage);
    const draftMessages = messages.filter(isDraftMessage);
    const selfMessages = [...sentMessages, ...draftMessages];
    const selfAddresses = new Set(
      selfMessages
        .map((message) =>
          normalizeSelfEmail(this.parseFromHeader(this.getHeader(message, 'From') ?? '').email)
        )
        .filter(Boolean)
    );
    const isSelf = (email: string): boolean =>
      selfAddresses.has(normalizeSelfEmail(email));
    const inbound = messages
      // DRAFTs are self-authored (unsent) — never inbound counterparties.
      .filter((message) => !isSentMessage(message) && !isDraftMessage(message))
      .flatMap((message) => {
        const from = this.getHeader(message, 'From') ?? 'Unknown';
        const parsed = this.parseFromHeader(from);
        return parsed.email ? [{ from, name: parsed.name, email: parsed.email }] : [];
      })
      .filter((sender) => !isSelf(sender.email));

    // A SENT message with no parseable From leaves self-vs-counterparty
    // unknowable. It may still be stored in default mode, but must not drive
    // person creation or count a mailbox copy as a reply.
    const hasKnownSelf = sentMessages.length === 0 || selfAddresses.size > 0;
    const replied = sentMessages.length > 0 && hasKnownSelf && inbound.length > 0;
    let selected = humanSendersOnly
      ? inbound.find((sender) => isPersonRelevantSender(sender.email, sender.name, replied))
      : inbound[0];

    // Outbound-only fallback: no plausible human inbound sender, so look for a
    // plausible human RECIPIENT across every sent message's To+Cc — the first
    // sent message may target a role address while a human sits in Cc or on a
    // later sent message. `selectedSentMessage` remembers which message carried
    // the recipient so the broadcast-cap check counts that message, not the
    // first sent one.
    let selectedSentMessage: GmailMessage | undefined;
    if (!selected && humanSendersOnly && hasKnownSelf) {
      for (const sentMessage of sentMessages) {
        const recipient = this.parseAddressList(
          `${this.getHeader(sentMessage, 'To') ?? ''}, ${this.getHeader(sentMessage, 'Cc') ?? ''}`
        ).find(
          (sender) =>
            !isSelf(sender.email) &&
            isPersonRelevantSender(sender.email, sender.name, false)
        );
        if (recipient) {
          selected = recipient;
          selectedSentMessage = sentMessage;
          break;
        }
      }
    }

    const fromEmail = selected?.email ?? null;
    const fromName = selected?.name ?? null;
    const personRelevant = humanSendersOnly
      ? !!selected &&
        hasKnownSelf &&
        !this.isListThread(messages) &&
        (replied ||
          this.externalRecipientCount(selectedSentMessage, isSelf) <= BROADCAST_RECIPIENT_CAP)
      : replied &&
        !!selected &&
        isPersonRelevantSender(selected.email, selected.name, true) &&
        !this.isListThread(messages);

    return {
      replied,
      personRelevant,
      from: selected?.from ?? 'Unknown',
      fromName,
      fromEmail,
    };
  }

  private isListThread(messages: GmailMessage[]): boolean {
    return messages.some((message) => {
      if ((this.getHeader(message, 'List-Id') ?? '').trim()) return true;
      const precedence = (this.getHeader(message, 'Precedence') ?? '').trim().toLowerCase();
      return BULK_PRECEDENCE.has(precedence);
    });
  }

  private externalRecipientCount(
    message: GmailMessage | undefined,
    isSelf: (email: string) => boolean
  ): number {
    if (!message) return 0;
    const recipients = [
      ...this.parseAddressList(this.getHeader(message, 'To')),
      ...this.parseAddressList(this.getHeader(message, 'Cc')),
    ];
    return new Set(
      recipients
        .map((recipient) => normalizeEmail(recipient.email))
        .filter((email) => email && !isSelf(email))
    ).size;
  }

  /** Split an RFC 5322 address list without splitting quoted display names. */
  private parseAddressList(
    raw: string | undefined
  ): Array<{ from: string; name: string | null; email: string }> {
    if (!raw?.trim()) return [];
    const parts: string[] = [];
    let current = '';
    let inQuotes = false;
    let inAngle = false;
    for (const char of raw) {
      if (char === '"') inQuotes = !inQuotes;
      else if (char === '<' && !inQuotes) inAngle = true;
      else if (char === '>' && !inQuotes) inAngle = false;
      if (char === ',' && !inQuotes && !inAngle) {
        parts.push(current);
        current = '';
      } else {
        current += char;
      }
    }
    parts.push(current);
    return parts.flatMap((part) => {
      const from = part.trim();
      const parsed = this.parseFromHeader(from);
      return parsed.email ? [{ from, name: parsed.name, email: parsed.email }] : [];
    });
  }

  private getHeader(message: GmailMessage, name: string): string | undefined {
    const header = message.payload.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase());
    return header?.value;
  }

  /**
   * Parse an RFC 5322 From header into display name and email address.
   * Accepts: "Name <addr@host>", "<addr@host>", "addr@host", or quoted names.
   */
  private parseFromHeader(raw: string): { name: string | null; email: string | null } {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === 'Unknown') return { name: null, email: null };

    const angleMatch = trimmed.match(/^(.*?)<([^>]+)>\s*$/);
    if (angleMatch) {
      const name = angleMatch[1].trim().replace(/^"|"$/g, '').trim();
      const email = angleMatch[2].trim();
      return { name: name || null, email: email || null };
    }

    if (trimmed.includes('@') && !trimmed.includes(' ')) {
      return { name: null, email: trimmed };
    }

    return { name: trimmed, email: null };
  }

  private readonly emailBodyConverter = createEmailBodyConverter();

  /**
   * List a message's attachment parts so an agent can name one.
   *
   * Gmail models an attachment as a leaf MIME part carrying a `filename` and a
   * `body.attachmentId`. The walk mirrors `extractBody`'s, but keeps exactly
   * what that one discards: a part with a filename is skipped there as "not
   * body text", which is precisely what makes it an attachment here.
   *
   * Inline parts (an embedded signature image) are included by default: they
   * are real bytes an agent may want. `filesOnly` drops them for the event's
   * file list, where a signature logo on every mail would bury the invoice.
   */
  private collectAttachments(
    payload: GmailMessagePayload,
    { filesOnly = false }: { filesOnly?: boolean } = {}
  ): Array<{ attachment_id: string; filename: string; mime_type: string; size_bytes: number }> {
    const found: Array<{
      attachment_id: string;
      filename: string;
      mime_type: string;
      size_bytes: number;
    }> = [];
    const walk = (part: GmailMessagePayload): void => {
      if (part.body?.attachmentId && part.filename && !(filesOnly && this.isEmbeddedImage(part))) {
        found.push({
          attachment_id: part.body.attachmentId,
          filename: part.filename,
          mime_type: part.mimeType,
          size_bytes: part.body.size ?? 0,
        });
      }
      for (const child of part.parts ?? []) walk(child);
    };
    walk(payload);
    return found;
  }

  /**
   * An image the HTML body draws, not a file the sender attached.
   *
   * Such parts are marked inline, or carry a Content-ID for the body's `cid:`
   * reference with no disposition at all. Gmail also stamps a Content-ID on
   * ordinary attachments, so a part declared `attachment` always counts as a
   * file. Only images are dropped: some clients send a dropped-in PDF inline,
   * and it is still the document the mail is about.
   */
  private isEmbeddedImage(part: GmailMessagePayload): boolean {
    if (!part.mimeType.toLowerCase().startsWith('image/')) return false;
    const header = (name: string) => part.headers?.find((h) => h.name.toLowerCase() === name)?.value;
    const disposition = header('content-disposition')?.split(';', 1)[0].trim().toLowerCase();
    if (disposition === 'inline') return true;
    return !disposition && header('content-id') !== undefined;
  }

  /**
   * Download one attachment's bytes and publish them.
   *
   * Gmail returns the bytes base64url-encoded inside a JSON envelope rather
   * than as a body, and carries no filename or media type on that response —
   * both live on the MIME part, which is why `get_thread` reports them and why
   * they can be passed back in here.
   */
  private async downloadAttachment(
    http: HttpClient,
    input: Record<string, unknown>
  ): Promise<ActionResult> {
    const messageId = input.message_id as string;
    const attachmentId = input.attachment_id as string;
    if (!messageId) return { success: false, error: 'message_id is required.' };
    if (!attachmentId) return { success: false, error: 'attachment_id is required.' };

    const envelope = await http.json<{ data?: string; size?: number }>(
      `${this.BASE_URL}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`
    );
    const filename = (input.filename as string) || attachmentId;
    const mimeType = (input.mime_type as string) || 'application/octet-stream';

    // Gmail has no size endpoint, so the base64 string is already in hand by
    // the time the declared size can be read. Refusing here still keeps the
    // decoded bytes and the base64 copy `fileDownloadOutput` re-encodes from
    // ever existing alongside it — three copies of the file is the OOM.
    const declaredTooBig = downloadSizeError(envelope.size, filename);
    if (declaredTooBig) return { success: false, error: declaredTooBig };

    if (!envelope.data) {
      return { success: false, error: `Gmail attachment ${filename} returned no data.` };
    }

    // Gmail uses base64URL (RFC 4648 §5); Buffer's 'base64' decoder accepts
    // both alphabets, so no translation is needed.
    const bytes = Buffer.from(envelope.data, 'base64');
    if (bytes.length === 0) {
      return { success: false, error: `Gmail attachment ${filename} is empty.` };
    }
    // Gmail's `size` is the decoded length, but it is advisory: an attachment
    // that omits it only reveals its real size here.
    const receivedTooBig = downloadSizeError(bytes.length, filename);
    if (receivedTooBig) return { success: false, error: receivedTooBig };

    return {
      success: true,
      output: {
        message_id: messageId,
        attachment_id: attachmentId,
        name: filename,
        mime_type: mimeType,
        ...fileDownloadOutput({
          bytes,
          filename,
          mimeType,
          inlineMaxBytes: inlineContentBudget(input.inline_max_bytes),
        }),
      },
    };
  }

  private async extractBody(
    payload: GmailMessagePayload,
    http: HttpClient,
    messageId: string,
    readableHtml = false
  ): Promise<string> {
    const disposition = payload.headers?.find((h) => h.name.toLowerCase() === 'content-disposition')
      ?.value.split(';', 1)[0].trim().toLowerCase();
    // Explicit inline parts can have filenames. Other declared dispositions
    // (including extensions) are attachments; otherwise use the filename hint.
    if (disposition !== 'inline' && (disposition || payload.filename)) return '';
    const mimeType = payload.mimeType.toLowerCase();
    if (payload.parts?.length) {
      // Only multipart/alternative contains equivalent versions. Mixed parts
      // are separate sections and must all be retained in their original order.
      const isAlternative = mimeType === 'multipart/alternative';
      const parts = isAlternative
        ? [
            ...payload.parts.filter((part) => part.mimeType.toLowerCase() === 'text/plain'),
            ...payload.parts.filter((part) => part.mimeType.toLowerCase() !== 'text/plain'),
          ]
        : payload.parts;
      const sections: string[] = [];
      for (const part of parts) {
        const text = await this.extractBody(part, http, messageId, readableHtml);
        if (!text) continue;
        if (isAlternative) return text;
        sections.push(text);
      }
      return sections.join('\n\n');
    }
    if (mimeType !== 'text/plain' && mimeType !== 'text/html') return '';
    let text = '';
    if (payload.body?.data) {
      text = this.base64UrlDecode(payload.body.data, payload, messageId);
    } else if (payload.body?.attachmentId) {
      // Gmail may externalize the body itself, even under format=full. A
      // failed fetch must not silently replace that body with its alternative.
      const body = await http.json<{ data?: string }>(`${this.BASE_URL}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(payload.body.attachmentId)}`);
      if (typeof body.data !== 'string') throw new Error('Gmail returned a message body without data');
      text = this.base64UrlDecode(body.data, payload, messageId);
    }
    if (!text && payload.body?.size) throw new Error('Gmail returned a nonempty message body without data');
    // Convert each HTML leaf after charset decoding, preserving plain parts,
    // multipart ordering and the get_thread operation's original body format.
    if (readableHtml && mimeType === 'text/html') text = this.emailBodyConverter.turndown(text);
    // An empty plain-text alternative must not hide a readable HTML body.
    return text.trim() ? text : '';
  }

  private base64UrlDecode(data: string, payload: GmailMessagePayload, messageId: string): string {
    const padded = data.replace(/-/g, '+').replace(/_/g, '/');
    const contentType = payload.headers?.find((header) => header.name.toLowerCase() === 'content-type')?.value;
    const charset = contentType?.match(/;\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]+))/i);
    const encoding = (charset?.[1] ?? charset?.[2] ?? charset?.[3] ?? 'utf-8').trim();
    // MIME bodies contain bytes in the part's declared charset. Invalid bytes
    // or unsupported labels must fail the read instead of persisting corruption.
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(Buffer.from(padded, 'base64'));
    } catch (cause) {
      throw new GmailBodyDecodeError(messageId, encoding, cause);
    }
  }

  private base64UrlEncode(str: string): string {
    const encoded = Buffer.from(str, 'utf-8').toString('base64');
    return encoded.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  private createClient(token: string): HttpClient {
    return createHttpClient({ token, errorPrefix: 'Gmail API' });
  }
}

// ---------------------------------------------------------------------------
// Person-relevance heuristic
// ---------------------------------------------------------------------------

const BULK_PRECEDENCE = new Set(['bulk', 'list', 'junk']);
const BROADCAST_RECIPIENT_CAP = 3;
const isSentMessage = (message: GmailMessage): boolean =>
  (message.labelIds ?? []).includes('SENT');
const isDraftMessage = (message: GmailMessage): boolean =>
  (message.labelIds ?? []).includes('DRAFT');

/**
 * Header text as RFC 2047 `=?UTF-8?B?...?=` words unless it is printable
 * ASCII. Each word holds at most 45 UTF-8 bytes (72 characters encoded, under
 * the 75 limit) and never splits a character, since decoders read each word
 * on its own; words are folded onto continuation lines.
 */
function encodeHeaderText(text: string): string {
  if ([...text].every((char) => char >= ' ' && char <= '~')) return text;
  const words: string[] = [];
  let word = '';
  for (const char of text) {
    if (word && Buffer.byteLength(word + char, 'utf-8') > 45) {
      words.push(word);
      word = '';
    }
    word += char;
  }
  if (word) words.push(word);
  return words.map((part) => `=?UTF-8?B?${Buffer.from(part, 'utf-8').toString('base64')}?=`).join('\r\n ');
}
const normalizeEmail = (email: string | null | undefined): string =>
  (email ?? '').trim().toLowerCase();
/**
 * Canonicalize an address for SELF-detection (the mailbox owner): lowercase
 * plus Gmail/Workspace `+tag` removal, so `me+archive@example.com` counts as
 * the same mailbox as `me@example.com`. Only for self-vs-counterparty
 * comparison — the event's from_email identity is kept verbatim.
 */
const normalizeSelfEmail = (email: string | null | undefined): string => {
  const normalized = normalizeEmail(email);
  const at = normalized.lastIndexOf('@');
  if (at <= 0) return normalized;
  const local = normalized.slice(0, at).split('+', 1)[0];
  return `${local}@${normalized.slice(at + 1)}`;
};

/**
 * Local-parts that are almost never a human counterparty: automated/system
 * addresses (no-reply, bounce, mailer-daemon) and shared brand inboxes
 * (info@, marketing@, support@, hello@, …). Matched against the lowercased
 * local part of the From address.
 */
const AUTOMATED_LOCAL_PARTS = /^(?:no[._-]?reply|do[._-]?not[._-]?reply|donotreply|noreply|no\.reply|bounce|mailer[._-]?daemon|postmaster|abuse|notif(?:ications?|y)?|alert(?:s)?|support|team|info|news(?:letter)?s?|market(?:ing)?s?|contact(?:s)?|update(?:s)?|jobs|careers|press|media|event(?:s)?|webmaster|automated|robot|hello|sales|billing|accounts|security|admin|root)$/;

/**
 * Consumer mail providers — a bare address here is overwhelmingly a personal
 * mailbox even without a display name or a replied thread.
 */
const CONSUMER_MAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'yahoo.com',
  'ymail.com',
  'proton.me',
  'protonmail.com',
  'fastmail.com',
  'zoho.com',
  'mail.com',
  'aol.com',
]);

/**
 * A display name that looks like a person's name: two or more capitalized
 * words ("John Smith", "Ana-Maria O'Brien"). Single-word brands ("LinkedIn",
 * "Spotify") and lowercase handles fail this, so a non-consumer corporate
 * sender needs a human-looking name to clear the bar.
 */
const HUMAN_NAME_RE = /^[A-ZÀ-Ý][a-zà-ÿ]+(?:[ '\u2019-][A-ZÀ-Ý][a-zà-ÿ]+)+$/;

/**
 * Address eligibility for person minting in both feed modes. Role/system
 * mailboxes never qualify. A replied non-role address qualifies directly;
 * human_senders_only also admits unreplied addresses with a consumer-mail
 * domain or a human-looking display name. Thread-level gates apply separately.
 */
export function isPersonRelevantSender(
  email: string | null | undefined,
  name: string | null | undefined,
  replied: boolean
): boolean {
  if (!email) return false;
  if (email.indexOf('@') !== email.lastIndexOf('@')) return false;
  const at = email.lastIndexOf('@');
  if (at <= 0) return false;
  const local = email.slice(0, at).trim().toLowerCase();
  const domain = email.slice(at + 1).trim().toLowerCase();
  const baseLocal = local.split('+', 1)[0];
  if (!local || !domain || AUTOMATED_LOCAL_PARTS.test(baseLocal)) return false;
  if (replied) return true;
  if (CONSUMER_MAIL_DOMAINS.has(domain)) return true;
  if (!name) return false;
  return HUMAN_NAME_RE.test(name.trim());
}
