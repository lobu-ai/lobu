/**
 * Google Ads Keyword Planner connector (lobu-team project-owned) — read-only.
 *
 * Two read actions backed by KeywordPlanIdeaService:
 *
 *   - `keyword_ideas({ keywords, url?, ... })` → ideas with historical metrics
 *     via `generateKeywordIdeas` (1–20 seed keywords).
 *   - `keyword_historical_metrics({ keywords, ... })` → historical search
 *     volume, competition and bid metrics for an existing keyword list (up to
 *     10,000 keywords), including `monthly_search_volumes` for up to 4 years.
 *
 * Auth is Google OAuth (`https://www.googleapis.com/auth/adwords`) plus the
 * connection options `customer_id`, optional `login_customer_id` (manager
 * account) and optional `developer_token` when the Google Cloud project still
 * uses one. Nothing secret is logged or persisted by this connector.
 *
 * Read-only: no KeywordPlan, campaign, ad group, or mutating API is called.
 * Keyword Planning methods are limited to 1 request/second per customer ID;
 * the HTTP retry loop backs off on 429/5xx (`RESOURCE_EXHAUSTED`). Google's
 * docs recommend caching responses locally: ideas are stable for hours/days
 * and historical metrics refresh monthly.
 */

import {
  type ActionContext,
  type ActionResult,
  ConnectorRuntime,
  HttpStatusError,
  type RuntimeConnectorDefinition,
  withHttpRetry,
} from "@lobu/connector-sdk";

const API_VERSION = "v26";
const API_BASE = `https://googleads.googleapis.com/${API_VERSION}`;
const ADWORDS_SCOPE = "https://www.googleapis.com/auth/adwords";

const DEFAULT_LOCATION_CODE = 2840; // United States
const DEFAULT_LANGUAGE_CONSTANT = 1000; // English
const MAX_IDEA_SEED_KEYWORDS = 20;
const MAX_HISTORICAL_KEYWORDS = 10_000;
const MAX_LOCATION_CODES = 10;
const MAX_PAGE_SIZE = 10_000;
const DEFAULT_PAGE_SIZE = 1000;
const MAX_KEYWORD_LENGTH = 700;
const MAX_URL_LENGTH = 2048;
const MAX_PAGE_TOKEN_LENGTH = 4096;

type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

const NETWORKS = ["GOOGLE_SEARCH", "GOOGLE_SEARCH_AND_PARTNERS"] as const;
type KeywordPlanNetwork = (typeof NETWORKS)[number];

interface GoogleAdsConfig {
  customerId: string;
  loginCustomerId?: string;
  developerToken?: string;
}

interface MonthlySearchVolume {
  year: number;
  month: number;
  monthly_searches: number | null;
}

interface KeywordMetricsFields {
  avg_monthly_searches: number | null;
  monthly_search_volumes: MonthlySearchVolume[];
  competition: string | null;
  competition_index: number | null;
  low_top_of_page_bid_micros: number | null;
  high_top_of_page_bid_micros: number | null;
  average_cpc_micros: number | null;
}

interface KeywordRow extends KeywordMetricsFields {
  keyword: string;
  close_variants: string[];
}

interface YearMonthRange {
  start: { year: number; month: number };
  end: { year: number; month: number };
}

const yearMonthSchema = {
  type: "object",
  additionalProperties: false,
  required: ["year", "month"],
  properties: {
    year: { type: "integer", minimum: 2000, maximum: 2100 },
    month: { type: "integer", minimum: 1, maximum: 12 },
  },
};

const yearMonthRangeSchema = {
  type: "object",
  additionalProperties: false,
  required: ["start", "end"],
  description:
    "Optional inclusive historical range. Defaults to the past 12 months; search metrics are available for the past 4 years.",
  properties: {
    start: yearMonthSchema,
    end: yearMonthSchema,
  },
};

