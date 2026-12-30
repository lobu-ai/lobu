/**
 * Content search path: searchContentBySingleQuery.
 */

import { setTimeout as delay } from 'node:timers/promises';
import postgres from 'postgres';
import { capturedInputSql } from '../../connectors/chrome-recall';
import { buildEventResourceFilterClause } from './resource-filter';
import type { Env } from '../../index';
import { type DbClient, pgTextArray } from '../../db/client';
import { incrementCounter } from '../../gateway/metrics/prometheus';
import {
  boundedQuery,
  boundedRead,
  cancellable,
  readBoundsUntil,
  statementTimeoutUntil,
  type BoundedReadOptions,
} from '../bounded-read';
import { CONTENT_READ_STATEMENT_TIMEOUT_MS, CONTENT_RECALL_SNIPPET_CHARS } from '../content-read-bounds';
import {
  buildConnectionFilter,
  buildFeedFilter,
  buildOrderByClause,
  buildRunFilter,
  groupClassificationFilters,
} from '../content-query-filters';
import { parseDateAlias, parseUntilDate } from '../date-aliases';
import {
  embeddingModelSqlLiteral,
  generateQueryEmbedding,
  resolveEmbeddingModel,
} from '../embeddings';
import { toVectorLiteral } from '../entity-management';
import logger from '../logger';
import { isQueryCanceled } from '../pg-errors';
import { raceAbort } from '../race-abort';
import { validateNumericId } from '../sql-validation';
import {
  buildClassificationExistsClauses,
  buildSourceOnlyExistsClause,
  resolveClassifierIds,
} from './classification';
import { buildLatestClassificationsCteSql, buildThreadMetaCteSql } from './ctes';
import { buildEntityLinkUnion, entityLinkMatchSql, fetchEntityIdentityScopes } from './entity-link';
import {
  CANDIDATE_IVFFLAT_PROBES,
  CANDIDATE_QUERY_TIMEOUT_MS,
  CANDIDATE_VECTOR_LIMIT,
  COLLAPSE_POOL_FACTOR,
  COLLAPSE_POOL_MAX,
  KEYWORD_RANK_HALF,
  KEYWORD_STATISTICS_ROWS,
  QUERY_WORD_LIMIT,
  SUBSTRING_QUERY_MAX_CHARS,
  SUBSTRING_RECALL_LOCK_NAMESPACE,
  SUBSTRING_RECALL_SLOTS,
  type QueryWordFrequency,
  buildSearchDocumentExpr,
  selectCandidateWords,
  tsqueryTokens,
} from './fts';
import {
  RECALL_BOOKKEEPING_EXCLUSION_SQL,
  INTERNAL_OPS_EXCLUSION_SQL,
  buildFinalSelect,
  deduplicateWithClassifications,
  mcpActivityFilterSql,
  mcpActivityScopeParam,
  operationalTrailExclusionSql,
} from './sql-fragments';
import { buildSemanticTypeFilterSql, EFFECTIVE_AT_SQL } from './params';
import {
  buildDateCandidateOrderBy,
  buildDateCursorClause,
  buildPageInfo,
  emptyListResponse,
  isDateFeedMode,
  resolveDateCursor,
  type ContentSearchOptions,
  type ContentSearchResponse,
  type ContentSearchResult,
} from './types';
import { buildEntityTypesFilterClause } from './entity-types-filter';
import {
  buildAnalyzedByAutomationClause,
  buildConnectionVisibilityClause,
  buildEventReadPolicyClause,
  buildExcludeAutomationClause,
  buildOrgScopeWhere,
  buildProducedByAutomationClause,
} from './visibility';

// Probe only this many eligible events before choosing the vector strategy.
// Small scopes are cheaper and more complete through embedding primary keys;
// a global IVFFlat probe can miss all of them among unrelated workspace rows.
// Measured against the read-only production source: a 2,860-event permitted
// scope took 0.84s exact versus 7.4s through the global index. A 4K window also
// keeps the eligibility probe bounded for larger scopes that retain ANN.
const EXACT_RECALL_SCOPE_LIMIT = 4096;
// A time-windowed scope above the exact limit but within this one checks
// distance-index candidates against its own ids instead of looking each
// candidate's event up. Measured on the read-only production source, a 1-day
// window (20K eligible events) walked 195K index candidates to find 600
// visible ones: 1.40s with lookups, 0.67s against the ids. Deciding costs a
// scope read of up to this many rows, so windows that exceed it pay 40-80ms
// more, and searches without a window keep the lookups.
const WINDOW_RECALL_SCOPE_LIMIT = 32768;
// One full search_memory page of saved knowledge can compete alongside
// the ordinary lexical candidates. Apply the same visibility filters once.
const SAVED_CANDIDATE_LIMIT = 50;
const SAVED_KNOWLEDGE_SQL = `f.semantic_type IN ('decision', 'preference', 'fact', 'note', 'observation')`;
// Saved knowledge outranks a synced feed row at the same blended score. On
// 156 answerable production queries with graded results, saved rows answered
// the query about twice as often as feed rows that scored the same, and this
// lift moved nDCG@8 from 0.58 to 0.62 (better on 61 queries, worse on 12).
// The score stays within [0, 1].
const SAVED_KNOWLEDGE_LIFT = 1.1;
const savedLiftSql = (score: string) =>
  `LEAST(1, (${score}) * (CASE WHEN fi.saved THEN ${SAVED_KNOWLEDGE_LIFT} ELSE 1 END))`;

// Leave most of the recall deadline for keyword/vector retrieval and ranking.
const SUBSTRING_RECALL_TIMEOUT_MS = 1200;
// Newest rows of the workspace checked for a common word before the trigram
// index is asked for every row that may hold it. On a large synthetic database, a
// word in a third of the rows took 4.3s through the index and 20ms this way. The bound
// is what a common word this workspace or caller never sees costs on top.
const NEWEST_ROWS = 40_000;
// A workspace or time window up to this size is read whole for text the trigram
// index cannot look up. A larger one is read only in its newest rows and reports
// partial recall. In one process a large production workspace took 0.3s for 40K
// rows, 0.7-1.0s for 100K and 1.3-1.4s, past the arm's limit, for 200K.
const WHOLE_READ_ROWS = 150_000;
// Checking the text of the rows that may hold the query is nearly all of the
// arm's work, but the planner expects few such rows for a phrase that is not in
// its statistics. All three costs have to go for it to use parallel workers
// then. On a large synthetic workspace a phrase of two common words took 1.6s
// in one process and 0.7s this way. With every slot busy it gains nothing.
const SUBSTRING_PARALLEL_SETTINGS = `
  SET LOCAL parallel_setup_cost = 0;
  SET LOCAL parallel_tuple_cost = 0;
  SET LOCAL min_parallel_table_scan_size = 0`;
// Allow one wave ahead of us. Wait outside the pool with bounded backoff.
const SUBSTRING_ADMISSION_DELAYS_MS = [25, 50, 100, 200, 250, 250, 250, 100];

function recordRecallFailure(error: unknown): void {
  incrementCounter('lobu_recall_query_failures_total', {
    sqlstate: error instanceof postgres.PostgresError ? error.code : 'unknown',
  });
}

/**
 * Run a recall query inside its own transaction with the recall budget applied
 * via `SET LOCAL`, cancelled with the caller. Database failures (including
 * their SQLSTATE) propagate so recall can report partial coverage instead of
 * claiming a successful empty search.
 */
export async function runBoundedRecallQuery(
  sql: DbClient,
  querySQL: string,
  queryParams: unknown[],
  { signal, statementTimeoutMs }: Pick<BoundedReadOptions, 'signal' | 'statementTimeoutMs'> = {
    statementTimeoutMs: CANDIDATE_QUERY_TIMEOUT_MS,
  }
): Promise<any[]> {
  try {
    return await boundedRead(
      sql,
      { signal, statementTimeoutMs },
      async (tx: DbClient) => {
        await tx.unsafe(`SET LOCAL ivfflat.probes = ${CANDIDATE_IVFFLAT_PROBES}`);
        await tx.unsafe('SET LOCAL ivfflat.iterative_scan = off');
        return await cancellable(tx.unsafe(querySQL, queryParams), signal);
      }
    );
  } catch (error) {
    // A caller that left is not a recall failure.
    if (signal?.aborted) throw error;
    recordRecallFailure(error);
    throw error;
  }
}

// Uses the date index's expression. Both range bounds stay even on one-sided
// windows: PostgreSQL estimates a lone inequality on this partial index
// expression at 1/3 of the rows and scans the workspace.
function effectiveWindowSql(since: string, until: string): string {
  return `AND f.occurred_at IS NOT NULL AND ${EFFECTIVE_AT_SQL}
             BETWEEN COALESCE(${since}::timestamptz, '-infinity'::timestamptz)
                 AND COALESCE(${until}::timestamptz, 'infinity'::timestamptz)`;
}

