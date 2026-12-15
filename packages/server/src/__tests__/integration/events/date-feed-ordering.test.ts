/**
 * Integration test: chronological feed ordering is NULL- and future-safe.
 *
 * Prod bug (reported on /activity): the newest-first event feed pinned a
 * 9-day-old suggestion card to the top and then a wall of recurring Google
 * Calendar instances dated 30 years in the future. Two root causes:
 *
 *  1. NULL occurred_at. Postgres `ORDER BY occurred_at DESC` defaults to NULLS
 *     FIRST, so an event whose source timestamp was never recorded sorts as
 *     the newest regardless of age. The orderings now key on the EFFECTIVE
 *     occurrence time — COALESCE(occurred_at, created_at) — which is exactly
 *     what the API already surfaced for such rows, and the keyset cursor uses
 *     the same key so NULL rows stay reachable across pages.
 *  2. Future-dated events. A recurring series expanded a year ahead has
 *     `occurred_at > now()`, which is a scheduled item, not "activity", and it
 *     monopolized the first page. The chronological list now excludes
 *     not-yet-occurred events unless the caller explicitly asks for a future
 *     window via an `until` past now (or an `after` cursor past now).
 *
 * This file pins both: future events are absent from the default feed, NULL
 * occurred_at rows still surface but rank by their record time, an explicit
 * future `until` re-includes future events, and cursor pagination stays
 * consistent.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { pgBigintArray } from '../../../db/client';
import { getAccountContent, getContent } from '../../../tools/get_content';
import type { ToolContext } from '../../../tools/registry';
import { saveContent } from '../../../tools/save_content';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestConnection,
  createTestConnectorDefinition,
  createTestEntity,
  createTestEvent,
  createTestOrganization,
  createTestUser,
  seedSystemEntityTypes,
} from '../../setup/test-fixtures';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe('getContent > chronological feed ordering (NULL + future occurred_at)', () => {
  let org: Awaited<ReturnType<typeof createTestOrganization>>;
  let user: Awaited<ReturnType<typeof createTestUser>>;
  let entity: Awaited<ReturnType<typeof createTestEntity>>;

  let futureFarId: number;
  let futureNearId: number;
  let recentId: number;
  let yesterdayId: number;
  let oldId: number;
  let nullOccurredId: number;

  let entityFutureId: number;
  let entityRecentId: number;
  let facetId: number;

  function ctx(): ToolContext {
    return {
      organizationId: org.id,
      userId: user.id,
      memberRole: 'owner',
      isAuthenticated: true,
      tokenType: 'oauth',
      scopedToOrg: false,
      allowCrossOrg: true,
      scopes: ['mcp:read'],
    } as ToolContext;
  }

  async function insertNullOccurredEvent(opts: {
    organization_id: string;
    title: string;
    created_at: Date;
  }): Promise<number> {
    const sql = getTestDb();
    const rows = await sql`
      INSERT INTO events (organization_id, entity_ids, origin_id, title, payload_type,
                          payload_text, semantic_type, occurred_at, connector_key, created_at)
      VALUES (${opts.organization_id}, ${pgBigintArray([])}::bigint[],
              'null-occurred-' || floor(random() * 1000000)::int, ${opts.title}, 'text',
              ${opts.title}, 'content', NULL, 'test.connector', ${opts.created_at})
      RETURNING id
    `;
    return Number(rows[0].id);
  }

  beforeAll(async () => {
    await initWorkspaceProvider();
    await cleanupTestDatabase();
    await seedSystemEntityTypes();

    org = await createTestOrganization({ name: 'Date Feed Ordering Org' });
    user = await createTestUser({ email: 'date-feed-order@example.com' });
    await addUserToOrganization(user.id, org.id, 'owner');
    entity = await createTestEntity({
      name: 'Date Feed Ordering Entity',
      organization_id: org.id,
    });

    const now = Date.now();

    futureFarId = (
      await createTestEvent({
        organization_id: org.id,
        entity_ids: [],
        title: 'future far',
        content: 'far future recurring instance',
        occurred_at: new Date(now + 30 * DAY),
      })
    ).id;
    futureNearId = (
      await createTestEvent({
        organization_id: org.id,
        entity_ids: [],
        title: 'future near',
        content: 'later today',
        occurred_at: new Date(now + 2 * HOUR),
      })
    ).id;
    recentId = (
      await createTestEvent({
        organization_id: org.id,
        entity_ids: [],
        title: 'recent',
        content: 'an hour ago',
        occurred_at: new Date(now - HOUR),
      })
    ).id;
    yesterdayId = (
      await createTestEvent({
        organization_id: org.id,
        entity_ids: [],
        title: 'yesterday',
        content: 'a day ago',
        occurred_at: new Date(now - 26 * HOUR),
      })
    ).id;
    oldId = (
      await createTestEvent({
        organization_id: org.id,
        entity_ids: [],
        title: 'old',
        content: 'sixty days ago',
        occurred_at: new Date(now - 60 * DAY),
      })
    ).id;
    nullOccurredId = await insertNullOccurredEvent({
      organization_id: org.id,
      title: 'null occurred at',
      // A NULL occurred_at row ranks by its record time (COALESCE with
      // created_at). Pin it to 3 days ago so it sorts between `yesterday` and
      // `old` deterministically instead of at the top (the prod bug) or
      // dependent on insert order.
      created_at: new Date(now - 3 * DAY),
    });

    // Entity-scoped set, to pin the guard on the entity-link branch too.
    entityFutureId = (
      await createTestEvent({
        organization_id: org.id,
        entity_id: entity.id,
        title: 'entity future',
        content: 'entity-scoped future instance',
        occurred_at: new Date(now + 7 * DAY),
      })
    ).id;
    entityRecentId = (
      await createTestEvent({
        organization_id: org.id,
        entity_id: entity.id,
        title: 'entity recent',
        content: 'entity-scoped recent event',
        occurred_at: new Date(now - HOUR),
      })
    ).id;

    // Classify one future-dated and one recent event with the same facet, to
    // pin the classification-stats aggregate to the SAME future guard as the
    // list: the distribution over a wider set than the rows it labels is wrong.
    const sql = getTestDb();
    const [facet] = await sql<{ id: number }[]>`
      INSERT INTO classify_facet (organization_id, slug, name, attribute_key, status,
                                  created_by, entity_ids, attribute_values, min_similarity)
      VALUES (${org.id}, 'order-kind', 'Order kind', 'order_kind', 'active', ${user.id},
              ARRAY[]::bigint[], ${sql.json({ alpha: { description: 'A', examples: [] } })}, 0.7)
      RETURNING id
    `;
    facetId = Number(facet.id);
    for (const eventId of [futureFarId, recentId]) {
      await sql`
        INSERT INTO event_classifications (event_id, classifier_id, automation_id, run_id,
                                           "values", confidences, source, is_manual)
        VALUES (${eventId}, ${facetId}, NULL, NULL, ${'{alpha}'}::text[],
                ${sql.json({ alpha: 1 })}, 'user', true)
      `;
    }
  });

  it('default newest-first feed excludes future events and ranks NULL occurred_at by record time', async () => {
    const result = await getContent(
      { sort_by: 'date', sort_order: 'desc', limit: 100 } as never,
      {} as never,
      ctx()
    );
    const ids = result.content.map((item) => Number(item.id));
    const titles = result.content.map((item) => item.title);

    // Future-dated rows are not "activity" — excluded entirely.
    expect(ids).not.toContain(futureFarId);
    expect(ids).not.toContain(futureNearId);
    expect(ids).not.toContain(entityFutureId);

    // The NULL occurred_at row must still surface (real activity whose source
    // timestamp was never recorded) and rank by its record time (3 days ago),
    // not pin itself to the top of the feed.
    expect(ids).toContain(nullOccurredId);
    const nullIndex = titles.indexOf('null occurred at');
    expect(nullIndex).toBeGreaterThan(titles.indexOf('yesterday'));
    expect(nullIndex).toBeLessThan(titles.indexOf('old'));

    // Order is newest-first for dated rows.
    expect(titles.indexOf('recent')).toBeLessThan(titles.indexOf('yesterday'));
    expect(titles.indexOf('yesterday')).toBeLessThan(titles.indexOf('old'));
  });

  it('an explicit future `until` re-includes future-dated events, newest first', async () => {
    const until = new Date(Date.now() + 40 * DAY).toISOString().slice(0, 10);
    const result = await getContent(
      { sort_by: 'date', sort_order: 'desc', limit: 100, until } as never,
      {} as never,
      ctx()
    );
    const ids = result.content.map((item) => Number(item.id));
    const titles = result.content.map((item) => item.title);

    expect(ids).toContain(futureFarId);
    expect(ids).toContain(futureNearId);
    // Future events rank as the newest now that they are in scope.
    expect(titles.indexOf('future far')).toBeLessThan(titles.indexOf('recent'));
    expect(titles.indexOf('future near')).toBeLessThan(titles.indexOf('recent'));
  });

  it('cursor pagination walks every non-future event exactly once', async () => {
    const collected: number[] = [];
    let beforeOccurredAt: string | null = null;
    let beforeId: number | null = null;

    for (let page = 0; page < 10; page++) {
      const result = await getContent(
        {
          sort_by: 'date',
          sort_order: 'desc',
          limit: 2,
          ...(beforeOccurredAt != null && beforeId != null
            ? { before_occurred_at: beforeOccurredAt, before_id: beforeId }
            : {}),
        } as never,
        {} as never,
        ctx()
      );
      for (const item of result.content) collected.push(Number(item.id));
      if (!result.page.has_older) break;
      const last = result.content[result.content.length - 1];
      beforeOccurredAt = last.occurred_at;
      beforeId = Number(last.id);
    }

    // The full walk is exactly the dated events + the NULL row (ranked by its
    // record time), no future row, and no duplicate (cursor drift would
    // duplicate or drop a row).
    expect(new Set(collected)).toEqual(
      new Set([recentId, yesterdayId, oldId, nullOccurredId, entityRecentId])
    );
    expect(collected).toHaveLength(5);
    expect(collected).not.toContain(futureFarId);
    expect(collected).not.toContain(futureNearId);
    expect(collected).not.toContain(entityFutureId);
  });

  it('entity-scoped feeds apply the same future guard', async () => {
    const result = await getContent(
      { entity_id: entity.id, sort_by: 'date', sort_order: 'desc', limit: 100 } as never,
      {} as never,
      ctx()
    );
    const ids = result.content.map((item) => Number(item.id));
    expect(ids).toContain(entityRecentId);
    expect(ids).not.toContain(entityFutureId);
  });

  it('classification stats apply the same future guard as the list', async () => {
    // The list excludes future-dated rows; the filter-chip distribution must
    // label the SAME set. `order-kind` is classified on the future row and the
    // recent row — a distribution over a wider set would count 2.
    const result = await getContent(
      {
        sort_by: 'date',
        sort_order: 'desc',
        limit: 100,
        include_classification: 'summary',
        classification_filters: { 'order-kind': ['alpha'] },
      } as never,
      {} as never,
      ctx()
    );

    const ids = result.content.map((item) => Number(item.id));
    expect(ids).toContain(recentId);
    expect(ids).not.toContain(futureFarId);

    const alpha = result.classification_stats?.['order-kind']?.['alpha'];
    expect(alpha).toBe(1);
  });
});

/**
 * `until` names either a calendar day or an instant. A date-only value or a
 * day alias includes the whole UTC day; a datetime bounds at exactly that
 * instant. Widening a datetime to the end of its day let a read "as of noon"
 * admit the afternoon's events. Every read shape that parses the bound is
 * covered: the chronological list, text search, and the handler-parsed
 * superseded and entity score reads.
 */
