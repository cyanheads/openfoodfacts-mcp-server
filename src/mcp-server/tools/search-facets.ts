/**
 * @fileoverview The `facets` of off_search_products: the counts of every match by grade, worked into
 * the tool's output with the notice for whatever they leave unsaid, their output schema, and their
 * lines on the text surface.
 * @module mcp-server/tools/search-facets
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  FACET_FIELDS,
  type FacetCount,
  type FacetField,
  type SearchResult,
} from '@/services/openfoodfacts/types.js';

/** A facet as the tool returns it: `FacetCounts` with what it leaves over worked out. */
export type FacetOutput = { counts: FacetCount[]; without_value?: number | undefined };

/**
 * The facets a search returns, and the notice for whatever they leave unsaid.
 *
 * `without_value` is the total less the counts, so it is given only when both are known exactly: the
 * backend counted every match, its counts carry no error, and it counted nothing under a key that
 * is no grade, which could stand for any number of products holding one or none. Otherwise the
 * counts go without it and the note says which of those failed. A grade whose counts could not be
 * read is left out whole and named, so its absence never reads as no match holding one.
 */
export function facetSummary(
  requested: readonly FacetField[],
  { count: total, count_is_exact: exact, facets: read = {} }: SearchResult,
): { facets: Partial<Record<FacetField, FacetOutput>>; note: string } {
  const facets: Partial<Record<FacetField, FacetOutput>> = {};
  const gaps: string[] = [];
  const unreadable: FacetField[] = [];
  for (const name of requested) {
    const facet = read[name];
    if (facet === undefined) {
      unreadable.push(name);
      continue;
    }
    const { counts, unrecognized, errorMargin } = facet;
    const counted = counts.reduce((sum, { count }) => sum + count, 0);
    const why: string[] = [];
    if (unrecognized.length > 0) {
      const keys = unrecognized.map(({ value, count }) => `"${value}" (${count})`);
      why.push(
        `The index also counted ${new Intl.ListFormat('en').format(keys)} for ${name}, which ${keys.length === 1 ? 'is no grade' : 'are no grades'} this server knows`,
      );
    }
    if (errorMargin === undefined) {
      why.push(`The index did not say how exact its ${name} counts are`);
    } else if (errorMargin > 0) {
      why.push(`The index says each of its ${name} counts can fall short by up to ${errorMargin}`);
    }
    if (exact && counted > total) {
      why.push(`The ${name} counts add up to ${counted}, more than total`);
    }
    gaps.push(...why.map((cause) => `${cause}, so its without_value is left out.`));
    facets[name] = {
      counts,
      ...(exact && why.length === 0 && { without_value: total - counted }),
    };
  }
  const notes = [
    ...(exact || unreadable.length === requested.length
      ? []
      : [
          `facets leaves out without_value: total stops at ${total}, so how many matches hold no value cannot be worked out. The counts still cover every match, those past that total included.`,
        ]),
    ...gaps,
    ...(unreadable.length === 0
      ? []
      : [
          `The text index returned no counts this server can read for ${new Intl.ListFormat('en').format(unreadable)}, so facets leaves ${unreadable.length === 1 ? 'it' : 'them'} out. The rows and total stand.`,
        ]),
  ];
  return { facets, note: notes.join(' ') };
}

/** One line per facet on the text surface, under the name `facets` takes it by. */
export function facetLines(
  facets: { [Name in FacetField]?: FacetOutput | undefined } = {},
): string[] {
  return FACET_FIELDS.flatMap((name) => {
    const facet = facets[name];
    if (facet === undefined) return [];
    const counts = facet.counts.map(({ value, count }) => `${value}: ${count}`);
    const parts = [
      ...(counts.length > 0 ? counts : ['none counted']),
      `without_value: ${facet.without_value ?? 'not known'}`,
    ];
    return [`**${name}, all matches:** ${parts.join(' | ')}`];
  });
}

/**
 * One facet of the output, `grade` naming what it counts. What holds for all three is said once, on
 * the `facets` field.
 */
export function facetOutput(grade: string) {
  return z
    .object({
      counts: z
        .array(
          z
            .object({
              value: z.string().describe(`A ${grade}, "unknown", or "not-applicable".`),
              count: z.number().describe(`Matches holding that ${grade} value.`),
            })
            .describe(`One ${grade} value and its matches.`),
        )
        .describe(`Matches per ${grade}, in grade order.`),
      without_value: z
        .number()
        .optional()
        .describe(`Matches the index holds no ${grade} value for.`),
    })
    .optional()
    .describe(`Counts by ${grade}.`);
}
