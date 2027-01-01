/**
 * Reddit Connector (V1 runtime)
 *
 * Fetches posts and comments from Reddit subreddits or search queries, the
 * connected user's home feed, and inbox notification references. Supports
 * both authenticated (OAuth) and unauthenticated (public JSON API) modes.
 * Prepares comments in the paired browser for the user to submit.
 */

import {
  type ActionContext,
  type ActionResult,
  type RuntimeConnectorDefinition,
  ConnectorRuntime,
  calculateEngagementScore,
  createHttpClient,
  type EventEnvelope,
  type FeedReadContext,
  type FeedReadResult,
  HttpStatusError,
  paginateByCursor,
  sleep,
  type SyncContext,
  type SyncResult,
} from '@lobu/connector-sdk';
import addFormats from 'ajv-formats';
import { refusalResult } from './action-refusal.js';
import { prepareRedditComment } from './reddit-drafts.js';
import { REDDIT_ORIGIN } from './reddit-draft-program.js';
import {
  boundedReplyTree,
  maxRepliesPerPost,
  type ReplyCounts,
  type ReplySyncLimits,
  readReplyCounts,
  readReplySyncLimits,
  replyCountsCheckpoint,
  replyPhaseDeadline,
  replySyncConfigProperties,
  selectReplyPosts,
  withinReplyBudget,
} from './reply-sync';

// ---------------------------------------------------------------------------
// Reddit API types
// ---------------------------------------------------------------------------

interface RedditImageSource {
  url?: string;
  width?: number;
  height?: number;
}

/** One `media_metadata` entry; `s` is the full-size picture, absent if processing failed. */
interface RedditGalleryMedia {
  s?: { u?: string; gif?: string; x?: number; y?: number };
}

interface RedditPost {
  name: string;
  id: string;
  title: string;
  selftext: string;
  author: string;
  permalink: string;
  url: string;
  created_utc: number;
  score: number;
  ups: number;
  num_comments: number;
  upvote_ratio: number;
  is_self: boolean;
  domain: string;
  subreddit: string;
  crosspost_parent?: string;
  thumbnail?: string;
  over_18?: boolean;
  spoiler?: boolean;
  /** The post's community, present because the listing asks for `sr_detail`. */
  sr_detail?: { community_icon?: string; icon_img?: string } | null;
  gallery_data?: { items?: Array<{ media_id: string }> } | null;
  media_metadata?: Record<string, RedditGalleryMedia> | null;
  preview?: { images?: Array<{ source?: RedditImageSource }> };
}

interface RedditComment {
  link_title?: string;
  name: string;
  id: string;
  body: string;
  author: string;
  permalink: string;
  created_utc: number;
  score: number;
  ups: number;
  parent_id: string;
  link_id: string;
  subreddit: string;
  stickied?: boolean;
}

/** A node of a `/comments/:id` tree: a comment (t1) or a `more` stub. */
interface RedditCommentNode {
  kind: string;
  data: RedditComment & {
    replies?: '' | { data?: { children?: RedditCommentNode[] } };
  };
}

interface RedditListingResponse {
  data: {
    children: Array<{
      kind: string;
      data: RedditPost & RedditComment;
    }>;
    after: string | null;
  };
}

interface RedditCheckpoint {
  last_timestamp?: string;
  pagination_token?: string;
  pagination_cutoff?: string;
  inbox_head?: string | null;
  reply_counts?: ReplyCounts;
}

interface RedditInboxItem {
  kind: string;
  data: {
    name: string;
    author?: string | null;
    subject?: string;
    body?: string;
    context?: string;
    created_utc: number;
    new?: boolean;
  };
}

interface RedditInboxListing {
  data: { children: RedditInboxItem[]; after: string | null };
}

function inboxUrl(item: RedditInboxItem): string {
  const fallback = `https://www.reddit.com/message/messages/${encodeURIComponent(item.data.name.slice(3))}`;
  if (!item.data.context) return fallback;
  try {
    const url = new URL(item.data.context, 'https://www.reddit.com');
    return url.origin === 'https://www.reddit.com' ? url.href : fallback;
  } catch {
    return fallback;
  }
}

// Use the gateway's URI format check: WHATWG URL parsing also accepts non-URI characters.
const isUri = addFormats.get('uri') as (value: string) => boolean;

const ESCAPED_CHARACTERS: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>' };

/**
 * Read a URL from a listing. Reddit escapes `&`, `<` and `>` in every string
 * unless asked for raw_json, which would also change the stored post text, so
 * only URLs are decoded. Metadata declares these fields `format: uri`; one bad
 * value rejects the whole batch.
 */
function httpUrl(value: string | undefined): string | undefined {
  const url = value?.replace(/&(?:amp|lt|gt);/g, (escaped) => ESCAPED_CHARACTERS[escaped]);
  if (!url || !isUri(url) || !URL.canParse(url)) return undefined;
  const { protocol } = new URL(url);
  return protocol === 'http:' || protocol === 'https:' ? url : undefined;
}

/**
 * The pictures of a post: its gallery in order, else its preview, else the
 * linked picture itself. Adult and spoiler posts get none, because Reddit hides
 * those behind a click and an attachment is shown as is.
 */
function postImages(post: RedditPost): Array<Record<string, unknown>> {
  if (post.over_18 || post.spoiler) return [];
  const gallery = (post.gallery_data?.items ?? []).map(({ media_id }): RedditImageSource => {
    const full = post.media_metadata?.[media_id]?.s;
    return { url: full?.u ?? full?.gif, width: full?.x, height: full?.y };
  });
  const single =
    post.preview?.images?.[0]?.source ??
    (post.domain === 'i.redd.it' ? { url: post.url } : undefined);
  const sources = gallery.length > 0 ? gallery : single ? [single] : [];
  return sources.flatMap(({ url: rawUrl, width, height }) => {
    const url = httpUrl(rawUrl);
    return url ? [{ kind: 'image', url, ...(width && { width }), ...(height && { height }) }] : [];
  });
}

/** Declared by every feed that stores posts, so overlapping feeds agree. */
const SUBREDDIT_ICON_SCHEMA = {
  type: 'string',
  format: 'uri',
  description: "The community's icon. Reddit listings do not carry the author's photo.",
} as const;

const REDDIT_POST_READ_COLUMNS = [
  { name: 'id', type: 'string' },
  { name: 'title', type: 'string' },
  { name: 'text', type: 'string' },
  { name: 'author', type: 'string' },
  { name: 'subreddit', type: 'string' },
  { name: 'url', type: 'string' },
  { name: 'created_at', type: 'timestamp' },
  { name: 'score', type: 'number' },
  { name: 'num_comments', type: 'number' },
  { name: 'upvote_ratio', type: 'number' },
  { name: 'is_self', type: 'boolean' },
  { name: 'domain', type: 'string' },
  { name: 'link_url', type: 'string' },
];