describe('getContent > a datetime `until` bounds at its instant', () => {
  let org: Awaited<ReturnType<typeof createTestOrganization>>;
  let user: Awaited<ReturnType<typeof createTestUser>>;
  let entity: Awaited<ReturnType<typeof createTestEntity>>;
  const ids: Record<'morning' | 'noon' | 'evening' | 'nextDay', number> = {
    morning: 0,
    noon: 0,
    evening: 0,
    nextDay: 0,
  };

  function ctx(): ToolContext {
    return {
      organizationId: org.id,
      userId: user.id,
      memberRole: 'owner',
      isAuthenticated: true,
      tokenType: 'oauth',
      scopedToOrg: false,
      allowCrossOrg: true,
      scopes: ['mcp:read'],
    } as ToolContext;
  }

  beforeAll(async () => {
    org = await createTestOrganization({ name: 'Until Bound Org' });
    user = await createTestUser({ email: 'until-bound@example.com' });
    await addUserToOrganization(user.id, org.id, 'owner');
    entity = await createTestEntity({ name: 'Until Bound Entity', organization_id: org.id });

    // A fixed past day, so whether two events share a UTC day never depends
    // on when the suite runs.
    const at = {
      morning: '2024-03-15T09:00:00.000Z',
      noon: '2024-03-15T12:00:00.000Z',
      evening: '2024-03-15T18:00:00.000Z',
      nextDay: '2024-03-16T09:00:00.000Z',
    } as const;
    for (const key of Object.keys(at) as Array<keyof typeof at>) {
      ids[key] = (
        await createTestEvent({
          organization_id: org.id,
          entity_id: entity.id,
          title: `ledger ${key}`,
          content: `quarterly ledger reconciliation ${key}`,
          occurred_at: new Date(at[key]),
        })
      ).id;
    }
  });

  const shapes = [
    ['the chronological list', { sort_by: 'date', sort_order: 'desc' }],
    ['text search', { query: 'ledger reconciliation' }],
    ['the superseded read', { include_superseded: true }],
    ['the entity score read', { sort_by: 'score' }],
  ] as const;

  async function read(shape: Record<string, unknown>, range: Record<string, string>) {
    const result = await getContent(
      { entity_id: entity.id, limit: 100, ...shape, ...range } as never,
      {} as never,
      ctx()
    );
    return new Set(result.content.map((item) => Number(item.id)));
  }

  it.each(shapes)('%s stops a datetime `until` at that instant', async (_name, shape) => {
    for (const until of ['2024-03-15T12:00:00.000Z', '2024-03-15T14:00:00+02:00']) {
      expect(await read(shape, { until })).toEqual(new Set([ids.morning, ids.noon]));
    }
  });

  it.each(shapes)('%s keeps the whole day for a date-only `until`', async (_name, shape) => {
    expect(await read(shape, { until: '2024-03-15' })).toEqual(
      new Set([ids.morning, ids.noon, ids.evening])
    );
  });

  it.each(shapes)('%s starts a datetime `since` at that instant', async (_name, shape) => {
    expect(
      await read(shape, { since: '2024-03-15T12:00:00.000Z', until: '2024-03-15' })
    ).toEqual(new Set([ids.noon, ids.evening]));
  });
});

