/** The OAuth routes mounted alone, driven in-process. */

import { Hono } from 'hono';
import { expect } from 'vitest';
import { oauthRoutes } from '../../auth/oauth/routes';
import type { Env } from '../../index';
import { createTestEnv } from './test-fixtures';

export const TEST_ENV = createTestEnv();

/** Sent as `Origin` too: the consent handlers accept only the app's own. */
export const ORIGIN = 'http://localhost';

export type OAuthApp = Hono<{ Bindings: Env }>;

export function buildApp(): OAuthApp {
  const app: OAuthApp = new Hono();
  app.route('/', oauthRoutes);
  return app;
}

export async function call(
  app: OAuthApp,
  method: string,
  path: string,
  options: {
    body?: unknown;
    headers?: Record<string, string>;
    cookie?: string;
    env?: Partial<Env>;
  } = {}
): Promise<Response> {
  return app.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        ...(options.cookie ? { Cookie: options.cookie } : {}),
        ...options.headers,
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    }),
    { ...TEST_ENV, ...options.env }
  );
}

/** Open the consent page's info endpoint, which binds the code to this user. */
export async function verifyDeviceCode(
  app: OAuthApp,
  userCode: string,
  cookie: string
): Promise<void> {
  const path = `/oauth/device/info?user_code=${encodeURIComponent(userCode)}`;
  expect((await call(app, 'GET', path, { cookie })).status).toBe(200);
}
