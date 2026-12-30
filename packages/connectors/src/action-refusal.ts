import type { ActionResult } from "@lobu/connector-sdk";

/** A failure an action names itself, with the code its run is recorded under. */
export class ActionRefusal extends Error {
  // Not `code`: a sign-in `code` thrown by a feed read also expires the connection.
  constructor(
    message: string,
    readonly errorCode: NonNullable<ActionResult["error_code"]>
  ) {
    super(message);
  }
}

/** An argument the action cannot use. */
export class InputError extends ActionRefusal {
  constructor(message: string) {
    super(message, "VALIDATION");
  }
}

/**
 * What an action's `execute` does with a caught error: a refusal becomes its
 * result. Anything else is rethrown, because the runtime reads an HTTP status, a
 * sign-in code or a failed browser step's code only from the thrown error.
 */
export function refusalResult(error: unknown): ActionResult {
  if (!(error instanceof ActionRefusal)) throw error;
  return { success: false, error: error.message, error_code: error.errorCode };
}
