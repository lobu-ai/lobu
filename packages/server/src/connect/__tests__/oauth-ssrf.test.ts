import dns from 'node:dns/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CredentialService } from '../../auth/credentials';
import {
  CONNECTOR_OAUTH_REQUEST_TIMEOUT_MS,
  MAX_CONNECTOR_OAUTH_RESPONSE_BYTES,
} from '../../utils/connector-oauth-http';
import { exchangeCodeForTokens, fetchUserInfoWithRaw } from '../oauth-providers';

const originalFetch = globalThis.fetch;

beforeEach(() => {
  vi.stubEnv('LOBU_CLOUD_MODE', 'false');
  vi.stubEnv('LOBU_HTTP_EGRESS_ALLOW_HOSTS', '');
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function cancellableBody(...chunks: Uint8Array[]) {
  let cancelled = false;
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(chunks[index++]);
    },
    cancel() {
      cancelled = true;
    },
  });
  return { body, wasCancelled: () => cancelled };
}

function exchange(tokenUrl: string, mcpUpstream = false) {
  return exchangeCodeForTokens({
    provider: 'connector-oauth',
    code: 'authorization-code',
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'https://lobu.example/connect/oauth/callback',
    tokenUrl,
    mcpUpstream,
  });
}

describe.each([
  { flow: 'code exchange', request: exchange },
  {
    flow: 'token refresh',
    request: (tokenUrl: string, mcpUpstream = false) => new CredentialService({} as never).refreshTokenGeneric({
      tokenUrl,
      mcpUpstream,
      clientId: 'client-id',
      clientSecret: 'client-secret',
      refreshToken: 'refresh-token',
    }),
  },
])('$flow with operator-approved private MCP hosts', ({ request: tokenRequest }) => {
  const request = (url: string) => tokenRequest(url, true);
  beforeEach(() => {
    vi.stubEnv('LOBU_HTTP_EGRESS_ALLOW_HOSTS', '127.0.0.1');
    globalThis.fetch = (async () => Response.json({
      access_token: 'access-token',
      refresh_token: 'rotated-refresh-token',
      expires_in: 3600,
    })) as typeof fetch;
  });

  it('keeps the same private token endpoint blocked for non-MCP connectors', async () => {
    await expect(tokenRequest('https://127.0.0.1/token')).resolves.toBeNull();
  });

  it('accepts an explicitly allowlisted HTTPS token endpoint', async () => {
    await expect(request('https://127.0.0.1/token')).resolves.toMatchObject({
      accessToken: 'access-token',
      refreshToken: 'rotated-refresh-token',
    });
  });

  it.each([
    'http://127.0.0.1/token',
    'https://127.0.0.2/token',
    'https://169.254.169.254/token',
  ])('refuses credentials to %s despite the operator exemption', async (tokenUrl) => {
    vi.stubEnv('LOBU_HTTP_EGRESS_ALLOW_HOSTS', '127.0.0.1,169.254.169.254');
    await expect(request(tokenUrl)).resolves.toBeNull();
  });

  it('ignores the operator exemption in cloud mode', async () => {
    vi.stubEnv('LOBU_CLOUD_MODE', 'true');
    await expect(request('https://127.0.0.1/token')).resolves.toBeNull();
  });

  it('blocks the private endpoint when the operator removes the exemption', async () => {
    await expect(request('https://127.0.0.1/token')).resolves.toMatchObject({
      accessToken: 'access-token',
    });
    vi.stubEnv('LOBU_HTTP_EGRESS_ALLOW_HOSTS', '');
    await expect(request('https://127.0.0.1/token')).resolves.toBeNull();
  });

  it('still rejects redirects from an allowlisted token endpoint', async () => {
    let redirect: RequestRedirect | undefined;
    globalThis.fetch = (async (_input, init) => {
      redirect = init?.redirect;
      return new Response(null, {
        status: 307,
        headers: { location: 'https://127.0.0.2/token' },
      });
    }) as typeof fetch;

    await expect(request('https://127.0.0.1/token')).resolves.toBeNull();
    expect(redirect).toBe('error');
  });
});

