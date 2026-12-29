/**
 * Auto operations use the same append-only ledger cards as approval runs.
 * Their card starts at auto_approved because organization policy admitted
 * execution, then follows the shared completion and failure transitions.
 */

import { deepRedactSecrets, isSecretKey, REDACTED_SENTINEL, type ToolErrorCode } from "@lobu/core";
import type { ConnectorExecutionDiagnostics } from "@lobu/connector-worker/executor/interface";
import { getDb } from "../db/client";
import { ApprovalKind, approvalContext, highApprovalImpact, normalApprovalImpact } from "../utils/approval-context";
import type { ReviewTarget } from "./review-target";
import type { OperationDescriptor } from "./types";
import { operationFailureRunMetadata, recordOperationFailure } from "../runs/operation-failure";
import { runLeaseFence } from "../runs/run-lease";
import { supersedeActionEvent } from "../tools/admin/approval-events";

/**
 * The heading the caller gave its own script call, on the run and on its card.
 * It is the caller's claim about the request, never evidence of what it does.
 */
export const REQUEST_TITLE_METADATA_KEY = "request_title";

/** The same review details apply whether Ask is decided at admission or dispatch. */
export function connectorApprovalMetadata(
	connectionName: string,
	operation: Pick<OperationDescriptor, "name" | "annotations" | "input_schema">,
	input: Record<string, unknown>,
	/** What the input's internal references point at; see `describeReviewTarget`. */
	target: ReviewTarget | null,
) {
	// `x-hidden` marks a field as the connector's own plumbing. It stays in the
	// card's stored input, out of the fields a person is asked to review.
	const properties = (operation.input_schema?.properties ?? {}) as Record<string, { "x-hidden"?: unknown } | undefined>;
	return {
		...approvalContext(
			ApprovalKind.Connector,
			operation.annotations?.destructiveHint === true
				? highApprovalImpact(
					"This action can remove or irreversibly change data in the connected service.",
					["Lobu may not be able to undo the external change."],
				)
				: normalApprovalImpact(),
		),
		// Reserved, so no caller can set it and no generic view lists the page's title.
		...(target?.page ? { _lobu_review_page: target.page } : {}),
		review_fields: [
			{ key: "resource", value: "Connector operation" },
			{ key: "connection", value: connectionName },
			{ key: "operation", value: operation.name },
			...(target ? [{ key: "target", value: target.label }] : []),
			...Object.entries(input).filter(([key]) => properties[key]?.["x-hidden"] !== true).map(([key, value]) => ({
				key: `input_${key}`,
				value: value != null && isSecretKey(key) ? REDACTED_SENTINEL : deepRedactSecrets(value),
			})),
		],
	};
}

/**
 * Origin id of the dispatch card a non-queued operation run writes. Source
 * identity for the card, since `events.id` is a stored-version id that a
 * supersede re-mints; the queued branch's counterpart is `run_<id>_pending`.
 */
export function autoOperationCardOriginId(runId: number): string {
	return `run_${runId}_auto`;
}

/** `metadata.status` on a dispatch card that needed no human decision. */
export const AUTO_APPROVED_CARD_STATUS = "auto_approved";

export type InlineFailureDiagnostics = Pick<ConnectorExecutionDiagnostics, "outputTail" | "exitReason">;

export type InlineOperationTerminal =
	| { status: "completed"; output: Record<string, unknown> }
	| {
			status: "failed";
			errorMessage: string;
			output?: Record<string, unknown> | null;
			/** The typed cause, when the failure's structure names one. */
			errorCode?: ToolErrorCode;
			diagnostics?: InlineFailureDiagnostics;
			/** False when the failure is Lobu's own contention, not the connector's. */
			recordIssue?: boolean;
			/** The run never started: admission could not run it. */
			notStarted?: true;
	  };

/**
 * Land a gateway-executed operation run's terminal state AND its terminal card
 * in ONE transaction, so the ledger can never disagree with the run: a card
 * write that throws rolls the runs write back, and the caller retries or
 * reports the failure.
 *
 * Returns false when the lease fence matched no row — the run was cancelled,
 * reaped or re-claimed while this request was executing, and the durable row
 * is authoritative (see {@link runLeaseFence}).
 *
 * A run with no current card supersedes nothing and is NOT an error here:
 * `supersedeActionEvent` returns undefined for an auto run created by a pod
 * that predates the dispatch card, and refusing to terminalize it would strand
 * a live run. The fail-closed `requireApprovalCard` guard stays where it
 * belongs — on a managed approval DECISION, which always has a card.
 */
export async function terminalizeInlineOperationRun(
	runId: number,
	organizationId: string,
	claimedBy: string,
	terminal: InlineOperationTerminal,
): Promise<boolean> {
	const failed = await getDb().begin(async (tx) => {
		const diagnostics = terminal.status === "failed" ? terminal.diagnostics : undefined;
		const output = terminal.output ?? null;
		const errorMessage =
			terminal.status === "failed" ? terminal.errorMessage : null;
		const failureMetadata = terminal.status === "failed"
			? operationFailureRunMetadata({
					errorCode: terminal.errorCode,
					...(terminal.recordIssue === false ? { recordIssue: false as const } : {}),
					...(terminal.notStarted ? { notStarted: true as const } : {}),
				})
			: {};
		// `action_output` is written only when this terminal carries one. A
		// failure without output must leave the column alone rather than null
		// out a payload an earlier phase of the same run already persisted.
		const rows = await tx<{
			action_key: string | null;
			connector_key: string | null;
			parent_run_id: number | null;
		}>`
			UPDATE runs
			SET status = ${terminal.status},
			    completed_at = NOW(),
			    error_message = ${errorMessage}
			    ${diagnostics ? tx`, output_tail = ${diagnostics.outputTail || null}, exit_reason = ${diagnostics.exitReason}` : tx``}
			    ${output === null ? tx`` : tx`, action_output = ${tx.json(output)}`}
			    ${Object.keys(failureMetadata).length > 0 ? tx`, run_metadata = COALESCE(run_metadata, '{}'::jsonb) || ${tx.json(failureMetadata)}::jsonb` : tx``}
			WHERE id = ${runId}
			  AND organization_id = ${organizationId}
			  ${runLeaseFence(tx, claimedBy)}
			RETURNING action_key, connector_key, parent_run_id
		`;
		if (rows.length === 0) return null;
		await supersedeActionEvent(
			runId,
			organizationId,
			terminal.status,
			(operation) => `${operation} — ${terminal.status}`,
			(operation) =>
				terminal.status === "completed"
					? `Operation completed: ${operation}`
					: `Operation failed: ${operation} — ${terminal.errorMessage}`,
			terminal.status === "completed"
				? { output: terminal.output }
				: {
						error_message: terminal.errorMessage,
						...(output === null ? {} : { output }),
					},
			null,
			tx,
		);
		return rows[0];
	});
	if (!failed) return false;
	if (terminal.status === "failed" && terminal.recordIssue !== false && failed.connector_key && failed.action_key) {
		recordOperationFailure({
			runId,
			organizationId,
			connectorKey: failed.connector_key,
			operationKey: failed.action_key,
			errorMessage: terminal.errorMessage,
			errorCode: terminal.errorCode,
			parentRunId: failed.parent_run_id,
		});
	}
	return true;
}
