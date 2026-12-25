#!/usr/bin/env bun

import {
  createLogger,
  getErrorMessage,
  getTracer,
  runInSpanContext,
  traceparentHeader,
  withChildSpan,
  type WorkerTokenData,
} from "@lobu/core";
import { Hono } from "hono";
import { getDb } from "../../../db/client.js";
import { agentTurnIdentityFromClaims } from "../../../tools/turn-write-idempotency.js";
import type { InteractionService } from "../../interactions.js";
import { errorResponse, getVerifiedWorker } from "../shared/helpers.js";
import { authenticateWorker } from "./middleware.js";
import type { WorkerContext } from "./types.js";
import { captureSideEffect } from "./capture-mode.js";
import { sendOncePerTurnInput } from "./turn-write-once.js";
import { routeFailure } from "../../../diagnostics.js";

const logger = createLogger("internal-interaction-routes");

/** Recover the originating trace from the authenticated turn, across worker HTTP. */
async function withInteractionTrace<T>(
  worker: WorkerTokenData,
  post: () => Promise<T>
): Promise<T> {
  const turn = agentTurnIdentityFromClaims(worker);
  if (!getTracer() || !turn) return post();

  let parent: string | null = null;
  try {
    const [stored] = await getDb()<{ traceparent: string | null }>`
      SELECT action_input->'reply'->'platform_metadata'->>'traceparent' AS traceparent
      FROM runs
      WHERE id = ${turn.runId} AND run_type = 'agent_turn'
        AND organization_id = ${turn.organizationId}
        AND action_input->'turn'->>'agent_id' = ${turn.agentId}
        AND action_input->'turn'->>'conversation_id' = ${turn.conversationId}
        AND action_input->'turn'->>'message_id' = ${turn.messageId}
        AND action_input->'reply'->>'user_id' = ${worker.userId}
    `;
    parent = traceparentHeader(stored?.traceparent);
  } catch (error) {
    // Observability must not block an otherwise authorized card. Only the
    // lookup is best-effort; never retry a post whose outcome is uncertain.
    logger.warn("Unable to recover interaction trace", { error: getErrorMessage(error) });
  }
  if (!parent) return post();

  return withChildSpan(
    "interaction_post",
    parent,
    (span) => runInSpanContext(span, post),
    { "lobu.run_id": turn.runId }
  );
}

/**
 * Create internal interaction routes (Hono)
 */
export function createInteractionRoutes(
  interactionService: InteractionService
): Hono<WorkerContext> {
  const router = new Hono<WorkerContext>();

  /**
   * Post a question with button options, or a link button (non-blocking).
   * Approval cards are not posted here: the server sends one when it holds a change.
   * POST /internal/interactions/create
   */
  router.post(
    "/internal/interactions/create",
    authenticateWorker,
    async (c) => {
      try {
        const worker = getVerifiedWorker(c);
        const {
          userId,
          conversationId,
          channelId,
          teamId,
          connectionId,
          platform,
          // Headless run origin (automation-run/scheduled-job/connector-repair/
          // internal). Threaded onto the card so the API platform can exempt
          // it from the SSE-owner gate — a headless turn has no browser SSE on
          // any pod, so an owner-gated card would dead-letter.
          source,
          messageId,
        } = worker;
        const body = await c.req.json();
        const interactionType =
          typeof body?.interactionType === "string"
            ? body.interactionType
            : "question";

        if (interactionType !== "question" && interactionType !== "link_button") {
          return errorResponse(c, `Unknown interactionType "${interactionType}"`, 400);
        }

        logger.info(
          `Posting ${interactionType} for conversation ${conversationId}`
        );

        const captured = await captureSideEffect(c, "interactions.create", {
          interactionType,
          conversationId,
          platform,
        });
        if (captured) return captured;

        // Once per turn input: a re-run or repeated call posts one card.
        return await sendOncePerTurnInput(
          c,
          worker,
          "interactions.create",
          { conversationId, channelId, body },
          () => withInteractionTrace(worker, async () => {
            if (interactionType === "link_button") {
              const posted = await interactionService.postLinkButton(
                userId,
                conversationId,
                channelId,
                teamId,
                connectionId,
                platform || "unknown",
                body.url,
                body.label,
                body.linkType || "oauth",
                typeof body.body === "string" ? body.body : undefined,
                source,
                messageId
              );
              return c.json({ id: posted.id, status: "posted" });
            }

            const posted = await interactionService.postQuestion(
              userId,
              conversationId,
              channelId,
              teamId,
              connectionId,
              platform || "unknown",
              body.question,
              body.options || [],
              source,
              messageId
            );

            return c.json({ id: posted.id, status: "posted" });
          })
        );
      } catch (error) {
        // The error serializer keeps the message and stack, so the real cause
        // (e.g. assertRoutableInteraction's "connectionId is required", the
        // connectionId 500 in #1274) is visible.
        throw routeFailure(c, errorResponse(c, "Failed to post question", 500), error,
          "Failed to post question");
      }
    }
  );

  logger.debug("Internal interaction routes registered");
  return router;
}
