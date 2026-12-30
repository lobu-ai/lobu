import { getDbListener, type DbClient } from '../db/client';
import { notifyChannelFor } from '../gateway/infrastructure/queue/runs-queue';
import logger from '../utils/logger';

const CHANNEL = notifyChannelFor('device_action_settled');

type WakeChannel = {
  callbacks: Map<number, Set<() => void>>;
  pendingRegistered: Set<() => void>;
  live: boolean;
};
const channels = new WeakMap<ReturnType<typeof getDbListener>, WakeChannel>();

function deviceRunChannel(): WakeChannel {
  const listener = getDbListener();
  let state = channels.get(listener);
  if (state) return state;
  state = { callbacks: new Map(), pendingRegistered: new Set(), live: false };
  channels.set(listener, state);
  const broadcast = () => {
    for (const callbacks of [...state!.callbacks.values()]) {
      for (const callback of [...callbacks]) callback();
    }
  };
  const changed = (payload: unknown) => {
    const runId = typeof payload === 'string' || typeof payload === 'number'
      ? Number(payload)
      : Number.NaN;
    if (!Number.isSafeInteger(runId) || runId <= 0) return;
    const callbacks = state!.callbacks.get(runId);
    if (!callbacks) return;
    for (const callback of [...callbacks]) callback();
  };
  // One registration per gateway DB client, owned by that client's lifetime.
  // Keep it even when LISTEN fails: postgres.js caches the channel's rejected
  // setup result and appends every new callback to the old listener list, so
  // re-registering would leak listeners without issuing another LISTEN. A
  // reconnect retries this retained callback; until then waiters poll.
  const onListen = () => {
    if (!state!.live) {
      state!.live = true;
      const pending = [...state!.pendingRegistered];
      state!.pendingRegistered.clear();
      for (const callback of pending) callback();
      return;
    }
    broadcast();
  };
  void Promise.resolve()
    .then(() => listener.listen(CHANNEL, changed, onListen))
    .catch((error) => {
      logger.warn({ error }, 'Device action wake listener unavailable; retaining 500ms polling');
    });
  return state;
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
 * unsubscribe that races late setup still removes both the wake callback and
 * its pending registration callback. `onRegistered` fires once when the
 * listener is live (immediately if already live, otherwise on first successful
 * LISTEN, including reconnect recovery), so the caller can recheck durable
 * state for any hint sent before LISTEN was live.
 */
export function subscribeDeviceActionSettled(
  runId: number,
  onSettled: () => void,
  onRegistered?: () => void
): () => void {
  let channel: WakeChannel;
  try {
    channel = deviceRunChannel();
  } catch (error) {
    logger.warn({ error, run_id: runId }, 'Device action wake listener unavailable; retaining 500ms polling');
    return () => {};
  }
  let callbacks = channel.callbacks.get(runId);
  if (!callbacks) {
    callbacks = new Set();
    channel.callbacks.set(runId, callbacks);
  }
  callbacks.add(onSettled);
  const registered = onRegistered ? () => onRegistered() : undefined;
  if (registered) {
    if (channel.live) registered();
    else channel.pendingRegistered.add(registered);
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const set = channel.callbacks.get(runId);
    if (set) {
      set.delete(onSettled);
      if (set.size === 0) channel.callbacks.delete(runId);
    }
    if (registered) channel.pendingRegistered.delete(registered);
  };
}
