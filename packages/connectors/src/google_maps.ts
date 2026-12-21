import {
	ConnectorRuntime,
	requireBrowser,
	type ChromeActionDispatcher,
	type EventEnvelope,
	type RuntimeConnectorDefinition,
	type SyncContext,
	type SyncResult,
} from "@lobu/connector-sdk";
import {
	assertCompleteList,
	listNeedsRemainder,
	isSavedControlName,
	listRowFromText,
	mapsSavedPage,
	parseMapsList,
	withListPageSize,
	type MapsListRow,
	type MapsSavedList,
} from "./google-maps-saved.js";

const ORIGIN = "https://www.google.com";
const ORIGINS = [ORIGIN];
const MAPS_URL = `${ORIGIN}/maps/`;
const accountProbe = `(() => {
  const label = [...document.querySelectorAll("[aria-label]")]
    .map(element => element.getAttribute("aria-label") || "")
    .find(value => value.startsWith("Google Account:"));
  const email = label && label.match(/\\(([^()\\s]+@[^()\\s]+)\\)/);
  return email ? { accountId: email[1] } : null;
})()`;

type MapsCheckpoint = { version: 1; account: string };

function isEmail(value: unknown): value is string {
	return typeof value === "string" && /^[^@\s]+@[^@\s]+$/.test(value);
}

/** The account pin, ignoring a platform-owned source acknowledgement. */
function savedAccount(checkpoint: unknown): string | null {
	if (checkpoint == null) return null;
	if (typeof checkpoint !== "object" || Array.isArray(checkpoint)) {
		throw new Error("Google Maps saved-places checkpoint is unreadable");
	}
	const row = checkpoint as Record<string, unknown>;
	const keys = Object.keys(row).filter((key) => key !== "source_ack");
	if (keys.length === 0) return null;
	const extra = keys.filter((key) => key !== "version" && key !== "account");
	if (row.version !== 1 || !isEmail(row.account) || extra.length > 0) {
		throw new Error("Google Maps saved-places checkpoint is unreadable");
	}
	return row.account;
}

type PageValue = Record<string, unknown>;
type OpenList = MapsListRow & { text: string; occurrence: number };

function pageExpression(command: string, args: Record<string, unknown> = {}): string {
	return `(${mapsSavedPage.toString()})(${JSON.stringify(command)}, ${JSON.stringify(args)})`;
}

async function page(
	browser: ChromeActionDispatcher,
	tabId: number,
	command: string,
	args: Record<string, unknown> = {},
): Promise<PageValue> {
	const output = await browser.dispatch("evaluate", {
		tab_id: tabId,
		expression: pageExpression(command, args),
		allowed_origins: ORIGINS,
	});
	if (!output.value || typeof output.value !== "object") throw new Error("Maps page returned no data");
	return output.value as PageValue;
}

function labelsOf(status: PageValue): string {
	const labels = Array.isArray(status.labels) ? status.labels.filter((label) => typeof label === "string") : [];
	return labels.slice(0, 8).join(", ") || "none";
}

async function accessibility(browser: ChromeActionDispatcher, tabId: number): Promise<PageValue> {
	const tree = await browser.dispatch("get_accessibility_tree", {
		tab_id: tabId,
		filter: "interactive",
		allowed_origins: ORIGINS,
	});
	return tree as PageValue;
}

type ControlRef = { ref_id: number; document_epoch: number };
type ControlBox = { x: number; y: number; w: number; h: number };

function controlBox(node: unknown): ControlBox | null {
	if (!node || typeof node !== "object") return null;
	const box = (node as { bbox?: unknown }).bbox;
	if (!box || typeof box !== "object") return null;
	const row = box as { x?: unknown; y?: unknown; w?: unknown; h?: unknown };
	if (typeof row.x !== "number" || typeof row.y !== "number" || typeof row.w !== "number" || typeof row.h !== "number") return null;
	return { x: row.x, y: row.y, w: row.w, h: row.h };
}

/** The point click_ref presses. A box that only overlaps the viewport can still have its centre outside it. */
function centerClickable(box: ControlBox, view: { w: number; h: number } | null): boolean {
	if (box.w <= 0 || box.h <= 0) return false;
	const x = box.x + box.w / 2;
	const y = box.y + box.h / 2;
	if (x < 0 || y < 0) return false;
	if (view && view.w > 0 && x >= view.w) return false;
	if (view && view.h > 0 && y >= view.h) return false;
	return true;
}

