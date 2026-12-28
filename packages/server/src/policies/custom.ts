import { createHash } from "node:crypto";
import { createAjv, formatAjvError } from "@lobu/core/ajv";
import { z } from "zod";
import { type CustomQuotaRule, policyFileWindow, type QuotaRule } from "../authz/operation-quota";
import { runScript } from "../sandbox/run-script";
import { compileSource, SourceCompileError } from "../utils/compiler-core";
import { codeConditionHash, type PolicyCallFacts, type PolicyCodeRequest, type PolicyCodeResult } from "../authz/policy-code";
import logger from "../utils/logger";
import type { PolicyCall } from "./policy";

/**
 * A custom policy file is workspace code attached to a usage-limit entry:
 *
 *   export const description = "Count only bulk exports";
 *   export const configSchema = { type: "object", ... };
 *   export default ({ call, config }) => ({ key, max, window, once? }) | null;
 *
 * `window` has lobu.config's shape, `{ calendar, timezone? }` or `{ seconds }`
 * (`policyFileWindow`); the server stores it in its own `{ kind, ... }` shape.
 *
 * It runs in the V8 isolate with no SDK, so it cannot keep state, call APIs or
 * touch another entry's counter. `call.now` reaches it as an ISO string and
 * `call.person` is the verified person's user id, or null. With `once`, the
 * counter charges each different value once per window; `once: null` leaves
 * the call uncounted.
 */

export const MAX_POLICY_SOURCE_BYTES = 16 * 1024;
export const MAX_POLICY_CONFIG_BYTES = 16 * 1024;
/** Guest time for one evaluation. Loading the runtime and compiling are not counted. */
const POLICY_GUEST_TIMEOUT_MS = 50;
const POLICY_WALL_TIMEOUT_MS = 10_000;
const POLICY_MEMORY_MB = 32;
const MAX_POLICY_ERROR_CHARS = 500;

const policyLimit = z
  .object({
    key: z.string().min(1).max(128),
    max: z.number().int().min(1).max(10000),
    window: z.unknown(),
    once: z.unknown().optional(),
  })
  .strict();
type CustomPolicyLimit = Omit<z.infer<typeof policyLimit>, "window"> & { window: QuotaRule["window"] };
/**
 * One evaluation: the file's limit (or null), or the error that stopped it.
 * A `fatal` error means the entry itself cannot be used (its source no longer
 * loads, or its config schema or config is not accepted): like an unreadable
 * limit, it refuses the call whatever the entry's Block/Log choice.
 */
export type CustomPolicyResult =
  | { limit: CustomPolicyLimit | null; /** The file's exported description, which a refusal names it by. */ description?: string | null }
  | { error: string; fatal?: true };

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
      fileName: "policy.ts",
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

/**
 * The keywords a config schema may use. Ajv compiles and validates on the
 * server's thread with no deadline, so anything that can run unbounded work
 * (`pattern`, `format`, `patternProperties`, `$ref`, conditionals, async) is
 * refused outright rather than raced against a timer.
 */
const SCHEMA_KEYWORDS = new Set([
  "type", "properties", "required", "additionalProperties", "items", "enum", "const",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
  "minLength", "maxLength", "minItems", "maxItems", "title", "description", "default",
]);
const SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const MAX_SCHEMA_DEPTH = 8;
const MAX_SCHEMA_KEYWORDS = 256;
const MAX_SCHEMA_ENUM = 256;

/** The first reason a config schema is outside the supported subset, or null. */
export function configSchemaProblem(schema: unknown): string | null {
  let keywords = 0;
  const isNumber = (value: unknown) => typeof value === "number" && Number.isFinite(value);
  const isCount = (value: unknown) => Number.isInteger(value) && (value as number) >= 0;
  const walk = (node: unknown, path: string, depth: number): string | null => {
    if (depth > MAX_SCHEMA_DEPTH) return `${path}: nested deeper than ${MAX_SCHEMA_DEPTH} levels.`;
    if (typeof node !== "object" || node === null || Array.isArray(node)) return `${path}: must be a schema object.`;
    for (const [keyword, value] of Object.entries(node)) {
      if (!SCHEMA_KEYWORDS.has(keyword))
        return `unsupported schema keyword: ${keyword}${keyword === "$async" ? " (async schemas are not supported)" : ""}.`;
      if (++keywords > MAX_SCHEMA_KEYWORDS) return `uses more than ${MAX_SCHEMA_KEYWORDS} keywords.`;
      const at = `${path}.${keyword}`;
      switch (keyword) {
        case "type": {
          const types = Array.isArray(value) ? value : [value];
          if (!types.length || !types.every((t) => typeof t === "string" && SCHEMA_TYPES.has(t))) return `${at}: unknown type.`;
          break;
        }
        case "properties":
          if (typeof value !== "object" || value === null || Array.isArray(value)) return `${at}: must be an object.`;
          for (const [name, child] of Object.entries(value)) {
            const problem = walk(child, `${at}.${name}`, depth + 1);
            if (problem) return problem;
          }
          break;
        case "items": {
          const problem = walk(value, at, depth + 1);
          if (problem) return problem;
          break;
        }
        case "required":
          if (!Array.isArray(value) || !value.every((name) => typeof name === "string")) return `${at}: must list property names.`;
          break;
        case "additionalProperties":
          if (typeof value !== "boolean") return `${at}: must be true or false.`;
          break;
        case "enum":
          if (!Array.isArray(value) || value.length > MAX_SCHEMA_ENUM) return `${at}: must be a list of at most ${MAX_SCHEMA_ENUM} values.`;
          break;
        case "minimum": case "maximum": case "exclusiveMinimum": case "exclusiveMaximum":
          if (!isNumber(value)) return `${at}: must be a number.`;
          break;
        case "multipleOf":
          if (!isNumber(value) || (value as number) <= 0) return `${at}: must be a positive number.`;
          break;
        case "minLength": case "maxLength": case "minItems": case "maxItems":
          if (!isCount(value)) return `${at}: must be a whole number.`;
          break;
        case "title": case "description":
          if (typeof value !== "string") return `${at}: must be a string.`;
          break;
      }
    }
    return null;
  };
  return walk(schema, "configSchema", 1);
}

