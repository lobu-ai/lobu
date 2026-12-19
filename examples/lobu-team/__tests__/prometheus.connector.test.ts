import { describe, expect, it } from "bun:test";
import type { QueryContext } from "@lobu/connector-sdk";
import { queryPrometheus } from "../prometheus.connector.ts";

function context(overrides: Partial<QueryContext<any>> = {}) {
  return {
    query: 'up{job="node-exporter"}',
    config: { PROMETHEUS_URL: "https://prometheus.example.test" },
    credentials: null,
    ...overrides,
  } as QueryContext<any>;
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("read-only Prometheus connector", () => {
  it("runs an instant PromQL vector query and flattens labels and samples", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const result = await queryPrometheus(
      context({ limit: 50, offset: 0 }),
      async (input, init) => {
        seenUrl = String(input);
        seenInit = init;
        return jsonResponse({
          status: "success",
          data: {
            resultType: "vector",
            result: [
              {
                metric: {
                  __name__: "up",
                  job: "node-exporter",
                  instance: "10.0.0.1:9100",
                },
                value: [1797666000.5, "1"],
              },
            ],
          },
        });
      }
    );
    expect(seenUrl).toBe("https://prometheus.example.test/api/v1/query");
    expect(seenInit?.method).toBe("POST");
    expect(seenInit?.redirect).toBe("error");
    expect(new URLSearchParams(String(seenInit?.body)).get("query")).toBe(
      'up{job="node-exporter"}'
    );
    expect(new URLSearchParams(String(seenInit?.body)).get("timeout")).toBe(
      "20s"
    );
    expect(result.rows).toEqual([
      {
        __name__: "up",
        instance: "10.0.0.1:9100",
        job: "node-exporter",
        timestamp: "2026-12-19T07:40:00.500Z",
        value: 1,
      },
    ]);
    expect(result.columns).toEqual([
      { name: "__name__", type: "string" },
      { name: "instance", type: "string" },
      { name: "job", type: "string" },
      { name: "timestamp", type: "string" },
      { name: "value", type: "number" },
    ]);
    expect(result.total).toBe(1);
  });

  for (const resultType of ["vector", "matrix"] as const) {
    it(`preserves reserved labels and sorts by their final columns in ${resultType} results`, async () => {
      for (const occupied of [false, true]) {
        const existingLabels = occupied
          ? {
              label_timestamp: "original timestamp prefix",
              label_label_timestamp: "original double timestamp prefix",
              label_value: "original value prefix",
              label_label_value: "original double value prefix",
            }
          : {};
        const timestampColumn = occupied
          ? "label_label_label_timestamp"
          : "label_timestamp";
        const valueColumn = occupied
          ? "label_label_label_value"
          : "label_value";
        const samples = [
          {
            metric: {
              value: "20",
              timestamp: "200",
              job: "node-exporter",
              ...existingLabels,
            },
            value: [1797666000, "1"],
          },
          {
            metric: {
              ...existingLabels,
              job: "node-exporter",
              timestamp: "100",
              value: "10",
            },
            value: [1797666060, "9"],
          },
        ];
        const fetchImpl = async () =>
          jsonResponse({
            status: "success",
            data: {
              resultType,
              result: samples.map(({ metric, value }) =>
                resultType === "vector"
                  ? { metric, value }
                  : { metric, values: [value] }
              ),
            },
          });
        const result = await queryPrometheus(context(), fetchImpl);
        expect(result.rows).toEqual([
          {
            ...existingLabels,
            job: "node-exporter",
            [timestampColumn]: "200",
            [valueColumn]: "20",
            timestamp: "2026-12-19T07:40:00.000Z",
            value: 1,
          },
          {
            ...existingLabels,
            job: "node-exporter",
            [timestampColumn]: "100",
            [valueColumn]: "10",
            timestamp: "2026-12-19T07:41:00.000Z",
            value: 9,
          },
        ]);
        expect(
          Object.fromEntries(
            result.columns.map(({ name, type }) => [name, type])
          )
        ).toEqual({
          ...Object.fromEntries(
            Object.keys(existingLabels).map((key) => [key, "string"])
          ),
          job: "string",
          [timestampColumn]: "string",
          [valueColumn]: "string",
          timestamp: "string",
          value: "number",
        });
        for (const column of [timestampColumn, valueColumn]) {
          for (const order of ["asc", "desc"] as const) {
            const sorted = await queryPrometheus(
              context({ sort: { column, order } }),
              fetchImpl
            );
            expect(sorted.rows).toEqual(
              order === "asc" ? [...result.rows].reverse() : result.rows
            );
          }
        }
        await expect(
          queryPrometheus(
            context({ sort: { column: "unknown", order: "asc" } }),
            fetchImpl
          )
        ).rejects.toMatchObject({ status: 400 });
      }
    });
  }

  it("runs a bounded range query from the JSON envelope and applies pagination", async () => {
    let seenUrl = "";
    let seenBody = "";
    const result = await queryPrometheus(
      context({
        query: JSON.stringify({
          query: 'up{job="node-exporter"}',
          start: "2026-12-19T00:00:00Z",
          end: "2026-12-19T01:00:00Z",
          step: "60s",
        }),
        limit: 2,
        offset: 1,
      }),
      async (input, init) => {
        seenUrl = String(input);
        seenBody = String(init?.body);
        return jsonResponse({
          status: "success",
          data: {
            resultType: "matrix",
            result: [
              {
                metric: { job: "node-exporter" },
                values: [
                  [1797638400, "1"],
                  [1797638460, "2"],
                  [1797638520, "3"],
                ],
              },
            ],
          },
        });
      }
    );
    expect(seenUrl).toBe("https://prometheus.example.test/api/v1/query_range");
    const params = new URLSearchParams(seenBody);
    expect(params.get("query")).toBe('up{job="node-exporter"}');
    expect(params.get("start")).toBe("2026-12-19T00:00:00Z");
    expect(params.get("end")).toBe("2026-12-19T01:00:00Z");
    expect(params.get("step")).toBe("60s");
    expect(result.rows.map((row) => row.value)).toEqual([2, 3]);
    expect(result.total).toBe(3);
  });

  it("accepts the client query ceiling and caps pages while preserving the total", async () => {
    for (const count of [0, 1, 502]) {
      const result = await queryPrometheus(
        context({ limit: 5000, offset: count > 500 ? 1 : 0 }),
        async () =>
          jsonResponse({
            status: "success",
            data: {
              resultType: "vector",
              result: Array.from({ length: count }, (_, index) => ({
                metric: { instance: `node-${index}` },
                value: [1797666000, String(index)],
              })),
            },
          })
      );
      expect(result.rows).toHaveLength(Math.min(count, 500));
      expect(result.total).toBe(count);
      if (count > 500) {
        expect(result.rows[0].value).toBe(1);
        expect(result.rows[499].value).toBe(500);
      }
    }
  });

  it("keeps metric-selector PromQL that begins with a brace as an instant query", async () => {
    let seenUrl = "";
    let seenBody = "";
    await queryPrometheus(
      context({ query: '{__name__="up",job="node-exporter"}' }),
      async (input, init) => {
        seenUrl = String(input);
        seenBody = String(init?.body);
        return jsonResponse({
          status: "success",
          data: { resultType: "vector", result: [] },
        });
      }
    );
    expect(seenUrl).toBe("https://prometheus.example.test/api/v1/query");
    expect(new URLSearchParams(seenBody).get("query")).toBe(
      '{__name__="up",job="node-exporter"}'
    );
  });

  it("returns scalar and string results as typed rows", async () => {
    const scalar = await queryPrometheus(
      context({ query: "vector(42)" }),
      async () =>
        jsonResponse({
          status: "success",
          data: { resultType: "scalar", result: [1797666000, "42.5"] },
        })
    );
    expect(scalar.rows).toEqual([
      { timestamp: "2026-12-19T07:40:00.000Z", value: 42.5 },
    ]);
    const text = await queryPrometheus(
      context({ query: '"hello"' }),
      async () =>
        jsonResponse({
          status: "success",
          data: { resultType: "string", result: [1797666000, "hello"] },
        })
    );
    expect(text.rows).toEqual([
      { timestamp: "2026-12-19T07:40:00.000Z", value: "hello" },
    ]);
    for (const value of ["42", "", "  ", "0", "NaN", "+Inf"]) {
      const text = await queryPrometheus(
        context({ query: JSON.stringify(value) }),
        async () =>
          jsonResponse({
            status: "success",
            data: { resultType: "string", result: [1797666000, value] },
          })
      );
      expect(text.rows).toEqual([
        { timestamp: "2026-12-19T07:40:00.000Z", value },
      ]);
      expect(text.columns.find((column) => column.name === "value")?.type).toBe(
        "string"
      );
    }
  });

  it("rejects invalid origins, query envelopes and bounds before any fetch", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return jsonResponse({
        status: "success",
        data: { resultType: "vector", result: [] },
      });
    };
    const reject = (query: any, config?: any, options: any = {}) =>
      queryPrometheus(
        context({
          query,
          config: config ?? {
            PROMETHEUS_URL: "https://prometheus.example.test",
          },
          ...options,
        }),
        fetchImpl
      );
    await expect(
      reject("up", { PROMETHEUS_URL: "http://prometheus.example.test" })
    ).rejects.toThrow("HTTPS origin");
    await expect(
      reject("up", { PROMETHEUS_URL: "https://prometheus.example.test/path" })
    ).rejects.toThrow("HTTPS origin");
    await expect(
      reject("up", {
        PROMETHEUS_URL: "https://user:pass@prometheus.example.test",
      })
    ).rejects.toThrow("HTTPS origin");
    await expect(reject("   ")).rejects.toThrow("must not be empty");
    await expect(reject("x".repeat(8193))).rejects.toThrow("8192");
    await expect(
      reject(
        JSON.stringify({ query: "up", start: "1760000000", end: "1760003600" })
      )
    ).rejects.toThrow("require start, end and step");
    await expect(
      reject(JSON.stringify({ query: "up", start: "0", end: "1", step: "0" }))
    ).rejects.toThrow("positive duration");
    await expect(
      reject(JSON.stringify({ query: "up", admin: true }))
    ).rejects.toThrow("Unsupported query field");
    for (const limit of [0, -1, 1.5, 5000.5, Infinity, NaN]) {
      await expect(reject("up", undefined, { limit })).rejects.toThrow(
        "limit must be"
      );
    }
    await expect(reject("up", undefined, { offset: -1 })).rejects.toThrow(
      "offset must be"
    );
    await expect(
      reject("up", undefined, { exactMatch: { columns: ["x"] } } as any)
    ).rejects.toThrow("does not support SQL filters");
    expect(calls).toBe(0);
  });

  it("maps upstream failures to bounded, status-preserving errors", async () => {
    await expect(
      queryPrometheus(context(), async () =>
        jsonResponse(
          {
            status: "error",
            errorType: "bad_data",
            error: "invalid parameter",
          },
          400
        )
      )
    ).rejects.toMatchObject({
      message: "Prometheus query failed: invalid parameter",
      status: 400,
    });
    await expect(
      queryPrometheus(
        context(),
        async () =>
          new Response("secret upstream credential echo", { status: 401 })
      )
    ).rejects.toMatchObject({
      message: "Prometheus authorization failed",
      status: 401,
    });
    await expect(
      queryPrometheus(
        context(),
        async () => new Response("not json", { status: 500 })
      )
    ).rejects.toMatchObject({
      message: "Prometheus query failed (HTTP 500)",
      status: 500,
    });
    await expect(
      queryPrometheus(context(), async () =>
        jsonResponse({ status: "success" }, 200)
      )
    ).rejects.toMatchObject({ status: 502 });
    await expect(
      queryPrometheus(context(), async () => {
        const chunks = [new Uint8Array(2 * 1024 * 1024), new Uint8Array(1)];
        return new Response(
          new ReadableStream({
            pull(controller) {
              const next = chunks.shift();
              if (next) controller.enqueue(next);
              else controller.close();
            },
          })
        );
      })
    ).rejects.toThrow("exceeds 2 MiB");
    let calls = 0;
    await expect(
      queryPrometheus(context(), async () => {
        calls++;
        throw new Error("connect ECONNREFUSED internal-host:9090 secret");
      })
    ).rejects.toMatchObject({
      message: "Prometheus transport failed",
      status: 502,
    });
    expect(calls).toBe(1);
  });

  it("sorts and pages rows while reporting the total", async () => {
    const result = await queryPrometheus(
      context({
        query: `label_replace(vector(1), "resource", "cpu", "", "")`,
        sort: { column: "value", order: "desc" },
        limit: 1,
      }),
      async () =>
        jsonResponse({
          status: "success",
          data: {
            resultType: "vector",
            result: [
              { metric: { resource: "a" }, value: [1797666000, "1"] },
              { metric: { resource: "b" }, value: [1797666000, "3"] },
              { metric: { resource: "c" }, value: [1797666000, "2"] },
            ],
          },
        })
    );
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ resource: "b", value: 3 });
    expect(result.total).toBe(3);
  });

  it("sorts empty results by sample columns and still rejects unknown columns", async () => {
    for (const resultType of ["vector", "matrix"]) {
      const fetchImpl = async () =>
        jsonResponse({
          status: "success",
          data: { resultType, result: [] },
        });
      for (const column of ["timestamp", "value"]) {
        for (const order of ["asc", "desc"] as const) {
          const result = await queryPrometheus(
            context({ sort: { column, order } }),
            fetchImpl
          );
          expect(result.rows).toEqual([]);
          expect(result.total).toBe(0);
        }
      }
      await expect(
        queryPrometheus(
          context({ sort: { column: "unknown", order: "desc" } }),
          fetchImpl
        )
      ).rejects.toMatchObject({ status: 400 });
    }
  });
});
