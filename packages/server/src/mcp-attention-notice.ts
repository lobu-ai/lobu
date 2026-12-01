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
 * One line for a direct MCP client's tool result when Automation work became
 * due or a notification arrived for its user in this workspace since the last
 * notice. MCP never wakes a client, so the next tool call is where a client
 * that skipped polling learns about it.
 *
 * Due work and unread notifications are what `automations.listDue` and
 * `notifications.list({ unread_only: true })` return. Work this client has
 * already claimed is in progress, so it neither counts nor announces. The
 * per-(user, workspace) watermark makes the notice fire once per new item across
 * every replica and concurrent call: only the statement that advances it
 * returns a row. Reading or completing items never advances it, so what is
 * left is not re-announced.
 */
export async function buildAttentionNotice(ctx: ToolContext): Promise<string | null> {
  const { organizationId, userId } = ctx;
  if (!userId) return null;
  const sql = getDb();
  const filter = unreadNotificationFilter(sql, userId);
  const [work, unread] = await Promise.all([
    listDueExternalWork(ctx, NOTICE_COUNT_CAP + 1),
    // Text keeps Postgres' microsecond precision for the watermark comparison.
    sql<{ delivered_at: string }>`
      SELECT t.delivered_at::text AS delivered_at
      FROM notification_targets t
      JOIN events e ON e.id = t.event_id
      ${filter.join}
      WHERE t.user_id = ${userId}
        AND e.organization_id = ${organizationId}
        AND ${filter.visible}
        AND ${filter.unread}
      ORDER BY t.delivered_at DESC
      LIMIT ${NOTICE_COUNT_CAP + 1}
    `,
  ]);
  const due = work.filter(
    (entry) => entry.run_status !== 'claimed' && entry.run_status !== 'running'
  );
  if (due.length === 0 && unread.length === 0) return null;

  const dueKeys = pgTextArray(due.map(dueKey));
  const newestDelivery = unread[0]?.delivered_at ?? null;
  // Announce when a due key is new or a notification was delivered after the
  // watermark; the row then records exactly what was announced. Keys never
  // recur, so the stale keys a completed item leaves behind are harmless.
  const advanced = await sql`
    INSERT INTO mcp_attention_watermarks AS w
      (user_id, organization_id, due_keys, notified_through)
    VALUES (${userId}, ${organizationId}, ${dueKeys}::text[], ${newestDelivery}::timestamptz)
    ON CONFLICT (user_id, organization_id) DO UPDATE
      SET due_keys = EXCLUDED.due_keys,
          notified_through = GREATEST(w.notified_through, EXCLUDED.notified_through)
      WHERE NOT (EXCLUDED.due_keys <@ w.due_keys)
         OR EXCLUDED.notified_through > COALESCE(w.notified_through, '-infinity'::timestamptz)
    RETURNING 1
  `;
  if (advanced.length === 0) return null;

  const slug = (await getOrganizationSlug(organizationId)) ?? organizationId;
  const waiting = [
    due.length > 0 ? counted(due.length, 'Automation due', 'Automations due') : null,
    unread.length > 0
      ? counted(unread.length, 'unread notification', 'unread notifications')
      : null,
  ].filter(Boolean);
  const reads = [
    due.length > 0 ? 'client.automations.listDue()' : null,
    unread.length > 0 ? 'client.notifications.list({ unread_only: true })' : null,
  ].filter(Boolean);
  return `Lobu (${slug}): ${waiting.join(', ')}. Read ${reads.join(' and ')} after client.org("${slug}").`;
}
