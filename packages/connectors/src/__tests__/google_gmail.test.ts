import { beforeAll, describe, expect, mock, test } from 'bun:test';
import { connectorSdkMock, fakeClient } from './connector-sdk.mock';
import { runSync } from './sync-harness';
import { gmailReplyReview } from '../google-gmail-reply';

mock.module('@lobu/connector-sdk', () => connectorSdkMock());

// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let GmailConnector: any;
// biome-ignore lint/suspicious/noExplicitAny: dynamic import after mock
let isPersonRelevantSender: any;

beforeAll(async () => {
  const mod = await import('../google_gmail');
  GmailConnector = mod.default;
  isPersonRelevantSender = mod.isPersonRelevantSender;
});

interface FakeMessage {
  id: string;
  body?: string;
  labelIds?: string[];
  from?: string;
  to?: string;
  cc?: string;
  listId?: string;
  precedence?: string;
  date?: string;
  subject?: string;
  /** Extra raw headers, e.g. Message-ID / References / Reply-To. */
  headers?: Record<string, string>;
}

interface FakeThread {
  id: string;
  messages: FakeMessage[];
}

/** Render the distinct Gmail index/message resources from a full fixture. */
function threadResource(url: string, thread: ReturnType<typeof toThreadResponse>) {
  const parsed = new URL(url);
  const id = parsed.pathname.match(/\/messages\/([^/]+)$/)?.[1];
  if (id) {
    const message = thread.messages.find(message => message.id === decodeURIComponent(id));
    if (!message) throw new Error(`Missing message fixture: ${id}`);
    return { ...message, threadId: thread.id };
  }
  return parsed.searchParams.get('format') === 'minimal'
    ? { id: thread.id, historyId: thread.historyId, messages: thread.messages.map(({ id }) => ({ id })) }
    : thread;
}

/**
 * Fake Gmail HTTP client: serves paginated threads.list and threads/<id>
 * lookups from the given fixtures. Header values come from the per-message
 * `from`/`date` fields; snippets are constant. `failThreadIds` respond 404.
 */
function fakeHttp(
  threads: FakeThread[],
  onRequest?: (url: string) => void,
  failThreadIds: ReadonlySet<string> = new Set()
) {
  const byId = new Map(threads.map((t) => [t.id, t]));
  let currentThread: ReturnType<typeof toThreadResponse>;
  return fakeClient({
    raw: async (url: string) => {
      onRequest?.(url);
      const u = new URL(url);
      const threadMatch = u.pathname.match(/\/threads\/([^/]+)$/);
      if (threadMatch && failThreadIds.has(threadMatch[1])) {
        return {
          ok: false,
          status: 404,
          json: async () => ({}),
          text: async () => '',
        } as unknown as Response;
      }
      if (threadMatch) currentThread = toThreadResponse(byId.get(threadMatch[1]));
      const body = threadMatch || /\/messages\/[^/]+$/.test(u.pathname)
        ? threadResource(url, currentThread)
        : (() => {
            const start = Number(u.searchParams.get('pageToken') ?? 0);
            const limit = Number(u.searchParams.get('maxResults') ?? 100);
            return {
              threads: threads.slice(start, start + limit).map((t) => ({ id: t.id, historyId: '1', snippet: 's' })),
              ...(start + limit < threads.length ? { nextPageToken: String(start + limit) } : {}),
            };
          })();
      return {
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => '',
      } as unknown as Response;
    },
  });
}

function toThreadResponse(thread: FakeThread | undefined) {
  if (!thread) return { id: 'missing', historyId: '1', messages: [] };
  return {
    id: thread.id,
    historyId: '1',
    messages: thread.messages.map((m) => ({
      id: m.id,
      threadId: thread.id,
      labelIds: m.labelIds ?? [],
      snippet: 'snippet',
      internalDate: String(Date.parse(m.date ?? '2026-07-01T10:00:00Z')),
      payload: {
        mimeType: 'text/plain',
        ...(m.body ? { body: { data: Buffer.from(m.body).toString('base64url') } } : {}),
        headers: [
          { name: 'Subject', value: m.subject ?? `subject ${thread.id}` },
          { name: 'From', value: m.from ?? 'Some One <someone@example.com>' },
          ...(m.to ? [{ name: 'To', value: m.to }] : []),
          ...(m.cc ? [{ name: 'Cc', value: m.cc }] : []),
          ...(m.listId ? [{ name: 'List-Id', value: m.listId }] : []),
          ...(m.precedence ? [{ name: 'Precedence', value: m.precedence }] : []),
          { name: 'Date', value: m.date ?? '2026-07-01T10:00:00Z' },
          ...Object.entries(m.headers ?? {}).map(([name, value]) => ({ name, value })),
        ],
      },
    })),
  };
}

async function syncThreads(threads: FakeThread[], config: Record<string, unknown> = {}) {
  const connector = new GmailConnector();
  connector.createClient = () => fakeHttp(threads);
  const result = await runSync(connector, {
    feedKey: 'threads',
    config,
    credentials: { accessToken: 'tok' },
    checkpoint: {},
  });
  return result.events as Array<{ origin_id: string; metadata: Record<string, unknown> }>;
}

test('threads opt in to updated events and replies advance activity on the same origin', async () => {
  const connector = new GmailConnector();
  expect(connector.definition.feeds.threads.eventKinds.thread.updatedEvent).toBe(true);
  const messages = [{ id: 'test-message-1', body: 'Original message', date: '2026-07-01T10:00:00Z' }];
  connector.createClient = () => fakeHttp([{ id: 'test-thread-1', messages }]);
  const context = { feedKey: 'threads', config: {}, credentials: { accessToken: 'tok' } };
  const first = await runSync(connector, { ...context, checkpoint: {} });
  messages.push({ id: 'test-message-2', body: 'New reply', date: '2026-07-01T11:00:00Z' });
  const second = await runSync(connector, { ...context, checkpoint: first.checkpoint });
  expect(first.events).toHaveLength(1);
  expect(second.events).toHaveLength(1);
  expect(second.events[0].origin_id).toBe(first.events[0].origin_id);
  expect(first.events[0].metadata?.message_count).toBe(1);
  expect(second.events[0].metadata?.message_count).toBe(2);
  expect(new Date(second.events[0].occurred_at!).getTime()).toBeGreaterThan(new Date(first.events[0].occurred_at!).getTime());
  expect(second.events[0].payload_text).toContain('Original message');
  expect(second.events[0].payload_text).toContain('New reply');
});

test('the checkpoint precedes sync requests so messages arriving during sync remain eligible', async () => {
  const connector = new GmailConnector();
  let firstRequestAt = Number.POSITIVE_INFINITY;
  connector.createClient = () =>
    fakeHttp([], () => {
      firstRequestAt = Math.min(firstRequestAt, Date.now());
    });

  const result = await runSync(connector, {
    feedKey: 'threads',
    config: {},
    credentials: { accessToken: 'tok' },
    checkpoint: {},
  });

  expect(firstRequestAt).toBeFinite();
  expect(new Date(result.checkpoint.last_sync_at).getTime()).toBeLessThanOrEqual(firstRequestAt);
});

test('person-building sync requests its label union and attribution headers', async () => {
  const urls: string[] = [];
  const connector = new GmailConnector();
  connector.createClient = () =>
    fakeHttp(
      [
        {
          id: 't-human',
          messages: [
            { id: 'm1', labelIds: ['INBOX'], from: 'Jane Doe <jane@acme.example>' },
          ],
        },
      ],
      (url) => urls.push(url)
    );

  await runSync(connector, {
    feedKey: 'threads',
    config: { labels: [' INBOX ', 'SENT'], human_senders_only: true },
    credentials: { accessToken: 'tok' },
    checkpoint: {},
  });

  expect(new URL(urls[0]).searchParams.get('q')).toContain('{label:INBOX label:SENT}');
  const threadUrl = urls.find((url) => url.includes('/threads/t-human')) ?? '';
  expect(new URL(threadUrl).searchParams.get('format')).toBe('minimal');
});

describe('Gmail replied signal (promote-on-interaction)', () => {
  test('an inbound-only thread is NOT replied — a bulk sender/brand never clears the bar', async () => {
    const events = await syncThreads([
      {
        id: 't-brand',
        messages: [
          { id: 'm1', labelIds: ['INBOX'], from: 'Brand <promo@brand.example>' },
          { id: 'm2', labelIds: ['INBOX'], from: 'Brand <promo@brand.example>' },
        ],
      },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0].metadata.replied).toBe(false);
    expect(events[0].metadata.from_email).toBe('promo@brand.example');
  });

  test('a counterparty-started thread the owner replied in IS replied', async () => {
    const events = await syncThreads([
      {
        id: 't-alice',
        messages: [
          { id: 'm1', labelIds: ['INBOX'], from: 'Alice <alice@example.com>' },
          { id: 'm2', labelIds: ['SENT'], from: 'Me <me@example.com>' },
        ],
      },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0].metadata.replied).toBe(true);
    expect(events[0].metadata.from_email).toBe('alice@example.com');
  });

  test('an owner-started thread with a counterparty reply is bidirectional and attributes the counterparty', async () => {
    const events = await syncThreads([
      {
        id: 't-self',
        messages: [
          { id: 'm1', labelIds: ['SENT'], from: 'Me <me@example.com>' },
          { id: 'm2', labelIds: ['INBOX'], from: 'Bob <bob@example.com>' },
        ],
      },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0].metadata.replied).toBe(true);
    expect(events[0].metadata.from_email).toBe('bob@example.com');
  });
});

describe('Gmail default person admission', () => {
  test.each(['support', 'noreply', 'hello', 'notifications'])('replying to %s does not classify the mailbox as a person', async (local) => {
    const events = await syncThreads([
      {
        id: 'role-reply',
        messages: [
          { id: 'incoming', from: `Synthetic Support <${local}@synthetic.example>`, labelIds: ['INBOX'] },
          { id: 'sent', from: 'Owner <owner@synthetic.example>', to: `${local}@synthetic.example`, labelIds: ['SENT'] },
        ],
      },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0].metadata.replied).toBe(true);
    expect(events[0].metadata.person_relevant).toBe(false);
    expect(events[0].metadata.from_email).toBe(`${local}@synthetic.example`);
  });

  test.each([
    { listId: '<synthetic-list.example>' },
    { precedence: 'bulk' },
    { precedence: 'list' },
    { precedence: 'junk' },
  ])('replying to list or bulk mail does not mint a person: %j', async (headers) => {
    const events = await syncThreads([
      {
        id: 'list-reply',
        messages: [
          { id: 'incoming', from: 'Alice Smith <alice@synthetic.example>', labelIds: ['INBOX'], ...headers },
          { id: 'sent', from: 'Owner <owner@synthetic.example>', labelIds: ['SENT'] },
        ],
      },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0].metadata.replied).toBe(true);
    expect(events[0].metadata.person_relevant).toBe(false);
  });
});

