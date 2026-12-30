import { replaceQuotaCollection } from "./operation-quota-write";
import { readQuotaCollection } from "./operation-quota";
import { createHash } from "node:crypto";
import type { Context } from "hono";
import type { ConnectorPolicyKind } from "../authz/connector-policy";
import {
  automationIdFromPrincipalId,
  deleteEntityApprovalPolicy,
  type EntityApprovalPolicy,
  type EntityApprovalPolicyInput,
  listEntityApprovalPolicies,
  policyCoverageKey,
  policyScopeKey,
  upsertEntityApprovalPolicy,
  validatePolicyKindAndNote,
} from "../authz/entity-policy";
import { classifyConditionProblem, withClassifyModel } from "../authz/policy-classify";
import { type PolicyCondition, parsePolicyConditions } from "../authz/policy-conditions";
import { describeCustomPolicy, PolicyRuntimeUnavailable, PolicySourceError } from "../policies/custom";
import { isPolicyHook, parsePolicyToolPatterns, type PolicyHook } from "../authz/policy-hooks";
import { appKeyProblem, resolvePolicyPrincipals } from "../authz/policy-principal";
import {
  configKeyHeldElsewhere,
  configKeyTaken,
  managedInCode,
  parseConfigKey,
  scopeConflict,
  touchedConfigKey,
  writesConfigKeys,
} from "../authz/policy-config-key";
import { POLICY_WRITE_SCOPE } from "../auth/oauth/scopes";
import { type DbClient, getDb } from "../db/client";
import * as invalidationEmitter from "../events/emitter";
import { agentExists, connectorRuleTitle, parsePolicy, requireHumanWorkspaceAdmin, serializeEntityApprovalPolicy, validateConnectorPolicyTarget } from "./permission-policy-write";
import { policyDryRun, policyWriteTransaction } from "./policy-dry-run";

function serializeRule(policy: EntityApprovalPolicy) {
  return {
    id: policy.id,
    ...(policy.connectorKey === null ? {} : { connector_key: policy.connectorKey }),
    ...(policy.connectionId === null ? {} : { connection_id: policy.connectionId }),
    ...(policy.operationKey === null ? {} : { operation_key: policy.operationKey }),
    ...(policy.operationCategory === null ? {} : { operation_category: policy.operationCategory }),
    effect: policy.effects.execute,
    ...(policy.hook === "operation" ? {} : { hook: policy.hook }),
    ...(policy.toolPatterns === null ? {} : { tools: policy.toolPatterns }),
    ...(policy.kind === "grant" ? {} : { kind: policy.kind }),
    ...(policy.note === null ? {} : { note: policy.note }),
    ...(policy.audience === null ? {} : { audience: policy.audience }),
    ...(policy.condition === null ? {} : { when: policy.condition }),
    ...(policy.configKey === null ? {} : { config_key: policy.configKey }),
  };
}

type CollectionPrincipal = { principalKind: "app" | "automation" | "agent" | null; principalId: string | null };

function collectionPrincipal(c: Context, hook: PolicyHook): CollectionPrincipal | string {
  const kind = c.req.query("principal_kind");
  const id = c.req.query("principal_id");
  if (kind === undefined) return id === undefined ? { principalKind: null, principalId: null } : "principal_id requires principal_kind.";
  if (kind !== "app" && kind !== "automation" && kind !== "agent") {
    return "principal_kind must be 'app', 'automation', or 'agent'.";
  }
  if (id === undefined) return { principalKind: kind, principalId: null };
  // One agent's action rules are managed on the agent; this collection holds only rules for every agent.
  if (kind === "agent" && hook === "operation") return "principal_id is not accepted for agent action rules; they are managed on the agent.";
  if (kind === "agent") {
    return id.length > 0 && id.length <= 128 && id === id.trim() && !id.includes("\0")
      ? { principalKind: kind, principalId: id } : "principal_id must be an agent ID.";
  }
  if (kind === "automation") {
    return automationIdFromPrincipalId(id) === null ? "principal_id must be automation:<id>." : { principalKind: "automation", principalId: id };
  }
  const problem = appKeyProblem(id, "principal_id");
  return problem ?? { principalKind: "app", principalId: id };
}

