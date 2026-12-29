/**
 * Full-text search helpers and recall query budgets.
 */

const STOPWORDS = [
  'what',
  'who',
  'where',
  'when',
  'which',
  'why',
  'how',
  'does',
  'did',
  'is',
  'are',
  'was',
  'were',
  'the',
  'a',
  'an',
  'of',
  'for',
  'to',
  'at',
  'on',
  'in',
  'after',
  'before',
  'now',
  'current',
  'latest',
  'approved',
  'made',
];
const STOPWORDS_SET = new Set(STOPWORDS);

/**
 * The spellings stored text or `events.search_tsv` can hold for a word.
 *
 * Clusters use the C locale, where ILIKE and the text-search parser fold ASCII
 * only: a document's `Договор`, `ÇÖZÜM` and `İşlem` are indexed with those
 * capitals, and a lowercased query word never equals them. An ASCII word has
 * one spelling. Any other word is searched as typed, lowercase, capitalized
 * and uppercase, in the default casing and in Turkish, which pairs i with İ
 * and ı with I. Each is searched with its accents as typed, composed and as
 * separate marks, which the parser keeps apart.
 *
 * Spellings that differ in ASCII case only are one spelling to Postgres.
 */
export function wordSpellings(word: string): string[] {
  const isAscii = Buffer.byteLength(word) === word.length;
  if (isAscii) return [word.toLowerCase()];
  // Outside Turkish `İ` lowercases to `i` plus a combining dot. Software that
  // lowercases text stores that; people write `i`.
  const spellings = [word, word.toLowerCase()];
  for (const locale of ['en', 'tr']) {
    const lower = word.toLocaleLowerCase(locale).replaceAll('i\u0307', 'i');
    const [initial = '', ...rest] = lower;
    spellings.push(lower);
    spellings.push(initial.toLocaleUpperCase(locale) + rest.join(''));
    spellings.push(lower.toLocaleUpperCase(locale));
  }
  return [
    ...new Set(
      spellings
        .flatMap((spelling) => [spelling, spelling.normalize('NFC'), spelling.normalize('NFD')])
        .map(foldAscii)
    ),
  ];
}

/** Lowercases ASCII letters only, as the text-search parser and ILIKE do. */
function foldAscii(text: string): string {
  return Array.from(text, (char) => (char <= '\x7f' ? char.toLowerCase() : char)).join('');
}

/**
 * The words of a free-text query (letters, marks and digits of any script,
 * stopwords removed), each as its `wordSpellings` joined with `|`. One entry is
 * one query word however many spellings it has, so the word limit, the match
 * budget and the ranking count it once. Words that share a spelling, such as
 * one word typed in two cases, are one entry. Joined with ` | ` the entries
 * form a tsquery string callers bind to `to_tsquery('english', $N)`. No
 * character kept inside a spelling is tsquery syntax.
 */
export function tsqueryTokens(queryText: string): string[] {
  const words = queryText
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((word) => word.length > 0 && !STOPWORDS_SET.has(word.toLowerCase()));
  const entries = new Set<Set<string>>();
  const entryBySpelling = new Map<string, Set<string>>();
  for (const word of words) {
    const spellings = wordSpellings(word);
    const known = new Set(spellings.flatMap((spelling) => entryBySpelling.get(spelling) ?? []));
    // The first entry keeps its place in the query and takes in the others.
    const [entry = new Set<string>(), ...others] = known;
    entries.add(entry);
    for (const other of others) entries.delete(other);
    for (const spelling of [...others.flatMap((other) => [...other]), ...spellings]) {
      entry.add(spelling);
      entryBySpelling.set(spelling, entry);
    }
  }
  return [...entries].map((entry) => [...entry].sort().join('|'));
}

/**
 * Most event rows the fulltext candidate arm may have to rank for one query.
 * The arm ranks EVERY row matching the OR of the query's words before keeping
 * its top N, so its cost is the sum of each word's matches: one word that is in
 * a fifth of a large workspace's events took the arm alone past the recall
 * timeout. On production a query cut to about 100k estimated matches ranked in
 * under two seconds, leaving the whole recall statement near half its budget.
 */
export const CANDIDATE_TEXT_MATCH_BUDGET = 100_000;

/**
 * Most distinct words a query is matched and ranked by. `ts_rank_cd` scores a
 * row by scanning the query's words against the row's positions, so its cost
 * per row grows faster than the query's length: pre-turn recall searches with
 * the whole prompt, and a 1,241-word event-turn prompt ranked about 54ms per
 * row, past the recall timeout on a few hundred rows. Longer queries keep their
 * rarest words, the ones that tell their matches apart.
 *
 * The cut narrows every search with a longer query, exact search included: a
 * row whose only fulltext match is a dropped word no longer matches, so exact
 * totals shrink too (the vector arm still matches it). Without
 * column statistics the first words are kept, and those can include words the
 * english parser drops, leaving fewer real words.
 */
export const QUERY_WORD_LIMIT = 32;

