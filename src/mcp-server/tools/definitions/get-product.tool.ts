/**
 * @fileoverview Tool definition for fetching a food product by barcode from Open Food Facts.
 * @module mcp-server/tools/definitions/get-product
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { markdownImage } from '@cyanheads/mcp-ts-core/utils';
import { hasCheckDigitMismatch } from '@/mcp-server/tools/barcode-check-digit.js';
import {
  figureText,
  GREEN_SCORE_POINTS_DESCRIPTION,
  gradeWithPoints,
  MODIFIERS_MEANING,
  NUTRISCORE_POINTS_DESCRIPTION,
  type StoredAsSold,
  settleStoredAsSold,
  storedAsSoldSchema,
} from '@/mcp-server/tools/definitions/compare-products.tool.js';
import {
  nutriscoreComponents,
  nutriscoreLines,
  readNutriscoreComponents,
} from '@/mcp-server/tools/nutriscore-components.js';
import {
  detailFields,
  greenScoreLines,
  packagingLines,
  productDetails,
} from '@/mcp-server/tools/product-details.js';
import {
  isRenamed,
  mirrorCopyNote,
  mirrorSnapshotTrailer,
  RENAMED_FIELDS,
  sourceLine,
} from '@/mcp-server/tools/read-source.js';
import {
  completenessLabel,
  completenessScore,
  recordDates,
  recordDatesLine,
  withdrawal,
  withdrawalFields,
  withdrawalLine,
} from '@/mcp-server/tools/record-metadata.js';
import {
  holdsOnlyPreparedFigures,
  type NutrimentBasis,
  nutrimentFigure,
} from '@/services/openfoodfacts/nutrition-sets.js';
import { getOpenFoodFactsService } from '@/services/openfoodfacts/openfoodfacts-service.js';
import {
  BARCODE_PATTERN,
  BARCODE_PATTERN_MESSAGE,
  PRODUCT_FIELD_NAMES,
  type RawIngredient,
  type RawNutriments,
  type RawProduct,
  stripBarcodeSpacing,
} from '@/services/openfoodfacts/types.js';
import { mdCodeFence, mdInline } from '@/utils/markdown.js';

/**
 * Fields a requested field needs to be readable, fetched alongside it. Open Food Facts returns
 * exactly the `fields=` list it is given, so a subset that names a value without its denominator
 * gets figures nothing can interpret — per-serving nutrition with no serving size, a serving unit
 * with no quantity to describe, a quantity with no unit. Expanding the request is what keeps the
 * response's own claim about why something is missing true: an absent value is absent upstream,
 * never merely unasked-for. `serving_size` has no entry because the line it renders claims nothing
 * about a parsed quantity it was not asked for. `nutrient_levels` needs `nutriments`, whose
 * preparation state is the levels' basis. Ingredients text needs `lang`, the language it is
 * written in or keyed against. A score's points need its grade: points read alone print beside
 * `N/A`, which a grade the record holds would contradict. Walking the expanding set also
 * resolves indirect dependencies once, including cycles between serving fields.
 */
const FIELD_DEPENDENCIES: Record<string, readonly string[]> = {
  data_quality_tags: ['data_quality_errors_tags', 'data_quality_warnings_tags'],
  ecoscore_components: ['ecoscore_score', 'ecoscore_grade'],
  ecoscore_score: ['ecoscore_grade'],
  ingredients_text: ['lang'],
  ingredients_text_languages: ['lang'],
  nova_markers: ['nova_group'],
  nutriscore_components: ['nutriscore_score', 'nutriscore_grade'],
  nutriscore_grade: ['nutriscore_version', 'nutriscore_grade_2021'],
  nutriscore_score: ['nutriscore_grade'],
  nutriments: ['serving_size', 'serving_quantity', 'serving_quantity_unit'],
  nutrient_levels: ['nutriments', 'serving_size', 'serving_quantity', 'serving_quantity_unit'],
  serving_quantity_unit: ['serving_quantity', 'serving_size'],
  serving_quantity: ['serving_size', 'serving_quantity_unit'],
};

/**
 * The caller's field subset plus every field those depend on, in request order with the additions
 * appended. Deduplicated, so naming a dependency explicitly costs nothing.
 */
function expandFields(fields: readonly string[]): string[] {
  const expanded = new Set(fields);
  for (const field of expanded) {
    for (const dependency of FIELD_DEPENDENCIES[field] ?? []) expanded.add(dependency);
  }
  expanded.add('taken_off_market');
  expanded.add('taken_off_market_since');
  return [...expanded];
}

type UpstreamField = (typeof PRODUCT_FIELD_NAMES)[number];
type RenamedField = keyof typeof RENAMED_FIELDS;

/** The `fields` enum: every field a full read requests, in request order, under its output name. */
const FIELD_OPTIONS = PRODUCT_FIELD_NAMES.map(
  (field): Exclude<UpstreamField, RenamedField> | (typeof RENAMED_FIELDS)[RenamedField] =>
    isRenamed(field) ? RENAMED_FIELDS[field] : field,
);

/** The upstream field a `fields` value is requested as: the one renamed to it, or its own name. */
function upstreamField(field: string): string {
  return Object.entries(RENAMED_FIELDS).find(([, name]) => name === field)?.[0] ?? field;
}

/** One nutrient from the open map: the figure plus the unit Open Food Facts normalized it to. */
type NutrimentEntry = { value: number; unit?: string };

type NamedNutriments = {
  energy_kcal_100g?: number;
  fat_100g?: number;
  saturated_fat_100g?: number;
  carbohydrates_100g?: number;
  carbohydrates_total_100g?: number;
  sugars_100g?: number;
  fiber_100g?: number;
  proteins_100g?: number;
  salt_100g?: number;
  sodium_100g?: number;
  energy_kcal_serving?: number;
  fat_serving?: number;
  sugars_serving?: number;
};

type NormalizedNutriments = NamedNutriments & {
  additional_100g?: Record<string, NutrimentEntry>;
  additional_serving?: Record<string, NutrimentEntry>;
  modifiers?: Record<string, string>;
  stored_as_sold?: StoredAsSold;
};

/**
 * The named output fields: each one's hyphenated Open Food Facts nutrient, its basis, and its key.
 * `carbohydrates-total` (total carbohydrates including fiber) is a nutrient of its own in Open Food
 * Facts' taxonomy, beside `carbohydrates`, so each keeps its own field and neither is derived from
 * the other.
 */
const NUTRIMENT_MAP: [nutrient: string, basis: NutrimentBasis, key: keyof NamedNutriments][] = [
  ['energy-kcal', '_100g', 'energy_kcal_100g'],
  ['fat', '_100g', 'fat_100g'],
  ['saturated-fat', '_100g', 'saturated_fat_100g'],
  ['carbohydrates', '_100g', 'carbohydrates_100g'],
  ['carbohydrates-total', '_100g', 'carbohydrates_total_100g'],
  ['sugars', '_100g', 'sugars_100g'],
  ['fiber', '_100g', 'fiber_100g'],
  ['proteins', '_100g', 'proteins_100g'],
  ['salt', '_100g', 'salt_100g'],
  ['sodium', '_100g', 'sodium_100g'],
  ['energy-kcal', '_serving', 'energy_kcal_serving'],
  ['fat', '_serving', 'fat_serving'],
  ['sugars', '_serving', 'sugars_serving'],
];

/**
 * Raw keys already surfaced as named fields, derived from the map rather than restated, so the two
 * cannot drift apart. Exclusion is per exact key — not per base nutrient — because the named set is
 * asymmetric across suffixes: `saturated-fat_100g` is named while `saturated-fat_serving` is not,
 * so excluding by base name would drop the per-serving figure from both surfaces.
 */
const NAMED_RAW_KEYS = new Set(NUTRIMENT_MAP.map(([nutrient, basis]) => `${nutrient}${basis}`));

/**
 * Base keys that live in the nutriments map but are not nutrients. Open Food Facts stores the NOVA
 * processing class there alongside real nutrients (live-verified: `nova-group`, `nova-group_100g`,
 * `nova-group_serving`, with an empty `nova-group_unit`). It is already surfaced as the typed
 * `nova_group` field, so passing it through the open map would report the same classification twice
 * — once as a product score and once as a unitless "nutrient".
 */
const NON_NUTRIMENT_BASE_KEYS = new Set(['nova-group']);

/** Ends a nutrient's base name, and its open-map key, when a figure is for the prepared product. */
const PREPARED_SUFFIX = '_prepared';

