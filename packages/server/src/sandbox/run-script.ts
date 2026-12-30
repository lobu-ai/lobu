import { failedRunIdentity, redactTraceValue, safeErrorDetails } from "../utils/error-details";
export { safeErrorDetails } from "../utils/error-details";
/**
 * Compiles a TypeScript user-script via esbuild, runs it in a V8 isolate, and
 * bridges SDK calls back to the host. Output is bounded per-purpose: interactive
 * return values are capped at 1 MB (an oversized value is replaced by a bounded
 * `returnValuePreview` head plus a report, never shipped in full to the model),
 * console logs are capped at 64 KB and the guest console bridge is disabled
 * once full. Each single
 * host↔guest bridge message (SDK payload, SDK result, or return envelope) is
 * capped at 4 MB — a larger message, or exhausting the 200-call quota,
 * terminates the run by disposing the isolate (uncatchable by the guest).
 * Extracted named exports keep the old hard-fail semantics because a partial
 * schema would be worse than none. Other caps: 180s wall-clock max
 * (a device-bound operation can consume most of it — see
 * `MAX_SCRIPT_TIMEOUT_MS`), and 30s per `ctx.sleep()`.
 * `client.org()` is stateless — each guest call carries
 * `orgPath` so the host re-walks org swaps without holding refs.
 */

import { randomUUID } from "node:crypto";
import type { ClientSDK } from "./client-sdk";
import { clientForRootCall, recordWorkspaceSdkCall, runAsClientActor } from "./workspace-activity";
import {
	classifyToolError,
	isRetryable,
	isToolError,
	toToolErrorCode,
	type ToolErrorCode,
} from "@lobu/core";
import { ClientSdkActionError } from "./namespaces/action-call";
import { METHOD_METADATA, type MethodAccess } from "./method-metadata";
import type { ToolAccessLevel } from "../auth/tool-access";
import { enumerateSDKManifest, type SDKMode } from "./sdk-manifest";
import { AccessDeniedError, CrossOrgAccessDenied, McpScopeRequiredError } from "../tools/access-control";
import { withGrantedWorkspaceTargets } from "../tools/workspace-targets";
import { type AccessFix, accessFixOf, type AccessRemedy, accessRemedyOf } from "../tools/access-fix";
import { getSdkPreflight } from "./sdk-preflight";
import type { SourceCompileDiagnostic } from "../utils/compiler-core";
import { asReadTimeout } from "../utils/bounded-read";
import { ToolUserError } from "../utils/errors";
import { raceAbort } from "../utils/race-abort";

export interface RunLimits {
	memoryMb?: number;
	timeoutMs?: number;
	sdkCallQuota?: number;
	/** Preview threshold and byte cap for interactive returns; extracted exports hard-fail instead. */
	outputBytes?: number;
	/** Cap for captured console logs; messages past it are dropped. */
	logBytes?: number;
	/** Serialized cap for EACH of `sdk_call_trace` and `side_effect_preview`; oldest entries are dropped past it. */
	traceBytes?: number;
	/** Single-message cap for host↔guest bridge traffic; a larger message terminates the run. */
	messageBytes?: number;
	/**
	 * Budget for the guest's own execution, started when the compiled script
	 * starts running. Loading the runtime and compiling stay under `timeoutMs`
	 * only, so a cold process never spends a short guest budget on esbuild.
	 */
	guestTimeoutMs?: number;
}

/** What the host kept when a return value exceeded `outputBytes` and became a preview. */
interface ReturnPreviewInfo {
	total_bytes: number;
	kept_bytes: number;
}

/**
 * Whether one SDK call is skipped-and-recorded rather than dispatched.
 *
 * Exported so the capture contract is pinned by a test against THIS expression
 * rather than a copy of it — a mirrored predicate in a test can never catch a
 * regression here.
 */
export function isSkippedUnderDryRun(args: {
	dryRun?: boolean;
	dryRunDispatchPaths?: readonly string[];
	access: string;
	path: string;
}): boolean {
	if (args.dryRun !== true) return false;
	if (args.access === "read") return false;
	return !args.dryRunDispatchPaths?.includes(args.path);
}

export interface RunScriptOptions {
	/** Host-only observation of a dispatched SDK result; never exposed to guest code. */
	onSdkResult?: (path: string, result: unknown) => void;
	source: string;
	context?: Record<string, unknown>;
	/** Host cancellation, kept outside the guest context and combined with the deadline. */
	abortSignal?: AbortSignal;
	/**
	 * Preview mode for full-SDK scripts. Read calls still execute so scripts can
	 * inspect state, but write/external SDK calls are skipped and returned in
	 * `sideEffectPreview` instead of mutating state or reaching external systems.
	 */
	dryRun?: boolean;
	/**
	 * SDK paths that still DISPATCH under {@link dryRun}, because the handler
	 * behind them is itself capture-aware and refuses its own writes.
	 *
	 * This exists for exactly one case: an eval replay is told to finalize via
	 * `client.automations.completeWindow`, and the blanket skip would swallow that
	 * call — leaving the run with no window, so it gets nudged into a second
	 * full replay and then failed with "finished without calling run_sdk". The
	 * handler needs to RUN so it can record the extraction and answer
	 * `captured: true`; it reads the same `executionMode` off its ToolContext
	 * and writes nothing.
	 *
	 * Deliberately NOT populated for an agent-requested `dry_run: true` — there
	 * the agent asked for a preview and skipping is the correct answer.
	 */
	dryRunDispatchPaths?: readonly string[];
	/**
	 * Either a pre-built SDK or a builder that receives the wall-clock
	 * AbortSignal so handlers can race their work against the timeout and
	 * unblock the awaiting caller (postgres connections aren't cancelled —
	 * see `ToolContext.abortSignal`). Prefer the builder form for sandbox MCP tools.
	 * Pass null for validators that run with context data alone and need no SDK bridge.
	 */
	sdk: ClientSDK | ((signal: AbortSignal) => ClientSDK) | null;
	sdkMode?: SDKMode;
	/** Whether `client.org` is reachable inside the guest. Defaults to false. */
	allowCrossOrg?: boolean;
	/** Caller access tier — filters the dispatch manifest (defaults to read). */
	maxAccessLevel?: ToolAccessLevel;
	limits?: RunLimits;
	/** Forwarded to the script entry point after `(ctx, client)`. */
	extraArgs?: unknown[];
	/**
	 * When set, the module is loaded but its default handler is NOT invoked;
	 * instead `returnValue` is the named export, serialized via JSON (drops
	 * non-enumerable TypeBox symbols, leaving plain JSON Schema). Used to read a
	 * reaction's exported `input` contract. Runs strictly LESS guest code than a
	 * normal run (top-level only, no handler), so it adds no attack surface.
	 */
	extractExport?: string;
	/**
	 * Read once, when the run times out (its own deadline or a caller's
	 * TimeoutError), to append what host work the deadline cut short. Null, or
	 * a throw, leaves the plain deadline message.
	 */
	describeTimeout?: () => string | null;
}

interface LogEntry {
	level: "log" | "warn" | "error";
	message: string;
	ts: number;
}

interface SdkCallTraceEntry {
	path: string;
	orgPath: string[];
	access: MethodAccess | "unknown";
	args: unknown[];
	skipped: boolean;
	/**
	 * Resolved tier, never the `external` side-effect marker: preflight maps an
	 * external method through its `enforcedTier`, and the public `run_sdk`
	 * schema drops any entry that still carries `external`.
	 */
	required_access?: Exclude<MethodAccess, "external">;
	authorization_status?: "not_evaluated";
}

interface RunScriptResult {
	success: boolean;
	returnValue?: unknown;
	/** Whether the invoked handler explicitly returned a value (including null). */
	didReturnValue?: boolean;
	/** UTF-8-safe head of the serialized return value when it exceeded `outputBytes`. */
	returnValuePreview?: string;
	/** Present with `returnValuePreview`: original JSON and preview-string byte sizes. */
	returnTruncated?: ReturnPreviewInfo;
	/** Total calls skipped under dry-run (independent of preview retention). */
	skippedCalls: number;
	/** Trace entries dropped because the `traceBytes` cap was exceeded. */
	traceDropped: number;
	logs: LogEntry[];
	sdkCallTrace: SdkCallTraceEntry[];
	/** Change-capable dispatches by path; unbounded, so trace eviction cannot hide them. */
	startedSideEffects: Array<{ path: string; access: MethodAccess; count: number }>;
	/** Token scopes requested by post-role-check SDK denials during this run. */
	requiredMcpScopes: Array<"mcp:admin">;
	/** The uncaught error is the host's scope denial and no other effect could have started. */
	onlyScopeDenial?: boolean;
	/** What would lift the first access denial an SDK call hit during this run. */
	accessRemedy: AccessRemedy | null;
	sideEffectPreview: SdkCallTraceEntry[];
	error?: {
		name: string;
		message: string;
		code?: ToolErrorCode;
		retryable?: boolean;
		fix?: AccessFix;
		/** The operation that stopped the script was refused because its device is offline, which is not an issue. Telemetry only. */
		offlineRefusal?: true;
		details?: unknown;
		stack?: string;
		line?: number;
		column?: number;
	};
	durationMs: number;
	sdkCalls: number;
}

