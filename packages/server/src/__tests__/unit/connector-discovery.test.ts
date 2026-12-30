import { describe, expect, it } from "bun:test";
import type { Env } from "../../index";
import type { AccountToolContext, ToolContext } from "../../tools/registry";
import {
	type ConnectorDiscoveryDeps,
	searchLiveConnectors,
} from "../../tools/connector-discovery";

// Fixture mirrors the audit's Website-installed-but-unconfigured production
// shape: website is INSTALLED with a `pages` feed schema, NOT in the configured
// connections, and NOT in the global catalog (an org-installed connector). RSS
// is also installed as a decoy alternative. Injected via the `deps` param — no
// mock.module (process-global in Bun; it corrupts sibling suites).
const installedResult = {
	installed: {
		connectors: {
			items: [
				{
					id: "website",
					name: "Website",
					detail: {
						description:
							"Scrapes JS-rendered pages via Playwright; supports sitemap.xml",
						// SECRET-looking fields that must NOT surface:
						auth_schema: { api_key: { type: "string" } },
						default_connection_config: { token: "sekret" },
						feeds_schema: { pages: { config: { urls: {}, max_pages: {} } } },
					},
				},
				{
					id: "rss",
					name: "RSS",
					detail: { description: "RSS reader", feeds_schema: { articles: {} } },
				},
			],
		},
	},
};

const catalogResult = {
	catalogs: {
		connectors: {
			entries: [
				{ id: "slack", name: "Slack", description: "Slack workspace sync" },
				{ id: "webhook", name: "Webhook", description: "Inbound push" },
			],
		},
	},
};


function makeDeps(over?: {
	installed?: unknown;
	catalog?: unknown;
	connectionsByKey?: Record<string, Array<{ status: string }>>;
	organizations?: Array<Record<string, unknown>>;
	liveGrantedOrganizationIds?: string[];
}): ConnectorDiscoveryDeps {
	return {
		manageCatalog: (async (args: { action: string }) =>
			args.action === "list_catalog"
				? (over?.catalog ?? catalogResult)
				: (over?.installed ?? installedResult)) as never,
		visibleStatuses: async () => new Map(Object.entries(over?.connectionsByKey ?? {}).map(([key, rows]) =>
			[key, rows[0].status])),
		setupOptions: async ({ connector_key }) => ({
			action: "setup_options",
			connector_key,
			cloud_status: "not_configured",
			options: [],
		}),
		listPublicOrganizations: async () => (over?.organizations ?? []) as never,
		listOrganizations: async () => (over?.organizations ?? []) as never,
		listLiveGrantedOrganizations: async () =>
			(over?.liveGrantedOrganizationIds ?? []).map((id) => ({ id, slug: id, name: id, role: "member", personal: false })),
	};
}

const env = {} as Env;
const ctx = {
	organizationId: "org-1",
	userId: "u1",
	memberRole: "admin",
	scopes: ["mcp:read", "mcp:write", "mcp:admin"],
} as ToolContext;

const memberCtx = {
	...ctx,
	memberRole: "member",
	scopes: ["mcp:read", "mcp:write", "mcp:admin"],
} as ToolContext;

