import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearAuthCacheForTests, createAuth } from "../../../auth/index";
import { OAuthProvider } from "../../../auth/oauth/provider";
import { TOKEN_DERIVED_SESSION_USER_AGENT } from "../../../auth/oauth/scopes";
import { generateSecureToken, hashToken } from "../../../auth/oauth/utils";
import { findExistingPersonalOrg } from "../../../auth/personal-org-provisioning";
import { PersonalAccessTokenService } from "../../../auth/tokens";
import { getEnvFromProcess } from "../../../utils/env";
import { isOrganizationLive } from "../../../workspace/deletion-state";
import { Browser } from "../../setup/auth-browser";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import {
	addUserToOrganization,
	createTestAccessToken,
	createTestOAuthClient,
	createTestOrganization,
	createTestUser,
} from "../../setup/test-fixtures";

const email = "leaver@example.test";
const password = "synthetic-delete-password-99";

describe("POST /api/auth/delete-user", () => {
	let secret: string | undefined;
	beforeEach(async () => {
		await cleanupTestDatabase();
		secret = process.env.BETTER_AUTH_SECRET;
		process.env.BETTER_AUTH_SECRET = "synthetic-test-auth-secret-".repeat(3);
		clearAuthCacheForTests();
	});
	afterEach(() => {
		if (secret === undefined) delete process.env.BETTER_AUTH_SECRET;
		else process.env.BETTER_AUTH_SECRET = secret;
		clearAuthCacheForTests();
	});

	async function signedUp() {
		const auth = await createAuth(getEnvFromProcess());
		const browser = new Browser(auth);
		const signup = await browser.request("/sign-up/email", { email, password, name: "Leaver" });
		expect(signup.response.status).toBe(200);
		return { auth, browser, userId: signup.body.user.id as string };
	}
	async function requestedAt(userId: string) {
		const [row] = await getTestDb()`SELECT deletion_requested_at AS at, name, email FROM "user" WHERE id = ${userId}`;
		return row as { at: Date | null; name: string; email: string };
	}

	it("closes the account, its tokens and its personal workspace, and erases nothing", async () => {
		const { auth, browser, userId } = await signedUp();
		const sql = getTestDb();
		const other = new Browser(auth);
		expect((await other.request("/sign-in/email", { email, password })).response.status).toBe(200);
		const personal = (await findExistingPersonalOrg(userId, sql))!;
		const team = await createTestOrganization({ slug: "team-with-another-owner" });
		await addUserToOrganization(userId, team.id, "owner");
		await addUserToOrganization((await createTestUser()).id, team.id, "owner");

		const provider = new OAuthProvider(sql, "http://localhost");
		const client = await createTestOAuthClient({ grant_types: ["authorization_code", "refresh_token"] });
		const access = await createTestAccessToken(userId, team.id, client.client_id);
		const refresh = generateSecureToken(32);
		await sql`
			INSERT INTO oauth_tokens (id, token_type, token_hash, client_id, user_id, organization_id, scope, expires_at)
			VALUES ('synthetic-refresh', 'refresh', ${hashToken(refresh)}, ${client.client_id}, ${userId}, ${team.id}, 'mcp:read', NOW() + INTERVAL '1 day')
		`;
		const exchange = () => provider.refreshAccessToken({
			grant_type: "refresh_token", refresh_token: refresh, client_id: client.client_id, client_secret: client.client_secret,
		});
		const pat = await new PersonalAccessTokenService(sql).create(userId, team.id, "synthetic");
		expect(await provider.verifyAccessToken(access.token)).toMatchObject({ userId });
		expect(await provider.verifyAccessToken(pat.token)).toMatchObject({ userId });
		expect(await exchange()).toHaveProperty("access_token");

		expect((await browser.request("/delete-user", {})).body).toEqual({ success: true, message: "User deleted" });

		const row = await requestedAt(userId);
		expect(row).toMatchObject({ name: "Leaver", email });
		expect(row.at).not.toBeNull();
		expect((await browser.request("/get-session")).body).toBeNull();
		expect((await other.request("/get-session")).body).toBeNull();
		expect(await provider.verifyAccessToken(access.token)).toBeNull();
		expect(await provider.verifyAccessToken(pat.token)).toBeNull();
		expect(await exchange()).toMatchObject({ error: "invalid_grant" });
		expect(await isOrganizationLive(sql, personal.id)).toBe(false);
		expect(await isOrganizationLive(sql, team.id)).toBe(true);

		const again = await new Browser(auth).request("/sign-in/email", { email, password });
		expect(again.response.status).toBe(403);
		expect(again.body.code).toBe("ACCOUNT_DELETED");
		await (await auth.$context).internalAdapter.createVerificationValue({
			identifier: "magic-link:synthetic-proof", value: JSON.stringify({ type: "magic-link", email }),
			expiresAt: new Date(Date.now() + 60_000),
		});
		const link = await new Browser(auth).request("/magic-link/verify?token=synthetic-proof&callbackURL=%2F");
		expect(link.response.status).toBe(302);
		expect(link.response.headers.get("location")).toContain("/auth/login?error=ACCOUNT_DELETED");
		expect(await sql`SELECT 1 FROM session WHERE "userId" = ${userId}`).toHaveLength(0);
	});

	it("needs a recent sign-in by a person", async () => {
		const { auth, browser, userId } = await signedUp();
		const sql = getTestDb();
		expect((await new Browser(auth).request("/delete-user", {})).response.status).toBe(401);
		await sql`UPDATE session SET "createdAt" = NOW() - INTERVAL '16 minutes' WHERE "userId" = ${userId}`;
		expect((await browser.request("/delete-user", {})).body.code).toBe("SESSION_NOT_FRESH");
		await sql`UPDATE session SET "createdAt" = NOW(), "userAgent" = ${TOKEN_DERIVED_SESSION_USER_AGENT} WHERE "userId" = ${userId}`;
		expect((await browser.request("/delete-user", {})).body.code).toBe("HUMAN_SESSION_REQUIRED");
		expect((await requestedAt(userId)).at).toBeNull();
	});

	it("refuses the only owner of a team workspace and changes nothing", async () => {
		const { browser, userId } = await signedUp();
		const sql = getTestDb();
		const team = await createTestOrganization({ slug: "team-with-one-owner" });
		await addUserToOrganization(userId, team.id, "owner");
		const refused = await browser.request("/delete-user", {});
		expect(refused.response.status).toBe(409);
		expect(refused.body.code).toBe("ONLY_OWNER_OF_WORKSPACE");
		expect((await requestedAt(userId)).at).toBeNull();
		expect(await isOrganizationLive(sql, (await findExistingPersonalOrg(userId, sql))!.id)).toBe(true);
	});
});
