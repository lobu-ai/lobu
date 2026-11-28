/**
 * operations.list_runs — operational filters + streaming-noise exclusion (#2051).
 *
 * A production MCP run showed list_runs mixing connector actions, feed syncs,
 * automation runs, AND every chat-message transport row (complete replies and
 * per-delta streaming fragments are each a `runs` row with
 * run_type='chat_message'). Real operation history was buried under tens of
 * thousands of streaming fragments.
 *
 * Proves:
 *  - default list EXCLUDES 'chat_message' transport runs;
 *  - explicit run_types:['chat_message'] still returns them (trace view);
 *  - trace input secrets are redacted without corrupting run timestamps;
 *  - new connector_key filter narrows to one connector;
 *  - new created_after / created_before date-range filters work;
 *  - invalid date input is a clean error, not a SQL failure.
 */

import { beforeAll, describe, expect, it } from "vitest";
import type { Env } from "../../../index";
import { publicVisitorContext } from "../../../authz/public-browse-context";
import { manageOperations } from "../../../tools/admin/manage_operations";
import type { ToolContext } from "../../../tools/registry";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import {
	addUserToOrganization,
	createTestConnection,
	createTestOrganization,
	createTestUser,
} from "../../setup/test-fixtures";

const env = {} as Env;

describe("manage_operations list_runs — operational filters (#2051)", () => {
	let orgId: string;
	let githubConnId: number;
	let slackConnId: number;

	const ctx = (): ToolContext => ({
		organizationId: orgId,
		userId: "list-runs-owner",
		memberRole: "owner",
		isAuthenticated: true,
		tokenType: "oauth",
		scopes: ["mcp:admin"],
		scopedToOrg: false,
		allowCrossOrg: false,
	});

	const insertRun = async (opts: {
		run_type: string;
		connection_id?: number | null;
		connector_key?: string | null;
		action_key?: string | null;
		action_input?: Record<string, unknown> | null;
		status?: string;
		created_at?: string;
	}): Promise<number> => {
		const db = getTestDb();
		const [row] = (await db`
      INSERT INTO runs (organization_id, run_type, connection_id, connector_key, action_key, action_input, status, created_at, run_at)
      VALUES (
        ${orgId}, ${opts.run_type}, ${opts.connection_id ?? null},
        ${opts.connector_key ?? null}, ${opts.action_key ?? null},
        ${opts.action_input ? db.json(opts.action_input) : null},
        ${opts.status ?? "completed"},
        ${opts.created_at ?? new Date().toISOString()},
        ${opts.created_at ?? new Date().toISOString()}
      )
      RETURNING id
    `) as unknown as Array<{ id: number }>;
		return Number(row.id);
	};

	const listRuns = async (
		extra: Record<string, unknown> = {},
	): Promise<{
		runs: Array<Record<string, unknown>>;
		total: number;
		has_more: boolean;
	}> => {
		const res = (await manageOperations(
			{ action: "list_runs", limit: 100, ...extra },
			env,
			ctx(),
		)) as {
			runs?: Array<Record<string, unknown>>;
			total?: number;
			has_more?: boolean;
		};
		expect(res.runs, JSON.stringify(res)).toBeDefined();
		return {
			runs: res.runs ?? [],
			total: Number(res.total ?? 0),
			has_more: res.has_more === true,
		};
	};

	beforeAll(async () => {
		await cleanupTestDatabase();
		const org = await createTestOrganization({ name: "ListRuns Filters" });
		orgId = org.id;
		const github = await createTestConnection({
			organization_id: orgId,
			connector_key: "github",
		});
		githubConnId = github.id;
		const slack = await createTestConnection({
			organization_id: orgId,
			connector_key: "slack",
		});
		slackConnId = slack.id;

		// Operational runs.
		await insertRun({
			run_type: "action",
			connection_id: githubConnId,
			connector_key: "github",
			action_key: "create_issue",
			created_at: "2026-07-10T12:00:00Z",
		});
		await insertRun({
			run_type: "sync",
			connection_id: slackConnId,
			connector_key: "slack",
			created_at: "2026-07-12T12:00:00Z",
		});
		await insertRun({
			run_type: "automation",
			created_at: "2026-07-14T12:00:00Z",
		});
		// Chat transport noise: complete reply + streaming fragments all land as
		// run_type='chat_message' rows via the thread_response queue.
		for (let i = 0; i < 5; i++) {
			await insertRun({
				run_type: "chat_message",
				action_key: "thread_response",
				action_input:
					i === 0
						? {
								runJobToken: "live-worker-bearer",
								nested: { authorization: "Bearer live-worker-bearer" },
								safe: "trace context",
							}
						: null,
				created_at: `2026-07-15T12:00:0${i}Z`,
			});
		}
	});

	it("excludes chat_message transport runs from the default operational list", async () => {
		const { runs } = await listRuns();
		const types = new Set(runs.map((r) => r.run_type));
		expect(types.has("chat_message")).toBe(false);
		// Operational lanes still present.
		expect(types.has("action")).toBe(true);
		expect(types.has("sync")).toBe(true);
		expect(types.has("automation")).toBe(true);
	});

	it("default total also excludes the transport noise", async () => {
		const { total } = await listRuns();
		expect(total).toBe(3);
	});

	it("explicit run_types:['chat_message'] still exposes the trace view", async () => {
		const { runs, total } = await listRuns({ run_types: ["chat_message"] });
		expect(total).toBe(5);
		expect(runs.every((r) => r.run_type === "chat_message")).toBe(true);
	});

	it("redacts bearer credentials from the explicit trace view", async () => {
		const { runs } = await listRuns({ run_types: ["chat_message"] });
		const credentialBearing = runs.find(
			(run) =>
				(run.input as { safe?: string } | null)?.safe === "trace context",
		);
		expect(credentialBearing?.input).toEqual({
			runJobToken: "__LOBU_REDACTED__",
			nested: { authorization: "__LOBU_REDACTED__" },
			safe: "trace context",
		});
		expect(JSON.stringify(credentialBearing)).not.toContain(
			"live-worker-bearer",
		);
		expect(credentialBearing?.created_at).toBeInstanceOf(Date);
		expect((credentialBearing?.created_at as Date).toISOString()).toBe(
			"2026-07-15T12:00:00.000Z",
		);
	});

	it("filters by connector_key", async () => {
		const { runs, total, has_more } = await listRuns({
			connector_key: "github",
			limit: 1,
		});
		expect(total).toBe(1);
		expect(has_more).toBe(false);
		expect(runs[0]?.connector_key).toBe("github");
		expect(runs[0]?.operation_key).toBe("create_issue");
	});

	it("computes has_more from a hidden sentinel for offset and keyset pages", async () => {
		const first = await listRuns({ limit: 1, offset: 0 });
		expect(first.runs).toHaveLength(1);
		expect(first.total).toBe(3);
		expect(first.has_more).toBe(true);

		const last = await listRuns({ limit: 1, offset: 2 });
		expect(last.runs).toHaveLength(1);
		expect(last.has_more).toBe(false);

		const firstRun = first.runs[0];
		const second = await listRuns({
			limit: 1,
			before_id: firstRun.id,
			before_created_at: (firstRun.created_at as Date).toISOString(),
		});
		expect(second.runs).toHaveLength(1);
		expect(second.has_more).toBe(true);

		const secondRun = second.runs[0];
		const third = await listRuns({
			limit: 1,
			before_id: secondRun.id,
			before_created_at: (secondRun.created_at as Date).toISOString(),
		});
		expect(third.runs).toHaveLength(1);
		expect(third.has_more).toBe(false);
	});

	it("filters by created_after / created_before date range", async () => {
		const { runs, total } = await listRuns({
			created_after: "2026-07-11T00:00:00Z",
			created_before: "2026-07-13T00:00:00Z",
		});
		expect(total).toBe(1);
		expect(runs[0]?.run_type).toBe("sync");
	});

	it("rejects an unparseable date bound cleanly", async () => {
		await expect(
			manageOperations(
				{ action: "list_runs", created_after: "not-a-date" },
				env,
				ctx(),
			),
		).rejects.toThrow(/created_after/i);
	});

	it("rejects incomplete or invalid keyset cursors cleanly", async () => {
		await expect(
			manageOperations(
				{ action: "list_runs", before_id: 1 },
				env,
				ctx(),
			),
		).rejects.toThrow(/before_id.*before_created_at/i);
		await expect(
			manageOperations(
				{
					action: "list_runs",
					before_id: 1,
					before_created_at: "not-a-date",
				},
				env,
				ctx(),
			),
		).rejects.toThrow(/before_created_at/i);
	});
});

