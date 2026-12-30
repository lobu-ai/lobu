/**
 * Tests that focus on diff correctness edge-cases not covered in diff.test.ts:
 *  - Idempotency: applying the same desired state twice produces all-noop on
 *    the second diff (after the first apply's creates have landed remotely).
 *  - `--only` flag: agents-only skips memory types; memory-only skips agents.
 *  - Multi-agent desired state: each agent gets its own diff rows.
 *  - Object-key ordering does NOT affect diff (canonical() sorts keys).
 */

import { describe, expect, test } from "bun:test";
import type { AgentSettings } from "@lobu/core";
import type { DesiredAgent, DesiredState } from "../desired-state.js";
import { computeDiff, type RemoteSnapshot } from "../diff.js";
import { emptyRemote, emptyState } from "./fixtures.js";

// ── Builders ─────────────────────────────────────────────────────────────────

function buildAgent(
  agentId: string,
  overrides: Partial<DesiredAgent> = {}
): DesiredAgent {
  return {
    metadata: { agentId, name: agentId },
    settings: {},
    ...overrides,
  };
}

function buildState(
  agents: DesiredAgent[],
  overrides: Partial<DesiredState> = {}
): DesiredState {
  return emptyState({
    agents,
    ...overrides,
  });
}

// ── Idempotency ───────────────────────────────────────────────────────────────

