// Shared @lobu/connector-sdk mock for connector unit tests.
//
// mock.module replaces the WHOLE module and bun shares the mock registry
// across files in a run, so every connector test that stubs the SDK must
// expose the same superset of symbols regardless of file order. This is the
// single source for that superset — `mock.module('@lobu/connector-sdk',
// connectorSdkMock)` in each test file.
//
// It is the real SDK with only its transports replaced: HTTP (no retries), the
// extension scrapers and `sleep`. Everything else is the shipped code, so a
// connector test cannot pass against a copy that drifted.
import * as realSdk from '../../../connector-sdk/src/index.js';

interface DomScrapeOpts {
  dispatcher: {
    // biome-ignore lint/suspicious/noExplicitAny: stub dispatcher return
    dispatch: (action: string, input: Record<string, unknown>) => Promise<any>;
  };
  url: string;
  config: Record<string, unknown>;
  parseRows: (rows: Array<Record<string, unknown>>) => unknown[];
  allowedOrigins: string[];
  persistent?: boolean;
  focus?: boolean;
}

export class HttpStatusError extends Error {
  readonly status: number;
  readonly bodyText: string;
  readonly body: string;

  /** Accepts the SDK's constructor shape, plus a short `{ status, body }` form for test fixtures. */
  constructor(args: {
    status: number;
    body?: string;
    message?: string;
    prefix?: string;
    method?: string;
    url?: string;
    statusText?: string;
    bodyText?: string;
  }) {
    const bodyText = args.bodyText ?? args.body ?? '';
    super(
      args.message ??
        (args.prefix
          ? `${args.prefix} ${args.method} ${args.url} failed (${args.status}): ${bodyText}`
          : `HTTP ${args.status}`)
    );
    this.name = 'HttpStatusError';
    this.status = args.status;
    this.bodyText = bodyText;
    this.body = bodyText;
  }
}

type RawFetch = (url: string, init?: RequestInit) => Promise<Response>;

/** A hand-built fake that serves only `raw`, completed with the SDK's other methods. */
// biome-ignore lint/suspicious/noExplicitAny: fakes return Response-shaped literals
export function fakeClient<T extends { raw: (url: string, init?: RequestInit) => any }>(fake: T) {
  return { ...httpClientFromRaw(fake.raw), ...fake };
}

/**
 * The SDK `HttpClient` surface built over one `raw` transport, mirroring
 * connector-sdk/src/http-client.ts minus retries: `raw` hands back a status
 * except a transient one (408, 429, 5xx), every other method throws
 * HttpStatusError on a non-2xx. Tests that fake a connector's client pass their
 * own `raw` so the connector sees the same status handling the SDK gives it.
 */
export function httpClientFromRaw(send: RawFetch, errorPrefix = 'HTTP') {
  const attempt = async (url: string, init: RequestInit | undefined, throwOnAnyError: boolean) => {
    const response = await send(url, init);
    const transient = response.status === 408 || response.status === 429 || response.status >= 500;
    if (response.ok || (!transient && !throwOnAnyError)) return response;
    throw new HttpStatusError({
      prefix: errorPrefix,
      method: (init?.method ?? 'GET').toUpperCase(),
      url,
      status: response.status,
      statusText: response.statusText ?? '',
      bodyText: await response.text(),
    });
  };
  const raw: RawFetch = (url, init) => attempt(url, init, false);
  const request: RawFetch = (url, init) => attempt(url, init, true);
  const json = async (url: string, init?: RequestInit) => (await request(url, init)).json();
  return {
    raw,
    request,
    json,
    get: (url: string, init?: RequestInit) => json(url, { ...init, method: 'GET' }),
    post: (url: string, body?: unknown, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      if (!headers.has('content-type')) headers.set('Content-Type', 'application/json');
      return json(url, {
        ...init,
        method: 'POST',
        headers,
        body: body === undefined ? init.body : JSON.stringify(body),
      });
    },
  };
}

