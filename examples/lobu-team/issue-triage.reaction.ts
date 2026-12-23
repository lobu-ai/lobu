import type { ReactionClient, ReactionContext } from "@lobu/connector-sdk";
import {
  runTaskReview,
  type TaskReviewClient,
  taskReviewInput,
} from "./task-review.ts";

export const input = {
  type: "object",
  properties: {
    reports: {
      type: "array",
      // A window with no reports completes with an empty list.
      minItems: 0,
      // Bounds completion below the 200-call SDK quota; see REPORT_CAPACITY.
      maxItems: 20,
      items: {
        type: "object",
        properties: {
          report_id: { type: "integer", minimum: 1 },
          summary: { type: "string", minLength: 1, maxLength: 2000 },
          kind: { enum: ["bug", "feature", "ops", "content"] },
          priority: { enum: ["critical", "high", "medium", "low"] },
          task_id: { type: "integer", minimum: 1 },
          issue_id: { type: "integer", minimum: 1 },
        },
        required: ["report_id", "summary", "kind", "priority"],
        additionalProperties: false,
      },
    },
    ...taskReviewInput,
  },
  required: ["reports"],
  additionalProperties: false,
};

type Priority = "critical" | "high" | "medium" | "low";
type TaskKind = "bug" | "feature" | "ops" | "content";

interface Decision {
  report_id: number;
  summary: string;
  kind: TaskKind;
  priority?: Priority;
  task_id?: number;
  issue_id?: number;
}

interface WindowReport {
  id: number;
  title: string | null;
  report_key: string;
  submission_key: string | null;
  failure_fingerprint: string | null;
  report_kind: string | null;
  expected: string | null;
  actual: string | null;
}

// The SDK allows 200 calls a run. The task ranking, one window read, at most
// eight calls per report and two alerts leave room for 24 reports: every
// decision the schema admits, plus four reports that came back without one.
const REPORT_CAPACITY = 24;
// Helper subtasks fit in the same run after this many reports.
const REPORTS_WITH_HELPERS = 12;
const WINDOW_READ_LIMIT = 1000;
const PRIORITIES: Priority[] = ["critical", "high", "medium", "low"];
const TASK_KINDS: TaskKind[] = ["bug", "feature", "ops", "content"];

function taskKindForReport(reportKind: string | null): TaskKind {
  if (reportKind === "feature") return "feature";
  if (reportKind === "docs") return "content";
  if (reportKind === "bug" || reportKind === "inconsistency") return "bug";
  return "ops";
}

function fallbackPriority(kind: TaskKind): Priority {
  return kind === "content" ? "low" : "medium";
}

function reportText(value: string | null): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

/** Intake when a report arrives without a model decision: keep its category
 * and the reporter's stated expectation/outcome, and flag it for manual
 * verification instead of inventing a triage conclusion. */