describe('Gmail person attribution rule', () => {
  test('bumps the connector version for the changed sync contract', () => {
    expect(new GmailConnector().definition.version).toBe('1.1.1');
  });

  test('autoCreate requires an explicit positive person verdict without a replied-only fallback', () => {
    const connector = new GmailConnector();
    const rules = connector.definition.feeds.threads.eventKinds.thread.attributions;
    expect(rules).toHaveLength(1);
    const [rule] = rules;
    expect(rule.target.createWhen).toEqual({ path: 'metadata.person_relevant', equals: true });
    expect(rule.role).toBe('authored_by');
    expect(rule.autoCreate).toBe(true);
    expect(rule.target.entityType).toBe('person');
    expect(rule.target.identities).toEqual([
      { namespace: 'email', eventPath: 'metadata.from_email' },
    ]);
  });
});

describe('isPersonRelevantSender', () => {
  test('a reply makes a non-role sender relevant but never turns a role mailbox into a person', () => {
    expect(isPersonRelevantSender('promo@brand.example', 'Brand', true)).toBe(true);
    expect(isPersonRelevantSender('noreply@brand.example', 'No Reply', true)).toBe(false);
  });

  test('automated / shared local-parts never pass on receipt alone', () => {
    for (const email of [
      'noreply@brand.example',
      'no-reply@brand.example',
      'noreply+receipt@brand.example',
      'donotreply@brand.example',
      'bounce@mailer.example',
      'mailer-daemon@example.com',
      'postmaster@example.com',
      'info@acme.example',
      'marketing@acme.example',
      'support@acme.example',
      'hello@acme.example',
      'notifications@acme.example',
      'alerts@acme.example',
      'team@acme.example',
      'newsletter@acme.example',
    ]) {
      expect(isPersonRelevantSender(email, 'Acme', false)).toBe(false);
    }
  });

  test('consumer-mail domains pass even without a display name', () => {
    expect(isPersonRelevantSender('jane.doe@gmail.com', null, false)).toBe(true);
    expect(isPersonRelevantSender('bob@proton.me', '', false)).toBe(true);
  });

  test('a human-looking name passes a corporate domain', () => {
    expect(isPersonRelevantSender('john.smith@acme.example', 'John Smith', false)).toBe(true);
  });

  test('single-word brands and unnamed corporate addresses fail', () => {
    expect(isPersonRelevantSender('team@linkedin.example', 'LinkedIn', false)).toBe(false);
    expect(isPersonRelevantSender('john.smith@acme.example', null, false)).toBe(false);
  });

  test('plural role local-parts are rejected too (newsletters, contacts)', () => {
    expect(isPersonRelevantSender('newsletters@acme.example', 'Acme Newsletters', false)).toBe(false);
    expect(isPersonRelevantSender('contacts@acme.example', 'Acme Contacts', false)).toBe(false);
  });

  test('missing / unparseable addresses are never human', () => {
    expect(isPersonRelevantSender(null, 'John Smith', false)).toBe(false);
    expect(isPersonRelevantSender('not-an-email', 'John Smith', false)).toBe(false);
    expect(isPersonRelevantSender('', 'John Smith', false)).toBe(false);
  });
});

describe('Gmail human_senders_only sync mode', () => {
  test('drops brand/automated threads and emits only person-relevant ones', async () => {
    const events = await syncThreads(
      [
        {
          id: 't-brand',
          messages: [
            { id: 'm1', labelIds: ['INBOX'], from: 'Brand <promo@brand.example>' },
          ],
        },
        {
          id: 't-human',
          messages: [
            { id: 'm1', labelIds: ['INBOX'], from: 'Jane Doe <jane@acme.example>' },
          ],
        },
      ],
      { human_senders_only: true }
    );
    expect(events.map((e) => e.origin_id).sort()).toEqual(['t-human']);
    expect(events[0].metadata.person_relevant).toBe(true);
    expect(events[0].metadata.replied).toBe(false);
    expect(events[0].metadata.from_email).toBe('jane@acme.example');
  });

  test('stamps person_relevant on replied threads and keeps them', async () => {
    const events = await syncThreads(
      [
        {
          id: 't-alice',
          messages: [
            { id: 'm1', labelIds: ['INBOX'], from: 'Alice <alice@example.com>' },
            { id: 'm2', labelIds: ['SENT'], from: 'Me <me@example.com>' },
          ],
        },
      ],
      { human_senders_only: true }
    );
    expect(events).toHaveLength(1);
    expect(events[0].metadata.person_relevant).toBe(true);
    expect(events[0].metadata.replied).toBe(true);
  });

  test('an outbound-only thread attributes the recipient via the To header', async () => {
    const events = await syncThreads(
      [
        {
          id: 't-out',
          messages: [
            {
              id: 'm1',
              labelIds: ['SENT'],
              from: 'Me <me@example.com>',
              to: 'Bob Smith <bob@example.com>',
            },
          ],
        },
      ],
      { human_senders_only: true }
    );
    expect(events).toHaveLength(1);
    expect(events[0].metadata.replied).toBe(false);
    expect(events[0].metadata.person_relevant).toBe(true);
    expect(events[0].metadata.from_email).toBe('bob@example.com');
    expect(events[0].metadata.from_name).toBe('Bob Smith');
  });

  test('skips a role recipient and attributes a human beside it', async () => {
    const events = await syncThreads(
      [
        {
          id: 't-mixed',
          messages: [
            {
              id: 'm1',
              labelIds: ['SENT'],
              from: 'Me <me@example.com>',
              to: 'support@vendor.example, Jane Doe <jane@acme.example>',
            },
          ],
        },
      ],
      { human_senders_only: true }
    );
    expect(events).toHaveLength(1);
    expect(events[0].metadata.from_email).toBe('jane@acme.example');
  });

  test('attributes a human reply instead of the automated sender that opened the thread', async () => {
    const events = await syncThreads(
      [
        {
          id: 't-bot-first',
          messages: [
            {
              id: 'm1',
              labelIds: ['INBOX'],
              from: 'Notifications <notifications@vendor.example>',
            },
            {
              id: 'm2',
              labelIds: ['INBOX'],
              from: 'Jane Doe <jane@acme.example>',
            },
            {
              id: 'm3',
              labelIds: ['SENT'],
              from: 'Me <me@example.com>',
              to: 'Jane Doe <jane@acme.example>',
            },
          ],
        },
      ],
      { human_senders_only: true }
    );
    expect(events).toHaveLength(1);
    expect(events[0].metadata.from_email).toBe('jane@acme.example');
  });

  test('does not count a case-varying copy of the mailbox owner as a reply', async () => {
    const events = await syncThreads(
      [
        {
          id: 't-self-copy',
          messages: [
            {
              id: 'm1',
              labelIds: ['SENT'],
              from: 'Me <ME@example.com>',
              to: 'Jane Doe <jane@acme.example>',
            },
            { id: 'm2', labelIds: ['INBOX'], from: 'me@EXAMPLE.com' },
          ],
        },
      ],
      { human_senders_only: true }
    );
    expect(events).toHaveLength(1);
    expect(events[0].metadata.replied).toBe(false);
    expect(events[0].metadata.from_email).toBe('jane@acme.example');
  });

  test('fails closed on outbound attribution when the mailbox address is unknown', async () => {
    const events = await syncThreads(
      [
        {
          id: 't-no-self',
          messages: [
            {
              id: 'm1',
              labelIds: ['SENT'],
              from: '',
              to: 'Jane Doe <jane@acme.example>',
            },
          ],
        },
      ],
      { human_senders_only: true }
    );
    expect(events).toHaveLength(0);
  });

  test('drops list threads and unreplied wide broadcasts', async () => {
    const events = await syncThreads(
      [
        {
          id: 't-list',
          messages: [
            {
              id: 'm1',
              labelIds: ['SENT'],
              from: 'Me <me@example.com>',
              to: 'Jane Doe <jane@acme.example>',
              listId: '<people.vendor.example>',
            },
          ],
        },
        {
          id: 't-blast',
          messages: [
            {
              id: 'm1',
              labelIds: ['SENT'],
              from: 'Me <me@example.com>',
              to: 'Alice One <a@one.example>, Bob Two <b@two.example>',
              cc: 'Carol Three <c@three.example>, David Four <d@four.example>',
            },
          ],
        },
      ],
      { human_senders_only: true }
    );
    expect(events).toHaveLength(0);
  });

  test('default mode promotes a replied non-role counterparty', async () => {
    const events = await syncThreads([
      {
        id: 't-alice',
        messages: [
          { id: 'm1', labelIds: ['INBOX'], from: 'Alice <alice@example.com>' },
          { id: 'm2', labelIds: ['SENT'], from: 'Me <me@example.com>' },
        ],
      },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0].metadata.replied).toBe(true);
    expect(events[0].metadata.person_relevant).toBe(true);
  });

  test('a Gmail plus-tag copy of the mailbox owner is never treated as external', async () => {
    const events = await syncThreads(
      [
        {
          id: 't-tag-self',
          messages: [
            { id: 'm1', labelIds: ['SENT'], from: 'Me <me+archive@example.com>' },
            {
              id: 'm2',
              labelIds: ['INBOX'],
              from: 'me@example.com',
            },
          ],
        },
      ],
      { human_senders_only: true }
    );
    // The INBOX copy is the owner via a +tag alias, not a reply from a person.
    expect(events).toHaveLength(0);
  });

  test('a self-authored DRAFT is never attributed as the counterparty', async () => {
    const events = await syncThreads(
      [
        {
          id: 't-draft',
          messages: [
            // Role-address INBOX message first, then an unsent self-authored draft.
            { id: 'm1', labelIds: ['INBOX'], from: 'Support <support@vendor.example>' },
            {
              id: 'm2',
              labelIds: ['DRAFT'],
              from: 'Me <me@example.com>',
              to: 'Jane Doe <jane@acme.example>',
            },
          ],
        },
      ],
      { human_senders_only: true }
    );
    // The DRAFT is self-authored — no person-relevant counterparty exists.
    expect(events).toHaveLength(0);
  });

  test('attributes a human Cc recipient when the To is a role address', async () => {
    const events = await syncThreads(
      [
        {
          id: 't-cc',
          messages: [
            {
              id: 'm1',
              labelIds: ['SENT'],
              from: 'Me <me@example.com>',
              to: 'support@vendor.example',
              cc: 'Jane Doe <jane@acme.example>',
            },
          ],
        },
      ],
      { human_senders_only: true }
    );
    expect(events).toHaveLength(1);
    expect(events[0].metadata.from_email).toBe('jane@acme.example');
  });

  test('attributes a human recipient on a later sent message, not the first', async () => {
    const events = await syncThreads(
      [
        {
          id: 't-later-sent',
          messages: [
            {
              id: 'm1',
              labelIds: ['SENT'],
              from: 'Me <me@example.com>',
              to: 'team@vendor.example',
            },
            {
              id: 'm2',
              labelIds: ['SENT'],
              from: 'Me <me@example.com>',
              to: 'Bob Smith <bob@example.com>',
            },
          ],
        },
      ],
      { human_senders_only: true }
    );
    expect(events).toHaveLength(1);
    expect(events[0].metadata.from_email).toBe('bob@example.com');
  });

  test('failed thread GETs consume max_results (cap bounds API calls)', async () => {
    const connector = new GmailConnector();
    const urls: string[] = [];
    connector.createClient = () =>
      fakeHttp(
        [
          {
            id: 't-missing',
            messages: [
              { id: 'm1', labelIds: ['INBOX'], from: 'Bob <bob@acme.example>' },
            ],
          },
          {
            id: 't-ok',
            messages: [
              { id: 'm1', labelIds: ['INBOX'], from: 'Jane Doe <jane@acme.example>' },
            ],
          },
        ],
        (url) => urls.push(url),
        new Set(['t-missing'])
      );

    await runSync(connector, {
      feedKey: 'threads',
      config: { max_results: 1, human_senders_only: true },
      credentials: { accessToken: 'tok' },
      checkpoint: {},
    });

    // max_results=1: the 404 consumes the cap, so only ONE thread GET runs.
    const threadGets = urls.filter((url) => url.includes('/threads/'));
    expect(threadGets).toHaveLength(1);
    expect(threadGets[0]).toContain('t-missing');
  });
});

