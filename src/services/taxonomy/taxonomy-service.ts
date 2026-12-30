/**
 * @fileoverview Taxonomy service for Open Food Facts tag vocabularies. Resolves a search term
 * against the live search-a-licious autocomplete endpoint and merges the result with an embedded
 * vocabulary, which also serves unfiltered browsing, the two fixed facets, and offline operation —
 * except for ingredients and origins, which resolve only live. Also canonicalizes the tag values a
 * text search quotes into exact-match clauses.
 * @module services/taxonomy/taxonomy-service
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import type { OpenFoodFactsService } from '@/services/openfoodfacts/openfoodfacts-service.js';
import {
  BudgetExhaustedError,
  getOpenFoodFactsService,
  MAX_AUTOCOMPLETE_SIZE,
  TAXONOMY_RETRY_DEADLINE_MS,
} from '@/services/openfoodfacts/openfoodfacts-service.js';
import { untilCancelled } from '@/utils/until-cancelled.js';
import { brandKeys } from './brand-keys.js';
import { nameSpellings, slugSpellings } from './name-spellings.js';
import { streamSafeNfc } from './stream-safe.js';
import { LANGUAGE_PREFIX, tagIdOf } from './tag-id.js';
import { breaksLiveSearch, holdsLiveSyntax } from './tag-operators.js';

/** Detail fields are absent when unrecorded, or when the page notice identifies an unread tag. */
export type TaxonomyEntry = {
  id: string;
  name: string;
  parents?: string[];
  children?: string[];
  additive_classes?: string[];
  efsa_overexposure_risk?: string;
  efsa_evaluation?: string;
};

// Some entries have a blank evaluation alongside recorded classes and links.
const english = z
  .object({ en: z.string().nullish() })
  .nullish()
  .transform((field) => (field?.en?.trim() ? field.en : undefined));
const links = z.array(z.string().min(1)).optional();
/** Unknown IDs return {}. Known foreign tags can carry name: {} alongside usable links. */
const detailRecord = z.object({
  name: z.record(z.string(), z.string()),
  parents: links,
  children: links,
  additives_classes: english,
  efsa_evaluation_overexposure_risk: english,
  efsa_evaluation: english,
});

/**
 * An embedded entry plus the human-friendly terms it must stay searchable under. Several canonical
 * tag IDs are not the word a caller reaches for — `en:crustaceans` for "shellfish",
 * `en:no-gluten` for "gluten free", `en:biscuits` for "cookies" — and the canonical ID is the one
 * thing that cannot be traded away, because it is what `off_search_products` filters on. Aliases
 * are matched like the ID and display name and never leave the service: they widen what resolves,
 * not what is handed to the caller.
 */
type EmbeddedEntry = TaxonomyEntry & { aliases?: readonly string[] };

export type Facet =
  | 'categories'
  | 'labels'
  | 'allergens'
  | 'additives'
  | 'countries'
  | 'origins'
  | 'ingredients'
  | 'nova_groups'
  | 'nutrition_grades';

/* -------------------------------------------------------------------------- */
/* Embedded vocabulary                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Ingredients and origins resolve only against the live autocomplete.
 */
type SampledFacet = Exclude<Facet, 'ingredients' | 'origins'>;

/**
 * Offline sample of each `SampledFacet`, and the whole vocabulary for the two fixed facets. For
 * the live facets this is a small, hand-maintained slice of a much larger upstream taxonomy — it is
 * merged ahead of live suggestions rather than replaced by them: its entries answer the human terms
 * their aliases carry, in a hand-kept order, and keep answering when the live lookup fails. The one
 * exception is the tag the term itself names (`confirmedTag`), which leads the list from whichever
 * source supplied it: a small limit would otherwise cut it behind sample entries that merely
 * contain the term.
 *
 * Every ID here is a top-level key in the published taxonomy dumps
 * (https://static.openfoodfacts.org/data/taxonomies/). A synonym or singular form is not an error
 * anywhere on the way out — it is a filter that matches nothing and reports the zero as exact — so
 * a term with no canonical key is left out rather than approximated, and the human word it was
 * carrying moves to `aliases` on the entry that does have one.
 */
