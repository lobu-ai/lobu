import { type Bundle, defineSearch, type ZObject } from "zapier-platform-core";
import { callTool } from "../lib/mcp.js";
import {
  MEMORY_OUTPUT_FIELDS,
  MEMORY_SAMPLE,
  type Memory,
  toMemory,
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
  const result = await callTool<SearchResult>(z, "search_memory", {
    workspace: String(bundle.inputData.workspace),
    query,
    limit: 10,
  });
  return (result?.content ?? []).map(toMemory);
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
