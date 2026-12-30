#!/usr/bin/env bun

/**
 * API Platform Adapter
 * Handles direct API access for browser extensions, CLI clients, etc.
 * Does not require external platform integration (no Slack, Discord, etc.)
 */

import { randomUUID } from "node:crypto";
import {
  createLogger,
  getCurrentSpan,
  getTraceparent,
  type InstructionProvider,
  type ThreadResponsePayload,
} from "@lobu/core";
import type { IMessageQueue } from "../infrastructure/queue/index.js";
import { TERMINAL_DELIVERY_SEND_OPTS } from "../infrastructure/queue/index.js";
import type { CoreServices, FileDelivery, PlatformAdapter } from "../platform.js";
import type { ResponseRenderer } from "../platform/response-renderer.js";
import { isHeadlessSource } from "../automation-run-session.js";
import {
  buildMessagePayload,
  resolveAgentOptions,
} from "../services/platform-helpers.js";
import { ApiResponseRenderer } from "./response-renderer.js";

const logger = createLogger("api-platform");

/**
 * API Platform adapter for direct access via HTTP/SSE
 * This platform doesn't interact with external services like Slack or Discord.
 * Instead, it provides endpoints for:
 * - Creating sessions
 * - Sending messages
 * - Receiving streaming responses via SSE
 * - Handling tool approvals
 */
export class ApiPlatform implements PlatformAdapter {
  readonly name = "api";

  private responseRenderer?: ApiResponseRenderer;
  private isRunning = false;
  private services?: CoreServices;

  /**
   * Initialize with core services
   */
  async initialize(services: CoreServices): Promise<void> {
    logger.debug("Initializing API platform...");

    this.services = services;
    const sseManager = services.getSseManager();

    // Create response renderer for routing worker responses to SSE clients
    this.responseRenderer = new ApiResponseRenderer(sseManager);

    // Subscribe to interaction events and deliver them to SSE clients.
    //
    // These cards (ask_user question, tool-approval, link-button, status
    // message) are raised by the worker on ITS pod, but the browser's SSE
    // stream is pinned by ClientIP
    // affinity to a possibly DIFFERENT pod. The SseManager is per-pod and
    // in-memory, so broadcasting directly here would land the card on the
    // worker's pod, which the browser is not connected to — the user never sees
    // it and the turn hangs. Instead we enqueue each card onto the Postgres
    // thread_response queue marked `requireSseOwner`, so the consumer's
    // owner-routing re-queue delivers it on the pod that holds the SSE socket
    // (same mechanism that already owner-routes terminal API completions).
    const interactionService = services.getInteractionService();
    const queue = services.getQueue();

    interactionService.on("question:created", (event: any) => {
      if (event.platform !== "api") return;
      this.enqueueInteractionCard(queue, event, "question", {
        type: "question",
        questionId: event.id,
        question: event.question,
        options: event.options,
      });
    });

    interactionService.on("link-button:created", (event: any) => {
      if (event.platform !== "api") return;
      this.enqueueInteractionCard(queue, event, "link-button", {
        type: "link-button",
        url: event.url,
        label: event.label,
        linkType: event.linkType,
      });
    });

    // Durable approval card (runs/events-backed — an agent's manage_agents
    // write gate). The owner-gated "tool-approval" thread_response payload
    // carries run_id + action + the proposed-vs-current diff so the SPA
    // ToolApprovalPart renders the interactive Approve/Reject card. The chat
    // bridge does NOT subscribe to this event, so it never mis-renders it.
    interactionService.on("tool:durable-approval-card", (event: any) => {
      if (event.platform !== "api") return;
      const resourceKind: string | null = event.resourceKind ?? null;
      const toolName =
        event.fields
          ? "manage_entity"
          : resourceKind === "automation"
            ? "manage_automations"
            : "manage_agents";
      this.enqueueInteractionCard(queue, event, "tool-approval", {
        type: "tool-approval",
        requestId: event.id,
        runId: event.runId,
        action: event.cardAction,
        proposal: event.proposal ?? null,
        current: event.current ?? null,
        // entity_field_change carries a human-owned-field diff + attribution;
        // the SPA routes on `fields` (non-empty) to the entity-field-change
        // card. manage_agents leaves these null and renders its agent-row diff.
        fields: event.fields ?? null,
        attribution: event.attribution ?? null,
        resourceKind,
        toolName,
      });
    });

    logger.debug("✅ API platform initialized");
  }

  /**
   * Enqueue an interaction card onto the thread_response queue so the pod that
   * owns the browser's SSE connection delivers it (cross-replica safe). The
   * consumer broadcasts `customEvent.name` on `conversationId`; the
   * `requireSseOwner` flag makes a non-owning pod re-queue rather than drop it.
   */
  private enqueueInteractionCard(
    queue: IMessageQueue,
    event: {
      conversationId: string;
      organizationId?: string;
      userId?: string;
      source?: string;
      turnMessageId?: string;
    },
    name: string,
    data: Record<string, unknown>
  ): void {
    const traceparent = getTraceparent(getCurrentSpan() ?? null);
    const payload: ThreadResponsePayload = {
      messageId: randomUUID(),
      conversationId: event.conversationId,
      // For the API platform channelId == conversationId == the SSE key.
      channelId: event.conversationId,
      userId: event.userId ?? "api",
      organizationId: event.organizationId,
      platform: "api",
      teamId: "api",
      timestamp: Date.now(),
      // Stamp the headless run origin so the owner-gate exempts cards from
      // headless turns — no browser SSE exists on any pod for them, so an
      // owner-gated card would re-queue 30x and dead-letter. Interactive turns
      // carry no source and stay owner-routed.
      ...(event.source || traceparent
        ? {
            platformMetadata: {
              ...(event.source ? { source: event.source } : {}),
              ...(traceparent ? { traceparent } : {}),
            },
          }
        : {}),
      customEvent: { name, data: { ...data, turnMessageId: event.turnMessageId }, requireSseOwner: true },
    };
    void queue
      .send("thread_response", payload, TERMINAL_DELIVERY_SEND_OPTS)
      .catch((err) => {
        logger.error(
          `Failed to enqueue ${name} interaction card for ${event.conversationId}:`,
          err
        );
      });
  }

