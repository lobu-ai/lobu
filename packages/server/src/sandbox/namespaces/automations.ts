/**
 * ClientSDK `automations` namespace. Thin, action-complete wrapper over
 * `manageAutomations` + `getAutomation`.
 *
 * Keep this surface in sync with `ManageAutomationsSchema`: every
 * `manage_automations.action` should either have a named SDK method below or be
 * reachable via `automations.manage({ action, ... })`.
 */

import type {
	AutomationClaimNextWindowResult,
	AutomationReleaseWindowResult,
	AutomationListDueResult,
	AutomationTriggerResult,
	ListAutomationsArgs,
	ManageAutomationsResult,
} from "@lobu/core/contracts/tools/manage-automations";
import type { Env } from "../../index";
import {
	type ManageAutomationsArgs,
	manageAutomations,
} from "../../tools/admin/manage_automations";
import { AUTOMATION_EDIT_FIELDS } from "../../tools/admin/manage_automations/edit-fields";
import { getAutomation } from "../../tools/get_automation";
import type { ToolContext } from "../../tools/registry";
import type { ActionFields } from "../../tools/validate-args";
import { createActionCaller, idArg, type InputOfFields } from "./action-call";

type AutomationId = string;

/**
 * The fields each method reads. The contract is one flat object covering every
 * action, so this is what types a method's input and prints its `search_sdk`
 * signature.
 *
 * create: `slug` is the only hard requirement (`handleCreate`). The instruction
 * requirement is satisfied by `prompt`, `skills`, OR `reaction_script`, and an
 * event trigger with execution 'turn' may omit all three
 * (`assertAutomationInstructions`), so none of them is required here.
 *
 * update, create_version: the tool refuses any field outside its own list.
 */
const FIELDS = {
	list: {
		required: [],
		optional: [
			"automation_id",
			"entity_id",
			"managed_agent_id",
			"status",
			"include_details",
			"order_by",
			"order_dir",
			"run_status",
			"limit",
		],
	},
	list_due: { required: [], optional: ["limit"] },
	create: {
		required: ["slug"],
		optional: [
			"name",
			"description",
			"entity_id",
			"prompt",
			"skills",
			"sources",
			"triggers",
			"outputs",
			"reactions_guidance",
			"reaction_script",
			"managed_agent_id",
			"device_worker_id",
			"agent_kind",
			"delivery_target",
			"min_cooldown_seconds",
			"execution_config",
			"tags",
		],
	},
	update: {
		required: ["automation_id"],
		optional: AUTOMATION_EDIT_FIELDS.update,
	},
	create_version: {
		required: ["automation_id"],
		optional: AUTOMATION_EDIT_FIELDS.create_version,
	},
	complete_window: {
		required: ["automation_id", "run_id", "extracted_data"],
		optional: [
			"window_token",
			"window_tokens",
			"note",
			"client_id",
			"model",
			"run_metadata",
			"template_version_id",
		],
	},
	release_window: {
		required: ["automation_id", "run_id", "window_token", "reason"],
		optional: [],
	},
	claim_next_window: {
		required: ["automation_id"],
		optional: [
			"lease_seconds",
			"limit",
			"run_id",
			"before_occurred_at",
			"before_id",
			"source_name",
			"source_cursor",
		],
	},
	trigger: { required: ["automation_id"], optional: [] },
	delete: { required: ["automation_ids"], optional: [] },
	set_reaction_script: {
		required: ["automation_id", "reaction_script"],
		optional: [],
	},
	get_version_details: { required: ["automation_id"], optional: ["version"] },
	get_component_reference: { required: [], optional: [] },
	submit_feedback: {
		required: ["automation_id", "run_id", "corrections"],
		optional: [],
	},
	get_feedback: { required: ["automation_id"], optional: ["run_id", "limit"] },
	create_from_version: {
		required: ["version_id", "entity_ids"],
		optional: ["name_pattern"],
	},
} as const satisfies Record<string, ActionFields<keyof ManageAutomationsArgs>>;

type Input<Action extends keyof typeof FIELDS> = InputOfFields<
	ManageAutomationsArgs,
	(typeof FIELDS)[Action]
>;

export type AutomationListFilter = ListAutomationsArgs;

type AutomationPendingApprovalResult = Extract<
	ManageAutomationsResult,
	{ status: "pending_approval" }
>;

/** Canonical create receipt; successful creates always return automation_id. */
export type AutomationCreateResult =
	| Extract<ManageAutomationsResult, { action: "create" }>
	| (Omit<AutomationPendingApprovalResult, "action"> & { action: "create" });

