// Silent-failure regression (live-verified on prod): a per-feed fetch failure
// was only console.warn'd, so a run where EVERY feed failed reported
// `completed, 0 items, no error` — indistinguishable from a genuinely empty
// feed. Contract under test:
//   - all configured feed_urls fail  → sync() throws with per-URL errors
//   - some fail                      → successful items are returned and the
//     failures surface in SyncResult.metadata (fetch_errors / feeds_failed)

import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import { connectorSdkMock } from './connector-sdk.mock';
import { runSync } from './sync-harness';

mock.module('@lobu/connector-sdk', () => connectorSdkMock());

// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let RSSConnector: any;
beforeAll(async () => {
  RSSConnector = (await import('../rss')).default;
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const FEED_XML = `<?xml version="1.0"?>
<rss version="2.0"><channel><title>Blog</title>
<item><title>Hello</title><link>https://blog.example.com/hello</link><guid>post-1</guid><pubDate>Wed, 01 Jul 2026 10:00:00 GMT</pubDate><description>First post</description></item>
</channel></rss>`;

function ctxFor(urls: string[]) {
  // biome-ignore lint/suspicious/noExplicitAny: minimal SyncContext for unit test
  return { feedKey: 'articles', config: { feed_urls: urls }, checkpoint: null } as any;
}

test('all feed URLs failing → sync throws with per-URL errors, not a clean empty run', async () => {
  globalThis.fetch = (async () => {
    throw new Error('getaddrinfo ENOTFOUND');
  }) as typeof fetch;

  const connector = new RSSConnector();
  const promise = runSync(
    connector,
    ctxFor(['https://down-a.example.com/feed.xml', 'https://down-b.example.com/feed.xml'])
  );

  await expect(promise).rejects.toThrow(/down-a\.example\.com/);
  await expect(promise).rejects.toThrow(/down-b\.example\.com/);
  await expect(promise).rejects.toThrow(/ENOTFOUND/);
});

test('partial failure → good feed items returned, failures surfaced in metadata', async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (new URL(url).hostname === 'ok.example.com') {
      return new Response(FEED_XML, { status: 200 });
    }
    return new Response('boom', { status: 503, statusText: 'Service Unavailable' });
  }) as typeof fetch;

  const connector = new RSSConnector();
  const result = await runSync(
    connector,
    ctxFor(['https://ok.example.com/feed.xml', 'https://down.example.com/feed.xml'])
  );

  // The healthy feed's item still comes through.
  expect(result.events).toHaveLength(1);
  expect(result.events[0].origin_id).toBe('post-1');

  // The failed feed is visible on the result, not just in a console.warn.
  expect(result.metadata?.feeds_fetched).toBe(1);
  expect(result.metadata?.feeds_failed).toBe(1);
  const fetchErrors = result.metadata?.fetch_errors as Array<{ url: string; error: string }>;
  expect(fetchErrors).toHaveLength(1);
  expect(fetchErrors[0].url).toBe('https://down.example.com/feed.xml');
  expect(fetchErrors[0].error).toContain('503');
});

test('all feeds healthy → no failure keys in metadata', async () => {
  globalThis.fetch = (async () => new Response(FEED_XML, { status: 200 })) as typeof fetch;

  const connector = new RSSConnector();
  const result = await runSync(connector, ctxFor(['https://ok.example.com/feed.xml']));

  expect(result.events).toHaveLength(1);
  expect(result.metadata?.feeds_fetched).toBe(1);
  expect(result.metadata?.feeds_failed).toBeUndefined();
  expect(result.metadata?.fetch_errors).toBeUndefined();
});

