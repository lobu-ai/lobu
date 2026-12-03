/**
 * Refresh of a resource-scoped (RFC 8707) grant.
 *
 * Production incident (#3625): a `lobu login` bound to
 * `https://app.lobu.ai/mcp/<workspace>` stopped authenticating hours before
 * its advertised access expiry, and refresh returned `invalid_grant`. The
 * grant is recorded with `resource` on the refresh row, and
 * `refreshAccessToken` requires the request to carry the SAME resource. A
 * client that omits the indicator can never refresh that grant.
 *
 * Rotation uses deferred revocation: the refresh token sent stays valid until
 * one of its successors is used, which then retires its parent and siblings.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { OAuthClientsStore } from "../../../auth/oauth/clients";
import { OAuthProvider } from "../../../auth/oauth/provider";
import { hashToken } from "../../../auth/oauth/utils";
import { pgTextArray } from "../../../db/client";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import {
	addUserToOrganization,
	createTestOrganization,
	createTestUser,
} from "../../setup/test-fixtures";

const RESOURCE = "https://app.lobu.ai/mcp/resource-refresh-ws";

async function seedResourceScopedGrant(refreshToken: string) {
	const sql = getTestDb();
	const org = await createTestOrganization({ name: "Resource Refresh Org" });
	const user = await createTestUser({ name: "Resource Refresh User" });
	await addUserToOrganization(user.id, org.id, "owner");

	const store = new OAuthClientsStore(sql);
	const client = await store.registerClient({
		client_name: "Resource Refresh Client",
		redirect_uris: ["https://client.example/callback"],
		grant_types: ["authorization_code", "refresh_token"],
		token_endpoint_auth_method: "none",
	});

	await sql`
    INSERT INTO oauth_tokens (
      id, token_type, token_hash, client_id, user_id, organization_id,
      granted_organization_ids, authorization_grant_type, scope, resource, expires_at
    ) VALUES (
      'resource-refresh-row', 'refresh', ${hashToken(refreshToken)},
      ${client.client_id}, ${user.id}, ${org.id},
      ${pgTextArray([org.id])}::text[], 'authorization_code',
      'mcp:read profile:read', ${RESOURCE}, NOW() + INTERVAL '30 days'
    )
  `;

	return { sql, client, user, org };
}

describe("resource-scoped refresh grant", () => {
	beforeEach(async () => {
		await cleanupTestDatabase();
	});

	it("rotates and stays bound to the resource when the indicator is sent", async () => {
		const { sql, client } = await seedResourceScopedGrant("rt-with-resource");
		const provider = new OAuthProvider(sql);

		const result = await provider.refreshAccessToken({
			grant_type: "refresh_token",
			client_id: client.client_id,
			refresh_token: "rt-with-resource",
			resource: RESOURCE,
		});

		expect(result).not.toHaveProperty("error");
		const tokens = result as {
			access_token: string;
			refresh_token: string;
			resource?: string;
		};
		expect(tokens.resource).toBe(RESOURCE);

		// The minted access token must be usable and still carry the audience,
		// otherwise the MCP audience check 401s the freshly refreshed token.
		const authInfo = await provider.verifyAccessToken(tokens.access_token);
		expect(authInfo?.resource).toBe(RESOURCE);

		// And the rotated refresh token must itself be refreshable — a second
		// rotation is what a long-lived CLI login actually does.
		const second = await provider.refreshAccessToken({
			grant_type: "refresh_token",
			client_id: client.client_id,
			refresh_token: tokens.refresh_token,
			resource: RESOURCE,
		});
		expect(second).not.toHaveProperty("error");
	});

	/**
	 * #3625 copied the same grant to a second machine. Each copy can refresh
	 * the shared token, and neither copy's refresh may invalidate the access
	 * token the other already holds before its own expiry.
	 */
	it("keeps an already-issued access token valid after another copy rotates the grant", async () => {
		const { sql, client } = await seedResourceScopedGrant("rt-shared-copy");
		const provider = new OAuthProvider(sql);

		const first = (await provider.refreshAccessToken({
			grant_type: "refresh_token",
			client_id: client.client_id,
			refresh_token: "rt-shared-copy",
			resource: RESOURCE,
		})) as { access_token: string; refresh_token: string };
		expect(first).not.toHaveProperty("error");

		// Copy B still holds the pre-rotation refresh token.
		const second = await provider.refreshAccessToken({
			grant_type: "refresh_token",
			client_id: client.client_id,
			refresh_token: "rt-shared-copy",
			resource: RESOURCE,
		});
		expect(second).not.toHaveProperty("error");

		// Copy A's access token must remain usable for its full lifetime.
		const authInfo = await provider.verifyAccessToken(first.access_token);
		expect(authInfo).not.toBeNull();
		expect(authInfo?.resource).toBe(RESOURCE);
	});

	it("rejects a refresh that omits the resource indicator", async () => {
		const { sql, client } = await seedResourceScopedGrant("rt-no-resource");
		const provider = new OAuthProvider(sql);

		// This is exactly what the CLI/core refresh client sent in #3625.
		const result = await provider.refreshAccessToken({
			grant_type: "refresh_token",
			client_id: client.client_id,
			refresh_token: "rt-no-resource",
		});

		expect(result).toMatchObject({ error: "invalid_grant" });

		// Fail-closed must be non-destructive: the refresh row is still live, so
		// a client that later sends the indicator can recover.
		const rows = await sql`
      SELECT revoked_at FROM oauth_tokens WHERE id = 'resource-refresh-row'
    `;
		expect(rows[0]?.revoked_at).toBeNull();
	});
});

