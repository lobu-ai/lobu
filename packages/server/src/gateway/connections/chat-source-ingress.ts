/**
 * Source ingress for connector-transport chat (WhatsApp Web).
 *
 * A paired device delivers message REFERENCES, never bodies. When a reference
 * may be answered by a reply Automation, the source delivery commits one job
 * (`runs/chat-ingress-jobs.ts`) with its receipt. This worker turns that job
 * into at most one admitted chat message:
 *
 *   1. jobs of one connection run in source order;
 *   2. the connection is hydrated from its CURRENT row (status, owner, and the
 *      connector still declaring a reply-capable event);
 *   3. the candidate Automations must still be authorized source subscribers;
 *   4. the message is read through the live feed read as one of them, so the
 *      source-read authorization, device dispatch and scrubbing all apply;
 *   5. the platform names the row's chat, and turns it into a chat message
 *      unless nothing should answer it (own, system, revoked, broadcast);
 *   6. the hydrated message is matched again per Automation (its first
 *      matching trigger wins); background targets are queued on the source
 *      signal, and a group reply needs the message to mention the bot (the
 *      platform's mention flag) or an Automation scoped to that group;
 *      app commands run independently of agent activation;
 *   7. a message sent before a reply Automation's latest database update
 *      gets no reply from it (a device replays older references when a feed
 *      is subscribed again);
 *   8. the bridge runs its normal reply path for the one reply Automation
 *      that answers it (the latest explicit binding, otherwise the oldest match),
 *      and every post it makes for the message (a command's confirmation, a
 *      notice) goes through the platform's keyed send, so a retried job
 *      adopts the first send instead of dispatching another.
 *
 * It never goes through `chat.processMessage`: the Chat SDK writes its dedupe
 * marker before handling, so a failed attempt's retry would be dropped.
 *
 * A settled ingress logs its disposition and best-effort stores it in
 * `run_metadata.disposition`. This identifies an ingress skip or handoff;
 * "admitted" does not guarantee a reply, since the bridge still applies its
 * own gates. If the metadata write fails, the log retains the disposition.
 * A job that exhausts its retries is recorded as a failed run.
 */

import { createLogger } from "@lobu/core";
import {
  dispatchAutomationRunsBestEffort,
  findMatchingAutomationActivations,
  planAutomationActivations,
  queueAutomationActivations,
} from "../../automations/activation.js";
import { getDb, pgBigintArray } from "../../db/client.js";
import { readSourceFeed } from "../../lib/connector-pushdown.js";
import { orgContext } from "../../lobu/stores/org-context.js";
import { CHAT_SOURCE_INGRESS_QUEUE, type ChatSourceIngressJob } from "../../runs/chat-ingress-jobs.js";
import { sourceFeedSubscriptions } from "../../runs/source-feed-subscriptions.js";
import type { QueueJob } from "../infrastructure/queue/types.js";
import type { ChatInstanceManager } from "./chat-instance-manager.js";
import {
  isEarlyDispatchableChatCommand,
  postChatCommandReplies,
} from "./message-handler-bridge.js";
import { getResponseStrategy } from "./platform-strategies/index.js";
import { getPlatformDescriptor } from "./platforms/index.js";
import { resolveChatTarget } from "./platforms/shared.js";

const logger = createLogger("chat-source-ingress");
const SOURCE_READ_TIMEOUT_MS = 60_000;

/** Where ingress stopped, or whether it handed off to the chat bridge. */
type ChatSourceDisposition =
  /** Handed to the reply path of one reply Automation. */
  | "admitted"
  /** The connection is no longer an active chat transport. */
  | "not_chat_transport"
  /** No candidate Automation is still an authorized source subscriber. */
  | "no_subscribed_reply_automation"
  /** Nothing answers it: the account's own, system, revoked or broadcast message. */
  | "not_answerable"
  /** No reply trigger matches this message. */
  | "no_matching_reply_trigger"
  /** A group message that neither addresses the bot nor has a trigger scoped to its group. */
  | "group_not_addressed"
  /** The reference carries no source timestamp, so its age cannot be checked. */
  | "missing_source_time"
  /** Sent before every matching reply Automation's latest update (a replay). */
  | "older_than_reply_automation";

