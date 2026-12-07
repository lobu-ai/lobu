import type { DbClient } from "../db/client";
import type { ToolSourceContext } from "../tools/registry";
import { type ActingPrincipal, automationIdFromPrincipalId } from "./entity-policy";

/**
 * Only operation admission writes this: the verified person a call counts
 * against for usage limits kept per person, and the `call.person` custom
 * policy files see. Absent when the call has no verified person.
 */
export const POLICY_PERSON_ID_METADATA_KEY = "policy_person_id";

/** The person stamped on a run at admission, or null. */
export function storedPolicyPerson(metadata: Record<string, unknown> | null | undefined): string | null {
  const value = metadata?.[POLICY_PERSON_ID_METADATA_KEY];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * The one verified person behind a call, decided at admission:
 * - an Automation counts against the member who created it;
 * - a Lobu-managed chat turn counts against its sender when the sender is a
 *   linked member (the turn's token is re-checked against membership on every
 *   request); an unlinked sender has no person;
 * - otherwise the authenticated person: a web session, an OAuth token's user
 *   or a PAT's owner. A bound agent's token without a chat sender carries its
 *   owner's identity, so that owner is the person.
 * Never read from tool arguments.
 */
export async function resolvePolicyPerson(
  sql: DbClient,
  ctx: { organizationId: string; userId: string | null; sourceContext?: ToolSourceContext | null },
  actor: Pick<ActingPrincipal, "kind" | "id">,
): Promise<string | null> {
  if (actor.kind === "automation") {
    const automationId = automationIdFromPrincipalId(actor.id);
    if (automationId === null) return null;
    const [row] = await sql<{ created_by: string }>`
      SELECT a.created_by FROM automations a
      JOIN "member" m ON m."organizationId" = a.organization_id AND m."userId" = a.created_by
      WHERE a.id = ${automationId} AND a.organization_id = ${ctx.organizationId}
      LIMIT 1`;
    return row?.created_by ?? null;
  }
  const access = ctx.sourceContext?.chatAccess;
  if (access === "member") return ctx.userId ?? null;
  if (access) return access === "org_shared" ? (ctx.sourceContext?.memberUserId ?? null) : null;
  return ctx.userId ?? null;
}
