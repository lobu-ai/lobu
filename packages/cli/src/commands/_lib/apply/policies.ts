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
  | "agent_rules"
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
  agent_rules: "?principal_kind=agent",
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
  /** The stored config key: `<project id>/<key>` when the project has an id. */
  key: string;
  collection: PolicyCollectionId;
  /** The entry as its collection stores and returns it, without server ids. */
  wire: Record<string, unknown>;
  /**
   * The `policyFromFile` path of a custom policy, or of a rule's code
   * condition. Loading the config reads it into `wire.source`, or into that
   * condition's `code` (`resolvePolicySources`); the mapper stays pure.
   */
  sourcePath?: string;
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
  /** The organization schema rule set in the Policies page, if any. */
  schemaPage?: Record<string, unknown>;
}

export const POLICIES_WRITE_HINT = [
  "Applying policies needs a personal access token with policies:write, which only a workspace owner or admin signed in to the web app can create.",
  "Create one in Settings → API tokens: open <web-url>/<workspace>/settings/tokens?create=policies, which fills in the scopes apply needs. Or from that browser session call",
  '  POST /api/<workspace>/tokens  {"name":"lobu apply","scope":"mcp:read mcp:write mcp:admin policies:write"}',
  "then run `lobu login --token <pat>`.",
].join("\n");

// ── Config → desired ───────────────────────────────────────────────────────

const CONFIG_KEY = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;
/** A project's `id`, which scopes its keys as `<id>/<key>`; the server checks the same grammar. */
const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/;

/** A project id is valid, or apply stops before it plans anything. */
export function checkProjectId(id: unknown): string {
  if (typeof id !== "string" || !PROJECT_ID.test(id)) {
    throw new ValidationError(
      "id (the project id) must be 2-64 lowercase letters, digits or '-', starting and ending with a letter or digit."
    );
  }
  return id;
}

/**
 * Whether a stored config key belongs to this project: with an id, the keys
 * under `<id>/`; without one, the unprefixed keys. Other projects' keys are
 * never planned, updated or pruned.
 */
function ownsKey(key: string, projectId: string | undefined): boolean {
  return projectId === undefined
    ? !key.includes("/")
    : key.startsWith(`${projectId}/`);
}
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
  auto: "auto",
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

// The server's condition language (`server/src/authz/policy-conditions.ts`),
// checked here so apply stops before writing anything.
const CONDITION_OPS = [
  "eq",
  "neq",
  "in",
  "not_in",
  "contains",
  "has_word",
  "ends_with",
  "not_ends_with",
  "exists",
] as const;
const MAX_CONDITIONS = 8;
const MAX_CLASSIFY_CONDITIONS = 2;
const MAX_POINTER_LENGTH = 512;
const MAX_CONDITION_VALUE_BYTES = 4096;
const TARGET_POINTERS = ["/$target/label", "/$target/role", "/$target/url"];

/** One field, scan or classify condition, as the server would accept it. */
function checkCondition(
  key: string,
  condition: unknown,
  at: string,
  onAction: boolean
): Record<string, unknown> {
  if (!isRecord(condition)) return fail(key, `${at} must be an object.`);
  const only = (kind: string, fields: string[]) => {
    const extra = Object.keys(condition).find((f) => !fields.includes(f));
    if (extra) {
      fail(
        key,
        `${at}.${extra} is not accepted on a ${kind} condition (${fields.join(", ")}).`
      );
    }
  };
  const field = condition.field;
  if (
    typeof field !== "string" ||
    (field !== "" && !field.startsWith("/")) ||
    field.length > MAX_POINTER_LENGTH
  ) {
    fail(key, `${at}.field must be a JSON pointer such as "/to".`);
  }
  if (field.split("/")[1] === "$target") {
    if (!onAction)
      fail(key, `${at}.field: $target is only accepted on kind: rule.`);
    if (!TARGET_POINTERS.includes(field))
      fail(key, `${at}.field must be one of ${TARGET_POINTERS.join(", ")}.`);
  }
  if ("classify" in condition) {
    only("classify", ["classify", "field", "is", "model"]);
    if (typeof condition.classify !== "string" || !condition.classify) {
      fail(key, `${at}.classify must be a classifier slug.`);
    }
    const is = condition.is;
    if (
      !Array.isArray(is) ||
      is.length === 0 ||
      !is.every((label) => typeof label === "string" && label) ||
      new Set(is).size !== is.length
    ) {
      return fail(
        key,
        `${at}.is must be a non-empty list of distinct classifier values.`
      );
    }
    if (
      condition.model !== undefined &&
      (typeof condition.model !== "string" || !condition.model)
    ) {
      fail(key, `${at}.model must be a model ref such as "provider/model".`);
    }
    // The server stores a classify condition's accepted values sorted.
    return { ...condition, is: [...is].sort() };
  }
  if ("scan" in condition) {
    only("scan", ["scan", "field"]);
    oneOf(key, `${at}.scan`, condition.scan, ["secrets", "pii"] as const);
    return condition;
  }
  only("field", ["field", "op", "value"]);
  const op = oneOf(key, `${at}.op`, condition.op, CONDITION_OPS);
  const value = condition.value;
  if (op === "exists") {
    if ("value" in condition) {
      fail(key, `${at}.value is not accepted with op exists.`);
    }
    return condition;
  }
  if (value === undefined) fail(key, `${at}.value is required with op ${op}.`);
  if (
    (op === "in" || op === "not_in") &&
    !(Array.isArray(value) && value.length)
  ) {
    fail(key, `${at}.value must be a non-empty array with op ${op}.`);
  }
  if (
    op === "has_word" &&
    !(
      Array.isArray(value) &&
      value.length &&
      value.every((word) => typeof word === "string" && word.trim())
    )
  ) {
    fail(
      key,
      `${at}.value must be a non-empty list of non-empty text with op ${op}.`
    );
  }
  if (
    (op === "ends_with" || op === "not_ends_with") &&
    (typeof value !== "string" || !value)
  ) {
    fail(key, `${at}.value must be a non-empty string with op ${op}.`);
  }
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_CONDITION_VALUE_BYTES) {
    fail(
      key,
      `${at}.value must be at most ${MAX_CONDITION_VALUE_BYTES} bytes of JSON.`
    );
  }
  return condition;
}

