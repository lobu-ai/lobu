import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { getDb } from "../../db/client.js";
import { orgContext } from "../../lobu/stores/org-context.js";
import { PostgresSecretStore } from "../../lobu/stores/postgres-secret-store.js";
import type { AuthProfile } from "@lobu/core";
import { UserAuthProfileStore } from "../auth/settings/user-auth-profile-store.js";
import {
  ensureEncryptionKey,
  ensureDbForGatewayTests,
  resetTestDatabase,
  seedAgentRow,
} from "./helpers/db-setup.js";

let secretStore: PostgresSecretStore;
let store: UserAuthProfileStore;

beforeAll(async () => {
  await ensureDbForGatewayTests();
});

beforeEach(async () => {
  ensureEncryptionKey();
  await resetTestDatabase();
  secretStore = new PostgresSecretStore();
  store = new UserAuthProfileStore(secretStore);
});

function profile(id: string, provider: string, model = "*"): AuthProfile {
  return {
    id,
    provider,
    credential: `${id}-access`,
    authType: "oauth",
    label: id,
    model,
    createdAt: 0,
    metadata: { refreshToken: `${id}-refresh`, expiresAt: 1 },
  };
}

/** The backend blocked on a lock while running a statement over the profiles table. */
async function blockedProfileWriter(): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const rows = await getDb()<{ pid: number }>`
      SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
        AND query ILIKE '%user_auth_profiles%'
    `;
    if (rows[0]) return rows[0].pid;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("No blocked user_auth_profiles statement");
}