/**
 * The config's first problem against the file's `configSchema`, or null.
 * The schema is checked against the supported subset first, so Ajv only ever
 * sees bounded, regex-free, synchronous schemas.
 */
export function policyConfigProblem(schema: Record<string, unknown>, config: Record<string, unknown>): string | null {
  const unsupported = configSchemaProblem(schema);
  if (unsupported) return unsupported;
  // A fresh instance per check: Ajv caches every schema it compiles.
  const ajv = createAjv({ allErrors: false, strict: false });
  let validate: ReturnType<typeof ajv.compile>;
  try {
    validate = ajv.compile(schema);
  } catch (err) {
    return `configSchema is not a valid JSON Schema: ${(err as Error).message}`;
  }
  return validate(config) === true ? null : `config ${formatAjvError(validate.errors![0]!)}`;
}

/**
 * Run the file for one call. A throw, a timeout, a missing return or an
 * invalid one is the file's result; only an unavailable isolate throws.
 */
export async function runCustomPolicy(
  entry: Pick<CustomQuotaRule, "source" | "config">,
  call: PolicyCall,
): Promise<CustomPolicyResult> {
  // Read side of the write-time checks: an entry whose source no longer loads,
  // or whose schema or config is not accepted, is unusable and fails closed.
  let artifact: string;
  let description: string | null;
  try {
    artifact = await compilePolicy(entry.source);
    const described = await describeCustomPolicy(entry.source);
    description = described.description;
    const problem = described.configSchema && policyConfigProblem(described.configSchema, entry.config);
    if (problem) return { error: problem, fatal: true };
  } catch (err) {
    if (err instanceof PolicySourceError) return { error: err.message, fatal: true };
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
  if (envelope.value === null) return { limit: null, description };
  const parsed = policyLimit.safeParse(envelope.value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return { error: `The policy returned an invalid limit: ${["result", ...issue.path].join(".")}: ${issue.message}` };
  }
  const window = policyFileWindow(parsed.data.window);
  if ("error" in window) return { error: `The policy returned an invalid limit: ${window.error}` };
  return { limit: { ...parsed.data, window: window.window }, description };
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
      call.connection_id, call.input, call.caller, call.person, call.conversation]))
    .digest("hex");
}

/** A code condition's answer for one call: whether it holds, or why it could not say. */
export type PolicyConditionResult = { holds: boolean } | { error: string };

/**
 * Run a permission rule's code condition (`when: [{ code }]`) for one call. The
 * file is a policy file whose default export receives the call's facts flat
 * (`{ input, conversation, operation, caller, … }`, not a custom file's
 * `{ call, config }`) and returns true or false. A throw, a timeout or any
 * other return is its error, which the rule treats as unknown; only an
 * unavailable isolate throws.
 */
export async function runPolicyCondition(source: string, call: PolicyCallFacts & Pick<PolicyCall, "now">): Promise<PolicyConditionResult> {
  let artifact: string;
  try {
    artifact = await compilePolicy(source);
  } catch (err) {
    if (err instanceof PolicySourceError) return { error: err.message };
    throw err;
  }
  const result = await runScript({ source: artifact, sdk: null, context: { ...call, now: call.now.toISOString() }, limits });
  if (!result.success) {
    const error = result.error ?? { name: "Error", message: "condition did not complete" };
    if (isRuntimeFault(error)) throw new PolicyRuntimeUnavailable(describeFailure(error));
    return { error: describeFailure(error) };
  }
  const envelope = result.returnValue as { invalid?: unknown; value?: unknown } | undefined;
  if (!result.didReturnValue || typeof envelope !== "object" || envelope === null)
    return { error: "The condition did not complete." };
  if (typeof envelope.invalid === "string") return { error: envelope.invalid };
  if (typeof envelope.value !== "boolean") return { error: "The condition must return true or false." };
  return { holds: envelope.value };
}

/**
 * Run the requested code conditions in parallel, outside any lock. A failing
 * file is unknown; an unavailable isolate leaves its condition unanswered, so
 * a claim keeps sending it back.
 */
export async function evaluatePolicyCodeConditions(
  organizationId: string,
  requests: readonly PolicyCodeRequest[],
  facts: PolicyCallFacts,
): Promise<PolicyCodeResult[]> {
  const now = new Date();
  const answered = await Promise.all(
    requests.map(async ({ rule, index, condition }): Promise<PolicyCodeResult | null> => {
      const base = { rule: rule.id, condition: index, hash: codeConditionHash(condition, facts), evaluated_at: now.toISOString() };
      try {
        const outcome = await runPolicyCondition(condition.code, { ...facts, now });
        if ("holds" in outcome) return { ...base, result: outcome.holds ? "holds" : "not" };
        logger.info({ organizationId, ruleId: rule.id, error: outcome.error }, "[policy-code] Code condition is unknown");
        return { ...base, result: "unknown", error: outcome.error };
      } catch (err) {
        if (!(err instanceof PolicyRuntimeUnavailable)) throw err;
        logger.warn({ organizationId, ruleId: rule.id, error: err.message }, "[policy-code] Code condition could not run");
        return null;
      }
    }),
  );
  return answered.filter((result): result is PolicyCodeResult => result !== null);
}
