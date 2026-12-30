import { DEVICE_QUERY_INLINE_KEY, DEVICE_QUERY_RESULT_KEY } from "../../../../lib/device-query-contract";
import { consumeDeviceQueryResult } from "../../../../lib/device-query-result";
import { failureRecovery } from "../../../../operations/failure-recovery";
import { parseDependencyUnavailableError } from "../../../../connectors/dependency-unavailable";
import { authorizeRecoveryAction } from '../../../../lib/browser-recovery';
import { BROWSER_VERIFY_OPERATION } from '@lobu/connector-sdk';
import { connectionBrowserGrant } from '../../../../connectors/browser-resource';
import { connectorRunEnv } from "@lobu/connector-worker/env";
import { ConnectorExecutionError } from "@lobu/connector-worker/executor/interface";
import { redactOutput } from "@lobu/connector-sdk/redact";
import { safeErrorDetails } from "../../../../utils/error-details";
import { executeCompiledConnector } from "@lobu/connector-worker/executor/runtime";
import { browserStepFailure, executionFailureCode, getErrorMessage, type ToolErrorCode } from "@lobu/core";
import { ExecuteAction, type ManageOperationsResult } from "../schemas";
import type { Static } from "@sinclair/typebox";
import { readGrantedScopesFromAuthData } from "../../../../auth/oauth/scopes";
import { leasedAutomationId } from "../../../../automations/automation-source";
import { resolveAutomationConnectionVisibilityUserId } from "../../../../authz/automation-connection-visibility";
import { compileConnectionRowVisibility } from "../../../../authz/connection-visibility";
import { allowlistRefusal, type ConnectorPolicyExplanation, type ConnectorPolicyPrincipal, type ConnectorPolicyResult, connectorPolicyNoteSuffix, explainConnectorPolicy, requesterPolicyExplanation, runsWithoutHold } from "../../../../authz/connector-policy";
import { type ActingPrincipal, resolveActingPrincipal, resolveConnectorPolicy } from "../../../../authz/entity-policy";
import { POLICY_CLASSIFY_METADATA_KEY, type PolicyClassifyLookup } from "../../../../authz/policy-classify";
import { evaluatePolicyCodeConditions, isAdmissionRetry, PolicyEvaluationNeeded } from "../../../../policies/custom";
import { applyRunConnectorPolicyAtClaim, classifyRunDestination, evaluateRunPolicies, POLICY_PAT_PRINCIPAL_METADATA_KEY, POLICY_PERSON_METADATA_KEY, resolveRunConnectorPolicy } from "../../../../authz/operation-run-policy";
import { hasClassifiableDestination } from "../../../../authz/destination-audience";
import { resolvePolicyPrincipal } from "../../../../authz/policy-principal";
import { isPersonInWebApp } from "../../../../auth/direct-user-context";
import { POLICY_PERSON_ID_METADATA_KEY, resolvePolicyPerson } from "../../../../authz/policy-person";
import { latestPolicyCodeResults, POLICY_CODE_METADATA_KEY, type PolicyCodeLookup } from "../../../../authz/policy-code";
import { POLICY_CONVERSATION_METADATA_KEY, type PolicyConversationRef, readPolicyConversation, resolvePolicyConversation } from "../../../../authz/policy-conversation";
import { authzScopeFromToolContext } from "../../../../authz/scope";
import { type DbClient, getDb } from "../../../../db/client";
import { chatAccessOfToolContext, DEVICE_ACCESS_REFUSED, decideDeviceAccess } from "../../../../authz/device-access";
import type { Env } from "../../../../index";
import {
	isDelegatedBrowserAffinityConnector,
} from "../../../../utils/connector-execution-placement";
import { currentMcpActivityAttribution, currentMcpActivityEventMetadata, normalizeMcpConversationTitle } from "../../../../lobu/stores/mcp-client-conversations";
import { callTool as callProxyTool } from "../../../../mcp-proxy/client";
import { resolveActionOrigin } from "../../../../notifications/action-origin";
import { type ActionApprovalNotificationContext, notifyActionApprovalNeeded } from "../../../../notifications/triggers";
import { resolveApprovalChatOrigin } from "../../approval-delivery";
import { getOperationForConnection } from "../../../../operations/connector-operations";
import {
	keepInlineRunLeaseAlive,
	LOST_LEASE_MESSAGE,
	runLeaseFence,
} from "../../../../runs/run-lease";
import {
	ADMISSION_RETRY_BACKOFF_MINUTES,
	ADMISSION_RETRY_METADATA_KEY,
	type AdmissionRetryTaskPayload,
	OPERATION_ADMISSION_RETRY_TASK,
} from "../../../../scheduled/task-definitions";
import { enqueueTasksInTransaction } from "../../../../scheduled/task-scheduler";
import {
	AUTO_APPROVED_CARD_STATUS,
	autoOperationCardOriginId,
	connectorApprovalMetadata,
	REQUEST_TITLE_METADATA_KEY,
	terminalizeInlineOperationRun,
} from "../../../../operations/operation-run-card";
import { ownerReviewAdapter, prepareOwnerReview, staleReview } from "../../../../operations/owner-review";
import { publishReviewPicture, takeReviewPicture } from "../../../../operations/review-picture";
import { describeReviewTarget, reviewInputSchema, reviewPictureRead } from "../../../../operations/review-target";
import { executeHttpOperation } from "../../../../operations/execute-http-operation";
import { prepareOperationFiles, resolveOperationFiles } from "../../../../operations/file-inputs";
import { validateOperationInput } from "../../../../operations/input-validation";
import { getMissingKnownOAuthScopes } from "../../../../operations/oauth-scope-readiness";
import type { OperationDescriptor } from "../../../../operations/types";
import {
	DEFAULT_PAGE_ACTIVATION_SECONDS,
	normalizePageActivationUrls,
} from "../../../../runs/page-activation";
import { createConnectorOperationRun } from "../../../../runs/queue-service";
import { describeOperationFailure, operationFailureMessage, recordOperationFailure } from "../../../../runs/operation-failure";
import {
	failedOperationNextAction,
	timedOutOperationNextAction,
} from "../../../../operations/issue-inbox";
import { getAuthProfileById } from "../../../../utils/auth-profiles";
import { isCloudMode } from "../../../../utils/cloud-mode";
import { findBundledConnectorFile } from "../../../../utils/connector-catalog";
import { resolveConnectorCodeForKey } from "../../../../utils/ensure-connector-installed";
import { quotaRefusal, quotaRefusalMessage, readQuotaRefusal, type QuotaRefusal } from "../../../../authz/operation-quota-admission";
import { ToolUserError, withFailureCode, withOfflineRefusal } from "../../../../utils/errors";
import { OPERATION_TARGET_NOT_FOUND_ERROR } from "../../helpers/connection-helpers";
import { resolveExecutionAuth } from "../../../../utils/execution-context";
import {
	deleteMaterializedArtifacts,
	materializeActionOutputAttachments,
} from "../../../../utils/inline-attachments";
import { insertEvent } from "../../../../utils/insert-event";
import { toPgText, toPgTextDeep } from "../../../../utils/pg-text";
import { buildResourcePermalink } from "../../../../utils/url-builder";
import { appendAccessFix, buildPolicyFix } from "../../../access-fix";
import { trackAutomationReaction } from "../../../../utils/automation-reactions";
import { executeConnectorOperation } from "../../../../operations/connector-delegation";
import { dispatchChromeActionToExtension } from "../../../../worker-api/dispatch-chrome-action";
import {
	deriveBrowserActionContext,
	deriveSdkBrowserActionContext,
} from "../../../../worker-api/browser-action-context";
import { requestSourceAttribution } from "../../../../worker-api/device-source-attribution";
import { operationTurnOrigin } from "../../../../operations/operation-outcome-followup";
import {
	type ChatTransportRunMetadata,
	deliverChatTransportSend,
} from "../../../../operations/chat-transport-send";
import { queueStandardWebhookDelivery } from "../../../../operations/standard-webhook-delivery";
import { resolveRunInitiator } from "../../../initiator";
import { isAutomationScriptCall } from "../../../access-control";
import type { ToolContext } from "../../../registry";
import { getOrgUrlContext } from "../../../view-urls";
import { waitForDeviceActionRun } from "../../device-action-wait";
import {
	type ConnectionRow,
	type InlineExecutionResult,
} from "./shared";
import { eventClientId } from "../../../../auth/event-client-id";
// The delete transaction takes FOR UPDATE on the connection before settling
// held runs. A concurrent Ask or Check must see its tombstone before queueing.
async function assertLiveConnectionForHold(
	sql: DbClient,
	organizationId: string,
	connectionId: number,
): Promise<void> {
	const [connection] = await sql`
		SELECT 1 FROM connections
		WHERE id = ${connectionId}
			AND organization_id = ${organizationId}
			AND deleted_at IS NULL
		FOR SHARE
	`;
	if (!connection) {
		throw new ToolUserError(
			`Connection ${connectionId} was deleted while this operation was being queued.`,
			409,
		);
	}
}