describe('Gmail write scope', () => {
  // create_draft POSTs to /drafts, which the Gmail API authorizes only under
  // gmail.compose (or the broader gmail.modify) — gmail.readonly and gmail.send
  // are both insufficient for drafts.create. compose must be REQUIRED, not
  // optional: optional scopes are only sent when the caller explicitly requests
  // them, so an unadorned connect() would omit it and create_draft would 403.
  test('compose is a required scope so create_draft/reply/send_email are authorized', () => {
    const connector = new GmailConnector();
    const oauth = connector.definition.authSchema.methods.find(
      (m: { type: string }) => m.type === 'oauth'
    );
    expect(oauth.requiredScopes).toContain('https://www.googleapis.com/auth/gmail.compose');

    const actions = connector.definition.actions;
    for (const key of ['create_draft', 'reply', 'send_email']) {
      expect(actions[key]).toBeDefined();
      expect(actions[key].key).toBe(key);
    }
  });
});

describe('Gmail drafts and threaded replies', () => {
  const credentials = { accessToken: 'synthetic-token' };

  /** An incoming exchange, the owner's sent reply, and an unsent draft. */
  const conversation = (subject: string): FakeThread => ({
    id: 'reply-thread',
    messages: [
      {
        id: 'in-1',
        labelIds: ['INBOX'],
        from: 'Ada <ada@example.com>',
        subject,
        date: '2026-07-01T10:00:00Z',
        headers: { 'Message-ID': '<m1@example.com>', References: '<root@example.com>' },
      },
      {
        id: 'in-2',
        labelIds: ['INBOX', 'UNREAD'],
        from: 'Ada <ada@example.com>',
        subject,
        date: '2026-07-01T11:00:00Z',
        headers: {
          'Message-Id': '<m2@example.com>',
          References: '<root@example.com>\r\n <m1@example.com>',
          'Reply-To': 'Ada Desk <desk@example.com>',
        },
      },
      {
        id: 'sent-1',
        labelIds: ['SENT'],
        from: 'Owner <owner@example.com>',
        subject,
        date: '2026-07-01T12:00:00Z',
        headers: { 'Message-ID': '<s1@example.com>', References: '<root@example.com> <m1@example.com> <m2@example.com>' },
      },
      { id: 'draft-1', labelIds: ['DRAFT'], from: 'Owner <owner@example.com>', subject, date: '2026-07-01T13:00:00Z' },
    ],
  });

  /** Serves thread reads from fixtures and records every compose POST Gmail receives. */
  function compose(threads: FakeThread[], mailbox = 'owner@example.com') {
    const posts: Array<{ url: string; body: { raw?: string; threadId?: string; message?: { raw: string; threadId?: string } } }> = [];
    const reads = fakeHttp(threads);
    const connector = new GmailConnector();
    connector.createClient = () => fakeClient({
      raw: async (url: string, init?: RequestInit) => {
        if (url.endsWith('/profile')) return Response.json({ emailAddress: mailbox });
        if (init?.method !== 'POST') return reads.raw(url);
        const body = JSON.parse(String(init.body));
        posts.push({ url, body });
        const threadId = body.message?.threadId ?? body.threadId ?? 'new-thread';
        return {
          ok: true,
          status: 200,
          text: async () => '',
          json: async () => ({ id: 'created-1', threadId, message: { id: 'created-message', threadId } }),
        } as unknown as Response;
      },
    });
    const run = (actionKey: string, input: Record<string, unknown>) => connector.execute({ actionKey, input, credentials });
    /** The single POSTed message, as unfolded headers plus its body. */
    const sent = () => {
      expect(posts).toHaveLength(1);
      const encoded = posts[0].body.message?.raw ?? posts[0].body.raw ?? '';
      const mime = Buffer.from(encoded, 'base64url').toString('utf-8');
      const split = mime.indexOf('\r\n\r\n');
      const headers = new Map<string, string>();
      for (const line of mime.slice(0, split).replace(/\r\n[ \t]/g, ' ').split('\r\n')) {
        const colon = line.indexOf(':');
        headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
      }
      return { headers, rawHeaders: mime.slice(0, split), body: mime.slice(split + 4), post: posts[0] };
    };
    const approve = async (input: Record<string, unknown>) => {
      const review = await gmailReplyReview.resolve(connector.createClient(), input);
      return gmailReplyReview.dispatch(input, review);
    };
    return { run, sent, posts, approve };
  }

  test('get_thread labels every message and marks an unsent draft as a draft, not a reply', async () => {
    const { run } = compose([conversation('Contract')]);
    const result = await run('get_thread', { thread_id: 'reply-thread' });
    expect(result.success).toBe(true);
    expect(
      result.output.messages.map((m: Record<string, unknown>) => ({ id: m.id, labels: m.labels, is_draft: m.is_draft, received_at: m.received_at }))
    ).toEqual([
      { id: 'in-1', labels: ['INBOX'], is_draft: false, received_at: '2026-07-01T10:00:00.000Z' },
      { id: 'in-2', labels: ['INBOX', 'UNREAD'], is_draft: false, received_at: '2026-07-01T11:00:00.000Z' },
      { id: 'sent-1', labels: ['SENT'], is_draft: false, received_at: '2026-07-01T12:00:00.000Z' },
      { id: 'draft-1', labels: ['DRAFT'], is_draft: true, received_at: null },
    ]);
  });

  test('search rows carry labels so a draft is distinguishable', async () => {
    const thread = toThreadResponse(conversation('Contract'));
    const connector = new GmailConnector();
    connector.createClient = () => fakeClient({
      raw: async (url: string) => ({
        ok: true,
        status: 200,
        text: async () => '',
        json: async () => new URL(url).pathname.endsWith('/messages')
          ? { messages: [{ id: 'in-2', threadId: thread.id }, { id: 'draft-1', threadId: thread.id }] }
          : threadResource(url, thread),
      }),
    });
    const result = await connector.execute({ actionKey: 'search', input: { query: 'Contract' }, credentials });
    expect(
      result.output.messages.map((m: Record<string, unknown>) => ({ id: m.id, labels: m.labels, is_draft: m.is_draft }))
    ).toEqual([
      { id: 'in-2', labels: ['INBOX', 'UNREAD'], is_draft: false },
      { id: 'draft-1', labels: ['DRAFT'], is_draft: true },
    ]);
  });

  test.each([
    ['Contract', 'Re: Contract'],
    ['RE: Contract', 'RE: Contract'],
  ])('create_draft with only thread_id replies to the newest incoming message (subject %s)', async (subject, expected) => {
    const { run, sent } = compose([conversation(subject)]);
    const result = await run('create_draft', { thread_id: 'reply-thread', body: 'Thanks, signed copy attached.' });
    expect(result.success).toBe(true);
    expect(result.output.thread_id).toBe('reply-thread');
    const { headers, body, post } = sent();
    expect(post.body.message?.threadId).toBe('reply-thread');
    expect(headers.get('to')).toBe('Ada Desk <desk@example.com>');
    expect(headers.get('subject')).toBe(expected);
    expect(headers.get('in-reply-to')).toBe('<m2@example.com>');
    expect(headers.get('references')).toBe('<root@example.com> <m1@example.com> <m2@example.com>');
    expect(headers.get('mime-version')).toBe('1.0');
    expect(body).toBe('Thanks, signed copy attached.');
  });

  test('a reply approved before another sender joins the thread cannot go to the new sender', async () => {
    const thread = conversation('Contract');
    const { run, posts, approve } = compose([thread]);
    const approved = await approve({ thread_id: thread.id, body: 'Confirmed.' });
    thread.messages.push({ id: 'in-3', from: 'Other <other@example.com>', date: '2026-07-01T14:00:00Z' });
    const result = await run('reply', approved);
    expect(posts).toHaveLength(0);
    expect(result.success).toBe(false);
  });

  test('the approved reply sends exactly the reviewed message and refuses mailbox or content drift', async () => {
    const thread = conversation('Contract');
    const source = compose([thread]);
    const input = { thread_id: thread.id, body: 'Signed.', cc: 'copy@example.com' };
    const approved = await source.approve(input);
    const other = compose([thread], 'other@example.com');
    expect((await other.run('reply', approved)).success).toBe(false);
    expect(other.posts).toHaveLength(0);
    for (const edit of [{ cc: 'other@example.com' }, { body: 'Changed.' }, { to: 'other@example.com' }]) {
      const altered = { ...approved.approved_reply, input: { ...input, ...edit } };
      expect((await source.run('reply', { approved_reply: altered })).success).toBe(false);
    }
    expect((await source.run('reply', approved)).success).toBe(true);
    const { headers, body } = source.sent();
    expect(headers.get('from')).toBe('owner@example.com');
    expect(headers.get('to')).toBe('Ada Desk <desk@example.com>');
    expect(headers.get('cc')).toBe(input.cc);
    expect(headers.get('subject')).toBe('Re: Contract');
    expect(headers.get('in-reply-to')).toBe('<m2@example.com>');
    expect(body).toBe(input.body);
  });

  test('reply threads on the newest incoming message and preserves its References chain', async () => {
    const { run, sent } = compose([conversation('Contract')]);
    const result = await run('reply', { thread_id: 'reply-thread', body: 'Confirmed.' });
    expect(result.success).toBe(true);
    const { headers, post } = sent();
    expect(post.body.threadId).toBe('reply-thread');
    expect(headers.get('to')).toBe('Ada Desk <desk@example.com>');
    expect(headers.get('subject')).toBe('Re: Contract');
    expect(headers.get('in-reply-to')).toBe('<m2@example.com>');
    expect(headers.get('references')).toBe('<root@example.com> <m1@example.com> <m2@example.com>');
  });

  test.each(['create_draft', 'reply'])('%s folds a long References chain so no header line exceeds the RFC 5322 limit', async (actionKey) => {
    const chain = Array.from({ length: 40 }, (_, i) => `<long-conversation-message-${i}@mail.example.com>`);
    const thread = conversation('Contract');
    thread.messages[1].headers = { ...thread.messages[1].headers, References: chain.join('\r\n ') };
    const { run, sent } = compose([thread]);
    expect((await run(actionKey, { thread_id: 'reply-thread', body: 'Confirmed.' })).success).toBe(true);
    const { headers, rawHeaders } = sent();
    expect(headers.get('references')).toBe([...chain, '<m2@example.com>'].join(' '));
    for (const line of rawHeaders.split('\r\n')) expect(line.length).toBeLessThanOrEqual(78);
  });

  const unicodeSubject = 'Teklif güncellemesi: sözleşme imzalandı, ödeme planı ve teslim tarihleri 🚀 ekte';
  test.each([
    ['create_draft', { thread_id: 'reply-thread', to: 'Bob <bob@example.com>', subject: unicodeSubject, body: 'Merhaba' }],
    ['create_draft', { to: 'Bob <bob@example.com>', subject: unicodeSubject, body: 'Merhaba' }],
    ['send_email', { to: 'Bob <bob@example.com>', subject: unicodeSubject, body: 'Merhaba' }],
  ])('%s encodes a non-ASCII subject as RFC 2047 words and keeps explicit inputs', async (actionKey, input) => {
    const { run, sent } = compose([conversation('Contract')]);
    expect((await run(actionKey, input)).success).toBe(true);
    const { headers, rawHeaders } = sent();
    expect(headers.get('to')).toBe('Bob <bob@example.com>');
    expect([...rawHeaders].every((char) => char.charCodeAt(0) < 128)).toBe(true);
    const words = (headers.get('subject') ?? '').split(' ');
    for (const word of words) {
      expect(word.startsWith('=?UTF-8?B?') && word.endsWith('?=')).toBe(true);
      expect(word.length).toBeLessThanOrEqual(75);
    }
    const decoded = words.map((word) => Buffer.from(word.slice(10, -2), 'base64').toString('utf-8')).join('');
    expect(decoded).toBe(unicodeSubject);
  });

  test('encodes non-ASCII display names and leaves the addresses readable', async () => {
    const { run, sent } = compose([]);
    const input = {
      to: '"Yılmaz, Ayşe" <ayse@example.com>, "Smith, Bob" <bob@example.com>',
      cc: 'Zoë <zoe@example.com>, plain@example.com',
      subject: 'Hello',
      body: 'Merhaba',
    };
    expect((await run('send_email', input)).success).toBe(true);
    const { headers, rawHeaders } = sent();
    expect([...rawHeaders].every((char) => char.charCodeAt(0) < 128)).toBe(true);
    const word = (text: string) => `=?UTF-8?B?${Buffer.from(text, 'utf-8').toString('base64')}?=`;
    expect(headers.get('to')).toBe(`${word('Yılmaz, Ayşe')} <ayse@example.com>, "Smith, Bob" <bob@example.com>`);
    expect(headers.get('cc')).toBe(`${word('Zoë')} <zoe@example.com>, plain@example.com`);
  });

  test('create_draft without thread_id still requires a recipient and subject', async () => {
    const { run, posts } = compose([]);
    const result = await run('create_draft', { subject: 'Hello', body: 'Hi' });
    expect(result.success).toBe(false);
    expect(posts).toHaveLength(0);
  });

  test('a threaded draft with no incoming message needs an explicit recipient', async () => {
    const outbound: FakeThread = {
      id: 'outbound-thread',
      messages: [{ id: 'sent-only', labelIds: ['SENT'], from: 'Owner <owner@example.com>', headers: { 'Message-ID': '<o1@example.com>' } }],
    };
    const { run, posts, sent } = compose([outbound]);
    expect((await run('create_draft', { thread_id: 'outbound-thread', body: 'Following up' })).success).toBe(false);
    expect(posts).toHaveLength(0);

    expect((await run('create_draft', { thread_id: 'outbound-thread', to: 'ada@example.com', body: 'Following up' })).success).toBe(true);
    const { headers } = sent();
    expect(headers.get('to')).toBe('ada@example.com');
    expect(headers.get('subject')).toBe('Re: subject outbound-thread');
    expect(headers.get('in-reply-to')).toBe('<o1@example.com>');
  });
});

