/**
 * Internal marker for connector failures caused by a temporarily unavailable
 * execution dependency. Workers already round-trip connector error strings, so
 * this stays server-local rather than widening the public worker/SDK protocol.
 */
import type { ToolErrorCode } from "@lobu/core";

const PREFIX = "[lobu:dependency_unavailable:";

/**
 * The catalog code each reason is reported under. The reason stays the issue
 * tracker's grouping key; the code is what a caller reads to decide its next
 * step, so it says who can clear the failure: an offline browser comes back on
 * its own or when someone opens it, a signed-out or unverified account needs a
 * person, and the rest are states to fix before anything can run.
 */
const REASON_CODES = {
  browser_offline: "UPSTREAM_UNAVAILABLE",
  browser_login_required: "AUTH_MISSING",
  browser_account_mismatch: "AUTH_INVALID",
  browser_setup_required: "AUTH_MISSING",
  browser_upgrade_required: "PRECONDITION_FAILED",
  browser_not_declared: "PRECONDITION_FAILED",
  browser_binding_mismatch: "PRECONDITION_FAILED",
  browser_source_duplicate_tabs: "PRECONDITION_FAILED",
} as const satisfies Record<string, ToolErrorCode>;

/** A failed step blocked by an unavailable dependency: the marked message and its code. */
export function dependencyUnavailableFailure(
  reason: keyof typeof REASON_CODES,
  message: string
): { status: "failed"; error_message: string; error_code: ToolErrorCode } {
  return {
    status: "failed",
    error_message: `${PREFIX}${reason}] ${message}`,
    error_code: REASON_CODES[reason],
  };
}

export function parseDependencyUnavailableError(
  value: string | null | undefined
): { reason: string; message: string; code: ToolErrorCode | null } | null {
  if (!value?.startsWith(PREFIX)) return null;
  const end = value.indexOf("] ", PREFIX.length);
  if (end < 0) return null;
  const reason = value.slice(PREFIX.length, end).trim();
  if (!reason) return null;
  const code = Object.hasOwn(REASON_CODES, reason)
    ? REASON_CODES[reason as keyof typeof REASON_CODES]
    : null;
  return { reason, message: value.slice(end + 2), code };
}
