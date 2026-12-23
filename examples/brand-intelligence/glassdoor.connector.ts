/**
 * Glassdoor Connector (V1 runtime)
 *
 * Reads employee reviews through the paired Owletto Chrome extension.
 *
 * Glassdoor sits behind bot protection that a headless browser does not get
 * past, and connector code runs in a V8 isolate with no browser in it at all.
 * `extensionDomScrape` reads the DOM in the user's own signed-in Chrome via a
 * content script — declarative selectors in, rows out — which is the only path
 * to this page that both works and stays inside the isolate.
 */

import { createHash } from "node:crypto";
import {
  requireBrowser,
  type RuntimeConnectorDefinition,
  ConnectorRuntime,
  calculateEngagementScore,
  type EventEnvelope,
  extensionDomScrape,
  type SyncContext,
  type SyncResult,
} from "@lobu/connector-sdk";

// glassdoor.com sends UK visitors to the .co.uk site.
const GLASSDOOR_ORIGINS = [
  "https://www.glassdoor.com",
  "https://www.glassdoor.co.uk",
];
const GLASSDOOR_ALLOWED_ORIGINS = [
  "glassdoor.com",
  "*.glassdoor.com",
  "glassdoor.co.uk",
  "*.glassdoor.co.uk",
];

// Derived from the live Glassdoor review DOM. Glassdoor's class names carry a
// build hash, so fields use its `data-test` hooks where the card has one.
const REVIEW_SCRAPE_CONFIG = {
  scroll: { max: 6, stall: 3, waitMs: 1200, deep: true },
  loggedOutWhen: { pathRegex: "/(profile/login|member/login)\\b" },
  rowSelector: '[data-test="review-detail"]',
  requireFields: ["body"],
  fields: {
    link: { selector: 'a[href*="-RVW"]', take: "attr", attr: "href" },
    rating: {
      selector: '[data-test="review-rating-label"]',
      take: "text",
      firstLine: true,
    },
    title: { selector: "h3", take: "text", firstLine: true },
    pros: { selector: '[data-test="review-text-PROS"]', take: "text" },
    cons: { selector: '[data-test="review-text-CONS"]', take: "text" },
    date: { selector: '[class*="reviewDate"]', take: "text", firstLine: true },
    author: {
      selector: '[data-test="content-avatar-label"]',
      take: "text",
      firstLine: true,
    },
    // Whole-card text, so `requireFields` can reject an empty shell row.
    body: { take: "text" },
  },
} as const;

/**
 * Generates a deterministic external ID for a Glassdoor review.
 * Uses the native review ID from its link when available, otherwise
 * derives a stable hash from review content to avoid duplicates.
 */
function deriveReviewExternalId(
  reviewsUrl: URL,
  review: GlassdoorReview
): string {
  if (review.id) return review.id;

  const contentKey = [
    review.date,
    review.author,
    (review.title || review.pros || review.cons).slice(0, 80),
  ]
    .filter(Boolean)
    .join("|");

  const hash = createHash("sha256")
    .update(`${reviewsUrl.pathname}|${contentKey}`)
    .digest("hex")
    .slice(0, 12);
  return `glassdoor-${hash}`;
}

/**
 * Raw review data extracted from a Glassdoor page
 */
interface GlassdoorReview {
  id: string;
  link: string;
  rating: number;
  title: string;
  pros: string;
  cons: string;
  date: string;
  author: string;
}

interface GlassdoorConfig {
  reviews_url: string;
  lookback_days?: number;
}

