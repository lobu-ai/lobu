/**
 * @lobu/worker@14.3.0 shipped to the registry declaring runtime dependencies on
 * five private workspace packages at their `0.0.0` placeholder versions,
 * breaking external installs (issue #2186).
 *
 * The cause was `rewriteWorkspaceRefs` resolving `workspace:*` against whatever
 * version it read off disk without checking the target is published.
 */

import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "bun:test";
import { __testing, rewriteWorkspaceRefs } from "../publish-packages.mjs";
import { canaryVersion, prepareManifests } from "../canary-publish.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function unpublishableManifest() {
  return {
    name: "@lobu/unpublishable-fixture",
    version: "14.3.0",
    dependencies: {
      "@lobu/core": "workspace:*",
      "@lobu/plugin-api": "workspace:*",
      "@lobu/plugin-host": "workspace:*",
      "@lobu/plugin-media": "workspace:*",
      "@lobu/plugin-memory": "workspace:*",
    },
  };
}

describe("rewriteWorkspaceRefs publishability guard", () => {
  it("refuses an unpublishable runtime dep, naming it and both remedies", () => {
    let message = "";
    expect(() => {
      try {
        rewriteWorkspaceRefs(unpublishableManifest());
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
        throw error;
      }
      // plugin-api is the first unpublishable dep in this manifest. It is not
      // in PACKAGES — nothing on npm can resolve it — so the guard must name
      // it exactly as it names any other private plugin.
    }).toThrow(/@lobu\/plugin-api/);
    // An actionable message is the point: "failed" would leave the next
    // person guessing which of the two fixes applies.
    expect(message).toContain("@lobu/unpublishable-fixture");
    expect(message).toContain("bundling");
    expect(message).toContain("PACKAGES");
  });

  it("guards every runtime dependency section, including explicit versions", () => {
    for (const section of [
      "dependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      expect(() =>
        rewriteWorkspaceRefs({
          name: "@lobu/unpublishable-fixture",
          version: "14.3.0",
          [section]: { "@lobu/plugin-media": "1.2.3" },
        })
      ).toThrow(/@lobu\/plugin-media/);
    }
  });

  it("still rewrites refs when every runtime dependency is published", () => {
    const pkg = rewriteWorkspaceRefs({
      name: "@lobu/cli",
      version: "14.3.0",
      dependencies: { "@lobu/core": "workspace:*" },
    }) as { dependencies: Record<string, string> };
    // Resolved to the real on-disk version, and no longer a workspace: ref.
    expect(pkg.dependencies["@lobu/core"]).not.toContain("workspace:");
    expect(pkg.dependencies["@lobu/core"]).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("allows a private workspace package as a devDependency", () => {
    // devDependencies are not installed by consumers, so a private dev-only
    // tool is legitimate and must not trip the guard.
    const pkg = rewriteWorkspaceRefs({
      name: "@lobu/cli",
      version: "14.3.0",
      dependencies: {},
      devDependencies: { "@lobu/plugin-media": "workspace:*" },
    }) as { devDependencies: Record<string, string> };
    expect(pkg.devDependencies["@lobu/plugin-media"]).not.toContain(
      "workspace:"
    );
  });

  it("still rejects a workspace ref outside the @lobu scope", () => {
    expect(() =>
      rewriteWorkspaceRefs({
        name: "@lobu/cli",
        version: "14.3.0",
        dependencies: { "some-other-pkg": "workspace:*" },
      })
    ).toThrow(/outside @lobu scope/);
  });
});

describe("CLI launcher selection", () => {
  it("keeps the latest launcher eligible before its Node runtime check", () => {
    const cli = __testing.PACKAGES.find(
      (entry: { dir: string }) => entry.dir === "packages/cli"
    );
    const source = JSON.parse(
      readFileSync(join(REPO_ROOT, "packages/cli/package.json"), "utf8")
    );
    const published = cli.transform(structuredClone(source));
    // An unpinned install prefers an older release if latest excludes the host.
    for (const major of [18, 20, 22, 24, 25, 26, 27]) {
      const host = `${major}.0.0`;
      expect(
        Bun.semver.satisfies(host, published.engines?.node ?? "*"),
        `launcher excluded on Node ${host}`
      ).toBe(true);
    }
    expect(published.lobuRuntimeNode).toBe(source.engines.node);
  });
});

describe("blocked-dependency skip ordering", () => {
  it("lists PACKAGES so dependencies precede their dependents", () => {
    // The skip logic relies on seeing a blocked dependency before any package
    // that depends on it. If PACKAGES is ever reordered, dependents would be
    // published against a missing dependency again.
    const order = __testing.PACKAGES.map((p: { dir: string }) => p.dir);
    const indexOf = (dir: string) => order.indexOf(dir);
    for (const { dir } of __testing.PACKAGES) {
      for (const dep of __testing.lobuRuntimeDeps(dir)) {
        const depDir = __testing.PACKAGES.find(
          (p: { dir: string }) => __testing.packageNameFor(p.dir) === dep
        )?.dir;
        if (!depDir) continue; // Unpublished dep — the guard above covers it.
        expect(indexOf(depDir)).toBeLessThan(indexOf(dir));
      }
    }
  });

  it("propagates an unavailable package to transitive dependents", () => {
    const unavailable = new Set(["@lobu/missing"]);
    expect(
      __testing.markUnavailablePackage(
        "@lobu/direct-dependent",
        ["@lobu/missing"],
        unavailable
      )
    ).toEqual({
      name: "@lobu/direct-dependent",
      missingDeps: ["@lobu/missing"],
    });
    expect(
      __testing.markUnavailablePackage(
        "@lobu/transitive-dependent",
        ["@lobu/direct-dependent"],
        unavailable
      )
    ).toEqual({
      name: "@lobu/transitive-dependent",
      missingDeps: ["@lobu/direct-dependent"],
    });
  });
});

/**
 * The guard tests above drive helpers directly. This suite runs the real
 * publish loop as a subprocess against a stub `npm` placed earlier on PATH, so
 * the E404 → skip-dependents path that actually shipped the bug is executed
 * rather than reasoned about.
 */
describe("publish loop (subprocess, stub npm)", () => {
  const scratch = join(REPO_ROOT, ".publish-guard-scratch");
  const binDir = join(scratch, "bin");
  const logFile = join(scratch, "publish.log");
  const registryStub = join(scratch, "registry-stub.cjs");

  /**
   * Stub npm: `view` reports nothing published, `publish` returns E404 for the
   * blockNames and succeeds otherwise. Every publish attempt is appended to
   * logFile so the test can assert exactly who was and wasn't published.
   */
  function writeStubNpm(blockNames: string[], tarballStatus = 200) {
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(scratch, "scripts"), { recursive: true });
    mkdirSync(join(scratch, "scripts/lib"), { recursive: true });
    for (const file of [
      "publish-packages.mjs",
      "runtime-components.mjs",
      "lib/published-runtime-readiness.mjs",
    ])
      copyFileSync(
        join(REPO_ROOT, "scripts", file),
        join(scratch, "scripts", file)
      );
    copyFileSync(
      join(REPO_ROOT, "package.json"),
      join(scratch, "package.json")
    );
    // The CLI publish manifest lists the vendored Ora's dependencies.
    mkdirSync(join(scratch, "node_modules/ora"), { recursive: true });
    copyFileSync(
      join(REPO_ROOT, "node_modules/ora/package.json"),
      join(scratch, "node_modules/ora/package.json")
    );
    for (const entry of readdirSync(join(REPO_ROOT, "packages"))) {
      const source = join(REPO_ROOT, "packages", entry, "package.json");
      if (!existsSync(source)) continue;
      mkdirSync(join(scratch, "packages", entry), { recursive: true });
      copyFileSync(source, join(scratch, "packages", entry, "package.json"));
    }
    const version = JSON.parse(
      readFileSync(join(REPO_ROOT, "packages/cli/package.json"), "utf8")
    ).version;
    for (const key of ["server", "device", "postgres", "embeddings"]) {
      const dir = join(scratch, "dist/runtime-components", key);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: `@lobu/runtime-${key}`, version })
      );
    }
    writeFileSync(
      join(binDir, "bun"),
      "#!/usr/bin/env node\nrequire('node:fs').writeFileSync('bun.lock', '{}');\n",
      { mode: 0o755 }
    );

    writeFileSync(
      join(binDir, "npm"),
      [
        "#!/usr/bin/env node",
        "const fs = require('node:fs');",
        "const args = process.argv.slice(2);",
        `const blocked = ${JSON.stringify(blockNames)};`,
        `const log = ${JSON.stringify(logFile)};`,
        // `npm view <pkg>@<ver> version` → nothing is published yet.
        "if (args[0] === 'view') { process.exit(1); }",
        "if (args[0] === 'publish') {",
        "  const pkg = JSON.parse(fs.readFileSync('package.json','utf8'));",
        "  fs.appendFileSync(log, pkg.name + '\\n');",
        "  if (blocked.includes(pkg.name)) {",
        "    process.stderr.write('npm ERR! code E404\\n');",
        "    process.exit(1);",
        "  }",
        "  process.exit(0);",
        "}",
        "process.exit(1);",
      ].join("\n"),
      { mode: 0o755 }
    );
    // Stub registry reads, logged beside the publishes so their order shows.
    writeFileSync(
      registryStub,
      `const { appendFileSync } = require("node:fs");
globalThis.fetch = async (url, init) => {
  if (init?.method === "HEAD") {
    appendFileSync(${JSON.stringify(logFile)}, "file " + url + "\\n");
    return new Response(null, { status: ${tarballStatus} });
  }
  const [name, version] = new URL(url).pathname.slice(1).split("/").map(decodeURIComponent);
  return Response.json({ name, version, dist: { tarball: "https://registry.test/" + name } });
};
`
    );
    // Fail if freezing falls back to PATH npm, a floating version, or scripts.
    writeFileSync(
      join(binDir, "bunx"),
      [
        "#!/usr/bin/env node",
        "const fs = require('node:fs');",
        "const args = process.argv.slice(2);",
        "if (args.join(' ') === 'npm@11.19.0 install --package-lock-only --ignore-scripts --no-audit --no-fund') { fs.writeFileSync('package-lock.json', '{}'); process.exit(0); }",
        "process.exit(1);",
      ].join("\n"),
      { mode: 0o755 }
    );
  }

  function runPublishScript() {
    return spawnSync(
      process.execPath,
      [
        "--preload",
        registryStub,
        join(scratch, "scripts/publish-packages.mjs"),
        "--skip-bump",
        "--skip-build",
      ],
      {
        cwd: scratch,
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      }
    );
  }

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  it("skips dependents of a blocked package and exits nonzero", () => {
    // @lobu/core is blocked; every other published package depends on it.
    writeStubNpm(["@lobu/core"]);
    const result = runPublishScript();
    const attempted = existsSync(logFile)
      ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean)
      : [];

    // The blocked package was attempted...
    expect(attempted).toContain("@lobu/core");
    // ...and its dependents were never handed to npm publish. This is the
    // exact regression that shipped: dependents published anyway, producing
    // manifests pointing at a version that does not exist.
    expect(attempted).not.toContain("@lobu/connector-sdk");
    expect(attempted).not.toContain("@lobu/cli");
    // Packages with no runtime @lobu dependency are unaffected and still ship
    // — the guard must not turn one blocked package into a total outage.
    expect(attempted).toContain("@lobu/client");

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("skipped");
  });

  it("publishes the whole fleet when every manifest is publishable", () => {
    // No manifest declares an unpublishable dependency, so a release run
    // completes. This aborted mid-fleet before #2186 was fixed.
    writeStubNpm([]);
    const result = runPublishScript();
    const attempted = existsSync(logFile)
      ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean)
      : [];

    expect(result.status).toBe(0);
    const published = attempted.filter((line) => !line.startsWith("file "));
    expect(published.length).toBe(__testing.PACKAGES.length + 4);
    // Everything an installed CLI downloads is confirmed downloadable after
    // the last sibling publish and before the CLI itself is published.
    expect(attempted.slice(published.length - 1, -1).sort()).toEqual(
      [
        "@lobu/connector-sdk",
        "@lobu/core",
        "@lobu/runtime-device",
        "@lobu/runtime-embeddings",
        "@lobu/runtime-postgres",
        "@lobu/runtime-server",
        "@lobu/views",
      ].map((name) => `file https://registry.test/${name}`)
    );
    expect(attempted.at(-1)).toBe("@lobu/cli");
  });

  it("does not publish the CLI when a package it downloads is unavailable", () => {
    writeStubNpm([], 500);
    const result = runPublishScript();
    const attempted = readFileSync(logFile, "utf8").trim().split("\n");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("HTTP 500");
    expect(attempted).toContain("@lobu/runtime-server");
    expect(attempted).not.toContain("@lobu/cli");
  });
});

