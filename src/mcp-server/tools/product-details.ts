/**
 * @fileoverview Product-only grading context and packaging parts.
 * @module mcp-server/tools/product-details
 */
import { z } from '@cyanheads/mcp-ts-core';
import { greenScoreData } from '@/services/openfoodfacts/green-score.js';
import type { RawProduct } from '@/services/openfoodfacts/types.js';
import { mdInline } from '@/utils/markdown.js';

const adjustment = z
  .object({
    value: z
      .number()
      .optional()
      .describe('Points applied to the world score before capping the combined bonus.'),
    warning: z
      .string()
      .optional()
      .describe('Open Food Facts warning about the adjustment or unavailable inputs.'),
    ingredient: z.string().optional().describe('Ingredient responsible for the adjustment.'),
  })
  .meta({ id: 'GreenScoreAdjustment', description: 'A contribution to the Green-Score.' });

const greenScore = z.object({
  category_basis: z
    .object({
      name: z.string().optional().describe('English name of the matched food category.'),
      agribalyse_code: z.string().optional().describe('Agribalyse food code.'),
      version: z.string().optional().describe('Agribalyse dataset version.'),
      score: z.number().optional().describe('Category points before adjustments.'),
      co2_total: z
        .number()
        .optional()
        .describe(
          'Agribalyse category average in kg CO₂e per kg of food, not a measurement of this product.',
        ),
    })
    .optional()
    .describe('Agribalyse category used for the base score.'),
  adjustments: z
    .object({
      production_system: adjustment.optional().describe('Production method adjustment.'),
      origins_of_ingredients: adjustment
        .optional()
        .describe('Ingredient origins and transport adjustment.'),
      threatened_species: adjustment.optional().describe('Threatened species adjustment.'),
      packaging: adjustment.optional().describe('Packaging adjustment.'),
    })
    .optional()
    .describe('World adjustments. Open Food Facts caps their combined bonus at 25 points.'),
  score_france: z
    .number()
    .optional()
    .describe('Score for France used for search ordering, which can differ from the world score.'),
});

const part = z.object({
  shape: z.string().optional().describe('Packaging shape as recorded.'),
  material: z.string().optional().describe('Material as recorded.'),
  recycling: z
    .string()
    .optional()
    .describe('Recorded disposal instruction. Local rules can differ.'),
  number_of_units: z
    .number()
    .optional()
    .describe(
      'Number of units of this part. Multiply a per-unit weight by this count to get this part’s total.',
    ),
  quantity_per_unit: z
    .string()
    .optional()
    .describe('Quantity of product inside one unit, including its unit of measure.'),
  weight_measured_g: z
    .number()
    .optional()
    .describe('Contributor-measured weight of one empty unit in grams.'),
  weight_specified_g: z
    .number()
    .optional()
    .describe('Manufacturer-specified weight of one empty unit in grams.'),
  food_contact: z.boolean().optional().describe('Whether the part touches food.'),
});

/** Output schema entries for product details excluded from search and compare. */
export const detailFields = {
  nutriscore_version: z
    .string()
    .optional()
    .describe('Formula version used for the current Nutri-Score grade, points and components.'),
  nutriscore_grade_2021: z
    .string()
    .optional()
    .describe(
      'Computed 2021 Nutri-Score grade or status (unknown or not-applicable). This need not be the letter on the pack.',
    ),
  ecoscore_components: greenScore
    .optional()
    .describe('Category and adjustments behind a known world Green-Score.'),
  packaging_components: z
    .array(part.describe('One packaging part.'))
    .optional()
    .describe('Recorded parts in source order. An empty list means no parts entered.'),
  packaging_complete: z
    .boolean()
    .optional()
    .describe('Whether contributors marked the list of packaging parts complete.'),
};

type Details = z.infer<z.ZodObject<typeof detailFields>>;

function flag(value: unknown): boolean | undefined {
  if (value === 1 || value === '1' || value === true) return true;
  if (value === 0 || value === '0' || value === false) return false;
  return undefined;
}

