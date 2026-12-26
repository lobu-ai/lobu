/**
 * Capterra Connector
 *
 * Reads software reviews through the paired Owletto Chrome extension.
 *
 * Capterra fronts its review pages with bot protection, and connector code runs
 * in a V8 isolate with no browser in it. `extensionDomScrape` reads the DOM in
 * the user's own Chrome through a content script, driven by the same selectors
 * the previous in-page extract used.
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

const CAPTERRA_ALLOWED_ORIGINS = ["capterra.com", "*.capterra.com"];

const REVIEW_SCRAPE_CONFIG = {
  scroll: { max: 6, stall: 3, waitMs: 1200, deep: true },
  rowSelector: '[data-test="review-card"], .review-card',
  requireFields: ["text"],
  fields: {
    id: { take: "attr", attr: "data-review-id" },
    // Capterra renders the score as stars; the number lives in the aria-label.
    ratingLabel: {
      selector: '[data-test="rating"], .rating, [aria-label*="star"]',
      take: "attr",
      attr: "aria-label",
    },
    title: {
      selector: '[data-test="review-title"], .review-title, h3, h4',
      take: "text",
      firstLine: true,
    },
    text: {
      selector:
        '[data-test="review-body"], .review-body, .review-content, .review-text',
      take: "text",
    },
    dateAttr: {
      selector: '[data-test="review-date"], .review-date, time',
      take: "attr",
      attr: "datetime",
    },
    dateText: {
      selector: '[data-test="review-date"], .review-date, time',
      take: "text",
      firstLine: true,
    },
    author: {
      selector: '[data-test="reviewer-name"], .reviewer-name, .author',
      take: "text",
      firstLine: true,
    },
    helpful: {
      selector: '[data-test="helpful-count"], .helpful-count',
      take: "text",
      firstLine: true,
    },
  },
} as const;

/** One scraped row: every field is a string or absent. */
interface CapterraRow {
  id?: string;
  ratingLabel?: string;
  title?: string;
  text?: string;
  dateAttr?: string;
  dateText?: string;
  author?: string;
  helpful?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The start of the current `unitMs` period, `count` periods back. */
function periodsAgo(unitMs: number, count: number): Date {
  return new Date((Math.floor(Date.now() / unitMs) - count) * unitMs);
}

/**
 * Capterra dates are frequently relative ("2 weeks ago"). Absolute first, then
 * the relative forms the page uses, then today. Derived dates are rounded to
 * their own unit: the server stores a new version whenever `occurred_at`
 * changes, so a date that moved with the clock would do that on every sync.
 */
function parseReviewDate(dateAttr?: string, dateText?: string): Date {
  const absolute = dateAttr ? new Date(dateAttr) : null;
  if (absolute && !Number.isNaN(absolute.getTime())) return absolute;

  const text = (dateText ?? "").trim();
  if (!text) return periodsAgo(DAY_MS, 0);
  const relative: [RegExp, number][] = [
    [/(\d+)\s+days?\s+ago/i, DAY_MS],
    [/(\d+)\s+weeks?\s+ago/i, 7 * DAY_MS],
    [/(\d+)\s+months?\s+ago/i, 30 * DAY_MS],
  ];
  for (const [pattern, unitMs] of relative) {
    const match = text.match(pattern);
    if (match) return periodsAgo(unitMs, Number.parseInt(match[1], 10));
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? periodsAgo(DAY_MS, 0) : parsed;
}

function normalizeReview(row: CapterraRow, productUrl: string): CapterraReview {
  const title = row.title?.trim() ?? "";
  const text = row.text?.trim() ?? "";
  const author = row.author?.trim() || "Anonymous";
  const date = parseReviewDate(row.dateAttr, row.dateText);
  const ratingMatch = (row.ratingLabel ?? "").match(/(\d+(?:\.\d+)?)/);
  return {
    // A card without its own id is identified by what it says, never by the
    // clock or its place on the page: both differ on the next sync.
    id:
      row.id ||
      `capterra-${createHash("sha256")
        .update([productUrl, author, title, text.slice(0, 80)].join("|"))
        .digest("hex")
        .slice(0, 12)}`,
    rating: ratingMatch ? Number.parseFloat(ratingMatch[1]) : 0,
    title,
    text,
    date: date.toISOString(),
    author,
    helpfulCount:
      Number.parseInt((row.helpful ?? "").replace(/\D/g, ""), 10) || 0,
  };
}

interface CapterraReview {
  id: string;
  rating: number;
  title: string;
  text: string;
  date: string;
  author: string;
  helpfulCount: number;
}

export default class CapterraConnector extends ConnectorRuntime {
  readonly definition: RuntimeConnectorDefinition = {
    key: "capterra",
    name: "Capterra",
    version: "2.1.2",
    faviconDomain: "capterra.com",
    description:
      "Reads software reviews from Capterra through the paired Chrome extension.",
    browser: {
      origins: ["https://www.capterra.com", "https://www.capterra.co.uk"],
    },
    authSchema: {
      methods: [{ type: "none" }],
    },
    feeds: {
      reviews: {
        sync: (ctx) => this.syncFeed(ctx),
        key: "reviews",
        name: "Reviews",
        description: "Capterra software reviews",
        configSchema: {
          type: "object",
          required: ["product_id"],
          properties: {
            product_id: {
              type: "string",
              description: 'Capterra product ID (e.g., "12345")',
              minLength: 1,
            },
            product_name: {
              type: "string",
              description:
                'Product name slug for URL (e.g., "spotify"). Optional - Capterra will redirect without it.',
              minLength: 1,
            },
            vendor_name: {
              type: "string",
              description:
                'Vendor/company name (e.g., "Spotify AB"). Optional but recommended for disambiguation.',
              minLength: 1,
            },
          },
        },
        eventKinds: {
          review: {
            description: "A Capterra software review",
            metadataSchema: {
              type: "object",
              properties: {
                rating: { type: "number", description: "Star rating (0-5)" },
                helpful_count: {
                  type: "number",
                  description: "Number of helpful votes",
                },
              },
            },
          },
        },
      },
    },
  };

  private async syncFeed(ctx: SyncContext): Promise<SyncResult> {
    const productId = ctx.config.product_id as string;
    const productName = ctx.config.product_name as string | undefined;

    const baseUrl = productName
      ? `https://www.capterra.com/p/${productId}/${productName}/reviews`
      : `https://www.capterra.com/p/${productId}/reviews`;

    const dispatcher = requireBrowser(ctx);
    const { items: rows } = await extensionDomScrape<CapterraRow>({
      dispatcher,
      url: baseUrl,
      config: REVIEW_SCRAPE_CONFIG,
      parseRows: (raw) => raw as CapterraRow[],
      allowedOrigins: CAPTERRA_ALLOWED_ORIGINS,
    });

    const reviews = rows
      .map((row) => normalizeReview(row, baseUrl))
      .filter((review) => review.text.length > 0);

    const events: EventEnvelope[] = reviews.map((review) => {
      const engagementData = {
        rating: review.rating,
        helpful_count: review.helpfulCount,
      };

      return {
        origin_id: review.id,
        title: review.title,
        payload_text: review.text,
        author_name: review.author,
        occurred_at: new Date(review.date),
        origin_type: "review",
        score: calculateEngagementScore("capterra", engagementData),
        source_url: baseUrl,
        metadata: engagementData,
      };
    });

    await ctx.commit(events, ctx.checkpoint);
    return {
      status: "complete",
      metadata: {
        items_found: events.length,
        items_skipped: rows.length - reviews.length,
      },
    };
  }
}
