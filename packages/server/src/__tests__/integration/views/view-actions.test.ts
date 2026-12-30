/**
 * View actions through the template-action chokepoint's second source.
 *
 * Covers: a declared action appends ONE event (`origin_type =
 * 'view_interaction'`) and enqueues Automations like the template path; the
 * same interaction_id is idempotent; an undeclared action is rejected; an
 * action removed from the CURRENT view stops working; unknown views 404;
 * an emits kind the registry does not know is a 422 at save and at click, and
 * saves use the committed registry even with a stale replica cache;
 * unauthenticated callers get 401; every fire emits the `view:<key>` SSE invalidation.
 *
 * An action that `updates` an entity writes its declared fields through the
 * shared entity update path in the receipt's transaction: the patch, the
 * schema's stamps, the canonical change event and the receipt commit together
 * or not at all, a replay returns the original result, a human-owned field
 * defers to an approval, and the write never claims field ownership.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../../../index";
import { upsertEntityApprovalPolicy } from "../../../authz/entity-policy";
import { compileEntityRule } from "../../../authz/entity-rule-executor";
import { reconcileConnectorRelationshipClaims } from "../../../utils/relationship-claims";
import { subscribe } from "../../../events/emitter";
import {
	invokeViewAction,
	type TrustedTemplateActor,
} from "../../../interactions/template-event-actions";
import { executeTool, type AuthContext } from "../../../tools/execute";
import { ToolUserError } from "../../../utils/errors";
import { ensureMemberEntityType } from "../../../utils/member-entity-type";
import { primeMemberEventKinds } from "../../../utils/event-kind-validation";
import { initWorkspaceProvider } from "../../../workspace";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import { viewModule } from "./view-module";
import {
	addUserToOrganization,
	createTestAgent,
	createTestOrganization,
	createTestEntity,
	createTestConnection,
	createTestEvent,
	createTestSession,
	createTestUser,
} from "../../setup/test-fixtures";
import { post } from "../../setup/test-helpers";

import { useViewValidator } from "../../setup/view-validator";

const TEST_ENV: Env = {
	ENVIRONMENT: "test",
	DATABASE_URL: process.env.DATABASE_URL,
	JWT_SECRET: "test-jwt-secret-for-testing-only",
	BETTER_AUTH_SECRET: "test-auth-secret-for-testing-only",
	MAX_CONSECUTIVE_FAILURES: "3",
	RATE_LIMIT_ENABLED: "false",
};
useViewValidator(TEST_ENV);


const VIEW_SOURCE = "export default function Retry() { return null; }";

function actor(userId: string): TrustedTemplateActor {
	return { platform: "lobu", platformUserId: userId, userId };
}

describe("view actions", () => {
	let orgId: string;
	let orgSlug: string;
	let ownerId: string;
	let ownerCtx: AuthContext;
	let memberCtx: AuthContext;
	let readOnlyMemberCtx: AuthContext;

	const baseCtx = (userId: string): AuthContext => ({
		organizationId: orgId,
		tokenOrganizationId: orgId,
		userId,
		memberRole: "owner",
		agentId: null,
		requestedAgentId: null,
		isAuthenticated: true,
		clientId: null,
		scopes: ["mcp:read", "mcp:write", "mcp:admin"],
		tokenType: "oauth",
		requestUrl: `http://localhost/api/${orgId}`,
		baseUrl: "",
		scopedToOrg: true,
		allowCrossOrg: false,
	});

	async function setView(
		key: string,
		source: string,
		actions: Record<string, { emits: string }>
	) {
		return (await executeTool(
			"manage_views",
			{
				action: "set",
				source_code: viewModule({ key, attach: [], actions }, source),
			},
			TEST_ENV,
			ownerCtx
		)) as { written: boolean };
	}

	beforeAll(async () => {
		await cleanupTestDatabase();
		await initWorkspaceProvider();
	});

	beforeEach(async () => {
		await cleanupTestDatabase();
		const org = await createTestOrganization({ name: "view actions e2e" });
		orgId = org.id;
		orgSlug = org.slug;
		const owner = await createTestUser({ email: "view-actions@test.com" });
		ownerId = owner.id;
		await addUserToOrganization(owner.id, org.id, "owner");
		ownerCtx = baseCtx(owner.id);
		const member = await createTestUser({ email: "view-actions-member@test.com" });
		await addUserToOrganization(member.id, org.id, "member");
		memberCtx = {
			...baseCtx(member.id),
			memberRole: "member",
			scopes: ["mcp:read", "mcp:write"],
		};
		readOnlyMemberCtx = {
			...baseCtx(member.id),
			memberRole: "member",
			scopes: ["mcp:read"],
		};
		// Declare the kinds under test on the org-wide $member registry so
		// the chokepoint exercises real kind validation, not permissive mode.
		// ensureMemberEntityType primes the pod cache with the DEFAULT kinds,
		// so re-prime with the merged registry after updating the row.
		await ensureMemberEntityType(org.id);
		const viewKinds = {
			"test.poked": { description: "A view action fired" },
		};
		const sql = getTestDb();
		await sql`
      UPDATE entity_types
      SET event_kinds = ${sql.json(viewKinds)}
      WHERE slug = '$member' AND organization_id = ${org.id}
    `;
		primeMemberEventKinds(org.id, viewKinds);
	});


  it("binds a kind-only view action to its readable event and rejects a changed subject", async () => {
    await executeTool("manage_views", {
      action: "set",
      source_code: viewModule({
        key: "event-poke",
        attach: [{ event: "test.poked" }],
        actions: { retry: { emits: "test.poked" } },
      }, VIEW_SOURCE),
    }, TEST_ENV, ownerCtx);
    const source = await executeTool("save_memory", {
      content: "Action source", semantic_type: "test.poked",
    }, TEST_ENV, ownerCtx) as { id: number };
    const other = await executeTool("save_memory", {
      content: "Another source", semantic_type: "test.poked",
    }, TEST_ENV, ownerCtx) as { id: number };
    const args = {
      view: "event-poke", action: "retry", value: { source_event_id: other.id },
      scope: { event: source.id }, interaction_id: "event-bound-click",
    };
    await expect(executeTool("invoke_view_action", {
      ...args, scope: undefined,
    }, TEST_ENV, ownerCtx)).rejects.toMatchObject({ httpStatus: 400 });
    const first = await executeTool("invoke_view_action", args, TEST_ENV, ownerCtx) as { event_id: number };
    const [receipt] = await getTestDb()`
      SELECT metadata FROM events WHERE id = ${first.event_id}
    `;
    expect(receipt.metadata.interaction.source_event_id).toBe(source.id);
    expect(receipt.metadata.value.source_event_id).toBe(other.id);
    await expect(executeTool("invoke_view_action", args, TEST_ENV, ownerCtx))
      .resolves.toMatchObject({ created: false, event_id: first.event_id });
    await expect(executeTool("invoke_view_action", {
      ...args, scope: { event: other.id },
    }, TEST_ENV, ownerCtx)).rejects.toMatchObject({ httpStatus: 409 });
    const replacement = await executeTool("save_memory", {
      content: "Updated source", semantic_type: "test.poked", supersedes_event_id: source.id,
    }, TEST_ENV, ownerCtx) as { id: number };
    const opened = await executeTool("open_view", {
      key: "event-poke", scope: { event: source.id },
    }, TEST_ENV, ownerCtx) as { scope: { event: number } };
    expect(opened.scope.event).toBe(replacement.id);
    await expect(executeTool("invoke_view_action", {
      ...args, interaction_id: "stale-subject",
    }, TEST_ENV, ownerCtx)).rejects.toMatchObject({ httpStatus: 409 });
    await expect(executeTool("invoke_view_action", args, TEST_ENV, ownerCtx))
      .resolves.toMatchObject({ created: false, event_id: first.event_id });
    await expect(executeTool("invoke_view_action", {
      ...args, interaction_id: "missing-event", scope: { event: 999999999 },
    }, TEST_ENV, ownerCtx)).rejects.toMatchObject({ httpStatus: 404 });
  });

  it("keeps the event emitted from a private connection's event with that connection's creator", async () => {
    await executeTool("manage_views", {
      action: "set",
      source_code: viewModule({
        key: "event-poke", attach: [{ event: "test.poked" }], actions: { retry: { emits: "test.poked" } },
      }, VIEW_SOURCE),
    }, TEST_ENV, ownerCtx);
    const poke = async (visibility: "private" | "org") => {
      const connection = await createTestConnection({
        organization_id: orgId, connector_key: "test.mailbox", created_by: ownerId, visibility, createDefaultFeed: false,
      });
      const source = await createTestEvent({
        organization_id: orgId, connection_id: connection.id, content: "Source", semantic_type: "test.poked",
      });
      const receipt = await executeTool("invoke_view_action", {
        view: "event-poke", action: "retry", value: { note: "from the source" },
        scope: { event: source.id }, interaction_id: `${visibility}-poke`,
      }, TEST_ENV, ownerCtx) as { event_id: number };
      const seen = async (ctx: AuthContext) => ((await executeTool("read_knowledge", {
        content_ids: [receipt.event_id],
      }, TEST_ENV, ctx)) as { content: unknown[] }).content.length;
      return { creator: await seen(ownerCtx), member: await seen(memberCtx) };
    };
    expect(await poke("private")).toEqual({ creator: 1, member: 0 });
    expect(await poke("org")).toEqual({ creator: 1, member: 1 });
  });

  it("registers and executes an entity-qualified action without copying its kind into the workspace registry", async () => {
    const entity = await createTestEntity({ name: "Action subject", entity_type: "ballot", organization_id: orgId });
    const sql = getTestDb();
    const kinds = { "ballot.opened": {}, "ballot.responded": {} };
    await sql`
      UPDATE entity_types SET event_kinds = ${sql.json(kinds)}
      WHERE organization_id = ${orgId} AND slug = 'ballot'
    `;
    await executeTool("manage_views", {
      action: "set",
      source_code: viewModule({
        key: "ballot-form",
        attach: [{ event: "ballot.opened", type: "ballot" }],
        actions: { retry: { emits: "ballot.responded" } },
      }, VIEW_SOURCE),
    }, TEST_ENV, ownerCtx);
    const source = await executeTool("save_memory", {
      content: "Choose an option", semantic_type: "ballot.opened", entity_ids: [entity.id],
    }, TEST_ENV, ownerCtx) as { id: number };
    const response = await executeTool("invoke_view_action", {
      view: "ballot-form", action: "retry", value: { choice: "yes" },
      scope: { event: source.id }, interaction_id: "qualified-response",
    }, TEST_ENV, ownerCtx) as { event_id: number };
    const [event] = await sql`SELECT to_json(entity_ids) AS entity_ids, semantic_type FROM events WHERE id = ${response.event_id}`;
    expect(event).toMatchObject({ entity_ids: [entity.id], semantic_type: "ballot.responded" });
    for (const attach of [[], [{ event: "ballot.opened" }], [{ event: "ballot.opened", type: "another-type" }]]) {
      await expect(executeTool("manage_views", {
        action: "set",
        source_code: viewModule({
          key: "unbound-ballot-form",
          attach,
          actions: { retry: { emits: "ballot.responded" } },
        }, VIEW_SOURCE),
      }, TEST_ENV, ownerCtx)).rejects.toMatchObject({ httpStatus: 422 });
    }
  });

	it("appends one view_interaction event for a declared action", async () => {
		await setView("poke-view", VIEW_SOURCE, { retry: { emits: "test.poked" } });
		const result = await invokeViewAction({
			organizationId: orgId,
			viewKey: "poke-view",
			action: "retry",
			value: { id: 7 },
			interactionId: "click-1",
			surface: "web",
			actor: actor(ownerId),
		});
		expect(result.created).toBe(true);
		expect(result.eventType).toBe("test.poked");

		const sql = getTestDb();
		const rows = await sql`
      SELECT id, origin_type, semantic_type, origin_id, metadata
      FROM events
      WHERE id = ${result.eventId}
    `;
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			origin_type: "view_interaction",
			semantic_type: "test.poked",
			origin_id: "view-action:poke-view:web:click-1",
		});
		expect(
			(rows[0].metadata as { interaction: { view: string; action: string } })
				.interaction
		).toMatchObject({ view: "poke-view", action: "retry" });
	});

	it("runs a web action only against the bundle the caller mounted", async () => {
		await setView("poke-view", VIEW_SOURCE, { retry: { emits: "test.poked" } });
		const sql = getTestDb();
		const hashOf = async () =>
			String(
				(
					await sql`SELECT content_hash FROM views WHERE organization_id = ${orgId} AND key = 'poke-view'`
				)[0].content_hash
			);
		const mounted = await hashOf();
		const cookie = (await createTestSession(ownerId)).cookieHeader;
		const click = (interaction_id: string, expected_content_hash: unknown) =>
			post(`/api/${orgSlug}/views/poke-view/actions/retry`, {
				body: { value: null, interaction_id, expected_content_hash },
				cookie,
			});
		const count = async () =>
			Number(
				(
					await sql`SELECT count(*)::int AS n FROM events WHERE organization_id = ${orgId} AND origin_type = 'view_interaction'`
				)[0].n
			);

		expect((await click("mounted-1", mounted)).status).toBe(200);
		expect(await count()).toBe(1);

		// Re-applied while the old bundle is still on screen.
		await setView("poke-view", `${VIEW_SOURCE}\n// v2\n`, {
			retry: { emits: "test.poked" },
		});
		const current = await hashOf();
		expect(current).not.toBe(mounted);
		const stale = await click("mounted-2", mounted);
		expect(stale.status).toBe(409);
		expect(((await stale.json()) as { error: string }).error).toMatch(
			/changed since it was opened/,
		);
		expect(await count()).toBe(1);

		expect((await click("mounted-3", current)).status).toBe(200);
		expect((await click("mounted-4", 7)).status).toBe(400);
		expect(await count()).toBe(2);
	});

	it("dedupes a retried interaction_id", async () => {
		await setView("poke-view", VIEW_SOURCE, { retry: { emits: "test.poked" } });
		const first = await invokeViewAction({
			organizationId: orgId,
			viewKey: "poke-view",
			action: "retry",
			value: null,
			interactionId: "click-9",
			surface: "web",
			actor: actor(ownerId),
		});
		const second = await invokeViewAction({
			organizationId: orgId,
			viewKey: "poke-view",
			action: "retry",
			value: null,
			interactionId: "click-9",
			surface: "web",
			actor: actor(ownerId),
		});
		expect(first.created).toBe(true);
		expect(second.created).toBe(false);
		expect(second.eventId).toBe(first.eventId);
	});

	it("rejects an undeclared action and an unknown view", async () => {
		await setView("poke-view", VIEW_SOURCE, { retry: { emits: "test.poked" } });
		const undeclared = await invokeViewAction({
			organizationId: orgId,
			viewKey: "poke-view",
			action: "launch",
			value: null,
			interactionId: "click-2",
			surface: "web",
			actor: actor(ownerId),
		}).catch((e) => e);
		expect(undeclared).toBeInstanceOf(ToolUserError);
		expect((undeclared as ToolUserError).httpStatus).toBe(403);
		expect((undeclared as ToolUserError).message).toMatch(/does not declare/);

		const unknown = await invokeViewAction({
			organizationId: orgId,
			viewKey: "no-such-view",
			action: "retry",
			value: null,
			interactionId: "click-3",
			surface: "web",
			actor: actor(ownerId),
		}).catch((e) => e);
		expect(unknown).toBeInstanceOf(ToolUserError);
		expect((unknown as ToolUserError).httpStatus).toBe(404);
	});

	it("stops a removed action from working", async () => {
		await setView("poke-view", VIEW_SOURCE, { retry: { emits: "test.poked" } });
		const before = await invokeViewAction({
			organizationId: orgId,
			viewKey: "poke-view",
			action: "retry",
			value: null,
			interactionId: "click-before",
			surface: "web",
			actor: actor(ownerId),
		});
		expect(before.created).toBe(true);

		// Re-save the same view without the action (edited source so the
		// same-hash short-circuit does not skip the rewrite).
		const resaved = await setView(
			"poke-view",
			`${VIEW_SOURCE}\n// action removed\n`,
			{}
		);
		expect(resaved.written).toBe(true);
		await expect(invokeViewAction({
			organizationId: orgId, viewKey: "poke-view", action: "retry", value: null,
			interactionId: "click-before", surface: "web", actor: actor(ownerId),
		})).resolves.toEqual({ ...before, created: false });

		const after = await invokeViewAction({
			organizationId: orgId,
			viewKey: "poke-view",
			action: "retry",
			value: null,
			interactionId: "click-after",
			surface: "web",
			actor: actor(ownerId),
		}).catch((e) => e);
		expect(after).toBeInstanceOf(ToolUserError);
		expect((after as ToolUserError).httpStatus).toBe(403);
	});

	it("rejects an interaction id reused by another actor or for a different value", async () => {
		await setView("poke-view", VIEW_SOURCE, { retry: { emits: "test.poked" } });
		const params = { organizationId: orgId, viewKey: "poke-view", action: "retry", value: { id: 7 }, interactionId: "owned-click", surface: "web", actor: actor(ownerId) };
		await invokeViewAction(params);
		await expect(invokeViewAction({ ...params, actor: actor(memberCtx.userId!) })).rejects.toMatchObject({ httpStatus: 409 });
		await expect(invokeViewAction({ ...params, value: { id: 8 } })).rejects.toMatchObject({ httpStatus: 409 });
	});

	it("rejects a view whose action emits a kind the registry does not know", async () => {
		const err = await setView("poke-view", VIEW_SOURCE, {
			mystery: { emits: "test.never-declared" },
		}).catch((e) => e);
		expect(err).toBeInstanceOf(ToolUserError);
		expect((err as ToolUserError).httpStatus).toBe(422);
		expect((err as Error).message).toContain("test.never-declared");
		const sql = getTestDb();
		const stored = await sql`
      SELECT 1 FROM views WHERE organization_id = ${orgId} AND key = 'poke-view'
    `;
		expect(stored.length).toBe(0);
	});

	it("still rejects the click when the registry drops the kind after the save", async () => {
		await setView("poke-view", VIEW_SOURCE, { retry: { emits: "test.poked" } });
		const remaining = { "test.other": { description: "Unrelated kind" } };
		const sql = getTestDb();
		await sql`
      UPDATE entity_types
      SET event_kinds = ${sql.json(remaining)}
      WHERE slug = '$member' AND organization_id = ${orgId}
    `;
		primeMemberEventKinds(orgId, remaining);
		const err = await invokeViewAction({
			organizationId: orgId,
			viewKey: "poke-view",
			action: "retry",
			value: null,
			interactionId: "click-4",
			surface: "web",
			actor: actor(ownerId),
		}).catch((e) => e);
		expect(err).toBeInstanceOf(ToolUserError);
		expect((err as ToolUserError).httpStatus).toBe(422);
	});

	it("accepts a kind registered through manage_entity_schema despite a stale cache", async () => {
		// Warm this pod's cache with the registry that lacks the new kind, as
		// any earlier save or click in the org would.
		await setView("poke-view", VIEW_SOURCE, { retry: { emits: "test.poked" } });
		await executeTool(
			"manage_entity_schema",
			{
				schema_type: "entity_type",
				action: "update",
				slug: "$member",
				event_kinds: {
					"test.poked": { description: "A view action fired" },
					"test.fresh": { description: "Registered just now" },
				},
			},
			TEST_ENV,
			ownerCtx
		);
		await setView("fresh-view", VIEW_SOURCE, { go: { emits: "test.fresh" } });
		const result = await invokeViewAction({
			organizationId: orgId,
			viewKey: "fresh-view",
			action: "go",
			value: null,
			interactionId: "click-fresh",
			surface: "web",
			actor: actor(ownerId),
		});
		expect(result.eventType).toBe("test.fresh");
	});

	it("rejects a removed kind despite a warm cache and preserves the saved view", async () => {
		await setView("poke-view", VIEW_SOURCE, { retry: { emits: "test.poked" } });
		const sql = getTestDb();
		// A registry edit on another replica does not refresh this pod's cache.
		await sql`
      UPDATE entity_types SET event_kinds = ${sql.json({})}
      WHERE slug = '$member' AND organization_id = ${orgId}
    `;
		await expect(setView("poke-view", VIEW_SOURCE, {
			removed: { emits: "test.poked" },
		})).rejects.toMatchObject({ httpStatus: 422 });
		const stored = await sql`
      SELECT actions FROM views WHERE organization_id = ${orgId} AND key = 'poke-view'
    `;
		expect(stored[0].actions).toEqual({ retry: { emits: "test.poked" } });
	});

	it("fires over the MCP tool and emits the view SSE key", async () => {
		await setView("poke-view", VIEW_SOURCE, { retry: { emits: "test.poked" } });
		const seen: string[][] = [];
		const unsubscribe = subscribe(orgId, (event) => seen.push(event.keys));
		try {
			const result = (await executeTool(
				"invoke_view_action",
				{ view: "poke-view", action: "retry", interaction_id: "mcp-1" },
				TEST_ENV,
				ownerCtx
			)) as { created: boolean; event_id: number; event_type: string };
			expect(result.created).toBe(true);
			expect(result.event_type).toBe("test.poked");
			expect(result.event_id).toBeGreaterThan(0);
		} finally {
			unsubscribe();
		}
		expect(seen).toContainEqual(["view:poke-view"]);
	});

	it("requires a signed-in caller on the MCP tool", async () => {
		await setView("poke-view", VIEW_SOURCE, { retry: { emits: "test.poked" } });
		const anonCtx: AuthContext = {
			...ownerCtx,
			userId: null,
			isAuthenticated: false,
		};
		const err = await executeTool(
			"invoke_view_action",
			{ view: "poke-view", action: "retry", interaction_id: "mcp-2" },
			TEST_ENV,
			anonCtx
		).catch((e) => e);
		expect(err).toBeInstanceOf(ToolUserError);
		expect((err as ToolUserError).httpStatus).toBe(401);
	});

	it("lets a write-scoped member invoke a declared action over the MCP tool (F13)", async () => {
		await setView("poke-view", VIEW_SOURCE, { retry: { emits: "test.poked" } });
		const result = (await executeTool(
			"invoke_view_action",
			{
				view: "poke-view",
				action: "retry",
				value: { id: 7 },
				interaction_id: "member-1",
			},
			TEST_ENV,
			memberCtx
		)) as { created: boolean; event_id: number; event_type: string };
		expect(result.created).toBe(true);
		expect(result.event_type).toBe("test.poked");
		expect(result.event_id).toBeGreaterThan(0);

		const sql = getTestDb();
		const rows = await sql`
      SELECT origin_type, semantic_type
      FROM events
      WHERE id = ${result.event_id}
    `;
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			origin_type: "view_interaction",
			semantic_type: "test.poked",
		});
	});

	it("rejects a read-only member on the MCP tool without touching events (F13)", async () => {
		await setView("poke-view", VIEW_SOURCE, { retry: { emits: "test.poked" } });
		const err = await executeTool(
			"invoke_view_action",
			{ view: "poke-view", action: "retry", interaction_id: "member-readonly-1" },
			TEST_ENV,
			readOnlyMemberCtx
		).catch((e) => e);
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toMatch(/read-only/i);
	});

	it("rejects undeclared and removed actions for a write-scoped member (F13)", async () => {
		await setView("poke-view", VIEW_SOURCE, { retry: { emits: "test.poked" } });
		// Missing action: never declared on the CURRENT view row.
		const missing = await executeTool(
			"invoke_view_action",
			{ view: "poke-view", action: "launch", interaction_id: "member-missing-1" },
			TEST_ENV,
			memberCtx
		).catch((e) => e);
		expect(missing).toBeInstanceOf(ToolUserError);
		expect((missing as ToolUserError).httpStatus).toBe(403);
		expect((missing as ToolUserError).message).toMatch(/does not declare/);

		// Removed action: declared, then resaved without it.
		const resaved = await setView(
			"poke-view",
			`${VIEW_SOURCE}\n// action removed\n`,
			{}
		);
		expect(resaved.written).toBe(true);
		const removed = await executeTool(
			"invoke_view_action",
			{ view: "poke-view", action: "retry", interaction_id: "member-removed-1" },
			TEST_ENV,
			memberCtx
		).catch((e) => e);
		expect(removed).toBeInstanceOf(ToolUserError);
		expect((removed as ToolUserError).httpStatus).toBe(403);
	});

	it("patches relationship fields through a declared view with stale-write protection and Undo", async () => {
		const from = await createTestEntity({ name: "Synthetic initiative", entity_type: "initiative", organization_id: orgId });
		const to = await createTestEntity({ name: "Synthetic contact", entity_type: "contact", organization_id: orgId });
		await executeTool("manage_entity_schema", {
			schema_type: "relationship_type", action: "create", slug: "evaluates", name: "Evaluates",
			metadata_schema: { $id: "https://example.test/evaluates.schema.json", type: "object", additionalProperties: false, properties: {
				review: { type: "string", enum: ["open", "skipped"] },
				note: { type: "string", maxLength: 100 }, rank: { type: "integer" }, label: { type: "string" },
			} },
		}, TEST_ENV, ownerCtx);
		const linked = await executeTool("manage_entity", {
			action: "link", from_entity_id: from.id, to_entity_id: to.id,
			relationship_type_slug: "evaluates", metadata: { review: "open", note: "", rank: 7 },
		}, TEST_ENV, ownerCtx) as { relationship: { id: number } };
		const relationshipId = linked.relationship.id;
		await executeTool("manage_views", {
			action: "set", source_code: viewModule({
				key: "relationship-review", attach: [{ collection: "initiative" }, { collection: "contact" }],
				actions: { review: { updatesLink: { relationshipType: "evaluates", fromEntityType: "initiative", toEntityType: "contact", fields: ["review", "note", "label"] } } },
			}, VIEW_SOURCE),
		}, TEST_ENV, ownerCtx);
		const invoke = (set: Record<string, unknown>, expected: Record<string, unknown>, interaction_id: string) =>
			executeTool("invoke_view_action", { view: "relationship-review", action: "review", value: { relationship_id: relationshipId, set }, expected, interaction_id }, TEST_ENV, memberCtx);
		const skipped = await invoke({ review: "skipped" }, { review: "open" }, "edge-skip");
		expect(skipped).toMatchObject({ applied: { relationship_id: relationshipId, fields: { review: "skipped" } } });
		expect(await invoke({ review: "skipped" }, { review: "open" }, "edge-skip")).toMatchObject({ created: false });
		await expect(invoke({ review: "open" }, { review: "open" }, "edge-stale")).rejects.toMatchObject({ httpStatus: 409, code: "PRECONDITION_FAILED" });
		await expect(invoke({ rank: 99 }, { rank: 7 }, "edge-undeclared")).rejects.toMatchObject({ httpStatus: 403 });
		await expect(invoke({ review: "invalid" }, { review: "skipped" }, "edge-schema")).rejects.toMatchObject({ httpStatus: 400 });
		await expect(invoke({ review: "open" }, {}, "edge-no-precondition")).rejects.toMatchObject({ httpStatus: 400 });
		await expect(executeTool("manage_entity", { action: "update_link", relationship_id: relationshipId,
			set: { note: "Feedback" }, expected: { note: "" }, metadata: {},
		}, TEST_ENV, ownerCtx)).rejects.toMatchObject({ httpStatus: 400 });
		await executeTool("manage_entity", { action: "update_link", relationship_id: relationshipId,
			set: { note: "Feedback" }, expected: { note: "" },
		}, TEST_ENV, ownerCtx);
		await expect(executeTool("manage_entity", { action: "update_link", relationship_id: relationshipId,
			set: { note: "Stale feedback" }, expected: { note: "" },
		}, TEST_ENV, ownerCtx)).rejects.toMatchObject({ httpStatus: 409, code: "PRECONDITION_FAILED" });
		const foreign = await createTestOrganization({ name: "Other relationship workspace" });
		await addUserToOrganization(ownerId, foreign.id, "owner");
		const foreignCtx = { ...ownerCtx, organizationId: foreign.id, tokenOrganizationId: foreign.id };
		await executeTool("manage_views", {
			action: "set", source_code: viewModule({ key: "foreign-review", attach: [{ collection: "initiative" }, { collection: "contact" }],
				actions: { review: { updatesLink: { relationshipType: "evaluates", fromEntityType: "initiative", toEntityType: "contact", fields: ["review"] } } },
			}, VIEW_SOURCE),
		}, TEST_ENV, foreignCtx);
		await expect(executeTool("invoke_view_action", {
			view: "foreign-review", action: "review", value: { relationship_id: relationshipId, set: { review: "open" } },
			expected: { review: "skipped" }, interaction_id: "edge-cross-workspace",
		}, TEST_ENV, foreignCtx)).rejects.toMatchObject({ httpStatus: 404 });
		await expect(executeTool("invoke_view_action", {
			view: "relationship-review", action: "review", value: { relationship_id: relationshipId, set: { review: "open" } },
			expected: { review: "skipped" }, interaction_id: "edge-readonly",
		}, TEST_ENV, readOnlyMemberCtx)).rejects.toThrow(/read-only/i);
		await invoke({ review: "open" }, { review: "skipped" }, "edge-undo");
		const [edge] = await getTestDb()`SELECT metadata FROM entity_relationships WHERE id = ${relationshipId}`;
		expect(edge.metadata).toMatchObject({ review: "open", note: "Feedback", rank: 7 });
		const [receiptCount] = await getTestDb()`SELECT count(*)::int AS n FROM events WHERE organization_id = ${orgId} AND origin_type = 'view_interaction'`;
		expect(receiptCount.n).toBe(2);
		// A field absent before the patch reads as null; undoing with null removes it.
		expect(await invoke({ label: "Lead" }, { label: null }, "edge-label")).toMatchObject({ applied: { fields: { label: "Lead" } } });
		expect(await invoke({ label: null }, { label: "Lead" }, "edge-label-undo")).toMatchObject({ applied: { fields: { label: null } } });
		const [undone] = await getTestDb()`SELECT metadata FROM entity_relationships WHERE id = ${relationshipId}`;
		expect(undone.metadata).not.toHaveProperty("label");
		expect(undone.metadata).toMatchObject({ review: "open", note: "Feedback", rank: 7 });
	});

	describe("structural actions", () => {
		const view = "initiative-board";
		const reparent = { reparents: { entityType: "initiative", parentEntityType: "initiative" } };
		const shape = { fromEntityType: "initiative", toEntityType: "initiative" };
		const requires = { ...shape, relationshipType: "requires" };
		const peer = { ...shape, relationshipType: "peer" };
		const actions = {
			move: reparent,
			require: { changesLink: { ...requires, operation: "link", acyclic: true } },
			free: { changesLink: { ...requires, operation: "unlink" } },
			pair: { changesLink: { ...peer, operation: "link" } },
			unpair: { changesLink: { ...peer, operation: "unlink" } },
		};
		const save = (attach: unknown[], declarations: object = actions) =>
			executeTool("manage_views", {
				action: "set", source_code: viewModule({ key: view, attach, actions: declarations }),
			}, TEST_ENV, ownerCtx);
		const invoke = (action: string, value: object, interaction_id: string, expected?: object, ctx = memberCtx) =>
			executeTool("invoke_view_action", {
				view, action, value, interaction_id, ...(expected ? { expected } : {}),
			}, TEST_ENV, ctx) as Promise<{
				created: boolean; event_id: number;
				applied?: { relationship_id?: number; fields: Record<string, unknown> };
			}>;
		const move = (entity_id: number, parent_id: number | null, key: string, before: number | null = null) =>
			invoke("move", { entity_id, parent_id }, key, { parent_id: before });
		const edge = (from_entity_id: number, to_entity_id: number) => ({ from_entity_id, to_entity_id });
		async function record(name: string, entity_type = "initiative", organization_id = orgId) {
			return Number((await createTestEntity({ name, entity_type, organization_id })).id);
		}
		async function graph() {
			for (const [slug, is_symmetric] of [["requires", false], ["peer", true]] as const) {
				await executeTool("manage_entity_schema", {
					schema_type: "relationship_type", action: "create", slug, name: slug, is_symmetric,
				}, TEST_ENV, ownerCtx);
			}
			await save([{ collection: "initiative" }]);
			return [await record("Brief"), await record("Prototype"), await record("Demo")];
		}

		it("moves and detaches one record with a required parent precondition and replays the receipt", async () => {
			await save([{ collection: "initiative" }]);
			const a = await record("Exhibition"), b = await record("Preview"), c = await record("Layout");
			const payload = { entity_id: b, parent_id: a };
			await expect(invoke("move", payload, "no-before")).rejects.toMatchObject({ httpStatus: 400 });
			await expect(invoke("move", payload, "bad-before", { parent_id: null, name: null })).rejects.toMatchObject({ httpStatus: 400 });
			await expect(invoke("move", { ...payload, set: { title: "override" } }, "extra", { parent_id: null }))
				.rejects.toMatchObject({ httpStatus: 400 });
			await expect(invoke("move", payload, "read-only", { parent_id: null }, readOnlyMemberCtx)).rejects.toThrow(/read-only/i);
			const first = await move(b, a, "nest");
			expect(first).toMatchObject({ created: true, applied: { entity_id: b, fields: { parent_id: a } } });
			expect(await move(b, a, "nest")).toMatchObject({ created: false, event_id: first.event_id, applied: first.applied });
			await move(c, b, "nest-again");
			await expect(move(a, c, "cycle")).rejects.toMatchObject({ httpStatus: 409 });
			const cookie = (await createTestSession(ownerId)).cookieHeader;
			const detach = (parent_id: number | null) => post(`/api/${orgSlug}/views/${view}/actions/move`, {
				body: { value: { entity_id: b, parent_id: null }, expected: { parent_id }, interaction_id: "detach" }, cookie,
			});
			const stale = await detach(null);
			expect(stale.status).toBe(409);
			expect(await stale.json()).toMatchObject({ code: "PRECONDITION_FAILED", mismatched_fields: ["parent_id"] });
			const [row] = await getTestDb()`SELECT parent_id FROM entities WHERE id = ${b}`;
			expect(Number(row.parent_id)).toBe(a);
			const result = await detach(a);
			expect(result.status).toBe(200);
			expect(await result.json()).toMatchObject({ applied: { entity_id: b, fields: { parent_id: null } } });
			const rows = await getTestDb()`SELECT id, parent_id FROM entities WHERE id IN (${a}, ${b}, ${c}) ORDER BY id`;
			expect(rows.map(row => row.parent_id == null ? null : Number(row.parent_id))).toEqual([null, null, b]);
		});

		it("creates and replays an agent-bound link with a one-connection pool", async () => {
			const [a, b] = await graph();
			const { agentId } = await createTestAgent({ organizationId: orgId, ownerUserId: memberCtx.userId! });
			// Isolate the bounded pool so a regression can be killed without
			// leaving the shared Vitest worker's transaction or pool wedged.
			const script = `
import { executeTool } from './src/tools/execute.ts';
import { initWorkspaceProvider } from './src/workspace/index.ts';
import { closeDbSingleton } from './src/db/client.ts';
const input = JSON.parse(process.env.VIEW_LINK_TEST_INPUT);
await initWorkspaceProvider();
const first = await executeTool('invoke_view_action', input.args, input.env, input.ctx);
const replay = await executeTool('invoke_view_action', input.args, input.env, input.ctx);
console.log('LINK_RESULT=' + JSON.stringify({ first, replay }));
await closeDbSingleton();
process.exit(0);`;
			const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
				cwd: process.cwd(),
				env: { ...process.env, DB_POOL_MAX: "1", VIEW_LINK_TEST_INPUT: JSON.stringify({
					args: { view, action: "require", value: edge(a, b), interaction_id: "agent-link" },
					env: TEST_ENV, ctx: { ...memberCtx, agentId },
				}) },
				timeout: 15_000, killSignal: "SIGKILL",
			});
			const line = stdout.split("\n").find(entry => entry.startsWith("LINK_RESULT="));
			expect(line).toBeDefined();
			const { first, replay } = JSON.parse(line!.slice("LINK_RESULT=".length));
			expect(first).toMatchObject({ created: true, applied: { relationship_id: expect.any(Number), fields: { exists: true } } });
			expect(replay).toMatchObject({ created: false, event_id: first.event_id, applied: first.applied });
			const rows = await getTestDb()`SELECT from_entity_id, to_entity_id FROM entity_relationships
				WHERE id = ${first.applied.relationship_id} AND organization_id = ${orgId} AND deleted_at IS NULL`;
			expect(rows.map(row => [Number(row.from_entity_id), Number(row.to_entity_id)])).toEqual([[a, b]]);
			const receipts = await getTestDb()`SELECT id FROM events WHERE organization_id = ${orgId} AND origin_type = 'view_interaction'`;
			expect(receipts.map(row => Number(row.id))).toEqual([first.event_id]);
		});

		it("links and unlinks through the native relationship store with scope, type and direction checks", async () => {
			const [a, b, c] = await graph();
			const ab = edge(a, b);
			const first = await invoke("require", ab, "first");
			const relationship_id = first.applied?.relationship_id;
			expect(first).toMatchObject({ created: true, applied: { relationship_id: expect.any(Number), fields: { exists: true } } });
			expect(await invoke("require", ab, "first")).toMatchObject({ created: false, applied: first.applied });
			await expect(invoke("require", ab, "again")).rejects.toMatchObject({ httpStatus: 409 });
			await invoke("require", edge(b, c), "second");
			await expect(invoke("require", edge(c, a), "cycle")).rejects.toMatchObject({ httpStatus: 409 });
			await expect(invoke("unpair", { relationship_id }, "wrong")).rejects.toMatchObject({ httpStatus: 403 });
			await expect(invoke("free", { relationship_id }, "readonly", undefined, readOnlyMemberCtx)).rejects.toThrow(/read-only/i);
			await expect(invoke("free", { relationship_id, ...ab }, "two")).rejects.toMatchObject({ httpStatus: 400 });
			const pair = await invoke("pair", edge(c, a), "reverse");
			await expect(invoke("pair", edge(a, c), "duplicate")).rejects.toMatchObject({ httpStatus: 409 });
			const unlinked = await invoke("free", { relationship_id }, "unlink");
			expect(unlinked.applied).toMatchObject({ relationship_id, fields: { exists: false } });
			expect(await invoke("free", { relationship_id }, "unlink")).toMatchObject({ created: false, applied: unlinked.applied });
			await expect(invoke("free", { relationship_id }, "gone")).rejects.toMatchObject({ httpStatus: 404 });
			await invoke("require", edge(c, a), "new-path");
			await invoke("unpair", { relationship_id: pair.applied?.relationship_id }, "remove-pair");
			const rows = await getTestDb()`SELECT from_entity_id, to_entity_id FROM entity_relationships WHERE organization_id = ${orgId} AND deleted_at IS NULL AND relationship_type_id IN (SELECT id FROM entity_relationship_types WHERE organization_id = ${orgId} AND slug IN ('requires', 'peer')) ORDER BY id`;
			expect(rows.map(r => [Number(r.from_entity_id), Number(r.to_entity_id)])).toEqual([[b, c], [c, a]]);
		});

		it("rejects foreign records, malformed actions, type mismatches and endpoints outside a pinned attachment", async () => {
			const [a, b, c] = await graph();
			const foreign = await createTestOrganization({ name: "Another workspace" });
			const out = await record("Foreign", "initiative", foreign.id), other = await record("Contact", "contact");
			for (const [id, code] of [[out, 404], [other, 403], [a, 400]]) {
				await expect(move(a, id, "parent-" + id)).rejects.toMatchObject({ httpStatus: code });
				await expect(invoke("require", edge(a, id), "edge-" + id)).rejects.toMatchObject({ httpStatus: code });
			}
			await expect(invoke("require", edge(a, b), "expected", { label: null })).rejects.toMatchObject({ httpStatus: 400 });
			await expect(invoke("require", { ...edge(a, b), relationship_type_slug: "peer" }, "extra")).rejects.toMatchObject({ httpStatus: 400 });
			await expect(save([{ collection: "contact" }])).rejects.toMatchObject({ httpStatus: 400 });
			await expect(save([{ collection: "initiative" }], { bad: { ...reparent, ...actions.require } })).rejects.toMatchObject({ httpStatus: 400 });
			await move(b, a, "initial");
			const link = await invoke("require", edge(a, b), "initial-link");
			await save([{ record: "initiative", id: b }, { record: "initiative", id: c }]);
			await expect(move(b, null, "detach", a)).rejects.toMatchObject({ httpStatus: 403 });
			await expect(move(c, a, "outside")).rejects.toMatchObject({ httpStatus: 403 });
			await expect(invoke("pair", edge(a, c), "pair")).rejects.toMatchObject({ httpStatus: 403 });
			await expect(invoke("free", { relationship_id: link.applied?.relationship_id }, "free")).rejects.toMatchObject({ httpStatus: 403 });
		});

		it("withholds a hidden endpoint for moves, creates and removals, even with a known link ID", async () => {
			const [a, b, c] = await graph();
			const agent = await createTestAgent({ organizationId: orgId, ownerUserId: ownerId });
			const restricted = { ...ownerCtx, agentId: agent.agentId };
			const link = await invoke("require", edge(a, b), "visible");
			await upsertEntityApprovalPolicy(orgId, {
				principalKind: "agent", principalId: agent.agentId, entityId: b, effects: { read: "deny" },
			});
			await expect(invoke("move", { entity_id: c, parent_id: b }, "hidden-parent", { parent_id: null }, restricted))
				.rejects.toMatchObject({ httpStatus: 404 });
			await expect(invoke("require", edge(b, c), "hidden-source", undefined, restricted))
				.rejects.toMatchObject({ httpStatus: 404 });
			await expect(invoke("free", { relationship_id: link.applied?.relationship_id }, "hidden-edge", undefined, restricted))
				.rejects.toMatchObject({ httpStatus: 404 });
			await invoke("free", { relationship_id: link.applied?.relationship_id }, "visible-remove");
		});

		it("defers a protected move once and applies the approved parent through the normal approval route", async () => {
			await save([{ collection: "initiative" }]);
			const a = await record("Collection"), b = await record("Exhibit");
			const rule = await compileEntityRule(`export default row => {
				if (row.changed("$parent_id")) row.escalate(["$parent_id"], "Review reassignment");
			};`);
			const db = getTestDb();
			await db`UPDATE entity_types SET rules_compiled = ${rule} WHERE organization_id = ${orgId} AND slug = 'initiative'`;
			const first = await move(b, a, "protected");
			expect(first).toMatchObject({ pending_approval: { entity_id: b, fields: { parent_id: a } } });
			expect(first.applied).toBeUndefined();
			expect(await move(b, a, "protected")).toMatchObject({ created: false, event_id: first.event_id });
			const [before] = await db`SELECT parent_id FROM entities WHERE id = ${b}`;
			expect(before.parent_id).toBeNull();
			const pending = await db`SELECT id FROM runs WHERE organization_id = ${orgId}
				AND action_key = 'entity_field_change' AND approval_status = 'pending'`;
			expect(pending).toHaveLength(1);
			const approval = await post(`/api/${orgSlug}/manage_operations`, {
				body: { action: "approve", run_id: Number(pending[0].id) },
				cookie: (await createTestSession(ownerId)).cookieHeader,
			});
			expect(await approval.json()).toMatchObject({ approved: true });
			const [after] = await db`SELECT parent_id FROM entities WHERE id = ${b}`;
			expect(Number(after.parent_id)).toBe(a);
		}, 60_000);

		it("removes only the manual claim when a connector independently supplies the relationship", async () => {
			const [a, b] = await graph();
			const link = await invoke("require", edge(a, b), "manual");
			const relationship_id = link.applied?.relationship_id;
			const connection = await createTestConnection({ organization_id: orgId, connector_key: "github" });
			const db = getTestDb();
			await db.begin(tx => reconcileConnectorRelationshipClaims(tx, {
				organizationId: orgId, connectionId: Number(connection.id), originId: "synthetic-evidence",
				desired: [{ declaration: { type: "requires", from: "item", to: "prerequisite" }, fromEntityId: a, toEntityId: b }],
			}));
			expect(await invoke("free", { relationship_id }, "manual-remove")).toMatchObject({
				applied: { relationship_id, fields: { exists: true } },
			});
			await expect(invoke("free", { relationship_id }, "source-only")).rejects.toMatchObject({ httpStatus: 409 });
			const [row] = await db`SELECT deleted_at FROM entity_relationships WHERE id = ${relationship_id}`;
			expect(row.deleted_at).toBeNull();
		});

		it("leaves a conflicting sibling slug in place and never issues a receipt for a failed move", async () => {
			await save([{ collection: "initiative" }]);
			const parent = await record("Pilot"), other = await record("Report");
			await createTestEntity({ name: "Report", entity_type: "initiative", parent_id: parent, organization_id: orgId });
			await expect(move(other, parent, "duplicate-sibling")).rejects.toMatchObject({ httpStatus: 409 });
			const [existing] = await getTestDb()`SELECT parent_id FROM entities WHERE id = ${other}`;
			expect(existing.parent_id).toBeNull();
			const receipts = await getTestDb()`SELECT id FROM events WHERE organization_id = ${orgId} AND origin_type = 'view_interaction'`;
			expect(receipts).toHaveLength(0);
		});

		it("serializes competing hierarchy and dependency moves so only one direction wins", async () => {
			const [a, b, c] = await graph();
			const results = await Promise.allSettled([move(a, b, "a-to-b"), move(b, a, "b-to-a")]);
			const paths = await Promise.allSettled([
				invoke("require", edge(c, b), "c-to-b"), invoke("require", edge(b, c), "b-to-c"),
			]);
			for (const group of [results, paths]) {
				expect(group.filter(r => r.status === "fulfilled")).toHaveLength(1);
				expect(group.find(r => r.status === "rejected")).toMatchObject({ reason: { httpStatus: 409 } });
			}
		});
	});

	describe("entity updates", () => {
		const DEAL_SCHEMA = {
			type: "object",
			properties: {
				stage: { type: "string" },
				stage_at: { type: "string", format: "date-time" },
				notes: { type: "string" },
				amount: { type: "number" },
			},
			"x-lobu-stamps": { stage_at: "stage" },
		};

		beforeEach(async () => {
			for (const [slug, metadata_schema] of [["deal", DEAL_SCHEMA], ["lead", undefined]] as const) {
				await executeTool("manage_entity_schema", {
					schema_type: "entity_type", action: "create", slug, name: slug,
					...(metadata_schema ? { metadata_schema } : {}),
				}, TEST_ENV, ownerCtx);
			}
			await executeTool("manage_views", {
				action: "set",
				source_code: viewModule({
					key: "deal-board",
					// One pinned lead record, so the attach check has a record to miss.
					attach: [{ collection: "deal" }, { record: "lead", id: 999999 }],
					actions: {
						advance: { emits: "test.poked", updates: { entityType: "deal", fields: ["stage", "notes"] } },
						note: { updates: { entityType: "deal", fields: ["notes"] } },
						restamp: { updates: { entityType: "deal", fields: ["stage_at"] } },
						qualify: { updates: { entityType: "lead", fields: ["stage"] } },
					},
				}, VIEW_SOURCE),
			}, TEST_ENV, ownerCtx);
		});

		async function createRecord(entity_type: string, metadata: Record<string, unknown>) {
			const created = await executeTool("manage_entity", {
				action: "create", entity_type, name: `${entity_type} ${Math.random()}`, metadata,
			}, TEST_ENV, ownerCtx) as { entity: { id: number } };
			return created.entity.id;
		}

		async function entityRow(id: number) {
			const [row] = await getTestDb()`
        SELECT metadata, field_controls, updated_at FROM entities WHERE id = ${id}
      `;
			return row as { metadata: Record<string, unknown>; field_controls: Record<string, unknown>; updated_at: Date };
		}

		async function eventCount() {
			const [row] = await getTestDb()`
        SELECT count(*)::int AS n FROM events
        WHERE organization_id = ${orgId}
          AND (origin_type = 'view_interaction' OR semantic_type = 'change')
      `;
			return Number(row.n);
		}

		async function pendingApprovals() {
			const [row] = await getTestDb()`
        SELECT count(*)::int AS n FROM runs
        WHERE organization_id = ${orgId} AND action_key = 'entity_field_change' AND approval_status = 'pending'
      `;
			return Number(row.n);
		}

		const invoke = (args: Record<string, unknown>, ctx: AuthContext = memberCtx) =>
			executeTool("invoke_view_action", { view: "deal-board", ...args }, TEST_ENV, ctx) as Promise<{
				created: boolean; event_id: number; event_type: string;
				applied?: { entity_id: number; fields: Record<string, unknown> };
				pending_approval?: { entity_id: number; fields: Record<string, unknown> };
			}>;

		it("enforces the authenticated agent's allowlist on declared view updates", async () => {
			const { agentId } = await createTestAgent({ organizationId: orgId, ownerUserId: memberCtx.userId! });
			const allowed = await createRecord("deal", { notes: "original" });
			const excluded = await createRecord("deal", { notes: "original" });
			const sql = getTestDb();
			await sql`INSERT INTO caller_action_allowlists (organization_id, subject_kind, subject_id, entries)
				VALUES (${orgId}, 'agent', ${agentId}, ${sql.json([{ action: "entity.update", entity_id: allowed }])})`;
			const ctx = { ...memberCtx, agentId };
			const edit = (entity_id: number) => invoke({
				action: "note",
				value: { entity_id, set: { notes: "updated" } },
				interaction_id: `edit-record-${entity_id}`,
			}, ctx);
			const before = await eventCount();
			await expect(edit(excluded)).rejects.toMatchObject({ httpStatus: 403 });
			expect((await entityRow(excluded)).metadata.notes).toBe("original");
			expect(await eventCount()).toBe(before);
			await expect(edit(allowed)).resolves.toMatchObject({ applied: { entity_id: allowed, fields: { notes: "updated" } } });
		});

		it("applies declared fields, stamps, the change event and the receipt in one transaction, and replays the result", async () => {
			const deal = await createRecord("deal", { stage: "open", notes: "first call" });
			const created = await entityRow(deal);
			// The create set the tracked field, so the stamp is the create's time.
			expect(created.metadata.stage_at).toBe(new Date(created.updated_at).toISOString());

			const args = {
				action: "advance",
				value: { entity_id: deal, set: { stage: "won" } },
				expected: { stage: "open" },
				interaction_id: "advance-1",
			};
			const first = await invoke(args);
			const after = await entityRow(deal);
			expect(after.metadata).toMatchObject({ stage: "won", notes: "first call" });
			expect(after.metadata.stage_at).toBe(new Date(after.updated_at).toISOString());
			expect(after.metadata.stage_at).not.toBe(created.metadata.stage_at);
			// A member wrote through the view's grant, yet no field became human-owned.
			expect(after.field_controls ?? {}).toEqual({});
			expect(first).toMatchObject({
				created: true,
				event_type: "test.poked",
				applied: { entity_id: deal, fields: { stage: "won", stage_at: after.metadata.stage_at } },
			});
			expect(first.pending_approval).toBeUndefined();

			const events = await getTestDb()`
        SELECT id, semantic_type, origin_type, created_by, created_at,
               to_json(entity_ids) AS entity_ids, metadata
        FROM events
        WHERE organization_id = ${orgId} AND ${deal}::bigint = ANY(entity_ids)
          AND (origin_type = 'view_interaction' OR semantic_type = 'change')
        ORDER BY id
      `;
			const receipt = events.find((event) => event.id === first.event_id);
			const change = events.find((event) => event.metadata._lobu_event_type === "entity.updated");
			expect(receipt).toMatchObject({ origin_type: "view_interaction", semantic_type: "test.poked", entity_ids: [deal] });
			expect(receipt?.metadata.interaction).toMatchObject({ expected: { stage: "open" }, result: { applied: first.applied } });
			expect(change).toMatchObject({ created_by: memberCtx.userId });
			expect(change?.metadata).toMatchObject({ via: "view:deal-board" });
			expect(change?.metadata.changes.map((c: { field: string }) => c.field).sort()).toEqual(["stage", "stage_at"]);
			// One transaction wrote the row, its change event and the receipt: all
			// three carry that transaction's clock.
			expect(new Set([after.updated_at, receipt?.created_at, change?.created_at]
				.map((at) => new Date(at).getTime())).size).toBe(1);

			// The retry carries an expected value that is now stale; the replay still
			// answers with the original result and writes nothing.
			const count = await eventCount();
			await expect(invoke(args)).resolves.toEqual({ ...first, created: false });
			expect(await entityRow(deal)).toEqual(after);
			expect(await eventCount()).toBe(count);
			// The same id with different expected values is another request.
			await expect(invoke({ ...args, expected: { stage: "won" } })).rejects.toMatchObject({ httpStatus: 409 });
		});

		it("refuses undeclared fields, stamped fields, another type, a missing record and a stale read without writing", async () => {
			const deal = await createRecord("deal", { stage: "open" });
			const lead = await createRecord("lead", { stage: "new" });
			const before = await entityRow(deal);
			const count = await eventCount();
			const refusals: Array<[Record<string, unknown>, number]> = [
				[{ action: "advance", value: { entity_id: deal, set: { amount: 5 } } }, 403],
				[{ action: "restamp", value: { entity_id: deal, set: { stage_at: "2020-01-01T00:00:00.000Z" } } }, 403],
				[{ action: "advance", value: { entity_id: lead, set: { stage: "won" } } }, 403],
				// The view attaches to one pinned lead record, not this one.
				[{ action: "qualify", value: { entity_id: lead, set: { stage: "hot" } } }, 403],
				[{ action: "advance", value: { entity_id: 999999999, set: { stage: "won" } } }, 404],
				[{ action: "advance", value: { entity_id: deal, set: {} } }, 400],
				[{ action: "advance", value: { entity_id: deal, set: { stage: "won" } }, expected: { stage: "lost" } }, 409],
			];
			for (const [index, [args, status]] of refusals.entries()) {
				await expect(invoke({ ...args, interaction_id: `refused-${index}` }), JSON.stringify(args))
					.rejects.toMatchObject({ httpStatus: status });
			}
			await getTestDb()`UPDATE entities SET deleted_at = NOW() WHERE id = ${lead}`;
			await expect(invoke({ action: "qualify", value: { entity_id: lead, set: { stage: "hot" } }, interaction_id: "deleted" }))
				.rejects.toMatchObject({ httpStatus: 404 });
			expect(await entityRow(deal)).toEqual(before);
			expect(await eventCount()).toBe(count);
			// A declaration naming a type the view does not attach to fails at set.
			await expect(executeTool("manage_views", {
				action: "set",
				source_code: viewModule({
					key: "unattached",
					attach: [{ collection: "deal" }],
					actions: { qualify: { updates: { entityType: "lead", fields: ["stage"] } } },
				}, VIEW_SOURCE),
			}, TEST_ENV, ownerCtx)).rejects.toMatchObject({ httpStatus: 400 });

			// The web route carries the same precondition and its structured refusal.
			const cookie = (await createTestSession(ownerId)).cookieHeader;
			const stale = await post(`/api/${orgSlug}/views/deal-board/actions/advance`, {
				body: { value: { entity_id: deal, set: { stage: "won" } }, expected: { stage: "lost" }, interaction_id: "web-stale" },
				cookie,
			});
			expect(stale.status).toBe(409);
			expect(await stale.json()).toMatchObject({ code: "PRECONDITION_FAILED", mismatched_fields: ["stage"] });
			const fresh = await post(`/api/${orgSlug}/views/deal-board/actions/advance`, {
				body: { value: { entity_id: deal, set: { stage: "won" } }, expected: { stage: "open" }, interaction_id: "web-fresh" },
				cookie,
			});
			expect(fresh.status).toBe(200);
			expect(await fresh.json()).toMatchObject({ applied: { entity_id: deal, fields: { stage: "won" } } });
			// A signed-in owner's click is still a view write, not a manual edit.
			expect((await entityRow(deal)).field_controls ?? {}).toEqual({});
		});

		it("defers a human-owned field to an approval instead of writing it", async () => {
			const deal = await createRecord("deal", { stage: "open" });
			// The owner's own edit claims `notes`.
			await executeTool("manage_entity", { action: "update", entity_id: deal, metadata: { notes: "owner's words" } }, TEST_ENV, ownerCtx);
			expect(Object.keys((await entityRow(deal)).field_controls)).toEqual(["notes"]);
			const approvals = await pendingApprovals();
			const args = { action: "note", value: { entity_id: deal, set: { notes: "member's words" } }, interaction_id: "note-1" };

			const result = await invoke(args);
			expect(result).toMatchObject({
				created: true,
				event_type: "audit",
				pending_approval: { entity_id: deal, fields: { notes: "member's words" } },
			});
			expect(result.applied).toBeUndefined();
			expect((await entityRow(deal)).metadata.notes).toBe("owner's words");
			expect(await pendingApprovals()).toBe(approvals + 1);

			await expect(invoke(args)).resolves.toEqual({ ...result, created: false });
			expect(await pendingApprovals()).toBe(approvals + 1);
		});
	});
});
