/**
 * An Automation run's stored result quotes the events it was built from, so
 * every reader of run history (results, classification counts, run lists,
 * corrections) withholds a run whose sources the caller may not read: another
 * member's private connection, a restricted resource, or a record the caller's
 * agent is blocked from.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { eventReadScopeFromToolContext } from '../../../authz/event-read-scope';
import type { DbClient } from '../../../db/client';
import { querySql } from '../../../tools/admin/query_sql';
import { fingerprintAutomationSources } from '../../../tools/get_content/automation-mode';
import type { ToolContext } from '../../../tools/registry';
import { executeDataSources } from '../../../utils/execute-data-sources';
import { insertEvent } from '../../../utils/insert-event';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  createAutomationResultRun,
  createTestAgent,
  createTestConnection,
  createTestEntity,
  createTestEvent,
  denyAgentRecordRead,
  grantTestResource,
} from '../../setup/test-fixtures';
import { post } from '../../setup/test-helpers';
import { type TestApiClient, TestWorkspace } from '../../setup/test-mcp-client';

type RunKey = 'shared' | 'private' | 'blocked' | 'restricted';
const KEYS: RunKey[] = ['shared', 'private', 'blocked', 'restricted'];

describe('Automation run history read access', () => {
  let ws: TestWorkspace;
  let automationId: string;
  /** Two agents of the owner: one blocked from `vault` records, one from people. */
  let vaultAgentId: string;
  let memberAgentId: string;
  const runs = {} as Record<RunKey, number>;

  const present = (value: unknown, suffix: string) =>
    KEYS.filter((key) => JSON.stringify(value).includes(`${key}-${suffix}`));

  async function classify(eventId: number, slug: string) {
    const sql = getTestDb();
    const [facet] = await sql<{ id: number }[]>`
      INSERT INTO classify_facet (organization_id, slug, name, attribute_key, status, created_by)
      VALUES (${ws.org.id}, ${slug}, ${slug}, ${slug}, 'active', ${ws.users.owner.id})
      RETURNING id
    `;
    await sql`
      INSERT INTO event_classifications (event_id, classifier_id, "values", source, is_manual)
      VALUES (${eventId}, ${facet.id}, ARRAY['yes']::text[], 'user', true)
    `;
  }

  beforeAll(async () => {
    await cleanupTestDatabase();
    const sql = getTestDb();
    ws = await TestWorkspace.create({ name: 'Run History Org', visibility: 'public' });
    const owner = ws.users.owner.id;
    const entity = (name: string, type: string) =>
      createTestEntity({ name, entity_type: type, organization_id: ws.org.id, created_by: owner });
    const project = await entity('Garden project', 'project');
    const vault = await entity('Vault record', 'vault');
    const blockedAgent = async (name: string, type: string) => {
      const agent = await createTestAgent({ organizationId: ws.org.id, ownerUserId: owner, agentId: name });
      await denyAgentRecordRead(ws.org.id, agent.agentId, type);
      return agent.agentId;
    };
    vaultAgentId = await blockedAgent('history-agent', 'vault');
    memberAgentId = await blockedAgent('people-agent', '$member');

    // The owner, and only the owner, holds the restricted resource.
    const resource = await entity('Restricted repository', '$resource');
    await grantTestResource({ organizationId: ws.org.id, userId: owner, resourceId: resource.id });

    const connection = (visibility: 'org' | 'private') =>
      createTestConnection({
        organization_id: ws.org.id, connector_key: 'test.mailbox', created_by: owner, visibility,
        createDefaultFeed: false,
      });
    const shared = await connection('org');
    const own = await connection('private');
    const created = (await ws.owner.automations.create({
      entity_id: project.id, slug: 'history', name: 'History', prompt: 'Summarize.', managed_agent_id: vaultAgentId,
    } as never)) as { automation_id: string };
    automationId = created.automation_id;

    const source = {
      shared: { entity_id: project.id, connection_id: shared.id },
      private: { entity_id: project.id, connection_id: own.id },
      blocked: { entity_id: vault.id, connection_id: shared.id },
      restricted: { entity_id: resource.id },
    };
    for (const [day, key] of KEYS.entries()) {
      const event = await createTestEvent({
        organization_id: ws.org.id, content: `${key} source`, ...source[key],
      });
      await classify(event.id, `${key}-topic`);
      runs[key] = await createAutomationResultRun({
        automationId: Number(automationId), organizationId: ws.org.id,
        windowStart: `2026-11-0${day + 1}T00:00:00Z`, windowEnd: `2026-11-0${day + 2}T00:00:00Z`,
        extractedData: { summary: `${key}-result`, $automation_health: { status: "blocked", reason: `${key}-refusal` } },
      });
      await sql`
        INSERT INTO automation_run_events (run_id, event_id, automation_id)
        VALUES (${runs[key]}, ${event.id}, ${automationId})
      `;
      await sql`
        INSERT INTO automation_reactions
          (organization_id, automation_id, source_run_id, reaction_type, tool_name, tool_args)
        VALUES (${ws.org.id}, ${automationId}, ${runs[key]}, 'note', 'notify', ${sql.json({ text: `${key}-reaction` })})
      `;
      // Bookkeeping about the run links no record; it must not hide the run.
      const audit = await createTestEvent({
        organization_id: ws.org.id, content: 'tool call', semantic_type: 'audit',
      });
      await sql`UPDATE events SET run_id = ${runs[key]} WHERE id = ${audit.id}`;
      // The owner reads every source, so may correct every result.
      await ws.owner.automations.submitFeedback({
        automation_id: automationId, run_id: runs[key],
        corrections: [{ field_path: key, value: `${key}-correction`, note: `${key}-note` }],
      } as never);
    }
  });

  const readers = (): Array<[string, TestApiClient, RunKey[]]> => [
    ['the owner of every source', ws.owner, KEYS],
    ['another admin', ws.admin, ['shared', 'blocked']],
    ['a member', ws.member, ['shared', 'blocked']],
    ['an agent blocked from one record type', ws.withAuth({ agentId: vaultAgentId }), ['shared', 'private', 'restricted']],
    ['an agent blocked from people', ws.withAuth({ agentId: memberAgentId }), KEYS],
  ];

  it('returns results, classification counts and reactions of readable runs only', async () => {
    for (const [reader, client, expected] of [
      ...readers(),
      ['a signed-out visitor', ws.asAnonymous(), ['shared', 'blocked']] as const,
    ]) {
      const { windows } = (await client.automations.get({ automation_id: automationId } as never)) as {
        windows: unknown[];
      };
      expect(windows, reader).toHaveLength(expected.length);
      for (const part of ['result', 'topic', 'reaction']) {
        expect(present(windows, part), `${reader}: ${part}`).toEqual(expected);
      }
    }
  });

  it('lists, counts and opens readable runs only', async () => {
    for (const [reader, client, expected] of readers()) {
      const listed = (await client.operations.listRuns({ run_types: ['automation'] } as never)) as {
        runs: Array<{ id: number }>; total: number;
      };
      expect(listed.total, reader).toBe(expected.length);
      expect(listed.runs.map((run) => Number(run.id)).sort(), reader).toEqual(
        expected.map((key) => runs[key]).sort()
      );
      for (const key of KEYS) {
        const opened = client.operations.getRun(runs[key]);
        if (expected.includes(key)) expect(JSON.stringify(await opened), reader).toContain(`${key}-correction`);
        else await expect(opened, reader).rejects.toThrow(/not found/i);
      }
    }
  });

  it('returns corrections of readable runs only, and gives the next run the same ones', async () => {
    for (const [reader, client, expected] of readers()) {
      const { feedback } = (await client.automations.getFeedback({ automation_id: automationId } as never)) as {
        feedback: unknown[];
      };
      expect(feedback, reader).toHaveLength(expected.length);
      expect(present(feedback, 'correction'), reader).toEqual(expected);
      expect(present(feedback, 'note'), reader).toEqual(expected);

      const next = (await client.knowledge.read({
        automation_id: Number(automationId), since: 'today', until: 'today',
      } as never)) as { past_feedback?: string; past_reactions?: string };
      expect(present(next.past_feedback, 'correction'), reader).toEqual(expected);
      expect(present(next.past_reactions, 'reaction'), reader).toEqual(expected);
    }
  });

  it('keeps corrections of hidden and deleted runs from a signed-out visitor', async () => {
    const sql = getTestDb();
    // Retention once cleared the run link, so nothing says what this quotes.
    await sql`
      INSERT INTO events (organization_id, semantic_type, entity_ids, metadata)
      VALUES (${ws.org.id}, 'correction', '{}', ${sql.json({
        automation_id: Number(automationId), field_path: 'old', mutation: 'set', corrected_value: 'unlinked-correction',
      })})
    `;
    const response = await post(`/api/${ws.org.slug}/manage_automations`, {
      body: { action: 'get_feedback', automation_id: automationId },
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(present(body, 'correction')).toEqual(['shared', 'blocked']);
    expect(body).not.toContain('unlinked-correction');

    const visitor = ws.asAnonymous();
    expect(await visitor.knowledge.read({ semantic_type: 'correction', limit: 50 } as never)).toMatchObject({ content: [] });
    const stored = await sql`SELECT id FROM events WHERE organization_id = ${ws.org.id} AND semantic_type = 'correction'`;
    expect(stored).toHaveLength(KEYS.length + 1);
    for (const { id } of stored) {
      expect(await visitor.knowledge.read({ content_ids: [Number(id)] } as never)).toMatchObject({ content: [] });
    }

    const member = await ws.member.automations.getFeedback({ automation_id: automationId } as never);
    expect(JSON.stringify(member)).toContain('unlinked-correction');
  });

  it('refuses a correction to a run the caller cannot read, leaving its result alone', async () => {
    const correct = (client: TestApiClient, key: RunKey) =>
      client.automations.submitFeedback({
        automation_id: automationId, run_id: runs[key],
        corrections: [{ field_path: 'summary', value: 'overwritten' }],
      } as never);
    await expect(correct(ws.admin, 'private')).rejects.toThrow(/not found/i);
    const [row] = await getTestDb()`SELECT action_output->>'summary' AS summary FROM runs WHERE id = ${runs.private}`;
    expect(row.summary).toBe('private-result');
    await expect(correct(ws.admin, 'shared')).resolves.toMatchObject({ action: 'submit_feedback' });
  });

  it("returns feedback to its author alone in every other events read, and a member's note to all", async () => {
    const sql = getTestDb();
    const { owner, admin, member } = ws.users;
    const project = Number((await sql`SELECT entity_ids[1] AS id FROM automations WHERE id = ${automationId}`)[0].id);
    const feedback = { automation_id: Number(automationId), field_path: '$batch_reject', mutation: 'set' };
    const rows = {
      owner: { createdBy: owner.id, runId: runs.shared, metadata: feedback },
      member: { createdBy: member.id, runId: runs.shared, metadata: feedback },
      unlinked: { createdBy: null, runId: undefined, metadata: feedback },
      note: { createdBy: admin.id, runId: undefined, metadata: {} },
    };
    const keys = Object.keys(rows);
    const ids: number[] = [];
    for (const [key, row] of Object.entries(rows)) {
      ids.push(Number((await insertEvent({
        entityIds: [project], organizationId: ws.org.id, originId: `${key}-rejected`, title: `${key}-rejected`,
        content: `${key}-rejected proposals`, semanticType: 'correction', ...row,
      })).id));
    }
    const people: Array<[string, TestApiClient, string | null, string | null, string[]]> = [
      ['owner', ws.owner, owner.id, null, ['owner', 'note']],
      ['admin', ws.admin, admin.id, null, ['note']],
      ['member', ws.member, member.id, null, ['member', 'note']],
      ['visitor', ws.asAnonymous(), null, null, ['note']],
      ["owner's blocked agent", ws.withAuth({ agentId: vaultAgentId }), owner.id, vaultAgentId, ['note']],
    ];
    for (const [reader, client, userId, agentId, expected] of people) {
      const see = (value: unknown, read: string) =>
        expect(keys.filter((key) => JSON.stringify(value).includes(`${key}-rejected`)), `${reader}: ${read}`).toEqual(expected);
      const all = { semantic_type: 'correction', limit: 50 };
      const only = { ...all, entity_id: project, include_total: true };
      for (const [read, args] of Object.entries({
        list: only,
        workspace: all,
        search: { ...all, query: 'rejected proposals' },
        score: { ...only, sort_by: 'score' },
        history: { ...only, include_superseded: true },
      })) {
        const result = (await client.knowledge.read(args as never)) as { content: unknown[]; total: number };
        see(result.content, read);
        if ('include_total' in args) expect(result.total, `${reader}: ${read} total`).toBe(expected.length);
      }
      for (const [index, id] of ids.entries()) {
        const { content } = (await client.knowledge.read({ content_ids: [id] } as never)) as { content: unknown[] };
        expect(content, `${reader}: ${keys[index]}`).toHaveLength(expected.includes(keys[index]) ? 1 : 0);
      }

      const ctx = {
        organizationId: ws.org.id, userId, agentId, memberRole: userId && (agentId ? 'owner' : reader), isAuthenticated: userId !== null,
        tokenType: userId ? 'oauth' : 'anonymous', scopes: ['mcp:read', 'mcp:write', 'mcp:admin'],
      } as unknown as ToolContext;
      const query = "SELECT title FROM events WHERE semantic_type = 'correction'";
      if (userId) see(await querySql({ sql: query } as never, {} as never, ctx), 'query_sql');
      const { restrictions } = await eventReadScopeFromToolContext(sql as unknown as DbClient, ctx);
      see(await executeDataSources([{ name: 'rows', query }], { organizationId: ws.org.id, userId }, sql as unknown as DbClient, {
        entityReadRestrictions: restrictions, throwOnError: true,
      }), 'data source');
    }
  });

  it('keeps feedback of a deleted run for its author, the Automation and its creator', async () => {
    const sql = getTestDb();
    // Private only through what it produced: no linked input says so.
    const runId = await createAutomationResultRun({
      automationId: Number(automationId), organizationId: ws.org.id,
      windowStart: '2026-11-08T00:00:00Z', windowEnd: '2026-11-09T00:00:00Z', extractedData: { summary: 'x' },
    });
    const [mailbox] = await sql`SELECT id FROM connections WHERE organization_id = ${ws.org.id} AND visibility = 'private'`;
    const produced = await createTestEvent({ organization_id: ws.org.id, connection_id: mailbox.id, content: 'produced' });
    await sql`UPDATE events SET run_id = ${runId} WHERE id = ${produced.id}`;
    await insertEvent({
      entityIds: [], organizationId: ws.org.id, originId: `run_${runId}_batch_reject`, semanticType: 'correction',
      content: 'rejected', runId, createdBy: ws.users.member.id,
      metadata: { automation_id: Number(automationId), field_path: '$batch_reject', mutation: 'set', note: 'late-rejection' },
    });

    const readers = {
      creator: ws.owner,
      author: ws.member,
      admin: ws.admin,
      "creator's blocked agent": ws.withAuth({ agentId: vaultAgentId }),
      // Its managed agent is blocked too.
      automation: ws.withAuth({ userId: null, actingAutomationId: Number(automationId) }),
    };
    const found = async () => {
      const names = { listed: [] as string[], nextWindow: [] as string[] };
      for (const [name, client] of Object.entries(readers)) {
        const listed = await client.automations.getFeedback({ automation_id: automationId } as never);
        if (JSON.stringify(listed).includes('late-rejection')) names.listed.push(name);
        const next = (await client.knowledge.read({
          automation_id: Number(automationId), since: 'today', until: 'today',
        } as never)) as { past_feedback?: string };
        if (next.past_feedback?.includes('late-rejection')) names.nextWindow.push(name);
      }
      return names;
    };
    // Preparing its next window, the Automation reads as its creator.
    const reading = ['creator', "creator's blocked agent"];
    expect(await found()).toEqual({ listed: reading, nextWindow: [...reading, 'automation'] });
    await sql`DELETE FROM runs WHERE id = ${runId}`;
    const left = ['creator', 'author', 'automation'];
    expect(await found()).toEqual({ listed: left, nextWindow: left });
    const visitor = await post(`/api/${ws.org.slug}/manage_automations`, {
      body: { action: 'get_feedback', automation_id: automationId },
    });
    expect(visitor.status).toBe(200);
    expect(await visitor.text()).not.toContain('late-rejection');
  });

  it('keeps an Automation its feedback when a connection it read is removed', async () => {
    const sql = getTestDb();
    const agent = await createTestAgent({ organizationId: ws.org.id, ownerUserId: ws.users.owner.id, agentId: 'plain-agent' });
    const removed = await createTestConnection({
      organization_id: ws.org.id, connector_key: 'test.mailbox', created_by: ws.users.owner.id, visibility: 'org',
      createDefaultFeed: false,
    });
    const { automation_id: id } = (await ws.owner.automations.create({
      slug: 'kept', name: 'Kept', prompt: 'Summarize.', managed_agent_id: agent.agentId,
    } as never)) as { automation_id: string };
    const mail = await createTestEvent({ organization_id: ws.org.id, connection_id: removed.id, content: 'mail body' });
    const runId = await createAutomationResultRun({
      automationId: Number(id), organizationId: ws.org.id,
      windowStart: '2026-11-01T00:00:00Z', windowEnd: '2026-11-02T00:00:00Z', extractedData: { summary: 'x' },
    });
    await sql`INSERT INTO automation_run_events (run_id, event_id, automation_id) VALUES (${runId}, ${mail.id}, ${id})`;
    await ws.owner.automations.submitFeedback({
      automation_id: id, run_id: runId, corrections: [{ field_path: 'summary', value: 'kept-correction' }],
    } as never);
    await sql`UPDATE connections SET deleted_at = now() WHERE id = ${removed.id}`;

    const itself = ws.withAuth({ userId: null, actingAutomationId: Number(id) });
    const next = (await itself.knowledge.read({
      automation_id: Number(id), since: 'today', until: 'today',
    } as never)) as { past_feedback?: string };
    expect(next.past_feedback).toContain('kept-correction');
    const member = await ws.member.automations.getFeedback({ automation_id: id } as never);
    expect(JSON.stringify(member)).not.toContain('kept-correction');
  });

  it("does not feed a user's correction back to the Automation as source content", async () => {
    const sql = getTestDb();
    const [shared] = await sql`SELECT id FROM connections WHERE organization_id = ${ws.org.id} AND visibility = 'org'`;
    const { automation_id: id } = (await ws.owner.automations.create({
      slug: 'mail', name: 'Mail', prompt: 'Summarize.', managed_agent_id: memberAgentId,
      sources: [{ name: 'mail', query: `@connection:${shared.id}` }],
    } as never)) as { automation_id: string };
    const mail = await createTestEvent({ organization_id: ws.org.id, connection_id: shared.id, content: 'mail body' });
    const runId = await createAutomationResultRun({
      automationId: Number(id), organizationId: ws.org.id,
      windowStart: '2026-11-01T00:00:00Z', windowEnd: '2026-11-02T00:00:00Z', extractedData: { summary: 'x' },
    });
    await sql`INSERT INTO automation_run_events (run_id, event_id, automation_id) VALUES (${runId}, ${mail.id}, ${id})`;
    const [{ now: windowStart }] = await sql`SELECT clock_timestamp()::text AS now`;
    const { feedback_ids: [feedbackId] } = (await ws.owner.automations.submitFeedback({
      automation_id: id, run_id: runId, corrections: [{ field_path: 'summary', value: 'fixed' }],
    } as never)) as { feedback_ids: number[] };
    expect((await sql`SELECT connection_id, entity_ids::text AS links FROM events WHERE id = ${feedbackId}`)[0])
      .toEqual({ connection_id: null, links: '{}' });

    const next = {
      sql: sql as unknown as DbClient, automationId: Number(id), windowStart,
      windowEnd: new Date(Date.now() + 60_000).toISOString(),
    };
    expect(await fingerprintAutomationSources(next)).toMatchObject({ empty: true });
    const filtered = await ws.owner.knowledge.read({ connection_ids: [Number(shared.id)], limit: 50 } as never);
    expect(JSON.stringify(filtered)).toContain('mail body');
    expect(JSON.stringify(filtered)).not.toContain('correction');
  });

  it("shows the latest run's error to its readers only, and its status to all", async () => {
    const sql = getTestDb();
    for (const key of KEYS) {
      const [failed] = await sql`
        INSERT INTO runs (organization_id, run_type, automation_id, status, error_message, created_at, completed_at)
        VALUES (${ws.org.id}, 'automation', ${automationId}, 'failed', ${`${key}-error`}, clock_timestamp(), clock_timestamp())
        RETURNING id
      `;
      await sql`
        INSERT INTO automation_run_events (run_id, event_id, automation_id)
        SELECT ${failed.id}, event_id, automation_id FROM automation_run_events WHERE run_id = ${runs[key]}
      `;
      for (const [reader, client, expected] of readers()) {
        const { automation } = (await client.automations.get({ automation_id: automationId } as never)) as {
          automation: unknown;
        };
        const { automations } = (await client.automations.list({ automation_id: automationId } as never)) as {
          automations: unknown[];
        };
        const { items } = (await client.operations.listActivity({ kinds: ['automation'], aggregate: false } as never)) as {
          items: Array<{ run_id?: number }>;
        };
        const shown = expected.includes(key) ? [key] : [];
        // The newest completed report is restricted. A failed retry neither
        // erases its reason nor lets another reader see it or a stale one.
        const refusal = expected.includes('restricted') ? ['restricted'] : [];
        expect(present(automation, 'refusal'), reader).toEqual(refusal);
        expect(present(automations, 'refusal'), reader).toEqual(refusal);
        const card = items.filter((item) => Number(item.run_id) === Number(failed.id));
        expect({
          get: present(automation, 'error'), list: present(automations, 'error'), activity: present(card, 'error'),
        }, `${reader}: ${key}`).toEqual({ get: shown, list: shown, activity: shown });
        expect(automation, reader).toMatchObject({ automation_run: { status: 'failed' }, health: 'degraded' });
        expect(automations, reader).toMatchObject([{ automation_run_status: 'failed', health: 'degraded' }]);
      }
    }
  });
});