describe('complete Gmail sync input', () => {
  const context = (checkpoint: Record<string, unknown> = {}, config: Record<string, unknown> = {}) => ({
    feedKey: 'threads', credentials: { accessToken: 'synthetic-token' }, checkpoint, config,
  });

  test('stores full text of every reply and dates the thread by its newest message', async () => {
    const connector = new GmailConnector();
    const urls: string[] = [];
    connector.createClient = () => fakeHttp([{ id: 'thread-full', messages: [
      { id: 'first', date: '2026-07-01T10:00:00Z', body: 'Original request with details past the snippet.' },
      { id: 'reply', date: '2026-07-02T11:00:00Z', body: 'The work is complete. Teşekkürler.' },
    ] }], (url) => urls.push(url));
    const result = await runSync(connector, context());
    expect(result.events[0].payload_text).toContain('Original request with details past the snippet.');
    expect(result.events[0].payload_text).toContain('The work is complete. Teşekkürler.');
    expect(result.events[0].occurred_at.toISOString()).toBe('2026-07-02T11:00:00.000Z');
    expect(new URL(urls[1]).searchParams.get('format')).toBe('minimal');
    expect(result.events[0].origin_id).toBe('thread-full');
  });

  test('honors the already-declared search scope instead of silently using INBOX', async () => {
    const connector = new GmailConnector();
    const urls: string[] = [];
    connector.createClient = () => fakeHttp([], (url) => urls.push(url));
    await runSync(connector, context({}, { query: '-in:spam -in:trash', labels: ['INBOX', 'SENT'] }));
    const query = new URL(urls[0]).searchParams.get('q');
    expect(query).toContain('-in:spam -in:trash');
    expect(query).not.toContain('label:INBOX');
  });

  test('resumes the next page without advancing past unprocessed mail', async () => {
    const connector = new GmailConnector();
    const urls: string[] = [];
    connector.createClient = () => (fakeClient({ raw: async (url: string) => {
      urls.push(url);
      const u = new URL(url);
      const id = u.pathname.match(/\/threads\/([^/]+)$/)?.[1] ?? u.pathname.match(/\/messages\/m-([^/]+)$/)?.[1];
      return { ok: true, status: 200, json: async () => id
        ? threadResource(url, toThreadResponse({ id, messages: [{ id: 'm-' + id, body: id }] }))
        : u.searchParams.get('pageToken') === 'page-two'
          ? { threads: [{ id: 'older' }] }
          : { threads: [{ id: 'newer' }], nextPageToken: 'page-two' },
      };
    } }));
    const prior = { last_sync_at: '2026-07-01T00:00:00Z' };
    const first = await runSync(connector, context(prior, { max_results: 1 }));
    expect(first.checkpoint.last_sync_at).toBeUndefined();
    expect(first.checkpoint.pending.page_token).toBe('page-two');
    expect(first.status).toBe('more');
    // A different lookback must not re-cut a window that is mid-walk: the stored
    // page token only means anything against the query it was issued for.
    const second = await runSync(connector, context(first.checkpoint, { max_results: 1, lookback_days: 1 }));
    expect(first.events.map((event) => event.origin_id)).toEqual(['newer']);
    expect(second.events.map((event) => event.origin_id)).toEqual(['older']);
    const lists = urls.filter((url) => new URL(url).pathname.endsWith('/threads')).map((url) => new URL(url));
    expect(lists[1].searchParams.get('pageToken')).toBe('page-two');
    expect(lists[1].searchParams.get('q')).toBe(lists[0].searchParams.get('q'));
    expect(new Date(second.checkpoint.last_sync_at).getTime()).toBeGreaterThan(Date.parse(prior.last_sync_at));
    expect(second.status).toBe('complete');
  });

  test('keeps an empty page with a continuation token pending', async () => {
    const connector = new GmailConnector();
    connector.createClient = () => (fakeClient({ raw: async () => ({
      ok: true, json: async () => ({ threads: [], nextPageToken: 'continue-empty' }),
    }) }));
    const prior = { last_sync_at: '2026-07-01T00:00:00Z' };
    const result = await runSync(connector, context(prior));
    expect(result.events).toEqual([]);
    expect(result.checkpoint.last_sync_at).toBeUndefined();
    expect(result.checkpoint.pending.page_token).toBe('continue-empty');
    expect(result.status).toBe('more');
  });

  test('rejects a repeated token instead of recording a completed window', async () => {
    const connector = new GmailConnector();
    connector.createClient = () => (fakeClient({ raw: async () => ({
      ok: true, json: async () => ({ threads: [], nextPageToken: 'same' }),
    }) }));
    await expect(runSync(connector, context({ schema_version: 3, scope: JSON.stringify(['label:INBOX', false]), pending: {
      query: 'after:1 before:2 (label:INBOX)',
      started_at: '2026-07-02T00:00:00Z', page_token: 'same',
    } }))).rejects.toThrow('repeated page token');
  });

  test('revisits the lookback when replacing snippet checkpoints or widening the filter', async () => {
    const connector = new GmailConnector();
    const urls: string[] = [];
    connector.createClient = () => fakeHttp([], (url) => urls.push(url));
    const old = { last_sync_at: new Date(Date.now() - 60_000).toISOString() };
    const first = await runSync(connector, context(old, { lookback_days: 30 }));
    const after = Number(new URL(urls[0]).searchParams.get('q')?.match(/after:(\d+)/)?.[1]);
    expect(after).toBeLessThan(Date.parse(old.last_sync_at) / 1000 - 29 * 86400);
    expect(first.checkpoint.schema_version).toBe(3);
    await runSync(connector, context(first.checkpoint, { query: '-in:spam -in:trash', lookback_days: 30 }));
    const widenedAfter = Number(new URL(urls[1]).searchParams.get('q')?.match(/after:(\d+)/)?.[1]);
    expect(widenedAfter).toBeLessThan(Date.parse(old.last_sync_at) / 1000 - 29 * 86400);
  });

  test('preserves a long body including actions beyond an arbitrary preview cap', async () => {
    const connector = new GmailConnector();
    const body = 'x'.repeat(200_000) + ' Please submit the signed agreement.';
    connector.createClient = () => fakeHttp([{ id: 'thread-long', messages: [{ id: 'long', body }] }]);
    const result = await runSync(connector, context());
    expect(result.events[0].payload_text).toContain(body);
  });

  test.each(['empty', 'undated'])('does not advance past malformed %s thread data', async (kind) => {
    const connector = new GmailConnector();
    connector.createClient = () => (fakeClient({ raw: async (url: string) => ({
      ok: true, status: 200, json: async () => url.includes('/threads/') || url.includes('/messages/')
        ? kind === 'empty' ? { id: kind, messages: [] }
          : threadResource(url, toThreadResponse({ id: kind, messages: [{ id: 'm', date: 'invalid-date' }] }))
        : { threads: [{ id: kind }] },
    }) }));
    await expect(runSync(connector, context())).rejects.toThrow(/Gmail returned/);
  });

  test('restarts the window when Gmail retires the stored page token', async () => {
    const connector = new GmailConnector();
    const urls: string[] = [];
    connector.createClient = () => (fakeClient({
      raw: async (url: string) => {
        urls.push(url);
        const u = new URL(url);
        const id = u.pathname.match(/\/threads\/([^/]+)$/)?.[1] ?? u.pathname.match(/\/messages\/m-([^/]+)$/)?.[1];
        if (id) return { ok: true, status: 200, json: async () => threadResource(url, toThreadResponse({ id, messages: [{ id: `m-${id}` }] })) };
        if (u.searchParams.get('pageToken') === 'retired') {
          return { ok: false, status: 400, text: async () => 'Invalid pageToken' };
        }
        return { ok: true, status: 200, json: async () => ({ threads: [{ id: 'first-page' }] }) };
      },
    }));
    const result = await runSync(
      connector,
      context({
        schema_version: 3,
        scope: JSON.stringify(['label:INBOX', false]),
        pending: { query: 'after:1 before:2 (label:INBOX)', started_at: '2026-07-02T00:00:00Z', page_token: 'retired' },
      })
    );
    // Same window, first page — not a fresh window, and not a wedged run.
    const lists = urls.filter((url) => new URL(url).pathname.endsWith('/threads'));
    expect(lists).toHaveLength(2);
    expect(new URL(lists[1]).searchParams.get('pageToken')).toBeNull();
    expect(new URL(lists[1]).searchParams.get('q')).toBe('after:1 before:2 (label:INBOX)');
    expect(result.events.map((event) => event.origin_id)).toEqual(['first-page']);
    expect(result.checkpoint.last_sync_at).toBe('2026-07-02T00:00:00Z');
    expect(result.checkpoint.pending).toBeUndefined();
  });

  test('propagates a non-cursor list failure instead of restarting the window', async () => {
    const connector = new GmailConnector();
    connector.createClient = () => (fakeClient({
      raw: async () => ({ ok: false, status: 429, text: async () => 'rate limited' }),
    }));
    await expect(
      runSync(
        connector,
        context({
          schema_version: 3,
          scope: JSON.stringify(['label:INBOX', false]),
          pending: { query: 'after:1 before:2 (label:INBOX)', started_at: '2026-07-02T00:00:00Z', page_token: 'live' },
        })
      )
    ).rejects.toThrow(/429/);
  });

  test('does not checkpoint past a failed thread fetch', async () => {
    const connector = new GmailConnector();
    connector.createClient = () => (fakeClient({ raw: async (url: string) =>
      url.includes('/threads/')
        ? { ok: false, status: 503, text: async () => 'provider unavailable' }
        : { ok: true, json: async () => ({ threads: [{ id: 'retry-me' }] }) },
    }));
    await expect(runSync(connector, context())).rejects.toThrow(/503/);
  });
});