const REDDIT_COMMENT_READ_COLUMNS = [
  { name: 'id', type: 'string' },
  { name: 'text', type: 'string' },
  { name: 'author', type: 'string' },
  { name: 'subreddit', type: 'string' },
  { name: 'url', type: 'string' },
  { name: 'created_at', type: 'timestamp' },
  { name: 'score', type: 'number' },
  { name: 'parent_id', type: 'string' },
  { name: 'link_id', type: 'string' },
];

// ---------------------------------------------------------------------------
// Connector
// ---------------------------------------------------------------------------

export default class RedditConnector extends ConnectorRuntime {
  readonly definition: RuntimeConnectorDefinition = {
    key: 'reddit',
    name: 'Reddit',
    description:
      "Fetches posts and comments from Reddit subreddits or search queries, the connected user's home feed, and inbox notification references. Reads saved and upvoted topics on request. Prepares comments in the paired Lobu Chrome extension for the user to submit.",
    version: '1.9.0',
    faviconDomain: 'reddit.com',
    browser: {
      authMethods: ['browser'],
      origins: [REDDIT_ORIGIN],
      accountProbe: {
        url: `${REDDIT_ORIGIN}/`,
        // The account id is permanent. Signed out, Reddit answers 200 without one.
        expression: `(async () => {
          const response = await fetch('/api/me.json', { credentials: 'include' });
          if (!response.ok) throw new Error('Reddit account check failed (HTTP ' + response.status + ')');
          const { data } = await response.json();
          return data?.id ? { accountId: 't2_' + data.id, displayName: data.name } : null;
        })()`,
      },
    },
    authSchema: {
      methods: [
        {
          type: 'oauth',
          provider: 'reddit',
          requiredScopes: ['identity', 'read', 'history'],
          // Explicit reconnect requests for new scopes use method optionalScopes.
          optionalScopes: ['privatemessages'],
          loginScopes: ['identity'],
          setupInstructions:
            'Create a Reddit app at https://www.reddit.com/prefs/apps — choose "web app" as the type. Set the redirect URI to {{redirect_uri}}, then copy the client ID and secret below.',
        },
        {
          type: 'browser',
          mode: 'live',
        },
        {
          type: 'none',
        },
      ],
    },
    feeds: {
      saved: {
        key: 'saved',
        name: 'Saved topics',
        description: 'Read topics from the connected account’s saved posts and comments on demand. Excludes the account’s own items.',
        userManaged: true,
        requiredScopes: ['identity', 'history'],
        read: (ctx) => this.readTopics(ctx, 'saved'),
      },
      upvoted: {
        key: 'upvoted',
        name: 'Upvoted topics',
        description: 'Read topics from the connected account’s upvotes on demand. Excludes the account’s own items.',
        userManaged: true,
        requiredScopes: ['identity', 'history'],
        read: (ctx) => this.readTopics(ctx, 'upvoted'),
      },
      inbox: {
        key: 'inbox',
        name: 'Inbox notifications',
        description:
          'Capture metadata-only references to the OAuth inbox (comment/post replies, mentions and legacy private messages exposed by Reddit). Read original bodies explicitly from the source. Does not mark messages read. Chat, reactions and the modern notification bell are not covered by this API.',
        requiredScopes: ['privatemessages'],
        sync: (ctx) => this.syncInbox(ctx),
        read: (ctx) => this.readInbox(ctx),
        eventKinds: {
          inbox_notification: {
            description: 'A source reference to an item in the Reddit OAuth inbox',
            metadataSchema: {
              type: 'object',
              properties: {
                source_id: { type: 'string' },
                source_kind: { type: 'string' },
                category: { type: 'string' },
              },
              required: ['source_id', 'source_kind', 'category'],
            },
          },
        },
      },
      posts: {
        key: 'posts',
        name: 'Posts',
        sync: (ctx) => this.syncFeed(ctx),
        read: (ctx) => this.readFeed(ctx),
        readWindowAxis: 'created_at',
        description:
          'Fetch posts from subreddits or search queries. Posts can sync into memory or be read live without persisting events.',
        displayNameTemplate: 'r/{subreddit} posts',
        configSchema: {
          type: 'object',
          properties: {
            subreddit: {
              type: 'string',
              description: 'Subreddit name without r/ prefix (e.g., "programming").',
            },
            search_terms: {
              type: 'string',
              description: 'Search terms to query across Reddit.',
            },
            lookback_days: {
              type: 'integer',
              minimum: 1,
              maximum: 730,
              default: 365,
              description: 'Number of days to look back for historical data.',
            },
          },
        },
        eventKinds: {
          post: {
            description: 'A Reddit post (self-post or link)',
            metadataSchema: {
              type: 'object',
              properties: {
                subreddit: { type: 'string' },
                subreddit_icon_url: SUBREDDIT_ICON_SCHEMA,
                score: { type: 'number', description: 'Reddit score (upvotes - downvotes)' },
                num_comments: { type: 'number' },
                upvote_ratio: { type: 'number' },
                is_self: {
                  type: 'boolean',
                  description: 'True for text posts, false for link/media posts',
                },
                domain: {
                  type: 'string',
                  description: 'Content domain (e.g., "i.redd.it", "self.programming")',
                },
                thumbnail: { type: 'string', format: 'uri', description: 'Preview thumbnail URL' },
                media_url: {
                  type: 'string',
                  format: 'uri',
                  description: 'Linked content URL for non-self posts (image, video, article)',
                },
              },
            },
          },
        },
      },
      comments: {
        key: 'comments',
        name: 'Comments',
        sync: (ctx) => this.syncFeed(ctx),
        read: (ctx) => this.readFeed(ctx),
        readWindowAxis: 'created_at',
        description:
          'Fetch comments from subreddits. Comments can sync into memory or be read live without persisting events.',
        displayNameTemplate: 'r/{subreddit} comments',
        configSchema: {
          type: 'object',
          properties: {
            subreddit: {
              type: 'string',
              description: 'Subreddit name without r/ prefix (e.g., "programming").',
            },
            lookback_days: {
              type: 'integer',
              minimum: 1,
              maximum: 730,
              default: 365,
              description: 'Number of days to look back for historical data.',
            },
          },
        },
        eventKinds: {
          comment: {
            description: 'A Reddit comment',
            metadataSchema: {
              type: 'object',
              properties: {
                subreddit: { type: 'string' },
                score: { type: 'number', description: 'Reddit score (upvotes - downvotes)' },
              },
            },
          },
        },
      },
      user_activity: {
        key: 'user_activity',
        name: 'User activity',
        sync: (ctx) => this.syncFeed(ctx),
        description:
          "Fetch a Reddit user's posts and comments interleaved. Defaults to the connected user.",
        displayNameTemplate: 'u/{username} activity',
        configSchema: {
          type: 'object',
          properties: {
            username: {
              type: 'string',
              description:
                "Reddit username without u/ prefix. Leave empty to use the connected account's identity.",
            },
            lookback_days: {
              type: 'integer',
              minimum: 1,
              maximum: 730,
              default: 365,
              description: 'Number of days to look back for historical activity.',
            },
          },
        },
        eventKinds: {
          post: {
            description: 'A Reddit post authored by the user',
            metadataSchema: {
              type: 'object',
              properties: {
                subreddit: { type: 'string' },
                subreddit_icon_url: SUBREDDIT_ICON_SCHEMA,
                score: { type: 'number', description: 'Reddit score (upvotes - downvotes)' },
                num_comments: { type: 'number' },
                upvote_ratio: { type: 'number' },
                is_self: { type: 'boolean' },
                domain: { type: 'string' },
              },
            },
          },
          comment: {
            description: 'A Reddit comment authored by the user',
            metadataSchema: {
              type: 'object',
              properties: {
                subreddit: { type: 'string' },
                score: { type: 'number', description: 'Reddit score (upvotes - downvotes)' },
              },
            },
          },
        },
      },
      home_feed: {
        key: 'home_feed',
        name: 'Home feed',
        sync: (ctx) => this.syncFeed(ctx),
        description:
          "Fetch the connected user's personalized home feed (Best). Requires user OAuth.",
        displayNameTemplate: 'Reddit home feed',
        configSchema: {
          type: 'object',
          properties: {
            lookback_days: {
              type: 'integer',
              minimum: 1,
              maximum: 30,
              default: 7,
              description: 'Skip home feed posts older than this many days.',
            },
            // Replies are stored as `comment` events exactly as the comments
            // feed stores them (origin_parent_id = the post or the comment
            // answered). Defaults: 5 posts per sync, 10 top-level replies,
            // 2 nested replies each, 2 levels, re-fetch after 50 new
            // comments — at most 150 replies per sync.
            ...replySyncConfigProperties,
          },
        },
        eventKinds: {
          post: {
            description: "A Reddit post from the connected user's home feed",
            metadataSchema: {
              type: 'object',
              properties: {
                subreddit: { type: 'string' },
                subreddit_icon_url: SUBREDDIT_ICON_SCHEMA,
                score: { type: 'number', description: 'Reddit score (upvotes - downvotes)' },
                num_comments: { type: 'number' },
                upvote_ratio: { type: 'number' },
                is_self: { type: 'boolean' },
                domain: { type: 'string' },
                thumbnail: { type: 'string', format: 'uri', description: 'Preview thumbnail URL' },
                media_url: {
                  type: 'string',
                  format: 'uri',
                  description: 'Linked content URL for non-self posts (image, video, article)',
                },
              },
            },
          },
          comment: {
            description: 'A Reddit comment on a home feed post',
            metadataSchema: {
              type: 'object',
              properties: {
                subreddit: { type: 'string' },
                score: { type: 'number', description: 'Reddit score (upvotes - downvotes)' },
              },
            },
          },
        },
      },
    },
    actions: {
      prepare_comment: {
        key: 'prepare_comment',
        name: 'Prepare comment',
        kind: 'write',
        description:
          "Prepare a comment on a Reddit thread, or a reply to one comment, for the user to submit. Execute with activation: { kind: 'page_visit', urls: [url] }. When the user opens that exact link, fill its empty comment box. The user clicks Comment. Never submits or overwrites text already in the box.",
        annotations: {
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: false,
        },
        inputSchema: {
          type: 'object',
          required: ['url', 'body'],
          additionalProperties: false,
          properties: {
            url: {
              type: 'string',
              format: 'uri',
              description:
                'The link Reddit shows for the thread (https://www.reddit.com/r/<subreddit>/comments/<post>/<title>/) or for the comment to reply to (https://www.reddit.com/r/<subreddit>/comments/<post>/comment/<comment>/). Use the www host, the trailing slash and no query string, or the opened page will not match.',
            },
            body: {
              type: 'string',
              minLength: 1,
              maxLength: 10000,
              'x-multiline': true,
              description: 'Plain text. Line breaks are kept; Markdown is not formatted.',
            },
            reason: {
              type: 'string',
              description: 'Why this is worth answering, shown above the draft.',
            },
            banner: {
              type: 'boolean',
              default: true,
              description: 'Show the note above the draft.',
            },
          },
        },
      },
    },
  };

