import { ApiError, ValidationError } from "../../memory/_lib/errors.js";
import type { ApplyClient } from "./client.js";
import type { DiffRow, PolicyDiffRow } from "./diff.js";
import { canonical, isRecord } from "./shared.js";

/**
 * Policies declared in `lobu.config`. Each entry is stored in one of the
 * workspace policy collections the Policies page edits, marked with its
 * `config_key`. Apply owns keyed rows only: it echoes every rule the page
 * created back to the server unchanged.
 */
export type PolicyCollectionId =
  | "rules"
  | "app_rules"
  | "message_in"
  | "reply_out"
  | "tool_call"
  | "usage_limits"
  | "schema";

type RuleCollectionId = Exclude<PolicyCollectionId, "schema">;

/** The collection endpoint query for each stored collection. */
export const POLICY_COLLECTION_QUERY: Record<RuleCollectionId, string> = {
  rules: "",
  app_rules: "?principal_kind=app",
  message_in: "?hook=message_in",
  reply_out: "?hook=reply_out",
  tool_call: "?hook=tool_call",
  usage_limits: "?hook=operation_quota",
};

const RULE_COLLECTIONS = Object.keys(
  POLICY_COLLECTION_QUERY
) as RuleCollectionId[];

export interface DesiredPolicy {
  key: string;
  collection: PolicyCollectionId;
  /** The entry as its collection stores and returns it, without server ids. */
  wire: Record<string, unknown>;
}

export interface RemotePolicyCollection {
  revision: string;
  rules: Record<string, unknown>[];
  /** Usage limits this server version cannot read. */
  invalid?: Record<string, unknown>[];
}

export interface RemotePolicies {
  collections: Record<RuleCollectionId, RemotePolicyCollection>;
  /** Organization schema rules that carry a config key. */
  schema: Record<string, unknown>[];
}

export const POLICIES_WRITE_HINT =
  "Applying policies needs a token with policies:write. Mint a policies:write token in Settings and run `lobu login --token <pat>`.";

// ── Config → desired ───────────────────────────────────────────────────────

const CONFIG_KEY = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;
const OPERATION_KEY = /^[^:\s]+::[^:\s]+$/;
const SCHEMA_ACTIONS = [
  "create_type",
  "update_type",
  "delete_type",
  "create_relationship_type",
  "update_relationship_type",
  "delete_relationship_type",
];
const EFFECT: Record<string, string> = {
  allow: "auto",
  ask: "approval",
  check: "check",
  log: "log",
  block: "deny",
};

function fail(key: string, message: string): never {
  throw new ValidationError(`Policy "${key}": ${message}`);
}

function onlyFields(
  key: string,
  entry: Record<string, unknown>,
  allowed: string[]
) {
  const extra = Object.keys(entry).filter(
    (field) => !["key", "kind", ...allowed].includes(field)
  );
  if (extra.length > 0) {
    fail(
      key,
      `unknown field ${extra.join(", ")}; expected ${allowed.join(", ")}.`
    );
  }
}

function oneOf<T extends string>(
  key: string,
  field: string,
  value: unknown,
  values: readonly T[],
  fallback?: T
): T {
  if (value === undefined && fallback !== undefined) return fallback;
  if (
    typeof value === "string" &&
    (values as readonly string[]).includes(value)
  )
    return value as T;
  return fail(key, `${field} must be one of ${values.join(", ")}.`);
}

function optionalNote(key: string, note: unknown) {
  if (note === undefined) return {};
  if (typeof note !== "string") fail(key, "note must be a string.");
  const trimmed = note.trim();
  if (trimmed.length > 280) fail(key, "note must be at most 280 characters.");
  return trimmed ? { note: trimmed } : {};
}

function optionalWhen(key: string, when: unknown) {
  if (when === undefined) return {};
  if (!Array.isArray(when) || !when.every(isRecord)) {
    fail(key, "when must be a list of conditions.");
  }
  return when.length > 0 ? { when } : {};
}

