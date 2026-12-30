import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BROWSER_VERIFY_ACTION, BROWSER_VERIFY_OPERATION } from "@lobu/connector-sdk";
import { chromium, type BrowserContext, type Page } from "playwright-vanilla";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { generateSecureToken, hashToken } from "../../auth/oauth/utils";
import { upsertEntityApprovalPolicy } from "../../authz/entity-policy";
import { ArtifactStore, eventArtifactBinding } from "../../gateway/files/artifact-store";
import * as gatewayServices from "../../lobu/gateway";
import { createConnectorOperationRun } from "../../runs/queue-service";
import { executeTool } from "../../tools/execute";
import { ensureLiveBrowserProfile } from "../../utils/live-browser-profile";
import { compileConnectorSource, extractConnectorMetadata } from "../../utils/connector-compiler";
import { dispatchChromeActionToExtension } from "../../worker-api/dispatch-chrome-action";
import { requestSourceAttribution } from "../../worker-api/device-source-attribution";
import { parseDependencyUnavailableError } from "../../connectors/dependency-unavailable";
import { DEVICE_ONLINE_WINDOW_SECONDS } from "../../utils/device-liveness";
import { __resetPublicOriginCachesForTests } from "../../utils/public-origin";
import { cleanupTestDatabase, getTestDb } from "../setup/test-db";
import { createTestConnection, createTestConnectorDefinition, createTestSession, seedOwnerContext } from "../setup/test-fixtures";
import { post, testRequest } from "../setup/test-helpers";

declare const chrome: {
	storage: {
		local: {
			set(settings: Record<string, unknown>): Promise<void>;
			get(keys: string[] | null): Promise<Record<string, any>>;
		};
	};
	permissions: { contains(request: { origins: string[] }): Promise<boolean> };
	tabs: {
		create(options: { url: string; active: boolean }): Promise<{ id: number }>;
		query(
			query: Record<string, unknown>,
		): Promise<Array<{ id: number; url?: string }>>;
		get(id: number): Promise<{ id: number }>;
		update(id: number, options: { active: boolean }): Promise<{ id: number }>;
	};
	// chrome://extensions only: the API behind Chrome's own "Site access" UI.
	developerPrivate: {
		updateExtensionConfiguration(update: { extensionId: string; hostAccess: string }): Promise<void>;
		addHostPermission(extensionId: string, host: string): Promise<void>;
		removeHostPermission(extensionId: string, host: string): Promise<void>;
	};
};

beforeEach(cleanupTestDatabase);
afterAll(cleanupTestDatabase);

type TestOrg = Awaited<ReturnType<typeof seedOwnerContext>>["org"];
type TestUser = Awaited<ReturnType<typeof seedOwnerContext>>["user"];

/** One launched extension profile: its own user-data dir and service worker. */
interface ExtensionProfile {
	browser: BrowserContext;
	control: Page;
	extensionId: string;
}

/** A paired profile: a device worker with its own token, like a real pairing. */
interface PairedProfile extends ExtensionProfile {
	workerId: string;
	deviceId: string;
}