  private readonly MAX_PAGES = 10;
  private readonly RATE_LIMIT_MS = 1000;
  // Wall-clock budget for fetching home feed replies in one sync.
  private readonly REPLY_PHASE_BUDGET_MS = 60_000;
  private readonly USER_AGENT = 'Lobu-Connector/1.0.0';

  private async inboxPage(
    ctx: Pick<FeedReadContext, 'credentials'>,
    after?: string,
    limit = 100,
  ): Promise<RedditInboxListing['data']> {
    const token = ctx.credentials?.accessToken;
    if (!token) throw new Error('Reddit inbox requires user OAuth with the privatemessages scope.');
    const params = new URLSearchParams({ limit: String(limit), mark: 'false', raw_json: '1' });
    if (after) params.set('after', after);
    const http = createHttpClient({ token, headers: { 'User-Agent': this.USER_AGENT }, errorPrefix: 'Reddit inbox' });
    const response = await http.get<RedditInboxListing>(`https://oauth.reddit.com/message/inbox?${params}`);
    // An access/error page must not be mistaken for an exhausted inbox.
    if (!response.data || !Array.isArray(response.data.children)
      || !(response.data.after === null || typeof response.data.after === 'string')) {
      throw new Error('Reddit returned an invalid inbox listing.');
    }
    for (const item of response.data.children) {
      if (!item.data || !/^t[14]_[A-Za-z0-9]+$/.test(item.data.name)
        || !item.data.name.startsWith(`${item.kind}_`)
        || !Number.isFinite(item.data.created_utc)) {
        throw new Error('Reddit returned an invalid inbox item identity or date.');
      }
    }
    return response.data;
  }