/**
 * The unit Open Food Facts normalizes a nutrient's `_100g` and `_serving` figures to, mirroring its
 * own normalizer. The `{base}_unit` sibling is never read: no `_prepared` or estimate key has one,
 * and on a legacy record it holds the unit the contributor entered, so calcium entered as 120 mg is
 * stored as 0.12 beside `calcium_unit: "mg"` and is 0.12 g. A `_prepared` variant takes its base
 * nutrient's unit; pH and the glycemic index have none. One departure from Open Food Facts' own
 * label: it files energy-from-fat under "g", but its gram conversion turns kcal into kJ and leaves
 * kJ as entered, so the stored figure is kilojoules.
 */
function normalizedUnit(base: string): string | undefined {
  const nutrient = base.endsWith(PREPARED_SUFFIX) ? base.slice(0, -PREPARED_SUFFIX.length) : base;
  switch (nutrient) {
    case 'energy':
    case 'energy-kj':
    case 'energy-from-fat':
      return 'kJ';
    case 'energy-kcal':
      return 'kcal';
    case 'alcohol':
      return '% vol';
    case 'cocoa':
    case 'whole-grain':
    case 'moisture':
    case 'crude-ash':
    case 'crude-fat':
    case 'crude-fibre':
    case 'crude-protein':
      return '%';
    case 'water-hardness':
      return 'mmol/l';
    case 'ph':
    case 'glycemic-index':
      return;
  }
  return nutrient.startsWith('fruits') || nutrient.startsWith('collagen') ? '%' : 'g';
}

/** The unit every open-map entry carries, stated on `additional_100g`, which the serving map points to. */
const NUTRIMENT_UNIT_DESCRIPTION =
  'Unit Open Food Facts normalizes this nutrient to: "g" for most, "kJ" for energy, energy_kj, and energy_from_fat, "kcal" for energy_kcal, "% vol" for alcohol, "%" for the fruits-vegetables, collagen, cocoa, whole-grain, moisture, and crude (ash, fat, fibre, protein) ratios, and "mmol/l" for water hardness; a _prepared entry takes its base nutrient\'s unit. Absent for the unitless pH and glycemic index.';

/** A nutrient's name in the open maps and in `modifiers`: hyphens become underscores. */
const nutrientName = (base: string) => base.replaceAll('-', '_');

/**
 * Collects every figure on `basis` that is not already a named field, keyed by `nutrientName` and
 * labeled with its normalized unit, and notes in `modifiers` the modifier of each that has one.
 * Values are passed through as Open Food Facts normalized them, never rescaled.
 */