describe('Gmail externally stored message bodies', () => {
  const BODY = 'Full body: please sign the agreement.';
  const syncContext = {
    feedKey: 'threads',
    config: {},
    checkpoint: {},
    credentials: { accessToken: 'synthetic-token' },
  };

  function setup(attachmentStatus = 200) {
    const connector = new GmailConnector();
    const urls: string[] = [];
    connector.createClient = () => (fakeClient({
      raw: async (url: string) => {
        urls.push(url);
        const attachment = url.includes('/attachments/');
        return {
          ok: !attachment || attachmentStatus === 200,
          status: attachment ? attachmentStatus : 200,
          text: async () => 'body fetch failed',
          json: async () => {
            if (attachment) return { data: Buffer.from(BODY).toString('base64url') };
            if (new URL(url).pathname.endsWith('/threads')) return { threads: [{ id: 'thread-body' }] };
            return threadResource(url, {
              id: 'thread-body',
              messages: [
                {
                  id: 'message-body',
                  internalDate: '1783558800000',
                  snippet: 'Short preview',
                  payload: {
                    mimeType: 'multipart/mixed',
                    headers: [],
                    parts: [
                      // An attached text file sits beside the body in the same
                      // container and must not be mistaken for it.
                      { mimeType: 'text/plain', filename: 'notes.txt', body: { attachmentId: 'excluded-file' } },
                      {
                        mimeType: 'multipart/alternative',
                        parts: [{ mimeType: 'text/plain', body: { attachmentId: 'body-ref', size: 43 } }],
                      },
                    ],
                  },
                },
              ],
            } as ReturnType<typeof toThreadResponse>);
          },
        };
      },
    }));
    return { connector, urls };
  }

  test.each(['sync', 'get_thread'])(
    '%s retrieves the text body reference without treating an attached file as the body',
    async (mode) => {
      const { connector, urls } = setup();
      const body =
        mode === 'sync'
          ? (await runSync(connector, syncContext)).events[0].payload_text
          : (
              await connector.execute({
                actionKey: 'get_thread',
                input: { thread_id: 'thread-body' },
                credentials: { accessToken: 'synthetic-token' },
              })
            ).output.messages[0].body;
      expect(body).toContain(BODY);
      expect(urls.filter((url) => url.includes('/attachments/'))).toEqual([
        'https://www.googleapis.com/gmail/v1/users/me/messages/message-body/attachments/body-ref',
      ]);
    }
  );

  test('a failed external body fetch cannot advance the sync checkpoint', async () => {
    const { connector } = setup(503);
    await expect(runSync(connector, syncContext)).rejects.toThrow(/503/);
  });
});

describe('Gmail empty MIME alternatives', () => {
  const html = '<p>Please confirm the delivery date.</p>';
  const context = { feedKey: 'threads', config: {}, checkpoint: {}, credentials: { accessToken: 'synthetic-token' } };

  function setup(plainBody: Record<string, unknown>, attachmentStatus = 200) {
    const connector = new GmailConnector();
    const thread = toThreadResponse({ id: 'alternatives', messages: [{ id: 'message' }] });
    const payload = {
      ...thread.messages[0].payload,
      mimeType: 'multipart/alternative',
      parts: [
        { mimeType: 'text/plain', body: plainBody },
        { mimeType: 'text/html', body: { data: Buffer.from(html).toString('base64url') } },
      ],
    };
    connector.createClient = () => (fakeClient({ raw: async (url: string) => ({
      ok: !url.includes('/attachments/') || attachmentStatus === 200,
      status: attachmentStatus,
      text: async () => 'body unavailable',
      json: async () => url.includes('/attachments/') ? { data: '' }
        : url.includes('/threads/') || url.includes('/messages/') ? threadResource(url, { ...thread, messages: [{ ...thread.messages[0], payload }] })
        : { threads: [{ id: 'alternatives' }] },
    }) }));
    return connector;
  }

  for (const mode of ['sync', 'get_thread']) {
    test.each([
      ['empty inline', { data: '', size: 0 }],
      ['absent', {}],
      ['whitespace', { data: Buffer.from(' \r\n').toString('base64url') }],
      ['empty external', { attachmentId: 'empty-body', size: 0 }],
    ] as const)(`${mode} falls back to HTML for %s plain text`, async (_name, body) => {
      const connector = setup(body);
      const text = mode === 'sync'
        ? (await runSync(connector, context)).events[0].payload_text
        : (await connector.execute({ actionKey: 'get_thread', input: { thread_id: 'alternatives' }, credentials: context.credentials })).output.messages[0].body;
      expect(text).toContain(mode === 'sync' ? 'Please confirm the delivery date.' : html);
    });
  }

  test.each([
    ['missing nonempty body', { size: 12 }, 200],
    ['unavailable external body', { attachmentId: 'unavailable', size: 12 }, 503],
    ['empty external response for nonempty body', { attachmentId: 'nonempty', size: 12 }, 200],
  ] as const)('does not checkpoint past a %s despite a readable HTML alternative', async (_name, body, status) => {
    await expect(runSync(setup(body, status), context)).rejects.toThrow(/body/);
  });
});

describe('Gmail multipart body sections', () => {
  const context = { feedKey: 'threads', config: {}, checkpoint: {}, credentials: { accessToken: 'synthetic-token' } };
  const inline = (mimeType: string, text: string) => ({
    mimeType, body: { data: Buffer.from(text).toString('base64url') },
  });

  function setup(externalStatus = 200) {
    const connector = new GmailConnector();
    const urls: string[] = [];
    const thread = toThreadResponse({ id: 'mixed-body', messages: [{ id: 'mixed-message' }] });
    const payload = {
      ...thread.messages[0].payload,
      mimeType: 'multipart/mixed',
      parts: [
        {
          mimeType: 'multipart/alternative',
          parts: [inline('text/html', '<p>HTML duplicate</p>'), inline('text/plain', 'Opening section.')],
        },
        {
          mimeType: 'multipart/alternative',
          parts: [inline('text/plain', ''), inline('text/html', '<p>HTML-only middle section.</p>')],
        },
        { mimeType: 'text/plain', body: { attachmentId: 'inline-tail' } },
        { mimeType: 'text/plain', headers: [{ name: 'Content-Disposition', value: 'attachment' }], body: { attachmentId: 'excluded' } },
      ],
    };
    connector.createClient = () => (fakeClient({ raw: async (url: string) => {
      urls.push(url);
      return {
        ok: !url.includes('/attachments/') || externalStatus === 200,
        status: externalStatus,
        text: async () => 'body unavailable',
        json: async () => url.includes('/attachments/') ? { data: Buffer.from('Please sign the final section.').toString('base64url') }
          : url.includes('/threads/') || url.includes('/messages/') ? threadResource(url, { ...thread, messages: [{ ...thread.messages[0], payload }] })
          : { threads: [{ id: thread.id }] },
      };
    } }));
    return { connector, urls };
  }

  test.each(['sync', 'get_thread'])('%s retains every inline section without duplicating alternatives', async (mode) => {
    const { connector, urls } = setup();
    const body = mode === 'sync'
      ? (await runSync(connector, context)).events[0].payload_text
      : (await connector.execute({ actionKey: 'get_thread', input: { thread_id: 'mixed-body' }, credentials: context.credentials })).output.messages[0].body;
    expect(body).toContain(mode === 'sync'
      ? 'Opening section.\n\nHTML-only middle section.\n\nPlease sign the final section.'
      : 'Opening section.\n\n<p>HTML-only middle section.</p>\n\nPlease sign the final section.');
    expect(body).not.toContain('HTML duplicate');
    expect(urls.filter((url) => url.includes('/attachments/'))).toEqual([
      'https://www.googleapis.com/gmail/v1/users/me/messages/mixed-message/attachments/inline-tail',
    ]);
  });

  test('does not checkpoint past a failed later inline section', async () => {
    await expect(runSync(setup(503).connector, context)).rejects.toThrow(/503/);
  });
});

