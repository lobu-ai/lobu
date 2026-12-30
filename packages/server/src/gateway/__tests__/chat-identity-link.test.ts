/**
 * One-click chat identity linking, end to end.
 *
 * The routes are the production Hono routes with the session reader, sign-out
 * and origin injected; claims, membership and the identity graph are real
 * Postgres. The end-to-end cases drive a real Google Chat webhook through the
 * assembled bridge (`helpers/chat-bridge-harness.ts`), follow the link the
 * bot posted, and mint the next turn's worker token through the production
 * producer. Every id here is synthetic.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  setDefaultTimeout,
  test,
} from "bun:test";
import { verifyWorkerToken } from "@lobu/core";
import { Chat, type StateAdapter } from "chat";
import { planAutomationActivationsForRuntimeConnection } from "../../automations/activation.js";
import { createTestAutomationSubscription } from "../../__tests__/setup/automation-subscriptions.js";
import { loginProviderForChatPlatform } from "../../auth/chat-login-identities.js";
import {
  addUserToOrganization,
  createTestConnectorDefinition,
  createTestSession,
  createTestUser,
  insertChatConnectionRow,
  linkChatIdentityInGraph,
  type TestUser,
} from "../../__tests__/setup/test-fixtures.js";
import { resolveBaseUrl } from "../../auth/base-url.js";
import { sessionCookieName } from "../../auth/session-cookie-scope.js";
import type { Env } from "../../index.js";
import { SLACK_IDENTITY } from "@lobu/connectors/slack-identity";
import {
  adoptChatIdentityOntoMember,
  persistLoginChatIdentity,
  provisionMemberAndCoreIdentities,
  withChatIdentityLock,
} from "../../auth/subject-identities.js";
import { createChatIdentityRoutes } from "../../connect/chat-identity-routes.js";
import { getDb } from "../../db/client.js";
import {
  resolveChatSenderMember,
  resolveChatUserIdentity,
  resolveChatUserIdForUser,
} from "../../lobu/stores/chat-identity.js";
import { CHAT_IDENTITY_LINK_SCOPE, CHAT_IDENTITY_LINK_TTL_SECONDS, mintChatIdentityLink } from "../../lobu/stores/chat-identity-link.js";
import { resolveMemberOrgsForUser } from "../../identity/member-orgs.js";
import { __resetPublicOriginCachesForTests } from "../../utils/public-origin.js";
import { resetRateLimiterForTests } from "../../utils/rate-limiter.js";
import { __setChatInstanceManagerForTests } from "../../lobu/gateway.js";
import { ChatInstanceManager } from "../connections/chat-instance-manager.js";
import { chatMessageSignal } from "../connections/chat-route.js";
import { gchatPlatform } from "../connections/platforms/gchat.js";
import { resolveExactChatThread } from "../connections/platforms/shared.js";
import { WhatsAppWebAdapter } from "../connections/platforms/whatsapp-web-adapter.js";
import { resolveClaimingUserSlackIdentities } from "../connections/slack-claim-identities.js";
import { createConnectedGatewayStateAdapter } from "../connections/state-adapter.js";
import type { PlatformConnection } from "../connections/types.js";
import { mintTurnToken } from "../orchestration/agent-turn-producer.js";
import { type AssembledChatBridge, startAssembledChatBridge, waitFor } from "./helpers/chat-bridge-harness.js";
import { ensureDbForGatewayTests, resetTestDatabase, seedAgentRow } from "./helpers/db-setup.js";

setDefaultTimeout(30_000);

const ORG_A = "org-chat-link-a";
const ORG_B = "org-chat-link-b";
const AGENT_ID = "agent-chat-link";
const RUNTIME_CONNECTION_ID = "gchat-chat-link";
const DM_SPACE = "spaces/DDDD-chat-link-dm";
const SPACE = "spaces/AAAA-chat-link-room";
const ORIGIN = "https://cloud.example.test";
const SENDER = {
  name: "users/100000000000000000011",
  displayName: "Link Sender",
  email: "link.sender@example.test",
  type: "HUMAN",
};
/** `createTestSession` signs its cookie with this secret. */
const TEST_AUTH_SECRET_FOR_SESSIONS = "test-auth-secret-for-testing-only";
const TEST_ENCRYPTION_KEY = Buffer.from("12345678901234567890123456789012").toString("base64");
const previousEncryptionKey = process.env.ENCRYPTION_KEY;

const browser = {
  origin: ORIGIN,
  cookie: `${sessionCookieName(true)}=synthetic-session`,
  "content-type": "application/x-www-form-urlencoded",
};

