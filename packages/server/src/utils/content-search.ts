/**
 * Content Search Utilities
 *
 * Hybrid search: combines PostgreSQL ILIKE text matching with pgvector
 * cosine-distance semantic search when the embeddings service is available.
 * Falls back to ILIKE-only when embeddings cannot be generated.
 *
 * This file re-exports from the content-search/ submodules; all public
 * identifiers remain at the same import path.
 */

export type { EntityIdentityScope } from './content-search/entity-link';
export {
  buildEntityLinkUnion,
  correlatedEntityLinkBranches,
  entityLinkMatchSql,
  fetchEntityIdentityScopes,
  STANDARD_IDENTITY_NAMESPACES,
} from './content-search/entity-link';

export { buildConnectionVisibilityClause, buildOrgScopeWhere } from './content-search/visibility';

export { buildFutureOccurredAtClause } from './content-search/types';

import { getDb } from '../db/client';
import type { Env } from '../index';
import { listContentInternal } from './content-search/list-path';
import { searchContentBySingleQuery } from './content-search/search-path';
import type { ContentSearchOptions, ContentSearchResponse } from './content-search/types';

export async function searchContentByText(
  queryText: string | null,
  options: ContentSearchOptions & { offset?: number },
  env?: Env
): Promise<ContentSearchResponse> {
  const sql = getDb();
  const limit = Math.min(options.limit ?? 50, 500);
  const offset = options.offset ?? 0;

  if (!queryText || queryText.trim().length === 0) {
    // Vector-only path: when the caller supplied a pre-computed embedding but
    // no usable text query, run the single-query ranker with empty text so the
    // cosine-distance branch drives retrieval (text ILIKE/tsquery are guarded
    // on LENGTH($1) > 0 and won't match).
    if (options.query_embedding?.length) {
      return await searchContentBySingleQuery(sql, '', options, env);
    }
    return await listContentInternal(sql, options, limit, offset);
  }

  // Org-wide recall ranks the union of vector, full-text and separately bounded
  // substring candidates. Entity-scoped queries use the entity-link join.
  return await searchContentBySingleQuery(sql, queryText, options, env);
}
