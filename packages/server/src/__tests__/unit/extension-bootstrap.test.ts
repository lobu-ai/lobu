import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'bun:test';
import { TOKEN_DERIVED_SESSION_USER_AGENT, tokenDerivedSessionUserAgent } from '../../auth/oauth/scopes';

const routes = readFileSync(new URL('../../auth/routes.ts', import.meta.url), 'utf8');
const start = routes.indexOf("credentialRoutes.get('/extension-bootstrap'");
let html = '';
runInNewContext(routes.slice(start, routes.indexOf('\n/**', start)), {
  TOKEN_DERIVED_SESSION_USER_AGENT,
  credentialRoutes: { get: (_path: string, handler: Function) => handler({ header() {}, html(value: string) { html = value; } }) },
});
const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];

function harness(hash = '#token=synthetic-token&worker=synthetic-worker', postMessageThrows = false) {
  const requests: Array<{ url: string; resolve: (value: unknown) => void; reject: (error: Error) => void; options: RequestInit }> = [];
  const timers = new Map<number, () => void>();
  const paragraphs = [{ textContent: '' }, { textContent: '' }];
  const buttons: Record<string, { onclick?: () => void; remove: () => void }> = {};
  const body = {
    textContent: '', markup: '',
    set innerHTML(value: string) {
      this.markup = value;
      for (const id of ['owl-retry', 'owl-settings']) {
        if (value.includes(id)) buttons[id] = { remove: () => { delete buttons[id]; } };
      }
    },
  };
  const redirects: string[] = [];
  // What an earlier sign-in of this panel left behind.
  const storage = new Map([['owletto.session_token', 'earlier-session']]);
  const posted: unknown[] = [];
  const delays = new Map<number, number>();
  type Listener = (event: { source?: unknown; data?: unknown }) => void;
  const listenersByType = new Map<string, Set<Listener>>();
  const listenersOf = (type: string) => {
    if (!listenersByType.has(type)) listenersByType.set(type, new Set());
    return listenersByType.get(type)!;
  };
  const listeners = listenersOf('message');
  const location = { hash, pathname: '/api/extension-bootstrap', replace: (url: string) => redirects.push(url) };
  let fragmentCleared = false;
  let timerId = 0;
  const parent = { postMessage(data: unknown) {
    if (postMessageThrows) throw new Error('parent unavailable');
    posted.push(data);
  } };
  // What the side panel (or anything else) posts into this frame.
  const receive = (source: unknown, data: unknown) => { for (const listener of [...listeners]) listener({ source, data }); };
  // The panel re-pointing this frame at a new credential: only the fragment
  // changes, so the browser fires hashchange instead of reloading.
  const navigateFragment = (next: string) => {
    location.hash = next;
    for (const listener of [...listenersOf('hashchange')]) listener({});
  };
  runInNewContext(script, {
    URLSearchParams, AbortController,
    location,
    history: { replaceState() { fragmentCleared = true; location.hash = ''; } },
    document: { body, querySelectorAll: () => paragraphs, getElementById: (id: string) => buttons[id] },
    sessionStorage: {
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
    },
    setTimeout(callback: () => void, ms: number) {
      const id = ++timerId;
      delays.set(id, ms);
      timers.set(id, () => { timers.delete(id); callback(); });
      return id;
    },
    clearTimeout(id: number) { timers.delete(id); },
    window: {
      parent,
      addEventListener: (type: string, listener: Listener) => listenersOf(type).add(listener),
      removeEventListener: (type: string, listener: Listener) => listenersOf(type).delete(listener),
    },
    fetch: (url: string, options: RequestInit) => {
      expect(fragmentCleared).toBe(true);
      return new Promise((resolve, reject) => requests.push({ url, resolve, reject, options }));
    },
  });
  return { requests, timers, paragraphs, buttons, redirects, storage, body, fragmentCleared, posted, delays, listeners, receive, parent, navigateFragment };
}

async function flush() { for (let i = 0; i < 10; i++) await Promise.resolve(); }
type Request = ReturnType<typeof harness>['requests'][number];
function success(request: Request) {
  request.resolve({ ok: true, json: async () => ({ session_token: 'synthetic-session' }) });
}
const signIn = (userId: string, userAgent: string | null = 'Mozilla/5.0', ssoProviderId: string | null = null) => ({ user: { id: userId }, session: { userAgent, ssoProviderId } });
/** Answer the two sign-in reads: the panel's own session, then the browser's. */
function answerSignIns(requests: Request[], web: unknown, panel: unknown = signIn('alex', TOKEN_DERIVED_SESSION_USER_AGENT)) {
  const reads = requests.slice(-2);
  expect(reads.map(({ url }) => url)).toEqual(['/api/auth/get-session', '/api/auth/get-session']);
  reads[0].resolve({ ok: true, json: async () => panel });
  reads[1].resolve({ ok: true, json: async () => web });
}