const TAXONOMY: Record<SampledFacet, EmbeddedEntry[]> = {
  categories: [
    { id: 'en:beverages', name: 'Beverages' },
    { id: 'en:breakfast-cereals', name: 'Breakfast cereals' },
    { id: 'en:breads', name: 'Breads' },
    { id: 'en:cakes', name: 'Cakes' },
    { id: 'en:candies', name: 'Candies' },
    { id: 'en:cereals-and-potatoes', name: 'Cereals and potatoes' },
    { id: 'en:cheeses', name: 'Cheeses' },
    { id: 'en:chocolates', name: 'Chocolates' },
    { id: 'en:cocoa-and-its-products', name: 'Cocoa and its products' },
    { id: 'en:coffees', name: 'Coffees' },
    { id: 'en:condiments', name: 'Condiments' },
    { id: 'en:biscuits', name: 'Biscuits', aliases: ['cookies'] },
    { id: 'en:dairy-desserts', name: 'Dairy desserts' },
    { id: 'en:dried-fruits', name: 'Dried fruits' },
    { id: 'en:energy-drinks', name: 'Energy drinks' },
    { id: 'en:fermented-milk-products', name: 'Fermented milk products' },
    { id: 'en:fishes', name: 'Fishes' },
    { id: 'en:fruit-juices', name: 'Fruit juices' },
    { id: 'en:fruits-and-vegetables-based-foods', name: 'Fruits and vegetables based foods' },
    { id: 'en:ice-creams', name: 'Ice creams' },
    { id: 'en:jams', name: 'Jams' },
    { id: 'en:legumes', name: 'Legumes' },
    { id: 'en:margarines', name: 'Margarines' },
    { id: 'en:meats', name: 'Meats' },
    { id: 'en:milks', name: 'Milks' },
    { id: 'en:mineral-waters', name: 'Mineral waters' },
    { id: 'en:nuts', name: 'Nuts' },
    { id: 'en:vegetable-oils', name: 'Vegetable oils' },
    { id: 'en:pastas', name: 'Pastas' },
    { id: 'en:pastries', name: 'Pastries' },
    {
      id: 'en:plant-based-milk-alternatives',
      name: 'Plant-based milk alternatives',
      aliases: ['plant-based milks'],
    },
    { id: 'en:meals', name: 'Meals', aliases: ['prepared meals'] },
    { id: 'en:rices', name: 'Rices' },
    { id: 'en:sauces', name: 'Sauces' },
    { id: 'en:snacks', name: 'Snacks' },
    { id: 'en:soft-drinks', name: 'Soft drinks' },
    { id: 'en:soups', name: 'Soups' },
    { id: 'en:spreads', name: 'Spreads' },
    { id: 'en:sugars', name: 'Sugars' },
    { id: 'en:sweetened-beverages', name: 'Sweetened beverages' },
    { id: 'en:vegetables', name: 'Vegetables' },
    { id: 'en:waters', name: 'Waters' },
    { id: 'en:wines', name: 'Wines' },
    { id: 'en:yogurts', name: 'Yogurts' },
    { id: 'en:baby-foods', name: 'Baby foods' },
    { id: 'en:cereals-and-their-products', name: 'Cereals and their products' },
    { id: 'en:dairies', name: 'Dairies', aliases: ['dairy products'] },
    { id: 'en:fats', name: 'Fats' },
    { id: 'en:flavored-waters', name: 'Flavored waters', aliases: ['flavoured waters'] },
    { id: 'en:flours', name: 'Flours' },
    { id: 'en:fresh-cheeses', name: 'Fresh cheeses' },
    { id: 'en:fruit-based-beverages', name: 'Fruit-based beverages', aliases: ['fruit beverages'] },
    { id: 'en:honeys', name: 'Honeys' },
    { id: 'en:ketchup', name: 'Ketchup' },
    { id: 'en:mueslis', name: 'Mueslis' },
    { id: 'en:mustards', name: 'Mustards' },
    { id: 'en:noodles', name: 'Noodles' },
    { id: 'en:olive-oils', name: 'Olive oils' },
    { id: 'en:plant-based-foods', name: 'Plant-based foods' },
    { id: 'en:potato-crisps', name: 'Potato crisps', aliases: ['potato chips'] },
    { id: 'en:protein-bars', name: 'Protein bars' },
    { id: 'en:salty-snacks', name: 'Salty snacks', aliases: ['salted snacks'] },
    { id: 'en:sandwiches', name: 'Sandwiches' },
    { id: 'en:seafood', name: 'Seafood' },
    { id: 'en:seeds', name: 'Seeds' },
    { id: 'en:soy-based-drinks', name: 'Soy-based drinks', aliases: ['soy beverages'] },
    { id: 'en:spices', name: 'Spices' },
    { id: 'en:sugar-substitutes', name: 'Sugar substitutes' },
    { id: 'en:sweet-snacks', name: 'Sweet snacks' },
    { id: 'en:teas', name: 'Teas' },
    { id: 'en:vinegars', name: 'Vinegars' },
    { id: 'en:whipped-creams', name: 'Whipped creams' },
    { id: 'en:wholemeal-breads', name: 'Wholemeal breads', aliases: ['whole wheat breads'] },
  ],

  labels: [
    { id: 'en:organic', name: 'Organic', aliases: ['bio'] },
    { id: 'en:fair-trade', name: 'Fair trade' },
    {
      id: 'en:no-gluten',
      name: 'No gluten',
      aliases: ['gluten free', 'gluten-free', 'no gluten-containing ingredients'],
    },
    { id: 'en:vegan', name: 'Vegan' },
    { id: 'en:vegetarian', name: 'Vegetarian' },
    { id: 'en:no-added-sugar', name: 'No added sugar' },
    { id: 'en:no-artificial-colors', name: 'No artificial colors' },
    { id: 'en:no-artificial-flavors', name: 'No artificial flavors' },
    { id: 'en:no-preservatives', name: 'No preservatives' },
    { id: 'en:no-gmos', name: 'No GMOs', aliases: ['non-GMO', 'non GMO'] },
    { id: 'en:kosher', name: 'Kosher' },
    { id: 'en:halal', name: 'Halal' },
    { id: 'en:no-lactose', name: 'No lactose', aliases: ['lactose free', 'lactose-free'] },
    { id: 'en:eu-organic', name: 'EU Organic' },
    { id: 'en:usda-organic', name: 'USDA Organic' },
    { id: 'en:rainforest-alliance', name: 'Rainforest Alliance' },
    { id: 'en:made-in-france', name: 'Made in France' },
    { id: 'en:whole-grain', name: 'Whole grain' },
    { id: 'en:low-fat', name: 'Low fat' },
    { id: 'en:low-sugar', name: 'Low sugar' },
    { id: 'en:low-sodium', name: 'Low sodium' },
    { id: 'en:high-proteins', name: 'High proteins' },
    { id: 'en:high-fibres', name: 'High fibres', aliases: ['high fiber', 'high-fiber'] },
    {
      id: 'en:no-palm-oil',
      name: 'No palm oil',
      aliases: ['palm oil free', 'palm-oil-free', 'without palm oil'],
    },
    { id: 'en:made-in-germany', name: 'Made in Germany' },
  ],

  /**
   * The 14 allergens Open Food Facts recognizes as tags. Per-nut and per-grain terms (almonds,
   * hazelnuts, wheat, rye, lactose, …) have no allergen key upstream — they are ingredients, not
   * allergen tags — so they are absent rather than mapped onto a broader tag they do not mean.
   */
  allergens: [
    { id: 'en:gluten', name: 'Gluten' },
    { id: 'en:milk', name: 'Milk' },
    { id: 'en:eggs', name: 'Eggs' },
    { id: 'en:fish', name: 'Fish' },
    { id: 'en:crustaceans', name: 'Crustaceans', aliases: ['shellfish'] },
    { id: 'en:peanuts', name: 'Peanuts' },
    { id: 'en:soybeans', name: 'Soybeans' },
    { id: 'en:celery', name: 'Celery' },
    { id: 'en:mustard', name: 'Mustard' },
    { id: 'en:sesame-seeds', name: 'Sesame seeds' },
    { id: 'en:sulphur-dioxide-and-sulphites', name: 'Sulphur dioxide and sulphites' },
    { id: 'en:lupin', name: 'Lupin' },
    { id: 'en:molluscs', name: 'Molluscs' },
    { id: 'en:nuts', name: 'Nuts', aliases: ['tree nuts', 'tree-nuts'] },
  ],

  additives: [
    { id: 'en:e100', name: 'E100 Curcumin' },
    { id: 'en:e102', name: 'E102 Tartrazine' },
    { id: 'en:e110', name: 'E110 Sunset yellow FCF' },
    { id: 'en:e120', name: 'E120 Cochineal' },
    { id: 'en:e122', name: 'E122 Azorubine' },
    { id: 'en:e124', name: 'E124 Ponceau 4R' },
    { id: 'en:e129', name: 'E129 Allura red AC' },
    { id: 'en:e131', name: 'E131 Patent blue V' },
    { id: 'en:e133', name: 'E133 Brilliant blue FCF' },
    { id: 'en:e160a', name: 'E160a Carotenes' },
    { id: 'en:e200', name: 'E200 Sorbic acid' },
    { id: 'en:e202', name: 'E202 Potassium sorbate' },
    { id: 'en:e210', name: 'E210 Benzoic acid' },
    { id: 'en:e211', name: 'E211 Sodium benzoate' },
    { id: 'en:e220', name: 'E220 Sulphur dioxide' },
    { id: 'en:e250', name: 'E250 Sodium nitrite' },
    { id: 'en:e251', name: 'E251 Sodium nitrate' },
    { id: 'en:e300', name: 'E300 Ascorbic acid (Vitamin C)' },
    { id: 'en:e301', name: 'E301 Sodium ascorbate' },
    { id: 'en:e306', name: 'E306 Tocopherols (Vitamin E)' },
    { id: 'en:e322', name: 'E322 Lecithins' },
    { id: 'en:e322i', name: 'E322i Soya lecithin' },
    { id: 'en:e330', name: 'E330 Citric acid' },
    { id: 'en:e331', name: 'E331 Sodium citrates' },
    { id: 'en:e407', name: 'E407 Carrageenan' },
    { id: 'en:e412', name: 'E412 Guar gum' },
    { id: 'en:e414', name: 'E414 Acacia gum' },
    { id: 'en:e415', name: 'E415 Xanthan gum' },
    { id: 'en:e420', name: 'E420 Sorbitol' },
    { id: 'en:e421', name: 'E421 Mannitol' },
    { id: 'en:e422', name: 'E422 Glycerol' },
    { id: 'en:e440', name: 'E440 Pectins' },
    { id: 'en:e450', name: 'E450 Diphosphates' },
    { id: 'en:e471', name: 'E471 Mono- and diglycerides of fatty acids' },
    { id: 'en:e500', name: 'E500 Sodium carbonates' },
    { id: 'en:e503', name: 'E503 Ammonium carbonates' },
    { id: 'en:e621', name: 'E621 Monosodium glutamate (MSG)' },
    { id: 'en:e627', name: 'E627 Disodium guanylate' },
    { id: 'en:e631', name: 'E631 Disodium inosinate' },
    { id: 'en:e951', name: 'E951 Aspartame' },
    { id: 'en:e952', name: 'E952 Cyclamic acid' },
    { id: 'en:e954', name: 'E954 Saccharin' },
    { id: 'en:e955', name: 'E955 Sucralose' },
    { id: 'en:e960', name: 'E960 Steviol glycosides' },
  ],

  countries: [
    { id: 'en:france', name: 'France' },
    { id: 'en:united-states', name: 'United States' },
    { id: 'en:germany', name: 'Germany' },
    { id: 'en:united-kingdom', name: 'United Kingdom' },
    { id: 'en:spain', name: 'Spain' },
    { id: 'en:italy', name: 'Italy' },
    { id: 'en:belgium', name: 'Belgium' },
    { id: 'en:netherlands', name: 'Netherlands' },
    { id: 'en:switzerland', name: 'Switzerland' },
    { id: 'en:canada', name: 'Canada' },
    { id: 'en:australia', name: 'Australia' },
    { id: 'en:brazil', name: 'Brazil' },
    { id: 'en:china', name: 'China' },
    { id: 'en:india', name: 'India' },
    { id: 'en:japan', name: 'Japan' },
    { id: 'en:mexico', name: 'Mexico' },
    { id: 'en:portugal', name: 'Portugal' },
    { id: 'en:poland', name: 'Poland' },
    { id: 'en:austria', name: 'Austria' },
    { id: 'en:sweden', name: 'Sweden' },
    { id: 'en:denmark', name: 'Denmark' },
    { id: 'en:norway', name: 'Norway' },
    { id: 'en:finland', name: 'Finland' },
    { id: 'en:argentina', name: 'Argentina' },
    { id: 'en:south-africa', name: 'South Africa' },
    { id: 'en:new-zealand', name: 'New Zealand' },
    { id: 'en:singapore', name: 'Singapore' },
    { id: 'en:south-korea', name: 'South Korea' },
    { id: 'en:russia', name: 'Russia' },
    { id: 'en:turkey', name: 'Turkey' },
  ],

  /**
   * Bare digits, matching the bare grade letters `nutrition_grades` emits and the value
   * `off_search_products` accepts for `nova_group`. The `en:`-prefixed form these once carried was
   * not a valid filter value anywhere: the tool's own Zod enum rejects it outright, and while the
   * tag backend normalizes `nova_groups_tags=en:1` to the same 136,019 matches as `=1`, the text
   * backend does not — `nova_group:en:1` is live-verified answering zero hits flagged
   * `is_count_exact: true`, a confident false "no such product" rather than an error.
   */
  nova_groups: [
    { id: '1', name: 'NOVA 1 — Unprocessed or minimally processed foods' },
    { id: '2', name: 'NOVA 2 — Processed culinary ingredients' },
    { id: '3', name: 'NOVA 3 — Processed foods' },
    { id: '4', name: 'NOVA 4 — Ultra-processed food and drink products' },
  ],

  nutrition_grades: [
    { id: 'a', name: 'Nutri-Score A — Highest nutritional quality' },
    { id: 'b', name: 'Nutri-Score B — Good nutritional quality' },
    { id: 'c', name: 'Nutri-Score C — Average nutritional quality' },
    { id: 'd', name: 'Nutri-Score D — Below average nutritional quality' },
    { id: 'e', name: 'Nutri-Score E — Lowest nutritional quality' },
  ],
};

