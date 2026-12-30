/**
 * Shared ACL-enforcement-state helpers, used by both read gates (the chat
 * channel gate `./channel-visibility` and the generic resource gate
 * `./resource-visibility`), so the "is this connection enforcing right now?"
 * rule and the team-scoped channel key live in one place.
 */

import { type DbClient, pgTextArray } from "../db/client.js";
import { stripPlatformPrefix } from "../gateway/channels/bound-channels.js";
import { channelReadIdentityFor } from "./sources.js";

/**
 * How long a `fresh` ACL graph stays trusted without a re-sync. The background
 * sync re-stamps `last_synced_at`; if it stops, a connection's graph ages past
 * this window and the gate stops trusting it — failing closed rather than
 * serving stale membership. Generous vs. the ~15-min sync cadence so a transient
 * hiccup never blinks recall off.
 */
export const ACL_STALE_AFTER_MINUTES = 60;

/**
 * SQL subquery (no leading/trailing space) selecting the `connection_id`s that
 * are ACL-enforced right now: `acl_support='full'` AND `freshness_state='fresh'`
 * AND synced within {@link ACL_STALE_AFTER_MINUTES}. `orgParam` is an already-bound
 * `$N::text` placeholder. Returns the bare `SELECT …` (caller wraps in IN/NOT IN).
 */
export function enforcedConnectionsSelectSql(orgParam: string): string {
  return `SELECT connection_id FROM public.authz_source_acl_state
    WHERE organization_id = ${orgParam}
      AND acl_support = 'full'
      AND freshness_state = 'fresh'
      AND last_synced_at IS NOT NULL
      AND last_synced_at >= current_timestamp - make_interval(mins => ${ACL_STALE_AFTER_MINUTES})`;
}

/**
 * Each connection's enforcement state: `enforced` (full, fresh and synced within
 * the window, so recall is membership-gated) or `stale` (onboarded but not
 * currently enforcing, which fails closed). A connection ABSENT from the map was
 * never graphed; channel readers require its recorded ownership.
 */
export async function getConnectionEnforcement(
  sql: DbClient,
  organizationId: string,
  connectionIds: string[],
): Promise<Map<string, "enforced" | "stale">> {
  const ids = [...new Set(connectionIds)].filter(Boolean);
  if (ids.length === 0) return new Map();
  const rows = await sql.unsafe<{ connection_id: string; enforced: boolean }>(
    `SELECT connection_id,
            connection_id IN (${enforcedConnectionsSelectSql('$1::text')}) AS enforced
     FROM authz_source_acl_state
     WHERE organization_id = $1::text AND connection_id = ANY($2::text[])`,
    [organizationId, pgTextArray(ids)],
  );
  return new Map(rows.map((r) => [String(r.connection_id), r.enforced ? "enforced" : "stale"]));
}

/** A row carrying the fields needed to form a team-scoped channel key. */
export interface ChannelKeyRow {
  platform: string;
  /** As stored on the binding — may be platform-prefixed (`slack:C…`) or bare. */
  channel_id: string;
  /** Workspace/tenant id (Slack `T…`); required to form the key. */
  team_id: string | null;
}

/**
 * The team-scoped channel key (`T…:C…`) for a bound row, or null when the row's
 * platform has no enforced channel gate or has no team id (can't be keyed → the
 * gate drops it fail-closed). The platform's key model comes from the
 * channel-read-identity registry so this file names no connector.
 */
export function rowToChannelKey(row: ChannelKeyRow): string | null {
  const identity = channelReadIdentityFor(row.platform);
  if (!identity) return null;
  return identity.buildChannelKey(
    row.team_id,
    stripPlatformPrefix(row.platform, row.channel_id),
  );
}