describe("searchLiveConnectors (search_sdk connector intent search)", () => {
	it("discovers only live granted inventories without a default workspace", async () => {
		const visited: string[] = [];
		const deps = makeDeps({ liveGrantedOrganizationIds: ["alpha", "beta"] });
		const catalog = deps.manageCatalog;
		deps.manageCatalog = (async (args: never, env: Env, context: ToolContext) => {
			visited.push(context.organizationId);
			expect(context.memberRole).toBe("member");
			return catalog(args, env, context);
		}) as typeof catalog;
		let organizationReads = 0;
		deps.listOrganizations = async () => {
			organizationReads++;
			return [];
		};
		const account = { ...ctx, organizationId: null, memberRole: null,
			allowCrossOrg: true, grantedOrganizationIds: ["alpha", "beta", "revoked"] } as AccountToolContext;
		const hits = await searchLiveConnectors("website", env, account, deps);
		expect(hits).toHaveLength(2);
		expect(hits[0]).toContain('client.org("alpha")');
		expect(hits[1]).toContain('client.org("beta")');
		expect(new Set(visited)).toEqual(new Set(["alpha", "beta"]));
		expect(JSON.stringify(hits)).not.toContain("revoked");
		expect(organizationReads).toBe(1);
	});

	it("gives regular members an owner/admin handoff without impossible elevation", async () => {
		const hits = await searchLiveConnectors(
			"website",
			env,
			memberCtx,
			makeDeps(),
		);

		expect(hits[0]).toMatch(/ask an owner of this workspace/i);
		expect(hits[0]).toMatch(/reconnecting this app cannot change that/i);
		expect(hits[0]).not.toMatch(/disconnect Lobu|Administer workspaces|reauthorize/i);
		expect(hits[0]).not.toMatch(/client\.connections\.connect|client\.feeds\.(create|trigger)/);
	});

	it("finds a connected action match beyond the display limit without searching input schemas", async () => {
		const items = Array.from({ length: 9 }, (_, i) => ({
			id: `sample${i}`, name: `Sample ${i}`,
			detail: { actions_schema: { deliver: {
				name: "Deliver", description: "Send a postcard",
				input_schema: { properties: { secretmarker: {} } },
			} } },
		}));
		const deps = makeDeps({
			installed: { installed: { connectors: { items } } },
			connectionsByKey: { sample8: [{ status: "active" }] },
		});
		const hits = await searchLiveConnectors("postcard", env, ctx, deps);
		expect(hits).toHaveLength(8);
		expect(hits[0]).toContain("sample8");
		expect(await searchLiveConnectors("secretmarker", env, ctx, deps)).toEqual([]);
	});

	it("matches a MULTI-WORD intent phrase via tokens, not just the bare name", async () => {
		// The failure the eval exposed: "website connect source" / "crawl a web
		// page" returned nothing because the whole phrase was matched as one
		// substring. Token matching must still find the connector.
		for (const q of ["website connect source", "crawl a web page", "ingest a website"]) {
			const hits = await searchLiveConnectors(q, env, ctx, makeDeps());
			expect(hits.some((h) => h.includes("'website'"))).toBe(true);
		}
	});

	it("hides private managed-auth memberships outside the grant while retaining public offers", async () => {
		const grantCtx = {
			...ctx,
			grantedOrganizationIds: ["granted-org"],
			directSearchFederation: false,
		} as ToolContext;
		const managedAuth = (managedByOrg: string) => ({
			credential_mode: "managed",
			requires_user_login: true,
			requires_user_consent: true,
			join_required: false,
			connect_method: "connections.connectManaged",
			local_bootstrap_command: "npx @lobu/cli@latest init",
			connectors: [
				{
					connector_key: "google.gmail",
					provider: "google",
					managed_by_org: managedByOrg,
				},
			],
		});
		const deps = makeDeps({
			catalog: {
				catalogs: {
					connectors: {
						entries: [
							{
								id: "google.gmail",
								name: "Gmail",
								description: "Email search",
							},
						],
					},
				},
			},
			liveGrantedOrganizationIds: ["granted-org"],
			organizations: [
				{
					id: "ungranted-private",
					slug: "secret-team",
					name: "Secret Team",
					is_member: true,
					visibility: "private",
					managed_auth: managedAuth("secret-team"),
				},
				{
					id: "public-managed",
					slug: "public-catalog",
					name: "Public Catalog",
					is_member: false,
					visibility: "public",
					managed_auth: managedAuth("public-catalog"),
				},
			],
		});

		const hits = await searchLiveConnectors("gmail", env, grantCtx, deps);
		expect(hits.join("\n")).toContain("public-catalog");
		expect(hits.join("\n")).not.toContain("secret-team");
		// The grant owner never joins or reads the lender.
		expect(hits.join("\n")).not.toContain("--from-org");
		expect(hits.join("\n")).toContain("managedBy: { org: 'public-catalog'");
	});

	it("preserves private membership discovery when no OAuth grant snapshot exists", async () => {
		const managedAuth = {
			credential_mode: "managed",
			requires_user_login: true,
			requires_user_consent: true,
			join_required: false,
			connect_method: "connections.connectManaged",
			local_bootstrap_command: "npx @lobu/cli@latest init",
			connectors: [
				{
					connector_key: "google.gmail",
					provider: "google",
					managed_by_org: "legacy-team",
				},
			],
		};
		const deps = makeDeps({
			catalog: {
				catalogs: {
					connectors: {
						entries: [
							{
								id: "google.gmail",
								name: "Gmail",
								description: "Email search",
							},
						],
					},
				},
			},
			organizations: [
				{
					id: "legacy-private",
					slug: "legacy-team",
					name: "Legacy Team",
					is_member: true,
					visibility: "private",
					managed_auth: managedAuth,
				},
			],
		});

		const hits = await searchLiveConnectors("gmail", env, ctx, deps);
		expect(hits.join("\n")).toContain("legacy-team");
	});

	it("still surfaces connectors when optional managed-auth discovery fails", async () => {
		const deps = makeDeps();
		deps.listOrganizations = async () => {
			throw new Error("managed-auth discovery unavailable");
		};

		const hits = await searchLiveConnectors("website", env, ctx, deps);
		expect(hits).toHaveLength(1);
		expect(hits[0]).toContain("connector 'website'");
	});

	it("only discovers setup for rendered rows, including unavailable catalog rows in the limit", async () => {
		const entries = Array.from({ length: 10 }, (_, i) => ({ id: `demo.limit-${i}`, name: `Demo Limit ${i}`, detail: { installable: i !== 0 } }));
		const deps = makeDeps({ catalog: { catalogs: { connectors: { entries } } } });
		const calls: string[] = [];
		deps.setupOptions = async ({ connector_key }) => {
			calls.push(connector_key);
			return { action: "setup_options", connector_key, cloud_status: "not_configured", options: [] };
		};
		const lines = await searchLiveConnectors("demo.limit", env, ctx, deps);
		expect(lines).toHaveLength(8);
		expect(lines[0]).toContain("NOT currently installable");
		expect(calls).toEqual(entries.slice(1, 8).map(entry => entry.id));
	});

	it("shares one public offer read per search and refreshes it on the next request", async () => {
		let reads = 0;
		const deps = makeDeps({
			catalog: {
				catalogs: {
					connectors: {
						entries: [
							{ id: "demo.mail-a", name: "Demo Mail A", description: "mail" },
							{ id: "demo.mail-b", name: "Demo Mail B", description: "mail" },
						],
					},
				},
			},
		});
		deps.listPublicOrganizations = async () => {
			reads++;
			return [];
		};
		deps.setupOptions = async ({ connector_key }, _ctx, setupDeps) =>
			setupDeps!.publicOptions!(connector_key, "https://gateway.example");

		expect(await searchLiveConnectors("demo.mail", env, ctx, deps)).toHaveLength(2);
		expect(reads).toBe(1);
		await searchLiveConnectors("demo.mail", env, ctx, deps);
		expect(reads).toBe(2);
	});

	it("never leaks credentials or raw connector config", async () => {
		const hits = await searchLiveConnectors("website", env, ctx, makeDeps());
		const json = JSON.stringify(hits);
		expect(json).not.toMatch(/sekret/);
		expect(json).not.toMatch(/auth_schema/);
		expect(json).not.toMatch(/default_connection_config/);
	});

	it("returns empty for a query that names no connector", async () => {
		expect(await searchLiveConnectors("zzz-nothing", env, ctx, makeDeps())).toEqual([]);
	});

	it("returns empty for a blank query (never dumps the whole catalog)", async () => {
		expect(await searchLiveConnectors("", env, ctx, makeDeps())).toEqual([]);
		expect(await searchLiveConnectors("   ", env, ctx, makeDeps())).toEqual([]);
	});

	it("returns nothing for a truly anonymous session (no userId) — no inventory to strangers", async () => {
		// search_sdk is publicly readable, so an anon session on a public workspace
		// can call it — but connector inventory is member context. Anon has no
		// userId, so it's gated here (and the downstream visibility gate would also
		// restrict it).
		const anon = { organizationId: "org-1", userId: null } as ToolContext;
		expect(await searchLiveConnectors("website", env, anon, makeDeps())).toEqual([]);
	});

	it("STILL returns connectors for a logged-in user whose memberRole isn't populated (scoped /mcp/{slug} session)", async () => {
		// Regression: scoped-endpoint sessions carry a userId but often a null
		// memberRole. Gating on memberRole wrongly suppressed discovery for real
		// members. Gate on userId only; the downstream handler enforces the actual
		// per-user visibility.
		const scopedMember = { organizationId: "org-1", userId: "u1", memberRole: null } as ToolContext;
		const hits = await searchLiveConnectors("website", env, scopedMember, makeDeps());
		expect(hits.some((h) => h.includes("'website'"))).toBe(true);
	});

	it("matches a dotted CONNECTOR id (google.calendar), not just single words", async () => {
		// Connector ids are commonly dotted; searchLiveConnectors must find them by
		// exact id. (search_sdk's method-path skip must not swallow these — its
		// first segment 'google' is not an SDK namespace.)
		const deps = makeDeps({
			catalog: {
				catalogs: {
					connectors: {
						entries: [
							{ id: "google.calendar", name: "Google Calendar", description: "Calendar sync" },
						],
					},
				},
			},
		});
		const hits = await searchLiveConnectors("google.calendar", env, ctx, deps);
		expect(hits.some((h) => h.includes("'google.calendar'"))).toBe(true);
	});

	it("finds a connector whose name has non-ASCII letters", async () => {
		const deps = makeDeps({
			catalog: {
				catalogs: {
					connectors: {
						entries: [
							{ id: "ledger", name: "Банковская выписка", description: "Ödeme listesi" },
							// What is left of a decomposed `Ödeme` once its first letter is dropped.
							{ id: "decoy", name: "deme" },
						],
					},
				},
			},
		});
		for (const q of ["выписка из банка", "o\u0308deme kaydı"]) {
			const hits = await searchLiveConnectors(q, env, ctx, deps);
			expect(hits.some((h) => h.includes("'ledger'"))).toBe(true);
			expect(hits.some((h) => h.includes("'decoy'"))).toBe(false);
		}
	});

	it("drops stopword-only queries so filler words don't match every connector", async () => {
		// "connect a source" is all stopwords → no token → no match (else it would
		// spuriously match on the word 'connect' inside connector descriptions).
		expect(await searchLiveConnectors("connect a source", env, ctx, makeDeps())).toEqual([]);
	});

	it("ranks cross-workspace connector hits by relevance while keeping single-workspace order", async () => {
		const workspaces = [
			{ id: "org-alpha-synthetic", slug: "alpha-synthetic", name: "Alpha Synthetic", role: "member", personal: false },
			{ id: "org-beta-synthetic", slug: "beta-synthetic", name: "Beta Synthetic", role: "member", personal: false },
			{ id: "org-gamma-synthetic", slug: "gamma-synthetic", name: "Gamma Synthetic", role: "member", personal: true },
		];
		const acmeConnector = {
			id: "synthetic.acme",
			name: "Acme",
			detail: { description: "Account sync", feeds_schema: { pages: {} } },
		};
		const notesConnector = {
			id: "synthetic.notes",
			name: "Notes",
			detail: { description: "Works alongside synthetic acme", feeds_schema: { notes: {} } },
		};
		const installedByOrg: Record<string, unknown> = {
			[workspaces[0].id]: { installed: { connectors: { items: [acmeConnector] } } },
			[workspaces[1].id]: { installed: { connectors: { items: [acmeConnector] } } },
			[workspaces[2].id]: { installed: { connectors: { items: [acmeConnector, notesConnector] } } },
		};
		const connectionsByOrg: Record<string, Record<string, Array<{ status: string }>>> = {
			[workspaces[0].id]: {},
			[workspaces[1].id]: { "synthetic.acme": [{ status: "active" }] },
			[workspaces[2].id]: { "synthetic.acme": [{ status: "active" }] },
		};
		const deps = makeDeps();
		deps.listLiveGrantedOrganizations = async () => workspaces as never;
		deps.manageCatalog = (async (args: { action: string }, _env: Env, context: ToolContext) =>
			args.action === "list_catalog"
				? { catalogs: { connectors: { entries: [] } } }
				: installedByOrg[context.organizationId]) as never;
		deps.visibleStatuses = async (context) => new Map(Object.entries(connectionsByOrg[context.organizationId] ?? {})
			.map(([key, rows]) => [key, rows[0].status]));
		const account = {
			...ctx,
			organizationId: null,
			memberRole: null,
			allowCrossOrg: true,
			grantedOrganizationIds: workspaces.map((w) => w.id),
		} as AccountToolContext;

		const hits = await searchLiveConnectors("acme", env, account, deps);
		expect(hits).toHaveLength(4);
		expect(hits[0]).toContain("Workspace gamma-synthetic");
		expect(hits[0]).toContain("connector 'synthetic.acme'");
		expect(hits[0]).toContain("CONNECTED");
		expect(hits[1]).toContain("Workspace beta-synthetic");
		expect(hits[1]).toContain("connector 'synthetic.acme'");
		expect(hits[1]).toContain("CONNECTED");
		expect(hits[2]).toContain("Workspace alpha-synthetic");
		expect(hits[2]).toContain("connector 'synthetic.acme'");
		expect(hits[2]).not.toContain("CONNECTED");
		expect(hits[3]).toContain("Workspace gamma-synthetic");
		expect(hits[3]).toContain("connector 'synthetic.notes'");

		const singleWorkspace = await searchLiveConnectors(
			"acme",
			env,
			{ ...ctx, organizationId: workspaces[2].id } as ToolContext,
			deps
		);
		expect(singleWorkspace).toHaveLength(2);
		expect(singleWorkspace[0]).toContain("connector 'synthetic.acme'");
		expect(singleWorkspace[0]).toContain("CONNECTED");
		expect(singleWorkspace[1]).toContain("connector 'synthetic.notes'");
	});
});
