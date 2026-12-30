/**
 * Slack capability descriptor: routing-info extraction, the file handler
 * built on the Chat SDK Postable.files path, and the per-agent identity
 * instruction provider. (Slack OAuth/coordinator semantics stay in
 * `SlackConnectionCoordinator` — it is connection lifecycle, not a per-message
 * capability.)
 */

import { createLogger } from "@lobu/core";
import { stripPlatformPrefix } from "../../channels/bound-channels.js";
import type { IFileHandler } from "../../platform/file-handler.js";
import { SlackInstructionProvider } from "../slack-instruction-provider.js";
import { createSlackWebApi } from "../slack-web.js";
import { isSlackConfig } from "../types.js";
import type { PlatformConnection } from "../types.js";
import { postFileToChatTarget, streamToBuffer } from "./shared.js";
import { withSlackDeliveryErrors } from "./slack-adapter.js";
import type {
  ChatPlatformDescriptor,
  ChatPlatformInstance,
  NoticeChannelContext,
  NoticeChannelScope,
} from "./types.js";

const logger = createLogger("slack-platform");

function createSlackFileHandler(
  instance: ChatPlatformInstance
): IFileHandler | undefined {
  if (!isSlackConfig(instance.connection.config)) return undefined;
  if (typeof instance.connection.config.botToken !== "string") {
    return undefined;
  }
  const platform = instance.connection.platform;

  // For Slack, `conversationId` is the Chat SDK's canonical `thread.id`
  // (`slack:{channel}:{parent_thread_ts}`) for group threads, or the bare
  // channel id for DMs/channel-level posts (no thread_ts).
  const parseSlackThread = (
    channelId: string,
    conversationId?: string
  ): { channel: string; threadTs?: string } => {
    // Token-bound worker channel ids are canonical (`slack:D0123`); strip so
    // the fallbacks below can't rebuild a double-prefixed key.
    const nativeChannel = stripPlatformPrefix("slack", channelId);
    if (conversationId?.startsWith("slack:")) {
      const [, channel, threadTs] = conversationId.split(":");
      return {
        channel: channel || nativeChannel,
        threadTs: threadTs && threadTs !== "" ? threadTs : undefined,
      };
    }
    return { channel: nativeChannel };
  };

  return {
    // Use the Chat SDK's Postable.files mechanism — the slack adapter handles
    // files.uploadV2 internally. We resolve a Thread (in-thread reply) or
    // Channel (top-level) and post a Postable carrying the file buffer.
    uploadFile: async (fileStream, options) => {
      const target = parseSlackThread(options.channelId, options.threadTs);
      const buffer = await streamToBuffer(fileStream);

      const sent = await postFileToChatTarget(
        instance,
        {
          threadId: target.threadTs
            ? `${platform}:${target.channel}:${target.threadTs}`
            : undefined,
          channelKey: `${platform}:${target.channel}`,
        },
        {
          raw: options.initialComment || "",
          files: [{ data: buffer, filename: options.filename }],
        }
      );

      const uploadedFile = (sent?.attachments || sent?.files || [])[0] as
        | { id?: string; permalink?: string; name?: string; size?: number }
        | undefined;
      const fileId = String(
        uploadedFile?.id || sent?.id || sent?.messageId || sent?.ts || ""
      );
      return {
        fileId,
        permalink: uploadedFile?.permalink || "",
        name: uploadedFile?.name || options.filename,
        size: Number(uploadedFile?.size || buffer.length),
      };
    },
  };
}

/**
 * A tenant's OAuth-installed workspace bot has no owning agent — routing is by
 * tagged Automations created through `/lobu link`. Until the tenant links a
 * channel, an ordinary message resolves to nothing and earns the notice. A
 * connection with no known workspace cannot produce a usable deep link, so it
 * suppresses the notice instead of posting one that names nothing.
 */
async function resolveSlackNoticeChannelScope(
  connection: PlatformConnection,
  ctx: NoticeChannelContext
): Promise<NoticeChannelScope | null> {
  const storedTeamId = connection.metadata?.teamId;
  if (!storedTeamId) return null;
  // The inbound event may omit team_id; the connection always carries one —
  // that is the gate above — so the deep link stays workspace-scoped either way.
  const teamId = ctx.teamId ?? storedTeamId;

  // Best-effort `#general` for the link label, via this connection's own bot
  // token. Any failure (no token, not in channel, rate limit) falls back to the
  // channel id in the UI and must never block the notice.
  let channelName: string | undefined;
  try {
    // Dynamic by measurement, not taste. Importing `authz/slack-acl-sync.js`
    // statically here drags this module — and through it the registry — into
    // the server's import cycles: `madge --circular packages/server/src`
    // counts 2 cycles containing `platforms/index.ts` on main and 29 with that
    // one edge added; dropping it returns the count to 2. That matters because
    // `index.ts` builds PLATFORM_REGISTRY at module-eval time from
    // `const slackPlatform`, so a registry inside a cycle can be read in its
    // TDZ on an unlucky entry order and hand back an `undefined` descriptor.
    // A call-time import cannot join a module-evaluation cycle, which is what
    // keeps the registry out. (`createAdapter` below defers the adapter SDK
    // the same way.)
    const { resolveSlackBotIdentity } = await import(
      "../../../authz/slack-acl-sync.js"
    );
    const slackWeb = createSlackWebApi();
    const identity = await resolveSlackBotIdentity(
      {
        installStore: ctx.stores.getAppInstallationStore(),
        secretStore: ctx.stores.getSecretStore(),
        slackWeb,
      },
      { organizationId: ctx.organizationId, teamId, connectionId: connection.id }
    );
    if (identity?.token) {
      const info = await slackWeb.conversationInfo(
        identity.token,
        stripPlatformPrefix(connection.platform, ctx.channelId)
      );
      channelName = info.name ?? undefined;
    }
  } catch (err) {
    logger.debug(
      { channelId: ctx.channelId, error: String(err) },
      "unlinked-notice: channel name lookup failed (using id)"
    );
  }
  return { teamId, channelName };
}