/**
 * A rule's `when`: 1-8 conditions, at most two classify. On a permission rule
 * (`code`) it may hold one code condition
 * (`{ code: policyFromFile("./policies/x.ts") }`), kept last; its path is
 * returned for loading and the condition keeps the reference until the
 * source is read.
 */
function checkWhen(
  key: string,
  when: unknown,
  onAction: boolean
): { fields: { when?: Record<string, unknown>[] }; codePath?: string } {
  if (when === undefined) return { fields: {} };
  if (!Array.isArray(when)) fail(key, "when must be a list of conditions.");
  if (when.length > MAX_CONDITIONS) {
    fail(key, `when must list 1-${MAX_CONDITIONS} conditions.`);
  }
  const codeConditions = when.filter(
    (condition) => isRecord(condition) && "code" in condition
  ) as Record<string, unknown>[];
  if (codeConditions.length > 0 && !onAction) {
    fail(key, "a code condition is only accepted on kind: rule.");
  }
  if (codeConditions.length > 1) {
    fail(key, "when may hold at most one code condition.");
  }
  const checked = when.flatMap((condition, index) =>
    codeConditions.includes(condition)
      ? []
      : [checkCondition(key, condition, `when[${index}]`, onAction)]
  );
  if (checked.filter(isClassify).length > MAX_CLASSIFY_CONDITIONS) {
    fail(
      key,
      `when may hold at most ${MAX_CLASSIFY_CONDITIONS} classify conditions.`
    );
  }
  const condition = codeConditions[0];
  if (!condition) return { fields: checked.length ? { when: checked } : {} };
  const source = condition.code;
  if (
    Object.keys(condition).length !== 1 ||
    !isRecord(source) ||
    source.kind !== "policySource" ||
    typeof source.path !== "string"
  ) {
    fail(
      key,
      'set a code condition as { code: policyFromFile("./policies/x.ts") }, not a bare string.'
    );
  }
  return {
    fields: { when: [...checked, condition] },
    codePath: source.path as string,
  };
}

/** A usage-limit target, with its connection still named by slug until apply resolves it. */
interface LimitTarget {
  operation_key: string;
  connection?: string;
  connection_id?: number;
}

/** The collection's own target order. */
function sortTargets<T extends LimitTarget>(targets: T[]): T[] {
  const order = (target: T) =>
    JSON.stringify([target.operation_key, target.connection_id ?? null]);
  return [...targets].sort((a, b) => order(a).localeCompare(order(b)));
}

/**
 * `targets` as `[{ operation_key, connection? }]`, the way the collection
 * stores them once `resolvePolicyConnections` swaps each connection slug for
 * its id.
 */
