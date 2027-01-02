import { getToolResultFailure } from "@lobu/core";
import type { FlatActionInput } from "@lobu/core/contracts/tools/action-input";
import type { Env } from "../../index";
import type { ToolContext } from "../../tools/registry";
import {
	type ActionFields,
	getArgsValidator,
	getInputFields,
} from "../../tools/validate-args";
import { ToolUserError } from "../../utils/errors";
import { applyFieldAliases } from "../sdk-aliases";
import { METHOD_METADATA } from "../method-metadata";
import { createValidatedSdkMethod } from "../sdk-preflight";

type AdminHandler = (args: any, env: Env, ctx: ToolContext) => Promise<unknown>;

/** The input type of a flat-contract method, from the fields its action reads. */
export type InputOfFields<
	Args extends object,
	Fields extends ActionFields<keyof Args & string>,
> = FlatActionInput<
	Args,
	(Fields["required"] | Fields["optional"])[number],
	Fields["required"][number]
>;

interface ActionMethodOptions {
	publicMethod?: string;
	mapArgs?: (...args: any[]) => object | undefined;
	/** Needed for a flat contract, whose schema cannot say which action reads a field. */
	fields?: ActionFields;
	checkFailure?: boolean;
}

/**
 * Consistent failure raised by named ClientSDK namespace methods when a legacy
 * admin handler reports a business failure as a result value. The original
 * result is retained for server-side diagnostics and recovery code, while the
 * Error contract makes run_sdk/query_sdk fail instead of reporting success.
 */
export class ClientSdkActionError extends ToolUserError {
	readonly action: string;
	readonly result: Readonly<Record<string, unknown>>;

	constructor(
		action: string,
		message: string,
		result: Record<string, unknown>,
	) {
		super(message, 400);
		this.name = "ClientSdkActionError";
		this.action = action;
		this.result = result;
	}
}

/**
 * Resolve a single-id argument for a method documented as
 * `path(field: type)` — the canonical positional form — while also accepting
 * the intuitive object form `path({ field: value })` (#2046 contract-alias
 * window). The object form is strict: exactly the canonical field, no extra
 * keys, so options are never silently dropped. Anything else fails with
 * guidance naming BOTH accepted call shapes and a neutral placeholder (never
 * a real-looking id an agent might copy verbatim).
 */
export function idArg(
	method: string,
	field: string,
	value: unknown,
	kind: "number" | "string",
): number | string {
	const matches = (v: unknown): boolean =>
		kind === "number"
			? typeof v === "number" && Number.isFinite(v)
			: typeof v === "string";
	if (matches(value)) return value as number | string;
	if (value && typeof value === "object" && !Array.isArray(value)) {
		const record = value as Record<string, unknown>;
		const keys = Object.keys(record);
		if (keys.length === 1 && keys[0] === field && matches(record[field])) {
			return record[field] as number | string;
		}
	}
	const placeholder = kind === "number" ? `<${field}>` : `'<${field}>'`;
	throw new ToolUserError(
		`${method} expects the ${field}. Call client.${method}(${placeholder}) or client.${method}({ ${field}: ${placeholder} }).`,
	);
}

