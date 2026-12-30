/**
 * Test Fixtures
 *
 * Factory functions for creating test data in the database.
 * Each function creates the necessary records and returns the relevant IDs.
 */

import type { RuntimeConnectorDefinition } from '@lobu/connector-sdk';
import { COMPILE_CONFIG_HASH } from '@lobu/connector-worker/compile';
import { chatUserIdentityFor } from '../../lobu/stores/chat-identity-sources';
import { serializeSigned } from 'hono/utils/cookie';
import { hashClientSecret } from '../../auth/oauth/clients';
import { NON_PUBLIC_OAUTH_SCOPES } from '../../auth/oauth/scopes';
import { slugify, type MessagePayload } from '@lobu/core';
import { upsertEntityApprovalPolicy, type EntityApprovalPolicyInput } from '../../authz/entity-policy';
import type { LoopPolicyHook } from '../../authz/policy-hooks';
import { randomBytes } from 'node:crypto';
import { generateSecureToken, hashToken } from '../../auth/oauth/utils';
import { pgBigintArray, pgTextArray } from '../../db/client';
import { ensureUniqueConnectionSlug } from '../../utils/connections';
import { getConfiguredEmbeddingModel } from '../../utils/embeddings';
import type { Env } from '../../index';
import type { AuthContext } from '../../tools/execute';
import type { ToolContext } from '../../tools/registry';
import { provisionMemberAndCoreIdentities } from '../../auth/subject-identities';
import { listCatalogConnectorDefinitions } from '../../utils/connector-catalog';
import { ensureRelationshipType, upsertEdges } from '../../utils/edge-writes';
import { readArrivalHorizon } from '../../utils/window-utils';
import { MANUAL_RELATIONSHIP_CLAIM_KEY } from '../../utils/relationship-claims';
import { withAclEdgeWrite } from '../../utils/relationship-validation';
import { getTestDb } from './test-db';

const TEST_AUTH_SECRET = 'test-auth-secret-for-testing-only';

/** The bindings a tool or route call runs with; a fresh object per suite. */
export function createTestEnv(): Env {
  return {
    ENVIRONMENT: 'test',
    DATABASE_URL: process.env.DATABASE_URL,
    JWT_SECRET: 'test-jwt-secret-for-testing-only',
    BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
    MAX_CONSECUTIVE_FAILURES: '3',
    RATE_LIMIT_ENABLED: 'false',
  };
}

// ============================================
// Organization Fixtures
// ============================================

export interface TestOrganization {
  id: string;
  name: string;
  slug: string;
}

export async function createTestOrganization(options?: {
  name?: string;
  slug?: string;
  description?: string | null;
  logo?: string | null;
  visibility?: 'public' | 'private';
}): Promise<TestOrganization> {
  const sql = getTestDb();
  const id = `org_${generateSecureToken(8)}`;
  const name = options?.name || `Test Org ${id.slice(4, 12)}`;
  const slug = options?.slug || `test-org-${id.slice(4, 12)}`;

  await sql`
    INSERT INTO "organization" (id, name, slug, description, logo, visibility, "createdAt")
    VALUES (
      ${id},
      ${name},
      ${slug},
      ${options?.description ?? null},
      ${options?.logo ?? null},
      ${options?.visibility ?? 'private'},
      NOW()
    )
  `;

  return { id, name, slug };
}

// ============================================
// User Fixtures
// ============================================

export interface TestUser {
  id: string;
  email: string;
  name: string;
  username: string;
}

interface TestAgent {
  agentId: string;
  organizationId: string;
  name: string;
}

export async function createTestUser(options?: {
  email?: string;
  name?: string;
  username?: string;
}): Promise<TestUser> {
  const sql = getTestDb();
  const id = `user_${generateSecureToken(8)}`;
  const email = options?.email || `${id.slice(5, 13)}@test.example.com`;
  const name = options?.name || `Test User ${id.slice(5, 13)}`;
  const baseUsername =
    options?.username ||
    email
      .split('@')[0]
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '-')
      .replace(/^-+|-+$/g, '');
  const username =
    baseUsername.length > 0
      ? `${baseUsername}-${id.slice(5, 9)}`
      : `user-${id.slice(5, 9)}`;

  await sql`
    INSERT INTO "user" (id, email, name, username, "emailVerified", "createdAt", "updatedAt")
    VALUES (${id}, ${email}, ${name}, ${username}, true, NOW(), NOW())
  `;

  return { id, email, name, username };
}

export async function addUserToOrganization(
  userId: string,
  organizationId: string,
  role: string = 'member',
): Promise<string> {
  const sql = getTestDb();
  const memberId = `member_${generateSecureToken(8)}`;

  await sql`
    INSERT INTO "member" (id, "userId", "organizationId", role, "createdAt")
    VALUES (${memberId}, ${userId}, ${organizationId}, ${role}, NOW())
  `;

  return memberId;
}

/**
 * A `ToolContext` for an org owner with full MCP scopes — the shape connector
 * admin-tool tests need to call `manageConnections` / `manageFeeds` as the
 * connection owner.
 */
export function ownerToolContext(
  organizationId: string,
  userId: string,
): ToolContext {
  return {
    organizationId,
    userId,
    memberRole: 'owner',
    agentId: null,
    isAuthenticated: true,
    clientId: null,
    scopes: ['mcp:read', 'mcp:write', 'mcp:admin'],
    tokenType: 'oauth',
    scopedToOrg: true,
    allowCrossOrg: false,
  } as ToolContext;
}

