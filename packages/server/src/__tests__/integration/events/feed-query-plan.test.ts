/**
 * Plan-shape regression guard for the org-wide activity feed, its count,
 * exact text search, and substring recall.
 *
 * The date feed must use the ordered organization index; counts and searches
 * may use any organization-keyed index. The SQL under test is captured from
 * the production builders, not restated here.
 *
 * Another organization holds most of the seeded history, so a scan that is not
 * org-bounded is visibly the wrong plan. Wall-clock timing is deliberately not
 * an assertion.
 */

import { createServer } from 'node:http';
import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { type DbClient, getDb } from '../../../db/client';
import type { Env } from '../../../index';
import { formatToolResult } from '../../../formatting/markdown-formatter';
import { getContent } from '../../../tools/get_content';
import { getTool, type ToolContext } from '../../../tools/registry';
import { search as searchMemory } from '../../../tools/search';
import { SUBSTRING_RECALL_LOCK_NAMESPACE, SUBSTRING_RECALL_SLOTS } from '../../../utils/content-search/fts';
import { listContentInternal } from '../../../utils/content-search/list-path';
import { FederatedPhrase, runBoundedRecallQuery, searchContentBySingleQuery } from '../../../utils/content-search/search-path';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestConnection,
  createTestConnectorDefinition,
  createTestEvent,
  createTestOrganization,
  createTestUser,
} from '../../setup/test-fixtures';

const FEED_EVENTS = 8_000;
const OTHER_EVENTS = 60_000;

interface CapturedQuery {
  query: string;
  params: unknown[];
}

/** Delegate to the real client while recording every `unsafe` statement. */
function capturingClient(
  inner: ReturnType<typeof getTestDb>,
  captured: CapturedQuery[],
  prepareQuery: (query: string) => string = (query) => query
): DbClient {
  const wrap = (client: DbClient): DbClient =>
    new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === 'unsafe') {
          return (query: string, params: unknown[] = [], options?: unknown) => {
            captured.push({ query, params });
            return target.unsafe(prepareQuery(query), params, options);
          };
        }
        if (prop === 'begin') {
          // `begin(fn)` or `begin(mode, fn)`: the callback is always last.
          return (...args: unknown[]) => {
            const fn = args.pop() as (tx: DbClient) => Promise<unknown>;
            return (target.begin as (...a: unknown[]) => Promise<unknown>)(
              ...args,
              (tx: DbClient) => fn(wrap(tx))
            );
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  return wrap(inner as unknown as DbClient);
}

function substringFault(fault: string) {
  return (query: string) => query.replace(
    /WHERE ([a-z]+\.(?:payload_text ILIKE|search_tsv @@ plainto_tsquery))/g,
    fault === 'failure' ? 'WHERE (SELECT 1 / 0) = 1 AND $1' : 'WHERE (SELECT pg_sleep(7)) IS NOT NULL AND $1'
  );
}

interface PlanNode {
  Output?: string[];
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  Filter?: string;
  'Recheck Cond'?: string;
  'Plan Rows'?: number;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
}

async function planOf({ query, params }: CapturedQuery, analyze = false, recall = false): Promise<PlanNode[]> {
  const sql = getTestDb() as unknown as DbClient;
  const explain = `EXPLAIN (${analyze ? 'ANALYZE, BUFFERS, TIMING OFF, ' : ''}FORMAT JSON) ${query}`;
  const rows = (recall
    ? await runBoundedRecallQuery(sql, explain, params)
    : await sql.unsafe(explain, params)) as unknown as { 'QUERY PLAN': { Plan: PlanNode }[] }[];
  const nodes: PlanNode[] = [];
  const visit = (node: PlanNode) => {
    nodes.push(node);
    for (const child of node.Plans ?? []) visit(child);
  };
  visit(rows[0]['QUERY PLAN'][0].Plan);
  return nodes;
}

/** The phrase lookup, through either the trigram index or the word index. */
function isPhraseLookup(query: string): boolean {
  return query.includes('WHERE f.payload_text ILIKE') || query.includes('WHERE f.search_tsv @@ plainto_tsquery');
}

function expectIndexConditions(plan: PlanNode[], indexName: string, condition: RegExp): void {
  const scans = plan.filter((node) => node['Index Name'] === indexName);
  expect(scans.length).toBeGreaterThan(0);
  for (const scan of scans) expect(scan['Index Cond'] ?? '').toMatch(condition);
}

/** Rows the plan's events scans touched, leaving out per-result lookups. */
function rowsRead(plan: PlanNode[]): number {
  return plan
    .filter((node) => node['Relation Name'] === 'events' && node['Index Name'] !== 'event_pkey')
    .filter((node) => !node['Index Name']?.startsWith('idx_events_connection_origin'))
    .reduce(
      (sum, node) =>
        sum + ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) * (node['Actual Loops'] ?? 1),
      0
    );
}

function expectOrgBounded(plan: PlanNode[]): void {
  expect(
    plan.filter((node) => node['Relation Name'] === 'events' && node['Node Type'] === 'Seq Scan')
  ).toEqual([]);
  expect(
    plan.some((node) =>
      (node['Relation Name'] === 'events' || node['Index Name']?.includes('events')) &&
      /organization_id =/.test(node['Index Cond'] ?? '')
    )
  ).toBe(true);
}

