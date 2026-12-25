import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDesiredStateFromConfig } from "../commands/_lib/apply/desired-state";
import { agentScaffoldCommand } from "../commands/agent";
import { isPortFree } from "../commands/dev";
import { checkPortAvailability, doctorCommand } from "../commands/doctor";
import { initCommand } from "../commands/init";
import { loadProjectLink, saveProjectLink } from "../internal/project-link";

describe("isPortFree", () => {
  test("returns true for a port nothing is holding", async () => {
    const server = createServer();
    await new Promise<void>((resolve) =>
      server.listen({ port: 0, host: "127.0.0.1" }, () => resolve())
    );
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("expected AddressInfo");
    }
    const port = address.port;
    await new Promise<void>((resolve) => {
      server.once("close", () => resolve());
      server.close();
    });
    expect(await isPortFree(port)).toBe(true);
  });

  test("returns false when a server is bound", async () => {
    const server = createServer();
    await new Promise<void>((resolve) =>
      server.listen({ port: 0, host: "127.0.0.1" }, () => resolve())
    );
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("expected AddressInfo");
    }
    try {
      expect(await isPortFree(address.port)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => {
        server.once("close", () => resolve());
        server.close();
      });
    }
  });
});

describe("doctor port check", () => {
  async function statusAgainst(body: string): Promise<string> {
    const server = createHttpServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(body);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no port");
      return (await checkPortAvailability(address.port)).status;
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  test("passes when Lobu itself holds the port, fails for anything else", async () => {
    expect(
      await statusAgainst(JSON.stringify({ status: "ok", service: "lobu-api" }))
    ).toBe("ok");
    expect(await statusAgainst(JSON.stringify({ status: "ok" }))).toBe("fail");
    expect(await statusAgainst("not json")).toBe("fail");
  });
});

describe("doctor environment", () => {
  test("checks the values `lobu run` would use: the shell wins over .env", async () => {
    const keys = [
      "DATABASE_URL",
      "GATEWAY_PORT",
      "ANTHROPIC_API_KEY",
      "LOBU_MEMORY_URL",
    ] as const;
    const before = keys.map((key) => [key, process.env[key]] as const);
    // Inside the package tree so the config can import @lobu/cli/config.
    const cwd = mkdtempSync(join(import.meta.dir, "doctor-env-"));
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...args) => {
      lines.push(args.join(" "));
    });
    const server = createHttpServer((_req, res) => res.end("other"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no port");
      writeFileSync(
        join(cwd, "lobu.config.ts"),
        `import { defineAgent, defineConfig } from "@lobu/cli/config";
export default defineConfig({ agents: [defineAgent({ id: "demo", providers: [{ id: "claude", model: "m" }] })] });
`
      );
      writeFileSync(
        join(cwd, ".env"),
        "DATABASE_URL=postgres://127.0.0.1:1/from-env-file\nGATEWAY_PORT=65535\nANTHROPIC_API_KEY=\n"
      );
      process.env.DATABASE_URL = `file://${cwd}`;
      process.env.GATEWAY_PORT = String(address.port);
      process.env.ANTHROPIC_API_KEY = "synthetic-key";
      process.env.LOBU_MEMORY_URL = "http://127.0.0.1:1/mcp";
      await doctorCommand({ cwd });

      const output = lines.join("\n");
      expect(output).toContain("local embedded Postgres");
      expect(output).toContain(`port:${address.port}`);
      expect(output).toContain("ANTHROPIC_API_KEY set");
    } finally {
      log.mockRestore();
      process.exitCode = 0;
      for (const [key, value] of before) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(cwd, { recursive: true, force: true });
      await new Promise((r) => server.close(r));
    }
  }, 30_000);
});

