/**
 * @fileoverview Unicode NFC under the Stream-Safe Text Format bound (UAX #15 §13): the one
 * whole-string normalization every tag ID and brand key is built through.
 * @module services/taxonomy/stream-safe
 */

/** Thirty combining marks with another after them: where the bound places its joiner. */
const OVER_CAP = /\p{M}{30}(?=\p{M})/gu;

/**
 * `text` in Unicode NFC, with combining-mark runs capped at 30 before normalizing (UAX #15
 * Stream-Safe Text Format): a U+034F COMBINING GRAPHEME JOINER follows every 30 consecutive marks.
 * Text whose runs stay within the cap normalizes exactly as `normalize('NFC')` does.
 */
export function streamSafeNfc(text: string): string {
  return text.replace(OVER_CAP, '$&\u034F').normalize('NFC');
}