const DEFAULT_LIMITS: Required<Omit<RunLimits, "guestTimeoutMs">> = {
	memoryMb: 64,
	timeoutMs: 60_000,
	sdkCallQuota: 200,
	outputBytes: 1_048_576,
	logBytes: 65_536,
	traceBytes: 131_072,
	messageBytes: 4_194_304,
};
/**
 * Device action waits allow a 60s queue budget plus a post-claim budget of 95s
 * by default, or the action's declared `timeout_ms` maximum plus a 30s
 * completion grace (see tools/admin/device-action-wait.ts). The sandbox must
 * outlive the common case; the waiter also honors the script's own abort, so a
 * script that hits this ceiling mid-wait finalizes its device run rather than
 * leaking it.
 */
export const MAX_SCRIPT_TIMEOUT_MS = 180_000;
export const MAX_SLEEP_MS = 30_000;
const MAX_TRACE_ARGS_BYTES = 8192;
export const MAX_SCRIPT_ERROR_NAME_BYTES = 256;
export const MAX_SCRIPT_ERROR_MESSAGE_BYTES = 16_384;
export const MAX_SCRIPT_ERROR_STACK_BYTES = 32_768;

/** Runtime failures of the sandbox itself, as opposed to the script's own throw. */
type RuntimeFailureName =
	| "TimeoutError"
	| "AbortError"
	| "QuotaExceeded"
	| "OutputSizeExceeded"
	| "OutOfMemory"
	| "InvalidSleepDuration"
	| "SleepLimitExceeded"
	| "RuntimeUnavailable"
	| "ValidationError";

/**
 * A runtime failure the host determined from its own state: the deadline it
 * enforces, the quota and size counters it keeps, the isolate it disposed or
 * saw V8 dispose. Error text never decides one, because a script's own message
 * ("no memory found for this person") is arbitrary.
 */
class SandboxRuntimeFailure extends Error {
	constructor(
		readonly reason: RuntimeFailureName,
		message: string,
	) {
		super(message);
		this.name = reason;
	}
}
function jsonBytes(value: unknown): number {
	const json = JSON.stringify(value);
	return json === undefined ? 0 : Buffer.byteLength(json, "utf8");
}

function traceArgs(args: unknown[]): unknown[] {
	const redacted = redactTraceValue(args) as unknown[];
	const json = JSON.stringify(redacted);
	if (Buffer.byteLength(json, "utf8") > MAX_TRACE_ARGS_BYTES) {
		return [{ truncated: true, bytes: Buffer.byteLength(json, "utf8") }];
	}
	return JSON.parse(json) as unknown[];
}

const MAX_RETURN_PREVIEW_BYTES = 262_144;
const PREVIEW_SUFFIX = "\u2026 [truncated]";

/** Longest byte-bounded prefix of `value` that does not split a UTF-16 surrogate pair. */
function byteBoundedPrefix(value: string, maxBytes: number): string {
	if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
	let lo = 0;
	let hi = value.length;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (Buffer.byteLength(value.slice(0, mid), "utf8") <= maxBytes) lo = mid;
		else hi = mid - 1;
	}
	if (lo > 0 && lo < value.length) {
		const c = value.charCodeAt(lo - 1);
		if (c >= 0xd800 && c <= 0xdbff) lo -= 1; // don't split a surrogate pair
	}
	return value.slice(0, lo);
}

function errorFieldText(value: unknown, fallback: string): string {
	if (typeof value === "string") return value;
	if (value == null) return fallback;
	try {
		return String(value);
	} catch {
		return fallback;
	}
}

/** Bound one SDK script error field without cutting a UTF-16 surrogate pair. */
export function boundScriptErrorText(value: unknown, maxBytes: number): string {
	const text = errorFieldText(value, "");
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	const suffixBytes = Buffer.byteLength(PREVIEW_SUFFIX, "utf8");
	if (maxBytes <= suffixBytes) return byteBoundedPrefix(text, maxBytes);
	return `${byteBoundedPrefix(text, Math.max(0, maxBytes - suffixBytes))}${PREVIEW_SUFFIX}`;
}

/**
 * Build the preview for an oversized interactive return value: a UTF-8-safe
 * head of the serialized JSON (a preview the model reads to decide what to
 * query, never a value it could mistake for complete output) plus the byte
 * sizes. Only called when the serialized value already exceeds `outputBytes`.
 */
function buildReturnPreview(
	valueJson: string,
	totalBytes: number,
	maxBytes: number,
): { preview: string; info: ReturnPreviewInfo } {
	const kept = byteBoundedPrefix(
		valueJson,
		maxBytes - Buffer.byteLength(PREVIEW_SUFFIX, "utf8"),
	);
	const preview = `${kept}${PREVIEW_SUFFIX}`;
	return {
		preview,
		info: {
			total_bytes: totalBytes,
			kept_bytes: Buffer.byteLength(preview, "utf8"),
		},
	};
}

type TrustedErrorClassification = {
	fix?: AccessFix;
	code: ToolErrorCode;
	retryable?: boolean;
	offlineRefusal?: true;
};

function classifyToolUserError(error: ToolUserError): ToolErrorCode {
	const directCode = toToolErrorCode(error.code);
	if (directCode) return directCode;
	if (error.httpStatus === 403) return "PERMISSION";
	return classifyToolError({ httpStatus: error.httpStatus });
}

function classifyClientSdkActionResult(
	result: Readonly<Record<string, unknown>>,
): ToolErrorCode {
	const directCode =
		toToolErrorCode(result.error_code) ?? toToolErrorCode(result.code);
	if (directCode) return directCode;
	if (result.status === "timeout" || result.status === "timed_out") {
		return "UPSTREAM_TIMEOUT";
	}
	const httpStatus =
		typeof result.http_status === "number"
			? result.http_status
			: typeof result.httpStatus === "number"
				? result.httpStatus
				: undefined;
	if (httpStatus !== undefined) return classifyToolError({ httpStatus });
	const failedItem = Array.isArray(result.results)
		? result.results.find(
				(item): item is Record<string, unknown> =>
					item !== null &&
					typeof item === "object" &&
					!Array.isArray(item) &&
					(item as Record<string, unknown>).success === false,
			)
		: undefined;
	const message = [
		result.error,
		result.error_message,
		result.message,
		result.reason,
		failedItem?.error,
		failedItem?.error_message,
		failedItem?.message,
		failedItem?.reason,
	].find(
		(value): value is string =>
			typeof value === "string" && value.trim().length > 0,
	);
	return classifyToolError({ message });
}

/**
 * Host-minted verdicts a guest error may carry back by token. Only the host
 * mints tokens, so a script cannot forge a classification by naming its error.
 */
type HostErrorTrust = {
	classifications: ReadonlyMap<string, TrustedErrorClassification>;
	runtimeFailures: ReadonlyMap<string, RuntimeFailureName>;
};

function trustedRuntimeClassification(
	error: Record<string, unknown>,
	trust?: HostErrorTrust,
): TrustedErrorClassification | undefined {
	const token = error.classificationToken;
	return typeof token === "string"
		? trust?.classifications.get(token)
		: undefined;
}

/**
 * Classify an error the script surfaced: its uncaught throw, or a host error it
 * let propagate. Host errors keep their trusted classification; anything
 * else is a ScriptError, whatever its message says.
 *
 * `fromGuestRunner` marks an error the guest runner caught from the script's
 * default export. Every host failure that crosses into the isolate carries a
 * host token, so such an error without one is positively the script's own
 * exception: a VALIDATION failure of the supplied program. It carries no
 * `retryable` verdict: a script also throws to ask for a later attempt (data
 * not there yet, a response it could not confirm), so task retry policy keeps
 * treating its throw as it always has. Errors that reach
 * the host's own catch (setup, protocol, a module's top-level throw) are not
 * identified that way and stay unclassified.
 */
function classifyRuntimeError(
	error: unknown,
	trust: HostErrorTrust | undefined,
	fromGuestRunner: boolean,
): NonNullable<RunScriptResult["error"]> {
	const record =
		error !== null && typeof error === "object"
			? (error as Record<string, unknown>)
			: {};
	const rawName = errorFieldText(record.name, "Error");
	const rawMessage = errorFieldText(record.message, "Script execution failed");
	const message = boundScriptErrorText(
		rawMessage,
		MAX_SCRIPT_ERROR_MESSAGE_BYTES,
	);
	const classification = trustedRuntimeClassification(record, trust);
	// An untyped host failure has no retryability verdict. Its diagnostic name
	// stays available to guest catch blocks, but cannot claim a terminal runtime
	// or typed SDK failure at the result boundary.
	if (classification && classification.retryable === undefined) {
		return { name: "ScriptError", message, ...classification };
	}
	// Expected user-input errors (bad SDK args, business-rule failures) must NOT
	// leak a server-bundle stack to the client — the message already carries the
	// actionable "Invalid arguments for client.x.y: …" guidance, and the full
	// stack stays in server logs/observability. An unexpected ScriptError keeps
	// its stack (a genuine bug the developer needs to trace).
	const isExpectedUserError =
		rawName === "ClientSdkActionError" ||
		rawName === "McpScopeRequiredError" ||
		rawName === "AccessDeniedError" ||
		rawName === "ToolUserError" ||
		rawMessage === "Script must `export default` an async function" ||
		/^Invalid arguments for /.test(rawMessage);
	if (rawName === "ClientSdkActionError") {
		return {
			name: "ClientSdkActionError",
			message,
			...classification,
			...(record.details === undefined
				? {}
				: { details: safeErrorDetails(record.details) }),
		};
	}
	if (rawName === "McpScopeRequiredError") {
		return { name: "McpScopeRequiredError", message, ...classification };
	}
	if (rawName === "AccessDeniedError") {
		return { name: "AccessDeniedError", message, ...classification };
	}
	if (rawName === "ToolUserError") {
		return {
			name:
				classification?.code === "VALIDATION"
					? "ValidationError"
					: "ToolUserError",
			message,
			...classification,
		};
	}
	if (isExpectedUserError) {
		return { name: "ValidationError", message, ...classification };
	}
	// A trusted classification belongs to a host failure, never an isolate
	// runtime failure: its code is authoritative ("Memory" in copy must not
	// read as OutOfMemory).
	if (classification) {
		return {
			name: classification.code === "VALIDATION" ? "ValidationError" : rawName,
			message,
			...classification,
		};
	}

	const runtimeFailure =
		typeof record.classificationToken === "string"
			? trust?.runtimeFailures.get(record.classificationToken)
			: undefined;
	if (runtimeFailure) return runtimeFailureError({ reason: runtimeFailure, message });

	// Whatever the script itself threw. Its name and message are the script's
	// own text, so neither can make it a runtime failure: those are decided
	// from host state (see `SandboxRuntimeFailure`).
	return {
		name: "ScriptError",
		message,
		...(fromGuestRunner ? { code: "VALIDATION" as const } : {}),
		...(record.stack != null
			? {
					stack: boundScriptErrorText(
						record.stack,
						MAX_SCRIPT_ERROR_STACK_BYTES,
					),
				}
			: {}),
	};
}