async function until<T>(
	read: () => Promise<T | undefined>,
	description: string,
	transportErrors: string[] = [],
): Promise<T> {
	const deadline = Date.now() + 40000;
	while (Date.now() < deadline) {
		const value = await read();
		if (value !== undefined) return value;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(
		`Timed out: ${description}; transport errors: ${transportErrors.join("; ")}`,
	);
}

/**
 * Real Chromium -> HTTP -> production gateway handlers -> test Postgres. Each
 * profile is a separate user-data dir loading the same unpacked extension, so
 * every profile has the same extension id, its own site permissions and its
 * own device worker. Only target websites are fixtures (`routes`).
 */
async function startExtensionGateway(options: {
	org: TestOrg;
	user: TestUser;
	hostPermissions: string[];
	routes: (browser: BrowserContext) => Promise<void>;
}) {
	const sql = getTestDb();
	const temporary = await mkdtemp(join(tmpdir(), "lobu-chrome-gateway-test-"));
	const browsers: BrowserContext[] = [];
	const transportErrors: string[] = [];
	// The extension holds no site access to the gateway, so every poll is a
	// cross-origin request the server's CORS policy must admit on its own.
	const forwardedHeaders = [
		"authorization",
		"content-type",
		"origin",
		"access-control-request-method",
		"access-control-request-headers",
	];
	const server = createServer(async (req, res) => {
		// A real gateway sees a closed browser's held poll end: the node adapter
		// aborts the request signal, so the hold never claims work for it.
		const disconnected = new AbortController();
		res.on("close", () => {
			if (!res.writableFinished) disconnected.abort();
		});
		try {
			let raw = "";
			for await (const chunk of req) raw += chunk;
			const response = await testRequest(req.method!, req.url!, {
				rawBody: raw || undefined,
				headers: Object.fromEntries(
					forwardedHeaders.flatMap((name) => {
						const value = req.headers[name];
						return typeof value === "string" ? [[name, value]] : [];
					}),
				),
				signal: disconnected.signal,
			});
			res.writeHead(response.status, Object.fromEntries(response.headers));
			res.end(await response.text());
		} catch (error) {
			if (disconnected.signal.aborted) return;
			transportErrors.push(String(error));
			res.writeHead(500);
			res.end("{}");
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("No fixture port");
	const origin = `http://127.0.0.1:${address.port}`;
	// The extension opens links only on the gateway it is paired to.
	vi.stubEnv("PUBLIC_GATEWAY_URL", origin);
	__resetPublicOriginCachesForTests();
	const extension = join(temporary, "extension");
	await cp(
		fileURLToPath(new URL("../../../../owletto/apps/chrome", import.meta.url)),
		extension,
		{ recursive: true },
	);
	const manifest = JSON.parse(
		await readFile(join(extension, "manifest.json"), "utf8"),
	);
	manifest.host_permissions = options.hostPermissions;
	await writeFile(join(extension, "manifest.json"), JSON.stringify(manifest));
	await writeFile(
		join(extension, "probe.html"),
		"<!doctype html><title>Synthetic extension controller</title>",
	);

	/** Start (or restart) the profile in its own user-data dir. */
	async function launch(profile: string): Promise<ExtensionProfile> {
		const browser = await chromium.launchPersistentContext(
			join(temporary, profile),
			{
				channel: "chromium",
				headless: true,
				args: [
					`--disable-extensions-except=${extension}`,
					`--load-extension=${extension}`,
				],
			},
		);
		browsers.push(browser);
		await options.routes(browser);
		const worker =
			browser.serviceWorkers()[0] ??
			(await browser.waitForEvent("serviceworker"));
		const control = await browser.newPage();
		await control.goto(new URL("./probe.html", worker.url()).href);
		return { browser, control, extensionId: new URL(worker.url()).host };
	}

	async function pair(profile: string): Promise<PairedProfile> {
		const workerId = `synthetic-browser-${profile}-${generateSecureToken(4)}`;
		const token = `owl_pat_${generateSecureToken(24)}`;
		await sql`
      INSERT INTO personal_access_tokens (token_hash, token_prefix, user_id, organization_id, name, scope, worker_id, created_at, updated_at)
      VALUES (${hashToken(token)}, ${token.slice(0, 12)}, ${options.user.id}, ${options.org.id}, 'Synthetic browser test', 'device_worker:run', ${workerId}, NOW(), NOW())
    `;
		const launched = await launch(profile);
		await launched.control.evaluate(
			async (settings) => chrome.storage.local.set(settings),
			{
				"owletto.gatewayUrl": origin,
				"owletto.workerId": workerId,
				"owletto.accessToken": token,
			},
		);
		const device = await until(async () => {
			const [row] = await sql<
				{ id: string }[]
			>`SELECT d.id FROM device_workers d
        WHERE d.worker_id = ${workerId} AND d.connector_manifests ? 'chrome'
          AND EXISTS (
            SELECT 1 FROM connector_definitions cd
            WHERE cd.organization_id = ${options.org.id} AND cd.key = 'chrome' AND cd.status = 'active'
              AND cd.version = d.connector_manifests->'chrome'->'manifest'->>'version'
          )`;
			return row;
		}, `${profile} authenticated registration and manifest ingestion`, transportErrors);
		return { ...launched, workerId, deviceId: device.id };
	}

	async function close() {
		for (const browser of browsers) await browser.close();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await rm(temporary, { recursive: true, force: true });
		vi.unstubAllEnvs();
		__resetPublicOriginCachesForTests();
	}

	return {
		launch,
		pair,
		close,
		transportErrors,
		until: <T>(read: () => Promise<T | undefined>, description: string) =>
			until(read, description, transportErrors),
	};
}

// Only the target website is a fixture. Worker registration, authentication,
// manifest ingestion, routing, ownership injection and completion are real.
it("persists pinned browser actions, shares agent tabs, and protects user tabs", async () => {
	const sql = getTestDb();
	const { org, user } = await seedOwnerContext();
	await upsertEntityApprovalPolicy(org.id, {
		resourceClass: "connector_action", connectorKey: "chrome", effects: { execute: "auto" },
	});
	// Device connections auto-wire only in their owner's personal org, which is
	// where a real paired browser lands.
	await sql`UPDATE organization SET metadata = ${sql.json({ personal_org_for_user_id: user.id })} WHERE id = ${org.id}`;
	const fixtureUrl = "https://fixture.example/page";
	const gateway = await startExtensionGateway({
		org,
		user,
		hostPermissions: ["https://fixture.example/*", "https://account.example/*"],
		routes: (browser) =>
			browser.route("https://fixture.example/**", (route) =>
				route.fulfill({
					contentType: "text/html",
					body: '<!doctype html><title>Gateway browser fixture</title><button id="increment" onclick="this.textContent=++window.clicks">Increment</button><button id="pay" onclick="window.paid++">Pay now</button><button id="icon"><svg width="10" height="10"></svg></button><script>window.clicks=0;window.paid=0</script>',
				}),
			),
	});
	const { pair, transportErrors } = gateway;
	const until = gateway.until;
	try {
		const selected = await pair("selected");
		const other = await pair("other");
		await sql`INSERT INTO agents (id, organization_id, name) VALUES ('synthetic-controller', ${org.id}, 'Research agent')`;
		await sql`INSERT INTO oauth_clients (id, client_name, redirect_uris)
      VALUES ('synthetic-mcp-client', 'Registered MCP client', ARRAY['https://client.example/callback'])`;
		await sql`UPDATE device_workers SET label = 'Selected browser' WHERE id = ${selected.deviceId}::uuid`;
		let sourceAttribution = requestSourceAttribution({
			isAuthenticated: true,
			tokenType: "oauth",
			agentId: "synthetic-controller",
			clientId: "synthetic-mcp-client",
		});
		const connection = await createTestConnection({
			organization_id: org.id,
			connector_key: "chrome",
			created_by: user.id,
			visibility: "private",
			createDefaultFeed: false,
		});
		let connectionId = connection.id;
		const context = {
			title: "Lobu · Gateway fixture",
			kind: "run" as const,
			flow_id: "synthetic-flow-a",
		};
		async function action(
			operationKey: string,
			operationInput: Record<string, unknown>,
			flowId = context.flow_id,
		) {
			const created = await createConnectorOperationRun({
				organizationId: org.id,
				connectionId,
				connectorKey: "chrome",
				operationKey,
				operationInput,
				approvalMode: "device",
				createdByUserId: user.id,
				policyPrincipalKind: "user",
				runMetadata: { source_attribution: sourceAttribution },
				sdkBrowserContext: { ...context, flow_id: flowId },
			});
			return until(async () => {
				const [row] = await sql<
					{
						status: string;
						action_output: Record<string, unknown>;
						error_message: string | null;
						claimed_by: string;
					}[]
				>`
          SELECT status, action_output, error_message, claimed_by FROM runs WHERE id = ${created.runId}
        `;
				return row && ["completed", "failed"].includes(row.status)
					? row
					: undefined;
			}, `${operationKey} durable completion`);
		}
		const unpinned = await action("navigate", {
			url: fixtureUrl,
		});
		expect(unpinned.status).toBe("failed");
		expect(unpinned.error_message).toMatch(/not paired to a specific device/);
		// Reconcile pins a connection to each registered browser on its own poll
		// cycle, so wait for the selected one rather than reading once.
		const paired = await until(async () => {
			const [row] = await sql<
				{ id: number }[]
			>`SELECT id FROM connections WHERE organization_id = ${org.id} AND connector_key = 'chrome' AND device_worker_id = ${selected.deviceId}::uuid AND status = 'active'`;
			return row;
		}, "a connection pinned to the selected browser");
		connectionId = Number(paired.id);
		const opened = await action("navigate", {
			url: fixtureUrl,
			wait_for_load: true,
		});
		expect(opened.status, opened.error_message ?? "navigate failed").toBe(
			"completed",
		);
		expect(opened.claimed_by).toBe(selected.workerId);
		const tabId = opened.action_output.tab_id;
		expect(Number.isInteger(tabId)).toBe(true);
		const evaluated = await action("evaluate", {
			tab_id: tabId,
			expression: 'document.querySelector("#increment").click(); window.clicks',
		});
		expect(evaluated.status, evaluated.error_message ?? "evaluate failed").toBe(
			"completed",
		);
		expect(evaluated.action_output.value).toBe(1);
		// Agent tabs are shared: another session may act in this one.
		const shared = await action(
			"evaluate",
			{ tab_id: tabId, expression: "window.clicks" },
			"synthetic-flow-b",
		);
		expect(shared.status, shared.error_message ?? "evaluate failed").toBe(
			"completed",
		);
		expect(shared.action_output.value).toBe(1);
		// A held click names its element only by snapshot reference, so the person
		// deciding it must be told what that reference points at.
		const page = (expression: string) => action("evaluate", { tab_id: tabId, expression });
		const snapshot = async () => (await action("get_accessibility_tree", { tab_id: tabId })).action_output as {
			document_epoch: number;
			tree: Array<{ ref_id: number; id?: string }>;
		};
		await upsertEntityApprovalPolicy(org.id, {
			resourceClass: "connector_action", connectionId, operationKey: "chrome::click_ref", effects: { execute: "approval" },
		});
		const callAs = (operationInput: Record<string, unknown>, caller: { isAgent: boolean }) =>
			executeTool("manage_operations", operationInput, {} as never, {
				organizationId: org.id, userId: user.id, memberRole: "owner", isAuthenticated: true, tokenType: caller.isAgent ? "oauth" : "session", scopedToOrg: true,
				requestedAgentId: null, clientId: null, baseUrl: "https://gateway.example.test",
				agentId: caller.isAgent ? "synthetic-controller" : null, scopes: ["mcp:read", "mcp:write", "mcp:admin"],
			} as never) as Promise<Record<string, any>>;
		const execute = (operation_key: string, input: Record<string, unknown>) =>
			callAs({ action: "execute", connection_id: connectionId, operation_key, input }, { isAgent: true });
		const hold = async (operationKey: string, input: Record<string, unknown>) => {
			const held = await execute(operationKey, input);
			expect(held, JSON.stringify(held)).toMatchObject({ status: "pending_approval" });
			const [card] = await sql`SELECT metadata->'review_fields' AS review_fields, metadata->'_lobu_review_page' AS page, attachments, origin_id, interaction_input_schema AS form FROM current_event_records
				WHERE run_id = ${held.run_id} AND interaction_type = 'approval'`;
			const [notice] = await sql`SELECT payload_text FROM events
				WHERE organization_id = ${org.id} AND metadata->>'resource_id' = ${String(held.event_id)}`;
			return { runId: held.run_id as number, fields: card.review_fields, page: card.page, pictures: card.attachments, originId: card.origin_id as string, form: card.form, notice: notice.payload_text as string };
		};
		const holdClick = (seen: Awaited<ReturnType<typeof snapshot>>, elementId: string) => hold("click_ref", {
			tab_id: tabId, ref: { document_epoch: seen.document_epoch, ref_id: seen.tree.find((item) => item.id === elementId)!.ref_id },
		});
		const settle = (runId: number) => until(async () => {
			const [row] = await sql`SELECT status, error_message FROM runs WHERE id = ${runId}`;
			return ["completed", "failed"].includes(row.status) ? row : undefined;
		}, "approved click completion");

		// The card shows the page as it was held. Only the card's own copy is stored.
		const pictures = await mkdtemp(join(tmpdir(), "lobu-review-pictures-"));
		const store = new ArtifactStore(pictures);
		const services = vi.spyOn(gatewayServices, "getLobuCoreServices").mockReturnValue({ getArtifactStore: () => store } as never);
		const decideScreenshots = (execute: "approval" | "auto") => upsertEntityApprovalPolicy(org.id, {
			resourceClass: "connector_action", connectionId, operationKey: "chrome::screenshot", effects: { execute },
		});
		const screenshots = async () => (await sql`SELECT status, approval_status FROM runs WHERE organization_id = ${org.id} AND action_key = 'screenshot' ORDER BY id`).map((run) => ({ ...run }));
		try {
			const pictured = await holdClick(await snapshot(), "pay");
			expect(pictured.page).toEqual({ site: "fixture.example", title: "Gateway browser fixture", element: "Button “Pay now”" });
			expect(pictured.notice).not.toContain("Gateway browser fixture");
			expect(pictured.pictures).toHaveLength(1);
			const picture = await store.read(pictured.pictures[0].artifact_id, {
				binding: eventArtifactBinding({ organizationId: org.id, connectionId, originId: pictured.originId }),
			});
			expect(picture?.bytes.subarray(1, 4).toString()).toBe("PNG");
			expect(picture?.metadata.expiresAt).toBeGreaterThan(Date.now());
			expect((await readdir(pictures)).filter((name) => !name.startsWith("."))).toEqual([pictured.pictures[0].artifact_id]);
			expect(await screenshots()).toEqual([{ status: "completed", approval_status: "auto" }]);
			// Holding one call never asks about, or takes, a picture its requester may not take.
			await decideScreenshots("approval");
			expect((await holdClick(await snapshot(), "pay")).pictures).toEqual([]);
			expect(await screenshots()).toHaveLength(1);
			await decideScreenshots("auto");
		} finally {
			services.mockRestore();
			await rm(pictures, { recursive: true, force: true });
		}

		const pay = await holdClick(await snapshot(), "pay");
		expect(pay.fields).toContainEqual({ key: "target", value: "Button “Pay now” on fixture.example" });
		expect(pay.notice).toContain("Button “Pay now” on fixture.example");
		await callAs({ action: "approve", run_id: pay.runId }, { isAgent: false });
		expect(await settle(pay.runId)).toMatchObject({ status: "completed" });
		expect((await page("window.paid")).action_output.value).toBe(1);

		const icon = await holdClick(await snapshot(), "icon");
		expect(icon.fields).toContainEqual({ key: "target", value: "Button with no visible label on fixture.example" });

		// An action on a whole tab names the site its own agent last saw there.
		await upsertEntityApprovalPolicy(org.id, {
			resourceClass: "connector_action", connectionId, operationKey: "chrome::focus_tab", effects: { execute: "approval" },
		});
		expect((await hold("focus_tab", { tab_id: tabId })).fields).not.toContainEqual(expect.objectContaining({ key: "target" }));
		expect(await execute("list_tabs", {})).toMatchObject({ status: "completed" });
		const focus = await hold("focus_tab", { tab_id: tabId });
		expect(focus.fields).toContainEqual({ key: "target", value: "Page last seen on fixture.example" });
		expect(focus.notice).toMatch(/^Page last seen on fixture\.example\. /);
		// A script's card marks its code as code, so the reviewer reads what it is for first.
		const decideScripts = (execute: "approval" | "auto") => upsertEntityApprovalPolicy(org.id, {
			resourceClass: "connector_action", connectionId, operationKey: "chrome::evaluate", effects: { execute },
		});
		await decideScripts("approval");
		const script = await hold("evaluate", { tab_id: tabId, expression: "window.clicks" });
		expect(script.form.properties.expression).toMatchObject({ type: "string", contentMediaType: "text/javascript" });
		expect(script.form.properties.tab_id.contentMediaType).toBeUndefined();
		await decideScripts("auto");
		await callAs({ action: "approve", run_id: script.runId }, { isAgent: false });
		expect(await settle(script.runId)).toMatchObject({ status: "completed" });

		// The page relabels the button while the approval waits: what was approved
		// is no longer there, so the click must not land.
		const relabelled = await holdClick(await snapshot(), "pay");
		await page('document.querySelector("#pay").textContent = "Delete account"');
		await callAs({ action: "approve", run_id: relabelled.runId }, { isAgent: false });
		expect((await settle(relabelled.runId)).error_message).toContain("stale ref");
		expect((await page("window.paid")).action_output.value).toBe(1);

		// The real worker receives server-owned provenance and the real sidepanel
		// shows it while an admitted tool is executing, then clears on completion.
		const panel = await selected.browser.newPage();
		await panel.goto(new URL("./sidepanel.html", selected.control.url()).href);
		// Keeps an action in flight until releaseHeld(), however long the panel takes.
		const HELD = "new Promise(resolve => { window.release = () => resolve(window.clicks); })";
		const fixturePage = selected.browser.pages().find((page) => page.url() === fixtureUrl)!;
		// The panel names the action before the extension runs it, and a background
		// tab gets no animation frames, hence the polling interval.
		const releaseHeld = async () => {
			await fixturePage.waitForFunction("window.release", undefined, { polling: 100 });
			await fixturePage.evaluate("window.release(); delete window.release");
		};
		const inFlight = action("evaluate", {
			tab_id: tabId,
			expression: HELD,
			await_promise: true,
			source_attribution: { agent_name: "Impersonated owner" },
		});
		// One row per agent; the one executing now is marked as working.
		const working = panel.locator('#control-strip li[data-state="working"]');
		const requester = working.locator(".control-name");
		const requesterDetail = async () => (await requester.count()) === 1 ? requester.getAttribute("title") : null;
		// Clicking the name opens the page of whoever it names.
		const openedByClick = async () => {
			const [opened] = await Promise.all([
				selected.browser.waitForEvent("page"),
				requester.click(),
			]);
			await opened.waitForURL(/^http/);
			const { pathname } = new URL(opened.url());
			await opened.close();
			return pathname;
		};
		try {
			const activeText = await until(async () => {
				const text = await requesterDetail();
				return text?.includes("Managed agent: Research agent") ? text : undefined;
			}, "authenticated agent visible in the actual extension sidepanel");
			expect(await requester.textContent()).toBe("Research agent");
			expect(await working.locator(".control-now").textContent()).toContain("Evaluate");
			expect(await working.getByRole("button", { name: "Stop: Research agent" }).isEnabled()).toBe(true);
			expect(activeText).toContain("via Registered MCP client");
			expect(activeText).toContain("Executing on Selected browser");
			expect(activeText).not.toContain("Impersonated owner");
			expect(await openedByClick()).toBe(`/${org.slug}/agents/synthetic-controller`);
		} finally {
			await releaseHeld();
		}
		expect((await inFlight).status).toBe("completed");
		await until(
			async () => ((await working.count()) === 0 ? true : undefined),
			"completion clears the control indicator",
		);
		sourceAttribution = requestSourceAttribution({
			isAuthenticated: true,
			tokenType: "oauth",
			clientId: "synthetic-mcp-client",
		});
		const clientFlight = action("evaluate", {
			tab_id: tabId,
			expression: HELD,
			await_promise: true,
		});
		try {
			await until(async () => {
				const text = await requesterDetail();
				return text?.includes("MCP client: Registered MCP client") ? text : undefined;
			}, "MCP-only requester has its own label");
			expect(await openedByClick()).toBe(`/${org.slug}/agents/connected/synthetic-mcp-client`);
		} finally {
			await releaseHeld();
		}
		expect((await clientFlight).status).toBe("completed");
		await panel.close();
		// A tab the user opened is readable but not mutable without the grant,
		// and a caller cannot launder it through an activation id of its own.
		const userTab = await selected.control.evaluate(
			(url) => chrome.tabs.create({ url, active: false }).then((tab) => tab.id),
			fixtureUrl,
		);
		const denied = await action("evaluate", {
			tab_id: userTab,
			expression: "window.clicks=999",
			activation_tab_id: userTab,
		});
		expect(denied.status).toBe("failed");
		expect(denied.error_message).toMatch(/user's tab/);
		// A live-account probe needs a scratch tab even when its parent draft
		// was activated in a user tab. Exercise dispatch -> poll -> real Chrome,
		// then prove the ordinary draft step still uses only the activated tab.
		const draftUrl = "https://account.example/post/123";
		await selected.browser.route("https://account.example/**", (route) =>
			route.fulfill({ contentType: "text/html", body: '<!doctype html><title>Account fixture</title><textarea></textarea><button onclick="window.submits++">Send</button><script>window.submits=0</script>' }),
		);
		const draftPage = await selected.browser.newPage();
		await draftPage.goto(draftUrl);
		const draftTab = await selected.control.evaluate(async (url) =>
			(await chrome.tabs.query({})).find((tab) => tab.url === url)?.id, draftUrl);
		expect(draftTab).toBeTypeOf("number");
		const connectorKey = "synthetic.browser.account";
		await createTestConnectorDefinition({ key: connectorKey, name: "Account fixture", organization_id: org.id,
			auth_schema: { methods: [{ type: "browser", mode: "live" }] } });
		await sql`UPDATE connector_definitions SET actions_schema = ${sql.json({ prepare_draft: { name: 'Prepare draft', kind: 'write' } })},
      browser = ${sql.json({ origins: ['https://account.example'], accountProbe: {
        url: 'https://account.example/account', expression: '({ accountId: "synthetic-account" })',
      } })} WHERE organization_id = ${org.id} AND key = ${connectorKey}`;
		await upsertEntityApprovalPolicy(org.id, {
			resourceClass: "connector_action", connectorKey, effects: { execute: "auto" },
		});
		const account = await ensureLiveBrowserProfile({ organizationId: org.id, connectorKey,
			deviceWorkerId: selected.deviceId, userId: user.id });
		await sql`UPDATE auth_profiles SET status = 'active', auth_data = ${sql.json({ mode: 'live', account_id: 'synthetic-account' })} WHERE id = ${account.id}`;
		const source = await createTestConnection({ organization_id: org.id, connector_key: connectorKey,
			created_by: user.id, visibility: "private", createDefaultFeed: false });
		await sql`UPDATE connections SET device_worker_id = ${selected.deviceId}::uuid, auth_profile_id = ${account.id} WHERE id = ${source.id}`;
		const parent = await createConnectorOperationRun({ organizationId: org.id, connectionId: source.id,
			connectorKey, operationKey: "prepare_draft", operationInput: {}, approvalMode: "inline",
			policyPrincipalKind: "user", policyPrincipalId: user.id, createdByUserId: user.id,
			activation: { kind: "page_visit", urls: [draftUrl], expiresInSeconds: 900 } });
		await sql`UPDATE runs SET status = 'running', activated_at = now(),
      activated_by_device_worker_id = ${selected.deviceId}::uuid, activation_tab_id = ${draftTab!},
      run_metadata = run_metadata || ${sql.json({ page_activation_url: draftUrl })} WHERE id = ${parent.runId}`;
		const staged = await dispatchChromeActionToExtension({ organizationId: org.id, parentRunId: parent.runId,
			actionKey: "evaluate", actionInput: { tab_id: draftTab,
				expression: 'document.querySelector("textarea").value="Review this draft"; document.querySelector("textarea").value',
				browser_account_probe: true, activation_tab_id: 999999,
			} });
		expect(staged.status, staged.error_message ?? "account-checked draft failed").toBe("completed");
		expect(staged.output?.value).toBe("Review this draft");
		expect(draftPage.url()).toBe(draftUrl);
		expect(await draftPage.locator("textarea").inputValue()).toBe("Review this draft");
		expect(await draftPage.evaluate("window.submits")).toBe(0);
		const steps = await sql`SELECT action_key, target_device_worker_id, status FROM runs WHERE parent_run_id = ${parent.runId} ORDER BY id`;
		expect(steps.map((step) => step.action_key)).toEqual(["navigate", "evaluate", "evaluate"]);
		expect(steps.every((step) => step.status === "completed" && step.target_device_worker_id === selected.deviceId)).toBe(true);
		// Exercise the public SDK setup path against the real extension. The
		// provider is the only fixture: a click signs in, and its page supplies
		// the identity rather than a fabricated worker completion payload.
		const setupKey = "synthetic.browser.setup";
		const setupUrl = "https://account.example/signin";
		await selected.browser.route(setupUrl, (route) => route.fulfill({
			contentType: "text/html",
			body: '<!doctype html><title>Provider sign-in fixture</title><button onclick="localStorage.setItem(\'signed-in\',\'yes\');this.textContent=\'Signed in\'">Sign in</button>',
		}));
		await createTestConnectorDefinition({ key: setupKey, name: "Browser setup fixture", organization_id: org.id,
			feeds_schema: {}, auth_schema: { methods: [{ type: "browser", mode: "live" }] } });
		const setupSource = await compileConnectorSource(`
      import { defineConnector } from '@lobu/connector-sdk';
      export default defineConnector({ key: '${setupKey}', name: 'Browser setup fixture', version: '1.0.0',
        authSchema: { methods: [{ type: 'browser', mode: 'live' }] }, feeds: {},
        browser: { origins: ['https://account.example'], accountProbe: {
          url: '${setupUrl}', expression: 'localStorage.getItem("signed-in") === "yes" ? { accountId: "synthetic-setup-account" } : null',
        } },
      });
    `);
		await sql`UPDATE connector_versions SET compiled_code = ${setupSource.compiledCode}, compiled_code_hash = ${setupSource.compiledCodeHash}
      WHERE connector_key = ${setupKey} AND version = '1.0.0'`;
		await sql`UPDATE connector_definitions SET supports_execute = true, actions_schema = ${sql.json({ [BROWSER_VERIFY_OPERATION]: BROWSER_VERIFY_ACTION })},
      browser = ${sql.json({ origins: ['https://account.example'], accountProbe: {
        url: setupUrl, expression: 'localStorage.getItem("signed-in") === "yes" ? { accountId: "synthetic-setup-account" } : null',
      } })} WHERE organization_id = ${org.id} AND key = ${setupKey}`;
		await upsertEntityApprovalPolicy(org.id, {
			resourceClass: "connector_action", connectorKey: setupKey, effects: { execute: "auto" },
		});
		const session = await createTestSession(user.id);
		const sdk = async (script: string) => {
			const response = await post(`/api/${org.slug}/run_sdk`, {
				cookie: session.cookieHeader, body: { script },
			});
			expect(response.status).toBe(200);
			const result = await response.json();
			expect(result.success, JSON.stringify(result.error)).toBe(true);
			return result.return_value;
		};
		await selected.control.evaluate((id) => chrome.tabs.update(id, { active: true }), userTab);
		const pending = await sdk(`export default async (_ctx, client) => client.connections.connect(${JSON.stringify({ connector_key: setupKey, device_worker_id: selected.deviceId })})`);
		expect(pending).toMatchObject({ status: "setup_required", setup_family: "browser" });
		const providerTab = await selected.control.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]);
		expect(providerTab.url, JSON.stringify(pending)).toBe(setupUrl);
		expect((await sql`SELECT status FROM connections WHERE id = ${pending.connection_id}`)[0].status).toBe("pending_auth");
		const providerPage = selected.browser.pages().find((page) => page.url() === setupUrl)!;
		await providerPage.getByRole("button", { name: "Sign in", exact: true }).click();
		await selected.control.evaluate((id) => chrome.tabs.update(id, { active: true }), userTab);
		const verified = await sdk(`export default async (_ctx, client) => client.operations.execute(${JSON.stringify({ connection_id: pending.connection_id, operation_key: "verify_browser", input: {} })})`);
		expect(verified).toMatchObject({ status: "completed", output: { browser_ready: true, account_verified: true } });
		const focusedAgain = await selected.control.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]);
		expect(focusedAgain.id).toBe(providerTab.id);
		const bindings = await sql`SELECT c.status, c.device_worker_id, ap.auth_data->>'account_id' AS account_id
      FROM connections c JOIN auth_profiles ap ON ap.id = c.auth_profile_id
      WHERE c.organization_id = ${org.id} AND c.connector_key = ${setupKey}`;
		expect(bindings).toEqual([{ status: "active", device_worker_id: selected.deviceId, account_id: "synthetic-setup-account" }]);
		expect(await other.control.evaluate(async (url) => (await chrome.tabs.query({})).some((tab) => tab.url === url), setupUrl)).toBe(false);
		expect(
			await other.control.evaluate(() =>
				chrome.tabs
					.query({})
					.then((tabs) => tabs.some((tab) => tab.url?.startsWith("https://fixture.example/"))),
			),
		).toBe(false);
		const closed = await action("close_tab", { tab_id: tabId });
		expect(closed.status).toBe("completed");
		expect(
			await selected.control.evaluate(
				(id) =>
					chrome.tabs.get(id).then(
						() => true,
						() => false,
					),
				tabId as number,
			),
		).toBe(false);
		expect(transportErrors).toEqual([]);
	} finally {
		await gateway.close();
	}
}, 180000);

// A user with the extension in two Chrome profiles: one extension id, two
// device workers, each with its own site permissions and its own provider
// login. A connection bound to one profile must never fall through to the other.
it("keeps a connection on its own Chrome profile while another profile is online", async () => {
	const sql = getTestDb();
	const { org, user } = await seedOwnerContext();
	await sql`UPDATE organization SET metadata = ${sql.json({ personal_org_for_user_id: user.id })} WHERE id = ${org.id}`;
	await upsertEntityApprovalPolicy(org.id, {
		resourceClass: "connector_action", connectorKey: "chrome", effects: { execute: "auto" },
	});
	const site = "https://accounts.example";
	// One synthetic provider with two accounts. Each profile's own site storage
	// holds which account it is signed into.
	const gateway = await startExtensionGateway({
		org,
		user,
		// Declared so Chrome's own per-profile Site access settings can withhold,
		// grant and revoke it, as a user does.
		hostPermissions: [`${site}/*`],
		routes: (browser) =>
			browser.route(`${site}/**`, (route) =>
				route.fulfill({
					contentType: "text/html",
					body: '<!doctype html><title>Two-account provider</title><button id="account-a" onclick="localStorage.setItem(\'account\',\'account-a\')">Account A</button><button id="account-b" onclick="localStorage.setItem(\'account\',\'account-b\')">Account B</button>',
				}),
			),
	});
	const { pair, launch, transportErrors, until } = gateway;
	/** Chrome's per-profile Site access controls, behind chrome://extensions. */
	const siteAccess = async (profile: ExtensionProfile, change: "withhold" | "grant" | "revoke") => {
		const settings = await profile.browser.newPage();
		await settings.goto("chrome://extensions/");
		await settings.evaluate(
			async ({ id, change, host }) => {
				if (change === "withhold")
					await chrome.developerPrivate.updateExtensionConfiguration({ extensionId: id, hostAccess: "ON_CLICK" });
				else if (change === "grant") await chrome.developerPrivate.addHostPermission(id, host);
				else await chrome.developerPrivate.removeHostPermission(id, host);
			},
			{ id: profile.extensionId, change, host: `${site}/*` },
		);
		await settings.close();
	};
	const hasSiteAccess = (profile: ExtensionProfile) =>
		profile.control.evaluate((origins) => chrome.permissions.contains({ origins }), [`${site}/*`]);
	const openSiteTabs = (profile: ExtensionProfile) =>
		profile.control.evaluate(
			async (site) => (await chrome.tabs.query({})).filter((tab) => tab.url?.startsWith(site)).map((tab) => tab.id),
			site,
		);
	const signIn = async (profile: ExtensionProfile, account: "account-a" | "account-b") => {
		const page = await profile.browser.newPage();
		await page.goto(`${site}/signin`);
		await page.locator(`#${account}`).click();
		await page.close();
	};

	try {
		const profileA = await pair("profile-a");
		const profileB = await pair("profile-b");
		expect(profileA.extensionId).toBe(profileB.extensionId);
		expect(profileA.deviceId).not.toBe(profileB.deviceId);
		for (const profile of [profileA, profileB]) await siteAccess(profile, "withhold");
		await siteAccess(profileA, "grant");
		expect([await hasSiteAccess(profileA), await hasSiteAccess(profileB)]).toEqual([true, false]);
		await signIn(profileA, "account-a");
		await signIn(profileB, "account-b");

		// A browser-live connector whose feed read runs in the bound profile.
		const connectorKey = "synthetic.browser.two-accounts";
		const probe = {
			url: `${site}/account`,
			expression: '(() => { const account = localStorage.getItem("account"); return account ? { accountId: account } : null; })()',
		};
		const compiled = await compileConnectorSource(`
      import { defineConnector } from '@lobu/connector-sdk';
      export default defineConnector({ key: '${connectorKey}', name: 'Two-account provider', version: '1.0.0',
        authSchema: { methods: [{ type: 'browser', mode: 'live' }] },
        browser: { origins: ['${site}'], accountProbe: ${JSON.stringify(probe)} },
        feeds: { inbox: { key: 'inbox', name: 'Inbox',
          read: async (ctx) => {
            const tab = await ctx.browser.dispatch('navigate', { url: '${site}/inbox', persistent: true, wait_for_load: true });
            const page = await ctx.browser.dispatch('evaluate', { tab_id: tab.tab_id,
              expression: '({ rows: [{ id: "message-1", account: localStorage.getItem("account") }] })' });
            return { rows: page.value.rows, hasMore: false };
          },
        } },
      });
    `);
		const metadata = await extractConnectorMetadata(compiled.compiledCode);
		await createTestConnectorDefinition({ key: connectorKey, name: "Two-account provider", organization_id: org.id,
			feeds_schema: metadata.feeds as Record<string, Record<string, unknown>>,
			auth_schema: { methods: [{ type: "browser", mode: "live" }] } });
		await sql`UPDATE connector_versions SET compiled_code = ${compiled.compiledCode}, compiled_code_hash = ${compiled.compiledCodeHash}
      WHERE connector_key = ${connectorKey} AND version = '1.0.0'`;
		await sql`UPDATE connector_definitions SET supports_execute = true,
      actions_schema = ${sql.json({ [BROWSER_VERIFY_OPERATION]: BROWSER_VERIFY_ACTION })},
      browser = ${sql.json({ origins: [site], accountProbe: probe })}
      WHERE organization_id = ${org.id} AND key = ${connectorKey}`;
		await upsertEntityApprovalPolicy(org.id, {
			resourceClass: "connector_action", connectorKey, effects: { execute: "auto" },
		});
		const session = await createTestSession(user.id);
		const runSdk = async (script: string) => {
			const response = await post(`/api/${org.slug}/run_sdk`, {
				cookie: session.cookieHeader, body: { script: `export default async (_ctx, client) => ${script}` },
			});
			expect(response.status).toBe(200);
			return response.json();
		};

		// Profile A is signed in with site access, so connect verifies inline.
		const connected = await runSdk(`client.connections.connect(${JSON.stringify({ connector_key: connectorKey, device_worker_id: profileA.deviceId })})`);
		expect(connected.return_value, JSON.stringify(connected.error)).toMatchObject({ status: "active" });
		const connectionId = Number(connected.return_value.connection_id);
		const boundToA = { status: "active", device_worker_id: profileA.deviceId, account_id: "account-a" };
		const binding = async () => (await sql`
      SELECT c.status, c.device_worker_id, ap.auth_data->>'account_id' AS account_id
      FROM connections c JOIN auth_profiles ap ON ap.id = c.auth_profile_id WHERE c.id = ${connectionId}`)[0];
		expect(await binding()).toEqual(boundToA);
		const [feed] = await sql`INSERT INTO feeds (organization_id, connection_id, feed_key, status, config)
      VALUES (${org.id}, ${connectionId}, 'inbox', 'active', '{}'::jsonb) RETURNING id`;
		const verify = (key: string) => runSdk(`client.operations.execute(${JSON.stringify({
			connection_id: connectionId, operation_key: BROWSER_VERIFY_OPERATION, input: {}, idempotency_key: key,
		})})`);
		const read = async () => {
			const result = await runSdk(`client.feeds.readMany(${JSON.stringify({ reads: [{ feed_id: Number(feed.id), query: "inbox", limit: 5 }], timeout_ms: 30000 })})`);
			expect(result.success, JSON.stringify(result.error)).toBe(true);
			return result.return_value.results[0];
		};
		const lastRunId = async () => Number((await sql`SELECT COALESCE(max(id), 0) AS id FROM runs`)[0].id);
		/** The browser steps this connection's runs dispatched after `afterId`, and to which profile. */
		const stepsSince = (afterId: number) => sql<{ action_key: string; status: string; target_device_worker_id: string | null;
			error_code: string | null; action_output: Record<string, unknown> | null }[]>`
      SELECT step.action_key, step.status, step.target_device_worker_id::text,
        step.run_metadata->>'error_code' AS error_code, step.action_output
      FROM runs step JOIN runs parent ON parent.id = step.parent_run_id
      WHERE parent.organization_id = ${org.id} AND parent.connection_id = ${connectionId} AND step.id > ${afterId}
      ORDER BY step.id`;
		const onlyOn = async (afterId: number, profile: PairedProfile) => {
			const steps = await stepsSince(afterId);
			expect(steps.length).toBeGreaterThan(0);
			expect(steps.filter((step) => step.target_device_worker_id !== profile.deviceId)).toEqual([]);
		};

		// 5. A live read through the connection's read path, bound profile online.
		let mark = await lastRunId();
		expect(await read()).toMatchObject({ ok: true, rows: [{ id: "message-1", account: "account-a" }] });
		await onlyOn(mark, profileA);

		// 1. Close Profile A while Profile B stays online.
		await profileA.browser.close();
		// A closed profile stops polling; age its last poll past the liveness
		// window rather than waiting it out.
		await sql`UPDATE device_workers SET last_seen_at = now() - make_interval(secs => ${DEVICE_ONLINE_WINDOW_SECONDS + 60})
      WHERE id = ${profileA.deviceId}::uuid`;
		const closedAt = new Date();
		await until(async () => {
			const [row] = await sql`SELECT last_seen_at > ${closedAt} AS polled FROM device_workers WHERE id = ${profileB.deviceId}::uuid`;
			return row.polled ? true : undefined;
		}, "Profile B keeps polling after Profile A closes");
		mark = await lastRunId();
		const offline = await verify("verify-offline");
		expect(offline.success).toBe(false);
		// Fails closed and points the user at reopening the bound profile's device.
		expect(offline.error).toMatchObject({
			code: "UPSTREAM_UNAVAILABLE",
			retryable: true,
			fix: { action: "wake_device", who: "you", url: expect.stringMatching(new RegExp(`/connectors/device/${profileA.deviceId}$`)) },
		});
		const [offlineRun] = await sql`SELECT status, error_message, run_metadata->>'error_code' AS error_code FROM runs
      WHERE id = ${Number(offline.error.details.run_id)}`;
		expect(offlineRun).toMatchObject({ status: "failed", error_code: "UPSTREAM_UNAVAILABLE" });
		expect(parseDependencyUnavailableError(offlineRun.error_message)?.reason).toBe("browser_offline");
		const offlineRead = await read();
		expect(offlineRead, JSON.stringify(offlineRead)).toMatchObject({ ok: false, retryable: true });
		// Nothing ran anywhere, and nothing fell through to Profile B.
		expect(await stepsSince(mark)).toEqual([]);
		expect(await openSiteTabs(profileB)).toEqual([]);
		expect(await binding()).toEqual(boundToA);

		// 2. Reopen Profile A from its own user-data dir: same device, no re-pairing.
		const reopened = await launch("profile-a");
		await until(async () => {
			const [row] = await sql`SELECT last_seen_at > ${closedAt} AS polled FROM device_workers WHERE id = ${profileA.deviceId}::uuid`;
			return row.polled ? true : undefined;
		}, "reopened Profile A polls as the same device");
		const tokens = await sql`SELECT worker_id FROM personal_access_tokens WHERE user_id = ${user.id} AND scope = 'device_worker:run'`;
		expect(tokens.map((row) => row.worker_id).sort()).toEqual([profileA.workerId, profileB.workerId].sort());
		const devices = await sql`SELECT id::text FROM device_workers WHERE user_id = ${user.id}`;
		expect(devices.map((row) => row.id).sort()).toEqual([profileA.deviceId, profileB.deviceId].sort());
		mark = await lastRunId();
		const back = await verify("verify-reopened");
		expect(back.return_value, JSON.stringify(back.error)).toMatchObject({
			status: "completed", output: { browser_ready: true, account_verified: true },
		});
		expect(await read()).toMatchObject({ ok: true, rows: [{ id: "message-1", account: "account-a" }] });
		await onlyOn(mark, profileA);
		expect(await binding()).toEqual(boundToA);

		// 4. Revoke the site in Profile A while its site tab is open.
		expect((await openSiteTabs(reopened)).length).toBeGreaterThan(0);
		await siteAccess(reopened, "revoke");
		expect(await hasSiteAccess(reopened)).toBe(false);
		mark = await lastRunId();
		const refused = await verify("verify-revoked");
		// Refused before anything ran on the page, naming the grant it needs.
		expect(refused.success).toBe(false);
		expect(refused.error).toMatchObject({ code: "PRECONDITION_FAILED", retryable: false, details: { status: "failed" } });
		expect(await stepsSince(mark)).toEqual([{
			action_key: "navigate", status: "failed", target_device_worker_id: profileA.deviceId, error_code: "PRECONDITION_FAILED",
			action_output: { device_grant: { kind: "site_access", subject: site } },
		}]);
		expect(await binding()).toEqual(boundToA);
		expect(await openSiteTabs(profileB)).toEqual([]);

		// 3. The extension offers the grant for 10 minutes after a refused run.
		const requestKey = `owletto.site_access_request:${site}`;
		const offered = async () => {
			const panel = await reopened.browser.newPage();
			await panel.goto(`chrome-extension://${reopened.extensionId}/sidepanel.html`);
			// renderHealth stamps the status line once it has read stored health.
			await panel.locator("#status-label[data-clickable]").waitFor({ state: "attached" });
			const panelAllow = (await panel.locator("#health-action").isVisible())
				&& (await panel.locator("#health-action").getAttribute("data-action")) === "allow-site";
			await panel.close();
			const page = await reopened.browser.newPage();
			await page.goto(`chrome-extension://${reopened.extensionId}/site-access.html?origin=${encodeURIComponent(site)}`);
			await until(async () => (await page.locator("#allow-site").isVisible()) || (await page.locator("#ask-each").isVisible()) || undefined,
				"site access page rendered");
			const state = { panelAllow, allowSite: await page.locator("#allow-site").isVisible(), setup: await page.locator("#ask-each").isVisible() };
			await page.close();
			return state;
		};
		expect(await offered()).toEqual({ panelAllow: true, allowSite: true, setup: false });
		// Age every record the refusal left by 11 minutes instead of waiting. The
		// poll loop rewrites health read-modify-write and can put a fresh copy
		// back, so age again until the panel renders the aged state.
		const age = () => reopened.control.evaluate(async (requestKey) => {
			const stored = await chrome.storage.local.get([requestKey, "owletto.health"]);
			const aged = Date.now() - 11 * 60_000;
			const health = stored["owletto.health"];
			await chrome.storage.local.set({
				[requestKey]: { ...stored[requestKey], at: Math.min(stored[requestKey].at, aged) },
				"owletto.health": {
					...health,
					siteAccessNeeded: { ...health.siteAccessNeeded, at: Math.min(health.siteAccessNeeded.at, aged) },
					lastRunError: health.lastRunError && { ...health.lastRunError, at: Math.min(health.lastRunError.at, aged) },
				},
			});
		}, requestKey);
		const expired = await until(async () => {
			await age();
			const state = await offered();
			return state.panelAllow ? undefined : state;
		}, "the request window ends");
		// After the window the old request is no longer offered: no Allow in the
		// panel, and the page falls back to first-run setup.
		expect(expired).toEqual({ panelAllow: false, allowSite: false, setup: true });
		// A late grant from Chrome's own site settings still works: it clears the
		// stale request, and a fresh verify succeeds on the original binding.
		await siteAccess(reopened, "grant");
		mark = await lastRunId();
		const late = await verify("verify-late-grant");
		expect(late.return_value, JSON.stringify(late.error)).toMatchObject({
			status: "completed", output: { browser_ready: true, account_verified: true },
		});
		await onlyOn(mark, profileA);
		expect(await binding()).toEqual(boundToA);
		const leftover = await reopened.control.evaluate(
			async (requestKey) => {
				const stored = await chrome.storage.local.get([requestKey, "owletto.health"]);
				return { request: stored[requestKey] ?? null, siteAccessNeeded: stored["owletto.health"]?.siteAccessNeeded ?? null };
			},
			requestKey,
		);
		expect(leftover).toEqual({ request: null, siteAccessNeeded: null });
		expect(await openSiteTabs(profileB)).toEqual([]);
		expect(transportErrors).toEqual([]);
	} finally {
		await gateway.close();
	}
}, 300000);
