import { beforeEach, describe, expect, it } from 'vitest';
import { unvalidatedEntityRowPatch } from '../../authz/entity-row-validation';
import { patchEntityRows } from '../../utils/entity-management';
import { cleanupTestDatabase, getTestDb } from '../setup/test-db';
import { createTestEntity, createTestOrganization } from '../setup/test-fixtures';

describe('entity soft delete', () => {
  beforeEach(cleanupTestDatabase);

  it('rolls back entity and scoped identity tombstones together', async () => {
    const sql = getTestDb();
    const org = await createTestOrganization({ name: 'Identity rollback' });
    const entity = await createTestEntity({ name: 'Rollback record', organization_id: org.id });
    await sql`
      INSERT INTO entity_identities (organization_id, entity_id, namespace, identifier, scope_key)
      VALUES (${org.id}, ${entity.id}, 'test_id', 'rollback', 'test:tenant')
    `;

    await expect(sql.begin(async (tx) => {
      await patchEntityRows({
        tx,
        ids: [entity.id],
        patch: unvalidatedEntityRowPatch({
          patch: { softDelete: true },
          reason: 'test entity and identity rollback',
        }),
      });
      const [claim] = await tx`SELECT deleted_at FROM entity_identities WHERE entity_id = ${entity.id}`;
      expect(claim.deleted_at).not.toBeNull();
      throw new Error('rollback sentinel');
    })).rejects.toThrow('rollback sentinel');

    const [entityRow] = await sql`SELECT deleted_at FROM entities WHERE id = ${entity.id}`;
    const [identity] = await sql`SELECT deleted_at FROM entity_identities WHERE entity_id = ${entity.id}`;
    expect(entityRow.deleted_at).toBeNull();
    expect(identity.deleted_at).toBeNull();
  });
});
