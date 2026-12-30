import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assertNodeVitestRuntime } from "../setup/vitest-runtime.js";

const packageRoot = fileURLToPath(new URL("../../../", import.meta.url));

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    return entry.isDirectory() ? sourceFiles(path) : [path];
  });
}

describe("server Vitest runtime", () => {
  test("rejects a simulated Bun runtime with the canonical Node command", () => {
    expect(() =>
      assertNodeVitestRuntime({ node: "26.7.0", bun: "1.3.5" })
    ).toThrow(
      "@lobu/server Vitest must run under Node: integration files share a module graph and need its fork workers.\n" +
        "Use: cd packages/server && bun run test -- run <files>"
    );
  });

  test("accepts a simulated Node runtime", () => {
    expect(() => assertNodeVitestRuntime({ node: "26.7.0" })).not.toThrow();
  });

  test("rejects any other Node major, naming the one to install", () => {
    for (const node of ["22.24.0", "2.6.0", "260.0.0"]) {
      expect(() => assertNodeVitestRuntime({ node })).toThrow(
        `needs Node 26 (.node-version), not ${node}`
      );
    }
  });

  test("rejects bunx even when its current Vitest child honors the Node shebang", () => {
    expect(() =>
      assertNodeVitestRuntime({ node: "26.7.0" }, "bunx")
    ).toThrow("Use: cd packages/server && bun run test -- run <files>");
  });

  test("Vitest integration files do not invoke the Bun database bootstrap", () => {
    const offenders = sourceFiles(`${packageRoot}src/__tests__/integration`)
      .filter((path) => path.endsWith(".test.ts"))
      .filter((path) =>
        readFileSync(path, "utf8").includes("gateway/__tests__/helpers/db-setup")
      )
      .map((path) => path.slice(packageRoot.length));

    expect(offenders).toEqual([]);
  });
});
