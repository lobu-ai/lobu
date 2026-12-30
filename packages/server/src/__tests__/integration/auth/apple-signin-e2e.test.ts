/**
 * Sign in with Apple as Lobu's iPhone app does it: the app shows Apple's own
 * sheet and posts the ID token to Better Auth's `/sign-in/social`. The token is
 * signed with a key made for the test, which the stubbed Apple key endpoint
 * publishes, so the signature, issuer and audience checks are the real ones.
 */
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearLoginProviderCachesForTests } from "../../../auth/config";
import { clearAuthCacheForTests, createAuth } from "../../../auth/index";
import type { Env } from "../../../index";
import { getEnvFromProcess } from "../../../utils/env";
import { initWorkspaceProvider } from "../../../workspace";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import { createTestUser } from "../../setup/test-fixtures";

const ORIGIN = "http://localhost";
const BUNDLE_ID = "ai.lobu.ios";

describe("Sign in with Apple from the iPhone app", () => {
  let keys: Awaited<ReturnType<typeof generateKeyPair>>;

  beforeAll(async () => {
    await initWorkspaceProvider();
    keys = await generateKeyPair("RS256");
  });
  beforeEach(async () => {
    await cleanupTestDatabase();
    clearAuthCacheForTests();
    clearLoginProviderCachesForTests();
    const key = { ...(await exportJWK(keys.publicKey)), kid: "test", alg: "RS256" };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(new Request(input, init).url).toBe("https://appleid.apple.com/auth/keys");
      return Response.json({ keys: [key] });
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    clearAuthCacheForTests();
    clearLoginProviderCachesForTests();
  });

  async function signIn(options: {
    email: string;
    verified?: boolean;
    audience?: string;
    name?: { firstName: string; lastName: string };
  }) {
    const token = await new SignJWT({ email: options.email, email_verified: options.verified ?? true })
      .setProtectedHeader({ alg: "RS256", kid: "test" })
      .setIssuer("https://appleid.apple.com")
      .setAudience(options.audience ?? BUNDLE_ID)
      .setSubject(`apple-${options.email}`)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(keys.privateKey);
    const request = new Request(`${ORIGIN}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({
        provider: "apple",
        idToken: { token, ...(options.name ? { user: { name: options.name } } : {}) },
      }),
    });
    const env = { ...getEnvFromProcess(), BETTER_AUTH_SECRET: "a".repeat(64), APPLE_APP_BUNDLE_ID: BUNDLE_ID } as Env;
    return (await createAuth(env, request.clone())).handler(request);
  }
  const people = () => getTestDb()`
    SELECT u.name, u.email, a."providerId" AS provider
    FROM "user" u LEFT JOIN account a ON a."userId" = u.id AND a."providerId" = 'apple'
    ORDER BY u.email`;

  it("creates an account, with the name Apple sends or else one from the address", async () => {
    const named = await signIn({ email: "ada@example.com", name: { firstName: "Ada", lastName: "Byron" } });
    expect(named.status, await named.clone().text()).toBe(200);
    expect(named.headers.getSetCookie().join()).toContain("session_token=");
    expect((await signIn({ email: "new.person@example.com" })).status).toBe(200);
    expect(await people()).toMatchObject([
      { name: "Ada Byron", provider: "apple" },
      { name: "new.person", provider: "apple" },
    ]);
  });

  it("keeps the name of an account that already exists when Apple sends none", async () => {
    await createTestUser({ name: "Grace Hopper", email: "grace@example.com" });
    await getTestDb()`UPDATE "user" SET "emailVerified" = true`;
    const response = await signIn({ email: "grace@example.com" });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await people()).toMatchObject([{ name: "Grace Hopper", provider: "apple" }]);
  });

  it("does not open an existing account by an address Apple has not verified", async () => {
    await createTestUser({ name: "Grace Hopper", email: "grace@example.com" });
    await getTestDb()`UPDATE "user" SET "emailVerified" = true`;
    const response = await signIn({ email: "grace@example.com", verified: false });
    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie().join()).not.toContain("session_token=");
    expect(await people()).toMatchObject([{ name: "Grace Hopper", provider: null }]);
  });

  it("refuses a token that was made for another app", async () => {
    expect((await signIn({ email: "eve@example.com", audience: "com.example.other" })).status).toBe(401);
    expect(await people()).toEqual([]);
  });
});