function packagingNumber(value: unknown) {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string' || !value.trim()) return;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function readPart(raw: Record<string, unknown>) {
  const result: z.infer<typeof part> = {};
  for (const key of ['shape', 'material', 'recycling', 'quantity_per_unit'] as const) {
    if (typeof raw[key] === 'string') result[key] = raw[key];
  }
  const count = packagingNumber(raw.number_of_units);
  if (count !== undefined && Number.isSafeInteger(count) && count > 0)
    result.number_of_units = count;
  const measured = packagingNumber(raw.weight_measured);
  if (measured !== undefined) result.weight_measured_g = measured;
  const specified = packagingNumber(raw.weight_specified);
  if (specified !== undefined) result.weight_specified_g = specified;
  const contact = flag(raw.food_contact);
  if (contact !== undefined) result.food_contact = contact;
  return result;
}

function breakdown(raw: unknown) {
  const data = greenScoreData(raw);
  if (!data) return;
  const result: z.infer<typeof greenScore> = {};
  const basis = data.agribalyse;
  if (basis) {
    const category = {
      ...(basis.name_en && { name: basis.name_en }),
      ...(basis.code && { agribalyse_code: basis.code }),
      ...(basis.version && { version: basis.version }),
      ...(basis.score != null && { score: basis.score }),
      ...(basis.co2_total != null && { co2_total: basis.co2_total }),
    };
    if (Object.keys(category).length) result.category_basis = category;
  }
  if (data.scores?.fr != null) result.score_france = data.scores.fr;
  if (data.adjustments) {
    const groups = Object.entries(data.adjustments).filter(
      ([, entry]) => entry && Object.keys(entry).length,
    );
    if (groups.length) result.adjustments = Object.fromEntries(groups);
  }
  return Object.keys(result).length ? result : undefined;
}

/** Keep a recorded zero or false distinct from missing contributor data. */
export function productDetails(raw: RawProduct): Details {
  const details: Details = {};
  if (typeof raw.nutriscore_version === 'string' && raw.nutriscore_version)
    details.nutriscore_version = raw.nutriscore_version;
  const tags = raw.nutriscore_2021_tags;
  if (Array.isArray(tags) && tags.length === 1 && typeof tags[0] === 'string' && tags[0])
    details.nutriscore_grade_2021 = tags[0];
  if (typeof raw.ecoscore_score === 'number' && raw.ecoscore_data) {
    const score = breakdown(raw.ecoscore_data);
    if (score) details.ecoscore_components = score;
  }
  if (Array.isArray(raw.packagings)) {
    const parts = raw.packagings.filter(
      (part): part is Record<string, unknown> =>
        part !== null && typeof part === 'object' && !Array.isArray(part),
    );
    if (parts.length || !raw.packagings.length) details.packaging_components = parts.map(readPart);
  }
  const complete = flag(raw.packagings_complete);
  if (complete !== undefined) details.packaging_complete = complete;
  return details;
}

function values(entry: object) {
  return Object.entries(entry)
    .map(([key, value]) => `${key}: ${mdInline(String(value))}`)
    .join(' | ');
}

/** Explain the reported world score without recomputing the total. */
export function greenScoreLines(score: z.infer<typeof greenScore>) {
  const lines = ['**Green-Score components:**'];
  if (score.category_basis) {
    const { co2_total, ...basis } = score.category_basis;
    if (Object.keys(basis).length) lines.push(`- Agribalyse: ${values(basis)}`);
    if (co2_total !== undefined)
      lines.push(`- Agribalyse category average: ${co2_total} kg CO₂e per kg of food`);
  }
  if (score.adjustments) {
    lines.push('- World adjustments (combined bonus capped at 25 points):');
    for (const [key, entry] of Object.entries(score.adjustments)) {
      if (entry) lines.push(`  - ${key}: ${values(entry)}`);
    }
  }
  if (score.score_france !== undefined) lines.push(`- France score: ${score.score_france}`);
  return lines;
}

/** Per-unit values remain separate even when both weights are known. */
export function packagingLines({
  packaging_components: parts,
  packaging_complete: complete,
}: Details) {
  const lines: string[] = [];
  if (parts) {
    lines.push(
      parts.length
        ? '**Packaging parts** (weights in grams per empty unit):'
        : '**Packaging parts:** No parts entered',
    );
    for (const entry of parts) lines.push(`- ${values(entry) || 'Part details unavailable'}`);
  }
  if (complete !== undefined) lines.push(`**Packaging list marked complete:** ${complete}`);
  return lines;
}
