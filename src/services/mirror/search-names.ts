/**
 * @fileoverview The same analysis on both sides of products_fts_v6: keep the language
 * as part of each term, OR the analyses of one required word and AND those groups.
 * This lets one word match a French name and another an English generic name.
 * @module services/mirror/search-names
 */

/// <reference path="./snowball-stemmers-js.d.ts" />
import { newStemmer } from 'snowball-stemmers-js';
import { TEXT_SEARCH_LANGS } from '@/services/openfoodfacts/text-search-langs.js';
import { galician } from './galician.js';
import { french, german, italian, portuguese, spanish } from './light-stemmers.js';
import { ANALYZER_WORD, type MirrorTextMatch } from './mirror-text-query.js';
import { arabic, bengali, bulgarian, hindi, latvian, persian } from './script-stemmers.js';

type Language = (typeof TEXT_SEARCH_LANGS)[number];
type Stemmer = (word: string) => string;

function snowball(algorithm: string): Stemmer {
  const stemmer = newStemmer(algorithm);
  return (word) => stemmer.stemWord(word);
}

const dutch = snowball('dutch_porter');
const dutchOverrides = new Map([
  ['fiets', 'fiets'],
  ['bromfiets', 'bromfiets'],
  ['ei', 'eier'],
  ['kind', 'kinder'],
]);
const greek = snowball('el');
const turkish = snowball('tr');

/**
 * search-a-licious 2.x app/config/models.py ANALYZER_LANG_MAPPING.
 * Standard (main) and Thai have no stemming. Queries needing script segmentation go live.
 */
const STEM = {
  en: snowball('porter'),
  fr: french,
  it: italian,
  es: spanish,
  de: german,
  nl: (word) => dutchOverrides.get(word) ?? dutch(word),
  ar: arabic,
  hy: snowball('hy'),
  eu: snowball('eu'),
  bn: bengali,
  bg: bulgarian,
  ca: snowball('ca'),
  da: snowball('da'),
  et: snowball('et'),
  fi: snowball('fi'),
  gl: galician,
  el: (word) =>
    greek(
      word.replace(/ς/gu, 'σ').replace(/[άέήίόύώϊϋΐΰ]/gu, (ch) => ch.normalize('NFD').charAt(0)),
    ),
  hi: hindi,
  hu: snowball('hu'),
  id: snowball('id'),
  ga: snowball('ga'),
  lv: latvian,
  lt: snowball('lt'),
  fa: persian,
  pt: portuguese,
  ro: snowball('ro'),
  ru: snowball('ru'),
  sv: snowball('sv'),
  tr: (word) => turkish(word.replace(/i\u0307/gu, 'i')),
  th: (word) => word,
  no: snowball('no'),
  main: (word) => word,
  // A second stream only for names with no translated field. Keep cookie/cookies and
  // fraise/fraises together without folding accents or stemming every main name as English.
  pl: (word) => (word.length > 3 ? word.replace(/(?<!s)s$/u, '') : word),
} satisfies Record<Language | 'pl', Stemmer>;

const ANALYZERS = [...TEXT_SEARCH_LANGS, 'pl'] as const;

/** Default elision lists from Lucene's French, Italian, Catalan and Irish analyzers. */
const ELISIONS = new Map<string, RegExp>([
  ['fr', /^(?:l|m|t|qu|n|s|j|d|c|jusqu|quoiqu|lorsqu|puisqu)['’]/u],
  ['it', /^(?:c|l|all|dall|dell|nell|sull|coll|pell|gl|agl|dagl|degl|negl|sugl|un|m|t|s|v|d)['’]/u],
  ['ca', /^[dlmnst]['’]/u],
  ['ga', /^[dmb]['’]/u],
  // Main-only rows may contain the bare noun, as in jus orange for jus d'orange.
  ['pl', /^[dl]['’]/u],
]);

function analyze(word: string, lang: keyof typeof STEM): string {
  const elision = ELISIONS.get(lang);
  if (elision) return STEM[lang](word.replace(elision, ''));
  if (lang === 'en') return STEM.en(word.replace(/['’]s$/u, ''));
  if (lang === 'tr') return STEM.tr(word.split(/['’]/u, 1)[0] ?? '');
  return STEM[lang](word);
}

/**
 * ASCII FTS5 treats non-ASCII characters as token characters. Map the joiners to distinct
 * punctuation outside ANALYZER_WORD so a decimal or an apostrophe stays inside a term.
 */
function encode(stem: string): string {
  return stem.replaceAll("'", '’').replaceAll('.', '․').replaceAll(',', '‚').replaceAll('_', '＿');
}

/** StandardTokenizer splits long runs at 255 UTF-16 units; keep both sides on the same chunks. */
function tokens(words: readonly string[], lang: keyof typeof STEM): string {
  const result: string[] = [];
  for (const word of words) {
    for (let start = 0; start < word.length; ) {
      let end = start + 255;
      if (end < word.length && /[\uDC00-\uDFFF]/u.test(word.charAt(end))) end--;
      const stem = analyze(word.slice(start, end), lang);
      if (stem) result.push(lang + encode(stem));
      start = end;
    }
  }
  return result.join(' ');
}

const FIELDS = TEXT_SEARCH_LANGS.map((lang) => {
  const suffix = lang === 'main' ? '' : `_${lang}`;
  return { lang, fields: [`product_name${suffix}`, `generic_name${suffix}`] };
});

/**
 * External content of the names index. A one-letter separator can never be a tagged term,
 * so a phrase cannot straddle names. Equal translations remain distinct across languages.
 */
export function searchNames(p: Record<string, unknown>): string | null {
  const names = new Set<string>();
  const main: string[][] = [];
  for (const { lang, fields } of FIELDS) {
    for (const field of fields) {
      const value = p[field];
      if (typeof value !== 'string') continue;
      const words = value.toLowerCase().match(ANALYZER_WORD);
      if (!words) continue;
      if (lang === 'main') main.push(words);
      else {
        const name = tokens(words, lang);
        if (name) names.add(name);
      }
    }
  }
  const mainOnly = names.size === 0;
  for (const words of main) {
    names.add(tokens(words, 'main'));
    if (mainOnly) names.add(tokens(words, 'pl'));
  }
  return names.size ? [...names].join(' z ') : null;
}

/** Quote every analysis as an FTS literal. No word can contain a double quote. */
export function compileNameMatch(match: MirrorTextMatch): string {
  return match
    .map((term) => {
      const alternatives = ANALYZERS.map((lang) => tokens([term], lang)).filter(Boolean);
      return `(${alternatives.map((phrase) => `"${phrase}"`).join(' OR ')})`;
    })
    .join(' AND ');
}
