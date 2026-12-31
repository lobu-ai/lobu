import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import { createAjv } from '@lobu/core/ajv';
import { connectorSdkMock } from './connector-sdk.mock';
import { runSync } from './sync-harness';

mock.module('@lobu/connector-sdk', () => connectorSdkMock());

// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let RedditConnector: any;

beforeAll(async () => {
  RedditConnector = (await import('../reddit')).default;
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function redditPost(id: string, createdUtc = Date.now() / 1000) {
  return {
    kind: 't3',
    data: {
      name: `t3_${id}`,
      id,
      title: `Post ${id}`,
      selftext: `Body ${id}`,
      author: 'author',
      permalink: `/r/lobu/comments/${id}/post/`,
      url: `https://reddit.com/r/lobu/comments/${id}/post/`,
      created_utc: createdUtc,
      score: 5,
      ups: 6,
      num_comments: 2,
      upvote_ratio: 0.9,
      is_self: true,
      domain: 'self.lobu',
      subreddit: 'lobu',
    },
  };
}

function redditComment(id: string, parentId: string) {
  return {
    kind: 't1',
    data: {
      name: `t1_${id}`,
      id,
      body: `Comment ${id}`,
      author: 'commenter',
      permalink: `/r/lobu/comments/post/comment/${id}/`,
      created_utc: Date.now() / 1000,
      score: 3,
      ups: 4,
      parent_id: parentId,
      link_id: 't3_post',
      subreddit: 'lobu',
    },
  };
}

function listing(children: unknown[], after: string | null = null) {
  return Response.json({ data: { children, after } });
}

function mockPostListing(posts: ReturnType<typeof redditPost>[], pageSize = 50) {
  const urls: URL[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(input.toString());
    urls.push(url);
    const after = url.searchParams.get('after');
    const start = after ? posts.findIndex((post) => post.data.name === after) + 1 : 0;
    const children = posts.slice(start, start + pageSize);
    return listing(
      children,
      start + children.length < posts.length ? children.at(-1)!.data.name : null
    );
  }) as typeof fetch;
  return urls;
}

const syncOptions = {
  feedKey: 'posts',
  config: { subreddit: 'lobu' },
  credentials: { accessToken: 'token' },
};

describe('RedditConnector runtime', () => {
  test('starts at the head with the null checkpoint used for a first sync', async () => {
    const urls = mockPostListing([redditPost('first')]);
    const result = await runSync(new RedditConnector(), { ...syncOptions, checkpoint: null });
    expect(urls[0].searchParams.get('after')).toBeNull();
    expect(result.events).toHaveLength(1);
    expect(result.checkpoint?.pagination_token).toBeUndefined();
  });

  test('resumes beyond the ten-page cap while fetching newly arrived posts', async () => {
    const now = Date.now() / 1000;
    // `limit` is a maximum; short pages with an after anchor must still advance.
    const posts = Array.from({ length: 550 }, (_, i) => redditPost(`${i}`, now - i));
    const urls = mockPostListing(posts);

    const connector = new RedditConnector();
    connector.RATE_LIMIT_MS = 0;
    const first = await runSync(connector, { ...syncOptions, checkpoint: {} });
    expect(first.events).toHaveLength(500);
    expect(urls).toHaveLength(10);
    expect(first.checkpoint?.pagination_token).toBe('t3_499');

    posts.unshift(redditPost('arrived', now + 1));
    urls.length = 0;
    // JSON round-trip and a new runtime instance model a persisted checkpoint.
    const resumedConnector = new RedditConnector();
    resumedConnector.RATE_LIMIT_MS = 0;
    const second = await runSync(resumedConnector, {
      ...syncOptions,
      checkpoint: JSON.parse(JSON.stringify(first.checkpoint)),
    });
    const ids = second.events.map((event) => event.origin_id);
    expect(ids).toContain('reddit_post_t3_arrived');
    expect(ids.includes('reddit_post_t3_549')).toBe(true);
    expect(urls.some((url) => url.searchParams.get('after') === 't3_499')).toBe(true);
    expect(urls.length).toBeLessThanOrEqual(10);
    expect(second.checkpoint?.pagination_token).toBeUndefined();
    expect(second.checkpoint?.pagination_cutoff).toBeUndefined();
  });

  test('starts another full sweep to collect arrivals beyond the refreshed head page', async () => {
    const now = Date.now() / 1000;
    const posts = Array.from({ length: 550 }, (_, i) => redditPost(`${i}`, now - i));
    const urls = mockPostListing(posts);
    const connector = new RedditConnector();
    connector.RATE_LIMIT_MS = 0;
    const first = await runSync(connector, { ...syncOptions, checkpoint: {} });

    const arrivals = Array.from({ length: 120 }, (_, i) => redditPost(`new${i}`, now + 120 - i));
    posts.unshift(...arrivals);
    const second = await runSync(connector, { ...syncOptions, checkpoint: first.checkpoint! });
    expect(second.checkpoint?.pagination_token).toBeUndefined();

    urls.length = 0;
    const third = await runSync(connector, { ...syncOptions, checkpoint: second.checkpoint! });
    expect(urls[0].searchParams.get('after')).toBeNull();
    expect(urls).toHaveLength(10);
    const ids = third.events.map((event) => event.origin_id);
    for (const arrival of arrivals) expect(ids).toContain(`reddit_post_${arrival.data.name}`);
    expect(third.checkpoint?.pagination_token).toBeDefined();
  });

  test('advances a resumed sweep by nine pages when it hits the cap again', async () => {
    const now = Date.now() / 1000;
    const posts = Array.from({ length: 1000 }, (_, i) => redditPost(`${i}`, now - i));
    const urls = mockPostListing(posts);
    const connector = new RedditConnector();
    connector.RATE_LIMIT_MS = 0;
    const first = await runSync(connector, { ...syncOptions, checkpoint: {} });
    urls.length = 0;
    const second = await runSync(connector, { ...syncOptions, checkpoint: first.checkpoint! });
    expect(urls).toHaveLength(10);
    expect(second.checkpoint?.pagination_token).toBe('t3_949');
    expect(second.checkpoint?.pagination_cutoff).toBe(first.checkpoint?.pagination_cutoff);
    const third = await runSync(connector, { ...syncOptions, checkpoint: second.checkpoint! });
    expect(third.events.map((event) => event.origin_id)).toContain('reddit_post_t3_999');
    expect(third.checkpoint?.pagination_token).toBeUndefined();
  });

  test('keeps the original cutoff while a capped sweep is unfinished', async () => {
    const now = Date.now() / 1000;
    const day = 24 * 60 * 60;
    const savedCutoff = new Date((now - 2 * day) * 1000).toISOString();
    const urls: URL[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input.toString());
      urls.push(url);
      return url.searchParams.has('after')
        ? listing([redditPost('eligible', now - 1.5 * day)], 't3_eligible')
        : listing([redditPost('fresh')], 't3_fresh');
    }) as typeof fetch;
    const connector = new RedditConnector();
    connector.RATE_LIMIT_MS = 0;
    connector.MAX_PAGES = 2;
    const result = await runSync(connector, {
      ...syncOptions,
      config: { subreddit: 'lobu', lookback_days: 1 },
      checkpoint: { pagination_token: 't3_saved', pagination_cutoff: savedCutoff },
    });
    expect(urls[1].searchParams.get('after')).toBe('t3_saved');
    expect(result.events.map((event) => event.origin_id)).toContain('reddit_post_t3_eligible');
    expect(result.checkpoint?.pagination_token).toBe('t3_eligible');
    expect(result.checkpoint?.pagination_cutoff).toBe(savedCutoff);
  });

  test.each(['posts', 'comments', 'user_activity'])(
    'resumes the %s feed with API after',
    async (feedKey) => {
      const urls: URL[] = [];
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = new URL(input.toString());
        urls.push(url);
        const item = url.searchParams.has('after') ? 'older' : 'head';
        return listing(
          [feedKey === 'posts' ? redditPost(item) : redditComment(item, 't3_post')],
          item === 'head' ? 't3_head' : null
        );
      }) as typeof fetch;
      const connector = new RedditConnector();
      connector.RATE_LIMIT_MS = 0;
      const result = await runSync(connector, {
        ...syncOptions,
        feedKey,
        config: { subreddit: 'lobu', username: 'test-user' },
        checkpoint: { pagination_token: 't3_saved&limit=1' },
      });
      expect(urls).toHaveLength(2);
      expect(urls[0].searchParams.get('after')).toBeNull();
      expect(urls[1].searchParams.get('after')).toBe('t3_saved&limit=1');
      expect(urls[1].searchParams.getAll('limit')).toEqual(['100']);
      expect(result.events).toHaveLength(2);
      expect(result.checkpoint?.pagination_token).toBeUndefined();
    }
  );

  test.each(['empty', 'repeated', 'ignored', '400', '404'])(
    'clears a stale saved cursor when the response is %s and restarts next run',
    async (responseKind) => {
      const urls: URL[] = [];
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = new URL(input.toString());
        urls.push(url);
        if (!url.searchParams.has('after')) return listing([redditPost('head')], 't3_head');
        if (url.searchParams.get('after') === 't3_head') return listing([redditPost('older')]);
        if (responseKind === 'empty') return listing([], 't3_stale');
        if (responseKind === 'repeated') return listing([redditPost('head')], 't3_stale');
        if (responseKind === 'ignored') return listing([redditPost('head')], 't3_head');
        return new Response('unavailable anchor', { status: Number(responseKind) });
      }) as typeof fetch;
      const connector = new RedditConnector();
      connector.RATE_LIMIT_MS = 0;
      const result = await runSync(connector, {
        ...syncOptions,
        checkpoint: { pagination_token: 't3_stale' },
      });
      expect(urls).toHaveLength(2);
      expect(result.events.map((event) => event.origin_id)).toEqual(['reddit_post_t3_head']);
      expect(result.checkpoint?.pagination_token).toBeUndefined();
      expect(result.checkpoint?.pagination_cutoff).toBeUndefined();

      urls.length = 0;
      await runSync(connector, { ...syncOptions, checkpoint: result.checkpoint! });
      expect(urls[0].searchParams.get('after')).toBeNull();
      expect(urls[1].searchParams.get('after')).toBe('t3_head');
    }
  );

  test.each([401, 403, 429, 500])(
    'does not swallow a resumed HTTP %i failure or move the checkpoint',
    async (status) => {
      globalThis.fetch = (async (input: string | URL | Request) =>
        new URL(input.toString()).searchParams.has('after')
          ? new Response('failed', { status })
          : listing([redditPost('head')], 't3_head')) as typeof fetch;
      const connector = new RedditConnector();
      connector.RATE_LIMIT_MS = 0;
      const commit = mock(async () => {});
      await expect(
        runSync(connector, {
          ...syncOptions,
          checkpoint: { pagination_token: 't3_saved' },
          commit,
        })
      ).rejects.toThrow();
      expect(commit).not.toHaveBeenCalled();
    }
  );

  test('uses chronological all-time search so lookback cutoff cannot skip newer matches', async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(typeof input === 'string' ? input : input.toString());
      return listing([redditPost('result')]);
    }) as typeof fetch;

    const connector = new RedditConnector();
    const result = await runSync(connector, {
      feedKey: 'posts',
      config: { subreddit: 'lobu', search_terms: 'agent memory', lookback_days: 730 },
      credentials: { accessToken: 'token' },
      checkpoint: {},
    });

    const request = new URL(urls[0]);
    expect(request.pathname).toBe('/r/lobu/search');
    expect(request.searchParams.get('q')).toBe('agent memory');
    expect(request.searchParams.get('sort')).toBe('new');
    expect(request.searchParams.get('t')).toBe('all');
    expect(result.events[0].origin_id).toBe('reddit_post_t3_result');
  });

  test('treats subreddit as one encoded path segment', async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(typeof input === 'string' ? input : input.toString());
      return listing([]);
    }) as typeof fetch;

    const connector = new RedditConnector();
    await runSync(connector, {
      feedKey: 'posts',
      config: { subreddit: 'programming/new?limit=1' },
      credentials: { accessToken: 'token' },
      checkpoint: {},
    });

    expect(new URL(urls[0]).pathname).toBe('/r/programming%2Fnew%3Flimit%3D1/new');
  });

  test('keeps comment parent ids aligned with emitted stable origin ids', async () => {
    globalThis.fetch = (async () =>
      listing([
        redditComment('child', 't1_parent'),
        redditComment('parent', 't3_post'),
      ])) as typeof fetch;

    const connector = new RedditConnector();
    const result = await runSync(connector, {
      feedKey: 'comments',
      config: { subreddit: 'lobu' },
      credentials: { accessToken: 'token' },
      checkpoint: {},
    });

    expect(result.events).toEqual([
      expect.objectContaining({
        origin_id: 'reddit_comment_t1_child',
        origin_parent_id: 'reddit_comment_t1_parent',
        origin_type: 'comment',
      }),
      expect.objectContaining({
        origin_id: 'reddit_comment_t1_parent',
        origin_parent_id: 'reddit_post_t3_post',
        origin_type: 'comment',
      }),
    ]);
  });

  // The first item older than the cutoff ends the whole sync, not just that
  // item — which is why the listing has to be newest-first. A trailing fresh
  // item and an unconsumed second page both prove the stop rather than a filter.
  test('stops the sync at the first item older than the lookback cutoff', async () => {
    const twoYearsAgo = Date.now() / 1000 - 730 * 24 * 60 * 60;
    let pages = 0;
    globalThis.fetch = (async () => {
      pages++;
      return pages === 1
        ? listing(
            [redditPost('fresh'), redditPost('stale', twoYearsAgo), redditPost('trailing')],
            't3_next'
          )
        : listing([redditPost('secondpage')]);
    }) as typeof fetch;

    const connector = new RedditConnector();
    const result = await runSync(connector, {
      feedKey: 'posts',
      config: { subreddit: 'lobu', lookback_days: 30 },
      credentials: { accessToken: 'token' },
      checkpoint: {},
    });

    expect(result.events.map((event: { origin_id: string }) => event.origin_id)).toEqual([
      'reddit_post_t3_fresh',
    ]);
    expect(pages).toBe(1);
    expect(result.checkpoint?.pagination_token).toBeUndefined();
    expect(result.checkpoint?.pagination_cutoff).toBeUndefined();
  });

  test('confines a pagination cursor to a single query parameter', async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(typeof input === 'string' ? input : input.toString());
      return urls.length === 1
        ? listing([redditPost('first')], 't3_next&limit=1')
        : listing([redditPost('second')]);
    }) as typeof fetch;

    const connector = new RedditConnector();
    connector.RATE_LIMIT_MS = 0;
    const result = await runSync(connector, {
      feedKey: 'posts',
      config: { subreddit: 'lobu' },
      credentials: { accessToken: 'token' },
      checkpoint: {},
    });

    const second = new URL(urls[1]);
    expect(second.searchParams.get('after')).toBe('t3_next&limit=1');
    expect(second.searchParams.getAll('limit')).toEqual(['100']);
    expect(result.events).toHaveLength(2);
  });

  // Best is ranked: a stale post mid-page must be skipped, not end the sync,
  // and a saved anchor from an earlier ranking must never be resumed.
  test('reads the ranked home feed from the top, skipping posts past the lookback', async () => {
    const twoWeeksAgo = Date.now() / 1000 - 14 * 24 * 60 * 60;
    const urls: URL[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input.toString());
      urls.push(url);
      return url.searchParams.has('after')
        ? listing([redditPost('secondpage')])
        : listing(
            [redditPost('fresh'), redditPost('stale', twoWeeksAgo), redditPost('trailing')],
            't3_trailing'
          );
    }) as typeof fetch;

    const connector = new RedditConnector();
    connector.RATE_LIMIT_MS = 0;
    const result = await runSync(connector, {
      feedKey: 'home_feed',
      config: { reply_posts_per_sync: 0 },
      credentials: { accessToken: 'token' },
      checkpoint: {
        pagination_token: 't3_saved',
        pagination_cutoff: new Date(0).toISOString(),
      },
    });

    expect(urls.map((url) => `${url.origin}${url.pathname}`)).toEqual([
      'https://oauth.reddit.com/best',
      'https://oauth.reddit.com/best',
    ]);
    expect(urls[0].searchParams.get('after')).toBeNull();
    expect(urls[1].searchParams.get('after')).toBe('t3_trailing');
    expect(result.events.map((event: { origin_id: string }) => event.origin_id)).toEqual([
      'reddit_post_t3_fresh',
      'reddit_post_t3_trailing',
      'reddit_post_t3_secondpage',
    ]);
    expect(result.checkpoint?.pagination_token).toBeUndefined();
    expect(result.checkpoint?.pagination_cutoff).toBeUndefined();
  });

  test('restarts a capped home feed at the top on the next sync', async () => {
    const posts = Array.from({ length: 11 }, (_, i) => redditPost(`${i}`));
    const urls = mockPostListing(posts, 1);
    const connector = new RedditConnector();
    connector.RATE_LIMIT_MS = 0;
    const options = {
      feedKey: 'home_feed',
      config: { reply_posts_per_sync: 0 },
      credentials: { accessToken: 'token' },
    };
    const first = await runSync(connector, { ...options, checkpoint: null });

    expect(urls).toHaveLength(10);
    expect(first.events).toHaveLength(10);
    expect(first.checkpoint?.pagination_token).toBeUndefined();
    expect(first.checkpoint?.pagination_cutoff).toBeUndefined();

    posts.unshift(redditPost('arrived'));
    urls.length = 0;
    const second = await runSync(connector, {
      ...options,
      checkpoint: JSON.parse(JSON.stringify(first.checkpoint)),
    });
    expect(urls).toHaveLength(10);
    expect(urls[0].searchParams.get('after')).toBeNull();
    expect(second.events[0].origin_id).toBe('reddit_post_t3_arrived');
  });

  test.each(['home_feed', 'user_activity'])(
    'refuses %s without user OAuth before attempting app-only authentication',
    async (feedKey) => {
      const fetchMock = mock(async () => {
        throw new Error('App-only authentication unavailable');
      });
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      for (const config of [
        {},
        { REDDIT_CLIENT_ID: 'test-client', REDDIT_CLIENT_SECRET: 'test-secret' },
      ]) {
        await expect(
          runSync(new RedditConnector(), { feedKey, config, checkpoint: {} })
        ).rejects.toThrow(/requires user OAuth/);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  test.each([
    undefined,
    '',
    'image',
    'self',
    'default',
    'nsfw',
    'spoiler',
    '/r/example/comments/x/',
    '//example.com/image.jpg',
    'https://',
    'ftp://example.com/image.jpg',
    'javascript:alert(1)',
    ' https://example.com/image.jpg ',
    'https://example.com/a b.jpg',
    'https://example.com/über.jpg',
    'https://example.com/%',
    'https://example.com/%GG',
    'https://example.com/a|b',
    'https://example.com/a#b#c',
  ])('omits a thumbnail or media url that is not an HTTP URI (%s)', async (value) => {
    const post = redditPost('placeholder');
    Object.assign(post.data, { is_self: false, thumbnail: value, url: value });
    globalThis.fetch = (async () => listing([post])) as typeof fetch;

    const connector = new RedditConnector();
    const validate = createAjv({ strict: false, allErrors: false, coerceTypes: true }).compile(
      connector.definition.feeds.posts.eventKinds.post.metadataSchema
    );
    const result = await runSync(connector, {
      ...syncOptions,
      checkpoint: {},
      commit: async (events) => {
        for (const event of events) expect(validate(event.metadata)).toBe(true);
      },
    });

    expect(result.events[0].metadata).not.toHaveProperty('thumbnail');
    expect(result.events[0].metadata).not.toHaveProperty('media_url');
  });

  test.each([
    'http://example.com/image.jpg',
    'https://b.thumbs.redditmedia.com/a.jpg',
    'https://example.com/a%20b.jpg?redirect=%2Farticle&size=1#preview',
    'https://[2001:db8::1]/image.jpg',
  ])('keeps valid HTTP URI metadata unchanged (%s)', async (value) => {
    const post = redditPost('linked');
    Object.assign(post.data, {
      is_self: false,
      thumbnail: value,
      url: 'https://example.com/article',
    });
    globalThis.fetch = (async () => listing([post])) as typeof fetch;

    const result = await runSync(new RedditConnector(), { ...syncOptions, checkpoint: {} });

    expect(result.events[0].metadata).toMatchObject({
      thumbnail: value,
      media_url: 'https://example.com/article',
    });
  });

  test.each(['posts', 'home_feed', 'user_activity'])(
    'keeps a self-post thumbnail without adding media_url in %s',
    async (feedKey) => {
      const post = redditPost('self');
      Object.assign(post.data, { thumbnail: 'https://example.com/image.jpg' });
      globalThis.fetch = (async () => listing([post])) as typeof fetch;

      const result = await runSync(new RedditConnector(), {
        ...syncOptions,
        feedKey,
        config: { subreddit: 'example', username: 'example-user' },
        checkpoint: {},
      });

      expect(result.events[0].metadata).toHaveProperty(
        'thumbnail',
        'https://example.com/image.jpg'
      );
      expect(result.events[0].metadata).not.toHaveProperty('media_url');
    }
  );

  // Shapes follow Reddit's listing JSON: `sr_detail` is the community, and every
  // URL arrives with `&` escaped because the listings are read without raw_json.
  async function syncPost(feedKey: string, data: Record<string, unknown>) {
    const post = redditPost('pictured');
    Object.assign(post.data, data);
    const urls: URL[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(new URL(input.toString()));
      return listing([post]);
    }) as typeof fetch;
    const connector = new RedditConnector();
    const validate = createAjv({ strict: false, allErrors: false, coerceTypes: true }).compile(
      connector.definition.feeds[feedKey].eventKinds.post.metadataSchema
    );
    const result = await runSync(connector, {
      ...syncOptions,
      feedKey,
      config: { subreddit: 'example', username: 'example-user', reply_posts_per_sync: 0 },
      checkpoint: {},
      commit: async (events) => {
        for (const event of events) expect(validate(event.metadata)).toBe(true);
      },
    });
    return { event: result.events[0], urls };
  }

  test.each(['home_feed', 'posts', 'user_activity'])(
    'stores the community icon from the listing request itself in %s',
    async (feedKey) => {
      const { event, urls } = await syncPost(feedKey, {
        sr_detail: {
          community_icon:
            'https://styles.redditmedia.com/t5_x/styles/communityIcon_x.png?width=256&amp;s=abc',
          icon_img: 'https://b.thumbs.redditmedia.com/old.png',
        },
      });

      expect(urls).toHaveLength(1);
      expect(urls[0].searchParams.get('sr_detail')).toBe('1');
      expect(urls[0].searchParams.has('raw_json')).toBe(false);
      expect(event.metadata).toHaveProperty(
        'subreddit_icon_url',
        'https://styles.redditmedia.com/t5_x/styles/communityIcon_x.png?width=256&s=abc'
      );
      expect(event.metadata).not.toHaveProperty('author_avatar_url');
    }
  );

  test('declares the community icon wherever a post is stored', () => {
    const { feeds } = new RedditConnector().definition;
    for (const feedKey of ['home_feed', 'posts', 'user_activity']) {
      expect(feeds[feedKey].eventKinds.post.metadataSchema.properties.subreddit_icon_url).toEqual(
        expect.objectContaining({ type: 'string', format: 'uri' })
      );
    }
  });

  test('uses the older icon when a community has no new one, and none when it has neither', async () => {
    const older = await syncPost('home_feed', {
      sr_detail: { community_icon: '', icon_img: 'https://b.thumbs.redditmedia.com/old.png' },
    });
    expect(older.event.metadata?.subreddit_icon_url).toBe(
      'https://b.thumbs.redditmedia.com/old.png'
    );

    for (const sr_detail of [undefined, null, {}, { community_icon: '', icon_img: '' }]) {
      const { event } = await syncPost('home_feed', { sr_detail });
      expect(event.metadata).not.toHaveProperty('subreddit_icon_url');
    }
  });

  test('decodes escaped picture URLs once and leaves the post text as Reddit sent it', async () => {
    const { event } = await syncPost('home_feed', {
      is_self: false,
      selftext: 'a &amp; b',
      thumbnail: 'https://external-preview.redd.it/t.jpg?width=140&amp;s=abc',
      url: 'https://example.com/a?x=1&amp;y=%26amp;z',
    });

    expect(event.metadata).toMatchObject({
      thumbnail: 'https://external-preview.redd.it/t.jpg?width=140&s=abc',
      media_url: 'https://example.com/a?x=1&y=%26amp;z',
    });
    expect(event.payload_text).toBe('a &amp; b');
  });

  test('attaches gallery pictures in gallery order, skipping ones Reddit could not process', async () => {
    const { event } = await syncPost('home_feed', {
      is_self: false,
      url: 'https://www.reddit.com/gallery/pictured',
      gallery_data: {
        items: [
          { media_id: 'second' },
          { media_id: 'broken' },
          { media_id: 'moving' },
          { media_id: 'gone' },
          { media_id: 'first' },
        ],
      },
      media_metadata: {
        first: {
          status: 'valid',
          e: 'Image',
          s: { u: 'https://preview.redd.it/first.jpg?width=10&amp;s=1', x: 10, y: 20 },
        },
        second: {
          status: 'valid',
          e: 'Image',
          s: { u: 'https://preview.redd.it/second.jpg?width=30&amp;s=2', x: 30, y: 40 },
        },
        moving: {
          status: 'valid',
          e: 'AnimatedImage',
          s: { gif: 'https://i.redd.it/moving.gif', mp4: 'https://preview.redd.it/m', x: 5, y: 6 },
        },
        broken: { status: 'failed' },
      },
    });

    expect(event.attachments).toEqual([
      {
        kind: 'image',
        url: 'https://preview.redd.it/second.jpg?width=30&s=2',
        width: 30,
        height: 40,
      },
      { kind: 'image', url: 'https://i.redd.it/moving.gif', width: 5, height: 6 },
      {
        kind: 'image',
        url: 'https://preview.redd.it/first.jpg?width=10&s=1',
        width: 10,
        height: 20,
      },
    ]);
  });

  test('attaches the preview picture of a link, and the picture itself when it has no preview', async () => {
    const link = await syncPost('home_feed', {
      is_self: false,
      url: 'https://example.com/article',
      preview: {
        images: [
          {
            source: {
              url: 'https://external-preview.redd.it/a.jpg?auto=webp&amp;s=abc',
              width: 1200,
              height: 630,
            },
          },
        ],
      },
    });
    expect(link.event.attachments).toEqual([
      {
        kind: 'image',
        url: 'https://external-preview.redd.it/a.jpg?auto=webp&s=abc',
        width: 1200,
        height: 630,
      },
    ]);

    const picture = await syncPost('home_feed', {
      is_self: false,
      domain: 'i.redd.it',
      url: 'https://i.redd.it/picture.jpeg',
    });
    expect(picture.event.attachments).toEqual([
      { kind: 'image', url: 'https://i.redd.it/picture.jpeg' },
    ]);
  });

  test.each([
    ['no picture', {}],
    ['an article without a preview', { is_self: false, url: 'https://example.com/article' }],
    ['an unusable preview', { preview: { images: [{ source: { url: 'nope' } }] } }],
    ['an adult post', { over_18: true, domain: 'i.redd.it', url: 'https://i.redd.it/a.jpg' }],
    ['a spoiler', { spoiler: true, domain: 'i.redd.it', url: 'https://i.redd.it/a.jpg' }],
  ])('attaches nothing for %s', async (_name, data) => {
    const { event } = await syncPost('home_feed', data);
    expect(event).not.toHaveProperty('attachments');
  });

  // home_feed stores a bounded slice of each busy thread, each reply exactly as
  // the comments feed stores it (origin_parent_id = the post or the parent comment).
  function thread(
    id: string,
    author: string,
    body: string,
    extra: Record<string, unknown> = {},
    replies: ReturnType<typeof thread>[] = []
  ): { kind: string; data: ReturnType<typeof redditComment>['data'] & Record<string, unknown> } {
    return {
      kind: 't1',
      data: {
        ...redditComment(id, 't3_busy').data,
        author,
        body,
        link_id: 't3_busy',
        permalink: `/r/lobu/comments/busy/post/${id}/`,
        replies: replies.length
          ? {
              kind: 'Listing',
              data: { children: replies.map((reply) => ({ ...reply, data: { ...reply.data, parent_id: `t1_${id}` } })), after: null },
            }
          : '',
        ...extra,
      },
    };
  }

  function mockHomeFeedWithThreads(
    posts: ReturnType<typeof redditPost>[],
    threads: Record<string, unknown[] | number | 'stall'>
  ) {
    const commentUrls: URL[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input.toString());
      if (url.pathname === '/best') return listing(posts);
      commentUrls.push(url);
      const id = url.pathname.split('/').at(-1)!;
      const comments = threads[id];
      if (typeof comments === 'number') return new Response('error', { status: comments });
      // Never answers and ignores the abort signal.
      if (comments === 'stall') return new Promise<Response>(() => {});
      return Response.json([
        { kind: 'Listing', data: { children: [], after: null } },
        { kind: 'Listing', data: { children: comments ?? [], after: null } },
      ]);
    }) as typeof fetch;
    return commentUrls;
  }

  function postWithComments(id: string, numComments: number) {
    const post = redditPost(id);
    post.data.num_comments = numComments;
    return post;
  }

  const replyCaps = {
    reply_posts_per_sync: 1,
    max_top_level_replies: 2,
    max_nested_replies: 1,
    max_reply_depth: 2,
    reply_refresh_min_new_comments: 50,
  };

  test('home_feed stores bounded replies of the most-commented post with comment lineage', async () => {
    const commentUrls = mockHomeFeedWithThreads(
      [postWithComments('quiet', 2), postWithComments('busy', 300), postWithComments('none', 0)],
      {
        busy: [
          thread('mod', 'AutoModerator', 'Rules reminder', { stickied: true }),
          thread('top', 'alice', 'Top reply & more', {}, [
            thread('nested', 'bob', 'Nested reply'),
            thread('nested2', 'carol', 'Over the nested cap'),
          ]),
          thread('gone', 'dave', '[removed]'),
          thread('second', 'erin', 'Second reply'),
          thread('third', 'frank', 'Over the top-level cap'),
          { kind: 'more', data: { count: 290, children: ['x'] } },
        ],
      }
    );
    const connector = new RedditConnector();
    connector.RATE_LIMIT_MS = 0;
    const result = await runSync(connector, {
      feedKey: 'home_feed',
      config: replyCaps,
      credentials: { accessToken: 'token' },
      checkpoint: null,
    });

    expect(commentUrls.map((url) => `${url.origin}${url.pathname}`)).toEqual([
      'https://oauth.reddit.com/comments/busy',
    ]);
    expect(Object.fromEntries(commentUrls[0].searchParams)).toEqual({
      sort: 'top',
      depth: '2',
      limit: '8',
    });
    const replies = result.events.filter((event) => event.origin_type === 'comment');
    expect(replies.map((event) => event.origin_id)).toEqual([
      'reddit_comment_t1_top',
      'reddit_comment_t1_nested',
      'reddit_comment_t1_second',
    ]);
    expect(replies.map((event) => event.origin_parent_id)).toEqual([
      'reddit_post_t3_busy',
      'reddit_comment_t1_top',
      'reddit_post_t3_busy',
    ]);
    expect(replies[0]).toMatchObject({
      author_name: 'alice',
      payload_text: 'Top reply & more',
      source_url: 'https://reddit.com/r/lobu/comments/busy/post/top/',
      metadata: { subreddit: 'lobu', score: 3 },
    });
    expect(result.checkpoint?.reply_counts).toEqual({ reddit_post_t3_busy: 300 });

    const kinds = Object.keys(new RedditConnector().definition.feeds.home_feed.eventKinds ?? {});
    for (const event of result.events) expect(kinds).toContain(event.origin_type);
  });

  test('home_feed re-reads a stored thread only after it grows and survives a failed thread', async () => {
    const commentUrls = mockHomeFeedWithThreads(
      [postWithComments('busy', 320), postWithComments('grown', 200), postWithComments('fresh', 4)],
      { fresh: 404, grown: [thread('late', 'gina', 'Late reply')] }
    );
    const connector = new RedditConnector();
    connector.RATE_LIMIT_MS = 0;
    const result = await runSync(connector, {
      feedKey: 'home_feed',
      config: { ...replyCaps, reply_posts_per_sync: 3 },
      credentials: { accessToken: 'token' },
      checkpoint: { reply_counts: { reddit_post_t3_busy: 300, reddit_post_t3_grown: 100 } },
    });

    // busy grew by 20 (< 50): skipped. fresh failed: retried next sync.
    expect(commentUrls.map((url) => url.pathname)).toEqual(['/comments/fresh', '/comments/grown']);
    expect(result.events.map((event) => event.origin_id)).toContain('reddit_comment_t1_late');
    expect(result.checkpoint?.reply_counts).toEqual({
      reddit_post_t3_busy: 300,
      reddit_post_t3_grown: 200,
    });
    expect(result.metadata).toMatchObject({ reply_fetch_failures: 1 });
  });

  test('a comment synced by home_feed and by the comments feed is the same row', async () => {
    const nested = thread('nested', 'bob', 'Nested reply');
    const top = thread('top', 'alice', 'Top reply', {}, [nested]);
    mockHomeFeedWithThreads([postWithComments('busy', 300)], { busy: [top] });
    const connector = new RedditConnector();
    connector.RATE_LIMIT_MS = 0;
    const homeFeed = await runSync(connector, {
      feedKey: 'home_feed',
      config: replyCaps,
      credentials: { accessToken: 'token' },
      checkpoint: null,
    });

    // The same comments as a subreddit comments listing returns them.
    const { replies: _topReplies, ...topData } = top.data;
    const nestedData = { ...nested.data, parent_id: 't1_top' };
    globalThis.fetch = (async () =>
      listing([{ kind: 't1', data: topData }, { kind: 't1', data: nestedData }])) as unknown as typeof fetch;
    const comments = await runSync(new RedditConnector(), {
      feedKey: 'comments',
      config: { subreddit: 'lobu' },
      credentials: { accessToken: 'token' },
      checkpoint: {},
    });

    for (const originId of ['reddit_comment_t1_top', 'reddit_comment_t1_nested']) {
      const fromHomeFeed = homeFeed.events.find((event) => event.origin_id === originId);
      const fromComments = comments.events.find((event) => event.origin_id === originId);
      expect(fromHomeFeed).toBeDefined();
      expect(fromHomeFeed).toEqual(fromComments);
    }
  });

  test('home_feed skips a stalled thread and still commits its posts', async () => {
    mockHomeFeedWithThreads(
      [postWithComments('busy', 300), postWithComments('next', 100)],
      { busy: 'stall', next: [thread('ok', 'gina', 'Answered')] }
    );
    const connector = new RedditConnector();
    connector.RATE_LIMIT_MS = 0;
    (connector as unknown as { REPLY_PHASE_BUDGET_MS: number }).REPLY_PHASE_BUDGET_MS = 200;
    const result = await runSync(connector, {
      feedKey: 'home_feed',
      config: { ...replyCaps, reply_posts_per_sync: 2 },
      credentials: { accessToken: 'token' },
      checkpoint: null,
    });

    // The stall used the whole reply budget: no replies, posts committed,
    // and neither thread is recorded, so the next sync retries both.
    expect(result.events.map((event) => event.origin_id)).toEqual([
      'reddit_post_t3_busy',
      'reddit_post_t3_next',
    ]);
    expect(result.metadata).toMatchObject({ replies_found: 0, reply_fetch_failures: 1 });
    expect(result.checkpoint?.reply_counts).toEqual({});
  }, 5_000);

  test('names the subreddit in the error raised for a 404 listing', async () => {
    globalThis.fetch = (async () => new Response('not found', { status: 404 })) as typeof fetch;

    const connector = new RedditConnector();
    await expect(
      runSync(connector, {
        feedKey: 'posts',
        config: { subreddit: 'missing' },
        credentials: { accessToken: 'token' },
        checkpoint: {},
      })
    ).rejects.toThrow('Subreddit or resource not found');
  });
});

