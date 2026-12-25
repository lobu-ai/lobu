/**
 * RSS / Atom Connector (V1 runtime)
 *
 * Fetches and parses RSS 2.0 and Atom feeds. Supports multiple feed URLs,
 * deduplication via checkpoint, and HTML entity decoding. Sync stores only
 * items it has not seen before; a source read returns the feed's current items
 * in document order, which is the only way to see what a ranking-style feed
 * (trending lists, charts) lists right now.
 * No external XML parsing dependencies — uses regex-based parsing.
 */

import {
  assertNoMatch,
  assertNoOffsetPaging,
  assertNoQuery,
  assertNoSort,
  assertNoWindow,
  assertPositiveReadLimit,
  type RuntimeConnectorDefinition,
  ConnectorRuntime,
  createHttpClient,
  type EventEnvelope,
  type FeedReadContext,
  type FeedReadResult,
  type SyncContext,
  type SyncResult,
  HttpStatusError,
  validatePublicUrl,
} from '@lobu/connector-sdk';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface RSSFeedItem {
  id: string;
  title: string;
  link: string;
  content: string;
  author: string;
  /** Null when the source states no (parseable) publication time. */
  publishedAt: Date | null;
  feedUrl: string;
  /** 1-based position of the item in its feed document. */
  position: number;
  /** Channel-level pubDate/lastBuildDate (RSS) or feed `updated` (Atom). */
  feedPublishedAt: Date | null;
}

interface FeedFetchError {
  url: string;
  error: string;
}

interface RSSCheckpoint {
  last_item_ids: string[];
  last_published_at?: string;
}

interface RSSConfig {
  feed_urls: string[];
  max_items_per_feed?: number;
}

// ---------------------------------------------------------------------------
// Connector
// ---------------------------------------------------------------------------

export default class RSSConnector extends ConnectorRuntime {
  readonly definition: RuntimeConnectorDefinition = {
    key: 'rss',
    name: 'RSS / Atom',
    description: 'Fetches and parses RSS 2.0 and Atom feeds to collect articles.',
    version: '1.1.0',
    faviconDomain: 'rss.com',
    authSchema: {
      methods: [{ type: 'none' }],
    },
    feeds: {
      articles: {
        key: 'articles',
        name: 'Feed Articles',
        sync: (ctx) => this.syncFeed(ctx),
        read: (ctx) => this.readFeed(ctx),
        description:
          'Articles from RSS/Atom feeds. Sync stores items not seen before; a source read returns every item the feed lists right now, in document order.',
        configSchema: {
          type: 'object',
          required: ['feed_urls'],
          properties: {
            feed_urls: {
              type: 'array',
              items: { type: 'string', format: 'uri' },
              minItems: 1,
              description: 'One or more RSS/Atom feed URLs.',
            },
            max_items_per_feed: {
              type: 'integer',
              minimum: 1,
              maximum: 1000,
              default: 100,
              description: 'Maximum items to collect per feed per sync.',
            },
          },
        },
        eventKinds: {
          article: {
            description: 'A blog post or article from an RSS/Atom feed',
            metadataSchema: {
              type: 'object',
              properties: {
                feed_url: {
                  type: 'string',
                  format: 'uri',
                  description: 'The feed URL this article came from',
                },
              },
            },
          },
        },
      },
    },
  };

  private readonly MAX_DEDUP_IDS = 500;
  private readonly FETCH_TIMEOUT_MS = 15000;
  private readonly USER_AGENT = 'Lobu-RSS-Connector/1.0.0';
  // A feed fetch is bounded by FETCH_TIMEOUT_MS and a failure is recorded per
  // feed, so it is never retried.
  private readonly http = createHttpClient({ errorPrefix: 'RSS', retry: false });

  // -------------------------------------------------------------------------
  // sync
  // -------------------------------------------------------------------------

