import type { ViewActionDecl } from "@lobu/core/contracts/tools/manage-views";
import { attachesToEntityType } from "@lobu/core/contracts/tools/view-attach";
import { hasRequiredMcpScope, resolveMaxAccessLevel } from "../auth/tool-access";
import { entityReadRestrictions, filterEntityReadRows } from "../authz/entity-read-policy";
import { PRIVATE_TARGET_SQL } from "../authz/relationship-read-policy";
import { type DbClient, pgBigintArray } from "../db/client";
import { linkRelationship, removeManualRelationship } from "../tools/admin/manage_entity";
import { ToolUserError } from "../utils/errors";
import type { StoredView } from "../views/views";
import type { InvokeViewActionParams } from "./template-event-actions";

interface Move {
	kind: "move";
	entityIds: number[];
	entityId: number;
	parentId: number | null;
	previous: number | null;
}

interface Link {
	kind: "link";
	entityIds: number[];
	relationshipId: number;
	exists: boolean;
}

function exactKeys(value: Record<string, unknown> | null | undefined, keys: string[]): void {
	if (!value || Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
		throw new ToolUserError(`Expected exactly ${keys.join(", ")}`, 400);
	}
}

function recordId(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
		throw new ToolUserError("A positive stored record or relationship ID is required", 400);
	}
	return value;
}

/**
 * Structural actions address stored records, never source keys or public
 * catalog records. Check both ends (including a parent being replaced) under
 * lock, against the caller's read policy and the view's exact record pins.
 */
async function endpoints(
	tx: DbClient,
	params: InvokeViewActionParams,
	view: StoredView,
	pairs: Array<[number, string]>,
	symmetric = false,
): Promise<number[]> {
	const ids = [...new Set(pairs.map(([id]) => id))];
	const rows = await tx<{ id: number; slug: string }>`
		SELECT e.id, t.slug FROM entities e JOIN entity_types t ON t.id = e.entity_type_id
		WHERE e.organization_id = ${params.organizationId} AND e.id = ANY(${pgBigintArray(ids)}::bigint[])
			AND e.deleted_at IS NULL AND t.deleted_at IS NULL
		ORDER BY e.id FOR UPDATE OF e
	`;
	const visible = await filterEntityReadRows(tx, rows, await entityReadRestrictions(tx, params.caller!.ctx));
	if (visible.length !== ids.length) throw new ToolUserError("Record not found or not readable", 404);
	// Symmetric edges are stored in canonical ID order.
	if (symmetric && visible.find(row => Number(row.id) === pairs[0][0])?.slug === pairs[1][1]) {
		[pairs[0][1], pairs[1][1]] = [pairs[1][1], pairs[0][1]];
	}
	for (const [id, type] of pairs) {
		if (visible.find(row => Number(row.id) === id)?.slug !== type || !attachesToEntityType(view.attach, type, id)) {
			throw new ToolUserError("Record outside the action's declared types or attachments", 403);
		}
	}
	return ids;
}

/** Called inside the receipt transaction. A move still runs through updateEntity. */
export async function resolveViewStructure(
	tx: DbClient,
	params: InvokeViewActionParams,
	view: StoredView,
	declaration: ViewActionDecl,
): Promise<Move | Link | null> {
	const { reparents, changesLink } = declaration;
	if (!reparents && !changesLink) return null;
	const { caller, value, expected, organizationId } = params;
	if (!caller?.ctx.userId || !caller.ctx.isAuthenticated) throw new ToolUserError("Sign in to edit records", 401);
	if (caller.ctx.organizationId !== organizationId || !hasRequiredMcpScope("write", caller.ctx.scopes)
		|| resolveMaxAccessLevel(caller.ctx.memberRole, caller.ctx.scopes) === "read") {
		throw new ToolUserError("This workspace interaction requires write access", 403);
	}

	// Serialize graph checks before acquiring any endpoint or edge locks. This
	// conflicts with another move but remains compatible with ordinary FK reads.
	await tx`SELECT 1 FROM organization WHERE id = ${organizationId} FOR NO KEY UPDATE`;

	if (reparents) {
		exactKeys(value, ["entity_id", "parent_id"]);
		exactKeys(expected, ["parent_id"]);
		const entityId = recordId(value?.entity_id);
		const parentId = value?.parent_id === null ? null : recordId(value?.parent_id);
		const previous = expected?.parent_id === null ? null : recordId(expected?.parent_id);
		if (parentId === entityId) throw new ToolUserError("A record cannot be its own parent", 400);
		const pairs: Array<[number, string]> = [[entityId, reparents.entityType]];
		for (const id of [previous, parentId]) if (id !== null) pairs.push([id, reparents.parentEntityType]);
		const entityIds = await endpoints(tx, params, view, pairs);
		return { kind: "move", entityIds, entityId, parentId, previous };
	}

	const change = changesLink!;
	if (change.operation === "link") {
		exactKeys(value, ["from_entity_id", "to_entity_id"]);
		const from = recordId(value?.from_entity_id);
		const to = recordId(value?.to_entity_id);
		if (from === to) throw new ToolUserError("A record cannot link to itself", 400);
		const entityIds = await endpoints(tx, params, view, [[from, change.fromEntityType], [to, change.toEntityType]]);
		const result = await linkRelationship({
			action: "link", from_entity_id: from, to_entity_id: to,
			relationship_type_slug: change.relationshipType, source: "ui",
		}, caller.ctx, { sql: tx, acyclic: change.acyclic === true });
		if (result.action !== "link" || !("relationship" in result) || !result.relationship) {
			throw new ToolUserError("Relationship was not created", 409);
		}
		return { kind: "link", entityIds, relationshipId: Number(result.relationship.id), exists: true };
	}

	exactKeys(value, ["relationship_id"]);
	const relationshipId = recordId(value?.relationship_id);
	const [row] = await tx`
		SELECT r.from_entity_id, r.to_entity_id, rt.slug, rt.purpose, rt.is_symmetric
		FROM entity_relationships r JOIN entity_relationship_types rt ON rt.id = r.relationship_type_id
		WHERE r.id = ${relationshipId} AND r.organization_id = ${organizationId}
			AND r.deleted_at IS NULL AND rt.deleted_at IS NULL
			AND ${tx.unsafe(PRIVATE_TARGET_SQL)} IS NULL
		FOR UPDATE OF r FOR SHARE OF rt
	`;
	if (!row || row.from_entity_id == null || row.to_entity_id == null) {
		throw new ToolUserError("Stored relationship not found", 404);
	}
	if (row.slug !== change.relationshipType || row.purpose === "identity") {
		throw new ToolUserError("Relationship outside the allowed type", 403);
	}
	const entityIds = await endpoints(tx, params, view, [
		[Number(row.from_entity_id), change.fromEntityType], [Number(row.to_entity_id), change.toEntityType],
	], !!row.is_symmetric);
	const result = await removeManualRelationship(tx, caller.ctx, relationshipId);
	return { kind: "link", entityIds, relationshipId, exists: !result.relationshipRemoved };
}
