/**
 * @fileoverview Raw API response types for the Open Food Facts API v2, plus the closed vocabularies
 * the search parameters draw on.
 * All response fields are optional — OFF is crowd-sourced and real payloads are sparse.
 * @module services/openfoodfacts/types
 */

/** Raw nutriments map from the OFF API — flat key-value with hyphenated keys and suffix variants. */
export type RawNutriments = Record<string, number | string | undefined>;

/**
 * Parsed ingredient entry from the OFF API. `ingredients` holds its sub-ingredients in the same
 * shape — upstream declares the field self-recursive and unbounded, and a non-empty array is the
 * only signal an entry has any (`has_sub_ingredients` never appears in the v2 product response).
 * A sub-ingredient's `percent_estimate` is its share of the whole product, not of its parent.
 */
export type RawIngredient = {
  id?: string;
  text?: string;
  /** Parsed by Product Opener, which can rescale a sub-ingredient's share. */
  percent?: number;
  percent_estimate?: number;
  vegan?: string;
  vegetarian?: string;
  ingredients?: RawIngredient[];
};

/** Raw product object from the OFF API. Only documents the fields we actually use. */
export type RawProduct = {
  product_name?: string;
  /**
   * What the product is, in its main language (`"Cacao fortement dégraissé sucré."` under the
   * product name `"1848"`). The v2 read returns the main-language value even when it is `""` and a
   * translation is set (live-verified on 4000417025005).
   */
  generic_name?: string;
  brands?: string;
  quantity?: string;
  /** The record's main language code (`"en"`): the language `ingredients_text` is written in. */
  lang?: string;
  ingredients_text?: string;
  /** `ingredients_text_<lc>` for every language code the record lists, empty entries included. */
  ingredients_text_languages?: Record<string, string>;
  ingredients?: RawIngredient[];
  allergens_tags?: string[];
  /**
   * Allergens the label declares the product may contain as traces. Distinct from
   * `allergens_tags`: `["en:none"]` is a positive statement that the label declares no traces,
   * while `[]` and an absent field both mean not yet entered.
   */
  traces_tags?: string[];
  additives_tags?: string[];
  /** Product-level vegan, vegetarian, and palm-oil verdicts Open Food Facts computes itself. */
  ingredients_analysis_tags?: string[];
  nutriscore_grade?: string;
  nutriscore_version?: string;
  nutriscore_2021_tags?: string[];
  /** Nutri-Score points behind `nutriscore_grade`; lower is better. */
  nutriscore_score?: number;
  /** Scoring flags and component lists, or an ineligibility reason. */
  nutriscore_data?: Record<string, unknown>;
  nova_group?: number;
  /** Group numbers map to the contributing [source, tag] pairs. An empty object means none. */
  nova_groups_markers?: Record<string, [string, string][]>;
  ecoscore_grade?: string;
  ecoscore_data?: Record<string, unknown>;
  /** Green-Score points behind `ecoscore_grade` (the world score); higher means lower impact. */
  ecoscore_score?: number;
  /**
   * Open Food Facts' `low` / `moderate` / `high` verdict per nutrient, keyed `fat`,
   * `saturated-fat`, `sugars`, and `salt`, computed on the record's aggregated nutrition set, where
   * prepared figures win. `{}` when it computed none; a nutrient with no figure has no key.
   */
  nutrient_levels?: Record<string, string>;
  nutriments?: RawNutriments;
  /** Serving size as printed on the label (e.g. "28 g", "1 can (12 fl oz)"). */
  serving_size?: string;
  /**
   * Serving size parsed to a number. Typed as a union because OFF is inconsistent about it:
   * live-verified as the JSON number `39` on barcode 0016000275287 and the JSON string `"28"` on
   * 0028400157827. Narrowing this to `number` silently drops the value for every product on the
   * string side, so callers coerce rather than type-test.
   */
  serving_quantity?: number | string;
  /** Unit of `serving_quantity` — not always grams (live-verified `"ml"` on barcode 0049000042566). */
  serving_quantity_unit?: string;
  categories_tags?: string[];
  labels_tags?: string[];
  packaging_tags?: string[];
  packagings?: unknown[];
  packagings_complete?: number | string | boolean;
  origins_tags?: string[];
  stores_tags?: string[];
  emb_codes_tags?: string[];
  /** Countries the product is sold in — the values `off_search_products` accepts as `countries_tag`. */
  countries_tags?: string[];
  image_url?: string;
  /** The selected ingredients-panel photo, in the language `image_url` is chosen by. */
  image_ingredients_url?: string;
  /** The selected nutrition-table photo, in the language `image_url` is chosen by. */
  image_nutrition_url?: string;
  /** A number, or on some records the numeric string Open Food Facts stored (`"0.65"`). */
  completeness?: number | string;
  data_quality_tags?: string[];
  data_quality_errors_tags?: string[];
  data_quality_warnings_tags?: string[];
  obsolete?: string | boolean;
  obsolete_since_date?: string;
  /** When the record was last edited, in epoch seconds; on the text index, the indexed revision's. */
  last_modified_t?: number;
  /** When the record was created, in epoch seconds. */
  created_t?: number;
};