  private async syncFeed(ctx: SyncContext): Promise<SyncResult> {
    const config = ctx.config as unknown as RSSConfig;
    const feedUrls = this.requireFeedUrls(config);
    const checkpoint = (ctx.checkpoint as RSSCheckpoint | null) ?? {
      last_item_ids: [],
    };
    const seenIds = new Set<string>(checkpoint.last_item_ids ?? []);

    const { items: allItems, fetchErrors } = await this.fetchFeeds(
      feedUrls,
      config.max_items_per_feed ?? 100
    );

    // A run where every configured feed failed must fail — a "completed" run
    // with 0 items is indistinguishable from a genuinely empty feed.
    if (fetchErrors.length === feedUrls.length) {
      throw new Error(
        `All ${feedUrls.length} feed URL(s) failed to fetch: ${this.describeErrors(fetchErrors)}`
      );
    }

    // Items without a stated publication time are stamped with the fetch time.
    const fetchedAt = new Date();
    const occurredAt = (item: RSSFeedItem) => item.publishedAt ?? fetchedAt;

    // Sort by occurred_at descending
    allItems.sort((a, b) => occurredAt(b).getTime() - occurredAt(a).getTime());

    // Deduplicate against checkpoint
    const events: EventEnvelope[] = [];

    for (const item of allItems) {
      if (seenIds.has(item.id)) continue;

      seenIds.add(item.id);

      events.push({
        origin_id: item.id,
        title: item.title,
        payload_text: item.content,
        author_name: item.author || undefined,
        source_url: item.link || undefined,
        occurred_at: occurredAt(item),
        origin_type: 'article',
        metadata: {
          feed_url: item.feedUrl,
        },
      });
    }

    // Every listed id is kept, or it would be emitted again next sync; older
    // ids fill what is left. A failed feed's ids are among the older ones, so
    // none of those are dropped to shrink the list while a feed is down.
    const listedIds = new Set(allItems.map((item) => item.id));
    const previousIds = checkpoint.last_item_ids ?? [];
    const olderIds = previousIds.filter((id) => !listedIds.has(id));
    const limit =
      fetchErrors.length > 0
        ? Math.max(this.MAX_DEDUP_IDS, previousIds.length)
        : this.MAX_DEDUP_IDS;
    const dropped = Math.max(0, olderIds.length + listedIds.size - limit);

    const latestPublishedAt =
      events.length > 0 ? events[0].occurred_at.toISOString() : checkpoint.last_published_at;

    const newCheckpoint: RSSCheckpoint = {
      last_item_ids: [...olderIds.slice(dropped), ...listedIds],
      last_published_at: latestPublishedAt,
    };

    await ctx.commit(events, newCheckpoint as unknown as Record<string, unknown>);
    return {
      status: 'complete',
      metadata: {
        items_found: events.length,
        feeds_fetched: feedUrls.length - fetchErrors.length,
        // Partial failures ride the run record via metadata.fetch_errors (the
        // connector-worker surfaces them on the run's error_message).
        ...(fetchErrors.length > 0 && {
          feeds_failed: fetchErrors.length,
          fetch_errors: fetchErrors,
        }),
      },
    };
  }

  // -------------------------------------------------------------------------
  // read
  // -------------------------------------------------------------------------

  /**
   * Live snapshot of what the configured feeds list right now. Unlike sync,
   * nothing is dropped for having been seen before and no sync item cap
   * applies, so an item that stays on a ranking feed for days appears in every
   * read. Fails closed when any feed URL fails: a snapshot missing one feed is
   * not the current contents.
   *
   * Pages continue with a connector cursor carrying the next position and a
   * SHA-256 of every returned row. Every page refetches the feed, so a feed that
   * changed between pages fails the read instead of mixing two editions.
   */
  private async readFeed(ctx: FeedReadContext): Promise<FeedReadResult> {
    const unsupported =
      'RSS source reads return the whole current feed in document order; they do not support';
    assertNoQuery(ctx, `${unsupported} queries`);
    assertNoSort(ctx, `${unsupported} sorting`);
    assertNoWindow(ctx, `${unsupported} time windows`);
    assertNoMatch(ctx, `${unsupported} exact-match filters`);
    assertNoOffsetPaging(ctx, `${unsupported} offsets; continue with the returned cursor`);
    assertPositiveReadLimit(ctx);

    const config = ctx.config as unknown as RSSConfig;
    const feedUrls = this.requireFeedUrls(config);
    const { items, fetchErrors } = await this.fetchFeeds(feedUrls, Number.POSITIVE_INFINITY);
    if (fetchErrors.length > 0) {
      throw new Error(
        `${fetchErrors.length} of ${feedUrls.length} feed URL(s) failed to fetch: ${this.describeErrors(fetchErrors)}`
      );
    }

    const allRows = items.map((item) => ({
      id: item.id,
      title: item.title,
      link: item.link || null,
      content: item.content,
      author: item.author || null,
      published_at: item.publishedAt?.toISOString() ?? null,
      feed_url: item.feedUrl,
      position: item.position,
      feed_published_at: item.feedPublishedAt?.toISOString() ?? null,
    }));
    // Covers every returned field, so an edition that keeps item ids but
    // changes content or dates still invalidates an earlier page's cursor.
    const fingerprint = await this.sha256Hex(JSON.stringify(allRows));
    const start = ctx.cursor ? this.decodeReadCursor(ctx.cursor, fingerprint) : 0;
    const end = Math.min(allRows.length, start + (ctx.limit ?? allRows.length));
    const rows = allRows.slice(start, end);

    return {
      rows,
      columns: [
        { name: 'id', type: 'string' },
        { name: 'title', type: 'string' },
        { name: 'link', type: 'string' },
        { name: 'content', type: 'string' },
        { name: 'author', type: 'string' },
        { name: 'published_at', type: 'timestamp' },
        { name: 'feed_url', type: 'string' },
        { name: 'position', type: 'integer' },
        { name: 'feed_published_at', type: 'timestamp' },
      ],
      total: allRows.length,
      ...(end < allRows.length ? { nextCursor: `${end}.${fingerprint}` } : { hasMore: false }),
    };
  }

