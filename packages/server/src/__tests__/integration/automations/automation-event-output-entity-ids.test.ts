/**
 * Per-row `entity_ids` on Automation event outputs.
 *
 * One run can write each output event onto its own record (a weekly digest
 * linking "renewal risk: Red" to company A and another to company B). A row's
 * `entity_ids` replace the Automation's bound entities for that row; omitting
 * the field keeps the bound-entity linkage. Each id goes through `requireWriteAccess`,
 * the same gate `save_memory` uses, and a bad id fails the completion with a
 * typed 403 instead of being dropped.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type DbClient, parsePgNumberArray } from '../../../db/client';
import { AUTOMATION_CATALOG_TEMPLATES } from '../../../catalog/automation-templates';
import { ArtifactStore, eventArtifactBinding } from '../../../gateway/files/artifact-store';
import { createPublicFileRoutes } from '../../../gateway/routes/public/files';
import type { Env } from '../../../index';
import * as lobuGateway from '../../../lobu/gateway';
import { readMcpAttachmentResource } from '../../../mcp-media-resources';
import { createAutomationRun } from '../../../runs/queue-service';
import { SCOPE_CHECK_NOT_APPLICABLE } from '../../../auth/tool-access';
import type { AuthContext } from '../../../tools/execute';
import type { ToolContext } from '../../../tools/registry';
import { saveContent } from '../../../tools/save_content';
import { withAclEdgeWrite } from '../../../utils/relationship-validation';
import { ensureMemberEntityType } from '../../../utils/member-entity-type';
import { persistAutomationEventOutput } from '../../../utils/persist-automation-event-output';
import { computePendingWindow } from '../../../utils/window-utils';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import { arrivalsSettled, createTestAgent, createTestConnection, createTestEntity, createTestEvent, denyAgentRecordRead, grantTestResource } from '../../setup/test-fixtures';
import { initWorkspaceProvider } from '../../../workspace';
import { TestApiClient, TestWorkspace } from '../../setup/test-mcp-client';

interface Harness {
  sql: ReturnType<typeof getTestDb>;
  workspace: TestWorkspace;
  api: TestApiClient;
  bound: { id: number };
  companyA: { id: number };
  companyB: { id: number };
  automationId: number;
  agentId: string;
}

async function setup(
  outputs: Record<string, unknown>,
  boundEventKinds?: Record<string, unknown>,
  template?: Record<string, unknown>
): Promise<Harness> {
  const sql = getTestDb();
  const workspace = await TestWorkspace.create({ name: 'Output Entity Ids Org' });
  await ensureMemberEntityType(workspace.org.id);
  const ownerUserId = workspace.users.owner.id;
  const make = (name: string) =>
    createTestEntity({ name, organization_id: workspace.org.id, created_by: ownerUserId });
  const bound = await createTestEntity({
    name: 'Portfolio',
    entity_type: 'portfolio',
    organization_id: workspace.org.id,
    created_by: ownerUserId,
  });
  if (boundEventKinds) {
    await sql`
      UPDATE entity_types SET event_kinds = ${sql.json(boundEventKinds)}
      WHERE organization_id = ${workspace.org.id} AND slug = 'portfolio'
    `;
  }
  const companyA = await make('Company A');
  const companyB = await make('Company B');
  const agent = await createTestAgent({
    organizationId: workspace.org.id,
    ownerUserId,
    agentId: 'output-entity-ids-agent',
  });
  const api = await TestApiClient.for({
    organizationId: workspace.org.id,
    userId: ownerUserId,
    memberRole: 'owner',
  });
  const created = (await api.automations.create({
    entity_id: bound.id,
    slug: 'renewal-risk-digest',
    prompt: 'Write one renewal-risk event per company.',
    triggers: [{ kind: 'schedule', cron: '0 9 * * 1' }],
    outputs,
    ...template,
    managed_agent_id: agent.agentId,
  })) as { automation_id: string };
  return {
    sql,
    workspace,
    api,
    bound,
    companyA,
    companyB,
    automationId: Number(created.automation_id),
    agentId: agent.agentId,
  };
}

/** Claim the next window, then complete it with `extracted`. */
async function completeRun(
  h: Harness,
  extracted: Record<string, unknown>,
  options: { client?: TestApiClient; limit?: number; beforeComplete?: (runId: number) => Promise<void> } = {}
) {
  const client = options.client ?? h.api;
  await h.sql`UPDATE automations SET next_run_at = NOW() - INTERVAL '10 minutes' WHERE id = ${h.automationId}`;
  await arrivalsSettled();
  const pending = await computePendingWindow(h.sql as unknown as DbClient, h.automationId);
  const queued = await createAutomationRun({
    organizationId: h.workspace.org.id,
    automationId: h.automationId,
    agentId: h.agentId,
    windowStart: pending.windowStart.toISOString(),
    windowEnd: pending.windowEnd.toISOString(),
    dispatchSource: 'scheduled',
  });
  await h.sql`
    UPDATE runs SET status = 'running', claimed_at = NOW(), claimed_by = ${`lobu:${h.agentId}`}
    WHERE id = ${queued.runId}
  `;
  const knowledge = (await client.withAuth({
    actingAutomationId: h.automationId, actingRunId: queued.runId,
  }).knowledge.read({
    automation_id: h.automationId,
    run_id: queued.runId,
    ...(options.limit ? { limit: options.limit } : {}),
  })) as { window_token: string };
  await options.beforeComplete?.(Number(queued.runId));
  await client.automations.completeWindow({
    automation_id: String(h.automationId),
    window_token: knowledge.window_token,
    extracted_data: extracted,
    run_id: queued.runId,
  });
  return queued.runId;
}

async function outputRows(h: Harness) {
  const rows = await h.sql<{
    id: number;
    payload_text: string;
    entity_ids: unknown;
    supersedes_event_id: number | null;
    superseded_by: number | null;
  }>`
    SELECT id, payload_text, entity_ids, supersedes_event_id, superseded_by
    FROM events
    WHERE organization_id = ${h.workspace.org.id}
      AND metadata->>'automation_output' = 'risks'
    ORDER BY id
  `;
  return rows.map((row) => ({
    ...row,
    id: Number(row.id),
    entity_ids: parsePgNumberArray(row.entity_ids),
    supersedes_event_id: row.supersedes_event_id == null ? null : Number(row.supersedes_event_id),
    superseded_by: row.superseded_by == null ? null : Number(row.superseded_by),
  }));
}