/** Sign-outs the routes asked for, with the Set-Cookie each one returned. */
const signOuts: Request[] = [];
const SIGNED_OUT_COOKIE = `${sessionCookieName(true)}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;

/** The production routes, signed in as `user` (or signed out for null). */
function routesAs(user: TestUser | null) {
  return createChatIdentityRoutes({
    session: async () => (user ? { user: { id: user.id, email: user.email, name: user.name } } : null),
    signOut: async (request) => {
      signOuts.push(request);
      return [SIGNED_OUT_COOKIE];
    },
  });
}

const pageUrl = (token: string) => `${ORIGIN}/connect/chat-identity?token=${encodeURIComponent(token)}`;
/** The link's own path: sign-in comes back to it on whichever host it was opened. */
const linkPath = (token: string) => `/connect/chat-identity?${new URLSearchParams({ token })}`;

function submit(user: TestUser | null, token: string, headers: Record<string, string> = browser) {
  return routesAs(user).request(`${ORIGIN}/connect/chat-identity`, {
    method: "POST",
    headers,
    body: new URLSearchParams({ token }).toString(),
  });
}

function submitSwitch(user: TestUser | null, token: string, headers: Record<string, string> = browser) {
  return routesAs(user).request(`${ORIGIN}/connect/chat-identity`, {
    method: "POST",
    headers,
    body: new URLSearchParams({ token, switch_account: "1" }).toString(),
  });
}

/** The account-switch form every page that knows the token must offer. */
function expectSwitchAccountForm(html: string, token: string): void {
  expect(html).toContain('name="switch_account" value="1"');
  expect(html).toContain(`name="token" value="${token}"`);
}

/** One layout for the whole flow: Lobu card, phone viewport, dark mode. */
function expectLobuPage(html: string): void {
  expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
  expect(html).toContain("prefers-color-scheme: dark");
  expect(html).toContain('class="lobu-card"');
}

function submitJoin(user: TestUser | null, token: string) {
  return routesAs(user).request(`${ORIGIN}/connect/chat-identity`, {
    method: "POST",
    headers: browser,
    body: new URLSearchParams({ token, join: "1" }).toString(),
  });
}

async function memberRoleOf(userId: string, organizationId: string): Promise<string | null> {
  const [row] = await getDb()`
    SELECT role FROM "member" WHERE "userId" = ${userId} AND "organizationId" = ${organizationId} LIMIT 1
  `;
  return (row?.role as string | undefined) ?? null;
}

/** A second Google Chat sender, for users who must not hold `SENDER`'s Google account. */
const OTHER_SENDER = "users/100000000000000000022";

/**
 * The user's own Google sign-in, which proves the Google Chat sender with that
 * account id. A Google account belongs to one Lobu user, so this moves it.
 */
async function signedInWithGoogle(user: TestUser, sender = SENDER.name): Promise<void> {
  await getDb()`
    INSERT INTO account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
    VALUES (${`acct_${sender.slice("users/".length)}`}, ${sender.slice("users/".length)}, 'google', ${user.id}, now(), now())
    ON CONFLICT ("providerId", "accountId") DO UPDATE SET "userId" = EXCLUDED."userId"
  `;
}

function mint(organizationId = ORG_A, senderId = SENDER.name, platform = "gchat") {
  return mintChatIdentityLink({
    organizationId,
    connectionId: RUNTIME_CONNECTION_ID,
    platform,
    teamId: undefined,
    senderId,
    senderDisplayName: SENDER.displayName,
  });
}

async function claimCount(): Promise<number> {
  const rows = await getDb()`SELECT id FROM oauth_states WHERE scope = ${CHAT_IDENTITY_LINK_SCOPE}`;
  return rows.length;
}

async function identityRows(organizationId: string) {
  return getDb()`
    SELECT entity_id FROM entity_identities
    WHERE organization_id = ${organizationId} AND namespace = 'google_user_id' AND deleted_at IS NULL
  `;
}

async function seedOrgs(): Promise<void> {
  const sql = getDb();
  await sql`INSERT INTO organization (id, name, slug, visibility) VALUES (${ORG_A}, 'Acme Synthetic', 'acme-synthetic', 'private')`;
  await sql`INSERT INTO organization (id, name, slug, visibility) VALUES (${ORG_B}, 'Bravo Synthetic', 'bravo-synthetic', 'private')`;
  await seedAgentRow(AGENT_ID, { organizationId: ORG_A });
  await insertChatConnectionRow({
    id: RUNTIME_CONNECTION_ID,
    organizationId: ORG_A,
    platform: "gchat",
    agentId: AGENT_ID,
    settings: { allowGroups: true },
  });
}

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
  await ensureDbForGatewayTests();
});

afterAll(() => {
  if (previousEncryptionKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = previousEncryptionKey;
});

describe("chat identity link routes", () => {
  let member: TestUser;

  beforeEach(async () => {
    await resetTestDatabase();
    await seedOrgs();
    // A plain better-auth membership with no `$member` entity yet: the
    // redemption provisions it.
    member = await createTestUser({});
    await addUserToOrganization(member.id, ORG_A, "member");
    await signedInWithGoogle(member);
  });

  test("a platform with no identity registry entry gets no link", async () => {
    expect(await mint(ORG_A, "someone", "no-such-platform")).toBeNull();
    expect(await claimCount()).toBe(0);
  });

  test("GET shows both accounts and the org, and never mutates", async () => {
    const token = (await mint())!;
    const res = await routesAs(member).request(pageUrl(token));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    // no-referrer would make the form navigation send Origin: null, which the
    // POST refuses. strict-origin keeps Origin and strips the token.
    expect(res.headers.get("referrer-policy")).toBe("strict-origin");
    const html = await res.text();
    expect(html).toContain("Acme Synthetic");
    expect(html).toContain(member.email);
    expect(html).toContain("bot will then act as you in <strong>Acme Synthetic</strong>");
    expect(html).not.toContain("any workspace");
    expect(html).toContain("Group messages will continue to use only shared workspace access");
    // A human platform name and the sender's name, not the connector key and
    // the opaque platform id.
    expect(html).toContain("Google Chat");
    expect(html).toContain(SENDER.displayName);
    expect(html).not.toContain("gchat:");
    expect(html).not.toContain(SENDER.name);
    expect(html).toContain('method="post"');
    expectLobuPage(html);
    expectSwitchAccountForm(html, token);
    expect(await claimCount()).toBe(1);
    expect(await identityRows(ORG_A)).toHaveLength(0);
  });

  test("GET signed out signs in with the chat platform's own login and comes back to the same link", async () => {
    const token = (await mint())!;
    const res = await routesAs(null).request(pageUrl(token));
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "", "https://lobu.example");
    expect(location.pathname).toBe("/auth/login");
    // Google Chat's login provider: signing in with it also proves the chat identity.
    expect(location.searchParams.get("provider")).toBe("google");
    expect(location.searchParams.get("callbackUrl")).toBe(linkPath(token));
    expect(await claimCount()).toBe(1);
  });

  test("a link opened on a per-org subdomain signs in and links on that subdomain", async () => {
    const previous = process.env.PUBLIC_GATEWAY_URL;
    // Prod shape: the canonical host is configured, and acme.<zone> is an alias.
    process.env.PUBLIC_GATEWAY_URL = ORIGIN;
    __resetPublicOriginCachesForTests();
    try {
      const subdomain = "https://acme.cloud.example.test";
      // The page's own form, posted from the subdomain it was served on.
      const token = (await mint())!;
      const res = await routesAs(member).request(`${subdomain}/connect/chat-identity`, {
        method: "POST",
        headers: { ...browser, origin: subdomain },
        body: new URLSearchParams({ token }).toString(),
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("Chat account linked");
      expect(await claimCount()).toBe(0);

      // Signed out, login and the way back both stay on the subdomain.
      const fresh = (await mint())!;
      const signedOut = await routesAs(null).request(`${subdomain}${linkPath(fresh)}`);
      expect(signedOut.status).toBe(302);
      const login = new URL(signedOut.headers.get("location") ?? "", subdomain);
      expect(login.origin).toBe(subdomain);
      expect(login.searchParams.get("callbackUrl")).toBe(linkPath(fresh));
    } finally {
      if (previous === undefined) delete process.env.PUBLIC_GATEWAY_URL;
      else process.env.PUBLIC_GATEWAY_URL = previous;
      __resetPublicOriginCachesForTests();
    }
  });

  test.each([
    ["slack", "slack"],
    ["gchat", "google"],
    ["x", "twitter"],
    ["whatsapp.web", null],
    ["linkedin", null],
  ])("a %s link signs in with login provider %s", (platform, provider) => {
    expect(loginProviderForChatPlatform(platform)).toBe(provider);
  });

  test("POST without the same-origin browser session is refused and links nothing", async () => {
    const token = (await mint())!;
    for (const headers of [
      { ...browser, origin: "https://evil.example" },
      // Another workspace's per-org subdomain is another origin.
      { ...browser, origin: "https://other.cloud.example.test" },
      { ...browser, origin: "null" },
      { cookie: browser.cookie, "content-type": browser["content-type"] },
      { ...browser, cookie: "" },
      { ...browser, authorization: "Bearer synthetic-token" },
    ]) {
      expect((await submit(member, token, headers)).status).toBe(403);
    }
    expect(await claimCount()).toBe(1);
    expect(await identityRows(ORG_A)).toHaveLength(0);
  });

  test("a member's POST links the identity and burns the link", async () => {
    const token = (await mint())!;
    const res = await submit(member, token);
    expect(res.status).toBe(200);
    expect(res.headers.get("referrer-policy")).toBe("strict-origin");
    const linked = await res.text();
    expect(linked).toContain("Chat account linked");
    expectLobuPage(linked);
    // Not a dead end: back to the chat, or on into the workspace.
    expect(linked).toContain("You can close this tab and go back to your chat");
    expect(linked).toContain('href="/acme-synthetic"');
    expect(await resolveChatSenderMember("gchat", undefined, SENDER.name, ORG_A)).toEqual({
      userId: member.id,
      role: "member",
    });
    expect(await claimCount()).toBe(0);

    const replay = await submit(member, token);
    expect(replay.status).toBe(410);
    const expired = await replay.text();
    expect(expired).toContain("expired or was already used");
    expect(expired).toContain("Send the bot a direct message again");
    expectLobuPage(expired);
  });

  test("an expired link is refused on GET and POST", async () => {
    const token = (await mint())!;
    await getDb()`UPDATE oauth_states SET expires_at = now() - interval '1 second' WHERE scope = ${CHAT_IDENTITY_LINK_SCOPE}`;
    expect((await routesAs(member).request(pageUrl(token))).status).toBe(410);
    expect((await submit(member, token)).status).toBe(410);
    expect(await identityRows(ORG_A)).toHaveLength(0);
  });

  test("a disabled connection or a data connection cannot redeem a chat link", async () => {
    const token = (await mint())!;
    await getDb()`UPDATE connections SET status = 'paused' WHERE organization_id = ${ORG_A}`;
    expect((await submit(member, token)).status).toBe(410);
    await getDb()`UPDATE connections SET status = 'active', credential_mode = NULL WHERE organization_id = ${ORG_A}`;
    expect((await submit(member, token)).status).toBe(410);
    expect(await identityRows(ORG_A)).toHaveLength(0);
    expect(await claimCount()).toBe(1);
  });

  test("a WhatsApp Web device connection redeems its link by its numeric runtime id", async () => {
    // Connector-transport chat runs under `connections.id` and holds no
    // credential of its own.
    const [row] = await getDb()`INSERT INTO connections (organization_id, connector_key, slug, status, visibility)
      VALUES (${ORG_A}, 'whatsapp.web', 'whatsapp-web', 'active', 'private') RETURNING id`;
    const senderJid = "15550001111@s.whatsapp.net";
    const token = (await mintChatIdentityLink({
      organizationId: ORG_A,
      connectionId: String(row.id),
      platform: "whatsapp.web",
      teamId: undefined,
      senderId: senderJid,
      senderDisplayName: "WhatsApp Sender",
    }))!;
    expect((await submit(member, token)).status).toBe(200);
    expect(await resolveChatSenderMember("whatsapp.web", undefined, senderJid, ORG_A)).toEqual({
      userId: member.id,
      role: "member",
    });
  });

  test("concurrent redemptions of one token succeed only once", async () => {
    await provisionMemberAndCoreIdentities(ORG_A, { userId: member.id, email: member.email, role: "member" });
    const token = (await mint())!;
    const responses = await Promise.all([submit(member, token), submit(member, token)]);
    expect(responses.map((res) => res.status).sort()).toEqual([200, 410]);
    expect(await claimCount()).toBe(0);
    expect(await resolveChatUserIdentity("gchat", undefined, SENDER.name, ORG_A)).toBe(member.id);
  });

  test("a link-proven identity is trusted only in the org whose connection offered it", async () => {
    // A BYO or device connection's owner can report any sender, so a redeemed
    // link proves the identity only inside that connection's organization.
    const token = (await mint(ORG_A))!;
    expect((await submit(member, token)).status).toBe(200);
    await addUserToOrganization(member.id, ORG_B, "member");
    expect(await resolveChatSenderMember("gchat", undefined, SENDER.name, ORG_A)).toEqual({
      userId: member.id,
      role: "member",
    });
    expect(await resolveChatSenderMember("gchat", undefined, SENDER.name, ORG_B)).toBeNull();
    expect(await resolveChatUserIdentity("gchat", undefined, SENDER.name)).toBeNull();
  });

  test("links redeemed in two orgs by two users each stay inside their own org", async () => {
    // WhatsApp has no login that proves its accounts, so a link is all either
    // org can offer, and each stays inside its own org.
    const other = await createTestUser({});
    await addUserToOrganization(other.id, ORG_B, "member");
    const senderJid = "15550002222@s.whatsapp.net";
    const tokens: string[] = [];
    for (const [user, org] of [[member, ORG_A], [other, ORG_B]] as const) {
      await provisionMemberAndCoreIdentities(org, { userId: user.id, email: user.email, role: "member" });
      const [row] = await getDb()`INSERT INTO connections (organization_id, connector_key, slug, status, visibility)
        VALUES (${org}, 'whatsapp.web', 'whatsapp-web', 'active', 'private') RETURNING id`;
      tokens.push((await mintChatIdentityLink({
        organizationId: org,
        connectionId: String(row.id),
        platform: "whatsapp.web",
        teamId: undefined,
        senderId: senderJid,
      }))!);
    }
    const responses = await Promise.all([submit(member, tokens[0]), submit(other, tokens[1])]);
    expect(responses.map((res) => res.status)).toEqual([200, 200]);
    expect(await resolveChatUserIdentity("whatsapp.web", undefined, senderJid, ORG_A)).toBe(member.id);
    expect(await resolveChatUserIdentity("whatsapp.web", undefined, senderJid, ORG_B)).toBe(other.id);
    expect(await resolveChatUserIdentity("whatsapp.web", undefined, senderJid)).toBeNull();
  });

  test("a link squatted in one org never blocks the provider-proven owner elsewhere", async () => {
    const token = (await mint())!;
    expect((await submit(member, token)).status).toBe(200);
    const owner = await createTestUser({});
    await addUserToOrganization(owner.id, ORG_B, "member");
    await provisionMemberAndCoreIdentities(ORG_B, { userId: owner.id, email: owner.email, role: "member" });
    await persistLoginChatIdentity(
      { providerId: "google", userId: owner.id, accountId: SENDER.name.slice("users/".length) },
      {
        resolveMemberOrgsForUser,
        getEnabledLoginProviderConfigs: async () => [],
        fetchUserInfoWithRaw: async () => ({ raw: null, normalized: null }),
      },
    );
    expect(await identityRows(ORG_B)).toHaveLength(1);
    // Provider proof is global; the org holding the link fails closed.
    expect(await resolveChatUserIdentity("gchat", undefined, SENDER.name)).toBe(owner.id);
    expect(await resolveChatUserIdentity("gchat", undefined, SENDER.name, ORG_B)).toBe(owner.id);
    expect(await resolveChatUserIdentity("gchat", undefined, SENDER.name, ORG_A)).toBeNull();
  });

  test("a redeemed link addresses owner DMs only for the org that offered it", async () => {
    const token = (await mint(ORG_A))!;
    expect((await submit(member, token)).status).toBe(200);
    await addUserToOrganization(member.id, ORG_B, "member");
    expect(await resolveChatUserIdForUser(member.id, "gchat", null, ORG_A)).not.toBeNull();
    expect(await resolveChatUserIdForUser(member.id, "gchat", null, ORG_B)).toBeNull();
  });

  test("a redeemed link is never provider proof for a Slack installation claim", async () => {
    const { memberEntityId } = await provisionMemberAndCoreIdentities(ORG_A, {
      userId: member.id,
      email: member.email,
      role: "member",
    });
    const adopt = (key: string, proof: "provider" | "link") =>
      withChatIdentityLock(SLACK_IDENTITY.USER_ID, key, (tx) =>
        adoptChatIdentityOntoMember(tx, ORG_A, memberEntityId, SLACK_IDENTITY.USER_ID, key, member.id, proof),
      );
    expect(await adopt("TLINKTEAM:ULINKUSER", "link")).toBe("created");
    expect(await resolveClaimingUserSlackIdentities(member.id)).toEqual([]);
    expect(await adopt("TSIGNTEAM:USIGNUSER", "provider")).toBe("created");
    expect(await resolveClaimingUserSlackIdentities(member.id)).toEqual([
      { teamId: "TSIGNTEAM", slackUserId: "USIGNUSER" },
    ]);
  });

  test("a non-member is told to ask an admin and nothing is linked", async () => {
    const outsider = await createTestUser({});
    await signedInWithGoogle(outsider, OTHER_SENDER);
    const token = (await mint(ORG_A, OTHER_SENDER))!;
    const page = await routesAs(outsider).request(pageUrl(token));
    expect(page.status).toBe(403);
    const html = await page.text();
    expect(html).toContain("Ask an admin of Acme Synthetic to invite you");
    // Signed in with the wrong account is the likeliest cause: say which one,
    // and offer the switch.
    expect(html).toContain(outsider.email);
    expectLobuPage(html);
    expectSwitchAccountForm(html, token);
    const res = await submit(outsider, token);
    expect(res.status).toBe(403);
    const posted = await res.text();
    expect(posted).toContain("Ask an admin of Acme Synthetic to invite you");
    expectSwitchAccountForm(posted, token);
    expect(await identityRows(ORG_A)).toHaveLength(0);
    expect(await resolveChatUserIdentity("gchat", undefined, OTHER_SENDER)).toBeNull();
  });

  test("a non-member of a public workspace joins and links in one step, only when they ask to", async () => {
    await getDb()`UPDATE organization SET visibility = 'public' WHERE id = ${ORG_A}`;
    const outsider = await createTestUser({});
    await signedInWithGoogle(outsider, OTHER_SENDER);
    const token = (await mint(ORG_A, OTHER_SENDER))!;
    const page = await routesAs(outsider).request(pageUrl(token));
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Join and link");
    expect(html).toContain('name="join" value="1"');
    expectLobuPage(html);
    expectSwitchAccountForm(html, token);

    // A plain link submission never joins anyone.
    expect((await submit(outsider, token)).status).toBe(403);
    expect(await memberRoleOf(outsider.id, ORG_A)).toBeNull();

    const res = await submitJoin(outsider, token);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("You joined <strong>Acme Synthetic</strong>");
    expect(await memberRoleOf(outsider.id, ORG_A)).toBe("member");
    expect(await resolveChatUserIdentity("gchat", undefined, OTHER_SENDER, ORG_A)).toBe(outsider.id);
    expect(await claimCount()).toBe(0);
  });

  test("asking to join a private workspace joins nothing and links nothing", async () => {
    const outsider = await createTestUser({});
    await signedInWithGoogle(outsider, OTHER_SENDER);
    const token = (await mint(ORG_A, OTHER_SENDER))!;
    const res = await submitJoin(outsider, token);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("Ask an admin of Acme Synthetic to invite you");
    expect(await memberRoleOf(outsider.id, ORG_A)).toBeNull();
    expect(await identityRows(ORG_A)).toHaveLength(0);
  });

  test("an expired link never joins a public workspace", async () => {
    await getDb()`UPDATE organization SET visibility = 'public' WHERE id = ${ORG_A}`;
    const outsider = await createTestUser({});
    const token = (await mint())!;
    await getDb()`UPDATE oauth_states SET expires_at = now() - interval '1 second' WHERE scope = ${CHAT_IDENTITY_LINK_SCOPE}`;
    expect((await submitJoin(outsider, token)).status).toBe(410);
    expect(await memberRoleOf(outsider.id, ORG_A)).toBeNull();
  });

  test("joining reports the new membership when the chat identity belongs to another user", async () => {
    await getDb()`UPDATE organization SET visibility = 'public' WHERE id = ${ORG_A}`;
    await linkChatIdentityInGraph({ organizationId: ORG_A, userId: member.id, platform: "gchat", platformUserId: SENDER.name });
    const outsider = await createTestUser({});
    await signedInWithGoogle(outsider);
    const token = (await mint())!;
    const res = await submitJoin(outsider, token);
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(html).toContain("You joined Acme Synthetic, but this chat account could not be linked");
    expect(html).not.toContain("Nothing was changed");
    expect(await memberRoleOf(outsider.id, ORG_A)).toBe("member");
    expect(await resolveChatUserIdentity("gchat", undefined, SENDER.name, ORG_A)).toBe(member.id);
    expect(await identityRows(ORG_A)).toHaveLength(1);
    expect(await claimCount()).toBe(1);
  });

  test("an identity already linked to another member is refused and the original link stays", async () => {
    const owner = await createTestUser({});
    await addUserToOrganization(owner.id, ORG_A, "member");
    await linkChatIdentityInGraph({ organizationId: ORG_A, userId: owner.id, platform: "gchat", platformUserId: SENDER.name });
    const token = (await mint())!;
    const res = await submit(member, token);
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(html).toContain("already linked to a different Lobu account");
    expectLobuPage(html);
    // The link survives a conflict, so the other account can still claim it.
    expectSwitchAccountForm(html, token);
    expect(await resolveChatUserIdentity("gchat", undefined, SENDER.name)).toBe(owner.id);
    expect(await identityRows(ORG_A)).toHaveLength(1);
  });

  test("an identity another user holds in a different org is refused too", async () => {
    const owner = await createTestUser({});
    await addUserToOrganization(owner.id, ORG_B, "member");
    await linkChatIdentityInGraph({ organizationId: ORG_B, userId: owner.id, platform: "gchat", platformUserId: SENDER.name });
    const token = (await mint())!;
    expect((await submit(member, token)).status).toBe(409);
    expect(await identityRows(ORG_A)).toHaveLength(0);
    expect(await resolveChatUserIdentity("gchat", undefined, SENDER.name)).toBe(owner.id);
  });

  test("an installed connector's own name labels the chat account", async () => {
    await createTestConnectorDefinition({ key: "gchat", name: "Team Chat (synthetic)", organization_id: ORG_A });
    const token = (await mint())!;
    const html = await (await routesAs(member).request(pageUrl(token))).text();
    expect(html).toContain("Team Chat (synthetic)");
  });

  test("a sender with no display name is shown by platform id", async () => {
    const token = (await mintChatIdentityLink({
      organizationId: ORG_A,
      connectionId: RUNTIME_CONNECTION_ID,
      platform: "gchat",
      teamId: undefined,
      senderId: SENDER.name,
    }))!;
    const html = await (await routesAs(member).request(pageUrl(token))).text();
    expect(html).toContain(SENDER.name);
  });

  test("switching accounts signs out and comes back to the same link through login", async () => {
    signOuts.length = 0;
    const token = (await mint())!;
    const res = await submitSwitch(member, token);
    expect(res.status).toBe(303);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("strict-origin");
    const location = res.headers.get("location") ?? "";
    // Back through the chat platform's own login, which proves the account.
    expect(location.startsWith("/auth/login?provider=google&callbackUrl=")).toBe(true);
    expect(new URL(location, ORIGIN).searchParams.get("callbackUrl")).toBe(linkPath(token));
    expect(res.headers.getSetCookie()).toEqual([SIGNED_OUT_COOKIE]);
    expect(signOuts).toHaveLength(1);
    // Switching links nothing and keeps the link for the next account.
    expect(await claimCount()).toBe(1);
    expect(await identityRows(ORG_A)).toHaveLength(0);
  });

  test("switching accounts is a same-origin browser form, and a dead link signs nobody out", async () => {
    signOuts.length = 0;
    const token = (await mint())!;
    expect((await submitSwitch(member, token, { ...browser, origin: "https://evil.example" })).status).toBe(403);
    expect((await submitSwitch(member, token, { ...browser, cookie: "" })).status).toBe(403);
    expect((await submitSwitch(member, "not-a-token")).status).toBe(410);
    expect(signOuts).toHaveLength(0);
    expect(await claimCount()).toBe(1);
  });

  test("switching accounts ends the real Better Auth session", async () => {
    const origin = resolveBaseUrl({ request: new Request(pageUrl("x")) });
    const env = { ...process.env, BETTER_AUTH_SECRET: TEST_AUTH_SECRET_FOR_SESSIONS } as unknown as Env;
    const session = await createTestSession(member.id);
    const token = (await mint())!;
    const routes = createChatIdentityRoutes();
    const res = await routes.request(
      `${origin}/connect/chat-identity`,
      {
        method: "POST",
        headers: { origin, cookie: session.cookieHeader, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token, switch_account: "1" }).toString(),
      },
      env,
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(
      `/auth/login?${new URLSearchParams({ provider: "google", callbackUrl: linkPath(token) })}`,
    );
    const cleared = res.headers.getSetCookie().find((c) => c.startsWith(`${session.cookieHeader.split("=", 1)[0]}=`));
    expect(cleared).toMatch(/Max-Age=0/i);
    expect(await getDb()`SELECT 1 FROM "session" WHERE id = ${session.sessionId}`).toHaveLength(0);
    expect(await claimCount()).toBe(1);
  });

  test("someone who reads the link but never signed in with the sender's account cannot redeem it", async () => {
    // A device connector's operator sees every DM the bot sends, links included.
    const reader = await createTestUser({});
    await addUserToOrganization(reader.id, ORG_A, "owner");
    const token = (await mint())!;
    const page = await routesAs(reader).request(pageUrl(token));
    expect(page.status).toBe(403);
    const html = await page.text();
    expect(html).toContain("Show this Google Chat account is yours");
    expect(html).toContain(SENDER.displayName);
    expect(html).toContain(reader.email);
    expect(html).not.toContain("Link account");
    expectLobuPage(html);
    expectSwitchAccountForm(html, token);
    for (const res of [await submit(reader, token), await submitJoin(reader, token)]) {
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("nothing was linked");
    }
    expect(await identityRows(ORG_A)).toHaveLength(0);
    expect(await claimCount()).toBe(1);

    // The sender, signed in with that account, still links it.
    expect((await submit(member, token)).status).toBe(200);
    expect(await resolveChatSenderMember("gchat", undefined, SENDER.name, ORG_A)).toEqual({
      userId: member.id,
      role: "member",
    });
  });

  test("an X link needs the X sign-in that names the sender", async () => {
    const xSender = "1234567890123";
    const token = (await mintChatIdentityLink({
      organizationId: ORG_A,
      connectionId: "x-chat-link",
      platform: "x",
      teamId: undefined,
      senderId: xSender,
      senderDisplayName: "X Sender",
    }))!;
    expect((await routesAs(member).request(pageUrl(token))).status).toBe(403);
    await getDb()`
      INSERT INTO account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
      VALUES ('acct_x_other', '999', 'twitter', ${member.id}, now(), now())
    `;
    expect((await routesAs(member).request(pageUrl(token))).status).toBe(403);
    await getDb()`
      INSERT INTO account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
      VALUES ('acct_x_sender', ${xSender}, 'twitter', ${member.id}, now(), now())
    `;
    const page = await routesAs(member).request(pageUrl(token));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Link account");
  });

  test("a Slack link needs a Slack sign-in in the sender's own workspace", async () => {
    const token = (await mintChatIdentityLink({
      organizationId: ORG_A,
      connectionId: "slack-chat-link",
      platform: "slack",
      teamId: "TLINKTEAM",
      senderId: "ULINKUSER",
      senderDisplayName: "Slack Sender",
    }))!;
    const idToken = (teamId: string) =>
      `e30.${Buffer.from(JSON.stringify({ "https://slack.com/team_id": teamId, sub: "ULINKUSER" })).toString("base64url")}.sig`;
    // The same bare user id in another workspace is someone else.
    await getDb()`
      INSERT INTO account (id, "accountId", "providerId", "userId", "accessToken", "idToken", "createdAt", "updatedAt")
      VALUES ('acct_slack_other', 'ULINKUSER', 'slack', ${member.id}, 'synthetic', ${idToken("TOTHERTEAM")}, now(), now())
    `;
    expect((await routesAs(member).request(pageUrl(token))).status).toBe(403);
    await getDb()`UPDATE account SET "idToken" = ${idToken("TLINKTEAM")} WHERE id = 'acct_slack_other'`;
    expect((await routesAs(member).request(pageUrl(token))).status).toBe(200);
  });

  test("a link offered in org A never links into org B", async () => {
    const bOnly = await createTestUser({});
    await addUserToOrganization(bOnly.id, ORG_B, "member");
    await signedInWithGoogle(bOnly, OTHER_SENDER);
    const bOnlyRes = await submit(bOnly, (await mint(ORG_A, OTHER_SENDER))!);
    expect(bOnlyRes.status).toBe(403);
    expect(await bOnlyRes.text()).toContain("Ask an admin of Acme Synthetic to invite you");
    expect(await identityRows(ORG_A)).toHaveLength(0);
    expect(await identityRows(ORG_B)).toHaveLength(0);
    const token = (await mint(ORG_A))!;

    // A member of both orgs links only where the link was offered.
    await addUserToOrganization(member.id, ORG_B, "member");
    expect((await submit(member, token)).status).toBe(200);
    expect(await identityRows(ORG_A)).toHaveLength(1);
    expect(await identityRows(ORG_B)).toHaveLength(0);
  });
});

describe("Google Chat DM -> chat identity link -> member turn", () => {
  let chat: Chat;
  let state: StateAdapter;
  let bridge: AssembledChatBridge;
  let created: Array<Record<string, any>>;
  let member: TestUser;

  async function deliver(body: Record<string, unknown>): Promise<number> {
    const tasks: Promise<unknown>[] = [];
    const response = await chat.webhooks.gchat(
      new Request(`https://gateway.example.test/api/v1/webhooks/${RUNTIME_CONNECTION_ID}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { waitUntil: (task) => tasks.push(task) },
    );
    await Promise.all(tasks);
    return response.status;
  }

  function directMessage(messageId: string, text: string): Record<string, unknown> {
    const space = { name: DM_SPACE, type: "DM", spaceType: "DIRECT_MESSAGE" };
    return {
      type: "MESSAGE",
      eventTime: "2026-10-13T12:00:00Z",
      space,
      user: SENDER,
      message: { name: `${DM_SPACE}/messages/${messageId}`, createTime: "2026-10-13T12:00:00Z", text, sender: SENDER, space },
    };
  }

  function spaceMention(messageId: string, text: string): Record<string, unknown> {
    const space = { name: SPACE, type: "ROOM", spaceType: "SPACE" };
    return {
      type: "MESSAGE",
      eventTime: "2026-10-13T12:00:00Z",
      space,
      user: SENDER,
      message: {
        name: `${SPACE}/messages/${messageId}`,
        createTime: "2026-10-13T12:00:00Z",
        text: `@Lobu ${text}`,
        argumentText: ` ${text}`,
        sender: SENDER,
        space,
        thread: { name: `${SPACE}/threads/t1` },
        annotations: [
          {
            type: "USER_MENTION",
            startIndex: 0,
            length: 5,
            userMention: { user: { name: "users/lobu-bot", displayName: "Lobu", type: "BOT" }, type: "MENTION" },
          },
        ],
      },
    };
  }

  /** The worker token the production producer mints for the newest queued turn. */
  async function mintNewestTurn() {
    const [row] = await getDb()<{ id: number; action_input: Record<string, any> }[]>`
      SELECT id, action_input FROM runs WHERE run_type = 'chat_message' ORDER BY id DESC LIMIT 1
    `;
    if (!row) throw new Error("no queued chat turn");
    return verifyWorkerToken(await mintTurnToken(row.action_input as never, Number(row.id)));
  }

  beforeEach(async () => {
    await resetTestDatabase();
    await seedOrgs();
    member = await createTestUser({});
    await addUserToOrganization(member.id, ORG_A, "member");
    await signedInWithGoogle(member);

    state = await createConnectedGatewayStateAdapter();
    const adapter: any = await gchatPlatform.createAdapter({
      credentials: JSON.stringify({
        client_email: "lobu-chat@example.iam.gserviceaccount.com",
        private_key: "not-used-by-the-inbound-webhook-test",
        project_id: "lobu-chat-test",
      }),
      disableSignatureVerification: true,
      userName: "lobu",
    });
    created = [];
    resetRateLimiterForTests();
    adapter.chatApi.spaces.messages.create = mock(async (request: Record<string, any>) => {
      created.push(request);
      return { data: { name: `${request.parent}/messages/bot-${created.length}` } };
    });
    adapter.chatApi.spaces.messages.update = mock(async (request: Record<string, any>) => ({ data: { name: request.name } }));
    adapter.fetchMessages = mock(async () => ({ messages: [] }));
    adapter.startTyping = mock(async () => undefined);
    chat = new Chat({ userName: "lobu", adapters: { gchat: adapter }, state, logger: "silent" });
    const connection: PlatformConnection = {
      id: RUNTIME_CONNECTION_ID,
      platform: "gchat",
      organizationId: ORG_A,
      agentId: AGENT_ID,
      config: { platform: "gchat", disableSignatureVerification: true },
      settings: { allowGroups: true },
      metadata: {},
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    };
    bridge = await startAssembledChatBridge(chat, state, connection);
    // The production post path, on an instance this "replica" already runs.
    __setChatInstanceManagerForTests(Object.assign(Object.create(ChatInstanceManager.prototype), {
      ensureConnectionRunning: async () => true,
      instances: new Map([[RUNTIME_CONNECTION_ID, { chat, connection }]]),
    }));
  });

  afterEach(async () => {
    __setChatInstanceManagerForTests(undefined);
    await bridge?.stop();
  });

  test("an unlinked member follows the DM notice's link and their next DM turn runs as the member", async () => {
    expect(await deliver(directMessage("dm-1", "hello?"))).toBe(200);
    await waitFor(() => expect(created).toHaveLength(1));
    const notice = String(created[0]?.requestBody?.text);
    expect(notice).toContain("If you're a member, connect your Lobu account: ");
    const match = notice.match(/https:\/\/gateway\.example\.test\/connect\/chat-identity\?token=([^\s]+)/);
    expect(match).not.toBeNull();
    const token = decodeURIComponent(match![1]!);

    // Before linking, the DM turn is reply-only.
    await waitFor(async () => {
      expect(await getDb()`SELECT id FROM runs WHERE run_type = 'chat_message'`).toHaveLength(1);
    });
    expect(await mintNewestTurn()).toMatchObject({ chatAccess: "reply_only" });

    expect((await routesAs(member).request(pageUrl(token))).status).toBe(200);
    expect((await submit(member, token)).status).toBe(200);
    // The DM the link was offered in hears that it worked.
    await waitFor(() => expect(created).toHaveLength(2));
    expect(created[1]?.parent).toBe(DM_SPACE);
    expect(created[1]?.requestBody?.text).toContain("Acme Synthetic");

    expect(await deliver(directMessage("dm-2", "now what's on my plate?"))).toBe(200);
    await waitFor(async () => {
      expect(await getDb()`SELECT id FROM runs WHERE run_type = 'chat_message'`).toHaveLength(2);
    });
    expect(await mintNewestTurn()).toMatchObject({ chatAccess: "member", actorUserId: member.id });
    // A linked member gets no further notices.
    expect(created).toHaveLength(2);
  });

  test("a group notice contains no link and does not suppress the next DM link", async () => {
    const [conn] = await getDb()<{ id: number }[]>`
      SELECT id FROM connections WHERE organization_id = ${ORG_A} AND connector_key = 'gchat'
    `;
    await createTestAutomationSubscription({
      organizationId: ORG_A,
      agentId: AGENT_ID,
      connectionId: Number(conn!.id),
      platform: "gchat",
      channelId: SPACE,
    });
    expect(await deliver(spaceMention("space-1", "status?"))).toBe(200);
    await waitFor(() => expect(created).toHaveLength(1));
    const notice = String(created[0]?.requestBody?.text);
    expect(notice).toMatch(/direct/i);
    expect(notice).not.toContain("/connect/chat-identity");
    expect(await claimCount()).toBe(0);
    expect(await deliver(directMessage("dm-after-group", "link me"))).toBe(200);
    await waitFor(() => expect(created).toHaveLength(2));
    expect(String(created[1]?.requestBody?.text)).toContain("/connect/chat-identity");
    expect(await claimCount()).toBe(1);
  });

  test("a DM after the link expiry window gets a replacement link", async () => {
    expect(await deliver(directMessage("dm-expiry-1", "hello"))).toBe(200);
    await waitFor(() => expect(created).toHaveLength(1));
    const first = String(created[0]?.requestBody?.text);
    expect(await deliver(directMessage("dm-expiry-2", "hello again"))).toBe(200);
    expect(created).toHaveLength(1);
    const realNow = Date.now;
    const clock = spyOn(Date, "now").mockImplementation(
      () => realNow() + (CHAT_IDENTITY_LINK_TTL_SECONDS + 1) * 1000,
    );
    try {
      expect(await deliver(directMessage("dm-expiry-3", "new link please"))).toBe(200);
      await waitFor(() => expect(created).toHaveLength(2));
      const replacement = String(created[1]?.requestBody?.text);
      expect(replacement).toContain("/connect/chat-identity");
      expect(replacement).not.toBe(first);
    } finally {
      clock.mockRestore();
    }
  });
});

