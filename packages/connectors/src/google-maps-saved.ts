/**
 * Pure reader for the Google Maps saved-list payload the signed-in page
 * already requests. The Maps UI asks for 500 places. A longer list is the
 * same request with that page size set to the list's own count.
 */

export interface MapsListRow {
	name: string;
	visibility: "Private" | "Shared";
	count: number | null;
}

export interface MapsSavedPlace {
	originId: string;
	name: string;
	note: string;
	address: string;
	lat: number | null;
	lng: number | null;
	sourceUrl: string;
	occurredAt: Date;
	metadata: Record<string, unknown>;
}

export interface MapsSavedList {
	listId: string;
	name: string;
	listUrl: string | null;
	declared: number | null;
	/** Place rows read, before a repeated id collapses. Completeness uses this, not the event count. */
	rows: number;
	places: MapsSavedPlace[];
}

interface PageBox {
	left: number;
	top: number;
	width: number;
	height: number;
}

interface PageScroller {
	scrollHeight: number;
	clientHeight: number;
	scrollTop: number;
	parentElement?: PageScroller | null;
	getBoundingClientRect?: () => PageBox;
}

interface PageButton {
	innerText: string;
	getAttribute(name: string): string | null;
	scrollIntoView(options: { block: string } & Record<string, string>): void;
	getBoundingClientRect?: () => PageBox;
	click?: () => void;
	parentElement?: PageScroller | null;
}

const LIST_ID = /^[A-Za-z0-9_-]{8,80}$/;
const CID = /^\d{6,25}$/;
const LIST_URL = /^https:\/\/www\.google\.com\/maps\/placelists\/list\/[A-Za-z0-9_-]{8,80}$/;
const GETLIST_PATH = "/maps/preview/entitylist/getlist";
const UI_PAGE_CAP = 500;
const MAX_PLACES = 3000;

function asRecord(value: unknown): unknown[] | null {
	return Array.isArray(value) ? value : null;
}