type TokenPair = { access_token: string; refresh_token: string };

describe("deferred refresh-token revocation", () => {
	beforeEach(async () => {
		await cleanupTestDatabase();
	});

	async function setup(refreshToken: string) {
		const seeded = await seedResourceScopedGrant(refreshToken);
		const provider = new OAuthProvider(seeded.sql);
		const refresh = (token: string, extra: { scope?: string; resource?: string } = {}) =>
			provider.refreshAccessToken({
				grant_type: "refresh_token",
				client_id: seeded.client.client_id,
				refresh_token: token,
				resource: RESOURCE,
				...extra,
			});
		const issue = async (token: string): Promise<TokenPair> => {
			const result = await refresh(token);
			expect(result).not.toHaveProperty("error");
			return result as TokenPair;
		};
		const row = async (token: string) => {
			const rows = await seeded.sql`
        SELECT revoked_at, expires_at FROM oauth_tokens
        WHERE token_hash = ${hashToken(token)}
      `;
			return rows[0] as { revoked_at: Date | null; expires_at: Date };
		};
		return { ...seeded, provider, refresh, issue, row };
	}

	const INVALID_REFRESH = {
		error: "invalid_grant",
		error_description: "Invalid or expired refresh token",
	};

	it("lets a client whose refresh response was lost retry with the same token", async () => {
		const { refresh, issue, row } = await setup("rt-lost-response");
		const before = await row("rt-lost-response");

		// The response carrying this successor never reached storage.
		const lost = await issue("rt-lost-response");
		const retried = await issue("rt-lost-response");

		// The retry keeps the presented token's own expiry, and the successor
		// starts its own 30-day lifetime.
		const after = await row("rt-lost-response");
		expect(after.revoked_at).toBeNull();
		expect(after.expires_at.getTime()).toBe(before.expires_at.getTime());
		const successor = await row(retried.refresh_token);
		const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
		expect(Math.abs(successor.expires_at.getTime() - (Date.now() + thirtyDaysMs))).toBeLessThan(60_000);

		// Using the stored successor retires its parent and the lost sibling.
		const next = await issue(retried.refresh_token);
		expect(await refresh("rt-lost-response")).toMatchObject(INVALID_REFRESH);
		expect(await refresh(lost.refresh_token)).toMatchObject(INVALID_REFRESH);
		await issue(next.refresh_token);
	});

	it("lets two concurrent refreshes of one token both succeed", async () => {
		const { provider, refresh, issue } = await setup("rt-parallel");

		const [a, b] = await Promise.all([refresh("rt-parallel"), refresh("rt-parallel")]);
		expect(a).not.toHaveProperty("error");
		expect(b).not.toHaveProperty("error");
		const pairA = a as TokenPair;
		const pairB = b as TokenPair;
		expect(pairA.refresh_token).not.toBe(pairB.refresh_token);

		// B wins by being used first: the shared parent and A's branch retire,
		// including A's access token. B's own access token keeps working.
		const nextB = await issue(pairB.refresh_token);
		expect(await refresh("rt-parallel")).toMatchObject(INVALID_REFRESH);
		expect(await refresh(pairA.refresh_token)).toMatchObject(INVALID_REFRESH);
		expect(await provider.verifyAccessToken(pairA.access_token)).toBeNull();
		expect(await provider.verifyAccessToken(pairB.access_token)).not.toBeNull();
		await issue(nextB.refresh_token);
	});

	it("retires every crash-loop sibling and its access token once one child is used", async () => {
		const { sql, client, provider, refresh, issue } = await setup("rt-crash-loop");

		// A client that never persists the response presents the same parent
		// repeatedly; each presentation mints one more child.
		const children: TokenPair[] = [];
		for (let i = 0; i < 4; i++) children.push(await issue("rt-crash-loop"));
		const [parentRow] = await sql`
      SELECT id FROM oauth_tokens WHERE token_hash = ${hashToken("rt-crash-loop")}
    `;
		const childRows = await sql`
      SELECT id FROM oauth_tokens
      WHERE client_id = ${client.client_id}
        AND token_type = 'refresh'
        AND parent_token_id = ${parentRow.id as string}
        AND revoked_at IS NULL
    `;
		expect(childRows).toHaveLength(4);

		const [kept, ...stale] = children;
		await issue(kept.refresh_token);

		expect(await refresh("rt-crash-loop")).toMatchObject(INVALID_REFRESH);
		for (const sibling of stale) {
			expect(await refresh(sibling.refresh_token)).toMatchObject(INVALID_REFRESH);
			expect(await provider.verifyAccessToken(sibling.access_token)).toBeNull();
		}
		expect(await provider.verifyAccessToken(kept.access_token)).not.toBeNull();
	});

	it("settles concurrent use of two sibling tokens on exactly one branch", async () => {
		const { refresh, issue } = await setup("rt-sibling-race");
		const a = await issue("rt-sibling-race");
		const b = await issue("rt-sibling-race");

		const results = await Promise.all([refresh(a.refresh_token), refresh(b.refresh_token)]);
		const winners = results.filter((result) => !("error" in result)) as TokenPair[];
		const losers = results.filter((result) => "error" in result);
		expect(winners).toHaveLength(1);
		expect(losers).toEqual([expect.objectContaining(INVALID_REFRESH)]);

		expect(await refresh("rt-sibling-race")).toMatchObject(INVALID_REFRESH);
		await issue(winners[0].refresh_token);
	});

	it("still revokes a token explicitly, and connected-app revoke ends the chain", async () => {
		const { sql, client, user, org, provider, refresh, issue } = await setup("rt-revoke");
		const first = await issue("rt-revoke");

		// An explicitly revoked successor is dead even though its parent lives.
		expect(await provider.revokeToken(first.refresh_token, client.client_id)).toBe(true);
		expect(await refresh(first.refresh_token)).toMatchObject(INVALID_REFRESH);

		// Revoking the still-valid parent kills it too.
		const second = await issue("rt-revoke");
		expect(await provider.revokeToken("rt-revoke", client.client_id)).toBe(true);
		expect(await refresh("rt-revoke")).toMatchObject(INVALID_REFRESH);

		// Connected-app revoke ends every live token for the client.
		const third = await issue(second.refresh_token);
		await new OAuthClientsStore(sql).revokeClientForOrganization(client.client_id, org.id, user.id);
		expect(await refresh(second.refresh_token)).toMatchObject(INVALID_REFRESH);
		expect(await refresh(third.refresh_token)).toMatchObject(INVALID_REFRESH);
		expect(await provider.verifyAccessToken(third.access_token)).toBeNull();
	});

	it("leaves the chain untouched when a successor's scope or resource is rejected", async () => {
		const { refresh, issue } = await setup("rt-checks");
		const child = await issue("rt-checks");

		expect(await refresh(child.refresh_token, { scope: "mcp:read mcp:admin" })).toMatchObject({
			error: "invalid_scope",
		});
		expect(
			await refresh(child.refresh_token, { resource: "https://app.lobu.ai/mcp/other-ws" })
		).toMatchObject({ error: "invalid_grant" });

		// Neither rejected request retired the parent.
		const sibling = await issue("rt-checks");

		// Explicit narrowing still applies, against the live grant.
		const narrowed = await refresh(child.refresh_token, { scope: "mcp:read" });
		expect(narrowed).toMatchObject({ scope: "mcp:read" });
		expect(await refresh("rt-checks")).toMatchObject(INVALID_REFRESH);
		expect(await refresh(sibling.refresh_token)).toMatchObject(INVALID_REFRESH);
	});
});