/* -------------------------------------------------------------------------- */
/* Service                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * search-a-licious taxonomy name per facet: the plural names its 2.x configuration declares
 * (`data/config/openfoodfacts.yml`). The autocomplete answers a name it does not serve — the
 * singular names 1.x used among them — with HTTP 200 and an empty option list, so a rename reads as
 * every term missing; `vocabularyAnswers` tells that apart from a genuine miss. 2.x also lists a
 * `nova_groups` taxonomy, but `nova_groups` and `nutrition_grades` stay embedded: both vocabularies
 * are closed and complete above, so the embedded entries are the whole truth for them rather than
 * a sample, and a lookup would only add a request.
 */
const LIVE_TAXONOMY_NAME = {
  categories: 'categories',
  labels: 'labels',
  allergens: 'allergens',
  additives: 'additives',
  countries: 'countries',
  origins: 'origins',
  ingredients: 'ingredients',
} as const satisfies Partial<Record<Facet, string>>;

/** A facet the live autocomplete serves, and so one whose values `canonicalizeTag` confirms. */
export type LiveFacet = keyof typeof LIVE_TAXONOMY_NAME;

/**
 * A term each live facet's vocabulary holds, which `vocabularyAnswers` asks for when a lookup
 * comes back empty. A nonempty answer distinguishes a genuine miss from a silent vocabulary.
 */
const KNOWN_TERM = {
  categories: 'skyr',
  labels: 'demeter',
  allergens: 'kiwi',
  additives: 'e171',
  countries: 'kenya',
  origins: 'italy',
  ingredients: 'inulin',
} as const satisfies Record<LiveFacet, string>;

/**
 * How long a facet's verdict — its vocabulary answers, or answers nothing even for its
 * `KNOWN_TERM` — stands before an empty lookup checks again. It caps the check at one request per
 * facet per period, and bounds how long a vocabulary that stops answering after a check (or after
 * any answer) has its empty lookups read as genuine misses.
 */
const VOCABULARY_VERDICT_TTL_MS = 5 * 60_000;

/**
 * One live suggestion: `name` is the tag's display name, and `text`, present when the term matched
 * one of the tag's synonyms rather than its name, is that synonym (`en:dairies` is named "Dairies"
 * and answers `milk` by "Milk products"). Browsing lists `name`; the accept rule and the match
 * rule (`holds`) read the text the term matched.
 */
type LiveSuggestion = TaxonomyEntry & { text?: string };

/**
 * What the no-match notice adds for a facet whose tag IDs take a form a term may not, live
 * 2026-11-30: categories mostly plural, ingredients singular, additives E-numbers. The other facets
 * get the matching advice alone.
 */
const NO_MATCH_HINT: Partial<Record<LiveFacet, string>> = {
  categories: 'many category tags are plural ("kombucha" resolves to en:kombuchas)',
  ingredients: 'ingredient IDs are singular ("oats" finds nothing, "oat" resolves to en:oat)',
  additives: 'additives are listed by E-number ("e171" resolves to en:e171)',
};

/** The name or synonym a live suggestion's term matched. */
const matchedText = (suggestion: LiveSuggestion): string => suggestion.text ?? suggestion.name;

function isLiveFacet(facet: Facet): facet is LiveFacet {
  return facet in LIVE_TAXONOMY_NAME;
}

function isSampled(facet: Facet): facet is SampledFacet {
  return facet in TAXONOMY;
}

/** The offline sample a live facet's values are checked against first: none for `ingredients` or `origins`. */
function sampleOf(facet: LiveFacet): readonly EmbeddedEntry[] {
  return isSampled(facet) ? TAXONOMY[facet] : [];
}

/**
 * Letters search-a-licious 2.x's `asciifolding` filter folds that Unicode decomposition leaves
 * whole, each to what it becomes: live 2026-11-30 `boeuf` answers "Bœufs bourguignons". A `Map`,
 * since the text it is read for comes from the caller.
 */
const LETTER_FOLDS: ReadonlyMap<string, string> = new Map([
  ['œ', 'oe'],
  ['æ', 'ae'],
  ['ß', 'ss'],
  ['ø', 'o'],
  ['ł', 'l'],
  ['đ', 'd'],
]);

/** Any letter `LETTER_FOLDS` folds. */
const FOLDED_LETTER = new RegExp(`[${[...LETTER_FOLDS.keys()].join('')}]`, 'g');

/**
 * Text as search-a-licious 2.x compares a term with a tag's name or synonym, its words kept apart:
 * lowercased, accents and other combining marks dropped, the `LETTER_FOLDS` letters folded, and
 * each run of characters other than letters and digits read as one space — live 2026-11-30 `creme`
 * answers "crème anglaise", and `plant based sausage with tofu vegan` answers "Plant-based sausage
 * with tofu (vegan)". Each character is decomposed on its own, which keeps the cost linear in the
 * text's length.
 */
function folded(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{ASCII}]/gu, (char) => char.normalize('NFD'))
    .replace(/\p{M}/gu, '')
    .replace(FOLDED_LETTER, (letter) => LETTER_FOLDS.get(letter) ?? letter)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * A search term as the match rule reads it: its `folded` words, and the same with the spaces
 * between them dropped, as 2.x compares — live 2026-11-30 `plantbased` answers what `plant based`
 * does, and `e 171` answers en:e171.
 */
type MatchTerm = { words: string; joined: string };

function matchTerm(term: string): MatchTerm {
  const words = folded(term);
  return { words, joined: words.replaceAll(' ', '') };
}

/**
 * The match rule, one for the offline sample and the live answer: `text` holds the term when, both
 * `folded`, the term is a substring of it, or, with the spaces dropped from both, the text runs on
 * with the term from the start of one of its words. So `creme` holds in "Crème brûlée" and
 * `plantbased` in "Plant-based foods", while `sand` does not hold in "Fruits and vegetables", which
 * only a join inside a word would give. A term that folds to no letter or digit holds nowhere.
 * Wider than the accept rule (`confirmedTag`): it decides what is listed, never what is confirmed.
 */
function holds(text: string, term: MatchTerm): boolean {
  if (!term.joined) return false;
  const words = folded(text);
  if (words.includes(term.words)) return true;
  const joined = words.replaceAll(' ', '');
  let start = 0;
  for (const word of words.split(' ')) {
    if (joined.startsWith(term.joined, start)) return true;
    start += word.length;
  }
  return false;
}

/**
 * The facet's documented match rule for an embedded entry: `holds` against tag ID, display name,
 * or one of the human synonyms the canonical ID does not spell out.
 */
function matchesTerm(entry: EmbeddedEntry, term: MatchTerm): boolean {
  return (
    holds(entry.id, term) ||
    holds(entry.name, term) ||
    (entry.aliases?.some((alias) => holds(alias, term)) ?? false)
  );
}

/** The same rule for a live suggestion: against its tag ID or the name or synonym it matched. */
function matchesLive(suggestion: LiveSuggestion, term: MatchTerm): boolean {
  return holds(suggestion.id, term) || holds(matchedText(suggestion), term);
}

/**
 * The entries of a closed facet a term matches: the one whose ID it is, in either case, alone, else
 * every entry the match rule holds. A Nutri-Score ID is a letter that other grades' names contain
 * (`e` is in all five), so the match rule alone lists those ahead of the grade asked for.
 */