// Update the run to failed status and return the error result in one call.
// When `deferTerminalWrite` is set the runs write is skipped — the caller
// (approve's phase 2) persists the terminal state AND the card event in one
// transaction, so the executor must not commit the run terminal state first.
async function failRunInline(
	runId: number,
	organizationId: string,
	errorMsg: string,
	deferTerminalWrite: boolean,
	claimedBy: string,
	output?: Record<string, unknown>,
	errorCode?: ToolErrorCode,
	diagnostics?: Pick<ConnectorExecutionError, "outputTail" | "exitReason">,
	markers: { recordIssue?: false; notStarted?: true } = {},
): Promise<InlineExecutionResult> {
	// Connector code, scraped pages and upstream MCP servers all reach here as
	// raw text, so the message can carry NUL (0x00) that Postgres rejects (see
	// streamContent). Strip it at the terminal write the local_action and
	// mcp_tool backends share; executeHttpOperation sanitizes its own response.
	const message = toPgText(errorMsg);
	const reported =
		output && Object.keys(output).length > 0
			? (toPgTextDeep(output) as Record<string, unknown>)
			: undefined;
	if (!deferTerminalWrite) {
		const held = await terminalizeInlineOperationRun(
			runId,
			organizationId,
			claimedBy,
			{
				status: "failed",
				errorMessage: message,
				...(reported ? { output: reported } : {}),
				...(errorCode ? { errorCode } : {}),
				diagnostics,
				...markers,
			},
		);
		if (!held) return { status: "failed", error_message: LOST_LEASE_MESSAGE };
	}
	return {
		status: "failed",
		error_message: message,
		...(reported ? { output: reported } : {}),
		...(errorCode ? { error_code: errorCode } : {}),
		...(diagnostics ? { diagnostics } : {}),
		...(markers.recordIssue === false ? { record_issue: false as const } : {}),
		...(markers.notStarted ? { not_started: true as const } : {}),
	};
}

// Update the run to completed status and return the output in one call.
async function completeRunInline(
	runId: number,
	organizationId: string,
	output: Record<string, unknown>,
	deferTerminalWrite: boolean,
	claimedBy: string,
	operation: OperationDescriptor,
): Promise<InlineExecutionResult> {
	// Same NUL strip as failRunInline — `output` is connector- or upstream-MCP-
	// produced and lands in the jsonb `action_output` column. Sanitize before
	// returning too: approve's deferred phase 2 persists this value itself.
	const sanitized = toPgTextDeep(output) as Record<string, unknown>;
	// Inline runs publish their attachments for the same reason the worker lane
	// does it in /complete-action: `action_output` is jsonb that goes straight
	// back to the caller, so inline base64 would put a connector's file bytes in
	// the database AND in the requester's context instead of behind a
	// download_url. A connector that returns no `attachments` array is untouched.
	const { output: materialized, publishedArtifactIds } =
		await materializeActionOutputAttachments(runId, sanitized, {
			outputFiles:
				operation.backend_config.backend === "local_action"
					? operation.backend_config.outputFiles
					: undefined,
		});
	if (!deferTerminalWrite) {
		// Terminalize the run and supersede its dispatch card in ONE transaction,
		// so the ledger can never disagree with the run it describes. `materialized`
		// (not `sanitized`) is what gets persisted: attachments were already
		// published, so the row must carry the download_url form.
		const held = await terminalizeInlineOperationRun(
			runId,
			organizationId,
			claimedBy,
			{ status: "completed", output: materialized },
		);
		if (!held) {
			// Lost the lease: nothing references these artifacts and nothing ever
			// will, since the row that would have carried them was not written.
			await deleteMaterializedArtifacts(publishedArtifactIds);
			return { status: "failed", error_message: LOST_LEASE_MESSAGE };
		}
	}
	return { status: "completed", output: materialized };
}

/**
 * Build the `config` an inline connector action sees. Precedence low → high:
 * the connector run env (`connectorRunEnv`, the same whitelist a fleet worker
 * gets), then resolved connection credentials, then the connection's own
 * `config` (authoritative — mirrors the sync path's
 * `mergeEnv(env, connectionCredentials, feedConfig)`). Connection config is
 * last so an action can read e.g. a Deliveroo connection's `restaurants_url`.
 * Exported for unit testing the merge precedence.
 */
export function buildActionConfig(
	envStrings: Record<string, string | undefined>,
	connectionCredentials: Record<string, unknown>,
	connectionConfig: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
	return {
		...envStrings,
		...connectionCredentials,
		...(connectionConfig ?? {}),
	};
}

async function executeLocalActionInline(
	runId: number,
	organizationId: string,
	connection: ConnectionRow,
	operation: OperationDescriptor,
	actionInput: Record<string, unknown>,
	requesterUserId: string | null,
	abortSignal: AbortSignal | undefined,
	deferTerminalWrite: boolean,
	claimedBy: string,
): Promise<InlineExecutionResult> {
	const sql = getDb();

	const runRows =
		await sql`SELECT connector_version FROM runs WHERE id = ${runId} AND organization_id = ${organizationId} AND run_type = 'action' LIMIT 1`;
	const connectorVersion = (
		runRows[0] as { connector_version: string | null } | undefined
	)?.connector_version;

	let compiledCode: string;
	try {
		compiledCode = await resolveConnectorCodeForKey(
			connection.connector_key,
			organizationId,
			connectorVersion ?? null,
		);
	} catch (err) {
		return failRunInline(
			runId,
			organizationId,
			getErrorMessage(err),
			deferTerminalWrite,
			claimedBy,
			undefined,
			executionFailureCode(err),
		);
	}

	const { credentials, connectionCredentials, sessionState, httpAuth, onHttpFetch } =
		await resolveExecutionAuth({
			organizationId,
			connectionId: connection.id,
			authProfileId: Number(connection.auth_profile_id) || null,
			appAuthProfileId: Number(connection.app_auth_profile_id) || null,
			credentialDb: getDb(),
			logContext: { run_id: runId },
			logMessage: "Failed to resolve action credentials",
		});

	try {
		// The same whitelist a fleet worker hands connector code — never the
		// gateway's own env, which would expose ENCRYPTION_KEY, DATABASE_URL and
		// WORKER_API_TOKEN to whatever code this run executes.
		const envStrings = connectorRunEnv({
			organizationSupplied:
				findBundledConnectorFile(connection.connector_key) === null,
			cloud: isCloudMode(),
		});
		const result = await executeCompiledConnector({
			compiledCode,
			job: {
				mode: "action",
				actionKey:
					operation.backend_config.backend === "local_action"
						? operation.backend_config.actionKey
						: operation.operation_key,
				runId: String(runId),
				actionInput,
				// Merge the connection's own config (e.g. a Deliveroo connection's
				// `restaurants_url`) into the action config, the way a sync merges its
				// feed config. See buildActionConfig for the precedence.
				config: buildActionConfig(
					envStrings,
					connectionCredentials,
					connection.config as Record<string, unknown> | null,
				),
				env: envStrings,
				sessionState,
				browser: await connectionBrowserGrant(organizationId, connection.id, connectorVersion),
				credentials,
				httpAuth,
			},
			hooks: {
				onHttpFetch,
				// The caller's deadline or cancellation ends the guest too. Without it
				// a connector polling loop keeps dispatching browser steps for a caller
				// that already left, and each step is cancelled as soon as it is queued.
				signal: abortSignal,
				onOperationExecute: (request) =>
					executeConnectorOperation(
						{ parentRunId: runId, claimedBy, organizationId, request, abortSignal },
						handleExecute,
					),
				// Let an inline connector action drive the paired Owletto Chrome
				// extension (the Lobu Team Deliveroo connector scrapes restaurant
				// search + menu pages this way). The connector calls
				// `ctx.browser.dispatch(...)`; that surfaces here
				// and we resolve a chrome worker + run the device action in-process,
				// the same bridge syncs use over HTTP.
				onChromeDispatch: async (actionKey, actionInput) => {
					const dispatchResult = await dispatchChromeActionToExtension({
						organizationId,
						actionKey,
						actionInput,
						parentRunId: runId,
						visibilityUserId: requesterUserId,
						abortSignal,
					});

					if (dispatchResult.status !== "completed") {
						throw browserStepFailure(
							dispatchResult,
							`chrome action '${actionKey}' ${dispatchResult.status}`,
						);
					}
					return dispatchResult.output ?? {};
				},
			},
		});

		if (result.mode !== "action") {
			throw new Error(`Expected action result, got mode=${result.mode}`);
		}
		if (result.error !== undefined) {
			return failRunInline(
				runId,
				organizationId,
				result.error,
				deferTerminalWrite,
				claimedBy,
				result.output,
				result.error_code,
			);
		}
		return completeRunInline(
			runId,
			organizationId,
			result.output,
			deferTerminalWrite,
			claimedBy,
			operation,
		);
	} catch (error) {
		return failRunInline(
			runId,
			organizationId,
			getErrorMessage(error),
			deferTerminalWrite,
			claimedBy,
			undefined,
			executionFailureCode(error),
			error instanceof ConnectorExecutionError ? { outputTail: toPgText(error.outputTail), exitReason: error.exitReason } : undefined,
		);
	}
}

async function executeMcpToolInline(
	runId: number,
	organizationId: string,
	connection: ConnectionRow,
	operation: OperationDescriptor,
	actionInput: Record<string, unknown>,
	deferTerminalWrite: boolean,
	claimedBy: string,
): Promise<InlineExecutionResult> {
	if (operation.backend_config.backend !== "mcp_tool") {
		return {
			status: "failed",
			error_message: "Invalid MCP operation backend config",
		};
  }

	let result: Awaited<ReturnType<typeof callProxyTool>>;
	try {
		result = await callProxyTool(
    connection.connector_key,
    {
      upstream_url: operation.backend_config.upstreamUrl,
				tool_prefix: "",
    },
    organizationId,
    operation.backend_config.toolName,
			actionInput,
			connection.id,
  );
	} catch (error) {
		return failRunInline(
			runId,
			organizationId,
			getErrorMessage(error),
			deferTerminalWrite,
			claimedBy,
			undefined,
			executionFailureCode(error),
		);
	}

	if (result.isError) {
		const content = result.content.flatMap((item) => {
			const block = item as { type?: unknown; text?: unknown } | null;
			return block?.type === "text" && typeof block.text === "string"
				? [{ type: "text", text: block.text }]
				: [];
		});
		const output = safeErrorDetails({
			content,
			...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
		}, redactOutput) as Record<string, unknown>;
		return failRunInline(
			runId,
			organizationId,
			redactOutput(content[0]?.text ?? "Upstream MCP error"),
			deferTerminalWrite,
			claimedBy,
			output,
			result.errorCode,
		);
	}

	return completeRunInline(
		runId,
		organizationId,
		{
			content: result.content,
		} as Record<string, unknown>,
		deferTerminalWrite,
		claimedBy,
		operation,
	);
}

