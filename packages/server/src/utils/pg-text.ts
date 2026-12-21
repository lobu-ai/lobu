/**
 * Postgres text/jsonb columns cannot hold every JavaScript string:
 *
 * - NUL (0x00) raises unsupported-Unicode-escape (jsonb) or invalid-UTF8-0x00
 *   (text). External connector data (LinkedIn/Twitter takeout rows, browser
 *   scrapes) routinely carries stray NULs, so they are removed.
 * - A lone UTF-16 surrogate, e.g. an emoji cut in half by a code-unit
 *   `slice`, serializes as a `\ud83d` escape that jsonb rejects with "invalid
 *   input syntax for type json". It becomes U+FFFD, which is what the UTF-8
 *   encoding of a text parameter already stores for it.
 *
 * Every write boundary that persists worker-, connector- or caller-supplied
 * strings must pass them through here first.
 *
 * toPgText handles one string; toPgTextDeep walks plain objects/arrays (keys
 * included) and is the reusable chokepoint. Class instances and Dates pass
 * through untouched so callers do not lose prototype semantics.
 */
export const toPgText = (str: string): string =>
  (str.indexOf("\u0000") === -1 ? str : str.replace(/\u0000/g, "")).toWellFormed();

export function toPgTextDeep(value: unknown): unknown {
  if (typeof value === "string") return toPgText(value);
  if (Array.isArray(value)) return value.map(toPgTextDeep);
  if (value && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        out[toPgText(k)] = toPgTextDeep(v);
      }
      return out;
    }
  }
  return value;
}