test("a member of a workspace linked to a foreign WhatsApp group receives its account link privately", async () => {
  await resetTestDatabase();
  await seedOrgs();
  resetRateLimiterForTests();
  const owner = await createTestUser({});
  const member = await createTestUser({});
  await addUserToOrganization(owner.id, ORG_A, "admin");
  await addUserToOrganization(owner.id, ORG_B, "admin");
  await addUserToOrganization(member.id, ORG_A, "member");
  const sender = "15550001111@lid";
  const otherSender = "15550002222@lid";
  const group = "120363000000000001@g.us";
  const [row] = await getDb()<{ id: number }[]>`
    INSERT INTO connections (organization_id, connector_key, slug, status, visibility)
    VALUES (${ORG_B}, 'whatsapp.web', 'synthetic-wa-chat', 'active', 'private')
    RETURNING id
  `;
  const id = String(row!.id);
  await createTestAutomationSubscription({
    organizationId: ORG_A, agentId: AGENT_ID, connectionId: Number(id),
    platform: "whatsapp.web", channelId: group, configuredBy: owner.id,
  });
  // The connection's workspace is public and has its own `person` type; the
  // linked workspace has none. Its sender contacts must never borrow that type.
  await getDb()`UPDATE organization SET visibility = 'public' WHERE id = ${ORG_B}`;
  await getDb()`INSERT INTO entity_types (slug, name, organization_id) VALUES ('person', 'Person', ${ORG_B})`;
  const foreignTypedEntities = () => getDb()`
    SELECT e.id FROM entities e JOIN entity_types et ON et.id = e.entity_type_id
    WHERE e.organization_id = ${ORG_A} AND et.organization_id IS DISTINCT FROM e.organization_id
  `;

  const sent: Array<{ chat_jid: unknown; text: unknown }> = [];
  const adapter = new WhatsAppWebAdapter({
    connectionId: id,
    userName: "lobu",
    newIdempotencyKey: () => crypto.randomUUID(),
    execute: async ({ input }) => {
      if (input.chat_jid === otherSender) {
        return { status: "failed", error: "Synthetic direct message delivery error" };
      }
      sent.push({ chat_jid: input.chat_jid, text: input.text });
      return { status: "completed", output: { sent: true, message_id: `bot-${sent.length}` } };
    },
  });
  const state = await createConnectedGatewayStateAdapter();
  const chat = new Chat({ userName: "lobu", adapters: { "whatsapp.web": adapter }, state, logger: "silent" });
  const connection: PlatformConnection = {
    id, platform: "whatsapp.web", organizationId: ORG_B, status: "active",
    config: { platform: "whatsapp.web" }, settings: { allowGroups: true },
    createdAt: 1, updatedAt: 1,
  };
  const bridge = await startAssembledChatBridge(chat, state, connection);
  const instance = bridge.manager.getInstance(id)!;
  const manager = Object.assign(Object.setPrototypeOf(bridge.manager, ChatInstanceManager.prototype), {
    ensureConnectionRunning: async () => true,
    instances: new Map([[id, instance]]),
  });
  __setChatInstanceManagerForTests(manager);
  async function deliver(messageId: string, senderId = sender) {
    const message = adapter.parseMessage({
      id: messageId, chat_jid: group, sender_jid: senderId, text: "ERP status?", mentions_me: true,
    });
    const thread = await resolveExactChatThread(chat, connection.platform, message.threadId);
    const plan = await planAutomationActivationsForRuntimeConnection({
      connectionOrganizationId: ORG_B, runtimeConnectionId: id,
      signal: chatMessageSignal({
        platform: connection.platform, connectionId: id, channelId: group,
        conversationId: message.threadId, userId: senderId, messageId,
        text: message.text, isMention: true, occurredAt: new Date().toISOString(),
      }),
    });
    expect(plan.replyTargets.map((target) => target.organizationId)).toEqual([ORG_A]);
    await instance.messageBridge!.handleAdmittedSourceMessage(thread, message, plan);
  }
  async function newestTurn() {
    const [run] = await getDb()`SELECT id, action_input FROM runs WHERE run_type = 'chat_message' ORDER BY id DESC LIMIT 1`;
    return verifyWorkerToken(await mintTurnToken(run.action_input, Number(run.id)));
  }

  try {
    await deliver("group-unlinked");
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.chat_jid).toBe(sender);
    const match = String(sent[0]?.text).match(/https:\/\/gateway\.example\.test\/connect\/chat-identity\?token=([^\s]+)/);
    expect(match).not.toBeNull();
    const token = decodeURIComponent(match![1]!);
    expect(await newestTurn()).toMatchObject({ chatAccess: "reply_only", organizationId: ORG_A });
    expect(await claimCount()).toBe(1);

    await deliver("group-unlinked-again");
    expect(sent).toHaveLength(1);
    expect(await claimCount()).toBe(1);
    // Capture (and its sender attribution) has settled in the linked workspace.
    await waitFor(async () => expect(await getDb()`
      SELECT 1 FROM channel_messages
      WHERE organization_id = ${ORG_A} AND platform_message_id = ${`${id}:group-unlinked-again`}
    `).toHaveLength(1));

    const page = await routesAs(member).request(pageUrl(token));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Acme Synthetic");
    const outsider = await createTestUser({});
    await addUserToOrganization(outsider.id, ORG_B, "member");
    expect((await submit(outsider, token)).status).toBe(403);
    expect((await submit(member, token)).status).toBe(200);
    expect(await foreignTypedEntities()).toEqual([]);
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]?.chat_jid).toBe(sender);
    expect(await resolveChatSenderMember("whatsapp.web", undefined, sender, ORG_B)).toBeNull();

    await deliver("group-linked");
    expect(await newestTurn()).toMatchObject({
      chatAccess: "org_shared", actorUserId: member.id, organizationId: ORG_A,
    });
    expect(sent).toHaveLength(2);

    await deliver("private-send-failed", otherSender);
    expect(sent).toHaveLength(3);
    expect(sent[2]?.chat_jid).toBe(group);
    expect(String(sent[2]?.text)).not.toContain("/connect/chat-identity");
  } finally {
    __setChatInstanceManagerForTests(undefined);
    await bridge.stop();
  }
});
