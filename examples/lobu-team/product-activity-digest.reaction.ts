import type { ReactionClient, ReactionContext } from "@lobu/connector-sdk";

// Completion validates this refinement before persisting either output or
// advancing the product arrival checkpoint. Counts stay lossless UInt64 strings.
const counter = { type: "string", pattern: "^(0|[1-9][0-9]*)$", maxLength: 20 };
const timestamp = { type: "string", format: "date-time", maxLength: 24 };

/**
 * What a digest item is about. The Issue tracker Automation owns error series
 * as `issue` records keyed by fingerprint, so an issue item names only the
 * record; its state is read from that record, never from the item. The other
 * kinds are the prompt's remaining "Notify for" subjects, each with a closed
 * key and state. `daily` kinds may remind once per UTC day while unchanged;
 * the rest are one-time facts, delivered once per key and state.
 */
const TOPICS = {
  issue: { key: { pattern: "^[0-9a-f]{32}$" } },
  new_user: {
    key: { pattern: "^[A-Za-z0-9_-]{8,64}$" },
    states: ["worked", "failed"],
    daily: false,
  },
  usage: {
    key: { enum: ["active_users", "adoption", "workflow_use"] },
    states: ["up", "down"],
    daily: true,
  },
  monitoring_gap: {
    key: { enum: ["clickhouse_logs", "product_activity", "github_feeds"] },
    states: ["gap", "recovered"],
    daily: true,
  },
  pull_request: {
    key: {
      pattern: "^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}#[1-9][0-9]{0,9}$",
    },
    states: ["open", "merged", "closed"],
    daily: false,
  },
} as const;

type TopicKind = keyof typeof TOPICS;
type Topic = { kind: TopicKind; key: string; state?: string };

// `if`/`then` rather than `oneOf`: completion validates with removeAdditional,
// which would strip `state` while trying the branch that lacks it.
const topic = {
  type: "object",
  properties: {
    kind: { enum: Object.keys(TOPICS) },
    key: { type: "string", minLength: 1, maxLength: 160 },
    state: { type: "string" },
  },
  required: ["kind", "key"],
  additionalProperties: false,
  allOf: Object.entries(TOPICS).map(([kind, t]) => ({
    if: { properties: { kind: { const: kind } }, required: ["kind"] },
    // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword.
    then:
      "states" in t
        ? {
            properties: { key: t.key, state: { enum: t.states } },
            required: ["state"],
          }
        : { properties: { key: t.key }, not: { required: ["state"] } },
  })),
};

export const input = {
  type: "object",
  properties: {
    log_progress: {
      type: "array",
      maxItems: 1,
      items: {
        type: "object",
        properties: {
          content: { type: "string", minLength: 1, maxLength: 240 },
          metadata: {
            type: "object",
            properties: {
              checkpoint_key: { type: "string", minLength: 1, maxLength: 160 },
              namespace: { type: "string", minLength: 1, maxLength: 63 },
              window_end: timestamp,
              recent_windows: {
                type: "array",
                maxItems: 6,
                items: {
                  type: "object",
                  properties: {
                    window_start: timestamp,
                    window_end: timestamp,
                    parsed_records: counter,
                    errors: counter,
                    warnings: counter,
                    http_client_errors: counter,
                    http_server_errors: counter,
                  },
                  required: [
                    "window_start",
                    "window_end",
                    "parsed_records",
                    "errors",
                    "warnings",
                    "http_client_errors",
                    "http_server_errors",
                  ],
                  additionalProperties: false,
                },
              },
            },
            required: [
              "checkpoint_key",
              "namespace",
              "window_end",
              "recent_windows",
            ],
            additionalProperties: false,
          },
        },
        required: ["content", "metadata"],
        additionalProperties: false,
      },
    },
    product_progress: {
      type: "array",
      maxItems: 1,
      items: {
        type: "object",
        properties: {
          content: { type: "string", minLength: 1, maxLength: 240 },
          metadata: {
            type: "object",
            properties: {
              checkpoint_key: { type: "string", minLength: 1, maxLength: 160 },
              window_end: timestamp,
            },
            required: ["checkpoint_key", "window_end"],
            additionalProperties: false,
          },
        },
        required: ["content", "metadata"],
        additionalProperties: false,
      },
    },
    digests: {
      type: "array",
      maxItems: 3,
      items: {
        type: "object",
        properties: {
          title: { type: "string", maxLength: 160 },
          content: { type: "string", minLength: 1, maxLength: 1000 },
          metadata: {
            type: "object",
            properties: { topic },
            required: ["topic"],
            additionalProperties: false,
          },
        },
        required: ["content", "metadata"],
        additionalProperties: false,
      },
    },
  },
  required: ["digests"],
  additionalProperties: false,
};

interface IssueRecord {
  status?: string;
  priority?: string;
  resolution?: string;
  first_seen?: string;
  escalated_at?: string;
  regressed_at?: string;
  resolved_at?: string;
}