  private async sha256Hex(value: string): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  /** Resume position from a read cursor; rejects a cursor from another edition. */
  private decodeReadCursor(cursor: string, fingerprint: string): number {
    const separator = cursor.indexOf('.');
    const position = Number(cursor.slice(0, separator));
    if (separator < 1 || !Number.isSafeInteger(position) || position < 1) {
      throw new Error('Invalid RSS read cursor');
    }
    if (cursor.slice(separator + 1) !== fingerprint) {
      throw new Error('The feed changed since the previous page; restart the read from the first page');
    }
    return position;
  }

  private requireFeedUrls(config: RSSConfig): string[] {
    const feedUrls = config.feed_urls;
    if (!feedUrls || !Array.isArray(feedUrls) || feedUrls.length === 0) {
      throw new Error('feed_urls is required and must be a non-empty array.');
    }
    return feedUrls;
  }

  private async fetchFeeds(
    feedUrls: string[],
    maxItemsPerFeed: number
  ): Promise<{ items: RSSFeedItem[]; fetchErrors: FeedFetchError[] }> {
    const items: RSSFeedItem[] = [];
    const fetchErrors: FeedFetchError[] = [];
    for (const feedUrl of feedUrls) {
      try {
        items.push(...(await this.fetchAndParseFeed(feedUrl, maxItemsPerFeed)));
      } catch (err) {
        fetchErrors.push({
          url: feedUrl,
          // The URL is recorded beside the error, so a status needs no echo of it.
          error:
            err instanceof HttpStatusError
              ? `HTTP ${err.status}: ${err.statusText}`
              : err instanceof Error
                ? err.message
                : String(err),
        });
      }
    }
    return { items, fetchErrors };
  }

  private describeErrors(fetchErrors: FeedFetchError[]): string {
    return fetchErrors.map((e) => `${e.url} (${e.error})`).join('; ');
  }

  // -------------------------------------------------------------------------
  // execute
  // -------------------------------------------------------------------------
  // -------------------------------------------------------------------------
  // Feed fetching & parsing
  // -------------------------------------------------------------------------

  private async fetchAndParseFeed(feedUrl: string, maxItems: number): Promise<RSSFeedItem[]> {
    // SSRF guard at the trust boundary. `feed_urls` is operator/user supplied
    // via connector config and must not be allowed to target loopback, RFC1918,
    // or cloud-metadata IPs from the gateway process.
    validatePublicUrl(feedUrl);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.FETCH_TIMEOUT_MS);

