import { DEVICE_QUERY_RESULT_KEY } from "../../../../lib/device-query-contract";
import { consumeDeviceQueryResult } from "../../../../lib/device-query-result";
import { quotaRefusal, quotaRefusalMessage } from "../../../../authz/operation-quota-admission";
import { parseDependencyUnavailableError } from "../../../../connectors/dependency-unavailable";
import { deepRedactSecrets } from "@lobu/core";
import {
	GetRunAction,
	LIST_RUNS_DEFAULT_EXCLUDED_RUN_TYPES,
	ListActivityAction,
	ListRunsAction,
	type ManageOperationsResult,
} from "../schemas";
import type { Static } from "@sinclair/typebox";
import { trustedSessionAutomation } from "../../../../automations/automation-source";
import {
	getDb,
	pgBigintArray,
	pgTextArray,
} from "../../../../db/client";
import { GATEWAY_INLINE_OWNER_PREFIX } from "../../../../runs/run-lease";
import { runFailureCode } from "../../../../runs/run-outcome";
import { describeNonDeviceWorkerId } from "../../../../utils/device-worker-id";
import { ToolUserError, withFailureCode } from "../../../../utils/errors";
import type { ToolContext } from "../../../registry";
import { isPublicReader } from "../../../access-control";
import type { ConnectorPolicyPrincipal } from "../../../../authz/connector-policy";
import { resolvePolicyPrincipal } from "../../../../authz/policy-principal";
import { compileProposedChangeVisibility, compileRunConnectionVisibility } from "../../../../authz/connection-visibility";
import { type EventReadScope, eventReadScopeFromToolContext } from "../../../../authz/event-read-scope";
import { recordSourceReads } from "../../../../authz/private-reads";
import { listOrgActivity } from "../activity-feed";
import { ENTITY_CHANGE_ACTION_KEYS } from "../../run-decider";
import { HELD_ACTION_KEY } from "../../action-tool-registry";
import { heldActionFor, heldActionResultFor } from "../../held-actions";
import {
	MANAGE_SKILLS_ACTION_KEY,
	mayReadSkillBodies,
	skillProposalEventCopy,
} from "../../manage_skills";
export async function handleListActivity(
	args: Static<typeof ListActivityAction>,
	ctx: ToolContext,
): Promise<ManageOperationsResult> {
	const sql = getDb();
	const orgRows = (await sql`
    SELECT slug FROM organization WHERE id = ${ctx.organizationId} LIMIT 1
  `) as unknown as Array<{ slug: string }>;
	const ownerSlug = orgRows[0]?.slug ?? ctx.organizationId;
	const result = await listOrgActivity({
		organizationId: ctx.organizationId,
		userId: ctx.userId,
		automationReadPrincipalId: ctx.automationReadPrincipalId,
		restrictions: (await eventReadScopeFromToolContext(sql, ctx)).restrictions,
		ownerSlug,
		limit: args.limit,
		includeNotifications: args.include_notifications,
		includeRuns: args.include_runs,
		aggregate: args.aggregate,
		kinds: args.kinds,
		agentId: args.agent_id,
		caller: ctx,
	});
	return {
		action: "list_activity",
		items: result.items,
		total: result.total,
		limit: result.limit,
	};
}

function publicAutomationFields(value: unknown): unknown {
	if (
		value === null ||
		typeof value !== "object" ||
		Array.isArray(value)
	) {
		return value;
	}
	const {
		automation_id: automationId,
		...publicRef
	} = value as Record<string, unknown>;
	return automationId == null
		? publicRef
		: { ...publicRef, automation_id: automationId };
}

/** A held skill write's body is shown only to a reader allowed to see skill bodies. */
async function skillBodiesFor(
	rows: ReadonlyArray<Record<string, unknown>>,
	ctx: ToolContext,
): Promise<boolean> {
	return rows.some((row) => row.operation_key === MANAGE_SKILLS_ACTION_KEY)
		? mayReadSkillBodies(ctx)
		: true;
}

