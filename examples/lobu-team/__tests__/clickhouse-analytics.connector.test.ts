import { describe, expect, it } from "bun:test";
import type { QueryContext } from "@lobu/connector-sdk";
import {
  queryAnalytics,
  readOnlyQuery,
} from "../clickhouse-analytics.connector.ts";
import { readUserMilestones } from "../user-milestones.ts";

describe("source-backed user milestones", () => {
  it("pages exact milestones through HTTP without leaking source extras or mixing accounts", async () => {
    const user = "synthetic-user";
    let sourceUser = user;
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json({
          meta: [
            "origin_id",
            "user_id",
            "occurred_at",
            "title",
            "payload_text",
            "private_extra",
            "__lobu_analytics_total__",
          ].map((name) => ({ name, type: "String" })),
          data: ["landing", "first-success"].map((kind) => ({
            origin_id: `${kind}:${user}`,
            user_id: sourceUser,
            occurred_at: "2026-01-02 03:04:05.123",
            title: kind,
            payload_text: "Recorded milestone",
            computed_at: "2026-01-02 06:00:00",
            success_kind: kind === "first-success" ? "source_read" : null,
            private_extra: "must-not-leak",
            __lobu_analytics_total__: "2",
          })),
        }),
    });
    const context = {
      feedKey: "user_milestones",
      config: { CLICKHOUSE_URL: "https://analytics.example.test" },
      credentials: null,
      match: { path: "metadata.user_id", values: [user] },
      limit: 1,
    };
    const read = (ctx: Parameters<typeof readUserMilestones>[0]) =>
      readUserMilestones(ctx, (query) =>
        queryAnalytics(query, (_url, init) => fetch(server.url, init))
      );
    try {
      const first = await read(context);
      const second = await read({ ...context, cursor: first.nextCursor });
      const rows = [...first.rows, ...second.rows];
      expect(new Set(rows.map((row) => row.origin_id)).size).toBe(2);
      expect(second.hasMore).toBe(false);
      expect(second.nextCursor).toBeUndefined();
      expect(rows.map((row) => row.origin_type).sort()).toEqual([
        "product.first_success",
        "product.landing_attributed",
      ]);
      expect(
        rows.find((row) => row.origin_id === `landing:${user}`)?.metadata
      ).toMatchObject({
        user_id: user,
        evidence_basis: "inferred",
        attribution_method: "ip_user_agent_24h",
        computed_at: "2026-01-02T06:00:00.000Z",
      });
      expect(
        rows.find((row) => row.origin_id === `first-success:${user}`)?.metadata
      ).toMatchObject({
        user_id: user,
        evidence_basis: "observed",
        success_kind: "source_read",
        computed_at: "2026-01-02T06:00:00.000Z",
        coverage: { signup_cohort_days: 90, success_window_days: 7 },
      });
      expect(
        rows.every((row) => row.occurred_at === "2026-01-02T03:04:05.123Z")
      ).toBe(true);
      expect(
        rows.every(
          (row) => (row.metadata as { user_id: string }).user_id === user
        )
      ).toBe(true);
      expect(JSON.stringify(rows)).not.toContain("must-not-leak");
      expect(first.rowCursors).toEqual([first.nextCursor!]);
      await expect(
        read({
          ...context,
          cursor: first.nextCursor,
          match: { path: "metadata.user_id", values: ["another-user"] },
        })
      ).rejects.toThrow("cursor");
      await expect(read({ ...context, match: undefined })).rejects.toThrow(
        "one exact"
      );
      sourceUser = "another-user";
      await expect(read(context)).rejects.toThrow("projection");
    } finally {
      server.stop(true);
    }
  });
});

describe("ClickHouse SQL boundary", () => {
  for (const sql of [
    "SELECT 1; DROP TABLE telemetry",
    "WITH x AS (SELECT 1) INSERT INTO telemetry SELECT * FROM x",
    "SELECT 1 INTO OUTFILE '/tmp/out'",
    "SELECT 1 SETTINGS readonly=0",
    "SELECT 1. SETTINGS readonly=0",
    "SELECT x FROM t WHERE y > 0. SETTINGS max_execution_time=3600",
    "SELECT 1e5. SETTINGS readonly=0",
    "SELECT 1. FORMAT CSV",
    "SELECT 1 SETTINGS .5",
    "SELECT 1 FORMAT CSV",
    "SET readonly=0",
    "SYSTEM SHUTDOWN",
    "SELECT 1 SYSTEM SHUTDOWN",
    "WITH x AS (SELECT 1) SYSTEM FLUSH LOGS",
    "SELECT 1); SELECT 2 --",
    "SELECT 'unterminated",
    "SELECT 1 /* unclosed",
    "SELECT (1",
    "SELECT 1\0",
    "SELECT 1 AS __lobu_analytics_total__",
    'SELECT 1 AS "__lobu_analytics_total__"',
    "SELECT 1 AS `__lobu_analytics_total__`",
    "SELECT $$'$$ SETTINGS readonly=0 --'",
    "SELECT $t$'$t$ AS x FORMAT CSV --'",
  ])
    it(`refuses ${JSON.stringify(sql)}`, () =>
      expect(() => readOnlyQuery(sql)).toThrow());

  for (const sql of [
    "SELECT 'SETTINGS; INSERT INTO x' AS label",
    "SELECT 'escaped\\'quote' AS label",
    'SELECT "format", `settings` FROM telemetry',
    "/* outer /* nested */ comment */ SELECT 1",
    "WITH x AS (SELECT 1) SELECT * FROM x",
    "(SELECT 1) UNION ALL (SELECT 2)",
    "-- query\nSELECT 1 # SETTINGS readonly=0",
    "SELECT database, name FROM system.tables WHERE database = 'observability'",
    "SELECT name, type FROM SYSTEM /* metadata */ . columns WHERE table = 'otel_traces'",
    "SELECT t.settings, t.format FROM telemetry AS t",
    "SELECT * FROM telemetry.settings",
    'SELECT * FROM "telemetry".settings, `t`.format',
  ])
    it(`accepts a wrapped read ${JSON.stringify(sql)}`, () =>
      expect(readOnlyQuery(sql)).toBe(sql));

  it("counts bytes before accepting SQL", () => {
    expect(() => readOnlyQuery(`SELECT '${"é".repeat(33000)}'`)).toThrow(
      "UTF-8"
    );
  });
});