function viewportOf(status: PageValue): { w: number; h: number } | null {
	const view = status.viewport;
	if (!view || typeof view !== "object") return null;
	const row = view as { w?: unknown; h?: unknown };
	if (typeof row.w !== "number" || typeof row.h !== "number") return null;
	return { w: row.w, h: row.h };
}

function chooseControl(tree: PageValue, view: { w: number; h: number } | null, accept: (name: string) => boolean): ControlRef | null {
	if (typeof tree.document_epoch !== "number") return null;
	const nodes = Array.isArray(tree.tree) ? tree.tree : [];
	const matches = nodes.filter((node) => {
		if (!node || typeof node !== "object") return false;
		const row = node as { name?: unknown; ref_id?: unknown };
		return typeof row.name === "string" && accept(row.name) && typeof row.ref_id === "number";
	}) as Array<{ ref_id: number }>;
	const visible = matches.filter((node) => {
		const box = controlBox(node);
		return box !== null && centerClickable(box, view);
	});
	const chosen = visible[0] ?? (matches.length === 1 && controlBox(matches[0]) === null ? matches[0] : undefined);
	if (!chosen) return null;
	return { ref_id: chosen.ref_id, document_epoch: tree.document_epoch };
}

function treeHasSaved(tree: PageValue): boolean {
	const nodes = Array.isArray(tree.tree) ? tree.tree : [];
	return nodes.some((node) => {
		if (!node || typeof node !== "object") return false;
		const name = (node as { name?: unknown }).name;
		return typeof name === "string" && isSavedControlName(name);
	});
}

function listPanelOpen(status: PageValue, tree: PageValue): boolean {
	if (status.hasListPanel === true) return true;
	const nodes = Array.isArray(tree.tree) ? tree.tree : [];
	return nodes.some((node) => {
		const name = node && typeof node === "object" ? (node as { name?: string }).name : "";
		return name === "New list" || name === "Lists";
	});
}

async function waitForSaved(browser: ChromeActionDispatcher, tabId: number): Promise<void> {
	let last: PageValue = {};
	let sawSaved = false;
	for (let attempt = 0; attempt < 8; attempt++) {
		last = await page(browser, tabId, "status");
		if (last.signedOut === true) throw new Error("Google Maps is signed out in the paired browser");
		const tree = await accessibility(browser, tabId);
		if (treeHasSaved(tree)) sawSaved = true;
		if (listPanelOpen(last, tree)) return;
		const saved = chooseControl(tree, viewportOf(last), isSavedControlName);
		if (saved) {
			try {
				await browser.dispatch("click_ref", {
					tab_id: tabId,
					ref: { ref_id: saved.ref_id, document_epoch: saved.document_epoch },
					allowed_origins: ORIGINS,
				});
			} catch (error) {
				// The centre can leave the viewport between the snapshot and the press. The next pass looks again.
				if (attempt === 7) throw error;
			}
		}
		await browser.dispatch("evaluate", {
			tab_id: tabId,
			await_promise: true,
			expression: "new Promise(resolve => setTimeout(resolve, 700))",
			allowed_origins: ORIGINS,
		});
	}
	if (!sawSaved) {
		throw new Error(`page_unrecognized: Google Maps has no Saved control. Visible controls: ${labelsOf(last)}`);
	}
	throw new Error("Google Maps did not open the Saved lists");
}

async function clickList(browser: ChromeActionDispatcher, tabId: number, row: OpenList): Promise<void> {
	// The saved drawer stays shifted off the left edge, so the row's centre is outside the viewport
	// and click_ref refuses it. The row's own click still asks Maps for the list.
	const opened = await page(browser, tabId, "open", { text: row.text, occurrence: row.occurrence });
	if (opened.found !== true) throw new Error(`Google Maps did not show the list "${row.name}"`);
}