describe('Gmail MIME syntax', () => {
  const context = { feedKey: 'threads', config: {}, checkpoint: {}, credentials: { accessToken: 'synthetic-token' } };
  const inline = (mimeType: string, text: string) => ({
    mimeType, body: { data: Buffer.from(text).toString('base64url') },
  });

  for (const mode of ['sync', 'get_thread']) {
    test.each([
      ['plain body', inline('TEXT/PLAIN', 'Complete body.')],
      ['HTML body', inline('Text/Html', 'Complete body.')],
      ['alternative preference', {
        mimeType: 'Multipart/Alternative',
        parts: [inline('text/html', 'Unwanted duplicate.'), inline('TEXT/PLAIN', 'Complete body.')],
      }],
      ['attachment whitespace', {
        mimeType: 'multipart/mixed',
        parts: [
          inline('text/plain', 'Complete body.'),
          { ...inline('text/plain', 'Unwanted attachment.'), headers: [{ name: 'Content-Disposition', value: ' ATTACHMENT \r\n\t; size=20' }] },
        ],
      }],
      ['named inline body', {
        ...inline('text/plain', 'Complete body.'),
        filename: 'body.txt',
        headers: [{ name: 'Content-Disposition', value: 'INLINE; filename="body.txt"' }],
      }],
      ['named inline multipart', {
        mimeType: 'multipart/mixed', filename: 'body.mime',
        headers: [{ name: 'Content-Disposition', value: 'inline; filename="body.mime"' }],
        parts: [inline('text/plain', 'Complete body.')],
      }],
      ['unknown attachment disposition', {
        mimeType: 'multipart/mixed',
        parts: [
          inline('text/plain', 'Complete body.'),
          { ...inline('text/plain', 'Unwanted attachment.'), headers: [{ name: 'Content-Disposition', value: 'x-archive' }] },
        ],
      }],
    ])(`${mode} handles valid MIME syntax in %s`, async (_name, payload) => {
      const connector = new GmailConnector();
      const thread = toThreadResponse({ id: 'mime-thread', messages: [{ id: 'mime-message' }] });
      connector.createClient = () => (fakeClient({ raw: async (url: string) => ({
        ok: true,
        json: async () => url.includes('/threads/') || url.includes('/messages/')
          ? threadResource(url, { ...thread, messages: [{ ...thread.messages[0], payload }] })
          : { threads: [{ id: thread.id }] },
      }) }));
      const body = mode === 'sync'
        ? (await runSync(connector, context)).events[0].payload_text
        : (await connector.execute({ actionKey: 'get_thread', input: { thread_id: thread.id }, credentials: context.credentials })).output.messages[0].body;
      expect(body).toContain('Complete body.');
      expect(body).not.toContain('Unwanted');
    });
  }
});

describe('Gmail poison-thread quarantine', () => {
  test.each([false, true])('quarantines an undecodable thread and completes the window (poison first: %s)', async (poisonFirst) => {
    const connector = new GmailConnector();
    const good = toThreadResponse({ id: 'good-thread', messages: [
      { id: 'good-message', body: 'A perfectly readable body.' },
    ] });
    const poison = toThreadResponse({ id: 'poison-thread', messages: [
      { id: 'readable-message', body: 'Do not emit a partial thread.' },
      { id: 'poison-message', date: '2026-07-02T10:00:00Z' },
    ] });
    const bytes = Buffer.from([0x1b, 0x24, 0x42, 0xff, 0xfe, 0x1b, 0x28, 0x42]);
    poison.messages[1].payload = {
      mimeType: 'text/plain',
      headers: [{ name: 'Content-Type', value: 'text/plain; charset=iso-2022-jp' }],
      body: { data: bytes.toString('base64url') },
    };
    const threads = poisonFirst ? [poison, good] : [good, poison];
    const urls: string[] = [];
    connector.createClient = () => (fakeClient({ raw: async (url: string) => {
      urls.push(url);
      const id = new URL(url).pathname.match(/\/threads\/([^/]+)$/)?.[1];
      const messageId = new URL(url).pathname.match(/\/messages\/([^/]+)$/)?.[1];
      const thread = threads.find(thread => id ? thread.id === id : thread.messages.some(message => message.id === messageId));
      return { ok: true, status: 200, json: async () => thread
        ? threadResource(url, thread)
        : { threads: threads.map((thread) => ({ id: thread.id })) },
      };
    } }));
    const checkpoint = {
      schema_version: 3,
      scope: JSON.stringify(['label:INBOX', false]),
      last_sync_at: '2026-07-01T00:00:00Z',
    };
    const result = await runSync(connector, {
      feedKey: 'threads', config: {}, checkpoint,
      credentials: { accessToken: 'synthetic-token' },
    });

    expect(result.events.map((event: { origin_id: string }) => event.origin_id)).toEqual(['good-thread']);
    expect(result.events[0].payload_text).toContain('A perfectly readable body.');
    expect(result.checkpoint.skipped_threads).toEqual({
      'poison-thread': { message_id: 'poison-message', error: expect.stringContaining('iso-2022-jp') },
    });
    expect(Date.parse(result.checkpoint.last_sync_at)).toBeGreaterThan(Date.parse(checkpoint.last_sync_at));
    expect(result.checkpoint.pending).toBeUndefined();
    expect(result.metadata.items_skipped).toBe(1);
    expect(urls).toHaveLength(6);
    expect(checkpoint).not.toHaveProperty('skipped_threads');

    // Rewalking the boundary deduplicates diagnostics without mutating state.
    const context = { feedKey: 'threads', config: {}, credentials: { accessToken: 'synthetic-token' } };
    const replay = await runSync(connector, { ...context, checkpoint: result.checkpoint });
    expect(replay.checkpoint.skipped_threads).toEqual(result.checkpoint.skipped_threads);

    // A capped window records the poison but cannot advance past unread pages.
    const capped = fakeHttp([
      { id: 'poison-thread', messages: [] },
      { id: 'good-thread', messages: [] },
    ]);
    const original = connector.createClient();
    connector.createClient = () => (fakeClient({ raw: (url: string) => new URL(url).pathname.endsWith('/threads')
      ? capped.raw(url) : original.raw(url),
    }));
    const first = await runSync(connector, { ...context, config: { max_results: 1 }, checkpoint });
    expect(first.events).toEqual([]);
    expect(first.checkpoint.last_sync_at).toBe(checkpoint.last_sync_at);
    expect(first.checkpoint.skipped_threads).toEqual(result.checkpoint.skipped_threads);
    expect(first.checkpoint.pending.page_token).toBe('1');
    const second = await runSync(connector, { ...context, config: { max_results: 1 }, checkpoint: first.checkpoint });
    expect(second.events.map((event: { origin_id: string }) => event.origin_id)).toEqual(['good-thread']);
    expect(second.checkpoint.last_sync_at).toBe(first.checkpoint.pending.started_at);
    expect(second.checkpoint.pending).toBeUndefined();
    expect(second.checkpoint.skipped_threads).toEqual(first.checkpoint.skipped_threads);

    connector.createClient = () => fakeHttp([]);
    const empty = await runSync(connector, { ...context, checkpoint: second.checkpoint });
    expect(empty.checkpoint.skipped_threads).toEqual(result.checkpoint.skipped_threads);
    connector.createClient = () => fakeHttp([{ id: 'poison-thread', messages: [{ id: 'poison-message', body: 'Repaired body.' }] }]);
    const repaired = await runSync(connector, { ...context, checkpoint: empty.checkpoint });
    expect(repaired.events[0].origin_id).toBe('poison-thread');
    expect(repaired.checkpoint.skipped_threads).toBeUndefined();
    expect(empty.checkpoint.skipped_threads).toEqual(result.checkpoint.skipped_threads);
  });
});

describe('Gmail MIME body charset', () => {
  const context = { feedKey: 'threads', config: {}, checkpoint: {}, credentials: { accessToken: 'synthetic-token' } };

  function setup(bytes: Buffer, contentType: string | undefined, external: boolean) {
    const connector = new GmailConnector();
    const thread = toThreadResponse({ id: 'encoded-thread', messages: [{ id: 'encoded-message' }] });
    const payload = {
      mimeType: 'text/plain',
      headers: contentType ? [{ name: 'cOnTeNt-TyPe', value: contentType }] : [],
      body: external ? { attachmentId: 'encoded-body', size: bytes.length }
        : { data: bytes.toString('base64url'), size: bytes.length },
    };
    connector.createClient = () => (fakeClient({ raw: async (url: string) => ({
      ok: true,
      json: async () => url.includes('/attachments/') ? { data: bytes.toString('base64url') }
        : url.includes('/threads/') || url.includes('/messages/') ? threadResource(url, { ...thread, messages: [{ ...thread.messages[0], payload }] })
        : { threads: [{ id: thread.id }] },
    }) }));
    return connector;
  }

  for (const external of [false, true]) {
    for (const mode of ['sync', 'get_thread']) {
      test.each([
        ['Latin-1', Buffer.from('café à Noël', 'latin1'), 'text/plain; CHARSET="ISO-8859-1"', 'café à Noël'],
        ['default UTF-8', Buffer.from('İstanbul — teşekkürler'), undefined, 'İstanbul — teşekkürler'],
      ] as const)(`${mode} decodes %s ${external ? 'external' : 'inline'} bytes`, async (_name, bytes, contentType, expected) => {
        const connector = setup(bytes, contentType, external);
        const body = mode === 'sync'
          ? (await runSync(connector, context)).events[0].payload_text
          : (await connector.execute({ actionKey: 'get_thread', input: { thread_id: 'encoded-thread' }, credentials: context.credentials })).output.messages[0].body;
        expect(body).toContain(expected);
        expect(body).not.toContain('\uFFFD');
      });
    }
    test.each([
      ['invalid UTF-8', Buffer.from([0xc3, 0x28]), 'text/plain; charset=utf-8'],
      ['unsupported charset', Buffer.from('body'), 'text/plain; charset=unknown-charset'],
    ] as const)(`quarantines %s ${external ? 'external' : 'inline'} bytes without persisting corrupt content`, async (_name, bytes, contentType) => {
      const connector = setup(bytes, contentType, external);
      const result = await runSync(connector, context);
      expect(result.events).toEqual([]);
      expect(result.checkpoint.skipped_threads).toEqual({
        'encoded-thread': { message_id: 'encoded-message', error: expect.stringContaining('Gmail body decode') },
      });
      expect(result.checkpoint.last_sync_at).toBeDefined();
      const read = await connector.execute({ actionKey: 'get_thread', input: { thread_id: 'encoded-thread' }, credentials: context.credentials });
      expect(read.success).toBe(false);
      expect(read.error).toContain('Gmail body decode');
    });
  }
});