function publicRunRecord(
	{ proposal_readable: proposalReadable, ...stored }: Record<string, unknown>,
	skillBodies: boolean,
	ctx: ToolContext,
): Record<string, unknown> {
	const row: Record<string, unknown> = proposalReadable
		? stored
		: { ...stored, input: null, output: null, error_message: null };
	const dependency = row.run_type === "action" && typeof row.error_message === "string"
		? parseDependencyUnavailableError(row.error_message) : null;
	const publicRecord: Record<string, unknown> = {
		...row,
		...(dependency ? { error_message: dependency.message } : {}),
		input:
			row.run_type === "internal" &&
			ENTITY_CHANGE_ACTION_KEYS.some(
				(actionKey) => actionKey === row.operation_key,
			)
				? publicAutomationFields(row.input)
				: row.operation_key === MANAGE_SKILLS_ACTION_KEY && !skillBodies
					? skillProposalEventCopy(row.input)
					: row.operation_key === HELD_ACTION_KEY && row.input !== null
						? heldActionFor(ctx, row.input)
						: row.input,
		...(row.operation_key === HELD_ACTION_KEY && row.input !== null
			? {
				output: heldActionResultFor(ctx, row.input, row.output),
				error_message: heldActionResultFor(ctx, row.input, row.error_message),
			}
			: {}),
		initiator_ref:
			row.initiator_kind === "automation"
				? publicAutomationFields(row.initiator_ref)
				: row.initiator_ref,
	};
	const { created_at, completed_at, expires_at, ...redactable } = publicRecord;
	return {
		...(deepRedactSecrets(redactable) as Record<string, unknown>),
		created_at,
		completed_at,
		...(expires_at !== undefined ? { expires_at } : {}),
	};
}

/**
 * A run on a connection is readable exactly when that connection is: its input
 * and output are the connection's data. Shared by list_runs (count and page,
 * so `total` cannot leak hidden runs) and get_run (a hidden run reads as a
 * missing one). The fragment embeds only server-derived values, escaped.
 */
function runVisibilitySql(read: EventReadScope): string {
  return compileRunConnectionVisibility(read.scope, "r", read.restrictions);
}

/**
 * The device a run is attributed to — the ONE definition shared by list_runs'
 * projection, its `device_worker_id` filter, and get_run (#3213).
 *
 * Immutable, write-time attribution only: `target_device_worker_id` is stamped
 * at creation, `executed_by_device_worker_id` atomically at claim. Never fall
 * back to `connections.device_worker_id` — that is the connection's CURRENT,
 * mutable pin, so reading it here retroactively rewrote which device
 * already-completed runs reported, and let a re-pin sweep historical runs
 * onto the new device. Gateway-inline runs execute in the server process and
 * are never device-attributed.
 *
 * A run with BOTH columns NULL is therefore unattributed — it is not listable
 * under any device. That is deliberate: rows predating the 20260903120000
 * migration (which adds the columns without a backfill), plus the occasional
 * sync created while its connection carried no pin, have no write-time record
 * of where they ran, so the only available answer is the mutable pin — #3213's
 * defect itself. Reporting "unknown" beats reporting a guess that a later
 * re-pin silently rewrites. `target_device_worker_id` and
 * `executed_by_device_worker_id` stay projected so a caller can tell the
 * difference between unattributed and attributed-elsewhere.
 */
function runDeviceAttribution(sql: ReturnType<typeof getDb>) {
  return sql`
    CASE
      WHEN starts_with(r.claimed_by, ${GATEWAY_INLINE_OWNER_PREFIX}) THEN NULL
      ELSE COALESCE(r.executed_by_device_worker_id, r.target_device_worker_id)
    END`;
}

/**
 * Results of runs this caller did not start carry what those runs read: an
 * operation its connection's data, an Automation run everything on its list.
 * A caller's own operation was recorded when it was made, unless it then
 * waited for someone's approval.
 */
