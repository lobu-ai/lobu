/**
 * Setting up a workspace's company sign-in, and requiring it.
 *
 * Better Auth's SSO plugin stores the provider and checks the DNS record. The
 * hooks here run first: they decide who may change it, accept only the settings
 * Lobu supports, and look up the provider's endpoints themselves so that none
 * of them can point into a private network.
 */

import {
  computeDiscoveryUrl,
  DiscoveryError,
  fetchDiscoveryDocument,
  normalizeDiscoveryUrls,
  selectTokenEndpointAuthMethod,
  type SSOOptions,
  validateDiscoveryDocument,
} from '@better-auth/sso';
import { defineRequestState } from '@better-auth/core/context';
import { isPublicRoutableHost } from '@better-auth/core/utils/host';
import { APIError, type BetterAuthPlugin } from 'better-auth';
import { createAuthEndpoint, createAuthMiddleware, isAPIError } from 'better-auth/api';
import { z } from 'zod';
import { type DbClient, getDb, pgTextArray } from '../../db/client';
import { insertWorkspaceChangeEventInTransaction, recordWorkspaceChangeEvent } from '../../utils/insert-event';
import { organizationLiveSql } from '../../workspace/deletion-state';
import { getMembershipRole } from '../../workspace/multi-tenant';
import { OAuthClientsStore } from '../oauth/clients';
import { isTokenDerivedSession, TOKEN_DERIVED_SESSION_USER_AGENT } from '../oauth/scopes';
import type { RequestSession } from '../organization-delete';
import { type AuditedAccessToken, recordAccessTokenEvent } from '../tokens';
import { ssoProviderIdOf, workspaceOfSsoProvider } from './access';
import { emailDomain } from './login';

const REGISTER_PATH = '/sso/register';
const UPDATE_PATH = '/sso/update-provider';
const DELETE_PATH = '/sso/delete-provider';
const VERIFY_PATH = '/sso/verify-domain';
const SIGN_IN_PATH = '/sign-in/sso';
const REQUIRE_PATH = '/sso/set-required';
const READ_PATH = '/sso/get-provider';
const MANAGED_PATHS = new Set([
  REGISTER_PATH, UPDATE_PATH, DELETE_PATH, VERIFY_PATH,
  READ_PATH, '/sso/request-domain-verification',
]);

/** Endpoints of the plugin that Lobu does not offer. */
export const DISABLED_SSO_PATHS = ['/sso/callback', '/sso/providers'];
const SINGLE_LOGOUT_PREFIXES = ['/sso/saml2/sp/slo/', '/sso/saml2/logout/'];

const text = z.string().trim().min(1).max(2048);
const secret = z.string().trim().min(1).max(4096);
const certificate = z.string().trim().min(1).max(20_000);
const publicUrl = text.refine(isPublicHttpsUrl, 'Must be a public https:// address');
const domain = z.string().trim().toLowerCase().max(253).refine(
  (value) => isPublicHttpsUrl(`https://${value}`) && new URL(`https://${value}`).hostname === value && value.includes('.'),
  'Must be a domain such as example.com',
);
/** Which claim or attribute holds what, for providers with names of their own. */
const oidcMapping = z.strictObject({ email: text, name: text }).partial();
const samlMapping = z.strictObject({ email: text, name: text, firstName: text, lastName: text }).partial();

const registerBody = z.union([
  z.strictObject({
    organizationId: text,
    domain,
    issuer: publicUrl,
    oidcConfig: z.strictObject({ clientId: text, clientSecret: secret, mapping: oidcMapping.optional() }),
  }),
  z.strictObject({
    organizationId: text,
    domain,
    samlConfig: z.strictObject({
      entryPoint: publicUrl,
      cert: z.union([certificate, z.array(certificate).min(1).max(5)]),
      idpMetadata: z.strictObject({ entityID: text }),
      mapping: samlMapping.optional(),
    }),
  }),
]);

