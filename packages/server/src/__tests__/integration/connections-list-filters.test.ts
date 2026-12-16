import { beforeAll, describe, expect, it } from "vitest";
import { pgBigintArray } from "../../db/client";
import { ClientSdkActionError } from "../../sandbox/namespaces/action-call";
import { cleanupTestDatabase, getTestDb } from "../setup/test-db";
import { createTestConnection } from "../setup/test-fixtures";
import { TestWorkspace } from "../setup/test-mcp-client";

type Facets = {
	data: boolean;
	chat: boolean;
	actions: boolean;
	audience: boolean;
};

type ConnectionListResult = {
	connections?: Array<{
		id: number;
		display_name?: string | null;
		facets?: Facets;
		effective_credential_mode?: string | null;
	}>;
	total?: number;
};

type ConnectorGroupsResult = {
	groups?: Array<{
		connector_key: string;
		connector_name: string | null;
		connection_count: number;
		facets?: Facets;
		connections: Array<{
			id: number;
			display_name: string | null;
			feed_count: number;
		}>;
	}>;
};

type FeedListResult = {
	feeds?: Array<{ id: number; connection_id: number }>;
	total?: number;
};

function ids(rows: Array<{ id: number }> | undefined): number[] {
	return (rows ?? []).map((row) => Number(row.id)).sort((a, b) => a - b);
}

