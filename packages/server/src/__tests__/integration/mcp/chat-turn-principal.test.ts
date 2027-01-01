/**
 * The Lobu principal a chat turn's tool calls run as — the access matrix.
 *
 * A chat turn's worker token keeps the PLATFORM sender in `userId`. The
 * producer (`agent-turn-producer.ts` `mintTurnToken`) resolves that sender
 * through the verified chat-identity graph, scoped to the turn's organization,
 * and signs the member it found as `actorUserId`. When the turn calls Lobu's
 * own MCP tools, the gateway narrows the token to the gateway-mcp kind and
 * stamps the direct-auth header (`gateway/auth/mcp/proxy-shared.ts`); the
 * embedded multi-tenant middleware then acts as that member, re-checking the
 * membership on every request.
 *
 * A linked member acts as themselves in a direct message. In a group
 * conversation, a linked member and an unlinked sender the platform vouches
 * for both act with no user and an ordinary-member role (org-shared
 * connections only); the member is recorded as run attribution. Any
 * other unlinked sender is an anonymous public visitor of a public org, or
 * reply-only in a private org, refused outright. The agent owner is never
 * substituted for a chat sender.
 *
 * A web turn acts as the person who sent it, signed the same way from what the
 * authenticated route stamped. Only a turn nobody sent acts as the agent owner.
 *
 * Tokens are minted through the production mint, so the claim the middleware
 * reads is the claim the producer writes.
 */

import { generateWorkerToken, mintGatewayMcpToken, verifyWorkerToken } from '@lobu/core';
import { beforeEach, describe, expect, it } from 'vitest';
import { mintTurnToken } from '../../../gateway/orchestration/agent-turn-producer';
import { providerUserIdFromClaims } from '../../../gateway/orchestration/chat-turn-actor';
import { cleanupTestDatabase, getTestDb } from '../../setup/test-db';
import {
  addUserToOrganization,
  createTestAgent,
  createTestConnection,
  createTestConnectorDefinition,
  createTestEntity,
  createTestEvent,
  createTestPAT,
  createTestOrganization,
  createTestUser,
  linkChatIdentityInGraph,
  insertAgentTurnRun,
} from '../../setup/test-fixtures';
import { type ChatEvidence, chatTurnGatewayToken, DIRECT_AUTH, openTurnSession, slackChatMessage } from '../../setup/chat-turn';
import { post, mcpToolsCall } from '../../setup/test-helpers';
import { OPERATION_TARGET_NOT_FOUND_ERROR } from '../../../tools/admin/helpers/connection-helpers';
import { getConfiguredEmbeddingModel } from '../../../utils/embeddings';
import { executeAutomationScript } from '../../../automations/reaction-executor';
import { ensureRelationshipType, upsertEdges } from '../../../utils/edge-writes';
import { applyEventAttributions } from '../../../utils/entity-link-upsert';
import { withAclEdgeWrite } from '../../../utils/relationship-validation';
import { PERSONAL_MEMORY_OWNER_NAMESPACE } from '../../../identity/personal-memory-identity';
import { compileResourceVisibility } from '../../../authz/resource-visibility';

const AGENT_ID = 'chat-principal-agent';
const TEAM_ID = 'T0PRINCIPAL';
const SENDER_PLATFORM_ID = 'U0SENDER';
const STRANGER_PLATFORM_ID = 'U0STRANGER';
const MESSAGE_ID = '1787292000.000777';

const THREAD = { agentId: AGENT_ID, teamId: TEAM_ID, channel: 'C0PRINCIPAL', threadId: MESSAGE_ID, connectionId: 'slackinst-chat-principal' };

const chatMessage = (organizationId: string, sender: string, evidence?: ChatEvidence) =>
  slackChatMessage(THREAD, organizationId, sender, evidence);
const chatTurnGatewayMcpToken = (
  organizationId: string,
  sender = SENDER_PLATFORM_ID,
  evidence: ChatEvidence = { isDirect: true }
) => chatTurnGatewayToken(chatMessage(organizationId, sender, evidence));

let nextToolRequestId = 1;

async function callTool(orgSlug: string, token: string, sessionId: string, name: string, args: Record<string, unknown>) {
  return post(`/mcp/${orgSlug}`, {
    body: { jsonrpc: '2.0', id: nextToolRequestId++, method: 'tools/call', params: { name, arguments: args } },
    token,
    headers: { ...DIRECT_AUTH, 'mcp-session-id': sessionId, 'X-MCP-Format': 'json' },
  });
}

