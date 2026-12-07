import type { Context } from "hono";
import { withConnectorPolicyTransaction } from "../authz/entity-policy";
import type { DbClient } from "../db/client";

/**
 * `?dry_run=1` on a policy collection write: true, false when absent, or the
 * 400 to return for any other value.
 */
export function policyDryRun(c: Context): boolean | Response {
  const values = c.req.queries("dry_run");
  if (values === undefined) return false;
  if (values.length === 1 && values[0] === "1") return true;
  return c.json({ error: "invalid_request", message: "dry_run accepts only 1." }, 400);
}

/** Carries a dry run's response out of its transaction, rolling the transaction back. */
class DryRunRollback extends Error {
  constructor(readonly response: Response) {
    super("policy write dry run");
  }
}

/**
 * The write's policy transaction. A dry run makes every write and check the
 * real one makes, then rolls everything back, config-change events included:
 * its success is `{ dry_run: true, ok: true }` and its failure the real
 * write's own response.
 */
export async function policyWriteTransaction(
  c: Context,
  organizationId: string,
  dryRun: boolean,
  write: (tx: DbClient) => Promise<Response>,
): Promise<Response> {
  try {
    return await withConnectorPolicyTransaction(organizationId, async (tx) => {
      const response = await write(tx);
      if (dryRun) throw new DryRunRollback(response);
      return response;
    });
  } catch (err) {
    if (!(err instanceof DryRunRollback)) throw err;
    return err.response.status === 200 ? c.json({ dry_run: true, ok: true }) : err.response;
  }
}
