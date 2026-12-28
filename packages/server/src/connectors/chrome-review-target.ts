/**
 * Names the page element behind a Chrome `ref`, for the person deciding a held
 * action and for the rules that decide it. The label comes from the page
 * snapshot the reference was issued in, which this connection already stored,
 * never from the caller. The extension refuses a reference whose element no longer has the name it had there, so
 * the element an approval names is the element it can reach.
 */
import type { DbClient } from "../db/client";
import type { ReviewTargetCall, ReviewTargetSource } from "../operations/review-target";

/** Each snapshot of a page replaces its references, so a live one is recent. */
const RECENT_SNAPSHOTS = 20;
const MAX_LABEL_CHARS = 100;
/** The extension keeps this much of a name, so a stored one this long may have lost its end. */
const SNAPSHOT_NAME_LIMIT = 100;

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

/** A label for display inside our own quotes, with no quote that could close ours. */
function quotableLabel(text: string): string {
	const chars = Array.from(plainLabel(text), (char) => (DOUBLE_QUOTES.has(char) ? "'" : char));
	return chars.length > MAX_LABEL_CHARS ? `${chars.slice(0, MAX_LABEL_CHARS).join("")}…` : chars.join("");
}

/** An element as its snapshot stored it. Every value is page-controlled, the role included. */
interface PageElement {
	role: unknown;
	name: unknown;
	url: unknown;
}

export function describePageElement(element: PageElement): string {
	const kind = typeof element.role === "string" && Object.hasOwn(ELEMENT_WORDS, element.role)
		? ELEMENT_WORDS[element.role]
		: "Element";
	const label = typeof element.name === "string" ? quotableLabel(element.name) : "";
	const host = typeof element.url === "string" && URL.canParse(element.url) ? new URL(element.url).host : "";
	return `${kind} ${label ? `“${label}”` : "with no visible label"}${host ? ` on ${host}` : ""}`;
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
		SELECT found.item->'role' AS role, found.item->'name' AS name, found.url
		FROM (
			SELECT snapshot.action_output->'current_url' AS url,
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

const knownText = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

export const chromeReviewTargetSource: ReviewTargetSource = {
	connectorKey: "chrome",
	async reviewTarget(sql, call) {
		const element = await findPageElement(sql, call);
		return element ? describePageElement(element) : null;
	},
	async callTarget(sql, call) {
		const element = await findPageElement(sql, call);
		if (element === undefined) return null;
		const name = typeof element?.name === "string" && element.name.length < SNAPSHOT_NAME_LIMIT ? element.name : "";
		return { label: knownText(plainLabel(name)), role: knownText(element?.role), url: knownText(element?.url) };
	},
};
