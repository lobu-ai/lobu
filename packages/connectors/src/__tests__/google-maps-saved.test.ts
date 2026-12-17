import { describe, expect, mock, test } from "bun:test";
import type { ChromeActionDispatcher, EventEnvelope, SyncContext } from "@lobu/connector-sdk";
import { connectorSdkMock } from "./connector-sdk.mock";
import {
	assertCompleteList,
	listNeedsRemainder,
	listRowFromText,
	mapsSavedPage,
	parseMapsList,
	withListPageSize,
} from "../google-maps-saved";

mock.module("@lobu/connector-sdk", connectorSdkMock);
const { default: GoogleMapsConnector } = await import("../google_maps");

const LIST_ID = "examplelistid";
const OTHER_ID = "otherlistid1";
const CID = "1000000000001";
const ACCOUNT = "person@example.com";
const PIN = { version: 1, account: ACCOUNT };
const GETLIST = "https://www.google.com/maps/preview/entitylist/getlist?pb=!1m2!4i500!8i3&token=synthetic-session";

function place(options: {
	name?: string;
	note?: string;
	address?: string;
	lat?: number | null;
	lng?: number | null;
	cid?: string | null;
	kg?: string | null;
	listedId?: string | null;
	created?: number;
	updated?: number;
} = {}): unknown[] {
	const row: unknown[] = [];
	const info: unknown[] = [];
	info[4] = options.address === undefined ? "1 Example Road" : options.address;
	if (options.lat !== null || options.lng !== null) {
		info[5] = [null, null, options.lat === undefined ? 41.01 : options.lat, options.lng === undefined ? 28.97 : options.lng];
	}
	if (options.cid !== null) info[6] = [options.cid === undefined ? CID : options.cid, "-2"];
	if (options.kg !== null) info[7] = options.kg === undefined ? "/g/exampleplace" : options.kg;
	row[1] = info;
	row[2] = options.name === undefined ? "Example Cafe" : options.name;
	row[3] = options.note ?? "";
	if (options.listedId) row[12] = [null, null, options.listedId];
	row[9] = [options.created ?? 1700000000, 0];
	row[10] = [options.updated ?? 1700000100, 500000000];
	return row;
}

function listBody(options: {
	places: unknown[];
	declared?: number | null;
	name?: string;
	listId?: string;
	url?: string | null;
} ): string {
	const listId = options.listId ?? LIST_ID;
	const head: unknown[] = [];
	head[0] = [listId];
	if (options.url !== null) {
		head[2] = [null, null, options.url === undefined ? `https://www.google.com/maps/placelists/list/${listId}` : options.url];
	}
	head[4] = options.name ?? "Example list";
	head[8] = options.places;
	if (typeof options.declared === "number") head[12] = options.declared;
	return `)]}'\n${JSON.stringify([head])}`;
}

function button(innerText: string, label = "") {
	return {
		innerText,
		getAttribute: (name: string) => (name === "aria-label" ? label || null : null),
		scrollIntoView() {},
		click() {},
	};
}

const savedButtons = [
	button("Saved", "Saved"),
	button("New list", "New list"),
	button("★\nExample list\nPrivate·1 places"),
];

function accountValue(expression: string, account: string | null): unknown {
	if (account === null) return null;
	const label = `Google Account: Example Person (${account})`;
	return new Function("document", `return ${expression}`)({
		querySelectorAll: () => [{ getAttribute: () => label }],
	});
}

function runPage(expression: string, buttons = savedButtons): unknown {
	const previous = (globalThis as { document?: unknown }).document;
	Object.assign(globalThis, { document: { querySelectorAll: () => buttons } });
	try {
		return (0, eval)(expression);
	} finally {
		Object.assign(globalThis, { document: previous });
	}
}

