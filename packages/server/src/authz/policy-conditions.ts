import { stableStringify } from "@lobu/core/contracts/tools/view-content-hash";
import type { CallTarget } from "../operations/review-target";
import { scanForPii, scanForSecret } from "../utils/sensitive-content-scan";

/**
 * Conditions on a connector policy rule (`when`): every one must hold for the
 * rule to apply.
 *
 * - `{ field, op, value? }` compares the value at a JSON pointer.
 * - `{ scan, field }` runs the shared secret or PII detector on it.
 * - `{ classify, field, is, model }` asks a workspace classifier (a model call)
 *   whether the value at the pointer is one of `is`.
 * - `{ code }` runs a policy file whose default export gets the call (its
 *   input, target, caller, person and conversation) and returns true or false.
 *   Only permission rules on connector actions carry one.
 *
 * On those rules a pointer may also read what the call acts on, which Lobu
 * looks up itself: `/$target/label`, `/$target/role` or `/$target/url`.
 *
 * Field and scan conditions are pure and re-run wherever the evaluator runs; a
 * classify or code result is computed outside any lock and handed in by the
 * caller (`classified`).
 */

const POLICY_CONDITION_OPS = [
	"eq",
	"neq",
	"in",
	"not_in",
	"contains",
	"has_word",
	"ends_with",
	"not_ends_with",
	"exists",
] as const;
type PolicyConditionOp = (typeof POLICY_CONDITION_OPS)[number];

const POLICY_CONDITION_SCANS = ["secrets", "pii"] as const;
type PolicyConditionScan = (typeof POLICY_CONDITION_SCANS)[number];

const MAX_POLICY_CONDITIONS = 8;
const MAX_CLASSIFY_CONDITIONS = 2;
/** The same bound as a custom usage-limit file (`policies/custom.ts`). */
const MAX_CODE_SOURCE_BYTES = 16 * 1024;
const MAX_POINTER_LENGTH = 512;
const MAX_VALUE_BYTES = 4096;

/** Where a call's looked-up target sits beside its input. A caller may not send this key. */
export const TARGET_FIELD = "$target";
const TARGET_POINTERS: readonly string[] = (["label", "role", "url"] satisfies (keyof CallTarget)[]).map(
	(fact) => `/${TARGET_FIELD}/${fact}`,
);

/** `model` is the workspace default model ref, filled in when the rule is written. */
export type PolicyClassifyCondition = {
	classify: string;
	field: string;
	is: string[];
	model?: string;
};

/** A policy file deciding the condition for the call, as its source. */
export type PolicyCodeCondition = { code: string };

export type PolicyCondition =
	| { field: string; op: PolicyConditionOp; value?: unknown }
	| { scan: PolicyConditionScan; field: string }
	| PolicyClassifyCondition
	| PolicyCodeCondition;

/** A condition the evaluator cannot decide itself: its result is handed in. */
export type DeferredPolicyCondition = PolicyClassifyCondition | PolicyCodeCondition;

/** A classify or code condition's result for one call. */
export type ClassifyOutcome = "holds" | "not" | "unknown";

/** A rule's conditions as stored: a 1-8 element array, or null for none. */
export type StoredPolicyConditions = readonly unknown[] | null;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** RFC 6901 tokens of a pointer, or null when it is not one. "" is the whole input. */
export function pointerTokens(pointer: string): string[] | null {
	if (pointer === "") return [];
	if (!pointer.startsWith("/") || pointer.length > MAX_POINTER_LENGTH) return null;
	const tokens: string[] = [];
	for (const raw of pointer.slice(1).split("/")) {
		let token = "";
		for (let i = 0; i < raw.length; i++) {
			const char = raw[i];
			if (char !== "~") {
				token += char;
				continue;
			}
			const next = raw[i + 1];
			if (next === "0") token += "~";
			else if (next === "1") token += "/";
			else return null;
			i++;
		}
		tokens.push(token);
	}
	return tokens;
}

function isArrayIndex(token: string): boolean {
	if (token === "" || (token.length > 1 && token.startsWith("0"))) return false;
	for (const char of token) if (char < "0" || char > "9") return false;
	return true;
}

/** The value a pointer names in `input`, or undefined when it is missing. */
export function resolvePointer(input: unknown, tokens: readonly string[]): unknown {
	let current: unknown = input;
	for (const token of tokens) {
		if (Array.isArray(current)) {
			if (!isArrayIndex(token)) return undefined;
			current = current[Number(token)];
		} else if (isRecord(current)) {
			if (!Object.hasOwn(current, token)) return undefined;
			current = current[token];
		} else {
			return undefined;
		}
	}
	return current;
}