/**
 * The fields a product read asks Open Food Facts for, in request order: the `fields=` list of a
 * full `off_get_product` read, and the values its `fields` input accepts, under the names its
 * output gives them (`last_modified_t`, `created_t` and `nova_groups_markers` become
 * `last_modified`, `created` and `nova_markers`, and `nutriscore_data` becomes `nutriscore_components`).
 */
export const PRODUCT_FIELD_NAMES = [
  'product_name',
  'generic_name',
  'brands',
  'quantity',
  'lang',
  'ingredients_text',
  'ingredients_text_languages',
  'ingredients',
  'allergens_tags',
  'traces_tags',
  'additives_tags',
  'ingredients_analysis_tags',
  'nutriscore_grade',
  'nutriscore_score',
  'nutriscore_data',
  'nutriscore_version',
  'nutriscore_2021_tags',
  'nova_group',
  'nova_groups_markers',
  'ecoscore_grade',
  'ecoscore_score',
  'ecoscore_data',
  'nutrient_levels',
  'nutriments',
  'serving_size',
  'serving_quantity',
  'serving_quantity_unit',
  'categories_tags',
  'labels_tags',
  'packaging_tags',
  'packagings',
  'packagings_complete',
  'origins_tags',
  'stores_tags',
  'emb_codes_tags',
  'countries_tags',
  'image_url',
  'image_ingredients_url',
  'image_nutrition_url',
  'completeness',
  'data_quality_tags',
  'data_quality_errors_tags',
  'data_quality_warnings_tags',
  'obsolete',
  'obsolete_since_date',
  'last_modified_t',
  'created_t',
] as const satisfies readonly (keyof RawProduct)[];

/**
 * Response envelope from GET /api/v2/product/{barcode}.json. A not-found barcode answers HTTP 404
 * (or HTTP 200) with `status: 0`; a found one `status: 1` with a `product` object,
 * which is `{}` when none of the requested fields is entered. Any other 2xx body is malformed.
 */
export type RawProductResponse = {
  code?: string;
  status: number;
  status_verbose?: string;
  product?: RawProduct;
};

/**
 * A search result row as either backend sends it: the summary fields plus the barcode it is keyed
 * by. `code` is requested on both paths but, like every upstream field, not assumed present.
 */
export type RawSearchProduct = RawProduct & { code?: string };

/**
 * A search result row the service hands on: its barcode matches `BARCODE_PATTERN`. Rows without
 * one are dropped before the page is counted — a row with nothing a product lookup can serve is not
 * a usable result. `indexed_nutriments` is set on every row of a search carrying nutrient
 * constraints, and on no other; those are the index values the constraints were matched against.
 */
export type SearchRow = RawProduct & { code: string; indexed_nutriments?: IndexedNutriments };

/**
 * Response envelope from GET /api/v2/search. Product Opener sets `count` only after its database
 * query succeeds, so a failed query answers HTTP 200 with `products: []` and no count; the service
 * accepts only an envelope carrying a `products` list and a numeric `count`.
 */
export type RawSearchResponse = {
  count?: number;
  page?: number;
  page_count?: number;
  page_size?: number;
  skip?: number;
  products?: RawSearchProduct[];
};

/**
 * Response envelope from POST https://search.openfoodfacts.org/search
 * Used for text-based queries — the /api/v2/search endpoint silently ignores the `search_terms`
 * parameter and returns all products unfiltered.
 * Note: `page_count` here is TOTAL PAGES, not products on the page (differs from /api/v2/search).
 */
