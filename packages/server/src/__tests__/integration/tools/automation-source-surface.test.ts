/**
 * The verification has to hold at the WRITE SURFACES, not just in the helper.
 *
 * `manage_entity` merged the trusted session identity with the caller-declared
 * `automation_source` inline at seven places, and `save_content` took the
 * declared pair verbatim with no precedence at all. A unit test on the resolver
 * proves the rule; these prove the surfaces actually go through it, which is
 * the part a future refactor can silently undo.
 *
 * `automation_reactions` is the observable end of that path: a row appears with
 * the Automation credited for the write, or no row appears at all. Each case
 * pairs the forged declaration with an owned one, so a change that disabled
 * reaction tracking outright cannot make these pass by writing nothing.
 *
 * Of the unowned declarations, only the cross-org case is asserted here. A
 * NONEXISTENT id is invisible at this surface: the composite foreign key
 * already rejected the insert and the call site swallows the error, so the row
 * count was zero before this change too. Asserting it here would pass either
 * way — `automation-source-attribution` covers that case where the difference
 * is actually observable.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { clearInMemoryMcpSessionsForTests } from '../../../mcp-handler';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  createAutomationResultRun,
  createTestAccessToken,
  createTestAgent,
  createTestOAuthClient,
} from '../../setup/test-fixtures';
import { mcpToolsCall } from '../../setup/test-helpers';
import { TestApiClient, TestWorkspace } from '../../setup/test-mcp-client';

async function orgWithAutomationAndRun(name: string, slug: string) {
  const workspace = await TestWorkspace.create({ name });
  const ownerUserId = workspace.users.owner.id;
  const agent = await createTestAgent({
    organizationId: workspace.org.id,
    ownerUserId,
    agentId: `${slug}-agent`,
  });
  const api = await TestApiClient.for({
    organizationId: workspace.org.id,
    userId: ownerUserId,
    memberRole: 'owner',
  });
  const created = (await api.automations.create({
    slug,
    prompt: 'Anything.',
    managed_agent_id: agent.agentId,
  })) as { automation_id: string };
  const automationId = Number(created.automation_id);
  const runId = await createAutomationResultRun({
    automationId,
    organizationId: workspace.org.id,
    windowStart: '2026-01-01T00:00:00.000Z',
    windowEnd: '2026-01-08T00:00:00.000Z',
    createdBy: ownerUserId,
  });
  return {
    api,
    organizationId: workspace.org.id,
    orgSlug: workspace.org.slug,
    ownerUserId,
    automationId,
    runId,
  };
}

/** Every reaction row this org recorded, with the subject it acted on. */
async function subjectRows(organizationId: string) {
  const rows = await getTestDb()<{
    automation_id: number | string;
    source_run_id: number | string;
    reaction_type: string;
    entity_id: number | string | null;
  }>`
    SELECT automation_id, source_run_id, reaction_type, entity_id
    FROM automation_reactions
    WHERE organization_id = ${organizationId}
    ORDER BY id
  `;
  return rows.map((row) => ({
    automation_id: Number(row.automation_id),
    run_id: Number(row.source_run_id),
    reaction_type: row.reaction_type,
    entity_id: row.entity_id === null ? null : Number(row.entity_id),
  }));
}

/** The credit alone, for cases where the subject is not what is under test. */
async function reactionRows(organizationId: string) {
  const rows = await subjectRows(organizationId);
  return rows.map(({ automation_id, run_id }) => ({ automation_id, run_id }));
}

