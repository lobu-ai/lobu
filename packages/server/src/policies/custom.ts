import { createHash } from "node:crypto";
import { createAjv, formatAjvError } from "@lobu/core/ajv";
import { z } from "zod";
import { type CustomQuotaRule, quotaWindowInput } from "../authz/operation-quota";
import { runScript } from "../sandbox/run-script";
import { compileSource, SourceCompileError } from "../utils/compiler-core";
import type { PolicyCall } from "./policy";

/**
 * A custom policy file is workspace code attached to a usage-limit entry:
 *
 *   export const description = "Count only bulk exports";
 *   export const configSchema = { type: "object", ... };
 *   export default ({ call, config }) => ({ key, max, window }) | null;
 *
 * It runs in the V8 isolate with no SDK, so it cannot keep state, call APIs or
 * touch another entry's counter. `call.now` reaches it as an ISO string and
 * `call.person` is null until the per-person option exists.
 */

export const MAX_POLICY_SOURCE_BYTES = 16 * 1024;
export const MAX_POLICY_CONFIG_BYTES = 16 * 1024;
/** Guest time for one evaluation. Loading the runtime and compiling are not counted. */
const POLICY_GUEST_TIMEOUT_MS = 50;
const POLICY_WALL_TIMEOUT_MS = 10_000;
const POLICY_MEMORY_MB = 32;
const MAX_POLICY_ERROR_CHARS = 500;

const policyLimit = z
  .object({ key: z.string().min(1).max(128), max: z.number().int().min(1).max(10000), window: quotaWindowInput })
  .strict();
type CustomPolicyLimit = z.infer<typeof policyLimit>;
/** One evaluation: the file's limit (or null), or the error that stopped it. */
export type CustomPolicyResult = { limit: CustomPolicyLimit | null } | { error: string };

/** The isolate could not run at all. The claim retries; it is never the file's fault. */
export class PolicyRuntimeUnavailable extends Error {
  readonly code = "POLICY_RUNTIME_UNAVAILABLE";
}
/**
 * A claim found a matching custom entry without a fresh stored result. The
 * claim site evaluates outside its transaction and claims again.
 */
export class PolicyEvaluationNeeded extends Error {
  readonly code = "POLICY_EVALUATION_NEEDED";
  constructor(
    readonly organizationId: string,
    readonly runId: number,
  ) {
    super("A custom usage limit must be evaluated before this claim.");
  }
}
/** The source failed to compile or does not have a policy file's shape. */
export class PolicySourceError extends Error {}

/** A claim that nothing was charged for and that a fresh attempt may admit. */
export function isAdmissionRetry(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "55P03" || code === "POLICY_RUNTIME_UNAVAILABLE" || code === "POLICY_EVALUATION_NEEDED";
}

type ScriptFailure = { name: string; message: string };
const isRuntimeFault = (error: ScriptFailure) => error.name === "RuntimeUnavailable" || error.name === "CompileError";
const describeFailure = (error: ScriptFailure) => `${error.name}: ${error.message}`.slice(0, MAX_POLICY_ERROR_CHARS);
const limits = { timeoutMs: POLICY_WALL_TIMEOUT_MS, guestTimeoutMs: POLICY_GUEST_TIMEOUT_MS, memoryMb: POLICY_MEMORY_MB };

/**
 * Guest-side runner around the author's module, which is bundled as an IIFE
 * bound to `__lobuPolicyModule` (the `compileEntityRule` split). It checks the
 * return inside the isolate, before JSON crosses the boundary: there a missing
 * return and `null` look alike, and NaN or Infinity silently become `null`.
 * Only an explicit `null` leaves a call uncounted.
 */
const POLICY_RUNNER = `
const __lobuPolicy = __lobuPolicyModule.default;
export const description = __lobuPolicyModule.description;
export const configSchema = __lobuPolicyModule.configSchema;
export const __lobuHasDefault = typeof __lobuPolicy === "function";
const __lobuNotJson = (value, path, depth) => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return null;
  if (typeof value === "number") return Number.isFinite(value) ? null : path + " is not a finite number";
  if (depth > 32) return path + " is nested too deeply";
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const problem = __lobuNotJson(value[i], path + "." + i, depth + 1);
      if (problem) return problem;
    }
    return null;
  }
  const proto = typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
  if (proto === Object.prototype || proto === null) {
    for (const key of Object.keys(value)) {
      const problem = __lobuNotJson(value[key], path + "." + key, depth + 1);
      if (problem) return problem;
    }
    return null;
  }
  return path + " is not a JSON value";
};
export default async (ctx) => {
  if (typeof __lobuPolicy !== "function") throw new Error("A policy file must export default a function.");
  const result = await __lobuPolicy(ctx);
  if (result === undefined)
    return { invalid: "The policy returned nothing. Return null to leave a call uncounted." };
  const problem = __lobuNotJson(result, "result", 0);
  return problem ? { invalid: "The policy returned an invalid value: " + problem } : { value: result };
};`;

const compiled = new Map<string, string>();
const MAX_COMPILED = 256;

/**
 * The artifact `runScript` runs for a source. Memoized by source hash, so a
 * process compiles each file once; `runScript` memoizes its own pass too.
 * Throws {@link PolicySourceError} with the compiler's message.
 */
