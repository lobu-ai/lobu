/**
 * Entity Management Utility
 *
 * Minimal CRUD operations for entities table.
 * All validation handled by database constraints and triggers.
 * Organization scoping ensures data isolation.
 */

import { createHash } from "node:crypto";
import { deriveToolActorSource } from './apply-context';
import { recordKey, recordKeyColumn } from '@lobu/core/contracts/entity-reference';
import { isAssertedManualEdit, isManualUserEdit, type ManualEditRefusal, manualEditRefusal } from '../auth/direct-user-context';
import { permitsEntityUpdate } from '../authz/caller-action-allowlist';
import { MEMBER_ENTITY_TYPE_SLUG } from '../tools/constants';
import type { EntityIdentity } from '@lobu/core/contracts/tools/manage-entity';
import { attachEntityIdentities, identityMemberExistsSql, identityMemberIdsSql, identityRootSql } from './entity-identity';
import { type EntityReadRestrictions, entityReadPolicySql, entityReadRestrictions, filterEntityReadRows } from '../authz/entity-read-policy';
import { PRIVATE_TARGET_SQL } from './relationship-claims';
import { type EventReadScope, eventReadScopeFromToolContext, eventReadSql } from '../authz/event-read-scope';
import { readableRelationshipSql } from '../authz/relationship-read-policy';
import { ACL_RESOURCE_TYPE_SLUG, type EntityMetrics } from "@lobu/connector-sdk";
import { classifyToolError, getErrorMessage, slugify } from "@lobu/core";
import { VIEW_PATH_MARKER } from "@lobu/core/contracts/tools/view-path";
import type { AttributeFilter } from "@lobu/core/contracts/tools/collection-selection";
import { ENTITY_LIST_METADATA_SORT_PREFIX, ENTITY_LIST_SORT_KEYS, entityMetadataSortType, type EntityMetadataSortType } from "@lobu/core/contracts/tools/entity-list-sort";
import { attributeFilterSql, validateAttributeFilters } from "./attribute-filters";
import { feedLinkedToBusinessEntitySql } from "../authz/channel-about";
import { type AuthzScope, authzScopeFromToolContext } from "../authz/scope";
import type {
	ValidatedEntityRowInsert,
	ValidatedEntityRowPatch,
} from "../authz/entity-row-validation";
import {
	EntityRowValidationError,
	validateEntityRowInsertGrantingApprovedFields,
	validateEntityRowPatch,
	validateEntityRowPatchGrantingApprovedFields,
} from "../authz/entity-row-validation";
import {
	deferEntityFieldChange,
	type DeferredMutation,
	type MutationAttribution,
	runMutationGate,
} from "../authz/entity-mutation-gate";
import {
	type EntityPolicyPrincipalKind,
	mutationPrincipalId,
	automationIdFromPrincipalId,
} from "../authz/entity-policy";
import { type DbClient, getDb, pgBigintArray, pgTextArray } from "../db/client";
import type { Env } from "../index";
import { entitySegmentPredicate } from "../metrics/compiler";
import { canReadWorkspaceIdentity, memberReadRole } from "../tools/access-control";
import { querySqlImpl } from "../tools/admin/query_sql";
import type { ToolContext } from "../tools/registry";
import {
	correlatedEntityLinkBranches,
	entityLinkMatchSql,
	STANDARD_IDENTITY_NAMESPACES,
} from "./content-search";
import {
	computeFieldMerge,
	type FieldControl,
	type FieldMergeResult,
	type FieldWriteSource,
	mismatchedExpectedFields,
} from "./entity-field-merge";
import {
	type EntityHookContext,
	type EntityTransactionHookContext,
	getEntityHooks,
} from "./entity-hooks";
import { ToolUserError, toolErrorHttpStatus } from "./errors";
import { boundedQuery, cancellable, classifyReadQueryFailure } from "./bounded-read";
import { QUERY_SQL_STATEMENT_TIMEOUT_MS } from "./content-read-bounds";
import { EntityPolicyDenialError } from "./entity-write-denial-audit";
import { validateAndScopeQuery } from "./execute-data-sources";
import logger from "./logger";
import { isUniqueViolation } from "./pg-errors";
import { requireWriteAccess } from "./organization-access";
import { readEntityStamps } from "./entity-stamps";
import { RESERVED_ENTITY_TYPE_SLUGS } from "./reserved";
import { canSeeMemberEmail, resolveMemberSchemaFieldsFromSchema } from "./member-entity-type";
import {
	invalidateOrgAcl,
	lockOrgForAclInvalidation,
} from "../authz/acl-generation";
import { withAclPrivilege } from "./relationship-validation";

/** Minimal type shape needed to count stored vs derived entity rows. */
export type EntityTypeCountInput = {
	id: number;
	slug: string;
	backing_sql?: string | null;
	backing_source?: string | null;
};

/**
 * Count stored rows in `entities` for a type. Used where only physical rows
 * matter (e.g. blocking conversion of a populated type to a derived view).
 * Prefer {@link countEntitiesOfType} for display counts — that path also
 * counts derived views via the same executor as list/detail.
 */
export async function countStoredEntitiesOfType(
	typeId: number,
	organizationId: string,
	db: DbClient = getDb(),
): Promise<number> {
	const sql = db;
	const rows = await sql`
    SELECT COUNT(*)::int as count
    FROM entities e
    WHERE e.entity_type_id = ${typeId}
      AND e.organization_id = ${organizationId}
      AND e.deleted_at IS NULL
  `;
	return Number(rows[0]?.count || 0);
}

/**
 * Run a derived entity type's `backing_sql` through the shared `querySqlImpl`
 * executor (org-scoped internal tables or connection pushdown). List, detail
 * resolve, and type-level counts all go through this so pagination/total_count
 * stay consistent.
 */
export async function queryDerivedEntityView(
	backingSql: string,
	backingSource: string | undefined,
	page: { limit: number; offset: number; search?: string; filters?: AttributeFilter[]; sort_by?: string; sort_order?: "asc" | "desc" },
	ctx: ToolContext,
	options?: { preservePageRows?: boolean; exactSlug?: string; keyColumn?: string },
): Promise<Awaited<ReturnType<typeof querySqlImpl>>> {
	// External sources receive typed selection and own dialect-safe pushdown.
	return querySqlImpl(
		{
			sql: backingSql,
			connection: backingSource,
			limit: page.limit,
			offset: page.offset,
			// The entity table defaults to created_at, which derived rows synthesize
			// on read. Preserve backing order instead of requiring that source column.
			sort_by: page.sort_by === "created_at" ? undefined : page.sort_by,
			sort_order: page.sort_order ?? "desc",
		},
		undefined,
		ctx,
		{
			// An empty selection still identifies a collection read: capable
			// sources can return its total without counting ordinary event reads.
			// Record lookups remain bounded and carry no collection selection.
			...(options?.exactSlug === undefined || page.search || page.filters?.length ? {
				selection: { filters: page.filters, search: page.search },
				stableIdentityColumns: options?.keyColumn ? [options.keyColumn] : [...DERIVED_SLUG_COLUMNS],
			} : {}),
			...(options?.preservePageRows
				? { maxSerializedResultBytes: Number.POSITIVE_INFINITY }
				: {}),
			...(options?.exactSlug !== undefined
				? { exactMatch: { columns: options.keyColumn ? [options.keyColumn] : [...DERIVED_SLUG_COLUMNS], value: options.exactSlug,
					...(options.keyColumn ? { verbatim: true } : {}) } }
				: {}),
		},
	);
}

/**
 * Display count for one entity type: canonical stored roots, or the derived
 * view's `total_count` from {@link queryDerivedEntityView} (same path as list).
 * A derived count is undefined when its source reports no total or the query
 * fails, so a broken view cannot poison type lists with a fabricated 0.
 */
export async function countEntitiesOfType(
	type: EntityTypeCountInput,
	ctx: ToolContext,
  readRestrictions?: EntityReadRestrictions,
  /** Pass the open transaction, if any: a second pooled connection can deadlock the pool. */
  db: DbClient = getDb(),
): Promise<number | undefined> {
  const restrictions = readRestrictions ?? await entityReadRestrictions(db, ctx);
  if (restrictions.some(rule => rule.entity_id === null && (rule.entity_type_slug === null || rule.entity_type_slug === type.slug))) return 0;
	if (type.backing_sql) {
		try {
			const result = await queryDerivedEntityView(
				type.backing_sql,
				type.backing_source ?? undefined,
				{ limit: 1, offset: 0 },
				ctx,
			);
			if (!result.error) return result.total_count;
			logger.warn(
				{ err: result.error, entityType: type.slug },
				"Failed to count derived entity type rows",
			);
		} catch (err) {
			logger.warn(
				{ err, entityType: type.slug },
				"Failed to count derived entity type rows",
			);
		}
		return undefined;
	}
	const params: unknown[] = [ctx.organizationId, type.id];
	const readPredicate = entityReadPolicySql(restrictions, 'e', params);
	const rows = await db.unsafe<{ count: number }>(`
    SELECT COUNT(*)::int AS count FROM entities e
    WHERE e.organization_id = $1 AND e.entity_type_id = $2 AND e.deleted_at IS NULL
      AND ${identityRootSql('e')} AND ${readPredicate}
  `, params);
  return Number(rows[0]?.count || 0);
}

/**
 * Batch display counts for entity-type list / bootstrap. One GROUP BY for all
 * stored roots, plus parallel derived view counts via
 * {@link countEntitiesOfType}.
 */
export async function getEntityCountsByTypes(
	types: EntityTypeCountInput[],
	ctx: ToolContext,
): Promise<Map<number, number>> {
	const counts = new Map<number, number>();
	if (types.length === 0) return counts;

	const restrictions = await entityReadRestrictions(getDb(), ctx);
	const stored = types.filter((t) => !t.backing_sql);
	const derived = types.filter((t) => !!t.backing_sql);

	if (stored.length > 0) {
		const sql = getDb();
		const params: unknown[] = [ctx.organizationId];
		const readPredicate = entityReadPolicySql(restrictions, 'e', params);
		const rows = await sql.unsafe<{ entity_type_id: number; entity_count: number }>(`
      SELECT e.entity_type_id AS entity_type_id, COUNT(*)::int as entity_count
      FROM entities e
      WHERE e.organization_id = $1
        AND e.deleted_at IS NULL
        AND ${identityRootSql('e')} AND ${readPredicate}
      GROUP BY e.entity_type_id
    `, params);
		for (const row of rows) {
			counts.set(Number(row.entity_type_id), Number(row.entity_count));
		}
	}

	if (derived.length > 0) {
		await Promise.all(
			derived.map(async (t) => {
				const count = await countEntitiesOfType(t, ctx, restrictions);
				if (count !== undefined) counts.set(t.id, count);
			}),
		);
	}

	return counts;
}

interface EntityCreateOptions {
	skipHooks?: boolean;
	hookContext?: EntityHookContext;
	/** Join an existing semantic mutation transaction when supplied. */
	sql?: DbClient;
	/**
	 * Fields a human already approved on a create card. Absent means none, so an
	 * escalate throws and the caller routes the create into an approval.
	 *
	 * See `validateEntityRowInsertGrantingApprovedFields`'s `approvedFields`.
	 */
	approvedFields?: readonly string[];
	/**
	 * Semantic caller hook executed after the row insert but before commit.
	 * Provisioning writers omit it; manage_entity and approved creates use it for
	 * canonical entity.created.
	 */
	afterPersist?: (created: InsertedEntityRow, tx: DbClient) => Promise<void>;
}

interface EntityUpdateOptions {
	/** Join an existing semantic mutation transaction when supplied. */
	sql?: DbClient;
	/** Keep an automatically derived label current until its name is customized. */
	derivedName?: {
		fields: readonly string[];
		compute: (metadata: Readonly<Record<string, unknown>>) => string;
	};
	/** Keyed identities keep their existing URL when their display label changes. */
	preserveSlug?: boolean;
	/**
	 * Semantic caller hook executed after the row write but before commit. Low-level
	 * projection writers omit it; manage_entity uses it for canonical entity.updated.
	 */
	afterPersist?: (
		before: {
			name: string | null;
			slug: string | null;
			parent_id: number | null;
			metadata: Record<string, unknown> | null;
			content: string | null;
		},
		after: CreatedEntity,
		tx: DbClient,
	) => Promise<void>;
	policyPrincipalKind?: EntityPolicyPrincipalKind;
	/**
	 * A declared view action invoked by the signed-in user. The caller
	 * (`invokeViewAction`) authorized this write from the CURRENT view row, which
	 * only an owner/admin can set, so that declaration stands in for the
	 * org-role check. The write is never a manual edit: it runs the mutation gate
	 * and claims no field ownership, so a human-owned field or an escalating rule
	 * defers it to an approval.
	 */
	viewAction?: { key: string; expectedParentId?: number | null };
	/** Attribution for a deferred approval of blocked fields. Defaults to 'agent'. */
	attribution?: MutationAttribution;
	/** Causal parent for a deferred approval run. */
	parentRunId?: number | null;
	/**
	 * The resolved acting-principal id (`automation:<id>` / agent id / null), from the
	 * shared {@link resolveActingPrincipal} seam. Used directly for per-principal
	 * policy matching — the caller owns identity resolution, not this function.
	 */
	principalId?: string | null;
	/**
	 * The automation's owning agent, folded into the gate so the agent's envelope
	 * binds an automation's direct update (a reaction script) — see the gate's
	 * `ownerAgentId`. Null for agent/user writes.
	 */
	ownerAgentId?: string | null;
	/**
	 * False iff an automation whose owning agent couldn't be resolved — the gate fails
	 * closed (deny). See the gate's `ownerResolved`. Defaults true.
	 */
	ownerResolved?: boolean;
}

// ============================================
// Shared Helpers
// ============================================

const MANUAL_EDIT_REFUSAL_MESSAGES: Record<ManualEditRefusal, string> = {
	missing_scope:
		"manual_edit needs a token minted with the entities:manual_edit scope by a person in the Lobu web app, and this caller does not hold it. Nothing was written.",
	delegated_caller:
		"manual_edit cannot be asserted by an agent, MCP session, chat turn or Automation; only a person's own edit relayed by a first-party backend qualifies. Nothing was written.",
};

/** Entity attributes an `expected` precondition may not name: it guards metadata only. */
const NON_METADATA_EXPECTED_KEYS: ReadonlySet<string> = new Set(["name", "content", "slug", "parent_id"]);

/**
 * Refuse an `expected` key that is not a metadata field name (HTTP 400). A
 * `$`-name is the reserved column namespace rules and approvals use for
 * attributes, so it can never name a metadata field either.
 */
function assertExpectedNamesMetadata(expected: Record<string, unknown>): void {
	const invalid = Object.keys(expected).filter(
		(key) => NON_METADATA_EXPECTED_KEYS.has(key) || key.startsWith("$"),
	);
	if (invalid.length > 0) {
		throw new ToolUserError(
			`expected only takes metadata field names; ${invalid.join(", ")} cannot be used as a precondition.`,
			400,
			"VALIDATION",
		);
	}
}

/** The live row moved since the caller read it (HTTP 409); names only, never values. */
function preconditionFailed(mismatchedFields: string[]): ToolUserError {
	return new ToolUserError(
		`Precondition failed: ${mismatchedFields.join(", ")} changed since it was read, so nothing was written. Re-read the entity and retry with its current values.`,
		409,
		"PRECONDITION_FAILED",
		{ mismatched_fields: mismatchedFields },
	);
}

/** `manual_edit: true` that this caller may not assert (HTTP 403). */
function manualEditNotAllowed(refusal: ManualEditRefusal): ToolUserError {
	return new ToolUserError(MANUAL_EDIT_REFUSAL_MESSAGES[refusal], 403, "MANUAL_EDIT_NOT_ALLOWED");
}

/**
 * Convert a numeric embedding array to a PostgreSQL vector literal.
 */
export function toVectorLiteral(
	embedding: number[] | null | undefined,
): string | null {
	if (!embedding || embedding.length === 0) return null;
	return `[${embedding.join(",")}]`;
}

// ============================================
// Type Definitions
// ============================================

export interface EntityData {
  entity_type: string;
  name: string;
  slug?: string; // Auto-generated from name if not provided
  parent_id?: number | null;

  // Organization scoping
  organization_id?: string;

  // Attribution: entities.created_by is NOT NULL and FK → user. Set explicitly by
  // the approval-apply path to the approving human (an automation/agent proposer isn't
  // a user row). Falls back to "system" — which is only valid where a matching
  // user exists — when omitted.
  created_by?: string | null;

  // Content & embeddings (used by memory entities and any content-bearing entity)
  content?: string | null;
  embedding?: number[] | null;
  content_hash?: string | null;

  // Metadata - contains all type-specific fields
  metadata?: Record<string, any>;