const targetingProperties = {
  location_codes: {
    type: "array",
    maxItems: MAX_LOCATION_CODES,
    items: { type: "integer", minimum: 1 },
    default: [DEFAULT_LOCATION_CODE],
    description:
      "Up to 10 geo target constant IDs (e.g. 2840 = United States). Pass [] to target all geographies.",
  },
  language: {
    type: ["integer", "string", "null"],
    default: DEFAULT_LANGUAGE_CONSTANT,
    description:
      "Language constant ID (e.g. 1000 = English), optionally as languageConstants/1000. Pass null to include all languages.",
  },
  keyword_plan_network: {
    type: "string",
    enum: [...NETWORKS],
    default: "GOOGLE_SEARCH",
    description:
      "Google Search only (default) or GOOGLE_SEARCH_AND_PARTNERS. The API's own default is GOOGLE_SEARCH_AND_PARTNERS.",
  },
  include_adult_keywords: {
    type: "boolean",
    default: false,
    description: "Include adult keywords in results. Defaults to false.",
  },
  include_average_cpc: {
    type: "boolean",
    default: false,
    description:
      "Include average cost-per-click (legacy compatibility field). Defaults to false.",
  },
  year_month_range: yearMonthRangeSchema,
};

const keywordIdeasInputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["keywords"],
  properties: {
    keywords: {
      type: "array",
      minItems: 1,
      maxItems: MAX_IDEA_SEED_KEYWORDS,
      items: { type: "string", minLength: 1, maxLength: MAX_KEYWORD_LENGTH },
      description: `Seed keywords (1–${MAX_IDEA_SEED_KEYWORDS} per request).`,
    },
    url: {
      type: "string",
      maxLength: MAX_URL_LENGTH,
      description:
        "Optional HTTP(S) URL used with the keywords (KeywordAndUrlSeed) to refine ideas.",
    },
    page_size: {
      type: "integer",
      minimum: 1,
      maximum: MAX_PAGE_SIZE,
      default: DEFAULT_PAGE_SIZE,
      description: `Maximum ideas per page (up to ${MAX_PAGE_SIZE}).`,
    },
    page_token: {
      type: "string",
      maxLength: MAX_PAGE_TOKEN_LENGTH,
      description: "next_page_token from a previous keyword_ideas response.",
    },
    ...targetingProperties,
  },
};

const historicalMetricsInputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["keywords"],
  properties: {
    keywords: {
      type: "array",
      minItems: 1,
      maxItems: MAX_HISTORICAL_KEYWORDS,
      items: { type: "string", minLength: 1, maxLength: MAX_KEYWORD_LENGTH },
      description: `Keywords to look up (up to ${MAX_HISTORICAL_KEYWORDS.toLocaleString("en-US")} per request; close variants are deduplicated by Google).`,
    },
    ...targetingProperties,
  },
};

// ── Validation helpers ───────────────────────────────────────────────────

function invalid(message: string): never {
  throw Object.assign(new Error(message), { code: "VALIDATION" as const });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function requireInteger(value: unknown, field: string): number {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  invalid(`${field} must be an integer.`);
}

function normalizeCustomerId(value: unknown, field: string): string {
  if (typeof value !== "string" && typeof value !== "number") {
    invalid(
      `${field} is required and must be a 10-digit Google Ads customer ID.`
    );
  }
  const digits = String(value).replace(/[\s-]/g, "");
  if (!/^\d{10}$/.test(digits)) {
    invalid(
      `${field} must be a 10-digit Google Ads customer ID (hyphens optional).`
    );
  }
  return digits;
}

function readConfig(config: Record<string, unknown>): GoogleAdsConfig {
  const customerId = normalizeCustomerId(config.customer_id, "customer_id");
  const loginRaw = config.login_customer_id;
  const loginCustomerId =
    loginRaw === undefined || loginRaw === null || loginRaw === ""
      ? undefined
      : normalizeCustomerId(loginRaw, "login_customer_id");
  if (
    config.developer_token !== undefined &&
    config.developer_token !== null &&
    typeof config.developer_token !== "string"
  ) {
    invalid("developer_token must be a string.");
  }
  const developerToken =
    typeof config.developer_token === "string"
      ? config.developer_token.trim()
      : "";
  return {
    customerId,
    loginCustomerId,
    ...(developerToken ? { developerToken } : {}),
  };
}

function requireAccessToken(credentials: ActionContext["credentials"]): string {
  const token = credentials?.accessToken;
  if (typeof token !== "string" || !token.trim()) {
    throw Object.assign(
      new Error(
        "Google Ads API requires OAuth authentication — connect the Google Ads account with the https://www.googleapis.com/auth/adwords scope."
      ),
      { code: "AUTH_MISSING" as const }
    );
  }
  return token.trim();
}

function parseKeywords(value: unknown, max: number, field: string): string[] {
  if (!Array.isArray(value)) invalid(`${field} must be an array of keywords.`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") invalid(`${field} entries must be strings.`);
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > MAX_KEYWORD_LENGTH) {
      invalid(
        `${field} entries must be at most ${MAX_KEYWORD_LENGTH} characters.`
      );
    }
    out.push(trimmed);
  }
  if (out.length === 0) invalid(`${field} must contain at least one keyword.`);
  if (out.length > max) {
    invalid(`${field} accepts at most ${max} keywords per request.`);
  }
  return out;
}

