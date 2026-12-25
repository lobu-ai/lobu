import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seedMemoryWorkspace } from "./seed-cmd.js";

const calls: Array<Record<string, unknown>> = [];
let dir: string;
let server: ReturnType<typeof Bun.serve>;

beforeEach(() => {
  calls.length = 0;
  dir = mkdtempSync(join(import.meta.dir, "seed-"));
  server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      calls.push((await request.json()) as Record<string, unknown>);
      return Response.json({});
    },
  });
  process.env.LOBU_API_TOKEN = "synthetic-token";
  process.env.LOBU_MEMORY_URL = `http://127.0.0.1:${server.port}/mcp`;
  spyOn(process.stdout, "write").mockReturnValue(true);
});

afterEach(() => {
  delete process.env.LOBU_API_TOKEN;
  delete process.env.LOBU_MEMORY_URL;
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

test("a seeded type carries everything its definition declares", async () => {
  mkdirSync(join(dir, "rules"));
  writeFileSync(
    join(dir, "rules", "invoice.ts"),
    `export default (row) => row.deny("nope");\n`
  );
  writeFileSync(
    join(dir, "lobu.config.ts"),
    `import { defineConfig, defineEntityType, defineRelationshipType, rulesFromFile } from "@lobu/cli/config";
const invoice = defineEntityType({
  key: "invoice",
  properties: { number: { type: "string" } },
  required: ["number"],
  eventKinds: { paid: { description: "Paid" } },
  rules: rulesFromFile("./rules/invoice.ts"),
});
export default defineConfig({
  org: "acme",
  agents: [],
  entities: [invoice],
  relationships: [defineRelationshipType({ key: "same_as", purpose: "identity" })],
});
`
  );

  await seedMemoryWorkspace({ path: dir });

  expect(calls.find((call) => call.schema_type === "entity_type")).toEqual({
    schema_type: "entity_type",
    action: "create",
    slug: "invoice",
    metadata_schema: {
      type: "object",
      properties: { number: { type: "string" } },
      required: ["number"],
    },
    event_kinds: { paid: { description: "Paid" } },
    rules_source: expect.stringContaining(`row.deny("nope")`),
  });
  expect(
    calls.find((call) => call.schema_type === "relationship_type")
  ).toMatchObject({ slug: "same_as", purpose: "identity" });
});
