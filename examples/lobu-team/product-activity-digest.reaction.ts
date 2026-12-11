import type { ReactionClient, ReactionContext } from "@lobu/connector-sdk";

// Completion validates this refinement before persisting either output or
// advancing the product arrival checkpoint. Counts stay lossless UInt64 strings.
const counter = { type: "string", pattern: "^(0|[1-9][0-9]*)$", maxLength: 20 };
const timestamp = { type: "string", format: "date-time", maxLength: 24 };
// A copied instant may carry an offset; delivery identity canonicalizes it.
const instant = { type: "string", format: "date-time", maxLength: 35 };

/**
 * What a digest item is about. Delivery identity is built only from the
 * persisted item and run, never from live state, so a retried reaction repeats
 * its keys exactly. `since` marks the episode: when the reported state began,
 * copied from the source that recorded it (the Issue tracker's lifecycle
 * time, a gap's last successful read). A later change is a new `since` and so
 * a new message. `reminds` lists the open states an unchanged episode may
 * repeat once per 24 hours after `since`.
 */
const TOPICS = {
  issue: {
    key: { pattern: "^[0-9a-f]{32}$" },
    states: ["new", "escalating", "regressed", "resolved"],
    since: true,
    priority: true,
    reminds: ["new", "escalating", "regressed"],
  },
  new_user: {
    key: { pattern: "^[A-Za-z0-9_-]{8,64}$" },
    states: ["worked", "failed"],
  },
  usage: {
    key: { enum: ["active_users", "adoption", "workflow_use"] },
    states: ["up", "down"],
    since: true,
  },
  monitoring_gap: {
    key: { enum: ["clickhouse_logs", "product_activity", "github_feeds"] },
    states: ["gap", "recovered"],
    since: true,
    reminds: ["gap"],
  },
  pull_request: {
    key: {
      pattern: "^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}#[1-9][0-9]{0,9}$",
    },
    states: ["open", "merged", "closed"],
  },
} as const;

type TopicKind = keyof typeof TOPICS;
type Topic = {
  kind: TopicKind;
  key: string;
  state: string;
  since?: string;
  priority?: string;
};
type Definition = {
  key: object;
  states: readonly string[];
  since?: boolean;
  priority?: boolean;
  reminds?: readonly string[];
};
const DEFINITIONS: Record<TopicKind, Definition> = TOPICS;

const PRIORITIES = ["critical", "high", "medium", "low"];

// `if`/`then` rather than `oneOf`: completion validates with removeAdditional,
// which would strip fields while trying a branch that lacks them.
const topic = {
  type: "object",
  properties: {
    kind: { enum: Object.keys(TOPICS) },
    key: { type: "string", minLength: 1, maxLength: 160 },
    state: { type: "string" },
    since: instant,
    priority: { enum: PRIORITIES },
  },
  required: ["kind", "key", "state"],
  additionalProperties: false,
  allOf: Object.entries(DEFINITIONS).map(([kind, t]) => ({
    if: { properties: { kind: { const: kind } }, required: ["kind"] },
    // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword.
    then: {
      properties: { key: t.key, state: { enum: t.states } },
      required: [
        ...(t.since ? ["since"] : []),
        ...(t.priority ? ["priority"] : []),
      ],
      ...(t.since && t.priority
        ? {}
        : {
            not: {
              anyOf: [
                ...(t.since ? [] : [{ required: ["since"] }]),
                ...(t.priority ? [] : [{ required: ["priority"] }]),
              ],
            },
          }),
    },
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

const DAY = 86_400_000;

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
  // The run's persisted window end, never the wall clock: a retry reuses it.
  const windowEnd = Date.parse(ctx.window.window_end);
  if (!Number.isFinite(windowEnd)) throw new Error("Invalid window end");

  // An issue item must name a record the Issue tracker created. Only its
  // identity is checked: the slug outlives a soft delete, and the item's
  // state is the one the analyst read, so a later change cannot alter what a
  // completed run reports.
  const fingerprints = [
    ...new Set(
      digests
        .map((d) => d.metadata.topic)
        .filter((t) => t.kind === "issue")
        .map((t) => t.key)
    ),
  ];
  const tracked = new Set<string>();
  if (fingerprints.length > 0) {
    // Completion validated each key; recheck before inlining it as a literal.
    const fingerprint = new RegExp(TOPICS.issue.key.pattern);
    if (!fingerprints.every((fp) => fingerprint.test(fp)))
      throw new Error("Invalid issue fingerprint");
    const rows = (await client.query(`
      SELECT slug FROM entities
      WHERE entity_type = 'issue'
        AND slug IN (${fingerprints.map((fp) => `'issue-${fp}'`).join(", ")})
    `)) as Array<{ slug: string }>;
    for (const { slug } of rows) tracked.add(slug.slice("issue-".length));
  }

  for (const digest of digests) {
    const { kind, key, state, since, priority } = digest.metadata.topic;
    const definition = DEFINITIONS[kind];
    if (kind === "issue" && !tracked.has(key)) {
      result.dropped.push({ kind, key, reason: "no_issue_record" });
      continue;
    }
    const parts: Array<string | number> = [
      "product-activity-digest",
      automationId,
      kind,
      key,
      state,
    ];
    if (since !== undefined) {
      const began = Date.parse(since);
      // An episode cannot begin after the window that reports it.
      if (!Number.isFinite(began) || began > windowEnd) {
        result.dropped.push({ kind, key, reason: "since_after_window" });
        continue;
      }
      parts.push(new Date(began).toISOString());
      // An unchanged open episode repeats at most once per 24 hours after it
      // began; a low-priority issue only when its lifecycle changes.
      const reminder =
        definition.reminds?.includes(state) && priority !== "low"
          ? Math.floor((windowEnd - began) / DAY)
          : 0;
      if (reminder > 0) parts.push(`reminder-${reminder}`);
    }
    const idempotencyKey = parts.join(":");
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