  // Optional human-correction note: on a human update it is stored on the
  // field_controls marker for every field this edit claims, so the automation (and
  // the UI) can show WHY the value was set. Ignored for agent/system writes.
  field_note?: string | null;

  // Approve/affirm: field names whose CURRENT value the human endorses as-is.
  // No value change, but ownership is claimed so an automation can't later overwrite
  // them without an approval. This is the "approve" half of the recap feedback
  // loop; "correct" is a normal metadata update. Ignored for agent/system writes.
  affirm_fields?: string[] | null;

  // Asserted manual edit: a token minted with `entities:manual_edit` asserts the
  // signed-in person made this change (isAssertedManualEdit). Refused with 403
  // `MANUAL_EDIT_NOT_ALLOWED` when the caller may not assert it.
  manual_edit?: boolean | null;

  // Optimistic-concurrency precondition: metadata field -> the value the caller
  // read. Checked under the row lock; any mismatch writes nothing and fails 409
  // `PRECONDITION_FAILED` with the mismatched field names (never live values).
  expected?: Record<string, unknown> | null;
}

export interface CreatedEntity {
  id: number;
  /** Public source id, including null for an anonymous SQL view. Never a PG id. */
  source_record_id?: string | null;
  identity?: EntityIdentity;
  /** Internal ownership projection used to avoid cross-org audit anchors. */
  organization_id?: string;
  entity_type_id?: number;
  entity_type: string;
  name: string;
  slug: string;
  parent_id: number | null;
  parent_name?: string | null;
  parent_slug?: string | null;
  parent_entity_type?: string | null;
  metadata?: Record<string, any> | null;
  created_at: Date;
  total_content?: number | null;
  active_connections?: number | null;
  automations_count?: number | null;
  children_count?: number | null;
  warnings?: string[];
}

/**
 * Outcome of the ownership-aware merge in `updateEntity`, threaded out so the
 * caller can queue an approval for blocked (human-owned) fields. Kept off the
 * shared `CreatedEntity` interface — only `updateEntity`'s return carries it.
 */
export interface FieldMergeInfo {
  applied: string[];
  blocked: Record<string, { current: unknown; proposed: unknown }>;
}

// ============================================
// Transaction-bound row writes
// ============================================

/**
 * Join a caller-owned transaction or open one when the caller only has the
 * pool. The physical row helpers below deliberately never decide transaction
 * ownership themselves; entry points use this boundary before check-then-write
 * projections so every helper receives a real transaction handle.
 */
export function withEntityWriteTransaction<T>(
	db: DbClient,
	write: (tx: DbClient) => Promise<T>,
): Promise<T> {
	return typeof db.savepoint === "function" ? write(db) : db.begin(write);
}

/**
 * Physical entity-row values accepted by the internal write kernel.
 *
 * This is deliberately below the semantic CRUD layer: it performs no access,
 * policy, hook, schema, or hierarchy checks and never opens a transaction. A
 * caller must pass the pool/transaction handle that already owns those
 * decisions. Keeping the handle explicit lets projection writers join their
 * surrounding transaction without issuing entity SQL outside this module.
 */
export interface EntityRowInsert {
	organizationId: string;
	entityTypeId: number;
	name: string;
	slug: string;
	parentId?: number | null;
	metadata?: Record<string, unknown>;
	createdBy: string;
	content?: string | null;
	embedding?: number[] | null;
	contentHash?: string | null;
}

/** Columns the physical kernel may change without making selectors dynamic. */
export interface EntityRowPatch {
	name?: string;
	slug?: string;
	parentId?: number | null;
	metadata?: Record<string, unknown> | null;
	fieldControls?: Record<string, unknown>;
	content?: string | null;
	embedding?: number[] | null;
	/** true stamps deleted_at. This path never clears an existing tombstone. */
	softDelete?: boolean;
}

export interface InsertedEntityRow {
	id: number;
	name: string;
	slug: string;
	parent_id: number | null;
	metadata: Record<string, unknown> | null;
	created_at: Date;
}

async function insertEntityRowWithConflictMode(
	params: {
		tx: DbClient;
		row: EntityRowInsert;
	},
	onConflictDoNothing: boolean,
): Promise<InsertedEntityRow | null> {
	const { tx, row } = params;
	const embeddingLiteral = toVectorLiteral(row.embedding);
	const conflictClause = onConflictDoNothing ? tx`ON CONFLICT DO NOTHING` : tx``;
	const rows = await tx<InsertedEntityRow>`
    INSERT INTO entities (
      organization_id, entity_type_id, name, slug, parent_id, metadata,
      created_by, content, embedding, content_hash,
      created_at, updated_at
    ) VALUES (
      ${row.organizationId}, ${row.entityTypeId}, ${row.name}, ${row.slug},
      ${row.parentId ?? null}, ${tx.json(row.metadata ?? {})},
      ${row.createdBy}, ${row.content ?? null}, ${embeddingLiteral}::vector,
      ${row.contentHash ?? null}, current_timestamp, current_timestamp
    )
    ${conflictClause}
    RETURNING id, name, slug, parent_id, metadata, created_at
  `;
	return rows[0] ?? null;
}

/**
 * Insert one physical entity row using exactly the caller's DB handle.
 *
 * Takes only a validated row — mint one with `validateEntityRowInsert`, or
 * `unvalidatedEntityRowInsert` for platform bookkeeping outside tenant rules.
 * Same brand as {@link patchEntityRows}, for the same reason: skipping the
 * check has to be a compile error, not a thing a caller can simply forget.
 */
export async function insertEntityRow(params: {
	tx: DbClient;
	row: ValidatedEntityRowInsert;
}): Promise<InsertedEntityRow> {
	const inserted = await insertEntityRowWithConflictMode(params, false);
	if (!inserted) throw new Error("Failed to create entity");
	return inserted;
}

/**
 * Try one physical entity insert and return null on any uniqueness conflict.
 * This deliberately mirrors PostgreSQL's untargeted `ON CONFLICT DO NOTHING`;
 * callers own the domain-specific lookup that resolves the winning row.
 *
 * Validated-only, exactly like {@link insertEntityRow} — a create that routes
 * through the conflict-tolerant writer is still a create.
 */
export function tryInsertEntityRow(params: {
	tx: DbClient;
	row: ValidatedEntityRowInsert;
}): Promise<InsertedEntityRow | null> {
	return insertEntityRowWithConflictMode(params, true);
}

/** Total candidates, including the base, before using a caller's fallback. */
const DERIVED_SLUG_ATTEMPTS = 20;

type DerivedSlugScope = {
	organizationId: string;
	parentId: number | null;
} & (
	| {
			/**
			 * The name is the row's identity: a live namesake is a duplicate, including
			 * one holding a suffix assigned after a tombstone. Its slug is returned for
			 * the unique index to reject.
			 */
			liveCollision: "reject";
			name: string;
	  }
	| {
			/** A cosmetic slug: live holders are skipped like tombstones. */
			liveCollision: "suffix";
			baseSlug: string;
	  }
);

/**
 * What a name-derived slug would be if URLs could hold every script: `slugify`
 * keeps only a-z and 0-9, so "Договор 5" and "Школа 5" both become "5", "Gül"
 * and "Göl" both "g-l", and a name in Chinese becomes nothing at all. Two names
 * are the same name when their keys match, whatever their slugs do.
 */
function nameKey(name: string): string {
	const key = name
		.normalize("NFC")
		.toLowerCase()
		.replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
		.replace(/^-+|-+$/g, "");
	return key || name.trim();
}

function numberedSlugs(stem: string): string[] {
	return Array.from({ length: DERIVED_SLUG_ATTEMPTS }, (_, i) => (i === 0 ? stem : `${stem}-${i + 1}`));
}

/**
 * Makes writers of one name, and of names that share its slug, take turns until
 * they commit: namesakes can hold different slugs, which the unique index
 * allows. Take it before any row lock, including those of lifecycle hooks: an
 * update waiting here must not hold the type row a create needs, and a create
 * waiting here must not hold the organization row an update needs.
 */