function usageLimit(key: string, entry: Record<string, unknown>) {
  onlyFields(key, entry, [
    "targets",
    "maxCalls",
    "window",
    "per",
    "onExceed",
    "keepCallHistory",
  ]);
  const targets = entry.targets;
  if (!Array.isArray(targets) || targets.length === 0 || targets.length > 50) {
    fail(
      key,
      "targets must list 1-50 actions as { operation: 'connector::action' }."
    );
  }
  const operations = targets.map((target) => {
    if (
      !isRecord(target) ||
      Object.keys(target).some((field) => field !== "operation") ||
      typeof target.operation !== "string" ||
      !OPERATION_KEY.test(target.operation)
    ) {
      return fail(
        key,
        "each target must be { operation: 'connector::action' }."
      );
    }
    return target.operation;
  });
  if (new Set(operations).size !== operations.length) {
    fail(key, "targets must not repeat an action.");
  }
  const max = entry.maxCalls;
  if (
    !Number.isInteger(max) ||
    (max as number) < 1 ||
    (max as number) > 10000
  ) {
    fail(key, "maxCalls must be an integer from 1 to 10000.");
  }
  const window = entry.window;
  let wireWindow: Record<string, unknown>;
  if (isRecord(window) && "seconds" in window) {
    const seconds = window.seconds;
    if (
      Object.keys(window).length !== 1 ||
      !Number.isInteger(seconds) ||
      (seconds as number) < 60 ||
      (seconds as number) > 31536000
    ) {
      fail(key, "window.seconds must be an integer from 60 to 31536000.");
    }
    wireWindow = { kind: "fixed", seconds };
  } else if (isRecord(window) && "calendar" in window) {
    if (Object.keys(window).some((f) => f !== "calendar" && f !== "timezone")) {
      fail(key, "window accepts calendar and timezone.");
    }
    const unit = oneOf(key, "window.calendar", window.calendar, [
      "day",
      "week",
      "month",
    ] as const);
    const timezone = window.timezone ?? "UTC";
    if (typeof timezone !== "string" || !validTimezone(timezone)) {
      fail(
        key,
        "window.timezone must be an IANA timezone such as Europe/London."
      );
    }
    wireWindow = { kind: "calendar", unit, timezone };
  } else {
    return fail(
      key,
      "window must be { calendar: 'day' | 'week' | 'month', timezone? } or { seconds }."
    );
  }
  if (
    entry.keepCallHistory !== undefined &&
    typeof entry.keepCallHistory !== "boolean"
  ) {
    fail(key, "keepCallHistory must be true or false.");
  }
  return {
    max_calls: max,
    per: oneOf(
      key,
      "per",
      entry.per,
      ["pooled", "connection"] as const,
      "pooled"
    ),
    keep_call_history: entry.keepCallHistory ?? false,
    targets: [...operations].sort().map((operation_key) => ({ operation_key })),
    window: wireWindow,
    on_exceed:
      EFFECT[
        oneOf(
          key,
          "onExceed",
          entry.onExceed,
          ["block", "log"] as const,
          "block"
        )
      ],
  };
}

