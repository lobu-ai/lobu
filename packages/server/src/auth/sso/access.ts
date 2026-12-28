/**
 * Who may open which workspace, once company sign-in (SSO) is involved.
 *
 * Two rules, applied to the person behind the current request:
 *   1. Company sign-in opens only the workspace that owns the identity
 *      provider. The company controls that provider, so it must never reach
 *      the same person's other workspaces.
 *   2. A workspace that requires company sign-in admits no other sign-in,
 *      except its owners', who need a way in when the provider breaks. Each
 *      such session is recorded in the workspace's audit trail.
 *
 * `resolveSession` and the bearer checks record the person here, and
 * `getMembershipRole` asks for the effective role. The record lives for one
 * request, so nothing is shared between replicas.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { type DbClient, getDb, pgTextArray } from '../../db/client';
import { ToolUserError } from '../../utils/errors';
import { insertWorkspaceChangeEventInTransaction } from '../../utils/insert-event';
import { TtlCache } from '../../utils/ttl-cache';

const PROVIDER_ID_PREFIX = 'sso-';

/** A company sign-in ends this long after it began, however busy it is. */
export const SSO_SESSION_SECONDS = 60 * 60 * 24;

/**
 * One provider per workspace, with an id both sides can derive: an admin needs
 * the callback addresses that contain it before the provider is registered.
 */
export function ssoProviderIdOf(organizationId: string): string {
  return `${PROVIDER_ID_PREFIX}${organizationId}`;
}

export function workspaceOfSsoProvider(providerId: string | null | undefined): string | null {
  return providerId?.startsWith(PROVIDER_ID_PREFIX)
    ? providerId.slice(PROVIDER_ID_PREFIX.length)
    : null;
}

export function isSsoProviderId(providerId: string | null | undefined): boolean {
  return workspaceOfSsoProvider(providerId) !== null;
}

/** The two endpoints a company's provider returns the browser to. */
export function isSsoCallbackPath(path: string | undefined): boolean {
  return !!path && (path.startsWith('/sso/callback/') || path.startsWith('/sso/saml2/sp/acs/'));
}

type SsoSessionFields = { ssoProviderId?: string | null; createdAt?: Date | string };

/** The only workspace this session opens, or null for an ordinary sign-in. */
export function ssoWorkspaceOfSession(session: SsoSessionFields | null | undefined): string | null {
  return workspaceOfSsoProvider(session?.ssoProviderId);
}

export function isExpiredSsoSession(session: SsoSessionFields | null | undefined): boolean {
  if (!session?.createdAt || !ssoWorkspaceOfSession(session)) return false;
  return Date.now() - new Date(session.createdAt).getTime() >= SSO_SESSION_SECONDS * 1000;
}

/** The credential this request arrived with. */
interface RequestPerson {
  userId: string;
  /** Set for a browser session, the only credential that is a sign-in. */
  sessionId: string | null;
  /** The workspaces a token was granted, or null for a sign-in. */
  tokenWorkspaces: readonly string[] | null;
  /** Recheck this exact credential in the transaction that writes a grant. */
  revalidateToken?: (tx: DbClient) => Promise<TokenReach | null>;
  /** The one workspace this credential opens, or null when it is not limited. */
  ssoWorkspace: () => Promise<string | null>;
}

const requestPerson = new AsyncLocalStorage<{ person: RequestPerson | null }>();

export function withRequestPerson<T>(run: () => T): T {
  return requestPerson.run({ person: null }, run);
}

/** Returns false outside a request, where nothing could enforce the limits. */
export function noteSignedInPerson(person: {
  userId: string;
  sessionId: string | null;
  ssoWorkspace: string | null;
}): boolean {
  const store = requestPerson.getStore();
  if (!store) return false;
  store.person = {
    userId: person.userId,
    sessionId: person.sessionId,
    tokenWorkspaces: null,
    ssoWorkspace: async () => person.ssoWorkspace,
  };
  return true;
}