function limitTargets(key: string, entry: Record<string, unknown>) {
  const targets = entry.targets;
  if (!Array.isArray(targets) || targets.length === 0 || targets.length > 50) {
    fail(
      key,
      "targets must list 1-50 actions as { operation: 'connector::action', connection?: '<connection slug>' }."
    );
  }
  const parsed = targets.map((target): LimitTarget => {
    if (
      !isRecord(target) ||
      Object.keys(target).some(
        (field) => field !== "operation" && field !== "connection"
      ) ||
      typeof target.operation !== "string" ||
      !OPERATION_KEY.test(target.operation) ||
      (target.connection !== undefined &&
        (typeof target.connection !== "string" || !target.connection.trim()))
    ) {
      return fail(
        key,
        "each target must be { operation: 'connector::action', connection?: '<connection slug>' }."
      );
    }
    return {
      operation_key: target.operation,
      ...(target.connection === undefined
        ? {}
        : { connection: target.connection as string }),
    };
  });
  // The collection refuses an action named twice, or both on every
  // connection and on one.
  const named = new Map<string, Set<string | undefined>>();
  for (const target of parsed) {
    const connections = named.get(target.operation_key) ?? new Set();
    if (
      connections.has(target.connection) ||
      connections.has(undefined) ||
      (target.connection === undefined && connections.size > 0)
    ) {
      fail(key, "targets must not repeat or overlap an action.");
    }
    connections.add(target.connection);
    named.set(target.operation_key, connections);
  }
  return sortTargets(parsed);
}

/**
 * Swap each usage-limit target's connection slug for its id, from the
 * workspace's connections. An unknown slug fails before apply writes anything.
 */
export function resolvePolicyConnections(
  policies: DesiredPolicy[],
  connections: ReadonlyArray<{ slug: string; id: number }>
): void {
  const ids = new Map(
    connections.map((connection) => [connection.slug, connection.id])
  );
  for (const policy of policies) {
    const targets = policy.wire.targets;
    if (!Array.isArray(targets)) continue;
    const resolved = (targets as LimitTarget[]).map((target) => {
      if (target.connection === undefined) return target;
      const id = ids.get(target.connection);
      if (id === undefined) {
        return fail(
          policy.key,
          `target connection "${target.connection}" is not a connection in this workspace. Create it first, or fix the slug.`
        );
      }
      return { operation_key: target.operation_key, connection_id: id };
    });
    policy.wire = { ...policy.wire, targets: sortTargets(resolved) };
  }
}

function onExceed(key: string, entry: Record<string, unknown>) {
  return EFFECT[
    oneOf(key, "onExceed", entry.onExceed, ["block", "log"] as const, "block")
  ];
}

function usageLimit(key: string, entry: Record<string, unknown>) {
  onlyFields(key, entry, [
    "targets",
    "maxCalls",
    "window",
    "per",
    "countBy",
    "onExceed",
    "keepCallHistory",
  ]);
  const targets = limitTargets(key, entry);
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
  if (isRecord(window) && window.kind === "gap") {
    const seconds = window.seconds;
    if (
      Object.keys(window).some((f) => f !== "kind" && f !== "seconds") ||
      !Number.isInteger(seconds) ||
      (seconds as number) < 1 ||
      (seconds as number) > 86400
    ) {
      fail(key, "window.seconds must be an integer from 1 to 86400 for a gap.");
    }
    if (max !== 1) {
      fail(
        key,
        "a minimum gap allows one call at a time, so maxCalls must be 1."
      );
    }
    if (entry.countBy !== undefined) {
      fail(key, "a minimum gap counts every call, so it cannot use countBy.");
    }
    wireWindow = { kind: "gap", seconds };
  } else if (isRecord(window) && "seconds" in window) {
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
      "window must be { calendar: 'day' | 'week' | 'month', timezone? }, { seconds } or { kind: 'gap', seconds }."
    );
  }
  if (
    entry.keepCallHistory !== undefined &&
    typeof entry.keepCallHistory !== "boolean"
  ) {
    fail(key, "keepCallHistory must be true or false.");
  }
  const countBy = entry.countBy;
  if (
    countBy !== undefined &&
    (!isRecord(countBy) ||
      Object.keys(countBy).some((f) => f !== "field") ||
      typeof countBy.field !== "string" ||
      !countBy.field.startsWith("/"))
  ) {
    fail(
      key,
      "countBy must be { field: '/json/pointer' } into the action's input."
    );
  }
  return {
    max_calls: max,
    per: oneOf(
      key,
      "per",
      entry.per,
      ["pooled", "connection", "person"] as const,
      "pooled"
    ),
    keep_call_history: entry.keepCallHistory ?? false,
    ...(countBy === undefined
      ? {}
      : { count_by: { field: (countBy as { field: string }).field } }),
    targets,
    window: wireWindow,
    on_exceed: onExceed(key, entry),
  };
}

/**
 * A custom policy file's entry, stored in the usage-limit collection with
 * `policy: "custom"`. Its source is read from the `policyFromFile` path when
 * the config loads; the server compiles it and checks `config` against the
 * file's `configSchema`.
 */
