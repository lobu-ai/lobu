import { workspaceViewPath } from '@lobu/core/contracts/tools/view-path';
import { getDb } from '../db/client';

/** Resolve an authored key, or the currently saved key on a direct public visit. */
export async function publicHomeHref(slug: string, proposedKey?: string): Promise<string | undefined> {
  const sql = getDb();
  const [view] = await sql<{ key: string }>`
    SELECT v.key FROM organization o JOIN views v ON v.organization_id = o.id
      AND v.key = COALESCE(${proposedKey ?? null}::text, o.navigation_config->>'publicHomeViewKey')
    WHERE o.slug = ${slug} AND o.visibility = 'public'
      AND v.attach @> '[{"workspace":true}]'::jsonb
  `;
  return view && workspaceViewPath(slug, view.key);
}