async function lockEntityName(tx: DbClient, organizationId: string, name: string): Promise<void> {
	const lockKey = `entity-name:${organizationId}:${slugify(name) || nameKey(name)}`;
	await tx`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
}

/** The slugs a scope may take, best first, and every slug a namesake may hold. */
function derivedSlugCandidates(scope: DerivedSlugScope): { candidates: string[]; family: string[] } {
	if (scope.liveCollision === "suffix") {
		const candidates = numberedSlugs(scope.baseSlug);
		return { candidates, family: candidates };
	}
	const baseSlug = slugify(scope.name);
	const key = nameKey(scope.name);
	const shared = numberedSlugs(baseSlug);
	if (key === baseSlug) return { candidates: shared, family: shared };
	// `slugify` dropped letters, so other names share the base: past it, use
	// slugs only this name produces.
	const hash = createHash("sha256").update(key).digest("hex").slice(0, 8);
	const own = numberedSlugs(`${baseSlug || "record"}-${hash}`);
	return {
		candidates: baseSlug ? [baseSlug, ...own] : own,
		// A record can hold a numbered or empty slug it was given before names
		// were compared.
		family: [...shared, ...own],
	};
}

/**
 * Find a free candidate or a live collision the caller must reject.
 * `entities_slug_parent_unique` includes tombstones, so derived slugs skip
 * them, and skip a live record whose different name merely slugifies the same.
 * Null when every readable candidate is taken and may be skipped.
 */
async function pickDerivedSlug(
	tx: DbClient,
	scope: DerivedSlugScope,
	from: number,
	excludeEntityId: number | null,
): Promise<{ slug: string; attempt: number } | null> {
	const { candidates, family } = derivedSlugCandidates(scope);
	const holders = await tx<{ slug: string; name: string; live: boolean }>`
    SELECT slug, name, (deleted_at IS NULL) AS live FROM entities
    WHERE organization_id = ${scope.organizationId}
      AND COALESCE(parent_id, 0) = ${scope.parentId ?? 0}
      AND slug = ANY(${pgTextArray(family)}::text[])
      AND id IS DISTINCT FROM ${excludeEntityId}
  `;
	if (scope.liveCollision === "reject") {
		const baseSlug = slugify(scope.name);
		const key = nameKey(scope.name);
		const duplicate = holders.find(
			(holder) =>
				holder.live &&
				(slugify(holder.name) === baseSlug
					? nameKey(holder.name) === key
					: // Its own name does not lead here, so it was given this slug
						// explicitly. That claims the address whatever it is called.
						holder.slug === baseSlug),
		);
		if (duplicate) return { slug: duplicate.slug, attempt: from };
	}
	const taken = new Set(holders.map((holder) => holder.slug));
	const free = candidates.findIndex((slug, i) => i >= from - 1 && !taken.has(slug));
	return free === -1 ? null : { slug: candidates[free] as string, attempt: free + 1 };
}

/**
 * Insert an entity whose slug the platform derives (not one a caller chose),
 * skipping tombstones and, for cosmetic slugs, live holders. The probe is
 * advisory; the unique index stays the arbiter of one slug. Savepoints let cosmetic slugs
 * retry concurrent collisions without aborting the caller's transaction.
 * Once readable suffixes run out, `fallbackSlug` is the last attempt;
 * without one, it fails.
 */
export async function insertEntityRowWithDerivedSlug(params: {
	tx: DbClient;
	scope: DerivedSlugScope;
	fallbackSlug?: string;
	/** Validate the row for one candidate slug, on the savepoint handle. */
	validate: (tx: DbClient, slug: string) => Promise<ValidatedEntityRowInsert>;
}): Promise<InsertedEntityRow> {
	const { tx, scope } = params;
	const insertWithSlug = (slug: string) =>
		tx.savepoint(async (sp) =>
			insertEntityRow({ tx: sp, row: await params.validate(sp, slug) }),
		);
	let from = 1;
	for (;;) {
		const picked = await pickDerivedSlug(tx, scope, from, null);
		if (!picked) break;
		try {
			return await insertWithSlug(picked.slug);
		} catch (err) {
			if (!isUniqueViolation(err, "entities_slug_parent_unique")) throw err;
			// The slug belongs to a live namesake, or was just claimed explicitly.
			if (scope.liveCollision === "reject") throw err;
			from = picked.attempt + 1;
		}
	}
	if (params.fallbackSlug) return insertWithSlug(params.fallbackSlug);
	throw new Error(
		`No free slug for '${derivedSlugCandidates(scope).candidates[0]}' after ${DERIVED_SLUG_ATTEMPTS} attempts`,
	);
}

/**
 * Patch an explicit, bounded set of entity ids using the caller's DB handle.
 * Omitted fields remain unchanged; nullable fields distinguish null from
 * omission. Only live rows are patched — a tombstoned row is skipped, so this
 * path can never resurrect one. Every call touches updated_at, including a
 * fully blocked update whose patch ends up empty.
 *
 * Returns the ids actually written, ascending.
 */
export async function patchEntityRows(params: {
	tx: DbClient;
	ids: number[];
	/**
	 * Only a validated patch may be written. Mint one with
	 * `validateEntityRowPatch` (state rules run against the effective patch), or
	 * `unvalidatedEntityRowPatch` for platform bookkeeping outside tenant rules.
	 * The brand has no public constructor, so a caller that skips validation
	 * fails to compile rather than silently bypassing it.
	 */
	patch: ValidatedEntityRowPatch;
}): Promise<number[]> {
	if (params.ids.length === 0) return [];
	const { tx, patch } = params;
	const hasName = patch.name !== undefined;
	const hasSlug = patch.slug !== undefined;
	const hasParent = patch.parentId !== undefined;
	const hasMetadata = patch.metadata !== undefined;
	const hasFieldControls = patch.fieldControls !== undefined;
	const hasContent = patch.content !== undefined;
	const hasEmbedding = patch.embedding !== undefined;

	const idsLiteral = pgBigintArray(params.ids);
	const embeddingLiteral = toVectorLiteral(patch.embedding);
	const rows = await tx<{ id: number }>`
    UPDATE entities SET
      name = CASE WHEN ${hasName} THEN ${patch.name ?? null} ELSE name END,
      slug = CASE WHEN ${hasSlug} THEN ${patch.slug ?? null} ELSE slug END,
      parent_id = CASE WHEN ${hasParent} THEN ${patch.parentId ?? null}::bigint ELSE parent_id END,
      metadata = CASE WHEN ${hasMetadata} THEN ${patch.metadata == null ? null : tx.json(patch.metadata)} ELSE metadata END,
      field_controls = CASE WHEN ${hasFieldControls} THEN ${tx.json(patch.fieldControls ?? {})} ELSE field_controls END,
      content = CASE WHEN ${hasContent} THEN ${patch.content ?? null} ELSE content END,
      embedding = CASE WHEN ${hasEmbedding} THEN ${embeddingLiteral}::vector ELSE embedding END,
      deleted_at = CASE WHEN ${patch.softDelete === true} THEN current_timestamp ELSE deleted_at END,
      updated_at = current_timestamp
    WHERE id = ANY(${idsLiteral}::bigint[])
      AND deleted_at IS NULL
    RETURNING id
  `.catch((error: unknown) => {
		if (hasParent && isUniqueViolation(error, "entities_slug_parent_unique")) {
			throw new ToolUserError("A record with this slug already exists under that parent. Rename it before moving.", 409);
		}
		throw error;
	});
	const changed = rows.map((row) => Number(row.id)).sort((a, b) => a - b);
	if (patch.softDelete === true && changed.length > 0) {
		// Release the live identity keys in the same transaction as the entity
		// tombstone, so another entity can claim them without losing provenance.
		await tx`
      UPDATE entity_identities
      SET deleted_at = current_timestamp, updated_at = current_timestamp
      WHERE entity_id = ANY(${pgBigintArray(changed)}::bigint[])
        AND deleted_at IS NULL
    `;
	}
	return changed;
}

/** Hard-delete an explicit, bounded set of entity ids on the caller's handle. */
export async function hardDeleteEntityRows(params: {
	tx: DbClient;
	ids: number[];
}): Promise<number[]> {
	if (params.ids.length === 0) return [];
	const idsLiteral = pgBigintArray(params.ids);
	const rows = await params.tx<{ id: number }>`
    DELETE FROM entities
    WHERE id = ANY(${idsLiteral}::bigint[])
    RETURNING id
  `;
	return rows.map((row) => Number(row.id)).sort((a, b) => a - b);
}

/**
 * Point an explicit, bounded set of entities at their own workspace's live
 * type with the same slug as their current type. Rows whose workspace has no
 * such type, or already use it, are left alone.
 */
export async function repointEntityRowsToOwnType(params: {
	tx: DbClient;
	ids: number[];
}): Promise<number[]> {
	if (params.ids.length === 0) return [];
	const idsLiteral = pgBigintArray(params.ids);
	const rows = await params.tx<{ id: number }>`
    UPDATE entities e
    SET entity_type_id = own.id
    FROM entity_types current_type, entity_types own
    WHERE e.id = ANY(${idsLiteral}::bigint[])
      AND current_type.id = e.entity_type_id
      AND own.organization_id = e.organization_id
      AND own.slug = current_type.slug
      AND own.deleted_at IS NULL
      AND own.id <> e.entity_type_id
    RETURNING e.id
  `;
	return rows.map((row) => Number(row.id)).sort((a, b) => a - b);
}

/**
 * Lock one live entity in the caller's transaction, apply the pure ownership
 * merge, and persist the resulting metadata and controls through the physical
 * row kernel. Callers remain responsible for audit events or approval delivery.
 */
export async function mergeEntityFields(params: {
	tx: DbClient;
	entityId: number;
	fields: Record<string, unknown>;
	/** Governed top-level attributes from an approved composite proposal. */
	attributes?: Partial<Record<'$name' | '$parent_id' | '$content', unknown>>;
	source: FieldWriteSource;
	/** User id for a human edit; null/system otherwise. */
	actorId: string | null;
	note?: string | null;
	/** Snapshot the proposal was built on (deferred-apply staleness guard). */
	expectedCurrent?: Record<string, unknown> | null;
	/** Fields (human source) whose current value is approved as-is, claiming
	 * ownership without a value change. */
	affirm?: string[];
	/** Additional fields a non-human policy decision requires approval for. */
	requireApproval?: string[] | Set<string>;
	/**
	 * Set when this merge IS the application of a human-approved proposal, so a
	 * rule that escalates does not escalate the very write its escalation asked
	 * for. See `validateEntityRowPatchGrantingApprovedFields`'s `approvedFields`.
	 */
	approvedFields?: readonly string[];
	/** Assert caller-owned invariants on the full merge before validation or writes. */
	beforePersist?: (merge: FieldMergeResult) => void;
}): Promise<FieldMergeResult> {
	const { tx, entityId, fields, source, actorId } = params;
	// An approval may arrive long after the original hierarchy was checked.
	if (params.attributes?.$parent_id != null) {
		await lockHierarchy(tx, entityId);
	}
	const rows = await tx<{
		metadata: unknown; field_controls: unknown;
		name: string | null; parent_id: number | null; content: string | null;
	}>`
    SELECT metadata, field_controls, name, parent_id, content FROM entities
    WHERE id = ${entityId} AND deleted_at IS NULL
    FOR UPDATE
  `;
	if (rows.length === 0) {
		throw new ToolUserError(`Entity ${entityId} not found`, 404, "NOT_FOUND");
	}

	const metadata = parseEntityJsonObject(rows[0].metadata);
	const controls = parseEntityJsonObject(rows[0].field_controls) as Record<
		string,
		FieldControl
	>;
	const merge = computeFieldMerge({
		metadata,
		controls,
		fields,
		source,
		actorId,
		note: params.note ?? null,
		nowIso: new Date().toISOString(),
		expectedCurrent: params.expectedCurrent ?? null,
		affirm: params.affirm,
		requireApproval: params.requireApproval,
	});
	const attributePatch: EntityRowPatch = {};
	const liveAttributes: Record<string, unknown> = {
		$name: rows[0].name ?? null,
		$parent_id: rows[0].parent_id == null ? null : Number(rows[0].parent_id),
		$content: rows[0].content ?? null,
	};
	for (const [field, proposed] of Object.entries(params.attributes ?? {})) {
		const live = liveAttributes[field];
		if (params.expectedCurrent && Object.hasOwn(params.expectedCurrent, field) &&
			JSON.stringify(live) !== JSON.stringify(params.expectedCurrent[field] ?? null)) {
			merge.stale[field] = { expected: params.expectedCurrent[field] ?? null, live };
			continue;
		}
		if (JSON.stringify(live) === JSON.stringify(proposed ?? null)) continue;
		if (source !== 'human' && new Set(params.requireApproval ?? []).has(field)) {
			merge.blocked[field] = { current: live, proposed };
			continue;
		}
		if (field === '$name') attributePatch.name = String(proposed ?? '');
		if (field === '$parent_id') attributePatch.parentId = proposed as number | null;
		if (field === '$content') attributePatch.content = proposed as string | null;
		merge.applied[field] = { old: live, new: proposed };
		merge.changed = true;
	}
	params.beforePersist?.(merge);

	if (merge.changed) {
		if (attributePatch.parentId != null) {
			await preventEntityCycles(entityId, attributePatch.parentId, tx);
		}
		await patchEntityRows({
			tx,
			ids: [entityId],
			patch: await validateEntityRowPatchGrantingApprovedFields({
				tx,
				ids: [entityId],
				patch: {
					...attributePatch,
					metadata: merge.nextMetadata,
					fieldControls: merge.nextControls,
				},
				approvedFields: params.approvedFields ?? [],
			}),
		});
	}
	return merge;
}

function parseEntityJsonObject(value: unknown): Record<string, unknown> {
	if (value == null) return {};
	if (typeof value === "string") {
		try {
			return JSON.parse(value) as Record<string, unknown>;
		} catch {
			return {};
		}
	}
	return value as Record<string, unknown>;
}

// ============================================
// Validation Helpers
// ============================================

/**
 * What the rule says about the write the caller ACTUALLY proposed — `null` if it
 * is outright legal.
 *
 * A hold can split a legal write into an illegal fragment, and rescuing that is
 * the whole point of deferring. But the rescue only makes sense measured against
 * the FULL proposal, because that is what a card replays:
 *
 *  - deny → the caller's own proposal is illegal. Deferring would mint a card no
 *    approval could clear, so the denial stands. Returning it (rather than a
 *    boolean) lets the caller fail in the proposer's own terms; throwing the
 *    RESIDUAL's error would describe a write nobody made.
 *  - escalate → the card is right, and `fields` is what it must record. The
 *    residual verdict cannot supply that: it may allow, deny, or never run when
 *    every field is held. A card recording no escalated fields is stuck the
 *    moment it is approved.
 *
 * A rule that crashes or times out reads as a deny, so a broken rule surfaces as
 * an error rather than an unanswerable approval.
 */
async function fullProposalVerdict(params: {
	tx: DbClient;
	entityId: number;
	patch: EntityRowPatch;
}): Promise<EntityRowValidationError | null> {
	try {
		await validateEntityRowPatch({
			tx: params.tx,
			ids: [params.entityId],
			patch: params.patch,
		});
		return null;
	} catch (err) {
		if (!(err instanceof EntityRowValidationError)) throw err;
		return err;
	}
}

/**
 * Check for circular parent references in entity hierarchy.
 * Replaces the PostgreSQL `prevent_entity_cycles()` trigger.
 *
 * Walks up the ancestor chain from the proposed parent_id.
 * If we encounter `entityId` as an ancestor, that would create a cycle.
 */
async function preventEntityCycles(
	entityId: number | null,
	parentId: number | null,
	db: DbClient = getDb(),
	conflict = false,
): Promise<void> {
  if (parentId === null) return;

  const sql = db;
  const MAX_DEPTH = 10;
  let currentId: number | null = parentId;
  let depth = 0;

  while (currentId !== null) {
    if ((entityId !== null && currentId === entityId) || ++depth >= MAX_DEPTH) {
      throw new ToolUserError('Circular reference detected or hierarchy too deep (max 10 levels)', conflict ? 409 : 400, 'VALIDATION');
    }

    const rows: Array<Record<string, unknown>> = await sql`
      SELECT parent_id FROM entities WHERE id = ${currentId}
    `;
    currentId = rows[0]?.parent_id == null ? null : Number(rows[0].parent_id);
  }
}

// Serialize ancestor checks across replicas before locking individual records.
// A key-share lock for a foreign key alone would allow two opposite moves.
async function lockHierarchy(tx: DbClient, entityId: number): Promise<void> {
	await tx`
		SELECT 1 FROM organization WHERE id = (SELECT organization_id FROM entities WHERE id = ${entityId})
		FOR NO KEY UPDATE
	`;
}

/** Collect the entity and its parent hierarchy descendants for a force delete. */
async function loadEntityTreeIds(sql: DbClient, entityId: number): Promise<number[]> {
  const rows = await sql<{ id: number }>`
    WITH RECURSIVE entity_tree AS (
      SELECT id
      FROM entities
      WHERE id = ${entityId}
      UNION
      SELECT e.id
      FROM entities e
      JOIN entity_tree et ON e.parent_id = et.id
    )
    SELECT id
    FROM entity_tree
  `;

  return rows.map((row) => Number(row.id));
}

// ============================================
// CRUD Operations
// ============================================

/**
 * Create new entity
 * Entity is created in the user's organization
 */
/** `-` marks where a host path ends and a view begins (`/<type>/<slug>/-/views/<key>`),
 *  so a record stored under it would have an unreachable page. */
function assertSlugIsNotViewMarker(slug: string | null | undefined): void {
	if (slug === VIEW_PATH_MARKER) {
		throw new ToolUserError(
			`Slug '${VIEW_PATH_MARKER}' is reserved: it marks a view in page URLs`,
			400,
		);
	}
}

export async function createEntity(
	data: EntityData,
	opts?: EntityCreateOptions,
): Promise<CreatedEntity> {
	// Input validation
	if (!data.name || data.name.trim().length === 0) {
		throw new ToolUserError("Entity name is required", 400, "VALIDATION");
	}

	if (!data.entity_type || data.entity_type.trim().length === 0) {
		throw new ToolUserError("Entity type is required", 400, "VALIDATION");
	}

	// Illegal type *names* that are not knowledge types (routes / product words).
	// System types ($member, $resource) are valid entity instance types.
	if (
		(RESERVED_ENTITY_TYPE_SLUGS as readonly string[]).includes(
			data.entity_type.toLowerCase(),
		)
	) {
		throw new ToolUserError(
			`Cannot create entity with reserved type '${data.entity_type}'. Reserved: ${RESERVED_ENTITY_TYPE_SLUGS.join(", ")}`,
			400,
			"VALIDATION"
		);
	}

	if (!data.organization_id) {
		throw new Error("Organization ID is required");
	}

	assertSlugIsNotViewMarker(data.slug);
	const sql = opts?.sql ?? getDb();

	// Classify only the insert work. afterCreate can run after a pool-owned
	// transaction has committed, so its errors are not pre-write refusals.
	let created: InsertedEntityRow & { entity_type: string };
	try {
		created = await withEntityWriteTransaction(sql, async (tx) => {
			if (!data.slug) await lockEntityName(tx, data.organization_id as string, data.name);
			let createData = data;
			if (!opts?.skipHooks && opts?.hookContext) {
				const hooks = getEntityHooks(createData.entity_type);
				if (hooks?.beforeCreate) {
					createData = await hooks.beforeCreate(createData, {
						...opts.hookContext,
						sql: tx,
					});
				}
			}

			// Resolve entity_type slug → entity_types(id) via the schema search path:
			// tenant-local types win, then public catalog types.
			const typeRow = await tx<{ id: number; backing_sql: string | null }>`
        SELECT et.id, et.backing_sql
        FROM entity_types et
        LEFT JOIN organization o ON o.id = et.organization_id
        WHERE et.slug = ${createData.entity_type}
          AND et.deleted_at IS NULL
          AND (
            et.organization_id = ${createData.organization_id}
            OR o.visibility = 'public'
          )
        ORDER BY (et.organization_id = ${createData.organization_id}) DESC, et.id ASC
        LIMIT 1
      `;
			if (typeRow.length === 0) {
				throw new ToolUserError(
					`Unknown entity type '${createData.entity_type}'. Use client.entitySchema.listTypes() to list available types or client.entitySchema.createType(...) to create a custom type first.`,
					400,
				);
			}
			if (typeRow[0].backing_sql) {
				throw new ToolUserError(
					`Entity type '${createData.entity_type}' is derived (a SQL view) and has no stored rows. Edit its backing view instead of creating entities.`,
					400,
				);
			}

			if (createData.parent_id) {
				await preventEntityCycles(null, createData.parent_id, tx);
			}

			// THE create path. Everything a tenant, an agent or the API creates
			// arrives here, so this is where a rule has to be able to reject a row
			// born in a state no transition would have reached.
			const validate = (handle: DbClient, slug: string) =>
				validateEntityRowInsertGrantingApprovedFields({
					tx: handle,
					row: {
						organizationId: createData.organization_id as string,
						entityTypeId: typeRow[0].id,
						name: createData.name.trim(),
						slug,
						parentId: createData.parent_id || null,
						metadata: { ...createData.metadata },
						createdBy: createData.created_by || "system",
						content: createData.content?.trim() || null,
						embedding: createData.embedding,
						contentHash: createData.content_hash || null,
					},
					approvedFields: opts?.approvedFields ?? [],
				});
			// An explicit slug is the caller's word: a collision fails loudly.
			const inserted = createData.slug
				? await insertEntityRow({ tx, row: await validate(tx, createData.slug) })
				: await insertEntityRowWithDerivedSlug({
						tx,
						scope: {
							organizationId: createData.organization_id as string,
							parentId: createData.parent_id || null,
							name: createData.name,
							liveCollision: "reject",
						},
						validate,
					});
			await opts?.afterPersist?.(inserted, tx);
			return { ...inserted, entity_type: createData.entity_type };
		});
	} catch (error: unknown) {
		// Database constraint violations, by SQLSTATE.
		const pgCode = (error as { code?: unknown } | null)?.code;
		if (pgCode === "23505") {
			throw new ToolUserError("Entity already exists with this name or unique field", 400, "VALIDATION");
		}
		if (pgCode === "23503") {
			if (data.parent_id) {
				throw new ToolUserError(`Parent entity ${data.parent_id} does not exist`, 400, "VALIDATION");
			}
			throw new ToolUserError(`Foreign key violation: ${getErrorMessage(error)}`, 400, "VALIDATION");
		}
		if (pgCode === "23514") {
			throw new ToolUserError(`Invalid entity data: ${getErrorMessage(error)}`, 400, "VALIDATION");
		}
		throw error;
	}

	if (!opts?.skipHooks && opts?.hookContext) {
		const hooks = getEntityHooks(created.entity_type);
		if (hooks?.afterCreate) {
			await hooks.afterCreate(created, opts.hookContext);
		}
	}

	return created;
}

/**
 * Update existing entity
 * Database handles validation
 * Requires write access (entity must belong to user's organization)
 */
export async function updateEntity(
	entityId: number,
	data: Partial<EntityData>,
	_env: Env,
	ctx: ToolContext,
	opts?: EntityUpdateOptions,
): Promise<
	CreatedEntity & {
		fieldMerge?: FieldMergeInfo;
		deferred?: DeferredMutation;
		/** A `manual_edit` assertion was honoured AND the edit committed as the
		 *  person's own; false when a rule deferred the whole write and nothing
		 *  was recorded. */
		manualEditApplied: boolean;
	}
> {
	const sql = opts?.sql ?? getDb();
	if (opts?.derivedName && data.name !== undefined) {
		throw new ToolUserError("An explicit name cannot also be derived from metadata", 400, "VALIDATION");
	}
	const expected = data.expected ?? null;
	if (expected) assertExpectedNamesMetadata(expected);

	// Validate write access (uses PG for auth tables). A view action's grant is
	// its declaration, which the caller already checked against this entity.
	if (!opts?.viewAction) await requireWriteAccess(sql, entityId, ctx);

	assertSlugIsNotViewMarker(data.slug);

	const metadataUpdates = { ...data.metadata };
	const hasMetadataUpdates = Object.keys(metadataUpdates).length > 0;
	const affirmFields = Array.isArray(data.affirm_fields)
		? data.affirm_fields
		: [];

	// A genuine human edit (a real user, not an agent run) claims per-field
	// ownership so an automation can't later overwrite it without an approval. Every
	// non-human write (chat agent or automation reaction via manage_entity) is an
	// ownership-aware automation-source merge: unowned fields write, owned fields
	// are blocked and surfaced to the caller for an approval. There is no
	// plain-merge branch. A delegated client can carry the user's authority without
	// being a manual edit unless it holds `entities:manual_edit` and asserts the
	// edit (`manual_edit`), and verified Automation attribution prevents pinning
	// when the calling context happens to carry a signed-in user.
	const isHumanEdit =
		!opts?.viewAction &&
		(isManualUserEdit(ctx) || isAssertedManualEdit(ctx, data)) &&
		opts?.policyPrincipalKind !== "automation";
	// An unhonoured assertion must fail, never quietly become a non-human write
	// the caller believes is protected.
	if (data.manual_edit === true && !isHumanEdit) {
		// Verified Automation attribution is a delegation in itself, whatever the
		// caller's own token or session would otherwise allow.
		throw manualEditNotAllowed(
			opts?.policyPrincipalKind === "automation"
				? "delegated_caller"
				: (manualEditRefusal(ctx) ?? "delegated_caller"),
		);
	}
	const manualEditHonoured = data.manual_edit === true && isHumanEdit;
	// The audit trail of an assertion: which token client vouched for the person.
	const assertedByClient = manualEditHonoured ? (ctx.clientId ?? null) : null;
	// affirm_fields claims ownership, which only a human may do. An agent must
	// never silently claim a field — reject before touching the transaction.
	if (!isHumanEdit && affirmFields.length > 0) {
		throw new ToolUserError("affirm_fields is only allowed for human edits", 400, "VALIDATION");
	}

	const hasContent = data.content !== undefined;
	const contentValue = data.content?.trim() || null;
	const hasEmbedding = data.embedding !== undefined;

	// An affirm-only edit (approve a value as-is) has no metadata delta but still
	// must run the merge so it can claim field ownership.
	const hasAffirm = isHumanEdit && affirmFields.length > 0;

	// Outcome of the ownership-aware merge, threaded out so the caller can queue
	// an approval for blocked (human-owned) fields AFTER the tx commits.
	let fieldMerge: FieldMergeInfo | undefined;

	// Lock the entity row, merge metadata, and write in ONE transaction: concurrent
	// updates to the same entity serialize on the row lock, fixing the pre-existing
	// non-transactional read-modify-write race on entities.metadata.
	// Lifecycle hooks queue network-only side effects here (e.g. the $member
	// invitation email, which reads back the committed invitation row); they run
	// after commit so a failure can never roll back the write, mirroring the
	// approval path's postCommitEffects drain.
	const postCommitEffects: Array<() => Promise<void>> = [];
	const result = await withEntityWriteTransaction(sql, async (tx) => {
		if (data.name && data.slug == null && !opts?.preserveSlug) {
			await lockEntityName(tx, ctx.organizationId, data.name);
		}
		if (data.parent_id != null) await lockHierarchy(tx, entityId);
		// Resolve the type before any lock: `beforeUpdate` exists so a hook can
		// claim a coarser lock (e.g. the organization row) ahead of the entity
		// row, which the `current` SELECT below takes.
		const [type] = await tx`
			SELECT et.slug, et.metadata_schema -> 'x-lobu-stamps' AS stamps
			FROM entities e
			JOIN entity_types et ON et.id = e.entity_type_id
			WHERE e.id = ${entityId}
			  AND e.organization_id = ${ctx.organizationId}
			  AND e.deleted_at IS NULL
		`;
		// Stamped fields are server-owned. Drop a caller's value here so it never
		// reaches the gate, an approval card or `applied`; the row-validation seam
		// discards it again for writers that do not come through this function.
		for (const field of Object.keys(readEntityStamps(type?.stamps))) {
			delete metadataUpdates[field];
		}
		const hooks = type ? getEntityHooks(type.slug as string) : undefined;
		const hookContext: EntityTransactionHookContext = {
			organizationId: ctx.organizationId,
			userId: ctx.userId,
			env: _env,
			sql: tx,
			principal: ctx,
			actorSource: deriveToolActorSource(ctx),
			deferAfterCommit: (effect) => postCommitEffects.push(effect),
		};
		await hooks?.beforeUpdate?.(metadataUpdates, hookContext);
		// Canonical change events take an organization FK lock before commit. Claim
		// it before the entity row so organization deletion cannot hold the parent
		// while waiting on this row in the opposite order.
		await tx`
			SELECT 1 FROM organization
			WHERE id = ${ctx.organizationId}
			FOR KEY SHARE
		`;
		const current = await tx`
      SELECT e.metadata, e.field_controls, e.organization_id, et.slug AS entity_type,
             e.name, e.slug, e.parent_id, e.content
      FROM entities e
      JOIN entity_types et ON et.id = e.entity_type_id
      WHERE e.id = ${entityId} AND e.deleted_at IS NULL
      FOR UPDATE
    `;
		if (current.length === 0) {
			throw new ToolUserError(`Entity ${entityId} not found`, 404, "NOT_FOUND");
		}
		if (!await permitsEntityUpdate({
			organizationId: ctx.organizationId,
			actor: {
				kind: opts?.policyPrincipalKind ?? "agent",
				id: opts?.principalId ?? mutationPrincipalId({ agentId: ctx.agentId }),
				ownerAgentId: opts?.ownerAgentId ?? null,
			},
			callerAgentId: ctx.agentId,
			appPrincipalId: ctx.appPrincipalId,
			entityId,
			sql: tx,
		})) {
			throw new EntityPolicyDenialError({
				operation: "update",
				reason: "This entity is outside the caller's action allowlist.",
				deniedFields: [],
				entityId,
				entityType: String(current[0].entity_type),
				entityOrganizationId: String(current[0].organization_id),
			});
		}

		const existing = (
			typeof current[0].metadata === "string"
				? JSON.parse(current[0].metadata as string)
				: (current[0].metadata ?? {})
		) as Record<string, unknown>;
		const existingControls = (
			typeof current[0].field_controls === "string"
				? JSON.parse(current[0].field_controls as string)
				: (current[0].field_controls ?? {})
		) as Record<string, FieldControl>;
		// The precondition reads the row this transaction just locked, before any
		// policy, merge, event or approval work: a stale caller gets nothing.
		if (expected) {
			const mismatched = mismatchedExpectedFields(existing, expected);
			if (mismatched.length > 0) throw preconditionFailed(mismatched);
		}
		const currentParentId = current[0].parent_id == null ? null : Number(current[0].parent_id);
		if (opts?.viewAction?.expectedParentId !== undefined && currentParentId !== opts.viewAction.expectedParentId) {
			throw preconditionFailed(["parent_id"]);
		}
		if (data.parent_id != null) {
			await preventEntityCycles(entityId, data.parent_id, tx, !!opts?.viewAction);
		}
		// There is no ownership marker for top-level names. Only keep deriving a
		// label that still matches its prior projection; a custom or already
		// divergent label is preserved. This comparison stays under the row lock.
		const derivedName = opts?.derivedName &&
			current[0].name === opts.derivedName.compute(existing)
			? opts.derivedName : undefined;
		const proposedName = data.name ?? derivedName?.compute({ ...existing, ...metadataUpdates });
		let effectiveName = proposedName;
		const namingFieldsProposed = derivedName?.fields.some((field) =>
			Object.hasOwn(metadataUpdates, field) &&
			JSON.stringify(existing[field] ?? null) !== JSON.stringify(metadataUpdates[field] ?? null)
		) ?? false;

		// Non-human edits run ONE policy pass over metadata fields AND the
		// top-level attributes (name/content/parent_id as reserved $-paths, so a
		// field-scoped policy can target them too). A gated attribute is stripped
		// from this write and queued as a blocked change like any owned field —
		// otherwise "updates need approval" would gate metadata while an agent
		// could still rename or re-parent the entity.
		const requireApproval: string[] = [];
		const blockedAttributes: Record<
			string,
			{ current: unknown; proposed: unknown }
		> = {};
		let applyName = proposedName !== undefined;
		let applyParent = data.parent_id !== undefined;
		let applyContent = hasContent;
		// Computed for EVERY caller, not just the gated ones: when a write defers
		// as a whole, the card has to name every field the caller PROPOSED, and a
		// rule can escalate a human edit just as readily as an agent's.
		const attributeProposals: Record<
			string,
			{ current: unknown; proposed: unknown }
		> = {};
		if (applyName && (namingFieldsProposed || (proposedName ?? null) !== (current[0].name ?? null))) {
			attributeProposals.$name = {
				current: current[0].name ?? null,
				proposed: proposedName ?? null,
			};
		}
		if (applyParent && (data.parent_id ?? null) !== currentParentId) {
			attributeProposals.$parent_id = {
				current: currentParentId,
				proposed: data.parent_id ?? null,
			};
		}
		if (
			applyContent &&
			contentValue !== ((current[0].content as string | null) ?? null)
		) {
			attributeProposals.$content = {
				current: current[0].content ?? null,
				proposed: contentValue,
			};
		}
		if (!isHumanEdit) {
			const principalKind: EntityPolicyPrincipalKind =
				opts?.policyPrincipalKind ?? "agent";
			const fieldOwners = {
				...(Object.fromEntries(
					Object.keys(metadataUpdates).map((field) => [
						field,
						Object.hasOwn(existingControls, field) ? "human" : "none",
					]),
				) as Record<string, "human" | "none">),
				...(Object.fromEntries(
					Object.keys(attributeProposals).map((attr) => [attr, "none"]),
				) as Record<string, "none">),
			};
			if (Object.keys(fieldOwners).length > 0) {
				const decision = await runMutationGate({
					action: "update",
					organizationId: ctx.organizationId,
					principalKind,
					sql: tx,
					attribution: opts?.attribution ?? "agent",
					parentRunId: opts?.parentRunId ?? null,
					principalId:
						opts?.principalId ??
						mutationPrincipalId({ agentId: ctx.agentId }),
					ownerAgentId: opts?.ownerAgentId ?? null,
					ownerResolved: opts?.ownerResolved ?? true,
					entityTypeSlug: String(current[0].entity_type),
					entityId,
					entityOrgId: String(current[0].organization_id),
					fields: fieldOwners,
				});
				if (decision.outcome === "deny") {
					throw new EntityPolicyDenialError({
						operation: "update",
						reason: decision.reason,
						deniedFields: Object.keys(fieldOwners),
						entityId,
						entityType: String(current[0].entity_type),
						entityOrganizationId: String(current[0].organization_id),
					});
				}
				for (const field of decision.requireApproval) {
					if (attributeProposals[field]) {
						blockedAttributes[field] = attributeProposals[field];
						if (field === "$name") applyName = false;
						if (field === "$parent_id") applyParent = false;
						if (field === "$content") applyContent = false;
					} else {
						requireApproval.push(field);
					}
				}
			}
		}

		// Holding the derived label must also hold its changing inputs. Otherwise
		// this write itself creates a name/metadata mismatch that the next
		// promotion mistakes for a custom label, permanently losing tracking.
		if (derivedName && blockedAttributes.$name) {
			for (const field of derivedName.fields) {
				if (Object.hasOwn(metadataUpdates, field) &&
					JSON.stringify(existing[field] ?? null) !== JSON.stringify(metadataUpdates[field] ?? null) &&
					!requireApproval.includes(field)) {
					requireApproval.push(field);
				}
			}
		}

		let mergedMetadata: Record<string, unknown> | null = null;
		let mergedControls: Record<string, unknown> | null = null;
		if (hasMetadataUpdates || hasAffirm) {
			const merge = computeFieldMerge({
				metadata: existing,
				controls: existingControls,
				fields: metadataUpdates,
				source: isHumanEdit ? "human" : "automation",
				actorId: isHumanEdit
					? ctx.userId
					: (ctx.agentId ?? ctx.clientId ?? null),
				note: isHumanEdit ? (data.field_note ?? null) : null,
				nowIso: new Date().toISOString(),
				affirm: isHumanEdit ? affirmFields : undefined,
				assertedByClient,
				requireApproval,
			});
			mergedMetadata = merge.nextMetadata;
			// A human edit claims ownership of the fields it sets; an automation-source
			// merge never claims ownership, so leave field_controls untouched.
			mergedControls = isHumanEdit && merge.changed ? merge.nextControls : null;
			fieldMerge = {
				applied: Object.keys(merge.applied),
				blocked: Object.fromEntries(
					Object.entries(merge.blocked).map(([p, v]) => [
						p,
						{ current: v.current, proposed: v.proposed },
					]),
				),
			};
		}
		if (derivedName && mergedMetadata) {
			// A held metadata value must never leak into the visible title. The
			// full proposal still retains its corresponding name for approval.
			effectiveName = derivedName.compute(mergedMetadata);
			if (effectiveName !== proposedName) {
				blockedAttributes.$name = {
					current: applyName ? effectiveName : current[0].name ?? null,
					proposed: proposedName ?? null,
				};
			}
		}
		if (Object.keys(blockedAttributes).length > 0) {
			fieldMerge = {
				applied: fieldMerge?.applied ?? [],
				blocked: { ...(fieldMerge?.blocked ?? {}), ...blockedAttributes },
			};
		}

		const rowPatch: EntityRowPatch = {};
		if (applyName && effectiveName !== undefined && effectiveName !== current[0].name) {
			rowPatch.name = effectiveName;
		}
		if (!opts?.preserveSlug && data.slug != null) {
			rowPatch.slug = data.slug;
		} else if (!opts?.preserveSlug && applyName && data.name) {
			// A name-derived slug steps past tombstones, exactly as on create.
			const parentId = applyParent ? data.parent_id ?? null : current[0].parent_id;
			const picked = await pickDerivedSlug(
				tx,
				{
					organizationId: current[0].organization_id as string,
					parentId: parentId === null ? null : Number(parentId),
					name: data.name,
					liveCollision: "reject",
				},
				1,
				entityId,
			);
			if (!picked) throw new ToolUserError("Entity already exists with this name or unique field", 400, "VALIDATION");
			rowPatch.slug = picked.slug;
		}
		if (applyParent) rowPatch.parentId = data.parent_id ?? null;
		if (hasMetadataUpdates && fieldMerge?.applied.length) rowPatch.metadata = mergedMetadata;
		if (mergedControls !== null) rowPatch.fieldControls = mergedControls;
		if (applyContent) rowPatch.content = contentValue;
		if (hasEmbedding && (applyContent || !hasContent)) {
			rowPatch.embedding = data.embedding ?? null;
		}
		// Validate both the full proposal and the effective patch when fields are
		// held. A full denial must not become an unanswerable card; a full
		// escalation must defer everything and record its approved fields, even
		// when the residual is valid or empty. If the proposal is legal but its
		// stripped remainder is not, defer it as one unit rather than rejecting
		// a fragment the caller never proposed.
		let deferWholeWrite: string | null = null;
		// What the rule named when it escalated — carried onto the card so applying
		// it waives exactly these and nothing else.
		let deferEscalatedFields: string[] = [];
		let validated: ValidatedEntityRowPatch | null = null;
		const heldFields = Object.keys(fieldMerge?.blocked ?? {});
		// A held field can hide an escalation even when the residual is valid
		// (or empty). Evaluate the full proposal before splitting it so the card
		// records every required approval and can be applied once.
		const fullVerdict =
			heldFields.length > 0
				? await fullProposalVerdict({
						tx,
						entityId,
						patch: {
							...rowPatch,
							metadata: {
								...(mergedMetadata ?? existing),
								...metadataUpdates,
							},
							...(attributeProposals.$name
								? { name: attributeProposals.$name.proposed as string }
								: {}),
							...(attributeProposals.$parent_id
								? {
										parentId: attributeProposals.$parent_id.proposed as
											| number
											| null,
									}
								: {}),
							...(attributeProposals.$content
								? {
										content: attributeProposals.$content.proposed as
											| string
											| null,
									}
								: {}),
						},
					})
				: null;
		if (fullVerdict?.verdict.outcome === "deny") throw fullVerdict;
		try {
			if (fullVerdict?.verdict.outcome === "escalate") throw fullVerdict;
			// A replay with no inline changes must not refresh updated_at.
			if (Object.keys(rowPatch).length > 0) {
				validated = await validateEntityRowPatch({
					tx,
					ids: [entityId],
					patch: rowPatch,
				});
			}
		} catch (err) {
			if (!(err instanceof EntityRowValidationError)) throw err;

			// Prefer the FULL proposal's escalation: that is the write the card
			// replays, so its fields are what the approver is consenting to. The
			// residual's verdict only stands in when nothing was held.
			const escalation =
				fullVerdict?.verdict.outcome === "escalate"
					? fullVerdict.verdict
					: heldFields.length === 0 && err.verdict.outcome === "escalate"
						? err.verdict
						: null;

			if (escalation) {
				// `escalate(fields, reason)` documents those fields as what the
				// approver reads; the card itself carries the whole proposal.
				deferEscalatedFields = escalation.fields;
				deferWholeWrite =
					escalation.fields.length > 0
						? `${escalation.reason} (${escalation.fields.join(", ")})`
						: escalation.reason;
			} else if (heldFields.length > 0) {
				deferWholeWrite =
					`${err.verdict.reason} — the write is legal as proposed but ` +
					`${heldFields.join(", ")} awaits approval, so it applies as one unit`;
			} else {
				throw err;
			}
		}

		// The full proposal, for a deferral that must carry what the caller asked
		// for rather than the mutilated remainder.
		const proposedFields: Record<string, unknown> = {
			...metadataUpdates,
			...Object.fromEntries(
				Object.entries(attributeProposals).map(([k, v]) => [k, v.proposed]),
			),
		};
		const proposedCurrent: Record<string, unknown> = {
			...Object.fromEntries(
				Object.keys(metadataUpdates).map((k) => [k, existing[k] ?? null]),
			),
			...Object.fromEntries(
				Object.entries(attributeProposals).map(([k, v]) => [k, v.current]),
			),
		};

		if (validated) {
			await patchEntityRows({ tx, ids: [entityId], patch: validated });
			if (rowPatch.name !== undefined && rowPatch.name !== current[0].name) {
				fieldMerge = {
					applied: [...(fieldMerge?.applied ?? []), "$name"],
					blocked: fieldMerge?.blocked ?? {},
				};
			}
		} else if (deferWholeWrite) {
			// Nothing applied, so report every proposed field as blocked rather than
			// letting `fieldMerge.applied` claim a write that did not happen.
			fieldMerge = {
				applied: [],
				blocked: Object.fromEntries(
					Object.keys(proposedFields).map((k) => [
						k,
						{ current: proposedCurrent[k] ?? null, proposed: proposedFields[k] },
					]),
				),
			};
		}

    const sel = await tx<CreatedEntity>`
      SELECT e.id, et.slug AS entity_type, e.name, e.slug, e.parent_id, e.metadata, e.created_at
      FROM entities e
      JOIN entity_types et ON et.id = e.entity_type_id
      WHERE e.id = ${entityId}
      LIMIT 1
    `;
		if (sel.length === 0) {
			throw new ToolUserError(`Entity ${entityId} not found`, 404, "NOT_FOUND");
		}
		const updated = {
			...sel[0],
			fieldMerge,
			deferWholeWrite,
			deferEscalatedFields,
			proposedFields,
			proposedCurrent,
		} as CreatedEntity & {
			fieldMerge?: FieldMergeInfo;
			deferWholeWrite: string | null;
			deferEscalatedFields: string[];
			proposedFields: Record<string, unknown>;
			proposedCurrent: Record<string, unknown>;
		};
		if (validated) {
			await hooks?.afterUpdate?.(
				{ id: entityId, metadata: existing },
				updated,
				hookContext,
			);
		}
		await opts?.afterPersist?.(
			{
				name: (current[0].name as string | null) ?? null,
				slug: (current[0].slug as string | null) ?? null,
				parent_id:
					current[0].parent_id == null ? null : Number(current[0].parent_id),
				metadata:
					(current[0].metadata as Record<string, unknown> | null) ?? null,
				content: (current[0].content as string | null) ?? null,
			},
			updated,
			tx,
		);
		return updated;
	});
	for (const effect of postCommitEffects) {
		try {
			await effect();
		} catch (err) {
			logger.error({ err }, 'Post-commit entity update effect failed');
		}
	}

	// Split the deferral inputs off the returned row: they are this function's
	// own bookkeeping, and every caller downstream reads `entity` as an entity.
	const {
		deferWholeWrite,
		deferEscalatedFields,
		proposedFields,
		proposedCurrent,
		...persisted
	} = result;
	// A whole-write deferral committed no marker, so the assertion was not applied.
	const entity = {
		...persisted,
		manualEditApplied: manualEditHonoured && !deferWholeWrite,
	};

	// Post-commit: package any blocked (human-owned or policy-gated) fields as a
	// single deferred approval. The caller queues it AFTER its own tx + change
	// event so the approval never rides — nor rolls back with — the edit.
	// A write held back in full: the card carries the entire proposal, so approving
	// it re-runs the whole thing as one legal transition instead of the fragment
	// that could not stand on its own.
	if (deferWholeWrite) {
		return {
			...entity,
			deferred: deferEntityFieldChange({
				entityId,
				fields: proposedFields,
				current: proposedCurrent,
				reason: deferWholeWrite,
				escalatedFields: deferEscalatedFields,
				attribution: opts?.attribution ?? "agent",
				automationId: automationIdFromPrincipalId(opts?.principalId ?? null),
				parentRunId: opts?.parentRunId ?? null,
			}),
		};
	}

	const blockedPaths = Object.keys(entity.fieldMerge?.blocked ?? {});
	if (blockedPaths.length > 0) {
		const blocked = entity.fieldMerge?.blocked ?? {};
		return {
			...entity,
			deferred: deferEntityFieldChange({
				entityId,
				fields: Object.fromEntries(
					blockedPaths.map((p) => [p, blocked[p].proposed]),
				),
				current: Object.fromEntries(
					blockedPaths.map((p) => [p, blocked[p].current]),
				),
				attribution: opts?.attribution ?? "agent",
				...(opts?.viewAction
					? { reason: `View "${opts.viewAction.key}" proposes updating ${blockedPaths.join(", ")} on this entity.` }
					: {}),
				// The approval card groups by the acting automation; recover its numeric
				// id from the resolved principalId (`automation:<id>`), null otherwise.
				automationId: automationIdFromPrincipalId(opts?.principalId ?? null),
				parentRunId: opts?.parentRunId ?? null,
			}),
		};
	}

	return entity;
}

/**
 * Get entity by ID
 * Only returns entity if user has read access (own org or public)
 */
export async function getEntity(
	entityId: number,
	_env: Env,
	ctx: ToolContext,
	opts?: { includeDeleted?: boolean; readRestrictions?: EntityReadRestrictions },
): Promise<CreatedEntity | null> {
  const sql = getDb();
  if (!ctx.organizationId) return null;
  const includeDeleted = opts?.includeDeleted ?? false;

  // Readable: the caller's own org, or a public-catalog entity (except `$member`).
  const params: unknown[] = [ctx.organizationId, entityId];
  const restrictions = opts?.readRestrictions ?? [];
  const readPredicate = entityReadPolicySql(restrictions, 'e', params);
  const parentReadPredicate = entityReadPolicySql(restrictions, 'pe', params);
  const result = await sql.unsafe<CreatedEntity>(`
    SELECT
      e.id, e.organization_id, e.entity_type_id::int AS entity_type_id, et.slug AS entity_type, e.name, e.slug, pe.id AS parent_id, e.metadata, e.created_at,
      pe.name as parent_name, pe.slug as parent_slug, pet.slug as parent_entity_type
    FROM entities e
    JOIN entity_types et ON et.id = e.entity_type_id
    LEFT JOIN entities pe ON e.parent_id = pe.id AND ${parentReadPredicate}
    LEFT JOIN entity_types pet ON pet.id = pe.entity_type_id
    LEFT JOIN organization eo ON eo.id = e.organization_id
    WHERE e.id = $2
      AND (
        e.organization_id = $1
        OR (eo.visibility = 'public' AND et.slug <> '$member')
      )
      ${includeDeleted ? '' : 'AND e.deleted_at IS NULL'}
      AND ${readPredicate}
  `, params);

  return (await filterEntityReadRows(sql, await attachEntityIdentities(sql, result), restrictions))[0] ?? null;
}

/**
 * Force-delete dependency report: what a hard delete of the tree removes or
 * detaches. Computed up front so `dry_run` can return it without mutating; a
 * real delete refreshes `events_detached` from the rows its transaction
 * actually changed. Event rows are append-only and are only ever detached,
 * never deleted.
 */
export interface ForceDeleteTreeReport {
  entities: number;
  relationships: number;
  automations_deleted: number;
  automations_detached: number;
  feeds_deleted: number;
  feeds_detached: number;
  events_detached: number;
}

async function requireForceDeletableTree(sql: DbClient, entityIds: number[]): Promise<void> {
  const resources = await sql`
    SELECT e.id FROM entities e
    JOIN entity_types et ON et.id = e.entity_type_id AND et.organization_id = e.organization_id
    WHERE e.id = ANY(${pgBigintArray(entityIds)}::bigint[])
      AND et.slug = ${ACL_RESOURCE_TYPE_SLUG}
    LIMIT 1
  `;
  if (resources.length > 0) {
    throw new ToolUserError(
      'Cannot force-delete access resources or a tree containing them: removing their event links would remove visibility restrictions. Retire access resources without force instead.',
      400,
      'VALIDATION',
    );
  }
}

/**
 * Delete entity
 * Soft delete by default (sets deleted_at), hard delete with force=true.
 * A hard delete removes the tree + its relationships, deletes/detaches
 * dependent automations and feeds, and detaches (never deletes) event rows that
 * reference the tree. `dryRun` returns the dependency report without mutating.
 * Trees containing access resources must be retired without force so their
 * historical event restrictions survive.
 * Requires write access (entity must belong to user's organization)
 */
export async function deleteEntity(
	entityId: number,
	force: boolean = false,
	_env: Env,
	ctx: ToolContext,
	opts?: {
		skipHooks?: boolean;
		dryRun?: boolean;
		/** Join an existing semantic mutation transaction when supplied. */
		sql?: DbClient;
		/**
		 * Set only when this call IS the application of a delete a human already
		 * approved, so a rule that escalates on the delete does not escalate the
		 * very delete its escalation asked for — the dead end
		 * `validateEntityRowPatchGrantingApprovedFields` exists to prevent for
		 * field edits. An ordinary caller passes nothing and an escalate stops it.
		 */
		approvedFields?: readonly string[];
	},
): Promise<{
  message: string;
  deleted: number;
  dry_run?: boolean;
  tree?: ForceDeleteTreeReport;
  /**
   * Dry run only: a write rule refuses this delete. Structured rather than left
   * for the caller to sniff out of `message`, because a caller that pattern-
   * matched the prose would silently start lying the day the wording changed.
   */
  refused?: true;
}> {
	const sql = opts?.sql ?? getDb();

  // Validate write access (uses PG for auth tables)
	await requireWriteAccess(sql, entityId, ctx);

  // Every live entity the delete removes runs its type's hooks, not only the
  // root: a tree delete must not be a way around a descendant's cleanup (a
  // `$member` removal revokes access). `lockBeforeDelete` runs before any row
  // lock; `beforeDelete` runs only after the row rule has accepted the delete,
  // reloading each row in the write transaction so cleanup matches the
  // metadata version that is actually deleted.
  const deleteHooks =
    !opts?.skipHooks
      ? (() => {
          const hookContext = (tx: DbClient): EntityTransactionHookContext => ({
            organizationId: ctx.organizationId,
            userId: ctx.userId,
            sql: tx,
            principal: ctx,
            actorSource: deriveToolActorSource(ctx),
          });
          const liveRows = (tx: DbClient, ids: readonly number[]) =>
            tx<{ id: number; entity_type: string; metadata: Record<string, unknown> | null }>`
              SELECT e.id, et.slug AS entity_type, e.metadata
              FROM entities e
              JOIN entity_types et ON et.id = e.entity_type_id
              WHERE e.id = ANY(${pgBigintArray([...ids])}::bigint[]) AND e.deleted_at IS NULL
              ORDER BY e.id
            `;
          return {
            async lock(tx: DbClient, ids: readonly number[]): Promise<void> {
              const types = new Set((await liveRows(tx, ids)).map((row) => row.entity_type));
              for (const type of types) {
                await getEntityHooks(type)?.lockBeforeDelete?.(hookContext(tx));
              }
            },
            async check(ids: readonly number[]): Promise<void> {
              for (const row of await liveRows(sql, ids)) {
                await getEntityHooks(row.entity_type)?.checkDelete?.(
                  { id: Number(row.id), entity_type: row.entity_type, metadata: row.metadata },
                  hookContext(sql)
                );
              }
            },
            async run(tx: DbClient, ids: readonly number[]): Promise<void> {
              for (const row of await liveRows(tx, ids)) {
                const beforeDelete = getEntityHooks(row.entity_type)?.beforeDelete;
                if (!beforeDelete) continue;
                await beforeDelete(
                  { id: Number(row.id), entity_type: row.entity_type, metadata: row.metadata },
                  hookContext(tx)
                );
              }
            },
          };
        })()
      : null;

  // What the type's hooks would refuse, for the dry run. A preview of an
  // approval replay (`approvedFields`) skips this: the person who approves is
  // the principal those checks judge, not the agent asking now.
  const previewHookRefusal = async (ids: readonly number[]): Promise<string | null> => {
    if (!deleteHooks || opts?.approvedFields?.length) return null;
    try {
      await deleteHooks.check(ids);
      return null;
    } catch (error) {
      if (!(error instanceof ToolUserError)) throw error;
      return error.message;
    }
  };

  // Check if entity has children
  if (!force) {
    const children = await sql`
      SELECT COUNT(*) as count
      FROM entities
      WHERE parent_id = ${entityId}
        AND deleted_at IS NULL
    `;

    const childCount = Number(children[0]?.count || 0);
    if (childCount > 0) {
      throw new ToolUserError(
        `Cannot delete entity: it has ${childCount} child entities. Use force_delete_tree=true to delete the entire hierarchy.`,
        400,
        "VALIDATION"
      );
    }
  }

  if (force) {
    const entityTreeIds = await loadEntityTreeIds(sql, entityId);
    const entityTreeIdsLiteral = pgBigintArray(entityTreeIds);

    // Preflight dependency report: what this delete removes vs. detaches.
    // An automation/feed whose entities all live inside the tree is deleted with
    // it; one that also spans outside entities is detached (tree ids pruned
    // from its entity_ids). Event rows are append-only history — they are
    // counted here and DETACHED below, never deleted.
    const preflight = await sql<Record<string, number>>`
      SELECT
        (SELECT COUNT(*) FROM entity_relationships r
          WHERE (r.from_entity_id = ANY(${entityTreeIdsLiteral}::bigint[])
             OR r.to_entity_id = ANY(${entityTreeIdsLiteral}::bigint[]))
            AND ${sql.unsafe(PRIVATE_TARGET_SQL)} IS NULL)::int AS relationships,
        (SELECT COUNT(*) FROM automations w
          WHERE w.entity_ids && ${entityTreeIdsLiteral}::bigint[]
            AND w.entity_ids <@ ${entityTreeIdsLiteral}::bigint[])::int AS automations_deleted,
        (SELECT COUNT(*) FROM automations w
          WHERE w.entity_ids && ${entityTreeIdsLiteral}::bigint[]
            AND NOT (w.entity_ids <@ ${entityTreeIdsLiteral}::bigint[]))::int AS automations_detached,
        (SELECT COUNT(*) FROM feeds f
          WHERE f.entity_ids && ${entityTreeIdsLiteral}::bigint[]
            AND f.entity_ids <@ ${entityTreeIdsLiteral}::bigint[])::int AS feeds_deleted,
        (SELECT COUNT(*) FROM feeds f
          WHERE f.entity_ids && ${entityTreeIdsLiteral}::bigint[]
            AND NOT (f.entity_ids <@ ${entityTreeIdsLiteral}::bigint[]))::int AS feeds_detached,
        (SELECT COUNT(*) FROM events e
          WHERE e.entity_ids && ${entityTreeIdsLiteral}::bigint[])::int AS events_detached
    `;
    const report: ForceDeleteTreeReport = {
      entities: entityTreeIds.length,
      relationships: Number(preflight[0]?.relationships || 0),
      automations_deleted: Number(preflight[0]?.automations_deleted || 0),
      automations_detached: Number(preflight[0]?.automations_detached || 0),
      feeds_deleted: Number(preflight[0]?.feeds_deleted || 0),
      feeds_detached: Number(preflight[0]?.feeds_detached || 0),
      events_detached: Number(preflight[0]?.events_detached || 0),
    };

    try {
      await requireForceDeletableTree(sql, entityTreeIds);
    } catch (error) {
      if (!opts?.dryRun || !(error instanceof ToolUserError)) throw error;
      return { message: `Dry run: force delete would NOT run — ${error.message}`,
        deleted: 0, dry_run: true, refused: true, tree: report };
    }

    if (opts?.dryRun) {
      // Preview the RULE too, or the preview lies — the same reasoning the soft
      // path below spells out. A pool read is right here because a dry run
      // enforces nothing: the verdict is advisory by construction, and the real
      // delete re-asks it under lock.
      try {
        await validateEntityRowPatchGrantingApprovedFields({
          tx: sql,
          ids: entityTreeIds,
          patch: { softDelete: true },
          operation: "delete",
          approvedFields: opts?.approvedFields ?? [],
        });
      } catch (err) {
        if (!(err instanceof EntityRowValidationError)) throw err;
        return {
          message: `Dry run: force delete would NOT run — ${err.verdict.reason}`,
          deleted: 0,
          dry_run: true,
          refused: true,
          tree: report,
        };
      }
      const hookRefusal = await previewHookRefusal(entityTreeIds);
      if (hookRefusal) {
        return {
          message: `Dry run: force delete would NOT run — ${hookRefusal}`,
          deleted: 0,
          dry_run: true,
          refused: true,
          tree: report,
        };
      }
      return {
        message: `Dry run: force delete would remove ${report.entities} entities and detach ${report.events_detached} event rows`,
        deleted: 0,
        dry_run: true,
        tree: report,
      };
    }

    // Deletion predicate for automations/feeds: only rows whose entity set is
    // non-empty AND fully inside the tree. Requiring the overlap (&&) first is
    // load-bearing — a bare `entity_ids <@ tree` (or a COALESCE to '{}') also
    // matches every empty/NULL-linked row IN EVERY ORG (empty set ⊂ anything),
    // and lets the GIN index on entity_ids drive the scan instead of a
    // full-table pass.
		await withEntityWriteTransaction(sql, async (tx) => {
      // Parent row first: this locks the entity tree below and then bumps the
      // org generation, the reverse of organization deletion's parent-then-
      // cascade order unless the org is claimed up front.
      await lockOrgForAclInvalidation(tx, ctx.organizationId);
      if (deleteHooks) await deleteHooks.lock(tx, entityTreeIds);
      // A force delete answers to the same `$deleted` name a soft delete does.
      // Hard deletion is not a lesser destruction than a tombstone, so giving
      // `force` its own reserved name would turn every "this row cannot be
      // deleted" rule into "cannot be deleted without passing
      // force_delete_tree=true" — a control with a documented bypass.
      //
      // Every id in the tree is judged, not just the root: a descendant carries
      // its own type's rules, and deleting a parent must not be a way to destroy
      // a frozen child.
      //
      // Locked first for the reason the soft path locks — the verdict has to
      // describe the rows this transaction actually removes.
      await tx`
        SELECT id FROM entities
        WHERE id = ANY(${entityTreeIdsLiteral}::bigint[])
        ORDER BY id
        FOR UPDATE
      `;
      // Recheck under the same locks as deletion; the preflight is advisory.
      await requireForceDeletableTree(tx, entityTreeIds);
      await validateEntityRowPatchGrantingApprovedFields({
        tx,
        ids: entityTreeIds,
        patch: { softDelete: true },
        operation: "delete",
        approvedFields: opts?.approvedFields ?? [],
      });
      if (deleteHooks) await deleteHooks.run(tx, entityTreeIds);
      // Force-delete removes ACL edges along with everything else. That is
      // correct — the entity is gone, so its membership projection must go too —
      // but the `entity_relationships` trigger refuses authorization-bearing
      // writes from outside a sync, so the intent is declared explicitly here
      // rather than the delete failing. The next sync re-derives membership for
      // whatever entities remain.
      // Scoped to this statement: the rest of the delete cascade must not run
      // with the ACL-write privilege still granted.
      await withAclPrivilege(tx, async () => {
        await tx`
          DELETE FROM entity_relationships r
          WHERE (from_entity_id = ANY(${entityTreeIdsLiteral}::bigint[])
             OR to_entity_id = ANY(${entityTreeIdsLiteral}::bigint[]))
            -- Retired identity decisions survive until their endpoint is
            -- actually deleted; the existing FK cascade then removes them.
            AND NOT (r.deleted_at IS NOT NULL AND EXISTS (
              SELECT 1 FROM entity_relationship_types rt
              WHERE rt.id = r.relationship_type_id AND rt.purpose = 'identity'
            ))
        `;
      });
      // Fail closed until a sync based on the post-delete graph completes. The
      // generation also fences an older sync that has resolved, but not yet
      // written, a grant involving one of the deleted entities.
      await invalidateOrgAcl(tx, ctx.organizationId);

      // Key cleanup on the denormalized automation_id so all result links for
      // the deleted Automation are removed together.
      await tx`
        DELETE FROM automation_run_events
        WHERE automation_id IN (
          SELECT id
          FROM automations
          WHERE entity_ids && ${entityTreeIdsLiteral}::bigint[]
            AND entity_ids <@ ${entityTreeIdsLiteral}::bigint[]
        )
      `;
      // Before hard-deleting automations: if any of those rows are group roots
      // (id = automation_group_id) with surviving siblings, transfer ownership
      // of the shared automation_versions chain to a sibling so the upcoming
      // ON DELETE CASCADE doesn't wipe out the version row that the rest
      // of the group still depends on.
      await tx`
        UPDATE automation_versions wv
        SET automation_id = s.new_root
        FROM (
          SELECT r.old_root, MIN(s.id) AS new_root
          FROM (
            SELECT w.id AS old_root
            FROM automations w
            WHERE w.id = w.automation_group_id
              AND w.entity_ids && ${entityTreeIdsLiteral}::bigint[]
              AND w.entity_ids <@ ${entityTreeIdsLiteral}::bigint[]
          ) r
          JOIN automations s
            ON s.automation_group_id = r.old_root
           AND s.id <> r.old_root
           AND NOT (
             COALESCE(s.entity_ids, '{}'::bigint[]) && ${entityTreeIdsLiteral}::bigint[]
             AND COALESCE(s.entity_ids, '{}'::bigint[]) <@ ${entityTreeIdsLiteral}::bigint[]
           )
           AND NOT EXISTS (
             SELECT 1 FROM automation_versions vv WHERE vv.automation_id = s.id
           )
          GROUP BY r.old_root
        ) s
        WHERE wv.automation_id = s.old_root
      `;
      await tx`
        UPDATE automations w
        SET automation_group_id = s.new_root,
            source_automation_id = CASE WHEN w.source_automation_id = s.old_root THEN s.new_root ELSE w.source_automation_id END
        FROM (
          SELECT r.old_root, MIN(s.id) AS new_root
          FROM (
            SELECT w.id AS old_root
            FROM automations w
            WHERE w.id = w.automation_group_id
              AND w.entity_ids && ${entityTreeIdsLiteral}::bigint[]
              AND w.entity_ids <@ ${entityTreeIdsLiteral}::bigint[]
          ) r
          JOIN automations s
            ON s.automation_group_id = r.old_root
           AND s.id <> r.old_root
           AND NOT (
             COALESCE(s.entity_ids, '{}'::bigint[]) && ${entityTreeIdsLiteral}::bigint[]
             AND COALESCE(s.entity_ids, '{}'::bigint[]) <@ ${entityTreeIdsLiteral}::bigint[]
           )
           AND NOT EXISTS (
             SELECT 1 FROM automation_versions vv WHERE vv.automation_id = s.id
           )
          GROUP BY r.old_root
        ) s
        WHERE w.automation_group_id = s.old_root
      `;
      await tx`
        DELETE FROM automations
        WHERE entity_ids && ${entityTreeIdsLiteral}::bigint[]
          AND entity_ids <@ ${entityTreeIdsLiteral}::bigint[]
      `;
      // Detach survivors: prune tree ids from automations that also span entities
      // outside the tree. Fully-contained rows were deleted above, so pruning
      // can never leave an empty entity set behind — no orphan sweep needed.
      await tx`
        UPDATE automations
        SET entity_ids = ARRAY(
          SELECT linked_id
          FROM unnest(entity_ids) AS linked_id
          WHERE NOT (linked_id = ANY(${entityTreeIdsLiteral}::bigint[]))
        )
        WHERE entity_ids && ${entityTreeIdsLiteral}::bigint[]
      `;

      await tx`
        DELETE FROM feeds
        WHERE entity_ids && ${entityTreeIdsLiteral}::bigint[]
          AND entity_ids <@ ${entityTreeIdsLiteral}::bigint[]
      `;

      await tx`
        UPDATE feeds
        SET entity_ids = ARRAY(
          SELECT linked_id
          FROM unnest(entity_ids) AS linked_id
          WHERE NOT (linked_id = ANY(${entityTreeIdsLiteral}::bigint[]))
        )
        WHERE entity_ids && ${entityTreeIdsLiteral}::bigint[]
      `;

      // Detach event references instead of blocking on them: `events` is
      // append-only (never DELETE), but the platform's own lifecycle events
      // (change audits etc.) reference fresh entities immediately, so a hard
      // delete must prune the tree ids out of events.entity_ids — the rows
      // survive as history, they just stop pointing at deleted entities.
      // Batched so a large history can't push one UPDATE past
      // statement_timeout; still atomic (all batches share this transaction).
      const EVENT_DETACH_BATCH = 5000;
      let eventsDetached = 0;
      for (;;) {
        const detached = await tx<{ id: number }>`
          UPDATE events e
          SET entity_ids = ARRAY(
            SELECT linked_id
            FROM unnest(e.entity_ids) AS linked_id
            WHERE NOT (linked_id = ANY(${entityTreeIdsLiteral}::bigint[]))
          )
          WHERE e.id IN (
            SELECT id FROM events
            WHERE entity_ids && ${entityTreeIdsLiteral}::bigint[]
            LIMIT ${EVENT_DETACH_BATCH}
          )
          RETURNING e.id
        `;
        eventsDetached += detached.length;
        if (detached.length < EVENT_DETACH_BATCH) break;
      }
      // The preflight count is a useful preview, but an edge audit holding the
      // org/entity locks this transaction waited on can commit in between.
      // Report what this transaction actually detached, not the earlier snapshot.
      report.events_detached = eventsDetached;

      await hardDeleteEntityRows({ tx, ids: entityTreeIds });
    });

    return {
      message:
        report.events_detached > 0
          ? `Entity and all descendants deleted; ${report.events_detached} event rows kept as history and detached`
          : 'Entity and all descendants deleted successfully',
      deleted: entityTreeIds.length,
      tree: report,
    };
  }

  if (opts?.dryRun) {
    // Preview the RULE too, or the preview lies. Soft delete is rule-governed
    // now, so reporting "would be soft-deleted" for a row a rule refuses is
    // exactly backwards for the one caller who asked before committing.
    //
    // A pool read is right HERE, and only here: a dry run enforces nothing, so
    // there is no check for a concurrent write to overtake. The verdict is
    // advisory by construction — the real delete below re-asks it under lock.
    try {
      await validateEntityRowPatchGrantingApprovedFields({
        tx: sql,
        ids: [entityId],
        patch: { softDelete: true },
        operation: "delete",
        approvedFields: opts?.approvedFields ?? [],
      });
    } catch (err) {
      if (!(err instanceof EntityRowValidationError)) throw err;
      return {
        message: `Dry run: entity would NOT be deleted — ${err.verdict.reason}`,
        deleted: 0,
        dry_run: true,
        refused: true,
      };
    }
    const hookRefusal = await previewHookRefusal([entityId]);
    if (hookRefusal) {
      return {
        message: `Dry run: entity would NOT be deleted — ${hookRefusal}`,
        deleted: 0,
        dry_run: true,
        refused: true,
      };
    }
    return {
      message: 'Dry run: entity would be soft-deleted',
      deleted: 0,
      dry_run: true,
    };
  }
  // Soft delete: stamp deleted_at, governed by the type's write rules.
  //
  // The rule sees `$deleted` flip to true, so freezing a row stops it being
  // tombstoned and not merely edited. This closes the KNOWN GAP that used to sit
  // here: the check was skipped because a pool-level read-then-write could be
  // overtaken between the two, and a racy check that looks like enforcement is
  // worse than an honest exemption. The transaction boundary is what makes it
  // honest — the `FOR UPDATE` below holds the row from the moment the rule judges
  // it until the tombstone commits, so no concurrent write can change the state
  // the verdict was based on.
  //
  // `force` above asks the same question of every row in the tree before it
  // hard-deletes any of them, so freezing a row survives both delete paths. The
  // physical helper `hardDeleteEntityRows` itself stays unguarded and is
  // deliberately exempt: its other callers are rollback paths that destroy a row
  // the platform created moments earlier in the same request
  // (`entity-link-upsert`, `promote-keyed-entities`). Judging
  // those would let a tenant rule wedge a half-built
  // record in place, which is the failure the rollback exists to prevent.
  //
  // A deny throws rather than returning: approval cannot launder an illegal
  // state into a legal one. An escalate throws too UNLESS this call is the
  // application of a delete a human already approved — see `approvedFields`.
  await withEntityWriteTransaction(sql, async (tx) => {
    if (deleteHooks) await deleteHooks.lock(tx, [entityId]);
    // Lock first: the rule must judge the state that will actually be deleted.
    const locked = await tx<{ id: number }>`
      SELECT id FROM entities
      WHERE id = ${entityId} AND deleted_at IS NULL
      FOR UPDATE
    `;
    // Already tombstoned. `patchEntityRows` would no-op on its own
    // `deleted_at IS NULL` guard, exactly as the unlocked statement did; stopping
    // here also keeps a tenant rule from judging a row this call cannot write.
    if (locked.length === 0) return;
    const patch = await validateEntityRowPatchGrantingApprovedFields({
      tx,
      ids: [entityId],
      patch: { softDelete: true },
      operation: "delete",
      approvedFields: opts?.approvedFields ?? [],
    });
    if (deleteHooks) await deleteHooks.run(tx, [entityId]);
    await patchEntityRows({
      tx,
      ids: [entityId],
      patch,
    });
  });

  return {
    message: 'Entity soft-deleted successfully',
    deleted: 1,
  };
}

/**
 * Count a page's linked content. Org and liveness filters ride on each indexed
 * event probe, UNION deduplicates direct and identity attribution, and only
 * the surviving candidates are checked for visibility, without an outer
 * event-table scan for every listed entity.
 *
 * Every statement here has one fixed shape whatever the page size: the page's
 * ids, identity groups and claims travel as bound array/jsonb params, and each
 * listed entity runs the same correlated index probes. Inlining a branch per
 * entity made the SQL text, parse tree and plan grow with the page: a
 * 155-entity page was ~1MB of SQL that took ~290MB of planner memory before
 * executing, and that peak stays in each pooled backend's heap.
 */
async function batchTotalContentCounts(
	db: DbClient,
	opts: {
		organizationId: string;
		eventRead: EventReadScope;
		entityIds: number[];
		/** Cancels the running statement and skips the rest. */
		signal?: AbortSignal;
	},
): Promise<Map<number, number>> {
	const counts = new Map<number, number>();
	const entityIds = opts.entityIds;
	if (entityIds.length === 0) return counts;
	const pageIds = pgBigintArray(entityIds);

	// Conservative edge check: an entity with no live relationship at all is
	// its own whole identity group. Anything with an edge walks the identity
	// graph so ordinary relationships cannot group unrelated records.
	const edgedRows = await cancellable(db.unsafe<{ id: number | string }>(
		`SELECT v.id FROM unnest($1::bigint[]) v(id)
     WHERE EXISTS (SELECT 1 FROM entity_relationships ir WHERE ir.from_entity_id = v.id AND ir.deleted_at IS NULL)
        OR EXISTS (SELECT 1 FROM entity_relationships ir WHERE ir.to_entity_id = v.id AND ir.deleted_at IS NULL)`,
		[pageIds],
	), opts.signal);
	// Resolve each edged entity's group once and reuse it for claims and events.
	const edgedIds = edgedRows.map((row) => Number(row.id));
	const membersByEntity = new Map<number, number[]>(entityIds.map((eid) => [eid, [eid]]));
	for (const eid of edgedIds) membersByEntity.set(eid, []);
	if (edgedIds.length > 0) {
		const memberRows = await cancellable(db.unsafe<{ eid: number | string; member_id: number | string }>(
			`SELECT v.eid, members.id AS member_id FROM unnest($1::bigint[]) v(eid)
     CROSS JOIN LATERAL (${identityMemberIdsSql('v.eid')}) members`,
			[pgBigintArray(edgedIds)],
		), opts.signal);
		for (const row of memberRows) membersByEntity.get(Number(row.eid))?.push(Number(row.member_id));
	}
	const groupRoots: number[] = [];
	const groupMembers: number[] = [];
	for (const eid of entityIds) {
		for (const member of membersByEntity.get(eid) ?? [eid]) {
			groupRoots.push(eid);
			groupMembers.push(member);
		}
	}

	// Claims live on any group member, not just the listed root, attributed
	// to the root.
	const scopeRows = await cancellable(db.unsafe<{ eid: number | string; namespace: unknown; identifier: unknown; scope_key: unknown }>(
		`SELECT m.eid, identity.namespace, identity.identifier, identity.scope_key
     FROM unnest($1::bigint[], $2::bigint[]) m(eid, member_id)
     JOIN entity_identities identity ON identity.entity_id = m.member_id
     WHERE identity.deleted_at IS NULL
       AND identity.namespace = ANY($3::text[])`,
		[pgBigintArray(groupRoots), pgBigintArray(groupMembers), pgTextArray([...STANDARD_IDENTITY_NAMESPACES])],
	), opts.signal);
	const scopesByEntity = new Map<number, Array<{ namespace: string; identifier: string; scope_key: string | null }>>();
	for (const row of scopeRows) {
		const eid = Number(row.eid);
		const list = scopesByEntity.get(eid) ?? [];
		list.push({
			namespace: String(row.namespace),
			identifier: String(row.identifier),
			scope_key: row.scope_key == null ? null : String(row.scope_key),
		});
		scopesByEntity.set(eid, list);
	}

	const page = entityIds.map((eid) => ({
		eid,
		members: membersByEntity.get(eid) ?? [eid],
		scopes: scopesByEntity.get(eid) ?? [],
	}));
	const params: unknown[] = [opts.organizationId, JSON.stringify(page)];
	const orgParam = "$1::text";
	const readable = eventReadSql(opts.eventRead, 'e2', params);
	const probed = correlatedEntityLinkBranches('page', orgParam)
		.map((branch) => `${branch} AND e2.superseded_by IS NULL`)
		.join('\n      UNION\n      ');

	// Visibility is checked once per deduplicated candidate (a primary-key
	// probe) rather than inside every branch: its subqueries are most of the
	// statement, and copying them into each branch multiplied planning memory.
	// Identity probes stay inside the entity's organization, so a listed
	// entity owned elsewhere counts nothing (the caller defaults it to 0).
	const rows = await cancellable(db.unsafe<{ eid: number | string; cnt: number | string }>(
		`SELECT page.eid, (SELECT COUNT(*) FROM (
      ${probed}
    ) u JOIN events e2 ON e2.id = u.id WHERE true ${readable}) AS cnt
    FROM jsonb_to_recordset($2::text::jsonb) page(eid bigint, members bigint[], scopes jsonb)
    JOIN entities owner ON owner.id = page.eid AND owner.organization_id = ${orgParam}`,
		params,
	), opts.signal);
	for (const row of rows) counts.set(Number(row.eid), Number(row.cnt));
	return counts;
}

/** List readable identity roots within the caller's organization. */
export async function listEntities(
	filters: {
		entity_type?: string;
		parent_id?: number | null;
		search?: string;
		segment?: string;
		filters?: AttributeFilter[];
		limit?: number;
		offset?: number;
		sort_by?: string;
		sort_order?: "asc" | "desc";
	},
	_env: Env,
	ctx: ToolContext,
	readRestrictions: EntityReadRestrictions = [],
): Promise<{
  entities: CreatedEntity[];
  hasMore: boolean;
  /** Absent for a derived type whose backing source reports no total. */
  totalCount?: number;
  limit: number;
  offset: number;
  sortBy: string;
  sortOrder: 'asc' | 'desc';
}> {
	const sql = getDb();
	const limit = Math.min(Math.max(filters.limit || 100, 1), 500);
	const offset = Math.max(filters.offset || 0, 0);

	if (!ctx.organizationId) {
		return {
			entities: [],
			hasMore: false,
			totalCount: 0,
			limit,
			offset,
			sortBy: filters.sort_by ?? "created_at",
			sortOrder: filters.sort_order === "asc" ? "asc" : "desc",
		};
	}

	if (filters.segment && !filters.entity_type) {
		throw new ToolUserError(
			"segment requires entity_type: a segment is declared on one entity type.",
			400,
			"VALIDATION",
		);
	}
	if (filters.filters?.length && !filters.entity_type) {
		throw new ToolUserError("Attribute filters require entity_type", 400, "VALIDATION");
	}
	const metadataSortField = filters.sort_by?.startsWith(ENTITY_LIST_METADATA_SORT_PREFIX)
		? filters.sort_by.slice(ENTITY_LIST_METADATA_SORT_PREFIX.length)
		: null;
	if (metadataSortField !== null && !filters.entity_type) {
		throw new ToolUserError(
			`sort_by '${filters.sort_by}' requires entity_type: a metadata field is declared on one entity type.`,
			400,
			"VALIDATION",
		);
	}

	// Derived ("view") entity types have no rows in `entities` — their rows come
	// from `backing_sql`. Return them in the standard list shape so the frontend
	// renders them with the normal table (no derived-specific UI path).
	let segmentIds: number[] | null = null;
	let typeSchema: unknown;
	if (filters.entity_type) {
		// The type search path (the workspace's own type, then a public
		// catalog's), so a catalog type's schema drives filters and segments.
		// Only a workspace's own type can be derived: a catalog's backing SQL
		// never runs here.
		const etRows = await sql`
      SELECT et.id, et.metrics_config, et.metadata_schema,
        CASE WHEN et.organization_id = ${ctx.organizationId} THEN et.backing_sql END AS backing_sql,
        CASE WHEN et.organization_id = ${ctx.organizationId} THEN et.backing_source END AS backing_source
      FROM entity_types et
      LEFT JOIN organization o ON o.id = et.organization_id
      WHERE et.slug = ${filters.entity_type}
        AND et.deleted_at IS NULL
        AND (
          et.organization_id = ${ctx.organizationId}
          OR (o.visibility = 'public' AND et.slug <> ${MEMBER_ENTITY_TYPE_SLUG})
        )
      ORDER BY (et.organization_id = ${ctx.organizationId}) DESC, et.id ASC
      LIMIT 1
    `;
		const backingSql = etRows[0]?.backing_sql as string | null | undefined;
		typeSchema = etRows[0]?.metadata_schema;
		if (filters.filters?.length) {
			validateAttributeFilters(filters.filters, etRows[0]?.metadata_schema);
			assertMemberEmailReadable(filters.entity_type, filters.filters.map((f) => f.field), etRows[0]?.metadata_schema, ctx, "Filtering");
		}
		if (filters.segment) {
			if (backingSql) {
				throw new ToolUserError(
					`Derived entity type '${filters.entity_type}' has no stored entities to segment; filter its backing SQL instead.`,
					400,
					"VALIDATION",
				);
			}
			segmentIds = await readEntitySegmentIds(
				sql,
				compileEntitySegmentFilter(
					filters.entity_type,
					etRows[0] ? Number(etRows[0].id) : null,
					(etRows[0]?.metrics_config ?? null) as EntityMetrics | null,
					filters.segment,
					ctx,
					readRestrictions,
				),
				filters.segment,
				ctx,
			);
		}
		if (backingSql) {
			// A derived row's metadata IS its projected columns, so a metadata
			// sort names the column directly.
			const derived = await listDerivedEntities(
				filters.entity_type,
				backingSql,
				(etRows[0]?.backing_source as string | null | undefined) ?? undefined,
				{ limit, offset, search: filters.search, filters: filters.filters, sort_by: metadataSortField ?? filters.sort_by, sort_order: filters.sort_order },
				ctx,
				recordKeyColumn(etRows[0]?.metadata_schema),
			);
			return { ...derived, sortBy: filters.sort_by ?? derived.sortBy };
		}
	}

	const conditions: string[] = ["{e}.deleted_at IS NULL", identityRootSql("{e}")];
	// The segment's member ids bind first, as $1.
	const params: unknown[] = segmentIds ? [pgBigintArray(segmentIds)] : [];
	let paramIdx = params.length + 1;

	// Organization filter
	conditions.push(`{e}.organization_id = $${paramIdx++}`);
	params.push(ctx.organizationId);

	if (filters.entity_type) {
		conditions.push(`{et}.slug = $${paramIdx++}`);
		params.push(filters.entity_type);
	}

	const memberConditions: string[] = [];
	if (filters.parent_id !== undefined) {
		if (filters.parent_id === null) {
			memberConditions.push("member.parent_id IS NULL");
		} else {
			memberConditions.push(`member.parent_id = $${paramIdx++}`);
			params.push(filters.parent_id);
		}
	}

	if (filters.search) {
		memberConditions.push(`member.name ILIKE $${paramIdx} ESCAPE '!'`);
		params.push(`%${filters.search.replace(/[!%_]/g, '!$&')}%`);
		paramIdx++;
	}
	memberConditions.push(...attributeFilterSql(filters.filters ?? [], "member.metadata", params));
	conditions.push(entityReadPolicySql(readRestrictions, '{e}', params));

	// Render the shared conditions for a given pair of table aliases. The
	// enrichment uses e/et; the page-id query uses e2/et2 with the same filter
	// parameters.
	const renderWhere = (eAlias: string, etAlias: string) =>
		conditions
			.map((c) =>
				c.replace(/\{e\}\./g, `${eAlias}.`).replace(/\{et\}\./g, `${etAlias}.`),
			)
			// Every predicate must hold on one member, including the authored segment.
			// Append authored SQL after alias substitution so literal text is untouched.
			.concat(memberConditions.length || segmentIds ? [identityMemberExistsSql(`${eAlias}.id`, 'member',
				[...memberConditions, ...(segmentIds ? ['member.id = ANY($1::bigint[])'] : [])].join(' AND '))] : [])
			.join(" AND ");

	const whereClause = renderWhere("e", "et");

	const sortBy = filters.sort_by ?? "created_at";
	const sortSql = metadataSortField !== null
		? metadataSortSql(metadataSortField, typeSchema, filters.entity_type as string, ctx)
		: builtinSortSql(sortBy);
	const normalizedSortOrder = filters.sort_order === "asc" ? "asc" : "desc";
	// A metadata value can be missing or unparseable; those rows go last both ways.
	const sortOrderSql = `${normalizedSortOrder === "asc" ? "ASC" : "DESC"}${metadataSortField !== null ? " NULLS LAST" : ""}`;
	const orderBy = `${sortSql("e")} ${sortOrderSql}, e.id ASC`;

	// Each statement binds only the parameter prefix its placeholders use:
	// filters, then enrichment policies, then event visibility.
	const filterParamCount = params.length;
  const parentReadPredicate = entityReadPolicySql(readRestrictions, 'pe', params);
  const childReadPredicate = entityReadPolicySql(readRestrictions, 'c', params);
	const enrichParamCount = params.length;

  const eventRead: EventReadScope = { ...(await eventReadScopeFromToolContext(sql, ctx)), restrictions: readRestrictions };
  const readable = eventReadSql(eventRead, 'ev', params);

  const plainSort = metadataSortField !== null || sortBy === 'name' || sortBy === 'created_at' || sortBy === 'domain';
  const contentSort = sortBy === 'total_content';

	const baseQuery = `
    FROM entities e
    JOIN entity_types et ON et.id = e.entity_type_id
    LEFT JOIN entities pe ON e.parent_id = pe.id AND ${parentReadPredicate}
    LEFT JOIN entity_types pet ON pet.id = pe.entity_type_id
    ${!contentSort ? '' : `LEFT JOIN LATERAL (SELECT COUNT(*) as cnt FROM current_event_records ev WHERE ${entityLinkMatchSql('e.id::bigint', 'ev')} AND ev.organization_id = e.organization_id ${readable}) tc ON true`}
    LEFT JOIN LATERAL (
      SELECT COUNT(DISTINCT c.connector_key) as cnt
      FROM feeds f
      JOIN connections c ON c.id = f.connection_id
      WHERE f.deleted_at IS NULL
        AND c.deleted_at IS NULL
        AND ${feedLinkedToBusinessEntitySql('e.id', 'f', 'c', 'e.organization_id')}
    ) ac ON true
    LEFT JOIN LATERAL (SELECT COUNT(*) as cnt FROM automations i WHERE e.id = ANY(i.entity_ids)) ic ON true
    LEFT JOIN LATERAL (SELECT COUNT(*) as cnt FROM entities c WHERE c.parent_id = e.id AND c.deleted_at IS NULL AND ${childReadPredicate}) cc ON true
    WHERE ${whereClause}
  `;

  // Plain-column sorts select page ids before enrichment. Computed sorts need
  // their counts before selecting the page. Content counts are batched for the
  // page unless they are the sort key.
  const pageIdQuery = `SELECT e2.id FROM entities e2
          JOIN entity_types et2 ON et2.id = e2.entity_type_id
          WHERE ${renderWhere('e2', 'et2')}
          ORDER BY ${sortSql('e2')} ${sortOrderSql}, e2.id ASC
          LIMIT ${limit + 1} OFFSET ${offset}`;
  // Enrichment joins each produce at most one row per entity, so the total
  // needs only the filters.
  const countFrom = `
    FROM entities e
    JOIN entity_types et ON et.id = e.entity_type_id
    WHERE ${whereClause}
  `;
  const pageQuery = (pageIdClause = '') => `SELECT
      e.id, et.slug AS entity_type, e.name, e.slug, pe.id AS parent_id, e.metadata, e.created_at,
      ${contentSort ? 'COALESCE(tc.cnt, 0)' : '0'} as total_content,
      COALESCE(ac.cnt, 0) as active_connections,
      COALESCE(ic.cnt, 0) as automations_count,
      COALESCE(cc.cnt, 0) as children_count,
      pe.name as parent_name, pe.slug as parent_slug, pet.slug as parent_entity_type
    ${baseQuery}
    ${pageIdClause}
    ORDER BY ${orderBy}
    LIMIT ${limit + 1}
    ${plainSort ? '' : `OFFSET ${offset}`}`;
  const fetchPage = async (db: DbClient) => {
    const countTotal = () => cancellable(db.unsafe<{ total_count: number }>(
      `SELECT CAST(COUNT(*) AS INTEGER) as total_count ${countFrom}`,
      params.slice(0, filterParamCount)
    ), ctx.abortSignal);
    const countContent = (entityIds: number[]) => batchTotalContentCounts(db, {
      organizationId: ctx.organizationId,
      eventRead,
      entityIds,
      signal: ctx.abortSignal,
    });
    if (!plainSort) {
      const totalCountResult = await countTotal();
      const result = await cancellable(
        db.unsafe<CreatedEntity>(pageQuery(), contentSort ? params : params.slice(0, enrichParamCount)),
        ctx.abortSignal
      );
      if (!contentSort) {
        const contentCounts = await countContent(result.slice(0, limit).map((row) => Number(row.id)));
        for (const row of result) row.total_content = contentCounts.get(Number(row.id)) ?? 0;
      }
      return { totalCountResult, result, hasMoreIds: null as boolean | null };
    }
    const pageIds = (
      await cancellable(db.unsafe<{ id: number | string }>(pageIdQuery, params.slice(0, filterParamCount)), ctx.abortSignal)
    ).map((row) => Number(row.id));
    const hasMoreIds = pageIds.length > limit;
    const ids = hasMoreIds ? pageIds.slice(0, limit) : pageIds;
    const [totalCountResult, result, contentCounts] = await Promise.all([
      countTotal(),
      ids.length > 0
        ? cancellable(db.unsafe<CreatedEntity>(
            pageQuery(`AND e.id = ANY('${pgBigintArray(ids)}'::bigint[])`),
            params.slice(0, enrichParamCount),
          ), ctx.abortSignal)
        : Promise.resolve([] as CreatedEntity[]),
      countContent(ids),
    ]);
    for (const row of result) {
      row.total_content = contentCounts.get(Number(row.id)) ?? 0;
    }
    return { totalCountResult, result, hasMoreIds };
  };
  const { totalCountResult, result, hasMoreIds } = await fetchPage(sql);

  const hasMore = hasMoreIds ?? result.length > limit;
  const entities = hasMore
    ? (result.slice(0, limit) as unknown as CreatedEntity[])
    : (result as unknown as CreatedEntity[]);

  const totalCount = Number(totalCountResult[0]?.total_count || 0);

  const readableEntities = await filterEntityReadRows(sql, await attachEntityIdentities(sql, entities), readRestrictions);
  return { entities: readableEntities, hasMore, totalCount, limit, offset, sortBy, sortOrder: normalizedSortOrder };
}

/** The fixed sort keys of a stored list, as SQL over the entity alias. */
function builtinSortSql(sortBy: string): (alias: string) => string {
	switch (sortBy as (typeof ENTITY_LIST_SORT_KEYS)[number]) {
		case "name": return (alias) => `${alias}.name`;
		case "domain": return (alias) => `${alias}.metadata->>'domain'`;
		case "created_at": return (alias) => `${alias}.created_at`;
		// Computed per-row counts, selected under these names by the list query.
		case "total_content":
		case "active_connections":
		case "automations_count":
		case "children_count":
			return () => sortBy;
		default:
			throw new ToolUserError(
				`Unknown sort_by '${sortBy}'. Use one of ${ENTITY_LIST_SORT_KEYS.join(", ")}, or ${ENTITY_LIST_METADATA_SORT_PREFIX}<field> for a declared scalar property of entity_type.`,
				400,
				"VALIDATION",
			);
	}
}

/**
 * Ordering or filtering by a value the response redacts reveals it: equality
 * confirms a guess and a range narrows it a character at a time. Both need the
 * read that returns the value.
 */
function assertMemberEmailReadable(
	entityType: string,
	fields: string[],
	schema: unknown,
	ctx: ToolContext,
	verb: "Sorting" | "Filtering",
): void {
	if (entityType !== MEMBER_ENTITY_TYPE_SLUG || canSeeMemberEmail(memberReadRole(ctx))) return;
	const { emailField } = resolveMemberSchemaFieldsFromSchema(schema as Record<string, unknown>);
	if (fields.includes(emailField)) {
		throw new ToolUserError(`${verb} members by email requires workspace administrator access`, 403);
	}
}

/**
 * Order by a declared scalar metadata property, typed by the schema. A value
 * that does not parse as the declared type orders as NULL instead of failing
 * the read: legacy rows and other writers can hold any JSON.
 */
function metadataSortSql(field: string, schema: unknown, entityType: string, ctx: ToolContext): (alias: string) => string {
	const properties = schema && typeof schema === "object"
		? (schema as { properties?: Record<string, unknown> }).properties
		: undefined;
	if (!properties || !Object.hasOwn(properties, field)) {
		throw new ToolUserError(
			`sort_by '${ENTITY_LIST_METADATA_SORT_PREFIX}${field}': '${field}' is not declared in ${entityType} metadata_schema.properties`,
			400,
			"VALIDATION",
		);
	}
	const type = entityMetadataSortType(properties[field]);
	if (!type) {
		throw new ToolUserError(
			`sort_by '${ENTITY_LIST_METADATA_SORT_PREFIX}${field}': '${field}' is not a scalar property (string, number, integer, boolean, or string enum)`,
			400,
			"VALIDATION",
		);
	}
	assertMemberEmailReadable(entityType, [field], schema, ctx, "Sorting");
	// A declared key, inlined as a literal: every statement of the list binds
	// its own parameter prefix, and the sort appears in two of them.
	const key = `'${field.replaceAll("'", "''")}'`;
	return (alias) => typedMetadataSql(`${alias}.metadata->${key}`, `${alias}.metadata->>${key}`, type);
}

