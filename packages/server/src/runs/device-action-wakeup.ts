import { getDbListener, type DbClient } from '../db/client';
import { notifyChannelFor } from '../gateway/infrastructure/queue/runs-queue';
import logger from '../utils/logger';

const CHANNEL = notifyChannelFor('device_action_settled');

type WakeChannel = { callbacks: Map<number, Set<() => void>> };
const channels = new WeakMap<ReturnType<typeof getDbListener>, Promise<WakeChannel>>();
const readyChannels = new WeakMap<ReturnType<typeof getDbListener>, WakeChannel>();

function deviceRunChannel(): Promise<WakeChannel> {
  const listener = getDbListener();
  let pending = channels.get(listener);
  if (!pending) {
    const state: WakeChannel = { callbacks: new Map() };
    const broadcast = () => {
      for (const callbacks of [...state.callbacks.values()]) {
        for (const callback of [...callbacks]) callback();
      }
    };
    const changed = (payload: unknown) => {
      const runId = typeof payload === 'string' || typeof payload === 'number'
        ? Number(payload)
        : Number.NaN;
      if (!Number.isSafeInteger(runId) || runId <= 0) return;
      const callbacks = state.callbacks.get(runId);
      if (!callbacks) return;
      for (const callback of [...callbacks]) callback();
    };
    // One subscription per gateway DB client, owned by that client's lifetime.
    // Per-wait callbacks below are ephemeral wake hints, never durable work.
    // onListen fires on first subscribe and again on every reconnect; after a
    // reconnect gap any waiter may have missed its hint, so recheck durable
    // state instead of waiting for the next safety poll.
    pending = listener.listen(CHANNEL, changed, broadcast)
      .then(() => {
        readyChannels.set(listener, state);
        return state;
      })
      .catch((error) => {
        channels.delete(listener);
        throw error;
      });
    channels.set(listener, pending);
  }
  return pending;
}

/**
 * Postgres delivers the hint only after the completion transaction commits;
 * the run row remains authoritative. A failed hint must never fail the
 * completion that produced it — the waiter still observes the row on its
 * unchanged 500ms safety poll.
 */
export async function notifyDeviceActionSettled(sql: DbClient, runId: number): Promise<void> {
  try {
    await sql`SELECT pg_notify(${CHANNEL}, ${String(runId)})`;
  } catch (error) {
    logger.warn({ error, run_id: runId }, 'Device action completion notification failed; waiter falls back to polling');
  }
}

/**
 * Register a best-effort wake callback scoped to one run without waiting for
 * LISTEN setup — a slow or failing listener must never stall polling, deadline
 * handling or abort. Returns a synchronous idempotent unsubscribe function; an
 * unsubscribe that races late setup still prevents registration. `onRegistered`
 * fires once when this callback is actually attached to a live listener (late
 * registration included), so a caller can recheck durable state for any hint
 * sent before LISTEN was live.
 */
export function subscribeDeviceActionSettled(
  runId: number,
  onSettled: () => void,
  onRegistered?: () => void
): () => void {
  let active = true;
  let channelRef: WakeChannel | undefined;
  let callbacksRef: Set<() => void> | undefined;
  const unsubscribe = () => {
    if (!active) return;
    active = false;
    if (!channelRef || !callbacksRef) return;
    callbacksRef.delete(onSettled);
    if (callbacksRef.size === 0) channelRef.callbacks.delete(runId);
    channelRef = undefined;
    callbacksRef = undefined;
  };
  const attach = (channel: WakeChannel) => {
    if (!active) return;
    let callbacks = channel.callbacks.get(runId);
    if (!callbacks) {
      callbacks = new Set();
      channel.callbacks.set(runId, callbacks);
    }
    callbacks.add(onSettled);
    channelRef = channel;
    callbacksRef = callbacks;
    onRegistered?.();
  };
  try {
    const listener = getDbListener();
    const ready = readyChannels.get(listener);
    if (ready) {
      attach(ready);
      return unsubscribe;
    }
    const pending = deviceRunChannel();
    void pending.then(
      (channel) => attach(channel),
      (error) => {
        if (active) {
          logger.warn({ error, run_id: runId }, 'Device action wake listener unavailable; retaining 500ms polling');
        }
      }
    );
  } catch (error) {
    logger.warn({ error, run_id: runId }, 'Device action wake listener unavailable; retaining 500ms polling');
    return () => {};
  }
  return unsubscribe;
}