function validTimezone(zone: string): boolean {
  if (!zone || /^[+-]/.test(zone)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function permissionRule(key: string, entry: Record<string, unknown>) {
  onlyFields(key, entry, [
    "appliesTo",
    "connector",
    "operation",
    "category",
    "mode",
    "note",
    "audience",
    "when",
  ]);
  if (entry.appliesTo === "agents") {
    fail(
      key,
      "appliesTo 'agents' is not supported in lobu.config yet; use 'everyone' or 'apps', or set the rule on the agent in the Policies page."
    );
  }
  const appliesTo = oneOf(
    key,
    "appliesTo",
    entry.appliesTo,
    ["everyone", "apps"] as const,
    "everyone"
  );
  const mode = oneOf(key, "mode", entry.mode, [
    "allow",
    "ask",
    "check",
    "log",
    "block",
  ] as const);
  const { connector, operation, category } = entry;
  if (
    connector !== undefined &&
    (typeof connector !== "string" || !connector.trim())
  ) {
    fail(key, "connector must be a connector key.");
  }
  let scope: Record<string, unknown> = {};
  if (operation !== undefined) {
    if (category !== undefined)
      fail(key, "use operation or category, not both.");
    if (typeof operation !== "string" || !operation.trim()) {
      fail(key, "operation must name an action.");
    }
    const qualified = operation.includes("::")
      ? operation
      : connector
        ? `${connector}::${operation}`
        : fail(key, "operation needs a connector (or use connector::action).");
    if (!OPERATION_KEY.test(qualified)) {
      fail(key, "operation must be connector::action.");
    }
    const owner = qualified.slice(0, qualified.indexOf("::"));
    if (connector !== undefined && connector !== owner) {
      fail(
        key,
        `operation ${qualified} does not belong to connector ${connector}.`
      );
    }
    scope = { connector_key: owner, operation_key: qualified };
  } else {
    if (connector !== undefined) scope.connector_key = connector;
    if (category !== undefined) {
      scope.operation_category = oneOf(key, "category", category, [
        "read",
        "write",
        "destructive",
      ] as const);
    }
  }
  const audience =
    entry.audience === undefined
      ? undefined
      : oneOf(key, "audience", entry.audience, [
          "workspace",
          "external",
        ] as const);
  // The Policies page's kinds: a workspace Block, Log or Check and any rule
  // with an audience only tighten; rules for every app always do.
  const guardrail =
    appliesTo === "apps" ||
    audience !== undefined ||
    mode === "block" ||
    mode === "log" ||
    mode === "check";
  if (guardrail && mode === "allow") {
    fail(
      key,
      appliesTo === "apps"
        ? "a rule for every app can only ask, check, log or block."
        : "audience needs mode ask, check, log or block."
    );
  }
  return {
    collection: (appliesTo === "apps"
      ? "app_rules"
      : "rules") as PolicyCollectionId,
    wire: {
      ...scope,
      effect: EFFECT[mode],
      ...(guardrail ? { kind: "guardrail" } : {}),
      ...optionalNote(key, entry.note),
      ...(audience ? { audience } : {}),
      ...optionalWhen(key, entry.when),
    },
  };
}

function messageRule(key: string, entry: Record<string, unknown>) {
  onlyFields(key, entry, ["hook", "mode", "tools", "note", "when"]);
  const hook = oneOf(key, "hook", entry.hook, [
    "message_in",
    "reply_out",
    "tool_call",
  ] as const);
  const mode = oneOf(key, "mode", entry.mode, ["log", "block"] as const);
  let tools: string[] | undefined;
  if (entry.tools !== undefined) {
    if (hook !== "tool_call")
      fail(key, "tools is only valid on the tool_call hook.");
    if (
      !Array.isArray(entry.tools) ||
      entry.tools.length === 0 ||
      entry.tools.length > 50 ||
      !entry.tools.every((tool) => typeof tool === "string" && tool.trim())
    ) {
      fail(key, "tools must list 1-50 tool name patterns.");
    }
    tools = [...new Set(entry.tools as string[])].sort();
  }
  return {
    collection: hook as PolicyCollectionId,
    wire: {
      effect: EFFECT[mode],
      hook,
      ...(tools ? { tools } : {}),
      kind: "guardrail",
      ...optionalNote(key, entry.note),
      ...optionalWhen(key, entry.when),
    },
  };
}

function schemaRule(key: string, entry: Record<string, unknown>) {
  onlyFields(key, entry, ["action", "mode"]);
  const action = oneOf(key, "action", entry.action, SCHEMA_ACTIONS);
  const mode = oneOf(key, "mode", entry.mode, [
    "allow",
    "ask",
    "block",
  ] as const);
  return { effects: { [action]: EFFECT[mode] } };
}

/** Validate `policies` and resolve each entry to the collection row it manages. */
export function mapPolicies(policies: unknown): DesiredPolicy[] {
  if (!Array.isArray(policies)) {
    throw new ValidationError("policies must be a list of policy entries.");
  }
  const seen = new Set<string>();
  return policies.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new ValidationError(`policies[${index}] must be an object.`);
    }
    const key = entry.key;
    if (typeof key !== "string" || !CONFIG_KEY.test(key)) {
      throw new ValidationError(
        `policies[${index}].key must be 1-128 letters, digits, '.', '_' or '-', starting and ending with a letter or digit.`
      );
    }
    if (seen.has(key))
      fail(key, "key is declared twice; keys must be unique in the project.");
    seen.add(key);
    switch (entry.kind) {
      case "usage_limit":
        return {
          key,
          collection: "usage_limits",
          wire: { ...usageLimit(key, entry), config_key: key },
        };
      case "rule": {
        const { collection, wire } = permissionRule(key, entry);
        return { key, collection, wire: { ...wire, config_key: key } };
      }
      case "message_rule": {
        const { collection, wire } = messageRule(key, entry);
        return { key, collection, wire: { ...wire, config_key: key } };
      }
      case "schema_rule":
        return {
          key,
          collection: "schema",
          wire: { ...schemaRule(key, entry), config_key: key },
        };
      case "custom":
        return fail(
          key,
          'custom policy files (kind: "custom") are not supported yet.'
        );
      default:
        return fail(
          key,
          "kind must be usage_limit, rule, message_rule or schema_rule."
        );
    }
  });
}