function typedMetadataSql(json: string, text: string, type: EntityMetadataSortType): string {
	switch (type) {
		case "timestamptz":
		case "date":
			// A leading digit keeps 'now', 'today' and 'infinity', which Postgres
			// accepts as date input, from ordering as moving or extreme values.
			return `(CASE WHEN jsonb_typeof(${json}) = 'string' AND ascii(${text}) BETWEEN 48 AND 57 AND pg_input_is_valid(${text}, '${type}') THEN (${text})::${type} END)`;
		case "numeric":
			return `(CASE WHEN jsonb_typeof(${json}) = 'number' THEN (${text})::numeric END)`;
		case "boolean":
			return `(CASE WHEN jsonb_typeof(${json}) = 'boolean' THEN (${text})::boolean END)`;
		case "text":
			return `(CASE WHEN jsonb_typeof(${json}) = 'string' THEN ${text} END)`;
	}
}

/**
 * The ids an entity segment matches. The predicate is org-authored SQL, so it
 * runs alone through the member SQL runner: read-only, capped, cancelled with
 * the caller, and fenced to the workspace by row-level security. The list
 * query that uses the ids is the server's own and runs as the app.
 */
async function readEntitySegmentIds(
	sql: DbClient,
	segment: { sql: string; params: unknown[]; scope: AuthzScope },
	segmentName: string,
	ctx: ToolContext,
): Promise<number[]> {
	try {
		const rows = await boundedQuery<{ id: number | string }>(sql, segment.sql, segment.params, {
			signal: ctx.abortSignal,
			statementTimeoutMs: QUERY_SQL_STATEMENT_TIMEOUT_MS,
			fence: segment.scope,
		});
		return rows.map((row) => Number(row.id));
	} catch (error) {
		if (ctx.abortSignal?.aborted) throw error;
		// A SQLSTATE fault (bad cast, read-only violation, timeout) is the
		// authored predicate's, not the server's; anything else rethrows. Its
		// text is the query_sql text: a cast error quotes the row value.
		const code = classifyToolError({ pgCode: (error as { code?: string } | null)?.code });
		if (code !== "VALIDATION" && code !== "UPSTREAM_TIMEOUT") throw error;
		throw new ToolUserError(
			`Segment '${segmentName}' failed: ${classifyReadQueryFailure(error).message}`,
			toolErrorHttpStatus(code),
			code,
		);
	}
}