/** An org owner's `AuthContext` with full MCP scopes, as `executeTool` takes it. */
export function ownerAuthContext(
  organizationId: string,
  userId: string,
  overrides: Partial<AuthContext> = {}
): AuthContext {
  return {
    organizationId,
    tokenOrganizationId: organizationId,
    userId,
    memberRole: 'owner',
    agentId: null,
    requestedAgentId: null,
    isAuthenticated: true,
    clientId: null,
    scopes: ['mcp:read', 'mcp:write', 'mcp:admin'],
    tokenType: 'oauth',
    requestUrl: `http://localhost/api/${organizationId}`,
    baseUrl: '',
    scopedToOrg: true,
    allowCrossOrg: false,
    ...overrides,
  };
}

/** Mark an org as the user's personal workspace, as provisioning stores it. */
export async function markPersonalOrg(organizationId: string, userId: string): Promise<void> {
  await getTestDb()`
    UPDATE "organization"
    SET metadata = ${JSON.stringify({ personal_org_for_user_id: userId })}
    WHERE id = ${organizationId}
  `;
}

/** {@link ownerToolContext} for a named person, an agent, or an agent acting for a person. */
export function actorToolContext(
  organizationId: string,
  actor: { userId?: string | null; agentId?: string | null },
): ToolContext {
  return {
    ...ownerToolContext(organizationId, ''),
    userId: actor.userId ?? null,
    agentId: actor.agentId ?? null,
  };
}

/**
 * Seed an org with `user` as owner, returning both plus a ready owner
 * `ToolContext`. Collapses the org + user + membership + context boilerplate
 * that connector admin-tool tests otherwise repeat per case.
 */
export async function seedOwnerContext(opts?: {
  orgName?: string;
  userName?: string;
  visibility?: 'public' | 'private';
}): Promise<{ org: TestOrganization; user: TestUser; ctx: ToolContext }> {
  const org = await createTestOrganization({
    name: opts?.orgName ?? 'Test Org',
    ...(opts?.visibility ? { visibility: opts.visibility } : {}),
  });
  const user = await createTestUser({ name: opts?.userName ?? 'Test User' });
  await addUserToOrganization(user.id, org.id, 'owner');
  return { org, user, ctx: ownerToolContext(org.id, user.id) };
}

export async function createTestAgent(options: {
  organizationId: string;
  agentId?: string;
  name?: string;
  description?: string | null;
  ownerUserId?: string;
}): Promise<TestAgent> {
  const sql = getTestDb();
  const agentId =
    options.agentId ?? `agent-${randomBytes(8).toString('hex')}`;
  const name = options.name ?? `Test Agent ${agentId.slice(-4)}`;
  const ownerUserId = options.ownerUserId ?? `user_${generateSecureToken(8)}`;

  await sql`
    INSERT INTO agents (
      id,
      organization_id,
      name,
      description,
      owner_platform,
      owner_user_id,
      created_at,
      updated_at
    ) VALUES (
      ${agentId},
      ${options.organizationId},
      ${name},
      ${options.description ?? null},
      'lobu',
      ${ownerUserId},
      NOW(),
      NOW()
    )
  `;

  return { agentId, organizationId: options.organizationId, name };
}

// ============================================
// Chat connection fixtures
// ============================================

/**
 * Insert a workspace library skill and its subjects directly, skipping the
 * manage_skills writer and its policy, for tests that only read the library. `appliesTo` defaults to every
 * principal; pass agent ids to scope it.
 */
export async function createTestWorkspaceSkill(options: {
  organizationId: string;
  name: string;
  content?: string;
  description?: string;
  enabled?: boolean;
  sortOrder?: number;
  appliesTo?: Array<{ kind: 'agent' | 'app'; id: string | null }> | 'everyone';
}): Promise<{ id: string; name: string; content: string }> {
  const sql = getTestDb();
  const id = `skill-${randomBytes(8).toString('hex')}`;
  const content = options.content ?? `Follow the ${options.name} procedure.`;
  await sql`
    INSERT INTO workspace_skills (id, organization_id, name, description, content, enabled, sort_order)
    VALUES (${id}, ${options.organizationId}, ${options.name}, ${options.description ?? `The ${options.name} skill`},
            ${content}, ${options.enabled ?? true}, ${options.sortOrder ?? 0})
  `;
  const subjects = options.appliesTo ?? 'everyone';
  if (subjects === 'everyone') {
    await sql`
      INSERT INTO workspace_skill_subjects (skill_id, organization_id, principal_kind, principal_id)
      VALUES (${id}, ${options.organizationId}, NULL, NULL)
    `;
  } else {
    for (const subject of subjects) {
      await sql`
        INSERT INTO workspace_skill_subjects (skill_id, organization_id, principal_kind, principal_id)
        VALUES (${id}, ${options.organizationId}, ${subject.kind}, ${subject.id})
      `;
    }
  }
  return { id, name: options.name, content };
}

export function createTestLoopPolicy(
  organizationId: string,
  hook: LoopPolicyHook,
  input: Pick<EntityApprovalPolicyInput, 'principalKind' | 'principalId' | 'condition' | 'toolPatterns' | 'note'>,
) {
  return upsertEntityApprovalPolicy(organizationId, {
    ...input,
    resourceClass: 'connector_action',
    hook,
    kind: 'guardrail',
    effects: { execute: 'deny' },
  });
}