  private async readTopics(ctx: FeedReadContext, listing: 'saved' | 'upvoted'): Promise<FeedReadResult> {
    const token = ctx.credentials?.accessToken;
    if (!token) throw new Error('Reddit topics require user OAuth with identity and history scopes.');
    if (ctx.window || ctx.query || ctx.match || (ctx.offset ?? 0) > 0 || ctx.sort) {
      throw new Error('Reddit topic reads support cursor pagination only.');
    }
    // Never let feed configuration select another user's history.
    const owner = await this.connectedUsername(token);
    const http = createHttpClient({ token, headers: { 'User-Agent': this.USER_AGENT }, errorPrefix: 'Reddit topics' });
    const limit = Math.max(1, Math.min(100, Math.trunc(ctx.limit ?? 25)));
    const params = new URLSearchParams({ limit: String(limit), raw_json: '1' });
    if (ctx.cursor) params.set('after', ctx.cursor);
    const { data } = await http.get<RedditListingResponse>(
      `https://oauth.reddit.com/user/${encodeURIComponent(owner)}/${listing}?${params}`
    );
    if (!Array.isArray(data?.children) || !(data.after === null || typeof data.after === 'string')) {
      throw new Error('Invalid Reddit topic listing.');
    }
    if (data.after && data.after === ctx.cursor) throw new Error('Reddit topic cursor did not advance.');
    // Reddit automatically upvotes one's own contributions. A listing can
    // yield no other authors on this page while still having a continuation.
    const rows = [];
    for (const { kind, data: item } of data.children.slice(0, limit)) {
      if (kind !== 't1' && kind !== 't3') continue;
      if (!item?.name || !item.subreddit || !item.author || item.author.toLowerCase() === owner.toLowerCase()) continue;
      const title = kind === 't3' ? item.title : item.link_title;
      rows.push({ id: item.name, subreddit: item.subreddit, title: title ?? null });
    }
    return { rows, nextCursor: data.after ?? undefined, hasMore: Boolean(data.after) };
  }

  private async readInbox(ctx: FeedReadContext): Promise<FeedReadResult> {
    if (ctx.window || ctx.query || ctx.match || (ctx.offset ?? 0) > 0 || ctx.sort) {
      throw new Error('Reddit inbox reads support cursor pagination only; query, window, match, offset and sort are unsupported.');
    }
    const page = await this.inboxPage(ctx, ctx.cursor, Math.max(1, Math.min(100, Math.trunc(ctx.limit ?? 25))));
    if (page.after && page.after === ctx.cursor) throw new Error('Reddit inbox cursor did not advance.');
    return {
      rows: page.children.map(item => ({
        id: item.data.name, kind: item.kind, subject: item.data.subject ?? null,
        body: item.data.body ?? null, author: item.data.author ?? null,
        occurred_at: new Date(item.data.created_utc * 1000).toISOString(),
        unread: item.data.new ?? null, url: inboxUrl(item),
      })),
      nextCursor: page.after ?? undefined,
    };
  }

  private async syncInbox(ctx: SyncContext): Promise<SyncResult> {
    const saved = (ctx.checkpoint?.pagination_token as string | undefined) ?? undefined;
    const previousHead = ctx.checkpoint?.inbox_head;
    let head: string | undefined;
    let catchingUp = !!saved;
    const seenCursors = new Set<string>();
    const seenItems = new Set<string>();
    const events: EventEnvelope[] = [];
    let after: string | undefined;
    let exhausted = false;
    // Old checkpoints have no evidence that the refreshed head meets the tail.
    // Rewalk from the head instead of skipping an unobserved arrival interval.
    let cursorReset = !!saved && !previousHead;
    for (let page = 0; page < this.MAX_PAGES; page++) {
      if (page) await sleep(this.RATE_LIMIT_MS);
      if (after) seenCursors.add(after);
      let listing: RedditInboxListing['data'];
      try {
        listing = await this.inboxPage(ctx, after);
      } catch (error) {
        // A deleted saved anchor must not wedge capture indefinitely. Rewalk
        // the retained inbox once; auth, permission and quota failures propagate.
        if (!cursorReset && after && after === saved && error instanceof HttpStatusError
          && [400, 404].includes(error.status)) {
          cursorReset = true;
          after = undefined;
          seenCursors.clear();
          continue;
        }
        throw error;
      }
      head ??= listing.children[0]?.data.name;
      for (const item of listing.children) {
        if (seenItems.has(item.data.name)) continue;
        seenItems.add(item.data.name);
        const category = item.kind === 't4' ? 'private_message' : 'comment_notification';
        events.push({
          origin_id: `reddit_inbox_${item.data.name}`, origin_type: 'inbox_notification',
          payload_text: '',
          title: item.kind === 't4' ? 'Reddit private message' : 'Reddit comment notification',
          source_url: inboxUrl(item), occurred_at: new Date(item.data.created_utc * 1000),
          metadata: { source_id: item.data.name, source_kind: item.kind, category },
        });
      }
      after = listing.after ?? undefined;
      // Re-read every arrival page through the prior head before resuming the
      // unfinished history sweep. A deleted/missing boundary falls back to a
      // bounded full sweep; occurrence time cannot safely exclude older items.
      if (catchingUp && listing.children.some(item => item.data.name === previousHead)) {
        catchingUp = false;
        if (after && saved) after = saved;
      }
      if (!after) {
        exhausted = true;
        break;
      }
      if (seenCursors.has(after)) throw new Error('Reddit inbox cursor did not advance.');
    }
    await ctx.commit(events, { pagination_token: after ?? null, inbox_head: head ?? null });
    // A reset on the final request leaves no cursor but still needs a new sweep.
    return { status: exhausted ? 'complete' : 'more', metadata: {
      items_found: events.length,
      ...(cursorReset ? { cursor_reset: true } : {}),
    } };
  }

  // -------------------------------------------------------------------------
  // live source reads (never persisted)
  // -------------------------------------------------------------------------

