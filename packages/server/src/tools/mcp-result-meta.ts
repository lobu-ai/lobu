import type { ToolAccessLevel } from '../auth/tool-access';

const MCP_RESULT_META = Symbol('lobu.mcp-result-meta');
const MCP_SCOPE_DENIAL = Symbol('lobu.mcp-scope-denial');

/** Host proof of a scope refusal before any effect. Never infer this from public error metadata. */
export function markMcpScopeDenial<T extends object>(result: T, level: ToolAccessLevel): T {
  Object.defineProperty(result, MCP_SCOPE_DENIAL, { value: level });
  return result;
}

export function mcpScopeDenial(result: unknown): ToolAccessLevel | undefined {
  if (!result || typeof result !== 'object') return undefined;
  return (result as { [MCP_SCOPE_DENIAL]?: ToolAccessLevel })[MCP_SCOPE_DENIAL];
}

type ResultWithMcpMeta = {
  [MCP_RESULT_META]?: Record<string, unknown>;
};

/**
 * Attach host-only MCP result metadata without making it part of the tool's
 * structured result, formatted text, audit payload, or output-schema contract.
 */
export function attachMcpResultMeta<T extends object>(
  result: T,
  meta: Record<string, unknown>
): T {
  Object.defineProperty(result, MCP_RESULT_META, {
    value: meta,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return result;
}

export function getMcpResultMeta(result: unknown): Record<string, unknown> | undefined {
  if (!result || typeof result !== 'object') return undefined;
  return (result as ResultWithMcpMeta)[MCP_RESULT_META];
}
