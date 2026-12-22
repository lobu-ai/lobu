/**
 * Scope of a workspace deletion request (`workspace/deletion.ts`).
 *
 * Requesting deletion cancels work that is still queued, but must not touch
 * work already executing or runs that already reached a terminal state: the
 * status predicate is an explicit allow-list, not a negation. The
 * `awaiting_approval` arm documents a queued state the check constraint does
 * not mint today (`runs_status_check` admits only
 * pending/claimed/running/completed/failed/cancelled/timeout), so the
 * covered assertion is that every queued (`pending`) run for the workspace
 * is cancelled while in-flight and terminal runs — and every run in other
 * workspaces — are untouched.
 *
 * Reader visibility follows in the same test: once deletion is requested,
 * slug lookups and owner resolution stop answering for the workspace,
 * including through the missing-namespace fallback.
 *
 * Saved credentials go with the request: nothing the workspace signed in with
 * stays decryptable, and a sign-in, worker or install that finishes afterwards
 * cannot store one again.
 */

import type { Context } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { type DbClient, getDb, pgBigintArray } from "../../../db/client";
import { AuthProfilesManager } from "../../../gateway/auth/settings/auth-profiles-manager";
import { UserAuthProfileStore } from "../../../gateway/auth/settings/user-auth-profile-store";
import { TokenRefreshJob } from "../../../gateway/proxy/token-refresh-job";
import type { Env } from "../../../index";
import { createPostgresAppInstallationStore } from "../../../lobu/stores/app-installation-store";
import { orgContext } from "../../../lobu/stores/org-context";
import { PostgresSecretStore } from "../../../lobu/stores/postgres-secret-store";
import { manageInferenceProviders } from "../../../tools/admin/manage_inference_providers";
import type { ToolContext } from "../../../tools/registry";
import { persistAuthCredentials } from "../../../utils/auth-credential-secrets";
import { createAuthProfile } from "../../../utils/auth-profiles";
import { createConnectToken } from "../../../utils/connect-tokens";
import { completeAuthRun, completeWorkerJob } from "../../../worker-api";
import { requestWorkspaceDeletion } from "../../../workspace/deletion";
import { MultiTenantProvider } from "../../../workspace/multi-tenant";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import {
  createTestAgent,
  createTestConnection,
  createTestOrganization,
  createTestUser,
} from "../../setup/test-fixtures";

async function seedRun(organizationId: string, status: string): Promise<number> {
  const sql = getTestDb();
  const [row] = await sql<{ id: number }[]>`
    INSERT INTO runs (organization_id, run_type, status)
    VALUES (${organizationId}, 'sync', ${status})
    RETURNING id
  `;
  return Number(row.id);
}