export async function handleChatSourceIngress(
  manager: ChatInstanceManager,
  job: QueueJob<ChatSourceIngressJob>,
): Promise<void> {
  const { organizationId, connectionId, feedId, signal } = job.data;
  const sql = getDb();
  // Source order: a message waits until every older one on its connection has
  // been admitted or dead-lettered. The deferral spends no attempt.
  const [older] = await sql`
    SELECT 1 FROM runs
    WHERE connection_id = ${connectionId} AND run_type = 'internal'
      AND queue_name = ${CHAT_SOURCE_INGRESS_QUEUE} AND id < ${Number(job.id)}
      AND status IN ('pending', 'claimed', 'running')
    LIMIT 1
  `;
  if (older) {
    throw Object.assign(new Error("An older message on this connection is still being admitted"), { deferral: true });
  }

  const disposition = await orgContext.run({ organizationId }, async (): Promise<ChatSourceDisposition> => {
    // Recheck the current executor as well as source admission: a queued job
    // may outlive a switch to external, reference-only capture.
    const subscribed = new Set(
      (await sourceFeedSubscriptions(sql, organizationId, feedId))
        .filter((s) => s.executorKind !== "external").map((s) => s.automationId),
    );
    const candidates = job.data.automationIds.filter((id) => subscribed.has(id));
    if (candidates.length === 0) return "no_subscribed_reply_automation";

    const runtimeId = String(connectionId);
    if (!(await manager.warmConnection(runtimeId))) return "not_chat_transport";
    const instance = manager.getInstance(runtimeId);
    const descriptor = instance && getPlatformDescriptor(instance.connection.platform);
    if (!instance || !descriptor?.parseSourceMessage) return "not_chat_transport";

    const read = await readSourceFeed({
      // Server-side ingress for a subscribed Automation: no chat caller.
      scope: { organizationId, principal: null, chatAccess: null, reader: null },
      automationId: candidates[0],
      feedId,
      query: `id:${signal.resource_ref}`,
      limit: 1,
      deadlineAt: Date.now() + SOURCE_READ_TIMEOUT_MS,
    });
    const row = read.rows.find((candidate) => candidate.id === signal.resource_ref);
    // The reference can arrive before the device's history has the message;
    // the queue retries, and dead-letters a message that never appears.
    if (!row) throw new Error(`Source message ${signal.resource_ref} is not readable`);

    const adapter = instance.chat.getAdapter(instance.connection.platform);
    const parsed = descriptor.parseSourceMessage(adapter, row);
    const message = parsed?.message ?? null;
    // A message nothing answers still activates background triggers on its chat.
    // The mention attributes match the chat bridge's own signal, so a
    // `mention_only` trigger reads the same flag on every chat transport.
    const isMention = message?.isMention === true;
    const hydrated = parsed
      ? {
          ...signal,
          attributes: {
            channel_id: parsed.channelId,
            ...(message
              ? { user_id: message.author.userId, is_mention: isMention, mention_only: isMention }
              : {}),
          },
        }
      : signal;
    const plan = planAutomationActivations(
      hydrated,
      (await findMatchingAutomationActivations(organizationId, hydrated, sql))
        .filter((match) => candidates.includes(match.automationId)),
    );
    // Each activation commits in its own transaction (lock, cooldown, run),
    // and is queued once per delivery id, so a retried job does not queue again.
    await dispatchAutomationRunsBestEffort(
      await queueAutomationActivations({ signal, matches: plan.backgroundTargets }),
    );
    if (!parsed || !message) return "not_answerable";
    const thread = await resolveChatTarget(instance.chat, instance.connection.platform, {
      channelId: message.threadId,
      responseThreadId: message.threadId,
      currentMessage: message,
    });
    if (!thread) throw new Error(`Could not open chat thread ${message.threadId}`);

    // The installation's admitted subscription remains the source-read authority.
    // Only after its trigger matches this hydrated message may an explicit chat
    // link change the destination. A foreign link grants no general feed access
    // and cannot provision a listener without an installation-owned responder.
    let replyTargets = plan.replyTargets;
    if (replyTargets.length > 0) {
      const linkedPlan = planAutomationActivations(hydrated,
        await findMatchingAutomationActivations(organizationId, hydrated, sql, { includeAuthorizedChatLinks: true }));
      const foreign = linkedPlan.replyTargets.find((target) => target.organizationId !== organizationId);
      if (foreign) replyTargets = [foreign];
    }

    // Matching triggers may answer DMs. Groups additionally need a mention
    // or a trigger scoped to that group; mention_only was checked above.
    const eligible = replyTargets.filter((target) =>
      thread.isDM === true || isMention || target.trigger.match?.channel_id === parsed.channelId);
    const isCommand = isEarlyDispatchableChatCommand(message.text);
    if (eligible.length === 0 && !isCommand) {
      return replyTargets.length === 0 ? "no_matching_reply_trigger" : "group_not_addressed";
    }
    if (!signal.occurred_at) return "missing_source_time";
    // Commands belong to the installation, not an agent trigger. They still
    // require a current authorized subscriber and the same replay cutoff.
    const ageCheckedIds = [...new Set([
      ...(isCommand ? candidates : []),
      ...[...eligible, ...plan.replyTargets].map((target) => target.automationId),
    ])];
    const current = new Set(
      (await sql<{ id: number | string }>`
        SELECT id FROM automations
        WHERE id = ANY(${pgBigintArray(ageCheckedIds)}::bigint[])
          AND updated_at <= ${signal.occurred_at}::timestamptz
      `).map((row) => Number(row.id)),
    );
    const post = getResponseStrategy(instance.connection.platform).post;
    const ctx = {
      connectionId: runtimeId,
      instance,
      channelId: thread.id,
      platform: instance.connection.platform,
    };
    const keyedThread = post
      ? new Proxy(thread, {
          get: (target, prop) => {
            if (prop === "post") {
              return (content: unknown) =>
                post({ ctx, threadId: target.id, messageId: message.id, content });
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        })
      : thread;
    if (isCommand && candidates.some((id) => current.has(id))) {
      const replies = await instance.messageBridge.runEarlyCommand(message, {
        channelId: parsed.channelId,
        conversationId: thread.id,
        isGroup: thread.isDM !== true,
      });
      if (replies) {
        // /link reconciles an already-consumed claim in the claim transaction.
        // A failed post must retry; there is no separate command checkpoint.
        await postChatCommandReplies(keyedThread, replies);
        return "admitted";
      }
    }
    if (eligible.length === 0) {
      return current.size === 0 ? "older_than_reply_automation"
        : replyTargets.length === 0 ? "no_matching_reply_trigger" : "group_not_addressed";
    }
    if (!plan.replyTargets.some((target) => current.has(target.automationId))) {
      return "older_than_reply_automation";
    }
    // An explicit binding already suppressed competing replies, so an older
    // message cannot fall back to the previous destination. Ordinary responders
    // retain their oldest current match on retries.
    const [replyTarget] = eligible
      .filter((target) => current.has(target.automationId))
      .sort((a, b) => a.automationId - b.automationId);
    if (!replyTarget) return "older_than_reply_automation";
    await instance.messageBridge.handleAdmittedSourceMessage(keyedThread, message, {
      signal: hydrated,
      replyTargets: [replyTarget],
      backgroundTargets: [],
    });
    return "admitted";
  });
  logger.info({ connectionId, jobId: job.id, disposition }, "Chat source ingress settled");
  // Ingress has already settled; a diagnostic write failure must not cause
  // another admission attempt.
  try {
    await sql`UPDATE runs
      SET run_metadata = COALESCE(run_metadata, '{}'::jsonb) || ${sql.json({ disposition })}::jsonb
      WHERE id = ${Number(job.id)}`;
  } catch (error) {
    logger.warn({ connectionId, jobId: job.id, disposition, error: String(error) },
      "Chat source ingress: could not record the disposition");
  }
}