describe('connector OAuth credential-request egress', () => {
  it('blocks literal-private token, refresh, and userinfo endpoints', async () => {
    const networkFetch = vi.fn(async () => {
      throw new Error('private target reached global fetch');
    });
    globalThis.fetch = networkFetch as typeof fetch;

    await expect(exchange('https://127.0.0.1/token')).resolves.toBeNull();

    const credentials = new CredentialService({} as never);
    await expect(
      credentials.refreshTokenGeneric({
        tokenUrl: 'https://169.254.169.254/token',
        clientId: 'client-id',
        clientSecret: 'client-secret',
        refreshToken: 'refresh-token',
      })
    ).resolves.toBeNull();

    await expect(
      fetchUserInfoWithRaw({
        provider: 'connector-oauth',
        accessToken: 'access-token',
        userinfoUrl: 'https://[::1]/userinfo',
      })
    ).resolves.toEqual({ raw: null, normalized: null });
    expect(networkFetch).not.toHaveBeenCalled();
  });

  it('refuses plaintext HTTP before token, refresh, or userinfo credentials reach fetch', async () => {
    const networkFetch = vi.fn(async () => {
      throw new Error('plaintext credential request reached global fetch');
    });
    globalThis.fetch = networkFetch as typeof fetch;

    await expect(exchange('http://oauth.example.com/token')).resolves.toBeNull();

    const credentials = new CredentialService({} as never);
    await expect(
      credentials.refreshTokenGeneric({
        tokenUrl: 'http://oauth.example.com/refresh',
        clientId: 'client-id',
        clientSecret: 'client-secret',
        refreshToken: 'refresh-token',
      })
    ).resolves.toBeNull();

    await expect(
      fetchUserInfoWithRaw({
        provider: 'connector-oauth',
        accessToken: 'access-token',
        userinfoUrl: 'http://oauth.example.com/userinfo',
      })
    ).resolves.toEqual({ raw: null, normalized: null });
    expect(networkFetch).not.toHaveBeenCalled();
  });

  it('fails closed when a token hostname has mixed public/private DNS answers', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '8.8.8.8', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ] as Awaited<ReturnType<typeof dns.lookup>>);

    await expect(exchange('https://mixed-oauth.example/token')).resolves.toBeNull();
  });

  it('sets redirect:error on every request that carries OAuth credentials', async () => {
    const redirects: Array<RequestRedirect | undefined> = [];
    globalThis.fetch = vi.fn(async (_input, init) => {
      redirects.push(init?.redirect);
      return new Response(null, { status: 307, headers: { location: 'http://127.0.0.1/' } });
    }) as typeof fetch;

    await exchange('https://oauth-public.example/token');
    await fetchUserInfoWithRaw({
      provider: 'connector-oauth',
      accessToken: 'access-token',
      userinfoUrl: 'https://oauth-public.example/userinfo',
    });
    const credentials = new CredentialService({} as never);
    await credentials.refreshTokenGeneric({
      tokenUrl: 'https://oauth-public.example/refresh',
      clientId: 'client-id',
      clientSecret: 'client-secret',
      refreshToken: 'refresh-token',
    });

    expect(redirects).toEqual(['error', 'error', 'error']);
  });

  it('cancels an unsuccessful userinfo response body', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    globalThis.fetch = vi.fn(async () => new Response(body, { status: 401 })) as typeof fetch;

    await expect(
      fetchUserInfoWithRaw({
        provider: 'connector-oauth',
        accessToken: 'access-token',
        userinfoUrl: 'https://oauth-userinfo.example/me',
      })
    ).resolves.toEqual({ raw: null, normalized: null });
    expect(cancelled).toBe(true);
  });

  it('rejects and cancels a declared oversized token response', async () => {
    const oversized = cancellableBody();
    globalThis.fetch = vi.fn(
      async () =>
        new Response(oversized.body, {
          status: 200,
          headers: { 'content-length': String(MAX_CONNECTOR_OAUTH_RESPONSE_BYTES + 1) },
        })
    ) as typeof fetch;

    await expect(exchange('https://oauth-token.example/token')).resolves.toBeNull();
    expect(oversized.wasCancelled()).toBe(true);
  });

  it('rejects and cancels a chunked oversized userinfo response', async () => {
    const oversized = cancellableBody(
      new Uint8Array(MAX_CONNECTOR_OAUTH_RESPONSE_BYTES),
      new Uint8Array(1)
    );
    globalThis.fetch = vi.fn(async () => new Response(oversized.body)) as typeof fetch;

    await expect(
      fetchUserInfoWithRaw({
        provider: 'connector-oauth',
        accessToken: 'access-token',
        userinfoUrl: 'https://oauth-userinfo.example/me',
      })
    ).resolves.toEqual({ raw: null, normalized: null });
    expect(oversized.wasCancelled()).toBe(true);
  });

  it('aborts a credential request at the shared OAuth deadline', async () => {
    vi.useFakeTimers();
    globalThis.fetch = vi.fn(
      async (_input, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        })
    ) as typeof fetch;

    const result = exchange('https://oauth-timeout.example/token');
    await vi.advanceTimersByTimeAsync(CONNECTOR_OAUTH_REQUEST_TIMEOUT_MS);
    await expect(result).resolves.toBeNull();
  });
});