describe("ClickHouse query HTTP boundary", () => {
  const context = (
    query: string
  ): QueryContext<{ CLICKHOUSE_URL: string }> => ({
    query,
    config: { CLICKHOUSE_URL: "https://analytics.example.test" },
    credentials: null,
  });
  const total = "__lobu_analytics_total__";

  it.each([
    undefined,
    "307",
  ])("preserves successful source values and pagination (exception header: %s)", async (code) => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json(
          {
            meta: [
              { name: "id", type: "UInt64" },
              { name: "amount", type: "Decimal(38, 8)" },
              { name: total, type: "UInt64" },
            ],
            data: [
              {
                id: "18446744073709551615",
                amount: "12345678901234567890.12345678",
                [total]: "1",
              },
            ],
          },
          {
            headers:
              code === undefined ? {} : { "X-ClickHouse-Exception-Code": code },
          }
        ),
    });
    try {
      const result = await queryAnalytics(
        context("SELECT id, amount FROM telemetry"),
        (_url, init) => fetch(server.url, init)
      );
      expect(result).toEqual({
        rows: [
          {
            id: "18446744073709551615",
            amount: "12345678901234567890.12345678",
          },
        ],
        columns: [
          { name: "id", type: "UInt64" },
          { name: "amount", type: "Decimal(38, 8)" },
        ],
        total: 1,
      });
    } finally {
      server.stop(true);
    }
  });

  it("does not relay credential-bearing upstream errors", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response("Authorization: Bearer synthetic-secret", { status: 403 }),
    });
    try {
      await expect(
        queryAnalytics(context("SELECT 1"), (_url, init) =>
          fetch(server.url, init)
        )
      ).rejects.toMatchObject({
        status: 403,
        message: "Analytics query failed (HTTP 403)",
      });
    } finally {
      server.stop(true);
    }
  });

  it("relays a ClickHouse query exception with its status", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(
          "Code: 47. DB::Exception: Unknown expression identifier `no_such_column` in scope SELECT no_such_column FROM telemetry. (UNKNOWN_IDENTIFIER) (version 25.3.1.1 (official build))\n",
          { status: 404, headers: { "X-ClickHouse-Exception-Code": "47" } }
        ),
    });
    try {
      const error = await queryAnalytics(
        context("SELECT no_such_column FROM telemetry"),
        (_url, init) => fetch(server.url, init)
      ).then(
        () => null,
        (thrown: unknown) => thrown
      );
      expect(error).toMatchObject({
        status: 404,
        sourceCode: "47",
        message:
          "Analytics query failed: Unknown expression identifier `no_such_column` in scope SELECT no_such_column FROM telemetry. (UNKNOWN_IDENTIFIER)",
      });
    } finally {
      server.stop(true);
    }
  });

  it.each([
    [500, "307", 400],
    [500, "158", 400],
    // Timed out, or used a query parameter the relay cannot bind.
    [500, "159", 400],
    [500, "456", 400],
    // The statement itself is invalid; ClickHouse still answers HTTP 500.
    [500, "184", 400],
    [500, "215", 400],
    [500, "42", 400],
    [500, "43", 400],
    [500, "179", 400],
    [500, "206", 400],
    [500, "207", 400],
    [500, "352", 400],
    [500, "386", 400],
    [500, "403", 400],
    // A parameterized view selected without its arguments, and a view's own argument check.
    [500, "51", 400],
    [500, "395", 400],
    [501, "48", 400],
    [401, "184", 401],
    [500, "1840", 500],
    [500, "47", 500],
    [500, "307x", 500],
    [500, "0202", 500],
    [401, "202", 401],
    [500, "0307", 500],
    [500, undefined, 500],
    [401, "307", 401],
    [403, "158", 403],
  ] as const)("classifies a failed query by exact ClickHouse code (HTTP %s, code %s)", async (status, code, expectedStatus) => {
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      fetch: () => {
        requests++;
        return new Response(
          "Code: 307. DB::Exception: synthetic read cap. (TOO_MANY_BYTES) (version 25.3.1.1)",
          {
            status,
            headers:
              code === undefined ? {} : { "X-ClickHouse-Exception-Code": code },
          }
        );
      },
    });
    try {
      await expect(
        queryAnalytics(context("SELECT 1"), (_url, init) =>
          fetch(server.url, init)
        )
      ).rejects.toMatchObject({ status: expectedStatus });
      expect(requests).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  // The analytics account has a concurrent-query limit. ClickHouse refuses a query
  // over it at admission with code 202 (TOO_MANY_SIMULTANEOUS_QUERIES), before it runs.
  const slotBusy = (status: number) =>
    new Response(
      "Code: 202. DB::Exception: Too many simultaneous queries for user synthetic_reader. Current: 1, maximum: 1. (TOO_MANY_SIMULTANEOUS_QUERIES) (version 25.3.1.1)",
      { status, headers: { "X-ClickHouse-Exception-Code": "202" } }
    );

  it.each([
    500, 503,
  ])("waits for the busy query slot instead of failing the read (HTTP %s)", async (status) => {
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        ++requests <= 2
          ? slotBusy(status)
          : Response.json({
              meta: [
                { name: "n", type: "UInt8" },
                { name: total, type: "UInt64" },
              ],
              data: [{ n: 1, [total]: "1" }],
            }),
    });
    try {
      const result = await queryAnalytics(
        context("SELECT 1 AS n"),
        (_url, init) => fetch(server.url, init)
      );
      expect(result).toEqual({
        rows: [{ n: 1 }],
        columns: [{ name: "n", type: "UInt8" }],
        total: 1,
      });
      expect(requests).toBe(3);
    } finally {
      server.stop(true);
    }
  });

  it("reports a slot that stays busy past the query budget as retryable throttling", async () => {
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      fetch: () => {
        requests++;
        return slotBusy(500);
      },
    });
    const started = Date.now();
    try {
      await expect(
        queryAnalytics(
          context("SELECT 1"),
          (_url, init) => fetch(server.url, init),
          1500
        )
      ).rejects.toMatchObject({
        status: 429,
        message:
          "Analytics query failed: Too many simultaneous queries for user synthetic_reader. Current: 1, maximum: 1. (TOO_MANY_SIMULTANEOUS_QUERIES)",
      });
      expect(requests).toBeGreaterThan(1);
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      server.stop(true);
    }
  });

  it("rejects an oversized streamed response and inconsistent totals", async () => {
    await expect(
      queryAnalytics(
        context("SELECT 1"),
        async () => new Response("x".repeat(2097153))
      )
    ).rejects.toThrow("2 MiB");
    await expect(
      queryAnalytics(context("SELECT 1"), async () =>
        Response.json({
          meta: [{ name: total, type: "UInt64" }],
          data: [{ [total]: "9007199254740993" }],
        })
      )
    ).rejects.toThrow("supported range");
    await expect(
      queryAnalytics(context("SELECT 1"), async () =>
        Response.json({
          meta: [{ name: total, type: "UInt64" }],
          data: [{ [total]: "0" }],
        })
      )
    ).rejects.toThrow("inconsistent");
  });

  it("clamps metric-sized pages to 500 rows and keeps the source total", async () => {
    let statement = "";
    const result = await queryAnalytics(
      { ...context("SELECT 1"), limit: 5000 },
      async (_url, init) => {
        statement = String(init?.body);
        return Response.json({
          meta: [{ name: total, type: "UInt64" }],
          data: [{ [total]: "2000" }],
        });
      }
    );
    expect(statement).toContain("LIMIT 500 OFFSET 0");
    expect(result.total).toBe(2000);
  });

  it("rejects unsupported routing, sort and pagination before source access", async () => {
    const fail = async (): Promise<Response> => {
      throw new Error("unexpected source access");
    };
    for (const url of [
      "http://analytics.example.test",
      "https://name:password@analytics.example.test",
      "https://analytics.example.test/?user=ingest",
      "https://analytics.example.test/path",
    ]) {
      await expect(
        queryAnalytics(
          { ...context("SELECT 1"), config: { CLICKHOUSE_URL: url } },
          fail
        )
      ).rejects.toThrow("HTTPS origin");
    }
    await expect(
      queryAnalytics({ ...context("SELECT 1"), offset: 10001 }, fail)
    ).rejects.toThrow("Pagination");
    for (const limit of [0, -1, 1.5, 5000.5, Infinity, NaN]) {
      await expect(
        queryAnalytics({ ...context("SELECT 1"), limit }, fail)
      ).rejects.toThrow("Pagination");
    }
    await expect(
      queryAnalytics(
        { ...context("SELECT 1"), sort: { column: "id; DROP", order: "asc" } },
        fail
      )
    ).rejects.toThrow("sort column");
  });
});
