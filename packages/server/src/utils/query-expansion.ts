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
  // Terms keep the typed case: Postgres folds only ASCII in the C locale, so a
  // lowercased `союз` would no longer equal an entity named `СОЮЗ`.
  const text = prompt.normalize('NFC');
  const queries: string[] = [text.trim()];
  const namePhrases: string[] = [];

  // Letters of any script: `\b` and `[A-Z]` would cut `Şişecam` or skip `Яндекс`.
  const properNounMatches = text.matchAll(
    /(?<![\p{L}\p{M}\p{N}_])\p{Lu}[\p{Ll}\p{M}\p{N}]+(?:\s+\p{Lu}[\p{Ll}\p{M}\p{N}]+|-[\p{L}\p{M}\p{N}]+){0,3}(?![\p{L}\p{M}\p{N}_])/gu
  );
  for (const { 0: match, index } of properNounMatches) {
    if (QUESTION_WORDS.has(match.toLowerCase())) continue;
    queries.push(match);
    // Sentence-initial capitalization alone is weak evidence of a name.
    if (index !== 0 || match.includes(' ')) namePhrases.push(match);
  }

  const tokens = text
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((token) => token.length >= 3 && !QUESTION_WORDS.has(token.toLowerCase()));

  if (tokens.length > 0) {
    namePhrases.push(tokens.join(' '));
  }

  for (let i = 0; i < tokens.length - 1; i += 1) {
    namePhrases.push(`${tokens[i]} ${tokens[i + 1]}`);
  }

  // Proper names, the question stripped of filler and adjacent pairs can
  // identify part of a name. Isolated words left over from a longer question
  // need a complete name or identifier match.
  const terms = dedupe([...queries, ...namePhrases, ...tokens]).slice(0, options?.maxVariants ?? 8);
  const phraseKeys = new Set(namePhrases.map((phrase) => phrase.toLowerCase()));
  return { terms, namePhrases: terms.slice(1).filter(term => phraseKeys.has(term.toLowerCase())) };
}
