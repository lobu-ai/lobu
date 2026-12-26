/**
 * Google Play Store Connector (V1 runtime) — example-only, not bundled with Lobu.
 *
 * Syncs app reviews from the Google Play Store.
 * Directly calls the Play Store batchexecute API instead of using an npm package.
 */

import {
  type RuntimeConnectorDefinition,
  ConnectorRuntime,
  calculateEngagementScore,
  createHttpClient,
  type EventEnvelope,
  HttpStatusError,
  paginateByCursor,
  type SyncContext,
  type SyncResult,
} from "@lobu/connector-sdk";

// ── Google Play batchexecute API helpers ────────────────────────────

const BASE_URL = "https://play.google.com";

const http = createHttpClient({ errorPrefix: "Google Play" });

const SORT_NEWEST = 2;

/**
 * Build the URL-encoded `f.req` form body for the batchexecute reviews RPC.
 *
 * The body encodes a nested JSON structure:
 *   [["UsvDTd","[null,null,[2,<sort>,[<num>,null,<token>],null,[]],[\"<appId>\",7]]",null,"generic"]]
 *
 * For the initial request the token slot is `null`; for paginated requests it
 * is the string token returned by the previous response.
 */
function buildRequestBody(
  appId: string,
  sort: number,
  numReviews: number,
  token: string | null
): string {
  const tokenPart =
    token === null
      ? `%5B${numReviews}%2Cnull%2Cnull%5D`
      : `%5B${numReviews}%2Cnull%2C%5C%22${token}%5C%22%5D`;

  return `f.req=%5B%5B%5B%22UsvDTd%22%2C%22%5Bnull%2Cnull%2C%5B2%2C${sort}%2C${tokenPart}%2Cnull%2C%5B%5D%5D%2C%5B%5C%22${appId}%5C%22%2C7%5D%5D%22%2Cnull%2C%22generic%22%5D%5D%5D`;
}

function buildBatchUrl(lang: string, country: string): string {
  return `${BASE_URL}/_/PlayStoreUi/data/batchexecute?rpcids=qnKhOb&bl=boq_playuiserver_20190903.08_p0&hl=${lang}&gl=${country}&authuser&soc-app=121&soc-platform=1&soc-device=1&_reqid=1065213`;
}

interface RawReview {
  id: string;
  userName: string;
  userImage: string | null;
  date: string | null;
  score: number;
  text: string;
  replyDate: string | null;
  replyText: string | null;
  version: string | null;
  thumbsUp: number;
  url: string;
}

/**
 * Convert Google's epoch-seconds + partial-millis array into an ISO date string.
 * The date field comes as `[seconds, partialMillis]`.
 */
function parseDate(dateArray: unknown): string | null {
  if (!Array.isArray(dateArray)) return null;
  // Compute numerically: seconds*1000 + millis. The previous string-concat
  // approach (`${seconds}${millis}`) only worked when millis was a 3-digit
  // zero-padded string; Google sends a plain integer, so e.g. `[s, 5]` produced
  // a date in 1970 and `[s, 50]` a date in year ~7340.
  const seconds = Number(dateArray[0]);
  const millis = Number(dateArray[1] ?? 0);
  if (!Number.isFinite(seconds) || !Number.isFinite(millis)) return null;
  const d = new Date(seconds * 1000 + millis);
  if (Number.isNaN(d.getTime())) return null;
  return d.toJSON();
}

/**
 * Extract structured review objects from the raw nested-array response data.
 */
function extractReviews(data: any[], appId: string): RawReview[] {
  const reviewsList: any[] | undefined = data?.[0];
  if (!Array.isArray(reviewsList)) return [];

  return reviewsList.map((r: any) => ({
    id: r[0] ?? "",
    userName: r[1]?.[0] ?? "",
    userImage: r[1]?.[1]?.[3]?.[2] ?? null,
    date: parseDate(r[5]),
    score: r[2] ?? 0,
    text: r[4] ?? "",
    replyDate: parseDate(r[7]?.[2]),
    replyText: r[7]?.[1] ?? null,
    version: r[10] ?? null,
    thumbsUp: r[6] ?? 0,
    url: `${BASE_URL}/store/apps/details?id=${appId}&reviewId=${r[0] ?? ""}`,
  }));
}

function extractPaginationToken(data: any[]): string | null {
  return data?.[1]?.[1] ?? null;
}

/**
 * Fetch a single page of reviews from the Play Store batchexecute endpoint.
 * Returns the parsed review objects and the next pagination token (if any).
 */
async function fetchReviewsPage(
  appId: string,
  sort: number,
  lang: string,
  country: string,
  token: string | null,
  numPerPage = 150
): Promise<{ reviews: RawReview[]; nextToken: string | null }> {
  const url = buildBatchUrl(lang, country);
  const body = buildRequestBody(appId, sort, numPerPage, token);

  let res: Response;
  try {
    // A review listing sent as POST (batchexecute): a read, safe to repeat.
    res = await http.request(url, {
      method: "POST",
      idempotent: true,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
      },
      body,
    });
  } catch (error) {
    if (error instanceof HttpStatusError && error.status === 404) {
      throw new Error("App not found (404)");
    }
    throw error;
  }

  const text = await res.text();

  // Response starts with ")]}'" (security prefix), then a newline, then JSON.
  // The library skips the first 5 characters.
  // Wrap parse in try/catch — Google sometimes returns an HTML interstitial
  // (captcha / geo-block / maintenance) with status 200, which would bubble up
  // as an unhelpful SyntaxError otherwise.
  let outer: any;
  try {
    outer = JSON.parse(text.substring(5));
  } catch {
    const preview = text.substring(0, 120).replace(/\s+/g, " ");
    throw new Error(`Google Play returned non-JSON response: ${preview}`);
  }
  const innerJson: string | null = outer?.[0]?.[2];

  if (innerJson === null || innerJson === undefined) {
    return { reviews: [], nextToken: null };
  }

  let data: any;
  try {
    data = JSON.parse(innerJson);
  } catch {
    throw new Error("Google Play returned malformed inner JSON payload");
  }
  return {
    reviews: extractReviews(data, appId),
    nextToken: extractPaginationToken(data),
  };
}

