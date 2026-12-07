/**
 * Code conditions on connector permission rules (`when: [{ code }]`).
 *
 * A code condition is a policy file that runs in the V8 isolate, so like a
 * custom usage limit it never runs under a claim's locks. It is evaluated
 * outside any transaction (at admission, and before a claim when needed), and
 * each result is stored on the run (`run_metadata.policy_code`) with a hash of
 * its inputs: the source and every fact the file sees except `now`, including
 * the conversation's operations. A claim re-reads those facts under the run
 * lock; a result that is missing or no longer matches them sends the claim back
 * to be evaluated again (`PolicyEvaluationNeeded`), so freshness is enforced
 * where the run is admitted. Elsewhere (approval, confirmation, a running
 * parent's recheck) the run's last result answers: every execution still
 * passes a claim. With no result the condition is unknown, and so is one whose
 * file threw, timed out or returned anything but true or false: a restricting
 * rule then applies.
 */
import { createHash } from "node:crypto";
import { createLogger } from "@lobu/core";
import { stableStringify } from "@lobu/core/contracts/tools/view-content-hash";
import { PolicyRuntimeUnavailable, runPolicyCondition } from "../policies/custom";
import type { PolicyCall } from "../policies/policy";
import type { EntityApprovalPolicy } from "./entity-policy";
import type { ClassifyOutcome, PolicyCodeCondition } from "./policy-conditions";

const logger = createLogger("policy-code");

export const POLICY_CODE_METADATA_KEY = "policy_code";

/** Every fact a code condition sees, except the evaluation's time. */
export type PolicyCallFacts = Omit<PolicyCall, "now">;

/** One stored code-condition result: rule id, condition index, outcome, and the hash of its inputs. */
export interface PolicyCodeResult {
  rule: number;
  condition: number;
  hash: string;
  result: ClassifyOutcome;
  error?: string;
  evaluated_at: string;
}

/**
 * How a policy decision may learn code-condition results. A result that is
 * missing, or whose inputs changed, is evaluated and added to `results` when
 * `live` (no lock is held); at a `claim` (the run row is locked) it sends the
 * claim back, but only when it could change the decision. On `replay` the
 * last stored result answers, whatever its inputs.
 */
export interface PolicyCodeLookup {
  mode: "live" | "claim" | "replay";
  results: PolicyCodeResult[];
  /** The call's facts, read only when deciding fresh and some rule has a code condition. */
  facts: () => Promise<PolicyCallFacts>;
  /** The run a claim sends back. */
  runId?: number;
}

export interface PolicyCodeRequest {
  rule: EntityApprovalPolicy;
  index: number;
  condition: PolicyCodeCondition;
}

const OUTCOMES: readonly ClassifyOutcome[] = ["holds", "not", "unknown"];

/** Identifies one evaluation: the source and the call's facts. JSONB may reorder keys, so this is canonical. */
function codeConditionHash(condition: PolicyCodeCondition, facts: PolicyCallFacts): string {
  return createHash("sha256").update(stableStringify([1, condition.code, facts.connector, facts.operation,
    facts.connection_id, facts.input, facts.caller, facts.person, facts.conversation])).digest("hex");
}

/** The results stored on a run, ignoring anything malformed (which then reads as missing). */
export function storedPolicyCode(metadata: Record<string, unknown> | null | undefined): PolicyCodeResult[] {
  const raw = metadata?.[POLICY_CODE_METADATA_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is PolicyCodeResult =>
      typeof entry === "object" &&
      entry !== null &&
      Number.isSafeInteger(entry.rule) &&
      Number.isSafeInteger(entry.condition) &&
      typeof entry.hash === "string" &&
      OUTCOMES.includes(entry.result),
  );
}

/**
 * A rule's known code-condition result, or undefined: on replay the last one
 * stored, otherwise the one stored for exactly these facts (none without them).
 */
export function knownCodeResult(
  lookup: Pick<PolicyCodeLookup, "mode" | "results">,
  facts: PolicyCallFacts | null,
): (rule: EntityApprovalPolicy, index: number, condition: PolicyCodeCondition) => ClassifyOutcome | undefined {
  return (rule, index, condition) => {
    const mine = lookup.results.filter((entry) => entry.rule === rule.id && entry.condition === index);
    if (lookup.mode === "replay") return mine.at(-1)?.result;
    if (facts === null) return undefined;
    const hash = codeConditionHash(condition, facts);
    return mine.find((entry) => entry.hash === hash)?.result;
  };
}

/**
 * Run the requested code conditions in parallel. An unavailable isolate
 * leaves its condition unanswered, so a claim keeps sending it back.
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
        logger.info({ organizationId, ruleId: rule.id, error: outcome.error }, "Policy code condition is unknown");
        return { ...base, result: "unknown", error: outcome.error };
      } catch (err) {
        if (!(err instanceof PolicyRuntimeUnavailable)) throw err;
        logger.warn({ organizationId, ruleId: rule.id, error: err.message }, "Policy code condition could not run");
        return null;
      }
    }),
  );
  return answered.filter((result): result is PolicyCodeResult => result !== null);
}

/** The latest result per rule and condition: what a run stores. */
export function latestPolicyCodeResults(results: readonly PolicyCodeResult[]): PolicyCodeResult[] {
  const latest = new Map<string, PolicyCodeResult>();
  for (const entry of results) latest.set(`${entry.rule}:${entry.condition}`, entry);
  return [...latest.values()];
}