async function readSubstringCandidates<T extends { id: string } = { id: string }>(
  sql: DbClient,
  query: string,
  params: unknown[],
  signal?: AbortSignal,
  remainingMs = 2 * SUBSTRING_RECALL_TIMEOUT_MS
): Promise<T[] | null> {
  const statementTimeoutMs = Math.min(remainingMs, SUBSTRING_RECALL_TIMEOUT_MS);
  // Keep the same per-scan cap and overall deadline. At most two waves
  // (2.4s of the 6s budget) can precede keyword and vector ranking.
  const timeout = AbortSignal.timeout(Math.min(remainingMs, 2 * SUBSTRING_RECALL_TIMEOUT_MS));
  const substringSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let skipped: 'busy' | 'timeout';
  try {
    const tryRead = () => boundedRead(sql, { signal: substringSignal, statementTimeoutMs }, async (tx) => {
      // Try slots without waiting. PostgreSQL releases the acquired slot on
      // commit or rollback, including after cancellation or a lost client.
      const admitted = await cancellable(tx.unsafe(`
        SELECT slot FROM generate_series(1, ${SUBSTRING_RECALL_SLOTS}) AS slots(slot)
        WHERE pg_try_advisory_xact_lock(${SUBSTRING_RECALL_LOCK_NAMESPACE}, slot)
        LIMIT 1
      `), substringSignal);
      if (admitted.length === 0) return null;
      await tx.unsafe(SUBSTRING_PARALLEL_SETTINGS);
      return cancellable(tx.unsafe<T>(query, params), substringSignal);
    });
    let rows = await tryRead();
    for (const waitMs of SUBSTRING_ADMISSION_DELAYS_MS) {
      if (rows !== null) break;
      // Only retry a refused slot, never a query that actually ran.
      await delay(waitMs, undefined, { signal: substringSignal });
      rows = await tryRead();
    }
    if (rows !== null) return rows;
    skipped = 'busy';
  } catch (error) {
    signal?.throwIfAborted();
    const timedOut = timeout.aborted &&
      (error === timeout.reason || (error instanceof Error && error.cause === timeout.reason));
    if (!timedOut && !isQueryCanceled(error)) {
      // A failed optional scan still leaves keyword and vector retrieval.
      // Count the failure once and report partial recall to every consumer.
      recordRecallFailure(error);
      return null;
    }
    skipped = 'timeout';
  }
  incrementCounter('lobu_recall_substring_skipped_total', { reason: skipped });
  return null;
}

function literalMatch(alias: string, param: string): string {
  return `${alias}.payload_text ILIKE '%' || replace(replace(replace(${param}, '!', '!!'), '%', '!%'), '_', '!_') || '%' ESCAPE '!'`;
}

// `IS TRUE` keeps the literal check off the trigram index when the phrase's
// words already narrow the rows. It must still run before LIMIT, including on
// the shared index scan.
function phraseMatch(wordsParam?: string): string {
  const literal = literalMatch('f', '$1');
  return wordsParam
    ? `f.search_tsv @@ plainto_tsquery('english', ${wordsParam}) AND (${literal}) IS TRUE`
    : literal;
}

type PhraseHit = { id: string; organization_id: string };

/**
 * One request, one phrase. GIN indexes payload_text globally: on a measured
 * question each workspace read the same 994 index hits, even for zero matches.
 * Only share the index candidates. Each workspace still checks every filter
 * (including connection and resource visibility) in matched_ids before ranking.
 */
export class FederatedPhrase {
  private pending?: Promise<PhraseHit[] | null>;

  constructor(
    private readonly query: string,
    private readonly organizationIds: string[],
    private readonly requestSignal?: AbortSignal
  ) {}

  async candidates(
    sql: DbClient, query: string, organizationId: string, words: string | undefined,
    signal: AbortSignal
  ): Promise<string[] | null | undefined> {
    if (query !== this.query || !this.organizationIds.includes(organizationId)) return undefined;
    signal.throwIfAborted();
    // The request owns the scan and its fixed cap. A workspace's remaining
    // budget limits only its own wait, even if it started the scan.
    this.pending ??= readSubstringCandidates<PhraseHit>(
      sql,
      `SELECT f.id::text, f.organization_id FROM current_event_records f
       WHERE ${phraseMatch(words ? '$3' : undefined)}
         AND f.organization_id = ANY($2::text[])
       LIMIT ${CANDIDATE_VECTOR_LIMIT + 1}`,
      [query, pgTextArray(this.organizationIds), ...(words ? [words] : [])],
      this.requestSignal
    );
    const rows = await raceAbort(this.pending, signal);
    signal.throwIfAborted();
    if (rows === null) return null;
    // Overflow cannot be used as a per-workspace cap: another workspace or
    // hidden rows could have filled it. Run the original scoped lookup.
    if (rows.length > CANDIDATE_VECTOR_LIMIT) return undefined;
    return rows.filter(row => row.organization_id === organizationId).map(row => row.id);
  }
}

/**
 * Each query word's english lexemes with the `events.search_tsv` statistics
 * the planner keeps for them (`pg_stats.most_common_elems`), plus the table's
 * row estimate. A role without access to the statistics gets no frequency
 * rows, and then every word is kept.
 */
const QUERY_WORD_FREQUENCY_SQL = `
  WITH stats AS MATERIALIZED (
    SELECT s.most_common_elems::text::text[] AS elems, s.most_common_elem_freqs AS freqs
    FROM pg_stats s
    JOIN pg_class c ON c.oid = 'events'::regclass
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE s.schemaname = n.nspname AND s.tablename = c.relname AND s.attname = 'search_tsv'
  ),
  listed AS MATERIALIZED (
    SELECT elem, freq FROM stats CROSS JOIN unnest(stats.elems, stats.freqs) AS s(elem, freq)
  ),
  words AS MATERIALIZED (
    SELECT t.token, t.place, tsvector_to_array(to_tsvector('english', t.token)) AS lexemes
    FROM unnest($1::text[]) WITH ORDINALITY AS t(token, place)
  ),
  -- One join for all words: a search of the list per word made a query of 20,000
  -- words take two seconds.
  found AS (
    SELECT w.place, sum(l.freq) AS freq, count(l.freq) < count(*) AS unlisted
    FROM words w CROSS JOIN unnest(w.lexemes) AS x(lexeme)
    LEFT JOIN listed l ON l.elem = x.lexeme
    GROUP BY w.place
  ),
  -- tsvector element frequencies are followed by their minimum and maximum.
  floor AS (SELECT freqs[cardinality(elems) + 1] AS freq FROM stats)
  SELECT w.token, to_json(w.lexemes) AS lexemes,
    -- A word's spellings are separate elements, so their matches add up. Those
    -- missing from the list count together once, as in selectCandidateWords.
    f.freq + CASE WHEN f.unlisted THEN (SELECT freq FROM floor) / 2 ELSE 0 END AS frequency,
    (SELECT freq FROM floor) AS floor_frequency,
    (SELECT c.reltuples FROM pg_class c WHERE c.oid = 'events'::regclass) AS total_rows
  FROM words w LEFT JOIN found f ON f.place = w.place
  ORDER BY w.place`;

/** The tsquery strings a search binds, each null when it has no words. */
export interface QueryTsqueries {
  /** Every matched row is matched and ranked by these: at most `QUERY_WORD_LIMIT` distinct words. */
  ranked: string | null;
  /** Recall's fulltext candidate arm: the ranked words cut to `CANDIDATE_TEXT_MATCH_BUDGET`. */
  candidates: string | null;
  /** Words every row holding the literal query must have, when few rows have them all. */
  phraseWords?: string;
  /** The query is one plain word, frequent enough that the newest rows should fill the substring arm. */
  commonWord?: boolean;
}

// Rows expected to hold all of a phrase's words, at most, for the word index to
// find the phrase. Each one's text is then read to check the literal phrase.
const PHRASE_WORD_MATCH_LIMIT = 5000;

/**
 * Trigram GIN reads a posting list per trigram, however common: a production
 * question found nowhere read 64k buffers in 1.8s, past the arm's limit, and
 * the word index ruled it out in 31ms. This returns words that every row
 * holding the literal query also holds, so a match is never ruled out: only
 * plain words with whitespace on both sides, because the parser reads a path,
 * link or punctuated word differently depending on what surrounds it. The first
 * and last word can be the cut end of a longer one. Text inside a tag is not
 * indexed, so a query with an angle bracket stays on the trigram index, as does
 * one whose words match too many rows. A plain phrase that a row holds only
 * inside a tag is the one miss.
 */
function phraseWords(query: string, words: QueryWordFrequency[]): string | undefined {
  const stats = words[0];
  if (query.length > SUBSTRING_QUERY_MAX_CHARS || stats?.floor_frequency == null) return;
  if (query.includes('<') || query.includes('>')) return;
  // ASCII whitespace only: some locales parse a non-breaking space as a letter.
  const inner = query.toLowerCase().split(/[ \t\r\n]+/).slice(1, -1);
  const plain = new Set(inner.filter((word) => tsqueryTokens(word)[0] === word));
  const seen = new Set<string>();
  let rows = stats.total_rows;
  for (const word of words) {
    const key = word.lexemes.join(' ');
    if (!key || !plain.has(word.token) || seen.has(key)) continue;
    seen.add(key);
    rows *= word.frequency ?? stats.floor_frequency / 2;
  }
  return seen.size > 0 && rows <= PHRASE_WORD_MATCH_LIMIT ? [...plain].join(' ') : undefined;
}

/** Runs one read under the calling search's own bound. */
export type BoundedSearchRead = (query: string, params: unknown[]) => Promise<unknown[]>;

/**
 * The query's distinct words as tsquery strings (see `selectCandidateWords`).
 * The word statistics are read only for a query longer than `QUERY_WORD_LIMIT`
 * words or for the candidate arm, so a short query keeps every word without a
 * lookup. `read` is the caller's bound: recall's for recall, the exact read's
 * otherwise.
 */
export async function selectQueryTsqueries(
  queryText: string,
  options: { candidateArm: boolean; read: BoundedSearchRead; budget?: number }
): Promise<QueryTsqueries> {
  const tokens = [...new Set(tsqueryTokens(queryText))];
  const tsquery = (words: string[]) => (words.length > 0 ? words.join(' | ') : null);
  const long = tokens.length > QUERY_WORD_LIMIT;
  if (tokens.length === 0 || (!long && !options.candidateArm)) {
    return { ranked: tsquery(tokens), candidates: null };
  }
  const frequencies = (await options.read(QUERY_WORD_FREQUENCY_SQL, [
    pgTextArray(tokens),
  ])) as QueryWordFrequency[];
  const ranked = long
    ? selectCandidateWords(tokens, frequencies, Number.POSITIVE_INFINITY, QUERY_WORD_LIMIT)
    : tokens;
  if (!options.candidateArm) return { ranked: tsquery(ranked), candidates: null };
  const rankedSet = new Set(ranked);
  const candidates = selectCandidateWords(
    ranked,
    frequencies.filter((word) => rankedSet.has(word.token)),
    options.budget
  );
  return {
    ranked: tsquery(ranked),
    candidates: tsquery(candidates),
    phraseWords: phraseWords(queryText, frequencies),
    commonWord: tokens[0] === queryText.toLowerCase() &&
      (frequencies[0]?.frequency ?? 0) * NEWEST_ROWS >= 2 * CANDIDATE_VECTOR_LIMIT,
  };
}