const sameJson = (a: unknown, b: unknown) => stableStringify(a) === stableStringify(b);

function needsValue(op: PolicyConditionOp): "array" | "words" | "string" | "json" | null {
	if (op === "exists") return null;
	if (op === "has_word") return "words";
	if (op === "in" || op === "not_in") return "array";
	if (op === "ends_with" || op === "not_ends_with") return "string";
	return "json";
}

/**
 * One condition from a request, validated. Throws an error whose message names
 * the offending field (`when[1].op`), so a PUT can answer 400 with it.
 */
function parseCondition(raw: unknown, path: string, onAction: boolean): PolicyCondition {
	if (!isRecord(raw)) throw new Error(`${path} must be an object.`);
	if ("code" in raw) {
		if (!onAction) throw new Error(`${path}.code: code conditions are only accepted on connector permission rules.`);
		const extra = Object.keys(raw).find((key) => key !== "code");
		if (extra) throw new Error(`${path}.${extra} is not accepted on a code condition (code).`);
		if (typeof raw.code !== "string" || raw.code.trim() === "" || Buffer.byteLength(raw.code) > MAX_CODE_SOURCE_BYTES) {
			throw new Error(`${path}.code must be a policy file's source of at most ${MAX_CODE_SOURCE_BYTES / 1024} KB.`);
		}
		return { code: raw.code };
	}
	if (typeof raw.field !== "string" || pointerTokens(raw.field) === null) {
		throw new Error(
			`${path}.field must be a JSON pointer such as "/to" (at most ${MAX_POINTER_LENGTH} characters).`,
		);
	}
	const field = raw.field;
	if (typeof field === "string" && isTargetPointer(field)) {
		if (!onAction) throw new Error(`${path}.field: ${TARGET_FIELD} is only accepted on connector permission rules.`);
		if (!TARGET_POINTERS.includes(field)) throw new Error(`${path}.field must be one of ${TARGET_POINTERS.join(", ")}.`);
	}
	if ("classify" in raw) {
		const extra = Object.keys(raw).find(
			(key) => key !== "classify" && key !== "field" && key !== "is" && key !== "model",
		);
		if (extra) {
			throw new Error(`${path}.${extra} is not accepted on a classify condition (classify, field, is, model).`);
		}
		if (typeof raw.classify !== "string" || raw.classify === "") {
			throw new Error(`${path}.classify must be a classifier slug.`);
		}
		const is = raw.is;
		if (
			!Array.isArray(is) ||
			is.length === 0 ||
			!is.every((item) => typeof item === "string" && item !== "") ||
			new Set(is).size !== is.length
		) {
			throw new Error(`${path}.is must be a non-empty list of distinct classifier values.`);
		}
		if (raw.model !== undefined && (typeof raw.model !== "string" || raw.model === "")) {
			throw new Error(`${path}.model must be a model ref such as "provider/model".`);
		}
		const condition: PolicyClassifyCondition = { classify: raw.classify, field, is: [...is].sort() };
		if (typeof raw.model === "string") condition.model = raw.model;
		return condition;
	}
	if ("scan" in raw) {
		const extra = Object.keys(raw).find((key) => key !== "scan" && key !== "field");
		if (extra) throw new Error(`${path}.${extra} is not accepted on a scan condition (scan, field).`);
		if (!POLICY_CONDITION_SCANS.includes(raw.scan as PolicyConditionScan)) {
			throw new Error(`${path}.scan must be one of ${POLICY_CONDITION_SCANS.join(", ")}.`);
		}
		return { scan: raw.scan as PolicyConditionScan, field };
	}
	const extra = Object.keys(raw).find((key) => key !== "field" && key !== "op" && key !== "value");
	if (extra) throw new Error(`${path}.${extra} is not accepted on a field condition (field, op, value).`);
	if (!POLICY_CONDITION_OPS.includes(raw.op as PolicyConditionOp)) {
		throw new Error(`${path}.op must be one of ${POLICY_CONDITION_OPS.join(", ")}.`);
	}
	const op = raw.op as PolicyConditionOp;
	const shape = needsValue(op);
	if (shape === null) {
		if ("value" in raw) throw new Error(`${path}.value is not accepted with op exists.`);
		return { field, op };
	}
	if (!("value" in raw) || raw.value === undefined) {
		throw new Error(`${path}.value is required with op ${op}.`);
	}
	const value = raw.value;
	if (shape === "array" && (!Array.isArray(value) || value.length === 0)) {
		throw new Error(`${path}.value must be a non-empty array with op ${op}.`);
	}
	if (
		shape === "words" &&
		(!Array.isArray(value) || value.length === 0 || !value.every((word) => typeof word === "string" && word.trim() !== ""))
	) {
		throw new Error(`${path}.value must be a non-empty list of non-empty text with op ${op}.`);
	}
	if (shape === "string" && (typeof value !== "string" || value === "")) {
		throw new Error(`${path}.value must be a non-empty string with op ${op}.`);
	}
	if (Buffer.byteLength(stableStringify(value)) > MAX_VALUE_BYTES) {
		throw new Error(`${path}.value must be at most ${MAX_VALUE_BYTES} bytes of JSON.`);
	}
	return { field, op, value };
}

