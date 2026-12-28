/**
 * Names the page element behind a Chrome `ref` for the person deciding a held
 * action. The label comes from the page snapshot the reference was issued in,
 * which this connection already stored, never from the caller. The extension
 * refuses a reference whose element no longer has the name it had there, so
 * the element an approval names is the element it can reach.
 */
import type { ReviewTargetSource } from "../operations/review-target";

/** Each snapshot of a page replaces its references, so a live one is recent. */
const RECENT_SNAPSHOTS = 20;
const MAX_LABEL_CHARS = 100;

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

/** Page text for display inside our own quotes: one line, nothing hidden, and no quote that could close ours. */
function cleanLabel(text: string): string {
	let visible = "";
	for (const char of text) {
		const code = char.codePointAt(0) as number;
		if (INVISIBLE_RANGES.some(([first, last]) => code >= first && code <= last)) continue;
		const breaksLine = code < 0x20 || (code >= 0x7f && code <= 0xa0) || code === 0x2028 || code === 0x2029;
		visible += breaksLine ? " " : DOUBLE_QUOTES.has(char) ? "'" : char;
	}
	const words = visible.split(" ").filter(Boolean).join(" ");
	const chars = Array.from(words);
	return chars.length > MAX_LABEL_CHARS ? `${chars.slice(0, MAX_LABEL_CHARS).join("")}…` : words;
}

/** Every value is page-controlled, the role included. */
export function describePageElement(element: { role: unknown; name: unknown; url: unknown }): string {
	const kind = typeof element.role === "string" && Object.hasOwn(ELEMENT_WORDS, element.role)
		? ELEMENT_WORDS[element.role]
		: "Element";
	const label = typeof element.name === "string" ? cleanLabel(element.name) : "";
	const host = typeof element.url === "string" && URL.canParse(element.url) ? new URL(element.url).host : "";
	return `${kind} ${label ? `“${label}”` : "with no visible label"}${host ? ` on ${host}` : ""}`;
}

export const chromeReviewTargetSource: ReviewTargetSource = {
	connectorKey: "chrome",
	async reviewTarget(sql, { organizationId, connectionId, input }) {
		const ref = input.ref as { document_epoch?: unknown; ref_id?: unknown } | null | undefined;
		if (!Number.isSafeInteger(ref?.document_epoch) || !Number.isSafeInteger(ref?.ref_id)) return null;
		const [element] = await sql<{ role: unknown; name: unknown; url: unknown }>`
			SELECT found.item->'role' AS role, found.item->'name' AS name, found.url
			FROM (
				SELECT snapshot.action_output->'current_url' AS url,
				       jsonb_path_query_first(snapshot.action_output, '$.tree[*] ? (@.ref_id == $ref_id)', ${sql.json({ ref_id: ref?.ref_id })}) AS item
				FROM (
					SELECT action_output FROM runs
					WHERE connection_id = ${connectionId} AND organization_id = ${organizationId}
					  AND run_type = 'action' AND action_key = 'get_accessibility_tree' AND status = 'completed'
					ORDER BY id DESC LIMIT ${RECENT_SNAPSHOTS}
				) snapshot
				WHERE snapshot.action_output->>'document_epoch' = ${String(ref?.document_epoch)}
			) found
			WHERE found.item IS NOT NULL
			LIMIT 1
		`;
		return element ? describePageElement(element) : null;
	},
};