describe("computeDiff — idempotency (applying twice is a no-op)", () => {
  test("agent: first plan has creates; second plan with same desired+remote state is all-noop", () => {
    const desired = buildState([
      buildAgent("triage", {
        metadata: { agentId: "triage", name: "Triage", description: "Bot" },
      }),
    ]);

    // First diff: remote is empty → creates.
    const firstPlan = computeDiff(desired, emptyRemote());
    expect(firstPlan.counts.create).toBeGreaterThan(0);
    expect(firstPlan.counts.update).toBe(0);

    // Simulate what remote looks like after apply: agent exists, settings noop.
    const afterFirstApply: RemoteSnapshot = {
      ...emptyRemote(),
      agents: [{ agentId: "triage", name: "Triage", description: "Bot" }],
      agentSettings: new Map<string, AgentSettings | null>([["triage", null]]),
    };

    const secondPlan = computeDiff(desired, afterFirstApply);
    // No creates, no updates — only noops (and possibly drift if there were
    // extra remote resources, but there aren't here).
    expect(secondPlan.counts.create).toBe(0);
    expect(secondPlan.counts.update).toBe(0);
    expect(secondPlan.counts.drift).toBe(0);
  });

  test("entity type: same desired+remote is noop", () => {
    const desired = buildState([], {
      memorySchema: {
        entityTypes: [
          {
            slug: "company",
            name: "Company",
            required: ["name"],
            properties: { name: { type: "string" } },
          },
        ],
        relationshipTypes: [],
      },
    });

    const afterFirstApply: RemoteSnapshot = {
      ...emptyRemote(),
      entityTypes: [
        {
          slug: "company",
          name: "Company",
          required: ["name"],
          properties: { name: { type: "string" } },
        },
      ],
    };

    const secondPlan = computeDiff(desired, afterFirstApply);
    expect(secondPlan.counts.create).toBe(0);
    expect(secondPlan.counts.update).toBe(0);
  });

  test("derived entity type: same backing_sql is a noop (no persisted inference)", () => {
    // A derived type stores only backing.sql — measure roles are classified on
    // read, never persisted — so a re-apply is a plain, churn-free noop.
    const sql =
      "SELECT company_id, SUM(amount) AS spend FROM events GROUP BY company_id";
    const desired = buildState([], {
      memorySchema: {
        entityTypes: [
          { slug: "subscription", name: "Subscription", backing: { sql } },
        ],
        relationshipTypes: [],
      },
    });

    const afterFirstApply: RemoteSnapshot = {
      ...emptyRemote(),
      entityTypes: [
        { slug: "subscription", name: "Subscription", backing: { sql } },
      ],
    };

    const plan = computeDiff(desired, afterFirstApply);
    const row = plan.rows.find((r) => r.kind === "entity-type");
    expect(row?.verb).toBe("noop");
    expect(plan.counts.update).toBe(0);
  });

  test("derived entity type: a changed backing_sql is an update", () => {
    const desired = buildState([], {
      memorySchema: {
        entityTypes: [
          {
            slug: "subscription",
            name: "Subscription",
            backing: { sql: "SELECT 2 AS x FROM events" },
          },
        ],
        relationshipTypes: [],
      },
    });
    const remote: RemoteSnapshot = {
      ...emptyRemote(),
      entityTypes: [
        {
          slug: "subscription",
          name: "Subscription",
          backing: { sql: "SELECT 1 AS x FROM events" },
        },
      ],
    };
    const plan = computeDiff(desired, remote);
    const row = plan.rows.find((r) => r.kind === "entity-type");
    expect(row?.verb).toBe("update");
    if (row?.kind === "entity-type")
      expect(row.changedFields).toContain("backing");
  });

  test("entity type: same declared metrics is a noop (round-trips verbatim)", () => {
    const metrics = {
      eventSets: { charges: { by: "alias" as const, field: "metadata->>'d'" } },
      measures: {
        spend: {
          eventSet: "charges",
          agg: "sum" as const,
          expr: "(metadata->>'a')::numeric",
          description: "Spend.",
        },
      },
    };
    const desired = buildState([], {
      memorySchema: {
        entityTypes: [{ slug: "company", name: "Company", metrics }],
        relationshipTypes: [],
      },
    });
    const afterFirstApply: RemoteSnapshot = {
      ...emptyRemote(),
      // Remote hoists metrics_config verbatim — structurally identical to desired.
      entityTypes: [{ slug: "company", name: "Company", metrics }],
    };
    const plan = computeDiff(desired, afterFirstApply);
    const row = plan.rows.find((r) => r.kind === "entity-type");
    expect(row?.verb).toBe("noop");
    expect(plan.counts.update).toBe(0);
  });

  test("entity type: a changed measure is an update (metrics diffed)", () => {
    const desired = buildState([], {
      memorySchema: {
        entityTypes: [
          {
            slug: "company",
            name: "Company",
            metrics: {
              measures: {
                spend: {
                  eventSet: "charges",
                  agg: "sum",
                  expr: "x",
                  description: "v2",
                },
              },
            },
          },
        ],
        relationshipTypes: [],
      },
    });
    const remote: RemoteSnapshot = {
      ...emptyRemote(),
      entityTypes: [
        {
          slug: "company",
          name: "Company",
          metrics: {
            measures: {
              spend: { eventSet: "charges", agg: "count", description: "v1" },
            },
          },
        },
      ],
    };
    const plan = computeDiff(desired, remote);
    const row = plan.rows.find((r) => r.kind === "entity-type");
    expect(row?.verb).toBe("update");
    if (row?.kind === "entity-type")
      expect(row.changedFields).toContain("metrics");
  });

  test("entity type: same declared eventKinds is a noop (round-trips verbatim)", () => {
    const eventKinds = {
      valuation: {
        description: "A valuation snapshot",
        metadataSchema: {
          type: "object",
          properties: { amount: { "x-table-column": 1 } },
        },
      },
    };
    const desired = buildState([], {
      memorySchema: {
        entityTypes: [{ slug: "deal", name: "Deal", eventKinds }],
        relationshipTypes: [],
      },
    });
    const afterFirstApply: RemoteSnapshot = {
      ...emptyRemote(),
      // Remote hoists event_kinds verbatim — structurally identical to desired.
      entityTypes: [{ slug: "deal", name: "Deal", eventKinds }],
    };
    const plan = computeDiff(desired, afterFirstApply);
    const row = plan.rows.find((r) => r.kind === "entity-type");
    expect(row?.verb).toBe("noop");
    expect(plan.counts.update).toBe(0);
  });

  test("entity type: a changed eventKind is an update (eventKinds diffed)", () => {
    const desired = buildState([], {
      memorySchema: {
        entityTypes: [
          {
            slug: "deal",
            name: "Deal",
            eventKinds: { note: { description: "v2" } },
          },
        ],
        relationshipTypes: [],
      },
    });
    const remote: RemoteSnapshot = {
      ...emptyRemote(),
      entityTypes: [
        {
          slug: "deal",
          name: "Deal",
          eventKinds: { note: { description: "v1" } },
        },
      ],
    };
    const plan = computeDiff(desired, remote);
    const row = plan.rows.find((r) => r.kind === "entity-type");
    expect(row?.verb).toBe("update");
    if (row?.kind === "entity-type")
      expect(row.changedFields).toContain("eventKinds");
  });

  test("entity type: omitted eventKinds is unmanaged WITHOUT prune (no churn)", () => {
    const desired = buildState([], {
      memorySchema: {
        entityTypes: [{ slug: "deal", name: "Deal" }],
        relationshipTypes: [],
      },
    });
    const remote: RemoteSnapshot = {
      ...emptyRemote(),
      // Kinds authored out-of-band (manage_entity_schema / a connector feed)
      // the config doesn't declare — must not be pruned by a partial config.
      entityTypes: [
        {
          slug: "deal",
          name: "Deal",
          eventKinds: { note: { description: "x" } },
        },
      ],
    };
    const plan = computeDiff(desired, remote);
    expect(plan.rows.find((r) => r.kind === "entity-type")?.verb).toBe("noop");
  });

  test("entity type: omitted eventKinds WITH prune clears a present remote set", () => {
    const desired = buildState([], {
      memorySchema: {
        entityTypes: [{ slug: "deal", name: "Deal" }],
        relationshipTypes: [],
      },
    });
    const remote: RemoteSnapshot = {
      ...emptyRemote(),
      entityTypes: [
        {
          slug: "deal",
          name: "Deal",
          eventKinds: { note: { description: "x" } },
        },
      ],
    };
    const plan = computeDiff(desired, remote, { prune: true });
    const row = plan.rows.find((r) => r.kind === "entity-type");
    expect(row?.verb).toBe("update");
    if (row?.kind === "entity-type")
      expect(row.changedFields).toContain("eventKinds");
  });

  test("entity type: a declared icon is diffed, converges, and an omitted one is unmanaged even under prune", () => {
    const declared = buildState([], {
      memorySchema: {
        entityTypes: [
          { slug: "deal", name: "Deal", icon: "💼", color: "#0a7" },
        ],
        relationshipTypes: [],
      },
    });
    const live = (display: { icon?: string; color?: string }) => ({
      ...emptyRemote(),
      entityTypes: [{ slug: "deal", name: "Deal", ...display }],
    });

    // A declared value that differs from live is an update of exactly that field.
    const first = computeDiff(declared, live({ icon: "📁", color: "#0a7" }));
    const row = first.rows.find((r) => r.kind === "entity-type");
    expect(row?.verb).toBe("update");
    if (row?.kind === "entity-type")
      expect(row.changedFields).toEqual(["icon"]);

    // Once live matches, a repeat apply is a noop, with or without prune.
    for (const prune of [false, true]) {
      const repeat = computeDiff(
        declared,
        live({ icon: "💼", color: "#0a7" }),
        {
          prune,
        }
      );
      expect(repeat.counts.update).toBe(0);
    }

    // A declared "" clears a live icon, and is a noop once live is cleared.
    const clearing = buildState([], {
      memorySchema: {
        entityTypes: [{ slug: "deal", name: "Deal", icon: "" }],
        relationshipTypes: [],
      },
    });
    const clearRow = computeDiff(clearing, live({ icon: "💼" })).rows.find(
      (r) => r.kind === "entity-type"
    );
    expect(clearRow?.verb).toBe("update");
    if (clearRow?.kind === "entity-type")
      expect(clearRow.changedFields).toEqual(["icon"]);
    expect(computeDiff(clearing, live({ icon: "" })).counts.update).toBe(0);
    for (const prune of [false, true])
      expect(computeDiff(clearing, live({}), { prune }).counts.update).toBe(0);

    // An icon/color set in the UI survives a config that omits them, even under prune.
    const omitted = buildState([], {
      memorySchema: {
        entityTypes: [{ slug: "deal", name: "Deal" }],
        relationshipTypes: [],
      },
    });
    const pruned = computeDiff(omitted, live({ icon: "💼", color: "#0a7" }), {
      prune: true,
    });
    expect(pruned.rows.find((r) => r.kind === "entity-type")?.verb).toBe(
      "noop"
    );
  });

  test("derived entity type: same backing.connection is a noop (external-backed)", () => {
    const sql = "SELECT org, count(*) AS n FROM customers GROUP BY org";
    const desired = buildState([], {
      memorySchema: {
        entityTypes: [
          {
            slug: "ext",
            name: "Ext",
            backing: { sql, connection: "warehouse" },
          },
        ],
        relationshipTypes: [],
      },
    });
    const afterFirstApply: RemoteSnapshot = {
      ...emptyRemote(),
      entityTypes: [
        { slug: "ext", name: "Ext", backing: { sql, connection: "warehouse" } },
      ],
    };
    const plan = computeDiff(desired, afterFirstApply);
    const row = plan.rows.find((r) => r.kind === "entity-type");
    expect(row?.verb).toBe("noop");
    expect(plan.counts.update).toBe(0);
  });

  test("derived entity type: adding backing.connection (internal → external) is an update", () => {
    const sql = "SELECT 1 AS x FROM events";
    const desired = buildState([], {
      memorySchema: {
        entityTypes: [
          {
            slug: "ext",
            name: "Ext",
            backing: { sql, connection: "warehouse" },
          },
        ],
        relationshipTypes: [],
      },
    });
    const remote: RemoteSnapshot = {
      ...emptyRemote(),
      entityTypes: [{ slug: "ext", name: "Ext", backing: { sql } }],
    };
    const plan = computeDiff(desired, remote);
    const row = plan.rows.find((r) => r.kind === "entity-type");
    expect(row?.verb).toBe("update");
    if (row?.kind === "entity-type")
      expect(row.changedFields).toContain("backing");
  });
});