describe('Gmail readable HTML sync bodies', () => {
  const context = { feedKey: 'threads', config: {}, checkpoint: {}, credentials: { accessToken: 'synthetic-token' } };
  const html = `<html><head><style>${'.layout { color: red; }'.repeat(5000)}</style><title>Layout title</title></head><body>
    <script>trackingCode()</script><template>templateOnly</template>
    <h2>Delivery &amp; payment</h2><p>Confirm café delivery by Friday.</p>
    <table><tr><th>Item</th><th>Amount</th></tr><tr><td>Order 42</td><td>42 TL</td></tr></table>
    <p><a href="https://example.com/confirm?order=42&amp;view=full">Confirm order</a></p>
    <blockquote><p>Earlier reply: address approved.</p></blockquote>
    <img src="https://tracking.example.com/pixel" alt="Invoice attached">
    <img src="data:image/png;base64,unneeded">
    <pre><code>line one\n  line two</code></pre>
    <p>Please submit the signed agreement at the end.</p></body></html>`;

  function setup(external = false) {
    const connector = new GmailConnector();
    const thread = toThreadResponse({ id: 'html-thread', messages: [
      { id: 'later', body: 'I have confirmed the order.', date: '2026-07-02T10:00:00Z' },
      { id: 'earlier', date: '2026-07-01T10:00:00Z' },
    ] });
    thread.messages[1].payload = {
      ...thread.messages[1].payload, mimeType: 'text/html',
      body: external ? { attachmentId: 'html-body' } : { data: Buffer.from(html).toString('base64url') },
    };
    const urls: string[] = [];
    connector.createClient = () => (fakeClient({ raw: async (url: string) => {
      urls.push(url);
      return { ok: true, status: 200, json: async () => url.includes('/attachments/')
        ? { data: Buffer.from(html).toString('base64url') }
        : url.includes('/threads/') || url.includes('/messages/') ? threadResource(url, thread) : { threads: [{ id: thread.id }] } };
    } }));
    return { connector, urls };
  }

  test.each([false, true])('stores readable complete HTML content (external body: %s)', async (external) => {
    const { connector } = setup(external);
    const result = await runSync(connector, context);
    const text = result.events[0].payload_text;
    expect(text).not.toMatch(/<style>|\.layout|trackingCode|templateOnly|Layout title|tracking\.example|data:image/);
    expect(text).toContain('Delivery & payment');
    expect(text).toContain('Confirm café delivery by Friday.');
    expect(text).toContain('Item | Amount');
    expect(text).toContain('Order 42 | 42 TL');
    expect(text).toContain('[Confirm order](https://example.com/confirm?order=42&view=full)');
    expect(text).toContain('> Earlier reply: address approved.');
    expect(text).toContain('Invoice attached');
    expect(text).toContain('line one\n  line two');
    expect(text).toContain('Please submit the signed agreement at the end.');
    expect(text.indexOf('Message: earlier')).toBeLessThan(text.indexOf('Message: later'));
    expect(text).toContain('\n\n---\n\nMessage: later');
    expect(text).toContain('I have confirmed the order.');
    expect(text.length).toBeLessThan(1000);
    expect(result.events[0].origin_id).toBe('html-thread');
  });

  test('keeps the get_thread operation body in its original representation', async () => {
    const { connector } = setup();
    const result = await connector.execute({ actionKey: 'get_thread', input: { thread_id: 'html-thread' }, credentials: context.credentials });
    expect(result.output.messages.find((message: { id: string }) => message.id === 'earlier').body).toBe(html);
  });

  test('does not checkpoint past a body conversion failure', async () => {
    const { connector } = setup();
    connector.emailBodyConverter.turndown = () => { throw new Error('synthetic conversion failure'); };
    await expect(runSync(connector, context)).rejects.toThrow('synthetic conversion failure');
  });

  test('revisits stored HTML on upgrade without changing thread identity', async () => {
    const { connector, urls } = setup();
    const previous = { schema_version: 2, scope: JSON.stringify(['label:INBOX', false]), last_sync_at: new Date(Date.now() - 60_000).toISOString() };
    const result = await runSync(connector, { ...context, config: { lookback_days: 30 }, checkpoint: previous });
    const after = Number(new URL(urls[0]).searchParams.get('q')?.match(/after:(\d+)/)?.[1]);
    expect(after).toBeLessThan(Date.parse(previous.last_sync_at) / 1000 - 29 * 86400);
    expect(result.checkpoint.schema_version).toBe(3);
    expect(result.events[0].origin_id).toBe('html-thread');
  });
});

