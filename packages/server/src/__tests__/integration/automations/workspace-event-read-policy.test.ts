import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../../../index';
import type { AuthContext } from '../../../tools/execute';
import { executeTool } from '../../../tools/execute';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestAgent,
  createTestEntity,
  createTestEvent,
  createTestOrganization,
  createTestUser,
} from '../../setup/test-fixtures';

const TEST_ENV = {} as Env;

async function denyRead(args: {
  organizationId: string;
  agentId: string;
  entityType: string;
}): Promise<void> {
  const sql = getTestDb();
  const rows = await sql<{ id: number }>`
    INSERT INTO write_approval_policies
      (organization_id, resource_class, principal_kind, principal_id,
       entity_type_slug)
    VALUES
      (${args.organizationId}, 'entity', 'agent', ${args.agentId},
       ${args.entityType})
    RETURNING id
  `;
  await sql`
    INSERT INTO write_policy_action_effects (policy_id, action, effect)
    VALUES (${rows[0].id}, 'read', 'deny')
  `;
}

describe('workspace-event exact-input read policy', () => {
  beforeAll(async () => {
    await initWorkspaceProvider();
  });

  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  it('infers linked entity types from content_ids and denies the whole exact read', async () => {
    const org = await createTestOrganization({
      name: 'Workspace Event ACL Org',
    });
    const owner = await createTestUser({
      email: 'workspace-event-acl@test.example.com',
    });
    await addUserToOrganization(owner.id, org.id, 'owner');
    const agent = await createTestAgent({
      organizationId: org.id,
      ownerUserId: owner.id,
      agentId: 'workspace-event-consumer',
    });
    const secret = await createTestEntity({
      name: 'Secret account',
      entity_type: 'secret',
      organization_id: org.id,
      created_by: owner.id,
    });
    const event = await createTestEvent({
      organization_id: org.id,
      entity_id: secret.id,
      semantic_type: 'risk_detected',
      content: 'Confidential trigger payload',
    });
    await denyRead({
      organizationId: org.id,
      agentId: agent.agentId,
      entityType: 'secret',
    });

    const ctx: AuthContext = {
      organizationId: org.id,
      tokenOrganizationId: org.id,
      userId: owner.id,
      memberRole: 'owner',
      agentId: agent.agentId,
      requestedAgentId: null,
      isAuthenticated: true,
      clientId: null,
      scopes: ['mcp:read'],
      tokenType: 'oauth',
      requestUrl: `http://localhost/api/${org.id}`,
      baseUrl: 'http://localhost',
      scopedToOrg: true,
      allowCrossOrg: false,
    };

    await expect(
      executeTool(
        'read_knowledge',
        { content_ids: Array.from({ length: 2001 }, (_, index) => index + 1) },
        TEST_ENV,
        ctx
      )
    ).rejects.toThrow(/at most 2000 content_ids/);

    await expect(
      executeTool(
        'read_knowledge',
        { content_ids: [event.id], limit: 1 },
        TEST_ENV,
        ctx
      )
    ).rejects.toThrow(/Policy denies reading entities of type 'secret'/);
  });

  it('keeps an event the exact read denies out of search_memory recall', async () => {
    const org = await createTestOrganization({ name: 'Recall Event ACL Org' });
    const owner = await createTestUser({ email: 'recall-event-acl@test.example.com' });
    await addUserToOrganization(owner.id, org.id, 'owner');
    const agent = await createTestAgent({
      organizationId: org.id,
      ownerUserId: owner.id,
      agentId: 'recall-event-consumer',
    });
    const secret = await createTestEntity({
      name: 'Secret account',
      entity_type: 'secret',
      organization_id: org.id,
      created_by: owner.id,
    });
    // Both rows sit in the agent's own memory scope and match the query by text
    // and vector; only the entity link differs, so the readable row proves the
    // search ran.
    const embedding = Array.from({ length: 768 }, (_, index) => (index === 0 ? 1 : 0));
    const denied = await createTestEvent({
      organization_id: org.id,
      entity_id: secret.id,
      semantic_type: 'note',
      content: 'Quarterly renewal terms for the harbor account',
      embedding,
      metadata: { agent_id: agent.agentId },
    });
    const readable = await createTestEvent({
      organization_id: org.id,
      semantic_type: 'note',
      content: 'Quarterly renewal terms for the harbor account, public summary',
      embedding,
      metadata: { agent_id: agent.agentId },
    });
    // A readable reply whose thread parent is linked to the blocked record. The
    // parent does not match the query, so it can only surface as reply context.
    const blockedParent = await createTestEvent({
      organization_id: org.id,
      entity_id: secret.id,
      semantic_type: 'note',
      content: 'Board escalation memo',
      origin_id: 'blocked-thread-root',
      metadata: { agent_id: agent.agentId },
    });
    const reply = await createTestEvent({
      organization_id: org.id,
      semantic_type: 'note',
      content: 'Quarterly renewal terms for the harbor account, reply',
      metadata: { agent_id: agent.agentId },
    });
    // A readable revision of a blocked event: a save_memory supersede keeps only
    // resource links, so the head can drop the record link its history carries.
    const blockedHistory = await createTestEvent({
      organization_id: org.id,
      entity_id: secret.id,
      semantic_type: 'note',
      content: 'Draft pricing for the secret account',
      metadata: { agent_id: agent.agentId },
    });
    const revision = await createTestEvent({
      organization_id: org.id,
      semantic_type: 'note',
      content: 'Draft pricing, revised',
      metadata: { agent_id: agent.agentId },
    });
    // A record the agent may read, and one event linked to it and the blocked one.
    const harbor = await createTestEntity({
      name: 'Harbor account',
      entity_type: 'account',
      organization_id: org.id,
      created_by: owner.id,
    });
    const harborNote = await createTestEvent({
      organization_id: org.id,
      entity_id: harbor.id,
      semantic_type: 'note',
      content: 'Harbor account health check',
    });
    const sharedWithBlocked = await createTestEvent({
      organization_id: org.id,
      entity_ids: [harbor.id, secret.id],
      semantic_type: 'note',
      content: 'Harbor account and secret account merger notes',
    });
    const sql = getTestDb();
    await sql`UPDATE events SET origin_parent_id = ${blockedParent.origin_id} WHERE id = ${reply.id}`;
    await sql`UPDATE events SET supersedes_event_id = ${blockedHistory.id} WHERE id = ${revision.id}`;
    await sql`UPDATE events SET superseded_by = ${revision.id} WHERE id = ${blockedHistory.id}`;
    await denyRead({ organizationId: org.id, agentId: agent.agentId, entityType: 'secret' });

    const ctx: AuthContext = {
      organizationId: org.id,
      tokenOrganizationId: org.id,
      userId: owner.id,
      memberRole: 'owner',
      agentId: agent.agentId,
      requestedAgentId: null,
      isAuthenticated: true,
      clientId: null,
      scopes: ['mcp:read'],
      tokenType: 'oauth',
      requestUrl: `http://localhost/api/${org.id}`,
      baseUrl: 'http://localhost',
      scopedToOrg: true,
      allowCrossOrg: false,
    };

    await expect(
      executeTool('read_knowledge', { content_ids: [denied.id], limit: 1 }, TEST_ENV, ctx)
    ).rejects.toThrow(/Policy denies reading entities of type 'secret'/);

    for (const vector of [{}, { query_embedding: embedding }]) {
      const recalled = (await executeTool(
        'search_memory',
        { query: 'quarterly renewal terms harbor account', include_content: true, content_limit: 10, ...vector },
        TEST_ENV,
        ctx
      )) as { content?: Array<{ id: number | string }> };
      const ids = (recalled.content ?? []).map((row) => Number(row.id));
      expect(ids).toContain(readable.id);
      expect(ids).not.toContain(denied.id);
    }

    type ReadResult = {
      content: Array<{ id: number | string; parent_context?: { text_content?: string | null } | null }>;
      total: number | null;
    };
    const read = async (args: Record<string, unknown>) =>
      (await executeTool('read_knowledge', { limit: 20, ...args }, TEST_ENV, ctx)) as ReadResult;
    const blockedIds = [denied.id, blockedParent.id, blockedHistory.id, sharedWithBlocked.id];

    for (const args of [{ query: 'quarterly renewal terms harbor account' }, {}]) {
      const page = await read(args);
      const readIds = page.content.map((row) => Number(row.id));
      expect(readIds).toContain(readable.id);
      expect(readIds).toContain(reply.id);
      for (const id of blockedIds) expect(readIds).not.toContain(id);
      const replyRow = page.content.find((row) => Number(row.id) === reply.id);
      expect(replyRow?.parent_context?.text_content ?? null).toBeNull();
    }

    // An exact read expands the requested id to its supersede chain.
    const chain = await read({ content_ids: [revision.id] });
    expect(chain.content.map((row) => Number(row.id))).toEqual([revision.id]);
    expect(chain.total).toBe(1);

    for (const args of [
      { entity_id: harbor.id },
      { entity_id: harbor.id, sort_by: 'score' },
      { entity_id: harbor.id, include_superseded: true },
    ]) {
      const page = await read(args);
      expect(page.content.map((row) => Number(row.id))).toEqual([harborNote.id]);
    }
  });

  it('places unbound exact inputs under the workspace-wide $member policy', async () => {
    const org = await createTestOrganization({
      name: 'Workspace Event Member ACL Org',
    });
    const owner = await createTestUser({
      email: 'workspace-event-member@test.example.com',
    });
    await addUserToOrganization(owner.id, org.id, 'owner');
    const agent = await createTestAgent({
      organizationId: org.id,
      ownerUserId: owner.id,
      agentId: 'workspace-event-member-consumer',
    });
    const event = await createTestEvent({
      organization_id: org.id,
      semantic_type: 'workspace_notice',
      content: 'Workspace-wide trigger payload',
    });
    await denyRead({
      organizationId: org.id,
      agentId: agent.agentId,
      entityType: '$member',
    });

    const ctx: AuthContext = {
      organizationId: org.id,
      tokenOrganizationId: org.id,
      userId: owner.id,
      memberRole: 'owner',
      agentId: agent.agentId,
      requestedAgentId: null,
      isAuthenticated: true,
      clientId: null,
      scopes: ['mcp:read'],
      tokenType: 'oauth',
      requestUrl: `http://localhost/api/${org.id}`,
      baseUrl: 'http://localhost',
      scopedToOrg: true,
      allowCrossOrg: false,
    };

    await expect(
      executeTool(
        'read_knowledge',
        { content_ids: [event.id], limit: 1 },
        TEST_ENV,
        ctx
      )
    ).rejects.toThrow(/Policy denies reading entities of type '\$member'/);
  });

  it('applies entity-type policy to an exact event, and never returns one another workspace owns', async () => {
    const producerOrg = await createTestOrganization({ name: 'Linked Event Producer Org' });
    const consumerOrg = await createTestOrganization({ name: 'Linked Event Consumer Org' });
    const owner = await createTestUser({ email: 'linked-event-consumer@test.example.com' });
    await addUserToOrganization(owner.id, consumerOrg.id, 'owner');
    const agent = await createTestAgent({
      organizationId: consumerOrg.id,
      ownerUserId: owner.id,
      agentId: 'linked-event-consumer',
    });
    const secret = await createTestEntity({
      name: 'Cross-workspace secret',
      entity_type: 'secret',
      organization_id: consumerOrg.id,
      created_by: owner.id,
    });
    const event = await createTestEvent({
      organization_id: consumerOrg.id,
      entity_id: secret.id,
      semantic_type: 'risk_detected',
      content: 'Confidential trigger payload',
    });
    const foreignEvent = await createTestEvent({
      organization_id: producerOrg.id,
      entity_id: secret.id,
      semantic_type: 'risk_detected',
      content: 'Cross-workspace confidential trigger payload',
    });
    await denyRead({
      organizationId: consumerOrg.id,
      agentId: agent.agentId,
      entityType: 'secret',
    });

    const ctx: AuthContext = {
      organizationId: consumerOrg.id,
      tokenOrganizationId: consumerOrg.id,
      userId: owner.id,
      memberRole: 'owner',
      agentId: agent.agentId,
      requestedAgentId: null,
      isAuthenticated: true,
      clientId: null,
      scopes: ['mcp:read'],
      tokenType: 'oauth',
      requestUrl: `http://localhost/api/${consumerOrg.id}`,
      baseUrl: 'http://localhost',
      scopedToOrg: true,
      allowCrossOrg: false,
    };

    await expect(
      executeTool(
        'read_knowledge',
        { content_ids: [event.id], limit: 1 },
        TEST_ENV,
        ctx
      )
    ).rejects.toThrow(/Policy denies reading entities of type 'secret'/);

    // Tagging this workspace's record does not make a foreign event readable here.
    const foreign = (await executeTool(
      'read_knowledge',
      { content_ids: [foreignEvent.id], limit: 1 },
      TEST_ENV,
      ctx
    )) as { content: unknown[]; total: number };
    expect(foreign.content).toEqual([]);
    expect(foreign.total).toBe(0);
  });
});