describe('activity feed queries stay organization-bounded', () => {
  let feedOrgId: string;

  beforeAll(async () => {
    await initWorkspaceProvider();
    await cleanupTestDatabase();
    const sql = getTestDb();
    const feedOrg = await createTestOrganization({ name: 'Feed Plan Org' });
    const otherOrg = await createTestOrganization({ name: 'Feed Plan Other Org' });
    feedOrgId = feedOrg.id;

    // Rows get distinct stored times, so stored-time order is a real order
    // rather than one tie across the batch. `storedDaysAgo` shifts only the
    // stored time.
    const seed = (
      orgId: string,
      prefix: string,
      last: number,
      substringRows: number,
      storedDaysAgo = 0,
      first = 1
    ) => sql`
      INSERT INTO events (organization_id, semantic_type, payload_text, occurred_at, created_at, origin_id)
      SELECT ${orgId}, 'content', 'feed plan row ' || g || ' plan-marker'
               || CASE WHEN g <= ${substringRows} THEN ' xrarecorpz' ELSE '' END,
             now() - (g * interval '1 minute'),
             now() - (${storedDaysAgo} * interval '1 day') - (g * interval '1 minute'),
             ${prefix} || g
      FROM generate_series(${first}::int, ${last}::int) AS g
    `;
    // The caller's rows were all stored before the other organization's
    // history, so a stored-time scan that is not org-bounded walks all of
    // that history before reaching the caller's newest row.
    // Interleave batches so a random ordering of the two organization ids
    // cannot make the heap appear perfectly clustered by organization.
    await seed(feedOrg.id, 'own-', 4, 4, 60);
    await seed(otherOrg.id, 'other-', OTHER_EVENTS / 2, OTHER_EVENTS);
    await seed(feedOrg.id, 'own-', FEED_EVENTS, 4, 60, 5);
    // The substring is common globally but rare in the caller's scope. The
    // eligible hits have lower ids than the unrelated history, so a backwards
    // primary-key scan must walk all of that history to find fewer than its cap.
    await seed(otherOrg.id, 'other-', OTHER_EVENTS, OTHER_EVENTS, 0, OTHER_EVENTS / 2 + 1);
    await sql`ANALYZE events`;
  }, 120_000);

  afterAll(async () => {
    await cleanupTestDatabase();
  });

  async function captureFeed(): Promise<{ list: CapturedQuery; count: CapturedQuery }> {
    const captured: CapturedQuery[] = [];
    const page = await listContentInternal(
      capturingClient(getTestDb(), captured),
      { read_restrictions: [], organization_id: feedOrgId, sort_by: 'date', sort_order: 'desc' },
      30,
      0
    );
    expect(page.total).toBe(FEED_EVENTS);
    expect(page.content).toHaveLength(30);
    expect(page.content.every((row) => row.origin_id.startsWith('own-'))).toBe(true);
    const count = captured.find((c) => /^\s*SELECT COUNT\(\*\) as total FROM current_event_records/.test(c.query));
    const list = captured.find((c) => /candidate_set AS/.test(c.query));
    if (!count || !list) {
      throw new Error(
        `feed did not issue a count and a list query: ${captured.map((c) => c.query.trim().slice(0, 60)).join(' | ')}`
      );
    }
    return { list, count };
  }

  it('the feed page reads the ordered organization index', async () => {
    const plan = await planOf((await captureFeed()).list);
    expectOrgBounded(plan);
    expectIndexConditions(plan, 'idx_events_live_org_effective_date', /organization_id =/);
    // ANDing in a predicate-only scan of the live btree reads every live entry.
    expect(plan.some((node) => node['Node Type'] === 'BitmapAnd')).toBe(false);
  });

  it('the feed count is bounded by an organization index', async () => {
    const plan = await planOf((await captureFeed()).count);
    // Any organization-keyed index bounds the count; order does not matter here.
    expectOrgBounded(plan);
    expect(plan.some((node) => node['Node Type'] === 'BitmapAnd')).toBe(false);
  });

  it.each([
    ['with the exact total', {}, /result_set AS/],
    ['without the exact total', { include_total: false }, /page_probe AS/],
  ] as const)(
    'a stored-time page %s reads the live (organization, created_at) index and stops at its limit',
    async (_name, extra, shape) => {
      const captured: CapturedQuery[] = [];
      const page = await listContentInternal(
        capturingClient(getTestDb(), captured),
        { read_restrictions: [], organization_id: feedOrgId, sort_by: 'created', sort_order: 'desc', ...extra },
        30,
        0
      );
      expect(page.content.map((row) => row.origin_id)).toEqual(
        Array.from({ length: 30 }, (_, i) => `own-${i + 1}`)
      );
      const list = captured.find((c) => shape.test(c.query) && !/candidate_set AS/.test(c.query));
      if (!list) throw new Error('stored-time listing did not issue a list query');
      const plan = await planOf(list, true);
      expectOrgBounded(plan);
      // An ordered scan stops after the page. Sorting the organization's
      // matches, or a stored-time scan of every organization, reads
      // thousands of rows first.
      expect(rowsRead(plan)).toBeGreaterThan(0);
      expect(rowsRead(plan)).toBeLessThanOrEqual(100);
    }
  );

  it('exact text search is bounded by an organization index', async () => {
    const captured: CapturedQuery[] = [];
    const result = await searchContentBySingleQuery(
      capturingClient(getTestDb(), captured),
      'plan-marker',
      { read_restrictions: [], organization_id: feedOrgId, sort_by: 'score', limit: 30 }
    );
    // A score search ranks every match without counting them.
    expect(result.total).toBeNull();
    expect(result.content).toHaveLength(30);
    expect(result.page.has_more).toBe(true);
    const search = captured.find((c) => /filtered_ids AS/.test(c.query));
    if (!search) throw new Error('search did not issue a filtered_ids query');
    const plan = await planOf(search);
    expectOrgBounded(plan);
    expect(plan.some((node) => node['Node Type'] === 'BitmapOr')).toBe(false);
  });

  it('estimates a search window from the rows it holds', async () => {
    // The planner ignores the expression statistics of a partial index, so
    // without whole-table statistics on the window expression it estimates
    // every window at the same default fraction of the organization. A
    // date-sorted search counts the rows its window holds.
    const searchWindow = async (minutes: number) => {
      const captured: CapturedQuery[] = [];
      const result = await searchContentBySingleQuery(
        capturingClient(getTestDb(), captured),
        'plan-marker',
        {
          read_restrictions: [],
          organization_id: feedOrgId,
          sort_by: 'date',
          limit: 30,
          since: new Date(Date.now() - minutes * 60_000).toISOString(),
        }
      );
      const search = captured.find((c) => /filtered_ids AS/.test(c.query));
      if (!search) throw new Error('search did not issue a filtered_ids query');
      const windowScans = (await planOf(search)).filter((node) =>
        /COALESCE\(.*occurred_at, .*created_at\) >=/.test(
          `${node['Index Cond'] ?? ''} ${node['Recheck Cond'] ?? ''} ${node.Filter ?? ''}`
        )
      );
      expect(windowScans.length).toBeGreaterThan(0);
      return {
        rows: result.total ?? 0,
        estimate: Math.max(...windowScans.map((node) => node['Plan Rows'] ?? 0)),
      };
    };
    const narrow = await searchWindow(80);
    const wide = await searchWindow(FEED_EVENTS + 1);
    expect(narrow.rows).toBeGreaterThan(0);
    expect(wide.rows).toBeGreaterThan(90 * narrow.rows);
    expect(wide.estimate).toBeGreaterThan(20 * narrow.estimate);
  });

  it('estimates a feed window from the rows it holds', async () => {
    // The window is one condition. Stated on occurred_at and again on the
    // recency key, it was estimated as two independent ones: their
    // selectivities multiplied, and a 1-day window on prod was estimated at
    // 138 rows and read 25,009.
    const captured: CapturedQuery[] = [];
    const page = await listContentInternal(
      capturingClient(getTestDb(), captured),
      {
        read_restrictions: [],
        organization_id: feedOrgId,
        sort_by: 'date',
        sort_order: 'desc',
        since: new Date(Date.now() - 2_000 * 60_000).toISOString(),
      },
      30,
      0
    );
    const total = page.total ?? 0;
    expect(total).toBeGreaterThan(1_900);
    const statements = captured.filter((c) =>
      /^\s*SELECT COUNT\(\*\) as total FROM current_event_records|candidate_set AS/.test(c.query)
    );
    expect(statements).toHaveLength(2);
    for (const statement of statements) {
      const windowScans = (await planOf(statement)).filter((node) =>
        node['Relation Name'] === 'events' &&
        /COALESCE\(.*occurred_at, .*created_at\) >=/.test(
          `${node['Index Cond'] ?? ''} ${node['Recheck Cond'] ?? ''} ${node.Filter ?? ''}`
        )
      );
      expect(windowScans.length).toBeGreaterThan(0);
      for (const node of windowScans) expect(node['Plan Rows']).toBeGreaterThan(total / 20);
    }
  });

  it('substring recall bounds scanned history when a globally common term is rare in scope', async () => {
    const captured: CapturedQuery[] = [];
    const options = {
      read_restrictions: [],
      organization_id: feedOrgId,
      sort_by: 'score' as const,
      limit: 30,
      include_total: false,
      approximate_candidate_search: true,
      query_embedding: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0),
    };
    const result = await searchContentBySingleQuery(capturingClient(getTestDb(), captured), 'corp', options);
    // 'corp' occurs inside a lexeme, so only substring recall can find these
    // rows. Keep the caller's hits without admitting foreign rows.
    expect(result.content.map((row) => row.origin_id).sort()).toEqual([
      'own-1', 'own-2', 'own-3', 'own-4',
    ]);
    const search = captured.find((c) => isPhraseLookup(c.query));
    if (!search) throw new Error('search did not issue a substring candidate query');
    const plan = await planOf(search, true);
    const substringScans = plan.filter((node) =>
      node['Relation Name'] === 'events' &&
      `${node.Filter ?? ''} ${node['Recheck Cond'] ?? ''} ${node['Index Cond'] ?? ''}`.includes('~~*')
    );
    expect(substringScans.length).toBeGreaterThan(0);
    for (const scan of substringScans) {
      const loops = scan['Actual Loops'] ?? 0;
      // Per-loop row averages are rounded; many mostly-empty probes can
      // report zero rows. Bound probe count as well as rows, including rechecks.
      expect(loops).toBeLessThanOrEqual(FEED_EVENTS);
      const examined = ((scan['Actual Rows'] ?? 0) + (scan['Rows Removed by Filter'] ?? 0)
        + (scan['Rows Removed by Index Recheck'] ?? 0)) * loops;
      expect(examined).toBeLessThanOrEqual(FEED_EVENTS);
    }

    // An occurrence window that holds the whole organization costs at most
    // one read of its own rows, which vector recall checks distance-index
    // candidates against. Text recall looks its candidates up; it never reads
    // the window, or the organization's history, to find them.
    const windowed: CapturedQuery[] = [];
    const inWindow = await searchContentBySingleQuery(capturingClient(getTestDb(), windowed), 'corp', {
      ...options,
      since: new Date(Date.now() - 2 * FEED_EVENTS * 60_000).toISOString(),
    });
    expect(inWindow.content.map((row) => row.id)).toEqual(result.content.map((row) => row.id));
    const recallRowsRead = async (statements: CapturedQuery[]) => {
      const recall = statements.find((c) => /search_candidates AS/.test(c.query));
      if (!recall) throw new Error('search did not issue a candidate query');
      return rowsRead(await planOf(recall, true, true));
    };
    expect(await recallRowsRead(windowed)).toBeLessThanOrEqual(await recallRowsRead(captured) + FEED_EVENTS);

    // A window that fits the exact-scoring scope finds its text candidates
    // among the rows it already read, not among the organization's matches,
    // and finds the same ones. 'corp' matches only through the substring arm,
    // 'plan-marker' through both text arms.
    const [edge] = await getTestDb()`
      SELECT occurred_at FROM events WHERE organization_id = ${feedOrgId} AND origin_id = 'own-30'`;
    const since = new Date(edge.occurred_at as string);
    const scope = 30;
    const recent = { ...options, since: since.toISOString() };
    const overScope: { query: string; statement: string; rows: number }[] = [];
    for (const query of ['corp', 'plan-marker']) {
      const statements: CapturedQuery[] = [];
      const inRecent = await searchContentBySingleQuery(capturingClient(getTestDb(), statements), query, recent);
      const exhaustive = await searchContentBySingleQuery(getTestDb(), query, {
        ...recent, approximate_candidate_search: false,
      });
      const ranked = (rows: typeof inRecent.content) =>
        rows.map(({ id, text_rank, combined_score }) => ({ id, text_rank, combined_score }));
      expect(inRecent.content).toHaveLength(query === 'corp' ? 4 : scope);
      expect(ranked(inRecent.content)).toEqual(ranked(exhaustive.content));
      if (query === 'corp') {
        expect(inRecent.content.map((row) => row.id)).toEqual(result.content
          .filter((row) => new Date(row.occurred_at as string) >= since).map((row) => row.id));
      }
      for (const statement of statements) {
        const kind = /search_candidates AS/.test(statement.query) ? 'recall'
          : isPhraseLookup(statement.query) ? 'substring' : null;
        if (!kind) continue;
        const rows = rowsRead(await planOf(statement, true, true));
        if (rows > scope) overScope.push({ query, statement: kind, rows });
      }
    }
    expect(overScope).toEqual([]);
  });

  it('answers a common word from the newest rows, and still finds one they do not hold', async () => {
    const sql = getTestDb();
    const [{ id: orgId }] = await sql`
      SELECT organization_id AS id FROM events WHERE origin_id = 'other-1'`;
    const search = async (query: string, organizationId = orgId as string) => {
      const captured: CapturedQuery[] = [];
      const result = await searchContentBySingleQuery(capturingClient(sql, captured), query, {
        read_restrictions: [],
        organization_id: organizationId,
        sort_by: 'score',
        limit: 5,
        approximate_candidate_search: true,
        query_embedding: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0),
      });
      expect(result.partial_recall).not.toBe(true);
      const lookup = captured.find((c) => isPhraseLookup(c.query))!;
      const candidates = await runBoundedRecallQuery(sql as unknown as DbClient, lookup.query, lookup.params);
      return { lookup, ids: candidates.map((row) => Number(row.id)) };
    };

    // Every row of this workspace holds the word, so the newest ones fill the
    // candidate limit and the index lookup never starts.
    const common = await search('xrarecorpz');
    const newest = await sql`SELECT id FROM events WHERE organization_id = ${orgId}
      ORDER BY id DESC LIMIT 200`;
    expect(common.ids).toEqual(newest.map((row) => Number(row.id)));
    const checked = (await planOf(common.lookup, true))
      .filter((node) => /payload_text ~~\*/.test(`${node.Filter} ${node['Recheck Cond']}`))
      .reduce((rows, node) => rows + Number(node['Actual Loops'])
        * (Number(node['Actual Rows']) + Number(node['Rows Removed by Filter'] ?? 0)), 0);
    expect(checked).toBeLessThanOrEqual(1_000);

    // The same word in a workspace that holds it once, inside a longer word.
    const rare = await createTestOrganization({ name: 'Common word held once' });
    const [held] = await sql`INSERT INTO events (organization_id, semantic_type, payload_text, occurred_at, origin_id)
      VALUES (${rare.id}, 'content', 'see (docs/Subxrarecorpzed.md)', now(), 'held-once') RETURNING id`;
    expect((await search('xrarecorpz', rare.id)).ids).toEqual([Number(held.id)]);
  });

  it('looks a phrase of common words up inside the workspace, and still finds it without that index', async () => {
    const sql = getTestDb();
    const org = await createTestOrganization({ name: 'Common words' });
    // Every row of every workspace holds both words. Two rows here hold the
    // phrase, one of them only across the ends of longer words.
    await sql`INSERT INTO events (organization_id, semantic_type, payload_text, occurred_at, origin_id)
      SELECT ${org.id}, 'content', 'feed plan row ' || g || ' plan-marker '
          || CASE g WHEN 7 THEN 'a marker feed' WHEN 9 THEN 'see (Submarker feeds/notes.md)' ELSE repeat('filler ', 40) END,
        now(), 'common-' || g
      FROM generate_series(1, 20000) g`;
    // Rows an index has not merged yet add to its cost, and how many there are
    // depends on what ran before. Merge them, so the plan does not.
    await sql`SELECT gin_clean_pending_list('idx_events_live_org_content_trgm')`;
    await sql`ANALYZE events`;
    const captured: CapturedQuery[] = [];
    const result = await searchContentBySingleQuery(capturingClient(sql, captured), 'marker feed', {
      read_restrictions: [],
      organization_id: org.id,
      sort_by: 'score',
      limit: 5,
      approximate_candidate_search: true,
      query_embedding: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0),
    });
    expect(result.partial_recall).not.toBe(true);
    const lookup = captured.find((c) => isPhraseLookup(c.query))!;
    // The planner settings hold for the lookup's own transaction only.
    const settings = captured[captured.indexOf(lookup) - 1].query;
    expect(settings).toContain('SET LOCAL parallel_setup_cost = 0');
    expect(await sql`SHOW parallel_setup_cost`).toEqual([{ parallel_setup_cost: '1000' }]);
    const expected = (await sql`SELECT id FROM events WHERE origin_id IN ('common-7', 'common-9') ORDER BY id DESC`)
      .map((row) => String(row.id));

    const run = (indexed: boolean) => sql.begin(async (tx) => {
      if (!indexed) await tx`DROP INDEX idx_events_live_org_content_trgm`;
      await tx.unsafe(settings);
      const params = lookup.params as never[];
      const ids = (await tx.unsafe(lookup.query, params)).map((row) => String(row.id));
      const plan = JSON.stringify(await tx.unsafe(`EXPLAIN (FORMAT JSON) ${lookup.query}`, params));
      throw Object.assign(new Error('rollback'), { ids, plan });
    }).catch((error) => {
      if (error.message !== 'rollback') throw error;
      return error as { ids: string[]; plan: string };
    });
    const indexed = await run(true);
    expect(indexed.plan).toContain('idx_events_live_org_content_trgm');
    expect(indexed.ids).toEqual(expected);
    // While the index is absent or still building, the search is only slower.
    expect((await run(false)).ids).toEqual(expected);
  });

  it('narrows a phrase by its inner words and checks the whole phrase before the candidate limit', async () => {
    const sql = getTestDb();
    const org = await createTestOrganization({ name: 'Selective phrase' });
    const core = 'Oriole %_ Meadow Quill';
    // Copied text can start and end inside a word.
    const query = 'pected the ' + core;
    await sql`INSERT INTO events (organization_id, semantic_type, payload_text, origin_id)
      VALUES (${org.id}, 'content', ${`They ins${query}ton`.toUpperCase()}, 'whole-phrase'),
        (${org.id}, 'content', ${query.replace('%_', 'any')}, 'wildcard')`;
    // More recent hits on the same words must not displace the one literal
    // match. The original can still enter from the phrase arm after the
    // full-text arm has filled with newer items.
    await sql`INSERT INTO events (organization_id, semantic_type, payload_text, origin_id)
      SELECT ${org.id}, 'content', ${core}, 'overlap-' || g FROM generate_series(1, 240) g`;
    // The seeded corpus repeats a few words in most rows, so set how many rows
    // the words are expected to match: few for the word index, many for trigrams.
    for (const [rows, route] of [
      [1_000, 'WHERE f.search_tsv @@ plainto_tsquery'],
      [1_000_000, 'WHERE f.payload_text ILIKE'],
    ] as const) {
      const captured: CapturedQuery[] = [];
      const client = capturingClient(sql, captured, text =>
        text.replace('SELECT c.reltuples', `SELECT ${rows}::real`));
      const result = await searchContentBySingleQuery(client, query, {
        read_restrictions: [],
        organization_id: org.id,
        sort_by: 'score',
        limit: 5,
        approximate_candidate_search: true,
        query_embedding: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0),
      });
      expect(result.content[0]?.origin_id).toBe('whole-phrase');
      const lookup = captured.find(c => isPhraseLookup(c.query))!;
      expect(lookup.query).toContain(route);
      expect(await runBoundedRecallQuery(sql, lookup.query, lookup.params)).toHaveLength(1);
    }
  });

  it.each([
    ['a tag', 'error in <CheckoutForm> component'],
    ['an entity', 'sales &amp; marketing'],
    ['a relative path', 'run ./scripts/deploy.sh staging now'],
    ['a bare link scheme', 'the https:// scheme'],
    ['non-breaking spaces', 'cobalt heron\u00a0quill lantern ridge'],
  ])('finds a phrase whose words full text reads differently: %s', async (_name, query) => {
    const sql = getTestDb();
    const org = await createTestOrganization({ name: 'Phrase parsing' });
    await createTestEvent({ organization_id: org.id, content: `Seen: ${query} today`, origin_id: 'exact' });
    const captured: CapturedQuery[] = [];
    const client = capturingClient(sql, captured, text =>
      text.replace('SELECT c.reltuples', 'SELECT 1000::real'));
    await searchContentBySingleQuery(client, query, {
      read_restrictions: [], organization_id: org.id, sort_by: 'score', approximate_candidate_search: true,
      query_embedding: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0),
    });
    const lookup = captured.find(c => isPhraseLookup(c.query))!;
    expect(await runBoundedRecallQuery(sql, lookup.query, lookup.params)).toHaveLength(1);
  });

  it('scans the phrase index once across workspaces, including later waves', async () => {
    const db = getTestDb();
    const orgs = await Promise.all(['A', 'B', 'C'].map(name =>
      createTestOrganization({ name: 'Shared phrase ' + name })));
    const query = 'the and for %_ where';
    for (const org of orgs) {
      await db`INSERT INTO events (organization_id, semantic_type, payload_text, origin_id)
        VALUES (${org.id}, 'content', ${query.toUpperCase()}, 'phrase-' || ${org.id}::text),
               (${org.id}, 'content', 'the and for XX where', 'wildcard')`;
    }
    const captured: CapturedQuery[] = [];
    const sql = capturingClient(db, captured);
    const shared = new FederatedPhrase(query, orgs.map(org => org.id));
    const run = async (org: typeof orgs[number]) => {
      const result = await searchContentBySingleQuery(sql, query, {
        read_restrictions: [],
        organization_id: org.id, sort_by: 'score', approximate_candidate_search: true,
        federatedPhrase: shared,
        query_embedding: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0),
      });
      expect(result.partial_recall).not.toBe(true);
      expect(result.content.map(row => row.origin_id)).toEqual(['phrase-' + org.id]);
    };
    await Promise.all(orgs.slice(0, 2).map(run));
    await run(orgs[2]);
    const scans = captured.filter(c => isPhraseLookup(c.query));
    expect(scans.length).toBe(1);
    expect(await runBoundedRecallQuery(sql, scans[0].query, scans[0].params)).toHaveLength(3);
  });

  it.each(['failure', 'timeout'])('preserves keyword and vector hits after a shared phrase %s', async (fault) => {
    const query = 'scarlet ptarmigan';
    const embedding = Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0);
    const orgs = await Promise.all(['A', 'B'].map(name =>
      createTestOrganization({ name: 'Phrase ' + fault + name })));
    const shared = new FederatedPhrase(query, orgs.map(org => org.id));
    const captured: CapturedQuery[] = [];
    const db = getTestDb();
    const sql = capturingClient(db, captured, substringFault(fault));
    for (const org of orgs) {
      await createTestEvent({ organization_id: org.id, content: query, origin_id: 'keyword' });
      const hit = await createTestEvent({ organization_id: org.id, content: 'flight', embedding, origin_id: 'vector' });
      // The ANN plan test seeds its own vector for every event.
      onTestFinished(async () => { await db`DELETE FROM event_embeddings WHERE event_id = ${hit.id}`; });
    }
    for (const org of orgs) {
      const result = await searchContentBySingleQuery(sql, query, {
        read_restrictions: [],
        organization_id: org.id, sort_by: 'score', approximate_candidate_search: true,
        federatedPhrase: shared, query_embedding: embedding,
      });
      expect(result.partial_recall).toBe(true);
      expect(result.content.map(row => row.origin_id).sort()).toEqual(['keyword', 'vector']);
    }
    expect(captured.filter(c => isPhraseLookup(c.query))).toHaveLength(1);
  });

  it('lets a workspace leave a shared phrase scan while request cancellation stops all waiters', async () => {
    const query = 'the and for where';
    const other = await createTestOrganization({ name: 'Phrase survivor' });
    await createTestEvent({ organization_id: other.id, content: query, origin_id: 'survivor' });
    for (const cancelRequest of [false, true]) {
      const request = new AbortController();
      const first = new AbortController();
      const cancelled = cancelRequest ? request : first;
      const reason = new Error('cancelled');
      const sql = capturingClient(getTestDb(), [], text => {
        if (isPhraseLookup(text)) cancelled.abort(reason);
        return text;
      });
      const shared = new FederatedPhrase(query, [feedOrgId, other.id], request.signal);
      const run = (organization_id: string, signal?: AbortSignal) =>
        searchContentBySingleQuery(sql, query, {
          read_restrictions: [],
          organization_id, sort_by: 'score', approximate_candidate_search: true, signal,
          federatedPhrase: shared, query_embedding: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0),
        });
      await expect(run(feedOrgId, first.signal)).rejects.toBe(reason);
      if (cancelRequest) {
        await expect(run(other.id)).rejects.toBe(request.signal.reason);
      } else {
        const result = await run(other.id);
        expect(result.partial_recall).not.toBe(true);
        expect(result.content.map(row => row.origin_id)).toEqual(['survivor']);
      }
    }
  });

  it('shares substring capacity across a burst without losing substring-only hits', async () => {
    const sql = capturingClient(getTestDb(), [], (query) =>
      query.replace(
        /WHERE ([a-z]+\.(?:payload_text ILIKE|search_tsv @@ plainto_tsquery))/g,
        'WHERE (SELECT pg_sleep(0.6)) IS NOT NULL AND $1'
      )
    );
    const results = await Promise.all(Array.from({ length: SUBSTRING_RECALL_SLOTS * 2 }, () =>
      searchContentBySingleQuery(sql, 'corp', {
        read_restrictions: [],
        organization_id: feedOrgId,
        sort_by: 'score',
        limit: 10,
        approximate_candidate_search: true,
        query_embedding: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0),
      })
    ));
    for (const result of results) {
      expect(result.partial_recall).not.toBe(true);
      expect(result.content.map((row) => row.origin_id).sort()).toEqual(['own-1', 'own-2', 'own-3', 'own-4']);
    }
  });

  it.each(['failure', 'timeout'])('returns keyword candidates after a scoped substring %s', async (fault) => {
    const sql = capturingClient(getTestDb(), [], substringFault(fault));
    // PostgreSQL fails only substring candidate generation. The keyword arm
    // can still find the scoped results for this query.
    const result = await searchContentBySingleQuery(sql, 'plan-marker', {
      read_restrictions: [],
      organization_id: feedOrgId,
      sort_by: 'score',
      limit: 5,
      approximate_candidate_search: true,
      query_embedding: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0),
    });
    expect(result.content).toHaveLength(5);
    expect(result.content.every((row) => row.origin_id.startsWith('own-'))).toBe(true);
    expect(result).toMatchObject({ partial_recall: true });
  });

  it('read_knowledge ranks a relevance search from a bounded pool', async () => {
    const reader = await createTestUser({ email: 'ranked-read-plan@example.com' });
    await addUserToOrganization(reader.id, feedOrgId, 'owner');
    const ctx: ToolContext = {
      organizationId: feedOrgId,
      userId: reader.id,
      memberRole: 'owner',
      isAuthenticated: true,
      tokenType: 'oauth',
      scopedToOrg: false,
      allowCrossOrg: true,
      scopes: ['mcp:read'],
    };
    const embedding = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
    const service = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ embeddings: [embedding], dimensions: 768 }));
    });
    await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));
    try {
      const address = service.address();
      if (!address || typeof address === 'string') throw new Error('embedding test server missing');
      const env = { EMBEDDINGS_SERVICE_URL: `http://127.0.0.1:${address.port}` } as Env;
      // Rows occur one minute apart, so the window holds about 3,000 of the
      // organization's 8,000 matches.
      const since = new Date(Date.now() - 3_000 * 60_000);
      const read = (extra: Record<string, unknown>) =>
        getContent(
          { query: 'plan-marker', limit: 100, since: since.toISOString(), ...extra } as never,
          env,
          ctx
        );

      // Only identical, overlapping reads share a Postgres scan. A new
      // workspace, a different page and a later read each need their own.
      const other = await createTestOrganization({ name: 'Other ranked reads' });
      await addUserToOrganization(reader.id, other.id, 'owner');
      const foreign = await createTestEvent({ organization_id: other.id, content: 'smallcorp' });
      const db = getDb() as unknown as postgres.Sql;
      const debug = db.options.debug;
      let scans = 0;
      db.options.debug = (_connection, text) => {
        if (isPhraseLookup(text)) scans++;
      };
      try {
        const result = await getTool('query_sdk')!.handler({
          title: 'Read matching pages',
          script: `export default async (_ctx, client) => {
            const page = async (offset, workspace = client) => {
              const r = await workspace.knowledge.read({ query: 'corp', limit: 2, offset });
              return r.content.map(row => row.id);
            };
            const other = await client.org(${JSON.stringify(other.slug)});
            const pages = await Promise.all([page(0), page(0), page(2), page(0, other)]);
            return [...pages, await page(0)];
          }`,
        }, env, { ...ctx, grantedOrganizationIds: [feedOrgId, other.id] }) as {
          success: boolean; return_value: number[][];
        };
        expect(result.success, JSON.stringify(result)).toBe(true);
        const [first, duplicate, next, separate, fresh] = result.return_value;
        expect(first).toHaveLength(2);
        expect(duplicate).toEqual(first);
        expect(fresh).toEqual(first);
        expect(new Set([...first, ...next]).size).toBe(4);
        expect(separate).toEqual([foreign.id]);
        expect(scans).toBe(4);
      } finally {
        db.options.debug = debug;
      }

      // Busy admission slots leave substring-only matches invisible. An empty
      // answer is refused, since it cannot say "no match". Surviving keyword
      // hits are returned and marked partial.
      await getTestDb().begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(${SUBSTRING_RECALL_LOCK_NAMESPACE}::int, slot)
          FROM generate_series(1, ${SUBSTRING_RECALL_SLOTS}::int) AS slots(slot)`;
        await expect(read({ query: 'corp', limit: 500 })).rejects.toMatchObject({
          code: 'UPSTREAM_UNAVAILABLE',
          httpStatus: 503,
          retryable: true,
        });
        // The web feed pages by offset and cannot show a partial state, so a
        // session read keeps the retryable failure even when rows survive.
        await expect(
          getContent(
            { query: 'xrarecorpz', limit: 50, since: since.toISOString() } as never,
            env,
            { ...ctx, tokenType: 'session' }
          )
        ).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE', httpStatus: 503, retryable: true });
        const partial = await read({ query: 'xrarecorpz', limit: 50 });
        expect(partial.content).toHaveLength(4);
        expect(partial.content.every((row) => row.origin_id.startsWith('own-'))).toBe(true);
        // Never the last page while an arm is missing.
        expect(partial.page.has_more).toBe(true);
        expect(partial.hints?.some((hint) => hint.startsWith('Search was partial'))).toBe(true);
        const markdown = formatToolResult('read_knowledge', partial, { includeRawJson: false });
        for (const hint of partial.hints ?? []) expect(markdown).toContain(hint);
      });
      const recovered = await read({ query: 'corp', limit: 500, include_total: false });
      expect(recovered.content.map((row) => row.origin_id).sort()).toEqual([
        'own-1', 'own-2', 'own-3', 'own-4',
      ]);
      expect(recovered.page.has_more).toBe(false);
      expect(recovered.hints?.some((hint) => hint.startsWith('Search was partial')) ?? false).toBe(false);

      // The timeout this guards needs millions of rows. What a test can hold
      // is its cause: the read must rank a bounded pool, not every match. Page
      // to the end and the pool is a fraction of the window's matches, with
      // each row inside the caller's organization and time filter, seen once.
      const seen = new Set<number>();
      let offset = 0;
      // The plain call: a relevance search never counts its matches.
      let page = await read({});
      const firstPage = page.content.map((row) => row.id);
      for (;;) {
        expect(page.total).toBeNull();
        for (const row of page.content) {
          expect(row.origin_id).toMatch(/^own-/);
          expect(new Date(row.occurred_at as string).getTime()).toBeGreaterThanOrEqual(since.getTime());
          expect(seen.has(row.id)).toBe(false);
          seen.add(row.id);
        }
        offset += 100;
        if (!page.page.has_more || offset >= 2_000) break;
        page = await read({ offset });
      }
      // More than one page, so the offset pages came from the same pool.
      expect(seen.size).toBeGreaterThan(100);
      expect(page.page.has_more).toBe(false);
      expect(seen.size).toBeLessThan(1_000);

      // It reads the same pool as an explicit opt-out, and asking it for the
      // count is an invalid argument.
      const declined = await read({ include_total: false });
      expect(declined.content.map((row) => row.id)).toEqual(firstPage);
      await expect(read({ limit: 10, include_total: true })).rejects.toMatchObject({ httpStatus: 400 });
      // A date-sorted search still counts every match in the window.
      const counted = await read({ limit: 10, sort_by: 'date', include_total: true });
      expect(counted.total).toBeGreaterThan(2_900);
      expect(counted.total).toBeLessThanOrEqual(3_000);
      // A chronological read still reaches the deep pages.
      const chronological = await read({ include_total: false, sort_by: 'date', sort_order: 'asc', offset: 2_500 });
      expect(chronological.content).toHaveLength(100);
    } finally {
      await new Promise<void>((resolve, reject) =>
        service.close((error) => (error ? reject(error) : resolve()))
      );
    }
  }, 120_000);

  it("agent-scoped recall reads the agent's rows, not the organization history", async () => {
    const sql = getTestDb();
    // A sliver of the organization carries the agent's memory scope. Recall
    // for that agent must find it without reading every live organization row.
    await sql`UPDATE events SET metadata = metadata || '{"agent_id":"plan-agent"}'::jsonb
      WHERE organization_id = ${feedOrgId} AND origin_id LIKE 'own-79__'`;
    await sql`ANALYZE events`;
    const captured: CapturedQuery[] = [];
    const result = await searchContentBySingleQuery(
      capturingClient(sql, captured),
      'plan-marker',
      {
        read_restrictions: [],
        organization_id: feedOrgId,
        agent_id: 'plan-agent',
        sort_by: 'score',
        limit: 30,
        include_total: false,
        approximate_candidate_search: true,
        query_embedding: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0),
      }
    );
    expect(result.content).toHaveLength(30);
    expect(result.content.every((row) => /^own-79\d\d$/.test(row.origin_id))).toBe(true);
    const search = captured.find((c) => /filtered_ids AS/.test(c.query));
    if (!search) throw new Error('agent recall did not issue a search query');
    const plan = await planOf(search, true, true);
    expectOrgBounded(plan);
    const examined = plan
      .filter((node) => node['Relation Name'] === 'events')
      .reduce((sum, node) => sum + ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)
        + (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 0), 0);
    // 100 agent rows plus the final page's lookups; the organization has 8,000.
    expect(examined).toBeLessThanOrEqual(500);
  });

  it('vector recall keeps its distance index with visibility and bookkeeping filters', async () => {
    const sql = getTestDb();
    const user = await createTestUser({ email: 'vector-plan@example.com' });
    const owner = await createTestUser({ email: 'vector-plan-owner@example.com' });
    await createTestConnectorDefinition({ key: 'vector-plan-source', name: 'Vector plan source' });
    const privateConnection = await createTestConnection({
      organization_id: feedOrgId,
      connector_key: 'vector-plan-source',
      created_by: owner.id,
      visibility: 'private',
      createDefaultFeed: false,
    });
    // Vary distances independently of organization/id order. Both organizations
    // share one ANN index, as in production. Over 600 nearer own rows are either
    // private or bookkeeping: filtering after the chunk cap loses visible hits.
    // The second component stays in [0.25, 0.75], so no event id (ids depend
    // on what ran earlier in this database) can round to an exact match.
    await sql`
      INSERT INTO event_embeddings (event_id, embedding_model, embedding)
      SELECT id, 'Xenova/bge-base-en-v1.5',
        (CASE WHEN organization_id = ${feedOrgId} AND
            (origin_id LIKE 'own-1%' OR origin_id LIKE 'own-2%')
          THEN '[1,0,0' || repeat(',0', 765) || ']'
          ELSE '[1,' || (sin(id * 0.731) * 0.25 + 0.5)::text || ',' ||
            (cos(id * 0.137) * 0.5)::text || repeat(',0', 765) || ']'
          END)::vector
      FROM events
    `;
    await sql`UPDATE events SET semantic_type = 'audit', origin_type = 'tool_invocation'
      WHERE organization_id = ${feedOrgId} AND origin_id LIKE 'own-1%'`;
    await sql`UPDATE events SET connection_id = ${privateConnection.id}
      WHERE organization_id = ${feedOrgId} AND origin_id LIKE 'own-2%'`;
    await sql`UPDATE events SET entity_ids = ARRAY(SELECT generate_series(1, 65)::bigint)
      WHERE organization_id = ${feedOrgId} AND origin_id = 'own-2'`;
    // One visible exact match; all other exact vectors belong to the excluded
    // private/audit rows. A high similarity floor must not make ANN read every
    // lower-scoring embedding in an attempt to fill its candidate limit.
    await sql`
      UPDATE event_embeddings SET embedding = ('[1' || repeat(',0', 767) || ']')::vector
      WHERE event_id = (SELECT id FROM events
        WHERE organization_id = ${feedOrgId} AND origin_id = 'own-3')
    `;
    await sql.begin(async (tx) => {
      await tx`SET LOCAL maintenance_work_mem = '512MB'`;
      await tx`REINDEX INDEX idx_events_embedding`;
    });
    await sql`ANALYZE event_embeddings`;
    await sql`ANALYZE events`;

    // Both ordinary and oversized private rows are exact vector matches.
    // Neither may reach the exact ranking.
    const exactMatch = await searchContentBySingleQuery(sql, '', {
      read_restrictions: [],
      organization_id: feedOrgId,
      visibility_scope: { organizationId: feedOrgId, userId: user.id },
      semantic_type: 'content',
      sort_by: 'score',
      query_embedding: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0),
      min_similarity: 1,
    });
    expect(exactMatch.content.map((row) => row.origin_id)).toEqual(['own-3']);

    const captured: CapturedQuery[] = [];
    const result = await searchContentBySingleQuery(
      capturingClient(sql, captured),
      'zz', // no text arms: every returned result must come from vector recall
      {
        read_restrictions: [],
        organization_id: feedOrgId,
        visibility_scope: { organizationId: feedOrgId, userId: user.id },
        exclude_internal_ops: true,
        exclude_recall_bookkeeping: true,
        sort_by: 'score',
        limit: 30,
        include_total: false,
        approximate_candidate_search: true,
        query_embedding: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0),
      }
    );
    expect(result.content).toHaveLength(30);
    expect(result.content.every((row) => row.origin_id.startsWith('own-') &&
      !row.origin_id.startsWith('own-1') && !row.origin_id.startsWith('own-2'))).toBe(true);
    const search = captured.find((c) => /search_candidates AS/.test(c.query));
    if (!search) throw new Error('search did not issue a candidate query');
    const plan = await planOf(search, true, true);
    expect(plan.some((node) => node['Index Name'] === 'idx_events_embedding')).toBe(true);
    const embeddingScans = plan.filter((node) => node['Relation Name'] === 'event_embeddings');
    expect(embeddingScans.some((node) => node['Node Type'] === 'Seq Scan')).toBe(false);

    const strictCapture: CapturedQuery[] = [];
    const strict = await searchContentBySingleQuery(capturingClient(sql, strictCapture), '', {
      read_restrictions: [],
      organization_id: feedOrgId,
      visibility_scope: { organizationId: feedOrgId, userId: user.id },
      exclude_internal_ops: true,
      exclude_recall_bookkeeping: true,
      sort_by: 'score',
      limit: 30,
      include_total: false,
      approximate_candidate_search: true,
      query_embedding: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0),
      min_similarity: 1,
    });
    expect(strict.content.map((row) => row.origin_id)).toEqual(['own-3']);
    const strictQuery = strictCapture.find((c) => /search_candidates AS/.test(c.query));
    if (!strictQuery) throw new Error('strict recall did not issue a candidate query');
    const strictPlan = await planOf(strictQuery, true, true);
    const strictScans = strictPlan.filter((node) => node['Index Name'] === 'idx_events_embedding');
    expect(strictScans.some((node) => (node['Actual Loops'] ?? 0) > 0)).toBe(true);
    // Every embedding has the requested model. Index candidates should only
    // be filtered by visibility, never exhaust the probe to find enough rows
    // above the similarity floor; lower distances already sort first.
    expect(strictScans.reduce((sum, node) => sum +
      (node['Rows Removed by Filter'] ?? 0) * (node['Actual Loops'] ?? 0), 0)).toBe(0);

    // A tiny eligible scope must not depend on landing in the nearest global
    // IVFFlat lists. Its vectors are farther away than the unrelated history.
    // Private and audit rows make the organization large, while only 24 rows
    // are eligible: the decision must use the same visibility filters as recall.
    const tinyOrg = await createTestOrganization({ name: 'Small Vector Plan Org' });
    const hiddenConnection = await createTestConnection({
      organization_id: tinyOrg.id,
      connector_key: 'vector-plan-source',
      created_by: owner.id,
      visibility: 'private',
      createDefaultFeed: false,
    });
    await sql`
      WITH inserted AS (
        INSERT INTO events (organization_id, semantic_type, origin_type, connection_id, payload_text, origin_id)
        SELECT ${tinyOrg.id}, CASE WHEN g > 6024 THEN 'audit' ELSE 'content' END,
          CASE WHEN g > 6024 THEN 'tool_invocation' ELSE NULL END,
          CASE WHEN g BETWEEN 25 AND 6024 THEN ${hiddenConnection.id}::bigint ELSE NULL END,
          'small scope row ' || g, 'small-' || g
        FROM generate_series(1, 12024) AS g
        RETURNING id, origin_id
      )
      INSERT INTO event_embeddings (event_id, embedding_model, embedding)
      SELECT id, 'Xenova/bge-base-en-v1.5',
        ('[' || (0.4 + substring(origin_id FROM 7)::int * 0.005)::text || ',1,0' || repeat(',0', 765) || ']')::vector
      FROM inserted
    `;
    const smallOptions = {
      read_restrictions: [],
      organization_id: tinyOrg.id,
      visibility_scope: { organizationId: tinyOrg.id, userId: user.id },
      exclude_internal_ops: true,
      exclude_recall_bookkeeping: true,
      sort_by: 'score' as const,
      limit: 10,
      include_total: false,
      query_embedding: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0),
    };
    const exact = await searchContentBySingleQuery(sql, '', smallOptions);
    const smallCapture: CapturedQuery[] = [];
    const approximate = await searchContentBySingleQuery(capturingClient(sql, smallCapture), '', {
      read_restrictions: [],
      ...smallOptions,
      approximate_candidate_search: true,
    });
    expect(exact.content).toHaveLength(10);
    expect(approximate.content.map((row) => row.id)).toEqual(exact.content.map((row) => row.id));
    const smallQuery = smallCapture.find((c) => /search_candidates AS/.test(c.query));
    if (!smallQuery) throw new Error('small scope did not issue a recall query');
    const smallPlan = await planOf(smallQuery, true, true);
    // No global vector scan should execute for a small eligible scope.
    expect(smallPlan.filter((node) => node['Index Name'] === 'idx_events_embedding')
      .every((node) => node['Actual Loops'] === 0)).toBe(true);
  }, 120_000);

  it('windowed vector recall checks distance-index candidates against the window, not by key', async () => {
    const sql = getTestDb();
    const user = await createTestUser({ email: 'window-vector-plan@example.com' });
    const windowOrg = await createTestOrganization({ name: 'Window Vector Plan Org' });
    // 4,500 rows from the last two days, past the exact scope limit, and
    // 3,000 older rows that sit nearer the query. Walking the distance index
    // meets every older row before the window's nearest ones.
    await sql`
      WITH inserted AS (
        INSERT INTO events (organization_id, semantic_type, payload_text, occurred_at, origin_id)
        SELECT ${windowOrg.id}, 'content', 'window plan row ' || g,
          CASE WHEN g <= 4500 THEN now() - g * interval '30 seconds'
            ELSE now() - interval '30 days' - g * interval '1 minute' END,
          'window-' || g
        FROM generate_series(1, 7500) AS g
        RETURNING id, origin_id
      )
      INSERT INTO event_embeddings (event_id, embedding_model, embedding)
      SELECT id, 'Xenova/bge-base-en-v1.5',
        ('[1,' || (CASE WHEN n <= 4500 THEN 0.2 + n * 0.00005 ELSE 0.01 + n * 0.000001 END)::text
          || ',0' || repeat(',0', 765) || ']')::vector
      FROM (SELECT id, substring(origin_id FROM 8)::int AS n FROM inserted) rows
    `;
    await sql.begin(async (tx) => {
      await tx`SET LOCAL maintenance_work_mem = '512MB'`;
      await tx`REINDEX INDEX idx_events_embedding`;
    });
    await sql`ANALYZE event_embeddings`;
    await sql`ANALYZE events`;

    const options = {
      read_restrictions: [],
      organization_id: windowOrg.id,
      visibility_scope: { organizationId: windowOrg.id, userId: user.id },
      sort_by: 'score' as const,
      limit: 10,
      include_total: false,
      query_embedding: Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0),
    };
    const recall = async (window: { since?: string }) => {
      const exact = await searchContentBySingleQuery(sql, '', { ...options, ...window });
      const captured: CapturedQuery[] = [];
      const approximate = await searchContentBySingleQuery(capturingClient(sql, captured), '', {
        ...options,
        ...window,
        approximate_candidate_search: true,
      });
      expect(approximate.content).toHaveLength(10);
      expect(approximate.content.map((row) => row.id)).toEqual(exact.content.map((row) => row.id));
      const statement = captured.find((c) => /search_candidates AS/.test(c.query));
      if (!statement) throw new Error('recall did not issue a candidate query');
      const plan = await planOf(statement, true, true);
      return {
        ids: approximate.content.map((row) => row.origin_id),
        keyLookups: plan.filter((node) => node['Index Name'] === 'event_pkey')
          .reduce((sum, node) => sum + (node['Actual Loops'] ?? 0), 0),
        largestScopeRead: Math.max(...plan.filter((node) => node['Node Type'] === 'CTE Scan')
          .map((node) => node['Actual Rows'] ?? 0)),
      };
    };

    const windowed = await recall({ since: new Date(Date.now() - 3 * 86_400_000).toISOString() });
    expect(windowed.ids).toEqual(Array.from({ length: 10 }, (_, i) => `window-${i + 1}`));
    // Looking candidates up by key would cost one lookup per older row passed.
    expect(windowed.keyLookups).toBeLessThan(3_000);

    // Without a window, recall still probes at most 4,097 scope rows.
    const unwindowed = await recall({});
    expect(unwindowed.ids).toEqual(Array.from({ length: 10 }, (_, i) => `window-${4501 + i}`));
    expect(unwindowed.largestScopeRead).toBeLessThanOrEqual(4_097);
  }, 120_000);

  it('reports older rows it did not check for text the trigram index cannot hold', async () => {
    const sql = getTestDb();
    const org = await createTestOrganization({ name: 'No trigrams' });
    const insert = async (text: string, daysAgo: number) => {
      const [row] = await sql`INSERT INTO events (organization_id, semantic_type, payload_text, occurred_at, origin_id)
        VALUES (${org.id}, 'content', ${text}, now() - (${daysAgo} * interval '1 day'), ${text}) RETURNING id`;
      return Number(row.id);
    };
    const fill = (count: number, prefix: string) => sql`
      INSERT INTO events (organization_id, semantic_type, payload_text, occurred_at, origin_id)
      SELECT ${org.id}, 'content', 'заметка' || g, now() - interval '1 day', ${prefix} || g FROM generate_series(1, ${count}::int) g`;
    const embedding = Array.from({ length: 768 }, (_, i) => i === 0 ? 1 : 0);
    const search = async (query: string, window: { since?: string; until?: string } = {}) => {
      const captured: CapturedQuery[] = [];
      const result = await searchContentBySingleQuery(capturingClient(sql, captured), query, {
        read_restrictions: [],
        organization_id: org.id,
        sort_by: 'score',
        limit: 5,
        approximate_candidate_search: true,
        query_embedding: embedding,
        federatedPhrase: new FederatedPhrase(query, [org.id, feedOrgId]),
        ...window,
      });
      let checked = 0;
      for (const lookup of captured.filter((c) => c.query.includes('payload_text ILIKE') && !c.query.includes('result_set'))) {
        checked += (await planOf(lookup, true))
          .filter((node) => /payload_text ~~\*/.test(`${node.Filter} ${node['Recheck Cond']}`))
          .reduce((rows, node) => rows + Number(node['Actual Loops'])
            * (Number(node['Actual Rows']) + Number(node['Rows Removed by Filter'] ?? 0)
              + Number(node['Rows Removed by Index Recheck'] ?? 0)), 0);
      }
      return { ids: result.content.map((row) => Number(row.id)), partial: result.partial_recall === true, checked };
    };
    const daysAgo = (count: number) => new Date(Date.now() - count * 86_400_000).toISOString();
    const oldWindow = { since: daysAgo(500), until: daysAgo(300) };

    // No locale makes trigrams of symbols. Whether letters beyond ASCII have them
    // depends on the cluster: not in production's C locale, but in a UTF-8 one.
    const [{ unindexed }] = await sql<{ unindexed: boolean }[]>`SELECT show_trgm('同模板') = '{}' AS unindexed`;

    // `合同模板` is inside a longer word, so only the literal check can find it.
    // `протокол` is a whole word, which the word index finds.
    const oldest = await insert('旧版合同模板在此 протокол 🟩🟨🟪', 400);
    await fill(50_000, 'fill-a-');
    for (const query of ['🟩🟨🟪', '合同模板']) {
      expect(await search(query), query).toMatchObject({ ids: [oldest], partial: false });
    }

    // Past the size read whole, only the newest rows are, and the search says so.
    await fill(100_000, 'fill-b-');
    const newest = await insert('新版合同编号在此 субдоговоры 5月合同编 🟥🟦🟧', 0);
    // A lone ASCII digit at the start makes no trigram either.
    for (const query of ['🟥🟦🟧', '合同编号', 'договор', '5月合同']) {
      const { ids, partial, checked } = await search(query);
      expect.soft({ ids, partial }, query).toEqual({
        ids: [newest],
        partial: unindexed || query === '🟥🟦🟧',
      });
      expect.soft(checked, query).toBeGreaterThan(0);
      expect.soft(checked, query).toBeLessThanOrEqual(40_000);
    }
    expect(await search('🟩🟨🟪')).toMatchObject({ ids: [], partial: true });
    expect(await search('合同模板')).toMatchObject({ ids: unindexed ? [] : [oldest], partial: unindexed });
    expect((await search('протокол')).ids).toEqual([oldest]);
    // A window small enough to read whole finds the old row and is complete.
    for (const query of ['🟩🟨🟪', '合同模板']) {
      expect(await search(query, oldWindow), query).toMatchObject({ ids: [oldest], partial: false });
    }
    // The newest matches alone fill the arm, so no older row could change the answer.
    expect((await search('аметк')).partial).toBe(false);

    // search_memory passes the gap on instead of presenting a finished search.
    const user = await createTestUser();
    await addUserToOrganization(user.id, org.id, 'owner');
    const ctx: ToolContext = {
      organizationId: org.id,
      userId: user.id,
      memberRole: 'owner',
      isAuthenticated: true,
      tokenType: 'oauth',
      scopedToOrg: true,
      allowCrossOrg: false,
      scopes: ['mcp:read'],
    };
    const recall = { query_embedding: embedding, include_content: true };
    const missed = await searchMemory({ query: '🟩🟨🟪', ...recall }, {} as Env, ctx);
    expect(missed).toMatchObject({ coverage: { status: 'partial' }, discovery_status: 'discovering' });
    expect(missed.suggestion).toContain('since');
    const found = await searchMemory({ query: '🟥🟦🟧', ...recall }, {} as Env, ctx);
    expect(found.content?.map((row) => row.id)).toEqual([newest]);
    expect(found.coverage?.status).toBe('partial');
  }, 120_000);
});