function parseLocationCodes(value: unknown): number[] {
  if (value === undefined) return [DEFAULT_LOCATION_CODE];
  if (!Array.isArray(value)) {
    invalid(
      "location_codes must be an array of numeric geo target constant IDs."
    );
  }
  if (value.length > MAX_LOCATION_CODES) {
    invalid(
      `location_codes accepts at most ${MAX_LOCATION_CODES} entries per request.`
    );
  }
  const out = new Set<number>();
  for (const item of value) {
    let code: number;
    if (typeof item === "number") {
      code = item;
    } else if (typeof item === "string") {
      const match = item.trim().match(/^(?:geoTargetConstants\/)?(\d+)$/);
      if (!match)
        invalid("location_codes entries must be numeric geo target IDs.");
      code = Number(match[1]);
    } else {
      invalid("location_codes entries must be numeric geo target IDs.");
    }
    if (!Number.isInteger(code) || code <= 0) {
      invalid("location_codes entries must be positive integers.");
    }
    out.add(code);
  }
  return [...out];
}

function parseLanguage(value: unknown): number | null {
  if (value === undefined) return DEFAULT_LANGUAGE_CONSTANT;
  if (value === null) return null;
  let id: number;
  if (typeof value === "number") {
    id = value;
  } else if (typeof value === "string") {
    const match = value.trim().match(/^(?:languageConstants\/)?(\d+)$/);
    if (!match) {
      invalid(
        "language must be a numeric language constant ID (e.g. 1000 for English) or languageConstants/<id>."
      );
    }
    id = Number(match[1]);
  } else {
    invalid(
      "language must be a numeric language constant ID or null for all languages."
    );
  }
  if (!Number.isInteger(id) || id <= 0) {
    invalid("language must be a positive integer language constant ID.");
  }
  return id;
}

function parseNetwork(value: unknown): KeywordPlanNetwork {
  if (value === undefined) return "GOOGLE_SEARCH";
  if (
    typeof value === "string" &&
    (NETWORKS as readonly string[]).includes(value)
  ) {
    return value as KeywordPlanNetwork;
  }
  invalid(`keyword_plan_network must be one of: ${NETWORKS.join(", ")}.`);
}

function parseBoolean(
  value: unknown,
  fallback: boolean,
  field: string
): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") invalid(`${field} must be a boolean.`);
  return value;
}

function parsePageSize(value: unknown): number {
  if (value === undefined) return DEFAULT_PAGE_SIZE;
  const size = requireInteger(value, "page_size");
  if (size < 1 || size > MAX_PAGE_SIZE) {
    invalid(`page_size must be between 1 and ${MAX_PAGE_SIZE}.`);
  }
  return size;
}