/**
 * `sort_by: "created"` lists by when Lobu stored each row. A poll for new
 * memories reads the newest page: under date order a memory saved last about
 * something that happened a month ago sorts below that page and is never seen.
 * An edit stores a new version, so an edited memory lists as new.
 */
describe('getContent > sort_by=created lists by stored time', () => {
  let org: Awaited<ReturnType<typeof createTestOrganization>>;
  let user: Awaited<ReturnType<typeof createTestUser>>;
  const ids = { first: 0, second: 0, backdated: 0 };
  let firstOccurredAt: Date;

  function ctx(): ToolContext {
    return {
      organizationId: org.id,
      userId: user.id,
      memberRole: 'owner',
      isAuthenticated: true,
      tokenType: 'oauth',
      scopedToOrg: false,
      allowCrossOrg: true,
      scopes: ['mcp:read', 'mcp:write'],
    } as ToolContext;
  }

  async function save(title: string, occurredAt: Date, supersedes?: number): Promise<number> {
    const result = await saveContent(
      {
        semantic_type: 'note',
        title,
        content: `${title} stored-order fixture`,
        occurred_at: occurredAt.toISOString(),
        ...(supersedes ? { supersedes_event_id: supersedes } : {}),
      } as never,
      {} as never,
      ctx()
    );
    return Number(result.id);
  }

  async function list(args: Record<string, unknown>): Promise<number[]> {
    const result = await getContent(
      { semantic_type: ['note'], limit: 50, ...args } as never,
      {} as never,
      ctx()
    );
    return result.content.map((item) => Number(item.id));
  }

  beforeAll(async () => {
    await initWorkspaceProvider();
    await seedSystemEntityTypes();
    org = await createTestOrganization({ name: 'Stored Order Org' });
    user = await createTestUser({ email: 'stored-order@example.com' });
    await addUserToOrganization(user.id, org.id, 'owner');

    const now = Date.now();
    firstOccurredAt = new Date(now - 3 * HOUR);
    ids.first = await save('first', firstOccurredAt);
    ids.second = await save('second', new Date(now - 2 * HOUR));
    // Saved last, about something that happened a month ago.
    ids.backdated = await save('backdated', new Date(now - 30 * DAY));
  });

  it('puts a backdated memory saved last first, where date order puts it last', async () => {
    expect(await list({ sort_by: 'created', sort_order: 'desc' })).toEqual([
      ids.backdated,
      ids.second,
      ids.first,
    ]);
    expect(await list({ sort_by: 'date', sort_order: 'desc' })).toEqual([
      ids.second,
      ids.first,
      ids.backdated,
    ]);
    // The poll's page is cut after ordering, with or without the exact total.
    expect(await list({ sort_by: 'created', limit: 1 })).toEqual([ids.backdated]);
    expect(await list({ sort_by: 'created', limit: 1, include_total: false })).toEqual([
      ids.backdated,
    ]);
    expect(await list({ sort_by: 'created', limit: 1, offset: 1 })).toEqual([ids.second]);
  });

  it('reverses with sort_order asc', async () => {
    expect(await list({ sort_by: 'created', sort_order: 'asc' })).toEqual([
      ids.first,
      ids.second,
      ids.backdated,
    ]);
  });

  it('lists an edited memory as new', async () => {
    // The edit keeps the original occurred_at; only its stored version is new.
    const edited = await save('first, edited', firstOccurredAt, ids.first);
    expect(await list({ sort_by: 'created', sort_order: 'desc' })).toEqual([
      edited,
      ids.backdated,
      ids.second,
    ]);
    expect(await list({ sort_by: 'date', sort_order: 'desc' })).toEqual([
      ids.second,
      edited,
      ids.backdated,
    ]);
  });

  // Each of these reads orders by something other than stored time, so it
  // refuses the combination instead of silently answering in another order.
  it.each([
    ['query', { query: 'stored-order fixture' }],
    ['content_ids', { content_ids: [1] }],
    ['before_occurred_at', { before_occurred_at: '2024-01-01T00:00:00.000Z', before_id: 1 }],
    ['after_occurred_at', { after_occurred_at: '2024-01-01T00:00:00.000Z', after_id: 1 }],
    ['include_superseded', { include_superseded: true }],
    ['automation_id', { automation_id: 1 }],
    ['indexing_status', { indexing_status: 'pending', agent_id: 'stored-order-agent' }],
    ['view', { view: 'changes', automation_id: 1 }],
    ['record', { record: { type: 'stored-order-type', key: 'stored-order-key' } }],
  ])('rejects sort_by=created with %s', async (field, args) => {
    const read = getContent({ sort_by: 'created', ...args } as never, {} as never, ctx());
    await expect(read).rejects.toMatchObject({ httpStatus: 400 });
    await expect(read).rejects.toThrow(
      new RegExp(`sort_by=created cannot be combined with .*\\b${field}\\b`)
    );
  });

  it('rejects sort_by=created on personal MCP activity', async () => {
    await expect(
      getAccountContent(
        { sort_by: 'created', client_ids: ['stored-order-client'], mcp_activity_id: 'stored-order' },
        {} as never,
        { ...ctx(), organizationId: null } as never
      )
    ).rejects.toMatchObject({ httpStatus: 400 });
  });
});

