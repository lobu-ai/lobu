import { listDueExternalWork } from './automations/external-activity';
import { getDb, pgTextArray } from './db/client';
import { unreadNotificationFilter } from './notifications/service';
import type { ToolContext } from './tools/registry';
import { getOrganizationSlug } from './utils/url-builder';

/** Items counted per kind; one more than this renders as "50+". */
const NOTICE_COUNT_CAP = 50;

type DueEntry = Awaited<ReturnType<typeof listDueExternalWork>>[number];

function counted(count: number, singular: string, plural: string): string {
  const shown = count > NOTICE_COUNT_CAP ? `${NOTICE_COUNT_CAP}+` : String(count);
  return `${shown} ${count === 1 ? singular : plural}`;
}

/**
 * Identity of one piece of due work that never recurs: a queued run by its id,
 * a scheduled window by its Automation and run time (completing the window
 * moves `next_run_at`, so the next window is a new key).
 */
function dueKey(entry: DueEntry): string {
  if (entry.run_id != null) return `run:${entry.run_id}`;
  const at = entry.next_run_at instanceof Date ? entry.next_run_at.toISOString() : String(entry.next_run_at);
  return `window:${entry.id}:${at}`;
}

/**
 * Record the due work a user's clients bound to `agentId` (or unbound, when
 * null) are being told about. True when some of it was not announced before:
 * only the statement that changes the row returns it, so concurrent calls on
 * any replica announce a new item once. The due set depends on the agent
 * binding, so each binding has its own row and two bindings never overwrite
 * each other's announced set.
 */
async function announceDueWork(ctx: ToolContext, userId: string, due: DueEntry[]): Promise<boolean> {
  if (due.length === 0) return false;
  const advanced = await getDb()`
    INSERT INTO mcp_due_work_announcements AS w (user_id, organization_id, agent_id, due_keys)
    VALUES (${userId}, ${ctx.organizationId}, ${ctx.agentId ?? null}, ${pgTextArray(due.map(dueKey))}::text[])
    ON CONFLICT (user_id, organization_id, agent_id) DO UPDATE
      SET due_keys = EXCLUDED.due_keys
      WHERE NOT (EXCLUDED.due_keys <@ w.due_keys)
    RETURNING 1
  `;
  return advanced.length > 0;
}

/**
 * Mark the user's unread notifications in this workspace that no tool result
 * has mentioned yet. True when one of them is still actionable. Each delivery
 * row is marked once, under its row lock, so a delivery that commits late is
 * still picked up by the next call and concurrent calls never both claim it.
 * Inactionable rows (a decided approval, a resolved connection request) are
 * marked too, so they leave the partial index this reads instead of piling up.
 */
async function announceDeliveries(ctx: ToolContext, userId: string): Promise<boolean> {
  const sql = getDb();
  const filter = unreadNotificationFilter(sql, userId);
  const marked = await sql<{ actionable: boolean }>`
    UPDATE notification_targets t
    SET announced_at = now()
    FROM events e
    ${filter.join}
    WHERE e.id = t.event_id
      AND t.user_id = ${userId}
      AND e.organization_id = ${ctx.organizationId}
      AND t.read_at IS NULL
      AND t.announced_at IS NULL
    RETURNING (${filter.visible} AND ${filter.unread}) AS actionable
  `;
  return marked.some((row) => row.actionable);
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
 * One line for a direct MCP client's tool result when Automation work became
 * due or a notification arrived for its user in this workspace since a tool
 * result last said so. MCP never wakes a client, so the next tool call is where
 * a client that skipped polling learns about it.
 *
 * Due work is what `automations.listDue` returns, minus work this client
 * already claimed: that is in progress, so it neither counts nor announces.
 * Unread notifications are what `notifications.list({ unread_only: true })`
 * returns. Reading or completing items never announces, so what is left is not
 * repeated.
 */
export async function buildAttentionNotice(ctx: ToolContext): Promise<string | null> {
  const { organizationId, userId } = ctx;
  if (!userId) return null;
  const [due, delivered] = await Promise.all([
    listDueExternalWork(ctx, { limit: NOTICE_COUNT_CAP + 1, excludeOwnClaims: true }),
    announceDeliveries(ctx, userId),
  ]);
  const dueAnnounced = await announceDueWork(ctx, userId, due);
  if (!dueAnnounced && !delivered) return null;

  const [unread, slug] = await Promise.all([
    countUnread(ctx, userId),
    getOrganizationSlug(organizationId),
  ]);
  const workspace = slug ?? organizationId;
  const waiting = [
    due.length > 0 ? counted(due.length, 'Automation due', 'Automations due') : null,
    unread > 0 ? counted(unread, 'unread notification', 'unread notifications') : null,
  ].filter(Boolean);
  if (waiting.length === 0) return null;
  const reads = [
    due.length > 0 ? 'client.automations.listDue()' : null,
    unread > 0 ? 'client.notifications.list({ unread_only: true })' : null,
  ].filter(Boolean);
  return `Lobu (${workspace}): ${waiting.join(', ')}. Read ${reads.join(' and ')} after client.org("${workspace}").`;
}
