/**
 * `entities_slug_parent_unique` has no `deleted_at` predicate, so a tombstone
 * keeps its slug. A slug the platform DERIVES from a name must step past a
 * tombstone; an explicit slug, and a live namesake, must still fail loudly.
 *
 * `-` marks where a page path ends and a view begins
 * (`/<org>/<type>/<slug>/-/views/<key>`), so a record stored under that slug
 * would have a page the web host parses as a view path. Derived slugs never are
 * one (slugify trims dashes); an explicit slug has to be refused.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../../../index';
import { createEntity, deleteEntity, updateEntity } from '../../../utils/entity-management';
import { ensureMemberEntityType } from '../../../utils/member-entity-type';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import { createTestEntity, seedOwnerContext } from '../../setup/test-fixtures';

const env = {} as Env;

/** A tombstoned `brand` holding `slug` (also seeds the `brand` type). */
async function tombstone(organizationId: string, slug: string) {
  const entity = await createTestEntity({ name: `Seed ${slug}`, organization_id: organizationId });
  const sql = getTestDb();
  await sql`UPDATE entities SET deleted_at = current_timestamp, slug = ${slug} WHERE id = ${entity.id}`;
}

describe('derived entity slugs and tombstones', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  it('steps a derived slug past every tombstone holding it', async () => {
    const { org, user } = await seedOwnerContext({ orgName: 'Derived slug org' });
    await tombstone(org.id, 'acme-corp');
    await tombstone(org.id, 'acme-corp-2');

    const created = await createEntity({
      entity_type: 'brand',
      name: 'Acme Corp',
      organization_id: org.id,
      created_by: user.id,
    });
    expect(created.slug).toBe('acme-corp-3');
  });

  it('keeps rejecting a live namesake', async () => {
    const { org, user } = await seedOwnerContext({ orgName: 'Live namesake org' });
    await createTestEntity({ name: 'Acme Corp', organization_id: org.id });

    await expect(
      createEntity({
        entity_type: 'brand',
        name: 'Acme Corp',
        organization_id: org.id,
        created_by: user.id,
      })
    ).rejects.toThrow('Entity already exists with this name or unique field');
  });

  it('keeps rejecting an explicit slug a tombstone holds', async () => {
    const { org, user } = await seedOwnerContext({ orgName: 'Explicit slug org' });
    await tombstone(org.id, 'acme-corp');

    await expect(
      createEntity({
        entity_type: 'brand',
        name: 'Another Name',
        slug: 'acme-corp',
        organization_id: org.id,
        created_by: user.id,
      })
    ).rejects.toThrow('Entity already exists with this name or unique field');
  });

  it('rejects a live namesake that already received a suffix', async () => {
    const { org, user } = await seedOwnerContext({ orgName: 'Suffixed namesake org' });
    await tombstone(org.id, 'acme-corp');
    const data = {
      entity_type: 'brand',
      name: 'Acme Corp',
      organization_id: org.id,
      created_by: user.id,
    };
    const created = await createEntity(data);
    expect(created.slug).toBe('acme-corp-2');

    await expect(createEntity(data))
      .rejects.toThrow('Entity already exists with this name or unique field');
  });

  it('allows only one concurrent namesake past a tombstone', async () => {
    const { org, user } = await seedOwnerContext({ orgName: 'Concurrent slug org' });
    await tombstone(org.id, 'acme-corp');
    const data = {
      entity_type: 'brand',
      name: 'Acme Corp',
      organization_id: org.id,
      created_by: user.id,
    };

    const results = await Promise.allSettled([createEntity(data), createEntity(data)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toMatchObject([
      { reason: { message: 'Entity already exists with this name or unique field' } },
    ]);
    const sql = getTestDb();
    const live = await sql`
      SELECT slug FROM entities
      WHERE organization_id = ${org.id} AND name = 'Acme Corp' AND deleted_at IS NULL
    `;
    expect(live).toEqual([{ slug: 'acme-corp-2' }]);
  });

  it('rejects renaming onto a live suffixed namesake but permits updating that namesake', async () => {
    const { org, user, ctx } = await seedOwnerContext({ orgName: 'Rename namesake org' });
    await tombstone(org.id, 'acme-corp');
    const existing = await createEntity({
      entity_type: 'brand',
      name: 'Acme Corp',
      organization_id: org.id,
      created_by: user.id,
    });
    const other = await createTestEntity({ name: 'Placeholder', organization_id: org.id });

    await expect(updateEntity(other.id, { name: 'Acme Corp' }, env, ctx))
      .rejects.toMatchObject({ code: '23505' });
    const updated = await updateEntity(existing.id, { name: 'Acme Corp' }, env, ctx);
    expect(updated.slug).toBe('acme-corp-2');
  });

  it('renames onto a name only a tombstone holds', async () => {
    const { org, ctx } = await seedOwnerContext({ orgName: 'Rename slug org' });
    const gone = await createTestEntity({ name: 'Acme Corp', organization_id: org.id });
    await deleteEntity(gone.id, false, env, ctx);
    const renamed = await createTestEntity({ name: 'Placeholder', organization_id: org.id });

    const updated = await updateEntity(renamed.id, { name: 'Acme Corp' }, env, ctx);
    expect(updated.slug).toBe('acme-corp-2');
  });

  // `slugify` keeps only a-z and 0-9, so each pair shares one slug.
  it.each([
    ['合同', '发票', ''],
    ['Договор 5', 'Школа 5', '5'],
    ['Gül', 'Göl', 'g-l'],
    ['Школа 5', '5', '5'],
  ])('creates %s and %s side by side, once each', async (first, second, shared) => {
    const { org, user } = await seedOwnerContext({ orgName: 'Lost letters org' });
    await createTestEntity({ name: 'Seed', organization_id: org.id });
    const create = (name: string) =>
      createEntity({ entity_type: 'brand', name, organization_id: org.id, created_by: user.id });

    const a = await create(first);
    const b = await create(second);
    // A slug that was free before stays exactly what it was.
    if (shared) expect(a.slug).toBe(shared);
    expect(a.slug).not.toBe('');
    expect(b.slug).not.toBe(a.slug);
    for (const name of [first, second, first.toUpperCase(), second.normalize('NFC')]) {
      await expect(create(name)).rejects.toThrow('Entity already exists with this name');
    }
  });

  it('creates different names that share a slug at the same moment', async () => {
    const { org, user } = await seedOwnerContext({ orgName: 'Concurrent letters org' });
    await createTestEntity({ name: 'Seed', organization_id: org.id });
    const create = (name: string) =>
      createEntity({ entity_type: 'brand', name, organization_id: org.id, created_by: user.id });

    const created = await Promise.all(['Договор 5', 'Школа 5', 'Счёт 5'].map(create));
    expect(new Set(created.map((row) => row.slug)).size).toBe(3);
  });

  it('rejects creating a name another record is just being renamed to', async () => {
    const { org, user, ctx } = await seedOwnerContext({ orgName: 'Rename race org' });
    await createTestEntity({ name: 'Seed', organization_id: org.id });
    const data = { entity_type: 'brand', organization_id: org.id, created_by: user.id };
    const school = await createEntity({ ...data, name: 'Школа 5' });

    let creating: Promise<unknown> | undefined;
    await getTestDb().begin(async (tx) => {
      await updateEntity(school.id, { name: 'Договор 5' }, env, ctx, { sql: tx });
      creating = createEntity({ ...data, name: 'Договор 5' }).catch((error) => error);
      // Uncommitted, so the create still sees the old name unless it waits.
      await Promise.race([creating, new Promise((resolve) => setTimeout(resolve, 500))]);
    });
    expect(await creating).toMatchObject({
      message: 'Entity already exists with this name or unique field',
    });
  });

  it('lets a create finish while a rename to the same name waits for it', async () => {
    const { org, user, ctx } = await seedOwnerContext({ orgName: 'Lock order org' });
    await createTestEntity({ name: 'Seed', organization_id: org.id });
    const person = await createTestEntity({
      name: 'Placeholder',
      entity_type: 'person',
      organization_id: org.id,
    });
    const data = { organization_id: org.id, created_by: user.id };

    let rename: Promise<unknown> | undefined;
    await getTestDb().begin(async (tx) => {
      await createEntity({ ...data, entity_type: 'brand', name: 'Договор 5' }, { sql: tx });
      rename = updateEntity(person.id, { name: 'Договор 5' }, env, ctx).catch((error) => error);
      await Promise.race([rename, new Promise((resolve) => setTimeout(resolve, 500))]);
      // Needs the `person` type row, which the waiting rename must not hold.
      await createEntity({ ...data, entity_type: 'person', name: 'Library' }, { sql: tx });
    });
    expect(await rename).toMatchObject({ code: '23505' });
  });

  it('lets a member create and a rename to the same name finish', async () => {
    const { org, user, ctx } = await seedOwnerContext({ orgName: 'Member lock org' });
    const other = await createTestEntity({ name: 'Placeholder', organization_id: org.id });
    await ensureMemberEntityType(org.id);
    const pause = () => new Promise((resolve) => setTimeout(resolve, 300));

    let writes: Promise<unknown>[] = [];
    await getTestDb().begin(async (tx) => {
      // The member hook and the rename both need this row; queue the hook first.
      await tx`SELECT 1 FROM organization WHERE id = ${org.id} FOR UPDATE`;
      const member = createEntity(
        {
          entity_type: '$member',
          name: 'Договор 5',
          organization_id: org.id,
          created_by: user.id,
        },
        { hookContext: { organizationId: org.id, userId: user.id, principal: ctx, env } }
      ).catch((error) => error);
      await pause();
      const rename = updateEntity(other.id, { name: 'Договор 5' }, env, ctx).catch(
        (error) => error
      );
      await pause();
      writes = [member, rename];
    });
    const [member, rename] = await Promise.all(writes);
    expect(member).toMatchObject({ name: 'Договор 5' });
    expect(rename).toMatchObject({ code: '23505' });
  });

  it('renames between names that share a slug, and still rejects a namesake', async () => {
    const { org, user, ctx } = await seedOwnerContext({ orgName: 'Rename letters org' });
    const other = await createTestEntity({ name: 'Placeholder', organization_id: org.id });
    const create = (name: string) =>
      createEntity({ entity_type: 'brand', name, organization_id: org.id, created_by: user.id });
    const school = await create('Школа 5');
    const contract = await create('Договор 5');

    const renamed = await updateEntity(other.id, { name: 'Счёт 5' }, env, ctx);
    expect(renamed.slug).not.toBe(contract.slug);
    // Saving a record under the name it already has does not move its page.
    expect((await updateEntity(contract.id, { name: 'Договор 5' }, env, ctx)).slug).toBe(
      contract.slug
    );
    await expect(
      updateEntity(other.id, { name: 'Договор 5' }, env, ctx)
    ).rejects.toMatchObject({ code: '23505' });

    // The shared slug being free again must not let a second namesake in.
    await updateEntity(school.id, { name: 'Library' }, env, ctx);
    await expect(create('Договор 5')).rejects.toThrow('Entity already exists with this name');
  });

  it.each([
    ['合同', ''],
    ['Gül', 'g-l-2'],
  ])('rejects a second %s when the first still has its old slug "%s"', async (name, slug) => {
    const { org, user, ctx } = await seedOwnerContext({ orgName: 'Old slug org' });
    const old = await createTestEntity({ name, organization_id: org.id });
    await getTestDb()`UPDATE entities SET slug = ${slug} WHERE id = ${old.id}`;
    const other = await createTestEntity({ name: 'Placeholder', organization_id: org.id });

    await expect(
      createEntity({ entity_type: 'brand', name, organization_id: org.id, created_by: user.id })
    ).rejects.toThrow('Entity already exists with this name');
    await expect(updateEntity(other.id, { name }, env, ctx)).rejects.toMatchObject({
      code: '23505',
    });
  });

  it.each(['5', 'Договор 5'])(
    'rejects a second %s after the shared slug is free again',
    async (name) => {
      const { org, user, ctx } = await seedOwnerContext({ orgName: 'Freed slug org' });
      await createTestEntity({ name: 'Seed', organization_id: org.id });
      const create = (value: string) =>
        createEntity({
          entity_type: 'brand',
          name: value,
          organization_id: org.id,
          created_by: user.id,
        });
      const school = await create('Школа 5');
      // The first one leaves a tombstone, so the live one holds a numbered slug.
      const gone = await create(name);
      await deleteEntity(gone.id, false, env, ctx);
      await create(name);

      await updateEntity(school.id, { name: 'Library' }, env, ctx);
      await expect(create(name)).rejects.toThrow('Entity already exists with this name');
    }
  );

  it('keeps an explicit slug claimed whatever its record is called', async () => {
    const { org, user } = await seedOwnerContext({ orgName: 'Claimed slug org' });
    await createTestEntity({ name: 'Seed', organization_id: org.id });
    const base = { entity_type: 'brand', organization_id: org.id, created_by: user.id };
    await createEntity({ ...base, name: 'Акме', slug: 'acme-corp' });

    await expect(createEntity({ ...base, name: 'Acme Corp' })).rejects.toThrow(
      'Entity already exists with this name'
    );
  });

  it("refuses the view path marker '-' as an explicit slug on create and rename", async () => {
    const { org, user, ctx } = await seedOwnerContext({ orgName: 'Slug marker org' });
    const record = await createTestEntity({ name: 'Launch', organization_id: org.id });
    const sql = getTestDb();
    const slugs = async () =>
      (
        await sql<{ slug: string }[]>`
          SELECT slug FROM entities WHERE organization_id = ${org.id} ORDER BY id`
      ).map((row) => row.slug);
    const before = await slugs();

    await expect(
      createEntity({
        entity_type: 'brand',
        name: 'Dash',
        slug: '-',
        organization_id: org.id,
        created_by: user.id,
      })
    ).rejects.toThrow(/Slug '-' is reserved/);
    await expect(updateEntity(record.id, { slug: '-' }, env, ctx)).rejects.toThrow(
      /Slug '-' is reserved/
    );
    // Neither call wrote anything: no new row, and the record keeps its slug.
    expect(await slugs()).toEqual(before);
  });
});
