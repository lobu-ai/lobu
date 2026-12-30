/**
 * Recall's bounded query budget. Recall without a query embedding must stay
 * under the same statement timeout as the candidate path, so a slow scan
 * degrades to partial coverage instead of a long wait.
 */

import postgres from 'postgres';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type DbClient, getDb, PROD_PG_VALUE_OPTIONS } from '../../../db/client';
import { backfillFoldedSearchWords } from '../../../events/backfill-folded-search-words';
import { getMetricsText } from '../../../gateway/metrics/prometheus';
import { search } from '../../../tools/search';
import { searchContentByText } from '../../../utils/content-search';
import {
  CANDIDATE_IVFFLAT_PROBES,
  CANDIDATE_QUERY_TIMEOUT_MS,
  SUBSTRING_QUERY_MAX_CHARS,
} from '../../../utils/content-search/fts';
import {
  runBoundedRecallQuery,
  selectQueryTsqueries,
} from '../../../utils/content-search/search-path';
import { insertEvent } from '../../../utils/insert-event';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestConnection,
  createTestEntity,
  createTestOrganization,
  createTestUser,
  seedSystemEntityTypes,
} from '../../setup/test-fixtures';

/**
 * Read the serialized log stream the way the issue tracker does: an error-level
 * record that carries a fingerprint is one occurrence of an issue.
 */
function trackIssues(): () => Array<Record<string, unknown>> {
  const lines: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk, encodingOrCallback, callback) => {
    lines.push(String(chunk));
    const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
    if (done) queueMicrotask(done);
    return true;
  });
  return () =>
    lines
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as Record<string, unknown>];
        } catch {
          return [];
        }
      })
      .filter((record) => record.level === 'error' && typeof record.error_fingerprint === 'string');
}