export type AutomationCreateInput = Input<"create">;
export type AutomationUpdateInput = Input<"update">;
export type AutomationCreateVersionInput = Input<"create_version">;
export type AutomationCompleteWindowInput = Input<"complete_window">;
export type AutomationReleaseWindowInput = Input<"release_window">;
export type AutomationListDueInput = Input<"list_due">;
export type AutomationClaimNextWindowInput = Input<"claim_next_window">;
export type AutomationVersionDetailsInput = Input<"get_version_details">;
export type AutomationSubmitFeedbackInput = Input<"submit_feedback">;
export type AutomationGetFeedbackInput = Input<"get_feedback">;
export type AutomationCreateFromVersionInput = Input<"create_from_version">;

/** The get_automation fields an SDK caller may pass; the tool schema owns their bounds. */
export type AutomationGetInput = Pick<
	Parameters<typeof getAutomation>[0],
	"page" | "page_size" | "content_since" | "content_until" | "template_version_id"
> & { automation_id: AutomationId };

export interface AutomationsNamespace {
	/** Raw escape hatch for any manage_automations action. Prefer named methods. */
	manage(input: ManageAutomationsArgs): Promise<unknown>;
	list(filter?: AutomationListFilter): Promise<unknown>;
	/** External Automation work due for this caller. Read-only: never claims or renews a lease. */
	listDue(input?: AutomationListDueInput): Promise<AutomationListDueResult>;
	get(input: AutomationGetInput): Promise<unknown>;
	create(input: AutomationCreateInput): Promise<AutomationCreateResult>;
	update(input: AutomationUpdateInput): Promise<unknown>;
	createVersion(input: AutomationCreateVersionInput): Promise<unknown>;
	completeWindow(input: AutomationCompleteWindowInput): Promise<unknown>;
	/** Give back a claimed window you could not process; it stays due. */
	releaseWindow(input: AutomationReleaseWindowInput): Promise<AutomationReleaseWindowResult>;
	claimNextWindow(input: AutomationClaimNextWindowInput): Promise<AutomationClaimNextWindowResult>;
	trigger(input: { automation_id: AutomationId }): Promise<AutomationTriggerResult>;
	/** Delete one or more Automations. */
	delete(input: { automation_ids: AutomationId[] }): Promise<unknown>;
	setReactionScript(input: {
		automation_id: AutomationId;
		/** TypeScript source. Empty string removes it. */
		reaction_script: string;
	}): Promise<unknown>;
	getVersions(automation_id: AutomationId): Promise<unknown>;
	getVersionDetails(
		input: AutomationId | AutomationVersionDetailsInput,
	): Promise<unknown>;
	getComponentReference(): Promise<unknown>;
	submitFeedback(input: AutomationSubmitFeedbackInput): Promise<unknown>;
	getFeedback(input: AutomationGetFeedbackInput): Promise<unknown>;
	createFromVersion(input: AutomationCreateFromVersionInput): Promise<unknown>;
}

function normalizeVersionDetailsInput(
	input: AutomationId | AutomationVersionDetailsInput,
): { automation_id: string; version?: number } {
	if (typeof input === "string") {
		return { automation_id: input };
	}
	return input;
}

export function buildAutomationsNamespace(
	ctx: ToolContext,
	env: Env,
): AutomationsNamespace {
	const { manage, method: actionMethod } = createActionCaller(
		manageAutomations,
		env,
		ctx,
		"automations",
	);
	const method = (
		action: keyof typeof FIELDS,
		mapArgs?: (...args: any[]) => object,
	) => actionMethod(action, { mapArgs, fields: FIELDS[action] });

	return {
		manage,
		list: method("list"),
		listDue: method("list_due"),
		get(input) {
			return getAutomation(input, env, ctx) as Promise<unknown>;
		},
		create: method("create"),
		update: method("update"),
		createVersion: method("create_version"),
		completeWindow: method("complete_window"),
		releaseWindow: method("release_window"),
		claimNextWindow: method("claim_next_window"),
		trigger: method("trigger"),
		delete: method("delete"),
		setReactionScript: method("set_reaction_script"),
		getVersions: actionMethod("get_versions", {
			mapArgs: (automation_id) => ({
				automation_id: idArg(
					"automations.getVersions",
					"automation_id",
					automation_id,
					"string",
				),
			}),
		}),
		getVersionDetails: method("get_version_details", normalizeVersionDetailsInput),
		getComponentReference: method("get_component_reference"),
		submitFeedback: method("submit_feedback"),
		getFeedback: method("get_feedback"),
		createFromVersion: method("create_from_version"),
	};
}
