import { describe, expect, test } from "bun:test";
import {
  type MessagePayload,
  type WorkerTokenData,
  verifyWorkerToken,
} from "@lobu/core";
import { mintTurnToken } from "../orchestration/agent-turn-producer.js";
import { assertRoutableInteraction } from "../interactions.js";

// Token mint/verify round-trips through encrypt(), which reads ENCRYPTION_KEY
// lazily at call time. Provide a deterministic test key (CI's integration job
// sets it; this keeps the file runnable standalone, matching repo convention).
process.env.ENCRYPTION_KEY ??=
  "0000000000000000000000000000000000000000000000000000000000000000";

/**
 * Drives the REAL mint an agent turn runs on (`mintTurnToken`) and asserts it
 * carries everything the verified-worker-token consumers read:
 *
 *   - `assertRoutableInteraction` (gateway/interactions.ts) → connectionId
 *   - interaction route (routes/internal/interactions.ts)   → source, platform,
 *     teamId, channelId, conversationId, userId
 *   - files route   → connectionId, platform, teamId
 *   - images/audio  → agentId
 *   - device-auth   → organizationId
 *   - snapshot      → runId
 *
 * A claim a consumer needs but the mint omits is the #1274 class of bug, where
 * a missing connectionId made every chat `ask_user` fail. Add a consumer that
 * reads a new claim, add it here.
 */

const CONN = "cfa916c95eb64939";

const REQUIRED: Array<keyof WorkerTokenData> = [
  "userId",
  "conversationId",
  "channelId",
  "teamId",
  "agentId",
  "organizationId",
  "platform",
  "connectionId",
  "responseThreadId",
  // Headless run origin — interaction cards stamped headless skip the
  // SSE-owner gate; absent → owner-gated card dead-letters on a headless run.
  "source",
];

// A headless source, so the mint resolves no chat sender and needs no database.
const base = {
  messageId: "message-1",
  messageText: "hi",
  userId: "U_USER",
  conversationId: "slack:DM:123.456",
  channelId: "slack:DM",
  teamId: "T_TEAM",
  agentId: "crm",
  organizationId: "org_lobucrm",
  platform: "slack",
  platformMetadata: {
    connectionId: CONN,
    source: "automation-run",
    responseThreadId: "slack:DM:123.456",
  },
} as unknown as MessagePayload;

const mint = async (overrides: Partial<MessagePayload> = {}) =>
  verifyWorkerToken(await mintTurnToken({ ...base, ...overrides }, 42));

describe("turn token claims", () => {
  test("carries EVERY consumer-required claim", async () => {
    const decoded = await mint();
    expect(decoded).not.toBeNull();

    for (const claim of REQUIRED) {
      expect(
        decoded?.[claim],
        `the turn token omitted "${claim}" — a consumer reads it off the verified worker token (#1274)`
      ).toBeDefined();
    }
    // Run-scoped (the snapshot route requires runId equality).
    expect(decoded?.runId).toBe(42);
    expect(decoded?.connectionId).toBe(CONN);
    expect(decoded?.source).toBe("automation-run");
    expect(decoded?.responseThreadId).toBe("slack:DM:123.456");

    // The route does exactly this with the decoded context — must not throw.
    expect(() =>
      assertRoutableInteraction(decoded?.connectionId, "slack", "question")
    ).not.toThrow();
  });

  test.each(["T_NATIVE", null, 42])("native team metadata overrides the channel routing key: %s", async (teamId) => {
    const decoded = await mint({
      teamId: "slack:C_CHANNEL",
      platformMetadata: { ...base.platformMetadata, teamId },
    });
    expect(decoded?.teamId).toBe(
      typeof teamId === "string" ? teamId : undefined
    );
  });

  test("carries the egress allow AND deny claims and the nix packages", async () => {
    const decoded = await mint({
      networkConfig: {
        allowedDomains: ["api.example.com"],
        deniedDomains: ["evil.example.com"],
      },
      nixConfig: { packages: ["gh"] },
    });
    expect(decoded?.allowedDomains).toEqual(["api.example.com"]);
    // Dropping deniedDomains silently re-opens denied hosts on remote runtimes
    // (the sandbox policy subtracts them).
    expect(decoded?.deniedDomains).toEqual(["evil.example.com"]);
    // Dropping the packages leaves an authenticated CLI that was never installed.
    expect(decoded?.nixPackages).toEqual(["gh"]);
  });

  test("a chat token WITHOUT connectionId is rejected", async () => {
    const decoded = await mint({
      platformMetadata: { source: "automation-run" }, // connectionId omitted
    });
    expect(decoded?.connectionId).toBeUndefined();
    expect(() =>
      assertRoutableInteraction(decoded?.connectionId, "slack", "question")
    ).toThrow();
  });
});