/**
 * Whether the trigram index has nothing to look the literal query up by. The
 * index holds only what the cluster's locale calls a letter or digit, which
 * under C is ASCII. For `кофейне понимания` or `合同编号` it returns every row of
 * the workspace: on a large one the arm spent its whole budget on two scans,
 * found nothing and reported partial recall, on every retry. PostgreSQL decides,
 * so a cluster whose locale has those letters keeps its index lookup. The first
 * character is left out because a lone one there follows the pattern's wildcard
 * and makes no trigram.
 */
async function hasNoTrigrams(
  query: string,
  rankedWords: string | null,
  read: BoundedSearchRead
): Promise<boolean> {
  const isAscii = Buffer.byteLength(query) === query.length;
  if (isAscii && rankedWords !== null) return false;
  const [row] = (await read(`SELECT show_trgm(substr($1::text, 2)) = '{}' AS none`, [
    query,
  ])) as Array<{ none: boolean }>;
  return row?.none === true;
}

/**
 * Whether a workspace, or its time window, has more rows than the literal check
 * can read. Counted apart from that check: on a large production workspace the
 * count took up to 0.6s, which would come out of the check's own time limit.
 */
async function exceedsWholeRead(
  organizationId: string,
  window: { since: Date | null; until: Date | null },
  read: BoundedSearchRead
): Promise<boolean> {
  const windowed = window.since != null || window.until != null;
  const [row] = (await read(
    `SELECT COUNT(*) > ${WHOLE_READ_ROWS} AS large FROM (
      SELECT 1 FROM current_event_records f
      WHERE f.organization_id = $1::text ${windowed ? effectiveWindowSql('$2', '$3') : ''}
      LIMIT ${WHOLE_READ_ROWS + 1}
    ) counted`,
    windowed
      ? [organizationId, window.since?.toISOString() ?? null, window.until?.toISOString() ?? null]
      : [organizationId]
  )) as Array<{ large: boolean }>;
  return row?.large === true;
}

/** Most of a query's characters read for a preview: their words fit in one tsvector. */
const PREVIEW_QUERY_CHARS = 100_000;

// This projection runs after result_set's limit, never while finding/ranking
// candidates. A body-weight intersection keeps absent or title-only query terms
// from making the headline's AND query fall back to the document head.
// Headline word limits do not bound characters: the private marker lets us
// retain the first matched word even after a very long preceding token.
// The headline parser drops angle-bracket spans, including literal identifiers.
// Replace brackets with spaces for matching: a space is a blank in every
// locale, whereas a C-locale cluster (the embedded runtime's) parses other
// non-ASCII characters as letters and would fuse `RECEIVER<staging>` into one
// word. Locate the fragment in that 1:1 copy, then take a bounded verbatim
// slice of the source.
// A word with several spellings is matched by the ones `rankedParam` lists,
// since the literal query holds only the spelling that was typed. When the
// query is cut, every ranked word is added, so one past the cut is still found.
// When only words stored without their accents match (weight D), the headline looks
// for the body's own spelling of them. body_accents is read only as far as the last
// one found, and folds a word once however many query words look for it.
const recallSnippetSql = (rankedParam: string) => `CASE WHEN f.content_length > ${CONTENT_RECALL_SNIPPET_CHARS} AND length($1) > 0 THEN (
  WITH body_words AS MATERIALIZED (
    SELECT tsvector_to_array(ts_filter(f.search_tsv, '{B}'::"char"[])) AS words,
      tsvector_to_array(ts_filter(f.search_tsv, '{D}'::"char"[])) AS folded_words
  ), body_accents AS MATERIALIZED (
    SELECT to_tsvector('english', a.folded) AS folded, plainto_tsquery('english', a.word) AS written
    FROM public.accented_words(f.payload_text) a
  ), matched_words AS MATERIALIZED (
    SELECT string_agg(quote_literal(q.word), ' & ') FILTER (WHERE q.word = ANY(b.words))::tsquery AS written,
      array_agg(quote_literal(q.word)::tsquery) FILTER (WHERE q.word = ANY(b.folded_words)) AS folded
    FROM unnest(tsvector_to_array(to_tsvector('english', concat_ws(' ', left($1::text, ${PREVIEW_QUERY_CHARS}), (
      SELECT string_agg(word, ' ') FROM string_to_table(${rankedParam}::text, ' | ') word
      WHERE strpos(word, '|') > 0 OR length($1) > ${PREVIEW_QUERY_CHARS}
    ))))) q(word), body_words b
  ), matched_query AS MATERIALIZED (
    SELECT COALESCE(w.written, (
      SELECT string_agg(accents.written::text, ' & ')::tsquery
      FROM unnest(w.folded) q(word) CROSS JOIN LATERAL (
        SELECT a.written FROM body_accents a WHERE a.folded @@ q.word AND numnode(a.written) > 0 LIMIT 1
      ) accents
    )) AS query
    FROM matched_words w
  ), marker AS MATERIALIZED (
    SELECT gen_random_uuid()::text AS value
  ), headline_input AS MATERIALIZED (
    SELECT translate(f.payload_text, '<>', '  ') AS text
  ), headline AS MATERIALIZED (
    SELECT ts_headline('english', i.text, q.query,
      'MaxFragments=1,MaxWords=45,MinWords=10,StartSel="' || m.value || '",StopSel=""') AS text,
      m.value AS marker
    FROM matched_query q, marker m, headline_input i
    WHERE q.query IS NOT NULL AND strpos(f.payload_text, m.value) = 0
  ), fragment AS MATERIALIZED (
    SELECT left(
      replace(substring(h.text FROM greatest(1, strpos(h.text, h.marker) - 100)), h.marker, ''),
      ${CONTENT_RECALL_SNIPPET_CHARS}
    ) AS text
    FROM headline h WHERE strpos(h.text, h.marker) > 0
  )
  SELECT substring(f.payload_text FROM located.position FOR ${CONTENT_RECALL_SNIPPET_CHARS})
  FROM headline_input i CROSS JOIN fragment
  CROSS JOIN LATERAL (SELECT strpos(i.text, fragment.text) AS position) located
  WHERE located.position > 0
) END`;

