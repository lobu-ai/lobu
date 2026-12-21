/**
 * Content ranking keeps text rank in [0, 1] before blending it with cosine similarity.
 *
 * combined_score weights text 0.7 and similarity 0.3. Text rank adds up the
 * query words a row holds, each weighed by how few rows hold it, on a fixed
 * scale below 1. A term repeated through a long body must not outscore a
 * strong semantic match, a row with no embedding must not outrank an embedded
 * row with the same text match, and a question's everyday words must not
 * outweigh the one name it asks about. Both the exact and the recall candidate
 * paths share the scoring expression.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { formatToolResult } from '../../../formatting/markdown-formatter';
import type { ToolContext } from '../../../tools/registry';
import { search } from '../../../tools/search';
import { searchContentByText } from '../../../utils/content-search';
import { CANDIDATE_VECTOR_LIMIT } from '../../../utils/content-search/fts';
import { insertEvent } from '../../../utils/insert-event';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestConnection,
  createTestConnectorDefinition,
  createTestEntity,
  createTestOrganization,
  createTestUser,
  seedSystemEntityTypes,
} from '../../setup/test-fixtures';

const EMBEDDING_DIM = 768;
const MODEL = 'Xenova/bge-base-en-v1.5';

function vec(entries: Record<number, number>): number[] {
  const v = new Array(EMBEDDING_DIM).fill(0);
  for (const [i, value] of Object.entries(entries)) v[Number(i)] = value;
  return v;
}

describe('content search ranking scale', () => {
  let orgId: string;
  let entityId: number;
  let connectionId: number;
  let ctx: ToolContext;
  let originalModel: string | undefined;
  const ids: Record<string, number> = {};

  async function seed(
    key: string, title: string, content: string, embedding?: number[], semanticType = 'content'
  ) {
    const inserted = await insertEvent(
      {
        entityIds: [entityId],
        organizationId: orgId,
        originId: `ranking-scale-${key}`,
        title,
        content,
        occurredAt: new Date('2026-01-01T00:00:00Z'),
        semanticType,
        originType: 'content',
        connectorKey: 'ranking-scale-connector',
        connectionId,
        ...(embedding && { embedding, embeddingModel: MODEL }),
      },
      { onConflictUpdate: true }
    );
    ids[key] = inserted.id;
  }

  beforeAll(async () => {
    originalModel = process.env.EMBEDDINGS_MODEL;
    process.env.EMBEDDINGS_MODEL = MODEL;

    await cleanupTestDatabase();
    await initWorkspaceProvider();
    await seedSystemEntityTypes();
    const org = await createTestOrganization({ name: 'Ranking Scale Org' });
    orgId = org.id;
    const user = await createTestUser({ email: 'ranking-scale@example.com' });
    await addUserToOrganization(user.id, org.id, 'owner');
    ctx = {
      organizationId: org.id,
      userId: user.id,
      memberRole: 'owner',
      tokenType: 'session',
    } as ToolContext;
    const entity = await createTestEntity({ name: 'Ranking Target', organization_id: org.id });
    entityId = entity.id;
    await createTestConnectorDefinition({
      key: 'ranking-scale-connector',
      name: 'Ranking Scale',
      organization_id: org.id,
    });
    const connection = await createTestConnection({
      organization_id: org.id,
      connector_key: 'ranking-scale-connector',
      entity_ids: [entity.id],
    });
    connectionId = connection.id;

    // Semantic match: same direction as the query vector, one mention of the term.
    await seed('semantic', 'Semantic note', 'Planning notes that mention zephyrine once.', vec({ 0: 1 }));
    // Keyword stuffing: unrelated vector, the term repeated through the body.
    await seed(
      'repeated',
      'Repeated keyword',
      Array.from({ length: 30 }, () => 'zephyrine filler').join(' '),
      vec({ 1: 1 })
    );
    // Same text and vector twice: once as a synced feed row, once as a saved fact.
    const twin = 'Rollout plan for the marlowick migration.';
    await seed('feedTwin', 'Marlowick plan', twin, vec({ 5: 1 }));
    await seed('savedTwin', 'Marlowick plan', twin, vec({ 5: 1 }), 'fact');
    // Equal text match, one embedded (similarity 0.5) and one without a vector.
    const sameText = 'Status update about quillback.';
    await seed('embedded', 'Embedded update', sameText, vec({ 2: 0.5, 3: Math.sqrt(0.75) }));
    await seed('unembedded', 'Unembedded update', sameText);

    // The focused result is older and has fewer matches than every transcript.
    // A two-word query avoids the substring arm and these rows have no vectors,
    // so only the full-text arm can recover the result before the candidate cap.
    await seed('focused', 'Storage note', 'The copperwing tag is in drawer seven.');
    const transcript = `copperwing ${'miscellaneous archive entry '.repeat(64)} copperwing`;
    for (let i = 0; i < CANDIDATE_VECTOR_LIMIT; i++) {
      await seed(`archive-${i}`, 'Archive transcript', transcript);
    }

    // One row names the person the question is about; the rest share the
    // question's everyday words and hold more of them.
    await seed('named', 'Decision', 'Velmora chose Thursday.');
    for (let i = 0; i < 40; i++) {
      await seed(
        `routine-${i}`,
        'Routine note',
        'Weekly project meeting schedule: the team reviews the project meeting agenda.'
      );
    }
  });

  afterAll(() => {
    if (originalModel === undefined) delete process.env.EMBEDDINGS_MODEL;
    else process.env.EMBEDDINGS_MODEL = originalModel;
  });

  async function rank(query: string, queryEmbedding: number[] | null, candidate: boolean) {
    const res = await searchContentByText(query, {
      read_restrictions: [],
      organization_id: orgId,
      ...(queryEmbedding && { query_embedding: queryEmbedding }),
      sort_by: 'score',
      limit: 10,
      ...(candidate && { approximate_candidate_search: true }),
    });
    return res.content;
  }

  it.each([false, true])(
    'a strong semantic match outranks a repeated keyword (candidate=%s)',
    async (candidate) => {
      const rows = await rank('zephyrine', vec({ 0: 1 }), candidate);
      const order = rows.map((r) => Number(r.id));
      expect(order).toContain(ids.semantic);
      expect(order).toContain(ids.repeated);
      expect(order.indexOf(ids.semantic!)).toBeLessThan(order.indexOf(ids.repeated!));
      for (const row of rows) {
        expect(Number(row.combined_score)).toBeLessThanOrEqual(1);
        expect(Number(row.text_rank)).toBeLessThanOrEqual(1);
      }
    }
  );

  it.each([false, true])(
    'a row without an embedding does not outrank an embedded row with equal text (candidate=%s)',
    async (candidate) => {
      const rows = await rank('quillback', vec({ 2: 1 }), candidate);
      const order = rows.map((r) => Number(r.id));
      expect(order).toContain(ids.embedded);
      expect(order).toContain(ids.unembedded);
      expect(order.indexOf(ids.embedded!)).toBeLessThan(order.indexOf(ids.unembedded!));
      const byId = new Map(rows.map((r) => [Number(r.id), r]));
      expect(Number(byId.get(ids.unembedded!)!.text_rank)).toBeCloseTo(
        Number(byId.get(ids.embedded!)!.text_rank),
        6
      );
    }
  );

  // Without a query embedding, search ranks by text alone and must apply the
  // same length adjustment as the hybrid blend.
  it.each([
    { search: 'exact', embedding: vec({ 4: 1 }), candidate: false },
    { search: 'candidate', embedding: vec({ 4: 1 }), candidate: true },
    { search: 'text-only', embedding: null, candidate: false },
  ])('ranks concentrated matches above longer transcripts ($search)', async ({ embedding, candidate }) => {
    const rows = await rank('copperwing tripod', embedding, candidate);
    expect(Number(rows[0]?.id)).toBe(ids.focused);
  });

  it.each([false, true])(
    'a word few rows hold outweighs words most rows share (candidate=%s)',
    async (candidate) => {
      const rows = await rank(
        'what did velmora decide about the weekly project meeting schedule',
        vec({ 4: 1 }),
        candidate
      );
      expect(Number(rows[0]?.id)).toBe(ids.named);
      for (const row of rows) {
        expect(Number(row.text_rank)).toBeGreaterThan(0);
        expect(Number(row.text_rank)).toBeLessThanOrEqual(1);
      }
    }
  );

  it('keeps text-only results ranked when no query embedding is available', async () => {
    const result = await searchContentByText('zephyrine', {
      read_restrictions: [],
      organization_id: orgId,
      sort_by: 'score',
      limit: 10,
    });
    // One mention in a short note outranks the term repeated through a long body.
    expect(result.content.map((row) => Number(row.id))).toEqual([
      ids.semantic,
      ids.repeated,
    ]);
    for (const row of result.content) {
      expect(Number(row.text_rank)).toBeGreaterThan(0);
      expect(Number(row.text_rank)).toBeLessThanOrEqual(1);
      expect(Number(row.combined_score)).toBe(Number(row.text_rank));
    }
  });

  it('keeps body evidence at full strength when a question spans two different messages', async () => {
    await seed('site', 'Venue', 'Book the Prismfall auditorium.');
    await seed('speaker', 'Speaker', 'Invite Solanwick to speak.');
    const score = async (query: string, id: number) => {
      const result = await rank(query, null, false);
      return Number(result.find(row => Number(row.id) === id)!.text_rank);
    };
    // Keep the single-term controls out of the literal phrase bonus too.
    const question = 'Prismfall and Solanwick';
    expect(await score(question, ids.site)).toBeCloseTo(await score('where is Prismfall', ids.site), 6);
    expect(await score(question, ids.speaker)).toBeCloseTo(await score('who is Solanwick', ids.speaker), 6);
  });

  it.each([false, true])(
    'saved knowledge outranks a feed row with the same text and vector (candidate=%s)',
    async (candidate) => {
      const rows = await rank('marlowick migration', vec({ 5: 1 }), candidate);
      const saved = rows.find((row) => Number(row.id) === ids.savedTwin);
      const feed = rows.find((row) => Number(row.id) === ids.feedTwin);
      expect(Number(rows[0]?.id)).toBe(ids.savedTwin);
      expect(Number(saved!.text_rank)).toBe(Number(feed!.text_rank));
      expect(Number(saved!.combined_score)).toBeGreaterThan(Number(feed!.combined_score));
      expect(Number(saved!.combined_score)).toBeLessThanOrEqual(1);
    }
  );

  it.each([false, true])(
    'vector-only weighting gives unembedded text matches no bonus (candidate=%s)',
    async (candidate) => {
      const result = await searchContentByText('quillback', {
        read_restrictions: [],
        organization_id: orgId,
        query_embedding: vec({ 2: 1 }),
        vector_weight: 1,
        sort_by: 'score',
        limit: 10,
        approximate_candidate_search: candidate,
      });
      const embedded = result.content.find((row) => Number(row.id) === ids.embedded);
      const unembedded = result.content.find((row) => Number(row.id) === ids.unembedded);
      expect(embedded).toBeDefined();
      expect(unembedded).toBeDefined();
      expect(Number(embedded!.combined_score)).toBeCloseTo(0.5, 6);
      expect(Number(unembedded!.combined_score)).toBe(0);
    }
  );

  it('keeps captured typing out of answers and available for explicit history reads', async () => {
    const query = 'gannet transfer process';
    const common = {
      organizationId: orgId, entityIds: [entityId], connectorKey: 'ranking-scale-connector',
      connectionId, embeddingModel: MODEL, embedding: vec({ 7: 1 }),
      semanticType: 'watch_observation', originType: 'watch_observation',
      content: query, title: 'Field activity',
    };
    const typed = await insertEvent({
      ...common, originId: 'typed', metadata: { source: 'chrome_watch', event_type: 'input' },
    });
    const submit = await insertEvent({
      ...common, originId: 'submitted', content: 'Gannet confirmation',
      metadata: { source: 'chrome_watch', event_type: 'submit' },
    });
    await seed('answer', 'Gannet', 'Transfers must be reviewed.', vec({ 7: 1 }), 'decision');
    const result = await search({ query, query_embedding: common.embedding }, {} as Parameters<typeof search>[1], ctx);
    const answers = result.content?.map(hit => hit.id);
    expect(answers).toContain(ids.answer);
    expect(answers).toContain(submit.id);
    expect(answers).not.toContain(typed.id);
    const markdown = formatToolResult('search_memory', result, { includeRawJson: false });
    const answer = result.content!.find(hit => hit.id === ids.answer)!;
    expect(markdown).toContain(answer.match_score.toFixed(3));
    // General knowledge reads can still find the event, but copying the
    // query into a field must not earn its exact-phrase bonus.
    for (const [embedding, candidate] of [[common.embedding, true], [common.embedding, false], [null, false]] as const) {
      const rows = await rank(query, embedding, candidate);
      const capture = rows.find(row => Number(row.id) === typed.id);
      expect(capture).toBeDefined();
      expect(Number(capture!.text_rank)).toBeLessThan(0.5);
    }
    const history = await searchContentByText(query, {
      read_restrictions: [],
      organization_id: orgId, semantic_type: 'watch_observation', sort_by: 'score',
      query_embedding: common.embedding, approximate_candidate_search: true,
    });
    expect(Number(history.content[0]?.id)).toBe(typed.id);
    expect(Number(history.content[0]?.text_rank)).toBeGreaterThanOrEqual(0.5);
  });

  it('recalls a saved decision linking two names through a full pool of single-name hits', async () => {
    const query = 'Corvella acquisition Nerith';
    const queryEmbedding = vec({ 5: 1 });
    const memory = {
      organizationId: orgId,
      entityIds: [entityId],
      semanticType: 'decision',
      title: 'Nerith partnership',
      content: `Corvella could buy the company. We chose to stay independent. ${'Supporting background. '.repeat(50)}`,
      embedding: vec({ 5: 0.6, 6: 0.8 }),
      embeddingModel: MODEL,
    };
    const decision = await insertEvent({ ...memory, originId: 'ranking-scale-decision' });
    const weakerCopy = await insertEvent({
      ...memory, originId: 'ranking-scale-copy', embedding: vec({ 6: 1 }),
    });
    const singleTerm = await insertEvent({
      ...memory, originId: 'ranking-scale-single', content: 'Nerith quarterly update.',
      embedding: vec({ 6: 1 }),
    });
    // Both top-200 branches can fill before reaching the decision. Vary
    // the texts so identical-content collapse cannot solve this case.
    for (let i = 0; i < CANDIDATE_VECTOR_LIMIT; i++) {
      const term = ['Nerith', 'Corvella', 'Acquisition'][i % 3];
      await seed(`visit-${i}`, `${term} profile ${i}`, `${term} visit ${i}`, vec({ 5: 0.8, 6: 0.6 }));
    }
    const recall = async (text: string, limit: number) => {
      const result = await search(
        {
          query: text,
          query_embedding: queryEmbedding,
          content_limit: limit,
          include_connections: false,
          include_public_catalogs: false,
        },
        {} as Parameters<typeof search>[1],
        ctx
      );
      return result.content ?? [];
    };

    const hits = await recall(query, 5);
    expect(hits).toHaveLength(5);
    const hitIds = hits.map((hit) => hit.id);
    expect(hitIds).toContain(decision.id);
    expect(hits.find((hit) => hit.id === decision.id)?.text_content).toContain('stay independent');
    expect(hitIds).not.toContain(weakerCopy.id);
    expect(hitIds).not.toContain(singleTerm.id);
    expect(new Set(hitIds).size).toBe(5);
    const scores = hits.map((hit) => hit.match_score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect((await recall(query, 1))[0]?.id).toBe(hitIds[0]);
    expect((await recall('Corvella visit 199', 1))[0]?.id).toBe(ids['visit-199']);

    const page = await searchContentByText(query, {
      read_restrictions: [],
      organization_id: orgId,
      query_embedding: queryEmbedding,
      approximate_candidate_search: true,
      collapse_identical_content: true,
      sort_by: 'score',
      limit: 5,
      include_total: true,
    });
    expect(page.content.map((row) => Number(row.id))).toEqual(hitIds);
    expect(page.page?.has_more).toBe(true);
  });

  it('entity search ranks a semantic match above repeated keywords', async () => {
    const semantic = await createTestEntity({ name: 'Semantic profile', organization_id: orgId });
    const repeated = await createTestEntity({ name: 'Repeated profile', organization_id: orgId });
    const sql = getTestDb();
    await sql`
      UPDATE entities SET content = 'A kestrelmark reference.',
        embedding = ${JSON.stringify(vec({ 0: 1 }))}::vector
      WHERE id = ${semantic.id}
    `;
    await sql`
      UPDATE entities SET content = ${'kestrelmark filler '.repeat(40)},
        embedding = ${JSON.stringify(vec({ 1: 1 }))}::vector
      WHERE id = ${repeated.id}
    `;
    const result = await search(
      {
        query: 'kestrelmark',
        query_embedding: vec({ 0: 1 }),
        include_content: false,
        include_connections: false,
        include_public_catalogs: false,
      },
      {} as Parameters<typeof search>[1],
      ctx
    );
    expect(result.matches.map((match) => match.id)).toEqual([semantic.id, repeated.id]);
    for (const match of result.matches) {
      expect(match.match_score).toBeGreaterThan(0);
      expect(match.match_score).toBeLessThanOrEqual(1);
    }
  });
});