/**
 * Seed a chat connection directly into the unified `connections` table in the
 * folded shape the runtime reads (mirror of `upsertChatConnectionProjection` +
 * the Stage-1 backfill). Replaces the legacy `INSERT INTO agent_connections`
 * fixture now that `connections` is the sole source of truth.
 *
 * `id` is the runtime connection id; the slug is derived the same way the
 * projection does (`slackinst-` ids pass through, everything else gets the
 * `agentconn-` namespace). `settings` and `metadata` fold into
 * `config.{settings,chatMetadata}`; `metadata.teamId` lifts into the first-class
 * `external_tenant_id` column. Legacy status maps stopped/* → paused.
 */
export async function insertChatConnectionRow(opts: {
  id: string;
  organizationId: string;
  agentId?: string | null;
  platform: string;
  status?: 'active' | 'stopped' | 'error' | 'paused';
  config?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  credentialMode?: 'byo' | 'managed';
  /** Recorded owner (insert only); ungraphed chat channels are readable only by this user. */
  createdBy?: string;
}): Promise<void> {
  const sql = getTestDb();
  const slug = opts.id.startsWith('slackinst-')
    ? opts.id
    : `agentconn-${opts.id}`;
  const metadata = opts.metadata ?? {};
  const teamId =
    typeof metadata.teamId === 'string' && metadata.teamId.length > 0
      ? metadata.teamId
      : null;
  const teamName =
    typeof metadata.teamName === 'string' && metadata.teamName.length > 0
      ? metadata.teamName
      : null;
  const rawStatus = opts.status ?? 'active';
  const status =
    rawStatus === 'active'
      ? 'active'
      : rawStatus === 'error'
        ? 'error'
        : 'paused';
  const credentialMode =
    opts.credentialMode ??
    (opts.id.startsWith('slackinst-') ? 'managed' : 'byo');
  const foldedConfig = {
    ...(opts.config ?? {}),
    settings: opts.settings ?? {},
    chatMetadata: metadata,
  };

  await sql`
    INSERT INTO connections (
      organization_id, connector_key, external_tenant_id, agent_id, display_name,
      status, config, credential_mode, slug, visibility, created_by, created_at, updated_at
    ) VALUES (
      ${opts.organizationId}, ${opts.platform}, ${teamId}, ${opts.agentId ?? null},
      ${teamName ?? opts.platform}, ${status}, ${sql.json(foldedConfig)},
      ${credentialMode}, ${slug}, 'org', ${opts.createdBy ?? null}, NOW(), NOW()
    )
    ON CONFLICT (organization_id, slug) WHERE deleted_at IS NULL DO UPDATE SET
      connector_key = EXCLUDED.connector_key,
      external_tenant_id = EXCLUDED.external_tenant_id,
      agent_id = EXCLUDED.agent_id,
      display_name = EXCLUDED.display_name,
      status = EXCLUDED.status,
      config = EXCLUDED.config,
      credential_mode = EXCLUDED.credential_mode,
      updated_at = NOW()
  `;
}

// ============================================
// Entity Fixtures
// ============================================

interface TestEntity {
  id: number;
  name: string;
  entity_type: string;
  organization_id: string;
}

export async function createTestEntity(options: {
  name: string;
  /** Set when the name has no Latin letters or digits: those all derive an empty slug. */
  slug?: string;
  entity_type?: string;
  organization_id: string;
  parent_id?: number;
  domain?: string;
  created_by?: string;
}): Promise<TestEntity> {
  const sql = getTestDb();
  const slug = options.slug ?? slugify(options.name);
  const metadata = options.domain ? { domain: options.domain } : {};

  // Resolve created_by: use provided user ID or find any existing user in the org
  let createdBy = options.created_by;
  if (!createdBy) {
    const members = await sql`
      SELECT "userId" FROM "member" WHERE "organizationId" = ${options.organization_id} LIMIT 1
    `;
    if (members.length > 0) {
      createdBy = members[0].userId as string;
    } else {
      createdBy = 'test-seed-user';
      await sql`
        INSERT INTO "user" (id, name, email, username, "emailVerified", "createdAt", "updatedAt")
        VALUES (${createdBy}, 'Test Seed User', 'test-seed-user@example.com', 'test-seed-user', true, NOW(), NOW())
        ON CONFLICT (id) DO NOTHING
      `;
    }
  }

  // Tests routinely create entities in fresh orgs; ensure the requested type
  // exists so the FK (entities.entity_type_id) resolves without a separate seed.
  const entityTypeSlug = options.entity_type || 'brand';
  let typeRows = await sql<{ id: number }[]>`
    SELECT id FROM entity_types
    WHERE slug = ${entityTypeSlug}
      AND organization_id = ${options.organization_id}
      AND deleted_at IS NULL
    LIMIT 1
  `;
  if (typeRows.length === 0) {
    typeRows = await sql<{ id: number }[]>`
      INSERT INTO entity_types (organization_id, slug, name, created_at, updated_at)
      VALUES (${options.organization_id}, ${entityTypeSlug}, ${entityTypeSlug}, current_timestamp, current_timestamp)
      RETURNING id
    `;
  }
  const entityTypeId = typeRows[0].id;

  const [inserted] = await sql`
    INSERT INTO entities (
      name,
      slug,
      entity_type_id,
      organization_id,
      parent_id,
      metadata,
      created_by,
      created_at,
      updated_at
    ) VALUES (
      ${options.name},
      ${slug},
      ${entityTypeId},
      ${options.organization_id},
      ${options.parent_id || null},
      ${sql.json(metadata)},
      ${createdBy},
      NOW(), NOW()
    )
    RETURNING id
  `;

  return {
    id: Number(inserted.id),
    name: options.name,
    entity_type: options.entity_type || 'brand',
    organization_id: options.organization_id,
  };
}

