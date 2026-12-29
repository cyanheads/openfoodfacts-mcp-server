/**
 * @fileoverview Tool definition for searching Open Food Facts products by text, tag filters, and
 * numeric nutrient thresholds.
 * @module mcp-server/tools/definitions/search-products
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { clampsOverCap, countInput, serveCount } from '@/mcp-server/tools/count-limit.js';
import { COMPARE_BARCODE_CAP } from '@/mcp-server/tools/definitions/compare-products.tool.js';
import {
  mirrorCopyNote,
  mirrorSnapshotTrailer,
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
  facetLines,
  facetOutput,
  facetSummary,
  tagFacetOutput,
} from '@/mcp-server/tools/search-facets.js';
import {
  holdsQueryWord,
  isStopWord,
  optionalOnTextIndex,
  queryWords,
} from '@/services/mirror/mirror-text-query.js';
import {
  countQueryWords,
  getOpenFoodFactsService,
  MAX_QUERY_WORDS,
  MIRROR_SEARCH_RESULT_WINDOW,
  type ProductSearch,
  searchesAllergies,
  TAG_SEARCH_MAX_PAGE,
  TEXT_SEARCH_RESULT_WINDOW,
} from '@/services/openfoodfacts/openfoodfacts-service.js';
import { packagerTags } from '@/services/openfoodfacts/packager-code.js';
import {
  FACET_FIELDS,
  type FacetField,
  GREEN_SCORE_GRADES,
  INGREDIENTS_ANALYSIS_TAGS,
  type IndexedNutrientKey,
  indexedNutrientKey,
  NOVA_GROUPS,
  NUTRIENT_FIELDS,
  NUTRIENT_OPERATORS,
  NUTRITION_GRADES,
  type NutrientFilter,
  type NutrientOperator,
  type SearchParams,
  TAG_FACETS,
  type TagValue,
} from '@/services/openfoodfacts/types.js';
import { brandKey, brandKeys } from '@/services/taxonomy/brand-keys.js';
import { namesTag } from '@/services/taxonomy/tag-id.js';
import {
  breaksLiveSearch,
  holdsLiveSyntax,
  readTagOperators,
  type TagOperators,
} from '@/services/taxonomy/tag-operators.js';
import {
  brandLiveIds,
  brandTextIds,
  type CanonicalTag,
  getTaxonomyService,
  type LiveFacet,
  type LookupFailure,
  namesBrand,
  taxonomyLiveIds,
  taxonomyTextIds,
} from '@/services/taxonomy/taxonomy-service.js';
import { mdInline } from '@/utils/markdown.js';

/**
 * Most results one call returns on a search by tag filters alone, whichever backend answers it:
 * `/api/v2/search`'s own anonymous page maximum, which it clamps a larger `page_size` to. The
 * mirror and, after an HTTP 503, the text index keep to it, so the page a call gets never depends on
 * which of the three answered.
 */
const TAG_PAGE_SIZE_CAP = 100;

/**
 * Most results one call returns on a search that takes the text route (`takesTextRoute`), from the
 * text index or the mirror. Neither has a page maximum, only a result window, so this bounds a
 * response's size: full 1,000-row pages of six live searches rendered to 0.28–0.74 MB on each
 * surface (2026-12-14, the largest carrying nine nutrient bounds).
 */
const TEXT_PAGE_SIZE_CAP = 1000;

/** Both caps and the search each applies to, for the `page_size` description and its refusal. */
const PAGE_SIZE_CAPS = `at most ${TEXT_PAGE_SIZE_CAP} on a search carrying query, nutrient_filters, ingredients_tag, facets, or facet_filter, and at most ${TAG_PAGE_SIZE_CAP} on a search by tag filters alone`;

/** Comparison symbol per operator, for echoing a constraint back to the caller in the notice. */
const NUTRIENT_OPERATOR_SYMBOLS: Record<NutrientOperator, string> = {
  lt: '<',
  lte: '<=',
  gt: '>',
  gte: '>=',
};

/**
 * A tag input as the notices and refusals name it. `example` is a value a refusal offers in place of
 * the one it refuses, `allOf` marks an input that also takes an array of values, all of which must
 * apply (`allOfTagInput`), and `excludeWith` is the input that leaves out what this one selects.
 */
type TagInput = {
  key: string;
  label: string;
  example: string;
  allOf?: true;
  excludeWith?: 'exclude_allergens' | 'exclude_traces';
};

/**
 * The string tag filters, the facet whose vocabulary each draws on, and the label the empty-result
 * notice echoes it under. On the text path each value is canonicalized before it is sent.
 * `additives_tag` is canonicalized the same way but is not listed here (`ADDITIVE_FILTER`): the
 * service takes one additive ID, never the any-of IDs a value here can be sent under. Trace tags are
 * allergen tags, so `traces_tag` resolves against the allergen vocabulary. A brand has no
 * vocabulary: it is sent under its keys (`brandKeys`), in each backend's form. `ingredients_tag` is
 * served only by the text path, so a search carrying it is always canonicalized.
 */
const TAG_FILTERS = [
  { key: 'categories_tag', facet: 'categories', label: 'category', example: 'en:cheeses' },
  { key: 'brands_tag', label: 'brand', example: 'nutella' },
  { key: 'labels_tag', facet: 'labels', label: 'label', allOf: true, example: 'en:organic' },
  { key: 'origins_tag', facet: 'origins', label: 'origin', allOf: true, example: 'en:italy' },
  {
    key: 'ingredients_tag',
    facet: 'ingredients',
    label: 'ingredient',
    allOf: true,
    example: 'en:oat',
  },
  {
    key: 'allergens_tag',
    facet: 'allergens',
    label: 'allergen',
    example: 'en:milk',
    excludeWith: 'exclude_allergens',
  },
  {
    key: 'traces_tag',
    facet: 'allergens',
    label: 'trace',
    example: 'en:nuts',
    excludeWith: 'exclude_traces',
  },
  { key: 'countries_tag', facet: 'countries', label: 'country', example: 'en:france' },
] as const satisfies readonly (TagInput & { key: keyof SearchParams; facet?: LiveFacet })[];

/** The additive filter, as `TAG_FILTERS` describes the others. */
const ADDITIVE_FILTER = {
  key: 'additives_tag',
  label: 'additive',
  example: 'en:e322',
} as const satisfies TagInput & { key: keyof SearchParams };

/** Most values an array of a tag filter marked `allOf` takes. */
const ALL_OF_MAX = 10;

/** Most values `exclude_allergens` and `exclude_traces` each take. */
const EXCLUSION_MAX = 14;

/**
 * The input of a tag filter marked `allOf` in `TAG_FILTERS`: one canonical tag ID, or an array of
 * up to 10, all of which must apply. `item` describes one ID, `list` the array.
 */
function allOfTagInput(item: string, list: string) {
  return z.union([z.string().describe(item), z.array(z.string()).max(ALL_OF_MAX).describe(list)]);
}

/**
 * A tag filter value as supplied and as sent, the additive's included. `sent` is every ID the value
 * went to its backend under, any of which matches: one, the final-ς ID beside it of a taxonomy
 * value nothing confirmed (`taxonomyTextIds`, and `taxonomyLiveIds` on the live tag path), or a
 * brand's, in the backend's form — the keys the mirror holds it under, `brandLiveIds` on the live
 * tag path, `brandTextIds` on the text path.
 * `canonical` is set on a taxonomy value canonicalized: on the text path, and on the tag path when
 * the mirror is ready.
 */
type AppliedTagFilter = {
  key: (typeof TAG_FILTERS)[number]['key'] | 'additives_tag';
  label: string;
  given: string;
  sent: readonly [string, ...string[]];
  canonical?: CanonicalTag;
};

/**
 * A brand that keeps a search off the ready mirror, and why: the mirror holds no product under any
 * of its keys (`not_held`), or its last full load predates brand keys (`unindexed`), so the keys it
 * holds count only part of the brand's products.
 */
type OffMirrorBrand = { value: string; reason: 'not_held' | 'unindexed' };

/** Why a brand kept a search off the ready mirror, in a refusal's words. */
function offMirrorBrandReason({ value, reason }: OffMirrorBrand): string {
  return reason === 'not_held'
    ? `brands_tag "${value}" names no brand it holds a product under, in any of its spellings or Open Food Facts synonyms`
    : `brands_tag "${value}" is matched there only once a full reload of it has keyed every brand, and that reload has not completed`;
}

/** The retry half of a refusal's hint when a brand the ready mirror has not keyed kept it live. */
const BRAND_RELOAD_HINT = `Once this server's local copy of the export completes the full reload that keys every brand, it serves pages past ${TAG_SEARCH_MAX_PAGE} of a search whose every value it confirms.`;

/**
 * The exclusion filters, the label each is echoed under, and the kind of data a product needs
 * entered for the exclusion to mean anything. Both draw on the allergen vocabulary.
 */
const EXCLUSION_FILTERS = [
  {
    key: 'exclude_allergens',
    label: 'excluded_allergen',
    kind: 'allergen',
    field: 'allergens_tags',
  },
  { key: 'exclude_traces', label: 'excluded_trace', kind: 'trace', field: 'traces_tags' },
] as const satisfies readonly {
  key: keyof SearchParams;
  label: string;
  kind: string;
  field: string;
}[];

/** An exclusion value as supplied, with what the allergen vocabulary made of it. */
type AppliedExclusion = {
  key: (typeof EXCLUSION_FILTERS)[number]['key'];
  given: string;
  canonical: CanonicalTag;
};