describe('recall query budget', () => {
  let releaseLock: (() => void) | null = null;
  let lockTx: Promise<void> | null = null;

  beforeAll(async () => {
    await cleanupTestDatabase();
    await seedSystemEntityTypes();
    await initWorkspaceProvider();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    releaseLock?.();
    try {
      await lockTx;
    } finally {
      releaseLock = null;
      lockTx = null;
    }
  });

  it('applies the recall budget only inside its own transaction', async () => {
    const sql = postgres(process.env.DATABASE_URL!, { max: 1, ...PROD_PG_VALUE_OPTIONS });
    const settingsSql = `SELECT pg_backend_pid() AS pid,
              current_setting('ivfflat.probes') AS probes,
              current_setting('ivfflat.iterative_scan') AS iterative_scan,
              current_setting('statement_timeout') AS statement_timeout`;
    try {
      // Load pgvector, then use nondefault settings to prove overrides and restoration.
      await sql.unsafe("SELECT '[1]'::vector");
      await sql.unsafe('SET statement_timeout = 11000');
      await sql.unsafe('SET ivfflat.probes = 7');
      await sql.unsafe('SET ivfflat.iterative_scan = relaxed_order');
      const [before] = await sql.unsafe(settingsSql);
      const [row] = await runBoundedRecallQuery(sql as unknown as DbClient, settingsSql, []);
      expect(row).toEqual({
        pid: before.pid,
        probes: String(CANDIDATE_IVFFLAT_PROBES),
        iterative_scan: 'off',
        statement_timeout: `${CANDIDATE_QUERY_TIMEOUT_MS / 1000}s`,
      });

      // Check the same connection after both commit and rollback.
      expect((await sql.unsafe(settingsSql))[0]).toEqual(before);
      await expect(
        runBoundedRecallQuery(sql as unknown as DbClient, 'SELECT 1 / 0', [])
      ).rejects.toMatchObject({ code: '22012' });
      expect((await sql.unsafe(settingsSql))[0]).toEqual(before);
    } finally {
      await sql.end();
    }
  });

  it('cuts the fulltext candidate words to the match budget from the column statistics', async () => {
    const org = await createTestOrganization({ name: 'Recall Words Org' });
    const occurredAt = new Date('2026-01-01T00:00:00Z');
    const seed = (key: string, content: string) =>
      insertEvent({
        entityIds: [],
        organizationId: org.id,
        originId: `recall-words-${key}`,
        title: `Recall words ${key}`,
        content,
        occurredAt,
        semanticType: 'content',
        originType: 'content',
      });
    for (let i = 0; i < 60; i++) await seed(`common-${i}`, 'zephyrcommon routine status');
    await seed('rare', 'zephyrcommon quillrare finding');
    // The planner's statistics, which the lookup reads, exist once analyzed.
    await getDb().unsafe('ANALYZE events');

    const sql = getDb();
    const words = async (query: string, budget: number) =>
      (
        await selectQueryTsqueries(query, {
          candidateArm: true,
          budget,
          read: (text, params) => runBoundedRecallQuery(sql, text, params),
        })
      ).candidates;
    // Both words fit a generous budget, in query order.
    expect(await words('zephyrcommon quillrare', 1_000_000)).toBe('zephyrcommon | quillrare');
    // 'zephyrcommon' is in nearly every row, too many to rank under a budget of
    // ten; the rare word alone remains.
    expect(await words('zephyrcommon quillrare', 10)).toBe('quillrare');
    // Nothing fits, so the fulltext arm does not run.
    expect(await words('zephyrcommon', 10)).toBeNull();
    // Stopwords alone leave nothing to search for.
    expect(await words('the of a', 1_000_000)).toBeNull();
    // Unlisted lexemes use half the minimum frequency, not the last listed
    // lexeme's frequency (zephyrcommon is both last and common in this fixture).
    expect.soft(await words('unlistedlexeme', 10)).toBe('unlistedlexeme');
    // Production returns text[] as raw array literals. Distinct anagrams must
    // survive deduplication, while empty and equivalent lexemes still collapse.
    expect.soft(await words('cat act', 1_000_000)).toBe('cat | act');
    expect.soft(await words('and', 1_000_000)).toBeNull();
    expect(await words('running runs run', 1_000_000)).toBe('running');
  });

  it(
    'ranks a prompt-length recall query by its rarest words within the budget',
    async () => {
      // Pre-turn recall sends the whole prompt, so an event turn can search with
      // kilobytes of text. Every row is ranked against the query's words, and
      // that ranking must not grow with the prompt.
      const org = await createTestOrganization({ name: 'Recall Long Query Org' });
      // As many words as the column statistics can list.
      const fillers = Array.from({ length: 1_000 }, (_, i) => `fillerword${i}`);
      const occurredAt = new Date('2026-01-01T00:00:00Z');
      const seed = (key: string, content: string) =>
        insertEvent({
          entityIds: [],
          organizationId: org.id,
          originId: `recall-long-${key}`,
          title: `Recall long ${key}`,
          content,
          occurredAt,
          semanticType: 'content',
          originType: 'content',
        });
      for (let i = 0; i < 300; i++) await seed(`common-${i}`, fillers.join(' '));
      await seed('rare', `${fillers.join(' ')} quillrarefinding`);
      await getDb().unsafe('ANALYZE events');

      // The rare word comes last, after the prompt's repeated boilerplate.
      const prompt = `${Array.from({ length: 16 }, () => fillers.join(' ')).join('\n')} quillrarefinding`;
      // A pasted document: looking its words up must not cost words times statistics.
      const pasted = `quillrarefinding ${Array.from({ length: 100_000 }, (_, i) => `pastedword${i}`).join(' ')}`;
      // Recall and exact search each read the word statistics under their own bound.
      for (const [text, recall] of [
        [prompt, true],
        [prompt, false],
        [pasted, true],
        [pasted, false],
      ] as const) {
        const result = await searchContentByText(text, {
          read_restrictions: [],
          organization_id: org.id,
          limit: 5,
          sort_by: 'score',
          approximate_candidate_search: recall,
          include_total: false,
        });
        expect(result.content[0]?.origin_id).toBe('recall-long-rare');
      }
    },
    CANDIDATE_QUERY_TIMEOUT_MS * 5
  );

  it('matches a literal substring only for a query within the substring bound', async () => {
    // Only the substring arm can match this passage: its words are all
    // stopwords, so there is no fulltext query, and recall's query vector is
    // compared against a row with no embedding.
    const org = await createTestOrganization({ name: 'Recall Substring Org' });
    const stopwords = ['the', 'of', 'a', 'to', 'at', 'on', 'in', 'for'];
    const passage = Array.from({ length: 80 }, (_, i) => stopwords[i % stopwords.length]).join(' -- ');
    await insertEvent({
      entityIds: [],
      organizationId: org.id,
      originId: 'recall-substring-passage',
      title: 'Recall substring passage',
      content: `Header -- ${passage} -- footer`,
      occurredAt: new Date('2026-01-01T00:00:00Z'),
      semanticType: 'content',
      originType: 'content',
    });
    const embedding = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
    const found = async (query: string, recall: boolean) =>
      (
        await searchContentByText(query, {
          read_restrictions: [],
          organization_id: org.id,
          limit: 5,
          sort_by: 'score',
          include_total: false,
          approximate_candidate_search: recall,
          ...(recall ? { query_embedding: embedding } : {}),
        })
      ).content.map((row) => row.origin_id);

    const phrase = passage.slice(0, SUBSTRING_QUERY_MAX_CHARS);
    const prompt = passage.slice(0, SUBSTRING_QUERY_MAX_CHARS + 1);
    expect(passage.length).toBeGreaterThan(prompt.length);
    for (const recall of [false, true]) {
      // A phrase within the bound is still found verbatim, exact search included.
      expect(await found(phrase, recall)).toEqual(['recall-substring-passage']);
      // One character past it, the substring arm does not run.
      expect(await found(prompt, recall)).toEqual([]);
    }
  });

  it('finds words with non-ASCII letters by exact and candidate search, whatever their case', async () => {
    // Words apart from each other, so only the word index can match them: the
    // substring arm needs the whole query verbatim.
    const org = await createTestOrganization({ name: 'Recall Unicode Org' });
    const documents = {
      turkish: 'Şirket çalışanlarına ödeme yapıldı. İşlem için sözleşme aranıyor.',
      russian: 'Договор аренды подписан. Оплата ежемесячно.',
      german: 'Übersicht der Verträge und die Kündigungsfrist.',
      hindi: 'किराया समझौता मार्च में नवीनीकृत होगा।',
      chinese: '合同 编号 甲方',
      english: 'The lease renewal is due in March.',
      // Accents stored as separate characters, as macOS file names are.
      decomposed: 'Élodie envoie le Reçu à Zoë.'.normalize('NFD'),
      // Long enough for recall to return the passage around the match.
      long: `${'Filler sentence. '.repeat(400)}Поставщик изменил тариф.${' More filler.'.repeat(400)}`,
    };
    for (const [key, content] of Object.entries(documents)) {
      await insertEvent({
        entityIds: [],
        organizationId: org.id,
        originId: `recall-unicode-${key}`,
        title: `Recall ${key}`,
        content,
        occurredAt: new Date('2026-01-01T00:00:00Z'),
        semanticType: 'content',
        originType: 'content',
      });
    }
    const embedding = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
    for (const [query, key] of [
      ['sözleşme ödeme', 'turkish'],
      ['şirket sözleşme', 'turkish'],
      ['SÖZLEŞME ÖDEME', 'turkish'],
      ['işlem', 'turkish'],
      ['оплата договор', 'russian'],
      ['ДОГОВОР', 'russian'],
      ['kündigungsfrist übersicht', 'german'],
      ['समझौता मार्च', 'hindi'],
      ['合同', 'chinese'],
      ['renewal lease', 'english'],
      ['zoë élodie', 'decomposed'],
      ['REÇU ZOË', 'decomposed'],
      ['поставщик', 'long'],
    ]) {
      for (const recall of [false, true]) {
        const result = await searchContentByText(query, {
          read_restrictions: [],
          organization_id: org.id,
          limit: 5,
          sort_by: 'score',
          include_total: false,
          approximate_candidate_search: recall,
          include_recall_snippet: recall,
          ...(recall ? { query_embedding: embedding } : {}),
        });
        expect.soft(
          result.content.map((row) => row.origin_id),
          `${recall ? 'Candidate recall' : 'Exact search'} for ${query}`
        ).toEqual([`recall-unicode-${key}`]);
        if (recall && key === 'long') {
          expect.soft(result.content[0]?.recall_snippet).toContain('Поставщик изменил тариф');
        }
      }
    }
  });

  it('finds accented words typed without accents, after the words as typed', async () => {
    const org = await createTestOrganization({ name: 'Recall Accents Org' });
    const filler = 'Filler sentence. ';
    const documents: Record<string, string> = {
      plain: 'Eski ihale notu',
      dotted: 'İhale dosyası hazır',
      lowercased: 'İhale takvimi'.toLowerCase(),
      french: 'Résumé envoyé',
      decomposed: 'Café fermé'.normalize('NFD'),
      vietnamese: 'Hợp đồng thuê nhà',
      cyrillic: 'Счёт оплачен',
      korean: '한국어 계약서',
      german: 'Straße gesperrt',
      polish: 'Umowa Łódź',
      russian: 'Йогурт свежий',
      quoted: 'Sent “Müller’s” invoice',
      dash: 'Nothing to fold — here',
      guillemets: '«Ünlü» yazar',
      joined: 'Gönderen/Alıcı hazır.Teslimat',
      // Normalizing a run of accents takes the square of its length.
      accentRun: `Kötü a${'\u0301'.repeat(100_000)}${'\u0323'.repeat(100_000)}`,
      // Folding changes the length of this text before the match.
      long: `Straße… ${filler.repeat(400)}Güncelleme yapıldı.${filler.repeat(400)}`,
      // Each preview shows its own passage of this text.
      passages: ['Straße', '«Ödül» töreni', 'Майонез свежий', 'Satıcı/Ödeyen <b>imzası</b>', 'Pâté maison'.normalize('NFD')]
        .join(` ${filler.repeat(100)}`),
      // PostgreSQL reads the quoted words as one, too long for a search entry.
      unbroken: `Örnek ${Array.from({ length: 200_000 }, (_, i) => `«ş${i.toString(36)}»`).join('')}`,
      // Two texts whose words fill most of the 1 MB a search entry can hold, and
      // one that alone is past it. The accent-free words do not fit in any.
      large: `Çerçeve ${Array.from({ length: 65_000 }, (_, i) => `ş${i.toString(36)}`).join(' ')} zebrafish`,
      oversized: `Müşteri ${Array.from({ length: 200_000 }, (_, i) => `ş${i.toString(36)}`).join(' ')}`,
    };
    const ids: Record<string, number> = {};
    for (const [key, content] of Object.entries(documents)) {
      const event = await insertEvent({
        entityIds: [],
        organizationId: org.id,
        originId: `accents-${key}`,
        title: `Accents ${key}`,
        content,
        occurredAt: new Date('2026-01-01T00:00:00Z'),
        semanticType: 'content',
        originType: 'content',
      });
      ids[key] = Number(event.id);
    }
    const embedding = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
    const find = (query: string, recall: boolean) =>
      searchContentByText(query, {
        read_restrictions: [],
        organization_id: org.id,
        limit: 5,
        sort_by: 'score',
        include_total: false,
        approximate_candidate_search: recall,
        include_recall_snippet: recall,
        ...(recall ? { query_embedding: embedding } : {}),
      });
    const expectAccentsFound = async () => {
      for (const [query, first, ...rest] of [
        ['ihale', 'plain', 'dotted', 'lowercased'],
        ['İhale', 'dotted', 'lowercased', 'plain'],
        ['ihale dosyasi', 'dotted', 'plain', 'lowercased'],
        ['resume', 'french'],
        ['cafe ferme', 'decomposed'],
        ['hop thue', 'vietnamese'],
        ['счет', 'cyrillic'],
        ['계약서', 'korean'],
        ['gesperrt strasse', 'german', 'long', 'passages'],
        ['lodz', 'polish'],
        ['иогурт', 'russian'],
        ['muller', 'quoted'],
        ['unlu', 'guillemets'],
        ['gonderen', 'joined'],
        ['teslimat', 'joined'],
        ['kotu', 'accentRun'],
        ['guncelleme', 'long'],
        ['ornek', 'unbroken'],
        ['cerceve', 'large'],
        // The last word of a large text keeps its place in the index.
        ['zebrafish', 'large'],
        ['musteri', 'oversized'],
      ] as [string, string, ...string[]][]) {
        for (const recall of [false, true]) {
          const { content } = await find(query, recall);
          const found = content.map((row) => String(row.origin_id).replace('accents-', ''));
          const label = `${recall ? 'Candidate recall' : 'Exact search'} for ${query}`;
          expect.soft([...found].sort(), label).toEqual([first, ...rest].sort());
          if (query !== 'İhale') expect.soft(found[0], label).toBe(first);
        }
      }
    };
    await expectAccentsFound();
    for (const [query, passage] of [
      ['guncelleme', 'Güncelleme yapıldı'],
      ['odul', '«Ödül» töreni'],
      ['odul toreni', '«Ödül» töreni'],
      ['маионез', 'Майонез свежий'],
      ['odeyen', 'Satıcı/Ödeyen <b>imzası</b>'],
      ['ornek', 'Örnek «ş0»'],
      [`${'the '.repeat(25_001)}guncelleme`, 'Güncelleme yapıldı'],
      ['pate', 'Pâté maison'.normalize('NFD')],
    ] as const) {
      const { content } = await find(query, true);
      expect.soft(content[0]?.recall_snippet, `Preview for ${query.slice(-20)}`).toContain(passage);
    }
    // The words of this query alone are past what a search entry can hold.
    const longQuery = `guncelleme ${Array.from({ length: 600 }, (_, i) => `w${i}`.padEnd(2_000, 'x')).join(' ')}`;
    for (const recall of [false, true]) {
      expect((await find(longQuery, recall)).content.map((row) => row.origin_id)).toContain('accents-long');
    }

    // Rows written before the words without accents were stored.
    const db = getDb();
    const entries = () => db`SELECT id, search_tsv::text AS words FROM events WHERE organization_id = ${org.id} ORDER BY id`;
    const written = await entries();
    await db`UPDATE events SET search_tsv = ts_filter(search_tsv, '{A,B}') WHERE organization_id = ${org.id}`;
    expect((await find('resume', true)).content).toEqual([]);
    const afterId = String(ids.plain - 1);
    const options = { db, afterId, batchSize: 50, sleepMs: 0 };
    const count = await backfillFoldedSearchWords(options);
    expect(count).toMatchObject({ folded: 18, done: true });
    expect((await find('resume', true)).content).toEqual([]);
    expect(await backfillFoldedSearchWords({ ...options, execute: true })).toEqual(count);
    expect(await entries()).toEqual(written);
    await expectAccentsFound();
    expect(await backfillFoldedSearchWords({ ...options, execute: true })).toMatchObject({ folded: 0, done: true });
  }, 120_000);

  it('keeps records whose spellings fold alike apart, and ranks the typed spelling first', async () => {
    const org = await createTestOrganization({ name: 'Recall Folding Identity Org' });
    const connection = await createTestConnection({ organization_id: org.id, connector_key: 'test-folding' });
    const spellings = ['ihale', 'İhale', 'I\u0307hale', 'IHALE', 'ilik', 'ılık'];
    const save = (word: string) =>
      insertEvent(
        {
          entityIds: [],
          organizationId: org.id,
          connectionId: connection.id,
          // The spelling is the source id: the only thing telling the items apart.
          originId: word,
          title: 'Not',
          content: `${word} raporu`,
          occurredAt: new Date('2026-01-01T00:00:00Z'),
          semanticType: 'content',
          originType: 'content',
        },
        { onConflictUpdate: true }
      );
    for (const word of spellings) expect((await save(word)).change).toBe('inserted');
    // A second sync finds each item again, not its look-alike.
    for (const word of spellings) expect((await save(word)).change).toBe('unchanged');

    const db = getDb();
    // A UTF-8 locale lowercases `İ` to `i`, so there both are the same word as typed.
    const [{ same }] = await db`SELECT to_tsvector('english', 'İhale') = to_tsvector('english', 'ihale') AS same`;
    const plain = same ? ['ihale', 'IHALE', 'İhale'] : ['ihale', 'IHALE'];
    const dotted = same ? ['I\u0307hale'] : ['İhale', 'I\u0307hale'];
    const embedding = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
    const find = async (query: string, recall: boolean) =>
      (
        await searchContentByText(query, {
          read_restrictions: [],
          organization_id: org.id,
          limit: 10,
          sort_by: 'score',
          include_total: false,
          collapse_identical_content: true,
          approximate_candidate_search: recall,
          ...(recall ? { query_embedding: embedding } : {}),
        })
      ).content.map((row) => String(row.origin_id));
    const expectFolded = async (state: string) => {
      for (const recall of [false, true]) {
        for (const [query, exact, folded] of [
          ['ihale', plain, dotted],
          ['IHALE', plain, dotted],
          ['ilik', ['ilik'], ['ılık']],
        ] as const) {
          const label = `${state}, ${recall ? 'candidate recall' : 'exact search'}: ${query}`;
          expect.soft((await find(query, recall)).sort(), label).toEqual([...exact, ...folded].sort());
          // No row holds this phrase, so only the words decide the order.
          const ranked = (await find(`raporu ${query}`, recall)).filter((id) => [...exact, ...folded].includes(id as never));
          expect.soft(ranked.slice(0, exact.length).sort(), label).toEqual([...exact].sort());
          expect.soft(ranked.slice(exact.length).sort(), label).toEqual([...folded].sort());
        }
        for (const query of ['İhale', 'I\u0307hale']) {
          const found = await find(query, recall);
          expect.soft(found, `${state}: ${query}`).toEqual(expect.arrayContaining(['İhale', 'I\u0307hale']));
        }
        expect.soft((await find('raporu ılık', recall))[0], `${state}: ılık`).toBe('ılık');
      }
    };
    await expectFolded('new rows');

    await db`UPDATE events SET search_tsv = ts_filter(search_tsv, '{A,B}') WHERE organization_id = ${org.id}`;
    expect((await find('ihale', true)).sort()).toEqual([...plain].sort());
    const rows = await db<{ id: string; origin_id: string; payload_text: string; superseded_by: string | null }>`
      SELECT id, origin_id, payload_text, superseded_by FROM events WHERE organization_id = ${org.id} ORDER BY id`;
    expect(rows.map((row) => row.origin_id)).toEqual(spellings);
    expect(rows.every((row) => row.superseded_by === null)).toBe(true);

    // A row another transaction holds makes the batch time out and shrink.
    lockTx = db.begin(async (tx) => {
      await tx`SELECT 1 FROM events WHERE id = ${rows[2].id} FOR UPDATE`;
      await new Promise<void>((resolve) => {
        releaseLock = resolve;
        setTimeout(resolve, 1500);
      });
    }) as unknown as Promise<void>;
    await vi.waitFor(() => expect(releaseLock).not.toBeNull());
    expect(
      await backfillFoldedSearchWords({ db, afterId: String(Number(rows[0].id) - 1), sleepMs: 0, execute: true })
    ).toMatchObject({ scanned: 6, folded: dotted.length + 1, done: true });
    await expectFolded('backfilled rows');
    // The text and the identity of every record are as they were.
    expect(
      await db`SELECT id, origin_id, payload_text, superseded_by FROM events WHERE organization_id = ${org.id} ORDER BY id`
    ).toEqual(rows);
  }, 60_000);

  it('ranks a word with non-ASCII letters like an equally rare ASCII word', async () => {
    const org = await createTestOrganization({ name: 'Recall Unicode Rank Org' });
    for (const word of ['Договор', 'lease']) {
      await insertEvent({
        entityIds: [],
        organizationId: org.id,
        originId: `recall-unicode-rank-${word}`,
        title: 'Notes',
        content: `${word} signed yesterday`,
        occurredAt: new Date('2026-01-01T00:00:00Z'),
        semanticType: 'content',
        originType: 'content',
      });
    }
    const { content } = await searchContentByText('договор lease', {
      read_restrictions: [],
      organization_id: org.id,
      limit: 5,
      sort_by: 'score',
      include_total: false,
    });
    expect(content).toHaveLength(2);
    expect(content[0]?.combined_score).toBeGreaterThan(0);
    expect(content[1]?.combined_score).toBeCloseTo(content[0]?.combined_score ?? 0, 6);
  });

  it('matches substring punctuation literally in exact search and candidate recall', async () => {
    const org = await createTestOrganization({ name: 'Recall Literal Substring Org' });
    const markers = ['%__', '!%__', '\\%__'];
    for (const [key, body] of [
      ['literal', `Markers ${markers.join(' ')} are visible`],
      ['other', 'Unrelated text with !xyz and %xy'],
    ]) {
      await insertEvent({
        entityIds: [],
        organizationId: org.id,
        originId: `recall-punctuation-${key}`,
        title: 'Recall punctuation',
        content: body,
        occurredAt: new Date('2026-01-01T00:00:00Z'),
        semanticType: 'content',
        originType: 'content',
      });
    }
    const embedding = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
    for (const recall of [false, true]) {
      for (const marker of markers) {
        const result = await searchContentByText(marker, {
          read_restrictions: [],
          organization_id: org.id,
          limit: 5,
          sort_by: 'score',
          include_total: false,
          approximate_candidate_search: recall,
          ...(recall ? { query_embedding: embedding } : {}),
        });
        expect.soft(
          result.content.map((row) => row.origin_id),
          `${recall ? 'Candidate recall' : 'Exact search'} for ${JSON.stringify(marker)}`
        ).toEqual(['recall-punctuation-literal']);
      }
    }
  });

  it(
    'reports partial coverage when embedding-less recall exceeds the budget',
    async () => {
      const org = await createTestOrganization({ name: 'Recall Budget Org' });
      const user = await createTestUser({ email: 'recall-budget@example.com' });
      await addUserToOrganization(user.id, org.id, 'owner');
      await createTestEntity({ name: 'Recall Budget Entity', organization_id: org.id });

      // Hold a lock that blocks every read of `events` for longer than the
      // budget. Without a bound the recall query waits for the release.
      let lockHeld!: () => void;
      const acquired = new Promise<void>((resolve) => {
        lockHeld = resolve;
      });
      const released = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      const holdMs = CANDIDATE_QUERY_TIMEOUT_MS * 3;
      lockTx = getDb().begin(async (tx) => {
        await tx.unsafe('LOCK TABLE events IN ACCESS EXCLUSIVE MODE');
        lockHeld();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([released, new Promise((resolve) => {
            timer = setTimeout(resolve, holdMs);
          })]);
        } finally {
          clearTimeout(timer);
        }
      });
      await Promise.race([acquired, lockTx]);

      const timeoutFailures = () => Number(getMetricsText().match(
        /^lobu_recall_query_failures_total\{sqlstate="57014"\} (\d+)$/m
      )?.[1] ?? 0);
      const failuresBefore = timeoutFailures();
      const direct = searchContentByText('budget probe', {
        read_restrictions: [],
        organization_id: org.id,
        limit: 5,
        sort_by: 'score',
        approximate_candidate_search: true,
      });
      const timeout = (await direct.catch((error: unknown) => error)) as Error;
      expect(timeout).toMatchObject({ code: '57014' });
      expect(timeoutFailures()).toBe(failuresBefore + 1);

      const issues = trackIssues();
      const startedAt = Date.now();
      const result = await search(
        { query: 'budget probe', include_content: true },
        {} as Parameters<typeof search>[1],
        { organizationId: org.id, userId: user.id, memberRole: 'owner' } as Parameters<
          typeof search
        >[2]
      );
      expect(Date.now() - startedAt).toBeLessThan(holdMs);
      expect(result.coverage?.status).toBe('partial');
      expect(result.coverage?.local_sources).not.toContain('events');
      expect(timeoutFailures()).toBe(failuresBefore + 2);

      // The search answered, so nothing threw to a span: the lost recall has
      // to reach the issue tracker as its own record. A statement timeout is
      // the database refusing the work, so it is a dependency failure.
      // The entity lookup counts each match's events, so the lock stops it too
      // and it is reported beside the lost recall.
      const recorded = issues();
      expect(recorded).toHaveLength(2);
      expect(new Set(recorded.map((record) => record.error_fingerprint)).size).toBe(2);
      for (const record of recorded) {
        expect(record).toMatchObject({
          error_kind: 'dependency',
          error_code: '57014',
          organization_id: org.id,
        });
        // One issue however Postgres words it, for any query in any workspace:
        // nothing that varies per occurrence is part of what gets hashed.
        for (const varying of [timeout.message, 'budget probe', org.id, org.slug]) {
          expect(record.error_grouping).not.toContain(varying);
        }
      }
    },
    CANDIDATE_QUERY_TIMEOUT_MS * 5
  );
});
