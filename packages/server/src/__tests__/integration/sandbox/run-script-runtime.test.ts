/**
 * Sandbox runtime integration test.
 *
 * Asserts that the host runtime can actually load `isolated-vm` and run a
 * script end-to-end. Lives under integration/ and is invoked by the
 * `test:sandbox-runtime` package script — which CI runs under Node, the
 * production runtime.
 *
 * Background: `isolated-vm` is a V8 native addon. Bun (which uses
 * JavaScriptCore with a partial V8 ABI shim) cannot load it; the addon
 * throws at dlopen. The previous bun:test version of this suite hid that
 * gap by skipping when the runner reported `RuntimeUnavailable`. The
 * production app image silently regressed for months as a result.
 *
 * This file deliberately fails (not skips) when the runtime can't load
 * `isolated-vm` so the regression cannot ship again.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ToolError } from "@lobu/core";
import { Type } from "@sinclair/typebox";
import * as automationSource from "../../../automations/automation-source";
import { reactionErrorIsNonTransient } from "../../../automations/reaction-task";
import type { ClientSDK } from "../../../sandbox/client-sdk";
import { METHOD_METADATA } from "../../../sandbox/method-metadata";
import { ClientSdkActionError } from "../../../sandbox/namespaces/action-call";
import {
  MAX_SCRIPT_ERROR_MESSAGE_BYTES,
  MAX_SCRIPT_ERROR_STACK_BYTES,
  runScript,
} from "../../../sandbox/run-script";
import { createValidatedSdkMethod } from "../../../sandbox/sdk-preflight";
import { bindClientContext } from "../../../sandbox/workspace-activity";
import {
  classifySdkScriptError,
  SdkScriptResultSchema,
  toMcpPublicSdkScriptResult,
} from "../../../tools/sdk_run";
import {
  AccessDeniedError,
  McpScopeRequiredError,
  scopeDenialMessage,
} from "../../../tools/access-control";
import {
  validateToolResult,
  withValidatedArgs,
} from "../../../tools/validate-args";
import { ToolUserError } from "../../../utils/errors";

const StubArgsSchema = Type.Object({ args: Type.Array(Type.Unknown()) });

function createTestSdkMethod(
  path: string,
  method: (...args: unknown[]) => unknown,
): (...args: unknown[]) => Promise<unknown> {
  const handler = withValidatedArgs(
    `test.${path}`,
    StubArgsSchema,
    async ({ args }) => method(...args),
  );
  return createValidatedSdkMethod(handler, [], {
    path,
    prepareArgs: (...args) => ({ args }),
    projectArgs: (validated) =>
      (validated as { args: unknown[] }).args,
  });
}

// Counts compiles so the memo is asserted by call count rather than by
// wall-clock timing, which is unassertable at the ~3ms scale a warm run costs.
// The spy delegates to the real compiler, so every test in this file still
// exercises genuine esbuild + isolated-vm.
vi.mock("../../../utils/compiler-core", async (importActual) => {
  const actual =
    await importActual<typeof import("../../../utils/compiler-core")>();
  return { ...actual, compileSource: vi.fn(actual.compileSource) };
});

async function compileCallCount(): Promise<number> {
  const { compileSource } = await import("../../../utils/compiler-core");
  return vi.mocked(compileSource).mock.calls.length;
}

describe("sandbox runtime", () => {
  it("loads isolated-vm and runs a trivial script", async () => {
    const stubSdk = { log: () => undefined } as unknown as ClientSDK;
    const result = await runScript({
      source: "export default async () => 1 + 2;",
      sdk: stubSdk,
    });
    if (result.error?.name === "RuntimeUnavailable") {
      throw new Error(
        "isolated-vm failed to load under the test runtime. " +
          "Production runs the backend under Node; this test must too. " +
          `Detail: ${result.error.message}`,
      );
    }
    expect(result.success).toBe(true);
    expect(result.returnValue).toBe(3);
    expect(result.sdkCalls).toBe(0);
  });

  it("distinguishes a missing return from an explicit null", async () => {
    const stubSdk = { log: () => undefined } as unknown as ClientSDK;
    const [missing, explicitNull] = await Promise.all([
      runScript({ source: "export default async () => {};", sdk: stubSdk }),
      runScript({ source: "export default async () => null;", sdk: stubSdk }),
    ]);

    expect(missing).toMatchObject({
      success: true,
      returnValue: null,
      didReturnValue: false,
    });
    expect(explicitNull).toMatchObject({
      success: true,
      returnValue: null,
      didReturnValue: true,
    });
  });

  it("returns structured result shape", async () => {
    const stubSdk = { log: () => undefined } as unknown as ClientSDK;
    const result = await runScript({
      source: "export default async () => 42;",
      sdk: stubSdk,
    });
    expect(result).toHaveProperty("success");
    expect(result).toHaveProperty("logs");
    expect(result).toHaveProperty("durationMs");
    expect(result).toHaveProperty("sdkCalls");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("bounds thrown messages and stacks before returning them", async () => {
    const result = await runScript({
      source: `export default async () => {
        const error = new Error("💥".repeat(100_000));
        error.stack = "stack:" + "x".repeat(100_000);
        throw error;
      };`,
      sdk: stubSDK(),
      sdkMode: "read",
    });

    expect(result.success).toBe(false);
    expect(Buffer.byteLength(result.error?.message ?? "", "utf8")).toBeLessThanOrEqual(
      MAX_SCRIPT_ERROR_MESSAGE_BYTES,
    );
    expect(result.error?.message).toMatch(/… \[truncated\]$/);
    expect(Buffer.byteLength(result.error?.stack ?? "", "utf8")).toBeLessThanOrEqual(
      MAX_SCRIPT_ERROR_STACK_BYTES,
    );
    expect(result.error?.stack).toMatch(/… \[truncated\]$/);
  });

  it("classifies a missing default export as a validation error", async () => {
    const result = await runScript({
      source: "const value = 1;",
      sdk: stubSDK(),
      sdkMode: "read",
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      name: "ValidationError",
      message: "Script must `export default` an async function",
    });
  });

  it("classifies a bare IIFE as a missing default export", async () => {
    const result = await runScript({
      source:
        "(async () => { const rows = await client.entities.list(); return rows; })();",
      sdk: stubSDK(),
      sdkMode: "read",
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      name: "ValidationError",
      message: "Script must `export default` an async function",
    });
    expect(classifySdkScriptError(result.error!).code).toBe("VALIDATION");
  });

  it("guides a bare top-level await/return body to the required wrapper", async () => {
    const result = await runScript({
      source:
        "const rows = await client.entities.list();\nreturn rows;",
      sdk: stubSDK(),
      sdkMode: "read",
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      name: "ValidationError",
      code: "VALIDATION",
      line: 1,
    });
    expect(result.error?.message).toContain(
      "export default async (ctx, client) => {",
    );
    expect(result.error?.message).not.toContain("replace them with lobu");
  });

  it("guides a bare top-level return outside an ES-module package", async () => {
    const previousCwd = process.cwd();
    const cwd = await mkdtemp(join(tmpdir(), "lobu-script-return-"));
    try {
      process.chdir(cwd);
      const result = await runScript({
        source: "return 1 + 2;",
        sdk: stubSDK(),
        sdkMode: "read",
      });

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({
        name: "ValidationError",
        code: "VALIDATION",
        retryable: false,
      });
      expect(result.error?.message).toContain(
        "export default async (ctx, client) => {",
      );
      expect(result.error?.stack).toBeUndefined();
    } finally {
      process.chdir(previousCwd);
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("keeps the local-imports hint on a rejected local import", async () => {
    const result = await runScript({
      source:
        "import { helper } from './helper';\nexport default async () => helper();",
      sdk: stubSDK(),
      sdkMode: "read",
    });

    expect(result.success).toBe(false);
    expect(result.error?.name).toBe("ValidationError");
    expect(result.error?.message).toContain('Unsupported import "./helper"');
    expect(result.error?.message).toContain("replace them with lobu");
  });

  it("names swapped (client, ctx) parameters as a validation error", async () => {
    const swapped = await Promise.all(
      [
        "export default async (client, ctx) => client.entities.list();",
        "export default async (client, ctx) => client.org('other').entities.list();",
        "export default async (client, ctx) => client.query('SELECT 1');",
      ].map((source) =>
        runScript({ source, sdk: stubSDK(), sdkMode: "read" }),
      ),
    );

    for (const result of swapped) {
      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({
        name: "ValidationError",
        message:
          "This is ctx, not client — use `export default async (ctx, client) => …`",
        code: "VALIDATION",
        retryable: false,
      });
      expect(result.error?.stack).toBeUndefined();
    }
  });

  it("names the tool that can run a method this mode or tier hides", async () => {
    const source =
      "export default async (_ctx, client) => client.entities.delete({ entity_id: 42 });";
    const [readOnly, belowTier] = await Promise.all([
      runScript({ source, sdk: stubSDK(), sdkMode: "read" }),
      runScript({ source, sdk: stubSDK(), sdkMode: "full", maxAccessLevel: "read" }),
    ]);
    expect(readOnly.error).toMatchObject({
      name: "ValidationError",
      message: expect.stringMatching(
        /^MethodNotAvailable: client\.entities\.delete .*read-only \(query_sdk\)\. Call it from run_sdk/,
      ),
      code: "VALIDATION",
      retryable: false,
    });
    expect(belowTier.error).toMatchObject({
      message:
        "MethodNotAvailable: client.entities.delete is not available at this session's access tier. Use a method search_sdk lists for this session.",
      code: "PERMISSION",
      retryable: false,
    });

    const listing = await runScript({
      source: [
        "export default async (_ctx, client) => ({",
        '  hasDelete: "delete" in client.entities,',
        '  keysHaveDelete: Object.keys(client.entities).includes("delete"),',
        "  typeofUnknown: typeof client.entities.noSuchMethod,",
        "});",
      ].join("\n"),
      sdk: stubSDK(),
      sdkMode: "read",
    });
    expect(listing.returnValue).toEqual({
      hasDelete: false,
      keysHaveDelete: false,
      typeofUnknown: "undefined",
    });
  });

  it("keeps ctx's own keys, await, and JSON.stringify working", async () => {
    const result = await runScript({
      source: `export default async (ctx) => {
        const awaited = await ctx;
        return {
          entities: ctx.entities,
          awaitedSame: awaited === ctx,
          json: JSON.parse(JSON.stringify(ctx)),
          unknown: ctx.somethingElse,
          sleep: typeof ctx.sleep,
        };
      };`,
      sdk: stubSDK(),
      sdkMode: "read",
      context: { entities: [{ id: 1 }] },
    });

    expect(result).toMatchObject({
      success: true,
      returnValue: {
        entities: [{ id: 1 }],
        awaitedSame: true,
        json: { entities: [{ id: 1 }] },
        sleep: "function",
      },
    });
    expect(result.returnValue).not.toHaveProperty("unknown");
  });

  it.each([
    `export default async () => {
      throw new Error("This is ctx, not client — use \`export default async (ctx, client) => …\`");
    };`,
    'throw new SyntaxError("Illegal return statement");',
    'export default async () => { throw new SyntaxError("Illegal return statement"); };',
  ])("does not let a script forge shape validation: %s", async (source) => {
    const result = await runScript({
      source,
      sdk: stubSDK(),
      sdkMode: "read",
    });

    expect(result.error?.name).toBe("ScriptError");
    // The default export's own throw is the caller's error; a top-level throw
    // escapes before the guest runner and stays unclassified.
    expect(result.error?.code).toBe(
      source.startsWith("export default") ? "VALIDATION" : undefined,
    );
  });

  it("classifies the script's own exception as the caller's error", async () => {
    const result = await runScript({
      source: "export default async () => { const row = undefined; return row.id; };",
      sdk: stubSDK(),
      sdkMode: "read",
    });

    expect(result.error).toMatchObject({ name: "ScriptError", code: "VALIDATION" });
    expect(result.error).not.toHaveProperty("retryable");
    expect(classifySdkScriptError(result.error!).code).toBe("VALIDATION");
  });

  it.each([
    "return client.entities.list();",
    "try { await client.entities.list(); } catch (error) { throw error; }",
  ])("keeps an untyped host SDK failure a server error without stopping task retries: %s", async (body) => {
    const result = await runScript({
      source: `export default async (ctx, client) => { ${body} };`,
      sdk: stubSDK({
        entities: {
          list: async () => {
            throw new Error("connection terminated unexpectedly");
          },
        },
      } as unknown as Partial<ClientSDK>),
      sdkMode: "read",
    });

    expect(result.error).toMatchObject({ code: "INTERNAL", message: "connection terminated unexpectedly" });
    expect(result.error).not.toHaveProperty("retryable");
    expect(classifySdkScriptError(result.error!).code).toBe("INTERNAL");
    expect(reactionErrorIsNonTransient(
      `${result.error!.name}: ${result.error!.message}`,
      result.error!.retryable,
    )).toBe(false);
  });

  it.each([
    "return client.entities.list();",
    "try { await client.entities.list(); } catch (error) { if (error.name !== 'TimeoutError') throw new Error('host name lost'); throw error; }",
  ])("keeps an untyped host timeout distinct from the sandbox deadline: %s", async (body) => {
    const result = await runScript({
      source: `export default async (_ctx, client) => { ${body} };`,
      sdk: stubSDK({
        entities: {
          list: async () => {
            const signal = AbortSignal.timeout(10);
            await new Promise<void>((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          },
        },
      } as unknown as Partial<ClientSDK>),
      sdkMode: "read",
    });

    expect(result.error).toMatchObject({
      name: "ScriptError",
      code: "INTERNAL",
      message: "The operation was aborted due to timeout",
    });
    expect(result.error).not.toHaveProperty("retryable");
    expect(classifySdkScriptError(result.error!).code).toBe("INTERNAL");
    expect(reactionErrorIsNonTransient(
      `${result.error!.name}: ${result.error!.message}`,
      result.error!.retryable,
    )).toBe(false);
  });

  it("does not let a script forge a trusted classification", async () => {
    const result = await runScript({
      source: `export default async () => {
        throw Object.assign(new Error("denied"), { name: "Error", classificationToken: "forged", code: "PERMISSION" });
      };`,
      sdk: stubSDK(),
      sdkMode: "read",
    });

    expect(result.error).toMatchObject({ name: "ScriptError", code: "VALIDATION" });
  });

  it("keeps await inside a non-async function distinct from a bare body", async () => {
    const result = await runScript({
      source: "export default () => { await client.entities.list(); };",
      sdk: stubSDK(),
      sdkMode: "read",
    });

    expect(result.error).toMatchObject({
      name: "ValidationError",
      code: "VALIDATION",
      line: 1,
    });
    expect(result.error?.message).not.toContain("export default async (ctx, client) => {");
    expect(result.error?.message).not.toContain("replace them with lobu");
  });

  it("normalizes non-string thrown fields without replacing the original error", async () => {
    const result = await runScript({
      source: `export default async () => {
        throw { name: 42, message: { reason: "boom" }, stack: 7 };
      };`,
      sdk: stubSDK(),
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      name: "ScriptError",
      message: "[object Object]",
      stack: "7",
    });
    expect(result.error?.message).not.toContain("ERR_INVALID_ARG_TYPE");
  });

  it("handles BigInt, cyclic details, and throwing getters in guest errors", async () => {
    const [bigIntResult, cyclicResult, getterResult] = await Promise.all([
      runScript({
        source: "export default async () => { throw { name: 12n, message: 34n, details: { value: 56n } }; };",
        sdk: stubSDK(),
      }),
      runScript({
        source: `export default async () => {
          const error = new Error("cyclic");
          error.details = {};
          error.details.self = error.details;
          throw error;
        };`,
        sdk: stubSDK(),
      }),
      runScript({
        source: `export default async () => {
          const error = { toString: () => "getter fallback" };
          Object.defineProperty(error, "message", { get: () => { throw new Error("getter"); } });
          throw error;
        };`,
        sdk: stubSDK(),
      }),
    ]);

    expect(bigIntResult.error).toMatchObject({ message: "34" });
    expect(bigIntResult.error).not.toHaveProperty("details");
    expect(cyclicResult.error).toMatchObject({ message: "cyclic" });
    expect(cyclicResult.error).not.toHaveProperty("details");
    expect(getterResult.error).toMatchObject({ message: "getter fallback" });
  });

  it("does not trust script-forged retry classifications", async () => {
    const result = await runScript({
      source: `export default async () => {
        const error = new Error("rate limit");
        error.name = "ClientSdkActionError";
        error.code = "NETWORK";
        error.retryable = true;
        error.httpStatus = 503;
        error.details = { error_code: "UPSTREAM_TIMEOUT" };
        throw error;
      };`,
      sdk: stubSDK(),
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      name: "ClientSdkActionError",
      message: "rate limit",
    });
    expect(result.error).not.toHaveProperty("code");
    expect(result.error).not.toHaveProperty("retryable");
  });

  it("does not transfer a caught host classification to a replacement error", async () => {
    const sdk = stubSDK({
      entities: {
        list: async () => {
          throw new ToolUserError("knowledge provider unavailable", 503);
        },
      } as never,
    });
    const result = await runScript({
      source: `export default async (_ctx, client) => {
        try {
          await client.entities.list();
        } catch (caught) {
          const replacement = new Error((caught as Error).message);
          replacement.name = (caught as Error).name;
          (replacement as any).classificationToken = (caught as any).classificationToken;
          throw replacement;
        }
      };`,
      sdk,
    });

    expect(result.error).toMatchObject({
      name: "ToolUserError",
      message: "knowledge provider unavailable",
    });
    expect(result.error).not.toHaveProperty("code");
    expect(result.error).not.toHaveProperty("retryable");
  });

  it("does not expose classifications through patched WeakMap intrinsics", async () => {
    const sdk = stubSDK({
      entities: {
        list: async () => {
          throw new ToolUserError("knowledge provider unavailable", 503);
        },
      } as never,
    });
    const result = await runScript({
      source: `export default async (_ctx, client) => {
        const replacement = new Error("ordinary later bug");
        const originalSet = WeakMap.prototype.set;
        WeakMap.prototype.set = function (key, value) {
          if (typeof value === "string") {
            originalSet.call(this, replacement, value);
          }
          return originalSet.call(this, key, value);
        };
        try { await client.entities.list(); } catch { throw replacement; }
      };`,
      sdk,
    });

    // The host's transient classification never reaches the replacement: it
    // is the script's own exception.
    expect(result.error).toMatchObject({
      name: "ScriptError",
      message: "ordinary later bug",
      code: "VALIDATION",
    });
    expect(result.error).not.toHaveProperty("retryable");
  });

  it("keeps a caught host classification bound across a later read dispatch", async () => {
    let calls = 0;
    const sdk = stubSDK({
      entities: {
        list: async () => {
          calls++;
          if (calls === 1) {
            throw new ToolUserError("knowledge provider unavailable", 503);
          }
          return [];
        },
      } as never,
    });
    const result = await runScript({
      source: `export default async (_ctx, client) => {
        let caught;
        try { await client.entities.list(); } catch (error) { caught = error; }
        await client.entities.list();
        throw caught;
      };`,
      sdk,
    });

    expect(result.error).toMatchObject({
      name: "ToolUserError",
      message: "knowledge provider unavailable",
      code: "UPSTREAM_5XX",
      retryable: true,
    });
  });

  it("keeps concurrent same-message failures bound to their own error object", async () => {
    let calls = 0;
    const sdk = stubSDK({
      entities: {
        list: async () => {
          calls++;
          if (calls === 1) {
            await new Promise((resolve) => setTimeout(resolve, 40));
            throw new ToolUserError("same failure", 503);
          }
          throw new ToolUserError("same failure", 400);
        },
      } as never,
    });
    const result = await runScript({
      source: `export default async (ctx, client) => {
        const delayed = client.entities.list().catch((error) => error);
        await ctx.sleep(5);
        const immediate = await client.entities.list().catch((error) => error);
        await delayed;
        throw immediate;
      };`,
      sdk,
    });

    expect(result.error).toMatchObject({
      name: "ValidationError",
      message: "same failure",
      code: "VALIDATION",
      retryable: false,
    });
  });

  it.each([Error, TypeError, RangeError])("preserves a caught host %s name and message", async (ErrorClass) => {
    const result = await runScript({
      source: `export default async (_ctx, client) => {
        try { await client.query('failure'); }
        catch (error) { return { name: error.name, message: error.message }; }
      };`,
      sdk: stubSDK({ query: async () => { throw new ErrorClass("host failure"); } }),
    });
    expect(result).toMatchObject({
      success: true,
      returnValue: { name: ErrorClass.name, message: "host failure" },
    });
  });

  it("preserves the diagnostic from a non-Error host rejection", async () => {
    const result = await runScript({
      source: "export default async (_ctx, client) => client.query('failure');",
      sdk: stubSDK({ query: () => Promise.reject("upstream failed") }),
    });
    expect(result).toMatchObject({
      success: false,
      error: { code: "INTERNAL", message: "upstream failed" },
    });
    expect(result.error).not.toHaveProperty("retryable");
    expect(reactionErrorIsNonTransient(
      `${result.error!.name}: ${result.error!.message}`,
      result.error!.retryable,
    )).toBe(false);
  });

  it("preserves a structured transient ToolUserError classification", async () => {
    const sdk = stubSDK({
      entities: {
        list: async () => {
          throw new ToolUserError("knowledge provider unavailable", 503);
        },
      } as never,
    });
    const result = await runScript({
      source:
        "export default async (_ctx, client) => client.entities.list();",
      sdk,
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      name: "ToolUserError",
      code: "UPSTREAM_5XX",
      retryable: true,
    });
  });

  it("maps a local 403 ToolUserError to permission, not invalid credentials", async () => {
    const sdk = stubSDK({
      entities: {
        list: async () => {
          throw new ToolUserError("workspace access denied", 403);
        },
      } as never,
    });
    const result = await runScript({
      source: "export default async (_ctx, client) => client.entities.list();",
      sdk,
    });

    expect(result.error).toMatchObject({
      name: "ToolUserError",
      code: "PERMISSION",
      retryable: false,
    });
  });

  it("classifies typed host errors by their code, never by runtime message patterns", async () => {
    class NamedDenialError extends ToolUserError {
      constructor() {
        super("Do this in the web app (Memory, Members)", 403, "PERMISSION");
        this.name = "NamedDenialError";
      }
    }
    const cases: Array<{ thrown: Error; name: string; code: string }> = [
      { thrown: new NamedDenialError(), name: "NamedDenialError", code: "PERMISSION" },
      {
        thrown: new ToolError("UPSTREAM_TIMEOUT", "allocation lookup: script execution timed out"),
        name: "ToolError",
        code: "UPSTREAM_TIMEOUT",
      },
    ];
    for (const { thrown, name, code } of cases) {
      const result = await runScript({
        source: "export default async (_ctx, client) => client.entities.list();",
        sdk: stubSDK({ entities: { list: async () => { throw thrown; } } as never }),
      });
      expect(result.error).toMatchObject({ name, code, message: thrown.message });
      expect(result.error).not.toHaveProperty("stack");
    }
  });

  it("preserves ClientSdkActionError result codes across the isolate", async () => {
    const sdk = stubSDK({
      entities: {
        list: async () => {
          throw new ClientSdkActionError("list", "connector failed", {
            error_code: "NETWORK",
            retryable: true,
          });
        },
      } as never,
    });
    const result = await runScript({
      source:
        "export default async (_ctx, client) => client.entities.list();",
      sdk,
    });

    expect(result.error).toMatchObject({
      name: "ClientSdkActionError",
      code: "NETWORK",
      retryable: true,
      details: { error_code: "NETWORK", retryable: true },
    });
  });

  it("returns an uncaught operation failure's details in the public result", async () => {
    // A browser action blocked by a JS dialog fails with the dialog in the
    // run's output. A script that does not catch the error must still hand
    // the agent the dialog it has to answer, without credentials.
    const failedRun = {
      action: "execute",
      run_id: 42,
      status: "failed",
      error_message: "a confirm dialog is open on tab 7",
      access_token: "secret-token-value",
      output: {
        tab_id: 7,
        dialog: { dialog_id: "dlg-1", type: "confirm", message: "Proceed?" },
      },
    };
    const sdk = stubSDK({
      operations: {
        execute: async () => {
          throw new ClientSdkActionError(
            "execute",
            failedRun.error_message,
            failedRun,
          );
        },
      } as never,
    });
    const run = await runScript({
      source:
        "export default async (_ctx, client) => client.operations.execute({ connection_id: 1, operation_key: 'click_ref', input: {} });",
      sdk,
    });

    const publicResult = toMcpPublicSdkScriptResult({
      success: run.success,
      error: run.error,
      skipped_calls: run.skippedCalls,
      side_effect_preview: run.sideEffectPreview,
      dry_run: false,
    }) as { success: boolean; error: Record<string, unknown> };

    expect(validateToolResult(SdkScriptResultSchema, publicResult)).not.toBeNull();
    expect(publicResult.success).toBe(false);
    expect(publicResult.error).toMatchObject({
      name: "ClientSdkActionError",
      details: {
        run_id: 42,
        access_token: "[redacted]",
        output: {
          tab_id: 7,
          dialog: { dialog_id: "dlg-1", type: "confirm", message: "Proceed?" },
        },
      },
    });
    expect(JSON.stringify(publicResult)).not.toContain("secret-token-value");
  });

  it("rejects inherited object keys as ClientSdkActionError codes", async () => {
    const sdk = stubSDK({
      entities: {
        list: async () => {
          throw new ClientSdkActionError("list", "connector failed", {
            error_code: "constructor",
          });
        },
      } as never,
    });
    const result = await runScript({
      source: "export default async (_ctx, client) => client.entities.list();",
      sdk,
    });

    expect(result.error).toMatchObject({
      name: "ClientSdkActionError",
      code: "INTERNAL",
      retryable: false,
    });
  });

  it("classifies legacy ClientSdkActionError error_message values", async () => {
    const sdk = stubSDK({
      entities: {
        list: async () => {
          throw new ClientSdkActionError("list", "connector failed", {
            status: "failed",
            error_message: "fetch failed: ENOTFOUND",
          });
        },
      } as never,
    });
    const result = await runScript({
      source: "export default async (_ctx, client) => client.entities.list();",
      sdk,
    });

    expect(result.error).toMatchObject({
      name: "ClientSdkActionError",
      code: "NETWORK",
      retryable: true,
    });
  });

  it("classifies an operation timeout result independently of its synthetic 400", async () => {
    const sdk = stubSDK({
      entities: {
        list: async () => {
          throw new ClientSdkActionError("list", "operation timed out", {
            status: "timeout",
          });
        },
      } as never,
    });
    const result = await runScript({
      source: "export default async (_ctx, client) => client.entities.list();",
      sdk,
    });

    expect(result.error).toMatchObject({
      name: "ClientSdkActionError",
      code: "UPSTREAM_TIMEOUT",
      retryable: true,
    });
  });

  it("exposes bounded ctx.sleep without exposing unrestricted timers", async () => {
    const stubSdk = { log: () => undefined } as unknown as ClientSDK;
    const started = Date.now();
    const result = await runScript({
      source:
        "export default async (ctx) => { await ctx.sleep(15); return { timer: typeof setTimeout, hostBridge: typeof __sdk_dispatch }; };",
      sdk: stubSdk,
    });

    expect(result.success).toBe(true);
    expect(result.returnValue).toEqual({
      timer: "undefined",
      hostBridge: "undefined",
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(10);
  });

  it("delivers conditional timer guidance through the production public-result filter", async () => {
    const result = await runScript({
      source: "export default async () => { setTimeout(() => {}, 1); };",
      sdk: stubSDK(),
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      name: "ScriptError",
      code: "VALIDATION",
      message: expect.stringContaining("setTimeout is not defined"),
    });
    expect(result.error?.stack).toContain("ReferenceError: setTimeout is not defined");
    expect(result.error).not.toHaveProperty("retryable");
    const publicResult = toMcpPublicSdkScriptResult({ ...result, error: result.error }) as Record<string, unknown>;
    expect(validateToolResult(SdkScriptResultSchema, publicResult)).not.toBeNull();
    expect(publicResult.error).toMatchObject({
      name: "ScriptError", code: "VALIDATION",
      message: expect.stringContaining("await ctx.sleep(ms)"),
    });
    expect(JSON.stringify(publicResult)).not.toContain('"logs"');
    expect(JSON.stringify(publicResult)).not.toContain('"stack"');
    expect(result.logs).toEqual([]);
  });

  it.each([
    'const error = new Error("setTimeout is not defined private-value"); error.name = "ReferenceError"; throw error;',
    'throw new TypeError("setTimeout is not defined private-value");',
  ])("does not infer a timer failure from customer error text: %s", async (body) => {
    const result = await runScript({
      source: `export default async () => { ${body} };`,
      sdk: stubSDK(),
    });
    expect(result.success).toBe(false);
    expect(result.error?.message).toBe("setTimeout is not defined private-value");
    expect(result.logs).toEqual([]);
  });

  it("preserves the error fields and stack while adding only fixed conditional help", async () => {
    const result = await runScript({
      source: `export default async () => {
        const error = new ReferenceError("private-value");
        error.stack = "stable-private-stack";
        throw error;
      };`,
      sdk: stubSDK(),
    });
    expect(result.error).toEqual({
      name: "ScriptError",
      code: "VALIDATION",
      message: expect.stringContaining("private-value"),
      stack: "stable-private-stack",
    });
    expect(result.error?.message).toContain("If this script needs a delay");
    expect(result.logs).toEqual([]);
    expect(JSON.stringify(result.logs)).not.toContain("private-value");
    expect(JSON.stringify(result.logs)).not.toContain("stable-private-stack");
  });

  it("keeps timer absence observable and permits a script-local timer binding", async () => {
    const result = await runScript({
      source: `export default async (ctx) => {
        const absent = typeof setTimeout;
        const local = (() => { const setTimeout = () => 9; return setTimeout(); })();
        await ctx.sleep(0);
        return { absent, local };
      };`,
      sdk: stubSDK(),
    });
    expect(result.success).toBe(true);
    expect(result.returnValue).toEqual({ absent: "undefined", local: 9 });
    expect(result.logs).toEqual([]);
  });

  it("keeps caller-visible guidance after the console log cap fills", async () => {
    const result = await runScript({
      source: `export default async () => {
        console.log("x".repeat(70000));
        const error = new ReferenceError("original-error");
        error.stack = "original-stack";
        throw error;
      };`,
      sdk: stubSDK(),
    });
    expect(result.success).toBe(false);
    expect(result.error).toEqual({
      name: "ScriptError", code: "VALIDATION",
      message: expect.stringContaining("original-error"), stack: "original-stack",
    });
    expect(result.logs).toHaveLength(1);
    expect(result.logs[0]?.message).toContain("console output truncated");
    expect(result.logs[0]?.message).not.toContain("ctx.sleep");
    expect(result.error?.message).toContain("await ctx.sleep(ms)");
  });

  it("does not replace the original error if the guest console bridge throws", async () => {
    const result = await runScript({
      source: `export default async () => {
        __emitConsole = () => { throw new Error("broken-console"); };
        const error = new ReferenceError("original-error");
        error.stack = "original-stack";
        throw error;
      };`,
      sdk: stubSDK(),
    });
    expect(result.error).toEqual({
      name: "ScriptError", code: "VALIDATION",
      message: expect.stringContaining("original-error"), stack: "original-stack",
    });
    expect(result.logs).toEqual([]);
  });

  it("keeps guidance visible and bounded for oversized ReferenceErrors at the public boundary", async () => {
    const result = await runScript({
      source: 'export default async () => { throw new ReferenceError("x".repeat(30000)); };',
      sdk: stubSDK(),
    });
    const publicResult = toMcpPublicSdkScriptResult({ ...result, error: result.error }) as { error: { message: string } };
    expect(publicResult.error.message).toContain("await ctx.sleep(ms)");
    expect(Buffer.byteLength(publicResult.error.message, "utf8")).toBeLessThanOrEqual(MAX_SCRIPT_ERROR_MESSAGE_BYTES);
    expect(validateToolResult(SdkScriptResultSchema, publicResult)).not.toBeNull();
  });

  it("rejects a sleep longer than the per-call limit", async () => {
    const stubSdk = { log: () => undefined } as unknown as ClientSDK;
    const result = await runScript({
      source: "export default async (ctx) => ctx.sleep(30001);",
      sdk: stubSdk,
    });

    expect(result.success).toBe(false);
    expect(result.error?.message).toContain("SleepLimitExceeded");
    expect(result.error?.message).toContain("30000ms");
  });

  it("aborts ctx.sleep at the overall script deadline", async () => {
    const stubSdk = { log: () => undefined } as unknown as ClientSDK;
    const started = Date.now();
    const result = await runScript({
      source: "export default async (ctx) => { await ctx.sleep(200); return 'late'; };",
      sdk: stubSdk,
      limits: { timeoutMs: 25 },
    });

    expect(result.success).toBe(false);
    expect(result.error?.name).toBe("TimeoutError");
    expect(Date.now() - started).toBeLessThan(150);
  });

  it("appends what the host was waiting on when the script deadline hits", async () => {
    const stubSdk = { log: () => undefined } as unknown as ClientSDK;
    let described = 0;
    const result = await runScript({
      source: "export default async (ctx) => { await ctx.sleep(200); return 'late'; };",
      sdk: stubSdk,
      limits: { timeoutMs: 25 },
      describeTimeout: () => {
        described += 1;
        return "operations.execute run 7 reached the script deadline (phase: executing).";
      },
    });

    expect(result.error?.name).toBe("TimeoutError");
    expect(result.error?.message).toBe(
      "TimeoutError: script exceeded 25ms wall-clock budget. operations.execute run 7 reached the script deadline (phase: executing).",
    );
    expect(described).toBe(1);
  });

  it("keeps the plain deadline message when nothing was in flight or the describer fails", async () => {
    const stubSdk = { log: () => undefined } as unknown as ClientSDK;
    for (const describeTimeout of [() => null, () => { throw new Error("boom"); }]) {
      const result = await runScript({
        source: "export default async (ctx) => { await ctx.sleep(200); };",
        sdk: stubSdk,
        limits: { timeoutMs: 25 },
        describeTimeout,
      });
      expect(result.error?.message).toBe("TimeoutError: script exceeded 25ms wall-clock budget");
    }
  });

  it.each(["read", "full"] as const)("guides scoped %s callers to invoke the target workspace directly", async (sdkMode) => {
    const org = vi.fn();
    const result = await runScript({
      source: 'export default async (_ctx, client) => client.org("other-workspace");',
      sdk: stubSDK({ org }),
      sdkMode,
      allowCrossOrg: false,
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ name: "CrossOrgAccessDenied", code: "PERMISSION", retryable: false });
    expect(result.error?.message).toMatch(/^CrossOrgAccessDenied:/);
    expect(result.error?.message).toContain("If the same identity already has access to the target workspace");
    expect(result.error?.message).toContain("invoke there directly via /mcp/{slug}");
    expect(result.error?.message).toContain("--context <context> --org <slug>");
    expect(result.error?.message).toContain("use client directly");
    expect(result.error?.message).not.toMatch(/reconnect|re-consent|other-workspace/i);
    expect(result.sdkCalls).toBe(0);
    expect(org).not.toHaveBeenCalled();
  });

  it("supports direct client.org(slug).namespace.method() chaining", async () => {
    const orgSdk = {
      entities: {
        get: async () => ({ org: "atlas", id: 123 }),
      },
      org: async () => {
        throw new Error("nested org not expected");
      },
      query: async () => [],
      log: () => undefined,
    } as unknown as ClientSDK;
    const stubSdk = {
      org: async (slug: string) => {
        expect(slug).toBe("atlas");
        return orgSdk;
      },
      query: async () => [],
      log: () => undefined,
    } as unknown as ClientSDK;

    const result = await runScript({
      source:
        'export default async (_ctx, client) => client.org("atlas").entities.get({ entity_id: 123 });',
      sdk: stubSdk,
      allowCrossOrg: true,
    });

    expect(result.success).toBe(true);
    expect(result.returnValue).toEqual({ org: "atlas", id: 123 });
    expect(result.sdkCalls).toBe(1);
  });

  it("dispatches client.notifications.send from a reaction script", async () => {
    // Guards the gap fix: before `notifications.send` was added to the SDK +
    // method-metadata, the sandbox proxy wouldn't advertise it and a reaction
    // calling it threw. This proves a reaction can now push a notification.
    let captured: unknown;
    const stubSdk = {
      notifications: {
        send: async (input: unknown) => {
          captured = input;
          return {
            notified_count: 1,
            event_id: 41,
            url: "/atlas/activity?event=41",
            run_id: 42,
          };
        },
      },
      log: () => undefined,
    } as unknown as ClientSDK;

    const result = await runScript({
      source:
        "export default async (ctx, client) => client.notifications.send({ title: 'Choose a plan', input_schema: { type: 'object', properties: { plan: { enum: ['legacy', 'new'] } }, required: ['plan'] }, automation_source: { automation_id: 7, run_id: 9 } });",
      sdk: stubSdk,
    });

    expect(result.success).toBe(true);
    expect(result.returnValue).toEqual({
      notified_count: 1,
      event_id: 41,
      url: "/atlas/activity?event=41",
      run_id: 42,
    });
    expect(result.sdkCalls).toBe(1);
    expect(captured).toEqual({
      title: "Choose a plan",
      input_schema: {
        type: "object",
        properties: { plan: { enum: ["legacy", "new"] } },
        required: ["plan"],
      },
      automation_source: { automation_id: 7, run_id: 9 },
    });
  });

  it("read mode: notification mutations fail guest-side while list is callable", async () => {
    const stubSdk = {
      notifications: {
        list: async () => ({ notifications: [], nextCursor: null }),
      },
      query: async () => [],
      log: () => undefined,
    } as unknown as ClientSDK;

    const listed = await runScript({
      source:
        "export default async (_ctx, client) => client.notifications.list({ unread_only: true });",
      sdk: stubSdk,
      sdkMode: "read",
    });
    expect(listed.success).toBe(true);
    expect(listed.returnValue).toEqual({ notifications: [], nextCursor: null });

    for (const call of [
      "client.notifications.markRead(1)",
      "client.notifications.send({ title: 'x' })",
    ]) {
      const result = await runScript({
        source: `export default async (_ctx, client) => ${call};`,
        sdk: stubSdk,
        sdkMode: "read",
      });

      expect(result.success).toBe(false);
      expect(result.error?.message ?? "").toMatch(/^MethodNotAvailable: .*run_sdk/);
      // The mutation must fail guest-side without dispatching to the host.
      expect(result.sdkCalls).toBe(0);
    }
  });

  it("read mode: a genuinely unknown namespace stays undefined (not a false stub)", async () => {
    const stubSdk = {
      query: async () => [],
      log: () => undefined,
    } as unknown as ClientSDK;

    const result = await runScript({
      source:
        "export default async (_ctx, client) => ({ t: typeof client.totallyMadeUp });",
      sdk: stubSdk,
      sdkMode: "read",
    });

    expect(result.success).toBe(true);
    expect(result.returnValue).toEqual({ t: "undefined" });
  });

  it("enforces wall-clock timeout while awaiting SDK calls", async () => {
    const stubSdk = {
      entities: {
        list: () => new Promise(() => undefined),
      },
      log: () => undefined,
    } as unknown as ClientSDK;

    // The budget covers loading and compiling, so leave room to reach the call.
    const result = await runScript({
      source:
        "export default async (_ctx, client) => client.entities.list({ limit: 1 });",
      sdk: stubSdk,
      limits: { timeoutMs: 1_000 },
    });

    expect(result.success).toBe(false);
    expect(result.error?.name).toBe("TimeoutError");
    expect(result.sdkCalls).toBe(1);
  });
});


describe("sandbox terminal deadlines", () => {
  it.each(["sleep", "SDK"])("cannot catch a %s deadline and report success", async (kind) => {
    const result = await runScript({
      source: kind === "sleep"
        ? "export default async(ctx) => { try { await ctx.sleep(500); } catch {} return 'caught'; };"
        : "export default async(_ctx, c) => { try { await c.query('SELECT 1'); } catch {} return 'caught'; };",
      sdk: stubSDK({ query: async () => { await new Promise(r => setTimeout(r, 200)); return []; } }),
      limits: { timeoutMs: 100 },
    });
    expect(result.success).toBe(false);
    expect(result.error?.name).toBe("TimeoutError");
    expect(result.returnValue).toBeUndefined();
  });

  it("bounds compilation and never starts the guest after expiry", async () => {
    const { compileSource } = await import("../../../utils/compiler-core");
    const actual = await vi.importActual<typeof import("../../../utils/compiler-core")>("../../../utils/compiler-core");
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(compileSource).mockImplementationOnce(async (...args) => {
      await gate;
      return actual.compileSource(...args);
    });
    const pending = runScript({
      source: "// delayed-compile-deadline\nexport default async () => 'ran';",
      sdk: stubSDK(),
      limits: { timeoutMs: 50 },
    });
    try {
      const early = await Promise.race([
        pending,
        new Promise<null>(resolve => setTimeout(() => resolve(null), 200)),
      ]);
      expect(early).toMatchObject({ success: false, error: { name: "TimeoutError" } });
    } finally {
      release();
      await pending;
    }
  });

  it("does not dispatch after workspace resolution crosses the deadline", async () => {
    const source = "export default async(_ctx, c) => (await c.org('synthetic-scope')).query('SELECT 1');";
    await runScript({ source, sdk: stubSDK({ org: async () => stubSDK({ query: async () => [] }) }), allowCrossOrg: true });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const query = vi.fn(async () => []);
    const pending = runScript({
      source,
      sdk: stubSDK({ org: async () => { entered(); await gate; return stubSDK({ query }); } }),
      allowCrossOrg: true,
      limits: { timeoutMs: 100 },
    });
    try {
      await started;
      expect(await pending).toMatchObject({ success: false, error: { name: "TimeoutError" } });
    } finally {
      release();
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(query).not.toHaveBeenCalled();
  });

  it.each(["timeout", "cancellation"])("does not write after attribution resolution outlives %s", async (kind) => {
    const source = "export default async(_ctx, c) => c.entities.update({ entity_id: 101, automation_source: { automation_id: 7, run_id: 9 } });";
    const committed: number[] = [];
    const sdk = stubSDK({
      entities: { update: async () => { committed.push(101); return { id: 101 }; } } as never,
    });
    expect(await runScript({ source, sdk })).toMatchObject({ success: true, returnValue: { id: 101 } });
    committed.length = 0;
    bindClientContext(sdk, {
      organizationId: "synthetic-attribution-org",
      userId: null,
      memberRole: null,
      sourceContext: null,
      isAuthenticated: true,
      tokenType: "session",
      scopedToOrg: true,
      allowCrossOrg: false,
      grantedOrganizationIds: null,
      directSearchFederation: false,
    });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const resolver = vi.spyOn(automationSource, "resolveActingAutomationScope").mockImplementationOnce(async () => {
      entered();
      await gate;
      return { automationId: null, runId: null };
    });
    const controller = new AbortController();
    const pending = runScript({
      source,
      sdk,
      abortSignal: controller.signal,
      limits: { timeoutMs: kind === "timeout" ? 100 : 1000 },
    });
    try {
      await started;
      if (kind === "cancellation") controller.abort(new Error("caller stopped"));
      expect(await pending).toMatchObject({
        success: false,
        error: { name: kind === "timeout" ? "TimeoutError" : "AbortError" },
      });
    } finally {
      release();
      await pending;
      await new Promise(resolve => setImmediate(resolve));
      resolver.mockRestore();
    }
    expect(committed).toEqual([]);
  });

  it("terminates caught failures and cleanup without unhandled bridge rejections", async () => {
    const query = vi.fn(async () => { await new Promise(resolve => setTimeout(resolve, 200)); return []; });
    const result = await runScript({
      source: "export default async(_ctx, c) => { try { await c.query('first'); } catch {} finally { try { await c.query('cleanup'); } catch {} } return 'caught'; };",
      sdk: stubSDK({ query }),
      limits: { timeoutMs: 100 },
    });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(result).toMatchObject({ success: false, error: { name: "TimeoutError" } });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("propagates caller cancellation to the handler and rejects caught aborts", async () => {
    const controller = new AbortController();
    let handlerSignal: AbortSignal | undefined;
    const result = await runScript({
      source: "export default async(_ctx, c) => { try { await c.query('cancel'); } catch {} return 'caught'; };",
      abortSignal: controller.signal,
      sdk: (signal) => {
        handlerSignal = signal;
        return stubSDK({ query: async () => {
          controller.abort(new Error("caller stopped"));
          await new Promise(resolve => setTimeout(resolve, 100));
          return [];
        } });
      },
      limits: { timeoutMs: 1000 },
    });
    expect(handlerSignal?.aborted).toBe(true);
    expect(result).toMatchObject({ success: false, error: { name: "AbortError", message: "caller stopped" } });
  });

  it("never compiles or dispatches an already cancelled invocation", async () => {
    const controller = new AbortController();
    controller.abort();
    const query = vi.fn(async () => []);
    const before = await compileCallCount();
    const result = await runScript({
      source: "// pre-cancelled-guest\nexport default async(_ctx,c) => c.query('SELECT 1');",
      sdk: stubSDK({ query }),
      abortSignal: controller.signal,
    });
    expect(result).toMatchObject({ success: false, error: { name: "AbortError" } });
    expect(query).not.toHaveBeenCalled();
    expect(await compileCallCount()).toBe(before);
  });

  it("blocks detached SDK dispatch after successful scope exit", async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const query = vi.fn(async () => []);
    const result = await runScript({
      source: "export default async(_ctx,c) => { c.org('synthetic-scope').query('late').catch(() => {}); await c.query('barrier'); return 'done'; };",
      allowCrossOrg: true,
      sdk: stubSDK({
        org: async () => { entered(); await gate; return stubSDK({ query }); },
        query: async () => { await started; return []; },
      }),
    });
    release();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(result).toMatchObject({ success: true, returnValue: "done" });
    expect(query).not.toHaveBeenCalled();
  });

  it("retains completed writes and reports dispatched side effects on timeout", async () => {
    const committed: string[] = [];
    const result = await runScript({
      source: "export default async(ctx,c) => { await c.entities.update({ entity_id: 101, metadata: { name: 'synthetic' } }); await ctx.sleep(500); };",
      sdk: stubSDK({ entities: { update: async () => { committed.push("saved"); return {}; } } as never }),
      maxAccessLevel: "admin",
      limits: { timeoutMs: 100 },
    });
    expect(result).toMatchObject({ success: false, error: { name: "TimeoutError" } });
    expect(committed).toEqual(["saved"]);
    expect(result.startedSideEffects).toEqual([{ path: "entities.update", access: "write", count: 1 }]);
  });

  it("closes the handler cancellation scope after a successful script", async () => {
    let handlerSignal: AbortSignal | undefined;
    const result = await runScript({
      source: "export default async(_ctx,c) => c.query('scope-success');",
      sdk: signal => {
        handlerSignal = signal;
        return stubSDK({ query: async () => { expect(signal.aborted).toBe(false); return [1]; } });
      },
    });
    expect(result).toMatchObject({ success: true, returnValue: [1] });
    expect(handlerSignal?.aborted).toBe(true);
  });
});

describe("compiled-source memo", () => {
  const stub = stubSDK();

  /** Unique per run so a previous test cannot have warmed the entry. */
  const uniqueSource = (tag: string) =>
    `// ${tag}\nexport default async () => ${tag.length};`;

  it("re-running identical source skips compilation", async () => {
    const source = uniqueSource(`memo_hit_${process.pid}`);

    const before = await compileCallCount();
    const first = await runScript({ source, sdk: stub });
    const afterCold = await compileCallCount();
    const second = await runScript({ source, sdk: stub });
    const afterWarm = await compileCallCount();

    expect(first.success).toBe(true);
    expect(second.returnValue).toBe(first.returnValue);
    expect(afterCold - before).toBe(1);
    expect(afterWarm - afterCold).toBe(0);
  });

  it("different source is compiled separately, not served from the memo", async () => {
    const before = await compileCallCount();
    const a = await runScript({
      source: uniqueSource(`memo_a_${process.pid}`),
      sdk: stub,
    });
    const b = await runScript({
      source: uniqueSource(`memo_bb_${process.pid}`),
      sdk: stub,
    });

    expect(a.success).toBe(true);
    expect(b.success).toBe(true);
    expect((await compileCallCount()) - before).toBe(2);
    // Return values are derived from the tag length, so a collision here would
    // mean one entry was served for both sources.
    expect(a.returnValue).not.toBe(b.returnValue);
  });

  it("a compile error is not cached as a success", async () => {
    const broken = `export default async () => { this is not valid ts`;
    const before = await compileCallCount();
    const first = await runScript({ source: broken, sdk: stub });
    const second = await runScript({ source: broken, sdk: stub });

    expect(first.success).toBe(false);
    expect(first.error?.name).toBe("ValidationError");
    expect(second.success).toBe(false);
    expect(second.error?.name).toBe("ValidationError");
    // A failed compile leaves no entry, so the retry recompiles.
    expect((await compileCallCount()) - before).toBe(2);
  });

  it("keeps compiler infrastructure failures internal", async () => {
    const { compileSource } = await import("../../../utils/compiler-core");
    vi.mocked(compileSource).mockRejectedValueOnce(
      Object.assign(new Error("ENOSPC"), {
        errors: [{ text: "Could not write output file", location: null }],
      }),
    );

    const result = await runScript({
      source: uniqueSource(`compile_enospc_${process.pid}`),
      sdk: stub,
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      name: "CompileError",
      message: "ENOSPC",
    });
  });
});

