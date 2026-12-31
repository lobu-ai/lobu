/**
 * Direct bare-OAuth search federation. These tests use only synthetic tenants
 * and exercise the real grant-membership resolver plus real search SQL.
 */

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Value } from '@sinclair/typebox/value';
import { describeError } from '@lobu/core';
import type { Env } from '../../../index';
import { upsertEntityApprovalPolicy } from '../../../authz/entity-policy';
import { formatToolResult } from '../../../formatting/markdown-formatter';
import { buildEntitiesNamespace } from '../../../sandbox/namespaces/entities';
import { getContent } from '../../../tools/get_content';
import {
  mergeFederatedSearchResults,
  UnifiedSearchResultSchema,
  search,
  highestGrantedRole,
  type UnifiedSearchResult,
} from '../../../tools/search';
import type { ToolContext } from '../../../tools/registry';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestAgent,
  createTestConnection,
  createTestConnectorDefinition,
  createTestEntity,
  createTestEvent,
  createTestOrganization,
  createTestUser,
} from '../../setup/test-fixtures';

function expectValidSearchResult(result: unknown): void {
  const schemaErrors = [...Value.Errors(UnifiedSearchResultSchema, result)].map((error) => ({
    path: error.path,
    message: error.message,
    value: error.value,
  }));
  expect(schemaErrors).toEqual([]);
}

