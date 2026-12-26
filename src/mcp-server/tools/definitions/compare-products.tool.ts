/**
 * @fileoverview Tool definition for side-by-side nutrition comparison of multiple food products.
 * @module mcp-server/tools/definitions/compare-products
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  mirrorCopyNote,
  mirrorSnapshotTrailer,
  type SourceGroup,
  sourcesLine,
  unreadFieldsNote,
} from '@/mcp-server/tools/read-source.js';
import { completenessScore } from '@/mcp-server/tools/record-metadata.js';
import { barcodeLookupKey, UNREAD_MODIFIERS } from '@/services/mirror/record-builder.js';
import {
  applyAsSoldSelection,
  holdsOnlyPreparedFigures,
  nutrimentFigure,
} from '@/services/openfoodfacts/nutrition-sets.js';
import {
  getOpenFoodFactsService,
  type ProductRead,
  type ReadSource,
  type StoredAsSoldRead,
  type UnreadFields,
} from '@/services/openfoodfacts/openfoodfacts-service.js';
import {
  BARCODE_PATTERN,
  BARCODE_PATTERN_MESSAGE,
  type RawNutriments,
  type RawProduct,
  stripBarcodeSpacing,
} from '@/services/openfoodfacts/types.js';
import { mdInline } from '@/utils/markdown.js';

/**
 * Fields needed for comparison — narrower than full product fetch. Every one is a field the local
 * copy holds, so a comparison can use it for each barcode it can identify.
 */
const COMPARE_FIELDS =
  'product_name,brands,nutriscore_grade,nutriscore_score,nova_group,ecoscore_grade,ecoscore_score,nutriments,completeness';

/** The `nutriscore_score` output field's description, one for both product tools. */
export const NUTRISCORE_POINTS_DESCRIPTION =
  'Nutri-Score points behind nutriscore_grade; lower is better. They rank products of one kind only: beverages, and fats, oils, nuts, and seeds, have their own grade thresholds. Absent when none was computed (points are never derived from the grade) or mirror_fields_unread names it.';

/** The `ecoscore_score` output field's description, one for both product tools. */
export const GREEN_SCORE_POINTS_DESCRIPTION =
  'Green-Score points behind ecoscore_grade: the world score, higher meaning lower environmental impact ("a" from 75, "a-plus" from 90); bonuses can take it past 100. Absent when Open Food Facts computed none (it is never derived from the grade) or mirror_fields_unread names it.';

/**
 * A grade as the text shows it, with the points behind it when the read carried them: `b (1)`.
 * Points that came without a grade sit beside `N/A`, so neither surface drops them.
 */
export function gradeWithPoints(grade: string | undefined, points: number | undefined): string {
  const shown = grade === undefined ? 'N/A' : mdInline(grade);
  return points === undefined ? shown : `${shown} (${points})`;
}

/**
 * A nutrition figure as the text shows it, its modifier directly before the number. The pair is
 * escaped as one value, so a `~` never opens a strikethrough nor a `>` a block quote, and `<0.5`
 * reads as the bound it is.
 */
export function figureText(value: number, modifier: string | undefined): string {
  return modifier === undefined ? String(value) : mdInline(`${modifier}${value}`);
}

/** What a `modifiers` entry means, and what a missing one does: one wording for both product tools. */
export const MODIFIERS_MEANING =
  '"~" means about: entered that way, traces recorded as 0, estimated, or computed from other figures. "<", "≤", ">", and "≥" are bounds from the label, so the figure is the limit and not the amount. A figure with no entry is as entered, and the map is absent when no figure has one, unless mirror_fields_unread names it.';

/**
 * Most distinct barcodes one call fetches. More, up to the input's hard ceiling, are listed in
 * `unprocessed` without being fetched, so one compare never spends more of the per-minute product
 * budget than this.
 */
export const COMPARE_BARCODE_CAP = 10;

/** The next step for barcodes left unprocessed, sized to the 2-barcode minimum of a compare. */
function unprocessedNextStep(count: number): string {
  return count === 1
    ? 'look it up with off_get_product, or compare it with barcodes from this call in another off_compare_products call.'
    : `compare them in another off_compare_products call, up to ${COMPARE_BARCODE_CAP} barcodes at a time.`;
}

/**
 * The nutrition columns of a comparison, in table order. This one list drives the row type, the
 * figures read from the raw map, the output schema, and the text tables. `raw` is the Open Food
 * Facts nutrient name, which a suffix turns into a key of its nutriments map. `measure` labels the
 * field on both figure sets; `note`, where a column has one, is stated once, on the as-sold field.
 */