export type RawTextSearchResponse = {
  /**
   * Present, with no `hits` or `count`, when the backend refused or failed the search: each entry
   * names the error (`QueryCheckError`) and explains it. search-a-licious 2.x sends this list with
   * a 4xx or 5xx status, where the error path reads it (`upstreamDetail`); a 2xx body carrying it
   * is read as a failure too, never as zero matches.
   */
  errors?: { title?: string; description?: string }[];
  count?: number;
  /**
   * False when `count` is the backend's hit-tracking ceiling rather than the real match total —
   * search-a-licious stops counting at 10,000 and says so here. Required by its success schema, as
   * are `hits` and `count`; typed optional because nothing upstream is assumed present, and the
   * service refuses a success envelope missing any of the three as malformed.
   */
  is_count_exact?: boolean;
  /**
   * True when Elasticsearch stopped collecting before the search finished. The answer still has the
   * whole success shape, but its hits are partial or empty and `count` and `is_count_exact` describe
   * only what was collected, so the service refuses it however complete it looks.
   */
  timed_out?: boolean;
  page?: number;
  page_size?: number;
  /** Total number of pages (not products on this page — differs from /api/v2/search). */
  page_count?: number;
  hits?: RawTextSearchHit[];
  /** One entry per facet the request named, keyed by the index's field name; `{}` when it named none. */
  facets?: Record<string, RawTextSearchFacet> | null;
};

/**
 * One facet of a text search: how many matches hold each value of a field, over every match rather
 * than this page or the ceiling `count` stops at.
 */
export type RawTextSearchFacet = {
  name?: string;
  /**
   * Leading values, selected ones first. `selected` marks a value the request
   * filters this field by, and `count` is null on one no listed match holds. A last entry keyed
   * `--other--` represents omitted values.
   */
  items?: { key?: string; name?: string; count?: number | null; selected?: boolean }[];
  /** The most any count can fall short by, as Elasticsearch bounds it across its shards. */
  count_error_margin?: number | null;
};

/**
 * A search-a-licious hit. Categories and Green-Score have different field names than on v2.
 * Its Green-Score grade and points are for France. World v2 reads localize both.
 */
export type RawTextSearchHit = {
  code?: string;
  /** The name in the product's main language. */
  product_name?: string;
  /**
   * Brand tag IDs as the index stores them, not display names: a taxonomy brand under its `xx:` ID
   * (`xx:heinz`), an off-taxonomy brand under its slug and the spellings contributors typed
   * (`xx:member-s-mark`, `xx:Member's Mark`), and a record last indexed before Product Opener wrote
   * the prefix under the bare slug (`heinz`).
   */
  brands?: string[];
  quantity?: string;
  /** A number, or on some records a numeric string, as on `RawProduct`. */
  completeness?: number | string;
  nutriscore_grade?: string;
  nutriscore_score?: number;
  nova_group?: number;
  environmental_score_grade?: string;
  environmental_score_score?: number;
  categories?: string[];
  allergens?: string[];
  traces?: string[];
  obsolete?: boolean;
  obsolete_since_date?: string;
  /** The indexed revision's edit time, in epoch seconds, which can be older than the live record's. */
  last_modified_t?: number;
  created_t?: number;
  /**
   * The index's per-100 g / 100 ml nutrient map (`sugars_100g`, `energy-kcal_100g`, …), returned
   * when `nutriments` is among the requested `fields` and the indexed record holds one. Many do not
   * (live 2026-11-24: 47 of 1,447 `en:skyrs` records), including records whose live read carries
   * nutrition figures.
   */
  nutriments?: RawNutriments;
};

/**
 * One suggestion from GET https://search.openfoodfacts.org/autocomplete — the live taxonomy
 * resolver, as search-a-licious 2.x answers it. `id` is the canonical tag ID (`en:dairies`), `text`
 * the name or synonym the term matched (`Milk products` for `milk`), and `name` the tag's display
 * name (`Dairies`); `input` echoes the term and `score` ranks the suggestion. `taxonomy_name` echoes
 * which vocabulary the suggestion came from (`categories`), which matters only when several are
 * requested at once. Typed optional per this file's convention that no upstream field is assumed
 * present.
 */
export type RawTaxonomyOption = {
  id?: string;
  text?: string;
  name?: string;
  input?: string;
  score?: number;
  taxonomy_name?: string;
};

