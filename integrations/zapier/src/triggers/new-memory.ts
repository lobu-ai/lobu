import { type Bundle, defineTrigger, type ZObject } from "zapier-platform-core";
import {
  listRecentMemories,
  MEMORY_OUTPUT_FIELDS,
  MEMORY_SAMPLE,
} from "../lib/memory.js";
import { workspaceField } from "./workspaces.js";

// Zapier dedupes polling results on a string id.
export const newMemoryPerform = async (z: ZObject, bundle: Bundle) =>
  (await listRecentMemories(z, String(bundle.inputData.workspace), 50)).map(
    (memory) => ({ ...memory, id: String(memory.id) })
  );

export default defineTrigger({
  key: "new_memory",
  noun: "Memory",
  display: {
    label: "New Memory",
    description:
      "Triggers when a memory is saved to a workspace. Editing a memory saves a new version, which triggers again. Memories saved with a custom kind that your workspace added don't trigger it yet, and a memory saved with a past date can be missed once the workspace has more than 50 memories dated after it.",
  },
  operation: {
    type: "polling",
    inputFields: [workspaceField],
    perform: newMemoryPerform,
    sample: MEMORY_SAMPLE,
    outputFields: [...MEMORY_OUTPUT_FIELDS],
  },
});