function customPolicy(key: string, entry: Record<string, unknown>) {
  onlyFields(key, entry, [
    "targets",
    "source",
    "config",
    "onExceed",
    "keepCallHistory",
  ]);
  const targets = limitTargets(key, entry);
  if (
    entry.keepCallHistory !== undefined &&
    typeof entry.keepCallHistory !== "boolean"
  ) {
    fail(key, "keepCallHistory must be true or false.");
  }
  const source = entry.source;
  if (
    !isRecord(source) ||
    source.kind !== "policySource" ||
    typeof source.path !== "string"
  ) {
    fail(
      key,
      'set source with policyFromFile("./policies/x.ts"), not a bare string path.'
    );
  }
  const config = entry.config ?? {};
  if (!isRecord(config)) fail(key, "config must be an object.");
  return {
    sourcePath: source.path as string,
    wire: {
      policy: "custom",
      targets,
      config,
      on_exceed: onExceed(key, entry),
      // Sent either way: an omitted value keeps the stored one.
      keep_call_history: entry.keepCallHistory ?? false,
    },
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
  const appliesTo = oneOf(
    key,
    "appliesTo",
    entry.appliesTo,
    ["everyone", "agents", "apps"] as const,
    "everyone"
  );
  const mode = oneOf(key, "mode", entry.mode, [
    "auto",
    "ask",
    "check",
    "log",
    "block",
  ] as const);
  const when = checkWhen(key, entry.when, true);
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
  // with an audience only tighten; rules for every agent or app always do.
  const guardrail =
    appliesTo !== "everyone" ||
    audience !== undefined ||
    mode === "block" ||
    mode === "log" ||
    mode === "check";
  if (guardrail && mode === "auto") {
    fail(
      key,
      appliesTo === "everyone"
        ? "audience needs mode ask, check, log or block."
        : `a rule for every ${appliesTo === "apps" ? "app" : "agent"} can only ask, check, log or block.`
    );
  }
  const collections = {
    everyone: "rules",
    agents: "agent_rules",
    apps: "app_rules",
  } as const;
  return {
    collection: collections[appliesTo] as PolicyCollectionId,
    wire: {
      ...scope,
      effect: EFFECT[mode],
      ...(guardrail ? { kind: "guardrail" } : {}),
      ...optionalNote(key, entry.note),
      ...(audience ? { audience } : {}),
      ...when.fields,
    },
    codePath: when.codePath,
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
      ...checkWhen(key, entry.when, false).fields,
    },
  };
}

function schemaRule(key: string, entry: Record<string, unknown>) {
  onlyFields(key, entry, ["action", "mode"]);
  const action = oneOf(key, "action", entry.action, SCHEMA_ACTIONS);
  const mode = oneOf(key, "mode", entry.mode, [
    "auto",
    "ask",
    "block",
  ] as const);
  return { effects: { [action]: EFFECT[mode] } };
}

/**
 * Validate `policies` and resolve each entry to the collection row it manages.
 * With a project id, each entry is stored as `<id>/<key>`.
 */
export function mapPolicies(
  policies: unknown,
  projectId?: string
): DesiredPolicy[] {
  if (!Array.isArray(policies)) {
    throw new ValidationError("policies must be a list of policy entries.");
  }
  if (projectId !== undefined) checkProjectId(projectId);
  const seen = new Set<string>();
  const schemaActions = new Map<unknown, string>();
  return policies.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new ValidationError(`policies[${index}] must be an object.`);
    }
    const local = entry.key;
    if (typeof local !== "string" || !CONFIG_KEY.test(local)) {
      throw new ValidationError(
        `policies[${index}].key must be 1-128 letters, digits, '.', '_' or '-', starting and ending with a letter or digit.`
      );
    }
    if (seen.has(local))
      fail(local, "key is declared twice; keys must be unique in the project.");
    seen.add(local);
    const key = projectId === undefined ? local : `${projectId}/${local}`;
    if (key.length > 128) {
      fail(
        local,
        `stored with the project id as "${key}", which is longer than 128 characters. Shorten the key or the id.`
      );
    }
    switch (entry.kind) {
      case "usage_limit":
        return {
          key,
          collection: "usage_limits",
          wire: { ...usageLimit(key, entry), config_key: key },
        };
      case "rule": {
        const { collection, wire, codePath } = permissionRule(key, entry);
        return {
          key,
          collection,
          wire: { ...wire, config_key: key },
          ...(codePath === undefined ? {} : { sourcePath: codePath }),
        };
      }
      case "message_rule": {
        const { collection, wire } = messageRule(key, entry);
        return { key, collection, wire: { ...wire, config_key: key } };
      }
      case "schema_rule": {
        const owner = schemaActions.get(entry.action);
        if (owner !== undefined) {
          fail(key, `"${owner}" already declares ${String(entry.action)}.`);
        }
        schemaActions.set(entry.action, key);
        return {
          key,
          collection: "schema",
          wire: { ...schemaRule(key, entry), config_key: key },
        };
      }
      case "custom": {
        const { wire, sourcePath } = customPolicy(key, entry);
        return {
          key,
          collection: "usage_limits",
          wire: { ...wire, config_key: key },
          sourcePath,
        };
      }
      default:
        return fail(
          key,
          "kind must be usage_limit, custom, rule, message_rule or schema_rule."
        );
    }
  });
}

