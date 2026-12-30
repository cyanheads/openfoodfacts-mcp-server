/**
 * @fileoverview Tool definition for browsing Open Food Facts canonical tag vocabularies.
 * @module mcp-server/tools/definitions/browse-taxonomy
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { clampsOverCap, countInput, serveCount } from '@/mcp-server/tools/count-limit.js';
import {
  getTaxonomyService,
  type TaxonomySearchResult,
} from '@/services/taxonomy/taxonomy-service.js';
import { mdInline, mdInlineCode } from '@/utils/markdown.js';

/**
 * Most tags one call returns: as many suggestions as a lookup asks Open Food Facts for, so every
 * answer measured (at most 1,595 tags, about 100 KB of structuredContent) fits in one page.
 */
const TAXONOMY_LIMIT_CAP = 2000;
const DETAIL_LIMIT_CAP = 100;

/**
 * Where a page sits in the list it was cut from and the next call to make, or why its offset found
 * nothing; empty for a page that ends its list. A page of the offline sample, served when the live
 * lookup failed, never calls itself the end: the vocabulary may hold more at the same offset.
 */
function pagingNote(
  { lookup_failed, matched_in_facet: matched = 0, tags }: TaxonomySearchResult,
  { hasTerm, limit, offset, cap }: { hasTerm: boolean; limit: number; offset: number; cap: number },
): string {
  const end = offset + tags.length;
  const held = `This page holds ${offset + 1} to ${end} of the`;
  const isCut = end < matched;
  const isPastEnd = matched > 0 && offset >= matched;

  if (lookup_failed) {
    const sample = `${matched} ${matched === 1 ? 'match' : 'matches'} in the offline sample`;
    return [
      isCut && `${held} ${sample}. Pass offset ${end} for more of the sample.`,
      isPastEnd && `Offset ${offset} is past the ${sample}.`,
      offset > 0 &&
        `This page does not show where the live list ends: repeat this call at offset ${offset} once the lookup answers.`,
    ]
      .filter(Boolean)
      .join(' ');
  }

  const list = `${matched} ${matched === 1 ? 'tag' : 'tags'} ${hasTerm ? 'the term matched' : 'in the listing'}`;
  if (isPastEnd) return `Offset ${offset} is past the end of the ${list}.`;
  if (!isCut) return '';
  const left = matched - end;
  const longer = Math.min(left, cap);
  const longerPage =
    longer > limit
      ? ` (limit ${longer} there lists ${longer === left ? 'the rest' : `the next ${longer}`})`
      : '';
  return `${held} ${list}. Pass offset ${end} for the next page${longerPage}${hasTerm ? ', or narrow the search term with a more specific word' : ''}.`;
}