interface TokenReach {
  userId: string | null;
  organizationId: string | null;
  grantedOrganizationIds?: readonly string[] | null;
}

function workspacesOfToken(token: TokenReach): string[] {
  const covered = new Set(token.grantedOrganizationIds ?? []);
  if (token.organizationId) covered.add(token.organizationId);
  return [...covered];
}

export function noteTokenHolder(token: TokenReach, revalidateToken: (tx: DbClient) => Promise<TokenReach | null>): void {
  const store = requestPerson.getStore();
  if (!store || !token.userId) return;
  let limit: Promise<string | null> | undefined;
  store.person = {
    userId: token.userId,
    sessionId: null,
    tokenWorkspaces: workspacesOfToken(token),
    revalidateToken,
    ssoWorkspace: () => (limit ??= ssoWorkspaceOfToken(token)),
  };
}

function currentPerson(userId: string): RequestPerson | null {
  const person = requestPerson.getStore()?.person;
  return person?.userId === userId ? person : null;
}

/** The one workspace `userId` may open in this request, or null for no limit. */
export async function confinedWorkspaceOf(userId: string): Promise<string | null> {
  return (await currentPerson(userId)?.ssoWorkspace()) ?? null;
}

/** The role this request may use, given the stored one. */
export async function roleForRequest(params: {
  organizationId: string;
  userId: string;
  role: string;
  ssoRequired: boolean;
}): Promise<string | null> {
  const { organizationId, userId, role, ssoRequired } = params;
  const person = currentPerson(userId);
  // A token granted this workspace was either minted through company sign-in or
  // predates the requirement, which revoked those.
  if (!person || person.tokenWorkspaces?.includes(organizationId)) return role;
  const confinedTo = await person.ssoWorkspace();
  if (confinedTo) return confinedTo === organizationId ? role : null;
  if (!ssoRequired) return role;
  if (role !== 'owner' || person.tokenWorkspaces) return null;
  await recordOwnerBypass(person, organizationId);
  return role;
}

/**
 * Which of these workspaces this request may act in. For access that comes from
 * something other than membership, such as owning an agent or a paired device
 * there; `getMembershipRole` already applies the same rules to members.
 */
export async function openWorkspaces(userId: string, organizationIds: readonly string[]): Promise<string[]> {
  if (organizationIds.length === 0 || !currentPerson(userId)) return [...organizationIds];
  const rows = await getDb()`
    SELECT o.id, o."ssoRequiredAt", m.role FROM organization o
    LEFT JOIN member m ON m."organizationId" = o.id AND m."userId" = ${userId}
    WHERE o.id = ANY(${pgTextArray([...organizationIds])}::text[])
  `;
  const open = new Set<string>();
  for (const row of rows) {
    const organizationId = row.id as string;
    const role = await roleForRequest({
      organizationId, userId, role: (row.role as string | null) ?? 'none', ssoRequired: row.ssoRequiredAt !== null,
    });
    if (role) open.add(organizationId);
  }
  return organizationIds.filter((id) => open.has(id));
}

export async function mayOpenWorkspace(organizationId: string, userId: string): Promise<boolean> {
  return (await openWorkspaces(userId, [organizationId])).length > 0;
}

/** Whether only the "require company sign-in" rule keeps this member out. */
export async function needsCompanySignIn(organizationId: string, userId: string): Promise<boolean> {
  if ((await confinedWorkspaceOf(userId)) !== null) return false;
  const rows = await getDb()`
    SELECT 1 FROM organization o
    JOIN member m ON m."organizationId" = o.id AND m."userId" = ${userId}
    WHERE o.id = ${organizationId} AND o."ssoRequiredAt" IS NOT NULL
      AND m.role <> 'owner'
  `;
  return rows.length > 0;
}

// Only skips the insert below for a session this replica already recorded.
const recordedBypasses = new TtlCache<true>(60 * 60 * 1000);