/**
 * Lower a named `on: "entity"` segment to an org-scoped id subquery for the
 * entity list. The predicate is org-authored SQL, so it goes through the same
 * lowering ({@link entitySegmentPredicate}) and the same parse / validate /
 * org-scope pass ({@link validateAndScopeQuery}) as a metric's entity segment.
 * A list is a request path, so the predicate may read `entities` only: any
 * other table (events above all) would put a history walk behind every page.
 */
function compileEntitySegmentFilter(
	entityType: string,
	entityTypeId: number | null,
	metrics: EntityMetrics | null,
	segmentName: string,
	ctx: ToolContext,
	readRestrictions: EntityReadRestrictions,
): { sql: string; params: unknown[]; scope: AuthzScope } {
	const segment = metrics?.segments?.[segmentName];
	if (entityTypeId === null || !segment) {
		throw new ToolUserError(
			`Segment '${segmentName}' is not declared on entity type '${entityType}'.`,
			400,
			"VALIDATION",
		);
	}
	if (segment.on !== "entity") {
		throw new ToolUserError(
			`Segment '${segmentName}' filters events (on: '${segment.on}'), not entities; only on: 'entity' segments can narrow an entity list.`,
			400,
			"VALIDATION",
		);
	}
	let scoped: ReturnType<typeof validateAndScopeQuery>;
	try {
		scoped = validateAndScopeQuery(
			`SELECT seg.id FROM entities seg WHERE ${entitySegmentPredicate("seg.id", entityTypeId, segment.where)}`,
			ctx.organizationId,
			{
				userId: authzScopeFromToolContext(ctx).principal,
				personalMemoryPrincipal: authzScopeFromToolContext(ctx).personalMemoryPrincipal,
				// Match metric SQL: the outer type gate does not authorize nested
				// predicates to read protected member metadata.
				excludeMemberEntities: !canReadWorkspaceIdentity(ctx),
				entityReadRestrictions: readRestrictions,
			},
		);
	} catch (error) {
		throw new ToolUserError(
			`Segment '${segmentName}' has an invalid predicate: ${getErrorMessage(error)}`,
			400,
			"VALIDATION",
		);
	}
	const otherTables = scoped.tableRefs.filter((table) => table !== "entities");
	if (otherTables.length > 0) {
		throw new ToolUserError(
			`Segment '${segmentName}' reads ${[...new Set(otherTables)].join(", ")}; an entity-list segment may only filter on entities columns.`,
			400,
			"VALIDATION",
		);
	}
	return { sql: scoped.sql, params: scoped.params, scope: scoped.scope };
}