/**
 * Options for {@link executeOperationInline}.
 */
interface InlineExecutionOptions {
	/** Server-stamped metadata from the created or claimed run, even when input has no file references. */
	runMetadata: Record<string, unknown> | null | undefined;
	/**
	 * Skip the executor's terminal `runs` write. Used by approve's phase 2:
	 * the terminal run state and its card event must commit together, so the
	 * executor cannot commit the run terminal state on the pool first (that
	 * would leave a terminal run with no card when the card INSERT fails).
	 */
	deferTerminalWrite?: boolean;
	/**
	 * The owner this request claimed the run under. Required: every inline
	 * terminal write fences on it, and an optional fence value is a fence the
	 * next caller can forget.
	 */
	claimedBy: string;
	/**
	 * Which re-admission of an approved gateway run this is: 0 for the
	 * approval itself, then one per {@link ADMISSION_RETRY_BACKOFF_MINUTES} entry.
	 */
	admissionRetryAttempt?: number;
	/** After this boundary, an error may follow external execution; never re-park it. */
	onAdmitted?: () => void;
}

/** Lock timeouts on usage-limit counters retried before an inline run is deferred. */
const ADMISSION_LOCK_RETRIES = 3;

/**
 * Park an approved gateway run this request still owns for its next
 * re-admission: back to `pending` with its approval, unowned, and the retry
 * task enqueued on the same transaction. `run_at` is the reaper's claim clock
 * for an approved pending run, so it is set to the attempt time. False when
 * the run is not approved or this request no longer owns it.
 */
async function parkForAdmissionRetry(
	runId: number,
	organizationId: string,
	claimedBy: string,
	attempt: number,
): Promise<boolean> {
	const delaySeconds = ADMISSION_RETRY_BACKOFF_MINUTES[attempt - 1] * 60;
	return getDb().begin(async (tx) => {
		const [parked] = await tx`
			UPDATE runs SET status = 'pending', claimed_by = NULL, claimed_at = NULL,
				last_heartbeat_at = NULL,
				run_at = current_timestamp + (${delaySeconds}::int * interval '1 second'),
				run_metadata = COALESCE(run_metadata, '{}'::jsonb) || ${tx.json({ [ADMISSION_RETRY_METADATA_KEY]: attempt })}::jsonb
			WHERE id = ${runId} AND organization_id = ${organizationId}
				AND run_type = 'action' AND approval_status = 'approved'
				${runLeaseFence(tx, claimedBy)}
			RETURNING id
		`;
		if (!parked) return false;
		await enqueueTasksInTransaction<AdmissionRetryTaskPayload>(tx, [{
			name: OPERATION_ADMISSION_RETRY_TASK,
			payload: { organizationId, runId, attempt },
			opts: {
				idempotencyKey: `${OPERATION_ADMISSION_RETRY_TASK}:${runId}:${attempt}`,
				organizationId,
				delaySeconds,
			},
		}]);
		return true;
	});
}

/**
 * Busy usage-limit counters are workspace contention, not a connector failure.
 * A `local_action` run goes back to `pending` with its approval intact, for a
 * worker to claim and admit again, as an approved one does. An approved
 * gateway-executed run keeps its approval and is re-admitted by a durable task
 * after each backoff. A run that needed no approval, or an approved one out of
 * attempts, fails as a timeout that never started and is not recorded as a
 * connector issue.
 */
async function deferInlineAdmission(
	runId: number,
	organizationId: string,
	operation: OperationDescriptor,
	options: InlineExecutionOptions,
): Promise<InlineExecutionResult> {
	if (operation.backend === "local_action") {
		const [released] = await getDb()`
			UPDATE runs SET status = 'pending', claimed_by = NULL, claimed_at = NULL,
				last_heartbeat_at = NULL, run_at = current_timestamp
			WHERE id = ${runId} AND organization_id = ${organizationId}
				AND status = 'running' AND claimed_by = ${options.claimedBy}
			RETURNING id
		`;
		return released ? { status: "deferred" } : { status: "failed", error_message: LOST_LEASE_MESSAGE };
	}
	const attempt = options.admissionRetryAttempt ?? 0;
	if (attempt < ADMISSION_RETRY_BACKOFF_MINUTES.length &&
		await parkForAdmissionRetry(runId, organizationId, options.claimedBy, attempt + 1)) {
		return { status: "deferred" };
	}
	const message = attempt > 0
		? "Usage-limit counters stayed busy through every retry, so this approved operation did not run."
		: "Usage-limit counters stayed busy, so this operation did not run. Run it again with a new idempotency_key: the same key replays this failure.";
	return failRunInline(runId, organizationId, message, !!options.deferTerminalWrite, options.claimedBy, undefined, "UPSTREAM_TIMEOUT", undefined, { recordIssue: false, notStarted: true });
}

export async function executeOperationInline(
	runId: number,
	organizationId: string,
	connection: ConnectionRow,
	operation: OperationDescriptor,
	actionInput: Record<string, unknown>,
	requesterUserId: string | null,
	abortSignal: AbortSignal | undefined,
	options: InlineExecutionOptions,
): Promise<InlineExecutionResult> {
	// Who sees the destination is asked before the claim transaction locks the run.
	const destination = hasClassifiableDestination(operation)
		? await classifyRunDestination(organizationId, runId)
		: undefined;
  let admitted: boolean | undefined;
  let evaluate = false;
  for (let attempt = 0; admitted === undefined; attempt++) {
    try {
      // A custom usage limit runs here, outside the claim's locks.
      if (evaluate) await evaluateRunPolicies(organizationId, runId);
      admitted = await getDb().begin(sql => applyRunConnectorPolicyAtClaim({
        organizationId, runId, sql, claimedBy: options.claimedBy, destination,
      }));
    } catch (err) {
      // A usage-limit counter stayed locked past its lock_timeout, a custom
      // limit needs a fresh result, or the isolate could not run. Nothing was
      // charged or run; the next attempt starts a fresh transaction.
      if (!isAdmissionRetry(err)) throw err;
      if (attempt === ADMISSION_LOCK_RETRIES) return deferInlineAdmission(runId, organizationId, operation, options);
      evaluate = err instanceof PolicyEvaluationNeeded;
      if (!evaluate) await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 150));
    }
  }
	if (!admitted) {
		const [run] = await getDb()`SELECT status, approval_status, error_message, run_metadata FROM runs WHERE id = ${runId} AND organization_id = ${organizationId}`;
    const refusal=quotaRefusal(runId,run?.run_metadata);
    if (refusal) return {status:"cancelled",...refusal};
		if (run?.approval_status === "pending") return { status: "pending_approval" };
		// A claim-time Block settled the run with its reason. Nothing ran, so it
		// is a policy refusal, not a connector issue.
		if (run?.approval_status === "rejected" && run.status === "cancelled" && run.error_message) {
			return { status: "blocked", error_message: run.error_message, error_code: "PERMISSION", record_issue: false };
		}
		return { status: "blocked", error_message: "Operation was blocked or is no longer available for execution." };
	}
	options.onAdmitted?.();
	// Every backend below runs under this one lease refresher, so no inline
	// execution can be reaped as stale while it is still in flight.
	const stopHeartbeat = keepInlineRunLeaseAlive(
		runId,
		organizationId,
		options.claimedBy,
	);
	try {
		return await executeOperationInlineBackend(
			runId,
			organizationId,
			connection,
			operation,
			actionInput,
			requesterUserId,
			abortSignal,
			options,
		);
	} finally {
		stopHeartbeat();
	}
}

async function executeOperationInlineBackend(
	runId: number,
	organizationId: string,
	connection: ConnectionRow,
	operation: OperationDescriptor,
	actionInput: Record<string, unknown>,
	requesterUserId: string | null,
	abortSignal: AbortSignal | undefined,
	options: InlineExecutionOptions,
): Promise<InlineExecutionResult> {
	const deferTerminalWrite = options.deferTerminalWrite ?? false;
	try {
		actionInput = await resolveOperationFiles(actionInput, options.runMetadata);
	} catch (error) {
		return failRunInline(runId, organizationId, getErrorMessage(error), deferTerminalWrite, options.claimedBy, undefined, executionFailureCode(error));
	}
	if (operation.backend === "local_action") {
		return executeLocalActionInline(
			runId,
			organizationId,
			connection,
			operation,
			actionInput,
			requesterUserId,
			abortSignal,
			deferTerminalWrite,
			options.claimedBy,
		);
	}
	if (operation.backend === "chat_transport") {
		try {
			const delivered = await deliverChatTransportSend({
				organizationId,
				connectionId: connection.id,
				input: actionInput,
				runMetadata: options.runMetadata,
			});
			return delivered.ok
				? completeRunInline(runId, organizationId, delivered.output, deferTerminalWrite, options.claimedBy, operation)
				: failRunInline(runId, organizationId, delivered.error, deferTerminalWrite, options.claimedBy);
		} catch (error) {
			return failRunInline(runId, organizationId, getErrorMessage(error), deferTerminalWrite, options.claimedBy, undefined, executionFailureCode(error));
		}
	}
	if (operation.backend === "standard_webhook") {
		// The gateway sender owns the delivery from here: the run is parked with
		// its frozen request and stays non-terminal until the delivery ends.
		const queued = await queueStandardWebhookDelivery({
			runId,
			organizationId,
			connectionId: connection.id,
			input: actionInput,
			claimedBy: options.claimedBy,
		});
		if (queued.status === "queued") return { status: "deferred" };
		if (queued.status === "lost") return { status: "failed", error_message: LOST_LEASE_MESSAGE };
		const { failure } = queued;
		return failRunInline(runId, organizationId, failure.message, deferTerminalWrite, options.claimedBy, failure.output,
			failure.errorCode, undefined, { notStarted: true, ...(failure.recordIssue ? {} : { recordIssue: false as const }) });
	}
	if (operation.backend === "mcp_tool") {
		return executeMcpToolInline(
			runId,
			organizationId,
			connection,
			operation,
			actionInput,
			deferTerminalWrite,
			options.claimedBy,
		);
	}
	return executeHttpOperation(
		runId,
		organizationId,
		connection,
		operation,
		actionInput,
		abortSignal,
		deferTerminalWrite,
		options.claimedBy,
	);
}

