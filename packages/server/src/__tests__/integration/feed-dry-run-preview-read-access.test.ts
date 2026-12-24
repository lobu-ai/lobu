/**
 * A dry run's preview holds titles, authors, links and body excerpts from the
 * source, so read_feed shows it only to callers who could read those events.
 * Owners and admins see every feed's metadata, not other members' private data.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { streamContent } from '../../worker-api';
import { cleanupTestDatabase, getTestDb } from '../setup/test-db';
import { createTestConnection, createTestConnectorDefinition } from '../setup/test-fixtures';
import { type TestApiClient, TestWorkspace } from '../setup/test-mcp-client';

describe('feed dry-run preview read access', () => {
  let ws: TestWorkspace;

  /** A feed whose dry run, queued by an admin, streamed one item. */
  async function dryRunFeed(visibility: 'org' | 'private'): Promise<{ feedId: number; connectionId: number }> {
    const sql = getTestDb();
    const connection = await createTestConnection({
      organization_id: ws.org.id, connector_key: 'test.mailbox',
      created_by: ws.users.owner.id, visibility, createDefaultFeed: false,
    });
    const [feed] = await sql<{ id: number }[]>`
      INSERT INTO feeds (organization_id, connection_id, feed_key, status)
      VALUES (${ws.org.id}, ${connection.id}, 'default', 'active')
      RETURNING id
    `;
    const { run_id: runId } = (await ws.admin.feeds.trigger({ feed_id: feed.id, dry_run: true } as never)) as {
      run_id: number;
    };
    await sql`UPDATE runs SET status = 'running', claimed_by = 'dry-worker' WHERE id = ${runId}`;
    let streamed: unknown;
    await streamContent({
      req: {
        json: async () => ({
          run_id: runId, worker_id: 'dry-worker',
          items: [{
            id: 'item-1', title: 'Offer letter draft', author_name: 'Sample Author',
            source_url: 'https://source.example/item-1', payload_text: 'Offer letter body',
            payload_type: 'text', occurred_at: '2026-11-01T00:00:00Z',
          }],
        }),
        method: 'POST', path: '/', raw: new Request('http://localhost/'),
      },
      var: {}, get: () => undefined, set: () => undefined,
      json: (body: unknown) => { streamed = body; return body; },
    } as never);
    expect(streamed).toMatchObject({ dry_run: true });
    return { feedId: Number(feed.id), connectionId: connection.id };
  }

  async function preview(client: TestApiClient, feedId: number): Promise<string | null> {
    const { recent_runs: [run] } = (await client.feeds.get({ feed_id: feedId } as never)) as {
      recent_runs: Array<{ dry_run: boolean; dry_run_preview: { items: Array<{ title: string }> } | null }>;
    };
    // Everything else about the run stays readable with the feed.
    expect(run.dry_run).toBe(true);
    return run.dry_run_preview?.items[0].title ?? null;
  }

  beforeAll(async () => {
    await cleanupTestDatabase();
    ws = await TestWorkspace.create({ name: 'Dry Run Org', visibility: 'public' });
    await createTestConnectorDefinition({ key: 'test.mailbox', name: 'Mailbox', organization_id: ws.org.id });
  });

  it('shows a private connection only to its creator, not to the admin who ran it', async () => {
    const { feedId } = await dryRunFeed('private');
    expect(await preview(ws.owner, feedId)).toBe('Offer letter draft');
    expect(await preview(ws.admin, feedId)).toBeNull();
    await expect(preview(ws.member, feedId)).rejects.toThrow(/not found/i);
  });

  it('shows an ordinary shared connection to everyone who reads its events', async () => {
    const { feedId } = await dryRunFeed('org');
    for (const client of [ws.owner, ws.admin, ws.member, ws.asAnonymous()]) {
      expect(await preview(client, feedId)).toBe('Offer letter draft');
    }
  });

  it('shows a connection with source permissions only to its creator', async () => {
    const { feedId, connectionId } = await dryRunFeed('org');
    await getTestDb()`
      INSERT INTO authz_source_acl_state (organization_id, connection_id)
      VALUES (${ws.org.id}, ${String(connectionId)})
    `;
    expect(await preview(ws.owner, feedId)).toBe('Offer letter draft');
    for (const client of [ws.admin, ws.member, ws.asAnonymous()]) {
      expect(await preview(client, feedId)).toBeNull();
    }
  });
});
