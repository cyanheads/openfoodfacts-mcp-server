/**
 * @fileoverview Selects the required words before the mirror analyzes them by language.
 * Queries with no usable terms, ambiguous joins or scripts that require segmentation
 * stay on search-a-licious.
 * @module services/mirror/mirror-text-query
 */

import { ANALYZER_STOP_WORDS } from './analyzer-stop-words.js';
import { bengaliLetters, greekLetters, hindiLetters, persian } from './script-stemmers.js';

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

/** A standalone fraction, exponent or Roman numeral is not a word. A mixed number like 1½ is. */
export function holdsQueryWord(text: string): boolean {
  return /[\p{L}\p{Nd}]/u.test(text);
}

/** The words sent to the text index, in order and with repetitions. A lone symbol travels separately. */
export function queryWords(query: string): string[] {
  // Normalize pasted marks before splitting. U+02BC is itself a Unicode letter.
  const text = query.toLowerCase().replace(/[‘ʼ]/gu, "'");
  return (text.match(ANALYZER_WORD) ?? []).filter(holdsQueryWord);
}

/** Split a joined word only to detect uncertain matches, never to construct a query. */
const TOKEN_PART = /[\p{L}\p{M}\p{N}]+/gu;

/** Exact spellings only. Removing punctuation would turn so.y and s_o_y into Spanish soy. */
const STOP_WORDS: ReadonlySet<string> = new Set(
  Object.values(ANALYZER_STOP_WORDS).flatMap((list) => list.split(/\s+/).filter(Boolean)),
);

/** Lucene's elision, possessive and suffix filters run before the language's stop filter. */
const APOSTROPHE_RULES = [
  ['fr', /^(?:l|m|t|qu|n|s|j|d|c|jusqu|quoiqu|lorsqu|puisqu)['’]/u],
  ['it', /^(?:c|l|all|dall|dell|nell|sull|coll|pell|gl|agl|dagl|degl|negl|sugl|un|m|t|s|v|d)['’]/u],
  ['ca', /^[dlmnst]['’]/u],
  ['ga', /^[dmb]['’]/u],
  ['en', /['’]s$/u],
] as const;

/** Shared with the name index. The extra main-only stream has no upstream stop list. */
export const APOSTROPHE_FILTERS: ReadonlyMap<string, RegExp> = new Map<string, RegExp>([
  ...APOSTROPHE_RULES,
  // Turkish suffix removal belongs to name analysis only. Dropping O'Brien as Turkish
  // "o" would let unrelated potatoes outrank every Potatoes O'Brien on the mirror.
  ['tr', /['’].*/u],
  ['pl', /^[dl]['’]/u],
]);

const apostropheStops = APOSTROPHE_RULES.map(([lang, pattern]) => ({
  pattern,
  stops: new Set(ANALYZER_STOP_WORDS[lang].split(/\s+/).filter(Boolean)),
}));

/** Whether a lowercased query word occurs in a searched language's stop list. */
export function isStopWord(word: string): boolean {
  return STOP_WORDS.has(word);
}

/** A single language must account for both steps. Eliding `l'` in French and dropping `and` in English would lose `l'and`. */
function optionalWord(word: string): boolean {
  return (
    isStopWord(word) ||
    (/['’]/u.test(word) &&
      apostropheStops.some(
        ({ pattern, stops }) => pattern.test(word) && stops.has(word.replace(pattern, '')),
      ))
  );
}

/** The analyzers that respell a word before their stop filter, beyond lowercasing it. */
const respelledStops = (
  [
    ['tr', (word: string) => word.replace(/['’].*/u, '')],
    ['el', greekLetters],
    ['fa', persian],
    ['hi', hindiLetters],
    ['bn', bengaliLetters],
  ] as const
).map(([lang, respell]) => ({
  respell,
  stops: new Set(ANALYZER_STOP_WORDS[lang].split(/\s+/).filter(Boolean)),
}));

/**
 * Whether the text index can leave a word out beside another clause: an optional word, or one an
 * analyzer respells to a stop word, as Turkish cuts `o'brien` and `de'longhi` at the apostrophe and
 * Greek takes the accent off `από`. The mirror requires such words, so only a query sent to the
 * index asks this.
 */
export function optionalOnTextIndex(word: string): boolean {
  return (
    optionalWord(word) || respelledStops.some(({ respell, stops }) => stops.has(respell(word)))
  );
}

/**
 * The analyzers disagree on joined forms. Beside rocky, 2.x ignores l'a but requires so.y,
 * with_the and don't. When only the parts or their concatenation look like stop words, let
 * 2.x decide the whole query. Keep ordinary elisions like d'orange intact for each analyzer.
 */
export function mirrorTextMatch(query: string): MirrorTextMatch | undefined {
  if (UNSEGMENTED_SCRIPT.test(query)) return;
  const terms: readonly string[] = queryWords(query).filter((word) => !optionalWord(word));
  for (const word of terms) {
    if (!/['’._]/u.test(word)) continue;
    const parts = word.match(TOKEN_PART) ?? [];
    if (
      isStopWord(parts.join('')) ||
      !parts.some((part) => holdsQueryWord(part) && !isStopWord(part))
    )
      return;
  }
  return terms.length ? (terms as MirrorTextMatch) : undefined;
}
