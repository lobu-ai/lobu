import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildDeploymentManifest, computeManifestHash } from "../deployment.js";
import { loadDesiredStateFromConfig } from "../desired-state.js";

// Fixtures live under the worktree (next to this test) so that the externalized
// `@lobu/cli/config` import in the generated bundle resolves from node_modules.
describe("loadDesiredStateFromConfig", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  test("bundles + imports lobu.config.ts and maps it to DesiredState", async () => {
    dir = mkdtempSync(join(import.meta.dir, "fixture-"));
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineAgent, defineConfig, defineEntityType } from "@lobu/cli/config";`,
        `const person = defineEntityType({ key: "person" });`,
        `export default defineConfig({`,
        `  org: "test-org",`,
        `  agents: [defineAgent({ id: "crm" })],`,
        `  entities: [person],`,
        `});`,
        ``,
      ].join("\n")
    );

    const { state, configPath } = await loadDesiredStateFromConfig({
      cwd: dir,
    });
    expect(configPath).toContain("lobu.config.ts");
    expect(state.memory).toEqual({ org: "test-org" });
    expect(state.agents[0]?.metadata.agentId).toBe("crm");
    expect(state.memorySchema.entityTypes[0]?.slug).toBe("person");
  });

  test("records the same deployment from two checkouts, without their paths", async () => {
    dir = mkdtempSync(join(import.meta.dir, "checkouts-"));
    const states = [];
    for (const checkout of ["one", "two"]) {
      const cwd = join(dir, checkout);
      mkdirSync(cwd);
      writeFileSync(
        join(cwd, "code.ts"),
        `import { ConnectorRuntime } from "@lobu/connector-sdk";
export default class Code extends ConnectorRuntime {
  definition = { key: "code", name: "Code", version: "1.0.0" };
}
`
      );
      writeFileSync(
        join(cwd, "pipeline.tsx"),
        `import { defineView } from "@lobu/views";
export const view = defineView({ key: "pipeline", attach: [] });
export default function Pipeline() { return <p />; }
`
      );
      writeFileSync(
        join(cwd, "lobu.config.ts"),
        `import { connectorFromFile, defineAgent, defineAutomation, defineConfig, defineEntityType, reactionFromFile, rulesFromFile, viewFromFile } from "@lobu/cli/config";
const crm = defineAgent({ id: "crm" });
export default defineConfig({
  agents: [crm],
  connectors: [connectorFromFile("./code.ts")],
  entities: [defineEntityType({ key: "invoice", rules: rulesFromFile("./code.ts") })],
  automations: [defineAutomation({ agent: crm, slug: "daily", prompt: "p", reaction: reactionFromFile("./code.ts") })],
  views: [viewFromFile("./pipeline.tsx")],
});
`
      );
      states.push((await loadDesiredStateFromConfig({ cwd })).state);
    }
    expect(computeManifestHash(states[0]!)).toBe(
      computeManifestHash(states[1]!)
    );
    expect(
      JSON.stringify(buildDeploymentManifest(states[0]!, {}))
    ).not.toContain(dir);
  });

  test("rejects when no lobu.config.ts is present", async () => {
    dir = mkdtempSync(join(import.meta.dir, "empty-"));
    await expect(loadDesiredStateFromConfig({ cwd: dir })).rejects.toThrow(
      /No lobu\.config\.ts/
    );
  });

  test("rejects a config whose default export is not defineConfig()", async () => {
    dir = mkdtempSync(join(import.meta.dir, "bad-"));
    writeFileSync(
      join(dir, "lobu.config.ts"),
      `export default { nope: true };\n`
    );
    await expect(loadDesiredStateFromConfig({ cwd: dir })).rejects.toThrow(
      /defineConfig/
    );
  });

  test("ships a connectorFromFile source referenced by a connection", async () => {
    dir = mkdtempSync(join(import.meta.dir, "connector-"));
    writeFileSync(
      join(dir, "weather.connector.ts"),
      [
        `import { defineConnector } from "@lobu/connector-sdk/define-connector";`,
        `export default defineConnector({`,
        `  key: "weather",`,
        `  feeds: { current: { sync: async () => [] } },`,
        `});`,
        ``,
      ].join("\n")
    );
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { connectorFromFile, defineAgent, defineConfig, defineConnection } from "@lobu/cli/config";`,
        `export default defineConfig({`,
        `  agents: [defineAgent({ id: "crm" })],`,
        `  connectors: [connectorFromFile("./weather.connector.ts")],`,
        `  connections: [defineConnection({ slug: "weather", connector: "weather" })],`,
        `});`,
        ``,
      ].join("\n")
    );

    const { state } = await loadDesiredStateFromConfig({ cwd: dir });
    expect(state.connectors.definitions).toHaveLength(1);
    const def = state.connectors.definitions[0];
    expect(def?.key).toBeNull();
    expect(def?.sourceFile).toBe("weather.connector.ts");
    expect(def?.sourcePath).toContain("weather.connector.ts");
    expect(def?.sourceCode).toContain("defineConnector");
    // The connection references the connector by key; the server resolves the
    // null key when it compiles the shipped source.
    expect(state.connectors.connections[0]?.connector).toBe("weather");
  });

  test("--only agents skips connector definitions", async () => {
    dir = mkdtempSync(join(import.meta.dir, "only-"));
    writeFileSync(
      join(dir, "weather.connector.ts"),
      [
        `import { defineConnector } from "@lobu/connector-sdk/define-connector";`,
        `export default defineConnector({ key: "weather", feeds: { current: { sync: async () => [] } } });`,
        ``,
      ].join("\n")
    );
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { connectorFromFile, defineAgent, defineConfig } from "@lobu/cli/config";`,
        `export default defineConfig({`,
        `  agents: [defineAgent({ id: "crm" })],`,
        `  connectors: [connectorFromFile("./weather.connector.ts")],`,
        `});`,
        ``,
      ].join("\n")
    );

    const { state } = await loadDesiredStateFromConfig({
      cwd: dir,
      only: "agents",
    });
    expect(state.connectors.definitions).toHaveLength(0);
  });

  test("connector definitions are sorted by sourceFile", async () => {
    dir = mkdtempSync(join(import.meta.dir, "multi-"));
    const src = `import { defineConnector } from "@lobu/connector-sdk/define-connector";\nexport default defineConnector({ key: "x", feeds: {} });\n`;
    writeFileSync(join(dir, "beta.connector.ts"), src);
    writeFileSync(join(dir, "alpha.connector.ts"), src);
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { connectorFromFile, defineAgent, defineConfig } from "@lobu/cli/config";`,
        `export default defineConfig({`,
        `  agents: [defineAgent({ id: "crm" })],`,
        `  connectors: [`,
        `    connectorFromFile("./beta.connector.ts"),`,
        `    connectorFromFile("./alpha.connector.ts"),`,
        `  ],`,
        `});`,
        ``,
      ].join("\n")
    );

    const { state } = await loadDesiredStateFromConfig({ cwd: dir });
    expect(state.connectors.definitions.map((d) => d.sourceFile)).toEqual([
      "alpha.connector.ts",
      "beta.connector.ts",
    ]);
  });

  test("connectorFromFile with a missing file fails clearly", async () => {
    dir = mkdtempSync(join(import.meta.dir, "missingconn-"));
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { connectorFromFile, defineAgent, defineConfig } from "@lobu/cli/config";`,
        `export default defineConfig({`,
        `  agents: [defineAgent({ id: "crm" })],`,
        `  connectors: [connectorFromFile("./nope.connector.ts")],`,
        `});`,
        ``,
      ].join("\n")
    );
    await expect(loadDesiredStateFromConfig({ cwd: dir })).rejects.toThrow(
      /connectorFromFile.*does not exist/
    );
  });

  test("connectorFromFile rejects a path escaping the config dir", async () => {
    dir = mkdtempSync(join(import.meta.dir, "escconn-"));
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { connectorFromFile, defineAgent, defineConfig } from "@lobu/cli/config";`,
        `export default defineConfig({`,
        `  agents: [defineAgent({ id: "crm" })],`,
        `  connectors: [connectorFromFile("../evil.connector.ts")],`,
        `});`,
        ``,
      ].join("\n")
    );
    await expect(loadDesiredStateFromConfig({ cwd: dir })).rejects.toThrow(
      /must not contain `\.\.`|resolves outside/
    );
  });

  test("loads agent-dir markdown; a declared file skill becomes a library skill of that agent", async () => {
    dir = mkdtempSync(join(import.meta.dir, "agentdir-"));
    const agentDir = join(dir, "agents", "crm");
    mkdirSync(join(agentDir, "skills", "crm-ops"), { recursive: true });
    writeFileSync(join(agentDir, "SOUL.md"), "You are the CRM agent.\n");
    writeFileSync(join(agentDir, "IDENTITY.md"), "CRM identity.\n");
    writeFileSync(
      join(agentDir, "skills", "crm-ops", "SKILL.md"),
      [
        `---`,
        `name: crm-ops`,
        `nixPackages: ["jq"]`,
        `---`,
        `Use the CRM API.`,
        ``,
      ].join("\n")
    );
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineAgent, defineConfig, skillFromFile } from "@lobu/cli/config";`,
        `export default defineConfig({`,
        `  agents: [`,
        `    defineAgent({`,
        `      id: "crm",`,
        `      network: { allowed: ["github.com"] },`,
        `      skills: [skillFromFile("./agents/crm/skills/crm-ops")],`,
        `    }),`,
        `  ],`,
        `});`,
        ``,
      ].join("\n")
    );

    const { state, warnings } = await loadDesiredStateFromConfig({ cwd: dir });
    const settings = state.agents[0]?.settings;
    expect(settings?.soulMd).toBe("You are the CRM agent.");
    expect(settings?.identityMd).toBe("CRM identity.");
    // Skills live in the workspace library, never in agent settings.
    expect(settings).not.toHaveProperty("skillsConfig");
    expect(warnings).toEqual([]);
    expect(state.skills).toEqual([
      {
        name: "crm-ops",
        description: "Use the CRM API.",
        content: "Use the CRM API.",
        agents: ["crm"],
      },
    ]);
    // Skills contribute no network — only the agent's domains remain.
    expect(settings?.networkConfig?.allowedDomains).toEqual(["github.com"]);
    // A legacy `nixPackages:` frontmatter key is tolerated but ignored.
    expect(settings?.nixConfig).toBeUndefined();
  });

  test("an inline defineSkill carries content with no files", async () => {
    dir = mkdtempSync(join(import.meta.dir, "inline-"));
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineAgent, defineConfig, defineSkill } from "@lobu/cli/config";`,
        `const greet = defineSkill({`,
        `  name: "greet",`,
        `  description: "Greet someone.",`,
        `  content: "Generate a warm greeting.",`,
        `});`,
        `export default defineConfig({`,
        `  agents: [defineAgent({ id: "a", skills: [greet] })],`,
        `});`,
        ``,
      ].join("\n")
    );

    const { state, warnings } = await loadDesiredStateFromConfig({ cwd: dir });
    expect(state.agents[0]?.settings).not.toHaveProperty("skillsConfig");
    expect(warnings).toEqual([]);
    expect(state.skills).toEqual([
      {
        name: "greet",
        description: "Greet someone.",
        content: "Generate a warm greeting.",
        agents: ["a"],
      },
    ]);
    // A memory-only run reconciles no skills at all.
    const memoryOnly = await loadDesiredStateFromConfig({
      cwd: dir,
      only: "memory",
    });
    expect(memoryOnly.state.skills).toBeUndefined();
  });

  test("two agents: custom + default dirs keep index alignment", async () => {
    dir = mkdtempSync(join(import.meta.dir, "multiagent-"));
    // Agent "a" uses a custom dir; agent "b" uses the default ./agents/b.
    mkdirSync(join(dir, "custom-a"), { recursive: true });
    mkdirSync(join(dir, "agents", "b"), { recursive: true });
    writeFileSync(join(dir, "custom-a", "SOUL.md"), "Agent A soul.\n");
    writeFileSync(join(dir, "agents", "b", "SOUL.md"), "Agent B soul.\n");
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineAgent, defineConfig } from "@lobu/cli/config";`,
        `export default defineConfig({`,
        `  agents: [`,
        `    defineAgent({ id: "a", dir: "./custom-a" }),`,
        `    defineAgent({ id: "b" }),`,
        `  ],`,
        `});`,
        ``,
      ].join("\n")
    );

    const { state } = await loadDesiredStateFromConfig({ cwd: dir });
    // Index alignment: agents[0]=a (custom dir), agents[1]=b (default dir).
    expect(state.agents[0]?.metadata.agentId).toBe("a");
    expect(state.agents[0]?.settings.soulMd).toBe("Agent A soul.");
    expect(state.agents[1]?.metadata.agentId).toBe("b");
    expect(state.agents[1]?.settings.soulMd).toBe("Agent B soul.");
  });

  test("a skill shared by two agents via skillFromFile is one library skill of both", async () => {
    dir = mkdtempSync(join(import.meta.dir, "shared-"));
    mkdirSync(join(dir, "skills", "shared"), { recursive: true });
    writeFileSync(
      join(dir, "skills", "shared", "SKILL.md"),
      "---\nname: shared\n---\nShared.\n"
    );
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineAgent, defineConfig, skillFromFile } from "@lobu/cli/config";`,
        `const shared = skillFromFile("./skills/shared");`,
        `export default defineConfig({`,
        `  agents: [`,
        `    defineAgent({ id: "a", skills: [shared] }),`,
        `    defineAgent({ id: "b", skills: [shared] }),`,
        `  ],`,
        `});`,
        ``,
      ].join("\n")
    );

    const { state } = await loadDesiredStateFromConfig({ cwd: dir });
    expect(state.skills).toEqual([
      {
        name: "shared",
        description: "Shared.",
        content: "Shared.",
        agents: ["a", "b"],
      },
    ]);
  });

  test("rejects one skill name declared with different text by two agents", async () => {
    dir = mkdtempSync(join(import.meta.dir, "conflict-"));
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineAgent, defineConfig, defineSkill } from "@lobu/cli/config";`,
        `export default defineConfig({`,
        `  agents: [`,
        `    defineAgent({ id: "a", skills: [defineSkill({ name: "ops", content: "one" })] }),`,
        `    defineAgent({ id: "b", skills: [defineSkill({ name: "ops", content: "two" })] }),`,
        `  ],`,
        `});`,
        ``,
      ].join("\n")
    );
    await expect(loadDesiredStateFromConfig({ cwd: dir })).rejects.toThrow(
      /Skill "ops" is declared by agents "a" and "b" with different text/
    );
  });

  test("rejects duplicate skill names within an agent", async () => {
    dir = mkdtempSync(join(import.meta.dir, "dup-"));
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineAgent, defineConfig, defineSkill } from "@lobu/cli/config";`,
        `export default defineConfig({`,
        `  agents: [defineAgent({ id: "a", skills: [`,
        `    defineSkill({ name: "ops", content: "one" }),`,
        `    defineSkill({ name: "ops", content: "two" }),`,
        `  ] })],`,
        `});`,
        ``,
      ].join("\n")
    );
    await expect(loadDesiredStateFromConfig({ cwd: dir })).rejects.toThrow(
      /duplicate skill "ops"/
    );
  });

  test("skillFromFile with a missing SKILL.md fails clearly", async () => {
    dir = mkdtempSync(join(import.meta.dir, "missing-"));
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineAgent, defineConfig, skillFromFile } from "@lobu/cli/config";`,
        `export default defineConfig({`,
        `  agents: [defineAgent({ id: "a", skills: [skillFromFile("./nope")] })],`,
        `});`,
        ``,
      ].join("\n")
    );
    await expect(loadDesiredStateFromConfig({ cwd: dir })).rejects.toThrow(
      /no SKILL\.md found/
    );
  });

  test("loads a code module without importing or executing the job", async () => {
    dir = mkdtempSync(join(import.meta.dir, "script-"));
    const source =
      'throw new Error("must not execute at apply time"); export default async () => ({ ok: true });';
    writeFileSync(join(dir, "job.ts"), source);
    writeFileSync(
      join(dir, "lobu.config.ts"),
      `
      import { defineAgent, defineConfig, defineAutomation, reactionFromFile } from "@lobu/cli/config";
      const agent = defineAgent({ id: "script-owner" });
      export default defineConfig({ agents: [agent], automations: [defineAutomation({
        agent, slug: "script-job", reaction: reactionFromFile("./job.ts")
      })] });
    `
    );
    const { state } = await loadDesiredStateFromConfig({ cwd: dir });
    expect(state.automations[0]?.reactionScript?.sourceCode).toBe(source);
    expect(state.automations[0]?.prompt).toBe("");
  });

  test("rejects a malformed script executor with actionable guidance", async () => {
    dir = mkdtempSync(join(import.meta.dir, "badscript-"));
    writeFileSync(
      join(dir, "lobu.config.ts"),
      `
      import { defineAgent, defineConfig, defineAutomation } from "@lobu/cli/config";
      const agent = defineAgent({ id: "script-owner" });
      export default defineConfig({ agents: [agent], automations: [defineAutomation({
        agent, slug: "script-job", executor: null
      })] });
    `
    );
    await expect(loadDesiredStateFromConfig({ cwd: dir })).rejects.toThrow(
      /executor is retired/
    );
  });

  test("loads an explicit module removal with agent instructions", async () => {
    dir = mkdtempSync(join(import.meta.dir, "reaction-null-"));
    writeFileSync(join(dir, "job.ts"), "export default async () => ({});\n");
    writeFileSync(
      join(dir, "lobu.config.ts"),
      `
      import { defineAgent, defineConfig, defineAutomation, reactionFromFile } from "@lobu/cli/config";
      const agent = defineAgent({ id: "script-owner" });
      export default defineConfig({ agents: [agent], automations: [defineAutomation({
        agent, slug: "script-job", prompt: "Summarize.", reaction: null
      })] });
    `
    );
    const { state } = await loadDesiredStateFromConfig({ cwd: dir });
    expect(state.automations[0]?.reactionScript).toBeNull();
  });

  test("rejects an explicit reaction removal with no other instruction source", async () => {
    dir = mkdtempSync(join(import.meta.dir, "reaction-null-bare-"));
    writeFileSync(
      join(dir, "lobu.config.ts"),
      `
      import { defineAgent, defineConfig, defineAutomation } from "@lobu/cli/config";
      const agent = defineAgent({ id: "script-owner" });
      export default defineConfig({ agents: [agent], automations: [defineAutomation({
        agent, slug: "script-job", reaction: null
      })] });
    `
    );
    await expect(loadDesiredStateFromConfig({ cwd: dir })).rejects.toThrow(
      /needs instructions/
    );
  });

  test("loads an automation reaction script (raw source) referenced by path", async () => {
    dir = mkdtempSync(join(import.meta.dir, "reaction-"));
    mkdirSync(join(dir, "reactions"));
    writeFileSync(
      join(dir, "reactions", "health.reaction.ts"),
      [
        `import type { ReactionContext, ReactionClient } from "@lobu/connector-sdk";`,
        `export default async (ctx: ReactionContext, client: ReactionClient) => {`,
        `  await client.knowledge.save({ content: "ok", semantic_type: "digest" });`,
        `};`,
        ``,
      ].join("\n")
    );
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineAgent, defineConfig, defineAutomation, defineSkill, reactionFromFile } from "@lobu/cli/config";`,
        `const crm = defineAgent({ id: "crm", skills: [defineSkill({ name: "s", content: "p" })] });`,
        `export default defineConfig({`,
        `  agents: [crm],`,
        `  automations: [defineAutomation({`,
        `    agent: crm, slug: "health", skills: ["s"],`,
        `    reaction: reactionFromFile("./reactions/health.reaction.ts"),`,
        `  })],`,
        `});`,
        ``,
      ].join("\n")
    );

    const { state } = await loadDesiredStateFromConfig({ cwd: dir });
    const rs = state.automations[0]?.reactionScript;
    expect(rs?.sourceCode).toContain("client.knowledge.save");
  });

  describe("local source files with imports", () => {
    const project = (files: Record<string, string>) => {
      dir = mkdtempSync(join(import.meta.dir, "imports-"));
      for (const [path, contents] of Object.entries({
        "lobu.config.ts": [
          `import { defineAgent, defineConfig, defineAutomation, defineEntityType, reactionFromFile, rulesFromFile } from "@lobu/cli/config";`,
          `const a = defineAgent({ id: "a" });`,
          `export default defineConfig({ agents: [a],`,
          `  entities: [defineEntityType({ key: "invoice", rules: rulesFromFile("./rules/invoice.ts") })],`,
          `  automations: [defineAutomation({ agent: a, slug: "w", prompt: "p", reaction: reactionFromFile("./jobs/rank.ts") })],`,
          `});`,
          ``,
        ].join("\n"),
        "jobs/rank.ts": `export default async () => {};\n`,
        "rules/invoice.ts": `export default () => {};\n`,
        ...files,
      })) {
        mkdirSync(join(dir, "app", path, ".."), { recursive: true });
        writeFileSync(join(dir, "app", path), contents);
      }
      // A real neighbour, so an escape is refused rather than merely missing.
      writeFileSync(join(dir, "outside.ts"), `export default "private";`);
      return join(dir, "app");
    };
    const load = async (cwd: string) => {
      const { state } = await loadDesiredStateFromConfig({ cwd });
      return {
        reaction: state.automations[0]?.reactionScript?.sourceCode ?? "",
        rules: state.memorySchema.entityTypes[0]?.rulesSource?.sourceCode ?? "",
      };
    };
    /** Run shipped source the way the server receives it: one file, no project. */
    const run = async (source: string) => {
      const file = join(dir as string, `shipped-${Bun.hash(source)}.mjs`);
      writeFileSync(file, source);
      return import(file);
    };

    test("ships one file that runs without the project, for reactions and write rules", async () => {
      const shipped = await load(
        project({
          "jobs/rank.ts": [
            `import { rank } from "../shared/rank";`,
            `import { label } from "@acme/tasks";`,
            `export const prepare = async () => ({ rows: [{ n: 1 }] });`,
            `export default async () => rank([3, 1, 2]).map(label);`,
          ].join("\n"),
          "rules/invoice.ts": [
            `import { closed } from "../shared/status.ts";`,
            `export default (row: { status: string }) => closed.includes(row.status);`,
          ].join("\n"),
          "shared/rank.ts": `export const rank = (xs: number[]) => [...xs].sort((a, b) => a - b);`,
          "shared/status.ts": `export const closed = ["done", "dismissed"];`,
          "node_modules/@acme/tasks/package.json": `{"name":"@acme/tasks","version":"1.0.0","type":"module","main":"index.ts"}`,
          "node_modules/@acme/tasks/index.ts": `export const label = (n: number): string => \`görev \${n}\`;`,
        })
      );
      const job = await run(shipped.reaction);
      expect(await job.default()).toEqual(["görev 1", "görev 2", "görev 3"]);
      expect(await job.prepare()).toEqual({ rows: [{ n: 1 }] });
      expect((await run(shipped.rules)).default({ status: "done" })).toBe(true);
      expect(shipped.reaction).not.toContain(dir);
      expect(shipped.reaction).not.toContain(process.env.HOME);
    });

    test("ships a file unchanged when only types or server-provided modules are imported", async () => {
      const source = [
        `// kept: this file has nothing to merge`,
        `import { ReactionContext } from "@lobu/connector-sdk";`,
        `import { z } from "npm:not-installed-here@1.0.0";`,
        `import { only } from "installed-on-the-server";`,
        `import type { Row } from "../shared/types";`,
        `export default async (ctx: ReactionContext, row: Row) => z(only(row));`,
        ``,
      ].join("\n");
      const shipped = await load(
        project({
          "jobs/rank.ts": source,
          "shared/types.ts": `export interface Row { n: number }`,
        })
      );
      expect(shipped.reaction).toBe(source);
    });

    test("keeps server-provided imports when it merges a file", async () => {
      const { reaction } = await load(
        project({
          "jobs/rank.ts": `import { sdk } from "@lobu/connector-sdk";\nimport { n } from "./n";\nexport default async () => sdk(n);`,
          "jobs/n.ts": `import { x } from "npm:not-installed-here@1.0.0";\nexport const n = x(1);`,
        })
      );
      expect(reaction).toContain(`from "@lobu/connector-sdk"`);
      expect(reaction).toContain(`from "npm:not-installed-here@1.0.0"`);
      expect(reaction).not.toContain(`from "./n"`);
    });

    test.each([
      ["../../outside", /leaves the project: .* \(jobs\/rank\.ts:1\)$/],
      ["/etc/hosts", /leaves the project: .* \(jobs\/rank\.ts:1\)$/],
      ["./missing", /Could not resolve "\.\/missing" \(jobs\/rank\.ts:1\)$/],
    ])("rejects an import of %s", async (specifier, message) => {
      await expect(
        load(
          project({
            "jobs/rank.ts": `import x from ${JSON.stringify(specifier)};\nexport default async () => x;`,
          })
        )
      ).rejects.toThrow(message);
    });

    test("applies the size cap after merging", async () => {
      await expect(
        load(
          project({
            "rules/invoice.ts": `import { big } from "./big";\nexport default () => big;`,
            "rules/big.ts": `export const big = "${"x".repeat(33 * 1024)}";`,
          })
        )
      ).rejects.toThrow(/`rules` exceeds the 32768-byte cap/);
    });
  });

  test("rejects a reaction path that escapes the config dir or is missing", async () => {
    const write = (reaction: string) => {
      dir = mkdtempSync(join(import.meta.dir, "badreaction-"));
      writeFileSync(
        join(dir, "lobu.config.ts"),
        [
          `import { defineAgent, defineConfig, defineAutomation, defineSkill, reactionFromFile } from "@lobu/cli/config";`,
          `const crm = defineAgent({ id: "crm", skills: [defineSkill({ name: "s", content: "p" })] });`,
          `export default defineConfig({ agents: [crm], automations: [defineAutomation({`,
          `  agent: crm, slug: "w", skills: ["s"], reaction: reactionFromFile(${JSON.stringify(reaction)}),`,
          `})] });`,
          ``,
        ].join("\n")
      );
      return loadDesiredStateFromConfig({ cwd: dir });
    };
    await expect(write("../escape.reaction.ts")).rejects.toThrow(/\.\./);
    rmSync(dir, { recursive: true, force: true });
    await expect(write("/abs/path.reaction.ts")).rejects.toThrow(
      /relative POSIX path/
    );
    rmSync(dir, { recursive: true, force: true });
    await expect(write("./missing.reaction.ts")).rejects.toThrow(
      /does not exist/
    );
    rmSync(dir, { recursive: true, force: true });
    // Present-but-empty must be rejected (not silently skipped) — parity with
    // parseAutomation, which validates whenever the field is present.
    await expect(write("")).rejects.toThrow(/sibling \.ts file/);
    rmSync(dir, { recursive: true, force: true });
    await expect(write("./notes.md")).rejects.toThrow(/must end in `\.ts`/);
  });

  test("rejects a bare-string reaction with a clear reactionFromFile message", async () => {
    // jiti evaluates the config without typechecking, so a stale
    // `reaction: "./x.reaction.ts"` string slips through. It must fail with
    // guidance to use reactionFromFile(), not a downstream TypeError.
    dir = mkdtempSync(join(import.meta.dir, "strreaction-"));
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineAgent, defineConfig, defineAutomation, defineSkill } from "@lobu/cli/config";`,
        `const crm = defineAgent({ id: "crm", skills: [defineSkill({ name: "s", content: "p" })] });`,
        `export default defineConfig({ agents: [crm], automations: [defineAutomation({`,
        `  agent: crm, slug: "w", skills: ["s"], reaction: "./reactions/x.reaction.ts",`,
        `})] });`,
        ``,
      ].join("\n")
    );
    await expect(loadDesiredStateFromConfig({ cwd: dir })).rejects.toThrow(
      /reactionFromFile/
    );
  });

  test("attaches the reaction to the right automation when only one of several has one", async () => {
    dir = mkdtempSync(join(import.meta.dir, "reactionidx-"));
    mkdirSync(join(dir, "reactions"));
    writeFileSync(
      join(dir, "reactions", "second.reaction.ts"),
      `export default async () => {};\n`
    );
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineAgent, defineConfig, defineAutomation, defineSkill, reactionFromFile } from "@lobu/cli/config";`,
        `const a = defineAgent({ id: "a", skills: [defineSkill({ name: "s", content: "p" })] });`,
        `export default defineConfig({ agents: [a], automations: [`,
        `  defineAutomation({ agent: a, slug: "first", skills: ["s"] }),`,
        `  defineAutomation({ agent: a, slug: "second", skills: ["s"], reaction: reactionFromFile("./reactions/second.reaction.ts") }),`,
        `] });`,
        ``,
      ].join("\n")
    );

    const { state } = await loadDesiredStateFromConfig({ cwd: dir });
    expect(state.automations[0]?.slug).toBe("first");
    expect(state.automations[0]?.reactionScript).toBeUndefined();
    expect(state.automations[1]?.slug).toBe("second");
    expect(state.automations[1]?.reactionScript).toBeDefined();
  });

  test("carries Automation skills[] as ordered library names, leaving prompt alone", async () => {
    dir = mkdtempSync(join(import.meta.dir, "compile-"));
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineAgent, defineConfig, defineAutomation } from "@lobu/cli/config";`,
        `const a = defineAgent({ id: "a" });`,
        `export default defineConfig({ agents: [a], automations: [`,
        `  defineAutomation({ agent: a, slug: "w", prompt: "Do the thing.", skills: ["style", "triage"] }),`,
        `  defineAutomation({ agent: a, slug: "skills-only", skills: ["triage"] }),`,
        `] });`,
        ``,
      ].join("\n")
    );
    // The names need not be declared in config: they name workspace library
    // skills, and the server resolves and freezes them when the version saves.
    const { state } = await loadDesiredStateFromConfig({ cwd: dir });
    expect(state.automations[0]?.skills).toEqual(["style", "triage"]);
    expect(state.automations[0]?.prompt).toBe("Do the thing.");
    // A skills-only Automation keeps an empty prompt rather than skill text.
    expect(state.automations[1]?.prompt).toBe("");
    expect(state.automations[1]?.skills).toEqual(["triage"]);
  });

  test.each([
    ["rubric", true],
    ["x".repeat(64), true],
    ["x".repeat(65), false],
    ["Deploy Helper", false],
    ["rubric.v2", false],
    ["unsafe/name", false],
  ] as const)("preflights Automation skill names against the library grammar: %s", async (name, ok) => {
    dir = mkdtempSync(join(import.meta.dir, "skill-name-"));
    writeFileSync(
      join(dir, "lobu.config.ts"),
      `
import { defineAgent, defineConfig, defineAutomation } from "@lobu/cli/config";
const a = defineAgent({ id: "a" });
export default defineConfig({ agents: [a], automations: [defineAutomation({ agent: a, slug: "w", skills: [${JSON.stringify(name)}] })] });
`
    );
    const load = loadDesiredStateFromConfig({ cwd: dir });
    if (ok) {
      expect((await load).state.automations[0]?.skills).toEqual([name]);
    } else {
      await expect(load).rejects.toThrow(/library skill names/);
    }
  });

  test("no connectors/ dir → no definitions", async () => {
    dir = mkdtempSync(join(import.meta.dir, "nodir-"));
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineAgent, defineConfig } from "@lobu/cli/config";`,
        `export default defineConfig({ agents: [defineAgent({ id: "crm" })] });`,
        ``,
      ].join("\n")
    );

    const { state } = await loadDesiredStateFromConfig({ cwd: dir });
    expect(state.connectors.definitions).toHaveLength(0);
  });

  test("reads entity write rules off disk as RAW source", async () => {
    dir = mkdtempSync(join(import.meta.dir, "rules-"));
    mkdirSync(join(dir, "rules"));
    writeFileSync(
      join(dir, "rules", "invoice.ts"),
      `export default (row) => { if (row.changed("status")) row.deny("nope"); };\n`
    );
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineConfig, defineEntityType, rulesFromFile } from "@lobu/cli/config";`,
        `export default defineConfig({ agents: [], entities: [`,
        `  defineEntityType({ key: "invoice", rules: rulesFromFile("./rules/invoice.ts") }),`,
        `] });`,
        ``,
      ].join("\n")
    );

    const { state } = await loadDesiredStateFromConfig({ cwd: dir });
    const type = state.memorySchema.entityTypes[0];
    expect(type?.slug).toBe("invoice");
    // RAW source, not a compiled artifact — the server owns compilation, so a
    // bundled blob arriving here would mean the CLI compiled it first.
    expect(type?.rulesSource?.sourceCode).toContain(`row.deny("nope")`);
    expect(type?.rulesSource?.sourceCode).toContain("export default");
  });

  test("attaches rules to the right entity type when only one of several has them", async () => {
    dir = mkdtempSync(join(import.meta.dir, "rulesidx-"));
    mkdirSync(join(dir, "rules"));
    writeFileSync(
      join(dir, "rules", "second.ts"),
      `export default () => {};\n`
    );
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineConfig, defineEntityType, rulesFromFile } from "@lobu/cli/config";`,
        `export default defineConfig({ agents: [], entities: [`,
        `  defineEntityType({ key: "first" }),`,
        `  defineEntityType({ key: "second", rules: rulesFromFile("./rules/second.ts") }),`,
        `  defineEntityType({ key: "third" }),`,
        `] });`,
        ``,
      ].join("\n")
    );

    // The attach step walks entities by INDEX against the mapped types, so an
    // off-by-one would silently rule-govern the wrong type — the failure mode
    // worth pinning, since both types would still apply cleanly.
    const { state } = await loadDesiredStateFromConfig({ cwd: dir });
    const types = state.memorySchema.entityTypes;
    expect(types.map((t) => t.slug)).toEqual(["first", "second", "third"]);
    expect(types[0]?.rulesSource).toBeUndefined();
    expect(types[1]?.rulesSource).toBeDefined();
    expect(types[2]?.rulesSource).toBeUndefined();
  });

  test("rejects a bare string path instead of rulesFromFile()", async () => {
    dir = mkdtempSync(join(import.meta.dir, "rulesbare-"));
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineConfig, defineEntityType } from "@lobu/cli/config";`,
        `export default defineConfig({ agents: [], entities: [`,
        `  defineEntityType({ key: "invoice", rules: "./rules/invoice.ts" }),`,
        `] });`,
        ``,
      ].join("\n")
    );

    // jiti evaluates the config without typechecking, so the type error does not
    // stop this — it would read `.path` off a string and ship `undefined`.
    await expect(loadDesiredStateFromConfig({ cwd: dir })).rejects.toThrow(
      /rulesFromFile/
    );
  });

  test("rejects a rules path that escapes the config directory", async () => {
    dir = mkdtempSync(join(import.meta.dir, "rulesesc-"));
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineConfig, defineEntityType, rulesFromFile } from "@lobu/cli/config";`,
        `export default defineConfig({ agents: [], entities: [`,
        `  defineEntityType({ key: "invoice", rules: rulesFromFile("../outside.ts") }),`,
        `] });`,
        ``,
      ].join("\n")
    );

    await expect(loadDesiredStateFromConfig({ cwd: dir })).rejects.toThrow(
      /\.\./
    );
  });

  test("reads a custom policy file off disk as RAW source, within the server's 16 KB cap", async () => {
    dir = mkdtempSync(join(import.meta.dir, "policy-"));
    mkdirSync(join(dir, "policies"));
    writeFileSync(
      join(dir, "policies", "bulk.ts"),
      `export default ({ call }) => call.input.mode === "bulk" ? { key: "bulk", max: 20, window: { seconds: 3600 } } : null;\n`
    );
    const config = (file: string) =>
      [
        `import { defineConfig, policyFromFile } from "@lobu/cli/config";`,
        `export default defineConfig({ agents: [], policies: [`,
        `  { key: "bulk", kind: "custom", targets: [{ operation: "hubspot::export_contacts" }],`,
        `    source: policyFromFile("./policies/${file}"), onExceed: "log" },`,
        `] });`,
        ``,
      ].join("\n");
    writeFileSync(join(dir, "lobu.config.ts"), config("bulk.ts"));
    const { state } = await loadDesiredStateFromConfig({ cwd: dir });
    expect(state.policies?.[0]?.wire).toMatchObject({
      policy: "custom",
      config: {},
      on_exceed: "log",
      config_key: "bulk",
      source: expect.stringContaining(`call.input.mode === "bulk"`),
    });
    // A second directory: the config loader caches a module by path.
    const big = mkdtempSync(join(import.meta.dir, "policybig-"));
    try {
      mkdirSync(join(big, "policies"));
      writeFileSync(
        join(big, "policies", "huge.ts"),
        `export default () => null;\n// ${"x".repeat(17 * 1024)}\n`
      );
      writeFileSync(join(big, "lobu.config.ts"), config("huge.ts"));
      await expect(loadDesiredStateFromConfig({ cwd: big })).rejects.toThrow(
        /source/
      );
    } finally {
      rmSync(big, { recursive: true, force: true });
    }
  });

  test("reads a rule's code condition file off disk as RAW source", async () => {
    dir = mkdtempSync(join(import.meta.dir, "policycode-"));
    mkdirSync(join(dir, "policies"));
    const source = `export default ({ conversation }) => !!conversation && conversation.operations.includes("crm::lookup");\n`;
    writeFileSync(join(dir, "policies", "after-lookup.ts"), source);
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineConfig, policyFromFile } from "@lobu/cli/config";`,
        `export default defineConfig({ agents: [], policies: [`,
        `  { key: "no-send", kind: "rule", connector: "gmail", operation: "send", mode: "block",`,
        `    when: [{ code: policyFromFile("./policies/after-lookup.ts") }] },`,
        `] });`,
        ``,
      ].join("\n")
    );
    const { state } = await loadDesiredStateFromConfig({ cwd: dir });
    expect(state.policies?.[0]?.wire).toMatchObject({
      operation_key: "gmail::send",
      effect: "deny",
      when: [{ code: source }],
    });
  });

  test("rejects a rules file over the size cap", async () => {
    dir = mkdtempSync(join(import.meta.dir, "rulesbig-"));
    mkdirSync(join(dir, "rules"));
    writeFileSync(
      join(dir, "rules", "huge.ts"),
      `export default () => {};\n// ${"x".repeat(33 * 1024)}\n`
    );
    writeFileSync(
      join(dir, "lobu.config.ts"),
      [
        `import { defineConfig, defineEntityType, rulesFromFile } from "@lobu/cli/config";`,
        `export default defineConfig({ agents: [], entities: [`,
        `  defineEntityType({ key: "invoice", rules: rulesFromFile("./rules/huge.ts") }),`,
        `] });`,
        ``,
      ].join("\n")
    );

    await expect(loadDesiredStateFromConfig({ cwd: dir })).rejects.toThrow();
  });
});