/**
 * Entity ids an operation card links to: the connection's feed stamps, so an
 * operation lands on the same subjects its connector's data does. Shared by
 * the queued and the non-queued card writes — both cards are the same family
 * and must link identically.
 */
export async function resolveConnectionCardEntityIds(
	sql: DbClient,
	connectionId: number,
): Promise<number[]> {
	const feedRows = await sql`
      SELECT entity_ids FROM feeds
      WHERE connection_id = ${connectionId} AND deleted_at IS NULL AND entity_ids IS NOT NULL
      LIMIT 1
    `;
	// The driver hands back either a parsed array or the raw `{1,2}` literal,
	// depending on the column's declared type.
	const rawEntityIds =
		(feedRows[0] as { entity_ids: string | number[] } | undefined)
			?.entity_ids ?? null;
	if (rawEntityIds === null) return [];
	return typeof rawEntityIds === "string"
		? rawEntityIds.replace(/[{}]/g, "").split(",").filter(Boolean).map(Number)
		: rawEntityIds.map(Number);
}

function pendingApprovalMessage(
	operationName: string,
	policy: ConnectorPolicyExplanation | null,
): string {
	return `Operation '${operationName}' requires approval${policy ? connectorPolicyNoteSuffix(policy) : "."} Share the approval_url with the user to confirm.`;
}

/** Return the durable approval card after admission or a policy change. */
async function pendingApprovalResult(
	runId: number,
	operationName: string,
	ctx: ToolContext,
): Promise<ManageOperationsResult> {
	const sql = getDb();
	const eventRows = await sql<{ id: number; policy: ConnectorPolicyExplanation | null }>`
		SELECT id, metadata->'policy' AS policy
		FROM events
		WHERE organization_id = ${ctx.organizationId}
		  AND run_id = ${runId}
		  AND interaction_type = 'approval'
		ORDER BY id DESC
		LIMIT 1
	`;
	const policy = eventRows[0]?.policy ?? null;
	const { ownerSlug: orgSlug, baseUrl } = await getOrgUrlContext(ctx);
	const approvalUrl = buildResourcePermalink(
		orgSlug,
		{ kind: "run", runId },
		baseUrl,
	);
	return {
		action: "execute",
		run_id: runId,
		...(eventRows[0] ? { event_id: Number(eventRows[0].id) } : {}),
		approval_url: approvalUrl,
		status: "pending_approval",
		message: pendingApprovalMessage(operationName, policy),
		...(policy ? { policy: requesterPolicyExplanation(policy) } : {}),
	};
}

/** A run held by a Check: its requester confirms or withdraws it. */
async function pendingCheckResult(
	runId: number,
	operationName: string,
	ctx: ToolContext,
	held?: ConnectorPolicyExplanation,
): Promise<ManageOperationsResult> {
	const sql = getDb();
	const [run] = await sql<{ expires_at: Date; policy_principal_kind: string | null; policy_principal_id: string | null }>`
		SELECT expires_at, policy_principal_kind, policy_principal_id
		FROM runs WHERE id = ${runId} AND organization_id = ${ctx.organizationId}
	`;
	if (!run) throw new Error(`Check run ${runId} disappeared after creation.`);
	// A replay explains the hold under the current policy, which confirm
	// re-evaluates anyway.
	let policy = held;
	if (!policy) {
		const [current, principal] = await Promise.all([
			resolveRunConnectorPolicy({ organizationId: ctx.organizationId, runId, sql }),
			resolvePolicyPrincipal(sql, ctx.organizationId, { kind: run.policy_principal_kind, id: run.policy_principal_id }),
		]);
		policy = explainConnectorPolicy(current ?? { effect: "check", ruleIds: [], rules: [], reason: "guardrail" }, principal);
	}
	return {
		action: "execute",
		run_id: runId,
		status: "pending_check",
		expires_at: new Date(run.expires_at).toISOString(),
		message: `Operation '${operationName}' is held by a workspace check${connectorPolicyNoteSuffix(policy)} If this action meets the rule, call operations.confirm({ run_id: ${runId}, statement }) with one sentence saying why. Otherwise call operations.cancel(${runId}) and try a corrected version.`,
		policy: requesterPolicyExplanation(policy),
	};
}

/**
 * Write the ledger card of a run that no person decides: an Auto or Log run
 * at execute, or a Check run its requester confirmed. A device run born
 * failed (manifest admission) gets its terminal card here instead.
 */
export async function insertDispatchCard(
	tx: DbClient,
	p: {
		ctx: ToolContext;
		connection: ConnectionRow;
		operation: OperationDescriptor;
		input: Record<string, unknown>;
		cardEntityIds: number[];
		runId: number;
		/** The deciding policy, plus the confirmation for a Check. */
		policy: ConnectorPolicyResult & { check?: { statement: string; confirmed_at: string } };
		/** Who the policy decided for, so the card's rule buttons act for that caller. */
		principal: ConnectorPolicyPrincipal;
		/** The caller's own heading for the request, as its run stores it. */
		requestTitle: string | null;
		/** Set when the run was born failed. */
		failedMessage: string | null;
		/**
		 * The Automation the run row records (`runs.automation_id`). Supersedes
		 * inherit it, so the whole card chain names the Automation that acted.
		 */
		automationId: number | null;
	},
): Promise<number> {
	const { ctx, connection, operation, input, runId } = p;
	const policy = { ...p.policy, principal: p.principal };
	const bornFailed = p.failedMessage !== null;
	const initiator = resolveRunInitiator(ctx);
	const event = await insertEvent(
		{
			entityIds: p.cardEntityIds,
			organizationId: ctx.organizationId,
			originId: autoOperationCardOriginId(runId),
			title: bornFailed
				? `${operation.name} — failed`
				: `${operation.name} — dispatched`,
			content: bornFailed
				? `Operation failed: ${operation.name}${p.failedMessage ? ` — ${p.failedMessage}` : ""}`
				: `Operation dispatched: ${operation.name}`,
			semanticType: "operation",
			connectorKey: connection.connector_key,
			connectionId: connection.id,
			runId,
			automationId: p.automationId,
			interactionType: "approval",
			// Pre-approved by the organization policy: it granted this
			// operation standing approval, which is the same fact
			// `runs.approval_status='auto'` records. No decision is pending, so
			// the chain starts one state later than a queued run's.
			interactionStatus: bornFailed ? "failed" : "approved",
			interactionError: bornFailed ? p.failedMessage : null,
			interactionInputSchema:
				(operation.input_schema as Record<string, unknown> | undefined) ??
				null,
			interactionInput: input,
			metadata: {
				operation_key: operation.operation_key,
				operation_name: operation.name,
				action_key: operation.operation_key,
				action_name: operation.name,
				operation_input: input,
				action_input: input,
				input_schema: operation.input_schema ?? null,
				// No approval_context and no review_fields: nothing here is
				// awaiting review, and offering review affordances for a decision
				// that was already made by configuration would be a lie.
				status: bornFailed ? "failed" : AUTO_APPROVED_CARD_STATUS,
				policy,
				...(p.failedMessage ? { error_message: p.failedMessage } : {}),
				...(p.requestTitle ? { [REQUEST_TITLE_METADATA_KEY]: p.requestTitle } : {}),
				connection_name: connection.display_name ?? connection.connector_key,
				run_id: runId,
				initiator: {
					kind: initiator.initiatorKind,
					...initiator.initiatorRef,
				},
				...currentMcpActivityEventMetadata(ctx),
			},
			authorName: ctx.clientId ?? "agent",
			clientId: eventClientId(ctx),
		},
		{ sql: tx },
	);
	return Number(event.id);
}

/**
 * A run cancelled before it started because a policy blocked it at its claim,
 * or its approval was rejected, answers as a Block at admission does: a
 * PERMISSION refusal carrying the stored reason, never a failed run. Unlike an
 * admission Block it has a run, whose id it keeps for operations.getRun.
 */
function policyBlockedResult(runId: number, errorMessage: string): ManageOperationsResult {
	return withFailureCode({ error: errorMessage, run_id: runId }, "PERMISSION");
}

export function quotaRefusedResult(runId:number, refusal:QuotaRefusal) {
  return {action:"execute" as const,status:"cancelled" as const,
    error:quotaRefusalMessage(refusal),
    error_code:"RATE_LIMITED" as const,run_id:runId,reason:refusal.reason,retry_at:refusal.retry_at};
}