async function compilePolicy(source: string): Promise<string> {
  const hash = createHash("sha256").update(source).digest("hex");
  const known = compiled.get(hash);
  if (known !== undefined) return known;
  let code: string;
  try {
    ({ compiledCode: code } = await compileSource(source, {
      tmpPrefix: ".policy-compile-",
      label: "PolicyCompiler",
      buildOptions: { format: "iife", globalName: "__lobuPolicyModule", target: "esnext", platform: "node", external: [] },
    }));
  } catch (err) {
    if (err instanceof SourceCompileError) throw new PolicySourceError(err.message.slice(0, MAX_POLICY_ERROR_CHARS));
    throw new PolicyRuntimeUnavailable((err as Error).message);
  }
  const artifact = `${code}\n${POLICY_RUNNER}`;
  if (compiled.size >= MAX_COMPILED) compiled.delete(compiled.keys().next().value!);
  compiled.set(hash, artifact);
  return artifact;
}

async function extract(artifact: string, name: string): Promise<unknown> {
  const result = await runScript({ source: artifact, sdk: null, extractExport: name, limits });
  if (result.success) return result.returnValue ?? null;
  const error = result.error ?? { name: "Error", message: "policy file did not load" };
  if (isRuntimeFault(error)) throw new PolicyRuntimeUnavailable(describeFailure(error));
  throw new PolicySourceError(describeFailure(error));
}

type PolicyDescription = { description: string | null; configSchema: Record<string, unknown> | null };
const descriptions = new Map<string, PolicyDescription>();
const MAX_DESCRIPTIONS = 256;

/**
 * Compile a source and read its exports. Throws {@link PolicySourceError} with
 * the compiler's or loader's message when it is not a policy file. Memoized by
 * source hash: the result is a pure function of the text.
 */
export async function describeCustomPolicy(source: string): Promise<PolicyDescription> {
  const hash = createHash("sha256").update(source).digest("hex");
  const known = descriptions.get(hash);
  if (known) return known;
  const artifact = await compilePolicy(source);
  if ((await extract(artifact, "__lobuHasDefault")) !== true)
    throw new PolicySourceError("A policy file must export default a function.");
  const description = await extract(artifact, "description");
  if (description !== null && typeof description !== "string")
    throw new PolicySourceError("The exported description must be a string.");
  const configSchema = await extract(artifact, "configSchema");
  if (configSchema !== null && (typeof configSchema !== "object" || Array.isArray(configSchema)))
    throw new PolicySourceError("The exported configSchema must be a JSON Schema object.");
  const described = { description, configSchema: configSchema as Record<string, unknown> | null };
  if (descriptions.size >= MAX_DESCRIPTIONS) descriptions.delete(descriptions.keys().next().value!);
  descriptions.set(hash, described);
  return described;
}

/** Whether a schema asks Ajv for an async validator anywhere. */
function usesAsync(schema: unknown, depth = 0): boolean {
  if (depth > 64 || typeof schema !== "object" || schema === null) return false;
  if (!Array.isArray(schema) && Object.hasOwn(schema, "$async")) return true;
  return Object.values(schema).some((value) => usesAsync(value, depth + 1));
}

/** The config's first problem against the file's `configSchema`, or null. Always synchronous. */
export function policyConfigProblem(schema: Record<string, unknown>, config: Record<string, unknown>): string | null {
  // An async validator returns a Promise, which would read as valid.
  if (usesAsync(schema)) return "configSchema: async schemas are not supported.";
  // A fresh instance per write: Ajv caches every schema it compiles.
  const ajv = createAjv({ allErrors: false, strict: false });
  let validate: ReturnType<typeof ajv.compile>;
  try {
    validate = ajv.compile(schema);
  } catch (err) {
    return `configSchema is not a valid JSON Schema: ${(err as Error).message}`;
  }
  const valid = validate(config);
  if (typeof valid !== "boolean") return "configSchema: async schemas are not supported.";
  return valid ? null : `config ${formatAjvError(validate.errors![0]!)}`;
}

/**
 * Run the file for one call. A throw, a timeout, a missing return or an
 * invalid one is the file's result; only an unavailable isolate throws.
 */
export async function runCustomPolicy(
  entry: Pick<CustomQuotaRule, "source" | "config">,
  call: PolicyCall,
): Promise<CustomPolicyResult> {
  let artifact: string;
  try {
    artifact = await compilePolicy(entry.source);
  } catch (err) {
    if (err instanceof PolicySourceError) return { error: err.message };
    throw err;
  }
  const result = await runScript({
    source: artifact,
    sdk: null,
    context: { call: { ...call, now: call.now.toISOString() }, config: entry.config },
    limits,
  });
  if (!result.success) {
    const error = result.error ?? { name: "Error", message: "policy did not complete" };
    if (isRuntimeFault(error)) throw new PolicyRuntimeUnavailable(describeFailure(error));
    return { error: describeFailure(error) };
  }
  const envelope = result.returnValue as { invalid?: unknown; value?: unknown } | undefined;
  if (!result.didReturnValue || typeof envelope !== "object" || envelope === null)
    return { error: result.returnTruncated ? "The policy returned too much data." : "The policy did not complete." };
  if (typeof envelope.invalid === "string") return { error: envelope.invalid };
  if (envelope.value === null) return { limit: null };
  const parsed = policyLimit.safeParse(envelope.value);
  if (parsed.success) return { limit: parsed.data };
  const issue = parsed.error.issues[0]!;
  return { error: `The policy returned an invalid limit: ${["result", ...issue.path].join(".")}: ${issue.message}` };
}

/**
 * Identifies one evaluation's inputs. A stored result is reused at claim only
 * while the entry's source and config and the call's stored facts still hash
 * to it. `now` is left out: it is the evaluation's time.
 */
export function policyEvaluationHash(
  entry: Pick<CustomQuotaRule, "budget_id" | "source" | "config">,
  call: Omit<PolicyCall, "now">,
): string {
  return createHash("sha256")
    .update(JSON.stringify([1, entry.budget_id, entry.source, entry.config, call.connector, call.operation,
      call.connection_id, call.input, call.caller, call.person]))
    .digest("hex");
}
