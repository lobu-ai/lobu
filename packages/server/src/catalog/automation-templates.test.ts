import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ClientSDK } from "../sandbox/client-sdk";
import { runScript } from "../sandbox/run-script";
import { compileReactionScript, extractReactionInputSchema } from "../automations/reaction-executor";
import { AUTOMATION_CATALOG_TEMPLATES } from "./automation-templates";
import { validateTableQuery } from "../utils/table-schema";
import { computeStableKey } from "../utils/stable-keys";

const template = AUTOMATION_CATALOG_TEMPLATES.find((entry) => entry.id === "duplicate-identity");
if (!template) throw new Error("duplicate-identity Automation template is missing");
const reaction = String(template.detail.reaction_script);
const decision = (id: number) => ({ from_entity_id: id, to_entity_id: id + 1, relationship_type_slug: "same_record" });
const component = (id: number) => ({ component_id: id, candidate_count: 2, candidate_entity_ids: [id, id + 1], oversized: false, deferred_candidates: 0, decisions: [decision(id)] });

async function executeReaction(options: {
  entities?: Array<{ entity_type: string }>;
  discover?: (input: Record<string, unknown>) => unknown;
  link?: (input: Record<string, unknown>) => unknown;
} = {}) {
  const discoveries: Record<string, unknown>[] = [];
  const links: Record<string, unknown>[] = [];
  const logs: unknown[] = [];
  const sdk = {
    entities: {
      discoverDuplicates: async (input: Record<string, unknown>) => {
        discoveries.push(input);
        return options.discover?.(input) ?? { components: [], next_cursor: null };
      },
      link: async (input: Record<string, unknown>) => {
        links.push(input);
        return options.link?.(input) ?? { action: "link", relationship: { id: 1 } };
      },
    },
    log: (_message: string, data: unknown) => { logs.push(data); },
  } as unknown as ClientSDK;
  const result = await runScript({ source: reaction, sdk, context: { entities: options.entities ?? [{ entity_type: "contact-record" }] } });
  return { discoveries, links, logs, result };
}

describe("duplicate identity Automation template", () => {
  it("runs even when no source changed", () => {
    expect(template.detail.triggers).toEqual([expect.objectContaining({ skip_if_unchanged: false })]);
  });

  it("compiles with a small explanatory extraction contract", async () => {
    await expect(compileReactionScript(reaction)).resolves.toBeTruthy();
    expect((await extractReactionInputSchema(reaction))?.required).toEqual(["analysis_summary"]);
  });

  it("pages whole components and links only the server's root-pair proposals", async () => {
    const { discoveries, links, logs, result } = await executeReaction({
      discover: (input) => input.cursor ? { components: [component(3)], next_cursor: null } : { components: [component(1)], next_cursor: "page-2" },
    });
    expect(result.success).toBe(true);
    expect(discoveries).toEqual([
      { entity_type: "contact-record", limit: 100 },
      { entity_type: "contact-record", limit: 100, cursor: "page-2" },
    ]);
    expect(links).toEqual([decision(1), decision(3)]);
    expect(logs).toEqual([expect.objectContaining({ applied: 2, queued: 0, complete: true, next_cursor: null })]);
  });

  it("reports queued and suppressed outcomes without claiming applied links", async () => {
    const { links, logs, result } = await executeReaction({
      discover: () => ({ components: [component(1), component(3), { ...component(5), oversized: true, deferred_candidates: 27, decisions: [] }], next_cursor: null }),
      link: (input) => input.from_entity_id === 1 ? { approval_queued: true, approval_run_id: 7 } : { approval_suppressed: true },
    });
    expect(result.success).toBe(true);
    expect(links).toHaveLength(2);
    expect(logs).toEqual([expect.objectContaining({ applied: 0, queued: 1, suppressed: 1, oversized: 1, deferred_candidates: 27 })]);
  });

  it("stops below the SDK quota and exposes incomplete progress", async () => {
    const { discoveries, links, logs, result } = await executeReaction({
      discover: (input) => ({ components: Array.from({ length: Number(input.limit) }, (_, i) => component(i * 2 + 1)), next_cursor: "more" }),
    });
    expect(result.success).toBe(true);
    expect(discoveries).toHaveLength(2);
    expect(links).toHaveLength(197);
    expect(discoveries.length + links.length + logs.length).toBe(200);
    expect(logs).toEqual([expect.objectContaining({ complete: false, next_cursor: "more" })]);
  });

  it.each([{ entities: [] }, { entities: [{ entity_type: "a" }, { entity_type: "b" }] }, { entities: [{ entity_type: "$user" }] }])("rejects missing, mixed, or reserved type bindings before discovery: %j", async ({ entities }) => {
    const { discoveries, result } = await executeReaction({ entities });
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain("exactly one stored entity type");
    expect(result.error).toMatchObject({ name: "ValidationError", code: "VALIDATION", retryable: false });
    expect(discoveries).toEqual([]);
  });

  it("fails visibly for an unrecognized link receipt", async () => {
    const { result } = await executeReaction({ discover: () => ({ components: [component(1)], next_cursor: null }), link: () => ({}) });
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain("no applied, queued, or suppressed receipt");
  });
});

describe("folder distill Automation template", () => {
  const folder = AUTOMATION_CATALOG_TEMPLATES.find((entry) => entry.id === "folder-distill");

  it("runs on schedule even when no workspace events arrive", () => {
    expect(folder?.detail.triggers).toEqual([expect.objectContaining({ kind: "schedule", skip_if_unchanged: false })]);
  });

  it("loads prior notes through the query_sql column allowlist", () => {
    const sql =
      "SELECT id, metadata FROM events WHERE automation_id = <this Automation's id> AND metadata->>'automation_output' = 'files'";
    expect(String(folder?.detail.prompt)).toContain(sql);
    expect(validateTableQuery(sql.replace("<this Automation's id>", "42"))).toEqual({ valid: true, errors: [] });
  });

  it("accepts nested file paths longer than the stable-key component limit", () => {
    const path = `/notes/${"nested/".repeat(40)}file.md`;
    const metadata = { automation_id: 42, path, path_hash: createHash("sha256").update(path).digest("hex") };
    const outputs = folder?.detail.outputs as { files: { key: string[] } };
    expect(() => computeStableKey(metadata, outputs.files.key)).not.toThrow();
    expect(computeStableKey(metadata, outputs.files.key)).not.toBe(computeStableKey({ ...metadata, automation_id: 43 }, outputs.files.key));
  });
});