function harness(options: {
	buttons?: ReturnType<typeof button>[];
	tree?: Array<{ name: string; ref_id: number }>;
	bodies?: string[];
	response?: () => string | undefined;
	remainder?: (url: string) => string;
	tabId?: number | null;
	account?: string | null;
	accountAt?: (read: number) => string | null;
}) {
	const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
	const bodies = [...(options.bodies ?? [])];
	let accountReads = 0;
	const dispatcher: ChromeActionDispatcher = {
		dispatch: async (action, input) => {
			calls.push({ action, input: input as Record<string, unknown> });
			if (action === "navigate") return options.tabId === null ? {} : { tab_id: options.tabId ?? 7 };
			if (action === "network_intercept_start") return { session_id: "synthetic-session" };
			if (action === "network_intercept_drain") {
				const body = options.response?.() ?? bodies.shift();
				return body
					? { responses: [{ url: GETLIST, status: 200, body, truncated: false }] }
					: { responses: [] };
			}
			if (action === "evaluate") {
				const expression = String(input.expression ?? "");
				if (expression.startsWith("fetch(")) {
					const argument = expression.slice("fetch(".length, expression.lastIndexOf(", { credentials"));
					const url = JSON.parse(argument) as string;
					return { value: options.remainder?.(url) ?? "" };
				}
				if (expression.includes("setTimeout")) return { value: null };
				if (expression.includes("accountId")) {
					accountReads += 1;
					const account = options.accountAt?.(accountReads) ?? (options.account === undefined ? ACCOUNT : options.account);
					return { value: accountValue(expression, account) };
				}
				return { value: runPage(expression, options.buttons ?? savedButtons) };
			}
			if (action === "get_accessibility_tree") {
				return {
					document_epoch: 4,
					tree: options.tree ?? [
						{ name: "Saved", ref_id: 1 },
						{ name: "Example list Private·1 places", ref_id: 2 },
					],
				};
			}
			return {};
		},
	};
	return { dispatcher, calls };
}

function context(
	dispatcher: ChromeActionDispatcher,
	checkpoint: unknown = null,
): { ctx: SyncContext; commits: Array<{ events: EventEnvelope[]; checkpoint: unknown }> } {
	const commits: Array<{ events: EventEnvelope[]; checkpoint: unknown }> = [];
	const ctx = {
		browser: dispatcher,
		feedKey: "saved_places",
		config: {},
		checkpoint,
		credentials: null,
		entityIds: [],
		commit: async (events: EventEnvelope[], checkpoint: unknown) => {
			commits.push({ events, checkpoint });
		},
	} as SyncContext;
	return { ctx, commits };
}

async function syncWith(options: Parameters<typeof harness>[0]) {
	const { dispatcher, calls } = harness(options);
	const { ctx, commits } = context(dispatcher);
	const sync = new GoogleMapsConnector().definition.feeds?.saved_places.sync;
	if (!sync) throw new Error("saved_places sync is missing");
	const result = await sync(ctx);
	return { result, commits, calls };
}

