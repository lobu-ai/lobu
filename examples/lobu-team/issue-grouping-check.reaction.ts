import type {
  AutomationScriptContext,
  ReactionClient,
} from "@lobu/connector-sdk";

/**
 * Finds issues that are probably several problems under one title. Errors group
 * by the functions that threw them, so a function many unrelated failures pass
 * through turns them into one issue. The fix is a `groupingKey` where those
 * errors are thrown; this names the function that needs one.
 *
 * A person judges each: one failure whose message carries a value the
 * parameterizer missed looks the same.
 */
export const MIN_MESSAGES = 8;
const DAYS = 7;

// Keyed errors were grouped on purpose, and an error without a stack already
// groups by its message, so only stack groups can hide unrelated failures.
const MIXED_GROUPS_SQL = `
SELECT
  SpanAttributes['error.fingerprint'] AS fingerprint,
  any(SpanAttributes['error.grouping']) AS grouped_by,
  uniqExact(SpanAttributes['exception.message']) AS messages,
  uniqExact(SpanName) AS places,
  count() AS seen
FROM observability.otel_traces
WHERE Timestamp >= now() - INTERVAL ${DAYS} DAY
  AND ResourceAttributes['k8s.namespace.name'] = 'summaries-prod'
  AND position(SpanAttributes['error.grouping'], '|frames:') > 0
GROUP BY fingerprint
HAVING messages >= ${MIN_MESSAGES}
ORDER BY messages DESC, fingerprint
LIMIT 20`;

export default async function checkIssueGrouping(
  ctx: AutomationScriptContext,
  client: ReactionClient
): Promise<{ mixed: string[] }> {
  const groups = (await client.query(MIXED_GROUPS_SQL, {
    connection: "lobu-analytics",
  })) as Array<{
    fingerprint: string;
    grouped_by: string;
    messages: number | string;
    places: number | string;
    seen: number | string;
  }>;
  for (const group of groups) {
    // One notice per group, ever: a known mixed group is not news every week.
    await client.notifications.send({
      title: `One issue may hide several problems: ${group.messages} different messages`,
      body: [
        `Fingerprint ${group.fingerprint} took ${group.seen} errors with ${group.messages} different messages from ${group.places} places in ${DAYS} days.`,
        `Grouped by: ${group.grouped_by}`,
        "If they are unrelated, give the errors a groupingKey where they are thrown.",
      ].join("\n\n"),
      recipients: "admins",
      idempotency_key: `mixed-issue-group:${group.fingerprint}`,
      automation_source: {
        automation_id: ctx.window.automation_id,
        run_id: ctx.window.run_id,
      },
    });
  }
  return { mixed: groups.map((group) => group.fingerprint) };
}