/**
 * A member's private OAuth connection in a public workspace: the runs of that
 * connection carry the member's operation input and output, including
 * attachment download URLs. They follow the connection's visibility, so only
 * its creator reads them; another member, an owner who is not the creator,
 * and an anonymous reader of the public org see neither the rows, nor their
 * count, nor a get_run that differs from a missing run.
 */
describe("manage_operations list_runs / get_run — private connection runs", () => {
	let orgId: string;
	let creatorId: string;
	let otherMemberId: string;
	let ownerId: string;
	let privateConnId: number;
	let privateRunId: number;
	let orgRunId: number;
	let unscopedRunId: number;
	const capture = "https://files.example.test/lobu/api/v1/files/synthetic-capture?token=t";

	const memberCtx = (userId: string, memberRole: string): ToolContext => ({
		organizationId: orgId,
		userId,
		memberRole,
		isAuthenticated: true,
		tokenType: "oauth",
		scopes: ["mcp:read"],
		scopedToOrg: false,
		allowCrossOrg: false,
	});
	// Resolved lazily: it.each rows are built before beforeAll creates the users.
	const readers: Array<[string, () => ToolContext]> = [
		["another member", () => memberCtx(otherMemberId, "member")],
		["an owner who is not the creator", () => memberCtx(ownerId, "owner")],
		[
			"an anonymous public-org reader",
			() =>
				publicVisitorContext(orgId, {
					requestUrl: "https://lobu.example.test/api/runs",
					baseUrl: "https://lobu.example.test",
				}),
		],
	];

	const listRunsAs = async (ctx: ToolContext, extra: Record<string, unknown> = {}) => {
		const res = (await manageOperations(
			{ action: "list_runs", limit: 100, ...extra },
			env,
			ctx,
		)) as { runs?: Array<Record<string, unknown>>; total?: number };
		expect(res.runs, JSON.stringify(res)).toBeDefined();
		return { runs: res.runs ?? [], total: Number(res.total ?? 0) };
	};
	const getRunAs = async (ctx: ToolContext, runId: number) =>
		(await manageOperations(
			{ action: "get_run", run_id: runId },
			env,
			ctx,
		)) as Record<string, unknown>;

	beforeAll(async () => {
		const org = await createTestOrganization({
			name: "Private Connection Runs",
			visibility: "public",
		});
		orgId = org.id;
		const creator = await createTestUser();
		const otherMember = await createTestUser();
		const owner = await createTestUser();
		creatorId = creator.id;
		otherMemberId = otherMember.id;
		ownerId = owner.id;
		await addUserToOrganization(creatorId, orgId, "member");
		await addUserToOrganization(otherMemberId, orgId, "member");
		await addUserToOrganization(ownerId, orgId, "owner");

		const privateConn = await createTestConnection({
			organization_id: orgId,
			connector_key: "synthetic_personal",
			visibility: "private",
			created_by: creatorId,
			createDefaultFeed: false,
		});
		privateConnId = privateConn.id;
		const orgConn = await createTestConnection({
			organization_id: orgId,
			connector_key: "synthetic_shared",
			visibility: "org",
			created_by: creatorId,
			createDefaultFeed: false,
		});

		const db = getTestDb();
		const inserted = (await db`
      INSERT INTO runs (organization_id, run_type, connection_id, connector_key, action_key, action_input, action_output, status, created_by_user_id, created_at, run_at)
      VALUES
        (${orgId}, 'action', ${privateConnId}, 'synthetic_personal', 'capture_screen',
         ${db.json({ note: "private input" })},
         ${db.json({ state: "private state", attachments: [{ artifact_id: "synthetic-capture", download_url: capture }] })},
         'completed', ${creatorId}, now(), now()),
        (${orgId}, 'action', ${orgConn.id}, 'synthetic_shared', 'shared_read',
         ${db.json({ note: "shared input" })}, ${db.json({ state: "shared state" })},
         'completed', ${creatorId}, now(), now()),
        (${orgId}, 'automation', NULL, NULL, NULL, NULL, NULL, 'completed', NULL, now(), now())
      RETURNING id
    `) as unknown as Array<{ id: number }>;
		privateRunId = Number(inserted[0].id);
		orgRunId = Number(inserted[1].id);
		unscopedRunId = Number(inserted[2].id);
	});

	it("lists the private connection's run, with its output, to its creator", async () => {
		const { runs, total } = await listRunsAs(memberCtx(creatorId, "member"));
		expect(new Set(runs.map((r) => Number(r.id)))).toEqual(
			new Set([privateRunId, orgRunId, unscopedRunId]),
		);
		expect(total).toBe(3);
		expect(JSON.stringify(runs)).toContain(capture);
		const own = await getRunAs(memberCtx(creatorId, "member"), privateRunId);
		expect((own.run as Record<string, unknown> | undefined)?.id).toBe(privateRunId);
	});

	it.each(readers)("hides the private connection's runs and count from %s", async (_, readerCtx) => {
		const ctx = readerCtx();
		const { runs, total } = await listRunsAs(ctx);
		expect(new Set(runs.map((r) => Number(r.id)))).toEqual(
			new Set([orgRunId, unscopedRunId]),
		);
		expect(total).toBe(2);
		expect(JSON.stringify(runs)).not.toContain(capture);

		const scoped = await listRunsAs(ctx, { connection_id: privateConnId });
		expect(scoped).toEqual({ runs: [], total: 0 });
	});

	it.each(readers)("answers get_run for the private run as if it did not exist, to %s", async (_, readerCtx) => {
		const ctx = readerCtx();
		const hidden = await getRunAs(ctx, privateRunId);
		const missing = await getRunAs(ctx, privateRunId + 1_000_000);
		expect(hidden).toEqual(missing);
		expect(hidden.run).toBeUndefined();

		const shared = await getRunAs(ctx, orgRunId);
		expect((shared.run as Record<string, unknown> | undefined)?.id).toBe(orgRunId);
		const unscoped = await getRunAs(ctx, unscopedRunId);
		expect((unscoped.run as Record<string, unknown> | undefined)?.id).toBe(unscopedRunId);
	});

	// Runs last: it soft-deletes the connections the earlier cases read.
	it("keeps the rule after the connections are soft-deleted", async () => {
		await getTestDb()`
      UPDATE connections SET deleted_at = now() WHERE organization_id = ${orgId}
    `;
		const creator = await listRunsAs(memberCtx(creatorId, "member"));
		expect(creator.total).toBe(3);
		const other = await listRunsAs(memberCtx(otherMemberId, "member"));
		expect(new Set(other.runs.map((r) => Number(r.id)))).toEqual(
			new Set([orgRunId, unscopedRunId]),
		);
		expect(other.total).toBe(2);
	});
});