// ── Remote ─────────────────────────────────────────────────────────────────

/**
 * Read every collection a config entry can live in. A token without
 * policies:write is refused by the first read, before apply changes anything.
 * The schema rules come from the organization floor, a heavier read that also
 * loads the action catalog, so it runs only when the config declares schema
 * rules or prunes (keyed schema rules are otherwise left unread and unshown).
 */
export async function fetchRemotePolicies(
  client: ApplyClient,
  readSchema: boolean
): Promise<RemotePolicies> {
  const collections = {} as Record<RuleCollectionId, RemotePolicyCollection>;
  for (const id of RULE_COLLECTIONS) {
    try {
      collections[id] = await client.getPolicyCollection(
        POLICY_COLLECTION_QUERY[id]
      );
    } catch (error) {
      if (
        error instanceof ApiError &&
        (error.status === 401 || error.status === 403)
      ) {
        throw new Error(POLICIES_WRITE_HINT);
      }
      throw error;
    }
  }
  const floor = readSchema ? await client.getPolicyFloor() : [];
  const schema = floor.filter(
    (row) =>
      row.resource_class === "entity_schema" &&
      row.principal_kind === null &&
      typeof row.config_key === "string"
  );
  return { collections, schema };
}

interface RemoteKeyed {
  key: string;
  collection: PolicyCollectionId;
  rule: Record<string, unknown>;
  invalid?: boolean;
}

function remoteKeyed(remote: RemotePolicies): RemoteKeyed[] {
  const keyed: RemoteKeyed[] = [];
  for (const id of RULE_COLLECTIONS) {
    const collection = remote.collections[id];
    for (const rule of collection.rules) {
      if (typeof rule.config_key === "string") {
        keyed.push({ key: rule.config_key, collection: id, rule });
      }
    }
    for (const rule of collection.invalid ?? []) {
      if (typeof rule.config_key === "string") {
        keyed.push({
          key: rule.config_key,
          collection: id,
          rule,
          invalid: true,
        });
      }
    }
  }
  for (const row of remote.schema) {
    keyed.push({
      key: String(row.config_key),
      collection: "schema",
      rule: row,
    });
  }
  return keyed;
}

/** A stored entry in the shape its desired wire has, for comparison. */
function comparable(
  collection: PolicyCollectionId,
  rule: Record<string, unknown>
) {
  if (collection === "schema") {
    return { effects: rule.effects, config_key: rule.config_key };
  }
  const { id: _id, budget_id: _budget, ...rest } = rule;
  return rest;
}