const updateBody = z.strictObject({
  providerId: text,
  domain: domain.optional(),
  oidcConfig: z.strictObject({ clientId: text.optional(), clientSecret: secret.optional(), mapping: oidcMapping.optional() }).optional(),
  samlConfig: z.strictObject({
    entryPoint: publicUrl.optional(),
    cert: z.union([certificate, z.array(certificate).min(1).max(5)]).optional(),
    mapping: samlMapping.optional(),
  }).optional(),
});

const signInBody = z.strictObject({
  email: z.string().trim().toLowerCase().max(320).optional(),
  organizationSlug: text.optional(),
  callbackURL: text,
  errorCallbackURL: text.optional(),
});

function isPublicHttpsUrl(value: string): boolean {
  const url = URL.canParse(value) ? new URL(value) : null;
  return url?.protocol === 'https:' && !url.username && !url.password && isPublicRoutableHost(url.hostname);
}

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  throw new APIError('BAD_REQUEST', { code: 'INVALID_SSO_SETTINGS', message: z.prettifyError(result.error) });
}

/** The provider's endpoints, from its own discovery document. */
async function discoverEndpoints(issuer: string) {
  try {
    const discoveryEndpoint = computeDiscoveryUrl(issuer);
    const document = await fetchDiscoveryDocument(discoveryEndpoint);
    validateDiscoveryDocument(document, issuer);
    const endpoints = normalizeDiscoveryUrls(document, issuer, isPublicHttpsUrl);
    return {
      discoveryEndpoint,
      authorizationEndpoint: endpoints.authorization_endpoint,
      tokenEndpoint: endpoints.token_endpoint,
      jwksEndpoint: endpoints.jwks_uri,
      userInfoEndpoint: endpoints.userinfo_endpoint,
      tokenEndpointAuthentication: selectTokenEndpointAuthMethod(document),
    };
  } catch (err) {
    if (!(err instanceof DiscoveryError)) throw err;
    throw new APIError('BAD_REQUEST', { code: err.code, message: `Could not read the provider's settings from its issuer address: ${err.message}` });
  }
}

type SsoSettings = {
  id: string;
  providerId: string;
  domain: string;
  domainVerified: boolean;
  ssoRequiredAt: Date | null;
};

async function readSettings(sql: DbClient, organizationId: string): Promise<SsoSettings | null> {
  const [row] = await sql<SsoSettings>`
    SELECT p.id, p."providerId", p.domain, p."domainVerified", o."ssoRequiredAt"
    FROM "ssoProvider" p JOIN organization o ON o.id = p."organizationId"
    WHERE p."organizationId" = ${organizationId}
  `;
  return row ?? null;
}

/**
 * Serializes setup changes with each other and with tokens being granted. The
 * weaker lock on the workspace lets a sign-in, which holds the provider row,
 * still insert the session that refers to the workspace.
 * `requestWorkspaceDeletion` takes the two in the same order.
 */
async function lockWorkspace(tx: DbClient, organizationId: string): Promise<void> {
  await tx`SELECT 1 FROM "ssoProvider" WHERE "organizationId" = ${organizationId} FOR UPDATE`;
  await tx`SELECT 1 FROM organization WHERE id = ${organizationId} FOR NO KEY UPDATE`;
}

/** What `manage` read when it decided that this request may change the provider. */
const checkedSettings = defineRequestState<SsoSettings | null>(() => null);

/**
 * Verifying the domain or requiring company sign-in in the meantime changes who
 * may change the provider, so refuse and let the person try again.
 */
async function refuseIfSettingsChanged(current: Pick<SsoSettings, 'id' | 'domainVerified' | 'ssoRequiredAt'>): Promise<void> {
  const checked = await checkedSettings.get();
  if (checked?.id !== current.id || checked.domainVerified !== current.domainVerified
    || checked.ssoRequiredAt?.getTime() !== current.ssoRequiredAt?.getTime()) {
    throw new APIError('CONFLICT', { code: 'SSO_SETTINGS_CHANGED', message: 'Company sign-in was changed at the same time. Try again.' });
  }
}