  /**
   * The API client never sees an uploaded file unless it is told: unlike a chat
   * platform, uploading here only stores the file behind a signed link.
   *
   * The upload call waits until this is published, so the notice leaves before
   * the agent can finish its turn. Queued like a card, a row that a non-owning
   * pod claims is retried a second later, and `complete` could overtake it: the
   * client would close its stream without the file. If no pod with the client's
   * connection could be told, the upload fails rather than report a delivery.
   * A headless turn has no client to miss it.
   */
  async notifyFileDelivered(delivery: FileDelivery): Promise<void> {
    if (!this.services) throw new Error("API platform is not initialized");
    const sseManager = this.services.getSseManager();
    const published = await sseManager.broadcast(delivery.conversationId, "file-uploaded", {
      ...delivery.file,
      platform: this.name,
      messageId: delivery.messageId,
      timestamp: Date.now(),
    });
    if (
      !published &&
      !sseManager.hasActiveConnection(delivery.conversationId) &&
      !isHeadlessSource(delivery.source)
    ) {
      throw new Error("The file was stored, but its client could not be notified");
    }
  }

  /**
   * Start the platform
   * For API platform, this is mostly a no-op since routes are registered separately
   */
  async start(): Promise<void> {
    this.isRunning = true;
    logger.debug("✅ API platform started");
  }

  /**
   * Stop the platform
   */
  async stop(): Promise<void> {
    this.isRunning = false;
    logger.debug("✅ API platform stopped");
  }

  /**
   * Check if platform is healthy
   */
  isHealthy(): boolean {
    return this.isRunning;
  }

  /**
   * No custom instruction provider for API platform
   */
  getInstructionProvider(): InstructionProvider | null {
    return null;
  }

  /**
   * Get the response renderer for routing worker responses
   */
  getResponseRenderer(): ResponseRenderer | undefined {
    return this.responseRenderer;
  }

  /**
   * Send a message via API platform
   * Creates or reuses a session and queues the message for processing
   *
   * @param _token - Auth token. Unused here: it is part of the shared
   *   `PlatformAdapter.sendMessage` contract (other adapters route on it), but
   *   it is NOT an identity. The caller comes from `options.callerUserId`.
   * @param message - Message content
   * @param options - Routing info (agentId = channelId = conversationId for API)
   */
  async sendMessage(
    _token: string,
    message: string,
    options: {
      agentId: string;
      organizationId: string;
      channelId: string;
      conversationId: string;
      teamId: string;
      callerUserId: string;
      files?: Array<{ buffer: Buffer; filename: string }>;
    }
  ): Promise<{
    messageId: string;
    eventsUrl?: string;
    queued?: boolean;
  }> {
    if (!this.services) {
      throw new Error("API platform not initialized");
    }

    const { agentId, organizationId } = options;
    const sessionManager = this.services.getSessionManager();
    const queueProducer = this.services.getQueueProducer();
    const messageId = randomUUID();
    // Preserve the authenticated caller through session and worker routing.
    const userId = options.callerUserId;

    // For API platform: agentId = channelId = conversationId (all same)
    // Try to get existing session or create new one
    let session = await sessionManager.getSession(agentId);

    if (!session) {
      session = {
        conversationId: agentId,
        channelId: agentId,
        userId,
        threadCreator: userId,
        lastActivity: Date.now(),
        createdAt: Date.now(),
        status: "created",
        provider: "claude",
        organizationId,
      };

      await sessionManager.setSession(session);
      logger.info(`Created new API session: ${agentId}`);
    } else if (session.organizationId !== organizationId) {
      throw new Error(
        `API session ${agentId} is not scoped to organization ${organizationId}`,
      );
    }

    // Update session activity
    await sessionManager.touchSession(agentId);

    // Carry the authoritative organization scope so downstream guardrails and
    // response routing cannot fall back to stale session metadata.
    const platformMetadata: Record<string, any> = {
      agentId,
      source: "messaging-api",
      organizationId,
    };

    if (options.files && options.files.length > 0) {
      platformMetadata.fileCount = options.files.length;
      platformMetadata.fileNames = options.files.map((f) => f.filename);
      logger.info(
        `Message includes ${options.files.length} file(s): ${platformMetadata.fileNames.join(", ")}`
      );
    }

    // Enqueue message for worker processing. The agent's model resolves
    // through the same layered fallback as every other entry point.
    await queueProducer.enqueueMessage(
      buildMessagePayload({
        userId,
        conversationId: agentId,
        messageId,
        channelId: agentId,
        teamId: "api",
        agentId: agentId,
        organizationId,
        botId: "lobu-api",
        platform: "api",
        messageText: message,
        platformMetadata,
        agentOptions: await resolveAgentOptions(
          agentId,
          { provider: session.provider || "claude" },
          this.services.getAgentSettingsStore(),
          organizationId
        ),
      })
    );

    logger.info(`Queued message ${messageId} for agent ${agentId}`);

    const publicUrl = this.services.getPublicGatewayUrl();
    const baseUrl = publicUrl || "http://localhost:8080";

    return {
      messageId,
      eventsUrl: `${baseUrl}/api/v1/agents/${agentId}/events`,
      queued: true,
    };
  }
}