describe("Maps saved list parsing", () => {
	test("reads one place on one list from the page payload", () => {
		const list = parseMapsList(listBody({ places: [place({ note: "Window seat" })], declared: 1 }), "Private");
		expect(list).toMatchObject({
			listId: LIST_ID,
			name: "Example list",
			declared: 1,
			rows: 1,
			listUrl: `https://www.google.com/maps/placelists/list/${LIST_ID}`,
		});
		expect(list.places[0]).toMatchObject({
			originId: `${LIST_ID}:${CID}`,
			name: "Example Cafe",
			note: "Window seat",
			address: "1 Example Road",
			lat: 41.01,
			lng: 28.97,
			sourceUrl: `https://www.google.com/maps?cid=${CID}`,
			occurredAt: new Date(1700000100500),
		});
		expect(list.places[0]?.metadata).toEqual({
			list_id: LIST_ID,
			list_name: "Example list",
			visibility: "Private",
			address: "1 Example Road",
			lat: 41.01,
			lng: 28.97,
			note: "Window seat",
			cid: CID,
			place_key: "/g/exampleplace",
		});
	});

	test("strips the response prefix and omits an empty note", () => {
		const list = parseMapsList(listBody({ places: [place()], declared: 1 }), "Shared");
		expect(list.places[0]?.metadata.note).toBeUndefined();
		expect(list.places[0]?.metadata.visibility).toBe("Shared");
	});

	test("uses rounded coordinates when the place has no feature id", () => {
		const listedId = "200000000000000000001";
		const list = parseMapsList(
			listBody({ places: [place({ cid: null, kg: null, listedId })], declared: 1 }),
			"Private",
		);
		expect(list.places[0]?.originId).toBe(`${LIST_ID}:@41.01000,28.97000`);
		expect(list.places[0]?.sourceUrl).toBe("https://www.google.com/maps/search/?api=1&query=41.01%2C28.97");
		expect(list.places[0]?.originId).not.toContain(listedId);
	});

	test("keeps the later save when the same place is repeated", () => {
		const list = parseMapsList(
			listBody({
				places: [place({ name: "Old name", updated: 1_700_000_100 }), place({ name: "New name", updated: 1_700_000_200 })],
				declared: 2,
			}),
			"Private",
		);
		expect(list.rows).toBe(2);
		expect(list.places).toHaveLength(1);
		expect(list.places[0]).toMatchObject({ originId: `${LIST_ID}:${CID}`, name: "New name" });
		expect(listNeedsRemainder(list)).toBe(false);
	});

	test.each([
		["feature id", CID],
		["knowledge-graph id", null],
	] as const)("keeps a %s when coordinates change or a sibling pin appears", (_label, cid) => {
		const feature = `${LIST_ID}:${cid ?? "/g/exampleplace"}`;
		const north = place({ cid, name: "North", lat: 41.01, lng: 28.97, updated: 1_700_000_100 });
		const south = place({ cid, name: "South", lat: 41.02, lng: 29.01, updated: 1_700_000_200 });
		const moved = place({ cid, name: "North", lat: 41.0101, lng: 28.97, updated: 1_700_000_100 });
		const missing = place({ cid, name: "North", lat: null, lng: null, updated: 1_700_000_100 });
		const list = parseMapsList(listBody({ places: [north, south], declared: 2 }), "Private");
		expect(list.rows).toBe(2);
		expect(list.places).toHaveLength(1);
		expect(list.places[0]).toMatchObject({ originId: feature, name: "South" });
		expect(listNeedsRemainder(list)).toBe(false);
		for (const row of [north, south, moved, missing]) {
			const alone = parseMapsList(listBody({ places: [row], declared: 1 }), "Private");
			expect(alone.places[0]?.originId).toBe(feature);
		}
	});

	test("uses the knowledge-graph id when the feature id is absent", () => {
		const list = parseMapsList(
			listBody({ places: [place({ cid: null, lat: null, lng: null })], declared: 1 }),
			"Private",
		);
		expect(list.places[0]?.originId).toBe(`${LIST_ID}:/g/exampleplace`);
		expect(list.places[0]?.sourceUrl).toBe("https://www.google.com/maps/search/?api=1&query=Example%20Cafe");
		expect(list.places[0]?.metadata.cid).toBeUndefined();
		expect(list.places[0]?.metadata.lat).toBeUndefined();
	});

	test("keeps the same place on two lists as two items", () => {
		const first = parseMapsList(listBody({ places: [place()], declared: 1 }), "Private");
		const second = parseMapsList(listBody({ places: [place()], declared: 1, listId: OTHER_ID, name: "Other list" }), "Shared");
		expect(first.places[0]?.originId).not.toBe(second.places[0]?.originId);
	});

	test("keeps a saved pin that Maps returned without a name", () => {
		const namedByFeature = parseMapsList(
			listBody({ places: [place({ name: "", note: "Window seat" })], declared: 1 }),
			"Private",
		);
		expect(namedByFeature.places[0]).toMatchObject({
			originId: `${LIST_ID}:${CID}`,
			name: "Saved place",
			note: "Window seat",
			sourceUrl: `https://www.google.com/maps?cid=${CID}`,
		});
		const namedByCoordinate = parseMapsList(
			listBody({ places: [place({ name: "  ", cid: null, kg: null, note: "" })], declared: 1 }),
			"Private",
		);
		expect(namedByCoordinate.places[0]).toMatchObject({
			originId: `${LIST_ID}:@41.01000,28.97000`,
			name: "Saved place",
		});
	});

	test("rejects a place row that cannot be identified", () => {
		expect(() => parseMapsList(listBody({ places: [place({ cid: null, kg: null, lat: null, lng: null })], declared: 1 }), "Private")).toThrow(/without an id/);
		expect(() => parseMapsList(listBody({ places: [place({ name: "", cid: null, kg: null, lat: null, lng: null })], declared: 1 }), "Private")).toThrow(/without an id/);
		const repeated = parseMapsList(
			listBody({
				places: [place({ name: "First", lat: null, lng: null }), place({ name: "Second", lat: 41.2, lng: 29.1 })],
				declared: 2,
			}),
			"Private",
		);
		expect(repeated.rows).toBe(2);
		expect(repeated.places).toHaveLength(1);
		expect(repeated.places[0]).toMatchObject({ originId: `${LIST_ID}:${CID}`, name: "Second" });
	});

	test("drops a list link that does not belong to the list", () => {
		const list = parseMapsList(
			listBody({ places: [place()], declared: 1, url: "https://www.google.com/maps/placelists/list/different1" }),
			"Private",
		);
		expect(list.listUrl).toBeNull();
	});

	test("changes only the saved-list page size", () => {
		const next = withListPageSize(GETLIST, 845);
		const parsed = new URL(next);
		expect(parsed.origin).toBe("https://www.google.com");
		expect(parsed.pathname).toBe("/maps/preview/entitylist/getlist");
		expect(parsed.searchParams.get("pb")).toContain("!4i845!");
		expect(parsed.searchParams.get("pb")).not.toContain("!4i500!");
		expect(parsed.searchParams.get("token")).toBe("synthetic-session");
		for (const url of [
			"https://evil.example/maps/preview/entitylist/getlist?pb=!4i500!",
			"http://www.google.com/maps/preview/entitylist/getlist?pb=!4i500!",
			"https://user:pass@www.google.com/maps/preview/entitylist/getlist?pb=!4i500!",
			"https://www.google.com/maps/preview/other?pb=!4i500!",
			"https://www.google.com/maps/preview/entitylist/getlist?pb=!4i500!4i20!",
			"https://www.google.com/maps/preview/entitylist/getlist",
		]) {
			expect(() => withListPageSize(url, 20)).toThrow();
		}
		expect(() => withListPageSize(GETLIST, 0)).toThrow(/page size/);
		expect(() => withListPageSize(GETLIST, 3001)).toThrow(/page size/);
	});

	test("reads list rows from the drawer text", () => {
		expect(listRowFromText("★\nExample list\nPrivate·2 places")).toEqual({ name: "Example list", visibility: "Private", count: 2 });
		expect(listRowFromText("Example list Private·2 places")).toEqual({ name: "Example list", visibility: "Private", count: 2 });
		expect(listRowFromText("Starred places\nPrivate")).toBeNull();
		expect(listRowFromText("Example list Private")).toBeNull();
		expect(listRowFromText("E&L Wedding\nShared·3 places")).toEqual({ name: "E&L Wedding", visibility: "Shared", count: 3 });
		expect(listRowFromText("★\nSaved\nPrivate·1 place")).toEqual({ name: "Saved", visibility: "Private", count: 1 });
		expect(listRowFromText("★ Saved\nPrivate·1 place")).toEqual({ name: "★ Saved", visibility: "Private", count: 1 });
		for (const name of ["🍜 Food", "!Food", "★ Saved", "🍜"]) {
			for (const value of [`★\n${name}\nPrivate·1 place`, `${name} Private·1 place`]) {
				expect(listRowFromText(value)).toEqual({ name, visibility: "Private", count: 1 });
			}
		}
		expect(listRowFromText("Private·2 places")).toBeNull();
		expect(listRowFromText("")).toBeNull();
	});

	test("treats a full 500-place page with no declared length as incomplete", () => {
		const complete = parseMapsList(listBody({ places: [place()], declared: 1 }), "Private");
		expect(listNeedsRemainder(complete)).toBe(false);
		const short = parseMapsList(listBody({ places: [place()], declared: 2 }), "Private");
		expect(listNeedsRemainder(short)).toBe(true);
		expect(() => assertCompleteList(short)).toThrow('Maps list "Example list" returned 1 of 2 places');
		const uncapped = { ...complete, declared: null, rows: 500 };
		expect(listNeedsRemainder(uncapped)).toBe(true);
		expect(listNeedsRemainder({ ...complete, declared: null })).toBe(false);
	});
});

