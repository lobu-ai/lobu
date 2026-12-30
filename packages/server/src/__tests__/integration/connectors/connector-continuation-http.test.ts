import { serve } from '@hono/node-server';
import { createIsolateConnectorCompiler } from '@lobu/connector-worker/compile';
import { executeRun, WorkerClient } from '@lobu/connector-worker/daemon';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { app, type Env } from '../../../index';
import { createSyncRun } from '../../../runs/queue-service';
import { materializeDueFeeds } from '../../../scheduled/check-due-feeds';
import { search } from '../../../tools/search';
import { initWorkspaceProvider } from '../../../workspace';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import { createTestConnection, createTestConnectorDefinition, seedOwnerContext } from '../../setup/test-fixtures';

const TOKEN = 'synthetic-continuation-worker-token';
const originalFetch = globalThis.fetch;
const old = '2026-01-01T00:00:00.000Z';
let server: ReturnType<typeof serve>;
let baseUrl: string;
const env = {
  ENVIRONMENT: 'test', WORKER_API_TOKEN: TOKEN, RATE_LIMIT_ENABLED: 'false',
  JWT_SECRET: 'test-jwt-secret-for-testing-only', BETTER_AUTH_SECRET: 'test-auth-secret-for-testing-only',
} as Env;

beforeAll(async () => {
  await initWorkspaceProvider();
  server = serve({ hostname: '127.0.0.1', port: 0, overrideGlobalObjects: false,
    fetch: request => app.fetch(request, env) });
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing HTTP listener');
  baseUrl = `http://127.0.0.1:${address.port}`;
});
beforeEach(async () => { await cleanupTestDatabase(); });
afterEach(() => { globalThis.fetch = originalFetch; });
afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  await cleanupTestDatabase();
});

const issue = (id: number) => ({ id, number: id, title: `Issue ${id}`, body: `Body ${id}`, created_at: old, updated_at: old });
const calendarEvent = (id: string) => ({ id, summary: id, status: 'confirmed', created: old, updated: old,
  start: { dateTime: old }, end: { dateTime: old } });
const cases = [
  { key: 'github', feed: 'issues', host: 'api.github.com',
    config: { repo_owner: 'synthetic', repo_name: 'continuation' }, checkpoint: { last_sync_at: old },
    first: 100, total: 101, tail: 'issue_synthetic_continuation_101', cursorParam: 'page', tailCursor: '2',
    page: (cursor: string | null) => cursor === '2' ? [issue(101)] : Array.from({ length: 100 }, (_, i) => issue(i + 1)),
  },
  { key: 'google_calendar', feed: 'changes', host: 'www.googleapis.com', config: {},
    checkpoint: { scope: JSON.stringify([2, 'primary', 30]), sync_token: 'INITIAL', last_sync_at: old },
    first: 1, total: 2, tail: 'calendar-tail', cursorParam: 'pageToken', tailCursor: 'p3',
    page: (cursor: string | null) => cursor === 'p3'
      ? { items: [calendarEvent('calendar-tail')], nextSyncToken: 'FINAL' }
      : cursor === 'p2' ? { items: [], nextPageToken: 'p3' }
        : { items: [calendarEvent('calendar-first')], nextPageToken: 'p2' },
  },
  { key: 'jira', feed: 'issues', host: 'api.atlassian.com', config: { cloud_id: 'synthetic-cloud', jql: 'order by updated DESC' },
    checkpoint: { last_sync_at: old }, first: 1, total: 2, tail: 'jira_issue_tail', cursorParam: 'nextPageToken', tailCursor: 'p3',
    page: (cursor: string | null) => cursor === 'p3'
      ? { issues: [{ id: 'tail', fields: { summary: 'Tail', updated: old } }] }
      : cursor === 'p2' ? { issues: [], nextPageToken: 'p3' }
        : { issues: [{ id: 'first', fields: { summary: 'First', updated: old } }], nextPageToken: 'p2' },
  },
];

