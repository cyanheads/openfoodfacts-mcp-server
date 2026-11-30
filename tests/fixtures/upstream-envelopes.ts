/**
 * @fileoverview Genuine 2xx (and 404) response envelopes from the four Open Food Facts reads, taken
 * from live captures on 2026-10-13, the two text searches on 2026-11-24 and the autocompletes on
 * 2026-11-30 from search-a-licious 2.x.
 * Hit lists and nested product objects are trimmed; every remaining key and value is as the
 * upstream sent it. Tests that tighten envelope validation run these to prove a real answer is
 * still accepted.
 * The two `*_TIMED_OUT` envelopes are the exception: no live answer has carried the flag, so they
 * are built from the fields search-a-licious v1.4.0's `postprocessing.py` emits.
 * @module tests/fixtures/upstream-envelopes
 */

/** GET /api/v2/product/3017620422003.json — a found product, trimmed to a few fields. */
export const PRODUCT_FOUND = {
  code: '3017620422003',
  product: {
    brands: 'Nutella, Ferrero',
    completeness: 0.8875,
    ecoscore_grade: 'unknown',
    nova_group: 4,
    nutriments: {
      'energy-kcal_100g': 539,
      fat_100g: 30.9,
      proteins_100g: 6.3,
      salt_100g: 0.107,
      sugars_100g: 56.3,
    },
    nutriscore_grade: 'e',
    product_name: 'Nutella',
  },
  status: 1,
  status_verbose: 'product found',
};

/** The same product asked for a field it does not carry: found, with nothing entered. */
export const PRODUCT_FOUND_EMPTY = {
  code: '3017620422003',
  product: {},
  status: 1,
  status_verbose: 'product found',
};

/** A barcode no contributor has entered — served with HTTP 404. */
export const PRODUCT_NOT_FOUND_404 = {
  code: '2961836540127',
  status: 0,
  status_verbose: 'product not found',
};

/** GET /api/v2/search?categories_tags=en:hummus&page_size=2 — two of 4,581 matches. */
export const TAG_SEARCH_HITS = {
  count: 4581,
  page: 1,
  page_count: 2,
  page_size: 2,
  products: [
    {
      brands: 'LABEYRIE FINE FOODS FRANCE',
      categories_tags: ['en:plant-based-foods-and-beverages', 'en:spreads', 'en:hummus'],
      code: '3292070005161',
      ecoscore_grade: 'b',
      nova_group: 3,
      nutriscore_grade: 'c',
      product_name: 'Houmous extra - Pois chiches français & graines de sésame',
    },
    {
      brands: 'Blini',
      categories_tags: ['en:plant-based-foods-and-beverages', 'en:spreads', 'en:hummus'],
      code: '3292070001576',
      ecoscore_grade: 'a',
      nova_group: 3,
      nutriscore_grade: 'b',
      product_name: 'Houmous sésame',
    },
  ],
  skip: 0,
};

/** GET /api/v2/search for a category matching nothing. */
export const TAG_SEARCH_EMPTY = {
  count: 0,
  page: 1,
  page_count: 0,
  page_size: 2,
  products: [],
  skip: 0,
};

/**
 * POST https://search.openfoodfacts.org/search for `nutella`, page_size 2, with the summary fields
 * under their 2.x names. Brands come back as stored tag IDs, and a field a record lacks
 * (`categories` on the first hit) is left out of that hit.
 */
export const TEXT_SEARCH_HITS = {
  hits: [
    {
      code: '9416470242016',
      brands: ['xx:ferrero', 'xx:nutella'],
      quantity: '750 g',
      environmental_score_grade: 'unknown',
      nova_group: 4,
      nutriscore_grade: 'unknown',
      completeness: 0.5625,
      created_t: 1532452361,
      last_modified_t: 1700446560,
      product_name: 'Pâte à tartiner aux noisettes et au cacao',
      _score: 15.07292,
    },
    {
      code: '8000500179864',
      categories: [
        'en:breakfasts',
        'en:spreads',
        'en:sweet-spreads',
        'fr:pates-a-tartiner',
        'en:hazelnut-spreads',
        'en:chocolate-spreads',
        'en:cocoa-and-hazelnuts-spreads',
      ],
      brands: ['xx:Ferrero'],
      quantity: '600g',
      environmental_score_grade: 'd',
      nova_group: 4,
      nutriscore_grade: 'e',
      completeness: 0.7875,
      created_t: 1486386459,
      last_modified_t: 1793195422,
      product_name: 'Nutella',
      _score: 13.627446,
    },
  ],
  aggregations: null,
  facets: {},
  charts: {},
  page: 1,
  page_size: 2,
  page_count: 472,
  debug: null,
  took: 50,
  timed_out: false,
  count: 943,
  is_count_exact: true,
  warnings: null,
};

