import { describe, expect, test } from "bun:test";
import checkIssueGrouping from "../issue-grouping-check.reaction";

type Args = Parameters<typeof checkIssueGrouping>;

async function run(rows: Record<string, unknown>[]) {
  const sent: Array<Record<string, unknown>> = [];
  const client = {
    query: async () => rows,
    notifications: {
      send: async (notice: Record<string, unknown>) => {
        sent.push(notice);
      },
    },
  };
  const result = await checkIssueGrouping(
    { window: { automation_id: 7, run_id: 9 } } as unknown as Args[0],
    client as unknown as Args[1]
  );
  return { result, sent };
}

// ClickHouse returns 64-bit counts as strings.
const row = (fingerprint: string) => ({
  fingerprint,
  grouped_by: "v1|ToolUserError||frames:check>validate",
  messages: "13",
  places: "8",
  seen: "33",
});

describe("issue grouping check", () => {
  test("names the shared functions, with one lasting notice per fingerprint", async () => {
    const [a, b] = ["a".repeat(32), "b".repeat(32)];
    const first = await run([row(a), row(b)]);
    const nextWeek = await run([row(a)]);
    expect(first.result.mixed).toEqual([a, b]);
    expect(String(first.sent[0]?.body)).toContain("frames:check>validate");
    const keys = first.sent.map((notice) => notice.idempotency_key);
    expect(new Set(keys).size).toBe(2);
    expect(nextWeek.sent[0]?.idempotency_key).toBe(keys[0]);
  });

  test("says nothing when no group is mixed", async () => {
    expect(await run([])).toEqual({ result: { mixed: [] }, sent: [] });
  });
});