// ── Remote ─────────────────────────────────────────────────────────────────

function hintOnForbidden(error: unknown): never {
  if (
    error instanceof ApiError &&
    (error.status === 401 || error.status === 403)
  ) {
    throw new Error(POLICIES_WRITE_HINT);
  }
  throw error;
}

async function readCollection(
  client: ApplyClient,
  id: RuleCollectionId
): Promise<RemotePolicyCollection> {
  try {
    return await client.getPolicyCollection(POLICY_COLLECTION_QUERY[id]);
  } catch (error) {
    return hintOnForbidden(error);
  }
}

async function readSchemaRules(client: ApplyClient) {
  const floor = await client.getPolicyFloor().catch(hintOnForbidden);
  const workspace = floor.filter(
    (row) =>
      row.resource_class === "entity_schema" &&
      row.principal_kind === null &&
      row.entity_type_slug == null
  );
  const page = workspace.find((row) => typeof row.config_key !== "string");
  return {
    schema: workspace.filter((row) => typeof row.config_key === "string"),
    ...(page ? { schemaPage: page } : {}),
  };
}

/**
 * Read every collection a config key can live in, so an entry that changes
 * kind is planned as a move. A token without policies:write is refused by the
 * first read, before apply changes anything.
 */
export async function fetchRemotePolicies(
  client: ApplyClient
): Promise<RemotePolicies> {
  const collections = {} as Record<RuleCollectionId, RemotePolicyCollection>;
  for (const id of RULE_COLLECTIONS) {
    collections[id] = await readCollection(client, id);
  }
  return { collections, ...(await readSchemaRules(client)) };
}

interface RemoteKeyed {
  key: string;
  collection: PolicyCollectionId;
  rule: Record<string, unknown>;
  invalid?: boolean;
}

/** The stored keyed entries this project owns, wherever they live. */
function remoteKeyed(
  remote: RemotePolicies,
  projectId: string | undefined
): RemoteKeyed[] {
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
  return keyed.filter((entry) => ownsKey(entry.key, projectId));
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
  // A custom entry stores keep_call_history only when it is on.
  return rest.policy === "custom"
    ? { ...rest, keep_call_history: rest.keep_call_history === true }
    : rest;
}

/** A classify condition's identity: classifier, field and accepted values, as the server hashes it for replay. */
function classifyIdentity(condition: Record<string, unknown>): string {
  return canonical([
    condition.classify,
    condition.field,
    Array.isArray(condition.is) ? [...condition.is].sort() : condition.is,
  ]);
}

/**
 * A classify condition without a `model` runs on the model the server pinned
 * when it was first stored. Keep that pin, matching stored conditions by
 * identity (classifier, field, accepted values) rather than position, so an
 * unchanged condition plans a no-op and an unrelated edit never re-pins it to
 * a newer workspace default. Within one identity, conditions that name a model
 * first claim a stored condition with that model; conditions without one then
 * take the remaining stored pins in stored order. A condition left unmatched
 * gets no pin, and the server picks the workspace default.
 */
function keepStoredModels(
  wire: Record<string, unknown>,
  stored: Record<string, unknown>
): Record<string, unknown> {
  if (!Array.isArray(wire.when) || !Array.isArray(stored.when)) return wire;
  const pins = new Map<string, Array<{ model: string; taken: boolean }>>();
  for (const before of stored.when as unknown[]) {
    if (!isRecord(before) || typeof before.classify !== "string") continue;
    if (typeof before.model !== "string") continue;
    const identity = classifyIdentity(before);
    pins.set(identity, [
      ...(pins.get(identity) ?? []),
      { model: before.model, taken: false },
    ]);
  }
  const conditions = wire.when as unknown[];
  const isClassify = (
    condition: unknown
  ): condition is Record<string, unknown> =>
    isRecord(condition) && typeof condition.classify === "string";
  for (const condition of conditions) {
    if (!isClassify(condition) || condition.model === undefined) continue;
    const pin = pins
      .get(classifyIdentity(condition))
      ?.find((entry) => !entry.taken && entry.model === condition.model);
    if (pin) pin.taken = true;
  }
  return {
    ...wire,
    when: conditions.map((condition) => {
      if (!isClassify(condition) || condition.model !== undefined) {
        return condition;
      }
      const pin = pins
        .get(classifyIdentity(condition))
        ?.find((entry) => !entry.taken);
      if (!pin) return condition;
      pin.taken = true;
      return { ...condition, model: pin.model };
    }),
  };
}

