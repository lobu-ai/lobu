import { describeError, errorReportLogFields } from "@lobu/core";
import { createElement } from "react";
import { getDb } from "../db/client";
import { sendTransactionalEmail } from "../email/send";
import {
	AutomationOverdueEmail,
	automationOverdueSubject,
	type OverdueAutomation,
} from "../email/templates/automation-overdue";
import { emit } from "../events/emitter";
import { createNotificationForUsers } from "../notifications/service";
import { getEnvFromProcess } from "../utils/env";
import logger from "../utils/logger";
import { getConfiguredPublicOrigin } from "../utils/public-origin";
import { buildAutomationUrl } from "../utils/url-builder";
import { MIN_SCHEDULE_OVERDUE_MS, scheduleOverdueGraceMs } from "./schedule-overdue-grace";
import { externalAutomationPredicate } from '../tools/admin/manage_automations/executors';

interface OverdueAutomationRow {
	id: number;
	name: string | null;
	organization_id: string;
	organization_slug: string;
	schedule: string;
	timezone: string | null;
	next_run_at: Date | string;
	external: boolean;
	/** The admins were already told about this stalled cursor. */
	notified: boolean;
	/** Some run completed before: a client was claiming this schedule. */
	has_run: boolean;
	organization_name: string;
	/** The creator, while still a member: whose assistant claims the work. */
	owner_user_id: string | null;
	owner_email: string | null;
	admin_user_ids: string[];
}

/**
 * How long past its grace a stalled external schedule keeps being reported as
 * an issue occurrence. An outage pages within the first hour; past a day the
 * schedule is abandoned, not part of an outage, and only the admin notice
 * stands.
 */
const EXTERNAL_STALL_REPORT_MS = 24 * 60 * 60 * 1000;

/**
 * One issue for every stalled external schedule, whatever its workspace: the
 * issue rollup pages on how many workspaces and owners report it in the same
 * hour, which is what separates one person's assistant being down from the
 * external lane failing. The assistant that stopped claiming is the failing
 * party, so the kind is `dependency`.
 */
const EXTERNAL_STALL = describeError(
	{
		name: "ExternalAutomationUnclaimed",
		message: "Scheduled Automation is overdue and no external client claimed it",
	},
	{ scope: "automation schedule overdue", kind: "dependency" },
);

export function automationScheduleOverdueNotificationKey(
	automationId: number,
	nextRunAt: Date | string,
): string {
	return `automation:schedule-overdue:${automationId}:${new Date(nextRunAt).getTime()}`;
}

/**
 * Tell an org's admins when an active schedule stopped running.
 *
 * The case nothing else reports: an external-executor schedule no client
 * claims, or a schedule the dispatcher never materializes. No run fails, so
 * the failure counter and auto-pause never move; only `next_run_at` sits in
 * the past. `computeAutomationHealth` keeps an unclaimed external
 * window healthy for the same grace, because a client may be a few minutes
 * away; past it the chip degrades and this sweep tells the admins.
 *
 * The cursor is the episode: it does not move while nothing runs, so the
 * notification keyed on it fires once, and the next stall (a new cursor) is a
 * new notice. Concurrent ticks collapse on the events idempotency index. A
 * run in flight holds the cursor back legitimately (a window advances the
 * schedule when it completes) and is not reported; timing out a stuck run is
 * the reaper's job, after which an unmoved cursor is reported here.
 *
 * An external schedule has two more outputs. Its owner gets the notice by
 * email too, since the assistant that stopped is how they read notices. And
 * while one a client was claiming stays stuck, every tick logs an issue
 * occurrence, so several workspaces stalling in the same hour pages as an
 * external-lane outage.
 */
