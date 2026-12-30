/**
 * Workspace deletion request.
 *
 * Deleting a workspace hides and stops it, removes the credentials it saved,
 * and keeps the rest of its data (docs/design/workspace-deletion.md). One
 * transaction stamps `organization.metadata.deletion_requested_at`, writes the
 * audit row, removes the credentials and stops the workspace's work; readers
 * using `workspace/deletion-state.ts` then hide it. No other data is erased
 * here: an operator starts the erase by hand (`requestWorkspacePurge` in
 * `workspace/purge.ts`).
 */

import { deleteCompanySignIn, lockWorkspace } from '../auth/sso/removal';
import type { DbClient } from '../db/client';
import type { ConfigActorSource } from '../utils/apply-context';
import { insertWorkspaceChangeEventInTransaction } from '../utils/insert-event';
import { removeWorkspaceCredentials } from './credentials';
import {
  DELETION_REQUESTED_AT_KEY,
  DELETION_REQUESTED_BY_KEY,
} from './deletion-state';
import { rehomeBorrowedTypes } from './purge';

/**
 * Record a deletion request: hide the workspace, remove its saved credentials
 * and stop its work.
 *
 * Idempotent: a repeated request for a deleted workspace keeps the first
 * request's marker and stops anything that started since. Authorization is the
 * caller's job — this function trusts that the actor may delete the workspace.
 */
export async function requestWorkspaceDeletion(
  sql: DbClient,
  params: {
    organizationId: string;
    requestedBy: string | null;
    actorSource: ConfigActorSource;
  },
): Promise<{ alreadyRequested: boolean } | null> {
  return sql.begin(async (tx) => {
    // Company sign-in goes first, because its locks must come before the
    // stronger one below. This also ends its claim on the email domain, so
    // another workspace can verify it.
    await lockWorkspace(tx, params.organizationId);
    await deleteCompanySignIn(tx, params.organizationId);
    const [org] = await tx<{
      id: string;
      name: string;
      slug: string;
      requested_at: string | null;
    }>`
      SELECT id, name, slug,
             (metadata)::jsonb ->> ${DELETION_REQUESTED_AT_KEY} AS requested_at
      FROM organization
      WHERE id = ${params.organizationId}
      FOR UPDATE
    `;
    if (!org) return null;
    const alreadyRequested = org.requested_at !== null;
    if (!alreadyRequested) {
      await tx`
        UPDATE organization
        SET metadata = (
          COALESCE((metadata)::jsonb, '{}'::jsonb)
          || jsonb_build_object(
            ${DELETION_REQUESTED_AT_KEY}::text, to_jsonb(now()),
            ${DELETION_REQUESTED_BY_KEY}::text, ${params.requestedBy}::text
          )
        )::text,
            -- Every anonymous read of a workspace (public REST, public pages,
            -- sitemap, cross-workspace schema and search reads) filters on
            -- visibility = 'public', so this hides it from all of them at
            -- once. No product surface restores it.
            visibility = 'private'
        WHERE id = ${org.id}
      `;
      await insertWorkspaceChangeEventInTransaction(
        {
          organizationId: org.id,
          resourceKind: 'organization',
          resourceId: org.id,
          op: 'deleted',
          summary: `Workspace "${org.name}" deletion requested`,
          state: null,
          changedFields: [DELETION_REQUESTED_AT_KEY],
          actorSource: params.actorSource,
          createdBy: params.requestedBy,
        },
        tx,
      );
    }
    // Other workspaces may use this one's public types. Hiding it takes those
    // types away from them, so they get their own copies in the same commit.
    await rehomeBorrowedTypes(tx, org.id);
    // Data is kept, credentials are not: a workspace nobody can open must not
    // go on holding live access to someone's accounts. Its sources stop here
    // too. Rows stopped by this request carry its own timestamp in
    // `updated_at`, which tells them apart from ones the workspace had already
    // switched off.
    await removeWorkspaceCredentials(tx, org.id);
    // Event triggers and the overdue-schedule sweep act on active rows only.
    await tx`
      UPDATE automations SET status = 'archived', updated_at = now()
      WHERE organization_id = ${org.id} AND status = 'active'
    `;
    // Work already queued for the workspace must not run either. Runs already
    // executing finish, though one that still needs a credential will fail.
    await tx`
      UPDATE runs
      SET status = 'cancelled',
          error_message = 'Workspace deletion requested',
          completed_at = now()
      WHERE organization_id = ${org.id}
        AND status IN ('pending', 'awaiting_approval')
    `;
    // No session stays on the workspace: Better Auth's organization endpoints
    // fall back to the active organization (there is no session cookie cache,
    // so the row is authoritative).
    await tx`
      UPDATE session SET "activeOrganizationId" = NULL
      WHERE "activeOrganizationId" = ${org.id}
    `;
    return { alreadyRequested };
  });
}
