/**
 * `withSSEHeartbeat` (mcp-handler.ts) wraps an SSE response with a heartbeat
 * `setInterval`. It must bind the inbound request's `AbortSignal`: on an
 * abnormal disconnect (LB timeout, proxy kill, client hard-close) nothing else
 * clears the interval.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { withSSEHeartbeat } from '../../mcp-handler';

describe('withSSEHeartbeat — abort signal clears heartbeat interval', () => {
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const activeTimers = new Set<unknown>();

  beforeEach(() => {
    activeTimers.clear();
    globalThis.setInterval = ((fn: () => void, ms: number) => {
      const handle = originalSetInterval(fn, ms);
      activeTimers.add(handle);
      return handle;
    }) as typeof setInterval;
    globalThis.clearInterval = ((handle: unknown) => {
      activeTimers.delete(handle);
      return originalClearInterval(handle as Parameters<typeof clearInterval>[0]);
    }) as typeof clearInterval;
  });

  afterEach(() => {
    for (const handle of activeTimers) {
      originalClearInterval(handle as Parameters<typeof clearInterval>[0]);
    }
    activeTimers.clear();
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  });

  it('clears the heartbeat interval when the inbound request signal aborts', async () => {
    // Build an SSE source that never ends so the heartbeat interval stays
    // live indefinitely. Without the abort-signal wiring in
    // `withSSEHeartbeat` the test would time out — the interval would keep
    // firing past the abort because the source pipe never closes.
    const ctrl = new AbortController();
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: connected\ndata: {}\n\n'));
        // Intentionally never close — simulate a long-lived MCP SSE stream.
      },
    });

    const response = new Response(source, {
      headers: { 'content-type': 'text/event-stream' },
    });

    const wrapped = withSSEHeartbeat(response, ctrl.signal);

    // Pull the first chunk so the pipe is hot and the interval is live.
    const reader = wrapped.body!.getReader();
    await reader.read();
    expect(activeTimers.size).toBeGreaterThanOrEqual(1);

    ctrl.abort();

    // Wait for the abort-bridge -> abortWriter path to clear the interval.
    const deadline = Date.now() + 500;
    while (activeTimers.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(activeTimers.size).toBe(0);

    // Drain the reader so the test doesn't leak.
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  });

  it('does not leave a live interval when the signal is already aborted at bind time', async () => {
    // Regression for the codex audit follow-up: pre-aborted requests should not
    // create heartbeat state that can survive after the request is already gone.
    const ctrl = new AbortController();
    ctrl.abort();

    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: connected\ndata: {}\n\n'));
      },
    });
    const response = new Response(source, {
      headers: { 'content-type': 'text/event-stream' },
    });

    const wrapped = withSSEHeartbeat(response, ctrl.signal);

    // Give the pre-abort bind a microtask to fire.
    await new Promise((r) => setTimeout(r, 0));

    expect(activeTimers.size).toBe(0);

    // Drain (will be empty or aborted; either way no leak).
    try {
      const reader = wrapped.body!.getReader();
      await reader.cancel();
    } catch {
      /* ignore */
    }
  });

  it('passes through normal close path (no abort signal) without leaking', async () => {
    // Sanity check: the abort-bridge code path must not break the existing
    // pipe-close cleanup that PR #845's predecessor relied on.
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: connected\ndata: {}\n\n'));
        controller.close();
      },
    });
    const response = new Response(source, {
      headers: { 'content-type': 'text/event-stream' },
    });

    const wrapped = withSSEHeartbeat(response);
    const reader = wrapped.body!.getReader();
    // Drain until EOF.
    while (true) {
      const { done } = await reader.read();
      if (done) break;
    }
    // After source closes, the heartbeat interval should be cleared.
    const deadline = Date.now() + 500;
    while (activeTimers.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(activeTimers.size).toBe(0);
  });
});
