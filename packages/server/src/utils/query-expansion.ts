const QUESTION_WORDS = new Set([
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
]);

function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const normalized = value.trim();
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  return result;
}

export function expandSearchQueries(
  prompt: string,
  options?: {
    maxVariants?: number;
  }
): { terms: string[]; namePhrases: string[] } {
  const queries: string[] = [prompt.trim()];
  const namePhrases = new Set<string>();

  const properNounMatches = prompt.matchAll(/\b[A-Z][a-z0-9]+(?:\s+[A-Z][a-z0-9]+|-[A-Za-z0-9]+){0,3}\b/g);
  for (const { 0: match, index } of properNounMatches) {
    if (QUESTION_WORDS.has(match.toLowerCase())) continue;
    queries.push(match);
    // Sentence-initial capitalization alone is weak evidence of a name.
    if (index !== 0 || match.includes(' ')) namePhrases.add(match.toLowerCase());
  }

  const lowerTokens = prompt
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length >= 3 && !QUESTION_WORDS.has(token));

  if (lowerTokens.length > 0) {
    namePhrases.add(lowerTokens.join(' '));
  }

  for (let i = 0; i < lowerTokens.length - 1; i += 1) {
    namePhrases.add(`${lowerTokens[i]} ${lowerTokens[i + 1]}`);
  }

  // Proper names, the question stripped of filler and adjacent pairs can
  // identify part of a name. Isolated words left over from a longer question
  // need a complete name or identifier match.
  const terms = dedupe([...queries, ...namePhrases, ...lowerTokens]).slice(0, options?.maxVariants ?? 8);
  return { terms, namePhrases: terms.slice(1).filter(term => namePhrases.has(term.toLowerCase())) };
}