/**
 * Conditions all have to hold, so their order does not change a rule: compare
 * them as a set, and leave a stored rule alone when only the order differs.
 */
function orderFree(value: Record<string, unknown>): Record<string, unknown> {
  return Array.isArray(value.when)
    ? { ...value, when: value.when.map(canonical).sort() }
    : value;
}

const SCHEMA_ACTION_WHAT: Record<string, string> = {
  create_type: "create record types",
  update_type: "edit record types",
  delete_type: "delete record types",
  create_relationship_type: "create relationship types",
  update_relationship_type: "edit relationship types",
  delete_relationship_type: "delete relationship types",
};

/** What a connector or message rule covers, without what it decides. */
function coverage(rule: Record<string, unknown>): string {
  const operation =
    typeof rule.operation_key === "string" ? rule.operation_key : null;
  const when = Array.isArray(rule.when) ? rule.when.map(canonical).sort() : [];
  return canonical({
    connector_key: operation
      ? operation.slice(0, operation.indexOf("::"))
      : (rule.connector_key ?? null),
    connection_id: rule.connection_id ?? null,
    operation_key: operation,
    operation_category: rule.operation_category ?? null,
    kind: rule.kind ?? "grant",
    audience: rule.audience ?? null,
    hook: rule.hook ?? null,
    tools: rule.tools ?? null,
    when,
  });
}

function isClassify(condition: unknown): condition is Record<string, unknown> {
  return isRecord(condition) && typeof condition.classify === "string";
}

/**
 * Whether two rules may be the same rule once the server fills in models. The
 * server gives a classify condition without a model the workspace default
 * before it checks, and apply never infers that default (a workspace may have
 * none flagged, or this apply may change it). So this errs towards a match:
 * everything but the classify conditions must match exactly, and the classify
 * conditions must pair one-to-one with the same classifier, field and values,
 * where explicit models are equal and a missing model matches any model.
 */
function mayBeSameRule(
  declared: Record<string, unknown>,
  page: Record<string, unknown>
): boolean {
  const conditions = (rule: Record<string, unknown>) =>
    Array.isArray(rule.when) ? (rule.when as unknown[]) : [];
  const rest = (rule: Record<string, unknown>) =>
    coverage({
      ...rule,
      when: conditions(rule).filter((condition) => !isClassify(condition)),
    });
  if (rest(declared) !== rest(page)) return false;
  type Group = { models: Map<string, number>; any: number; size: number };
  const groups = (rule: Record<string, unknown>) => {
    const byIdentity = new Map<string, Group>();
    for (const condition of conditions(rule).filter(isClassify)) {
      const identity = classifyIdentity(condition);
      const group = byIdentity.get(identity) ?? {
        models: new Map(),
        any: 0,
        size: 0,
      };
      group.size += 1;
      if (typeof condition.model === "string") {
        group.models.set(
          condition.model,
          (group.models.get(condition.model) ?? 0) + 1
        );
      } else {
        group.any += 1;
      }
      byIdentity.set(identity, group);
    }
    return byIdentity;
  };
  const mine = groups(declared);
  const theirs = groups(page);
  if (mine.size !== theirs.size) return false;
  for (const [identity, a] of mine) {
    const b = theirs.get(identity);
    if (!b || a.size !== b.size) return false;
    // Pair equal models first; what is left on each side needs the other
    // side's missing models.
    let paired = 0;
    for (const [model, count] of a.models) {
      paired += Math.min(count, b.models.get(model) ?? 0);
    }
    if (a.size - a.any - paired > b.any || b.size - b.any - paired > a.any) {
      return false;
    }
  }
  return true;
}

function describeRule(rule: Record<string, unknown>): string {
  const what =
    rule.operation_key ?? rule.operation_category ?? rule.hook ?? "any action";
  const where =
    rule.connection_id != null
      ? ` on connection ${rule.connection_id}`
      : rule.connector_key
        ? ` on ${rule.connector_key}`
        : "";
  return `${String(what)}${where}`;
}

/**
 * Refuse, before apply writes anything, a declared policy that decides what a
 * rule set in the Policies page already decides; the server would refuse its
 * collection part way through apply. A schema rule owns only its action: the
 * page's schema rule clashes only where it departs from the default (Auto).
 */