/**
 * Response envelope from GET https://search.openfoodfacts.org/autocomplete. The endpoint is a
 * suggester, not an enumerator: it reports no match total, accepts no offset or cursor, and answers
 * HTTP 200 with an empty `options` list for an empty query or an unknown taxonomy name. A body with
 * no `options` list is malformed, not an empty answer, and one with `timed_out: true` is not an
 * answer at all, whatever `options` holds.
 */
export type RawAutocompleteResponse = {
  options?: RawTaxonomyOption[];
  timed_out?: boolean;
};

/**
 * Nutrients the text index carries as numeric per-100 g / 100 ml fields, under
 * `nutriments.<name>_100g`. search-a-licious 2.x maps all nine as `float` in its Open Food Facts
 * configuration, so a bound compares as the decimal it is (live 2026-11-24:
 * `energy-kcal_100g:{54 TO 55}` matched 1,312 records at 54.2 to 54.8). Only the per-100 basis is
 * offered: the index maps no per-serving field.
 */
export const NUTRIENT_FIELDS = [
  'energy-kcal',
  'fat',
  'saturated-fat',
  'carbohydrates',
  'sugars',
  'fiber',
  'proteins',
  'salt',
  'sodium',
] as const;

/** Comparisons a nutrient constraint may express, each mapping to one Lucene range form. */
export const NUTRIENT_OPERATORS = ['lt', 'lte', 'gt', 'gte'] as const;

/**
 * The barcodes Open Food Facts serves: Product Opener's `is_valid_code`
 * (`lib/ProductOpener/Products.pm`) strips leading zeros and then requires 4–40 digits, so a code
 * as short as `1212` or as long as 22 digits resolves. Deliberately stricter than upstream in one
 * way: Product Opener drops every non-digit before looking a code up, so `3017620422003a` answers
 * with Nutella — digits only here, so a typo is refused instead of returning another product.
 */
export const BARCODE_PATTERN = /^0*[1-9]\d{3,39}$/;

/** The validation message for a barcode `BARCODE_PATTERN` rejects. */
export const BARCODE_PATTERN_MESSAGE =
  'Barcode must be digits only, 4–40 digits long after any leading zeros.';

/**
 * A run of what a typed or pasted barcode can carry without naming another code: whitespace, and the
 * characters Unicode defines as invisible (zero-width spaces, direction marks, soft hyphens). One
 * match per run keeps a split linear in the text.
 */
const BARCODE_SPACING = /[\s\p{Default_Ignorable_Code_Point}]+/u;

/** The longest product code a pack carries: a GTIN-14. */
const GTIN_MAX_DIGITS = 14;

/**
 * A caller's barcode without its spacing: `3 017620 422003`, as printed under the bars, is
 * `3017620422003`. Spacing at the ends always comes off. Between digits it comes out only when at
 * most 14 digits remain, leading zeros counted, so two pasted GTINs are never joined into a third
 * code: two of the shortest, EAN-8, already hold 16. Longer spaced text comes back as given, for
 * `BARCODE_PATTERN` to refuse, as it refuses the letters and hyphens kept here. For callers' input
 * alone: a code Open Food Facts sends is tested as sent.
 */
export function stripBarcodeSpacing(text: string): string {
  const groups = text.split(BARCODE_SPACING).filter((group) => group !== '');
  const joined = groups.join('');
  return groups.length === 1 || joined.length <= GTIN_MAX_DIGITS ? joined : text;
}

/**
 * The 12 verdicts of the Open Food Facts `ingredients_analysis` taxonomy
 * (`taxonomies/ingredients_analysis.txt` in openfoodfacts-server): the vegan, vegetarian, and
 * palm-oil answers Open Food Facts computes from a product's parsed ingredients, each with its
 * `maybe`/`may contain` and `unknown` states. A closed vocabulary, so it is offered as an enum and
 * needs no canonicalization on either search path.
 */
export const INGREDIENTS_ANALYSIS_TAGS = [
  'en:palm-oil',
  'en:palm-oil-free',
  'en:may-contain-palm-oil',
  'en:palm-oil-content-unknown',
  'en:vegan',
  'en:maybe-vegan',
  'en:non-vegan',
  'en:vegan-status-unknown',
  'en:vegetarian',
  'en:maybe-vegetarian',
  'en:non-vegetarian',
  'en:vegetarian-status-unknown',
] as const;

export type IngredientsAnalysisTag = (typeof INGREDIENTS_ANALYSIS_TAGS)[number];

