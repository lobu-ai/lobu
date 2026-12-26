/**
 * Channel business-context (`about` edges) contract.
 */

import { beforeEach, describe, expect, it } from "vitest";
import {
	slackAclSource,
	slackChannelKey,
	slackChannelsToResources,
} from "@lobu/connectors/slack-identity";
import {
	listChannelEntitiesAboutBusinessEntity,
	setManualChannelAboutEdges,
} from "../../../authz/channel-about";
import { buildAccessGraph } from "../../../authz/access-graph";
import { EDGE_SOURCE_MANUAL } from "../../../utils/relationship-validation";
import { clearEntityLinkRulesCache } from "../../../utils/entity-link-upsert";
import { RELATIONSHIP_CLAIMS_METADATA_KEY } from "../../../utils/relationship-claims";
import { handleSetChannelAbout } from "../../../tools/admin/manage_connections/handlers/channel-about";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import {
	addUserToOrganization,
	createTestConnection,
	createTestEntity,
	createTestOrganization,
	createTestUser,
	ownerToolContext,
} from "../../setup/test-fixtures";

const TEAM = "T01ABC";
const CHANNEL = "C01ENG";

async function ensureType(
	orgId: string,
	slug: string,
	name: string,
): Promise<void> {
	const sql = getTestDb();
	await sql`
    INSERT INTO entity_types (organization_id, slug, name, created_at, updated_at)
    VALUES (${orgId}, ${slug}, ${name}, current_timestamp, current_timestamp)
    ON CONFLICT (organization_id, slug) WHERE organization_id IS NOT NULL AND deleted_at IS NULL
    DO NOTHING
  `;
}

async function aboutEdges(orgId: string) {
	const sql = getTestDb();
	return sql<
		{
			from_entity_id: number;
			to_entity_id: number;
			source: string | null;
			metadata: Record<string, unknown> | null;
		}[]
	>`
    SELECT r.from_entity_id, r.to_entity_id, r.source, r.metadata
    FROM entity_relationships r
    JOIN entity_relationship_types rt ON rt.id = r.relationship_type_id
    WHERE r.organization_id = ${orgId}
      AND rt.slug = 'about'
      AND r.deleted_at IS NULL
    ORDER BY r.from_entity_id, r.to_entity_id
  `;
}