  /**
   * Read posts or comments directly from Reddit without storing events.
   * Listings are newest-first, so a time window is enforced by filtering
   * created_utc against the requested [start, end) bounds and stopping once
   * the listing crosses the start. Reddit's `after` fullname is the stable
   * provider cursor; a repeated or stagnant cursor is rejected rather than
   * looping. Caller queries refine the configured search terms for posts;
   * comments listings do not support search.
   */
  private async readFeed(ctx: FeedReadContext): Promise<FeedReadResult> {
    if (ctx.feedKey !== 'posts' && ctx.feedKey !== 'comments') {
      throw new Error(
        `Reddit feed '${ctx.feedKey}' does not support live source reads.`
      );
    }
    if (ctx.match) {
      throw new Error('Reddit source reads do not support match filters.');
    }
    if (
      ctx.sort &&
      !(ctx.sort.column === 'created_at' && ctx.sort.order === 'desc')
    ) {
      throw new Error(
        "Reddit source reads only support sort {column:'created_at', order:'desc'} (newest first)."
      );
    }
    const offset = Math.max(Math.trunc(ctx.offset ?? 0), 0);
    if (offset > 0) {
      throw new Error(
        'Reddit source reads paginate with the returned cursor, not an offset.'
      );
    }

    const config = (ctx.config ?? {}) as Record<string, unknown>;
    const subreddit =
      typeof config.subreddit === 'string' && config.subreddit.trim()
        ? config.subreddit.trim()
        : undefined;
    const configuredSearch =
      typeof config.search_terms === 'string' && config.search_terms.trim()
        ? config.search_terms.trim()
        : undefined;
    const requestedQuery = ctx.query?.trim() || undefined;
    if (ctx.feedKey === 'comments' && requestedQuery) {
      throw new Error(
        'Reddit comment source reads do not support a query; read a configured subreddit instead.'
      );
    }
    // A caller query overrides configured search terms for posts; with a
    // subreddit configured, the search stays restricted to that subreddit.
    const searchTerms =
      ctx.feedKey === 'posts'
        ? requestedQuery ?? configuredSearch
        : undefined;

    const window = ctx.window;
    const windowStartMs = window ? Date.parse(window.start) : Number.NaN;
    const windowEndMs = window ? Date.parse(window.end) : Number.NaN;
    if (
      window &&
      (!Number.isFinite(windowStartMs) || !Number.isFinite(windowEndMs))
    ) {
      throw new Error('Reddit source read window has invalid bounds.');
    }
    const lookbackDays =
      typeof config.lookback_days === 'number' &&
      Number.isFinite(config.lookback_days)
        ? config.lookback_days
        : 365;
    const cutoffMs = window
      ? windowStartMs
      : Date.now() - lookbackDays * 24 * 60 * 60 * 1000;
    const endMs = window ? windowEndMs : Number.POSITIVE_INFINITY;

    // Same precedence as sync: user OAuth > app-only OAuth > unauthenticated.
    const userAccessToken = ctx.credentials?.accessToken ?? null;
    let accessToken: string | undefined = userAccessToken ?? undefined;
    if (!accessToken) {
      accessToken = await this.getAppOnlyToken(ctx);
    }
    const baseUrl = accessToken
      ? 'https://oauth.reddit.com'
      : 'https://www.reddit.com';
    const http = createHttpClient({
      token: accessToken,
      headers: { 'User-Agent': this.USER_AGENT },
      errorPrefix: 'Reddit API',
    });

    const limit = Math.min(Math.max(Math.trunc(ctx.limit ?? 100), 1), 500);
    const contentType = ctx.feedKey === 'comments' ? 'comment' : 'post';
    const rows: Record<string, unknown>[] = [];
    const seenItems = new Set<string>();
    const seenCursors = new Set<string>();
    let after: string | null = ctx.cursor ?? null;
    let reachedCutoff = false;
    let pagesFetched = 0;
    // Keep a page bounded by Reddit's maximum (100). If a listing mostly
    // contains items outside the window or deleted entries, allow a few
    // extra pages to fill the requested page before returning a cursor.
    const maxPages = Math.min(10, Math.ceil(limit / 100) + 2);

    while (rows.length < limit && pagesFetched < maxPages) {
      if (pagesFetched > 0) await sleep(this.RATE_LIMIT_MS);
      if (after) {
        if (seenCursors.has(after)) {
          throw new Error('Reddit listing cursor did not advance.');
        }
        seenCursors.add(after);
      }
      const pageSize = Math.min(100, Math.max(1, limit - rows.length));
      const url = this.buildFetchUrl({
        baseUrl,
        subreddit,
        searchTerms,
        contentType,
        after,
        isOAuth: !!accessToken,
        pageSize,
      });

      let listing: RedditListingResponse;
      try {
        listing = await http.get<RedditListingResponse>(url);
      } catch (error) {
        if (error instanceof HttpStatusError) {
          if (error.status === 404) {
            throw new Error(
              'Subreddit or resource not found. Please check the subreddit name.'
            );
          }
          if (error.status === 403) {
            throw new Error(
              'Access forbidden. The subreddit may be private or banned.'
            );
          }
        }
        throw error;
      }
      const children = listing?.data?.children;
      if (
        !Array.isArray(children) ||
        !(
          listing.data.after === null ||
          typeof listing.data.after === 'string'
        )
      ) {
        throw new Error('Reddit returned an invalid listing.');
      }
      const nextAfter =
        typeof listing.data.after === 'string' && listing.data.after
          ? listing.data.after
          : null;
      if (nextAfter && seenCursors.has(nextAfter)) {
        throw new Error('Reddit listing cursor did not advance.');
      }
      pagesFetched++;

      for (const child of children) {
        const itemData = child?.data;
        if (!itemData) continue;
        // Reject missing or non-numeric timestamps before coercion: null, '',
        // and booleans would otherwise turn into epoch zero, cross the cutoff,
        // and falsely certify the window as exhausted.
        if (
          typeof itemData.created_utc !== 'number' ||
          !Number.isFinite(itemData.created_utc)
        ) {
          throw new Error('Reddit returned an item without a valid created_utc.');
        }
        const createdAtMs = itemData.created_utc * 1000;
        if (createdAtMs >= endMs) continue;
        if (createdAtMs < cutoffMs) {
          reachedCutoff = true;
          break;
        }
        if (itemData.author === '[deleted]') continue;
        if (itemData.name && seenItems.has(itemData.name)) continue;

        if (child.kind === 't3') {
          const post = itemData as unknown as RedditPost;
          if (
            post.crosspost_parent ||
            post.selftext === '[removed]' ||
            post.selftext === '[deleted]'
          ) {
            continue;
          }
          if (post.name) seenItems.add(post.name);
          rows.push(this.readPostRow(post));
        } else if (child.kind === 't1') {
          const comment = itemData as unknown as RedditComment;
          if (
            !comment.body ||
            comment.body === '[removed]' ||
            comment.body === '[deleted]'
          ) {
            continue;
          }
          if (comment.name) seenItems.add(comment.name);
          rows.push(this.readCommentRow(comment));
        }
        if (rows.length >= limit) break;
      }

      after = nextAfter;
      if (reachedCutoff || rows.length >= limit || !after) break;
    }

    const hasMore = !reachedCutoff && Boolean(after);
    return {
      rows,
      columns:
        ctx.feedKey === 'comments'
          ? REDDIT_COMMENT_READ_COLUMNS
          : REDDIT_POST_READ_COLUMNS,
      ...(window ? { window: { ...window, axis: 'created_at' } } : {}),
      ...(hasMore && after ? { nextCursor: after } : {}),
      hasMore,
    };
  }

