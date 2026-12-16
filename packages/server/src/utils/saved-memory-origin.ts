/**
 * The `origin_type` save_content stamps on every memory version it stores,
 * the way each platform writer names itself (`tool_invocation`, `deployment`,
 * `view_interaction`). It is what tells a saved memory apart from connector
 * items, Automation outputs and platform records, none of which save_content
 * writes.
 */
export const SAVED_MEMORY_ORIGIN_TYPE = 'saved_memory';
