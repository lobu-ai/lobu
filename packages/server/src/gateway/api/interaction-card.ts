import { randomUUID } from "node:crypto";
import { getCurrentSpan, getTraceparent, type ThreadResponsePayload } from "@lobu/core";

/**
 * The `thread_response` row that shows one interaction card in an API
 * conversation. Send it with `TERMINAL_DELIVERY_SEND_OPTS`.
 *
 * The row goes through the Postgres queue so the pod that owns the browser's
 * SSE connection delivers it (cross-replica safe). The consumer broadcasts
 * `customEvent.name` on `conversationId`; `requireSseOwner` makes a non-owning
 * pod re-queue rather than drop it.
 */
export function buildApiInteractionCard(
  target: {
    conversationId: string;
    organizationId?: string;
    userId?: string;
    /** The run origin; a headless one exempts the card from the owner gate. */
    source?: string;
    turnMessageId?: string;
  },
  name: string,
  data: Record<string, unknown>
): ThreadResponsePayload {
  const traceparent = getTraceparent(getCurrentSpan() ?? null);
  return {
    messageId: randomUUID(),
    conversationId: target.conversationId,
    // For the API platform channelId == conversationId == the SSE key.
    channelId: target.conversationId,
    userId: target.userId ?? "api",
    organizationId: target.organizationId,
    platform: "api",
    teamId: "api",
    timestamp: Date.now(),
    // Stamp the headless run origin so the owner-gate exempts cards from
    // headless turns — no browser SSE exists on any pod for them, so an
    // owner-gated card would re-queue 30x and dead-letter. Interactive turns
    // carry no headless source and stay owner-routed.
    ...(target.source || traceparent
      ? {
          platformMetadata: {
            ...(target.source ? { source: target.source } : {}),
            ...(traceparent ? { traceparent } : {}),
          },
        }
      : {}),
    customEvent: { name, data: { ...data, turnMessageId: target.turnMessageId }, requireSseOwner: true },
  };
}