export function diffPolicies(
  desired: DesiredPolicy[],
  remote: RemotePolicies,
  prune: boolean
): PolicyDiffRow[] {
  const stored = new Map(
    remoteKeyed(remote).map((entry) => [entry.key, entry])
  );
  const rows: PolicyDiffRow[] = [];
  for (const policy of desired) {
    const current = stored.get(policy.key);
    const verb = !current
      ? "create"
      : !current.invalid &&
          current.collection === policy.collection &&
          canonical(comparable(current.collection, current.rule)) ===
            canonical(policy.wire)
        ? "noop"
        : "update";
    rows.push({
      kind: "policy",
      verb,
      id: policy.key,
      collection: policy.collection,
      desired: policy.wire,
      ...(current
        ? { remote: current.rule, remoteCollection: current.collection }
        : {}),
    });
  }
  const declared = new Set(desired.map((policy) => policy.key));
  for (const entry of stored.values()) {
    if (declared.has(entry.key)) continue;
    rows.push({
      kind: "policy",
      verb: prune ? "delete" : "drift",
      id: entry.key,
      collection: entry.collection,
      remote: entry.rule,
      remoteCollection: entry.collection,
    });
  }
  return rows;
}

// ── Apply ──────────────────────────────────────────────────────────────────

type ChangedPolicyRow = PolicyDiffRow & {
  verb: "create" | "update" | "delete";
};

/**
 * Write the planned policy changes. Each touched collection is replaced once
 * with the revision this apply read: rules created in the Policies page and
 * keyed rules left alone are sent back exactly as stored. Collections that a
 * key leaves are written first, so an entry can move between collections.
 */
export async function applyPolicies(
  client: ApplyClient,
  rows: DiffRow[],
  remote: RemotePolicies,
  report: (row: ChangedPolicyRow) => void
): Promise<void> {
  const changed = rows.filter(
    (row): row is ChangedPolicyRow =>
      row.kind === "policy" &&
      (row.verb === "create" || row.verb === "update" || row.verb === "delete")
  );
  if (changed.length === 0) return;
  // Keys whose stored row this apply replaces or removes.
  const leaving = new Map<string, PolicyCollectionId>();
  for (const row of changed) {
    if (
      row.remoteCollection &&
      (row.verb === "delete" || row.remoteCollection !== row.collection)
    ) {
      leaving.set(row.id, row.remoteCollection);
    }
  }
  const arriving = new Map<PolicyCollectionId, ChangedPolicyRow[]>();
  for (const row of changed) {
    if (row.verb === "delete") continue;
    arriving.set(row.collection, [
      ...(arriving.get(row.collection) ?? []),
      row,
    ]);
  }
  const touched = new Set<PolicyCollectionId>([
    ...leaving.values(),
    ...arriving.keys(),
  ]);
  const first = [...touched].filter((id) => [...leaving.values()].includes(id));
  const ordered = [
    ...first,
    ...[...touched].filter((id) => !first.includes(id)),
  ];

  for (const id of ordered) {
    const incoming = arriving.get(id) ?? [];
    const replaced = new Set([
      ...incoming.map((row) => row.id),
      ...[...leaving].filter(([, from]) => from === id).map(([key]) => key),
    ]);
    if (id === "schema") {
      for (const [key, from] of leaving) {
        if (from === "schema" && !incoming.some((row) => row.id === key)) {
          await client.deleteSchemaPolicy(key);
        }
      }
      for (const row of incoming) {
        await client.putSchemaPolicy(row.desired ?? {});
      }
    } else {
      const collection = remote.collections[id];
      const kept = collection.rules.filter(
        (rule) =>
          typeof rule.config_key !== "string" || !replaced.has(rule.config_key)
      );
      const deleteInvalid = (collection.invalid ?? [])
        .filter(
          (rule) =>
            typeof rule.config_key === "string" &&
            leaving.get(rule.config_key) === id &&
            !incoming.some((row) => row.id === rule.config_key)
        )
        .map((rule) => String(rule.budget_id));
      try {
        await client.putPolicyCollection(POLICY_COLLECTION_QUERY[id], {
          revision: collection.revision,
          rules: [...kept, ...incoming.map((row) => row.desired ?? {})],
          ...(deleteInvalid.length > 0
            ? { delete_invalid: deleteInvalid }
            : {}),
        });
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          throw new Error(
            `Policies changed since this apply read them, or a declared policy collides with one set in the Policies page: ${error.message}. Run lobu apply again to plan against the current policies.`
          );
        }
        throw error;
      }
    }
    for (const row of changed) {
      if (row.collection === id && row.verb !== "delete") report(row);
      if (row.verb === "delete" && row.remoteCollection === id) report(row);
    }
  }
}
