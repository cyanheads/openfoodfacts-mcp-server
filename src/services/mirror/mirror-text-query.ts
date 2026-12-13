/**
 * @fileoverview Selects the required words before the mirror analyzes them by language.
 * A word dropped by any searched language is not required. Queries with no usable terms or
 * scripts that require segmentation stay on search-a-licious.
 * @module services/mirror/mirror-text-query
 */

import { ANALYZER_STOP_WORDS } from './analyzer-stop-words.js';

/**
 * Only mirrorTextMatch constructs these non-empty word lists. Joined words stay intact
 * until each language applies its own rules for elision and possessives.
 */
export type MirrorTextMatch = readonly string[] & { readonly __brand: 'MirrorTextMatch' };

/**
 * A word as 2.x's analyzers split text: a run of letters, marks, digits, and `_`, continuing across
 * a single `'`, `’`, or `.` between two such characters, or a single `,` between two digits; every
 * other character separates words. The same rule the service's text path sends words by. Linear in
 * the text's length: the joiners and the word characters are disjoint and a started match always
 * succeeds, so nothing is retried.
 */
export const ANALYZER_WORD =
  /[\p{L}\p{M}\p{N}_]+(?:(?:['’.]|(?<=\p{N}),(?=\p{N}))[\p{L}\p{M}\p{N}_]+)*/gu;

/** A character of a script no built-in FTS5 tokenizer segments into words. */
const UNSEGMENTED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

/** A run of the characters the names index keeps in a token; anything else separates parts. */
const TOKEN_PART = /[\p{L}\p{M}\p{N}]+/gu;

/** How a word or part is compared against the stop lists: lowercased, letters, marks, and digits. */
function stopKey(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');
}

/** The union of every searched language's stop words, by `stopKey`: 5,928 words. */
const STOP_WORDS: ReadonlySet<string> = new Set(
  Object.values(ANALYZER_STOP_WORDS).flatMap((list) =>
    list.split(/\s+/).filter(Boolean).map(stopKey),
  ),
);

/** Whether `text` is a stop word of some searched language. */
export function isStopWord(text: string): boolean {
  return STOP_WORDS.has(stopKey(text));
}

/**
 * Keep each joined word with at least one meaningful part. Searching 2.x directly handles
 * stop words alone and queries with no letters or numbers, which cannot form a local match.
 */
export function mirrorTextMatch(query: string): MirrorTextMatch | undefined {
  if (UNSEGMENTED_SCRIPT.test(query)) return;
  const terms: readonly string[] = (query.toLowerCase().match(ANALYZER_WORD) ?? []).filter(
    (word) =>
      !isStopWord(word) &&
      word.match(TOKEN_PART)?.some((part) => /[\p{L}\p{N}]/u.test(part) && !isStopWord(part)),
  );
  return terms.length ? (terms as MirrorTextMatch) : undefined;
}
