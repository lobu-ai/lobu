/**
 * JWT utilities for window tokens
 *
 * Window tokens are signed JWTs that encode the exact event IDs returned to
 * the automation worker. complete_window links those IDs deterministically.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Env } from '../index';

/**
 * Derive a STABLE window-token signing secret from the install's
 * ENCRYPTION_KEY. Used as the JWT_SECRET default for local installs (server.ts)
 * so window_tokens survive a gateway restart AND verify across replicas — a
 * random per-boot secret broke both (a token signed before a restart, or on a
 * sibling replica, failed verification). ENCRYPTION_KEY is the install's root
 * secret and is identical across replicas, so the derived value is too.
 */
export function deriveJwtSecret(encryptionKey: string): string {
  return createHmac('sha256', encryptionKey)
    .update('lobu:jwt-secret:v1')
    .digest('base64');
}

export interface SourceWindowPage {
  name: string;
  feed_id: number;
  revision: string;
  axis: string;
  before_cursor?: string;
  next_cursor?: string;
  returned: number;
  /** What the feed and its connection were linked to when this page was read. */
  linked_entity_ids?: number[];
}

interface WindowTokenPayload {
  automation_id: number;
  /** Durable Automation run this read was bound to. Omitted on legacy/preview reads. */
  run_id?: number;
  /** Arrival bounds: rows stored in [window_start, window_end). */
  window_start: string;
  window_end: string;
  content_count: number; // Content count at token generation - for staleness detection
  content_ids: number[]; // Exact event IDs returned to the worker; complete_window links these deterministically
  lease_expires_at?: string;
  required_sources?: Array<{ name: string; feed_id: number }>;
  source_pages?: SourceWindowPage[];
  /** Offsets into immutable preparation sources, bound to the same signed run. */
  preparation_offsets?: Record<string, number>;
  iat: number; // issued at - returned to caller for staleness detection
  exp: number; // expiration
}

function sign(data: string, secret: string): string {
  return createHmac('sha256', secret).update(data).digest('base64url');
}

function verifySignature(data: string, signature: string, secret: string): boolean {
  const sigBuf = Buffer.from(signature);
  const expectedBuf = Buffer.from(sign(data, secret));
  return sigBuf.length === expectedBuf.length && timingSafeEqual(sigBuf, expectedBuf);
}

/**
 * Get JWT secret from environment
 */
export function getJwtSecret(env: Env): string {
  // JWT_SECRET is set for every embedded/local install by server.ts (derived
  // from ENCRYPTION_KEY via deriveJwtSecret) and explicitly in prod; legacy
  // installs may still use INSIGHTS_API_KEY. Throw only if truly absent (a
  // misconfigured external deployment) — never sign/verify with an empty key.
  const secret = (env as any).JWT_SECRET || (env as any).INSIGHTS_API_KEY;
  if (!secret) {
    throw new Error('JWT_SECRET or INSIGHTS_API_KEY environment variable is required');
  }
  return secret;
}

/**
 * Generate a signed window token
 *
 * @param payload - Token payload containing automation_id, dates, and content IDs
 * @param env - Environment with JWT secret
 * @returns Signed JWT token string
 */
export async function generateWindowToken(
  payload: Omit<WindowTokenPayload, 'iat' | 'exp'>,
  env: Env
): Promise<string> {
  const secret = getJwtSecret(env);
  const now = Math.floor(Date.now() / 1000);

  const fullPayload: WindowTokenPayload = {
    ...payload,
    iat: now,
    exp: now + 3600, // 1 hour
  };

  const header = { alg: 'HS256', typ: 'JWT' };
  const headerEncoded = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const payloadEncoded = Buffer.from(JSON.stringify(fullPayload), 'utf8').toString('base64url');
  const dataToSign = `${headerEncoded}.${payloadEncoded}`;
  const signature = sign(dataToSign, secret);

  return `${dataToSign}.${signature}`;
}

/**
 * Verify and decode a window token
 *
 * @param token - JWT token string
 * @param env - Environment with JWT secret
 * @returns Decoded payload if valid
 * @throws Error if token is invalid or expired
 */
export async function verifyWindowToken(
  token: string,
  env: Env
): Promise<Omit<WindowTokenPayload, 'exp'>> {
  const secret = getJwtSecret(env);
  const parts = token.split('.');

  if (parts.length !== 3) {
    throw new Error('Invalid token format');
  }

  const [headerEncoded, payloadEncoded, signature] = parts;
  const dataToVerify = `${headerEncoded}.${payloadEncoded}`;

  if (!verifySignature(dataToVerify, signature, secret)) {
    throw new Error('Invalid token signature');
  }

  // Decode payload
  let payload: WindowTokenPayload;
  try {
    payload = JSON.parse(Buffer.from(payloadEncoded, 'base64url').toString('utf8'));
  } catch {
    throw new Error('Invalid token payload');
  }

  // Check expiration
  const now = Math.floor(Date.now() / 1000);
  if (payload.exp && payload.exp < now) {
    throw new Error('Token has expired');
  }

  // Return payload with iat (for staleness detection) but without exp
  const { exp, ...rest } = payload;
  return rest;
}
