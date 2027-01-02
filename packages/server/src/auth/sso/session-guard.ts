/**
 * The two rules of `access.ts`, applied to Better Auth's own endpoints, which
 * do not go through `getMembershipRole`.
 */

import { APIError, type BetterAuthPlugin } from 'better-auth';
import { createAuthMiddleware } from 'better-auth/api';
import { organizationsTargetedBy, type RequestSession } from '../organization-delete';
import {
  isExpiredSsoSession,
  isSsoCallbackPath,
  isSsoProviderId,
  openWorkspaces,
  ssoProviderIdOf,
  ssoWorkspaceOfSession,
  workspaceOfSsoProvider,
} from './access';

const GET_SESSION_PATH = '/get-session';
const ORGANIZATION_PREFIX = '/organization/';
const ORGANIZATION_LIST_PATH = '/organization/list';

/** What a company sign-in may use besides its own workspace's endpoints. */
const OPEN_PATHS = new Set([
  '/sign-out',
  // Only declared session input fields, such as this sign-in's push address.
  '/update-session',
  // Signing in as somebody else, or in another way.
  '/magic-link/verify',
  '/passkey/generate-authenticate-options',
  '/passkey/verify-authentication',
  '/request-password-reset',
]);
const OPEN_PREFIXES = ['/sign-in/', '/sign-up/', '/callback/', '/oauth2/callback/', '/reset-password', '/sso/'];

/** They act on the person rather than on a workspace they already belong to. */
const PERSONAL_ORGANIZATION_PATHS = new Set([
  '/organization/create',
  '/organization/accept-invitation',
  '/organization/reject-invitation',
  '/organization/list-user-invitations',
]);

/** Leaving, or declining to join, is never held back by a sign-in rule. */
const ALWAYS_ALLOWED_ORGANIZATION_PATHS = new Set([
  ORGANIZATION_LIST_PATH,
  '/organization/leave',
  '/organization/reject-invitation',
  '/organization/list-user-invitations',
]);

function limitedToWorkspace(): APIError {
  return new APIError('FORBIDDEN', {
    code: 'SSO_SESSION_LIMITED',
    message: 'Company sign-in opens only its own workspace. Sign in to your Lobu account to do this.',
  });
}

export function ssoSessionGuard(
  resolveRequestSession: (headers: Headers) => Promise<RequestSession | null>,
): BetterAuthPlugin {
  const guard = createAuthMiddleware(async (ctx) => {
    const path = ctx.path ?? '';
    // An unlinked account would turn the tokens it limits into ordinary ones.
    if (path === '/unlink-account' && isSsoProviderId(ctx.body?.providerId)) {
      throw new APIError('FORBIDDEN', {
        code: 'SSO_ACCOUNT_MANAGED',
        message: 'Company sign-in is managed by the workspace. Leave the workspace to stop using it.',
      });
    }
    const session = ctx.headers ? await resolveRequestSession(ctx.headers) : null;
    if (!session) return;
    const confinedTo = ssoWorkspaceOfSession(session.session);
    const isOrganizationPath = path.startsWith(ORGANIZATION_PREFIX);

    if (!isOrganizationPath) {
      if (!confinedTo || OPEN_PATHS.has(path) || OPEN_PREFIXES.some((prefix) => path.startsWith(prefix))) return;
      throw limitedToWorkspace();
    }
    if (confinedTo && PERSONAL_ORGANIZATION_PATHS.has(path)) throw limitedToWorkspace();
    if (ALWAYS_ALLOWED_ORGANIZATION_PATHS.has(path) && !confinedTo) return;

    const targets = (await organizationsTargetedBy(ctx, session.session.activeOrganizationId)).map(({ id }) => id);
    const open = await openWorkspaces(session.user.id, targets);
    if (open.length === targets.length) return;
    if (confinedTo) throw limitedToWorkspace();
    throw new APIError('FORBIDDEN', {
      code: 'SSO_REQUIRED',
      message: 'This workspace requires company sign-in. Sign in with SSO to continue.',
    });
  });

  // Better Auth would keep sliding the expiry forward while the session is used.
  const endExpiredSession = createAuthMiddleware(async (ctx) => {
    const returned = ctx.context.returned as { session?: { token: string; createdAt: Date; ssoProviderId?: string | null } } | null;
    if (!returned?.session || !isExpiredSsoSession(returned.session)) return undefined;
    await ctx.context.internalAdapter.deleteSession(returned.session.token);
    return ctx.json(null);
  });

  const listOwnWorkspaceOnly = createAuthMiddleware(async (ctx) => {
    const returned = ctx.context.returned;
    const session = ctx.headers ? await resolveRequestSession(ctx.headers) : null;
    const confinedTo = ssoWorkspaceOfSession(session?.session);
    if (!confinedTo || !Array.isArray(returned)) return undefined;
    return ctx.json(returned.filter((organization: { id?: unknown }) => organization.id === confinedTo));
  });

  return {
    id: 'sso-session-guard',
    schema: { session: { fields: { ssoProviderId: { type: 'string', required: false, input: false } } } },
    init() {
      return { options: { databaseHooks: { session: { create: { before: async (session, ctx) => {
        if (!isSsoCallbackPath(ctx?.path)) return;
        const organizationId = workspaceOfSsoProvider(ctx?.params?.providerId);
        // Without its workspace the session would open all of the person's.
        if (!organizationId) throw new Error('Company sign-in without a workspace');
        return { data: {
          ...session,
          ssoProviderId: ssoProviderIdOf(organizationId),
          activeOrganizationId: organizationId,
        } };
      } } } } } };
    },
    hooks: {
      before: [{ matcher: (ctx) => ctx.path !== GET_SESSION_PATH, handler: guard }],
      after: [
        { matcher: (ctx) => ctx.path === GET_SESSION_PATH, handler: endExpiredSession },
        { matcher: (ctx) => ctx.path === ORGANIZATION_LIST_PATH, handler: listOwnWorkspaceOnly },
      ],
    },
  };
}
