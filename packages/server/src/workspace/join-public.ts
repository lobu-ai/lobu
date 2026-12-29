import { getDb } from '../db/client';
import { addWorkspaceMember } from './add-member';
import { isManagedAuthLenderSlug } from './managed-auth-discovery';

type JoinPublicResult =
  | { status: 'joined' | 'already_member'; organizationId: string; role: string }
  | { status: 'not_found' }
  | { status: 'not_public' };

interface JoinPublicParams {
  userId: string;
  orgSlug: string;
}

/**
 * Self-serve join for a public organization. Used by the REST /join endpoint.
 * Idempotent.
 *
 * A managed-auth lender is never joinable, whatever its visibility: it holds
 * other people's OAuth grants, and membership there would let anyone create
 * connections under the lender's apps.
 */
export async function joinPublicOrganization({
  userId,
  orgSlug,
}: JoinPublicParams): Promise<JoinPublicResult> {
  const sql = getDb();

  const orgRows = await sql<{
    id: string;
    visibility: string;
  }>`
    SELECT id, visibility FROM "organization"
    WHERE slug = ${orgSlug}
    LIMIT 1
  `;
  if (orgRows.length === 0) return { status: 'not_found' };
  const { id: organizationId, visibility } = orgRows[0];
  if (visibility !== 'public' || isManagedAuthLenderSlug(orgSlug)) return { status: 'not_public' };

  const userRows = await sql<{
    id: string;
    name: string;
    email: string;
    image: string | null;
  }>`
    SELECT id, name, email, image FROM "user"
    WHERE id = ${userId}
    LIMIT 1
  `;
  if (userRows.length === 0) return { status: 'not_found' };
  const user = userRows[0];

  const membership = await addWorkspaceMember({
    organizationId,
    user,
    role: 'member',
    summary: `Member "${user.name || 'a member'}" joined public workspace`,
  });
  // Added concurrently and already gone again.
  if (!membership) return { status: 'not_found' };
  return {
    status: membership.added ? 'joined' : 'already_member',
    organizationId,
    role: membership.role,
  };
}
