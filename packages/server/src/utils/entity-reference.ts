/** One permission-aware resolver for stored IDs and typed source keys. Never materializes rows. */
import { compileConnectionRowVisibility } from '../authz/connection-visibility';
import { chatAccessOfToolContext, decideDeviceAccess } from '../authz/device-access';
import { publicVisitorContext } from '../authz/public-browse-context';
import { authzScopeFromToolContext } from '../authz/scope';
import { isAdminOrOwnerRole } from '../tools/access-control';
import { isCallerAbort, raceAbort } from './race-abort';
import { recordKey, recordKeyColumn } from '@lobu/core/contracts/entity-reference';
import { type EntityReadRestrictions, entityReadRestrictions } from '../authz/entity-read-policy';
import { readableStoredEndpointSql } from '../authz/relationship-read-policy';
import { type DbClient, getDb } from '../db/client';
import type { ToolContext } from '../tools/registry';
import { derivedRowName, queryDerivedEntityView } from './entity-management';
import { ToolUserError, toolErrorHttpStatus } from './errors';
import { normalizeEntityTypeSlug } from './reserved';

/** Keeps configured-source validation distinct from invalid relationship arguments. */
export class SourceRecordReadError extends ToolUserError {
  constructor(error: ToolUserError) {
    super(error.message, error.httpStatus, error.code, error.details);
    this.stack = error.stack;
    this.callId = error.callId;
    this.retryAfterSeconds = error.retryAfterSeconds;
  }
}

export interface EntityEndpoint {
  entityId: number | null;
  sourceTypeId: number | null;
  sourceKey: string | null;
}

export interface ResolvedEntityReference extends EntityEndpoint {
  id: number | string;
  typeId: number;
  entityType: string;
  organizationId: string;
  name: string;
  slug: string;
  metadata: Record<string, unknown>;
  sourceContract?: string;
  privateTarget?: string;
}

/** Only for the two reads of one mutation. Never hold a write connection
 * while a live source needs its own read-only transaction. */
export type MutationSourceReads = { capture: Map<string, string> } | { verify: ReadonlyMap<string, string> };