/** A tag input's values: a string is one value, each trimmed, blanks dropped. */
function tagValues(value: string | readonly string[] | undefined): string[] {
  return [value ?? []]
    .flat()
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

/**
 * The grade filters and the label the empty-result notice echoes each under. A product carries one
 * grade of each, so an array of grades matches any of its values, where an array of labels must
 * all apply.
 */
const GRADE_FILTERS = [
  { key: 'nutrition_grade', label: 'nutriscore' },
  { key: 'nova_group', label: 'nova' },
  { key: 'ecoscore_grade', label: 'ecoscore' },
] as const satisfies readonly { key: keyof SearchParams; label: string }[];

/** A grade filter as supplied: its distinct values in the caller's order, at least one. */
type AppliedGradeFilter = {
  key: (typeof GRADE_FILTERS)[number]['key'];
  label: string;
  values: string[];
};

/** A grade input's distinct values in the caller's order: a string is one value, `[]` none. */
function gradeValues(value: string | readonly string[] | undefined): string[] {
  return [...new Set([value ?? []].flat())];
}

/** A tag value with the input it was given to, as a refusal names it. */
type GivenTag = { input: TagInput; value: string };

/** Values as a JSON array, each quoted as the call would carry it. */
function quotedArray(values: readonly string[]): string {
  return `[${values.map((value) => JSON.stringify(value)).join(', ')}]`;
}

/** What a refusal of a caller's values carries: each with its input, and the calls that work. */
function refusedValues(
  values: readonly { field: string; value: string }[],
  steps: readonly string[],
): Record<string, unknown> {
  return { refused: values, recovery: { hint: [...new Set(steps)].join(' ') } };
}

/** Tag values as `refusedValues` lists them. */
const refusedTags = (given: readonly GivenTag[]) =>
  given.map(({ input, value }) => ({ field: input.key, value }));

/**
 * The refusal of a query with no word in it (`holdsQueryWord`) that the text index would match to
 * every product, or `undefined` for a query that is sent. The index ANDs every clause of a search,
 * and lets one its analyzers make no term of match everything: such a query beside a filter returns
 * the filter's whole set, and two symbols by themselves the whole index. One symbol alone is
 * matched as typed, an emoji by name and punctuation against nothing. Facets add no clause, so a
 * symbol beside them alone is still alone.
 */
function wordlessQueryRefusal(
  query: string,
  besideFilter: boolean,
): { message: string; data: Record<string, unknown> } | undefined {
  if (holdsQueryWord(query)) return;
  const lead = `query "${query}" holds no letter or digit, and`;
  const word = `for a word of the product's name, such as query: "chocolate".`;
  const refused = [{ field: 'query', value: query }];
  if (besideFilter) {
    return {
      message: `${lead} beside another filter the text index matches such a query to every product.`,
      data: refusedValues(refused, [`Omit query, or search ${word}`]),
    };
  }
  if (!/[\s\p{Cc}]/u.test(query)) return;
  return {
    message: `${lead} the text index matches several symbols searched together to every product.`,
    data: refusedValues(refused, [
      `Search for one symbol by itself, such as query: "🍫", or ${word}`,
    ]),
  };
}

/**
 * The refusal of tag values that name no tag (`namesTag`, `namesBrand`), each with one that does, or
 * with the values its array holds besides (`kept`), which stand.
 */
function emptyTagRefusal(
  empty: readonly GivenTag[],
  kept: (input: TagInput) => string[],
): {
  message: string;
  data: Record<string, unknown>;
} {
  const listed = empty.map(({ input, value }) => `${input.key} "${value}" names no ${input.label}`);
  return {
    message: `${listed.join('; ')}: nothing is left of it once punctuation and any language prefix are dropped.`,
    data: refusedValues(
      refusedTags(empty),
      empty.map(({ input, value }) => {
        const others = kept(input);
        return others.length > 0
          ? `Keep ${input.key}: ${quotedArray(others)}, without "${value}".`
          : `Omit ${input.key}, or pass a value such as ${input.key}: "${input.example}".`;
      }),
    ),
  };
}

/** A tag value that is not one tag, with what it asks for instead. */
type OperatorTag = GivenTag & { operators: TagOperators };

/**
 * The calls that do what the refused values of one input ask, one sentence each, with the values its
 * array holds besides (`kept`) still required and those the call already leaves out (`excluded`)
 * still left out. Only allergens and traces can be left out, only a filter marked `allOf` requires
 * several tags, and no tag input matches any one of several, so where nothing does the job the
 * sentence says so.
 */
function operatorSteps(
  { key, label, example, allOf, excludeWith }: TagInput,
  operators: readonly TagOperators[],
  kept: readonly string[],
  excluded: readonly string[],
): string[] {
  const include = operators.flatMap((operator) => operator.include);
  const exclude = operators.flatMap((operator) => operator.exclude);
  const steps: string[] = [];
  if (exclude.length > 0) {
    steps.push(
      excludeWith
        ? `Leave products out with ${excludeWith}: ${quotedArray([...new Set([...excluded, ...exclude])].slice(0, EXCLUSION_MAX))}.`
        : `No input leaves products out by ${label}; only exclude_allergens and exclude_traces leave any out.`,
    );
  }
  const [first, ...rest] = include;
  /** The value that requires `tags` along with the kept ones: an array once there is one to keep. */
  const requiring = (...tags: string[]) =>
    kept.length > 0 ? quotedArray([...new Set([...kept, ...tags])]) : `"${tags[0]}"`;
  if (first === undefined) {
    if (kept.length > 0) {
      steps.push(`Keep ${key}: ${requiring()} for the tag to select.`);
    } else if (!excludeWith || exclude.length === 0) {
      steps.push(`Omit ${key}, or pass the tag to select, such as ${key}: "${example}".`);
    }
  } else if (rest.length === 0) {
    steps.push(`Keep ${key}: ${requiring(first)} for the tag to select.`);
  } else if (operators.some(({ anyOf }) => anyOf)) {
    steps.push(
      `No input matches any one of several tags. Search once per tag, starting with ${key}: ${requiring(first)}.`,
    );
  } else if (allOf) {
    const all = [...new Set([...kept, ...include])];
    const size = all.length > ALL_OF_MAX ? ` of up to ${ALL_OF_MAX}` : '';
    steps.push(
      `Require several tags with an array${size}, ${key}: ${quotedArray(all.slice(0, ALL_OF_MAX))}.`,
    );
  } else {
    steps.push(
      `${key} takes one tag and no input requires several. Search by one of them, such as ${key}: "${first}", and check the rest on each product with off_get_product.`,
    );
  }
  return steps;
}

/** The refusal of tag values that are not one tag each (`readTagOperators`), worded per input. */
function tagOperatorRefusal(
  tags: readonly OperatorTag[],
  kept: (input: TagInput) => string[],
  excluded: (input: TagInput) => string[],
): {
  message: string;
  data: Record<string, unknown>;
} {
  const listed = tags.map(({ input, value }) => `${input.key} "${value}" is not one tag`);
  // A value that only leaves one tag out is the one kind that is not a list.
  const lists = tags.some(
    ({ operators: { include, exclude } }) => include.length > 0 || exclude.length !== 1,
  );
  const reasons = [
    'a value selects the products carrying the tag it names',
    ...(tags.some(({ operators }) => operators.exclude.length > 0)
      ? ['a mark such as "-" in front does not leave them out']
      : []),
    ...(lists ? ['a comma or vertical bar does not separate tags'] : []),
  ];
  const last = reasons.pop();
  return {
    message: `${listed.join('; ')}: ${reasons.join(', ')}, and ${last}.`,
    data: refusedValues(
      refusedTags(tags),
      [...Map.groupBy(tags, ({ input }) => input)].flatMap(([input, refused]) =>
        operatorSteps(
          input,
          refused.map(({ operators }) => operators),
          kept(input),
          excluded(input),
        ),
      ),
    ),
  };
}

/**
 * The caveat every response carrying an exclusion gets. Open Food Facts cannot tell a product free
 * of an allergen from one whose allergens were never entered, and an exclusion passes both — on
 * a tag-only chocolate search, most of the products passing a nuts exclusion had no allergen data
 * at all — so the caller is told what an excluded result does not establish, and that
 * `ingredients_entered` drops the products with no ingredient list. With that filter the products
 * left all have a list, which still leaves two gaps: the allergen tags computed from it can miss an
 * allergen the list names under a word Open Food Facts did not tag, and "may contain" traces are
 * entered apart from it. So the note names those gaps and the ingredient text to read instead.
 */
function exclusionCoverageNote(
  exclusions: readonly AppliedExclusion[],
  ingredientsEntered: boolean,
): string | undefined {
  const applied = EXCLUSION_FILTERS.filter(({ key }) => exclusions.some((e) => e.key === key));
  if (applied.length === 0) return;
  const kinds = applied.map(({ kind }) => kind);
  const excluded = kinds.map((kind) => `${kind}s`).join(' and ');
  const fields = new Intl.ListFormat('en').format([
    'ingredients_text',
    ...applied.map(({ field }) => field),
  ]);
  if (ingredientsEntered) {
    return `ingredients_entered kept only products with an ingredient list entered, but that list can still name an allergen under a word Open Food Facts did not tag, and "may contain" trace data is entered apart from it, so a result here is not confirmed free of the excluded ${excluded}. Check each product's ${fields} with off_get_product before relying on it.`;
  }
  return `An exclusion also passes every product with no ${kinds.join(' or ')} data entered, which Open Food Facts cannot tell apart from a product free of the excluded ${excluded}, so a result here is not confirmed free of them. Check each product's ${fields} with off_get_product before relying on it. Setting ingredients_entered to true drops the products with no ingredient list entered.`;
}

/**
 * The filters a ready mirror serves only once a full reload at a later record version has indexed
 * what they match, and what that reload indexes, in a refusal's words. Until then rows built
 * earlier lack it, so a search carrying the filter reads as with no mirror.
 */
const RELOAD_GATED_FILTERS = {
  origins_tag: 'ingredient origins',
  store: 'store names',
  packager_code: 'packager codes',
  ecoscore_grade: 'Green-Score',
  ingredients_entered: 'which records have an ingredient list entered',
} as const;

/**
 * The refusal of a tag-only page past `TAG_SEARCH_MAX_PAGE` that a ready mirror would serve but
 * for `unindexed`, the filters whose reload has not completed: the search reads live, where that
 * page is refused. It names each filter and the reload that lifts the bound.
 */
function reloadPageRefusal(
  page: number,
  pageSize: number,
  unindexed: readonly (keyof typeof RELOAD_GATED_FILTERS)[],
): { message: string; data: Record<string, unknown> } {
  const indexed = new Intl.ListFormat('en').format(
    unindexed.map((field) => RELOAD_GATED_FILTERS[field]),
  );
  const carrying = new Intl.ListFormat('en', { type: 'disjunction' }).format(unindexed);
  const without = new Intl.ListFormat('en').format(unindexed);
  return {
    message: `A search by tag filters alone is served through page ${TAG_SEARCH_MAX_PAGE} only when it reads the live database, and page ${page} was requested: this server's local copy of the export serves a search carrying ${carrying} only once a full reload has indexed ${indexed}, and that reload has not completed.`,
    data: {
      page,
      page_size: pageSize,
      max_page: TAG_SEARCH_MAX_PAGE,
      recovery: {
        hint: `Request page ${TAG_SEARCH_MAX_PAGE} or lower — at page_size ${pageSize} that reaches the first ${TAG_SEARCH_MAX_PAGE * pageSize} matches — or retry once this server's local copy of the export completes the full reload that indexes ${indexed}. Without ${without}, the copy serves pages past ${TAG_SEARCH_MAX_PAGE} of a search whose every value it confirms.`,
      },
    },
  };
}

/** The disclosure for matches left off a page, shared by the notice and the text surface. */
function omittedSentence(count: number): string {
  return count === 1
    ? '1 match on this page was left off: Open Food Facts stores it under a code it cannot serve, so off_get_product could not look it up either.'
    : `${count} matches on this page were left off: Open Food Facts stores them under codes it cannot serve, so off_get_product could not look them up either.`;
}

/**
 * What to do after a page every match left, shared by the notice and the text surface. `reachable`
 * is the deepest page the search can request, so a page named here is one the window serves. An
 * unservable code is no reason to change the search, so nothing here suggests narrowing it.
 */
function emptyPageNextStep(page: number, reachable: number): string {
  return page < reachable
    ? `Request page ${page + 1} for further matches.`
    : 'No further page of matches can be requested.';
}

/** A tag value nothing confirmed, as the taxonomy service returns it. */
type UnconfirmedTag = Extract<CanonicalTag, { resolution: 'normalized' }>;

/**
 * How a brand is matched, in the empty-result notice's words: it has no vocabulary to confirm it,
 * so it goes under its keys (`brandKeys`), any of which matches, and never under part of a name.
 */
const BRAND_KEY_REASON =
  'under its slug, and under every other name of its Open Food Facts brand entry, any of which matches, never as part of a name';
const BRAND_MATCH_REASON = `as given, ${BRAND_KEY_REASON}`;

/**
 * Where the rest of a result window is when `pageSize` does not divide it: its last whole page ends
 * short of the window, and the largest smaller size that does divide it reaches those results. Empty
 * when the pages at `pageSize` reach the window's end, or the last of `total` matches.
 */
function windowTail(pageSize: number, window: number, total = window): string {
  const reached = Math.floor(window / pageSize) * pageSize;
  const last = Math.min(window, total);
  if (last <= reached) return '';
  let size = pageSize;
  while (window % size !== 0) size -= 1;
  const from = Math.floor(reached / size) + 1;
  const to = Math.ceil(last / size);
  const results = last === reached + 1 ? `Result ${last} is` : `Results ${reached + 1}–${last} are`;
  return `${results} on ${from === to ? `page ${from}` : `pages ${from} to ${to}`} at page_size ${size}.`;
}

/**
 * What a response says of a brand with a mark such as "-" in front of its name. Brands are stored
 * that way ("-PLOSION"), so the value is searched as the brand, where a caller may have meant every
 * other one. Empty for any other brand, "-196" and "-" included.
 */
function readAsBrandNote(brand: string | undefined): string {
  return brand !== undefined && readTagOperators(brand)?.exclude.some(namesTag)
    ? `brands_tag "${brand}" was read as a brand's name: a mark such as "-" leaves no brand out, and no input does.`
    : '';
}

/**
 * What the empty-result notice says of a tag value with a comma or `|` between two names that
 * nothing confirmed: it was read as one tag, and, where the input takes an array, the array that
 * requires each name along with the input's other values (`all`). A comma between two digits is a
 * decimal one ("Kefir 3,2%"). Empty for any other value. Led by a space, as a sentence the echo
 * appends.
 */
function readAsOneNote({ key, given, sent }: AppliedTagFilter, all: readonly string[]): string {
  const names = given
    .split(/\||(?<!\d),|,(?!\d)/)
    .map((name) => name.trim())
    .filter(namesTag);
  if (names.length < 2) return '';
  const filter: TagInput =
    TAG_FILTERS.find((tagFilter) => tagFilter.key === key) ?? ADDITIVE_FILTER;
  const read =
    key === 'brands_tag' ? 'one brand' : `one tag, ${sent.map((id) => `"${id}"`).join(' or ')}`;
  const instead = filter.allOf
    ? `. To require several, pass an array: ${key}: ${quotedArray(all.flatMap((value) => (value === given ? names : [value])).slice(0, ALL_OF_MAX))}.`
    : `, and ${key} takes one.`;
  return ` ${key} "${given}" was read as ${read}: a comma or vertical bar does not separate values${instead}`;
}

/**
 * Why an unconfirmed tag value was sent as it was, in the empty-result notice's words. A failed
 * lookup is worded by its cause, with the wait when one is known: only an unavailable vocabulary is
 * blamed on the vocabulary.
 */
function unconfirmedTagReason(canonical: UnconfirmedTag): string {
  if (canonical.reason === 'no_match') return 'no matching Open Food Facts tag was found';
  switch (canonical.cause) {
    case 'budget_spent':
      return `this server's own per-minute taxonomy budget was spent, so it went unchecked; a lookup slot frees in about ${canonical.retryAfter} s`;
    case 'rate_limited':
      return `Open Food Facts was rate-limiting this server's taxonomy lookups, so it went unchecked${canonical.retryAfter === undefined ? '' : `; it asked for a wait of ${canonical.retryAfter} s`}`;
    case 'unavailable':
      return 'the tag vocabulary could not be reached or gave no usable answer, so it went unchecked';
    default: {
      const unhandled: never = canonical;
      throw new Error(`Unhandled lookup failure: ${JSON.stringify(unhandled)}`);
    }
  }
}

/**
 * Why an exclusion value was refused, in the refusal message's words. Like
 * `unconfirmedTagReason`, a failed lookup is worded by its cause and names its wait.
 */
function refusedExclusion(field: string, value: string, canonical: UnconfirmedTag): string {
  if (canonical.reason !== 'lookup_failed') {
    return `${field} "${value}" is not an allergen tag ID or name the Open Food Facts vocabulary confirms`;
  }
  switch (canonical.cause) {
    case 'budget_spent':
      return `${field} "${value}" could not be checked, because this server's own per-minute taxonomy budget is spent, so no lookup was sent; a slot frees in about ${canonical.retryAfter} s`;
    case 'rate_limited':
      return `${field} "${value}" could not be checked, because Open Food Facts is rate-limiting this server's taxonomy lookups (HTTP 429)${canonical.retryAfter === undefined ? '' : ` and asked for a wait of ${canonical.retryAfter} s`}`;
    case 'unavailable':
      return `${field} "${value}" could not be checked, because the allergen vocabulary could not be reached or gave no usable answer`;
    default: {
      const unhandled: never = canonical;
      throw new Error(`Unhandled lookup failure: ${JSON.stringify(unhandled)}`);
    }
  }
}

/** Each lookup-failure cause as the retry hint of an exclusion refusal names it. */
const EXCLUSION_LOOKUP_FAILURES = {
  budget_spent: "this server's own per-minute taxonomy budget is spent and no lookup was sent",
  rate_limited: "Open Food Facts is rate-limiting this server's taxonomy lookups",
  unavailable: 'the allergen vocabulary could not be reached or gave no usable answer',
} as const satisfies Record<LookupFailure['cause'], string>;

/**
 * The longest wait the failed lookups named: a spent budget always names one, a 429 when Open Food
 * Facts sent it.
 */
function longestWait(failures: readonly LookupFailure[]): number | undefined {
  const waits = failures.flatMap((failure) =>
    failure.cause !== 'unavailable' && failure.retryAfter !== undefined ? [failure.retryAfter] : [],
  );
  return waits.length > 0 ? Math.max(...waits) : undefined;
}

/** A tag value that kept a search off the ready mirror, with what the taxonomy service said of it. */
type UnconfirmedValue = { field: string; value: string; canonical: UnconfirmedTag };

/**
 * The recovery of a tag-only page past `TAG_SEARCH_MAX_PAGE` that only the live database could
 * serve, which serves none: the pages it does serve, at `pageSize`, out of `total` matches when
 * known, a total that runs past every one of them.
 */
function livePagesHint(pageSize: number, total?: number): string {
  const reach = TAG_SEARCH_MAX_PAGE * pageSize;
  const reached =
    total === undefined
      ? `the first ${reach} matches`
      : `the first ${reach} of the ${total} matches`;
  return `Request page ${TAG_SEARCH_MAX_PAGE} or lower — at page_size ${pageSize} that reaches ${reached} — or narrow the filters or change sort_by to bring the products you need forward.`;
}

/**
 * The refusal of a tag-only page past `TAG_SEARCH_MAX_PAGE` that the ready mirror could not take
 * because a value went unconfirmed, so the search would read live, where that page is refused.
 * Like the exclusion refusal, it names each value and why, and `offMirrorBrand`, a brand the
 * mirror cannot match, beside them. It is retryable, with the longest wait known, when every value
 * went unconfirmed only because its lookup failed and no brand keeps the search off the mirror: the
 * same call is then served from the mirror once the lookup succeeds. Otherwise the hint goes by
 * each value's reason: one no tag matches has no canonical ID to replace it, so it is to be
 * corrected or dropped, and one whose lookup failed is retried.
 */
function unconfirmedPageRefusal(
  page: number,
  pageSize: number,
  unconfirmed: readonly UnconfirmedValue[],
  offMirrorBrand: OffMirrorBrand | undefined,
): { message: string; data: Record<string, unknown> } {
  const failed = unconfirmed.flatMap(({ canonical }) =>
    canonical.reason === 'lookup_failed' ? [canonical] : [],
  );
  const retryable = offMirrorBrand === undefined && failed.length === unconfirmed.length;
  const wait = longestWait(failed);
  const retryAfter = retryable ? wait : undefined;
  const values = unconfirmed.length === 1 ? 'the value' : 'the values';
  /** The values as `field "value"`, joined as a list of `type`. */
  const named = (entries: readonly UnconfirmedValue[], type: 'conjunction' | 'disjunction') =>
    new Intl.ListFormat('en', { type }).format(
      entries.map(({ field, value }) => `${field} "${value}"`),
    );
  const unmatched = unconfirmed.filter(({ canonical }) => canonical.reason !== 'lookup_failed');
  const unchecked = unconfirmed.filter(({ canonical }) => canonical.reason === 'lookup_failed');
  const retryUnchecked =
    unchecked.length === 0
      ? ''
      : `, and retry ${wait === undefined ? 'shortly' : `after ${wait} s`} once ${named(unchecked, 'conjunction')} can be confirmed,`;
  const listed = [
    ...unconfirmed.map(
      ({ field, value, canonical }) =>
        `${field} "${value}" went unconfirmed (${unconfirmedTagReason(canonical)})`,
    ),
    ...(offMirrorBrand === undefined ? [] : [offMirrorBrandReason(offMirrorBrand)]),
  ].join('; ');
  const hint = retryable
    ? `${retryAfter === undefined ? 'Retry shortly' : `Retry after ${retryAfter} s`} — once ${values} can be confirmed, this server's local copy of the export serves page ${page}. Request page ${TAG_SEARCH_MAX_PAGE} or lower to try the live database now. HTTP 503 sends that search to the text index.`
    : offMirrorBrand === undefined
      ? `No Open Food Facts tag matches ${named(unmatched, 'disjunction')}: correct or drop ${unmatched.length === 1 ? 'it' : 'them'}${retryUnchecked} so this server's local copy of the export can serve page ${page}, or request page ${TAG_SEARCH_MAX_PAGE} or lower — at page_size ${pageSize} that reaches the first ${TAG_SEARCH_MAX_PAGE * pageSize} matches.`
      : offMirrorBrand.reason === 'not_held'
        ? livePagesHint(pageSize)
        : `${livePagesHint(pageSize)} ${BRAND_RELOAD_HINT}`;
  return {
    message: `A search by tag filters alone is served through page ${TAG_SEARCH_MAX_PAGE} only when it reads the live database, and page ${page} was requested: this server's local copy of the export serves deeper pages only when it confirms every value, and ${listed}.`,
    data: {
      page,
      page_size: pageSize,
      max_page: TAG_SEARCH_MAX_PAGE,
      unconfirmed: [
        ...unconfirmed.map(({ field, value, canonical }) => ({
          field,
          value,
          reason: canonical.reason,
          ...(canonical.reason === 'lookup_failed' && { cause: canonical.cause }),
        })),
        ...(offMirrorBrand === undefined
          ? []
          : [{ field: 'brands_tag', value: offMirrorBrand.value, reason: offMirrorBrand.reason }]),
      ],
      retryable,
      ...(retryAfter !== undefined && { retryAfter }),
      recovery: { hint },
    },
  };
}

/**
 * The refusal of a tag-only page past `TAG_SEARCH_MAX_PAGE` whose only value the ready mirror
 * cannot match is a brand (`OffMirrorBrand`): the search reads live, where that page is refused,
 * and the live count read says how many products it would match there, `liveTotal`, which reaches
 * into the page and so past every page the live database serves.
 */
function offMirrorBrandPageRefusal(
  page: number,
  pageSize: number,
  brand: OffMirrorBrand,
  liveTotal: number,
): { message: string; data: Record<string, unknown> } {
  const why =
    brand.reason === 'not_held'
      ? `holds no product under brands_tag "${brand.value}", in any of its spellings or Open Food Facts synonyms`
      : `matches brands_tag "${brand.value}" only once a full reload of it has keyed every brand, and that reload has not completed`;
  const hint = livePagesHint(pageSize, liveTotal);
  return {
    message: `A search by tag filters alone is served through page ${TAG_SEARCH_MAX_PAGE} only when it reads the live database, and page ${page} was requested: this server's local copy of the export ${why}, so the search reads the live database, where it matches ${liveTotal} products.`,
    data: {
      page,
      page_size: pageSize,
      max_page: TAG_SEARCH_MAX_PAGE,
      brand: brand.value,
      live_total: liveTotal,
      retryable: false,
      recovery: { hint: brand.reason === 'not_held' ? hint : `${hint} ${BRAND_RELOAD_HINT}` },
    },
  };
}

/** The retry hint of an exclusion refusal whose every value failed only because nothing was reached. */
const UNAVAILABLE_EXCLUSION_HINT =
  'Retry shortly — the allergen vocabulary could not be reached or gave no usable answer, so the value went unconfirmed. The canonical IDs of the 14 major allergens, such as "en:nuts" or "en:milk", are confirmed without it.';

/**
 * Whether a search takes the text route: it carries `query`, `nutrient_filters`, `ingredients_tag`,
 * `facets` or `facet_filter`, which the tag path cannot serve. A blank `query` or an empty list is as good as
 * absent. The service answers such a search from the mirror when the store can (`source`
 * "off_mirror", never one carrying `ingredients_tag`, `facets` or `facet_filter`), and from the text index
 * otherwise.
 *
 * Everything that turns on the route reads this one rule: the `page_size` cap, the input's refusal
 * of a size past it, the handler's routing, and where the re-run `nutrientRoute` prints is
 * answered. That re-run is printed only after the text index answered, and dropping
 * `nutrient_filters` changes nothing else the service routes a text search by (the query, the
 * facets, the tag values and their confirmation, the store), so a re-run that takes the text route
 * is answered by the text index too, and where that route says the re-run is answered is where
 * this server answers it.
 */
function takesTextRoute(search: {
  query?: string | undefined;
  nutrient_filters?: readonly unknown[] | undefined;
  ingredients_tag?: string | readonly string[] | undefined;
  facets?: readonly unknown[] | undefined;
  facet_filter?: SearchParams['facet_filter'];
}): boolean {
  return (
    Boolean(search.query?.trim()) ||
    Boolean(search.nutrient_filters?.length) ||
    tagValues(search.ingredients_tag).length > 0 ||
    Boolean(search.facets?.length || search.facet_filter)
  );
}

/**
 * The freshness note's route sentence on a search carrying nutrient constraints, which only the
 * text index applies. An empty answer to one leaves it out: its notice names the route past the
 * index (`nutrientRoute`).
 */
const NUTRIENT_INDEX_NOTE =
  'Nutrient constraints are served only by this index, so no form of this search reads the live database.';

/**
 * Where the re-run `nutrientRoute` prints, the search without its nutrient constraints, is
 * answered (`takesTextRoute`): still the text index, with `past` the sentence naming what
 * reaches beyond it (`liveDatabaseRoute`'s note); the tag path, which reads the live database or
 * the mirror once `facets`, when the search carries it, is dropped beside them; or nowhere, when
 * the constraints were the search's only filter and the re-run would be refused as no_filters.
 */
type NutrientRerun =
  | { served: 'text_index'; past: string }
  | { served: 'tag_path'; without: 'nutrient_filters' | 'nutrient_filters and facets' }
  | { served: 'no_filters' };

/**
 * A constraint as a check on the off_compare_products column holding its nutrient, the key
 * `indexedNutrientKey` gives it. Sodium is checked on its own column, never on salt converted from
 * it: a record can store the two in disagreement (0009800800049 holds 0.25 g of sodium beside
 * 1.127 g of salt, live 2026-12-14), and the search compared the stored sodium.
 */
function compareCheck({ nutrient, operator, value }: NutrientFilter): string {
  return `${indexedNutrientKey(nutrient)} ${NUTRIENT_OPERATOR_SYMBOLS[operator]} ${value}`;
}

/** Where a search by tag filters alone is read, as the nutrient route names it. */
const TAG_PATH_SOURCES =
  "the live database, this server's local copy of the export, or the text index after HTTP 503";
const TAG_PATH_READ = `${TAG_PATH_SOURCES} (check source, mirror_as_of and text_index_snapshot)`;

/**
 * The cause of an empty text-index answer to a search carrying nutrient constraints, and the route
 * past it. The cause is coverage more than lag: many index entries carry no value for a nutrient
 * the record holds, and a constraint never reaches one without it. The route runs the search
 * without the constraints, wherever `rerun` says that is answered, and checks up to
 * `COMPARE_BARCODE_CAP` of its barcodes per off_compare_products call against them (`compareCheck`); a
 * search whose only filter was the constraints first gains tag filters, so its re-run is never one
 * refused as no_filters. A row with no as-sold figure is unknown, never a pass or a fail, since a
 * missing value is one not yet entered.
 */
function nutrientRoute(filters: readonly NutrientFilter[], rerun: NutrientRerun): string {
  const nutrients = new Intl.ListFormat('en', { type: 'disjunction' }).format([
    ...new Set(filters.map(({ nutrient }) => nutrient)),
  ]);
  const checks = new Intl.ListFormat('en').format(filters.map(compareCheck));
  const compare = `pass up to ${COMPARE_BARCODE_CAP} of its barcodes per call to off_compare_products`;
  let route: string;
  switch (rerun.served) {
    case 'tag_path':
      route = `Re-run this search without ${rerun.without}, which reads ${TAG_PATH_READ}, ${compare}, and keep the rows meeting ${checks}.`;
      break;
    case 'text_index':
      route = `Re-run this search without nutrient_filters, ${compare}, and keep the rows meeting ${checks}. That re-run is answered by this index too, so its candidates still come from it. ${rerun.past}`;
      break;
    case 'no_filters':
      route = `First add tag filters that describe the products, such as categories_tag or countries_tag (off_browse_taxonomy resolves them), and search by those alone, which reads ${TAG_PATH_READ}; then ${compare} and keep the rows meeting ${checks}.`;
      break;
    default: {
      const unhandled: never = rerun;
      throw new Error(`Unhandled re-run: ${JSON.stringify(unhandled)}`);
    }
  }
  return `The usual cause is the index's coverage, not its lag: many text-index entries carry no value for ${nutrients}, even where the record off_get_product reads has one, and a constraint never reaches an entry without its nutrient. ${route} A row with no as-sold figure for a constrained nutrient (a prepared figure does not count) is unknown, and neither meets nor fails that bound.`;
}

/**
 * What still reaches the live database from a search the text index answered for its `query`,
 * `ingredients_tag`, `facets` or `facet_filter`: drop each of those it carries and keep any
 * filters the tag path applies. Returned as
 * the two phrasings the freshness note and the empty-result notice use. Nutrient constraints have
 * no such route (`NUTRIENT_INDEX_NOTE`); `nutrientRoute` is the way past an empty answer to a
 * search carrying them.
 */
function liveDatabaseRoute(search: {
  facets: boolean;
  exactTag: boolean;
  ingredients: boolean;
  query: boolean;
  tagPathFilters: boolean;
}): { note: string; advice: string } {
  const listed = (names: readonly (string | false)[]) =>
    new Intl.ListFormat('en').format(names.filter((name) => name !== false));
  const ingredients = search.ingredients && 'ingredients_tag';
  const facets = search.facets && 'facets';
  const exactTag = search.exactTag && 'facet_filter';
  const drop = listed([ingredients, search.query && 'query', facets, exactTag]);
  const lead =
    ingredients || facets || exactTag
      ? `This server answers ${listed([ingredients, facets, exactTag])} only from this index. `
      : '';
  if (search.tagPathFilters) {
    return {
      note: `${lead}The same tag filters without ${drop} read ${TAG_PATH_READ}.`,
      advice: `re-run the same tag filters without ${drop} to read ${TAG_PATH_SOURCES}`,
    };
  }
  return {
    note: `${lead}A search by tag filters alone, without ${drop}, reads ${TAG_PATH_READ}.`,
    advice: `a search without ${drop} reads ${TAG_PATH_SOURCES}, so try expressing the product as tag filters instead (off_browse_taxonomy resolves them)`,
  };
}

/**
 * The freshness disclosure of a search the mirror answered, citing its as-of time where a live
 * tag-only answer reads the live database. Its filters matched the values stored with each record,
 * so a computed one (a grade, an allergen, an additive, an ingredient-analysis tag) is matched as
 * the note bounds it. The mirror orders `popularity_key` (the default) and `unique_scans_n` by the
 * values stored with each record, while the live search ranks both by its own current scan counts,
 * so those orders can differ page for page; scan counts also move without an edit, so the stored
 * ones are no newer than the record's last edit or the last full reload. The timestamps sort alike.
 *
 * A search the mirror answered for its `query` or `nutrient_filters` says what the text index
 * would have done differently: the query's words matched the names the copy indexes, and the
 * nutrient bounds the record's stored values, each row's `indexed_nutriments`; and, where the text
 * index matches `ecoscore_grade` against the world grade each row shows, the copy matches the
 * France grade, as a live tag-only search does.
 */
function mirrorSnapshotNote(
  mirrorAsOf: string,
  search: {
    sortBy: SearchParams['sort_by'];
    query: boolean;
    nutrientFilters: readonly NutrientFilter[];
    greenScore: boolean;
  },
): string {
  const { sortBy, query, nutrientFilters } = search;
  const scanSort = sortBy ?? 'popularity_key';
  const order =
    scanSort === 'popularity_key' || scanSort === 'unique_scans_n'
      ? ` ${sortBy === undefined ? 'The default order follows' : 'The order follows'} each record's stored ${scanSort}, which can differ page for page from a live search, where Open Food Facts orders it by its current scan counts.`
      : '';
  const words = query
    ? ' The mirror checked the query against the product and generic names stored with each record, in its main language and each language the text index analyzes.'
    : '';
  const nutrients =
    nutrientFilters.length > 0
      ? ` The nutrient constraints (${constraintEcho(nutrientFilters)}) were compared as given against each record's stored values, shown on each row as indexed_nutriments; a product storing no value for a constrained nutrient is not matched.`
      : '';
  const greenScore =
    search.greenScore && (query || nutrientFilters.length > 0)
      ? ' ecoscore_grade matched the Green-Score Open Food Facts files for France, as a live tag-only search does, while each row shows the world grade, so a row can show a different letter.'
      : '';
  return `${mirrorCopyNote('These results come', mirrorAsOf, 'a product contributed or edited since then is missing or shown as it was')} The filters matched the values stored with each record, computed ones included.${words}${nutrients}${greenScore}${order}`;
}

/** The unit an indexed nutrient value is in: energy in kcal, everything else in grams. */
function indexedUnit(key: string): 'kcal' | 'g' {
  return key === 'energy_kcal_100g' ? 'kcal' : 'g';
}

/**
 * One optional number per filterable nutrient, under the key `off_get_product` uses for it, so a
 * row's value and the product's current value line up by name.
 */
const INDEXED_NUTRIMENTS_SHAPE = Object.fromEntries(
  NUTRIENT_FIELDS.map((nutrient) => {
    const key = indexedNutrientKey(nutrient);
    const label = nutrient === 'energy-kcal' ? 'Energy' : nutrient.replace(/-/g, ' ');
    return [
      key,
      z
        .number()
        .optional()
        .describe(
          `${label[0]?.toUpperCase()}${label.slice(1)} in ${indexedUnit(key) === 'g' ? 'grams' : 'kcal'}.`,
        ),
    ];
  }),
) as Record<IndexedNutrientKey, z.ZodOptional<z.ZodNumber>>;

/** The constraints as the caller wrote them, for echoing: `sugars < 8, proteins >= 5`. */
function constraintEcho(filters: readonly NutrientFilter[]): string {
  return filters
    .map(
      ({ nutrient, operator, value }) =>
        `${nutrient} ${NUTRIENT_OPERATOR_SYMBOLS[operator]} ${value}`,
    )
    .join(', ');
}

/**
 * Freshness disclosure of a response the text backend answered while the service holds no date
 * for the index: its probe failed, timed out, or was skipped to spare the text-search budget. No date is
 * ever written here — the index moves whenever Open Food Facts reloads it, so a literal would be a
 * claim nothing re-checks. With a probed date, `textIndexSnapshotNote` names it instead.
 */
const TEXT_INDEX_SNAPSHOT_NOTE =
  'These results come from the text-search index, a snapshot that lags the live Open Food Facts database, so a recently contributed product can be missing from them.';

/**
 * The opening of `text_index_snapshot`: dated by `asOf`, the newest edit the index holds, which
 * also tells a caller that an edit made since is matched and shown as it was then, or
 * `TEXT_INDEX_SNAPSHOT_NOTE` when the service holds no date.
 */
function textIndexSnapshotNote(asOf: string | undefined): string {
  return asOf === undefined
    ? TEXT_INDEX_SNAPSHOT_NOTE
    : `These results come from the text-search index, whose newest record is dated ${asOf}, so a product contributed since is missing from them and one edited since is matched and shown as it was then.`;
}

export const offSearchProductsTool = tool('off_search_products', {
  title: 'Search Food Products',
  description:
    'Search Open Food Facts by full-text query, structured tag filters, or both. Withdrawn products remain readable by barcode. Searches leave them out, except on the text index when a standalone symbol or optional words would lose their meaning. Returns a summary list — barcodes, product names, brands, quantity (which tells pack sizes apart), Nutri-Score, NOVA group, Green-Score, categories, data completeness, and when each record was last modified and created — for triage, not full label data; use off_get_product on the barcodes for details. A text query and tag filters combine: query words target the product name or generic name, and every filter provided must hold (query "dark chocolate" with labels_tag "en:organic" and countries_tag "en:france" returns organic chocolate sold in France). A stop word such as "soy" can narrow a search by itself but may be optional alongside a filter or another word. The query searches names only, so express a category, label, or brand as categories_tag, labels_tag, or brands_tag rather than as query words. nutrient_filters set thresholds per 100 g, or per 100 ml for liquids (sugars below 8 g), each row then carrying the values compared, and on the text index a threshold reaches only products whose entry carries that nutrient. ingredients_tag requires canonical ingredient IDs among those parsed from the label. Both combine the same way, and each grade filter takes one grade or an array matching any. Tag filter values are canonical tag IDs (e.g. "en:organic") — resolve human terms with off_browse_taxonomy; a case variant, synonym, or singular Open Food Facts recognizes is resolved, anything else matched exactly. exclude_allergens and exclude_traces pass a product with no allergen or trace data entered, so confirm a candidate with off_get_product before relying on it. Allergen and trace filters return both lists where recorded. facets counts grades and leading tags over the whole result set. facet_filter selects a stored tag verbatim. At least one search parameter is required. A search carrying query, nutrient_filters, ingredients_tag, facets, or facet_filter is answered by the text index, a snapshot that lags the live database and whose newest record text_index_as_of dates, while a tag-only search reads the live database unless it returns HTTP 503, when the text index answers and text_index_snapshot reports the switch. Where this server keeps a local copy of the Open Food Facts export, it serves from that copy a tag-only search, and a query or nutrient_filters search whose every tag value it confirms (not one carrying ingredients_tag, facets or facet_filter, nor a query in Chinese, Japanese, or Thai script, of stop words alone, or with an ambiguous joined word); source and mirror_as_of then report it. Result counts reflect contributed products, not every product on the market. Data under ODbL 1.0 — cite Open Food Facts in downstream use.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  inputAliases: { limit: 'page_size' },

  input: z
    .object({
      query: z
        .string()
        .optional()
        .describe(
          `Words to find in the product name or generic name, in the product's main language or any of the major languages the text index analyzes, so a product named only in French is found by its French name. Categories, labels, brand, ingredients, and quantity are not searched, so express a category, label, or brand as categories_tag, labels_tag, or brands_tag (off_browse_taxonomy resolves category and label IDs). Punctuation separates words — except an underscore, an apostrophe or period inside a word, and a decimal comma inside a number — so each part of "milk-chocolate" must match, while "l'eau" and "1,5" stay one word. A word on a stop list in any language searched (Spanish "soy", English "with" or "the") can narrow results alone but may be optional alongside a filter or another word. When every word is a stop word in such a search, notice names the words. Facets and sort_by add no filter. At most ${MAX_QUERY_WORDS} words, counted as runs of letters and digits, so each part of a hyphenated word counts. Example: "dark chocolate 70%". Supplying it routes the search to the text index, a snapshot that lags the live Open Food Facts database and whose newest record text_index_as_of dates, or to this server's local copy of the export where it keeps one and confirms every tag value (source says which); a query in Chinese, Japanese, or Thai script, of stop words alone, or with an ambiguous joined word stays on the text index.`,
        ),
      categories_tag: z
        .string()
        .optional()
        .describe(
          'Canonical category tag ID. Example: "en:breakfast-cereals", "en:cheeses". Use off_browse_taxonomy with facet="categories" to discover valid values.',
        ),
      brands_tag: z
        .string()
        .optional()
        .describe(
          'Brand name as printed, or its slug (lowercased, hyphenated). Example: "nutella", "kellogg-s". A brand is matched as a whole name: as given, under its slug — lowercased, common Latin accents dropped, punctuation and spaces hyphenated ("Ben & Jerry\'s" → "ben-jerry-s", "Nestlé" → "nestle"), the form older Open Food Facts records store it under — and under the slugs of its other Open Food Facts names. "7-Up", "7up", and "Seven Up" share those slugs. The live search and text index also try common capitalization and apostrophe variants. Keep internal capitals such as "McCain" as printed to reach that spelling. A partial or misspelled brand matches nothing rather than falling back to a near match. Query words reach product names only, so a brand is matched through this filter, never through query.',
        ),
      labels_tag: allOfTagInput(
        'One canonical label tag ID.',
        'Up to 10 canonical label tag IDs, all of which must apply.',
      )
        .optional()
        .describe(
          'Canonical label/certification tag ID, or an array of up to 10 that must all apply. Example: "en:organic", or ["en:organic", "en:fair-trade"] for products carrying both. Use off_browse_taxonomy with facet="labels".',
        ),
      store: z
        .string()
        .optional()
        .describe(
          'One store name, e.g. "Lidl". Undated contributor reports do not establish current stock. Live searches also try its slug ("Trader Joe\'s" → "trader-joe-s") and common capitalization and apostrophe variants. The local copy serves store only after a full reload, and matches by slug, which can include additional spellings.',
        ),
      packager_code: z
        .string()
        .optional()
        .describe(
          'One printed establishment mark or emb_codes_tags value, e.g. "FR 38.409.001 CE" or "emb-38409b". Matches any recorded code. A match alone does not establish recall status. The local copy requires a full reload.',
        ),
      origins_tag: allOfTagInput(
        'One canonical origin tag ID.',
        'Up to 10 origin IDs, all required.',
      )
        .optional()
        .describe(
          'Where the ingredients come from. Supply one canonical ID or up to 10 that must all appear, e.g. ["en:italy", "en:spain"]. Products with no origin entered cannot match. Resolve places with off_browse_taxonomy facet="origins". Use countries_tag for where a product is sold.',
        ),
      allergens_tag: z
        .string()
        .optional()
        .describe(
          'Canonical allergen tag ID. Example: "en:milk", "en:gluten". Use off_browse_taxonomy with facet="allergens". Selects products that declare this allergen; it cannot select allergen-free products, because a product with no allergen tags may simply have none entered yet. To leave an allergen out, use exclude_allergens.',
        ),
      traces_tag: z
        .string()
        .optional()
        .describe(
          'Canonical allergen tag ID the label warns the product may contain as a trace ("may contain nuts"). Example: "en:nuts". Trace tags are allergen tags, so off_browse_taxonomy with facet="allergens" resolves them. Selects products carrying the warning; to leave them out, use exclude_traces.',
        ),
      exclude_allergens: z
        .array(z.string())
        .max(EXCLUSION_MAX)
        .optional()
        .describe(
          'Allergen tag IDs a product must not declare, all applied. Example: ["en:nuts", "en:peanuts"]. Each must be an allergen tag Open Food Facts recognizes (resolve it with off_browse_taxonomy facet="allergens"); one it does not is rejected rather than sent, since it would exclude nothing. A product with no allergen data entered passes an exclusion, so check a candidate with off_get_product before relying on it.',
        ),
      exclude_traces: z
        .array(z.string())
        .max(EXCLUSION_MAX)
        .optional()
        .describe(
          'Allergen tag IDs a product\'s label must not warn it may contain as traces, all applied. Example: ["en:nuts"]. Validated like exclude_allergens. A product with no trace data entered passes, so check a candidate with off_get_product before relying on it.',
        ),
      ingredients_entered: z
        .boolean()
        .optional()
        .describe(
          'true keeps only products with an ingredient list entered: Open Food Facts marks a record "en:ingredients-completed" once its ingredient text in the main language is non-empty and holds no "?". With exclude_allergens or exclude_traces, it drops the products that pass only because nothing was entered. It narrows without certifying: an entered list can still name an allergen Open Food Facts did not tag, and "may contain" trace data is entered apart from the list, so check a candidate with off_get_product before relying on it. false or omitted applies no filter. Unlike ingredients_tag, it permits a live tag-only search.',
        ),
      ingredients_analysis_tag: z
        .enum(INGREDIENTS_ANALYSIS_TAGS)
        .optional()
        .describe(
          'Vegan, vegetarian, or palm-oil verdict Open Food Facts computes from the parsed ingredients. Example: "en:vegan", "en:palm-oil-free". "en:maybe-vegan" and "en:may-contain-palm-oil" mean the ingredients could not settle it, and the "-unknown" values mean no verdict could be computed.',
        ),
      ingredients_tag: allOfTagInput(
        'One canonical ingredient tag ID.',
        'Up to 10 canonical ingredient tag IDs, all of which must appear.',
      )
        .optional()
        .describe(
          `Canonical ingredient tag ID, or an array of up to 10 that must all appear among the ingredients Open Food Facts parsed from the label. Example: "en:inulin", or ["en:inulin", "en:oat"] for products listing both. IDs are singular ("en:oat", not "en:oats"); use off_browse_taxonomy with facet="ingredients" to resolve them, and use ingredients_analysis_tag instead for a vegan, vegetarian, or palm-oil verdict. A parsed ingredient also carries its taxonomy parents, so "en:vegetable" matches carrot. Served only by the text index, so supplying one routes the search there even without query, with its lag and ${TEXT_SEARCH_RESULT_WINDOW}-result page window.`,
        ),
      additives_tag: z
        .string()
        .optional()
        .describe(
          'Canonical additive (E-number) tag ID. Example: "en:e322", "en:e330". Use off_browse_taxonomy with facet="additives".',
        ),
      nutrition_grade: z
        .union([
          z.enum(NUTRITION_GRADES).describe('One Nutri-Score grade.'),
          z
            .array(z.enum(NUTRITION_GRADES))
            .max(NUTRITION_GRADES.length)
            .describe('Nutri-Score grades, any of which a product may carry.'),
        ])
        .optional()
        .describe(
          'Nutri-Score grade, or an array of grades a product matches by carrying any one, unlike labels_tag, whose values must all apply. "a" is highest nutritional quality, "e" lowest. Example: "a", or ["a", "b"] for B or better. Products without a score are excluded.',
        ),
      nova_group: z
        .union([
          z.enum(NOVA_GROUPS).describe('One NOVA group.'),
          z
            .array(z.enum(NOVA_GROUPS))
            .max(NOVA_GROUPS.length)
            .describe('NOVA groups, any of which a product may be in.'),
        ])
        .optional()
        .describe(
          'NOVA food processing class, or an array of classes a product matches by being in any one, unlike labels_tag: "1"=unprocessed or minimally processed, "4"=ultra-processed. Example: "1", or ["1", "2"]. Products without a NOVA group are excluded.',
        ),
      ecoscore_grade: z
        .union([
          z.enum(GREEN_SCORE_GRADES).describe('One Green-Score grade.'),
          z
            .array(z.enum(GREEN_SCORE_GRADES))
            .max(GREEN_SCORE_GRADES.length)
            .describe('Green-Score grades, any of which a product may carry.'),
        ])
        .optional()
        .describe(
          'Green-Score (environmental impact) grade, or an array of grades matching any one, unlike labels_tag: "a-plus" is the lowest impact, then "a" through "f". "a" does not include "a-plus", so ask for ["a-plus", "a"] for A or better. A live tag-only search and any search the local copy serves (source "off_mirror"), matches the grade Open Food Facts files for France, while each row shows the world grade, so a row can show a different letter than the one it matched. Products without a Green-Score are excluded.',
        ),
      countries_tag: z
        .string()
        .optional()
        .describe(
          'Canonical country tag ID. Example: "en:france", "en:united-states". Filters to products sold in that country.',
        ),
      nutrient_filters: z
        .array(
          z
            .object({
              nutrient: z
                .enum(NUTRIENT_FIELDS)
                .describe(
                  'Nutrient to constrain. Energy is in kilocalories, every other nutrient in grams.',
                ),
              operator: z
                .enum(NUTRIENT_OPERATORS)
                .describe(
                  'Comparison against value: "lt" below, "lte" at or below, "gt" above, "gte" at or above.',
                ),
              value: z
                .number()
                .min(0)
                .describe(
                  'Threshold, in kilocalories for energy and grams for any other nutrient.',
                ),
            })
            .describe('One numeric constraint.'),
        )
        .max(18)
        .optional()
        .describe(
          `Numeric constraints on nutrient values per 100 g, or per 100 ml for liquids, combined as AND with each other and every other filter. Each bound is compared as given, decimals included: sugars gt 3.5 excludes 3.5 and keeps 3.6. Pair two entries on one nutrient for a range (sugars gte 2 and sugars lte 8). Supplying one routes the search to the text index even without query, or, where this server keeps a local copy of the export and confirms every tag value, to that copy, which compares each bound against the record's stored value (source says which); either serves the first ${TEXT_SEARCH_RESULT_WINDOW} results. On the text index a constraint reaches only products whose index entry carries that nutrient, and many entries carry none even when the record off_get_product reads has them, so a product meeting it can be missing and an empty result does not show that none exists. Per-serving and prepared-product values are not searchable.`,
        ),
      facet_filter: z
        .strictObject({
          facet: z.enum(TAG_FACETS).describe('Tag field holding the selected key.'),
          value: z
            .string()
            .min(1)
            .refine(
              (value) => value.trim().length > 0 && value !== '--other--',
              'Copy a nonblank stored tag key from facets.',
            )
            .describe('Exact bucket value including case, punctuation and language prefix.'),
        })
        .optional()
        .describe(
          'Require one stored tag exactly as returned in facets, for example {"facet":"allergens","value":"fr:Avoine"}. This filter works alone or alongside other filters (AND). It always uses the text index and skips taxonomy resolution for this key. A fresh count may differ within the reported margin or as the index changes.',
        ),
      facets: z
        .array(z.enum(FACET_FIELDS).describe('A grade or tag field to count the matches by.'))
        .max(FACET_FIELDS.length)
        .optional()
        .describe(
          'Count matches by grade or tag, e.g. ["nova_group", "additives", "labels"]. The counts come back in facets beside the usual page of results, the same on every page. It is not a filter, so at least one must accompany it, and every filter narrows the counts, a grade filter those of its own grade included. Supplying it routes the search to the text index, never to the live database or this server\'s local copy, so a tag-only search gains the index\'s lag, page_size maximum, and page window, and ecoscore_grade matches and counts the world grade each row shows.',
        ),
      sort_by: z
        .enum(['last_modified_t', 'unique_scans_n', 'created_t', 'popularity_key'])
        .optional()
        .describe(
          'Sort order, applied on every search, newest or highest first: "unique_scans_n" the most-scanned products, "last_modified_t" and "created_t" the most recently updated and newest records (by each row\'s last_modified and created), "popularity_key" the most popular. Omitted, a search carrying query that the text index answers is ranked by relevance, and every other search takes "popularity_key". On the local copy (source "off_mirror"), the default, "popularity_key", and "unique_scans_n" orders follow each record\'s stored values, so they can differ from a live search, which ranks by current scan counts; the time sorts match.',
        ),
      page: z
        .number()
        .int()
        .min(1)
        .default(1)
        .describe(
          `Page number (1-based), counted at the page_size served, so repeating one page_size pages contiguously. A search by tag filters alone that reads the live database is served through page ${TAG_SEARCH_MAX_PAGE} only (also when HTTP 503 sends it to the text index), so at page_size ${TAG_PAGE_SIZE_CAP}, the most such a search returns per call, it reaches the first ${TAG_SEARCH_MAX_PAGE * TAG_PAGE_SIZE_CAP} matches; where this server keeps a local copy of the export, a tag-only search whose every value it confirms (canonical IDs from off_browse_taxonomy, and a brand it holds products under in any of its spellings or Open Food Facts synonyms) is served from that copy through its first ${MIRROR_SEARCH_RESULT_WINDOW} results, so page * page_size (as served) must stay at or below ${MIRROR_SEARCH_RESULT_WINDOW} there. That copy serves ecoscore_grade, ingredients_entered, and brands_tag only once a full reload of it has indexed, in turn, Green-Score, which records have an ingredient list entered, and every brand. Names, origins, stores, and packager codes likewise require a full reload before the copy can serve query, origins_tag, store, or packager_code. A search carrying query, nutrient_filters, ingredients_tag, facets, or facet_filter serves only its first ${TEXT_SEARCH_RESULT_WINDOW} results, from the text index or that copy, so page * page_size (as served) must stay at or below ${TEXT_SEARCH_RESULT_WINDOW}. A request past any of these bounds is rejected rather than sent; narrow the filters or change sort_by to bring other products forward. A brand the local copy cannot match — one it holds no product under, or any brand before that reload — is the exception on a page past ${TAG_SEARCH_MAX_PAGE}: one live count answers it empty, with that total, when the live matches end before the page, and rejects it when they reach into it.`,
        ),
      page_size: countInput({
        field: 'page_size',
        max: TEXT_PAGE_SIZE_CAP,
        default: 20,
        overMax: `page_size is ${PAGE_SIZE_CAPS}.`,
        describe: (clamping) =>
          `Results per page (default 20): ${PAGE_SIZE_CAPS}. ${TEXT_PAGE_SIZE_CAP} rows can run past half a megabyte. A larger value is ${clamping ? 'served at that maximum, reported in page_size and page_size_capped, and page then counts pages of it' : 'rejected'}.`,
      }),
    })
    // The field's own check knows the larger cap only: which of the two applies turns on the rest
    // of the call. A size past both is the field's to refuse, in words naming both.
    .check(({ value, issues }) => {
      if (clampsOverCap() || value.page_size <= TAG_PAGE_SIZE_CAP || takesTextRoute(value)) return;
      issues.push({
        code: 'too_big',
        origin: 'number',
        maximum: TAG_PAGE_SIZE_CAP,
        inclusive: true,
        path: ['page_size'],
        input: value.page_size,
        message: `page_size is at most ${TAG_PAGE_SIZE_CAP} on a search by tag filters alone, and ${value.page_size} was sent.`,
      });
    }),

  output: z.object({
    total: z
      .number()
      .describe(
        'Matching products for this search; exact unless total_is_lower_bound is true, when it is a floor.',
      ),
    total_is_lower_bound: z
      .boolean()
      .describe(
        'True when the text backend stopped counting at its ceiling, so total is a floor; add filters for an exact count.',
      ),
    page: z.number().describe('Current page number (1-based).'),
    page_size: z
      .number()
      .describe(
        `The page_size served: the one requested, or the most this search returns per call (${TEXT_PAGE_SIZE_CAP}, or ${TAG_PAGE_SIZE_CAP} on a search by tag filters alone) for a larger one; page and last_page count pages of this size.`,
      ),
    page_count: z
      .number()
      .describe(
        'Products returned on this page, not the number of pages: page_size, except on the last page or when omitted is set.',
      ),
    last_page: z
      .number()
      .optional()
      .describe(
        'Deepest page of this result set that holds products and can be requested, at the page_size served, within the bound page states for the backend that answered. Absent when total_is_lower_bound is true, since no exact last page exists, and when nothing matched.',
      ),
    omitted: z
      .number()
      .optional()
      .describe(
        'Matches left off this page because Open Food Facts stores them under a code off_get_product cannot look up either (not 4–40 digits after leading zeros); total still counts them.',
      ),
    source: z
      .enum(['off_api', 'off_mirror'])
      .describe(
        'Where this answer was read: "off_api", Open Food Facts itself, or "off_mirror", this server\'s local copy of the Open Food Facts export, which serves, where a deployment keeps one, a tag-only search and a query or nutrient_filters search whose every tag value it confirms, but none carrying ingredients_tag, facets or facet_filter.',
      ),
    mirror_as_of: z
      .string()
      .optional()
      .describe(
        'ISO 8601 time up to which the local copy reflects every product contributed or edited on Open Food Facts. Present only when source is "off_mirror".',
      ),
    text_index_as_of: z
      .string()
      .optional()
      .describe(
        'ISO 8601 time of the newest record in the text index, so a product contributed since is missing from these results and one edited since is shown as it was then. Present on searches the text index answered, when this server could read that time.',
      ),
    facets: z
      .object({
        nova_group: facetOutput('NOVA group'),
        nutrition_grade: facetOutput('Nutri-Score grade'),
        ecoscore_grade: facetOutput('Green-Score grade'),
        additives: tagFacetOutput('additive'),
        labels: tagFacetOutput('label'),
        allergens: tagFacetOutput('allergen'),
        categories: tagFacetOutput('category'),
        countries: tagFacetOutput('country'),
      } satisfies Record<FacetField, z.ZodType>)
      .optional()
      .describe(
        'How many of all the matches, not only this page, hold each requested grade or leading tag. Tags can overlap, so only grades report without_value. A notice identifies incomplete lists. "unknown" and "not-applicable" follow the grades where the index holds them as values of their own. A grade no match holds is left out, or listed at 0 when the search filters by it. without_value is total less the counts; it is absent, with the reason in notice, when total_is_lower_bound is true, where the counts can add up to more than total, or when the counts are not exact. Present only on a search carrying facets, without any field whose counts notice says could not be read.',
      ),
    allergy_note: z
      .string()
      .optional()
      .describe('How to interpret the two lists on allergen or trace searches.'),
    products: z
      .array(
        z
          .object({
            barcode: z
              .string()
              .describe(
                'Product barcode (4–40 digits after any leading zeros), which off_get_product accepts as is.',
              ),
            product_name: z.string().optional().describe('Product name.'),
            brands: z
              .string()
              .optional()
              .describe(
                'Brand name(s), comma-separated; on a search the text index answers, as that index stores them — a slug or a contributor\'s typing (e.g. "heinz", "Member\'s Mark") — rather than the display name off_get_product returns.',
              ),
            quantity: z
              .string()
              .optional()
              .describe(
                'Net quantity as printed (e.g. "400 g"), which tells pack sizes and editions of one product apart; on a text-index search, that of the indexed revision.',
              ),
            nutriscore_grade: z
              .string()
              .optional()
              .describe(
                'Nutri-Score grade "a" through "e"; "unknown" when the nutrition entered cannot compute it, or "not-applicable" for categories the score does not cover.',
              ),
            nova_group: z
              .number()
              .optional()
              .describe('NOVA processing class (1–4). Absent when not assigned.'),
            ecoscore_grade: z
              .string()
              .optional()
              .describe(
                'Green-Score environmental impact grade: "a-plus" (lowest impact), then "a" through "f"; "unknown" when its data is missing, or "not-applicable" for categories it does not cover.',
              ),
            allergens_tags: z
              .array(z.string())
              .optional()
              .describe('Declared allergen tags as recorded on the matching revision.'),
            traces_tags: z
              .array(z.string())
              .optional()
              .describe(
                'Trace warnings on that revision. Only ["en:none"] states that the label declares no traces.',
              ),
            categories_tags: z
              .array(z.string())
              .optional()
              .describe('Category tag IDs (e.g. "en:cheeses"), usable as categories_tag values.'),
            completeness: z
              .number()
              .optional()
              .describe(
                'Data completeness as Open Food Facts reports it: higher is fuller, and it can exceed 1 (e.g. 1.0875); below 0.5, many fields are missing. On a text-index search, the score of the indexed revision.',
              ),
            ...withdrawalFields,
            last_modified: z
              .string()
              .optional()
              .describe(
                'When the record was last edited, as an ISO 8601 time (e.g. "2026-05-26T19:35:02.000Z"), the value sort_by "last_modified_t" orders by. On a search the text index answers, the edit time of the revision it indexed: the index lags the live database, so off_get_product can read a later revision; when source is "off_mirror", that of the revision the local copy holds.',
              ),
            created: z
              .string()
              .optional()
              .describe(
                'When the record was created, as an ISO 8601 time (e.g. "2014-11-09T21:02:13.000Z"), the value sort_by "created_t" orders by.',
              ),
            indexed_nutriments: z
              .object(INDEXED_NUTRIMENTS_SHAPE)
              .optional()
              .describe(
                'On every row of a search carrying nutrient_filters, and only there: the constrained nutrients as the answering backend holds them (the text index, or the record\'s stored values when source is "off_mirror"), per 100 g, or per 100 ml for liquids — the values the filters were compared against, keyed as off_get_product keys them. A nutrient with no value there is left out, never zero-filled; off_get_product reads the current record, which can differ.',
              ),
          })
          .describe('One product summary.'),
      )
      .describe('Matching products.'),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance on this result set, including when stop words may not narrow matches, why nothing matched and how to broaden, how far paging reaches, which page to request instead, or why facets is missing a count.',
      ),
    text_index_snapshot: z
      .string()
      .optional()
      .describe(
        'The text index freshness note; present only on searches the text backend answered.',
      ),
    mirror_snapshot: z
      .string()
      .optional()
      .describe('The local copy freshness note; present only when source is "off_mirror".'),
    exclusion_coverage: z
      .string()
      .optional()
      .describe(
        'What an exclusion leaves unconfirmed; present only on searches carrying exclude_allergens or exclude_traces.',
      ),
    page_size_capped: z
      .string()
      .optional()
      .describe(
        `Present only when page_size was above the most this search returns per call (${TEXT_PAGE_SIZE_CAP}, or ${TAG_PAGE_SIZE_CAP} on a search by tag filters alone): the size requested and served, and, when a further page holds matches and can be requested, the next page to request.`,
      ),
    truncated: z.boolean().optional().describe('True when more results exist beyond this page.'),
    shown: z.number().optional().describe('Number of products returned on this page.'),
    cap: z.number().optional().describe('The page_size that was applied.'),
  },

  // These fields are authored prose, not values a caller copies into its next call, so the notice
  // renders as a block quote and the rest as labelled sentences; the framework's default for a
  // string field is a code span. The prose echoes caller and upstream values, so it is escaped here
  // at render time: structuredContent keeps those values as sent.
  enrichmentTrailer: {
    notice: { render: (v) => `> ${mdInline(String(v))}` },
    text_index_snapshot: { render: (v) => `**Index freshness:** ${mdInline(String(v))}` },
    mirror_snapshot: { render: mirrorSnapshotTrailer },
    exclusion_coverage: { render: (v) => `**Exclusions:** ${mdInline(String(v))}` },
    page_size_capped: { render: (v) => `**Page size:** ${mdInline(String(v))}` },
  },

  errors: [
    {
      reason: 'no_filters',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No search query or filter was provided',
      severity: 'warning',
      recovery:
        'Provide at least one of: query, facet_filter, store, packager_code, categories_tag, brands_tag, labels_tag, origins_tag, allergens_tag, traces_tag, exclude_allergens, exclude_traces, ingredients_entered (true), ingredients_analysis_tag, ingredients_tag, additives_tag, nutrient_filters, nutrition_grade, nova_group, ecoscore_grade, or countries_tag.',
    },
    {
      reason: 'unrecognized_exclusion',
      code: JsonRpcErrorCode.ValidationError,
      when: "An exclude_allergens or exclude_traces value is not an allergen tag the vocabulary confirms, or could not be checked (vocabulary unreachable or unusable, rate-limited, or this server's taxonomy budget spent), since an unrecognized exclusion would exclude nothing",
      retryable: false,
      severity: 'warning',
      recovery:
        'Resolve each excluded value to its canonical allergen tag ID with off_browse_taxonomy (facet "allergens"), such as "en:nuts" or "en:milk", and search again.',
    },
    {
      reason: 'no_searchable_term',
      code: JsonRpcErrorCode.ValidationError,
      when: 'query holds no letter or digit while another filter is set or a space separates its symbols, a tag value is punctuation or a language prefix alone, a store or packager_code is punctuation alone or "unknown", or brands_tag is a language prefix alone or punctuation holding a comma, vertical bar, or angle bracket. Sent, it would match every product, drop its filter, select products with nothing recorded, or match nothing',
      retryable: false,
      severity: 'warning',
      recovery:
        'Omit the input the message names, or give it a value with a letter or digit in it, such as query "chocolate", categories_tag "en:cheeses", or brands_tag "nutella".',
    },
    {
      reason: 'tag_operator',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A store or packager_code contains operators or angle brackets, or a tag value other than a brand has a hyphen, dash, "!", or "¬" in front of a name with no digit after it, or joins tag IDs with a comma or vertical bar. Each value is one tag, never an exclusion or a list',
      retryable: false,
      severity: 'warning',
      recovery:
        'Send one tag per value. Leave allergens or traces out with exclude_allergens or exclude_traces, and require several tags with an array in labels_tag, origins_tag, or ingredients_tag. No other input excludes or lists tags.',
    },
    {
      reason: 'query_too_long',
      code: JsonRpcErrorCode.ValidationError,
      when: `query carries more than ${MAX_QUERY_WORDS} words, the most one text search accepts`,
      retryable: false,
      severity: 'warning',
      recovery: `Keep only the few distinctive words of the product's name (at most ${MAX_QUERY_WORDS}, counting stop words too), and move brand, category, label, allergen, or country wording into the matching tag filter.`,
    },
    {
      reason: 'page_out_of_range',
      code: JsonRpcErrorCode.ValidationError,
      when: `The page asked for passes the bound page states for the backend this search reads, counted at the page_size served: page ${TAG_SEARCH_MAX_PAGE} on a tag-only search that reads the live database (a brand the local copy cannot match only when the live matches reach into the page), or the ${TEXT_SEARCH_RESULT_WINDOW}-result window of the text backend or ${MIRROR_SEARCH_RESULT_WINDOW}-result window of the local copy`,
      retryable: false,
      severity: 'warning',
      recovery:
        'Request an earlier page, or add filters so the products you need fall inside the first results rather than deep in the ranking.',
    },
    {
      reason: 'upstream_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Open Food Facts answers a 5xx other than 501 or 504, an HTML error page, a malformed envelope, or a search-engine failure inside an HTTP 200, drops the connection, or is unreachable',
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry after a brief pause — the Open Food Facts service may be shedding load. If it keeps failing, narrow the filters or try again later.',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'Open Food Facts misses the request or retry deadline, flags its text search as timed out, or answers 408, 425, or 504',
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Retry once with a smaller page_size. Broad unfiltered searches are the slowest for Open Food Facts to assemble.',
    },
    {
      reason: 'upstream_rejected',
      code: JsonRpcErrorCode.InternalError,
      when: 'Open Food Facts refuses the request this server built, or this client, with a 4xx other than 408, 425, or 429, a 501, or a redirect this server cannot follow',
      retryable: false,
      thrownBy: 'service',
      // Static: the service throws this reason with no hint, and a handler that rewrote it per call
      // would have to catch. The wording covers both paths without asserting any input is wrong.
      recovery:
        'Do not resend the same request. Read data.status and the upstream explanation in the message, and change an input only when that explanation names a value this call supplied; otherwise Open Food Facts refused the request as this server built it, and when the call carried query, nutrient_filters, ingredients_tag, facets, or facet_filter, the same tag filters without them can reach a different backend unless HTTP 503 sends them back to the text index.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: "This server's per-minute budget for the search's backend (tag-only or text) is spent, or Open Food Facts answers 429",
      retryable: true,
      thrownBy: 'service',
      recovery:
        'Wait the seconds given in data.retryAfter, or about a minute when it is absent, then retry. Tag-only and text searches each carry their own budget, much smaller than product lookups; the message names the one that is spent.',
    },
  ],

  async handler(input, ctx) {
    const startedAt = Date.now();
    const query = input.query?.trim();
    const store = input.store?.trim();
    const mark = input.packager_code?.trim();
    for (const [field, value] of [
      ['store', store],
      ['packager_code', mark],
    ] as const) {
      if (value && (holdsLiveSyntax(value) || /^[!¬–—]/.test(value))) {
        throw ctx.fail(
          'tag_operator',
          `Supply one ${field} without a negation, comma, vertical bar or angle bracket.`,
        );
      }
    }
    const packager = mark ? packagerTags(mark) : undefined;
    if (packager && ['', 'unknown'].includes(packager[0] ?? ''))
      throw ctx.fail('no_searchable_term', 'Supply a specific packager_code such as EMB 38409B.');
    if (store && (!brandKey(store) || store.toLowerCase() === 'unknown'))
      throw ctx.fail('no_searchable_term', 'Supply a specific store name such as Lidl.');
    const nutrientFilters = input.nutrient_filters ?? [];
    const hasIngredients = tagValues(input.ingredients_tag).length > 0;
    /** The fields to count by, each once: the index would answer a repeated name the same. */
    const facets = [...new Set(input.facets)];
    // A query and nutrient constraints are served by the text route, and so are an ingredient filter
    // (the live tag path stops at page 10) and facets (the live search counts none): the mirror when
    // the store can answer the search, and the text index otherwise. The service decides which, and
    // the answer's source says which did; every property of the text index (its result window, its
    // lag) applies only to its answers.
    const textRouted = takesTextRoute(input);
    const additive = input.additives_tag?.trim();
    const hasExclusion = EXCLUSION_FILTERS.some(({ key }) => tagValues(input[key]).length > 0);
    const grades = GRADE_FILTERS.flatMap(({ key, label }): AppliedGradeFilter[] => {
      const values = gradeValues(input[key]);
      return values.length > 0 ? [{ key, label, values }] : [];
    });
    // `false` applies no filter, so it is no search parameter either.
    const ingredientsEntered = input.ingredients_entered === true;
    const givenTags = [...TAG_FILTERS, ADDITIVE_FILTER].flatMap((tagInput): GivenTag[] =>
      tagValues(input[tagInput.key]).map((value) => ({ input: tagInput, value })),
    );
    // Facets count what the filters match, so they are no search parameter themselves.
    const hasFilter =
      Boolean(input.facet_filter) ||
      Boolean(store || packager) ||
      nutrientFilters.length > 0 ||
      hasExclusion ||
      givenTags.length > 0 ||
      Boolean(input.ingredients_analysis_tag) ||
      ingredientsEntered ||
      grades.length > 0;

    if (!query && !hasFilter) {
      throw ctx.fail(
        'no_filters',
        `At least one search parameter is required.${facets.length > 0 ? ' facets counts the matches of a search and is not one.' : ''}`,
      );
    }

    // One value is one tag on every path, and a query is at least one word or one symbol alone. What
    // is neither is refused before the mirror is asked, a value is looked up, or a search is sent:
    // the live search reads punctuation in a tag value as its own syntax, the text index reads the
    // value without it, and either can return what the call asked to leave out.
    const wordless = query ? wordlessQueryRefusal(query, hasFilter) : undefined;
    if (wordless) throw ctx.fail('no_searchable_term', wordless.message, wordless.data);
    const emptyTags = givenTags.filter(({ input: { key }, value }) =>
      key === 'brands_tag' ? !namesBrand(value) : !namesTag(value),
    );
    /** The values given to an input that a refusal of `refused` leaves standing. */
    const keptBeside = (refused: readonly GivenTag[]) => (tagInput: TagInput) =>
      givenTags.flatMap(({ input: { key }, value }) =>
        key === tagInput.key && !refused.some((tag) => tag.input.key === key && tag.value === value)
          ? [value]
          : [],
      );
    if (emptyTags.length > 0) {
      const { message, data } = emptyTagRefusal(emptyTags, keptBeside(emptyTags));
      throw ctx.fail('no_searchable_term', message, data);
    }
    // A brand is never an operator: brands carry hyphens, commas, and bars, and go under their keys.
    const operatorTags = givenTags.flatMap((given): OperatorTag[] => {
      if (given.input.key === 'brands_tag') return [];
      const operators = readTagOperators(given.value, {
        negatedAfterPrefix: given.input.excludeWith !== undefined,
      });
      return operators ? [{ ...given, operators }] : [];
    });
    if (operatorTags.length > 0) {
      const { message, data } = tagOperatorRefusal(
        operatorTags,
        keptBeside(operatorTags),
        ({ excludeWith }) => (excludeWith ? tagValues(input[excludeWith]) : []),
      );
      throw ctx.fail('tag_operator', message, data);
    }

    // A longer query is refused before a request is spent on it.
    const wordCount = query ? countQueryWords(query) : 0;
    if (wordCount > MAX_QUERY_WORDS) {
      throw ctx.fail(
        'query_too_long',
        `query has ${wordCount} words; a text search accepts at most ${MAX_QUERY_WORDS}.`,
        { word_count: wordCount, max_words: MAX_QUERY_WORDS },
      );
    }

    // Every page computation below — what is sent, the page bounds, last_page, truncation — runs at
    // the size served, so a repeated over-cap page_size pages contiguously in pages of the cap. The
    // route settles the cap before any request, so the backend that answers never changes the page:
    // a tag-only search that HTTP 503 moves to the text index keeps the tag-only one.
    const pageSizeCap = textRouted ? TEXT_PAGE_SIZE_CAP : TAG_PAGE_SIZE_CAP;
    const pageSize = serveCount(ctx, {
      tool: 'off_search_products',
      requested: input.page_size,
      cap: pageSizeCap,
    });
    // The deepest page the text backend's result window, and the mirror's, reach at this page_size.
    const textMaxPage = Math.floor(TEXT_SEARCH_RESULT_WINDOW / pageSize);
    const mirrorMaxPage = Math.floor(MIRROR_SEARCH_RESULT_WINDOW / pageSize);
    /** The refusal hint for a page past a result window: the deepest page, and the window's tail. */
    const windowHint = (maxPage: number, window: number, narrower: string) => {
      const tail = windowTail(pageSize, window);
      const pages = `Request page ${maxPage} or lower at page_size ${pageSize}`;
      return tail ? `${pages}. ${tail} Past those, ${narrower}.` : `${pages}, or ${narrower}.`;
    };
    // The page_size a window refusal names: as served, and as requested when that was larger.
    const servedPageSize =
      pageSize < input.page_size
        ? `page_size ${input.page_size} served at ${pageSize}`
        : `page_size ${pageSize}`;

    const svc = getOpenFoodFactsService();
    // The local mirror serves only a search whose every value it can match as stored, and only it
    // serves a tag-only page past TAG_SEARCH_MAX_PAGE, so a search asks first whether it is ready
    // and, when it is, confirms its values against it; the service then decides whether the mirror
    // serves it. The mirror indexes no ingredients and counts no facets, so a search carrying
    // ingredients_tag, facets or facet_filter never asks. Rows built before the mirror indexed Green-Score carry
    // no Green-Score tag, and rows built before it indexed the ingredients-completed state carry no
    // state, so a search carrying ecoscore_grade or ingredients_entered also asks whether its last
    // full load did, and until one has, runs exactly as with no mirror.
    const mirrorReady =
      !hasIngredients && !input.facet_filter && facets.length === 0 && (await svc.mirrorReady(ctx));
    const greenScoreUnindexed =
      mirrorReady &&
      grades.some(({ key }) => key === 'ecoscore_grade') &&
      !(await svc.mirrorIndexesGreenScore(ctx));
    const ingredientsStateUnindexed =
      mirrorReady && ingredientsEntered && !(await svc.mirrorIndexesIngredientsState(ctx));
    const originsUnindexed =
      mirrorReady &&
      tagValues(input.origins_tag).length > 0 &&
      !(await svc.mirrorIndexesNamesAndOrigins(ctx));
    const provenanceUnindexed =
      mirrorReady && (store || packager) && !(await svc.mirrorIndexesStoresAndPackagers(ctx));
    const reloadPending = [
      ...(provenanceUnindexed && store ? (['store'] as const) : []),
      ...(provenanceUnindexed && packager ? (['packager_code'] as const) : []),
      ...(originsUnindexed ? (['origins_tag'] as const) : []),
      ...(greenScoreUnindexed ? (['ecoscore_grade'] as const) : []),
      ...(ingredientsStateUnindexed ? (['ingredients_entered'] as const) : []),
    ];
    const mirror = mirrorReady && reloadPending.length === 0;
    // Rows built before the mirror keyed brands hold a brand under the spelling their record
    // carries, so a brand's keys there count part of its products. Until a full load has keyed
    // every brand, a search carrying brands_tag reads live, as one the mirror holds no product
    // under does, with the live count answering a page past TAG_SEARCH_MAX_PAGE.
    const brand = tagValues(input.brands_tag)[0];
    const brandUnindexed =
      mirror && brand !== undefined && !(await svc.mirrorIndexesBrandKeys(ctx));

    // Product Opener refuses every anonymous page past 10 with an HTTP 401, whatever the page_size
    // and however few products match. Reject such a page with the bound instead of sending a
    // request that cannot succeed: here when no mirror is ready, before any lookup is spent, and
    // when the service answers that the mirror could not serve the search after all. A value the
    // ready mirror cannot match is refused by `unconfirmedPageRefusal`, which names it, and a brand
    // it holds no product under, when nothing else keeps the search off it, only once a live count
    // read finds matches reaching into the page.
    const tagPageRefusal = () =>
      ctx.fail(
        'page_out_of_range',
        `A search by tag filters alone is served through page ${TAG_SEARCH_MAX_PAGE} only, and page ${input.page} was requested.`,
        {
          page: input.page,
          page_size: pageSize,
          max_page: TAG_SEARCH_MAX_PAGE,
          recovery: { hint: livePagesHint(pageSize) },
        },
      );
    // The mirror serves a search through its result window only, which bounds the work one page
    // costs the serving process. Refused once the search is known to be the mirror's — every value
    // confirmed — before the service is called, and when the service answers that bound itself.
    const mirrorWindowRefusal = () =>
      ctx.fail(
        'page_out_of_range',
        `This server's local copy of the export serves only the first ${MIRROR_SEARCH_RESULT_WINDOW} results of a search, and page ${input.page} at ${servedPageSize} asks for result ${input.page * pageSize}.`,
        {
          page: input.page,
          page_size: pageSize,
          max_page: mirrorMaxPage,
          result_window: MIRROR_SEARCH_RESULT_WINDOW,
          recovery: {
            hint: windowHint(
              mirrorMaxPage,
              MIRROR_SEARCH_RESULT_WINDOW,
              `narrow the filters or change sort_by so the products you need fall inside the first ${MIRROR_SEARCH_RESULT_WINDOW} results`,
            ),
          },
        },
      );
    // A ready mirror whose last full load predates a filter's facet leaves the search to the live
    // bound, so the refusal names each such filter and the reload that lifts the bound.
    if (!textRouted && !mirror && input.page > TAG_SEARCH_MAX_PAGE) {
      if (reloadPending.length === 0) throw tagPageRefusal();
      const { message, data } = reloadPageRefusal(input.page, pageSize, reloadPending);
      throw ctx.fail('page_out_of_range', message, data);
    }

    // The text backend refuses page * page_size beyond its result window with an HTTP 422 that no
    // retry can clear. Reject it so the caller gets the reachable page bound instead of a backoff
    // sequence: here, before any lookup, when no ready mirror could take the search, and otherwise
    // when the service answers that the text index would serve it.
    const textWindowRefusal = () =>
      ctx.fail(
        'page_out_of_range',
        `The text backend serves only the first ${TEXT_SEARCH_RESULT_WINDOW} results, and page ${input.page} at ${servedPageSize} asks for result ${input.page * pageSize}.`,
        {
          page: input.page,
          page_size: pageSize,
          max_page: textMaxPage,
          result_window: TEXT_SEARCH_RESULT_WINDOW,
          recovery: {
            hint: windowHint(
              textMaxPage,
              TEXT_SEARCH_RESULT_WINDOW,
              `add filters so the products you need rank inside the first ${TEXT_SEARCH_RESULT_WINDOW} results`,
            ),
          },
        },
      );
    if (textRouted && !mirror && input.page * pageSize > TEXT_SEARCH_RESULT_WINDOW) {
      throw textWindowRefusal();
    }

    // The text backend's tag fields are exact-match keywords, so a value the tag path would
    // canonicalize (case, synonym, singular, missing prefix) matches nothing there. Canonicalize
    // each value first; resolution is best-effort and fails the search only when the caller
    // cancels. The live tag path needs no lookup — Product Opener canonicalizes its parameters
    // itself — but the mirror matches stored tags exactly, so with it ready the tag path's values,
    // the additive included, are canonicalized too.
    //
    // Exclusions are canonicalized on both paths and must be confirmed: a value neither backend
    // recognizes is a negation that matches nothing, so it would exclude nothing and return every
    // product as though the exclusion held.
    //
    // A brand has no vocabulary and is never looked up: it goes under its keys (`brandKeys`, its
    // spellings and its Open Food Facts synonyms). The mirror matches it under the keys some
    // product it holds carries, and with none held the search reads live, or the text index.
    //
    // Defer inclusion lookups until a backend needs them. Reuse the mirror's resolutions if
    // the live read falls through to the text index.
    const canonicalize = textRouted || mirror;
    const taxonomy = getTaxonomyService();
    const resolveTags = (resolve: boolean, context: Context) =>
      Promise.all([
        Promise.all(
          TAG_FILTERS.flatMap((filter) =>
            tagValues(input[filter.key]).map((given): Promise<Omit<AppliedTagFilter, 'sent'>> => {
              const { key, label } = filter;
              return resolve && 'facet' in filter
                ? taxonomy
                    .canonicalizeTag(filter.facet, given, context)
                    .then((canonical) => ({ key, label, given, canonical }))
                : Promise.resolve({ key, label, given });
            }),
          ),
        ),
        resolve && additive ? taxonomy.canonicalizeTag('additives', additive, context) : undefined,
      ]);
    const [resolved, exclusions, heldBrand] = await Promise.all([
      resolveTags(canonicalize, ctx),
      Promise.all(
        EXCLUSION_FILTERS.flatMap(({ key }) =>
          tagValues(input[key]).map(
            (given): Promise<AppliedExclusion> =>
              taxonomy
                .canonicalizeTag('allergens', given, ctx)
                .then((canonical) => ({ key, given, canonical })),
          ),
        ),
      ),
      mirror && brand !== undefined && !brandUnindexed
        ? svc.mirrorHeldBrand(brandKeys(brand), ctx)
        : undefined,
    ]);

    const refused = exclusions.flatMap(({ key, given, canonical }) =>
      canonical.resolution === 'normalized' ? [{ key, given, canonical }] : [],
    );
    if (refused.length > 0) {
      // A refusal the vocabulary could not settle — a lookup that failed for any cause — can
      // succeed on a retry; one it answered cannot, so the retry flag holds only when every
      // refusal is of the first kind.
      const failedLookups = refused.flatMap(({ canonical }) =>
        canonical.reason === 'lookup_failed' ? [canonical] : [],
      );
      const retryable = failedLookups.length === refused.length;
      const retryAfter = longestWait(failedLookups);
      const causes = [...new Set(failedLookups.map(({ cause }) => cause))];
      const hint = causes.every((cause) => cause === 'unavailable')
        ? UNAVAILABLE_EXCLUSION_HINT
        : `${retryAfter === undefined ? 'Retry in about a minute' : `Retry after ${retryAfter} s`} — ${causes.map((cause) => EXCLUSION_LOOKUP_FAILURES[cause]).join('; ')}, so ${failedLookups.length === 1 ? 'the value' : 'the values'} went unconfirmed. The canonical IDs of the 14 major allergens, such as "en:nuts" or "en:milk", are confirmed without a lookup.`;
      const listed = refused
        .map(({ key, given, canonical }) => refusedExclusion(key, given, canonical))
        .join('; ');
      throw ctx.fail(
        'unrecognized_exclusion',
        `Exclusions are sent only as allergen tags Open Food Facts confirms, because an unrecognized one excludes nothing: ${listed}.`,
        {
          unrecognized: refused.map(({ key, given, canonical }) => ({
            field: key,
            value: given,
            reason: canonical.reason,
            ...(canonical.reason === 'lookup_failed' && { cause: canonical.cause }),
          })),
          retryable,
          ...(retryable && retryAfter !== undefined && { retryAfter }),
          ...(retryable && { recovery: { hint } }),
        },
      );
    }

    // The mirror serves the search only when it can match every value as stored: each taxonomy
    // value confirmed, and the brand held. Exclusions were confirmed above, and nutrition_grade,
    // nova_group, ecoscore_grade, and ingredients_analysis_tag are closed vocabularies the input
    // schema enforces.
    const [resolvedTags, canonicalAdditive] = resolved;
    const unconfirmed: UnconfirmedValue[] = mirror
      ? [
          ...resolvedTags.flatMap(({ key, given, canonical }) =>
            canonical?.resolution === 'normalized' ? [{ field: key, value: given, canonical }] : [],
          ),
          ...(additive && canonicalAdditive?.resolution === 'normalized'
            ? [{ field: 'additives_tag', value: additive, canonical: canonicalAdditive }]
            : []),
        ]
      : [];
    const offMirrorBrand: OffMirrorBrand | undefined =
      mirror && brand !== undefined && heldBrand === undefined
        ? { value: brand, reason: brandUnindexed ? 'unindexed' : 'not_held' }
        : undefined;
    const allConfirmed = mirror && unconfirmed.length === 0 && offMirrorBrand === undefined;
    // The mirror is ready (an earlier check refused this page without it) but cannot match a value,
    // so the search would read live, which cannot serve this page. The refusal names each such
    // value, since one whose lookup failed is served from the mirror on a retry. When the only such
    // value is the brand, a live count settles the page below.
    const pastLivePages = !textRouted && input.page > TAG_SEARCH_MAX_PAGE;
    if (pastLivePages && unconfirmed.length > 0) {
      const { message, data } = unconfirmedPageRefusal(
        input.page,
        pageSize,
        unconfirmed,
        offMirrorBrand,
      );
      throw ctx.fail('page_out_of_range', message, data);
    }
    // A text-routed search marked confirmed may still not be the mirror's, so the service answers
    // its page with the window of whichever backend would serve it; one not marked reads the text
    // index, whose window is refused here.
    if (textRouted) {
      if (!allConfirmed && input.page * pageSize > TEXT_SEARCH_RESULT_WINDOW) {
        throw textWindowRefusal();
      }
    } else if (allConfirmed && input.page * pageSize > MIRROR_SEARCH_RESULT_WINDOW) {
      throw mirrorWindowRefusal();
    }

    // Canonical values reach the text backend always, and the tag path only on a search the mirror
    // serves; any other tag-only search sends each value as given, or, where the live search would
    // read part of it as syntax, under the IDs the text index gets (`taxonomyLiveIds`). A confirmed
    // value goes under its entry's ID. The text index holds a value nothing confirmed under the ID
    // the text each record carries gives it, so one ending in a capital sigma goes there under both
    // IDs it can take (`taxonomyTextIds`). A brand goes under its keys in each backend's form: the
    // ones the mirror holds, `brandLiveIds` on the live tag path, and `brandTextIds` on the text
    // route, with the held keys beside them (`mirror_brands_tag`) when the mirror may serve it.
    const prepare = ([tags, additiveTag]: typeof resolved, forText: boolean) => {
      const sendCanonical = forText || allConfirmed;
      const tagFilters: AppliedTagFilter[] = tags.map((filter): AppliedTagFilter => {
        const { key, given, canonical } = filter;
        if (key === 'brands_tag') {
          const sent = forText
            ? brandTextIds(given)
            : allConfirmed && heldBrand !== undefined
              ? heldBrand
              : brandLiveIds(given);
          return { ...filter, sent };
        }
        if (!sendCanonical || canonical === undefined) {
          return { ...filter, sent: taxonomyLiveIds(given) };
        }
        if (canonical.resolution === 'vocabulary') return { ...filter, sent: [canonical.value] };
        return { ...filter, sent: taxonomyTextIds(given) };
      });

      const searchParams: ProductSearch = {
        page: input.page,
        page_size: pageSize,
      };
      if (query) searchParams.query = query;
      if (store) searchParams.store = store;
      if (packager) searchParams.packager_code = packager;
      for (const filter of TAG_FILTERS) {
        const values = tagFilters
          .filter(({ key }) => key === filter.key)
          .map(({ sent }): TagValue => (sent.length === 1 ? sent[0] : [...sent]));
        const [first] = values;
        if (first === undefined) continue;
        // A value sent under several IDs goes as all of them, any of which matches. An all-of list
        // stays a list for the service, even of one, and so does a single value sent under several
        // IDs, since several IDs as the list itself would each be required; any other string stays a
        // string.
        if ('allOf' in filter && (Array.isArray(input[filter.key]) || typeof first !== 'string')) {
          searchParams[filter.key] = values;
        } else {
          searchParams[filter.key] = first;
        }
      }
      for (const { key } of EXCLUSION_FILTERS) {
        const sent = exclusions.filter((e) => e.key === key).map((e) => e.canonical.value);
        if (sent.length > 0) searchParams[key] = sent;
      }
      // The additive is canonicalized and sent as the values above are, under one ID: the service
      // takes one additive. It joins them wherever the sent tag values are named.
      const additiveFilter: AppliedTagFilter | undefined = additive
        ? {
            key: ADDITIVE_FILTER.key,
            label: ADDITIVE_FILTER.label,
            given: additive,
            sent: [sendCanonical && additiveTag ? additiveTag.value : taxonomyLiveIds(additive)[0]],
            ...(additiveTag && { canonical: additiveTag }),
          }
        : undefined;
      if (additiveFilter) searchParams.additives_tag = additiveFilter.sent[0];
      const sentTags = additiveFilter ? [...tagFilters, additiveFilter] : tagFilters;
      if (input.ingredients_analysis_tag) {
        searchParams.ingredients_analysis_tag = input.ingredients_analysis_tag;
      }
      // One distinct grade reaches the service as the string a single grade always did.
      for (const { key, values } of grades) {
        const [first, ...more] = values;
        if (first !== undefined) searchParams[key] = more.length > 0 ? values : first;
      }
      if (ingredientsEntered) searchParams.ingredients_entered = true;
      if (nutrientFilters.length > 0) searchParams.nutrient_filters = nutrientFilters;
      if (facets.length > 0) searchParams.facets = facets;
      if (input.facet_filter) searchParams.facet_filter = input.facet_filter;
      if (input.sort_by) searchParams.sort_by = input.sort_by;
      if (allConfirmed) searchParams.tags_confirmed = true;
      if (allConfirmed && textRouted && heldBrand !== undefined) {
        searchParams.mirror_brands_tag = heldBrand;
      }
      return { searchParams, sentTags };
    };

    // A page past the live bound that only a brand the mirror cannot match keeps off it reads live,
    // which serves no such page, so the same filters are counted there instead: a total that ends
    // before the page starts answers the page empty with that total, as the mirror would answer
    // it, and one reaching into the page is refused.
    const countFirst = pastLivePages && offMirrorBrand !== undefined;
    const initial = prepare(resolved, textRouted);
    let sentTags = initial.sentTags;
    let response = countFirst
      ? await svc.searchProducts(
          { ...initial.searchParams, page: 1, page_size: 1 },
          ctx,
          'live_count',
        )
      : await svc.searchProducts(initial.searchParams, ctx);
    const fallback = response.status === 'use_text_index';
    if (response.status === 'use_text_index') {
      response = await svc.searchTextAfter503(startedAt, ctx, async (context) => {
        const text = prepare(canonicalize ? resolved : await resolveTags(true, context), true);
        sentTags = text.sentTags;
        return text.searchParams;
      });
    }
    if (response.status === 'page_out_of_range') {
      throw {
        live_max_page: tagPageRefusal,
        mirror_window: mirrorWindowRefusal,
        text_window: textWindowRefusal,
      }[response.bound]();
    }
    if (countFirst) {
      if (response.count > (input.page - 1) * pageSize) {
        const { message, data } = offMirrorBrandPageRefusal(
          input.page,
          pageSize,
          offMirrorBrand,
          response.count,
        );
        throw ctx.fail('page_out_of_range', message, data);
      }
      // The count read's one row, or the one it dropped, is page 1's, never this page's.
      response = {
        ...response,
        page: input.page,
        page_size: pageSize,
        page_count: 0,
        products: [],
        dropped: 0,
      };
    }
    if (response.source === 'off_mirror') {
      ctx.enrich({
        mirror_snapshot: mirrorSnapshotNote(response.mirrorAsOf, {
          sortBy: input.sort_by,
          query: Boolean(query),
          nutrientFilters,
          greenScore: grades.some(({ key }) => key === 'ecoscore_grade'),
        }),
      });
    }

    // The text index answered: a search routed there that the service read from it. The notices
    // and the freshness note below describe that index, so an answer read anywhere else gets none
    // of them.
    const textIndexAnswered = fallback || (textRouted && response.source === 'off_api');
    const nothingMatched = response.count === 0 && response.products.length === 0;
    const tagPathFilters =
      Boolean(store || packager) ||
      sentTags.some(({ key }) => key !== 'ingredients_tag') ||
      exclusions.length > 0 ||
      Boolean(input.ingredients_analysis_tag) ||
      ingredientsEntered ||
      grades.length > 0;
    const liveRoute = liveDatabaseRoute({
      facets: facets.length > 0,
      exactTag: Boolean(input.facet_filter),
      ingredients: hasIngredients,
      query: Boolean(query),
      tagPathFilters,
    });
    if (textIndexAnswered) {
      // The index's grades lag the live records as its product set does, and a grade filter
      // matches them, so a row's grade can differ from the product's current one.
      const gradeKeys = grades.map(({ key }) => key);
      const gradeSubject = new Intl.ListFormat('en').format(gradeKeys);
      const gradesMatched =
        gradeKeys.length > 0
          ? ` The ${gradeSubject} ${gradeKeys.length === 1 ? 'filter was' : 'filters were'} matched against the grades this index holds, which each row shows; off_get_product returns the current record, whose grades can differ.`
          : '';
      // Many index entries carry no nutrient values, and a constraint cannot reach a record whose
      // entry lacks its nutrient, whatever the live record holds.
      const comparedAgainst =
        nutrientFilters.length > 0
          ? ` The nutrient constraints (${constraintEcho(nutrientFilters)}) were compared as given against this index's values, shown on each row as indexed_nutriments, so they reach only products whose index entry carries each constrained nutrient, which many entries do not; off_get_product returns the current record, whose values can differ.`
          : '';
      const route = fallback
        ? ' The live search returned HTTP 503. This index lags the live database. If another page reads live data, the change in ordering can repeat or skip products.'
        : nutrientFilters.length === 0
          ? ` ${liveRoute.note}`
          : nothingMatched
            ? ''
            : ` ${NUTRIENT_INDEX_NOTE}`;
      ctx.enrich({
        text_index_snapshot: `${textIndexSnapshotNote(response.textIndexAsOf)}${route}${gradesMatched}${comparedAgainst}`,
      });
    }
    const exclusionCoverage = exclusionCoverageNote(exclusions, ingredientsEntered);
    if (exclusionCoverage) ctx.enrich({ exclusion_coverage: exclusionCoverage });

    ctx.log.info('Product search completed', {
      total: response.count,
      total_is_lower_bound: !response.count_is_exact,
      returned: response.products.length,
      page: response.page,
      source: response.source,
    });

    // The deepest page the backend that answered serves: the text backend's or the mirror's result
    // window at this page_size, or the live tag path's page bound.
    const maxPage =
      response.source === 'off_mirror'
        ? mirrorMaxPage
        : textRouted
          ? textMaxPage
          : TAG_SEARCH_MAX_PAGE;
    // Pages the backend will actually serve, not pages implied by the match total.
    const totalPages = Math.ceil(response.count / pageSize);
    const reachablePages = Math.min(totalPages, maxPage);
    // Only a counted total yields a real last page: dividing a count the backend stopped
    // incrementing would present its ceiling as a measurement.
    const lastPage = response.count_is_exact && response.count > 0 ? reachablePages : undefined;
    // Matches exist past this page when the backend stopped counting, or when the pages up to and
    // including this one, at the size served, end before the total. Keyed on the page's offset,
    // never on the rows it delivered: a row left off for an unservable code shortens the page
    // without leaving anything beyond it.
    const moreBeyond = !response.count_is_exact || response.page * pageSize < response.count;

    if (pageSize < input.page_size) {
      // The rest of what was asked for starts on the next page, so name that call when one holds
      // matches and can be requested.
      const firstNext = response.page * pageSize + 1;
      const lastNext = (response.page + 1) * pageSize;
      const next =
        response.page < reachablePages
          ? ` Pages are counted at that size: request page ${response.page + 1} for results ${firstNext}–${response.count_is_exact ? Math.min(lastNext, response.count) : lastNext}.`
          : '';
      ctx.enrich({
        page_size_capped: `page_size ${input.page_size} is above the ${pageSizeCap} results one call returns${textRouted ? '' : ' on a search by tag filters alone'}; this page was served at page_size ${pageSize}.${next}`,
      });
    }

    const counted = facets.length > 0 ? facetSummary(facets, response) : undefined;
    const brandNote = readAsBrandNote(brand);
    // A lone stop word can narrow matches by itself. Only a second clause changes that,
    // and the index does not report which words it required. Facets and sorting add no clause.
    const words = textIndexAnswered && query ? queryWords(query) : [];
    const stopNote =
      words.length && (hasFilter || words.length > 1) && words.every(isStopWord)
        ? `The text index received only stop words in query ("${words.join(' ')}"). They ${input.sort_by ? 'may not narrow' : 'may affect relevance without narrowing'} the matches. Use categories_tag or ingredients_tag to require a category or ingredient.`
        : '';
    const withdrawalNote =
      textIndexAnswered &&
      !nothingMatched &&
      query &&
      !hasFilter &&
      words.every(optionalOnTextIndex)
        ? 'These results and counts may include withdrawn products because excluding them could broaden this query.'
        : '';
    // The last notice wins, so include every note in the same notice or truncation guidance.
    const withNotes = (notice = '') =>
      [notice, brandNote, counted?.note, stopNote, withdrawalNote].filter(Boolean).join(' ');

    if (response.products.length === 0 && response.dropped > 0) {
      // Every match on this page was left off, for a code no product lookup can serve. The page is
      // not past the end, and the search is matching rows, so neither notice applies. Truncation
      // follows the same offset rule as a page that kept its rows.
      const notice = withNotes(
        [
          `Page ${response.page} lists no products:`,
          omittedSentence(response.dropped),
          emptyPageNextStep(response.page, reachablePages),
        ].join(' '),
      );
      if (moreBeyond) {
        ctx.enrich.truncated({ shown: response.page_count, cap: pageSize, guidance: notice });
      } else {
        ctx.enrich.notice(notice);
      }
    } else if (response.products.length === 0 && response.count > 0) {
      // An empty page inside a positive result set is an exhausted page, not a zero-match search.
      // Both backends reach it with an ordinary HTTP 200, so nothing upstream distinguishes the
      // two — telling the caller to broaden filters that are matching products would be wrong.
      const single = response.count === 1;
      // A page past the live tag path's bound, answered from the live count, can sit beyond matches
      // that no page this search can request holds, so the bound then names how far it reaches.
      const bound =
        lastPage === undefined
          ? `The backend stopped counting at ${response.count} matches, so there is no exact last page — request an earlier page.`
          : lastPage * pageSize < response.count
            ? `Request page ${lastPage} or lower — at page_size ${pageSize} that reaches the first ${lastPage * pageSize} of the ${response.count} matches — or narrow the filters or change sort_by to bring the products you need forward.`
            : `Request page ${lastPage} or lower to reach ${single ? 'it' : 'them'}.`;

      ctx.enrich.notice(
        withNotes(
          `Page ${response.page} is past the end of this result set — ${response.count} ${single ? 'matching product exists' : 'matching products exist'}, but no page this deep holds any. ${bound}`,
        ),
      );
    } else if (response.products.length === 0) {
      // Echoed as given but trimmed, and only when sent: a blank value never reaches a backend.
      const filterParts: string[] = [];
      const pushEcho = (label: string, value: string | readonly string[] | undefined) => {
        for (const entry of tagValues(value)) filterParts.push(`${label}="${entry}"`);
      };
      pushEcho('query', query);
      pushEcho('category', input.categories_tag);
      pushEcho('brand', input.brands_tag);
      pushEcho('store', store);
      pushEcho('packager_code', mark);
      pushEcho('label', input.labels_tag);
      pushEcho('origin', input.origins_tag);
      pushEcho('allergen', input.allergens_tag);
      pushEcho('trace', input.traces_tag);
      pushEcho('additive', input.additives_tag);
      pushEcho('ingredients_analysis', input.ingredients_analysis_tag);
      pushEcho('ingredient', input.ingredients_tag);
      if (input.facet_filter)
        filterParts.push(`facet_filter.${input.facet_filter.facet}="${input.facet_filter.value}"`);
      // A grade filter matches any of its values: nutriscore="a" or "b".
      for (const { label, values } of grades) {
        filterParts.push(`${label}=${values.map((value) => `"${value}"`).join(' or ')}`);
      }
      pushEcho('country', input.countries_tag);
      for (const { key, label } of EXCLUSION_FILTERS) pushEcho(label, input[key]);
      if (ingredientsEntered) filterParts.push('ingredients_entered=true');
      for (const filter of nutrientFilters) {
        filterParts.push(
          `nutrient="${filter.nutrient}${NUTRIENT_OPERATOR_SYMBOLS[filter.operator]}${filter.value}"`,
        );
      }

      const originNote = [
        store ? ' Products with no store reported cannot match.' : '',
        mark ? ' Products with no packager code recorded cannot match.' : '',
        sentTags.some(({ key }) => key === 'origins_tag')
          ? ' Products with no origin entered cannot match. Every requested origin must be listed.'
          : '',
      ].join('');
      // A value the vocabulary confirmed, and a brand the mirror holds or whose Open Food Facts
      // entry lists other names, is a name that holds a comma, not a list.
      const listedTags = sentTags.filter(({ key, given, canonical }) =>
        key === 'brands_tag'
          ? heldBrand === undefined && brandKeys(given).length === 1
          : canonical?.resolution !== 'vocabulary',
      );
      const echo = `No products found for ${filterParts.join(', ')}.${originNote}${listedTags.map((tag) => readAsOneNote(tag, tagValues(input[tag.key]))).join('')}`;
      /**
       * off_browse_taxonomy settles only a tag ID the search sent unconfirmed, which a caller can
       * hold wrong: an inclusion tag filter or the additive sent as given (no ready mirror checked
       * it) or that no vocabulary entry confirmed. A confirmed value went under its entry's ID
       * already, a grade or ingredients analysis comes from a closed list, and an exclusion was
       * confirmed before the search. off_browse_taxonomy holds no brands, so a brand's spelling is
       * the caller's to check, and how it is matched is named.
       */
      const browsable = sentTags.some(
        ({ key, canonical }) => key !== 'brands_tag' && canonical?.resolution !== 'vocabulary',
      );
      // The live search gets a brand it would split or cut under its keys alone (`brandLiveIds`).
      const readLive = !textRouted && !fallback && response.source === 'off_api';
      const brandMatch =
        brand === undefined
          ? ''
          : ` A brand is matched ${readLive && breaksLiveSearch(brand) ? BRAND_KEY_REASON : BRAND_MATCH_REASON}.`;
      // How a query's words are matched, on the text index and on the mirror alike.
      const queryCauses: string[] = [];
      if (query) {
        if (!stopNote) {
          queryCauses.push(
            'A required word missing from the product name and generic name rules out a product. Try fewer or different words and express a category, label, or brand as categories_tag, labels_tag, or brands_tag.',
          );
        }
        // A field name can itself be a stop word.
        const fieldName = /([\p{L}_]+):/u.exec(query)?.[1];
        if (fieldName) {
          queryCauses.push(
            `query treats "${fieldName}" as text, never as field:value syntax. Put a field constraint in its filter input instead (brands_tag, categories_tag, nutrition_grade, …).`,
          );
        }
      }
      if (textRouted && response.source === 'off_mirror') {
        // The mirror answered a text-routed search: every value was confirmed, and its nutrient
        // values are the record's own, so neither the text index's coverage nor its lag applies,
        // and no drop-and-compare route is needed — off_compare_products reads the same figures.
        const causes = [...queryCauses];
        if (nutrientFilters.length > 0) {
          causes.push(
            `The nutrient constraints (${constraintEcho(nutrientFilters)}) were compared as given against the values stored with each record, and a product storing no value for a constrained nutrient does not match; relax or drop a bound to widen the result.`,
          );
        }
        if (tagPathFilters)
          causes.push(`Every tag filter must hold; remove some to widen the result.${brandMatch}`);
        causes.push(
          "This server's local copy of the export reflects edits through mirror_as_of, so a product contributed since is missing; call off_get_product when the barcode is known.",
        );
        ctx.enrich.notice(withNotes(`${echo} ${causes.join(' ')}`));
      } else if (!textIndexAnswered) {
        // A tag-only search, read live or from the mirror, gets the tag path's notice, never the
        // text index's causes or its nutrient route.
        const check = browsable
          ? brand === undefined
            ? ', check tag IDs via off_browse_taxonomy,'
            : ", check the other tag IDs via off_browse_taxonomy and the brand's spelling,"
          : brand === undefined
            ? ''
            : ", check the brand's spelling,";
        ctx.enrich.notice(
          withNotes(`${echo} Try broader terms${check} or remove some filters.${brandMatch}`),
        );
      } else {
        // A text-path zero has three possible causes, and the caller needs the ones that apply to
        // this search named: a word no product carries, a tag value matched exactly, and index
        // lag, or, for a nutrient constraint, the index's coverage — a text search that matched
        // nothing is not evidence the product is absent from Open Food Facts.
        const causes = [...queryCauses];
        if (sentTags.length > 0) {
          const unconfirmed = sentTags.flatMap(({ key, label, given, sent, canonical }) => {
            const reason =
              key === 'brands_tag'
                ? BRAND_MATCH_REASON
                : canonical?.resolution === 'normalized'
                  ? unconfirmedTagReason(canonical)
                  : undefined;
            if (reason === undefined) return [];
            const asSent =
              sent.length === 1 && sent[0] === given
                ? ''
                : ` was sent as ${sent.map((id) => `"${id}"`).join(' or ')}`;
            return [`${label}="${given}"${asSent} (${reason})`];
          });
          // Every value is canonicalized on this path, so `browsable` is a value the vocabulary left
          // unconfirmed; the brand is named above with how it is matched.
          const browse = !browsable
            ? ''
            : brand === undefined
              ? ' Check tag IDs via off_browse_taxonomy.'
              : ' Check the other tag IDs via off_browse_taxonomy.';
          causes.push(
            `Tag values are matched exactly on this path${unconfirmed.length > 0 ? `: ${unconfirmed.join('; ')}` : ''}.${browse}`,
          );
        }
        if (nutrientFilters.length > 0) {
          // The re-run is routed as this search was, less its constraints, so the route names
          // where this server answers it. Facets alone would hold it to this index, and count
          // candidates rather than answers, so a re-run only they keep here drops them too.
          const rerun: NutrientRerun = takesTextRoute({
            ...input,
            nutrient_filters: undefined,
            facets: undefined,
          })
            ? { served: 'text_index', past: liveRoute.note }
            : tagPathFilters
              ? {
                  served: 'tag_path',
                  without: facets.length > 0 ? 'nutrient_filters and facets' : 'nutrient_filters',
                }
              : { served: 'no_filters' };
          causes.push(nutrientRoute(nutrientFilters, rerun));
        } else if (fallback) {
          causes.push('Try broader filters or call off_get_product if you know the barcode.');
        } else {
          causes.push(
            `The text index may not hold recently contributed products, so an empty result here does not settle whether a matching product has been contributed: ${liveRoute.advice}, or call off_get_product when the barcode is known.`,
          );
        }
        ctx.enrich.notice(withNotes(`${echo} ${causes.join(' ')}`));
      }
    } else if (moreBeyond) {
      // Disclose when matches exist past this page. A final page — every match up to the total
      // already paged through — carries no disclosure, like a single-page result.
      let position: string;
      if (!response.count_is_exact) {
        // totalPages is derived from a count the backend stopped incrementing, so stating it would
        // dress the ceiling up as a measured figure. Only the reachable bound is knowable here.
        position =
          `Page ${response.page} of ${reachablePages} reachable pages — the backend stopped counting at ` +
          `${response.count} matches, so more exist than it will either count or serve.`;
      } else if (reachablePages < totalPages) {
        position =
          `Page ${response.page} of ${reachablePages} reachable pages — ${totalPages} pages of matches exist, ` +
          (response.source === 'off_mirror'
            ? `but this server's local copy of the export serves only the first ${MIRROR_SEARCH_RESULT_WINDOW} results.`
            : textRouted
              ? `but text search serves only the first ${TEXT_SEARCH_RESULT_WINDOW} results.`
              : `but a search by tag filters alone is served through page ${TAG_SEARCH_MAX_PAGE} only.`);
      } else {
        position = `Page ${response.page} of ${totalPages}.`;
      }

      // Matches exist beyond this page, so a page at or past the reachable bound means the bound
      // cut the result set.
      let nextStep: string;
      const total = response.count_is_exact ? response.count : undefined;
      const window =
        response.source === 'off_mirror' ? MIRROR_SEARCH_RESULT_WINDOW : TEXT_SEARCH_RESULT_WINDOW;
      // A search by tag filters alone read live has a page bound, not a result window.
      const tail =
        textRouted || response.source === 'off_mirror' ? windowTail(pageSize, window, total) : '';
      if (response.page < reachablePages) {
        nextStep = 'Use the page parameter to fetch subsequent pages.';
      } else if (tail) {
        // A smaller page_size reaches the matches this one's last whole page stops short of.
        const rest =
          total !== undefined && total <= window
            ? ''
            : ` Past those, ${textIndexAnswered ? 'add filters so the products you need rank higher' : 'narrow the filters or change sort_by to reach other products'}.`;
        nextStep = `That is as deep as page_size ${pageSize} reaches. ${tail}${rest}`;
      } else if (textIndexAnswered && !fallback) {
        // Already at the deepest page this backend serves. Pointing at the page parameter here
        // would send the caller into the rejection the pre-flight check exists to prevent.
        nextStep =
          'That is as deep as text search paginates — add filters so the products you need rank higher instead of paging further.';
      } else if (textRouted) {
        nextStep =
          "That is as deep as a search of this server's local copy of the export paginates — narrow the filters or change sort_by to reach other products.";
      } else {
        nextStep =
          'That is as deep as a tag-only search paginates — narrow the filters or change sort_by to reach other products.';
      }

      ctx.enrich.truncated({
        shown: response.page_count,
        cap: pageSize,
        guidance: withNotes(`${position} ${nextStep}`),
      });
    } else if (withNotes()) {
      ctx.enrich.notice(withNotes());
    }

    const allergies = searchesAllergies(initial.searchParams);
    const products = response.products.map((p) => {
      const completeness = completenessScore(p.completeness);
      return {
        barcode: p.code,
        ...(p.product_name && { product_name: p.product_name }),
        ...(p.brands && { brands: p.brands }),
        // An empty quantity is one not yet entered, like an absent one.
        ...(typeof p.quantity === 'string' && p.quantity !== '' && { quantity: p.quantity }),
        ...(p.nutriscore_grade && { nutriscore_grade: p.nutriscore_grade }),
        ...(typeof p.nova_group === 'number' && { nova_group: p.nova_group }),
        ...(p.ecoscore_grade && { ecoscore_grade: p.ecoscore_grade }),
        ...(p.categories_tags && { categories_tags: p.categories_tags }),
        ...(allergies && Array.isArray(p.allergens_tags) && { allergens_tags: p.allergens_tags }),
        ...(allergies && Array.isArray(p.traces_tags) && { traces_tags: p.traces_tags }),
        ...(completeness !== undefined && { completeness }),
        ...recordDates(p),
        ...withdrawal(p),
        ...(p.indexed_nutriments && { indexed_nutriments: p.indexed_nutriments }),
      };
    });

    return {
      total: response.count,
      total_is_lower_bound: !response.count_is_exact,
      page: response.page,
      page_size: pageSize,
      page_count: response.page_count,
      ...(lastPage !== undefined && { last_page: lastPage }),
      ...(response.dropped > 0 && { omitted: response.dropped }),
      source: response.source,
      ...(response.source === 'off_mirror' && { mirror_as_of: response.mirrorAsOf }),
      ...(response.textIndexAsOf !== undefined && { text_index_as_of: response.textIndexAsOf }),
      // Left out when none could be read: an empty object would pass for an answer.
      ...(counted && Object.keys(counted.facets).length > 0 && { facets: counted.facets }),
      ...(allergies &&
        products.length > 0 && {
          allergy_note:
            'Allergens and traces come from the revision searched, which can lag the live record. Missing or empty lists do not establish absence. Check ingredients_text with off_get_product for untagged ingredients.',
        }),
      products,
    };
  },

  format: (result) => {
    /** The page every header names, an empty one included, so a text client can repeat the call. */
    const paging = `${result.page_size} per page, showing ${result.page_count}`;
    const source = [
      sourceLine(result.source, result.mirror_as_of),
      ...(result.text_index_as_of === undefined
        ? []
        : [`**Text index as of:** ${result.text_index_as_of}`]),
    ].join('\n');
    /** Under the header of every page, an empty one included: the counts cover all the matches. */
    const facets = facetLines(result.facets);
    if (result.products.length === 0 && result.total === 0) {
      // What to try next depends on the filters, which format() never sees: the handler's notice,
      // on both surfaces, names it for every empty answer, so this block carries only the result.
      return [
        {
          type: 'text' as const,
          text: [
            `**No products found** (total: ${result.total}, page ${result.page}, ${paging})`,
            ...facets,
            '',
            source,
          ].join('\n'),
        },
      ];
    }

    const totalLabel = `${result.total}${result.total_is_lower_bound ? '+' : ''} ${result.total === 1 ? 'total product' : 'total products'}`;
    /** The clipped-total caveat, rendered wherever a total is shown so neither branch flattens it. */
    const lowerBoundCaveat = `*At least ${result.total} products match — Open Food Facts stops counting there and does not report the true total. Add filters for an exact count.*`;

    if (result.products.length === 0 && result.omitted !== undefined) {
      const leftOff = [
        `**Page ${result.page}${result.last_page === undefined ? '' : ` of ${result.last_page}`} lists no products** (${totalLabel}, ${paging})`,
        `*${omittedSentence(result.omitted)}*`,
      ];
      if (result.total_is_lower_bound) leftOff.push(lowerBoundCaveat);
      leftOff.push(...facets);
      // The handler's reachable bound, rebuilt from the output: last_page when the count is exact,
      // and otherwise the text backend's result window — only that backend stops counting.
      const reachable =
        result.last_page ??
        Math.min(
          Math.ceil(result.total / result.page_size),
          Math.floor(TEXT_SEARCH_RESULT_WINDOW / result.page_size),
        );
      // At the tag boundary an inexact total alone cannot distinguish a text query from
      // a tag fallback. The handler's notice carries the backend-specific next step.
      if (!result.total_is_lower_bound || result.page !== TAG_SEARCH_MAX_PAGE) {
        leftOff.push('', emptyPageNextStep(result.page, reachable));
      }
      leftOff.push('', source);
      return [{ type: 'text' as const, text: leftOff.join('\n') }];
    }

    if (result.products.length === 0) {
      // A positive total with an empty page is an exhausted page. Preserve the total, say which
      // page holds results, and say nothing about broadening filters that are matching products.
      const exhausted = [
        `**Page ${result.page} is past the end of this result set** (${totalLabel}, ${paging})`,
      ];
      if (result.total_is_lower_bound) exhausted.push(lowerBoundCaveat);
      exhausted.push(
        ...facets,
        '',
        result.last_page === undefined
          ? 'Open Food Facts stopped counting before the end of the matches, so there is no exact last page — request an earlier page.'
          : result.last_page * result.page_size < result.total
            ? `Request page ${result.last_page} or lower — at page_size ${result.page_size} that reaches the first ${result.last_page * result.page_size} of the ${result.total} matches.`
            : `Request page ${result.last_page} or lower to reach the matching ${result.total === 1 ? 'product' : 'products'}.`,
        '',
        source,
      );
      return [{ type: 'text' as const, text: exhausted.join('\n') }];
    }

    const lines: string[] = [
      `**${totalLabel}** (page ${result.page}${result.last_page === undefined ? '' : ` of ${result.last_page}`}, ${paging})`,
    ];
    if (result.total_is_lower_bound) {
      lines.push(lowerBoundCaveat);
    }
    if (result.omitted !== undefined) lines.push(`*${omittedSentence(result.omitted)}*`);
    lines.push(...facets, '');
    if (result.allergy_note) lines.push(result.allergy_note, '');

    for (const p of result.products) {
      // Every value on a result row comes from the upstream record, the barcode included — it is
      // the record's own `code`, not the caller's input — so all of them are escaped.
      lines.push(
        `### ${p.product_name === undefined ? 'Unknown product' : mdInline(p.product_name)}`,
      );
      lines.push(`**Barcode:** ${mdInline(p.barcode)}`);
      if (p.brands) lines.push(`**Brand:** ${mdInline(p.brands)}`);
      if (p.quantity) lines.push(`**Quantity:** ${mdInline(p.quantity)}`);

      const scores: string[] = [];
      if (p.nutriscore_grade) scores.push(`Nutri-Score: ${mdInline(p.nutriscore_grade)}`);
      if (p.nova_group !== undefined) scores.push(`NOVA: ${p.nova_group}`);
      if (p.ecoscore_grade) scores.push(`Green-Score: ${mdInline(p.ecoscore_grade)}`);
      if (scores.length > 0) lines.push(`**Scores:** ${scores.join(' | ')}`);

      if (p.categories_tags && p.categories_tags.length > 0) {
        // Rendered in full — structuredContent already carries every tag, so slicing here only
        // left text-only clients with a short list they had no way to complete.
        lines.push(`**Categories:** ${p.categories_tags.map(mdInline).join(', ')}`);
      }
      if (result.allergy_note) {
        const list = (tags: string[] | undefined) =>
          tags === undefined
            ? 'unavailable'
            : tags.length === 0
              ? '[]'
              : tags.map(mdInline).join(', ');
        const none = p.traces_tags?.length === 1 && p.traces_tags[0] === 'en:none';
        lines.push(
          `**Allergens:** ${list(p.allergens_tags)}`,
          `**Traces:** ${list(p.traces_tags)}${none ? ' (label declares no traces)' : ''}`,
        );
      }
      if (p.indexed_nutriments) {
        const values = Object.entries(p.indexed_nutriments).map(
          ([key, value]) => `${key} ${value} ${indexedUnit(key)}`,
        );
        lines.push(
          `**Indexed per 100 g, or per 100 ml for liquids:** ${values.length > 0 ? values.join(', ') : 'none returned for the constrained nutrients'}`,
        );
      }
      if (p.completeness !== undefined) {
        lines.push(`**Data completeness:** ${completenessLabel(p.completeness)}`);
      }
      const withdrawn = withdrawalLine(p);
      if (withdrawn) lines.push(withdrawn);
      const dates = recordDatesLine(p);
      if (dates) lines.push(dates);
      lines.push('');
    }

    lines.push(source, '*Data: Open Food Facts (ODbL 1.0)*');

    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