function fallbackDecision(report: WindowReport): Decision {
  const kind = taskKindForReport(report.report_kind);
  const expected = reportText(report.expected).slice(0, 160);
  const actual = reportText(report.actual).slice(0, 200);
  const detail = [
    expected ? `Expected: ${expected}` : "",
    actual ? `Actual: ${actual}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const summary =
    detail || "A Lobu issue report arrived without a triage decision.";
  return {
    report_id: Number(report.id),
    summary,
    kind,
    priority: fallbackPriority(kind),
  };
}

/** Task text stays short. The full report stays linked to the task, so a long
 * summary ends at its last whole sentence, or else its last whole word. */
const TASK_SUMMARY_LIMIT = 400;
function taskSummary(text: string): string {
  const value = text.trim();
  if (value.length <= TASK_SUMMARY_LIMIT) return value;
  const cut = value.slice(0, TASK_SUMMARY_LIMIT);
  const sentence = cut.lastIndexOf(". ");
  if (sentence > 80) return cut.slice(0, sentence + 1);
  const word = cut.lastIndexOf(" ");
  return `${word > 80 ? cut.slice(0, word) : cut}…`;
}

const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;
function id(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0)
    throw new Error("Expected a positive record id");
  return Number(value);
}
function instant(value: unknown): string {
  const parsed = typeof value === "string" ? new Date(value) : undefined;
  if (!parsed || Number.isNaN(parsed.getTime()))
    throw new Error("Expected the run's arrival window bounds");
  return literal(parsed.toISOString());
}

/** The inbox belongs to this example. Shared runtime knows no report keys,
 * task/issue semantics, recipient identifiers, or reporting policy.
 *
 * External clients claim the scheduled window and return one decision per
 * report that arrived in it. The completed run's own arrival bounds name that
 * set. The arrival mark has already moved past the window when this runs, so
 * nothing reads these reports again: a report that came back without a
 * decision still gets a task, a decision for a report outside the window is
 * ignored, and reports beyond the call budget are named in one alert.
 */
async function triageIssueReport(
  ctx: ReactionContext,
  client: ReactionClient
): Promise<Record<string, unknown>> {
  const decisions = ctx.extracted_data.reports as Decision[];
  if (!Array.isArray(decisions))
    throw new Error("Expected a list of issue triage decisions");
  // The inbox stamps the sender and a digest of the complete title, body and
  // data. Only trust that pair on its original event. Keep the origin-based
  // report key separate for evidence, replay and delivery.
  const reports = (await client.query(`
    SELECT e.id, e.title,
      md5(e.origin_id) AS report_key,
      CASE WHEN e.metadata->>'_lobu_inbox_origin_id' = e.origin_id
        THEN (e.metadata->'inbox_submission')::text || ':' || (e.metadata->>'inbox_fingerprint')
      END AS submission_key,
      e.payload_data->'evidence'->>'failure_fingerprint' AS failure_fingerprint,
      e.payload_data->>'kind' AS report_kind,
      e.payload_data->>'expected' AS expected,
      e.payload_data->>'actual' AS actual
    FROM events e
    WHERE e.semantic_type = 'product.issue'
      AND e.metadata->'inbox_submission'->>'inbox' = 'product.issue'
      AND e.created_at >= ${instant(ctx.window.window_start)}::timestamptz
      AND e.created_at < ${instant(ctx.window.window_end)}::timestamptz
    ORDER BY e.id
    LIMIT ${WINDOW_READ_LIMIT}
  `)) as WindowReport[];
  // The first decision for a report stands.
  const decisionFor = new Map<number, Decision>();
  for (const decision of decisions) {
    const reportId = id(decision.report_id);
    if (!decisionFor.has(reportId)) decisionFor.set(reportId, decision);
  }
  const decided = reports.filter((report) =>
    decisionFor.has(Number(report.id))
  );
  const undecided = reports.filter(
    (report) => !decisionFor.has(Number(report.id))
  );
  const opened = Math.max(
    0,
    Math.min(undecided.length, REPORT_CAPACITY - decided.length)
  );
  const work = [
    ...decided.map((report) => ({
      report,
      decision: decisionFor.get(Number(report.id)) as Decision,
      fallback: false,
    })),
    ...undecided.slice(0, opened).map((report) => ({
      report,
      decision: fallbackDecision(report),
      fallback: true,
    })),
  ];
  const source = {
    automation_id: id(ctx.window.automation_id),
    run_id: id(ctx.window.run_id),
  };
  const results: Array<{ report_id: number; task_id: number }> = [];
  // Resolve explicit matches before creating fallback tasks. Retries rebuild
  // this window-local index from each report's durable decision.
  const taskBySubmission = new Map<string, number>();
  work.sort(
    (a, b) => Number(!!b.decision.task_id) - Number(!!a.decision.task_id)
  );
  for (const { report, decision, fallback } of work) {
    const reportId = id(Number(report.id));
    if (!/^[0-9a-f]{32}$/.test(report.report_key))
      throw new Error("Issue report has no stable source identity");
    if (
      !decision.summary?.trim() ||
      decision.summary.length > 2000 ||
      !TASK_KINDS.includes(decision.kind)
    )
      throw new Error("Invalid issue triage");
    const priority: Priority = PRIORITIES.includes(
      decision.priority as Priority
    )
      ? (decision.priority as Priority)
      : fallbackPriority(decision.kind);
    const key = `issue-triage:${report.report_key}`;
    // The producer key persists the first decision. Replays keep its task
    // instead of rematching the same report or creating another task.
    const previous = (await client.query(`
      SELECT payload_data FROM events
      WHERE metadata ? '_lobu_idempotency_key'
        AND metadata->>'_lobu_idempotency_key' = ${literal(key)}
      LIMIT 1
    `)) as Array<{ payload_data: { task_id?: number } }>;
    let taskId = previous[0]?.payload_data?.task_id;
    if (!taskId) {
      // A cited failure fingerprint names its telemetry issue exactly; it wins
      // over a model match. The schema pins the 32-hex shape, rechecked here.
      let issueId = decision.issue_id;
      if (
        report.failure_fingerprint &&
        /^[0-9a-f]{32}$/.test(report.failure_fingerprint)
      ) {
        const [tracked] = (await client.query(`
          SELECT e.id FROM entities e
          WHERE e.slug = ${literal(`issue-${report.failure_fingerprint}`)}
            AND e.entity_type = 'issue' AND e.deleted_at IS NULL
          LIMIT 1
        `)) as Array<{ id: number }>;
        if (tracked) issueId = id(Number(tracked.id));
      }
      // Recheck a reused task too: a prior decision can outlive its target.
      const sharedTaskId = report.submission_key
        ? taskBySubmission.get(report.submission_key)
        : undefined;
      const targets = [decision.task_id, sharedTaskId, issueId].filter(
        (value): value is number => value !== undefined
      );
      if (targets.length) {
        const records = (await client.query(`
          SELECT e.id, e.entity_type FROM entities e
          WHERE e.id IN (${targets.map(id).join(",")}) AND e.deleted_at IS NULL
        `)) as Array<{ id: number; entity_type: string }>;
        const accessible = (target: number | undefined, expected: string) =>
          target !== undefined &&
          records.some(
            (row) => Number(row.id) === target && row.entity_type === expected
          );
        if (accessible(decision.task_id, "task")) taskId = decision.task_id;
        else if (accessible(sharedTaskId, "task")) taskId = sharedTaskId;
        if (!accessible(issueId, "issue")) issueId = undefined;
      }
      if (!taskId) {
        const slug = `issue-report-${report.report_key}`;
        const find = () =>
          client.query(`
          SELECT e.id FROM entities e
          WHERE e.slug = ${literal(slug)} AND e.entity_type = 'task' AND e.deleted_at IS NULL LIMIT 1
        `) as Promise<Array<{ id: number }>>;
        taskId = (await find())[0]?.id;
        if (!taskId) {
          try {
            const created = await client.entities.create({
              entity_type: "task",
              slug,
              name: (report.title || "Lobu issue report").slice(0, 160),
              metadata: {
                kind: decision.kind,
                status: "open",
                priority,
                summary: taskSummary(decision.summary),
                confidence: "hypothesis",
                next_action: fallback
                  ? "Read the linked report, set the priority, and reproduce the problem."
                  : "Reproduce the problem described in the linked report.",
              },
              automation_source: source,
            });
            taskId =
              created.entity?.id == null
                ? undefined
                : id(Number(created.entity.id));
            if (!taskId)
              throw new Error(
                "Issue report task creation requires approval or did not complete"
              );
          } catch (error) {
            // Concurrent retries meet on the same source-derived slug. Only
            // a successful indexed readback can turn a create error into success.
            taskId = (await find())[0]?.id;
            if (!taskId) throw error;
          }
        }
      }
      taskId = id(Number(taskId));
      const saved = await client.knowledge.save({
        title: "Reported Lobu issue",
        content: decision.summary,
        semantic_type: "observation",
        entity_ids: [taskId, ...(issueId ? [issueId] : [])],
        parent_event_id: reportId,
        idempotency_key: key,
        payload_data: {
          report_id: reportId,
          task_id: taskId,
          issue_id: issueId ?? null,
          verification: "user_reported",
        },
        automation_source: source,
      });
      if (!saved || !Number.isSafeInteger(saved.id) || saved.id <= 0)
        throw new Error("Issue report evidence was not saved");
    }
    if (report.submission_key)
      taskBySubmission.set(report.submission_key, id(Number(taskId)));
    await client.notifications.send({
      title: "Lobu issue reported",
      body: "A reported issue has been attached to a team task. Review its source evidence before changing issue lifecycle or affected-user counts.",
      recipients: "admins",
      idempotency_key: `issue-report-alert:${report.report_key}`,
      automation_source: source,
    });
    results.push({ report_id: reportId, task_id: id(Number(taskId)) });
  }
  const withoutTask = undecided.length - opened;
  if (opened > 0) {
    await client.notifications.send({
      title: "Lobu issue triage needs manual review",
      body: `${opened} issue report${opened === 1 ? "" : "s"} in this window had no triage decision. Fallback tasks were filed from the report text and need manual classification and priority review.`,
      recipients: "admins",
      idempotency_key: `issue-report-fallback:${source.run_id}`,
      automation_source: source,
    });
  }
  if (withoutTask > 0) {
    await client.notifications.send({
      title: "Lobu issue reports need manual triage",
      body: `${withoutTask}${reports.length === WINDOW_READ_LIMIT ? " or more" : ""} issue reports stored between ${new Date(String(ctx.window.window_start)).toISOString()} and ${new Date(String(ctx.window.window_end)).toISOString()} have no task. Triage them from the product.issue inbox.`,
      recipients: "admins",
      idempotency_key: `issue-report-untriaged:${source.run_id}`,
      automation_source: source,
    });
  }
  return {
    reports: results,
    decided: decided.length,
    fallback: opened,
    untriaged: undecided.length,
  };
}

export default function complete(
  ctx: ReactionContext,
  client: TaskReviewClient
): Promise<Record<string, unknown>> {
  return runTaskReview(
    ctx,
    client,
    {
      stoppedStatus: "deferred",
      roomForHelpers: ({ reports }) =>
        (reports as unknown[]).length <= REPORTS_WITH_HELPERS,
    },
    () => triageIssueReport(ctx, client)
  );
}
