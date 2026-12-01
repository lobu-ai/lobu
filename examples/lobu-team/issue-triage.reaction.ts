import type { ReactionClient, ReactionContext } from "@lobu/connector-sdk";

export const input = {
  type: "object",
  properties: {
    reports: {
      type: "array",
      // A window with no reports completes with an empty list.
      minItems: 0,
      // Bounds completion below the 200-call SDK quota: one window read plus
      // at most eight calls per report.
      maxItems: 20,
      items: {
        type: "object",
        properties: {
          report_id: { type: "integer", minimum: 1 },
          summary: { type: "string", minLength: 1, maxLength: 2000 },
          kind: { enum: ["bug", "feature", "ops", "content"] },
          task_id: { type: "integer", minimum: 1 },
          issue_id: { type: "integer", minimum: 1 },
        },
        required: ["report_id", "summary", "kind"],
        additionalProperties: false,
      },
    },
  },
  required: ["reports"],
  additionalProperties: false,
};

interface Decision {
  report_id: number;
  summary: string;
  kind: "bug" | "feature" | "ops" | "content";
  task_id?: number;
  issue_id?: number;
}

interface WindowReport {
  id: number;
  title: string | null;
  report_key: string;
  failure_fingerprint: string | null;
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
 * set, so a decision can neither skip a report nor reach outside the window.
 */
export default async function triageIssueReport(
  ctx: ReactionContext,
  client: ReactionClient
): Promise<Record<string, unknown>> {
  const decisions = ctx.extracted_data.reports as Decision[];
  if (!Array.isArray(decisions))
    throw new Error("Expected every report in this window exactly once");
  const reports = (await client.query(`
    SELECT e.id, e.title,
      md5(e.origin_id) AS report_key,
      e.payload_data->'evidence'->>'failure_fingerprint' AS failure_fingerprint
    FROM events e
    WHERE e.semantic_type = 'product.issue'
      AND e.metadata->'inbox_submission'->>'inbox' = 'product.issue'
      AND e.created_at >= ${instant(ctx.window.window_start)}::timestamptz
      AND e.created_at < ${instant(ctx.window.window_end)}::timestamptz
    ORDER BY e.id
    LIMIT 21
  `)) as WindowReport[];
  const decided = new Set(decisions.map((decision) => id(decision.report_id)));
  if (
    decided.size !== decisions.length ||
    decided.size !== reports.length ||
    reports.some((report) => !decided.has(id(Number(report.id))))
  )
    throw new Error("Expected every report in this window exactly once");
  const source = {
    automation_id: id(ctx.window.automation_id),
    run_id: id(ctx.window.run_id),
  };
  const results: Array<{ report_id: number; task_id: number }> = [];
  for (const decision of decisions) {
    const reportId = id(decision.report_id);
    const report = reports.find((row) => Number(row.id) === reportId);
    if (!report || !/^[0-9a-f]{32}$/.test(report.report_key))
      throw new Error("Issue report is not in this window");
    if (
      !decision.summary?.trim() ||
      decision.summary.length > 2000 ||
      !["bug", "feature", "ops", "content"].includes(decision.kind)
    )
      throw new Error("Invalid issue triage");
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
      const targets = [decision.task_id, issueId].filter(
        (value): value is number => value !== undefined
      );
      if (targets.length) {
        const records = (await client.query(`
          SELECT e.id, e.entity_type FROM entities e
          WHERE e.id IN (${targets.map(id).join(",")}) AND e.deleted_at IS NULL
        `)) as Array<{ id: number; entity_type: string }>;
        for (const [target, expected] of [
          [decision.task_id, "task"],
          [issueId, "issue"],
        ] as const) {
          if (
            target !== undefined &&
            !records.some(
              (row) => Number(row.id) === target && row.entity_type === expected
            )
          )
            throw new Error(
              "Issue report target is not an accessible task or issue"
            );
        }
      }
      taskId = decision.task_id;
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
                summary: decision.summary,
                confidence: "hypothesis",
                next_action:
                  "Verify or reproduce the reported issue before changing issue lifecycle or counts.",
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
    await client.notifications.send({
      title: "Lobu issue reported",
      body: "A reported issue has been attached to a team task. Review its source evidence before changing issue lifecycle or affected-user counts.",
      recipients: "admins",
      idempotency_key: `issue-report-alert:${report.report_key}`,
      automation_source: source,
    });
    results.push({ report_id: reportId, task_id: id(Number(taskId)) });
  }
  return { reports: results };
}