export function connectorSdkMock() {
  // Connectors create their HTTP client as a class field at construction, so a
  // throwing stub would break `new XConnector()`. Every method is a faithful
  // minimal implementation over global fetch (see httpClientFromRaw), so tests
  // drive a connector's real request and error paths by stubbing
  // `globalThis.fetch`. Configured headers and the bearer token are sent.
  const createHttpClient = (
    options: { token?: string; headers?: Record<string, string>; errorPrefix?: string } = {}
  ) =>
    httpClientFromRaw((url, init) => {
      const headers = new Headers(options.headers);
      new Headers(init?.headers).forEach((value, key) => {
        headers.set(key, value);
      });
      if (options.token && !headers.has('authorization')) {
        headers.set('Authorization', `Bearer ${options.token}`);
      }
      return fetch(url, { ...init, headers });
    }, options.errorPrefix);

  return {
    ...realSdk,
    HttpStatusError,
    extensionNetworkSync: async (opts: {
      dispatcher: {
        dispatch: (
          action: string,
          input: Record<string, unknown>,
        ) => Promise<Record<string, unknown>>;
      };
      url: string;
      parseResponse: (url: string, json: unknown) => unknown[];
      checkAuth?: (currentUrl: string) => boolean;
      config?: {
        maxScrolls?: number;
        maxBodyBytes?: number;
        interceptPatterns?: Array<string | { regex: string; flags?: string }>;
      };
      triggerNextPage?: (
        tabId: number,
        dispatcher: {
          dispatch: (
            action: string,
            input: Record<string, unknown>,
          ) => Promise<Record<string, unknown>>;
        },
        sessionId: string,
      ) => Promise<void>;
    }) => {
      const observation = await opts.dispatcher.dispatch('navigate', {
        network_intercept: true,
        url: opts.url,
      });
      const landedUrl = observation?.current_url;
      if (typeof landedUrl === 'string' && opts.checkAuth?.(landedUrl) === false) {
        throw Object.assign(new Error('extensionNetworkSync: auth check failed'), {
          code: 'AUTH_MISSING',
        });
      }
      // The extension buffers only responses whose URL matches a regex
      // intercept pattern; responses without a URL stand for matched ones.
      const regexes = (opts.config?.interceptPatterns ?? []).flatMap((p) =>
        typeof p === 'string' ? [] : [new RegExp(p.regex, p.flags)],
      );
      const intercepted = (response: { url?: string }) =>
        !response.url ||
        regexes.length === 0 ||
        regexes.some((regex) => regex.test(response.url as string));
      const responses = (
        (observation?.result as {
          responses?: Array<{ body?: string; url?: string }>;
        })?.responses ?? []
      ).filter(intercepted);
      const items: unknown[] = [];
      let apiCallCount = responses.length;
      for (const response of responses) {
        if (!response.body) continue;
        // Chrome cuts oversized captures mid-JSON, so they never reach the parser.
        if (Buffer.byteLength(response.body) > (opts.config?.maxBodyBytes ?? 1024 * 1024)) continue;
        items.push(
          ...opts.parseResponse(
            response.url ?? opts.url,
            JSON.parse(response.body) as unknown,
          ),
        );
      }
      // This stub does not model the real SDK's responseTimeoutMs semantics.
      if (opts.triggerNextPage) {
        const tabId = Number(observation?.tab_id ?? 1);
        for (let page = 0; page < (opts.config?.maxScrolls ?? 0); page++) {
          const before = items.length;
          await opts.triggerNextPage(tabId, opts.dispatcher, 'test-network-session');
          const drained = await opts.dispatcher.dispatch('network_intercept_drain', {});
          const nextResponses = (
            (drained?.result as {
              responses?: Array<{ body?: string; url?: string }>;
            })?.responses ?? []
          ).filter(intercepted);
          apiCallCount += nextResponses.length;
          for (const response of nextResponses) {
            if (!response.body) continue;
            items.push(
              ...opts.parseResponse(
                response.url ?? opts.url,
                JSON.parse(response.body) as unknown,
              ),
            );
          }
          if (items.length === before) break;
        }
      }
      return {
        items,
        backend: 'extension-network',
        apiCallCount,
      };
    },
    createHttpClient,
    sleep: async () => {},
    // Mirrors the missing-credential throw of connector-sdk/src/http-client.ts
    // `requireBearerClient` — connector tests assert this message, so the label
    // fallback order must stay in step. On the success path it hands back the
    // mock client above, which is unauthenticated: the token is dropped, so
    // tests here cannot assert what the SDK would have sent on the wire.
    requireBearerClient: (
      credentials: { accessToken?: string } | null,
      options: { label?: string; errorPrefix?: string } = {}
    ) => {
      if (!credentials?.accessToken) {
        const label = options.label ?? options.errorPrefix ?? 'This connector';
        throw new Error(`${label} requires OAuth authentication.`);
      }
      return createHttpClient();
    },
    extensionDomScrape: async (opts: DomScrapeOpts) => {
      const observation = await opts.dispatcher.dispatch('navigate', {
        cs_scrape: true,
        persistent: opts.persistent ?? false,
        focus: opts.focus ?? false,
        window_focused: opts.focus ?? false,
        url: opts.url,
        scrape_config: opts.config,
        allowed_origins: opts.allowedOrigins,
      });
      const result = observation?.result;
      const items = opts.parseRows(result?.rows ?? []);
      return {
        items,
        loggedIn: result?.loggedIn !== false,
        count: result?.count ?? items.length,
        host: result?.host,
        landedUrl: result?.landedUrl,
      };
    },
  };
}
