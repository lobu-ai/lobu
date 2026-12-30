/**
 * Says what a held Chrome action is about, for the person deciding it: the page
 * element behind its `ref`, or else the site it is for. The rules that decide it
 * read the element too. The label comes from the page snapshot the reference was
 * issued in, which this connection already stored, never from the caller. The
 * extension refuses a reference whose element no longer has the name it had
 * there, so the element an approval names is the element it can reach.
 */
import type { DbClient } from "../db/client";
import type { ReviewPage, ReviewTarget, ReviewTargetCall, ReviewTargetRequester, ReviewTargetSource } from "../operations/review-target";

/** Each snapshot of a page replaces its references, so a live one is recent. */
const RECENT_SNAPSHOTS = 20;
/** Everyone's visits and tab lists in one browser, about half a day of a busy one. */
const RECENT_VISITS = 500;
const MAX_LABEL_CHARS = 100;
/** The extension keeps this much of a name, so a stored one this long may have lost its end. */
const SNAPSHOT_NAME_LIMIT = 100;
const MAX_SITE_CHARS = 60;

const ELEMENT_WORDS: Readonly<Record<string, string>> = {
	button: "Button",
	link: "Link",
	checkbox: "Checkbox",
	radio: "Radio button",
	switch: "Switch",
	tab: "Tab",
	menuitem: "Menu item",
	option: "Option",
	textbox: "Text box",
	searchbox: "Search box",
	combobox: "Drop-down",
};

/** Characters that draw nothing or reorder the text around them. */
const INVISIBLE_RANGES: ReadonlyArray<readonly [number, number]> = [
	[0xad, 0xad], [0x61c, 0x61c], [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff], [0xe0000, 0xe007f],
];
const DOUBLE_QUOTES = new Set(['"', "“", "”", "„", "‟", "″", "〝", "〞", "＂"]);

/** Page text as a person sees it: one line, nothing hidden. */
function plainLabel(text: string): string {
	let visible = "";
	for (const char of text) {
		const code = char.codePointAt(0) as number;
		if (INVISIBLE_RANGES.some(([first, last]) => code >= first && code <= last)) continue;
		const breaksLine = code < 0x20 || (code >= 0x7f && code <= 0xa0) || code === 0x2028 || code === 0x2029;
		visible += breaksLine ? " " : char;
	}
	return visible.split(" ").filter(Boolean).join(" ");
}

function shortLabel(text: string): string {
	const chars = Array.from(plainLabel(text));
	return chars.length > MAX_LABEL_CHARS ? `${chars.slice(0, MAX_LABEL_CHARS).join("")}…` : chars.join("");
}

/** A label for display inside our own quotes, with no quote that could close ours. */
const quotableLabel = (text: string): string => Array.from(shortLabel(text), (char) => (DOUBLE_QUOTES.has(char) ? "'" : char)).join("");

/**
 * The site of a web page, and nothing else about it: the rest of an address can
 * hold a name, a password or a sign-in token.
 */
function siteOf(url: unknown): string {
	if (typeof url !== "string" || !URL.canParse(url)) return "";
	const { protocol, host } = new URL(url);
	if (protocol !== "https:" && protocol !== "http:") return "";
	// The end of a host says whose it is, so a long one loses its start.
	return host.length > MAX_SITE_CHARS ? `…${host.slice(-MAX_SITE_CHARS)}` : host;
}

/** An element as its snapshot stored it. Every value is page-controlled, the role included. */
interface PageElement {
	role: unknown;
	name: unknown;
	url: unknown;
	title: unknown;
}

function pageOf(url: unknown, title: unknown, element: string | null): ReviewPage | null {
	const site = siteOf(url);
	return site ? { site, title: typeof title === "string" ? shortLabel(title) : "", element } : null;
}

function describePageElement(element: PageElement): ReviewTarget {
	const kind = typeof element.role === "string" && Object.hasOwn(ELEMENT_WORDS, element.role)
		? ELEMENT_WORDS[element.role]
		: "Element";
	const label = typeof element.name === "string" ? quotableLabel(element.name) : "";
	const described = `${kind} ${label ? `“${label}”` : "with no visible label"}`;
	const page = pageOf(element.url, element.title, described);
	return { label: page ? `${described} on ${page.site}` : described, page };
}

/**
 * The element a call's `ref` names, or null when no recent snapshot issued it.
 * Undefined when the call acts on no element: its input has no `ref`, or its
 * operation doesn't declare one and so ignores what the caller added.
 */