/** An entity type that carries compiled entity rules. */
export async function createTestEntityTypeWithRules(
  organizationId: string, slug: string, rulesCompiled: string | null,
): Promise<void> {
  const sql = getTestDb();
  await sql`
    INSERT INTO entity_types (organization_id, slug, name, metadata_schema,
                              rules_compiled, created_at, updated_at)
    VALUES (${organizationId}, ${slug}, ${slug}, ${sql.json({ type: 'object' })},
            ${rulesCompiled}, current_timestamp, current_timestamp)
  `;
}

export async function readEntityMetadata(id: number): Promise<Record<string, unknown>> {
  const [{ metadata }] = await getTestDb()`SELECT metadata FROM entities WHERE id = ${id}`;
  return typeof metadata === 'string' ? JSON.parse(metadata) : metadata;
}

// ============================================
// OAuth Client Fixtures
// ============================================

export interface TestOAuthClient {
  client_id: string;
  client_secret: string; // Plaintext for testing
  redirect_uris: string[];
}

export async function createTestOAuthClient(options?: {
  redirect_uris?: string[];
  client_name?: string | null;
  grant_types?: string[];
  software_id?: string | null;
  software_version?: string | null;
  metadata?: Record<string, unknown>;
}): Promise<TestOAuthClient> {
  const sql = getTestDb();
  const client_id = `mcp_${generateSecureToken(16)}`;
  const client_secret = `secret_${generateSecureToken(32)}`;
  const redirect_uris = options?.redirect_uris || [
    'http://localhost:3000/callback',
  ];
  const grant_types = options?.grant_types || [
    'authorization_code',
    'refresh_token',
  ];
  const clientName =
    options && Object.hasOwn(options, 'client_name')
      ? (options.client_name ?? null)
      : 'Test Client';

  await sql`
    INSERT INTO oauth_clients (
      id, client_secret, redirect_uris, grant_types, response_types,
      token_endpoint_auth_method, client_name, software_id, software_version, metadata, created_at, updated_at
    ) VALUES (
      ${client_id},
      ${await hashClientSecret(client_secret)},
      ${pgTextArray(redirect_uris)}::text[],
      ${pgTextArray(grant_types)}::text[],
      ${pgTextArray(['code'])}::text[],
      'client_secret_post',
      ${clientName},
      ${options?.software_id ?? null},
      ${options?.software_version ?? null},
      ${sql.json((options?.metadata || {}) as Record<string, string>)},
      NOW(), NOW()
    )
  `;

  return { client_id, client_secret, redirect_uris };
}

// ============================================
// Token Fixtures
// ============================================

interface TestAccessToken {
  token: string;
  userId: string;
  organizationId: string;
}

export async function createTestAccessToken(
  userId: string,
  organizationId: string,
  clientId: string,
  options?: {
    expiresIn?: number; // seconds
    scope?: string;
    resource?: string | null;
    grantedOrganizationIds?: string[] | null;
    /** Defaults to the legacy NULL, or device_code when the scope requires it. */
    authorizationGrantType?: 'authorization_code' | 'device_code' | null;
  },
): Promise<TestAccessToken> {
  const sql = getTestDb();
  const token = generateSecureToken(32);
  const tokenHash = hashToken(token);
  const id = generateSecureToken(16);
  const expiresAt = new Date(Date.now() + (options?.expiresIn || 3600) * 1000);
  const scope = options?.scope || 'mcp:read mcp:write';
  // Only the device-code flow can mint private scopes — mirrored by the
  // oauth_tokens_private_scopes_require_device_grant check constraint.
  const requiresDeviceGrant = scope
    .split(/\s+/)
    .some((s) => (NON_PUBLIC_OAUTH_SCOPES as readonly string[]).includes(s));
  const grantType = options?.authorizationGrantType !== undefined
    ? options.authorizationGrantType
    : requiresDeviceGrant
      ? 'device_code'
      : null;

  const grantedOrganizationIds = options?.grantedOrganizationIds === undefined
    ? [organizationId]
    : options.grantedOrganizationIds;

  await sql`
    INSERT INTO oauth_tokens (
      id, token_type, token_hash, client_id, user_id, organization_id,
      granted_organization_ids, authorization_grant_type, scope, resource, expires_at, created_at
    ) VALUES (
      ${id}, 'access', ${tokenHash}, ${clientId}, ${userId}, ${organizationId},
      ${grantedOrganizationIds === null ? null : pgTextArray(grantedOrganizationIds)}::text[],
      ${grantType}, ${scope}, ${options?.resource ?? null}, ${expiresAt}, NOW()
    )
  `;

  return { token, userId, organizationId };
}

/** Account grants select from the grant set and have no default workspace. */
export async function createAccountAccessToken(
  userId: string,
  grantedOrganizationId: string,
  clientId: string,
  options?: Parameters<typeof createTestAccessToken>[3]
) {
  const credentials = await createTestAccessToken(userId, grantedOrganizationId, clientId, options);
  await getTestDb()`
    UPDATE oauth_tokens SET organization_id = NULL
    WHERE token_hash = ${hashToken(credentials.token)}
  `;
  return { token: credentials.token };
}

// ============================================
// Personal Access Token Fixtures
// ============================================

interface TestPAT {
  id: number;
  token: string;
  userId: string;
  organizationId: string;
}