export async function searchContentBySingleQuery(
  sql: DbClient,
  queryText: string,
  options: ContentSearchOptions & { offset?: number },
  env?: Env
): Promise<ContentSearchResponse> {
  const entityId = options.entity_id;
  const limit = Math.min(options.limit ?? 50, 500);
  const offset = options.offset ?? 0;
  const useDateFeed = isDateFeedMode(options);
  const cursor = resolveDateCursor(options);
  const effectiveOffset = useDateFeed ? 0 : offset;
  const fetchLimit = useDateFeed ? limit + 1 : limit;
  const preferChronologicalOrdering = options.sort_by === 'date';
  // A search ordered by its score ranks the matches and never counts them:
  // `total` is null and has_more comes from a one-row overfetch. Only a
  // chronological search counts, unless the caller opts out.
  const rankedByScore = !useDateFeed && !preferChronologicalOrdering;
  const includeTotal = !rankedByScore && options.include_total !== false;
  const trimmedQuery = queryText.trim();

  // One resolution for both the query vector and the stored vectors it is ranked
  // against — see `modelScopeFor` below. Resolving per side is how a query
  // embedded by one model comes to be compared against another's rows.
  const embeddingModel = resolveEmbeddingModel();

  let queryEmbedding: number[] | null = options.query_embedding?.length
    ? options.query_embedding
    : null;
  let queryEmbeddingUnavailable = false;
  if (!queryEmbedding && env?.EMBEDDINGS_SERVICE_URL) {
    queryEmbedding = await generateQueryEmbedding(trimmedQuery, env, {
      model: embeddingModel,
      signal: options.signal,
      deadlineAt: options.deadline_at,
    });
    queryEmbeddingUnavailable = queryEmbedding === null;
  }
  const hasEmbedding = queryEmbedding !== null;

  // The bounded candidate path is opt-in: search_memory snippets, and a
  // read_knowledge workspace relevance search. Both need the most relevant
  // rows under the recall timeout, not every match, and may page through the
  // pool by offset. Without the opt-in a score search ranks every match.
  // A selective agent filter can make the global ANN candidate scan expensive.
  // Keep agent recall on the exact org-scoped path, under the same timeout.
  const useCandidatePath =
    options.approximate_candidate_search === true &&
    rankedByScore &&
    options.agent_id == null &&
    entityId == null &&
    options.organization_id != null &&
    hasEmbedding;
  const hasTextCandidates = useCandidatePath && trimmedQuery.length > 0;
  // The trigram index cannot narrow a literal shorter than three characters.
  const hasSubstringCandidates = hasTextCandidates && trimmedQuery.length >= 3 &&
    trimmedQuery.length <= SUBSTRING_QUERY_MAX_CHARS;
  // Recall's statements share one deadline when there are several of them, or
  // when the request sets one. It also covers waiting for a database connection.
  const recallDeadlineAt = Math.min(
    Date.now() + CANDIDATE_QUERY_TIMEOUT_MS,
    options.deadline_at ?? Number.POSITIVE_INFINITY
  );
  const sharesDeadline = hasTextCandidates || options.deadline_at !== undefined;
  const remainingRecallMs = () => statementTimeoutUntil(recallDeadlineAt);
  const recallSignal = sharesDeadline
    ? readBoundsUntil(recallDeadlineAt, options.signal).signal
    : options.signal;
  // Recall opted into a bounded answer. Without a query embedding it cannot use
  // the candidate path, but it still must not outlast the candidate budget.
  const exactRead = { signal: options.signal, statementTimeoutMs: CONTENT_READ_STATEMENT_TIMEOUT_MS };
  const read: BoundedSearchRead = options.approximate_candidate_search === true
    ? (query, params) => runBoundedRecallQuery(sql, query, params, {
      signal: recallSignal,
      statementTimeoutMs: sharesDeadline ? remainingRecallMs() : CANDIDATE_QUERY_TIMEOUT_MS,
    })
    : (query, params) => boundedQuery(sql, query, params, exactRead);
  const queryTsqueries = await selectQueryTsqueries(trimmedQuery, {
    candidateArm: hasTextCandidates,
    read,
  });
  const fulltextTsquery = queryTsqueries.candidates;
  const noTrigrams = hasSubstringCandidates && !queryTsqueries.phraseWords &&
    await hasNoTrigrams(trimmedQuery, queryTsqueries.ranked, read);
  const collapseIdentical =
    options.collapse_identical_content === true &&
    !useDateFeed &&
    options.sort_by !== 'date' &&
    effectiveOffset === 0;
  const mixSaved = useCandidatePath && collapseIdentical && options.vector_weight !== 1 &&
    fulltextTsquery?.includes(' | ');
  // Clamp to [0, 1] so a caller can't produce an always-true / always-false
  // predicate with an out-of-range value. Non-numeric input falls back to the
  // default. The parameter is still bound (not interpolated) below for defense
  // in depth.
  const rawMinSimilarity = Number(options.min_similarity ?? 0.3);
  const minSimilarity = Number.isFinite(rawMinSimilarity)
    ? Math.max(0, Math.min(1, rawMinSimilarity))
    : 0.3;

  const sinceDate = options.since ? parseDateAlias(options.since).date : null;
  const untilDate = options.until ? parseUntilDate(options.until) : null;
  const connectionIdsArray =
    options.connection_ids && options.connection_ids.length > 0 ? options.connection_ids : null;
  const feedIdsArray =
    options.feed_ids && options.feed_ids.length > 0 ? options.feed_ids : null;
  const runIdsArray =
    options.run_ids && options.run_ids.length > 0 ? options.run_ids : null;

  // Older rows the literal check will not read.
  const skipsOlderRows = noTrigrams &&
    await exceedsWholeRead(options.organization_id!, { since: sinceDate, until: untilDate }, read);

  const needClassifications =
    options.include_classifications ||
    (options.classification_filters && options.classification_filters.length > 0);

  const connectionCondition = buildConnectionFilter(connectionIdsArray);
  const feedCondition = buildFeedFilter(feedIdsArray);
  const runCondition = buildRunFilter(runIdsArray);

  // Pre-fetch the entity's identity claims so the entity-link UNION trims
  // unused namespaces. Search path benefits even more than the chronological
  // path because filtered_ids re-evaluates on every query variant attempt.
  const searchEntityScopes =
    entityId != null ? await fetchEntityIdentityScopes(sql, entityId) : [];

  // Slots $11-$13 are the agent, client, and exact MCP-conversation filters —
  // they bump orgScope to $14. Keep this in step with buildStandardParams: the two
  // param lists are positional mirrors, so an added slot shifts BOTH.
  const orgScope = buildOrgScopeWhere({
    organization_id: options.organization_id,
    baseParamIndex: 14,
  });
  // Exclude-automation param slot sits immediately after orgScope so its $N index
  // is stable regardless of whether an embedding param follows.
  const excludeParamIdx = 14 + orgScope.params.length;
  const excludeClause = buildExcludeAutomationClause(
    options.exclude_automation_id,
    excludeParamIdx
  );
  // Same positional discipline as the exclude slot above: this clause claims
  // the next index, and everything after it shifts by its param count.
  const producedParamIdx = excludeParamIdx + excludeClause.params.length;
  const producedClause = buildProducedByAutomationClause(
    options.produced_by_automation_id,
    producedParamIdx
  );
  const analyzedParamIdx = producedParamIdx + producedClause.params.length;
  const analyzedClause = buildAnalyzedByAutomationClause(
    options.analyzed_by_automation_id,
    analyzedParamIdx
  );
  // Connection-visibility predicate. Same helper used by every other
  // get_content branch, so authed/unauthed/private/system-event semantics
  // are guaranteed identical across the search/text-query path and the
  // chronological list path.
  const visibilityParamIdx = analyzedParamIdx + analyzedClause.params.length;
  const visibilityClause = buildConnectionVisibilityClause({
    organizationId: options.visibility_scope?.organizationId,
    userId: options.visibility_scope?.userId ?? null,
    personalMemoryPrincipal: options.visibility_scope?.personalMemoryPrincipal ?? null,
    excludeWorkspaceAudit: options.exclude_workspace_audit,
    baseParamIndex: visibilityParamIdx,
  });
  const entityTypesParamIdx = visibilityParamIdx + visibilityClause.params.length;
  const entityTypesClause = buildEntityTypesFilterClause({
    entity_types: options.entity_types,
    entity_id: entityId,
    organization_id: options.organization_id,
    baseParamIndex: entityTypesParamIdx,
  });
  const entityLinkParamIdx = entityTypesParamIdx + entityTypesClause.params.length;
  // Build entity-link UNION (alias `f` for filtered_ids; alias `p` for thread
  // walk). Params slot after visibility, before vector/min_similarity.
  let searchEntityLinkSql: string;
  let searchEntityLinkSqlForP: string | undefined;
  let searchEntityLinkParams: string[] = [];
  if (entityId != null) {
    const validatedId = validateNumericId(entityId, 'entity_id');
    const link = buildEntityLinkUnion({
      entityIdLiteral: validatedId,
      scopes: searchEntityScopes,
      alias: 'f',
      baseParamIndex: entityLinkParamIdx,
      ownerOrganizationId: options.organization_id,
    });
    searchEntityLinkSql = link.sql;
    searchEntityLinkParams = link.params;
    searchEntityLinkSqlForP = buildEntityLinkUnion({
      entityIdLiteral: validatedId,
      scopes: searchEntityScopes,
      alias: 'p',
      baseParamIndex: entityLinkParamIdx,
      ownerOrganizationId: options.organization_id,
    }).sql;
  } else {
    // Org-wide path keeps the legacy 7-branch UNION; outer NULL check
    // short-circuits when entity_id is absent.
    searchEntityLinkSql = entityLinkMatchSql('$2::bigint');
  }
  const resourceClause = buildEventResourceFilterClause(options, entityLinkParamIdx + searchEntityLinkParams.length);
  const classificationParamIdx = entityLinkParamIdx + searchEntityLinkParams.length + resourceClause.params.length;
  let classificationClause: { sql: string; params: unknown[] } = { sql: '', params: [] };
  const classificationFilters = options.classification_filters ?? [];
  if (classificationFilters.length > 0) {
    const filtersBySlug = groupClassificationFilters(classificationFilters);
    const classifierIds = await resolveClassifierIds(sql, filtersBySlug, {
      organizationId: options.organization_id,
      entityId,
    });
    const exists = buildClassificationExistsClauses(
      filtersBySlug,
      classifierIds,
      options.classification_source,
      classificationParamIdx
    );
    if (!exists) {
      return emptyListResponse({ limit, effectiveOffset, useDateFeed, cursor, includeTotal });
    }
    classificationClause = {
      sql: exists.clauses.map((clause) => `AND ${clause}`).join('\n          '),
      params: exists.params,
    };
  } else if (options.classification_source) {
    const sourceOnly = buildSourceOnlyExistsClause(
      options.classification_source,
      classificationParamIdx
    );
    classificationClause = { sql: `AND ${sourceOnly.clause}`, params: sourceOnly.params };
  }
  // The caller's read policy binds before the ranked tsquery so the substring
  // candidate read, which takes the params below baseParamIdx, carries it too.
  const readPolicyParamIdx = classificationParamIdx + classificationClause.params.length;
  const readPolicyClause = buildEventReadPolicyClause(options.read_restrictions, readPolicyParamIdx);
  const baseParamIdx = readPolicyParamIdx + readPolicyClause.params.length;
  // The query's ranked words, always bound (NULL when it has none).
  const queryTsquery = `to_tsquery('english', $${baseParamIdx}::text)`;
  const vectorParamIdx = hasEmbedding ? baseParamIdx + 1 : null;
  // Bind min_similarity as a numeric parameter after the vector slot (when
  // present) so a hostile float can't break out of the comparison expression.
  const minSimilarityParamIdx = baseParamIdx + 1 + (hasEmbedding ? 1 : 0);

  // As in buildStandardWhereSql, allow semi-joins while keeping the entity
  // parameter typed even when the link predicate inlines its id.
  const entityFilterSQL = entityId != null
    ? `${searchEntityLinkSql} AND ($2::bigint IS NOT NULL)`
    : `($2::bigint IS NULL OR ${searchEntityLinkSql})`;
  // Search filters occurrence time, never storage time. A bound excludes
  // undated rows, so on a dated row the indexed expression equals occurred_at
  // and both forms below select the same rows.
  const rowWindowSql = `AND ($4::timestamptz IS NULL OR f.occurred_at >= $4::timestamptz)
          AND ($5::timestamptz IS NULL OR f.occurred_at <= $5::timestamptz)`;
  // A statement that must read the window uses the date index's expression.
  const windowSql = entityId == null && orgScope.sql && (sinceDate || untilDate)
    ? effectiveWindowSql('$4', '$5')
    : rowWindowSql;
  const filtersSql = (window: string) => `${entityFilterSQL}
          AND ${connectionCondition}
          AND ${feedCondition}
          AND ${runCondition}
          AND ($3::text IS NULL OR f.connector_key = $3::text)
          ${window}
          AND ($6::int IS NULL OR iwf.run_id = $6::int)
          AND ($7::numeric IS NULL OR f.score >= $7::numeric)
          AND ($8::numeric IS NULL OR f.score <= $8::numeric)
          AND ($9::text[] IS NULL OR ${buildSemanticTypeFilterSql('f', '$9')})
          AND ($10::text IS NULL OR f.interaction_status = $10::text)
          AND ($11::text IS NULL OR f.metadata->>'agent_id' = $11::text)
          AND ($12::text[] IS NULL OR f.client_id = ANY($12::text[]))
          AND ($13::text[] IS NULL OR ${mcpActivityFilterSql('f', '$13')})
          ${excludeClause.sql}
          ${producedClause.sql}
          ${analyzedClause.sql}
          ${visibilityClause.sql}
          ${options.exclude_operational_trail ? `AND ${operationalTrailExclusionSql('f')}` : ''}
          ${
            // Internal-ops discovery filter (see the option's doc). An
            // explicit semantic_type filter ($9) wins over it: a caller asking
            // for 'audit' rows is reading the ops trail on purpose.
            options.exclude_internal_ops && !options.semantic_type
              ? `AND ${INTERNAL_OPS_EXCLUSION_SQL}`
              : ''
          }
          ${
            // Run bookkeeping (cards, notifications, receipts, change log):
            // same discovery-filter semantics, $9 lifts it.
            options.exclude_recall_bookkeeping && !options.semantic_type
              ? `AND ${RECALL_BOOKKEEPING_EXCLUSION_SQL}`
              : ''
          }
          ${classificationClause.sql}
          ${resourceClause.sql}
          ${orgScope.sql}${entityTypesClause.sql}${readPolicyClause.sql}`;
  const standardFiltersSQL = filtersSql(windowSql);
  // Recall reads its candidates through their own indexes and keys. There the
  // window only filters rows. PostgreSQL ignores a partial index's expression
  // statistics, so it estimates any window on that expression at 0.5% of the
  // rows. Given the indexed form, it read a 90-day window of 2.25M rows to
  // check a few hundred candidates.
  const candidateFiltersSQL = filtersSql(rowWindowSql);

  const textDocumentExpr = buildSearchDocumentExpr('f');
  // A query past SUBSTRING_QUERY_MAX_CHARS has no substring arm: no row holds
  // it verbatim, and the trigram scan reads every trigram's matches to say so.
  // Escape user text before adding the surrounding wildcards. Use ! as the
  // escape character so backslashes in the query are also literal.
  const substringMatchFor = (alias: string) =>
    trimmedQuery.length <= SUBSTRING_QUERY_MAX_CHARS
      ? literalMatch(alias, '$1')
      : 'false';
  // Guard ILIKE/tsquery on non-empty $1 so an embedding-only call (trimmedQuery='')
  // doesn't degenerate to ILIKE '%%' (matches everything) — we want the vector
  // branch to be the sole filter in that case.
  const substringMatchExpr = hasEmbedding ? 'text_match.substring_match' : substringMatchFor('f');
  const textMatchExpr = `(LENGTH($1) > 0 AND (${substringMatchExpr} OR COALESCE(${textDocumentExpr} @@ ${queryTsquery}, false)))`;
  const vecParam = vectorParamIdx ? `$${vectorParamIdx}::vector` : 'NULL::vector';
  const minSimilarityParam = `$${minSimilarityParamIdx}::numeric`;
  // Vector-space integrity: only compare against rows stamped with the EXACT
  // model the query vector above was produced under. A NULL stamp (legacy row
  // written before stamping) is NOT comparable — its true model is unknown, so
  // comparing it against the query vector could mix incompatible spaces. Such
  // rows are excluded from vector ranking until the backfill restamps them (see
  // trigger-embed-backfill, which treats NULL as stale). Inlined as a validated
  // literal (`<alias>` substituted per CTE).
  const modelLiteral = embeddingModelSqlLiteral(embeddingModel);
  const modelScopeFor = (alias: string) => `${alias}.embedding_model = ${modelLiteral}`;
  // A lateral aggregate computes the best chunk once per scoped event. A
  // scalar subquery in both WHERE and SELECT produces two independent scans.
  // Reuse the substring predicate too: hybrid search otherwise decompresses
  // and scans the same payload once for matching and again for ranking.
  // OFFSET 0 keeps that cheap lateral projection from being flattened back
  // into its consumers. Text-only searches keep their indexable predicate.
  const chunkScoreJoin = `
        CROSS JOIN LATERAL (
          SELECT MAX(1 - (emb.embedding <=> ${vecParam})) AS best_sim
          FROM event_embeddings emb
          WHERE emb.event_id = f.id AND ${modelScopeFor('emb')}
        ) chunk_score`;
  const scoringJoins = hasEmbedding ? `${chunkScoreJoin}
        CROSS JOIN LATERAL (
          SELECT (LENGTH($1) > 0 AND ${substringMatchFor('f')}) AS substring_match
          OFFSET 0
        ) text_match` : '';
  const bestSimSelect = hasEmbedding ? 'chunk_score.best_sim' : 'NULL';
  // A captured query is searchable history. Reserve the phrase bonus for
  // explicit source reads of that history. Keep the lookup predicate intact.
  const phraseCredit = options.semantic_type || options.platform || connectionIdsArray || feedIdsArray ||
    options.exclude_recall_bookkeeping ? 'true' : `${capturedInputSql} IS NOT TRUE`;
  const substringMatchSelect = `(${substringMatchExpr} AND ${phraseCredit})`;
  const matchCondition = hasEmbedding
    ? `(${textMatchExpr} OR ${bestSimSelect} >= ${minSimilarityParam})`
    : textMatchExpr;

  const searchWhereSQL = `${matchCondition}
          AND ${standardFiltersSQL}`;

  // Text relevance in [0, 1]: the row's keyword rank (`keywordRankCtes`), and
  // at least half for a row that holds the whole query verbatim.
  // Discount repeated matches in long documents, with or without a query
  // embedding. Use the same length adjustment before the full-text candidate
  // cap so focused matches reach this ranking.
  const lengthNormalization = 1; // Divide by 1 + log(document length).
  const textRankExpr = `
    (CASE WHEN LENGTH($1) > 0 AND fi.substring_match THEN 0.5 + 0.5 * fi.keyword_rank ELSE fi.keyword_rank END)
  `;
  // ts_rank divides an OR by its operands, so a word with several spellings
  // ranks by its best one, as a word with a single spelling does. The spelling
  // typed comes first and wins a tie: `ılık` and `ilik` share the capitals `ILIK`,
  // so either one also matches the other.
  // Words stored without their accents (weight D) would count toward the length of
  // the document, so they are left out unless only they match.
  const wordRank = (weights: string) => {
    const rank = (query: string) => `CASE WHEN written.words @@ ${query}
              THEN ts_rank(${weights}written.words, ${query}, ${lengthNormalization})
              ELSE ts_rank(${weights}src.search_tsv, ${query}, ${lengthNormalization}) END`;
    return `CASE cardinality(qw.spellings)
              WHEN 1 THEN ${rank('qw.query')}
              ELSE (SELECT MAX((${rank('spelling')}) * CASE place WHEN 1 THEN 1 ELSE 0.999999 END)
                FROM unnest(qw.spellings) WITH ORDINALITY typed_first(spelling, place))
            END`;
  };
  // Keyword rank of every row in `source`, in [0, 1), as `target.keyword_rank`.
  // Each query word adds its rank in the row, weighted by how few rows hold
  // the word next to the query's rarest word: a name or a number most rows
  // lack counts in full, a word most of them share for little. The sum is
  // bounded with sum / (sum + KEYWORD_RANK_HALF). Scale the title advantage
  // by distinct terms matched, down to half credit. Never fall below the
  // score with title (A) weighted like body (B): separate messages can each
  // supply one part of an answer. PostgreSQL orders the weights D,C,B,A.
  // The word weights are counted on at most KEYWORD_STATISTICS_ROWS rows spread
  // over the id space, which keeps that pass constant while every row is still
  // ranked. OFFSET 0 keeps each subquery from being flattened into its
  // consumer, where the count and the rank would run once per reference.
  const keywordRankCtes = (source: string, target: string) => `keyword_statistics AS MATERIALIZED (
        SELECT src.search_tsv
        FROM ${source} src
        ORDER BY (src.id % 997), src.id
        LIMIT ${KEYWORD_STATISTICS_ROWS}
      ),
      query_words AS MATERIALIZED (
        SELECT word.query, word.spellings, (word.rarity / MAX(word.rarity) OVER ())::float8 AS weight
        FROM (
          SELECT lexeme.query, lexeme.spellings,
            LN(1 + (rows.total - lexeme.matches + 0.5) / (lexeme.matches + 0.5)) AS rarity
          FROM (
            SELECT l.query, l.spellings,
              (SELECT COUNT(*) FROM keyword_statistics ks WHERE ks.search_tsv @@ l.query) AS matches
            FROM (
              -- One query word per entry of tsqueryTokens: its spellings are
              -- alternatives, so a row holding any of them matched the word.
              SELECT DISTINCT word_query.query, word_query.spellings
              FROM string_to_table(COALESCE($${baseParamIdx}::text, ''), ' | ') AS word
              CROSS JOIN LATERAL (
                SELECT string_agg(quote_literal(lexeme), ' | ')::tsquery AS query,
                  array_agg(quote_literal(lexeme)::tsquery ORDER BY positions[1], lexeme) AS spellings
                FROM unnest(to_tsvector('english', word)) AS spelling(lexeme, positions, weights)
              ) word_query
              WHERE word_query.query IS NOT NULL
            ) l
            OFFSET 0
          ) lexeme
          CROSS JOIN (SELECT COUNT(*) AS total FROM keyword_statistics) rows
        ) word
      ),
      ${target} AS (
        SELECT ranked.*,
          COALESCE(GREATEST(
            ranked.body_weight_score / (ranked.body_weight_score + ${KEYWORD_RANK_HALF}),
            ranked.keyword_score / (ranked.keyword_score + ${KEYWORD_RANK_HALF})
              * (0.5 + 0.5 * ranked.term_coverage)
          ), 0) AS keyword_rank
        FROM (
          SELECT src.*, terms.keyword_score, terms.body_weight_score, terms.term_coverage
          FROM ${source} src
          CROSS JOIN LATERAL (
            SELECT ts_filter(src.search_tsv, '{A,B}'::"char"[]) AS words OFFSET 0
          ) written
          CROSS JOIN LATERAL (
            SELECT SUM(qw.weight * ${wordRank('')}) AS keyword_score,
              SUM(qw.weight * ${wordRank(`'{0.1,0.2,0.4,0.4}', `)}) AS body_weight_score,
              COUNT(*)::float8 / (SELECT NULLIF(COUNT(*), 0) FROM query_words) AS term_coverage
            FROM query_words qw
            WHERE src.search_tsv @@ qw.query
          ) terms
          OFFSET 0
        ) ranked
      )`;
  let similarityExpr: string;
  let combinedScoreExpr: string;
  let searchExtraColumns: string;
  let orderByExpr: string;
  let resultSetOrderBy: string;

  // Tiebreaker for score-sorted branches: (id % 997) spreads near-tied rows pseudo-uniformly
  // across the ID space so that near-duplicate content (e.g. LoCoMo conversation sessions) does
  // not collapse onto the most-recent cluster via the occurred_at/id fallback. The final
  // occurred_at/id tiebreaker stays for full determinism when hashes also collide — keyed on the
  // effective time so a NULL-source-timestamp row ranks by its record time.
  const outerScoreTiebreaker =
    '(f.id % 997) ASC, COALESCE(f.occurred_at, f.created_at) DESC, f.id DESC';
  const innerScoreTiebreaker =
    '(fi.id % 997) ASC, COALESCE(fi.occurred_at, fi.created_at) DESC, fi.id DESC';

  if (hasEmbedding) {
    // Clamp to [0, 1] so callers can't accidentally invert the weighting.
    const vectorWeight = Math.max(0, Math.min(1, options.vector_weight ?? 0.3));
    const textWeight = 1 - vectorWeight;
    if (process.env.LOBU_DEBUG_SEARCH === '1') {
      logger.info(
        { vector_weight: vectorWeight, text_weight: textWeight, q: queryText.slice(0, 40) },
        '[content-search] weights'
      );
    }
    // Same model scope as matchCondition: a row whose stamp differs from the
    // configured model contributes no vector similarity, so stale-model rows can
    // never rank via an incompatible <=> comparison.
    // filtered_ids precomputes the best-chunk similarity per event as best_sim
    // (NULL when no comparable chunk), so scoring reads that column instead of a
    // per-row <=> against a single view embedding that no longer exists.
    // A row without a comparable chunk scores similarity 0 inside the same
    // weighted sum, avoiding an unweighted text bonus for missing embeddings.
    similarityExpr = `fi.best_sim`;
    combinedScoreExpr = savedLiftSql(
      `(${textRankExpr}) * ${textWeight} + COALESCE(fi.best_sim, 0) * ${vectorWeight}`
    );
    searchExtraColumns =
      'rs.text_rank, rs.similarity, rs.combined_score, rs.total_count, rs.cursor_fetched_count';
    orderByExpr = preferChronologicalOrdering
      ? buildOrderByClause('date', options.sort_order, 'rs', 'final_select')
      : `rs.combined_score DESC, ${outerScoreTiebreaker}`;
    resultSetOrderBy = preferChronologicalOrdering
      ? buildOrderByClause('date', options.sort_order, 'fi', 'result_set')
      : `${combinedScoreExpr} DESC, ${innerScoreTiebreaker}`;
  } else {
    similarityExpr = 'NULL';
    combinedScoreExpr = savedLiftSql(textRankExpr);
    searchExtraColumns =
      'rs.text_rank, NULL as similarity, rs.combined_score, rs.total_count, rs.cursor_fetched_count';
    orderByExpr = preferChronologicalOrdering
      ? buildOrderByClause('date', options.sort_order, 'rs', 'final_select')
      : `rs.combined_score DESC, ${outerScoreTiebreaker}`;
    resultSetOrderBy = preferChronologicalOrdering
      ? buildOrderByClause('date', options.sort_order, 'fi', 'result_set')
      : `${combinedScoreExpr} DESC, ${innerScoreTiebreaker}`;
  }

  const keepEmptyPageTotal = includeTotal && !useDateFeed;
  const searchFinalSelect = buildFinalSelect({
    keepEmptyPageTotal,
    withClassifications: !!needClassifications,
    extraColumns: searchExtraColumns + (options.include_recall_snippet
      ? `, ${recallSnippetSql(`$${baseParamIdx}`)} AS recall_snippet`
      : ''),
    orderBy: orderByExpr,
  });

  const searchThreadCteSql = buildThreadMetaCteSql(
    '$2',
    readPolicyClause.predicate,
    searchEntityLinkSqlForP,
    options.exclude_operational_trail
  );
  const latestClassificationsCteSql = buildLatestClassificationsCteSql();
  const ctes = needClassifications
    ? `${searchThreadCteSql},\n      ${latestClassificationsCteSql}`
    : searchThreadCteSql;

  // The ranked tsquery sits at baseParamIdx. When hasEmbedding, two params
  // (vector + min_similarity) follow it; otherwise the cursor params come next.
  const cursorBaseParamIdx = baseParamIdx + 1 + (hasEmbedding ? 2 : 0);
  const cursorClause = buildDateCursorClause(
    cursor,
    'COALESCE(fi.occurred_at, fi.created_at)',
    'fi.id',
    cursorBaseParamIdx
  );
  const limitParamIdx = cursorBaseParamIdx + cursorClause.params.length;
  const offsetParamIdx = limitParamIdx + 1;
  const validatedLimit = validateNumericId(limit, 'limit');

  // ── Recall-only index-driven candidate path ──────────────────────────────
  // (`useCandidatePath`, decided above.)
  let searchCandidatesCteSql = '';
  let substringCandidateSql: string | undefined;
  const filterJoins = `LEFT JOIN connections c ON c.id = f.connection_id
          LEFT JOIN automation_run_events iwf
            ON iwf.event_id = f.id
            AND ($6::int IS NOT NULL)
            AND iwf.run_id = $6::int`;
  // Count a bounded eligibility window, not workspace history or a planner
  // estimate. Use primary keys for small scopes.
  // This decides how to read candidates, never how many exact matches to keep.
  const vectorScopeCtes = (columns: string) => `vector_scope AS MATERIALIZED (
        SELECT ${columns}
        FROM current_event_records f
        ${filterJoins}
        WHERE ${standardFiltersSQL}
        LIMIT ${EXACT_RECALL_SCOPE_LIMIT + 1}
      ),
      vector_scope_size AS MATERIALIZED (
        SELECT COUNT(*) AS size FROM vector_scope
      )`;
  if (useCandidatePath) {
    // Optional keyword and substring inputs follow the offset parameter.
    // (useDateFeed is false here, so there is no cursor block before it).
    const tsqueryParamIdx = offsetParamIdx + 1;
    const windowed = sinceDate != null || untilDate != null;
    const branches: string[] = [];
    branches.push(`SELECT scoped.id FROM vector_scope scoped
          CROSS JOIN LATERAL (
            SELECT MIN(emb.embedding <=> ${vecParam}) AS dist
            FROM event_embeddings emb
            WHERE emb.event_id = scoped.id AND ${modelScopeFor('emb')}
          ) nearest
          WHERE (SELECT size FROM vector_scope_size) <= ${EXACT_RECALL_SCOPE_LIMIT}
            AND (1 - nearest.dist) >= ${minSimilarityParam}
          ORDER BY nearest.dist
          LIMIT ${CANDIDATE_VECTOR_LIMIT}`);
    // ivfflat ANN — the only shape that index serves. Multi-vector: the ANN now
    // ranks CHUNK rows, so over-fetch chunks then collapse to distinct events by
    // their best (nearest) chunk, so N chunks of one event can't crowd the
    // candidate set down to a handful of distinct events. The inner ORDER BY
    // ... LIMIT is the index-served part; the outer GROUP BY runs over the small
    // over-fetched set. Visibility and model filters stay before that LIMIT.
    // Apply the similarity floor after it: distances are increasing, so every
    // qualifying row precedes every rejected row. Filtering first makes the
    // index exhaust its probes trying to fill the cap when too few rows qualify,
    // including heap/vector reads for unrelated workspace candidates.
    // Keep the visibility/anti-join predicates in a parameterized event lookup.
    // Flattening them into the ANN join can make the planner scan and sort all
    // scoped embeddings instead of walking the distance index. OFFSET 0 keeps
    // this lookup keyed by each index candidate without moving filters past LIMIT.
    const annBranch = (gate: string, visibleJoin: string, visibleFilter = '') => `SELECT id FROM (
            SELECT emb.event_id AS id, (emb.embedding <=> ${vecParam}) AS dist
            FROM event_embeddings emb${visibleJoin}
            WHERE ${gate}
              AND ${modelScopeFor('emb')}${visibleFilter}
            ORDER BY emb.embedding <=> ${vecParam}
            LIMIT ${CANDIDATE_VECTOR_LIMIT * 3}
          ) ann
          WHERE (1 - dist) >= ${minSimilarityParam}
          GROUP BY id
          ORDER BY MIN(dist)
          LIMIT ${CANDIDATE_VECTOR_LIMIT}`;
    const visibleEventJoin = `
            JOIN LATERAL (
              SELECT f.id
              FROM current_event_records f
              ${filterJoins}
              WHERE f.id = emb.event_id AND ${candidateFiltersSQL}
              OFFSET 0
            ) visible_event ON true`;
    const aboveExactLimit = `(SELECT size FROM vector_scope_size) > ${EXACT_RECALL_SCOPE_LIMIT}`;
    if (windowed) {
      // window_scope applies the event lookup's filters, with the window
      // spelled for its index; both spellings select the same rows. So
      // checking candidates against its ids keeps the index order and the
      // same first visible candidates. IS TRUE keeps the check a filter on
      // the index scan rather than a join the planner may reorder.
      branches.push(annBranch(
        `${aboveExactLimit}
              AND (SELECT size FROM window_scope_size) <= ${WINDOW_RECALL_SCOPE_LIMIT}`,
        '',
        `
              AND (emb.event_id IN (SELECT id FROM window_scope)) IS TRUE`
      ));
      branches.push(annBranch(
        `(SELECT size FROM window_scope_size) > ${WINDOW_RECALL_SCOPE_LIMIT}`,
        visibleEventJoin
      ));
    } else {
      branches.push(annBranch(aboveExactLimit, visibleEventJoin));
    }
    if (hasTextCandidates) {
      // A text arm reads its matches from one of two sources, chosen by the
      // scope's size like the vector branches above. A scope within the limit
      // holds every eligible row, so its rows, fetched by key, are the rows
      // the arm's index would find, and no organization-wide matches are read.
      // A larger scope uses the index: both indexed columns are projected
      // directly by the live view. Read it once so the planner can combine
      // text, workspace and live predicates on the same events scan instead
      // of joining events to itself.
      // The size test sits above each source, so the source it rejects never
      // starts, and each source keeps the plan it would have on its own.
      const indexSource = (columns: string, matchSql: string, tail: string, rows = 'current_event_records') => `SELECT ${columns}
            FROM ${rows} f
            ${filterJoins}
            WHERE ${matchSql}
              AND ${candidateFiltersSQL}${tail}`;
      const textSources = (columns: string, matchSql: string, tail = '') => `(SELECT * FROM (
            SELECT ${columns}
            FROM vector_scope scoped
            CROSS JOIN LATERAL (
              SELECT f.* FROM current_event_records f WHERE f.id = scoped.id OFFSET 0
            ) f
            WHERE ${matchSql}${tail}
            OFFSET 0
          ) hits WHERE (SELECT size FROM vector_scope_size) <= ${EXACT_RECALL_SCOPE_LIMIT})
          UNION ALL
          (SELECT * FROM (
            ${indexSource(columns, matchSql, tail)}
            OFFSET 0
          ) hits WHERE (SELECT size FROM vector_scope_size) > ${EXACT_RECALL_SCOPE_LIMIT})`;
      const candidateTail = (orderSql: string) => `
            ORDER BY ${orderSql}
            LIMIT ${CANDIDATE_VECTOR_LIMIT}`;
      const textCandidates = (idSql: string, matchSql: string, orderSql: string) =>
        textSources(`${idSql} AS id`, matchSql, candidateTail(orderSql));
      // fulltext GIN — `@@` is index-served. Rank the STORED search_tsv before
      // the cap so the strongest matches survive CANDIDATE_VECTOR_LIMIT; this
      // costs a top-N sort over every FTS-matching row, which is why the
      // searched words are first cut to the match budget. Words too common for
      // that budget leave no fulltext arm at all.
      if (mixSaved) {
        // Share the GIN scan and the expensive rank calculation. Keep this
        // spool narrow: neither bodies nor vectors belong in the match set.
        const tsq = `to_tsquery('english', $${tsqueryParamIdx})`;
        branches.push(`WITH lexical_hits AS MATERIALIZED (
            ${textSources(
              `f.id, ${SAVED_KNOWLEDGE_SQL} AS saved,
              ts_rank_cd(f.search_tsv, ${tsq}, ${lengthNormalization}) AS relevance`,
              `f.search_tsv @@ ${tsq}`
            )}
          )
          (SELECT id FROM lexical_hits ORDER BY relevance DESC, id DESC LIMIT ${CANDIDATE_VECTOR_LIMIT})
          UNION ALL
          (SELECT id FROM lexical_hits WHERE saved ORDER BY relevance DESC, id DESC LIMIT ${SAVED_CANDIDATE_LIMIT})`);
      } else if (fulltextTsquery !== null) {
        branches.push(textCandidates(
          'f.id',
          `f.search_tsv @@ to_tsquery('english', $${tsqueryParamIdx})`,
          `ts_rank_cd(f.search_tsv, to_tsquery('english', $${tsqueryParamIdx}), ${lengthNormalization}) DESC, f.id + 0 DESC`
        ));
      }
      // trigram GIN — preserves the payload substring match (exact strings, ids).
      // Sort the equivalent id expression so LIMIT cannot favor a backwards
      // primary-key scan through unrelated history. The explicit sort permits
      // filtered bitmap/index access before the same newest-id candidate cap.
      if (hasSubstringCandidates) {
        // Keep bigint identifiers exact as they round-trip through the JS client.
        const match = phraseMatch(queryTsqueries.phraseWords ? `$${baseParamIdx}` : undefined);
        // This statement has to measure the scope itself. Only a time window
        // keeps a large workspace's scope within the limit. Without one, a
        // scope that fits means a small workspace, where the index source
        // reads little and measuring would cost more than it saves.
        substringCandidateSql = windowed
          ? `WITH ${vectorScopeCtes('f.id')}
          ${textCandidates('f.id::text', match, 'f.id + 0 DESC')}`
          : indexSource('f.id::text AS id', match, candidateTail('f.id + 0 DESC'));
        // OFFSET 0 keeps the text from being checked in rows the caller cannot
        // see, which costs far more than the filters that drop them.
        const newestHits = (idSql: string, window = '', newestFirst = 'f.id', rows = NEWEST_ROWS) => `
            SELECT ${idSql} FROM (${indexSource('f.id, f.payload_text', 'TRUE', ' ORDER BY f.id DESC OFFSET 0', `(
              SELECT f.* FROM current_event_records f WHERE TRUE ${orgScope.sql} ${window}
              ORDER BY ${newestFirst} DESC LIMIT ${rows}
            )`)}) f
            WHERE ${match}
            ORDER BY f.id DESC
            LIMIT ${CANDIDATE_VECTOR_LIMIT}`;
        if (noTrigrams && windowed) {
          // The lookup above would read the whole workspace, not just the window.
          substringCandidateSql = newestHits(
            'f.id::text', windowSql, EFFECTIVE_AT_SQL, skipsOlderRows ? NEWEST_ROWS : WHOLE_READ_ROWS
          );
        } else if (skipsOlderRows) {
          // The word index and the vectors still search the workspace whole.
          substringCandidateSql = newestHits('f.id::text');
        } else if (queryTsqueries.commonWord && !windowed) {
          // The newest rows holding the word are the arm's answer once they reach
          // its cap. Otherwise the index lookup runs as it does for any query. A
          // time window can hold older rows only, so it always uses the lookup.
          substringCandidateSql = `WITH newest AS MATERIALIZED (${newestHits('f.id')}
          )
          SELECT id::text FROM newest WHERE (SELECT COUNT(*) FROM newest) = ${CANDIDATE_VECTOR_LIMIT}
          UNION ALL
          SELECT id FROM (${substringCandidateSql}) hits
          WHERE (SELECT COUNT(*) FROM newest) < ${CANDIDATE_VECTOR_LIMIT}`;
        }
        const substringParamIdx = tsqueryParamIdx + (fulltextTsquery === null ? 0 : 1);
        branches.push(`SELECT unnest($${substringParamIdx}::bigint[]) AS id`);
      }
    }
    // Each branch has its own ORDER BY/LIMIT and must therefore be
    // parenthesized for the UNION to parse. `UNION` (not UNION ALL) dedupes
    // ids that several sources surface — cheap over ≤200 rows per branch.
    // vector_scope is the first rows of window_scope. A scope the exact branch
    // takes ends within them, so its size check reads nothing further.
    const scopeCtes = windowed
      ? `window_scope AS MATERIALIZED (
        SELECT f.id
        FROM current_event_records f
        ${filterJoins}
        WHERE ${standardFiltersSQL}
        LIMIT ${WINDOW_RECALL_SCOPE_LIMIT + 1}
      ),
      window_scope_size AS MATERIALIZED (
        SELECT COUNT(*) AS size FROM window_scope
      ),
      vector_scope AS MATERIALIZED (
        SELECT id FROM window_scope LIMIT ${EXACT_RECALL_SCOPE_LIMIT + 1}
      ),
      vector_scope_size AS MATERIALIZED (
        SELECT COUNT(*) AS size FROM vector_scope
      )`
      : vectorScopeCtes('f.id');
    searchCandidatesCteSql = `${scopeCtes},
      search_candidates AS (
        ${branches.map((b) => `(${b})`).join('\n        UNION\n        ')}
      ),
      `;
  }

  const filteredIdsSelect = (whereSql: string, candidateJoin = '') => `SELECT f.id, f.score, f.occurred_at, f.created_at, f.title, f.payload_text, ${bestSimSelect} AS best_sim, ${substringMatchSelect} AS substring_match, f.search_tsv, ${SAVED_KNOWLEDGE_SQL} AS saved${collapseIdentical ? ', f.source_url' : ''}
        FROM current_event_records f
        ${candidateJoin}
        ${scoringJoins}
        ${filterJoins}
        WHERE ${whereSql}`;
  // A score search ranks every matched row, so each one gets a keyword rank.
  const matchedIdsCteSql = `matched_ids AS (
        ${
          useCandidatePath
            ? filteredIdsSelect(candidateFiltersSQL, 'JOIN search_candidates sc ON sc.id = f.id')
            : filteredIdsSelect(searchWhereSQL)
        }
      )`;
  const nonDateFilteredIdsCteSql = `${matchedIdsCteSql},
      ${keywordRankCtes('matched_ids', 'filtered_ids')}`;

  // A score search or an opted-out caller skips the exact count; the column
  // stays (NULL) so the final select's shape does not depend on the option.
  const fullCountCteSql = includeTotal
    ? `full_count AS (
        SELECT COUNT(*) as total_count FROM ${useDateFeed ? 'filtered_ids' : 'matched_ids'}
      )`
    : `full_count AS (
        SELECT NULL::bigint as total_count
      )`;
  // Without a total, an offset page learns it is not the last one from a
  // one-row overfetch: result_probe takes limit + 1 (bound below) and
  // result_set keeps the first `limit` under the same total order.
  const probeOrderBy = preferChronologicalOrdering
    ? buildOrderByClause('date', options.sort_order, 'rp', 'result_set')
    : `rp.combined_score DESC, (rp.id % 997) ASC, COALESCE(rp.occurred_at, rp.created_at) DESC, rp.id DESC`;
  // Bound the window before comparing content. A title alone does not prove
  // the content is the same, so a row without text collapses only onto rows
  // that also share its link; without a title or a link it stays separate.
  // The candidate union is already bounded below COLLAPSE_POOL_MAX. A
  // score-only cut here would discard the extra branch before diversification.
  const collapsePoolLimit = mixSaved
    ? COLLAPSE_POOL_MAX
    : Math.min(validatedLimit * COLLAPSE_POOL_FACTOR, COLLAPSE_POOL_MAX);
  const collapsedIdsCteSql = collapseIdentical
    ? `collapsed_ids AS (
        SELECT pool.id, pool.score, pool.occurred_at, pool.created_at, pool.title, pool.payload_text, pool.best_sim, pool.substring_match, pool.search_tsv, pool.keyword_rank, pool.saved
          ${mixSaved ? `, pool.pool_score, COALESCE(pool.saved, false) AND EXISTS (
            SELECT 1 FROM query_words qw WHERE pool.search_tsv @@ qw.query OFFSET 1
          ) AS multi_word_memory` : ''}
        FROM (
          SELECT ranked.*, ROW_NUMBER() OVER (
            PARTITION BY ranked.title, NULLIF(ranked.payload_text, ''),
              CASE
                WHEN LENGTH(ranked.payload_text) > 0 THEN NULL
                WHEN LENGTH(ranked.title) > 0 AND LENGTH(ranked.source_url) > 0 THEN ranked.source_url
                ELSE ranked.id::text
              END
            ORDER BY ranked.pool_score DESC, (ranked.id % 997) ASC, COALESCE(ranked.occurred_at, ranked.created_at) DESC, ranked.id DESC
          ) AS copy_rank
          FROM (
            SELECT fi.*, ${combinedScoreExpr} AS pool_score
            FROM filtered_ids fi
            ORDER BY ${resultSetOrderBy}
            LIMIT ${collapsePoolLimit}
          ) ranked
        ) pool
        WHERE pool.copy_rank = 1
      ),
      `
    : '';
  // Give the nth saved match that spans two distinct query lexemes a chance
  // just before general hit 2n. Never demote it below its own score position.
  // Odd priorities break ties without changing the score exposed to callers.
  const rankedSource = mixSaved ? `(
        SELECT fi.*, LEAST(
          2 * ROW_NUMBER() OVER relevance,
          CASE WHEN fi.multi_word_memory
            THEN 4 * COUNT(*) FILTER (WHERE fi.multi_word_memory) OVER relevance - 1 END
        ) AS priority
        FROM collapsed_ids fi
        WINDOW relevance AS (ORDER BY fi.pool_score DESC, ${innerScoreTiebreaker})
      )` : collapseIdentical ? 'collapsed_ids' : 'filtered_ids';
  const selectionOrder = mixSaved ? 'fi.priority' : resultSetOrderBy;
  // Outside the date feed, only an oldest-first chronological search counts.
  const nonDateResultSetSql = includeTotal
    ? `result_set AS (
        SELECT page.*, fc.total_count, NULL::bigint AS cursor_fetched_count
        FROM full_count fc
        LEFT JOIN (
          SELECT
            fi.id,
            ${textRankExpr} AS text_rank,
            ${similarityExpr} AS similarity,
            ${combinedScoreExpr} AS combined_score
          FROM ${rankedSource} fi
          ORDER BY ${selectionOrder}
          LIMIT $${limitParamIdx}
          OFFSET $${offsetParamIdx}
        ) page ON true
      )`
    : `result_probe AS (
        SELECT
          fi.id,
          fi.occurred_at,
          fi.created_at,
          ${textRankExpr} as text_rank,
          ${similarityExpr} as similarity,
          ${combinedScoreExpr} as combined_score
          ${mixSaved ? ', fi.priority' : ''}
        FROM ${rankedSource} fi
        ORDER BY ${selectionOrder}
        LIMIT $${limitParamIdx}
        OFFSET $${offsetParamIdx}
      ),
      result_set AS (
        SELECT
          rp.id,
          rp.text_rank,
          rp.similarity,
          rp.combined_score,
          NULL::bigint as total_count,
          (SELECT COUNT(*) FROM result_probe) as cursor_fetched_count
        FROM result_probe rp
        ORDER BY ${mixSaved ? 'rp.priority' : probeOrderBy}
        LIMIT ${validatedLimit}
      )`;

  // The date feed orders by time, so it ranks only the page it returns, and
  // weighs the query's words on that page.
  const querySQL = useDateFeed
    ? `
      WITH RECURSIVE filtered_ids AS (
        ${filteredIdsSelect(searchWhereSQL)}
      ),
      ${fullCountCteSql},
      page_ids AS (
        SELECT fi.*
        FROM filtered_ids fi
        WHERE 1=1 ${cursorClause.sql}
        ORDER BY ${buildDateCandidateOrderBy(cursor, 'fi')}
        LIMIT $${limitParamIdx}
      ),
      ${keywordRankCtes('page_ids', 'ranked_page')},
      candidate_set AS (
        SELECT
          fi.id,
          fi.occurred_at,
          fi.created_at,
          ${textRankExpr} as text_rank,
          ${similarityExpr} as similarity,
          ${combinedScoreExpr} as combined_score
        FROM ranked_page fi
      ),
      result_set AS (
        SELECT
          cs.id,
          cs.text_rank,
          cs.similarity,
          cs.combined_score,
          cs.created_at,
          (SELECT total_count FROM full_count) as total_count,
          (SELECT COUNT(*) FROM candidate_set) as cursor_fetched_count
        FROM candidate_set cs
        ORDER BY ${buildDateCandidateOrderBy(cursor, 'cs')}
        LIMIT ${validatedLimit}
      ),
      ${ctes}
      ${searchFinalSelect}`
    : `
      WITH RECURSIVE ${useCandidatePath ? searchCandidatesCteSql : ''}${nonDateFilteredIdsCteSql},
      ${fullCountCteSql},
      ${collapsedIdsCteSql}${nonDateResultSetSql},
      ${ctes}
      ${searchFinalSelect}`;

  const queryParams: unknown[] = [
    trimmedQuery,
    entityId ?? null,
    options.platform ?? null,
    sinceDate?.toISOString() ?? null,
    untilDate?.toISOString() ?? null,
    options.run_id ?? null,
    options.engagement_min ?? null,
    options.engagement_max ?? null,
    // Same Postgres `text[]` literal wrap as buildStandardParams — slot $9 in
    // the search template is `= ANY($9::text[])`.
    options.semantic_type
      ? pgTextArray(
          Array.isArray(options.semantic_type) ? options.semantic_type : [options.semantic_type]
        )
      : null,
    options.interaction_status ?? null,
    // Slot $11 — per-agent memory scope. See buildStandardParams for the
    // mirror call site.
    options.agent_id ?? null,
    // Slot $12 — per-OAuth-client scope. The conversation slot after it bumps
    // orgScope to $14 (set above).
    options.client_id
      ? pgTextArray(Array.isArray(options.client_id) ? options.client_id : [options.client_id])
      : null,
    // Slot $13 — exact MCP activity scope (`mcpActivityFilterSql`).
    options.mcp_activity ? mcpActivityScopeParam(options.mcp_activity) : null,
    ...orgScope.params,
    ...excludeClause.params,
    ...producedClause.params,
    ...analyzedClause.params,
    ...visibilityClause.params,
    ...entityTypesClause.params,
    ...searchEntityLinkParams,
    ...resourceClause.params,
    ...classificationClause.params,
    ...readPolicyClause.params,
    queryTsqueries.ranked,
    ...(hasEmbedding ? [toVectorLiteral(queryEmbedding!), minSimilarity] : []),
    ...cursorClause.params,
    ...(useDateFeed ? [fetchLimit] : [includeTotal ? limit : limit + 1, effectiveOffset]),
  ];
  if (fulltextTsquery !== null) queryParams.push(fulltextTsquery);
  let partialRecall = false;
  if (substringCandidateSql && recallSignal) {
    const words = queryTsqueries.phraseWords;
    // The shared lookup reads the trigram index too.
    let ids = noTrigrams ? undefined : await options.federatedPhrase?.candidates(
      sql, trimmedQuery, options.organization_id!, words, recallSignal
    );
    if (ids === undefined) {
      const substringParams = queryParams.slice(0, baseParamIdx - 1);
      if (words) substringParams.push(words);
      const rows = await readSubstringCandidates(
        sql, substringCandidateSql, substringParams, recallSignal, remainingRecallMs()
      );
      ids = rows?.map(row => row.id) ?? null;
    }
    // The arm keeps the newest matches, so once those fill its cap the older rows
    // could not have added one. A window reads by date, where they still could.
    partialRecall = ids === null || (skipsOlderRows &&
      (sinceDate != null || untilDate != null || ids.length < CANDIDATE_VECTOR_LIMIT));
    queryParams.push(pgTextArray(ids ?? []));
  }

  const rows: any[] = await read(querySQL, queryParams);
  const total = includeTotal ? parseInt(String(rows[0]?.total_count ?? '0'), 10) : null;
  // An offset beyond the last hit still returns the count from that same
  // snapshot. The null side of the left join is never a content record.
  const rawRows = keepEmptyPageTotal && rows[0]?.id == null ? [] : rows;
  const content = needClassifications
    ? deduplicateWithClassifications(rawRows)
    : (rawRows as any as ContentSearchResult[]);

  return {
    content,
    total,
    page: buildPageInfo({
      limit,
      offset: effectiveOffset,
      total,
      returnedCount: content.length,
      useDateFeed,
      cursor,
      fetchedCount: rawRows[0]?.cursor_fetched_count,
    }),
    ...(queryEmbeddingUnavailable && { query_embedding_unavailable: true }),
    ...(partialRecall && { partial_recall: true }),
  };
}
