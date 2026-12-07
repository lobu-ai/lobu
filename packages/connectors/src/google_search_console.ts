/**
 * Google Search Console (read only): the authorized properties and bounded
 * web search analytics from Google's free Search Console API. It authorizes
 * with the same Google OAuth route as the other google.* connectors.
 */
import {
  type ActionContext,
  type ActionResult,
  ConnectorRuntime,
  requireBearerClient,
  type RuntimeConnectorDefinition,
} from '@lobu/connector-sdk';

// Google owns the property identifiers, Pacific dates, row selection and
// incomplete-data metadata. Return them without filling gaps or deriving totals.
// https://developers.google.com/webmaster-tools/v1/searchanalytics/query
const READONLY_SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';
const API = 'https://www.googleapis.com/webmasters/v3/sites';
const DIMENSIONS = ['date', 'page', 'query', 'country', 'device'];
const MAX_DAYS = 93;
const MAX_OFFSET = 2147483647;
const querySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['siteUrl', 'startDate', 'endDate'],
  properties: {
    siteUrl: {
      type: 'string',
      minLength: 1,
      maxLength: 2048,
      description: 'Exact identifier from sites_list: URL-prefix or sc-domain:domain.',
    },
    startDate: {
      type: 'string',
      format: 'date',
      description: 'Inclusive YYYY-MM-DD in America/Los_Angeles; at most 93 days.',
    },
    endDate: {
      type: 'string',
      format: 'date',
      description: 'Inclusive YYYY-MM-DD in America/Los_Angeles.',
    },
    dimensions: {
      type: 'array',
      items: { type: 'string', enum: DIMENSIONS },
      uniqueItems: true,
      maxItems: DIMENSIONS.length,
      default: [],
      description: 'Omit for aggregate metrics; query/page rows are not additive totals.',
    },
    rowLimit: { type: 'integer', minimum: 1, maximum: 25000, default: 1000 },
    startRow: { type: 'integer', minimum: 0, maximum: MAX_OFFSET, default: 0 },
    dataState: {
      type: 'string',
      enum: ['final', 'all'],
      default: 'final',
      description: 'Use final for reports. all can include incomplete, changing data.',
    },
    pageUrlPrefix: {
      type: 'string',
      maxLength: 2048,
      description:
        "Optional literal HTTP(S) page prefix inside the property, e.g. https://example.test/. Filters before pagination and uses Google's page aggregation.",
    },
  },
};

function onlyKeys(input: Record<string, unknown>, keys: string[]) {
  if (Object.keys(input).some((key) => !keys.includes(key))) {
    throw new Error('Unsupported Search Console input field.');
  }
}

function httpPrefix(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\?#]/.test(value)) {
    throw new Error('Use an exact, absolute HTTP(S) URL prefix.');
  }
  const url = new URL(value);
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.href !== value
  ) {
    throw new Error('Use an exact HTTP(S) prefix without credentials, query or fragment.');
  }
  return value;
}

function property(value: unknown): string {
  if (typeof value === 'string' && value.startsWith('sc-domain:')) {
    const domain = value.slice('sc-domain:'.length);
    if (
      domain.length > 253 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(
        domain,
      )
    ) {
      throw new Error('Use the exact sc-domain:domain identifier from sites_list.');
    }
    return value;
  }
  return httpPrefix(value);
}

function calendarDate(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error('Search Console dates must be YYYY-MM-DD.');
  }
  const timestamp = Date.parse(value + 'T00:00:00Z');
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value) {
    throw new Error('Search Console date is not a valid calendar date.');
  }
  return timestamp;
}

function integer(value: unknown, fallback: number, min: number, max: number): number {
  const number = value === undefined ? fallback : value;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < min || number > max) {
    throw new Error('Search Console pagination is outside its integer bounds.');
  }
  return number;
}

function queryInput(input: Record<string, unknown>) {
  onlyKeys(input, Object.keys(querySchema.properties));
  const siteUrl = property(input.siteUrl);
  const days = (calendarDate(input.endDate) - calendarDate(input.startDate)) / 86400000 + 1;
  if (days < 1 || days > MAX_DAYS) {
    throw new Error('Search Console date range must contain 1 to 93 inclusive days.');
  }
  const dimensions = input.dimensions === undefined ? [] : input.dimensions;
  if (
    !Array.isArray(dimensions) ||
    dimensions.length > DIMENSIONS.length ||
    dimensions.some((item) => typeof item !== 'string' || !DIMENSIONS.includes(item)) ||
    new Set(dimensions).size !== dimensions.length
  ) {
    throw new Error('Unsupported or duplicate Search Console dimensions.');
  }
  const dataState = input.dataState === undefined ? 'final' : input.dataState;
  if (dataState !== 'final' && dataState !== 'all') {
    throw new Error('Search Console dataState must be final or all.');
  }
  const rowLimit = integer(input.rowLimit, 1000, 1, 25000);
  const startRow = integer(input.startRow, 0, 0, MAX_OFFSET);
  if (startRow + rowLimit > MAX_OFFSET) {
    throw new Error("Search Console pagination exceeds the provider's integer range.");
  }
  const body: Record<string, unknown> = {
    startDate: input.startDate,
    endDate: input.endDate,
    dimensions,
    type: 'web',
    dataState,
    aggregationType: 'auto',
    rowLimit,
    startRow,
  };
  if (input.pageUrlPrefix !== undefined) {
    const prefix = httpPrefix(input.pageUrlPrefix);
    const host = new URL(prefix).hostname;
    const domain = siteUrl.slice('sc-domain:'.length).toLowerCase();
    const insideProperty = siteUrl.startsWith('sc-domain:')
      ? host === domain || host.endsWith('.' + domain)
      : prefix.startsWith(siteUrl);
    if (!insideProperty) throw new Error('pageUrlPrefix must be inside the selected property.');
    body.dimensionFilterGroups = [
      {
        groupType: 'and',
        filters: [
          {
            dimension: 'page',
            operator: 'includingRegex',
            expression: '^' + prefix.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&'),
          },
        ],
      },
    ];
  }
  return { siteUrl, body, dimensions, rowLimit, startRow };
}

function responseObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || 'error' in value) {
    throw new Error('Google Search Console returned an invalid response.');
  }
  return value as Record<string, unknown>;
}

function analyticsRows(data: Record<string, unknown>, dimensions: string[]) {
  if (
    Object.keys(data).length > 0 &&
    !('rows' in data || 'responseAggregationType' in data || 'metadata' in data)
  ) {
    throw new Error('Google Search Console returned an unrecognized analytics response.');
  }
  if (data.metadata !== undefined) responseObject(data.metadata);
  const rows = data.rows === undefined ? [] : data.rows;
  if (!Array.isArray(rows)) throw new Error('Google Search Console rows must be an array.');
  for (const value of rows) {
    const row = responseObject(value);
    const keys = row.keys === undefined ? [] : row.keys;
    if (
      !Array.isArray(keys) ||
      keys.length !== dimensions.length ||
      keys.some((key) => typeof key !== 'string') ||
      ['clicks', 'impressions', 'ctr', 'position'].some(
        (key) => typeof row[key] !== 'number' || !Number.isFinite(row[key]) || row[key] < 0,
      ) ||
      (row.ctr as number) > 1
    ) {
      throw new Error('Google Search Console returned an invalid analytics row.');
    }
  }
  return rows;
}

export default class GoogleSearchConsoleConnector extends ConnectorRuntime {
  readonly definition: RuntimeConnectorDefinition = {
    key: 'google.search_console',
    name: 'Google Search Console (read only)',
    description: "Authorized properties and bounded web search analytics from Google's free API.",
    version: '1.1.0',
    faviconDomain: 'search.google.com',
    authSchema: {
      methods: [
        {
          type: 'oauth',
          provider: 'google',
          required: true,
          requiredScopes: [READONLY_SCOPE],
          clientIdKey: 'GOOGLE_CLIENT_ID',
          clientSecretKey: 'GOOGLE_CLIENT_SECRET',
          tokenUrl: 'https://oauth2.googleapis.com/token',
          tokenEndpointAuthMethod: 'client_secret_post',
          setupInstructions:
            'Enable the Google Search Console API for your OAuth application. Connect with read-only access, then use sites_list to select the exact property identifier. Use the secure setup URL returned by Lobu.',
        },
      ],
    },
    actions: {
      sites_list: {
        key: 'sites_list',
        name: 'List authorized Search Console properties',
        kind: 'read',
        requiredScopes: [READONLY_SCOPE],
        annotations: {
          readOnlyHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
      searchanalytics_query: {
        key: 'searchanalytics_query',
        name: 'Read one page of Search Console web analytics',
        description:
          'One provider page, up to 93 Pacific calendar days. Defaults to finalized data. Preserve the returned pagination and metadata; even exhausted pagination does not guarantee all search rows. Query aggregate metrics separately from page/query details.',
        kind: 'read',
        requiredScopes: [READONLY_SCOPE],
        annotations: {
          readOnlyHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: querySchema,
      },
    },
  };

  async execute(ctx: ActionContext): Promise<ActionResult> {
    if (ctx.actionKey !== 'sites_list' && ctx.actionKey !== 'searchanalytics_query') {
      throw new Error('Unsupported Search Console action.');
    }
    const client = requireBearerClient(ctx.credentials, {
      errorPrefix: 'Google Search Console API',
    });
    if (ctx.actionKey === 'sites_list') {
      onlyKeys(ctx.input, []);
      const data = responseObject(await client.get<unknown>(API));
      const sites = data.siteEntry === undefined ? [] : data.siteEntry;
      if (
        !Array.isArray(sites) ||
        (data.siteEntry === undefined && Object.keys(data).length > 0) ||
        sites.some((site) => {
          const entry = responseObject(site);
          return typeof entry.siteUrl !== 'string' || typeof entry.permissionLevel !== 'string';
        })
      ) {
        throw new Error('Google Search Console returned invalid site entries.');
      }
      return { success: true, output: { ...data, siteEntry: sites } };
    }
    const { siteUrl, body, dimensions, rowLimit, startRow } = queryInput(ctx.input);
    // Search Analytics uses POST for a read. Mark it repeatable so the existing
    // SDK retries transient failures; auth failures and exhausted retries throw.
    const data = responseObject(
      await client.post<unknown>(
        API + '/' + encodeURIComponent(siteUrl) + '/searchAnalytics/query',
        body,
        { idempotent: true },
      ),
    );
    const rows = analyticsRows(data, dimensions);
    if (rows.length > rowLimit) throw new Error('Google returned more rows than requested.');
    const mayHaveMore = rows.length === rowLimit;
    return {
      success: true,
      output: {
        ...data,
        rows,
        request: { siteUrl, ...body },
        pagination: {
          startRow,
          rowLimit,
          returnedRows: rows.length,
          mayHaveMore,
          nextStartRow: mayHaveMore ? startRow + rows.length : null,
        },
        coverage: {
          timeZone: 'America/Los_Angeles',
          allRowsGuaranteed: false,
          limitation:
            'Google returns top rows and may omit data. An exhausted page is not proof of complete traffic; missing rows are not zero traffic. Preserve provider metadata when requesting all data.',
        },
      },
    };
  }
}