async function captureList(
	browser: ChromeActionDispatcher,
	tabId: number,
	open: () => Promise<void>,
): Promise<{ url: string; body: string }> {
	const start = await browser.dispatch("network_intercept_start", {
		tab_id: tabId,
		patterns: [`${ORIGIN}/maps/preview/entitylist/getlist**`],
		max_body_bytes: 8_000_000,
		max_buffer_responses: 4,
		allowed_origins: ORIGINS,
	});
	if (typeof start.session_id !== "string") throw new Error("Maps list capture did not start");
	try {
		await open();
		let found: { url: string; body: string } | null = null;
		for (let attempt = 0; attempt < 4 && !found; attempt++) {
			await browser.dispatch("evaluate", {
				tab_id: tabId,
				await_promise: true,
				expression: "new Promise(resolve => setTimeout(resolve, 800))",
				allowed_origins: ORIGINS,
			});
			const drained = await browser.dispatch("network_intercept_drain", {
				session_id: start.session_id,
				allowed_origins: ORIGINS,
			});
			const responses = Array.isArray(drained.responses) ? drained.responses : [];
			for (const response of responses) {
				if (!response || typeof response !== "object") continue;
				const row = response as { url?: unknown; body?: unknown; status?: unknown; truncated?: unknown };
				if (row.status !== 200 || row.truncated === true || typeof row.body !== "string" || typeof row.url !== "string") {
					continue;
				}
				if (!row.url.includes("/maps/preview/entitylist/getlist")) continue;
				found = { url: row.url, body: row.body };
			}
		}
		if (!found) throw new Error("Google Maps did not return the saved list");
		return found;
	} finally {
		await browser.dispatch("network_intercept_stop", {
			session_id: start.session_id,
			allowed_origins: ORIGINS,
		});
	}
}

async function readRemainder(browser: ChromeActionDispatcher, tabId: number, url: string, size: number): Promise<string> {
	const next = withListPageSize(url, size);
	const output = await browser.dispatch("evaluate", {
		tab_id: tabId,
		await_promise: true,
		expression: `fetch(${JSON.stringify(next)}, { credentials: "include" }).then(response => response.text())`,
		allowed_origins: ORIGINS,
	});
	if (typeof output.value !== "string" || !output.value.includes("[")) {
		throw new Error("Google Maps did not return the rest of the saved list");
	}
	return output.value;
}

function eventsFrom(list: MapsSavedList): EventEnvelope[] {
	return list.places.map((place) => ({
		origin_id: place.originId,
		origin_type: "saved_place",
		title: place.name,
		// The alert reads this text. Address, note, and coordinates change
		// without a new save, and a changed payload stores a new version.
		payload_text: [place.name, list.name, place.sourceUrl].join("\n"),
		source_url: place.sourceUrl,
		occurred_at: place.occurredAt,
		metadata: {
			list_id: list.listId,
			list_name: list.name,
			...(list.listUrl ? { list_url: list.listUrl } : {}),
		},
	}));
}

async function signedInAccount(browser: ChromeActionDispatcher, tabId: number): Promise<string> {
	const output = await browser.dispatch("evaluate", {
		tab_id: tabId,
		expression: accountProbe,
		allowed_origins: ORIGINS,
	});
	const value = output.value;
	const account = value && typeof value === "object" ? (value as { accountId?: unknown }).accountId : null;
	if (!isEmail(account)) throw new Error("Google Maps did not show the signed-in account");
	return account;
}

function accountPin(saved: string | null, account: string): MapsCheckpoint {
	if (saved != null && saved !== account) {
		throw new Error("Google Maps account does not match its saved checkpoint");
	}
	return { version: 1, account };
}

function absorbLists(listed: PageValue, seen: Map<string, OpenList>): void {
	const texts = Array.isArray(listed.texts) ? listed.texts : [];
	const occurrences = new Map<string, number>();
	for (const value of texts) {
		if (typeof value !== "string") continue;
		const parsed = listRowFromText(value);
		if (!parsed) continue;
		const occurrence = occurrences.get(value) ?? 0;
		occurrences.set(value, occurrence + 1);
		const key = JSON.stringify([value, occurrence]);
		if (!seen.has(key)) seen.set(key, { ...parsed, text: value, occurrence });
	}
}

async function readListIndex(browser: ChromeActionDispatcher, tabId: number): Promise<OpenList[]> {
	const seen = new Map<string, OpenList>();
	for (let pass = 0; pass < 8; pass++) {
		absorbLists(await page(browser, tabId, "lists"), seen);
		const found = seen.size;
		const scroll = await page(browser, tabId, "scrollLists");
		if (scroll.moved === true) {
			await browser.dispatch("evaluate", {
				tab_id: tabId,
				await_promise: true,
				expression: "new Promise(resolve => setTimeout(resolve, 400))",
				allowed_origins: ORIGINS,
			});
		}
		absorbLists(await page(browser, tabId, "lists"), seen);
		if (scroll.moved !== true) {
			if (seen.size !== found) throw new Error("Google Maps saved lists did not show their full index");
			return [...seen.values()];
		}
		if (seen.size === found) return [...seen.values()];
	}
	throw new Error("Google Maps saved lists did not show their full index");
}