async function replayExistingOperationRun(
	claim: Awaited<ReturnType<typeof createConnectorOperationRun>>,
	connectorKey: string,
	operation: OperationDescriptor,
	ctx: ToolContext,
  temporaryQuery = false,
): Promise<ManageOperationsResult> {
	const operationName = operation.name;
	if (claim.approvalStatus === "pending" && claim.status === "pending") {
		return pendingApprovalResult(claim.runId, operationName, ctx);
	}
	if (claim.approvalStatus === "check" && claim.status === "pending") {
		return pendingCheckResult(claim.runId, operationName, ctx);
	}

	if (claim.status === "completed") {
		let output = claim.actionOutput;
		if (temporaryQuery) {
			output = ctx.userId
				? await consumeDeviceQueryResult(claim.runId, ctx.organizationId, { userId: ctx.userId })
				: null;
		}
		return {
			action: "execute",
			run_id: claim.runId,
			status: "completed",
			output: output ?? {},
		};
	}
	if (claim.status === "timeout") {
		return timedOutExecuteResult(
			claim.runId,
			claim.errorMessage ?? `Run ${claim.runId} timed out.`,
			claim.claimedBy !== null,
		);
	}
	if (["pending", "claimed", "running"].includes(claim.status)) {
		return {
			action: "execute",
			run_id: claim.runId,
			status: "in_progress",
			message: `Operation run ${claim.runId} is ${claim.status === "pending" ? "queued and waiting for execution" : "in progress"}. Read operations.getRun(${claim.runId}) for its result.`,
		};
	}
  if (claim.status==="cancelled") {
    const refusal=await readQuotaRefusal(ctx.organizationId,claim.runId);
    if (refusal) return quotaRefusedResult(claim.runId,refusal);
    if (claim.approvalStatus==="rejected") return policyBlockedResult(claim.runId, claim.errorMessage ?? `Run ${claim.runId} was blocked by policy.`);
  }
	// Only a failed run whose terminal write recorded it is an issue
	// occurrence; a cancelled or rejected run, or a failure that was not the
	// connector's, carries no fingerprint.
	return failedExecuteResult(
		claim.runId,
		claim.status === "failed"
			? operationFailureMessage(claim.runId, claim.errorMessage)
			: claim.errorMessage ?? `Run ${claim.runId} ended with status '${claim.status}'.`,
		claim.actionOutput,
		connectorKey,
		ctx,
		operation,
		claim.status === "failed" && claim.failure.issueRecorded,
		claim.errorCode,
		claim.status === "failed" && claim.failure.notStarted,
	);
}

/**
 * A run whose wait ended before it reported a result. `claimed` is whether an
 * executor had taken the run, which is what decides if the action may already
 * have taken effect and so what `next_action` advises.
 */
function timedOutExecuteResult(
	runId: number,
	errorMessage: string,
	claimed: boolean,
): ManageOperationsResult {
	return {
		action: "execute",
		run_id: runId,
		status: "timeout",
		error_message: errorMessage,
		next_action: timedOutOperationNextAction(claimed),
	};
}

// The device waiter defaults missing output to {}. Omit that sentinel so a
// bare failure keeps its old shape.
function reportedOutput(output: unknown): { output?: unknown } {
	if (output == null) return {};
	if (typeof output === "object" && !Array.isArray(output) && Object.keys(output).length === 0) return {};
	return { output };
}

/**
 * A run that ended without a result, as the caller sees it. When `recorded`,
 * the terminal write logged it as an issue occurrence and `failure_fingerprint`
 * is the grouping key it used, so a report that cites it joins that issue.
 * `next_action` says what to do instead of retrying.
 */
async function failedExecuteResult(
	runId: number,
	errorMessage: string,
	output: unknown,
	connectorKey: string,
	ctx: ToolContext,
	operation: OperationDescriptor,
	recorded: boolean,
	/** Why the run failed, when it recorded a typed code: an admission refusal, a device's report or an inline failure's structure. */
	errorCode?: ToolErrorCode | null,
	/** Admission never let the run start, so nothing changed. */
	notStarted = false,
): Promise<ManageOperationsResult> {
	const dependency = parseDependencyUnavailableError(errorMessage);
	const pageUnrecognized = operation.backend_config.backend === "local_action" &&
		operation.backend_config.browser === true &&
		(output as { code?: unknown } | null)?.code === "page_unrecognized";
	const recovery = (recorded || notStarted) && !pageUnrecognized
		? await failureRecovery(runId, connectorKey, ctx, errorCode, dependency?.reason, operation.backend === "local_action")
		: {};
	const failed: ManageOperationsResult = {
		action: "execute",
		run_id: runId,
		status: "failed",
		error_message: dependency?.message ?? errorMessage,
		...(recovery.fix ? { fix: recovery.fix } : {}),
		...(recorded
			? {
					failure_fingerprint: describeOperationFailure({
						connectorKey,
						operationKey: operation.operation_key,
						errorMessage,
						...(errorCode ? { errorCode } : {}),
					}).fingerprint,
				}
			: {}),
		next_action: failedOperationNextAction({
			recorded,
			notStarted,
			pageUnrecognized,
			errorCode,
			dependencyReason: dependency?.reason,
			mayHaveChangedTarget: recorded && !notStarted && operation.kind === "write",
			connectorKey,
			...recovery,
		}),
		...reportedOutput(output),
	};
	// Busy usage-limit counters are also unrecorded and not started, but they are
	// Lobu's own trouble, so the script tool still counts those.
	if (notStarted && !recorded && errorCode === "UPSTREAM_UNAVAILABLE") withOfflineRefusal(failed);
	return errorCode ? withFailureCode(failed, errorCode) : failed;
}

