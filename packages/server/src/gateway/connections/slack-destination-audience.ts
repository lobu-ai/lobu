import type { DestinationAudienceSource } from "@lobu/connector-sdk";
import { orgContext } from "../../lobu/stores/org-context.js";
import { resolveSecretValue } from "../secrets/index.js";
import { loadBotTokenRef, slackSecretStore } from "./slack-bot-token.js";
import { createSlackWebApi } from "./slack-web.js";

/**
 * Who sees a Slack post: read from `conversations.info` with the connection's
 * own bot token. Slack Connect is external even when the channel is private.
 *
 * The policy evaluator imports this module, so it reads the token from the
 * stored connection with leaf modules only. Going through the chat manager
 * pulls the tool registry into the evaluator's import cycle, and an unlucky
 * load order then registers a tool whose handler is still undefined.
 */
export const slackDestinationAudienceSource: DestinationAudienceSource = {
  connectorKey: "slack",
  async destinationAudience(connection, channelId) {
    const { organizationId, connectionId } = connection;
    const tokenRef = await loadBotTokenRef(connectionId, organizationId);
    const botToken = await orgContext.run({ organizationId }, () =>
      resolveSecretValue(slackSecretStore(), tokenRef)
    );
    if (!botToken) throw new Error("Slack bot token is missing");
    const channel = await createSlackWebApi().conversationInfo(
      botToken,
      channelId
    );
    if (channel.isExtShared) return "external";
    if (channel.isPrivate || channel.isIm || channel.isMpim) return "private";
    return "workspace";
  },
};