function parsePageToken(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > MAX_PAGE_TOKEN_LENGTH) {
    invalid(
      `page_token must be a string of at most ${MAX_PAGE_TOKEN_LENGTH} characters.`
    );
  }
  return value;
}

function parseOptionalUrl(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > MAX_URL_LENGTH) {
    invalid(
      `url must be an HTTP(S) URL of at most ${MAX_URL_LENGTH} characters.`
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    invalid("url must be a valid HTTP(S) URL.");
  }
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password
  ) {
    invalid("url must be an HTTP(S) URL without credentials.");
  }
  return parsed.toString();
}

function parseYearMonthRange(value: unknown): YearMonthRange | undefined {
  if (value === undefined || value === null) return undefined;
  const range = asRecord(value);
  if (!range) invalid("year_month_range must be an object with start and end.");
  const readMonth = (raw: unknown, field: string) => {
    const item = asRecord(raw);
    if (!item) invalid(`${field} must be an object with year and month.`);
    const year = requireInteger(item.year, `${field}.year`);
    const month = requireInteger(item.month, `${field}.month`);
    if (year < 2000 || year > 2100) {
      invalid(`${field}.year must be between 2000 and 2100.`);
    }
    if (month < 1 || month > 12) {
      invalid(`${field}.month must be between 1 and 12.`);
    }
    return { year, month };
  };
  const start = readMonth(range.start, "year_month_range.start");
  const end = readMonth(range.end, "year_month_range.end");
  if (start.year * 12 + start.month > end.year * 12 + end.month) {
    invalid("year_month_range.start must not be after end.");
  }
  return { start, end };
}

function buildHistoricalMetricsOptions(
  input: Record<string, unknown>
): Record<string, unknown> | undefined {
  const options: Record<string, unknown> = {};
  if (parseBoolean(input.include_average_cpc, false, "include_average_cpc")) {
    options.includeAverageCpc = true;
  }
  const range = parseYearMonthRange(input.year_month_range);
  if (range) options.yearMonthRange = range;
  return Object.keys(options).length > 0 ? options : undefined;
}

// ── Response parsing helpers ─────────────────────────────────────────────

const MONTHS: Record<string, number> = {
  JANUARY: 1,
  FEBRUARY: 2,
  MARCH: 3,
  APRIL: 4,
  MAY: 5,
  JUNE: 6,
  JULY: 7,
  AUGUST: 8,
  SEPTEMBER: 9,
  OCTOBER: 10,
  NOVEMBER: 11,
  DECEMBER: 12,
};

function asString(value: unknown): string | null {
  return typeof value === "string" ? value.trim() : null;
}

function integerOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    return Number.isFinite(value) ? Math.trunc(value) : null;
  }
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function parseMonth(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) {
    return value >= 1 && value <= 12 ? value : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    return parsed >= 1 && parsed <= 12 ? parsed : null;
  }
  return MONTHS[trimmed.toUpperCase()] ?? null;
}

function parseMetrics(metrics: Record<string, unknown>): KeywordMetricsFields {
  const monthlyRaw =
    metrics.monthlySearchVolumes ?? metrics.monthly_search_volumes;
  const monthly_search_volumes: MonthlySearchVolume[] = [];
  if (Array.isArray(monthlyRaw)) {
    for (const entry of monthlyRaw) {
      const record = asRecord(entry);
      if (!record) continue;
      const year = integerOrNull(record.year);
      const month = parseMonth(record.month);
      if (year === null || month === null) continue;
      const searches = integerOrNull(
        record.monthlySearches ?? record.monthly_searches
      );
      monthly_search_volumes.push({
        year,
        month,
        monthly_searches: searches,
      });
    }
  }
  return {
    avg_monthly_searches: integerOrNull(
      metrics.avgMonthlySearches ?? metrics.avg_monthly_searches
    ),
    monthly_search_volumes,
    competition: asString(metrics.competition),
    competition_index: integerOrNull(
      metrics.competitionIndex ?? metrics.competition_index
    ),
    low_top_of_page_bid_micros: integerOrNull(
      metrics.lowTopOfPageBidMicros ?? metrics.low_top_of_page_bid_micros
    ),
    high_top_of_page_bid_micros: integerOrNull(
      metrics.highTopOfPageBidMicros ?? metrics.high_top_of_page_bid_micros
    ),
    average_cpc_micros: integerOrNull(
      metrics.averageCpcMicros ?? metrics.average_cpc_micros
    ),
  };
}