describe('Gmail attachment download', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const CSV = 'id,total\n1,42\n';

  /**
   * Serves a thread whose message carries two attachments — a binary one and a
   * text one — plus the attachments endpoint that returns their base64url
   * bytes. `attachmentBody` overrides the envelope to stage the refusals.
   */
  function setup(attachmentBody?: (id: string) => Record<string, unknown>) {
    const connector = new GmailConnector();
    const urls: string[] = [];
    connector.createClient = () => (fakeClient({
      raw: async (url: string) => {
        urls.push(url);
        const attachmentMatch = url.match(/\/attachments\/([^/?]+)/);
        return {
          ok: true,
          status: 200,
          text: async () => '',
          json: async () => {
            if (attachmentMatch) {
              const id = attachmentMatch[1];
              if (attachmentBody) return attachmentBody(id);
              const bytes = id === 'att-csv' ? Buffer.from(CSV) : PNG;
              return { data: bytes.toString('base64url'), size: bytes.length };
            }
            return threadResource(url, {
              id: 'thread-att',
              messages: [
                {
                  id: 'message-att',
                  internalDate: '1783558800000',
                  snippet: 'Invoice attached',
                  payload: {
                    mimeType: 'multipart/mixed',
                    headers: [],
                    parts: [
                      { mimeType: 'text/plain', body: { data: Buffer.from('See attached.').toString('base64url'), size: 13 } },
                      { mimeType: 'image/png', filename: 'logo.png', body: { attachmentId: 'att-png', size: PNG.length } },
                      { mimeType: 'text/csv', filename: 'rows.csv', body: { attachmentId: 'att-csv', size: CSV.length } },
                    ],
                  },
                },
              ],
            } as ReturnType<typeof toThreadResponse>);
          },
        };
      },
    }));
    const download = (input: Record<string, unknown>) =>
      connector.execute({
        actionKey: 'download_attachment',
        input,
        credentials: { accessToken: 'synthetic-token' },
      });
    return { connector, urls, download };
  }

  test('get_thread names every attachment so one can be downloaded', async () => {
    const { connector } = setup();
    const result = await connector.execute({
      actionKey: 'get_thread',
      input: { thread_id: 'thread-att' },
      credentials: { accessToken: 'synthetic-token' },
    });
    expect(result.output.messages[0].attachments).toEqual([
      { attachment_id: 'att-png', filename: 'logo.png', mime_type: 'image/png', size_bytes: PNG.length },
      { attachment_id: 'att-csv', filename: 'rows.csv', mime_type: 'text/csv', size_bytes: CSV.length },
    ]);
  });

  test('a binary attachment is published whole and not inlined', async () => {
    const { download, urls } = setup();
    const result = await download({
      message_id: 'message-att',
      attachment_id: 'att-png',
      filename: 'logo.png',
      mime_type: 'image/png',
    });

    expect(result.success).toBe(true);
    expect(urls).toContain(
      'https://www.googleapis.com/gmail/v1/users/me/messages/message-att/attachments/att-png'
    );
    const [attachment] = result.output.attachments;
    // Byte-identical: the artifact a device downloads must be the file itself.
    expect(Buffer.from(attachment.data, 'base64')).toEqual(PNG);
    expect(attachment.filename).toBe('logo.png');
    expect(result.output).not.toHaveProperty('content');
  });

  test('a text attachment is attached AND inlined', async () => {
    const { download } = setup();
    const result = await download({
      message_id: 'message-att',
      attachment_id: 'att-csv',
      filename: 'rows.csv',
      mime_type: 'text/csv',
    });

    expect(result.output.content).toBe(CSV);
    expect(result.output.content_truncated).toBe(false);
    expect(Buffer.from(result.output.attachments[0].data, 'base64').toString()).toBe(CSV);
  });

  test('missing identifiers are refused before any request', async () => {
    const { download, urls } = setup();
    expect((await download({ attachment_id: 'att-png' })).error).toContain('message_id');
    expect((await download({ message_id: 'message-att' })).error).toContain('attachment_id');
    expect(urls).toHaveLength(0);
  });

  // The declared size is refused before decoding, so the decoded bytes and the
  // base64 copy re-encoded for the attachment never join the string in memory.
  test('an oversized attachment is refused on its declared size', async () => {
    const { download } = setup(() => ({ data: 'AAAA', size: 64 * 1024 * 1024 }));
    const result = await download({ message_id: 'message-att', attachment_id: 'att-png' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('download limit');
  });

  test('an empty attachment is an error, not a zero-byte artifact', async () => {
    const { download } = setup(() => ({ data: '', size: 0 }));
    const result = await download({ message_id: 'message-att', attachment_id: 'att-png' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('no data');
  });

  test('names default when the caller does not pass them', async () => {
    const { download } = setup();
    const result = await download({ message_id: 'message-att', attachment_id: 'att-png' });
    expect(result.output.attachments[0].filename).toBe('att-png');
    expect(result.output.attachments[0].mime_type).toBe('application/octet-stream');
  });

  test('the thread feed lists each file attachment to open from Gmail, never inline images', async () => {
    const part = (
      mimeType: string,
      filename: string,
      attachmentId: string,
      headers: Array<{ name: string; value: string }> = []
    ) => ({ mimeType, filename, headers, body: { attachmentId, size: 2048 } });
    const thread = {
      id: 'thread-files',
      historyId: '1',
      messages: [
        {
          id: 'message-one',
          threadId: 'thread-files',
          internalDate: '1783558800000',
          snippet: 'Invoice attached',
          payload: {
            mimeType: 'multipart/mixed',
            headers: [{ name: 'Subject', value: 'Invoice' }],
            parts: [
              {
                mimeType: 'multipart/related',
                parts: [
                  { mimeType: 'text/html', body: { data: Buffer.from('<p>Hi</p>').toString('base64url'), size: 9 } },
                  // A signature image the HTML body embeds is not a file.
                  part('image/png', 'signature.png', 'att-signature', [
                    { name: 'Content-ID', value: '<signature@example.com>' },
                    { name: 'Content-Disposition', value: 'inline; filename="signature.png"' },
                  ]),
                  part('image/gif', 'spacer.gif', 'att-spacer', [
                    { name: 'Content-ID', value: '<spacer@example.com>' },
                  ]),
                ],
              },
              // Gmail stamps a Content-ID on ordinary attachments too.
              part('application/pdf', 'invoice.pdf', 'att-invoice', [
                { name: 'Content-Disposition', value: 'attachment; filename="invoice.pdf"' },
                { name: 'Content-ID', value: '<f_invoice>' },
              ]),
            ],
          },
        },
        {
          id: 'message-two',
          threadId: 'thread-files',
          internalDate: '1783562400000',
          snippet: 'Photo',
          payload: {
            mimeType: 'multipart/mixed',
            headers: [],
            parts: [
              { mimeType: 'text/plain', body: { data: Buffer.from('Photo.').toString('base64url'), size: 6 } },
              // Some clients send a dropped-in PDF inline; it is still a file.
              part('application/pdf', 'scan.pdf', 'att-scan', [
                { name: 'Content-Disposition', value: 'inline; filename="scan.pdf"' },
              ]),
              part('IMAGE/JPEG', 'photo.jpg', 'att-photo'),
            ],
          },
        },
      ],
    };
    const plainThread = {
      id: 'thread-plain',
      historyId: '1',
      messages: [{
        id: 'message-plain',
        threadId: 'thread-plain',
        internalDate: '1783558800000',
        snippet: 'No files',
        payload: { mimeType: 'text/plain', headers: [], body: { data: Buffer.from('Hi').toString('base64url'), size: 2 } },
      }],
    };
    const byId = new Map([[thread.id, thread], [plainThread.id, plainThread]]);
    let current = thread;
    const connector = new GmailConnector();
    connector.createClient = () => (fakeClient({
      raw: async (url: string) => {
        const path = new URL(url).pathname;
        const threadId = path.match(/\/threads\/([^/]+)$/)?.[1];
        if (threadId) current = byId.get(threadId) ?? thread;
        const body = path.endsWith('/threads')
          ? { threads: [...byId.keys()].map((id) => ({ id, historyId: '1', snippet: 's' })) }
          : threadResource(url, current as ReturnType<typeof toThreadResponse>);
        return { ok: true, status: 200, text: async () => '', json: async () => body };
      },
    }));

    const result = await runSync(connector, {
      feedKey: 'threads',
      config: {},
      credentials: { accessToken: 'synthetic-token' },
      checkpoint: {},
    });
    const events = result.events as Array<{ origin_id: string; attachments?: unknown[] }>;
    const open = (messageId: string, attachmentId: string, filename: string, mimeType: string) => ({
      operation: 'download_attachment',
      input: { message_id: messageId, attachment_id: attachmentId, filename, mime_type: mimeType },
    });

    expect(events.find((event) => event.origin_id === 'thread-files')?.attachments).toEqual([
      {
        kind: 'file',
        filename: 'invoice.pdf',
        mime_type: 'application/pdf',
        size_bytes: 2048,
        open: open('message-one', 'att-invoice', 'invoice.pdf', 'application/pdf'),
      },
      {
        kind: 'file',
        filename: 'scan.pdf',
        mime_type: 'application/pdf',
        size_bytes: 2048,
        open: open('message-two', 'att-scan', 'scan.pdf', 'application/pdf'),
      },
      {
        kind: 'image',
        filename: 'photo.jpg',
        mime_type: 'image/jpeg',
        size_bytes: 2048,
        open: open('message-two', 'att-photo', 'photo.jpg', 'image/jpeg'),
      },
    ]);
    // No files, no attachment list: the row stays what it was before.
    expect(events.find((event) => event.origin_id === 'thread-plain')).not.toHaveProperty('attachments');
  });
});

describe('Gmail threads larger than the per-response transport cap', () => {
  const credentials = { accessToken: 'synthetic-token' };
  const context = { feedKey: 'threads', config: {}, checkpoint: {}, credentials };

  function setup(messageFailure?: number | 'oversized') {
    const connector = new GmailConnector();
    const thread = toThreadResponse({ id: 'large-thread', messages: Array.from({ length: 18 }, (_, i) => ({
      id: `large-message-${i}`, body: 'x'.repeat(750_000) + `END-${i}`,
    })) });
    const urls: string[] = [];
    connector.createClient = () => (fakeClient({ raw: async (url: string) => {
      urls.push(url);
      const parsed = new URL(url);
      const messageId = parsed.pathname.match(/\/messages\/([^/]+)$/)?.[1];
      if (messageId === 'large-message-17' && messageFailure) {
        if (messageFailure === 'oversized') throw new Error('fetch response body exceeded the 16777216-byte cap');
        return { ok: false, status: messageFailure, text: async () => 'synthetic provider failure' };
      }
      const body = messageId ? thread.messages.find(message => message.id === messageId)
        : parsed.pathname.endsWith('/threads/large-thread')
          ? parsed.searchParams.get('format') === 'minimal'
            ? { id: thread.id, historyId: thread.historyId, messages: thread.messages.map(({ id }) => ({ id })) }
            : thread
          : { threads: [{ id: thread.id }] };
      if (Buffer.byteLength(JSON.stringify(body)) > 16 * 1024 * 1024) {
        throw new Error('fetch response body exceeded the 16777216-byte cap');
      }
      return { ok: true, status: 200, json: async () => body };
    } }));
    return { connector, urls };
  }

  test.each(['sync', 'get_thread'])('%s reads every message without a combined full-thread response', async mode => {
    const { connector, urls } = setup();
    const output = mode === 'sync'
      ? (await runSync(connector, context)).events[0].payload_text
      : (await connector.execute({ actionKey: 'get_thread', input: { thread_id: 'large-thread' }, credentials })).output.messages.map((m: { body: string }) => m.body).join('\n');
    for (let i = 0; i < 18; i++) expect(output).toContain(`END-${i}`);
    const indexUrl = new URL(urls.find(url => url.includes('/threads/large-thread'))!);
    expect(indexUrl.searchParams.get('format')).toBe('minimal');
    expect(indexUrl.searchParams.get('fields')).toBe('id,historyId,messages(id)');
    expect(urls.filter(url => /\/messages\/[^/]+\?format=full$/.test(url))).toHaveLength(18);
  });

  test.each([404, 503, 'oversized'] as const)('does not checkpoint an incomplete thread after message failure %s', async failure => {
    const { connector } = setup(failure);
    const commit = mock(async () => {});
    await expect(runSync(connector, { ...context, commit })).rejects.toThrow(failure === 'oversized' ? 'cap' : String(failure));
    expect(commit).not.toHaveBeenCalled();
  });

  test.each([404, 503] as const)('get_thread fails with the upstream status after message failure %s', async failure => {
    const { connector } = setup(failure);
    // Thrown, not returned: the runtime classifies the run by this status.
    await expect(
      connector.execute({ actionKey: 'get_thread', input: { thread_id: 'large-thread' }, credentials })
    ).rejects.toMatchObject({ name: 'HttpStatusError', status: failure });
  });

  test('get_thread refuses partial output after an oversized message', async () => {
    const { connector } = setup('oversized');
    const result = await connector.execute({ actionKey: 'get_thread', input: { thread_id: 'large-thread' }, credentials });
    expect(result.success).toBe(false);
    expect(result.error).toContain('cap');
    expect(result.output).toBeUndefined();
  });

  test.each([
    ['wrong thread index', { id: 'another-thread', messages: [{ id: 'message' }] }, {}],
    ['missing message id', { id: 'thread', messages: [{}] }, {}],
    ['duplicate message id', { id: 'thread', messages: [{ id: 'message' }, { id: 'message' }] }, {}],
    ['wrong message id', { id: 'thread', messages: [{ id: 'message' }] }, { id: 'another-message', threadId: 'thread', payload: {} }],
    ['wrong message thread', { id: 'thread', messages: [{ id: 'message' }] }, { id: 'message', threadId: 'another-thread', payload: {} }],
    ['missing payload', { id: 'thread', messages: [{ id: 'message' }] }, { id: 'message', threadId: 'thread' }],
  ])('does not commit malformed provider data: %s', async (_kind, index, message) => {
    const connector = new GmailConnector();
    connector.createClient = () => (fakeClient({ raw: async (url: string) => ({
      ok: true, status: 200, json: async () => url.includes('/messages/') ? message
        : url.includes('/threads/') ? index : { threads: [{ id: 'thread' }] },
    }) }));
    const commit = mock(async () => {});
    await expect(runSync(connector, { ...context, commit })).rejects.toThrow('Gmail returned');
    expect(commit).not.toHaveBeenCalled();
  });

  test('bounds in-flight message reads and preserves index order when they complete out of order', async () => {
    const connector = new GmailConnector();
    const thread = toThreadResponse({ id: 'concurrent-thread', messages: Array.from({ length: 9 }, (_, i) => ({ id: `message-${i}` })) });
    let active = 0;
    let peak = 0;
    const completed: string[] = [];
    const pending: Array<() => void> = [];
    connector.createClient = () => (fakeClient({ raw: async (url: string) => {
      const body = threadResource(url, thread);
      if (url.includes('/messages/')) {
        active++;
        peak = Math.max(peak, active);
        const id = new URL(url).pathname.split('/').pop() ?? '';
        await new Promise<void>(resolve => {
          pending.push(resolve);
          queueMicrotask(() => {
            for (const release of pending.splice(0).reverse()) release();
          });
        });
        completed.push(id);
        active--;
      }
      return { ok: true, status: 200, json: async () => body };
    } }));
    const result = await connector.execute({ actionKey: 'get_thread', input: { thread_id: thread.id }, credentials });
    expect(result.success).toBe(true);
    const ids = thread.messages.map(message => message.id);
    expect(result.output.messages.map((message: { id: string }) => message.id)).toEqual(ids);
    expect(completed).not.toEqual(ids);
    expect(peak).toBe(4);
    expect(active).toBe(0);
  });
});