describe("workspace deletion request scope", () => {
  beforeEach(async () => {
    await cleanupTestDatabase();
  });

  it("cancels only queued runs and leaves in-flight, terminal, and foreign runs alone", async () => {
    const sql = getTestDb();
    const target = await createTestOrganization({ slug: "deletion-scope-target" });
    const bystander = await createTestOrganization({ slug: "deletion-scope-bystander" });

    const pending = await seedRun(target.id, "pending");
    const claimed = await seedRun(target.id, "claimed");
    const running = await seedRun(target.id, "running");
    const completed = await seedRun(target.id, "completed");
    const failed = await seedRun(target.id, "failed");
    const alreadyCancelled = await seedRun(target.id, "cancelled");
    const foreignPending = await seedRun(bystander.id, "pending");

    const result = await requestWorkspaceDeletion(sql, {
      organizationId: target.id,
      requestedBy: null,
      actorSource: "ui",
    });
    expect(result).toMatchObject({ alreadyRequested: false });

    const rows = await sql<{ id: number; status: string; error_message: string | null }[]>`
      SELECT id, status, error_message FROM runs WHERE id = ANY(${pgBigintArray([pending, claimed, running, completed, failed, alreadyCancelled, foreignPending])}::bigint[])
    `;
    const byId = new Map(rows.map((row) => [Number(row.id), row]));
    expect(byId.get(pending)).toMatchObject({
      status: "cancelled",
      error_message: "Workspace deletion requested",
    });
    for (const id of [claimed, running, completed, failed, alreadyCancelled]) {
      expect(byId.get(id)).toBeDefined();
      expect(byId.get(id)!.error_message).toBeNull();
    }
    expect(byId.get(claimed)).toMatchObject({ status: "claimed" });
    expect(byId.get(running)).toMatchObject({ status: "running" });
    expect(byId.get(completed)).toMatchObject({ status: "completed" });
    expect(byId.get(failed)).toMatchObject({ status: "failed" });
    expect(byId.get(foreignPending)).toMatchObject({ status: "pending" });
  });

  it("repeating the request keeps the first marker and cancels newly queued runs", async () => {
    const sql = getTestDb();
    const org = await createTestOrganization({ slug: "deletion-scope-repeat" });
    await requestWorkspaceDeletion(sql, {
      organizationId: org.id,
      requestedBy: null,
      actorSource: "ui",
    });
    const late = await seedRun(org.id, "pending");
    const result = await requestWorkspaceDeletion(sql, {
      organizationId: org.id,
      requestedBy: null,
      actorSource: "ui",
    });
    expect(result).toMatchObject({ alreadyRequested: true });
    const [row] = await sql<{ status: string }[]>`SELECT status FROM runs WHERE id = ${late}`;
    expect(row.status).toBe("cancelled");
  });

  it("hides the workspace from slug lookups and owner resolution", async () => {
    const sql = getTestDb();
    const provider = new MultiTenantProvider();
    const org = await createTestOrganization({ slug: "deletion-scope-hidden" });
    await sql`
      INSERT INTO namespace (slug, type, ref_id)
      VALUES (${org.slug}, 'organization', ${org.id})
    `;
    expect(await provider.getOrgSlug(org.id)).toBe(org.slug);
    expect((await provider.getOrgSlugs([org.id])).get(org.id)).toBe(org.slug);
    expect((await provider.resolveOwner(org.slug, "organization"))?.id).toBe(org.id);

    await requestWorkspaceDeletion(sql, {
      organizationId: org.id,
      requestedBy: null,
      actorSource: "ui",
    });

    expect(await provider.getOrgSlug(org.id)).toBeNull();
    expect((await provider.getOrgSlugs([org.id])).size).toBe(0);
    expect(await provider.resolveOwner(org.slug, "organization")).toBeNull();
  });

  it("resolves a missing namespace entry until deletion, then finds nothing", async () => {
    const sql = getTestDb();
    const provider = new MultiTenantProvider();
    const org = await createTestOrganization({ slug: "deletion-scope-fallback" });

    // No namespace row: the fallback reads the organization table directly
    // and self-heals the entry.
    expect((await provider.resolveOwner(org.slug, "organization"))?.id).toBe(org.id);
    const [backfilled] = await sql<{ ref_id: string }[]>`
      SELECT ref_id FROM namespace WHERE slug = ${org.slug} AND type = 'organization'
    `;
    expect(backfilled?.ref_id).toBe(org.id);

    await requestWorkspaceDeletion(sql, {
      organizationId: org.id,
      requestedBy: null,
      actorSource: "ui",
    });

    // The backfilled row still names the workspace, but the live-org join
    // and the fallback both filter on the deletion marker now.
    expect(await provider.resolveOwner(org.slug, "organization")).toBeNull();
  });

  it("leaves other workspaces resolvable", async () => {
    const sql = getTestDb();
    const provider = new MultiTenantProvider();
    const target = await createTestOrganization({ slug: "deletion-scope-gone" });
    const live = await createTestOrganization({ slug: "deletion-scope-live" });
    await requestWorkspaceDeletion(sql, {
      organizationId: target.id,
      requestedBy: null,
      actorSource: "ui",
    });
    expect(await provider.getOrgSlug(live.id)).toBe(live.slug);
    expect((await provider.getOrgSlugs([live.id])).get(live.id)).toBe(live.slug);
  });

  const WORKER_ID = "deletion-scope-worker";

  /** A worker request, as the completion handlers read it. */
  async function complete(
    handler: (c: Context<{ Bindings: Env }>) => Promise<unknown>,
    body: Record<string, unknown>,
  ) {
    let response: { body: unknown; status: number } | undefined;
    await handler({
      req: { json: async () => body },
      var: {},
      json: (value: unknown, status?: number) => {
        response = { body: value, status: status ?? 200 };
        return response;
      },
    } as unknown as Context<{ Bindings: Env }>);
    return response;
  }

  async function insertAccount(id: string, accountId: string, userId: string) {
    await getTestDb()`
      INSERT INTO account (id, "accountId", "providerId", "userId", "accessToken", "refreshToken", "createdAt", "updatedAt")
      VALUES (${id}, ${accountId}, 'synthetic', ${userId}, ${`access-${id}`}, ${`refresh-${id}`}, now(), now())
    `;
  }

  /** One of every way a workspace stores a credential. */
  async function seedCredentials(slug: string) {
    const sql = getTestDb();
    const org = await createTestOrganization({ slug });
    const user = await createTestUser({ name: `Owner ${slug}` });
    const connectorAccount = `connector-${slug}`;
    const loginAccount = `login-${slug}`;
    await insertAccount(connectorAccount, `lobu-connector:${org.id}:synthetic.source:1`, user.id);
    await insertAccount(loginAccount, `provider-user-${slug}`, user.id);

    const profile = (kind: "env" | "browser_session" | "interactive" | "oauth_account", extra = {}) =>
      createAuthProfile({
        organizationId: org.id,
        connectorKey: "synthetic.source",
        displayName: `${kind} ${Object.values(extra).join(" ")}`,
        profileKind: kind,
        createdBy: user.id,
        ...extra,
      });
    const env = await profile("env", { authData: { API_KEY: "synthetic-api-key" } });
    const interactive = await profile("interactive");
    await sql`
      UPDATE auth_profiles SET auth_data = '{"creds": {"noiseKey": "synthetic"}}'::jsonb, status = 'pending_auth'
      WHERE id = ${interactive.id}
    `;
    const browser = await profile("browser_session");
    await sql`
      UPDATE auth_profiles SET auth_data = '{"cookies": [{"name": "sid", "value": "synthetic"}]}'::jsonb
      WHERE id = ${browser.id}
    `;
    const oauth = await profile("oauth_account", { provider: "synthetic", accountId: connectorAccount });
    // A legacy profile that reads the user's own sign-in account.
    const legacy = await profile("oauth_account", { provider: "synthetic", accountId: loginAccount });

    const connect = async (profileId: number, status: string, accountId: string | null = null) => {
      const connection = await createTestConnection({
        organization_id: org.id,
        connector_key: "synthetic.source",
        created_by: user.id,
        visibility: "private",
      });
      await sql`
        UPDATE connections SET auth_profile_id = ${profileId}, account_id = ${accountId}, status = ${status}
        WHERE id = ${connection.id}
      `;
      return connection.id;
    };
    const connections = {
      signingIn: await connect(interactive.id, "pending_auth"),
      broken: await connect(env.id, "error"),
      oauth: await connect(oauth.id, "active", connectorAccount),
      legacy: await connect(legacy.id, "active", loginAccount),
      browser: await connect(browser.id, "active"),
    };
    const link = await createConnectToken({
      connectionId: connections.oauth,
      organizationId: org.id,
      connectorKey: "synthetic.source",
      authType: "oauth",
      authConfig: { pkceCodeVerifier: "synthetic-verifier" },
      createdBy: user.id,
    });

    // A provider sign-in for the whole workspace, as the settings page saves it.
    const agent = await createTestAgent({ organizationId: org.id, ownerUserId: user.id });
    const bucket = `__org_oauth__:${slug}`;
    await getDb().begin((tx: DbClient) =>
      new UserAuthProfileStore(
        {
          put: async (name: string, value: string) => {
            await tx`
              INSERT INTO agent_secrets (organization_id, name, ciphertext) VALUES (${org.id}, ${name}, ${value})
            `;
            return `secret://${encodeURIComponent(name)}`;
          },
        } as unknown as PostgresSecretStore,
        tx,
      ).upsert(
        user.id,
        bucket,
        {
          id: `model-${slug}`,
          provider: "claude",
          model: "*",
          credential: "synthetic-model-token",
          label: "Model",
          authType: "oauth",
          createdAt: Date.now(),
        },
        { organizationId: org.id },
      ),
    );
    const install = await createPostgresAppInstallationStore().upsert({
      organizationId: org.id,
      provider: "synthetic",
      providerInstance: "cloud",
      providerAppId: "synthetic-app",
      externalTenantId: `tenant-${slug}`,
      status: "active",
    });
    // A Slack install claimed for the workspace whose activation has not
    // finished: the bot token is still on the row.
    await sql`
      INSERT INTO app_installations
        (organization_id, provider, provider_instance, provider_app_id, external_tenant_id, status, metadata)
      VALUES (${org.id}, 'slack', 'cloud', 'cloud', ${`T-${slug}`}, 'pending',
        ${sql.json({ team_name: "Synthetic", bot_token_enc: "synthetic-ciphertext" })})
    `;
    return { org, user, agent, env, interactive, browser, oauth, legacy, connections, connectorAccount, loginAccount, link, install };
  }

  type Seeded = Awaited<ReturnType<typeof seedCredentials>>;

  async function stored(seeded: Seeded) {
    const sql = getTestDb();
    const [counts] = await sql`
      SELECT
        (SELECT count(*)::int FROM agent_secrets WHERE organization_id = ${seeded.org.id}) AS secrets,
        (SELECT count(*)::int FROM user_auth_profiles WHERE organization_id = ${seeded.org.id}) AS model_sign_ins,
        (SELECT count(*)::int FROM connect_tokens WHERE organization_id = ${seeded.org.id}) AS connect_links,
        (SELECT count(*)::int FROM account WHERE id = ${seeded.connectorAccount}) AS connector_accounts,
        (SELECT count(*)::int FROM account WHERE id = ${seeded.loginAccount} AND "refreshToken" IS NOT NULL) AS login_accounts,
        (SELECT count(*)::int FROM auth_profiles WHERE organization_id = ${seeded.org.id}
          AND (auth_data <> '{}'::jsonb OR account_id IS NOT NULL OR status <> 'revoked')) AS usable_profiles,
        (SELECT count(*)::int FROM connections WHERE organization_id = ${seeded.org.id}
          AND (status <> 'paused' OR account_id IS NOT NULL)) AS usable_connections,
        (SELECT count(*)::int FROM app_installations WHERE organization_id = ${seeded.org.id} AND status IN ('active', 'pending')) AS installs,
        (SELECT count(*)::int FROM app_installations WHERE organization_id = ${seeded.org.id} AND metadata ? 'bot_token_enc') AS install_tokens
    `;
    return counts;
  }

  const NOTHING_LEFT = {
    secrets: 0,
    model_sign_ins: 0,
    connect_links: 0,
    connector_accounts: 0,
    // The person's own sign-in is theirs, not the workspace's.
    login_accounts: 1,
    usable_profiles: 0,
    usable_connections: 0,
    installs: 0,
    install_tokens: 0,
  };

  const requestDeletion = (organizationId: string) =>
    requestWorkspaceDeletion(getTestDb(), { organizationId, requestedBy: null, actorSource: "ui" });

  it("removes the workspace's saved credentials and leaves another workspace's alone", async () => {
    const target = await seedCredentials("deletion-credentials-target");
    const bystander = await seedCredentials("deletion-credentials-bystander");
    const before = await stored(target);
    const bystanderBefore = await stored(bystander);
    expect(before).toEqual({
      secrets: 2,
      model_sign_ins: 1,
      connect_links: 1,
      connector_accounts: 1,
      login_accounts: 1,
      usable_profiles: 5,
      usable_connections: 5,
      installs: 2,
      install_tokens: 1,
    });

    await requestDeletion(target.org.id);

    expect(await stored(target)).toEqual(NOTHING_LEFT);
    expect(await stored(bystander)).toEqual(bystanderBefore);
    // A repeat clears what was stored since.
    await requestDeletion(target.org.id);
    expect(await stored(target)).toEqual(NOTHING_LEFT);
  });

  it("keeps a connector sign-in another workspace still uses", async () => {
    const sql = getTestDb();
    const target = await seedCredentials("deletion-credentials-shared");
    const other = await createTestOrganization({ slug: "deletion-credentials-sharer" });
    const shared = await createAuthProfile({
      organizationId: other.id,
      connectorKey: "synthetic.source",
      displayName: "Shared",
      profileKind: "oauth_account",
      provider: "synthetic",
      accountId: target.connectorAccount,
      createdBy: target.user.id,
    });
    await requestDeletion(target.org.id);
    const [row] = await sql`SELECT account_id, status FROM auth_profiles WHERE id = ${shared.id}`;
    expect(row).toEqual({ account_id: target.connectorAccount, status: "active" });
  });

  it("stores nothing when a sign-in or sync still running at the delete finishes", async () => {
    const sql = getTestDb();
    const target = await seedCredentials("deletion-late-completion");
    const live = await seedCredentials("deletion-late-completion-live");
    const start = async (seeded: Seeded) => {
      const [auth] = await sql<{ id: number }[]>`
        INSERT INTO runs (organization_id, run_type, status, claimed_by, claimed_at, auth_profile_id, connector_key)
        VALUES (${seeded.org.id}, 'auth', 'running', ${WORKER_ID}, now(), ${seeded.interactive.id}, 'synthetic.source')
        RETURNING id
      `;
      const [failing] = await sql<{ id: number }[]>`
        INSERT INTO runs (organization_id, run_type, status, claimed_by, claimed_at, auth_profile_id, connector_key)
        VALUES (${seeded.org.id}, 'auth', 'running', ${WORKER_ID}, now(), ${seeded.oauth.id}, 'synthetic.source')
        RETURNING id
      `;
      const [sync] = await sql<{ id: number }[]>`
        INSERT INTO runs (organization_id, run_type, status, claimed_by, claimed_at, connection_id, connector_key)
        VALUES (${seeded.org.id}, 'sync', 'running', ${WORKER_ID}, now(), ${seeded.connections.browser}, 'synthetic.source')
        RETURNING id
      `;
      return { auth: Number(auth.id), failing: Number(failing.id), sync: Number(sync.id) };
    };
    const finish = async (runs: Awaited<ReturnType<typeof start>>) => [
      await complete(completeAuthRun, {
        run_id: runs.auth,
        worker_id: WORKER_ID,
        status: "success",
        credentials: { creds: { noiseKey: "late" } },
      }),
      await complete(completeAuthRun, {
        run_id: runs.failing,
        worker_id: WORKER_ID,
        status: "failed",
        error_message: "declined",
      }),
      await complete(completeWorkerJob, {
        run_id: runs.sync,
        worker_id: WORKER_ID,
        status: "success",
        auth_update: { cookies: [{ name: "sid", value: "late" }] },
      }),
    ];
    const targetRuns = await start(target);
    const liveRuns = await start(live);
    await requestDeletion(target.org.id);

    // The runs themselves still finish.
    for (const response of await finish(targetRuns)) {
      expect(response).toMatchObject({ status: 200, body: { success: true } });
    }
    expect(await stored(target)).toEqual(NOTHING_LEFT);

    for (const response of await finish(liveRuns)) {
      expect(response).toMatchObject({ status: 200, body: { success: true } });
    }
    const [signedIn] = await sql`
      SELECT p.status AS profile, p.auth_data, c.status AS connection
      FROM auth_profiles p JOIN connections c ON c.auth_profile_id = p.id WHERE p.id = ${live.interactive.id}
    `;
    expect(signedIn).toEqual({ profile: "active", auth_data: { creds: { noiseKey: "late" } }, connection: "active" });
    const [synced] = await sql`SELECT auth_data FROM auth_profiles WHERE id = ${live.browser.id}`;
    expect(synced.auth_data).toMatchObject({ cookies: [{ name: "sid", value: "late" }] });
  });

  it.each(["active", "revoked"])("removes a credential being written to an %s profile, and refuses one that starts later", async (status) => {
    const sql = getTestDb();
    const target = await seedCredentials("deletion-credential-race");
    if (status === "revoked") {
      // Already as the delete leaves it, so nothing on the row itself changes.
      await sql`UPDATE auth_profiles SET auth_data = '{}'::jsonb, status = 'revoked' WHERE id = ${target.env.id}`;
    }
    let deletion: Promise<unknown> | undefined;
    await getDb().begin(async (tx: DbClient) => {
      await persistAuthCredentials({
        organizationId: target.org.id,
        authProfileId: Number(target.env.id),
        credentials: { API_KEY: "rotated", SECOND: "added" },
        db: tx,
      });
      deletion = requestDeletion(target.org.id);
      // The delete is now waiting for this write to commit.
      await expect
        .poll(async () => (await sql`
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%auth_profiles%'
        `).length)
        .toBeGreaterThan(0);
    });
    await deletion;
    expect(await stored(target)).toEqual(NOTHING_LEFT);

    await expect(
      persistAuthCredentials({
        organizationId: target.org.id,
        authProfileId: Number(target.env.id),
        credentials: { API_KEY: "late" },
      }),
    ).rejects.toThrow("This workspace has been deleted");
    expect(await stored(target)).toEqual(NOTHING_LEFT);
  });

  it("waits for a finishing sync that updates its feed and then its connection", async () => {
    const sql = getTestDb();
    const target = await seedCredentials("deletion-sync-lock-order");
    const connectionId = target.connections.oauth;
    const [feed] = await sql`
      INSERT INTO feeds (organization_id, connection_id, feed_key, status)
      VALUES (${target.org.id}, ${connectionId}, 'threads', 'active') RETURNING id
    `;
    let deletion: Promise<unknown> | undefined;
    await getDb().begin(async (tx: DbClient) => {
      await tx`UPDATE feeds SET last_sync_at = now() WHERE id = ${feed.id}`;
      deletion = requestDeletion(target.org.id);
      await expect
        .poll(async () => (await sql`
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%feeds%'
        `).length)
        .toBeGreaterThan(0);
      // Deadlocks if the delete took this connection before the feed.
      await tx`UPDATE connections SET error_message = NULL WHERE id = ${connectionId}`;
    });
    await deletion;
    expect(await stored(target)).toEqual(NOTHING_LEFT);
  });

  it("stops refreshing the workspace's model sign-ins", async () => {
    const target = await seedCredentials("deletion-model-refresh");
    const live = await seedCredentials("deletion-model-refresh-live");
    const sql = getTestDb();
    // Saved per agent, so the workspace comes from the agent.
    for (const seeded of [target, live]) {
      await sql`
        INSERT INTO user_auth_profiles (user_id, agent_id, profiles, updated_at)
        VALUES (${seeded.user.id}, ${seeded.agent.agentId}, '[]'::jsonb, now())
      `;
    }
    await requestDeletion(target.org.id);
    const scanned: string[] = [];
    for await (const ref of new UserAuthProfileStore(new PostgresSecretStore()).scanAllOAuth()) {
      scanned.push(ref.organizationId);
    }
    expect(scanned).toContain(live.org.id);
    expect(scanned).not.toContain(target.org.id);
  });

  it("stores nothing when a model sign-in refresh answers after the delete", async () => {
    const target = await seedCredentials("deletion-late-refresh");
    const live = await seedCredentials("deletion-late-refresh-live");
    const secrets = new PostgresSecretStore();
    const userAuthProfiles = new UserAuthProfileStore(secrets);
    const manager = new AuthProfilesManager({
      ephemeralProfiles: { get: () => undefined } as never,
      declaredAgents: { get: () => undefined } as never,
      userAuthProfiles,
      secretStore: secrets,
    });
    for (const seeded of [target, live]) {
      await orgContext.run({ organizationId: seeded.org.id }, () =>
        userAuthProfiles.upsert(seeded.user.id, seeded.agent.agentId, {
          id: `refresh-${seeded.org.id}`,
          provider: "claude",
          model: "*",
          credential: "expired",
          label: "Model",
          authType: "oauth",
          createdAt: 0,
          metadata: { refreshToken: "synthetic-refresh", expiresAt: 1 },
        }),
      );
      const job = new TokenRefreshJob(manager, [
        {
          providerId: "claude",
          refresher: {
            refreshToken: async () => {
              if (seeded === target) await requestDeletion(target.org.id);
              return {
                accessToken: "late",
                refreshToken: "late-refresh",
                expiresAt: Date.now() + 3_600_000,
              } as never;
            },
          },
        },
      ]);
      await job.refreshForUserAgent(seeded.user.id, seeded.agent.agentId);
    }
    expect(await stored(target)).toEqual(NOTHING_LEFT);
    const [refreshed] = await orgContext.run({ organizationId: live.org.id }, () =>
      manager.getStoredProviderProfiles(live.agent.agentId, "claude", live.user.id),
    );
    expect(refreshed.credential).toBe("late");
  });

  it("refuses a model provider key saved by a request that outlived the delete", async () => {
    const target = await seedCredentials("deletion-late-provider-key");
    const save = (slug: string) =>
      manageInferenceProviders(
        { action: "create", slug, kind: "openai", apiKey: "synthetic-provider-key" } as never,
        {} as never,
        {
          organizationId: target.org.id,
          userId: target.user.id,
          memberRole: "owner",
          isAuthenticated: true,
          scopes: ["mcp:read", "mcp:write", "mcp:admin"],
        } as unknown as ToolContext,
      );
    await save("before");
    expect((await stored(target)).secrets).toBe(3);
    await requestDeletion(target.org.id);
    await expect(save("after")).rejects.toThrow("This workspace has been deleted");
    expect(await stored(target)).toEqual(NOTHING_LEFT);
  });

  it("frees an app install for another workspace and refuses it for the deleted one", async () => {
    const target = await seedCredentials("deletion-install");
    const next = await createTestOrganization({ slug: "deletion-install-next" });
    const store = createPostgresAppInstallationStore();
    const claim = (organizationId: string) =>
      store.upsert({
        organizationId,
        provider: "synthetic",
        providerInstance: "cloud",
        providerAppId: "synthetic-app",
        externalTenantId: "tenant-deletion-install",
        status: "active",
        blockCrossOrgTransfer: true,
      });
    await expect(claim(next.id)).rejects.toThrow("Active install owned by a different org");
    await requestDeletion(target.org.id);
    await expect(claim(target.org.id)).rejects.toThrow("This workspace has been deleted");
    expect((await claim(next.id)).status).toBe("active");
    expect((await store.getById(target.install.id))?.status).toBe("suspended");
  });
});