export default class GlassdoorConnector extends ConnectorRuntime {
  readonly definition: RuntimeConnectorDefinition = {
    key: "glassdoor",
    name: "Glassdoor",
    description:
      "Reads employee reviews from Glassdoor through the paired Chrome extension.",
    version: "3.0.0",
    faviconDomain: "glassdoor.com",
    browser: {
      origins: GLASSDOOR_ORIGINS,
    },
    authSchema: {
      methods: [{ type: "none" }],
    },
    feeds: {
      reviews: {
        sync: (ctx) => this.syncFeed(ctx),
        key: "reviews",
        name: "Employee Reviews",
        description: "Reads employee reviews for a given company.",
        configSchema: {
          type: "object",
          required: ["reviews_url"],
          properties: {
            reviews_url: {
              type: "string",
              format: "uri",
              description:
                "The company's Glassdoor reviews page, e.g. https://www.glassdoor.com/Reviews/Acme-Reviews-E1234.htm",
            },
            lookback_days: {
              type: "integer",
              minimum: 1,
              maximum: 730,
              default: 365,
              description:
                "Number of days to look back for historical data. Default: 365 (1 year). Maximum: 730 (2 years).",
            },
          },
        },
        eventKinds: {
          review: {
            description: "A Glassdoor employee review",
            metadataSchema: {
              type: "object",
              properties: {
                rating: { type: "number", description: "Overall rating (0-5)" },
                title: { type: "string", description: "Review headline" },
                pros: { type: "string" },
                cons: { type: "string" },
              },
            },
          },
        },
      },
    },
  };

  private async syncFeed(ctx: SyncContext): Promise<SyncResult> {
    const config = ctx.config as unknown as GlassdoorConfig;
    const reviewsUrl = new URL(config.reviews_url);
    if (!GLASSDOOR_ORIGINS.includes(reviewsUrl.origin)) {
      throw new Error(
        "reviews_url must be a reviews page on www.glassdoor.com or www.glassdoor.co.uk"
      );
    }

    const dispatcher = requireBrowser(ctx);
    const { items: rows, loggedIn } = await extensionDomScrape<GlassdoorRow>({
      dispatcher,
      url: reviewsUrl.href,
      config: REVIEW_SCRAPE_CONFIG,
      parseRows: (raw) => raw as GlassdoorRow[],
      allowedOrigins: GLASSDOOR_ALLOWED_ORIGINS,
      // Signed-out visitors see only the first few reviews; a signed-in browser
      // sees the full page.
    });

    if (!loggedIn) {
      throw Object.assign(
        new Error(
          "Glassdoor reviews could not be read — a login or bot wall blocked the page. Open glassdoor.com in the paired Chrome profile, sign in, then re-run."
        ),
        { code: "AUTH_MISSING" as const }
      );
    }

    // An out-of-date address and changed page markup both look like no rows.
    if (rows.length === 0) {
      throw new Error(
        "No reviews found on the Glassdoor page. Check that reviews_url still opens the company's reviews."
      );
    }

    const reviews = rows
      .map((row) => normalizeReview(row))
      .filter((review) => Boolean(review.pros || review.cons));
    const itemsSkipped = rows.length - reviews.length;

    const events: EventEnvelope[] = reviews.map((review) => {
      const externalId = deriveReviewExternalId(reviewsUrl, review);
      const content = `${review.title}\n\nPros: ${review.pros}\n\nCons: ${review.cons}`;

      return {
        origin_id: externalId,
        payload_text: content,
        author_name: review.author || undefined,
        occurred_at: review.date ? new Date(review.date) : new Date(),
        origin_type: "review",
        score: calculateEngagementScore("glassdoor", { rating: review.rating }),
        source_url: new URL(review.link, reviewsUrl).href,
        metadata: {
          rating: review.rating,
          title: review.title,
          pros: review.pros,
          cons: review.cons,
        },
      };
    });

    await ctx.commit(events, ctx.checkpoint);
    return {
      status: "complete",
      metadata: { items_found: events.length, items_skipped: itemsSkipped },
    };
  }
}

/**
 * One scraped row, as the extension's declarative engine returns it: every
 * field is a string or absent, so the numeric rating and the date are parsed
 * here rather than in the page.
 */
interface GlassdoorRow {
  link?: string;
  rating?: string;
  title?: string;
  pros?: string;
  cons?: string;
  date?: string;
  author?: string;
}

function normalizeReview(row: GlassdoorRow): GlassdoorReview {
  const link = row.link ?? "";
  return {
    // .../Employee-Review-Acme-E1234-RVW5678.htm
    id: link.split("-RVW")[1]?.replace(".htm", "") ?? "",
    link,
    rating: Number.parseFloat(row.rating ?? "0") || 0,
    title: row.title?.trim() ?? "",
    pros: row.pros?.trim() ?? "",
    cons: row.cons?.trim() ?? "",
    date: row.date?.trim() ?? "",
    author: row.author?.trim() ?? "",
  };
}