describe("UserAuthProfileStore", () => {
  test.each(["upsert", "remove"] as const)(
    "a concurrent %s keeps a sign-in committed while it waited",
    async (operation) => {
      await store.upsert("u1", "agent-1", profile("claude-1", "claude"));
      let concurrent!: Promise<unknown>;
      await getDb().begin(async (tx) => {
        // An org sign-in stores its profile inside its own transaction.
        await new UserAuthProfileStore(new PostgresSecretStore(tx), tx)
          .upsert("u1", "agent-1", profile("chatgpt-1", "chatgpt"));
        concurrent = operation === "upsert"
          ? store.upsert("u1", "agent-1", profile("claude-1", "claude"), { makePrimary: false })
          : store.remove("u1", "agent-1", { provider: "claude" });
        concurrent.catch(() => undefined);
        await blockedProfileWriter();
      });
      await concurrent;

      const ids = (await store.list("u1", "agent-1")).map((entry) => entry.id).sort();
      expect(ids).toEqual(operation === "upsert" ? ["chatgpt-1", "claude-1"] : ["chatgpt-1"]);
    }
  );

  test("an upsert whose read fails leaves the stored sign-ins alone", async () => {
    const existing = await store.upsert("u1", "agent-1", profile("claude-1", "claude"));
    let writing!: Promise<unknown>;
    await getDb().begin(async (tx) => {
      await tx`LOCK TABLE user_auth_profiles IN ACCESS EXCLUSIVE MODE`;
      writing = store.upsert("u1", "agent-1", profile("chatgpt-1", "chatgpt"));
      writing.catch(() => undefined);
      await tx`SELECT pg_cancel_backend(${await blockedProfileWriter()}::int)`;
    });
    await writing.catch(() => undefined);
    expect(await store.list("u1", "agent-1")).toEqual([existing]);
    await expect(writing).rejects.toThrow();
  });

  test("many concurrent upserts to one row all land", async () => {
    const ids = Array.from({ length: 12 }, (_, index) => `p${index}`);
    await Promise.all(
      ids.map((id) => store.upsert("u1", "agent-1", profile(id, id)))
    );
    const stored = (await store.list("u1", "agent-1")).map((entry) => entry.id);
    expect(stored.sort()).toEqual(ids.sort());
  });

  test.each(["standalone", "transactional"] as const)(
    "a %s reconnect deletes the replaced profile's secrets and no others",
    async (mode) => {
      const inOrg = <T>(organizationId: string, run: () => Promise<T>) =>
        orgContext.run({ organizationId }, run);
      const replaced = await inOrg("org-a", async () => {
        const stored = await store.upsert("u1", "agent-1", profile("old", "claude"));
        await store.upsert("u1", "agent-1", profile("old-2", "claude", "other-model"));
        await store.upsert("u1", "agent-1", profile("chatgpt-1", "chatgpt"));
        await store.upsert("u2", "agent-1", profile("old", "claude"));
        await store.upsert("u1", "agent-2", profile("old", "claude"));
        return stored;
      });
      const names = async () =>
        (await getDb()<{ key: string }>`
          SELECT organization_id || ':' || name AS key FROM agent_secrets
        `).map((row) => row.key).sort();
      const nameOf = (ref: string) => decodeURIComponent(ref.replace("secret://", ""));
      const oldNames = [replaced.credentialRef!, replaced.metadata!.refreshTokenRef!].map(nameOf);
      // The same user, agent and profile ids can exist in another workspace.
      await inOrg("org-b", async () => {
        for (const name of oldNames) await secretStore.put(name, "org-b-secret");
      });
      const before = await names();

      const reconnected = await inOrg("org-a", () =>
        mode === "standalone"
          ? store.upsert("u1", "agent-1", profile("new", "claude"))
          : getDb().begin((tx) =>
              new UserAuthProfileStore(new PostgresSecretStore(tx), tx)
                .upsert("u1", "agent-1", profile("new", "claude"))
            )
      );

      const newNames = [reconnected.credentialRef!, reconnected.metadata!.refreshTokenRef!].map(nameOf);
      const gone = oldNames.map((name) => `org-a:${name}`);
      expect(before).toEqual(expect.arrayContaining(gone));
      expect(await names()).toEqual(
        [...before.filter((key) => !gone.includes(key)), ...newNames.map((name) => `org-a:${name}`)].sort()
      );
    }
  );

  test.each(["reconnect", "remove"] as const)(
    "a %s whose secret cleanup fails never brings back a profile without secrets",
    async (operation) => {
      await store.upsert("u1", "agent-1", profile("old", "claude"));
      let deletes = 0;
      const failing = new PostgresSecretStore();
      const originalDelete = failing.delete.bind(failing);
      failing.delete = async (name) => {
        if (++deletes === 2) throw new Error("secret backend down");
        await originalDelete(name);
      };
      const failingStore = new UserAuthProfileStore(failing);
      await (operation === "reconnect"
        ? failingStore.upsert("u1", "agent-1", profile("new", "claude"))
        : failingStore.remove("u1", "agent-1", { provider: "claude" }).catch(() => undefined));

      expect(deletes).toBe(2);
      expect((await store.list("u1", "agent-1")).map((entry) => entry.id))
        .toEqual(operation === "reconnect" ? ["new"] : []);
    }
  );

  test("suspension is idempotent, preserves secrets, and cannot overwrite a reconnect", async () => {
    const stored = await store.upsert("u1", "agent-1", {
      id: "oauth-old",
      provider: "claude",
      credential: "test-access",
      authType: "oauth",
      label: "test",
      model: "*",
      createdAt: 0,
      metadata: { refreshToken: "test-refresh", expiresAt: 1 },
    });
    const suspend = (profileId: string) => getDb().begin((tx) =>
      store.suspendRefresh("u1", "agent-1", profileId, {
        code: "invalid_grant",
        at: 123,
      }, tx)
    );

    expect(await suspend(stored.id)).toBe("suspended");
    expect(await suspend(stored.id)).toBe("already-suspended");
    expect(await store.list("u1", "agent-1")).toEqual([{
      ...stored,
      metadata: {
        ...stored.metadata,
        refreshSuspended: { code: "invalid_grant", at: 123 },
      },
    }]);
    expect(await secretStore.get(stored.credentialRef!)).toBe("test-access");
    expect(await secretStore.get(stored.metadata!.refreshTokenRef!))
      .toBe("test-refresh");

    const reconnected = await store.upsert("u1", "agent-1", {
      ...stored,
      id: "oauth-new",
      credential: "new-access",
      metadata: { refreshToken: "new-refresh", expiresAt: Date.now() + 3600_000 },
    });
    expect(await suspend(stored.id)).toBe("missing");
    expect(await store.list("u1", "agent-1")).toEqual([reconnected]);
    expect(reconnected.metadata?.refreshSuspended).toBeUndefined();

    await store.remove("u1", "agent-1", { provider: "claude" });
    expect(await suspend(reconnected.id)).toBe("missing");
    expect(await store.list("u1", "agent-1")).toEqual([]);
  });

  test("upsert stores profile under (userId, agentId) and replaces credential with ref", async () => {
    const stored = await store.upsert("u1", "agent-1", {
      id: "p1",
      provider: "openai",
      credential: "sk-secret",
      authType: "api-key",
      label: "openai",
      model: "*",
      createdAt: 0,
    });

    expect(stored.credential).toBeUndefined();
    expect(stored.credentialRef).toBeDefined();
    expect(await secretStore.get(stored.credentialRef!)).toBe("sk-secret");

    const list = await store.list("u1", "agent-1");
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe("p1");
    expect(list[0]?.credentialRef).toBeDefined();
    expect(list[0]?.credential).toBeUndefined();
  });

  test("upsert persists refresh token through secret store", async () => {
    const stored = await store.upsert("u1", "agent-1", {
      id: "oauth-1",
      provider: "claude",
      credential: "access-token",
      authType: "oauth",
      label: "claude",
      model: "*",
      createdAt: 0,
      metadata: {
        refreshToken: "refresh-token-123",
        expiresAt: 9_999_999_999,
      },
    });

    expect(stored.metadata?.refreshToken).toBeUndefined();
    expect(stored.metadata?.refreshTokenRef).toBeDefined();
    expect(await secretStore.get(stored.metadata!.refreshTokenRef!)).toBe(
      "refresh-token-123"
    );
  });

  test("upsert with same (provider, model) replaces existing entry", async () => {
    await store.upsert("u1", "agent-1", {
      id: "p1",
      provider: "openai",
      credential: "sk-1",
      authType: "api-key",
      label: "old",
      model: "*",
      createdAt: 0,
    });
    await store.upsert("u1", "agent-1", {
      id: "p2",
      provider: "openai",
      credential: "sk-2",
      authType: "api-key",
      label: "new",
      model: "*",
      createdAt: 0,
    });

    const list = await store.list("u1", "agent-1");
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe("p2");
  });

  test("isolates profiles per user", async () => {
    await store.upsert("u1", "agent-1", {
      id: "p1",
      provider: "openai",
      credential: "sk-u1",
      authType: "api-key",
      label: "u1",
      model: "*",
      createdAt: 0,
    });
    await store.upsert("u2", "agent-1", {
      id: "p2",
      provider: "openai",
      credential: "sk-u2",
      authType: "api-key",
      label: "u2",
      model: "*",
      createdAt: 0,
    });

    expect(await store.list("u1", "agent-1")).toHaveLength(1);
    expect(await store.list("u2", "agent-1")).toHaveLength(1);
    expect(await store.list("u3", "agent-1")).toEqual([]);
  });

  test("remove drops profile and its secrets", async () => {
    const stored = await store.upsert("u1", "agent-1", {
      id: "p1",
      provider: "openai",
      credential: "sk-1",
      authType: "api-key",
      label: "u1",
      model: "*",
      createdAt: 0,
    });

    const result = await store.remove("u1", "agent-1", { provider: "openai" });
    expect(result.removed).toHaveLength(1);
    expect(result.secretsDeleted).toBeGreaterThan(0);
    expect(await store.list("u1", "agent-1")).toEqual([]);
    expect(await secretStore.get(stored.credentialRef!)).toBeNull();
  });

  test("dropAgent cascades through all secrets", async () => {
    const stored = await store.upsert("u1", "agent-1", {
      id: "p1",
      provider: "openai",
      credential: "sk-1",
      authType: "api-key",
      label: "u1",
      model: "*",
      createdAt: 0,
    });
    await store.dropAgent("u1", "agent-1");

    expect(await store.list("u1", "agent-1")).toEqual([]);
    expect(await secretStore.get(stored.credentialRef!)).toBeNull();
  });

  test("scanAllOAuth yields every (userId, agentId, organizationId) triple", async () => {
    // scanAllOAuth INNER JOINs agents to surface org id for org-context
    // wrapping in TokenRefreshJob, so the test fixtures need real agent rows.
    await seedAgentRow("agent-1", { organizationId: "org-a" });
    await seedAgentRow("agent-2", { organizationId: "org-b" });

    await store.upsert("u1", "agent-1", {
      id: "p1",
      provider: "claude",
      credential: "x",
      authType: "oauth",
      label: "x",
      model: "*",
      createdAt: 0,
    });
    await store.upsert("u2", "agent-2", {
      id: "p2",
      provider: "claude",
      credential: "y",
      authType: "oauth",
      label: "y",
      model: "*",
      createdAt: 0,
    });

    const refs: string[] = [];
    for await (const ref of store.scanAllOAuth()) {
      refs.push(`${ref.userId}:${ref.agentId}:${ref.organizationId}`);
    }
    expect(refs.sort()).toEqual(["u1:agent-1:org-a", "u2:agent-2:org-b"]);
  });

  test("scanAllOAuth skips profiles whose agent row is missing", async () => {
    // No seedAgentRow — the INNER JOIN should drop the orphaned profile
    // rather than yield it without an org. (Refresh job can't establish
    // org context for a deleted agent anyway.)
    await store.upsert("u1", "ghost-agent", {
      id: "p1",
      provider: "claude",
      credential: "x",
      authType: "oauth",
      label: "x",
      model: "*",
      createdAt: 0,
    });

    const refs: string[] = [];
    for await (const ref of store.scanAllOAuth()) {
      refs.push(`${ref.userId}:${ref.agentId}`);
    }
    expect(refs).toEqual([]);
  });
});
