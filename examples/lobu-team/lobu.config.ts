import {
  connectorFromFile,
  context,
  defineAgent,
  defineAuthProfile,
  defineAutomation,
  defineConfig,
  defineConnection,
  defineEntityType,
  defineRelationshipType,
  every,
  reactionFromFile,
  Type,
} from "@lobu/cli/config";
import type ClickHouseAnalyticsConnector from "./clickhouse-analytics.connector.ts";
import type DataForSeoConnector from "./dataforseo.connector.ts";
import type GoogleAdsConnector from "./google-ads.connector.ts";
import type PrometheusConnector from "./prometheus.connector.ts";
import {
  FEEDBACK_KIND_ENUM,
  FEEDBACK_REQUIRED,
  FeedbackEvidence,
  feedbackText,
} from "../../packages/server/src/notifications/feedback-data.ts";
import type IssueTrackerReaction from "./issue-tracker.reaction.ts";
import { productUsers } from "./product-users.ts";
import type IssueTriageReaction from "./issue-triage.reaction.ts";
import { issueTriagePrompt } from "./issue-triage.prompt.ts";

// One backlog type for every kind of team work, written by people and agents.
// The organic acquisition review Automation reads the `seo` kind as its backlog
// and can link each report to the SEO tasks it covers. The Automation and its
// `seo.review` report kind are maintained in the workspace: the Automation is
// not bound to an entity, so the kind is declared on the workspace member type.
const task = defineEntityType({
  key: "task",
  name: "Task",
  description:
    "A unit of team work: a bug, feature, SEO, content or operations task with its status and what done means.",
  properties: {
    kind: Type.Unsafe({
      enum: ["bug", "feature", "seo", "content", "ops"],
      type: "string",
      title: "Kind",
      "x-facet": true,
      "x-table-column": true,
    }),
    status: Type.Unsafe({
      enum: ["open", "in_progress", "review", "done", "blocked", "deferred"],
      type: "string",
      title: "Status",
      "x-lobu": { role: "workflowState" },
      "x-facet": true,
      "x-table-column": true,
    }),
    priority: Type.Optional(
      Type.Unsafe({
        enum: ["critical", "high", "medium", "low"],
        type: "string",
        title: "Priority",
        "x-facet": true,
        "x-table-column": true,
      })
    ),
    summary: Type.Optional(
      Type.Unsafe({
        type: "string",
        title: "Summary",
        description: "What the work is and why it matters",
      })
    ),
    acceptance: Type.Optional(
      Type.Unsafe({
        type: "string",
        title: "Acceptance",
        description: "What done means and how it is verified",
      })
    ),
    next_action: Type.Optional(
      Type.Unsafe({ type: "string", title: "Next action" })
    ),
    area: Type.Optional(
      Type.Unsafe({
        type: "string",
        title: "Area",
        description:
          "Narrower area within the kind, such as onboarding or measurement for SEO work",
      })
    ),
    github_issue: Type.Optional(
      Type.Unsafe({ type: "integer", title: "GitHub issue", minimum: 1 })
    ),
    github_pr: Type.Optional(
      Type.Unsafe({ type: "integer", title: "GitHub pull request", minimum: 1 })
    ),
    branch: Type.Optional(Type.Unsafe({ type: "string", title: "Branch" })),
    url: Type.Optional(
      Type.Unsafe({
        type: "string",
        title: "Link",
        format: "uri",
        description: "Primary page or resource the work targets",
      })
    ),
    evidence_urls: Type.Optional(
      Type.Unsafe({
        type: "array",
        items: { type: "string", format: "uri" },
        title: "Evidence",
      })
    ),
    observed_at: Type.Optional(
      Type.Unsafe({
        type: "string",
        title: "Last observed",
        format: "date-time",
      })
    ),
    confidence: Type.Optional(
      Type.Unsafe({
        enum: ["verified", "hypothesis"],
        type: "string",
        title: "Evidence confidence",
        description:
          "Verified means the observation was verified; impact can remain unmeasured.",
      })
    ),
    evidence_basis: Type.Optional(
      Type.Unsafe({
        enum: ["public_content", "analytics", "mixed"],
        type: "string",
        title: "Evidence basis",
      })
    ),
    measurement_status: Type.Optional(
      Type.Unsafe({
        enum: ["baseline_needed", "measured", "not_applicable"],
        type: "string",
        title: "Impact measurement",
      })
    ),
  },
});

