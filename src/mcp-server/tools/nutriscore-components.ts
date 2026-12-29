/**
 * @fileoverview The breakdown Open Food Facts used for its Nutri-Score. The reported
 * points include contributions with no recorded input value, so keep those distinct from zero.
 * @module mcp-server/tools/nutriscore-components
 */
import { z } from '@cyanheads/mcp-ts-core';
import { mdInline } from '@/utils/markdown.js';

function component(sign: 'negative' | 'positive') {
  return z
    .object({
      id: z.string().describe(`ID of the ${sign} component.`),
      value: z
        .number()
        .optional()
        .describe(`Input for this ${sign} component, omitted when unavailable.`),
      unit: z.string().describe(`Unit for this ${sign} component's input.`),
      points: z.number().describe(`Points assigned to this ${sign} component.`),
      points_max: z.number().describe(`Maximum points for this ${sign} component.`),
    })
    .describe(`One ${sign} contribution to the Nutri-Score.`);
}

const classes = [
  'water',
  'beverage',
  'cheese',
  'fat_oil_nuts_seeds',
  'red_meat',
  'general',
] as const;

/** Public schema for the scoring inputs and protein rule on a computed Nutri-Score. */
export const nutriscoreComponents = z
  .object({
    graded_as: z
      .enum(classes)
      .optional()
      .describe('Scoring class when established by the product flags.'),
    negative: z.array(component('negative')).describe('Negative contributions in source order.'),
    positive: z.array(component('positive')).describe('Positive contributions in source order.'),
    proteins_counted: z.boolean().optional().describe('Whether protein contributed to the score.'),
    proteins_reason: z.string().optional().describe('Reason code for the protein rule.'),
  })
  .describe('Nutri-Score components as scored by Open Food Facts, when it provides the breakdown.');

type Breakdown = z.infer<typeof nutriscoreComponents>;

const rawComponent = nutriscoreComponents.shape.negative.element
  .extend({ value: z.number().nullish() })
  .transform(({ value, ...entry }) => (value == null ? entry : { ...entry, value }));
const rawComponents = z.object({
  negative: z.array(rawComponent),
  positive: z.array(rawComponent),
});

/** Product Opener serves a flag that Perl evaluated to false as an empty string. */
function flag(value: unknown): boolean | undefined {
  if (value === 1 || value === '1' || value === true) return true;
  if (value === 0 || value === '0' || value === '' || value === false) return false;
  return undefined;
}

/** Water is also marked as a beverage. Only explicit negatives establish the general class. */
function gradeClass(data: Record<string, unknown>): Breakdown['graded_as'] {
  let complete = true;
  for (const kind of classes) {
    if (kind === 'general') break;
    const applies = flag(data[kind === 'red_meat' ? 'is_red_meat_product' : `is_${kind}`]);
    if (applies) return kind;
    if (applies === undefined) complete = false;
  }
  return complete ? 'general' : undefined;
}

/** Ignore records that carry only an ineligibility reason or lack the component lists. */
export function readNutriscoreComponents(data: Record<string, unknown>): Breakdown | undefined {
  const lists = rawComponents.safeParse(data.components);
  if (!lists.success) return;
  const kind = gradeClass(data);
  const counted = flag(data.count_proteins);
  return {
    ...lists.data,
    ...(kind && { graded_as: kind }),
    ...(counted !== undefined && { proteins_counted: counted }),
    ...(typeof data.count_proteins_reason === 'string' && {
      proteins_reason: data.count_proteins_reason,
    }),
  };
}

/** One line per contribution, including the unit even when the value is unknown. */
export function nutriscoreLines(score: Breakdown): string[] {
  const lines = [
    `**Nutri-Score components**${score.graded_as ? ` (graded as ${score.graded_as})` : ''}`,
  ];
  for (const sign of ['negative', 'positive'] as const) {
    if (!score[sign].length) lines.push(`- ${sign}: None reported`);
    for (const { id, value, unit, points, points_max } of score[sign]) {
      lines.push(
        `- ${sign} · ${mdInline(id)}: ${value ?? 'unavailable'} ${mdInline(unit)} (${points}/${points_max} points)`,
      );
    }
  }
  if (score.proteins_counted !== undefined)
    lines.push(`- Proteins counted: ${score.proteins_counted ? 'yes' : 'no'}`);
  if (score.proteins_reason !== undefined)
    lines.push(`- Protein rule: ${mdInline(score.proteins_reason)}`);
  return lines;
}