/**
 * The stored `agent_turn` run a turn credential names, as the producer
 * publishes it. Mint the turn token with the returned id: a turn's writes
 * derive their idempotency key from this row and refuse a credential whose
 * run does not exist.
 */
export async function insertAgentTurnRun(message: Pick<MessagePayload, 'organizationId' | 'agentId' | 'conversationId' | 'messageId'>): Promise<number> {
  const sql = getTestDb();
  const [run] = await sql<{ id: number }>`
    INSERT INTO runs (organization_id, run_type, status, action_input, created_at)
    VALUES (${message.organizationId}, 'agent_turn', 'running', ${sql.json({
      turn: { agent_id: message.agentId, conversation_id: message.conversationId, message_id: message.messageId },
    })}, NOW())
    RETURNING id
  `;
  return Number(run!.id);
}

export async function createTestPAT(
  userId: string,
  organizationId: string,
  options?: { scope?: string; name?: string; workerId?: string | null },
): Promise<TestPAT> {
  const sql = getTestDb();
  const token = `owl_pat_${generateSecureToken(24)}`;
  const tokenHash = hashToken(token);
  const tokenPrefix = token.substring(0, 12);

  const [row] = await sql<{ id: number }[]>`
    INSERT INTO personal_access_tokens (
      token_hash, token_prefix, user_id, organization_id, name, scope, worker_id, created_at, updated_at
    ) VALUES (
      ${tokenHash}, ${tokenPrefix}, ${userId}, ${organizationId}, ${options?.name ?? 'Test PAT'}, ${options?.scope ?? null},
      ${options?.workerId ?? null}, NOW(), NOW()
    )
    RETURNING id
  `;

  return { id: Number(row.id), token, userId, organizationId };
}

/**
 * The PAT a paired device holds. A null `workerId` is the shape of every
 * credential that was not minted for one device, OAuth access tokens included.
 */
export const createWorkerBoundPat = (
  userId: string, organizationId: string, workerId: string | null, scope = 'device_worker:run',
) => createTestPAT(userId, organizationId, { scope, workerId });

// ============================================
// Connector Definition Fixtures
// ============================================

interface TestConnectorDefinition {
  key: string;
  name: string;
}

/**
 * A connector's persisted feed declarations, derived from its real definition
 * the way the install compiler persists them: handlers and the record
 * normalizer stay in code, `operations` is derived from them.
 */
export function declaredFeedsSchema(
  definition: RuntimeConnectorDefinition,
): Record<string, Record<string, unknown>> {
  const feeds = definition.feeds ?? {};
  return Object.fromEntries(
    Object.entries(feeds).map(([feedKey, feed]) => {
      const operations = [
        ...(typeof feed.sync === 'function' ? ['sync'] : []),
        ...(typeof feed.read === 'function' ? ['read'] : []),
      ];
      return [feedKey, { ...JSON.parse(JSON.stringify(feed)), operations }];
    }),
  );
}

/**
 * The trusted catalog's own auth method of `type` for a bundled connector. A
 * stored definition reads server env credentials only when it declares the
 * catalog's credential route, so fixtures that exercise env-backed app or OAuth
 * credentials spread this instead of restating the env-var names.
 */
export async function catalogAuthMethod(
  connectorKey: string,
  type: 'oauth' | 'app_installation'
): Promise<Record<string, unknown>> {
  const definition = (await listCatalogConnectorDefinitions()).find(
    (candidate) => candidate.key === connectorKey
  );
  const methods = (definition?.auth_schema as { methods?: Array<Record<string, unknown>> } | null)
    ?.methods;
  const method = methods?.find((candidate) => candidate.type === type);
  if (!method) throw new Error(`catalog connector '${connectorKey}' declares no ${type} method`);
  return method;
}

export async function createTestConnectorDefinition(options: {
  key: string;
  name: string;
  version?: string;
  feeds_schema?: Record<string, Record<string, unknown>>;
  auth_schema?: Record<string, unknown>;
  automation_events?: Array<Record<string, unknown>>;
  actions_schema?: Record<string, unknown>;
  supports_execute?: boolean;
  organization_id?: string | null;
}): Promise<TestConnectorDefinition> {
  const sql = getTestDb();
  const version = options.version ?? '1.0.0';
  // The fixture runtime below implements sync for every declared feed. Mirror
  // the compiler's handler-derived metadata so test definitions cannot claim
  // fewer capabilities than the runtime they install. Preserve explicit
  // operations (including []) for capability-validation tests.
  const feedsSchema = Object.fromEntries(
    Object.entries(options.feeds_schema ?? { default: {} }).map(
      ([feedKey, rawDefinition]) => {
        const definition =
          rawDefinition && typeof rawDefinition === 'object'
            ? rawDefinition
            : {};
        return [
          feedKey,
          {
            ...definition,
            operations: Array.isArray(definition.operations)
              ? definition.operations
              : ['sync'],
          },
        ];
      },
    ),
  );

  await sql`
    INSERT INTO connector_definitions (
      key, name, version, feeds_schema, auth_schema, automation_events,
      actions_schema, supports_execute, organization_id,
      status, created_at, updated_at
    ) VALUES (
      ${options.key},
      ${options.name},
      ${version},
      ${sql.json(feedsSchema)},
      ${sql.json(options.auth_schema ?? {})},
      ${options.automation_events ? sql.json(options.automation_events) : null},
      ${options.actions_schema ? sql.json(options.actions_schema) : null},
      ${options.supports_execute ?? null},
      ${options.organization_id ?? null},
      'active',
      NOW(), NOW()
    )
  `;

  // Also insert a connector_versions row so trigger_feed / createSyncRun can
  // find compiled code. Stamped with the current compile-config fingerprint,
  // exactly like the real install paths — an unstamped artifact is treated as
  // stale by resolveConnectorCode and refused.
  await sql`
    INSERT INTO connector_versions (
      connector_key, version, compiled_code, compile_config_hash, created_at
    ) VALUES (
      ${options.key},
      ${version},
      ${'module.exports = { sync: async () => ({ items: [] }) }'},
      ${COMPILE_CONFIG_HASH},
      NOW()
    )
    ON CONFLICT DO NOTHING
  `;

  return { key: options.key, name: options.name };
}