/** POST https://search.openfoodfacts.org/search for a word no product carries. */
export const TEXT_SEARCH_EMPTY = {
  hits: [],
  aggregations: null,
  facets: {},
  charts: {},
  page: 1,
  page_size: 2,
  page_count: 0,
  debug: null,
  took: 24,
  timed_out: false,
  count: 0,
  is_count_exact: true,
  warnings: null,
};

/** A text search Elasticsearch stopped collecting early. The whole success shape, count exact. */
export const TEXT_SEARCH_TIMED_OUT = {
  hits: [],
  count: 0,
  is_count_exact: true,
  page: 1,
  page_size: 20,
  page_count: 0,
  took: 15000,
  timed_out: true,
};

/**
 * GET https://search.openfoodfacts.org/autocomplete?q=hummus&taxonomy_names=categories, in the
 * search-a-licious 2.x option shape: `text` the name or synonym the term matched, `name` the
 * display name. Live 2026-11-30 the first option's `text` is the lowercase synonym "hummus"; it is
 * the display name here, so the option parses to its ID and name alone.
 */
export const AUTOCOMPLETE_HITS = {
  took: 3,
  timed_out: false,
  options: [
    {
      id: 'en:hummus',
      text: 'Hummus',
      name: 'Hummus',
      score: 91,
      input: 'hummus',
      taxonomy_name: 'categories',
    },
  ],
};

/**
 * GET https://search.openfoodfacts.org/autocomplete?q=creme&taxonomy_names=categories&size=2000,
 * live 2026-11-30, whole: 2.x completes the term after folding accents, so most texts spell it
 * "crème", and en:light-custard-cream-with-vanilla answers only through its synonym.
 */
export const AUTOCOMPLETE_CREME = {
  took: 4,
  timed_out: false,
  options: [
    {
      id: 'en:creme-brulee',
      text: 'Crème brûlée',
      name: 'Crème brûlée',
      score: 85,
      input: 'creme',
      taxonomy_name: 'categories',
    },
    {
      id: 'en:cremes-fraiches',
      text: 'Crèmes fraîches',
      name: 'Crèmes fraîches',
      score: 82,
      input: 'creme',
      taxonomy_name: 'categories',
    },
    {
      id: 'en:chestnut-spreads',
      text: 'Creme de marrons',
      name: 'Chestnut spreads',
      score: 81,
      input: 'creme',
      taxonomy_name: 'categories',
    },
    {
      id: 'en:creme-fraiche-substitutes',
      text: 'Crème fraîche substitutes',
      name: 'Crème fraîche substitutes',
      score: 72,
      input: 'creme',
      taxonomy_name: 'categories',
    },
    {
      id: 'en:light-custard-cream-with-vanilla',
      text: 'crème anglaise',
      name: 'Light custard cream with vanilla',
      score: 65,
      input: 'creme',
      taxonomy_name: 'categories',
    },
  ],
};

/** One option of the `plant based` answer below. */
const plantBased = (id: string, text: string, name: string, score: number) => ({
  id,
  text,
  name,
  score,
  input: 'plant based',
  taxonomy_name: 'categories',
});

/**
 * GET https://search.openfoodfacts.org/autocomplete?q=plant+based&taxonomy_names=categories&size=2000,
 * live 2026-11-30: eight of its 55 options, in upstream order. 2.x drops separators before it
 * completes, so the hyphenated texts answer, and `q=plantbased` answered the same 55 options.
 */
export const AUTOCOMPLETE_PLANT_BASED = {
  took: 5,
  timed_out: false,
  options: [
    plantBased('en:plant-based', 'plant based', 'plant-based', 86),
    plantBased('en:vegan-pizzas', 'Plant-based pizzas', 'Vegan pizzas', 85),
    plantBased('en:vegetable-oils', 'Plant-based oils', 'Vegetable oils', 83),
    plantBased('en:plant-based-foods', 'Plant-based foods', 'Plant-based foods', 80),
    plantBased('en:plant-based-pates', 'Plant-based pâtés', 'Plant-based pâtés', 80),
    plantBased(
      'en:plant-based-skagenroror',
      'Plant-based skagenröror',
      'Plant-based skagenröror',
      74,
    ),
    plantBased(
      'en:vegan-sausages-from-tofu',
      'Plant-based sausage with tofu (vegan)',
      'Vegan sausages from tofu',
      73,
    ),
    plantBased(
      'en:plant-based-milk-alternatives',
      'Plant-based milk alternatives',
      'Plant-based milk alternatives',
      68,
    ),
  ],
};

/** GET https://search.openfoodfacts.org/autocomplete for a term nothing matches. */
export const AUTOCOMPLETE_EMPTY = { took: 1, timed_out: false, options: [] };

/** An autocomplete Elasticsearch stopped collecting early. */
export const AUTOCOMPLETE_TIMED_OUT = { took: 15000, timed_out: true, options: [] };