describe("project-link round-trip", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "lobu-link-"));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  test("save then load returns the same context+org", async () => {
    const saved = await saveProjectLink(cwd, {
      context: "lobu",
      org: "acme",
    });
    expect(saved.context).toBe("lobu");
    expect(saved.org).toBe("acme");
    expect(saved.linkedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const loaded = await loadProjectLink(cwd);
    expect(loaded?.context).toBe("lobu");
    expect(loaded?.org).toBe("acme");
  });

  test("load returns null when no link file exists", async () => {
    expect(await loadProjectLink(cwd)).toBeNull();
  });

  test("save appends `.lobu/` to an existing .gitignore exactly once", async () => {
    writeFileSync(join(cwd, ".gitignore"), "node_modules/\n");
    await saveProjectLink(cwd, { context: "lobu", org: "acme" });
    await saveProjectLink(cwd, { context: "lobu", org: "acme2" });
    const content = readFileSync(join(cwd, ".gitignore"), "utf-8");
    expect(content.match(/^\.lobu\/$/gm)?.length ?? 0).toBe(1);
    expect(content).toContain("node_modules/");
  });
});

describe("lobu init --yes", () => {
  // initCommand runs a real `bun install --ignore-scripts` in the scaffold
  // (the #1181 fix), so these tests are network-bound — bun's 5s default
  // timeout flakes on slow CI runners (observed 5.7s).
  const INIT_TIMEOUT = 120_000;
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "lobu-init-yes-"));
  });
  afterEach(() => {
    // Cleanup deletes a fully scaffolded project; give it the same budget as the
    // init body so a loaded machine doesn't trip the default 5s hook timeout.
    rmSync(cwd, { recursive: true, force: true });
  }, INIT_TIMEOUT);

  test(
    "scaffolds a non-interactive project with defaults",
    async () => {
      await initCommand(cwd, "demo", { yes: true });
      const proj = join(cwd, "demo");
      expect(existsSync(join(proj, "lobu.config.ts"))).toBe(true);
      expect(existsSync(join(proj, ".env"))).toBe(true);
      expect(existsSync(join(proj, "agents", "demo", "IDENTITY.md"))).toBe(
        true
      );
      // The generated lobu.config.ts imports @lobu/cli/config, so the scaffolded
      // package.json MUST declare @lobu/cli — else `lobu apply` (jiti) can't
      // resolve it outside this monorepo. Regression guard for that blocker.
      const pkg = JSON.parse(readFileSync(join(proj, "package.json"), "utf-8"));
      expect(pkg.devDependencies["@lobu/cli"]).toBeDefined();
      expect(pkg.devDependencies["@lobu/connector-sdk"]).toBeDefined();
      const tsconfig = JSON.parse(
        readFileSync(join(proj, "tsconfig.json"), "utf-8")
      );
      expect(tsconfig.include).toContain("lobu.config.ts");
    },
    INIT_TIMEOUT
  );

  test("--skip-install scaffolds without creating node_modules", async () => {
    await initCommand(cwd, "no-install", { yes: true, skipInstall: true });
    const proj = join(cwd, "no-install");
    expect(existsSync(join(proj, "lobu.config.ts"))).toBe(true);
    expect(existsSync(join(proj, "package.json"))).toBe(true);
    expect(existsSync(join(proj, "node_modules"))).toBe(false);
  });

  test("rejects names the server refuses as agent ids (min 3 chars)", async () => {
    // The project name becomes agents/<name> and the server's sanitizeAgentId
    // rejects anything under 3 chars — fail fast here instead of scaffolding
    // a project the server will never accept.
    // Halt on exit so a mocked exit(1) stops the scaffold the way a real
    // exit would; anything reaching past it is a fail-fast violation.
    // (Assert on the captured code, not mock calls — mockRestore semantics
    // vary on whether calls survive restoration.)
    const halt = new Error("__exit__");
    let code: number | undefined;
    const exit = spyOn(process, "exit").mockImplementation(((c: number) => {
      code = c;
      throw halt;
    }) as never);
    try {
      await initCommand(cwd, "ab", { yes: true, skipInstall: true });
    } catch (err) {
      if (err !== halt) throw err;
    } finally {
      exit.mockRestore();
    }
    expect(code).toBe(1);
    expect(existsSync(join(cwd, "ab"))).toBe(false);
  });

  test("rejects --here in a directory whose name the server refuses", async () => {
    // --yes defaults and the slugified cwd bypass the interactive prompt
    // validation; the final guard must catch a short dir name like `ab`.
    const short = join(cwd, "ab");
    mkdirSync(short, { recursive: true });
    const halt = new Error("__exit__");
    let code: number | undefined;
    const exit = spyOn(process, "exit").mockImplementation(((c: number) => {
      code = c;
      throw halt;
    }) as never);
    try {
      await initCommand(short, undefined, {
        here: true,
        yes: true,
        skipInstall: true,
      });
    } catch (err) {
      if (err !== halt) throw err;
    } finally {
      exit.mockRestore();
    }
    expect(code).toBe(1);
    expect(existsSync(join(short, "lobu.config.ts"))).toBe(false);
  });

  test(
    "scaffolded lobu.config.ts loads into desired state",
    async () => {
      // jiti resolves the externalized `@lobu/cli/config` import relative to the config
      // file, so scaffold inside the package tree (where node_modules is
      // reachable), not the tmpdir() used by the other init tests.
      const fixtureRoot = mkdtempSync(join(import.meta.dir, "init-load-"));
      try {
        await initCommand(fixtureRoot, "loadable", { yes: true });
        const proj = join(fixtureRoot, "loadable");
        const { state } = await loadDesiredStateFromConfig({ cwd: proj });
        expect(state.agents).toHaveLength(1);
        expect(state.agents[0]?.metadata.agentId).toBe("loadable");
        // SOUL/IDENTITY/USER.md from the agent dir are merged into settings.
        expect(state.agents[0]?.settings.identityMd).toContain("loadable");
      } finally {
        rmSync(fixtureRoot, { recursive: true, force: true });
      }
    },
    INIT_TIMEOUT
  );

  test(
    "--here scaffolds into the current directory",
    async () => {
      await initCommand(cwd, undefined, { yes: true, here: true });
      expect(existsSync(join(cwd, "lobu.config.ts"))).toBe(true);
      expect(existsSync(join(cwd, "agents"))).toBe(true);
    },
    INIT_TIMEOUT
  );

  test("--here keeps the files an existing repo already has", async () => {
    const own = {
      "README.md": "# My project\n",
      "AGENTS.md": "# My agent rules\n",
      "TESTING.md": "# My tests\n",
      ".nvmrc": "26.1.0\n",
      ".node-version": "26.1.0\n",
      "tsconfig.json": "{}\n",
    };
    for (const [name, body] of Object.entries(own)) {
      writeFileSync(join(cwd, name), body);
    }
    writeFileSync(join(cwd, ".gitignore"), "dist\nnode_modules/");
    writeFileSync(
      join(cwd, "package.json"),
      '{"name":"mine","scripts":{"build":"make"}}'
    );

    await initCommand(cwd, undefined, {
      yes: true,
      here: true,
      skipInstall: true,
    });

    for (const [name, body] of Object.entries(own)) {
      expect(readFileSync(join(cwd, name), "utf-8")).toBe(body);
    }
    // `.env` now holds secrets, so the repo must ignore it.
    expect(readFileSync(join(cwd, ".gitignore"), "utf-8")).toBe(
      "dist\nnode_modules/\n.env\n.lobu/\n"
    );
    expect(
      JSON.parse(readFileSync(join(cwd, "package.json"), "utf-8"))
    ).toMatchObject({ name: "mine", scripts: { build: "make" } });
    expect(existsSync(join(cwd, "lobu.config.ts"))).toBe(true);
  });

  test("--here stops before writing when package.json does not parse", async () => {
    const broken = '{"name":"mine","scripts":{"build":"make"},}';
    writeFileSync(join(cwd, "package.json"), broken);
    await expect(
      initCommand(cwd, undefined, { yes: true, here: true, skipInstall: true })
    ).rejects.toThrow(/package\.json is not a valid package\.json/);
    expect(readFileSync(join(cwd, "package.json"), "utf-8")).toBe(broken);
    expect(readdirSync(cwd)).toEqual(["package.json"]);
  });

  test(
    "--hosted-slack writes a hosted (no-token) slack connection",
    async () => {
      await initCommand(cwd, "hosted-on", { yes: true, hostedSlack: true });
      const config = readFileSync(
        join(cwd, "hosted-on", "lobu.config.ts"),
        "utf-8"
      );
      // A hosted chat connection: project-level defineConnection, no token.
      // `lobu run` scans project.connections for credentialMode: "hosted".
      expect(config).toContain("defineConnection");
      expect(config).toContain('credentialMode: "hosted"');
      expect(config).toContain("connections: [slack]");
      expect(config).not.toContain("botToken");
      // Not the old agent-scoped platforms field.
      expect(config).not.toContain("platforms:");
    },
    INIT_TIMEOUT
  );

  test("--provider with bad id throws before writing files", async () => {
    await expect(
      initCommand(cwd, "bad-provider", {
        yes: true,
        provider: "definitely-not-a-real-provider",
      })
    ).rejects.toThrow(/Unknown provider/);
  });
});