describe("channel about edges", () => {
	beforeEach(async () => {
		await cleanupTestDatabase();
		clearEntityLinkRulesCache();
	});

	it("manual about edge survives slack channel graph membership re-sync", async () => {
		const org = await createTestOrganization({ name: "About Org" });
		const user = await createTestUser();
		await addUserToOrganization(user.id, org.id, "owner");
		await ensureType(org.id, "person", "Person");
		await ensureType(org.id, "company", "Company");

		const company = await createTestEntity({
			name: "Acme",
			entity_type: "company",
			organization_id: org.id,
			created_by: user.id,
		});

		const connection = await createTestConnection({
			organization_id: org.id,
			connector_key: "slack",
			created_by: user.id,
			createDefaultFeed: false,
		});
		await setManualChannelAboutEdges({
			organizationId: org.id,
			connectionId: connection.id,
			connectorKey: "slack",
			channelId: CHANNEL,
			teamId: TEAM,
			aboutEntityIds: [company.id],
			userId: user.id,
		});

		const before = await aboutEdges(org.id);
		expect(before).toHaveLength(1);
		expect(Number(before[0].to_entity_id)).toBe(company.id);
		expect(before[0].source).toBe(EDGE_SOURCE_MANUAL);

		await buildAccessGraph({
			organizationId: org.id,
			connectionId: String(connection.id),
			connectorKey: slackAclSource.key,
			resourceNamespace: slackAclSource.resourceNamespace,
			memberIdentities: slackAclSource.memberIdentities,
			resources: slackChannelsToResources(TEAM, [
				{
					channelId: CHANNEL,
					name: "eng",
					memberSlackUserIds: [],
				},
			]),
		});

		const after = await aboutEdges(org.id);
		expect(after).toHaveLength(1);
		expect(Number(after[0].to_entity_id)).toBe(company.id);
	});

	it("set_channel_about rejects a deleted entity unless the channel already links it", async () => {
		const org = await createTestOrganization({ name: "Deleted About Org" });
		const user = await createTestUser();
		await addUserToOrganization(user.id, org.id, "owner");
		const company = async (name: string) =>
			Number((await createTestEntity({ name, entity_type: "company", organization_id: org.id, created_by: user.id })).id);
		const [linked, unlinked, live] = [await company("Linked"), await company("Unlinked"), await company("Live")];
		const connection = await createTestConnection({
			organization_id: org.id,
			connector_key: "slack",
			created_by: user.id,
			createDefaultFeed: false,
		});
		const sql = getTestDb();
		await sql`UPDATE connections SET credential_mode = 'byo', external_tenant_id = ${TEAM} WHERE id = ${connection.id}`;
		const set = (about_entity_ids: number[]) =>
			handleSetChannelAbout(
				{ action: "set_channel_about", connection_id: Number(connection.id), channel_id: `slack:${CHANNEL}`, about_entity_ids },
				ownerToolContext(org.id, user.id),
			);
		expect(await set([linked])).toMatchObject({ success: true });
		await sql`UPDATE entities SET deleted_at = NOW() WHERE id IN (${linked}, ${unlinked})`;

		expect(await set([linked, unlinked])).toMatchObject({ error: expect.stringContaining(`do not exist): ${unlinked}`) });
		expect(await set([linked, live])).toMatchObject({ success: true });
		expect((await aboutEdges(org.id)).map((edge) => Number(edge.to_entity_id))).toEqual([linked, live]);
	});

	it("reverse lookup lists channel entities about a business entity", async () => {
		const org = await createTestOrganization({ name: "Reverse Org" });
		const user = await createTestUser();
		await addUserToOrganization(user.id, org.id, "owner");
		await ensureType(org.id, "company", "Company");

		const company = await createTestEntity({
			name: "Beta Co",
			entity_type: "company",
			organization_id: org.id,
			created_by: user.id,
		});
		const connection = await createTestConnection({
			organization_id: org.id,
			connector_key: "slack",
			created_by: user.id,
			createDefaultFeed: false,
		});

		await setManualChannelAboutEdges({
			organizationId: org.id,
			connectionId: connection.id,
			connectorKey: "slack",
			channelId: CHANNEL,
			teamId: TEAM,
			aboutEntityIds: [company.id],
		});

		const channels = await listChannelEntitiesAboutBusinessEntity({
			organizationId: org.id,
			businessEntityId: company.id,
		});
		expect(channels).toHaveLength(1);
		expect(channels[0].connectionId).toBe(String(connection.id));
		expect(channels[0].channelKey).toBe(slackChannelKey(TEAM, CHANNEL));
	});

	it("retracts only one connection's claim from a shared about edge", async () => {
		const org = await createTestOrganization({ name: "Shared About Org" });
		const user = await createTestUser();
		await addUserToOrganization(user.id, org.id, "owner");
		await ensureType(org.id, "company", "Company");
		const company = await createTestEntity({
			name: "Shared Co",
			entity_type: "company",
			organization_id: org.id,
			created_by: user.id,
		});
		const connections = await Promise.all(
			["slack-a", "slack-b"].map((connectorKey) =>
				createTestConnection({
					organization_id: org.id,
					connector_key: connectorKey,
					created_by: user.id,
					createDefaultFeed: false,
				}),
			),
		);

		for (const connection of connections) {
			await setManualChannelAboutEdges({
				organizationId: org.id,
				connectionId: connection.id,
				connectorKey: "slack",
				channelId: CHANNEL,
				teamId: TEAM,
				aboutEntityIds: [company.id],
				userId: user.id,
			});
		}
		await setManualChannelAboutEdges({
			organizationId: org.id,
			connectionId: connections[1].id,
			connectorKey: "slack",
			channelId: CHANNEL,
			teamId: TEAM,
			aboutEntityIds: [],
			userId: user.id,
		});

		const edges = await aboutEdges(org.id);
		expect(edges).toHaveLength(1);
		expect(edges[0].metadata?.[RELATIONSHIP_CLAIMS_METADATA_KEY]).toEqual({
			[`connection:${connections[0].id}:config:channel-about:${slackChannelKey(TEAM, CHANNEL)}`]: {
				connection_id: String(connections[0].id),
				channel_key: slackChannelKey(TEAM, CHANNEL),
			},
		});
		const channels = await listChannelEntitiesAboutBusinessEntity({
			organizationId: org.id,
			businessEntityId: company.id,
		});
		expect(channels).toHaveLength(1);
		expect(channels[0].connectionId).toBe(String(connections[0].id));
		expect(channels[0].channelKey).toBe(slackChannelKey(TEAM, CHANNEL));
	});
});