describe("Maps saved page reader", () => {
	test("runs in the page without connector helpers", () => {
		const expression = `(${mapsSavedPage.toString()})("lists", {})`;
		const lists = runPage(expression) as { texts: string[] };
		expect(lists.texts).toContain("★\nExample list\nPrivate·1 places");
		const status = runPage(`(${mapsSavedPage.toString()})("status", {})`) as { hasSaved: boolean; hasListPanel: boolean; signedOut: boolean };
		expect(status).toMatchObject({ hasSaved: true, hasListPanel: true, signedOut: false });
		const prefixed = runPage(`(${mapsSavedPage.toString()})("status", {})`, [
			button("Saved", "\uE866 Saved"),
			button("Saved places\nPrivate·1 places", "Saved places"),
		]) as { hasSaved: boolean };
		expect(prefixed.hasSaved).toBe(true);
		const listOnly = runPage(`(${mapsSavedPage.toString()})("status", {})`, [
			button("Saved places\nPrivate·1 places", "Saved places"),
		]) as { hasSaved: boolean };
		expect(listOnly.hasSaved).toBe(false);
		const reveal = runPage(`(${mapsSavedPage.toString()})("reveal", ${JSON.stringify({ text: "★\nExample list\nPrivate·1 places" })})`);
		expect(reveal).toEqual({ found: true });
		let top = 0;
		const scroller = {
			scrollHeight: 800,
			clientHeight: 200,
			parentElement: null,
			get scrollTop() {
				return top;
			},
			set scrollTop(value: number) {
				top = value;
			},
			getBoundingClientRect: () => ({ left: 80, top: 100, width: 300, height: 200 }),
		};
		const row = {
			innerText: "Example list\nPrivate·1 places",
			getAttribute: () => null,
			scrollIntoView() {},
			parentElement: scroller,
			getBoundingClientRect: () => ({ left: 80, top: 500 - top, width: 300, height: 48 }),
		};
		const brought = runPage(`(${mapsSavedPage.toString()})("reveal", ${JSON.stringify({ text: row.innerText, occurrence: 1 })})`, [button(row.innerText), row]) as {
			found: boolean;
			inView: boolean;
		};
		expect(brought).toEqual({ found: true, inView: true, scrolled: true });
		expect(top).toBeGreaterThan(0);
		expect(() => runPage(`(${mapsSavedPage.toString()})("missing", {})`)).toThrow(/Unknown Maps page command/);
		expect(runPage(`(${mapsSavedPage.toString()})("scrollLists", {})`)).toEqual({ scrolled: false, moved: false });
	});
});