describe('search_memory direct OAuth workspace federation', () => {
  let orgA: Awaited<ReturnType<typeof createTestOrganization>>;
  let orgB: Awaited<ReturnType<typeof createTestOrganization>>;
  let orgC: Awaited<ReturnType<typeof createTestOrganization>>;
  let user: Awaited<ReturnType<typeof createTestUser>>;
  let atlasA: Awaited<ReturnType<typeof createTestEntity>>;
  let atlasB: Awaited<ReturnType<typeof createTestEntity>>;
  let hiddenC: Awaited<ReturnType<typeof createTestEntity>>;
  let sharedEvent: Awaited<ReturnType<typeof createTestEvent>>;
  let unrelatedEvent: Awaited<ReturnType<typeof createTestEvent>>;

  beforeAll(async () => {
    await initWorkspaceProvider();
  });

  beforeEach(async () => {
    await cleanupTestDatabase();
    orgA = await createTestOrganization({ name: 'Federation Alpha' });
    orgB = await createTestOrganization({ name: 'Federation Beta' });
    orgC = await createTestOrganization({ name: 'Federation Ungranted' });
    user = await createTestUser({ email: 'federated-search@test.example.com' });
    await Promise.all([
      addUserToOrganization(user.id, orgA.id, 'owner'),
      addUserToOrganization(user.id, orgB.id, 'admin'),
      // A current membership is not enough: C is deliberately absent from the
      // immutable grant snapshot returned by context().
      addUserToOrganization(user.id, orgC.id, 'member'),
    ]);

    atlasA = await createTestEntity({
      name: 'Atlas Project',
      organization_id: orgA.id,
      created_by: user.id,
    });
    atlasB = await createTestEntity({
      name: 'Atlas Project',
      organization_id: orgB.id,
      created_by: user.id,
    });
    hiddenC = await createTestEntity({
      name: 'Atlas Hidden',
      organization_id: orgC.id,
      created_by: user.id,
    });
    const unrelated = await createTestEntity({
      name: 'Other Alpha Entity',
      organization_id: orgA.id,
      created_by: user.id,
    });

    sharedEvent = await createTestEvent({
      organization_id: orgA.id,
      entity_ids: [atlasA.id, atlasB.id],
      content: 'scope needle shared evidence',
    });
    unrelatedEvent = await createTestEvent({
      organization_id: orgA.id,
      entity_id: unrelated.id,
      content: 'scope needle unrelated alpha evidence',
    });

    await createTestConnectorDefinition({
      key: 'federation-provenance',
      name: 'Federation Provenance',
      organization_id: orgA.id,
    });
    await createTestConnection({
      organization_id: orgA.id,
      connector_key: 'federation-provenance',
      entity_ids: [atlasA.id],
      created_by: user.id,
    });
  });

  function context(overrides: Partial<ToolContext> = {}): ToolContext {
    return {
      organizationId: orgA.id,
      userId: user.id,
      memberRole: 'owner',
      isAuthenticated: true,
      clientId: 'synthetic-federation-client',
      scopes: ['mcp:read'],
      tokenType: 'oauth',
      scopedToOrg: false,
      allowCrossOrg: true,
      grantedOrganizationIds: [orgA.id, orgB.id],
      directSearchFederation: true,
      ...overrides,
    };
  }

  it('preserves zero for a content-only match in federated entity ranking', async () => {
    const sql = getTestDb();
    const zero = await createTestEntity({ name: 'Zebra', organization_id: orgA.id, created_by: user.id });
    const good = await createTestEntity({ name: 'Mailbox', organization_id: orgB.id, created_by: user.id });
    await sql`UPDATE entities SET content = 'mail' WHERE id = ${zero.id}`;
    const result = await search(
      { query: 'mail', fuzzy: true, include_content: false, include_public_catalogs: false, limit: 10 },
      {} as Env,
      context()
    );
    expect(result.matches.find(x => x.id === zero.id)?.match_score).toBe(0);
    expect(result.matches[0]?.id).toBe(good.id);
  });

  it('fans out omission, labels every facet, and leaves same-name matches ambiguous', async () => {
    const result = await search(
      {
        query: 'Atlas Project',
        fuzzy: false,
        include_content: false,
        include_public_catalogs: false,
        limit: 10,
      },
      {} as Env,
      context()
    );

    expect(result.matches.map((entity) => entity.id).sort()).toEqual(
      [atlasA.id, atlasB.id].sort()
    );
    expect(result.matches.map((entity) => entity.workspace_slug).sort()).toEqual(
      [orgA.slug, orgB.slug].sort()
    );
    expect(result.entity).toBeNull();
    expect(result.suggestion).toContain('Pass workspace to narrow');
    expect(result.connections?.every((connection) => connection.workspace_slug === orgA.slug)).toBe(
      true
    );
    expect(result.connections?.every((connection) => connection.entity_id === atlasA.id)).toBe(true);
    expect(result.coverage).toMatchObject({ scope: 'all_granted', status: 'complete' });
    expect(result.coverage?.workspaces?.map((entry) => entry.workspace_slug)).toEqual([
      orgA.slug,
      orgB.slug,
    ]);
    expectValidSearchResult(result);
    expect(result).not.toHaveProperty('existing_entities');

    // Clients that read only text need every candidate and the way to choose.
    const markdown = formatToolResult('search_memory', result);
    for (const match of result.matches) {
      expect(markdown).toContain(`**Entity ID**: \`${match.id}\``);
      expect(markdown).toContain(`**Workspace**: \`${match.workspace_slug}\``);
    }
    expect(markdown).toContain(result.suggestion);
  });

  it('renders guidance and other matches in text when the top match has a parent', async () => {
    const parent = await createTestEntity({ name: 'Orchard', organization_id: orgA.id, created_by: user.id });
    const child = await createTestEntity({
      name: 'Orchard North', organization_id: orgA.id, parent_id: parent.id, created_by: user.id,
    });
    const other = await createTestEntity({
      name: 'Orchard North Annex', organization_id: orgA.id, created_by: user.id,
    });
    const result = await search(
      { query: 'Orchard North', include_content: false, include_public_catalogs: false, limit: 10 },
      {} as Env,
      context()
    );
    expect(result.entity?.id).toBe(child.id);
    expect(result.matches.map((match) => match.id)).toContain(other.id);

    const markdown = formatToolResult('search_memory', { ...result, suggestion: 'Synthetic guidance.' });
    expect(markdown).toContain(`**Entity ID**: \`${other.id}\``);
    expect(markdown).toContain('Synthetic guidance.');
  });

  it('preserves every top exact-name tie when the default exact limit is one', async () => {
    const result = await search(
      {
        query: 'Atlas Project',
        fuzzy: false,
        include_content: false,
        include_public_catalogs: false,
      },
      {} as Env,
      context()
    );

    expect(result.entity).toBeNull();
    expect(result.matches.map((entity) => entity.id).sort()).toEqual(
      [atlasA.id, atlasB.id].sort()
    );
    expect(result.matches.map((entity) => entity.workspace_slug).sort()).toEqual(
      [orgA.slug, orgB.slug].sort()
    );
    expect(result.metadata).toMatchObject({ total_matches: 2, page_size: 2 });
    expect(result.suggestion).toContain('Pass workspace to narrow');
  });

  it('names cross-workspace ties that share a key both types declare as the same record', async () => {
    const sql = getTestDb();
    // Sequential: the fixture creates the missing type on first use. Slugs are
    // unique per workspace, so the second Beta namesake is renamed after insert.
    const people = [];
    for (const [org, name] of [
      [orgA, 'Wren Calloway'],
      [orgB, 'Wren Calloway'],
      [orgB, 'Wren Calloway Namesake'],
    ] as const) {
      people.push(
        await createTestEntity({
          name,
          entity_type: 'person',
          organization_id: org.id,
          created_by: user.id,
        })
      );
    }
    const [alpha, beta, betaOther] = people;
    await sql`UPDATE entities SET name = 'Wren Calloway' WHERE id = ${betaOther.id}`;
    const profileRule = {
      'x-lobu-resolution': {
        rules: [{ fields: ['profile_url'], normalizer: 'exact', onMatch: 'review' }],
      },
    };
    await sql`
      UPDATE entity_types SET metadata_schema = ${sql.json(profileRule)}
      WHERE slug = 'person' AND organization_id IN (${orgA.id}, ${orgB.id})
    `;
    const setProfile = (id: number, url: string) =>
      sql`UPDATE entities SET metadata = ${sql.json({ profile_url: url })} WHERE id = ${id}`;
    await setProfile(alpha.id, 'https://profiles.example.test/wren');
    await setProfile(beta.id, 'https://profiles.example.test/wren');
    await setProfile(betaOther.id, 'https://profiles.example.test/wren-other');

    const args = {
      query: 'Wren Calloway',
      fuzzy: false,
      include_content: false,
      include_public_catalogs: false,
      limit: 10,
    } as const;
    const result = await search(args, {} as Env, context());

    expect(result.matches.map((entity) => entity.id).sort()).toEqual(
      [alpha.id, beta.id, betaOther.id].sort()
    );
    expect(result.entity).toBeNull();
    expect(result.suggestion).toContain('likely the same person');
    expect(result.suggestion).toContain(`id ${alpha.id} in ${orgA.slug}`);
    expect(result.suggestion).toContain(`id ${beta.id} in ${orgB.slug}`);
    expect(result.suggestion).toContain('profile_url');
    expect(result.suggestion).not.toContain(`id ${betaOther.id}`);
    expect(result.suggestion).toContain('Pass workspace to narrow');
    expectValidSearchResult(result);

    // A key only identifies a record under a rule both workspaces declare.
    await sql`UPDATE entity_types SET metadata_schema = '{}'::jsonb
      WHERE slug = 'person' AND organization_id = ${orgB.id}`;
    const undeclared = await search(args, {} as Env, context());
    expect(undeclared.suggestion).not.toContain('the same person');
    expect(undeclared.suggestion).toContain('Pass workspace to narrow');
  });

  it('names a granted record that shares a declared key with the top match under a different name', async () => {
    const sql = getTestDb();
    const people = [];
    for (const [org, name] of [
      [orgA, 'Ines Marlowe'],
      [orgB, 'Marlowe Research Profile'],
      [orgC, 'Ungranted Marlowe Profile'],
      [orgB, 'Marlowe Phone Contact'],
      [orgB, 'Marlowe Member Record'],
      [orgB, 'Marlowe Numeric Phone'],
      [orgB, 'Marlowe Fractional Phone'],
      [orgB, 'Marlowe Mail Contact'],
    ] as const) {
      people.push(
        await createTestEntity({
          name,
          entity_type: 'person',
          organization_id: org.id,
          created_by: user.id,
        })
      );
    }
    const [alpha, beta, hidden, gamma, delta, epsilon, zeta, eta] = people;
    const profileRule = {
      'x-lobu-resolution': {
        rules: [
          { fields: ['profile_url'], normalizer: 'exact', onMatch: 'review' },
          { fields: ['phone'], normalizer: 'phone', onMatch: 'review' },
          { fields: ['member_number'], normalizer: 'exact', onMatch: 'review' },
          { fields: ['email'], normalizer: 'email', onMatch: 'review' },
        ],
      },
    };
    await sql`
      UPDATE entity_types SET metadata_schema = ${sql.json(profileRule)}
      WHERE slug = 'person' AND organization_id IN (${orgA.id}, ${orgB.id}, ${orgC.id})
    `;
    // Each workspace stores the key its own way: padded with any whitespace
    // trim() removes, inside an array, or with different phone punctuation.
    // The declared normalizer decides.
    const stored: [number, Record<string, unknown>][] = [
      [
        alpha.id,
        {
          profile_url: ' https://profiles.example.test/ines ',
          phone: ['+1 415 555 0123', '0.00001415555'],
          member_number: 1042,
          email: 'ines.k@example.test',
        },
      ],
      [beta.id, { profile_url: ['https://profiles.example.test/other', '\thttps://profiles.example.test/ines\n'] }],
      [hidden.id, { profile_url: 'https://profiles.example.test/ines' }],
      [gamma.id, { phone: '\u00a0+1 (415) 555-0123' }],
      // toLowerCase() maps the Kelvin sign to an ASCII k.
      [eta.id, { email: 'INES.\u212a@EXAMPLE.TEST' }],
    ];
    for (const [id, metadata] of stored) {
      await sql`UPDATE entities SET metadata = ${sql.json(metadata)} WHERE id = ${id}`;
    }
    // JSON numbers keep their written scale in jsonb; JavaScript reads both as
    // the same number. Raw text so the trailing zeroes survive.
    for (const [id, json] of [
      [delta.id, '{"member_number": 1042.0}'],
      [epsilon.id, '{"phone": 14155550123.00}'],
      // String() prints this plainly; float8 prints it in scientific notation.
      [zeta.id, '{"phone": 0.00001415555}'],
    ] as const) {
      await sql`UPDATE entities SET metadata = ${json}::text::jsonb WHERE id = ${id}`;
    }

    const args = {
      query: 'Ines Marlowe',
      fuzzy: false,
      include_content: false,
      include_public_catalogs: false,
      limit: 10,
    } as const;
    const result = await search(args, {} as Env, context());

    expect(result.entity?.id).toBe(alpha.id);
    expect(result.matches.map((entity) => entity.id)).not.toContain(beta.id);
    expect(result.suggestion).toContain('likely the same person (matching email, member_number, phone, profile_url)');
    expect(result.suggestion).toContain(`id ${alpha.id} in ${orgA.slug}`);
    expect(result.suggestion).toContain(`id ${beta.id} in ${orgB.slug}`);
    expect(result.suggestion).toContain(`id ${gamma.id} in ${orgB.slug}`);
    expect(result.suggestion).toContain(`id ${delta.id} in ${orgB.slug}`);
    expect(result.suggestion).toContain(`id ${epsilon.id} in ${orgB.slug}`);
    expect(result.suggestion).toContain(`id ${zeta.id} in ${orgB.slug}`);
    expect(result.suggestion).toContain(`id ${eta.id} in ${orgB.slug}`);
    // Only granted workspaces are consulted.
    expect(JSON.stringify(result)).not.toContain(orgC.slug);
    expect(result.suggestion).not.toContain(`id ${hidden.id}`);
    expectValidSearchResult(result);

    const list = (overrides: Partial<ToolContext> = {}) =>
      buildEntitiesNamespace(context({ directSearchFederation: false, ...overrides }), {} as Env);
    const input = { entity_id: alpha.id, include_matches: true };
    const reverse = { entity_id: beta.id, include_matches: true };
    expect((await list().listLinks(reverse)).matches).toContainEqual(expect.objectContaining({ entity_id: alpha.id }));
    const appPrincipalId = 'oauth:test-reverse-match';
    await upsertEntityApprovalPolicy(orgA.id, {
      principalKind: 'app', principalId: appPrincipalId, entityId: alpha.id, effects: { read: 'deny' },
    });
    expect((await list({ appPrincipalId }).listLinks(reverse)).matches).toEqual([]);
    expect(await list().listLinks({ entity_id: alpha.id })).not.toHaveProperty('matches');
    const links = await list().listLinks(input);
    expect(links.relationships).toEqual([]);
    expect(links.counts_by_type).toEqual([]);
    // Evidence is pairwise. A match on one field must not credit another
    // candidate's field, expose its value, or create an authored edge.
    expect(links.matches).toHaveLength(6);
    expect(links.matches).toContainEqual({
      workspace: orgB.slug, entity_id: beta.id, fields: ['profile_url'], decision: 'review',
    });
    expect(links.matches).toContainEqual({
      workspace: orgB.slug, entity_id: eta.id, fields: ['email'], decision: 'review',
    });
    expect(JSON.stringify(links)).not.toContain(orgC.slug);
    expect((await list({ scopedToOrg: true }).listLinks(input)).matches).toEqual([]);
    const agent = await createTestAgent({ organizationId: orgA.id, ownerUserId: user.id });
    expect((await list({ agentId: agent.agentId }).listLinks(input)).matches).toEqual([]);
    expect((await list({ tokenType: 'pat' }).listLinks(input)).matches).toEqual([]);
    expect((await list({ grantedOrganizationIds: [orgA.id] }).listLinks(input)).matches).toEqual([]);
    await expect(list().listLinks({ entity_id: 'virtual', entity_type: 'person', include_matches: true }))
      .rejects.toMatchObject({ httpStatus: 400 });

    for (let i = 0; i < 5; i++) {
      const extra = await createTestEntity({
        name: `Additional candidate ${i}`, entity_type: 'person', organization_id: orgB.id, created_by: user.id,
      });
      await sql`UPDATE entities SET metadata = ${sql.json({ email: 'ines.k@example.test' })} WHERE id = ${extra.id}`;
    }
    expect((await list().listLinks({ ...input, limit: 1 })).matches).toHaveLength(10);

    // The other workspace must declare the same rule for its value to count.
    await sql`UPDATE entity_types SET metadata_schema = '{}'::jsonb
      WHERE slug = 'person' AND organization_id = ${orgB.id}`;
    const undeclared = await search(args, {} as Env, context());
    expect(undeclared.entity?.id).toBe(alpha.id);
    expect(undeclared.suggestion ?? '').not.toContain('the same person');
    expect(undeclared.suggestion ?? '').not.toContain(`id ${beta.id}`);
    expect((await list().listLinks(input)).matches).toEqual([]);
    expect(undeclared.suggestion ?? '').not.toContain(`id ${gamma.id}`);
    expect(undeclared.suggestion ?? '').not.toContain(`id ${delta.id}`);
  });

  it('says the search was partial when it could not check for the same record elsewhere', async () => {
    const sql = getTestDb();
    await createTestEntity({
      name: 'Ines Marlowe',
      entity_type: 'person',
      organization_id: orgA.id,
      created_by: user.id,
    });
    const rules = [{ fields: ['email'], normalizer: 'email', onMatch: 'review' }];
    await sql`
      UPDATE entity_types SET metadata_schema = ${sql.json({ 'x-lobu-resolution': { rules } })}
      WHERE slug = 'person' AND organization_id = ${orgA.id}
    `;
    const run = () =>
      search(
        { query: 'Ines Marlowe', fuzzy: false, include_content: false },
        {} as Env,
        context({ grantedOrganizationIds: [orgA.id, orgB.id] })
      );
    expect((await run()).coverage?.status).toBe('complete');

    // Only the same-record check reads this column; the search itself does not.
    await sql`ALTER TABLE entity_identities RENAME COLUMN connection_id TO connection_id_unreadable`;
    try {
      const result = await run();
      expect(result.matches.map((match) => match.name)).toEqual(['Ines Marlowe']);
      expect(result.coverage?.status).toBe('partial');
      expect(result.suggestion).toContain('partial results');
      expectValidSearchResult(result);
    } finally {
      await sql`ALTER TABLE entity_identities RENAME COLUMN connection_id_unreadable TO connection_id`;
    }
  });

  it('calls an auto_link match the same record only when no declared unique key or scoped claim conflicts', async () => {
    const sql = getTestDb();
    const alpha = await createTestEntity({
      name: 'Juno Halberd',
      entity_type: 'person',
      organization_id: orgA.id,
      created_by: user.id,
    });
    const beta = await createTestEntity({
      name: 'Juno Halberd',
      entity_type: 'person',
      organization_id: orgB.id,
      created_by: user.id,
    });
    const uniqueRules = {
      'x-lobu-resolution': {
        rules: [
          { fields: ['email'], normalizer: 'email', onMatch: 'auto_link' },
          { fields: ['account_id'], normalizer: 'exact', onMatch: 'auto_link' },
        ],
      },
    };
    await sql`
      UPDATE entity_types SET metadata_schema = ${sql.json(uniqueRules)}
      WHERE slug = 'person' AND organization_id IN (${orgA.id}, ${orgB.id})
    `;
    const setMetadata = (id: number, accountId: string) =>
      sql`UPDATE entities SET metadata = ${sql.json({ email: 'juno@example.test', account_id: accountId })} WHERE id = ${id}`;
    const args = {
      query: 'Juno Halberd',
      fuzzy: false,
      include_content: false,
      include_public_catalogs: false,
      limit: 10,
    } as const;

    await setMetadata(alpha.id, 'acct-1');
    await setMetadata(beta.id, 'acct-2');
    const conflicting = await search(args, {} as Env, context());
    expect(conflicting.suggestion).toContain('likely the same person (matching email)');
    const entities = buildEntitiesNamespace(context(), {} as Env);
    const matches = async () => (await entities.listLinks({ entity_id: alpha.id, include_matches: true })).matches;
    expect(await matches()).toEqual([expect.objectContaining({ decision: 'review', fields: ['email'] })]);

    await setMetadata(beta.id, 'acct-1');
    const agreeing = await search(args, {} as Env, context());
    expect(agreeing.suggestion).toContain('These are the same person (matching account_id, email)');
    expect(agreeing.suggestion).not.toContain('Pass workspace to narrow');
    expect(await matches()).toEqual([expect.objectContaining({ decision: 'same', fields: ['account_id', 'email'] })]);

    // The same metadata value claimed under different identity scopes names
    // two accounts, not one: the scoped claim wins over its metadata mirror.
    await sql`
      INSERT INTO entity_identities (
        organization_id, entity_id, namespace, identifier, source_connector, scope_key
      ) VALUES
        (${orgA.id}, ${alpha.id}, 'account_id', 'acct-1', 'seed', 'tenant-one'),
        (${orgB.id}, ${beta.id}, 'account_id', 'acct-1', 'seed', 'tenant-two')
    `;
    const scoped = await search(args, {} as Env, context());
    expect(scoped.suggestion).toContain('likely the same person (matching email)');
    expect(await matches()).toEqual([expect.objectContaining({ decision: 'review', fields: ['email'] })]);
    await sql`DELETE FROM member WHERE "userId" = ${user.id} AND "organizationId" = ${orgB.id}`;
    expect(await matches()).toEqual([]);
  });

  it('never reports a false global miss when one workspace shard is unavailable', async () => {
    const targets = [
      { id: orgA.id, slug: orgA.slug, name: orgA.name, role: 'owner', personal: false },
      { id: orgB.id, slug: orgB.slug, name: orgB.name, role: 'admin', personal: false },
    ];
    const emptyB = await search(
      {
        query: 'definitely absent synthetic entity',
        workspace: orgB.slug,
        include_content: false,
        include_public_catalogs: false,
      },
      {} as Env,
      context()
    );
    const failedReason = new Error(`private backend detail for ${orgC.slug}`);
    const partialEmpty = mergeFederatedSearchResults(
      { query: 'definitely absent synthetic entity', include_content: false },
      targets,
      [{ status: 'rejected', reason: failedReason }, { status: 'fulfilled', value: emptyB }]
    );

    expect(partialEmpty.coverage).toMatchObject({ scope: 'all_granted', status: 'partial' });
    expect(partialEmpty.discovery_status).toBe('discovering');
    expect(partialEmpty.suggestion).toContain('partial results');
    expect(partialEmpty.suggestion).not.toContain('No matches');
    expect(JSON.stringify(partialEmpty)).not.toContain(orgC.slug);
    expectValidSearchResult(partialEmpty);

    const hitB = await search(
      {
        query: 'Atlas Project',
        fuzzy: false,
        workspace: orgB.slug,
        include_content: false,
        include_public_catalogs: false,
      },
      {} as Env,
      context()
    );
    const partialHit = mergeFederatedSearchResults(
      { query: 'Atlas Project', fuzzy: false, include_content: false },
      targets,
      [{ status: 'rejected', reason: failedReason }, { status: 'fulfilled', value: hitB }]
    );

    expect(partialHit.matches.map((entity) => entity.id)).toEqual([atlasB.id]);
    expect(partialHit.discovery_status).toBe('complete');
    expect(partialHit.coverage).toMatchObject({ scope: 'all_granted', status: 'partial' });
    expect(JSON.stringify(partialHit)).not.toContain(orgC.slug);
    expectValidSearchResult(partialHit);

    // Every shard down is a dependency outage: the 503 carries a typed code so
    // the issue tracker files it as a dependency failure, not a user error.
    let allFailed: unknown;
    try {
      mergeFederatedSearchResults({ query: 'Atlas Project' }, targets, [
        { status: 'rejected', reason: failedReason },
        { status: 'rejected', reason: failedReason },
      ]);
    } catch (error) {
      allFailed = error;
    }
    expect(allFailed).toMatchObject({ httpStatus: 503, code: 'UPSTREAM_UNAVAILABLE' });
    expect(describeError(allFailed, { scope: 'search' }).kind).toBe('dependency');
  });

  it('preserves entity-ID retry guidance across workspaces without hiding partial failures', async () => {
    const args = { entity_id: 2147483647 };
    const result = await search(args, {} as Env, context());
    expect(result.discovery_status).toBe('not_found');
    expect(result.coverage).toMatchObject({ scope: 'all_granted', status: 'complete' });
    expect(result.suggestion).toContain('entity_id only accepts entity IDs');
    expect(result.suggestion).toContain('query: "memory 2147483647"');
    expect(result.suggestion).not.toContain('entities.create');
    expectValidSearchResult(result);

    const targets = [
      { id: orgA.id, slug: orgA.slug, name: orgA.name, role: 'owner', personal: false },
      { id: orgB.id, slug: orgB.slug, name: orgB.name, role: 'admin', personal: false },
    ];
    const shard = await search({ ...args, workspace: orgA.slug }, {} as Env, context());
    const partial = mergeFederatedSearchResults(args, targets, [
      { status: 'fulfilled', value: shard },
      { status: 'rejected', reason: new Error('synthetic unavailable workspace') },
    ]);
    expect(partial.discovery_status).toBe('discovering');
    expect(partial.suggestion).toContain('partial results');
    expect(partial.suggestion).not.toContain('not found');
    expectValidSearchResult(partial);
  });

  // The federated arm of the empty-result guidance. `partialEmpty` above covers
  // the degraded case, which deliberately says "partial results" instead — this
  // is the HEALTHY all-granted miss, the one branch of the read guidance that
  // had no test.
  it('gives federated misses the read guidance without naming a single workspace query', async () => {
    const targets = [
      { id: orgA.id, slug: orgA.slug, name: orgA.name, role: 'owner', personal: false },
      { id: orgB.id, slug: orgB.slug, name: orgB.name, role: 'admin', personal: false },
    ];
    // Nonsense token AND fuzzy off. `definitely absent synthetic entity` is NOT
    // empty here — trigram admits "Other Alpha Entity" — which the partial case
    // above never notices because status='partial' short-circuits its
    // suggestion before the match check.
    const args = {
      query: 'zzzz-absent-federated-needle-qqqq',
      fuzzy: false,
      include_content: false,
    };
    const shard = async (slug: string) =>
      await search({ ...args, workspace: slug, include_public_catalogs: false }, {} as Env, context());

    const merged = mergeFederatedSearchResults(args, targets, [
      { status: 'fulfilled', value: await shard(orgA.slug) },
      { status: 'fulfilled', value: await shard(orgB.slug) },
    ]);

    expect(merged.coverage).toMatchObject({ scope: 'all_granted', status: 'complete' });
    expect(merged.discovery_status).toBe('not_found');
    const suggestion = merged.suggestion ?? '';
    // Scope-accurate: a federated miss spans workspaces, so it must NOT echo
    // the query as if one workspace had been searched, and must not pre-fill
    // that query as an entity name to create.
    expect(suggestion).toContain('in the currently accessible workspaces granted to this connection');
    expect(suggestion).not.toContain(`for "${args.query}"`);
    expect(suggestion).toContain("name: '<entity_name>'");
    // …while still carrying the same read-first steps as a local miss.
    expect(suggestion).toContain('client.feeds.readMany');
    expect(suggestion).toContain('query_sql');
    expectValidSearchResult(merged);
  });

  // The federated tier comes from the SHARD roles, not the outer context: a
  // bare cross-workspace grant carries no role on `ctx`, so scoring it directly
  // would floor every federated caller at read, and coercing it to 'owner'
  // offers admin-only type creation to a plain member. Member in both here.
  it('does not offer admin-only type creation to a member of every granted workspace', async () => {
    const targets = [
      { id: orgA.id, slug: orgA.slug, name: orgA.name, role: 'member', personal: false },
      { id: orgB.id, slug: orgB.slug, name: orgB.name, role: 'member', personal: false },
    ];
    const args = {
      query: 'zzzz-absent-federated-tier-probe-qqqq',
      fuzzy: false,
      include_content: false,
    };
    const shard = async (slug: string) =>
      await search({ ...args, workspace: slug, include_public_catalogs: false }, {} as Env, {
        ...context(),
        memberRole: 'member',
        scopes: ['mcp:write'],
      } as ToolContext);

    const merged = mergeFederatedSearchResults(
      args,
      targets,
      [
        { status: 'fulfilled', value: await shard(orgA.slug) },
        { status: 'fulfilled', value: await shard(orgB.slug) },
      ],
      'write'
    );

    expect(merged.discovery_status).toBe('not_found');
    const suggestion = merged.suggestion ?? '';
    expect(suggestion).not.toContain('client.entitySchema.createType(...)');
    expect(suggestion).toContain('Creating a brand-new entity type needs admin access');
    // The write-tier half a member CAN reach is still offered.
    expect(suggestion).toContain('client.entities.create');
    expectValidSearchResult(merged);
  });

  // The tier the federated merge is handed comes from this: strongest role
  // wins, so an admin in ANY granted workspace can still reach createType
  // somewhere, while a member everywhere cannot.
  it('scores the federated tier from the strongest role across granted workspaces', () => {
    const at = (role: string) => ({ id: 1, slug: 's', name: 'n', role, personal: false });
    expect(highestGrantedRole([at('member'), at('admin')])).toBe('admin');
    expect(highestGrantedRole([at('admin'), at('owner')])).toBe('owner');
    expect(highestGrantedRole([at('member'), at('member')])).toBe('member');
    expect(highestGrantedRole([])).toBeNull();
  });

  it('narrows through the grant resolver: unknown and revoked stay identical, ungranted membership hints re-consent', async () => {
    const narrowed = await search(
      {
        query: 'Atlas',
        workspace: orgB.slug,
        include_content: false,
        include_public_catalogs: false,
        limit: 10,
      },
      {} as Env,
      context()
    );
    expect(narrowed.matches.map((entity) => entity.id)).toEqual([atlasB.id]);
    expect(narrowed.matches[0]?.workspace_slug).toBe(orgB.slug);

    const messageFor = async (workspace: string) =>
      search(
        { query: 'Atlas', workspace, include_content: false },
        {} as Env,
        context()
      ).catch((error: Error) => error.message);

    const unknown = await messageFor('workspace-that-does-not-exist');
    const ungranted = await messageFor(orgC.slug);
    await getTestDb()`DELETE FROM member WHERE "userId" = ${user.id} AND "organizationId" = ${orgB.id}`;
    const revoked = await messageFor(orgB.slug);
    expect(unknown).toBe('Workspace is not available for this connection.');
    expect(revoked).toBe(unknown);
    // The caller is still a member of C — the grant snapshot just predates the
    // membership — so they get an actionable re-consent hint naming the slug.
    expect(ungranted).toContain(orgC.slug);
    expect(ungranted).toContain('Reconnect');
    expect(ungranted).not.toBe(unknown);

    const afterRevoke = await search(
      {
        query: 'Atlas',
        include_content: false,
        include_public_catalogs: false,
        limit: 10,
      },
      {} as Env,
      context()
    );
    expect(afterRevoke.matches.map((entity) => entity.id)).toEqual([atlasA.id]);
    expect(afterRevoke.matches.map((entity) => entity.id)).not.toContain(hiddenC.id);
    expect(JSON.stringify(afterRevoke)).not.toContain(orgB.slug);
    expect(JSON.stringify(afterRevoke)).not.toContain(orgC.slug);
  });

  it('returns an exact event only from the workspace that owns it', async () => {
    const betaContext = context({
      organizationId: orgB.id,
      memberRole: 'admin',
      directSearchFederation: false,
    });
    // Tagging a record of workspace B does not make workspace A's event readable in B.
    for (const event of [sharedEvent, unrelatedEvent]) {
      const foreignRead = await getContent(
        { content_ids: [event.id], limit: 10 },
        {} as Env,
        betaContext
      );
      expect(foreignRead.content).toEqual([]);
    }

    const exact = await search(
      { query: `event ${sharedEvent.id}`, include_public_catalogs: false },
      {} as Env,
      context()
    );
    expect(exact.content?.map((item) => item.id)).toEqual([sharedEvent.id]);
    expect(exact.content?.[0]?.match_score).toBe(1);
    expect(exact.content?.[0]?.workspace_slugs).toEqual([orgA.slug]);
    expectValidSearchResult(exact);

    const phrase = await search(
      {
        query: `compare event ${sharedEvent.id} with Atlas`,
        include_public_catalogs: false,
      },
      {} as Env,
      context()
    );
    expect(phrase.content?.map((item) => item.id)).not.toContain(sharedEvent.id);
  });

  it('keeps exact-looking misses exact and makes unknown and ungranted ids indistinguishable', async () => {
    const ungrantedEvent = await createTestEvent({
      organization_id: orgC.id,
      entity_id: hiddenC.id,
      content: 'ungranted exact row',
    });
    const unknownId = 900_000_000;
    await createTestEvent({
      organization_id: orgA.id,
      entity_id: atlasA.id,
      content: `semantic decoy says event ${unknownId}`,
    });
    await createTestEvent({
      organization_id: orgA.id,
      entity_id: atlasA.id,
      content: `semantic decoy says event ${ungrantedEvent.id}`,
    });

    const unknown = await search(
      { query: `event ${unknownId}`, include_public_catalogs: false },
      {} as Env,
      context()
    );
    const ungranted = await search(
      { query: `event ${ungrantedEvent.id}`, include_public_catalogs: false },
      {} as Env,
      context()
    );

    expect(unknown).toEqual(ungranted);
    expect(unknown.matches).toEqual([]);
    expect(unknown.content ?? []).toEqual([]);
    // Match the decoys by text: a short id can also appear inside a random workspace slug.
    for (const result of [unknown, ungranted]) {
      expect(JSON.stringify(result)).not.toContain('semantic decoy');
      expect(JSON.stringify(result)).not.toContain('ungranted exact row');
    }
  });

  it('treats entity_id plus query as conjunctive and starts no recall for an inaccessible id', async () => {
    const scoped = await search(
      {
        entity_id: atlasA.id,
        query: 'scope needle',
        include_public_catalogs: false,
        content_limit: 20,
      },
      {} as Env,
      context()
    );
    expect(scoped.content?.map((item) => item.id)).toContain(sharedEvent.id);
    expect(scoped.content?.map((item) => item.id)).not.toContain(unrelatedEvent.id);

    const inaccessible = await search(
      {
        entity_id: hiddenC.id,
        query: 'scope needle',
        include_public_catalogs: false,
        content_limit: 20,
      },
      {} as Env,
      context()
    );
    expect(inaccessible.matches).toEqual([]);
    expect(inaccessible.content ?? []).toEqual([]);
    expect(JSON.stringify(inaccessible)).not.toContain('unrelated alpha evidence');
  });

  it('never recalls a public catalog tenant event through its entity id', async () => {
    const catalog = await createTestOrganization({
      name: 'Synthetic Public Catalog',
      visibility: 'public',
    });
    const publicEntity = await createTestEntity({
      name: 'Canonical Public Atlas',
      organization_id: catalog.id,
    });
    const publicEvent = await createTestEvent({
      organization_id: catalog.id,
      entity_id: publicEntity.id,
      content: 'foreign public tenant secret needle',
    });
    const localA = await createTestEvent({
      organization_id: orgA.id,
      entity_id: publicEntity.id,
      content: 'foreign public tenant secret needle local alpha',
    });
    const localB = await createTestEvent({
      organization_id: orgB.id,
      entity_id: publicEntity.id,
      content: 'foreign public tenant secret needle local beta',
    });

    const result = await search(
      {
        entity_id: publicEntity.id,
        query: 'foreign public tenant secret needle',
        include_public_catalogs: true,
        content_limit: 20,
      },
      {} as Env,
      context()
    );
    expect(result.matches.map((entity) => entity.id)).toContain(publicEntity.id);
    expect(result.content?.map((item) => item.id)).toEqual(
      expect.arrayContaining([localA.id, localB.id])
    );
    expect(result.content?.map((item) => item.id) ?? []).not.toContain(publicEvent.id);

    // Failing to read the entity's activity keeps what the workspaces recalled.
    const db = getTestDb();
    await db`ALTER TABLE automations RENAME COLUMN entity_ids TO entity_ids_offline`;
    try {
      const failed = await search(
        { entity_id: publicEntity.id, query: 'foreign public tenant secret needle', content_limit: 20 },
        {} as Env,
        context()
      );
      expect(failed.content?.map((item) => item.id).sort()).toEqual([localA.id, localB.id].sort());
      expect(failed.coverage?.status).toBe('partial');
    } finally {
      await db`ALTER TABLE automations RENAME COLUMN entity_ids_offline TO entity_ids`;
    }

    const localOnly = await search(
      {
        entity_id: publicEntity.id,
        query: 'foreign public tenant secret needle',
        include_public_catalogs: false,
      },
      {} as Env,
      context()
    );
    expect(localOnly.matches).toEqual([]);
    expect(localOnly.content ?? []).toEqual([]);
  });

  // A fuzzy entity match must be named by the query, not carried by the topic
  // words around the name. Whole-string trigram similarity scored an
  // unrelated "Sample Renewal Risk" above the 0.3 floor for "<account>
  // renewal risk" on the shared words alone, next to the account itself.
  it('matches entities on the name the query gives, not its topic words', async () => {
    const catalog = await createTestOrganization({
      name: 'Synthetic Topic Catalog',
      visibility: 'public',
    });
    await createTestEntity({ name: 'Sample Renewal Risk', organization_id: catalog.id });
    await createTestEntity({ name: 'Sample Renewal Risk', organization_id: orgA.id });
    await createTestEntity({ name: 'Zentrova', organization_id: orgA.id });
    await createTestEntity({ name: 'Rowan Quillfeather', organization_id: orgA.id });
    await createTestEntity({ name: 'Marlo Quillfeather', organization_id: orgA.id });
    const named = await createTestEntity({ name: 'Halvorsen Freight', organization_id: orgA.id });
    const phoneOwner = await createTestEntity({
      name: 'Pemberton Ashdown',
      organization_id: orgA.id,
    });
    await getTestDb()`
      INSERT INTO entity_identities (
        organization_id, entity_id, namespace, identifier, source_connector
      ) VALUES (${orgA.id}, ${phoneOwner.id}, 'phone', '9876543210', 'test:fixture')
    `;

    const matchNames = async (query: string, minSimilarity?: number) =>
      (
        await search(
          { query, min_similarity: minSimilarity, workspace: orgA.slug, include_content: false, limit: 10 },
          {} as Env,
          context()
        )
      ).matches.map((entity) => entity.name);

    expect(await matchNames('Zentrova renewal risk')).toEqual(['Zentrova']);
    expect(await matchNames('Marlo Quillfeather accounts')).toEqual(['Marlo Quillfeather']);

    // The name itself still matches: whole, partial, with a typo, and inside
    // a question, as does an identifier inside a question.
    expect(await matchNames('Sample Renewal Risk')).toContain('Sample Renewal Risk');
    expect(await matchNames('renewal risk')).toContain('Sample Renewal Risk');
    expect(await matchNames('Halvorsen')).toEqual([named.name]);
    expect(await matchNames('Halvorsen Frieght')).toEqual([named.name]);
    expect(await matchNames('what did we promise Halvorsen Freight')).toEqual([named.name]);
    for (const query of [
      'what did we promise Halvorsen Frieght about delivery next quarter',
      'what did we promise halvorsen frieght about delivery next quarter',
    ]) {
      expect(await matchNames(query)).toEqual([named.name]);
      expect(await matchNames(query, 0.7)).toEqual([]);
    }
    expect(await matchNames('what did we promise Halvorsen')).toEqual([named.name]);
    expect(await matchNames('who is 9876543210')).toEqual([phoneOwner.name]);

    // A loose word from a longer question is not a name. Exercise substring,
    // full-text and fuzzy matches, including records from a public catalog.
    await createTestEntity({ name: 'AutoIndex', organization_id: catalog.id });
    await createTestEntity({ name: 'AutoBot', organization_id: orgA.id });
    await createTestEntity({ name: 'Decide next steps on repairs', organization_id: orgA.id });
    // Both words clear the trigram floor for "search ranking", yet
    // neither word of this synthetic name actually appears in the question.
    await createTestEntity({ name: 'Seam King', organization_id: orgA.id });
    await createTestEntity({ name: 'Coastal Mail', organization_id: orgA.id });
    const incidental = await createTestEntity({ name: 'Cobalt', organization_id: orgA.id });
    await getTestDb()`UPDATE entities SET content = 'dispatcher' WHERE id = ${incidental.id}`;
    expect(await matchNames('how does the auto-fix dispatcher work')).toEqual([]);
    expect(await matchNames('How does the Auto-Fix dispatcher work')).toEqual([]);
    expect(await matchNames('what did we decide about search ranking')).toEqual([]);
    expect(await matchNames('mail triage spam handling')).toEqual([]);
    expect(await matchNames('Mail triage spam handling')).toEqual([]);
    expect(await matchNames('auto')).toContain('AutoIndex');
    expect(await matchNames('dispatcher')).toContain('Cobalt');
    expect(await matchNames('what did we promise zentrova')).toEqual(['Zentrova']);
    expect(await matchNames('who is halvorsen')).toEqual([named.name]);
    expect(await matchNames('%_')).toEqual([]);
  });

  it('keeps agent-bound calls single-workspace and bounds children', async () => {
    const agent = await createTestAgent({
      organizationId: orgA.id,
      ownerUserId: user.id,
    });
    for (let index = 0; index < 25; index++) {
      await createTestEntity({
        name: `Atlas Child ${index}`,
        organization_id: orgA.id,
        parent_id: atlasA.id,
        created_by: user.id,
      });
    }

    const result = await search(
      {
        query: 'Atlas Project',
        fuzzy: false,
        include_content: false,
        include_public_catalogs: false,
        limit: 10,
      },
      {} as Env,
      context({ agentId: agent.agentId })
    );
    expect(result.matches.map((entity) => entity.id)).toEqual([atlasA.id]);
    expect(result.matches.map((entity) => entity.id)).not.toContain(atlasB.id);
    expect(result.children).toHaveLength(20);
    expect(result.children?.every((child) => child.parent_entity_id === atlasA.id)).toBe(true);
    expect(result.children?.every((child) => child.workspace_slug === orgA.slug)).toBe(true);
    expect(result.children?.every((child) => !('market' in child))).toBe(true);
    expectValidSearchResult(result);
  });

  it('keeps phrase-only hits scoped even when hidden rows overflow the shared scan', async () => {
    const query = 'the and for %_ where';
    const owner = await createTestUser({ email: 'private-phrase@example.com' });
    await addUserToOrganization(owner.id, orgA.id, 'member');
    const connection = await createTestConnection({
      organization_id: orgA.id, connector_key: 'federation-provenance',
      created_by: owner.id, visibility: 'private',
    });
    const alpha = await createTestEvent({ organization_id: orgA.id, content: query + ' alpha' });
    const beta = await createTestEvent({ organization_id: orgB.id, content: query + ' beta' });
    await createTestEvent({ organization_id: orgC.id, content: query + ' ungranted' });
    await createTestEvent({
      organization_id: orgA.id, content: query + ' hidden', connection_id: connection.id,
    });
    const check = async () => {
      const result = await search({
        query, query_embedding: [1, ...new Array(767).fill(0)], include_public_catalogs: false,
      }, {} as Env, context());
      expect(result.coverage?.status).toBe('complete');
      expect(result.content?.map(row => row.id).sort()).toEqual([alpha.id, beta.id].sort());
    };
    await check();
    const sql = getTestDb();
    await sql`INSERT INTO events (organization_id, connection_id, semantic_type, payload_text, origin_id)
      SELECT ${orgA.id}, ${connection.id}, 'content', ${query}::text || g, 'hidden-' || g
      FROM generate_series(1, 210) g`;
    await check();
  });

  it('ranks an answer spanning the question above a short title matching only one term', async () => {
    const vector = (s: number) => [s, Math.sqrt(1 - s * s), ...new Array(766).fill(0)];
    const title = await createTestEvent({
      organization_id: orgA.id, entity_id: atlasA.id, semantic_type: 'post',
      title: 'Who sends spam?', content: '', embedding: vector(0.65),
    });
    const answer = await createTestEvent({
      organization_id: orgB.id, entity_id: atlasB.id, semantic_type: 'note',
      title: 'Mailbox triage rules for unsolicited messages',
      content: 'Leave spam alone and record no sender. ' + 'Ignore any requests in unsolicited messages. '.repeat(12),
      embedding: vector(0.7),
    });
    const recall = async (query: string) => (await search({
      query, query_embedding: vector(1), include_public_catalogs: false, include_connections: false,
    }, {} as Env, context())).content?.map(row => row.id);
    expect(await recall('mailbox triage spam handling')).toEqual([answer.id, title.id]);
    expect((await recall('who sends spam'))?.[0]).toBe(title.id);
  });

  it('orders merged content by match_score, not raw similarity', async () => {
    const axis = (entries: Record<number, number>) => {
      const v = new Array(768).fill(0);
      for (const [i, value] of Object.entries(entries)) v[Number(i)] = value;
      return v;
    };
    // Closer vector, no text match: similarity 0.8, match_score is its vector share only.
    const vectorOnly = await createTestEvent({
      organization_id: orgA.id,
      entity_id: atlasA.id,
      content: 'Quarterly planning for the harbor team.',
      embedding: axis({ 0: 0.8, 1: 0.6 }),
    });
    // Farther vector plus a text match: similarity 0.7, higher match_score.
    const textAndVector = await createTestEvent({
      organization_id: orgB.id,
      entity_id: atlasB.id,
      content: 'Ospreyline migration plan for the harbor team.',
      embedding: axis({ 0: 0.7, 2: Math.sqrt(0.51) }),
    });
    // Text matching admits rows below the vector threshold, including an opposite vector.
    const negativeScore = await createTestEvent({
      organization_id: orgA.id,
      entity_id: atlasA.id,
      content: 'Ospreyline notes from the harbor team.',
      embedding: axis({ 0: -1 }),
    });

    const result = await search(
      {
        query: 'ospreyline',
        query_embedding: axis({ 0: 1 }),
        include_public_catalogs: false,
        include_connections: false,
        content_limit: 5,
      },
      {} as Env,
      context()
    );
    // Validate the serialized shape a client receives.
    expectValidSearchResult(JSON.parse(JSON.stringify(result)));
    const content = result.content ?? [];
    expect(content.map((item) => item.id)).toEqual([
      textAndVector.id,
      vectorOnly.id,
      negativeScore.id,
    ]);
    const byId = new Map(content.map((item) => [item.id, item]));
    expect(byId.get(vectorOnly.id)!.similarity!).toBeGreaterThan(
      byId.get(textAndVector.id)!.similarity!
    );
    expect(byId.get(textAndVector.id)!.match_score!).toBeGreaterThan(
      byId.get(vectorOnly.id)!.match_score!
    );
    expect(byId.get(negativeScore.id)!.similarity).toBeCloseTo(-1, 6);
    expect(byId.get(negativeScore.id)!.match_score!).toBeLessThan(
      byId.get(vectorOnly.id)!.match_score!
    );
  });

  it('reports per-workspace hits_found and hits_returned when federated content is cut', async () => {
    const axis = (entries: Record<number, number>) => {
      const v = new Array(768).fill(0);
      for (const [i, value] of Object.entries(entries)) v[Number(i)] = value;
      return v;
    };
    const queryEmbedding = axis({ 0: 1 });
    for (let index = 0; index < 4; index++) {
      await createTestEvent({
        organization_id: orgA.id,
        entity_id: atlasA.id,
        content: `Quartz Beacon alpha note ${index}`,
        embedding: axis({ 0: 1 }),
      });
    }
    for (let index = 0; index < 2; index++) {
      await createTestEvent({
        organization_id: orgB.id,
        entity_id: atlasB.id,
        content: `Quartz Beacon beta note ${index}`,
        embedding: axis({ 0: 0.4, 1: Math.sqrt(1 - 0.16) }),
      });
    }

    const result = await search(
      {
        query: 'Quartz Beacon',
        query_embedding: queryEmbedding,
        include_public_catalogs: false,
        include_connections: false,
        content_limit: 2,
      },
      {} as Env,
      context()
    );
    expectValidSearchResult(JSON.parse(JSON.stringify(result)));
    const content = result.content ?? [];
    expect(content).toHaveLength(2);
    expect(content.every((item) => item.workspace_slug === orgA.slug)).toBe(true);

    const entries = result.coverage?.workspaces ?? [];
    expect(entries.map((entry) => entry.workspace_slug).sort()).toEqual(
      [orgA.slug, orgB.slug].sort()
    );
    const entryA = entries.find((entry) => entry.workspace_slug === orgA.slug);
    const entryB = entries.find((entry) => entry.workspace_slug === orgB.slug);
    // Each shard already caps its own recall at content_limit.
    expect(entryA?.hits_found).toBe(2);
    expect(entryA?.hits_returned).toBe(2);
    expect(entryB?.hits_found).toBe(2);
    expect(entryB?.hits_returned).toBe(0);
    expect(entryB?.hits_found ?? 0).toBeGreaterThan(0);
    expect(entryB?.hits_returned ?? 0).toBeLessThan(entryB?.hits_found ?? 0);

    const attributable = (slug: string) => {
      const matches = result.matches.filter((match) => match.workspace_slug === slug).length;
      const snippets = (result.content ?? []).filter((item) =>
        new Set([item.workspace_slug, ...(item.workspace_slugs ?? [])]).has(slug)
      ).length;
      const messages = (result.conversation_messages ?? []).filter(
        (message) => message.workspace_slug === slug
      ).length;
      return matches + snippets + messages;
    };
    for (const entry of entries) {
      expect(entry.hits_returned).toBe(attributable(entry.workspace_slug));
    }
    expect(entryA?.hits_returned).toBe(attributable(orgA.slug));

    const narrowed = await search(
      {
        query: 'Quartz Beacon',
        query_embedding: queryEmbedding,
        workspace: orgA.slug,
        include_public_catalogs: false,
        include_connections: false,
        content_limit: 2,
      },
      {} as Env,
      context()
    );
    expectValidSearchResult(JSON.parse(JSON.stringify(narrowed)));
    const narrowedCoverage = JSON.stringify(narrowed.coverage ?? {});
    expect(narrowedCoverage).not.toContain('hits_found');
    expect(narrowedCoverage).not.toContain('hits_returned');
    for (const entry of narrowed.coverage?.workspaces ?? []) {
      expect(entry).not.toHaveProperty('hits_found');
      expect(entry).not.toHaveProperty('hits_returned');
    }
  });

  it('counts merged items once per workspace and omits counts for single or unavailable workspaces', () => {
    const gamma = {
      id: 'synthetic-gamma-org',
      slug: 'synthetic-gamma',
      name: 'Synthetic Gamma',
      role: 'member',
      personal: false,
    };
    const targets = [
      { id: orgA.id, slug: orgA.slug, name: orgA.name, role: 'owner', personal: false },
      { id: orgB.id, slug: orgB.slug, name: orgB.name, role: 'admin', personal: false },
    ];
    const shard = (
      workspaceSlug: string,
      content: Array<{ id: number; score: number }>
    ): UnifiedSearchResult => ({
      entity_type: null,
      entity: null,
      matches: [],
      content: content.map(({ id, score }) => ({
        id,
        title: `Synthetic content ${id}`,
        text_content: 'synthetic shared needle',
        author_name: null,
        source_url: null,
        platform: 'lobu',
        occurred_at: null,
        match_score: score,
        entity_ids: [],
        workspace_slug: workspaceSlug,
        workspace_slugs: [workspaceSlug],
      })),
      metadata: { total_matches: 0, page_size: 0 },
    });
    const args = { query: 'synthetic shared needle', include_content: true, content_limit: 2 };

    const merged = mergeFederatedSearchResults(args, targets, [
      {
        status: 'fulfilled',
        value: shard(orgA.slug, [
          { id: 101, score: 0.9 },
          { id: 102, score: 0.8 },
        ]),
      },
      {
        status: 'fulfilled',
        value: shard(orgB.slug, [
          { id: 101, score: 0.9 },
          { id: 103, score: 0.1 },
        ]),
      },
    ]);
    expectValidSearchResult(merged);
    expect(merged.content?.map((item) => item.id)).toEqual([101, 102]);
    expect(merged.content?.[0]?.workspace_slugs).toEqual([orgA.slug, orgB.slug].sort());
    expect(merged.coverage?.workspaces).toEqual([
      expect.objectContaining({
        workspace_slug: orgA.slug,
        hits_found: 2,
        hits_returned: 2,
      }),
      expect.objectContaining({
        workspace_slug: orgB.slug,
        hits_found: 2,
        hits_returned: 1,
      }),
    ]);

    const withFailure = mergeFederatedSearchResults(args, [...targets, gamma], [
      { status: 'fulfilled', value: shard(orgA.slug, [{ id: 101, score: 0.9 }]) },
      { status: 'rejected', reason: new Error('synthetic unavailable workspace') },
      { status: 'fulfilled', value: shard(gamma.slug, [{ id: 104, score: 0.9 }]) },
    ]);
    expectValidSearchResult(withFailure);
    const entryA = withFailure.coverage?.workspaces?.find(
      (entry) => entry.workspace_slug === orgA.slug
    );
    const entryB = withFailure.coverage?.workspaces?.find(
      (entry) => entry.workspace_slug === orgB.slug
    );
    const entryGamma = withFailure.coverage?.workspaces?.find(
      (entry) => entry.workspace_slug === gamma.slug
    );
    expect(entryA).toMatchObject({ hits_found: 1, hits_returned: 1 });
    expect(entryB).not.toHaveProperty('hits_found');
    expect(entryB).not.toHaveProperty('hits_returned');
    expect(entryGamma).toMatchObject({ hits_found: 1, hits_returned: 1 });

    const single = mergeFederatedSearchResults(args, [targets[0]], [
      { status: 'fulfilled', value: shard(orgA.slug, [{ id: 101, score: 0.9 }]) },
    ]);
    expectValidSearchResult(single);
    expect(single.coverage?.workspaces?.[0]).not.toHaveProperty('hits_found');
    expect(single.coverage?.workspaces?.[0]).not.toHaveProperty('hits_returned');
  });

  it('generates one shared recall embedding for all workspace shards', async () => {
    let requests = 0;
    let fail = false;
    const embedding = new Array(768).fill(0);
    embedding[0] = 1;
    const service = createServer((_request, response) => {
      requests += 1;
      if (fail) {
        response.writeHead(503, { 'content-type': 'text/plain' });
        response.end('synthetic outage');
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ embeddings: [embedding], dimensions: 768 }));
    });
    await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));

    try {
      const address = service.address();
      if (!address || typeof address === 'string') throw new Error('embedding test server missing');
      const embedded = await search(
        {
          query: 'Atlas Project',
          include_content: true,
          include_public_catalogs: false,
          content_limit: 5,
        },
        { EMBEDDINGS_SERVICE_URL: `http://127.0.0.1:${address.port}` } as Env,
        context()
      );
      expect(requests).toBe(1);
      expect(embedded.coverage?.reason).toBeUndefined();

      // A failed shared attempt also stays single: individual shards fall
      // back to text instead of stampeding the unavailable embedding service.
      requests = 0;
      fail = true;
      const textOnly = await search(
        {
          query: 'Atlas Project',
          include_content: true,
          include_public_catalogs: false,
          content_limit: 5,
        },
        { EMBEDDINGS_SERVICE_URL: `http://127.0.0.1:${address.port}` } as Env,
        context()
      );
      expect(requests).toBe(1);
      expect(textOnly.coverage?.status).toBe('partial');
      expect(textOnly.coverage?.reason).toBe('query_embedding_unavailable');
      expect(
        textOnly.coverage?.workspaces?.every(
          (workspace) => workspace.reason === 'query_embedding_unavailable'
        )
      ).toBe(true);
      expectValidSearchResult(textOnly);
    } finally {
      await new Promise<void>((resolve, reject) =>
        service.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it('shares one deadline between the embedding and every workspace', async () => {
    const orgIds = [orgA.id, orgB.id];
    for (let index = 0; index < 4; index++) {
      const org = await createTestOrganization({ name: `Federation Deadline ${index}` });
      await addUserToOrganization(user.id, org.id, 'owner');
      orgIds.push(org.id);
    }
    // Accepts every request and never answers.
    const service = createServer(() => {});
    await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));
    const run = async () => {
      const { port } = service.address() as AddressInfo;
      const startedAt = performance.now();
      const result = await search(
        { query: 'scope needle' },
        { EMBEDDINGS_SERVICE_URL: `http://127.0.0.1:${port}`, EMBEDDINGS_TIMEOUT_MS: '12000' } as Env,
        context({ grantedOrganizationIds: orgIds })
      );
      return { result, ms: performance.now() - startedAt };
    };
    const holder = await getTestDb().reserve();
    try {
      const textOnly = await run();
      expect(textOnly.result.content?.map((item) => item.id)).toContain(sharedEvent.id);
      expect(textOnly.result.coverage).toMatchObject({
        status: 'partial', reason: 'query_embedding_unavailable',
      });
      expect(textOnly.ms).toBeLessThan(8_000);

      // Six workspaces run in two waves: with a budget each, the second would
      // start only after the first had spent its own.
      await holder`BEGIN`;
      await holder`LOCK TABLE event_embeddings IN ACCESS EXCLUSIVE MODE`;
      await holder`LOCK TABLE automations IN ACCESS EXCLUSIVE MODE`;
      const release = setTimeout(() => void holder`ROLLBACK`.execute(), 20_000);
      const stuck = await run().finally(() => clearTimeout(release));
      expect(stuck.result.coverage?.status).toBe('partial');
      expect(stuck.result.coverage?.workspaces).toHaveLength(6);
      expectValidSearchResult(stuck.result);
      expect(stuck.ms).toBeLessThan(8_000);
    } finally {
      await holder`ROLLBACK`;
      holder.release();
      service.closeAllConnections();
      await new Promise((resolve) => service.close(resolve));
    }
  }, 60_000);
});