    try {
      const response = await this.http.request(feedUrl, {
        signal: controller.signal,
        headers: {
          'User-Agent': this.USER_AGENT,
          Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
        },
      });
      const xml = await response.text();
      return this.parseXml(xml, feedUrl, maxItems);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private parseXml(xml: string, feedUrl: string, maxItems: number): RSSFeedItem[] {
    // Detect Atom vs RSS
    if (this.isAtomFeed(xml)) {
      return this.parseAtom(xml, feedUrl, maxItems);
    }
    return this.parseRSS(xml, feedUrl, maxItems);
  }

  private isAtomFeed(xml: string): boolean {
    // Atom feeds have <feed xmlns="http://www.w3.org/2005/Atom"> or just <feed>
    return /<feed[\s>]/.test(xml) && !/<rss[\s>]/.test(xml);
  }

  // -------------------------------------------------------------------------
  // RSS 2.0 parser
  // -------------------------------------------------------------------------

  private parseRSS(xml: string, feedUrl: string, maxItems: number): RSSFeedItem[] {
    const items: RSSFeedItem[] = [];
    const channelHeader = this.headerBefore(xml, 'item');
    const channelDate =
      this.extractTag(channelHeader, 'pubDate') ?? this.extractTag(channelHeader, 'lastBuildDate');
    const feedPublishedAt = channelDate ? this.parseDate(channelDate) : null;
    const itemRegex = /<item[\s>]([\s\S]*?)<\/item>/gi;
    let match: RegExpExecArray | null;

    while ((match = itemRegex.exec(xml)) !== null && items.length < maxItems) {
      const block = match[1];

      const title = this.extractTag(block, 'title');
      const link = this.extractTag(block, 'link');
      const description = this.extractHtml(block, 'description');
      const contentEncoded = this.extractHtml(block, 'content:encoded');
      const pubDate = this.extractTag(block, 'pubDate');
      const guid = this.extractTag(block, 'guid');
      const author = this.extractTag(block, 'author') ?? this.extractTag(block, 'dc:creator') ?? '';

      const id = guid || this.hashString(`${title ?? ''}|${link ?? ''}`);
      const content = contentEncoded || description || '';

      const publishedAt = pubDate ? this.parseDate(pubDate) : null;

      items.push({
        id,
        title: this.decodeEntities(this.stripHtml(title ?? '')),
        link: this.decodeEntities(link ?? ''),
        content: this.decodeEntities(this.stripHtml(content)),
        author: this.decodeEntities(this.stripHtml(author)),
        publishedAt,
        feedUrl,
        position: items.length + 1,
        feedPublishedAt,
      });
    }

    return items;
  }

  // -------------------------------------------------------------------------
  // Atom parser
  // -------------------------------------------------------------------------

  private parseAtom(xml: string, feedUrl: string, maxItems: number): RSSFeedItem[] {
    const items: RSSFeedItem[] = [];
    const feedUpdated = this.extractTag(this.headerBefore(xml, 'entry'), 'updated');
    const feedPublishedAt = feedUpdated ? this.parseDate(feedUpdated) : null;
    const entryRegex = /<entry[\s>]([\s\S]*?)<\/entry>/gi;
    let match: RegExpExecArray | null;

    while ((match = entryRegex.exec(xml)) !== null && items.length < maxItems) {
      const block = match[1];

      const title = this.extractTag(block, 'title');
      const link = this.extractAtomLink(block);
      const text = (tagName: string) =>
        new RegExp(`<${tagName}\\s[^>]*type=["'](?:text/)?html["']`, 'i').test(block)
          ? this.extractHtml(block, tagName)
          : this.extractTag(block, tagName);
      const content = text('content') ?? text('summary') ?? '';
      const published =
        this.extractTag(block, 'published') ?? this.extractTag(block, 'updated') ?? '';
      const id = this.extractTag(block, 'id');
      const author = this.extractAtomAuthor(block);

      const externalId = id || this.hashString(`${title ?? ''}|${link ?? ''}`);
      const publishedAt = published ? this.parseDate(published) : null;

      items.push({
        id: externalId,
        title: this.decodeEntities(this.stripHtml(text('title') ?? '')),
        link: this.decodeEntities(link ?? ''),
        content: this.decodeEntities(this.stripHtml(content)),
        author: this.decodeEntities(this.stripHtml(author)),
        publishedAt,
        feedUrl,
        position: items.length + 1,
        feedPublishedAt,
      });
    }

    return items;
  }

  // -------------------------------------------------------------------------
  // XML extraction helpers
  // -------------------------------------------------------------------------

  /** The document up to its first `<tagName>` element: the channel/feed header. */
  private headerBefore(xml: string, tagName: string): string {
    const match = new RegExp(`<${tagName}[\\s>]`, 'i').exec(xml);
    return match ? xml.slice(0, match.index) : xml;
  }

  /** Extract text content from an XML tag. Handles CDATA and regular text. */
  private extractTag(block: string, tagName: string): string | null {
    // Try CDATA first
    const cdataResult = this.extractCDataTag(block, tagName);
    if (cdataResult !== null) return cdataResult;

    // Regular tag content — handle self-closing tags and tags with attributes
    const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, 'i');
    const match = regex.exec(block);
    return match ? match[1].trim() : null;
  }