const REPORTED_ISSUE_STATES = new Set([
  "new",
  "ongoing",
  "escalating",
  "regressed",
  "resolved",
]);

/**
 * The state and suppression period of an issue item, from its tracker record,
 * or the reason it is not reported. The tracker resolves a quiet series after
 * 14 days (`auto`) and a merged change (`fix`) without observing recovery;
 * only a repair records proof (`manual`).
 */
function issueDelivery(
  issue: IssueRecord | undefined,
  day: string
): { state: string; period: string } | { drop: string } {
  if (!issue) return { drop: "no_issue_record" };
  const status = issue.status ?? "";
  if (!REPORTED_ISSUE_STATES.has(status)) return { drop: `status_${status}` };
  if (status === "resolved" && issue.resolution !== "manual")
    return { drop: "resolution_without_proof" };
  if (issue.priority !== "low") return { state: status, period: day };
  // Low priority gets no daily reminder: the period is the day of the latest
  // lifecycle change the tracker recorded.
  const changed = [
    issue.first_seen,
    issue.escalated_at,
    issue.regressed_at,
    issue.resolved_at,
  ]
    .map((at) => Date.parse(at ?? ""))
    .filter(Number.isFinite);
  if (changed.length === 0) return { drop: "no_lifecycle_time" };
  return {
    state: status,
    period: new Date(Math.max(...changed)).toISOString().slice(0, 10),
  };
}

// The notification validator counts UTF-16 units; JSON Schema counts code points.
const bound = (text: string, max: number) =>
  text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");

export default async (
  ctx: ReactionContext,
  client: ReactionClient
): Promise<{
  delivered: string[];
  repeated: string[];
  dropped: Array<{ kind: string; key: string; reason: string }>;
}> => {
  const digests = (
    ctx.extracted_data as {
      digests: Array<{
        title?: string;
        content: string;
        metadata: { topic: Topic };
      }>;
    }
  ).digests;
  const result = {
    delivered: [] as string[],
    repeated: [] as string[],
    dropped: [] as Array<{ kind: string; key: string; reason: string }>,
  };
  if (digests.length === 0) return result;
  const automationId = Number(ctx.window.automation_id);
  if (!Number.isSafeInteger(automationId) || automationId <= 0)
    throw new Error("Invalid Automation ID");
  // The completed window's end, not the wall clock, so a retry reuses its keys.
  const windowEnd = Date.parse(ctx.window.window_end);
  if (!Number.isFinite(windowEnd)) throw new Error("Invalid window end");
  const day = new Date(windowEnd).toISOString().slice(0, 10);

  const fingerprints = [
    ...new Set(
      digests
        .map((d) => d.metadata.topic)
        .filter((t) => t.kind === "issue")
        .map((t) => t.key)
    ),
  ];
  const issues = new Map<string, IssueRecord>();
  if (fingerprints.length > 0) {
    // Completion validated each key; recheck before inlining it as a literal.
    const fingerprint = new RegExp(TOPICS.issue.key.pattern);
    if (!fingerprints.every((fp) => fingerprint.test(fp)))
      throw new Error("Invalid issue fingerprint");
    // The tracker names each record issue-<fingerprint>: an indexed lookup.
    const rows = (await client.query(`
      SELECT metadata FROM entities
      WHERE entity_type = 'issue' AND deleted_at IS NULL
        AND slug IN (${fingerprints.map((fp) => `'issue-${fp}'`).join(", ")})
    `)) as Array<{ metadata: (IssueRecord & { fingerprint?: string }) | null }>;
    for (const { metadata } of rows)
      if (metadata?.fingerprint) issues.set(metadata.fingerprint, metadata);
  }

  for (const digest of digests) {
    const { kind, key, state } = digest.metadata.topic;
    const definition = TOPICS[kind];
    let delivery: { state: string; period: string | null };
    if (kind === "issue") {
      const issue = issueDelivery(issues.get(key), day);
      if ("drop" in issue) {
        result.dropped.push({ kind, key, reason: issue.drop });
        continue;
      }
      delivery = issue;
    } else {
      delivery = {
        state: state ?? "",
        period: "daily" in definition && definition.daily ? day : null,
      };
    }
    const idempotencyKey = [
      "product-activity-digest",
      automationId,
      kind,
      key,
      delivery.state,
      ...(delivery.period ? [delivery.period] : []),
    ].join(":");
    const sent = await client.notifications.send({
      title: bound(digest.title || "Lobu production", 160),
      body: bound(digest.content, 1000),
      recipients: "admins",
      idempotency_key: idempotencyKey,
      automation_source: {
        automation_id: ctx.window.automation_id,
        run_id: ctx.window.run_id,
      },
    });
    (sent.notified_count > 0 ? result.delivered : result.repeated).push(
      idempotencyKey
    );
  }
  return result;
};