/**
 * The plugin calls this with the provider row locked, just before it writes. It
 * reads through the plugin's transaction, never a second connection.
 */
export const guardProviderMutation: NonNullable<SSOOptions['guardProviderMutation']> = async ({ provider }, { database }) => {
  const current = await database.findOne<{ domainVerified: boolean }>({
    model: 'ssoProvider', where: [{ field: 'id', value: provider.id }], select: ['domainVerified'],
  });
  const organization = await database.findOne<{ ssoRequiredAt: Date | null }>({
    model: 'organization', where: [{ field: 'id', value: provider.organizationId }], select: ['ssoRequiredAt'],
  });
  await refuseIfSettingsChanged({
    id: provider.id, domainVerified: current?.domainVerified === true, ssoRequiredAt: organization?.ssoRequiredAt ?? null,
  });
};

/**
 * End the access that apps and personal tokens have to a workspace, for these
 * people or for everyone. Returns the personal tokens, to record once committed.
 */
async function revokeTokens(tx: DbClient, organizationId: string, userIds: string[] | null): Promise<AuditedAccessToken[]> {
  const people = userIds ? tx`AND user_id = ANY(${pgTextArray(userIds)}::text[])` : tx``;
  const covered = tx`(organization_id = ${organizationId} OR granted_organization_ids @> ${pgTextArray([organizationId])}::text[])`;
  const tokens = await tx<AuditedAccessToken>`
    UPDATE personal_access_tokens SET revoked_at = NOW(), updated_at = NOW()
    WHERE organization_id = ${organizationId} AND revoked_at IS NULL ${people}
    RETURNING id, organization_id, name, worker_id
  `;
  // Ordered, so two of these never wait on each other's client locks.
  const grants = await tx<{ client_id: string; user_id: string | null }>`
    SELECT DISTINCT client_id, ${userIds ? tx`user_id` : tx`NULL::text AS user_id`} FROM (
      SELECT client_id, user_id FROM oauth_tokens WHERE revoked_at IS NULL AND ${covered} ${people}
      UNION ALL SELECT client_id, user_id FROM oauth_authorization_codes WHERE ${covered} ${people}
      UNION ALL SELECT client_id, user_id FROM oauth_device_codes WHERE ${covered} ${people}
      UNION ALL SELECT client_id, user_id FROM mcp_sessions WHERE client_id IS NOT NULL AND organization_id = ${organizationId} ${people}
    ) grants
    ORDER BY 1, 2
  `;
  const clients = new OAuthClientsStore(tx);
  for (const grant of grants) {
    await clients.revokeClientForOrganization(grant.client_id, organizationId, grant.user_id, tx);
  }
  return tokens;
}

async function removeProvider(organizationId: string, actorId: string): Promise<void> {
  const revoked = await getDb().begin(async (tx) => {
    await lockWorkspace(tx, organizationId);
    const settings = await readSettings(tx, organizationId);
    if (!settings) throw new APIError('NOT_FOUND', { message: 'Company sign-in is not set up' });
    if (settings.ssoRequiredAt) throw stillRequired();
    await refuseIfSettingsChanged(settings);
    const people = await tx<{ userId: string }>`
      SELECT DISTINCT "userId" FROM account WHERE "providerId" = ${settings.providerId}
    `;
    // `ssoWorkspaceOfToken` recognises a limited token by its holder's account
    // with the provider, so the tokens go before the accounts do.
    const tokens = await revokeTokens(tx, organizationId, people.map((row) => row.userId));
    await tx`DELETE FROM account WHERE "providerId" = ${settings.providerId}`;
    await tx`DELETE FROM "ssoProvider" WHERE id = ${settings.id}`;
    await insertWorkspaceChangeEventInTransaction({
      organizationId, resourceKind: 'organization', resourceId: organizationId, op: 'updated',
      summary: 'Company sign-in removed',
      state: { id: organizationId, sso_domain: null },
      changedFields: ['sso_domain'], actorSource: 'ui', createdBy: actorId,
    }, tx);
    return tokens;
  });
  for (const token of revoked) recordAccessTokenEvent('deleted', token, actorId, 'sso_removed');
}