/** One audit entry per session, whichever replica sees it first. */
async function recordOwnerBypass(person: RequestPerson, organizationId: string): Promise<void> {
  if (!person.sessionId) return;
  const key = `sso-owner-bypass:${person.sessionId}:${organizationId}`;
  if (recordedBypasses.get(key)) return;
  await getDb().begin(async (tx) => {
    const first = await tx`
      INSERT INTO verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
      SELECT ${key}, ${key}, ${person.userId}, s."expiresAt" + interval '30 days', NOW(), NOW()
      FROM session s WHERE s.id = ${person.sessionId}
      ON CONFLICT (id) DO NOTHING
      RETURNING id
    `;
    if (first.length === 0) return;
    await insertWorkspaceChangeEventInTransaction({
      organizationId,
      resourceKind: 'organization',
      resourceId: organizationId,
      op: 'updated',
      summary: 'An owner opened this workspace without company sign-in',
      state: { id: organizationId, sso_bypassed_by: person.userId },
      changedFields: ['sso_bypassed_by'],
      actorSource: 'ui',
      createdBy: person.userId,
    }, tx);
  });
  recordedBypasses.set(key, true);
}

/**
 * Refuse to give a token access this request's person does not have through
 * their own sign-in. Call it in the transaction that writes the grant: the
 * share lock makes a concurrent "require company sign-in", or removal of the
 * provider, either see the new grant and strip it, or finish first and refuse
 * it here.
 */
export async function assertMayGrantWorkspaces(
  tx: DbClient,
  userId: string,
  organizationIds: readonly string[],
): Promise<void> {
  const person = currentPerson(userId);
  if (!person) return;
  const confinedTo = await person.ssoWorkspace();
  if (confinedTo && (organizationIds.length === 0 || organizationIds.some((id) => id !== confinedTo))) {
    throw new ToolUserError('Company sign-in can only give access to its own workspace.', 403);
  }
  const rows = organizationIds.length === 0 ? [] : await tx`
    SELECT id, "ssoRequiredAt" FROM organization
    WHERE id = ANY(${pgTextArray([...organizationIds])}::text[])
    ORDER BY id
    FOR SHARE
  `;
  // The request may have authenticated before "require company sign-in"
  // committed. Only the credential's live grants, read after the workspace
  // lock, may survive that transition; the request's snapshot is stale.
  let tokenWorkspaces = person.tokenWorkspaces;
  if (person.revalidateToken) {
    const token = await person.revalidateToken(tx);
    if (!token || token.userId !== userId) {
      throw new ToolUserError('The access token is no longer valid.', 401);
    }
    tokenWorkspaces = workspacesOfToken(token);
  }
  if (organizationIds.length === 0) return;
  if (confinedTo) {
    const provider = await tx`
      SELECT 1 FROM "ssoProvider" WHERE "providerId" = ${ssoProviderIdOf(confinedTo)}
    `;
    if (provider.length > 0) return;
    throw new ToolUserError('Company sign-in is no longer set up for this workspace.', 403);
  }
  if (rows.some((row) => row.ssoRequiredAt !== null && !tokenWorkspaces?.includes(row.id as string))) {
    throw new ToolUserError('This workspace requires company sign-in. Sign in with SSO to give an app or token access.', 403);
  }
}

/**
 * The workspace a token is limited to because company sign-in may have minted
 * it: it covers exactly that workspace, and its holder signs in there through
 * the provider. Turning such a token into a browser session, or using it on a
 * route that is not about one workspace, must not reach further than the
 * sign-in could.
 */
export async function ssoWorkspaceOfToken(token: TokenReach): Promise<string | null> {
  const [organizationId, ...others] = workspacesOfToken(token);
  if (!organizationId || others.length > 0) return null;
  const rows = await getDb()`
    SELECT 1 FROM account
    WHERE "userId" = ${token.userId} AND "providerId" = ${ssoProviderIdOf(organizationId)}
    LIMIT 1
  `;
  return rows.length > 0 ? organizationId : null;
}
