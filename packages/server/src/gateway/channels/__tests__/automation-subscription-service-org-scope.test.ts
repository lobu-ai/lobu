import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { listTestAutomationSubscriptions } from "../../../__tests__/setup/automation-subscriptions.js";
import {
	addUserToOrganization,
	createTestUser,
} from "../../../__tests__/setup/test-fixtures.js";
import { getDb } from "../../../db/client.js";
import { softDeleteChatConnectionProjection } from "../../../lobu/stores/connections-projection.js";
import {
	ensureDbForGatewayTests,
	resetTestDatabase,
	seedAgentRow,
} from "../../__tests__/helpers/db-setup.js";
import {
	AutomationSubscriptionService,
	resolveChatChannelLabel,
	setChatChannelLabelResolver,
} from "../automation-subscription-service.js";

describe("AutomationSubscriptionService connection-scoped routing", () => {
	const ORG_A = "org-a";
	const ORG_B = "org-b";
	const CHANNEL = "slack:C123";
	let connectionA: number;
	let connectionA2: number;
	let previewConnection: number;

	beforeAll(async () => {
		await ensureDbForGatewayTests();
	});

	beforeEach(async () => {
		await resetTestDatabase();
		await seedAgentRow("agent-a", { organizationId: ORG_A });
		await seedAgentRow("agent-a2", { organizationId: ORG_A });
		await seedAgentRow("agent-b", { organizationId: ORG_B });
		const userA = await createTestUser();
		const userB = await createTestUser();
		await addUserToOrganization(userA.id, ORG_A, "owner");
		await addUserToOrganization(userB.id, ORG_B, "owner");
		const sql = getDb();
		const rows = await sql`
      INSERT INTO connections (
        organization_id, connector_key, slug, display_name, status,
        credential_mode, config
      ) VALUES
        (${ORG_A}, 'slack', 'agentconn-a', 'Slack A', 'active', 'byo', '{}'),
        (${ORG_A}, 'slack', 'agentconn-a2', 'Slack A2', 'active', 'byo', '{}'),
        (${ORG_B}, 'slack', 'agentconn-preview', 'Preview', 'active', 'managed', '{}')
      RETURNING id, slug
    `;
		connectionA = Number(rows.find((row) => row.slug === "agentconn-a")?.id);
		connectionA2 = Number(rows.find((row) => row.slug === "agentconn-a2")?.id);
		previewConnection = Number(
			rows.find((row) => row.slug === "agentconn-preview")?.id,
		);
	});

	afterEach(() => {
		setChatChannelLabelResolver(null);
	});

	afterAll(async () => {
		await resetTestDatabase();
	});

	async function chatLinkNames(): Promise<string[]> {
		const rows = await getDb()<{ name: string; version_name: string }>`
			SELECT w.name, v.name AS version_name
			FROM automations w
			JOIN automation_versions v ON v.id = w.current_version_id
			WHERE w.organization_id = ${ORG_A}
			  AND w.status = 'active'
			  AND w.tags @> ARRAY['system:chat-link']::text[]
			ORDER BY w.id
		`;
		for (const row of rows) expect(row.version_name).toBe(row.name);
		return rows.map((row) => row.name);
	}

	async function channelFeedNames(): Promise<string[]> {
		const rows = await getDb()<{ display_name: string }>`
			SELECT display_name FROM feeds
			WHERE organization_id = ${ORG_A} AND deleted_at IS NULL
			ORDER BY id
		`;
		return rows.map((row) => row.display_name);
	}

	test("two bot connections in one workspace can bind the same channel independently", async () => {
		const svc = new AutomationSubscriptionService();
		await svc.createChatAutomation("agent-a", "slack", CHANNEL, "T1", {
			organizationId: ORG_A,
			connectionId: connectionA,
		});
		await svc.createChatAutomation("agent-a2", "slack", CHANNEL, "T1", {
			organizationId: ORG_A,
			connectionId: connectionA2,
		});

		expect((await svc.resolveForConnection("a", CHANNEL, ORG_A))?.agentId).toBe(
			"agent-a",
		);
		expect(
			(await svc.resolveForConnection("a2", CHANNEL, ORG_A))?.agentId,
		).toBe("agent-a2");

		const rows = await listTestAutomationSubscriptions({
			organizationId: ORG_A,
			channelId: CHANNEL,
		});
		expect(rows).toHaveLength(2);
		const projections = await getDb()<{
			next_window_start: string | Date | null;
		}>`
			SELECT next_window_start
			FROM automations
			WHERE organization_id = ${ORG_A}
			  AND tags @> ARRAY['system:chat-link']::text[]
		`;
		expect(projections).toHaveLength(2);
		for (const projection of projections) {
			expect(projection.next_window_start).not.toBeNull();
		}
	});

	test("relinks and archives a chat Automation without a bindings table", async () => {
		const svc = new AutomationSubscriptionService();
		await svc.createChatAutomation("agent-a", "slack", CHANNEL, "T1", {
			organizationId: ORG_A,
			connectionId: connectionA,
			model: "openai/gpt-5",
		});
		expect((await svc.resolveForConnection("a", CHANNEL, ORG_A))?.agentId).toBe(
			"agent-a",
		);

		await svc.createChatAutomation("agent-a2", "slack", CHANNEL, "T1", {
			organizationId: ORG_A,
			connectionId: connectionA,
			model: "anthropic/claude-sonnet",
		});
		const relinked = await svc.resolveForConnection("a", CHANNEL, ORG_A);
		expect(relinked?.agentId).toBe("agent-a2");
		expect(relinked?.model).toBe("anthropic/claude-sonnet");
		expect(await svc.listChatAutomations("agent-a2", ORG_A)).toHaveLength(1);
		expect(
			await svc.archiveChatAutomation("agent-a2", CHANNEL, connectionA, ORG_A),
		).toBe(true);
		expect(await svc.resolveForConnection("a", CHANNEL, ORG_A)).toBeNull();
	});

	test("prefers system:chat-link over a newer non-link message Automation", async () => {
		// Slash/button routing takes LIMIT 1. A digest Automation that also matches
		// message.created on the same channel must not steal the chat-link agent
		// just because it was updated more recently.
		const svc = new AutomationSubscriptionService();
		await svc.createChatAutomation("agent-a", "slack", CHANNEL, "T1", {
			organizationId: ORG_A,
			connectionId: connectionA,
		});
		const sql = getDb();
		const member = await sql<{ userId: string }>`
			SELECT "userId" FROM member
			WHERE "organizationId" = ${ORG_A}
			ORDER BY "createdAt"
			LIMIT 1
		`;
		const createdBy = member[0]?.userId;
		if (!createdBy) throw new Error("Expected an organization member");
		const digestId = 9001;
		await sql`
			INSERT INTO automations (
				id, name, slug, description, organization_id, entity_ids,
				schedule, next_run_at, triggers, managed_agent_id, model_config,
				execution_config, sources, version, current_version_id, tags,
				status, created_by, created_at, updated_at, automation_group_id
			) VALUES (
				${digestId}, 'Channel digest', 'channel-digest',
				'Background digest', ${ORG_A}, '{}'::bigint[],
				NULL, NULL,
				${sql.json([
					{
						kind: "event",
						connector_key: "slack",
						connection_id: connectionA,
						event_types: ["message.created"],
						match: { channel_id: "C123", team_id: "T1" },
						execution: "turn",
						active_run: "queue",
						output: "none",
						skip_if_unchanged: false,
					},
				])},
				'agent-a2', '{}'::jsonb, NULL, '[]'::jsonb, 1, NULL,
				ARRAY['digest']::text[], 'active', ${createdBy},
				current_timestamp, current_timestamp + interval '1 hour',
				${digestId}
			)
		`;

		const resolved = await svc.resolveForConnection("a", CHANNEL, ORG_A);
		expect(resolved?.agentId).toBe("agent-a");
	});

	test("serializes concurrent createChatAutomation writes into one Automation", async () => {
		const svc = new AutomationSubscriptionService();
		await Promise.all([
			svc.createChatAutomation("agent-a", "slack", CHANNEL, "T1", {
				organizationId: ORG_A,
				connectionId: connectionA,
			}),
			svc.createChatAutomation("agent-a2", "slack", CHANNEL, "T1", {
				organizationId: ORG_A,
				connectionId: connectionA,
			}),
		]);

		const rows = (
			await listTestAutomationSubscriptions({
				organizationId: ORG_A,
				channelId: CHANNEL,
			})
		).filter((row) => Number(row.connection_id) === connectionA);
		expect(rows).toHaveLength(1);
		const agentId = (await svc.resolveForConnection("a", CHANNEL, ORG_A))
			?.agentId;
		expect(["agent-a", "agent-a2"]).toContain(agentId);
	});

	test("archives the Automation when its connection is soft-deleted", async () => {
		const svc = new AutomationSubscriptionService();
		await svc.createChatAutomation("agent-a", "slack", CHANNEL, "T1", {
			organizationId: ORG_A,
			connectionId: connectionA,
		});
		const sql = getDb();

		await softDeleteChatConnectionProjection(sql, ORG_A, "a");

		const [automation] = await sql<{ status: string }>`
			SELECT status
			FROM automations
			WHERE organization_id = ${ORG_A}
			  AND tags @> ARRAY['system:chat-link']::text[]
		`;
		expect(automation.status).toBe("archived");
		const [connection] = await sql<{ deleted_at: Date | null }>`
			SELECT deleted_at FROM connections WHERE id = ${connectionA}
		`;
		expect(connection.deleted_at).toBeInstanceOf(Date);
	});

	test("re-linking one connection updates only that connection's agent", async () => {
		const svc = new AutomationSubscriptionService();
		await svc.createChatAutomation("agent-a", "slack", CHANNEL, "T1", {
			organizationId: ORG_A,
			connectionId: connectionA,
		});
		await svc.createChatAutomation("agent-a2", "slack", CHANNEL, "T1", {
			organizationId: ORG_A,
			connectionId: connectionA,
		});

		expect((await svc.resolveForConnection("a", CHANNEL, ORG_A))?.agentId).toBe(
			"agent-a2",
		);
		const rows = (
			await listTestAutomationSubscriptions({
				organizationId: ORG_A,
				channelId: CHANNEL,
			})
		).filter((row) => Number(row.connection_id) === connectionA);
		expect(rows).toHaveLength(1);
	});

	test("preview routing can resolve a binding owned by another org", async () => {
		const svc = new AutomationSubscriptionService();
		await svc.createChatAutomation("agent-a", "slack", CHANNEL, "T1", {
			organizationId: ORG_A,
			connectionId: previewConnection,
		});

		expect(
			await svc.resolveForConnection("preview", CHANNEL, ORG_B),
		).toBeNull();
		const binding = await svc.resolveForConnection(
			"preview",
			CHANNEL,
			ORG_B,
			{ crossOrganization: true },
		);
		expect(binding?.agentId).toBe("agent-a");
		expect(binding?.organizationId).toBe(ORG_A);
	});

	test("attributes a chat Automation to the explicit configuring member", async () => {
		const additionalUser = await createTestUser();
		await addUserToOrganization(additionalUser.id, ORG_A, "member");
		const sql = getDb();
		const members = await sql<{ id: string }>`
			SELECT u.id
			FROM member m
			JOIN "user" u ON u.id = m."userId"
			WHERE m."organizationId" = ${ORG_A}
			ORDER BY u.id DESC
		`;
		const configuredBy = members[0]?.id;
		if (!configuredBy) throw new Error("Expected an organization member");

		const svc = new AutomationSubscriptionService();
		await svc.createChatAutomation("agent-a", "slack", CHANNEL, "T1", {
			organizationId: ORG_A,
			connectionId: connectionA,
			configuredBy,
		});

		const [automation] = await sql<{ created_by: string }>`
			SELECT created_by
			FROM automations
			WHERE organization_id = ${ORG_A}
			  AND tags @> ARRAY['system:chat-link']::text[]
			LIMIT 1
		`;
		expect(automation.created_by).toBe(configuredBy);
	});

	test("allocates chat Automation IDs after canonical Automation writes", async () => {
		const sql = getDb();
		await sql`
			INSERT INTO automations (
				id, name, slug, organization_id, managed_agent_id, created_by,
				automation_group_id
			)
			SELECT 1, 'Existing Automation', 'existing-automation', ${ORG_A},
				'agent-a', m."userId", 1
			FROM member m
			WHERE m."organizationId" = ${ORG_A}
			ORDER BY m."createdAt"
			LIMIT 1
		`;
		await sql`
			INSERT INTO automation_versions (
				id, automation_id, version, name, prompt, created_by
			)
			SELECT 1, 1, 1, 'Existing Automation', 'Already persisted.', m."userId"
			FROM member m
			WHERE m."organizationId" = ${ORG_A}
			ORDER BY m."createdAt"
			LIMIT 1
		`;
		await sql`
			SELECT setval('automations_id_seq', 1, false),
			       setval('automation_template_versions_id_seq', 1, false)
		`;

		const svc = new AutomationSubscriptionService();
		await svc.createChatAutomation("agent-a", "slack", CHANNEL, "T1", {
			organizationId: ORG_A,
			connectionId: connectionA,
		});

		const ids = await sql<{ id: number }>`
			SELECT id FROM automations WHERE organization_id = ${ORG_A} ORDER BY id
		`;
		expect(ids.map(({ id }) => Number(id))).toEqual([1, 2]);
	});

	test("heals only the matching connection trigger with an unknown team", async () => {
		const svc = new AutomationSubscriptionService();
		await svc.createChatAutomation("agent-a", "slack", CHANNEL, undefined, {
			organizationId: ORG_A,
			connectionId: connectionA,
		});
		const sql = getDb();
		const [automation] = await sql<{ id: number; triggers: unknown[] }>`
			SELECT id, triggers
			FROM automations
			WHERE organization_id = ${ORG_A}
			  AND tags @> ARRAY['system:chat-link']::text[]
			LIMIT 1
		`;
		await sql`
			UPDATE automations
			SET triggers = ${sql.json([
				...automation.triggers,
				{
					kind: "event",
					connector_key: "slack",
					connection_id: connectionA2,
					event_types: ["message.created"],
					match: { channel_id: "C123", team_id: "T2" },
					execution: "turn",
					active_run: "steer",
					output: "reply_to_source",
					skip_if_unchanged: false,
				},
			])}
			WHERE id = ${automation.id}
		`;

		await svc.healSubscriptionTeam("a", CHANNEL, ORG_A, "T1");

		const [updated] = await sql<{
			triggers: Array<{ match: { team_id?: string } }>;
		}>`
			SELECT triggers FROM automations WHERE id = ${automation.id}
		`;
		expect(updated.triggers.map((trigger) => trigger.match.team_id)).toEqual([
			"T1",
			"T2",
		]);
	});

	test("rejects string connection ids before persisting an invalid trigger", async () => {
		const svc = new AutomationSubscriptionService();
		await expect(
			svc.createChatAutomation("agent-a", "slack", CHANNEL, "T1", {
				organizationId: ORG_A,
				connectionId: String(connectionA) as never,
			}),
		).rejects.toThrow("connectionId must be a positive integer");
	});

	test("names a new chat link after its channel, workspace and platform", async () => {
		const lookups: Array<[string, string]> = [];
		setChatChannelLabelResolver(async (runtimeConnectionId, channelId) => {
			lookups.push([runtimeConnectionId, channelId]);
			// `a2` knows no workspace name beyond the platform's own name.
			return {
				platform: "slack",
				channel: "#general",
				workspace: runtimeConnectionId === "a" ? "Acme" : "slack",
			};
		});
		const svc = new AutomationSubscriptionService();
		await svc.materializeConnectionFallbackLink(
			"a", ORG_A, "agent-a", "slack", CHANNEL, "T1",
		);
		await svc.materializeConnectionFallbackLink(
			"a2", ORG_A, "agent-a2", "slack", CHANNEL, "T1",
		);
		expect(await chatLinkNames()).toEqual([
			"Messages in #general (Acme Slack)",
			"Messages in #general (Slack)",
		]);
		// A feed sits under its own connection, which already names the workspace.
		expect(await channelFeedNames()).toEqual(["#general", "#general"]);
		expect(lookups).toEqual([
			["a", CHANNEL],
			["a2", CHANNEL],
		]);
	});

	test("labels a channel the same way on every platform", async () => {
		const places: Record<string, { channel: string; workspace: string | null }> = {
			"discord:G1:C1": { channel: "#general", workspace: null },
			"telegram:-100123": { channel: "My Group", workspace: null },
			"gchat:spaces/S1": { channel: "Eng", workspace: null },
		};
		setChatChannelLabelResolver(async (_runtimeConnectionId, channelId) => {
			const place = places[channelId];
			return place ? { platform: channelId.split(":")[0]!, ...place } : null;
		});
		expect(await resolveChatChannelLabel("d", "discord:G1:C1")).toEqual({
			channel: "#general",
			source: "Discord",
		});
		expect(await resolveChatChannelLabel("t", "telegram:-100123")).toEqual({
			channel: "My Group",
			source: "Telegram",
		});
		expect(await resolveChatChannelLabel("g", "gchat:spaces/S1")).toEqual({
			channel: "Eng",
			source: "Google Chat",
		});
		expect(await resolveChatChannelLabel("d", "discord:G1:C2")).toBeNull();
	});

	test("falls back to the channel id when the label lookup fails or stalls", async () => {
		const svc = new AutomationSubscriptionService();
		setChatChannelLabelResolver(async () => {
			throw new Error("channel_not_found");
		});
		await svc.materializeConnectionFallbackLink(
			"a", ORG_A, "agent-a", "slack", CHANNEL, "T1",
		);
		setChatChannelLabelResolver(() => new Promise(() => {}));
		await svc.materializeConnectionFallbackLink(
			"a2", ORG_A, "agent-a2", "slack", CHANNEL, "T1",
		);
		setChatChannelLabelResolver(async () => null);
		await svc.materializeConnectionFallbackLink(
			"a", ORG_A, "agent-a", "slack", "slack:D999", "T1",
		);
		expect(await chatLinkNames()).toEqual([
			`Messages in ${CHANNEL}`,
			`Messages in ${CHANNEL}`,
			"Messages in slack:D999",
		]);
		// Two connections each own a feed for the shared channel, plus the DM.
		expect(await channelFeedNames()).toEqual([CHANNEL, CHANNEL, "slack:D999"]);
		expect((await svc.resolveForConnection("a", CHANNEL, ORG_A))?.agentId).toBe(
			"agent-a",
		);
		expect(
			(await svc.resolveForConnection("a2", CHANNEL, ORG_A))?.agentId,
		).toBe("agent-a2");
	});

	test("relinking keeps a chat link's custom name", async () => {
		const svc = new AutomationSubscriptionService();
		await svc.createChatAutomation("agent-a", "slack", CHANNEL, "T1", {
			organizationId: ORG_A,
			connectionId: connectionA,
			channelLabel: { channel: "#general", source: "Acme Slack" },
		});
		expect(await chatLinkNames()).toEqual(["Messages in #general (Acme Slack)"]);
		await getDb()`
			UPDATE automations SET name = 'Support triage'
			WHERE organization_id = ${ORG_A}
			  AND tags @> ARRAY['system:chat-link']::text[]
		`;
		await getDb()`
			UPDATE feeds SET display_name = 'Triage channel'
			WHERE organization_id = ${ORG_A}
		`;
		await svc.createChatAutomation("agent-a2", "slack", CHANNEL, "T1", {
			organizationId: ORG_A,
			connectionId: connectionA,
			channelLabel: { channel: "#renamed-upstream", source: "Acme Slack" },
		});
		const [row] = await getDb()<{ name: string }>`
			SELECT name FROM automations
			WHERE organization_id = ${ORG_A}
			  AND tags @> ARRAY['system:chat-link']::text[]
		`;
		expect(row.name).toBe("Support triage");
		expect(await channelFeedNames()).toEqual(["Triage channel"]);
		expect((await svc.resolveForConnection("a", CHANNEL, ORG_A))?.agentId).toBe(
			"agent-a2",
		);
	});

	async function activeLinkOrgs(connectionId: number): Promise<string[]> {
		const rows = await getDb()<{ organization_id: string }>`
			SELECT w.organization_id
			FROM automations w
			CROSS JOIN LATERAL jsonb_array_elements(w.triggers) trigger
			WHERE w.status = 'active'
			  AND w.tags @> ARRAY['system:chat-link']::text[]
			  AND (trigger->>'connection_id')::bigint = ${connectionId}
			  AND trigger->'match'->>'channel_id' = 'C123'
			ORDER BY w.organization_id
		`;
		return rows.map((row) => row.organization_id);
	}

	async function activeFeedOrgs(feedKey: string): Promise<string[]> {
		const rows = await getDb()<{ organization_id: string }>`
			SELECT organization_id FROM feeds
			WHERE connection_id = ${previewConnection}
			  AND feed_key = ${feedKey}
			  AND deleted_at IS NULL
			ORDER BY organization_id`;
		return rows.map((row) => row.organization_id);
	}

	test("linking a chat in another workspace moves it there", async () => {
		const admin = await createTestUser();
		await addUserToOrganization(admin.id, ORG_A, "admin");
		await addUserToOrganization(admin.id, ORG_B, "admin");
		const svc = new AutomationSubscriptionService();
		await svc.createChatAutomation("agent-b", "slack", CHANNEL, "T1", {
			organizationId: ORG_B,
			connectionId: previewConnection,
		});
		await svc.createChatAutomation("agent-b", "slack", "slack:C456", "T1", {
			organizationId: ORG_B,
			connectionId: previewConnection,
		});

		const moved = await svc.createChatAutomation("agent-a", "slack", CHANNEL, "T1", {
			organizationId: ORG_A,
			connectionId: previewConnection,
			configuredBy: admin.id,
		});

		expect(moved).toEqual({ linked: true, movedFrom: [ORG_B] });
		expect(await activeLinkOrgs(previewConnection)).toEqual([ORG_A]);
		const binding = await svc.resolveForConnection("preview", CHANNEL, ORG_B, {
			crossOrganization: true,
		});
		expect(binding?.agentId).toBe("agent-a");
		// The chat's feed moves with it; the old workspace's other chats keep theirs.
		expect(await activeFeedOrgs("slack:C123")).toEqual([ORG_A]);
		expect(await activeFeedOrgs("slack:C456")).toEqual([ORG_B]);
	});

	test("a move keeps the previous workspace's feed while another of its Automations reads the chat", async () => {
		const admin = await createTestUser();
		await addUserToOrganization(admin.id, ORG_A, "admin");
		await addUserToOrganization(admin.id, ORG_B, "admin");
		const svc = new AutomationSubscriptionService();
		await svc.createChatAutomation("agent-b", "slack", CHANNEL, "T1", {
			organizationId: ORG_B,
			connectionId: previewConnection,
		});
		const sql = getDb();
		await sql`
			INSERT INTO automations (
				id, name, slug, description, organization_id, entity_ids,
				schedule, next_run_at, triggers, managed_agent_id, model_config,
				execution_config, sources, version, current_version_id, tags,
				status, created_by, created_at, updated_at, automation_group_id
			) VALUES (
				9002, 'Channel digest', 'channel-digest-b', 'Background digest',
				${ORG_B}, '{}'::bigint[], NULL, NULL,
				${sql.json([
					{
						kind: "event",
						connector_key: "slack",
						connection_id: previewConnection,
						event_types: ["message.created"],
						match: { channel_id: "C123", team_id: "T1" },
						execution: "turn",
						active_run: "queue",
						output: "none",
						skip_if_unchanged: false,
					},
				])},
				'agent-b', '{}'::jsonb, NULL, '[]'::jsonb, 1, NULL,
				ARRAY['digest']::text[], 'active', ${admin.id},
				current_timestamp, current_timestamp, 9002
			)
		`;

		await svc.createChatAutomation("agent-a", "slack", CHANNEL, "T1", {
			organizationId: ORG_A,
			connectionId: previewConnection,
			configuredBy: admin.id,
		});

		expect(await activeLinkOrgs(previewConnection)).toEqual([ORG_A]);
		expect(await activeFeedOrgs("slack:C123")).toEqual([ORG_A, ORG_B]);
	});

	test("refuses to take a chat linked in a workspace the caller does not administer", async () => {
		const outsider = await createTestUser();
		await addUserToOrganization(outsider.id, ORG_A, "owner");
		const svc = new AutomationSubscriptionService();
		await svc.createChatAutomation("agent-b", "slack", CHANNEL, "T1", {
			organizationId: ORG_B,
			connectionId: previewConnection,
		});

		const refused = await svc.createChatAutomation("agent-a", "slack", CHANNEL, "T1", {
			organizationId: ORG_A,
			connectionId: previewConnection,
			configuredBy: outsider.id,
		});

		expect(refused).toEqual({ linked: false, reason: "linked_elsewhere" });
		expect(await activeLinkOrgs(previewConnection)).toEqual([ORG_B]);
		expect(await activeFeedOrgs("slack:C123")).toEqual([ORG_B]);
	});
});