async function setRequired(organizationId: string, required: boolean, actorId: string): Promise<Date | null> {
  const result = await getDb().begin(async (tx) => {
    await lockWorkspace(tx, organizationId);
    const settings = await readSettings(tx, organizationId);
    const before = settings?.ssoRequiredAt ?? null;
    if (Boolean(before) === required) return { ssoRequiredAt: before, tokens: [] };
    if (required) {
      if (!settings?.domainVerified) {
        throw new APIError('CONFLICT', { code: 'SSO_NOT_VERIFIED', message: 'Verify your domain before requiring company sign-in.' });
      }
      const signedIn = await tx`
        SELECT 1 FROM account WHERE "providerId" = ${settings.providerId} AND "userId" = ${actorId}
      `;
      if (signedIn.length === 0) {
        throw new APIError('CONFLICT', {
          code: 'SSO_NOT_TESTED',
          message: 'Sign in once with company sign-in yourself before requiring it for everyone.',
        });
      }
    }
    const [{ ssoRequiredAt }] = await tx<{ ssoRequiredAt: Date | null }>`
      UPDATE organization SET "ssoRequiredAt" = ${required ? tx`NOW()` : tx`NULL`}
      WHERE id = ${organizationId} RETURNING "ssoRequiredAt"
    `;
    const tokens = required ? await revokeTokens(tx, organizationId, null) : [];
    if (required) {
      // Made from the tokens revoked above, so nobody signed in to start them.
      await tx`
        DELETE FROM session
        WHERE "ssoProviderId" = ${ssoProviderIdOf(organizationId)} AND "userAgent" LIKE ${`${TOKEN_DERIVED_SESSION_USER_AGENT}%`}
      `;
      // Better Auth falls back to the active workspace, so a session that may
      // no longer open this one could not act in its others either.
      await tx`
        UPDATE session SET "activeOrganizationId" = NULL
        WHERE "activeOrganizationId" = ${organizationId} AND "ssoProviderId" IS NULL
          AND "userId" NOT IN (SELECT "userId" FROM member WHERE "organizationId" = ${organizationId} AND role = 'owner')
      `;
    }
    await insertWorkspaceChangeEventInTransaction({
      organizationId, resourceKind: 'organization', resourceId: organizationId, op: 'updated',
      summary: required ? 'Company sign-in is now required' : 'Company sign-in is no longer required',
      state: { id: organizationId, sso_required: required },
      changedFields: ['sso_required'], actorSource: 'ui', createdBy: actorId,
    }, tx);
    return { ssoRequiredAt, tokens };
  });
  for (const token of result.tokens) recordAccessTokenEvent('deleted', token, actorId, 'sso_required');
  return result.ssoRequiredAt;
}

function stillRequired(): APIError {
  return new APIError('CONFLICT', {
    code: 'SSO_STILL_REQUIRED',
    message: 'Stop requiring company sign-in first. Otherwise nobody but the owners could sign in.',
  });
}

type SessionResolver = (headers: Headers) => Promise<RequestSession | null>;