async function collectionSelection(c: Context) {
  const org = c.get("organizationId")!;
  const hook = c.req.query("hook") ?? "operation";
  const requireSession = hook !== "operation" && c.req.query("principal_kind") === "agent";
  const denied = requireHumanWorkspaceAdmin(c, requireSession ? {} : { acceptScopedToken: POLICY_WRITE_SCOPE });
  if (denied) return denied;
  if (!isPolicyHook(hook)) return c.json({ error: "invalid_request", message: "Invalid policy hook." }, 400);
  const principal = collectionPrincipal(c, hook);
  if (typeof principal === "string") return c.json({ error: "invalid_request", message: principal }, 400);
  if (principal.principalKind === "agent" && principal.principalId !== null && !(await agentExists(org, principal.principalId))) {
    return c.json({ error: "invalid_request", message: "Agent not found in this workspace." }, 400);
  }
  return { org, hook, principal };
}

/**
 * An app or Automation may hold one kind of grant: Always allow for one action
 * on one connection, named by its own id. Anything else it is given only tightens.
 */
function callerGrantProblem(principal: CollectionPrincipal, policy: EntityApprovalPolicyInput) {
  const noun = principal.principalKind === "app" ? "an app" : principal.principalKind === "agent" ? "every agent" : "an Automation";
  if (policy.effects?.execute !== "auto" || principal.principalId === null) {
    throw new Error(`A rule for ${noun} must be a guardrail; use a workspace grant to allow.`);
  }
  // A local client names itself, so any local tool could claim the name.
  if (principal.principalId.startsWith("local:")) {
    throw new Error("An app that only names itself (local:) can't be allowed; add a workspace rule instead.");
  }
  if (policy.connectionId === null || !policy.operationKey || policy.operationCategory !== null) {
    throw new Error("An app or Automation can only be allowed one action on one connection.");
  }
}

async function automationExists(org: string, principalId: string) {
  const id = automationIdFromPrincipalId(principalId);
  const rows = await getDb()`SELECT 1 FROM automations WHERE organization_id = ${org} AND id = ${id} LIMIT 1`;
  return rows.length > 0;
}

function snapshotOf(all: readonly EntityApprovalPolicy[], principal: CollectionPrincipal, hook: PolicyHook = "operation") {
  const policies = all
    .filter(p => p.principalKind === principal.principalKind && (principal.principalKind === null || p.principalId === principal.principalId) &&
      p.effects.execute !== undefined)
    .sort((a, b) => policyScopeKey(a).localeCompare(policyScopeKey(b)));
  // Include stored identity and delivery: changing either invalidates a previously reviewed plan.
  // An app collection also binds its principal, so a plan cannot move between collections.
  const reviewed = JSON.stringify(policies.map(policy => hook === "operation" ? serializeEntityApprovalPolicy(policy)
    : [serializeEntityApprovalPolicy(policy), policy.toolPatterns]));
  const fingerprint = hook === "operation" && principal.principalKind === null ? reviewed
    : JSON.stringify(hook === "operation" ? [principal, reviewed] : [hook, principal, reviewed]);
  const revision = createHash("sha256").update(fingerprint).digest("hex");
  return { policies, revision, rules: policies.map(serializeRule) };
}

/** What a keyed rule declares, so an unchanged echo can be told from an edit. */
function keyedFingerprints(policies: readonly EntityApprovalPolicyInput[]) {
  return new Map(policies.flatMap(policy => policy.configKey == null ? []
    : [[policy.configKey, JSON.stringify([policyCoverageKey(policy), policy.effects?.execute ?? null, policy.note ?? null])] as const]));
}

/** Who a collection's rules bind, as the Policies page names it. */
async function collectionWho(org: string, principal: CollectionPrincipal) {
  if (principal.principalKind === null) return "Anyone";
  if (principal.principalId === null) return principal.principalKind === "app" ? "Connected apps"
    : principal.principalKind === "agent" ? "Any agent" : "Any Automation";
  const [named] = await resolvePolicyPrincipals(getDb(), org, [{ kind: principal.principalKind, id: principal.principalId }]);
  return named?.label ?? principal.principalId;
}