async function findPageElement(
	sql: DbClient,
	{ organizationId, connectionId, inputSchema, input }: ReviewTargetCall,
): Promise<PageElement | null | undefined> {
	if (!Object.hasOwn(inputSchema?.properties ?? {}, "ref")) return undefined;
	if (input.ref === undefined || input.ref === null) return undefined;
	const ref = input.ref as { document_epoch?: unknown; ref_id?: unknown };
	if (!Number.isSafeInteger(ref.document_epoch) || !Number.isSafeInteger(ref.ref_id)) return null;
	const [element] = await sql<PageElement>`
		SELECT found.item->'role' AS role, found.item->'name' AS name, found.url, found.title
		FROM (
			SELECT snapshot.action_output->'current_url' AS url,
			       snapshot.action_output->'title' AS title,
			       jsonb_path_query_first(snapshot.action_output, '$.tree[*] ? (@.ref_id == $ref_id)', ${sql.json({ ref_id: ref.ref_id })}) AS item
			FROM (
				SELECT action_output FROM runs
				WHERE connection_id = ${connectionId} AND organization_id = ${organizationId}
				  AND run_type = 'action' AND action_key = 'get_accessibility_tree' AND status = 'completed'
				ORDER BY id DESC LIMIT ${RECENT_SNAPSHOTS}
			) snapshot
			WHERE snapshot.action_output->>'document_epoch' = ${String(ref.document_epoch)}
		) found
		WHERE found.item IS NOT NULL
		LIMIT 1
	`;
	return element ?? null;
}

/**
 * The page a tab showed when this requester last opened, read or listed it, or
 * null when it never did. A tab's number is easy to guess, so what others saw
 * doesn't count. The page may have changed since: the extension doesn't check it.
 */
async function pageLastSeen(
	sql: DbClient,
	{ organizationId, connectionId, input }: ReviewTargetCall,
	{ principalKind, principalId, userId }: ReviewTargetRequester,
): Promise<ReviewPage | null> {
	if (!Number.isSafeInteger(input.tab_id)) return null;
	const [visit] = await sql<{ url: unknown; title: unknown }>`
		SELECT page->'url' AS url, page->'title' AS title FROM (
			SELECT id, CASE
				WHEN action_key = 'list_tabs' THEN jsonb_path_query_first(action_output, '$.tabs[*] ? (@.tab_id == $tab_id)', ${sql.json({ tab_id: input.tab_id })})
				WHEN action_output->>'tab_id' = ${String(input.tab_id)} THEN jsonb_build_object('url', action_output->'current_url', 'title', action_output->'title')
			END AS page
			FROM (
				SELECT id, action_key, action_output, policy_principal_kind, policy_principal_id, created_by_user_id FROM runs
				WHERE connection_id = ${connectionId} AND organization_id = ${organizationId}
				  AND run_type = 'action' AND action_key IN ('navigate', 'get_accessibility_tree', 'list_tabs') AND status = 'completed'
				ORDER BY id DESC LIMIT ${RECENT_VISITS}
			) recent
			WHERE policy_principal_kind IS NOT DISTINCT FROM ${principalKind}
			  AND policy_principal_id IS NOT DISTINCT FROM ${principalId}
			  AND created_by_user_id IS NOT DISTINCT FROM ${userId}
		) visit
		WHERE page->>'url' IS NOT NULL
		ORDER BY id DESC LIMIT 1
	`;
	return pageOf(visit?.url, visit?.title, null);
}

const knownText = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

export const chromeReviewTargetSource: ReviewTargetSource = {
	connectorKey: "chrome",
	codeInputs: ["expression"],
	async reviewTarget(sql, call, requester) {
		const element = await findPageElement(sql, call);
		if (element) return describePageElement(element);
		const declared = call.inputSchema?.properties ?? {};
		// An address in the call is where it goes, wherever the tab was before.
		if (Object.hasOwn(declared, "url")) {
			const site = siteOf(call.input.url);
			return site ? { label: `Page on ${site}`, page: null } : null;
		}
		const page = Object.hasOwn(declared, "tab_id") ? await pageLastSeen(sql, call, requester) : null;
		return page ? { label: `Page last seen on ${page.site}`, page } : null;
	},
	pictureRead: (input) => Number.isSafeInteger(input.tab_id) ? { operationKey: "screenshot", input: { tab_id: input.tab_id } } : null,
	async callTarget(sql, call) {
		const element = await findPageElement(sql, call);
		if (element === undefined) return null;
		const name = typeof element?.name === "string" && element.name.length < SNAPSHOT_NAME_LIMIT ? element.name : "";
		return { label: knownText(plainLabel(name)), role: knownText(element?.role), url: knownText(element?.url) };
	},
};
