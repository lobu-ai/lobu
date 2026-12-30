/**
 * F14 regression: string-mode useQuery must surface query_sdk's documented
 * failure envelope (structuredContent { success:false, error:{...} } without
 * MCP isError) instead of projecting it to { data:null, error:null }.
 *
 * Real hook/runtime coverage: actual Provider + ViewBridge + useQuery with a
 * controlled host. No server/MCP semantic change: named-tool whole-response
 * semantics are preserved (domain success:false is NOT reinterpreted).
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { defineView, Provider, sql, tool, useQuery } from "../api.js";
import { fakeHost, tick } from "./host-harness.js";

interface Seen {
  loading: boolean;
  data: unknown;
  error: unknown;
  errorCode: string | null;
  truncated: boolean;
  truncatedColumns: string[];
}

let latest: Seen | null = null;
let refetchFn: (() => void) | null = null;

function QueryProbe({ query }: { query: Parameters<typeof useQuery>[0] }) {
  const { refetch, ...state } = useQuery(query);
  latest = state;
  refetchFn = refetch;
  return null;
}

function NamedProbe() {
  const { refetch, ...state } = useQuery(tool("some_tool", { a: 1 }));
  latest = state;
  refetchFn = refetch;
  return null;
}

const DEF = defineView({ key: "f14probe", attach: [] });

const host = fakeHost();

beforeEach(() => {
  latest = null;
  refetchFn = null;
});

async function ready(view = <QueryProbe query="return 1" />): Promise<void> {
  await host.connect(
    <Provider def={DEF} bridge={host.bridge}>
      {view}
    </Provider>,
    { hostContext: { theme: "light" } }
  );
  expect(host.toolCalls()).toHaveLength(0);
  await host.notify("ui/notifications/tool-input", {
    arguments: { scope: {}, params: {} },
  });
}

describe("useQuery string-mode query_sdk failure envelope (F14)", () => {
  test("success:false without isError surfaces the SDK message", async () => {
    await ready();
    expect(host.toolCalls()).toHaveLength(1);
    const first = host.toolCalls()[0] as { id: number; params: unknown };
    // String shorthand dispatches query_sdk.
    expect(first.params).toMatchObject({
      name: "query_sdk",
    });
    await act(async () => {
      host.send({
        jsonrpc: "2.0",
        id: first.id,
        result: {
          structuredContent: {
            success: false,
            error: {
              name: "ScriptError",
              message: "SDK_BOOM",
              code: "INTERNAL",
            },
          },
          content: [],
        },
      });
      await tick();
    });
    expect(latest).toEqual({
      loading: false,
      data: null,
      error: "SDK_BOOM",
      errorCode: "INTERNAL",
      truncated: false,
      truncatedColumns: [],
    });
  });

  test("missing message falls back to 'Query script failed'", async () => {
    await ready();
    const first = host.toolCalls()[0] as { id: number };
    await act(async () => {
      host.send({
        jsonrpc: "2.0",
        id: first.id,
        result: {
          structuredContent: { success: false, error: { name: "Oops" } },
          content: [],
        },
      });
      await tick();
    });
    expect(latest).toEqual({
      loading: false,
      data: null,
      error: "Query script failed",
      errorCode: null,
      truncated: false,
      truncatedColumns: [],
    });
  });

  test("text-JSON fallback follows the same branch", async () => {
    await ready();
    const first = host.toolCalls()[0] as { id: number };
    await act(async () => {
      host.send({
        jsonrpc: "2.0",
        id: first.id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                success: false,
                error: { name: "ScriptError", message: "TEXT_JSON_BOOM" },
              }),
            },
          ],
        },
      });
      await tick();
    });
    expect(latest).toEqual({
      loading: false,
      data: null,
      error: "TEXT_JSON_BOOM",
      errorCode: null,
      truncated: false,
      truncatedColumns: [],
    });
  });

  test("named-tool domain success:false is not reinterpreted", async () => {
    await ready(<NamedProbe />);
    expect(host.toolCalls()).toHaveLength(1);
    const first = host.toolCalls()[0] as { id: number };
    const body = { success: false, error: { message: "DOMAIN_NO" }, rows: [1] };
    await act(async () => {
      host.send({
        jsonrpc: "2.0",
        id: first.id,
        result: { structuredContent: body, content: [] },
      });
      await tick();
    });
    // Whole-response semantics preserved: body delivered as data, no error.
    expect(latest).toEqual({
      loading: false,
      data: body,
      error: null,
      errorCode: null,
      truncated: false,
      truncatedColumns: [],
    });
  });
});

describe("useQuery guardrails through the host bridge", () => {
  test.each([
    "sql",
    "sdk",
  ] as const)("%s preserves guardrails and resets them on recovery or transport failure", async (kind) => {
    await ready(
      <QueryProbe query={kind === "sql" ? sql`SELECT 1` : "return 1"} />
    );
    expect(latest).toEqual({
      loading: true,
      data: null,
      error: null,
      errorCode: null,
      truncated: false,
      truncatedColumns: [],
    });
    expect(host.toolCalls()[0]?.params).toEqual({
      name: kind === "sql" ? "query_sql" : "query_sdk",
      arguments:
        kind === "sql"
          ? { sql: "SELECT 1", limit: 500 }
          : { script: "return 1" },
    });

    const responses = [
      {
        result: {
          isError: true,
          structuredContent:
            kind === "sql"
              ? { rows: [], error: "slow", error_code: "UPSTREAM_TIMEOUT" }
              : {
                  success: false,
                  error: { message: "slow", code: "UPSTREAM_TIMEOUT" },
                },
        },
        expected: {
          data: null,
          error: "slow",
          errorCode: "UPSTREAM_TIMEOUT",
          truncated: false,
          truncatedColumns: [],
        },
      },
      {
        result: {
          structuredContent:
            kind === "sql"
              ? {
                  rows: [{ metadata: { _truncated: true, bytes: 55000 } }],
                  has_more: true,
                  truncated_columns: ["metadata"],
                }
              : {
                  success: true,
                  return_value_preview: "[",
                  return_truncated: { total_bytes: 900000, kept_bytes: 1 },
                },
        },
        expected: {
          data:
            kind === "sql"
              ? [{ metadata: { _truncated: true, bytes: 55000 } }]
              : null,
          error: null,
          errorCode: null,
          truncated: true,
          truncatedColumns: kind === "sql" ? ["metadata"] : [],
        },
      },
      {
        error: { code: -32603, message: "Host unavailable" },
        expected: {
          data: null,
          error: "Host unavailable",
          errorCode: null,
          truncated: false,
          truncatedColumns: [],
        },
      },
      {
        result: {
          structuredContent:
            kind === "sql"
              ? { rows: [{ n: 2 }], has_more: false }
              : { success: true, return_value: [{ n: 2 }] },
        },
        expected: {
          data: [{ n: 2 }],
          error: null,
          errorCode: null,
          truncated: false,
          truncatedColumns: [],
        },
      },
    ];
    for (const [index, { expected, ...response }] of responses.entries()) {
      if (index > 0) {
        await act(async () => {
          refetchFn?.();
          await tick();
        });
      }
      expect(host.toolCalls()).toHaveLength(index + 1);
      const call = host.toolCalls()[index] as { id: number };
      await act(async () => {
        host.send({ jsonrpc: "2.0", id: call.id, ...response });
        await tick();
      });
      expect(latest).toEqual({ loading: false, ...expected });
    }
  });
});
