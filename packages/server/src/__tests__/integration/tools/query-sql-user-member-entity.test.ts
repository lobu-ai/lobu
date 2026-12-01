/**
 * query_sql `user.member_entity_id`: the workspace `$member` record a login is
 * paired with, through the `auth:signup` identity claim the authz gate uses.
 *
 * Drives the real handler against real Postgres. The pairing must resolve only
 * inside the queried workspace and only to a live `$member` record; a login with
 * no claim (an agent, an unpaired signup) reads NULL.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { upsertEntityApprovalPolicy } from '../../../authz/entity-policy';
import { querySql } from '../../../tools/admin/query_sql';
import type { ToolContext } from '../../../tools/registry';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestAgent,
  createTestEntity,
  createTestOrganization,
  createTestUser,
  seedSystemEntityTypes,
} from '../../setup/test-fixtures';

let orgId = '';
let adminId = '';
let pairedId = '';
let pairedMemberEntityId = 0;
let unpairedId = '';
let pairedElsewhereId = '';
let deletedPairingId = '';

function adminCtx(organizationId: string, userId: string, agentId: string | null = null): ToolContext {
  return {
    organizationId,
    userId,
    memberRole: 'admin',
    agentId,
    isAuthenticated: true,
    clientId: null,
    scopes: ['mcp:read', 'mcp:write', 'mcp:admin'],
    tokenType: 'oauth',
    scopedToOrg: true,
    allowCrossOrg: false,
  } as unknown as ToolContext;
}

async function pair(organizationId: string, userId: string): Promise<number> {
  const sql = getTestDb();
  const member = await createTestEntity({
    name: `member-${userId}`,
    entity_type: '$member',
    organization_id: organizationId,
    created_by: userId,
  });
  await sql`
    INSERT INTO entity_identities (organization_id, entity_id, namespace, identifier, source_connector)
    VALUES (${organizationId}, ${member.id}, 'auth_user_id', ${userId}, 'auth:signup')
  `;
  return member.id;
}

describe('query_sql user.member_entity_id', () => {
  beforeAll(async () => {
    await cleanupTestDatabase();
    await seedSystemEntityTypes();
    await initWorkspaceProvider();
    const sql = getTestDb();

    const org = await createTestOrganization({ name: 'Member link' });
    const other = await createTestOrganization({ name: 'Member link other' });
    orgId = org.id;

    const admin = await createTestUser();
    const paired = await createTestUser();
    const unpaired = await createTestUser();
    const pairedElsewhere = await createTestUser();
    const deletedPairing = await createTestUser();
    adminId = admin.id;
    pairedId = paired.id;
    unpairedId = unpaired.id;
    pairedElsewhereId = pairedElsewhere.id;
    deletedPairingId = deletedPairing.id;

    await addUserToOrganization(admin.id, org.id, 'admin');
    for (const userId of [paired.id, unpaired.id, pairedElsewhere.id, deletedPairing.id]) {
      await addUserToOrganization(userId, org.id, 'member');
    }
    await addUserToOrganization(pairedElsewhere.id, other.id, 'member');

    pairedMemberEntityId = await pair(org.id, paired.id);
    // Paired only in the other workspace: must not leak into this one.
    await pair(other.id, pairedElsewhere.id);
    // A claim on a deleted member record no longer resolves.
    const deletedEntityId = await pair(org.id, deletedPairing.id);
    await sql`UPDATE entities SET deleted_at = now() WHERE id = ${deletedEntityId}`;
  });

  it('returns the paired member record and NULL for every login without a live pairing here', async () => {
    const result = (await querySql(
      { sql: 'SELECT id, member_entity_id FROM "user" ORDER BY id' },
      {} as never,
      adminCtx(orgId, adminId)
    )) as { rows?: Array<{ id: string; member_entity_id: unknown }>; error?: string };

    expect(result.error).toBeUndefined();
    const byUser = new Map(
      (result.rows ?? []).map((row) => [
        row.id,
        row.member_entity_id === null ? null : Number(row.member_entity_id),
      ])
    );
    expect(Object.fromEntries(byUser)).toEqual({
      [adminId]: null,
      [pairedId]: pairedMemberEntityId,
      [unpairedId]: null,
      [pairedElsewhereId]: null,
      [deletedPairingId]: null,
    });
  });

  it('joins to the member record through entities', async () => {
    const result = (await querySql(
      {
        sql:
          'SELECT u.id, e.entity_type FROM "user" u ' +
          'JOIN entities e ON e.id = u.member_entity_id',
      },
      {} as never,
      adminCtx(orgId, adminId)
    )) as { rows?: Array<{ id: string; entity_type: string }>; error?: string };

    expect(result.error).toBeUndefined();
    expect(result.rows).toEqual([{ id: pairedId, entity_type: '$member' }]);
  });
  it('lists the column in information_schema with its bigint type', async () => {
    const result = (await querySql(
      {
        sql:
          "SELECT data_type FROM information_schema.columns " +
          "WHERE table_name = 'user' AND column_name = 'member_entity_id'",
      },
      {} as never,
      adminCtx(orgId, adminId)
    )) as { rows?: Array<{ data_type: string }>; error?: string };

    expect(result.error).toBeUndefined();
    expect(result.rows).toEqual([{ data_type: 'bigint' }]);
  });

  it('resolves the pairing even when a caller CTE reuses the lookup table names', async () => {
    const result = (await querySql(
      {
        sql:
          'WITH RECURSIVE entity_types AS (SELECT 1 AS n), entity_identities AS (SELECT 1 AS n) ' +
          'SELECT id, member_entity_id FROM "user" WHERE member_entity_id IS NOT NULL',
      },
      {} as never,
      adminCtx(orgId, adminId)
    )) as { rows?: Array<{ id: string; member_entity_id: unknown }>; error?: string };

    expect(result.error).toBeUndefined();
    expect(
      (result.rows ?? []).map((row) => [row.id, Number(row.member_entity_id)])
    ).toEqual([[pairedId, pairedMemberEntityId]]);
  });

  it('withholds the pairing from an agent that may not read the member record', async () => {
    const agent = await createTestAgent({ organizationId: orgId, ownerUserId: adminId });
    await upsertEntityApprovalPolicy(orgId, {
      principalKind: 'agent',
      principalId: agent.agentId,
      entityId: pairedMemberEntityId,
      effects: { read: 'deny' },
    });
    const query = { sql: `SELECT id, member_entity_id FROM "user" WHERE id = '${pairedId}'` };

    const asAgent = (await querySql(query, {} as never, adminCtx(orgId, adminId, agent.agentId))) as {
      rows?: Array<{ id: string; member_entity_id: unknown }>;
      error?: string;
    };
    expect(asAgent.error).toBeUndefined();
    expect(asAgent.rows).toEqual([{ id: pairedId, member_entity_id: null }]);

    // The person who owns the agent still reads the pairing.
    const asAdmin = (await querySql(query, {} as never, adminCtx(orgId, adminId))) as {
      rows?: Array<{ member_entity_id: unknown }>;
    };
    expect(asAdmin.rows?.map((row) => Number(row.member_entity_id))).toEqual([pairedMemberEntityId]);
  });
});