// ── --only flag ───────────────────────────────────────────────────────────────

describe("computeDiff — --only flag", () => {
  const agentDesired = buildState(
    [buildAgent("triage", { metadata: { agentId: "triage", name: "Triage" } })],
    {
      memorySchema: {
        entityTypes: [{ slug: "company", name: "Company" }],
        relationshipTypes: [{ slug: "works_at", name: "Works At" }],
      },
    }
  );

  test("only=agents: agent rows included, entity-type and relationship-type rows excluded", () => {
    const plan = computeDiff(agentDesired, emptyRemote(), { only: "agents" });
    expect(plan.rows.some((r) => r.kind === "agent")).toBe(true);
    expect(plan.rows.some((r) => r.kind === "entity-type")).toBe(false);
    expect(plan.rows.some((r) => r.kind === "relationship-type")).toBe(false);
    expect(plan.rows.some((r) => r.kind === "automation")).toBe(false);
  });

  test("only=memory: entity-type rows included, agent rows excluded", () => {
    const plan = computeDiff(agentDesired, emptyRemote(), { only: "memory" });
    expect(plan.rows.some((r) => r.kind === "entity-type")).toBe(true);
    expect(plan.rows.some((r) => r.kind === "relationship-type")).toBe(true);
    expect(plan.rows.some((r) => r.kind === "agent")).toBe(false);
    expect(plan.rows.some((r) => r.kind === "settings")).toBe(false);
  });

  test("only=memory: connector rows excluded too", () => {
    const stateWithConnectors = buildState([], {
      memorySchema: {
        entityTypes: [{ slug: "company", name: "Company" }],
        relationshipTypes: [],
      },
      connectors: {
        definitions: [
          {
            key: "hackernews",
            sourcePath: "/proj/connectors/hackernews.connector.ts",
            sourceCode: "export default class {}",
            sourceFile: "connectors/hackernews.connector.ts",
          },
        ],
        authProfiles: [],
        connections: [],
      },
    });
    const plan = computeDiff(stateWithConnectors, emptyRemote(), {
      only: "memory",
    });
    expect(plan.rows.some((r) => r.kind === "connector-definition")).toBe(
      false
    );
  });
});