// ============================================
// Connection Fixtures
// ============================================

interface TestConnection {
  id: number;
  connector_key: string;
  status: string;
}

export async function createTestConnection(options: {
  organization_id: string;
  connector_key: string;
  entity_ids?: number[];
  status?: string;
  display_name?: string;
  slug?: string;
  created_by?: string;
  visibility?: 'org' | 'private';
  /** Persisted into the connection `config` JSONB (e.g. `{ managedBy: { org } }`). */
  config?: Record<string, unknown>;
  /**
   * Whether to create the default feed (true = the historical semantics). Pass
   * `false` for consent-only / managed-grant connections, which must have no
   * feeds.
   */
  createDefaultFeed?: boolean;
}): Promise<TestConnection> {
  const sql = getTestDb();

  const displayName =
    options.display_name ?? `Test Connection ${options.connector_key}`;
  const slug = await ensureUniqueConnectionSlug({
    organizationId: options.organization_id,
    connectorKey: options.connector_key,
    explicitSlug: options.slug,
    displayName,
  });

  const entityIdsLiteral = options.entity_ids
    ? pgBigintArray(options.entity_ids)
    : null;
  const [inserted] = await sql`
    INSERT INTO connections (
      organization_id, connector_key, slug, display_name, status,
      created_by, visibility, config, created_at, updated_at
    ) VALUES (
      ${options.organization_id},
      ${options.connector_key},
      ${slug},
      ${displayName},
      ${options.status ?? 'active'},
      ${options.created_by ?? null},
      ${options.visibility ?? 'org'},
      ${options.config ? sql.json(options.config as Record<string, string>) : null},
      NOW(), NOW()
    )
    RETURNING id, connector_key, status
  `;

  if (options.createDefaultFeed !== false) {
    await sql`
      INSERT INTO feeds (
        organization_id, connection_id, feed_key, status, entity_ids, created_at, updated_at
      ) VALUES (
        ${options.organization_id},
        ${inserted.id},
        'default',
        ${options.status ?? 'active'},
        ${entityIdsLiteral}::bigint[],
        NOW(),
        NOW()
      )
    `;
  }

  return {
    id: Number(inserted.id),
    connector_key: String(inserted.connector_key),
    status: String(inserted.status),
  };
}

// ============================================
// Event Fixtures
// ============================================

interface TestEvent {
  id: number;
  origin_id: string;
}

/**
 * A `created_at` that an Automation window opened now is sure to reach. A window
 * stops at the oldest open transaction, so a row stored after one that an earlier
 * suite left open drops out of it. No test keeps a transaction open this long.
 */
export function settledArrival(): Date {
  return new Date(Date.now() - 30 * 60_000);
}

/**
 * Wait until a window opened now reaches everything stored so far. For rows that
 * must arrive after an earlier window, which {@link settledArrival} would not.
 */
