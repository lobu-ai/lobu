/**
 * Integration test: an exact-identifier query must rank the identifier's
 * owner first.
 *
 * QA repro (SEARCH_REPROS ISSUE 17.1, app.lobu.ai v1.6.0 @ b293f4d): query
 * "instinct-agent-test2@mail.instinct.com" (the exact email of member
 * "Instinct Test Two") returned member "Instinct Agent" at 0.5 above the
 * email's actual owner at 0.38 - fuzzy name trigrams beat the exact email
 * because entity search never consulted entity_identities at all.
 *
 * Fix: queryEntities gains an exact-identifier arm - a caller-org
 * entity_identities row whose identifier equals the query (case-insensitive)
 * matches at score 1.0 in the fuzzy, blended and non-fuzzy branches.
 */

import type postgres from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';
import { getDb } from '../../../db/client';
import type { ToolContext } from '../../../tools/registry';
import { search } from '../../../tools/search';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestEntity,
  createTestOrganization,
  createTestUser,
  seedSystemEntityTypes,
} from '../../setup/test-fixtures';

const EMAIL = 'instinct-agent-test2@mail.instinct.com';

function ctxFor(orgId: string, userId: string): ToolContext {
  return {
    organizationId: orgId,
    userId,
    memberRole: 'owner',
    isAuthenticated: true,
    tokenType: 'oauth',
    scopedToOrg: false,
    allowCrossOrg: true,
    scopes: ['mcp:read'],
  };
}