/**
 * Scripts are checked across EVERY published package, not just @lobu/worker.
 * The instance found in review was worker's `start` pointing at the excluded
 * dist/index.js, but all ten manifests carried dev-loop scripts needing src/,
 * tsc or scripts/ — none of which ship. A per-package assertion would only
 * ever catch the next one.
 */
describe("published manifests ship no unrunnable scripts", () => {
  const transformedManifests = __testing.PACKAGES.map(
    (entry: { dir: string; transform?: (pkg: unknown) => unknown }) => {
      const manifest = JSON.parse(
        readFileSync(join(REPO_ROOT, entry.dir, "package.json"), "utf8")
      );
      return {
        dir: entry.dir,
        pkg: (entry.transform ? entry.transform(manifest) : manifest) as {
          name: string;
          files?: string[];
          scripts?: Record<string, string>;
        },
      };
    }
  );

  it("drops dev-loop scripts a consumer install cannot run", () => {
    // tsc/tsx/biome are devDependencies, absent from a consumer install; the
    // dev-loop names are dropped by name because "runnable" is not the same as
    // "safe" — `clean: rm -rf dist` would delete the installed package's code.
    for (const { dir, pkg } of transformedManifests) {
      for (const [name, command] of Object.entries(pkg.scripts ?? {})) {
        expect(
          ["clean", "dev", "watch", "build", "typecheck", "test"],
          `${dir}: published manifest keeps dev-loop script "${name}"`
        ).not.toContain(name);
        expect(
          command,
          `${dir}: script "${name}" invokes a devDependency-only tool`
        ).not.toMatch(/^(?:tsc|tsx|biome|vitest|jest|esbuild)\b/);
      }
    }
  });

  it("keeps a start script that genuinely runs from the tarball", () => {
    // The counter-case to the strip: @lobu/connector-worker ships dist/, so
    // `node dist/bin.js` resolves for a consumer. Over-stripping it would
    // remove a working entry point, so this pins it in place.
    const connectorWorker = transformedManifests.find(
      (m) => m.dir === "packages/connector-worker"
    );
    expect(connectorWorker?.pkg.scripts?.start).toBe("node dist/bin.js");
  });

  it("never names a path the tarball excludes", () => {
    // The actual failure mode: `npm start` on an installed @lobu/worker ran
    // `node dist/index.js`, a file `files` omits. Any surviving script that
    // references a path outside `files` reproduces it.
    for (const { dir, pkg } of transformedManifests) {
      const included = (pkg.files ?? []).filter((f) => !f.startsWith("!"));
      for (const [name, command] of Object.entries(pkg.scripts ?? {})) {
        for (const ref of command.match(
          /(?:\.\/)?(?:src|dist|scripts|bin)\/[\w./-]+/g
        ) ?? []) {
          const normalized = ref.replace(/^\.\//, "");
          expect(
            included.some(
              (f) => normalized === f || normalized.startsWith(`${f}/`)
            ),
            `${dir}: script "${name}" references ${normalized}, which "files" does not ship`
          ).toBe(true);
        }
      }
    }
  });

  it("leaves the in-repo dev scripts untouched", () => {
    // Publish-time only. Stripping the real manifests would break the dev loop.
    const manifest = JSON.parse(
      readFileSync(
        join(REPO_ROOT, "packages/connector-worker/package.json"),
        "utf8"
      )
    );
    expect(manifest.scripts.build).toContain("build-guest-bundle.js");
    expect(manifest.scripts.typecheck).toBe("tsc --noEmit");
  });
});

/**
 * `bump-version.mjs` used to accept any string as an explicit version, so a
 * stray flag rewrote every package.json in the workspace to a nonsense value
 * (`node scripts/bump-version.mjs --help` → `"version": "--help"`). These run
 * the real script and assert it refuses BEFORE writing anything.
 */
describe("bump-version input validation (subprocess)", () => {
  // Snapshot workspace manifests independently of the publish list:
  // bump-version still versions plugin-api and plugin-host even though the
  // publish script does not publish them.
  const manifests = [
    join(REPO_ROOT, "package.json"),
    ...readdirSync(join(REPO_ROOT, "packages"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(REPO_ROOT, "packages", entry.name, "package.json"))
      .filter((file) => existsSync(file)),
  ];

  /**
   * Runs bump-version against a throwaway copy of the manifests rather than the
   * checkout.
   *
   * This used to spawn with `cwd: REPO_ROOT` and put the files back afterwards.
   * Restoring is not the same as not writing: the restore list was built from
   * the publish set while the script writes a different set, so plugin-api and
   * plugin-host were rewritten to the fixture version and left there by a green
   * suite. bump-version resolves its root from `process.cwd()`, so pointing it
   * at a temp tree makes the checkout untouchable by construction instead of by
   * a cleanup step that has to be kept in sync — and an interrupted run can no
   * longer strand a downgrade in the working tree.
   */
  function runBump(arg: string) {
    const sandbox = mkdtempSync(join(tmpdir(), "bump-version-"));
    try {
      for (const file of manifests) {
        const target = join(sandbox, relative(REPO_ROOT, file));
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, readFileSync(file, "utf8"));
      }
      const before = new Map(
        manifests.map((file) => [
          file,
          readFileSync(join(sandbox, relative(REPO_ROOT, file)), "utf8"),
        ])
      );
      const result = spawnSync(
        process.execPath,
        [join(REPO_ROOT, "scripts/bump-version.mjs"), arg],
        { cwd: sandbox, encoding: "utf8" }
      );
      let wrote = false;
      for (const [file, original] of before) {
        const copy = join(sandbox, relative(REPO_ROOT, file));
        if (readFileSync(copy, "utf8") !== original) wrote = true;
      }
      return { result, wrote };
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  }

  it.each([
    "--help",
    "-v",
    "latest",
    "1.2",
    "v1.2.3",
    "",
  ])("rejects %p without writing any manifest", (bad) => {
    const { result, wrote } = runBump(bad);
    // Empty string is falsy — the script no-ops rather than erroring, but it
    // must still never write a bad version.
    expect(wrote).toBe(false);
    if (bad !== "") expect(result.status).not.toBe(0);
  });

  it.each([
    "9.9.9",
    "9.9.9-beta.1",
    "1.0.0-alpha.1+build.7",
  ])("accepts explicit semver %p", (good) => {
    const { result, wrote } = runBump(good);
    expect(result.status).toBe(0);
    expect(wrote).toBe(true);
  });

  it("leaves every workspace manifest byte-identical, not just the published ones", () => {
    // Re-enumerates the filesystem rather than reusing `manifests`, so it
    // still sees writes to a package that list does not cover.
    //
    // What it guards changed with the temp-tree runner. It no longer catches a
    // narrowed restore list — narrowing `manifests` now fails the accepted-semver
    // assertions instead, because the sandbox copy would omit a package
    // bump-version writes. What it catches now is the subprocess being pointed
    // back at the checkout. Measured, not assumed: restoring `cwd` to REPO_ROOT
    // takes this suite to 24 pass / 4 fail and leaves 10 real manifests dirty,
    // the root one included.
    const everyManifest = readdirSync(join(REPO_ROOT, "packages"), {
      withFileTypes: true,
    })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(REPO_ROOT, "packages", entry.name, "package.json"))
      .filter((file) => existsSync(file));

    const before = new Map(
      everyManifest.map((file) => [file, readFileSync(file, "utf8")])
    );

    runBump("9.9.9");

    const dirty = everyManifest.filter(
      (file) => readFileSync(file, "utf8") !== before.get(file)
    );
    expect(dirty).toEqual([]);
  });
});

/**
 * The public @lobu/views authoring runtime was built in the workspace but
 * never selected by the release pipeline: not in the publisher list, not in
 * the canary preparation, and not in the stable version propagation. These
 * pin all three selections plus the packed artifact a consumer installs.
 */
describe("@lobu/views release selection", () => {
  const viewsEntry = __testing.PACKAGES.find(
    (p: { dir: string }) => p.dir === "packages/views"
  );

  it("is published before the CLI entry", () => {
    expect(viewsEntry).toBeDefined();
    const dirs = __testing.PACKAGES.map((p: { dir: string }) => p.dir);
    expect(dirs.indexOf("packages/views")).toBeLessThan(
      dirs.indexOf("packages/cli")
    );
  });

  it("passes the publishability gate on its real manifest", () => {
    // publishedPackageNames() throws for a missing or private manifest, so a
    // successful rewrite proves the selection actually resolves @lobu/views.
    const manifest = JSON.parse(
      readFileSync(join(REPO_ROOT, "packages/views/package.json"), "utf8")
    );
    const rewritten = rewriteWorkspaceRefs(manifest) as { version: string };
    expect(rewritten.version).toBe(manifest.version);
  });

  it("receives the generated canary version", () => {
    const sha = "b".repeat(40);
    const version = canaryVersion("20.1.0", "1750000000", sha);
    const manifests = __testing.PACKAGES.map(
      (entry: { dir: string; transform?: (pkg: unknown) => unknown }) => {
        const manifest = JSON.parse(
          readFileSync(join(REPO_ROOT, entry.dir, "package.json"), "utf8")
        );
        return entry.transform ? entry.transform(manifest) : manifest;
      }
    );
    const prepared = prepareManifests(manifests, version);
    const views = prepared.find(
      (p: { name: string }) => p.name === "@lobu/views"
    );
    expect(views?.version).toBe(version);
  });

  it("participates in the stable version update", () => {
    const config = JSON.parse(
      readFileSync(join(REPO_ROOT, "release-please-config.json"), "utf8")
    );
    expect(
      config.packages["."]["extra-files"].some(
        (f: { path: string }) => f.path === "packages/views/package.json"
      )
    ).toBe(true);
  });
});

/**
 * Packs the real @lobu/views dist and loads it the way an external consumer
 * does: only packed contents and declared dependencies are visible, never
 * the monorepo fall-through.
 */
describe("@lobu/views packed dist (consumer fixture)", () => {
  it("loads the published export with only declared dependencies present", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "lobu-views-consumer-"));
    try {
      // The public declarations reuse core's contract types. Build that
      // dependency even in the format-lint job's clean checkout.
      const core = spawnSync(
        process.execPath,
        [
          join(REPO_ROOT, "node_modules/typescript/bin/tsc"),
          "-p",
          join(REPO_ROOT, "packages/core/tsconfig.json"),
        ],
        { encoding: "utf8" }
      );
      expect(core.status, `${core.stdout}${core.stderr}`).toBe(0);
      const packed = join(scratch, "packed");
      mkdirSync(join(packed, "dist"), { recursive: true });
      const tsc = spawnSync(
        process.execPath,
        [
          join(REPO_ROOT, "node_modules/typescript/bin/tsc"),
          "-p",
          join(REPO_ROOT, "packages/views/tsconfig.json"),
          "--outDir",
          join(packed, "dist"),
          "--incremental",
          "false",
        ],
        { encoding: "utf8" }
      );
      expect(tsc.status, `${tsc.stdout}${tsc.stderr}`).toBe(0);
      const manifest = JSON.parse(
        readFileSync(join(REPO_ROOT, "packages/views/package.json"), "utf8")
      );
      const transformed = rewriteWorkspaceRefs(manifest);
      writeFileSync(
        join(packed, "package.json"),
        `${JSON.stringify(transformed, null, 2)}\n`
      );
      // The exports map is the consumer contract: every target must exist
      // in the packed tree.
      for (const target of ["dist/index.js", "dist/index.d.ts"]) {
        expect(existsSync(join(packed, target)), target).toBe(true);
      }
      const pack = spawnSync(
        "npm",
        ["pack", packed, "--pack-destination", scratch],
        {
          encoding: "utf8",
        }
      );
      expect(pack.status).toBe(0);
      const tarball = join(
        scratch,
        (pack.stdout.trim().split("\n").pop() ?? "").trim()
      );
      expect(existsSync(tarball)).toBe(true);
      const listing = spawnSync("tar", ["tzf", tarball], { encoding: "utf8" });
      expect(listing.status).toBe(0);
      expect(listing.stdout).toContain("package/dist/index.js");
      expect(listing.stdout).not.toMatch(/package\/src\//);
      const extracted = join(scratch, "extracted");
      mkdirSync(extracted, { recursive: true });
      expect(
        spawnSync("tar", ["xzf", tarball, "-C", extracted], {
          encoding: "utf8",
        }).status
      ).toBe(0);
      const modules = join(scratch, "node_modules");
      mkdirSync(join(modules, "@lobu"), { recursive: true });
      symlinkSync(join(extracted, "package"), join(modules, "@lobu", "views"));
      // @lobu/core is a declared runtime dependency. Supply its packed bytes,
      // rather than linking the checkout and masking missing package files.
      expect(Object.keys(transformed.dependencies)).toEqual(["@lobu/core"]);
      const corePackage = join(scratch, "core-package");
      mkdirSync(corePackage);
      for (const dir of ["src", "dist"]) {
        cpSync(join(REPO_ROOT, "packages/core", dir), join(corePackage, dir), {
          recursive: true,
        });
      }
      const coreManifest = rewriteWorkspaceRefs(
        JSON.parse(
          readFileSync(join(REPO_ROOT, "packages/core/package.json"), "utf8")
        )
      );
      expect(transformed.dependencies["@lobu/core"]).toBe(coreManifest.version);
      writeFileSync(
        join(corePackage, "package.json"),
        JSON.stringify(coreManifest)
      );
      const corePack = spawnSync(
        "npm",
        ["pack", corePackage, "--pack-destination", scratch],
        { encoding: "utf8" }
      );
      expect(corePack.status, corePack.stderr).toBe(0);
      const coreExtracted = join(scratch, "core-extracted");
      mkdirSync(coreExtracted);
      const coreTarball = join(
        scratch,
        corePack.stdout.trim().split("\n").pop()!.trim()
      );
      expect(
        spawnSync("tar", ["xzf", coreTarball, "-C", coreExtracted]).status
      ).toBe(0);
      symlinkSync(
        join(coreExtracted, "package"),
        join(modules, "@lobu", "core")
      );
      for (const peer of ["react", "react-dom"]) {
        symlinkSync(join(REPO_ROOT, "node_modules", peer), join(modules, peer));
      }
      writeFileSync(
        join(scratch, "run.mjs"),
        [
          `import { defineView, mountView, sql, tool, useAction, useParams, useQuery, useScope } from "@lobu/views";`,
          `for (const [name, fn] of Object.entries({ defineView, mountView, sql, tool, useAction, useParams, useQuery, useScope })) {`,
          `  if (typeof fn !== "function") throw new Error("missing export: " + name);`,
          `}`,
          `const view = defineView({ key: "probe", attach: [] });`,
          `if (view.key !== "probe") throw new Error("defineView broken");`,
          `console.log("CONSUMER_OK");`,
          ``,
        ].join("\n")
      );
      for (const runtime of [process.execPath, "node"]) {
        const run = spawnSync(runtime, [join(scratch, "run.mjs")], {
          cwd: scratch,
          encoding: "utf8",
        });
        expect(`${run.stdout}${run.stderr}`).toContain("CONSUMER_OK");
        expect(run.status).toBe(0);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 120_000);
});