async function recordResultReads(
  ctx: ToolContext,
  rows: ReadonlyArray<Record<string, unknown>>,
): Promise<void> {
  const acting = trustedSessionAutomation(ctx)?.runId;
  const recorded = (row: Record<string, unknown>) => acting != null &&
    (Number(row.id) === acting || (Number(row.parent_run_id) === acting && row.approval_status !== "approved"));
  const results = rows.filter((row) => (row.output != null || row.error_message != null) && !recorded(row));
  await recordSourceReads(ctx, "earlier_run", {
    connectionIds: results.flatMap((row) => row.connection_id == null ? [] : [Number(row.connection_id)]),
    runIds: results.flatMap((row) => row.run_type === "automation" ? [Number(row.id)] : []),
  });
}

export async function handleListRuns(
	args: Static<typeof ListRunsAction>,
	ctx: ToolContext,
): Promise<ManageOperationsResult> {
  const limit = args.limit ?? 20;
  if ((args.before_id == null) !== (args.before_created_at == null)) {
    throw new ToolUserError(
      "before_id and before_created_at must be provided together",
      400,
    );
  }
  // Keyset pagination short-circuits offset whenever a cursor is supplied.
  const hasCursor = args.before_id != null && args.before_created_at != null;
  const offset = hasCursor ? 0 : (args.offset ?? 0);

  // Date-range bounds are validated up front so a bad value is a clean caller
  // error instead of a mid-query Postgres cast failure.
  for (const field of [
    "created_after",
    "created_before",
    "before_created_at",
  ] as const) {
    const value = args[field];
    if (value != null && Number.isNaN(Date.parse(value))) {
      throw new ToolUserError(
        `${field} must be an ISO 8601 timestamp (got '${value}')`,
        400,
      );
    }
  }

  const sql = getDb();
  const read = await eventReadScopeFromToolContext(sql, ctx);

  // Shared WHERE fragment so the count and page queries can't drift apart.
  let where = sql`r.organization_id = ${ctx.organizationId} ${sql.unsafe(runVisibilitySql(read))}`;
  if (args.run_types && args.run_types.length > 0) {
    // fetch_types:false means JS arrays aren't auto-serialized — use the
    // PG array-literal helpers (see db/client.ts).
    where = sql`${where} AND r.run_type = ANY(${pgTextArray(args.run_types)}::text[])`;
  } else {
    // Default operational view: hide the chat-message transport lane (complete
    // replies + per-delta streaming fragments) that otherwise buries real run
    // history (#2051). Naming run_types explicitly opts back in.
    where = sql`${where} AND r.run_type <> ALL(${pgTextArray([...LIST_RUNS_DEFAULT_EXCLUDED_RUN_TYPES])}::text[])`;
  }
  // connection scope: scalar connection_id (REST/SDK) or an explicit id list.
  // Device scope is deliberately NOT a connection scope — see
  // runDeviceAttribution.
  if (args.connection_id != null) {
    where = sql`${where} AND r.connection_id = ${args.connection_id}`;
  }
  if (args.connection_ids && args.connection_ids.length > 0) {
    where = sql`${where} AND r.connection_id = ANY(${pgBigintArray(args.connection_ids)}::bigint[])`;
  }
  if (args.feed_ids && args.feed_ids.length > 0) {
    where = sql`${where} AND r.feed_id = ANY(${pgBigintArray(args.feed_ids)}::bigint[])`;
  }
  if (args.device_worker_id) {
    const notADeviceId = await describeNonDeviceWorkerId(sql, args.device_worker_id, ctx.userId);
    if (notADeviceId) throw new ToolUserError(notADeviceId, 400);
    // Same expression as the projected `device_worker_id`, so the filter can
    // never again answer a different question than the field it filters on.
    where = sql`${where} AND ${runDeviceAttribution(sql)} = ${args.device_worker_id}::uuid`;
  }
  if (args.connector_key) {
    where = sql`${where} AND r.connector_key = ${args.connector_key}`;
  }
  if (args.operation_key) {
    where = sql`${where} AND r.action_key = ${args.operation_key}`;
  }
  if (args.status) {
    where = sql`${where} AND r.status = ${args.status}`;
  }
  if (args.created_after) {
    where = sql`${where} AND r.created_at >= ${args.created_after}::timestamptz`;
  }
  if (args.created_before) {
    where = sql`${where} AND r.created_at < ${args.created_before}::timestamptz`;
  }
  if (args.approval_status) {
    where = sql`${where} AND r.approval_status = ${args.approval_status}`;
  }
  if (args.automation_ids && args.automation_ids.length > 0) {
    where = sql`${where} AND r.automation_id = ANY(${pgBigintArray(args.automation_ids)}::bigint[])`;
  }

  const countQuery = sql`SELECT COUNT(*)::int AS total FROM runs r WHERE ${where}`;

  let pageWhere = where;
  if (hasCursor) {
    pageWhere = sql`${pageWhere} AND (r.created_at, r.id) < (${args.before_created_at}::timestamptz, ${args.before_id})`;
  }
  const query = sql`
    SELECT r.id, r.run_type, r.automation_id AS automation_id, r.parent_run_id, r.connection_id, r.feed_id, r.connector_key, r.connector_version,
           r.action_key AS operation_key, r.action_input AS input,
           CASE WHEN r.run_metadata->>${DEVICE_QUERY_RESULT_KEY} = 'true' THEN NULL ELSE r.action_output END AS output,
           r.approval_status, r.status, r.error_message, r.items_collected, r.checkpoint,
           r.run_metadata->>'error_code' AS stored_error_code,
           r.created_at, r.completed_at,
           r.initiator_kind, r.initiator_ref, r.created_by_user_id,
           r.policy_principal_kind, r.policy_principal_id,
           f.feed_key, f.display_name AS feed_display_name,
           c.display_name AS connection_display_name,
           r.target_device_worker_id,
           r.executed_by_device_worker_id,
           ${sql.unsafe(compileProposedChangeVisibility("r", read.restrictions))} AS proposal_readable,
           ${runDeviceAttribution(sql)} AS device_worker_id
    FROM runs r
    LEFT JOIN feeds f ON f.id = r.feed_id
    LEFT JOIN connections c ON c.id = r.connection_id
    WHERE ${pageWhere}
    ORDER BY r.created_at DESC, r.id DESC
    LIMIT ${limit + 1} OFFSET ${offset}
  `;

  const [countResult, rows] = await Promise.all([countQuery, query]);
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  await recordResultReads(ctx, pageRows);
  // The caller a policy decided for, named once per distinct caller on the page.
  // An anonymous reader of a public workspace never learns who asked.
  const publicReader = isPublicReader(ctx);
  const principals = new Map<string, Promise<ConnectorPolicyPrincipal>>();
  const policyPrincipalOf = (kind: string | null, id: string | null) => {
    if (kind === null || publicReader) return null;
    const key = JSON.stringify([kind, id]);
    let principal = principals.get(key);
    if (!principal) {
      principal = resolvePolicyPrincipal(sql, ctx.organizationId, { kind, id });
      principals.set(key, principal);
    }
    return principal;
  };
  const skillBodies = await skillBodiesFor(pageRows, ctx);
  const runs = await Promise.all(
    pageRows.map(async ({ policy_principal_kind, policy_principal_id, stored_error_code, ...row }) => ({
      ...publicRunRecord(row, skillBodies, ctx),
      error_code: runFailureCode(row.run_type, row.error_message, stored_error_code),
      policy_principal: await policyPrincipalOf(
        policy_principal_kind as string | null,
        policy_principal_id as string | null,
      ),
    })),
  );

  return {
		action: "list_runs",
    runs,
    total: Number(countResult[0]?.total ?? 0),
    limit,
    offset,
    has_more: hasMore,
  };
}