describe('search_memory > exact-identifier entity match', () => {
  let orgId: string;
  let userId: string;

  beforeAll(async () => {
    await cleanupTestDatabase();
    await initWorkspaceProvider();
    await seedSystemEntityTypes();

    const org = await createTestOrganization({ name: 'Identifier Match Org' });
    orgId = org.id;
    const user = await createTestUser({ email: 'id-owner@example.com' });
    userId = user.id;
    await addUserToOrganization(user.id, org.id, 'owner');

    // The decoy: its NAME trigram-matches the email query.
    await createTestEntity({ name: 'Instinct Agent', organization_id: orgId });

    // The right answer: name shares little with the email; the email lives
    // only in entity_identities, exactly as a connector-claimed member email.
    const rightMember = await createTestEntity({
      name: 'Instinct Test Two',
      organization_id: orgId,
    });
    const sql = getTestDb();
    await sql`
      INSERT INTO entity_identities (
        organization_id, entity_id, namespace, identifier, source_connector
      ) VALUES (
        ${orgId}, ${rightMember.id}, 'email', ${EMAIL}, 'test:fixture'
      )
    `;
  });

  it('ranks the identifier owner first at full score', async () => {
    const result = await search(
      { query: EMAIL, include_content: false },
      {} as Parameters<typeof search>[1],
      ctxFor(orgId, userId)
    );

    expect(result.matches.length).toBeGreaterThan(0);
    expect(result.matches[0].name).toBe('Instinct Test Two');
    expect(result.matches[0].match_score).toBe(1.0);
  });

  it('matches identifiers case-insensitively', async () => {
    const result = await search(
      { query: EMAIL.toUpperCase(), include_content: false },
      {} as Parameters<typeof search>[1],
      ctxFor(orgId, userId)
    );
    expect(result.matches[0]?.name).toBe('Instinct Test Two');
  });

  it('non-fuzzy mode still matches exact identifiers', async () => {
    const result = await search(
      { query: EMAIL, fuzzy: false, include_content: false },
      {} as Parameters<typeof search>[1],
      ctxFor(orgId, userId)
    );
    expect(result.matches.map((m) => m.name)).toContain('Instinct Test Two');
  });

  it('non-fuzzy mode never falls back to partial query variants', async () => {
    // "Instinct Agent" is a word-pair variant of this query; only fuzzy search may recover it.
    const query = 'Instinct Agent Nonexistent';
    const exact = await search(
      { query, fuzzy: false, include_content: false },
      {} as Parameters<typeof search>[1],
      ctxFor(orgId, userId)
    );
    expect(exact.matches).toEqual([]);

    const fuzzy = await search(
      { query, include_content: false },
      {} as Parameters<typeof search>[1],
      ctxFor(orgId, userId)
    );
    expect(fuzzy.matches.map((m) => m.name)).toContain('Instinct Agent');
  });

  it('keeps the first matching page even when a later variant scores higher', async () => {
    const first = await createTestEntity({ name: 'Juniper Vale North', organization_id: orgId });
    const second = await createTestEntity({ name: 'Juniper Vale East', organization_id: orgId });
    await createTestEntity({ name: 'Riverton', organization_id: orgId });
    const lookup = (query: string) => search(
      { query, min_similarity: 1, include_content: false, limit: 2 },
      {} as Parameters<typeof search>[1],
      ctxFor(orgId, userId)
    );

    const direct = await lookup('Juniper Vale');
    expect(new Set(direct.matches.map(m => m.id))).toEqual(new Set([first.id, second.id]));
    // Marigold and Bellflower miss. Juniper Vale wins before the exact Riverton match.
    const recovered = await lookup('Who introduced Marigold and Bellflower to Juniper Vale near Riverton?');
    expect(recovered.matches).toEqual(direct.matches);
  });

  it('finds an entity with a non-ASCII name mentioned in a question', async () => {
    for (const [index, [name, question]] of [
      ['Çağrı Yılmaz', 'Who introduced us to Çağrı Yılmaz last week?'],
      ['ШКОЛА РАССВЕТ', 'When did we last meet ШКОЛА РАССВЕТ about the lease?'],
      ['союз', 'Who knows СОЮЗ?'],
      ['Işık Çınar', 'IŞIK ÇINAR'],
      ['Ödeme', 'o\u0308deme'],
    ].entries()) {
      const entity = await createTestEntity({
        name,
        slug: `non-ascii-${index}`,
        organization_id: orgId,
      });
      const result = await search(
        { query: question, min_similarity: 1, include_content: false },
        {} as Parameters<typeof search>[1],
        ctxFor(orgId, userId)
      );
      expect.soft(result.matches.map((m) => m.id), question).toEqual([entity.id]);
    }
  });

  it('finds a name stored with its accents as separate characters', async () => {
    const name = 'Gülşen Öztürk'.normalize('NFD');
    const entity = await createTestEntity({ name, slug: 'decomposed', organization_id: orgId });
    for (const args of [
      { query: name, fuzzy: false },
      { query: 'GÜLŞEN ÖZTÜRK', fuzzy: false },
      { query: 'Gülşen Öztürk', min_similarity: 1 },
      { query: 'Öztürk', min_similarity: 1 },
      { query: 'Who introduced us to Gülşen Öztürk last week?', min_similarity: 1 },
      { query: `Who introduced us to ${name} last week?`, min_similarity: 1 },
      // A typo, in the form the name is stored in.
      { query: 'Gülşem Öztürk'.normalize('NFD'), min_similarity: 0.6 },
    ]) {
      const result = await search(
        { ...args, include_content: false },
        {} as Parameters<typeof search>[1],
        ctxFor(orgId, userId)
      );
      expect.soft(result.matches.map((m) => m.id), JSON.stringify(args)).toEqual([entity.id]);
    }
  });

  it('finds a name and an identifier that mix composed and separate accents, as typed', async () => {
    const name = 'Café Andre\u0301';
    const entity = await createTestEntity({ name, slug: 'mixed-accents', organization_id: orgId });
    const email = 'jose\u0301.café@example.com';
    await getDb()`
      INSERT INTO entity_identities (organization_id, entity_id, namespace, identifier)
      VALUES (${orgId}, ${entity.id}, 'email', ${email})`;
    for (const args of [
      { query: name, fuzzy: false },
      { query: name, min_similarity: 1 },
      { query: `Who introduced us to ${name} last week?`, min_similarity: 1 },
      { query: email, fuzzy: false },
    ]) {
      const result = await search(
        { ...args, include_content: false },
        {} as Parameters<typeof search>[1],
        ctxFor(orgId, userId)
      );
      expect.soft(result.matches.map((m) => m.id), JSON.stringify(args)).toEqual([entity.id]);
    }
  });

  it('bounds database round trips on a miss regardless of the number of fuzzy variants', async () => {
    const sql = getDb() as unknown as postgres.Sql;
    const countStatements = async (query: string) => {
      const debug = sql.options.debug;
      let count = 0;
      sql.options.debug = () => { count++; };
      try {
        const result = await search(
          { query, include_content: false, include_public_catalogs: false },
          {} as Parameters<typeof search>[1],
          ctxFor(orgId, userId)
        );
        expect(result.matches).toEqual([]);
        return count;
      } finally {
        sql.options.debug = debug;
      }
    };

    const single = await countStatements('quasar');
    const expanded = await countStatements('when did quasar nebula pulsar eclipse comet meteor align?');
    expect(single).toBeGreaterThan(0);
    expect(expanded).toBeLessThanOrEqual(single);
  });
});