  private readPostRow(post: RedditPost): Record<string, unknown> {
    return {
      id: post.name,
      title: post.title,
      text: (post.selftext ?? '').trim(),
      author: post.author,
      subreddit: post.subreddit,
      url: `https://reddit.com${post.permalink}`,
      created_at: new Date(post.created_utc * 1000).toISOString(),
      score: post.score,
      num_comments: post.num_comments,
      upvote_ratio: post.upvote_ratio,
      is_self: post.is_self,
      domain: post.domain,
      link_url: !post.is_self ? (httpUrl(post.url) ?? null) : null,
    };
  }

  private readCommentRow(comment: RedditComment): Record<string, unknown> {
    return {
      id: comment.name,
      text: comment.body ?? '',
      author: comment.author,
      subreddit: comment.subreddit,
      url: `https://reddit.com${comment.permalink}`,
      created_at: new Date(comment.created_utc * 1000).toISOString(),
      score: comment.score,
      parent_id: comment.parent_id ?? null,
      link_id: comment.link_id ?? null,
    };
  }

  // -------------------------------------------------------------------------
  // sync
  // -------------------------------------------------------------------------

  private async syncFeed(ctx: SyncContext): Promise<SyncResult> {
    const subreddit = ctx.config.subreddit as string | undefined;
    const searchTerms = ctx.config.search_terms as string | undefined;
    const isUserFeed = ctx.feedKey === 'user_activity';
    // Best is ranked, not chronological: old posts interleave with new ones and
    // a saved `after` anchor is meaningless once the ranking moves.
    const isHomeFeed = ctx.feedKey === 'home_feed';
    const contentType = isUserFeed
      ? 'overview'
      : isHomeFeed
        ? 'home'
        : ctx.feedKey === 'comments'
          ? 'comment'
          : 'post';
    const lookbackDays = (ctx.config.lookback_days as number) ?? (isHomeFeed ? 7 : 365);

    // Resolve access token: user OAuth > app-only OAuth > unauthenticated
    const userAccessToken = ctx.credentials?.accessToken ?? null;
    let username: string | undefined;
    if (isUserFeed) {
      if (!userAccessToken) {
        throw new Error(
          'user_activity feed requires user OAuth. Connect Reddit with read+history scopes.'
        );
      }
      username = await this.resolveUsername(ctx, userAccessToken);
    }
    if (isHomeFeed && !userAccessToken) {
      throw new Error('home_feed requires user OAuth. Connect Reddit with the read scope.');
    }

    let accessToken: string | undefined = userAccessToken ?? undefined;
    if (!accessToken) {
      accessToken = await this.getAppOnlyToken(ctx);
    }
    const baseUrl = accessToken ? 'https://oauth.reddit.com' : 'https://www.reddit.com';

    const previous = (ctx.checkpoint ?? {}) as RedditCheckpoint;
    const resumeAfter = isHomeFeed ? null : (previous.pagination_token ?? null);
    let cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - lookbackDays);
    // Keep items eligible for the whole bounded sweep, even across sync runs.
    if (resumeAfter && previous.pagination_cutoff) {
      const savedCutoff = new Date(previous.pagination_cutoff);
      if (Number.isFinite(savedCutoff.getTime())) cutoffDate = savedCutoff;
    }

    const http = createHttpClient({
      token: accessToken,
      headers: { 'User-Agent': this.USER_AGENT },
      errorPrefix: 'Reddit API',
    });

    const events: EventEnvelope[] = [];
    const homePosts: RedditPost[] = [];
    const seenItems = new Set<string>();
    const seenCursors = new Set<string>();
    let after: string | null = null;
    let reachedCutoff = false;

    const pages = paginateByCursor<RedditListingResponse['data']['children'][number], string>(
      async (cursor) => {
        const url = this.buildFetchUrl({
          baseUrl,
          subreddit,
          searchTerms,
          username,
          contentType,
          after: cursor,
          isOAuth: !!accessToken,
        });

        let listing: RedditListingResponse;
        try {
          listing = await http.get<RedditListingResponse>(url);
        } catch (error) {
          if (error instanceof HttpStatusError) {
            // A saved fullname can disappear from a changing listing. The head
            // was fetched successfully; clear the rejected anchor for next run.
            if (cursor === resumeAfter && cursor && [400, 404].includes(error.status)) {
              after = null;
              return { items: [], nextCursor: null };
            }
            if (error.status === 404) {
              throw new Error('Subreddit or resource not found. Please check the subreddit name.');
            }
            if (error.status === 403) {
              throw new Error('Access forbidden. The subreddit may be private or banned.');
            }
          }
          throw error;
        }

        const children = listing.data.children;
        if (cursor) seenCursors.add(cursor);
        after = children.length > 0 ? listing.data.after : null;
        // Reject loops (including a provider ignoring `after` and replaying the
        // head). End the sweep so the next run can start with a fresh listing.
        if (after && seenCursors.has(after)) after = null;
        if (cursor === null && after) {
          seenCursors.add(after);
          // Spend one page on fresh arrivals, then resume the unfinished sweep.
          // Arrivals beyond this page are caught by the next full sweep: never
          // use last_timestamp as a high-water mark on these mutable listings.
          after = resumeAfter ?? after;
        }
        return { items: children, nextCursor: after };
      },
      { maxPages: this.MAX_PAGES, delayMs: this.RATE_LIMIT_MS }
    );

    for await (const children of pages) {
      if (children.length === 0) break;

      for (const child of children) {
        const itemData = child.data;
        const itemDate = new Date(itemData.created_utc * 1000);

        if (itemDate < cutoffDate) {
          if (isHomeFeed) continue;
          reachedCutoff = true;
          break;
        }

        // Filter deleted/removed items
        if (itemData.author === '[deleted]') continue;
        if (seenItems.has(itemData.name)) continue;
        seenItems.add(itemData.name);

        // Use actual Reddit API kind (t3=post, t1=comment) instead of config
        const isPost = child.kind === 't3';
        const isComment = child.kind === 't1';

        if (isPost) {
          const post = itemData as RedditPost;
          if (post.crosspost_parent) continue;
          if (post.selftext === '[removed]' || post.selftext === '[deleted]') continue;

          events.push(this.transformPost(post));
          if (isHomeFeed) homePosts.push(post);
        } else if (isComment) {
          const comment = itemData as RedditComment;
          if (!comment.body || comment.body === '[removed]' || comment.body === '[deleted]')
            continue;

          events.push(this.transformComment(comment));
        }
      }

      if (reachedCutoff) break;
    }