/** A keyed rule may not cover the same scope as an unkeyed one: it would silently shadow it. */
function keyedScopeCollision(desired: readonly EntityApprovalPolicyInput[], stored: readonly EntityApprovalPolicy[]) {
  const unkeyed = new Map<string, EntityApprovalPolicyInput>();
  for (const policy of desired) if (policy.configKey == null) unkeyed.set(policyCoverageKey(policy), policy);
  for (const policy of desired) {
    if (policy.configKey == null) continue;
    const coverage = policyCoverageKey(policy);
    if (!unkeyed.has(coverage)) continue;
    const existing = stored.find(rule => rule.configKey === null && policyCoverageKey(rule) === coverage);
    return { key: policy.configKey, existing: existing ?? null };
  }
  return null;
}

async function readSnapshot(org: string, principal: CollectionPrincipal, hook: PolicyHook, tx?: DbClient) {
  return snapshotOf(await listEntityApprovalPolicies(org, "connector_action", tx, hook), principal, hook);
}

/** Saved rules only: catalog metadata belongs to the existing inspection endpoint. */
export async function readConnectorPolicyCollection(c: Context) {
  if (c.req.query("hook")==="operation_quota") return readQuotaCollection(c);
  const selection = await collectionSelection(c);
  if (selection instanceof Response) return selection;
  const { org, principal, hook } = selection;
  const { revision, rules } = await readSnapshot(org, principal, hook);
  return c.json({ revision, rules });
}

/** Ordinary reads list named apps and Automations. Hook reads include every nonempty scope. */
export async function readConnectorPolicyCallers(c: Context) {
  const params = c.req.queries();
  const requested = params.hook;
  const denied = requireHumanWorkspaceAdmin(c, requested ? {} : { acceptScopedToken: POLICY_WRITE_SCOPE });
  if (denied) return denied;
  const value = requested?.[0];
  if (Object.keys(params).some(key => key !== "hook") ||
      (requested && (requested.length !== 1 || !isPolicyHook(value) || value === "operation"))) {
    return c.json({ error: "invalid_request", message: "Only one message_in, reply_out or tool_call hook is supported." }, 400);
  }
  const hook = isPolicyHook(value) ? value : "operation";
  const org = c.get("organizationId")!;
  const all = await listEntityApprovalPolicies(org, "connector_action", undefined, hook);
  const groups = new Map<string, { principal: CollectionPrincipal; policies: EntityApprovalPolicy[] }>();
  for (const policy of all) {
    const { principalKind, principalId } = policy;
    if (policy.effects.execute === undefined) continue;
    if (hook === "operation" && (principalId === null || (principalKind !== "app" && principalKind !== "automation"))) continue;
    const key = JSON.stringify([principalKind, principalId]);
    const group = groups.get(key);
    if (group) group.policies.push(policy);
    else groups.set(key, { principal: { principalKind, principalId }, policies: [policy] });
  }
  const scopes = [...groups.values()];
  const names = await resolvePolicyPrincipals(getDb(), org,
    scopes.map(({ principal }) => ({ kind: principal.principalKind, id: principal.principalId })), hook !== "operation");
  const callers = scopes.map(({ principal, policies }, i) => {
    const { revision, rules } = snapshotOf(policies, principal, hook);
    return { principal_kind: principal.principalKind, principal_id: principal.principalId, label: names[i].label, revision, rules };
  });
  const sortName = (caller: typeof callers[number]) => (caller.label ?? caller.principal_id ?? "").toLowerCase();
  callers.sort((a, b) => (a.principal_kind ?? "").localeCompare(b.principal_kind ?? "") ||
    sortName(a).localeCompare(sortName(b)) || (a.principal_id ?? "").localeCompare(b.principal_id ?? ""));
  return c.json({ callers });
}

