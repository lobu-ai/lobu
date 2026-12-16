import type { McpProxyConfig } from './types';

/** Installed MCP definitions use snake_case. Older definitions also use camelCase. */
export function normalizeMcpProxyConfig(
  raw: Record<string, unknown> | null | undefined
): McpProxyConfig | null {
  if (!raw) return null;
  const upstream = typeof raw.upstream_url === 'string' ? raw.upstream_url : raw.upstreamUrl;
  if (typeof upstream !== 'string' || !upstream) return null;
  const prefix = typeof raw.tool_prefix === 'string' ? raw.tool_prefix : raw.toolPrefix;
  return {
    upstream_url: upstream,
    tool_prefix: typeof prefix === 'string' ? prefix : '',
  };
}