export const offBrowseTaxonomyTool = tool('off_browse_taxonomy', {
  title: 'Browse Food Facts Taxonomy',
  description:
    'Resolve a human term to the canonical Open Food Facts tag ID that off_search_products filters on. Category IDs also feed off_get_prices category_tag. Use details for direct relationships and additive information. Covers categories, labels/certifications, allergens, additives, countries, ingredient origins, ingredients, NOVA groups, and Nutri-Score grades. Pass a search term to resolve against the Open Food Facts vocabulary, which holds tens of thousands of tags; omitting it returns only a small reference list for each facet except NOVA groups and Nutri-Score grades, which are complete, and origins and ingredients, which require a term. Most tag IDs use the "en:" prefix (e.g. "en:organic", "en:no-gluten"); NOVA groups return bare digits "1"-"4" and Nutri-Score grades bare letters "a"-"e". Category tags are frequently plural ("kombucha" resolves to "en:kombuchas") and ingredient tags singular ("oat" resolves to "en:oat", "oats" to nothing), so pass the returned id to off_search_products exactly as returned rather than constructing one.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },

  input: z
    .object({
      facet: z
        .enum([
          'categories',
          'labels',
          'allergens',
          'additives',
          'countries',
          'origins',
          'ingredients',
          'nova_groups',
          'nutrition_grades',
        ])
        .describe(
          '"categories" covers food categories (en:cheeses, en:breakfast-cereals). "labels" covers certifications (en:organic, en:fair-trade). "allergens" covers declared allergens (en:milk, en:gluten). "additives" covers E-numbers (en:e322). "countries" covers country-of-sale tags (en:france). "origins" covers ingredient origins (en:italy, en:sicily) and requires a search term. "ingredients" covers the ingredients Open Food Facts parses from ingredient lists (en:inulin, en:oat); it has no reference list, so pass a search term. "nova_groups" and "nutrition_grades" are closed vocabularies returned complete; the other seven are resolved against the Open Food Facts taxonomy.',
        ),
      search: z
        .string()
        .optional()
        .describe(
          'Term to resolve. If the English lookup and reference list have no matches, the seven open facets also try the languages searched by off_search_products. Use the ID when a name is ambiguous. Open Food Facts completes it from the start of a tag\'s name or one of its synonyms, ignoring case, accents, and spacing or punctuation, so a word from inside a longer name does not find that tag ("milk" finds en:dairies through its synonym "Milk products"). A suggestion is kept when the term, compared the same way, appears in its tag ID or in the name or synonym it matched, a term typed without a space or hyphen counting from the start of a word ("creme" keeps "Crème brûlée", "plantbased" keeps "Plant-based foods"); the reference list matches the same way on the tag ID, display name, or a common synonym ("shellfish" resolves to en:crustaceans, "gluten free" to en:no-gluten). On nova_groups and nutrition_grades, an ID ("4", "e") returns that entry alone. Fewer words, from the start of a name, work best ("hummus", not "hummus dip"). Omit only to see a small reference list (none for ingredients or origins): Open Food Facts cannot list the full vocabulary without a term.',
        ),
      details: z
        .boolean()
        .optional()
        .describe(
          'Include recorded direct parents and children, additive classes and EFSA evaluation data. Requests at most 100 entries per page. Closed facets have no additional details. Omitted or false returns IDs and names only.',
        ),
      limit: countInput({
        field: 'limit',
        max: TAXONOMY_LIMIT_CAP,
        default: 20,
        overMax: `Send limit as ${TAXONOMY_LIMIT_CAP} or less, the most tags one call returns, and pass offset for the tags after them.`,
        describe: (clamping) =>
          `Maximum entries to return (default 20, at most 100 with details). One call returns at most ${TAXONOMY_LIMIT_CAP}${clamping ? `: a larger limit is served at ${TAXONOMY_LIMIT_CAP}, and the notice says so` : ''}. When more matched, next_offset gives the offset of the next page. The tag the term itself names (e.g. "lentil" → en:lentils, "US" → en:united-states) is listed first, so a small limit never cuts it.`,
      }),
      offset: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe(
          'Entries to skip before the first one returned (default 0). To continue a list, pass next_offset from the page before with the same facet and search. Open Food Facts has no cursor for this lookup, so each page looks the term up again: when matched differs from the page before, the list changed between them, so start over at offset 0.',
        ),
    })
    .check(({ value, issues }) => {
      if (value.details && !clampsOverCap() && value.limit > DETAIL_LIMIT_CAP) {
        issues.push({
          code: 'custom',
          path: ['limit'],
          input: value.limit,
          message: `With details, send limit as ${DETAIL_LIMIT_CAP} or less and pass offset for the next page.`,
        });
      }
    }),

  output: z.object({
    facet: z.string().describe('The facet name that was queried (echoes the input).'),
    tags: z
      .array(
        z
          .object({
            id: z
              .string()
              .describe(
                'Canonical tag ID, passed unchanged to the matching off_search_products filter.',
              ),
            name: z.string().describe('Human-readable display name (e.g. "Organic").'),
            parents: z
              .array(z.string())
              .optional()
              .describe('Direct parent tag IDs recorded by Open Food Facts.'),
            children: z
              .array(z.string())
              .optional()
              .describe('Direct child tag IDs recorded by Open Food Facts.'),
            additive_classes: z
              .array(z.string())
              .optional()
              .describe('Recorded additive function IDs, e.g. en:emulsifier.'),
            efsa_overexposure_risk: z
              .string()
              .optional()
              .describe(
                'Recorded population risk of exceeding the acceptable daily intake. A missing level is unknown. This does not assess a product.',
              ),
            efsa_evaluation: z
              .string()
              .optional()
              .describe('Title of the EFSA evaluation recorded by Open Food Facts.'),
          })
          .describe('A single taxonomy tag entry with its canonical ID and display name.'),
      )
      .describe('Matching tag entries.'),
    total_in_facet: z
      .number()
      .optional()
      .describe(
        'Total entries in this facet, whatever the search term, present only for the closed nova_groups and nutrition_grades vocabularies; Open Food Facts reports no total for the others.',
      ),
    matched: z
      .number()
      .optional()
      .describe(
        "Entries in the whole list this page was cut from: those the search term matched, or the reference list without a term. When the notice says the live lookup failed, it counts the offline sample's matches and is absent when there are none, so 0 always means the vocabulary holds no match. A notice that the answer reached the most suggestions one lookup asks for makes it a lower bound. Absent too for ingredients and origins without a search term, which list nothing.",
      ),
    next_offset: z
      .number()
      .optional()
      .describe(
        'Offset of the next page, present while the list holds more entries than this page reached. Without it the list is complete, unless the notice says the live lookup failed (repeat that call rather than read it as the last page) or reached the most suggestions one lookup asks for (narrow the term).',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        `Caveats on the answer: unread tag details, ambiguous names, a limit above 100 with details, a reference list rather than the full vocabulary, a live vocabulary left unchecked and why, why nothing matched, a term with more suggestions than one lookup reads, a limit above ${TAXONOMY_LIMIT_CAP} served at ${TAXONOMY_LIMIT_CAP}, an offset past the end of the list, or which entries this page holds and the call that lists the next ones.`,
      ),
    truncated: z
      .boolean()
      .optional()
      .describe('True when the list holds more entries after this page.'),
    shown: z.number().optional().describe('Number of tags returned.'),
    cap: z
      .number()
      .optional()
      .describe(`The limit that was applied — at most ${TAXONOMY_LIMIT_CAP}.`),
  },

  // The notice echoes the search term and an upstream failure cause, so it is escaped here at render
  // time: structuredContent keeps those values as sent.
  enrichmentTrailer: {
    notice: { render: (v) => `> ${mdInline(String(v))}` },
  },

  async handler(input, ctx) {
    const svc = getTaxonomyService();
    const { facet, offset, search } = input;
    const cap = input.details ? DETAIL_LIMIT_CAP : TAXONOMY_LIMIT_CAP;
    const limit = serveCount(ctx, {
      tool: 'off_browse_taxonomy',
      requested: input.limit,
      cap,
    });
    // The service trims and treats a blank term as absent, so the raw input goes through as given.
    const page = await svc.search(facet, search, limit, ctx, offset);
    const result = input.details ? await svc.withDetails(page, ctx) : page;
    const { matched_in_facet: matched, tags } = result;
    const end = offset + tags.length;
    const isCut = matched !== undefined && end < matched;

    ctx.log.info('Taxonomy browsed', { facet, search, offset, returned: tags.length, matched });

    // `notice` is one slot and its last write wins, truncated()'s `guidance` included, so every
    // sentence that applies is joined into the one write: the limit served, the page's place in the
    // list, then the service's own caveat.
    const notice = [
      limit < input.limit &&
        `limit ${input.limit} is above the ${cap} tags one call returns${input.details ? ' with details' : ''}, so this call was served at limit ${cap}.`,
      pagingNote(result, { hasTerm: Boolean(search?.trim()), limit, offset, cap }),
      result.notice,
    ]
      .filter(Boolean)
      .join(' ');
    // Measured against the list the page was cut from, not the facet's size, so a filtered search
    // that returned every match discloses no cut.
    if (isCut) ctx.enrich.truncated({ shown: tags.length, cap: limit, guidance: notice });
    else if (notice) ctx.enrich.notice(notice);

    return {
      facet: result.facet,
      tags,
      ...(result.total_in_facet !== undefined && { total_in_facet: result.total_in_facet }),
      ...(matched !== undefined && { matched }),
      ...(isCut && { next_offset: end }),
    };
  },

  format: (result) => {
    const lines: string[] = [
      `## ${result.facet} (${result.tags.length} entries${result.total_in_facet !== undefined ? ` of ${result.total_in_facet} total` : ''})\n`,
    ];
    if (result.matched !== undefined) {
      lines.push(
        `Matched: ${result.matched}.${result.next_offset === undefined ? '' : ` Next page: offset ${result.next_offset}.`}\n`,
      );
    }

    if (result.tags.length === 0) {
      // No claim about the vocabulary is made here — whether nothing matched or the live lookup
      // failed is the notice's to say, and it reaches this surface as a trailer either way.
      lines.push('No tags returned for this query.');
      return [{ type: 'text' as const, text: lines.join('\n') }];
    }

    for (const tag of result.tags) {
      // A backtick in a tag ID would close a single-backtick span and render the rest of the ID as
      // prose, so the span's delimiter is sized past whatever the ID carries.
      lines.push(`- ${mdInlineCode(tag.id)} — ${mdInline(tag.name)}`);
      for (const field of ['parents', 'children', 'additive_classes'] as const) {
        const values = tag[field];
        if (values) lines.push(`  - ${field}: ${values.map(mdInlineCode).join(', ') || '[]'}`);
      }
      if (tag.efsa_overexposure_risk)
        lines.push(
          `  - EFSA population risk of exceeding the acceptable daily intake: ${mdInlineCode(tag.efsa_overexposure_risk)} (not a product assessment)`,
        );
      if (tag.efsa_evaluation) lines.push(`  - EFSA evaluation: ${mdInline(tag.efsa_evaluation)}`);
    }

    lines.push(
      '\n*Pass an `id` through to off_search_products exactly as shown — "en:organic" for most facets, bare "1"–"4" for NOVA groups, bare "a"–"e" for Nutri-Score grades.*',
    );

    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