function text(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function coordinate(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 180 ? value : null;
}

function stamp(value: unknown): number | null {
	const pair = asRecord(value);
	const seconds = pair?.[0];
	if (typeof seconds !== "number" || !Number.isFinite(seconds)) return null;
	if (seconds < 1_000_000_000 || seconds > 4_000_000_000) return null;
	const nanos = pair?.[1];
	const extra = typeof nanos === "number" && Number.isFinite(nanos) ? Math.trunc(nanos / 1e6) : 0;
	return seconds * 1000 + extra;
}

/**
 * The Saved rail. Maps puts a private-use icon in the accessible name, so it
 * is not always exactly "Saved". A list such as "Saved places" does not match.
 * mapsSavedPage repeats this check because that function is copied into the page.
 */
export function isSavedControlName(name: string): boolean {
	const label = name.replace(/\s+/g, " ").trim();
	return label.length > 0 && label.length <= 40 && /(?:^|\s)Saved$/.test(label);
}

export function listRowFromText(value: string): MapsListRow | null {
	const lines = value
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	const metaIndex = lines.findIndex((line) => /^(Private|Shared)·\d+ places?$/.test(line));
	if (metaIndex >= 0) {
		const meta = lines[metaIndex]?.match(/^(Private|Shared)·(\d+) places?$/);
		if (!meta) return null;
		// The drawer icon is on an earlier line. The name itself may start with
		// punctuation or emoji, including a name made entirely of symbols.
		const name = lines.slice(0, metaIndex).pop();
		if (!name || name.length > 200) return null;
		return {
			name,
			visibility: meta[1] as "Private" | "Shared",
			count: meta[2] == null ? null : Number(meta[2]),
		};
	}
	const flat = value.replace(/\s+/g, " ").trim();
	const meta = flat.match(/^(.*)\s+(Private|Shared)·(\d+) places?$/);
	if (!meta) return null;
	const name = (meta[1] ?? "").trim();
	if (!name || name.length > 200) return null;
	return {
		name,
		visibility: meta[2] as "Private" | "Shared",
		count: meta[3] == null ? null : Number(meta[3]),
	};
}

/**
 * Read the Saved drawer. Serialized into the page with Function#toString, so
 * every helper it needs lives inside this function.
 */
export function mapsSavedPage(command: string, args: { text?: string; occurrence?: number } = {}): unknown {
	const root = globalThis as {
		document?: { querySelectorAll(selector: string): ArrayLike<PageButton> };
		innerWidth?: number;
		innerHeight?: number;
	};
	const document = root.document;
	if (!document) throw new Error("Maps page has no document");
	const buttons = Array.from(document.querySelectorAll("button, [role=\"button\"]"));
	const labels = buttons
		.map((button) => (button.getAttribute("aria-label") || button.innerText || "").replace(/\s+/g, " ").trim())
		.filter(Boolean);
	if (command === "status") {
		const unique: string[] = [];
		const seenLabels = new Set<string>();
		for (const label of labels) {
			if (seenLabels.has(label)) continue;
			seenLabels.add(label);
			if (unique.length < 12) unique.push(label);
		}
		return {
			signedOut: labels.some((label) => /^sign in$/i.test(label)),
			hasSaved: labels.some((label) => label.length <= 40 && /(?:^|\s)Saved$/.test(label)),
			hasListPanel: labels.some((label) => label === "New list" || label === "Lists"),
			labels: unique,
			viewport: {
				w: typeof root.innerWidth === "number" ? root.innerWidth : 0,
				h: typeof root.innerHeight === "number" ? root.innerHeight : 0,
			},
		};
	}
	if (command === "lists") {
		// Equal labels can belong to different lists. Keep every occurrence so
		// the caller can open each corresponding button rather than the first.
		const texts = buttons.map((button) => button.innerText).filter(Boolean);
		return { texts };
	}
	if (command === "scrollLists") {
		let listButton: PageButton | null = null;
		for (const button of buttons) {
			if (/(?:^|\n)(?:Private|Shared)(?:·\d+ places?)?(?:\n|$)/.test(button.innerText || "")) {
				listButton = button;
				break;
			}
		}
		let node = listButton?.parentElement;
		while (node) {
			if (node.scrollHeight > node.clientHeight + 24) {
				const before = node.scrollTop;
				node.scrollTop = node.scrollHeight;
				return { scrolled: true, moved: node.scrollTop !== before };
			}
			node = node.parentElement;
		}
		return { scrolled: false, moved: false };
	}
	if (command === "open") {
		const text = args.text ?? "";
		const row = buttons.filter((button) => button.innerText === text)[args.occurrence ?? 0];
		if (!row || typeof row.click !== "function") return { found: false };
		row.click();
		return { found: true };
	}
	if (command === "reveal") {
		const text = args.text ?? "";
		const row = buttons.filter((button) => button.innerText === text)[args.occurrence ?? 0];
		if (!row) return { found: false };
		if (typeof row.getBoundingClientRect !== "function") {
			row.scrollIntoView({ block: "center", behavior: "instant" });
			return { found: true };
		}
		let scroller = row.parentElement;
		while (scroller) {
			if (scroller.scrollHeight > scroller.clientHeight + 24) break;
			scroller = scroller.parentElement;
		}
		let scrolled = false;
		if (scroller && typeof scroller.getBoundingClientRect === "function") {
			const rowBox = row.getBoundingClientRect();
			const host = scroller.getBoundingClientRect();
			const next = scroller.scrollTop + rowBox.top - host.top - Math.max(0, (host.height - rowBox.height) / 2);
			scrolled = next !== scroller.scrollTop;
			scroller.scrollTop = next;
		}
		const after = row.getBoundingClientRect();
		const centerX = after.left + after.width / 2;
		const centerY = after.top + after.height / 2;
		const width = typeof root.innerWidth === "number" ? root.innerWidth : 0;
		const height = typeof root.innerHeight === "number" ? root.innerHeight : 0;
		const inView =
			after.width > 0 &&
			after.height > 0 &&
			centerX >= 0 &&
			centerY >= 0 &&
			(width === 0 || centerX < width) &&
			(height === 0 || centerY < height);
		return { found: true, inView, scrolled };
	}
	throw new Error(`Unknown Maps page command: ${command}`);
}

export function withListPageSize(url: string, size: number): string {
	const parsed = new URL(url);
	if (
		parsed.username ||
		parsed.password ||
		parsed.origin !== "https://www.google.com" ||
		parsed.pathname !== GETLIST_PATH
	) {
		throw new Error("Maps list request is not a saved-list read");
	}
	if (!Number.isInteger(size) || size < 1 || size > MAX_PLACES) {
		throw new Error("Maps list page size is out of range");
	}
	const pb = parsed.searchParams.get("pb");
	if (!pb || pb.split("!4i").length !== 2) {
		throw new Error("Maps list request has no single page size");
	}
	const next = pb.replace(/!4i\d+!/, `!4i${size}!`);
	if (!next.includes(`!4i${size}!`)) throw new Error("Maps list request has no single page size");
	parsed.searchParams.set("pb", next);
	return parsed.toString();
}

function roundedCoord(lat: number | null, lng: number | null): string | null {
	if (lat == null || lng == null) return null;
	return `${lat.toFixed(5)},${lng.toFixed(5)}`;
}

function placeUrl(cid: string | null, lat: number | null, lng: number | null, name: string): string {
	if (cid) return `https://www.google.com/maps?cid=${cid}`;
	if (lat != null && lng != null && Math.abs(lat) <= 90) {
		return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${lat},${lng}`)}`;
	}
	return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(name)}`;
}

function laterPlace(current: MapsSavedPlace, next: MapsSavedPlace): MapsSavedPlace {
	return next.occurredAt.getTime() >= current.occurredAt.getTime() ? next : current;
}

function collapseRows(rows: MapsSavedPlace[]): MapsSavedPlace[] {
	const places = new Map<string, MapsSavedPlace>();
	for (const place of rows) {
		const previous = places.get(place.originId);
		places.set(place.originId, previous ? laterPlace(previous, place) : place);
	}
	return [...places.values()];
}

function parsePlace(row: unknown, listId: string, listName: string, visibility: string): MapsSavedPlace {
	const entry = asRecord(row);
	const info = asRecord(entry?.[1]);
	if (!entry || !info) throw new Error(`Maps list "${listName}" included a place without an id`);
	// A pin can be saved with a blank name. The note is not a stand-in: it
	// changes without a new save and stays out of the event.
	const name = text(entry[2]) || "Saved place";
	const note = text(entry[3]);
	const address = text(info[4]);
	const latlng = asRecord(info[5]);
	const lat = coordinate(latlng?.[2]);
	const lng = coordinate(latlng?.[3]);
	const keptLat = lat != null && Math.abs(lat) <= 90 ? lat : null;
	const feature = asRecord(info[6]);
	const cid = CID.test(text(feature?.[0])) ? text(feature?.[0]) : null;
	const kg = text(info[7]);
	const coord = roundedCoord(keptLat, lng);
	// Coordinates move when Maps corrects a pin, and the list entry's other
	// digits are not a place id. A feature id is the place: a coordinate
	// change, a missing coordinate, or another pin with the same id stays this
	// item, and the later save wins. Coordinates identify a pin only when it
	// has no feature id.
	const featureKey = cid ?? (kg.startsWith("/g/") ? kg : null);
	const placeKey = featureKey ?? (coord ? `@${coord}` : null);
	if (!placeKey) throw new Error(`Maps list "${listName}" included a place without an id`);
	const originId = `${listId}:${placeKey}`;
	const times = [stamp(entry[9]), stamp(entry[10])].filter((value): value is number => value != null);
	return {
		originId,
		name,
		note,
		address,
		lat: keptLat,
		lng: keptLat == null ? null : lng,
		sourceUrl: placeUrl(cid, keptLat, lng, name),
		occurredAt: new Date(times.length > 0 ? Math.max(...times) : 0),
		metadata: {
			list_id: listId,
			list_name: listName,
			visibility,
			...(address ? { address } : {}),
			...(keptLat != null && lng != null ? { lat: keptLat, lng } : {}),
			...(note ? { note } : {}),
			...(cid ? { cid } : {}),
			...(kg.startsWith("/g/") ? { place_key: kg } : {}),
		},
	};
}

export function parseMapsList(body: string, visibility: string): MapsSavedList {
	const jsonStart = body.indexOf("[");
	if (jsonStart < 0) throw new Error("Maps saved list returned no list");
	const json = JSON.parse(body.slice(jsonStart)) as unknown;
	const head = asRecord(asRecord(json)?.[0]);
	if (!head) throw new Error("Maps saved list returned no list");
	const listId = text(asRecord(head[0])?.[0]);
	if (!LIST_ID.test(listId)) throw new Error("Maps saved list has no list id");
	const name = text(head[4]);
	if (!name) throw new Error("Maps saved list has no name");
	const listUrlValue = text(asRecord(head[2])?.[2]);
	const listUrl = LIST_URL.test(listUrlValue) && listUrlValue.endsWith(`/${listId}`) ? listUrlValue : null;
	const declared = typeof head[12] === "number" && Number.isInteger(head[12]) && head[12] >= 0 ? head[12] : null;
	if (declared != null && declared > MAX_PLACES) {
		throw new Error(`Maps list "${name}" is larger than the saved-list read can take`);
	}
	const raw = asRecord(head[8]) ?? [];
	const parsed: MapsSavedPlace[] = [];
	for (const row of raw) parsed.push(parsePlace(row, listId, name, visibility));
	return { listId, name, listUrl, declared, rows: raw.length, places: collapseRows(parsed) };
}

/** A 500-place page is the Maps UI cap, not proof the list ended. */
export function listNeedsRemainder(list: MapsSavedList): boolean {
	if (list.declared == null) return list.rows >= UI_PAGE_CAP;
	return list.rows !== list.declared;
}

export function assertCompleteList(list: MapsSavedList): void {
	if (!listNeedsRemainder(list)) return;
	const expected = list.declared == null ? "its full length" : String(list.declared);
	throw new Error(`Maps list "${list.name}" returned ${list.rows} of ${expected} places`);
}