/** Runtime failures that exhaust the caller's own script budget. */
const CALLER_BUDGET_FAILURES = new Set<string>([
	"TimeoutError",
	"OutOfMemory",
	"QuotaExceeded",
	"OutputSizeExceeded",
	"InvalidSleepDuration",
	"SleepLimitExceeded",
]);

/**
 * What a span or error log may record for a failed script. The names are
 * host-owned (a guest throw is always ScriptError), so they classify without
 * reading text. A ScriptError or ValidationError message is guest-authored or
 * echoes caller input and can carry source data, so only its name and code
 * survive. Exhausting the script's own budget is the caller's failure even
 * where the public code is INTERNAL.
 */
export function scriptFailureTelemetry(error: object): {
	error: object;
	kind?: "user";
} {
	const name = "name" in error ? String(error.name) : "";
	const callerScript = name === "ScriptError" || name === "ValidationError";
	return {
		error: callerScript
			? {
					name,
					code: "code" in error ? error.code : undefined,
					message: "Sandbox script failed",
				}
			: error,
		...(CALLER_BUDGET_FAILURES.has(name) ? { kind: "user" as const } : {}),
	};
}

/**
 * The issue a failed script's operation already opened, if any. A failed
 * operations.execute reports `failure_fingerprint` only when its terminal
 * write recorded the failure, so the script's tool span links to that issue
 * instead of recording the same failure a second time under its own scope.
 */
export function recordedOperationFailure(
	error: object,
): { fingerprint: string; runId?: number } | null {
	const record = error as Record<string, unknown>;
	// Only a host-raised error carries a trusted code; a script that throws its
	// own ClientSdkActionError has none and is recorded as its own failure.
	if (record.name !== "ClientSdkActionError" || typeof record.code !== "string")
		return null;
	const { run_id: runId, failure_fingerprint: fingerprint } = failedRunIdentity(
		record.details,
	);
	if (!fingerprint) return null;
	return { fingerprint, ...(runId !== undefined ? { runId } : {}) };
}

/** The public error for a runtime failure the host itself determined. */
function runtimeFailureError(
	failure: Pick<SandboxRuntimeFailure, "reason" | "message">,
): NonNullable<RunScriptResult["error"]> {
	const isCallerLimit =
		failure.reason === "QuotaExceeded" ||
		failure.reason === "OutputSizeExceeded" ||
		failure.reason === "InvalidSleepDuration" ||
		failure.reason === "SleepLimitExceeded";
	return {
		name: failure.reason,
		...(isCallerLimit || failure.reason === "ValidationError" ? { code: "VALIDATION" as const } : {}),
		...(failure.reason === "ValidationError" ? { retryable: false } : {}),
		message: boundScriptErrorText(
			failure.message,
			MAX_SCRIPT_ERROR_MESSAGE_BYTES,
		),
	};
}

function clampNumber(
	value: number | undefined,
	fallback: number,
	min: number,
	max: number,
) {
	const n = Number.isFinite(value) ? value : fallback;
	return Math.max(min, Math.min(n ?? fallback, max));
}

function clampLimits(
	limits?: RunLimits,
): Required<Omit<RunLimits, "guestTimeoutMs">> & { guestTimeoutMs?: number } {
	return {
		...(limits?.guestTimeoutMs === undefined
			? {}
			: { guestTimeoutMs: clampNumber(limits.guestTimeoutMs, 1, 1, MAX_SCRIPT_TIMEOUT_MS) }),
		memoryMb: clampNumber(
			limits?.memoryMb,
			DEFAULT_LIMITS.memoryMb,
			8,
			DEFAULT_LIMITS.memoryMb,
		),
		timeoutMs: clampNumber(
			limits?.timeoutMs,
			DEFAULT_LIMITS.timeoutMs,
			1,
			MAX_SCRIPT_TIMEOUT_MS,
		),
		sdkCallQuota: clampNumber(
			limits?.sdkCallQuota,
			DEFAULT_LIMITS.sdkCallQuota,
			1,
			DEFAULT_LIMITS.sdkCallQuota,
		),
		outputBytes: clampNumber(
			limits?.outputBytes,
			DEFAULT_LIMITS.outputBytes,
			1024,
			DEFAULT_LIMITS.outputBytes,
		),
		logBytes: clampNumber(
			limits?.logBytes,
			DEFAULT_LIMITS.logBytes,
			1024,
			DEFAULT_LIMITS.logBytes,
		),
		traceBytes: clampNumber(
			limits?.traceBytes,
			DEFAULT_LIMITS.traceBytes,
			1024,
			DEFAULT_LIMITS.traceBytes,
		),
		messageBytes: clampNumber(
			limits?.messageBytes,
			DEFAULT_LIMITS.messageBytes,
			65_536,
			DEFAULT_LIMITS.messageBytes,
		),
	};
}

