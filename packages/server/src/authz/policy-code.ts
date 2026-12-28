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
import { stableStringify } from "@lobu/core/contracts/tools/view-content-hash";
import type { CallTarget } from "../operations/review-target";
import type { PolicyCall } from "../policies/policy";
import type { EntityApprovalPolicy } from "./entity-policy";
import type { ClassifyOutcome, PolicyCodeCondition } from "./policy-conditions";

export const POLICY_CODE_METADATA_KEY = "policy_code";

/** Every fact a code condition sees, except the evaluation's time. */
export type PolicyCallFacts = Omit<PolicyCall, "now"> & {
  /** What the call acts on, looked up by Lobu; null when its input names no target. */
  target: CallTarget | null;
};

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
  facts: () => Promise<Omit<PolicyCallFacts, "target">>;
  /** `live`: runs the requested conditions in the isolate (`evaluatePolicyCodeConditions`). */
  evaluate?: (requests: PolicyCodeRequest[], facts: PolicyCallFacts) => Promise<PolicyCodeResult[]>;
  /** `claim`: sends the claim back to be evaluated outside its transaction; never returns. */
  sendBack?: () => never;
}

export interface PolicyCodeRequest {
  rule: EntityApprovalPolicy;
  index: number;
  condition: PolicyCodeCondition;
}

const OUTCOMES: readonly ClassifyOutcome[] = ["holds", "not", "unknown"];

/** Identifies one evaluation: the source and the call's facts. JSONB may reorder keys, so this is canonical. */
export function codeConditionHash(condition: PolicyCodeCondition, facts: PolicyCallFacts): string {
  return createHash("sha256").update(stableStringify([2, condition.code, facts.connector, facts.operation,
    facts.connection_id, facts.input, facts.target, facts.caller, facts.person, facts.conversation])).digest("hex");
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
): (rule: EntityApprovalPolicy, index: number, condition: PolicyCodeCondition) => PolicyCodeResult | undefined {
  return (rule, index, condition) => {
    const mine = lookup.results.filter((entry) => entry.rule === rule.id && entry.condition === index);
    if (lookup.mode === "replay") return mine.at(-1);
    if (facts === null) return undefined;
    const hash = codeConditionHash(condition, facts);
    return mine.find((entry) => entry.hash === hash);
  };
}

/**
 * Why a rule's code condition could not be evaluated, from its known result:
 * the file threw, timed out or returned something other than true or false.
 * Such a condition is unknown, so a restricting rule applies; the refusal and
 * the card name this error.
 */
export function codeConditionError(
  rule: EntityApprovalPolicy,
  known: ReturnType<typeof knownCodeResult>,
): string | undefined {
  for (const [index, condition] of (rule.condition ?? []).entries()) {
    if (typeof condition !== "object" || condition === null || !("code" in condition)) continue;
    const entry = known(rule, index, condition as PolicyCodeCondition);
    if (entry?.result === "unknown" && entry.error) return entry.error;
  }
  return undefined;
}

/** The latest result per rule and condition: what a run stores. */
export function latestPolicyCodeResults(results: readonly PolicyCodeResult[]): PolicyCodeResult[] {
  const latest = new Map<string, PolicyCodeResult>();
  for (const entry of results) latest.set(`${entry.rule}:${entry.condition}`, entry);
  return [...latest.values()];
}