// Device-bound execution inserts a pending run and waits for the device worker
// (Chrome extension / Mac bridge / etc.) to claim it and post completion.
export async function handleExecute(
	args: Static<typeof ExecuteAction>,
	ctx: ToolContext,
	_env: Env,
	delegation?: {
		actor: ActingPrincipal;
		/** The person stamped on the parent run, whom its connector's calls count against. */
		person: string | null;
		/** The conversation stamped on the parent run, which its connector's calls are made in. */
		conversation: PolicyConversationRef | null;
		assertActive: (sql: DbClient) => Promise<void>;
	},
	/**
	 * Set only by the conversations send route: the agent whose bindings fence
	 * a `chat_transport` run. No other caller can run such an operation.
	 */
	chatTransport?: ChatTransportRunMetadata,
  /** A synchronous SQL read can only dispatch without a human hold. */
  synchronousQuery = false,
): Promise<ManageOperationsResult> {
	const sql = getDb();
	const browserContext = deriveBrowserActionContext(ctx);
	const sdkBrowserContext = browserContext
		? undefined
		: deriveSdkBrowserActionContext(ctx);
	let runMetadata: Record<string, unknown> | undefined = browserContext
		? { browser_context: browserContext }
		: undefined;
	if (
		args.idempotency_key != null &&
		args.idempotency_key !== args.idempotency_key.trim()
	) {
		throw new ToolUserError(
			"idempotency_key must not have leading or trailing whitespace.",
			422,
		);
	}
	const visibilityUserId = await resolveAutomationConnectionVisibilityUserId(
		ctx,
		sql,
	);
	const visibility = compileConnectionRowVisibility(
		{
			...authzScopeFromToolContext(ctx),
			principal: visibilityUserId,
		},
		"c",
	);
	const visibleRows = await sql.unsafe<{ visibility: string }>(
		`SELECT c.visibility
		 FROM connections c
		 WHERE c.organization_id = $1
		   AND c.id = $2
		   AND c.deleted_at IS NULL
		   ${visibility}
		 LIMIT 1`,
		[ctx.organizationId, args.connection_id],
	);
	if (visibleRows.length === 0) {
		return withFailureCode({
			error: OPERATION_TARGET_NOT_FOUND_ERROR,
		}, "NOT_FOUND");
	}
	const resolved = await getOperationForConnection(
		ctx.organizationId,
		args.connection_id,
		args.operation_key,
	);
	if (!resolved) {
		return withFailureCode({
			error: `Invalid operation_key '${args.operation_key}' for this connection. Call operations.listAvailable({ connection_id: ${args.connection_id} }) and copy the returned operation_key exactly; do not derive it from the display name.`,
		}, "VALIDATION");
	}

	const { connection, operation } = resolved;
  const temporaryQuery = connection.device_worker_id !== null &&
    connection.connector_manifest_backed &&
    connection.device_query_action === operation.operation_key;
  if (synchronousQuery && (!temporaryQuery || operation.kind !== "read" || connection.status !== "active")) {
    return withFailureCode({ error: "The device connection has no active SQL query action." }, "NOT_FOUND");
  }
  if (temporaryQuery) {
    if (args.activation) return withFailureCode({ error: "SQLite queries cannot use page activation." }, "VALIDATION");
    runMetadata = { ...runMetadata, [DEVICE_QUERY_RESULT_KEY]: true,
      ...(synchronousQuery && { [DEVICE_QUERY_INLINE_KEY]: true }) };
  }
	if (operation.backend === "chat_transport") {
		if (!chatTransport || delegation) {
			return withFailureCode({
				error: `Operation '${operation.operation_key}' is delivered by the chat transport: an agent's send_message creates it. It is not directly executable.`,
			}, "VALIDATION");
		}
		runMetadata = { ...runMetadata, chat_transport: chatTransport };
	}
	// A delegated call cannot recurse into another compiled connector or bypass
	// the browser adapter's origin/account/page-activation restrictions.
	if (
		delegation &&
		(!connection.connector_manifest_backed ||
			!connection.device_worker_id ||
			connection.device_platform === "chrome-extension")
	) {
		return withFailureCode({ error: "Connector operations require a pinned native device connection. Use ctx.browser for browser operations." }, "VALIDATION");
	}
	if (connection.status !== "active" && !(connection.status === "pending_auth" && operation.operation_key === BROWSER_VERIFY_OPERATION && await connectionBrowserGrant(ctx.organizationId, connection.id))) {
		return withFailureCode({ error: `Connection is ${connection.status}, must be active` }, "VALIDATION");
	}

	const requiredScopes = operation.required_scopes ?? [];
	if (requiredScopes.length > 0) {
		const authProfile = await getAuthProfileById(
			ctx.organizationId,
			connection.auth_profile_id,
		);
		const missingScopes = getMissingKnownOAuthScopes(
			readGrantedScopesFromAuthData(authProfile?.auth_data),
			Object.hasOwn(authProfile?.auth_data ?? {}, "granted_scopes"),
			requiredScopes,
		);
		if (missingScopes.length > 0) {
			return withFailureCode({
				error: `Operation '${operation.operation_key}' requires additional OAuth consent for scope(s): ${missingScopes.join(", ")}. Reauthorize the connection and complete consent, then retry operations.execute with the same arguments. The operation will not resume automatically.`,
			}, "AUTH_INVALID");
		}
	}

	let input = args.input ?? {};
	// A caller-provided automation_source is only an attribution hint. Durable
	// feedback must follow the server-stamped Automation execution context.
	const reactionAutomationId = ctx.actingAutomationId ?? null;
	const reactionSourceRunId = ctx.actingRunId ?? null;
	const trackOperationReaction = async (runId: number): Promise<void> => {
		if (reactionAutomationId === null || reactionSourceRunId === null) return;
		await trackAutomationReaction({
			organizationId: ctx.organizationId,
			automationId: reactionAutomationId,
			sourceRunId: reactionSourceRunId,
			reactionType: "action_executed",
			toolName: "manage_operations",
			toolArgs: {
				operation_key: args.operation_key,
				connection_id: args.connection_id,
				input,
			},
			runId,
		});
	};
	const validationError = validateOperationInput(operation, input);
	if (validationError) {
		return withFailureCode({
			error: `Invalid input for operation '${operation.operation_key}': ${validationError}`,
		}, "VALIDATION");
	}

	// A declared Automation is whose rules apply only while this caller holds
	// its run's window lease; otherwise the caller stays itself.
	const actor = delegation?.actor ?? await resolveActingPrincipal(sql, {
		organizationId: ctx.organizationId,
		userId: ctx.userId,
		agentId: ctx.agentId,
		explicitAutomationId: await leasedAutomationId(sql, ctx, args.automation_source),
		sessionAutomationId: ctx.actingAutomationId ?? null,
		appId: ctx.appPrincipalId ?? null,
	});
	// Rules stop agents, apps and Automations, never a person in the web app.
	// A delegated step answers to the parent run's requester instead.
	const person = !delegation && isPersonInWebApp(ctx);
	// Who a per-person usage limit counts this call against; a delegated step
	// counts against its parent's person.
	const personId = delegation ? delegation.person : await resolvePolicyPerson(sql, ctx, actor);
	// The Lobu-managed agent turn this call is made in, from the verified turn
	// context only; a delegated step is made in its parent's.
	const conversation = delegation ? delegation.conversation : resolvePolicyConversation(ctx);
	// Classify the same normalized input that the run persists and replays.
	const preparedFiles = await prepareOperationFiles(input, operation.input_schema, ctx);
	input = preparedFiles.input;
	if (preparedFiles.claims.length > 0) {
		const fileValidationError = validateOperationInput(operation, input);
		if (fileValidationError) throw new ToolUserError(`Invalid stored file metadata: ${fileValidationError}`, 422);
		runMetadata = { ...runMetadata, input_files: preparedFiles.claims };
	}
	// Classify conditions run here, before any run lock; the run keeps their
	// results so claim, approval and dispatch replay them.
	const classify: PolicyClassifyLookup = { live: true, results: [] };
	// Code conditions run here too, on the facts the run stores; its claim
	// re-reads them and evaluates again only if they changed.
	const codeLookup = (operationKey: string, input: Record<string, unknown>): PolicyCodeLookup => ({
		mode: "live",
		results: [],
		facts: async () => ({
			connector: connection.connector_key,
			operation: operationKey,
			connection_id: connection.id,
			input,
			caller: { kind: actor.kind, id: actor.id },
			person: personId,
			conversation: await readPolicyConversation(sql, ctx.organizationId, conversation),
		}),
		evaluate: (requests, facts) => evaluatePolicyCodeConditions(ctx.organizationId, requests, facts),
	});
	const code = codeLookup(operation.operation_key, input);
	const policyFor = (
		operation: OperationDescriptor,
		input: Record<string, unknown>,
		classify: PolicyClassifyLookup,
		code: PolicyCodeLookup,
	) => resolveConnectorPolicy({
		organizationId: ctx.organizationId,
		connectionId: connection.id,
		operation,
		actor,
		appPrincipalId: ctx.appPrincipalId ?? null,
		person,
		input,
		destination: { live: true, seen: [] },
		classify,
		code,
		sql,
	});
	const [policy, principal] = await Promise.all([
		policyFor(operation, input, classify, code),
		resolvePolicyPrincipal(sql, ctx.organizationId, actor),
	]);
	if (policy.effect === "deny") {
		const refusal = policy.reason === "allowlist"
			? allowlistRefusal(operation.operation_key)
			: `Policy blocks '${operation.operation_key}' for this principal${connectorPolicyNoteSuffix(policy)}`;
		// A rule or allowed-actions list is lifted on the Policies page; an
		// unresolved caller or unavailable operation is not a rule to edit.
		const fix =
			policy.reason === "allowlist" || policy.reason === "matched_rule" || policy.reason === "guardrail"
				? await buildPolicyFix(
					{
						reason: policy.reason,
						organizationId: ctx.organizationId,
						connectionId: connection.id,
						appPrincipalId: ctx.appPrincipalId ?? null,
						memberRole: ctx.memberRole,
					},
					ctx,
				)
				: null;
		return withFailureCode({
			error: appendAccessFix(refusal, fix),
			policy: requesterPolicyExplanation(explainConnectorPolicy(policy, principal)),
			...(fix ? { fix } : {}),
		}, "PERMISSION");
	}
	// A device-pinned connection runs on one member's own machine
	// (authz/device-access.ts). Block above still wins; `ask_owner` queues for
	// the existing approval flow, which the device owner decides. Native device
	// execution (a device pin or a connector runtime) is what places work on
	// the device, so only that gates the device-access decision — matching
	// `executesOnDevice` below and the connector-pushdown admission check.
	const deviceAccess = (connection.device_worker_id !== null || connection.connector_runtime !== null)
		? decideDeviceAccess(chatAccessOfToolContext(ctx))
		: "run";
	if (deviceAccess === "refuse") {
		return withFailureCode({ error: DEVICE_ACCESS_REFUSED }, "PERMISSION");
	}
  if (synchronousQuery && (deviceAccess !== "run" || !runsWithoutHold(policy.effect))) {
    return withFailureCode({
      error: "This SQLite query requires approval. Use operations.execute to request approval from the device owner.",
    }, "PERMISSION");
  }
	// Denied operations must not publish a copy of an adopted run artifact.
	await preparedFiles.publishAdoptions();
	const notificationContext: ActionApprovalNotificationContext = {
		// The card spells out the operation's input. For a private connection it
		// stays out of a shared conversation and goes to the requester directly.
		...(visibleRows[0].visibility === "org" || ctx.sourceContext?.chatAccess === "member"
			? await resolveApprovalChatOrigin(ctx)
			: {}),
		requesterUserId: visibilityUserId ?? ctx.userId ?? null,
		mcpActivity: currentMcpActivityAttribution(ctx),
		actionOrigin: await resolveActionOrigin(ctx),
	};
	// A chat turn's run remembers the conversation that asked, so an outcome
	// that arrives after an approval wait can continue it
	// (operations/operation-outcome-followup.ts).
	const turnOrigin = await operationTurnOrigin(ctx);
	const patPrincipalId = ctx.appPrincipalId?.startsWith("pat:") ? ctx.appPrincipalId : null;
	const requestTitle = normalizeMcpConversationTitle(ctx.sdkInvocation?.title ?? "") || null;
	// Who asks and what policy found out: a run's claim decides again from these alone.
	const policyMetadata = (classify: PolicyClassifyLookup, code: PolicyCodeLookup) => ({
		...(patPrincipalId ? { [POLICY_PAT_PRINCIPAL_METADATA_KEY]: patPrincipalId } : {}),
		...(person ? { [POLICY_PERSON_METADATA_KEY]: true } : {}),
		...(personId ? { [POLICY_PERSON_ID_METADATA_KEY]: personId } : {}),
		...(conversation ? { [POLICY_CONVERSATION_METADATA_KEY]: conversation } : {}),
		...(classify.results.length > 0 ? { [POLICY_CLASSIFY_METADATA_KEY]: classify.results } : {}),
		...(code.results.length > 0 ? { [POLICY_CODE_METADATA_KEY]: latestPolicyCodeResults(code.results) } : {}),
		source_attribution: requestSourceAttribution(ctx),
	});
	runMetadata = {
		...runMetadata,
		...(requestTitle ? { [REQUEST_TITLE_METADATA_KEY]: requestTitle } : {}),
		...policyMetadata(classify, code),
		approval_notification: notificationContext,
		...(turnOrigin ? { turn_origin: turnOrigin } : {}),
	};
	if (connection.connector_manifest_backed && connection.device_platform === 'chrome-extension') {
		const control = await authorizeRecoveryAction({ scope: { ...authzScopeFromToolContext(ctx), principal: visibilityUserId },
			automationId: ctx.actingAutomationId, flowId: browserContext?.flow_id, connectionId: connection.id, action: operation.operation_key, input });
		if (control) runMetadata = { ...runMetadata, browser_recovery_control: control };
	}
	// Only a caller that can judge and reach operations.confirm is held for a
	// Check. A delegated connector step has no confirm path, and an Automation
	// script cannot judge, so its Check is asked of a person instead. An agent's
	// chat send confirms from the turn's MCP session, which acts as the agent:
	// a send for an Automation turn is held for that Automation, which the
	// session cannot confirm as, so it is asked too.
	const canConfirm = !delegation && !isAutomationScriptCall(ctx) &&
		!(chatTransport && ctx.actingAutomationId != null);
	const shouldQueue = policy.effect === "approval" || deviceAccess === "ask_owner" ||
		(policy.effect === "check" && !canConfirm);
	const holdForCheck = !shouldQueue && policy.effect === "check";
	const policyExplanation = explainConnectorPolicy(policy, principal, deviceAccess === "ask_owner");
	const activation = args.activation
		? {
				kind: args.activation.kind,
				urls: normalizePageActivationUrls(args.activation.urls),
				expiresInSeconds:
					args.activation.expires_in_seconds ??
					DEFAULT_PAGE_ACTIVATION_SECONDS,
			}
		: undefined;
	// Activation is claimed by the owning user's own browser; a run with no
	// resolvable owner could never match a worker and would park until timeout.
	if (activation && !visibilityUserId) {
		throw new ToolUserError(
			"Page activation requires an operation owned by a resolvable user.",
			422,
		);
	}

	// Intrinsically device-only connectors always execute on their connector
	// runtime. Otherwise, a physical connection pin is exact operation
	// placement. The sole exception is a connector that does not execute natively
	// in the extension but is pinned to one: that pin selects delegated scrape
	// affinity for inline connector work; it does not move the parent operation
	// onto the extension.
	// Native extension execution and delegated browser affinity share the same
	// narrow classification as worker polling and scheduled sync admission.
	const isChromeScrapeAffinity = isDelegatedBrowserAffinityConnector(
		connection.device_platform,
		connection.connector_key,
	);
	const executesOnDevice =
		!isChromeScrapeAffinity &&
		(connection.device_worker_id != null || connection.connector_runtime != null);
	if (activation && (operation.backend !== "local_action" || executesOnDevice)) {
		throw new ToolUserError(
			"Page activation requires a server-executed local connector operation.",
			422,
		);
	}

	if (args.background && !executesOnDevice) {
		throw new ToolUserError("Background execution requires a device operation.", 422);
	}
	// Only the gateway's sender resolves a Standard Webhooks destination, so a
	// device pin must never route its URL and signing secret to a worker.
	if (operation.backend === "standard_webhook" && executesOnDevice) {
		throw new ToolUserError("The gateway sends this delivery. Clear the connection's device pin to deliver.", 422);
	}
	// Persist only validated device intent, including while waiting for approval.
	// The idempotency conflict path retains the original run's metadata and expiry.
	if (args.background) runMetadata = { ...runMetadata, background: true };

	const approvalMode: "inline" | "queued" | "device" = shouldQueue
		? "queued"
		: executesOnDevice
			? "device"
			: "inline";

	// Every operation run binds run creation to its ledger card in ONE
	// transaction (#2033 item 16): if the card write fails, the run must not
	// exist. For a queued run that would otherwise leave it durably pending
	// while the /memory approval page (events-only) shows nothing and the agent
	// can never approve it; for an auto run it would leave a connector action
	// that executed with nothing recording that it did.
	const cardEntityIds = await resolveConnectionCardEntityIds(
		sql,
		args.connection_id,
	);
	if (shouldQueue) {
		const adapter = ownerReviewAdapter(connection.connector_key, operation.operation_key);
		// A replay must still return its receipt if the provider is down. The
		// queue transaction checks the key's principal and original input.
		const replay = args.idempotency_key && (await sql`
			SELECT 1 FROM runs WHERE organization_id = ${ctx.organizationId}
			  AND run_type = 'action' AND action_idempotency_key = ${args.idempotency_key}
		`).length > 0;
		const review = adapter && !replay
			? await prepareOwnerReview(adapter, ctx.organizationId, connection.id, input)
			: null;
		if (review) runMetadata = { ...runMetadata, owner_review: review };
		const reviewInput = review?.fields ?? input;
		// The web form renders only declared properties. Keep every resolved
		// field visible and locked, including a multiline body.
		const reviewSchema = review ? {
			type: "object",
			properties: Object.fromEntries(Object.entries(review.fields).map(([key, value]) =>
				[key, { type: "string", readOnly: true, "x-multiline": value.includes("\n") || value.length > 80 }])),
		} : reviewInputSchema(connection.connector_key, operation.input_schema) ?? null;
		const target = await describeReviewTarget(sql, connection.connector_key, {
			organizationId: ctx.organizationId,
			connectionId: connection.id,
			inputSchema: operation.input_schema,
			input,
		}, { principalKind: actor.kind, principalId: actor.id, userId: activation ? visibilityUserId : ctx.userId });
		const pictureRead = replay || !executesOnDevice || deviceAccess !== "run" ? null : reviewPictureRead(connection.connector_key, target, input);
		const pictureOperation = pictureRead
			&& (await getOperationForConnection(ctx.organizationId, connection.id, pictureRead.operationKey))?.operation;
		const pictureClassify: PolicyClassifyLookup = { live: true, results: [] };
		const pictureCode = pictureRead && codeLookup(pictureRead.operationKey, pictureRead.input);
		// A requester who may not take this picture without asking must not get one taken either.
		const mayTakePicture = pictureCode && pictureOperation && !validateOperationInput(pictureOperation, pictureRead.input)
			&& runsWithoutHold((await policyFor(pictureOperation, pictureRead.input, pictureClassify, pictureCode)).effect);
		const picture = mayTakePicture
			? await takeReviewPicture({
				organizationId: ctx.organizationId,
				connectionId: connection.id,
				connectorKey: connection.connector_key,
				operationKey: pictureOperation.operation_key,
				operationInput: pictureRead.input,
				requireCompiledCode: pictureOperation.backend === "local_action",
				policyPrincipalKind: actor.kind,
				policyPrincipalId: actor.id,
				createdByUserId: ctx.userId,
				automationId: ctx.actingAutomationId,
				parentRunId: ctx.actingRunId,
				runMetadata: policyMetadata(pictureClassify, pictureCode),
			}, ctx.abortSignal)
			: null;
		const { ownerSlug: orgSlug, baseUrl } = await getOrgUrlContext(ctx);
		// The run, approval card, inbox and delivery task commit together. All writes
		// run on `tx`; insertEvent threads it via options.sql, and
		// createConnectorOperationRun via its db param (which also carries its
		// connector-version read into the same tx — safe, it is a read).
		const { claim, eventId, approvalUrl } = await sql.begin(async (tx) => {
			await delegation?.assertActive(tx);
			await assertLiveConnectionForHold(tx, ctx.organizationId, connection.id);
			const createdRun = await createConnectorOperationRun({
				organizationId: ctx.organizationId,
				connectionId: connection.id,
				connectorKey: connection.connector_key,
				operationKey: operation.operation_key,
				operationInput: input,
				approvalMode,
				activation,
				requireCompiledCode: operation.backend === "local_action",
				// Persist the TRUSTED principal so a queued run's policy is
				// re-evaluated at approve time against who queued it, not who
				// approves it (sol #5) — and in the SAME acting mode, so an
				// autonomous run's tighter autonomous rule isn't lost to an
				// attended recheck.
				policyPrincipalKind: actor.kind,
				policyPrincipalId: actor.id,
				createdByUserId: activation ? visibilityUserId : ctx.userId,
				automationId: ctx.actingAutomationId,
				parentRunId: ctx.actingRunId,
				runMetadata,
				sdkBrowserContext,
				idempotencyKey: args.idempotency_key,
				db: tx,
			});
			if (!createdRun.created) {
				return { claim: createdRun, eventId: null, approvalUrl: null };
			}
			if (adapter && !review) throw new ToolUserError(staleReview, 409, "VALIDATION");
			const createdRunId = createdRun.runId;
			const initiator = resolveRunInitiator(ctx);
			const cardOriginId = `run_${createdRunId}_pending`;
			const event = await insertEvent(
				{
				entityIds: cardEntityIds,
				organizationId: ctx.organizationId,
				originId: cardOriginId,
				attachments: await publishReviewPicture(picture, {
					organizationId: ctx.organizationId, connectionId: args.connection_id, originId: cardOriginId,
				}),
				title: `${operation.name} — pending approval`,
				content: `Agent requested operation: ${operation.name}`,
				semanticType: "operation",
				connectorKey: connection.connector_key,
				connectionId: args.connection_id,
				runId: createdRunId,
				automationId: ctx.actingAutomationId ?? null,
				interactionType: "approval",
				interactionStatus: "pending",
				interactionInputSchema: reviewSchema,
				interactionInput: reviewInput,
				metadata: {
					operation_key: operation.operation_key,
					operation_name: operation.name,
					action_key: operation.operation_key,
					action_name: operation.name,
					operation_input: reviewInput,
					action_input: reviewInput,
					input_schema: reviewSchema,
					...connectorApprovalMetadata(
						connection.display_name ?? connection.connector_key,
						operation,
						reviewInput,
						target,
					),
					status: "pending_approval",
					...(requestTitle ? { [REQUEST_TITLE_METADATA_KEY]: requestTitle } : {}),
					connection_name:
						connection.display_name ?? connection.connector_key,
					run_id: createdRunId,
					policy: policyExplanation,
					initiator: {
						kind: initiator.initiatorKind,
						...initiator.initiatorRef,
					},
					...currentMcpActivityEventMetadata(ctx),
				},
				authorName: ctx.clientId ?? "agent",
				clientId: eventClientId(ctx),
			},
				{ sql: tx },
			);
			// Run-scoped, not event-scoped: the pending event is superseded on
			// approve→complete and drops out of the live view, but a run_ids permalink
			// reads the whole chain and stays valid across the lifecycle. (The read-side
			// content_ids resolver also covers already-minted event-scoped links.)
			const approvalUrl = buildResourcePermalink(
				orgSlug,
				{ kind: "run", runId: createdRunId },
				baseUrl,
			);
			await notifyActionApprovalNeeded({
				...notificationContext,
				orgId: ctx.organizationId,
				runId: createdRunId,
				actionKey: operation.operation_key,
				connectionName: connection.display_name ?? connection.connector_key,
				operation: { name: operation.name, input: reviewInput, target: target?.label ?? null, policy: policyExplanation, requestTitle },
				exclusiveOwner: review?.owner,
				eventId: Number(event.id),
				approvalUrl,
			}, tx);
			return { claim: createdRun, eventId: Number(event.id), approvalUrl };
		});
		if (!claim.created) {
			await trackOperationReaction(claim.runId);
			return replayExistingOperationRun(claim, connection.connector_key, operation, ctx, temporaryQuery);
		}
		if (eventId == null) {
			throw new Error("Created approval action run has no approval event.");
		}
		const runId = claim.runId;

		// Track only the committed run; notification delivery is already queued.
		await trackOperationReaction(runId);

		return {
			action: "execute",
			run_id: runId,
			event_id: eventId,
			approval_url: approvalUrl,
			status: "pending_approval",
			message: pendingApprovalMessage(operation.name, policyExplanation),
			policy: requesterPolicyExplanation(policyExplanation),
		};
	}

	if (holdForCheck) {
		// A Check run carries no card and no notification: nobody but its
		// requester can act on it until it is confirmed.
		const claim = await sql.begin(async (tx) => {
			await delegation?.assertActive(tx);
			await assertLiveConnectionForHold(tx, ctx.organizationId, connection.id);
			return createConnectorOperationRun({
				organizationId: ctx.organizationId,
				connectionId: connection.id,
				connectorKey: connection.connector_key,
				operationKey: operation.operation_key,
				operationInput: input,
				approvalMode: "check",
				activation,
				requireCompiledCode: operation.backend === "local_action",
				policyPrincipalKind: actor.kind,
				policyPrincipalId: actor.id,
				createdByUserId: activation ? visibilityUserId : ctx.userId,
				automationId: ctx.actingAutomationId,
				parentRunId: ctx.actingRunId,
				runMetadata,
				sdkBrowserContext,
				idempotencyKey: args.idempotency_key,
				db: tx,
			});
		});
		await trackOperationReaction(claim.runId);
		if (!claim.created) return replayExistingOperationRun(claim, connection.connector_key, operation, ctx, temporaryQuery);
		return pendingCheckResult(claim.runId, operation.name, ctx, policyExplanation);
	}

	// Non-queued (auto) runs need no human decision, but they still belong in
	// the operation ledger — an organization whose operations all resolve to
	// `auto` must not end up with an empty audit trail. Run creation binds to
	// its dispatch card in ONE transaction for the same reason the queued
	// branch does: a run that exists without a card is a connector action with
	// nothing recording that it ran.
	const claim = await sql.begin(async (tx) => {
		await delegation?.assertActive(tx);
		if (synchronousQuery) ctx.abortSignal?.throwIfAborted();
		const createdRun = await createConnectorOperationRun({
			organizationId: ctx.organizationId,
			connectionId: connection.id,
			connectorKey: connection.connector_key,
			operationKey: operation.operation_key,
			operationInput: input,
			approvalMode,
			requireCompiledCode: operation.backend === "local_action",
			policyPrincipalKind: actor.kind,
			policyPrincipalId: actor.id,
			createdByUserId: activation ? visibilityUserId : ctx.userId,
			automationId: ctx.actingAutomationId,
			parentRunId: ctx.actingRunId,
			runMetadata,
			sdkBrowserContext,
			idempotencyKey: args.idempotency_key,
			activation,
			db: tx,
		});
		// An idempotent replay adopts the existing run — and its existing card.
		// Writing a second one here would fork the chain the terminal supersede
		// walks.
		if (!createdRun.created) return createdRun;
		const createdRunId = createdRun.runId;
		// A device run whose manifest admission fails is born terminal, so its
		// only card IS the terminal one — there is nothing to supersede later.
		await insertDispatchCard(tx, {
			ctx, connection, operation, input, cardEntityIds, policy, principal,
			runId: createdRunId,
			requestTitle,
			failedMessage: createdRun.status === "failed" ? createdRun.errorMessage ?? "" : null,
			automationId: ctx.actingAutomationId ?? null,
		});
		return createdRun;
	});
	if (!claim.created) {
		await trackOperationReaction(claim.runId);
		return replayExistingOperationRun(claim, connection.connector_key, operation, ctx, temporaryQuery);
	}
	return dispatchAdmittedRun({
		claim, ctx, connection, operation, input, visibilityUserId, runMetadata,
		device: approvalMode === "device",
		activation: activation !== undefined,
		background: args.background === true,
		trackOperationReaction,
	});
}

