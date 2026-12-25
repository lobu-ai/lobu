/**
 * Loop policy cutover (`20261126040000_backfill_loop_policies.sql`): agent
 * guardrails the workspace library held must still be enforced once converted,
 * so the converted rows are read back through the production policy reader.
 * The case replays the migrations' up sections inside a transaction that is
 * ROLLED BACK, so the shared integration DB is not mutated.
 */

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { getDb } from '../../../db/client';
import { listEntityApprovalPolicies } from '../../../authz/entity-policy';
import { loadMigrationUpSection } from '../../../db/migration-loader';
import { createTestOrganization } from '../../setup/test-fixtures';

const CREATE_LIBRARY = '20261125120000_workspace_skills_and_guardrails.sql';
const MIGRATION = '20261125140000_workspace_guardrails_reader_cutover.sql';
const POLICY_CUTOVER = '20261126040000_backfill_loop_policies.sql';
const RETIRE_LIBRARY = '20261126050000_drop_legacy_workspace_guardrails.sql';

function resolveMigrationsDir(): string {
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, 'db/migrations');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('Could not locate db/migrations from the test directory');
}

class Rollback extends Error {}

type Sql = ReturnType<typeof getDb>;

const synth = (prefix: string) => `${prefix}-${randomBytes(5).toString('hex')}`;

/**
 * Run `body` in a transaction that always rolls back, returning its result.
 * A later migration dropped the legacy agent column(s) this backfill reads, so
 * the transaction first restores the schema the backfill ran against: an
 * install upgrading from before the cutover still runs it on that schema.
 */
async function inRollback<T>(body: (tx: Sql) => Promise<T>): Promise<T> {
  let result: T | undefined;
  try {
    await getDb().begin(async (tx: Sql) => {
      await tx.unsafe(`ALTER TABLE agents
        ADD COLUMN guardrails jsonb DEFAULT '[]'::jsonb,
        ADD COLUMN guardrails_inline jsonb DEFAULT '[]'::jsonb`);
      await tx.unsafe(loadMigrationUpSection(resolveMigrationsDir(), CREATE_LIBRARY));
      await tx`DROP INDEX IF EXISTS write_approval_policies_loop_lookup`;
      result = await body(tx);
      throw new Rollback();
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
  return result as T;
}

async function insertAgent(tx: Sql, orgId: string, agentId: string, guardrails: string[]) {
  await tx`
    INSERT INTO agents (id, organization_id, name, owner_platform, owner_user_id, guardrails)
    VALUES (${agentId}, ${orgId}, ${agentId}, 'lobu', 'synthetic-owner', ${tx.json(guardrails)})
  `;
}

const up = () => loadMigrationUpSection(resolveMigrationsDir(), MIGRATION);

describe('loop policy cutover', () => {
  it('copies active checks to the same agent', async () => {
    const orgId = (await createTestOrganization()).id;
    const agentId = synth('agent');
    await inRollback(async (tx) => {
      await insertAgent(tx, orgId, agentId, ['secret-scan', 'pii-scan', 'forbidden-tools']);
      await tx.unsafe(up());
      const retire = loadMigrationUpSection(resolveMigrationsDir(), RETIRE_LIBRARY);
      await expect(tx.savepoint((sp: Sql) => sp.unsafe(retire))).rejects.toThrow(
        'Complete the loop policy backfill'
      );
      await tx`
        INSERT INTO workspace_guardrails (id, organization_id, name, config, enabled, archived_at)
        VALUES
          (${synth('guardrail')}, ${orgId}, 'archived', '{"builtin":"secret-scan"}', true, now()),
          (${synth('guardrail')}, ${orgId}, 'disabled', '{"builtin":"pii-scan"}', false, null)
      `;
      // These rows have a distinct subject so an accidental conversion is visible.
      await tx`
        INSERT INTO workspace_guardrail_subjects (guardrail_id, organization_id, principal_kind, principal_id)
        SELECT id, organization_id, 'agent', NULL FROM workspace_guardrails
        WHERE organization_id = ${orgId} AND name IN ('disabled', 'archived')
      `;

      await tx.unsafe(loadMigrationUpSection(resolveMigrationsDir(), POLICY_CUTOVER));
      const summaries = async (hook: 'message_in' | 'reply_out' | 'tool_call') => {
        const policies = await listEntityApprovalPolicies(orgId, 'connector_action', tx, hook);
        expect(policies.every(rule => rule.principalKind === 'agent' && rule.principalId === agentId &&
          rule.effects.execute === 'deny' && rule.kind === 'guardrail')).toBe(true);
        return policies.map(rule => ({ when: rule.condition, tools: rule.toolPatterns }));
      };
      const messageRules = await summaries('message_in');
      const replyRules = await summaries('reply_out');
      const toolRules = await summaries('tool_call');
      expect(messageRules).toEqual([
        { when: [{ scan: 'pii', field: '/text' }], tools: null },
      ]);
      expect(replyRules).toEqual(expect.arrayContaining([
        { when: [{ scan: 'secrets', field: '/text' }], tools: null },
        { when: [{ scan: 'pii', field: '/text' }], tools: null },
      ]));
      expect(toolRules).toEqual(expect.arrayContaining([
        { when: [{ scan: 'pii', field: '/arguments' }], tools: null },
        { when: null, tools: ['delete_branch', 'delete_repo', 'drop_table'] },
      ]));

      await tx.unsafe(retire);
      const [tables] = await tx`
        SELECT to_regclass('public.workspace_guardrails') AS guardrails,
               to_regclass('public.workspace_guardrail_subjects') AS subjects
      `;
      expect(tables).toEqual({ guardrails: null, subjects: null });
      expect(await summaries('message_in')).toEqual(messageRules);
      expect(await summaries('reply_out')).toEqual(replyRules);
      expect(await summaries('tool_call')).toEqual(toolRules);
    });
  });
});
