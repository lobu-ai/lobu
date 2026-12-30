import { beforeAll, describe, expect, mock, test, setSystemTime } from 'bun:test';
import { connectorSdkMock, HttpStatusError } from './connector-sdk.mock';
import { runSync } from './sync-harness';

mock.module('@lobu/connector-sdk', connectorSdkMock);
// biome-ignore lint/suspicious/noExplicitAny: connector loaded after SDK mock
let GitHubConnector: any;
beforeAll(async () => { GitHubConnector = (await import('../github')).default; });

const ctx = { config: { repo_owner: 'synthetic', repo_name: 'pagination' }, credentials: { accessToken: 'test-token' } };
const old = '2026-01-01T00:00:00.000Z';
const item = (id: number, pr = false) => ({
  id, number: id, title: `Item ${id}`, body: `Body ${id}`,
  created_at: old, updated_at: old, user: { login: 'synthetic-user', id: 1 },
  ...(pr ? { pull_request: {} } : {}),
});

describe('GitHub bounded feed traversal', () => {
  test.each(['issues', 'pull_requests', 'issue_comments', 'pr_comments'])(
    '%s resumes all pages before advancing its watermark', async feedKey => {
      const connector = new GitHubConnector();
      const calls: URL[] = [];
      connector.requestJson = async ({ url }: { url: string }) => {
        const u = new URL(url); calls.push(u);
        return u.searchParams.get('page') === '2'
          ? [item(101, feedKey === 'pull_requests')]
          : Array.from({ length: 100 }, (_, i) => item(i + 1, feedKey === 'pull_requests'));
      };
      const first = await runSync(connector, { ...ctx, feedKey, checkpoint: { last_sync_at: old } });
      expect(first.status).toBe('more');
      expect(first.events).toHaveLength(100);
      expect(first.checkpoint.last_sync_at).toBe(old);
      const second = await runSync(connector, { ...ctx, feedKey, checkpoint: first.checkpoint });
      expect(second.status).toBe('complete');
      expect(second.events).toHaveLength(1);
      expect(second.checkpoint.last_sync_at).toBe(first.checkpoint.content.started_at);
      expect(calls.map(u => u.searchParams.get('page'))).toEqual(['1', '2']);
      expect(calls.map(u => u.searchParams.get('since'))).toEqual([old, old]);
      expect(calls[0].searchParams.get('sort')).toBe('created');
      expect(calls[0].searchParams.get('direction')).toBe('asc');
    }
  );

  test('a filtered full issue page still continues to its PR tail', async () => {
    const connector = new GitHubConnector();
    connector.requestJson = async ({ url }: { url: string }) => new URL(url).searchParams.get('page') === '2'
      ? [item(101, true)] : Array.from({ length: 100 }, (_, i) => item(i));
    const first = await runSync(connector, { ...ctx, feedKey: 'pull_requests', checkpoint: null });
    expect(first.events).toHaveLength(0);
    expect(first.status).toBe('more');
    const second = await runSync(connector, { ...ctx, feedKey: 'pull_requests', checkpoint: first.checkpoint });
    expect(second.events.map(e => e.origin_id)).toEqual(['pr_synthetic_pagination_101']);
    expect(second.events[0].automation_signals).toBeUndefined();
  });

  test('an indeterminate REST body cannot advance the completed watermark', async () => {
    const connector = new GitHubConnector();
    connector.requestJson = async () => null;
    const result = await runSync(connector, { ...ctx, feedKey: 'issues', checkpoint: { last_sync_at: old } });
    expect(result.status).toBe('more');
    expect(result.checkpoint.last_sync_at).toBe(old);
  });

  test('discussions use their native continuation', async () => {
    const connector = new GitHubConnector();
    const cursors: unknown[] = [];
    connector.requestGraphQL = async ({ variables }: { variables: Record<string, unknown> }) => {
      cursors.push(variables.cursor);
      return { data: { repository: { discussions: {
        nodes: [{ id: 'd', number: variables.cursor ? 2 : 1, createdAt: old, updatedAt: old }],
        pageInfo: { hasNextPage: !variables.cursor, endCursor: 'discussion-1' },
      } } } };
    };
    const first = await runSync(connector, { ...ctx, feedKey: 'discussions', checkpoint: { last_sync_at: old } });
    expect(first.status).toBe('more');
    const second = await runSync(connector, { ...ctx, feedKey: 'discussions', checkpoint: first.checkpoint });
    expect(second.status).toBe('complete');
    expect(cursors).toEqual([undefined, 'discussion-1']);
    expect(second.events.map(e => e.origin_id)).toEqual(['discussion_synthetic_pagination_2']);
  });

  test('discussion comments read a batch, exhausting inner pages before moving on', async () => {
    const connector = new GitHubConnector();
    // Discussion number -> how many comments it has.
    const discussions = [3, 150, 0, 2, 120, 1, ...Array(40).fill(0), 4].map((count, index) => ({
      number: index + 1, count,
    }));
    let requests = 0;
    connector.requestGraphQL = async ({ variables }: { variables: Record<string, any> }) => {
      requests++;
      const from = Number(variables.cursor ?? 0);
      const page = discussions.slice(from, from + variables.first);
      return { data: { repository: { discussions: {
        edges: page.map(({ number, count }) => {
          const start = Number(variables.commentCursor ?? 0);
          const end = Math.min(start + 100, count);
          return { cursor: String(number), node: { number, comments: {
            nodes: Array.from({ length: end - start }, (_, i) => ({
              id: `${number}-${start + i}`, body: 'comment', createdAt: old, updatedAt: old,
            })),
            pageInfo: { hasNextPage: end < count, endCursor: String(end) },
          } } };
        }),
        pageInfo: { hasNextPage: from + page.length < discussions.length, endCursor: String(from + page.length) },
      } } } };
    };
    let checkpoint: Record<string, unknown> | null = { last_sync_at: old };
    const ids: string[] = [];
    let status = 'more';
    while (status === 'more') {
      const result = await runSync(connector, { ...ctx, feedKey: 'discussion_comments', checkpoint });
      expect(result.events.length).toBeLessThan(200);
      ids.push(...result.events.map(e => e.origin_id));
      checkpoint = result.checkpoint; status = result.status;
    }
    expect(ids).toEqual(discussions.flatMap(({ number, count }) =>
      Array.from({ length: count }, (_, i) => `discussion_comment_synthetic_pagination_${number}-${i}`)));
    expect(requests).toBe(6);
  });

  test('a comment on a pull request hangs off the pull request event', async () => {
    const connector = new GitHubConnector();
    connector.requestJson = async () => [
      { ...item(1), issue_url: 'https://api.github.com/repos/synthetic/pagination/issues/7',
        html_url: 'https://github.com/synthetic/pagination/issues/7#issuecomment-1' },
      { ...item(2), issue_url: 'https://api.github.com/repos/synthetic/pagination/issues/8',
        html_url: 'https://github.com/synthetic/pagination/pull/8#issuecomment-2' },
    ];
    const { events } = await runSync(connector, { ...ctx, feedKey: 'issue_comments', checkpoint: null });
    expect(events.map(e => [e.origin_id, e.origin_type, e.origin_parent_id, e.metadata.pull_number])).toEqual([
      ['issue_comment_synthetic_pagination_1', 'issue_comment', 'issue_synthetic_pagination_7', undefined],
      ['issue_comment_synthetic_pagination_2', 'issue_comment', 'pr_synthetic_pagination_8', 8],
    ]);
  });

  test('a failed profile request keeps the stored profile and is retried', async () => {
    const connector = new GitHubConnector();
    const stale = { key: 'github_user_id:1', login: 'known', user_id: 1, profile_fetched_at: old };
    let status = 503;
    connector.fetchRepository = async () => ({ id: 1 });
    connector.requestJson = async ({ url }: { url: string }) => {
      if (!url.includes('/users/')) {
        return [{ user: { login: 'known', id: 1 }, starred_at: old }, { user: { login: 'fresh', id: 2 }, starred_at: old }];
      }
      if (status !== 200) throw new HttpStatusError({ status });
      const login = url.split('/').pop();
      return { id: login === 'known' ? 1 : 2, login, bio: `Bio of ${login}`, followers: 5 };
    };
    const profiles = (run: { events: Array<{ origin_type: string; payload_text: string }> }) =>
      run.events.filter(e => e.origin_type === 'stargazer_profile').map(e => e.payload_text);

    const failed = await runSync(connector, { ...ctx, feedKey: 'stargazers', checkpoint: { stargazers: [stale] } });
    expect(profiles(failed)).toEqual([]);
    expect(failed.events.map(e => e.origin_type)).toEqual(['stargazer']);
    expect(failed.checkpoint.stargazers.map(s => s.profile_fetched_at)).toEqual([old, null]);

    status = 200;
    const retried = await runSync(connector, { ...ctx, feedKey: 'stargazers', checkpoint: failed.checkpoint });
    expect(profiles(retried)).toEqual(['Bio of known', 'Bio of fresh']);

    // A profile that no longer exists is not asked for again on every sync.
    status = 404;
    const gone = await runSync(connector, { ...ctx, feedKey: 'stargazers', checkpoint: { stargazers: [stale] } });
    expect(profiles(gone)).toEqual([]);
    expect(gone.checkpoint.stargazers[0].profile_fetched_at).not.toBe(old);
  });

  test('a partial star snapshot never emits removals; its completed snapshot does', async () => {
    const connector = new GitHubConnector();
    const previous = { key: 'github_user_id:9999', login: 'removed-user', user_id: 9999 };
    const requested = { repository: 0, pages: [] as number[] };
    connector.fetchRepository = async () => { requested.repository++; return { id: 1 }; };
    connector.enqueueStargazerProfileEvent = async () => old;
    connector.requestJson = async ({ url }: { url: string }) => {
      const page = Number(new URL(url).searchParams.get('page'));
      requested.pages.push(page);
      return page > 10 ? [] : Array.from({ length: 100 }, (_, i) => {
        const id = (page - 1) * 100 + i + 1;
        return { user: { login: `user-${id}`, id }, starred_at: old };
      });
    };
    const first = await runSync(connector, { ...ctx, feedKey: 'stargazers', checkpoint: { stargazers: [previous] } });
    expect(first.status).toBe('more');
    expect(first.events.filter(e => e.origin_type === 'stargazer_unstarred')).toHaveLength(0);
    expect(first.checkpoint.stargazers).toEqual([previous]);
    const second = await runSync(connector, { ...ctx, feedKey: 'stargazers', checkpoint: first.checkpoint });
    expect(second.status).toBe('complete');
    expect(second.checkpoint.stargazers).toHaveLength(1000);
    expect(second.events.filter(e => e.origin_type === 'stargazer_unstarred')).toHaveLength(1);
    // 1,000 stars take two runs, each reading the repository and saving the list once.
    expect(requested).toEqual({ repository: 2, pages: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] });

    // A scan saved after a single page resumes at its next page.
    requested.pages = [];
    const { stargazer_scan: scan } = first.checkpoint;
    const resumed = await runSync(connector, { ...ctx, feedKey: 'stargazers', checkpoint: {
      stargazers: [previous], stargazer_scan: { ...scan, page: 10, current: scan.current.slice(0, 900) },
    } });
    expect(requested.pages).toEqual([10, 11]);
    expect(resumed.checkpoint).toEqual(second.checkpoint);
  });

  test('a slow star scan saves its progress before the run times out', async () => {
    const connector = new GitHubConnector();
    const now = Date.now();
    connector.fetchRepository = async () => ({ id: 1 });
    connector.enqueueStargazerProfileEvent = async () => old;
    connector.requestJson = async () => {
      setSystemTime(new Date(Date.now() + 61_000));
      return Array.from({ length: 100 }, (_, i) => ({ user: { login: `user-${i}`, id: i + 1 }, starred_at: old }));
    };
    try {
      setSystemTime(new Date(now));
      const run = await runSync(connector, { ...ctx, feedKey: 'stargazers', checkpoint: null });
      expect(run.status).toBe('more');
      expect(run.checkpoint.stargazer_scan.page).toBe(3);
    } finally {
      setSystemTime();
    }
  });

  test('partial GraphQL errors cannot close a traversal', async () => {
    const connector = new GitHubConnector();
    connector.requestJson = async () => ({
      data: { repository: { discussions: { nodes: [], pageInfo: { hasNextPage: false } } } },
      errors: [{ message: 'synthetic provider error' }],
    });
    await expect(runSync(connector, { ...ctx, feedKey: 'discussions', checkpoint: null }))
      .rejects.toThrow('synthetic provider error');
  });

  test('a repeated GraphQL cursor cannot commit progress', async () => {
    const connector = new GitHubConnector();
    connector.requestGraphQL = async () => ({ data: { repository: { discussions: {
      nodes: [], pageInfo: { hasNextPage: true, endCursor: 'same' },
    } } } });
    const first = await runSync(connector, { ...ctx, feedKey: 'discussions', checkpoint: null });
    let committed = false;
    await expect(runSync(connector, { ...ctx, feedKey: 'discussions', checkpoint: first.checkpoint,
      commit: async () => { committed = true; },
    })).rejects.toThrow('repeated page cursor');
    expect(committed).toBe(false);
  });

});