export function ssoSetup(resolveRequestSession: SessionResolver) {
  /** The signed-in owner or admin, or an error. */
  async function requireManager(headers: Headers | undefined, organizationId: string, ownerOnly: boolean): Promise<string> {
    const session = headers ? await resolveRequestSession(headers) : null;
    if (!session) throw new APIError('UNAUTHORIZED', { message: 'Sign in first.' });
    if (isTokenDerivedSession(session.session)) {
      throw new APIError('FORBIDDEN', { code: 'HUMAN_SESSION_REQUIRED', message: 'Sign in in your browser to manage company sign-in.' });
    }
    const role = await getMembershipRole(organizationId, session.user.id);
    if (role !== 'owner' && (ownerOnly || role !== 'admin')) {
      throw new APIError('FORBIDDEN', { message: ownerOnly ? 'Only an owner can do this.' : 'Only an owner or admin can do this.' });
    }
    return session.user.id;
  }

  const manage = createAuthMiddleware(async (ctx) => {
    const path = ctx.path ?? '';
    const entityId = (providerId: string) => `${ctx.context.baseURL}/sso/saml2/sp/metadata?providerId=${encodeURIComponent(providerId)}`;

    if (path === REGISTER_PATH) {
      const body = parse(registerBody, ctx.body);
      await requireManager(ctx.headers, body.organizationId, false);
      if (await readSettings(getDb(), body.organizationId)) {
        throw new APIError('CONFLICT', { code: 'SSO_ALREADY_SET_UP', message: 'Company sign-in is already set up for this workspace.' });
      }
      const providerId = ssoProviderIdOf(body.organizationId);
      if ('oidcConfig' in body) {
        return { context: { body: { ...body, providerId, oidcConfig: {
          ...body.oidcConfig,
          ...(await discoverEndpoints(body.issuer)),
          skipDiscovery: true,
          pkce: true,
          scopes: ['openid', 'email', 'profile'],
        } } } };
      }
      // For SAML, `issuer` names Lobu: the address the company's provider knows us by.
      return { context: { body: { ...body, providerId, issuer: entityId(providerId), samlConfig: {
        ...body.samlConfig,
        audience: entityId(providerId),
        wantAssertionsSigned: true,
      } } } };
    }

    const providerId = ctx.body?.providerId ?? ctx.query?.providerId;
    const organizationId = typeof providerId === 'string' ? workspaceOfSsoProvider(providerId) : null;
    if (!organizationId) throw new APIError('NOT_FOUND', { message: 'Provider not found' });
    const settings = await readSettings(getDb(), organizationId);
    // Whoever changes a verified provider can sign in as anyone at the company,
    // the owners included.
    const changesSignIn = path === UPDATE_PATH || path === DELETE_PATH;
    const actorId = await requireManager(ctx.headers, organizationId, changesSignIn && settings?.domainVerified === true);
    if (!settings) throw new APIError('NOT_FOUND', { message: 'Company sign-in is not set up' });
    await checkedSettings.set(settings);

    if (path === DELETE_PATH) {
      await removeProvider(organizationId, actorId);
      return ctx.json({ success: true });
    }
    if (path === UPDATE_PATH) {
      const body = parse(updateBody, ctx.body);
      if (body.domain && body.domain !== settings.domain && settings.ssoRequiredAt) throw stillRequired();
      return { context: { body } };
    }
    if (path === VERIFY_PATH) {
      const taken = await getDb()`
        SELECT 1 FROM "ssoProvider"
        WHERE domain = ${settings.domain} AND "domainVerified" AND "organizationId" <> ${organizationId}
      `;
      if (taken.length > 0) {
        throw new APIError('CONFLICT', { code: 'SSO_DOMAIN_TAKEN', message: `${settings.domain} is already used for company sign-in by another workspace.` });
      }
    }
    return undefined;
  });

  const findProvider = createAuthMiddleware(async (ctx) => {
    const body = parse(signInBody, ctx.body);
    const sql = getDb();
    const [provider] = await sql<{ providerId: string }>`
      SELECT p."providerId" FROM "ssoProvider" p
      JOIN organization o ON o.id = p."organizationId"
      WHERE p."domainVerified" AND ${sql.unsafe(organizationLiveSql('o'))}
        AND (o.slug = ${body.organizationSlug ?? null} OR (${body.organizationSlug ?? null}::text IS NULL AND p.domain = ${body.email ? emailDomain(body.email) : null}))
    `;
    if (!provider) {
      throw new APIError('NOT_FOUND', {
        code: 'SSO_NOT_SET_UP',
        message: body.organizationSlug
          ? 'Company sign-in is not set up for this workspace.'
          : 'Company sign-in is not set up for this email address.',
      });
    }
    return { context: { body: { ...body, providerId: provider.providerId } } };
  });

  const refuseSingleLogout = createAuthMiddleware(async () => {
    throw new APIError('NOT_FOUND');
  });

  /** The plugin answers a registration with the secrets it was given. */
  const withoutSecrets = createAuthMiddleware(async (ctx) => {
    const returned = ctx.context.returned as Record<string, unknown> | undefined;
    if (!returned || isAPIError(returned)) return undefined;
    const { providerId, domain: registeredDomain, domainVerified, redirectURI, domainVerificationToken } = returned;
    return ctx.json({ providerId, domain: registeredDomain, domainVerified, redirectURI, domainVerificationToken });
  });

  /** Whether sign-in is required lives on the workspace, not the provider. */
  const withRequirement = createAuthMiddleware(async (ctx) => {
    const returned = ctx.context.returned as Record<string, unknown> | undefined;
    if (!returned || isAPIError(returned)) return undefined;
    const settings = await readSettings(getDb(), returned.organizationId as string);
    return ctx.json({ ...returned, ssoRequiredAt: settings?.ssoRequiredAt ?? null });
  });

  const audit = createAuthMiddleware(async (ctx) => {
    if (isAPIError(ctx.context.returned)) return;
    const providerId = ctx.body?.providerId;
    const organizationId = workspaceOfSsoProvider(providerId);
    const session = ctx.headers ? await resolveRequestSession(ctx.headers) : null;
    if (!organizationId || !session) return;
    const settings = await readSettings(getDb(), organizationId);
    if (!settings) return;
    const summary = ctx.path === REGISTER_PATH ? `Company sign-in set up for ${settings.domain}`
      : ctx.path === VERIFY_PATH ? `Company sign-in domain ${settings.domain} verified`
      : 'Company sign-in settings changed';
    recordWorkspaceChangeEvent({
      organizationId, resourceKind: 'organization', resourceId: organizationId, op: 'updated', summary,
      state: { id: organizationId, sso_domain: settings.domain, sso_domain_verified: settings.domainVerified },
      changedFields: ['sso_domain', 'sso_domain_verified'],
      actorSource: 'ui', createdBy: session.user.id,
    });
  });

  return {
    id: 'sso-setup',
    /**
     * Only the SSO plugin answers 502, for a DNS record or a provider it could
     * not read. A proxy such as Cloudflare replaces the body of a 502 with a page
     * of its own, which would hide the reason.
     */
    onResponse: async (response) => response.status === 502
      ? { response: new Response(response.body, { status: 409, headers: response.headers }) }
      : undefined,
    endpoints: {
      setSsoRequired: createAuthEndpoint(REQUIRE_PATH, {
        method: 'POST',
        body: z.strictObject({ organizationId: text, required: z.boolean() }),
      }, async (ctx) => {
        const { organizationId, required } = ctx.body;
        const actorId = await requireManager(ctx.headers, organizationId, true);
        return ctx.json({ ssoRequiredAt: await setRequired(organizationId, required, actorId) });
      }),
    },
    hooks: {
      before: [
        { matcher: (ctx) => MANAGED_PATHS.has(ctx.path ?? ''), handler: manage },
        { matcher: (ctx) => ctx.path === SIGN_IN_PATH, handler: findProvider },
        { matcher: (ctx) => SINGLE_LOGOUT_PREFIXES.some((prefix) => ctx.path?.startsWith(prefix)), handler: refuseSingleLogout },
      ],
      after: [
        { matcher: (ctx) => ctx.path === REGISTER_PATH || ctx.path === UPDATE_PATH || ctx.path === VERIFY_PATH, handler: audit },
        { matcher: (ctx) => ctx.path === REGISTER_PATH, handler: withoutSecrets },
        { matcher: (ctx) => ctx.path === READ_PATH, handler: withRequirement },
      ],
    },
  } satisfies BetterAuthPlugin;
}