describe('extension bootstrap', () => {
  it('bounds a stalled request, shows retry, and ignores its late success', async () => {
    const h = harness();
    expect(h.timers.size).toBe(1);
    [...h.timers.values()][0]();
    expect(h.requests[0].options.signal?.aborted).toBe(true);
    expect(h.paragraphs[1].textContent).toContain('timed out');
    expect(h.buttons['owl-retry']).toBeDefined();
    success(h.requests[0]);
    await flush();
    expect(h.redirects).toEqual([]);
    expect(h.storage.get('owletto.session_token')).toBe('earlier-session');
  });

  it('opens the device after success and strips the fragment before exchange', async () => {
    const h = harness();
    success(h.requests[0]);
    await flush();
    answerSignIns(h.requests, null);
    await flush();
    expect(h.redirects).toEqual(['/#worker=synthetic-worker']);
    expect(h.storage.get('owletto.session_token')).toBe('synthetic-session');
    expect(h.fragmentCleared).toBe(true);
    expect(h.timers.size).toBe(0);
    expect(h.posted).toEqual([]);
  });

  it('shows recovery as soon as the panel reports it could not refresh, ignoring other senders', async () => {
    const h = harness();
    h.requests[0].resolve({ ok: false, status: 401, json: async () => ({ error: 'invalid_token' }) });
    await flush();
    expect(h.body.textContent).toBe('Reconnecting\u2026');
    // Only the panel that embeds this frame can end the wait.
    h.receive({}, { owletto: 'session-refresh-failed' });
    h.receive(h.parent, { owletto: 'something-else' });
    expect(h.body.markup).toBe('');
    h.receive(h.parent, { owletto: 'session-refresh-failed' });
    expect(h.paragraphs[1].textContent).toContain('expired');
    expect(h.timers.size).toBe(0);
    expect(h.listeners.size).toBe(0);
  });

  it('signs in with the fresh token the panel hands over after a rejection', async () => {
    const h = harness('#token=expired-session');
    h.requests[0].resolve({ ok: false, status: 401, json: async () => ({ error: 'invalid_token' }) });
    await flush();
    expect(h.body.textContent).toBe('Reconnecting\u2026');
    expect(h.posted).toEqual([{ owletto: 'session-rejected' }]);

    h.navigateFragment('#token=fresh-session');
    // The new attempt replaces the wait: no stale timer or listener can show
    // the old error over it.
    expect(h.listeners.size).toBe(0);
    expect(h.requests).toHaveLength(2);
    expect(new URLSearchParams(String(h.requests[1].options.body)).get('token')).toBe('fresh-session');
    expect([...h.timers.keys()].map((id) => h.delays.get(id))).not.toContain(4000);

    success(h.requests[1]);
    await flush();
    answerSignIns(h.requests, null);
    await flush();
    expect(h.redirects).toEqual(['/']);
    expect(h.storage.get('owletto.session_token')).toBe('synthetic-session');
    expect(h.timers.size).toBe(0);
  });

  it('uses the web sign-in of the same person and drops an earlier token', async () => {
    const h = harness('#token=synthetic-token&run=7');
    success(h.requests[0]);
    await flush();
    // The token's own user is read without the cookie, so the two reads cannot
    // both describe the browser's session.
    expect(h.requests[1].options).toMatchObject({ credentials: 'omit', headers: { Authorization: 'Bearer synthetic-session' } });
    expect(h.requests[2].options.headers).toBeUndefined();
    answerSignIns(h.requests, signIn('alex'));
    await flush();
    expect(h.redirects).toEqual(['/#run=7']);
    expect(h.storage.has('owletto.session_token')).toBe(false);
    expect(h.timers.size).toBe(0);
  });

  const notTheirWebSignIn: Array<[string, unknown]> = [
    ['nobody is signed in on the web', null],
    ['someone else is signed in on the web', signIn('sam')],
    ['the web session came from a token', signIn('alex', TOKEN_DERIVED_SESSION_USER_AGENT)],
    ['the web session came from an access token', signIn('alex', tokenDerivedSessionUserAgent('pat:7'))],
    // It opens the company's workspace alone; the token may open others too.
    ['the web session is a company sign-in', signIn('alex', 'Mozilla/5.0', 'sso-acme')],
  ];
  for (const [name, web] of notTheirWebSignIn) {
    it(`keeps the panel token when ${name}`, async () => {
      const h = harness();
      success(h.requests[0]);
      await flush();
      answerSignIns(h.requests, web);
      await flush();
      expect(h.redirects).toEqual(['/#worker=synthetic-worker']);
      expect(h.storage.get('owletto.session_token')).toBe('synthetic-session');
    });
  }

  it('uses a company web sign-in only for a panel that has the same one', async () => {
    const panel = signIn('alex', TOKEN_DERIVED_SESSION_USER_AGENT, 'sso-acme');
    for (const [web, keepsToken] of [
      [signIn('alex', 'Mozilla/5.0', 'sso-acme'), false],
      // Acme may require its own sign-in, and this one would not open it.
      [signIn('alex'), true],
      [signIn('alex', 'Mozilla/5.0', 'sso-other'), true],
    ] as const) {
      const h = harness();
      success(h.requests[0]);
      await flush();
      answerSignIns(h.requests, web, panel);
      await flush();
      expect(h.redirects).toEqual(['/#worker=synthetic-worker']);
      expect(h.storage.has('owletto.session_token')).toBe(keepsToken);
    }
  });

  it('keeps the panel token when the sign-ins cannot be compared', async () => {
    const failed = harness();
    success(failed.requests[0]);
    await flush();
    failed.requests[1].resolve({ ok: true, json: async () => signIn('alex') });
    failed.requests[2].reject(new Error('offline'));
    await flush();
    expect(failed.redirects).toEqual(['/#worker=synthetic-worker']);
    expect(failed.storage.get('owletto.session_token')).toBe('synthetic-session');

    const stalled = harness();
    success(stalled.requests[0]);
    await flush();
    [...stalled.timers.values()][0]();
    await flush();
    expect(stalled.requests[2].options.signal?.aborted).toBe(true);
    expect(stalled.redirects).toEqual(['/#worker=synthetic-worker']);
    expect(stalled.storage.get('owletto.session_token')).toBe('synthetic-session');
  });

  it('ignores a fragment change that carries no token', async () => {
    const h = harness('#token=synthetic-token');
    h.navigateFragment('#something-else');
    expect(h.requests).toHaveLength(1);
  });
});