  /** Like extractTag, with the markup of escaped HTML (`&lt;p&gt;`) turned into tags. */
  private extractHtml(block: string, tagName: string): string | null {
    const cdata = this.extractCDataTag(block, tagName);
    if (cdata !== null) return cdata;
    const text = this.extractTag(block, tagName);
    return text && !text.includes('<') ? this.decodeEntities(text) : text;
  }

  /** Extract CDATA content from an XML tag. */
  private extractCDataTag(block: string, tagName: string): string | null {
    const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(
      `<${escaped}(?:\\s[^>]*)?>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*<\\/${escaped}>`,
      'i'
    );
    const match = regex.exec(block);
    return match ? match[1].trim() : null;
  }

  /** Extract href from Atom <link> element. */
  private extractAtomLink(block: string): string | null {
    // Try <link rel="alternate" href="..."> first
    const alternateMatch =
      /<link[^>]*rel\s*=\s*["']alternate["'][^>]*href\s*=\s*["']([^"']+)["'][^>]*\/?>/i.exec(block);
    if (alternateMatch) return alternateMatch[1];

    // Also check href before rel
    const alternateMatch2 =
      /<link[^>]*href\s*=\s*["']([^"']+)["'][^>]*rel\s*=\s*["']alternate["'][^>]*\/?>/i.exec(block);
    if (alternateMatch2) return alternateMatch2[1];

    // Fall back to any <link href="..."> (not rel="self" or rel="enclosure")
    const linkRegex = /<link[^>]*href\s*=\s*["']([^"']+)["'][^>]*\/?>/gi;
    let match: RegExpExecArray | null;
    while ((match = linkRegex.exec(block)) !== null) {
      const full = match[0];
      if (/rel\s*=\s*["']self["']/i.test(full)) continue;
      if (/rel\s*=\s*["']enclosure["']/i.test(full)) continue;
      return match[1];
    }

    return null;
  }

  /** Extract author name from Atom <author><name>...</name></author>. */
  private extractAtomAuthor(block: string): string {
    const authorMatch = /<author[\s>]([\s\S]*?)<\/author>/i.exec(block);
    if (!authorMatch) return '';
    const nameMatch = /<name>([\s\S]*?)<\/name>/i.exec(authorMatch[1]);
    return nameMatch ? nameMatch[1].trim() : '';
  }

  // -------------------------------------------------------------------------
  // String helpers
  // -------------------------------------------------------------------------

  /**
   * Decode common HTML entities in a single pass so chained entities like
   * '&amp;lt;' are not double-unescaped into '<'.
   */
  private decodeEntities(text: string): string {
    return text.replace(
      /&(amp|lt|gt|quot|apos|#39|#x([0-9a-fA-F]+)|#(\d+));/g,
      (_match, name, hex, decimal) => {
        switch (name) {
          case 'amp':
            return '&';
          case 'lt':
            return '<';
          case 'gt':
            return '>';
          case 'quot':
            return '"';
          case 'apos':
          case '#39':
            return "'";
          default:
            // Use fromCodePoint, not fromCharCode — astral-plane characters
            // (emoji, CJK extension B+, etc.) have code points > 0xFFFF which
            // fromCharCode silently truncates, producing mojibake in feed
            // titles. Guard the range so a malformed entity doesn't throw.
            if (hex) {
              const cp = parseInt(hex, 16);
              if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
                try {
                  return String.fromCodePoint(cp);
                } catch {
                  return _match;
                }
              }
              return _match;
            }
            if (decimal) {
              const cp = parseInt(decimal, 10);
              if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
                try {
                  return String.fromCodePoint(cp);
                } catch {
                  return _match;
                }
              }
              return _match;
            }
            return _match;
        }
      }
    );
  }

  /** Strip HTML tags from text. */
  private stripHtml(text: string): string {
    return text
      .replace(/<[/!?a-z][^>]*>/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** Parse a date string; null when it is not a valid date. */
  private parseDate(dateStr: string): Date | null {
    const parsed = new Date(dateStr);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  /** Simple hash of a string, returned as a hex string. */
  private hashString(input: string): string {
    let hash = 0;
    for (let i = 0; i < input.length; i++) {
      const char = input.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash |= 0; // Convert to 32-bit integer
    }
    return `rss_${Math.abs(hash).toString(16)}`;
  }
}