export function sleepAgainstAbort(ms: number, signal: AbortSignal): Promise<void> {
	if (!Number.isFinite(ms) || !Number.isInteger(ms) || ms < 0) {
		return Promise.reject(
			new SandboxRuntimeFailure(
				"InvalidSleepDuration",
				"InvalidSleepDuration: ctx.sleep(ms) requires a non-negative integer",
			),
		);
	}
	if (ms > MAX_SLEEP_MS) {
		return Promise.reject(
			new SandboxRuntimeFailure(
				"SleepLimitExceeded",
				`SleepLimitExceeded: ctx.sleep(ms) allows at most ${MAX_SLEEP_MS}ms per call`,
			),
		);
	}
	if (signal.aborted) {
		return Promise.reject(
			signal.reason instanceof Error
				? signal.reason
				: new Error("AbortError: signal aborted"),
		);
	}
	return new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(
				signal.reason instanceof Error
					? signal.reason
					: new Error("AbortError: signal aborted"),
			);
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

type IsolatedVmRuntime = typeof import("isolated-vm");

function unwrapIsolatedVm(mod: unknown): IsolatedVmRuntime {
	const m = mod as IsolatedVmRuntime & {
		default?: IsolatedVmRuntime;
		"module.exports"?: IsolatedVmRuntime;
	};
	return m.default ?? m["module.exports"] ?? m;
}

async function loadIsolatedVm(): Promise<IsolatedVmRuntime | null> {
	// isolated-vm's native addon is ABI-bound per Node major. This repo ships a
	// single isolated-vm@7 optionalDependency and targets Node 26, so there is
	// no version branch: fail closed if the addon cannot load (e.g. the native
	// build was skipped on this platform) rather than taking down the MCP server.
	const nodeMajor = Number(process.versions.node?.split(".")[0] ?? 0);
	if (nodeMajor !== 26) return null;

	try {
		return unwrapIsolatedVm(await import("isolated-vm"));
	} catch {
		return null;
	}
}

/**
 * Thrown when a script reads a client key off `ctx`: the `(client, ctx)`
 * parameter swap otherwise surfaces as an opaque "x is not a function".
 */
const CTX_IS_NOT_CLIENT_MESSAGE =
	"This is ctx, not client — use `export default async (ctx, client) => …`";

const BARE_SCRIPT_BODY_MESSAGE = [
	"Top-level await/return is not allowed: wrap the script body in a default-exported async function.",
	"Use:",
	"export default async (ctx, client) => {",
	"  const rows = await client.entities.list();",
	"  return rows;",
	"};",
].join("\n");

/**
 * A compile diagnostic for a bare script body: top-level `await` or `return`.
 * esbuild leaves `id` empty for these, so the structured signal is the source
 * token at the diagnostic's location; the "Top-level" text only separates them
 * from `await` inside a non-async function, which points at the same token.
 */
function isBareScriptBodyDiagnostic(
	diagnostic: SourceCompileDiagnostic,
): boolean {
	const location = diagnostic.location;
	if (
		typeof location?.lineText !== "string" ||
		typeof location.column !== "number" ||
		typeof location.length !== "number"
	) {
		return false;
	}
	const token = Buffer.from(location.lineText, "utf8")
		.subarray(location.column, location.column + location.length)
		.toString("utf8");
	return (
		(token === "await" || token === "return") &&
		diagnostic.text?.startsWith("Top-level ") === true
	);
}

function guestPreamble(
	errorTokenReader: string,
	referenceErrorCheck: string,
	permissionToken: string,
	validationToken: string,
): string {
	return `
const { client, ctx, takeErrorToken: ${errorTokenReader}, isReferenceError: ${referenceErrorCheck} } = (() => {
const __referenceErrorPrototype = ReferenceError.prototype;
const __hasPrototype = Function.prototype.call.bind(Object.prototype.isPrototypeOf);
const __hostSdkDispatch = globalThis.__sdk_dispatch;
const __hostSleep = __sleep;
const __hostFail = __fail;
delete globalThis.__fail;
if (__hostSdkDispatch !== undefined) {
  try {
    globalThis.__sdk_dispatch = undefined;
    delete globalThis.__sdk_dispatch;
  } catch {}
}
const __parseJson = JSON.parse.bind(JSON);
const __trustedErrors = new WeakMap();
const __rememberTrustedError = WeakMap.prototype.set.bind(__trustedErrors);
const __readTrustedError = WeakMap.prototype.get.bind(__trustedErrors);
const __forgetTrustedError = WeakMap.prototype.delete.bind(__trustedErrors);
const __permissionToken = ${JSON.stringify(permissionToken)};
const __validationToken = ${JSON.stringify(validationToken)};
const __ctxMisuseMessage = ${JSON.stringify(CTX_IS_NOT_CLIENT_MESSAGE)};
const __manifest = __parseJson(__sdk_manifest_json);
const __namespaceMethods = __manifest?.byNamespace ?? {};
const __topLevelKeys = new Set(__manifest?.topLevel);
const __namespaceKeys = new Set(Object.keys(__namespaceMethods));
// Namespaces that EXIST in the SDK but are hidden by the current mode/tier
// (e.g. \`agents\` when running below admin). Accessing one should throw a
// structured "not available in this mode" error, not return undefined and fail
// later with the opaque "Cannot read properties of undefined (reading 'list')".
const __hiddenNamespaceKeys = new Set(
  (__manifest?.allNamespaces ?? []).filter((ns) => !__namespaceKeys.has(ns))
);

// Skip awaitable/coercion probes (\`then\`, \`toJSON\`, etc.) before they hit the
// host. Otherwise an accidental \`JSON.stringify(client.x)\` consumes quota.
function __isReservedKey(k) {
  return typeof k === 'symbol'
    || k === 'then' || k === 'catch' || k === 'finally'
    || k === 'inspect' || k === 'constructor' || k === '__proto__'
    || k === 'toJSON' || k === 'toString' || k === 'valueOf';
}

function __dispatchCall(path, orgPath) {
  return async (...args) => {
    const payload = JSON.stringify({ args, orgPath });
    const r = await __hostSdkDispatch.apply(undefined, [path, payload], { result: { promise: true, copy: true } });
    if (r === undefined) return undefined;
    const envelope = __parseJson(r);
    if (!envelope || envelope.__lobu_sdk_dispatch !== 1) {
      throw new Error('InvalidSDKDispatchEnvelope');
    }
    if (!envelope.ok) {
      const error = new Error(envelope.error?.message || 'ClientSDK call failed');
      error.name = envelope.error?.name || 'ClientSdkActionError';
      if (envelope.error?.details !== undefined) error.details = envelope.error.details;
      if (typeof envelope.error?.classificationToken === 'string') {
		__rememberTrustedError(error, envelope.error.classificationToken);
      }
      throw error;
    }
    return envelope.has_value ? envelope.value : undefined;
  };
}

// A method the SDK has but this mode or tier filters out. Calling it throws a
// structured error naming the tool that can run it; in and ownKeys still list
// only callable methods.
function __hiddenMethodThunk(path) {
  return () => {
    const readOnly = __manifest.mode === 'read';
    const error = new Error(readOnly
      ? 'MethodNotAvailable: client.' + path + ' writes or runs an external action, and this SDK mode is read-only (query_sdk). Call it from run_sdk instead; run_sdk with dry_run: true previews a write.'
      : 'MethodNotAvailable: client.' + path + ' is not available at this session\\'s access tier. Use a method search_sdk lists for this session.');
    error.name = readOnly ? 'ValidationError' : 'AccessDeniedError';
    __rememberTrustedError(error, readOnly ? __validationToken : __permissionToken);
    throw error;
  };
}

function __makeNamespaceProxy(ns, orgPath) {
  const methods = new Set(__namespaceMethods[ns] || []);
  const hidden = new Set(__manifest.hiddenByNamespace[ns] || []);
  return new Proxy({}, {
    get: (_, k) => {
      if (__isReservedKey(k)) return undefined;
      const method = String(k);
      if (methods.has(method)) return __dispatchCall(ns + '.' + method, orgPath);
      return hidden.has(method) ? __hiddenMethodThunk(ns + '.' + method) : undefined;
    },
    has: (_, k) => typeof k === 'string' && methods.has(k),
    ownKeys: () => Array.from(methods),
    getOwnPropertyDescriptor: (_, k) => typeof k === 'string' && methods.has(k)
      ? { enumerable: true, configurable: true, writable: false, value: undefined }
      : undefined,
  });
}

// A namespace known to the SDK but filtered out of THIS mode. Every method
// access returns a thunk that throws the same structured error the host would,
// so discovery (search_sdk) and runtime agree instead of the guest hitting an
// undefined property. Mirrors the client.org stub pattern above.
function __makeHiddenNamespaceProxy(ns) {
  const err = () => {
    throw new Error('NamespaceNotAvailable: the \\'' + ns + '\\' namespace is not available in this SDK mode (read-only or restricted tier). Re-run with a session that has the required access, or use a namespace listed by search_sdk in this mode.');
  };
  return new Proxy({}, {
    get: (_, k) => __isReservedKey(k) ? undefined : err,
    has: () => true,
    ownKeys: () => [],
    getOwnPropertyDescriptor: () => undefined,
  });
}

function __makeClient(orgPath) {
  const allKeys = new Set([...__topLevelKeys, ...__namespaceKeys, ...__hiddenNamespaceKeys]);
  return new Proxy({}, {
    get(_, key) {
      if (__isReservedKey(key)) return undefined;
      const k = String(key);
      // client.org is advertised by search_sdk with a "Throws
      // CrossOrgAccessDenied on scoped/PAT endpoints" note. When cross-org is
      // unavailable the manifest omits it from __topLevelKeys -- but returning
      // undefined makes client.org('x') fail with the opaque
      // "client.org is not a function", contradicting the docs. Return a stub
      // that throws the SAME structured error the host path raises, so
      // discovery and runtime agree. (This block lives inside a template
      // literal; keep it free of backticks and dollar-brace sequences.)
      if (k === 'org') return __topLevelKeys.has('org')
        ? (slug) => __makeClient([...orgPath, String(slug)])
        : () => {
          const error = new Error('CrossOrgAccessDenied: cross-org access is not available on this connection. If the same identity already has access to the target workspace, invoke there directly via /mcp/{slug} (CLI: --context <context> --org <slug>) and use client directly. For cross-org calls, use the unscoped /mcp endpoint with an OAuth session authorized for the target workspace.');
          error.name = 'CrossOrgAccessDenied';
          __rememberTrustedError(error, __permissionToken);
          throw error;
        };
      if (__topLevelKeys.has(k)) return __dispatchCall(k, orgPath);
      if (__namespaceKeys.has(k)) return __makeNamespaceProxy(k, orgPath);
      if (__hiddenNamespaceKeys.has(k)) return __makeHiddenNamespaceProxy(k);
      return undefined;
    },
    has: (_, k) => typeof k === 'string' && allKeys.has(k),
    ownKeys: () => Array.from(allKeys),
    getOwnPropertyDescriptor: (_, k) => typeof k === 'string' && allKeys.has(k)
      ? { enumerable: true, configurable: true, writable: false, value: undefined }
      : undefined,
  });
}

// Context data can share SDK names (e.g. reaction entities). Only missing
// SDK keys indicate mistaken parameter order.
function __makeCtx(values) {
  const frozen = Object.freeze(values);
  if (!__manifest) return frozen;
  return new Proxy(frozen, {
    get(target, key) {
      if (__isReservedKey(key) || key in target) return target[key];
      const k = String(key);
      if (k === 'org' || __topLevelKeys.has(k) || __namespaceKeys.has(k) || __hiddenNamespaceKeys.has(k)) {
        const error = new Error(__ctxMisuseMessage);
        error.name = 'ValidationError';
        __rememberTrustedError(error, __validationToken);
        throw error;
      }
      return undefined;
    },
  });
}

return {
  client: __manifest ? __makeClient([]) : undefined,
  ctx: __makeCtx({
    ...__parseJson(__ctx_json),
    fail: (message) => {
      const text = typeof message === 'string' ? message : 'ctx.fail(message) requires a string';
      __hostFail.applySync(undefined, [text.slice(0, ${MAX_SCRIPT_ERROR_MESSAGE_BYTES})]);
      throw new Error('Script terminated by ctx.fail');
    },
    sleep: async (ms) => {
      const result = await __hostSleep.apply(undefined, [ms], { result: { promise: true, copy: true } });
      if (result) {
        const envelope = __parseJson(result);
        const error = new Error(envelope.error.message);
        error.name = envelope.error.name;
        if (typeof envelope.error.classificationToken === 'string') {
          __rememberTrustedError(error, envelope.error.classificationToken);
        }
        throw error;
      }
    },
  }),
  isReferenceError(error) {
    try { return __hasPrototype(__referenceErrorPrototype, error); } catch { return false; }
  },
  takeErrorToken(error) {
    const trusted = __readTrustedError(error);
    __forgetTrustedError(error);
	return trusted;
  },
};
})();

let __console_enabled = true;
function __emitConsole(level, args) {
  if (!__console_enabled) return;
  try {
    const accepted = __console_call.applySync(undefined, [level, args.map(String).join(' ')]);
    if (accepted === false) __console_enabled = false;
  } catch (e) {}
}
const console = {
  log: (...a) => __emitConsole('log', a),
  warn: (...a) => __emitConsole('warn', a),
  error: (...a) => __emitConsole('error', a),
};

const module = { exports: {} };
const exports = module.exports;
`;
}

function guestRunner(errorTokenReader: string, referenceErrorCheck: string): string {
	return `
(async () => {
  try {
  const __entry = module.exports.default
    ?? (typeof module.exports === 'function' ? module.exports : null);
  if (typeof __entry !== 'function') {
    throw new Error('Script must \`export default\` an async function');
  }
  const __extra = JSON.parse(__extra_args_json);
  const __result = await __entry(ctx, client, ...__extra);
    return JSON.stringify({
      __lobu_script_result: 1,
      ok: true,
	  has_value: __result !== undefined,
      value: __result === undefined ? null : __result,
    });
  } catch (error) {
    // Public wrappers omit console logs. Put fixed conditional help in the
    // existing message field, never matching customer text or exposing logs.
    let __delayGuidance = '';
    try {
      if (${referenceErrorCheck}(error)) {
        __delayGuidance = 'If this script needs a delay, use await ctx.sleep(ms) (0-30000ms, abort-aware). Node/browser timers such as setTimeout are unavailable. ';
      }
    } catch {}
	const __safeErrorField = (key, fallback) => {
	  try {
		const value = error?.[key];
		if (typeof value === 'string') return value;
		if (value == null) return fallback;
		try { return String(value); } catch { return fallback; }
	  } catch { return fallback; }
	};
	const __safeErrorDetails = () => {
	  try {
		if (error?.details === undefined) return undefined;
		return JSON.parse(JSON.stringify(error.details));
	  } catch { return undefined; }
	};
	const __safeThrownValue = () => {
	  try { return String(error); } catch { return 'Unknown error'; }
	};
	const __details = __safeErrorDetails();
	const __classificationToken = ${errorTokenReader}(error);
    return JSON.stringify({
      __lobu_script_result: 1,
      ok: false,
      error: {
		name: __safeErrorField('name', 'Error'),
		message: __delayGuidance + __safeErrorField('message', __safeThrownValue()),
		stack: __safeErrorField('stack', undefined),
		...(__details === undefined ? {} : { details: __details }),
		...(__classificationToken === undefined
		  ? {}
		  : { classificationToken: __classificationToken }),
      },
    });
  }
})()
`;
}

// Read a named export instead of invoking the handler — the module top-level
// runs (constructing exports), then we serialize the requested export. `__name`
// is host-injected via jail, never interpolated into source.
const EXTRACT_RUNNER = `
(async () => {
  const __v = module.exports[__extract_name];
  if (__extract_name === 'default') {
    return typeof __v === 'function' ? '{"__valid":true}' : null;
  }
  return __v === undefined || __v === null ? null : JSON.stringify(__v);
})()
`;

/**
 * Compiled-output memo, keyed by a hash of the source text. Insertion-ordered
 * `Map` used as an LRU: a hit re-inserts, an overflow evicts the oldest key.
 *
 * Bounded by bytes as well as by entries, because an entry is a whole bundle:
 * ~1 KB for an import-free script but ~530 KB for one importing `npm:zod`
 * (measured), so an entry-only cap would let 256 heavy scripts pin >100 MB.
 */
const compiledSourceCache = new Map<string, { code: string; bytes: number }>();
const COMPILED_SOURCE_CACHE_MAX_ENTRIES = 256;
const COMPILED_SOURCE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
let compiledSourceCacheBytes = 0;

export async function runScript(
	options: RunScriptOptions,
): Promise<RunScriptResult> {
	const started = Date.now();
	const limits = clampLimits(options.limits);
	const sdkMode: SDKMode = options.sdkMode ?? "full";
	const allowCrossOrg = options.allowCrossOrg ?? false;
	const manifest = options.sdk === null ? null : enumerateSDKManifest(sdkMode, {
		allowCrossOrg,
		maxAccessLevel: options.maxAccessLevel,
	});

	// Host-side mirror of the manifest's dispatchable paths. `__sdk_dispatch` is a
	// guest-visible global, so a malicious script can call it with an un-manifested
	// method directly — the guest-side Proxy filter is the friendly path, this is
	// the security backstop. `org` is a guest-side construct (re-walks `orgPath`),
	// never a dispatch path, so it isn't in this set.
	const allowedDispatchPaths = new Set<string>(manifest ? ["log", "query"] : []);
	for (const [ns, methods] of Object.entries(manifest?.byNamespace ?? {})) {
		for (const method of methods) allowedDispatchPaths.add(`${ns}.${method}`);
	}
	const FORBIDDEN_ORG_SLUGS = new Set([
		"__proto__",
		"constructor",
		"prototype",
	]);

	// One budget includes runtime loading, compilation, guest work, and SDK calls.
	// The signal releases opted-in handlers; it cannot roll back committed effects.
	const deadline = started + limits.timeoutMs;
	const timeoutMessage = `TimeoutError: script exceeded ${limits.timeoutMs}ms wall-clock budget`;
	const abortController = new AbortController();
	let baseSdk: ClientSDK | null;
	let finished = false;
	const logs: LogEntry[] = [];
	const sdkCallTrace: SdkCallTraceEntry[] = [];
	const sideEffectPreview: SdkCallTraceEntry[] = [];
	/**
	 * Change-capable dispatches by path, kept outside the byte-capped trace so a
	 * long run's early writes survive its oldest-first eviction.
	 */
	const startedSideEffects = new Map<string, { access: MethodAccess; count: number }>();
	const requiredMcpScopes = new Set<"mcp:admin">();
	let scopeDenialToken: string | undefined;
	let possibleEffects = 0;
	let accessRemedy: AccessRemedy | null = null;
	const trustedErrorClassifications = new Map<
		string,
		TrustedErrorClassification
	>();
	const trustErrorClassification = (
		code: ToolErrorCode,
		includeRetryability = true,
		fix?: AccessFix | null,
		offlineRefusal = false,
	): string => {
		const token = randomUUID();
		trustedErrorClassifications.set(token, {
			code,
			...(fix ? { fix } : {}),
			...(includeRetryability ? { retryable: isRetryable(code) } : {}),
			...(offlineRefusal ? { offlineRefusal: true as const } : {}),
		});
		return token;
	};
	const trustedRuntimeFailures = new Map<string, RuntimeFailureName>();
	const trustRuntimeFailure = (reason: RuntimeFailureName): string => {
		const token = randomUUID();
		trustedRuntimeFailures.set(token, reason);
		return token;
	};
	const hostErrorTrust: HostErrorTrust = {
		classifications: trustedErrorClassifications,
		runtimeFailures: trustedRuntimeFailures,
	};
	let sdkCalls = 0;
	// Total calls skipped under dry-run, independent of preview retention so a
	// truncated preview never undercounts the dry-run surface.
	let skippedCalls = 0;
	// Captured console budget. Messages past it are dropped, never a failure.
	let logBytesUsed = 0;
	let logFull = false;
	// Terminal bridge failures dispose the isolate so the guest cannot keep
	// crossing traffic after a message, call, or log budget is exhausted.
	// Hoisted because `isolate` is assigned inside the try block below.
	let isolate: import("isolated-vm").Isolate | null = null;
	// Meaningful only once `terminated` is set.
	const terminalState: { name: RuntimeFailureName; message: string } = {
		name: "AbortError",
		message: "",
	};
	let terminated = false;

	const quotaMessage = `QuotaExceeded: SDK call quota of ${limits.sdkCallQuota} reached`;
	const oversizeMessage = `OutputSizeExceeded: a single bridge message exceeded ${limits.messageBytes} bytes (SDK call payload/result or return value)`;
	const consoleFloodMessage = `OutputSizeExceeded: console output continued after the ${limits.logBytes}-byte log cap`;
	const outOfMemoryMessage = `OutOfMemory: script exceeded the ${limits.memoryMb} MB isolate memory limit`;
	const terminalEnvelope = () =>
		terminated
			? JSON.stringify({
					__lobu_sdk_dispatch: 1,
					ok: false,
					error: {
						name: terminalState.name,
						message: terminalState.message,
					},
				})
			: null;

	/**
	 * Terminal failure: the guest sent an oversized single message, exhausted
	 * call quota, outlived its deadline, was cancelled, or bypassed a saturated
	 * console bridge. A thrown error would
	 * not help — the guest can catch it and loop, and every loop iteration still
	 * crosses a payload. Disposing the isolate makes the failure uncatchable.
	 */
	function terminateRun(name: RuntimeFailureName, message: string): void {
		if (terminated) return;
		terminalState.name = name;
		terminalState.message = name === "TimeoutError" ? withTimeoutContext(message) : message;
		terminated = true;
		abortController.abort(terminalError());
		try {
			if (isolate && !isolate.isDisposed) {
				// A guest parked on `await __sdk_dispatch` is NOT executing, so
				// terminateExecution() no-ops there. Disposing the isolate rejects
				// the pending run instead — the only way to stop a guest that
				// would otherwise keep crossing payloads until the wall-clock
				// timeout.
				isolate.dispose();
			}
		} catch {
			// Isolate already finished; the terminal state carries the failure.
		}
	}

	function withTimeoutContext(message: string): string {
		let context: string | null = null;
		try {
			context = options.describeTimeout?.() ?? null;
		} catch {
			// A diagnostic must never replace the failure it describes.
		}
		return context ? `${message}. ${context}` : message;
	}

	function terminalError(): SandboxRuntimeFailure {
		return new SandboxRuntimeFailure(terminalState.name, terminalState.message);
	}

	function assertActive(): void {
		if (!finished && !terminated && Date.now() >= deadline) {
			terminateRun("TimeoutError", timeoutMessage);
		}
		if (terminated) throw terminalError();
		if (finished) throw abortController.signal.reason;
	}

	const onCallerAbort = () => {
		const reason = options.abortSignal?.reason;
		terminateRun(
			reason instanceof Error && reason.name === "TimeoutError" ? "TimeoutError" : "AbortError",
			reason instanceof Error ? reason.message : "Script execution cancelled",
		);
	};
	const abortTimer = setTimeout(
		() => terminateRun("TimeoutError", timeoutMessage),
		Math.max(0, deadline - Date.now()),
	);
	// Armed when the guest starts running; see `RunLimits.guestTimeoutMs`.
	let guestDeadline = Number.POSITIVE_INFINITY;
	let guestTimer: ReturnType<typeof setTimeout> | undefined;
	const guestTimeoutMessage = `TimeoutError: script exceeded its ${limits.guestTimeoutMs}ms execution budget`;
	options.abortSignal?.addEventListener("abort", onCallerAbort, { once: true });
	if (options.abortSignal?.aborted) onCallerAbort();

	function finishRun(): void {
		finished = true;
		clearTimeout(abortTimer);
		clearTimeout(guestTimer);
		options.abortSignal?.removeEventListener("abort", onCallerAbort);
		// Close the host scope on success too: detached guest promises must not
		// dispatch later, and abort-aware handlers must release their resources.
		abortController.abort(Object.assign(new Error("Script execution finished"), { name: "AbortError" }));
		if (isolate && !isolate.isDisposed) isolate.dispose();
	}

	/** True when the single message fits the per-message cap; otherwise the run is terminated. */
	function guardMessage(json: string): boolean {
		if (Buffer.byteLength(json, "utf8") <= limits.messageBytes) return true;
		terminateRun("OutputSizeExceeded", oversizeMessage);
		return false;
	}

	/**
	 * Bounded trace appender: keeps a strict serialized-byte budget on a trace
	 * array by dropping the OLDEST entries (failures are at the tail) and
	 * counting what it drops. Brackets and commas are included so the retained
	 * array can never serialize beyond the budget. A single entry that does not
	 * fit even alone is dropped and counted.
	 */
	function makeTraceAppender(budget: number) {
		let used = 2; // JSON array brackets
		let dropped = 0;
		return {
			dropped: () => dropped,
			append(target: SdkCallTraceEntry[], entry: SdkCallTraceEntry): void {
				const entryBytes = jsonBytes(entry);
				if (entryBytes + 2 > budget) {
					dropped++;
					return;
				}
				target.push(entry);
				used += entryBytes + (target.length > 1 ? 1 : 0); // comma
				while (used > budget && target.length > 0) {
					const removed = target.shift()!;
					used -= jsonBytes(removed) + (target.length > 0 ? 1 : 0);
					dropped++;
				}
			},
		};
	}
	const appendTrace = makeTraceAppender(limits.traceBytes);
	const appendPreview = makeTraceAppender(limits.traceBytes);

	// Never reject a host Reference promise across a disposed isolate. Preserve
	// typed SDK errors in envelopes, including failures during workspace lookup.
	// A statement Postgres stopped at its cap reaches the script as the same
	// retryable timeout the MCP and REST boundaries answer with.
	function sdkErrorEnvelope(thrown: unknown, path?: string): string | null {
		if (terminated) return terminalEnvelope();
		const error = asReadTimeout(thrown);
		accessRemedy ??= accessRemedyOf(error);
		if (error instanceof SandboxRuntimeFailure) {
			const json = JSON.stringify({
				__lobu_sdk_dispatch: 1,
				ok: false,
				error: {
					name: error.reason,
					message: error.message,
					classificationToken: trustRuntimeFailure(error.reason),
				},
			});
			return guardMessage(json) ? json : terminalEnvelope();
		}
		if (error instanceof McpScopeRequiredError) {
			requiredMcpScopes.add(error.requiredScope);
			const classificationToken = trustErrorClassification("PERMISSION");
			if (path && METHOD_METADATA[path]?.access !== "read") {
				scopeDenialToken = classificationToken;
			}
			const json = JSON.stringify({
				__lobu_sdk_dispatch: 1,
				ok: false,
				error: {
					name: error.name,
					message: error.message,
					classificationToken,
				},
			});
			return guardMessage(json) ? json : terminalEnvelope();
		}
		// A role or scope gate, or a `client.org()` target outside the caller's
		// reach, refused the call: a permission denial, never retryable, whatever
		// its rendered guidance says.
		if (error instanceof AccessDeniedError || error instanceof CrossOrgAccessDenied) {
			const json = JSON.stringify({
				__lobu_sdk_dispatch: 1,
				ok: false,
				error: {
					name: error.name,
					message: error.message,
					classificationToken: trustErrorClassification("PERMISSION"),
				},
			});
			return guardMessage(json) ? json : terminalEnvelope();
		}
		if (error instanceof ClientSdkActionError) {
			const code = classifyClientSdkActionResult(error.result);
			const json = JSON.stringify({
				__lobu_sdk_dispatch: 1,
				ok: false,
				error: {
					name: error.name,
					message: error.message,
					details: safeErrorDetails(error.result),
					classificationToken: trustErrorClassification(
						code,
						true,
						path === "operations.execute" ? accessFixOf(error.result.fix) : null,
						error.result.offline_refusal === true,
					),
				},
			});
			return guardMessage(json) ? json : terminalEnvelope();
		}
		if (error instanceof ToolUserError) {
			const code = classifyToolUserError(error);
			const json = JSON.stringify({
				__lobu_sdk_dispatch: 1,
				ok: false,
				error: {
					name: error.name,
					message: error.message,
					// A script that catches the failure branches on these (e.g.
					// `mismatched_fields` on PRECONDITION_FAILED), not on prose.
					...(error.details === undefined
						? {}
						: { details: safeErrorDetails(error.details) }),
					classificationToken: trustErrorClassification(code),
				},
			});
			return guardMessage(json) ? json : terminalEnvelope();
		}
		if (isToolError(error)) {
			const json = JSON.stringify({
				__lobu_sdk_dispatch: 1,
				ok: false,
				error: {
					name: error.name,
					message: error.message,
					classificationToken:
						trustErrorClassification(error.code),
				},
			});
			return guardMessage(json) ? json : terminalEnvelope();
		}
		// Classification belongs at the script-result boundary: guest catch blocks
		// still need the host error's name and diagnostic message. An untyped
		// host failure is still the host's, so it carries a trusted INTERNAL
		// token: only an error without any host token is the script's own.
		// It has no typed retryability verdict; keep the existing task retries.
		const failure = {
			name: boundScriptErrorText(error instanceof Error ? error.name : "Error", MAX_SCRIPT_ERROR_NAME_BYTES),
			message: boundScriptErrorText(
				error instanceof Error ? error.message : errorFieldText(error, "Script execution failed"),
				MAX_SCRIPT_ERROR_MESSAGE_BYTES,
			),
			classificationToken: trustErrorClassification("INTERNAL", false),
		};
		const json = JSON.stringify({ __lobu_sdk_dispatch: 1, ok: false, error: failure });
		return guardMessage(json) ? json : terminalEnvelope();
	}

	let ivm: IsolatedVmRuntime | null = null;
	let compiled: string;
	let SourceCompileErrorClass:
		| typeof import("../utils/compiler-core").SourceCompileError
		| undefined;
	try {
		assertActive();
		baseSdk = typeof options.sdk === "function" ? options.sdk(abortController.signal) : options.sdk;
		ivm = await raceAbort(loadIsolatedVm(), abortController.signal);
		assertActive();
		if (!ivm) {
			throw new SandboxRuntimeFailure(
				"RuntimeUnavailable",
				"isolated-vm is not installed for this platform. Install with `bun install` on Node 26 (prebuilt binaries are available for supported platforms; otherwise python3 + build-essential is required).",
			);
		}
		// Deferred: `compiler-core` pulls in esbuild and resolves the connector
		// SDK entry at module scope, neither of which a run-free process needs.
		const {
			compileSource,
			computeCodeHash,
			ISOLATE_LANE_BUILD_OPTIONS,
			SourceCompileError,
		} = await raceAbort(import("../utils/compiler-core"), abortController.signal);
		assertActive();
		SourceCompileErrorClass = SourceCompileError;
		// Compilation is `mkdtemp` + `writeFile` + a full esbuild bundle + read
		// back — filesystem I/O and a bundler per call. Measured locally, a cold
		// `runScript` costs 6–25ms end to end where a memo hit costs ~3ms, so
		// compilation, not the isolate, is the bulk of a short run. That was
		// affordable while the only callers were automation reactions (once per
		// window) and `sdk_run` (once per agent turn); anything that runs per
		// entity write would pay it on every write.
		//
		// Source text is the whole compile input, so its hash is a total cache
		// key. Process-local by design: this memoizes a pure function, it does
		// not hold shared state, so replicas diverging is not a correctness
		// concern (cf. AGENTS.md on Postgres-mediated state).
		const cacheKey = computeCodeHash(options.source);
		const cached = compiledSourceCache.get(cacheKey);
		if (cached !== undefined) {
			// Refresh LRU recency.
			compiledSourceCache.delete(cacheKey);
			compiledSourceCache.set(cacheKey, cached);
			compiled = cached.code;
		} else {
			const result = await raceAbort(compileSource(options.source, {
				tmpPrefix: ".execute-compile-",
				label: "ExecuteCompiler",
				buildOptions: ISOLATE_LANE_BUILD_OPTIONS,
			}), abortController.signal);
			assertActive();
			compiled = result.compiledCode;
			const bytes = Buffer.byteLength(compiled, "utf8");
			// Two concurrent runs of one new source both compile and both land
			// here; without discounting the entry the loser already stored, the
			// byte counter would over-count permanently and eventually evict on
			// every insert.
			compiledSourceCacheBytes -=
				compiledSourceCache.get(cacheKey)?.bytes ?? 0;
			compiledSourceCache.set(cacheKey, { code: compiled, bytes });
			compiledSourceCacheBytes += bytes;
			while (
				compiledSourceCache.size > COMPILED_SOURCE_CACHE_MAX_ENTRIES ||
				compiledSourceCacheBytes > COMPILED_SOURCE_CACHE_MAX_BYTES
			) {
				const oldest = compiledSourceCache.entries().next();
				if (oldest.done) break;
				compiledSourceCache.delete(oldest.value[0]);
				compiledSourceCacheBytes -= oldest.value[1].bytes;
			}
		}
	} catch (caught) {
		const err = terminated ? terminalError() : caught;
		finishRun();
		const isSourceCompileFailure =
			SourceCompileErrorClass !== undefined &&
			err instanceof SourceCompileErrorClass;
		const bareBody = isSourceCompileFailure
			? err.diagnostics.find(isBareScriptBodyDiagnostic)
			: undefined;
		const loc = isSourceCompileFailure
			? (bareBody ?? err.diagnostics[0])?.location
			: undefined;
		const message = boundScriptErrorText(
			bareBody
				? BARE_SCRIPT_BODY_MESSAGE
				: err instanceof Error
					? err.message
					: err,
			MAX_SCRIPT_ERROR_MESSAGE_BYTES,
		);
		return {
			success: false,
			logs,
			error: err instanceof SandboxRuntimeFailure
				? runtimeFailureError(err)
				: {
				name: isSourceCompileFailure ? "ValidationError" : "CompileError",
				message,
				code: isSourceCompileFailure ? "VALIDATION" : "INTERNAL",
				retryable: false,
				line: loc?.line,
				column: loc?.column,
			},
			durationMs: Date.now() - started,
			sdkCalls: 0,
			skippedCalls: 0,
			traceDropped: 0,
			sdkCallTrace,
			startedSideEffects: [...startedSideEffects.entries()].map(
				([path, { access, count }]) => ({ path, access, count }),
			),
			requiredMcpScopes: [...requiredMcpScopes],
			accessRemedy,
			sideEffectPreview,
		};
	}

	try {
		assertActive();
		isolate = new ivm.Isolate({ memoryLimit: limits.memoryMb });
		const context = await isolate.createContext();
		const jail = context.global;
		await jail.set("global", jail.derefInto());

		if (baseSdk !== null) {
			const sdk = baseSdk;
			await jail.set("__sdk_dispatch", new ivm.Reference(async (path: string, payloadJson: string) => {
				try {
					assertActive();
					sdkCalls++;
					// Count before the first await: even a parallel call still
					// resolving its workspace can go on to mutate it. The denied
					// call itself counts once. Keep the public dispatch tally intact.
					if (METHOD_METADATA[path]?.access !== "read") possibleEffects++;
					if (sdkCalls > limits.sdkCallQuota) {
						// Quota exhaustion is terminal (uncatchable) so a guest cannot
						// catch the error and keep crossing payloads.
						terminateRun("QuotaExceeded", quotaMessage);
						return terminalEnvelope();
					}
					if (!guardMessage(payloadJson)) {
						return terminalEnvelope();
					}

					const { args, orgPath } = JSON.parse(payloadJson) as {
						args: unknown[];
						orgPath: string[];
					};

					// Re-enforce the manifest on the host: reject any method the manifest
					// wouldn't advertise, regardless of run mode (dry-run only skips writes
					// for the modes that have it — it is not an authorization gate).
					if (!allowedDispatchPaths.has(path)) {
						throw new Error(`Unknown SDK method: '${path}'`);
					}
					// Cross-org access is gated here too, not just by the manifest omitting
					// `org` from `topLevel`.
					if (!allowCrossOrg && orgPath.length > 0) {
						throw new CrossOrgAccessDenied(
							"CrossOrgAccessDenied: cross-org access is not available here.",
						);
					}

					let target: ClientSDK = sdk;
					for (const slug of orgPath) {
						if (
							typeof slug !== "string" ||
							FORBIDDEN_ORG_SLUGS.has(slug) ||
							!Object.hasOwn(target, "org")
						) {
							throw new Error(`Invalid org slug: '${String(slug)}'`);
						}
						target = await raceAbort(target.org(slug), abortController.signal);
						assertActive();
					}
					if (orgPath.length === 0) {
						target = await raceAbort(clientForRootCall(target, path), abortController.signal);
						assertActive();
					}

					// Set only when a real method dispatches: `log` and dry-run skips
					// did no work in the target workspace.
					let dispatched = false;
					const dispatchPromise: Promise<unknown> = (async () => {
						assertActive();
						if (path === "log") {
							target.log(
								args[0] as string,
								args[1] as Record<string, unknown> | undefined,
							);
							appendTrace.append(sdkCallTrace, {
								path,
								orgPath,
								access: METHOD_METADATA[path]?.access ?? "unknown",
								args: traceArgs(args),
								skipped: false,
							});
							return undefined;
						}
						if (path === "query") {
							appendTrace.append(sdkCallTrace, {
								path,
								orgPath,
								access: METHOD_METADATA[path]?.access ?? "unknown",
								args: traceArgs(args),
								skipped: false,
							});
							dispatched = true;
							return target.query(args[0] as string, args[1] as Parameters<ClientSDK["query"]>[1]);
						}
						const [ns, method] = path.split(".");
						// `__sdk_dispatch` is a guest-visible global, so a malicious script
						// could call it directly with an inherited path like `entities.constructor`.
						// Restrict to own enumerable namespaces and own methods; the guest-side
						// manifest filter is the friendly path, this is the security backstop.
						if (!ns || !method || !Object.hasOwn(target, ns)) {
							throw new Error(`Unknown SDK namespace: '${ns}'`);
						}
						const namespace = (
							target as unknown as Record<
								string,
								Record<string, (...a: unknown[]) => unknown>
							>
						)[ns];
						if (
							!namespace ||
							typeof namespace !== "object" ||
							!Object.hasOwn(namespace, method) ||
							typeof namespace[method] !== "function"
						) {
							throw new Error(`Unknown SDK method: '${path}'`);
						}
						const access = METHOD_METADATA[path]?.access ?? "unknown";
						// Belt-and-suspenders: in read mode the guest-side manifest already
						// drops non-read methods, but enforce it here too so a future
						// namespace refactor (e.g. class instances) can't silently re-expose
						// the write surface to a read-only script.
						if (sdkMode === "read" && access !== "read") {
							throw new Error(
								`Forbidden: SDK method '${path}' is not allowed in read mode`,
							);
						}
						const trace: SdkCallTraceEntry = {
							path,
							orgPath,
							access,
							args: traceArgs(args),
							skipped: isSkippedUnderDryRun({
								dryRun: options.dryRun,
								dryRunDispatchPaths: options.dryRunDispatchPaths,
								access,
								path,
							}),
						};
						// Skipped (dry-run) calls live only in `side_effect_preview`;
						// dispatched calls only in `sdk_call_trace` — no double shipping.
						if (trace.skipped) {
							const preflight = getSdkPreflight(namespace[method]);
							if (!preflight) throw new Error(`Missing SDK preflight adapter: '${path}'`);
							const result = await preflight(...args);
							assertActive();
							const preview = {
								...trace,
								args: traceArgs(result.args),
								required_access: result.required_access,
								authorization_status: result.authorization_status,
							};
							skippedCalls++;
							appendPreview.append(sideEffectPreview, preview);
							return { dry_run: true, skipped_call: path, access };
						}
						assertActive();
						// Count change-capable dispatches separately from the trace. The
						// trace is a byte-capped ring that evicts OLDEST entries, so a
						// long run's early writes disappear from it — exactly the runs
						// most likely to time out. This tally is unbounded (one small
						// entry per distinct path, no arguments) so the public
						// started-side-effect summary cannot silently lose them.
						if (access === "write" || access === "external" || access === "admin") {
							startedSideEffects.set(path, {
								access,
								count: (startedSideEffects.get(path)?.count ?? 0) + 1,
							});
						}
						appendTrace.append(sdkCallTrace, trace);
						dispatched = true;
						const call = () => {
							assertActive();
							return Promise.resolve(namespace[method](...args));
						};
						// An Automation acts only in its own workspace, so a call
						// through `client.org(...)` (or the sole-grant selection
						// standing in for it) stays unattributed.
						return target === sdk
							? runAsClientActor(target, args[0], call)
							: call();
					})();

					const result = await raceAbort(dispatchPromise, abortController.signal);
					assertActive();
					if (dispatched) {
						recordWorkspaceSdkCall(target, path);
						options.onSdkResult?.(path, result);
					}
					const json = JSON.stringify({
						__lobu_sdk_dispatch: 1,
						ok: true,
						has_value: result !== undefined,
						...(result === undefined ? {} : { value: result }),
					});
					return guardMessage(json) ? json : terminalEnvelope();
				} catch (error) {
					return sdkErrorEnvelope(await withGrantedWorkspaceTargets(error), path);
				}
			}));
		}

		await jail.set(
			"__console_call",
			new ivm.Reference((level: "log" | "warn" | "error", message: string) => {
				// A single pathological message crosses the whole string; terminate.
				if (!guardMessage(message)) return false;
				if (logFull) {
					// The normal guest console disables itself on the first false return.
					// Reaching the host again means the script bypassed that latch.
					terminateRun("OutputSizeExceeded", consoleFloodMessage);
					return false;
				}
				const bytes = Buffer.byteLength(message, "utf8");
				if (logBytesUsed + bytes > limits.logBytes) {
					logFull = true;
					logs.push({
						level: "warn",
						message: `[console output truncated: exceeded ${limits.logBytes} bytes]`,
						ts: Date.now(),
					});
					return false;
				}
				logBytesUsed += bytes;
				logs.push({ level, message, ts: Date.now() });
				return true;
			}),
		);

		await jail.set(
			"__sleep",
			new ivm.Reference(async (ms: number) => {
				try {
					assertActive();
					await sleepAgainstAbort(ms, abortController.signal);
					return null;
				} catch (error) {
					return sdkErrorEnvelope(error);
				}
			}),
		);

		await jail.set(
			"__fail",
			new ivm.Reference((message: string) => {
				assertActive();
				terminateRun("ValidationError", boundScriptErrorText(message, MAX_SCRIPT_ERROR_MESSAGE_BYTES));
			}),
		);

		await jail.set("__ctx_json", JSON.stringify(options.context ?? {}));
		await jail.set(
			"__extra_args_json",
			JSON.stringify(options.extraArgs ?? []),
		);
		await jail.set("__sdk_manifest_json", JSON.stringify(manifest));
		if (options.extractExport) {
			await jail.set("__extract_name", options.extractExport);
		}

		const errorTokenReader = `__lobu_take_error_token_${randomUUID().replaceAll("-", "")}`;
		const referenceErrorCheck = `__lobu_is_reference_error_${randomUUID().replaceAll("-", "")}`;
		const script = await isolate.compileScript(
			`${guestPreamble(errorTokenReader, referenceErrorCheck, trustErrorClassification("PERMISSION"), trustErrorClassification("VALIDATION"))}\n${compiled}\n${options.extractExport ? EXTRACT_RUNNER : guestRunner(errorTokenReader, referenceErrorCheck)}`,
		).catch((error: unknown) => {
			// Outside an ESM package, esbuild accepts a bare return as CommonJS.
			// V8 rejects it at compilation and exposes no diagnostic code beyond
			// SyntaxError. Match only here, before any guest code can throw one.
			if (error instanceof SyntaxError && error.message.startsWith("Illegal return statement")) {
				throw Object.assign(new Error(BARE_SCRIPT_BODY_MESSAGE), {
					classificationToken: trustErrorClassification("VALIDATION"),
				});
			}
			throw error;
		});
		assertActive();
		if (limits.guestTimeoutMs !== undefined) {
			guestDeadline = Date.now() + limits.guestTimeoutMs;
			guestTimer = setTimeout(
				() => terminateRun("TimeoutError", guestTimeoutMessage),
				limits.guestTimeoutMs,
			);
		}
		const returnJson = await raceAbort(
			script.run(context, {
				timeout: Math.max(1, Math.min(deadline, guestDeadline) - Date.now()),
				promise: true,
				copy: true,
			}) as Promise<string | null>,
			abortController.signal,
		);
		assertActive();
		if (returnJson) {
			const envelopeBytes = Buffer.byteLength(returnJson, "utf8");
			// `extractExport` reads a JSON Schema; a partially-cut schema would
			// parse as a valid-but-wrong contract, so that path keeps hard-fail.
			if (options.extractExport && envelopeBytes > limits.outputBytes) {
				throw new SandboxRuntimeFailure(
					"OutputSizeExceeded",
					`OutputSizeExceeded: extracted export exceeded ${limits.outputBytes} bytes`,
				);
			}
			// An interactive return crosses the whole envelope to the host before
			// previewing, so bound that copy BEFORE parsing: a huge return can
			// otherwise force an arbitrarily large host JSON.parse.
			if (!options.extractExport && envelopeBytes > limits.messageBytes) {
				throw new SandboxRuntimeFailure("OutputSizeExceeded", oversizeMessage);
			}
		}
		const parsedResult = returnJson ? JSON.parse(returnJson) : null;
		if (!options.extractExport) {
			if (
				!parsedResult ||
				typeof parsedResult !== "object" ||
				parsedResult.__lobu_script_result !== 1
			) {
				throw new Error("InvalidScriptResultEnvelope");
			}
			if (parsedResult.ok !== true) {
				const scriptError = parsedResult.error as
					| {
							name?: string;
							message?: string;
							stack?: string;
							details?: unknown;
							classificationToken?: string;
					  }
					| undefined;
				return {
					success: false,
					logs,
					error: classifyRuntimeError(scriptError ?? {}, hostErrorTrust, true),
					onlyScopeDenial: possibleEffects === 1 && scopeDenialToken !== undefined &&
						scriptError?.classificationToken === scopeDenialToken,
					durationMs: Date.now() - started,
					sdkCalls,
					skippedCalls,
					traceDropped: appendTrace.dropped() + appendPreview.dropped(),
					sdkCallTrace,
					startedSideEffects: [...startedSideEffects.entries()].map(
						([path, { access, count }]) => ({ path, access, count }),
					),
					requiredMcpScopes: [...requiredMcpScopes],
					accessRemedy,
					sideEffectPreview,
				};
			}
		}
		const returnValue = options.extractExport
			? parsedResult
			: parsedResult.value;

		// An oversized interactive return becomes a bounded preview, never the
		// value: the model reads the head to decide what to query, and the
		// `returnTruncated` report tells it the data is partial (query it, don't
		// re-dump). extractExport keeps the full value (already hard-failed above).
		let returnValuePreview: string | undefined;
		let returnTruncated: ReturnPreviewInfo | undefined;
		if (!options.extractExport) {
			const valueJson = JSON.stringify(returnValue);
			if (valueJson !== undefined) {
				const totalBytes = Buffer.byteLength(valueJson, "utf8");
				if (totalBytes > limits.outputBytes) {
					const built = buildReturnPreview(
						valueJson,
						totalBytes,
						Math.min(MAX_RETURN_PREVIEW_BYTES, limits.outputBytes),
					);
					returnValuePreview = built.preview;
					returnTruncated = built.info;
				}
			}
		}

		assertActive();
		return {
			success: true,
			...(!options.extractExport
				? { didReturnValue: parsedResult.has_value === true }
				: {}),
			...(returnValuePreview !== undefined
				? { returnValuePreview, returnTruncated }
				: { returnValue }),
			logs,
			durationMs: Date.now() - started,
			sdkCalls,
			skippedCalls,
			traceDropped: appendTrace.dropped() + appendPreview.dropped(),
			sdkCallTrace,
			startedSideEffects: [...startedSideEffects.entries()].map(
				([path, { access, count }]) => ({ path, access, count }),
			),
			requiredMcpScopes: [...requiredMcpScopes],
			accessRemedy,
			sideEffectPreview,
		};
	} catch (err) {
		// Name the runtime failure from host state, never from the rejection's
		// text. Every host disposal sets `terminated` first (or `finished`,
		// after this block), so an isolate disposed without it was disposed by
		// V8, which happens only when it exceeds its memory limit. Past the
		// deadline, the rejection is isolated-vm's own run timeout.
		if (!terminated && isolate?.isDisposed) {
			terminateRun("OutOfMemory", outOfMemoryMessage);
		} else if (!terminated && Date.now() >= deadline) {
			terminateRun("TimeoutError", timeoutMessage);
		} else if (!terminated && Date.now() >= guestDeadline) {
			terminateRun("TimeoutError", guestTimeoutMessage);
		}
		const e = terminated ? terminalError() : err;
		return {
			success: false,
			logs,
			error:
				e instanceof SandboxRuntimeFailure
					? runtimeFailureError(e)
					: classifyRuntimeError(e, hostErrorTrust, false),
			durationMs: Date.now() - started,
			sdkCalls,
			skippedCalls,
			traceDropped: appendTrace.dropped() + appendPreview.dropped(),
			sdkCallTrace,
			startedSideEffects: [...startedSideEffects.entries()].map(
				([path, { access, count }]) => ({ path, access, count }),
			),
			requiredMcpScopes: [...requiredMcpScopes],
			accessRemedy,
			sideEffectPreview,
		};
	} finally {
		finishRun();
	}
}
