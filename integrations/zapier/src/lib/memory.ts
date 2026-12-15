import type { ZObject } from "zapier-platform-core";
import { runScript } from "./mcp.js";

/** The built-in memory kinds (save_memory's contract). */
export const MEMORY_KINDS = [
  "note",
  "fact",
  "decision",
  "preference",
  "identity",
  "observation",
  "summary",
  "todo",
  "event",
] as const;

/** One memory as Zapier sees it: flat, with ISO dates. */
export type Memory = {
  id: number;
  title: string | null;
  content: string;
  kind: string | null;
  url: string | null;
  source_url: string | null;
  author: string | null;
  occurred_at: string | null;
  created_at: string | null;
};

type Row = Record<string, unknown>;

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** Lobu returns some timestamps as JS Date strings; Zapier wants ISO 8601. */
export function isoDate(value: unknown): string | null {
  if (typeof value !== "string" && !(value instanceof Date)) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toMemory(row: Row): Memory {
  return {
    id: Number(row.id),
    title: text(row.title),
    content: text(row.text_content) ?? text(row.payload_text) ?? "",
    kind: text(row.semantic_type),
    url: text(row.permalink),
    source_url: text(row.source_url),
    author: text(row.author_name),
    occurred_at: isoDate(row.occurred_at),
    created_at: isoDate(row.created_at),
  };
}

/**
 * Read whole memories by id in one call, in the order given. Ids that are
 * missing, or that this connection cannot see, are left out.
 */
export async function readMemories(
  z: ZObject,
  workspace: string,
  ids: number[]
): Promise<Memory[]> {
  if (ids.length === 0) return [];
  const result = await runScript<{ content?: Row[] }>(z, {
    tool: "query_sdk",
    title: "Read memories for Zapier",
    input: { workspace, ids },
    body: `  const ws = await client.org(input.workspace);
  const pending = new Set(input.ids);
  const content = [];
  let offset = 0;
  while (pending.size > 0) {
    // An id read returns each memory's whole edit history, oldest first, so
    // the requested version can sit on a later page.
    const result = await ws.knowledge.read({
      content_ids: input.ids, limit: 100, offset,
    });
    const rows = result.content ?? [];
    for (const row of rows) {
      if (!pending.delete(Number(row.id))) continue;
      // Only what Zapier outputs, with one copy of the text, to stay under
      // the script output cap. text_content repeats payload_text here.
      content.push({
        id: row.id,
        title: row.title,
        text_content: row.text_content ?? row.payload_text,
        semantic_type: row.semantic_type,
        permalink: row.permalink,
        source_url: row.source_url,
        author_name: row.author_name,
        occurred_at: row.occurred_at,
        created_at: row.created_at,
      });
    }
    if (!result.page?.has_more || rows.length === 0) break;
    offset += rows.length;
  }
  return { content };`,
  });
  const rows = new Map(
    (result?.content ?? []).map((row) => [Number(row.id), row] as const)
  );
  return ids.flatMap((id) => {
    const row = rows.get(id);
    return row ? [toMemory(row)] : [];
  });
}

/**
 * The newest saved memories, newest first, current versions only. Zapier
 * dedupes on the id, the stored event id. A saved memory never resyncs, so
 * the id is stable; editing one stores a new version under a new id, which
 * Zapier sees as a new memory. Connector rows, whose ids change on resync,
 * are left out.
 */
export async function listRecentMemories(
  z: ZObject,
  workspace: string,
  limit: number
): Promise<Memory[]> {
  // shortcut: the newest 50 by date, so a backdated save can miss the window,
  // and a workspace that accepts any kind polls only the built-in kinds,
  // upgrade when knowledge.read can list saved memories by stored order
  const ids = await runScript<number[]>(z, {
    tool: "query_sdk",
    title: "List recent memories for Zapier",
    input: { workspace, builtInKinds: MEMORY_KINDS, limit },
    body: `  const ws = await client.org(input.workspace);
  // The kinds save_memory accepts here, less three that would fill the page
  // with rows that aren't saved memories: an audit record per tool call (this
  // poll's included) and the change log, both without a connection, and
  // content, the kind connector sync stores an item under when it names
  // none. A workspace without a list accepts any kind, but an unfiltered
  // page fills with the same rows.
  const skipped = ["audit", "change", "content"];
  const { entity_type } = await ws.entitySchema.getType("$member");
  const registry = entity_type?.event_kinds;
  const kinds = registry
    ? Object.keys(registry).filter((kind) => !skipped.includes(kind))
    : input.builtInKinds;
  if (kinds.length === 0) return [];
  const result = await ws.knowledge.read({
    semantic_type: kinds,
    sort_by: "date",
    sort_order: "desc",
    limit: input.limit,
  });
  // Saved memories only: connector rows have a connection.
  return (result.content ?? [])
    .filter((row) => row.connection_id == null)
    .map((row) => row.id);`,
  });
  // Listings cut text at 4,000 characters, so read the memories whole.
  return readMemories(z, workspace, (ids ?? []).map(Number));
}

export const MEMORY_SAMPLE: Memory = {
  id: 1234,
  title: "Launch review moved",
  content: "The launch review moved to Thursday.",
  kind: "note",
  url: "https://app.lobu.ai/acme/events/1234",
  source_url: null,
  author: null,
  occurred_at: "2026-12-15T16:45:17.061Z",
  created_at: "2026-12-15T16:45:17.062Z",
};

export const MEMORY_OUTPUT_FIELDS = [
  { key: "id", label: "Memory ID", type: "integer" },
  { key: "title", label: "Title" },
  { key: "content", label: "Content" },
  { key: "kind", label: "Kind" },
  { key: "url", label: "Lobu URL" },
  { key: "source_url", label: "Source URL" },
  { key: "author", label: "Author" },
  { key: "occurred_at", label: "Occurred At", type: "datetime" },
  { key: "created_at", label: "Created At", type: "datetime" },
] as const;
