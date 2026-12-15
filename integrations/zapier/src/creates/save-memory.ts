import { type Bundle, defineCreate, type ZObject } from "zapier-platform-core";
import { callTool } from "../lib/mcp.js";
import { isoDate, MEMORY_KINDS, readMemories } from "../lib/memory.js";
import { workspaceField } from "../triggers/workspaces.js";

/**
 * What save_memory returns. On a repeated deduplication key it is the memory
 * stored the first time, with `created: false`, never the retry's input. A
 * save past 480 KiB gets a compact receipt without the content and source URL.
 */
interface SaveMemoryResult {
  id?: number;
  title?: string | null;
  payload_text?: string;
  semantic_type?: string;
  view_url?: string;
  source_url?: string | null;
  created?: boolean;
  created_at?: string;
}

function optional(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

export const saveMemoryPerform = async (z: ZObject, bundle: Bundle) => {
  const input = bundle.inputData;
  const content = optional(input.content);
  if (!content) {
    throw new z.errors.Error("Content is required.", "invalid_input", 400);
  }
  const args: Record<string, unknown> = {
    workspace: String(input.workspace),
    content,
  };
  const title = optional(input.title);
  const kind = optional(input.kind);
  const sourceUrl = optional(input.source_url);
  const idempotencyKey = optional(input.idempotency_key);
  if (title) args.title = title;
  if (kind) args.semantic_type = kind;
  if (sourceUrl) args.source_url = sourceUrl;
  if (idempotencyKey) args.idempotency_key = idempotencyKey;

  const saved = await callTool<SaveMemoryResult>(z, "save_memory", args);
  if (typeof saved?.id !== "number") {
    throw new z.errors.Error(
      "Lobu did not return the saved memory.",
      "invalid_response",
      502
    );
  }
  let { payload_text: storedContent, source_url: storedSourceUrl } = saved;
  if (storedContent === undefined) {
    const [memory] = await readMemories(z, String(input.workspace), [saved.id]);
    if (!memory) {
      throw new z.errors.Error(
        "Lobu did not return the saved memory.",
        "invalid_response",
        502
      );
    }
    storedContent = memory.content;
    storedSourceUrl = memory.source_url;
  }
  return {
    id: saved.id,
    title: saved.title ?? null,
    content: storedContent,
    kind: saved.semantic_type ?? null,
    url: saved.view_url ?? null,
    source_url: storedSourceUrl ?? null,
    created: saved.created !== false,
    created_at: isoDate(saved.created_at),
  };
};

export default defineCreate({
  key: "save_memory",
  noun: "Memory",
  display: {
    label: "Save Memory",
    description: "Saves a note, fact, decision or other memory to a workspace.",
  },
  operation: {
    inputFields: [
      workspaceField,
      {
        key: "content",
        label: "Content",
        required: true,
        type: "text",
        helpText: "What to remember, in plain text.",
      },
      {
        key: "title",
        label: "Title",
        required: false,
        helpText: "A short headline for the memory.",
      },
      {
        key: "kind",
        label: "Kind",
        required: false,
        choices: [...MEMORY_KINDS],
        helpText:
          "What sort of memory this is. Leave it empty to save a note. A workspace can accept more kinds, which you can type in.",
      },
      {
        key: "source_url",
        label: "Source URL",
        required: false,
        helpText:
          "A link to where this came from, such as an email or a ticket.",
      },
      {
        key: "idempotency_key",
        label: "Deduplication Key",
        required: false,
        helpText:
          "Map a unique ID from an earlier step, such as a record ID. Lobu saves a memory only once per key, so a retried Zap does not save it twice.",
      },
    ],
    perform: saveMemoryPerform,
    sample: {
      id: 1234,
      title: "Launch review moved",
      content: "The launch review moved to Thursday.",
      kind: "note",
      url: "https://app.lobu.ai/acme/events/1234",
      source_url: null,
      created: true,
      created_at: "2026-12-15T16:45:17.062Z",
    },
    outputFields: [
      { key: "id", label: "Memory ID", type: "integer" },
      { key: "title", label: "Title" },
      { key: "content", label: "Content" },
      { key: "kind", label: "Kind" },
      { key: "url", label: "Lobu URL" },
      { key: "source_url", label: "Source URL" },
      { key: "created", label: "Created", type: "boolean" },
      { key: "created_at", label: "Created At", type: "datetime" },
    ],
  },
});
