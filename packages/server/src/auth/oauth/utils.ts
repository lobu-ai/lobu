/**
 * OAuth 2.1 Utility Functions
 *
 * Token generation, hashing, PKCE validation, and other OAuth utilities.
 */

import { createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { generateCodeChallenge } from '../../utils/pkce';
import { AVAILABLE_SCOPES, DEFAULT_SCOPES } from './scopes';

// ============================================
// Token Generation
// ============================================

/**
 * Generate a cryptographically secure random string
 */
export function generateSecureToken(length: number = 32): string {
  return randomBytes(length).toString('base64url');
}

/**
 * Generate an OAuth client ID
 * Format: mcp_client_<random>
 */
export function generateClientId(): string {
  return `mcp_client_${generateSecureToken(16)}`;
}

/**
 * Generate an OAuth client secret
 * Format: mcp_secret_<random>
 */
export function generateClientSecret(): string {
  return `mcp_secret_${generateSecureToken(32)}`;
}

/**
 * Generate an authorization code
 * Format: <random> (43 chars, suitable for PKCE)
 */
export function generateAuthorizationCode(): string {
  return generateSecureToken(32);
}

/**
 * Generate an access token
 * Format: <random>
 */
export function generateAccessToken(): string {
  return generateSecureToken(32);
}

/**
 * Generate a refresh token
 * Format: <random>
 */
export function generateRefreshToken(): string {
  return generateSecureToken(48);
}

/**
 * Reproduce a rotated refresh token for a retry without storing token plaintext.
 * The database has the successor ID and token hashes. Derivation additionally
 * requires the installation key and the raw predecessor presented by the client.
 */
export function deriveRotatedRefreshToken(predecessor: string, successorId: string): string {
  const installationKey = process.env.ENCRYPTION_KEY;
  if (!installationKey) {
    throw new Error('ENCRYPTION_KEY is required for OAuth refresh token rotation');
  }
  const key = Buffer.from(hkdfSync('sha256', installationKey, '', 'lobu/oauth/refresh-rotation/v1', 32));
  return createHmac('sha384', key)
    .update(JSON.stringify([successorId, predecessor]))
    .digest('base64url');
}

/**
 * Generate a Personal Access Token (PAT)
 * Format: owl_pat_<random>
 */
export function generatePAT(): string {
  return `owl_pat_${generateSecureToken(24)}`;
}

/**
 * Generate a unique ID for database records
 */
export function generateId(): string {
  return generateSecureToken(16);
}

/**
 * Generate a device code (RFC 8628)
 * Long random string used for polling
 */
export function generateDeviceCode(): string {
  return generateSecureToken(32);
}

/**
 * Generate a user code (RFC 8628)
 * Short, human-readable code like "ABCD-1234"
 * Uses uppercase letters (no O/I/L to avoid confusion) and digits (no 0/1)
 */
export function generateUserCode(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const chars: string[] = [];
  // Use rejection sampling to avoid modulo bias (alphabet.length=30, 256%30=16)
  while (chars.length < 8) {
    const bytes = randomBytes(8 - chars.length);
    for (let i = 0; i < bytes.length && chars.length < 8; i++) {
      // Largest multiple of 30 that fits in a byte: 240 (30*8)
      if (bytes[i] < 240) {
        chars.push(alphabet[bytes[i] % alphabet.length]);
      }
    }
  }
  return `${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`;
}

// ============================================
// Hashing
// ============================================

/**
 * Hash a token using SHA-256
 * Used for storing tokens securely in the database
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Privacy-safe correlation id for a `device_code`.
 *
 * Device flow spans four requests across two clients (the CLI's
 * `/device_authorization` and `/token` polls, the browser's `/device/info` and
 * `/device/approve`). Correlating them needs one stable key per authorization,
 * but a raw `device_code` is a bearer credential and must never reach a log
 * sink. A truncated SHA-256 is stable across those requests and
 * non-reversible, so a log reader can join the sites without learning a code.
 *
 * Only `device_code` is passed here. A `user_code` is short and
 * human-typeable, so its keyspace is small enough to enumerate offline — a
 * hash of one is not privacy-preserving and would be a false assurance.
 * Correlation therefore keys on the device code everywhere, and the sites that
 * only hold a user code log the device code returned by their own query.
 *
 * Every site derives this through THIS function so they all land in one
 * namespace — a prefix taken off a raw code elsewhere would look right and
 * join nothing (see root AGENTS.md on shared keys).
 */
export function deviceCodeCorrelationId(deviceCode: string): string {
  return hashToken(deviceCode).slice(0, 12);
}

/**
 * Get the prefix of a PAT for display
 */
export function getPATPrefix(key: string): string {
  // For owl_pat_xxx format, return first 12 chars
  return key.substring(0, 12);
}

// ============================================
// PKCE (Proof Key for Code Exchange)
// ============================================

/**
 * Verify a PKCE code verifier against a stored challenge
 */
export function verifyCodeChallenge(
  verifier: string,
  challenge: string,
  method: 'S256' | 'plain' = 'S256'
): boolean {
  if (method === 'plain') {
    return verifier === challenge;
  }

  // S256: challenge = BASE64URL(SHA256(verifier))
  const computedChallenge = generateCodeChallenge(verifier);
  return computedChallenge === challenge;
}

// ============================================
// Token Expiry
// ============================================

/** Access token lifetime: 24 hours */
export const ACCESS_TOKEN_LIFETIME_SECONDS = 24 * 3600;

/** Refresh token lifetime: 30 days */
const REFRESH_TOKEN_LIFETIME_SECONDS = 30 * 24 * 3600;

/**
 * The token endpoint client authentication methods this server implements.
 * Discovery advertises exactly these, and registration rejects any other.
 */
export const TOKEN_ENDPOINT_AUTH_METHODS = [
  'client_secret_post',
  'client_secret_basic',
  'none',
] as const;

export function isSupportedTokenEndpointAuthMethod(
  method: unknown
): method is (typeof TOKEN_ENDPOINT_AUTH_METHODS)[number] {
  return (TOKEN_ENDPOINT_AUTH_METHODS as readonly unknown[]).includes(method);
}

/**
 * Client credentials sent with HTTP Basic (RFC 6749 §2.3.1), or null when the
 * header carries no Basic credentials.
 */
export function readBasicClientCredentials(
  authorizationHeader: string | undefined
): { clientId?: string; clientSecret?: string } | null {
  if (!authorizationHeader?.startsWith('Basic ')) return null;
  const decoded = Buffer.from(authorizationHeader.slice(6), 'base64').toString();
  const [clientId, clientSecret] = decoded.split(':');
  return { clientId: clientId || undefined, clientSecret: clientSecret || undefined };
}

/**
 * A confidential client authenticates with its client secret at the token
 * endpoint; a public client (`none`) does not.
 */
export function isConfidentialClient(client: {
  token_endpoint_auth_method?: string | null;
}): boolean {
  return (
    client.token_endpoint_auth_method === 'client_secret_post' ||
    client.token_endpoint_auth_method === 'client_secret_basic'
  );
}

/** Device-flow refresh token lifetime: 90 days */
const DEVICE_REFRESH_TOKEN_LIFETIME_SECONDS = 90 * 24 * 3600;

/**
 * Lifetime of a refresh token from issue and, for a confidential client, its
 * idle window: each refresh slides `expires_at` forward by this much.
 */
export function refreshTokenLifetimeSeconds(
  authorizationGrantType: 'authorization_code' | 'device_code' | null
): number {
  return authorizationGrantType === 'device_code'
    ? DEVICE_REFRESH_TOKEN_LIFETIME_SECONDS
    : REFRESH_TOKEN_LIFETIME_SECONDS;
}

/** Authorization code lifetime: 10 minutes */
export const AUTHORIZATION_CODE_LIFETIME_SECONDS = 600;

/** Device code lifetime: 15 minutes */
export const DEVICE_CODE_LIFETIME_SECONDS = 900;

/** Default polling interval for device code flow: 5 seconds */
export const DEVICE_CODE_POLL_INTERVAL_SECONDS = 5;

/**
 * Calculate expiry date from now
 */
export function calculateExpiry(lifetimeSeconds: number): Date {
  return new Date(Date.now() + lifetimeSeconds * 1000);
}

// ============================================
// Scope Utilities
// ============================================

/**
 * Parse scope string into array
 */
export function parseScopes(scope: string | null | undefined, allowedScopes: readonly string[] = AVAILABLE_SCOPES): string[] {
  if (!scope) return [...DEFAULT_SCOPES];
  return scope.split(' ').filter((s) => allowedScopes.includes(s));
}

// ============================================
// URL Validation
// ============================================

/**
 * Validate a client asset URL (logo_uri, client_uri) before it leaves the
 * server for a browser. Must be an absolute HTTPS URL with no credentials;
 * anything else is dropped (null) so the UI falls back to a letter tile or
 * a domain favicon instead of rendering attacker-controlled markup.
 */
export function sanitizeClientAssetUrl(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    if (!url.hostname) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Validate a redirect URI
 * - Must be absolute HTTPS URL (or http://localhost for development)
 * - No fragments allowed
 */
export function validateRedirectUri(uri: string): boolean {
  try {
    const url = new URL(uri);
    if (url.hash) return false;

    if (url.protocol === 'https:') return true;

    if (url.protocol === 'http:') {
      const hostname = url.hostname.toLowerCase();
      return (
        hostname === 'localhost' ||
        hostname === '127.0.0.1' ||
        hostname === '::1' ||
        hostname === '[::1]'
      );
    }

    return false;
  } catch {
    return false;
  }
}

// ============================================
// Error Types
// ============================================

export type OAuthErrorCode =
  | 'human_session_required'
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_client_metadata'
  | 'invalid_grant'
  | 'unauthorized_client'
  | 'unsupported_grant_type'
  | 'unsupported_response_type'
  | 'invalid_scope'
  | 'access_denied'
  | 'server_error'
  | 'temporarily_unavailable'
  | 'authorization_pending'
  | 'slow_down'
  | 'expired_token'
  | 'invalid_token'
  | 'insufficient_scope';

export interface OAuthError {
  error: OAuthErrorCode;
  error_description?: string;
  error_uri?: string;
}

/** Why a token-family request was refused, one value per refusing branch. */
export type OAuthRejectReason =
  | 'parameter_missing'
  | 'client_id_missing'
  | 'grant_type_missing'
  | 'grant_type_unsupported'
  | 'grant_type_not_registered'
  | 'request_malformed'
  | 'resource_untrusted'
  | 'client_unknown'
  | 'client_secret_missing'
  | 'client_secret_invalid'
  | 'client_mismatch'
  | 'resource_mismatch'
  | 'refresh_token_unknown'
  | 'refresh_token_expired'
  | 'refresh_token_revoked'
  | 'refresh_token_replaced'
  | 'refresh_retry_mismatch'
  | 'multi_workspace_disabled'
  | 'reauthorization_required'
  | 'scope_invalid'
  | 'code_invalid'
  | 'redirect_uri_mismatch'
  | 'pkce_mismatch'
  | 'device_code_unknown'
  | 'device_code_expired'
  | 'device_authorization_pending'
  | 'device_access_denied'
  | 'device_code_invalid_state';

interface OAuthRejection {
  reason: OAuthRejectReason;
  /** Owner of the presented grant, once the grant has been identified. */
  userId?: string | null;
}

const OAUTH_REJECTION = Symbol('oauthRejection');

/**
 * Build an OAuth error body. `rejection` is for our logs only: it is stored
 * under a symbol, so no serializer can put it in a response.
 */
export function createOAuthError(
  code: OAuthErrorCode,
  description?: string,
  rejection?: OAuthRejection
): OAuthError {
  return {
    error: code,
    error_description: description,
    ...(rejection ? { [OAUTH_REJECTION]: rejection } : {}),
  };
}

export function getOAuthRejection(error: OAuthError): OAuthRejection | undefined {
  return (error as { [OAUTH_REJECTION]?: OAuthRejection })[OAUTH_REJECTION];
}