test('a listing longer than the dedupe list emits each item once', async () => {
  const item = (id: number) =>
    `<item><title>T${id}</title><guid>g-${id}</guid><description>D${id}</description></item>`;
  let listed = Array.from({ length: 300 }, (_, i) => i);
  let down = '';
  globalThis.fetch = (async (input: string | URL | Request) => {
    const host = new URL(String(input)).hostname;
    if (host === down) return new Response('boom', { status: 503 });
    const ids = host === 'a.example.com' ? listed : listed.map((id) => id + 1000);
    return new Response(`<rss version="2.0"><channel>${ids.map(item).join('')}</channel></rss>`);
  }) as typeof fetch;
  const ctx = (checkpoint: unknown) => ({
    feedKey: 'articles',
    config: {
      feed_urls: ['https://a.example.com/feed.xml', 'https://b.example.com/feed.xml'],
      max_items_per_feed: 1000,
    },
    checkpoint,
    // biome-ignore lint/suspicious/noExplicitAny: minimal SyncContext for unit test
  }) as any;
  const emitted: number[] = [];
  let checkpoint: unknown = null;
  const sync = async () => {
    const run = await runSync(new RSSConnector(), ctx(checkpoint));
    checkpoint = run.checkpoint;
    emitted.push(run.events.length);
  };
  await sync();
  await sync();
  listed = [300, ...listed.slice(0, -1)];
  await sync();
  // A feed that fails once is not collected again when it comes back.
  down = 'b.example.com';
  await sync();
  down = '';
  await sync();
  expect(emitted).toEqual([600, 0, 2, 0, 0]);
  // Ids no longer listed still age out.
  listed = Array.from({ length: 10 }, (_, i) => 500 + i);
  await sync();
  expect((checkpoint as { last_item_ids: string[] }).last_item_ids).toHaveLength(500);
});

