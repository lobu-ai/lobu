/**
 * OAuth Discovery Endpoint Tests
 *
 * Tests for RFC 9728 (Protected Resource Metadata) and RFC 8414 (Authorization Server Metadata).
 * These endpoints are used by MCP clients to discover OAuth configuration.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { cleanupTestDatabase } from '../../setup/test-db';
import { get } from '../../setup/test-helpers';
import { __resetPublicOriginCachesForTests } from '../../../utils/public-origin';

describe('OAuth Discovery Endpoints', () => {
  beforeAll(async () => {
    await cleanupTestDatabase();
  });

  describe('GET /.well-known/oauth-protected-resource', () => {
    it('should return valid protected resource metadata (RFC 9728)', async () => {
      const response = await get('/.well-known/oauth-protected-resource');
      const body = await response.json();

      expect(response.status).toBe(200);

      // Required fields per RFC 9728
      expect(body.resource).toBeDefined();
      expect(body.resource).toMatch(/\/mcp$/);

      expect(body.authorization_servers).toBeInstanceOf(Array);
      expect(body.authorization_servers.length).toBeGreaterThan(0);

      // Supported features — only scopes third-party auth-code clients may receive
      expect(body.scopes_supported).toContain('mcp:read');
      expect(body.scopes_supported).toContain('mcp:write');
      expect(body.scopes_supported).toContain('mcp:admin');
      expect(body.scopes_supported).toContain('profile:read');
      // First-party device/login scopes must not be advertised (Slack et al.
      // request every scopes_supported entry).
      expect(body.scopes_supported).not.toContain('device_worker:run');
      expect(body.scopes_supported).not.toContain('connections:token');
      expect(body.bearer_methods_supported).toContain('header');

      // Resource documentation
      expect(body.resource_name).toBeDefined();
    });

    it('should advertise a valid authorization server independently of the resource origin', async () => {
      const response = await get('/.well-known/oauth-protected-resource');
      const body = await response.json();

      const resource = new URL(body.resource);
      const authServer = new URL(body.authorization_servers[0]);

      expect(resource.pathname).toBe('/mcp');
      expect(authServer.pathname).toBe('/');
      // RFC 9728 explicitly permits the protected resource and authorization
      // server to use different origins (prod does: lobu.ai vs app.lobu.ai).
      // The advertised server must be the one its own metadata names.
      const metadata = await (await get('/.well-known/oauth-authorization-server')).json();
      expect(new URL(metadata.issuer).origin).toBe(authServer.origin);
    });

    it('keeps the configured MCP resource origin when OAuth is served on a workspace host', async () => {
      const originalPublicGatewayUrl = process.env.PUBLIC_GATEWAY_URL;
      const originalAuthCookieDomain = process.env.AUTH_COOKIE_DOMAIN;
      try {
        process.env.PUBLIC_GATEWAY_URL = 'https://app.lobu.ai/lobu';
        process.env.AUTH_COOKIE_DOMAIN = '.lobu.ai';
        __resetPublicOriginCachesForTests();

        const response = await get('/.well-known/oauth-protected-resource/mcp/acme', {
          headers: {
            'x-forwarded-proto': 'https',
            'x-forwarded-host': 'acme.lobu.ai',
          },
        });
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.resource).toBe('https://acme.lobu.ai/mcp/acme');
        expect(body.authorization_servers).toEqual(['https://app.lobu.ai']);
      } finally {
        if (originalPublicGatewayUrl === undefined) {
          delete process.env.PUBLIC_GATEWAY_URL;
        } else {
          process.env.PUBLIC_GATEWAY_URL = originalPublicGatewayUrl;
        }
        if (originalAuthCookieDomain === undefined) {
          delete process.env.AUTH_COOKIE_DOMAIN;
        } else {
          process.env.AUTH_COOKIE_DOMAIN = originalAuthCookieDomain;
        }
        __resetPublicOriginCachesForTests();
      }
    });
  });

  describe('GET /.well-known/oauth-authorization-server', () => {
    it('should return valid authorization server metadata (RFC 8414)', async () => {
      const response = await get('/.well-known/oauth-authorization-server');
      const body = await response.json();

      expect(response.status).toBe(200);

      // Required fields per RFC 8414
      expect(body.issuer).toBeDefined();
      expect(body.authorization_endpoint).toMatch(/\/oauth\/authorize$/);
      expect(body.token_endpoint).toMatch(/\/oauth\/token$/);

      // Optional but expected endpoints
      expect(body.registration_endpoint).toMatch(/\/oauth\/register$/);
      expect(body.revocation_endpoint).toMatch(/\/oauth\/revoke$/);

      // Supported features
      // OAuth 2.1: no implicit flow
      expect(body.response_types_supported).toEqual(['code']);
      expect(body.grant_types_supported).toContain('authorization_code');
      expect(body.grant_types_supported).toContain('refresh_token');

      // OAuth 2.1 PKCE requirement
      expect(body.code_challenge_methods_supported).toContain('S256');

      // Token endpoint auth methods
      expect(body.token_endpoint_auth_methods_supported).toBeInstanceOf(Array);
      expect(body.token_endpoint_auth_methods_supported).toContain('client_secret_post');

      // First-party device/login scopes stay off discovery
      expect(body.scopes_supported).toContain('mcp:read');
      expect(body.scopes_supported).not.toContain('device_worker:run');
      expect(body.scopes_supported).not.toContain('connections:token');
    });
  });

  describe('GET /.well-known/openid-configuration', () => {
    it('should return same metadata as oauth-authorization-server', async () => {
      const response1 = await get('/.well-known/oauth-authorization-server');
      const response2 = await get('/.well-known/openid-configuration');

      const body1 = await response1.json();
      const body2 = await response2.json();

      // Both endpoints should return the same metadata
      expect(body1).toEqual(body2);
    });
  });
});