/**
 * Why a code condition's source is not a policy file, naming the field; null
 * when it compiles and exports a default function. Throws
 * `PolicyRuntimeUnavailable` when it cannot be checked now.
 */
async function codeConditionProblem(source: string, path: string): Promise<string | null> {
  try {
    await describeCustomPolicy(source);
    return null;
  } catch (err) {
    if (err instanceof PolicySourceError) return `${path}: ${err.message}`;
    throw err;
  }
}

/** Replace the org's connector rules as one compare-and-swap, preserving every other policy class/principal. */
export async function replaceConnectorPolicyCollection(c: Context) {
  if (c.req.query("hook")==="operation_quota") return replaceQuotaCollection(c);
  const selection = await collectionSelection(c);
  if (selection instanceof Response) return selection;
  const { org, principal, hook } = selection;
  const dryRun = policyDryRun(c);
  if (dryRun instanceof Response) return dryRun;
  let revision: string;
  let policies: EntityApprovalPolicyInput[];
  try {
    const body = await c.req.json();
    if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(key => !["revision", "rules"].includes(key)) ||
      typeof body.revision !== "string" || !/^[a-f0-9]{64}$/.test(body.revision) || !Array.isArray(body.rules)) {
      throw new Error("Expected { revision, rules }; revision must come from the current policy collection.");
    }
    revision = body.revision;
    const scopes = new Set<string>();
    policies = [];
    const commonKeys = ["id", "effect", "kind", "note", "when", "config_key"];
    const acceptedKeys = hook === "operation"
      ? [...commonKeys, "connector_key", "connection_id", "operation_key", "operation_category", "audience"]
      : [...commonKeys, "hook", ...(hook === "tool_call" ? ["tools"] : [])];
    for (const [index, rule] of (body.rules as unknown[]).entries()) {
      if (!rule || typeof rule !== "object" || Array.isArray(rule) ||
        Object.keys(rule).some(key => !acceptedKeys.includes(key))) {
        throw new Error(`rules[${index}] accepts only ${acceptedKeys.join(", ")}.`);
      }
      // `id` is read-only: clients echo it back, but scope, kind and conditions identify the rule.
      const { id, effect, kind, note, when, hook: ruleHook, tools, config_key, ...scope } = rule as Record<string, unknown>;
      if (id !== undefined && !(Number.isSafeInteger(id) && (id as number) > 0)) throw new Error("id must be a positive integer.");
      const configKey = config_key === undefined ? null : parseConfigKey(config_key, `rules[${index}].config_key`);
      // Action rules for every agent are only declared in lobu.config.
      if (hook === "operation" && principal.principalKind === "agent" && configKey === null) {
        throw new Error(`rules[${index}]: a rule for every agent's actions is declared in lobu.config and needs a config_key.`);
      }
      if (ruleHook !== undefined && ruleHook !== hook) throw new Error(`rules[${index}].hook must match ${hook}.`);
      if (hook !== "operation" && (effect !== "log" && effect !== "deny" || kind !== undefined && kind !== "guardrail")) {
        throw new Error(`rules[${index}] must be a Log only or Block guardrail.`);
      }
      const toolPatterns = parsePolicyToolPatterns(hook, tools);
      const parsed = parsePolicy({ ...scope, resource_class: "connector_action", effects: { execute: effect } }, false);
      // The collection is the whole desired state, so an omitted note clears it.
      const checked = validatePolicyKindAndNote({ ...parsed, kind: hook === "operation" ? kind as ConnectorPolicyKind | undefined : "guardrail", note: (note ?? null) as string | null });
      if (principal.principalKind !== null && checked.kind !== "guardrail") callerGrantProblem(principal, parsed);
      // A classify condition runs on the model that was the workspace default when it was written.
      // Only a permission rule on connector actions may carry a code condition or read the call's target.
      const condition = when == null ? null : await withClassifyModel(org,
        parsePolicyConditions(when, `rules[${index}].when`, { onAction: hook === "operation" }));
      const policy = { ...parsed, ...principal, kind: checked.kind, note: checked.note ?? null, condition, hook, toolPatterns, configKey };
      const key = policyScopeKey(policy);
      if (scopes.has(key)) throw new Error(configKey === null ? "Duplicate policy scope." : `Duplicate config_key "${configKey}".`);
      scopes.add(key);
      policies.push(policy);
    }
  } catch (error) {
    return c.json({ error: "invalid_request", message: (error as Error).message }, 400);
  }
  // Clearing the rules of a deleted Automation stays possible.
  if (principal.principalKind === "automation" && principal.principalId !== null && policies.length &&
    !(await automationExists(org, principal.principalId))) {
    return c.json({ error: "invalid_request", message: "Automation not found in this workspace." }, 400);
  }
  const current = await readSnapshot(org, principal, hook);
  if (revision !== current.revision) return c.json({ error: "policy_conflict", message: "Policies changed. Reload and review the current rules before applying." }, 409);
  // Rules declared in lobu.config change only through lobu apply.
  if (!writesConfigKeys(c)) {
    const touched = touchedConfigKey(keyedFingerprints(current.policies), keyedFingerprints(policies));
    if (touched !== null) return managedInCode(c, touched);
  }
  const collision = keyedScopeCollision(policies, current.policies);
  if (collision) {
    return scopeConflict(c, collision.key, collision.existing && await connectorRuleTitle(org, c.get("user")?.id ?? null,
      await collectionWho(org, principal), collision.existing));
  }
  // A rule keeps its validated target only while its scope and effect are unchanged.
  const unchanged = new Map(current.policies.map(policy => [policyCoverageKey(policy), policy.effects.execute]));
  // Retained rules survive catalog removal; new grants still need a live target.
  // Discovery may contact connector providers; never hold a database lock during it.
  for (const [index, policy] of policies.entries()) {
    if (unchanged.get(policyCoverageKey(policy)) === policy.effects?.execute) continue;
    for (const [at, condition] of ((policy.condition ?? []) as PolicyCondition[]).entries()) {
      let problem: string | null = null;
      try {
        if ("classify" in condition) problem = await classifyConditionProblem(org, condition, `rules[${index}].when[${at}]`);
        else if ("code" in condition) problem = await codeConditionProblem(condition.code, `rules[${index}].when[${at}].code`);
      } catch (err) {
        if (!(err instanceof PolicyRuntimeUnavailable)) throw err;
        return c.json({ error: "policy_runtime_unavailable", message: "Policy files cannot be checked right now. Try again." }, 503);
      }
      if (problem) return c.json({ error: "invalid_request", message: problem }, 400);
    }
    if (hook === "operation") {
      const targetError = await validateConnectorPolicyTarget(org, policy, c.get("user")!.id);
      if (targetError) return c.json({ error: "invalid_request", message: targetError }, 400);
    }
  }
  const result = await policyWriteTransaction(c, org, dryRun, async tx => {
    const before = await readSnapshot(org, principal, hook, tx);
    if (revision !== before.revision) return c.json({ error: "policy_conflict", message: "Policies changed. Reload and review the current rules before applying." }, 409);
    const taken = await configKeyHeldElsewhere(tx, org, policies.flatMap(policy => policy.configKey ?? []), row =>
      row.resource_class === "connector_action" && row.hook === hook &&
      row.principal_kind === principal.principalKind && row.principal_id === principal.principalId);
    if (taken !== null) return configKeyTaken(c, taken);
    const desired = new Set(policies.map(policyScopeKey));
    for (const policy of policies) await upsertEntityApprovalPolicy(org, policy, tx);
    for (const old of before.policies) {
      if (!desired.has(policyScopeKey(old))) await deleteEntityApprovalPolicy({ ...old, organizationId: org }, tx);
    }
    const { revision: nextRevision, rules } = await readSnapshot(org, principal, hook, tx);
    return c.json({ revision: nextRevision, rules });
  });
  if (result.status === 200 && !dryRun) invalidationEmitter.emit(org, { keys: ["write-permissions", "agent-permissions"] });
  return result;
}
