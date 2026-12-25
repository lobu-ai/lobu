/**
 * Message handler bridge — connects Chat SDK events to the message queue.
 * Bridges all 9 feature gaps: history, agent auto-creation, provider setup,
 * settings links, allowlist, audio transcription, etc.
 */

import { randomUUID } from "node:crypto";
import type { LegacyAutomationExecutionConfig } from "@lobu/core/contracts/tools/manage-automations";

import {
  type CommandContext,
  createLogger,
  createRootSpan,
  generateTraceId,
  runInSpanContext,
} from "@lobu/core";
import { runtimeConnectionIdToSlug } from "../../lobu/stores/connections-projection.js";
import { runInKnownOrg } from "../../lobu/stores/org-context.js";
import {
  previewUnlinkedNotice,
  workspaceUnlinkedNotice,
} from "../../preview/slack.js";
import {
  resolveModelProvider,
  webOriginFromGateway,
} from "../auth/model-runnability.js";
import type { CommandDispatcher } from "../commands/command-dispatcher.js";
import { createChatReply } from "../commands/command-reply-adapters.js";
import { normalizeStatefulChatCommand } from "../commands/command-spelling.js";
import type { ArtifactStore } from "../files/artifact-store.js";
import { ingestAttachments, type AttachmentSource } from "../files/attachment-ingestion.js";
import type { CoreServices } from "../platform.js";
import {
  buildMessagePayload,
  resolveAgentOptions,
} from "../services/platform-helpers.js";
import {
  buildAutomationTurnContext,
  type AutomationActivationPlan,
  type ChatReplyActivation,
  dispatchAutomationRunsBestEffort,
  planAutomationActivationsForRuntimeConnection,
  queueAutomationActivations,
  type RuntimeConnectionAutomationLookup,
} from "../../automations/activation.js";
import {
  claimAutomationCooldownStandalone,
  markZeroCooldownAutomationActivation,
} from "../../automations/cooldown.js";
import {
  buildAgentSettingsUrl,
  buildProviderConnectUrl,
  getOrganizationSlug,
} from "../../utils/url-builder.js";
import { getRateLimiter } from "../../utils/rate-limiter.js";
import {
  CHAT_IDENTITY_LINK_TTL_SECONDS,
  chatIdentityLinkKey,
  mintChatIdentityLink,
} from "../../lobu/stores/chat-identity-link.js";
import {
  CHAT_ACCESS_NOTICE_WINDOW_SECONDS,
  CHAT_TURN_EVIDENCE_KEYS,
  chatAccessNotice,
  chatOrganizationLimitKey,
  chatSenderLimitKey,
  resolveChatTurnActor,
  UNLINKED_ORGANIZATION_TURNS_PER_HOUR,
  UNLINKED_SENDER_TURNS_PER_HOUR,
} from "../orchestration/chat-turn-actor.js";
import { CHAT_TURN_OPTIONAL_CONTEXT_CHARS } from "../orchestration/chat-turn-limits.js";
import { buildCtaCardPayload } from "../platform/link-buttons.js";
import { chatMessageSignal, resolveChatRoute } from "./chat-route.js";
import { buildConversationUrl } from "./conversation-url.js";
import { captureChannelMessage } from "./channel-transcript.js";
import { MAX_HISTORY_MESSAGES, type ConversationStateStore } from "./conversation-state-store.js";
import type { ChatInstanceManager } from "./chat-instance-manager.js";
import type { PlatformConnection } from "./types.js";
import { getPlatformDescriptor } from "./platforms/index.js";

const logger = createLogger("chat-message-bridge");

/**
 * Inbound file shape passed to the worker on platformMetadata.files.
 * `downloadUrl` is a signed, time-limited public artifact URL the worker
 * can fetch over the proxy without any platform-specific auth.
 */
export interface IngestedFile {
  id: string;
  name: string;
  mimetype: string;
  size: number;
  downloadUrl: string;
}

/**
 * Markdown-safe display label for a transcript file reference. The artifact
 * route's `Content-Disposition` still carries the real filename on download —
 * this only needs to be a label that can't break the `[name](url)` link
 * grammar, so the web's strip/lift regex stays reliable for *any* uploaded
 * filename (e.g. one containing `]`, `)`, or newlines).
 */
function sanitizeRefLabel(name: string): string {
  return name.replace(/[[\]()\r\n]+/g, " ").replace(/\s+/g, " ").trim() || "file";
}

/**
 * Workspace id carried on the provider envelope (Slack `team_id`/`team`).
 * Both admission checks and the routing planner must read it the same way, or
 * a team-scoped chat link is admitted by one and rejected by the other.
 */
function teamIdFromRawMessage(raw: unknown): string | undefined {
  const envelope = raw as Record<string, unknown> | undefined;
  const teamId = envelope?.team_id ?? envelope?.team;
  return typeof teamId === "string" ? teamId : undefined;
}

/**
 * Append a tokenless artifact-route reference (`[name](/api/v1/files/:id)`) for
 * each non-image attachment to the user's message text, so non-image uploads
 * survive in the (text+image-only) pi-ai transcript and the web can lift them
 * back into attachment chips on reload. Images are skipped — they persist as
 * inline transcript blocks, so a ref would render a duplicate chip. The history
 * read path re-signs these tokenless refs with a fresh download token, so the
 * persisted transcript never embeds an expiring credential.
 *
 * Pure + exported for unit testing.
 */
