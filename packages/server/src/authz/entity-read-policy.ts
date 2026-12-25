import { type DbClient, pgBigintArray } from '../db/client';
import { ENTITY_CHANGE_ACTION_KEYS } from '../tools/admin/run-decider';
import type { ToolContext } from '../tools/registry';
import { identityMemberIdsSql } from '../utils/entity-identity';
import { type ActingPrincipal, loadEntityReadRestrictions, resolveActingPrincipal } from './entity-policy';

export type EntityReadRestrictions = Awaited<ReturnType<typeof loadEntityReadRestrictions>>;

/** Request-local snapshot of bounded configuration, never cached across requests or replicas. */
export async function entityReadRestrictions(
  db: DbClient, ctx: Pick<ToolContext, 'organizationId' | 'userId' | 'agentId' | 'actingAutomationId'>, actor?: ActingPrincipal,
): Promise<EntityReadRestrictions> {
  const principal = actor ?? await resolveActingPrincipal(db, {
    organizationId: ctx.organizationId, userId: ctx.userId, agentId: ctx.agentId,
    sessionAutomationId: ctx.actingAutomationId,
  });
  return loadEntityReadRestrictions({ organizationId: ctx.organizationId, principalKind: principal.kind,
    principalId: principal.id, ownerAgentId: principal.ownerAgentId, ownerResolved: principal.ownerResolved, sql: db });
}

/** Trusted SQL alias only. Withhold a group if any member is denied: its descriptor,
 * matching evidence and aggregate counts otherwise reveal the hidden member.
 * Existing organization/public/source ACL predicates remain the caller's responsibility.
 */
export function entityReadPolicySql(restrictions: EntityReadRestrictions, entityAlias: string, params: unknown[]): string {
  if (restrictions.length === 0) return 'TRUE';
  if (restrictions.some(row => row.entity_type_slug === null && row.entity_id === null)) return 'FALSE';
  params.push(JSON.stringify(restrictions));
  // Schema-qualified: scoped SQL places this beside org-scope CTEs named `entities`.
  return `NOT EXISTS (
    SELECT 1 FROM public.entities read_member JOIN public.entity_types read_type ON read_type.id = read_member.entity_type_id
    CROSS JOIN jsonb_to_recordset($${params.length}::text::jsonb) AS read_denial(entity_type_slug text, entity_id bigint)
    WHERE read_member.id IN (${identityMemberIdsSql(`${entityAlias}.id`)})
      AND (read_denial.entity_type_slug IS NULL OR read_denial.entity_type_slug = read_type.slug)
      AND (read_denial.entity_id IS NULL OR read_denial.entity_id = read_member.id)
  )`;
}

/** Trusted bigint[] SQL expression only. True when every linked record is readable
 * under {@link entityReadPolicySql}; a row that links a withheld record is withheld too.
 */
export function linkedEntitiesReadPolicySql(restrictions: EntityReadRestrictions, entityIdsSql: string, params: unknown[]): string {
  if (restrictions.length === 0) return 'TRUE';
  return `NOT EXISTS (SELECT 1 FROM public.entities read_linked
    WHERE read_linked.id = ANY(${entityIdsSql}) AND NOT (${entityReadPolicySql(restrictions, 'read_linked', params)}))`;
}

/** Trusted SQL only. Feedback on an Automation run is a `correction` that names a
 * `field_path`. It quotes the run's result, so an events read returns it to its
 * author only (`authorSql`; none: to nobody). A member's note of the same kind
 * names no field and passes. Everyone else reads feedback through
 * `readAutomationFeedback`, which checks the run.
 */
export function feedbackReadSql(eventAlias: string, authorSql?: string): string {
  return `(${eventAlias}.semantic_type <> 'correction' OR NOT (${eventAlias}.metadata ? 'field_path')${
    authorSql ? ` OR ${eventAlias}.created_by = ${authorSql}` : ''})`;
}

/** A bigint id stored as JSON text, or NULL when the text is not one, so that no stored
 * value can fail the cast. */
function storedIdSql(textSql: string): string {
  return `CASE WHEN ${textSql} ~ '^[0-9]{1,18}$' THEN (${textSql})::bigint END`;
}

/** Trusted SQL only. The one rule for a proposed record change, from the proposal
 * (`input`) and the result of applying it (`output`): false when it changes a record
 * withheld under {@link entityReadPolicySql}, or creates one of a withheld type. A record
 * that is gone, or an id that names none, cannot be checked, so its change is withheld too.
 */
function recordChangeReadPolicySql(
  restrictions: EntityReadRestrictions, { isChange, input, output }: { isChange: string; input: string; output: string }, params: unknown[],
): string {
  const readable = entityReadPolicySql(restrictions, 'proposed', params);
  params.push(JSON.stringify(restrictions));
  return `CASE WHEN ${isChange} THEN
    NOT EXISTS (
      SELECT 1 FROM unnest(ARRAY[
        ${input}->>'entity_id', ${input}->>'to_entity_id',
        CASE WHEN ${input}->>'operation' = 'create' THEN ${output}->>'id' END
      ]) AS subject(id)
      WHERE subject.id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.entities proposed WHERE proposed.id = ${storedIdSql('subject.id')} AND ${readable})
    ) AND NOT EXISTS (
      SELECT 1 FROM jsonb_to_recordset($${params.length}::text::jsonb) AS type_denial(entity_type_slug text, entity_id bigint)
      WHERE type_denial.entity_id IS NULL
        AND (type_denial.entity_type_slug IS NULL OR type_denial.entity_type_slug = ${input}->'entity_data'->>'entity_type')
    )
  ELSE TRUE END`;
}