function checkPageCollisions(
  desired: DesiredPolicy[],
  remote: RemotePolicies
): void {
  for (const policy of desired) {
    if (policy.collection === "schema") {
      const page = remote.schemaPage?.effects;
      if (!isRecord(page)) continue;
      const effects = policy.wire.effects as Record<string, string>;
      for (const action of Object.keys(effects)) {
        const effect = page[action];
        if (effect === undefined || effect === "auto") continue;
        const title = Object.keys(page)
          .filter((other) => page[other] === effect)
          .map((other) => SCHEMA_ACTION_WHAT[other] ?? other);
        const listed =
          title.length <= 1
            ? title.join("")
            : `${title.slice(0, -1).join(", ")} or ${title[title.length - 1]}`;
        fail(
          policy.key,
          `the schema rule "${listed.charAt(0).toUpperCase()}${listed.slice(1)}" in Settings → Policies already decides ${action}. Remove one of them.`
        );
      }
      continue;
    }
    // Usage limits are separate counters: two never decide the same thing.
    if (policy.collection === "usage_limits") continue;
    const collection = remote.collections[policy.collection];
    const clash = collection?.rules.find(
      (rule) =>
        typeof rule.config_key !== "string" && mayBeSameRule(policy.wire, rule)
    );
    if (clash && coverage(clash) !== coverage(policy.wire)) {
      throw new ValidationError(
        `Rule '${policy.key}' overlaps the page rule '${describeRule(clash)}' that uses the same classifier. Set \`model\` on '${policy.key}' so they can be told apart.`
      );
    }
    if (clash) {
      fail(
        policy.key,
        `a rule set in Settings → Policies (${describeRule(clash)}) already covers the same actions. Remove one of them.`
      );
    }
  }
}

/**
 * Plan this project's keyed policies. `projectId` scopes it: only keys this
 * project owns are compared, and only those are pruned.
 */
