import { describe, expect, it } from "bun:test";
import type { ActionContext } from "@lobu/connector-sdk";
import GoogleAdsConnector from "../google-ads.connector.ts";

const config = {
  customer_id: "123-456-7890",
  login_customer_id: "999-888-7777",
};
const credentials = {
  provider: "google",
  accessToken: "synthetic-access-token",
};

type RecordedCall = {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
};

function fakeApi(
  responder: (call: RecordedCall) => Response | Promise<Response>
) {
  const calls: RecordedCall[] = [];
  const fetchImpl = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const call: RecordedCall = {
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    };
    calls.push(call);
    return await responder(call);
  };
  return { calls, fetchImpl };
}

function actionContext(
  actionKey: string,
  input: Record<string, unknown>,
  overrides: Record<string, unknown> = {}
): ActionContext {
  return {
    actionKey,
    input,
    config,
    credentials,
    run: { id: "run-google-ads-test" },
    ...overrides,
  } as unknown as ActionContext;
}

function connectorWith(
  responder: (call: RecordedCall) => Response | Promise<Response>
) {
  const api = fakeApi(responder);
  const connector = new GoogleAdsConnector();
  connector.fetchImpl = api.fetchImpl;
  return { connector, api };
}

describe("Google Ads Keyword Planner connector", () => {
  it("returns normalized keyword ideas, pagination and monthly volumes", async () => {
    const { connector, api } = connectorWith(() =>
      Response.json({
        results: [
          {
            text: "mcp server",
            closeVariants: ["mcp servers"],
            keywordIdeaMetrics: {
              avgMonthlySearches: "10000",
              monthlySearchVolumes: [
                { year: "2026", month: "JANUARY", monthlySearches: "9000" },
                { year: "2026", month: "FEBRUARY", monthlySearches: null },
                { year: "2026", month: "DECEMBER", monthlySearches: "7000" },
              ],
              competition: "LOW",
              competitionIndex: "12",
              lowTopOfPageBidMicros: "105110000",
              highTopOfPageBidMicros: "616610000",
              averageCpcMicros: "250000000",
            },
          },
        ],
        totalSize: "37",
        nextPageToken: "next-page",
      })
    );

    const result = await connector.execute(
      actionContext("keyword_ideas", {
        keywords: ["mcp server", "AI agent memory"],
        location_codes: [2840],
        language: 1000,
        keyword_plan_network: "GOOGLE_SEARCH",
        page_size: 100,
        include_average_cpc: true,
        year_month_range: {
          start: { year: 2026, month: 1 },
          end: { year: 2026, month: 12 },
        },
      })
    );

    expect(result).toMatchObject({
      success: true,
      output: {
        customer_id: "1234567890",
        location_codes: [2840],
        language: 1000,
        keyword_plan_network: "GOOGLE_SEARCH",
        total_size: 37,
        next_page_token: "next-page",
        keywords: [
          {
            keyword: "mcp server",
            close_variants: ["mcp servers"],
            avg_monthly_searches: 10000,
            monthly_search_volumes: [
              { year: 2026, month: 1, monthly_searches: 9000 },
              { year: 2026, month: 2, monthly_searches: null },
              { year: 2026, month: 12, monthly_searches: 7000 },
            ],
            competition: "LOW",
            competition_index: 12,
            low_top_of_page_bid_micros: 105110000,
            high_top_of_page_bid_micros: 616610000,
            average_cpc_micros: 250000000,
          },
        ],
      },
    });

    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]?.url).toBe(
      "https://googleads.googleapis.com/v26/customers/1234567890:generateKeywordIdeas"
    );
    expect(api.calls[0]?.headers.get("authorization")).toBe(
      "Bearer synthetic-access-token"
    );
    expect(api.calls[0]?.headers.get("login-customer-id")).toBe("9998887777");
    expect(api.calls[0]?.body).toEqual({
      keywordSeed: { keywords: ["mcp server", "AI agent memory"] },
      geoTargetConstants: ["geoTargetConstants/2840"],
      language: "languageConstants/1000",
      keywordPlanNetwork: "GOOGLE_SEARCH",
      includeAdultKeywords: false,
      pageSize: 100,
      historicalMetricsOptions: {
        includeAverageCpc: true,
        yearMonthRange: {
          start: { year: 2026, month: 2 },
          end: { year: 2026, month: 13 },
        },
      },
    });
  });

  it("supports URL refinement, all-geography/all-language targeting and page tokens", async () => {
    const { connector, api } = connectorWith(() => Response.json({}));

    const result = await connector.execute(
      actionContext(
        "keyword_ideas",
        {
          keywords: ["lobu"],
          url: "https://lobu.ai/",
          location_codes: [],
          language: null,
          page_token: "page-2",
          include_adult_keywords: true,
        },
        { config: { customer_id: "1234567890" } }
      )
    );

    expect(result).toMatchObject({
      success: true,
      output: {
        location_codes: [],
        language: null,
        total_size: null,
        next_page_token: null,
        keywords: [],
      },
    });
    expect(api.calls[0]?.url).toBe(
      "https://googleads.googleapis.com/v26/customers/1234567890:generateKeywordIdeas"
    );
    expect(api.calls[0]?.headers.get("developer-token")).toBeNull();
    expect(api.calls[0]?.headers.get("login-customer-id")).toBeNull();
    expect(api.calls[0]?.body).toEqual({
      keywordAndUrlSeed: { keywords: ["lobu"], url: "https://lobu.ai/" },
      geoTargetConstants: [],
      keywordPlanNetwork: "GOOGLE_SEARCH",
      includeAdultKeywords: true,
      pageSize: 1000,
      pageToken: "page-2",
    });
  });

  it("returns historical metrics with deduplicated close variants", async () => {
    const { connector, api } = connectorWith(() =>
      Response.json({
        results: [
          {
            text: "cars",
            closeVariants: ["car", "cars"],
            keywordMetrics: {
              avgMonthlySearches: "5000",
              monthlySearchVolumes: [
                { year: 2025, month: "NOVEMBER", monthlySearches: "4500" },
                { year: 2025, month: "DECEMBER", monthlySearches: "6100" },
              ],
              competition: "HIGH",
              competitionIndex: 80,
              lowTopOfPageBidMicros: "100000",
              highTopOfPageBidMicros: "500000",
            },
          },
        ],
      })
    );

    const result = await connector.execute(
      actionContext("keyword_historical_metrics", {
        keywords: ["car", "cars"],
      })
    );

    expect(result).toMatchObject({
      success: true,
      output: {
        customer_id: "1234567890",
        location_codes: [2840],
        language: 1000,
        keyword_plan_network: "GOOGLE_SEARCH",
        keywords_requested: 2,
        keywords_found: 1,
        keywords: [
          {
            keyword: "cars",
            close_variants: ["car", "cars"],
            avg_monthly_searches: 5000,
            monthly_search_volumes: [
              { year: 2025, month: 11, monthly_searches: 4500 },
              { year: 2025, month: 12, monthly_searches: 6100 },
            ],
            competition: "HIGH",
            competition_index: 80,
            low_top_of_page_bid_micros: 100000,
            high_top_of_page_bid_micros: 500000,
            average_cpc_micros: null,
          },
        ],
      },
    });
    expect(api.calls[0]?.url).toBe(
      "https://googleads.googleapis.com/v26/customers/1234567890:generateKeywordHistoricalMetrics"
    );
    expect(api.calls[0]?.body).toEqual({
      keywords: ["car", "cars"],
      geoTargetConstants: ["geoTargetConstants/2840"],
      language: "languageConstants/1000",
      keywordPlanNetwork: "GOOGLE_SEARCH",
      includeAdultKeywords: false,
    });
  });

  it("validates request limits and auth before calling Google", async () => {
    const { connector, api } = connectorWith(() => {
      throw new Error("should not call Google");
    });

    const tooManySeeds = await connector.execute(
      actionContext("keyword_ideas", {
        keywords: Array.from({ length: 21 }, (_, index) => `keyword ${index}`),
      })
    );
    expect(tooManySeeds).toMatchObject({
      success: false,
      error_code: "VALIDATION",
    });

    const tooManyLocations = await connector.execute(
      actionContext("keyword_ideas", {
        keywords: ["mcp server"],
        location_codes: Array.from({ length: 11 }, (_, index) => 2000 + index),
      })
    );
    expect(tooManyLocations).toMatchObject({
      success: false,
      error_code: "VALIDATION",
    });

    const tooManyHistorical = await connector.execute(
      actionContext("keyword_historical_metrics", {
        keywords: Array.from(
          { length: 10001 },
          (_, index) => `keyword ${index}`
        ),
      })
    );
    expect(tooManyHistorical).toMatchObject({
      success: false,
      error_code: "VALIDATION",
    });

    const badCustomer = await connector.execute(
      actionContext(
        "keyword_ideas",
        { keywords: ["mcp server"] },
        { config: { customer_id: "12345" } }
      )
    );
    expect(badCustomer).toMatchObject({
      success: false,
      error_code: "VALIDATION",
    });

    const missingAuth = await connector.execute(
      actionContext(
        "keyword_ideas",
        { keywords: ["mcp server"] },
        { credentials: null }
      )
    );
    expect(missingAuth).toMatchObject({
      success: false,
      error_code: "AUTH_MISSING",
    });
    expect(missingAuth.error).toContain("/auth/adwords");
    expect(api.calls).toHaveLength(0);
  });

  it("classifies upstream auth and validation failures from structure", async () => {
    const api401 = connectorWith(
      () => new Response("bad token", { status: 401 })
    );
    const unauthorized = await api401.connector.execute(
      actionContext("keyword_ideas", { keywords: ["mcp server"] })
    );
    expect(unauthorized).toMatchObject({
      success: false,
      error_code: "AUTH_INVALID",
    });
    expect(unauthorized.error).toContain("Google Ads API POST");
    expect(unauthorized.error).toContain("(401)");

    const api400 = connectorWith(
      () => new Response("bad seed", { status: 400 })
    );
    const invalidRequest = await api400.connector.execute(
      actionContext("keyword_historical_metrics", { keywords: ["mcp server"] })
    );
    expect(invalidRequest).toMatchObject({
      success: false,
      error_code: "VALIDATION",
    });
  });

  it("rejects an invalid keyword ideas results payload", async () => {
    const { connector } = connectorWith(() =>
      Response.json({ results: "not-an-array" })
    );
    const result = await connector.execute(
      actionContext("keyword_ideas", { keywords: ["mcp server"] })
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain("invalid keyword ideas results list");
  });
});
