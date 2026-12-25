import { describe, expect, it } from "bun:test";
import {
	BANNED_PATHS,
	METHOD_METADATA,
	type MethodAccess,
} from "../../../sandbox/method-metadata";
import { SDK_FIELD_ALIASES } from "../../../sandbox/sdk-aliases";
import { buildClientSDK } from "../../../sandbox/client-sdk";
import { getSdkPreflight } from "../../../sandbox/sdk-preflight";
import { sdkMethodSignature } from "../../../sandbox/sdk-signatures";
import type { Env } from "../../../index";
import type { ToolContext } from "../../../tools/registry";

const testEnv: Env = { ENVIRONMENT: "test" } as Env;
const testCtx: ToolContext = {
	organizationId: "test-org",
	userId: "test-user",
	memberRole: "owner",
	isAuthenticated: true,
	tokenType: "oauth",
	scopedToOrg: false,
	allowCrossOrg: true,
};

/** The signature `search_sdk` shows, printed from the schema or hand-written. */
function signatureOf(path: string): string {
	const metadata = METHOD_METADATA[path];
	return (metadata && sdkMethodSignature(path, metadata)) ?? "";
}

function enumerateSdkMethods(): {
	namespaceMethods: string[];
	topLevelMethods: string[];
} {
	const sdk = buildClientSDK(testCtx, testEnv);
	const namespaceMethods: string[] = [];
	const topLevelMethods: string[] = [];

	for (const [name, value] of Object.entries(sdk)) {
		if (typeof value === "function") {
			topLevelMethods.push(name);
			continue;
		}
		if (!value || typeof value !== "object") continue;
		for (const method of Object.keys(value)) {
			namespaceMethods.push(`${name}.${method}`);
		}
	}

	return { namespaceMethods, topLevelMethods };
}

