/**
 * `run_sdk` MCP tool round-trip through the sandbox.
 *
 * Complementary to sandbox/client-sdk-org and namespace-dispatch (which test
 * the SDK directly): this exercises the wire path — JSON-RPC → tool dispatch
 * → isolated-vm → SDK call → response shape.
 *
 * Skipped automatically if isolated-vm cannot load (e.g. an unsupported local
 * Node major); CI pins Node 26 where the abi147 prebuild ships.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { describeError, initTracing, shutdownTracing, SpanStatusCode } from '@lobu/core';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import {
  addUserToOrganization,
  createTestAccessToken,
  createTestEvent,
  createTestOAuthClient,
  createTestOrganization,
  createTestUser,
} from '../../setup/test-fixtures';
import { TestApiClient, TestMcpClient } from '../../setup/test-mcp-client';
import { createAuthProfile } from '../../../utils/auth-profiles';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';

function isolatedVmAvailable(): boolean {
  // isolated-vm 7 ships an abi147 (Node 26) prebuild. We can't actually try
  // `new Isolate()` to detect — on a wrong ABI it segfaults. Gate on ABI + the
  // package being on disk (bun install optional dep).
  if (process.versions.modules !== '147') return false;
  const root = fileURLToPath(new URL('../../../../../../', import.meta.url));
  return existsSync(join(root, 'node_modules/isolated-vm'));
}

describe('sandbox run (wire)', () => {
  let orgSlug: string;
  let token: string;
  const isolatedAvailable = isolatedVmAvailable();

  beforeAll(async () => {
    await cleanupTestDatabase();

    const org = await createTestOrganization({ name: 'Sandbox Wire Org' });
    const user = await createTestUser({ email: 'sandbox-wire@test.com' });
    await addUserToOrganization(user.id, org.id, 'owner');
    const oauthClient = await createTestOAuthClient();
    const oauthResult = await createTestAccessToken(user.id, org.id, oauthClient.client_id, {
      scope: 'mcp:read mcp:write mcp:admin',
    });

    orgSlug = org.slug;
    token = oauthResult.token;

    const profile = await createAuthProfile({
      organizationId: org.id,
      connectorKey: 'postgres',
      displayName: 'Wire DB',
      profileKind: 'env',
      authData: { DATABASE_URL: process.env.DATABASE_URL as string },
    });
    await getTestDb()`
      INSERT INTO connections
        (organization_id, connector_key, slug, display_name, status, auth_profile_id, visibility, created_by, created_at, updated_at)
      VALUES
        (${org.id}, 'postgres', 'wire-db', 'Wire DB', 'active', ${profile.id}, 'org', ${user.id}, NOW(), NOW())
    `;

    const seedClient = await TestApiClient.for({
      organizationId: org.id,
      userId: user.id,
      memberRole: 'owner',
    });
    await seedClient.entity_schema.createType({
      slug: 'company',
      name: 'Company',
    });
    await seedClient.entities.create({ entity_type: 'company', name: 'Sandbox Co' });
    await seedClient.entity_schema.createType({
      slug: 'net-worth-snapshot',
      name: 'Net Worth Snapshot',
      backing: {
        sql: `SELECT
          latest.week,
          SUM(latest.net_worth_gbp) OVER () AS net_worth_gbp,
          SUM(latest.net_worth_low_gbp) OVER () AS net_worth_low_gbp,
          SUM(latest.net_worth_high_gbp) OVER () AS net_worth_high_gbp,
          latest.breakdowns,
          latest.previous,
          latest.attribution
        FROM (
          SELECT
            metadata->>'week' AS week,
            (metadata->>'net_worth_gbp')::numeric AS net_worth_gbp,
            (metadata->'net_worth_range_gbp'->>'low')::numeric AS net_worth_low_gbp,
            (metadata->'net_worth_range_gbp'->>'high')::numeric AS net_worth_high_gbp,
            metadata->'breakdowns' AS breakdowns,
            metadata->'previous' AS previous,
            metadata->'attribution' AS attribution
          FROM events
          WHERE semantic_type = 'summary'
            AND metadata->>'schema' = 'net-worth-snapshot/v4'
          ORDER BY created_at DESC, id DESC
          LIMIT 1
        ) latest`,
      },
    });
    await createTestEvent({
      organization_id: org.id,
      content: 'weekly household net worth',
      semantic_type: 'summary',
      metadata: {
        schema: 'net-worth-snapshot/v4',
        week: '2026-W33',
        net_worth_gbp: 2_685_826.12,
        net_worth_range_gbp: { low: 2_547_076.12, high: 2_839_576.12 },
        breakdowns: {
          by_source: [
            { key: 'midas', value_gbp: 805_829.74 },
            { key: 'property', value_gbp: 652_500 },
          ],
        },
        previous: { week: '2026-W32', event_id: 41, net_worth_gbp: 1_342.5 },
        attribution: { fx_gbp: 12_345.67, total_gbp: 45_678.9 },
      },
    });
  });

  it('runs a trivial script and returns its result', async (testCtx) => {
    if (!isolatedAvailable) return testCtx.skip();
    const client = new TestMcpClient({ token, orgSlug });
    const result = await client.runSdk<unknown>(
      `export default async (_ctx, _client) => ({ ok: true, n: 42 });`
    );
    const json = JSON.stringify(result);
    expect(json).toContain('"ok":true');
    expect(json).toContain('"n":42');
  });

  it('runs a script that calls into client.entities.list (real SDK round-trip)', async (testCtx) => {
    if (!isolatedAvailable) return testCtx.skip();
    const client = new TestMcpClient({ token, orgSlug });
    const result = await client.runSdk<unknown>(
      `export default async (_ctx, client) => {
         const list = await client.entities.list({ entity_type: 'company' });
         return { count: list.entities?.length ?? 0 };
       };`
    );
    const json = JSON.stringify(result);
    // We seeded one company; the script should see it.
    expect(json).toContain('"count":1');
  });

  it('run_sdk can list schedules via client.schedules.list', async (testCtx) => {
    if (!isolatedAvailable) return testCtx.skip();
    const client = new TestMcpClient({ token, orgSlug });
    const result = await client.runSdk<unknown>(
      `export default async (_ctx, client) => {
         const out = await client.schedules.list();
         return { hasSchedules: Array.isArray(out.schedules) };
       };`
    );
    expect(JSON.stringify(result)).toContain('"hasSchedules":true');
  });

  it('query_sdk can list Automations via client.automations.list', async (testCtx) => {
    if (!isolatedAvailable) return testCtx.skip();
    const client = new TestMcpClient({ token, orgSlug });
    const result = await client.querySdk<unknown>(
      `export default async (_ctx, client) => {
         const out = await client.automations.list({ status: 'active' });
				 return { hasAutomations: Array.isArray(out.automations) };
       };`
    );
    expect(JSON.stringify(result)).toContain('"hasAutomations":true');
  });

  it('run_sdk can create an agent via client.agents.create', async (testCtx) => {
    if (!isolatedAvailable) return testCtx.skip();
    const client = new TestMcpClient({ token, orgSlug });
    const result = await client.runSdk<unknown>(
      `export default async (_ctx, client) => {
         const out = await client.agents.create({
           agent_id: 'wire-test-agent',
           name: 'Wire Test Agent',
         });
         return out;
       };`,
      { timeout_ms: 15_000 }
    );
    expect(JSON.stringify(result)).toContain('"action":"create"');
  });

  it('query_sdk can list metrics via client.metrics.list', async (testCtx) => {
    if (!isolatedAvailable) return testCtx.skip();
    const client = new TestMcpClient({ token, orgSlug });
    const result = await client.querySdk<unknown>(
      `export default async (_ctx, client) => {
         const out = await client.metrics.list();
         return { hasCatalog: Array.isArray(out.entity_types) };
       };`
    );
    expect(JSON.stringify(result)).toContain('"hasCatalog":true');
  });

  it('discovers and queries net worth through the public MCP and SDK sandbox', async (testCtx) => {
    if (!isolatedAvailable) return testCtx.skip();
    const client = new TestMcpClient({ token, orgSlug });

    const discovery = JSON.stringify(await client.searchSdk({ query: 'net worth' }));
    expect(discovery).toContain('metrics.list');
    expect(discovery).toContain('metrics.query');

    const result = await client.querySdk<unknown>(
      `export default async (_ctx, client) => {
         const catalog = await client.metrics.list({ q: 'net worth' });
         const metric = catalog.entity_types.find(
           (entry) => entry.entity_type === 'net-worth-snapshot'
         );
         const snapshot = await client.metrics.query({
           entity_type: 'net-worth-snapshot',
           measure: 'net_worth_gbp',
           by: ['week', 'breakdowns', 'previous', 'attribution'],
         });
         const low = await client.metrics.query({
           entity_type: 'net-worth-snapshot',
           measure: 'net_worth_low_gbp',
         });
         const high = await client.metrics.query({
           entity_type: 'net-worth-snapshot',
           measure: 'net_worth_high_gbp',
         });
         return {
           measures: metric?.measures.map((measure) => measure.name),
           snapshot: snapshot.rows[0],
           low: low.rows[0]?.net_worth_low_gbp,
           high: high.rows[0]?.net_worth_high_gbp,
         };
       };`
    );
    const json = JSON.stringify(result);
    expect(json).toContain('"net_worth_gbp":"2685826.12"');
    expect(json).toContain('"low":"2547076.12"');
    expect(json).toContain('"high":"2839576.12"');
    expect(json).toContain('"key":"midas"');
    expect(json).toContain('"week":"2026-W32"');
    expect(json).toContain('"fx_gbp":12345.67');
  });

  it('run_sdk can list agents via client.agents.list', async (testCtx) => {
    if (!isolatedAvailable) return testCtx.skip();
    const client = new TestMcpClient({ token, orgSlug });
    const result = await client.runSdk<unknown>(
      `export default async (_ctx, client) => {
         const out = await client.agents.list();
         return { action: out.action, n: out.agents?.length ?? 0 };
       };`
    );
    const json = JSON.stringify(result);
    expect(json).toContain('"action":"list"');
    expect(json).toMatch(/"n":\d+/);
  });

  it.skipIf(!isolatedAvailable).each([
    ['query_sdk', 'throw new Error("Synthetic caller failure");', 'VALIDATION', 'user'],
    ['run_sdk', 'for (;;) {}', 'INTERNAL', 'user'],
  ])('traces %s script failures while preserving the MCP result', async (tool, body, code, kind) => {
    const exporter = new InMemorySpanExporter();
    await shutdownTracing();
    initTracing({ serviceName: 'sdk-wire-telemetry-test', spanProcessors: [new SimpleSpanProcessor(exporter)] });
    try {
      const client = new TestMcpClient({ token, orgSlug });
      const response = await client.raw<{ structuredContent: Record<string, unknown>; isError?: boolean }>('tools/call', {
        name: tool,
        arguments: { script: `export default async () => { ${body} };`, timeout_ms: 100 },
      });
      expect(response.error).toBeUndefined();
      expect(response.result.isError).not.toBe(true);
      expect(response.result.structuredContent).toMatchObject({ success: false, error: { code } });
      const [span] = exporter.getFinishedSpans().filter((entry) => entry.name === `tool ${tool}`);
      expect(span?.status.code).toBe(SpanStatusCode.ERROR);
      expect(span?.attributes).toMatchObject({ 'error.code': code, 'error.kind': kind });
    } finally {
      await shutdownTracing();
    }
  });

  it.skipIf(!isolatedAvailable).each(['query_sdk', 'run_sdk'])('tracks unrelated failed calls in a %s script as separate issues, without showing the script or caller why', async (tool) => {
    const exporter = new InMemorySpanExporter();
    await shutdownTracing();
    initTracing({ serviceName: 'sdk-wire-telemetry-test', spanProcessors: [new SimpleSpanProcessor(exporter)] });
    const client = new TestMcpClient({ token, orgSlug });
    const run = async (body: string) => {
      exporter.reset();
      const response = await client.raw<{ structuredContent: Record<string, unknown> }>('tools/call', {
        name: tool,
        arguments: { title: 'Synthetic failure', script: `export default async (_ctx, client) => { ${body} };` },
      });
      const [span] = exporter.getFinishedSpans().filter((entry) => entry.name === `tool ${tool}`);
      return { response, fingerprint: span?.attributes['error.fingerprint'] };
    };
    const query = (sql: string) => `return client.query(${JSON.stringify(sql)}, { connection: 'wire-db' });`;
    const issue = (...groupingKey: string[]) =>
      describeError({ name: 'ValidationError', code: 'VALIDATION', groupingKey }, { scope: 'any' }).fingerprint;
    try {
      const failures = [
        [query('SELECT absent_column'), issue('source-query', 'postgres', 'sqlstate:42703')],
        [query('SELECT 1 / 0 AS value'), issue('source-query', 'postgres', 'sqlstate:22012')],
        ['return client.entities.get({ synthetic_argument: 1 });', expect.any(String)],
      ] as const;
      const seen = new Set<unknown>();
      for (const [body, expected] of failures) {
        const { response, fingerprint } = await run(body);
        expect(response.result.structuredContent).toMatchObject({ success: false, error: { name: 'ValidationError', code: 'VALIDATION' } });
        expect(fingerprint).toEqual(expected);
        expect(JSON.stringify(response)).not.toMatch(/groupingKey|source-query|sqlstate|tool-args/);
        seen.add(fingerprint);
      }
      // A script can neither read the key nor name an issue for its own throw.
      const caught = await run(`try { ${query('SELECT absent_column').replace('return', 'await')} } catch (error) {
        return { names: Reflect.ownKeys(error).map(String), text: JSON.stringify({ ...error }) };
      }`);
      expect(caught.response.result.structuredContent).toMatchObject({ success: true });
      expect(JSON.stringify(caught.response)).not.toMatch(/groupingKey|source-query|sqlstate/);
      const own = await run(`throw new Error('synthetic');`);
      const forged = await run(`throw Object.assign(new Error('synthetic'), { groupingKey: ['source-query', 'postgres', 'sqlstate:42703'] });`);
      expect(forged.fingerprint).toBe(own.fingerprint);
      seen.add(own.fingerprint);
      expect(seen.size).toBe(4);
    } finally {
      await shutdownTracing();
    }
  }, 60_000);

  it('reports a caught timeout as a terminal failure through MCP', async (testCtx) => {
    if (!isolatedAvailable) return testCtx.skip();
    const client = new TestMcpClient({ token, orgSlug });
    const response = await client.raw<{ structuredContent: Record<string, unknown> }>('tools/call', {
      name: 'run_sdk',
      arguments: {
        script: `export default async (ctx) => {
          try { await ctx.sleep(30000); } catch {}
          return { incorrectlySucceeded: true };
        };`,
        timeout_ms: 500,
      },
    });
    expect(response.error).toBeUndefined();
    expect(response.result.structuredContent).toMatchObject({
      success: false,
      error: { name: 'TimeoutError' },
    });
    expect(response.result.structuredContent).not.toHaveProperty('return_value');
  });

  it('preserves a committed write and reports it when the script later times out', async (testCtx) => {
    if (!isolatedAvailable) return testCtx.skip();
    const client = new TestMcpClient({ token, orgSlug });
    const response = await client.raw<{ structuredContent: Record<string, unknown> }>('tools/call', {
      name: 'run_sdk',
      arguments: {
        script: `export default async (ctx, client) => {
          await client.entities.create({
            entity_type: 'company',
            name: 'Committed Before Timeout Co',
          });
          try { await ctx.sleep(30000); } catch {}
          return { incorrectlySucceeded: true };
        };`,
        timeout_ms: 2000,
      },
    });
    expect(response.error).toBeUndefined();
    expect(response.result.structuredContent).toMatchObject({
      success: false,
      error: { name: 'TimeoutError' },
      started_side_effects: [{ path: 'entities.create', access: 'write', count: 1 }],
    });
    expect(response.result.structuredContent).not.toHaveProperty('return_value');
    const read = await client.querySdk<{ success: boolean; return_value: boolean }>(
      `export default async (_ctx, client) => {
        const result = await client.entities.list({ entity_type: 'company' });
        return result.entities.some((entity) => entity.name === 'Committed Before Timeout Co');
      };`
    );
    expect(read).toMatchObject({ success: true, return_value: true });
  });

});