export async function arrivalsSettled(): Promise<void> {
  const sql = getTestDb();
  const [{ stored_by }] = await sql<{ stored_by: Date }[]>`SELECT clock_timestamp() AS stored_by`;
  while ((await readArrivalHorizon(sql)) <= new Date(stored_by)) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export async function createTestEvent(options: {
  entity_id?: number;
  connection_id?: number;
  feed_id?: number;
  feed_key?: string;
  automation_id?: number;
  automation_version_id?: number;
  title?: string;
  content: string;
  occurred_at?: Date;
  /**
   * When Lobu stored the row — the axis Automation windows run on.
   *
   * Defaults to `NOW()`, which the suite's collapsed arrival settle window
   * (see `vitest.config.ts`) makes claimable once no older transaction is open.
   * Use {@link settledArrival} for a row the next window must hold. Set another
   * time to simulate a late arrival, or to exercise the settle window itself.
   */
  created_at?: Date;
  origin_id?: string;
  /** Source-native item type. Server writers stamp it; `save_content` never
   *  does, so it distinguishes a platform row from a member-saved one. */
  origin_type?: string;
  embedding?: number[];
  /** Model stamp for the embedding. Defaults to the configured model (mirrors
   *  real ingestion, which always stamps); set null to simulate a legacy row. */
  embedding_model?: string | null;
  semantic_type?: string;
  connector_key?: string;
  entity_ids?: number[];
  organization_id?: string;
  metadata?: Record<string, unknown>;
}): Promise<TestEvent> {
  const sql = getTestDb();
  const originId = options.origin_id ?? `test-event-${generateSecureToken(8)}`;
  const resolvedEntityIds =
    options.entity_ids ??
    (options.entity_id != null ? [options.entity_id] : []);
  const entityIdsLiteral = pgBigintArray(resolvedEntityIds);

  // Resolve organization_id from the first entity if not provided
  let organizationId = options.organization_id ?? null;
  if (!organizationId && resolvedEntityIds.length > 0) {
    const entityRow =
      await sql`SELECT organization_id FROM entities WHERE id = ${resolvedEntityIds[0]}`;
    if (entityRow.length > 0)
      organizationId = entityRow[0].organization_id as string;
  }

  let inserted: { id: number | string; origin_id: string };
  [inserted] = await sql`
    INSERT INTO events (
      entity_ids, connection_id, feed_id, feed_key, automation_id, automation_version_id, origin_id,
      origin_type, title, payload_type, payload_text, occurred_at, semantic_type,
      connector_key, metadata,
      organization_id, created_at
    ) VALUES (
      ${entityIdsLiteral}::bigint[],
      ${options.connection_id ?? null},
      ${options.feed_id ?? null},
      ${options.feed_key ?? null},
      ${options.automation_id ?? null},
      ${options.automation_version_id ?? null},
      ${originId},
      ${options.origin_type ?? null},
      ${options.title ?? null},
      'text',
      ${options.content},
      ${options.occurred_at ?? new Date()},
      ${options.semantic_type ?? 'content'},
      ${options.connector_key ?? 'test.connector'},
      ${sql.json((options.metadata ?? {}) as Record<string, string>)},
      ${organizationId},
      ${options.created_at ?? sql`NOW()`}
    )
    RETURNING id, origin_id
  `;

  if (options.embedding) {
    // Stamp the configured model by default so vector-scoped search (which only
    // compares same-model rows) sees these fixtures; pass embedding_model: null
    // to deliberately simulate a legacy unstamped row.
    const stamp =
      options.embedding_model === undefined
        ? getConfiguredEmbeddingModel()
        : options.embedding_model;
    await sql`
      INSERT INTO event_embeddings (event_id, embedding, embedding_model)
      VALUES (${inserted.id}, ${JSON.stringify(options.embedding)}::vector, ${stamp})
    `;
  }

  return {
    id: Number(inserted.id),
    origin_id: String(inserted.origin_id),
  };
}

// ============================================
// Session Fixtures (for requireAuth-protected endpoints)
// ============================================

interface TestSession {
  sessionId: string;
  token: string;
  userId: string;
  cookieHeader: string;
}

export async function createTestSession(userId: string): Promise<TestSession> {
  const sql = getTestDb();
  const sessionId = `session_${generateSecureToken(16)}`;
  const token = generateSecureToken(32);
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days
  const signedCookie = await serializeSigned(
    'better-auth.session_token',
    token,
    TEST_AUTH_SECRET,
    {
    httpOnly: true,
    path: '/',
    sameSite: 'Lax',
    },
  );

  await sql`
    INSERT INTO "session" (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
    VALUES (${sessionId}, ${token}, ${userId}, ${expiresAt}, NOW(), NOW())
  `;

  return {
    sessionId,
    token,
    userId,
    cookieHeader: signedCookie.split(';', 1)[0] || '',
  };
}

// ============================================
// Device Code Fixtures
// ============================================

interface TestDeviceCode {
  deviceCode: string;
  userCode: string;
  clientId: string;
}

export async function createTestDeviceCode(
  clientId: string,
  options?: {
    scope?: string;
    resource?: string;
  },
): Promise<TestDeviceCode> {
  const sql = getTestDb();
  const deviceCode = `dc_${generateSecureToken(16)}`;
  const userCode =
    `${generateSecureToken(2).toUpperCase()}-${generateSecureToken(2).toUpperCase()}`.slice(
      0,
      9,
    );
  const expiresAt = new Date(Date.now() + 600 * 1000); // 10 min

  await sql`
    INSERT INTO oauth_device_codes (
      device_code, user_code, client_id,
      scope, resource, status, poll_interval, expires_at
    ) VALUES (
      ${deviceCode}, ${userCode}, ${clientId},
      ${options?.scope ?? 'mcp:read mcp:write'}, ${options?.resource ?? null},
      'pending', 5, ${expiresAt}
    )
  `;

  return { deviceCode, userCode, clientId };
}

// ============================================
// Automation result fixture
// ============================================

/** Create or complete the run that owns an Automation result. */
export async function createAutomationResultRun(options: {
  automationId: number;
  organizationId: string;
  windowStart: Date | string;
  windowEnd: Date | string;
  extractedData?: Record<string, unknown>;
  contentAnalyzed?: number;
  versionId?: number | null;
  runId?: number | null;
  createdBy?: string | null;
  createdAt?: Date | string | null;
  entityIds?: number[];
  clientId?: string | null;
  modelUsed?: string | null;
  runMetadata?: Record<string, unknown> | null;
}): Promise<number> {
  const sql = getTestDb();
  const windowStartIso = new Date(options.windowStart as string).toISOString();
  const windowEndIso = new Date(options.windowEnd as string).toISOString();
  const approvedInput = {
    window_start: windowStartIso,
    window_end: windowEndIso,
    version_id: options.versionId ?? null,
  };
  const runMetadata = {
    ...(options.runMetadata ?? {}),
    content_analyzed: options.contentAnalyzed ?? 0,
    ...(options.clientId ? { client_id: options.clientId } : {}),
  };
  if (options.runId != null) {
    const [row] = await sql`
      UPDATE runs
      SET status = 'completed',
          outcome = 'scoreable',
          action_output = ${sql.json(options.extractedData ?? {})},
          approved_input = COALESCE(approved_input, '{}'::jsonb) || ${sql.json(approvedInput)}::jsonb,
          model_used = COALESCE(${options.modelUsed ?? null}, model_used),
          run_metadata = COALESCE(run_metadata, '{}'::jsonb) || ${sql.json(runMetadata)}::jsonb,
          completed_at = ${options.createdAt != null ? new Date(options.createdAt as string) : new Date(windowEndIso)}
      WHERE id = ${options.runId}
      RETURNING id
    `;
    if (!row) throw new Error(`Automation run ${options.runId} not found`);
    return Number(row.id);
  }

  const [row] = await sql`
    INSERT INTO runs (
      organization_id, run_type, automation_id, status, outcome,
      action_output, approved_input, model_used, run_metadata,
      created_by_user_id, created_at, completed_at
    ) VALUES (
      ${options.organizationId}, 'automation', ${options.automationId}, 'completed', 'scoreable',
      ${sql.json(options.extractedData ?? {})}, ${sql.json(approvedInput)},
      ${options.modelUsed ?? null}, ${sql.json(runMetadata)}, ${options.createdBy ?? null},
      ${options.createdAt != null ? new Date(options.createdAt as string) : new Date(windowEndIso)},
      ${options.createdAt != null ? new Date(options.createdAt as string) : new Date(windowEndIso)}
    )
    RETURNING id
  `;
  return Number(row.id);
}

/**
 * Link a chat-platform user to a Lobu user the way production does: provision
 * the user's `$member` in the org (which writes the `auth_user_id` identity)
 * and stamp that platform's sender identity onto it, keyed exactly the way the
 * product keys it — through the platform's own `ChatUserIdentity`. Generic on
 * purpose: Slack scopes by team, Google Chat does not, and the descriptor owns
 * that difference so fixtures never re-encode it.
 *
 * This replaces seeding the old `chat_user_identities` table. Going through the
 * real provisioning call matters — the resolver joins the chat namespace to
 * `auth_user_id` with `source_connector = 'auth:signup'`, so a hand-rolled
 * INSERT that skipped that would pass while production failed.
 */
export async function linkChatIdentityInGraph(opts: {
  organizationId: string;
  userId: string;
  platform: string;
  teamId?: string;
  platformUserId: string;
}): Promise<void> {
  const sql = getTestDb();
  const users = await sql<{ email: string | null }>`
    SELECT email FROM "user" WHERE id = ${opts.userId} LIMIT 1
  `;
  const email = users[0]?.email;
  if (!email) throw new Error(`no user row for ${opts.userId}`);

  const { memberEntityId } = await provisionMemberAndCoreIdentities(
    opts.organizationId,
    { userId: opts.userId, email },
  );

  const identity = chatUserIdentityFor(opts.platform);
  if (!identity) {
    throw new Error(`no chat identity descriptor for platform ${opts.platform}`);
  }
  const identifier = identity.buildUserKey(opts.teamId, opts.platformUserId);
  if (!identifier) {
    throw new Error(
      `unnormalizable ${opts.platform} identity: ${opts.teamId}/${opts.platformUserId}`,
    );
  }
  await sql`
    INSERT INTO entity_identities (
      organization_id, entity_id, namespace, identifier, source_connector
    ) VALUES (
      ${opts.organizationId}, ${memberEntityId}, ${identity.namespace}, ${identifier}, 'auth:signup'
    )
    ON CONFLICT (organization_id, namespace, identifier, COALESCE(scope_key, '')) WHERE deleted_at IS NULL
    DO NOTHING
  `;
}

/** Deny one agent (every agent when `agentId` is null) reads of records of a type. */
export async function denyAgentRecordRead(
  organizationId: string, agentId: string | null, entityTypeSlug: string,
): Promise<void> {
  await upsertEntityApprovalPolicy(organizationId, {
    resourceClass: 'entity', principalKind: 'agent', principalId: agentId, entityTypeSlug, effects: { read: 'deny' },
  });
}

/** Make a user the verified member who holds a restricted `$resource`. */
export async function grantTestResource(opts: {
  organizationId: string;
  userId: string;
  resourceId: number;
}): Promise<void> {
  const sql = getTestDb();
  // A second grant to the same user joins their existing member record.
  const [known] = await sql<{ entity_id: number }>`
    SELECT entity_id FROM entity_identities
    WHERE organization_id = ${opts.organizationId} AND namespace = 'auth_user_id'
      AND identifier = ${opts.userId} AND deleted_at IS NULL
  `;
  const memberId = known ? Number(known.entity_id) : (await createTestEntity({
    name: `Resource holder ${opts.userId}`, entity_type: '$member', organization_id: opts.organizationId, created_by: opts.userId,
  })).id;
  if (!known) await sql`
    INSERT INTO entity_identities (organization_id, entity_id, namespace, identifier, source_connector)
    VALUES (${opts.organizationId}, ${memberId}, 'auth_user_id', ${opts.userId}, 'auth:signup')
  `;
  const relationshipTypeId = await ensureRelationshipType({
    organizationId: opts.organizationId, slug: 'member_of', name: 'Member of',
    description: 'Access resource membership', purpose: 'authorization',
  });
  await withAclEdgeWrite(sql, (tx) =>
    upsertEdges({
      db: tx, organizationId: opts.organizationId, relationshipTypeId,
      pairs: [{ fromEntityId: memberId, toEntityId: opts.resourceId }],
      source: 'manual', confidence: 1, createdBy: opts.userId,
      claimKey: MANUAL_RELATIONSHIP_CLAIM_KEY, onConflict: 'ignore',
    })
  );
}