describe("manage_connections and manage_feeds list filters", () => {
	let workspace: TestWorkspace;
	let orgConnectionId: number;
	let memberPrivateConnectionId: number;
	let adminPrivateConnectionId: number;
	let slackChatConnectionId: number;
	let publicPendingConnectionId: number;
	let orgFeedId: number;
	let memberPrivateFeedId: number;
	let adminPrivateFeedId: number;
	let crossWorkspaceFeedId: number;
	let missingFeedId: number;

	beforeAll(async () => {
		await cleanupTestDatabase();
		workspace = await TestWorkspace.create({
			name: "Connection Filters Org",
			visibility: "public",
		});

		orgConnectionId = Number(
			(
				await createTestConnection({
					organization_id: workspace.org.id,
					connector_key: "github",
					display_name: "Org GitHub",
					created_by: workspace.users.owner.id,
					visibility: "org",
				})
			).id,
		);
		memberPrivateConnectionId = Number(
			(
				await createTestConnection({
					organization_id: workspace.org.id,
					connector_key: "github",
					display_name: "Member GitHub",
					created_by: workspace.users.member.id,
					visibility: "private",
				})
			).id,
		);
		adminPrivateConnectionId = Number(
			(
				await createTestConnection({
					organization_id: workspace.org.id,
					connector_key: "github",
					display_name: "Admin GitHub",
					created_by: workspace.users.admin.id,
					visibility: "private",
				})
			).id,
		);
		publicPendingConnectionId = Number(
			(
				await createTestConnection({
					organization_id: workspace.org.id,
					connector_key: "public-projection",
					display_name: "Public pending connection",
					created_by: workspace.users.owner.id,
					visibility: "org",
					status: "pending_auth",
					config: { region: "eu-west-2" },
					// The fixture stamps the connection status onto its default
					// feed, and `feeds_status_check` only admits
					// active/paused/error — a pending_auth connection has no feed
					// yet anyway (manage_feeds creates one on auth completion).
					createDefaultFeed: false,
				})
			).id,
		);

		const sql = getTestDb();
		await sql`
			INSERT INTO connect_tokens (
				token, connection_id, organization_id, connector_key, auth_type,
				status, created_by, expires_at
			)
			VALUES (
				'ct_public_projection', ${publicPendingConnectionId},
				${workspace.org.id}, 'public-projection', 'oauth', 'pending',
				${workspace.users.owner.id}, NOW() + interval '1 hour'
			)
		`;

		// A managed Slack chat connection: an ACL source (audience) + a live bot
		// adapter (chat). The chat facet is declared by the CONNECTOR, via the
		// `x-lobu-chat-platform` marker in its options_schema — not implied by
		// having a credential. Seed a matching slack connector_definition so the
		// facet derivation sees the marker. createDefaultFeed gives it data.
		await sql`
			INSERT INTO connector_definitions
				(organization_id, key, name, version, auth_schema, feeds_schema,
				 actions_schema, options_schema, status)
			VALUES (${workspace.org.id}, 'slack', 'Slack', '1.0.0',
				'{"methods":[{"type":"app_installation"}]}'::jsonb, '{}'::jsonb, NULL,
				'{"x-lobu-chat-platform":"slack"}'::jsonb, 'active')
			ON CONFLICT DO NOTHING
		`;
		slackChatConnectionId = Number(
			(
				await createTestConnection({
					organization_id: workspace.org.id,
					connector_key: "slack",
					display_name: `Org Slack ${workspace.org.id}`,
					created_by: workspace.users.owner.id,
					visibility: "org",
				})
			).id,
		);
		await sql`
			UPDATE connections SET credential_mode = 'managed'
			WHERE id = ${slackChatConnectionId}
		`;

		const feedRows = (await sql`
			SELECT id, connection_id
			FROM feeds
			WHERE connection_id = ANY(${pgBigintArray([
				orgConnectionId,
				memberPrivateConnectionId,
				adminPrivateConnectionId,
			])}::bigint[])
			ORDER BY id
		`) as unknown as Array<{ id: number; connection_id: number }>;
		orgFeedId = Number(
			feedRows.find((feed) => Number(feed.connection_id) === orgConnectionId)
				?.id,
		);
		memberPrivateFeedId = Number(
			feedRows.find(
				(feed) => Number(feed.connection_id) === memberPrivateConnectionId,
			)?.id,
		);
		adminPrivateFeedId = Number(
			feedRows.find(
				(feed) => Number(feed.connection_id) === adminPrivateConnectionId,
			)?.id,
		);

		// A feed stored in this workspace can point at a connection owned by
		// another workspace (chat channel materialization does this). It must
		// stay invisible to callers here through the feeds read paths.
		const otherWorkspace = await TestWorkspace.create({
			name: "Connection Filters Other Org",
		});
		const otherWorkspaceConnectionId = Number(
			(
				await createTestConnection({
					organization_id: otherWorkspace.org.id,
					connector_key: "github",
					display_name: "Other Org GitHub",
					created_by: otherWorkspace.users.owner.id,
					visibility: "org",
					createDefaultFeed: false,
				})
			).id,
		);
		const [crossWorkspaceFeed] = (await sql`
			INSERT INTO feeds (
				organization_id, connection_id, feed_key, display_name, status,
				entity_ids, created_at, updated_at
			) VALUES (
				${workspace.org.id}, ${otherWorkspaceConnectionId}, 'cross_workspace',
				'Cross Workspace Feed', 'active', ARRAY[]::bigint[], NOW(), NOW()
			)
			RETURNING id
		`) as unknown as Array<{ id: number }>;
		crossWorkspaceFeedId = Number(crossWorkspaceFeed.id);
		missingFeedId = crossWorkspaceFeedId + 1_000_000;
	});

	it("filters connections by explicit connection_ids", async () => {
		const result = (await workspace.owner.connections.list({
			connection_ids: [memberPrivateConnectionId, orgConnectionId],
		})) as ConnectionListResult;

		expect(ids(result.connections)).toEqual(
			[orgConnectionId, memberPrivateConnectionId].sort((a, b) => a - b),
		);
	});

	it("reports the full filtered total on every page and after overshoot", async () => {
		const connectionIds = [
			orgConnectionId,
			memberPrivateConnectionId,
			adminPrivateConnectionId,
		];
		const first = (await workspace.owner.connections.list({
			connection_ids: connectionIds,
			limit: 1,
			offset: 0,
		})) as ConnectionListResult;
		const second = (await workspace.owner.connections.list({
			connection_ids: connectionIds,
			limit: 1,
			offset: 1,
		})) as ConnectionListResult;
		const overshoot = (await workspace.owner.connections.list({
			connection_ids: connectionIds,
			limit: 1,
			offset: 3,
		})) as ConnectionListResult;

		expect(first.connections).toHaveLength(1);
		expect(second.connections).toHaveLength(1);
		expect(overshoot.connections).toHaveLength(0);
		expect(first.connections[0]).not.toHaveProperty("filtered_total");
		expect(first.total).toBe(3);
		expect(second.total).toBe(3);
		expect(overshoot.total).toBe(3);
	});

	it("filters feeds by explicit feed_ids", async () => {
		const result = (await workspace.owner.feeds.list({
			feed_ids: [memberPrivateFeedId],
		})) as FeedListResult;

		expect(ids(result.feeds)).toEqual([memberPrivateFeedId]);
	});

	it("hides feeds whose connection belongs to another workspace", async () => {
		const memberList = (await workspace.member.feeds.list({
			feed_ids: [crossWorkspaceFeedId],
		})) as FeedListResult;
		expect(ids(memberList.feeds)).toEqual([]);
		expect(memberList.total).toBe(0);

		const ownerList = (await workspace.owner.feeds.list({
			feed_ids: [crossWorkspaceFeedId],
		})) as FeedListResult;
		expect(ids(ownerList.feeds)).toEqual([]);
		expect(ownerList.total).toBe(0);

		const memberRead = await workspace.member.feeds.manage({
			action: "read_feed",
			feed_id: crossWorkspaceFeedId,
		});
		const missingRead = await workspace.member.feeds.manage({
			action: "read_feed",
			feed_id: missingFeedId,
		});
		expect(memberRead).toEqual(missingRead);
		expect(memberRead).toMatchObject({
			error: "Feed not found",
			error_code: "NOT_FOUND",
		});

		const ownerRead = await workspace.owner.feeds.manage({
			action: "read_feed",
			feed_id: crossWorkspaceFeedId,
		});
		expect(ownerRead).toEqual(missingRead);
	});

	it("keeps feeds readable when their connection belongs to the caller workspace", async () => {
		const listed = (await workspace.member.feeds.list({
			feed_ids: [orgFeedId, memberPrivateFeedId],
		})) as FeedListResult;
		expect(ids(listed.feeds)).toEqual([orgFeedId, memberPrivateFeedId]);
		expect(listed.total).toBe(2);

		const read = (await workspace.member.feeds.manage({
			action: "read_feed",
			feed_id: orgFeedId,
		})) as { action?: string; feed?: { id?: number } };
		expect(read.action).toBe("read_feed");
		expect(Number(read.feed?.id)).toBe(orgFeedId);
	});

	it("hides feeds on connections hidden by connection visibility", async () => {
		const memberList = (await workspace.member.feeds.list({
			feed_ids: [adminPrivateFeedId],
		})) as FeedListResult;
		expect(ids(memberList.feeds)).toEqual([]);
		expect(memberList.total).toBe(0);

		const memberRead = await workspace.member.feeds.manage({
			action: "read_feed",
			feed_id: adminPrivateFeedId,
		});
		const missingRead = await workspace.member.feeds.manage({
			action: "read_feed",
			feed_id: missingFeedId,
		});
		expect(memberRead).toEqual(missingRead);
		expect(memberRead).toMatchObject({
			error: "Feed not found",
			error_code: "NOT_FOUND",
		});

		const adminList = (await workspace.admin.feeds.list({
			feed_ids: [adminPrivateFeedId],
		})) as FeedListResult;
		expect(ids(adminList.feeds)).toEqual([adminPrivateFeedId]);
		const adminRead = (await workspace.admin.feeds.manage({
			action: "read_feed",
			feed_id: adminPrivateFeedId,
		})) as { action?: string; feed?: { id?: number } };
		expect(adminRead.action).toBe("read_feed");
		expect(Number(adminRead.feed?.id)).toBe(adminPrivateFeedId);
	});

	it("applies connection visibility to connector groups", async () => {
		const ownerGroups = (await workspace.owner.connections.manage({
			action: "list_connector_groups",
		})) as ConnectorGroupsResult;
		const ownerGithub = ownerGroups.groups?.find(
			(group) => group.connector_key === "github",
		);
		expect(ownerGithub?.connection_count).toBe(3);
		expect(ids(ownerGithub?.connections)).toEqual(
			[
				orgConnectionId,
				memberPrivateConnectionId,
				adminPrivateConnectionId,
			].sort((a, b) => a - b),
		);
		expect(
			ownerGithub?.connections.find((c) => c.id === orgConnectionId)
				?.feed_count,
		).toBe(1);

		const memberGroups = (await workspace.member.connections.manage({
			action: "list_connector_groups",
		})) as ConnectorGroupsResult;
		const memberGithub = memberGroups.groups?.find(
			(group) => group.connector_key === "github",
		);
		expect(memberGithub?.connection_count).toBe(2);
		expect(ids(memberGithub?.connections)).toEqual(
			[orgConnectionId, memberPrivateConnectionId].sort((a, b) => a - b),
		);

		const anonymousGroups = (await workspace.asAnonymous().connections.manage({
			action: "list_connector_groups",
		})) as ConnectorGroupsResult;
		const anonymousGithub = anonymousGroups.groups?.find(
			(group) => group.connector_key === "github",
		);
		expect(anonymousGithub?.connection_count).toBe(1);
		expect(ids(anonymousGithub?.connections)).toEqual([orgConnectionId]);
	});

	it("derives facets + credential mode on list (end-to-end SQL → helper)", async () => {
		const result = (await workspace.owner.connections.list({
			connection_ids: [orgConnectionId, slackChatConnectionId],
		})) as ConnectionListResult;

		const github = result.connections?.find((c) => c.id === orgConnectionId);
		// GitHub: ACL source (audience) + a live feed (data); not chat, and the
		// test catalog seeds no github operations (actions off).
		expect(github?.facets).toMatchObject({
			data: true,
			chat: false,
			audience: true,
		});

		const slack = result.connections?.find(
			(c) => c.id === slackChatConnectionId,
		);
		// Slack chat connection: credential_mode set (chat) + ACL source (audience).
		expect(slack?.facets).toMatchObject({ chat: true, audience: true });
		expect(slack?.effective_credential_mode).toBe("managed");
	});

	it("derives connector-group facets (union across the group)", async () => {
		const groups = (await workspace.owner.connections.manage({
			action: "list_connector_groups",
		})) as ConnectorGroupsResult;

		const githubGroup = groups.groups?.find(
			(g) => g.connector_key === "github",
		);
		expect(githubGroup?.facets).toMatchObject({ audience: true, chat: false });

		const slackGroup = groups.groups?.find((g) => g.connector_key === "slack");
		expect(slackGroup?.facets).toMatchObject({ chat: true, audience: true });
	});

	it("applies connection visibility to list and get", async () => {
		const connectionIds = [
			orgConnectionId,
			memberPrivateConnectionId,
			adminPrivateConnectionId,
		];
		const memberList = (await workspace.member.connections.list({
			connection_ids: connectionIds,
		})) as ConnectionListResult;
		expect(ids(memberList.connections)).toEqual(
			[orgConnectionId, memberPrivateConnectionId].sort((a, b) => a - b),
		);
		expect(memberList.total).toBe(2);

		const anonymousList = (await workspace
			.asAnonymous()
			.connections.list({ connection_ids: connectionIds })) as ConnectionListResult;
		expect(ids(anonymousList.connections)).toEqual([orgConnectionId]);
		expect(anonymousList.total).toBe(1);

		await expect(
			workspace.member.connections.get(adminPrivateConnectionId),
		).rejects.toBeInstanceOf(ClientSdkActionError);
		await expect(
			workspace.asAnonymous().connections.get(memberPrivateConnectionId),
		).rejects.toBeInstanceOf(ClientSdkActionError);
		await expect(
			workspace.member.connections.get(memberPrivateConnectionId),
		).resolves.toMatchObject({ action: "get" });
	});

	it("projects connection rows for public readers without narrowing trusted callers", async () => {
		const anonymousList = (await workspace.asAnonymous().connections.list({
			connection_ids: [publicPendingConnectionId],
		})) as { connections?: Array<Record<string, unknown>> };
		const anonymousGet = (await workspace
			.asAnonymous()
			.connections.get(publicPendingConnectionId)) as {
			connection?: Record<string, unknown>;
		};
		const outsiderGet = (await workspace
			.withAuth({
				userId: "signed-in-outsider",
				memberRole: null,
				tokenType: "oauth",
			})
			.connections.get(publicPendingConnectionId)) as {
			connection?: Record<string, unknown>;
		};

		for (const row of [
			anonymousList.connections?.[0],
			anonymousGet.connection,
			outsiderGet.connection,
		]) {
			expect(row).toMatchObject({
				id: publicPendingConnectionId,
				connector_key: "public-projection",
				status: "pending_auth",
			});
			for (const field of [
				"connect_token",
				"config",
				"created_by",
				"created_by_username",
				"organization_id",
				"auth_profile_id",
				"device_worker_id",
				"error_message",
			]) {
				expect(row).not.toHaveProperty(field);
			}
		}

		const ownerGet = (await workspace.owner.connections.get(
			publicPendingConnectionId,
		)) as { connection?: Record<string, unknown> };
		expect(ownerGet.connection).toMatchObject({
			connect_token: "ct_public_projection",
			config: { region: "eu-west-2" },
			created_by: workspace.users.owner.id,
		});
	});
});