describe('connector continuation through worker HTTP and Postgres', () => {
  it.each(cases)('$key persists pages, schedules continuation, and survives a failed resumed run', async fixture => {
    const sql = getTestDb();
    const owner = await seedOwnerContext();
    await createTestConnectorDefinition({ key: fixture.key, name: 'Synthetic continuation fixture',
      organization_id: owner.org.id, feeds_schema: { [fixture.feed]: {} } });
    const source = fileURLToPath(new URL(`../../../../../connectors/src/${fixture.key}.ts`, import.meta.url));
    const code = await createIsolateConnectorCompiler().compileConnectorForIsolateFromFile(source);
    await sql`UPDATE connector_versions SET compiled_code = ${code} WHERE connector_key = ${fixture.key}`;
    const connection = await createTestConnection({ organization_id: owner.org.id, connector_key: fixture.key,
      config: fixture.config, created_by: owner.user.id, createDefaultFeed: false });
    const [feed] = await sql`INSERT INTO feeds (organization_id, connection_id, feed_key, status, schedule, checkpoint)
      VALUES (${owner.org.id}, ${connection.id}, ${fixture.feed}, 'active', '0 0 * * *', ${sql.json(fixture.checkpoint)}) RETURNING id`;
    const checkpoint = async () => (await sql`SELECT checkpoint FROM feeds WHERE id = ${feed.id}`)[0].checkpoint;
    const origins = async () => (await sql`SELECT origin_id FROM events WHERE connection_id = ${connection.id}
      AND superseded_by IS NULL ORDER BY origin_id`).map(row => row.origin_id);
    const requests: string[] = [];
    let failTail = false;
    globalThis.fetch = (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === baseUrl) return originalFetch(input, init);
      if (url.hostname !== fixture.host) throw new Error(`Unexpected test egress: ${url.origin}`);
      requests.push(url.href);
      if (failTail && url.searchParams.get(fixture.cursorParam) === fixture.tailCursor) {
        return new Response('synthetic provider refusal', { status: 403 });
      }
      return Response.json(fixture.page(url.searchParams.get(fixture.cursorParam)));
    }) as typeof fetch;

    // Real queue creation, worker claim, isolated connector, HTTP stream and completion.
    // Only the external provider and OAuth grant are synthetic.
    let workerNumber = 0;
    const execute = async () => {
      const client = new WorkerClient({ apiUrl: baseUrl, workerId: `synthetic-continuation-${++workerNumber}`,
        authToken: TOKEN, capabilities: {} });
      const claimed = await client.poll(1);
      expect(claimed.run_id).toBeTruthy();
      return executeRun(client, { ...claimed, credentials: { provider: 'synthetic', accessToken: 'synthetic-provider-token' } }, {},
        { generateEmbeddings: false, timeoutMs: 20000 });
    };
    expect((await createSyncRun(Number(feed.id), env)).ok).toBe(true);
    await execute();
    expect(await origins()).toHaveLength(fixture.first);
    const parked = await checkpoint();
    expect(parked.last_sync_at).toBe(old);
    const due = await materializeDueFeeds(env, sql);
    expect(due.runsCreated).toBe(1);

    failTail = true;
    expect((await execute()).error).toContain('(403)');
    expect(await checkpoint()).toEqual(parked);
    expect(await origins()).toHaveLength(fixture.first);
    failTail = false;
    expect((await createSyncRun(Number(feed.id), env)).ok).toBe(true);
    await execute();
    expect(await origins()).toHaveLength(fixture.total);
    expect(await origins()).toContain(fixture.tail);
    const finished = await checkpoint();
    expect(finished.pending).toBeUndefined();
    expect(finished.content).toBeUndefined();
    expect(finished.last_sync_at).not.toBe(old);
    if (fixture.key === 'google_calendar') expect(finished.sync_token).toBe('FINAL');
    expect(new URL(requests.at(-1)!).searchParams.get(fixture.cursorParam)).toBe(fixture.tailCursor);
    expect(await sql`SELECT status FROM runs WHERE feed_id = ${feed.id} ORDER BY id`)
      .toEqual([{ status: 'completed' }, { status: 'failed' }, { status: 'completed' }]);
  }, 60000);

  it.each(['before-commit', 'after-commit', 'exhausted'] as const)(
    'preserves a successful sync when completion delivery is %s', async fault => {
    const fixture = cases[0]!;
    const sql = getTestDb();
    const owner = await seedOwnerContext();
    await createTestConnectorDefinition({ key: fixture.key, name: 'Synthetic delivery fixture',
      organization_id: owner.org.id, feeds_schema: { [fixture.feed]: {} } });
    const source = fileURLToPath(new URL(`../../../../../connectors/src/${fixture.key}.ts`, import.meta.url));
    const code = await createIsolateConnectorCompiler().compileConnectorForIsolateFromFile(source);
    await sql`UPDATE connector_versions SET compiled_code = ${code} WHERE connector_key = ${fixture.key}`;
    const connection = await createTestConnection({ organization_id: owner.org.id, connector_key: fixture.key,
      config: fixture.config, created_by: owner.user.id, createDefaultFeed: false });
    const [feed] = await sql`INSERT INTO feeds (organization_id, connection_id, feed_key, status, schedule, checkpoint)
      VALUES (${owner.org.id}, ${connection.id}, ${fixture.feed}, 'active', '0 0 * * *', ${sql.json(fixture.checkpoint)}) RETURNING id`;
    const completions: Record<string, unknown>[] = [];
    globalThis.fetch = (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === baseUrl) {
        if (url.pathname === '/api/workers/complete') {
          const payload = JSON.parse(String(init?.body));
          completions.push(payload);
          if (payload.status === 'success' && (completions.length === 1 || fault === 'exhausted')) {
            if (fault === 'after-commit') {
              const response = await originalFetch(input, init);
              expect(response.ok).toBe(true);
              await response.arrayBuffer();
            }
            throw new TypeError('synthetic completion connection reset');
          }
        }
        return originalFetch(input, init);
      }
      if (url.hostname !== fixture.host) throw new Error(`Unexpected test egress: ${url.origin}`);
      return Response.json(fixture.page(url.searchParams.get(fixture.cursorParam)));
    }) as typeof fetch;
    expect((await createSyncRun(Number(feed.id), env)).ok).toBe(true);
    const client = new WorkerClient({ apiUrl: baseUrl, workerId: 'synthetic-delivery-worker',
      authToken: TOKEN, capabilities: {} });
    const claimed = await client.poll(1);
    expect(claimed.run_id).toBeTruthy();
    const execute = (job: Awaited<ReturnType<WorkerClient['poll']>>) => executeRun(client,
      { ...job, credentials: { provider: 'synthetic', accessToken: 'synthetic-provider-token' } }, {},
      { generateEmbeddings: false, timeoutMs: 20000 });
    const result = await execute(claimed);
    expect(result.itemsCollected).toBe(fixture.first);
    expect(completions).toHaveLength(fault === 'exhausted' ? 6 : 2);
    for (const completion of completions) expect(completion).toEqual(completions[0]);
    expect(completions[0]).toMatchObject({ status: 'success', more: true, items_collected: fixture.first });
    const [run] = await sql`SELECT status FROM runs WHERE id = ${claimed.run_id!}`;
    const [storedFeed] = await sql`SELECT checkpoint, consecutive_failures, last_error FROM feeds WHERE id = ${feed.id}`;
    expect(Number(storedFeed.consecutive_failures)).toBe(0);
    expect(storedFeed.last_error).toBeNull();
    expect(storedFeed.checkpoint.last_sync_at).toBe(old);
    expect(await sql`SELECT origin_id FROM events WHERE connection_id = ${connection.id} AND superseded_by IS NULL`)
      .toHaveLength(fixture.first);
    if (fault === 'exhausted') {
      expect(result.error).toContain('synthetic completion connection reset');
      expect(run.status).toBe('running');
      return;
    }
    expect(result.error).toBeUndefined();
    expect(run.status).toBe('completed');
    expect((await materializeDueFeeds(env, sql)).runsCreated).toBe(1);
    const resumed = await client.poll(1);
    expect(resumed.run_id).toBeTruthy();
    expect((await execute(resumed)).error).toBeUndefined();
    expect(await sql`SELECT origin_id FROM events WHERE connection_id = ${connection.id} AND superseded_by IS NULL`)
      .toHaveLength(fixture.total);
    expect((await sql`SELECT status FROM runs WHERE feed_id = ${feed.id} ORDER BY id`))
      .toEqual([{ status: 'completed' }, { status: 'completed' }]);
  }, 60000);

});

