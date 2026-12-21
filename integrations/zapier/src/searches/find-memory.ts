import { type Bundle, defineSearch, type ZObject } from "zapier-platform-core";
import { callTool } from "../lib/mcp.js";
import {
  MEMORY_OUTPUT_FIELDS,
  MEMORY_SAMPLE,
  type Memory,
  readMemories,
} from "../lib/memory.js";
import { workspaceField } from "../triggers/workspaces.js";

interface SearchResult {
  content?: Array<Record<string, unknown>>;
}

export const findMemoryPerform = async (
  z: ZObject,
  bundle: Bundle
): Promise<Memory[]> => {
  const query = String(bundle.inputData.query ?? "").trim();
  if (!query) {
    throw new z.errors.Error("Search Text is required.", "invalid_input", 400);
  }
  const workspace = String(bundle.inputData.workspace);
  const result = await callTool<SearchResult>(z, "search_memory", {
    workspace,
    query,
    // content_limit caps the memories; limit only caps entity matches.
    content_limit: 10,
  });
  // Search returns ranked excerpts; read the whole memories, keeping rank.
  const ids = (result?.content ?? []).map((match) => Number(match.id));
  return readMemories(z, workspace, ids);
};

export default defineSearch({
  key: "find_memory",
  noun: "Memory",
  display: {
    label: "Find Memory",
    description: "Finds the saved memory that best matches your search text.",
  },
  operation: {
    inputFields: [
      workspaceField,
      {
        key: "query",
        label: "Search Text",
        required: true,
        helpText:
          "Words or a question to match against saved memories, for example `launch review date`.",
      },
    ],
    perform: findMemoryPerform,
    sample: MEMORY_SAMPLE,
    outputFields: [...MEMORY_OUTPUT_FIELDS],
  },
});
