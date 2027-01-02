import type { ReactionClient } from "@lobu/connector-sdk";

/**
 * Advance a campaign's `outreach_status` when a LinkedIn draft was sent, or
 * answered, outside the campaign.
 *
 * The messages stay in the private workspace that stores them. This reads them
 * there, and the only thing it can change in the campaign's workspace is
 * `outreach_status` on an existing `targets` link. It never sends anything.
 *
 * A status moves only on this chain, each step tied to the one before:
 * profile URL -> member ID (a stored connection of the same account) -> one
 * conversation in that account's inbox -> our message with this campaign's
 * draft, sent after the person was added -> a later message from that member.
 * Anything missing or ambiguous leaves the status alone and says why.
 */
export interface OutreachReconciliationConfig {
  campaign: { workspace: string; entity_id: number };
  /** The workspace and LinkedIn connection that store the sender's messages. */
  evidence: {
    workspace: string;
    connection_id: number;
    /** The sending account's own LinkedIn member ID. */
    account_member_id: string;
  };
  /** Off unless set: report the changes without making them. */
  apply?: boolean;
}

export type OutreachReason =
  | "reply_confirmed"
  | "delivery_confirmed"
  | "up_to_date"
  // A person decided, or has not started; never overridden.
  | "finished"
  | "on_hold"
  | "not_started"
  // No message from us since the person was added. Not proof none was sent:
  // messages sync on a schedule.
  | "no_message_found"
  // Cannot be verified, so someone must look before contacting them again.
  | "no_usable_draft"
  | "no_linkedin_profile"
  | "member_unknown"
  | "member_ambiguous"
  | "person_listed_twice"
  | "message_differs_from_draft"
  | "several_matching_conversations"
  | "draft_shared_with_other_campaign";

const CHECK_BEFORE_CONTACT = new Set<OutreachReason>([
  "no_usable_draft",
  "no_linkedin_profile",
  "member_unknown",
  "member_ambiguous",
  "person_listed_twice",
  "message_differs_from_draft",
  "several_matching_conversations",
  "draft_shared_with_other_campaign",
]);

export interface OutreachTarget {
  relationship_id: number;
  campaign_id: number;
  person_id: number;
  linkedin_url: string | null;
  created_at: string | Date;
  metadata: Record<string, unknown>;
}

export interface LinkedInConnectionRow {
  member_id: string | null;
  slug: string | null;
}

export interface LinkedInMessageRow {
  id: number;
  conversation_id: string | null;
  counterpart_member_id: string | null;
  sender_member_id: string | null;
  from_me: string | null;
  content_kind: string | null;
  /** Read for our own messages only; replies are never loaded. */
  sent_text: string | null;
  occurred_at: string | Date;
}

export interface OutreachPlanRow {
  relationship_id: number;
  person_id: number;
  from: string;
  /** The new status, or null to leave it alone. */
  to: "sent" | "replied" | null;
  reason: OutreachReason;
  check_before_contact: boolean;
  /** Event ids in the private workspace, in order; opaque anywhere else. */
  evidence_event_ids: number[];
}

/** More rows than this means an incomplete read, which plans nothing. */
const MAX_TARGETS = 2000;
const MAX_EVIDENCE = 2000;
/** Shorter drafts ("Thanks, talk soon") could match an unrelated message. */
const MIN_DRAFT_CHARACTERS = 40;

/**
 * People retouch punctuation and spacing while sending, so only the letters and
 * digits, in order, must match. A changed word is left for a person to judge.
 */
export function comparableText(value: unknown): string {
  return typeof value === "string"
    ? value
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, "")
    : "";
}

