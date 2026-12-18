/**
 * Tool: read_knowledge — argument validation.
 *
 * The schema itself lives in `@lobu/core/contracts/tools/read-knowledge` so the
 * connector SDK can derive its published input type from the SAME declaration
 * the handler enforces. Re-exported here because server call sites import it
 * from the tool it belongs to.
 *
 * Inside the server, always import these from this module rather than reaching
 * for the core contract directly: the `markAcceptedInternalFields` stamp below
 * runs on THIS module's load, so a caller that bypasses it can validate against
 * a schema that has not been stamped yet.
 */

import {
  GET_CONTENT_INTERNAL_FIELDS,
  type GetContentArgs,
  GetContentSchema,
} from '@lobu/core/contracts/tools/read-knowledge';
import { markAcceptedInternalFields } from '../validate-args';

// Keeps the accepted-but-unadvertised internal fields VALID for the argument
// validator while omitting them from its "valid arguments are: …" error text.
// Which fields those are is contract data and lives with the schema; stamping
// them onto it is the validator's job and stays here.
markAcceptedInternalFields(GetContentSchema, GET_CONTENT_INTERNAL_FIELDS);

export {
  type GetContentArgs,
  GetContentSchema,
  type PublicGetContentArgs,
  PublicGetContentSchema,
} from '@lobu/core/contracts/tools/read-knowledge';

/** Reads that never reach the plain listing (relevance search, requested
 *  ids, supersede history, an Automation window, the indexing queue, change
 *  cursors, a live source). */
const NON_LISTING_ARGS = [
  'query',
  'automation_id',
  'indexing_status',
  'view',
  'record',
] as const satisfies ReadonlyArray<keyof GetContentArgs>;

const DATE_CURSOR_ARGS = [
  'before_occurred_at',
  'before_id',
  'after_occurred_at',
  'after_id',
] as const satisfies ReadonlyArray<keyof GetContentArgs>;

function nonListingArgs(args: Partial<GetContentArgs>): string[] {
  const present: string[] = NON_LISTING_ARGS.filter((key) => args[key] !== undefined);
  if (args.content_ids && args.content_ids.length > 0) present.push('content_ids');
  if (args.include_superseded) present.push('include_superseded');
  return present;
}

/**
 * `sort_by=created` only applies to the plain listing, so a read that takes
 * another path is refused rather than silently answered in another order. The
 * date cursor pages `date` order, so it is refused too.
 */
export function getListingOnlyErrors(args: Partial<GetContentArgs>): string[] {
  if (args.sort_by !== 'created') return [];
  const conflicts = [
    ...nonListingArgs(args),
    ...DATE_CURSOR_ARGS.filter((key) => args[key] !== undefined),
  ];
  return conflicts.length > 0
    ? [`sort_by=created cannot be combined with ${conflicts.join(', ')}.`]
    : [];
}

/**
 * A relevance search (a query ranked by score, the default order for a query)
 * ranks what it matches and never counts it, so `include_total` is refused
 * rather than silently answered with `total: null`. Reads that take another
 * path (requested ids, an Automation window, supersede history, the indexing
 * queue, change cursors, a live record) keep their own totals.
 */
export function getRelevanceSearchErrors(args: Partial<GetContentArgs>): string[] {
  if (args.include_total !== true || !args.query || (args.sort_by ?? 'score') !== 'score') return [];
  if (nonListingArgs(args).some((key) => key !== 'query')) return [];
  return [
    'include_total cannot be combined with a relevance search (a query sorted by score, the default): ' +
      'relevance searches do not count matches. Use page.has_more to tell whether another page exists.',
  ];
}

export function getIncludeSupersededValidationErrors(args: Partial<GetContentArgs>): string[] {
  const errors: string[] = [];

  if (!args.entity_id) {
    errors.push('entity_id is required');
  }
  if (args.query) {
    errors.push('query is not supported');
  }
  if (args.content_ids && args.content_ids.length > 0) {
    errors.push('content_ids is not supported');
  }
  if (args.sort_by === 'score') {
    errors.push('sort_by=score is not supported');
  }
  if (args.classification_source) {
    errors.push('classification_source is not supported');
  }
  if (args.classification_filters && Object.keys(args.classification_filters).length > 0) {
    errors.push('classification_filters is not supported');
  }
  if (args.before_occurred_at || args.before_id || args.after_occurred_at || args.after_id) {
    errors.push('cursor pagination is not supported');
  }

  return errors;
}