describe('chat turn principal: the verified sender, never the agent owner', () => {
  let org: Awaited<ReturnType<typeof createTestOrganization>>;
  let owner: Awaited<ReturnType<typeof createTestUser>>;
  let linkedMember: Awaited<ReturnType<typeof createTestUser>>;

  beforeEach(async () => {
    await cleanupTestDatabase();
    org = await createTestOrganization({ name: 'Chat Principal Org' });
    owner = await createTestUser({ email: 'chat-principal-owner@example.test' });
    linkedMember = await createTestUser({ email: 'chat-principal-member@example.test' });
    await addUserToOrganization(owner.id, org.id, 'owner');
    await addUserToOrganization(linkedMember.id, org.id, 'member');
    await createTestAgent({ organizationId: org.id, agentId: AGENT_ID, ownerUserId: owner.id });
    // The sender's Slack identity is verified-linked to an ordinary member.
    await linkChatIdentityInGraph({
      organizationId: org.id,
      userId: linkedMember.id,
      platform: 'slack',
      teamId: TEAM_ID,
      platformUserId: SENDER_PLATFORM_ID,
    });
  });

  it('signs the linked member as the actor and keeps the platform sender as userId', async () => {
    const dm = verifyWorkerToken(await mintTurnToken(chatMessage(org.id, SENDER_PLATFORM_ID, { isDirect: true }), 1));
    expect(dm).toMatchObject({ userId: SENDER_PLATFORM_ID, actorUserId: linkedMember.id, chatAccess: 'member' });
    const channel = verifyWorkerToken(await mintTurnToken(chatMessage(org.id, SENDER_PLATFORM_ID, { isDirect: false }), 1));
    // In a group conversation the member's id rides along as attribution only.
    expect(channel).toMatchObject({ actorUserId: linkedMember.id, chatAccess: 'org_shared' });
  });

  it('writes memory as the linked member, admitted on an ordinary member role', async () => {
    const token = await chatTurnGatewayMcpToken(org.id);
    const session = await openTurnSession(org.slug, token);
    expect(session.status).toBe(200);
    expect(session.sessionId).toBeTruthy();

    const response = await callTool(org.slug, token, session.sessionId as string, 'save_memory', {
      content: 'Note saved from a Slack chat turn.',
      semantic_type: 'note',
      title: 'chat principal note',
      metadata: {},
    });
    expect(response.status).toBe(200);
    const result = (await response.json()) as { result?: { isError?: boolean } };
    expect(result.result?.isError).not.toBe(true);

    const rows = await getTestDb()<{ created_by: string | null }>`
      SELECT created_by FROM events
      WHERE organization_id = ${org.id} AND title = 'chat principal note'
    `;
    expect(rows).toEqual([{ created_by: linkedMember.id }]);
  });

  for (const platform of ['slack', 'whatsapp.web'] as const) {
    for (const reader of ['other member DM', 'group'] as const) {
      for (const readPath of ['text search', 'vector search', 'exact read', 'SQL'] as const) {
        {
          it(`personal memory: ${platform} DM is hidden from ${reader} through ${readPath}`, async () => {
            const bob = await createTestUser({ email: 'memory-bob@example.test' });
            await addUserToOrganization(bob.id, org.id, 'member');
            const alicePlatformId = platform === 'slack' ? SENDER_PLATFORM_ID : '15550000001@s.whatsapp.net';
            const bobPlatformId = platform === 'slack' ? 'U0MEMORYBOB' : '15550000002@s.whatsapp.net';
            for (const [userId, platformUserId] of [[linkedMember.id, alicePlatformId], [bob.id, bobPlatformId]]) {
              await linkChatIdentityInGraph({ organizationId: org.id, userId, platform, teamId: TEAM_ID, platformUserId });
            }

            async function caller(sender: string, isDirect: boolean) {
              const message = chatMessage(org.id, sender, { isDirect });
              message.platform = platform;
              message.channelId = platform === 'slack' ? 'slack:C0PRINCIPAL'
                : `whatsapp.web:${isDirect ? sender : '15550000000@g.us'}`;
              message.conversationId = `${message.channelId}:${MESSAGE_ID}`;
              if (platform === 'whatsapp.web') {
                message.botId = platform;
                message.platformMetadata = { connectionId: 'synthetic-whatsapp-memory', senderId: sender, isDirect };
              }
              const turnToken = await mintTurnToken(message, await insertAgentTurnRun(message));
              expect(verifyWorkerToken(turnToken)).toMatchObject({
                actorUserId: sender === alicePlatformId ? linkedMember.id : bob.id,
                chatAccess: isDirect ? 'member' : 'org_shared',
              });
              const token = mintGatewayMcpToken(turnToken);
              expect(token).toBeTruthy();
              const session = await openTurnSession(org.slug, token as string);
              expect(session.status).toBe(200);
              expect(session.sessionId).toBeTruthy();
              return async (name: string, args: Record<string, unknown>) => {
                const response = await callTool(org.slug, token as string, session.sessionId as string, name, args);
                expect(response.status).toBe(200);
                const body = await response.json();
                expect(body.result?.isError, JSON.stringify(body)).not.toBe(true);
                return body.result.structuredContent ?? JSON.parse(body.result.content[0].text);
              };
            }

            const alice = await caller(alicePlatformId, true);
            const saved = await alice('save_memory', {
              content: 'Zephyr orchid budget is confidential to Alice.',
              semantic_type: 'observation', title: 'Zephyr orchid budget',
            });
            const id = Number(saved.id);
            expect(id).toBeGreaterThan(0);
            const vector = [1, ...Array(767).fill(0)];
            if (readPath === 'vector search') {
              await getTestDb()`INSERT INTO event_embeddings (event_id, embedding, embedding_model)
                VALUES (${id}, ${JSON.stringify(vector)}::vector, ${getConfiguredEmbeddingModel()})`;
            }
            const readArgs = readPath === 'SQL'
              ? { sql: `SELECT id, payload_text FROM events WHERE id = ${id}`, title: 'Check synthetic private memory' }
              : { query: readPath === 'exact read' ? `memory ${id}` : readPath === 'vector search' ? 'Unrelated semantic query' : 'Zephyr orchid budget',
                  ...(readPath === 'vector search' ? { query_embedding: vector } : {}),
                  include_content: true, include_connections: false, include_public_catalogs: false, content_limit: 6 };
            const tool = readPath === 'SQL' ? 'query_sql' : 'search_memory';
            const ids = (result: { rows?: { id: number }[]; content?: { id: number }[] }) =>
              (readPath === 'SQL' ? result.rows ?? [] : result.content ?? []).map((row) => Number(row.id));
            // This positive control rules out a recall miss or an inaccessible save.
            const own = await alice(tool, readArgs);
            expect(ids(own), JSON.stringify(own)).toContain(id);
            const other = await caller(reader === 'group' ? alicePlatformId : bobPlatformId, reader !== 'group');
            expect(ids(await other(tool, readArgs))).not.toContain(id);
          });
        }
      }
    }
  }

  async function dmCaller() {
    const token = await chatTurnGatewayMcpToken(org.id);
    const session = await openTurnSession(org.slug, token);
    expect(session.status).toBe(200);
    return async (name: string, args: Record<string, unknown>, allowError = false): Promise<any> => {
      const response = await callTool(org.slug, token, session.sessionId as string, name, args);
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      if (allowError) return body.result;
      expect(body.result?.isError, JSON.stringify(body)).not.toBe(true);
      return body.result.structuredContent ?? JSON.parse(body.result.content[0].text);
    };
  }

  async function personalResource() {
    const [row] = await getTestDb()<{ entity_id: number }>`SELECT entity_id FROM entity_identities
      WHERE organization_id = ${org.id} AND namespace = ${PERSONAL_MEMORY_OWNER_NAMESPACE}
        AND identifier = ${linkedMember.id} AND deleted_at IS NULL`;
    return Number(row.entity_id);
  }

  it.each(['save', 'preview', 'failed write', 'failed preview', 'failed read', 'failed SQL', 'rejected arguments'] as const)(
    'keeps the entire content-bearing DM audit private for a %s', async (scenario) => {
      const alice = await dmCaller();
      const privateText = 'Zephyr private audit note';
      const save = `await client.knowledge.save({content:${JSON.stringify(privateText)},semantic_type:'observation'})`;
      const tool = scenario === 'failed read' ? 'query_sdk' : scenario === 'failed SQL' ? 'query_sql' : 'run_sdk';
      const args = scenario === 'failed SQL'
        ? { sql: `SELECT "${privateText}" FROM events`, title: privateText }
        : {
            script: `export default async (_ctx, client) => { ${scenario === 'failed read' ? '' : `${save};`}
              ${scenario.startsWith('failed') ? `throw new Error(${JSON.stringify(privateText)});` : ''} }`,
            title: privateText,
            ...(scenario.includes('preview') ? { dry_run: true } : {}),
            ...(scenario === 'rejected arguments' ? { timeout_ms: -1 } : {}),
          };
      const response = await alice(tool, args, true);
      if (scenario === 'rejected arguments') expect(response.isError).toBe(true);
      else if (tool !== 'query_sql') {
        const result = response.structuredContent ?? JSON.parse(response.content[0].text);
        expect(result.success).toBe(!scenario.startsWith('failed'));
      }
      const [audit] = await getTestDb()<{ id: number; payload_data: Record<string, any> }>`
        SELECT id, payload_data FROM events WHERE organization_id = ${org.id}
          AND origin_type = 'tool_invocation' AND payload_data->>'tool_name' = ${tool}
        ORDER BY id DESC LIMIT 1
      `;
      expect(audit).toBeTruthy();
      expect(audit.payload_data.title).toContain(privateText);
      if (tool === 'run_sdk') {
        expect(audit.payload_data.script_preview_redacted).toContain(privateText);
        if (scenario !== 'rejected arguments') {
          const trace = scenario.includes('preview') ? audit.payload_data.side_effect_preview : audit.payload_data.sdk_call_trace;
          expect(JSON.stringify(trace)).toContain(privateText);
        }
      }
      if (scenario.startsWith('failed')) expect(audit.payload_data.error.message.toLowerCase()).toContain(privateText.toLowerCase());
      // Read the actual SQL-safe projection: hiding only `request` leaves
      // titles, previews, traces and errors exposed unless the row is gated.
      const query = { sql: `SELECT id, payload_data FROM events WHERE id = ${audit.id}` };
      const own = await alice('query_sql', query);
      expect(own.rows.map((row: { id: number }) => Number(row.id))).toEqual([Number(audit.id)]);
      expect(JSON.stringify(own.rows[0].payload_data)).toContain(privateText);
      const outsider = await createTestPAT(owner.id, org.id, { scope: 'mcp:read mcp:write mcp:admin' });
      const hidden = await mcpToolsCall<any>('query_sql', query, { token: outsider.token, orgSlug: org.slug });
      expect(hidden.rows).toEqual([]);
    },
  );

  it('creates one audience and one owner grant across concurrent DM saves and replays without exposing receipts', async () => {
    const alice = await dmCaller();
    const saves = await Promise.all(Array.from({ length: 6 }, (_, i) => alice('save_memory', {
      content: `Concurrent private note ${i}`, semantic_type: 'observation', idempotency_key: `personal-note-${i}`,
    })));
    const resourceId = await personalResource();
    expect(saves.every(row => row.entity_ids.includes(resourceId))).toBe(true);
    const resources = await getTestDb()`SELECT id FROM entity_identities WHERE organization_id = ${org.id}
      AND namespace = ${PERSONAL_MEMORY_OWNER_NAMESPACE} AND identifier = ${linkedMember.id} AND deleted_at IS NULL`;
    expect(resources).toHaveLength(1);
    const grants = await getTestDb()`SELECT id FROM entity_relationships WHERE organization_id = ${org.id}
      AND to_entity_id = ${resourceId} AND deleted_at IS NULL`;
    expect(grants).toHaveLength(1);
    const replay = await alice('save_memory', { content: 'Concurrent private note 0', semantic_type: 'observation', idempotency_key: 'personal-note-0' });
    expect(replay.id).toBe(saves[0].id);
    expect(replay.created).toBe(false);

    const pat = await createTestPAT(linkedMember.id, org.id, { scope: 'mcp:read mcp:write' });
    const read = await mcpToolsCall<any>('query_sdk', { script: `export default async (_ctx, client) => await client.knowledge.read({content_ids:[${saves[0].id}]});` }, { token: pat.token, orgSlug: org.slug });
    expect(read.success).toBe(true);
    expect(read.return_value.content.map((row: { id: number }) => Number(row.id))).toContain(Number(saves[0].id));
    // An administrator has no personal-read bypass, including receipt replays.
    const outsider = await createTestPAT(owner.id, org.id, { scope: 'mcp:read mcp:write mcp:admin' });
    const hidden = await mcpToolsCall<any>('search_memory', { query: `memory ${saves[0].id}` }, { token: outsider.token, orgSlug: org.slug });
    expect((hidden.content ?? []).map((row: { id: number }) => Number(row.id))).not.toContain(Number(saves[0].id));
    await expect(mcpToolsCall('save_memory', { content: 'Concurrent private note 0', semantic_type: 'observation', idempotency_key: 'personal-note-0' },
      { token: outsider.token, orgSlug: org.slug })).rejects.toThrow();
  });

  it('preserves the private requirement when the owner replaces a memory from a non-chat client', async () => {
    const saved = await (await dmCaller())('save_memory', { content: 'Private original', semantic_type: 'observation' });
    const pat = await createTestPAT(linkedMember.id, org.id, { scope: 'mcp:read mcp:write' });
    const replacement = await mcpToolsCall<any>('save_memory', { content: 'Private replacement', semantic_type: 'observation', supersedes_event_id: saved.id },
      { token: pat.token, orgSlug: org.slug });
    expect(replacement.entity_ids).toContain(await personalResource());
    const outsider = await createTestPAT(owner.id, org.id, { scope: 'mcp:read mcp:write mcp:admin' });
    const hidden = await mcpToolsCall<any>('query_sql', { sql: `SELECT id FROM events WHERE id IN (${saved.id}, ${replacement.id})` }, { token: outsider.token, orgSlug: org.slug });
    expect(hidden.rows).toEqual([]);
    await expect(mcpToolsCall('save_memory', { content: 'Unauthorized replacement', semantic_type: 'observation', supersedes_event_id: replacement.id },
      { token: outsider.token, orgSlug: org.slug })).rejects.toThrow();
  });

  it('includes personal notes in owner entity counts and score listings while hiding them from other members', async () => {
    const saved = await (await dmCaller())('save_memory', { content: 'Private scored note', semantic_type: 'observation',
      metadata: { description: 'Private scored note' } });
    const resourceId = await personalResource();
    const connection = await createTestConnection({ organization_id: org.id, connector_key: 'slack',
      created_by: linkedMember.id, visibility: 'org' });
    await getTestDb()`UPDATE events SET connection_id = ${connection.id} WHERE id = ${saved.id}`;
    const metrics = { eventSets: { notes: { by: 'alias', field: "metadata->>'description'", against: 'aliases',
      where: "semantic_type='observation'" } }, measures: { note_count: { eventSet: 'notes', agg: 'count' } } };
    await getTestDb()`UPDATE entities SET metadata = ${getTestDb().json({ aliases: ['Private scored note'] })} WHERE id = ${resourceId}`;
    await getTestDb()`UPDATE entity_types SET metrics_config = ${getTestDb().json(metrics)}
      WHERE organization_id = ${org.id} AND slug = '$resource'`;
    for (const [userId, expectedCount] of [[linkedMember.id, 1], [owner.id, 0]] as const) {
      const pat = await createTestPAT(userId, org.id, { scope: 'mcp:read mcp:write' });
      const result = await mcpToolsCall<any>('query_sdk', { script: `export default async (_ctx, client) => ({
        listed: await client.entities.list({entity_type:'$resource'}),
        sorted: await client.entities.list({entity_type:'$resource',sort_by:'total_content'}),
        scored: await client.knowledge.read({entity_id:${resourceId},sort_by:'score'}),
        metric: await client.metrics.query({entity_type:'$resource',entity_id:${resourceId},measure:'note_count'}),
        series: await client.metrics.series({sql:'SELECT id FROM events WHERE id = ${saved.id}'})
      });` }, { token: pat.token, orgSlug: org.slug });
      expect(result.success, JSON.stringify(result)).toBe(true);
      for (const page of [result.return_value.listed, result.return_value.sorted]) {
        expect(Number(page.entities.find((entity: { id: number }) => Number(entity.id) === resourceId).total_content)).toBe(expectedCount);
      }
      expect(result.return_value.scored.content.map((row: { id: number }) => Number(row.id)))
        .toEqual(expectedCount ? [Number(saved.id)] : []);
      expect(Number(result.return_value.metric.rows[0]?.note_count ?? 0)).toBe(expectedCount);
      expect(result.return_value.series.rows.map((row: unknown[]) => Number(row[0])))
        .toEqual(expectedCount ? [Number(saved.id)] : []);
    }
  });

  it.each(['membership', 'resource', 'owner identity', 'workspace membership'] as const)('revoking %s denies reads and new writes without healing the audience', async (revocation) => {
    const alice = await dmCaller();
    const saved = await alice('save_memory', { content: 'Revocable private memory', semantic_type: 'observation' });
    const resourceId = await personalResource();
    if (revocation === 'membership') {
      await withAclEdgeWrite(getTestDb(), tx => tx`UPDATE entity_relationships SET deleted_at = now()
        WHERE organization_id = ${org.id} AND to_entity_id = ${resourceId}`.then(() => undefined));
    } else if (revocation === 'resource') {
      await getTestDb()`UPDATE entities SET deleted_at = now() WHERE id = ${resourceId}`;
    } else if (revocation === 'owner identity') {
      await getTestDb()`UPDATE entity_identities SET deleted_at = now()
        WHERE entity_id = ${resourceId} AND namespace = ${PERSONAL_MEMORY_OWNER_NAMESPACE}`;
    } else {
      await getTestDb()`DELETE FROM "member" WHERE "organizationId" = ${org.id} AND "userId" = ${linkedMember.id}`;
    }
    if (revocation === 'workspace membership') {
      expect((await openTurnSession(org.slug, await chatTurnGatewayMcpToken(org.id))).status).toBe(403);
    } else {
      const read = await alice('search_memory', { query: `memory ${saved.id}` });
      expect(read.content ?? []).toEqual([]);
      expect((await alice('save_memory', { content: 'New private note after revocation', semantic_type: 'observation' }, true)).isError).toBe(true);
    }
  });

  it('bounds the owner lookup when unrelated identity history grows', async () => {
    await (await dmCaller())('save_memory', { content: 'Private plan probe', semantic_type: 'observation' });
    const sql = getTestDb();
    const filler = await createTestEntity({ name: 'Identity plan filler', organization_id: org.id });
    await sql`INSERT INTO entity_identities
      (organization_id, entity_id, namespace, identifier, source_connector, deleted_at)
      SELECT ${org.id}, ${filler.id}, 'synthetic_plan_identity', 'identity-' || g, 'synthetic:plan',
        CASE WHEN g % 2 = 0 THEN now() ELSE NULL END
      FROM generate_series(1, 50000) g`;
    await sql.unsafe('ANALYZE entity_identities');
    const gate = compileResourceVisibility({ organizationId: org.id, principal: linkedMember.id,
      personalMemoryPrincipal: null }, 2, 'e');
    const plan = await sql.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) SELECT e.id FROM current_event_records e
      WHERE e.organization_id = $1 ${gate.sql}`, [org.id, ...gate.params]);
    const nodes: Record<string, any>[] = [];
    const walk = (node: Record<string, any>) => { nodes.push(node); for (const child of node.Plans ?? []) walk(child); };
    walk(plan[0]['QUERY PLAN'][0].Plan);
    const identityScans = nodes.filter(node => node['Relation Name'] === 'entity_identities');
    expect(identityScans.length).toBeGreaterThan(0);
    for (const node of identityScans) {
      const examined = (Number(node['Actual Rows'] ?? 0) + Number(node['Rows Removed by Filter'] ?? 0)) * Number(node['Actual Loops'] ?? 0);
      expect(examined, JSON.stringify(node)).toBeLessThan(1000);
    }
  });

  it('refuses unresolved group saves and DM guidance, including for an administrator', async () => {
    await getTestDb()`UPDATE "member" SET role = 'admin' WHERE "organizationId" = ${org.id} AND "userId" = ${linkedMember.id}`;
    const alice = await dmCaller();
    expect((await alice('save_memory', { content: 'Private guidance must not enter all prompts', semantic_type: 'guidance' }, true)).isError).toBe(true);
    const token = await chatTurnGatewayMcpToken(org.id, SENDER_PLATFORM_ID, { isDirect: false });
    const session = await openTurnSession(org.slug, token);
    const response = await callTool(org.slug, token, session.sessionId as string, 'save_memory', { content: 'Unresolved group capture', semantic_type: 'observation' });
    expect((await response.json()).result.isError).toBe(true);
    expect(await getTestDb()`SELECT id FROM events WHERE organization_id = ${org.id} AND semantic_type IN ('guidance', 'observation')`).toHaveLength(0);
    const privateNote = await alice('save_memory', { content: 'Restricted guidance source', semantic_type: 'observation' });
    const pat = await createTestPAT(linkedMember.id, org.id, { scope: 'mcp:read mcp:write mcp:admin' });
    await expect(mcpToolsCall('save_memory', { content: 'Do not publish private source as guidance', semantic_type: 'guidance', parent_event_id: privateNote.id },
      { token: pat.token, orgSlug: org.slug })).rejects.toThrow();
    expect(await getTestDb()`SELECT id FROM events WHERE organization_id = ${org.id} AND semantic_type = 'guidance'`).toHaveLength(0);
  });

  it('refuses connector and SDK attribution claims on the reserved owner namespace', async () => {
    const entity = await createTestEntity({ organization_id: org.id, name: 'Synthetic attempted audience' });
    await expect(applyEventAttributions({ connectorKey: 'synthetic-memory', orgId: org.id,
      items: [{ origin_type: 'test', metadata: { owner: linkedMember.id } }],
      rules: { test: [{ role: 'about', entityType: '$resource', autoCreate: true,
        identities: [{ namespace: PERSONAL_MEMORY_OWNER_NAMESPACE, eventPath: 'metadata.owner', primary: true }] }] },
    }, getTestDb())).rejects.toThrow();
    const alice = await dmCaller();
    const saved = await alice('save_memory', { content: 'Trusted audience despite forged metadata', semantic_type: 'observation',
      metadata: { personalMemoryPrincipal: owner.id, lobu_personal_memory_owner: owner.id, audience: entity.id } });
    expect(saved.entity_ids).toContain(await personalResource());
    expect(saved.entity_ids).not.toContain(entity.id);
  });

  it('denies a creator Automation and its managed worker access to personal memory while retaining workspace reads', async () => {
    await getTestDb()`UPDATE "member" SET role = 'admin' WHERE "organizationId" = ${org.id} AND "userId" = ${linkedMember.id}`;
    await getTestDb()`UPDATE agents SET owner_user_id = ${linkedMember.id} WHERE organization_id = ${org.id} AND id = ${AGENT_ID}`;
    const saved = await (await dmCaller())('save_memory', { content: 'Zephyr confidential creator memory', semantic_type: 'observation' });
    const pat = await createTestPAT(linkedMember.id, org.id, { scope: 'mcp:read mcp:write mcp:admin' });
    const publicNote = await mcpToolsCall<any>('save_memory', { content: 'Workspace note', semantic_type: 'observation' }, { token: pat.token, orgSlug: org.slug });
    expect(publicNote.entity_ids).not.toContain(await personalResource());
    const entity = await createTestEntity({ organization_id: org.id, name: 'Synthetic memory automation' });
    const created = await mcpToolsCall<any>('run_sdk', { script: `export default async (_ctx, client) => await client.automations.create({entity_id:${entity.id},slug:'personal-memory-probe',name:'Personal memory probe',prompt:'Read allowed context',managed_agent_id:'${AGENT_ID}',sources:[{name:'content',query:'SELECT * FROM events'}]});` }, { token: pat.token, orgSlug: org.slug });
    expect(created.success, JSON.stringify(created)).toBe(true);
    const automationId = Number(created.return_value.automation_id);
    const executed = await executeAutomationScript({
      compiledScript: `export default async (_ctx, client) => ({
        exact: await client.knowledge.read({content_ids:[${saved.id}]}),
        recall: await client.knowledge.search({query:'Zephyr confidential creator memory',include_connections:false}),
        rows: await client.query('SELECT id FROM events WHERE id IN (${saved.id},${publicNote.id})')
      });`,
      context: { window: { run_id: 1, automation_id: automationId, window_start: '2026-11-15T00:00:00Z', window_end: '2026-11-16T00:00:00Z' },
        automation: { id: automationId, slug: 'personal-memory-probe', name: 'Personal memory probe', version: 1 },
        organization_id: org.id, organization_slug: org.slug, entities: [], trigger_signals: [] }, env: {},
    });
    expect(executed.success, JSON.stringify(executed)).toBe(true);
    const value = executed.returnValue as any;
    expect(value.exact.content).toEqual([]);
    expect(value.recall.content ?? []).toEqual([]);
    expect(value.rows.map((row: { id: number }) => Number(row.id))).toEqual([Number(publicNote.id)]);
    const worker = mintGatewayMcpToken(generateWorkerToken(linkedMember.id, 'synthetic-automation', 'agent-turn:synthetic', {
      platform: 'api', channelId: 'synthetic-automation', source: 'automation-run', agentId: AGENT_ID, organizationId: org.id,
    })) as string;
    const session = await openTurnSession(org.slug, worker);
    expect(session.status).toBe(200);
    const response = await callTool(org.slug, worker, session.sessionId as string, 'query_sql', {
      sql: `SELECT id FROM events WHERE id IN (${saved.id},${publicNote.id})`,
    });
    const body = await response.json();
    expect(body.result.isError, JSON.stringify(body)).not.toBe(true);
    const rows = body.result.structuredContent ?? JSON.parse(body.result.content[0].text);
    expect(rows.rows.map((row: { id: number }) => Number(row.id))).toEqual([Number(publicNote.id)]);
  });

  it('retains source requirements as well as the private owner requirement', async () => {
    await getTestDb()`UPDATE "member" SET role = 'admin' WHERE "organizationId" = ${org.id} AND "userId" = ${linkedMember.id}`;
    const source = await createTestEntity({ organization_id: org.id, entity_type: '$resource', name: 'Synthetic source audience' });
    const [member] = await getTestDb()`SELECT entity_id FROM entity_identities WHERE organization_id = ${org.id}
      AND namespace = 'auth_user_id' AND identifier = ${linkedMember.id} AND source_connector = 'auth:signup' AND deleted_at IS NULL`;
    const typeId = await ensureRelationshipType({ organizationId: org.id, slug: 'member_of', name: 'Member of', description: 'Synthetic source grant', purpose: 'authorization' });
    const [grantId] = await withAclEdgeWrite(getTestDb(), tx => upsertEdges({ db: tx, organizationId: org.id, relationshipTypeId: typeId,
      pairs: [{ fromEntityId: Number(member.entity_id), toEntityId: source.id }], source: 'manual', createdBy: linkedMember.id, claimKey: 'manual', onConflict: 'ignore' }));
    const alice = await dmCaller();
    const saved = await alice('save_memory', { content: 'Source restricted private note', semantic_type: 'observation', entity_ids: [source.id] });
    expect(saved.entity_ids).toEqual(expect.arrayContaining([source.id, await personalResource()]));
    expect((await alice('search_memory', { query: `memory ${saved.id}` })).content.map((row: { id: number }) => Number(row.id))).toContain(Number(saved.id));
    await withAclEdgeWrite(getTestDb(), tx => tx`UPDATE entity_relationships SET deleted_at = now() WHERE id = ${grantId}`.then(() => undefined));
    expect((await alice('search_memory', { query: `memory ${saved.id}` })).content ?? []).toEqual([]);
  });

  it('does not promote a conflicting untrusted personal-owner identity', async () => {
    const entity = await createTestEntity({ organization_id: org.id, entity_type: '$resource', name: 'Synthetic untrusted claim' });
    await getTestDb()`INSERT INTO entity_identities (organization_id, entity_id, namespace, identifier, source_connector, scope_key)
      VALUES (${org.id}, ${entity.id}, ${PERSONAL_MEMORY_OWNER_NAMESPACE}, ${linkedMember.id}, 'connector:synthetic', NULL)`;
    const alice = await dmCaller();
    const result = await alice('save_memory', { content: 'Do not publish when audience cannot resolve', semantic_type: 'observation' }, true);
    expect(result.isError).toBe(true);
    expect(await getTestDb()`SELECT id FROM events WHERE organization_id = ${org.id} AND semantic_type = 'observation'`).toHaveLength(0);
    const [identity] = await getTestDb()`SELECT source_connector FROM entity_identities WHERE entity_id = ${entity.id}`;
    expect(identity.source_connector).toBe('connector:synthetic');
  });

  it('applies the DM audience through SDK saves and re-resolves it after client.org', async () => {
    const target = await createTestOrganization({ name: 'Synthetic target memory workspace' });
    await addUserToOrganization(linkedMember.id, target.id, 'member');
    await linkChatIdentityInGraph({ organizationId: target.id, userId: linkedMember.id, platform: 'slack', teamId: TEAM_ID, platformUserId: SENDER_PLATFORM_ID });
    const alice = await dmCaller();
    const result = await alice('run_sdk', { script: `export default async (_ctx, client) => {
      const home = await client.knowledge.save({content:'SDK private home note',semantic_type:'observation'});
      const other = await client.org('${target.slug}');
      const foreign = await other.knowledge.save({content:'SDK private foreign note',semantic_type:'observation'});
      return {home,foreign,rows:await other.query('SELECT id FROM events WHERE id = ' + foreign.id)};
    };` });
    expect(result.success, JSON.stringify(result)).toBe(true);
    const homeId = await personalResource();
    const [foreign] = await getTestDb()`SELECT entity_id FROM entity_identities WHERE organization_id = ${target.id}
      AND namespace = ${PERSONAL_MEMORY_OWNER_NAMESPACE} AND identifier = ${linkedMember.id} AND deleted_at IS NULL`;
    expect(Number(foreign.entity_id)).not.toBe(homeId);
    expect(result.return_value.home.entity_ids).toContain(homeId);
    expect(result.return_value.foreign.entity_ids).toContain(Number(foreign.entity_id));
    expect(result.return_value.foreign.entity_ids).not.toContain(homeId);
    expect(result.return_value.rows.map((row: { id: number }) => Number(row.id))).toContain(Number(result.return_value.foreign.id));
    await getTestDb()`DELETE FROM "member" WHERE "organizationId" = ${target.id} AND "userId" = ${linkedMember.id}`;
    const denied = await alice('query_sdk', { script: `export default async (_ctx, client) => (await client.org('${target.slug}')).knowledge.read({content_ids:[${result.return_value.foreign.id}]});` });
    expect(denied.success).toBe(false);
  });

  async function seedConnections() {
    await createTestConnection({
      organization_id: org.id, connector_key: 'github', display_name: 'Shared conn', visibility: 'org', created_by: owner.id,
    });
    await createTestConnection({
      organization_id: org.id, connector_key: 'github', display_name: 'Member private conn', visibility: 'private', created_by: linkedMember.id,
    });
    await createTestConnection({
      organization_id: org.id, connector_key: 'github', display_name: 'Owner private conn', visibility: 'private', created_by: owner.id,
    });
  }

  async function listedConnections(token: string): Promise<string> {
    const session = await openTurnSession(org.slug, token);
    expect(session.status).toBe(200);
    const response = await callTool(org.slug, token, session.sessionId as string, 'manage_connections', { action: 'list' });
    expect(response.status).toBe(200);
    return JSON.stringify(await response.json());
  }

  it("in a DM sees org-shared and the member's own private connections, not the owner's", async () => {
    await seedConnections();
    const text = await listedConnections(await chatTurnGatewayMcpToken(org.id, SENDER_PLATFORM_ID, { isDirect: true }));
    expect(text).toContain('Shared conn');
    expect(text).toContain('Member private conn');
    expect(text).not.toContain('Owner private conn');
  });

  it("in a group conversation acts with no user (org-shared only) and records the member as attribution", async () => {
    await seedConnections();
    const token = await chatTurnGatewayMcpToken(org.id, SENDER_PLATFORM_ID, { isDirect: false });
    const text = await listedConnections(token);
    expect(text).toContain('Shared conn');
    expect(text).not.toContain('Member private conn');
    expect(text).not.toContain('Owner private conn');

    // No user principal: the member rides the token as attribution only, which
    // the lane copies into sourceContext.memberUserId → run initiator_ref
    // (unit: __tests__/unit/run-initiator.test.ts).
    const claims = verifyWorkerToken(await mintTurnToken(chatMessage(org.id, SENDER_PLATFORM_ID, { isDirect: false }), 1));
    expect(claims).toMatchObject({ userId: SENDER_PLATFORM_ID, actorUserId: linkedMember.id, chatAccess: 'org_shared' });

    // Never owner/admin, even for a member whose own role would allow more.
    const session = await openTurnSession(org.slug, token);
    const admin = await callTool(org.slug, token, session.sessionId as string, 'manage_entity_schema', {
      action: 'create', slug: 'group_probe', name: 'Group probe',
    });
    expect(JSON.stringify(await admin.json())).toContain('requires admin or owner access');
  });

  it('refuses a group-conversation turn once the member behind it is removed', async () => {
    const token = await chatTurnGatewayMcpToken(org.id, SENDER_PLATFORM_ID, { isDirect: false });
    await getTestDb()`DELETE FROM "member" WHERE "organizationId" = ${org.id} AND "userId" = ${linkedMember.id}`;
    const session = await openTurnSession(org.slug, token);
    expect(session.status).toBe(403);
  });

  it('serves a vouched unlinked sender org-shared connections only, with an ordinary-member role', async () => {
    await seedConnections();
    const token = await chatTurnGatewayMcpToken(org.id, STRANGER_PLATFORM_ID, { isDirect: false, senderVouched: true });
    const claims = verifyWorkerToken(await mintTurnToken(
      chatMessage(org.id, STRANGER_PLATFORM_ID, { isDirect: false, senderVouched: true }), 1,
    ));
    expect(claims).toMatchObject({ userId: STRANGER_PLATFORM_ID, chatAccess: 'org_shared' });
    expect(claims?.actorUserId).toBeUndefined();

    const text = await listedConnections(token);
    expect(text).toContain('Shared conn');
    expect(text).not.toContain('Member private conn');
    expect(text).not.toContain('Owner private conn');

    // Never owner/admin: an admin-tier action is refused.
    const session = await openTurnSession(org.slug, token);
    const admin = await callTool(org.slug, token, session.sessionId as string, 'manage_entity_schema', {
      action: 'create', slug: 'vouched_probe', name: 'Vouched probe',
    });
    expect(JSON.stringify(await admin.json())).toContain('requires admin or owner access');
  });

  it('serves a public-org stranger exactly the anonymous public-read path', async () => {
    const publicOrg = await createTestOrganization({ name: 'Public Principal Org', visibility: 'public' });
    await createTestAgent({ organizationId: publicOrg.id, agentId: AGENT_ID, ownerUserId: owner.id });
    const claims = verifyWorkerToken(await mintTurnToken(chatMessage(publicOrg.id, STRANGER_PLATFORM_ID), 1));
    expect(claims?.chatAccess).toBe('public_visitor');

    const token = await chatTurnGatewayMcpToken(publicOrg.id, STRANGER_PLATFORM_ID, {});
    const session = await openTurnSession(publicOrg.slug, token);
    expect(session.status).toBe(200);
    const write = await callTool(publicOrg.slug, token, session.sessionId as string, 'save_memory', {
      content: 'Stranger note.', semantic_type: 'note', title: 'stranger note', metadata: {},
    });
    // The same refusal any anonymous public-workspace visitor gets for a write.
    expect(JSON.stringify(await write.json())).toContain('Authentication required');
    const read = await callTool(publicOrg.slug, token, session.sessionId as string, 'search_memory', { query: 'anything' });
    expect(read.status).toBe(200);
    expect(((await read.json()) as { result?: { isError?: boolean } }).result?.isError).not.toBe(true);
    const rows = await getTestDb()`SELECT 1 FROM events WHERE organization_id = ${publicOrg.id} AND title = 'stranger note'`;
    expect(rows).toHaveLength(0);
  });

  it('fails closed on a chat token minted without an access tier', async () => {
    const legacy = generateWorkerToken(SENDER_PLATFORM_ID, 'conv-legacy', 'agent-turn:legacy', {
      channelId: 'slack:C0PRINCIPAL', platform: 'slack', agentId: AGENT_ID, organizationId: org.id,
      actorUserId: linkedMember.id,
    });
    const refused = await openTurnSession(org.slug, mintGatewayMcpToken(legacy) as string);
    expect(refused.status).toBe(403);
  });

  it("is admitted or refused on the sender's membership, never the owner's role", async () => {
    // Demote the owner: the linked member's turn is unaffected.
    await getTestDb()`UPDATE member SET role = 'member' WHERE "organizationId" = ${org.id} AND "userId" = ${owner.id}`;
    const admitted = await openTurnSession(org.slug, await chatTurnGatewayMcpToken(org.id));
    expect(admitted.status).toBe(200);
  });

  it('refuses an unvouched stranger of a private org with a typed error instead of borrowing the owner', async () => {
    const claims = verifyWorkerToken(await mintTurnToken(chatMessage(org.id, STRANGER_PLATFORM_ID), 1));
    expect(claims?.userId).toBe(STRANGER_PLATFORM_ID);
    expect(claims?.actorUserId).toBeUndefined();
    expect(claims?.chatAccess).toBe('reply_only');

    const refused = await openTurnSession(org.slug, await chatTurnGatewayMcpToken(org.id, STRANGER_PLATFORM_ID));
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({
      error: 'insufficient_scope',
      error_description: 'Chat sender is not a linked member of this organization',
    });
  });

  it('refuses a sender linked only in ANOTHER organization', async () => {
    const otherOrg = await createTestOrganization({ name: 'Other Principal Org' });
    const outsider = await createTestUser({ email: 'chat-principal-outsider@example.test' });
    await addUserToOrganization(outsider.id, otherOrg.id, 'owner');
    await linkChatIdentityInGraph({
      organizationId: otherOrg.id,
      userId: outsider.id,
      platform: 'slack',
      teamId: TEAM_ID,
      platformUserId: STRANGER_PLATFORM_ID,
    });

    const claims = verifyWorkerToken(await mintTurnToken(chatMessage(org.id, STRANGER_PLATFORM_ID), 1));
    expect(claims?.actorUserId).toBeUndefined();
    const refused = await openTurnSession(org.slug, await chatTurnGatewayMcpToken(org.id, STRANGER_PLATFORM_ID));
    expect(refused.status).toBe(403);
  });

  it('refuses a minted actor whose membership was revoked before use', async () => {
    const token = await chatTurnGatewayMcpToken(org.id);
    await getTestDb()`DELETE FROM member WHERE "organizationId" = ${org.id} AND "userId" = ${linkedMember.id}`;

    const refused = await openTurnSession(org.slug, token);
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({
      error: 'insufficient_scope',
      error_description: 'Chat sender is not a linked member of this organization',
    });
  });

  describe('a question a signed-in member asks in web chat', () => {
    const webMessage = (author: string, personalReader = true) => ({
      userId: author, conversationId: `${AGENT_ID}_${author}_${org.id}_web`, messageId: `web-${author}`,
      channelId: `api_${author}`, teamId: 'api', agentId: AGENT_ID, organizationId: org.id, botId: 'lobu-api',
      platform: 'api', messageText: 'synthetic web message', agentOptions: {},
      platformMetadata: { source: 'direct-api', webActorUserId: author, ...(personalReader ? { webPersonalReader: true } : {}) },
    }) as Parameters<typeof chatTurnGatewayToken>[0];

    async function webTurn(author: string, personalReader = true) {
      const message = webMessage(author, personalReader);
      const token = await chatTurnGatewayToken(message);
      const session = await openTurnSession(org.slug, token);
      expect(session.status).toBe(200);
      const raw = async (name: string, args: Record<string, unknown>) =>
        (await callTool(org.slug, token, session.sessionId as string, name, args)).json();
      const call = async (name: string, args: Record<string, unknown>) => {
        const body = await raw(name, args);
        expect(body.result?.isError, JSON.stringify(body)).not.toBe(true);
        return body.result.structuredContent ?? JSON.parse(body.result.content[0].text);
      };
      return {
        raw,
        call,
        // Exactly what the memory plugin sends when a turn ends.
        capture: (question: string) => call('save_memory', {
          content: `User (verbatim): "${question}"`, semantic_type: 'observation',
          payload_data: { agent_id: message.agentId, conversation_id: message.conversationId },
        }),
      };
    }

    const recall = { query: 'Zephyr medical certificate', include_content: true, include_connections: false, include_public_catalogs: false };
    const ids = (result: { content?: { id: number }[] }) => (result.content ?? []).map((row) => Number(row.id));
    const readAs = async (userId: string) => {
      const pat = await createTestPAT(userId, org.id, { scope: 'mcp:read mcp:write mcp:admin' });
      return ids(await mcpToolsCall<any>('search_memory', recall, { token: pat.token, orgSlug: org.slug }));
    };

    it('is saved as theirs and hidden from the owner, other members and their web chats', async () => {
      const bob = await createTestUser({ email: 'web-memory-bob@example.test' });
      await addUserToOrganization(bob.id, org.id, 'member');
      const saved = await (await webTurn(linkedMember.id)).capture('Can I upload a Zephyr medical certificate?');
      const id = Number(saved.id);
      const [row] = await getTestDb()<{ created_by: string }>`SELECT created_by FROM events WHERE id = ${id}`;
      expect(row.created_by).toBe(linkedMember.id);
      expect(await readAs(linkedMember.id)).toContain(id);
      expect(await readAs(owner.id)).not.toContain(id);
      expect(await readAs(bob.id)).not.toContain(id);
      expect(ids(await (await webTurn(bob.id)).call('search_memory', recall))).not.toContain(id);
      expect(ids(await (await webTurn(owner.id)).call('search_memory', recall))).not.toContain(id);
    });

    it('comes back in their own later web chats, but not through a token acting as them', async () => {
      const id = Number((await (await webTurn(linkedMember.id)).capture('Where is the Zephyr medical certificate form?')).id);
      expect(ids(await (await webTurn(linkedMember.id)).call('search_memory', recall))).toContain(id);
      expect(ids(await (await webTurn(linkedMember.id, false)).call('search_memory', recall))).not.toContain(id);
      expect(await readAs(owner.id)).not.toContain(id);
    });

    for (const personalReader of [true, false]) {
      it(`uses their own access and role, never the agent owner's (${personalReader ? 'signed in' : 'token caller'})`, async () => {
        await seedConnections();
        const text = await listedConnections(await chatTurnGatewayToken(webMessage(linkedMember.id, personalReader)));
        expect(text).toContain('Shared conn');
        expect(text).toContain('Member private conn');
        expect(text).not.toContain('Owner private conn');
        const token = await chatTurnGatewayToken(webMessage(linkedMember.id, personalReader));
        const session = await openTurnSession(org.slug, token);
        const admin = await callTool(org.slug, token, session.sessionId as string, 'manage_entity_schema', {
          action: 'create', slug: 'web_probe', name: 'Web probe',
        });
        expect(JSON.stringify(await admin.json())).toContain('requires admin or owner access');
      });
    }

    it('keeps the agent owner for a turn nobody sent', async () => {
      await seedConnections();
      const message = webMessage(linkedMember.id);
      const text = await listedConnections(await chatTurnGatewayToken({ ...message, platformMetadata: { source: 'internal' } }));
      expect(text).toContain('Owner private conn');
    });

    it('leaves a note they ask the agent to save as workspace knowledge', async () => {
      const saved = await (await webTurn(linkedMember.id)).call('save_memory', {
        content: 'Zephyr medical certificate forms live in the front office.', semantic_type: 'observation',
      });
      expect(await readAs(owner.id)).toContain(Number(saved.id));
    });

    for (const personalReader of [true, false]) {
      it(`is refused once they have left the workspace, never answered as the owner (${personalReader ? 'signed in' : 'token or schedule'})`, async () => {
        const before = await chatTurnGatewayToken(webMessage(linkedMember.id, personalReader));
        await getTestDb()`DELETE FROM member WHERE "organizationId" = ${org.id} AND "userId" = ${linkedMember.id}`;
        const after = await chatTurnGatewayToken(webMessage(linkedMember.id, personalReader));
        for (const token of [before, after]) {
          const session = await openTurnSession(org.slug, token);
          expect(session.status).toBe(403);
          expect(session.body.error).toBe('insufficient_scope');
        }
      });
    }

    it('follows their current role on every call, not the role they had when they asked', async () => {
      const admin = await createTestUser({ email: 'web-demoted-admin@example.test' });
      await addUserToOrganization(admin.id, org.id, 'admin');
      const token = await chatTurnGatewayToken(webMessage(admin.id));
      const session = await openTurnSession(org.slug, token);
      const createType = async (slug: string) => JSON.stringify(await (await callTool(
        org.slug, token, session.sessionId as string, 'manage_entity_schema', { action: 'create', slug, name: slug },
      )).json());
      expect(await createType('probe_before')).not.toContain('requires admin or owner access');
      await getTestDb()`UPDATE member SET role = 'member' WHERE "organizationId" = ${org.id} AND "userId" = ${admin.id}`;
      expect(await createType('probe_after')).toContain('requires admin or owner access');
    });

    it('works only in the workspace the question was asked in', async () => {
      const other = await createTestOrganization({ name: 'Web Chat Other Org' });
      await addUserToOrganization(linkedMember.id, other.id, 'owner');
      const token = await chatTurnGatewayToken(webMessage(linkedMember.id));
      expect((await openTurnSession(org.slug, token)).status).toBe(200);
      const elsewhere = await openTurnSession(other.slug, token);
      expect(elsewhere.sessionId).toBeNull();
      expect([401, 403]).toContain(elsewhere.status);
    });

    describe('private connections', () => {
      // Explicit vectors keep recall deterministic without an embedding service.
      const ledgerVector = [1, ...Array(767).fill(0)];
      let admin: Awaited<ReturnType<typeof createTestUser>>;
      let seeded: Record<'shared' | 'member' | 'admin' | 'owner', { connectionId: number; eventId: number }>;

      beforeEach(async () => {
        admin = await createTestUser({ email: 'web-private-admin@example.test' });
        await addUserToOrganization(admin.id, org.id, 'admin');
        await createTestConnectorDefinition({ key: 'ledger-connector', name: 'Ledger', organization_id: org.id });
        const seed = async (name: string, createdBy: string, visibility: 'org' | 'private') => {
          const connection = await createTestConnection({
            organization_id: org.id, connector_key: 'ledger-connector', display_name: `${name} conn`, visibility, created_by: createdBy,
          });
          const event = await createTestEvent({
            organization_id: org.id, connection_id: connection.id, title: `Quokka ledger ${name}`, content: `Quokka ledger from the ${name} connection.`, embedding: ledgerVector,
            metadata: { agent_id: AGENT_ID }, // an agent's recall covers its own records
          });
          return { connectionId: Number(connection.id), eventId: Number(event.id) };
        };
        seeded = {
          shared: await seed('shared', owner.id, 'org'),
          member: await seed('member', linkedMember.id, 'private'),
          admin: await seed('admin', admin.id, 'private'),
          owner: await seed('owner', owner.id, 'private'),
        };
      });

      /** Which seeded connections one web turn reaches, through each way a tool can use one. */
      async function reach(turn: Awaited<ReturnType<typeof webTurn>>) {
        const names = Object.keys(seeded) as (keyof typeof seeded)[];
        const eventIds = names.map((name) => seeded[name].eventId);
        const byEvent = (rows: { id: number }[]) => names.filter((name) => rows.some((row) => Number(row.id) === seeded[name].eventId));
        const sql = await turn.call('query_sql', { sql: `SELECT id FROM events WHERE id IN (${eventIds.join(',')})`, title: 'Synthetic ledger' });
        const search = await turn.call('search_memory', {
          query: 'Quokka ledger', query_embedding: ledgerVector, include_content: true, include_connections: false, include_public_catalogs: false, content_limit: 20,
        });
        const run: string[] = [];
        for (const name of names) {
          const result = JSON.stringify(await turn.raw('manage_operations', {
            action: 'execute', connection_id: seeded[name].connectionId, operation_key: 'synthetic_probe', input: {},
          }));
          // Admitted calls stop at the made-up operation; a hidden connection is never looked up.
          if (result.includes('synthetic_probe')) run.push(name);
          else expect(result).toContain(OPERATION_TARGET_NOT_FOUND_ERROR);
        }
        return { sql: byEvent(sql.rows), search: byEvent(search.content ?? []), run };
      }
      const only = (...names: string[]) => ({ sql: names, search: names, run: names });

      for (const personalReader of [true, false]) {
        it(`serve only the person who made them, whatever their role (${personalReader ? 'signed in' : 'token caller'})`, async () => {
          expect(await reach(await webTurn(linkedMember.id, personalReader))).toEqual(only('shared', 'member'));
          expect(await reach(await webTurn(admin.id, personalReader))).toEqual(only('shared', 'admin'));
          expect(await reach(await webTurn(owner.id, personalReader))).toEqual(only('shared', 'owner'));
        });
      }

      it('reach colleagues as soon as they are shared, and stop as soon as they are not', async () => {
        const turn = await webTurn(linkedMember.id);
        const setVisibility = (visibility: string) =>
          getTestDb()`UPDATE connections SET visibility = ${visibility} WHERE id = ${seeded.owner.connectionId}`;
        expect(await reach(turn)).toEqual(only('shared', 'member'));
        await setVisibility('org');
        expect(await reach(turn)).toEqual(only('shared', 'member', 'owner'));
        await setVisibility('private');
        expect(await reach(turn)).toEqual(only('shared', 'member'));
      });
    });

    for (const scenario of ['a result', 'an error'] as const) {
      it(`keeps the record of what their tools looked up private to them (${scenario})`, async () => {
        const privateText = 'Zephyr private web lookup';
        const turn = await webTurn(linkedMember.id);
        await turn.raw('query_sql', {
          sql: scenario === 'a result' ? `SELECT id FROM events WHERE payload_text = '${privateText}'` : `SELECT "${privateText}" FROM events`,
          title: privateText,
        });
        const [audit] = await getTestDb()<{ id: number }>`SELECT id FROM events WHERE organization_id = ${org.id}
          AND origin_type = 'tool_invocation' AND payload_data->>'title' = ${privateText} ORDER BY id DESC LIMIT 1`;
        expect(audit).toBeTruthy();
        const query = { sql: `SELECT id, payload_data FROM events WHERE id = ${audit.id}`, title: 'Read one record' };
        expect(JSON.stringify((await turn.call('query_sql', query)).rows)).toContain(privateText);
        const ownerPat = await createTestPAT(owner.id, org.id, { scope: 'mcp:read mcp:write mcp:admin' });
        expect((await mcpToolsCall<any>('query_sql', query, { token: ownerPat.token, orgSlug: org.slug })).rows).toEqual([]);
        expect((await (await webTurn(owner.id)).call('query_sql', query)).rows).toEqual([]);
      });
    }

    it('selects a private model account only for the person the turn acts as', async () => {
      const own = verifyWorkerToken(await mintTurnToken(webMessage(linkedMember.id), 1));
      expect(providerUserIdFromClaims(own!)).toBe(linkedMember.id);
      // The conversation's user id is a routing key a caller may choose.
      const borrowed = verifyWorkerToken(await mintTurnToken({ ...webMessage(linkedMember.id), userId: owner.id }, 1));
      expect(providerUserIdFromClaims(borrowed!)).toBeUndefined();
    });
  });
});