const PROFILE_URL =
  /^https:\/\/(?:[a-z]{2,3}\.)?linkedin\.com\/in\/([^/?#\s]+)\/?(?:[?#].*)?$/i;

/**
 * The vanity name in an exact profile URL, as the connector stores it. Matched
 * by pattern because Lobu's script runtime has no `URL`.
 */
export function profileSlug(value: unknown): string | null {
  const name =
    typeof value === "string"
      ? value.trim().match(PROFILE_URL)?.[1]
      : undefined;
  // `/in/ACo...` carries an internal ID, not a vanity name.
  if (!name || name.startsWith("ACo")) return null;
  let slug: string;
  try {
    slug = encodeURIComponent(decodeURIComponent(name)).toLowerCase();
  } catch (error) {
    if (error instanceof URIError) return null;
    throw error;
  }
  return /^[a-z0-9_%-]+$/.test(slug) ? slug : null;
}

const MEMBER_ID = /^[A-Za-z0-9_-]+$/;
const time = (value: string | Date) => new Date(value).getTime();
const statusOf = (target: OutreachTarget) =>
  String(target.metadata.outreach_status ?? "not_started");

/** Why a target needs no evidence, or null when it does. */
function settledReason(target: OutreachTarget): OutreachReason | null {
  const status = statusOf(target);
  if (status === "replied" || status === "declined") return "finished";
  if (
    target.metadata.review === "skipped" ||
    target.metadata.review === "rejected"
  )
    return "on_hold";
  if (!["draft", "reviewed", "staged", "sent"].includes(status))
    return "not_started";
  if (comparableText(target.metadata.draft).length < MIN_DRAFT_CHARACTERS)
    return "no_usable_draft";
  if (!profileSlug(target.linkedin_url)) return "no_linkedin_profile";
  return null;
}

/** The inbox owner named in a full conversation URN. */
function inboxOwner(conversationId: string | null): string | null {
  return (
    conversationId?.match(
      /^urn:li:msg_conversation:\(urn:li:fsd_profile:([A-Za-z0-9_-]+),[^,()]+\)$/
    )?.[1] ?? null
  );
}

export function planOutreach(input: {
  campaign_id: number;
  account_member_id: string;
  /** Every `targets` link in the workspace, so other campaigns are seen too. */
  targets: OutreachTarget[];
  connections: LinkedInConnectionRow[];
  messages: LinkedInMessageRow[];
}): OutreachPlanRow[] {
  const { account_member_id: account } = input;
  for (const message of input.messages)
    if (inboxOwner(message.conversation_id) !== account)
      throw new Error(
        "The evidence connection holds messages from another LinkedIn account"
      );

  const membersBySlug = new Map<string, Set<string>>();
  for (const { slug, member_id } of input.connections) {
    if (!slug || !member_id) continue;
    membersBySlug.set(
      slug,
      (membersBySlug.get(slug) ?? new Set()).add(member_id)
    );
  }

  const samePerson = (a: OutreachTarget, b: OutreachTarget) =>
    a.relationship_id !== b.relationship_id &&
    (a.person_id === b.person_id ||
      (profileSlug(a.linkedin_url) !== null &&
        profileSlug(a.linkedin_url) === profileSlug(b.linkedin_url)));

  const plan = (
    target: OutreachTarget
  ): Pick<OutreachPlanRow, "to" | "reason"> & {
    evidence?: LinkedInMessageRow[];
  } => {
    const settled = settledReason(target);
    if (settled) return { to: null, reason: settled };
    const others = input.targets.filter((other) => samePerson(target, other));
    if (others.some((other) => other.campaign_id === target.campaign_id))
      return { to: null, reason: "person_listed_twice" };

    const members = membersBySlug.get(
      profileSlug(target.linkedin_url) as string
    );
    if (!members) return { to: null, reason: "member_unknown" };
    if (members.size > 1) return { to: null, reason: "member_ambiguous" };
    const [member] = members;

    const addedAt = time(target.created_at);
    const thread = input.messages
      .filter(
        (message) =>
          message.counterpart_member_id === member &&
          time(message.occurred_at) >= addedAt
      )
      .sort((a, b) => time(a.occurred_at) - time(b.occurred_at) || a.id - b.id);
    const ours = thread.filter(
      (message) =>
        message.from_me === "true" && message.sender_member_id === account
    );
    if (!ours.length) return { to: null, reason: "no_message_found" };
    const draft = comparableText(target.metadata.draft);
    const matching = ours.filter(
      (message) => comparableText(message.sent_text) === draft
    );
    if (!matching.length)
      return { to: null, reason: "message_differs_from_draft" };
    if (new Set(matching.map((message) => message.conversation_id)).size > 1)
      return { to: null, reason: "several_matching_conversations" };
    if (others.some((other) => comparableText(other.metadata.draft) === draft))
      return { to: null, reason: "draft_shared_with_other_campaign" };

    const sent = matching[0];
    const reply = thread.find(
      (message) =>
        message.conversation_id === sent.conversation_id &&
        message.from_me === "false" &&
        message.sender_member_id === member &&
        // A recalled message is no longer a reply anyone can read.
        (message.content_kind === "text" || message.content_kind === "media") &&
        time(message.occurred_at) > time(sent.occurred_at)
    );
    if (reply)
      return {
        to: "replied",
        reason: "reply_confirmed",
        evidence: [sent, reply],
      };
    return statusOf(target) === "sent"
      ? { to: null, reason: "up_to_date", evidence: [sent] }
      : { to: "sent", reason: "delivery_confirmed", evidence: [sent] };
  };

  return input.targets
    .filter((target) => target.campaign_id === input.campaign_id)
    .map((target) => {
      const { to, reason, evidence = [] } = plan(target);
      return {
        relationship_id: target.relationship_id,
        person_id: target.person_id,
        from: statusOf(target),
        to,
        reason,
        check_before_contact: CHECK_BEFORE_CONTACT.has(reason),
        evidence_event_ids: evidence.map((message) => message.id),
      };
    });
}

type WorkspaceClient = Pick<ReactionClient, "query"> & {
  entities: Pick<ReactionClient["entities"], "updateLink">;
};
export interface OutreachClient {
  org(workspace: string): Promise<WorkspaceClient>;
}

export interface OutreachResult {
  applied: boolean;
  /** When the private workspace last read LinkedIn messages. */
  evidence_as_of: string;
  rows: Array<
    OutreachPlanRow & {
      result?: "updated" | "changed_meanwhile" | "not_confirmed";
    }
  >;
}

const sqlList = (values: Iterable<string>) =>
  [...values].map((value) => `'${value.replaceAll("'", "''")}'`).join(", ");

async function readAll<T>(
  client: WorkspaceClient,
  sql: string,
  limit: number,
  what: string
): Promise<T[]> {
  const rows = (await client.query(`${sql} LIMIT ${limit + 1}`)) as T[];
  if (rows.length > limit)
    throw new Error(
      `More than ${limit} ${what}; refusing to plan from a partial read`
    );
  return rows;
}

function assertConfig({ campaign, evidence }: OutreachReconciliationConfig) {
  for (const id of [campaign.entity_id, evidence.connection_id])
    if (!Number.isSafeInteger(id) || id <= 0)
      throw new Error("Expected a positive numeric id");
  if (!campaign.workspace || !evidence.workspace)
    throw new Error("Name both workspaces");
  if (!MEMBER_ID.test(evidence.account_member_id))
    throw new Error("account_member_id must be a bare LinkedIn member ID");
}

/** The precondition failure carries structured details, not only a message. */
const changedMeanwhile = (error: unknown) =>
  Array.isArray(
    (error as { details?: { mismatched_fields?: unknown } } | null)?.details
      ?.mismatched_fields
  );

export async function reconcileOutreach(
  client: OutreachClient,
  config: OutreachReconciliationConfig
): Promise<OutreachResult> {
  assertConfig(config);
  const { campaign, evidence } = config;
  const team = await client.org(campaign.workspace);
  const inbox = await client.org(evidence.workspace);

  const targets = (
    await readAll<OutreachTarget>(
      team,
      `SELECT r.id AS relationship_id, r.from_entity_id AS campaign_id,
        p.id AS person_id, p.metadata->>'linkedin_url' AS linkedin_url,
        r.created_at, r.metadata
      FROM entity_relationships r
      JOIN entity_relationship_types t
        ON t.id = r.relationship_type_id AND t.slug = 'targets'
      JOIN entities p ON p.id = r.to_entity_id AND p.deleted_at IS NULL
      WHERE r.deleted_at IS NULL
      ORDER BY r.id`,
      MAX_TARGETS,
      "campaign targets"
    )
  ).map((row) => ({
    ...row,
    relationship_id: Number(row.relationship_id),
    campaign_id: Number(row.campaign_id),
    person_id: Number(row.person_id),
    metadata: row.metadata ?? {},
  }));

  const [feed, ...otherFeeds] = (await inbox.query(
    `SELECT last_sync_at, last_sync_status FROM feeds
    WHERE connection_id = ${evidence.connection_id} AND feed_key = 'direct_messages'
      AND status = 'active' AND deleted_at IS NULL LIMIT 2`
  )) as Array<{
    last_sync_at: string | Date | null;
    last_sync_status: string | null;
  }>;
  if (
    !feed?.last_sync_at ||
    otherFeeds.length ||
    feed.last_sync_status !== "success"
  )
    throw new Error(
      "The connection's direct_messages feed has no successful latest sync"
    );

  // Only people whose status could move are looked up in the private inbox.
  const open = targets.filter(
    (target) =>
      target.campaign_id === campaign.entity_id && !settledReason(target)
  );
  const slugs = new Set(
    open.map((target) => profileSlug(target.linkedin_url) as string)
  );
  const knownMembers = `FROM events
    WHERE connection_id = ${evidence.connection_id} AND connector_key = 'linkedin'
      AND origin_type = 'connection' AND metadata->>'slug' IN (${sqlList(slugs)})`;
  const connections = slugs.size
    ? await readAll<LinkedInConnectionRow>(
        inbox,
        `SELECT metadata->>'member_id' AS member_id, metadata->>'slug' AS slug
        ${knownMembers} ORDER BY id`,
        MAX_EVIDENCE,
        "stored connections"
      )
    : [];
  const since = new Date(
    Math.min(...open.map((target) => time(target.created_at)))
  );
  // Members are matched inside the query: its text is returned to the caller in
  // the tool's call trace, which should not carry private member IDs.
  const messages = connections.length
    ? (
        await readAll<LinkedInMessageRow>(
          inbox,
          `SELECT id, occurred_at, metadata->>'conversation_id' AS conversation_id,
            metadata->>'counterpart_member_id' AS counterpart_member_id,
            metadata->>'sender_member_id' AS sender_member_id,
            metadata->>'from_me' AS from_me, metadata->>'content_kind' AS content_kind,
            CASE WHEN metadata->>'from_me' = 'true' THEN payload_text END AS sent_text
          FROM events
          WHERE connection_id = ${evidence.connection_id} AND connector_key = 'linkedin'
            AND origin_type = 'message' AND occurred_at >= '${since.toISOString()}'
            AND metadata->>'counterpart_member_id' IN (
              SELECT metadata->>'member_id' ${knownMembers}
            )
          ORDER BY occurred_at, id`,
          MAX_EVIDENCE,
          "stored messages"
        )
      ).map((row) => ({ ...row, id: Number(row.id) }))
    : [];

  const result: OutreachResult = {
    applied: config.apply === true,
    evidence_as_of: new Date(feed.last_sync_at).toISOString(),
    rows: planOutreach({
      campaign_id: campaign.entity_id,
      account_member_id: evidence.account_member_id,
      targets,
      connections,
      messages,
    }),
  };
  if (!result.applied) return result;

  for (const row of result.rows) {
    if (!row.to) continue;
    const { metadata } = targets.find(
      (target) => target.relationship_id === row.relationship_id
    ) as OutreachTarget;
    // `set` and `expected` must name the same fields, so the person's review,
    // note and draft are written back unchanged: an edit to any of them since
    // the read refuses the whole update. Null matches, and keeps, an absent one.
    const guarded = {
      review: metadata.review ?? null,
      review_note: metadata.review_note ?? null,
      draft: metadata.draft ?? null,
    };
    try {
      const updated = await team.entities.updateLink({
        relationship_id: row.relationship_id,
        set: { ...guarded, outreach_status: row.to },
        expected: {
          ...guarded,
          outreach_status: metadata.outreach_status ?? null,
        },
      });
      // A policy can hold the update for approval instead of making it.
      row.result =
        updated.relationship?.metadata?.outreach_status === row.to
          ? "updated"
          : "not_confirmed";
    } catch (error) {
      if (!changedMeanwhile(error)) throw error;
      row.result = "changed_meanwhile";
    }
  }
  return result;
}