/**
 * Dispatch a run that cleared policy: a page-activated run waits for its visit,
 * a device run for its worker, and an inline run executes here. Execute calls
 * this for an Auto or Log run; confirm calls it for a Check run it released.
 */
export async function dispatchAdmittedRun(p: {
	claim: Awaited<ReturnType<typeof createConnectorOperationRun>>;
	ctx: ToolContext;
	connection: ConnectionRow;
	operation: OperationDescriptor;
	input: Record<string, unknown>;
	visibilityUserId: string | null;
	runMetadata: Record<string, unknown> | null | undefined;
	device: boolean;
	activation: boolean;
	background: boolean;
	trackOperationReaction: (runId: number) => Promise<void>;
}): Promise<ManageOperationsResult> {
	const { claim, ctx, connection, operation, input, visibilityUserId, runMetadata,
		device, activation, background, trackOperationReaction } = p;
	const runId = claim.runId;
	if (activation) {
		await trackOperationReaction(runId);
		return {
			action: "execute",
			run_id: runId,
			status: "in_progress",
			message: `Operation '${operation.name}' is waiting for an eligible page visit.`,
		};
	}

	// Device-bound branch: the run is pending; a device worker (chrome
	// extension, mac bridge, ...) will claim it via /api/workers/poll and
	// post completion to /api/workers/complete-action. Poll runs.status
	// here until it flips to completed/failed/timeout, or we hit the
	// device-action timeout. Returns action_output on success.
	if (device) {
		// Refused at admission: born terminal, so there is no worker to wait for
		// and no terminal write to record it. Its creating transaction has
		// committed, so this is where the refusal becomes its issue occurrence,
		// under the fingerprint the result hands back. A keyed replay never gets
		// here (it returns from the existing run), so it is recorded once. A
		// device that is only asleep is no issue; admission logged it instead.
		if (claim.errorCode) {
			if (claim.failure.issueRecorded) recordOperationFailure({
				runId,
				organizationId: ctx.organizationId,
				connectorKey: connection.connector_key,
				operationKey: operation.operation_key,
				errorMessage: operationFailureMessage(runId, claim.errorMessage),
				errorCode: claim.errorCode,
				parentRunId: ctx.actingRunId,
			});
			await trackOperationReaction(runId);
			return replayExistingOperationRun(claim, connection.connector_key, operation, ctx, runMetadata?.[DEVICE_QUERY_RESULT_KEY] === true);
		}
		if (background) {
			await trackOperationReaction(runId);
			return claim.status === "pending"
				? {
						action: "execute",
						run_id: runId,
						status: "in_progress",
						message: `Operation run ${runId} is queued and waiting for ${connection.device_worker_id ? "the selected device" : "an eligible device"}. Read operations.getRun(${runId}) for its result.`,
					}
				: replayExistingOperationRun(claim, connection.connector_key, operation, ctx, runMetadata?.[DEVICE_QUERY_RESULT_KEY] === true);
		}
		// A script deadline that lands mid-wait reports this run and its phase
		// (run_sdk reads ctx.deviceWaits at the deadline).
		ctx.deviceWaits?.set(runId, "waiting for claim");
		let result: Awaited<ReturnType<typeof waitForDeviceActionRun>>;
		try {
			result = await waitForDeviceActionRun(
				runId,
				ctx.organizationId,
				ctx.abortSignal,
				() => { ctx.deviceWaits?.set(runId, "executing"); },
			);
		} finally {
			ctx.deviceWaits?.delete(runId);
		}
		await trackOperationReaction(runId);
		if (result.status === "completed") {
      const output = runMetadata?.[DEVICE_QUERY_RESULT_KEY] === true
        ? await consumeDeviceQueryResult(runId, ctx.organizationId, { waiter: true })
        : result.output;
      if (runMetadata?.[DEVICE_QUERY_RESULT_KEY] === true && output == null) {
        return withFailureCode({ error: "The temporary SQLite result has already been delivered or expired." }, "NOT_FOUND");
      }
			return {
				action: "execute",
				run_id: runId,
				status: "completed",
				output: output ?? {},
			};
		}
		if (result.status === "pending_approval") return pendingApprovalResult(runId, operation.name, ctx);
		if (result.cancelled && result.error_code==="RATE_LIMITED") {
      const refusal=await readQuotaRefusal(ctx.organizationId,runId);
      if (refusal) return quotaRefusedResult(runId,refusal);
    }
		if (result.rejected) return policyBlockedResult(runId, result.error_message ?? `Run ${runId} was blocked by policy.`);
		if (result.status === "timeout") {
			return timedOutExecuteResult(
				runId,
				result.error_message ?? "Device action run timed out.",
				// The waiter always says; an absent answer is read as possibly started.
				result.claimed ?? true,
			);
		}
		return failedExecuteResult(
			runId,
			operationFailureMessage(runId, result.error_message),
			result.output,
			connection.connector_key,
			ctx,
			operation,
			!result.cancelled,
			result.error_code,
		);
	}

	if (claim.claimedBy === null) {
		// Every inline run is claimed in the INSERT that creates it. A null owner
		// means this row was not created for inline execution, and running it
		// would write the outcome back with no lease to fence against.
		return failedExecuteResult(
			runId,
			"Inline execution requires a claimed run.",
			undefined,
			connection.connector_key,
			ctx,
			operation,
			false,
		);
	}
	const result = await executeOperationInline(
		runId,
		ctx.organizationId,
		connection,
		operation,
		input,
		visibilityUserId,
		ctx.abortSignal,
		{ claimedBy: claim.claimedBy, runMetadata },
	);
	await trackOperationReaction(runId);
	if (result.status === "completed") {
		return {
			action: "execute",
			run_id: runId,
			status: "completed",
			output: result.output,
			...(result.metadata ? { metadata: result.metadata } : {}),
		};
	}
	if (result.status === "pending_approval") return pendingApprovalResult(runId, operation.name, ctx);
  if (result.status==="cancelled") return quotaRefusedResult(runId,result);
	if (result.status === "deferred") {
		return {
			action: "execute",
			run_id: runId,
			status: "in_progress",
			message: `Operation run ${runId} is queued and waiting for execution. Read operations.getRun(${runId}) for its result.`,
		};
	}
	if (result.status === "blocked") return policyBlockedResult(runId, result.error_message);
	return failedExecuteResult(
		runId,
		result.error_message,
		result.output,
		connection.connector_key,
		ctx,
		operation,
		result.record_issue !== false,
		result.error_code,
		result.not_started === true,
	);
}