/** `list_links` → `listLinks`; leaves already-camel/plain names intact. */
function snakeToCamel(name: string): string {
	return name.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

/**
 * Rewrite a leaked internal tool name in a validation error to the public SDK
 * method the caller actually invoked. An arg-validation failure raised deep in
 * an admin handler reads `Invalid arguments for manage_feeds: …`, but a fresh
 * agent only ever called `client.feeds.get` — `manage_feeds` is internal
 * plumbing it cannot search or recover against. Swap `manage_<x>` for
 * `client.<namespace>.<method>` and keep the field-level detail
 * (`/feed_id: Expected required property`) intact.
 */
function rewriteInternalToolName(
	err: unknown,
	sdkNamespace: string,
	publicMethod: string,
): unknown {
	if (!(err instanceof ToolUserError)) return err;
	const internalValidatorPrefix = /Invalid arguments for manage_[a-z_]+/;
	if (!internalValidatorPrefix.test(err.message)) return err;
	const rewritten = err.message
		.replace(
			internalValidatorPrefix,
			`Invalid arguments for client.${sdkNamespace}.${publicMethod}`,
		)
		// The valid-args list is scoped to the INTERNAL action (`for action
		// 'read_feed'`) — drop that fragment once the public method already names
		// the call, so no internal action name survives in the message.
		.replace(/ for action '[a-z_]+'/, "")
		// A shared admin-tool schema lists every field for every action. That list
		// is both internal (`action`) and wrong for named SDK methods (for example,
		// conversations.list used to advertise send-only fields). Keep the actual
		// unknown/missing-field detail, then route the caller to the authoritative
		// public signature instead of leaking the raw union schema.
		.replace(
			/ — valid arguments are: .+$/,
			` — run search_sdk '${sdkNamespace}.${publicMethod}' for the public signature`,
		);
	if (rewritten === err.message) return err;
	// ClientSdkActionError carries extra fields — but it is raised by THIS module
	// from a result value, never by the arg validator, so a match here is always
	// a plain ToolUserError. Preserve the httpStatus and what groups it.
	const renamed = new ToolUserError(rewritten, err.httpStatus);
	renamed.groupingKey = err.groupingKey;
	return renamed;
}

export function createActionCaller(
	handler: AdminHandler,
	env: Env,
	ctx: ToolContext,
	/** Public ClientSDK namespace (for example, `"feeds"`). */
	sdkNamespace: string,
) {
	if (!getArgsValidator(handler)) {
		throw new Error(
			`SDK namespace '${sdkNamespace}' requires a withValidatedArgs handler`,
		);
	}
	const prepareActionPayload = (
		actionName: string,
		input: object | undefined,
		publicMethod: string,
	): Record<string, unknown> => {
		// Spread caller input FIRST, then force `action` so a caller-supplied
		// discriminator can never select a different handler branch.
		const { action: _ignored, ...rest } = (input ?? {}) as Record<
			string,
			unknown
		>;
		const canonical = applyFieldAliases(`${sdkNamespace}.${publicMethod}`, rest);
		return { ...canonical, action: actionName };
	};
	const managePath = `${sdkNamespace}.manage`;
	const manage =
		METHOD_METADATA[managePath]
			? createValidatedSdkMethod(handler, [env, ctx], {
					path: managePath,
					prepareArgs: (payload) => payload,
				})
			: (<T>(payload: object): Promise<T> =>
					handler(payload as never, env, ctx) as Promise<T>);
	const method = (
		actionName: string,
		options: ActionMethodOptions = {},
	): ((...args: any[]) => Promise<any>) => {
		const publicMethod = options.publicMethod ?? snakeToCamel(actionName);
		const mapArgs = options.mapArgs ?? ((input?: object) => input ?? {});
		return createValidatedSdkMethod(handler, [env, ctx], {
			path: `${sdkNamespace}.${publicMethod}`,
			prepareArgs: (...args) =>
				prepareActionPayload(actionName, mapArgs(...args), publicMethod),
			// `mapArgs` alone means positional arguments, which no schema describes.
			...(options.mapArgs && !options.fields
				? {}
				: {
						inputFields: () =>
							getInputFields(handler, actionName, options.fields),
					}),
			projectArgs: (validated) => {
				const { action: _action, ...publicArgs } = validated as Record<
					string,
					unknown
				>;
				return [publicArgs];
			},
			rewriteError: (error) =>
				rewriteInternalToolName(error, sdkNamespace, publicMethod),
			transformResult: (result) => {
				const failure =
					options.checkFailure === false
						? null
						: getToolResultFailure(actionName, result);
				if (failure) {
					throw new ClientSdkActionError(
						actionName,
						failure.message,
						failure.result,
					);
				}
				return result;
			},
		});
	};

	return { manage, method };
}