const NUTRITION_COLUMNS = [
  {
    key: 'energy_kcal_100g',
    raw: 'energy-kcal',
    header: 'Energy (kcal)',
    measure: 'Energy in kcal',
  },
  { key: 'fat_100g', raw: 'fat', header: 'Fat (g)', measure: 'Total fat in grams' },
  {
    key: 'saturated_fat_100g',
    raw: 'saturated-fat',
    header: 'Sat. Fat (g)',
    measure: 'Saturated fat in grams',
  },
  {
    key: 'carbohydrates_100g',
    raw: 'carbohydrates',
    header: 'Carbohydrates (g)',
    measure: 'Carbohydrates in grams',
    note: "Open Food Facts' carbohydrates nutrient, which records entered from US labels often fill with the label's total, fiber included; carbohydrates_total_100g is the separate total.",
  },
  {
    key: 'carbohydrates_total_100g',
    raw: 'carbohydrates-total',
    header: 'Total Carbs incl. Fiber (g)',
    measure: 'Total carbohydrates including fiber in grams',
    note: 'A separate Open Food Facts nutrient from carbohydrates_100g, never derived from it.',
  },
  { key: 'sugars_100g', raw: 'sugars', header: 'Sugars (g)', measure: 'Total sugars in grams' },
  { key: 'salt_100g', raw: 'salt', header: 'Salt (g)', measure: 'Salt in grams' },
  {
    key: 'sodium_100g',
    raw: 'sodium',
    header: 'Sodium (g)',
    measure: 'Sodium in grams',
    note: 'A separate Open Food Facts figure from salt_100g, shown as stored and never converted from it; the two can disagree.',
  },
  { key: 'proteins_100g', raw: 'proteins', header: 'Protein (g)', measure: 'Protein in grams' },
  { key: 'fiber_100g', raw: 'fiber', header: 'Fiber (g)', measure: 'Dietary fiber in grams' },
] as const;

type NutritionColumn = (typeof NUTRITION_COLUMNS)[number];
type NutritionKey = NutritionColumn['key'];

/** A column's nutrient as `modifiers` names it and `off_get_product` spells it: `energy_kcal`. */
type ModifierKey = NutritionKey extends `${infer Nutrient}_100g` ? Nutrient : never;
const modifierKey = (key: NutritionKey) => key.slice(0, -'_100g'.length) as ModifierKey;

/**
 * Figures keyed by column, and the modifiers of those that have one. A key is absent when the read
 * carried no figure for that column.
 */
type NutritionFigures = Partial<Record<NutritionKey, number>> & {
  modifiers?: Partial<Record<ModifierKey, string>>;
};

/**
 * Figures as `format()` receives them. Differs from `NutritionFigures` in allowing `undefined`,
 * since `format()` is typed from the output schema and the project runs
 * `exactOptionalPropertyTypes`.
 */
type RenderedFigures = Partial<Record<NutritionKey, number | undefined>> & {
  modifiers?: Partial<Record<ModifierKey, string | undefined>> | undefined;
};

type CompareRow = NutritionFigures & {
  barcode: string;
  product_name?: string;
  brands?: string;
  found: boolean;
  nutriscore_grade?: string;
  nutriscore_score?: number;
  nova_group?: number;
  ecoscore_grade?: string;
  ecoscore_score?: number;
  prepared?: NutritionFigures;
  completeness?: number;
  stored_as_sold?: StoredAsSold;
  source?: ReadSource['source'];
  mirror_as_of?: string;
  mirror_fields_unread?: string;
};

/**
 * Read every column's per-100 figure of one preparation state, with its modifier. One raw key per
 * column, so nothing is derived or converted.
 */
function readFigures(raw: RawNutriments, state: '' | '_prepared'): NutritionFigures {
  const figures: NutritionFigures = {};
  const modifiers: Partial<Record<ModifierKey, string>> = {};
  for (const { key, raw: nutrient } of NUTRITION_COLUMNS) {
    const figure = nutrimentFigure(raw, `${nutrient}${state}`, '_100g');
    if (!figure) continue;
    figures[key] = figure.value;
    if (figure.modifier !== undefined) modifiers[modifierKey(key)] = figure.modifier;
  }
  if (Object.keys(modifiers).length > 0) figures.modifiers = modifiers;
  return figures;
}

/**
 * Output fields for a set of figures, one per column. A factory so each use gets its own schema
 * instances. `Object.fromEntries` widens its keys to `string`, so the cast restores the columns.
 */
const nutritionFields = (describe: (column: NutritionColumn) => string) =>
  Object.fromEntries(
    NUTRITION_COLUMNS.map((column) => [
      column.key,
      z.number().optional().describe(describe(column)),
    ]),
  ) as Record<NutritionKey, z.ZodOptional<z.ZodNumber>>;

/**
 * The `modifiers` of one set of figures, one key per column, each naming the field it qualifies by
 * its path on the row. A factory, as `nutritionFields` is.
 */
const columnModifiers = (path: '' | 'prepared.', description: string) =>
  z
    .object(
      Object.fromEntries(
        NUTRITION_COLUMNS.map(({ key }) => [
          modifierKey(key),
          z.string().optional().describe(`Qualifies ${path}${key}.`),
        ]),
      ) as Record<ModifierKey, z.ZodOptional<z.ZodString>>,
    )
    .optional()
    .describe(description);

/** Whether any column holds a figure. */
function hasFigure(figures: RenderedFigures): boolean {
  return NUTRITION_COLUMNS.some(({ key }) => figures[key] !== undefined);
}

/** A nutrition table with one row per entry, `N/A` where an entry has no figure for a column. */
function nutritionTable(
  heading: string,
  rows: readonly { label: string; figures: RenderedFigures }[],
): string[] {
  const headers = NUTRITION_COLUMNS.map((column) => column.header);
  return [
    heading,
    `| Product | ${headers.join(' | ')} |`,
    `|:--------|${headers.map((header) => `:${'-'.repeat(header.length + 1)}|`).join('')}`,
    ...rows.map(({ label, figures }) => {
      const cells = NUTRITION_COLUMNS.map(({ key }) => {
        const value = figures[key];
        return value === undefined
          ? 'N/A'
          : figureText(value, figures.modifiers?.[modifierKey(key)]);
      });
      return `| ${label} | ${cells.join(' | ')} |`;
    }),
  ];
}

