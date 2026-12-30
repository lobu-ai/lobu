import { generateSecureToken } from '../auth/oauth/utils';
import { getDb } from '../db/client';
import { recordWorkspaceChangeEvent } from '../utils/insert-event';
import logger from '../utils/logger';
import { ensureMemberEntity } from '../utils/member-entity';

/**
 * Add somebody to a workspace without an acting admin: they joined a public
 * workspace, or their company's sign-in admitted them. Idempotent; an existing
 * member keeps their role.
 *
 * Replicates the durable side effects of Better Auth's afterAddMember hook,
 * since its addMember API is admin-gated.
 */
export async function addWorkspaceMember(params: {
  organizationId: string;
  user: { id: string; name: string | null; email: string; image?: string | null };
  role: string;
  summary: string;
}): Promise<{ role: string; added: boolean } | null> {
  const { organizationId, user, role, summary } = params;
  const sql = getDb();
  // ON CONFLICT DO NOTHING + RETURNING: when a concurrent request already
  // inserted this member, no row is returned and we must NOT emit an audit
  // event for a phantom (never-inserted) member id.
  const [added] = await sql<{ id: string }>`
    INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt")
    VALUES (${`member_${generateSecureToken(8)}`}, ${organizationId}, ${user.id}, ${role}, NOW())
    ON CONFLICT ("organizationId", "userId") DO NOTHING
    RETURNING id
  `;
  const [current] = await sql<{ role: string }>`
    SELECT role FROM "member"
    WHERE "organizationId" = ${organizationId} AND "userId" = ${user.id}
  `;
  if (!current) return null;

  // $member projection must run whenever membership is known to exist, not only
  // when this call added it: the replica that did may have crashed after
  // committing the member row, and a later call is the repair path.
  try {
    await ensureMemberEntity({
      organizationId,
      userId: user.id,
      name: user.name || user.email,
      email: user.email,
      image: user.image ?? undefined,
      role: current.role,
      status: 'active',
    });
  } catch (err) {
    // Drift risk: the member row is already committed, so a failure here
    // leaves them without a resolvable $member claim and the authz gate hides
    // every enforced channel from them. Structured to correlate with the drift
    // detector; non-fatal so the join still succeeds.
    logger.error(
      { err, event: 'member_claim_drift', hook: 'addWorkspaceMember', organizationId, userId: user.id },
      '[addWorkspaceMember] Failed to create $member entity',
    );
  }

  if (added) {
    recordWorkspaceChangeEvent({
      organizationId,
      resourceKind: 'member',
      resourceId: added.id,
      op: 'created',
      summary,
      state: { id: added.id, user_id: user.id, role: current.role },
      changedFields: ['user_id', 'role'],
      actorSource: 'ui',
      createdBy: user.id,
    });
  }
  return { role: current.role, added: Boolean(added) };
}
