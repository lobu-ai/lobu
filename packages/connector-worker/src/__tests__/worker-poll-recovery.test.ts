import { expect, spyOn, test } from 'bun:test';
import { WorkerClient } from '../daemon/client.js';
import { WorkerPollLoop } from '../daemon/poll-loop.js';

test.each(['headers', 'body'] as const)('a stalled poll recovers at the %s stage without overlapping a request', async (stage) => {
  const original = globalThis.fetch;
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const deadline = spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(30));
  let attempts = 0;
  const events: string[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (url.endsWith('/api/health')) return new Response('ok');
    events.push('poll');
    if (++attempts > 1) return Response.json({ run_id: 9, run_type: 'action' });
    const stall = () => new Promise((_, reject) => {
      const signal = init.signal!;
      signal.addEventListener('abort', () => {
        events.push(signal.reason.name);
        reject(signal.reason);
      }, { once: true });
    });
    return stage === 'headers' ? stall() : { ok: true, json: stall };
  }) as unknown as typeof fetch;
  const loop = new WorkerPollLoop({
    client: new WorkerClient({ apiUrl: 'https://example.test', workerId: 'test-worker', capabilities: {} }),
    pollIntervalMs: 1,
    onPollCompleted: () => events.push('ack'),
    execute: async job => { events.push('run ' + job.run_id); loop.stop(); },
  });
  const watchdog = setTimeout(() => loop.stop(), 700);
  try {
    await loop.start();
    expect(events).toEqual(['poll', 'TimeoutError', 'poll', 'ack', 'run 9']);
    expect(deadline).toHaveBeenCalledWith(15_000); // startup health check
    expect(deadline).toHaveBeenCalledWith(40_000);
  } finally {
    clearTimeout(watchdog);
    loop.stop();
    globalThis.fetch = original;
    deadline.mockRestore();
  }
});

test('wake replaces a stale poll but preserves a fresh poll, active jobs and shutdown', async () => {
  let polls = 0;
  const started = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>();
  const events: string[] = [];
  const loop = new WorkerPollLoop({
    maxConcurrentJobs: 2,
    pollIntervalMs: 10_000,
    client: {
      healthCheck: async () => true,
      poll: async (_capacity: number, { signal }: { signal: AbortSignal }) => {
        if (++polls === 1) return { run_id: 1, run_type: 'action' };
        if (polls === 2) {
          started.resolve(signal);
          return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
        }
        events.push('recovered');
        loop.stop();
        return { next_poll_seconds: 0 };
      },
    } as never,
    execute: async () => {
      events.push('started');
      await finish.promise;
      events.push('finished');
    },
  });
  const running = loop.start();
  const watchdog = setTimeout(() => loop.stop(), 700);
  try {
    const signal = await started.promise;
    loop.wake();
    expect(signal.aborted).toBe(false);
    // A wake after a long sleep, before monotonic timers have advanced.
    loop.wake(Date.now() + 45_000);
    expect(signal.aborted).toBe(true);
    await running;
    loop.wake();
    expect(polls).toBe(3);
    expect(events).toEqual(['started', 'recovered']);
  } finally {
    clearTimeout(watchdog);
    loop.stop();
    finish.resolve();
    await running;
    expect(await loop.waitForActiveJobs(1000, 1)).toBe(true);
  }
  expect(events).toEqual(['started', 'recovered', 'finished']);
});

test('wake does not discard a claim that already won the race with abort', async () => {
  const delivered = Promise.withResolvers<{ run_id: number; run_type: string }>();
  const pending = Promise.withResolvers<void>();
  const executed: number[] = [];
  const acks: number[] = [];
  const loop = new WorkerPollLoop({
    onPollCompleted: at => acks.push(at),
    client: {
      healthCheck: async () => true,
      poll: async () => { pending.resolve(); return delivered.promise; },
    } as never,
    execute: async job => { executed.push(job.run_id!); loop.stop(); },
  });
  const running = loop.start();
  try {
    await pending.promise;
    delivered.resolve({ run_id: 4, run_type: 'action' });
    loop.wake(Date.now() + 45_000);
    await Promise.race([running, Bun.sleep(250)]);
    expect(executed).toEqual([4]);
    expect(acks).toEqual([]);
  } finally {
    loop.stop();
    await running;
  }
});

test('a buffered idle response after sleep cannot confirm health or defer the next poll', async () => {
  const originalNow = Date.now;
  let now = originalNow();
  let requests = 0;
  const acks: number[] = [];
  const loop = new WorkerPollLoop({
    pollIntervalMs: 1,
    client: {
      healthCheck: async () => true,
      poll: async () => {
        if (++requests === 1) now += 45_000;
        return { next_poll_seconds: 30 };
      },
    } as never,
    onPollCompleted: at => { acks.push(at); loop.stop(); },
    execute: async () => { throw new Error('no run expected'); },
  });
  const watchdog = setTimeout(() => loop.stop(), 700);
  try {
    Date.now = () => now;
    await loop.start();
    expect(requests).toBe(2);
    expect(acks).toEqual([now]);
  } finally {
    Date.now = originalNow;
    clearTimeout(watchdog);
    loop.stop();
  }
});
