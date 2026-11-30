/**
 * @fileoverview The languages a text search covers, shared by the text path (sent as `langs`) and
 * the mirror (the name fields its index holds). A leaf module: it imports nothing, so neither side
 * reaches the other through it.
 * @module services/openfoodfacts/text-search-langs
 */

/**
 * The languages whose name fields a text query searches, sent as `langs` on each text search.
 * search-a-licious 2.x searches `product_name.<lang>` and `generic_name.<lang>` only for the
 * languages it is sent, English alone by default, so a product named only in French, Russian, or
 * Portuguese is invisible to a query that sends nothing. Its index holds those fields for 181
 * languages plus `main`, the name in the product's own main language, whatever that is (live
 * 2026-11-24: `czekolada` 108 on the 31 codes here, 370 with `main` added). The 31 codes are the
 * languages the 1.x index analyzed, so every name a search reached on that index stays reachable,
 * and `main` reaches a product by its own name in any other. Each code costs two fields per query
 * word, so the other 150 stay unsent, and the list is a constant rather than a caller input.
 */
export const TEXT_SEARCH_LANGS = [
  'en',
  'fr',
  'it',
  'es',
  'de',
  'nl',
  'ar',
  'hy',
  'eu',
  'bn',
  'bg',
  'ca',
  'da',
  'et',
  'fi',
  'gl',
  'el',
  'hi',
  'hu',
  'id',
  'ga',
  'lv',
  'lt',
  'fa',
  'pt',
  'ro',
  'ru',
  'sv',
  'tr',
  'th',
  'no',
  'main',
] as const;