export function buildAttachmentTranscriptText(
  messageContent: string,
  ingestedFiles: IngestedFile[]
): string {
  const refs = ingestedFiles
    .filter((f) => !f.mimetype?.startsWith("image/"))
    .map((f) => `[${sanitizeRefLabel(f.name)}](/api/v1/files/${f.id})`);
  if (refs.length === 0) return messageContent;
  return [messageContent, refs.join("\n")]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

const AUDIO_MIMES_PREFIX = ["audio/"] as const;
const AUDIO_MIMES_EXACT = new Set(["application/ogg"]);

function isAudioAttachment(mime: string | undefined): boolean {
  if (!mime) return false;
  if (AUDIO_MIMES_EXACT.has(mime)) return true;
  return AUDIO_MIMES_PREFIX.some((p) => mime.startsWith(p));
}

/**
 * Detect a preview-link redemption in plain message text. Slack blocks slash
 * commands in an "Agents & AI Apps" DM, so `lobu run`'s `/lobu link <code>`
 * can't be sent as a slash command there — Slack either rejects it ("not
 * supported in threads") or, for a bot that registers `/lobu`, never delivers
 * it as a message. So accept the code as plain text: `link <code>`, the
 * `/lobu link <code>` / `/link <code>` forms when they do arrive as text, and a
 * bare `<slug>-<CODE>` paste. Codes always contain a hyphen (`slug-SUFFIX`), so
 * we require one to avoid matching chatter like "link me". The bare form is
 * gated to DMs to avoid matching stray channel messages. Returns the code, or
 * null. The native channel slash command and `tryHandleSlashText` still handle
 * the `/`-prefixed forms.
 */
export function parsePreviewLinkCode(
  text: string,
  isGroup: boolean
): string | null {
  const t = text.trim();
  const explicit = t.match(/^(?:\/?lobu\s+)?\/?link\s+(\S+)$/i);
  if (explicit?.[1] && explicit[1].includes("-")) return explicit[1];
  if (!isGroup && /^[a-z][a-z0-9-]*-[A-Z0-9]{6}$/.test(t)) return t;
  return null;
}

/**
 * Inbound chat SDK attachment shape (loose subset of `chat.Attachment`).
 * Defined here so that this module — and its tests — don't have to take a
 * runtime dependency on the chat SDK.
 */
export type InboundAttachmentLike = AttachmentSource;

/**
 * Fetch every inbound attachment via the chat SDK's auth-aware
 * `Attachment.fetchData()` and publish each as a gateway artifact. Returns
 * the worker-facing `files` array (signed `downloadUrl` per file) and the
 * raw audio buffers needed by the transcription path. Errors fetching an
 * individual attachment are logged and skipped — they must not abort the
 * whole message.
 */
export async function ingestInboundAttachments(
  attachments: InboundAttachmentLike[] | undefined,
  artifactStore: ArtifactStore,
  publicGatewayUrl: string
): Promise<{
  files: IngestedFile[];
  audioBytes: Array<{ buffer: Buffer; mimeType: string }>;
}> {
  const audioBytes: Array<{ buffer: Buffer; mimeType: string }> = [];
  const artifacts = await ingestAttachments(attachments ?? [], artifactStore, publicGatewayUrl, {
    onBytes: (buffer, mimeType) => {
      if (isAudioAttachment(mimeType)) audioBytes.push({ buffer, mimeType });
    },
    onError: (error, attachment) => {
      logger.error(
        { error: String(error), mimeType: attachment.mimeType, type: attachment.type, name: attachment.name },
        "Failed to ingest inbound attachment"
      );
    },
  });
  const files = artifacts.map((artifact) => ({
    id: artifact.artifactId,
    name: artifact.filename,
    mimetype: artifact.contentType,
    size: artifact.size,
    downloadUrl: artifact.downloadUrl,
  }));

  return { files, audioBytes };
}

export function isSenderAllowed(
  allowFrom: string[] | undefined,
  userId: string
): boolean {
  if (!Array.isArray(allowFrom)) {
    return true;
  }
  return allowFrom.includes(userId);
}

export function isEarlyDispatchableChatCommand(text: string): boolean {
  const tokens = text.trim().split(/\s+/);
  const firstToken = tokens[0];
  if (!firstToken?.startsWith("/")) return false;
  const first = firstToken.replace(/^\/+/, "");
  const command = first === "lobu" ? tokens[1] : first;
  return ["help", "status", "link"].includes(command ?? "");
}

/** One reply an app command produced, kept so a retry can repeat it verbatim. */
export type ChatCommandReply = {
  text: string;
  options?: Parameters<CommandContext["reply"]>[1];
};

/** Post an app command's replies in order, through the chat reply rendering. */
export async function postChatCommandReplies(
  thread: { post: (content: unknown) => Promise<unknown> },
  replies: ChatCommandReply[]
): Promise<void> {
  const reply = createChatReply(async (content) => {
    await thread.post(content);
  });
  for (const { text, options } of replies) await reply(text, options);
}

type MessageSource = "mention" | "dm" | "subscribed" | "interaction";

type MessageRouting = {
  channelId: string;
  conversationId: string;
  responseThreadId?: string;
  payloadTeamId?: string;
  spanName?: string;
  logMessage?: string;
  logExtra?: Record<string, unknown>;
};

/**
 * Register Chat SDK event handlers for a connection.
 *
 * Returns the bridge instance so callers (e.g. ChatInstanceManager) can
 * reuse its enqueue pipeline for non-`onNewMention` ingress points —
 * specifically, button clicks from the interaction bridge.
 */
export function registerMessageHandlers(
  chat: any,
  connection: PlatformConnection,
  services: CoreServices,
  manager: ChatInstanceManager,
  commandDispatcher?: CommandDispatcher
): MessageHandlerBridge {
  const handler = new MessageHandlerBridge(
    connection,
    services,
    manager,
    commandDispatcher
  );

  chat.onNewMention(async (thread: any, message: any) => {
    await handler.handleMessage(thread, message, "mention");
  });

  chat.onDirectMessage(async (thread: any, message: any) => {
    await handler.handleMessage(thread, message, "dm");
  });

  chat.onSubscribedMessage(async (thread: any, message: any) => {
    await handler.handleMessage(thread, message, "subscribed");
  });

  // Chat SDK subscriptions are thread-scoped. On a platform that mints a FRESH
  // thread id per top-level channel message, an Automation linked to the
  // CHANNEL can never pre-subscribe the ids of future messages, so those
  // events fall through the SDK's mention/DM/subscribed branches into its
  // pattern handlers. The SDK routes subscribed → mention → patterns and
  // returns at the first match, so this catch-all only ever sees events the
  // branches above declined; it cannot double-dispatch a mention. Admit only
  // channels that already have a durable message Automation — unlinked
  // channels stay silent.
  if (
    getPlatformDescriptor(connection.platform)
      ?.channelMessagesMintFreshThreadIds
  ) {
    chat.onNewMessage(/[\s\S]*/, async (thread: any, message: any) => {
      await handler.handleUnmatchedChannelMessage(thread, message);
    });
  }

  return handler;
}

export class MessageHandlerBridge {
  private artifactStore: ArtifactStore;
  private publicGatewayUrl: string;

  constructor(
    private connection: PlatformConnection,
    private services: CoreServices,
    private manager: ChatInstanceManager,
    private commandDispatcher?: CommandDispatcher,
    private automationPlanner: (
      args: RuntimeConnectionAutomationLookup
    ) => Promise<AutomationActivationPlan> = planAutomationActivationsForRuntimeConnection,
    private automationCooldown = {
      claim: claimAutomationCooldownStandalone,
      markZero: markZeroCooldownAutomationActivation,
    },
    private resolveTurnActor: typeof resolveChatTurnActor = resolveChatTurnActor,
  ) {
    this.artifactStore = services.getArtifactStore();
    this.publicGatewayUrl = services.getPublicGatewayUrl();
  }

  /**
   * Locate the per-connection history store. Read lazily since the instance
   * is registered after `registerMessageHandlers` runs.
   */
  private conversationState(): ConversationStateStore | null {
    return (
      this.manager.getInstance(this.connection.id)?.conversationState ?? null
    );
  }

  /**
   * Route an ordinary channel message that Chat SDK could not classify as a
   * DM, mention, or subscribed THREAD. Lobu's chat-link contract is
   * channel-scoped, so the canonical Automation subscription is the admission
   * check. Trigger filters (team, mention_only, and so on) remain authoritative
   * in {@link handleMessage}; this method only decides whether the otherwise
   * unmatched event is worth sending through that planner.
   */
  async handleUnmatchedChannelMessage(
    thread: { id: string; channelId: string },
    message: { author?: { isBot?: boolean | "unknown"; isMe?: boolean }; raw?: unknown },
  ): Promise<void> {
    // The catch-all pattern sees bot-authored channel events too. Chat SDK
    // already suppresses this installation's own posts before dispatch, but
    // rejecting every bot author here also prevents two apps from answering
    // each other forever in a linked channel.
    if (message.author?.isBot === true || message.author?.isMe === true) return;

    const organizationId = this.connection.organizationId;
    const subscriptions = this.services.getAutomationSubscriptionService();
    if (!organizationId || !subscriptions) return;

    // `thread.channelId` is the adapter's `channelIdFromThreadId(thread.id)` —
    // for Slack, `slack:C…`, which the subscription reader normalizes to the
    // native `C…`. Never fall back to `thread.id`: a top-level Slack message's
    // thread id is `slack:C…:<ts>`, and that reader strips only one prefix
    // segment, so the lookup key would become `C…:<ts>` and match nothing.
    const linked = await subscriptions.channelHasMessageSubscription(
      this.connection.id,
      thread.channelId,
      organizationId,
      {
        crossOrganization: this.connection.settings?.previewMode === true,
        teamId: teamIdFromRawMessage(message.raw),
      },
    );
    if (!linked) return;

    await this.handleMessage(thread, message, "subscribed");
  }

  /**
   * Strip the bot's own mention out of inbound text. Slack delivers raw
   * `<@Uxxx>` tokens; the Chat SDK may strip the brackets, so we also catch the
   * bare `@Uxxx` form. Every command-matching call site must run on the
   * stripped text — `@mybot /link ABC123` is the normal way to address a bot in
   * a mention-gated group chat, and the slash regex requires a leading `/`.
   */
  private stripBotMention(text: string): string {
    const botMetadata = this.manager.getInstance(this.connection.id)?.connection
      .metadata;
    const botUsername = botMetadata?.botUsername as string | undefined;
    const botUserId = botMetadata?.botUserId as string | undefined;
    let stripped = text;
    if (botUsername) {
      stripped = stripped.replace(`@${botUsername}`, "").trim();
    }
    if (botUserId) {
      // Provider-sourced metadata, so escape it before it reaches `RegExp`: a
      // stray metacharacter would otherwise throw mid-message or over-strip.
      // Real Slack ids (`U…`) carry none, so their stripping is unchanged.
      const idPattern = botUserId.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
      stripped = stripped
        .replace(new RegExp(`<@${idPattern}>`, "g"), "")
        .replace(new RegExp(`@${idPattern}\\b`, "g"), "")
        .replace(/\s+/g, " ")
        .trim();
    }
    return stripped;
  }

  /**
   * App commands need no agent activation, but retain connection admission.
   * Runs the command and returns its replies without posting them, or null
   * when no app command ran. Keeping delivery outside the registry lets send
   * failures reach the source queue; commands must reconcile committed effects
   * on retry (`/link` does so in its claim transaction).
   */
  async runEarlyCommand(
    message: any,
    routing: { channelId: string; conversationId: string; isGroup: boolean; teamId?: string }
  ): Promise<ChatCommandReply[] | null> {
    const text = this.stripBotMention(typeof message.text === "string" ? message.text : "");
    const userId = message.author?.userId ?? "unknown";
    if (!this.commandDispatcher || !isEarlyDispatchableChatCommand(text) ||
        !this.isInboundAllowed(userId, routing.isGroup)) return null;
    const replies: ChatCommandReply[] = [];
    const handled = await this.commandDispatcher.tryHandleSlashText(text, {
      platform: this.connection.platform,
      userId,
      ...routing,
      connectionId: this.connection.id,
      organizationId: this.connection.organizationId,
      reply: async (replyText, options) => {
        replies.push(options ? { text: replyText, options } : { text: replyText });
      },
    });
    return handled ? replies : null;
  }

  private isInboundAllowed(userId: string, isGroup: boolean): boolean {
    if (!this.manager.has(this.connection.id)) {
      logger.info({ connectionId: this.connection.id }, "Connection no longer active, dropping message");
      return false;
    }
    if (!isSenderAllowed(this.connection.settings?.allowFrom, userId)) {
      logger.info({ userId }, "Blocked by allowlist");
      return false;
    }
    if (isGroup && this.connection.settings?.allowGroups === false) {
      logger.info("Groups not allowed");
      return false;
    }
    return true;
  }

  /**
   * Reply at a routing dead end — an inbound message/interaction resolved to
   * no channel Automation and the connection has no owning agent — with a
   * "link this chat" notice instead of dropping silently.
   *
   * Every platform gets the deep-linked notice unless its own descriptor
   * suppresses it; whatever the deep link can additionally name (a workspace,
   * a friendly channel name) comes from `resolveNoticeChannelScope` rather
   * than from a slug branch here (#2230). Loop safety needs no extra
   * state: the Chat SDK never re-delivers the bot's own posts (`isMe`), and a
   * channel with an Automation subscription never reaches this dead end (the
   * planner-rejection guard in `handleMessage` drops it silently first).
   *
   * Returns true when a notice was posted (the caller should stop).
   */
  private async postUnlinkedChatNotice(
    thread: { post: (content: unknown) => Promise<unknown> },
    channelId: string,
    teamId: string | undefined
  ): Promise<boolean> {
    const platform = this.connection.platform;
    if (!this.connection.organizationId) return false;

    // `this.connection.id` is the gateway RUNTIME id; the Automation editor
    // matches the deep link's `connection` against `connections.slug`, which
    // for a BYO connection is that id under its `agentconn-` namespace.
    let noticeChannel: {
      channelId: string;
      teamId?: string;
      channelName?: string;
      connectionSlug?: string;
    } = { channelId, connectionSlug: runtimeConnectionIdToSlug(this.connection.id) };

    // The platform decides whether an unlinked chat earns a notice at all and
    // what its deep link can name — a workspace-scoped install with no known
    // workspace suppresses it rather than linking to nothing.
    const scope = await getPlatformDescriptor(
      platform,
    )?.resolveNoticeChannelScope?.(this.connection, {
      organizationId: this.connection.organizationId,
      channelId,
      teamId,
      stores: {
        getAppInstallationStore: () => this.services.getAppInstallationStore(),
        getSecretStore: () => this.services.getSecretStore(),
      },
    });
    if (scope === null) return false;
    if (scope) noticeChannel = { ...noticeChannel, ...scope };

    const notice = await workspaceUnlinkedNotice(
      platform,
      this.connection.organizationId,
      noticeChannel
    );
    logger.info(
      { platform, channelId, teamId, connectionId: this.connection.id },
      "Unlinked chat and connection has no owning agent — replying with link notice"
    );
    await thread.post(notice);
    return true;
  }

  /**
   * Queue-owned entry for a source message whose reply Automations the source
   * ingress already admitted (`chat-source-ingress.ts`). It is the normal reply
   * path — sender tiers, rate limit, notices, commands, turn dispatch — for
   * exactly `plan.replyTargets`. Background activation already ran on the
   * source signal at delivery, so it is never planned again here.
   */
  async handleAdmittedSourceMessage(
    thread: any,
    message: any,
    plan: AutomationActivationPlan
  ): Promise<void> {
    await this.handleMessage(
      thread,
      message,
      thread.isDM === true ? "dm" : "subscribed",
      typeof plan.signal.attributes?.channel_id === "string"
        ? {
            // Source adapters already supplied the native chat identity. The SDK
            // thread additionally scopes it to a connection for locks and replies.
            channelId: plan.signal.attributes.channel_id,
            conversationId: thread.id,
            responseThreadId: thread.id,
          }
        : undefined,
      plan
    );
  }

  async handleMessage(
    thread: any,
    message: any,
    source: MessageSource,
    routing?: MessageRouting,
    admitted?: AutomationActivationPlan
  ): Promise<void> {
    const { connection } = this;

    if (source === "interaction" && !routing) {
      throw new Error("Interaction messages require explicit routing context");
    }

    const platform = connection.platform;
    const userId = message.author?.userId ?? "unknown";
    const channelId =
      routing?.channelId ?? thread.channelId ?? thread.id ?? "unknown";
    const messageId = message.id ?? String(Date.now());
    const isGroup =
      source === "interaction"
        ? routing?.conversationId !== channelId
        : source === "mention" || source === "subscribed";
    // Collapse to the canonical `thread.id` whenever we're inside an existing
    // thread — group thread reply OR DM thread reply alike. Slack encodes
    // `slack:{channel}:{thread_ts}` (top-level DM has empty thread_ts so the id
    // ends with a trailing `:`); Telegram encodes `telegram:{chatId}` for
    // top-level and `telegram:{chatId}:{topicId}` inside a forum topic. Without
    // this, a `onDirectMessage` event for a reply in a DM thread (e.g. the
    // worker posted a scheduled-fire follow-up message and the user
    // clicked Reply on it) would fall back to the channel id and the bot's
    // response would land in the main DM pane instead of the thread.
    const isThreadReply =
      typeof thread.id === "string" &&
      thread.id !== channelId &&
      thread.id !== `${channelId}:`;
    const conversationId =
      routing?.conversationId ??
      (isGroup || isThreadReply ? (thread.id as string) : channelId);

    logger.info(
      {
        connectionId: connection.id,
        platform,
        userId,
        channelId,
        messageId,
        source,
      },
      "Processing inbound message"
    );

    if (!this.isInboundAllowed(userId, isGroup)) return;

    // Subscribe to thread for follow-up messages
    if (source === "mention" || source === "dm") {
      try {
        await thread.subscribe();
      } catch {
        // some platforms may not support subscribe
      }
    }

    // Resolve agent ID: a channel Event Automation wins, otherwise the connection's
    // owning agent. No more shadow agent creation — if neither matches we
    // drop the message.
    const automationSubscriptionService =
      this.services.getAutomationSubscriptionService();
    const teamId = teamIdFromRawMessage(message.raw);

    // Preview connections fan out to Automations in OTHER orgs (a
    // `/lobu link <code>` creates one under the claim's org, not this
    // connection's), so plan org-agnostically and route by the Automation's org.
    const isPreview = this.connection.settings?.previewMode === true;
    const automationSignal = chatMessageSignal({
      platform,
      connectionId: this.connection.id,
      channelId,
      conversationId,
      teamId,
      userId,
      messageId,
      text: typeof message.text === "string" ? message.text : "",
      isMention: source === "mention" || message.isMention === true,
      occurredAt:
        message.metadata?.dateSent instanceof Date
          ? message.metadata.dateSent.toISOString()
          : new Date().toISOString(),
    });
    const automationPlan = admitted ?? (this.connection.organizationId
      ? await this.automationPlanner({
          connectionOrganizationId: this.connection.organizationId,
          runtimeConnectionId: this.connection.id,
          signal: automationSignal,
          crossOrganization: isPreview,
        })
      : {
          signal: automationSignal,
          replyTargets: [],
          backgroundTargets: [],
        });
    const replyAutomations = automationPlan.replyTargets;
    const backgroundAutomations = automationPlan.backgroundTargets;
    // An admitted message answers only through its admitted Automations: no
    // owner-agent fallback, unrouted commands, or unlinked notice.
    if (admitted && replyAutomations.length === 0) return;
    // Linked channel but trigger filters rejected this message (e.g.
    // mention_only on a non-mention). The planner is the authority for
    // activation: the connection's owning agent may still record the message,
    // but it may not answer it, and neither may the "unlinked" notice;
    // otherwise every ordinary message in a mention-only channel gets a reply.
    const linkedButFiltered =
      replyAutomations.length === 0 &&
      backgroundAutomations.length === 0 &&
      !!automationSubscriptionService &&
      !!this.connection.organizationId &&
      (await automationSubscriptionService.channelHasMessageSubscription(
        this.connection.id,
        channelId,
        this.connection.organizationId,
        { crossOrganization: isPreview, teamId }
      ));
    const resolved = await resolveChatRoute({
      plan: automationPlan,
      platform,
      channelId,
      connection: this.connection,
    });
    if (!resolved) {
      // App-level commands still work when no Automation matches. Keep this
      // early path to commands whose complete implementation lives in the
      // dispatcher: /new and /clear have real state handling later in the
      // resolved path and must not be falsely acknowledged here.
      const commandReplies = await this.runEarlyCommand(message, {
        channelId, conversationId, teamId, isGroup,
      });
      if (commandReplies) {
        await postChatCommandReplies(thread, commandReplies);
        return;
      }

      if (linkedButFiltered) {
        logger.info(
          { platform, channelId, teamId, connectionId: this.connection.id },
          "Channel has Automation subscription(s) but none matched this message — dropping"
        );
        return;
      }

      if (
        !isPreview &&
        (await this.postUnlinkedChatNotice(thread, channelId, teamId))
      ) {
        return;
      }
      logger.warn(
        { platform, channelId, teamId, connectionId: this.connection.id },
        "No channel Automation and connection has no owning agent — dropping message"
      );
      return;
    }

    const agentId = resolved.agentId;
    const routingOrgId =
      resolved.organizationId ?? this.connection.organizationId;
    const routingOrganizationIds = [
      ...new Set([
        ...replyAutomations.map((candidate) => candidate.organizationId),
        ...backgroundAutomations.map((candidate) => candidate.organizationId),
        ...(routingOrgId ? [routingOrgId] : []),
      ]),
    ];

    // Lazy self-heal: an Automation written before its workspace was known
    // carries no team, so converge the trigger's team to the one the inbound
    // event carried on the first message. The platform decides which team ids
    // are real workspaces (`bindableTeamId`) — a platform with no workspace
    // axis has nothing to heal. Guarded to fill only an unknown team; best-
    // effort — a heal failure must never block routing.
    if (
      resolved.source === "automation" &&
      automationSubscriptionService &&
      getPlatformDescriptor(platform)?.bindableTeamId?.(teamId ?? "") === true &&
      routingOrganizationIds.length > 0
    ) {
      for (const organizationId of routingOrganizationIds) {
        try {
          await automationSubscriptionService.healSubscriptionTeam(
            this.connection.id,
            channelId,
            organizationId,
            teamId as string
          );
        } catch (err) {
          logger.debug(
            { channelId, teamId, organizationId, error: String(err) },
            "Automation team self-heal failed (non-fatal)"
          );
        }
      }
    }

    // A group message routed via the connection-owner fallback has no chat-link
    // Automation, so its channel is absent from Automation-backed visibility
    // (history / ACL graph / search / notifications). Materialize the missing
    // link so routing and visibility share one source of truth; later messages
    // then route via the planner as `source:"subscription"`. Create-only, so it
    // can never overwrite an explicit `/lobu link` that races it (decided under
    // the advisory lock inside createChatAutomation — race-safe across replicas).
    // Group channels only (DMs stay out of the bound set); hosted-preview
    // placeholder agents are excluded. The team is scoped by the same
    // `bindableTeamId` rule the self-heal above uses, so a platform never gets
    // a non-workspace id written onto the link; an unknown team is filled later
    // by healSubscriptionTeam. Best-effort — a failure must never block the turn.
    // A linked channel already has its route; materializing an unfiltered
    // owner link beside it would make the owner answer every later message.
    if (
      resolved.source === "connection" &&
      !linkedButFiltered &&
      isGroup &&
      !isPreview &&
      automationSubscriptionService &&
      this.connection.organizationId
    ) {
      const isBindable = getPlatformDescriptor(platform)?.bindableTeamId;
      const bindingTeamId =
        !isBindable || isBindable(teamId ?? "") ? teamId : undefined;
      try {
        await automationSubscriptionService.materializeConnectionFallbackLink(
          this.connection.id,
          this.connection.organizationId,
          agentId,
          platform,
          channelId,
          bindingTeamId
        );
      } catch (err) {
        logger.debug(
          { channelId, teamId, agentId, error: String(err) },
          "Connection-fallback chat-link materialization failed (non-fatal)"
        );
      }
    }

    // Durable transcript capture: persist this inbound message so
    // read_conversation can serve channel history from Postgres instead of the
    // throttled platform history API. Fire-and-forget + idempotent. thread_id is
    // the thread the message lives in (null at channel level).
    for (const organizationId of routingOrganizationIds) {
      captureChannelMessage({
        organizationId,
        connectionId: connection.id,
        platform,
        channelId,
        threadId: conversationId !== channelId ? conversationId : null,
        platformMessageId: messageId,
        authorId: userId,
        authorName: message.author?.fullName ?? message.author?.userName,
        teamId: teamId ?? null,
        isBot: message.author?.isMe === true,
        text: typeof message.text === "string" ? message.text : "",
        occurredAt:
          message.metadata?.dateSent instanceof Date
            ? message.metadata.dateSent
            : new Date(),
      });
    }

    // Whole-channel capture mode: a subscribed (non-mention) channel message is
    // now recorded above, but should NOT trigger an agent turn — the bot mirrors
    // the channel without responding to everything. Mentions/DMs still respond.
    // Applies equally to Automation-routed channels (post-migration chat links):
    // the pre-Automation path honored this flag, and exempting Automations silently
    // flipped record-only installs into full responders after the cutover.
    const isEarlyCommand = isEarlyDispatchableChatCommand(
      this.stripBotMention(typeof message.text === "string" ? message.text : "")
    );
    if (
      source === "subscribed" &&
      message.isMention !== true &&
      connection.settings?.recordChannelMessages === true &&
      !isEarlyCommand
    ) {
      return;
    }

    // Filter-rejected in a linked channel: recorded above, but only an explicit
    // interaction (a question answer or suggestion click) or an app command
    // reaches the owner-agent fallback.
    if (linkedButFiltered && source !== "interaction" && !isEarlyCommand) {
      logger.info(
        { platform, channelId, teamId, connectionId: this.connection.id },
        "Channel has Automation subscription(s) but none matched this message — recorded without a turn"
      );
      return;
    }

    // Track first-time-seen user → agent association for visibility in the
    // admin API. Idempotent — agent_users has a (agent_id, platform, user_id)
    // unique constraint.
    const userAgentsStore = this.services.getUserAgentsStore();
    if (userAgentsStore && routingOrgId) {
      try {
        await userAgentsStore.addAgent(platform, userId, agentId, routingOrgId);
      } catch (error) {
        logger.warn(
          { agentId, userId, error: String(error) },
          "Failed to record agent_users association"
        );
      }
    }

    // Ingest every inbound attachment as an artifact, regardless of type.
    // Workers consume them via `platformMetadata.files`; we never hand the
    // worker platform-specific file IDs or bot tokens.
    const { files: ingestedFiles, audioBytes } = await ingestInboundAttachments(
      message.attachments,
      this.artifactStore,
      this.publicGatewayUrl
    );

    // Gap 7: Audio transcription — runs over the bytes we already fetched.
    let messageText = message.text ?? "";
    const transcriptionService = this.services.getTranscriptionService();
    if (transcriptionService && audioBytes.length > 0) {
      for (const audio of audioBytes) {
        try {
          const result = await runInKnownOrg(routingOrgId, () =>
            transcriptionService.transcribe(
              audio.buffer,
              agentId,
              audio.mimeType
            )
          );
          if ("text" in result && result.text) {
            messageText = messageText
              ? `${messageText}\n\n[Voice message]: ${result.text}`
              : result.text;
          }
        } catch (error) {
          logger.warn(
            { error: String(error), messageId },
            "Audio transcription failed"
          );
        }
      }
    }

    // Remove bot mention from text — shared with the unrouted dead-end slash
    // dispatch so both match commands addressed via an @-mention.
    messageText = this.stripBotMention(messageText);

    // Intercept bare and `/lobu`-wrapped new/clear commands before slash
    // dispatch.
    let sessionReset = false;
    const statefulCommand = normalizeStatefulChatCommand(messageText);
    if (statefulCommand === "new") {
      messageText = "Starting new session.";
      sessionReset = true;
    } else if (statefulCommand === "clear") {
      await this.conversationState()?.clearHistory(
        this.connection.id,
        channelId,
        conversationId
      );
      await thread.post("Chat history cleared.");
      return;
    }

    // Preview-link redemption as plain message text — preview connections only.
    // In an AI-app DM Slack won't deliver `/lobu link <code>` as a slash command,
    // so a hosted preview bot accepts the code as a message — `link <code>` or a
    // bare `<slug>-<CODE>` paste — and redeems via the same `link` command. Gated
    // to previewMode so a normal agent bot's DMs (where a code-looking message is
    // just chat for the agent) are never swallowed. Runs before the worker
    // enqueue and the previewMode unlinked notice so a pasted code binds.
    if (
      !sessionReset &&
      this.commandDispatcher &&
      this.connection.settings?.previewMode === true
    ) {
      const linkCode = parsePreviewLinkCode(messageText, isGroup);
      if (linkCode) {
        const handled = await this.commandDispatcher.tryHandle(
          "link",
          linkCode,
          {
            platform,
            userId,
            channelId,
            teamId,
            isGroup,
            conversationId,
            connectionId: this.connection.id,
            organizationId: this.connection.organizationId,
            reply: createChatReply((content) => thread.post(content)),
          }
        );
        if (handled) return;
      }
    }

    // Slash command dispatch — intercept before queueing to worker
    if (!sessionReset && this.commandDispatcher) {
      const handled = await this.commandDispatcher.tryHandleSlashText(
        messageText,
        {
          platform,
          userId,
          channelId,
          teamId,
          isGroup,
          conversationId,
          connectionId: this.connection.id,
          organizationId: this.connection.organizationId,
          reply: createChatReply((content) => thread.post(content)),
        }
      );
      if (handled) return;
    }

    // Preview connection (a hosted Lobu workspace bot — Slack, Telegram, Google
    // Chat): an unlinked DM/@-mention that ISN'T a command. Don't run the
    // connection's placeholder owning agent — that agent carries its
    // organization's model credentials and tool access, and a hosted bot takes
    // DMs from people who belong to no organization here. Reply with the linking
    // instructions and stop, unconditionally: `previewUnlinkedNotice` never
    // declines, so there is no fall-through. This MUST come after the slash
    // dispatch above: `/lobu link <code>` arrives as a slash command in
    // channels, but as plain message text in an "Agents & AI Apps" DM — it has
    // to bind via the dispatcher before we'd otherwise preempt it with this
    // notice.
    if (
      resolved.source === "connection" &&
      this.connection.settings?.previewMode === true
    ) {
      const notice = previewUnlinkedNotice(platform);
      logger.info(
        { platform, channelId, teamId, connectionId: this.connection.id },
        "Preview connection: unlinked chat — replying with the link notice"
      );
      await thread.post(notice);
      return;
    }

    // Gap 1: Retrieve + append conversation history via the SDK state adapter.
    const conversationState = this.conversationState();

    // Backfill: when the bot is first activated in a thread (mention or
    // first subscribed event), ask the Chat SDK adapter for the thread's
    // prior messages. Slack maps this to `conversations.replies` (Tier 3,
    // generous limit). Without this, a mid-thread mention has no context
    // for the messages that preceded it. `claimThreadBackfill` is an
    // atomic per-thread one-shot guard — runs at most once per thread per
    // HISTORY_TTL_MS window, regardless of how many events race in.
    const recentThreadContext = isGroup && !isPreview
      ? getPlatformDescriptor(platform)?.recentThreadContext
      : undefined;
    let threadHistoryUnavailable = false;
    if (
      conversationState &&
      isGroup &&
      (await conversationState.claimThreadBackfill(
        this.connection.id,
        thread.id
      ))
    ) {
      let backfillSucceeded = false;
      try {
        const adapter = (thread as any).adapter;
        if (adapter?.fetchMessages) {
          const result = await adapter.fetchMessages(thread.id, {
            limit: 50,
            // The newest page: adapters return it oldest first, like `forward`.
            direction: "backward",
          });
          const messages = (result.messages ?? []).filter((prior: { text?: string }) => prior.text?.trim());
          // The newest page can already hold replies sent after this message.
          const own = messages.findIndex((prior: { id?: string }) => prior.id === messageId);
          const historyEnd = own === -1 ? messages.length : own;
          for (const [index, prior] of messages.entries()) {
            if (index === own) continue;
            const text = prior.text.trim();
            const sentAt =
              prior.metadata?.dateSent instanceof Date
                ? prior.metadata.dateSent.getTime()
                : Date.now();
            if (index < historyEnd && index >= historyEnd - MAX_HISTORY_MESSAGES) {
              await conversationState.appendHistory(
                this.connection.id,
                channelId,
                conversationId,
                {
                  role: prior.author?.isMe ? "assistant" : "user",
                  content: text,
                  authorName: prior.author?.fullName,
                  ...(recentThreadContext && { sourceMessageId: prior.id }),
                  timestamp: sentAt,
                }
              );
            }
            // Seed the durable transcript from the thread's prior messages too.
            if (prior.id) {
              for (const organizationId of routingOrganizationIds) {
                captureChannelMessage({
                  organizationId,
                  connectionId: this.connection.id,
                  platform,
                  channelId,
                  threadId:
                    conversationId !== channelId ? conversationId : null,
                  platformMessageId: prior.id,
                  authorId: prior.author?.userId,
                  authorName: prior.author?.fullName,
                  teamId: teamId ?? null,
                  isBot: prior.author?.isMe === true,
                  text,
                  occurredAt: new Date(sentAt),
                });
              }
            }
          }
          backfillSucceeded = true;
        } else {
          // Adapter doesn't expose fetchMessages — nothing to retry, treat
          // as "successful" so we don't hammer it on every event.
          backfillSucceeded = true;
        }
      } catch (error) {
        logger.warn(
          { connectionId: this.connection.id, channelId, error: String(error) },
          "Thread backfill failed; will retry on next event"
        );
      }
      if (!backfillSucceeded) {
        threadHistoryUnavailable = true;
        await conversationState.releaseThreadBackfill(
          this.connection.id,
          thread.id
        );
      }
    }

    const backgroundRuns = await queueAutomationActivations({
      matches: backgroundAutomations,
      signal: {
        ...automationPlan.signal,
        input_text: messageText,
      },
    });
    await dispatchAutomationRunsBestEffort(backgroundRuns);

    // `reply_to_source` Automations answer through the chat transport and never
    // write a `automation` run row, so they are invisible to the cooldown claim
    // `createAutomationEventRun` makes for background targets above. Claiming the
    // same cursor here is what stops `min_cooldown_seconds` being a debounce on
    // one half of the feature and a silent no-op on the other.
    const replyTargetsOffCooldown: ChatReplyActivation[] = [];
    for (const candidate of replyAutomations) {
      // `minCooldownSeconds` is a feature-enabled hint carried on the match, so
      // an ordinary chat Automation (the 0 default) skips the serialized
      // pre-enqueue claim and cannot be dropped by it. Automations that opted in
      // re-read and consume the window under the per-Automation lock; claim
      // failures propagate out of this handler.
      if (
        candidate.minCooldownSeconds > 0 &&
        !(await this.automationCooldown.claim(candidate.automationId))
      ) {
        continue;
      }
      replyTargetsOffCooldown.push(candidate);
    }
    // Every reply Automation being suppressed is not the same as none matching:
    // fall through to the empty-targets return rather than the owner-agent
    // fallback, or a debounced Automation would be answered by a plain chat turn.
    if (replyAutomations.length > 0 && replyTargetsOffCooldown.length === 0) {
      return;
    }

    const directTargets =
      replyTargetsOffCooldown.length > 0
        ? replyTargetsOffCooldown.map((candidate) => ({
            agentId: candidate.agentId,
            organizationId: candidate.organizationId,
            // A device Automation's model belongs to its local CLI registry.
            // Cloud replies resolve the managed agent's own model instead.
            model: candidate.deviceWorkerId ? undefined : candidate.model ?? undefined,
            executionConfig: candidate.executionConfig ?? undefined,
            automationId: candidate.automationId,
            minCooldownSeconds: candidate.minCooldownSeconds,
            instructions: candidate.instructions,
            activeRun: candidate.trigger.active_run ?? "queue",
          }))
        : resolved.source === "automation"
          ? []
          : [
              {
                agentId,
                organizationId: routingOrgId,
                model: resolved.model,
              },
            ];
    if (directTargets.length === 0) return;

    const sharedHistory =
      (await conversationState?.getHistory(
        this.connection.id,
        channelId,
        conversationId
      )) ?? [];
    const recentThreadEntries = recentThreadContext
      ? await conversationState?.getEntries(this.connection.id, channelId, conversationId) ?? []
      : [];
    await conversationState?.appendHistory(
      this.connection.id,
      channelId,
      conversationId,
      {
        role: "user",
        content: messageText,
        authorName: message.author?.fullName,
        ...(recentThreadContext && { sourceMessageId: messageId }),
        timestamp: Date.now(),
      }
    );

    // DM-ness for typed messages and clicks alike comes from ONE structured
    // source: the Chat SDK thread's `isDM`, which the adapter derives from the
    // thread id (`adapter.isDM`) — the same verdict that routes a typed message
    // to `onDirectMessage`. A click carries the SDK thread it happened in.
    // Absent (no SDK thread) is unknown, which fails closed downstream.
    const isDirect: boolean | undefined =
      typeof thread?.isDM === "boolean" ? thread.isDM : undefined;
    for (const target of directTargets) {
      // Provider-authoritative same-tenant evidence, from the platform's own
      // descriptor. Only meaningful for the connection's own organization: a
      // preview bot's workspace says nothing about another org's tenant.
      const senderVouched =
        target.organizationId === this.connection.organizationId &&
        getPlatformDescriptor(platform)?.senderIsSameTenant?.(
          this.connection,
          message.raw
        ) === true;
      const admitted = await this.admitChatSender({
        organizationId: target.organizationId,
        channelId,
        userId,
        teamId,
        isDirect: isDirect === true,
        senderVouched,
        senderDisplayName: message.author?.fullName,
        thread,
      });
      if (!admitted) continue;
      const automationContext = "automationId" in target ? buildAutomationTurnContext(target) : undefined;
      const historyContext = target.organizationId === this.connection.organizationId
        ? recentThreadContext?.({
            entries: recentThreadEntries,
            unavailable: threadHistoryUnavailable || !conversationState,
            // Leaves a retry room for its interrupted-turn note and the sender line.
            budget: CHAT_TURN_OPTIONAL_CONTEXT_CHARS - (automationContext ? automationContext.length + 2 : 0),
          })
        : undefined;
      await this.enqueueUserTurn({
        agentId: target.agentId,
        organizationId: target.organizationId,
        userId,
        channelId,
        conversationId,
        messageId:
          "automationId" in target
            ? `${messageId}:automation:${target.automationId}`
            : messageId,
        messageText,
        isGroup,
        isDirect,
        thread,
        teamId,
        payloadTeamId:
          routing?.payloadTeamId ?? (isGroup ? channelId : platform),
        model: target.model,
        executionConfig:
          "executionConfig" in target ? target.executionConfig : undefined,
        conversationHistory: sharedHistory,
        recordHistory: false,
        ephemeralContext: [automationContext, historyContext].filter(Boolean).join("\n\n") || undefined,
        senderUsername: message.author?.userName,
        senderDisplayName: message.author?.fullName,
        responseThreadId: routing?.responseThreadId ?? thread.id,
        extraMetadata: {
          ...("automationId" in target
            ? {
                automationId: target.automationId,
                automationDeliveryId: automationPlan.signal.delivery_id,
                automationActiveRunPolicy: target.activeRun,
              }
            : {}),
          ...(ingestedFiles.length > 0 && { files: ingestedFiles }),
          ...(sessionReset && { sessionReset: true }),
          ...(senderVouched && { [CHAT_TURN_EVIDENCE_KEYS.senderVouched]: true }),
        },
        spanName: routing?.spanName ?? "message_received",
        logMessage:
          routing?.logMessage ?? "Message enqueued via Chat SDK bridge",
        logExtra: routing?.logExtra,
      });
      if ("automationId" in target && target.minCooldownSeconds === 0) {
        // The turn is already durably enqueued, so this cursor is pure
        // observability: a stamp failure must not abort the remaining targets
        // in this loop, which would silently drop a co-matched Automation.
        await this.automationCooldown
          .markZero(target.automationId)
          .catch(() => undefined);
      }
    }
  }

  /**
   * Gate an inbound turn on its sender's chat authority
   * (orchestration/chat-turn-actor.ts) before it is queued. A linked member
   * always passes, untouched. Every unlinked sender is rate-limited per
   * organization + platform + sender through the shared Postgres-backed
   * limiter; over the limit, the message gets no turn. Reply-only and
   * public-visitor turns also share one per-organization ceiling on the same
   * limiter (UNLINKED_ORGANIZATION_TURNS_PER_HOUR). A sender whose turn
   * cannot use the workspace (reply-only, public visitor) is also told so by a
   * fixed server-posted notice, at most once per notice window. The mint
   * re-derives the same authority from the same evidence when it signs the
   * turn's token.
   *
   * Returns whether the message gets a turn. The notice never blocks it.
   */
  private async admitChatSender(args: {
    organizationId: string | undefined;
    channelId: string;
    userId: string;
    teamId: string | undefined;
    isDirect: boolean;
    senderVouched: boolean;
    senderDisplayName?: string;
    thread: any;
  }): Promise<boolean> {
    const platform = this.connection.platform;
    const actor = await this.resolveTurnActor({
      organizationId: args.organizationId,
      senderId: args.userId,
      claims: { platform, teamId: args.teamId },
      evidence: { isDirectMessage: args.isDirect, senderVouched: args.senderVouched },
    });
    // Keyed on the sender being unlinked, not on the tier: a linked member in
    // a group conversation is `org_shared` too, and is never limited.
    if (!actor || actor.actorUserId) return true;

    const sender = {
      organizationId: args.organizationId,
      platform,
      teamId: args.teamId,
      senderId: args.userId,
    };
    const limiter = getRateLimiter();
    // Awaited against the shared counter: admission is already async, and a
    // replica's empty cache must not admit turns another replica spent.
    const turns = await limiter.consume(chatSenderLimitKey("turns", sender), {
      limit: UNLINKED_SENDER_TURNS_PER_HOUR,
      windowSeconds: 60 * 60,
    });
    if (!turns.allowed) {
      logger.info(
        { platform, organizationId: args.organizationId, connectionId: this.connection.id, access: actor.access },
        "Unlinked chat sender is over its turn limit — no agent turn"
      );
      return false;
    }

    if (actor.access === "reply_only" || actor.access === "public_visitor") {
      // One ceiling for the whole workspace, so many throwaway senders cannot
      // multiply the per-sender limit. Over it the message gets no turn and no
      // notice. A vouched sender (org_shared) is not counted.
      if (args.organizationId) {
        const organizationTurns = await limiter.consume(chatOrganizationLimitKey(args.organizationId), {
          limit: UNLINKED_ORGANIZATION_TURNS_PER_HOUR,
          windowSeconds: 60 * 60,
        });
        if (!organizationTurns.allowed) {
          logger.info(
            { platform, organizationId: args.organizationId, connectionId: this.connection.id, access: actor.access },
            "Organization is over its unlinked chat turn ceiling — no agent turn"
          );
          return false;
        }
      }
      const supportsIdentityLink = !!args.organizationId &&
        chatIdentityLinkKey(platform, args.teamId, args.userId) !== null;
      // In a group served by another workspace's bot, an ordinary DM routes
      // to the bot's home workspace. Carry the authorized group destination
      // into the private offer, using only the sender authenticated by chat.
      const foreignGroup = args.thread?.isDM === false &&
        !!this.connection.organizationId && args.organizationId !== this.connection.organizationId;
      if (foreignGroup && supportsIdentityLink && args.organizationId) {
        const linkNotice = await limiter.consume(chatSenderLimitKey("link", sender), {
          limit: 1,
          windowSeconds: CHAT_IDENTITY_LINK_TTL_SECONDS,
        });
        if (!linkNotice.allowed) return true;
        const offered = await this.offerForeignGroupIdentityLink(
          args.organizationId, args.userId, args.teamId, args.senderDisplayName, actor.access,
        );
        if (offered) return true;
      }
      const canLink = args.isDirect && supportsIdentityLink;
      // A group notice must not suppress the private link, and an expired
      // link must be replaceable on the sender's next DM.
      const noticeKey = chatSenderLimitKey(canLink ? "link" : "notice", sender);
      const notice = await limiter.consume(noticeKey, {
        limit: 1,
        windowSeconds: canLink ? CHAT_IDENTITY_LINK_TTL_SECONDS : CHAT_ACCESS_NOTICE_WINDOW_SECONDS,
      });
      if (notice.allowed) {
        const webOrigin = webOriginFromGateway(this.publicGatewayUrl);
        // The one-click link goes to a direct message only: in a group anyone
        // reading the thread could redeem it as their own. It is minted inside
        // this once-per-window notice, so it adds no messages of its own, and
        // remembers this thread so the confirmation lands where it was offered.
        const linkToken =
          canLink && args.organizationId
            ? await mintChatIdentityLink({
                organizationId: args.organizationId,
                connectionId: this.connection.id,
                platform,
                teamId: args.teamId,
                senderId: args.userId,
                senderDisplayName: args.senderDisplayName,
                replyTarget: {
                  channelId: args.channelId,
                  ...(typeof args.thread?.id === "string" && { threadId: args.thread.id }),
                },
              }).catch((error) => {
                logger.warn(
                  { platform, connectionId: this.connection.id, error: String(error) },
                  "Failed to mint a chat identity link; posting the notice without one"
                );
                return null;
              })
            : null;
        const linkUrl = linkToken
          ? `${webOrigin}/connect/chat-identity?token=${encodeURIComponent(linkToken)}`
          : null;
        // The link page also joins a public workspace, so its public page is
        // only the fallback when no link could be offered.
        const slug =
          actor.access === "public_visitor" && !linkUrl
            ? await getOrganizationSlug(args.organizationId).catch(() => null)
            : null;
        const joinUrl = slug ? `${webOrigin}/${encodeURIComponent(slug)}` : null;
        try {
          const noticeText = foreignGroup && supportsIdentityLink && actor.access === "reply_only"
            ? "I can't use this workspace's tools for you yet. I couldn't send you a private account link. Ask a workspace admin for help."
            : chatAccessNotice(actor.access, joinUrl, linkUrl,
                !args.isDirect && supportsIdentityLink && !foreignGroup);
          await args.thread.post(noticeText);
          logger.info(
            { platform, organizationId: args.organizationId, connectionId: this.connection.id, access: actor.access },
            "Posted the chat access notice to an unlinked sender"
          );
        } catch (error) {
          // The notice is advice; the turn still answers without it. Release
          // its window so a later message can retry the failed send.
          await limiter.refund(noticeKey, notice);
          logger.warn(
            { platform, connectionId: this.connection.id, error: String(error) },
            "Failed to post the chat access notice"
          );
        }
      }
    }
    return true;
  }

  private async offerForeignGroupIdentityLink(
    organizationId: string,
    senderId: string,
    teamId: string | undefined,
    senderDisplayName: string | undefined,
    access: "reply_only" | "public_visitor",
  ): Promise<boolean> {
    const { id: connectionId, platform } = this.connection;
    try {
      await this.manager.postDirectMessage(connectionId, senderId, async (replyTarget) => {
        const token = await mintChatIdentityLink({
          organizationId, connectionId, platform, teamId, senderId, senderDisplayName, replyTarget,
        });
        if (!token) throw new Error("Could not mint a private account link");
        const webOrigin = webOriginFromGateway(this.publicGatewayUrl);
        const linkUrl = `${webOrigin}/connect/chat-identity?token=${encodeURIComponent(token)}`;
        const slug = await getOrganizationSlug(organizationId).catch(() => null);
        return `${slug ? `Workspace ${slug}\n\n` : ""}${chatAccessNotice(access, null, linkUrl)}`;
      });
      return true;
    } catch {
      // Provider error bodies can echo the private link. Keep them out of logs.
      // Keep the link window spent since a timed-out post may have been sent.
      logger.warn({ platform, connectionId, organizationId }, "Could not offer a private account link for a foreign chat group");
      return false;
    }
  }

  /**
   * Shared enqueue tail for inbound turns. Owns the history append, payload
   * build, queue enqueue, and typing indicator that `handleMessage` and
   * `ingestClick` both perform identically; each caller supplies its
   * inbound-specific fields (message text, sender hints, span name, …).
   *
   * `senderDisplayName` doubles as the history `authorName` — both callers
   * pass the same value for the two.
   */
  private async enqueueUserTurn(args: {
    agentId: string;
    /** Org the turn runs under. For preview connections this is the linked
     * Automation's org (cross-org), not necessarily the connection's org. */
    organizationId: string | undefined;
    userId: string;
    channelId: string;
    conversationId: string;
    messageId: string;
    messageText: string;
    isGroup: boolean;
    /**
     * Authoritative DM flag from the SDK thread for messages and clicks.
     * Absent when no SDK thread verdict is available.
     */
    isDirect?: boolean;
    thread: any;
    /**
     * Platform-native team/workspace id (Slack: team_id) carried on
     * platformMetadata as a Chat-SDK ephemeral/DM routing hint. Undefined for
     * platforms with no workspace concept (Telegram, etc.).
     */
    teamId: string | undefined;
    /** The `teamId` field passed to `buildMessagePayload` (routing key). */
    payloadTeamId: string;
    /**
     * Per-Automation model override — a `provider/model` ref. When set it wins
     * the layered fallback at enqueue; undefined =
     * fall back to the agent, then org, default.
     */
    model?: string;
    /** The reply Automation's saved run settings; only `effort` is read here. */
    executionConfig?: LegacyAutomationExecutionConfig;
    ephemeralContext?: string;
    senderUsername?: string;
    senderDisplayName?: string;
    responseThreadId?: string;
    extraMetadata?: Record<string, unknown>;
    conversationHistory?: Awaited<
      ReturnType<ConversationStateStore["getHistory"]>
    >;
    recordHistory?: boolean;
    spanName: string;
    logMessage: string;
    logExtra?: Record<string, unknown>;
  }): Promise<void> {
    const {
      agentId,
      organizationId,
      userId,
      channelId,
      conversationId,
      messageId,
      messageText,
      isGroup,
      isDirect,
      thread,
      teamId,
      payloadTeamId,
      model,
      executionConfig,
      ephemeralContext,
      senderUsername,
      senderDisplayName,
      responseThreadId,
      extraMetadata,
      conversationHistory: suppliedConversationHistory,
      recordHistory = true,
      spanName,
      logMessage,
      logExtra,
    } = args;
    if (!organizationId) {
      throw new Error("organizationId is required for agent message routing");
    }
    const platform = this.connection.platform;

    const conversationState = this.conversationState();
    const conversationHistory =
      suppliedConversationHistory ??
      (await conversationState?.getHistory(
        this.connection.id,
        channelId,
        conversationId
      )) ??
      [];

    if (recordHistory) {
      await conversationState?.appendHistory(
        this.connection.id,
        channelId,
        conversationId,
        {
          role: "user",
          content: messageText,
          authorName: senderDisplayName,
          timestamp: Date.now(),
        }
      );
    }

    // Build payload and enqueue
    const traceId = generateTraceId(messageId);
    const agentSettingsStore = this.services.getAgentSettingsStore();

    // Create root span for distributed tracing
    const { span: rootSpan, traceparent } = createRootSpan(spanName, {
      "lobu.agent_id": agentId,
      "lobu.message_id": messageId,
      "lobu.platform": platform,
      "lobu.connection_id": this.connection.id,
    });

    // createRootSpan does not make the span active. Logs inside this handler
    // only see it when the body runs in the span context.
    const traced = async (): Promise<void> => {
    try {
      // A per-Automation model override arrives on the resolved channel Automation
      // and wins the layered fallback; otherwise the agent/org
      // default resolves inside resolveAgentOptions. organizationId lets the org
      // default tail fire on this path.
      const agentOptions = await resolveAgentOptions(
        agentId,
        model ? { model } : {},
        agentSettingsStore,
        organizationId
      );
      const effort = executionConfig?.effort;
      if (typeof effort === "string" && effort.trim()) {
        agentOptions.effort = effort.trim();
      }

      const modelResolution = await resolveModelProvider({
        catalog: this.services.getProviderCatalogService?.(),
        publicGatewayUrl: this.services.getPublicGatewayUrl(),
        agentId,
        organizationId,
        userId,
        modelRef: agentOptions.model,
      });
      if (modelResolution.kind === "error") {
        logger.warn(
          { traceId, agentId, organizationId, model: agentOptions.model },
          "Rejecting inbound message before enqueue: no connected+routable model provider"
        );
        // Resolve the CTA kind to a URL and render through the SAME shared card
        // path the terminal-error bridge uses — native button, platform-
        // agnostic, no URL inlined in prose.
        const gatewayUrl = this.services.getPublicGatewayUrl();
        const ctaUrl =
          modelResolution.cta === "provider-connect"
            ? await buildProviderConnectUrl(gatewayUrl, organizationId, {
                provider: modelResolution.provider,
                model: modelResolution.model,
                reason: "model_provider_not_connected",
                agentId,
              })
            : await buildAgentSettingsUrl(gatewayUrl, organizationId, agentId);
        const label =
          modelResolution.cta === "provider-connect"
            ? "Connect a provider"
            : "Choose a model";
        await thread.post(
          buildCtaCardPayload({
            text: modelResolution.text,
            url: ctaUrl,
            label,
          })
        );
        return;
      }
      if (modelResolution.kind === "fallback") {
        // The configured model's provider isn't connected, but the org has
        // another one that is. Run on it rather than dead-ending, and record
        // the swap so the divergence is visible in logs/traces.
        logger.warn(
          {
            traceId,
            agentId,
            organizationId,
            configuredModel: modelResolution.from,
            fallbackModel: modelResolution.model,
            fallbackProvider: modelResolution.to,
          },
          "Configured model provider not connected; falling back to a connected provider"
        );
        agentOptions.model = modelResolution.model;
      }

      // Link back to the source message so the agent's per-run context can show
      // it. Undefined for platforms/inputs where no correct URL exists.
      const conversationUrl = buildConversationUrl({
        platform,
        channelId,
        messageId,
      });

      const payload = buildMessagePayload({
        platform,
        userId,
        botId: platform,
        conversationId,
        teamId: payloadTeamId,
        agentId,
        organizationId,
        messageId,
        messageText,
        ephemeralContext,
        channelId,
        platformMetadata: {
          traceId,
          traceparent: traceparent || undefined,
          agentId,
          chatId: channelId,
          senderId: userId,
          senderUsername,
          senderDisplayName,
          // Preserve known absence through queued JSON so token minting does
          // not mistake the worker routing key for a native provider team.
          teamId: teamId ?? null,
          conversationUrl,
          isGroup,
          connectionId: this.connection.id,
          responseChannel: channelId,
          responseId: messageId,
          responseThreadId,
          conversationHistory:
            conversationHistory.length > 0 ? conversationHistory : undefined,
          ...extraMetadata,
          ...(typeof isDirect === "boolean" ? { isDirect } : {}),
        },
        agentOptions,
      });

      const queueProducer = this.services.getQueueProducer();
      await queueProducer.enqueueMessage(payload);

      logger.info(
        {
          traceId,
          traceparent,
          messageId,
          agentId,
          connectionId: this.connection.id,
          ...logExtra,
        },
        logMessage
      );

      // Show typing indicator
      try {
        await thread.startTyping?.("Processing...");
      } catch {
        // best effort
      }
    } finally {
      rootSpan?.end();
    }
    };
    await runInSpanContext(rootSpan, traced);
  }

  /**
   * Feed a button-click into the same enqueue pipeline as a typed inbound
   * message. Chat SDK filters bot self-posts via `isMe`, so posting the
   * clicked value back into the thread does NOT trigger `handleMessage` —
   * this method is what makes a question-click actually become a new
   * worker turn.
   *
   * The caller supplies the original PostedQuestion context (userId,
   * channelId, conversationId, teamId, agentId) so routing stays identical
   * to the original session. The clicked `value` becomes the new
   * `messageText`.
   */
  async ingestClick(params: {
    userId: string;
    channelId: string;
    conversationId: string;
    teamId?: string;
    authorName?: string;
    authorUsername?: string;
    value: string;
    thread: any;
    responseThreadId?: string;
    interactionId?: string;
  }): Promise<void> {
    const {
      userId,
      channelId,
      conversationId,
      teamId,
      authorName,
      authorUsername,
      value,
      thread,
      responseThreadId,
      interactionId,
    } = params;

    await this.handleMessage(
      thread,
      {
        id: interactionId ?? `interaction-${randomUUID()}`,
        text: value,
        author: {
          userId,
          userName: authorUsername,
          fullName: authorName,
          isBot: false,
          isMe: false,
        },
        raw: teamId ? { team_id: teamId } : {},
        metadata: { dateSent: new Date() },
        attachments: [],
        isMention: false,
      },
      "interaction",
      {
        channelId,
        conversationId,
        responseThreadId: responseThreadId ?? conversationId,
        payloadTeamId: teamId || this.connection.platform,
        spanName: "question_click_received",
        logMessage: "Question click enqueued via Chat SDK bridge",
        logExtra: { value },
      }
    );
  }
}
