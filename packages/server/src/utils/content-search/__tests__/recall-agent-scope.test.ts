/**
 * Agent-scoped recall uses the exact search path while retaining the recall
 * timeout and propagating failures for partial-coverage handling.
 */

import { describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../../../db/client';
import { CANDIDATE_IVFFLAT_PROBES, CANDIDATE_QUERY_TIMEOUT_MS } from '../fts';
import { searchContentBySingleQuery } from '../search-path';

function capturingSql(queries: string[]): DbClient {
  const tx = {
    unsafe: async (query: string) => {
      queries.push(query);
      return [];
    },
  } as unknown as DbClient;
  return {
    begin: async (...args: unknown[]) => (args.at(-1) as (tx: DbClient) => Promise<unknown>)(tx),
  } as unknown as DbClient;
}

async function recallQuery(agentId?: string): Promise<string> {
  const queries: string[] = [];
  await searchContentBySingleQuery(capturingSql(queries), 'fixture recall', {
    read_restrictions: [],
    organization_id: 'fixture-org',
    query_embedding: [1, 0, 0],
    sort_by: 'score',
    approximate_candidate_search: true,
    agent_id: agentId,
  });
  const search = queries.find((query) => query.includes('WITH RECURSIVE'));
  expect(search).toBeDefined();
  return search!;
}

describe('recall candidate routing', () => {
  it('uses the candidate path for workspace-wide recall', async () => {
    expect(await recallQuery()).toContain('search_candidates AS');
  });

  it('uses the exact path for agent-scoped recall', async () => {
    const query = await recallQuery('fixture-agent');
    expect(query).not.toContain('search_candidates AS');
    expect(query).toContain("f.metadata->>'agent_id' = $11::text");
  });

  it.each([undefined, 'fixture-agent'])(
    'applies the recall budget with agent_id=%s',
    async (agentId) => {
      const queries: string[] = [];
      await searchContentBySingleQuery(capturingSql(queries), 'fixture recall', {
        read_restrictions: [],
        organization_id: 'fixture-org',
        query_embedding: [1, 0, 0],
        sort_by: 'score',
        approximate_candidate_search: true,
        agent_id: agentId,
      });
      // Every transaction, including admission while saturated, must be
      // bounded. The number of busy attempts depends on the time left.
      const transactions: string[][] = [];
      for (const query of queries) {
        if (query.startsWith('SET LOCAL statement_timeout')) transactions.push([]);
        transactions.at(-1)!.push(query);
      }
      if (!agentId) {
        expect(transactions.length).toBeGreaterThan(2);
        expect(transactions.slice(1, -1).every(statements => statements.length === 2)).toBe(true);
      }
      const timeouts = transactions.map((statements) => {
        const timeoutMs = Number(/^SET LOCAL statement_timeout = (\d+);/.exec(statements[0])?.[1]);
        expect(timeoutMs).toBeGreaterThan(0);
        expect(timeoutMs).toBeLessThanOrEqual(CANDIDATE_QUERY_TIMEOUT_MS);
        if (statements.length === 4) {
          expect(statements[1]).toBe(`SET LOCAL ivfflat.probes = ${CANDIDATE_IVFFLAT_PROBES}`);
          expect(statements[2]).toBe('SET LOCAL ivfflat.iterative_scan = off');
        } else {
          expect(statements[1]).toContain('pg_try_advisory_xact_lock');
        }
        return timeoutMs;
      });
      if (agentId) {
        expect(timeouts).toEqual([CANDIDATE_QUERY_TIMEOUT_MS]);
      } else {
        // Time spent on statistics and admission comes out of the same deadline.
        expect(timeouts[0]).toBeLessThan(CANDIDATE_QUERY_TIMEOUT_MS);
        expect(timeouts.at(-1)).toBeLessThan(timeouts[0]);
      }
      expect(queries.at(-1)).toContain('WITH RECURSIVE');
    }
  );

  it('propagates agent-scoped query failures instead of returning empty results', async () => {
    const timeout = Object.assign(new Error('query canceled'), { code: '57014' });
    const tx = {
      unsafe: vi.fn(async (query: string) => {
        if (query.startsWith('SET LOCAL ')) return [];
        throw timeout;
      }),
    } as unknown as DbClient;
    const sql = {
      begin: async (...args: unknown[]) => (args.at(-1) as (tx: DbClient) => Promise<unknown>)(tx),
    } as unknown as DbClient;
    await expect(searchContentBySingleQuery(sql, 'fixture recall', {
      read_restrictions: [],
      organization_id: 'fixture-org',
      query_embedding: [1, 0, 0],
      sort_by: 'score',
      approximate_candidate_search: true,
      agent_id: 'fixture-agent',
    })).rejects.toBe(timeout);
  });
});