/** The failure reasons this tool declares — the four the service raises for a product fetch. */
const FAILURE_REASONS = [
  'upstream_error',
  'upstream_timeout',
  'upstream_rejected',
  'rate_limited',
] as const;

type FailureReason = (typeof FAILURE_REASONS)[number];

type FailedFetch = {
  barcode: string;
  reason: FailureReason;
  error: string;
  /** Whole seconds to wait before retrying, when the failure named a wait. */
  retryAfter?: number;
};

/**
 * Describe a rejected fetch for the `failed` array. The service raises declared contract failures,
 * so the reason is read off the error rather than re-derived from its text, and the hint is this
 * tool's own contract entry for it — the framework fills a declared hint only on an error that
 * leaves the handler, and these are caught per barcode. The upstream's own explanation is appended
 * raw and rarely ends in punctuation, so the hint is joined as its own sentence instead of running
 * on from the message.
 */
function describeFailure(
  barcode: string,
  error: unknown,
  hintFor: (reason: FailureReason) => string,
): FailedFetch {
  const raised = error instanceof McpError ? error.data?.reason : undefined;
  const reason = FAILURE_REASONS.find((known) => known === raised) ?? 'upstream_error';
  const text = error instanceof Error ? error.message : String(error);
  const message = /[.!?]$/.test(text) ? text : `${text}.`;
  // The service publishes a wait in whole seconds: its own budget's, or Open Food Facts' Retry-After.
  const retryAfter = error instanceof McpError ? error.data?.retryAfter : undefined;
  return {
    barcode,
    reason,
    error: `${message} ${hintFor(reason)}`,
    ...(typeof retryAfter === 'number' && { retryAfter }),
  };
}

/**
 * How the read of a record's stored as-sold set went, on a product or row whose read returned only
 * prepared figures. `unread` is shaped like a `failed` entry, less the barcode its holder carries.
 */
export type StoredAsSold =
  | { status: 'read' }
  | { status: 'none' }
  | { status: 'unread'; reason: FailureReason; error: string; retryAfter?: number };

/**
 * The next step for an unread stored set, per reason. Not the tools' own contract hints: those are
 * written for a failed call or a barcode in `failed`, while here the call succeeded and the remedy
 * is reading the barcode again.
 */
const STORED_SET_HINTS: Readonly<Record<FailureReason, string>> = {
  upstream_error:
    'Read the barcode again with off_get_product after a brief pause to fetch its stored as-sold figures.',
  upstream_timeout:
    'Read the barcode again with off_get_product to fetch its stored as-sold figures.',
  upstream_rejected:
    'Do not repeat the read unchanged: Open Food Facts refused it as formed, so the prepared figures are what this call can report.',
  rate_limited:
    'Wait the seconds in retryAfter, or about a minute when it is absent, then read the barcode again with off_get_product to fetch its stored as-sold figures.',
};

/**
 * Settle a stored as-sold read onto the product read it follows: a chosen set joins the product's
 * `nutriments`, and a failure leaves the product as it was beside an `unread` entry built the way
 * `describeFailure` builds a `failed` one.
 */
export function settleStoredAsSold(
  barcode: string,
  product: RawProduct,
  read: StoredAsSoldRead,
): { product: RawProduct; stored_as_sold: StoredAsSold } {
  if (read.status !== 'unread') return applyAsSoldSelection(product, read);
  const { reason, error, retryAfter } = describeFailure(
    barcode,
    read.error,
    (failure) => STORED_SET_HINTS[failure],
  );
  return {
    product,
    stored_as_sold: {
      status: 'unread',
      reason,
      error,
      ...(retryAfter !== undefined && { retryAfter }),
    },
  };
}

/**
 * The `stored_as_sold` output field, one schema for both product tools. `subject` names what
 * carries it ("this product", "this row").
 */
export function storedAsSoldSchema(subject: string) {
  return z
    .discriminatedUnion('status', [
      z
        .object({
          status: z.literal('read').describe('A stored as-sold set was read.'),
        })
        .describe(
          'The as-sold fields hold one stored set, never merged: the per-100 set (per 100 g, or per 100 ml for liquids) when stored, else a serving of at least 5 g or ml scaled to 100, from the manufacturer, packaging, USDA, or another non-estimate source, in that order. Each nutrient is the entered value, else the computed one, which modifiers marks; IU and % DV figures are left out.',
        ),
      z
        .object({
          status: z.literal('none').describe('No stored set qualifies.'),
        })
        .describe(
          'No entered as-sold figures the record stores can be given per 100 g, or per 100 ml for liquids: it stores no sets, or only prepared, ingredient-estimated, under-5 g or ml serving, or unconvertible ones. The as-sold fields stay absent because nothing is entered.',
        ),
      z
        .object({
          status: z.literal('unread').describe('The read of the stored sets failed.'),
          reason: z
            .string()
            .describe(
              'Why the read failed: upstream_error, upstream_timeout, upstream_rejected, or rate_limited.',
            ),
          error: z
            .string()
            .describe('What went wrong reading the stored sets and what to do about it.'),
          retryAfter: z
            .number()
            .int()
            .optional()
            .describe(
              "Whole seconds to wait before reading again, from this server's product budget or a 429's Retry-After; absent when none was named.",
            ),
        })
        .describe(
          'As-sold figures the record can still hold went unread, so the prepared figures are all this call holds. Never a failed call.',
        ),
    ])
    .optional()
    .describe(
      `How the follow-up read of ${subject}'s stored as-sold figures went. Present only when its product read returned prepared figures and no as-sold ones, the case that read runs for.`,
    );
}