    const replies = isHomeFeed
      ? await this.collectReplies({
          http,
          baseUrl,
          isOAuth: !!accessToken,
          posts: homePosts,
          limits: readReplySyncLimits(ctx.config),
          stored: readReplyCounts(ctx.checkpoint),
        })
      : null;

    const checkpoint: RedditCheckpoint = {
      last_timestamp: new Date().toISOString(),
      pagination_token: !reachedCutoff && !isHomeFeed ? (after ?? undefined) : undefined,
      pagination_cutoff:
        !reachedCutoff && !isHomeFeed && after ? cutoffDate.toISOString() : undefined,
      ...(replies?.checkpoint ?? {}),
    };

    await ctx.commit([...events, ...(replies?.events ?? [])], checkpoint as Record<string, unknown>);
    return {
      status: 'complete',
      metadata: {
        items_found: events.length + (replies?.events.length ?? 0),
        ...(replies?.metadata ?? {}),
      },
    };
  }

  // -------------------------------------------------------------------------
  // Post replies
  // -------------------------------------------------------------------------

  /**
   * Fetch the top-sorted comment trees of a bounded set of posts and keep a
   * capped slice of each, mapped by the same `transformComment` as the
   * comments and user_activity feeds so overlapping feeds store identical
   * rows. Best-effort and bounded: each request (fetch and body) is cut off by
   * `withinReplyBudget`; a missing, forbidden, malformed or slow thread is
   * skipped and retried next sync, any other HTTP failure stops reply
   * fetching, and nothing here throws, so the posts always commit.
   */
  private async collectReplies(args: {
    http: ReturnType<typeof createHttpClient>;
    baseUrl: string;
    isOAuth: boolean;
    posts: RedditPost[];
    limits: ReplySyncLimits;
    stored: ReplyCounts;
  }): Promise<{
    events: EventEnvelope[];
    checkpoint: Record<string, ReplyCounts>;
    metadata: Record<string, number>;
  }> {
    const { http, baseUrl, isOAuth, posts, limits, stored } = args;
    const candidates = posts.map((post) => ({
      post,
      originId: `reddit_post_${post.name}`,
      commentCount: post.num_comments ?? 0,
    }));
    const selected = selectReplyPosts(candidates, stored, limits);
    // Ask for enough comments to fill nested slots after skipped ones.
    const requestLimit = Math.min(200, 2 * maxRepliesPerPost(limits));

    const replyDeadline = replyPhaseDeadline({ budgetMs: this.REPLY_PHASE_BUDGET_MS });
    const events: EventEnvelope[] = [];
    const fetched: ReplyCounts = {};
    let failures = 0;
    for (const { post, originId, commentCount } of selected) {
      await sleep(this.RATE_LIMIT_MS);
      if (Date.now() >= replyDeadline) break;
      // No raw_json: the comments and user_activity listings are read without
      // it, and the body must match theirs byte for byte.
      const params = new URLSearchParams({
        sort: 'top',
        depth: String(limits.maxDepth),
        limit: String(requestLimit),
      });
      const url = `${baseUrl}/comments/${encodeURIComponent(post.id)}${isOAuth ? '' : '.json'}?${params}`;

      let response: unknown;
      try {
        response = await withinReplyBudget(replyDeadline, (signal) =>
          http.get<unknown>(url, { signal })
        );
      } catch (error) {
        failures++;
        if (error instanceof HttpStatusError && ![403, 404].includes(error.status)) break;
        continue;
      }
      const roots = Array.isArray(response)
        ? (response[1] as { data?: { children?: unknown } } | undefined)?.data?.children
        : undefined;
      if (!Array.isArray(roots)) {
        failures++;
        continue;
      }

      const kept = boundedReplyTree(
        roots as RedditCommentNode[],
        limits,
        (node) => {
          const replies = node.data.replies;
          return (replies && replies.data?.children) || [];
        },
        (node) => {
          const { body, author, stickied } = node.data ?? {};
          // Stickied comments are moderator/bot notices, not discussion.
          return (
            node.kind === 't1' &&
            !stickied &&
            !!body &&
            body !== '[removed]' &&
            body !== '[deleted]' &&
            author !== '[deleted]'
          );
        }
      );
      for (const node of kept) events.push(this.transformComment(node.data));
      fetched[originId] = commentCount;
    }

    return {
      events,
      checkpoint: replyCountsCheckpoint(
        stored,
        candidates.map((candidate) => candidate.originId),
        fetched
      ),
      metadata: {
        replies_found: events.length,
        reply_posts_fetched: Object.keys(fetched).length,
        ...(failures > 0 ? { reply_fetch_failures: failures } : {}),
      },
    };
  }

  // -------------------------------------------------------------------------
  // execute
  // -------------------------------------------------------------------------
  async execute(ctx: ActionContext): Promise<ActionResult> {
    if (ctx.actionKey === 'prepare_comment') return prepareRedditComment(ctx).catch(refusalResult);
    return { success: false, error: `Unknown action: ${ctx.actionKey}` };
  }

  // -------------------------------------------------------------------------
  // App-only OAuth
  // -------------------------------------------------------------------------

  private appOnlyToken: string | null = null;

  private async getAppOnlyToken(ctx: { config?: unknown }): Promise<string | undefined> {
    if (this.appOnlyToken) return this.appOnlyToken;

    const config = (ctx.config ?? {}) as Record<string, unknown>;
    const clientId = config.REDDIT_CLIENT_ID as string | undefined;
    const clientSecret = config.REDDIT_CLIENT_SECRET as string | undefined;
    if (!clientId || !clientSecret) return undefined;

    const userAgent =
      (config.REDDIT_USER_AGENT as string) || this.USER_AGENT;
    // A refused grant falls back to unauthenticated reads, so it is not retried.
    const http = createHttpClient({ errorPrefix: 'Reddit app-only auth', retry: false });
    let data: { access_token?: string };
    try {
      data = await http.post<{ access_token?: string }>(
        'https://www.reddit.com/api/v1/access_token',
        undefined,
        {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
            'User-Agent': userAgent,
          },
          body: 'grant_type=client_credentials',
        }
      );
    } catch (error) {
      if (!(error instanceof HttpStatusError)) throw error;
      console.error(
        `Reddit app-only auth failed (${error.status}), falling back to unauthenticated`
      );
      return undefined;
    }

    if (data.access_token) {
      this.appOnlyToken = data.access_token;
      return data.access_token;
    }
    return undefined;
  }

  // -------------------------------------------------------------------------
  // Username resolution
  // -------------------------------------------------------------------------

  private async resolveUsername(ctx: SyncContext, userAccessToken: string): Promise<string> {
    const configured = (ctx.config.username as string | undefined)?.trim();
    if (configured) return configured.replace(/^u\//, '');
    return this.connectedUsername(userAccessToken);
  }

  private async connectedUsername(userAccessToken: string): Promise<string> {
    const http = createHttpClient({
      token: userAccessToken,
      headers: { 'User-Agent': this.USER_AGENT },
      errorPrefix: 'Reddit username lookup (re-authenticate)',
    });
    const data = await http.json<{ name?: string }>('https://oauth.reddit.com/api/v1/me');
    if (!data.name) {
      throw Object.assign(
        new Error('Reddit /api/v1/me returned no username. Re-authenticate.'),
        { code: 'AUTH_INVALID' as const }
      );
    }
    return data.name;
  }

  // -------------------------------------------------------------------------
  // URL building
  // -------------------------------------------------------------------------

  private buildFetchUrl(params: {
    baseUrl: string;
    subreddit?: string;
    searchTerms?: string;
    username?: string;
    contentType: string;
    after: string | null;
    isOAuth: boolean;
    pageSize?: number;
  }): string {
    const { baseUrl, subreddit, searchTerms, username, contentType, after, isOAuth } = params;
    const jsonSuffix = isOAuth ? '' : '.json';
    const afterParam = after ? `&after=${encodeURIComponent(after)}` : '';
    const limit = Math.min(Math.max(Math.trunc(params.pageSize ?? 100), 1), 100);
    // Post listings embed each post's community, which carries its icon.
    const postParams = `limit=${limit}&sr_detail=1${afterParam}`;
    const subredditPath = subreddit ? encodeURIComponent(subreddit) : undefined;

    if (contentType === 'overview') {
      if (!username) {
        throw new Error('user_activity feed requires a resolved username.');
      }
      return `${baseUrl}/user/${encodeURIComponent(username)}/overview${jsonSuffix}?sort=new&${postParams}`;
    }

    if (contentType === 'home') {
      return `${baseUrl}/best${jsonSuffix}?${postParams}`;
    }

    if (contentType === 'comment') {
      // Comments from a subreddit
      if (subredditPath) {
        return `${baseUrl}/r/${subredditPath}/comments${jsonSuffix}?limit=${limit}${afterParam}`;
      }
      // Comments aren't searchable via Reddit search API, fall back to r/all
      return `${baseUrl}/r/all/comments${jsonSuffix}?limit=${limit}${afterParam}`;
    }

    // Posts mode. The sync loop stops at the first item older than the lookback
    // cutoff, so a listing has to come back newest-first: under `sort=relevance`
    // one old-but-relevant hit ends the sync and hides the newer matches behind
    // it. `t=all` because lookback_days allows up to 730.
    if (searchTerms) {
      const query = encodeURIComponent(searchTerms);
      if (subredditPath) {
        return `${baseUrl}/r/${subredditPath}/search${jsonSuffix}?q=${query}&restrict_sr=on&sort=new&t=all&${postParams}`;
      }
      return `${baseUrl}/search${jsonSuffix}?q=${query}&sort=new&t=all&${postParams}`;
    }

    // Subreddit listing. `/new` is already chronological and takes no time
    // window, so a `t=` here would either be ignored or cap the lookback.
    if (subredditPath) {
      return `${baseUrl}/r/${subredditPath}/new${jsonSuffix}?${postParams}`;
    }

    // Fallback to r/all
    return `${baseUrl}/r/all/new${jsonSuffix}?${postParams}`;
  }

  // -------------------------------------------------------------------------
  // Transform helpers
  // -------------------------------------------------------------------------

  private transformPost(post: RedditPost): EventEnvelope {
    const engagementScore = calculateEngagementScore('reddit', {
      score: post.score,
      reply_count: post.num_comments,
      upvotes: post.ups,
    });

    // For non-self posts, the Reddit `url` field points to the linked content (image, article, etc.)
    const mediaUrl = !post.is_self ? httpUrl(post.url) : undefined;
    // `thumbnail` also carries placeholder words ("self", "image", "nsfw", ...).
    const thumbnail = httpUrl(post.thumbnail);
    const subredditIcon =
      httpUrl(post.sr_detail?.community_icon) ?? httpUrl(post.sr_detail?.icon_img);
    const attachments = postImages(post);

    return {
      origin_id: `reddit_post_${post.name}`,
      title: post.title,
      payload_text: (post.selftext ?? '').trim(),
      author_name: post.author,
      source_url: `https://reddit.com${post.permalink}`,
      occurred_at: new Date(post.created_utc * 1000),
      origin_type: 'post',
      score: engagementScore,
      ...(attachments.length > 0 && { attachments }),
      metadata: {
        subreddit: post.subreddit,
        ...(subredditIcon && { subreddit_icon_url: subredditIcon }),
        score: post.score,
        num_comments: post.num_comments,
        upvote_ratio: post.upvote_ratio,
        is_self: post.is_self,
        domain: post.domain,
        ...(thumbnail && { thumbnail }),
        ...(mediaUrl && { media_url: mediaUrl }),
      },
    };
  }

  private transformComment(comment: RedditComment): EventEnvelope {
    const engagementScore = calculateEngagementScore('reddit', {
      score: comment.score,
      upvotes: comment.ups,
    });

    let parentExternalId: string | undefined;
    if (comment.parent_id) {
      if (comment.parent_id.startsWith('t1_')) {
        // Parent is another comment
        parentExternalId = `reddit_comment_${comment.parent_id}`;
      } else if (comment.parent_id.startsWith('t3_')) {
        // Parent is a post
        parentExternalId = `reddit_post_${comment.parent_id}`;
      }
    }

    return {
      origin_id: `reddit_comment_${comment.name}`,
      payload_text: comment.body ?? '',
      author_name: comment.author,
      source_url: `https://reddit.com${comment.permalink}`,
      occurred_at: new Date(comment.created_utc * 1000),
      origin_type: 'comment',
      score: engagementScore,
      origin_parent_id: parentExternalId,
      metadata: {
        subreddit: comment.subreddit,
        score: comment.score,
      },
    };
  }

}