test('escaped HTML is stored as text, and a literal comparison survives', async () => {
  const rss = `<rss version="2.0"><channel><item><title>1 &lt; 2 and 3 &gt; 2</title><guid>e</guid>
<description>&lt;p&gt;Hi &amp;amp; &lt;a href="https://example.com"&gt;welcome&lt;/a&gt;: 1 &amp;lt; 2&lt;/p&gt;</description></item></channel></rss>`;
  const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title type="html">Big &lt;b&gt;news&lt;/b&gt;</title><id>a</id>
<content type="html">&lt;p&gt;Hello&lt;/p&gt;</content></entry><entry><title>T</title><id>b</id><content type="text">1 &lt; 2 and 3 &gt; 2</content></entry></feed>`;
  const read = async (xml: string) => {
    globalThis.fetch = (async () => new Response(xml)) as unknown as typeof fetch;
    const { events } = await runSync(new RSSConnector(), ctxFor(['https://ok.example.com/feed.xml']));
    return events.map((event) => [event.title, event.payload_text]);
  };
  expect(await read(rss)).toEqual([['1 < 2 and 3 > 2', 'Hi & welcome : 1 < 2']]);
  expect(await read(atom)).toEqual([
    ['Big news', 'Hello'],
    ['T', '1 < 2 and 3 > 2'],
  ]);
});

// Ranking feeds (GitHub Trending mirrors, charts) re-list the same items every
// edition, often without <guid> or item dates. Sync dedupes them away, so the
// only way to see what the feed lists NOW is a source read.
const RANKING_XML = `<?xml version="1.0"?>
<rss version="2.0"><channel><title>Daily Trending</title>
<pubDate>Mon, 16 Nov 2026 07:38:17 GMT</pubDate>
<item><title>acme/alpha</title><link>https://github.com/acme/alpha</link><description>First</description></item>
<item><title>acme/beta</title><link>https://github.com/acme/beta</link><description>Second</description></item>
<item><title>acme/gamma</title><link>https://github.com/acme/gamma</link><description>Third</description></item>
</channel></rss>`;

test('source read lists every current item in document order, even after sync has seen them', async () => {
  globalThis.fetch = (async () => new Response(RANKING_XML, { status: 200 })) as typeof fetch;
  const connector = new RSSConnector();
  const first = await runSync(connector, ctxFor(['https://trending.example.com/daily.xml']));
  const second = await runSync(connector, {
    ...ctxFor(['https://trending.example.com/daily.xml']),
    checkpoint: first.checkpoint,
  });
  // The next edition re-lists all three; sync reports none of them.
  expect(second.events).toHaveLength(0);

  const read = await connector.read({
    feedKey: 'articles',
    config: { feed_urls: ['https://trending.example.com/daily.xml'] },
    credentials: null,
  });

  expect(read.rows.map((r: { title: string }) => r.title)).toEqual([
    'acme/alpha',
    'acme/beta',
    'acme/gamma',
  ]);
  expect(read.rows.map((r: { position: number }) => r.position)).toEqual([1, 2, 3]);
  expect(read.rows[0]).toMatchObject({
    link: 'https://github.com/acme/alpha',
    feed_url: 'https://trending.example.com/daily.xml',
    // The items state no date; the read must not invent one.
    published_at: null,
    feed_published_at: '2026-11-16T07:38:17.000Z',
  });
  expect(read).toMatchObject({ total: 3, hasMore: false });
  expect(read.nextCursor).toBeUndefined();
});

test('source read pages with its own cursor and ignores the sync item cap', async () => {
  let xml = RANKING_XML;
  globalThis.fetch = (async () => new Response(xml, { status: 200 })) as typeof fetch;
  const connector = new RSSConnector();
  // max_items_per_feed bounds what sync stores, not what the feed lists.
  const base = {
    feedKey: 'articles',
    config: { feed_urls: ['https://trending.example.com/daily.xml'], max_items_per_feed: 1 },
    credentials: null,
  };

  const first = await connector.read({ ...base, limit: 2 });
  expect(first.rows.map((r: { title: string }) => r.title)).toEqual(['acme/alpha', 'acme/beta']);
  expect(first.total).toBe(3);
  expect(typeof first.nextCursor).toBe('string');

  const second = await connector.read({ ...base, limit: 2, cursor: first.nextCursor });
  expect(second.rows.map((r: { title: string }) => r.title)).toEqual(['acme/gamma']);
  expect(second.rows[0].position).toBe(3);
  expect(second).toMatchObject({ total: 3, hasMore: false });
  expect(second.nextCursor).toBeUndefined();

  // A new edition between pages must not be stitched onto the old one, even
  // when it keeps every item id (no <guid>, same title and link).
  xml = RANKING_XML.replace('Mon, 16 Nov 2026', 'Tue, 17 Nov 2026').replace('>Third<', '>Third, updated<');
  await expect(connector.read({ ...base, limit: 2, cursor: first.nextCursor })).rejects.toThrow(
    /feed changed since the previous page/
  );
  await expect(connector.read({ ...base, cursor: 'not-a-cursor' })).rejects.toThrow(
    /Invalid RSS read cursor/
  );
});

test('source read fails closed when any feed URL fails, and rejects offsets, windows and queries', async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input.toString();
    return new URL(url).hostname === 'ok.example.com'
      ? new Response(RANKING_XML, { status: 200 })
      : new Response('boom', { status: 503, statusText: 'Service Unavailable' });
  }) as typeof fetch;
  const connector = new RSSConnector();
  const base = { feedKey: 'articles', credentials: null };

  // A snapshot missing one feed is not the current contents.
  await expect(
    connector.read({
      ...base,
      config: { feed_urls: ['https://ok.example.com/feed.xml', 'https://down.example.com/feed.xml'] },
    })
  ).rejects.toThrow(/1 of 2 feed URL\(s\) failed.*down\.example\.com.*503/);

  const config = { feed_urls: ['https://ok.example.com/feed.xml'] };
  await expect(connector.read({ ...base, config, offset: 10 })).rejects.toThrow(/offsets/);
  await expect(
    connector.read({ ...base, config, window: { start: '2026-11-01T00:00:00Z', end: '2026-11-02T00:00:00Z' } })
  ).rejects.toThrow(/time windows/);
  await expect(connector.read({ ...base, config, query: 'alpha' })).rejects.toThrow(/queries/);
});