function closedMatches(entries: readonly EmbeddedEntry[], term: string): readonly EmbeddedEntry[] {
  const id = term.toLowerCase();
  const named = entries.find((entry) => entry.id === id);
  if (named) return [named];
  const match = matchTerm(term);
  return entries.filter((entry) => matchesTerm(entry, match));
}

/** Public projection: aliases widen what resolves, never what the caller is handed. */
const toTag = ({ aliases: _aliases, ...tag }: EmbeddedEntry): TaxonomyEntry => tag;

/** A live suggestion as browsing lists it: its tag ID and display name. */
const toListed = ({ id, name }: LiveSuggestion): TaxonomyEntry => ({ id, name });

/**
 * Stable-sorts the live suggestions whose ID is the term itself as a tag — `en:<slug>`,
 * `en:<slug>s`, or `en:<slug>es`, where the slug is the lowercased term with whitespace runs
 * hyphenated, the normalization tag IDs use — ahead of the rest, which keep upstream order. Only
 * an equal ID moves, so a compound that merely shares a word (`en:red-lentils` for "lentil") stays
 * where upstream put it. Nothing is added or dropped. Wider than the accept rule
 * (`confirmedTag`), which lifts the one tag it confirms to the front of the whole list: this
 * orders the live portion behind it, so every exact or plural ID still precedes the compounds when
 * a term has several, or when the rule confirms none (`chees` → `en:cheeses`).
 */
function rankExactTagFirst(live: TaxonomyEntry[], term: string): TaxonomyEntry[] {
  const slug = term.toLowerCase().replace(/\s+/g, '-');
  const exact = new Set([`en:${slug}`, `en:${slug}s`, `en:${slug}es`]);
  return [
    ...live.filter((entry) => exact.has(entry.id)),
    ...live.filter((entry) => !exact.has(entry.id)),
  ];
}

/**
 * The tags led by the `confirmed` one, the rest keeping their order. A tag the list holds moves to
 * the front. One the match rule (`holds`) dropped is added there as the `sample` lists it, or else
 * as the live answer did: the accept rule reads a value as Product Opener builds a tag ID from it,
 * which drops some characters the match rule keeps, so `½ semi skimmed milk` confirms
 * en:semi-skimmed-milk, which holds no fraction sign.
 */
function confirmedFirst(
  tags: TaxonomyEntry[],
  confirmed: LiveSuggestion | undefined,
  sample: readonly EmbeddedEntry[],
): TaxonomyEntry[] {
  if (!confirmed) return tags;
  const held = tags.find((tag) => tag.id === confirmed.id);
  if (held) return [held, ...tags.filter((tag) => tag !== held)];
  const embedded = sample.find((entry) => entry.id === confirmed.id);
  return [embedded ? toTag(embedded) : toListed(confirmed), ...tags];
}

/* -------------------------------------------------------------------------- */
/* Tag-value canonicalization                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Why a live lookup settled nothing, and the wait in whole seconds when one is known.
 *
 * - `budget_spent` — this server's own taxonomy budget refused the lookup, so nothing was sent;
 *   `retryAfter` is the time until the budget frees a slot.
 * - `rate_limited` — Open Food Facts answered 429; `retryAfter` is its `Retry-After`, when it sent
 *   one that reads.
 * - `unavailable` — anything else: unreachable, a 5xx, a timeout, a malformed or timed-out answer,
 *   a refusal, or a lookup deadline that ran out.
 */
export type LookupFailure =
  | { cause: 'budget_spent'; retryAfter: number }
  | { cause: 'rate_limited'; retryAfter?: number }
  | { cause: 'unavailable' };

/**
 * The value to quote into an exact tag clause, and how it was arrived at.
 *
 * - `vocabulary` — an Open Food Facts tag has exactly this ID: the offline sample or the live
 *   autocomplete confirmed it.
 * - `normalized` — only local normalization was applied, and `reason` says why nothing confirmed
 *   it: the vocabulary answered with no exact entry (`no_match`), or it could not be consulted
 *   (`lookup_failed`, with its `LookupFailure`). A caller that must not send an unconfirmed value
 *   (an exclusion, which a wrong value turns into a silent no-op) refuses anything but
 *   `vocabulary`.
 */
export type CanonicalTag =
  | { value: string; resolution: 'vocabulary' }
  | { value: string; resolution: 'normalized'; reason: 'no_match'; candidates?: readonly string[] }
  | ({ value: string; resolution: 'normalized'; reason: 'lookup_failed' } & LookupFailure);

/**
 * Classifies a failed live lookup. Only the budget refusal's type tells it apart from an upstream
 * 429: both arrive as the declared `rate_limited` failure. A budget refusal always carries its
 * wait, as the seconds until a slot frees; an upstream 429 carries one only when Open Food Facts
 * sent a readable `Retry-After`.
 */
function lookupFailure(error: unknown): LookupFailure {
  if (error instanceof BudgetExhaustedError) {
    return { cause: 'budget_spent', retryAfter: error.retryAfter };
  }
  if (error instanceof McpError && error.data?.reason === 'rate_limited') {
    const retryAfter = error.data.retryAfter;
    return typeof retryAfter === 'number'
      ? { cause: 'rate_limited', retryAfter }
      : { cause: 'rate_limited' };
  }
  return { cause: 'unavailable' };
}

/**
 * The notice for a search the live lookup failed, so answered from the offline sample, or with
 * nothing for a facet that has none; `listed` says which. Only an unavailable vocabulary is blamed
 * on the vocabulary, with the failure's own message: a spent budget sent nothing, and a 429 is a
 * limit to wait out. Each names its wait when one is known. `unchecked` marks a failure of the
 * check that follows an empty answer (`vocabularyAnswers`): the term's own lookup was sent and
 * answered nothing, and what went unchecked is whether the vocabulary answers at all.
 */
function fallbackNotice(
  failure: LookupFailure,
  facet: string,
  message: string,
  listed: string,
  status: Exclude<LiveAnswer['status'], 'answered'>,
): string {
  const unchecked =
    status === 'multilingual'
      ? `the multilingual ${facet} lookup went unchecked`
      : status !== 'failed'
        ? `the live ${facet} vocabulary, which answered nothing for this term, could not be checked against a term it holds`
        : `the live ${facet} vocabulary went unchecked`;
  switch (failure.cause) {
    case 'budget_spent':
      return `This server's own per-minute taxonomy budget is spent, so ${status === 'failed' ? 'nothing was sent to Open Food Facts and ' : ''}${unchecked}. ${listed} A lookup slot frees in about ${failure.retryAfter} s; retry then for an authoritative answer.`;
    case 'rate_limited':
      return `Open Food Facts is rate-limiting this server's taxonomy lookups (HTTP 429), so ${unchecked}. ${listed} ${failure.retryAfter === undefined ? 'Retry in about a minute for an authoritative answer.' : `Open Food Facts asked for a wait of ${failure.retryAfter} s; retry then for an authoritative answer.`}`;
    case 'unavailable':
      return `The live Open Food Facts ${facet} vocabulary could not be reached or gave no usable answer (${message}). ${listed} Retry for an authoritative answer.`;
    default: {
      const unhandled: never = failure;
      throw new Error(`Unhandled lookup failure: ${JSON.stringify(unhandled)}`);
    }
  }
}

/**
 * Slugs text the way Product Opener builds a tag ID from it under its default normalization, which
 * keeps accents (`ÉPICERIE Fine` → `épicerie-fine`): the slug of a taxonomy value it cannot match.
 */
export function slugTagValue(text: string): string {
  return tagIdOf(text, false);
}

/**
 * Whether a brand value names a brand. Punctuation can: the text index holds 13 products under the
 * brand `-` (2026-12-15). A bare language prefix names none, and neither does punctuation the live
 * search would split or cut (`breaksLiveSearch`), which no stored brand was found to be.
 */
export function namesBrand(value: string): boolean {
  if (brandKeys(value).length > 0) return true;
  const name = value.trim().replace(LANGUAGE_PREFIX, '');
  return /[^\s\p{Cc}\p{Default_Ignorable_Code_Point}]/u.test(name) && !breaksLiveSearch(name);
}

/**
 * The IDs `/api/v2/search` matches a brand under, any of which matches: the brand as given, which
 * Product Opener canonicalizes (a brand outside its taxonomy to that spelling under `xx:`, as newer
 * records store it), then, as `xx:<key>!`, each of the brand's keys (`brandKeys`) that spells it
 * differently, then the exact alternative spellings contributors may have typed.
 *
 * A brand that endpoint would read as syntax (`holdsLiveSyntax`) never goes as given. One led by a
 * hyphen, and one that keys to nothing, goes as its exact stored tag (`-196` → `xx:-196!`, `-` →
 * `xx:-!`). One that endpoint would split or cut (`breaksLiveSearch`) goes under its keys alone. For
 * a brand `namesBrand` accepts.
 */
