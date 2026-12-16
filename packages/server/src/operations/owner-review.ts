import { createHash } from 'node:crypto';
import { gmailReplyReview } from '@lobu/connectors/google-gmail-reply';
import { fetchCredentialedPublicUrl } from '@lobu/connector-worker/egress';
import { type DbClient, getDb } from '../db/client';
import { credentialHeader, resolveCredentialsByConnectionId } from '../mcp-proxy/credential-resolver';
import { readResponseTextWithLimit } from '../utils/bounded-response';
import { ToolUserError } from '../utils/errors';
import { stableJson } from '../utils/insert-event';

/** Applied only when policy already requires a human decision. The adapter
 * resolves the exact effect and defines its private worker input. The server
 * owns identity, the pending receipt and the atomic transition to approved. */
export function ownerReviewAdapter(connector: string | null, action: string | null) {
  return [gmailReplyReview].find(a => a.connectorKey === connector && a.operationKey === action);
}

type Adapter = NonNullable<ReturnType<typeof ownerReviewAdapter>>;
type Fields = Record<string, string>;
interface OwnerReview {
  owner: string;
  fields: Fields;
  digest: string;
}

export const staleReview = 'This operation needs a fresh review. Queue it again with a new idempotency key.';

function digest(adapter: Adapter, org: string, connection: number, owner: string,
  input: Record<string, unknown>, fields: Fields) {
  return createHash('sha256').update(stableJson([
    org, Number(connection), adapter.connectorKey, adapter.operationKey, owner, input, fields,
  ])).digest('hex');
}

/** Never derive the reviewer from submitted input or an agent identity. */
export async function prepareOwnerReview(adapter: Adapter, org: string, connection: number,
  input: Record<string, unknown>, reviewer?: string): Promise<OwnerReview> {
  const [row] = await getDb()`
    SELECT c.created_by AS owner FROM connections c
    JOIN "member" m ON m."organizationId" = c.organization_id AND m."userId" = c.created_by
    WHERE c.organization_id = ${org} AND c.id = ${connection} AND c.connector_key = ${adapter.connectorKey}
      AND c.deleted_at IS NULL AND c.status = 'active'
  `;
  const owner = row?.owner;
  if (!owner || (reviewer !== undefined && reviewer !== owner)) {
    throw new ToolUserError('Only the current connection owner can approve this operation.', 403, 'PERMISSION');
  }
  const credentials = await resolveCredentialsByConnectionId(connection, org);
  if (!credentials) throw new ToolUserError('Reconnect before requesting approval.', 403, 'PERMISSION');
  // Fixed provider URLs come only from registered connector code. No provider
  // response, token or redirect is forwarded to an agent on failure.
  const signal = AbortSignal.timeout(15_000);
  try {
    const fields = await adapter.resolve({
      async json<T>(url: string): Promise<T> {
        const response = await fetchCredentialedPublicUrl(url, {
          headers: new Headers([credentialHeader(credentials)]), signal, redirect: 'error',
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error('Could not resolve operation details');
        }
        return JSON.parse(await readResponseTextWithLimit(response, 4 * 1024 * 1024, 'Review too large'));
      },
    }, input);
    return { owner, fields, digest: digest(adapter, org, connection, owner, input, fields) };
  } catch {
    throw new ToolUserError('Could not verify the operation with the connected service. Check the input and connection.', 422, 'VALIDATION');
  }
}

export function verifiedOwnerReview(adapter: Adapter, org: string, connection: number,
  input: Record<string, unknown>, metadata: Record<string, unknown> | null): OwnerReview | null {
  const review = metadata?.owner_review as OwnerReview | undefined;
  return review?.owner && review.fields &&
    review.digest === digest(adapter, org, connection, review.owner, input, review.fields) ? review : null;
}

/** The run is locked by the caller. No provider calls under the lock. Reject
 * pre-upgrade decisions, changed ownership and any fallback to raw input. */
export async function ownerReviewMatchesClaim(sql: DbClient, adapter: Adapter, org: string, run: {
  id: number;
  connection_id: number | null;
  action_input: Record<string, unknown> | null;
  run_metadata: Record<string, unknown> | null;
}): Promise<boolean> {
  if (!run.connection_id || !run.action_input) return false;
  const review = verifiedOwnerReview(adapter, org, run.connection_id, run.action_input, run.run_metadata);
  if (!review) return false;
  const [match] = await sql`
    SELECT 1 FROM runs r
    JOIN connections c ON c.id = r.connection_id AND c.organization_id = r.organization_id
    JOIN "member" m ON m."organizationId" = c.organization_id AND m."userId" = c.created_by
    WHERE r.id = ${run.id} AND r.organization_id = ${org}
      AND c.created_by = ${review.owner} AND c.deleted_at IS NULL AND c.status = 'active'
      AND r.approved_input = ${sql.json(adapter.dispatch(run.action_input, review.fields))}::jsonb
  `;
  return !!match;
}