// This declaration owns only the existing agent's metadata. `lobu apply`
// diffs a settings field only when the config declares it, so the live model
// and skills stay unmanaged here.
const developer = defineAgent({
  id: "developer",
  name: "Developer",
  description:
    "A software development agent for Lobu repositories that works in the team Vercel sandbox, runs checks, creates pull requests, reviews previews, and coordinates approved merges.",
});

// Metadata only, like `developer`: the Automations this agent runs are
// maintained outside this config.
const productOps = defineAgent({
  id: "product-ops",
  name: "product-ops",
  description:
    "Summarizes Lobu production activity from organization-owned read-only feeds",
});

const text = (title: string, description?: string) =>
  Type.Optional(
    Type.Unsafe({
      type: "string",
      title,
      ...(description ? { description } : {}),
    })
  );
const time = (title: string, description?: string) =>
  Type.Optional(
    Type.Unsafe({
      type: "string",
      format: "date-time",
      title,
      ...(description ? { description } : {}),
    })
  );
const count = (title: string) =>
  Type.Optional(Type.Unsafe({ type: "integer", minimum: 0, title }));

// A production error group. The issue-tracker Automation creates one only when
// a ClickHouse fingerprint passes its noise gate, and owns status, priority and
// the counters. Triage fields belong to the agents and people who investigate;
// the work to fix it is a linked `task`.
const issue = defineEntityType({
  key: "issue",
  name: "Issue",
  description:
    "A production error group keyed by its fingerprint: lifecycle, counters and triage. Live occurrences stay in ClickHouse parameterized views: issue_trend(fingerprint = '<fingerprint>') and issue_events(fingerprint = '<fingerprint>', day_from = 'YYYY-MM-DD', day_to = 'YYYY-MM-DD').",
  properties: {
    fingerprint: Type.Unsafe({
      type: "string",
      title: "Fingerprint",
      pattern: "^[0-9a-f]{32}$",
    }),
    status: Type.Unsafe({
      enum: [
        "new",
        "ongoing",
        "escalating",
        "regressed",
        "resolved",
        "ignored",
      ],
      type: "string",
      title: "Status",
      "x-lobu": { role: "workflowState" },
      "x-facet": true,
      "x-table-column": true,
    }),
    kind: Type.Unsafe({
      enum: ["system", "user", "dependency"],
      type: "string",
      title: "Kind",
      "x-facet": true,
      "x-table-column": true,
    }),
    priority: Type.Optional(
      Type.Unsafe({
        enum: ["critical", "high", "medium", "low"],
        type: "string",
        title: "Priority",
        "x-facet": true,
        "x-table-column": true,
      })
    ),
    culprit: text("Culprit", "Where it fails: the span or log scope"),
    message: text("Message", "Parameterized error message"),
    first_seen: time("First seen"),
    last_seen: Type.Optional(
      Type.Unsafe({
        type: "string",
        format: "date-time",
        title: "Last seen",
        "x-table-column": true,
      })
    ),
    seen_24h: count("Seen in 24h"),
    seen_14d: count("Seen in 14 days"),
    affected_orgs: count("Workspaces affected (peak hour)"),
    affected_users: count("Users affected (peak hour)"),
    first_release: text("First release"),
    last_release: text("Last release"),
    sample_trace_id: text("Sample trace"),
    observed_at: time("Counters observed at"),
    escalated_at: time("Escalated at"),
    status_changed_at: time(
      "Status changed at",
      "When the tracker last wrote or observed a status change"
    ),
    regressed_at: time("Regressed at"),
    resolved_at: time("Resolved at"),
    resolution: Type.Optional(
      Type.Unsafe({
        enum: ["auto", "manual", "fix"],
        type: "string",
        title: "Resolution",
      })
    ),
    resolved_in_release: text(
      "Resolved in release",
      "Release that must stop emitting it; set by a merged fix"
    ),
    ignore_until: time("Ignore until"),
    triage_summary: text(
      "Triage summary",
      "What is failing and why it matters"
    ),
    suspected_cause: text("Suspected cause"),
    triaged_at: time("Triaged at"),
  },
});

const trackedBy = defineRelationshipType({
  key: "tracked-by",
  name: "Tracked By",
  description:
    "Links an issue to the task that fixes it. One task can track several issues with the same cause.",
});