// ── Connector implementation ────────────────────────────────────────

interface GooglePlayCheckpoint {
  last_timestamp?: string;
}

export default class GooglePlayConnector extends ConnectorRuntime {
  readonly definition: RuntimeConnectorDefinition = {
    key: "google_play",
    name: "Google Play Store",
    description: "Fetches app reviews from the Google Play Store.",
    version: "1.1.1",
    faviconDomain: "play.google.com",
    authSchema: {
      methods: [{ type: "none" }],
    },
    feeds: {
      reviews: {
        sync: (ctx) => this.syncFeed(ctx),
        key: "reviews",
        name: "App Reviews",
        description: "Fetch reviews for an Android app.",
        configSchema: {
          type: "object",
          required: ["app_id"],
          properties: {
            app_id: {
              type: "string",
              minLength: 1,
              description:
                'Google Play package name (e.g., "com.spotify.music")',
            },
            country: {
              type: "string",
              minLength: 2,
              maxLength: 2,
              default: "us",
              description: "ISO country code",
            },
            lang: {
              type: "string",
              minLength: 2,
              maxLength: 5,
              default: "en",
              description: "Language code",
            },
          },
        },
        eventKinds: {
          review: {
            description: "A Google Play Store app review",
            metadataSchema: {
              type: "object",
              properties: {
                rating: { type: "number", description: "Star rating (1-5)" },
                thumbs_up: { type: "number", description: "Thumbs up count" },
                version: {
                  type: "string",
                  description: "App version reviewed",
                },
                reply: { type: "string", description: "Developer reply text" },
                reply_date: {
                  type: "string",
                  description: "Developer reply date",
                },
              },
            },
          },
        },
      },
    },
  };

  private async syncFeed(ctx: SyncContext): Promise<SyncResult> {
    const app_id = ctx.config.app_id as string;
    const country = (ctx.config.country as string) || "us";
    const lang = (ctx.config.lang as string) || "en";
    const checkpoint = (ctx.checkpoint ?? {}) as GooglePlayCheckpoint;

    // Bounds the first sync only: a later one pages until it meets the reviews
    // it already has, so a burst is never cut short.
    const MAX_REVIEWS = 500;
    const allReviews: RawReview[] = [];
    const lastTimestamp = checkpoint.last_timestamp
      ? new Date(checkpoint.last_timestamp).getTime()
      : null;

    // Newest first, always from the top: the loop below stops at the first
    // review the last sync already covered.
    const pages = paginateByCursor<RawReview, string>(
      async (cursor) => {
        const page = await fetchReviewsPage(
          app_id,
          SORT_NEWEST,
          lang,
          country,
          cursor
        );
        return { items: page.reviews, nextCursor: page.nextToken };
      },
      // Rate-limit delay between pagination requests
      { delayMs: 1000 }
    );

    for await (const reviews of pages) {
      if (reviews.length === 0) break;

      if (lastTimestamp === null) {
        allReviews.push(...reviews);
        if (allReviews.length >= MAX_REVIEWS) break;
        continue;
      }
      const known = reviews.findIndex(
        (review) =>
          (review.date ? new Date(review.date).getTime() : 0) <= lastTimestamp
      );
      allReviews.push(...(known < 0 ? reviews : reviews.slice(0, known)));
      if (known >= 0) break;
    }

    // Transform to EventEnvelope format — skip reviews without text
    const events: EventEnvelope[] = allReviews
      .filter((review) => review.text)
      .map((review) => {
        const rating = review.score || 0;
        const thumbsUp = review.thumbsUp || 0;
        const replyCount = review.replyDate ? 1 : 0;

        return {
          origin_id: review.id,
          payload_text: review.text,
          author_name: review.userName || undefined,
          occurred_at: review.date ? new Date(review.date) : new Date(),
          origin_type: "review",
          score: calculateEngagementScore("google_play", {
            rating,
            helpful_count: thumbsUp,
            reply_count: replyCount,
          }),
          source_url: review.url,
          metadata: {
            rating,
            thumbs_up: thumbsUp,
            version: review.version,
            reply: review.replyText,
            reply_date: review.replyDate,
          },
        };
      });

    // Sort by published date descending
    events.sort((a, b) => b.occurred_at.getTime() - a.occurred_at.getTime());

    const newCheckpoint: GooglePlayCheckpoint = {
      last_timestamp:
        events[0]?.occurred_at.toISOString() ?? checkpoint.last_timestamp,
    };

    await ctx.commit(events, newCheckpoint as Record<string, unknown>);
    return {
      status: "complete",
      metadata: {
        items_found: allReviews.length,
        items_skipped: 0,
      },
    };
  }
}
