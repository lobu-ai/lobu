import type { ZObject } from "zapier-platform-core";
import { runScript } from "./mcp.js";

/** The memory kinds every Lobu workspace accepts (save_memory's contract). */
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
function isoDate(value: unknown): string | null {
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

/** A memory someone saved, as opposed to a row a connector synced in. */
function isSavedMemory(row: Row): boolean {
  return row.connection_id === null || row.connection_id === undefined;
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
      if (pending.delete(Number(row.id))) content.push(row);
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

/** Read one memory by id, or null when it is missing or not visible. */
export async function readMemory(
  z: ZObject,
  workspace: string,
  id: number
): Promise<Memory | null> {
  const [memory] = await readMemories(z, workspace, [id]);
  return memory ?? null;
}

/**
 * The newest saved memories, newest first. The id is the stored event id.
 * That is a stable dedupe key here: a saved memory never resyncs, and
 * editing one stores a new version under a new id, which is a new memory.
 * Connector rows, whose ids change on resync, are left out.
 */
export async function listRecentMemories(
  z: ZObject,
  workspace: string,
  limit: number
): Promise<Memory[]> {
  const result = await runScript<{ content?: Row[] }>(z, {
    tool: "query_sdk",
    title: "List recent memories for Zapier",
    input: { workspace, kinds: MEMORY_KINDS, limit },
    body: `  const ws = await client.org(input.workspace);
  return ws.knowledge.read({
    semantic_type: input.kinds,
    sort_by: "date",
    sort_order: "desc",
    limit: input.limit,
  });`,
  });
  return (result?.content ?? []).filter(isSavedMemory).map(toMemory);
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
