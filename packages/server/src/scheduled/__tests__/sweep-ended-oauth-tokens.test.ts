/**
 * Integration test for the ended OAuth token sweep. Seeds live tokens, tokens
 * that ended (revoked or expired) more than 30 days ago, and tokens that ended
 * recently, then asserts exactly which rows the sweep leaves behind. The
 * rotated parent of a live refresh token is swept, so the surviving child's
 * `parent_token_id` must be cleared by the ON DELETE SET NULL foreign key.
 */

import { beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { getDb, pgTextArray } from '../../db/client';
import {
  ensureDbForGatewayTests,
  resetTestDatabase,
} from '../../gateway/__tests__/helpers/db-setup';
import { sweepEndedOAuthTokens } from '../sweep-ended-oauth-tokens';

const USER_ID = 'oauth-token-sweep-user';
const CLIENT_ID = 'oauth-token-sweep-client';

beforeAll(async () => {
  await ensureDbForGatewayTests();
});

beforeEach(async () => {
  await resetTestDatabase();
  const sql = getDb();
  await sql`
    INSERT INTO "user" (id, name, email)
    VALUES (${USER_ID}, ${USER_ID}, ${`${USER_ID}@example.test`})
  `;
  await sql`
    INSERT INTO oauth_clients (id, redirect_uris, client_name, token_endpoint_auth_method)
    VALUES (${CLIENT_ID}, '{}'::text[], 'Sweep test client', 'none')
  `;
});

/** Day offsets are relative to now: negative is in the past. */
async function seedToken(
  id: string,
  token: {
    expiresInDays: number;
    revokedDaysAgo?: number;
    rotated?: boolean;
    parentTokenId?: string;
  },
): Promise<void> {
  const revokedDaysAgo = token.revokedDaysAgo ?? null;
  await getDb()`
    INSERT INTO oauth_tokens (
      id, token_type, token_hash, client_id, user_id,
      parent_token_id, expires_at, revoked_at, rotated_at
    ) VALUES (
      ${id}, 'refresh', ${`hash-${id}`}, ${CLIENT_ID}, ${USER_ID},
      ${token.parentTokenId ?? null},
      now() + ${token.expiresInDays}::int * interval '1 day',
      now() - ${revokedDaysAgo}::int * interval '1 day',
      ${token.rotated ? getDb()`now() - ${revokedDaysAgo}::int * interval '1 day'` : null}
    )
  `;
}

async function remainingTokens(): Promise<Array<{ id: string; parent_token_id: string | null }>> {
  return (await getDb()`
    SELECT id, parent_token_id FROM oauth_tokens ORDER BY id
  `) as unknown as Array<{ id: string; parent_token_id: string | null }>;
}

describe('sweepEndedOAuthTokens', () => {
  test('deletes tokens that ended over 30 days ago and keeps live and recently ended ones', async () => {
    await seedToken('live', { expiresInDays: 20 });
    // A revoked refresh token whose own lifetime has not run out yet.
    await seedToken('revoked-31d', { expiresInDays: 10, revokedDaysAgo: 31 });
    await seedToken('expired-31d', { expiresInDays: -31 });
    await seedToken('revoked-5d', { expiresInDays: 25, revokedDaysAgo: 5 });
    await seedToken('expired-5d', { expiresInDays: -5 });
    // A public client's rotated refresh token and the live successor it minted.
    await seedToken('rotated-parent', { expiresInDays: 59, revokedDaysAgo: 31, rotated: true });
    await seedToken('live-child', { expiresInDays: 59, parentTokenId: 'rotated-parent' });

    const result = await sweepEndedOAuthTokens();

    expect(await remainingTokens()).toEqual([
      { id: 'expired-5d', parent_token_id: null },
      { id: 'live', parent_token_id: null },
      { id: 'live-child', parent_token_id: null },
      { id: 'revoked-5d', parent_token_id: null },
    ]);
    expect(result.deletedTokens).toBe(3);
  });

  test('keeps deleting in batches until no ended token remains', async () => {
    await seedToken('live', { expiresInDays: 20 });
    for (let i = 0; i < 7; i++) {
      await seedToken(`expired-${i}`, { expiresInDays: -40 });
    }

    const result = await sweepEndedOAuthTokens(3);

    expect(await remainingTokens()).toEqual([{ id: 'live', parent_token_id: null }]);
    expect(result.deletedTokens).toBe(7);
  });

  test('detaches a workspace-homed app the sweep leaves with nothing, and only that app', async () => {
    // A homed app stays on its workspace's Agents list after its last token
    // row is swept, but the list takes its owner from those rows. Without
    // them it shows as an ownerless entry that "Remove all" cannot group, so
    // the sweep ends the home too, as Remove does. A new grant re-homes it.
    const sql = getDb();
    await sql`
      INSERT INTO organization (id, name, slug)
      VALUES ('sweep-org', 'sweep-org', 'sweep-org')
    `;
    const apps = ['swept', 'keeps-recent-token', 'pending-device-code', 'unhomed'];
    for (const app of apps) {
      await sql`
        INSERT INTO oauth_clients (id, redirect_uris, client_name, token_endpoint_auth_method, organization_id)
        VALUES (${app}, '{}'::text[], ${app}, 'none', ${app === 'unhomed' ? null : 'sweep-org'})
      `;
    }
    const token = (id: string, clientId: string, expiresInDays: number) => sql`
      INSERT INTO oauth_tokens (id, token_type, token_hash, client_id, user_id, organization_id, expires_at)
      VALUES (${id}, 'refresh', ${`hash-${id}`}, ${clientId}, ${USER_ID}, 'sweep-org',
        now() + ${expiresInDays}::int * interval '1 day')
    `;
    await token('swept-old', 'swept', -40);
    await token('recent-old', 'keeps-recent-token', -40);
    await token('recent-new', 'keeps-recent-token', -5);
    await token('pending-old', 'pending-device-code', -40);
    await sql`
      INSERT INTO oauth_device_codes (device_code, user_code, client_id, scope, expires_at)
      VALUES ('pending-dc', 'PEND-0001', 'pending-device-code', 'mcp:read', now() + interval '10 minutes')
    `;

    const result = await sweepEndedOAuthTokens();

    const homes = await sql`
      SELECT id, organization_id FROM oauth_clients WHERE id = ANY(${pgTextArray(apps)}::text[]) ORDER BY id
    `;
    expect(homes).toEqual([
      { id: 'keeps-recent-token', organization_id: 'sweep-org' },
      { id: 'pending-device-code', organization_id: 'sweep-org' },
      { id: 'swept', organization_id: null },
      { id: 'unhomed', organization_id: null },
    ]);
    expect(result.detachedClients).toBe(1);
  });
});