function collectAdditional(
  raw: RawNutriments,
  basis: NutrimentBasis,
  modifiers: Map<string, string>,
): Record<string, NutrimentEntry> | undefined {
  const result: Record<string, NutrimentEntry> = {};
  for (const rawKey of Object.keys(raw)) {
    if (!rawKey.endsWith(basis) || NAMED_RAW_KEYS.has(rawKey)) continue;
    const base = rawKey.slice(0, -basis.length);
    if (NON_NUTRIMENT_BASE_KEYS.has(base)) continue;
    const figure = nutrimentFigure(raw, base, basis);
    if (!figure) continue;
    const { value, modifier } = figure;
    const unit = normalizedUnit(base);
    const name = nutrientName(base);
    result[name] = { value, ...(unit !== undefined && { unit }) };
    if (modifier !== undefined) modifiers.set(name, modifier);
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** Normalize the raw hyphenated nutriments map to the output schema shape. */
function normalizeNutriments(raw: RawNutriments | undefined): NormalizedNutriments | undefined {
  if (!raw) return;
  const result: NormalizedNutriments = {};
  const modifiers = new Map<string, string>();
  for (const [nutrient, basis, key] of NUTRIMENT_MAP) {
    const figure = nutrimentFigure(raw, nutrient, basis);
    if (!figure) continue;
    result[key] = figure.value;
    if (figure.modifier !== undefined) modifiers.set(nutrientName(nutrient), figure.modifier);
  }
  const additional_100g = collectAdditional(raw, '_100g', modifiers);
  if (additional_100g) result.additional_100g = additional_100g;
  const additional_serving = collectAdditional(raw, '_serving', modifiers);
  if (additional_serving) result.additional_serving = additional_serving;
  if (modifiers.size > 0) result.modifiers = Object.fromEntries(modifiers);

  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * One open-map entry as `format()` receives it. Takes the Zod inferred shape
 * (`unit?: string | undefined`) rather than `NutrimentEntry`, since `format()` is typed from the
 * output schema and the project runs `exactOptionalPropertyTypes`.
 */
type RenderedEntry = [key: string, nutrient: { value: number; unit?: string | undefined }];

/** Split an open map by preparation state, each side in map order. */
function byPreparation(map: Record<string, RenderedEntry[1]> = {}): {
  asSold: RenderedEntry[];
  prepared: RenderedEntry[];
} {
  const entries = Object.entries(map);
  return {
    asSold: entries.filter(([key]) => !key.endsWith(PREPARED_SUFFIX)),
    prepared: entries.filter(([key]) => key.endsWith(PREPARED_SUFFIX)),
  };
}

/** Render open-map nutrients as markdown bullets, each carrying its modifier and its unit. */
function additionalLines(
  entries: RenderedEntry[],
  modifiers: ReadonlyMap<string, string>,
): string[] {
  return entries.map(
    ([key, { value, unit }]) =>
      `  - ${mdInline(key)}: ${figureText(value, modifiers.get(key))}${unit ? ` ${mdInline(unit)}` : ''}`,
  );
}

/**
 * A per-serving section's heading, plus a disclosure when no serving size is recorded. The serving
 * size is the denominator for everything in the section, so it is restated here rather than left
 * to the header line — bare per-serving numbers are unusable without it, and its absence is stated
 * outright instead of being silently omitted.
 */
function servingSectionHead(title: string, servingSize: string | undefined): string[] {
  const heading = `\n### ${title}${servingSize ? ` (per ${mdInline(servingSize)})` : ''}`;
  return servingSize === undefined
    ? [
        heading,
        '*Serving size not recorded by Open Food Facts — the figures below have no stated denominator.*',
      ]
    : [heading];
}

/** Join a canonical tag list for display, escaping each value for the line it lands on. */
function tagList(tags: string[]): string {
  return tags.map(mdInline).join(', ');
}

/**
 * The figures Open Food Facts computed a record's nutrient levels on. It computes them on its
 * aggregated set, where prepared figures win, and a v2 read's `nutriments` hold only prepared
 * figures exactly when that set is the prepared one.
 */
type NutrientLevelBasis = 'as_sold' | 'prepared';

/** The levels as the output carries them, upstream `saturated-fat` keyed `saturated_fat`. */
type NutrientLevels = {
  basis: NutrientLevelBasis;
  fat?: string;
  saturated_fat?: string;
  sugars?: string;
  salt?: string;
};

/** Upstream key, output key, and display label of each level, in the order both surfaces list them. */
const NUTRIENT_LEVEL_KEYS = [
  ['fat', 'fat', 'fat'],
  ['saturated-fat', 'saturated_fat', 'saturated fat'],
  ['sugars', 'sugars', 'sugars'],
  ['salt', 'salt', 'salt'],
] as const;

/** What the text adds to levels computed on prepared figures, which the as-sold ones can contradict. */
const PREPARED_LEVELS_NOTE =
  ' — Open Food Facts computed these on the prepared figures, so they can disagree with the as-sold ones.';

/**
 * A read's levels under `basis`, or `undefined` when it carries none: `{}` (Open Food Facts
 * computed none), an absent field, or no non-empty verdict on the four nutrients it rates.
 */
function normalizeNutrientLevels(
  raw: RawProduct['nutrient_levels'],
  basis: NutrientLevelBasis,
): NutrientLevels | undefined {
  const levels: NutrientLevels = { basis };
  for (const [rawKey, key] of NUTRIENT_LEVEL_KEYS) {
    const level = raw?.[rawKey];
    if (typeof level === 'string' && level !== '') levels[key] = level;
  }
  return Object.keys(levels).length > 1 ? levels : undefined;
}

/**
 * The description of one level, `nutrient` named as the text names it. The values and when a level
 * is absent are stated once, on `nutrient_levels`.
 */
const levelDescription = (nutrient: string) =>
  `${nutrient.charAt(0).toUpperCase()}${nutrient.slice(1)} level.`;

/**
 * Fields every parsed-ingredient entry carries, at every level of the tree, each described in that
 * level's words: the top level states what a field holds, and the levels below name their own entry
 * rather than restate it. A factory rather than a shared object so each level gets its own schema
 * instances.
 */
const ingredientEntryFields = (describe: Record<keyof IngredientEntry, string>) => ({
  id: z.string().optional().describe(describe.id),
  text: z.string().describe(describe.text),
  percent: z.number().optional().describe(describe.percent),
  percent_estimate: z.number().optional().describe(describe.percent_estimate),
  vegan: z.string().optional().describe(describe.vegan),
  vegetarian: z.string().optional().describe(describe.vegetarian),
});

/** The descriptions of a below-top entry's fields, `entry` naming that entry. */
const nestedEntryDescriptions = (entry: string, percentEstimate: string) => ({
  id: `Canonical ID of the ${entry}.`,
  text: `Name of the ${entry} as listed.`,
  percent: `Percentage Open Food Facts parsed for the ${entry}, which it may rescale relative to the whole product.`,
  percent_estimate: percentEstimate,
  vegan: `Vegan verdict for the ${entry}.`,
  vegetarian: `Vegetarian verdict for the ${entry}.`,
});

/**
 * Deepest level of the parsed-ingredient tree the output schema declares. The schema is written
 * out level by level rather than as a self-referential one: a recursive schema overflows the
 * definition linter's stack and emits `$defs`/`$ref`, which some clients reject. Three is the
 * deepest Open Food Facts has been observed to nest (616 products surveyed); upstream permits more,
 * so a deeper entry is folded in at this level rather than dropped (see `buildIngredients`).
 */
const INGREDIENT_TREE_DEPTH = 3;

/** A third-level entry — the deepest the schema declares, so it carries no `ingredients` of its own. */
const thirdLevelIngredient = z
  .object(
    ingredientEntryFields(
      nestedEntryDescriptions(
        'third-level entry',
        'Share of the whole product, in percent, as at the second level.',
      ),
    ),
  )
  .describe('A third-level sub-ingredient, or one nested deeper upstream.');

/** A second-level entry, whose own sub-ingredients are the third level. */
const secondLevelIngredient = z
  .object({
    ...ingredientEntryFields(
      nestedEntryDescriptions(
        'sub-ingredient',
        "Its share of the whole product, not of its parent, in percent — the parent's estimate already includes it, so summing across levels double-counts.",
      ),
    ),
    ingredients: z
      .array(thirdLevelIngredient)
      .optional()
      .describe(
        'Its sub-ingredients; anything nested deeper upstream is listed here too, right after the entry it belongs under, so none is dropped.',
      ),
  })
  .describe('A sub-ingredient of a top-level entry.');

/** The fields of one parsed-ingredient entry, at any level. */
type IngredientEntry = {
  id?: string;
  text: string;
  percent?: number;
  percent_estimate?: number;
  vegan?: string;
  vegetarian?: string;
};

/** One parsed-ingredient entry and its sub-ingredients, as the output carries them. */
type IngredientOutput = IngredientEntry & { ingredients?: IngredientOutput[] };

/**
 * Normalize a parsed-ingredient list, keeping each entry's sub-ingredients nested under it down to
 * `INGREDIENT_TREE_DEPTH`. At that level an entry cannot carry `ingredients`, so its descendants
 * are folded in after it in pre-order: only the parentage below the third level is flattened, and
 * nothing is dropped. An empty upstream `ingredients` array is not carried — it means no children.
 */
function buildIngredients(raw: RawIngredient[], level = 1): IngredientOutput[] {
  return raw.flatMap((ing) => {
    const entry: IngredientOutput = {
      ...(ing.id && { id: ing.id }),
      text: ing.text ?? '',
      ...(typeof ing.percent === 'number' && { percent: ing.percent }),
      ...(typeof ing.percent_estimate === 'number' && {
        percent_estimate: ing.percent_estimate,
      }),
      ...(ing.vegan && { vegan: ing.vegan }),
      ...(ing.vegetarian && { vegetarian: ing.vegetarian }),
    };
    const children = ing.ingredients ?? [];
    if (children.length === 0) return [entry];
    if (level < INGREDIENT_TREE_DEPTH) {
      return [{ ...entry, ingredients: buildIngredients(children, level + 1) }];
    }
    return [entry, ...buildIngredients(children, level)];
  });
}

/**
 * A parsed-ingredient entry as `format()` receives it. Structural rather than the output type,
 * since the Zod-inferred shape differs per level and the project runs `exactOptionalPropertyTypes`.
 */
type RenderedIngredient = {
  id?: string | undefined;
  text: string;
  percent?: number | undefined;
  percent_estimate?: number | undefined;
  vegan?: string | undefined;
  vegetarian?: string | undefined;
  ingredients?: RenderedIngredient[] | undefined;
};

/**
 * Render a parsed-ingredient tree as a nested Markdown list, each sub-ingredient indented under
 * its parent. The estimate is rendered at full precision — rounding to one decimal turned 56.85
 * into "56.9", an unrecoverable loss since re-calling returns the same text — and "maybe" is kept,
 * since it is a real Open Food Facts verdict (the status depends on sourcing), not an unknown.
 */
function ingredientLines(entries: RenderedIngredient[], depth = 0): string[] {
  return entries.flatMap((ing) => {
    const attrs: string[] = [];
    if (ing.id) attrs.push(`id: ${mdInline(ing.id)}`);
    const estimate = ing.percent_estimate === undefined ? undefined : `~${ing.percent_estimate}%`;
    if (ing.percent !== undefined) {
      attrs.push(estimate ? `${ing.percent}% (${estimate})` : `${ing.percent}%`);
    } else if (estimate) attrs.push(estimate);
    if (ing.vegan) attrs.push(`vegan: ${mdInline(ing.vegan)}`);
    if (ing.vegetarian) attrs.push(`vegetarian: ${mdInline(ing.vegetarian)}`);
    const line = `${'  '.repeat(depth)}- ${mdInline(ing.text)}${attrs.length > 0 ? ` (${attrs.join(', ')})` : ''}`;
    return [line, ...ingredientLines(ing.ingredients ?? [], depth + 1)];
  });
}

/**
 * Render the serving denominator: the printed label plus the parsed quantity when OFF has one.
 * Only called when at least one of the two exists — a product with neither gets the disclosure in
 * the per-serving section instead, where the missing denominator is what the reader needs to know.
 */
function servingSizeLine(
  servingSize: string | undefined,
  quantity: number | undefined,
  unit: string | undefined,
): string {
  const parsed =
    quantity !== undefined
      ? ` (parsed: ${quantity}${unit ? ` ${mdInline(unit)}` : ' — unit not recorded'})`
      : '';
  const printed = servingSize === undefined ? 'Not printed on the label' : mdInline(servingSize);
  return `**Serving size:** ${printed}${parsed}`;
}

export const offGetProductTool = tool('off_get_product', {
  title: 'Get Food Product by Barcode',
  description:
    'Fetch a packaged food product by barcode (4–40 digits: EAN-13, EAN-8, UPC, and the shorter and longer codes Open Food Facts also holds) from Open Food Facts. Returns name and generic name, brand, quantity, ingredients (raw text and parsed list with parsed and estimated percentages), declared allergens, trace allergens the label warns about, additives, the vegan/vegetarian/palm-oil analysis, computed scores (Nutri-Score a–e and Green-Score, each with the points behind its grade, and NOVA 1–4 with its markers), the fat, saturated fat, sugars, and salt levels Open Food Facts computes, nutrition per serving and per 100 g, or per 100 ml for liquids, categories, labels, packaging parts and weights, origins, countries of sale, image URLs, data completeness, quality errors and warnings, Nutri-Score formula and 2021 grade, Nutri-Score and Green-Score components, and when the record was last modified and created. The ingredients text is in the record\'s main language and can be a contributor\'s translation. Open Food Facts is a crowd-sourced database — a missing contributor field means "not yet entered by contributors," not that the attribute is absent from the actual product. Nutrition is the exception: Open Food Facts returns one preparation state per read, so a read of prepared figures (_prepared keys) omits as-sold figures the record can still hold; one more product read then fetches the as-sold set the record stores into the as-sold fields, and nutriments.stored_as_sold says how it went. Computed scores carry regional formula caveats and are indicators, not absolute rankings; Nutri-Score points rank products of one kind only. Data is under ODbL 1.0 — cite Open Food Facts in downstream use.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    barcode: z
      .string()
      .overwrite(stripBarcodeSpacing)
      .regex(BARCODE_PATTERN, BARCODE_PATTERN_MESSAGE)
      .describe(
        'Product barcode, digits only: 4–40 digits after any leading zeros; the barcode of an off_search_products row works as is. Example: "3017620422003" (Nutella FR).',
      ),
    fields: z
      .array(z.enum(FIELD_OPTIONS))
      .optional()
      .describe(
        'Subset of fields to return, to cut payload; omitting it returns all standard fields. A field arrives with what it depends on: nutriments brings serving_size, serving_quantity, and serving_quantity_unit; serving_quantity and serving_quantity_unit each bring the other plus serving_size; nutrient_levels brings nutriments and the same serving fields; ingredients_text and ingredients_text_languages bring lang; nova_markers brings nova_group; nutriscore_score brings nutriscore_grade and ecoscore_score brings ecoscore_grade. nutriscore_components brings nutriscore_score and nutriscore_grade. nutriscore_grade always includes nutriscore_version and nutriscore_grade_2021. ecoscore_components brings ecoscore_score and ecoscore_grade. data_quality_tags brings data_quality_errors_tags and data_quality_warnings_tags. Every subset includes taken_off_market and taken_off_market_since. requested_fields echoes the full set fetched.',
      ),
  }),

  output: z.object({
    barcode: z
      .string()
      .describe(
        'The input barcode, echoed as its digits with any spaces and invisible characters removed, even when Open Food Facts holds the record under another form of the code (030000010402 resolves to 0030000010402).',
      ),
    product: z
      .object({
        product_name: z.string().optional().describe('Product name.'),
        generic_name: z
          .string()
          .optional()
          .describe(
            'What the product is, in its main language (e.g. "Cacao fortement dégraissé sucré." for "1848"), often the only description when product_name is a brand or line name. Absent when none is entered in the main language, even if a translation exists.',
          ),
        brands: z.string().optional().describe('Brand name(s), comma-separated.'),
        quantity: z
          .string()
          .optional()
          .describe('Net quantity as printed on packaging (e.g. "400g").'),
        lang: z
          .string()
          .optional()
          .describe(
            'Language code of the record\'s main language (e.g. "en"), the language ingredients_text is in.',
          ),
        ingredients_text: z
          .string()
          .optional()
          .describe(
            "Raw ingredients text in the record's main language, the one lang names. It can be a contributor's translation rather than the text on the pack, so when it is short or disagrees with allergens_tags, check ingredients_text_languages and the image_ingredients_url photo.",
          ),
        ingredients_text_languages: z
          .record(
            z.string().describe('Language code (e.g. "fr").'),
            z.string().describe('The ingredients text entered in that language.'),
          )
          .optional()
          .describe(
            'Ingredients text in every language entered, keyed by language code, the main language included; empty ones are left out.',
          ),
        ingredients: z
          .array(
            z
              .object({
                ...ingredientEntryFields({
                  id: 'Canonical ingredient ID (e.g. "en:sugar").',
                  text: 'Ingredient name as it appears in the list.',
                  percent:
                    'Percentage Open Food Facts parsed. It may derive this from grams or rescale nested values, so it can differ from the label.',
                  percent_estimate: 'Estimated share of the whole product, in percent.',
                  vegan: 'Vegan verdict: "yes", "no", or "maybe"; absent when unknown.',
                  vegetarian: 'Vegetarian verdict, in the same values.',
                }),
                ingredients: z
                  .array(secondLevelIngredient)
                  .optional()
                  .describe(
                    'Sub-ingredients of this entry (e.g. the flours under "cereal"), in the same entry shape, nested up to two more levels; absent when it has none.',
                  ),
              })
              .describe('A top-level ingredient entry.'),
          )
          .optional()
          .describe(
            'Parsed ingredient list, top level in label order, each entry carrying its sub-ingredients.',
          ),
        allergens_tags: z
          .array(z.string())
          .optional()
          .describe(
            'Canonical allergen tag IDs (e.g. "en:milk"). Absence means not yet entered — not that the product is allergen-free.',
          ),
        traces_tags: z
          .array(z.string())
          .optional()
          .describe(
            'Allergen tag IDs the label warns the product may contain as traces (e.g. "en:nuts"), apart from the allergens_tags it declares. ["en:none"] means the label states no traces; empty or absent means not yet entered, not trace-free. Values resolve through off_browse_taxonomy\'s allergens facet.',
          ),
        additives_tags: z
          .array(z.string())
          .optional()
          .describe('E-number additive tag IDs (e.g. "en:e322", "en:e322i").'),
        ingredients_analysis_tags: z
          .array(z.string())
          .optional()
          .describe(
            'Product-level vegan, vegetarian, and palm-oil verdicts Open Food Facts computes from the parsed ingredients (e.g. "en:non-vegan", "en:palm-oil-free"); "maybe-" and "-status-unknown" values mean the ingredients could not settle it.',
          ),
        ...detailFields,
        nutriscore_grade: z
          .string()
          .optional()
          .describe(
            'Nutri-Score grade: "a" (highest nutritional quality) through "e"; "unknown" when the nutrition entered cannot compute it, or "not-applicable" for categories the score does not cover. Regional formula variants exist.',
          ),
        nutriscore_score: z.number().optional().describe(NUTRISCORE_POINTS_DESCRIPTION),
        nutriscore_components: nutriscoreComponents.optional(),
        nova_group: z
          .number()
          .optional()
          .describe(
            'NOVA food processing class (1=unprocessed, 2=culinary ingredients, 3=processed, 4=ultra-processed). Absent when not enough data.',
          ),
        nova_markers: z
          .array(
            z
              .object({
                group: z
                  .number()
                  .describe(
                    'NOVA group indicated by this marker, which can differ from the final nova_group.',
                  ),
                source: z
                  .string()
                  .describe('Marker source as recorded by Open Food Facts, e.g. "categories".'),
                tag: z.string().describe('Tag identifying the marker, e.g. "en:sodas".'),
              })
              .describe('One source and tag pair recorded for a NOVA group.'),
          )
          .optional()
          .describe(
            'All NOVA markers in ascending group order, preserving source order within a group. An empty list means Open Food Facts recorded no markers. Absent when unavailable.',
          ),
        ecoscore_grade: z
          .string()
          .optional()
          .describe(
            'Green-Score (formerly Eco-Score) environmental impact grade: "a-plus" (lowest impact), then "a" through "f"; "unknown" when its data is missing, or "not-applicable" for categories it does not cover. Varies with how complete the packaging, origins, and transport data are.',
          ),
        ecoscore_score: z.number().optional().describe(GREEN_SCORE_POINTS_DESCRIPTION),
        nutrient_levels: z
          .object({
            basis: z
              .enum(['as_sold', 'prepared'])
              .describe(
                'Which figures the levels describe: "as_sold", or "prepared" when this read\'s nutrition is the prepared product\'s, which Open Food Facts prefers for the levels. A prepared verdict can disagree with the as-sold figures nutriments fills from the stored set.',
              ),
            fat: z.string().optional().describe(levelDescription('fat')),
            saturated_fat: z.string().optional().describe(levelDescription('saturated fat')),
            sugars: z.string().optional().describe(levelDescription('sugars')),
            salt: z.string().optional().describe(levelDescription('salt')),
          })
          .optional()
          .describe(
            'Open Food Facts\' verdict on fat, saturated fat, sugars, and salt per 100 g, or per 100 ml for liquids: each "low", "moderate", or "high" against fixed thresholds (halved for en:beverages), and absent when Open Food Facts has no figure for that nutrient. It is computed on one set of figures, the prepared ones when the record holds them; basis says which. Absent when none was computed, as for a record without nutrition figures or an exempt category (tea, coffee).',
          ),
        nutriments: z
          .object({
            energy_kcal_100g: z.number().optional().describe('Energy in kcal.'),
            fat_100g: z.number().optional().describe('Total fat in grams.'),
            saturated_fat_100g: z.number().optional().describe('Saturated fat in grams.'),
            carbohydrates_100g: z
              .number()
              .optional()
              .describe(
                "Carbohydrates in grams: Open Food Facts' carbohydrates nutrient, which records entered from US labels often fill with the label's total, fiber included; carbohydrates_total_100g is the separate total.",
              ),
            carbohydrates_total_100g: z
              .number()
              .optional()
              .describe(
                "Total carbohydrates including fiber in grams. A separate Open Food Facts nutrient from carbohydrates_100g, never derived from or merged into it; a record can hold either, both, or neither, and its per-serving figure is additional_serving's carbohydrates_total.",
              ),
            sugars_100g: z.number().optional().describe('Total sugars in grams.'),
            fiber_100g: z.number().optional().describe('Dietary fiber in grams.'),
            proteins_100g: z.number().optional().describe('Protein in grams.'),
            salt_100g: z.number().optional().describe('Salt in grams.'),
            sodium_100g: z.number().optional().describe('Sodium in grams.'),
            energy_kcal_serving: z.number().optional().describe('Energy in kcal.'),
            fat_serving: z.number().optional().describe('Total fat in grams.'),
            sugars_serving: z.number().optional().describe('Total sugars in grams.'),
            additional_100g: z
              .record(
                z.string().describe('Nutrient name, hyphens normalized to underscores.'),
                z
                  .object({
                    value: z.number().describe('The figure Open Food Facts holds.'),
                    unit: z.string().optional().describe(NUTRIMENT_UNIT_DESCRIPTION),
                  })
                  .describe('One nutrient figure with the unit it is expressed in.'),
              )
              .optional()
              .describe(
                'Every other nutrient this read returned on the _100g basis, keyed by normalized name (calcium, iron, vitamin_c, trans_fat, added_sugars, cholesterol, energy in kJ, …), so a nutrient appears in exactly one place. A key ending in _prepared (energy_kcal_prepared, …) is a prepared-product figure. Micronutrients are in grams: calcium 0.071 g is 71 mg.',
              ),
            additional_serving: z
              .record(
                z.string().describe('Nutrient name, as additional_100g keys it.'),
                z
                  .object({
                    value: z.number().describe('The figure Open Food Facts holds per serving.'),
                    unit: z.string().optional().describe('Its unit, as in additional_100g.'),
                  })
                  .describe('One per-serving figure with its unit.'),
              )
              .optional()
              .describe(
                "The same nutrients per serving, plus the per-serving figures of macros named only on the _100g side (saturated_fat, carbohydrates, carbohydrates_total, fiber, proteins, salt, sodium). Percent, % vol, and unitless figures are concentrations, equal to the per-100 figure. A _prepared key is scaled from the per-100 figure by serving_quantity, often a powder's dry portion rather than the prepared serving, so it can describe a fraction of what is consumed.",
              ),
            modifiers: z
              .record(
                z.string().describe('Nutrient name, _prepared suffix included.'),
                z.string().describe('The modifier as stored.'),
              )
              .optional()
              .describe(
                `The modifier Open Food Facts stores with each nutrient that has one, keyed as the additional maps spell it (energy_kcal, saturated_fat, sugars_prepared); one entry covers the per-100 and per-serving figures. ${MODIFIERS_MEANING}`,
              ),
            stored_as_sold: storedAsSoldSchema('this product'),
          })
          .optional()
          .describe(
            "Nutrition figures under underscore keys: a _100g figure is per 100 g, or per 100 ml for liquids, and a _serving figure is per serving_size, absent when no serving size is recorded. The named fields hold as-sold figures; keys ending in _prepared in the additional maps hold prepared-product ones. Open Food Facts returns one preparation state per read, and prepared wins, so when the product read returns only prepared figures the record's stored as-sold set is read as well and fills the as-sold _100g fields, never the per-serving ones; stored_as_sold says how that went.",
          ),
        serving_size: z
          .string()
          .optional()
          .describe(
            'Serving size as printed on the label (e.g. "28 g", "1 can (12 fl oz)"), the denominator of every per-serving figure; without it, per-serving and per-100 values cannot be converted.',
          ),
        serving_quantity: z
          .number()
          .optional()
          .describe(
            'Serving size parsed to a number, in serving_quantity_unit; absent when the printed size did not parse.',
          ),
        serving_quantity_unit: z
          .string()
          .optional()
          .describe(
            'Unit of serving_quantity: usually "g", but "ml" for liquids, so never assume grams.',
          ),
        categories_tags: z
          .array(z.string())
          .optional()
          .describe(
            'Category tag IDs (e.g. "en:spreads"), usable as off_search_products filter values.',
          ),
        labels_tags: z
          .array(z.string())
          .optional()
          .describe(
            'Label/certification tag IDs (e.g. "en:organic"). Absence means not yet entered.',
          ),
        packaging_tags: z
          .array(z.string())
          .optional()
          .describe(
            'Packaging tags (e.g. "en:cardboard"). These can disagree with packaging_components.',
          ),
        origins_tags: z
          .array(z.string())
          .optional()
          .describe('Ingredient origin tag IDs (e.g. "en:france"). Frequently empty.'),
        stores_tags: z
          .array(z.string())
          .optional()
          .describe(
            'Undated contributor reports of stores where the product was found. Use one name as store in off_search_products. These reports do not establish current stock.',
          ),
        emb_codes_tags: z
          .array(z.string())
          .optional()
          .describe(
            'Recorded packager marks. Pass one as packager_code in off_search_products. A shared mark alone does not establish recall status.',
          ),
        countries_tags: z
          .array(z.string())
          .optional()
          .describe(
            'Countries where the product is sold (e.g. "en:france"), the values off_search_products takes as countries_tag; origins_tags is where the ingredients come from.',
          ),
        image_url: z.string().optional().describe('Front image URL (CDN-hosted JPEG).'),
        image_ingredients_url: z
          .string()
          .optional()
          .describe(
            'Photo of the ingredients panel (CDN-hosted JPEG): the one selected for English, else the main language, else the first by language code; absent when none is selected.',
          ),
        image_nutrition_url: z
          .string()
          .optional()
          .describe('Photo of the nutrition table, chosen the same way.'),
        completeness: z
          .number()
          .optional()
          .describe(
            'Data completeness as Open Food Facts reports it: higher is fuller, and it can exceed 1 (e.g. 1.0875); below 0.5, many fields are missing.',
          ),
        data_quality_tags: z
          .array(z.string())
          .optional()
          .describe(
            'All data quality tags, including completeness checks. A missing list is unknown.',
          ),
        data_quality_errors_tags: z
          .array(z.string())
          .optional()
          .describe(
            'Data quality errors reported by Open Food Facts. An empty list means none reported.',
          ),
        data_quality_warnings_tags: z
          .array(z.string())
          .optional()
          .describe(
            'Data quality warnings reported by Open Food Facts, empty when it reported none.',
          ),
        ...withdrawalFields,
        last_modified: z
          .string()
          .optional()
          .describe(
            'When the record was last edited, as an ISO 8601 time (e.g. "2026-05-26T19:35:02.000Z"); when source is "off_mirror", that of the revision the local copy holds.',
          ),
        created: z
          .string()
          .optional()
          .describe(
            'When the record was created, as an ISO 8601 time (e.g. "2014-11-09T21:02:13.000Z").',
          ),
      })
      .describe(
        'Product data, always present on success; a barcode with no contributor record raises not_found instead.',
      ),
    requested_fields: z
      .array(z.string())
      .optional()
      .describe(
        'When fields was passed, the subset fetched: those fields plus the ones they depend on. A field outside it is missing because it was not requested, not because Open Food Facts lacks it. Absent when all standard fields were requested.',
      ),
    source: z
      .enum(['off_api', 'off_mirror'])
      .describe(
        'Where this product was read: "off_api", Open Food Facts itself, or "off_mirror", this server\'s local copy of the Open Food Facts export, which serves the barcodes it holds where a deployment keeps one. A stored as-sold read reads the same source.',
      ),
    mirror_as_of: z
      .string()
      .optional()
      .describe(
        'ISO 8601 time up to which the local copy reflects every product contributed or edited on Open Food Facts. Present only when source is "off_mirror".',
      ),
  }),

  enrichment: {
    mirror_snapshot: z
      .string()
      .optional()
      .describe(
        'Freshness caveats for a product read from the local copy; present only when source is "off_mirror".',
      ),
  },

  enrichmentTrailer: {
    mirror_snapshot: { render: mirrorSnapshotTrailer },
  },

  errors: [
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No food record for this barcode (HTTP 404 or status 0). When a sister database holds it, product_type and the hint identify it. On an ordinary miss, check_digit_valid is false for a 12–14 digit GS1 mismatch.',
      severity: 'notice',
      recovery:
        'Try off_search_products with the product name or brand to find the correct barcode, or check that the barcode digits are correct.',
    },
    {
      reason: 'upstream_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Open Food Facts answers a 5xx other than 501 or 504, an HTML error page, or a malformed envelope, drops the connection, or is unreachable',
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry after a brief pause. If it keeps failing, Open Food Facts is degraded — check the barcode again later.',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'Open Food Facts misses the request or retry deadline, or answers 408, 425, or 504',
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry once. If it times out again, pass a narrower fields subset so Open Food Facts assembles less per request.',
    },
    {
      reason: 'upstream_rejected',
      code: JsonRpcErrorCode.InternalError,
      when: 'Open Food Facts refuses the request this server built, or this client, with a 4xx other than 404, 408, 425, or 429, a 501, or a redirect this server cannot follow',
      retryable: false,
      thrownBy: 'service',
      recovery:
        'Do not resend the same request — Open Food Facts will refuse it again, and the barcode is not what it refused. Read data.status and the upstream explanation in the message, and report the refusal rather than changing the input.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: "This server's per-minute product budget is spent, or Open Food Facts answers 429",
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Wait the seconds given in data.retryAfter, or about a minute when it is absent, then retry. Spread lookups out rather than issuing them in a burst.',
    },
  ],

  async handler(input, ctx) {
    const svc = getOpenFoodFactsService();
    // When the caller requests a specific field subset, pass it to the service to scope the API
    // request. The service has a default full-field set; using getProductFields() overrides it.
    // The subset is expanded first, so a requested field arrives with whatever it needs to be read.
    const fields = input.fields && input.fields.length > 0 ? expandFields(input.fields) : undefined;
    const read = fields
      ? await svc.getProductFields(input.barcode, fields.map(upstreamField).join(','), ctx)
      : await svc.getProduct(input.barcode, ctx);

    if (!read) {
      throw ctx.fail('not_found', `Barcode ${input.barcode} not found in Open Food Facts`, {
        barcode: input.barcode,
        ...(hasCheckDigitMismatch(input.barcode) && {
          check_digit_valid: false,
          recovery: {
            hint: 'Reread all the digits on the package. The GS1 check digit does not match, and the mistake could be anywhere. You can also search by name or brand with off_search_products.',
          },
        }),
      });
    }
    const { product } = read;

    ctx.log.info('Product fetched', {
      barcode: input.barcode,
      product_name: product.product_name,
      completeness: product.completeness,
      source: read.source,
    });

    // A read of prepared figures alone leaves out the as-sold ones the record can store, so their
    // stored set is read next. It never fails the call: an unread set comes back as such. The
    // nutrient levels were computed on those prepared figures, whatever the stored set fills in.
    const preparedOnly = holdsOnlyPreparedFigures(product.nutriments);
    const settled = preparedOnly
      ? settleStoredAsSold(
          input.barcode,
          product,
          await svc.readStoredAsSold(input.barcode, ctx, read),
        )
      : undefined;

    if (read.source === 'off_mirror') {
      ctx.enrich({
        mirror_snapshot: mirrorCopyNote(
          'This product comes',
          read.mirrorAsOf,
          'a later one is not',
        ),
      });
    }

    // Thread the requested subset through so format() can distinguish "not requested" from
    // "missing upstream data". The expanded list is what was asked of Open Food Facts, so it is
    // what the caller is told: every field that can appear in `product` is named in it. A full
    // request (no fields) leaves requested_fields absent.
    return {
      ...buildProductOutput(
        input.barcode,
        settled?.product ?? product,
        fields,
        settled?.stored_as_sold,
        preparedOnly ? 'prepared' : 'as_sold',
      ),
      source: read.source,
      ...(read.source === 'off_mirror' && { mirror_as_of: read.mirrorAsOf }),
    };
  },

  format: (result) => {
    const p = result.product;
    const lines: string[] = [];

    // When a field subset was requested, a section absent from `product` means "not requested",
    // not "missing upstream." Distinguish the two so the text never implies OFF lacks the data.
    const requested = result.requested_fields;
    const notRequested = (field: string): boolean =>
      requested !== undefined && !requested.includes(field);

    // A name that was never fetched is not an unknown name. Saying so here is the same
    // distinction the section lines below draw, applied to the one line that leads the response.
    const missingName = notRequested('product_name')
      ? 'Product name not requested'
      : 'Unknown product';
    lines.push(`## ${p.product_name === undefined ? missingName : mdInline(p.product_name)}`);
    lines.push(`**Barcode:** ${result.barcode}`);
    const withdrawn = withdrawalLine(p);
    if (withdrawn) lines.push(withdrawn);
    const dates = recordDatesLine(p);
    if (dates) lines.push(dates);
    if (requested && requested.length > 0) {
      lines.push(
        `**Requested fields:** ${requested.join(', ')} — sections outside this subset were not requested (not missing from Open Food Facts).`,
      );
    }
    if (p.generic_name) lines.push(`**Generic name:** ${mdInline(p.generic_name)}`);
    if (p.brands) lines.push(`**Brand:** ${mdInline(p.brands)}`);
    if (p.quantity) lines.push(`**Quantity:** ${mdInline(p.quantity)}`);
    if (p.lang) lines.push(`**Main language:** ${mdInline(p.lang)}`);
    if (p.serving_size !== undefined || p.serving_quantity !== undefined) {
      lines.push(servingSizeLine(p.serving_size, p.serving_quantity, p.serving_quantity_unit));
    }

    // Scores
    const scores: string[] = [];
    if (p.nutriscore_grade !== undefined || p.nutriscore_score !== undefined) {
      scores.push(`Nutri-Score: ${gradeWithPoints(p.nutriscore_grade, p.nutriscore_score)}`);
    }
    if (p.nutriscore_version) scores.push(`Nutri-Score formula: ${mdInline(p.nutriscore_version)}`);
    if (p.nutriscore_grade_2021)
      scores.push(`Nutri-Score under the 2021 formula: ${mdInline(p.nutriscore_grade_2021)}`);
    if (p.nova_group !== undefined) scores.push(`NOVA: ${p.nova_group}`);
    if (p.ecoscore_grade !== undefined || p.ecoscore_score !== undefined) {
      scores.push(`Green-Score: ${gradeWithPoints(p.ecoscore_grade, p.ecoscore_score)}`);
    }
    if (scores.length > 0) lines.push(`**Scores:** ${scores.join(' | ')}`);
    if (p.nutriscore_components) lines.push(...nutriscoreLines(p.nutriscore_components));
    if (p.ecoscore_components) lines.push(...greenScoreLines(p.ecoscore_components));
    if (p.nova_markers) {
      lines.push(p.nova_markers.length ? '**NOVA markers:**' : '**NOVA markers:** No markers');
      for (const { group, source, tag } of p.nova_markers) {
        lines.push(`- Group ${group}: ${mdInline(source)} — ${mdInline(tag)}`);
      }
    }

    const levels = p.nutrient_levels;
    if (levels) {
      const verdicts = NUTRIENT_LEVEL_KEYS.flatMap(([, key, label]) => {
        const level = levels[key];
        return level === undefined ? [] : [`${label}: ${mdInline(level)}`];
      });
      lines.push(
        `**Nutrient levels (basis: ${levels.basis}):** ${verdicts.join(' | ')}${levels.basis === 'prepared' ? PREPARED_LEVELS_NOTE : ''}`,
      );
    }

    // Nutrition
    if (p.nutriments) {
      const n = p.nutriments;
      // Rendering only: prepared figures stay in the open maps on structuredContent, and every
      // other key keeps its section and its order.
      const open100 = byPreparation(n.additional_100g);
      const openServing = byPreparation(n.additional_serving);
      const modifiers = new Map(Object.entries(n.modifiers ?? {}));
      const figure = (nutrient: string, value: number) =>
        figureText(value, modifiers.get(nutrient));

      // Open Food Facts stores liquids per 100 ml under the same _100g keys and no field reliably
      // says which basis a record is on, so the heading names both rather than asserting one.
      // A sub-nutrient nests only under its own parent: Saturated fat under Fat, Sugars under
      // Carbohydrates, else under Total carbohydrates. With no parent line it stands on a line of
      // its own, so it never reads as part of the line above it.
      const sub = (label: string, grams: string, nested: boolean) =>
        nested ? `  - ${label}: ${grams}g` : `**${label}:** ${grams}g`;
      const carbs = n.carbohydrates_100g;
      const carbsTotal = n.carbohydrates_total_100g;
      const sugars =
        n.sugars_100g === undefined
          ? []
          : [
              sub(
                'Sugars',
                figure('sugars', n.sugars_100g),
                carbs !== undefined || carbsTotal !== undefined,
              ),
            ];
      const per100: string[] = [];
      if (n.energy_kcal_100g !== undefined) {
        per100.push(`**Energy:** ${figure('energy_kcal', n.energy_kcal_100g)} kcal`);
      }
      if (n.fat_100g !== undefined) per100.push(`**Fat:** ${figure('fat', n.fat_100g)}g`);
      if (n.saturated_fat_100g !== undefined) {
        const grams = figure('saturated_fat', n.saturated_fat_100g);
        per100.push(sub('Saturated fat', grams, n.fat_100g !== undefined));
      }
      if (carbs !== undefined) {
        per100.push(`**Carbohydrates:** ${figure('carbohydrates', carbs)}g`, ...sugars);
      }
      if (carbsTotal !== undefined) {
        per100.push(
          `**Total carbohydrates (incl. fiber):** ${figure('carbohydrates_total', carbsTotal)}g`,
          ...(carbs === undefined ? sugars : []),
        );
      } else if (carbs === undefined) {
        per100.push(...sugars);
      }
      if (n.fiber_100g !== undefined) per100.push(`**Fiber:** ${figure('fiber', n.fiber_100g)}g`);
      if (n.proteins_100g !== undefined) {
        per100.push(`**Protein:** ${figure('proteins', n.proteins_100g)}g`);
      }
      if (n.salt_100g !== undefined) per100.push(`**Salt:** ${figure('salt', n.salt_100g)}g`);
      if (n.sodium_100g !== undefined) {
        per100.push(`**Sodium:** ${figure('sodium', n.sodium_100g)}g`);
      }
      if (open100.asSold.length > 0) {
        per100.push('**Other nutrients per 100 g / 100 ml:**');
        per100.push(...additionalLines(open100.asSold, modifiers));
      }
      if (per100.length > 0) lines.push('\n### Nutrition per 100 g / 100 ml', ...per100);

      if (
        n.energy_kcal_serving !== undefined ||
        n.fat_serving !== undefined ||
        n.sugars_serving !== undefined ||
        openServing.asSold.length > 0
      ) {
        lines.push(...servingSectionHead('Nutrition per serving', p.serving_size));
        if (n.energy_kcal_serving !== undefined) {
          lines.push(`**Energy:** ${figure('energy_kcal', n.energy_kcal_serving)} kcal`);
        }
        if (n.fat_serving !== undefined) lines.push(`**Fat:** ${figure('fat', n.fat_serving)}g`);
        if (n.sugars_serving !== undefined) {
          lines.push(`**Sugars:** ${figure('sugars', n.sugars_serving)}g`);
        }
        if (openServing.asSold.length > 0) {
          lines.push('**Other nutrients per serving:**');
          lines.push(...additionalLines(openServing.asSold, modifiers));
        }
      }

      const stored = n.stored_as_sold;
      if (stored?.status === 'read') {
        lines.push(
          '\n**As-sold nutrition (stored set: read):** The product read returned only prepared figures, so the as-sold figures above come from the as-sold set the record stores.',
        );
      } else if (stored?.status === 'none') {
        lines.push(
          '\n**As-sold nutrition (stored set: none):** The product read returned only prepared figures, and Open Food Facts stores no entered as-sold figures for this product that can be given per 100 g, or per 100 ml for liquids.',
        );
      } else if (stored?.status === 'unread') {
        const wait = stored.retryAfter === undefined ? '' : `, retry after ${stored.retryAfter} s`;
        lines.push(
          `\n**As-sold nutrition (stored set: unread, ${stored.reason}${wait}):** The product read returned only prepared figures, and the as-sold figures the record can still hold were not read: ${mdInline(stored.error)}`,
        );
      }

      if (open100.prepared.length > 0) {
        lines.push(
          '\n### Nutrition per 100 g / 100 ml, as prepared',
          ...additionalLines(open100.prepared, modifiers),
        );
      }

      if (openServing.prepared.length > 0) {
        lines.push(
          ...servingSectionHead('Nutrition per serving, as prepared', p.serving_size),
          "*Open Food Facts scales these from the per-100 figures by serving_quantity, which is often a powder's dry portion rather than the prepared serving.*",
          ...additionalLines(openServing.prepared, modifiers),
        );
      }
    } else if (notRequested('nutriments')) {
      lines.push('\n**Nutrition:** Not requested');
    } else {
      lines.push('\n**Nutrition:** Not available');
    }

    /**
     * Ingredients — fenced so contributor text cannot be read as markdown or as instructions. The
     * fence is sized past the longest backtick run in the value, which a fixed ``` was not: a
     * three-backtick run in the text closed the block and returned the rest to ordinary markdown.
     * The main-language text comes first; every other language's follows under its code, the
     * main-language entry only when it is not the text already shown. The section is unrequested
     * only when neither text field was asked for.
     */
    const otherLanguages = Object.entries(p.ingredients_text_languages ?? {}).filter(
      ([language, text]) => !(language === p.lang && text === p.ingredients_text),
    );
    if (p.ingredients_text || otherLanguages.length > 0) {
      lines.push('\n### Ingredients');
      if (p.ingredients_text) lines.push(mdCodeFence(p.ingredients_text));
      else if (!notRequested('ingredients_text')) {
        lines.push('**Main-language text:** Not available');
      }
      for (const [language, text] of otherLanguages) {
        lines.push(`**Ingredients text (${mdInline(language)}):**`, mdCodeFence(text));
      }
    } else if (notRequested('ingredients_text') && notRequested('ingredients_text_languages')) {
      lines.push('\n**Ingredients:** Not requested');
    } else {
      lines.push('\n**Ingredients:** Not available');
    }

    if (p.ingredients && p.ingredients.length > 0) {
      /**
       * Rendered in full, sub-ingredients indented under their parent. The whole tree is already
       * in structuredContent, so slicing here saved nothing on the wire and only left text-only
       * clients with a silently short list.
       */
      lines.push('\n**Parsed ingredients:**');
      lines.push(...ingredientLines(p.ingredients));
    }

    // Allergens
    if (p.allergens_tags && p.allergens_tags.length > 0) {
      lines.push(`\n**Allergens:** ${tagList(p.allergens_tags)}`);
    } else if (notRequested('allergens_tags')) {
      lines.push('\n**Allergens:** Not requested');
    } else {
      lines.push('\n**Allergens:** Not entered (absence does not mean allergen-free)');
    }

    // Traces — the "may contain" half of the label, kept separate from the declared allergens
    // above. The three upstream states carry three different claims and never collapse into one.
    if (p.traces_tags?.length === 1 && p.traces_tags[0] === 'en:none') {
      lines.push('**Traces:** Label states no traces');
    } else if (p.traces_tags && p.traces_tags.length > 0) {
      lines.push(`**Traces (may contain):** ${tagList(p.traces_tags)}`);
    } else if (notRequested('traces_tags')) {
      lines.push('**Traces:** Not requested');
    } else {
      lines.push('**Traces:** Not entered (absence does not mean trace-free)');
    }

    // Additives
    if (p.additives_tags && p.additives_tags.length > 0) {
      lines.push(`**Additives:** ${tagList(p.additives_tags)}`);
    }

    // Print a tag once, at its highest reported severity. Keep the upstream arrays intact.
    const shown = new Set<string>();
    for (const [label, tags] of [
      ['errors', p.data_quality_errors_tags],
      ['warnings', p.data_quality_warnings_tags],
      ['tags', p.data_quality_tags],
    ] as const) {
      if (!tags) continue;
      const remaining = tags.filter((tag) => {
        if (shown.has(tag)) return false;
        shown.add(tag);
        return true;
      });
      const summary =
        tags.length === 0
          ? 'None reported'
          : remaining.length
            ? tagList(remaining)
            : 'All listed above';
      lines.push(`**Data quality ${label}:** ${summary}`);
    }

    // Categories / labels
    if (p.categories_tags && p.categories_tags.length > 0) {
      lines.push(`\n**Categories:** ${tagList(p.categories_tags)}`);
    }
    if (p.labels_tags && p.labels_tags.length > 0) {
      lines.push(`**Labels:** ${tagList(p.labels_tags)}`);
    }
    if (p.packaging_tags && p.packaging_tags.length > 0) {
      lines.push(`**Packaging:** ${tagList(p.packaging_tags)}`);
    }
    lines.push(...packagingLines(p));
    if (p.stores_tags)
      lines.push(`**Stores (undated reports):** ${tagList(p.stores_tags) || 'Not entered'}`);
    if (p.emb_codes_tags)
      lines.push(`**Packager codes:** ${tagList(p.emb_codes_tags) || 'Not entered'}`);
    if (p.origins_tags && p.origins_tags.length > 0) {
      lines.push(`**Origins:** ${tagList(p.origins_tags)}`);
    }
    if (p.countries_tags && p.countries_tags.length > 0) {
      lines.push(`**Countries sold in:** ${tagList(p.countries_tags)}`);
    }
    if (p.ingredients_analysis_tags && p.ingredients_analysis_tags.length > 0) {
      lines.push(`**Ingredients analysis:** ${tagList(p.ingredients_analysis_tags)}`);
    }

    // Images
    const photos: [alt: string, url: string | undefined][] = [
      ['Product image', p.image_url],
      ['Ingredients photo', p.image_ingredients_url],
      ['Nutrition photo', p.image_nutrition_url],
    ];
    const images = photos.flatMap(([alt, url]) => (url ? [markdownImage(alt, url)] : []));
    if (images.length > 0) lines.push(`\n${images.join('\n')}`);

    // Completeness
    if (p.completeness !== undefined) {
      lines.push(`\n**Data completeness:** ${completenessLabel(p.completeness)}`);
    }

    // An unread as-sold set can still hold figures the product read omitted.
    const unread = p.nutriments?.stored_as_sold?.status === 'unread';
    lines.push(`\n${sourceLine(result.source, result.mirror_as_of)}`);
    lines.push(
      `*Data: Open Food Facts (ODbL 1.0) — crowd-sourced. ${unread ? 'Other missing' : 'Missing'} fields = not yet entered.*`,
    );

    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});

/** Only a valid marker map can establish that Open Food Facts recorded no markers. */
const novaMarkerGroups = z.partialRecord(
  z.enum(['1', '2', '3', '4']),
  z.array(z.tuple([z.string(), z.string()])),
);

/** The normalized `product` payload. Mirrors the `product` field of the output schema. */
type ProductOutput = ReturnType<typeof withdrawal> &
  ReturnType<typeof productDetails> & {
    product_name?: string;
    generic_name?: string;
    brands?: string;
    quantity?: string;
    lang?: string;
    ingredients_text?: string;
    ingredients_text_languages?: Record<string, string>;
    ingredients?: IngredientOutput[];
    allergens_tags?: string[];
    traces_tags?: string[];
    additives_tags?: string[];
    ingredients_analysis_tags?: string[];
    nutriscore_grade?: string;
    nutriscore_score?: number;
    nutriscore_components?: z.infer<typeof nutriscoreComponents>;
    nova_group?: number;
    nova_markers?: { group: number; source: string; tag: string }[];
    ecoscore_grade?: string;
    ecoscore_score?: number;
    nutrient_levels?: NutrientLevels;
    nutriments?: NormalizedNutriments;
    serving_size?: string;
    serving_quantity?: number;
    serving_quantity_unit?: string;
    categories_tags?: string[];
    labels_tags?: string[];
    packaging_tags?: string[];
    origins_tags?: string[];
    stores_tags?: string[];
    emb_codes_tags?: string[];
    countries_tags?: string[];
    image_url?: string;
    image_ingredients_url?: string;
    image_nutrition_url?: string;
    completeness?: number;
    data_quality_tags?: string[];
    data_quality_errors_tags?: string[];
    data_quality_warnings_tags?: string[];
    last_modified?: string;
    created?: string;
  };

/**
 * Coerce the parsed serving quantity to a number. Open Food Facts returns it as a JSON number for
 * most products and as a numeric string for others, so a plain `typeof === 'number'` test drops the
 * value for every product on the string side.
 */
function servingQuantity(raw: number | string | undefined): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== 'string' || raw.trim() === '') return;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * The languages that hold ingredients text, in the order the read lists them. Open Food Facts
 * keeps an empty entry for every language a record lists, so those are dropped, and a map left
 * with none is `undefined`. `Object.fromEntries` keeps a stored language code an own key.
 */