/**
 * The connection's workspace name. An OAuth install stores Slack's `team_name`
 * (and a named BYO connection its display name) as `teamName`; a legacy
 * bring-your-own app connection stored none, so ask Slack whose workspace its
 * bot token belongs to. The connection is one workspace, whatever the channel.
 */
async function fetchSlackWorkspaceLabel(
  instance: ChatPlatformInstance
): Promise<string | null> {
  const { config, metadata } = instance.connection;
  const stored = metadata?.teamName;
  if (typeof stored === "string" && stored.trim()) return stored.trim();
  if (!isSlackConfig(config) || !config.botToken) return null;
  const botToken =
    typeof config.botToken === "function"
      ? await config.botToken()
      : config.botToken;
  if (!botToken) return null;
  return (await createSlackWebApi().authTest(botToken)).teamName ?? null;
}

/**
 * Slack vouches for a sender whose HOME workspace is the installation's
 * workspace. Shared-channel (Slack Connect) events carry the sender's own team
 * as `user_team` (and the originating team as `source_team`); an ordinary event
 * carries `team`. An interaction replay's `team_id` is only a routing target,
 * not evidence of the sender's home workspace.
 * The installation's workspace is the connection's stored tenant, never the
 * event's: a Grid org-wide install (enterprise `E…`) vouches for nobody here.
 */
function slackSenderIsSameTenant(connection: PlatformConnection, rawMessage: unknown): boolean {
  const installTeam = connection.metadata?.teamId;
  // A workspace id starts with `T`; a Grid enterprise id (`E…`) never does.
  if (typeof installTeam !== "string" || !installTeam.startsWith("T")) return false;
  const raw = rawMessage as Record<string, unknown> | null | undefined;
  if (!raw || typeof raw !== "object") return false;
  const senderTeam = raw.user_team ?? raw.team;
  if (typeof senderTeam !== "string" || senderTeam !== installTeam) return false;
  return raw.source_team === undefined || raw.source_team === installTeam;
}

export const slackPlatform: ChatPlatformDescriptor = {
  revokeManagedConnection: async (connection, deps, opts) => {
    // Call-time for the reason given at the ACL import above: the install store
    // refreshes approval cards through the notification service, which reads
    // this registry. A static import fails registry-import-order.test.ts.
    const { deleteSlackInstall } = await import("../../../lobu/stores/slack-installations.js");
    return deleteSlackInstall(
      deps.getAppInstallationStore(), deps.getSecretStore(), connection.id,
      { skipConnectionTombstone: opts?.skipTombstone },
    );
  },
  requiredConfigKeys: ["botToken", "signingSecret"],

  // Keep the SDK lazy-loaded per platform, with Slack-owned error normalization.
  createAdapter: async (c) =>
    withSlackDeliveryErrors((await import("@chat-adapter/slack")).createSlackAdapter(c)),

  extractRoutingInfo: (body) => {
    const slack = body.slack as
      | { channel?: string; thread?: string; team?: string }
      | undefined;
    if (!slack?.channel) return null;
    return {
      channelId: slack.channel,
      conversationId: slack.thread,
      teamId: slack.team,
    };
  },

  // Chat Automation projections key Slack channels by the canonical
  // `slack:<id>` the bridge looks bindings up with (`thread.channelId`), but a
  // slash command hands us the bare `C…`/`D…`. A value that already carries a
  // transport prefix is left alone.
  canonicalChannelId: (channelId) =>
    /^[a-z]+:/i.test(channelId) ? channelId : `slack:${channelId}`,

  // `#` is how a Slack channel is written, and the stored name may or may not
  // already carry it.
  formatChannelLabel: (name) => `#${name.replace(/^#/, "")}`,

  fetchWorkspaceLabel: fetchSlackWorkspaceLabel,

  // Inbound Slack events carry the REAL workspace `T…`; the enterprise `E…` of
  // a Grid org is not a workspace and must never be bound to.
  bindableTeamId: (teamId) => /^T[A-Z0-9]+$/i.test(teamId),

  // Slack gives every top-level channel message a fresh thread id
  // (`slack:C…:<message-ts>`).
  channelMessagesMintFreshThreadIds: true,

  resolveNoticeChannelScope: resolveSlackNoticeChannelScope,

  senderIsSameTenant: slackSenderIsSameTenant,

  createFileHandler: createSlackFileHandler,

  getInstructionProvider: (manager) => new SlackInstructionProvider(manager),
};