/**
 * Columns that carry a derived row's routing key, in precedence order. Shared
 * by {@link derivedRowSlug} and the SQL exact-match predicate that pushes the
 * same lookup into the view, so the two can never disagree about which column
 * names the row.
 */
const DERIVED_SLUG_COLUMNS = ['slug', 'id'] as const;

/**
 * Routing key for a derived row: the slug the backing SQL projects, falling
 * back to its `id` column. Both the list and the detail resolver derive the key
 * the same way so a listed row's link always resolves. Empty ⇒ unroutable.
 */
export function derivedRowSlug(row: Record<string, unknown>): string {
  let raw: unknown;
  for (const column of DERIVED_SLUG_COLUMNS) {
    if (row[column] != null) {
      raw = row[column];
      break;
    }
  }
  return raw != null ? String(raw).trim() : '';
}

/** Display name for a derived row: its name/title column, else the slug. */
export function derivedRowName(row: Record<string, unknown>, slug: string): string {
  const raw = row.name ?? row.title ?? slug;
  return raw != null && String(raw).trim() ? String(raw) : slug;
}

/**
 * List rows of a derived ("view") entity type by running its `backing_sql`
 * through {@link queryDerivedEntityView} (same executor as detail resolve and
 * type-level counts). Maps each row to the standard `CreatedEntity` shape so
 * the frontend treats derived rows like any other entity. Rows have no stored
 * numeric id; the projected `slug` (or `id`) is the routing key, so the
 * synthetic `id` is page-local and used only for table keys. Rows that project
 * no slug/id are unroutable and dropped (they can't link to a detail page).
 */