export function brandLiveIds(value: string): [string, ...string[]] {
  const given = value.trim();
  const [key, ...synonyms] = brandKeys(given);
  const typed = `xx:${given.replace(LANGUAGE_PREFIX, '')}!`;
  if (key === undefined) return [typed];
  if (breaksLiveSearch(given)) return [`xx:${key}!`, ...synonyms.map((other) => `xx:${other}!`)];
  if (holdsLiveSyntax(given)) return [typed, ...[key, ...synonyms].map((id) => `xx:${id}!`)];
  const name = given.replace(LANGUAGE_PREFIX, '');
  const ids = new Set([key, ...synonyms, ...typedBrandNames(name, [key, ...synonyms])]);
  ids.delete(given);
  return [given, ...Array.from(ids, (id) => `xx:${id}!`)];
}

/** A key can also occur as typed text, with spaces where the slug has hyphens. */
function typedBrandNames(name: string, keys: readonly string[]): string[] {
  const names = new Set([name, ...keys, ...keys.map((key) => key.replaceAll('-', ' '))]);
  return [...names].flatMap(nameSpellings);
}

/**
 * `toId(text)`, then `toId` of the text's whole-string lowercase when that spells it differently.
 * `toId` lowercases one character at a time, as Product Opener does, so a word-final capital sigma
 * becomes `σ`; a whole-string `toLowerCase()` makes it the `ς` that text typed in lowercase keeps.
 * Every text without a word-final capital sigma has one ID.
 */
function withFinalSigma(text: string, toId: (text: string) => string): [string] | [string, string] {
  const id = toId(text);
  const finalSigma = toId(streamSafeNfc(text).toLowerCase());
  return finalSigma === id ? [id] : [id, finalSigma];
}

/**
 * The IDs the text index can hold a brand under, any of which a text search matches: the brand as
 * given under `xx:` (one language prefix dropped), as newer records store a brand outside the
 * taxonomy, then each of its keys (`brandKeys`) bare, as records indexed before the prefix carry
 * a slug, and under `xx:`. A key folds sigma (`όλυμποσ`), but a stored slug keeps the `ς` of a name
 * typed in lowercase, so a key with a word-final `σ` also goes with `ς`, which a whole-string
 * lowercase places by Unicode's final-sigma rule. Live 2026-11-24 the index holds Όλυμπος under
 * `όλυμπος` (10 products), none under `όλυμποσ`, and 36 under `xx:ΌΛΥΜΠΟΣ` or `xx:Όλυμπος`; and Heinz
 * under `xx:heinz` (3,157) and `heinz` (523). A brand that keys to nothing goes under its `xx:` form
 * alone, which matches nothing rather than dropping the filter.
 */
export function brandTextIds(value: string): [string, ...string[]] {
  const name = value.trim().replace(LANGUAGE_PREFIX, '');
  const typed = `xx:${name}`;
  // Unlike a curly quote, U+02BC survives tag slugging. Keep both stored keys.
  const keys = [...brandKeys(value)];
  if (name.includes('ʼ')) keys.push(...brandKeys(value.replaceAll('ʼ', "'")));
  const keyed = keys.flatMap((key) =>
    slugSpellings(key).flatMap((spelling) => [spelling, `xx:${spelling}`]),
  );
  const ids = new Set(keyed);
  for (const spelling of typedBrandNames(name, keys)) ids.add(`xx:${spelling}`);
  ids.delete(typed);
  return [typed, ...ids];
}

/**
 * The tag ID Product Opener would store for a taxonomy value it cannot match: the value's language
 * prefix (English when it carries none) and the slug of the rest (`US` → `en:us`,
 * `EN:Organic` → `en:organic`).
 */
function normalizeTaxonomyValue(value: string): string {
  const prefix = LANGUAGE_PREFIX.exec(value);
  return `${(prefix?.[1] ?? 'en').toLowerCase()}:${slugTagValue(prefix ? value.slice(prefix[0].length) : value)}`;
}

/**
 * The IDs the text index can hold a taxonomy value under, any of which a text search matches: the
 * ID Product Opener would normalize it to, then, when a whole-string lowercase spells it
 * differently, the ID of that lowercase. A record's tag comes from the text it was entered as, so
 * an all-caps value ending in a capital sigma normalizes with `σ` (`EL:ΣΑΛΑΤΕΣ` → `el:σαλατεσ`)
 * while one typed in lowercase keeps `ς` (`el:σαλατες`). Live 2026-11-24 the index holds every
 * `el:` category ending in a final sigma under `ς` and none under `σ`, so `EL:ΧΥΜΌΣ` matches its
 * products only through the second ID. Every value without a word-final capital sigma has one ID.
 */
export function taxonomyTextIds(value: string): [string] | [string, string] {
  return withFinalSigma(value.trim(), normalizeTaxonomyValue);
}

/**
 * The IDs `/api/v2/search` matches a taxonomy value under, any of which matches: the value as given,
 * which Product Opener canonicalizes itself, unless that endpoint would read part of it as syntax
 * (`holdsLiveSyntax`). Such a value goes as the IDs the text index gets (`taxonomyTextIds`), which
 * hold none: names carry commas and hyphens ("L-Glutamic acid, monosodium salt", "-50% de sucre"),
 * and Product Opener finds a name by the same ID (live 2026-12-15:
 * `en:l-glutamic-acid-monosodium-salt` matched 335 Maggi products). For a value that is one tag
 * (`readTagOperators`).
 */
export function taxonomyLiveIds(value: string): [string] | [string, string] {
  return holdsLiveSyntax(value) ? taxonomyTextIds(value) : [value.trim()];
}

/**
 * Endings after which English forms a plural with `es` (tomato → tomatoes, peach → peaches,
 * glass → glasses). Any other `es` plural is a word ending in `e` plus `s`, so accepting `es`
 * after any stem resolves a truncated word to a different tag: live 2026-09-23, the autocomplete
 * answers `ric` with `en:rices` and `chees` with `en:cheeses`, while Product Opener counts
 * `categories_tags=en:ric` as 0.
 */
const ES_PLURAL_STEM = /(?:ss|x|z|ch|sh|o)$/;