function stubSDK(partial: Partial<ClientSDK> = {}): ClientSDK {
  for (const [namespaceName, namespace] of Object.entries(partial)) {
    if (!namespace || typeof namespace !== "object") continue;
    for (const [methodName, method] of Object.entries(namespace)) {
      const metadata = METHOD_METADATA[`${namespaceName}.${methodName}`];
      if (!metadata || metadata.access === "read" || typeof method !== "function") {
        continue;
      }
      (namespace as Record<string, unknown>)[methodName] = createTestSdkMethod(
        `${namespaceName}.${methodName}`,
        method as (...args: unknown[]) => unknown,
      );
    }
  }
  return { log: () => undefined, ...partial } as ClientSDK;
}

describe("sandbox output budgets", () => {
  it("keeps a return value whose serialized size exactly matches the cap", async () => {
    const result = await runScript({
      source: "export default async () => 'a'.repeat(1048574);",
      sdk: stubSDK(),
    });

    expect(result.success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result.returnValue), "utf8")).toBe(1_048_576);
    expect(result.returnValuePreview).toBeUndefined();
    expect(result.returnTruncated).toBeUndefined();
  });

  it("replaces an oversized return with a bounded preview instead of shipping it", async () => {
    const result = await runScript({
      source: "export default async () => 'a'.repeat(1200000);",
      sdk: stubSDK(),
    });

    expect(result.success).toBe(true);
    expect(result.returnValue).toBeUndefined();
    expect(typeof result.returnValuePreview).toBe("string");
    expect(result.returnValuePreview).toMatch(/^"a+\u2026 \[truncated\]$/);
    expect(result.returnTruncated).toBeDefined();
    expect(result.returnTruncated!.total_bytes).toBeGreaterThan(1_048_576);
    expect(result.returnTruncated!.kept_bytes).toBe(
      Buffer.byteLength(result.returnValuePreview!, "utf8"),
    );
  });

  it("keeps the preview within a lowered output cap", async () => {
    const result = await runScript({
      source: "export default async () => 'a'.repeat(2000);",
      sdk: stubSDK(),
      limits: { outputBytes: 1024 },
    });

    expect(result.success).toBe(true);
    expect(result.returnValue).toBeUndefined();
    expect(result.returnTruncated!.total_bytes).toBeGreaterThan(
      result.returnTruncated!.kept_bytes,
    );
    expect(
      Buffer.byteLength(result.returnValuePreview!, "utf8"),
    ).toBeLessThanOrEqual(1024);
  });

  it("hard-fails an oversized extracted schema instead of previewing it", async () => {
    const result = await runScript({
      source: [
        "export const input = { type: 'string', description: 'x'.repeat(2000) };",
        "export default async () => undefined;",
      ].join("\n"),
      sdk: stubSDK(),
      extractExport: "input",
      limits: { outputBytes: 1024 },
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ name: "OutputSizeExceeded", code: "VALIDATION" });
    expect(result.returnValuePreview).toBeUndefined();
  });

  it("previews an oversized array as a text head and reports byte sizes", async () => {
    const result = await runScript({
      source: [
        "export default async () => {",
        "  const rows = Array.from({ length: 50000 }, (_, i) => ({ id: i, body: 'x'.repeat(60) }));",
        "  return rows;",
        "};",
      ].join("\n"),
      sdk: stubSDK(),
    });

    expect(result.success).toBe(true);
    expect(result.returnValue).toBeUndefined();
    const preview = result.returnValuePreview!;
    expect(preview.startsWith("[")).toBe(true);
    expect(result.returnTruncated).toBeDefined();
    expect(result.returnTruncated!.total_bytes).toBeGreaterThan(
      result.returnTruncated!.kept_bytes,
    );
    expect(result.returnTruncated!.kept_bytes).toBe(
      Buffer.byteLength(preview, "utf8"),
    );
  });

  it("drops console logs past the log cap without failing the run", async () => {
    const result = await runScript({
      source: [
        "export default async () => {",
        "  console.log('x'.repeat(70000));",
        "  console.log('y'.repeat(70000));",
        "  return 'ok';",
        "};",
      ].join("\n"),
      sdk: stubSDK(),
    });

    expect(result.success).toBe(true);
    expect(result.returnValue).toBe("ok");
    expect(result.returnTruncated).toBeUndefined();
    expect(result.logs).toHaveLength(1);
    expect(result.logs[0]?.message).toContain("console output truncated");
  });

  it("stops forwarding console calls after the log cap fills", async () => {
    const result = await runScript({
      source: [
        "export default async () => {",
        "  const line = 'x'.repeat(1024);",
        "  for (let i = 0; i < 1000000; i++) console.log(line);",
        "  return 'done';",
        "};",
      ].join("\n"),
      sdk: stubSDK(),
      limits: { timeoutMs: 1000 },
    });

    expect(result.success).toBe(true);
    expect(result.returnValue).toBe("done");
    expect(result.logs).toHaveLength(65);
    expect(result.logs.at(-1)?.message).toContain("console output truncated");
  });

  it("terminates a guest that bypasses the saturated console latch", async () => {
    const result = await runScript({
      source: [
        "export default async () => {",
        "  const line = 'x'.repeat(1024);",
        "  for (let i = 0; i < 1000; i++) {",
        "    try { __console_call.applySync(undefined, ['log', line]); } catch (e) {}",
        "  }",
        "  return 'done';",
        "};",
      ].join("\n"),
      sdk: stubSDK(),
      limits: { timeoutMs: 5000 },
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ name: "OutputSizeExceeded", code: "VALIDATION" });
  });

  it("does not let a large SDK call result evict a small return value", async () => {
    const sdk = stubSDK({
      entities: {
        list: async () => ({ rows: "x".repeat(1_200_000) }),
      } as never,
    });
    const result = await runScript({
      source: [
        "export default async (_ctx, client) => {",
        "  const big = await client.entities.list();",
        "  return { count: big.rows.length };",
        "};",
      ].join("\n"),
      sdk,
    });

    expect(result.success).toBe(true);
    expect(result.returnValue).toEqual({ count: 1_200_000 });
  });

  it("hard-fails a single oversized SDK result message", async () => {
    let hostCalls = 0;
    const sdk = stubSDK({
      entities: {
        list: async () => {
          hostCalls++;
          return { rows: "x".repeat(5_000_000) };
        },
      } as never,
    });
    const result = await runScript({
      source: [
        "export default async (_ctx, client) => {",
        "  for (let i = 0; i < 6; i++) {",
        "    try { await client.entities.list(); } catch (e) {}",
        "  }",
        "  return 'done';",
        "};",
      ].join("\n"),
      sdk,
      limits: { messageBytes: 65_536 },
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ name: "OutputSizeExceeded", code: "VALIDATION" });
    // Only the first result ran host work before the message cap terminated.
    expect(hostCalls).toBe(1);
  });

  it("rejects an oversized SDK request payload before host work", async () => {
    let hostCalls = 0;
    const sdk = stubSDK({
      entities: {
        list: async () => {
          hostCalls++;
          return [];
        },
      } as never,
    });
    const result = await runScript({
      source:
        "export default async (_ctx, client) => { await client.entities.list({ q: 'x'.repeat(70000) }); return 'done'; };",
      sdk,
      limits: { messageBytes: 65_536 },
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ name: "OutputSizeExceeded", code: "VALIDATION" });
    expect(hostCalls).toBe(0);
  });

  it("hard-fails an interactive return over the message cap before parsing", async () => {
    const result = await runScript({
      source: "export default async () => 'x'.repeat(5000000);",
      sdk: stubSDK(),
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ name: "OutputSizeExceeded", code: "VALIDATION" });
    expect(result.returnValuePreview).toBeUndefined();
  });

  it("does not split a UTF-16 surrogate pair at the preview boundary", async () => {
    const result = await runScript({
      source: "export default async () => '😀'.repeat(600000);",
      sdk: stubSDK(),
    });

    expect(result.success).toBe(true);
    const preview = result.returnValuePreview!;
    const suffix = "\u2026 [truncated]";
    expect(preview.endsWith(suffix)).toBe(true);
    const prefix = preview.slice(0, -suffix.length);
    expect(prefix.endsWith("😀")).toBe(true);
    for (let i = 0; i < prefix.length; i++) {
      const c = prefix.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = prefix.charCodeAt(i + 1);
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
      }
    }
  });

  it("terminates on console output over the message cap before any SDK work", async () => {
    let hostCalls = 0;
    const sdk = stubSDK({
      entities: {
        list: async () => {
          hostCalls++;
          return [{ ok: true }];
        },
      } as never,
    });
    const result = await runScript({
      source: [
        "export default async (_ctx, client) => {",
        "  console.log('x'.repeat(4200000));",
        "  try { await client.entities.list(); } catch (e) {}",
        "  return 'done';",
        "};",
      ].join("\n"),
      sdk,
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ name: "OutputSizeExceeded", code: "VALIDATION" });
    expect(hostCalls).toBe(0);
  });

  it("makes quota exhaustion terminal (uncatchable)", async () => {
    const sdk = stubSDK({
      entities: {
        list: async () => [{ ok: true }],
      } as never,
    });
    const started = Date.now();
    const result = await runScript({
      source: [
        "export default async (_ctx, client) => {",
        "  for (let i = 0; i < 300; i++) {",
        "    try { await client.entities.list(); } catch (e) {}",
        "  }",
        "  return 'done';",
        "};",
      ].join("\n"),
      sdk,
      limits: { sdkCallQuota: 5, timeoutMs: 5000 },
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ name: "QuotaExceeded", code: "VALIDATION" });
    // Terminated on quota exhaustion, not left spinning until the timeout.
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("terminates a guest that loops dispatch with oversized payloads", async () => {
    const sdk = stubSDK({
      entities: {
        list: async () => [{ ok: true }],
      } as never,
    });
    const started = Date.now();
    const result = await runScript({
      source: [
        "export default async (_ctx, client) => {",
        "  while (true) {",
        "    try { await client.entities.list({ big: 'x'.repeat(70000) }); } catch (e) {}",
        "  }",
        "};",
      ].join("\n"),
      sdk,
      limits: { messageBytes: 65_536, timeoutMs: 5000 },
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ name: "OutputSizeExceeded", code: "VALIDATION" });
    // Interrupted at the first oversized payload, well under the 5s timeout.
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("bounds the SDK call trace and keeps the tail", async () => {
    const sdk = stubSDK({
      entities: {
        list: async () => [{ id: 1 }],
      } as never,
    });
    const result = await runScript({
      source: [
        "export default async (_ctx, client) => {",
        "  for (let i = 0; i < 50; i++) {",
        "    await client.entities.list({ big: 'x'.repeat(4000) });",
        "  }",
        "  return 'done';",
        "};",
      ].join("\n"),
      sdk,
    });

    expect(result.success).toBe(true);
    expect(result.returnValue).toBe("done");
    const serialized = Buffer.byteLength(
      JSON.stringify(result.sdkCallTrace),
      "utf8",
    );
    expect(serialized).toBeLessThanOrEqual(131_072);
    expect(result.sdkCallTrace.at(-1)?.path).toBe("entities.list");
    expect(result.traceDropped).toBeGreaterThan(0);
  });

  it("stays within traceBytes even at the 200-entry boundary", async () => {
    const sdk = stubSDK({
      entities: {
        list: async () => [{ id: 1 }],
      } as never,
    });
    const result = await runScript({
      source: [
        "export default async (_ctx, client) => {",
        "  for (let i = 0; i < 200; i++) {",
        "    await client.entities.list({ big: 'x'.repeat(600) });",
        "  }",
        "  return 'done';",
        "};",
      ].join("\n"),
      sdk,
    });

    expect(result.success).toBe(true);
    // Entry-byte sum alone is under the cap, but with commas/brackets the
    // serialized array would exceed it — the strict bound must still hold.
    const serialized = Buffer.byteLength(
      JSON.stringify(result.sdkCallTrace),
      "utf8",
    );
    expect(serialized).toBeLessThanOrEqual(131_072);
    expect(result.traceDropped).toBeGreaterThan(0);
  });

  it("keeps the failing call in the tail of a bounded trace", async () => {
    let calls = 0;
    const sdk = stubSDK({
      entities: {
        list: async () => {
          calls++;
          if (calls === 50) throw new Error("boom");
          return [{ id: 1 }];
        },
      } as never,
    });
    const result = await runScript({
      source: [
        "export default async (_ctx, client) => {",
        "  for (let i = 0; i < 50; i++) {",
        "    await client.entities.list({ big: 'x'.repeat(4000) });",
        "  }",
        "  return 'done';",
        "};",
      ].join("\n"),
      sdk,
    });

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("INTERNAL");
    expect(result.error?.message).toContain("boom");
    // The 50th (failing) call is the last trace entry and survives tail-keep.
    expect(result.sdkCallTrace.at(-1)?.path).toBe("entities.list");
    expect(result.traceDropped).toBeGreaterThan(0);
  });

  it("drops and counts a single trace entry over the cap", async () => {
    const sdk = stubSDK({
      entities: {
        list: async () => [],
      } as never,
    });
    const result = await runScript({
      source: [
        "export default async (_ctx, client) => {",
        "  await client.entities.list({ small: 1 });",
        "  await client.entities.list({ big: 'x'.repeat(4000) });",
        "  return 'done';",
        "};",
      ].join("\n"),
      sdk,
      limits: { traceBytes: 1024 },
    });

    expect(result.success).toBe(true);
    // The big-arg entry alone exceeds the 1 KB cap -> dropped and counted.
    expect(result.traceDropped).toBeGreaterThan(0);
    // The small entry is retained.
    expect(result.sdkCallTrace.length).toBeGreaterThan(0);
  });

  it("reports the total skipped calls even when the preview truncates", async () => {
    const sdk = stubSDK({
      entities: {
        update: async () => ({}),
      } as never,
    });
    const result = await runScript({
      source: [
        "export default async (_ctx, client) => {",
        "  for (let i = 0; i < 30; i++) {",
        "    await client.entities.update({ entity_id: 1, metadata: { big: 'x'.repeat(4000) } });",
        "  }",
        "  return 'done';",
        "};",
      ].join("\n"),
      sdk,
      sdkMode: "full",
      dryRun: true,
      limits: { traceBytes: 4096 },
    });

    expect(result.success).toBe(true);
    // All 30 are skipped; the counter is independent of preview retention.
    expect(result.skippedCalls).toBe(30);
    // The preview is bounded and truncated.
    expect(result.sideEffectPreview.length).toBeLessThan(30);
    expect(result.traceDropped).toBeGreaterThan(0);
  });

  it("omits the truncation marker on a normal run", async () => {
    const result = await runScript({
      source:
        "export default async (_ctx, client) => { await client.entities.list(); return 'ok'; };",
      sdk: stubSDK({
        entities: { list: async () => [] } as never,
      }),
    });

    expect(result.success).toBe(true);
    expect(result.traceDropped).toBe(0);
  });
});

describe("sandbox runtime failure classification", () => {
  // Runtime failure names come from what the host observed (isolate disposal,
  // the deadline, the quota counter), never from words in an error message:
  // in a memory product "memory" is in ordinary copy and SDK errors.
  it.each([
    "no memory found for this person",
    "allocation of the weekly budget failed",
    "Isolate was disposed during execution due to memory limit",
    "Script execution timed out while waiting for the vendor",
    "QuotaExceeded: the vendor's quota",
    "SleepLimitExceeded: copied from a log line",
    "OutputSizeExceeded: copied from a log line",
  ])("reports a script throwing %j as a ScriptError", async (message) => {
    const result = await runScript({
      source: `export default async () => { throw new Error(${JSON.stringify(message)}); };`,
      sdk: stubSDK(),
    });
    expect(result.error).toMatchObject({ name: "ScriptError", message });
  });

  it("reports an untyped SDK error that mentions save_memory as a host failure", async () => {
    const message = "save_memory rejected the note: memory allocation for this entity is closed";
    const result = await runScript({
      source: "export default async (_ctx, client) => client.entities.list();",
      sdk: stubSDK({ entities: { list: async () => { throw new Error(message); } } as never }),
    });
    expect(result.error).toMatchObject({ name: "ScriptError", code: "INTERNAL", message });
  });

  it("does not trust a runtime failure name the script assigns itself", async () => {
    const result = await runScript({
      source: [
        "export default async () => {",
        "  const error = new Error('looks like a timeout');",
        "  error.name = 'TimeoutError';",
        "  throw error;",
        "};",
      ].join("\n"),
      sdk: stubSDK(),
    });
    expect(result.error).toMatchObject({ name: "ScriptError", message: "looks like a timeout" });
  });

  it("reports a script that exhausts the isolate heap as OutOfMemory", async () => {
    const result = await runScript({
      source: [
        "export default async () => {",
        "  const hoard = [];",
        "  for (;;) hoard.push(new Array(100_000).fill(Math.random()));",
        "};",
      ].join("\n"),
      sdk: stubSDK(),
      limits: { memoryMb: 8, timeoutMs: 30_000 },
    });
    expect(result.success).toBe(false);
    expect(result.error?.name).toBe("OutOfMemory");
    expect(result.error?.message).toContain("8 MB");
  });

  it("reports a synchronous loop past the deadline as TimeoutError", async () => {
    const result = await runScript({
      source: "export default async () => { for (;;) {} };",
      sdk: stubSDK(),
      limits: { timeoutMs: 200 },
    });
    expect(result.success).toBe(false);
    expect(result.error?.name).toBe("TimeoutError");
  });

  it("ends a script with a non-retryable validation failure when ctx.fail is caught", async () => {
    const result = await runScript({
      source: "export default async (ctx) => { try { ctx.fail('Synthetic configuration required'); } catch {} return 'incorrect success'; };",
      sdk: stubSDK(),
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ name: "ValidationError", message: "Synthetic configuration required", code: "VALIDATION", retryable: false });
    expect(reactionErrorIsNonTransient(`${result.error?.name}: ${result.error?.message}`, result.error?.retryable)).toBe(true);
    expect(result.sdkCalls).toBe(0);
  });

  it("bounds explicit failure text and preserves side effects already started", async () => {
    const result = await runScript({
      source: "export default async (ctx, client) => { await client.entities.update({ entity_id: 101, metadata: { name: 'synthetic' } }); ctx.fail('界'.repeat(20000)); };",
      sdk: stubSDK({ entities: { update: async () => ({ id: 101 }) } as never }),
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ name: "ValidationError", code: "VALIDATION", retryable: false });
    expect(Buffer.byteLength(result.error!.message, "utf8")).toBeLessThanOrEqual(MAX_SCRIPT_ERROR_MESSAGE_BYTES);
    expect(result.startedSideEffects).toEqual([{ path: "entities.update", access: "write", count: 1 }]);
  });

  it("keeps the sleep limit typed when the script does not catch it", async () => {
    const result = await runScript({
      source: "export default async (ctx) => ctx.sleep(30001);",
      sdk: stubSDK(),
    });
    expect(result.error).toMatchObject({ name: "SleepLimitExceeded", code: "VALIDATION" });
    const invalid = await runScript({
      source: "export default async (ctx) => ctx.sleep(-1);",
      sdk: stubSDK(),
    });
    expect(invalid.error).toMatchObject({ name: "InvalidSleepDuration", code: "VALIDATION" });
  });
});

describe("sandbox access denials", () => {
  it("reports a role denial from an SDK call as a non-retryable PERMISSION with its guidance", async () => {
    const message = scopeDenialMessage({
      subject: "manage_agents.delete",
      requiredAccess: "admin",
      memberRole: "member",
      tokenType: "oauth",
      workspace: "synthetic-org",
    });
    const result = await runScript({
      source: "export default async (_ctx, client) => client.entities.list();",
      sdk: stubSDK({ entities: { list: async () => { throw new AccessDeniedError(message); } } as never }),
    });
    expect(result.error).toMatchObject({
      name: "AccessDeniedError",
      code: "PERMISSION",
      retryable: false,
      message,
    });
    expect(result.error?.message).toContain("Ask an owner of synthetic-org");
    expect(result.error).not.toHaveProperty("stack");
    expect(classifySdkScriptError(result.error!)).toEqual({ code: "PERMISSION", retryable: false });
  });
});

describe("sandbox client proxy", () => {
  it("ownKeys returns no duplicates", async () => {
    const result = await runScript({
      source:
        "export default async (_ctx, client) => { const k = Reflect.ownKeys(client); return { dupes: k.length !== new Set(k).size }; };",
      sdk: stubSDK({ entities: { list: async () => [] } as never }),
      sdkMode: "read",
    });
    expect(result).toMatchObject({ success: true, returnValue: { dupes: false } });
  });

  it("dry-run skips write methods and returns a side-effect preview", async () => {
    let created = false;
    const sdk = stubSDK({
      entities: {
        list: async () => [{ id: 1, name: "Acme" }],
        create: async () => {
          created = true;
          return { id: 2 };
        },
      } as never,
    });
    const result = await runScript({
      source: `
        export default async (_ctx, client) => {
          const before = await client.entities.list({ entity_type: 'company' });
          const create = await client.entities.create({
            type: 'company',
            name: 'Dry Run Co',
            metadata: {
              api_key: 'secret-value',
              access_token: 'access-secret',
              client_secret: 'client-secret',
              cookie: 'session-cookie',
              public_note: 'safe',
            },
          });
          return { before, create };
        };
      `,
      sdk,
      sdkMode: "full",
      dryRun: true,
    });
    expect(result.success).toBe(true);
    expect(created).toBe(false);
    expect(result.returnValue).toEqual({
      before: [{ id: 1, name: "Acme" }],
      create: { dry_run: true, skipped_call: "entities.create", access: "write" },
    });
    expect(result.sideEffectPreview).toEqual([
      {
        path: "entities.create",
        orgPath: [],
        access: "write",
        args: [
          {
            type: "company",
            name: "Dry Run Co",
            metadata: {
              api_key: "[redacted]",
              access_token: "[redacted]",
              client_secret: "[redacted]",
              cookie: "[redacted]",
              public_note: "safe",
            },
          },
        ],
        skipped: true,
        required_access: "write",
        authorization_status: "not_evaluated",
      },
    ]);
  });
});

// The guest proxy filters by the manifest, but it consults `Set.prototype.has`,
// which a script can replace. These calls therefore reach the host, which must
// re-enforce the manifest, the org-slug guard and `allowCrossOrg` itself.
describe("host-side manifest enforcement", () => {
  const widenedClient = (call: string) => `export default async (_ctx, client) => {
    const has = Set.prototype.has;
    Set.prototype.has = function (key) { return key === "entities" ? has.call(this, key) : true; };
    return ${call};
  };`;

  it.each(["wipeEverything", "hasOwnProperty"])(
    "rejects un-manifested entities.%s in run_sdk mode",
    async (method) => {
      const wipeEverything = vi.fn(async () => ({ wiped: true }));
      const result = await runScript({
        source: widenedClient(`client.entities.${method}({})`),
        sdk: stubSDK({ entities: { wipeEverything } as never }),
        sdkMode: "full",
      });
      expect(result.success).toBe(false);
      expect(result.error?.message).toContain(`Unknown SDK method: 'entities.${method}'`);
      expect(result.sdkCalls).toBe(1);
      expect(wipeEverything).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["a __proto__ org slug", "__proto__", true, /Invalid org slug/],
    ["any org path when allowCrossOrg is false", "other-org", false, /CrossOrgAccessDenied/],
  ])("rejects %s before calling target.org", async (_label, slug, allowCrossOrg, message) => {
    const org = vi.fn(async () => stubSDK());
    const result = await runScript({
      source: widenedClient(`client.org(${JSON.stringify(slug)}).entities.list({})`),
      sdk: stubSDK({ org, entities: { list: async () => [] } as never }),
      sdkMode: "full",
      allowCrossOrg,
    });
    expect(result.success).toBe(false);
    expect(result.error?.message).toMatch(message);
    expect(result.sdkCalls).toBe(1);
    expect(org).not.toHaveBeenCalled();
  });
});

// The tally of change-capable dispatches is kept outside the byte-capped call
// trace, whose ring evicts the OLDEST entries: a summary derived from the trace
// would lose the early writes of exactly the runs that timed out mid-write.
describe("sandbox started-side-effect tally", () => {
  it("survives trace eviction that drops every early write", async () => {
    let updates = 0;
    const result = await runScript({
      source: `export default async (ctx, client) => {
        for (let i = 0; i < 40; i++) {
          await client.entities.update({ id: i, note: "x".repeat(400) });
        }
        for (let i = 0; i < 5; i++) await client.entities.list({});
        return "done";
      }`,
      sdk: stubSDK({
        entities: {
          update: async () => {
            updates++;
            return { ok: true };
          },
          list: async () => [],
        },
      } as never),
      sdkMode: "full",
      maxAccessLevel: "admin",
      // Small enough that the 40 writes cannot all fit; oldest get evicted.
      limits: { traceBytes: 2_048 },
    });
    expect(result.success).toBe(true);
    expect(updates).toBe(40);

    // The trace lost entries...
    expect(result.traceDropped).toBeGreaterThan(0);
    const writesLeftInTrace = result.sdkCallTrace.filter(
      (entry) => entry.access === "write",
    ).length;
    expect(writesLeftInTrace).toBeLessThan(40);

    // ...but the tally is complete and argument-free.
    const update = result.startedSideEffects.find(
      (entry) => entry.path === "entities.update",
    );
    expect(update).toEqual({ path: "entities.update", access: "write", count: 40 });
    expect(JSON.stringify(result.startedSideEffects)).not.toContain("xxxx");
  });

  it("records nothing for a read-only run", async () => {
    const result = await runScript({
      source: `export default async (ctx, client) => {
        await client.entities.list({});
        return "read";
      }`,
      sdk: stubSDK({ entities: { list: async () => [] } } as never),
      sdkMode: "read",
    });
    expect(result.success).toBe(true);
    expect(result.startedSideEffects).toEqual([]);
  });

  it("records nothing when dry-run skipped the writes", async () => {
    const result = await runScript({
      source: `export default async (ctx, client) => {
        await client.entities.update({ id: 1 });
        return "skipped";
      }`,
      sdk: stubSDK({
        entities: {
          update: async () => {
            throw new Error("dry-run must not dispatch this");
          },
        },
      } as never),
      sdkMode: "full",
      maxAccessLevel: "admin",
      dryRun: true,
    });
    expect(result.startedSideEffects).toEqual([]);
    expect(result.skippedCalls).toBe(1);
  });

  it("carries an admin-scope denial across the isolate with prior side effects intact", async () => {
    const result = await runScript({
      source: `export default async (ctx, client) => {
        await client.entities.update({ id: 1 });
        await client.agents.delete({ agent_id: "agent-1" });
      }`,
      sdk: stubSDK({
        entities: { update: async () => ({ ok: true }) },
        agents: {
          delete: async () => {
            throw new McpScopeRequiredError(
              "manage_agents.delete needs admin access. This connection to example-org was approved without it, and tokens are not upgraded on refresh.",
              "mcp:admin",
            );
          },
        },
      } as never),
      sdkMode: "full",
      maxAccessLevel: "admin",
    });
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain("admin access");
    expect(result.requiredMcpScopes).toEqual(["mcp:admin"]);
    expect(result.startedSideEffects).toEqual([
      { path: "entities.update", access: "write", count: 1 },
      { path: "agents.delete", access: "admin", count: 1 },
    ]);
  });
});
