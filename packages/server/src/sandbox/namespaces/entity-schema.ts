/**
 * ClientSDK `entitySchema` namespace. Delegates to `manageEntitySchema`, which
 * is doubly discriminated by `schema_type` (entity_type vs relationship_type)
 * and `action`.
 *
 * Field names mirror the handler: plain `slug` for the type identifier,
 * `source_entity_type_slug` / `target_entity_type_slug` for add_rule.
 */

import type { ManageEntitySchemaArgs } from "@lobu/core/contracts/tools/manage-entity-schema";
import type { Env } from "../../index";
import { manageEntitySchema } from "../../tools/admin/manage_entity_schema";
import type { ToolContext } from "../../tools/registry";
import type { ActionFields } from "../../tools/validate-args";
import { createActionCaller, idArg, type InputOfFields } from "./action-call";

const ENTITY_TYPE_FIELDS = [
	"description",
	"metadata_schema",
	"icon",
	"color",
	"event_kinds",
	"backing",
	"metrics_config",
	"rules_source",
] as const;
const RELATIONSHIP_TYPE_FIELDS = [
	"description",
	"metadata_schema",
	"inverse_type_slug",
	"status",
	"purpose",
] as const;

/**
 * The fields each method reads. The contract is one flat object covering every
 * action, so this is what types a method's input and prints its `search_sdk`
 * signature. `schema_type` and `action` are not inputs: each method fills them in.
 */
const FIELDS = {
	listTypes: { required: [], optional: ["list_scope"] },
	createType: { required: ["slug", "name"], optional: ENTITY_TYPE_FIELDS },
	updateType: { required: ["slug"], optional: ["name", ...ENTITY_TYPE_FIELDS] },
	deleteType: { required: ["slug"], optional: [] },
	listRelTypes: { required: [], optional: ["list_scope", "include_deleted"] },
	createRelType: {
		required: ["slug", "name"],
		optional: [...RELATIONSHIP_TYPE_FIELDS, "is_symmetric"],
	},
	updateRelType: {
		required: ["slug"],
		optional: ["name", ...RELATIONSHIP_TYPE_FIELDS],
	},
	deleteRelType: { required: ["slug"], optional: [] },
	addRule: {
		required: ["slug", "source_entity_type_slug", "target_entity_type_slug"],
		optional: [],
	},
	removeRule: { required: ["rule_id"], optional: ["slug"] },
	listRules: { required: ["slug"], optional: [] },
} as const satisfies Record<string, ActionFields<keyof ManageEntitySchemaArgs>>;

type Input<Method extends keyof typeof FIELDS> = InputOfFields<
	ManageEntitySchemaArgs,
	(typeof FIELDS)[Method]
>;

export interface EntitySchemaNamespace {
	manage(input: ManageEntitySchemaArgs): Promise<unknown>;
	listTypes(input?: Input<"listTypes">): Promise<unknown>;
	getType(slug: string): Promise<unknown>;
	createType(input: Input<"createType">): Promise<unknown>;
	updateType(input: Input<"updateType">): Promise<unknown>;
	deleteType(input: Input<"deleteType">): Promise<unknown>;
	auditType(slug: string): Promise<unknown>;

	listRelTypes(input?: Input<"listRelTypes">): Promise<unknown>;
	getRelType(slug: string): Promise<unknown>;
	createRelType(input: Input<"createRelType">): Promise<unknown>;
	updateRelType(input: Input<"updateRelType">): Promise<unknown>;
	deleteRelType(input: Input<"deleteRelType">): Promise<unknown>;

	addRule(input: Input<"addRule">): Promise<unknown>;
	removeRule(input: Input<"removeRule">): Promise<unknown>;
	listRules(input: Input<"listRules">): Promise<unknown>;
}

export function buildEntitySchemaNamespace(
	ctx: ToolContext,
	env: Env,
): EntitySchemaNamespace {
	const { manage, method } = createActionCaller(
		manageEntitySchema,
		env,
		ctx,
		"entitySchema",
	);
	const entityMethod = (
		actionName: string,
		publicMethod: string,
		mapArgs: (...args: any[]) => object = (input) => input ?? {},
	) =>
		method(actionName, {
			publicMethod,
			fields: (FIELDS as Record<string, ActionFields>)[publicMethod],
			mapArgs: (...args) => ({
				...mapArgs(...args),
				schema_type: "entity_type",
			}),
		});
	const relationshipMethod = (
		actionName: string,
		publicMethod: string,
		mapArgs: (...args: any[]) => object = (input) => input ?? {},
	) =>
		method(actionName, {
			publicMethod,
			fields: (FIELDS as Record<string, ActionFields>)[publicMethod],
			mapArgs: (...args) => ({
				...mapArgs(...args),
				schema_type: "relationship_type",
			}),
		});

	return {
		manage,
		listTypes: entityMethod("list", "listTypes"),
		getType: entityMethod("get", "getType", (slug) => ({
			slug: idArg("entitySchema.getType", "slug", slug, "string"),
		})),
		createType: entityMethod("create", "createType"),
		updateType: entityMethod("update", "updateType"),
		deleteType: entityMethod("delete", "deleteType"),
		auditType: entityMethod("audit", "auditType", (slug) => ({
			slug: idArg("entitySchema.auditType", "slug", slug, "string"),
		})),

		listRelTypes: relationshipMethod("list", "listRelTypes"),
		getRelType: relationshipMethod("get", "getRelType", (slug) => ({
			slug: idArg("entitySchema.getRelType", "slug", slug, "string"),
		})),
		createRelType: relationshipMethod("create", "createRelType"),
		updateRelType: relationshipMethod("update", "updateRelType"),
		deleteRelType: relationshipMethod("delete", "deleteRelType"),

		addRule: relationshipMethod("add_rule", "addRule"),
		removeRule: relationshipMethod("remove_rule", "removeRule"),
		listRules: relationshipMethod("list_rules", "listRules"),
	};
}