async function listDerivedEntities(
	entityType: string,
	backingSql: string,
	backingSource: string | undefined,
	page: { limit: number; offset: number; search?: string; filters?: AttributeFilter[]; sort_by?: string; sort_order?: "asc" | "desc" },
	ctx: ToolContext,
	keyColumn: string | null,
): Promise<{
  entities: CreatedEntity[];
  hasMore: boolean;
  /** Absent when the backing source reports no total. */
  totalCount?: number;
  limit: number;
  offset: number;
  sortBy: string;
  sortOrder: 'asc' | 'desc';
}> {
	const result = await queryDerivedEntityView(
		backingSql,
		backingSource,
		page,
		ctx,
		// manage_entity transforms this already-limited page into entity rows.
		// Preserve its cardinality so fixed-offset UI pagination cannot skip a
		// byte-capped tail; per-cell text/JSON bounds still apply in querySqlImpl.
		{ preservePageRows: true, keyColumn: keyColumn ?? undefined },
	);
	if (result.error) {
		throw new ToolUserError(
			`Derived view '${entityType}' failed: ${result.error}`,
			400,
		);
	}

	const createdAt = new Date();
	const entities: CreatedEntity[] = [];
	result.rows.forEach((row, index) => {
		const sourceKey = keyColumn ? recordKey(row, keyColumn) : null;
		const slug = sourceKey ?? derivedRowSlug(row);
		// Drop unroutable rows: without a slug/id the detail link goes nowhere.
		if (!slug) return;
		entities.push({
			id: page.offset + index + 1,
			source_record_id: sourceKey,
			entity_type: entityType,
			name: derivedRowName(row, slug),
			slug,
			parent_id: null,
			metadata: row,
			created_at: createdAt,
			total_content: 0,
			active_connections: 0,
			automations_count: 0,
			children_count: 0,
		});
	});

	return {
		entities,
		hasMore: result.has_more,
		totalCount: result.total_count,
		limit: page.limit,
		offset: page.offset,
		sortBy: page.sort_by ?? "created_at",
		sortOrder: page.sort_order === "asc" ? "asc" : "desc",
	};
}

