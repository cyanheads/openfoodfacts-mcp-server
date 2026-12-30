/**
 * @fileoverview Compact v2 Green-Score data shared by product reads and export projections.
 * @module services/openfoodfacts/green-score
 */
import { z } from '@cyanheads/mcp-ts-core';

const adjustment = z
  .object({
    value: z.number().nullish(),
    values: z.object({ world: z.number().nullish() }).nullish(),
    ingredient: z.string().nullish(),
    warning: z.string().nullish(),
  })
  .transform(({ value, values, ingredient, warning }) => {
    const points = values?.world ?? value;
    return {
      ...(points != null && { value: points }),
      ...(ingredient && { ingredient }),
      ...(warning && { warning }),
    };
  });

const data = z.object({
  status: z.literal('known'),
  agribalyse: z
    .object({
      name_en: z.string().nullish(),
      code: z.string().nullish(),
      version: z.string().nullish(),
      score: z.number().nullish(),
      co2_total: z.number().nullish(),
    })
    .nullish(),
  adjustments: z
    .object({
      production_system: adjustment.nullish(),
      origins_of_ingredients: adjustment.nullish(),
      threatened_species: adjustment.nullish(),
      packaging: adjustment.nullish(),
    })
    .nullish(),
  scores: z.object({ fr: z.number().nullish() }).nullish(),
});

/** Strip history and country maps before storing. Scalar adjustments use the world basis. */
export function greenScoreData(raw: unknown) {
  const parsed = data.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}
