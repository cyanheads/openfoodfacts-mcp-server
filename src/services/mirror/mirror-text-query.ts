/**
 * @fileoverview Turns a caller's `query` text into the FTS5 match the mirror's names index
 * (`products_fts`) answers it with, or nothing when only search-a-licious 2.x answers it as the
 * text path promises. The match keeps what the text path promises: every word of the query must match, a
 * singular and its plural alike (the index stems), and a word that is a stop word in any language
 * the text path searches is not required (`ANALYZER_STOP_WORDS`), so `soy sauce` and `just mayo`
 * match what `sauce` and `mayo` match. A word joined by `'`, `’`, `.`, or a decimal `,` is one
 * phrase of its parts that are not stop words, as 2.x's elision filters read it: `d'orange` requires
 * `orange`. Han, Kana, and Thai text has no word separators for the index's tokenizer to split on,
 * so a query holding any is left to 2.x, whose analyzers segment it.
 * @module services/mirror/mirror-text-query
 */

import { ANALYZER_STOP_WORDS } from './analyzer-stop-words.js';

/**
 * An FTS5 match expression over `products_fts`, built only by {@link mirrorTextMatch}: every term a
 * quoted phrase, ANDed, never empty. The brand keeps hand-built text, which FTS5 would parse as
 * query syntax or read as no filter at all, out of `MirrorTagSearch.text`.
 */
export type MirrorTextMatch = string & { readonly __brand: 'MirrorTextMatch' };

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
 * The match the mirror answers `query` with: every product whose names hold each kept word, or the
 * phrase of a joined word's non-stop parts. `undefined` when only 2.x answers it as the text path
 * promises: a query holding Han, Kana, or Thai, one whose every word is a stop word in some
 * searched language (dropping them all would leave no word to require), and one holding no word
 * (`%%%`). The caller has already bounded its words (`MAX_QUERY_WORDS`), so the match ANDs at most
 * that many phrases, far below the depth at which a flat FTS5 `AND` chain fails.
 */
export function mirrorTextMatch(query: string): MirrorTextMatch | undefined {
  if (UNSEGMENTED_SCRIPT.test(query)) return;
  const terms: string[] = [];
  for (const word of query.toLowerCase().match(ANALYZER_WORD) ?? []) {
    if (isStopWord(word)) continue;
    // A part with no letter or digit (a lone `_`, a stray mark) gives the tokenizer nothing.
    const kept = (word.match(TOKEN_PART) ?? []).filter(
      (part) => /[\p{L}\p{N}]/u.test(part) && !isStopWord(part),
    );
    if (kept.length > 0) terms.push(kept.join(' '));
  }
  if (terms.length === 0) return;
  // Parts hold only letters, marks, and digits, so no term carries a `"` to escape.
  return terms.map((term) => `"${term}"`).join(' AND ') as MirrorTextMatch;
}
