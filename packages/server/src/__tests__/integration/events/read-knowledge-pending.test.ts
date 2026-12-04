import { beforeAll, describe, expect, it } from 'vitest';
import { getContent } from '../../../tools/get_content';
import type { ToolContext } from '../../../tools/registry';
import { getConfiguredEmbeddingModel } from '../../../utils/embeddings';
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
} from '../../setup/test-fixtures';

describe('read_knowledge pending indexing filter', () => {
  let ctx: ToolContext;
  let entityId: number;
  const env = {} as Parameters<typeof getContent>[1];
  const model = getConfiguredEmbeddingModel();
  const pending = { indexing_status: 'pending' as const, agent_id: 'test-index-agent' };

  beforeAll(async () => {
    await initWorkspaceProvider();
    await cleanupTestDatabase();
    const org = await createTestOrganization({ name: 'Pending reads' });
    const owner = await createTestUser({ email: 'pending-owner@example.test' });
    await addUserToOrganization(owner.id, org.id, 'owner');
    ctx = {
      organizationId: org.id,
      userId: owner.id,
      memberRole: 'owner',
      tokenType: 'oauth',
      scopes: ['mcp:read'],
      isAuthenticated: true,
    } as ToolContext;
    entityId = (await createTestEntity({ name: 'Index subject', organization_id: org.id })).id;
  });

  it('rejects incompatible reads and keeps MCP read scope checks', async () => {
    for (const invalid of [
      { automation_id: 1 },
      { view: 'changes' as const, automation_id: 1 },
      { record: { type: 'example', key: 'example' } },
      { include_superseded: true },
      { query: 'keyword' },
      { sort_by: 'score' as const },
      { agent_id: '   ', entity_id: entityId },
    ]) {
      await expect(getContent({ ...pending, ...invalid }, env, ctx))
        .rejects.toMatchObject({ httpStatus: 400 });
    }
    await expect(getContent(pending, env, { ...ctx, scopes: [] }))
      .rejects.toMatchObject({ httpStatus: 403 });
  });

  it('reports retryable 503 until the current model has reconciled', async () => {
    const db = getTestDb();
    await db`DELETE FROM event_embedding_reconcile WHERE embedding_model = ${model}`;
    await db`
      INSERT INTO event_embedding_reconcile (embedding_model, completed_at)
      VALUES ('previous-test-model', now())
      ON CONFLICT (embedding_model) DO NOTHING
    `;
    await expect(getContent(pending, env, ctx)).rejects.toMatchObject({
      httpStatus: 503,
      retryable: true,
      code: 'UPSTREAM_UNAVAILABLE',
    });
    await db`
      INSERT INTO event_embedding_reconcile (embedding_model, completed_at)
      VALUES (${model}, now())
    `;
    await expect(getContent({ ...pending, limit: 1 }, env, ctx)).resolves.toMatchObject({
      content: [], total: 0, page: { has_more: false },
    });
  });

  it('intersects selectors and leaves completed, superseded, empty and invisible rows out', async () => {
    const db = getTestDb();
    const other = await createTestUser({ email: 'pending-other@example.test' });
    await addUserToOrganization(other.id, ctx.organizationId, 'member');
    await createTestConnectorDefinition({
      key: 'test.pending-source', name: 'Pending source', organization_id: ctx.organizationId,
    });
    const conn = await createTestConnection({
      connector_key: 'test.pending-source',
      organization_id: ctx.organizationId,
      created_by: other.id,
      visibility: 'private',
    });
    const common = {
      organization_id: ctx.organizationId,
      entity_id: entityId,
      metadata: { agent_id: pending.agent_id },
    };
    const visible = await createTestEvent({ ...common, content: 'A visible queued row' });
    const hidden = await createTestEvent({ ...common, connection_id: conn.id, content: 'Private queued row' });
    const blank = await createTestEvent({ ...common, content: '' });
    const replaced = await createTestEvent({ ...common, content: 'Replaced queued row' });
    await db`UPDATE events SET superseded_by = ${visible.id} WHERE id = ${replaced.id}`;
    const embedded = await createTestEvent({
      ...common, content: 'Already indexed row', embedding: Array(768).fill(0.1),
    });
    const wrongAgent = await createTestEvent({
      ...common, content: 'Different agent', metadata: { agent_id: 'other-test-agent' },
    });
    const unlinked = await createTestEvent({
      ...common, entity_id: undefined, content: 'Different entity',
    });
    const otherOrg = await createTestOrganization({ name: 'Another pending workspace' });
    const foreign = await createTestEvent({
      ...common, entity_id: undefined, organization_id: otherOrg.id, content: 'Different workspace',
    });
    const request = {
      ...pending,
      entity_id: entityId,
      content_ids: [visible.id, hidden.id, blank.id, replaced.id, embedded.id, wrongAgent.id, unlinked.id, foreign.id],
      limit: 1,
    };
    const result = await getContent(request, env, ctx);
    expect(result.content.map(({ id, indexing_status, searchable }) => ({ id, indexing_status, searchable })))
      .toEqual([{ id: visible.id, indexing_status: 'pending', searchable: false }]);
    expect(result.total).toBe(1);
    expect(result.page.has_more).toBe(false);
    await expect(getContent({ ...request, content_ids: [replaced.id] }, env, ctx))
      .resolves.toMatchObject({ content: [], total: 0 });
    await expect(getContent({ ...pending, entity_id: entityId, include_total: false, limit: 1 }, env, ctx))
      .resolves.toMatchObject({ total: null, content: [{ id: visible.id }], page: { has_more: false } });
  });

  it('caps the total after 10,000 matches without clipping pagination', async () => {
    const db = getTestDb();
    await db`
      INSERT INTO events (organization_id, origin_id, payload_type, payload_text, semantic_type, metadata)
      SELECT ${ctx.organizationId}, 'pending-cap-' || i, 'text', 'Synthetic pending row',
        'content', '{"agent_id":"test-index-cap"}'::jsonb
      FROM generate_series(1, 10000) i
    `;
    const request = { ...pending, agent_id: 'test-index-cap', limit: 1 };
    await expect(getContent(request, env, ctx))
      .resolves.toMatchObject({ total: 10_000, page: { has_more: true } });
    await createTestEvent({
      organization_id: ctx.organizationId,
      content: 'Extends the pending count past the cap',
      metadata: { agent_id: request.agent_id },
    });
    const result = await getContent({ ...request, offset: 9_999 }, env, ctx);
    expect(result.total).toBeNull();
    expect(result.content).toHaveLength(1);
    expect(result.page.has_more).toBe(true);
  });
});