function enteredLanguages(
  map: RawProduct['ingredients_text_languages'],
): Record<string, string> | undefined {
  const entered = Object.entries(map ?? {}).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '',
  );
  return entered.length > 0 ? Object.fromEntries(entered) : undefined;
}

/**
 * Build the normalized output object from a raw product, how its stored as-sold read went, and
 * the basis of its nutrient levels, which the product read's own nutriments decided.
 */
function buildProductOutput(
  barcode: string,
  raw: RawProduct,
  requestedFields: string[] | undefined,
  storedAsSold: StoredAsSold | undefined,
  levelBasis: NutrientLevelBasis,
): {
  barcode: string;
  requested_fields?: string[];
  product: ProductOutput;
} {
  const product: ProductOutput = productDetails(raw);

  if (raw.product_name) product.product_name = raw.product_name;
  if (raw.generic_name) product.generic_name = raw.generic_name;
  if (raw.brands) product.brands = raw.brands;
  if (raw.quantity) product.quantity = raw.quantity;
  if (raw.lang) product.lang = raw.lang;
  if (raw.ingredients_text) product.ingredients_text = raw.ingredients_text;
  const languages = enteredLanguages(raw.ingredients_text_languages);
  if (languages) product.ingredients_text_languages = languages;
  if (raw.ingredients && raw.ingredients.length > 0) {
    product.ingredients = buildIngredients(raw.ingredients);
  }
  if (raw.allergens_tags) product.allergens_tags = raw.allergens_tags;
  // An empty array is carried through rather than dropped: for traces it is Open Food Facts
  // saying nothing has been entered, which is not the same claim as the ["en:none"] the label
  // makes, and collapsing the two would turn "unknown" into "trace-free".
  if (raw.traces_tags) product.traces_tags = raw.traces_tags;
  if (raw.additives_tags) product.additives_tags = raw.additives_tags;
  if (raw.ingredients_analysis_tags) {
    product.ingredients_analysis_tags = raw.ingredients_analysis_tags;
  }
  if (raw.nutriscore_grade) product.nutriscore_grade = raw.nutriscore_grade;
  // Points are passed through as Open Food Facts computed them, never derived from a grade.
  if (typeof raw.nutriscore_score === 'number') {
    product.nutriscore_score = raw.nutriscore_score;
    const components = raw.nutriscore_data && readNutriscoreComponents(raw.nutriscore_data);
    if (components) product.nutriscore_components = components;
  }
  if (typeof raw.nova_group === 'number') product.nova_group = raw.nova_group;
  const markers = raw.nova_groups_markers && novaMarkerGroups.safeParse(raw.nova_groups_markers);
  if (markers?.success) {
    // Integer keys enumerate in ascending order. The final class comes from nova_group alone.
    product.nova_markers = Object.entries(markers.data).flatMap(([group, pairs]) =>
      pairs.map(([source, tag]) => ({ group: Number(group), source, tag })),
    );
  }
  if (raw.ecoscore_grade) product.ecoscore_grade = raw.ecoscore_grade;
  if (typeof raw.ecoscore_score === 'number') product.ecoscore_score = raw.ecoscore_score;
  const levels = normalizeNutrientLevels(raw.nutrient_levels, levelBasis);
  if (levels) product.nutrient_levels = levels;

  // stored_as_sold rides on nutriments: a stored read runs only for a read holding prepared
  // figures, so the object exists whenever there is a status to carry.
  const nutriments = normalizeNutriments(raw.nutriments);
  if (nutriments) {
    product.nutriments = storedAsSold
      ? { ...nutriments, stored_as_sold: storedAsSold }
      : nutriments;
  }

  if (raw.serving_size) product.serving_size = raw.serving_size;
  const quantity = servingQuantity(raw.serving_quantity);
  if (quantity !== undefined) {
    product.serving_quantity = quantity;
    // The unit describes serving_quantity and carries no meaning without it. Open Food Facts does
    // return a bare serving_quantity_unit on products that have no parsed quantity at all
    // (live-verified on barcode 3017620422003), and passing that through would put a value in
    // structuredContent that format() has nothing to say about.
    if (raw.serving_quantity_unit) product.serving_quantity_unit = raw.serving_quantity_unit;
  }

  if (raw.categories_tags) product.categories_tags = raw.categories_tags;
  if (raw.labels_tags) product.labels_tags = raw.labels_tags;
  if (raw.packaging_tags) product.packaging_tags = raw.packaging_tags;
  if (raw.origins_tags) product.origins_tags = raw.origins_tags;
  if (raw.stores_tags) product.stores_tags = raw.stores_tags;
  if (raw.emb_codes_tags) product.emb_codes_tags = raw.emb_codes_tags;
  if (raw.countries_tags) product.countries_tags = raw.countries_tags;
  if (raw.image_url) product.image_url = raw.image_url;
  if (raw.image_ingredients_url) product.image_ingredients_url = raw.image_ingredients_url;
  if (raw.image_nutrition_url) product.image_nutrition_url = raw.image_nutrition_url;
  const completeness = completenessScore(raw.completeness);
  if (completeness !== undefined) product.completeness = completeness;
  if (raw.data_quality_tags) product.data_quality_tags = raw.data_quality_tags;
  if (raw.data_quality_errors_tags) product.data_quality_errors_tags = raw.data_quality_errors_tags;
  if (raw.data_quality_warnings_tags)
    product.data_quality_warnings_tags = raw.data_quality_warnings_tags;
  Object.assign(product, recordDates(raw), withdrawal(raw));

  return {
    barcode,
    product,
    ...(requestedFields && requestedFields.length > 0 && { requested_fields: requestedFields }),
  };
}
