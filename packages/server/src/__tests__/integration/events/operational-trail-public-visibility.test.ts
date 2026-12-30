/**
 * Integration test: a public workspace publishes its knowledge, not its
 * operational trail. Operation cards (connector operation runs, approvals,
 * suggestions) and notifications are events too, and an anonymous visitor of
 * market.lobu.ai saw them listed as "Recent Knowledge" — "send_message —
 * completed", "Action "navigate" needs approval …".
 *
 * Readers outside the workspace (anonymous, or signed in without membership)
 * must not get those rows from any read path: the public page bootstrap and
 * its counts, get_content list / exact-ID / query reads (the public REST
 * search), and search_memory recall. Members keep seeing them.
 *
 * The same boundary covers the `change` kind, which the platform writes about
 * how a workspace is run. A signed-out reader could list every "Entity
 * updated", config and lifecycle row of a public workspace and read each
 * `lobu apply` receipt with the manifest it carries. Some of those rows are
 * about member records, which these readers are refused: "Entity updated:
 * name" carried a member's old and new name and a link row named the member's
 * record. What a member saves as knowledge stays public, although every save
 * is bound to its author's member record.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { createNotificationForUsers, deleteNotification } from '../../../notifications/service';
import type { Env } from '../../../index';
import { buildPublicPageModel } from '../../../public-pages';
import { buildClientSDK } from '../../../sandbox/client-sdk';
import { getContent } from '../../../tools/get_content';
import type { ToolContext } from '../../../tools/registry';
import { resolvePath } from '../../../tools/resolve_path';
import { search } from '../../../tools/search';
import { searchContentByText } from '../../../utils/content-search';
import { getEnvFromProcess } from '../../../utils/env';
import { recordLifecycleEvent } from '../../../utils/insert-event';
import { ensureMemberEntity } from '../../../utils/member-entity';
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
  ownerToolContext,
  seedSystemEntityTypes,
} from '../../setup/test-fixtures';

const QUERY = 'warehouse';

describe('operational trail > public-read exclusion', () => {
  let org: Awaited<ReturnType<typeof createTestOrganization>>;
  let alice: Awaited<ReturnType<typeof createTestUser>>;
  let outsider: Awaited<ReturnType<typeof createTestUser>>;
  let entity: Awaited<ReturnType<typeof createTestEntity>>;
  let knowledgeId: number;
  let deletedNotificationId: number;
  let operationCardId: number;
  let approvalNoticeId: number;
  let unboundOperationCardId: number;
  let trailIds: number[];
  let opsChangeIds: number[];
  let memberSavedNoteId: number;
  let memberChangeId: number;

  function anonymousCtx(): ToolContext {
    return {
      organizationId: org.id,
      userId: null,
      memberRole: null,
      isAuthenticated: false,
      tokenType: 'anonymous',
      scopedToOrg: true,
      allowCrossOrg: false,
    } as ToolContext;
  }

  function outsiderCtx(): ToolContext {
    return {
      organizationId: org.id,
      userId: outsider.id,
      memberRole: null,
      isAuthenticated: true,
      tokenType: 'oauth',
      scopedToOrg: true,
      allowCrossOrg: false,
      scopes: ['mcp:read'],
    } as ToolContext;
  }

  function memberCtx(): ToolContext {
    return {
      organizationId: org.id,
      userId: alice.id,
      memberRole: 'member',
      isAuthenticated: true,
      tokenType: 'oauth',
      scopedToOrg: false,
      allowCrossOrg: true,
      scopes: ['mcp:read'],
    } as ToolContext;
  }

  const publicReaders = [
    ['anonymous', () => anonymousCtx()],
    ['signed-in non-member', () => outsiderCtx()],
  ] as const;

  async function listIds(ctx: ToolContext, args: Record<string, unknown> = {}) {
    const result = await getContent(
      { limit: 100, sort_by: 'date', sort_order: 'desc', ...args } as never,
      {} as never,
      ctx
    );
    return new Set(result.content.map((c) => c.id));
  }

  async function bootstrap(ctx: ToolContext, path = `/${org.slug}`) {
    const result = await resolvePath(
      { path, include_bootstrap: true } as never,
      {} as never,
      ctx
    );
    const boot = result.bootstrap as {
      total_content?: number;
      recent_content?: Array<{ id: number }>;
    };
    return {
      total: boot.total_content ?? 0,
      ids: new Set((boot.recent_content ?? []).map((c) => c.id)),
    };
  }

  beforeAll(async () => {
    await initWorkspaceProvider();
    await cleanupTestDatabase();
    await seedSystemEntityTypes();

    org = await createTestOrganization({ name: 'Operational Trail Org', visibility: 'public' });
    alice = await createTestUser({ email: 'alice-operational-trail@example.com' });
    await addUserToOrganization(alice.id, org.id, 'member');
    outsider = await createTestUser({ email: 'outsider-operational-trail@example.com' });

    entity = await createTestEntity({ name: 'Warehouse Market', organization_id: org.id });

    knowledgeId = (
      await createTestEvent({
        organization_id: org.id,
        entity_id: entity.id,
        title: 'Warehouse rents rose 4% in Q3',
        content: 'Warehouse rents rose 4% quarter over quarter.',
        semantic_type: 'note',
      })
    ).id;

    // The shape a connector operation run leaves behind: an interactive card.
    operationCardId = (
      await createTestEvent({
        organization_id: org.id,
        entity_id: entity.id,
        title: 'send_message — completed (warehouse digest)',
        content: 'warehouse digest sent',
        semantic_type: 'operation',
      })
    ).id;

    // An approval request delivered to a member's inbox.
    approvalNoticeId = (
      await createTestEvent({
        organization_id: org.id,
        entity_id: entity.id,
        title: 'Action "navigate" needs approval (warehouse portal)',
        content: 'warehouse portal navigation needs approval',
        semantic_type: 'connector_operation_approval',
      })
    ).id;

    // Unbound card (no entity): reachable only through org-wide reads.
    unboundOperationCardId = (
      await createTestEvent({
        organization_id: org.id,
        title: 'evaluate — rejected (warehouse scrape)',
        content: 'warehouse scrape rejected',
        semantic_type: 'operation',
      })
    ).id;

    // A notification whose only recipient deleted it: the inbox row is gone,
    // the event stays (append-only), and it must stay private.
    const notification = await createNotificationForUsers([alice.id], {
      organizationId: org.id,
      type: 'generic',
      title: 'Warehouse lease renewal reminder',
      body: 'warehouse lease renewal is due',
      entityIds: [entity.id],
    });
    deletedNotificationId = notification.eventId!;
    expect(await deleteNotification(org.id, alice.id, deletedNotificationId)).toBe(true);

    // An Automation receipt. Public readers were seeing these as recent
    // knowledge ("Automation applied 0 new + 1 updated").
    const changeSetId = (
      await createTestEvent({
        organization_id: org.id,
        entity_id: entity.id,
        title: 'Automation applied 0 new + 1 updated',
        content: 'warehouse run created 0 and updated 1 entities.',
        semantic_type: 'change_set',
      })
    ).id;

    trailIds = [
      operationCardId,
      approvalNoticeId,
      unboundOperationCardId,
      deletedNotificationId,
      changeSetId,
    ];

    const sql = getTestDb();
    await sql`
      UPDATE events SET interaction_type = 'approval', interaction_status = 'completed'
      WHERE id IN ${sql([operationCardId, unboundOperationCardId])}
    `;
    await sql`
      INSERT INTO notification_targets (event_id, user_id) VALUES (${approvalNoticeId}, ${alice.id})
    `;

    // The platform change log, written by the product's own writers: a
    // member's record edited and linked through the SDK (the edit row names
    // the member, the link row names the member's record), an edit to a
    // record these readers can open, the config row for the new relationship
    // type, and a lifecycle row that has no record link at all, only the
    // member's name in its title.
    const ownerUser = await createTestUser({ email: 'owner-operational-trail@example.com' });
    await addUserToOrganization(ownerUser.id, org.id, 'owner');
    await ensureMemberEntity({
      organizationId: org.id,
      userId: alice.id,
      name: 'Alice Warehouse',
      email: 'alice-operational-trail@example.com',
      role: 'member',
    });
    const [memberRecord] = await sql<{ id: number }[]>`
      SELECT e.id FROM entities e JOIN entity_types et ON et.id = e.entity_type_id
      WHERE e.organization_id = ${org.id} AND et.slug = '$member' AND e.deleted_at IS NULL
    `;
    const memberRecordId = Number(memberRecord.id);
    const owner = buildClientSDK(
      { ...ownerToolContext(org.id, ownerUser.id), tokenType: 'session' },
      {} as Env
    );
    await owner.entities.update({ entity_id: memberRecordId, name: 'Alice Warehouse Lead' });
    await owner.entities.update({ entity_id: entity.id, content: 'Warehouse market overview' });
    await owner.entitySchema.createRelType({ slug: 'managed_by', name: 'Managed by' });
    await owner.entities.link({
      from_entity_id: entity.id,
      to_entity_id: memberRecordId,
      relationship_type_slug: 'managed_by',
    });
    await recordLifecycleEvent(
      {
        organizationId: org.id,
        entityType: 'member',
        op: 'created',
        entityId: alice.id,
        summary: 'Member "Alice Warehouse" added',
      },
      sql
    );
    const changeLog = await sql<{ id: number; event_type: string; category: string | null }[]>`
      SELECT id, metadata->>'_lobu_event_type' AS event_type, metadata->>'category' AS category
      FROM events
      WHERE organization_id = ${org.id} AND metadata ? '_lobu_event_type'
      ORDER BY id
    `;
    expect(changeLog.map((row) => row.event_type)).toEqual(
      expect.arrayContaining([
        'entity.updated',
        'relationship.linked',
        'relationship-type.created',
        'member.created',
      ])
    );
    memberChangeId = Number(changeLog.find((row) => row.event_type === 'entity.updated')!.id);
    // Config and lifecycle rows stay out of a member's default list; members
    // reach them with an explicit semantic_type filter.
    const isOps = (row: { category: string | null }) =>
      row.category === 'config' || row.category === 'lifecycle';
    opsChangeIds = changeLog.filter(isOps).map((row) => Number(row.id));
    trailIds.push(...changeLog.filter((row) => !isOps(row)).map((row) => Number(row.id)));

    // `change` rows that the change-log writer did not write, so they carry no
    // stamp: the `lobu apply` receipt, a feed auto-pause, and an edit row in
    // the shape written before the stamp existed.
    const deploymentReceiptId = (
      await createTestEvent({
        organization_id: org.id,
        title: 'Deployment 1a2b3c4d — 0 created, 1 updated, 0 deleted',
        content: 'warehouse manifest applied',
        semantic_type: 'change',
        origin_type: 'deployment',
        metadata: { category: 'deployment', apply_id: 'apl_1a2b3c4d5e6f', status: 'succeeded' },
      })
    ).id;
    const unstampedEditId = (
      await createTestEvent({
        organization_id: org.id,
        entity_id: entity.id,
        title: 'Entity updated: canonical_domain',
        content: 'warehouse canonical_domain changed',
        semantic_type: 'change',
        metadata: {
          changes: { canonical_domain: { old: 'old.example.test', new: 'new.example.test' } },
        },
      })
    ).id;
    const feedConnection = await createTestConnection({
      organization_id: org.id, connector_key: 'warehouse', createDefaultFeed: false,
    });
    const [pausedFeed] = await sql<{ id: number }[]>`
      INSERT INTO feeds (organization_id, connection_id, feed_key, status)
      VALUES (${org.id}, ${feedConnection.id}, 'listings', 'paused') RETURNING id
    `;
    const feedAutoPauseId = (
      await createTestEvent({
        organization_id: org.id,
        title: 'Feed auto-paused after 20 consecutive failures: warehouse listings',
        content: 'warehouse listings feed auto-paused',
        semantic_type: 'change',
        origin_type: 'feed_updated',
        metadata: { category: 'lifecycle', entity_type: 'feed', op: 'updated', entity_id: String(pausedFeed.id) },
      })
    ).id;
    trailIds.push(deploymentReceiptId, unstampedEditId);
    opsChangeIds.push(feedAutoPauseId);

    // What the member saves is knowledge, and the save is bound to her record.
    const member = buildClientSDK(
      { ...ownerToolContext(org.id, alice.id), memberRole: 'member', tokenType: 'session' },
      {} as Env
    );
    const saved = (await member.knowledge.save({
      entity_ids: [entity.id],
      parent_event_id: memberChangeId,
      title: 'Warehouse vacancy fell to 3%',
      content: 'Warehouse vacancy fell to 3% in the north zone.',
    })) as { id: number };
    memberSavedNoteId = Number(saved.id);
    const [savedRow] = await sql<{ bound: boolean }[]>`
      SELECT ${memberRecordId} = ANY(entity_ids) AS bound FROM events WHERE id = ${memberSavedNoteId}
    `;
    expect(savedRow.bound).toBe(true);

    // `change` is also a built-in kind a member can save. It goes with the
    // rest of the kind: members read it, readers outside do not.
    const savedChange = (await member.knowledge.save({
      entity_ids: [entity.id],
      semantic_type: 'change',
      title: 'Warehouse lease terms changed',
      content: 'Warehouse lease terms changed to a five year minimum.',
    })) as { id: number };
    trailIds.push(Number(savedChange.id));
  });

  function expectKnowledgeOnly(ids: Set<number>) {
    expect(ids.has(knowledgeId)).toBe(true);
    expect(ids.has(memberSavedNoteId)).toBe(true);
    for (const id of [...trailIds, ...opsChangeIds]) expect(ids.has(id)).toBe(false);
  }

  it('member sees the operational trail (list, bootstrap)', async () => {
    const ids = await listIds(memberCtx());
    expect(ids.has(knowledgeId)).toBe(true);
    for (const id of trailIds) expect(ids.has(id)).toBe(true);

    const changes = await listIds(memberCtx(), { semantic_type: ['change'] });
    expect(opsChangeIds).toHaveLength(3);
    for (const id of opsChangeIds) expect(changes.has(id)).toBe(true);

    const boot = await bootstrap(memberCtx());
    expect(trailIds.some((id) => boot.ids.has(id))).toBe(true);
    expect(boot.total).toBe(trailIds.length + 2);
  });

  it.each(publicReaders)('%s org-home bootstrap lists and counts knowledge only', async (_, ctx) => {
    const boot = await bootstrap(ctx());
    expectKnowledgeOnly(boot.ids);
    expect(boot.total).toBe(2);
  });

  it.each(publicReaders)('%s entity-page bootstrap lists and counts knowledge only', async (_, ctx) => {
    const boot = await bootstrap(ctx(), `/${org.slug}/${entity.entity_type}/${entity.name.toLowerCase().replace(/\s+/g, '-')}`);
    expectKnowledgeOnly(boot.ids);
    expect(boot.total).toBe(2);
  });

  it.each(publicReaders)('%s get_content org-wide list excludes the trail', async (_, ctx) => {
    expectKnowledgeOnly(await listIds(ctx()));
  });

  it.each(publicReaders)('%s get_content entity list excludes the trail', async (_, ctx) => {
    expectKnowledgeOnly(await listIds(ctx(), { entity_id: entity.id }));
  });

  it.each(publicReaders)('%s exact-ID read excludes the trail', async (_, ctx) => {
    expectKnowledgeOnly(
      await listIds(ctx(), { content_ids: [knowledgeId, memberSavedNoteId, ...opsChangeIds, ...trailIds] })
    );
  });

  it.each(publicReaders)('%s query read (public REST search) excludes the trail', async (_, ctx) => {
    expectKnowledgeOnly(await listIds(ctx(), { query: QUERY }));
  });

  it.each(publicReaders)('%s cannot read a hidden change through reply context', async (_, ctx) => {
    for (const args of [
      { content_ids: [memberSavedNoteId] },
      { sort_by: 'date' },
      { sort_by: 'score' },
      { query: QUERY },
      { include_superseded: true, entity_id: entity.id },
    ]) {
      const result = await getContent({ limit: 100, ...args } as never, {} as Env, ctx());
      const note = result.content.find((item) => item.id === memberSavedNoteId);
      expect(note).toBeDefined();
      expect(note!.parent_context).toBeNull();
      expect(JSON.stringify(result.content)).not.toContain('Alice Warehouse');
    }
  });

  it('keeps readable parent context for a workspace member', async () => {
    const result = await getContent(
      { content_ids: [memberSavedNoteId] } as never, {} as Env, memberCtx()
    );
    const [parent] = await getTestDb()`SELECT title, payload_text FROM events WHERE id = ${memberChangeId}`;
    expect(result.content[0].parent_context).toMatchObject({ title: parent.title });
    expect(result.content[0].parent_context!.text_content).toContain(
      String(parent.payload_text).slice(0, 200)
    );
  });

  it.each(publicReaders)('%s cannot lift the boundary with a semantic_type filter', async (_, ctx) => {
    const ids = await listIds(ctx(), { semantic_type: ['operation', 'connector_operation_approval', 'change'] });
    for (const id of [...trailIds, ...opsChangeIds]) expect(ids.has(id)).toBe(false);
  });

  it.each(publicReaders)('%s search_memory recall excludes the trail', async (_, ctx) => {
    const result = await search(
      { query: QUERY, include_content: true, content_limit: 50 } as never,
      {} as never,
      ctx()
    );
    const ids = new Set((result.content ?? []).map((c) => c.id));
    for (const id of [...trailIds, ...opsChangeIds]) expect(ids.has(id)).toBe(false);
  });

  it('search path honours exclude_operational_trail', async () => {
    const all = await searchContentByText(QUERY, { read_restrictions: [], organization_id: org.id });
    const allIds = all.content.map((r) => Number(r.id));
    expect(allIds).toContain(operationCardId);

    const filtered = await searchContentByText(QUERY, {
      read_restrictions: [],
      organization_id: org.id,
      exclude_operational_trail: true,
    });
    const ids = filtered.content.map((r) => Number(r.id));
    expect(ids).toContain(knowledgeId);
    for (const id of [...trailIds, ...opsChangeIds]) expect(ids).not.toContain(id);
  });

  it.each([
    ['workspace home', () => `/${org.slug}`],
    ['entity page', () => `/${org.slug}/${entity.entity_type}/warehouse-market`],
  ])('rendered public %s (HTML and bootstrap JSON) carries knowledge only', async (_, path) => {
    const model = await buildPublicPageModel(
      path(),
      getEnvFromProcess(),
      `https://app.example.test${path()}`
    );
    expect(model?.status).toBe(200);
    // Everything the anonymous visitor receives: rendered HTML plus the
    // serialized window.__LOBU_PUBLIC_BOOTSTRAP__ payload.
    const served = `${model?.bodyHtml}\n${JSON.stringify(model?.bootstrap)}`;
    expect(served).toContain('Warehouse rents rose 4% in Q3');
    for (const leaked of [
      'send_message',
      'needs approval',
      'evaluate — rejected',
      'Automation applied',
      'Entity updated',
      'Relationship linked',
      'Member "Alice',
      'Deployment 1a2b3c4d',
      'Feed auto-paused',
      'lease terms changed',
    ]) {
      expect(served).not.toContain(leaked);
    }
  });

  it('applies the boundary to connected parent and root context in list and search reads', async () => {
    await createTestConnectorDefinition({ key: 'context-test', name: 'Context test' });
    const connection = await createTestConnection({
      organization_id: org.id,
      connector_key: 'context-test',
    });
    const root = await createTestEvent({
      organization_id: org.id,
      connection_id: connection.id,
      semantic_type: 'change',
      title: 'Threadcontext private change',
      content: 'Threadcontext private edited value',
    });
    const reply = await createTestEvent({
      organization_id: org.id,
      connection_id: connection.id,
      semantic_type: 'note',
      title: 'Threadcontext public reply',
      content: 'Threadcontext public reply body',
    });
    const descendant = await createTestEvent({
      organization_id: org.id,
      connection_id: connection.id,
      semantic_type: 'note',
      title: 'Threadcontext public descendant',
      content: 'Threadcontext public descendant body',
    });
    const sql = getTestDb();
    await sql`UPDATE events SET origin_parent_id = ${root.origin_id} WHERE id = ${reply.id}`;
    await sql`UPDATE events SET origin_parent_id = ${reply.origin_id} WHERE id = ${descendant.id}`;

    for (const query of [undefined, 'threadcontext']) {
      const read = (ctx: ToolContext, limit = 100) =>
        getContent({
          query,
          connection_ids: [connection.id],
          semantic_type: 'note',
          sort_by: 'date',
          sort_order: 'desc',
          limit,
        } as never, {} as Env, ctx);
      const member = await read(memberCtx());
      expect(member.content.find((item) => item.id === reply.id)!.parent_context).toMatchObject({
        title: 'Threadcontext private change',
        text_content: 'Threadcontext private edited value',
      });
      const outside = await read(anonymousCtx());
      expect(outside.content.find((item) => item.id === reply.id)!.parent_context).toBeNull();
      expect(outside.content.find((item) => item.id === descendant.id)!.root_context).toBeNull();
      expect(JSON.stringify(outside.content)).not.toContain('Threadcontext private');
      const page = await read(anonymousCtx(), 1);
      expect(page.content[0].id).toBe(descendant.id);
      expect(page.content[0].parent_context).toMatchObject({ title: 'Threadcontext public reply' });
      expect(page.content[0].root_context).toMatchObject({ title: 'Threadcontext public reply' });
    }
  });
});
