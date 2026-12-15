import { type Bundle, defineTrigger, type ZObject } from "zapier-platform-core";
import {
  listRecentMemories,
  MEMORY_OUTPUT_FIELDS,
  MEMORY_SAMPLE,
  type Memory,
  readMemory,
} from "../lib/memory.js";
import {
  type NewMemorySubscription,
  subscribeNewMemory,
  unsubscribeNewMemory,
} from "../lib/subscriptions.js";
import { workspaceField } from "./workspaces.js";

const performSubscribe = (z: ZObject, bundle: Bundle) =>
  subscribeNewMemory(
    z,
    String(bundle.inputData.workspace),
    String(bundle.targetUrl)
  );

const performUnsubscribe = async (z: ZObject, bundle: Bundle) => {
  await unsubscribeNewMemory(
    z,
    bundle.subscribeData as unknown as NewMemorySubscription
  );
  return {};
};

/**
 * Lobu posts a pointer, `{ data: { event_id } }`, never the memory itself,
 * so read the memory back with this connection's own access. A body without
 * a usable id, or a memory this connection cannot see, starts no Zap.
 */
export const newMemoryPerform = async (
  z: ZObject,
  bundle: Bundle
): Promise<Memory[]> => {
  const body = bundle.cleanedRequest as { data?: { event_id?: unknown } };
  const id = Number(body?.data?.event_id);
  if (!Number.isSafeInteger(id) || id <= 0) return [];
  const memory = await readMemory(z, String(bundle.inputData.workspace), id);
  return memory ? [memory] : [];
};

export const newMemoryPerformList = (z: ZObject, bundle: Bundle) =>
  listRecentMemories(z, String(bundle.inputData.workspace), 10);

export default defineTrigger({
  key: "new_memory",
  noun: "Memory",
  display: {
    label: "New Memory",
    description: "Triggers when a memory is saved to a workspace.",
    // Hidden until Lobu can deliver it; see lib/subscriptions.ts. Showing it
    // also needs mcp:admin added to the scopes in authentication.ts.
    hidden: true,
  },
  operation: {
    type: "hook",
    inputFields: [workspaceField],
    performSubscribe,
    performUnsubscribe,
    perform: newMemoryPerform,
    performList: newMemoryPerformList,
    sample: MEMORY_SAMPLE,
    outputFields: [...MEMORY_OUTPUT_FIELDS],
  },
});