describe("Google Maps saved places sync", () => {
	test.each([["★", "♥"], ["★", "★"]])("reads distinct identically named lists with icons %s and %s", async (firstIcon, secondIcon) => {
		let response: string | undefined;
		const listButtons = [firstIcon, secondIcon].map((icon, index) => ({
			...button(`${icon}\nFood\nPrivate·1 place`),
			click() {
				response = listBody({ places: [place()], declared: 1, name: "Food", listId: index === 0 ? LIST_ID : OTHER_ID });
			},
		}));
		const { result, commits } = await syncWith({
			buttons: [button("Saved", "Saved"), button("New list", "New list"), ...listButtons],
			response: () => {
				const body = response;
				response = undefined;
				return body;
			},
		});
		expect(result).toEqual({ status: "complete", metadata: { items_found: 2, lists: 2 } });
		expect(commits.map((commit) => commit.events[0]?.metadata?.list_id)).toEqual([LIST_ID, OTHER_ID]);
	});

	test.each(["★\n🍜 Food\nPrivate·1 place", "🍜 Food Private·1 place"])("preserves a list name in %s", async (drawerText) => {
		const { result, commits } = await syncWith({
			buttons: [button("Saved", "Saved"), button("New list", "New list"), button(drawerText)],
			bodies: [listBody({ places: [place()], declared: 1, name: "🍜 Food" })],
		});
		expect(result).toEqual({ status: "complete", metadata: { items_found: 1, lists: 1 } });
		expect(commits[0]?.events[0]?.metadata?.list_name).toBe("🍜 Food");
	});

	test("stores the payload list name when the drawer label differs", async () => {
		const { result, commits } = await syncWith({
			buttons: [button("Saved", "Saved"), button("New list", "New list"), button("Shortlabel\nPrivate·1 place")],
			bodies: [listBody({ places: [place()], declared: 1, name: "Longer list name" })],
		});
		expect(result).toEqual({ status: "complete", metadata: { items_found: 1, lists: 1 } });
		expect(commits[0]?.events[0]?.metadata?.list_name).toBe("Longer list name");
	});

	test("does not commit a list whose size is not the one that was opened", async () => {
		const { dispatcher, calls } = harness({
			buttons: [button("Saved", "Saved"), button("New list", "New list"), button("Example list\nPrivate·1 place")],
			bodies: [listBody({
				places: [place(), place({ name: "Second Cafe", cid: "1000000000002", kg: "/g/secondplace" })],
				declared: 2,
				name: "Example list",
			})],
		});
		const { ctx, commits } = context(dispatcher);
		const sync = new GoogleMapsConnector().definition.feeds?.saved_places.sync;
		await expect(sync?.(ctx)).rejects.toThrow(/list of 2 places while reading a list of 1/);
		expect(commits).toEqual([]);
		expect(calls.at(-1)?.action).toBe("close_tab");
	});

	test("reads a list when the first open returns nothing", async () => {
		let drains = 0;
		const { result, commits } = await syncWith({
			response: () => {
				drains += 1;
				return drains < 5 ? undefined : listBody({ places: [place()], declared: 1 });
			},
		});
		expect(result).toEqual({ status: "complete", metadata: { items_found: 1, lists: 1 } });
		expect(commits[0]?.events[0]?.origin_id).toBe(`${LIST_ID}:${CID}`);
	});

	test("commits one place and closes the scratch tab", async () => {
		const { result, commits, calls } = await syncWith({
			bodies: [listBody({ places: [place({ note: "Window seat" })], declared: 1 })],
		});
		expect(result).toEqual({ status: "complete", metadata: { items_found: 1, lists: 1 } });
		expect(commits).toHaveLength(1);
		expect(commits[0]?.checkpoint).toEqual(PIN);
		expect(commits[0]?.events[0]).toMatchObject({
			origin_id: `${LIST_ID}:${CID}`,
			origin_type: "saved_place",
			title: "Example Cafe",
			payload_text: `Example Cafe\nExample list\nhttps://www.google.com/maps?cid=${CID}`,
			source_url: `https://www.google.com/maps?cid=${CID}`,
			occurred_at: new Date(1700000100500),
		});
		expect(commits[0]?.events[0]?.metadata).toEqual({
			list_id: LIST_ID,
			list_name: "Example list",
			list_url: `https://www.google.com/maps/placelists/list/${LIST_ID}`,
		});
		expect(JSON.stringify(commits[0]?.events)).not.toContain("Window seat");
		expect(JSON.stringify(commits[0]?.events)).not.toContain("Example Road");
		expect(JSON.stringify(commits)).not.toContain("synthetic-session");
		const actions = calls.map((call) => call.action);
		const start = actions.indexOf("network_intercept_start");
		const open = calls.findIndex((call) => call.action === "evaluate" && String(call.input.expression).includes('("open"'));
		expect(start).toBeGreaterThanOrEqual(0);
		expect(open).toBeGreaterThan(start);
		expect(actions.indexOf("network_intercept_stop")).toBeGreaterThan(open);
		expect(actions.at(-1)).toBe("close_tab");
		expect(calls.find((call) => call.action === "focus_tab")?.input).toMatchObject({ draw_attention: false, tab_id: 7 });
		expect(calls.every((call) => JSON.stringify(call.input.allowed_origins) === JSON.stringify(["https://www.google.com"]))).toBe(true);
	});

	test("refetches a short page at the list's own count before committing", async () => {
		const full = listBody({
			places: [place(), place({ name: "Second Cafe", cid: "1000000000002", kg: "/g/secondplace" })],
			declared: 2,
		});
		const { commits, calls } = await syncWith({
			buttons: [button("Saved", "Saved"), button("New list", "New list"), button("Example list\nPrivate·2 places")],
			bodies: [listBody({ places: [place()], declared: 2 })],
			remainder: () => full,
		});
		expect(commits[0]?.events.map((event) => event.origin_id)).toEqual([
			`${LIST_ID}:${CID}`,
			`${LIST_ID}:1000000000002`,
		]);
		const refetch = calls.find((call) => call.action === "evaluate" && String(call.input.expression).startsWith("fetch("));
		const url = JSON.parse(String(refetch?.input.expression).slice("fetch(".length, String(refetch?.input.expression).lastIndexOf(", { credentials"))) as string;
		expect(new URL(url).searchParams.get("pb")).toContain("!4i2!");
		expect(url).toContain("synthetic-session");
		expect(JSON.stringify(commits)).not.toContain("synthetic-session");
	});

	test("does not commit a list that is still short after the refetch", async () => {
		const { dispatcher, calls } = harness({
			buttons: [button("Saved", "Saved"), button("Lists", "Lists"), button("Example list\nPrivate·2 places")],
			bodies: [listBody({ places: [place()], declared: 2 })],
			remainder: () => listBody({ places: [place()], declared: 2 }),
		});
		const { ctx, commits } = context(dispatcher);
		const sync = new GoogleMapsConnector().definition.feeds?.saved_places.sync;
		await expect(sync?.(ctx)).rejects.toThrow('Maps list "Example list" returned 1 of 2 places');
		expect(commits).toEqual([]);
		expect(calls.at(-1)?.action).toBe("close_tab");
		expect(calls.some((call) => call.action === "network_intercept_stop")).toBe(true);
	});

	test("does not commit when a capped page has no declared length", async () => {
		const places = Array.from({ length: 500 }, (_, index) => place({
			name: `Place ${index}`,
			cid: String(1000000000000 + index),
			kg: `/g/place${index}`,
		}));
		const { dispatcher } = harness({
			bodies: [listBody({ places })],
		});
		const { ctx, commits } = context(dispatcher);
		const sync = new GoogleMapsConnector().definition.feeds?.saved_places.sync;
		await expect(sync?.(ctx)).rejects.toThrow(/its full length/);
		expect(commits).toEqual([]);
	});

	test("returns an empty baseline when the account has no lists", async () => {
		const { result, commits, calls } = await syncWith({
			buttons: [button("Saved", "Saved"), button("New list", "New list")],
			bodies: [],
		});
		expect(result).toEqual({ status: "complete", metadata: { items_found: 0, lists: 0 } });
		expect(commits).toEqual([{ events: [], checkpoint: PIN }]);
		expect(calls.some((call) => call.action === "network_intercept_start")).toBe(false);
		expect(calls.at(-1)?.action).toBe("close_tab");
	});

	test("stops when Maps is signed out or has no Saved control", async () => {
		const signedOut = harness({ buttons: [button("Sign in", "Sign in")] });
		const missing = harness({
			buttons: [button("Restaurants", "Restaurants")],
			tree: [{ name: "Restaurants", ref_id: 1 }],
		});
		const sync = new GoogleMapsConnector().definition.feeds?.saved_places.sync;
		await expect(sync?.(context(signedOut.dispatcher).ctx)).rejects.toThrow(/signed out/);
		await expect(sync?.(context(missing.dispatcher).ctx)).rejects.toThrow(/page_unrecognized: Google Maps has no Saved control/);
		expect(signedOut.calls.at(-1)?.action).toBe("close_tab");
		expect(missing.calls.at(-1)?.action).toBe("close_tab");
		expect(signedOut.calls.some((call) => call.action === "click_ref")).toBe(false);
	});

	test("clicks the Saved rail when the list drawer is closed, and not a Saved places row", async () => {
		let opened = false;
		const buttons = [button("Saved", "Saved"), button("Saved places\nPrivate·1 places")];
		const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
		const dispatcher: ChromeActionDispatcher = {
			dispatch: async (action, input) => {
				calls.push({ action, input: input as Record<string, unknown> });
				if (action === "navigate") return { tab_id: 7 };
				if (action === "network_intercept_start") return { session_id: "synthetic-session" };
				if (action === "network_intercept_drain") {
					return {
						responses: [{
							url: GETLIST,
							status: 200,
							body: listBody({ places: [place()], declared: 1, name: "Saved places" }),
							truncated: false,
						}],
					};
				}
				if (action === "evaluate") {
					const expression = String(input.expression ?? "");
					if (expression.includes("setTimeout")) return { value: null };
					if (expression.includes("accountId")) return { value: accountValue(expression, ACCOUNT) };
					const pageButtons = opened ? [...buttons, button("New list", "New list")] : buttons;
					return { value: runPage(expression, pageButtons) };
				}
				if (action === "get_accessibility_tree") {
					return {
						document_epoch: 4,
						tree: [
							{ name: "Saved", ref_id: 8, bbox: { x: -400, y: 200, w: 72, h: 64 } },
							{ name: "Saved places", ref_id: 9 },
							{ name: "\uE866 Saved", ref_id: 3, bbox: { x: 0, y: 168, w: 72, h: 64 } },
							{ name: "Saved places Private·1 places", ref_id: 2 },
						],
					};
				}
				if (action === "click_ref") opened = (input.ref as { ref_id?: number }).ref_id === 3;
				return {};
			},
		};
		const { ctx, commits } = context(dispatcher);
		const sync = new GoogleMapsConnector().definition.feeds?.saved_places.sync;
		const result = await sync?.(ctx);
		expect(result).toMatchObject({ status: "complete", metadata: { items_found: 1, lists: 1 } });
		const clicks = calls.filter((call) => call.action === "click_ref").map((call) => (call.input.ref as { ref_id: number }).ref_id);
		expect(clicks).toEqual([3]);
		expect(commits[0]?.events[0]?.origin_id).toBe(`${LIST_ID}:${CID}`);
	});

	test("reads every list and refuses a second copy of one list id", async () => {
		const buttons = [
			button("Saved", "Saved"),
			button("Lists", "Lists"),
			button("Example list\nPrivate·1 places"),
			button("Other list\nShared·1 place"),
		];
		const { result, commits } = await syncWith({
			buttons,
			tree: [
				{ name: "Saved", ref_id: 1 },
				{ name: "Example list Private·1 places", ref_id: 2 },
				{ name: "Other list Shared·1 place", ref_id: 3 },
			],
			bodies: [
				listBody({ places: [place()], declared: 1 }),
				listBody({ places: [place({ name: "Other Cafe" })], declared: 1, listId: OTHER_ID, name: "Other list" }),
			],
		});
		expect(result).toEqual({ status: "complete", metadata: { items_found: 2, lists: 2 } });
		expect(commits.map((commit) => commit.checkpoint)).toEqual([PIN, PIN]);
		const again = harness({
			buttons,
			tree: [
				{ name: "Saved", ref_id: 1 },
				{ name: "Example list Private·1 places", ref_id: 2 },
				{ name: "Other list Shared·1 place", ref_id: 3 },
			],
			bodies: [
				listBody({ places: [place()], declared: 1 }),
				listBody({ places: [place()], declared: 1, name: "Other list" }),
			],
		});
		const sync = new GoogleMapsConnector().definition.feeds?.saved_places.sync;
		const second = context(again.dispatcher);
		await expect(sync?.(second.ctx)).rejects.toThrow(/twice/);
		expect(second.commits).toHaveLength(1);
		expect(again.calls.at(-1)?.action).toBe("close_tab");
	});

	test("scrolls until the saved-list index stops growing", async () => {
		let top = 0;
		let showOther = false;
		const scroller = {
			scrollHeight: 400,
			clientHeight: 80,
			parentElement: null,
			get scrollTop() {
				return top;
			},
			set scrollTop(value: number) {
				top = value;
				showOther = true;
			},
		};
		const example = button("Example list\nPrivate·1 places");
		const other = button("Other list\nShared·1 place");
		example.parentElement = scroller;
		other.parentElement = scroller;
		const base = [button("Saved", "Saved"), button("New list", "New list"), example];
		const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
		const bodies = [
			listBody({ places: [place()], declared: 1 }),
			listBody({ places: [place({ name: "Other Cafe" })], declared: 1, listId: OTHER_ID, name: "Other list" }),
		];
		const dispatcher: ChromeActionDispatcher = {
			dispatch: async (action, input) => {
				calls.push({ action, input: input as Record<string, unknown> });
				if (action === "navigate") return { tab_id: 7 };
				if (action === "network_intercept_start") return { session_id: "synthetic-session" };
				if (action === "network_intercept_drain") {
					const body = bodies.shift();
					return body ? { responses: [{ url: GETLIST, status: 200, body, truncated: false }] } : { responses: [] };
				}
				if (action === "evaluate") {
					const expression = String(input.expression ?? "");
					if (expression.includes("setTimeout")) return { value: null };
					if (expression.includes("accountId")) return { value: accountValue(expression, ACCOUNT) };
					return { value: runPage(expression, showOther ? [...base, other] : base) };
				}
				if (action === "get_accessibility_tree") {
					return {
						document_epoch: 4,
						tree: [
							{ name: "Saved", ref_id: 1 },
							{ name: "New list", ref_id: 4 },
							{ name: "Example list Private·1 places", ref_id: 2 },
							{ name: "Other list Shared·1 place", ref_id: 3 },
						],
					};
				}
				return {};
			},
		};
		const { result, commits } = await (async () => {
			const { ctx, commits: recorded } = context(dispatcher);
			const sync = new GoogleMapsConnector().definition.feeds?.saved_places.sync;
			const value = await sync?.(ctx);
			return { result: value, commits: recorded };
		})();
		expect(result).toEqual({ status: "complete", metadata: { items_found: 2, lists: 2 } });
		expect(commits.map((commit) => commit.events[0]?.origin_id)).toEqual([
			`${LIST_ID}:${CID}`,
			`${OTHER_ID}:${CID}`,
		]);
		expect(top).toBe(400);
	});

	test("pins the signed-in account and refuses a different one before committing", async () => {
		const sync = new GoogleMapsConnector().definition.feeds?.saved_places.sync;
		const mismatch = harness({ bodies: [listBody({ places: [place()], declared: 1 })] });
		const mismatched = context(mismatch.dispatcher, { version: 1, account: "other@example.com" });
		await expect(sync?.(mismatched.ctx)).rejects.toThrow(/does not match its saved checkpoint/);
		expect(mismatched.commits).toEqual([]);
		expect(mismatch.calls.some((call) => call.action === "network_intercept_start")).toBe(false);

		const broken = harness({ bodies: [listBody({ places: [place()], declared: 1 })] });
		const unreadable = context(broken.dispatcher, { list_ids: [LIST_ID] });
		await expect(sync?.(unreadable.ctx)).rejects.toThrow(/unreadable/);
		expect(unreadable.commits).toEqual([]);

		const recollect = harness({ bodies: [listBody({ places: [place()], declared: 1 })] });
		const cleared = context(recollect.dispatcher, { source_ack: { records: [] } });
		await sync?.(cleared.ctx);
		expect(cleared.commits[0]?.checkpoint).toEqual(PIN);

		const changed = harness({
			bodies: [listBody({ places: [place()], declared: 1 })],
			accountAt: (read) => (read === 1 ? ACCOUNT : "other@example.com"),
		});
		const drifting = context(changed.dispatcher);
		await expect(sync?.(drifting.ctx)).rejects.toThrow(/changed during capture/);
		expect(drifting.commits).toEqual([]);

		const missing = harness({ account: null, bodies: [listBody({ places: [place()], declared: 1 })] });
		const unsigned = context(missing.dispatcher);
		await expect(sync?.(unsigned.ctx)).rejects.toThrow(/signed-in account/);
		expect(unsigned.commits).toEqual([]);
	});

	test("account probe returns only the signed-in email", () => {
		const expression = new GoogleMapsConnector().definition.browser?.accountProbe?.expression ?? "";
		const run = (label: string | null) => new Function("document", `return ${expression}`)({
			querySelectorAll: () => [{ getAttribute: () => label }],
		});
		expect(run("Google Account: Example Person (person@example.com)")).toEqual({ accountId: "person@example.com" });
		expect(run("Google Account: Example Person")).toBeNull();
		expect(run(null)).toBeNull();
	});
});
