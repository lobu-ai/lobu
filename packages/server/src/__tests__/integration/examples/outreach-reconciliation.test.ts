import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../../../index";
import { type AuthContext, executeTool } from "../../../tools/execute";
import { initWorkspaceProvider } from "../../../workspace";
import { cleanupTestDatabase, getTestDb } from "../../setup/test-db";
import {
  addUserToOrganization,
  createTestConnection,
  createTestEntity,
  createTestEvent,
  createTestOAuthClient,
  createTestOrganization,
  createTestUser,
} from "../../setup/test-fixtures";
import type {
  OutreachReconciliationConfig,
  OutreachResult,
} from "../../../../../../examples/lobu-team/outreach-reconciliation";

const ACCOUNT = "ACoSYNTHETICsender";
const MEMBER = "ACoSYNTHETICrobin";
const DRAFT =
  "Hey Robin, how does your team decide which agent runs need a second look before they merge.";
const SECRET_REPLY = "synthetic private reply that must stay in the inbox workspace";
const THREAD = `urn:li:msg_conversation:(urn:li:fsd_profile:${ACCOUNT},2-synthetic==)`;

/** The same program `build-outreach-reconciliation.ts` writes, built under Node. */
async function script(config: OutreachReconciliationConfig) {
  const bundle = await build({
    entryPoints: [
      fileURLToPath(
        new URL(
          "../../../../../../examples/lobu-team/outreach-reconciliation.ts",
          import.meta.url
        )
      ),
    ],
    bundle: true,
    format: "cjs",
    write: false,
  });
  return `const { reconcileOutreach } = (() => { const module = {exports:{}}; ${bundle.outputFiles[0].text}\nreturn module.exports; })();\nexport default (_ctx, client) => reconcileOutreach(client, ${JSON.stringify(config)});`;
}