const ENTITY_CHANGE_ACTION_KEYS_SQL = ENTITY_CHANGE_ACTION_KEYS.map((key) => `'${key}'`).join(', ');

/** Trusted SQL alias only. Whether the caller may see what a `runs` row holds of a
 * proposed record change: its input, its output, and an error that can quote them.
 */
export function proposedChangeReadPolicySql(restrictions: EntityReadRestrictions, runAlias: string, params: unknown[]): string {
  if (restrictions.length === 0) return 'TRUE';
  return recordChangeReadPolicySql(restrictions, {
    isChange: `${runAlias}.run_type = 'internal' AND ${runAlias}.action_key IN (${ENTITY_CHANGE_ACTION_KEYS_SQL})`,
    input: `${runAlias}.action_input`,
    output: `${runAlias}.action_output`,
  }, params);
}

/** Trusted SQL alias only. The same for the approval card of such a change, which copies
 * the run's input and output, and for the notice that names the card. A card to create a
 * record links none, so its links alone do not withhold it. Reads no `runs` row: member
 * SQL runs in a role that may not.
 */
function approvalReadPolicySql(restrictions: EntityReadRestrictions, eventAlias: string, params: unknown[]): string {
  const card = (alias: string) => recordChangeReadPolicySql(restrictions, {
    isChange: `${alias}.interaction_type = 'approval' AND ${alias}.metadata->>'tool' IN (${ENTITY_CHANGE_ACTION_KEYS_SQL})`,
    input: `${alias}.interaction_input`,
    output: `${alias}.interaction_output`,
  }, params);
  return `${card(eventAlias)}
    AND (${eventAlias}.metadata->>'notification_type' IS DISTINCT FROM 'action_approval_needed'
      OR ${eventAlias}.metadata->>'resource_type' IS DISTINCT FROM 'event'
      OR NOT EXISTS (
        SELECT 1 FROM public.events card
        WHERE card.id = ${storedIdSql(`${eventAlias}.metadata->>'resource_id'`)} AND NOT (${card('card')})))`;
}

/** Trusted SQL alias only. {@link linkedEventReadPolicySql} for a stored event, plus
 * {@link approvalReadPolicySql}. A caller with read blocks gets no feedback either: it
 * may quote a withheld record it does not link.
 */
export function eventReadPolicySql(restrictions: EntityReadRestrictions, eventAlias: string, params: unknown[]): string {
  if (restrictions.length === 0) return 'TRUE';
  return `(${linkedEventReadPolicySql(restrictions, eventAlias, params)} AND ${feedbackReadSql(eventAlias)}
    AND ${approvalReadPolicySql(restrictions, eventAlias, params)})`;
}

/** Trusted SQL alias only. An event is readable when every record it links is; an
 * unlinked event falls under the workspace-wide `$member` envelope, as read_knowledge does.
 */
export function linkedEventReadPolicySql(restrictions: EntityReadRestrictions, eventAlias: string, params: unknown[]): string {
  if (restrictions.length === 0) return 'TRUE';
  if (restrictions.some(row => row.entity_type_slug === null && row.entity_id === null)) return 'FALSE';
  const linked = linkedEntitiesReadPolicySql(restrictions, `${eventAlias}.entity_ids`, params);
  const unlinkedDenied = restrictions.some(row => row.entity_id === null && row.entity_type_slug === '$member');
  return unlinkedDenied ? `(cardinality(${eventAlias}.entity_ids) > 0 AND ${linked})` : linked;
}

/** Batch presentation guard for exact hits and linked rows, including identity descriptors. */
export async function filterEntityReadRows<T extends { id: number | string; identity?: { member_ids: number[] } }>(
  db: DbClient, rows: T[], restrictions: EntityReadRestrictions,
): Promise<T[]> {
  if (!rows.length || !restrictions.length) return rows;
  // Descriptor attachment is a separate statement from candidate selection. A
  // concurrent link/unlink can change the live group, so authorize the exact
  // captured members as well as each row's current group before presenting it.
  const memberIds = (row: T) => [Number(row.id), ...(row.identity?.member_ids ?? [])];
  const params: unknown[] = [pgBigintArray([...new Set(rows.flatMap(memberIds))])];
  const predicate = entityReadPolicySql(restrictions, 'e', params);
  const allowed = await db.unsafe<{ id: number }>(`SELECT e.id FROM entities e WHERE e.id = ANY($1::bigint[]) AND ${predicate}`, params);
  const ids = new Set(allowed.map(row => Number(row.id)));
  return rows.filter(row => memberIds(row).every(id => ids.has(id)));
}
