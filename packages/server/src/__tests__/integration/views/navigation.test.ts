/**
 * Workspace navigation through the REST tool route the web host uses
 * (`POST /api/:org/manage_views` get_navigation / set_navigation), against
 * real Postgres. Covers: automatic defaults while unset; owner writes with
 * compare-and-swap (one of two concurrent writers 409s); an admin edits like
 * the owner, over the owner's revision; member reads but
 * cannot write; canonical validation (duplicate ids, unsafe hrefs, unresolved
 * targets); resolution into real links with typed params; a removed parent
 * never shows its label; a public visitor gets resolved sections only, never
 * the raw document or the `$member` directory; a private workspace's stranger
 * is refused.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../../../index";
import { initWorkspaceProvider } from "../../../workspace";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import {
	addUserToOrganization,
	createTestAgent,
	createTestEntity,
	createTestEvent,
	createTestOrganization,
	createTestSession,
	createTestUser,
} from "../../setup/test-fixtures";
import { publicWorkspaceHomeRedirect } from "../../../public-pages";
import { get, post } from "../../setup/test-helpers";
import { executeTool, type AuthContext } from "../../../tools/execute";
import { useViewValidator } from "../../setup/view-validator";
import { viewModule } from "./view-module";
import { upsertEntityApprovalPolicy } from "../../../authz/entity-policy";
import { buildViewsNamespace } from "../../../sandbox/namespaces/views";

const TEST_ENV: Env = {
	ENVIRONMENT: "test",
	DATABASE_URL: process.env.DATABASE_URL,
	JWT_SECRET: "test-jwt-secret-for-testing-only",
	BETTER_AUTH_SECRET: "test-auth-secret-for-testing-only",
	MAX_CONSECUTIVE_FAILURES: "3",
	RATE_LIMIT_ENABLED: "false",
};
useViewValidator(TEST_ENV);

interface NavResult {
	revision: number;
	config?: unknown;
	sections: Array<{
		id: string;
		label?: string;
		placement?: string;
		// biome-ignore lint/suspicious/noExplicitAny: assertions read nested fields
		items: Array<Record<string, any>>;
	}>;
	error?: string;
}

describe("workspace navigation", () => {
	let org: { id: string; slug: string };
	let ownerCookie: string;
	let memberCookie: string;
	let adminCookie: string;
	let dealId: number;
	let memberRecordId: number;

	const call = async (body: Record<string, unknown>, cookie?: string, slug = org.slug) => {
		const res = await post(`/api/${slug}/manage_views`, { body, cookie });
		return { status: res.status, json: (await res.json()) as NavResult };
	};
	const read = (cookie?: string) => call({ action: "get_navigation" }, cookie);
	const write = (expected_revision: number, config: unknown, cookie = ownerCookie) =>
		call({ action: "set_navigation", expected_revision, config }, cookie);

	async function setView(key: string, def: Record<string, unknown>) {
		const owner = (await getTestDb()`SELECT "userId" FROM member WHERE "organizationId" = ${org.id} AND role = 'owner' LIMIT 1`)[0];
		const ctx: AuthContext = {
			organizationId: org.id,
			tokenOrganizationId: org.id,
			userId: owner.userId as string,
			memberRole: "owner",
			agentId: null,
			requestedAgentId: null,
			isAuthenticated: true,
			clientId: null,
			scopes: ["mcp:read", "mcp:write", "mcp:admin"],
			tokenType: "oauth",
			requestUrl: `http://localhost/api/${org.id}`,
			baseUrl: "",
			scopedToOrg: true,
			allowCrossOrg: false,
		};
		await executeTool(
			"manage_views",
			{ action: "set", source_code: viewModule({ key, ...def }) },
			TEST_ENV,
			ctx
		);
	}

	beforeAll(async () => {
		await cleanupTestDatabase();
		await initWorkspaceProvider();
	});

	beforeEach(async () => {
		await cleanupTestDatabase();
		org = await createTestOrganization({ name: "Nav Org", slug: "nav-org", visibility: "public" });
		const owner = await createTestUser({ email: "nav-owner@test.com" });
		await addUserToOrganization(owner.id, org.id, "owner");
		ownerCookie = (await createTestSession(owner.id)).cookieHeader;
		const member = await createTestUser({ email: "nav-member@test.com" });
		await addUserToOrganization(member.id, org.id, "member");
		memberCookie = (await createTestSession(member.id)).cookieHeader;
		const admin = await createTestUser({ email: "nav-admin@test.com" });
		await addUserToOrganization(admin.id, org.id, "admin");
		adminCookie = (await createTestSession(admin.id)).cookieHeader;
		dealId = (await createTestEntity({ name: "Acme Renewal", entity_type: "deal", organization_id: org.id })).id;
		memberRecordId = (await createTestEntity({ name: "Directory Person", entity_type: "$member", organization_id: org.id })).id;
		await setView("pipeline", {
			name: "Pipeline",
			attach: [{ workspace: true }, { collection: "deal" }],
			params: { stage: { type: "string" }, open: { type: "boolean" }, page: { type: "number" } },
		});
		await setView("queue", { name: "Work Queue", attach: [{ workspace: true }] });
		await setView("deal-card", {
			name: "Deal Card",
			attach: [{ record: "deal" }],
			params: { note: { type: "string", default: "" }, tab: { type: "string", default: "summary" } },
		});
	});

	afterAll(async () => {
		await cleanupTestDatabase();
	});

	it("sets a publicly readable workspace view as the signed-out landing page", async () => {
		const config = { schemaVersion: 1, sections: [], publicHomeViewKey: "pipeline" };
		expect((await write(0, { ...config, publicHomeViewKey: "deal-card" })).status).toBe(400);
		expect((await write(0, config)).status).toBe(200);
		expect((await write(0, config)).status).toBe(409);
		expect((await read()).json).toMatchObject({ publicHomeHref: "/nav-org/pipeline" });
		const landing = await get("/nav-org", { headers: { accept: "text/html" } });
		expect(landing.status).toBe(302);
		expect(landing.headers.get("location")).toBe("/nav-org/pipeline");
		expect(landing.headers.get("cache-control")).toContain("no-store");
		expect(await publicWorkspaceHomeRedirect("/", org.slug)).toBe("/pipeline");
		expect(await publicWorkspaceHomeRedirect("/account/settings", org.slug)).toBeUndefined();

		const signedIn = await get("/nav-org", { cookie: ownerCookie, headers: { accept: "text/html" } });
		expect(signedIn.headers.get("location")).toBeNull();
		const db = getTestDb();
		await db`UPDATE organization SET visibility = 'private' WHERE id = ${org.id}`;
		expect((await read(ownerCookie)).json).not.toHaveProperty("publicHomeHref");
		expect((await write(1, config)).status).toBe(400);
		await db`UPDATE organization SET visibility = 'public' WHERE id = ${org.id}`;
		await call({ action: "remove", key: "pipeline" }, ownerCookie);
		expect((await read()).json).not.toHaveProperty("publicHomeHref");
		expect((await get("/nav-org")).headers.get("location")).toBeNull();
	});

	it("opens a private workspace at a member view until the target or setting goes away", async () => {
		await getTestDb()`UPDATE organization SET visibility = 'private' WHERE id = ${org.id}`;
		const config = { schemaVersion: 1, sections: [], memberHomeViewKey: "pipeline" };
		for (const memberHomeViewKey of ["missing", "deal-card", "../queue", "https://example.org"]) {
			expect((await write(0, { ...config, memberHomeViewKey })).status, memberHomeViewKey).toBe(400);
		}
		expect((await write(0, config, memberCookie)).status).toBe(403);
		const saved = await write(0, config, adminCookie);
		expect(saved.status, saved.json.error).toBe(200);
		expect(saved.json).toMatchObject({ revision: 1, config });
		expect((await write(0, config)).status).toBe(409);
		const member = await read(memberCookie);
		expect(member.json).toMatchObject({ memberHomeHref: "/nav-org/pipeline", sections: [] });
		expect(member.json).not.toHaveProperty("config");
		expect(member.json).not.toHaveProperty("publicHomeHref");
		expect(await publicWorkspaceHomeRedirect("/nav-org")).toBeUndefined();

		await setView("pipeline", { name: "Pipeline", attach: [{ collection: "deal" }] });
		expect((await read(memberCookie)).json).not.toHaveProperty("memberHomeHref");
		expect((await write(1, { ...config, memberHomeViewKey: "queue" })).status).toBe(200);
		expect((await read(ownerCookie)).json).toMatchObject({ memberHomeHref: "/nav-org/queue" });
		expect((await write(2, { schemaVersion: 1, sections: [] })).status).toBe(200);
		expect((await read(memberCookie)).json).not.toHaveProperty("memberHomeHref");
	});

	it("keeps member entry separate from the public landing page, including for signed-in visitors", async () => {
		const config = { schemaVersion: 1, sections: [], publicHomeViewKey: "pipeline", memberHomeViewKey: "queue" };
		const saved = await write(0, config);
		expect(saved.status, saved.json.error).toBe(200);
		const visitor = await createTestUser({ email: "visitor@test.com" });
		for (const cookie of [undefined, (await createTestSession(visitor.id)).cookieHeader]) {
			const { json } = await read(cookie);
			expect(json).toMatchObject({ publicHomeHref: "/nav-org/pipeline" });
			expect(json).not.toHaveProperty("memberHomeHref");
			expect(json).not.toHaveProperty("config");
		}
		expect((await read(ownerCookie)).json).toMatchObject({ config, memberHomeHref: "/nav-org/queue" });
		expect(await publicWorkspaceHomeRedirect("/nav-org")).toBe("/nav-org/pipeline");
		await call({ action: "remove", key: "queue" }, ownerCookie);
		expect((await read(memberCookie)).json).not.toHaveProperty("memberHomeHref");
		expect(await publicWorkspaceHomeRedirect("/nav-org")).toBe("/nav-org/pipeline");
	});

	const curated = {
		schemaVersion: 1,
		sections: [
			{
				id: "work",
				label: "Work",
				items: [
					{
						id: "pipeline",
						target: {
							kind: "view",
							key: "pipeline",
							params: { stage: "Ünï & co", open: false, page: 0 },
						},
						children: [
							{ id: "deals", target: { kind: "collection", entityType: "deal" } },
							{ id: "acme", label: "Acme", target: { kind: "record", entityId: 0 } },
							{
								id: "acme-card",
								// A param at its default adds nothing to the link: the view
								// fills its defaults in itself.
								target: {
									kind: "view",
									key: "deal-card",
									scope: { type: "deal", entity: 0 },
									params: { tab: "summary" },
								},
							},
						],
					},
					{
						id: "reports",
						label: "Reports",
						children: [{ id: "queue", target: { kind: "view", key: "queue" } }],
					},
					{ id: "docs", label: "Docs", target: { kind: "link", href: "https://docs.example/guide" } },
					{ id: "won", label: "Won deals", target: { kind: "link", href: "deal?stage=won" } },
				],
			},
		],
	};
	const curatedFor = (id: number) =>
		JSON.parse(JSON.stringify(curated).replaceAll('"entityId":0', `"entityId":${id}`).replaceAll('"entity":0', `"entity":${id}`));

	it("resolves the automatic default while unset", async () => {
		const { status, json } = await read(memberCookie);
		expect(status).toBe(200);
		expect(json.revision).toBe(0);
		// The raw document is editor material; a member gets resolved sections.
		expect(json.config).toBeUndefined();
		expect((await read(ownerCookie)).json.config).toBeNull();
		expect(json.sections).toEqual([
			{
				id: "views",
				items: [
					{ id: "view:pipeline", label: "Pipeline", href: "/nav-org/pipeline", children: [] },
					{ id: "view:queue", label: "Work Queue", href: "/nav-org/queue", children: [] },
				],
			},
		]);
	});

	it("stores a curated document and resolves it into real links", async () => {
		const saved = await write(0, curatedFor(dealId));
		expect(saved.status).toBe(200);
		expect(saved.json.revision).toBe(1);

		const { json } = await read(memberCookie);
		expect(json.revision).toBe(1);
		expect(json.config).toBeUndefined();
		expect((await read(ownerCookie)).json.config).toEqual(curatedFor(dealId));
		const [pipeline, reports, docs, won] = json.sections[0].items as Array<{
			id: string;
			label: string;
			href?: string;
			external?: boolean;
			children: Array<{ id: string; label: string; href?: string }>;
		}>;
		expect(json.sections[0].label).toBe("Work");
		// Typed scalars survive, including false, 0 and Unicode.
		expect(pipeline.label).toBe("Pipeline");
		expect(new URL(pipeline.href ?? "", "http://x").pathname).toBe("/nav-org/pipeline");
		expect(Object.fromEntries(new URL(pipeline.href ?? "", "http://x").searchParams)).toEqual({
			stage: "Ünï & co",
			open: "false",
			page: "0",
		});
		expect(pipeline.children.map((c) => [c.id, c.label, c.href])).toEqual([
			["deals", "deal", "/nav-org/deal"],
			["acme", "Acme", "/nav-org/deal/acme-renewal"],
			["acme-card", "Deal Card", "/nav-org/deal/acme-renewal/-/views/deal-card"],
		]);
		expect(reports).toMatchObject({ label: "Reports", children: [{ id: "queue", href: "/nav-org/queue" }] });
		expect(reports.href).toBeUndefined();
		expect(docs).toMatchObject({ href: "https://docs.example/guide", external: true });
		expect(won).toMatchObject({ href: "/nav-org/deal?stage=won" });
	});

	it("resolves a footer-placed section in document order for the sidebar to pin", async () => {
		const config = {
			schemaVersion: 1,
			sections: [
				{ id: "work", items: [{ id: "queue", target: { kind: "view", key: "queue" } }] },
				{
					id: "pins",
					label: "Pinned",
					placement: "footer",
					items: [
						{ id: "pipeline", target: { kind: "view", key: "pipeline" } },
						{
							id: "slack",
							label: "Slack",
							target: { kind: "link", href: "https://acme.slack.com/app_redirect?channel=general" },
						},
						{ id: "inbox", label: "Activity", target: { kind: "link", href: "events" } },
					],
				},
			],
		};
		const saved = await write(0, config);
		expect(saved.status, saved.json.error).toBe(200);
		const { json } = await read(memberCookie);
		expect(json.sections.map((section) => [section.id, section.placement])).toEqual([
			["work", undefined],
			["pins", "footer"],
		]);
		expect(json.sections[1]).toMatchObject({
			label: "Pinned",
			items: [
				{ id: "pipeline", label: "Pipeline", href: "/nav-org/pipeline" },
				{ id: "slack", label: "Slack", href: "https://acme.slack.com/app_redirect?channel=general", external: true },
				{ id: "inbox", label: "Activity", href: "/nav-org/events" },
			],
		});
	});

	it("lets exactly one of two writers at the same revision win", async () => {
		const [a, b] = await Promise.all([
			write(0, curatedFor(dealId)),
			write(0, { schemaVersion: 1, sections: [] }),
		]);
		expect([a.status, b.status].sort()).toEqual([200, 409]);
		const { json } = await read(ownerCookie);
		expect(json.revision).toBe(1);
		const stale = await write(0, null);
		expect(stale.status).toBe(409);
		expect(stale.json.error).toContain("now 1");
		// An empty document is a deliberate "no custom entries", not the default.
		const emptied = await write(1, { schemaVersion: 1, sections: [] });
		expect(emptied.status).toBe(200);
		expect((await read(ownerCookie)).json.sections).toEqual([]);
		// null returns to the automatic default.
		expect((await write(2, null)).status).toBe(200);
		expect((await read(ownerCookie)).json.sections[0].id).toBe("views");
	});

	it("lets an admin read the document and edit it over the owner's revision", async () => {
		expect((await write(0, curatedFor(dealId))).status).toBe(200);
		const seen = await read(adminCookie);
		expect(seen.status).toBe(200);
		expect(seen.json.config).toEqual(curatedFor(dealId));
		expect(seen.json.revision).toBe(1);
		// Same compare-and-swap as the owner: a stale revision is refused.
		expect((await write(0, { schemaVersion: 1, sections: [] }, adminCookie)).status).toBe(409);
		const edited = await write(1, { schemaVersion: 1, sections: [] }, adminCookie);
		expect(edited.status).toBe(200);
		expect(edited.json.revision).toBe(2);
		expect((await read(ownerCookie)).json.sections).toEqual([]);
	});

	it("refuses a member's write", async () => {
		const res = await write(0, { schemaVersion: 1, sections: [] }, memberCookie);
		expect(res.status).toBe(403);
		expect((await read(ownerCookie)).json.revision).toBe(0);
	});

	it("validates the document canonically before writing", async () => {
		const dup = await write(0, {
			schemaVersion: 1,
			sections: [{ id: "a", items: [{ id: "a", target: { kind: "view", key: "queue" } }] }],
		});
		expect(dup.status).toBe(400);
		expect(dup.json.error).toContain("duplicate id 'a'");
		for (const href of ["javascript:alert(1)", "../other/x", "/other-org/x", "http://plain.example"]) {
			const bad = await write(0, {
				schemaVersion: 1,
				sections: [{ id: "s", items: [{ id: "l", label: "L", target: { kind: "link", href } }] }],
			});
			expect(bad.status, href).toBe(400);
		}
		const unresolved = await write(0, {
			schemaVersion: 1,
			sections: [
				{
					id: "s",
					items: [
						{ id: "ghost", target: { kind: "view", key: "no-such-view" } },
						{ id: "card-unscoped", target: { kind: "view", key: "deal-card" } },
						{ id: "bad-param", target: { kind: "view", key: "pipeline", params: { page: "two" } } },
					],
				},
			],
		});
		expect(unresolved.status).toBe(400);
		expect(unresolved.json.error).toContain("ghost, card-unscoped, bad-param");
		expect((await read(ownerCookie)).json.revision).toBe(0);
	});

	it("links a collection whose type comes from a public catalog, and only a public one", async () => {
		const db = getTestDb();
		const catalog = await createTestOrganization({ name: "Catalog", slug: "nav-catalog", visibility: "public" });
		const hidden = await createTestOrganization({ name: "Hidden", slug: "nav-hidden" });
		await db`
			INSERT INTO entity_types (organization_id, slug, name, created_at, updated_at)
			VALUES (${catalog.id}, 'firm', 'Firm', now(), now()),
			       (${hidden.id}, 'secret', 'Secret', now(), now())
		`;
		const doc = (entityType: string) => ({
			schemaVersion: 1,
			sections: [{ id: "s", items: [{ id: "c", target: { kind: "collection", entityType } }] }],
		});

		expect((await write(0, doc("secret"))).status).toBe(400);
		const saved = await write(0, doc("firm"));
		expect(saved.status).toBe(200);
		expect((await read(memberCookie)).json.sections[0].items[0]).toMatchObject({ label: "Firm", href: "/nav-org/firm" });

		// The workspace's own type of the same slug wins over the catalog's.
		await db`
			INSERT INTO entity_types (organization_id, slug, name, created_at, updated_at)
			VALUES (${org.id}, 'firm', 'Our Firms', now(), now())
		`;
		expect((await read(memberCookie)).json.sections[0].items[0]).toMatchObject({ label: "Our Firms" });
	});

	it("drops a removed destination's label and keeps its readable children", async () => {
		await write(0, curatedFor(dealId));
		await getTestDb()`UPDATE entities SET deleted_at = NOW() WHERE id = ${dealId}`;
		await getTestDb()`DELETE FROM views WHERE organization_id = ${org.id} AND key IN ('queue', 'pipeline')`;
		const { json } = await read(memberCookie);
		const body = JSON.stringify(json.sections);
		expect(body).not.toContain("Acme");
		expect(body).not.toContain("Pipeline");
		// The "Reports" group lost its only child, so it is gone too.
		expect(body).not.toContain("Reports");
		expect(json.sections[0].items.map((i) => i.id)).toEqual(["deals", "docs", "won"]);
	});

	it("links event pages through the event's own check, once per view and event", async () => {
		await setView("note-card", { name: "Note Card", attach: [{ event: "note" }] });
		const first = await createTestEvent({ organization_id: org.id, semantic_type: "note", content: "first" });
		const second = await createTestEvent({ organization_id: org.id, semantic_type: "note", content: "second" });
		const memo = await createTestEvent({ organization_id: org.id, semantic_type: "memo", content: "memo" });
		const note = (id: string, event: number) => ({
			id,
			target: { kind: "view", key: "note-card", scope: { event } },
		});
		// An event of another kind is not a page this view renders.
		expect((await write(0, { schemaVersion: 1, sections: [{ id: "notes", items: [note("m", memo.id)] }] })).status).toBe(400);
		const config = {
			schemaVersion: 1,
			sections: [{ id: "notes", items: [note("a", first.id), note("a-again", first.id), note("b", second.id)] }],
		};
		expect((await write(0, config)).status).toBe(200);
		const { json } = await read();
		expect(json.sections[0].items.map((i) => [i.id, i.href])).toEqual([
			["a", `/${org.slug}/events/${first.id}/-/views/note-card`],
			["a-again", `/${org.slug}/events/${first.id}/-/views/note-card`],
			["b", `/${org.slug}/events/${second.id}/-/views/note-card`],
		]);
		// The view removed: every one of its event links goes, and the section with them.
		await getTestDb()`DELETE FROM views WHERE organization_id = ${org.id} AND key = 'note-card'`;
		expect((await read()).json.sections).toEqual([]);
	});

	it("holds a thousand views and a tree far deeper than four levels", async () => {
		// Registered views in bulk, cloned from a compiled one (compiling a
		// thousand bundles would only test the compiler).
		await getTestDb()`
      INSERT INTO views (organization_id, key, name, source_code, compiled_code, content_hash, attach, last_writer)
      SELECT organization_id, 'bulk-' || lpad(n::text, 4, '0'), 'Bulk ' || lpad(n::text, 4, '0'),
             source_code, compiled_code, content_hash, attach, last_writer
      FROM views, generate_series(0, 999) AS n
      WHERE organization_id = ${org.id} AND key = 'queue'
    `;
		const defaults = await read(memberCookie);
		expect(defaults.json.sections[0].items).toHaveLength(1002);

		// Twelve levels of groups, a wide group of 300 views, and a removed
		// destination deep inside — its label never shows, its child does.
		let leaf: Record<string, unknown> = {
			id: "deepest",
			label: "Deepest",
			target: { kind: "view", key: "bulk-0500" },
		};
		leaf = {
			id: "gone",
			label: "Gone",
			target: { kind: "view", key: "no-longer-here" },
			children: [leaf],
		};
		for (let level = 11; level >= 1; level -= 1)
			leaf = { id: `level-${level}`, label: `Level ${level}`, children: [leaf] };
		const wide = {
			id: "all-bulk",
			label: "All bulk",
			children: Array.from({ length: 300 }, (_, i) => ({
				id: `bulk-${i}`,
				target: { kind: "view", key: `bulk-${String(i).padStart(4, "0")}` },
			})),
		};
		const config = {
			schemaVersion: 1,
			sections: [{ id: "deep", label: "Deep", items: [leaf, wide] }],
		};
		// The author's write insists every target resolves…
		expect((await write(0, config)).status).toBe(400);
		// …so the destination is removed after it was saved.
		await setView("no-longer-here", { name: "Soon gone", attach: [{ workspace: true }] });
		expect((await write(0, config)).status).toBe(200);
		await getTestDb()`DELETE FROM views WHERE organization_id = ${org.id} AND key = 'no-longer-here'`;

		const { json } = await read(memberCookie);
		const [deep] = json.sections;
		let node = deep.items[0];
		const labels: string[] = [];
		while (node.children.length > 0 && node.label.startsWith("Level")) {
			labels.push(node.label);
			node = node.children[0];
		}
		expect(labels).toHaveLength(11);
		expect(node).toMatchObject({
			id: "deepest",
			label: "Deepest",
			href: "/nav-org/bulk-0500",
		});
		expect(JSON.stringify(json.sections)).not.toContain("Gone");
		expect(deep.items[1].children).toHaveLength(300);
		expect(deep.items[1].children[299]).toMatchObject({
			label: "Bulk 0299",
			href: "/nav-org/bulk-0299",
		});
	});

	it("gives a public visitor resolved sections only, without the member directory", async () => {
		await write(0, {
			schemaVersion: 1,
			sections: [
				{
					id: "s",
					label: "Shared",
					items: [
						{ id: "people", label: "Team directory", target: { kind: "record", entityId: memberRecordId } },
						{ id: "q", target: { kind: "view", key: "queue" } },
					],
				},
			],
		});
		const visitor = await read();
		expect(visitor.status).toBe(200);
		expect(visitor.json.config).toBeUndefined();
		expect(JSON.stringify(visitor.json)).not.toContain("Team directory");
		expect(visitor.json.sections[0].items.map((i) => i.id)).toEqual(["q"]);
		// A member sees the same document resolved for them.
		expect((await read(memberCookie)).json.sections[0].items.map((i) => i.id)).toEqual(["people", "q"]);
		// A visitor cannot write.
		expect((await write(1, null, "")).status).toBeGreaterThanOrEqual(401);
	});

	it("applies a scoped agent's entity read restrictions to every target", async () => {
		const owner = (await getTestDb()`SELECT "userId" FROM member WHERE "organizationId" = ${org.id} AND role = 'owner' LIMIT 1`)[0];
		const principal = await createTestAgent({ organizationId: org.id, ownerUserId: owner.userId as string });
		await write(0, { ...curatedFor(dealId), memberHomeViewKey: "pipeline" });
		await upsertEntityApprovalPolicy(org.id, {
			principalKind: "agent",
			principalId: principal.agentId,
			entityId: dealId,
			effects: { read: "deny" },
		});
		const agent = buildViewsNamespace(
			{
				organizationId: org.id,
				userId: owner.userId as string,
				memberRole: "owner",
				agentId: principal.agentId,
				isAuthenticated: true,
				clientId: null,
				scopes: ["mcp:read", "mcp:write"],
				tokenType: "oauth",
				scopedToOrg: true,
				allowCrossOrg: false,
				requestUrl: `http://localhost/api/${org.slug}`,
				baseUrl: "",
			} as Parameters<typeof buildViewsNamespace>[0],
			TEST_ENV
		);
		const result = (await agent.getNavigation()) as NavResult;
		expect(result).toMatchObject({ memberHomeHref: "/nav-org/pipeline" });
		const body = JSON.stringify(result);
		// Neither the record link nor the view scoped to it, nor the custom label,
		// nor the slug that names the record.
		expect(result.config).toBeUndefined();
		expect(body).not.toContain("Acme");
		expect(body).not.toContain("acme-renewal");
		expect(body).not.toContain("acme-card");
		expect(result.sections[0].items[0].children.map((c: { id: string }) => c.id)).toEqual(["deals"]);
		// The same owner, as a human session, still sees them.
		expect(JSON.stringify((await read(ownerCookie)).json.sections)).toContain("acme-renewal");
	});

	it("refuses a stranger on a private workspace", async () => {
		const priv = await createTestOrganization({ name: "Private", slug: "nav-private" });
		const res = await call({ action: "get_navigation" }, undefined, priv.slug);
		expect(res.status).toBeGreaterThanOrEqual(401);
		expect(res.status).toBeLessThan(500);
	});
});
