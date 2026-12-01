import { type Static, Type } from '@sinclair/typebox';
import { listDueExternalWork } from './automations/external-activity';
import { getDb } from './db/client';
import { unreadNotificationFilter } from './notifications/service';
import type { ToolContext } from './tools/registry';
import { getOrganizationSlug } from './utils/url-builder';

/** Items counted per kind; a count at the cap renders as "50+". */
const ATTENTION_COUNT_CAP = 50;

/**
 * How often one client session checks a workspace. Matches the polling
 * interval clients are told to use, so new work is mentioned within a poll.
 */
const ATTENTION_INTERVAL_MS = 60_000;
const MAX_THROTTLED_SCOPES = 10_000;

const AttentionEntrySchema = Type.Object({
  workspace: Type.String({ description: 'Workspace slug; select it with client.org(workspace).' }),
  automations_due: Type.Integer({
    minimum: 0,
    maximum: ATTENTION_COUNT_CAP,
    description: `External Automations due for you to claim, counted up to ${ATTENTION_COUNT_CAP}. Read client.automations.listDue().`,
  }),
  unread_notifications: Type.Integer({
    minimum: 0,
    maximum: ATTENTION_COUNT_CAP,
    description: `Your unread notifications, counted up to ${ATTENTION_COUNT_CAP}. Read client.notifications.list({ unread_only: true }).`,
  }),
});

export type AttentionEntry = Static<typeof AttentionEntrySchema>;

/**
 * The `attention` property of a direct MCP client's tool result. Present only
 * when something is waiting in a workspace the call acted in.
 */
export const AttentionSchema = Type.Array(AttentionEntrySchema, {
  description:
    'What is waiting for you in each workspace this call acted in, present only when something is. A hint to run the reads, not a delivery record.',
});

/**
 * When each (user, workspace, agent binding, client session) last checked.
 * Local to this replica: it only spaces out a hint, so a cold or different
 * replica checking early just repeats the hint, never loses or corrupts state.
 */
const lastChecked = new Map<string, number>();

/** True, and starts a new interval, when this scope may check now. */
function claimCheck(ctx: ToolContext): boolean {
  const scope = [ctx.userId, ctx.organizationId, ctx.agentId ?? '', ctx.mcpSessionId ?? ctx.clientId ?? ''].join('\0');
  const now = Date.now();
  const last = lastChecked.get(scope);
  if (last !== undefined && now - last < ATTENTION_INTERVAL_MS) return false;
  // Re-insert so iteration order is oldest check first, then evict from the front.
  lastChecked.delete(scope);
  lastChecked.set(scope, now);
  if (lastChecked.size > MAX_THROTTLED_SCOPES) {
    const oldest = lastChecked.keys().next();
    if (!oldest.done) lastChecked.delete(oldest.value);
  }
  return true;
}

async function countUnread(ctx: ToolContext, userId: string): Promise<number> {
  const sql = getDb();
  const filter = unreadNotificationFilter(sql, userId);
  const rows = await sql`
    SELECT 1
    FROM notification_targets t
    JOIN events e ON e.id = t.event_id
    ${filter.join}
    WHERE t.user_id = ${userId}
      AND e.organization_id = ${ctx.organizationId}
      AND ${filter.visible}
      AND ${filter.unread}
    LIMIT ${ATTENTION_COUNT_CAP}
  `;
  return rows.length;
}

/**
 * What is waiting for a direct MCP client's user in this workspace. MCP never
 * wakes a client, so a tool call is where a client that skipped polling learns
 * about it.
 *
 * Due work is what `automations.listDue` returns, minus work this client
 * already claimed: that is in progress. Unread notifications are what
 * `notifications.list({ unread_only: true })` returns. Each replica checks a
 * client session's workspace about once per interval, so the entry, and the
 * reads behind it, repeat roughly once a minute however many calls the client
 * makes. It always states current state and records nothing, so a session
 * served by several replicas only sees it a little more often.
 */
export async function readAttention(ctx: ToolContext): Promise<AttentionEntry | null> {
  const { organizationId, userId } = ctx;
  if (!userId || !claimCheck(ctx)) return null;
  const [due, unread] = await Promise.all([
    listDueExternalWork(ctx, { limit: ATTENTION_COUNT_CAP, excludeOwnClaims: true }),
    countUnread(ctx, userId),
  ]);
  if (due.length === 0 && unread === 0) return null;
  return {
    workspace: (await getOrganizationSlug(organizationId)) ?? organizationId,
    automations_due: due.length,
    unread_notifications: unread,
  };
}

function counted(count: number, singular: string, plural: string): string {
  const shown = count >= ATTENTION_COUNT_CAP ? `${ATTENTION_COUNT_CAP}+` : String(count);
  return `${shown} ${count === 1 ? singular : plural}`;
}

/** The entry as one line, for clients that read text content. */
export function describeAttention(entry: AttentionEntry): string {
  const { workspace, automations_due: due, unread_notifications: unread } = entry;
  const waiting = [
    due > 0 ? counted(due, 'Automation due', 'Automations due') : null,
    unread > 0 ? counted(unread, 'unread notification', 'unread notifications') : null,
  ].filter(Boolean);
  const reads = [
    due > 0 ? 'client.automations.listDue()' : null,
    unread > 0 ? 'client.notifications.list({ unread_only: true })' : null,
  ].filter(Boolean);
  return `Lobu (${workspace}): ${waiting.join(', ')}. Read ${reads.join(' and ')} after client.org("${workspace}").`;
}

/**
 * Add `attention` to an advertised output schema, so a client that validates
 * `structuredContent` against it accepts the property. Each variant of a union
 * gets it, since a closed variant would otherwise reject it.
 */
export function withAttentionOutput(schema: any): any {
  const key = schema?.anyOf ? 'anyOf' : schema?.oneOf ? 'oneOf' : null;
  if (key) return { ...schema, [key]: schema[key].map(withAttentionOutput) };
  if (schema?.type === 'object' && schema.properties) {
    return { ...schema, properties: { ...schema.properties, attention: AttentionSchema } };
  }
  return schema;
}