describe("agent scaffold", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "lobu-scaffold-"));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  test("scaffolds the agent dir and prints a defineAgent block", async () => {
    writeFileSync(
      join(cwd, "lobu.config.ts"),
      'import { defineConfig } from "@lobu/cli/config";\nexport default defineConfig({ agents: [] });\n'
    );
    const logs: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.join(" "));
    };
    try {
      await agentScaffoldCommand("second", { cwd, name: "Second" });
    } finally {
      console.log = original;
    }
    const output = logs.join("\n");
    expect(output).toContain("const second = defineAgent({");
    expect(output).toContain('id: "second"');
    expect(output).toContain('name: "Second"');
    expect(output).toContain('dir: "./agents/second"');
    expect(existsSync(join(cwd, "agents", "second", "IDENTITY.md"))).toBe(true);
    expect(existsSync(join(cwd, "agents", "second", "SOUL.md"))).toBe(true);
    expect(existsSync(join(cwd, "agents", "second", "USER.md"))).toBe(true);
  });

  test.each([
    ["sales--bot-", "const salesBot = defineAgent({"],
    ["2nd-bot", undefined],
    ["ab", undefined],
  ])("agent id %s", async (agentId, snippet) => {
    writeFileSync(join(cwd, "lobu.config.ts"), "export default {};\n");
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line) => {
      lines.push(String(line));
    });
    const error = spyOn(console, "error").mockImplementation(() => undefined);
    const exit = spyOn(process, "exit").mockImplementation(() => {
      throw new Error("exit");
    });
    try {
      const run = agentScaffoldCommand(agentId, { cwd });
      if (snippet) {
        await run;
        expect(lines.join("\n")).toContain(snippet);
      } else {
        // The server would refuse this id.
        await expect(run).rejects.toThrow("exit");
        expect(existsSync(join(cwd, "agents"))).toBe(false);
      }
    } finally {
      log.mockRestore();
      error.mockRestore();
      exit.mockRestore();
    }
  });

  test("escapes quotes in --name so the printed snippet stays valid TS", async () => {
    writeFileSync(
      join(cwd, "lobu.config.ts"),
      'import { defineConfig } from "@lobu/cli/config";\nexport default defineConfig({ agents: [] });\n'
    );
    const logs: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.join(" "));
    };
    try {
      await agentScaffoldCommand("quoty", { cwd, name: 'Sales "Bot" v2' });
    } finally {
      console.log = original;
    }
    expect(logs.join("\n")).toContain('name: "Sales \\"Bot\\" v2"');
  });
});

describe("retired browser commands", () => {
  test("help exposes the supported commands without CDP capture or local execution", () => {
    const cliEntry = join(import.meta.dir, "..", "..", "bin", "lobu.js");
    for (const command of ["memory", "connector"]) {
      const result = Bun.spawnSync({
        cmd: [process.execPath, cliEntry, command, "--help"],
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
      const output = new TextDecoder().decode(result.stdout);
      expect(output).not.toContain("browser-auth");
      expect(output).not.toContain("remote-debug");
      expect(output).not.toContain("run [connector_key]");
    }
  });
});