/** The Nutri-Score grades a search filters by, best first. */
export const NUTRITION_GRADES = ['a', 'b', 'c', 'd', 'e'] as const;

/** The NOVA groups a search filters by, least processed first. */
export const NOVA_GROUPS = ['1', '2', '3', '4'] as const;

/** The Green-Score grades a search filters by, lowest impact first. */
export const GREEN_SCORE_GRADES = ['a-plus', 'a', 'b', 'c', 'd', 'e', 'f'] as const;

/** These facets count overlapping tags, each selectable by its literal stored key. */
export const TAG_FACETS = ['additives', 'labels', 'allergens', 'categories', 'countries'] as const;

/** The grades and tags the text index counts over every match. */
export const FACET_FIELDS = [
  'nova_group',
  'nutrition_grade',
  'ecoscore_grade',
  ...TAG_FACETS,
] as const;

export type FacetField = (typeof FACET_FIELDS)[number];

/** Only grades can partition the match total. */
export function isTagFacet(name: FacetField): name is (typeof TAG_FACETS)[number] {
  return TAG_FACETS.some((tag) => name === tag);
}

/** How many of a search's matches hold one value. */
export type FacetCount = { value: string; count: number; name?: string | undefined };

/** One field's counts over every match of a text search, as the index answered them. */
export type FacetCounts = {
  /** Grades in grade order, tags in index order. */
  counts: FacetCount[];
  /** A tag facet's catch-all marks an incomplete list, never another selectable tag. */
  omittedTags?: boolean;
  /**
   * What the index counted under a key that is none of those, `--other--` included. Such a key can
   * stand for several values or for none, so it is kept apart from the counts.
   */
  unrecognized: FacetCount[];
  /** The most any count can fall short by, or `undefined` when the index did not say. */
  errorMargin: number | undefined;
};

export type NutrientField = (typeof NUTRIENT_FIELDS)[number];
export type NutrientOperator = (typeof NUTRIENT_OPERATORS)[number];

/** `S` with every hyphen as an underscore. */
type Underscored<S extends string> = S extends `${infer Head}-${infer Tail}`
  ? `${Head}_${Underscored<Tail>}`
  : S;

/**
 * A nutrient's `_100g` key as `off_get_product` names it: hyphens as underscores, then `_100g`
 * (`energy-kcal` → `energy_kcal_100g`).
 */
export type IndexedNutrientKey = `${Underscored<NutrientField>}_100g`;

/** The `_100g` key `off_get_product` gives a nutrient the text index filters on. */
export function indexedNutrientKey(nutrient: NutrientField): IndexedNutrientKey {
  return `${nutrient.replace(/-/g, '_')}_100g` as IndexedNutrientKey;
}

/**
 * The text index's values for a search's constrained nutrients, keyed by `IndexedNutrientKey`. A
 * nutrient the index holds no numeric value for is absent, never zero.
 */
export type IndexedNutriments = Partial<Record<IndexedNutrientKey, number>>;

/** One numeric constraint on a nutrient value per 100 g, or per 100 ml for liquids. */
export type NutrientFilter = {
  nutrient: NutrientField;
  operator: NutrientOperator;
  value: number;
};

/**
 * One tag filter value: its tag ID, or the several IDs one value can be stored under, any of which
 * matches. Each search path sends every ID verbatim, several as one any-of group; the caller
 * composes them — a brand's IDs in the backend's form (`brandLiveIds`, `brandTextIds`, or the keys
 * the mirror holds), or both IDs of a value nothing confirmed whose whole-string lowercase turns a
 * word-final capital sigma into `ς` (`taxonomyTextIds`).
 */
export type TagValue = string | string[];

/** Public sort keys. The upstream spellings and directions differ for score sorts. */
export const SEARCH_SORTS = [
  'last_modified_t',
  'unique_scans_n',
  'created_t',
  'popularity_key',
  'nutriscore_score',
  'ecoscore_score',
] as const;

/**
 * Search parameters shared by both search backends. A `query`, a nutrient constraint, an ingredient
 * filter, `facet_filter`, or `facets` (with or without tag filters) routes to search.openfoodfacts.org, where any
 * tag filters are folded into the Lucene `q`. Tag filters alone try /api/v2/search first. `sort_by`
 * applies on both paths, in each one's spelling. The text path quotes tag values verbatim into
 * exact-match clauses, so a caller routing there passes canonical values (the search tool
 * canonicalizes them first).
 */