/**
 * The fields a mirror row predates, as its note names them after the row's stored as-sold set was
 * settled. Every row keeps its stored sets whole, modifiers included, so when one supplied the
 * as-sold fields their modifiers were read, and only the prepared figures' were not.
 */
export function unreadBesideStoredSet(
  unread: UnreadFields,
  storedAsSold: StoredAsSold | undefined,
): UnreadFields {
  if (storedAsSold?.status !== 'read') return unread;
  return {
    ...unread,
    fields: unread.fields.map((field) =>
      field === UNREAD_MODIFIERS ? `${field} for the prepared figures` : field,
    ),
  };
}

/**
 * Reasons whose declared contract says a repeat of the same request can succeed. `upstream_rejected`
 * is the one that cannot — the tool's own contract for it says the request will be refused again —
 * so an all-rejected batch is never told to wait and retry.
 */
const RETRYABLE_REASONS: ReadonlySet<string> = new Set<FailureReason>([
  'upstream_error',
  'upstream_timeout',
  'rate_limited',
]);

/**
 * The closing line of a batch in which no barcode resolved to a product. The structured result
 * already separates the two settlements — a fetch that failed taught nothing about its barcode,
 * while a `not_found` barcode was answered for — so the text reads them off rather than flattening
 * both into one "no products found" that fits neither.
 */
function zeroFoundSummary(
  notFound: string[],
  failed: readonly { reason: string; retryAfter?: number | undefined }[],
): string {
  const uncheckable = failed.length > 0;
  const missing = notFound.length > 0;

  if (uncheckable && missing) {
    return (
      `No barcode resolved to a product: Open Food Facts holds no contributor record for ${notFound.length} ` +
      `of them, and ${failed.length} could not be checked at all because the fetch failed.`
    );
  }

  if (uncheckable) {
    // A batch refused only for rate limits closes on the longest wait any entry named.
    const waits = failed.every((f) => f.reason === 'rate_limited')
      ? failed.flatMap((f) => (f.retryAfter === undefined ? [] : [f.retryAfter]))
      : [];
    let recovery: string;
    if (waits.length > 0) recovery = `Retry them after ${Math.max(...waits)} s.`;
    else if (failed.some((f) => RETRYABLE_REASONS.has(f.reason))) {
      recovery = 'Retry them once Open Food Facts is answering again.';
    } else {
      recovery =
        'Open Food Facts refused every request as this server built it, so the same barcodes sent unchanged are refused again.';
    }
    return `No barcode could be checked — every fetch failed, so nothing was learned about these products. ${recovery}`;
  }

  return (
    'Open Food Facts answered for every barcode compared and holds no contributor record for any of them. ' +
    'The products may exist without being entered yet — check the digits, or find them by name with off_search_products.'
  );
}

/**
 * A row's text label: `name (brand)`, else `Barcode N (brand)`, else `Barcode N`. Names and brands
 * are contributor-edited, so each is escaped for both table cells and inline notes.
 * One helper for every label keeps a brand-only row, or two same-name rows, from
 * reading differently from one table to the next.
 */
function rowLabel(row: {
  barcode: string;
  product_name?: string | undefined;
  brands?: string | undefined;
}): string {
  const label = row.product_name ? mdInline(row.product_name) : `Barcode ${row.barcode}`;
  return row.brands ? `${label} (${mdInline(row.brands)})` : label;
}

/**
 * The rows that carry a source, grouped by source and as-of time in the order each first appears,
 * every group naming its rows' barcodes in row order. A refresh can commit between two reads of one
 * comparison, so rows the local copy served can cite different times. A not-found row carries no
 * source and joins no group.
 */
function sourceGroups(
  rows: readonly {
    barcode: string;
    source?: ReadSource['source'] | undefined;
    mirror_as_of?: string | undefined;
  }[],
): SourceGroup[] {
  const groups: SourceGroup[] = [];
  for (const { barcode, source, mirror_as_of } of rows) {
    if (source === undefined) continue;
    const group = groups.find((g) => g.source === source && g.mirrorAsOf === mirror_as_of);
    if (group) group.barcodes.push(barcode);
    else groups.push({ source, mirrorAsOf: mirror_as_of, barcodes: [barcode] });
  }
  return groups;
}

/**
 * Build a comparison row from a raw product, the read it came from (its source, and the fields a
 * mirror row predates and so lacks), and how its stored as-sold read went when one ran.
 */
function buildCompareRow(
  barcode: string,
  raw: RawProduct,
  from: ProductRead,
  storedAsSold?: StoredAsSold,
): CompareRow {
  const row: CompareRow = { barcode, found: true };

  if (raw.product_name) row.product_name = raw.product_name;
  if (raw.brands) row.brands = raw.brands;
  if (raw.nutriscore_grade) row.nutriscore_grade = raw.nutriscore_grade;
  // Points are passed through as Open Food Facts computed them, never derived from a grade.
  if (typeof raw.nutriscore_score === 'number') row.nutriscore_score = raw.nutriscore_score;
  if (typeof raw.nova_group === 'number') row.nova_group = raw.nova_group;
  if (raw.ecoscore_grade) row.ecoscore_grade = raw.ecoscore_grade;
  if (typeof raw.ecoscore_score === 'number') row.ecoscore_score = raw.ecoscore_score;
  const completeness = completenessScore(raw.completeness);
  if (completeness !== undefined) row.completeness = completeness;

  if (raw.nutriments) {
    Object.assign(row, readFigures(raw.nutriments, ''));
    const prepared = readFigures(raw.nutriments, '_prepared');
    if (Object.keys(prepared).length > 0) row.prepared = prepared;
  }
  if (storedAsSold) row.stored_as_sold = storedAsSold;
  row.source = from.source;
  if (from.source === 'off_mirror') {
    row.mirror_as_of = from.mirrorAsOf;
    if (from.unread) {
      row.mirror_fields_unread = unreadFieldsNote(
        unreadBesideStoredSet(from.unread, storedAsSold),
        from.mirrorAsOf,
      );
    }
  }

  return row;
}