export function diffPolicies(
  desired: DesiredPolicy[],
  remote: RemotePolicies,
  prune: boolean,
  projectId?: string
): PolicyDiffRow[] {
  const stored = new Map(
    remoteKeyed(remote, projectId).map((entry) => [entry.key, entry])
  );
  // A condition without a model keeps the model its stored rule was pinned to;
  // check collisions with the models apply will send.
  const pinned = desired.map((policy) => {
    const current = stored.get(policy.key);
    return current
      ? { ...policy, wire: keepStoredModels(policy.wire, current.rule) }
      : policy;
  });
  checkPageCollisions(pinned, remote);
  const rows: PolicyDiffRow[] = [];
  for (const policy of pinned) {
    const current = stored.get(policy.key);
    const wire = policy.wire;
    const verb = !current
      ? "create"
      : !current.invalid &&
          current.collection === policy.collection &&
          canonical(orderFree(comparable(current.collection, current.rule))) ===
            canonical(orderFree(wire))
        ? "noop"
        : "update";
    rows.push({
      kind: "policy",
      verb,
      id: policy.key,
      collection: policy.collection,
      desired: wire,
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

/** A collection body as it is stored, or as phase 1 left it. */
interface CollectionBody {
  revision: string;
  rules: Record<string, unknown>[];
  delete_invalid?: string[];
}

function conflictMessage(error: ApiError): string {
  return `Policies changed since this apply read them, or a declared policy collides with one set in the Policies page: ${error.message}. Run lobu apply again to plan against the current policies.`;
}

async function putCollection(
  client: ApplyClient,
  id: RuleCollectionId,
  body: CollectionBody
) {
  try {
    await client.putPolicyCollection(POLICY_COLLECTION_QUERY[id], { ...body });
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) {
      throw new Error(conflictMessage(error));
    }
    throw error;
  }
}

/** The collection without the keys leaving it, deleting those it cannot read. */
function withoutDeparting(
  collection: RemotePolicyCollection,
  departing: ReadonlySet<string>
): CollectionBody {
  const deleteInvalid = (collection.invalid ?? [])
    .filter(
      (rule) =>
        typeof rule.config_key === "string" && departing.has(rule.config_key)
    )
    .map((rule) => String(rule.budget_id));
  return {
    revision: collection.revision,
    rules: collection.rules.filter(
      (rule) =>
        typeof rule.config_key !== "string" || !departing.has(rule.config_key)
    ),
    ...(deleteInvalid.length > 0 ? { delete_invalid: deleteInvalid } : {}),
  };
}

/** The collection with its arriving and updated entries in place of any stored ones. */
function withArrivals(
  collection: CollectionBody,
  incoming: ChangedPolicyRow[]
): CollectionBody {
  const replaced = new Set(incoming.map((row) => row.id));
  return {
    ...collection,
    rules: [
      ...collection.rules.filter(
        (rule) =>
          typeof rule.config_key !== "string" || !replaced.has(rule.config_key)
      ),
      ...incoming.map((row) => row.desired ?? {}),
    ],
  };
}

/**
 * One write's dry run. `movedIn` answers whether a `policy_conflict` is the
 * key of an entry this apply moves in from another collection, which is
 * still stored there until phase 1 runs for real: every collection checks a
 * key held elsewhere last, so all its other checks have passed.
 */
async function dryRun(
  write: () => Promise<void>,
  movedIn?: () => Promise<boolean>
): Promise<void> {
  try {
    await write();
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (
      movedIn &&
      error.status === 409 &&
      error.code === "policy_conflict" &&
      (await movedIn())
    ) {
      return;
    }
    if (error.status === 409) {
      throw new Error(`Nothing was applied. ${conflictMessage(error)}`);
    }
    throw new ApiError(
      `Nothing was applied: ${error.message}`,
      error.status,
      error.code
    );
  }
}

/**
 * Run every planned write as a dry run, in plan order, before any is made:
 * a validation error anywhere stops apply with nothing written. A collection
 * phase 1 writes is checked in phase 2 as phase 1 leaves it.
 */
async function validatePolicyWrites(
  client: ApplyClient,
  remote: RemotePolicies,
  departing: Map<PolicyCollectionId, Set<string>>,
  arriving: Map<PolicyCollectionId, ChangedPolicyRow[]>
): Promise<void> {
  for (const [id, keys] of departing) {
    if (id === "schema") {
      for (const key of keys) {
        await dryRun(() => client.deleteSchemaPolicy(key, { dryRun: true }));
      }
    } else {
      await dryRun(() =>
        client.putPolicyCollection(
          POLICY_COLLECTION_QUERY[id],
          { ...withoutDeparting(remote.collections[id], keys) },
          { dryRun: true }
        )
      );
    }
  }
  for (const [id, incoming] of arriving) {
    const moved = (row: ChangedPolicyRow) =>
      row.remoteCollection !== undefined && row.remoteCollection !== id;
    if (id === "schema") {
      for (const row of incoming) {
        // A schema rule's only policy_conflict is its key held elsewhere.
        await dryRun(
          () => client.putSchemaPolicy(row.desired ?? {}, { dryRun: true }),
          moved(row) ? async () => true : undefined
        );
      }
      continue;
    }
    const stored = remote.collections[id];
    const left = departing.get(id);
    const base = left
      ? withoutDeparting(stored, left)
      : { revision: stored.revision, rules: stored.rules };
    await dryRun(
      () =>
        client.putPolicyCollection(
          POLICY_COLLECTION_QUERY[id],
          { ...withArrivals(base, incoming) },
          { dryRun: true }
        ),
      // A stale revision is the other policy_conflict: re-read to rule it out.
      incoming.some(moved)
        ? async () =>
            (await readCollection(client, id)).revision === stored.revision
        : undefined
    );
  }
}

/**
 * Write the planned policy changes in two phases, so keys can move between
 * collections (a kind change, or two entries swapping kinds):
 *
 * 1. Every collection a key leaves (pruned or moved) is written without its
 *    departing keys, with the revision this apply planned against.
 * 2. Every collection with arrivals or updates is written with them. A
 *    collection phase 1 already wrote is read again first.
 *
 * Every write is first run as a dry run, so a validation error anywhere
 * leaves every policy as it was. Rules created in the Policies page and keyed
 * rules left alone are sent back exactly as stored. A run that fails part way
 * on a network or server failure converges when re-run: the next plan reads
 * where each key now lives.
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
  const leaving = changed.filter(
    (row) =>
      row.remoteCollection !== undefined &&
      (row.verb === "delete" || row.remoteCollection !== row.collection)
  );
  const departing = new Map<PolicyCollectionId, Set<string>>();
  for (const row of leaving) {
    const keys = departing.get(row.remoteCollection!) ?? new Set<string>();
    keys.add(row.id);
    departing.set(row.remoteCollection!, keys);
  }
  const arriving = new Map<PolicyCollectionId, ChangedPolicyRow[]>();
  for (const row of changed) {
    if (row.verb === "delete") continue;
    arriving.set(row.collection, [
      ...(arriving.get(row.collection) ?? []),
      row,
    ]);
  }

  await validatePolicyWrites(client, remote, departing, arriving);

  // Phase 1: departures.
  for (const [id, keys] of departing) {
    if (id === "schema") {
      for (const key of keys) await client.deleteSchemaPolicy(key);
    } else {
      await putCollection(
        client,
        id,
        withoutDeparting(remote.collections[id], keys)
      );
    }
    for (const row of leaving) {
      if (row.remoteCollection === id && row.verb === "delete") report(row);
    }
  }

  // Phase 2: arrivals and updates.
  for (const [id, incoming] of arriving) {
    if (id === "schema") {
      for (const row of incoming)
        await client.putSchemaPolicy(row.desired ?? {});
    } else {
      const collection = departing.has(id)
        ? await readCollection(client, id)
        : remote.collections[id];
      await putCollection(
        client,
        id,
        withArrivals(
          { revision: collection.revision, rules: collection.rules },
          incoming
        )
      );
    }
    for (const row of incoming) report(row);
  }
}