/** A display name reduced for equality: lowercase, hyphens read as spaces, spacing collapsed. */
function comparableName(text: string): string {
  return text.toLowerCase().replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * A trimmed taxonomy value as the accept rule compares entries to it: `normalized`, the tag ID
 * Product Opener would normalize it to; `ids`, its `taxonomyTextIds`: that ID, then any final-ς ID
 * an entry built from a name written in lowercase carries (`EL:ΣΑΛΑΤΕΣ` → `el:σαλατεσ`, then
 * `el:σαλατες`); and its name with any language prefix stripped, reduced for equality.
 */
type AcceptKey = { normalized: string; ids: readonly string[]; name: string };

function acceptKey(trimmed: string): AcceptKey {
  const ids = taxonomyTextIds(trimmed);
  return {
    normalized: ids[0],
    ids,
    name: comparableName(trimmed.replace(LANGUAGE_PREFIX, '')),
  };
}

/**
 * The accept rule: the one vocabulary entry a taxonomy value names, or `undefined`.
 * `canonicalizeTag` and `search()` both settle on it, so the tag browsing lists first is the one a
 * filter on the same value resolves to. In order: an entry of the offline `sample` whose ID is one
 * of the value's `ids` or whose name equals the value's; then, from the `live` answer, an entry
 * whose ID is one of them, the normalized one first, one whose matched text equals it — the
 * autocomplete's `text`, the synonym the term matched, never the display name — and one whose ID
 * is the normalized value's plural. Embedded aliases take no part: they are wider than upstream
 * synonyms.
 *
 * The plural rule is live-only because the autocomplete answers `nut` with
 * `{id: en:nuts, text: Nuts}`, whose name is the plural, while Product Opener canonicalizes
 * `en:nut` to `en:nuts` itself (and counts `en:chocolate` exactly as `en:chocolates`). The plural
 * is the value plus `s`, or plus `es` only after an `ES_PLURAL_STEM` ending — narrower than
 * `rankExactTagFirst`, which only ranks and never resolves. A first match settles each step, so
 * the answer is single-valued.
 */
function confirmedTag(
  key: AcceptKey,
  sample: readonly TaxonomyEntry[],
  live: readonly LiveSuggestion[] = [],
): LiveSuggestion | undefined {
  const named = (text: string) => comparableName(text) === key.name;
  const sampled = sample.find((entry) => key.ids.includes(entry.id) || named(entry.name));
  if (sampled) return sampled;

  const plurals = new Set([
    `${key.normalized}s`,
    ...(ES_PLURAL_STEM.test(key.normalized) ? [`${key.normalized}es`] : []),
  ]);
  return (
    key.ids.map((id) => live.find((entry) => entry.id === id)).find(Boolean) ??
    live.find((entry) => named(matchedText(entry))) ??
    live.find((entry) => plurals.has(entry.id))
  );
}

/**
 * A taxonomy value the offline sample did not confirm, as the live lookup needs it: the trimmed
 * input, the autocomplete term, and the accept rule's key.
 */
type LiveLookupValue = {
  trimmed: string;
  term: string;
  key: AcceptKey;
};

/**
 * Whether a facet's vocabulary answers, as `vocabularyAnswers` settles it after an empty lookup:
 * `answers` — it does, so the empty lookup is a genuine miss; `silent` — it answered nothing even
 * for its `KNOWN_TERM`; `failed` — the check itself could not be made, with why.
 */
type VocabularyCheck =
  | { status: 'answers' }
  | { status: 'silent' }
  | { status: 'failed'; failure: LookupFailure; message: string };

/** The check a caller's lookup deadline left no time for: nothing is sent. */
const CHECK_OUT_OF_TIME: VocabularyCheck = {
  status: 'failed',
  failure: { cause: 'unavailable' },
  message: 'the lookup deadline ran out before the vocabulary could be checked',
};

/**
 * A live lookup as `canonicalizeTag` and `search()` both read it: `answered`, with its suggestions
 * (an empty list only when the vocabulary is known to answer); or not, with the failure and its
 * message — `failed` when the lookup itself failed, `unchecked` when it answered nothing and the
 * check that follows could not be made, `silent` when that check answered nothing too.
 */
type LiveAnswer =
  | { status: 'answered'; suggestions: LiveSuggestion[] }
  | {
      status: 'failed' | 'unchecked' | 'silent' | 'multilingual';
      failure: LookupFailure;
      message: string;
    };

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Most resolutions kept in process. Keys are caller-supplied values, so the cache is bounded and
 * evicts oldest-first; at a few dozen bytes an entry the bound costs nothing.
 */
const MAX_CANONICAL_CACHE_ENTRIES = 500;

export type TaxonomySearchResult = {
  facet: string;
  tags: TaxonomyEntry[];
  /**
   * Full facet size before any search filter. Present only for the closed vocabularies, whose
   * entries are enumerable here. The live facets have no knowable total — the autocomplete endpoint
   * reports no match count and cannot be enumerated — and reporting the offline sample size as the
   * facet total is what presented 79 entries as the size of the Open Food Facts category taxonomy.
   */
  total_in_facet?: number;
  /**
   * True when the live lookup settled nothing, so `tags` and `matched_in_facet` cover the offline
   * sample alone: a page that runs out is not the end of the vocabulary's list.
   */
  lookup_failed?: true;
  /**
   * Count of the whole list `tags` is a page of: the entries matching the search term, or every
   * entry listed without one. Paging and the truncation decision read it, so a filtered result is
   * never measured against the full facet size. Absent when there was no list to count: a failed
   * lookup of a term the offline sample holds nothing for, or a facet with no sample and no term.
   * So 0 always means the vocabulary answered and nothing matched.
   */
  matched_in_facet?: number;
  /**
   * Agent-facing caveat about how this answer was produced — that the vocabulary listed is the
   * offline sample, or that a facet with none lists nothing without a search term, that the live
   * vocabulary went unchecked and why (unreachable or no usable answer, an answer of nothing even
   * for a term it holds, Open Food Facts rate-limiting this server, or this server's own taxonomy
   * budget spent, with the wait when one is known), or that nothing matched. Absent when the live
   * resolution answered normally.
   */
  notice?: string;
};

export class TaxonomyService {
  /**
   * Key on every candidate ID (including final ς) and the name used for exact matches.
   * "lait!" and "lait" share a slug, but only the latter confirms the French name for milk.
   * Failed lookups are never stored.
   */
  private readonly canonicalCache = new Map<string, CanonicalTag>();
  /** Live lookups in flight, keyed as `canonicalCache` is, removed once each settles. */
  private readonly inFlightLookups = new Map<string, Promise<CanonicalTag>>();
  /**
   * Per facet, whether its vocabulary answers and since when: set by the check after an empty
   * lookup, and to answering by any lookup that answers something. Read for
   * `VOCABULARY_VERDICT_TTL_MS`.
   */
  private readonly vocabularyVerdicts = new Map<LiveFacet, { answers: boolean; at: number }>();
  /** The `vocabularyAnswers` check in flight per facet, removed once it settles. */
  private readonly inFlightChecks = new Map<LiveFacet, Promise<VocabularyCheck>>();

  constructor(private readonly off: OpenFoodFactsService) {}

  /**
   * Canonicalize one taxonomy value before it is quoted into an exact tag clause. It is confirmed by
   * the accept rule (`confirmedTag`) against the offline sample first, then the live autocomplete;
   * an `ingredients` value, which has no sample, always takes the lookup. So a synonym (`US` →
   * `en:united-states`, `eggs` → `en:egg`) or singular (`en:peanut` → `en:peanuts`, `en:nut` →
   * `en:nuts`) resolves, and a prefix or partial match never does (`nutell` is not `nutella`, `US`
   * is not `USSR`). A brand has no vocabulary to confirm it and never comes here: its keys
   * (`brandKeys`) and the IDs each backend matches it under (`brandLiveIds`, `brandTextIds`) are
   * computed locally.
   *
   * Throws only when the caller cancels (`ctx.signal` aborted), so a cancellation ends the call
   * rather than reading as a failed lookup. Anything nothing confirms comes back normalized the way
   * Product Opener would store it, with the reason, and a failed lookup with its cause and any known
   * wait (see `LookupFailure`). An empty answer is a `no_match` only once the facet's vocabulary is
   * known to answer (`vocabularyAnswers`); when it answers nothing even for a term it holds, the
   * lookup failed, `unavailable`. Settled answers are cached in process per facet
   * and value, bounded at `MAX_CANONICAL_CACHE_ENTRIES`; a failed lookup is not, so the next search
   * retries it.
   * Concurrent calls for one value share a single lookup, and each call's lookup, the check after
   * an empty answer included, ends within `TAXONOMY_RETRY_DEADLINE_MS` of the call, a restarted one
   * included. A live lookup spends the taxonomy budget, not the search budget.
   */
  async canonicalizeTag(facet: LiveFacet, value: string, ctx: Context): Promise<CanonicalTag> {
    const deadlineAt = Date.now() + TAXONOMY_RETRY_DEADLINE_MS;
    const trimmed = value.trim();

    const key = acceptKey(trimmed);
    const offline = confirmedTag(key, sampleOf(facet));
    if (offline) return { value: offline.id, resolution: 'vocabulary' };

    const term = trimmed.replace(LANGUAGE_PREFIX, '').replace(/-/g, ' ').trim();
    return await this.lookUp(
      facet,
      { trimmed, term, key },
      JSON.stringify([facet, key.ids, key.name]),
      deadlineAt,
      ctx,
    );
  }

  /**
   * The cache, the shared lookup, and the live lookup of `canonicalizeTag`, for a value the
   * offline sample did not confirm. `deadlineAt` is when the caller's lookup budget runs out.
   */
  private async lookUp(
    facet: LiveFacet,
    value: LiveLookupValue,
    cacheKey: string,
    deadlineAt: number,
    ctx: Context,
  ): Promise<CanonicalTag> {
    const cached = this.canonicalCache.get(cacheKey);
    if (cached) return cached;

    /**
     * Concurrent calls for one value — an inclusion and an exclusion of the same allergen in one
     * search — share the lookup in flight. The entry leaves the map once the lookup settles, so a
     * failed one is retried by the next call just as an uncached one is. A shared lookup rejects
     * only when the caller that started it was cancelled; a joiner still waiting starts over with
     * what is left of its own budget, so the first one back owns the replacement lookup and the
     * rest join it. Joiners resume in the order they joined, so the owner of any lookup is the
     * earliest caller still waiting, and its budget never outlasts a joiner's. A joiner that is
     * itself cancelled ends at once, never waiting on the lookup or reading its answer.
     */
    const inFlight = this.inFlightLookups.get(cacheKey);
    if (inFlight) {
      return untilCancelled(inFlight, ctx.signal).catch((error: unknown) => {
        if (ctx.signal.aborted) throw error;
        if (this.inFlightLookups.get(cacheKey) === inFlight) this.inFlightLookups.delete(cacheKey);
        return this.lookUp(facet, value, cacheKey, deadlineAt, ctx);
      });
    }
    /**
     * A joiner is left nothing only by a cancellation landing at its owner's deadline; a request
     * then could not be answered in time, so none is sent.
     */
    if (deadlineAt - Date.now() <= 0) {
      return {
        value: value.key.normalized,
        resolution: 'normalized',
        reason: 'lookup_failed',
        cause: 'unavailable',
      };
    }
    const lookup = this.resolveLive(facet, value, cacheKey, deadlineAt, ctx);
    this.inFlightLookups.set(cacheKey, lookup);
    try {
      return await lookup;
    } finally {
      if (this.inFlightLookups.get(cacheKey) === lookup) this.inFlightLookups.delete(cacheKey);
    }
  }

  /**
   * The live half of `canonicalizeTag`: English and multilingual autocomplete, the accept rule
   * (`confirmedTag`) over the sample and its answer, and the cache write for a settled answer.
   */
  private async resolveLive(
    facet: LiveFacet,
    value: LiveLookupValue,
    cacheKey: string,
    deadlineAt: number,
    ctx: Context,
  ): Promise<CanonicalTag> {
    const { trimmed, term, key } = value;
    const { normalized } = key;
    const answer = await this.lookupTerm(facet, term, key, deadlineAt, ctx);
    if (answer.status !== 'answered') {
      const { failure } = answer;
      const details = {
        facet,
        value: trimmed,
        sent: normalized,
        cause: failure.cause,
        error: answer.message,
      };
      if (answer.status === 'silent') {
        ctx.log.error(
          'The live vocabulary answered nothing, even for a term it holds — sending the tag value normalized as unchecked, not as matching no tag',
          undefined,
          details,
        );
      } else {
        ctx.log.warning(
          'Tag value could not be checked against the live vocabulary — sending it normalized',
          details,
        );
      }
      return { value: normalized, resolution: 'normalized', reason: 'lookup_failed', ...failure };
    }

    const { confirmed, candidates } = answer;
    const resolved: CanonicalTag = confirmed
      ? { value: confirmed.id, resolution: 'vocabulary' }
      : {
          value: normalized,
          resolution: 'normalized',
          reason: 'no_match',
          ...(candidates && { candidates }),
        };

    if (this.canonicalCache.size >= MAX_CANONICAL_CACHE_ENTRIES) {
      const oldest = this.canonicalCache.keys().next().value;
      if (oldest !== undefined) this.canonicalCache.delete(oldest);
    }
    this.canonicalCache.set(cacheKey, resolved);
    return resolved;
  }

  /** English wins. A browse also keeps English prefix matches before slicing its page. */
  private async lookupTerm(
    facet: LiveFacet,
    term: string,
    key: AcceptKey,
    deadlineAt: number,
    ctx: Context,
    browse?: { offline: TaxonomyEntry[]; match: MatchTerm },
  ) {
    const english = await this.liveAnswer(facet, term, deadlineAt, ctx);
    if (english.status !== 'answered') return english;
    const confirmed = confirmedTag(key, sampleOf(facet), english.suggestions);
    if (
      confirmed ||
      (browse &&
        (browse.offline.length ||
          english.suggestions.some((entry) => matchesLive(entry, browse.match))))
    ) {
      return { ...english, confirmed, candidates: undefined };
    }
    const fallback = await this.liveAnswer(facet, term, deadlineAt, ctx, true);
    if (fallback.status !== 'answered') return { ...fallback, status: 'multilingual' as const };
    const exact = new Map<string, LiveSuggestion>();
    for (const entry of fallback.suggestions) {
      if (comparableName(matchedText(entry)) === key.name) exact.set(entry.id, entry);
    }
    return {
      ...fallback,
      confirmed: exact.size === 1 ? exact.values().next().value : undefined,
      candidates: exact.size > 1 ? [...exact.keys()] : undefined,
    };
  }

  /**
   * One live lookup of `term` as both `canonicalizeTag` and `search()` read it. An answer with
   * suggestions records that the facet's vocabulary answers; an empty one counts as an answer only
   * once `vocabularyAnswers` confirms the vocabulary answers at all, since search-a-licious answers
   * a taxonomy it does not serve with the same HTTP 200 and empty list as a genuine miss. Rejects
   * only when the caller cancels; every other failure is returned.
   */
  private async liveAnswer(
    facet: LiveFacet,
    term: string,
    deadlineAt: number,
    ctx: Context,
    multilingual = false,
  ): Promise<LiveAnswer> {
    let suggestions: LiveSuggestion[];
    try {
      suggestions = await this.off.suggestTaxonomy(
        LIVE_TAXONOMY_NAME[facet],
        term,
        ctx,
        deadlineAt - Date.now(),
        multilingual,
      );
    } catch (error) {
      // A caller that went away ends the call as cancelled; only an upstream failure degrades.
      if (ctx.signal.aborted) throw error;
      return { status: 'failed', failure: lookupFailure(error), message: errorMessage(error) };
    }
    if (suggestions.length > 0) {
      this.vocabularyVerdicts.set(facet, { answers: true, at: Date.now() });
      return { status: 'answered', suggestions };
    }

    const check = await this.vocabularyAnswers(facet, deadlineAt, ctx);
    switch (check.status) {
      case 'answers':
        return { status: 'answered', suggestions };
      case 'silent':
        return {
          status: 'silent',
          failure: { cause: 'unavailable' },
          message: `it answered nothing, even for "${KNOWN_TERM[facet]}", a term it holds`,
        };
      case 'failed':
        return { status: 'unchecked', failure: check.failure, message: check.message };
      default: {
        const unhandled: never = check;
        throw new Error(`Unhandled vocabulary check: ${JSON.stringify(unhandled)}`);
      }
    }
  }

  /**
   * Whether `facet`'s vocabulary answers, asked after a lookup came back empty: a standing verdict
   * younger than `VOCABULARY_VERDICT_TTL_MS`, else one lookup of its `KNOWN_TERM` on the taxonomy
   * budget, sent within what is left of the caller's `deadlineAt`. Concurrent callers share one
   * check, each waiting no longer than its own deadline; a caller still waiting when the one that
   * started the check is cancelled starts it over. Rejects only when this caller cancels.
   */
  private async vocabularyAnswers(
    facet: LiveFacet,
    deadlineAt: number,
    ctx: Context,
  ): Promise<VocabularyCheck> {
    const verdict = this.vocabularyVerdicts.get(facet);
    if (verdict && Date.now() - verdict.at < VOCABULARY_VERDICT_TTL_MS) {
      return { status: verdict.answers ? 'answers' : 'silent' };
    }
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return CHECK_OUT_OF_TIME;

    const inFlight = this.inFlightChecks.get(facet);
    if (inFlight) {
      // The check started under another caller's deadline, which can run later than this one's.
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), remainingMs);
      try {
        return await untilCancelled(inFlight, AbortSignal.any([ctx.signal, deadline.signal]));
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        if (deadline.signal.aborted) return CHECK_OUT_OF_TIME;
        if (this.inFlightChecks.get(facet) === inFlight) this.inFlightChecks.delete(facet);
        return await this.vocabularyAnswers(facet, deadlineAt, ctx);
      } finally {
        clearTimeout(timer);
      }
    }

    const check = this.checkVocabulary(facet, remainingMs, ctx);
    this.inFlightChecks.set(facet, check);
    try {
      return await check;
    } finally {
      if (this.inFlightChecks.get(facet) === check) this.inFlightChecks.delete(facet);
    }
  }

  /**
   * The request behind `vocabularyAnswers`, recording the verdict it settles. A check that fails
   * settles nothing, so the next empty lookup checks again. Rejects only when the caller that
   * started it cancels.
   */
  private async checkVocabulary(
    facet: LiveFacet,
    deadlineMs: number,
    ctx: Context,
  ): Promise<VocabularyCheck> {
    let suggestions: LiveSuggestion[];
    try {
      suggestions = await this.off.suggestTaxonomy(
        LIVE_TAXONOMY_NAME[facet],
        KNOWN_TERM[facet],
        ctx,
        deadlineMs,
      );
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      return { status: 'failed', failure: lookupFailure(error), message: errorMessage(error) };
    }
    const answers = suggestions.length > 0;
    this.vocabularyVerdicts.set(facet, { answers, at: Date.now() });
    return { status: answers ? 'answers' : 'silent' };
  }

  /** Enrich only this page. A failed detail read must neither lose a tag nor change its rank. */
  async withDetails(page: TaxonomySearchResult, ctx: Context): Promise<TaxonomySearchResult> {
    if (!page.tags.length || page.total_in_facet !== undefined) return page;
    const notice = (note: string) => [page.notice, note].filter(Boolean).join(' ');
    let records: Record<string, unknown>;
    try {
      records = await this.off.taxonomyDetails(
        page.facet,
        page.tags.map((tag) => tag.id),
        ctx,
      );
    } catch (error) {
      if (ctx.signal.aborted || !(error instanceof McpError)) throw error;
      const failure = lookupFailure(error);
      const reason =
        failure.cause === 'budget_spent'
          ? 'taxonomy budget spent'
          : failure.cause === 'rate_limited'
            ? 'Open Food Facts rate limit'
            : 'detail lookup unavailable';
      const wait =
        'retryAfter' in failure && failure.retryAfter !== undefined
          ? ` after ${failure.retryAfter} s`
          : ' later';
      return { ...page, notice: notice(`Tag details unread (${reason}). Retry this page${wait}.`) };
    }
    const unread: string[] = [];
    const tags = page.tags.map((tag) => {
      const record = detailRecord.safeParse(records[tag.id]);
      if (!record.success) {
        unread.push(tag.id);
        return tag;
      }
      const {
        parents,
        children,
        additives_classes,
        efsa_evaluation,
        efsa_evaluation_overexposure_risk,
      } = record.data;
      const enriched = { ...tag };
      if (parents) enriched.parents = parents;
      if (children) enriched.children = children;
      if (page.facet === 'additives') {
        if (additives_classes)
          enriched.additive_classes = additives_classes.split(',').map((value) => value.trim());
        if (efsa_evaluation) enriched.efsa_evaluation = efsa_evaluation;
        if (efsa_evaluation_overexposure_risk)
          enriched.efsa_overexposure_risk = efsa_evaluation_overexposure_risk;
      }
      return enriched;
    });
    return {
      ...page,
      tags,
      ...(unread.length && { notice: notice(`Tag details unread for ${unread.join(', ')}.`) }),
    };
  }

  /**
   * Resolve tags for a facet. With a search term, the live Open Food Facts vocabulary is queried
   * and its suggestions merged behind the embedded matches, led by the tag the term names
   * (`confirmedTag`); without one, the embedded sample is listed, because the upstream endpoint
   * suggests against a term and cannot enumerate a facet — so live-only facets ask for a term.
   *
   * Returns the `limit` entries after the first `offset` of the whole ranked list. The upstream has
   * no cursor, so every page looks the term up again and ranks the whole answer: pages line up as
   * long as that answer stays the same, and `matched_in_facet` is what shows that it did not.
   */
  async search(
    facet: Facet,
    search: string | undefined,
    limit: number,
    ctx: Context,
    offset = 0,
  ): Promise<TaxonomySearchResult> {
    const term = search?.trim();
    const page = (list: readonly TaxonomyEntry[]) => list.slice(offset, offset + limit);

    if (!isLiveFacet(facet)) {
      const embedded = TAXONOMY[facet];
      const matched = term ? closedMatches(embedded, term) : embedded;
      return {
        facet,
        tags: page(matched).map(toTag),
        total_in_facet: embedded.length,
        matched_in_facet: matched.length,
        ...(matched.length === 0 && {
          notice: `No ${facet} tag matched "${term}". The facet is complete: omit search to list all ${embedded.length} of its tags.`,
        }),
      };
    }

    const embedded = sampleOf(facet);
    if (!term) {
      if (!isSampled(facet)) {
        return {
          facet,
          tags: [],
          notice:
            facet === 'origins'
              ? 'Open Food Facts cannot list the origins vocabulary without a search term, so pass a search term, for example "sicil" for en:sicily.'
              : 'Open Food Facts cannot list the ingredients vocabulary without a search term, so no tags are returned — pass a search term to resolve one against the live vocabulary (ingredient IDs are singular: "oat" resolves to en:oat).',
        };
      }
      return {
        facet,
        tags: page(embedded).map(toTag),
        matched_in_facet: embedded.length,
        notice: `This is this server's offline ${facet} sample (${embedded.length} entries), not the Open Food Facts ${facet} taxonomy, which is far larger and cannot be listed in full — pass a search term to resolve one against the live vocabulary.`,
      };
    }

    const deadlineAt = Date.now() + TAXONOMY_RETRY_DEADLINE_MS;
    const match = matchTerm(term);
    const offline = embedded.filter((entry) => matchesTerm(entry, match));
    const key = acceptKey(term);

    /**
     * The live call is the enrichment, not the answer of record: a caller asking for `en:organic`
     * during an Open Food Facts outage is better served by the offline match plus a caveat than by
     * a failure, and a caller whose term matches nothing offline (every `ingredients` term) needs to
     * be told the vocabulary went unchecked rather than reading an empty list as "no such tag". Both
     * are the failure this degradation exists to prevent, so the failure is absorbed here and
     * reported in `notice` — except a caller cancellation, which ends the call: nobody is left to
     * read a degraded answer.
     *
     * The lookup reads the term's whole answer, not a request sized to the limit (`cheese` answers
     * 77 options on categories): the accept rule reads all of it, and the endpoint has no offset,
     * so reading everything is what makes the match count below exact, up to the size a lookup
     * asks for.
     */
    const answer = await this.lookupTerm(facet, term, key, deadlineAt, ctx, { offline, match });
    if (answer.status !== 'answered') {
      const { failure, message } = answer;
      const details = { facet, term, cause: failure.cause, error: message };
      if (answer.status === 'silent') {
        ctx.log.error(
          'The live vocabulary answered nothing, even for a term it holds — answering without it',
          undefined,
          details,
        );
      } else {
        ctx.log.warning(
          'Live taxonomy resolution failed — answering without the live vocabulary',
          details,
        );
      }
      const fallback = confirmedFirst(offline.map(toTag), confirmedTag(key, embedded), embedded);
      const tags = page(fallback);
      const listed = isSampled(facet)
        ? `These ${tags.length} result(s) come from this server's offline sample of ${embedded.length} entries, so a term the sample does not cover reads as no match here even when the tag exists upstream.`
        : `No ${facet} tags are listed, because this facet resolves only against the live vocabulary: the empty list does not mean the term has no tag.`;
      return {
        facet,
        tags,
        lookup_failed: true,
        ...(fallback.length > 0 && { matched_in_facet: fallback.length }),
        notice: fallbackNotice(failure, facet, message, listed, answer.status),
      };
    }

    /**
     * Held to the match rule the reference list documents (`holds`): the term inside the
     * suggestion's ID or the name or synonym it matched (`text`), compared as search-a-licious 2.x
     * compares, which completes the term from the start of a tag's name or synonym with case,
     * accents, and separators folded. So every suggestion whose text the term completes is kept,
     * the ones that spell it with an accent or hyphen it was typed without included.
     *
     * What survives is ranked exact-tag first within the live portion, and the embedded block keeps
     * its hand-maintained order ahead of it. Then the one tag the accept rule confirms leads, moved
     * there or, when the match rule dropped it, added there and counted, so row 1 is the tag a
     * filter on the same term resolves to. A live suggestion is listed under its display name, and
     * an embedded entry under its own (`cookies` reaches `en:biscuits`, listed as "Biscuits").
     */
    const seen = new Set(offline.map((entry) => entry.id));
    const liveMatches: TaxonomyEntry[] = [];
    for (const suggestion of answer.suggestions) {
      if (!seen.has(suggestion.id) && matchesLive(suggestion, match)) {
        seen.add(suggestion.id);
        liveMatches.push(toListed(suggestion));
      }
    }
    const merged = confirmedFirst(
      [...offline.map(toTag), ...rankExactTagFirst(liveMatches, term)],
      answer.confirmed,
      embedded,
    );
    const hint = NO_MATCH_HINT[facet];
    const caveats = [
      answer.candidates &&
        `Several tags match "${term}" exactly: ${answer.candidates.join(', ')}. Pass the intended tag ID.`,
      merged.length === 0 &&
        `No ${facet} tag matched "${term}" in the Open Food Facts vocabulary, which completes a term from the start of a tag's name or one of its synonyms: try fewer words, from the start of the name you mean ("hummus" rather than "hummus dip")${hint ? `; note also that ${hint}` : ''}.`,
      answer.suggestions.length >= MAX_AUTOCOMPLETE_SIZE &&
        `Open Food Facts answered "${term}" with ${MAX_AUTOCOMPLETE_SIZE} suggestions, the most one lookup asks for, so this list and its count may leave tags out. Narrow the search term with a more specific word.`,
    ].filter(Boolean);

    return {
      facet,
      tags: page(merged),
      matched_in_facet: merged.length,
      ...(caveats.length > 0 && { notice: caveats.join(' ') }),
    };
  }
}

/* --- Init/accessor pattern --- */

let _service: TaxonomyService | undefined;

export function initTaxonomyService(): void {
  _service = new TaxonomyService(getOpenFoodFactsService());
}

export function getTaxonomyService(): TaxonomyService {
  if (!_service) {
    throw new Error('TaxonomyService not initialized — call initTaxonomyService() in setup()');
  }
  return _service;
}