export async function resolveEntityReference(
  id: number | string,
  entityType: string | number | undefined,
  ctx: ToolContext,
  options: { readSource?: boolean; restrictions?: EntityReadRestrictions; sql?: DbClient; mutation?: MutationSourceReads } = {},
): Promise<ResolvedEntityReference> {
  const sql = options.sql ?? getDb();
  const restrictions = options.restrictions ?? await entityReadRestrictions(sql, ctx);
  if (typeof id === 'number') {
    if (!Number.isSafeInteger(id) || id < 1) throw new ToolUserError('entity_id must be a positive integer or a typed source key', 400);
    const params: unknown[] = [ctx.organizationId, id];
    const [row] = await sql.unsafe(`
      SELECT e.id, e.entity_type_id, e.organization_id, e.name, e.slug, e.metadata, et.slug AS entity_type
      FROM entities e JOIN entity_types et ON et.id = e.entity_type_id
      WHERE e.id = $2 AND ${readableStoredEndpointSql('e', ctx, restrictions, params)}
    `, params);
    if (!row) throw new ToolUserError('Entity not found or not readable', 404);
    if (entityType !== undefined && (typeof entityType === 'number'
      ? entityType !== Number(row.entity_type_id)
      : normalizeEntityTypeSlug(entityType) !== row.entity_type)) {
      throw new ToolUserError('entity_type does not match entity_id', 400);
    }
    return { id, entityId: id, sourceTypeId: null, sourceKey: null, typeId: Number(row.entity_type_id),
      entityType: String(row.entity_type), organizationId: String(row.organization_id), name: String(row.name),
      slug: String(row.slug), metadata: row.metadata ?? {} };
  }
  if (typeof id !== 'string' || !entityType || recordKey({ key: id }, 'key') === null) {
    throw new ToolUserError('A string entity_id requires entity_type and a non-empty source key of at most 1024 UTF-8 bytes', 400);
  }
  if (typeof entityType === 'number' && (!Number.isSafeInteger(entityType) || entityType < 1)) {
    throw new ToolUserError('entity_type must be a local slug or positive safe-integer type ID', 400);
  }
  const selector = typeof entityType === 'number'
    ? sql`et.id = ${entityType}`
    : sql`et.organization_id = ${ctx.organizationId} AND et.slug = ${normalizeEntityTypeSlug(entityType)}`;
  const rows = await sql`
    SELECT et.id, et.organization_id, et.slug, et.backing_sql, et.backing_source, et.metadata_schema
    FROM entity_types et JOIN organization o ON o.id = et.organization_id
    WHERE ${selector} AND et.deleted_at IS NULL
      AND (et.organization_id = ${ctx.organizationId} OR o.visibility = 'public')
  `;
  const row = rows[0];
  if (!row) throw new ToolUserError('Entity type not found or not readable', 404);
  const type = String(row.slug);
  if (type.startsWith('$')) throw new ToolUserError('System entity types do not accept source keys', 400);
  // The originating agent's restrictions still apply before the narrower
  // public read. A type ID is an address, not a policy escape hatch.
  if (restrictions.some(rule => rule.entity_id === null && (rule.entity_type_slug === null || rule.entity_type_slug === type))) {
    throw new ToolUserError('Entity type is not readable', 403);
  }
  if (!row.backing_sql) throw new ToolUserError('String entity_id requires a source-backed entity type', 400);
  const keyColumn = recordKeyColumn(row.metadata_schema);
  if (!keyColumn) throw new ToolUserError('This type has no declared stable record key (metadata_schema.x-lobu-record-key)', 400);
  const ref: ResolvedEntityReference = { id, entityId: null, sourceTypeId: Number(row.id), sourceKey: id,
    typeId: Number(row.id), entityType: type, organizationId: String(row.organization_id), name: id, slug: id, metadata: {},
    sourceContract: JSON.stringify([row.backing_sql, row.backing_source ?? null, keyColumn]) };
  if (options.readSource === false) return ref;
  const readContext = sourceReferenceReadContext(ref, ctx);
  // Check connection visibility before cancellation or source errors can be
  // disclosed as a failed relationship. Row-level visibility still belongs to
  // the live exact read below; no source key is disclosed without that read.
  let connectionVersion: string | undefined;
  if (row.backing_source) {
    const visibility = isAdminOrOwnerRole(readContext.memberRole) ? sql``
      : sql`${sql.unsafe(compileConnectionRowVisibility(authzScopeFromToolContext(readContext), 'connections'))}`;
    const visible = await sql`SELECT device_worker_id, id, updated_at::text AS version FROM connections WHERE organization_id = ${readContext.organizationId}
      AND slug = ${row.backing_source} AND deleted_at IS NULL AND status = 'active' ${visibility}`;
    // A member's paired device is never read for a caller without workspace
    // access (a public visitor or reply-only chat), the same rule as device feeds.
    if (!visible.length || (visible[0].device_worker_id !== null
      && decideDeviceAccess(chatAccessOfToolContext(readContext)) !== 'run')) {
      throw new ToolUserError('Source connection not found or not readable', 404);
    }
    connectionVersion = `${visible[0].id}:${visible[0].version}`;
  }
  // Reapply type and connection permissions above on the locked read. Reuse
  // only a name verified under this same contract, address and read scope.
  const mutation = options.mutation;
  const binding = mutation ? JSON.stringify([ref.organizationId, ref.typeId, id, ref.sourceContract,
    connectionVersion, readContext.userId, readContext.memberRole, readContext.appPrincipalId,
    readContext.agentId, readContext.actingAutomationId]) : '';
  if (mutation && 'verify' in mutation) {
    const name = mutation.verify.get(binding);
    if (name === undefined) throw new ToolUserError('Source record not found or not readable', 404);
    return { ...ref, name };
  }
  let result: Awaited<ReturnType<typeof queryDerivedEntityView>>;
  try {
    ctx.abortSignal?.throwIfAborted();
    result = await raceAbort(queryDerivedEntityView(String(row.backing_sql), row.backing_source ?? undefined,
      { limit: 2, offset: 0 }, readContext, { exactSlug: id, keyColumn, preservePageRows: true }), ctx.abortSignal);
  } catch (error) {
    // A caller that left gets its own abort reason back; only the deadline a
    // reader composed onto the signal is the source taking too long.
    if (isCallerAbort(ctx.abortSignal)) throw ctx.abortSignal?.reason;
    if (ctx.abortSignal?.aborted) throw new ToolUserError('Source record read exceeded the deadline', 500, 'UPSTREAM_TIMEOUT');
    if (error instanceof ToolUserError && error.code === 'VALIDATION') throw new SourceRecordReadError(error);
    throw error;
  }
  if (result.error) {
    const code = result.error_code ?? 'UPSTREAM_UNAVAILABLE';
    const error = new ToolUserError('Source record could not be read', toolErrorHttpStatus(code), code);
    throw code === 'VALIDATION' ? new SourceRecordReadError(error) : error;
  }
  const matches = result.rows.filter(candidate => recordKey(candidate, keyColumn) === id);
  if (matches.length === 0) throw new ToolUserError('Source record not found or not readable', 404);
  if (matches.length !== 1) throw new ToolUserError('The declared record key is not unique', 409);
  const name = derivedRowName(matches[0], id);
  mutation?.capture.set(binding, name);
  return { ...ref, name, metadata: matches[0] };
}

/** A foreign published record is read as a public visitor, never with the
 * writer's workspace role, source credentials or Automation owner privileges.
 * Call only after resolveEntityReference checked the public type and the
 * originating actor's policy. The caller's execution context is not changed.
 */
export function sourceReferenceReadContext(
  reference: Pick<ResolvedEntityReference, 'organizationId'>,
  ctx: ToolContext,
): ToolContext {
  return reference.organizationId === ctx.organizationId ? ctx : publicVisitorContext(reference.organizationId, ctx);
}

/** Canonical ordering is shared by creation and endpoint-triple lookup. */
export function compareEntityEndpoints(a: EntityEndpoint, b: EntityEndpoint): number {
  if (a.entityId !== null && b.entityId !== null) return a.entityId - b.entityId;
  if (a.entityId !== null) return -1;
  if (b.entityId !== null) return 1;
  return (a.sourceTypeId! - b.sourceTypeId!) || (a.sourceKey! < b.sourceKey! ? -1 : a.sourceKey === b.sourceKey ? 0 : 1);
}

/** Lock the type contract while an edge is committed; lifecycle guards take the conflicting lock. */
export async function lockEndpointTypes(tx: DbClient, endpoints: ResolvedEntityReference[]): Promise<void> {
  for (const endpoint of [...endpoints].sort((a, b) => a.typeId - b.typeId)) {
    const rows = await tx`SELECT id, backing_sql, backing_source, metadata_schema FROM entity_types WHERE id = ${endpoint.typeId} AND deleted_at IS NULL FOR SHARE`;
    if (!rows.length) throw new ToolUserError('Entity type changed; retry the operation', 409);
    if (endpoint.sourceContract && endpoint.sourceContract !== JSON.stringify([rows[0].backing_sql, rows[0].backing_source ?? null, recordKeyColumn(rows[0].metadata_schema)])) {
      throw new ToolUserError('Source record contract changed; retry the operation', 409);
    }
  }
}