export async function handleGetRun(
	args: Static<typeof GetRunAction>,
	ctx: ToolContext,
): Promise<ManageOperationsResult> {
  const sql = getDb();
  const read = await eventReadScopeFromToolContext(sql, ctx);
  // Include 'internal' runs (builder / entity-change approvals), not just
  // connector 'action' runs: list_runs surfaces them and approve/reject act on
  // them, so a caller that can list and approve an internal run must be able to
  // get_run it too. get_run must resolve ANY run_type that list_runs surfaces —
  // action, internal, automation, sync — not just action+internal. It uses the
  // SAME excluded-types set as the list_runs default so the two can never drift:
  // a run visible in the list is always fetchable here. Only the chat-message
  // transport lane (the list's default exclusion) stays unfetchable.
  const rows = await sql`
    SELECT r.id, r.automation_id AS automation_id, r.parent_run_id, r.connection_id, r.connector_key,
           r.action_key AS operation_key, r.action_input AS input,
           CASE WHEN r.run_metadata->>${DEVICE_QUERY_RESULT_KEY} = 'true' THEN NULL ELSE r.action_output END AS output,
           r.approval_status, r.status, r.error_message, r.run_type,
           r.run_metadata->>${DEVICE_QUERY_RESULT_KEY} = 'true' AS temporary_query,
           r.run_metadata->>'error_code' AS stored_error_code,
           r.created_at, r.completed_at,
           r.run_metadata->'operation_quota_receipt' AS quota_receipt,
           -- The run's deadline: an ask's answer-by time
           -- (notifications.send expires_at), or a lease/activation window.
           r.expires_at,
           r.initiator_kind, r.initiator_ref, r.created_by_user_id,
           -- How a device-executed Automation's local CLI ended, and the tail of
           -- what it printed. The worker has always written these four; nothing
           -- read them back, so a timed-out device Automation could only be
           -- diagnosed by querying the database directly. Single-row fetch only:
           -- output_tail is up to 2000 chars, too heavy for a list page.
           r.exit_reason, r.exit_code, r.exit_signal, r.output_tail,
           r.target_device_worker_id,
           r.executed_by_device_worker_id,
           ${sql.unsafe(compileProposedChangeVisibility("r", read.restrictions))} AS proposal_readable,
           ${runDeviceAttribution(sql)} AS device_worker_id,
           c.display_name AS connection_display_name
    FROM runs r
    LEFT JOIN connections c ON c.id = r.connection_id
    WHERE r.id = ${args.run_id}
      AND r.organization_id = ${ctx.organizationId}
      AND r.run_type <> ALL(${pgTextArray([...LIST_RUNS_DEFAULT_EXCLUDED_RUN_TYPES])}::text[])
      ${sql.unsafe(runVisibilitySql(read))}
    LIMIT 1
  `;
	if (rows.length === 0) return withFailureCode({ error: "Run not found" }, "NOT_FOUND");
	const { stored_error_code, quota_receipt, temporary_query: temporaryQuery, ...row } = rows[0] as Record<string, unknown>;
	const refusal = quotaRefusal(Number(row.id), { error_code: stored_error_code, operation_quota_receipt: quota_receipt });
  if (temporaryQuery && row.status === "completed" && ctx.userId) {
    row.output = await consumeDeviceQueryResult(Number(row.id), ctx.organizationId, { userId: ctx.userId });
  }
  await recordResultReads(ctx, [row]);
	return {
		action: "get_run",
		run: publicRunRecord(
			{
				...row,
        ...(refusal ? { reason: refusal.reason, retry_at: refusal.retry_at, error_message: quotaRefusalMessage(refusal) } : {}),
				expires_at: row.expires_at == null ? null : new Date(row.expires_at as string | Date).toISOString(),
				error_code: runFailureCode(row.run_type, row.error_message, stored_error_code),
			},
			await skillBodiesFor(rows, ctx),
			ctx,
		),
	};
}
