/**
 * Integration test: the production server serves every file type the web app
 * build emits with a real Content-Type, never the `application/octet-stream`
 * fallback.
 *
 * Browsers refuse a module script or module worker whose Content-Type is not a
 * JavaScript type. Vite emits pdf.js's worker as `.mjs`; served as
 * `application/octet-stream`, the worker and pdf.js's `import()` fallback both
 * failed, so every PDF preview read "This file could not be shown as a PDF."
 * while dev (served by Vite) worked.
 */

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { __resetWebDistDirectoryForTests, app } from '../../../index';
import { getEnvFromProcess } from '../../../utils/env';
import { getRateLimiter, RateLimitPresets } from '../../../utils/rate-limiter';

/** Every extension `packages/owletto` writes into its dist, with the type a browser needs. */
const BUILT_ASSETS: Array<[file: string, mediaType: string]> = [
  ['assets/index-abc.js', 'application/javascript'],
  ['assets/pdf.worker.min-abc.mjs', 'application/javascript'],
  ['assets/index-abc.css', 'text/css'],
  ['assets/index-abc.js.map', 'application/json'],
  ['assets/font-abc.woff2', 'font/woff2'],
  ['favicon.ico', 'image/x-icon'],
  ['icon.png', 'image/png'],
  ['logo.svg', 'image/svg+xml'],
  ['site.webmanifest', 'application/manifest+json'],
];

describe('built web app assets', () => {
  let distDir: string;
  const previousDistDir = process.env.WEB_DIST_DIR;
  const previousTrustedProxy = process.env.TRUSTED_PROXY;

  beforeAll(async () => {
    distDir = await mkdtemp(path.join(tmpdir(), 'built-app-assets-'));
    await mkdir(path.join(distDir, 'assets'));
    await writeFile(path.join(distDir, 'index.html'), '<html><head></head><body></body></html>');
    for (const [file] of BUILT_ASSETS) await writeFile(path.join(distDir, file), 'x');
    process.env.WEB_DIST_DIR = distDir;
    process.env.TRUSTED_PROXY = '1';
    __resetWebDistDirectoryForTests();
  });

  afterAll(async () => {
    if (previousDistDir === undefined) delete process.env.WEB_DIST_DIR;
    else process.env.WEB_DIST_DIR = previousDistDir;
    if (previousTrustedProxy === undefined) delete process.env.TRUSTED_PROXY;
    else process.env.TRUSTED_PROXY = previousTrustedProxy;
    __resetWebDistDirectoryForTests();
    await rm(distDir, { recursive: true, force: true });
  });

  it.each(BUILT_ASSETS)('serves %s as %s', async (file, mediaType) => {
    const response = await app.request(`http://localhost/${file}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')?.split(';')[0]).toBe(mediaType);
  });

  // An asset is a file request, not an anonymous page render: a visitor who
  // has spent their public-read budget must still load the page's scripts.
  it.each(BUILT_ASSETS)('serves %s to an anonymous visitor past the page-read limit', async (file, mediaType) => {
    const clientIP = '203.0.113.9';
    const preset = RateLimitPresets.PUBLIC_READ_PER_IP_MINUTE;
    for (let i = 0; i < preset.limit; i++) {
      getRateLimiter().checkLimit(`rate:public-read:ip:${clientIP}`, preset);
    }
    const response = await app.request(`http://localhost/${file}`, {
      headers: { accept: '*/*', 'x-forwarded-for': clientIP },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')?.split(';')[0]).toBe(mediaType);
  });

  // A tab still running an older release asks for chunks the current build no
  // longer has. That must be a real 404 — never index.html or the discovery
  // JSON with 200 — so the browser reports a load failure (which the app's
  // stale-chunk reload handles) and the edge sees the miss. no-store keeps a
  // replica that has not rolled out yet from pinning a 404 for a new chunk.
  it.each([
    ['a removed chunk', 'assets/index-gone.js', '*/*'],
    ['a removed source map', 'assets/index-gone.js.map', '*/*'],
    ['a removed chunk opened as a page', 'assets/index-gone.js', 'text/html'],
    ['an extensionless assets path', 'assets/index-gone', 'text/html'],
  ])('answers %s with 404', async (_case, file, accept) => {
    const response = await app.request(`http://localhost/${file}`, {
      headers: { accept, cookie: 'better-auth.session_token=synthetic' },
    }, getEnvFromProcess());
    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-type') ?? '').not.toContain('text/html');
  });

  it.each(['/', '/some-workspace/settings'])('serves fresh app HTML at %s', async (route) => {
    const response = await app.request(`http://localhost${route}`, {
      headers: { accept: 'text/html', cookie: 'better-auth.session_token=synthetic' },
    }, getEnvFromProcess());
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')?.split(';')[0]).toBe('text/html');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  // Only a URL that changes with the file's content may be kept for good.
  it.each([
    ['assets/index-abc.js', 'public, max-age=31536000, immutable'],
    ['icon.png?v=0123abcd', 'public, max-age=31536000, immutable'],
    ['icon.png', 'public, max-age=86400'],
    ['logo.svg', 'public, max-age=86400'],
  ])('serves %s with cache-control %s', async (file, cacheControl) => {
    const response = await app.request(`http://localhost/${file}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe(cacheControl);
  });

  // On an org subdomain host the first segment is an entity type, so
  // `/assets/<slug>` is the detail page of a type named `assets`.
  describe('on an org subdomain host', () => {
    const previousCookieDomain = process.env.AUTH_COOKIE_DOMAIN;
    const host = 'acme.example.test';

    beforeAll(() => {
      process.env.AUTH_COOKIE_DOMAIN = '.example.test';
    });

    afterAll(() => {
      if (previousCookieDomain === undefined) delete process.env.AUTH_COOKIE_DOMAIN;
      else process.env.AUTH_COOKIE_DOMAIN = previousCookieDomain;
    });

    it('serves an entity page under an `assets` entity type', async () => {
      const response = await app.request(`http://${host}/assets/laptop-1`, {
        headers: { host, accept: 'text/html', cookie: 'better-auth.session_token=synthetic' },
      }, getEnvFromProcess());
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')?.split(';')[0]).toBe('text/html');
    });

    it('still answers a removed chunk with 404', async () => {
      const response = await app.request(`http://${host}/assets/index-gone.js`, {
        headers: { host, accept: 'text/html', cookie: 'better-auth.session_token=synthetic' },
      }, getEnvFromProcess());
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('no-store');
    });
  });
});