/** A canonical copy, so equal conditions compare and store identically. */
function canonicalCondition(condition: PolicyCondition): PolicyCondition {
	if ("classify" in condition || "code" in condition) return condition;
	if ("scan" in condition) return { scan: condition.scan, field: condition.field };
	return condition.value === undefined
		? { field: condition.field, op: condition.op }
		: { field: condition.field, op: condition.op, value: JSON.parse(stableStringify(condition.value)) };
}

/**
 * A rule's `when` from a request: 1-8 conditions, all of which must hold.
 * Throws an error naming the offending field. `onAction` admits what only a
 * connector permission rule may use: a code condition, and the call's target.
 */
export function parsePolicyConditions(raw: unknown, path = "when", options: { onAction?: boolean } = {}): PolicyCondition[] {
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_POLICY_CONDITIONS) {
		throw new Error(`${path} must list 1-${MAX_POLICY_CONDITIONS} conditions.`);
	}
	const conditions = raw.map((item, index) => canonicalCondition(parseCondition(item, `${path}[${index}]`, options.onAction === true)));
	if (conditions.filter((condition) => "classify" in condition).length > MAX_CLASSIFY_CONDITIONS) {
		throw new Error(`${path} may hold at most ${MAX_CLASSIFY_CONDITIONS} classify conditions.`);
	}
	if (conditions.filter((condition) => "code" in condition).length > 1) {
		throw new Error(`${path} may hold at most one code condition.`);
	}
	return conditions;
}

/** The value at a condition's pointer, or undefined when missing. The whole input (`""`) never includes the target beside it. */
function valueAt(input: Record<string, unknown>, pointer: string): unknown {
	const tokens = pointerTokens(pointer);
	if (tokens === null) return undefined;
	if (tokens.length > 0) return resolvePointer(input, tokens);
	const { [TARGET_FIELD]: _target, ...own } = input;
	return own;
}

/** Whether a pointer reads the call's looked-up target instead of its input. */
function isTargetPointer(pointer: string): boolean {
	return pointerTokens(pointer)?.[0] === TARGET_FIELD;
}

/** The input text a condition judges: the value at its pointer, or undefined when missing. */
export function policyConditionText(input: Record<string, unknown>, pointer: string): string | undefined {
	const value = valueAt(input, pointer);
	if (value === undefined) return undefined;
	// JSONB can reorder object keys between admission and replay.
	return typeof value === "string" ? value : stableStringify(value);
}

/** A stored or requested condition list, as one comparable key ("" for none). */
export function policyConditionsKey(conditions: StoredPolicyConditions): string {
	return conditions === null ? "" : stableStringify(conditions);
}

/** Whether any stored condition reads the call's target. */
export function readsTarget(conditions: StoredPolicyConditions): boolean {
	return (conditions ?? []).some((condition) =>
		isRecord(condition) && typeof condition.field === "string" && isTargetPointer(condition.field));
}

type PositiveOp = "eq" | "in" | "contains" | "has_word" | "ends_with";

/** Each negative op is exactly the negation of its positive op on a present field. */
const NEGATION_OF: Partial<Record<PolicyConditionOp, PositiveOp>> = {
	neq: "eq",
	not_in: "in",
	not_ends_with: "ends_with",
};

/**
 * A letter, digit or underscore, which a whole word may not run into. Letters
 * of a script without capitals don't count, so a word in one that puts no
 * spaces between words (Chinese, Japanese, Thai) is found inside longer text.
 */