export type SearchParams = {
  query?: string;
  categories_tag?: TagValue;
  brands_tag?: TagValue;
  /** One label, or a list of labels that must all apply, each one `TagValue`. */
  labels_tag?: string | TagValue[];
  /** Ingredient origins must all match. Each origin may have several equivalent tag IDs. */
  origins_tag?: string | TagValue[];
  store?: string;
  packager_code?: TagValue;
  allergens_tag?: TagValue;
  /** An allergen the label warns the product may contain as a trace. */
  traces_tag?: TagValue;
  ingredients_analysis_tag?: IngredientsAnalysisTag;
  /**
   * One parsed-ingredient tag (`en:inulin`), or a list that must all apply, each one `TagValue`. A
   * record's `ingredients_tags` carry each ingredient's taxonomy parents too, so `en:vegetable`
   * matches a product listing carrot. Served only by the text backend, like `nutrient_filters`: the
   * mirror indexes no ingredients, and /api/v2/search serves a tag-only search through page 10 only.
   */
  ingredients_tag?: string | TagValue[];
  /**
   * Tags a product must not carry. Sent only as confirmed canonical IDs: an
   * exclusion value neither backend recognizes excludes nothing, so the tool refuses one rather
   * than passing it here.
   */
  exclude_allergens?: string[];
  exclude_traces?: string[];
  exclude_ingredients?: string[];
  exclude_additives?: string[];
  /**
   * One additive tag (`en:e330`). The tag path sends it as `additives_tags`; the text path as an
   * exact `additives` clause, which search-a-licious 2.x indexes (live 2026-11-24:
   * `additives:"en:e330"` and its exclusion partition the `en:hummus` records exactly).
   */
  additives_tag?: string;
  /** One Nutri-Score grade, or several matching any of them: a product carries one grade. */
  nutrition_grade?: string | string[];
  /** One NOVA group, or several matching any of them. */
  nova_group?: string | string[];
  /**
   * Match any of these French grades. Live and mirror rows show world grades, which can differ.
   */
  ecoscore_grade?: string | string[];
  countries_tag?: TagValue;
  /**
   * `true` keeps only records Open Food Facts marks `en:ingredients-completed`: a non-empty
   * main-language `ingredients_text` holding no `?` (`compute_completeness_and_missing_tags` in
   * Product Opener's `Products.pm`). A tag filter on every path: `states_tags` on the tag path, a
   * `states` clause on the text path, the `states` facet on the mirror. `false` and absent send
   * nothing.
   */
  ingredients_entered?: boolean;
  /**
   * Numeric per-100 g / 100 ml nutrient constraints, ANDed with every other filter. A ready
   * nutrient index can answer locally. Otherwise use search.openfoodfacts.org even without a
   * query, since /api/v2/search ignores its documented comparison parameters.
   */
  nutrient_filters?: NutrientFilter[];
  /**
   * Fields to count every match by, beside the page of rows. No filter, so it comes with one. Only
   * the text index counts, so a search carrying it is never read from the mirror or /api/v2/search.
   */
  facets?: FacetField[];
  /** One exact text-index key. Never canonicalized or expanded to synonyms. */
  facet_filter?: { facet: (typeof TAG_FACETS)[number]; value: string };
  /**
   * Nutri-Score ascending, other keys descending. Green-Score orders by France's points.
   * Default to popularity except for text-index queries, which rank by relevance.
   */
  sort_by?: (typeof SEARCH_SORTS)[number];
  page?: number;
  page_size?: number;
};

/**
 * Normalized envelope both search paths return. `page_count` is products on this page on both
 * paths — the text backend's own `page_count` means total pages and is converted before it gets
 * here.
 */
export type SearchResult = {
  count: number;
  /**
   * False when `count` is a floor rather than the match total. Only the text backend clips; the
   * tag-filter path reports real totals well past the text ceiling, so it always reports true.
   */
  count_is_exact: boolean;
  page: number;
  /** Rows on this page after rows without a servable barcode are dropped — always `products.length`. */
  page_count: number;
  page_size: number;
  products: SearchRow[];
  /** Rows the upstream returned on this page that were dropped for lacking a servable barcode. */
  dropped: number;
  /**
   * Set on a search carrying `SearchParams.facets`, over every match whatever the page. A facet
   * asked for and absent here is one whose counts the index did not answer in a readable form.
   */
  facets?: Partial<Record<FacetField, FacetCounts>>;
};
