/**
 * Which policy governs each tool action that changes something.
 *
 * One table, read where every action-routed tool is dispatched
 * (`tools/admin/action-router.ts`), so a direct tool call, a REST call and a
 * `run_sdk` script meet the same rule. An action that needs write or admin
 * access and has no entry here is refused for everyone, so a new one cannot
 * ship ungoverned.
 */
import type { WriteResourceClass } from "./entity-policy";

type SetupResourceClass = Exclude<
	WriteResourceClass,
	"entity" | "agent_config" | "connector_action" | "entity_schema" | "skill_config"
>;
type ChangeAction = "create" | "update" | "delete";

interface GovernedAction {
	resourceClass: SetupResourceClass;
	/** Every policy action the call may perform; the strictest decision wins. */
	actions: readonly ChangeAction[];
}

/**
 * `own_gate`: the handler resolves its own resource class, with a scope only it
 * can compute. `not_a_change`: a read at an elevated tier, or a call that runs
 * or reports on something already set up.
 */
type ActionGovernance = GovernedAction | "own_gate" | "not_a_change";

const governed = (resourceClass: SetupResourceClass, ...actions: ChangeAction[]): GovernedAction => ({
	resourceClass,
	actions,
});

/** What a credential inside a connection or connector change answers to, on top of that change's own class. */
export const EMBEDDED_CREDENTIAL = governed("credential", "create", "update");

/** What a connection or sign-in answers to as well when it installs its built-in connector first. */
export const EMBEDDED_CONNECTOR = governed("connector", "create");

/** Scheduling a notification also creates a message, even though delivery happens later. */
export const SCHEDULED_NOTIFICATION = governed("message", "create");

export const ACTION_GOVERNANCE: Readonly<Record<string, Readonly<Record<string, ActionGovernance>>>> = {
	manage_connections: {
		create: governed("connection", "create"),
		connect: governed("connection", "create"),
		connect_managed: governed("connection", "create"),
		apply_chat_connection: governed("connection", "create", "update"),
		update: governed("connection", "update"),
		reauthenticate: governed("connection", "update"),
		set_channel_about: governed("connection", "update"),
		delete: governed("connection", "delete"),
		test: "not_a_change",
		// Installing over an existing connector replaces its code.
		install_connector: governed("connector", "create", "update"),
		update_connector_source: governed("connector", "update"),
		rollback_connector_version: governed("connector", "update"),
		toggle_connector_login: governed("connector", "update"),
		update_connector_auth: governed("connector", "update"),
		update_connector_default_config: governed("connector", "update"),
		uninstall_connector: governed("connector", "delete"),
		get_connector_source: "not_a_change",
		validate_connector_source: "not_a_change",
	},
	manage_feeds: {
		create_feed: governed("connection", "create"),
		update_feed: governed("connection", "update"),
		recollect_feed: governed("connection", "update"),
		delete_feed: governed("connection", "delete"),
		trigger_feed: "not_a_change",
	},
	manage_auth_profiles: {
		create_auth_profile: governed("credential", "create"),
		update_auth_profile: governed("credential", "update"),
		set_default_auth_profile: governed("credential", "update"),
		delete_auth_profile: governed("credential", "delete"),
		test_auth_profile: "not_a_change",
	},
	manage_inference_providers: {
		create: governed("credential", "create"),
		update: governed("credential", "update"),
		set_default: governed("credential", "update"),
		set_capability: governed("credential", "update"),
		rotate_key: governed("credential", "update"),
		delete: governed("credential", "delete"),
	},
	manage_schedules: {
		list: "not_a_change",
		// `decideAction` also checks message.create for send_notification payloads.
		create: governed("workspace_config", "create"),
		update: governed("workspace_config", "update"),
		pause: governed("workspace_config", "update"),
		cancel: governed("workspace_config", "delete"),
	},
	manage_views: {
		// `set` replaces the view when its key exists.
		set: governed("workspace_config", "create", "update"),
		set_navigation: governed("workspace_config", "update"),
		remove: governed("workspace_config", "delete"),
	},
	manage_classifiers: {
		create: governed("workspace_config", "create"),
		delete: governed("workspace_config", "delete"),
		// Writes a label onto saved content.
		classify: governed("memory", "update"),
	},
	manage_entity: {
		create: "own_gate",
		update: "own_gate",
		delete: "own_gate",
		link: governed("relationship", "create"),
		update_link: governed("relationship", "update"),
		unlink: governed("relationship", "delete"),
	},
	manage_conversations: { send: governed("message", "create") },
	notify: {
		send: governed("message", "create"),
		submit: governed("message", "create"),
	},
	manage_entity_schema: {
		create: "own_gate",
		update: "own_gate",
		delete: "own_gate",
		add_rule: "own_gate",
		remove_rule: "own_gate",
	},
	manage_agents: { create: "own_gate", update: "own_gate", delete: "own_gate" },
	manage_skills: { put: "own_gate", archive: "own_gate", install_from_catalog: "own_gate" },
	manage_automations: {
		create: "own_gate",
		update: "own_gate",
		create_version: "own_gate",
		create_from_version: "own_gate",
		set_reaction_script: "own_gate",
		delete: "own_gate",
		trigger: "not_a_change",
		claim_next_window: "not_a_change",
		complete_window: "not_a_change",
		release_window: "not_a_change",
		submit_feedback: "not_a_change",
	},
	manage_operations: {
		execute: "own_gate",
		approve: "own_gate",
		reject: "own_gate",
		approve_batch: "own_gate",
		reject_batch: "own_gate",
		cancel: "own_gate",
		confirm: "own_gate",
	},
	// Not action-routed: each has one entry per policy action it can perform.
	save_memory: {
		create: governed("memory", "create"),
		supersede: governed("memory", "update"),
	},
	delete_knowledge: { delete: governed("memory", "delete") },
};

export function governanceOf(toolName: string, action: string): ActionGovernance | undefined {
	const tool = Object.hasOwn(ACTION_GOVERNANCE, toolName) ? ACTION_GOVERNANCE[toolName] : undefined;
	return tool && Object.hasOwn(tool, action) ? tool[action] : undefined;
}