describe('RedditConnector live source reads', () => {
  test.each(['saved', 'upvoted'])('reads only the connected account’s %s topics', async (feedKey) => {
    const connector = new RedditConnector();
    const opts = { ...syncOptions, feedKey, config: { username: 'somebody_else' } };
    const post = redditPost('example');
    const comment = redditComment('comment', 't3_post');
    const other = redditPost('other');
    other.data.author = 'Owner';
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input.toString());
      if (url.origin !== 'https://oauth.reddit.com') return new Response(null, { status: 403 });
      if (url.pathname === '/api/v1/me') return Response.json({ name: 'Owner' });
      if (url.pathname !== '/user/Owner/' + feedKey) return new Response(null, { status: 403 });
      if (url.searchParams.get('after') === 't1_comment') return listing([]);
      return listing([post, comment, other], 't1_comment');
    }) as typeof fetch;
    const page = await connector.read(opts);
    expect(page.rows).toEqual([
      { id: 't3_example', subreddit: 'lobu', title: 'Post example' },
      { id: 't1_comment', subreddit: 'lobu', title: null },
    ]);
    expect(page.nextCursor).toBe('t1_comment');
    const exhausted = await connector.read({ ...opts, cursor: page.nextCursor });
    expect(exhausted.rows).toEqual([]);
    globalThis.fetch = (async (input: string | URL | Request) =>
      new URL(input.toString()).pathname === '/api/v1/me'
        ? Response.json({ name: 'Owner' })
        : listing([post])) as typeof fetch;
    const fullLastPage = await connector.read({ ...opts, limit: 1 });
    expect(fullLastPage.rows).toEqual([{ id: 't3_example', subreddit: 'lobu', title: 'Post example' }]);
    expect(fullLastPage.nextCursor).toBeUndefined();
    expect(fullLastPage.hasMore).toBe(false);
    expect(page.hasMore).toBe(true);
    expect(exhausted.hasMore).toBe(false);
    globalThis.fetch = (async (input: string | URL | Request) =>
      new URL(input.toString()).pathname === '/api/v1/me'
        ? Response.json({ name: 'Owner' })
        : listing([other], 't3_other')) as typeof fetch;
    const filtered = await connector.read(opts);
    expect(filtered.rows).toEqual([]);
    expect(filtered.nextCursor).toBe('t3_other');
    expect(filtered.hasMore).toBe(true);
    await expect(connector.read({ ...opts, cursor: filtered.nextCursor })).rejects.toThrow(/cursor/);
    await expect(connector.read({ ...opts, credentials: null })).rejects.toThrow(/OAuth/);
    await expect(connector.read({ ...opts, query: 'private' })).rejects.toThrow(/cursor/);
    globalThis.fetch = (async () => Response.json({ name: 'Owner' })) as typeof fetch;
    await expect(connector.read(opts)).rejects.toThrow(/listing/);
  });

  const readOptions = {
    feedKey: 'posts',
    config: { subreddit: 'lobu', search_terms: 'configured query' },
    credentials: { accessToken: 'token' },
  } as const;

  test('reads a search page live, newest first, and resumes with the provider cursor', async () => {
    const now = Date.now() / 1000;
    const first = redditPost('first', now);
    const second = redditPost('second', now - 3600);
    second.data.selftext = '';
    const urls: URL[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input.toString());
      urls.push(url);
      const after = url.searchParams.get('after');
      return after === 't3_first'
        ? listing([second], null)
        : listing([first], 't3_first');
    }) as typeof fetch;

    const connector = new RedditConnector();
    connector.RATE_LIMIT_MS = 0;
    const page = await connector.read({
      ...readOptions,
      query: 'grok bot',
      limit: 1,
    });

    expect(urls).toHaveLength(1);
    expect(urls[0].origin).toBe('https://oauth.reddit.com');
    expect(urls[0].pathname).toBe('/r/lobu/search');
    expect(urls[0].searchParams.get('q')).toBe('grok bot');
    expect(urls[0].searchParams.get('restrict_sr')).toBe('on');
    expect(urls[0].searchParams.get('sort')).toBe('new');
    expect(urls[0].searchParams.getAll('limit')).toEqual(['1']);
    expect(urls[0].searchParams.get('after')).toBeNull();
    expect(page.window).toBeUndefined();
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBe('t3_first');
    expect(page.rows).toEqual([
      {
        id: 't3_first',
        title: 'Post first',
        text: 'Body first',
        author: 'author',
        subreddit: 'lobu',
        url: 'https://reddit.com/r/lobu/comments/first/post/',
        created_at: new Date(now * 1000).toISOString(),
        score: 5,
        num_comments: 2,
        upvote_ratio: 0.9,
        is_self: true,
        domain: 'self.lobu',
        link_url: null,
      },
    ]);
    expect(page.columns?.map((column: { name: string }) => column.name)).toContain(
      'created_at'
    );

    const next = await connector.read({
      ...readOptions,
      query: 'grok bot',
      limit: 1,
      cursor: page.nextCursor,
    });
    expect(urls).toHaveLength(2);
    expect(urls[1].searchParams.get('after')).toBe('t3_first');
    expect(next.hasMore).toBe(false);
    expect(next.nextCursor).toBeUndefined();
    expect(next.rows.map((row: { id: string }) => row.id)).toEqual(['t3_second']);
    expect(next.rows[0].text).toBe('');
  });

  test('enforces the requested source-time window and stops at the start bound', async () => {
    const window = {
      start: '2026-01-01T00:00:00.000Z',
      end: '2026-01-02T00:00:00.000Z',
    };
    const at = (iso: string) => Date.parse(iso) / 1000;
    const tooNew = redditPost('too-new', at('2026-01-03T00:00:00Z'));
    const included = redditPost('included', at('2026-01-01T12:00:00Z'));
    const older = redditPost('older', at('2026-01-01T06:00:00Z'));
    const beforeStart = redditPost('before-start', at('2025-12-31T00:00:00Z'));
    const afterCutoff = redditPost('after-cutoff', at('2025-12-30T00:00:00Z'));

    const urls: URL[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(new URL(input.toString()));
      return listing([tooNew, included, older, beforeStart, afterCutoff], 't3_stale');
    }) as typeof fetch;

    const connector = new RedditConnector();
    connector.RATE_LIMIT_MS = 0;
    const result = await connector.read({
      ...readOptions,
      limit: 10,
      window,
    });

    expect(urls).toHaveLength(1);
    expect(result.window).toEqual({ ...window, axis: 'created_at' });
    expect(result.rows.map((row: { id: string }) => row.id)).toEqual([
      't3_included',
      't3_older',
    ]);
    // The listing crossed the window start, so no cursor is offered even
    // though Reddit returned an `after` fullname.
    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBeUndefined();
  });

  test('returns a cursor when the page cap is hit before the window start', async () => {
    const window = {
      start: '2026-01-01T00:00:00.000Z',
      end: '2026-01-02T00:00:00.000Z',
    };
    const at = (iso: string) => Date.parse(iso) / 1000;
    const first = redditPost('first', at('2026-01-01T12:00:00Z'));
    const second = redditPost('second', at('2026-01-01T11:00:00Z'));
    const urls: URL[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input.toString());
      urls.push(url);
      const after = url.searchParams.get('after');
      return after === 't3_first'
        ? listing([second], null)
        : listing([first], 't3_first');
    }) as typeof fetch;

    const connector = new RedditConnector();
    connector.RATE_LIMIT_MS = 0;
    const firstPage = await connector.read({ ...readOptions, limit: 1, window });
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.nextCursor).toBe('t3_first');

    const secondPage = await connector.read({
      ...readOptions,
      limit: 1,
      window,
      cursor: firstPage.nextCursor,
    });
    expect(urls[1].searchParams.get('after')).toBe('t3_first');
    expect(secondPage.hasMore).toBe(false);
    expect(secondPage.nextCursor).toBeUndefined();
    expect(secondPage.rows[0].id).toBe('t3_second');
  });

  test('live-reads subreddit comments with their thread identifiers', async () => {
    const comment = redditComment('comment', 't3_post');
    const urls: URL[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(input.toString());
      urls.push(url);
      return listing([comment], null);
    }) as typeof fetch;

    const connector = new RedditConnector();
    connector.RATE_LIMIT_MS = 0;
    const result = await connector.read({
      feedKey: 'comments',
      config: { subreddit: 'lobu' },
      credentials: { accessToken: 'token' },
      limit: 10,
    });

    expect(urls[0].pathname).toBe('/r/lobu/comments');
    expect(urls[0].searchParams.getAll('limit')).toEqual(['10']);
    expect(result.hasMore).toBe(false);
    expect(result.rows[0]).toEqual({
      id: 't1_comment',
      text: 'Comment comment',
      author: 'commenter',
      subreddit: 'lobu',
      url: 'https://reddit.com/r/lobu/comments/post/comment/comment/',
      created_at: new Date(comment.data.created_utc * 1000).toISOString(),
      score: 3,
      parent_id: 't3_post',
      link_id: 't3_post',
    });
    expect(result.columns?.map((column: { name: string }) => column.name)).toContain(
      'parent_id'
    );
  });

  test('uses app-only OAuth credentials when no user token is present', async () => {
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input.toString();
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method: (init?.method ?? 'GET').toUpperCase(),
        auth: headers.get('authorization'),
      });
      if (url.includes('/api/v1/access_token')) {
        return Response.json({ access_token: 'app-only-token' });
      }
      return listing([redditPost('app-post')], null);
    }) as typeof fetch;

    const connector = new RedditConnector();
    connector.RATE_LIMIT_MS = 0;
    const result = await connector.read({
      feedKey: 'posts',
      config: {
        subreddit: 'lobu',
        REDDIT_CLIENT_ID: 'client-id',
        REDDIT_CLIENT_SECRET: 'client-secret',
      },
      credentials: null,
      limit: 1,
    });

    expect(calls[0]).toMatchObject({
      url: 'https://www.reddit.com/api/v1/access_token',
      method: 'POST',
    });
    expect(calls[0].auth).toBe(`Basic ${btoa('client-id:client-secret')}`);
    expect(calls[1].url).toContain('https://oauth.reddit.com/r/lobu/new');
    expect(calls[1].auth).toBe('Bearer app-only-token');
    expect(result.rows.map((row: { id: string }) => row.id)).toEqual(['t3_app-post']);
  });

  test('rejects unsupported controls and a stagnant provider cursor', async () => {
    const connector = new RedditConnector();
    await expect(
      connector.read({
        feedKey: 'comments',
        config: { subreddit: 'lobu' },
        credentials: { accessToken: 'token' },
        query: 'grok',
      })
    ).rejects.toThrow('do not support a query');
    await expect(
      connector.read({
        ...readOptions,
        sort: { column: 'score', order: 'desc' },
      })
    ).rejects.toThrow("only support sort {column:'created_at', order:'desc'}");
    await expect(
      connector.read({ ...readOptions, offset: 10 })
    ).rejects.toThrow('paginate with the returned cursor');
    await expect(
      connector.read({
        ...readOptions,
        match: { path: 'subreddit', values: ['lobu'] },
      })
    ).rejects.toThrow("cannot filter on 'subreddit'");

    globalThis.fetch = (async () => listing([redditPost('loop')], 't3_loop')) as typeof fetch;
    await expect(
      connector.read({ ...readOptions, limit: 1, cursor: 't3_loop' })
    ).rejects.toThrow('Reddit listing cursor did not advance.');
  });

  test.each(['posts', 'comments'])(
    'rejects malformed created_utc values instead of certifying exhaustion (%s)',
    async (feedKey) => {
      const window = {
        start: '2026-01-01T00:00:00.000Z',
        end: '2026-01-02T00:00:00.000Z',
      };
      const items: Array<Record<string, unknown>> = [];
      const bad = (feedKey === 'posts' ? redditPost('bad') : redditComment('bad', 't3_post')) as unknown as {
        data: Record<string, unknown>;
      };
      bad.data.created_utc = null;
      const valid = (feedKey === 'posts'
        ? redditPost('valid')
        : redditComment('valid', 't3_post')) as unknown as {
        data: Record<string, unknown>;
      };
      valid.data.created_utc = Date.parse('2026-01-01T12:00:00Z') / 1000;
      items.push(bad, valid);
      globalThis.fetch = (async () => listing(items, 't3_after')) as typeof fetch;

      const connector = new RedditConnector();
      connector.RATE_LIMIT_MS = 0;
      await expect(
        connector.read({
          feedKey,
          config: { subreddit: 'lobu' },
          credentials: { accessToken: 'token' },
          limit: 10,
          window,
        })
      ).rejects.toThrow('valid created_utc');
    }
  );
});
