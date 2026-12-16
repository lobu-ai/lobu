/**
 * Shared Content Query Filter Utilities
 *
 * Consolidates filter building logic used by:
 * - content-search.ts (hybrid search)
 * - content-scoring.ts (normalized score queries)
 */

// ============================================
// Type Definitions
// ============================================

/**
 * Classification filter for content queries
 */
export interface ClassificationFilter {
  classifier_slug: string;
  value: string;
  min_confidence?: number;
}

// ============================================
// Classification Filter Utilities
// ============================================

/**
 * Group classification filters by classifier slug
 * For building OR-within-classifier, AND-across-classifiers queries
 *
 * @param filters - Array of classification filters
 * @returns Map of slug -> array of values
 */
export function groupClassificationFilters(filters: ClassificationFilter[]): Map<string, string[]> {
  const grouped = new Map<string, string[]>();

  for (const filter of filters) {
    const slugStr = String(filter.classifier_slug).trim();
    const valueStr = String(filter.value).trim();

    // Skip empty slugs or values to prevent malformed SQL
    if (!slugStr || !valueStr) {
      continue;
    }

    if (!grouped.has(slugStr)) {
      grouped.set(slugStr, []);
    }
    grouped.get(slugStr)?.push(valueStr);
  }

  return grouped;
}

// ============================================
// Id-IN Filter Utilities
// ============================================

/**
 * Build an `<alias>.<column> IN (...)` filter from an integer array.
 *
 * postgres.js with `fetch_types: false` doesn't serialize JS arrays to PG arrays
 * cleanly, so we emit a literal `IN (1,2,3)` clause. Inputs are filtered to
 * safe integers to avoid SQL injection.
 *
 * Returns `'1=1'` when no ids are supplied so the caller can splice the result
 * into a `WHERE ... AND <clause>` without conditional logic.
 */
function buildIdInFilter(
  ids: number[] | null | undefined,
  column: 'connection_id' | 'feed_id' | 'run_id',
  tableAlias: string = 'f'
): string {
  if (!ids || ids.length === 0) return '1=1';
  const safeIds = ids.filter(
    (n) => typeof n === 'number' && !Number.isNaN(n) && Number.isInteger(n)
  );
  if (safeIds.length === 0) return '1=1';
  return `${tableAlias}.${column} IN (${safeIds.join(',')})`;
}

export function buildConnectionFilter(
  ids: number[] | null | undefined,
  tableAlias: string = 'f'
): string {
  return buildIdInFilter(ids, 'connection_id', tableAlias);
}

export function buildFeedFilter(
  ids: number[] | null | undefined,
  tableAlias: string = 'f'
): string {
  return buildIdInFilter(ids, 'feed_id', tableAlias);
}

export function buildRunFilter(
  ids: number[] | null | undefined,
  tableAlias: string = 'f'
): string {
  return buildIdInFilter(ids, 'run_id', tableAlias);
}

// ============================================
// Order By Utilities
// ============================================

/**
 * Build ORDER BY clause for content sorting
 *
 * Returns SQL fragment (SAFE - constructed from validated enum values only)
 * Used in raw SQL queries where ORDER BY cannot be parameterized
 *
 * Includes secondary and tertiary sort keys for stable ordering:
 * - Primary: score, date, or stored time (user-selected)
 * - Secondary: occurred_at DESC (newest first for tied scores)
 * - Tertiary: f.id DESC (absolute stability for identical timestamps)
 *
 * @param sortBy - Primary sort field: 'date', 'score', or 'created'
 * @param sortOrder - Sort direction: 'asc' or 'desc'
 * @param tableAlias - Table alias (default: 'f')
 * @param context - Query context for field references
 * @returns SQL ORDER BY clause (without "ORDER BY" keyword)
 */
export function buildOrderByClause(
  sortBy: 'date' | 'score' | 'created' = 'date',
  sortOrder: 'asc' | 'desc' = 'desc',
  tableAlias: string = 'f',
  context: 'result_set' | 'final_select' = 'result_set'
): string {
  const validSortOrder = sortOrder === 'asc' ? 'ASC' : 'DESC';
  const alias = context === 'final_select' ? 'f' : tableAlias;

  // Order by the effective occurrence time — COALESCE(occurred_at, created_at).
  // A row whose source timestamp was never recorded must rank by its record
  // time (which is exactly what the API surfaces for such rows), not sort as
  // the newest: Postgres `ORDER BY occurred_at DESC` defaults to NULLS FIRST,
  // pinning a straggler NULL row to the top of the activity feed.
  if (sortBy === 'score') {
    return `${alias}.score ${validSortOrder}, COALESCE(${alias}.occurred_at, ${alias}.created_at) DESC, ${alias}.id DESC`;
  }
  // When Lobu stored the row. created_at is NOT NULL and an edit stores a new
  // version with its own created_at, so an edited row lists as new. An
  // org-wide read scans idx_events_live_org_created in this order.
  if (sortBy === 'created') {
    return `${alias}.created_at ${validSortOrder}, ${alias}.id ${validSortOrder}`;
  }
  return `COALESCE(${alias}.occurred_at, ${alias}.created_at) ${validSortOrder}, ${alias}.id ${validSortOrder}`;
}