describe('write surfaces refuse an unowned automation_source', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  it('keeps only owned credit when save_memory also declares another org’s Automation', async () => {
    const victim = await orgWithAutomationAndRun('Surface Victim', 's-victim');
    const attacker = await orgWithAutomationAndRun('Surface Attacker', 's-attacker');

    await attacker.api.knowledge.save({
      semantic_type: 'note',
      metadata: {},
      title: 'Owned credit',
      content: 'Attributed to this organization’s Automation.',
      automation_source: {
        automation_id: attacker.automationId,
        run_id: attacker.runId,
      },
    });

    await attacker.api.knowledge.save({
      semantic_type: 'note',
      metadata: {},
      title: 'Borrowed credit',
      content: 'Attributed to an Automation this org does not own.',
      automation_source: {
        automation_id: victim.automationId,
        run_id: victim.runId,
      },
    });

    await expect(reactionRows(attacker.organizationId)).resolves.toEqual([
      { automation_id: attacker.automationId, run_id: attacker.runId },
    ]);
    await expect(reactionRows(victim.organizationId)).resolves.toEqual([]);
  });

  it('keeps only owned credit when manage_entity also declares another org’s Automation', async () => {
    const victim = await orgWithAutomationAndRun('Entity Victim', 'e-victim');
    const attacker = await orgWithAutomationAndRun('Entity Attacker', 'e-attacker');
    await attacker.api.entity_schema.createType({ slug: 'company', name: 'Company' });
    await attacker.api.entity_schema.createRelType({ slug: 'related', name: 'Related' });
    const from = (await attacker.api.entities.create({
      entity_type: 'company',
      name: 'From',
    })) as { entity: { id: number } };
    const to = (await attacker.api.entities.create({
      entity_type: 'company',
      name: 'To',
    })) as { entity: { id: number } };
    const borrowedTo = (await attacker.api.entities.create({
      entity_type: 'company',
      name: 'Borrowed To',
    })) as { entity: { id: number } };
    const foreignSource = { automation_id: victim.automationId, run_id: victim.runId };
    const uncredited = await attacker.api.entities.create({
      entity_type: 'company', name: 'Uncredited', automation_source: foreignSource,
    });
    expect(uncredited.entity).toHaveProperty('id');
    await attacker.api.entities.update({
      entity_id: uncredited.entity!.id as number, name: 'Still uncredited', automation_source: foreignSource,
    });
    await attacker.api.entities.delete({ entity_id: uncredited.entity!.id as number, automation_source: foreignSource });

    await attacker.api.entities.link({
      from_entity_id: from.entity.id,
      to_entity_id: to.entity.id,
      relationship_type_slug: 'related',
      automation_source: {
        automation_id: attacker.automationId,
        run_id: attacker.runId,
      },
    });

    await attacker.api.entities.link({
      from_entity_id: from.entity.id,
      to_entity_id: borrowedTo.entity.id,
      relationship_type_slug: 'related',
      automation_source: {
        automation_id: victim.automationId,
        run_id: victim.runId,
      },
    });

    await expect(reactionRows(attacker.organizationId)).resolves.toEqual([
      { automation_id: attacker.automationId, run_id: attacker.runId },
    ]);
    await expect(reactionRows(victim.organizationId)).resolves.toEqual([]);
  });

  it('drops a same-org mismatched run but retains a conflicting trusted session stamp', async () => {
    const org = await orgWithAutomationAndRun('Verified source', 'verified-source');
    const other = await org.api.automations.create({ slug: 'other-source', prompt: 'Anything.' });
    const otherId = Number(other.automation_id);
    const [user] = await getTestDb()`SELECT created_by FROM automations WHERE id = ${org.automationId}`;
    const otherRun = await createAutomationResultRun({ automationId: otherId, organizationId: org.organizationId,
      windowStart: '2026-01-01T00:00:00.000Z', windowEnd: '2026-01-08T00:00:00.000Z', createdBy: String(user.created_by) });
    await org.api.entity_schema.createType({ slug: 'synthetic-item', name: 'Synthetic item' });
    const row = await org.api.entities.create({ entity_type: 'synthetic-item', name: 'Uncredited',
      automation_source: { automation_id: org.automationId, run_id: otherRun } });
    await expect(reactionRows(org.organizationId)).resolves.toEqual([]);
    const stamped = org.api.withAuth({ actingAutomationId: org.automationId, actingRunId: org.runId });
    await stamped.entities.update({ entity_id: row.entity!.id as number, name: 'Session-owned',
      automation_source: { automation_id: otherId, run_id: otherRun } });
    await expect(reactionRows(org.organizationId)).resolves.toEqual([
      { automation_id: org.automationId, run_id: org.runId },
    ]);
  });
});

/**
 * The trusted half of the rule, which the cross-org cases above cannot reach.
 *
 * `resolveAutomationAttribution` already prefers `ctx.actingAutomationId` over
 * any declaration, but `manage_entity` and `save_content` only CALL it when the
 * caller supplied `automation_source`. A reaction's own session carries the
 * stamped id and no declaration, so both surfaces credited nobody and wrote no
 * row at all — which is why `automation_reactions` cannot answer what a
 * reaction acted on.
 *
 * `entity_id` is asserted, not just the credit: the subject is the whole point
 * of the row. A fix that recorded attribution but dropped the entity would pass
 * a credit-only assertion and still leave the table useless.
 */
