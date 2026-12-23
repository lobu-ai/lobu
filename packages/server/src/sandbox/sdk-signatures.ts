/**
 * `search_sdk` signatures, printed from the schema a method's arguments are
 * validated against. A hand-written copy drifts silently: the ones this replaced
 * hid `schedules.update`'s `timezone` and several list filters. Hand-written
 * signatures stay only for shapes a schema cannot express, such as a positional
 * id.
 */

import type { Env } from "../index";
import type { ToolContext } from "../tools/registry";
import type { InputFields } from "../tools/validate-args";
import type { MethodMetadata } from "./method-metadata";
import * as namespaceBuilders from "./namespaces";
import { getSdkInput } from "./sdk-preflight";

/** Past this, nested objects print as `object` so one method cannot flood a result. */
const MAX_INPUT_LENGTH = 1600;
const MAX_DEPTH = 6;

interface JsonSchema {
	type?: string | string[];
	const?: unknown;
	enum?: unknown[];
	anyOf?: JsonSchema[];
	oneOf?: JsonSchema[];
	allOf?: JsonSchema[];
	items?: JsonSchema;
	properties?: Record<string, JsonSchema>;
	patternProperties?: Record<string, JsonSchema>;
	required?: readonly string[];
}

function printLiteral(value: unknown): string {
	return typeof value === "string"
		? `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`
		: String(value);
}

function printUnion(members: string[]): string {
	return [...new Set(members)].join(" | ");
}

function printType(schema: JsonSchema, depth: number): string {
	if (schema.const !== undefined) return printLiteral(schema.const);
	if (schema.enum) return printUnion(schema.enum.map(printLiteral));
	const variants = schema.anyOf ?? schema.oneOf;
	if (variants) return printUnion(variants.map((variant) => printType(variant, depth)));
	if (schema.allOf) return schema.allOf.map((part) => printType(part, depth)).join(" & ");
	if (Array.isArray(schema.type)) {
		return printUnion(schema.type.map((type) => printType({ ...schema, type }, depth)));
	}
	switch (schema.type) {
		case "string":
		case "boolean":
		case "null":
			return schema.type;
		case "number":
		case "integer":
			return "number";
		case "array": {
			const item = printType(schema.items ?? {}, depth);
			return /^\w+$/.test(item) ? `${item}[]` : `Array<${item}>`;
		}
		case "object": {
			if (schema.properties && Object.keys(schema.properties).length > 0) {
				return depth === 0 ? "object" : printObject(schema, depth - 1);
			}
			const value = Object.values(schema.patternProperties ?? {})[0];
			const printed = value ? printType(value, depth) : "unknown";
			return printed === "unknown" ? "object" : `Record<string, ${printed}>`;
		}
		default:
			return "unknown";
	}
}

function printObject(schema: JsonSchema, depth: number): string {
	const required = new Set(schema.required ?? []);
	const fields = Object.entries(schema.properties ?? {}).map(([name, field]) => {
		const key = /^[A-Za-z_$][\w$]*$/.test(name) ? name : printLiteral(name);
		return `${key}${required.has(name) ? "" : "?"}: ${printType(field, depth)}`;
	});
	return `{ ${fields.join("; ")} }`;
}

function printInput(input: InputFields): string {
	if (Object.keys(input.properties).length === 0) return "";
	const schema = input as JsonSchema;
	let depth = MAX_DEPTH;
	let printed = printObject(schema, depth);
	while (printed.length > MAX_INPUT_LENGTH && depth > 0) {
		printed = printObject(schema, --depth);
	}
	return `input${input.required.length > 0 ? "" : "?"}: ${printed}`;
}

let inputs: Map<string, InputFields> | undefined;

/** Namespace builders only close over the context, so building one here runs nothing. */
function methodInputs(): Map<string, InputFields> {
	if (inputs) return inputs;
	inputs = new Map();
	for (const build of Object.values(namespaceBuilders)) {
		const namespace = (build as (ctx: ToolContext, env: Env) => object)(
			{} as ToolContext,
			{} as Env,
		);
		for (const method of Object.values(namespace)) {
			const input = getSdkInput(method);
			const fields = input?.fields();
			if (input && fields) inputs.set(input.path, fields);
		}
	}
	return inputs;
}

export function sdkMethodSignature(
	path: string,
	metadata: MethodMetadata,
): string | undefined {
	if (metadata.signature) return metadata.signature;
	const input = methodInputs().get(path);
	return input
		? `${path}(${printInput(input)}): Promise<${metadata.returns ?? "unknown"}>`
		: undefined;
}