export async function runAutomationScheduleOverdueNotificationSweep(
	opts: { limit?: number; now?: number } = {},
): Promise<{ scanned: number; notified: number; errors: number }> {
	const sql = getDb();
	const now = opts.now ?? Date.now();
	const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
	const rows = await sql<OverdueAutomationRow>`
    SELECT
      a.id,
      a.name,
      a.organization_id,
      o.slug AS organization_slug,
      a.schedule,
      a.timezone,
      a.next_run_at,
      ${externalAutomationPredicate(sql, 'a')} AS external,
      EXISTS (
        SELECT 1
        FROM events e
        WHERE e.organization_id = a.organization_id
          AND e.metadata ? '_lobu_idempotency_key'
          AND e.metadata->>'_lobu_idempotency_key' =
            'automation:schedule-overdue:' || a.id::text || ':' ||
            floor(extract(epoch FROM a.next_run_at) * 1000)::bigint::text
      ) AS notified,
      a.last_run_completed_at IS NOT NULL AS has_run,
      o.name AS organization_name,
      owner_user.id AS owner_user_id,
      owner_user.email AS owner_email,
      to_jsonb(array_agg(DISTINCT m."userId" ORDER BY m."userId")) AS admin_user_ids
    FROM automations a
    JOIN "organization" o ON o.id = a.organization_id
    JOIN "member" m
      ON m."organizationId" = a.organization_id
     AND m.role IN ('admin', 'owner')
    LEFT JOIN "member" owner_member
      ON owner_member."organizationId" = a.organization_id
     AND owner_member."userId" = a.created_by
    LEFT JOIN "user" owner_user ON owner_user.id = owner_member."userId"
    WHERE a.status = 'active'
      AND a.schedule IS NOT NULL
      AND a.schedule_auto_paused_at IS NULL
      AND a.next_run_at < ${new Date(now - MIN_SCHEDULE_OVERDUE_MS)}::timestamptz
      AND NOT EXISTS (
        SELECT 1 FROM runs r
        WHERE r.automation_id = a.id
          AND r.run_type = 'automation'
          AND r.status IN ('pending', 'claimed', 'running')
      )
    GROUP BY a.id, a.name, a.organization_id, o.slug, o.name, a.schedule, a.timezone,
             a.next_run_at, a.execution_config, a.last_run_completed_at,
             owner_user.id, owner_user.email
    ORDER BY a.next_run_at ASC, a.id ASC
  `;

	let attempted = 0;
	let notified = 0;
	let errors = 0;
	const ownerNotices = new Map<string, { row: OverdueAutomationRow; automations: OverdueAutomation[] }>();
	for (const row of rows) {
		const graceMs = scheduleOverdueGraceMs({
			schedule: row.schedule,
			timezone: row.timezone,
			nextRunAt: row.next_run_at,
		});
		if (graceMs === null) continue;
		const overdueMs = now - new Date(row.next_run_at).getTime();
		if (overdueMs < graceMs) continue;
		const hours = Math.max(1, Math.round(overdueMs / (60 * 60 * 1000)));
		// Every tick while it stays stuck, so the rollup sees each hour's reach.
		if (row.external && row.has_run && overdueMs - graceMs < EXTERNAL_STALL_REPORT_MS) {
			logger.error(
				{
					organization_id: row.organization_id,
					...(row.owner_user_id ? { user_id: row.owner_user_id } : {}),
					automation_id: row.id,
					overdue_hours: hours,
					...errorReportLogFields(EXTERNAL_STALL),
				},
				"[automations] External Automation schedule is overdue: no client claimed it",
			);
		}
		if (row.notified) continue;
		// Bound delivery attempts after cron eligibility: an earlier daily schedule
		// still in grace (or an invalid cron) must not hide a later overdue one.
		if (attempted >= limit) continue;
		attempted++;

		const body = row.external
			? `This schedule was due ${hours}h ago and no external client has claimed it. ` +
				"Check that the client processing this Automation is running and polling for due work."
			: `This schedule was due ${hours}h ago and has not run. ` +
				"Open the Automation to check its latest run and executor.";
		try {
			const result = await createNotificationForUsers(row.admin_user_ids, {
				organizationId: row.organization_id,
				type: "generic",
				title: `Automation "${row.name ?? row.id}" has not run`,
				body,
				resourceType: "automation",
				resourceId: String(row.id),
				resourceUrl: buildAutomationUrl(row.organization_slug, row.id),
				idempotencyKey: automationScheduleOverdueNotificationKey(
					row.id,
					row.next_run_at,
				),
			});
			if (result.created) {
				notified++;
				if (row.external && row.owner_user_id && row.owner_email) {
					const key = `${row.organization_id}:${row.owner_user_id}`;
					const notice = ownerNotices.get(key) ?? { row, automations: [] };
					notice.automations.push({ name: row.name ?? `Automation ${row.id}`, hoursOverdue: hours });
					ownerNotices.set(key, notice);
				}
			}
			emit(row.organization_id, {
				keys: ["notifications", "notifications-unread-count"],
			});
		} catch (error) {
			errors++;
			logger.warn(
				{ error, automationId: row.id },
				"[automations] Failed to deliver schedule overdue notification",
			);
		}
	}

	for (const { row, automations } of ownerNotices.values()) {
		await emailOwner(row, automations);
	}

	return { scanned: rows.length, notified, errors };
}

/**
 * The out-of-band copy of a new notice, for an owner whose assistant stopped:
 * it reads Lobu's notices, so the inbox alone may never be seen. Sent once per
 * stalled cursor, with the notice that just recorded it. A failed send is
 * logged and not retried; the in-app notice stands.
 */
async function emailOwner(row: OverdueAutomationRow, automations: OverdueAutomation[]): Promise<void> {
	const env = getEnvFromProcess();
	if (!env.CLOUDFLARE_EMAIL_API_TOKEN || !env.CLOUDFLARE_EMAIL_ACCOUNT_ID || !row.owner_email) return;
	const origin = getConfiguredPublicOrigin();
	try {
		await sendTransactionalEmail({
			env,
			to: row.owner_email,
			category: "notice",
			subject: automationOverdueSubject(automations),
			react: createElement(AutomationOverdueEmail, {
				workspaceName: row.organization_name,
				automations,
				url: origin ? buildAutomationUrl(row.organization_slug, row.id, origin) : undefined,
			}),
		});
	} catch (error) {
		logger.warn(
			{ error, organization_id: row.organization_id, automation_id: row.id },
			"[automations] Failed to email the owner of a stalled external schedule",
		);
	}
}