describe('write surfaces credit a stamped acting Automation with no declaration', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  it('credits manage_entity and records the subject when a reaction declares nothing', async () => {
    const org = await orgWithAutomationAndRun('Acting Entity', 'a-entity');
    await org.api.entity_schema.createType({ slug: 'employee', name: 'Employee' });
    const created = (await org.api.entities.create({
      entity_type: 'employee',
      name: 'Ada',
    })) as { entity: { id: number } };

    // The half of a reaction session these surfaces read: the stamped pair with
    // no declaration. The full session `reaction-executor.ts` builds (no user,
    // system scopes) runs end to end in `reaction-crash-safety`.
    const reaction = org.api.withAuth({
      actingAutomationId: org.automationId,
      actingRunId: org.runId,
    });
    await reaction.entities.update({
      entity_id: created.entity.id,
      metadata: { provisioning_status: 'provisioned' },
    });

    await expect(subjectRows(org.organizationId)).resolves.toEqual([
      {
        automation_id: org.automationId,
        run_id: org.runId,
        reaction_type: 'entity_updated',
        entity_id: created.entity.id,
      },
    ]);
  });

  it('credits save_memory when a reaction declares nothing', async () => {
    const org = await orgWithAutomationAndRun('Acting Save', 'a-save');
    const reaction = org.api.withAuth({
      actingAutomationId: org.automationId,
      actingRunId: org.runId,
    });

    await reaction.knowledge.save({
      semantic_type: 'note',
      metadata: {},
      title: 'Stamped credit',
      content: 'Attributed from the acting session, not a declaration.',
    });

    await expect(subjectRows(org.organizationId)).resolves.toEqual([
      {
        automation_id: org.automationId,
        run_id: org.runId,
        reaction_type: 'content_saved',
        entity_id: null,
      },
    ]);
  });
});

/**
 * The same rule through a script. A `run_sdk` call reaches `manage_entity` from
 * inside the isolate, whose host callbacks do not carry Node's async context, so
 * the scope `executeTool` sets around the tool never reaches the change event.
 * The record's history must still credit a verified declaration — and refuse a
 * foreign one — exactly as the direct call does.
 */
describe('a run_sdk script attributes its record changes like a direct call', () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
    clearInMemoryMcpSessionsForTests();
  });

  it('credits the change event to a verified declared Automation only', async () => {
    const victim = await orgWithAutomationAndRun('Script Victim', 'r-victim');
    const org = await orgWithAutomationAndRun('Script Org', 'r-org');
    await org.api.entity_schema.createType({ slug: 'synthetic-item', name: 'Synthetic item' });
    const created = (await org.api.entities.create({
      entity_type: 'synthetic-item',
      name: 'Scripted',
    })) as { entity: { id: number } };
    const oauthClient = await createTestOAuthClient();
    const { token } = await createTestAccessToken(
      org.ownerUserId,
      org.organizationId,
      oauthClient.client_id,
      { scope: 'mcp:read mcp:write profile:read' }
    );
    const update = async (status: string, source: { automation_id: number; run_id: number }) => {
      const input = {
        entity_id: created.entity.id,
        metadata: { status },
        automation_source: source,
      };
      const result = await mcpToolsCall<{ success: boolean }>(
        'run_sdk',
        { script: `export default async (_ctx, client) => client.entities.update(${JSON.stringify(input)});` },
        { token, orgSlug: org.orgSlug }
      );
      expect(result.success).toBe(true);
    };

    await update('owned', { automation_id: org.automationId, run_id: org.runId });
    await update('borrowed', { automation_id: victim.automationId, run_id: victim.runId });

    const changes = await getTestDb()<{ automation_id: number | string | null; status: string }>`
      SELECT automation_id, metadata->'changes'->0->>'new' AS status
      FROM events
      WHERE ${created.entity.id} = ANY(entity_ids)
        AND metadata->>'_lobu_event_type' = 'entity.updated'
      ORDER BY id
    `;
    expect(
      changes.map((row) => ({
        status: row.status,
        automation_id: row.automation_id === null ? null : Number(row.automation_id),
      }))
    ).toEqual([
      { status: 'owned', automation_id: org.automationId },
      { status: 'borrowed', automation_id: null },
    ]);
  });
});