describe("method-metadata", () => {
	it("has metadata for every namespace method", () => {
		const { namespaceMethods } = enumerateSdkMethods();
		const missing = namespaceMethods.filter(
			(path) => !(path in METHOD_METADATA)
		);
		expect(missing).toEqual([]);
	});

	it("has a runtime method for every namespace metadata entry (no phantom docs)", () => {
		// The reverse direction: a METHOD_METADATA key without a runtime method is
		// dead documentation that search_sdk advertises but the sandbox rejects.
		const { namespaceMethods, topLevelMethods } = enumerateSdkMethods();
		const runtime = new Set([...namespaceMethods, ...topLevelMethods]);
		const phantom = Object.keys(METHOD_METADATA).filter(
			(path) => !runtime.has(path)
		);
		expect(phantom).toEqual([]);
	});

	it("has entries for top-level methods", () => {
		const { topLevelMethods } = enumerateSdkMethods();
		for (const m of topLevelMethods) {
			expect(METHOD_METADATA).toHaveProperty(m);
		}
	});

	it("has valid access levels on every entry", () => {
		const valid: MethodAccess[] = ["read", "write", "external", "admin"];
		for (const [path, meta] of Object.entries(METHOD_METADATA)) {
			expect(valid).toContain(meta.access);
			expect(meta.summary.length).toBeGreaterThan(0);
			if (meta.example) {
				expect(meta.example).toContain("client.");
			}
			void path;
		}
	});

	it("gives every non-read namespace method a schema-backed dry-run preflight", () => {
		const sdk = buildClientSDK(testCtx, testEnv) as unknown as Record<
			string,
			Record<string, unknown>
		>;
		const missing = Object.entries(METHOD_METADATA)
			.filter(([, metadata]) => metadata.access !== "read")
			.filter(([path]) => path.includes("."))
			.filter(([path]) => {
				const [namespace, method] = path.split(".");
				return !getSdkPreflight(sdk[namespace]?.[method]);
			})
			.map(([path]) => path);

		expect(missing).toEqual([]);
	});

	it("uses dotted path keys", () => {
		for (const path of Object.keys(METHOD_METADATA)) {
			expect(path).toMatch(/^[a-zA-Z]+(\.[a-zA-Z]+)?$/);
		}
	});

	it("never exposes banned paths", () => {
		for (const banned of BANNED_PATHS) {
			expect(METHOD_METADATA).not.toHaveProperty(banned);
		}
	});

	it("classifies external side-effects correctly for known methods", () => {
		expect(METHOD_METADATA["operations.execute"].access).toBe("external");
		expect(METHOD_METADATA["feeds.trigger"].access).toBe("external");
		expect(METHOD_METADATA["automations.trigger"].access).toBe("external");
		expect(METHOD_METADATA["connections.test"].access).toBe("external");
		expect(METHOD_METADATA["authProfiles.test"].access).toBe("external");
	});

	it("classifies reads correctly for known methods", () => {
		expect(METHOD_METADATA["entities.list"].access).toBe("read");
		expect(METHOD_METADATA["automations.list"].access).toBe("read");
		expect(METHOD_METADATA["organizations.list"].access).toBe("read");
	});

	it("exposes org-read admin lists in read mode (agents.list/get)", () => {
		// These are org-read-gated at runtime (requireOrgReadAccess / org-scoped
		// query) but were tagged access:"admin", so query_sdk read mode dropped the
		// whole namespace → opaque "Cannot read properties of undefined". Reclassify
		// ONLY the reads; the mutating siblings must stay admin.
		expect(METHOD_METADATA["agents.list"].access).toBe("read");
		expect(METHOD_METADATA["agents.get"].access).toBe("read");
		// Mutations stay admin-gated — reclassifying reads must not leak writes.
		expect(METHOD_METADATA["agents.create"].access).toBe("admin");
		expect(METHOD_METADATA["agents.update"].access).toBe("admin");
		expect(METHOD_METADATA["agents.delete"].access).toBe("admin");
	});

	it("schedules.* discovery matches the enforced manage_schedules tier (all admin)", () => {
		// manage_schedules is owner-admin for every action (schedule rows carry
		// agent prompts and delivery context), enforced via the explicit
		// OWNER_ADMIN_ACTIONS entry and pinned by the tool-access matrix. The SDK
		// metadata must say the same: a method that advertises read-safe but is
		// denied at runtime is discovery-vs-enforcement drift (#2607), so
		// `schedules.list` is admin — not read.
		expect(METHOD_METADATA["schedules.list"].access).toBe("admin");
		expect(METHOD_METADATA["schedules.create"].access).toBe("admin");
		expect(METHOD_METADATA["schedules.update"].access).toBe("admin");
		expect(METHOD_METADATA["schedules.pause"].access).toBe("admin");
		expect(METHOD_METADATA["schedules.cancel"].access).toBe("admin");
	});

	it("spells the runtime-enforced enums into entities.link / entities.listLinks signatures", () => {
		// The enums are validated at runtime (contract manage-entity.ts) but weren't
		// in the search_sdk signatures, so a client had no way to discover the legal
		// values before a call rejected.
		const linkSig = signatureOf("entities.link");
		expect(linkSig).toContain("source?: 'ui' | 'llm' | 'feed' | 'api'");
		const listLinksSig = signatureOf("entities.listLinks");
		expect(listLinksSig).toContain(
			"direction?: 'outbound' | 'inbound' | 'both'",
		);
	});

	it("documents object signatures for named id methods", () => {
		const objectSignatureMethods = [
			"entities.get",
			"entities.delete",
			"feeds.get",
			"feeds.trigger",
			"feeds.delete",
			"classifiers.delete",
			"schedules.cancel",
			"automations.get",
			"automations.claimNextWindow",
			"automations.trigger",
			"automations.delete",
			"entitySchema.deleteType",
			"entitySchema.deleteRelType",
			"entitySchema.listRules",
		];

		for (const path of objectSignatureMethods) {
			expect(METHOD_METADATA[path]?.example, path).toMatch(/\(\{/);
		}
	});

	it("documents the schedules.create payload contract (discriminated union)", () => {
		// The live failure: the summary alone ("Create a one-shot or recurring
		// schedule") gives an MCP client no way to discover the required
		// description/run_at fields or the payload discriminant, so every first
		// call 400s. The signature must spell out both payload variants.
		const create = METHOD_METADATA["schedules.create"];
		const sig = signatureOf("schedules.create");
		expect(sig).toContain("description: string");
		expect(sig).toContain("run_at: string");
		expect(sig).toContain("cron?: string");
		expect(sig).toContain("type: 'send_notification'");
		expect(sig).toContain("title: string");
		expect(sig).toContain("recipients?");
		expect(sig).toContain("resource_url?");
		expect(sig).toContain("type: 'wake_agent'");
		expect(sig).toContain("agent_id: string");
		expect(sig).toContain("prompt: string");
		expect(sig).toContain("thread_id?");
		expect(create.example ?? "").toContain("payload");
		expect(create.usageExample ?? "").toContain("send_notification");
	});

	it("enumerates the valid catalog.listCatalog kinds", () => {
		// {kind: 'connector'} and {kinds: ['connector']} both failed live with
		// errors that never named the valid (plural) values.
		const sig = signatureOf("catalog.listCatalog");
		expect(sig).toContain("'connectors'");
		expect(sig).toContain("'skills'");
		expect(sig).toContain("'automations'");
	});

	it("documents the exact positional signature AND the accepted object form for every positional-id method", () => {
		// #2046: these methods take a positional id at runtime but were described
		// like named-object methods, so discovery and runtime disagreed. Every one
		// must now document `path(field: type)` and the `{ field }` object form the
		// runtime also accepts.
		const positional: Array<[string, string]> = [
			["connections.get", "connection_id"],
			["connections.test", "connection_id"],
			["connections.delete", "connection_id"],
			["connections.reauthenticate", "connection_id"],
			["agents.get", "agent_id"],
			["agents.delete", "agent_id"],
			["entitySchema.getType", "slug"],
			["entitySchema.getRelType", "slug"],
			["entitySchema.auditType", "slug"],
			["operations.getRun", "run_id"],
			["automations.getVersions", "automation_id"],
			["authProfiles.get", "auth_profile_slug"],
			["authProfiles.test", "auth_profile_slug"],
			["authProfiles.delete", "auth_profile_slug"],
			["notifications.markRead", "notification_id"],
		];
		for (const [path, field] of positional) {
			const sig = signatureOf(path);
			expect(sig, path).toStartWith(`${path}(${field}:`);
			expect(sig, path).toContain(`{ ${field} }`);
		}
	});

	it("documents the exact runtime field names for the #2046 wrong-field mismatches", () => {
		const expectations: Array<[string, string[]]> = [
			["feeds.create", ["connection_id: "]],
			["schedules.update", ["id: string"]],
			["schedules.pause", ["id: string"]],
			["schedules.cancel", ["id: string"]],
			["views.remove", ["key: string"]],
			["automations.setReactionScript", ["reaction_script: string"]],
			[
				"notifications.send",
				[
					"title: string",
					"body?: string",
					"'admins' | 'all' | string[]",
					"input_schema?: object",
					"run_id?: number",
				],
			],
			[
				"connections.update",
				[
					"display_name?: string",
					"device_worker_id?: string | null",
					"replace_config?: boolean",
				],
			],
			[
				"automations.create",
				["device_worker_id?: string | null", "'agy' | null"],
			],
			[
				"classifiers.classify",
				["classifier_slug: string", "'llm' | 'user'", "confidence?: number | null"],
			],
			["classifiers.create", ["attribute_values", "examples?: string[]"]],
		];
		for (const [path, fragments] of expectations) {
			const sig = signatureOf(path);
			for (const fragment of fragments) {
				expect(sig, `${path} signature documents ${fragment}`).toContain(
					fragment,
				);
			}
		}
	});

	it("advertises authProfiles.get at the tier manage_auth_profiles enforces (read)", () => {
		expect(METHOD_METADATA["authProfiles.get"].access).toBe("read");
		// Credential-bearing siblings stay gated.
		expect(METHOD_METADATA["authProfiles.create"].access).toBe("write");
		expect(METHOD_METADATA["authProfiles.update"].access).toBe("write");
		expect(METHOD_METADATA["authProfiles.test"].access).toBe("external");
	});

	it("publishes only canonical entity methods and inputs", () => {
		expect(Object.keys(METHOD_METADATA).filter((path) => path.startsWith("entities.")).sort()).toEqual([
			"entities.create", "entities.delete", "entities.discoverDuplicates", "entities.get",
			"entities.link", "entities.list", "entities.listLinks", "entities.unlink",
			"entities.update", "entities.updateLink",
		]);
		expect(Object.keys(SDK_FIELD_ALIASES).filter((path) => path.startsWith("entities."))).toEqual([]);
	});

	it("keeps the alias registry aligned with runtime methods and their docs", () => {
		const { namespaceMethods } = enumerateSdkMethods();
		for (const [path, aliases] of Object.entries(SDK_FIELD_ALIASES)) {
			expect(namespaceMethods, path).toContain(path);
			const meta = METHOD_METADATA[path];
			expect(meta, path).toBeDefined();
			const doc = `${signatureOf(path)} ${meta?.example ?? ""}`;
			for (const [alias, canonical] of Object.entries(aliases)) {
				// an alias that equals its canonical field is a registry bug
				expect(alias, path).not.toBe(canonical);
				expect(doc, `${path} documents canonical field ${canonical}`).toContain(
					canonical,
				);
			}
		}
	});
});
