import type { Context } from "hono";
import { POLICY_WRITE_SCOPE } from "../auth/oauth/scopes";
import type { DbClient } from "../db/client";

/**
 * Rules declared in lobu.config carry their entry's key. Only `lobu apply`,
 * through an explicitly granted policies:write token, sets, changes or deletes
 * them; a person in the Policies page sees them read-only.
 */
const CONFIG_KEY = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;

export function parseConfigKey(value: unknown, name: string): string {
  if (typeof value !== "string" || !CONFIG_KEY.test(value)) {
    throw new Error(`${name} must be 1-128 letters, digits, '.', '_' or '-', starting and ending with a letter or digit.`);
  }
  return value;
}

/** A policies:write PAT: the only caller that may write a keyed rule. */
export function writesConfigKeys(c: Context): boolean {
  return c.get("authSource") === "pat" && (c.get("mcpAuthInfo")?.scopes ?? []).includes(POLICY_WRITE_SCOPE);
}

export function managedInCode(c: Context, key: string) {
  return c.json({
    error: "managed_in_code",
    // The key may be one the request tried to add: say who sets keys, not that it is declared.
    message: `Managed in code: config keys such as "${key}" are set only by lobu apply. Declare or change the policy in lobu.config and run lobu apply.`,
  }, 409);
}

/**
 * A request that cannot write keyed rules must carry every stored keyed rule
 * unchanged and add none. Returns the first key it touched.
 */
export function touchedConfigKey(stored: ReadonlyMap<string, string>, requested: ReadonlyMap<string, string>): string | null {
  for (const [key, fingerprint] of requested) if (stored.get(key) !== fingerprint) return key;
  for (const key of stored.keys()) if (!requested.has(key)) return key;
  return null;
}

/**
 * A rule set in the Policies page decides what a lobu.config rule declares.
 * `title` names the page's rule the way the page lists it; null for one being added.
 */
export function scopeConflict(c: Context, key: string, title: string | null) {
  return c.json({
    error: "policy_scope_conflict",
    message: `${title === null ? "A new rule" : `The rule "${title}" in Settings → Policies`} decides the same thing as "${key}", which lobu.config manages. Remove one of them.`,
  }, 409);
}

type KeyedRow = { id: number; config_key: string; resource_class: string; hook: string; principal_kind: string | null; principal_id: string | null };

/**
 * A config key names one rule in the whole organization. Returns a requested key
 * already held by a rule outside the collection being written.
 */
export async function configKeyHeldElsewhere(
  sql: DbClient,
  org: string,
  keys: Iterable<string>,
  belongsHere: (row: KeyedRow) => boolean,
): Promise<string | null> {
  const wanted = new Set(keys);
  if (!wanted.size) return null;
  const rows = await sql<KeyedRow>`SELECT id, config_key, resource_class, hook, principal_kind, principal_id
    FROM write_approval_policies WHERE organization_id = ${org} AND config_key IS NOT NULL`;
  return rows.find(row => wanted.has(row.config_key) && !belongsHere(row))?.config_key ?? null;
}

export function configKeyTaken(c: Context, key: string) {
  return c.json({ error: "policy_conflict", message: `Config key "${key}" is already used by another policy.` }, 409);
}
