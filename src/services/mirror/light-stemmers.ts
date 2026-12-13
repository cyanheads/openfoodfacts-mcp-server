/**
 * @fileoverview Name analyzers using Lucene's light stemmers. Adapted from Apache Lucene
 * 9.12.2 (Apache-2.0), analysis/common/{fr,it,es,de,pt}/*LightStemmer.java and
 * GermanNormalizationFilter.java. The order of suffix rules and the minimum lengths matter.
 * @module services/mirror/light-stemmers
 */

/** A rule fires above the given length, replacing only the matched ending. */
type Ending = readonly [number, string, string];
function replaceEnding(word: string, rules: readonly Ending[]): string {
  for (const [min, suffix, replacement] of rules) {
    if (word.length > min && word.endsWith(suffix))
      return word.slice(0, -suffix.length) + replacement;
  }
  return word;
}

const FRENCH_ENDINGS: readonly Ending[] = [
  [9, 'issement', 'ir'],
  [8, 'issant', 'ir'],
  [7, 'ivement', 'if'],
  [6, 'ement', 'e'],
  [11, 'ficatrice', 'fier'],
  [10, 'ficateur', 'fier'],
  [9, 'catrice', 'quer'],
  [8, 'cateur', 'quer'],
  [8, 'atrice', 'er'],
  [7, 'ateur', 'er'],
  [5, 'ième', ''],
  [7, 'teuse', 'ter'],
  [6, 'teur', 'ter'],
  [5, 'euse', 'eu'],
  [8, 'ère', 'er'],
  [7, 'ive', 'if'],
  [4, 'folle', 'fou'],
  [4, 'molle', 'mou'],
  [9, 'nnelle', 'n'],
  [9, 'nnel', 'n'],
  [4, 'ète', 'et'],
  [8, 'ique', ''],
  [8, 'esse', 'e'],
  [7, 'inage', 'in'],
  [9, 'isation', ''],
  [9, 'isateur', ''],
  [8, 'ation', ''],
  [8, 'ition', ''],
];

/** FrenchLightStemmer, including its length-dependent normalization of doubled letters. */
export function french(word: string): string {
  let s = word;
  if (s.length > 5 && s.endsWith('x')) s = s.replace(/(?<!e)aux$/u, 'al').replace(/x$/u, '');
  if (s.length > 3) s = s.replace(/x$/u, '');
  if (s.length > 3) s = s.replace(/s$/u, '');
  const base = s;
  s = replaceEnding(s, FRENCH_ENDINGS);
  if (s === base && s.length > 6 && s.endsWith('trice')) s = `${s.slice(0, -5)}ter`;
  if (base.endsWith('isation') && s.length > 5) s = s.replace(/ual$/u, 'uel');
  if (s.length > 4) s = s.replace(/[àáâôèéêùûîç]/gu, fold).replace(/(\p{L})\1+/gu, '$1');
  if (s.length > 4) s = s.replace(/ie$/u, '');
  if (s.length > 4) s = s.replace(/e{0,2}r?$/u, '').replace(/(\p{L})\1$/u, '$1');
  return s;
}

function fold(ch: string): string {
  return ch.normalize('NFD').charAt(0);
}

function vowels(word: string): string {
  return word.replace(/[àáâäòóôöèéêëùúûüìíîï]/gu, fold);
}

/** ItalianLightStemmer discards endings only on words of six or more letters. */
export function italian(word: string): string {
  return word.length < 6 ? word : vowels(word).replace(/(?:[ih]?[ei]|i?[ao])$/u, '');
}

/** SpanishLightStemmer retains ñ and the Portuguese nasal vowels. */
export function spanish(word: string): string {
  if (word.length < 5) return word;
  return vowels(word)
    .replace(/ces$/u, 'z')
    .replace(/[oae]s?$/u, '');
}

/** GermanNormalizationFilter followed by both inflectional steps of GermanLightStemmer. */
export function german(word: string): string {
  let s = word
    .replace(/([ao]|(?<![aeiouqyäöü])u)e/gu, '$1')
    .replace(/ß/gu, 'ss')
    .replace(/[äàáâöòóôïìíîüùúû]/gu, fold);
  if (s.length > 5 && s.endsWith('ern')) s = s.slice(0, -3);
  else if (s.length > 4 && /e[mnrs]$/u.test(s)) s = s.slice(0, -2);
  else if (s.length > 3) s = s.replace(/(?:e|(?<=[bdfghklmnt])s)$/u, '');
  if (s.length > 5 && s.endsWith('est')) return s.slice(0, -3);
  return s.length > 4 ? s.replace(/(?:e[rn]|(?<=[bdfghklmnt])st)$/u, '') : s;
}

const PORTUGUESE_ENDINGS: readonly Ending[] = [
  [4, 'res', 'r'],
  [4, 'ses', 's'],
  [4, 'les', 'l'],
  [4, 'zes', 'z'],
  [3, 'ns', 'm'],
  [4, 'eis', 'el'],
  [4, 'éis', 'el'],
  [4, 'ais', 'al'],
  [4, 'óis', 'ol'],
  [4, 'is', 'il'],
  [3, 'ões', 'ão'],
  [3, 'ães', 'ão'],
  [6, 'mente', ''],
  [3, 's', ''],
];

/** PortugueseLightStemmer normalizes plural and feminine endings before accent folding. */
export function portuguese(word: string): string {
  if (word.length < 4) return word;
  let s = replaceEnding(word, PORTUGUESE_ENDINGS);
  // All other feminine replacements change a to o and then drop that final vowel.
  if (s.length > 6) s = s.replace(/ona$/u, 'ão').replace(/ora$/u, 'or').replace(/esa$/u, 'ês');
  if (s.length > 4) s = s.replace(/[eao]$/u, '');
  return vowels(s).replace(/[ãõç]/gu, fold);
}
