const PRODUCTION_ORIGIN = "https://app.lobu.ai";

/**
 * Absolute URL on the Lobu server. Production unless LOBU_BASE_URL is set,
 * which only local tests do, to reach a development server.
 */
export function lobuUrl(path: string): string {
  return new URL(path, process.env.LOBU_BASE_URL || PRODUCTION_ORIGIN).href;
}