export const offCompareProductsTool = tool('off_compare_products', {
  title: 'Compare Food Products Side-by-Side',
  description:
    'Side-by-side nutrition and scoring comparison for 2–10 products by barcode; two identical barcodes yield one row, and barcodes past the 10th distinct one are listed in unprocessed rather than fetched. Leading-zero variants share one slot (see aliases) unless they may encode GS1 data. Returns energy (kcal), fat, saturated fat, carbohydrates, total carbohydrates including fiber, sugars, salt, sodium, protein, and fiber per 100 g, or per 100 ml for liquids, plus Nutri-Score and Green-Score with the points behind each grade, and NOVA group. Open Food Facts returns one preparation state per read, so prepared-product figures arrive in a prepared object on the row and never fill an as-sold field; a row whose read returned only prepared figures gets one more read, of the as-sold set its record stores, reported in stored_as_sold. Missing nutrition stays absent, never imputed. A batch is not all-or-nothing: resolved barcodes are returned even when others fail, confirmed-missing ones are listed in not_found, and failed fetches in failed. Scores carry regional formula caveats; Nutri-Score points break a grade tie only between products of one kind. Data under ODbL 1.0 — cite Open Food Facts in downstream use.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    barcodes: z
      .array(
        z
          .string()
          .overwrite(stripBarcodeSpacing)
          .regex(BARCODE_PATTERN, BARCODE_PATTERN_MESSAGE)
          .describe('Product barcode, digits only: 4–40 digits after any leading zeros.'),
      )
      .min(2)
      .max(100)
      .describe(
        `Barcodes in input order; two identical barcodes yield one row. Leading-zero variants share the first spelling (see aliases), except codes starting with 01 followed by at least 14 digits, which Open Food Facts may read as GS1. One call fetches at most ${COMPARE_BARCODE_CAP} distinct barcodes: up to 100 are accepted, and those past the ${COMPARE_BARCODE_CAP}th distinct one are returned in unprocessed. Example: ["3017620422003", "7622210449283"].`,
      ),
  }),

  output: z.object({
    products: z
      .array(
        z
          .object({
            barcode: z
              .string()
              .describe(
                'Input barcode, echoed as its digits with any spaces and invisible characters removed.',
              ),
            product_name: z
              .string()
              .optional()
              .describe('Product name. Absent when not yet entered by contributors.'),
            brands: z.string().optional().describe('Brand name(s), comma-separated.'),
            found: z.boolean().describe('False if the barcode has no contributor record.'),
            nutriscore_grade: z
              .string()
              .optional()
              .describe(
                'Nutri-Score grade "a" through "e"; "unknown" when the nutrition entered cannot compute it, or "not-applicable" for categories the score does not cover.',
              ),
            nutriscore_score: z.number().optional().describe(NUTRISCORE_POINTS_DESCRIPTION),
            nova_group: z
              .number()
              .optional()
              .describe('NOVA processing class (1–4). Absent when not assigned.'),
            ecoscore_grade: z
              .string()
              .optional()
              .describe(
                'Green-Score (formerly Eco-Score) environmental impact grade: "a-plus" (lowest impact), then "a" through "f"; "unknown" when its data is missing, or "not-applicable" for categories it does not cover. Often absent.',
              ),
            ecoscore_score: z.number().optional().describe(GREEN_SCORE_POINTS_DESCRIPTION),
            ...nutritionFields((column) =>
              'note' in column ? `${column.measure}. ${column.note}` : `${column.measure}.`,
            ),
            modifiers: columnModifiers(
              '',
              `The modifier Open Food Facts stores with each as-sold figure of this row that has one, keyed by field name without _100g (sugars, energy_kcal). ${MODIFIERS_MEANING}`,
            ),
            prepared: z
              .object({
                ...nutritionFields(({ measure }) => `${measure}.`),
                modifiers: columnModifiers(
                  'prepared.',
                  "The same for these prepared figures, keyed and read as the row's own modifiers.",
                ),
              })
              .optional()
              .describe(
                "Prepared-product figures per 100 g, or per 100 ml for liquids, on the as-sold columns, read from Open Food Facts' *_prepared_100g keys and never derived or substituted for an as-sold figure; a field is absent when this read returned no such figure. Open Food Facts returns one preparation state per read, so a row holding only prepared figures has its as-sold fields read from the stored set (stored_as_sold). Absent when the read carried none of these figures.",
              ),
            stored_as_sold: storedAsSoldSchema('this row'),
            completeness: z
              .number()
              .optional()
              .describe(
                'Data completeness as Open Food Facts reports it: higher is fuller, and it can exceed 1 (e.g. 1.0875).',
              ),
            source: z
              .enum(['off_api', 'off_mirror'])
              .optional()
              .describe(
                'Where this row was read: "off_api", Open Food Facts itself, or "off_mirror", this server\'s local copy of the Open Food Facts export, which serves the barcodes it holds where a deployment keeps one, so one comparison can mix the two; a stored as-sold read uses the same source. Present on every row whose found is true.',
              ),
            mirror_as_of: z
              .string()
              .optional()
              .describe(
                'ISO 8601 time up to which the local copy reflects every product contributed or edited on Open Food Facts. Present only when source is "off_mirror".',
              ),
            mirror_fields_unread: z
              .string()
              .optional()
              .describe(
                'Present when source is "off_mirror" and the local copy predates fields a comparison reads (such as nutriscore_score); names those fields, which are not read rather than not entered — off_get_product reads them.',
              ),
          })
          .describe(
            "One product's row. Its nutrient fields are as sold, per 100 g, or per 100 ml for liquids; when the product read returned only prepared figures they come from the record's stored as-sold set (see stored_as_sold), and each is absent when not entered or when that set was not read.",
          ),
      )
      .describe(
        'One row per distinct barcode whose fetch completed, in input order, found or not; failed fetches are in failed, barcodes past the cap in unprocessed.',
      ),
    succeeded: z.number().describe('Number of barcodes that resolved to a found product.'),
    not_found: z
      .array(z.string().describe('Barcode with no contributor record, digits only.'))
      .describe(
        'Barcodes Open Food Facts answered for with no contributor record — the product may exist unentered. Never a failed fetch.',
      ),
    failed: z
      .array(
        z
          .object({
            barcode: z.string().describe('Barcode whose fetch failed, digits only.'),
            reason: z
              .string()
              .describe(
                'Declared failure reason — one of upstream_error, upstream_timeout, upstream_rejected, rate_limited.',
              ),
            error: z.string().describe('What went wrong for this barcode and what to do about it.'),
            retryAfter: z
              .number()
              .int()
              .optional()
              .describe(
                "Whole seconds to wait before retrying this barcode: the time until this server's own product budget frees a slot, or the Retry-After Open Food Facts sent with a 429. Absent when the failure named no wait.",
              ),
          })
          .describe('A single barcode whose fetch failed.'),
      )
      .optional()
      .describe(
        'Fetches that failed, each with its reason; absent when every fetch completed. A barcode here is unknown, not absent from Open Food Facts — retry it with off_get_product before concluding anything. An unread stored as-sold set is not listed here; it stays on its row as stored_as_sold.',
      ),
    unprocessed: z
      .array(z.string().describe('Barcode left unprocessed, digits only.'))
      .optional()
      .describe(
        `Distinct barcodes past the ${COMPARE_BARCODE_CAP}th, in input order, never fetched; absent at ${COMPARE_BARCODE_CAP} or fewer. Compare them in another call, or look one up with off_get_product.`,
      ),
    aliases: z
      .array(
        z
          .object({
            barcode: z.string().describe('First input spelling for this group, digits only.'),
            spellings: z
              .array(z.string().describe('Alternative input spelling, digits only.'))
              .describe('Distinct alternatives in input order, excluding the first spelling.'),
          })
          .describe('One barcode and the spellings that share its outcome.'),
      )
      .optional()
      .describe(
        'Other leading-zero spellings grouped by the first spelling, including for missing, failed and unprocessed barcodes. Absent when no spellings merged.',
      ),
  }),

  enrichment: {
    mirror_snapshot: z
      .string()
      .optional()
      .describe(
        'Freshness caveats for the rows read from the local copy; present only when a row\'s source is "off_mirror".',
      ),
  },

  enrichmentTrailer: {
    mirror_snapshot: { render: mirrorSnapshotTrailer },
  },

  errors: [
    {
      reason: 'upstream_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'For a barcode, Open Food Facts answers a 5xx other than 501 or 504, an HTML error page, or a malformed envelope, drops the connection, or is unreachable; listed in failed, not failing the call',
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry the barcodes listed in failed after a brief pause. Rows that already resolved are kept, so only the failures need repeating.',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'Open Food Facts misses the request or retry deadline for a barcode, or answers 408, 425, or 504; listed in failed',
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry the barcodes listed in failed, or fetch them one at a time with off_get_product to reduce the load per request.',
    },
    {
      reason: 'upstream_rejected',
      code: JsonRpcErrorCode.InternalError,
      when: 'Open Food Facts refuses the request built for a barcode, or this client, with a 4xx other than 404, 408, 425, or 429, a 501, or a redirect this server cannot follow; listed in failed',
      retryable: false,
      thrownBy: 'service',
      recovery:
        'Do not resend these barcodes unchanged — Open Food Facts refused the request this server built for them, or refused this client, not the barcodes themselves. Read the upstream explanation in each failed entry and report it; rows that resolved are kept.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: "This server's per-minute product budget is spent, or Open Food Facts answers 429; listed in failed",
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Wait the seconds the failed entry names, or about a minute when it names none, then retry only those barcodes. Compare fewer barcodes per call to stay inside the budget.',
    },
  ],

  async handler(input, ctx) {
    const svc = getOpenFoodFactsService();

    // Group before the cap so even an unprocessed barcode owns its aliases. A GS1 candidate
    // stays literal: no normalized key can begin with zero and still be 16 or more digits long.
    const groups = new Map<string, { barcode: string; spellings: string[] }>();
    for (const code of new Set(input.barcodes)) {
      const key = barcodeLookupKey(code) ?? code;
      const group = groups.get(key);
      if (group) group.spellings.push(code);
      else groups.set(key, { barcode: code, spellings: [] });
    }
    const ordered = [...groups.values()];
    const aliases = ordered.filter(({ spellings }) => spellings.length > 0);
    const distinct = ordered.map(({ barcode }) => barcode);
    const compared = distinct.slice(0, COMPARE_BARCODE_CAP);
    const unprocessed = distinct.slice(COMPARE_BARCODE_CAP);

    // A row the local copy holds from before it stored a compared field is served as it is, the
    // field named unread, rather than read live: a reload rewrites rows over hours, and reading each
    // such barcode live would spend the product budget the copy exists to spare.
    const settlements = await Promise.allSettled(
      compared.map((barcode) => svc.getProductFields(barcode, COMPARE_FIELDS, ctx, 'serve_row')),
    );

    /*
     * A row whose read returned only prepared figures gets one read of its record's stored sets.
     * These start once every v2 read has settled: a v2 read's retry spends its budget slot late, and
     * a follow-up started beside it could take that slot first. The chain stays 35 + 20 = 55 s. Only
     * the caller's cancellation (or a bug) rejects one; every upstream failure settles as unread.
     */
    const followUps = await Promise.allSettled(
      settlements.map((settled, i) =>
        settled.status === 'fulfilled' &&
        settled.value &&
        holdsOnlyPreparedFigures(settled.value.product.nutriments)
          ? svc.readStoredAsSold(compared[i] as string, ctx, settled.value)
          : undefined,
      ),
    );
    for (const followUp of followUps) {
      if (followUp.status === 'rejected') throw followUp.reason;
    }

    const products: CompareRow[] = [];
    const not_found: string[] = [];
    const failed: FailedFetch[] = [];
    let succeeded = 0;

    // Classify by how the fetch settled, never by error text. The service resolves null only for a
    // barcode Open Food Facts confirmed it has no record of, so a rejection is always a failure to
    // learn anything about that barcode — reporting it as not_found would assert the opposite.
    // Failures stay per-barcode so a mixed batch keeps the rows that did resolve.
    for (let i = 0; i < compared.length; i++) {
      const barcode = compared[i] as string;
      const result = settlements[i] as PromiseSettledResult<ProductRead | null>;

      if (result.status === 'rejected') {
        failed.push(
          describeFailure(
            barcode,
            result.reason,
            (reason) => ctx.recoveryFor(reason).recovery.hint,
          ),
        );
        continue;
      }

      const productRead = result.value;
      const followUp = followUps[i];
      const read = followUp?.status === 'fulfilled' ? followUp.value : undefined;
      if (!productRead) {
        products.push({ barcode, found: false });
        not_found.push(barcode);
      } else {
        const settled = read && settleStoredAsSold(barcode, productRead.product, read);
        products.push(
          buildCompareRow(
            barcode,
            settled?.product ?? productRead.product,
            productRead,
            settled?.stored_as_sold,
          ),
        );
        succeeded++;
      }
    }

    // A refresh can commit between two rows' reads, so the copy's rows can cite different times.
    const [mirrorAsOf, ...otherTimes] = new Set(products.flatMap((row) => row.mirror_as_of ?? []));
    if (mirrorAsOf !== undefined) {
      ctx.enrich({
        mirror_snapshot: mirrorCopyNote(
          'The rows whose source is off_mirror come',
          otherTimes.length === 0 ? mirrorAsOf : 'the mirror_as_of each row carries',
          'a later one is not',
        ),
      });
    }

    ctx.log.info('Product comparison completed', {
      total: compared.length,
      succeeded,
      not_found: not_found.length,
      failed: failed.length,
      unprocessed: unprocessed.length,
      from_mirror: products.filter((row) => row.source === 'off_mirror').length,
    });

    return {
      products,
      succeeded,
      not_found,
      ...(failed.length > 0 && { failed }),
      ...(unprocessed.length > 0 && { unprocessed }),
      ...(aliases.length > 0 && { aliases }),
    };
  },

  format: (result) => {
    const attempted = result.products.length + (result.failed?.length ?? 0);
    const lines: string[] = [`## Product Comparison (${result.succeeded}/${attempted} found)\n`];

    if (result.aliases) {
      lines.push('**Barcode aliases (first spelling → other spellings):**');
      for (const { barcode, spellings } of result.aliases) {
        lines.push(`- ${barcode} → ${spellings.join(', ')}`);
      }
      lines.push('');
    }

    if (result.not_found.length > 0) {
      lines.push(
        `**Not found:** ${result.not_found.join(', ')} (not yet entered in Open Food Facts)\n`,
      );
    }

    if (result.failed && result.failed.length > 0) {
      lines.push('**Fetch failed** — these barcodes were not checked, not confirmed missing:');
      for (const f of result.failed) {
        // The upstream's own explanation rides in `error`, so it is escaped like any other value
        // this server did not author.
        const wait = f.retryAfter === undefined ? '' : `, retry after ${f.retryAfter} s`;
        lines.push(`- ${f.barcode} (${f.reason}${wait}): ${mdInline(f.error)}`);
      }
      lines.push('');
    }

    if (result.unprocessed && result.unprocessed.length > 0) {
      lines.push(
        `**Not compared (over the ${COMPARE_BARCODE_CAP}-barcode cap):** ${result.unprocessed.join(', ')} — ${unprocessedNextStep(result.unprocessed.length)}\n`,
      );
    }

    const found = result.products.filter((p) => p.found);
    if (found.length === 0) {
      lines.push(zeroFoundSummary(result.not_found, result.failed ?? []));
      return [{ type: 'text' as const, text: lines.join('\n') }];
    }

    // Scores table — includes all products with found status
    lines.push('### Scores');
    lines.push('| Product | Barcode | Found | Nutri-Score | NOVA | Green-Score | Completeness |');
    lines.push('|:--------|:--------|:------|:------------|:-----|:------------|:-------------|');
    for (const p of result.products) {
      const name = rowLabel(p);
      // The exact scalar rides alongside the rounded percentage: 0.7875 and 0.79 both render as
      // "79%", and a text-only client has no second call that would recover the difference.
      const completeness =
        p.completeness !== undefined
          ? `${Math.round(p.completeness * 100)}% (${p.completeness})`
          : 'N/A';
      lines.push(
        `| ${name} | ${p.barcode} | ${p.found} | ${gradeWithPoints(p.nutriscore_grade, p.nutriscore_score)} | ${p.nova_group ?? 'N/A'} | ${gradeWithPoints(p.ecoscore_grade, p.ecoscore_score)} | ${completeness} |`,
      );
    }

    // Nutrition tables. Each block stands alone, since a batch can fall entirely to one side. A row
    // with prepared figures and no as-sold one leaves the as-sold table: its N/As would sit under a
    // footer reading "not yet entered", which is false of a record that can hold those figures on a
    // preparation state the read did not return. A row whose stored as-sold set was read sits in
    // both tables, even when that set fills none of the columns: its N/As are then true of the
    // record, whose stored set was read.
    const asSold = found.filter(
      (p) => !p.prepared || hasFigure(p) || p.stored_as_sold?.status === 'read',
    );
    const asPrepared = found.flatMap((p) =>
      p.prepared ? [{ label: rowLabel(p), figures: p.prepared }] : [],
    );
    const storedRead = found.filter((p) => p.stored_as_sold?.status === 'read');
    const storedNone = found.filter((p) => p.stored_as_sold?.status === 'none');
    const storedUnread = found.flatMap((p) =>
      p.stored_as_sold?.status === 'unread' ? [{ barcode: p.barcode, ...p.stored_as_sold }] : [],
    );
    const preparedOnly = found.filter((p) => p.prepared && !hasFigure(p) && !p.stored_as_sold);

    if (asSold.length > 0) {
      lines.push(
        ...nutritionTable(
          '\n### Nutrition per 100 g / 100 ml',
          asSold.map((p) => ({ label: rowLabel(p), figures: p })),
        ),
      );
    }

    if (asPrepared.length > 0) {
      lines.push(...nutritionTable('\n### Nutrition per 100 g / 100 ml, as prepared', asPrepared));
      lines.push('\n*In this table, "N/A" = no prepared figure in this read.*');
    }

    if (preparedOnly.length > 0) {
      lines.push(
        `*This read returned no as-sold figures in the compared columns for ${preparedOnly.map(rowLabel).join(', ')}. Open Food Facts returns one preparation state per read, so the record can still hold them.*`,
      );
    }

    if (storedRead.length > 0) {
      lines.push(
        `*As-sold figures for ${storedRead.map(rowLabel).join(', ')} come from the as-sold set each record stores (stored set: read), since the product read returned only prepared figures.*`,
      );
    }

    if (storedNone.length > 0) {
      lines.push(
        `*No stored as-sold set for ${storedNone.map(rowLabel).join(', ')} (stored set: none): Open Food Facts stores no entered as-sold figures for them that can be given per 100 g, or per 100 ml for liquids.*`,
      );
    }

    if (storedUnread.length > 0) {
      lines.push(
        '\n**Stored set unread** — these rows show only the prepared figures their read returned, and their records can still hold as-sold ones:',
      );
      for (const u of storedUnread) {
        const wait = u.retryAfter === undefined ? '' : `, retry after ${u.retryAfter} s`;
        lines.push(`- ${u.barcode} (${u.reason}${wait}): ${mdInline(u.error)}`);
      }
    }

    // Completeness notices
    const lowCompleteness = found.filter(
      (p) => p.completeness !== undefined && p.completeness < 0.5,
    );
    if (lowCompleteness.length > 0) {
      lines.push(
        `\n*Low completeness (< 50%): ${lowCompleteness.map(rowLabel).join(', ')} — many fields may be missing.*`,
      );
    }

    // Scoped rather than dropped when an "as prepared" table prints: Scores keeps its N/As even
    // when no as-sold table does.
    const naScope = asPrepared.length > 0 ? ' outside the "as prepared" table' : '';
    // The rows' sources, one line for the whole comparison, close the answer above its footer,
    // with the fields rows the local copy predates lack. Those are missing because they were not
    // read, so the footer's claim narrows to exclude them.
    const [firstSource, ...otherSources] = sourceGroups(result.products);
    const unread = found.flatMap((p) =>
      p.mirror_fields_unread === undefined
        ? []
        : [`- ${p.barcode}: ${mdInline(p.mirror_fields_unread)}`],
    );
    lines.push(
      '',
      ...(firstSource ? [sourcesLine([firstSource, ...otherSources])] : []),
      ...(unread.length > 0 ? ['**Unread fields:**', ...unread] : []),
      `*Data: Open Food Facts (ODbL 1.0) — crowd-sourced. "N/A"${naScope} = not yet entered${unread.length > 0 ? '; unread fields = not read' : ''}.*`,
    );

    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