// ── Multi-agent desired state ─────────────────────────────────────────────────

describe("computeDiff — multiple agents", () => {
  test("each agent gets its own create rows", () => {
    const desired = buildState([buildAgent("alpha"), buildAgent("beta")]);

    const plan = computeDiff(desired, emptyRemote());
    const agentRows = plan.rows.filter((r) => r.kind === "agent");
    expect(agentRows.map((r) => r.id).sort()).toEqual(["alpha", "beta"]);
    // 2 agents + 2 settings = 4 creates minimum
    expect(plan.counts.create).toBeGreaterThanOrEqual(4);
  });
});

// ── Canonical key-ordering in deepEqual ───────────────────────────────────────

describe("computeDiff — deepEqual is key-order agnostic", () => {
  test("settings with nested object key-order difference produce noop", () => {
    const desired = buildState([
      buildAgent("triage", {
        metadata: { agentId: "triage", name: "Triage" },
        settings: {
          networkConfig: {
            allowedDomains: ["api.example.com"],
            deniedDomains: ["denied.example.com"],
          },
        },
      }),
    ]);

    const remote: RemoteSnapshot = {
      ...emptyRemote(),
      agents: [{ agentId: "triage", name: "Triage" }],
      agentSettings: new Map<string, AgentSettings | null>([
        [
          "triage",
          {
            // Same values, different object-key order.
            networkConfig: {
              deniedDomains: ["denied.example.com"],
              allowedDomains: ["api.example.com"],
            },
            updatedAt: 0,
          },
        ],
      ]),
    };

    const plan = computeDiff(desired, remote);
    const settingsRow = plan.rows.find((r) => r.kind === "settings");
    expect(settingsRow?.verb).toBe("noop");
  });
});

// ── Counts aggregate correctly ────────────────────────────────────────────────

// ── Settings: noop when no fields differ ─────────────────────────────────────

describe("computeDiff — settings noop edge cases", () => {
  test("soulMd change is detected as a settings update", () => {
    const desired = buildState([
      buildAgent("triage", {
        metadata: { agentId: "triage", name: "Triage" },
        settings: { soulMd: "You are helpful." },
      }),
    ]);

    const remote: RemoteSnapshot = {
      ...emptyRemote(),
      agents: [{ agentId: "triage", name: "Triage" }],
      agentSettings: new Map<string, AgentSettings | null>([
        ["triage", { soulMd: "Old soul content.", updatedAt: 0 }],
      ]),
    };

    const plan = computeDiff(desired, remote);
    const settingsRow = plan.rows.find((r) => r.kind === "settings");
    expect(settingsRow?.verb).toBe("update");
    if (settingsRow?.kind === "settings") {
      expect(settingsRow.changedFields).toContain("soulMd");
    }
  });
});