function parseKeywordRow(value: unknown, metricsKeys: string[]): KeywordRow {
  const record = asRecord(value);
  if (!record) {
    throw new Error("Google Ads API returned an invalid keyword result.");
  }
  const keyword = asString(record.text);
  if (!keyword) {
    throw new Error("Google Ads API returned a keyword result without text.");
  }
  const rawVariants = record.closeVariants ?? record.close_variants;
  const close_variants = Array.isArray(rawVariants)
    ? rawVariants
        .map((variant) => asString(variant))
        .filter((variant): variant is string => Boolean(variant))
    : [];
  let metricsRecord: Record<string, unknown> = {};
  for (const key of metricsKeys) {
    const candidate = asRecord(record[key]);
    if (candidate) {
      metricsRecord = candidate;
      break;
    }
  }
  return {
    keyword,
    close_variants,
    ...parseMetrics(metricsRecord),
  };
}

function parseKeywordIdeasResponse(payload: unknown): {
  keywords: KeywordRow[];
  total_size: number | null;
  next_page_token: string | null;
} {
  const record = asRecord(payload);
  if (!record) {
    throw new Error(
      "Google Ads API returned an invalid keyword ideas response."
    );
  }
  if (record.results !== undefined && !Array.isArray(record.results)) {
    throw new Error(
      "Google Ads API returned an invalid keyword ideas results list."
    );
  }
  const keywords = Array.isArray(record.results)
    ? record.results.map((row) =>
        parseKeywordRow(row, ["keywordIdeaMetrics", "keyword_idea_metrics"])
      )
    : [];
  return {
    keywords,
    total_size: integerOrNull(record.totalSize ?? record.total_size),
    next_page_token:
      asString(record.nextPageToken ?? record.next_page_token) ?? null,
  };
}

function parseHistoricalMetricsResponse(payload: unknown): KeywordRow[] {
  const record = asRecord(payload);
  if (!record) {
    throw new Error(
      "Google Ads API returned an invalid keyword historical metrics response."
    );
  }
  if (record.results !== undefined && !Array.isArray(record.results)) {
    throw new Error(
      "Google Ads API returned an invalid keyword historical metrics results list."
    );
  }
  return Array.isArray(record.results)
    ? record.results.map((row) =>
        parseKeywordRow(row, ["keywordMetrics", "keyword_metrics"])
      )
    : [];
}

function classifyActionError(
  err: unknown
): ActionResult["error_code"] | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  if (
    code === "AUTH_MISSING" ||
    code === "AUTH_INVALID" ||
    code === "RATE_LIMITED" ||
    code === "VALIDATION" ||
    code === "NOT_FOUND" ||
    code === "PERMISSION" ||
    code === "UPSTREAM_5XX"
  ) {
    return code;
  }
  if (err instanceof HttpStatusError) {
    if (err.status === 401 || err.status === 403) return "AUTH_INVALID";
    if (err.status === 429) return "RATE_LIMITED";
    if (err.status === 404) return "NOT_FOUND";
    if (err.status === 400) return "VALIDATION";
    if (err.status >= 500) return "UPSTREAM_5XX";
  }
  return undefined;
}

// ── Connector ────────────────────────────────────────────────────────────

