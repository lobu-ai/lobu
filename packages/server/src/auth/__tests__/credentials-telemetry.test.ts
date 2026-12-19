import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../../db/client';
import logger from '../../utils/logger';
import { CredentialService } from '../credentials';
import { parseTokenRefreshResponse } from '../oauth/token-refresh';

const endpointSecret = 'synthetic-endpoint-secret';
const responseSecret = 'synthetic-response-secret';
const params = {
  tokenUrl: `https://provider.example/token?client_secret=${endpointSecret}`,
  clientId: 'synthetic-client',
  clientSecret: 'synthetic-client-secret',
  refreshToken: 'synthetic-refresh-token',
};
const service = new CredentialService({} as DbClient);

afterEach(() => vi.restoreAllMocks());

function captureLogs() {
  return {
    error: vi.spyOn(logger, 'error').mockImplementation(() => {}),
    warn: vi.spyOn(logger, 'warn').mockImplementation(() => {}),
    console: vi.spyOn(console, 'error').mockImplementation(() => {}),
  };
}

function expectNoCredentials(logs: ReturnType<typeof captureLogs>) {
  const output = JSON.stringify([logs.error.mock.calls, logs.warn.mock.calls, logs.console.mock.calls]);
  for (const secret of [endpointSecret, responseSecret, params.clientSecret, params.refreshToken]) {
    expect(output).not.toContain(secret);
  }
}

describe('OAuth refresh failure telemetry', () => {
  it('rejects empty access tokens and invalid expiry without destroying a refresh token', () => {
    expect(parseTokenRefreshResponse({ access_token: '' })).toBeNull();
    for (const expires_in of [Infinity, NaN, -1, 1e300]) {
      expect(parseTokenRefreshResponse({ access_token: 'synthetic-access', expires_in })).toBeNull();
    }
    expect(parseTokenRefreshResponse({ access_token: 'synthetic-access', refresh_token: '' },
      { previousRefreshToken: 'synthetic-previous' })?.refreshToken).toBe('synthetic-previous');
  });
  it.each([400, 401, 403, 429])('keeps HTTP %i refresh rejections out of error telemetry', async (status) => {
    const logs = captureLogs();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ error: 'invalid_grant', error_description: responseSecret }), { status },
    ));
    expect(await service.refreshTokenGeneric(params)).toBeNull();
    expect(logs.error).not.toHaveBeenCalled();
    expect(logs.warn).toHaveBeenCalledWith(
      expect.objectContaining({ status, token_origin: 'https://provider.example',
        oauth_error: status === 400 || status === 401 ? 'invalid_grant' : null }),
      '[Credentials] Generic token refresh failed',
    );
    expectNoCredentials(logs);
  });

  it('never logs an arbitrary provider error code', async () => {
    const logs = captureLogs();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ error: responseSecret }, { status: 400 }));
    expect(await service.refreshTokenGeneric(params)).toBeNull();
    expect(logs.warn).toHaveBeenCalledWith(expect.objectContaining({ oauth_error: null }),
      '[Credentials] Generic token refresh failed');
    expectNoCredentials(logs);
  });

  it('reports a provider outage without response text or endpoint credentials', async () => {
    const logs = captureLogs();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(responseSecret, { status: 503 }));
    expect(await service.refreshTokenGeneric(params)).toBeNull();
    expect(logs.error).toHaveBeenCalledWith(
      expect.objectContaining({ status: 503, token_origin: 'https://provider.example' }),
      '[Credentials] Generic token refresh failed',
    );
    expectNoCredentials(logs);
  });

  it.each([400, 429, 503])('classifies HTTP %i without reading an unused error body', async (status) => {
    const logs = captureLogs();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error(responseSecret));
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status }));
    expect(await service.refreshTokenGeneric(params)).toBeNull();
    const reported = status < 500 ? logs.warn : logs.error;
    expect(reported).toHaveBeenCalledWith(
      expect.objectContaining({ status, token_origin: 'https://provider.example' }),
      '[Credentials] Generic token refresh failed',
    );
    if (status < 500) expect(logs.error).not.toHaveBeenCalled();
    expectNoCredentials(logs);
  });

  it('reports malformed success JSON without logging its contents', async () => {
    const logs = captureLogs();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(responseSecret, { status: 200 }));
    expect(await service.refreshTokenGeneric(params)).toBeNull();
    expect(logs.error).toHaveBeenCalledWith(
      expect.objectContaining({ status: 200, token_origin: 'https://provider.example' }),
      '[Credentials] Generic token refresh returned invalid JSON',
    );
    expectNoCredentials(logs);
  });

  it('reports a success response missing an access token without its body', async () => {
    const logs = captureLogs();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ unexpected: responseSecret }), { status: 200 },
    ));
    expect(await service.refreshTokenGeneric(params)).toBeNull();
    expect(logs.error).toHaveBeenCalledWith(
      expect.objectContaining({ token_origin: 'https://provider.example' }),
      '[Credentials] Generic token refresh returned no access_token',
    );
    expectNoCredentials(logs);
  });

  it('scrubs credential-bearing transport errors before structured logging', async () => {
    const logs = captureLogs();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error(`Fetch failed for ${params.tokenUrl}`));
    expect(await service.refreshTokenGeneric(params)).toBeNull();
    expect(logs.error).toHaveBeenCalledWith(
      expect.objectContaining({ token_origin: 'https://provider.example', err: expect.any(Object) }),
      '[Credentials] Generic token refresh error',
    );
    expectNoCredentials(logs);
  });
});