describe('Automation event output entity_ids', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  it('keeps parent visibility on linked outputs, direct saves and their successors', async () => {
    await initWorkspaceProvider();
    const h = await setup({ risks: { event: 'observation', key: ['topic'] } });
    const { sql, workspace, api } = h;
    const connection = await createTestConnection({
      organization_id: workspace.org.id, connector_key: 'fixture.documents',
      visibility: 'org', created_by: workspace.users.owner.id, createDefaultFeed: false,
    });
    const source = await createTestEvent({
      organization_id: workspace.org.id, entity_id: h.bound.id, connection_id: connection.id,
      content: 'Zefircom renews Thursday with annual billing.',
    });
    const firstRun = await completeRun(h, { risks: ['Thursday', 'annual'].map(topic => ({
      parent_event_id: source.id, content: 'Zefircom ' + topic, metadata: { topic },
    })) });
    const saved = await api.knowledge.save({
      parent_event_id: source.id, content: 'Zefircom renewal', semantic_type: 'note',
    }) as { id: number };
    await api.knowledge.save({
      supersedes_event_id: saved.id, content: 'Zefircom renewal confirmed', semantic_type: 'note',
    });
    const revisionRun = await completeRun(h, { risks: [{ content: 'Zefircom annual billing', metadata: { topic: 'annual' } }] });
    const ids = (await sql`SELECT id FROM events WHERE organization_id = ${workspace.org.id}
      AND superseded_by IS NULL AND payload_text LIKE 'Zefircom%'`).map(row => Number(row.id)).sort();
    expect(ids).toHaveLength(4);

    const visible = async (client: TestApiClient) => {
      const collect = (result: unknown) => (result as { content?: { id: number }[] }).content
        ?.map(row => Number(row.id)).filter(id => ids.includes(id)).sort() ?? [];
      const detail = await client.automations.get({ automation_id: String(h.automationId) }) as {
        windows: Array<{ run_id: number; extracted_data: unknown }>;
      };
      const runs = await Promise.all([firstRun, revisionRun].map(async id => {
        try {
          return await client.operations.getRun(Number(id));
        } catch (error) {
          expect(error).toMatchObject({ result: { error_code: 'NOT_FOUND' } });
          return null;
        }
      }));
      return {
        windows: detail.windows.length,
        runs: runs.filter(Boolean).length,
        read: collect(await client.knowledge.read({ content_ids: ids })),
        search: collect(await client.knowledge.search({ query: 'Zefircom', include_content: true })),
      };
    };
    expect(await visible(workspace.member)).toEqual({ read: ids, search: ids, windows: 2, runs: 2 });
    await sql`UPDATE connections SET visibility = 'private' WHERE id = ${connection.id}`;
    expect(await visible(workspace.member)).toEqual({ read: [], search: [], windows: 0, runs: 0 });
    expect(await visible(workspace.owner)).toEqual({ read: ids, search: ids, windows: 2, runs: 2 });
    await sql`UPDATE connections SET visibility = 'org' WHERE id = ${connection.id}`;
    expect(await visible(workspace.member)).toEqual({ read: ids, search: ids, windows: 2, runs: 2 });
  });

  it('revises pre-inheritance saves and keyed outputs under their original connected parent', async () => {
    const h = await setup({ risks: { event: 'observation', key: ['topic'] } });
    const { sql, workspace, api } = h;
    const connection = await createTestConnection({
      organization_id: workspace.org.id, connector_key: 'fixture.documents',
      visibility: 'org', created_by: workspace.users.owner.id, createDefaultFeed: false,
    });
    const source = await createTestEvent({
      organization_id: workspace.org.id, entity_id: h.bound.id, connection_id: connection.id, content: 'Terms',
    });
    const draft = { content: 'Original', parent_event_id: source.id, metadata: { topic: 'billing' } };
    await completeRun(h, { risks: [draft] });
    const [initial] = await outputRows(h);
    const saved = await api.knowledge.save({
      parent_event_id: source.id, content: 'Note', semantic_type: 'note',
    }) as { id: number };
    // Old writers kept the parent origin only.
    await sql`UPDATE events SET connection_id = NULL WHERE id IN (${initial.id}, ${saved.id})`;
    await sql`UPDATE automations SET next_window_start = NOW() - INTERVAL '1 hour' WHERE id = ${h.automationId}`;
    await completeRun(h, { risks: [{ ...draft, content: 'Revised' }] });
    await api.knowledge.save({
      parent_event_id: source.id, supersedes_event_id: saved.id, content: 'Edited', semantic_type: 'note',
    });
    const revisions = await sql`SELECT connection_id FROM events WHERE supersedes_event_id IN (${initial.id}, ${saved.id})`;
    expect(revisions.map(row => Number(row.connection_id))).toEqual([Number(connection.id), Number(connection.id)]);
  });

  it('rejects attaching a connected source to a revision that would discard its scope', async () => {
    const h = await setup({ risks: { event: 'observation', key: ['topic'] } });
    const { workspace, api } = h;
    const connection = await createTestConnection({
      organization_id: workspace.org.id, connector_key: 'fixture.documents',
      visibility: 'org', created_by: workspace.users.owner.id, createDefaultFeed: false,
    });
    const draft = { content: 'Original', metadata: { topic: 'billing' } };
    await completeRun(h, { risks: [draft] });
    const [initial] = await outputRows(h);
    const source = await createTestEvent({
      organization_id: workspace.org.id, entity_id: h.bound.id, connection_id: connection.id, content: 'Restricted',
    });
    await expect(api.knowledge.save({
      semantic_type: 'note', content: 'Revision', parent_event_id: source.id, supersedes_event_id: initial.id,
    })).rejects.toMatchObject({ httpStatus: 409 });
    await expect(completeRun(h, {
      risks: [{ ...draft, parent_event_id: source.id, content: 'Revision' }],
    })).rejects.toMatchObject({ httpStatus: 409 });
    expect(await outputRows(h)).toEqual([initial]);
  });

  describe('without a named source', () => {
    /** A source event the next window reads, from a connection the owner created. */
    async function addSource(h: Harness, visibility: 'org' | 'private', entityIds: number[] = []) {
      const connection = await createTestConnection({
        organization_id: h.workspace.org.id, connector_key: 'fixture.documents',
        visibility, created_by: h.workspace.users.owner.id, createDefaultFeed: false,
      });
      await addEvent(h, connection.id, entityIds);
      return Number(connection.id);
    }
    const addEvent = (h: Harness, connectionId: number, entityIds: number[] = []) => createTestEvent({
      organization_id: h.workspace.org.id, entity_ids: [h.bound.id, ...entityIds],
      connection_id: connectionId, content: 'Zefircom renews Thursday.',
    });
    /** A chat connection whose source permissions were never synced. */
    async function addChat(h: Harness, entityIds: number[] = []) {
      const chat = await createTestConnection({
        organization_id: h.workspace.org.id, connector_key: 'slack',
        visibility: 'org', created_by: h.workspace.users.owner.id, createDefaultFeed: false,
      });
      await h.sql`UPDATE connections SET credential_mode = 'managed', slug = 'agentconn-digest' WHERE id = ${chat.id}`;
      await addEvent(h, chat.id, entityIds);
      return Number(chat.id);
    }
    /** A restricted group the owner and the member both belong to. */
    async function addGroup(h: Harness) {
      const { owner, member } = h.workspace.users;
      const { id } = await createTestEntity({
        name: 'Group', entity_type: '$resource', organization_id: h.workspace.org.id, created_by: owner.id,
      });
      for (const user of [owner, member]) {
        await grantTestResource({ organizationId: h.workspace.org.id, userId: user.id, resourceId: id });
      }
      return id;
    }
    /** Move a connection's source events out of the next window. */
    const closeWindow = (h: Harness, connectionId: number) => h.sql`
      UPDATE events SET created_at = NOW() - INTERVAL '1 day'
      WHERE connection_id = ${connectionId} AND automation_id IS NULL`;
    const share = async (h: Harness, connectionId: number) => {
      const result = await h.workspace.owner.connections.update({ connection_id: connectionId, visibility: 'org' } as never);
      expect(result).not.toHaveProperty('error');
    };
    /** Let the next run read events added after the previous window closed. */
    const digest = async (h: Harness, content: string, topic = 'digest') => {
      await h.sql`UPDATE automations SET next_window_start = NOW() - INTERVAL '1 hour' WHERE id = ${h.automationId}`;
      await completeRun(h, { risks: [{ content, metadata: { topic } }] });
      return (await outputRows(h)).at(-1)!.id;
    };
    const canRead = async (client: TestApiClient, id: number) => {
      const read = await client.knowledge.read({ content_ids: [id] }) as { content: { id: number }[] };
      const found = await client.knowledge.search({ query: 'Digest', include_content: true }) as { content?: { id: number }[] };
      const results = [read.content, found.content ?? []].map((rows) => rows.some((row) => Number(row.id) === id));
      expect(results[0]).toBe(results[1]);
      return results[0];
    };
    const keyed = { risks: { event: 'observation', key: ['topic'] } };

    beforeEach(async () => {
      await initWorkspaceProvider();
    });

    it('keeps an output of private and shared sources with the private connection owner', async () => {
      const h = await setup({ risks: { event: 'observation' } });
      await addSource(h, 'org');
      await addSource(h, 'private');
      const id = await digest(h, 'Digest of both connections');
      expect(await canRead(h.workspace.owner, id)).toBe(true);
      expect(await canRead(h.workspace.member, id)).toBe(false);
      expect(await canRead(h.workspace.admin, id)).toBe(false);
    });

    it('leaves an output of shared sources open to the workspace', async () => {
      const h = await setup({ risks: { event: 'observation' } });
      await addSource(h, 'org');
      await addSource(h, 'org');
      const id = await digest(h, 'Digest of shared connections');
      expect(await canRead(h.workspace.member, id)).toBe(true);
    });

    it('keeps a named reply in its parent connection when another source is private', async () => {
      const h = await setup(keyed);
      const shared = await addSource(h, 'org');
      const parent = await createTestEvent({
        organization_id: h.workspace.org.id, entity_id: h.bound.id, connection_id: shared,
        origin_id: 'digest-thread', title: 'Named parent', content: 'Zefircom renewal terms.',
      });
      const privateSource = await addSource(h, 'private');
      await createTestEvent({
        organization_id: h.workspace.org.id, entity_id: h.bound.id, connection_id: privateSource,
        origin_id: parent.origin_id, title: 'Unrelated parent', content: 'Other terms.',
      });
      await completeRun(h, { risks: [{
        content: 'Digest reply', metadata: { topic: 'digest' }, parent_event_id: parent.id,
      }] });
      const first = (await outputRows(h)).at(-1)!.id;
      const next = await digest(h, 'Digest revision');
      expect(await canRead(h.workspace.member, next)).toBe(false);
      const result = await h.workspace.owner.knowledge.read({ query: 'Digest' }) as {
        content: Array<{ id: number; parent_context?: { title: string }; root_context?: { title: string } }>;
      };
      expect(result.content.find(row => Number(row.id) === next)).toMatchObject({
        parent_context: { title: 'Named parent' }, root_context: { title: 'Named parent' },
      });
      const rows = await h.sql`SELECT connection_id FROM events WHERE id IN (${first}, ${next})`;
      expect(rows.map(row => Number(row.connection_id))).toEqual([shared, shared]);
      await share(h, privateSource);
      expect(await canRead(h.workspace.member, next)).toBe(true);
    });

    it('keeps an output of an unsynced chat connection with its recorded owner', async () => {
      const h = await setup({ risks: { event: 'observation' } });
      await addChat(h);
      const id = await digest(h, 'Digest of a channel');
      expect(await canRead(h.workspace.owner, id)).toBe(true);
      expect(await canRead(h.workspace.member, id)).toBe(false);
    });

    it('refuses to save an unsynced chat under a restricted group that would replace its owner rule', async () => {
      const h = await setup({ risks: { event: 'observation' } });
      const chat = await addChat(h);
      const group = await addGroup(h);
      const parent = await addEvent(h, chat);
      await expect(h.api.knowledge.save({
        content: 'Digest reply', semantic_type: 'note', parent_event_id: parent.id, entity_ids: [group],
      })).rejects.toMatchObject({ httpStatus: 409 });
      await expect(completeRun(h, { risks: [{ content: 'Digest of a chat', entity_ids: [group] }] }))
        .rejects.toMatchObject({ httpStatus: 409 });
      expect(await outputRows(h)).toEqual([]);
    });

    it('rejects an unstamped chat mixed with a separately restricted source', async () => {
      const h = await setup({ risks: { event: 'observation' } });
      await addChat(h);
      await addSource(h, 'org', [await addGroup(h)]);
      await expect(digest(h, 'Digest of a chat and a group')).rejects.toMatchObject({ httpStatus: 409 });
      expect(await outputRows(h)).toEqual([]);
    });

    it('answers a repeated save although its run has since read what a new save would refuse', async () => {
      const h = await setup({ risks: { event: 'observation' } });
      // Newest first, so a one-row page reads the chat and leaves the group unread.
      const group = await addGroup(h);
      await addSource(h, 'org', [group]);
      await h.sql`UPDATE events SET occurred_at = NOW() - INTERVAL '1 minute' WHERE organization_id = ${h.workspace.org.id}`;
      await addChat(h);
      await h.sql`UPDATE automations SET next_window_start = NOW() - INTERVAL '1 hour' WHERE id = ${h.automationId}`;
      const runId = Number(await completeRun(h, { risks: [] }, { limit: 1 }));
      const reaction = h.api.withAuth({ actingAutomationId: h.automationId, actingRunId: runId });
      const save = (idempotency_key: string) => reaction.knowledge.save({
        content: 'Digest of the chat', semantic_type: 'note', idempotency_key,
      }) as Promise<{ id: number }>;
      const first = await save('chat-digest');
      const read = (cursor: object = {}) => reaction.knowledge.read({
        automation_id: h.automationId, run_id: runId, limit: 1, ...cursor,
      }) as Promise<{ page: { next_cursor?: { occurred_at: string; id: number } } }>;
      const { next_cursor: next } = (await read()).page;
      await read({ before_occurred_at: next!.occurred_at, before_id: next!.id });
      await expect(save('later-digest')).rejects.toMatchObject({ httpStatus: 409 });
      expect((await save('chat-digest')).id).toBe(first.id);
      // A key reused for something else says so, whatever the first note carries.
      const reuse = (semantic_type: string, entity_ids?: number[]) => h.api.knowledge.save({
        content: 'Kept for the group', semantic_type, idempotency_key: 'group-note', entity_ids,
      });
      await reuse('note', [group]);
      await expect(reuse('guidance')).rejects.toThrow(/already belongs to semantic type 'note'/);
    });

    it('keeps a chat message stamped by its own group readable to that group', async () => {
      const h = await setup({ risks: { event: 'observation' } });
      await addChat(h, [await addGroup(h)]);
      expect(await canRead(h.workspace.member, await digest(h, 'Digest of a group chat'))).toBe(true);
    });

    it.each([
      { threaded: false, explicitStamp: false },
      { threaded: false, explicitStamp: true },
      { threaded: true, explicitStamp: false },
      { threaded: true, explicitStamp: true },
    ])('protects an owner-only chat across revisions (threaded: $threaded, explicit stamp: $explicitStamp)', async ({ threaded, explicitStamp }) => {
      const h = await setup(keyed);
      const chat = await addChat(h);
      if (threaded) {
        const parent = await addEvent(h, chat);
        await completeRun(h, { risks: [{
          content: 'Digest of a chat', metadata: { topic: 'digest' }, parent_event_id: parent.id,
        }] });
      } else {
        await digest(h, 'Digest of a chat');
      }
      await closeWindow(h, chat);
      const group = await addGroup(h);
      const connection = await addSource(h, 'private', explicitStamp ? [] : [group]);
      await h.sql`UPDATE automations SET next_window_start = NOW() - INTERVAL '1 hour' WHERE id = ${h.automationId}`;
      const revise = () => completeRun(h, { risks: [{
        content: 'Digest of a private group', metadata: { topic: 'digest' },
        ...(explicitStamp ? { entity_ids: [h.bound.id, group] } : {}),
      }] });
      if (explicitStamp) {
        const original = await outputRows(h);
        await expect(revise()).rejects.toMatchObject({ httpStatus: 409 });
        expect(await outputRows(h)).toEqual(original);
        return;
      }
      await revise();
      const id = (await outputRows(h)).at(-1)!.id;
      const [row] = await h.sql`SELECT connection_id FROM events WHERE id = ${id}`;
      expect(Number(row.connection_id)).toBe(threaded ? chat : connection);
      expect(await canRead(h.workspace.owner, id)).toBe(true);
      expect(await canRead(h.workspace.member, id)).toBe(false);
      await share(h, connection);
      expect(await canRead(h.workspace.member, id)).toBe(false);
      await closeWindow(h, connection);
      const reply = await h.api.knowledge.save({
        content: 'Digest reply', semantic_type: 'note', parent_event_id: id, entity_ids: [h.bound.id],
      }) as { id: number };
      expect(await canRead(h.workspace.member, Number(reply.id))).toBe(false);
      const later = await digest(h, 'Digest of the reply', 'new-key');
      expect(await canRead(h.workspace.owner, later)).toBe(true);
      expect(await canRead(h.workspace.member, later)).toBe(false);
    });

    it('stays private until every private connection it was made from is shared', async () => {
      const h = await setup({ risks: { event: 'observation' } });
      const { owner, member } = h.workspace;
      const first = await addSource(h, 'private');
      const id = await digest(h, 'Digest of the first connection');
      const second = await addSource(h, 'private');
      const both = await digest(h, 'Digest of both connections');
      await closeWindow(h, first);
      await closeWindow(h, second);
      // Text made from that output keeps both limits: a reply, and a later run that reads it.
      const reply = await h.api.knowledge.save({
        content: 'Digest reply', semantic_type: 'note', parent_event_id: both, entity_ids: [h.bound.id],
      }) as { id: number };
      const later = await digest(h, 'Digest of the reply');
      const readable = async (client: TestApiClient) => {
        const seen: boolean[] = [];
        for (const event of [id, both, Number(reply.id), later]) seen.push(await canRead(client, event));
        return seen;
      };
      expect(await readable(member)).toEqual([false, false, false, false]);
      await share(h, first);
      expect(await readable(owner)).toEqual([true, true, true, true]);
      expect(await readable(member)).toEqual([true, false, false, false]);
      await share(h, second);
      expect(await readable(member)).toEqual([true, true, true, true]);
    });

    it('follows the connection a later version was made from', async () => {
      const h = await setup(keyed);
      const first = await addSource(h, 'private');
      await digest(h, 'Digest of the first connection');
      await closeWindow(h, first);
      const source = await addEvent(h, await addSource(h, 'private'));
      await completeRun(h, { risks: [
        { content: 'Digest reply', metadata: { topic: 'digest' }, parent_event_id: source.id },
      ] });
      await share(h, first);
      expect(await canRead(h.workspace.member, (await outputRows(h)).at(-1)!.id)).toBe(false);
    });

    it('requires every restricted group the run read', async () => {
      const h = await setup({ risks: { event: 'observation' } });
      const { workspace } = h;
      const { owner, member } = workspace.users;
      const group = (name: string) => createTestEntity({
        name, entity_type: '$resource', organization_id: workspace.org.id, created_by: owner.id,
      });
      const groups = [await group('Group A'), await group('Group B')];
      const grant = (userId: string, resourceId: number) =>
        grantTestResource({ organizationId: workspace.org.id, userId, resourceId });
      for (const { id: groupId } of groups) {
        await grant(owner.id, groupId);
        await addSource(h, 'org', [groupId]);
      }
      const id = await digest(h, 'Digest of two groups');
      await grant(member.id, groups[0].id);
      expect(await canRead(workspace.owner, id)).toBe(true);
      expect(await canRead(workspace.member, id)).toBe(false);
      await grant(member.id, groups[1].id);
      expect(await canRead(workspace.member, id)).toBe(true);
    });

    it('adds the groups a reaction reads after its run completed', async () => {
      const h = await setup({ risks: { event: 'observation' } });
      const { workspace } = h;
      const { owner, member } = workspace.users;
      const [first, later] = [await addGroup(h), await createTestEntity({
        name: 'Later group', entity_type: '$resource', organization_id: workspace.org.id, created_by: owner.id,
      })];
      const grantLater = (userId: string) =>
        grantTestResource({ organizationId: workspace.org.id, userId, resourceId: later.id });
      await grantLater(owner.id);
      // Newest first, so a one-row page leaves the second group unread.
      await addSource(h, 'org', [later.id]);
      await addSource(h, 'org', [first]);
      await h.sql`UPDATE events SET occurred_at = NOW() - INTERVAL '1 minute'
        WHERE organization_id = ${workspace.org.id} AND ${later.id}::bigint = ANY(entity_ids)`;
      await h.sql`UPDATE automations SET next_window_start = NOW() - INTERVAL '1 hour' WHERE id = ${h.automationId}`;
      const runId = Number(await completeRun(h, { risks: [] }, { limit: 1 }));

      const reaction = h.api.withAuth({ actingAutomationId: h.automationId, actingRunId: runId });
      const save = async (content: string) => Number((await reaction.knowledge.save({
        content, semantic_type: 'note',
      }) as { id: number }).id);
      type Page = { content: Array<{ id: number }>; page: { next_cursor?: { occurred_at: string; id: number } } };
      const read = (cursor?: { occurred_at: string; id: number }) => reaction.knowledge.read({
        automation_id: h.automationId, run_id: runId, limit: 1,
        ...(cursor ? { before_occurred_at: cursor.occurred_at, before_id: cursor.id } : {}),
      }) as Promise<Page>;
      expect(await canRead(workspace.member, await save('Digest of the first page'))).toBe(true);
      const { next_cursor: cursor } = (await read()).page;
      expect((await read(cursor)).content).toHaveLength(1);
      // A group its source loses after the read still counts.
      await h.sql`UPDATE events SET entity_ids = array_remove(entity_ids, ${later.id}::bigint)
        WHERE organization_id = ${workspace.org.id} AND ${later.id}::bigint = ANY(entity_ids)`;
      const id = await save('Digest of both pages');
      expect(await canRead(workspace.owner, id)).toBe(true);
      expect(await canRead(workspace.member, id)).toBe(false);
      await grantLater(member.id);
      expect(await canRead(workspace.member, id)).toBe(true);
    });

    it('keeps a coworker preview out of the executing run source requirements', async () => {
      const h = await setup({ risks: { event: 'observation' } });
      await addSource(h, 'private');
      const coworkerConnection = await createTestConnection({
        organization_id: h.workspace.org.id, connector_key: 'fixture.documents',
        created_by: h.workspace.users.admin.id, visibility: 'private',
      });
      const coworkerEvent = await addEvent(h, Number(coworkerConnection.id));
      await completeRun(h, { risks: [] }, { beforeComplete: async (runId) => {
        const preview = await h.workspace.admin.knowledge.read({
          automation_id: h.automationId, run_id: runId,
        }) as { content: Array<{ id: number }> };
        expect(preview.content.map(row => Number(row.id))).toContain(Number(coworkerEvent.id));
        const [run] = await h.sql`SELECT run_metadata->'read_sources' AS reads FROM runs WHERE id = ${runId}`;
        expect(run.reads.event_ids.map(Number)).not.toContain(Number(coworkerEvent.id));
        const saved = await h.api.withAuth({ actingAutomationId: h.automationId, actingRunId: runId })
          .knowledge.save({ content: 'Digest author private report', semantic_type: 'note' }) as { id: number };
        expect(await canRead(h.workspace.owner, Number(saved.id))).toBe(true);
        expect(await canRead(h.workspace.admin, Number(saved.id))).toBe(false);
      } });
    });

    it.each(['while it runs', 'from its reaction'] as const)(
      'gives a report a run saves %s, and its attachment, the limits of both groups it read',
      async (when) => {
        const artifactsDir = mkdtempSync(join(tmpdir(), 'lobu-envelope-'));
        const store = new ArtifactStore(artifactsDir);
        const core = vi.spyOn(lobuGateway, 'getLobuCoreServices').mockReturnValue({ getArtifactStore: () => store });
        try {
          const h = await setup({ risks: { event: 'observation' } });
          const { workspace } = h;
          const { owner, admin, member } = workspace.users;
          const group = (name: string) => createTestEntity({
            name, entity_type: '$resource', organization_id: workspace.org.id, created_by: owner.id,
          });
          const [finance, hr] = [await group('Finance'), await group('HR')];
          const grant = (userId: string, resourceId: number) =>
            grantTestResource({ organizationId: workspace.org.id, userId, resourceId });
          // The owner and the member hold both groups, the admin Finance only.
          for (const { id } of [finance, hr]) {
            await grant(owner.id, id);
            await grant(member.id, id);
            await addSource(h, 'org', [id]);
          }
          await grant(admin.id, finance.id);

          let saved: { id: number } | undefined;
          const save = async (runId: number) => {
            saved = await saveContent({
              content: 'Digest of Finance and HR', semantic_type: 'note',
              attachments: [{ kind: 'file', filename: 'report.csv', mime_type: 'text/csv', data: Buffer.from('synthetic').toString('base64') }],
            } as never, {} as Env, {
              organizationId: workspace.org.id, userId: null, memberRole: null, isAuthenticated: true,
              tokenType: 'session', scopes: [...SCOPE_CHECK_NOT_APPLICABLE], scopedToOrg: true, allowCrossOrg: false,
              actingAutomationId: h.automationId, actingRunId: runId, automationReadPrincipalId: owner.id,
              sourceContext: { source: 'automation-run' },
            } as ToolContext);
          };
          await h.sql`UPDATE automations SET next_window_start = NOW() - INTERVAL '1 hour' WHERE id = ${h.automationId}`;
          const runId = await completeRun(h, { risks: [] }, when === 'while it runs' ? { beforeComplete: save } : {});
          if (when === 'from its reaction') await save(Number(runId));
          const id = Number(saved!.id);

          const authFor = (userId: string, memberRole: string) => ({
            organizationId: workspace.org.id, userId, memberRole, isAuthenticated: true, tokenType: 'oauth',
            scopes: ['mcp:read'], scopedToOrg: true, allowCrossOrg: false, requestUrl: 'http://localhost/mcp',
          }) as unknown as AuthContext;
          const canOpenAttachment = (auth: AuthContext) =>
            readMcpAttachmentResource(`lobu://event/${id}/attachment/0`, {} as Env, auth).then(
              (resource) => Buffer.from(resource!.contents[0].blob, 'base64').toString() === 'synthetic',
              (error) => {
                expect(String(error)).toContain('Unknown resource');
                return false;
              });
          const link = async (client: TestApiClient) => {
            const read = await client.knowledge.read({ content_ids: [id] }) as { content: { attachments?: { download_url: string }[] }[] };
            return read.content[0]?.attachments?.[0]?.download_url;
          };
          const download = async (url: string) => {
            const { pathname, search } = new URL(url);
            return (await createPublicFileRoutes(store).request(pathname.replace(/^\/lobu/, '') + search)).status;
          };

          expect(await canRead(workspace.admin, id)).toBe(false);
          expect(await canOpenAttachment(authFor(admin.id, 'admin'))).toBe(false);
          expect(await canRead(workspace.member, id)).toBe(true);
          expect(await canOpenAttachment(authFor(member.id, 'member'))).toBe(true);
          const memberLink = (await link(workspace.member))!;
          const ownerLink = (await link(workspace.owner))!;
          expect(await download(memberLink)).toBe(200);
          const consumer = await workspace.owner.automations.create({
            slug: 'attachment-consumer', prompt: 'Read the report.',
            sources: [
              { name: 'content', query: `SELECT * FROM events WHERE id = ${id}` },
              { name: 'background', context: true, query: `SELECT id, attachments FROM events WHERE id = ${id}` },
            ],
          }) as { automation_id: string };
          type AttachmentRows = Array<{ attachments: Array<{ download_url: string }> }>;
          type AttachmentRead = { content: AttachmentRows; sources: { content: AttachmentRows; background: AttachmentRows } };
          await arrivalsSettled();
          const preview = await workspace.member.knowledge.read({
            automation_id: Number(consumer.automation_id), since: 'today', until: 'today',
          }) as AttachmentRead;
          const claimed = await workspace.owner.automations.claimNextWindow({ automation_id: consumer.automation_id });
          if (claimed.status !== 'claimed') throw new Error('Expected an attachment window claim');
          const links = [preview, claimed.context as AttachmentRead].flatMap(read => [
            read.content[0].attachments[0].download_url,
            read.sources.content[0].attachments[0].download_url,
            read.sources.background[0].attachments[0].download_url,
          ]);
          for (const url of links) expect(await download(url)).toBe(200);
          // The stored link names no reader, so copying it out with SQL gives nothing.
          const [stored] = await h.sql`SELECT attachments->0->>'download_url' AS url FROM events WHERE id = ${id}`;
          expect(await download(String(stored.url))).toBe(404);

          await withAclEdgeWrite(h.sql, (tx) => tx`
            UPDATE entity_relationships SET deleted_at = NOW()
            WHERE organization_id = ${workspace.org.id} AND to_entity_id = ${hr.id} AND from_entity_id = (
              SELECT entity_id FROM entity_identities WHERE organization_id = ${workspace.org.id}
                AND namespace = 'auth_user_id' AND identifier = ${member.id} AND deleted_at IS NULL)
          `.then(() => undefined));
          expect(await canRead(workspace.member, id)).toBe(false);
          expect(await canOpenAttachment(authFor(member.id, 'member'))).toBe(false);
          // A link handed out before the revocation stops working with it.
          expect(await download(memberLink)).toBe(404);
          for (const url of links.slice(0, 3)) expect(await download(url)).toBe(404);
          for (const url of links.slice(3)) expect(await download(url)).toBe(200);
          // Someone who still holds both groups keeps everything.
          expect(await canRead(workspace.owner, id)).toBe(true);
          expect(await download(ownerLink)).toBe(200);
        } finally {
          core.mockRestore();
          rmSync(artifactsDir, { recursive: true, force: true });
        }
      },
    );

    it.each(['connection', 'feed'] as const)('refreshes %s-bound attachments from partial event projections', async (scope) => {
      const artifactsDir = mkdtempSync(join(tmpdir(), 'lobu-projected-attachments-'));
      const store = new ArtifactStore(artifactsDir);
      const core = vi.spyOn(lobuGateway, 'getLobuCoreServices').mockReturnValue({ getArtifactStore: () => store });
      try {
        const h = await setup({ risks: { event: 'observation' } });
        const connection = await createTestConnection({
          organization_id: h.workspace.org.id, connector_key: 'fixture.documents',
          visibility: 'org', created_by: h.workspace.users.owner.id,
        });
        const [feed] = await h.sql`SELECT id FROM feeds WHERE connection_id = ${connection.id}`;
        const connectionId = scope === 'connection' ? connection.id : undefined;
        const event = await createTestEvent({
          organization_id: h.workspace.org.id, connection_id: connectionId,
          feed_id: Number(feed.id), content: 'Report with an attachment',
        });
        const artifact = await store.publish({
          buffer: Buffer.from('projected report'), filename: 'report.txt', contentType: 'text/plain',
          publicGatewayUrl: 'http://localhost/lobu',
          binding: eventArtifactBinding({
            organizationId: h.workspace.org.id, connectionId, feedId: Number(feed.id), originId: event.origin_id,
          }),
        });
        await h.sql`UPDATE events SET attachments = ${h.sql.json([
          { artifact_id: artifact.artifactId, download_url: artifact.downloadUrl },
        ])} WHERE id = ${event.id}`;
        const other = await createTestEvent({
          organization_id: h.workspace.org.id, connection_id: connectionId, feed_id: Number(feed.id), content: 'Unrelated',
        });
        await arrivalsSettled();

        for (const [index, projection] of ['id, occurred_at, attachments', 'id, occurred_at, origin_id, attachments'].entries()) {
          const consumer = await h.workspace.owner.automations.create({
            slug: `projected-attachment-${scope}-${index}`, prompt: 'Read the report.',
            sources: [
              { name: 'content', query: `SELECT ${projection} FROM events WHERE id = ${event.id}` },
              { name: 'background', context: true, query: `SELECT id, attachments FROM events WHERE id = ${event.id}` },
              // A context row's id need not be its event's, so it may name another one.
              { name: 'mismatched', context: true, query: `SELECT ${other.id} AS id, attachments || 'null'::jsonb AS attachments FROM events WHERE id = ${event.id}` },
            ],
          }) as { automation_id: string };
          type AttachmentRows = Array<{ attachments: Array<{ download_url: string }> }>;
          type AttachmentRead = {
            content: AttachmentRows;
            sources: { content: AttachmentRows; background: AttachmentRows; mismatched: AttachmentRows };
          };
          const preview = await h.workspace.member.knowledge.read({
            automation_id: Number(consumer.automation_id), since: 'today', until: 'today',
          }) as AttachmentRead;
          const claimed = await h.workspace.owner.automations.claimNextWindow({ automation_id: consumer.automation_id });
          if (claimed.status !== 'claimed') throw new Error('Expected an attachment window claim');
          for (const read of [preview, claimed.context as AttachmentRead]) {
            expect(read.sources.content[0]).not.toHaveProperty('connection_id');
            expect(read.sources.content[0]).not.toHaveProperty('feed_id');
            expect(read.sources.mismatched[0].attachments[0].download_url).toBe(artifact.downloadUrl);
            for (const [{ attachments: [{ download_url: url }] }] of [read.content, read.sources.content, read.sources.background]) {
              const { pathname, search } = new URL(url);
              const response = await createPublicFileRoutes(store).request(pathname.replace(/^\/lobu/, '') + search);
              expect(response.status).toBe(200);
              expect(await response.text()).toBe('projected report');
            }
          }
        }
      } finally {
        core.mockRestore();
        rmSync(artifactsDir, { recursive: true, force: true });
      }
    });

    it('tightens a keyed output when a private source joins, and keeps it tight', async () => {
      const h = await setup(keyed);
      const { owner, member } = h.workspace;
      expect(await canRead(member, await digest(h, 'Digest with no sources'))).toBe(true);
      const shared = await addSource(h, 'org');
      expect(await canRead(member, await digest(h, 'Digest of shared sources'))).toBe(true);
      const connection = await addSource(h, 'private');
      const tightened = await digest(h, 'Digest of a private source');
      expect(await canRead(owner, tightened)).toBe(true);
      expect(await canRead(member, tightened)).toBe(false);

      await closeWindow(h, connection);
      await addEvent(h, shared);
      expect(await canRead(member, await digest(h, 'Digest of shared sources again'))).toBe(false);
      expect((await outputRows(h)).filter((row) => row.superseded_by === null)).toHaveLength(1);
    });

    it('tightens a keyed output whose earlier version named a shared source', async () => {
      const h = await setup(keyed);
      const shared = await addSource(h, 'org');
      const source = await addEvent(h, shared);
      await completeRun(h, { risks: [
        { content: 'Digest reply', metadata: { topic: 'digest' }, parent_event_id: source.id },
      ] });
      await addSource(h, 'private');
      expect(await canRead(h.workspace.member, await digest(h, 'Digest of a private source'))).toBe(false);
    });

    it('goes on updating its own output after the private connection is deleted', async () => {
      const h = await setup(keyed);
      const connection = await addSource(h, 'private');
      const first = await digest(h, 'Digest before reconnecting');
      await h.sql`UPDATE connections SET deleted_at = NOW() WHERE id = ${connection}`;
      await addSource(h, 'private');
      const reconnected = await digest(h, 'Digest after reconnecting');
      expect((await outputRows(h)).at(-1)).toMatchObject({ id: reconnected, supersedes_event_id: first });
      expect(await canRead(h.workspace.owner, reconnected)).toBe(true);
      expect(await canRead(h.workspace.member, reconnected)).toBe(false);
    });

    it('is not collected as an item of the connection it came from', async () => {
      const h = await setup({ risks: { event: 'observation' } });
      const connection = await addSource(h, 'private');
      const id = await digest(h, 'Digest of a private source');
      const other = (await h.api.automations.create({
        slug: 'connection-reader', prompt: 'Read the connection.', managed_agent_id: h.agentId,
        sources: [{ name: 'content', query: `@connection:${connection}` }],
      })) as { automation_id: string };
      const window = await h.api.knowledge.read({
        automation_id: Number(other.automation_id), since: 'today', until: 'today',
      }) as { content: { id: number; text_content?: string }[] };
      expect(window.content).toHaveLength(1);
      expect(window.content.map((row) => Number(row.id))).not.toContain(id);
    });
  });

  it('refuses a reply to an event the run agent is blocked from, but still updates its own output', async () => {
    const h = await setup({ risks: { event: 'observation', key: ['topic'] } });
    const { sql, workspace } = h;
    const client = h.api.withAuth({ agentId: h.agentId });
    const secret = await createTestEntity({
      name: 'Secret account', entity_type: 'secret',
      organization_id: workspace.org.id, created_by: workspace.users.owner.id,
    });
    const source = (entityIds: number[]) => createTestEvent({
      organization_id: workspace.org.id, entity_ids: entityIds, content: 'Terms',
    });
    const open = await source([h.bound.id]);
    const blocked = await source([h.bound.id, secret.id]);
    const reply = (parentId: number, topic: string) => ({
      risks: [{ content: topic, parent_event_id: parentId, metadata: { topic } }],
    });
    // Nothing is blocked yet: both parents and a linked output are accepted.
    await completeRun(h, { risks: [
      ...reply(open.id, 'open').risks, ...reply(blocked.id, 'blocked').risks,
      { content: 'linked', metadata: { topic: 'linked' }, entity_ids: [secret.id] },
    ] }, { client });
    const initial = await outputRows(h);
    expect(initial).toHaveLength(3);

    // The block lands after the window was read, so its token still grants the parent.
    const setBlock = () => denyAgentRecordRead(workspace.org.id, h.agentId, 'secret');
    const rewind = () => sql`UPDATE automations SET next_window_start = NOW() - INTERVAL '1 hour' WHERE id = ${h.automationId}`;
    await rewind();
    await expect(completeRun(h, reply(blocked.id, 'late reply'), { client, beforeComplete: setBlock }))
      .rejects.toMatchObject({ httpStatus: 404 });
    await rewind();
    expect(await outputRows(h)).toEqual(initial);
    await completeRun(h, { risks: [
      ...reply(open.id, 'open').risks, { content: 'replaced', metadata: { topic: 'linked' } },
    ] }, { client });
    const rows = await outputRows(h);
    expect(rows.slice(3).map((row) => row.supersedes_event_id)).toEqual([initial[0].id, initial[2].id]);
  });

  it('reads synced Drive document text and workspace notes through the catalog source', async () => {
    const entry = AUTOMATION_CATALOG_TEMPLATES.find(item => item.id === 'learn-from-documents');
    if (!entry) throw new Error('Missing document template');
    const h = await setup({}, undefined, entry.detail);
    const connection = await createTestConnection({
      organization_id: h.workspace.org.id, connector_key: 'google.drive',
      visibility: 'org', created_by: h.workspace.users.owner.id, createDefaultFeed: false,
    });
    // Drive emits origin_type=drive_file without a semantic_type override;
    // ingestion therefore persists drive_file as the semantic kind too.
    const driveDocument = {
      organization_id: h.workspace.org.id, connection_id: connection.id, connector_key: 'google.drive',
      origin_type: 'drive_file', semantic_type: 'drive_file',
      content: 'The agreement renews Friday.', metadata: { content_included: true },
    };
    const drive = await createTestEvent({ ...driveDocument, entity_id: h.bound.id });
    const content = await createTestEvent({
      organization_id: h.workspace.org.id, entity_id: h.bound.id, content: 'Stored document text.',
    });
    const note = await h.api.knowledge.save({
      entity_ids: [h.bound.id], semantic_type: 'note', content: 'Workspace note text.',
    }) as { id: number };
    await createTestEvent({ ...driveDocument, entity_id: h.companyA.id });
    await createTestEvent({ ...driveDocument, entity_id: h.bound.id, metadata: { content_included: false } });
    await createTestEvent({
      ...driveDocument, entity_id: h.bound.id, metadata: { content_included: true, content_truncated: true },
    });
    await createTestEvent({ ...driveDocument, entity_id: h.bound.id, automation_id: h.automationId });
    await createTestEvent({
      organization_id: h.workspace.org.id, entity_id: h.bound.id,
      semantic_type: 'change', content: 'Unrelated lifecycle event.',
    });
    await arrivalsSettled();

    const result = await h.api.knowledge.read({
      automation_id: h.automationId, since: 'today', until: 'today',
    }) as { sources: { content: Array<{ id: number; payload_text: string }> } };
    expect(result.sources.content.map(row => Number(row.id)).sort()).toEqual([drive.id, content.id, note.id].sort());
    expect(result.sources.content.find(row => Number(row.id) === drive.id)?.payload_text).toBe(driveDocument.content);
  });

  it('distills a document into independently revisable events through the catalog template', async () => {
    const entry = AUTOMATION_CATALOG_TEMPLATES.find(item => item.id === 'learn-from-documents');
    if (!entry) throw new Error('Missing document template');
    const h = await setup({}, undefined, entry.detail);
    const { sql, automationId } = h;
    const note = await h.api.knowledge.save({
      entity_ids: [h.bound.id], semantic_type: 'note',
      content: 'Renew Thursday. Prefer email. Approved annual billing. Send invoice.',
    }) as { id: number };
    const [source] = await sql<{ id: number; origin_id: string }>`SELECT id, origin_id FROM events WHERE id = ${note.id}`;
    const draft = (id: number, claim: string, content: string) => ({
      parent_event_id: id, content, idempotency_key: id + '-' + claim,
      metadata: { automation_id: automationId, source_event_id: id, source_scope: 'workspace', document_key: source.origin_id,
        claim_key: claim, evidence: content },
    });
    const first = {
      facts: [draft(source.id, 'renewal', 'Renew Thursday.')],
      observations: [draft(source.id, 'contact', 'Prefer email.')],
      decisions: [draft(source.id, 'billing', 'Approved annual billing.')],
      tasks: [draft(source.id, 'invoice', 'Send invoice.')],
    };
    await completeRun(h, first);
    // Replay the same document version in another run.
    await sql`UPDATE automations SET next_window_start = NOW() - INTERVAL '1 hour' WHERE id = ${automationId}`;
    await completeRun(h, first);
    const next = await h.api.knowledge.save({
      supersedes_event_id: source.id, content: 'Renew Friday. Prefer email.', semantic_type: 'note',
      entity_ids: [h.bound.id],
    }) as { id: number };
    await arrivalsSettled();
    const result = await h.api.knowledge.read({
      automation_id: h.automationId, since: 'today', until: 'today',
    }) as { sources: { content: Array<{ id: number; document_key: string }> } };
    const edited = result.sources.content.find(row => Number(row.id) === next.id);
    expect(edited?.document_key).toBe(source.origin_id);
    const revision = draft(next.id, 'renewal', 'Renew Friday.');
    revision.metadata.document_key = edited!.document_key;
    // The server supplies the Automation scope even if the model copies an example id.
    revision.metadata.automation_id = automationId + 1;
    await completeRun(h, { facts: [revision], observations: [], decisions: [], tasks: [] });
    const rows = await sql`SELECT semantic_type, payload_text, superseded_by, origin_parent_id, metadata
      FROM events WHERE automation_id = ${automationId} ORDER BY id`;
    expect(rows).toHaveLength(5);
    expect(rows.find(r => r.payload_text === 'Renew Thursday.')?.superseded_by).toBeTruthy();
    expect(rows.filter(r => !r.superseded_by).map(r => r.payload_text).sort()).toEqual([
      'Approved annual billing.', 'Prefer email.', 'Renew Friday.', 'Send invoice.',
    ]);
    expect(rows.find(r => r.semantic_type === 'observation')?.origin_parent_id).toBe(source.origin_id);
    expect(rows.find(r => r.payload_text === 'Renew Friday.')?.metadata).toMatchObject({
      automation_id: automationId, source_event_id: next.id, evidence: 'Renew Friday.',
    });
  });

  it('rejects incomplete evidence before writing any document events', async () => {
    const entry = AUTOMATION_CATALOG_TEMPLATES.find(item => item.id === 'learn-from-documents');
    if (!entry) throw new Error('Missing document template');
    const h = await setup({}, undefined, entry.detail);
    const source = await createTestEvent({
      organization_id: h.workspace.org.id, entity_id: h.bound.id, content: 'Renew Thursday.',
    });
    await expect(completeRun(h, {
      facts: [{ content: 'Renew Monday.', parent_event_id: source.id, idempotency_key: 'unsupported',
        metadata: { automation_id: h.automationId, source_event_id: source.id, source_scope: 'workspace', document_key: source.origin_id,
          claim_key: 'renewal', evidence: '   ' } }],
      observations: [], decisions: [], tasks: [],
    })).rejects.toThrow(/evidence/);
    expect(await h.sql`SELECT id FROM events WHERE automation_id = ${h.automationId}`).toHaveLength(0);
  });

  it('links each output row to the entities it names, replacing the bound entity', async () => {
    const h = await setup({ risks: { event: 'observation' } });
    await completeRun(h, {
      risks: [
        { content: 'renewal risk: Red', entity_ids: [h.companyA.id] },
        { content: 'renewal risk: Amber', entity_ids: [h.companyB.id] },
      ],
    });

    const rows = await outputRows(h);
    expect(rows.map((row) => [row.payload_text, row.entity_ids])).toEqual([
      ['renewal risk: Red', [h.companyA.id]],
      ['renewal risk: Amber', [h.companyB.id]],
    ]);
  });

  it('keeps the bound-entity linkage when a row omits entity_ids', async () => {
    const h = await setup({ risks: { event: 'observation' } });
    await completeRun(h, {
      risks: [
        { content: 'portfolio summary' },
        { content: 'company B only', entity_ids: [h.companyB.id] },
      ],
    });

    const rows = await outputRows(h);
    expect(rows.map((row) => [row.payload_text, row.entity_ids])).toEqual([
      ['portfolio summary', [h.bound.id]],
      ['company B only', [h.companyB.id]],
    ]);
  });

  it('validates a custom event kind against the row links instead of the bound entity', async () => {
    const h = await setup({ risks: { event: 'renewal_risk' } }, {
      renewal_risk: {
        metadataSchema: {
          type: 'object',
          properties: { portfolio: { type: 'boolean' } },
          required: ['portfolio'],
        },
      },
    });
    const typed = await createTestEntity({
      name: 'Typed company',
      entity_type: 'renewal-account',
      organization_id: h.workspace.org.id,
      created_by: h.workspace.users.owner.id,
    });
    await h.sql`
      UPDATE entity_types
      SET event_kinds = ${h.sql.json({ renewal_risk: { description: 'Renewal risk' } })}
      WHERE organization_id = ${h.workspace.org.id} AND slug = 'renewal-account'
    `;

    await completeRun(h, {
      risks: [{
        content: 'renewal risk: Red',
        metadata: { risk: 'red' },
        entity_ids: [h.companyA.id, typed.id],
      }],
    });
    const rows = await outputRows(h);
    expect(rows).toHaveLength(1);
    expect(rows[0].entity_ids).toEqual([h.companyA.id, typed.id]);

    await expect(
      completeRun(h, {
        risks: [{ content: 'untyped company', entity_ids: [h.companyA.id] }],
      })
    ).rejects.toThrow(/Invalid event in outputs\.risks\[0\]/);
    expect(await outputRows(h)).toEqual(rows);
  });

  it('rejects an entity from another organization and writes nothing', async () => {
    const h = await setup({ risks: { event: 'observation' } });
    const other = await TestWorkspace.create({ name: 'Foreign Org' });
    const foreign = await createTestEntity({
      name: 'Foreign company',
      organization_id: other.org.id,
      created_by: other.users.owner.id,
    });

    await expect(
      completeRun(h, {
        risks: [
          { content: 'renewal risk: Red', entity_ids: [h.companyA.id] },
          { content: 'leak attempt', entity_ids: [foreign.id] },
        ],
      })
    ).rejects.toThrow(/outputs\.risks\[1\]\.entity_ids.*not found in this workspace/);
    expect(await outputRows(h)).toEqual([]);
  });

  it('rejects an entity id that does not exist', async () => {
    const h = await setup({ risks: { event: 'observation' } });
    await expect(
      completeRun(h, {
        risks: [{ content: 'ghost', entity_ids: [987654321] }],
      })
    ).rejects.toThrow(/outputs\.risks\[0\]\.entity_ids.*not found in this workspace/);
    expect(await outputRows(h)).toEqual([]);
  });

  it('rejects entity ids the run identity may not write', async () => {
    const h = await setup({ risks: { event: 'observation' } });
    const memberCtx: ToolContext = {
      organizationId: h.workspace.org.id,
      userId: h.workspace.users.member.id,
      memberRole: 'member',
      isAuthenticated: true,
    } as ToolContext;
    const [run] = await h.sql<{ id: number }>`
      INSERT INTO runs (organization_id, run_type, automation_id, approval_status, status)
      VALUES (${h.workspace.org.id}, 'automation', ${h.automationId}, 'auto', 'running')
      RETURNING id
    `;

    await expect(
      h.sql.begin((tx) =>
        persistAutomationEventOutput({
          tx: tx as unknown as DbClient,
          ctx: memberCtx,
          rows: [{ content: 'not mine to write', entity_ids: [h.companyA.id] }],
          outputName: 'risks',
          output: { event: 'observation' },
          automationId: h.automationId,
          versionId: null,
          organizationId: h.workspace.org.id,
          runId: Number(run.id),
          boundEntityIds: [h.bound.id],
          validContentIds: new Set<number>(),
          occurredAt: new Date().toISOString(),
        })
      )
    ).rejects.toMatchObject({ httpStatus: 403 });
    expect(await outputRows(h)).toEqual([]);
  });

  it('keeps key/supersede identity independent of entity linkage', async () => {
    const h = await setup({ risks: { event: 'observation', key: ['company'] } });
    await completeRun(h, {
      risks: [
        { content: 'A: Green', metadata: { company: 'a' }, entity_ids: [h.companyA.id] },
        { content: 'B: Green', metadata: { company: 'b' }, entity_ids: [h.companyB.id] },
      ],
    });
    await completeRun(h, {
      risks: [{ content: 'A: Red', metadata: { company: 'a' }, entity_ids: [h.companyA.id] }],
    });

    let rows = await outputRows(h);
    const [aV1, bV1, aV2] = rows;
    expect(aV2).toMatchObject({ payload_text: 'A: Red', supersedes_event_id: aV1.id, superseded_by: null });
    expect(aV2.entity_ids).toEqual([h.companyA.id]);
    expect(bV1).toMatchObject({ payload_text: 'B: Green', superseded_by: null });
    expect(bV1.entity_ids).toEqual([h.companyB.id]);

    // The key alone is the identity: one key cannot carry two entity linkages
    // in one run, even when the rows name different entities.
    await expect(
      completeRun(h, {
        risks: [
          { content: 'A on A', metadata: { company: 'a' }, entity_ids: [h.companyA.id] },
          { content: 'A on B', metadata: { company: 'a' }, entity_ids: [h.companyB.id] },
        ],
      })
    ).rejects.toThrow(/duplicate key \(company\)/);

    // A later version of a key carries ITS row's linkage, so re-pointing a key
    // moves the current head onto the newly named entity.
    await completeRun(h, {
      risks: [{ content: 'A: moved', metadata: { company: 'a' }, entity_ids: [h.companyB.id] }],
    });
    rows = await outputRows(h);
    const head = rows.find((row) => row.payload_text === 'A: moved');
    expect(head).toMatchObject({ supersedes_event_id: aV2.id, superseded_by: null });
    expect(head?.entity_ids).toEqual([h.companyB.id]);
  });
});
