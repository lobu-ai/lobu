/**
 * Loader handoff through a real HTML parser and browser (round-2 F6): a
 * parameter value containing an HTML comment opener plus an opening script
 * token must not break the handoff embedding. The host sends exactly one
 * opening tool-input, never replayed; the guest must mount with the exact
 * string and query with it. JSON.parse-only assertions
 * cannot catch HTML tokenization failures, so this drives real Chromium.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright-vanilla";
import {
	compileView,
	renderViewsLoaderShell,
	renderViewShell,
	viewRuntimeScript,
} from "../../../views/views";

const SOURCE = `import { defineView, useParams, useScope, useQuery, tool } from "@lobu/views";
export const view = defineView({
	key: "probe",
	attach: [{ record: "deal" }],
	params: { q: { type: "string", default: "DEFAULT" } },
});
export default function Probe() {
	const [params] = useParams();
	const scope = useScope();
	const res = useQuery(tool("manage_entity", { action: "list", entity_type: scope.type, search: String(params.q) }));
	void res;
	return <div data-testid="probe-state">{params.q}|{String(scope.entity ?? "")}</div>;
}
`;

describe("loader handoff in a real browser", () => {
	let browser: Browser;
	let shell: string;
	let loaderHtml: string;

	beforeAll(async () => {
		browser = await chromium.launch({ headless: true });
		const compiled = await compileView({ entrypoint: "index.tsx", files: { "index.tsx": SOURCE } });
		shell = renderViewShell({
			key: "probe",
			name: "probe",
			description: "",
			source_code: SOURCE,
			compiled_code: compiled,
			content_hash: "probehash00000000",
			attach: [],
			params: {},
			actions: {},
			resources: [],
			last_writer: "probe",
			updated_at: new Date().toISOString(),
		}, "https://app.example/acme/", await viewRuntimeScript());
		loaderHtml = renderViewsLoaderShell();
	}, 120000);

	afterAll(async () => {
		await browser?.close();
	});

	it("shows choices in a short frame and fits the picker as results change", async () => {
		const page = await browser.newPage();
		try {
			await page.setContent('<iframe width="620" height="280"></iframe>');
			await page.evaluate((html) => {
				const frame = document.querySelector("iframe")!;
				window.addEventListener("message", ({ source, data }) => {
					if (source !== frame.contentWindow) return;
					const send = (msg: object) =>
						frame.contentWindow!.postMessage({ jsonrpc: "2.0", ...msg }, "*");
					if (data.method === "ui/initialize") send({ id: data.id, result: {} });
					if (data.method === "ui/notifications/initialized") {
						const picker = {
							workspaces: [{ slug: "sample", name: "Sample" }],
							organization: "sample",
							views: Array.from({ length: 11 }, (_, i) => ({
								key: "view-" + i, name: "Report " + i, description: "Weekly totals",
							})),
						};
						send({ method: "ui/notifications/tool-result", params: { structuredContent: { picker } } });
					}
					if (data.method === "ui/notifications/size-changed") {
						frame.height = String(data.params.height);
					}
				});
				frame.srcdoc = html;
			}, loaderHtml);
			const frame = page.frameLocator("iframe");
			const buttons = frame.getByRole("button");
			await buttons.first().waitFor();
			// Even a host that caps the height must show a choice before scrolling.
			expect(await buttons.first().evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(280);
			const height = () => page.locator("iframe").evaluate(el => el.clientHeight);
			await expect.poll(height).toBeGreaterThan(280);
			const fullHeight = await height();
			await frame.getByRole("searchbox").fill("Report 10");
			await expect.poll(height).toBeLessThan(fullHeight);
			expect(await buttons.count()).toBe(1);
			expect(await buttons.first().evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(await height());
		} finally {
			await page.close();
		}
	});

	// ChatGPT and T3 Code forward only a tool call's name and arguments, and
	// ChatGPT refuses to read any resource but the one the tool declares.
	it.each([
		{ host: "a full MCP Apps host", argumentsOnly: false, workspace: { workspace: "acme" } },
		{ host: "a host that forwards only names and arguments", argumentsOnly: true, workspace: { workspace: "acme" } },
		{
			host: "a host that replays a view's own open_view call",
			argumentsOnly: true,
			workspace: { _meta: { "lobu/view-workspace": "acme" } },
		},
	])(
		"mounts the exact HTML-token param from a single opening input in $host",
		async ({ argumentsOnly, workspace }) => {
			const page = await browser.newPage();
			try {
				await page.setContent("<html><body></body></html>");
				const result = await page.evaluate(
					async ({ loaderHtml, shell, argumentsOnly, workspace }) => {
						const out = {
							inputs: 0,
							echoQ: null as unknown,
							mounted: null as unknown,
							pin: null as unknown,
							pageRequest: null as unknown,
						};
						const opening = {
							key: "probe",
							...workspace,
							scope: { type: "deal", entity: 123 },
							params: { q: "<!--<script>" },
						};
						const f = document.createElement("iframe");
            // allow-same-origin so the harness can read the mounted DOM;
            // the guest never touches the parent, so the run matches
            // strict sandboxing exactly.
						f.setAttribute("sandbox", "allow-scripts allow-same-origin");
						f.style.width = "800px";
						f.style.height = "600px";
						f.srcdoc = loaderHtml;
						document.body.appendChild(f);
						const send = (msg: unknown) =>
							(f.contentWindow as Window).postMessage(msg, "*");
						let initializes = 0;
						window.addEventListener("message", async (e: MessageEvent) => {
							if (e.source !== f.contentWindow) return;
							const d = e.data as Record<string, unknown>;
							if (!d || d.jsonrpc !== "2.0") return;
							if (d.id !== undefined && d.method) {
								if (d.method === "ui/initialize") {
									initializes++;
									send({
										jsonrpc: "2.0",
										id: d.id,
										result: {
											protocolVersion: "2026-01-26",
											hostInfo: { name: "h", version: "1" },
											hostCapabilities: {},
											hostContext: { theme: "light" },
										},
									});
									// TRUE one-shot: only the loader's first initialize gets input.
									if (initializes === 1) {
										out.inputs++;
										send({
											jsonrpc: "2.0",
											method: "ui/notifications/tool-input",
											params: { arguments: opening },
										});
									}
									return;
								}
								if (d.method === "tools/call") {
									const p = d.params as Record<string, unknown>;
									const a = p.arguments as Record<string, unknown>;
									if (p.name === "open_view") {
										out.pageRequest = a;
										send({
											jsonrpc: "2.0",
											id: d.id,
											result: { content: [], _meta: { "lobu/view-page": shell } },
										});
										return;
									}
									if (p.name === "manage_entity" && a.action === "list") {
										out.echoQ = a.search;
										out.pin = argumentsOnly ? a._meta : p._meta;
									}
									send({
										jsonrpc: "2.0",
										id: d.id,
										result: { structuredContent: { created: true }, content: [] },
									});
									return;
								}
								if (d.method === "resources/read") {
									if (argumentsOnly) {
										send({
											jsonrpc: "2.0",
											id: d.id,
											error: { code: -32603, message: "outside its widget scope" },
										});
										return;
									}
									send({
										jsonrpc: "2.0",
										id: d.id,
										result: {
											contents: [{ uri: "ui://lobu/views/probe", mimeType: "text/html", text: shell }],
										},
									});
									return;
								}
								send({ jsonrpc: "2.0", id: d.id, result: {} });
							}
						});
						const waitFor = async (
							fn: () => unknown,
							timeout = 20000
						): Promise<unknown> => {
							const t0 = Date.now();
							for (;;) {
								try {
									const v = fn();
									if (v) return v;
								} catch {
									// not yet
								}
								if (Date.now() - t0 > timeout) return null;
								await new Promise((r) => setTimeout(r, 250));
							}
						};
						const doc = () => f.contentDocument;
						// A view renders its defaults until the host input arrives; its
						// query waits for that input, so read the text after the query.
						await waitFor(() => (out.echoQ !== null ? "q" : null));
						out.mounted =
							doc()?.querySelector('[data-testid="probe-state"]')?.textContent ?? null;
						return out;
					},
					{ loaderHtml, shell, argumentsOnly, workspace }
				);
				expect(result.inputs).toBe(1);
				expect(result.mounted).toBe("<!--<script>|123");
				expect(result.echoQ).toBe("<!--<script>");
				// An account connection has no workspace of its own, so a call without
				// this pin is refused.
				expect(result.pin).toEqual({ "lobu/view-workspace": "acme" });
				expect(result.pageRequest).toEqual(
					argumentsOnly
						? {
								key: "probe",
								workspace: "acme",
								scope: { type: "deal", entity: 123 },
								params: { q: "<!--<script>" },
								_meta: { "lobu/view-page": true },
							}
						: null
				);
			} finally {
				await page.close();
			}
		},
		120000
	);

	/**
	 * A strict host (T3 Code) relays every message through a script it injects
	 * ahead of the loader, and stops the app once that script's document
	 * listeners are gone: document.open() clears them, so a view swapped in that
	 * way is treated as having navigated away. The external script and stylesheet
	 * stand in for the native assets, which must load before the bundle runs.
	 */
	it("keeps the host's document guard alive and loads assets in order", async () => {
		const guard = `<script>(function () {
			var host = window.parent, channel = new MessageChannel(), port = channel.port1, confirmed = false;
			document.addEventListener("host-document-check", function () { confirmed = true; }, true);
			document.currentScript.remove();
			port.onmessage = function (event) {
				confirmed = false;
				document.dispatchEvent(new Event("host-document-check"));
				if (!confirmed) { port.postMessage("closed"); port.close(); return; }
				var relayed = new MessageEvent("message", { data: event.data });
				Object.defineProperty(relayed, "source", { value: host });
				window.dispatchEvent(relayed);
			};
			host.postMessage("guard-ready", "*", [channel.port2]);
		})();</script>`;
		const guardedLoader = loaderHtml.replace("<!doctype html>", () => `<!doctype html>${guard}`);
		const css = "data:text/css,%23root{outline-width:7px;outline-style:solid}";
		const external = "data:text/javascript,window.assetOrder=['external']";
		const probe =
			"window.assetOrder.push(getComputedStyle(document.getElementById('root')).outlineWidth)";
		const shellWithAssets = shell
			.replace("</head>", () => `<link rel="stylesheet" href="${css}"></head>`)
			.replace(
				'<div id="root"></div>',
				() => `<div id="root"></div><script src="${external}"></script><script>${probe}</script>`
			);
		const page = await browser.newPage();
		try {
			await page.setContent("<html><body></body></html>");
			const result = await page.evaluate(
				({ guardedLoader, shellWithAssets }) =>
					new Promise<{ outcome: string; text?: string | null; order?: unknown; queries: number }>(
						(resolve) => {
							const f = document.createElement("iframe");
							f.setAttribute("sandbox", "allow-scripts allow-same-origin");
							let port: MessagePort | undefined;
							let queries = 0;
							const send = (msg: Record<string, unknown>) =>
								port?.postMessage({ jsonrpc: "2.0", ...msg });
							const finish = (outcome: string) =>
								resolve({
									outcome,
									queries,
									text: f.contentDocument?.querySelector('[data-testid="probe-state"]')?.textContent,
									order: (f.contentWindow as unknown as { assetOrder?: unknown }).assetOrder,
								});
							setTimeout(() => finish("timeout"), 15000);
							window.addEventListener("message", (e: MessageEvent) => {
								if (e.source !== f.contentWindow) return;
								if (e.data === "guard-ready") {
									port = e.ports[0];
									port.onmessage = () => finish("stopped by host");
									return;
								}
								const d = e.data as { id?: number; method?: string };
								if (d.method === "ui/initialize") {
									send({ id: d.id, result: { hostContext: { theme: "light" } } });
								} else if (d.method === "ui/notifications/initialized") {
									send({
										method: "ui/notifications/tool-input",
										params: { arguments: { key: "probe", params: { q: "guarded" } } },
									});
								} else if (d.method === "resources/read") {
									send({ id: d.id, result: { contents: [{ text: shellWithAssets }] } });
								} else if (d.method === "tools/call") {
									queries++;
									send({ id: d.id, result: { structuredContent: {}, content: [] } });
									// The guard answers this reply first, so a stopped app reports before this.
									setTimeout(() => finish("running"), 250);
								}
							});
							f.srcdoc = guardedLoader;
							document.body.appendChild(f);
						}
					),
				{ guardedLoader, shellWithAssets }
			);
			expect(result.outcome).toBe("running");
			expect(result.queries).toBe(1);
			expect(result.text).toBe("guarded|");
			expect(result.order).toEqual(["external", "7px"]);
		} finally {
			await page.close();
		}
	}, 60000);
});
