import type { OperationFix } from "@lobu/core/contracts/tools/manage-operations";
import { operationFixInstruction } from "../tools/access-fix";
import { browserReopenInstruction } from "../connectors/browser-reopen";
import { TOOL_ERRORS, type ToolErrorCode } from "@lobu/core";

/**
 * Where agents report Lobu issues on this deployment: an organization's
 * published notification inbox, named by the operator in `LOBU_ISSUE_INBOX`
 * as `<organization>/<inbox>`. Unset (the self-hosted default) means there is
 * nowhere to report, and agents are not told to report. The value is
 * `lobu-team/product.issue` on Lobu Cloud.
 *
 * The MCP `send_feedback` tool sends a fixed data shape to this inbox
 * (`notifications/feedback-data.ts`), so the inbox's published schema must
 * accept it: declare `kind`, `expected`, `actual` and `evidence` with those
 * limits and require nothing else. Richer fields stay optional, sent through
 * `notifications.submit`. An inbox with a different schema still receives
 * reports that way, after `notifications.listInboxes` returns its schema;
 * `send_feedback` calls to it fail validation without storing anything.
 */
export interface IssueInbox {
	organization: string;
	inbox: string;
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
const INBOX_KEY = /^[a-z0-9][a-z0-9._-]{0,127}$/;

export function issueInbox(
	env: Record<string, string | undefined> = process.env,
): IssueInbox | null {
	const raw = env.LOBU_ISSUE_INBOX?.trim();
	if (!raw) return null;
	const [organization, inbox, ...rest] = raw.split("/");
	// A malformed value names no inbox; agents must not be sent to a guess.
	if (rest.length || !SLUG.test(organization ?? "") || !INBOX_KEY.test(inbox ?? ""))
		return null;
	return { organization, inbox };
}

/** The submit call an agent should make, for instructions and failed runs. */
export function issueInboxCall(target: IssueInbox): string {
	return `notifications.submit({ organization: "${target.organization}", inbox: "${target.inbox}", ... })`;
}

export interface OperationFailureOutcome {
	/** The terminal write logged it as an issue occurrence under its fingerprint. */
	recorded: boolean;
	/** Admission never let the run start, so nothing changed and a new key runs it. */
	notStarted?: boolean;
	errorCode?: ToolErrorCode | null;
	dependencyReason?: string;
	mayHaveChangedTarget?: boolean;
	repairVersion?: string;
	/** The next step in words, when no `fix` expresses it; it replaces the fix rendering. */
	recoveryInstruction?: string;
	fix?: OperationFix;
	connectorKey?: string;
	/**
	 * A browser connector reported `page_unrecognized`: the page was not laid out
	 * the way it knows, found before it acted, so nothing changed.
	 */
	pageUnrecognized?: boolean;
}

/** Run a refused operation again: what stopped it comes first, then a key that is not bound to the refusal. */
function notStartedStep(outcome: OperationFailureOutcome): string {
	const unblock = outcome.recoveryInstruction
		?? (outcome.fix ? operationFixInstruction(outcome.fix)
			: outcome.errorCode === "UPSTREAM_UNAVAILABLE" || outcome.errorCode === "PRECONDITION_FAILED"
				? "Resolve what the error describes first."
				: null);
	return `This run did not start, so nothing changed. ${unblock ? `${unblock} Then run` : "Run"} it again with a new idempotency_key; the same key replays this failure.`;
}

function recoveryStep(outcome: OperationFailureOutcome): string {
	if (outcome.notStarted) return notStartedStep(outcome);
	if (outcome.recoveryInstruction) return outcome.recoveryInstruction;
	if (outcome.fix) return operationFixInstruction(outcome.fix);
	if (outcome.dependencyReason === "browser_offline") {
		return browserReopenInstruction({ who: "the connection's owner" });
	}
	if (outcome.dependencyReason) {
		return "Resolve the browser state described in the error before starting a new run.";
	}
	const code = outcome.errorCode;
	if (code === "NOT_FOUND") return "Look up the target again and use the identifier returned by the connected service.";
	if (code === "VALIDATION") return "Check the operation's input schema and correct the rejected argument.";
	if (code === "AUTH_MISSING" || code === "AUTH_INVALID") return "Check the connection's authorization status and ask its owner to restore access if needed.";
	if (code === "RATE_LIMITED") return "Back off until the upstream rate limit resets. Honor Retry-After when available.";
	if (code && TOOL_ERRORS[code].retryable) return "Wait for the upstream service to recover before trying again.";
	if (outcome.repairVersion && outcome.connectorKey) {
		const source = JSON.stringify({ connector_key: outcome.connectorKey, version: outcome.repairVersion });
		return `Inspect the failing run and read client.connections.getConnectorSource(${source}). If the source confirms a defect and you are authorized to change it, validate the change with client.connections.validateConnectorSource. Update with client.connections.updateConnectorSource using the version you inspected as expected_version. Re-read the source if the version changed.`;
	}
	if (code && code !== "INTERNAL") return TOOL_ERRORS[code].message;
	return "Retrying the same input rarely helps unless the error says the failure is temporary.";
}

/**
 * Guidance returned with a run that ended without a result. Only a recorded
 * failure (one with a fingerprint, its issue grouping key) points at the issue
 * inbox: a cancelled or rejected run is not a Lobu defect. A browser connector
 * that did not recognize the page lets the agent finish the same action in the
 * browser; every other failure keeps the agent off raw browser steps.
 */
export function failedOperationNextAction(
	outcome: OperationFailureOutcome,
	target: IssueInbox | null = issueInbox(),
): string {
	const recovery = outcome.recorded && outcome.pageUnrecognized;
	const base = recovery
		? "The connector did not recognize the page and stopped before acting, so nothing changed; do not retry it. If you can use this workspace's chrome connection, you may finish this same action once in the browser: open the same target, check the signed-in account and that it is the right person or item, act, then reload and confirm the result. Chrome operations keep their own approval policy. If you cannot, tell the user what failed."
		: [
				outcome.mayHaveChangedTarget ? "Check the target's current state before repeating this write." : "",
				recoveryStep(outcome),
				"Do not substitute raw browser or shell steps for this operation without the user's consent. Tell the user what failed.",
			].filter(Boolean).join(" ");
	if (!outcome.recorded || !target) return base;
	const report = `With approval, send ${issueInboxCall(target)} with data.evidence.failure_fingerprint and the run IDs; notifications.listInboxes({ organization: "${target.organization}" }) returns the report schema. An MCP client that lists send_feedback can send a short report with it instead. Omit secrets and personal details.`;
	return recovery
		? `${base} Offer to report it so the connector gets fixed. ${report} For a detailed report put the controls you used, by their visible labels, in data.diagnosis.checked.`
		: `${base} If Lobu itself looks broken, offer the user a Lobu issue report. ${report}`;
}

/**
 * Guidance returned with a run whose wait ended before it reported a result.
 * Whether anything had claimed the run decides it: an unclaimed run never
 * started and, being terminal, never will, so running it again repeats nothing;
 * a claimed run may have acted before the wait ended, and its late result is
 * discarded, so only the target's own state says whether it did.
 */
export function timedOutOperationNextAction(claimed: boolean): string {
	return claimed
		? "This action started and the wait ended before it reported a result, so it may have taken effect; a result that arrives late is not recorded. Check the target's current state before running it again."
		: "This run was never picked up, so the action did not run, and it will not start later. Run it again with a new idempotency_key (the same key replays this timeout) once its device is online and free (the error says what the device was doing); if it stays unavailable, tell the user which device needs attention.";
}
