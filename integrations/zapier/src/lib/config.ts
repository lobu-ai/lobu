const PRODUCTION_ORIGIN = "https://app.lobu.ai";

/**
 * Absolute URL on the Lobu server. Production unless LOBU_BASE_URL is set,
 * which only local tests do, to reach a development server.
 */
export function lobuUrl(path: string): string {
  return new URL(path, process.env.LOBU_BASE_URL || PRODUCTION_ORIGIN).href;
}

/**
 * The RFC 8707 resource every token is bound to. Lobu requires it on the
 * authorize, token and refresh requests, and the token then only works on the
 * MCP endpoint at this URL.
 */
export function mcpResource(): string {
  return lobuUrl("/mcp");
}
