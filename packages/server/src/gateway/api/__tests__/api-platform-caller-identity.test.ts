/**
 * The API platform adapter must bind a turn to the AUTHENTICATED caller.
 *
 * The enqueued `userId` is carried by the worker token as the turn's requester,
 * so any identity the adapter *derives* (previously `api-${token.slice(0, 8)}`)
 * is one no real caller can ever present. A caller with a Lobu account is also
 * who the turn's tools act as.
 */

import { beforeAll, expect, mock, test } from "bun:test";
import type { MessagePayload } from "@lobu/core";
import {
  ensureDbForGatewayTests,
  resetTestDatabase,
  seedAgentRow,
  seedOrgMembership,
} from "../../__tests__/helpers/db-setup.js";
import { ApiPlatform } from "../platform.js";

beforeAll(async () => {
  await ensureDbForGatewayTests();
  await resetTestDatabase();
  await seedAgentRow("agent-1", { organizationId: "org-1" });
  for (const userId of ["user-real", "user-a", "user-b"]) {
    await seedOrgMembership("org-1", userId, "member");
  }
});

function makePlatform(enqueued: MessagePayload[], session: unknown = null) {
  const platform = Object.create(ApiPlatform.prototype) as ApiPlatform;
  Object.assign(platform, {
    services: {
      getSessionManager: () => ({
        getSession: async () => session,
        setSession: mock(async () => {}),
        touchSession: async () => {},
      }),
      getQueueProducer: () => ({
        enqueueMessage: mock(async (payload: MessagePayload) => {
          enqueued.push(payload);
        }),
      }),
      getPublicGatewayUrl: () => "http://localhost:8787",
      getAgentSettingsStore: () => ({ getSettings: async () => null }),
    },
  });
  return platform;
}

const OPTIONS = {
  agentId: "agent-1",
  organizationId: "org-1",
  channelId: "agent-1",
  conversationId: "agent-1",
  teamId: "api",
};

test("sendMessage enqueues the authenticated caller, not a token digest", async () => {
  const enqueued: MessagePayload[] = [];
  const platform = makePlatform(enqueued);

  await platform.sendMessage("token-abcdefghijkl", "hi", {
    ...OPTIONS,
    callerUserId: "user-real",
  });

  expect(enqueued).toHaveLength(1);
  expect(enqueued[0]!.userId).toBe("user-real");
  // RED before the fix: this was `api-token-ab`, an identity derived from the
  // token bytes that no caller could present.
  expect(enqueued[0]!.userId).not.toBe("api-token-ab");
  expect(enqueued[0]!.userId).not.toStartWith("api-");
  expect(enqueued[0]!.platformMetadata.webActorUserId).toBe("user-real");
  // The conversation is keyed by agent, so nobody's personal memory opens.
  expect(enqueued[0]!.platformMetadata).not.toHaveProperty("webPersonalReader");
});

test("a caller without a Lobu account names nobody to act as", async () => {
  const enqueued: MessagePayload[] = [];
  await makePlatform(enqueued).sendMessage("token-abcdefghijkl", "hi", {
    ...OPTIONS,
    callerUserId: "provider-subject",
  });

  expect(enqueued[0]!.userId).toBe("provider-subject");
  expect(enqueued[0]!.platformMetadata).not.toHaveProperty("webActorUserId");
});

test("the created session records the same caller identity it enqueues", async () => {
  // The worker token carries the enqueued userId, but the session is what
  // later routes authorize against. If the two disagree the turn's requester
  // is an identity the session never had.
  const enqueued: MessagePayload[] = [];
  const sessions: Array<{ userId: string; threadCreator?: string }> = [];
  const platform = Object.create(ApiPlatform.prototype) as ApiPlatform;
  Object.assign(platform, {
    services: {
      getSessionManager: () => ({
        getSession: async () => null,
        setSession: mock(
          async (s: { userId: string; threadCreator?: string }) => {
            sessions.push(s);
          },
        ),
        touchSession: async () => {},
      }),
      getQueueProducer: () => ({
        enqueueMessage: mock(async (payload: MessagePayload) => {
          enqueued.push(payload);
        }),
      }),
      getPublicGatewayUrl: () => "http://localhost:8787",
      getAgentSettingsStore: () => ({ getSettings: async () => null }),
    },
  });

  await platform.sendMessage("token-abcdefghijkl", "hi", {
    ...OPTIONS,
    callerUserId: "user-real",
  });

  expect(sessions).toHaveLength(1);
  expect(sessions[0]!.userId).toBe("user-real");
  expect(sessions[0]!.threadCreator).toBe("user-real");
  expect(enqueued[0]!.userId).toBe(sessions[0]!.userId);
});

test("two callers sharing one token get distinct identities", async () => {
  // The token digest collapsed every caller holding the same token into ONE
  // synthetic id, so one user could claim another's pending approval. The
  // authenticated subject keeps them distinct.
  const enqueued: MessagePayload[] = [];
  const platform = makePlatform(enqueued, {
    conversationId: "agent-1",
    organizationId: "org-1",
  });

  await platform.sendMessage("shared-token-xyz", "hi", {
    ...OPTIONS,
    callerUserId: "user-a",
  });
  await platform.sendMessage("shared-token-xyz", "hi", {
    ...OPTIONS,
    callerUserId: "user-b",
  });

  expect(enqueued.map((p) => p.userId)).toEqual(["user-a", "user-b"]);
  expect(enqueued.map((p) => p.platformMetadata.webActorUserId)).toEqual([
    "user-a",
    "user-b",
  ]);
});