describe('Drive PDF text through worker HTTP and Postgres', () => {
  /** One page per content stream; `locked` asks for a password nobody gives. */
  const pdf = (pages: string[], locked = false) => {
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`,
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
      ...pages.flatMap((content, i) => [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
        `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      ]),
    ];
    let body = '%PDF-1.4\n';
    const offsets = objects.map((object, i) => {
      const offset = body.length;
      body += `${i + 1} 0 obj\n${object}\nendobj\n`;
      return offset;
    });
    const xref = body.length;
    const key = `<${'ab'.repeat(32)}>`;
    const encrypt = locked ? ` /Encrypt << /Filter /Standard /V 1 /R 2 /O ${key} /U ${key} /P -4 >> /ID [${key} ${key}]` : '';
    body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
    body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${encrypt} >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(body, 'latin1');
  };
  const page = (text: string) => `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;

  it('stores the text of a PDF, says why the others have none, and leaves an unchanged one alone', async () => {
    const bytes: Record<string, Buffer> = {
      contract: pdf([page('Scope of work'), page('Payment terms'), page('Termination needs zephyrine notice')]),
      scan: pdf(['72 72 100 100 re f']),
      locked: pdf([page('Secret')], true),
    };
    const file = (id: string, size: number) => ({ id, name: `${id}.pdf`, mimeType: 'application/pdf',
      size: String(size), createdTime: old, modifiedTime: old });
    const files = [...Object.entries(bytes).map(([id, data]) => file(id, data.length)), file('huge', 11 * 1024 * 1024)];

    const sql = getTestDb();
    const owner = await seedOwnerContext();
    await createTestConnectorDefinition({ key: 'google.drive', name: 'Synthetic Drive fixture',
      organization_id: owner.org.id, feeds_schema: { files: {} } });
    const source = fileURLToPath(new URL('../../../../../connectors/src/google_drive.ts', import.meta.url));
    const code = await createIsolateConnectorCompiler().compileConnectorForIsolateFromFile(source);
    await sql`UPDATE connector_versions SET compiled_code = ${code} WHERE connector_key = 'google.drive'`;
    const connection = await createTestConnection({ organization_id: owner.org.id, connector_key: 'google.drive',
      config: {}, created_by: owner.user.id, createDefaultFeed: false });
    const [feed] = await sql`INSERT INTO feeds (organization_id, connection_id, feed_key, status, schedule)
      VALUES (${owner.org.id}, ${connection.id}, 'files', 'active', '0 0 * * *') RETURNING id`;
    const downloads: string[] = [];
    globalThis.fetch = (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === baseUrl) return originalFetch(input, init);
      if (url.hostname !== 'www.googleapis.com') throw new Error(`Unexpected test egress: ${url.origin}`);
      if (url.pathname.endsWith('/changes/startPageToken')) return Response.json({ startPageToken: 'START' });
      // Somebody opened the contract: Drive reports it again, unchanged.
      if (url.pathname.endsWith('/changes')) return Response.json({ newStartPageToken: 'NEXT',
        changes: [{ fileId: 'contract', time: old, file: files[0] }] });
      if (url.pathname.endsWith('/files')) return Response.json({ files });
      const id = url.pathname.split('/').at(-1)!;
      downloads.push(id);
      return new Response(new Uint8Array(bytes[id]!), { headers: { 'content-type': 'application/pdf' } });
    }) as typeof fetch;
    const sync = async (workerId: string) => {
      expect((await createSyncRun(Number(feed.id), env)).ok).toBe(true);
      const client = new WorkerClient({ apiUrl: baseUrl, workerId, authToken: TOKEN, capabilities: {} });
      const claimed = await client.poll(1);
      const run = await executeRun(client, { ...claimed, credentials: { provider: 'synthetic', accessToken: 'synthetic-provider-token' } }, {},
        { generateEmbeddings: false, timeoutMs: 50000 });
      expect(run.error).toBeUndefined();
    };
    const stored = () => sql`SELECT id, origin_id, payload_text, metadata->>'content_error' AS content_error
      FROM events WHERE connection_id = ${connection.id} ORDER BY origin_id`;

    await sync('synthetic-drive-1');
    const first = await stored();
    expect(first).toEqual([
      expect.objectContaining({ origin_id: 'contract', content_error: null,
        payload_text: expect.stringContaining('Termination needs zephyrine notice') }),
      expect.objectContaining({ origin_id: 'huge', payload_text: '', content_error: expect.stringContaining('above the 10485760-byte download limit') }),
      expect.objectContaining({ origin_id: 'locked', payload_text: '', content_error: expect.stringContaining('damaged or password-protected') }),
      expect.objectContaining({ origin_id: 'scan', payload_text: '', content_error: expect.stringContaining('no text layer') }),
    ]);
    expect(downloads.sort()).toEqual(['contract', 'locked', 'scan']);
    const found = await search({ query: 'zephyrine' }, env, owner.ctx);
    expect(found.content?.map(hit => Number(hit.id))).toEqual([Number(first[0].id)]);

    await sync('synthetic-drive-2');
    expect(downloads.filter(id => id === 'contract')).toHaveLength(2);
    expect(await stored()).toEqual(first);
  }, 60000);
});