function openedList(body: string, row: OpenList): MapsSavedList {
	const list = parseMapsList(body, row.visibility);
	// The drawer label can be a shorter line than the list's own name. The size is what
	// the clicked row promised; the payload's name and id are what gets stored.
	if (row.count != null && list.declared != null && list.declared !== row.count) {
		throw new Error(`Google Maps opened a list of ${list.declared} places while reading a list of ${row.count}`);
	}
	return list;
}

async function syncSavedPlaces(ctx: SyncContext): Promise<SyncResult> {
	const browser = requireBrowser(ctx);
	const nav = await browser.dispatch("navigate", {
		url: MAPS_URL,
		new_tab: true,
		retain_on_interruption: true,
		allowed_origins: ORIGINS,
	});
	if (typeof nav.tab_id !== "number") throw new Error("Maps tab was not created");
	const tabId = nav.tab_id;
	try {
		await browser.dispatch("focus_tab", {
			tab_id: tabId,
			draw_attention: false,
			allowed_origins: ORIGINS,
		});
		await waitForSaved(browser, tabId);
		const saved = savedAccount(ctx.checkpoint);
		const pin = accountPin(saved, await signedInAccount(browser, tabId));
		const lists = await readListIndex(browser, tabId);
		let items = 0;
		const seen = new Set<string>();
		if (lists.length === 0) {
			if ((await signedInAccount(browser, tabId)) !== pin.account) {
				throw new Error("Google Maps account changed during capture");
			}
			await ctx.commit([], pin);
		}
		for (const [index, row] of lists.entries()) {
			let first: { url: string; body: string };
			try {
				first = await captureList(browser, tabId, () => clickList(browser, tabId, row));
			} catch (error) {
				// The list row can be clicked while the drawer is still settling, and Maps then
				// sends nothing. Go back to the index and read that list once more.
				if (!(error instanceof Error) || error.message !== "Google Maps did not return the saved list") throw error;
				await waitForSaved(browser, tabId);
				first = await captureList(browser, tabId, () => clickList(browser, tabId, row));
			}
			let list = openedList(first.body, row);
			if (listNeedsRemainder(list)) {
				if (list.declared == null) assertCompleteList(list);
				list = openedList(await readRemainder(browser, tabId, first.url, list.declared ?? list.rows), row);
				assertCompleteList(list);
			}
			if (seen.has(list.listId)) throw new Error(`Google Maps returned the list "${list.name}" twice`);
			seen.add(list.listId);
			if ((await signedInAccount(browser, tabId)) !== pin.account) {
				throw new Error("Google Maps account changed during capture");
			}
			const events = eventsFrom(list);
			await ctx.commit(events, pin);
			items += events.length;
			if (index < lists.length - 1) await waitForSaved(browser, tabId);
		}
		return { status: "complete", metadata: { items_found: items, lists: lists.length } };
	} finally {
		await browser.dispatch("close_tab", { tab_id: tabId, allowed_origins: ORIGINS });
	}
}

export default class GoogleMapsConnector extends ConnectorRuntime {
	readonly definition: RuntimeConnectorDefinition = {
		key: "google.maps",
		name: "Google Maps",
		version: "1.0.0",
		faviconDomain: "google.com",
		description:
			"Read places you saved on Google Maps through the signed-in paired browser. A new save shows up on the next sync.",
		browser: {
			origins: ORIGINS,
			authMethods: ["browser"],
			accountProbe: { url: MAPS_URL, expression: accountProbe },
		},
		authSchema: { methods: [{ type: "browser", mode: "live" }] },
		feeds: {
			saved_places: {
				key: "saved_places",
				name: "Saved places",
				description:
					"Each saved place by its name, list, and Maps link. The first successful sync is the baseline. Later syncs add a place saved since then, and a place whose save time moves can notify on saved_place.updated.",
				sync: syncSavedPlaces,
				eventKinds: {
					saved_place: {
						description: "A place on one Google Maps saved list",
						updatedEvent: true,
						metadataSchema: {
							type: "object",
							properties: {
								list_id: { type: "string" },
								list_name: { type: "string" },
								list_url: { type: "string" },
							},
						},
					},
				},
			},
		},
	};
}
