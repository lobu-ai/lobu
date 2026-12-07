import { createHash } from "node:crypto";
import { createAjv, formatAjvError } from "@lobu/core/ajv";
import { z } from "zod";
import { type CustomQuotaRule, quotaWindowInput } from "../authz/operation-quota";
import { runScript } from "../sandbox/run-script";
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

async function extract(source: string, name: string): Promise<unknown> {
  const result = await runScript({ source, sdk: null, extractExport: name, limits });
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
  if ((await extract(source, "default")) === null)
    throw new PolicySourceError("A policy file must export default a function.");
  const description = await extract(source, "description");
  if (description !== null && typeof description !== "string")
    throw new PolicySourceError("The exported description must be a string.");
  const configSchema = await extract(source, "configSchema");
  if (configSchema !== null && (typeof configSchema !== "object" || Array.isArray(configSchema)))
    throw new PolicySourceError("The exported configSchema must be a JSON Schema object.");
  const described = { description, configSchema: configSchema as Record<string, unknown> | null };
  if (descriptions.size >= MAX_DESCRIPTIONS) descriptions.delete(descriptions.keys().next().value!);
  descriptions.set(hash, described);
  return described;
}

/** The config's first problem against the file's `configSchema`, or null. */
export function policyConfigProblem(schema: Record<string, unknown>, config: Record<string, unknown>): string | null {
  // A fresh instance per write: Ajv caches every schema it compiles.
  const ajv = createAjv({ allErrors: false, strict: false });
  let validate: ReturnType<typeof ajv.compile>;
  try {
    validate = ajv.compile(schema);
  } catch (err) {
    return `configSchema is not a valid JSON Schema: ${(err as Error).message}`;
  }
  return validate(config) ? null : `config ${formatAjvError(validate.errors![0]!)}`;
}

/**
 * Run the file for one call. A throw, a timeout or an invalid return is the
 * file's result; only an unavailable isolate throws.
 */
export async function runCustomPolicy(
  entry: Pick<CustomQuotaRule, "source" | "config">,
  call: PolicyCall,
): Promise<CustomPolicyResult> {
  const result = await runScript({
    source: entry.source,
    sdk: null,
    context: { call: { ...call, now: call.now.toISOString() }, config: entry.config },
    limits,
  });
  if (!result.success) {
    const error = result.error ?? { name: "Error", message: "policy did not complete" };
    if (isRuntimeFault(error)) throw new PolicyRuntimeUnavailable(describeFailure(error));
    return { error: describeFailure(error) };
  }
  if (result.returnValue === undefined && result.returnTruncated) return { error: "The policy returned too much data." };
  if (result.returnValue == null) return { limit: null };
  const parsed = policyLimit.safeParse(result.returnValue);
  if (parsed.success) return { limit: parsed.data };
  const issue = parsed.error.issues[0]!;
  return { error: `The policy returned an invalid limit: ${[...issue.path].join(".") || "result"}: ${issue.message}` };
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