export default class GoogleAdsConnector extends ConnectorRuntime {
  readonly definition: RuntimeConnectorDefinition = {
    key: "google.ads",
    name: "Google Ads Keyword Planner (read only)",
    description:
      "Read-only Google Ads Keyword Planner ideas and historical search-volume metrics via KeywordPlanIdeaService. No campaigns, plans or mutations. Google's docs recommend caching results locally; bids are in the Ads account currency.",
    version: "1.0.0",
    faviconDomain: "ads.google.com",
    authSchema: {
      methods: [
        {
          type: "oauth",
          provider: "google",
          required: true,
          requiredScopes: [ADWORDS_SCOPE],
          clientIdKey: "GOOGLE_CLIENT_ID",
          clientSecretKey: "GOOGLE_CLIENT_SECRET",
          tokenUrl: "https://oauth2.googleapis.com/token",
          tokenEndpointAuthMethod: "client_secret_post",
          setupInstructions:
            "Enable the Google Ads API in the Google Cloud project behind your OAuth client, apply for Explorer or Basic access on the Google Ads API Overview page, add {{redirect_uri}} as an authorized redirect URI for the https://www.googleapis.com/auth/adwords scope, then connect a Google account with access to the configured Google Ads customer ID. If your project still requires a developer token, add it under the connection options.",
        },
      ],
    },
    optionsSchema: {
      type: "object",
      additionalProperties: false,
      required: ["customer_id"],
      properties: {
        customer_id: {
          type: "string",
          pattern: "^[0-9]{3}-?[0-9]{3}-?[0-9]{4}$",
          title: "Google Ads customer ID",
          description:
            "Target Google Ads customer ID (10 digits; hyphens optional).",
        },
        login_customer_id: {
          type: "string",
          pattern: "^[0-9]{3}-?[0-9]{3}-?[0-9]{4}$",
          title: "Manager account ID (optional)",
          description:
            "Manager customer ID sent as login-customer-id when calling through a manager account.",
        },
        developer_token: {
          type: "string",
          format: "password",
          title: "Developer token (optional)",
          description:
            "Google Ads API developer token for projects that still require the developer-token header.",
        },
      },
    },
    actions: {
      keyword_ideas: {
        key: "keyword_ideas",
        name: "Keyword ideas",
        kind: "read",
        description:
          "Discover Google Ads Keyword Planner keyword ideas with historical metrics via GenerateKeywordIdeas. Read-only: no KeywordPlan or campaign is created. Up to 20 seed keywords and 10 geo targets per request; 1 request/second per customer ID. Responses are stable for hours/days and historical volume refreshes monthly — cache results locally. Bids are in the Ads account currency.",
        annotations: {
          readOnlyHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: keywordIdeasInputSchema,
      },
      keyword_historical_metrics: {
        key: "keyword_historical_metrics",
        name: "Keyword historical metrics",
        kind: "read",
        description:
          "Retrieve Google Ads Keyword Planner historical search volume, competition and bid metrics for an existing keyword list (up to 10,000 keywords per request) via GenerateKeywordHistoricalMetrics. Includes monthly_search_volumes for up to the past 4 years; Google deduplicates close variants, so fewer rows can be returned than requested. Read-only; no KeywordPlan or campaign is created; 1 request/second per customer ID. Cache results locally. Bids are in the Ads account currency.",
        annotations: {
          readOnlyHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: historicalMetricsInputSchema,
      },
    },
  };

  fetchImpl: FetchLike = fetch;

  async execute(ctx: ActionContext): Promise<ActionResult> {
    try {
      if (ctx.actionKey === "keyword_ideas")
        return await this.keywordIdeas(ctx);
      if (ctx.actionKey === "keyword_historical_metrics") {
        return await this.keywordHistoricalMetrics(ctx);
      }
      return { success: false, error: `Unknown action '${ctx.actionKey}'` };
    } catch (err) {
      const error_code = classifyActionError(err);
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
        ...(error_code ? { error_code } : {}),
      };
    }
  }

  private async request<T>(
    accessToken: string,
    config: GoogleAdsConfig,
    action: "generateKeywordIdeas" | "generateKeywordHistoricalMetrics",
    body: Record<string, unknown>
  ): Promise<T> {
    const url = `${API_BASE}/customers/${config.customerId}:${action}`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    };
    if (config.developerToken) {
      headers["developer-token"] = config.developerToken;
    }
    if (config.loginCustomerId) {
      headers["login-customer-id"] = config.loginCustomerId;
    }
    return await withHttpRetry(
      async () => {
        const response = await this.fetchImpl(url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        });
        if (!response.ok) {
          const text = await response.text().catch(() => "");
          throw new HttpStatusError({
            prefix: "Google Ads API",
            method: "POST",
            url,
            status: response.status,
            statusText: response.statusText,
            bodyText: text.slice(0, 500),
          });
        }
        return (await response.json()) as T;
      },
      { operation: `Google Ads ${action}` }
    );
  }

  private async keywordIdeas(ctx: ActionContext): Promise<ActionResult> {
    const accessToken = requireAccessToken(ctx.credentials);
    const config = readConfig(ctx.config);
    const input = ctx.input;
    const keywords = parseKeywords(
      input.keywords,
      MAX_IDEA_SEED_KEYWORDS,
      "keywords"
    );
    const url = parseOptionalUrl(input.url);
    const locationCodes = parseLocationCodes(input.location_codes);
    const language = parseLanguage(input.language);
    const network = parseNetwork(input.keyword_plan_network);
    const includeAdult = parseBoolean(
      input.include_adult_keywords,
      false,
      "include_adult_keywords"
    );
    const pageSize = parsePageSize(input.page_size);
    const pageToken = parsePageToken(input.page_token);
    const historical = buildHistoricalMetricsOptions(input);

    const body: Record<string, unknown> = {
      geoTargetConstants: locationCodes.map(
        (code) => `geoTargetConstants/${code}`
      ),
      keywordPlanNetwork: network,
      includeAdultKeywords: includeAdult,
      pageSize,
    };
    if (language !== null) body.language = `languageConstants/${language}`;
    if (pageToken) body.pageToken = pageToken;
    if (historical) body.historicalMetricsOptions = historical;
    if (url) body.keywordAndUrlSeed = { keywords, url };
    else body.keywordSeed = { keywords };

    const response = await this.request<unknown>(
      accessToken,
      config,
      "generateKeywordIdeas",
      body
    );
    const parsed = parseKeywordIdeasResponse(response);
    return {
      success: true,
      output: {
        customer_id: config.customerId,
        location_codes: locationCodes,
        language,
        keyword_plan_network: network,
        total_size: parsed.total_size,
        next_page_token: parsed.next_page_token,
        keywords: parsed.keywords,
      },
    };
  }

  private async keywordHistoricalMetrics(
    ctx: ActionContext
  ): Promise<ActionResult> {
    const accessToken = requireAccessToken(ctx.credentials);
    const config = readConfig(ctx.config);
    const input = ctx.input;
    const keywords = parseKeywords(
      input.keywords,
      MAX_HISTORICAL_KEYWORDS,
      "keywords"
    );
    const locationCodes = parseLocationCodes(input.location_codes);
    const language = parseLanguage(input.language);
    const network = parseNetwork(input.keyword_plan_network);
    const includeAdult = parseBoolean(
      input.include_adult_keywords,
      false,
      "include_adult_keywords"
    );
    const historical = buildHistoricalMetricsOptions(input);

    const body: Record<string, unknown> = {
      keywords,
      geoTargetConstants: locationCodes.map(
        (code) => `geoTargetConstants/${code}`
      ),
      keywordPlanNetwork: network,
      includeAdultKeywords: includeAdult,
    };
    if (language !== null) body.language = `languageConstants/${language}`;
    if (historical) body.historicalMetricsOptions = historical;

    const response = await this.request<unknown>(
      accessToken,
      config,
      "generateKeywordHistoricalMetrics",
      body
    );
    const rows = parseHistoricalMetricsResponse(response);
    return {
      success: true,
      output: {
        customer_id: config.customerId,
        location_codes: locationCodes,
        language,
        keyword_plan_network: network,
        keywords_requested: keywords.length,
        keywords_found: rows.length,
        keywords: rows,
      },
    };
  }
}