/**
 * Longest query the substring arm (`payload_text ILIKE '%query%'`) runs for.
 * A literal substring finds exact strings: ids, addresses, error codes, a
 * quoted phrase. A longer query is a passage or a whole prompt, which no row
 * contains verbatim, yet the trigram index must still read the posting list of
 * every trigram in it: on production a 64-character query read for 0.8s, a
 * 256-character one for 1.8s, a 2,000-character one for 3.1s. Longer queries
 * search by the vector and full-text arms only, exact search included. The
 * same 200 characters bound entity name search.
 */
export const SUBSTRING_QUERY_MAX_CHARS = 200;

/** One query word with the `events.search_tsv` statistics for its lexemes. */
export interface QueryWordFrequency {
  token: string;
  /** The word's english lexemes; empty for a word the parser drops. */
  lexemes: string[];
  /** Summed share of its most-common lexemes, plus one default if any is unlisted; null when all are. */
  frequency: number | null;
  /** Lowest share among the most-common elements; null when the column has no statistics. */
  floor_frequency: number | null;
  /** The planner's row count for `events`. */
  total_rows: number;
}

/**
 * Choose the rarest query words, at most `maxWords` of them, while the rows
 * they match stay within `budget`: the fulltext candidate arm's words, and the
 * words a long query is ranked by (`QUERY_WORD_LIMIT`).
 *
 * Each word's matches are estimated from the column statistics the planner
 * itself uses: a most-common lexeme by its recorded share, any other lexeme at
 * half the smallest recorded share (the planner's own default for an element
 * missing from the list). A word's unlisted spellings share one such default:
 * they divide the occurrences of one rare word. The rarest words are kept first, the way relevance
 * weighs words by how few documents hold them; words the candidate arm drops
 * still score every candidate through the ranked words, and the vector and
 * substring arms still find rows that only they match. Without statistics
 * nothing can be estimated, so the first `maxWords` words are kept.
 */
export function selectCandidateWords(
  tokens: string[],
  frequencies: QueryWordFrequency[],
  budget: number = CANDIDATE_TEXT_MATCH_BUDGET,
  maxWords: number = Number.POSITIVE_INFINITY
): string[] {
  const stats = frequencies[0];
  if (!stats || stats.floor_frequency == null || !(stats.total_rows > 0)) {
    return tokens.slice(0, maxWords);
  }
  const unlistedFrequency = stats.floor_frequency / 2;
  const seen = new Set<string>();
  const estimated: Array<{ token: string; rows: number; position: number }> = [];
  for (const word of frequencies) {
    // A word the parser drops matches nothing; one that stems like an earlier
    // word adds nothing to the query.
    const key = [...word.lexemes].sort().join(' ');
    if (word.lexemes.length === 0 || seen.has(key)) continue;
    seen.add(key);
    estimated.push({
      token: word.token,
      rows: (word.frequency ?? unlistedFrequency) * stats.total_rows,
      position: estimated.length,
    });
  }
  estimated.sort((a, b) => a.rows - b.rows || a.position - b.position);
  const kept = new Set<string>();
  let rows = 0;
  for (const word of estimated) {
    if (kept.size >= maxWords || rows + word.rows > budget) break;
    rows += word.rows;
    kept.add(word.token);
  }
  return tokens.filter((token) => kept.has(token));
}

export function buildSearchDocumentExpr(alias: string): string {
  // Reads the GENERATED STORED `search_tsv` column populated by the events
  // table — same shape (title weighted A, payload_text weighted B) the
  // expression used to compute inline, but precomputed at row insert so
  // retrieval (@@) and ranking (ts_rank_cd) hit the same indexed value
  // without rebuilding the vector per matched row.
  return `${alias}.search_tsv`;
}

// Per-source fan-out for the index-driven candidate path — a few hundred from
// each of the ivfflat ANN / fulltext GIN / trigram GIN is plenty for any sane
// content_limit while keeping each index scan cheap.
export const CANDIDATE_VECTOR_LIMIT = 200;
// Rows a search counts its query words on to weigh them (rare words count for
// more). Ranking the benchmark's 600 questions over 3,400 to 5,100 memories
// each found the same evidence with 300, 1,000 or all rows counted.
export const KEYWORD_STATISTICS_ROWS = 1000;
// Weighted keyword rank at which a row gets half of the full keyword rank:
// about three single mentions of the query's rarest words in a short message.
// The same benchmark ranked alike from 0.12 to 0.32.
export const KEYWORD_RANK_HALF = 0.16;
// Bound the work of comparing identical content. Heavy duplication or upstream
// candidate caps can still leave fewer than `limit` distinct results.
export const COLLAPSE_POOL_FACTOR = 20;
export const COLLAPSE_POOL_MAX = 1000;
// Bound pathological candidate scans. Failures propagate to recall's existing
// partial-coverage handling rather than masquerading as successful empty results.
export const CANDIDATE_QUERY_TIMEOUT_MS = 6000;

// Database-wide admission for substring recall, shared by all gateway replicas.
export const SUBSTRING_RECALL_SLOTS = 4;
export const SUBSTRING_RECALL_LOCK_NAMESPACE = 0x6d737562; // "msub"
// Probe more of the global IVFFlat index because workspace filtering can
// discard most of a single list's rows. The recall transaction disables
// iterative scanning so selective filters cannot expand this probe budget.
export const CANDIDATE_IVFFLAT_PROBES = 100;