/** A resolved `x-link-entity-type` cell: where the link points and its label. */
export interface LinkedEntityRef {
  slug: string;
  entity_type: string;
  name: string;
}

/**
 * Keys per source read. The read's limit is twice this, so a source whose
 * matches are all unique never reports `has_more`; only duplicates can.
 */
const LINK_LOOKUP_KEYS_PER_READ = 250;

/**
 * Resolve a page's `x-link-entity-type` values against a source-backed type.
 * Each read pushes every key of the chunk to the source as one multi-value
 * exact match (a connector must declare `queryCapabilities.exactMatchAny`).
 * `slug` matches the routing key the list derives (declared record key, else
 * slug/id); any other field matches that projected column. A value links only
 * when exactly one row matches it; a truncated read (`has_more`) leaves its
 * single matches unlinked because a second match may lie past the limit.
 * `values` are raw cell strings and key the result: a declared record key
 * matches them verbatim, every other lookup by their trimmed form. Stops
 * before the next read once `ctx.abortSignal` aborts, and caps each connector
 * run at `deadlineAt`. Read failures throw; the caller decides how to degrade.
 */
export async function resolveSourceBackedLinks(
	type: { slug: string; backing_sql: string; backing_source: string | null; metadata_schema: unknown },
	lookupField: string,
	values: string[],
	ctx: ToolContext,
	deadlineAt?: number,
): Promise<Record<string, LinkedEntityRef>> {
	const keyColumn = recordKeyColumn(type.metadata_schema);
	const bySlug = lookupField === "slug";
	const verbatim = bySlug && keyColumn !== null;
	// Normalized key → the raw cell values that reference it.
	const cellsByKey = new Map<string, string[]>();
	for (const value of values) {
		const key = verbatim ? value : value.trim();
		if (key === "") continue;
		cellsByKey.set(key, [...(cellsByKey.get(key) ?? []), value]);
	}
	const keys = [...cellsByKey.keys()];
	const rowSlug = (row: Record<string, unknown>) =>
		(keyColumn ? recordKey(row, keyColumn) : null) ?? derivedRowSlug(row);
	const rowLookup = (row: Record<string, unknown>): string | null => {
		if (bySlug) return keyColumn ? recordKey(row, keyColumn) : derivedRowSlug(row) || null;
		const raw = row[lookupField];
		if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean") return null;
		return String(raw).trim() || null;
	};
	const out: Record<string, LinkedEntityRef> = {};
	for (let start = 0; start < keys.length; start += LINK_LOOKUP_KEYS_PER_READ) {
		ctx.abortSignal?.throwIfAborted();
		const chunk = keys.slice(start, start + LINK_LOOKUP_KEYS_PER_READ);
		const result = await querySqlImpl(
			{ sql: type.backing_sql, connection: type.backing_source ?? undefined, limit: chunk.length * 2, offset: 0 },
			undefined,
			ctx,
			{
				maxSerializedResultBytes: Number.POSITIVE_INFINITY,
				deadlineAt,
				exactMatch: {
					columns: bySlug ? (keyColumn ? [keyColumn] : [...DERIVED_SLUG_COLUMNS]) : [lookupField],
					values: chunk,
					...(verbatim ? { verbatim: true } : {}),
				},
			},
		);
		if (result.error) {
			throw new ToolUserError(`Source-backed link lookup on '${type.slug}' failed: ${result.error}`, 400);
		}
		if (result.has_more) continue;
		const wanted = new Set(chunk);
		const matches = new Map<string, Record<string, unknown>[]>();
		for (const row of result.rows) {
			const value = rowLookup(row);
			if (value === null || !wanted.has(value)) continue;
			matches.set(value, [...(matches.get(value) ?? []), row]);
		}
		for (const [key, rows] of matches) {
			if (rows.length !== 1) continue;
			const slug = rowSlug(rows[0]);
			if (!slug) continue;
			for (const cell of cellsByKey.get(key) ?? []) {
				out[cell] = { slug, entity_type: type.slug, name: derivedRowName(rows[0], slug) };
			}
		}
	}
	return out;
}

// ============================================
// Relationship Batch Loading
// ============================================

export interface RelationshipColumnSpec {
  relationship_type: string;
  direction?: 'outbound' | 'inbound' | 'both';
  label: string;
}

interface RelatedEntityInfo {
  id: number;
  name: string;
  slug: string;
  entity_type: string;
}

export async function batchLoadRelationships(
	entityIds: number[],
	specs: RelationshipColumnSpec[],
	ctx: ToolContext,
	readRestrictions?: EntityReadRestrictions,
): Promise<Map<number, Record<string, RelatedEntityInfo[]>>> {
  const result = new Map<number, Record<string, RelatedEntityInfo[]>>();
  if (entityIds.length === 0 || specs.length === 0) return result;

  const sql = getDb();
  const typeSlugs = pgTextArray([...new Set(specs.map((s) => s.relationship_type))]);
  const idArray = pgBigintArray(entityIds);
  const params: unknown[] = [ctx.organizationId, typeSlugs, idArray];
  const restrictions = readRestrictions ?? await entityReadRestrictions(sql, ctx);
  const rows = await sql.unsafe(`
    SELECT
      r.from_entity_id,
      r.to_entity_id,
      rt.slug AS relationship_type_slug,
      fe.id AS from_id, fe.name AS from_name, fe.slug AS from_slug, fet.slug AS from_entity_type,
      te.id AS to_id, te.name AS to_name, te.slug AS to_slug, tet.slug AS to_entity_type
    ${readableRelationshipSql(ctx, restrictions, params)}
      AND rt.slug = ANY($2::text[])
      AND (r.from_entity_id = ANY($3::bigint[]) OR r.to_entity_id = ANY($3::bigint[]))
  `, params);

  // Build a direction lookup per spec
  const specByType = new Map<string, 'outbound' | 'inbound' | 'both'>();
  for (const spec of specs) {
    specByType.set(spec.relationship_type, spec.direction ?? 'both');
  }

  for (const row of rows) {
    const relType = row.relationship_type_slug as string;
    const direction = specByType.get(relType) ?? 'both';
    const fromId = Number(row.from_entity_id);
    const toId = Number(row.to_entity_id);

    const pairs: Array<[number, RelatedEntityInfo]> = [];

    if ((direction === 'outbound' || direction === 'both') && entityIds.includes(fromId)) {
      pairs.push([
        fromId,
        {
          id: Number(row.to_id),
          name: row.to_name as string,
          slug: row.to_slug as string,
          entity_type: row.to_entity_type as string,
        },
      ]);
    }
    if ((direction === 'inbound' || direction === 'both') && entityIds.includes(toId)) {
      pairs.push([
        toId,
        {
          id: Number(row.from_id),
          name: row.from_name as string,
          slug: row.from_slug as string,
          entity_type: row.from_entity_type as string,
        },
      ]);
    }

    for (const [entityId, related] of pairs) {
      let record = result.get(entityId);
      if (!record) {
        record = {};
        result.set(entityId, record);
      }
      if (!record[relType]) record[relType] = [];
      // Deduplicate by related entity id
      if (!record[relType].some((r) => r.id === related.id)) {
        record[relType].push(related);
      }
    }
  }

  return result;
}
