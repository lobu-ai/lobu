import type { InlineFailureDiagnostics } from "../../../../operations/operation-run-card";
import type { ToolErrorCode } from "@lobu/core";

type InlineExecutionResult =
	| {
			status: "completed";
			output: Record<string, unknown>;
			metadata?: Record<string, unknown>;
	  }
	| {
			status: "failed" | "blocked";
			error_message: string;
			output?: Record<string, unknown>;
			/** The typed cause, when the failure's structure names one. */
			error_code?: ToolErrorCode;
			diagnostics?: InlineFailureDiagnostics;
			/** False when the failure is Lobu's own contention: no connector issue is recorded. */
			record_issue?: false;
			/** Admission never let the run start, so nothing changed. */
			not_started?: true;
	  }
	| { status: "cancelled"; reason:"quota_exhausted"; retry_at:string }
	| { status: "pending_approval" }
	/**
	 * Admission could not lock its usage-limit counters. The run kept its
	 * approval and is pending: a worker claims a `local_action` run, and an
	 * approved gateway run is re-admitted by its retry task.
	 */
	| { status: "deferred" };

type ConnectionRow = {
	id: number;
	connector_key: string;
	connector_version: string;
	status: string;
	auth_profile_id: number | null;
	app_auth_profile_id: number | null;
	display_name: string | null;
	config: Record<string, unknown> | null;
	device_worker_id: string | null;
	device_platform: string | null;
	connector_runtime: Record<string, unknown> | null;
	connector_artifact_source_path: string | null;
	name: string;
};

/** The write-gate scope key for one connector operation. */
export function qualifiedOperationKey(
	connectorKey: string,
	operationKey: string,
): string {
	return `${connectorKey}::${operationKey}`;
}

export type { ConnectionRow, InlineExecutionResult };
