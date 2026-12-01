import { listDueExternalWork } from './automations/external-activity';
import { getDb } from './db/client';
import { unreadNotificationFilter } from './notifications/service';
import type { ToolContext } from './tools/registry';
import { getOrganizationSlug } from './utils/url-builder';

/** Items counted per kind; one more than this renders as "50+". */
const NOTICE_COUNT_CAP = 50;

/**
 * How often one client session checks a workspace. Matches the polling
 * interval clients are told to use, so new work is mentioned within a poll.
 */
const NOTICE_INTERVAL_MS = 60_000;
const MAX_THROTTLED_SCOPES = 10_000;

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
  if (last !== undefined && now - last < NOTICE_INTERVAL_MS) return false;
  // Re-insert so iteration order is oldest check first, then evict from the front.
  lastChecked.delete(scope);
  lastChecked.set(scope, now);
  if (lastChecked.size > MAX_THROTTLED_SCOPES) {
    const oldest = lastChecked.keys().next();
    if (!oldest.done) lastChecked.delete(oldest.value);
  }
  return true;
}

function counted(count: number, singular: string, plural: string): string {
  const shown = count > NOTICE_COUNT_CAP ? `${NOTICE_COUNT_CAP}+` : String(count);
  return `${shown} ${count === 1 ? singular : plural}`;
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
    LIMIT ${NOTICE_COUNT_CAP + 1}
  `;
  return rows.length;
}

/**
 * One line for a direct MCP client's tool result saying what is waiting for
 * its user in this workspace. MCP never wakes a client, so a tool call is where
 * a client that skipped polling learns about it.
 *
 * Due work is what `automations.listDue` returns, minus work this client
 * already claimed: that is in progress. Unread notifications are what
 * `notifications.list({ unread_only: true })` returns. Each replica checks a
 * client session's workspace about once per interval, so the line, and the
 * reads behind it, repeat roughly once a minute however many calls the client
 * makes. The line always states current state and records nothing, so a
 * session served by several replicas only sees it a little more often.
 */
export async function buildAttentionNotice(ctx: ToolContext): Promise<string | null> {
  const { organizationId, userId } = ctx;
  if (!userId || !claimCheck(ctx)) return null;
  const [due, unread] = await Promise.all([
    listDueExternalWork(ctx, { limit: NOTICE_COUNT_CAP + 1, excludeOwnClaims: true }),
    countUnread(ctx, userId),
  ]);
  if (due.length === 0 && unread === 0) return null;

  const workspace = (await getOrganizationSlug(organizationId)) ?? organizationId;
  const waiting = [
    due.length > 0 ? counted(due.length, 'Automation due', 'Automations due') : null,
    unread > 0 ? counted(unread, 'unread notification', 'unread notifications') : null,
  ].filter(Boolean);
  const reads = [
    due.length > 0 ? 'client.automations.listDue()' : null,
    unread > 0 ? 'client.notifications.list({ unread_only: true })' : null,
  ].filter(Boolean);
  return `Lobu (${workspace}): ${waiting.join(', ')}. Read ${reads.join(' and ')} after client.org("${workspace}").`;
}