function isWordChar(char: string | undefined): boolean {
	if (char === undefined) return false;
	return char === "_" || (char >= "0" && char <= "9") || char.toLowerCase() !== char.toUpperCase();
}

/** Whether `text` holds `word` as a whole word; an end of `word` that is punctuation needs no gap beside it. */
function hasWord(text: string, word: string): boolean {
	for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
		const runsOn = (isWordChar(text[at - 1]) && isWordChar(word[0])) ||
			(isWordChar(word.at(-1)) && isWordChar(text[at + word.length]));
		if (!runsOn) return true;
	}
	return false;
}

/** One spelling for the same visible letters, so full-width or decomposed text compares equal. */
const foldText = (text: string) => text.normalize("NFKC").toLowerCase();

function positiveHolds(op: PositiveOp, expected: unknown, value: unknown): boolean {
	switch (op) {
		case "eq":
			return sameJson(value, expected);
		case "in":
			return Array.isArray(expected) && expected.some((item) => sameJson(value, item));
		case "contains":
			if (typeof value === "string") return typeof expected === "string" && value.includes(expected);
			return Array.isArray(value) && value.some((item) => sameJson(item, expected));
		case "has_word": {
			if (typeof value !== "string" || !Array.isArray(expected)) return false;
			const text = foldText(value);
			return expected.some((word) => typeof word === "string" && hasWord(text, foldText(word.trim())));
		}
		case "ends_with": {
			if (typeof expected !== "string") return false;
			// String ops compare the raw value: a comma-joined string is never split.
			const one = (item: unknown) => typeof item === "string" && item.endsWith(expected);
			// On an array, every element must end with it; an empty list does not.
			if (Array.isArray(value)) return value.length > 0 && value.every(one);
			return one(value);
		}
	}
}

function fieldHolds(
	condition: Extract<PolicyCondition, { op: PolicyConditionOp }>,
	value: unknown,
): boolean {
	if (condition.op === "exists") return value !== undefined;
	// A missing field makes every other comparison false, negative ops included.
	if (value === undefined) return false;
	const positive = NEGATION_OF[condition.op];
	// So `not_ends_with` holds when any element lacks the suffix, or the list is
	// empty or holds a non-string: the strict side for a restricting rule.
	if (positive) return !positiveHolds(positive, condition.value, value);
	return positiveHolds(condition.op as PositiveOp, condition.value, value);
}

function scanHolds(scan: PolicyConditionScan, value: unknown): boolean {
	if (value === undefined) return false;
	const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
	return scan === "secrets" ? scanForSecret(text) !== null : scanForPii(text) !== null;
}

/**
 * Whether every stored condition holds for `input`. "unknown" when the input
 * is not known (discovery), a stored condition cannot be read, or a classify
 * or code condition has no known result; the caller then decides strictly, so
 * an unknown condition never grants. A condition that is false wins over an
 * unknown one. A target fact Lobu doesn't know is null in `input`, and any
 * condition on it is unknown. `classified` answers a classify or code condition
 * by its index in the stored list; without it every such condition is unknown.
 */
export function policyConditionsHold(
	conditions: StoredPolicyConditions,
	input: Record<string, unknown> | null | undefined,
	classified?: (index: number, condition: DeferredPolicyCondition) => ClassifyOutcome,
): boolean | "unknown" {
	if (conditions == null) return true;
	let parsed: PolicyCondition[];
	try {
		parsed = parsePolicyConditions(conditions, "when", { onAction: true });
	} catch {
		return "unknown";
	}
	if (input === undefined) return "unknown";
	const document = input ?? {};
	const pending: number[] = [];
	let result: boolean | "unknown" = true;
	for (const [index, condition] of parsed.entries()) {
		if ("code" in condition) {
			pending.push(index);
			continue;
		}
		const value = valueAt(document, condition.field);
		if (value === null && isTargetPointer(condition.field)) {
			result = "unknown";
			continue;
		}
		if ("classify" in condition) {
			// A missing field is false without asking, like the other kinds.
			if (value === undefined) return false;
			pending.push(index);
			continue;
		}
		const holds = "scan" in condition ? scanHolds(condition.scan, value) : fieldHolds(condition, value);
		if (!holds) return false;
	}
	for (const index of pending) {
		const outcome = classified?.(index, parsed[index] as DeferredPolicyCondition) ?? "unknown";
		if (outcome === "not") return false;
		if (outcome === "unknown") result = "unknown";
	}
	return result;
}