const issueTracker = defineAutomation({
  agent: productOps,
  slug: "issue-tracker",
  name: "Issue tracker",
  description:
    "Promotes ClickHouse error fingerprints past the noise gate into issues and runs their lifecycle. Deterministic; no agent turn.",
  // Five minutes after each quarter-hour issue_occurrences_hourly refresh.
  triggers: [every("12,27,42,57 * * * *", { skip_if_unchanged: false })],
  tags: ["observability", "issues"],
  // The swept workspace-health scope is HEALTH_SCOPE in the module itself: the
  // runtime passes no reaction params. The reaction rechecks ownership each run.
  // The external repair queue is installed by scripts/configure-issue-repair.ts.
  // The module reads ClickHouse and the issue records itself. A context-only
  // source keeps the default events source from pacing runs by arrivals.
  sources: { clock: context("SELECT CURRENT_TIMESTAMP AS observed_at") },
  reaction: reactionFromFile<typeof IssueTrackerReaction>(
    "./issue-tracker.reaction.ts"
  ),
});

const notes = (maxItems: number) => ({
  type: "array",
  maxItems,
  items: { type: "string", minLength: 1, maxLength: 300 },
});

// Agents and people report Lobu issues here from their own workspaces, the way
// they would open a GitHub issue. Deployments name this inbox in
// LOBU_ISSUE_INBOX, which points agents at it from failed operation runs.
const issueInbox = defineEntityType({
  key: "$member",
  eventKinds: {
    // `observation` and the other platform kinds are not redeclared here: this
    // type is shared, and an apply only upserts the kinds a config owns.
    "product.issue": {
      description:
        "Report a Lobu bug, inconsistency, missing capability or docs gap to Lobu Team, like a GitHub issue: what you expected and what happened, run IDs and the failure_fingerprint of a failed run as evidence, what you checked and ruled out, alternatives you considered and a suggested fix. Cite run IDs instead of pasting private content, and leave out other people's personal details.",
      inbox: { accept_from: "authenticated_workspaces", recipients: "admins" },
      metadataSchema: {
        type: "object",
        properties: {
          // The MCP send_feedback data, which an inbox named in LOBU_ISSUE_INBOX must accept.
          kind: FEEDBACK_KIND_ENUM,
          expected: feedbackText(),
          actual: feedbackText(),
          evidence: FeedbackEvidence,
          diagnosis: {
            type: "object",
            properties: {
              cause: { type: "string", minLength: 1, maxLength: 1000 },
              checked: notes(10),
              ruled_out: notes(10),
            },
            additionalProperties: false,
          },
          alternatives_considered: notes(10),
          suggested_fix: { type: "string", minLength: 1, maxLength: 1000 },
          references: {
            type: "array",
            maxItems: 5,
            items: { type: "string", format: "uri", pattern: "^https?://" },
          },
        },
        required: FEEDBACK_REQUIRED,
        additionalProperties: false,
      },
    },
  },
});

// Product issue triage (#420) is edited in the workspace, so it is not part of
// the applied automation set below. Exported for the inbox integration tests.
export const issueTriage = defineAutomation({
  // No managed agent or device: authorized external MCP clients claim each
  // due window from automations.listDue() and complete it.
  slug: "product-issue-triage",
  name: "Product issue triage",
  description:
    "Attach reported Lobu issues to tasks and their telemetry issues without changing telemetry lifecycle or counts.",
  // A window with no new reports completes as a no-op without a claim. A
  // burst drains ten reports per window, inside what the reaction accepts and
  // can finish in one run.
  triggers: [every("*/15 * * * *", { timezone: "UTC", max_window_events: 10 })],
  sources: {
    reports: `SELECT id, title, payload_text, payload_data, metadata->'inbox_submission' AS inbox_submission
      FROM events
      WHERE semantic_type = 'product.issue'
        AND metadata->'inbox_submission'->>'inbox' = 'product.issue'`,
  },
  prompt: issueTriagePrompt,
  reaction: reactionFromFile<typeof IssueTriageReaction>(
    "./issue-triage.reaction.ts"
  ),
});

// Reuse the Lobu Team read-only database credentials already stored in Lobu.
// Apply preserves the live secret because credentials are intentionally omitted.
const productActivityDbAuth = defineAuthProfile({
  slug: "lobu-prod-db-read-only",
  connector: "postgres",
  authKind: "env",
  name: "Lobu Prod DB (read-only)",
});