/**
 * `saved_only` lists only memories save_content wrote. A poll for new memories
 * reads the newest page with no kind filter, so connector items that share a
 * memory kind, change-log rows and tool-call audit rows stored after a memory
 * must not push it off the page.
 */
describe('getContent > saved_only lists memories save_content wrote', () => {
  let org: Awaited<ReturnType<typeof createTestOrganization>>;
  let user: Awaited<ReturnType<typeof createTestUser>>;
  const saved: number[] = [];
  const others: number[] = [];
  let recordId: number;

  function ctx(): ToolContext {
    return {
      organizationId: org.id,
      userId: user.id,
      memberRole: 'owner',
      isAuthenticated: true,
      tokenType: 'oauth',
      scopedToOrg: false,
      allowCrossOrg: true,
      scopes: ['mcp:read', 'mcp:write'],
    } as ToolContext;
  }

  async function list(args: Record<string, unknown>): Promise<number[]> {
    const result = await getContent({ limit: 50, ...args } as never, {} as never, ctx());
    return result.content.map((item) => Number(item.id));
  }

  beforeAll(async () => {
    await initWorkspaceProvider();
    await seedSystemEntityTypes();
    org = await createTestOrganization({ name: 'Saved Only Org' });
    user = await createTestUser({ email: 'saved-only@example.com' });
    await addUserToOrganization(user.id, org.id, 'owner');
    const connector = await createTestConnectorDefinition({ key: 'saved_only_source', name: 'Saved Only Source' });
    const connection = await createTestConnection({
      organization_id: org.id,
      connector_key: connector.key,
    });

    // Every row links to one record, so an entity read sees all of them.
    recordId = (await createTestEntity({ name: 'Saved Only Record', organization_id: org.id })).id;

    const now = Date.now();
    for (const [title, kind] of [['saved note', 'note'], ['saved decision', 'decision']] as const) {
      const result = await saveContent(
        {
          semantic_type: kind,
          title,
          content: `${title} saved-only fixture`,
          entity_ids: [recordId],
        } as never,
        {} as never,
        ctx()
      );
      saved.unshift(Number(result.id));
    }
    // Stored after both memories (about something a day ago): a connector
    // item using a memory kind, a change-log row and a tool-call audit row,
    // none of them saved memories.
    const storedAfter = Date.now();
    const later = (seconds: number) => new Date(storedAfter + seconds * 1000);
    for (const [i, row] of [
      { connection_id: connection.id, semantic_type: 'note', origin_id: 'saved-only-item-1' },
      { semantic_type: 'change', origin_id: 'change_saved_only_1' },
      { semantic_type: 'audit', origin_id: 'tool_invocation:save_memory:saved-only' },
    ].entries()) {
      const event = await createTestEvent({
        organization_id: org.id,
        title: `not a memory ${i}`,
        content: 'saved-only fixture',
        created_at: later(i + 1),
        occurred_at: new Date(now - DAY),
        entity_ids: [recordId],
        ...row,
      });
      others.push(Number(event.id));
    }

    // One memory and the connector item share a classification, for the
    // classification-filtered listing branch.
    const sql = getTestDb();
    const [facet] = await sql<{ id: number }[]>`
      INSERT INTO classify_facet (organization_id, slug, name, attribute_key, status,
                                  created_by, entity_ids, attribute_values, min_similarity)
      VALUES (${org.id}, 'saved-kind', 'Saved kind', 'saved_kind', 'active', ${user.id},
              ARRAY[]::bigint[], ${sql.json({ alpha: { description: 'A', examples: [] } })}, 0.7)
      RETURNING id
    `;
    for (const eventId of [saved[0], others[0]]) {
      await sql`
        INSERT INTO event_classifications (event_id, classifier_id, automation_id, run_id,
                                           "values", confidences, source, is_manual)
        VALUES (${eventId}, ${Number(facet.id)}, NULL, NULL, ${'{alpha}'}::text[],
                ${sql.json({ alpha: 1 })}, 'user', true)
      `;
    }
  });

  it('leaves out connector items, change-log rows and audit rows stored after a memory', async () => {
    // Without the filter the newer rows come first and fill a small page.
    const unfiltered = await list({ sort_by: 'created' });
    expect(unfiltered.slice(0, 3).sort()).toEqual([...others].sort());

    expect(await list({ saved_only: true, sort_by: 'created', include_total: false })).toEqual(saved);
    expect(await list({ saved_only: true, sort_by: 'created', limit: 1 })).toEqual([saved[0]]);
    expect(await list({ saved_only: true, sort_by: 'date' })).toEqual(saved);
  });

  it('applies on the classification-filtered listing', async () => {
    const classified = { classification_filters: { 'saved-kind': ['alpha'] } };
    expect((await list({ ...classified, sort_by: 'created' })).sort()).toEqual(
      [saved[0], others[0]].sort()
    );
    expect(await list({ ...classified, saved_only: true, sort_by: 'created' })).toEqual([saved[0]]);
  });

  it('applies on the entity score read, which has its own filter builder', async () => {
    const entityRead = { entity_id: recordId, sort_by: 'score' };
    expect((await list(entityRead)).sort()).toEqual([...saved, ...others].sort());
    expect((await list({ ...entityRead, saved_only: true })).sort()).toEqual([...saved].sort());
    expect(
      (await list({ ...entityRead, saved_only: true, include_total: false })).sort()
    ).toEqual([...saved].sort());
  });

  it.each([
    ['query', { query: 'saved-only fixture' }],
    ['content_ids', { content_ids: [1] }],
    ['include_superseded', { include_superseded: true }],
    ['automation_id', { automation_id: 1 }],
  ])('rejects saved_only with %s', async (field, args) => {
    const read = getContent({ saved_only: true, ...args } as never, {} as never, ctx());
    await expect(read).rejects.toMatchObject({ httpStatus: 400 });
    await expect(read).rejects.toThrow(new RegExp(`saved_only cannot be combined with .*\\b${field}\\b`));
  });
});