describe("outreach reconciliation across a team and a private workspace", () => {
  let auth: AuthContext;
  let config: OutreachReconciliationConfig;
  let link: number;
  let feedId: number;

  beforeEach(async () => {
    await cleanupTestDatabase();
    await initWorkspaceProvider();
    const sql = getTestDb();
    const team = await createTestOrganization({ slug: "synthetic-team" });
    const inbox = await createTestOrganization({ slug: "synthetic-inbox" });
    const user = await createTestUser({ email: "outreach@example.test" });
    await addUserToOrganization(user.id, team.id, "owner");
    await addUserToOrganization(user.id, inbox.id, "owner");
    const client = await createTestOAuthClient();
    auth = {
      organizationId: null, tokenOrganizationId: null, userId: user.id,
      memberRole: null, agentId: null, requestedAgentId: null, isAuthenticated: true,
      clientId: client.client_id, tokenType: "oauth", scopes: ["mcp:read", "mcp:write", "mcp:admin"],
      requestUrl: "http://localhost/mcp", baseUrl: "http://localhost", scopedToOrg: false,
      allowCrossOrg: true, grantedOrganizationIds: [team.id, inbox.id], directSearchFederation: true,
      mcpSessionId: "outreach-reconciliation", mcpConversationId: null,
    };

    const campaign = await createTestEntity({ name: "Synthetic interviews", entity_type: "campaign", organization_id: team.id });
    const person = await createTestEntity({ name: "Robin Example", entity_type: "person", organization_id: team.id });
    await sql`UPDATE entities SET metadata = ${sql.json({ linkedin_url: "https://www.linkedin.com/in/robin-example/" })} WHERE id = ${person.id}`;
    const text = { type: "string" };
    await sql`
      INSERT INTO entity_relationship_types (organization_id, slug, name, metadata_schema)
      VALUES (${team.id}, 'targets', 'Targets', ${sql.json({
        type: "object",
        properties: {
          draft: text, reason: text, review: text, review_note: text,
          outreach_status: { enum: ["not_started", "draft", "reviewed", "staged", "sent", "replied", "declined"] },
        },
        additionalProperties: false,
      })})`;
    const linked = (await executeTool(
      "manage_entity",
      {
        action: "link", from_entity_id: campaign.id, to_entity_id: person.id, relationship_type_slug: "targets",
        metadata: { draft: DRAFT, reason: "Asked about review queues", review: "needs_review", outreach_status: "staged" },
      },
      {} as Env,
      { ...auth, organizationId: team.id, tokenOrganizationId: team.id, memberRole: "owner", scopedToOrg: true, allowCrossOrg: false }
    )) as { relationship: { id: number } };
    link = Number(linked.relationship.id);
    await sql`UPDATE entity_relationships SET created_at = '2026-01-05T09:00:00Z' WHERE id = ${link}`;

    const connection = await createTestConnection({
      organization_id: inbox.id, connector_key: "linkedin", created_by: user.id, createDefaultFeed: false,
    });
    const [feed] = await sql`
      INSERT INTO feeds (organization_id, connection_id, feed_key, status, last_sync_at, last_sync_status)
      VALUES (${inbox.id}, ${connection.id}, 'direct_messages', 'active', '2026-01-05T10:00:00Z', 'success')
      RETURNING id`;
    feedId = Number(feed.id);
    const store = async (origin_id: string, origin_type: string, minute: number, content: string, metadata: Record<string, unknown>) => {
      const event = await createTestEvent({
        organization_id: inbox.id, connection_id: connection.id, connector_key: "linkedin", content,
        origin_id, origin_type, occurred_at: new Date(Date.UTC(2026, 0, 5, 9, minute)), metadata,
      } as Parameters<typeof createTestEvent>[0]);
      return event.id;
    };
    const talk = { conversation_id: THREAD, counterpart_member_id: MEMBER, counterpart_name: "Robin Example", content_kind: "text" };
    await store("li_connection_robin", "connection", 1, "Synthetic headline", { member_id: MEMBER, slug: "robin-example" });
    await store("msg-1", "message", 5, DRAFT.replace("merge.", "merge!"), { ...talk, from_me: true, sender_member_id: ACCOUNT });
    await store("msg-2", "message", 8, SECRET_REPLY, { ...talk, from_me: false, sender_member_id: MEMBER });
    await store("msg-3", "message", 60, "Thanks Robin, very helpful.", { ...talk, from_me: true, sender_member_id: ACCOUNT });

    config = {
      campaign: { workspace: "synthetic-team", entity_id: campaign.id },
      evidence: { workspace: "synthetic-inbox", connection_id: connection.id, account_member_id: ACCOUNT },
    };
  });

  const run = async (tool: "query_sdk" | "run_sdk", change: Partial<OutreachReconciliationConfig> = {}) =>
    (await executeTool(tool, { script: await script({ ...config, ...change }), title: "Reconcile outreach" }, {} as Env, auth)) as {
      success: boolean;
      error?: { message: string };
      return_value: OutreachResult;
    };
  const stored = async () => {
    const [row] = await getTestDb()`SELECT metadata - '_lobu_claims' AS metadata FROM entity_relationships WHERE id = ${link}`;
    return row.metadata as Record<string, unknown>;
  };

  it("plans without writing, then moves only the status, once", async () => {
    const before = await stored();
    const planned = await run("run_sdk");
    expect(planned.success, JSON.stringify(planned.error)).toBe(true);
    expect(planned.return_value).toMatchObject({
      applied: false,
      evidence_as_of: "2026-01-05T10:00:00.000Z",
      rows: [{ relationship_id: link, from: "staged", to: "replied", reason: "reply_confirmed" }],
    });
    expect(await stored()).toEqual(before);

    const applied = await run("run_sdk", { apply: true });
    expect(applied.return_value?.rows, JSON.stringify(applied.error)).toMatchObject([{ result: "updated" }]);
    expect(await stored()).toEqual({ ...before, outreach_status: "replied" });

    const again = await run("run_sdk", { apply: true });
    expect(again.return_value.rows).toMatchObject([{ from: "replied", to: null, reason: "finished" }]);
  });

  it("cannot write from query_sdk even when asked to apply", async () => {
    const before = await stored();
    await run("query_sdk", { apply: true });
    expect(await stored()).toEqual(before);
  });

  it("leaves nothing private in the team workspace or the result", async () => {
    const applied = await run("run_sdk", { apply: true });
    expect(applied.return_value.rows[0].result).toBe("updated");
    const sql = getTestDb();
    const [team] = await sql`
      SELECT coalesce(jsonb_agg(to_jsonb(e)), '[]')::text AS events FROM events e
      JOIN organization o ON o.id = e.organization_id WHERE o.slug = 'synthetic-team'`;
    const [links] = await sql`SELECT jsonb_agg(to_jsonb(r))::text AS rows FROM entity_relationships r`;
    for (const text of [team.events, links.rows, JSON.stringify(applied)])
      for (const secret of [SECRET_REPLY, THREAD, MEMBER, "2-synthetic"])
        expect(text).not.toContain(secret);
  });

  it("refuses the update when a person edits the link between the read and the write", async () => {
    // Another writer skips this person just before the reconciler's own write.
    const program = (await script({ ...config, apply: true })).replace(
      "=> reconcileOutreach(client,",
      `=> reconcileOutreach({ org: async (name) => {
        const workspace = await client.org(name);
        return { query: (sql) => workspace.query(sql), entities: { updateLink: async (input) => {
          await workspace.entities.updateLink({ relationship_id: input.relationship_id,
            set: { review: 'skipped' }, expected: { review: 'needs_review' } });
          return workspace.entities.updateLink(input);
        } } };
      } },`
    );
    const result = (await executeTool("run_sdk", { script: program, title: "Race" }, {} as Env, auth)) as Awaited<ReturnType<typeof run>>;
    expect(result.return_value?.rows, JSON.stringify(result.error)).toMatchObject([{ result: "changed_meanwhile" }]);
    expect(await stored()).toMatchObject({ review: "skipped", outreach_status: "staged" });
  });

  it("plans nothing while the message feed's latest sync has not succeeded", async () => {
    await getTestDb()`UPDATE feeds SET last_sync_status = 'failed' WHERE id = ${feedId}`;
    const result = await run("run_sdk", { apply: true });
    expect(result.success).toBe(false);
    expect(result.error?.message).toContain("no successful latest sync");
    expect(await stored()).toMatchObject({ outreach_status: "staged" });
  });
});