// Account records and analysis read this connection live. No scheduled copying.
const productActivityDb = defineConnection({
  slug: "lobu-product-activity-db",
  connector: "postgres",
  name: "Lobu Prod DB — live product records",
  authProfile: productActivityDbAuth,
});

// Provisioned with an immutable HTTP binding through authProfiles.create.
// Apply preserves the live secret because credentials are intentionally omitted.
const analyticsAuth = defineAuthProfile({
  slug: "lobu-clickhouse-analytics-http",
  connector: "clickhouse.analytics",
  authKind: "env",
  name: "Lobu ClickHouse analytics HTTP",
});
const analytics = defineConnection({
  slug: "lobu-analytics",
  connector: "clickhouse.analytics",
  name: "Lobu analytics",
  authProfile: analyticsAuth,
  config: { CLICKHOUSE_URL: "https://clickhouse.lobu.ai" },
  feeds: [
    {
      feed: "user_milestones",
      name: "Live user journey milestones",
      config: {},
    },
  ],
});

// Provisioned with an immutable HTTP binding through authProfiles.create.
// Apply preserves the live secret because credentials are intentionally omitted.
const prometheusAuth = defineAuthProfile({
  slug: "lobu-prometheus-http",
  connector: "prometheus",
  authKind: "env",
  name: "Lobu Prometheus read-only HTTP",
});
const prometheus = defineConnection({
  slug: "lobu-prometheus",
  connector: "prometheus",
  name: "Lobu Prometheus",
  authProfile: prometheusAuth,
  config: { PROMETHEUS_URL: "https://prometheus.lobu.ai" },
});

const lobuTeamSlack = defineConnection({
  slug: "lobu-team-slack",
  connector: "slack",
  credentialMode: "hosted",
  surfaces: ["dm", "channel"],
  codeTtlMinutes: 15,
});

// Company accounts connected through the UI. Profiles and connections are
// declared without credentials, so apply only checks the wiring; the grants
// stay where the OAuth flow stored them.
const cloudflareOAuthApp = defineAuthProfile({
  slug: "mcp-mcp-cloudflare-com-mcp-mcp-cloudflare-com-app",
  connector: "mcp.mcp-cloudflare-com",
  authKind: "oauth_app",
  name: "mcp.cloudflare.com OAuth App",
});

const companyCloudflareAccount = defineAuthProfile({
  slug: "cloudflare-lobu-company",
  connector: "mcp.mcp-cloudflare-com",
  authKind: "oauth_account",
  name: "Lobu company Cloudflare",
});

const companyCloudflare = defineConnection({
  slug: "cloudflare-lobu-company",
  connector: "mcp.mcp-cloudflare-com",
  name: "Lobu company Cloudflare",
  authProfile: companyCloudflareAccount,
  appAuthProfile: cloudflareOAuthApp,
});

// The Google OAuth app behind the company Gmail connection.
const gmailOAuthApp = defineAuthProfile({
  slug: "google-gmail-google-app",
  connector: "google.gmail",
  authKind: "oauth_app",
  name: "Gmail Google App",
});

export default defineConfig({
  connectors: [
    connectorFromFile<typeof ClickHouseAnalyticsConnector>(
      "./clickhouse-analytics.connector.ts"
    ),
    connectorFromFile<typeof DataForSeoConnector>("./dataforseo.connector.ts"),
    connectorFromFile<typeof GoogleAdsConnector>("./google-ads.connector.ts"),
    connectorFromFile<typeof PrometheusConnector>("./prometheus.connector.ts"),
  ],
  org: "lobu-team",
  orgName: "Lobu Team",
  orgDescription: "Lobu Team agents and internal operations",
  organizationId: "UdNAH1bb3csC842vhOgxAHVcfX4tYU5A",
  agents: [developer, productOps],
  authProfiles: [
    analyticsAuth,
    prometheusAuth,
    productActivityDbAuth,
    cloudflareOAuthApp,
    companyCloudflareAccount,
    gmailOAuthApp,
  ],
  entities: [task, issue, productUsers, issueInbox],
  relationships: [trackedBy],
  connections: [
    analytics,
    prometheus,
    productActivityDb,
    lobuTeamSlack,
    companyCloudflare,
  ],
  // The external digest is maintained by scripts/configure-product-activity.ts
  // and Product issue triage (#420) is edited in the workspace. Apply without
  // prune to preserve both.
  automations: [issueTracker],
});
