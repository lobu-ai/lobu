import { type Static, Type } from '@sinclair/typebox';
import { connectedAppIdentity, OAuthClientsStore } from '../../auth/oauth/clients';
import { assertSkillConfigReadAllowed } from '../../authz/skill-config-access';
import { getDb } from '../../db/client';
import type { Env } from '../../index';
import { appSubjectsForSkillPrefix } from '../../skills/workspace-skills';
import { ToolUserError } from '../../utils/errors';
import type { ToolContext } from '../registry';
import { withValidatedArgs } from '../validate-args';

const PAGE_SIZE = 100;

export const ListConnectedAppsSchema = Type.Object({
  cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  skill_prefix: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
}, { additionalProperties: false });

// A client id stays stable if a registration is revoked between pages. The
// cursor is just a position: grants and skill eligibility are read on every page.
function encodeCursor(id: string, prefix?: string): string {
  return Buffer.from(JSON.stringify([id, prefix ?? null])).toString('base64url');
}

function decodeCursor(cursor: string, prefix?: string): string {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (Array.isArray(value) && typeof value[0] === 'string' && value[0] &&
        encodeCursor(value[0], prefix) === cursor) return value[0];
  } catch {
    // Malformed and mismatched cursors have the same client-facing error.
  }
  throw new ToolUserError('Use the next_cursor returned for this filter.', 400);
}

async function listConnectedAppsImpl(
  { cursor, skill_prefix }: Static<typeof ListConnectedAppsSchema>,
  _env: Env,
  ctx: ToolContext,
) {
  const after = cursor ? decodeCursor(cursor, skill_prefix) : '';
  const sql = getDb();
  if (skill_prefix) await assertSkillConfigReadAllowed(ctx);
  const [clients, subjects] = await Promise.all([
    new OAuthClientsStore(sql).listClientsByOrganization(ctx.organizationId),
    skill_prefix ? appSubjectsForSkillPrefix(sql, ctx.organizationId, skill_prefix) : null,
  ]);
  // Never forward a store row: it also carries account and grant information.
  const items = [];
  for (const client of clients.sort((a, b) => a.client_id < b.client_id ? -1 : a.client_id > b.client_id ? 1 : 0)) {
    if (client.client_id <= after) continue;
    const { connected, appKey, title } = connectedAppIdentity(client);
    if (!connected || (subjects && !subjects.has(null) && !subjects.has(appKey))) continue;
    if (items.length === PAGE_SIZE) {
      return { items, next_cursor: encodeCursor(items[PAGE_SIZE - 1].client_id, skill_prefix) };
    }
    items.push({ client_id: client.client_id, app_key: appKey, title: title ?? client.client_id });
  }
  return { items, next_cursor: null };
}

export const listConnectedApps = withValidatedArgs(
  'list_connected_apps', ListConnectedAppsSchema, listConnectedAppsImpl,
);
