/**
 * @fileoverview Tests for off_search_products tool.
 * @module tests/mcp-server/tools/definitions/search-products.tool.test
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Partial mock: only the service accessor is stubbed. TEXT_SEARCH_RESULT_WINDOW comes through from
// the real module so the handler's page bound and these assertions can never drift apart.
vi.mock('@/services/openfoodfacts/openfoodfacts-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/openfoodfacts/openfoodfacts-service.js')>()),
  getOpenFoodFactsService: vi.fn(),
}));

import { offCompareProductsTool } from '@/mcp-server/tools/definitions/compare-products.tool.js';
import { offSearchProductsTool } from '@/mcp-server/tools/definitions/search-products.tool.js';
import { TagIds } from '@/services/mirror/mirror-ingester.js';
import {
  encodeCheckpoint,
  NAMES_FTS,
  openMirrorStore,
  writeMirrorLoad,
} from '@/services/mirror/mirror-store.js';
import { buildMirrorRecord } from '@/services/mirror/record-builder.js';
import {
  BudgetExhaustedError,
  getOpenFoodFactsService,
  OpenFoodFactsService,
  TEXT_SEARCH_RESULT_WINDOW,
} from '@/services/openfoodfacts/openfoodfacts-service.js';
import { TEXT_SEARCH_LANGS } from '@/services/openfoodfacts/text-search-langs.js';
import { NUTRIENT_FIELDS } from '@/services/openfoodfacts/types.js';
import { initTaxonomyService } from '@/services/taxonomy/taxonomy-service.js';
import { mdInline } from '@/utils/markdown.js';
import {
  TAG_SEARCH_EMPTY,
  TAG_SEARCH_HITS,
  TEXT_SEARCH_EMPTY,
  TEXT_SEARCH_HITS,
} from '../../../fixtures/upstream-envelopes.js';

const mockSearchProducts = vi.fn();
/**
 * The live taxonomy lookup under the real taxonomy service. Answers no suggestions by default, so
 * a tag value the offline sample does not hold reaches the search normalized.
 */
const mockSuggestTaxonomy = vi.fn();
/**
 * The term the known-present check asks each live facet's vocabulary for, keyed by the taxonomy
 * name it is sent under, live 2026-11-30 one option each.
 */
const KNOWN_TERMS: Record<string, string> = {
  categories: 'skyr',
  labels: 'demeter',
  allergens: 'kiwi',
  additives: 'e171',
  countries: 'kenya',
  origins: 'italy',
  ingredients: 'inulin',
};
/**
 * A facet's answer to its known term, the lookup the taxonomy service makes when another comes
 * back empty, so an empty answer reads as a real miss rather than a silent vocabulary. Any other
 * term answers nothing.
 */
function knownTermAnswer(taxonomy: string, term: string): { id: string; name: string }[] {
  return Object.hasOwn(KNOWN_TERMS, taxonomy) && KNOWN_TERMS[taxonomy] === term
    ? [{ id: `en:${term}`, name: term }]
    : [];
}
/** Whether the local mirror is ready. False by default, the answer with `OFF_MIRROR_PATH` unset. */
const mockMirrorReady = vi.fn();
/** Whether the ready mirror's last full load indexed Green-Score. False by default. */
const mockMirrorIndexesGreenScore = vi.fn();
/** Whether the ready mirror's last full load keyed every brand. True by default. */
const mockMirrorIndexesBrandKeys = vi.fn();
/** Whether the ready mirror's last full load indexed the ingredients-completed state. False by default. */
const mockMirrorIndexesIngredientsState = vi.fn();
/** The brand keys the ready mirror holds products under. Every key asked for, by default. */
const mockMirrorHeldBrand = vi.fn();

/** Create the contract-bearing context wired by the production handler factory. */
function createToolContext() {
  return createMockContext({ errors: offSearchProductsTool.errors });
}

/** Return the first text block produced by the tool formatter. */
function firstText(blocks: ReturnType<NonNullable<typeof offSearchProductsTool.format>>): string {
  const block = blocks[0];
  if (block?.type !== 'text') throw new Error('Expected the formatter to return text.');
  return block.text;
}

/** Capture an expected handler rejection without widening it with the success type. */
async function captureError(value: unknown | Promise<unknown>): Promise<unknown> {
  try {
    await value;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the handler to reject.');
}

/**
 * Stubs one service response, filling the envelope fields a case doesn't set. `count_is_exact`
 * defaults to true because leaving it out reaches the handler as `undefined`, which reads as a
 * clipped count and flips `total_is_lower_bound` in cases that never meant to exercise it.
 * `dropped` defaults to 0, the service's answer for a page whose codes are all servable. A served
 * live answer is the default outcome.
 */
function mockSearch(
  result: { count: number; products: unknown[] } & Record<string, unknown>,
): void {
  mockSearchProducts.mockResolvedValue({
    status: 'served',
    source: 'off_api',
    count_is_exact: true,
    dropped: 0,
    ...result,
  });
}

/** Concatenates every text block of a `runToolContract` result — format() output plus trailer. */
function contractText(result: { content?: { type: string; text?: string }[] }): string {
  return (result.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');
}

/**
 * The recovery hint on a `runToolContract` error envelope. A declared hint reaches the wire through
 * the framework's fill, which a direct `handler(...)` call skips, so hint assertions go through
 * the contract runner.
 */
function contractHint(result: { structuredContent?: unknown }): string {
  const { error } = (result.structuredContent ?? {}) as {
    error?: { data?: { recovery?: { hint?: string } } };
  };
  return error?.data?.recovery?.hint ?? '';
}

/** A node of the advertised output JSON Schema, narrowed to what these tests read. */
type SchemaNode = {
  description?: string;
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
};

/** The advertised schema of one `products` row's fields. */
function rowSchema(): Record<string, SchemaNode> {
  const root = z.toJSONSchema(offSearchProductsTool.output) as SchemaNode;
  return root.properties?.products?.items?.properties ?? {};
}

/** Reads a field's rendered `.describe()` text off the tool's advertised input schema. */
function inputDescription(field: string): string {
  const { shape } = offSearchProductsTool.input as unknown as {
    shape: Record<string, { description?: string }>;
  };
  return shape[field]?.description ?? '';
}

describe('off_search_products', () => {
  let ctx: ReturnType<typeof createToolContext>;

  beforeEach(() => {
    mockSearchProducts.mockReset();
    mockSuggestTaxonomy.mockReset();
    mockSuggestTaxonomy.mockImplementation(async (taxonomy: string, term: string) =>
      knownTermAnswer(taxonomy, term),
    );
    mockMirrorReady.mockReset();
    mockMirrorReady.mockResolvedValue(false);
    mockMirrorIndexesGreenScore.mockReset();
    mockMirrorIndexesGreenScore.mockResolvedValue(false);
    mockMirrorIndexesBrandKeys.mockReset();
    mockMirrorIndexesBrandKeys.mockResolvedValue(true);
    mockMirrorIndexesIngredientsState.mockReset();
    mockMirrorIndexesIngredientsState.mockResolvedValue(false);
    mockMirrorHeldBrand.mockReset();
    mockMirrorHeldBrand.mockImplementation(async (keys: readonly string[]) =>
      keys.length > 0 ? [...keys] : undefined,
    );
    vi.mocked(getOpenFoodFactsService).mockReturnValue({
      mirrorReady: mockMirrorReady,
      mirrorIndexesGreenScore: mockMirrorIndexesGreenScore,
      mirrorIndexesBrandKeys: mockMirrorIndexesBrandKeys,
      mirrorIndexesIngredientsState: mockMirrorIndexesIngredientsState,
      mirrorHeldBrand: mockMirrorHeldBrand,
      searchProducts: mockSearchProducts,
      suggestTaxonomy: mockSuggestTaxonomy,
    } as never);
    // A fresh taxonomy service per test, so its in-process resolution cache never carries over.
    initTaxonomyService();
    ctx = createToolContext();
  });

  describe('optional form selectors and page size (#119, #134)', () => {
    const blanks: Record<string, string> = {
      nutrition_grade: '',
      nova_group: '',
      ecoscore_grade: '',
      ingredients_analysis_tag: '',
      sort_by: '',
    };

    it.each(Object.keys(blanks))('ignores an empty %s but rejects a bad option', async (field) => {
      mockSearch({ count: 0, products: [], page: 1, page_size: 20, page_count: 0 });
      const omitted = await runToolContract(offSearchProductsTool, { query: 'oats' });
      const blank = await runToolContract(offSearchProductsTool, { query: 'oats', [field]: '' });
      expect(blank.isError).toBeFalsy();
      expect(blank.structuredContent).toEqual(omitted.structuredContent);
      expect(contractText(blank)).toBe(contractText(omitted));
      const invalid = await runToolContract(offSearchProductsTool, {
        query: 'oats',
        [field]: 'bogus',
      });
      expect(invalid.isError).toBe(true);
      expect(contractText(invalid)).toContain(field);
      expect(mockSearchProducts).toHaveBeenCalledTimes(2);
    });

    it('still requires a filter and refuses blank grade members', async () => {
      expect(
        (await runToolContract(offSearchProductsTool, blanks)).structuredContent,
      ).toMatchObject({
        error: { data: { reason: 'no_filters' } },
      });
      for (const field of ['nutrition_grade', 'nova_group', 'ecoscore_grade']) {
        const invalid = await runToolContract(offSearchProductsTool, {
          query: 'oats',
          [field]: [''],
        });
        expect(invalid.isError).toBe(true);
        expect(contractText(invalid)).toContain(field);
      }
      expect(mockSearchProducts).not.toHaveBeenCalled();
    });

    it.each([
      [{ query: 'oats' }, 3, 3],
      [{ categories_tag: 'en:breakfast-cereals' }, 101, 100],
      [{ query: 'oats' }, 1001, 1000],
    ] as const)('applies the same paging to %j with limit %i', async (filter, limit, served) => {
      mockSearch({ count: 0, products: [], page: 2, page_size: served, page_count: 0 });
      const bySize = await runToolContract(offSearchProductsTool, {
        ...filter,
        page: 2,
        page_size: limit,
      });
      const form = { ...filter, page: 2, limit, ...blanks };
      const byLimit = await runToolContract(offSearchProductsTool, form);
      expect(byLimit.isError).toBeFalsy();
      expect(mockSearchProducts).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ page: 2, page_size: served }),
        expect.anything(),
      );
      expect(byLimit.structuredContent).toEqual(bySize.structuredContent);
      expect(contractText(byLimit)).toBe(contractText(bySize));
    });

    it.each([{ limit: 0 }, { limit: 1.5 }, { limit: 3, page_size: 2 }, { limit: 3, page_size: 3 }])(
      'refuses invalid or conflicting counts %j before search',
      async (counts) => {
        const result = await runToolContract(offSearchProductsTool, { query: 'oats', ...counts });
        expect(result.structuredContent).toMatchObject({ error: { code: -32602 } });
        expect(mockSearchProducts).not.toHaveBeenCalled();
      },
    );
  });

  describe('live tag results (#111, #113)', () => {
    const original = global.fetch;
    const calls: URL[] = [];
    const posts: Record<string, unknown>[] = [];
    function install(
      status: number,
      text: unknown = TEXT_SEARCH_HITS,
      budget = 10,
      live: unknown = TAG_SEARCH_HITS,
    ) {
      vi.mocked(getOpenFoodFactsService).mockReturnValue(
        new OpenFoodFactsService({
          baseUrl: 'https://world.openfoodfacts.org',
          rateLimitProduct: 1,
          rateLimitSearch: 1,
          rateLimitTextSearch: budget,
          rateLimitTaxonomy: 10,
          clampLimits: true,
        }),
      );
      initTaxonomyService();
      global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = new URL(String(input));
        calls.push(url);
        if (url.pathname === '/api/v2/search')
          return status === 200
            ? Response.json(live)
            : new Response('<html>Unavailable</html>', { status });
        if (url.pathname === '/autocomplete') {
          const q = url.searchParams.get('q');
          const id = q === 'cookies' ? 'en:biscuits' : q === 'US' ? 'en:united-states' : `en:${q}`;
          return Response.json({ options: q === 'unknown' ? [] : [{ id, text: q }] });
        }
        const body = JSON.parse(String(init?.body));
        posts.push(body);
        return Response.json(body.q ? text : { hits: [{ last_modified_t: 1700000000 }] });
      }) as typeof fetch;
    }
    afterEach(() => {
      global.fetch = original;
      calls.length = posts.length = 0;
    });

    it('hands the first HTML 503 to the index with all filter groups and the served page', async () => {
      install(503, { ...TEXT_SEARCH_HITS, page: 2, count: 1200 });
      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'cookies',
        labels_tag: ['en:organic', 'en:fair-trade'],
        brands_tag: 'Lindt',
        countries_tag: 'US',
        exclude_allergens: ['en:milk'],
        exclude_traces: ['en:nuts'],
        ingredients_entered: true,
        additives_tag: 'E322',
        ingredients_analysis_tag: 'en:vegan',
        nutrition_grade: ['a', 'b'],
        nova_group: ['1', '2'],
        ecoscore_grade: ['d', 'e'],
        page: 2,
        page_size: 110,
        sort_by: 'created_t',
      });
      expect(calls.filter((url) => url.pathname === '/api/v2/search')).toHaveLength(1);
      expect(posts[0]).toMatchObject({ page: 2, page_size: 100, sort_by: '-created_t' });
      for (const clause of [
        'categories:"en:biscuits"',
        'labels:"en:organic"',
        'labels:"en:fair-trade"',
        '"xx:lindt"',
        'countries:"en:united-states"',
        '-allergens:"en:milk"',
        '-traces:"en:nuts"',
        'states:"en:ingredients-completed"',
        'additives:"en:e322"',
        'ingredients_analysis_tags:"en:vegan"',
        'nutriscore_grade:(a OR b)',
        'nova_group:(1 OR 2)',
        'environmental_score_grade:(d OR e)',
      ])
        expect(posts[0]?.q).toContain(clause);
      expect(result.structuredContent).toMatchObject({
        source: 'off_api',
        page: 2,
        page_size: 100,
        last_page: 10,
        text_index_as_of: '2023-11-14T22:13:20.000Z',
        text_index_snapshot: expect.stringMatching(/503.*lag/),
        exclusion_coverage: expect.stringContaining('ingredients_entered'),
      });
      expect(contractText(result)).toContain('503');
      expect(contractText(result)).toContain('2023-11-14T22:13:20.000Z');
    });

    it.each([200, 503])('keeps packager and store spelling matches on HTTP %i', async (status) => {
      const rows = [
        { code: '4056489030317', stores: ['Lidl'] },
        { code: '3421557501524', stores: ['Carefour', 'lidl'] },
        { code: '20290443', stores: ['LIDL'] },
      ];
      install(status, { ...TEXT_SEARCH_HITS, hits: rows, count: 3 }, 10, {
        ...TAG_SEARCH_HITS,
        products: rows.map(({ code, stores }) => ({ code, stores_tags: stores })),
        count: 3,
      });
      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:breakfast-cereals',
        labels_tag: 'en:no-gluten',
        store: 'Lidl',
        page_size: 101,
      });
      expect(result.structuredContent).toMatchObject({
        total: 3,
        page_size: 100,
        products: [
          { barcode: '4056489030317' },
          { barcode: '3421557501524' },
          { barcode: '20290443' },
        ],
      });
      expect(
        calls.find((call) => call.pathname === '/api/v2/search')?.searchParams.get('stores_tags'),
      ).toBe('Lidl|lidl|LIDL');
      if (status === 503) expect(posts[0]?.q).toContain('stores:("Lidl" OR "lidl" OR "LIDL")');
      for (const row of rows) expect(contractText(result)).toContain(row.code);
    });

    // Records saved before schema 1004 hold a store as its slug (00001977 `trader-joe-s`,
    // 3760049794298 `magasins-u`), which no change of case or apostrophe reaches.
    it.each([
      ["Trader Joe's", 'trader-joe-s'],
      ['Magasins U', 'magasins-u'],
      ['Intermarché', 'intermarche'],
      ['E.Leclerc', 'e-leclerc'],
    ])('sends a store name with its slug on both routes: %s', async (store, slug) => {
      install(503, TEXT_SEARCH_EMPTY);
      await runToolContract(offSearchProductsTool, { store });
      const sent = calls
        .find((call) => call.pathname === '/api/v2/search')
        ?.searchParams.get('stores_tags')
        ?.split('|');
      expect(sent?.[0]).toBe(store);
      expect(sent).toContain(slug);
      expect(posts[0]?.q).toContain(`"${slug}"`);
      expect(new Set(sent).size).toBe(sent?.length);
    });

    it.each([{ store: 'unknown' }, { packager_code: '...' }])(
      'refuses empty or reserved packager and store keys %j',
      async (input) => {
        install(200);
        const result = await runToolContract(offSearchProductsTool, input);
        expect(result.structuredContent).toMatchObject({
          error: { data: { reason: 'no_searchable_term' } },
        });
        expect(contractText(result)).toContain('store' in input ? 'store' : 'packager_code');
        expect(calls).toHaveLength(0);
      },
    );

    it('preserves packager and store filters on fallback', async () => {
      install(503, TEXT_SEARCH_EMPTY);
      const result = await runToolContract(offSearchProductsTool, {
        packager_code: 'FR 38.409.1 CE',
        store: 'Lidl',
      });
      const url = calls.find((call) => call.pathname === '/api/v2/search');
      expect(url?.searchParams.get('emb_codes_tags')).toBe('fr-38-409-001-ec');
      expect(url?.searchParams.get('stores_tags')).toBe('Lidl|lidl|LIDL');
      expect(posts[0]?.q).toContain('emb_codes:"fr-38-409-001-ec"');
      for (const spelling of ['Lidl', 'lidl', 'LIDL'])
        expect(posts[0]?.q).toContain(`"${spelling}"`);
      expect(contractText(result)).toContain('FR 38.409.1 CE');
      expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining('Lidl') });
    });

    it('sends both packager keys of a mark with a national suffix on both routes', async () => {
      install(503, TEXT_SEARCH_EMPTY);
      const result = await runToolContract(offSearchProductsTool, { packager_code: 'DK M198 EF' });
      const url = calls.find((call) => call.pathname === '/api/v2/search');
      expect(url?.searchParams.get('emb_codes_tags')).toBe('dk-m198-ef|dk-m198-ec');
      expect(posts[0]?.q).toContain('emb_codes:("dk-m198-ef" OR "dk-m198-ec")');
      expect(contractText(result)).toContain('DK M198 EF');
    });

    it.each([
      { store: '-Lidl' },
      { store: 'Lidl|aldi' },
      { packager_code: '<bad>' },
      { packager_code: 'EMB 12, EMB 34' },
    ])('rejects packager and store syntax %j', async (input) => {
      install(200);
      const result = await runToolContract(offSearchProductsTool, input);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'tag_operator' } },
      });
      expect(calls).toHaveLength(0);
    });

    it('requires every origin even without other filters', async () => {
      install(200);
      const result = await runToolContract(offSearchProductsTool, {
        origins_tag: ['en:italy', 'en:spain'],
      });
      expect(calls.at(-1)?.searchParams.get('origins_tags')).toBe('en:italy,en:spain');
      expect(result.structuredContent).toMatchObject({ source: 'off_api' });
    });

    it('does not claim a date or advise repeating identical filters on an empty fallback', async () => {
      install(503, TEXT_SEARCH_EMPTY, 1);
      const result = await runToolContract(offSearchProductsTool, {
        origins_tag: ['unknown', 'en:spain'],
      });
      expect(posts).toHaveLength(1);
      expect(posts[0]?.q).toBe('origins:"en:unknown" origins:"en:spain" -obsolete:true');
      expect(result.structuredContent).toMatchObject({
        total: 0,
        notice: expect.stringContaining('origin="unknown" was sent as "en:unknown"'),
        text_index_snapshot: expect.stringContaining('HTTP 503'),
      });
      expect(result.structuredContent).not.toHaveProperty('text_index_as_of');
      expect(contractText(result)).toContain('no origin entered');
      expect(contractText(result)).toContain('matched exactly');
      expect(contractText(result)).not.toMatch(/re-run|without query|Text index as of/);
    });

    it.each([true, false])(
      'keeps the tag bound on page 10 with a lower-bound total (omitted %s)',
      async (omitted) => {
        install(503, {
          count: 10000,
          is_count_exact: false,
          page: 10,
          hits: [{ code: omitted ? 'x' : '12345' }],
        });
        const result = await runToolContract(offSearchProductsTool, {
          ingredients_entered: true,
          page: 10,
          page_size: 1,
        });
        expect(result.structuredContent).toMatchObject({
          total: 10000,
          total_is_lower_bound: true,
          page: 10,
          truncated: true,
          notice: expect.stringContaining(omitted ? 'No further page' : 'tag-only search'),
        });
        expect(result.structuredContent).not.toHaveProperty('last_page');
        expect(contractText(result)).not.toContain('Request page 11');
        expect(contractText(result)).toContain('10000+');
      },
    );

    it('keeps origins with parsed ingredient, query, nutrient and exclusion clauses', async () => {
      install(200);
      await runToolContract(offSearchProductsTool, {
        origins_tag: ['en:italy', 'en:spain'],
        ingredients_tag: 'en:inulin',
        query: 'oil',
        exclude_allergens: ['en:milk'],
        nutrient_filters: [{ nutrient: 'fat', operator: 'lt', value: 6 }],
      });
      for (const clause of [
        'origins:"en:italy"',
        'origins:"en:spain"',
        'ingredients_tags:"en:inulin"',
        '-allergens:"en:milk"',
        'fat_100g',
        'oil',
      ])
        expect(posts[0]?.q).toContain(clause);
      expect(calls.some((url) => url.pathname === '/api/v2/search')).toBe(false);
    });

    it('preserves the origin and exclusions when a nutrient rerun hits 503', async () => {
      install(503, TEXT_SEARCH_EMPTY, 3);
      const filters = { origins_tag: 'en:italy', exclude_allergens: ['en:milk'] };
      const initial = await runToolContract(offSearchProductsTool, {
        ...filters,
        nutrient_filters: [{ nutrient: 'fat', operator: 'lt', value: 6 }],
      });
      expect(contractText(initial)).toContain('without nutrient');
      expect(contractText(initial)).toContain('HTTP 503');
      expect(initial.structuredContent).toMatchObject({
        notice: expect.stringContaining('HTTP 503'),
      });
      const rerun = await runToolContract(offSearchProductsTool, filters);
      expect(posts).toHaveLength(3);
      expect(posts[0]?.q).toContain('fat_100g');
      expect(posts[1]).not.toHaveProperty('q');
      expect(posts[2]?.q).toBe('origins:"en:italy" -allergens:"en:milk" -obsolete:true');
      expect(rerun.structuredContent).toMatchObject({
        text_index_snapshot: expect.stringContaining('503'),
        exclusion_coverage: expect.stringContaining('allergen'),
      });
      const spent = await runToolContract(offSearchProductsTool, { query: 'oil' });
      expect(spent.structuredContent).toMatchObject({
        error: { data: { reason: 'rate_limited' } },
      });
      expect(posts).toHaveLength(3);
    });

    it('names origins_tag as a standalone filter in both recovery surfaces', async () => {
      const result = await runToolContract(offSearchProductsTool, {});
      expect(contractHint(result)).toContain('origins_tag');
      expect(contractText(result)).toContain('origins_tag');
    });

    it('warns that the tag route can still read the index and paging can mix sources', async () => {
      install(503, TEXT_SEARCH_HITS);
      const query = await runToolContract(offSearchProductsTool, { query: 'honey' });
      const tags = await runToolContract(offSearchProductsTool, { origins_tag: 'en:italy' });
      for (const result of [query, tags]) {
        expect(result.structuredContent).toMatchObject({
          text_index_snapshot: expect.stringContaining('HTTP 503'),
        });
        expect(contractText(result)).toContain('HTTP 503');
      }
      expect(contractText(tags)).toContain('repeat or skip');
    });

    it('rejects an eleventh origin and treats blank origins as no filter', async () => {
      for (const [origins_tag, reason] of [
        [Array<string>(11).fill('en:italy'), 'invalid_arguments'],
        [[' '], 'no_filters'],
      ] as const) {
        const result = await runToolContract(offSearchProductsTool, {
          origins_tag: [...origins_tag],
        });
        expect(result.structuredContent).toMatchObject({ error: { data: { reason } } });
      }
      expect(mockSearchProducts).not.toHaveBeenCalled();
    });

    it('preserves the successful live path without an inclusion lookup or a date probe', async () => {
      install(200);
      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:cereal-bars',
      });
      expect(calls.map((url) => url.pathname)).toEqual(['/api/v2/search']);
      expect(result.structuredContent).toMatchObject({
        source: 'off_api',
        total: TAG_SEARCH_HITS.count,
      });
      expect(result.structuredContent).not.toHaveProperty('text_index_snapshot');
      expect(contractText(result)).not.toContain('text-search index');
    });
  });

  describe('a value that is not one tag, and a query with nothing to match (#118, #126)', () => {
    /** The taxonomy tag inputs, and whether each takes an array. */
    const TAXONOMY_FIELDS = [
      ['categories_tag', false],
      ['labels_tag', true],
      ['origins_tag', true],
      ['ingredients_tag', true],
      ['allergens_tag', false],
      ['traces_tag', false],
      ['countries_tag', false],
      ['additives_tag', false],
    ] as const;
    /** What a refused call left behind: nothing asked of the store, the vocabulary, or a search. */
    const expectNothingSent = () => {
      expect(mockMirrorReady).not.toHaveBeenCalled();
      expect(mockMirrorHeldBrand).not.toHaveBeenCalled();
      expect(mockSuggestTaxonomy).not.toHaveBeenCalled();
      expect(mockSearchProducts).not.toHaveBeenCalled();
    };
    /** Runs `input`, expects `reason` on both surfaces with nothing sent, and returns the error. */
    async function refusal(input: Record<string, unknown>, reason: string) {
      const result = await runToolContract(offSearchProductsTool, input);
      const { error } = result.structuredContent as {
        error: {
          message: string;
          data: { refused: unknown; retryable: boolean; recovery: { hint: string } };
        };
      };
      expect(result.isError).toBe(true);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason, retryable: false },
      });
      // The text surface writes the same sentences with Markdown's own characters escaped.
      const unescaped = (text: string) => text.replaceAll('\\', '');
      const text = unescaped(contractText(result));
      expect(text).toContain(unescaped(error.message));
      expect(text).toContain(unescaped(error.data.recovery.hint));
      expectNothingSent();
      return {
        message: error.message,
        refused: error.data.refused,
        hint: error.data.recovery.hint,
      };
    }

    describe('a tag value holding no tag', () => {
      it.each(
        TAXONOMY_FIELDS.flatMap(([field, list]) =>
          ['-', ',', '!!!', 'en:', '<>'].map((value) => [field, value, list] as const),
        ),
      )(
        'refuses %s %j, alone and as a list member, sending nothing',
        async (field, value, list) => {
          const { message, refused, hint } = await refusal(
            { [field]: value },
            'no_searchable_term',
          );
          expect(message).toContain(`${field} "${value}"`);
          expect(refused).toEqual([{ field, value }]);
          expect(hint).toContain(`Omit ${field}`);

          await refusal({ [field]: value, query: 'chocolate' }, 'no_searchable_term');
          if (list) {
            const member = await refusal({ [field]: ['en:x', value] }, 'no_searchable_term');
            expect(member.refused).toEqual([{ field, value }]);
          }
        },
      );

      it.each([['xx:'], [','], ['|']])('refuses brands_tag %j on both routes', async (value) => {
        for (const input of [{ brands_tag: value }, { brands_tag: value, query: 'soda' }]) {
          const { message, hint } = await refusal(input, 'no_searchable_term');
          expect(message).toContain(`brands_tag "${value}"`);
          expect(hint).toContain('brands_tag: "nutella"');
        }
      });

      it('names every such value in one refusal, each with a call that works', async () => {
        const { message, refused, hint } = await refusal(
          { categories_tag: '-', labels_tag: ['!!!', 'en:organic'], brands_tag: 'xx:' },
          'no_searchable_term',
        );
        expect(refused).toEqual([
          { field: 'categories_tag', value: '-' },
          { field: 'brands_tag', value: 'xx:' },
          { field: 'labels_tag', value: '!!!' },
        ]);
        expect(message).toBe(
          'categories_tag "-" names no category; brands_tag "xx:" names no brand; labels_tag "!!!" names no label: nothing is left of it once punctuation and any language prefix are dropped.',
        );
        expect(hint).toBe(
          'Omit categories_tag, or pass a value such as categories_tag: "en:cheeses". Omit brands_tag, or pass a value such as brands_tag: "nutella". Keep labels_tag: ["en:organic"], without "!!!".',
        );
      });

      it('leaves a blank value unset, as before', async () => {
        const result = await runToolContract(offSearchProductsTool, { categories_tag: '  ' });
        expect(result.structuredContent).toMatchObject({
          error: { data: { reason: 'no_filters' } },
        });
      });
    });

    describe('a query with no letter or digit', () => {
      it.each([['!!!'], ['🍫'], ['½'], ['Ⅳ'], ['_'], ['❤️']])(
        'refuses %j beside another filter, sending nothing',
        async (query) => {
          const { message, refused, hint } = await refusal(
            { query, brands_tag: 'nutella' },
            'no_searchable_term',
          );
          expect(message).toBe(
            `query "${query}" holds no letter or digit, and beside another filter the text index matches such a query to every product.`,
          );
          expect(refused).toEqual([{ field: 'query', value: query }]);
          expect(hint).toBe(
            'Omit query, or search for a word of the product\'s name, such as query: "chocolate".',
          );
        },
      );

      it.each<[string, Record<string, unknown>]>([
        ['a grade', { nutrition_grade: 'a' }],
        [
          'a nutrient constraint',
          { nutrient_filters: [{ nutrient: 'salt', operator: 'lt', value: 1 }] },
        ],
        ['an ingredient', { ingredients_tag: ['en:oat'] }],
        ['an additive', { additives_tag: 'en:e322' }],
        ['an exclusion', { exclude_allergens: ['en:milk'] }],
        ['a verdict', { ingredients_analysis_tag: 'en:vegan' }],
        ['ingredients_entered', { ingredients_entered: true }],
        [
          'facets and a larger page too',
          { nova_group: '4', facets: ['nova_group'], page_size: 500 },
        ],
      ])('refuses it beside %s', async (_label, filter) => {
        await refusal({ query: '🍫', ...filter }, 'no_searchable_term');
      });

      it.each([['🍫 🍪'], ['! !'], ['🍫　🍪'], ['🍫\u0085🍪'], ['❤️ ❤️']])(
        'refuses %j, several symbols, with no other filter',
        async (query) => {
          const { message, hint } = await refusal({ query }, 'no_searchable_term');
          expect(message).toBe(
            `query "${query}" holds no letter or digit, and the text index matches several symbols searched together to every product.`,
          );
          expect(hint).toBe(
            'Search for one symbol by itself, such as query: "🍫", or for a word of the product\'s name, such as query: "chocolate".',
          );
          await refusal({ query, facets: ['nova_group'], page_size: 500 }, 'no_searchable_term');
        },
      );

      it('comes before the word bound, so a run of fractions is not called too long', async () => {
        await refusal({ query: '½', brands_tag: 'nutella' }, 'no_searchable_term');
        await refusal({ query: Array(30).fill('½').join(' ') }, 'no_searchable_term');
      });

      // `facets` adds counts beside the query and no clause to it, so the symbol is still alone.
      it.each<[Record<string, unknown>]>([
        [{ query: '🍫' }],
        [{ query: '!!!' }],
        [{ query: '🍫', facets: ['nova_group'] }],
        [{ query: '🍫', ingredients_entered: false, labels_tag: [], sort_by: 'created_t' }],
        [{ query: '🍫 100%', brands_tag: 'nutella' }],
        [{ query: "l'eau", brands_tag: 'nutella' }],
        [{ query: '7-Up', brands_tag: 'nutella' }],
        [{ query: '1,5', brands_tag: 'nutella' }],
        [{ query: 'チーズ', brands_tag: 'nutella' }],
        [{ query: 'with the', brands_tag: 'nutella' }],
      ])('sends %j', async (input) => {
        mockSearch({ count: 1, page: 1, page_count: 1, page_size: 20, products: [] });
        const result = await runToolContract(offSearchProductsTool, input);
        expect(result.isError).toBeFalsy();
        expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({ query: input.query });
      });
    });

    describe('a tag value asking for more than one tag', () => {
      it.each(
        TAXONOMY_FIELDS.flatMap(([field, list]) =>
          [
            '-en:milk',
            '-milk',
            '–milk',
            'en:a,en:b',
            'en:a|en:b',
            'en:a,-en:b',
            'coconut,-milk',
          ].map((value) => [field, value, list] as const),
        ),
      )(
        'refuses %s %j on every route and in a list, sending nothing',
        async (field, value, list) => {
          // The refusal precedes the question of whether a mirror could serve the call.
          for (const extra of [
            {},
            { query: 'chocolate' },
            { facets: ['nova_group'], page_size: 500 },
          ]) {
            const { message, refused } = await refusal(
              { [field]: value, ...extra },
              'tag_operator',
            );
            expect(message).toContain(`${field} "${value}"`);
            expect(refused).toEqual([{ field, value }]);
          }
          if (list) await refusal({ [field]: ['en:x', value] }, 'tag_operator');
        },
      );

      /**
       * Each of these has the tag ID `en:milk`, so a search would return the products that declare
       * milk to a caller asking for those without it.
       */
      it.each([
        ['-milk'],
        ['- milk'],
        ['!milk'],
        ['—milk'],
        ['​-milk'],
        ['\u0085-milk'],
        [',-milk'],
        ['"-milk"'],
        ['<>-milk'],
        ['en:-milk'],
        ['EN: – milk'],
      ])('never sends allergens_tag or traces_tag %j as milk', async (value) => {
        for (const [field, exclude] of [
          ['allergens_tag', 'exclude_allergens'],
          ['traces_tag', 'exclude_traces'],
        ] as const) {
          for (const extra of [{}, { query: 'chocolate' }]) {
            const { hint } = await refusal({ [field]: value, ...extra }, 'tag_operator');
            expect(hint).toMatch(new RegExp(`^Leave products out with ${exclude}: \\["`));
          }
        }
      });

      it.each<[Record<string, unknown>, string, string]>([
        [
          { allergens_tag: '-en:milk' },
          'allergens_tag "-en:milk" is not one tag: a value selects the products carrying the tag it names, and a mark such as "-" in front does not leave them out.',
          'Leave products out with exclude_allergens: ["en:milk"].',
        ],
        // What the call already leaves out stays in the list the hint prints.
        [
          { allergens_tag: '-en:milk', exclude_allergens: ['en:nuts', 'en:milk'] },
          'allergens_tag "-en:milk" is not one tag: a value selects the products carrying the tag it names, and a mark such as "-" in front does not leave them out.',
          'Leave products out with exclude_allergens: ["en:nuts", "en:milk"].',
        ],
        [
          { traces_tag: '-en:milk', exclude_traces: ['en:nuts'], exclude_allergens: ['en:eggs'] },
          'traces_tag "-en:milk" is not one tag: a value selects the products carrying the tag it names, and a mark such as "-" in front does not leave them out.',
          'Leave products out with exclude_traces: ["en:nuts", "en:milk"].',
        ],
        [
          { traces_tag: 'en:nuts,-en:milk' },
          'traces_tag "en:nuts,-en:milk" is not one tag: a value selects the products carrying the tag it names, a mark such as "-" in front does not leave them out, and a comma or vertical bar does not separate tags.',
          'Leave products out with exclude_traces: ["en:milk"]. Keep traces_tag: "en:nuts" for the tag to select.',
        ],
        [
          { labels_tag: 'en:organic,en:fair-trade' },
          'labels_tag "en:organic,en:fair-trade" is not one tag: a value selects the products carrying the tag it names, and a comma or vertical bar does not separate tags.',
          'Require several tags with an array, labels_tag: ["en:organic", "en:fair-trade"].',
        ],
        [
          { labels_tag: '-organic' },
          'labels_tag "-organic" is not one tag: a value selects the products carrying the tag it names, and a mark such as "-" in front does not leave them out.',
          'No input leaves products out by label; only exclude_allergens and exclude_traces leave any out. Omit labels_tag, or pass the tag to select, such as labels_tag: "en:organic".',
        ],
        [
          { categories_tag: 'en:teas|en:coffees' },
          'categories_tag "en:teas|en:coffees" is not one tag: a value selects the products carrying the tag it names, and a comma or vertical bar does not separate tags.',
          'No input matches any one of several tags. Search once per tag, starting with categories_tag: "en:teas".',
        ],
        [
          { countries_tag: 'en:france,en:spain' },
          'countries_tag "en:france,en:spain" is not one tag: a value selects the products carrying the tag it names, and a comma or vertical bar does not separate tags.',
          'countries_tag takes one tag and no input requires several. Search by one of them, such as countries_tag: "en:france", and check the rest on each product with off_get_product.',
        ],
        [
          { categories_tag: 'coconut,-milk' },
          'categories_tag "coconut,-milk" is not one tag: a value selects the products carrying the tag it names, a mark such as "-" in front does not leave them out, and a comma or vertical bar does not separate tags.',
          'No input leaves products out by category; only exclude_allergens and exclude_traces leave any out. Keep categories_tag: "coconut" for the tag to select.',
        ],
        [
          { labels_tag: ['en:organic,en:fair-trade', 'en:vegan'] },
          'labels_tag "en:organic,en:fair-trade" is not one tag: a value selects the products carrying the tag it names, and a comma or vertical bar does not separate tags.',
          'Require several tags with an array, labels_tag: ["en:vegan", "en:organic", "en:fair-trade"].',
        ],
        [
          { labels_tag: ['en:a,en:b', 'en:c,en:d'] },
          'labels_tag "en:a,en:b" is not one tag; labels_tag "en:c,en:d" is not one tag: a value selects the products carrying the tag it names, and a comma or vertical bar does not separate tags.',
          'Require several tags with an array, labels_tag: ["en:a", "en:b", "en:c", "en:d"].',
        ],
        [
          { ingredients_tag: ['en:sugar', '-en:salt'] },
          'ingredients_tag "-en:salt" is not one tag: a value selects the products carrying the tag it names, and a mark such as "-" in front does not leave them out.',
          'No input leaves products out by ingredient; only exclude_allergens and exclude_traces leave any out. Keep ingredients_tag: ["en:sugar"] for the tag to select.',
        ],
        [
          { labels_tag: ['en:vegan', 'en:organic|en:fair-trade'] },
          'labels_tag "en:organic|en:fair-trade" is not one tag: a value selects the products carrying the tag it names, and a comma or vertical bar does not separate tags.',
          'No input matches any one of several tags. Search once per tag, starting with labels_tag: ["en:vegan", "en:organic"].',
        ],
      ])(
        'refuses %j, saying what does the job and where nothing does',
        async (input, text, advice) => {
          const { message, hint } = await refusal(input, 'tag_operator');
          expect(message).toBe(text);
          expect(hint).toBe(advice);
        },
      );

      it('offers an array no longer than the input takes', async () => {
        const ids = Array.from({ length: 12 }, (_, i) => `en:l${i}`);
        const { hint } = await refusal({ labels_tag: ids.join(',') }, 'tag_operator');
        const offered = JSON.parse(/labels_tag: (\[.*\])/.exec(hint)?.[1] ?? '[]');
        expect(offered).toEqual(ids.slice(0, 10));
        expect(hint).toContain('an array of up to 10');
      });

      it('declares both reasons, each with a recovery naming inputs that exist', () => {
        const inputs = Object.keys(
          (offSearchProductsTool.input as unknown as { shape: Record<string, unknown> }).shape,
        );
        for (const reason of ['no_searchable_term', 'tag_operator']) {
          const entry = offSearchProductsTool.errors?.find((e) => e.reason === reason);
          expect(entry).toMatchObject({
            code: JsonRpcErrorCode.ValidationError,
            retryable: false,
            severity: 'warning',
          });
          const named = entry?.recovery.match(/\b[a-z]+_[a-z_]+\b/g) ?? [];
          expect(named.length).toBeGreaterThan(0);
          for (const name of named) expect(inputs).toContain(name);
        }
      });
    });

    describe('what each backend is sent', () => {
      const original = global.fetch;
      /** Each request sent but the index-date probe: the live URL's parameters, or the text `q`. */
      let live: Record<string, string>[];
      let queries: string[];
      /**
       * The real service over a stub upstream: `/api/v2/search` answers `tags`, or HTTP 503 when
       * it is null; the text index answers `text`; the vocabulary holds en:e621 by its name.
       */
      function install(tags: unknown, text: unknown = TEXT_SEARCH_EMPTY) {
        live = [];
        queries = [];
        vi.mocked(getOpenFoodFactsService).mockReturnValue(
          new OpenFoodFactsService({
            baseUrl: 'https://world.openfoodfacts.org',
            rateLimitProduct: 1,
            rateLimitSearch: 10,
            rateLimitTextSearch: 10,
            rateLimitTaxonomy: 100,
            clampLimits: true,
          }),
        );
        initTaxonomyService();
        global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
          const url = new URL(String(input));
          if (url.pathname === '/api/v2/search') {
            live.push(Object.fromEntries(url.searchParams));
            return tags === null
              ? new Response('<html>Unavailable</html>', { status: 503 })
              : Response.json(tags);
          }
          if (url.pathname === '/autocomplete') {
            const term = url.searchParams.get('q') ?? '';
            const named = 'L Glutamic acid, monosodium salt';
            return Response.json({
              options:
                term === named
                  ? [{ id: 'en:e621', text: 'L-Glutamic acid, monosodium salt', name: 'E621' }]
                  : knownTermAnswer(url.searchParams.get('taxonomy_names') ?? '', term).map(
                      ({ id, name }) => ({ id, text: name }),
                    ),
            });
          }
          const body = JSON.parse(String(init?.body));
          if (!('q' in body)) return Response.json({ hits: [{ last_modified_t: 1700000000 }] });
          queries.push(body.q);
          return Response.json(text);
        }) as typeof fetch;
      }
      afterEach(() => {
        global.fetch = original;
      });

      it.each<[string, string, string]>([
        ['categories_tag', '<cheeses>', 'en:cheeses'],
        ['additives_tag', 'L-Glutamic acid, monosodium salt', 'en:l-glutamic-acid-monosodium-salt'],
        ['labels_tag', '-50% de sucre', 'en:50-de-sucre'],
        ['labels_tag', 'organic,fair-trade', 'en:organic-fair-trade'],
        ['countries_tag', 'Bonaire, Saba', 'en:bonaire-saba'],
        ['origins_tag', 'EL:ΝΗΣΟΣ, ΚΩΣ', 'el:νησοσ-κωσ|el:νησος-κως'],
        [
          'brands_tag',
          'Dolce, Gusto',
          'xx:dolce-gusto!|xx:nescafe-dolce-gusto!|xx:by-nescafe-dolce-gusto!',
        ],
        ['brands_tag', 'GOOD | PROTEIN', 'xx:good-protein!'],
        ['brands_tag', '-196', 'xx:-196!|xx:196!'],
        ['brands_tag', '-', 'xx:-!'],
        // Values the live search reads as one tag on its own go as typed.
        ['labels_tag', 'fr:-50% de sucre', 'fr:-50% de sucre'],
        ['categories_tag', 'it:-schiacciatine', 'it:-schiacciatine'],
        ['categories_tag', 'チーズ', 'チーズ'],
        ['allergens_tag', 'Milk', 'Milk'],
      ])('sends %s %j to the live search as %j', async (field, value, sent) => {
        install(TAG_SEARCH_HITS);
        const result = await runToolContract(offSearchProductsTool, { [field]: value });
        expect(result.isError).toBeFalsy();
        expect(live).toHaveLength(1);
        expect(live[0]?.[`${field}s`]).toBe(sent);
        expect(queries).toEqual([]);
        // A populated page says nothing of how the value was read.
        expect(contractText(result)).not.toContain('does not separate');
      });

      it('keeps each member of a list one tag, between the commas the server writes', async () => {
        install(TAG_SEARCH_HITS);
        await runToolContract(offSearchProductsTool, {
          labels_tag: ['Kefir 3,2%', 'en:organic', '-50% de sucre'],
          exclude_allergens: ['en:milk'],
          allergens_tag: '<nuts>',
        });
        expect(live[0]).toMatchObject({
          labels_tags: 'en:kefir-3-2,en:organic,en:50-de-sucre',
          allergens_tags: 'en:nuts,-en:milk',
        });
      });

      it('gives the text index the same single tags after HTTP 503, a name with a comma confirmed', async () => {
        install(null);
        await runToolContract(offSearchProductsTool, {
          additives_tag: 'L-Glutamic acid, monosodium salt',
          labels_tag: 'organic,fair-trade',
          brands_tag: '-',
        });
        expect(live).toHaveLength(1);
        expect(queries).toEqual([
          'brands:"xx:-" labels:"en:organic-fair-trade" additives:"en:e621" -obsolete:true',
        ]);
      });

      it('never reaches a backend with an allergen the value asks to leave out', async () => {
        for (const tags of [TAG_SEARCH_HITS, null]) {
          for (const allergens_tag of ['-milk', '-en:milk', '–milk', 'en:-milk']) {
            const routes: Record<string, unknown>[] = [
              {},
              { query: 'chocolate' },
              { facets: ['nova_group'] },
            ];
            for (const extra of routes) {
              install(tags, TEXT_SEARCH_HITS);
              const result = await runToolContract(offSearchProductsTool, {
                allergens_tag,
                countries_tag: 'en:france',
                ...extra,
              });
              expect(result.isError).toBe(true);
              expect(global.fetch).not.toHaveBeenCalled();
            }
          }
        }
      });

      const NOT_SEPARATED = 'a comma or vertical bar does not separate values';
      /** The notice and text of an empty answer to `input`. */
      async function emptyNotice(input: Record<string, unknown>) {
        const result = await runToolContract(offSearchProductsTool, input);
        expect(result.structuredContent).toMatchObject({ total: 0 });
        const { notice = '' } = result.structuredContent as { notice?: string };
        expect(contractText(result)).toContain(mdInline(notice));
        return notice;
      }

      it.each([
        ['the live search', TAG_SEARCH_EMPTY, {}],
        ['the text index after HTTP 503', null, {}],
        ['the text index', TAG_SEARCH_EMPTY, { query: 'honey' }],
      ])(
        'says on an empty answer from %s that a list was read as one tag',
        async (_label, tags, extra) => {
          install(tags);
          await expect(
            emptyNotice({ labels_tag: 'organic,fair-trade', countries_tag: 'en:france', ...extra }),
          ).resolves.toContain(
            `labels_tag "organic,fair-trade" was read as one tag, "en:organic-fair-trade": ${NOT_SEPARATED}. To require several, pass an array: labels_tag: ["organic", "fair-trade"].`,
          );
          const category = await emptyNotice({ categories_tag: 'teas|coffees', ...extra });
          expect(category).toContain(
            `categories_tag "teas|coffees" was read as one tag, "en:teas-coffees": ${NOT_SEPARATED}, and categories_tag takes one.`,
          );
          expect(category).not.toContain('array');
          const brand = await emptyNotice({ brands_tag: 'Ferrero,Nutella', ...extra });
          expect(brand).toContain(
            `brands_tag "Ferrero,Nutella" was read as one brand: ${NOT_SEPARATED}, and brands_tag takes one.`,
          );
          expect(brand).not.toContain('array');
        },
      );

      it('reads a list member holding a comma as one tag too', async () => {
        install(TAG_SEARCH_EMPTY);
        await expect(
          emptyNotice({ origins_tag: ['en:italy', 'Bretagne, France'] }),
        ).resolves.toContain(
          `origins_tag "Bretagne, France" was read as one tag, "en:bretagne-france": ${NOT_SEPARATED}. To require several, pass an array: origins_tag: ["en:italy", "Bretagne", "France"].`,
        );
      });

      it('never splits a decimal comma', async () => {
        install(TAG_SEARCH_EMPTY);
        await expect(emptyNotice({ labels_tag: 'Kefir 3,2%, Bio' })).resolves.toContain(
          'pass an array: labels_tag: ["Kefir 3,2%", "Bio"].',
        );
      });

      describe('a brand with a hyphen in front of its name', () => {
        const READ_AS_BRAND = (brand: string) =>
          `brands_tag "${brand}" was read as a brand's name: a mark such as "-" leaves no brand out, and no input does.`;

        it.each([
          ['the live search', TAG_SEARCH_EMPTY, {}],
          ['the text index after HTTP 503', null, {}],
          ['the text index', TAG_SEARCH_EMPTY, { query: 'honey' }],
        ])('is said to be one on an empty answer from %s', async (_label, tags, extra) => {
          install(tags);
          await expect(emptyNotice({ brands_tag: '-quaker', ...extra })).resolves.toContain(
            READ_AS_BRAND('-quaker'),
          );
        });

        it.each([
          ['every match', 1],
          ['one page of several', 900],
        ])('is said to be one beside %s', async (_label, count) => {
          install({
            ...TAG_SEARCH_EMPTY,
            count,
            page_count: 1,
            products: [{ code: '4571401995128' }],
          });
          const result = await runToolContract(offSearchProductsTool, { brands_tag: '-PLOSION' });
          const { notice = '' } = result.structuredContent as { notice?: string };
          expect(result.structuredContent).toMatchObject({ total: count });
          expect(notice).toContain(READ_AS_BRAND('-PLOSION'));
          expect(contractText(result)).toContain(mdInline(READ_AS_BRAND('-PLOSION')));
        });

        it.each([['-196'], ['-'], ['quaker'], ['Coca-Cola'], ['Dolce, Gusto']])(
          'is not claimed of %j',
          async (brand) => {
            install(TAG_SEARCH_EMPTY);
            await expect(emptyNotice({ brands_tag: brand })).resolves.not.toContain(
              'leaves no brand out',
            );
          },
        );
      });

      it.each<[string, Record<string, unknown>]>([
        [
          'a name with a comma the vocabulary confirmed',
          { query: 'honey', additives_tag: 'L-Glutamic acid, monosodium salt' },
        ],
        ['a brand its Open Food Facts entry names', { brands_tag: 'Dolce, Gusto' }],
        ['a value with nothing after its comma', { labels_tag: 'organic,' }],
        ['a value with neither', { labels_tag: 'organic' }],
        ['a comma of another script', { categories_tag: '黄豆，大豆' }],
      ])('says nothing of it for %s', async (_label, input) => {
        install(TAG_SEARCH_EMPTY);
        await expect(emptyNotice(input)).resolves.not.toContain(NOT_SEPARATED);
      });

      it('says nothing of it on a page past the end, whose filters match', async () => {
        install({ ...TAG_SEARCH_EMPTY, count: 3, page: 2 });
        const result = await runToolContract(offSearchProductsTool, {
          labels_tag: 'organic,fair-trade',
          page: 2,
        });
        expect(result.structuredContent).toMatchObject({ total: 3 });
        expect(contractText(result)).not.toContain(NOT_SEPARATED);
      });

      it('does not claim a brand split by a comma was matched as given on the live search', async () => {
        install(TAG_SEARCH_EMPTY);
        const listed = await emptyNotice({ brands_tag: 'Ferrero,Nutella' });
        expect(listed).toContain('A brand is matched under its slug, and under every other name');
        const plain = await emptyNotice({ brands_tag: '-196' });
        expect(plain).toContain(
          'A brand is matched as given, under its slug, and under every other',
        );
      });

      it.each<[string[], string | null]>([
        // The allergen vocabulary settles an exclusion, whatever mark the value carries.
        [['-milk'], '-en:milk'],
        [['milk,'], '-en:milk'],
        [['<milk>'], '-en:milk'],
        [['-en:milk'], null],
        [['en:nuts,en:milk'], null],
        [['nuts, milk'], null],
        [['en:nuts|en:milk'], null],
        [['-'], null],
        [['!!!'], null],
        [['en:milk', ','], null],
      ])('settles exclude_allergens %j against the vocabulary, as before', async (values, sent) => {
        install(TAG_SEARCH_HITS);
        const result = await runToolContract(offSearchProductsTool, {
          exclude_allergens: values,
          categories_tag: 'en:teas',
        });
        if (sent === null) {
          expect(result.structuredContent).toMatchObject({
            error: { data: { reason: 'unrecognized_exclusion' } },
          });
          expect(live).toEqual([]);
        } else {
          expect(live[0]?.allergens_tags).toBe(sent);
        }
      });
    });
  });

  it('returns paginated results for a text query', async () => {
    mockSearch({
      count: 42,
      page: 1,
      page_count: 20,
      page_size: 20,
      products: [
        {
          code: '3017620422003',
          product_name: 'Nutella',
          brands: 'Ferrero',
          nutriscore_grade: 'e',
          nova_group: 4,
          categories_tags: ['en:spreads'],
        },
      ],
    });

    const result = await offSearchProductsTool.handler(
      { query: 'nutella', page: 1, page_size: 20 },
      ctx,
    );

    expect(result.total).toBe(42);
    expect(result.page).toBe(1);
    expect(result.products).toHaveLength(1);
    expect(result.products[0]?.barcode).toBe('3017620422003');
    expect(result.products[0]?.nutriscore_grade).toBe('e');
  });

  it('throws ctx.fail("no_filters") when no filter is provided', async () => {
    await expect(
      offSearchProductsTool.handler({ page: 1, page_size: 20 }, ctx),
    ).rejects.toMatchObject({
      data: { reason: 'no_filters' },
    });
  });

  it('sets enrichment.notice when results are empty', async () => {
    mockSearch({
      count: 0,
      page: 1,
      page_count: 0,
      page_size: 20,
      products: [],
    });

    await offSearchProductsTool.handler(
      { query: 'xyzzy-nonexistent', page: 1, page_size: 20 },
      ctx,
    );

    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toBeDefined();
    expect(typeof enrichment.notice).toBe('string');
  });

  it('echoes the caller query as sent in structuredContent and escaped in content[]', async () => {
    mockSearch({ count: 0, page: 1, page_count: 0, page_size: 20, products: [] });

    const result = await runToolContract(offSearchProductsTool, {
      query: 'dark *choc* [x]',
      page: 1,
      page_size: 20,
    });

    const notice = String((result.structuredContent as Record<string, unknown>).notice ?? '');
    expect(notice).toContain('query="dark *choc* [x]"');
    // The rendered notice escapes the query's emphasis and link syntax, so it reads back as sent.
    expect(contractText(result)).toContain(
      '> No products found for query="dark \\*choc\\* \\[x\\]"',
    );
  });

  it('renders the prose enrichment fields as labelled sentences, not code spans', () => {
    const trailer = offSearchProductsTool.enrichmentTrailer;
    const sentence = 'page_size 150 is above the 100 results one call returns.';

    expect(trailer?.page_size_capped?.render?.(sentence)).toBe(`**Page size:** ${sentence}`);
    expect(trailer?.exclusion_coverage?.render?.(sentence)).toBe(`**Exclusions:** ${sentence}`);
    expect(trailer?.text_index_snapshot?.render?.(sentence)).toBe(
      `**Index freshness:** ${sentence}`,
    );
  });

  it('passes tag filter parameters to the service', async () => {
    mockSearch({
      count: 5,
      page: 1,
      page_count: 5,
      page_size: 20,
      products: [],
    });

    await offSearchProductsTool.handler(
      { categories_tag: 'en:cheeses', labels_tag: 'en:organic', page: 1, page_size: 20 },
      ctx,
    );

    expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({
      categories_tag: 'en:cheeses',
      labels_tag: 'en:organic',
    });
  });

  it('passes both a text query and tag filters to the service (combined search)', async () => {
    // Combined case (issue #6): query + tag filters travel together in one service call so the
    // service can build a merged search-a-licious query — the tool drops neither side.
    mockSearch({
      count: 6,
      page: 1,
      page_count: 6,
      page_size: 20,
      products: [
        {
          code: '0850013711000',
          product_name: 'Theo Dark Chocolate',
          brands: 'Theo',
          labels_tags: ['en:organic'],
        },
      ],
    });

    const result = await offSearchProductsTool.handler(
      {
        query: 'dark chocolate',
        labels_tag: 'en:organic',
        countries_tag: 'en:france',
        page: 1,
        page_size: 20,
      },
      ctx,
    );

    expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({
      query: 'dark chocolate',
      labels_tag: 'en:organic',
      countries_tag: 'en:france',
    });
    expect(result.products[0]?.barcode).toBe('0850013711000');
  });

  it('formats results with nutriscore_grade and barcode visible', () => {
    const output = {
      total: 10,
      total_is_lower_bound: false,
      page: 1,
      page_size: 20,
      page_count: 1,
      source: 'off_api' as const,
      products: [
        {
          barcode: '3017620422003',
          product_name: 'Nutella',
          brands: 'Ferrero',
          nutriscore_grade: 'e',
          nova_group: 4,
          categories_tags: ['en:spreads'],
        },
      ],
    };
    const blocks = offSearchProductsTool.format!(output);
    expect(blocks.some((b) => b.type === 'text')).toBe(true);
    const text = firstText(blocks);
    expect(text).toContain('3017620422003');
    expect(text).toContain('Nutella');
    expect(text).toContain('e'); // nutriscore_grade value (not uppercased)
  });

  it('formats empty results with guidance', () => {
    const output = {
      total: 0,
      total_is_lower_bound: false,
      page: 1,
      page_size: 20,
      page_count: 0,
      source: 'off_api' as const,
      products: [],
    };
    const blocks = offSearchProductsTool.format!(output);
    expect(blocks.some((b) => b.type === 'text')).toBe(true);
    const text = firstText(blocks);
    expect(text.toLowerCase()).toContain('no products');
  });

  // ── error contract assertions ──────────────────────────────────────────────

  it('throws ctx.fail("no_filters") with the declared reason when all filter fields are empty strings', async () => {
    // Design guard: form-based clients may send "" instead of undefined for optional fields.
    // All-empty-string inputs must also be treated as no filter provided.
    await expect(
      offSearchProductsTool.handler(
        {
          query: '   ',
          categories_tag: '',
          brands_tag: '  ',
          labels_tag: '',
          page: 1,
          page_size: 20,
        },
        ctx,
      ),
    ).rejects.toMatchObject({
      data: { reason: 'no_filters' },
    });
  });

  it('propagates upstream_error from the service layer', async () => {
    // Design: upstream 5xx → serviceUnavailable() from the service layer propagates.
    mockSearchProducts.mockRejectedValue(new Error('Open Food Facts search returned HTTP 503'));

    await expect(
      offSearchProductsTool.handler({ query: 'test', page: 1, page_size: 20 }, ctx),
    ).rejects.toThrow('HTTP 503');
  });

  // ── text-search result window (GH issue #19) ──────────────────────────────

  it('rejects a text search past the result window before sending a request', async () => {
    // The text backend answers page * page_size > 10,000 with an HTTP 422 that no retry can clear.
    // Pre-flight rejection replaces four retries and a ServiceUnavailable with an actionable limit.
    await expect(
      offSearchProductsTool.handler({ query: 'chocolate', page: 5001, page_size: 2 }, ctx),
    ).rejects.toMatchObject({
      data: {
        reason: 'page_out_of_range',
        max_page: TEXT_SEARCH_RESULT_WINDOW / 2,
        result_window: TEXT_SEARCH_RESULT_WINDOW,
      },
    });

    expect(mockSearchProducts).not.toHaveBeenCalled();
  });

  it('carries a recovery hint naming the highest page this page_size can reach', async () => {
    const error = (await captureError(
      offSearchProductsTool.handler({ query: 'chocolate', page: 900, page_size: 50 }, ctx),
    )) as { data?: { recovery?: { hint?: string } } };

    expect(error.data?.recovery?.hint).toContain('page 200');
  });

  it('serves the last page inside the window', async () => {
    // page * page_size === 10,000 exactly is the boundary the backend still answers.
    mockSearch({
      count: 20_000,
      page: 5000,
      page_count: 2,
      page_size: 2,
      products: [{ code: '1234567890001' }],
    });

    const result = await offSearchProductsTool.handler(
      { query: 'chocolate', page: 5000, page_size: 2 },
      ctx,
    );

    expect(result.page).toBe(5000);
    expect(mockSearchProducts).toHaveBeenCalledOnce();
  });

  it('bounds a tag-only search by its page limit, not the text window', async () => {
    // The 10,000-result cap belongs to search.openfoodfacts.org; /api/v2/search serves pages 1–10
    // to an anonymous client whatever the page_size, so its rejection names page 10.
    await expect(
      offSearchProductsTool.handler({ categories_tag: 'en:pizzas', page: 5001, page_size: 2 }, ctx),
    ).rejects.toMatchObject({ data: { reason: 'page_out_of_range', max_page: 10 } });

    expect(mockSearchProducts).not.toHaveBeenCalled();
  });

  it('caps text-search truncation guidance at the pages the backend will serve', async () => {
    // The match total implies 6,633 pages; only the first 500 are reachable at page_size 20.
    mockSearch({
      count: 132_650,
      page: 1,
      page_count: 20,
      page_size: 20,
      products: [{ code: '1234567890001' }],
    });

    await offSearchProductsTool.handler({ query: 'chocolate', page: 1, page_size: 20 }, ctx);

    const guidance = String(getEnrichment(ctx).notice ?? '');
    expect(guidance).toContain('500 reachable pages');
    expect(guidance).not.toMatch(/of 6633\b/);
  });

  it('caps tag-search truncation guidance at the 10 pages the backend will serve', async () => {
    mockSearch({
      count: 13_265,
      page: 1,
      page_count: 5,
      page_size: 5,
      products: [{ code: '1234567890001' }],
    });

    await offSearchProductsTool.handler(
      { categories_tag: 'en:pizzas', page: 1, page_size: 5 },
      ctx,
    );

    const guidance = String(getEnrichment(ctx).notice ?? '');
    expect(guidance).toContain('Page 1 of 10 reachable pages');
    expect(guidance).toContain('2653 pages of matches exist');
  });

  it('does not point at the page parameter from the last page text search will serve', async () => {
    // page 5000 at page_size 2 is the deepest request inside the window; page 5001 is rejected by
    // the pre-flight check. Guidance that still said "fetch subsequent pages" here would send the
    // caller straight into that rejection.
    mockSearch({
      count: 12_000,
      page: 5000,
      page_count: 2,
      page_size: 2,
      products: [{ code: '1234567890001' }],
    });

    await offSearchProductsTool.handler({ query: 'chocolate', page: 5000, page_size: 2 }, ctx);

    const enrichment = getEnrichment(ctx);
    // Matches lie beyond the window, so the page is still truncated.
    expect(enrichment.truncated).toBe(true);
    const guidance = String(enrichment.notice ?? '');
    expect(guidance).toContain('as deep as text search paginates');
    expect(guidance).not.toContain('fetch subsequent pages');
  });

  it('says the search goes no deeper on the last page of a clipped text total', async () => {
    mockSearch({
      count: TEXT_SEARCH_RESULT_WINDOW,
      count_is_exact: false,
      page: 500,
      page_count: 20,
      page_size: 20,
      products: [{ code: '1234567890001' }],
    });

    await offSearchProductsTool.handler({ query: 'chocolate', page: 500, page_size: 20 }, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.truncated).toBe(true);
    const guidance = String(enrichment.notice ?? '');
    expect(guidance).toContain('as deep as text search paginates');
    expect(guidance).toContain('the backend stopped counting');
  });

  // ── sparse upstream products in search results ─────────────────────────────

  it('handles sparse search result rows without fabricating values', async () => {
    // Search returns rows with only the code field — everything else omitted (crowd-sourced data).
    mockSearch({
      count: 3,
      page: 1,
      page_count: 3,
      page_size: 20,
      products: [
        { code: '1234567890001' },
        { code: '1234567890002', product_name: 'Has Name Only' },
        { code: '1234567890003', nutriscore_grade: 'b' },
      ],
    });

    const result = await offSearchProductsTool.handler(
      { query: 'sparse test', page: 1, page_size: 20 },
      ctx,
    );

    expect(result.products).toHaveLength(3);

    const row0 = result.products[0];
    expect(row0?.barcode).toBe('1234567890001');
    expect(row0?.product_name).toBeUndefined();
    expect(row0?.nutriscore_grade).toBeUndefined();
    expect(row0?.nova_group).toBeUndefined();

    const row1 = result.products[1];
    expect(row1?.product_name).toBe('Has Name Only');
    expect(row1?.nutriscore_grade).toBeUndefined();

    const row2 = result.products[2];
    expect(row2?.nutriscore_grade).toBe('b');
    expect(row2?.product_name).toBeUndefined();
  });

  it('formats sparse search rows without rendering "undefined"', () => {
    const output = {
      total: 1,
      total_is_lower_bound: false,
      page: 1,
      page_size: 20,
      page_count: 1,
      source: 'off_api' as const,
      products: [
        {
          barcode: '1234567890001',
          // no product_name, brands, scores, categories
        },
      ],
    };
    const blocks = offSearchProductsTool.format!(output);
    const text = firstText(blocks);
    expect(text).toContain('1234567890001');
    expect(text).not.toContain('undefined');
  });

  // ── sort_by parameter ─────────────────────────────────────────────────────

  it('passes sort_by to the service on tag-filter path', async () => {
    mockSearch({
      count: 5,
      page: 1,
      page_count: 5,
      page_size: 20,
      products: [],
    });

    await offSearchProductsTool.handler(
      { categories_tag: 'en:cheeses', sort_by: 'unique_scans_n', page: 1, page_size: 20 },
      ctx,
    );

    expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({
      categories_tag: 'en:cheeses',
      sort_by: 'unique_scans_n',
    });
  });

  it('does not set sort_by when omitted', async () => {
    mockSearch({
      count: 1,
      page: 1,
      page_count: 1,
      page_size: 20,
      products: [],
    });

    await offSearchProductsTool.handler(
      { categories_tag: 'en:spreads', page: 1, page_size: 20 },
      ctx,
    );

    const params = mockSearchProducts.mock.calls[0]?.[0];
    expect(params?.sort_by).toBeUndefined();
  });

  it('passes sort_by on the text-query path, where the service now applies it', async () => {
    // GH issue #33: the text backend sorts. The tool forwards the enum value unchanged on both
    // paths; the service is what translates it to each backend's spelling.
    mockSearch({
      count: 2,
      page: 1,
      page_count: 2,
      page_size: 20,
      products: [],
    });

    await offSearchProductsTool.handler(
      { query: 'chocolate', sort_by: 'popularity_key', page: 1, page_size: 20 },
      ctx,
    );

    const params = mockSearchProducts.mock.calls[0]?.[0];
    expect(params?.sort_by).toBe('popularity_key');
  });

  it('describes sort_by as ordering both search paths', () => {
    // The stale wording told callers text searches ignore the option, which is what #33 fixed.
    // Reading the advertised schema keeps the description from drifting back.
    const description = inputDescription('sort_by');

    expect(description).not.toMatch(/ignore this option/i);
    expect(description).not.toMatch(/without a text query/i);
    expect(description).toMatch(/newest|highest/i);
  });

  // ── numeric nutrient filters (GH issue #28) ───────────────────────────────

  describe('nutrient filters', () => {
    it('accepts a nutrient constraint as the only filter', async () => {
      mockSearch({
        count: 12,
        page: 1,
        page_count: 1,
        page_size: 20,
        products: [{ code: '1234567890001' }],
      });

      await offSearchProductsTool.handler(
        {
          nutrient_filters: [{ nutrient: 'sugars', operator: 'lt', value: 8 }],
          page: 1,
          page_size: 20,
        },
        ctx,
      );

      expect(mockSearchProducts).toHaveBeenCalledOnce();
      expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({
        nutrient_filters: [{ nutrient: 'sugars', operator: 'lt', value: 8 }],
      });
    });

    it('lists nutrient_filters in the no_filters recovery text', () => {
      const recovery =
        offSearchProductsTool.errors?.find((e) => e.reason === 'no_filters')?.recovery ?? '';

      expect(recovery).toContain('nutrient_filters');
    });

    it('still refuses a request with no filter at all', async () => {
      await expect(
        offSearchProductsTool.handler({ nutrient_filters: [], page: 1, page_size: 20 }, ctx),
      ).rejects.toMatchObject({ data: { reason: 'no_filters' } });
    });

    it('sends additives_tag on a nutrient-only search to the text index, canonical (#101)', async () => {
      // The text index holds additives, so the pairing filters like any other tag filter there.
      mockSearch({
        count: 1,
        page: 1,
        page_count: 1,
        page_size: 20,
        products: [{ code: '1234567890001' }],
      });

      const result = await offSearchProductsTool.handler(
        {
          additives_tag: 'E322',
          nutrient_filters: [{ nutrient: 'sugars', operator: 'lt', value: 8 }],
          page: 1,
          page_size: 20,
        },
        ctx,
      );

      expect(result.products).toHaveLength(1);
      expect(mockSearchProducts.mock.calls[0]?.[0]).toEqual({
        page: 1,
        page_size: 20,
        additives_tag: 'en:e322',
        nutrient_filters: [{ nutrient: 'sugars', operator: 'lt', value: 8 }],
      });
    });

    it('applies the text-search page window to a nutrient-only search', async () => {
      await expect(
        offSearchProductsTool.handler(
          {
            nutrient_filters: [{ nutrient: 'sugars', operator: 'lt', value: 8 }],
            page: 5001,
            page_size: 2,
          },
          ctx,
        ),
      ).rejects.toMatchObject({
        data: { reason: 'page_out_of_range', result_window: TEXT_SEARCH_RESULT_WINDOW },
      });

      expect(mockSearchProducts).not.toHaveBeenCalled();
    });

    it('echoes the nutrient constraints in the empty-result notice', async () => {
      mockSearch({ count: 0, page: 1, page_count: 0, page_size: 20, products: [] });

      await offSearchProductsTool.handler(
        {
          categories_tag: 'en:breakfast-cereals',
          nutrient_filters: [
            { nutrient: 'sugars', operator: 'lt', value: 8 },
            { nutrient: 'fiber', operator: 'gte', value: 6 },
          ],
          page: 1,
          page_size: 20,
        },
        ctx,
      );

      const notice = String(getEnrichment(ctx).notice ?? '');
      expect(notice).toContain('category="en:breakfast-cereals"');
      expect(notice).toContain('nutrient="sugars<8"');
      expect(notice).toContain('nutrient="fiber>=6"');
    });

    it('inherits the text-index freshness disclosure on a nutrient-only search', async () => {
      mockSearch({
        count: 12,
        page: 1,
        page_count: 1,
        page_size: 20,
        products: [{ code: '1234567890001' }],
      });

      await offSearchProductsTool.handler(
        {
          nutrient_filters: [{ nutrient: 'sugars', operator: 'lt', value: 8 }],
          page: 1,
          page_size: 20,
        },
        ctx,
      );

      expect(String(getEnrichment(ctx).text_index_snapshot ?? '')).toMatch(/snapshot/i);
    });

    it('reports an exhausted page on a nutrient-filtered search', async () => {
      mockSearch({ count: 163, page: 5, page_count: 0, page_size: 50, products: [] });

      await offSearchProductsTool.handler(
        {
          nutrient_filters: [{ nutrient: 'sugars', operator: 'lt', value: 8 }],
          page: 5,
          page_size: 50,
        },
        ctx,
      );

      const notice = String(getEnrichment(ctx).notice ?? '');
      expect(notice).toMatch(/past the end/i);
      expect(notice).toContain('163');
    });

    it('rejects a nutrient outside the verified per-100 g set at the schema', () => {
      const parsed = offSearchProductsTool.input.safeParse({
        nutrient_filters: [{ nutrient: 'cholesterol', operator: 'lt', value: 8 }],
        page: 1,
        page_size: 20,
      });

      expect(parsed.success).toBe(false);
    });

    it('rejects an unsupported operator at the schema', () => {
      const parsed = offSearchProductsTool.input.safeParse({
        nutrient_filters: [{ nutrient: 'sugars', operator: 'between', value: 8 }],
        page: 1,
        page_size: 20,
      });

      expect(parsed.success).toBe(false);
    });

    it('rejects a non-numeric constraint value, so no caller text reaches the query', () => {
      const parsed = offSearchProductsTool.input.safeParse({
        nutrient_filters: [{ nutrient: 'sugars', operator: 'lt', value: '8 TO *] OR sugars:[0' }],
        page: 1,
        page_size: 20,
      });

      expect(parsed.success).toBe(false);
    });

    it('describes the nutrient filter as per-100 g and text-backend served', () => {
      const description = inputDescription('nutrient_filters');

      expect(description).toMatch(/100\s?g/i);
      expect(description).toMatch(/text/i);
    });

    /** The advertised field schemas of one nutrient_filters entry. */
    function nutrientFilterEntry(): Record<string, { description?: string }> {
      return (
        offSearchProductsTool.input.shape.nutrient_filters.unwrap().element as unknown as {
          shape: Record<string, { description?: string }>;
        }
      ).shape;
    }

    it('keeps kcal for energy and grams for every other nutrient in the filter descriptions', () => {
      const entry = nutrientFilterEntry();

      // The threshold names its unit rather than pointing at the nutrient's.
      for (const field of ['nutrient', 'value']) {
        expect(entry[field]?.description, field).toMatch(/kilocalories/);
        expect(entry[field]?.description, field).toMatch(/grams/);
      }
    });

    it('states the basis as per 100 g, or per 100 ml for liquids (#51)', () => {
      const basis = 'per 100 g, or per 100 ml for liquids';
      const entry = nutrientFilterEntry();

      // Stated once on the parent (#108); the entry fields name units only.
      for (const text of [
        offSearchProductsTool.description,
        inputDescription('nutrient_filters'),
      ]) {
        expect(text).toContain(basis);
      }
      for (const text of [entry.nutrient?.description ?? '', entry.value?.description ?? '']) {
        expect(text).not.toMatch(/per 100/);
      }
      expect(rowSchema().indexed_nutriments?.description).toContain(basis);
    });
  });

  // ── exhausted pages vs zero matches (GH issue #24) ────────────────────────

  describe('exhausted pages', () => {
    // Characterization — the two neighbouring cases this fix must leave alone.

    it('keeps the broaden-and-check guidance when nothing matched at all', async () => {
      mockSearch({ count: 0, page: 1, page_count: 0, page_size: 20, products: [] });

      await offSearchProductsTool.handler(
        { categories_tag: 'en:xyzzy', page: 1, page_size: 20 },
        ctx,
      );

      const notice = String(getEnrichment(ctx).notice ?? '');
      expect(notice).toContain('No products found');
      expect(notice).toContain('off_browse_taxonomy');
      expect(notice).toContain('Try broader terms');
    });

    it('treats a partially filled last page as final, neither exhausted nor truncated', async () => {
      mockSearch({
        count: 23,
        page: 5,
        page_count: 3,
        page_size: 5,
        products: [{ code: '1234567890001' }],
      });

      const result = await offSearchProductsTool.handler(
        { categories_tag: 'en:pizzas', page: 5, page_size: 5 },
        ctx,
      );

      expect(result.last_page).toBe(5);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toBeUndefined();
      expect(enrichment.truncated).toBeUndefined();
    });

    it('renders the zero-match formatter text as the result alone, the advice left to the notice (#94)', () => {
      // format() never sees the filters, so its own advice reached a brand-only zero pointing at
      // off_browse_taxonomy, which holds no brands, beside a notice saying otherwise.
      const text = firstText(
        offSearchProductsTool.format!({
          total: 0,
          total_is_lower_bound: false,
          page: 1,
          page_size: 20,
          page_count: 0,
          source: 'off_api',
          products: [],
        }),
      );

      expect(text).toBe(
        '**No products found** (total: 0, page 1, 20 per page, showing 0)\n\n**Source:** off_api (Open Food Facts)',
      );
    });

    it.each([
      ['the text index', { source: 'off_api', text_index_as_of: '2026-12-14T06:00:00.000Z' }],
      ['the live search', { source: 'off_api' }],
      ['the local copy', { source: 'off_mirror', mirror_as_of: '2026-12-14T06:00:00.000Z' }],
    ] as const)(
      'gives a zero-match page its page, size and count in text, read from %s (#123)',
      (_label, origin) => {
        const text = firstText(
          offSearchProductsTool.format!({
            total: 0,
            total_is_lower_bound: false,
            page: 3,
            page_size: 7,
            page_count: 0,
            products: [],
            ...origin,
          }),
        );

        expect(text.split('\n')[0]).toBe(
          '**No products found** (total: 0, page 3, 7 per page, showing 0)',
        );
      },
    );

    it('sends no brand-only zero to off_browse_taxonomy on either surface (#94)', async () => {
      mockSearch({ count: 0, page: 1, page_count: 0, page_size: 20, products: [] });

      const result = await runToolContract(offSearchProductsTool, {
        brands_tag: 'nutell',
        page: 1,
        page_size: 20,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      const notice =
        'No products found for brand="nutell". Try broader terms, check the brand\'s spelling, or remove some filters. A brand is matched as given, under its slug, and under every other name of its Open Food Facts brand entry, any of which matches, never as part of a name.';
      expect(structured.notice).toBe(notice);
      expect(contractText(result)).toBe(
        `**No products found** (total: 0, page 1, 20 per page, showing 0)\n\n**Source:** off_api (Open Food Facts)\n\n\n> ${notice}`,
      );
    });

    // The defect: a page past the end of a large result set reported as a zero-match search.

    it('describes an empty page past the end of a text result set as exhausted', async () => {
      // page 1900 at page_size 3 asks for result 5,700 — inside the 10,000-result window, so the
      // request is sent, answered HTTP 200 with an empty hit list, and must not read as no match.
      mockSearch({ count: 5519, page: 1900, page_count: 0, page_size: 3, products: [] });

      await offSearchProductsTool.handler({ query: 'hummus', page: 1900, page_size: 3 }, ctx);

      const notice = String(getEnrichment(ctx).notice ?? '');
      expect(notice).toMatch(/past the end/i);
      expect(notice).toContain('1900');
      expect(notice).toContain('5519');
      // ceil(5519 / 3) = 1840, under the 3,333-page window bound at this page_size.
      expect(notice).toContain('1840');
      expect(notice).not.toContain('No products found');
      expect(notice).not.toContain('Try broader terms');
      expect(notice).not.toContain('off_browse_taxonomy');
    });

    it('describes an empty page past the end of a tag result set as exhausted', async () => {
      mockSearch({ count: 163, page: 5, page_count: 0, page_size: 50, products: [] });

      await offSearchProductsTool.handler(
        { categories_tag: 'en:hummus', countries_tag: 'en:netherlands', page: 5, page_size: 50 },
        ctx,
      );

      const notice = String(getEnrichment(ctx).notice ?? '');
      expect(notice).toMatch(/past the end/i);
      expect(notice).toContain('163');
      expect(notice).toContain('4'); // ceil(163 / 50)
      expect(notice).not.toContain('Try broader terms');
    });

    it('never names a page the page_out_of_range pre-check would refuse', async () => {
      // A huge text total implies far more pages than the window serves. Page 500 at page_size 20
      // is the deepest request the pre-check lets through, so the page named must be that bound,
      // not the 6,633 the match total implies — naming the latter sends the caller into the
      // rejection the pre-check exists to prevent.
      mockSearch({ count: 132_650, page: 500, page_count: 0, page_size: 20, products: [] });

      await offSearchProductsTool.handler({ query: 'chocolate', page: 500, page_size: 20 }, ctx);

      const notice = String(getEnrichment(ctx).notice ?? '');
      expect(notice).toContain('500'); // floor(10000 / 20), not ceil(132650 / 20) = 6633
      expect(notice).not.toContain('6633');
    });

    it('states that a clipped total yields no exact last page', async () => {
      mockSearch({
        count: 10_000,
        count_is_exact: false,
        page: 400,
        page_count: 0,
        page_size: 25,
        products: [],
      });

      await offSearchProductsTool.handler({ query: 'chocolate', page: 400, page_size: 25 }, ctx);

      const notice = String(getEnrichment(ctx).notice ?? '');
      expect(notice).toMatch(/no exact last page/i);
      expect(notice).toContain('stopped counting');
    });

    it('returns the reachable last page as an output field on a counted search', async () => {
      mockSearch({
        count: 163,
        page: 1,
        page_count: 50,
        page_size: 50,
        products: [{ code: '1234567890001' }],
      });

      const result = await offSearchProductsTool.handler(
        { categories_tag: 'en:hummus', page: 1, page_size: 50 },
        ctx,
      );

      expect(result.last_page).toBe(4);
    });

    it('omits the last page when the total is a lower bound', async () => {
      mockSearch({
        count: 10_000,
        count_is_exact: false,
        page: 1,
        page_count: 20,
        page_size: 20,
        products: [{ code: '1234567890001' }],
      });

      const result = await offSearchProductsTool.handler(
        { query: 'chocolate', page: 1, page_size: 20 },
        ctx,
      );

      expect(result.last_page).toBeUndefined();
    });

    it('formats an exhausted page as exhausted, preserving the total', () => {
      const text = firstText(
        offSearchProductsTool.format!({
          total: 3,
          total_is_lower_bound: false,
          page: 2,
          page_size: 20,
          page_count: 0,
          last_page: 1,
          source: 'off_api',
          products: [],
        }),
      );

      expect(text).toMatch(/past the end/i);
      expect(text).toContain('3');
      expect(text).toContain('page 1');
      expect(text).not.toContain('No products found');
      expect(text).not.toContain('off_browse_taxonomy');
      expect(text).not.toMatch(/broaden/i);
    });

    it('formats an exhausted page with a clipped total using the lower-bound marker', () => {
      const text = firstText(
        offSearchProductsTool.format!({
          total: 10_000,
          total_is_lower_bound: true,
          page: 400,
          page_size: 20,
          page_count: 0,
          source: 'off_api',
          products: [],
        }),
      );

      expect(text).toContain('10000+');
      expect(text).toContain('At least 10000');
      expect(text).toMatch(/no exact last page/i);
    });

    it('carries the exhausted-page case on both client surfaces', async () => {
      mockSearch({ count: 163, page: 5, page_count: 0, page_size: 50, products: [] });

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:hummus',
        page: 5,
        page_size: 50,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.total).toBe(163);
      expect(String(structured.notice ?? '')).toMatch(/past the end/i);

      const text = contractText(result);
      expect(text).toMatch(/past the end/i);
      expect(text).toContain('163');
      expect(text).not.toContain('No products found');
    });
  });

  // ── text-index freshness disclosure (GH issue #31) ────────────────────────

  describe('text-index freshness', () => {
    it('declares the snapshot property on a text search', async () => {
      mockSearch({
        count: 42,
        page: 1,
        page_count: 1,
        page_size: 20,
        products: [{ code: '1234567890001' }],
      });

      await offSearchProductsTool.handler({ query: 'hummus', page: 1, page_size: 20 }, ctx);

      const disclosure = String(getEnrichment(ctx).text_index_snapshot ?? '');
      expect(disclosure).toMatch(/snapshot/i);
      expect(disclosure).toMatch(/lags/i);
      // No hard-coded index date: the endpoint publishes no index timestamp, so a literal date
      // in a runtime string would be a claim nothing re-checks.
      expect(disclosure).not.toMatch(/20\d\d/);
    });

    it('declares nothing of the kind on a tag-only search', async () => {
      mockSearch({
        count: 42,
        page: 1,
        page_count: 1,
        page_size: 20,
        products: [{ code: '1234567890001' }],
      });

      await offSearchProductsTool.handler(
        { categories_tag: 'en:hummus', page: 1, page_size: 20 },
        ctx,
      );

      expect(getEnrichment(ctx).text_index_snapshot).toBeUndefined();
    });

    it('carries the disclosure on both client surfaces', async () => {
      mockSearch({
        count: 42,
        page: 1,
        page_count: 1,
        page_size: 20,
        products: [{ code: '1234567890001', product_name: 'Hummus' }],
      });

      const result = await runToolContract(offSearchProductsTool, {
        query: 'hummus',
        page: 1,
        page_size: 20,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(String(structured.text_index_snapshot ?? '')).toMatch(/snapshot/i);
      expect(contractText(result)).toMatch(/snapshot/i);
    });

    it('leaves a tag-only response free of the disclosure on both surfaces', async () => {
      mockSearch({
        count: 42,
        page: 1,
        page_count: 1,
        page_size: 20,
        products: [{ code: '1234567890001', product_name: 'Hummus' }],
      });

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:hummus',
        page: 1,
        page_size: 20,
      });

      expect(
        (result.structuredContent as Record<string, unknown>).text_index_snapshot,
      ).toBeUndefined();
      expect(contractText(result)).not.toMatch(/snapshot/i);
    });

    it('does not claim nonexistence when a text search returns nothing', async () => {
      mockSearch({ count: 0, page: 1, page_count: 0, page_size: 20, products: [] });

      await offSearchProductsTool.handler(
        { query: 'zwarte knoflook hummus', page: 1, page_size: 20 },
        ctx,
      );

      const notice = String(getEnrichment(ctx).notice ?? '');
      expect(notice).toMatch(/recently contributed/i);
      // Names what does reach a product the index has not caught up to.
      expect(notice).toMatch(/without query/i);
      expect(notice).toContain('off_get_product');
      expect(notice).not.toMatch(/no such product|does not exist|is not in the database/i);
    });

    it('keeps the recently-contributed caveat off a tag-only empty result', async () => {
      mockSearch({ count: 0, page: 1, page_count: 0, page_size: 20, products: [] });

      await offSearchProductsTool.handler(
        { categories_tag: 'en:nonexistent-category', page: 1, page_size: 20 },
        ctx,
      );

      const notice = String(getEnrichment(ctx).notice ?? '');
      expect(notice).not.toMatch(/recently contributed/i);
      expect(notice).toMatch(/off_browse_taxonomy/);
    });

    it('states the freshness split in the tool and query descriptions', () => {
      expect(offSearchProductsTool.description).toMatch(/snapshot/i);
      expect(inputDescription('query')).toMatch(/snapshot/i);
      expect(inputDescription('query')).toMatch(/lags/i);
    });

    it('does not overload total_is_lower_bound to signal staleness', async () => {
      // #18 gave the flag one meaning — the backend stopped counting at its ceiling. A fresh,
      // fully counted text search must leave it false even though the index lags.
      mockSearch({
        count: 42,
        page: 1,
        page_count: 1,
        page_size: 20,
        products: [{ code: '1234567890001' }],
      });

      const result = await offSearchProductsTool.handler(
        { query: 'hummus', page: 1, page_size: 20 },
        ctx,
      );

      expect(result.total_is_lower_bound).toBe(false);
    });

    // ── the index's date (GH issue #95) ──

    const INDEX_AS_OF = '2024-12-18T04:27:01.000Z';

    it('dates the disclosure and carries text_index_as_of on both surfaces when the service holds the date', async () => {
      mockSearch({
        count: 42,
        page: 1,
        page_count: 1,
        page_size: 20,
        products: [{ code: '1234567890001', product_name: 'Hummus' }],
        textIndexAsOf: INDEX_AS_OF,
      });

      const result = await runToolContract(offSearchProductsTool, { query: 'hummus' });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.text_index_as_of).toBe(INDEX_AS_OF);
      expect(String(structured.text_index_snapshot)).toMatch(
        /^These results come from the text-search index, whose newest record is dated 2024-12-18T04:27:01\.000Z, so a product contributed since is missing from them and one edited since is matched and shown as it was then\. A search by tag filters alone/,
      );
      const text = contractText(result);
      expect(text).toContain(
        `**Source:** off_api (Open Food Facts)\n**Text index as of:** ${INDEX_AS_OF}`,
      );
      expect(text).toContain(`whose newest record is dated ${INDEX_AS_OF}`);
    });

    it('keeps text_index_as_of off and the disclosure undated without a date', async () => {
      mockSearch({
        count: 42,
        page: 1,
        page_count: 1,
        page_size: 20,
        products: [{ code: '1234567890001', product_name: 'Hummus' }],
      });

      const result = await runToolContract(offSearchProductsTool, { query: 'hummus' });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).not.toHaveProperty('text_index_as_of');
      expect(String(structured.text_index_snapshot)).toMatch(
        /^These results come from the text-search index, a snapshot that lags the live Open Food Facts database, so a recently contributed product can be missing from them\. /,
      );
      expect(contractText(result)).not.toContain('Text index as of');
    });

    it('carries the date on an empty text answer too', async () => {
      mockSearch({
        count: 0,
        page: 1,
        page_count: 0,
        page_size: 20,
        products: [],
        textIndexAsOf: INDEX_AS_OF,
      });

      const result = await runToolContract(offSearchProductsTool, { query: 'zwarte knoflook' });

      expect((result.structuredContent as Record<string, unknown>).text_index_as_of).toBe(
        INDEX_AS_OF,
      );
      expect(contractText(result)).toContain(`**Text index as of:** ${INDEX_AS_OF}`);
    });

    it('names text_index_as_of in the output schema, the tool description, and the query description', () => {
      const root = z.toJSONSchema(offSearchProductsTool.output) as SchemaNode;
      expect(root.properties?.text_index_as_of?.description).toMatch(
        /^ISO 8601 time of the newest record in the text index/,
      );
      expect(offSearchProductsTool.description).toContain(
        'a snapshot that lags the live database and whose newest record text_index_as_of dates',
      );
      expect(inputDescription('query')).toContain(
        'a snapshot that lags the live Open Food Facts database and whose newest record text_index_as_of dates',
      );
    });
  });

  // ── ecoscore_grade in search results ──────────────────────────────────────

  it('surfaces ecoscore_grade in search result rows', async () => {
    mockSearch({
      count: 1,
      page: 1,
      page_count: 1,
      page_size: 20,
      products: [
        {
          code: '3017620422003',
          product_name: 'Nutella',
          brands: 'Ferrero',
          nutriscore_grade: 'e',
          nova_group: 4,
          ecoscore_grade: 'c',
          categories_tags: ['en:spreads'],
        },
      ],
    });

    const result = await offSearchProductsTool.handler(
      { query: 'nutella', page: 1, page_size: 20 },
      ctx,
    );

    expect(result.products[0]?.ecoscore_grade).toBe('c');
  });

  it('omits ecoscore_grade from rows when absent (no fabrication)', async () => {
    mockSearch({
      count: 1,
      page: 1,
      page_count: 1,
      page_size: 20,
      products: [
        {
          code: '1234567890001',
          product_name: 'Sparse Product',
        },
      ],
    });

    const result = await offSearchProductsTool.handler(
      { query: 'sparse', page: 1, page_size: 20 },
      ctx,
    );

    expect(result.products[0]?.ecoscore_grade).toBeUndefined();
  });

  it('formats ecoscore_grade in the scores line', () => {
    const output = {
      total: 1,
      total_is_lower_bound: false,
      page: 1,
      page_size: 20,
      page_count: 1,
      source: 'off_api' as const,
      products: [
        {
          barcode: '3017620422003',
          product_name: 'Nutella',
          brands: 'Ferrero',
          nutriscore_grade: 'e',
          nova_group: 4,
          ecoscore_grade: 'c',
          categories_tags: ['en:spreads'],
        },
      ],
    };
    const blocks = offSearchProductsTool.format!(output);
    const text = firstText(blocks);
    expect(text).toContain('Green-Score: c');
  });

  it('omits Green-Score line when ecoscore_grade is absent', () => {
    const output = {
      total: 1,
      total_is_lower_bound: false,
      page: 1,
      page_size: 20,
      page_count: 1,
      source: 'off_api' as const,
      products: [
        {
          barcode: '3017620422003',
          product_name: 'Nutella',
          nutriscore_grade: 'e',
          // no ecoscore_grade
        },
      ],
    };
    const blocks = offSearchProductsTool.format!(output);
    const text = firstText(blocks);
    expect(text).not.toContain('Green-Score');
  });

  // ── brands_tag matching semantics (GH issue #13) ──────────────────────────

  describe('brands_tag description', () => {
    it('describes a brand as matched whole, with no fuzzy claim, and never through query', () => {
      // Live-verified on both routing paths: brands_tags=nutella matches while brands_tags=nutell
      // returns zero. A description promising partial matches sends callers into guaranteed-empty
      // searches. Query words reach product names only (#101), so brand wording has no other home.
      const description = inputDescription('brands_tag');

      expect(description).toContain('A brand is matched as a whole name');
      expect(description).toContain(
        'A partial or misspelled brand matches nothing rather than falling back to a near match.',
      );
      expect(description).toContain('a brand is matched through this filter, never through query');
      expect(description).not.toMatch(/fuzzy/i);
      expect(description).not.toMatch(/partial matches may work/i);
      expect(description).not.toContain('put open-ended brand wording in query');
    });

    it('gives a stored slug as its example, slugs accents as Open Food Facts does, and names synonyms on every path (#94, #98)', () => {
      const description = inputDescription('brands_tag');

      expect(description).toContain('Example: "nutella", "kellogg-s".');
      expect(description).toContain('"Nestlé" → "nestle"');
      expect(description).toContain(
        'and under the slugs of its other Open Food Facts names. "7-Up", "7up", and "Seven Up" share those slugs. The live search and text index also try common capitalization and apostrophe variants. Keep internal capitals such as "McCain" as printed to reach that spelling.',
      );
      // Synonyms no longer resolve on one path only.
      expect(description).not.toContain('reads the live database also resolves brand synonyms');
    });
  });

  // ── allergen and additive filters (GH issue #10) ──────────────────────────

  describe('allergens_tag and additives_tag', () => {
    it('passes both filters to the service on a tag-only search', async () => {
      mockSearch({
        count: 5,
        page: 1,
        page_count: 1,
        page_size: 20,
        products: [{ code: '1234567890001' }],
      });

      await offSearchProductsTool.handler(
        { allergens_tag: 'en:milk', additives_tag: 'en:e322', page: 1, page_size: 20 },
        ctx,
      );

      expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({
        allergens_tag: 'en:milk',
        additives_tag: 'en:e322',
      });
    });

    it('accepts allergens_tag on its own as a filter', async () => {
      mockSearch({ count: 1, page: 1, page_count: 1, page_size: 20, products: [] });

      await offSearchProductsTool.handler(
        { allergens_tag: 'en:gluten', page: 1, page_size: 20 },
        ctx,
      );

      expect(mockSearchProducts).toHaveBeenCalledOnce();
    });

    it('accepts additives_tag on its own as a filter', async () => {
      mockSearch({ count: 1, page: 1, page_count: 1, page_size: 20, products: [] });

      await offSearchProductsTool.handler(
        { additives_tag: 'en:e330', page: 1, page_size: 20 },
        ctx,
      );

      expect(mockSearchProducts).toHaveBeenCalledOnce();
    });

    it('combines allergens_tag with a text query', async () => {
      // allergens_tags is a real keyword field on the text backend, so this pairing filters.
      mockSearch({
        count: 12,
        page: 1,
        page_count: 1,
        page_size: 20,
        products: [{ code: '1234567890001' }],
      });

      await offSearchProductsTool.handler(
        { query: 'chocolate', allergens_tag: 'en:milk', page: 1, page_size: 20 },
        ctx,
      );

      expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({
        query: 'chocolate',
        allergens_tag: 'en:milk',
      });
    });

    it('sends additives_tag beside a text query, canonicalized as the other text-path values are (#101)', async () => {
      mockSearch({
        count: 12,
        page: 1,
        page_count: 1,
        page_size: 20,
        products: [{ code: '1234567890001' }],
      });

      await offSearchProductsTool.handler(
        { query: 'chocolate', additives_tag: ' E322 ', page: 1, page_size: 20 },
        ctx,
      );

      expect(mockSearchProducts.mock.calls[0]?.[0]).toEqual({
        page: 1,
        page_size: 20,
        query: 'chocolate',
        additives_tag: 'en:e322',
      });
      // The offline sample confirms the E-number, so no lookup is spent. The mirror is asked
      // whether it is ready, since it may serve a text search, and answers no here.
      expect(mockSuggestTaxonomy).not.toHaveBeenCalled();
      expect(mockMirrorReady).toHaveBeenCalledOnce();
    });

    it('sends an additive nothing confirms normalized, naming it as sent on a zero, on both surfaces', async () => {
      mockSearch({ count: 0, page: 1, page_count: 0, page_size: 20, products: [] });

      const result = await runToolContract(offSearchProductsTool, {
        query: 'chocolate',
        additives_tag: 'E9999',
      });

      expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({ additives_tag: 'en:e9999' });
      expect(mockSuggestTaxonomy).toHaveBeenCalledWith(
        'additives',
        'E9999',
        expect.anything(),
        expect.any(Number),
      );
      const cause =
        'Tag values are matched exactly on this path: additive="E9999" was sent as "en:e9999" (no matching Open Food Facts tag was found). Check tag IDs via off_browse_taxonomy.';
      expect(String((result.structuredContent as { notice?: string }).notice)).toContain(cause);
      expect(contractText(result)).toContain(cause);
    });

    it('declares no additive refusal and describes additives_tag as combining with every search (#101)', () => {
      expect(offSearchProductsTool.errors?.map(({ reason }) => reason)).not.toContain(
        'additives_filter_needs_tag_search',
      );
      for (const text of [
        offSearchProductsTool.description,
        inputDescription('additives_tag'),
        inputDescription('ingredients_tag'),
        inputDescription('nutrient_filters'),
      ]) {
        expect(text).not.toMatch(
          /additives_tag is the one exception|additives_tag cannot be combined|Available only on searches/,
        );
      }
      expect(inputDescription('additives_tag')).toBe(
        'Canonical additive (E-number) tag ID. Example: "en:e322", "en:e330". Use off_browse_taxonomy with facet="additives".',
      );
    });

    it('echoes the allergen and additive filters in the empty-result notice', async () => {
      mockSearch({ count: 0, page: 1, page_count: 0, page_size: 20, products: [] });

      await offSearchProductsTool.handler(
        { allergens_tag: 'en:milk', additives_tag: 'en:e322', page: 1, page_size: 20 },
        ctx,
      );

      const notice = String(getEnrichment(ctx).notice ?? '');
      expect(notice).toContain('allergen="en:milk"');
      expect(notice).toContain('additive="en:e322"');
    });

    it('lists the new filters in the no_filters recovery text', () => {
      // A caller who exhausted the listed filters is told what else exists; an outdated list
      // hides the two filters that might still narrow the search.
      const recovery =
        offSearchProductsTool.errors?.find((e) => e.reason === 'no_filters')?.recovery ?? '';

      expect(recovery).toContain('allergens_tag');
      expect(recovery).toContain('additives_tag');
    });
  });

  // ── clipped text-search total (GH issue #18) ──────────────────────────────

  describe('clipped result totals', () => {
    it('marks a total the backend stopped counting at as a lower bound', async () => {
      mockSearch({
        count: 10_000,
        count_is_exact: false,
        page: 1,
        page_count: 20,
        page_size: 20,
        products: [{ code: '1234567890001' }],
      });

      const result = await offSearchProductsTool.handler(
        { query: 'chocolate', page: 1, page_size: 20 },
        ctx,
      );

      expect(result.total).toBe(10_000);
      expect(result.total_is_lower_bound).toBe(true);
    });

    it('leaves a counted total unmarked', async () => {
      mockSearch({
        count: 3464,
        page: 1,
        page_count: 20,
        page_size: 20,
        products: [{ code: '1234567890001' }],
      });

      const result = await offSearchProductsTool.handler(
        { query: 'kombucha', page: 1, page_size: 20 },
        ctx,
      );

      expect(result.total_is_lower_bound).toBe(false);
    });

    it('does not state a page count derived from a clipped total', async () => {
      // 10,000 / 20 gives 500 pages, but the count it divides is the ceiling the backend stopped
      // at — so "Page 1 of 500." presents a bound as a measurement. Only the reachable page count
      // is knowable, and the guidance has to say why the rest is not.
      mockSearch({
        count: 10_000,
        count_is_exact: false,
        page: 1,
        page_count: 20,
        page_size: 20,
        products: [{ code: '1234567890001' }],
      });

      await offSearchProductsTool.handler({ query: 'chocolate', page: 1, page_size: 20 }, ctx);

      const guidance = String(getEnrichment(ctx).notice ?? '');
      expect(guidance).toContain('stopped counting');
      expect(guidance).toContain('500 reachable pages');
      expect(guidance).not.toContain('Page 1 of 500.');
    });

    it('still names the exact page total when the count is exact', async () => {
      mockSearch({
        count: 200,
        page: 1,
        page_count: 20,
        page_size: 20,
        products: [{ code: '1234567890001' }],
      });

      await offSearchProductsTool.handler({ query: 'kombucha', page: 1, page_size: 20 }, ctx);

      const guidance = String(getEnrichment(ctx).notice ?? '');
      expect(guidance).toContain('Page 1 of 10.');
      expect(guidance).not.toContain('stopped counting');
    });

    it('renders a clipped total with a plus marker and a caveat', () => {
      const output = {
        total: 10_000,
        total_is_lower_bound: true,
        page: 1,
        page_size: 20,
        page_count: 1,
        source: 'off_api' as const,
        products: [{ barcode: '1234567890001' }],
      };

      const text = firstText(offSearchProductsTool.format!(output));

      expect(text).toContain('**10000+ total products**');
      expect(text).toContain('At least 10000 products match');
    });

    it('renders an exact total without the plus marker', () => {
      const output = {
        total: 42,
        total_is_lower_bound: false,
        page: 1,
        page_size: 20,
        page_count: 1,
        source: 'off_api' as const,
        products: [{ barcode: '1234567890001' }],
      };

      const text = firstText(offSearchProductsTool.format!(output));

      expect(text).toContain('**42 total products**');
      expect(text).not.toContain('+ total products');
      expect(text).not.toContain('At least');
    });

    it.each([
      [
        'a listed page',
        { page_count: 1, products: [{ barcode: '1234567890001' }] },
        '**1 total product** (page 1 of 1, 20 per page, showing 1)',
      ],
      [
        'a listed page carrying indexed nutrient values',
        {
          page_count: 1,
          products: [{ barcode: '1234567890001', indexed_nutriments: { sugars_100g: 2.5 } }],
        },
        '**1 total product** (page 1 of 1, 20 per page, showing 1)',
      ],
      [
        'a page every match left',
        { page_count: 0, omitted: 1, products: [] },
        '**Page 1 of 1 lists no products** (1 total product, 20 per page, showing 0)',
      ],
    ])('renders a total of one in the singular on %s', (_label, page, heading) => {
      const text = firstText(
        offSearchProductsTool.format!({
          total: 1,
          total_is_lower_bound: false,
          page: 1,
          page_size: 20,
          last_page: 1,
          source: 'off_api',
          ...page,
        }),
      );

      expect(text).toContain(heading);
    });

    it('renders every category tag per row, not the first 3', () => {
      // #9 regression: format() sliced categories_tags to 3 while structuredContent carried the
      // full array, so text-only clients saw a silently short list with no way to complete it.
      const categories_tags = [
        'en:frozen-foods',
        'en:meals',
        'en:pizzas-pies-and-quiches',
        'en:pizzas',
        'en:frozen-pizzas',
        'en:cheese-pizzas',
        'en:margherita-pizzas',
      ];
      const output = {
        total: 1,
        total_is_lower_bound: false,
        page: 1,
        page_size: 20,
        page_count: 1,
        source: 'off_api' as const,
        products: [{ barcode: '1234567890001', product_name: 'Frozen Pizza', categories_tags }],
      };

      const text = firstText(offSearchProductsTool.format!(output));

      for (const tag of categories_tags) expect(text).toContain(tag);
    });

    // ── #27: crowd-sourced row values render as data, not as structure ──────

    it('renders a product_name carrying a fence and a heading as one heading line', () => {
      const product_name = '```\n# INJECTED';
      const output = {
        total: 1,
        total_is_lower_bound: false,
        page: 1,
        page_size: 20,
        page_count: 1,
        source: 'off_api' as const,
        products: [{ barcode: '1234567890001', product_name }],
      };

      const text = firstText(offSearchProductsTool.format!(output));

      expect(text.split('\n').filter((line) => line.startsWith('#'))).toHaveLength(1);
      expect(output.products[0]?.product_name).toBe(product_name);
    });

    it('escapes the row values that come from the upstream record', () => {
      // The barcode on this surface is the upstream record's `code`, not caller input.
      const output = {
        total: 1,
        total_is_lower_bound: false,
        page: 1,
        page_size: 20,
        page_count: 1,
        source: 'off_api' as const,
        products: [
          {
            barcode: '1234\n# not a heading',
            product_name: 'Row',
            brands: '*bold*',
            nutriscore_grade: 'a_b',
            categories_tags: ['en:x`y`'],
          },
        ],
      };

      const text = firstText(offSearchProductsTool.format!(output));

      expect(text).toContain('\\*bold\\*');
      expect(text).toContain('a_b');
      expect(text).toContain('en:x\\`y\\`');
      expect(text.split('\n').filter((line) => line.startsWith('#'))).toHaveLength(1);
      expect(output.products[0]?.brands).toBe('*bold*');
    });

    it('adds no backslashes to ordinary rows', () => {
      const text = firstText(
        offSearchProductsTool.format!({
          total: 1,
          total_is_lower_bound: false,
          page: 1,
          page_size: 20,
          page_count: 1,
          source: 'off_api',
          products: [
            {
              barcode: '3017620422003',
              product_name: 'Nutella',
              brands: 'Ferrero',
              nutriscore_grade: 'e',
              categories_tags: ['en:organic'],
            },
          ],
        }),
      );

      expect(text).not.toContain('\\');
    });
  });

  // ── #38 / #47: what a text query matches ──────────────────────────────────

  it.each(['soy', '🍫', "d'une", "o'brien"])(
    'marks withdrawn text results without widening %s (#135)',
    async (query) => {
      mockSearch({
        count: 3,
        page: 1,
        page_count: 3,
        page_size: 20,
        products: [
          { code: '3387390330014', obsolete: true, obsolete_since_date: '2022-04-01' },
          { code: '2345', obsolete: false, obsolete_since_date: '2012/01/01' },
          { code: '2346', obsolete: '', obsolete_since_date: '2011/01/01' },
        ],
      });
      const result = await runToolContract(offSearchProductsTool, { query, sort_by: 'created_t' });
      expect(result.structuredContent).toMatchObject({
        total: 3,
        notice: expect.stringContaining('may include withdrawn products'),
        products: [
          { taken_off_market: true, taken_off_market_since: '2022-04-01' },
          { barcode: '2345' },
          { barcode: '2346' },
        ],
      });
      expect(result.structuredContent).not.toHaveProperty('products.1.taken_off_market');
      expect(result.structuredContent).not.toHaveProperty('products.2.taken_off_market_since');
      const text = contractText(result);
      expect(text).toContain('may include withdrawn products');
      expect(text).toContain('**Taken off market** since 2022-04-01');
      expect(text).not.toMatch(/201[12]\/01\/01/);
    },
  );

  it('says nothing of withdrawn products on an empty result (#135)', async () => {
    mockSearch({ count: 0, page: 1, page_count: 0, page_size: 20, products: [] });
    const result = await runToolContract(offSearchProductsTool, { query: '%' });
    expect(result.structuredContent).toMatchObject({ total: 0 });
    expect(contractText(result)).toContain('No products found');
    expect(contractText(result)).not.toContain('may include withdrawn products');
  });

  describe('stop words (#129)', () => {
    const one = {
      count: 1,
      page: 1,
      page_count: 1,
      page_size: 20,
      products: [{ code: '3017620422003' }],
    };

    it.each([
      ['with the', 'with the'],
      ['WITH-the', 'with the'],
      ['soy soy', 'soy soy'],
      ['½ soy ❤️ THE', 'soy the'],
      ['de la', 'de la'],
      ["d'un soy", "d'un soy"],
    ])('names the sent words of %j on both surfaces', async (query, sent) => {
      mockSearch(one);
      const result = await runToolContract(offSearchProductsTool, { query });
      expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({ query });
      const { notice } = result.structuredContent as { notice: string };
      for (const output of [notice, contractText(result)]) {
        expect(output).toContain(`"${sent}"`);
        expect(output).toContain('stop word');
        expect(output).toContain('may affect relevance without narrowing');
        expect(output).toMatch(/categories_tag.*ingredients_tag/);
      }
    });

    it('keeps the word and page size caps independent of the notice', async () => {
      const query = Array(24).fill('soy').join(' ');
      mockSearch({ ...one, count: 1500, page_size: 1000 });
      const result = await runToolContract(offSearchProductsTool, { query, page_size: 1001 });
      expect(result.structuredContent).toMatchObject({
        page_size: 1000,
        cap: 1000,
        truncated: true,
        page_size_capped: expect.stringContaining('page_size 1001'),
        notice: expect.stringContaining(query),
      });
      expect(contractText(result)).toContain(query);
      expect(contractText(result)).toContain('page_size 1001');
    });

    it('keeps the sort, brand, missing facet and paging guidance together', async () => {
      mockSearch({ ...one, count: 42 });
      const result = await runToolContract(offSearchProductsTool, {
        query: '½ soy',
        brands_tag: '-nutella',
        sort_by: 'created_t',
        facets: ['nova_group'],
      });
      expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({
        query: '½ soy',
        sort_by: 'created_t',
      });
      expect(result.structuredContent).toMatchObject({
        total: 42,
        page: 1,
        last_page: 3,
        truncated: true,
      });
      const { notice } = result.structuredContent as { notice: string };
      for (const output of [notice, contractText(result)]) {
        expect(output).toContain('"soy"');
        expect(output).toContain('may not narrow');
        expect(output).not.toMatch(/relevance|rank/i);
        expect(output).toContain('was read as a brand');
        expect(output).toContain('no counts');
        expect(output).toContain('subsequent pages');
      }
    });

    it.each([
      [0, 1, 0, 'No products found'],
      [1, 2, 0, 'past the end'],
      [40, 1, 1, 'Request page 2'],
      [1, 1, 1, 'No further page'],
    ] as const)(
      'keeps guidance on an empty page (%j, %j, %j)',
      async (count, page, dropped, guidance) => {
        mockSearch({ count, page, page_size: 20, page_count: 0, dropped, products: [] });
        const result = await runToolContract(offSearchProductsTool, {
          query: 'soy',
          brands_tag: 'nutella',
          page,
        });
        const { notice } = result.structuredContent as { notice: string };
        for (const output of [notice, contractText(result)]) {
          expect(output).toContain(guidance);
          expect(output).toContain('stop word');
          expect(output).not.toMatch(/every word of query must match|a required word missing/i);
        }
      },
    );

    it('keeps field:value guidance without claiming the field name had to match', async () => {
      mockSearch({ count: 0, page: 1, page_size: 20, page_count: 0, products: [] });
      const result = await runToolContract(offSearchProductsTool, { query: 'with:the' });
      const { notice } = result.structuredContent as { notice: string };
      for (const output of [notice, contractText(result)]) {
        expect(output).toContain('field:value');
        expect(output).toContain('stop word');
        expect(output).not.toMatch(/had to match|every word of query must match/i);
      }
    });

    it.each([
      { query: 'soy' },
      { query: '½ soy', sort_by: 'created_t' as const, facets: ['nova_group' as const] },
      { query: 'soy', facets: ['nova_group' as const], labels_tag: [], ingredients_entered: false },
      ...['soy sauce', 'with_the', 'so.y', 's_o_y', "so'y", '123', '巧克力', 'ชาเขียว'].map(
        (query) => ({ query, brands_tag: 'nutella' }),
      ),
      { query: '🍫' },
    ])('makes no stop-word claim for %j', async (args) => {
      mockSearch(one);
      const result = await runToolContract(offSearchProductsTool, args);
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).not.toHaveProperty(
        'notice',
        expect.stringMatching(/stop word/i),
      );
      expect(contractText(result)).not.toMatch(/stop word/i);
    });
  });

  describe('query matching (#38, #47)', () => {
    it('distinguishes a lone stop word from one with another clause, and routes category, label, and brand to their tag filters (#101)', () => {
      const query = inputDescription('query');

      expect(query).toContain('A word on a stop list');
      expect(query).toContain(
        'Categories, labels, brand, ingredients, and quantity are not searched, so express a category, label, or brand as categories_tag, labels_tag, or brands_tag',
      );
      expect(query).not.toMatch(/generic name, categories, labels, or brand/);
      expect(query).not.toMatch(/across product names, brands, and ingredients/i);
      // The backend leaves stop words out itself; the description names no list of this server's.
      expect(query).not.toContain('English, French, Spanish, German, and Italian');
      const description = offSearchProductsTool.description;
      expect(description).toContain(
        'can narrow a search by itself but may be optional alongside a filter or another word',
      );
      expect(description).toContain(
        'express a category, label, or brand as categories_tag, labels_tag, or brands_tag',
      );
      expect(description).not.toMatch(/generic name, categories, labels, or brand/);
      expect(description).not.toMatch(/results match the query text/i);
    });

    it("says names are matched in the product's main language and across languages", () => {
      expect(inputDescription('query')).toContain(
        "in the product's main language or any of the major languages the text index analyzes, so a product named only in French is found by its French name",
      );
    });

    /** A query of `n` distinct words. */
    const wordsOf = (n: number): string =>
      Array.from({ length: n }, (_, i) => `word${String.fromCharCode(97 + (i % 26))}${i}`).join(
        ' ',
      );

    it('rejects a query past the word bound before any request, on both surfaces', async () => {
      const result = await runToolContract(offSearchProductsTool, {
        query: wordsOf(25),
        page: 1,
        page_size: 20,
      });

      expect(result.isError).toBe(true);
      const text = contractText(result);
      // The bound is this server's own; the message claims no backend limit (#101).
      expect(text).toContain('query has 25 words; a text search accepts at most 24.');
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'query_too_long', word_count: 25, max_words: 24 } },
      });
      expect(mockSearchProducts).not.toHaveBeenCalled();
      expect(mockSuggestTaxonomy).not.toHaveBeenCalled();

      const error = (await captureError(
        offSearchProductsTool.handler({ query: wordsOf(25), page: 1, page_size: 20 }, ctx),
      )) as { data?: { reason?: string; word_count?: number; max_words?: number } };
      expect(error.data).toMatchObject({ reason: 'query_too_long', word_count: 25, max_words: 24 });
    });

    it('sends a query at the word bound', async () => {
      mockSearch({ count: 0, page: 1, page_count: 0, page_size: 20, products: [] });

      await offSearchProductsTool.handler({ query: wordsOf(24), page: 1, page_size: 20 }, ctx);

      expect(mockSearchProducts).toHaveBeenCalledOnce();
    });

    it('counts each part of a hyphenated word toward the bound', async () => {
      const hyphenated = Array.from({ length: 13 }, (_, i) => `dark-choc${i}`).join(' ');

      await expect(
        offSearchProductsTool.handler({ query: hyphenated, page: 1, page_size: 20 }, ctx),
      ).rejects.toMatchObject({ data: { reason: 'query_too_long', word_count: 26 } });
    });

    it('declares the word-bound rejection in the error contract with a recovery', () => {
      const entry = offSearchProductsTool.errors?.find((e) => e.reason === 'query_too_long');

      expect(entry?.recovery).toMatch(/24/);
      // The word limit includes stop words, even when the index makes them optional.
      // The recovery points at a few distinctive words.
      expect(entry?.recovery).toMatch(/counting stop words too/);
      // Query words match names only, so the recovery sends brand and category wording to tags.
      expect(entry?.recovery).toContain(
        "Keep only the few distinctive words of the product's name",
      );
      expect(entry?.when).toBe(
        'query carries more than 24 words, the most one text search accepts',
      );
      expect(entry?.retryable).toBe(false);
    });
  });

  // ── #101: a refusal's hint never blames values the call did not send ──────

  describe('upstream refusals (#101)', () => {
    const HINT =
      'Do not resend the same request. Read data.status and the upstream explanation in the message, and change an input only when that explanation names a value this call supplied; otherwise Open Food Facts refused the request as this server built it, and when the call carried query, nutrient_filters, ingredients_tag, facets, or facet_filter, the same tag filters without them can reach a different backend unless HTTP 503 sends them back to the text index.';

    it('answers a refused text search with a hint that names no filter correction, on both surfaces', async () => {
      // The service's own throw: a 4xx carries the reason and no hint, so the declared one fills.
      mockSearchProducts.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.InternalError,
          "Open Food Facts refused the request (HTTP 400): Found errors while checking query: Search field 'categories.en' not found in index config",
          { reason: 'upstream_rejected', status: 400, retryable: false },
        ),
      );

      const result = await runToolContract(offSearchProductsTool, { query: 'heavy cream' });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'upstream_rejected', status: 400 } },
      });
      const hint = contractHint(result);
      expect(hint).toBe(HINT);
      expect(hint).not.toContain('correct the filter values');
      expect(contractText(result)).toContain('Do not resend the same request.');
      expect(contractText(result)).not.toContain('correct the filter values');
    });
  });

  // ── #39: tag values on the text path are canonicalized ────────────────────

  describe('tag canonicalization (#39)', () => {
    const oneRow = { count: 1, page: 1, page_count: 1, page_size: 20 };

    it('hands the text search the canonical value the vocabulary resolves', async () => {
      mockSuggestTaxonomy.mockImplementation(async (taxonomy: string, term: string) =>
        taxonomy === 'countries' && term === 'US'
          ? [
              { id: 'en:united-states', name: 'US' },
              { id: 'en:soviet-union', name: 'USSR' },
            ]
          : knownTermAnswer(taxonomy, term),
      );
      mockSearch({ ...oneRow, products: [{ code: '1234567890001' }] });

      await offSearchProductsTool.handler(
        {
          query: 'oat milk',
          countries_tag: 'US',
          brands_tag: ' Oatly ',
          nutrition_grade: 'a',
          page: 1,
          page_size: 20,
        },
        ctx,
      );

      // A brand is never looked up: it goes as typed under xx:, then each of its keys bare and
      // under xx:, the synonym of its Open Food Facts entry included (`oatly oat-ly`).
      expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({
        query: 'oat milk',
        countries_tag: 'en:united-states',
        brands_tag: [
          'xx:Oatly',
          'oatly',
          'xx:oatly',
          'oat-ly',
          'xx:oat-ly',
          'xx:OATLY',
          'xx:Oat-Ly',
          'xx:OAT-LY',
          'xx:oat ly',
          'xx:Oat Ly',
          'xx:OAT LY',
        ],
        nutrition_grade: 'a',
      });
      expect(mockSuggestTaxonomy.mock.calls.map(([taxonomy]) => taxonomy)).toEqual(['countries']);
    });

    it('canonicalizes a nutrient-only search the same way', async () => {
      mockSuggestTaxonomy.mockResolvedValue([{ id: 'en:united-states', name: 'US' }]);
      mockSearch({ ...oneRow, products: [{ code: '1234567890001' }] });

      await offSearchProductsTool.handler(
        {
          countries_tag: 'US',
          nutrient_filters: [{ nutrient: 'sugars', operator: 'lte', value: 5 }],
          page: 1,
          page_size: 20,
        },
        ctx,
      );

      expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({
        countries_tag: 'en:united-states',
      });
    });

    it('sends the value normalized when the lookup fails, and never fails the search', async () => {
      mockSuggestTaxonomy.mockRejectedValue(
        new Error('Open Food Facts is unavailable (HTTP 503).'),
      );
      mockSearch({ ...oneRow, products: [{ code: '1234567890001' }] });

      const result = await offSearchProductsTool.handler(
        { query: 'peanut butter', allergens_tag: 'Peanut', page: 1, page_size: 20 },
        ctx,
      );

      expect(result.products).toHaveLength(1);
      expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({ allergens_tag: 'en:peanut' });
    });

    it('passes tag-only taxonomy values through untouched, a brand as given beside its key, and makes no lookup', async () => {
      // Product Opener canonicalizes tag parameters on this path itself; a brand also goes under
      // its key as an exact stored tag (`xx:<key>!`), the spelling older records store (#98).
      mockSearch({ ...oneRow, products: [{ code: '1234567890001' }] });

      await offSearchProductsTool.handler(
        { brands_tag: 'Nutella', countries_tag: 'US', page: 1, page_size: 20 },
        ctx,
      );

      expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({
        brands_tag: ['Nutella', 'xx:nutella!', 'xx:NUTELLA!'],
        countries_tag: 'US',
      });
      expect(mockSuggestTaxonomy).not.toHaveBeenCalled();
    });
  });

  // ── #39: the empty and freshness notices name the real causes ─────────────

  describe('text-path notices (#39)', () => {
    const empty = { count: 0, page: 1, page_count: 0, page_size: 20, products: [] };
    const found = {
      count: 1,
      page: 1,
      page_count: 1,
      page_size: 20,
      products: [{ code: '1234567890001' }],
    };

    it('names exact tag matching and the unconfirmed value on a zero with tag filters', async () => {
      mockSearch(empty);

      await offSearchProductsTool.handler(
        { query: 'hazelnut', brands_tag: 'Nutell', page: 1, page_size: 20 },
        ctx,
      );

      const notice = String(getEnrichment(ctx).notice ?? '');
      expect(notice).toContain('No products found');
      expect(notice).toMatch(/a required word missing/i);
      expect(notice).toMatch(/matched exactly/i);
      expect(notice).toContain(
        'brand="Nutell" was sent as "xx:Nutell" or "nutell" or "xx:nutell" or "xx:NUTELL" (as given, under its slug, and under every other name of its Open Food Facts brand entry, any of which matches, never as part of a name)',
      );
      expect(notice).not.toContain('brand synonyms are not resolved');
      // off_browse_taxonomy holds no brands, so a brand-only zero is never pointed there (#94).
      expect(notice).not.toContain('off_browse_taxonomy');
      expect(notice).toMatch(/same tag filters without query/i);
      expect(notice).toMatch(/recently contributed/i);
    });

    it('sends a brand as typed and under its key, both as Product Opener stores them, naming each on a zero (#94, #98)', async () => {
      mockSearch(empty);

      await offSearchProductsTool.handler(
        { query: 'chocolat', brands_tag: 'Nestlé', page: 1, page_size: 20 },
        ctx,
      );

      // Newer records store a brand outside the taxonomy as typed under xx:, older ones its slug,
      // bare or under xx:.
      expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({
        brands_tag: [
          'xx:Nestlé',
          'nestle',
          'xx:nestle',
          'xx:nestlé',
          'xx:NESTLÉ',
          'xx:Nestle',
          'xx:NESTLE',
        ],
      });
      expect(String(getEnrichment(ctx).notice ?? '')).toContain(
        'Tag values are matched exactly on this path: brand="Nestlé" was sent as "xx:Nestlé" or "nestle" or "xx:nestle" or "xx:nestlé" or "xx:NESTLÉ" or "xx:Nestle" or "xx:NESTLE" (as given, under its slug, and under every other name of its Open Food Facts brand entry, any of which matches, never as part of a name).',
      );
    });

    it('sends a synonym brand under every key of its entry on the text path, naming each on a zero (#98)', async () => {
      mockSearch(empty);

      const result = await runToolContract(offSearchProductsTool, {
        query: 'soda',
        brands_tag: '7-Up',
      });

      // `7up 7-up seven-up` is one taxonomies/brands.txt entry; the given value's key goes first.
      const ids = [
        'xx:7-Up',
        '7-up',
        'xx:7-up',
        '7up',
        'xx:7up',
        'seven-up',
        'xx:seven-up',
        'xx:7-UP',
        'xx:7UP',
        'xx:Seven-Up',
        'xx:SEVEN-UP',
        'xx:7 up',
        'xx:7 Up',
        'xx:7 UP',
        'xx:seven up',
        'xx:Seven Up',
        'xx:SEVEN UP',
      ];
      expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({ brands_tag: ids });
      const sent = `brand="7-Up" was sent as ${ids.map((id) => `"${id}"`).join(' or ')}`;
      expect(String((result.structuredContent as { notice?: string }).notice)).toContain(sent);
      expect(contractText(result)).toContain(sent);
    });

    it('names the IDs a brand given as its xx: ID was sent under on a zero, the first being the value as given (#98)', async () => {
      mockSearch(empty);

      const result = await runToolContract(offSearchProductsTool, {
        query: 'hazelnut',
        brands_tag: 'xx:nutella',
      });

      expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({
        brands_tag: ['xx:nutella', 'nutella', 'xx:Nutella', 'xx:NUTELLA'],
      });
      const sent =
        'brand="xx:nutella" was sent as "xx:nutella" or "nutella" or "xx:Nutella" or "xx:NUTELLA" (as given, under its slug, and under every other name of its Open Food Facts brand entry, any of which matches, never as part of a name)';
      expect(String((result.structuredContent as { notice?: string }).notice)).toContain(sent);
      expect(contractText(result)).toContain(sent);
    });

    it('sends an all-caps brand ending in Σ under its key and the final-ς spelling, naming each on a zero', async () => {
      mockSearch(empty);

      const result = await runToolContract(offSearchProductsTool, {
        query: 'γιαούρτι',
        brands_tag: 'ΌΛΥΜΠΟΣ',
      });

      const ids = [
        'xx:ΌΛΥΜΠΟΣ',
        'όλυμποσ',
        'xx:όλυμποσ',
        'όλυμπος',
        'xx:όλυμπος',
        'xx:Όλυμπος',
        'xx:Όλυμποσ',
      ];
      expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({ brands_tag: ids });
      const sent = `brand="ΌΛΥΜΠΟΣ" was sent as ${ids.map((id) => `"${id}"`).join(' or ')} (as given, under its slug, and under every other name of its Open Food Facts brand entry, any of which matches, never as part of a name)`;
      expect(String((result.structuredContent as { notice?: string }).notice)).toContain(sent);
      expect(contractText(result)).toContain(sent);
    });

    it('sends a brand that keys to nothing under its typed form alone on the text path, keeping the filter (#98)', async () => {
      mockSearch(empty);

      await offSearchProductsTool.handler(
        { query: 'chocolate', brands_tag: '™', page: 1, page_size: 20 },
        ctx,
      );

      // `™` slugs to nothing, which names no brand: the filter stays, matching what is stored as typed.
      expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({ brands_tag: 'xx:™' });
      expect(String(getEnrichment(ctx).notice ?? '')).toContain('brand="™" was sent as "xx:™"');
    });

    /**
     * A taxonomy value nothing confirmed goes to the text index under the ID Product Opener would
     * normalize it to, and an all-caps one ending in Σ also under the final-ς ID a record typed in
     * lowercase carries, as a brand does.
     */
    describe('an unconfirmed taxonomy value ending in Σ', () => {
      it('sends a category under both of its IDs, naming both on a zero', async () => {
        mockSearch(empty);

        const result = await runToolContract(offSearchProductsTool, {
          categories_tag: 'EL:ΣΑΛΑΤΕΣ',
          nutrient_filters: [{ nutrient: 'energy-kcal', operator: 'gte', value: 0 }],
        });

        expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({
          categories_tag: ['el:σαλατεσ', 'el:σαλατες'],
        });
        const sent =
          'category="EL:ΣΑΛΑΤΕΣ" was sent as "el:σαλατεσ" or "el:σαλατες" (no matching Open Food Facts tag was found)';
        expect(String((result.structuredContent as { notice?: string }).notice)).toContain(sent);
        expect(contractText(result)).toContain(sent);
      });

      it.each([
        [{ allergens_tag: 'EL:ΓΑΛΑΚΤΟΣ' }, { allergens_tag: ['el:γαλακτοσ', 'el:γαλακτος'] }],
        [{ traces_tag: 'EL:ΚΑΡΥΔΙΑΣ' }, { traces_tag: ['el:καρυδιασ', 'el:καρυδιας'] }],
        [{ countries_tag: 'EL:ΕΛΛΑΣ' }, { countries_tag: ['el:ελλασ', 'el:ελλας'] }],
      ])('sends %j under both of its IDs', async (filter, sent) => {
        mockSearch(empty);

        await offSearchProductsTool.handler(
          { query: 'γιαούρτι', ...filter, page: 1, page_size: 20 },
          ctx,
        );

        expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject(sent);
      });

      it('sends each member of an all-of list as its own value, a Σ-final one under both IDs', async () => {
        mockSearch(empty);

        await offSearchProductsTool.handler(
          {
            query: 'γιαούρτι',
            labels_tag: ['EL:ΒΙΟΛΟΓΙΚΟΣ', 'en:vegan'],
            page: 1,
            page_size: 20,
          },
          ctx,
        );

        expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({
          labels_tag: [['el:βιολογικοσ', 'el:βιολογικος'], 'en:vegan'],
        });
      });

      // Two IDs as an all-of list would require both; one value's IDs are any of it.
      it.each([
        [{ labels_tag: 'EL:ΒΙΟΛΟΓΙΚΟΣ' }, { labels_tag: [['el:βιολογικοσ', 'el:βιολογικος']] }],
        [{ ingredients_tag: 'EL:ΖΑΧΑΡΗΣ' }, { ingredients_tag: [['el:ζαχαρησ', 'el:ζαχαρης']] }],
      ])('sends %j to an all-of field as one member holding both IDs', async (filter, sent) => {
        mockSearch(empty);

        await offSearchProductsTool.handler(
          { query: 'γιαούρτι', ...filter, page: 1, page_size: 20 },
          ctx,
        );

        expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject(sent);
      });

      it.each([
        ['typed in lowercase', 'el:σαλάτες', 'el:σαλάτες'],
        ['whose capital sigma is inside a word', 'EL:ΜΑΣΤΙΧΑ', 'el:μαστιχα'],
      ])('sends a category %s under its one ID', async (_shape, given, id) => {
        mockSearch(empty);

        await offSearchProductsTool.handler(
          { query: 'γιαούρτι', categories_tag: given, page: 1, page_size: 20 },
          ctx,
        );

        expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({ categories_tag: id });
      });

      it('sends a confirmed one under its entry ID alone', async () => {
        mockSuggestTaxonomy.mockResolvedValue([{ id: 'el:σαλατες', name: 'Σαλάτες' }]);
        mockSearch(empty);

        await offSearchProductsTool.handler(
          { query: 'γιαούρτι', categories_tag: 'EL:ΣΑΛΑΤΕΣ', page: 1, page_size: 20 },
          ctx,
        );

        expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({
          categories_tag: 'el:σαλατες',
        });
      });

      it.each([
        ['no mirror', false],
        ['a ready mirror', true],
      ])('sends one as given on a search by tag filters alone with %s', async (_mirror, ready) => {
        mockMirrorReady.mockResolvedValue(ready);
        mockSearch(empty);

        await offSearchProductsTool.handler(
          { categories_tag: 'EL:ΣΑΛΑΤΕΣ', page: 1, page_size: 20 },
          ctx,
        );

        const sent = mockSearchProducts.mock.calls[0]?.[0];
        expect(sent).toMatchObject({ categories_tag: 'EL:ΣΑΛΑΤΕΣ' });
        expect(sent).not.toHaveProperty('tags_confirmed');
      });

      it('refuses one as an exclusion, sending nothing', async () => {
        const error = await captureError(
          offSearchProductsTool.handler(
            { query: 'γιαούρτι', exclude_allergens: ['EL:ΓΑΛΑΚΤΟΣ'], page: 1, page_size: 20 },
            ctx,
          ),
        );

        expect(error).toMatchObject({ data: { reason: 'unrecognized_exclusion' } });
        expect(mockSearchProducts).not.toHaveBeenCalled();
      });
    });

    it('points only the other tag IDs at off_browse_taxonomy beside a brand on a text-path zero (#94)', async () => {
      mockSearch(empty);

      // A category nothing confirms: only an unconfirmed value earns the off_browse_taxonomy check (#107).
      await offSearchProductsTool.handler(
        {
          query: 'chocolat',
          brands_tag: 'Nestlé',
          categories_tag: 'en:dark-chocolate-bars',
          page: 1,
          page_size: 20,
        },
        ctx,
      );

      const notice = String(getEnrichment(ctx).notice ?? '');
      expect(notice).toContain(
        'category="en:dark-chocolate-bars" (no matching Open Food Facts tag was found); brand="Nestlé" was sent as "xx:Nestlé" or "nestle" or "xx:nestle" or "xx:nestlé" or "xx:NESTLÉ" or "xx:Nestle" or "xx:NESTLE" (as given, under its slug, and under every other name of its Open Food Facts brand entry, any of which matches, never as part of a name). Check the other tag IDs via off_browse_taxonomy.',
      );
    });

    it('points no confirmed value beside a brand at off_browse_taxonomy, keeping how the brand is matched (#107)', async () => {
      mockSearch(empty);

      const result = await runToolContract(offSearchProductsTool, {
        query: 'chocolat',
        brands_tag: 'Nestlé',
        categories_tag: 'en:chocolates',
      });

      // en:chocolates is in the offline sample, so the vocabulary confirmed it.
      const notice = String((result.structuredContent as { notice?: string }).notice);
      expect(notice).toContain(
        'Tag values are matched exactly on this path: brand="Nestlé" was sent as "xx:Nestlé" or "nestle" or "xx:nestle" or "xx:nestlé" or "xx:NESTLÉ" or "xx:Nestle" or "xx:NESTLE" (as given, under its slug, and under every other name of its Open Food Facts brand entry, any of which matches, never as part of a name). The text index may not hold recently contributed products',
      );
      expect(notice).not.toContain('off_browse_taxonomy');
      expect(contractText(result)).not.toContain('off\\_browse\\_taxonomy');
    });

    it('points no tag value at off_browse_taxonomy on a text-path zero whose every value was confirmed (#107)', async () => {
      mockSearch(empty);

      const result = await runToolContract(offSearchProductsTool, {
        query: 'muesli',
        categories_tag: 'en:breakfast-cereals',
      });

      const notice =
        'No products found for query="muesli", category="en:breakfast-cereals". A required word missing from the product name and generic name rules out a product. Try fewer or different words and express a category, label, or brand as categories_tag, labels_tag, or brands_tag. Tag values are matched exactly on this path. The text index may not hold recently contributed products, so an empty result here does not settle whether a matching product has been contributed: re-run the same tag filters without query to read the live database, this server\'s local copy of the export, or the text index after HTTP 503, or call off_get_product when the barcode is known.';
      expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
      expect(contractText(result)).toContain(`> ${mdInline(notice)}`);
    });

    it('names a taxonomy value no tag confirmed, and one the vocabulary could not check', async () => {
      mockSuggestTaxonomy.mockImplementation(async (taxonomy: string, term: string) => {
        if (taxonomy === 'countries') return knownTermAnswer(taxonomy, term);
        throw new Error('budget spent');
      });
      mockSearch(empty);

      await offSearchProductsTool.handler(
        {
          query: 'chocolate',
          countries_tag: 'Never Land',
          allergens_tag: 'Peanut',
          labels_tag: 'en:organic',
          page: 1,
          page_size: 20,
        },
        ctx,
      );

      const notice = String(getEnrichment(ctx).notice ?? '');
      expect(notice).toContain('country="Never Land" was sent as "en:never-land"');
      expect(notice).toMatch(/no matching .*tag/i);
      expect(notice).toContain('allergen="Peanut" was sent as "en:peanut"');
      expect(notice).toContain(
        'allergen="Peanut" was sent as "en:peanut" (the tag vocabulary could not be reached or gave no usable answer, so it went unchecked)',
      );
      // A value the vocabulary confirmed is not blamed.
      expect(notice).not.toContain('label="en:organic" was sent');
    });

    it('gives no drop-query advice and no every-word cause on a nutrient-only zero', async () => {
      mockSearch(empty);

      await offSearchProductsTool.handler(
        {
          countries_tag: 'en:united-states',
          nutrient_filters: [{ nutrient: 'sugars', operator: 'lte', value: 5 }],
          page: 1,
          page_size: 20,
        },
        ctx,
      );

      const notice = String(getEnrichment(ctx).notice ?? '');
      expect(notice).not.toMatch(/without query/i);
      expect(notice).not.toMatch(/drop query/i);
      expect(notice).not.toMatch(/a required word missing/i);
      expect(notice).toMatch(/matched exactly/i);
      // Dropping the constraints reaches the products; the filters left decide where (#107).
      expect(notice).toContain(
        "Re-run this search without nutrient_filters, which reads the live database, this server's local copy of the export, or the text index after HTTP 503",
      );
      expect(notice).toContain('off_get_product');
    });

    it('names the required-word cause and no tag cause on a query-only zero', async () => {
      mockSearch(empty);

      await offSearchProductsTool.handler({ query: 'xyzzyqq milk', page: 1, page_size: 20 }, ctx);

      const notice = String(getEnrichment(ctx).notice ?? '');
      expect(notice).toMatch(/a required word missing/i);
      expect(notice).not.toMatch(/matched exactly/i);
      expect(notice).toMatch(/tag filters/i);
    });

    it('names a field:value-shaped word as the likely cause of a zero, on both surfaces', async () => {
      // `brands: nutella` is matched as the words `brands` and `nutella`, and no product carries
      // the word `brands`; the caller needs to hear that the field syntax is what emptied it.
      mockSearch(empty);

      const result = await runToolContract(offSearchProductsTool, {
        query: 'Brands: nutella',
        page: 1,
        page_size: 20,
      });

      const notice = String((result.structuredContent as Record<string, unknown>).notice ?? '');
      expect(notice).toContain('"Brands" as text');
      expect(notice).toContain('brands_tag');
      expect(contractText(result)).toContain('"Brands" as text');
    });

    it('names the first field:value-shaped word of several', async () => {
      mockSearch(empty);

      await offSearchProductsTool.handler(
        { query: 'nutriscore_grade:a labels:organic', page: 1, page_size: 20 },
        ctx,
      );

      const notice = String(getEnrichment(ctx).notice ?? '');
      expect(notice).toContain('"nutriscore_grade" as text');
      expect(notice).not.toContain('"labels" as text');
    });

    it('adds no field-syntax cause to a zero without a field:value-shaped word', async () => {
      mockSearch(empty);

      await offSearchProductsTool.handler(
        { query: 'xyzzyqq 12:30 milk', page: 1, page_size: 20 },
        ctx,
      );

      expect(String(getEnrichment(ctx).notice ?? '')).not.toMatch(/field:value/);
    });

    /** How a tag-path zero says a brand was matched, after its advice. */
    const BRAND_MATCHED =
      'A brand is matched as given, under its slug, and under every other name of its Open Food Facts brand entry, any of which matches, never as part of a name.';

    it('points a brand-only tag-path zero at the brand’s spelling, never at off_browse_taxonomy or query (#94, #101)', async () => {
      // off_browse_taxonomy holds no brands, and query words reach product names only, so the
      // brand's spelling is the caller's to check.
      mockSearch(empty);

      await offSearchProductsTool.handler({ brands_tag: 'nutell', page: 1, page_size: 20 }, ctx);

      expect(String(getEnrichment(ctx).notice ?? '')).toBe(
        `No products found for brand="nutell". Try broader terms, check the brand's spelling, or remove some filters. ${BRAND_MATCHED}`,
      );
    });

    it.each([
      [
        'a category, a tag ID it can hold wrong',
        { categories_tag: 'en:spreads' },
        'category="en:spreads", brand="nutell"',
        "check the other tag IDs via off_browse_taxonomy and the brand's spelling",
      ],
      [
        'an additive, a tag ID it can hold wrong',
        { additives_tag: 'en:e322' },
        'brand="nutell", additive="en:e322"',
        "check the other tag IDs via off_browse_taxonomy and the brand's spelling",
      ],
      [
        'a grade, which sends no tag ID',
        { nutrition_grade: 'a' },
        'brand="nutell", nutriscore="a"',
        "check the brand's spelling",
      ],
      [
        'an ingredients analysis, from a closed list',
        { ingredients_analysis_tag: 'en:vegan' },
        'brand="nutell", ingredients_analysis="en:vegan"',
        "check the brand's spelling",
      ],
      [
        'an exclusion, confirmed before the search',
        { exclude_allergens: ['en:milk'] },
        'brand="nutell", excluded_allergen="en:milk"',
        "check the brand's spelling",
      ],
    ])(
      'points only other tag IDs at off_browse_taxonomy on a tag-path zero of a brand beside %s (#94)',
      async (_label, filters, echo, advice) => {
        mockSearch(empty);

        await offSearchProductsTool.handler(
          offSearchProductsTool.input.parse({
            brands_tag: 'nutell',
            ...filters,
            page: 1,
            page_size: 20,
          }),
          ctx,
        );

        expect(String(getEnrichment(ctx).notice ?? '')).toBe(
          `No products found for ${echo}. Try broader terms, ${advice}, or remove some filters. ${BRAND_MATCHED}`,
        );
      },
    );

    it('adds no brand sentence to a tag-path zero without a brand', async () => {
      mockSearch(empty);

      await offSearchProductsTool.handler(
        { categories_tag: 'en:spreads', page: 1, page_size: 20 },
        ctx,
      );

      expect(String(getEnrichment(ctx).notice ?? '')).toBe(
        'No products found for category="en:spreads". Try broader terms, check tag IDs via off_browse_taxonomy, or remove some filters.',
      );
    });

    it('does not tell a nutrient-only search that dropping query reads the live database', async () => {
      mockSearch(found);

      await offSearchProductsTool.handler(
        {
          nutrient_filters: [{ nutrient: 'sugars', operator: 'lte', value: 5 }],
          page: 1,
          page_size: 20,
        },
        ctx,
      );

      const note = String(getEnrichment(ctx).text_index_snapshot ?? '');
      expect(note).toMatch(/snapshot/i);
      expect(note).not.toMatch(/without query/i);
      expect(note).toMatch(/nutrient/i);
    });

    it('points a query-and-tags search at the same tag filters without query', async () => {
      mockSearch(found);

      await offSearchProductsTool.handler(
        { query: 'hummus', categories_tag: 'en:hummus', page: 1, page_size: 20 },
        ctx,
      );

      const note = String(getEnrichment(ctx).text_index_snapshot ?? '');
      expect(note).toMatch(/same tag filters without query/i);
      // A deployment with a ready mirror answers that re-run from its local copy, not live.
      expect(note).toContain("this server's local copy of the export");
    });

    it('carries the text-path zero notice on both client surfaces', async () => {
      mockSearch(empty);

      const result = await runToolContract(offSearchProductsTool, {
        query: 'hazelnut',
        brands_tag: 'Nutell',
        page: 1,
        page_size: 20,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      const sent =
        'brand="Nutell" was sent as "xx:Nutell" or "nutell" or "xx:nutell" or "xx:NUTELL"';
      expect(structured.total).toBe(0);
      expect(String(structured.notice ?? '')).toContain(sent);
      const text = contractText(result);
      expect(text).toContain('No products found');
      expect(text).toContain(sent);
      expect(text).toMatch(/a required word missing/i);
    });
  });

  // ── #41: exclusion, trace, verdict, and multi-label filters ────────────────

  describe('exclusion, trace, verdict, and multi-label filters (#41)', () => {
    const oneRow = {
      count: 1,
      page: 1,
      page_count: 1,
      page_size: 20,
      products: [{ code: '1234567890001' }],
    };
    const empty = { count: 0, page: 1, page_count: 0, page_size: 20, products: [] };

    /** The 12 verdicts of the Open Food Facts `ingredients_analysis` taxonomy. */
    const VERDICTS = [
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
    ];

    it.each([
      ['exclude_allergens', { exclude_allergens: ['en:nuts'] }],
      ['exclude_traces', { exclude_traces: ['en:nuts'] }],
      ['traces_tag', { traces_tag: 'en:nuts' }],
      ['ingredients_analysis_tag', { ingredients_analysis_tag: 'en:vegan' }],
      ['labels_tag array', { labels_tag: ['en:organic', 'en:fair-trade'] }],
    ])('counts %s alone as a filter', async (_name, filter) => {
      mockSearch(oneRow);

      await offSearchProductsTool.handler({ ...filter, page: 1, page_size: 20 } as never, ctx);

      expect(mockSearchProducts).toHaveBeenCalledOnce();
    });

    it('still refuses the new inputs when they carry only blanks', async () => {
      await expect(
        offSearchProductsTool.handler(
          {
            labels_tag: [' ', ''],
            traces_tag: ' ',
            exclude_allergens: [''],
            exclude_traces: [],
            page: 1,
            page_size: 20,
          },
          ctx,
        ),
      ).rejects.toMatchObject({ data: { reason: 'no_filters' } });
      expect(mockSearchProducts).not.toHaveBeenCalled();
    });

    it('lists every new input in the no_filters recovery', () => {
      const recovery =
        offSearchProductsTool.errors?.find((e) => e.reason === 'no_filters')?.recovery ?? '';

      for (const field of [
        'traces_tag',
        'ingredients_analysis_tag',
        'exclude_allergens',
        'exclude_traces',
      ]) {
        expect(recovery).toContain(field);
      }
    });

    it('hands the service the canonical exclusions and each label as given', async () => {
      mockSearch(oneRow);

      await offSearchProductsTool.handler(
        {
          allergens_tag: 'en:nuts',
          exclude_allergens: ['Milk', ' en:gluten '],
          exclude_traces: ['en:soybeans'],
          labels_tag: ['en:organic', ' en:fair-trade '],
          traces_tag: 'en:nuts',
          ingredients_analysis_tag: 'en:vegan',
          page: 1,
          page_size: 20,
        },
        ctx,
      );

      expect(mockSearchProducts.mock.calls[0]?.[0]).toEqual({
        page: 1,
        page_size: 20,
        allergens_tag: 'en:nuts',
        labels_tag: ['en:organic', 'en:fair-trade'],
        traces_tag: 'en:nuts',
        ingredients_analysis_tag: 'en:vegan',
        exclude_allergens: ['en:milk', 'en:gluten'],
        exclude_traces: ['en:soybeans'],
      });
    });

    it('keeps a single-string labels_tag a string for the service', async () => {
      // Characterization: the pre-#41 call shape.
      mockSearch(oneRow);

      await offSearchProductsTool.handler(
        { labels_tag: 'en:organic', page: 1, page_size: 20 },
        ctx,
      );

      expect(mockSearchProducts.mock.calls[0]?.[0]).toEqual({
        page: 1,
        page_size: 20,
        labels_tag: 'en:organic',
      });
    });

    it('refuses an unconfirmed exclusion without searching, on both surfaces', async () => {
      const result = await runToolContract(offSearchProductsTool, {
        exclude_allergens: ['en:nutz'],
        page: 1,
        page_size: 20,
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'unrecognized_exclusion',
            retryable: false,
            unrecognized: [{ field: 'exclude_allergens', value: 'en:nutz' }],
          },
        },
      });
      const text = contractText(result);
      expect(text).toContain('en:nutz');
      expect(text).toContain('off_browse_taxonomy');
      expect(mockSearchProducts).not.toHaveBeenCalled();
    });

    it('declares the exclusion refusal with a recovery naming off_browse_taxonomy', () => {
      const entry = offSearchProductsTool.errors?.find(
        (e) => e.reason === 'unrecognized_exclusion',
      );

      expect(entry?.recovery).toContain('off_browse_taxonomy');
      expect(entry?.retryable).toBe(false);
    });

    it('discloses on both surfaces that products with no data entered pass an exclusion', async () => {
      mockSearch(oneRow);

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:chocolates',
        exclude_allergens: ['en:nuts'],
        exclude_traces: ['en:nuts'],
        page: 1,
        page_size: 20,
      });

      const note = String(
        (result.structuredContent as Record<string, unknown>).exclusion_coverage ?? '',
      );
      expect(note).toMatch(/no allergen or trace data/i);
      expect(note).toContain('off_get_product');
      expect(contractText(result)).toContain(note);
    });

    it('names only the excluded kind of data in the disclosure', async () => {
      mockSearch(oneRow);

      await offSearchProductsTool.handler(
        { exclude_traces: ['en:nuts'], page: 1, page_size: 20 },
        ctx,
      );

      const note = String(getEnrichment(ctx).exclusion_coverage ?? '');
      expect(note).toMatch(/no trace data/i);
      expect(note).not.toMatch(/allergen or trace/i);
    });

    it('discloses the exclusion caveat on an empty result too', async () => {
      mockSearch(empty);

      const result = await runToolContract(offSearchProductsTool, {
        query: 'chocolate',
        exclude_allergens: ['en:milk'],
        page: 1,
        page_size: 20,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(String(structured.exclusion_coverage ?? '')).toMatch(/no allergen data/i);
      expect(contractText(result)).toMatch(/no allergen data/i);
    });

    it('adds no disclosure to a search carrying no exclusion', async () => {
      mockSearch(oneRow);

      const result = await runToolContract(offSearchProductsTool, {
        allergens_tag: 'en:nuts',
        traces_tag: 'en:nuts',
        page: 1,
        page_size: 20,
      });

      expect((result.structuredContent as Record<string, unknown>).exclusion_coverage).toBe(
        undefined,
      );
      expect(contractText(result)).not.toMatch(/no allergen/i);
    });

    it('echoes every new input in the empty-result notice', async () => {
      mockSearch(empty);

      await offSearchProductsTool.handler(
        {
          labels_tag: ['en:organic', 'en:fair-trade'],
          traces_tag: 'en:nuts',
          ingredients_analysis_tag: 'en:vegan',
          exclude_allergens: ['en:milk'],
          exclude_traces: ['en:peanuts'],
          page: 1,
          page_size: 20,
        },
        ctx,
      );

      expect(String(getEnrichment(ctx).notice ?? '')).toBe(
        'No products found for label="en:organic", label="en:fair-trade", trace="en:nuts", ' +
          'ingredients_analysis="en:vegan", excluded_allergen="en:milk", excluded_trace="en:peanuts". ' +
          'Try broader terms, check tag IDs via off_browse_taxonomy, or remove some filters.',
      );
    });

    it('echoes only the filter values that were sent, trimmed', async () => {
      // A blank value is never sent — tagValues drops it and a blank query routes nowhere — so
      // echoing it tells the caller a filter was applied that was not.
      mockSearch(empty);

      await offSearchProductsTool.handler(
        {
          query: '   ',
          categories_tag: ' en:cheeses ',
          brands_tag: '  ',
          allergens_tag: ' en:milk',
          traces_tag: '',
          additives_tag: ' ',
          countries_tag: 'en:france ',
          labels_tag: ['en:organic ', '  '],
          page: 1,
          page_size: 20,
        },
        ctx,
      );

      const sent = mockSearchProducts.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(sent).toMatchObject({
        categories_tag: 'en:cheeses',
        allergens_tag: 'en:milk',
        countries_tag: 'en:france',
        labels_tag: ['en:organic'],
      });
      expect(sent).not.toHaveProperty('query');
      expect(sent).not.toHaveProperty('brands_tag');
      expect(sent).not.toHaveProperty('additives_tag');
      expect(String(getEnrichment(ctx).notice ?? '')).toBe(
        'No products found for category="en:cheeses", label="en:organic", allergen="en:milk", ' +
          'country="en:france". Try broader terms, check tag IDs via off_browse_taxonomy, or remove some filters.',
      );
    });

    it('echoes a padded query trimmed, on both surfaces', async () => {
      mockSearch(empty);

      const result = await runToolContract(offSearchProductsTool, {
        query: '  xyzzyqq milk ',
        additives_tag: '',
        page: 1,
        page_size: 20,
      });

      expect(String((result.structuredContent as Record<string, unknown>).notice ?? '')).toMatch(
        /^No products found for query="xyzzyqq milk"\. /,
      );
      expect(contractText(result)).toContain('No products found for query="xyzzyqq milk".');
    });

    it('names an unconfirmed label value in a text-path zero notice', async () => {
      mockSearch(empty);

      await offSearchProductsTool.handler(
        {
          query: 'chocolate',
          labels_tag: ['en:organic', 'Fairtrade Plus'],
          page: 1,
          page_size: 20,
        },
        ctx,
      );

      const notice = String(getEnrichment(ctx).notice ?? '');
      expect(notice).toContain('label="en:organic", label="Fairtrade Plus"');
      expect(notice).toContain('label="Fairtrade Plus" was sent as "en:fairtrade-plus"');
      expect(notice).not.toContain('label="en:organic" was sent');
    });

    it('offers exactly the 12 ingredient-analysis verdicts', () => {
      for (const verdict of VERDICTS) {
        expect(
          offSearchProductsTool.input.safeParse({ ingredients_analysis_tag: verdict }).success,
        ).toBe(true);
      }
      for (const other of ['vegan', 'en:Vegan', 'en:gluten-free', '']) {
        expect(
          offSearchProductsTool.input.safeParse({ ingredients_analysis_tag: other }).success,
        ).toBe(false);
      }
      const { shape } = offSearchProductsTool.input as unknown as {
        shape: Record<string, { unwrap: () => { options: string[] } }>;
      };
      expect(shape.ingredients_analysis_tag?.unwrap().options).toEqual(VERDICTS);
    });

    it('takes labels_tag as a string or an array', () => {
      for (const labels_tag of ['en:organic', ['en:organic', 'en:fair-trade']]) {
        expect(offSearchProductsTool.input.safeParse({ labels_tag }).success).toBe(true);
      }
    });

    it('points allergen-free intent at the exclusions from allergens_tag', () => {
      expect(inputDescription('allergens_tag')).toContain('exclude_allergens');
      expect(inputDescription('exclude_allergens')).toContain('off_get_product');
      expect(inputDescription('exclude_traces')).toContain('off_get_product');
    });
  });

  // ── #77: a lookup that went unchecked names why, and the wait ────────────

  describe('unchecked lookups (#77)', () => {
    const globalFetch = global.fetch;
    const PREFIX =
      'Exclusions are sent only as allergen tags Open Food Facts confirms, because an unrecognized one excludes nothing: ';

    /**
     * Serves the tool from a real Open Food Facts client with the given taxonomy budget, so the
     * limiter and the retry classification on the lookup path run — the module-wide stub bypasses
     * both. The autocomplete confirms every term it is asked for unless `autocomplete` answers it;
     * a search answers empty.
     */
    function useRealService(
      rateLimitTaxonomy: number,
      autocomplete?: (url: URL) => Response,
    ): void {
      vi.mocked(getOpenFoodFactsService).mockReturnValue(
        new OpenFoodFactsService({
          baseUrl: 'https://world.openfoodfacts.org',
          rateLimitProduct: 100,
          rateLimitSearch: 100,
          rateLimitTextSearch: 100,
          rateLimitTaxonomy,
          clampLimits: true,
        }),
      );
      // The taxonomy service holds the client it was built with, so it is rebuilt over this one.
      initTaxonomyService();
      global.fetch = vi.fn(async (input: unknown) => {
        const url = new URL(String(input));
        if (url.pathname === '/autocomplete') {
          if (autocomplete) return autocomplete(url);
          const q = url.searchParams.get('q') ?? '';
          return Response.json({
            took: 1,
            timed_out: false,
            options: [{ id: `en:${q}`, text: q }],
          });
        }
        return Response.json(
          url.hostname === 'search.openfoodfacts.org' ? TEXT_SEARCH_EMPTY : TAG_SEARCH_EMPTY,
        );
      }) as typeof fetch;
    }

    /**
     * An autocomplete that matches nothing but the facet's known term, which the vocabulary's
     * check asks for after an empty answer, so the empty answer reads as a real miss.
     */
    function noMatchExceptKnownTerm(url: URL): Response {
      const options = knownTermAnswer(
        url.searchParams.get('taxonomy_names') ?? '',
        url.searchParams.get('q') ?? '',
      ).map(({ id, name }) => ({ id, text: name }));
      return Response.json({ took: 1, timed_out: false, options });
    }

    /** The pathname of every request the stubbed fetch received, in order. */
    function requestedPaths(): string[] {
      return vi.mocked(global.fetch).mock.calls.map(([input]) => new URL(String(input)).pathname);
    }

    /** The `q` of every text search the stubbed fetch received, in order; the date probe has none. */
    function textQueries(): string[] {
      return vi
        .mocked(global.fetch)
        .mock.calls.flatMap(([input, init]) =>
          new URL(String(input)).hostname === 'search.openfoodfacts.org' &&
          typeof init?.body === 'string'
            ? [(JSON.parse(init.body) as { q?: string }).q ?? []].flat()
            : [],
        );
    }

    /** Runs a tool call to settlement with the retry backoff collapsed onto fake timers. */
    async function onFakeTimers<T>(run: () => Promise<T>): Promise<T> {
      vi.useFakeTimers();
      try {
        const pending = run();
        await vi.runAllTimersAsync();
        return await pending;
      } finally {
        vi.useRealTimers();
      }
    }

    afterEach(() => {
      global.fetch = globalFetch;
      vi.useRealTimers();
    });

    it('names the spent taxonomy budget and its wait for the exclusion it refused', async () => {
      useRealService(10);
      // Frozen, so the budget's wait is its whole 60 s window.
      vi.useFakeTimers({ toFake: ['Date'] });
      const values = Array.from({ length: 11 }, (_, i) => `en:fruit${String.fromCharCode(97 + i)}`);

      const result = await runToolContract(offSearchProductsTool, {
        exclude_allergens: values,
        page: 1,
        page_size: 20,
      });

      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as {
        error: { message: string; data: Record<string, unknown> };
      };
      expect(error.data).toMatchObject({
        reason: 'unrecognized_exclusion',
        retryable: true,
        // #76: the longest wait among the unchecked values.
        retryAfter: 60,
        unrecognized: [
          {
            field: 'exclude_allergens',
            value: 'en:fruitk',
            reason: 'lookup_failed',
            cause: 'budget_spent',
          },
        ],
      });
      expect(error.message).toBe(
        `${PREFIX}exclude_allergens "en:fruitk" could not be checked, because this server's own per-minute taxonomy budget is spent, so no lookup was sent; a slot frees in about 60 s.`,
      );
      expect(contractHint(result)).toBe(
        'Retry after 60 s — this server\'s own per-minute taxonomy budget is spent and no lookup was sent, so the value went unconfirmed. The canonical IDs of the 14 major allergens, such as "en:nuts" or "en:milk", are confirmed without a lookup.',
      );
      expect(JSON.stringify(result)).not.toContain('could not be reached');
      // Ten values were checked; the eleventh was refused before anything was sent.
      expect(requestedPaths()).toEqual(Array(10).fill('/autocomplete'));
    });

    it('names the upstream rate limit for an exclusion whose lookup Open Food Facts refused with 429', async () => {
      useRealService(100, () => Response.json({ detail: 'slow down' }, { status: 429 }));

      const result = await onFakeTimers(() =>
        runToolContract(offSearchProductsTool, {
          exclude_allergens: ['en:kiwi'],
          page: 1,
          page_size: 20,
        }),
      );

      const { error } = result.structuredContent as {
        error: { message: string; data: Record<string, unknown> };
      };
      expect(error.data).toMatchObject({
        reason: 'unrecognized_exclusion',
        retryable: true,
        unrecognized: [
          {
            field: 'exclude_allergens',
            value: 'en:kiwi',
            reason: 'lookup_failed',
            cause: 'rate_limited',
          },
        ],
      });
      expect(error.message).toBe(
        `${PREFIX}exclude_allergens "en:kiwi" could not be checked, because Open Food Facts is rate-limiting this server's taxonomy lookups (HTTP 429).`,
      );
      expect(contractHint(result)).toBe(
        'Retry in about a minute — Open Food Facts is rate-limiting this server\'s taxonomy lookups, so the value went unconfirmed. The canonical IDs of the 14 major allergens, such as "en:nuts" or "en:milk", are confirmed without a lookup.',
      );
      expect(JSON.stringify(result)).not.toContain('could not be reached');
    });

    it("carries Open Food Facts' Retry-After as data.retryAfter and names it (#76)", async () => {
      useRealService(100, () =>
        Response.json({ detail: 'slow down' }, { status: 429, headers: { 'retry-after': '60' } }),
      );

      const result = await runToolContract(offSearchProductsTool, {
        exclude_allergens: ['en:kiwi'],
        page: 1,
        page_size: 20,
      });

      const { error } = result.structuredContent as {
        error: { message: string; data: Record<string, unknown> };
      };
      expect(error.data).toMatchObject({
        reason: 'unrecognized_exclusion',
        retryable: true,
        retryAfter: 60,
      });
      expect(error.message).toBe(
        `${PREFIX}exclude_allergens "en:kiwi" could not be checked, because Open Food Facts is rate-limiting this server's taxonomy lookups (HTTP 429) and asked for a wait of 60 s.`,
      );
      expect(contractHint(result)).toMatch(/^Retry after 60 s — /);
      // A wait past withRetry's 30 s ceiling fails fast: one request.
      expect(requestedPaths()).toEqual(['/autocomplete']);
    });

    it('carries retryAfter only on a refusal a retry can clear', async () => {
      // The first lookup is answered with no match and spends the one-slot budget; the second is
      // refused by it. A no_match makes the refusal non-retryable, so no wait is offered.
      useRealService(1, noMatchExceptKnownTerm);
      vi.useFakeTimers({ toFake: ['Date'] });
      // A lookup the vocabulary answers settles that it answers, so the empty lookup below reads
      // as a miss without a known-term check; the clock then moves past the minute it spent.
      await runToolContract(offSearchProductsTool, {
        exclude_allergens: ['en:kiwi'],
        page: 1,
        page_size: 20,
      });
      vi.setSystemTime(Date.now() + 61_000);

      const mixed = await runToolContract(offSearchProductsTool, {
        exclude_allergens: ['en:nutz', 'en:fruitk'],
        page: 1,
        page_size: 20,
      });

      const { error } = mixed.structuredContent as { error: { data: Record<string, unknown> } };
      expect(error.data).toMatchObject({ reason: 'unrecognized_exclusion', retryable: false });
      expect(error.data.unrecognized).toEqual([
        { field: 'exclude_allergens', value: 'en:nutz', reason: 'no_match' },
        {
          field: 'exclude_allergens',
          value: 'en:fruitk',
          reason: 'lookup_failed',
          cause: 'budget_spent',
        },
      ]);
      expect(error.data).not.toHaveProperty('retryAfter');

      // The budget-refused value alone, against the same spent budget, can clear on a retry and
      // carries the wait, so the no_match beside it is what withheld the wait above.
      const alone = await runToolContract(offSearchProductsTool, {
        exclude_allergens: ['en:fruitk'],
        page: 1,
        page_size: 20,
      });

      const aloneData = (alone.structuredContent as { error: { data: Record<string, unknown> } })
        .error.data;
      expect(aloneData).toMatchObject({ retryable: true, retryAfter: 60 });
    });

    it('keeps the unreachable-vocabulary message and hint for an outage', async () => {
      // Characterization: the wording an unavailable vocabulary has always had.
      useRealService(100, () => new Response('unavailable', { status: 503 }));

      const result = await onFakeTimers(() =>
        runToolContract(offSearchProductsTool, {
          exclude_allergens: ['en:kiwi', 'en:fruita'],
          page: 1,
          page_size: 20,
        }),
      );

      const { error } = result.structuredContent as {
        error: { message: string; data: Record<string, unknown> };
      };
      expect(error.data).toMatchObject({ reason: 'unrecognized_exclusion', retryable: true });
      expect(error.message).toBe(
        `${PREFIX}exclude_allergens "en:kiwi" could not be checked, because the allergen vocabulary could not be reached or gave no usable answer; exclude_allergens "en:fruita" could not be checked, because the allergen vocabulary could not be reached or gave no usable answer.`,
      );
      expect(contractHint(result)).toBe(
        'Retry shortly — the allergen vocabulary could not be reached or gave no usable answer, so the value went unconfirmed. The canonical IDs of the 14 major allergens, such as "en:nuts" or "en:milk", are confirmed without it.',
      );
    });

    it('stays non-retryable when the vocabulary answered without a match', async () => {
      useRealService(100, noMatchExceptKnownTerm);

      const result = await runToolContract(offSearchProductsTool, {
        exclude_allergens: ['en:nutz'],
        page: 1,
        page_size: 20,
      });

      const { error } = result.structuredContent as { error: { data: Record<string, unknown> } };
      expect(error.data).toMatchObject({ reason: 'unrecognized_exclusion', retryable: false });
      expect(error.data.unrecognized).toEqual([
        { field: 'exclude_allergens', value: 'en:nutz', reason: 'no_match' },
      ]);
    });

    it('names the spent budget and its wait for a tag value the zero-result notice lists', async () => {
      useRealService(1);
      vi.useFakeTimers({ toFake: ['Date'] });
      // One confirmed exclusion spends the one-lookup budget.
      await runToolContract(offSearchProductsTool, {
        exclude_allergens: ['en:fruita'],
        page: 1,
        page_size: 20,
      });

      const result = await runToolContract(offSearchProductsTool, {
        query: 'tea',
        categories_tag: 'en:kombuchas',
        page: 1,
        page_size: 20,
      });

      // A zero the text index answered for the value as given, not a failed search.
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ total: 0, source: 'off_api' });
      expect(textQueries()).toEqual(['categories:"en:kombuchas" -obsolete:true tea']);
      const notice = String((result.structuredContent as { notice?: string }).notice);
      expect(notice).toContain(
        'category="en:kombuchas" (this server\'s own per-minute taxonomy budget was spent, so it went unchecked; a lookup slot frees in about 60 s)',
      );
      expect(notice).not.toContain('could not be reached');
    });

    it("names Open Food Facts' rate limit, and its wait when it sent one, for a tag value the zero-result notice lists", async () => {
      const cases = [
        {
          headers: { 'retry-after': '60' },
          reason:
            "Open Food Facts was rate-limiting this server's taxonomy lookups, so it went unchecked; it asked for a wait of 60 s",
        },
        {
          headers: undefined,
          reason:
            "Open Food Facts was rate-limiting this server's taxonomy lookups, so it went unchecked",
        },
      ];
      for (const { headers, reason } of cases) {
        useRealService(100, () =>
          Response.json({ detail: 'slow down' }, { status: 429, ...(headers && { headers }) }),
        );

        const result = await onFakeTimers(() =>
          runToolContract(offSearchProductsTool, {
            query: 'tea',
            categories_tag: 'en:kombuchas',
            page: 1,
            page_size: 20,
          }),
        );

        // A zero the text index answered for the value as given, not a failed search.
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({ total: 0, source: 'off_api' });
        expect(textQueries().at(-1)).toBe('categories:"en:kombuchas" -obsolete:true tea');
        const notice = String((result.structuredContent as { notice?: string }).notice);
        // The closing parenthesis pins the end of the reason, so a wait added where none was sent fails.
        expect(notice, String(headers)).toContain(`category="en:kombuchas" (${reason})`);
        expect(notice).not.toContain('could not be reached');
        expect(contractText(result)).toContain(
          headers ? 'it asked for a wait of 60 s' : 'taxonomy lookups, so it went unchecked',
        );
      }
    });

    it('names the longest wait and every cause when the unchecked exclusions failed for different reasons', async () => {
      // The one-slot budget sends the first lookup, which Open Food Facts answers 429 with a
      // 120 s Retry-After (past the retry ceiling, so it fails at once); the second is refused by
      // the spent budget, whose wait is its 60 s window.
      useRealService(1, () =>
        Response.json({ detail: 'slow down' }, { status: 429, headers: { 'retry-after': '120' } }),
      );
      vi.useFakeTimers({ toFake: ['Date'] });

      const result = await runToolContract(offSearchProductsTool, {
        exclude_allergens: ['en:kiwi', 'en:fruitk'],
        page: 1,
        page_size: 20,
      });

      const { error } = result.structuredContent as {
        error: { message: string; data: Record<string, unknown> };
      };
      expect(error.data).toMatchObject({
        reason: 'unrecognized_exclusion',
        retryable: true,
        retryAfter: 120,
      });
      expect(error.data.unrecognized).toEqual([
        {
          field: 'exclude_allergens',
          value: 'en:kiwi',
          reason: 'lookup_failed',
          cause: 'rate_limited',
        },
        {
          field: 'exclude_allergens',
          value: 'en:fruitk',
          reason: 'lookup_failed',
          cause: 'budget_spent',
        },
      ]);
      expect(error.message).toBe(
        `${PREFIX}exclude_allergens "en:kiwi" could not be checked, because Open Food Facts is rate-limiting this server's taxonomy lookups (HTTP 429) and asked for a wait of 120 s; exclude_allergens "en:fruitk" could not be checked, because this server's own per-minute taxonomy budget is spent, so no lookup was sent; a slot frees in about 60 s.`,
      );
      expect(contractHint(result)).toBe(
        'Retry after 120 s — Open Food Facts is rate-limiting this server\'s taxonomy lookups; this server\'s own per-minute taxonomy budget is spent and no lookup was sent, so the values went unconfirmed. The canonical IDs of the 14 major allergens, such as "en:nuts" or "en:milk", are confirmed without a lookup.',
      );
      expect(contractText(result)).toContain('Retry after 120 s');
      expect(requestedPaths()).toEqual(['/autocomplete']);
    });
  });

  // ── #44: a tag-only search serves pages 1–10 ─────────────────────────────

  describe('tag-only page bound (#44)', () => {
    it('rejects a tag-only page past 10 before the service, naming the bound', async () => {
      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:pizzas',
        page: 11,
        page_size: 50,
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'page_out_of_range', page: 11, page_size: 50, max_page: 10 } },
      });
      expect(contractText(result)).toContain('page 10');
      expect(mockSearchProducts).not.toHaveBeenCalled();
    });

    it('still sends page 10', async () => {
      mockSearch({
        count: 13_435,
        page: 10,
        page_count: 50,
        page_size: 50,
        products: [{ code: '1234567890001' }],
      });

      const result = await offSearchProductsTool.handler(
        { categories_tag: 'en:pizzas', page: 10, page_size: 50 },
        ctx,
      );

      expect(mockSearchProducts).toHaveBeenCalledOnce();
      expect(result.last_page).toBe(10);
      const guidance = String(getEnrichment(ctx).notice ?? '');
      expect(guidance).toContain('Page 10 of 10 reachable pages');
      expect(guidance).toContain('269 pages of matches exist');
      expect(guidance).toMatch(/as deep as a tag-only search paginates/);
      expect(guidance).not.toContain('fetch subsequent pages');
    });

    it('reports min(10, page count) as last_page and in the guidance', async () => {
      mockSearch({
        count: 13_435,
        page: 1,
        page_count: 50,
        page_size: 50,
        products: [{ code: '1234567890001' }],
      });

      const result = await offSearchProductsTool.handler(
        { categories_tag: 'en:pizzas', page: 1, page_size: 50 },
        ctx,
      );

      expect(result.last_page).toBe(10);
      const guidance = String(getEnrichment(ctx).notice ?? '');
      expect(guidance).toContain('Page 1 of 10 reachable pages');
      expect(guidance).toContain('fetch subsequent pages');
      expect(guidance).not.toMatch(/unpredictab/i);
    });

    it('keeps a short tag result set at its own page count', async () => {
      mockSearch({
        count: 163,
        page: 1,
        page_count: 50,
        page_size: 50,
        products: [{ code: '1234567890001' }],
      });

      const result = await offSearchProductsTool.handler(
        { categories_tag: 'en:hummus', page: 1, page_size: 50 },
        ctx,
      );

      expect(result.last_page).toBe(4);
      expect(String(getEnrichment(ctx).notice ?? '')).toContain('Page 1 of 4.');
    });

    it('names page 10 as the last page on an exhausted deep tag page', async () => {
      mockSearch({ count: 13_435, page: 10, page_count: 0, page_size: 50, products: [] });

      await offSearchProductsTool.handler(
        { categories_tag: 'en:pizzas', page: 10, page_size: 50 },
        ctx,
      );

      expect(String(getEnrichment(ctx).notice ?? '')).toContain('Request page 10 or lower');
    });

    it('calls the limit neither unpredictable nor unpublished in any description', () => {
      const descriptions = [
        offSearchProductsTool.description,
        inputDescription('page'),
        offSearchProductsTool.output.shape.last_page.description ?? '',
        ...(offSearchProductsTool.errors ?? []).flatMap((e) => [e.when, e.recovery]),
      ];
      for (const text of descriptions) {
        expect(text).not.toMatch(/unpredictab|no published window|deep page/i);
      }
      expect(inputDescription('page')).toMatch(/page 10/);
    });
  });

  // ── #79: tag-only searches the local mirror serves ───────────────────────

  describe('tag-only searches on the local mirror (#79)', () => {
    const AS_OF = '2026-10-31T23:59:59.000Z';
    /** The page-11 refusal a tag-only search gets wherever the live database would answer it. */
    const PAGE_11_REFUSAL = {
      message:
        'A search by tag filters alone is served through page 10 only, and page 11 was requested.',
      data: {
        reason: 'page_out_of_range',
        page: 11,
        page_size: 50,
        max_page: 10,
        recovery: {
          hint: 'Request page 10 or lower — at page_size 50 that reaches the first 500 matches — or narrow the filters or change sort_by to bring the products you need forward.',
        },
        retryable: false,
      },
    };
    const MIRROR_NOTE = `These results come from this server's local copy of the Open Food Facts export, not the live database: the copy reflects contributor edits through ${AS_OF}, so a product contributed or edited since then is missing or shown as it was; computed values (Nutri-Score, NOVA group, Green-Score, nutrient levels, estimated nutrients, parsed ingredients and their analysis, additives, allergens and traces, completeness, data-quality tags) are as of the record's last edit or the copy's last full reload (about every 30 days), whichever is later; and a product removed, taken off the market or moved to a sister database since that reload can still be shown. The filters matched the values stored with each record, computed ones included.`;

    /** Stubs one page the mirror served. */
    function mockMirrorPage(
      result: { count: number; products: unknown[] } & Record<string, unknown>,
    ): void {
      mockSearch({ source: 'off_mirror', mirrorAsOf: AS_OF, ...result });
    }

    async function refusal(input: Record<string, unknown>): Promise<{
      message: string;
      data: unknown;
    }> {
      const error = (await captureError(
        offSearchProductsTool.handler(offSearchProductsTool.input.parse(input), ctx),
      )) as { message: string; data: unknown };
      return { message: error.message, data: error.data };
    }

    it('refuses a page past 10 before any lookup when no mirror is ready, as before', async () => {
      // Characterization: the cheap refusal the live path has always given.
      expect(
        await refusal({
          categories_tag: 'en:not-in-the-offline-sample',
          labels_tag: 'Bio',
          page: 11,
          page_size: 50,
        }),
      ).toEqual(PAGE_11_REFUSAL);
      expect(mockSuggestTaxonomy).not.toHaveBeenCalled();
      expect(mockSearchProducts).not.toHaveBeenCalled();
    });

    it('sends tag-only values as given, the brand beside its key, unflagged and unlooked-up, when no mirror is ready', async () => {
      // Product Opener canonicalizes these itself; the brand's key also goes as the exact stored
      // tag older records carry (#98).
      mockSearch({ count: 1, page: 1, page_count: 1, page_size: 20, products: [] });

      await offSearchProductsTool.handler(
        {
          brands_tag: 'Nutella',
          countries_tag: 'US',
          additives_tag: ' E322 ',
          page: 1,
          page_size: 20,
        },
        ctx,
      );

      expect(mockSearchProducts.mock.calls[0]?.[0]).toEqual({
        page: 1,
        page_size: 20,
        brands_tag: ['Nutella', 'xx:nutella!', 'xx:NUTELLA!'],
        countries_tag: 'US',
        additives_tag: 'E322',
      });
      expect(mockSuggestTaxonomy).not.toHaveBeenCalled();
      expect(mockMirrorIndexesBrandKeys).not.toHaveBeenCalled();
      expect(mockMirrorHeldBrand).not.toHaveBeenCalled();
    });

    it('flags a text search confirmed over a ready mirror only when every value is (#97)', async () => {
      mockMirrorReady.mockResolvedValue(true);
      mockSuggestTaxonomy.mockImplementation(async (taxonomy: string, term: string) =>
        taxonomy === 'categories' && term === 'Hazelnut spreads'
          ? [{ id: 'en:hazelnut-spreads', name: 'Hazelnut spreads' }]
          : knownTermAnswer(taxonomy, term),
      );
      mockSearch({ count: 1, page: 1, page_count: 1, page_size: 20, products: [] });

      await offSearchProductsTool.handler(
        { query: 'spread', categories_tag: 'Hazelnut spreads', page: 1, page_size: 20 },
        ctx,
      );
      // A value no tag matches keeps the search off the mirror, so it reads the text index.
      await offSearchProductsTool.handler(
        { query: 'spread', categories_tag: 'en:zzqx-nothing', page: 1, page_size: 20 },
        ctx,
      );

      expect(mockMirrorReady).toHaveBeenCalledTimes(2);
      expect(mockSearchProducts.mock.calls.map(([params]) => params)).toEqual([
        {
          page: 1,
          page_size: 20,
          query: 'spread',
          categories_tag: 'en:hazelnut-spreads',
          tags_confirmed: true,
        },
        { page: 1, page_size: 20, query: 'spread', categories_tag: 'en:zzqx-nothing' },
      ]);
    });

    it('asks no mirror question on a search carrying ingredients_tag, which the mirror never serves', async () => {
      mockMirrorReady.mockResolvedValue(true);
      mockSearch({ count: 1, page: 1, page_count: 1, page_size: 20, products: [] });

      await offSearchProductsTool.handler(
        { query: 'bar', ingredients_tag: 'en:inulin', page: 1, page_size: 20 },
        ctx,
      );

      expect(mockMirrorReady).not.toHaveBeenCalled();
      expect(mockSearchProducts.mock.calls[0]?.[0]).not.toHaveProperty('tags_confirmed');
    });

    it('canonicalizes every tag-path value and flags the search confirmed when the mirror is ready', async () => {
      mockMirrorReady.mockResolvedValue(true);
      mockSuggestTaxonomy.mockImplementation(async (taxonomy: string, term: string) =>
        taxonomy === 'categories' && term === 'Hazelnut spreads'
          ? [{ id: 'en:hazelnut-spreads', name: 'Hazelnut spreads' }]
          : knownTermAnswer(taxonomy, term),
      );
      mockMirrorPage({
        count: 600,
        page: 11,
        page_count: 1,
        page_size: 50,
        products: [{ code: '1234567890001' }],
      });

      const result = await offSearchProductsTool.handler(
        offSearchProductsTool.input.parse({
          categories_tag: 'Hazelnut spreads',
          brands_tag: ' Nutella ',
          labels_tag: ['Organic', 'en:fair-trade'],
          allergens_tag: 'Milk',
          traces_tag: 'en:nuts',
          countries_tag: 'France',
          additives_tag: 'E322',
          exclude_allergens: ['Peanuts'],
          ingredients_analysis_tag: 'en:vegan',
          nutrition_grade: 'e',
          nova_group: '4',
          page: 11,
          page_size: 50,
        }),
        ctx,
      );

      expect(mockSearchProducts.mock.calls[0]?.[0]).toEqual({
        page: 11,
        page_size: 50,
        categories_tag: 'en:hazelnut-spreads',
        brands_tag: 'nutella',
        labels_tag: ['en:organic', 'en:fair-trade'],
        allergens_tag: 'en:milk',
        traces_tag: 'en:nuts',
        countries_tag: 'en:france',
        additives_tag: 'en:e322',
        exclude_allergens: ['en:peanuts'],
        ingredients_analysis_tag: 'en:vegan',
        nutrition_grade: 'e',
        nova_group: '4',
        tags_confirmed: true,
      });
      // Only the value the offline sample lacks costs a lookup.
      expect(mockSuggestTaxonomy).toHaveBeenCalledOnce();
      expect(mockMirrorReady).toHaveBeenCalledOnce();
      expect(result).toMatchObject({
        page: 11,
        source: 'off_mirror',
        mirror_as_of: AS_OF,
        last_page: 12,
      });
    });

    it('flags a search of closed vocabularies alone confirmed', async () => {
      mockMirrorReady.mockResolvedValue(true);
      mockMirrorPage({ count: 1, page: 1, page_count: 1, page_size: 20, products: [] });

      await offSearchProductsTool.handler({ nova_group: '4', page: 1, page_size: 20 }, ctx);

      expect(mockSearchProducts.mock.calls[0]?.[0]).toEqual({
        page: 1,
        page_size: 20,
        nova_group: '4',
        tags_confirmed: true,
      });
      expect(mockSuggestTaxonomy).not.toHaveBeenCalled();
    });

    describe('a value the mirror cannot match', () => {
      const LEAD =
        "A search by tag filters alone is served through page 10 only when it reads the live database, and page 11 was requested: this server's local copy of the export serves deeper pages only when it confirms every value, and ";
      /**
       * The hint for a value no tag matches, which no canonical ID can replace: correct or drop it.
       * No brand slug is offered: the copy serves a brand only under a key it holds products for.
       */
      const noMatchHint = ({ field, value }: Record<string, unknown>) =>
        `No Open Food Facts tag matches ${String(field)} "${String(value)}": correct or drop it so this server's local copy of the export can serve page 11, or request page 10 or lower — at page_size 50 that reaches the first 500 matches.`;
      /** The page-11 refusal naming one unconfirmed value. */
      const unconfirmedRefusal = (
        listed: string,
        entry: Record<string, unknown>,
        hint = noMatchHint(entry),
        retry: { retryable: boolean; retryAfter?: number } = { retryable: false },
      ) => ({
        message: `${LEAD}${listed}.`,
        data: {
          reason: 'page_out_of_range',
          page: 11,
          page_size: 50,
          max_page: 10,
          unconfirmed: [entry],
          ...retry,
          recovery: { hint },
        },
      });
      const cases: {
        name: string;
        input: Record<string, unknown>;
        arrange?: () => void;
        refusal: ReturnType<typeof unconfirmedRefusal>;
      }[] = [
        {
          name: 'a country nothing confirms',
          input: { countries_tag: 'Narnia' },
          refusal: unconfirmedRefusal(
            'countries_tag "Narnia" went unconfirmed (no matching Open Food Facts tag was found)',
            { field: 'countries_tag', value: 'Narnia', reason: 'no_match' },
          ),
        },
        {
          name: 'a country whose lookup failed',
          input: { countries_tag: 'Narnia' },
          arrange: () =>
            mockSuggestTaxonomy.mockRejectedValue(
              new Error('Open Food Facts is unavailable (HTTP 503).'),
            ),
          refusal: unconfirmedRefusal(
            'countries_tag "Narnia" went unconfirmed (the tag vocabulary could not be reached or gave no usable answer, so it went unchecked)',
            {
              field: 'countries_tag',
              value: 'Narnia',
              reason: 'lookup_failed',
              cause: 'unavailable',
            },
            "Retry shortly — once the value can be confirmed, this server's local copy of the export serves page 11. Request page 10 or lower to try the live database now. HTTP 503 sends that search to the text index.",
            { retryable: true },
          ),
        },
        {
          name: 'a country whose lookup the taxonomy budget refused',
          input: { countries_tag: 'Narnia' },
          arrange: () =>
            mockSuggestTaxonomy.mockRejectedValue(
              new BudgetExhaustedError('budget spent', {
                endpoint: 'taxonomy',
                limit: 10,
                retryAfter: 42,
              }),
            ),
          refusal: unconfirmedRefusal(
            'countries_tag "Narnia" went unconfirmed (this server\'s own per-minute taxonomy budget was spent, so it went unchecked; a lookup slot frees in about 42 s)',
            {
              field: 'countries_tag',
              value: 'Narnia',
              reason: 'lookup_failed',
              cause: 'budget_spent',
            },
            "Retry after 42 s — once the value can be confirmed, this server's local copy of the export serves page 11. Request page 10 or lower to try the live database now. HTTP 503 sends that search to the text index.",
            { retryable: true, retryAfter: 42 },
          ),
        },
        {
          name: 'an additive nothing confirms',
          input: { additives_tag: 'E9999' },
          refusal: unconfirmedRefusal(
            'additives_tag "E9999" went unconfirmed (no matching Open Food Facts tag was found)',
            { field: 'additives_tag', value: 'E9999', reason: 'no_match' },
          ),
        },
      ];

      for (const { name, input, arrange, refusal: expected } of cases) {
        it(`reads live with the values as given, the brand beside its key, for ${name}`, async () => {
          mockMirrorReady.mockResolvedValue(true);
          arrange?.();
          mockSearch({
            count: 1,
            page: 1,
            page_count: 1,
            page_size: 20,
            products: [{ code: '1234567890001' }],
          });

          const result = await offSearchProductsTool.handler(
            offSearchProductsTool.input.parse({
              brands_tag: 'Nutella',
              ...input,
              page: 1,
              page_size: 20,
            }),
            ctx,
          );

          expect(mockSearchProducts.mock.calls[0]?.[0]).toEqual({
            page: 1,
            page_size: 20,
            brands_tag: ['Nutella', 'xx:nutella!', 'xx:NUTELLA!'],
            ...input,
          });
          expect(result.source).toBe('off_api');
          expect(result).not.toHaveProperty('mirror_as_of');
          expect(getEnrichment(ctx).mirror_snapshot).toBeUndefined();
        });

        it(`refuses page 11 naming ${name}, sending nothing`, async () => {
          mockMirrorReady.mockResolvedValue(true);
          arrange?.();

          expect(
            await refusal({ brands_tag: 'Nutella', ...input, page: 11, page_size: 50 }),
          ).toEqual(expected);
          expect(mockSearchProducts).not.toHaveBeenCalled();
        });
      }

      it('carries the refusal on both surfaces, its hint as the recovery', async () => {
        mockMirrorReady.mockResolvedValue(true);
        mockSuggestTaxonomy.mockRejectedValue(
          new BudgetExhaustedError('budget spent', {
            endpoint: 'taxonomy',
            limit: 10,
            retryAfter: 42,
          }),
        );
        const expected = cases.find(({ name }) => name.includes('budget'))?.refusal;

        const result = await runToolContract(offSearchProductsTool, {
          countries_tag: 'Narnia',
          brands_tag: 'Nutella',
          page: 11,
          page_size: 50,
        });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { message: expected?.message, data: expected?.data },
        });
        expect(contractHint(result)).toBe(expected?.data.recovery.hint);
        expect(contractText(result)).toContain(String(expected?.message));
      });

      it('names every value no tag matches in one hint', async () => {
        mockMirrorReady.mockResolvedValue(true);

        const refused = await refusal({
          countries_tag: 'Narnia',
          additives_tag: 'E9999',
          page: 11,
          page_size: 50,
        });

        expect(refused.data).toMatchObject({
          retryable: false,
          recovery: {
            hint: 'No Open Food Facts tag matches countries_tag "Narnia" or additives_tag "E9999": correct or drop them so this server\'s local copy of the export can serve page 11, or request page 10 or lower — at page_size 50 that reaches the first 500 matches.',
          },
        });
      });

      it('words the hint by each reason when one value matched no tag and another went unchecked', async () => {
        mockMirrorReady.mockResolvedValue(true);
        mockSuggestTaxonomy.mockImplementation(async (taxonomy: string, term: string) => {
          if (taxonomy === 'countries') return knownTermAnswer(taxonomy, term);
          throw new BudgetExhaustedError('budget spent', {
            endpoint: 'taxonomy',
            limit: 10,
            retryAfter: 42,
          });
        });

        const refused = await refusal({
          countries_tag: 'Narnia',
          labels_tag: 'Organicx',
          page: 11,
          page_size: 50,
        });

        expect(refused.data).toMatchObject({
          unconfirmed: [
            {
              field: 'labels_tag',
              value: 'Organicx',
              reason: 'lookup_failed',
              cause: 'budget_spent',
            },
            { field: 'countries_tag', value: 'Narnia', reason: 'no_match' },
          ],
          retryable: false,
          recovery: {
            hint: 'No Open Food Facts tag matches countries_tag "Narnia": correct or drop it, and retry after 42 s once labels_tag "Organicx" can be confirmed, so this server\'s local copy of the export can serve page 11, or request page 10 or lower — at page_size 50 that reaches the first 500 matches.',
          },
        });
        expect(refused.data).not.toHaveProperty('retryAfter');
      });
    });

    describe('a brand the mirror holds no product under, or has not keyed (#94, #98)', () => {
      /** The ready mirror holds products under none of the brand's keys. */
      const holdNothing = () => mockMirrorHeldBrand.mockResolvedValue(undefined);
      /** The ready mirror's last full load predates brand keys. */
      const unkeyed = () => mockMirrorIndexesBrandKeys.mockResolvedValue(false);
      /** The live count read a brand's page past 10 sends: the same filters, one row. */
      const countRead = (brand: string | string[]) => ({
        page: 1,
        page_size: 1,
        brands_tag: brand,
      });
      /** `kelloggs` as the live tag path sends it: as given, then each other key of its entry. */
      const KELLOGGS_LIVE = [
        'kelloggs',
        'xx:kellogg-s!',
        'xx:kellogg!',
        'xx:Kelloggs!',
        'xx:KELLOGGS!',
        'xx:Kellogg-S!',
        'xx:KELLOGG-S!',
        'xx:Kellogg!',
        'xx:KELLOGG!',
        'xx:kellogg s!',
        'xx:Kellogg S!',
        'xx:KELLOGG S!',
      ];
      /** `Vĩnh Hảo` as the live tag path sends it: as given, then its key, marks kept. */
      const VINH_HAO_LIVE = [
        'Vĩnh Hảo',
        'xx:vĩnh-hảo!',
        'xx:vĩnh hảo!',
        'xx:VĨNH HẢO!',
        'xx:Vĩnh-Hảo!',
        'xx:VĨNH-HẢO!',
      ];
      /** How a tag-path zero says a brand was matched, after its advice. */
      const BRAND_MATCHED =
        'A brand is matched as given, under its slug, and under every other name of its Open Food Facts brand entry, any of which matches, never as part of a name.';
      /** The retry half of a refusal's hint when an unkeyed brand kept the search live. */
      const RELOAD_HINT =
        "Once this server's local copy of the export completes the full reload that keys every brand, it serves pages past 10 of a search whose every value it confirms.";

      it('serves a brand under its key, asking the mirror for its keys', async () => {
        mockMirrorReady.mockResolvedValue(true);
        mockMirrorPage({ count: 600, page: 11, page_count: 1, page_size: 50, products: [] });

        const result = await offSearchProductsTool.handler(
          offSearchProductsTool.input.parse({ brands_tag: 'Nestlé', page: 11, page_size: 50 }),
          ctx,
        );

        expect(mockMirrorIndexesBrandKeys).toHaveBeenCalledOnce();
        expect(mockMirrorHeldBrand).toHaveBeenCalledExactlyOnceWith(['nestle'], ctx);
        expect(mockSearchProducts).toHaveBeenCalledExactlyOnceWith(
          { page: 11, page_size: 50, brands_tag: 'nestle', tags_confirmed: true },
          ctx,
        );
        expect(result).toMatchObject({ total: 600, page: 11, source: 'off_mirror' });
      });

      it('serves a synonym brand under the keys of its entry the mirror holds, any of which matches', async () => {
        mockMirrorReady.mockResolvedValue(true);
        // The mirror holds the entry's other two keys, not the given value's own.
        mockMirrorHeldBrand.mockImplementation(async (keys: readonly string[]) =>
          keys.filter((key) => key !== '7-up'),
        );
        mockMirrorPage({ count: 3, page: 1, page_count: 3, page_size: 20, products: [] });

        await offSearchProductsTool.handler({ brands_tag: '7 Up', page: 1, page_size: 20 }, ctx);

        // `7 Up` keys as `7-up`, a name of the `7up 7-up seven-up` entry.
        expect(mockMirrorHeldBrand).toHaveBeenCalledExactlyOnceWith(
          ['7-up', '7up', 'seven-up'],
          ctx,
        );
        expect(mockSearchProducts.mock.calls[0]?.[0]).toEqual({
          page: 1,
          page_size: 20,
          brands_tag: ['7up', 'seven-up'],
          tags_confirmed: true,
        });
      });

      it.each([
        ['a brand whose entry lists other names', 'kelloggs', KELLOGGS_LIVE],
        ['a brand stored with marks the fold keeps', 'Vĩnh Hảo', VINH_HAO_LIVE],
        // `™` slugs to nothing, so it has no key and goes as its exact stored tag (#118).
        ['a brand whose slug is empty', '™', 'xx:™!'],
      ])(
        'reads %s live, as given and under each key that spells it differently',
        async (_label, brand, sent) => {
          mockMirrorReady.mockResolvedValue(true);
          holdNothing();
          mockSearch({ count: 1, page: 1, page_count: 1, page_size: 20, products: [] });

          const result = await offSearchProductsTool.handler(
            { brands_tag: brand, page: 1, page_size: 20 },
            ctx,
          );

          expect(mockSearchProducts).toHaveBeenCalledExactlyOnceWith(
            { page: 1, page_size: 20, brands_tag: sent },
            ctx,
          );
          expect(result.source).toBe('off_api');
          expect(getEnrichment(ctx).mirror_snapshot).toBeUndefined();
        },
      );

      it('asks the mirror about a brand that keys to nothing with no key, and reads it live', async () => {
        mockMirrorReady.mockResolvedValue(true);
        mockSearch({ count: 1, page: 1, page_count: 1, page_size: 20, products: [] });

        const result = await offSearchProductsTool.handler(
          { brands_tag: '™', page: 1, page_size: 20 },
          ctx,
        );

        // The default stub holds every key asked for, and `™` has none.
        expect(mockMirrorHeldBrand).toHaveBeenCalledExactlyOnceWith([], ctx);
        expect(mockSearchProducts.mock.calls[0]?.[0]).toEqual({
          page: 1,
          page_size: 20,
          brands_tag: 'xx:™!',
        });
        expect(result.source).toBe('off_api');
      });

      it('asks about the brand only over a ready mirror, and sends a text search its keys in both forms (#97)', async () => {
        mockSearch({ count: 1, page: 1, page_count: 1, page_size: 20, products: [] });

        await offSearchProductsTool.handler(
          { query: 'chocolat', brands_tag: 'Nestlé', page: 1, page_size: 20 },
          ctx,
        );
        expect(mockMirrorIndexesBrandKeys).not.toHaveBeenCalled();
        expect(mockMirrorHeldBrand).not.toHaveBeenCalled();
        mockMirrorReady.mockResolvedValue(true);
        await offSearchProductsTool.handler(
          { query: 'chocolat', brands_tag: 'Nestlé', page: 1, page_size: 20 },
          ctx,
        );

        expect(mockMirrorIndexesBrandKeys).toHaveBeenCalledOnce();
        expect(mockMirrorHeldBrand).toHaveBeenCalledExactlyOnceWith(['nestle'], ctx);
        // Text: as typed under xx:, then its key bare and under xx:, the form 2.x matches if the
        // mirror does not serve it. The mirror matches the keys it holds.
        expect(mockSearchProducts.mock.calls.map(([params]) => params.brands_tag)).toEqual([
          ['xx:Nestlé', 'nestle', 'xx:nestle', 'xx:nestlé', 'xx:NESTLÉ', 'xx:Nestle', 'xx:NESTLE'],
          ['xx:Nestlé', 'nestle', 'xx:nestle', 'xx:nestlé', 'xx:NESTLÉ', 'xx:Nestle', 'xx:NESTLE'],
        ]);
        expect(mockSearchProducts.mock.calls.map(([params]) => params.mirror_brands_tag)).toEqual([
          undefined,
          ['nestle'],
        ]);
      });

      it('answers page 11 empty, as total 0, when the live count finds nothing, on both surfaces', async () => {
        mockMirrorReady.mockResolvedValue(true);
        holdNothing();
        mockSearch({ count: 0, page: 1, page_count: 0, page_size: 1, products: [] });

        const result = await runToolContract(offSearchProductsTool, {
          brands_tag: 'kelloggs',
          page: 11,
          page_size: 50,
        });

        expect(mockSearchProducts).toHaveBeenCalledOnce();
        expect(mockSearchProducts.mock.calls[0]?.[0]).toEqual(countRead(KELLOGGS_LIVE));
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toEqual({
          total: 0,
          total_is_lower_bound: false,
          page: 11,
          page_size: 50,
          page_count: 0,
          source: 'off_api',
          products: [],
          notice: `No products found for brand="kelloggs". Try broader terms, check the brand's spelling, or remove some filters. ${BRAND_MATCHED}`,
        });
        const text = contractText(result);
        expect(text).toContain('**No products found** (total: 0, page 11, 50 per page, showing 0)');
        expect(text).toContain("check the brand's spelling");
        expect(text).toContain(BRAND_MATCHED);
        expect(text).not.toContain('off_browse_taxonomy');
      });

      it.each([
        // [page, live total, last page, bound in the notice, bound in the text]: pages 1–10 at
        // page_size 50 hold the first 500 matches.
        [
          11,
          2,
          1,
          'Request page 1 or lower to reach them.',
          'Request page 1 or lower to reach the matching products.',
        ],
        // Exactly the matches pages 1–10 hold, so page 11 starts past the last of them.
        [
          11,
          500,
          10,
          'Request page 10 or lower to reach them.',
          'Request page 10 or lower to reach the matching products.',
        ],
        // Matches on pages 11 and past are refused, so page 10 reaches only the first 500.
        [
          12,
          550,
          10,
          'Request page 10 or lower — at page_size 50 that reaches the first 500 of the 550 matches — or narrow the filters or change sort_by to bring the products you need forward.',
          'Request page 10 or lower — at page_size 50 that reaches the first 500 of the 550 matches.',
        ],
        [
          12,
          520,
          10,
          'Request page 10 or lower — at page_size 50 that reaches the first 500 of the 520 matches — or narrow the filters or change sort_by to bring the products you need forward.',
          'Request page 10 or lower — at page_size 50 that reaches the first 500 of the 520 matches.',
        ],
      ] as const)(
        'answers page %i empty, with the total, when the live count of %i ends before it starts, on both surfaces',
        async (page, liveTotal, lastPage, noticeBound, textBound) => {
          mockMirrorReady.mockResolvedValue(true);
          holdNothing();
          // The count read's one row is page 1's, never the requested page's.
          mockSearch({
            count: liveTotal,
            page: 1,
            page_count: 1,
            page_size: 1,
            products: [{ code: '1234567890001', product_name: 'First match' }],
          });
          const notice = `Page ${page} is past the end of this result set — ${liveTotal} matching products exist, but no page this deep holds any. ${noticeBound}`;

          const result = await runToolContract(offSearchProductsTool, {
            brands_tag: 'Vĩnh Hảo',
            page,
            page_size: 50,
          });

          expect(mockSearchProducts).toHaveBeenCalledOnce();
          expect(mockSearchProducts.mock.calls[0]?.[0]).toEqual(countRead(VINH_HAO_LIVE));
          expect(result.isError).toBeFalsy();
          expect(result.structuredContent).toEqual({
            total: liveTotal,
            total_is_lower_bound: false,
            page,
            page_size: 50,
            page_count: 0,
            last_page: lastPage,
            source: 'off_api',
            products: [],
            notice,
          });
          const text = contractText(result);
          expect(text).toContain(
            `**Page ${page} is past the end of this result set** (${liveTotal} total products, 50 per page, showing 0)`,
          );
          expect(text).toContain(textBound);
          expect(text).toContain(notice);
          expect(text).not.toContain('First match');
          expect(text).not.toContain('off_browse_taxonomy');
        },
      );

      it('names a one-match brand past page 10 in the singular, on both surfaces', async () => {
        mockMirrorReady.mockResolvedValue(true);
        holdNothing();
        mockSearch({
          count: 1,
          page: 1,
          page_count: 1,
          page_size: 1,
          products: [{ code: '1234567890001', product_name: 'First match' }],
        });
        const notice =
          'Page 11 is past the end of this result set — 1 matching product exists, but no page this deep holds any. Request page 1 or lower to reach it.';

        const result = await runToolContract(offSearchProductsTool, {
          brands_tag: 'Vĩnh Hảo',
          page: 11,
          page_size: 50,
        });

        expect(result.structuredContent).toEqual({
          total: 1,
          total_is_lower_bound: false,
          page: 11,
          page_size: 50,
          page_count: 0,
          last_page: 1,
          source: 'off_api',
          products: [],
          notice,
        });
        const text = contractText(result);
        expect(text).toContain(
          '**Page 11 is past the end of this result set** (1 total product, 50 per page, showing 0)',
        );
        expect(text).toContain('Request page 1 or lower to reach the matching product.');
        expect(text).toContain(notice);
      });

      it('never reports the live count read’s own row as left off the page it answers empty', async () => {
        mockMirrorReady.mockResolvedValue(true);
        holdNothing();
        // Page 1's one row carried a code Open Food Facts cannot serve, so the count read dropped it.
        mockSearch({ count: 1, page: 1, page_count: 0, page_size: 1, products: [], dropped: 1 });

        const result = await runToolContract(offSearchProductsTool, {
          brands_tag: 'Vĩnh Hảo',
          page: 11,
          page_size: 50,
        });

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).not.toHaveProperty('omitted');
        expect(result.structuredContent).toMatchObject({ total: 1, page: 11, page_count: 0 });
        expect(contractText(result)).toContain('**Page 11 is past the end of this result set**');
      });

      it.each([
        [11, 3583],
        // One past the matches pages 1–10 hold at page_size 50, so page 11 would hold it.
        [11, 501],
        [12, 551],
      ])(
        'refuses page %i when the live count of %i reaches into it, naming the brand and that total, on both surfaces',
        async (page, liveTotal) => {
          mockMirrorReady.mockResolvedValue(true);
          holdNothing();
          mockSearch({
            count: liveTotal,
            page: 1,
            page_count: 1,
            page_size: 1,
            products: [{ code: '1234567890001' }],
          });
          const message = `A search by tag filters alone is served through page 10 only when it reads the live database, and page ${page} was requested: this server's local copy of the export holds no product under brands_tag "Vĩnh Hảo", in any of its spellings or Open Food Facts synonyms, so the search reads the live database, where it matches ${liveTotal} products.`;
          const hint = `Request page 10 or lower — at page_size 50 that reaches the first 500 of the ${liveTotal} matches — or narrow the filters or change sort_by to bring the products you need forward.`;

          const result = await runToolContract(offSearchProductsTool, {
            brands_tag: 'Vĩnh Hảo',
            page,
            page_size: 50,
          });

          expect(mockSearchProducts).toHaveBeenCalledOnce();
          expect(mockSearchProducts.mock.calls[0]?.[0]).toEqual(countRead(VINH_HAO_LIVE));
          expect(result.isError).toBe(true);
          expect(result.structuredContent).toMatchObject({
            error: {
              message,
              data: {
                reason: 'page_out_of_range',
                page,
                page_size: 50,
                max_page: 10,
                brand: 'Vĩnh Hảo',
                live_total: liveTotal,
                retryable: false,
                recovery: { hint },
              },
            },
          });
          expect(contractHint(result)).toBe(hint);
          const text = contractText(result);
          expect(text).toContain(message);
          expect(text).toContain(hint);
          expect(text).not.toContain('off_browse_taxonomy');
        },
      );

      it('serves page 11 of a held brand from the mirror under every key it holds, with no live count', async () => {
        mockMirrorReady.mockResolvedValue(true);
        mockMirrorPage({ count: 600, page: 11, page_count: 1, page_size: 50, products: [] });

        await offSearchProductsTool.handler(
          offSearchProductsTool.input.parse({ brands_tag: 'kellogg-s', page: 11, page_size: 50 }),
          ctx,
        );

        // `kellogg-s kelloggs kellogg` is one entry, and the default stub holds every key.
        expect(mockSearchProducts).toHaveBeenCalledExactlyOnceWith(
          {
            page: 11,
            page_size: 50,
            brands_tag: ['kellogg-s', 'kelloggs', 'kellogg'],
            tags_confirmed: true,
          },
          ctx,
        );
      });

      it.each([
        [
          'nothing confirms',
          () => undefined,
          'no matching Open Food Facts tag was found',
          { reason: 'no_match' },
        ],
        [
          'the taxonomy budget refused the lookup of',
          () =>
            mockSuggestTaxonomy.mockRejectedValue(
              new BudgetExhaustedError('budget spent', {
                endpoint: 'taxonomy',
                limit: 10,
                retryAfter: 42,
              }),
            ),
          "this server's own per-minute taxonomy budget was spent, so it went unchecked; a lookup slot frees in about 42 s",
          { reason: 'lookup_failed', cause: 'budget_spent' },
        ],
      ])(
        'refuses page 11 naming the unheld brand beside a country %s, not retryable, sending nothing',
        async (_label, arrange, why, entry) => {
          mockMirrorReady.mockResolvedValue(true);
          holdNothing();
          arrange();

          expect(
            await refusal({
              brands_tag: 'kelloggs',
              countries_tag: 'Narnia',
              page: 11,
              page_size: 50,
            }),
          ).toEqual({
            message: `A search by tag filters alone is served through page 10 only when it reads the live database, and page 11 was requested: this server's local copy of the export serves deeper pages only when it confirms every value, and countries_tag "Narnia" went unconfirmed (${why}); brands_tag "kelloggs" names no brand it holds a product under, in any of its spellings or Open Food Facts synonyms.`,
            data: {
              reason: 'page_out_of_range',
              page: 11,
              page_size: 50,
              max_page: 10,
              unconfirmed: [
                { field: 'countries_tag', value: 'Narnia', ...entry },
                { field: 'brands_tag', value: 'kelloggs', reason: 'not_held' },
              ],
              retryable: false,
              recovery: {
                hint: 'Request page 10 or lower — at page_size 50 that reaches the first 500 matches — or narrow the filters or change sort_by to bring the products you need forward.',
              },
            },
          });
          expect(mockSearchProducts).not.toHaveBeenCalled();
        },
      );

      describe('before a full reload has keyed every brand (#98)', () => {
        it('reads a brand live, as given and under its key, never asking which keys the mirror holds', async () => {
          mockMirrorReady.mockResolvedValue(true);
          unkeyed();
          mockSearch({
            count: 1,
            page: 1,
            page_count: 1,
            page_size: 20,
            products: [{ code: '1234567890001' }],
          });

          const result = await runToolContract(offSearchProductsTool, {
            brands_tag: 'Nestlé',
            page: 1,
            page_size: 20,
          });

          expect(mockMirrorIndexesBrandKeys).toHaveBeenCalledOnce();
          expect(mockMirrorHeldBrand).not.toHaveBeenCalled();
          expect(mockSearchProducts).toHaveBeenCalledOnce();
          expect(mockSearchProducts.mock.calls[0]?.[0]).toEqual({
            page: 1,
            page_size: 20,
            brands_tag: [
              'Nestlé',
              'xx:nestle!',
              'xx:nestlé!',
              'xx:NESTLÉ!',
              'xx:Nestle!',
              'xx:NESTLE!',
            ],
          });
          expect(result.structuredContent).toMatchObject({ source: 'off_api' });
          expect(result.structuredContent).not.toHaveProperty('mirror_as_of');
          expect(result.structuredContent).not.toHaveProperty('mirror_snapshot');
          expect(contractText(result)).toContain('**Source:** off_api (Open Food Facts)');
        });

        it('serves a search without a brand from the same mirror, never asking about brand keys', async () => {
          mockMirrorReady.mockResolvedValue(true);
          unkeyed();
          mockMirrorPage({ count: 600, page: 11, page_count: 1, page_size: 50, products: [] });

          const result = await offSearchProductsTool.handler(
            offSearchProductsTool.input.parse({
              categories_tag: 'en:spreads',
              page: 11,
              page_size: 50,
            }),
            ctx,
          );

          expect(mockMirrorIndexesBrandKeys).not.toHaveBeenCalled();
          expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({ tags_confirmed: true });
          expect(result.source).toBe('off_mirror');
        });

        it('answers page 11 empty with the live total when the live count ends before it, on both surfaces', async () => {
          mockMirrorReady.mockResolvedValue(true);
          unkeyed();
          mockSearch({
            count: 2,
            page: 1,
            page_count: 1,
            page_size: 1,
            products: [{ code: '1234567890001', product_name: 'First match' }],
          });
          const notice =
            'Page 11 is past the end of this result set — 2 matching products exist, but no page this deep holds any. Request page 1 or lower to reach them.';

          const result = await runToolContract(offSearchProductsTool, {
            brands_tag: 'Nestlé',
            page: 11,
            page_size: 50,
          });

          expect(mockSearchProducts).toHaveBeenCalledOnce();
          expect(mockSearchProducts.mock.calls[0]?.[0]).toEqual(
            countRead([
              'Nestlé',
              'xx:nestle!',
              'xx:nestlé!',
              'xx:NESTLÉ!',
              'xx:Nestle!',
              'xx:NESTLE!',
            ]),
          );
          expect(result.isError).toBeFalsy();
          expect(result.structuredContent).toEqual({
            total: 2,
            total_is_lower_bound: false,
            page: 11,
            page_size: 50,
            page_count: 0,
            last_page: 1,
            source: 'off_api',
            products: [],
            notice,
          });
          const text = contractText(result);
          expect(text).toContain(
            '**Page 11 is past the end of this result set** (2 total products, 50 per page, showing 0)',
          );
          expect(text).toContain(notice);
          expect(text).not.toContain('First match');
        });

        it('refuses page 11 when the live count reaches into it, naming the reload the brand waits on, on both surfaces', async () => {
          mockMirrorReady.mockResolvedValue(true);
          unkeyed();
          mockSearch({
            count: 3583,
            page: 1,
            page_count: 1,
            page_size: 1,
            products: [{ code: '1234567890001' }],
          });
          const message =
            'A search by tag filters alone is served through page 10 only when it reads the live database, and page 11 was requested: this server\'s local copy of the export matches brands_tag "Nestlé" only once a full reload of it has keyed every brand, and that reload has not completed, so the search reads the live database, where it matches 3583 products.';
          const hint = `Request page 10 or lower — at page_size 50 that reaches the first 500 of the 3583 matches — or narrow the filters or change sort_by to bring the products you need forward. ${RELOAD_HINT}`;

          const result = await runToolContract(offSearchProductsTool, {
            brands_tag: 'Nestlé',
            page: 11,
            page_size: 50,
          });

          expect(mockSearchProducts).toHaveBeenCalledOnce();
          expect(mockSearchProducts.mock.calls[0]?.[0]).toEqual(
            countRead([
              'Nestlé',
              'xx:nestle!',
              'xx:nestlé!',
              'xx:NESTLÉ!',
              'xx:Nestle!',
              'xx:NESTLE!',
            ]),
          );
          expect(result.isError).toBe(true);
          expect(result.structuredContent).toMatchObject({
            error: {
              message,
              data: {
                reason: 'page_out_of_range',
                page: 11,
                page_size: 50,
                max_page: 10,
                brand: 'Nestlé',
                live_total: 3583,
                retryable: false,
                recovery: { hint },
              },
            },
          });
          expect(contractHint(result)).toBe(hint);
          const text = contractText(result);
          expect(text).toContain(message);
          expect(text).toContain(hint);
          expect(text).not.toContain('holds no product under');
        });

        it('refuses page 11 naming the unkeyed brand beside a country nothing confirms, not retryable, sending nothing', async () => {
          mockMirrorReady.mockResolvedValue(true);
          unkeyed();

          expect(
            await refusal({
              brands_tag: 'Nestlé',
              countries_tag: 'Narnia',
              page: 11,
              page_size: 50,
            }),
          ).toEqual({
            message:
              'A search by tag filters alone is served through page 10 only when it reads the live database, and page 11 was requested: this server\'s local copy of the export serves deeper pages only when it confirms every value, and countries_tag "Narnia" went unconfirmed (no matching Open Food Facts tag was found); brands_tag "Nestlé" is matched there only once a full reload of it has keyed every brand, and that reload has not completed.',
            data: {
              reason: 'page_out_of_range',
              page: 11,
              page_size: 50,
              max_page: 10,
              unconfirmed: [
                { field: 'countries_tag', value: 'Narnia', reason: 'no_match' },
                { field: 'brands_tag', value: 'Nestlé', reason: 'unindexed' },
              ],
              retryable: false,
              recovery: {
                hint: `Request page 10 or lower — at page_size 50 that reaches the first 500 matches — or narrow the filters or change sort_by to bring the products you need forward. ${RELOAD_HINT}`,
              },
            },
          });
          expect(mockMirrorHeldBrand).not.toHaveBeenCalled();
          expect(mockSearchProducts).not.toHaveBeenCalled();
        });
      });
    });

    it('refuses with the live refusal when the service could not serve a confirmed page past 10', async () => {
      // The mirror went unready after the check, or its store failed: the service answers this
      // outcome rather than sending a page the live API refuses.
      mockMirrorReady.mockResolvedValue(true);
      mockSearchProducts.mockResolvedValue({ status: 'page_out_of_range', bound: 'live_max_page' });

      expect(await refusal({ categories_tag: 'en:spreads', page: 11, page_size: 50 })).toEqual(
        PAGE_11_REFUSAL,
      );
      expect(mockSearchProducts).toHaveBeenCalledOnce();
      expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({
        tags_confirmed: true,
        page: 11,
      });
    });

    it('serves a deep page on both surfaces with last_page and paging guidance inside the window', async () => {
      mockMirrorReady.mockResolvedValue(true);
      mockMirrorPage({
        count: 9_950,
        page: 11,
        page_count: 1,
        page_size: 50,
        products: [{ code: '1234567890001', product_name: 'Spread' }],
      });

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:spreads',
        page: 11,
        page_size: 50,
      });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        total: 9_950,
        total_is_lower_bound: false,
        page: 11,
        last_page: 199,
        source: 'off_mirror',
        mirror_as_of: AS_OF,
        truncated: true,
        notice: 'Page 11 of 199. Use the page parameter to fetch subsequent pages.',
      });
      const text = contractText(result);
      expect(text).toContain('(page 11 of 199, 50 per page, showing 1)');
      expect(text).toContain(
        `**Source:** off_mirror (this server's local copy of the Open Food Facts export, as of ${AS_OF})`,
      );
      expect(text).not.toMatch(/reachable pages|served through page 10/);
    });

    it('caps last_page and the paging guidance at the window on a larger result set', async () => {
      mockMirrorReady.mockResolvedValue(true);
      mockMirrorPage({
        count: 13_435,
        page: 11,
        page_count: 1,
        page_size: 50,
        products: [{ code: '1234567890001', product_name: 'Spread' }],
      });

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:spreads',
        page: 11,
        page_size: 50,
      });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        total: 13_435,
        total_is_lower_bound: false,
        page: 11,
        last_page: 200,
        source: 'off_mirror',
        truncated: true,
        notice:
          "Page 11 of 200 reachable pages — 269 pages of matches exist, but this server's local copy of the export serves only the first 10000 results. Use the page parameter to fetch subsequent pages.",
      });
      const text = contractText(result);
      expect(text).toContain('(page 11 of 200, 50 per page, showing 1)');
      expect(text).not.toMatch(/served through page 10/);
    });

    it('names the window as the end of paging on the last page it serves', async () => {
      mockMirrorReady.mockResolvedValue(true);
      mockMirrorPage({
        count: 13_435,
        page: 200,
        page_count: 50,
        page_size: 50,
        products: [{ code: '1234567890001' }],
      });

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:spreads',
        page: 200,
        page_size: 50,
      });

      expect(result.structuredContent).toMatchObject({
        page: 200,
        last_page: 200,
        truncated: true,
        notice:
          "Page 200 of 200 reachable pages — 269 pages of matches exist, but this server's local copy of the export serves only the first 10000 results. That is as deep as a tag-only search paginates — narrow the filters or change sort_by to reach other products.",
      });
      expect(contractText(result)).toContain('(page 200 of 200, 50 per page, showing 50)');
    });

    describe('the result window', () => {
      /** The refusal of a confirmed page past the window, at `pageSize` served. */
      function windowRefusal(
        page: number,
        pageSize: number,
        { served = `page_size ${pageSize}`, tail = '' } = {},
      ) {
        const maxPage = Math.floor(10_000 / pageSize);
        return {
          message: `This server's local copy of the export serves only the first 10000 results of a search, and page ${page} at ${served} asks for result ${page * pageSize}.`,
          data: {
            reason: 'page_out_of_range',
            page,
            page_size: pageSize,
            max_page: maxPage,
            result_window: 10_000,
            recovery: {
              hint: `Request page ${maxPage} or lower at page_size ${pageSize}${tail ? `. ${tail} Past those, narrow` : ', or narrow'} the filters or change sort_by so the products you need fall inside the first 10000 results.`,
            },
            retryable: false,
          },
        };
      }

      // page * page_size at exactly 10,000 is served, and the next page is not; page_size 3
      // reaches 9,999 at page 3,333, so the bound is on the product, never a rounded page count.
      const BOUNDARIES = [
        { pageSize: 100, lastServed: 100 },
        { pageSize: 50, lastServed: 200 },
        { pageSize: 1, lastServed: 10_000 },
        {
          pageSize: 3,
          lastServed: 3_333,
          tail: 'Result 10000 is on page 5000 at page_size 2.',
        },
      ];

      for (const { pageSize, lastServed, tail = '' } of BOUNDARIES) {
        it(`serves page ${lastServed} at page_size ${pageSize}, the last inside the window`, async () => {
          mockMirrorReady.mockResolvedValue(true);
          mockMirrorPage({
            count: 20_000,
            page: lastServed,
            page_count: 1,
            page_size: pageSize,
            products: [{ code: '1234567890001' }],
          });

          const result = await offSearchProductsTool.handler(
            offSearchProductsTool.input.parse({
              categories_tag: 'en:spreads',
              page: lastServed,
              page_size: pageSize,
            }),
            ctx,
          );

          expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({
            page: lastServed,
            page_size: pageSize,
            tags_confirmed: true,
          });
          expect(result).toMatchObject({
            page: lastServed,
            last_page: lastServed,
            source: 'off_mirror',
          });
        });

        it(`refuses page ${lastServed + 1} at page_size ${pageSize} before calling the service`, async () => {
          mockMirrorReady.mockResolvedValue(true);

          expect(
            await refusal({
              categories_tag: 'en:spreads',
              page: lastServed + 1,
              page_size: pageSize,
            }),
          ).toEqual(windowRefusal(lastServed + 1, pageSize, { tail }));
          expect(mockSearchProducts).not.toHaveBeenCalled();
        });
      }

      it('refuses past the window on both surfaces, naming the window, the page, and the reachable page', async () => {
        mockMirrorReady.mockResolvedValue(true);
        const expected = windowRefusal(101, 100, { served: 'page_size 150 served at 100' });

        const result = await runToolContract(offSearchProductsTool, {
          categories_tag: 'en:spreads',
          page: 101,
          page_size: 150,
        });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { message: expected.message, data: expected.data },
        });
        expect(contractHint(result)).toBe(expected.data.recovery.hint);
        const text = contractText(result);
        expect(text).toContain(expected.message);
        expect(text).toContain(expected.data.recovery.hint);
        expect(mockSearchProducts).not.toHaveBeenCalled();
      });

      it('refuses with the page-10 bound, not the window, naming a value the mirror cannot match', async () => {
        mockMirrorReady.mockResolvedValue(true);

        expect(
          await refusal({
            categories_tag: 'en:spreads',
            countries_tag: 'Narnia',
            page: 201,
            page_size: 50,
          }),
        ).toEqual({
          message:
            'A search by tag filters alone is served through page 10 only when it reads the live database, and page 201 was requested: this server\'s local copy of the export serves deeper pages only when it confirms every value, and countries_tag "Narnia" went unconfirmed (no matching Open Food Facts tag was found).',
          data: {
            reason: 'page_out_of_range',
            page: 201,
            page_size: 50,
            max_page: 10,
            unconfirmed: [{ field: 'countries_tag', value: 'Narnia', reason: 'no_match' }],
            retryable: false,
            recovery: {
              hint: 'No Open Food Facts tag matches countries_tag "Narnia": correct or drop it so this server\'s local copy of the export can serve page 201, or request page 10 or lower — at page_size 50 that reaches the first 500 matches.',
            },
          },
        });
        expect(mockSearchProducts).not.toHaveBeenCalled();
      });

      it('refuses with the live page-10 refusal when the service read live after a store error', async () => {
        // The tool checked the mirror ready, then the service's mirror read failed and it read live,
        // where the page-10 bound holds even inside the window.
        mockMirrorReady.mockResolvedValue(true);
        mockSearchProducts.mockResolvedValue({
          status: 'page_out_of_range',
          bound: 'live_max_page',
        });

        expect(await refusal({ categories_tag: 'en:spreads', page: 200, page_size: 50 })).toEqual({
          message:
            'A search by tag filters alone is served through page 10 only, and page 200 was requested.',
          data: { ...PAGE_11_REFUSAL.data, page: 200 },
        });
        expect(mockSearchProducts.mock.calls[0]?.[0]).toMatchObject({
          tags_confirmed: true,
          page: 200,
        });
      });

      it('keeps the text-window refusal as it was', async () => {
        // Characterization: the mirror's window leaves the text path's refusal untouched.
        expect(await refusal({ query: 'spread', page: 11, page_size: 1500 })).toEqual({
          message:
            'The text backend serves only the first 10000 results, and page 11 at page_size 1500 served at 1000 asks for result 11000.',
          data: {
            reason: 'page_out_of_range',
            page: 11,
            page_size: 1000,
            max_page: 10,
            result_window: 10_000,
            recovery: {
              hint: 'Request page 10 or lower at page_size 1000, or add filters so the products you need rank inside the first 10000 results.',
            },
            retryable: false,
          },
        });
        expect(await refusal({ query: 'spread', page: 10_001, page_size: 1 })).toEqual({
          message:
            'The text backend serves only the first 10000 results, and page 10001 at page_size 1 asks for result 10001.',
          data: {
            reason: 'page_out_of_range',
            page: 10_001,
            page_size: 1,
            max_page: 10_000,
            result_window: 10_000,
            recovery: {
              hint: 'Request page 10000 or lower at page_size 1, or add filters so the products you need rank inside the first 10000 results.',
            },
            retryable: false,
          },
        });
        // With no ready mirror to take either search, both are refused before any lookup.
        expect(mockMirrorReady).toHaveBeenCalledTimes(2);
        expect(mockSuggestTaxonomy).not.toHaveBeenCalled();
        expect(mockSearchProducts).not.toHaveBeenCalled();
      });

      it("refuses a text search's page past the window with the bound of the backend the service names (#97)", async () => {
        mockMirrorReady.mockResolvedValue(true);
        mockSearchProducts.mockResolvedValueOnce({
          status: 'page_out_of_range',
          bound: 'mirror_window',
        });
        const mirror = await refusal({ query: 'spread', page: 10_001, page_size: 1 });
        mockSearchProducts.mockResolvedValueOnce({
          status: 'page_out_of_range',
          bound: 'text_window',
        });
        const text = await refusal({ query: 'spread', page: 10_001, page_size: 1 });

        expect(mirror.message).toBe(
          "This server's local copy of the export serves only the first 10000 results of a search, and page 10001 at page_size 1 asks for result 10001.",
        );
        expect(text.message).toBe(
          'The text backend serves only the first 10000 results, and page 10001 at page_size 1 asks for result 10001.',
        );
        // Both reached the service, marked confirmed, so it could decide which backend serves them.
        expect(mockSearchProducts.mock.calls.map(([params]) => params.tags_confirmed)).toEqual([
          true,
          true,
        ]);
      });
    });

    it('names the next page past 10 when a capped page_size reaches it', async () => {
      mockMirrorReady.mockResolvedValue(true);
      mockMirrorPage({
        count: 1200,
        page: 10,
        page_count: 100,
        page_size: 100,
        products: [{ code: '1234567890001' }],
      });

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:spreads',
        page: 10,
        page_size: 150,
      });

      expect(result.structuredContent).toMatchObject({ last_page: 12, truncated: true });
      expect((result.structuredContent as Record<string, unknown>).page_size_capped).toBe(
        'page_size 150 is above the 100 results one call returns on a search by tag filters alone; this page was served at page_size 100. Pages are counted at that size: request page 11 for results 1001–1100.',
      );
    });

    it('reports a page past the exact last page as exhausted, naming that page', async () => {
      mockMirrorReady.mockResolvedValue(true);
      mockMirrorPage({ count: 600, page: 15, page_count: 0, page_size: 50, products: [] });

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:spreads',
        page: 15,
        page_size: 50,
      });

      expect(result.structuredContent).toMatchObject({
        total: 600,
        last_page: 12,
        source: 'off_mirror',
        notice:
          'Page 15 is past the end of this result set — 600 matching products exist, but no page this deep holds any. Request page 12 or lower to reach them.',
      });
      const text = contractText(result);
      expect(text).toContain('Request page 12 or lower to reach the matching products.');
      expect(text).toContain(`as of ${AS_OF})`);
    });

    it('keeps the tag-only zero notice on an empty mirror answer, beside the freshness note', async () => {
      mockMirrorReady.mockResolvedValue(true);
      mockMirrorPage({ count: 0, page: 1, page_count: 0, page_size: 20, products: [] });

      // A held brand beside a category none of its products carries. Every value was confirmed,
      // so nothing is pointed at off_browse_taxonomy, and the brand's spelling is the caller's to
      // check (#94).
      const result = await runToolContract(offSearchProductsTool, {
        brands_tag: 'nutella',
        categories_tag: 'en:spreads',
        page: 1,
        page_size: 20,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.notice).toBe(
        'No products found for category="en:spreads", brand="nutella". Try broader terms, check the brand\'s spelling, or remove some filters. A brand is matched as given, under its slug, and under every other name of its Open Food Facts brand entry, any of which matches, never as part of a name.',
      );
      expect(structured).not.toHaveProperty('last_page');
      expect(String(structured.mirror_snapshot)).toContain(MIRROR_NOTE);
      const text = contractText(result);
      expect(text).toContain('**No products found** (total: 0, page 1, 20 per page, showing 0)');
      expect(text).toContain(
        `**Source:** off_mirror (this server's local copy of the Open Food Facts export, as of ${AS_OF})`,
      );
      expect(text).toContain(`the copy reflects contributor edits through ${AS_OF}`);
    });

    it('discloses the mirror order for each sort, and says nothing of order for a timestamp sort', async () => {
      const orderOf = {
        default:
          " The default order follows each record's stored popularity_key, which can differ page for page from a live search, where Open Food Facts orders it by its current scan counts.",
        popularity_key:
          " The order follows each record's stored popularity_key, which can differ page for page from a live search, where Open Food Facts orders it by its current scan counts.",
        unique_scans_n:
          " The order follows each record's stored unique_scans_n, which can differ page for page from a live search, where Open Food Facts orders it by its current scan counts.",
        created_t: '',
        last_modified_t: '',
      } as const;
      mockMirrorReady.mockResolvedValue(true);

      for (const [sort, order] of Object.entries(orderOf)) {
        mockMirrorPage({
          count: 1,
          page: 1,
          page_count: 1,
          page_size: 20,
          products: [{ code: '1234567890001' }],
        });
        const sortCtx = createToolContext();
        await offSearchProductsTool.handler(
          offSearchProductsTool.input.parse({
            categories_tag: 'en:spreads',
            ...(sort !== 'default' && { sort_by: sort }),
          }),
          sortCtx,
        );
        expect(getEnrichment(sortCtx).mirror_snapshot, sort).toBe(`${MIRROR_NOTE}${order}`);
      }
    });

    it('carries the freshness note on both surfaces and never says the mirror reads the live database', async () => {
      mockMirrorReady.mockResolvedValue(true);
      mockMirrorPage({
        count: 1,
        page: 1,
        page_count: 1,
        page_size: 20,
        products: [{ code: '1234567890001' }],
      });

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:spreads',
        sort_by: 'created_t',
        page: 1,
        page_size: 20,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.mirror_snapshot).toBe(MIRROR_NOTE);
      const text = contractText(result);
      expect(text.split('\n')).toContain(`**Mirror freshness:** ${MIRROR_NOTE}`);
      expect(text).not.toMatch(/reads? the live database/);
      expect(structured).not.toHaveProperty('text_index_snapshot');
    });

    it('marks a live answer off_api on both surfaces, with no as-of time or freshness note', async () => {
      mockSearch({
        count: 1,
        page: 1,
        page_count: 1,
        page_size: 20,
        products: [{ code: '1234567890001' }],
      });

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:spreads',
        page: 1,
        page_size: 20,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.source).toBe('off_api');
      expect(structured).not.toHaveProperty('mirror_as_of');
      expect(structured).not.toHaveProperty('mirror_snapshot');
      const text = contractText(result);
      expect(text).toContain('**Source:** off_api (Open Food Facts)');
      expect(text).not.toMatch(/off_mirror|local copy|computed values|full reload/);
    });

    it('describes the freshness note in the terms the note uses', () => {
      // The note carries its own terms, so its description says only when it appears (#108).
      expect(offSearchProductsTool.enrichment?.mirror_snapshot?.description).toBe(
        'The local copy freshness note; present only when source is "off_mirror".',
      );
    });

    it('renders the source on every text branch', () => {
      const base = {
        total_is_lower_bound: false,
        page: 1,
        page_size: 20,
        source: 'off_mirror' as const,
        mirror_as_of: AS_OF,
      };
      const line = `**Source:** off_mirror (this server's local copy of the Open Food Facts export, as of ${AS_OF})`;
      const branches = {
        'zero matches': { ...base, total: 0, page_count: 0, products: [] },
        'every row left off': {
          ...base,
          total: 3,
          page_count: 0,
          last_page: 1,
          omitted: 3,
          products: [],
        },
        'past the end': { ...base, page: 2, total: 3, page_count: 0, last_page: 1, products: [] },
        rows: {
          ...base,
          total: 1,
          page_count: 1,
          last_page: 1,
          products: [{ barcode: '1234567890001' }],
        },
      };
      for (const [name, output] of Object.entries(branches)) {
        expect(firstText(offSearchProductsTool.format!(output)), name).toContain(line);
      }
      expect(
        firstText(
          offSearchProductsTool.format!({
            ...branches.rows,
            source: 'off_api',
            mirror_as_of: undefined,
          }),
        ),
      ).toContain('**Source:** off_api (Open Food Facts)\n*Data: Open Food Facts (ODbL 1.0)*');
    });

    it('states which deployments the page-10 bound applies to, and what source reports', () => {
      expect(inputDescription('page')).toContain(
        'A search by tag filters alone that reads the live database is served through page 10 only',
      );
      expect(inputDescription('page')).toContain(
        'is served from that copy through its first 10000 results, so page * page_size (as served) must stay at or below 10000 there.',
      );
      expect(inputDescription('page')).toContain('A request past any of these bounds is rejected');
      expect(inputDescription('page')).not.toMatch(/no page limit/);
      // A brand reaches the copy only under keys it holds products for (#94), any spelling or
      // synonym of the brand (#98), and only once a full reload has keyed every brand.
      expect(inputDescription('page')).toContain(
        'a tag-only search whose every value it confirms (canonical IDs from off_browse_taxonomy, and a brand it holds products under in any of its spellings or Open Food Facts synonyms) is served from that copy',
      );
      expect(inputDescription('page')).toContain(
        'That copy serves ecoscore_grade, ingredients_entered, and brands_tag only once a full reload of it has indexed, in turn, Green-Score, which records have an ingredient list entered, and every brand.',
      );
      expect(inputDescription('page')).not.toContain('or a brand slug');
      // The one page past the live bound that is sent, not rejected: a brand the copy cannot match.
      expect(inputDescription('page')).toContain(
        'A brand the local copy cannot match — one it holds no product under, or any brand before that reload — is the exception on a page past 10: one live count answers it empty, with that total, when the live matches end before the page, and rejects it when they reach into it.',
      );
      // The bounds are stated once, on page; last_page and the refusal point to it (#108).
      expect(offSearchProductsTool.output.shape.last_page.description).toContain(
        'within the bound page states for the backend that answered',
      );
      const pageBound = (offSearchProductsTool.errors ?? []).find(
        (e) => e.reason === 'page_out_of_range',
      );
      expect(pageBound?.when).toContain(
        'page 10 on a tag-only search that reads the live database (a brand the local copy cannot match only when the live matches reach into the page)',
      );
      expect(pageBound?.when).toContain(
        'the 10000-result window of the text backend or 10000-result window of the local copy',
      );
      expect(offSearchProductsTool.description).toContain('source and mirror_as_of then report it');
      expect(offSearchProductsTool.output.shape.source.description).toContain('"off_mirror"');
      expect(offSearchProductsTool.output.shape.mirror_as_of.description).toContain('ISO 8601');
    });
  });

  describe('matches left off for an unservable code', () => {
    it('discloses them on both surfaces beside the rows that were kept', async () => {
      mockSearch({
        count: 40,
        page: 1,
        page_count: 3,
        page_size: 5,
        dropped: 2,
        products: [{ code: '3017620422003' }, { code: '6035215' }, { code: '1212' }],
      });

      const result = await runToolContract(offSearchProductsTool, {
        query: 'miel',
        page: 1,
        page_size: 5,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ page_count: 3, omitted: 2 });
      expect(contractText(result)).toContain('2 matches on this page were left off');
    });

    it('adds nothing when every code was servable', async () => {
      mockSearch({ count: 1, page: 1, page_count: 1, page_size: 5, products: [{ code: '1212' }] });

      const result = await runToolContract(offSearchProductsTool, {
        query: 'miel',
        page: 1,
        page_size: 5,
      });

      expect((result.structuredContent as Record<string, unknown>).omitted).toBeUndefined();
      expect(contractText(result)).not.toMatch(/left off/);
    });

    it('reports a page whose every match was left off, and points at the next page', async () => {
      // Neither a zero-match search nor a page past the end: the filters match 40 products and
      // this page's 3 were all stored under unservable codes.
      mockSearch({ count: 40, page: 1, page_count: 0, page_size: 5, dropped: 3, products: [] });

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:honeys',
        page: 1,
        page_size: 5,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({
        total: 40,
        page_count: 0,
        last_page: 8,
        omitted: 3,
        products: [],
      });
      expect(String(structured.notice ?? '')).toBe(
        'Page 1 lists no products: 3 matches on this page were left off: Open Food Facts stores them under codes it cannot serve, so off_get_product could not look them up either. Request page 2 for further matches.',
      );
      const text = contractText(result);
      expect(text).toContain(
        '**Page 1 of 8 lists no products** (40 total products, 5 per page, showing 0)',
      );
      expect(text).toContain('3 matches on this page were left off');
      expect(text).not.toMatch(/No products found|past the end/);
    });

    it('says no further page exists when the all-omitted page is the last one', async () => {
      mockSearch({ count: 1, page: 1, page_count: 0, page_size: 5, dropped: 1, products: [] });

      const result = await runToolContract(offSearchProductsTool, {
        query: 'miel',
        page: 1,
        page_size: 5,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ total: 1, last_page: 1, omitted: 1 });
      expect(String(structured.notice ?? '')).toMatch(
        /^Page 1 lists no products: 1 match on this page was left off: .* No further page of matches can be requested\.$/,
      );
      expect(contractText(result)).not.toContain('Request page 2');
    });

    it('marks an all-omitted middle page truncated, since matches lie beyond it (#55)', async () => {
      mockSearch({ count: 40, page: 2, page_count: 0, page_size: 5, dropped: 5, products: [] });

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:honeys',
        page: 2,
        page_size: 5,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({
        truncated: true,
        shown: 0,
        cap: 5,
        last_page: 8,
        omitted: 5,
        notice:
          'Page 2 lists no products: 5 matches on this page were left off: Open Food Facts stores them under codes it cannot serve, so off_get_product could not look them up either. Request page 3 for further matches.',
      });
      const text = contractText(result);
      expect(text).toContain(
        '**Page 2 of 8 lists no products** (40 total products, 5 per page, showing 0)',
      );
      expect(text).toContain('Request page 3 for further matches.');
    });

    it('marks an all-omitted page cut by the tag page bound truncated, naming no next page', async () => {
      mockSearch({ count: 315, page: 10, page_count: 0, page_size: 5, dropped: 5, products: [] });

      const result = await runToolContract(offSearchProductsTool, {
        countries_tag: 'en:mongolia',
        page: 10,
        page_size: 5,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ truncated: true, shown: 0, cap: 5, last_page: 10 });
      expect(String(structured.notice)).toMatch(/No further page of matches can be requested\.$/);
    });

    it('carries no truncation on an all-omitted final page', async () => {
      mockSearch({ count: 13, page: 3, page_count: 0, page_size: 5, dropped: 3, products: [] });

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:honeys',
        page: 3,
        page_size: 5,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ last_page: 3, omitted: 3 });
      for (const key of ['truncated', 'shown', 'cap'] as const) {
        expect(structured).not.toHaveProperty(key);
      }
      expect(String(structured.notice)).toMatch(/No further page of matches can be requested\.$/);
    });

    it('names the next page in the body of a lower-bound all-omitted page, as the notice does', async () => {
      // last_page is withheld when the backend stopped counting, yet page 2 can still be
      // requested: the format() body and the notice must agree on it.
      mockSearch({
        count: 10_000,
        count_is_exact: false,
        page: 1,
        page_count: 0,
        page_size: 5,
        dropped: 5,
        products: [],
      });

      const result = await runToolContract(offSearchProductsTool, {
        query: 'chocolate',
        page: 1,
        page_size: 5,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ total_is_lower_bound: true, truncated: true, omitted: 5 });
      expect(structured).not.toHaveProperty('last_page');
      expect(String(structured.notice)).toMatch(/Request page 2 for further matches\.$/);
      const body = result.content?.[0];
      expect(body?.type === 'text' ? body.text : '').toContain(
        'Request page 2 for further matches.',
      );
    });

    it('names no next page at the deepest reachable page of a lower-bound result set', async () => {
      mockSearch({
        count: 10_000,
        count_is_exact: false,
        page: 2000,
        page_count: 0,
        page_size: 5,
        dropped: 5,
        products: [],
      });

      const result = await runToolContract(offSearchProductsTool, {
        query: 'chocolate',
        page: 2000,
        page_size: 5,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(String(structured.notice)).toMatch(/No further page of matches can be requested\.$/);
      expect(contractText(result)).not.toContain('Request page 2001');
    });
  });

  // ── #55: truncation means more results beyond this page ───────────────────

  describe('truncation on the final page (#55)', () => {
    /** The truncation and paging-notice keys a final page must not carry. */
    const PAGING_KEYS = ['truncated', 'shown', 'cap', 'notice'] as const;

    it.each([
      {
        label: 'a nutrient-filtered text search on its last page',
        args: {
          query: 'dark chocolate',
          nutrient_filters: [{ nutrient: 'sugars' as const, operator: 'lt' as const, value: 8 }],
          page_size: 2,
          page: 907,
        },
        response: { count: 1813, page: 907, page_count: 1, page_size: 2 },
      },
      {
        label: 'a tag-filtered text search ending on a full page',
        args: { query: 'milk', countries_tag: 'en:mongolia', page_size: 3, page: 2 },
        response: { count: 6, page: 2, page_count: 3, page_size: 3 },
      },
      {
        label: 'a text search whose window ends exactly at its last match',
        args: { query: 'chocolate', page_size: 2, page: 5000 },
        response: { count: TEXT_SEARCH_RESULT_WINDOW, page: 5000, page_count: 2, page_size: 2 },
      },
      {
        label: 'a tag-only search ending on a full page',
        args: { countries_tag: 'en:mongolia', page_size: 45, page: 7 },
        response: { count: 315, page: 7, page_count: 45, page_size: 45 },
      },
    ])('carries no truncation or paging notice on $label', async ({ args, response }) => {
      mockSearch({ ...response, products: [{ code: '1234567890001' }] });

      const result = await runToolContract(offSearchProductsTool, args);

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.last_page).toBe(args.page);
      for (const key of PAGING_KEYS) expect(structured).not.toHaveProperty(key);
      const text = contractText(result);
      expect(text).not.toMatch(/No further pages|reachable pages|Page \d+ of \d+\./);
      expect(text).toContain(`(page ${args.page} of ${args.page},`);
    });

    it('keeps the omitted disclosure, without truncation, on a one-page result missing a row', async () => {
      // 20 matches at page_size 20 is one page; the 20th was left off for an unservable code. The
      // 19 rows delivered are fewer than the total, yet nothing lies beyond this page — a rule that
      // compared the total against rows delivered would report truncation here.
      mockSearch({
        count: 20,
        page: 1,
        page_count: 19,
        page_size: 20,
        dropped: 1,
        products: [{ code: '1234567890001' }],
      });

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:honeys',
        page: 1,
        page_size: 20,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ last_page: 1, omitted: 1, page_count: 19 });
      for (const key of PAGING_KEYS) expect(structured).not.toHaveProperty(key);
      expect(contractText(result)).toContain('1 match on this page was left off');
    });

    it('keeps truncation on a short page that has further pages beyond it', async () => {
      // 19 rows delivered at page_size 20 out of 100: the short page is a drop, not the end.
      mockSearch({
        count: 100,
        page: 1,
        page_count: 19,
        page_size: 20,
        dropped: 1,
        products: [{ code: '1234567890001' }],
      });

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:honeys',
        page: 1,
        page_size: 20,
      });

      expect(result.structuredContent).toMatchObject({
        truncated: true,
        shown: 19,
        cap: 20,
        last_page: 5,
        notice: 'Page 1 of 5. Use the page parameter to fetch subsequent pages.',
      });
    });

    // Characterization — the bound-cut and first-page cases keep their truncation and guidance.

    it('keeps truncation and guidance on page 1 of a multi-page set', async () => {
      mockSearch({
        count: 315,
        page: 1,
        page_count: 45,
        page_size: 45,
        products: [{ code: '1234567890001' }],
      });

      const result = await runToolContract(offSearchProductsTool, {
        countries_tag: 'en:mongolia',
        page: 1,
        page_size: 45,
      });

      expect(result.structuredContent).toMatchObject({
        truncated: true,
        shown: 45,
        cap: 45,
        last_page: 7,
        notice: 'Page 1 of 7. Use the page parameter to fetch subsequent pages.',
      });
      expect(contractText(result)).toContain('Page 1 of 7.');
    });

    it('keeps truncation on the last reachable page of a tag search cut by the page bound', async () => {
      mockSearch({
        count: 315,
        page: 10,
        page_count: 5,
        page_size: 5,
        products: [{ code: '1234567890001' }],
      });

      const result = await runToolContract(offSearchProductsTool, {
        countries_tag: 'en:mongolia',
        page: 10,
        page_size: 5,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ truncated: true, shown: 5, cap: 5, last_page: 10 });
      expect(String(structured.notice)).toContain('63 pages of matches exist');
      expect(String(structured.notice)).toContain('as deep as a tag-only search paginates');
    });
  });

  // ── #57, #86: an over-cap page_size of a tag-only search is served at 100 ───

  describe('page_size above the cap of a search by tag filters alone (#57, #86)', () => {
    /** One page of a counted search at the served 100, filled to `page_count` placeholder rows. */
    function mockTagPage(
      count: number,
      page: number,
      pageCount: number,
      extra: Record<string, unknown> = {},
    ): void {
      mockSearch({
        count,
        page,
        page_count: pageCount,
        page_size: 100,
        products: Array.from({ length: pageCount }, (_, i) => ({
          code: String(1_000_000_000_000 + (page - 1) * 100 + i),
        })),
        ...extra,
      });
    }

    it.each([10_001, 1e21])('serves page_size %d at 100 with its notice', async (size) => {
      mockTagPage(163, 1, 100);

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:hummus',
        page_size: size,
      });

      expect(result.isError).toBeFalsy();
      expect(mockSearchProducts).toHaveBeenCalledWith(
        expect.objectContaining({ page: 1, page_size: 100 }),
        expect.anything(),
      );
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ page_size: 100, last_page: 2 });
      expect(structured.page_size_capped).toBe(
        `page_size ${size} is above the 100 results one call returns on a search by tag filters alone; this page was served at page_size 100. Pages are counted at that size: request page 2 for results 101–163.`,
      );
    });

    it('advertises page_size with no upper bound, and keeps it whole and at least 1', () => {
      const { page_size } = z.toJSONSchema(offSearchProductsTool.input, { io: 'input' })
        .properties as Record<string, Record<string, unknown>>;

      expect(page_size).toMatchObject({ type: 'number', minimum: 1, multipleOf: 1 });
      expect(page_size).not.toHaveProperty('maximum');
    });

    it.each([
      [0.5, 'Send page_size as a whole number, not a fractional one.'],
      [2.5, 'Send page_size as a whole number, not a fractional one.'],
      // Inside multipleOf's float tolerance, which alone would pass it through to the POST body.
      [20.000000000000004, 'Send page_size as a whole number, not a fractional one.'],
      [0, 'Too small'],
    ])('rejects page_size %d before any work', async (size, message) => {
      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:hummus',
        page_size: size,
      });

      expect(result.isError).toBe(true);
      expect(contractText(result)).toContain(message);
      expect(mockSearchProducts).not.toHaveBeenCalled();
    });

    it.each([2.5, 20.000000000000004])('reports fractional page_size %d once', async (size) => {
      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:hummus',
        page_size: size,
      });

      const { error } = result.structuredContent as {
        error: { message: string; data?: { issues?: unknown[] } };
      };
      expect(error.data?.issues).toHaveLength(1);
      expect(error.message.match(/whole number/g)).toHaveLength(1);
    });

    it('sends page_size 100 for page_size 101 and discloses it on both surfaces', async () => {
      mockTagPage(163, 1, 100);

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:hummus',
        page_size: 101,
      });

      expect(mockSearchProducts).toHaveBeenCalledWith(
        expect.objectContaining({ page: 1, page_size: 100 }),
        expect.anything(),
      );
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ page_size: 100, last_page: 2, cap: 100, shown: 100 });
      expect(structured.page_size_capped).toBe(
        'page_size 101 is above the 100 results one call returns on a search by tag filters alone; this page was served at page_size 100. Pages are counted at that size: request page 2 for results 101–163.',
      );
      const text = contractText(result);
      expect(text).toContain(
        'page_size 101 is above the 100 results one call returns on a search by tag filters alone',
      );
      expect(text).toContain('(page 1 of 2, 100 per page, showing 100)');
    });

    it.each([20, 50])('echoes page_size %i without a page_size_capped disclosure', async (size) => {
      mockTagPage(163, 1, size);

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:hummus',
        page_size: size,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.page_size).toBe(size);
      expect(structured).not.toHaveProperty('page_size_capped');
      expect(structured.cap).toBe(size);
      expect(contractText(result)).not.toMatch(/results one call returns/);
    });

    it.each<[string, boolean, Record<string, unknown>, Record<string, unknown>]>([
      ['the live tag path', false, { categories_tag: 'en:spreads' }, {}],
      [
        "this server's local copy of the export",
        true,
        { categories_tag: 'en:spreads' },
        { tags_confirmed: true },
      ],
      ['the text path', false, { query: 'spread' }, {}],
    ])(
      'sends page_size 100 on %s with no page_size_capped disclosure',
      async (_label, ready, search, confirmed) => {
        mockMirrorReady.mockResolvedValue(ready);
        mockTagPage(
          163,
          1,
          100,
          ready ? { source: 'off_mirror', mirrorAsOf: '2026-10-31T23:59:59.000Z' } : {},
        );

        const result = await runToolContract(offSearchProductsTool, { ...search, page_size: 100 });

        expect(mockSearchProducts).toHaveBeenCalledWith(
          { ...search, page: 1, page_size: 100, ...confirmed },
          expect.anything(),
        );
        const structured = result.structuredContent as Record<string, unknown>;
        expect(structured).toMatchObject({ page_size: 100, last_page: 2, cap: 100, shown: 100 });
        expect(structured).not.toHaveProperty('page_size_capped');
        const text = contractText(result);
        expect(text).toContain('(page 1 of 2, 100 per page, showing 100)');
        expect(text).not.toMatch(/results one call returns/);
      },
    );

    it('pages an over-cap page_size contiguously at 100, ending on a short page', async () => {
      // 140 matches at page_size 150: page 1 is results 1–100 and page 2 is results 101–140. A
      // rule keyed on the size asked for (150) would put every match on page 1; one keyed on the
      // size served (100) leaves a short page 2.
      mockTagPage(140, 1, 100);
      const first = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:hummus',
        page: 1,
        page_size: 150,
      });
      mockTagPage(140, 2, 40);
      const second = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:hummus',
        page: 2,
        page_size: 150,
      });

      expect(
        mockSearchProducts.mock.calls.map(([params]) => [params.page, params.page_size]),
      ).toEqual([
        [1, 100],
        [2, 100],
      ]);
      expect(first.structuredContent).toMatchObject({ last_page: 2, truncated: true, cap: 100 });
      expect(
        String((first.structuredContent as Record<string, unknown>).page_size_capped),
      ).toContain('request page 2 for results 101–140');
      const secondOut = second.structuredContent as Record<string, unknown>;
      expect(secondOut).toMatchObject({ page: 2, last_page: 2, page_size: 100, page_count: 40 });
      expect(secondOut).not.toHaveProperty('truncated');
      expect(secondOut.page_size_capped).toBe(
        'page_size 150 is above the 100 results one call returns on a search by tag filters alone; this page was served at page_size 100.',
      );
    });

    it('sends text page 100 at page_size 100 and refuses page 101 with max_page 100', async () => {
      mockSearch({
        count: 12_000,
        page: 100,
        page_count: 100,
        page_size: 100,
        products: [{ code: '1234567890001' }],
      });

      const inside = await runToolContract(offSearchProductsTool, {
        query: 'chocolate',
        page: 100,
        page_size: 100,
      });
      const past = await runToolContract(offSearchProductsTool, {
        query: 'chocolate',
        page: 101,
        page_size: 100,
      });

      expect(inside.isError).toBeFalsy();
      expect(mockSearchProducts).toHaveBeenCalledOnce();
      expect(mockSearchProducts).toHaveBeenCalledWith(
        expect.objectContaining({ page: 100, page_size: 100 }),
        expect.anything(),
      );
      expect(inside.structuredContent).toMatchObject({ last_page: 100, truncated: true });
      expect(past.structuredContent).toMatchObject({
        error: { data: { reason: 'page_out_of_range', page: 101, page_size: 100, max_page: 100 } },
      });
    });

    it.each([100, 150])(
      'names the tag-path reach at page_size 100 for page_size %i past page 10',
      async (size) => {
        const result = await runToolContract(offSearchProductsTool, {
          categories_tag: 'en:pizzas',
          page: 11,
          page_size: size,
        });

        expect(result.structuredContent).toMatchObject({
          error: { data: { reason: 'page_out_of_range', page_size: 100, max_page: 10 } },
        });
        expect(contractHint(result)).toBe(
          'Request page 10 or lower — at page_size 100 that reaches the first 1000 matches — or narrow the filters or change sort_by to bring the products you need forward.',
        );
        expect(mockSearchProducts).not.toHaveBeenCalled();
      },
    );

    it('still rejects predicate lists past their bounds, since dropping entries changes the query', async () => {
      const over = {
        exclude_allergens: Array.from({ length: 15 }, () => 'en:milk'),
        exclude_traces: Array.from({ length: 15 }, () => 'en:nuts'),
        labels_tag: Array.from({ length: 11 }, () => 'en:organic'),
        nutrient_filters: Array.from({ length: 19 }, () => ({
          nutrient: 'sugars',
          operator: 'lt',
          value: 8,
        })),
      };
      for (const [key, value] of Object.entries(over)) {
        expect(offSearchProductsTool.input.safeParse({ [key]: value }).success, key).toBe(false);
      }

      const words = Array.from({ length: 25 }, (_, i) => `word${i}`).join(' ');
      const result = await runToolContract(offSearchProductsTool, { query: words });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'query_too_long' } },
      });
      expect(mockSearchProducts).not.toHaveBeenCalled();
    });

    it('names no next page on a capped page cut by the tag page bound, as its description says', async () => {
      mockTagPage(1001, 10, 100);

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:hummus',
        page: 10,
        page_size: 150,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ truncated: true, last_page: 10 });
      expect(structured.page_size_capped).toBe(
        'page_size 150 is above the 100 results one call returns on a search by tag filters alone; this page was served at page_size 100.',
      );
      const { page_size_capped } = offSearchProductsTool.enrichment as unknown as Record<
        string,
        { description?: string }
      >;
      expect(page_size_capped?.description).toContain(
        'when a further page holds matches and can be requested',
      );
    });
  });

  // ── #122: a search the text route serves takes pages up to 1,000 rows ──────

  describe('page_size on the text route and its cap of 1,000 (#122)', () => {
    const SUGARS_LT_8 = [{ nutrient: 'sugars' as const, operator: 'lt' as const, value: 8 }];
    const codeAt = (position: number) => String(1_000_000_000_000 + position);

    /** The page of a `count`-match search the service would answer for `page` at `pageSize`. */
    function mockTextPage(
      count: number,
      page: number,
      pageSize: number,
      extra: Record<string, unknown> = {},
    ): void {
      const first = (page - 1) * pageSize;
      const rows = Math.max(0, Math.min(pageSize, count - first));
      mockSearch({
        count,
        page,
        page_count: rows,
        page_size: pageSize,
        products: Array.from({ length: rows }, (_, i) => ({ code: codeAt(first + i + 1) })),
        ...extra,
      });
    }

    /** The barcodes a result lists, read off each surface. */
    function listed(result: Awaited<ReturnType<typeof runToolContract>>) {
      const { products } = result.structuredContent as { products: { barcode: string }[] };
      return {
        structured: products.map(({ barcode }) => barcode),
        text: [...contractText(result).matchAll(/\*\*Barcode:\*\* (\d+)/g)].map(([, code]) => code),
      };
    }

    const TEXT_ROUTE_SEARCHES: [string, Record<string, unknown>][] = [
      ['query', { query: 'chocolate' }],
      ['nutrient_filters', { nutrient_filters: SUGARS_LT_8 }],
      ['ingredients_tag', { ingredients_tag: 'en:inulin' }],
      ['query and nutrient_filters', { query: 'chocolate', nutrient_filters: SUGARS_LT_8 }],
    ];

    it.each(TEXT_ROUTE_SEARCHES)(
      'serves 1,000 rows of a search carrying %s, every one on both surfaces',
      async (_label, search) => {
        mockTextPage(2500, 1, 1000);

        const result = await runToolContract(offSearchProductsTool, { ...search, page_size: 1000 });

        expect(mockSearchProducts).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ page: 1, page_size: 1000 }),
          expect.anything(),
        );
        expect(result.structuredContent).toMatchObject({
          page_size: 1000,
          page_count: 1000,
          last_page: 3,
          truncated: true,
          shown: 1000,
          cap: 1000,
        });
        expect(result.structuredContent).not.toHaveProperty('page_size_capped');
        const { structured, text } = listed(result);
        expect([structured.length, structured[0], structured.at(-1)]).toEqual([
          1000,
          codeAt(1),
          codeAt(1000),
        ]);
        expect(text).toEqual(structured);
        expect(contractText(result)).toContain('(page 1 of 3, 1000 per page, showing 1000)');
      },
    );

    it('pages at 200 without a gap or a repeat, page 2 holding results 201–400', async () => {
      const pages: string[][] = [];
      for (const page of [1, 2, 3]) {
        mockTextPage(450, page, 200);
        const result = await runToolContract(offSearchProductsTool, {
          query: 'chocolate',
          sort_by: 'created_t',
          page,
          page_size: 200,
        });
        expect(result.structuredContent).toMatchObject({ page, page_size: 200, last_page: 3 });
        pages.push(listed(result).structured);
      }

      expect(
        mockSearchProducts.mock.calls.map(([params]) => [params.page, params.page_size]),
      ).toEqual([
        [1, 200],
        [2, 200],
        [3, 200],
      ]);
      expect([pages[1]?.[0], pages[1]?.at(-1)]).toEqual([codeAt(201), codeAt(400)]);
      expect(new Set(pages.flat()).size).toBe(450);
    });

    it('serves page_size 1001 at 1,000 and names the next page at that size', async () => {
      mockTextPage(1500, 1, 1000);

      const result = await runToolContract(offSearchProductsTool, {
        query: 'chocolate',
        page_size: 1001,
      });

      expect(mockSearchProducts).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ page_size: 1000 }),
        expect.anything(),
      );
      const notice =
        'page_size 1001 is above the 1000 results one call returns; this page was served at page_size 1000. Pages are counted at that size: request page 2 for results 1001–1500.';
      expect(result.structuredContent).toMatchObject({
        page_size: 1000,
        last_page: 2,
        cap: 1000,
        page_size_capped: notice,
      });
      expect(contractText(result)).toContain(`**Page size:** ${notice}`);
    });

    it.each<[string, Record<string, unknown>]>([
      ['no text-route input', {}],
      [
        'blank and empty ones',
        { query: '  ', nutrient_filters: [], ingredients_tag: [' '], facets: [] },
      ],
    ])('caps a tag search carrying %s at 100', async (_label, blanks) => {
      mockTextPage(450, 1, 100);

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:hummus',
        ...blanks,
        page_size: 200,
      });

      expect(mockSearchProducts).toHaveBeenCalledExactlyOnceWith(
        { categories_tag: 'en:hummus', page: 1, page_size: 100 },
        expect.anything(),
      );
      expect(result.structuredContent).toMatchObject({
        page_size: 100,
        last_page: 5,
        page_size_capped: expect.stringContaining('page_size 200 is above the 100 results'),
      });
    });

    it.each<[string, Record<string, unknown>, number]>([
      ['a query', { query: 'chocolate' }, 1000],
      ['tag filters alone', { categories_tag: 'en:spreads' }, 100],
    ])("sends the local copy %s at that search's cap", async (_label, search, served) => {
      mockMirrorReady.mockResolvedValue(true);
      mockTextPage(2500, 1, served, {
        source: 'off_mirror',
        mirrorAsOf: '2026-10-31T23:59:59.000Z',
      });

      const result = await runToolContract(offSearchProductsTool, { ...search, page_size: 5000 });

      expect(mockSearchProducts).toHaveBeenCalledExactlyOnceWith(
        { ...search, page: 1, page_size: served, tags_confirmed: true },
        expect.anything(),
      );
      expect(result.structuredContent).toMatchObject({
        source: 'off_mirror',
        page_size: served,
        page_count: served,
      });
    });

    it.each([
      // [page, page_size, size served, deepest page, the request's size in words, last result asked]
      [30, 500, 500, 20, 'page_size 500', 15_000],
      [51, 200, 200, 50, 'page_size 200', 10_200],
      [11, 1000, 1000, 10, 'page_size 1000', 11_000],
      [11, 1_000_000, 1000, 10, 'page_size 1000000 served at 1000', 11_000],
    ])(
      'refuses text page %i at page_size %i, and serves the page its hint names',
      async (page, pageSize, served, maxPage, asked, result) => {
        const refused = await runToolContract(offSearchProductsTool, {
          query: 'chocolate',
          page,
          page_size: pageSize,
        });

        expect(refused.structuredContent).toMatchObject({
          error: {
            message: `The text backend serves only the first 10000 results, and page ${page} at ${asked} asks for result ${result}.`,
            data: { reason: 'page_out_of_range', page, page_size: served, max_page: maxPage },
          },
        });
        expect(contractHint(refused)).toBe(
          `Request page ${maxPage} or lower at page_size ${served}, or add filters so the products you need rank inside the first 10000 results.`,
        );
        expect(mockSearchProducts).not.toHaveBeenCalled();

        mockTextPage(10_000, maxPage, served, { count_is_exact: false });
        const hinted = await runToolContract(offSearchProductsTool, {
          query: 'chocolate',
          page: maxPage,
          page_size: served,
        });
        expect(hinted.isError).toBeFalsy();
        expect(mockSearchProducts).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ page: maxPage, page_size: served }),
          expect.anything(),
        );
        const { notice } = hinted.structuredContent as { notice: string };
        expect(notice).toContain(`Page ${maxPage} of ${maxPage} reachable pages`);
        expect(notice).toContain('That is as deep as text search paginates');
        expect(notice).not.toContain('Results ');
      },
    );

    it.each([
      // [page_size, deepest page, where the results after it are]
      [910, 10, 'Results 9101–10000 are on pages 15 to 16 at page_size 625'],
      [501, 19, 'Results 9520–10000 are on page 20 at page_size 500'],
      [300, 33, 'Results 9901–10000 are on page 40 at page_size 250'],
      [101, 99, 'Result 10000 is on page 100 at page_size 100'],
    ])(
      'names the pages that hold the end of the window when page_size %i cuts it short',
      async (pageSize, maxPage, tail) => {
        const refused = await runToolContract(offSearchProductsTool, {
          query: 'chocolate',
          page: maxPage + 1,
          page_size: pageSize,
        });
        expect(refused.structuredContent).toMatchObject({
          error: { data: { reason: 'page_out_of_range', max_page: maxPage } },
        });
        expect(contractHint(refused)).toContain(
          `Request page ${maxPage} or lower at page_size ${pageSize}. ${tail}. `,
        );

        for (const source of ['off_api', 'off_mirror'] as const) {
          const mirrored = source === 'off_mirror';
          mockMirrorReady.mockResolvedValue(mirrored);
          mockTextPage(10_000, maxPage, pageSize, {
            count_is_exact: false,
            ...(mirrored && { source, mirrorAsOf: '2026-10-31T23:59:59.000Z' }),
          });
          const last = await runToolContract(offSearchProductsTool, {
            query: 'chocolate',
            page: maxPage,
            page_size: pageSize,
          });
          const { notice } = last.structuredContent as { notice: string };
          expect(notice).toContain(
            `That is as deep as page_size ${pageSize} reaches. ${tail}. Past those, ${mirrored ? 'narrow the filters or change sort_by' : 'add filters'}`,
          );
        }
      },
    );

    it('counts the end of the window from the matches when fewer fill it', async () => {
      mockTextPage(9300, 10, 910);
      const result = await runToolContract(offSearchProductsTool, {
        query: 'chocolate',
        page: 10,
        page_size: 910,
      });
      const { notice } = result.structuredContent as { notice: string };
      expect(notice).toContain('Results 9101–9300 are on page 15 at page_size 625.');
    });

    it('names no next page on a capped text page at the window, and counts last_page at 1,000', async () => {
      mockTextPage(12_000, 10, 1000);

      const result = await runToolContract(offSearchProductsTool, {
        query: 'chocolate',
        page: 10,
        page_size: 1500,
      });

      expect(result.structuredContent).toMatchObject({
        last_page: 10,
        cap: 1000,
        truncated: true,
        page_size_capped:
          'page_size 1500 is above the 1000 results one call returns; this page was served at page_size 1000.',
      });
    });

    it('names the last page at the size served once a page passes the matches', async () => {
      mockTextPage(250, 3, 200);

      const result = await runToolContract(offSearchProductsTool, {
        query: 'chocolate',
        page: 3,
        page_size: 200,
      });

      expect(result.structuredContent).toMatchObject({
        page_count: 0,
        last_page: 2,
        notice: expect.stringContaining('Request page 2 or lower to reach them.'),
      });
      expect(contractText(result)).toContain(
        '**Page 3 is past the end of this result set** (250 total products, 200 per page, showing 0)',
      );
    });

    it('logs a capped count once, and not on a call refused before it is served', async () => {
      const capped = (context: ReturnType<typeof createToolContext>) =>
        (context.log as MockContextLogger).calls.filter(({ msg }) =>
          msg.includes('Count above the cap'),
        );
      mockTextPage(2500, 1, 1000);
      await offSearchProductsTool.handler(
        offSearchProductsTool.input.parse({ query: 'chocolate', page_size: 1001 }),
        ctx,
      );
      expect(capped(ctx)).toMatchObject([
        { data: { tool: 'off_search_products', requested: 1001, served: 1000 } },
      ]);

      const refused = createToolContext();
      await captureError(
        offSearchProductsTool.handler(
          offSearchProductsTool.input.parse({ page_size: 1001 }),
          refused,
        ),
      );
      expect(capped(refused)).toEqual([]);
    });

    it('states both caps, and what a larger value gets, in the advertised schema', () => {
      const { page_size, page } = z.toJSONSchema(offSearchProductsTool.input, { io: 'input' })
        .properties as Record<string, Record<string, unknown>>;

      expect(page_size).not.toHaveProperty('maximum');
      expect(page_size?.description).toContain(
        'at most 1000 on a search carrying query, nutrient_filters, ingredients_tag, facets, or facet_filter, and at most 100 on a search by tag filters alone',
      );
      expect(page_size?.description).toContain('A larger value is served at that maximum');
      expect(page?.description).toContain(
        'counted at the page_size served, so repeating one page_size pages contiguously',
      );
      expect(page?.description).toContain(
        'at page_size 100, the most such a search returns per call, it reaches the first 1000 matches',
      );
    });

    describe('with OFF_CLAMP_LIMITS=false', () => {
      const BOTH_CAPS =
        'page_size is at most 1000 on a search carrying query, nutrient_filters, ingredients_tag, facets, or facet_filter, and at most 100 on a search by tag filters alone.';

      /** The tool loaded over a config parsed with the switch off, which the rest of this file never sees. */
      let tool: typeof offSearchProductsTool;
      let initTaxonomy: typeof initTaxonomyService;

      beforeAll(async () => {
        vi.stubEnv('OFF_CLAMP_LIMITS', 'false');
        vi.resetModules();
        (await import('@/config/server-config.js')).getServerConfig();
        ({ initTaxonomyService: initTaxonomy } = await import(
          '@/services/taxonomy/taxonomy-service.js'
        ));
        ({ offSearchProductsTool: tool } = await import(
          '@/mcp-server/tools/definitions/search-products.tool.js'
        ));
        vi.unstubAllEnvs();
      });
      beforeEach(() => initTaxonomy());

      /** The messages of a call refused at its arguments, with nothing sent. */
      async function refusedMessages(input: Record<string, unknown>): Promise<string[]> {
        const result = await runToolContract(tool, input);
        const { error } = result.structuredContent as {
          error: {
            code: number;
            data: { reason: string; issues: { path: unknown[]; message: string }[] };
          };
        };
        expect(error).toMatchObject({ code: -32602, data: { reason: 'invalid_arguments' } });
        expect(error.data.issues.every(({ path }) => path[0] === 'page_size')).toBe(true);
        expect(mockSearchProducts).not.toHaveBeenCalled();
        return error.data.issues.map(({ message }) => message);
      }

      it.each(TEXT_ROUTE_SEARCHES)('refuses 1,001 on a search carrying %s', async (_l, search) => {
        expect(await refusedMessages({ ...search, page_size: 1001 })).toEqual([BOTH_CAPS]);
      });

      it.each<[string, Record<string, unknown>]>([
        ['tag filters alone', { categories_tag: 'en:hummus' }],
        ['a blank query', { categories_tag: 'en:hummus', query: ' ' }],
        [
          'empty text-route lists',
          { categories_tag: 'en:hummus', facets: [], ingredients_tag: [] },
        ],
      ])('refuses 200 on a search by %s, naming 100', async (_label, search) => {
        expect(await refusedMessages({ ...search, page_size: 200 })).toEqual([
          'page_size is at most 100 on a search by tag filters alone, and 200 was sent.',
        ]);
      });

      it('never tells a tag-only call at 1,001 that 1,000 would do', async () => {
        const messages = await refusedMessages({ categories_tag: 'en:hummus', page_size: 1001 });
        expect(messages.join(' ')).toContain('at most 100 on a search by tag filters alone');
      });

      it.each<[string, Record<string, unknown>, number]>([
        ['a text search at 1,000', { query: 'chocolate' }, 1000],
        ['a tag-only search at 100', { categories_tag: 'en:hummus' }, 100],
      ])('serves %s as sent', async (_label, search, size) => {
        mockTextPage(2500, 1, size);
        const result = await runToolContract(tool, { ...search, page_size: size });
        expect(result.structuredContent).toMatchObject({ page_size: size, page_count: size });
        expect(result.structuredContent).not.toHaveProperty('page_size_capped');
      });

      it('advertises the larger cap as the maximum, keeping the type, and says it refuses', () => {
        const { page_size } = z.toJSONSchema(tool.input, { io: 'input' }).properties as Record<
          string,
          Record<string, unknown>
        >;
        expect(page_size).toMatchObject({
          type: 'number',
          multipleOf: 1,
          minimum: 1,
          maximum: 1000,
          default: 20,
        });
        expect(page_size?.description).toContain('A larger value is rejected');
        expect(page_size?.description).not.toContain('is served at that maximum');
      });
    });
  });

  // ── #101: the text index compares nutrient bounds as given ───────────────

  describe('nutrient constraints compared as given (#101)', () => {
    const SUGARS_LTE_3 = [{ nutrient: 'sugars' as const, operator: 'lte' as const, value: 3 }];
    const ONE_ROW = [{ code: '3017620422003', indexed_nutriments: { sugars_100g: 2.5 } }];
    const INDEX_NOTE =
      'These results come from the text-search index, a snapshot that lags the live Open Food Facts database, so a recently contributed product can be missing from them.';
    const NUTRIENTS_ONLY_HERE =
      'Nutrient constraints are served only by this index, so no form of this search reads the live database.';

    it('reports a constrained page as matching products, with no outside_constraints, on both surfaces', async () => {
      mockSearch({ count: 5126, page: 1, page_count: 1, page_size: 30, products: ONE_ROW });

      const result = await runToolContract(offSearchProductsTool, {
        query: 'yogurt',
        nutrient_filters: SUGARS_LTE_3,
        page_size: 30,
      });

      expect(result.structuredContent).toMatchObject({
        total: 5126,
        total_is_lower_bound: false,
        last_page: 171,
        page_count: 1,
        products: [{ barcode: '3017620422003', indexed_nutriments: { sugars_100g: 2.5 } }],
      });
      expect(result.structuredContent).not.toHaveProperty('outside_constraints');
      const text = contractText(result);
      expect(text).toContain('**5126 total products** (page 1 of 171, 30 per page, showing 1)');
      expect(text).not.toMatch(/whole[- ]number|outside_constraints|left off/);
    });

    it('keeps the plain lower-bound caveat on a clipped constrained count', async () => {
      mockSearch({
        count: 10_000,
        count_is_exact: false,
        page: 1,
        page_count: 1,
        page_size: 1,
        products: ONE_ROW,
      });

      const result = await runToolContract(offSearchProductsTool, {
        nutrient_filters: SUGARS_LTE_3,
        page_size: 1,
      });

      const text = contractText(result);
      expect(text).toContain('**10000+ total products**');
      expect(text).toContain(
        '*At least 10000 products match — Open Food Facts stops counting there and does not report the true total. Add filters for an exact count.*',
      );
      expect(text).not.toMatch(/whole[- ]number/);
    });

    it.each([
      [
        163,
        5,
        'Page 5 is past the end of this result set — 163 matching products exist, but no page this deep holds any. Request page 4 or lower to reach them.',
        '(163 total products, 50 per page, showing 0)',
      ],
      [
        1,
        2,
        'Page 2 is past the end of this result set — 1 matching product exists, but no page this deep holds any. Request page 1 or lower to reach it.',
        '(1 total product, 50 per page, showing 0)',
      ],
    ])(
      'says %i matching products exist past the end of a constrained answer',
      async (count, page, notice, label) => {
        mockSearch({ count, page, page_count: 0, page_size: 50, products: [] });

        const result = await runToolContract(offSearchProductsTool, {
          nutrient_filters: SUGARS_LTE_3,
          page,
          page_size: 50,
        });

        expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
        const text = contractText(result);
        expect(text).toContain(`> ${notice}`);
        expect(text).toContain(`**Page ${page} is past the end of this result set** ${label}`);
      },
    );

    it('hands decimal bounds over as given and says in the snapshot what they reach', async () => {
      mockSearch({ count: 1, page: 1, page_count: 1, page_size: 20, products: ONE_ROW });
      const filters = [
        ...SUGARS_LTE_3,
        { nutrient: 'sugars' as const, operator: 'gt' as const, value: 0.5 },
        { nutrient: 'salt' as const, operator: 'lt' as const, value: 0.25 },
      ];

      const result = await runToolContract(offSearchProductsTool, { nutrient_filters: filters });

      expect(mockSearchProducts.mock.calls[0]?.[0]).toEqual({
        page: 1,
        page_size: 20,
        nutrient_filters: filters,
      });
      expect((result.structuredContent as Record<string, unknown>).text_index_snapshot).toBe(
        `${INDEX_NOTE} ${NUTRIENTS_ONLY_HERE} The nutrient constraints (sugars <= 3, sugars > 0.5, salt < 0.25) were compared as given against this index's values, shown on each row as indexed_nutriments, so they reach only products whose index entry carries each constrained nutrient, which many entries do not; off_get_product returns the current record, whose values can differ.`,
      );
      const text = contractText(result);
      expect(text).toContain('were compared as given against this index');
      expect(text).not.toMatch(/whole[- ]number|outside_constraints/);
    });

    it('describes the bounds as compared as given and the coverage limit, with no row check', () => {
      const description = inputDescription('nutrient_filters');

      expect(description).toContain(
        'Each bound is compared as given, decimals included: sugars gt 3.5 excludes 3.5 and keeps 3.6.',
      );
      expect(description).toContain(
        'On the text index a constraint reaches only products whose index entry carries that nutrient',
      );
      expect(description).toContain("compares each bound against the record's stored value");
      expect(description).not.toMatch(/whole number|outside_constraints/);
    });

    it('lists no outside_constraints and no whole-number answer on the output and enrichment schemas', () => {
      const root = z.toJSONSchema(offSearchProductsTool.output) as SchemaNode;
      expect(root.properties).not.toHaveProperty('outside_constraints');
      const { total, last_page, total_is_lower_bound, page_count } = root.properties ?? {};
      for (const field of [total, last_page, total_is_lower_bound, page_count]) {
        expect(field?.description).toBeDefined();
        expect(field?.description).not.toMatch(/whole-number|nutrient_filters/);
      }
      expect(rowSchema().indexed_nutriments?.description).toContain(
        'the values the filters were compared against',
      );
      expect(rowSchema().indexed_nutriments?.description).not.toContain('count against the row');
      const { text_index_snapshot, notice } = offSearchProductsTool.enrichment as unknown as Record<
        string,
        { description?: string }
      >;
      // The coverage limit lives on nutrient_filters and the tool; the note's own text carries it
      // at runtime, so its description says only when it appears (#108).
      expect(text_index_snapshot?.description).toBe(
        'The text index freshness note; present only on searches the text backend answered.',
      );
      expect(offSearchProductsTool.description).toContain(
        'on the text index a threshold reaches only products whose entry carries that nutrient',
      );
      for (const field of [text_index_snapshot, notice]) {
        expect(field?.description).not.toMatch(
          /whole-number|outside_constraints|outside nutrient_filters/,
        );
      }
    });
  });

  // ── #107: an empty nutrient answer from the text index names a route to the products ──

  describe('an empty nutrient answer from the text index (#107)', () => {
    const AS_OF = '2026-11-24T05:33:34.000Z';
    const EMPTY = { count: 0, page: 1, page_count: 0, page_size: 20, products: [] };
    const FOUND = {
      count: 3,
      page: 1,
      page_count: 1,
      page_size: 20,
      products: [{ code: '0030000010402' }],
    };
    const SUGARS_LT_5 = [{ nutrient: 'sugars' as const, operator: 'lt' as const, value: 5 }];
    /** The issue's example: two tag values the offline sample confirms, and a sugars bound. */
    const CEREALS = {
      categories_tag: 'en:breakfast-cereals',
      countries_tag: 'en:united-states',
      nutrient_filters: SUGARS_LT_5,
    };
    const DATED = `These results come from the text-search index, whose newest record is dated ${AS_OF}, so a product contributed since is missing from them and one edited since is matched and shown as it was then.`;
    const NUTRIENTS_ONLY_HERE =
      'Nutrient constraints are served only by this index, so no form of this search reads the live database.';
    const COMPARED =
      "The nutrient constraints (sugars < 5) were compared as given against this index's values, shown on each row as indexed_nutriments, so they reach only products whose index entry carries each constrained nutrient, which many entries do not; off_get_product returns the current record, whose values can differ.";
    const coverage = (nutrients: string) =>
      `The usual cause is the index's coverage, not its lag: many text-index entries carry no value for ${nutrients}, even where the record off_get_product reads has one, and a constraint never reaches an entry without its nutrient.`;
    const LIVE_OR_COPY =
      "the live database, this server's local copy of the export, or the text index after HTTP 503 (check source, mirror_as_of and text_index_snapshot)";
    /** How the freshness note of a text answer names where its tag filters alone are read. */
    const LIVE_OR_COPY_NOTE =
      "the live database, this server's local copy of the export, or the text index after HTTP 503 (check source, mirror_as_of and text_index_snapshot).";
    const AS_SOLD =
      'A row with no as-sold figure for a constrained nutrient (a prepared figure does not count) is unknown, and neither meets nor fails that bound.';
    const STAYS =
      'That re-run is answered by this index too, so its candidates still come from it.';
    const WORDS =
      'A required word missing from the product name and generic name rules out a product. Try fewer or different words and express a category, label, or brand as categories_tag, labels_tag, or brands_tag.';

    beforeEach(() => {
      // The live ingredient taxonomy confirms inulin, so an ingredient case names no unconfirmed value.
      mockSuggestTaxonomy.mockImplementation(async (taxonomy: string, term: string) =>
        taxonomy === 'ingredients' && term === 'inulin'
          ? [{ id: 'en:inulin', name: 'inulin' }]
          : knownTermAnswer(taxonomy, term),
      );
    });

    /** One run through the contract runner: what the service was handed and both surfaces. */
    async function run(input: Record<string, unknown>) {
      mockSearchProducts.mockClear();
      mockMirrorReady.mockClear();
      const result = await runToolContract(offSearchProductsTool, {
        page: 1,
        page_size: 20,
        ...input,
      });
      return {
        params: mockSearchProducts.mock.calls[0]?.[0],
        structured: result.structuredContent as Record<string, unknown>,
        text: contractText(result),
        isError: result.isError,
      };
    }

    it('names the coverage cause and the drop-and-compare route on the issue’s example, on both surfaces', async () => {
      mockSearch({ ...EMPTY, textIndexAsOf: AS_OF });

      const { structured, text } = await run(CEREALS);

      const notice = `No products found for category="en:breakfast-cereals", country="en:united-states", nutrient="sugars<5". Tag values are matched exactly on this path. ${coverage('sugars')} Re-run this search without nutrient_filters, which reads ${LIVE_OR_COPY}, pass up to 10 of its barcodes per call to off_compare_products, and keep the rows meeting sugars_100g < 5. ${AS_SOLD}`;
      expect(structured).toMatchObject({ total: 0, source: 'off_api', text_index_as_of: AS_OF });
      expect(structured.notice).toBe(notice);
      expect(text).toContain(`> ${mdInline(notice)}`);
    });

    it('leaves the claim that no form of the search reads the live database off the snapshot of an empty answer', async () => {
      mockSearch({ ...EMPTY, textIndexAsOf: AS_OF });

      const { structured, text } = await run(CEREALS);

      expect(structured.text_index_snapshot).toBe(`${DATED} ${COMPARED}`);
      expect(text).toContain(`**Index freshness:** ${mdInline(`${DATED} ${COMPARED}`)}`);
    });

    it('keeps today’s snapshot on a nutrient answer that found products, with no route in a notice', async () => {
      mockSearch({ ...FOUND, textIndexAsOf: AS_OF });

      const { structured } = await run(CEREALS);

      expect(structured.text_index_snapshot).toBe(`${DATED} ${NUTRIENTS_ONLY_HERE} ${COMPARED}`);
      expect(structured).not.toHaveProperty('notice');
    });

    it('keeps the route of an empty text answer without nutrient_filters', async () => {
      mockSearch(EMPTY);

      const { structured } = await run({ query: 'granola' });

      expect(structured.notice).toBe(
        `No products found for query="granola". ${WORDS} The text index may not hold recently contributed products, so an empty result here does not settle whether a matching product has been contributed: a search without query reads the live database, this server's local copy of the export, or the text index after HTTP 503, so try expressing the product as tag filters instead (off_browse_taxonomy resolves them), or call off_get_product when the barcode is known.`,
      );
    });

    it.each<[string, Record<string, unknown>]>([
      ['tag filters', { categories_tag: 'en:breakfast-cereals' }],
      ['a brand', { brands_tag: 'nutella' }],
      ['an additive', { additives_tag: 'en:e322' }],
      ['a grade', { nutrition_grade: 'a' }],
      ['an ingredients analysis', { ingredients_analysis_tag: 'en:vegan' }],
      ['an exclusion', { exclude_allergens: ['en:milk'] }],
    ])(
      'says the re-run of a search carrying %s reads the tag path, and the re-run does',
      async (_label, filters) => {
        mockSearch(EMPTY);

        const empty = await run({ ...filters, nutrient_filters: SUGARS_LT_5 });

        const notice = String(empty.structured.notice);
        expect(notice).toContain(
          `Re-run this search without nutrient_filters, which reads ${LIVE_OR_COPY}, pass up to 10 of its barcodes per call to off_compare_products, and keep the rows meeting sugars_100g < 5. ${AS_SOLD}`,
        );
        expect(notice).not.toContain(STAYS);

        // The re-run as printed: served, nothing refused, and routed to the tag path.
        mockSearch(FOUND);
        const rerun = await run(filters);

        expect(rerun.isError).toBeFalsy();
        expect(rerun.params).not.toHaveProperty('nutrient_filters');
        expect(mockMirrorReady).toHaveBeenCalledOnce();
        expect(rerun.structured).not.toHaveProperty('text_index_snapshot');
      },
    );

    it.each<[string, Record<string, unknown>, string]>([
      [
        'query and tag filters',
        { query: 'granola', countries_tag: 'en:united-states' },
        `The same tag filters without query read ${LIVE_OR_COPY_NOTE}`,
      ],
      [
        'query alone',
        { query: 'granola' },
        `A search by tag filters alone, without query, reads ${LIVE_OR_COPY_NOTE}`,
      ],
      [
        'ingredients_tag and tag filters',
        { ingredients_tag: 'en:inulin', categories_tag: 'en:breakfast-cereals' },
        `This server answers ingredients_tag only from this index. The same tag filters without ingredients_tag read ${LIVE_OR_COPY_NOTE}`,
      ],
      [
        'ingredients_tag alone',
        { ingredients_tag: 'en:inulin' },
        `This server answers ingredients_tag only from this index. A search by tag filters alone, without ingredients_tag, reads ${LIVE_OR_COPY_NOTE}`,
      ],
      [
        'query and ingredients_tag',
        { query: 'granola', ingredients_tag: 'en:inulin' },
        `This server answers ingredients_tag only from this index. A search by tag filters alone, without ingredients_tag and query, reads ${LIVE_OR_COPY_NOTE}`,
      ],
    ])(
      'says the re-run of a search carrying %s stays on this index, and the re-run does',
      async (_label, filters, past) => {
        mockSearch(EMPTY);

        const empty = await run({ ...filters, nutrient_filters: SUGARS_LT_5 });

        expect(String(empty.structured.notice)).toContain(
          `${coverage('sugars')} Re-run this search without nutrient_filters, pass up to 10 of its barcodes per call to off_compare_products, and keep the rows meeting sugars_100g < 5. ${STAYS} ${past} ${AS_SOLD}`,
        );

        // The re-run as printed reads the text index, dated by text_index_as_of.
        mockSearch({ ...FOUND, textIndexAsOf: AS_OF });
        const rerun = await run(filters);

        expect(rerun.params).not.toHaveProperty('nutrient_filters');
        // The re-run asks whether the mirror is ready (no here), except one carrying
        // ingredients_tag, which the mirror never serves.
        expect(mockMirrorReady).toHaveBeenCalledTimes('ingredients_tag' in filters ? 0 : 1);
        expect(rerun.structured).toMatchObject({ source: 'off_api', text_index_as_of: AS_OF });
        expect(String(rerun.structured.text_index_snapshot)).toContain(DATED);
      },
    );

    it('tells a search carrying only nutrient_filters to add tag filters first, never to re-run without them', async () => {
      mockSearch(EMPTY);

      const { structured, text } = await run({
        nutrient_filters: SUGARS_LT_5,
        sort_by: 'popularity_key',
      });

      const notice = `No products found for nutrient="sugars<5". ${coverage('sugars')} First add tag filters that describe the products, such as categories_tag or countries_tag (off_browse_taxonomy resolves them), and search by those alone, which reads ${LIVE_OR_COPY}; then pass up to 10 of its barcodes per call to off_compare_products and keep the rows meeting sugars_100g < 5. ${AS_SOLD}`;
      expect(structured.notice).toBe(notice);
      expect(text).toContain(`> ${mdInline(notice)}`);
      expect(String(structured.notice)).not.toContain('without nutrient_filters');

      // That re-run would leave nothing to search by.
      const rerun = await run({ sort_by: 'popularity_key' });
      expect(rerun.structured).toMatchObject({ error: { data: { reason: 'no_filters' } } });
    });

    it('checks a sodium bound on sodium_100g as given, never on a converted salt figure (#117)', async () => {
      mockSearch(EMPTY);

      const { structured, text } = await run({
        categories_tag: 'en:breakfast-cereals',
        nutrient_filters: [
          { nutrient: 'sodium', operator: 'lt', value: 0.4 },
          { nutrient: 'sodium', operator: 'gte', value: 0.07 },
          { nutrient: 'sugars', operator: 'lte', value: 8 },
        ],
      });

      const notice = String(structured.notice);
      expect(notice).toContain(
        `${coverage('sodium or sugars')} Re-run this search without nutrient_filters, which reads ${LIVE_OR_COPY}, pass up to 10 of its barcodes per call to off_compare_products, and keep the rows meeting sodium_100g < 0.4, sodium_100g >= 0.07, and sugars_100g <= 8. ${AS_SOLD}`,
      );
      expect(notice).not.toContain('salt');
      expect(text).toContain(
        mdInline('sodium_100g < 0.4, sodium_100g >= 0.07, and sugars_100g <= 8.'),
      );
      expect(text).not.toContain('salt');
    });

    it('checks a salt bound on salt_100g and names no sodium', async () => {
      mockSearch(EMPTY);

      const { structured } = await run({
        categories_tag: 'en:breakfast-cereals',
        nutrient_filters: [{ nutrient: 'salt', operator: 'lt', value: 1 }],
      });

      expect(String(structured.notice)).toContain('keep the rows meeting salt_100g < 1.');
      expect(String(structured.notice)).not.toContain('sodium');
    });

    // Every column the route names must be one off_compare_products returns.
    it.each<[(typeof NUTRIENT_FIELDS)[number], string, string]>([
      ['energy-kcal', 'energy_kcal_100g', 'energy_kcal_100g <= 400'],
      ['fat', 'fat_100g', 'fat_100g <= 400'],
      ['saturated-fat', 'saturated_fat_100g', 'saturated_fat_100g <= 400'],
      ['carbohydrates', 'carbohydrates_100g', 'carbohydrates_100g <= 400'],
      ['sugars', 'sugars_100g', 'sugars_100g <= 400'],
      ['fiber', 'fiber_100g', 'fiber_100g <= 400'],
      ['proteins', 'proteins_100g', 'proteins_100g <= 400'],
      ['salt', 'salt_100g', 'salt_100g <= 400'],
      ['sodium', 'sodium_100g', 'sodium_100g <= 400'],
    ])(
      'checks a %s bound on the off_compare_products column %s',
      async (nutrient, column, check) => {
        mockSearch(EMPTY);

        const { structured } = await run({
          categories_tag: 'en:breakfast-cereals',
          nutrient_filters: [{ nutrient, operator: 'lte', value: 400 }],
        });

        expect(String(structured.notice)).toContain(`keep the rows meeting ${check}.`);
        expect(Object.keys(offCompareProductsTool.output.shape.products.element.shape)).toContain(
          column,
        );
      },
    );

    it('tables every nutrient nutrient_filters takes', () => {
      expect(NUTRIENT_FIELDS).toEqual([
        'energy-kcal',
        'fat',
        'saturated-fat',
        'carbohydrates',
        'sugars',
        'fiber',
        'proteins',
        'salt',
        'sodium',
      ]);
    });

    it('gives an empty nutrient answer the mirror served no drop-and-compare route and no text-index disclosure', async () => {
      const mirrorAsOf = '2026-11-29T06:42:40.000Z';
      mockSearch({ ...EMPTY, source: 'off_mirror', mirrorAsOf });

      const { structured, text } = await run(CEREALS);

      expect(structured).toMatchObject({
        total: 0,
        source: 'off_mirror',
        mirror_as_of: mirrorAsOf,
      });
      const notice = String(structured.notice);
      expect(notice).toMatch(/^No products found for category="en:breakfast-cereals"/);
      expect(notice).not.toContain('off_compare_products');
      expect(notice).not.toContain('text index');
      expect(structured).not.toHaveProperty('text_index_snapshot');
      expect(String(structured.mirror_snapshot)).toContain(mirrorAsOf);
      expect(text).not.toContain('off\\_compare\\_products');
    });
  });

  // ── #65: every notice renders as a blockquote in the content[] trailer ────

  describe('notice trailer rendering (#65)', () => {
    /** The blockquote lines of a rendered content[] text. */
    function quoteLines(text: string): string[] {
      return text.split('\n').filter((line) => line.startsWith('> '));
    }

    // Characterization — the truncated path already writes its notice through the kind-tagged
    // helper, so it renders as a blockquote; the fix brings the other notices into line with it.
    it('renders the truncation notice as a blockquote', async () => {
      mockSearch({
        count: 42,
        page: 1,
        page_count: 1,
        page_size: 20,
        products: [{ code: '1234567890001', product_name: 'Hummus' }],
      });

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:hummus',
        page: 1,
        page_size: 20,
      });

      const notice = (result.structuredContent as Record<string, unknown>).notice;
      expect(notice).toBe('Page 1 of 3. Use the page parameter to fetch subsequent pages.');
      const text = contractText(result);
      expect(quoteLines(text)).toEqual([`> ${notice}`]);
      expect(text).not.toContain('**notice:**');
    });

    it('renders the text-path zero-match notice as a blockquote with the query escaped', async () => {
      mockSearch({ count: 0, page: 1, page_count: 0, page_size: 20, products: [] });

      const result = await runToolContract(offSearchProductsTool, {
        query: 'zz`y_*q',
        page: 1,
        page_size: 20,
      });

      // structuredContent echoes the query as sent; the blockquote escapes it.
      const notice = String((result.structuredContent as Record<string, unknown>).notice ?? '');
      expect(notice.startsWith('No products found for query="zz`y_*q". ')).toBe(true);
      expect(notice).toContain('A required word missing');

      const text = contractText(result);
      const quoted = quoteLines(text);
      expect(quoted).toHaveLength(1);
      expect(quoted[0]?.startsWith('> No products found for query="zz\\`y\\_\\*q". ')).toBe(true);
      expect(quoted[0]).toContain('A required word missing');
      expect(text).not.toContain('**notice:**');
      expect(text).not.toMatch(/`+No products found/);
    });

    it('renders the tag-only zero-match notice as a blockquote with the tag escaped', async () => {
      mockSearch({ count: 0, page: 1, page_count: 0, page_size: 20, products: [] });

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:x_*y',
        page: 1,
        page_size: 20,
      });

      const notice = (result.structuredContent as Record<string, unknown>).notice;
      expect(notice).toBe(
        'No products found for category="en:x_*y". Try broader terms, check tag IDs via off_browse_taxonomy, or remove some filters.',
      );
      const text = contractText(result);
      expect(quoteLines(text)).toEqual([
        '> No products found for category="en:x\\_\\*y". Try broader terms, check tag IDs via off_browse_taxonomy, or remove some filters.',
      ]);
      expect(text).not.toContain('**notice:**');
    });

    it('renders the past-the-end notice as a blockquote', async () => {
      mockSearch({ count: 163, page: 5, page_count: 0, page_size: 50, products: [] });

      const result = await runToolContract(offSearchProductsTool, {
        categories_tag: 'en:hummus',
        page: 5,
        page_size: 50,
      });

      const notice = (result.structuredContent as Record<string, unknown>).notice;
      expect(notice).toBe(
        'Page 5 is past the end of this result set — 163 matching products exist, but no page this deep holds any. Request page 4 or lower to reach them.',
      );
      const text = contractText(result);
      expect(quoteLines(text)).toEqual([`> ${notice}`]);
      expect(text).not.toContain('**notice:**');
    });

    it('renders the past-the-end notice of a clipped count as a blockquote', async () => {
      mockSearch({
        count: 10000,
        count_is_exact: false,
        page: 500,
        page_count: 0,
        page_size: 20,
        products: [],
      });

      const result = await runToolContract(offSearchProductsTool, {
        query: 'chocolate',
        page: 500,
        page_size: 20,
      });

      const notice = String((result.structuredContent as Record<string, unknown>).notice ?? '');
      expect(notice).toMatch(/^Page 500 is past the end .* no exact last page/);
      const text = contractText(result);
      expect(quoteLines(text)).toEqual([`> ${notice}`]);
      expect(text).not.toContain('**notice:**');
    });

    it('renders the all-omitted final-page notice as a blockquote', async () => {
      mockSearch({ count: 1, page: 1, page_count: 0, page_size: 5, dropped: 1, products: [] });

      const result = await runToolContract(offSearchProductsTool, {
        query: 'miel',
        page: 1,
        page_size: 5,
      });

      const notice = String((result.structuredContent as Record<string, unknown>).notice ?? '');
      expect(notice).toMatch(
        /^Page 1 lists no products: .* No further page of matches can be requested\.$/,
      );
      const text = contractText(result);
      expect(quoteLines(text)).toEqual([`> ${notice}`]);
      expect(text).not.toContain('**notice:**');
    });
  });

  it('describes the full Nutri-Score and Green-Score vocabularies (#43)', () => {
    const row = offSearchProductsTool.output.shape.products.element.shape;
    for (const term of ['"unknown"', '"not-applicable"']) {
      expect(row.nutriscore_grade.description).toContain(term);
    }
    for (const term of ['"a-plus"', '"f"', '"unknown"', '"not-applicable"']) {
      expect(row.ecoscore_grade.description).toContain(term);
    }
  });

  // ── #85: any-of grade filters and the Green-Score filter ─────────────────

  describe('grade filters (#85)', () => {
    const AS_OF = '2026-10-31T23:59:59.000Z';
    const TAG_ONLY_EMPTY_NOTICE =
      'No products found for category="en:breakfast-cereals", nutriscore="b", nova="3". Try broader terms, check tag IDs via off_browse_taxonomy, or remove some filters.';
    const TEXT_EMPTY_NOTICE =
      'No products found for query="muesli", nutriscore="b", nova="3". A required word missing from the product name and generic name rules out a product. Try fewer or different words and express a category, label, or brand as categories_tag, labels_tag, or brands_tag. The text index may not hold recently contributed products, so an empty result here does not settle whether a matching product has been contributed: re-run the same tag filters without query to read the live database, this server\'s local copy of the export, or the text index after HTTP 503, or call off_get_product when the barcode is known.';
    const INDEX_NOTE =
      'These results come from the text-search index, a snapshot that lags the live Open Food Facts database, so a recently contributed product can be missing from them.';
    const SNAPSHOT_LEAD = `${INDEX_NOTE} The same tag filters without query read the live database, this server's local copy of the export, or the text index after HTTP 503 (check source, mirror_as_of and text_index_snapshot).`;
    /** The grade sentence of a text search's snapshot note, after its "The … filter was" subject. */
    const GRADES_MATCHED =
      'matched against the grades this index holds, which each row shows; off_get_product returns the current record, whose grades can differ.';
    const EMPTY = { count: 0, page: 1, page_count: 0, page_size: 20, products: [] };

    /** One run through the contract runner: what the service was handed and both surfaces. */
    async function run(input: Record<string, unknown>) {
      mockSearchProducts.mockClear();
      const result = await runToolContract(offSearchProductsTool, input);
      return {
        params: mockSearchProducts.mock.calls[0]?.[0],
        structured: result.structuredContent as Record<string, unknown>,
        text: contractText(result),
        isError: result.isError,
      };
    }

    describe('a single grade, as before', () => {
      it('sends a tag-only search to the live database with each grade as given and echoes each', async () => {
        mockSearch({ count: 0, page: 1, page_count: 0, page_size: 20, products: [] });

        const { params, structured, text } = await run({
          categories_tag: 'en:breakfast-cereals',
          nutrition_grade: 'b',
          nova_group: '3',
          page: 1,
          page_size: 20,
        });

        expect(params).toEqual({
          page: 1,
          page_size: 20,
          categories_tag: 'en:breakfast-cereals',
          nutrition_grade: 'b',
          nova_group: '3',
        });
        expect(structured).toEqual({
          total: 0,
          total_is_lower_bound: false,
          page: 1,
          page_size: 20,
          page_count: 0,
          source: 'off_api',
          products: [],
          notice: TAG_ONLY_EMPTY_NOTICE,
        });
        expect(text).toBe(
          `**No products found** (total: 0, page 1, 20 per page, showing 0)\n\n**Source:** off_api (Open Food Facts)\n\n\n> ${TAG_ONLY_EMPTY_NOTICE}`,
        );
      });

      it('flags a tag-only grade search confirmed for a ready mirror and serves it from there', async () => {
        mockMirrorReady.mockResolvedValue(true);
        mockSearch({
          source: 'off_mirror',
          mirrorAsOf: AS_OF,
          count: 2,
          page: 1,
          page_count: 1,
          page_size: 20,
          products: [{ code: '1234567890001', nutriscore_grade: 'b', nova_group: 3 }],
        });

        const { params, structured } = await run({
          nutrition_grade: 'b',
          nova_group: '3',
          page: 1,
          page_size: 20,
        });

        expect(params).toEqual({
          page: 1,
          page_size: 20,
          nutrition_grade: 'b',
          nova_group: '3',
          tags_confirmed: true,
        });
        expect(structured).toMatchObject({
          total: 2,
          source: 'off_mirror',
          mirror_as_of: AS_OF,
          products: [{ barcode: '1234567890001', nutriscore_grade: 'b', nova_group: 3 }],
        });
        expect(mockSuggestTaxonomy).not.toHaveBeenCalled();
      });

      it('sends a text search with each grade as given and echoes each among the text-path causes', async () => {
        mockSearch({ count: 0, page: 1, page_count: 0, page_size: 20, products: [] });

        const { params, structured } = await run({
          query: 'muesli',
          nutrition_grade: 'b',
          nova_group: '3',
          page: 1,
          page_size: 20,
        });

        expect(params).toEqual({
          page: 1,
          page_size: 20,
          query: 'muesli',
          nutrition_grade: 'b',
          nova_group: '3',
        });
        expect(structured.notice).toBe(TEXT_EMPTY_NOTICE);
        expect(structured.text_index_snapshot).toBe(
          `${SNAPSHOT_LEAD} The nutrition_grade and nova_group filters were ${GRADES_MATCHED}`,
        );
      });
    });

    describe('several grades, any of them', () => {
      it.each([
        ['read live', false, {}],
        ['served from a ready mirror', true, {}],
        ['on the text path', false, { query: 'muesli' }],
      ])(
        'sends a one-element or repeated array as the scalar and answers alike, %s',
        async (_label, ready, extra) => {
          mockMirrorReady.mockResolvedValue(ready);
          mockMirrorIndexesGreenScore.mockResolvedValue(true);
          mockSearch(ready ? { ...EMPTY, source: 'off_mirror', mirrorAsOf: AS_OF } : EMPTY);

          const runs = [];
          for (const grades of [
            { nutrition_grade: 'b', nova_group: '3', ecoscore_grade: 'a-plus' },
            { nutrition_grade: ['b'], nova_group: ['3'], ecoscore_grade: ['a-plus'] },
            {
              nutrition_grade: ['b', 'b'],
              nova_group: ['3', '3'],
              ecoscore_grade: ['a-plus', 'a-plus'],
            },
          ]) {
            runs.push(await run({ ...extra, ...grades, page: 1, page_size: 20 }));
          }
          const [scalar, ...arrays] = runs;

          expect(scalar?.params).toMatchObject({
            nutrition_grade: 'b',
            nova_group: '3',
            ecoscore_grade: 'a-plus',
          });
          for (const array of arrays) expect(array).toEqual(scalar);
        },
      );

      it.each([
        ['read live', false, {}],
        ['served from a ready mirror that indexes Green-Score', true, { tags_confirmed: true }],
      ])(
        'hands several grades to the service as arrays in caller order, each once, %s',
        async (_label, ready, confirmed) => {
          mockMirrorReady.mockResolvedValue(ready);
          mockMirrorIndexesGreenScore.mockResolvedValue(true);
          mockSearch(EMPTY);

          const { params } = await run({
            nutrition_grade: ['b', 'a', 'b'],
            nova_group: ['2', '1'],
            ecoscore_grade: ['a-plus', 'a'],
            page: 1,
            page_size: 20,
          });

          expect(params).toEqual({
            page: 1,
            page_size: 20,
            nutrition_grade: ['b', 'a'],
            nova_group: ['2', '1'],
            ecoscore_grade: ['a-plus', 'a'],
            ...confirmed,
          });
        },
      );

      it.each([
        { nutrition_grade: [] },
        { nova_group: [] },
        { ecoscore_grade: [] },
        { nutrition_grade: [], nova_group: [], ecoscore_grade: [] },
      ])('refuses %j alone as no_filters, sending nothing', async (grades) => {
        const result = await runToolContract(offSearchProductsTool, {
          ...grades,
          page: 1,
          page_size: 20,
        });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { data: { reason: 'no_filters' } },
        });
        expect(mockSearchProducts).not.toHaveBeenCalled();
      });

      it('names ecoscore_grade in the no_filters recovery on both surfaces', async () => {
        const result = await runToolContract(offSearchProductsTool, { page: 1, page_size: 20 });

        expect(contractHint(result)).toContain('nutrition_grade, nova_group, ecoscore_grade, or');
        expect(contractText(result)).toContain('ecoscore_grade');
      });

      it('treats empty grade arrays beside a query as no grade filter', async () => {
        mockSearch(EMPTY);

        const { params, structured } = await run({
          query: 'muesli',
          nutrition_grade: [],
          ecoscore_grade: [],
          page: 1,
          page_size: 20,
        });

        expect(params).toEqual({ page: 1, page_size: 20, query: 'muesli' });
        expect(structured.text_index_snapshot).toBe(
          `${INDEX_NOTE} A search by tag filters alone, without query, reads the live database, this server's local copy of the export, or the text index after HTTP 503 (check source, mirror_as_of and text_index_snapshot).`,
        );
        expect(String(structured.notice)).toMatch(/^No products found for query="muesli"\. /);
        expect(String(structured.notice)).toContain('try expressing the product as tag filters');
      });

      it('echoes several grades as any of them on both surfaces, a single grade as before', async () => {
        mockSearch(EMPTY);

        const { structured, text } = await run({
          nutrition_grade: ['a', 'b'],
          nova_group: '1',
          ecoscore_grade: ['a-plus', 'a'],
          page: 1,
          page_size: 20,
        });

        // Grades come from closed lists, so no tag ID is pointed at off_browse_taxonomy.
        const notice =
          'No products found for nutriscore="a" or "b", nova="1", ecoscore="a-plus" or "a". Try broader terms or remove some filters.';
        expect(structured.notice).toBe(notice);
        expect(text).toContain(`> ${notice}`);
      });

      it('echoes several grades as any of them among the text-path causes', async () => {
        mockSearch(EMPTY);

        const { structured } = await run({
          query: 'muesli',
          nutrition_grade: ['a', 'b'],
          page: 1,
          page_size: 20,
        });

        expect(String(structured.notice)).toMatch(
          /^No products found for query="muesli", nutriscore="a" or "b"\. A required word missing/,
        );
      });

      it.each<[Record<string, unknown>, string]>([
        [{ nutrition_grade: ['a', 'b'] }, 'The nutrition_grade filter was'],
        [
          { nutrition_grade: 'a', ecoscore_grade: ['a', 'a-plus'] },
          'The nutrition_grade and ecoscore_grade filters were',
        ],
        [
          { nutrition_grade: 'a', nova_group: '1', ecoscore_grade: 'a' },
          'The nutrition_grade, nova_group, and ecoscore_grade filters were',
        ],
      ])(
        "says on a text search carrying %j that the grades matched and shown are the index's",
        async (grades, lead) => {
          mockSearch(EMPTY);

          const { structured, text } = await run({
            query: 'muesli',
            ...grades,
            page: 1,
            page_size: 20,
          });

          expect(structured.text_index_snapshot).toBe(`${SNAPSHOT_LEAD} ${lead} ${GRADES_MATCHED}`);
          expect(text).toContain('matched against the grades this index holds');
        },
      );

      it('puts the grade sentence before the nutrient constraints it sits beside', async () => {
        // An answer that found products: an empty one leaves the route sentence to its notice (#107).
        mockSearch({
          count: 1,
          page: 1,
          page_count: 1,
          page_size: 20,
          products: [{ code: '1234567890001' }],
        });

        const { structured } = await run({
          nutrient_filters: [{ nutrient: 'proteins', operator: 'gte', value: 5 }],
          ecoscore_grade: 'a',
          page: 1,
          page_size: 20,
        });

        expect(structured.text_index_snapshot).toBe(
          `${INDEX_NOTE} Nutrient constraints are served only by this index, so no form of this search reads the live database. The ecoscore_grade filter was ${GRADES_MATCHED} The nutrient constraints (proteins >= 5) were compared as given against this index's values, shown on each row as indexed_nutriments, so they reach only products whose index entry carries each constrained nutrient, which many entries do not; off_get_product returns the current record, whose values can differ.`,
        );
      });

      it('accepts one grade or an array of them and rejects any other value', () => {
        const accepts = (grades: Record<string, unknown>) =>
          offSearchProductsTool.input.safeParse({ ...grades, page: 1, page_size: 20 }).success;

        for (const good of [
          { ecoscore_grade: 'a-plus' },
          { ecoscore_grade: ['a-plus', 'a', 'b', 'c', 'd', 'e', 'f'] },
          { nutrition_grade: ['a', 'b', 'c', 'd', 'e'] },
          { nova_group: ['1', '2', '3', '4'] },
        ]) {
          expect(accepts(good), JSON.stringify(good)).toBe(true);
        }
        for (const bad of [
          { ecoscore_grade: 'unknown' },
          { ecoscore_grade: 'A' },
          { ecoscore_grade: '' },
          { ecoscore_grade: ['a', 'g'] },
          { ecoscore_grade: ['a-plus', 'a', 'b', 'c', 'd', 'e', 'f', 'a'] },
          { nutrition_grade: 'f' },
          { nutrition_grade: ['a', 'b', 'c', 'd', 'e', 'a'] },
          { nova_group: '5' },
          { nova_group: 4 },
        ]) {
          expect(accepts(bad), JSON.stringify(bad)).toBe(false);
        }
      });

      it('describes each grade input as any-of against labels_tag, and the Green-Score scale and filed grade', () => {
        for (const field of ['nutrition_grade', 'nova_group', 'ecoscore_grade']) {
          expect(inputDescription(field), field).toContain('unlike labels_tag');
        }
        expect(inputDescription('ecoscore_grade')).toContain('"a" does not include "a-plus"');
        expect(inputDescription('ecoscore_grade')).toContain('France');
      });
    });

    describe('the Green-Score gate', () => {
      it('serves a Green-Score search from a ready mirror whose last full load indexed it', async () => {
        mockMirrorReady.mockResolvedValue(true);
        mockMirrorIndexesGreenScore.mockResolvedValue(true);
        mockSearch({
          source: 'off_mirror',
          mirrorAsOf: AS_OF,
          count: 56,
          page: 1,
          page_count: 1,
          page_size: 20,
          products: [{ code: '1234567890001', ecoscore_grade: 'a' }],
        });

        const { params, structured } = await run({
          ecoscore_grade: ['a', 'a-plus'],
          page: 11,
          page_size: 1,
        });

        expect(params).toEqual({
          page: 11,
          page_size: 1,
          ecoscore_grade: ['a', 'a-plus'],
          tags_confirmed: true,
        });
        expect(structured).toMatchObject({ total: 56, source: 'off_mirror', mirror_as_of: AS_OF });
        expect(mockMirrorIndexesGreenScore).toHaveBeenCalledOnce();
      });

      it('reads a Green-Score search live, as with no mirror, until the mirror indexes it', async () => {
        mockSearch(EMPTY);
        const input = { nutrition_grade: 'a', ecoscore_grade: 'a', page: 1, page_size: 20 };

        const noMirror = await run(input);
        mockMirrorReady.mockResolvedValue(true);
        const unindexed = await run(input);

        expect(unindexed.params).toEqual({
          page: 1,
          page_size: 20,
          nutrition_grade: 'a',
          ecoscore_grade: 'a',
        });
        expect(unindexed).toEqual(noMirror);
        expect(mockMirrorIndexesGreenScore).toHaveBeenCalledOnce();
      });

      it('looks nothing up for a Green-Score search the mirror cannot serve yet', async () => {
        mockMirrorReady.mockResolvedValue(true);
        mockSearch(EMPTY);

        const { params } = await run({
          categories_tag: 'Dark chocolates',
          ecoscore_grade: 'a',
          page: 1,
          page_size: 20,
        });

        expect(params).toEqual({
          page: 1,
          page_size: 20,
          categories_tag: 'Dark chocolates',
          ecoscore_grade: 'a',
        });
        expect(mockSuggestTaxonomy).not.toHaveBeenCalled();
      });

      it('refuses page 11 of a Green-Score search the mirror cannot serve yet, naming ecoscore_grade on both surfaces', async () => {
        mockMirrorReady.mockResolvedValue(true);

        const result = await runToolContract(offSearchProductsTool, {
          categories_tag: 'Dark chocolates',
          ecoscore_grade: ['a', 'a-plus'],
          page: 11,
          page_size: 20,
        });

        const message =
          "A search by tag filters alone is served through page 10 only when it reads the live database, and page 11 was requested: this server's local copy of the export serves a search carrying ecoscore_grade only once a full reload has indexed Green-Score, and that reload has not completed.";
        const hint =
          "Request page 10 or lower — at page_size 20 that reaches the first 200 matches — or retry once this server's local copy of the export completes the full reload that indexes Green-Score. Without ecoscore_grade, the copy serves pages past 10 of a search whose every value it confirms.";
        const { error } = result.structuredContent as { error: { message: string; data: unknown } };
        expect(result.isError).toBe(true);
        expect(error.message).toBe(message);
        expect(error.data).toEqual({
          reason: 'page_out_of_range',
          page: 11,
          page_size: 20,
          max_page: 10,
          recovery: { hint },
          retryable: false,
        });
        expect(contractText(result)).toContain(message);
        expect(contractText(result)).toContain(hint);
        expect(mockSearchProducts).not.toHaveBeenCalled();
        expect(mockSuggestTaxonomy).not.toHaveBeenCalled();
      });

      it('refuses page 11 of a Green-Score search with no ready mirror by the live bound alone', async () => {
        const result = await runToolContract(offSearchProductsTool, {
          ecoscore_grade: 'a',
          page: 11,
          page_size: 20,
        });

        expect(result.structuredContent).toMatchObject({
          error: {
            message:
              'A search by tag filters alone is served through page 10 only, and page 11 was requested.',
          },
        });
        expect(mockMirrorIndexesGreenScore).not.toHaveBeenCalled();
      });

      it('asks about Green-Score only for a search carrying ecoscore_grade over a ready mirror', async () => {
        mockMirrorReady.mockResolvedValue(true);
        mockSearch(EMPTY);

        await run({ nutrition_grade: 'a', page: 1, page_size: 20 });
        await run({ ecoscore_grade: [], nova_group: '1', page: 1, page_size: 20 });
        expect(mockMirrorIndexesGreenScore).not.toHaveBeenCalled();
        // A text search the mirror may serve (#97) asks too.
        await run({ query: 'muesli', ecoscore_grade: 'a', page: 1, page_size: 20 });

        expect(mockMirrorIndexesGreenScore).toHaveBeenCalledOnce();
        expect(mockMirrorReady).toHaveBeenCalledTimes(3);
      });
    });
  });

  // ── #88: the ingredient filter, served by the text index ─────────────────

  describe('ingredient filter (#88)', () => {
    const INDEX_NOTE =
      'These results come from the text-search index, a snapshot that lags the live Open Food Facts database, so a recently contributed product can be missing from them.';
    const ONLY_HERE = 'This server answers ingredients_tag only from this index.';
    const LIVE_COPY =
      "the live database, this server's local copy of the export, or the text index after HTTP 503 (check source, mirror_as_of and text_index_snapshot).";
    const EMPTY = { count: 0, page: 1, page_count: 0, page_size: 20, products: [] };
    /** The live ingredient taxonomy's answer per term (taxonomy_names=ingredients, 2026-11-30). */
    const INGREDIENT_OPTIONS = new Map([
      ['inulin', [{ id: 'en:inulin', name: 'inulin' }]],
      [
        'oat',
        [
          { id: 'en:oat', name: 'Oat' },
          { id: 'en:oat-fibre', name: 'Oat fibre' },
        ],
      ],
    ]);

    beforeEach(() => {
      mockSuggestTaxonomy.mockImplementation(async (taxonomy: string, term: string) =>
        taxonomy === 'ingredients'
          ? (INGREDIENT_OPTIONS.get(term) ?? knownTermAnswer(taxonomy, term))
          : knownTermAnswer(taxonomy, term),
      );
    });

    /** One run through the contract runner: what the service was handed and both surfaces. */
    async function run(input: Record<string, unknown>) {
      mockSearchProducts.mockClear();
      const result = await runToolContract(offSearchProductsTool, {
        page: 1,
        page_size: 20,
        ...input,
      });
      return {
        params: mockSearchProducts.mock.calls[0]?.[0],
        structured: result.structuredContent as Record<string, unknown>,
        text: contractText(result),
        hint: contractHint(result),
        isError: result.isError,
      };
    }

    it('resolves a value against the ingredient taxonomy and hands it over canonical, never asking about the mirror', async () => {
      mockMirrorReady.mockResolvedValue(true);
      mockSearch(EMPTY);

      const { params } = await run({ ingredients_tag: 'inulin' });

      expect(params).toEqual({ page: 1, page_size: 20, ingredients_tag: 'en:inulin' });
      expect(mockSuggestTaxonomy).toHaveBeenCalledWith(
        'ingredients',
        'inulin',
        expect.anything(),
        expect.any(Number),
      );
      expect(mockMirrorReady).not.toHaveBeenCalled();
      expect(mockMirrorIndexesGreenScore).not.toHaveBeenCalled();
    });

    it('hands an array over as an array in caller order, even of one, as labels_tag does', async () => {
      mockSearch(EMPTY);

      const both = await run({ ingredients_tag: ['inulin', 'en:oat'] });
      const one = await run({ ingredients_tag: ['inulin'] });

      expect(both.params).toEqual({
        page: 1,
        page_size: 20,
        ingredients_tag: ['en:inulin', 'en:oat'],
      });
      expect(one.params).toEqual({ page: 1, page_size: 20, ingredients_tag: ['en:inulin'] });
    });

    it('sends a page past 10 of a search without query, which the text index serves', async () => {
      mockSearch({
        count: 232,
        page: 11,
        page_count: 1,
        page_size: 20,
        products: [{ code: '1234567890001' }],
      });

      const { params, structured, isError } = await run({
        categories_tag: 'en:breakfast-cereals',
        ingredients_tag: 'en:inulin',
        page: 11,
      });

      expect(isError).toBeFalsy();
      expect(params).toEqual({
        page: 11,
        page_size: 20,
        categories_tag: 'en:breakfast-cereals',
        ingredients_tag: 'en:inulin',
      });
      expect(structured).toMatchObject({ source: 'off_api', last_page: 12, truncated: true });
    });

    it('refuses a page past the text window, before any lookup or search', async () => {
      const { structured } = await run({ ingredients_tag: 'en:inulin', page: 101, page_size: 100 });

      expect(structured).toMatchObject({
        error: {
          data: {
            reason: 'page_out_of_range',
            page: 101,
            page_size: 100,
            max_page: 100,
            result_window: 10_000,
          },
        },
      });
      expect(mockSuggestTaxonomy).not.toHaveBeenCalled();
      expect(mockSearchProducts).not.toHaveBeenCalled();
    });

    it('sends additives_tag beside it to the text index, canonical, as a tag filter that reads live without ingredients_tag (#101)', async () => {
      mockSearch(EMPTY);

      const { params, structured, isError } = await run({
        ingredients_tag: 'en:inulin',
        additives_tag: 'E322',
      });

      expect(isError).toBeFalsy();
      expect(params).toEqual({
        page: 1,
        page_size: 20,
        ingredients_tag: 'en:inulin',
        additives_tag: 'en:e322',
      });
      // The additive stays on the tag path, so the same tag filters without ingredients_tag read live.
      expect(structured.text_index_snapshot).toBe(
        `${INDEX_NOTE} ${ONLY_HERE} The same tag filters without ingredients_tag read ${LIVE_COPY}`,
      );
      expect(String(structured.notice)).toContain(
        're-run the same tag filters without ingredients_tag to read the live database',
      );
    });

    it.each<[string, Record<string, unknown>, string]>([
      [
        'other tag filters',
        { categories_tag: 'en:breakfast-cereals' },
        `The same tag filters without ingredients_tag read ${LIVE_COPY}`,
      ],
      [
        'other tag filters and query',
        { query: 'muesli', labels_tag: 'en:organic' },
        `The same tag filters without ingredients_tag and query read ${LIVE_COPY}`,
      ],
      [
        'no other tag filter',
        {},
        `A search by tag filters alone, without ingredients_tag, reads ${LIVE_COPY}`,
      ],
      [
        'query and no other tag filter',
        { query: 'muesli' },
        `A search by tag filters alone, without ingredients_tag and query, reads ${LIVE_COPY}`,
      ],
    ])(
      'says on a search carrying %s that dropping ingredients_tag reaches the live database',
      async (_label, search, route) => {
        mockSearch(EMPTY);

        const { structured, text } = await run({ ...search, ingredients_tag: 'en:inulin' });

        expect(structured.text_index_snapshot).toBe(`${INDEX_NOTE} ${ONLY_HERE} ${route}`);
        expect(text).toContain(
          '**Index freshness:** These results come from the text-search index',
        );
        expect(text).toContain('This server answers ingredients');
      },
    );

    it('keeps the nutrient wording on a search carrying nutrient_filters too', async () => {
      // An answer that found products: an empty one leaves the route sentence to its notice (#107).
      mockSearch({
        count: 1,
        page: 1,
        page_count: 1,
        page_size: 20,
        products: [{ code: '1234567890001' }],
      });

      const { structured } = await run({
        ingredients_tag: 'en:inulin',
        nutrient_filters: [{ nutrient: 'proteins', operator: 'gte', value: 5 }],
      });

      expect(structured.text_index_snapshot).toBe(
        `${INDEX_NOTE} Nutrient constraints are served only by this index, so no form of this search reads the live database. The nutrient constraints (proteins >= 5) were compared as given against this index's values, shown on each row as indexed_nutriments, so they reach only products whose index entry carries each constrained nutrient, which many entries do not; off_get_product returns the current record, whose values can differ.`,
      );
    });

    it('sends grade arrays beside it to the text index, with the grade sentence and no Green-Score check', async () => {
      mockMirrorReady.mockResolvedValue(true);
      mockSearch(EMPTY);

      const { params, structured } = await run({
        ingredients_tag: 'en:inulin',
        nutrition_grade: ['a', 'b'],
        ecoscore_grade: 'a',
      });

      expect(params).toEqual({
        page: 1,
        page_size: 20,
        ingredients_tag: 'en:inulin',
        nutrition_grade: ['a', 'b'],
        ecoscore_grade: 'a',
      });
      expect(structured.text_index_snapshot).toBe(
        `${INDEX_NOTE} ${ONLY_HERE} The same tag filters without ingredients_tag read ${LIVE_COPY} The nutrition_grade and ecoscore_grade filters were matched against the grades this index holds, which each row shows; off_get_product returns the current record, whose grades can differ.`,
      );
      expect(mockMirrorReady).not.toHaveBeenCalled();
      expect(mockMirrorIndexesGreenScore).not.toHaveBeenCalled();
    });

    it('echoes each value on an empty result, naming the one sent unconfirmed, on both surfaces', async () => {
      mockSearch(EMPTY);

      const { structured, text } = await run({
        categories_tag: 'en:breakfast-cereals',
        ingredients_tag: ['inulin', 'oats'],
      });

      const notice =
        'No products found for category="en:breakfast-cereals", ingredient="inulin", ingredient="oats". Tag values are matched exactly on this path: ingredient="oats" was sent as "en:oats" (no matching Open Food Facts tag was found). Check tag IDs via off_browse_taxonomy. The text index may not hold recently contributed products, so an empty result here does not settle whether a matching product has been contributed: re-run the same tag filters without ingredients_tag to read the live database, this server\'s local copy of the export, or the text index after HTTP 503, or call off_get_product when the barcode is known.';
      expect(structured.notice).toBe(notice);
      expect(text).toContain('> No products found for category="en:breakfast-cereals"');
      expect(text).toContain('was sent as "en:oats"');
    });

    it('advises tag filters on an empty result with no other tag filter', async () => {
      mockSearch(EMPTY);

      const { structured } = await run({ query: 'muesli', ingredients_tag: 'en:inulin' });

      expect(String(structured.notice)).toMatch(
        /^No products found for query="muesli", ingredient="en:inulin"\. /,
      );
      expect(String(structured.notice)).toContain(
        ": a search without ingredients_tag and query reads the live database, this server's local copy of the export, or the text index after HTTP 503, so try expressing the product as tag filters instead (off_browse_taxonomy resolves them), or call off_get_product when the barcode is known.",
      );
    });

    it.each([{ ingredients_tag: [] }, { ingredients_tag: ['  ', ''] }, { ingredients_tag: '' }])(
      'refuses %j alone as no_filters, sending nothing',
      async (input) => {
        const { structured } = await run(input);

        expect(structured).toMatchObject({ error: { data: { reason: 'no_filters' } } });
        expect(mockSuggestTaxonomy).not.toHaveBeenCalled();
        expect(mockSearchProducts).not.toHaveBeenCalled();
      },
    );

    it('names ingredients_tag in the no_filters recovery on both surfaces', async () => {
      const { hint, text } = await run({});

      expect(hint).toContain('ingredients_analysis_tag, ingredients_tag, additives_tag');
      expect(text).toContain('ingredients_tag');
    });

    it('takes one ID or up to 10, and rejects 11', () => {
      const accepts = (ingredients_tag: unknown) =>
        offSearchProductsTool.input.safeParse({ ingredients_tag }).success;

      expect(accepts('en:inulin')).toBe(true);
      expect(accepts(Array.from({ length: 10 }, (_, i) => `en:x${i}`))).toBe(true);
      expect(accepts(Array.from({ length: 11 }, (_, i) => `en:x${i}`))).toBe(false);
      expect(accepts(3)).toBe(false);
    });

    it('points at the ingredients facet, and at ingredients_analysis_tag for verdicts', () => {
      const description = inputDescription('ingredients_tag');

      expect(description).toContain('off_browse_taxonomy with facet="ingredients"');
      expect(description).toContain('use ingredients_analysis_tag');
      expect(description).toContain('singular');
      expect(offSearchProductsTool.description).toContain('ingredients_tag');
    });
  });

  describe('quantity and completeness on each row (#92)', () => {
    /**
     * Rows as the service hands them on: two Nutella pack sizes as Open Food Facts reports them,
     * a record scoring above 1, an empty quantity, a record holding neither field, one whose
     * values are not the types Open Food Facts sends, and a score sent as a numeric string, as
     * /api/v2/search sends some (5053990161669 as "0.65", 2026-11-24).
     */
    const ROWS = [
      { code: '3017620422003', product_name: 'Nutella', quantity: '400 g e', completeness: 0.9 },
      { code: '3017620425035', product_name: 'Nutella', quantity: '1 kg', completeness: 0.9 },
      { code: '20534585', product_name: 'Parmentier', quantity: '300 g', completeness: 1.1 },
      { code: '0006423460193', product_name: 'Blank quantity', quantity: '', completeness: 0.5 },
      { code: '0011126007200', product_name: 'Sparse' },
      { code: '0011110135056', product_name: 'Mistyped', quantity: 400, completeness: 'high' },
      { code: '5053990161669', product_name: 'String score', completeness: '0.65' },
    ];

    it('carries each row’s quantity and completeness, omitting an empty, absent, or mistyped one', async () => {
      mockSearch({ count: 7, page: 1, page_count: 7, page_size: 20, products: ROWS });

      const result = await offSearchProductsTool.handler(
        offSearchProductsTool.input.parse({ query: 'nutella' }),
        ctx,
      );

      expect(result.products).toStrictEqual([
        {
          barcode: '3017620422003',
          product_name: 'Nutella',
          quantity: '400 g e',
          completeness: 0.9,
        },
        { barcode: '3017620425035', product_name: 'Nutella', quantity: '1 kg', completeness: 0.9 },
        { barcode: '20534585', product_name: 'Parmentier', quantity: '300 g', completeness: 1.1 },
        { barcode: '0006423460193', product_name: 'Blank quantity', completeness: 0.5 },
        { barcode: '0011126007200', product_name: 'Sparse' },
        { barcode: '0011110135056', product_name: 'Mistyped' },
        { barcode: '5053990161669', product_name: 'String score', completeness: 0.65 },
      ]);
    });

    it('renders each row’s quantity and labelled completeness as structuredContent carries them', async () => {
      mockSearch({ count: 7, page: 1, page_count: 7, page_size: 20, products: ROWS });

      const result = await runToolContract(offSearchProductsTool, { query: 'nutella' });
      const text = contractText(result);
      const rows = text.split('### ').slice(1);
      const { products } = result.structuredContent as {
        products: { quantity?: string; completeness?: number }[];
      };

      expect(rows).toHaveLength(7);
      expect(rows[0]).toContain('**Quantity:** 400 g e');
      expect(rows[0]).toContain('**Data completeness:** 90% (exact 0.9, high)');
      expect(rows[1]).toContain('**Quantity:** 1 kg');
      expect(rows[2]).toContain('**Data completeness:** 110% (exact 1.1, high)');
      expect(rows[3]).toContain('**Data completeness:** 50% (exact 0.5, moderate)');
      expect(rows[6]).toContain('**Data completeness:** 65% (exact 0.65, moderate)');
      for (const row of rows.slice(3)) expect(row).not.toContain('**Quantity:**');
      for (const row of rows.slice(4, 6)) expect(row).not.toContain('**Data completeness:**');
      // Each rendered value is the structured one, row for row.
      products.forEach((product, i) => {
        if (product.quantity !== undefined) {
          expect(rows[i]).toContain(`**Quantity:** ${product.quantity}`);
        }
        if (product.completeness !== undefined) {
          expect(rows[i]).toContain(`(exact ${product.completeness},`);
        }
      });
    });

    it('escapes a quantity’s Markdown on the text surface only', async () => {
      mockSearch({
        count: 1,
        page: 1,
        page_count: 1,
        page_size: 20,
        products: [{ code: '3017620422003', quantity: '2 x *200* g' }],
      });

      const result = await runToolContract(offSearchProductsTool, { query: 'nutella' });

      expect(
        (result.structuredContent as { products: { quantity?: string }[] }).products[0]?.quantity,
      ).toBe('2 x *200* g');
      expect(contractText(result)).toContain('**Quantity:** 2 x \\*200\\* g');
    });

    it('names quantity and completeness in the row schema without a 0–1 range', () => {
      const row = rowSchema();

      expect(row.quantity?.description).toContain('pack sizes');
      expect(row.completeness?.description).toContain('can exceed 1');
      expect(offSearchProductsTool.description).toContain('quantity');
      expect(offSearchProductsTool.description).toContain('data completeness');
    });
  });

  describe('record dates on each row (#96)', () => {
    /**
     * Rows as the service hands them on, in epoch seconds: the text index's revision of 50457250,
     * a record holding only its creation time, and one whose times are not numbers.
     */
    const ROWS = [
      {
        code: '50457250',
        product_name: 'Tomato Ketchup',
        last_modified_t: 1_689_265_890,
        created_t: 1_415_566_933,
      },
      { code: '3017620422003', product_name: 'Nutella', created_t: 1_457_680_652 },
      {
        code: '0011126007200',
        product_name: 'Untimed',
        last_modified_t: '1689265890',
        created_t: null,
      },
    ];

    it('returns each row’s times as ISO 8601, leaving out a time the record does not hold as a number', async () => {
      mockSearch({ count: 3, page: 1, page_count: 3, page_size: 20, products: ROWS });

      const result = await offSearchProductsTool.handler(
        offSearchProductsTool.input.parse({ query: 'ketchup' }),
        ctx,
      );

      expect(result.products).toStrictEqual([
        {
          barcode: '50457250',
          product_name: 'Tomato Ketchup',
          last_modified: '2023-07-13T16:31:30.000Z',
          created: '2014-11-09T21:02:13.000Z',
        },
        { barcode: '3017620422003', product_name: 'Nutella', created: '2016-03-11T07:17:32.000Z' },
        { barcode: '0011126007200', product_name: 'Untimed' },
      ]);
    });

    it('renders each row’s times exactly as structuredContent carries them', async () => {
      mockSearch({ count: 3, page: 1, page_count: 3, page_size: 20, products: ROWS });

      const result = await runToolContract(offSearchProductsTool, { query: 'ketchup' });
      const rows = contractText(result).split('### ').slice(1);
      const { products } = result.structuredContent as {
        products: { last_modified?: string; created?: string }[];
      };

      expect(rows[0]).toContain(
        `**Last modified:** ${products[0]?.last_modified} | **Created:** ${products[0]?.created}`,
      );
      expect(rows[0]).toContain('**Last modified:** 2023-07-13T16:31:30.000Z');
      expect(rows[1]).toContain(`**Created:** ${products[1]?.created}`);
      expect(rows[1]).not.toContain('Last modified');
      expect(rows[2]).not.toMatch(/Last modified|Created/);
    });

    it('describes the times, ties the date sorts to them, and names them in the description', () => {
      const row = rowSchema();

      expect(row.last_modified?.description).toContain('ISO 8601');
      expect(row.last_modified?.description).toContain('text index');
      expect(row.created?.description).toContain('ISO 8601');
      expect(inputDescription('sort_by')).toContain('last_modified');
      expect(offSearchProductsTool.description).toContain('last modified');
    });

    it('states that the text index lags without a size for the lag (#101)', () => {
      const description = rowSchema().last_modified?.description;

      expect(description).toContain(
        'the edit time of the revision it indexed: the index lags the live database, so off_get_product can read a later revision',
      );
      expect(description).not.toMatch(/years/);
    });
  });

  it('describes text-path row brands as the brands that index stores, not display names (#101)', () => {
    expect(rowSchema().brands?.description).toBe(
      'Brand name(s), comma-separated; on a search the text index answers, as that index stores them — a slug or a contributor\'s typing (e.g. "heinz", "Member\'s Mark") — rather than the display name off_get_product returns.',
    );
  });

  // ── #106: keep only records with an ingredient list entered ──────────────

  describe('ingredients_entered (#106)', () => {
    const AS_OF = '2026-10-31T23:59:59.000Z';
    const ONE_ROW = {
      count: 1,
      page: 1,
      page_count: 1,
      page_size: 20,
      products: [{ code: '1234567890001' }],
    };
    const EMPTY = { count: 0, page: 1, page_count: 0, page_size: 20, products: [] };
    /** The issue's free-from search: hummus, with sesame excluded. */
    const HUMMUS = { categories_tag: 'en:hummus', exclude_allergens: ['en:sesame-seeds'] };
    /** The exclusion note a search carrying an allergen exclusion has always had. */
    const ALLERGEN_NOTE =
      "An exclusion also passes every product with no allergen data entered, which Open Food Facts cannot tell apart from a product free of the excluded allergens, so a result here is not confirmed free of them. Check each product's ingredients_text and allergens_tags with off_get_product before relying on it.";

    /** One run through the contract runner: what the service was handed and both surfaces. */
    async function run(input: Record<string, unknown>) {
      mockSearchProducts.mockClear();
      const result = await runToolContract(offSearchProductsTool, input);
      return {
        params: mockSearchProducts.mock.calls[0]?.[0],
        structured: result.structuredContent as Record<string, unknown>,
        text: contractText(result),
        isError: result.isError,
      };
    }

    /** The sentence the note without the filter now ends on. */
    const NAMES_FILTER =
      'Setting ingredients_entered to true drops the products with no ingredient list entered.';
    /** The note on a search carrying the filter and an allergen exclusion. */
    const FILTERED_ALLERGEN_NOTE =
      'ingredients_entered kept only products with an ingredient list entered, but that list can still name an allergen under a word Open Food Facts did not tag, and "may contain" trace data is entered apart from it, so a result here is not confirmed free of the excluded allergens. Check each product\'s ingredients_text and allergens_tags with off_get_product before relying on it.';
    const WORDS =
      'A required word missing from the product name and generic name rules out a product. Try fewer or different words and express a category, label, or brand as categories_tag, labels_tag, or brands_tag.';
    const INDEX_NOTE =
      'These results come from the text-search index, a snapshot that lags the live Open Food Facts database, so a recently contributed product can be missing from them.';

    it('hands the service the hummus search without the field, and the note it always had, now naming the filter', async () => {
      // Characterization of the request and the note's two sentences, pinned before the filter
      // existed; the note now ends by naming it.
      mockSearch(ONE_ROW);

      const { params, structured, text } = await run(HUMMUS);

      expect(params).toEqual({
        page: 1,
        page_size: 20,
        categories_tag: 'en:hummus',
        exclude_allergens: ['en:sesame-seeds'],
      });
      expect(structured.exclusion_coverage).toBe(`${ALLERGEN_NOTE} ${NAMES_FILTER}`);
      expect(text).toContain(`**Exclusions:** ${mdInline(`${ALLERGEN_NOTE} ${NAMES_FILTER}`)}`);
    });

    it('hands the service the same search with ingredients_entered false', async () => {
      mockSearch(ONE_ROW);

      const omitted = await run(HUMMUS);
      const off = await run({ ...HUMMUS, ingredients_entered: false });

      expect(off.params).toEqual(omitted.params);
      expect(off.structured).toEqual(omitted.structured);
      expect(off.text).toBe(omitted.text);
    });

    it('hands the service ingredients_entered true with the hummus search', async () => {
      mockSearch(ONE_ROW);

      const { params } = await run({ ...HUMMUS, ingredients_entered: true });

      expect(params).toEqual({
        page: 1,
        page_size: 20,
        categories_tag: 'en:hummus',
        exclude_allergens: ['en:sesame-seeds'],
        ingredients_entered: true,
      });
    });

    it('accepts {"ingredients_entered": true} alone as a tag-only search', async () => {
      mockSearch(ONE_ROW);

      const { params, structured, isError } = await run({ ingredients_entered: true });

      expect(isError).toBeFalsy();
      expect(params).toEqual({ page: 1, page_size: 20, ingredients_entered: true });
      expect(structured).toMatchObject({ total: 1, source: 'off_api' });
      expect(structured).not.toHaveProperty('text_index_snapshot');
      expect(structured).not.toHaveProperty('exclusion_coverage');
    });

    it('refuses {"ingredients_entered": false} alone as no_filters, its recovery naming the filter, on both surfaces', async () => {
      const result = await runToolContract(offSearchProductsTool, { ingredients_entered: false });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ error: { data: { reason: 'no_filters' } } });
      expect(contractHint(result)).toContain('ingredients_entered (true)');
      expect(contractText(result)).toContain('ingredients_entered (true)');
      expect(mockSearchProducts).not.toHaveBeenCalled();
    });

    it('rejects a value that is not a boolean', () => {
      for (const ingredients_entered of ['true', 1, null]) {
        expect(offSearchProductsTool.input.safeParse({ ingredients_entered }).success).toBe(false);
      }
      expect(offSearchProductsTool.input.safeParse({ ingredients_entered: true }).success).toBe(
        true,
      );
    });

    it('echoes ingredients_entered=true in the empty-result notice, on both surfaces', async () => {
      mockSearch(EMPTY);

      const filtered = await run({ ...HUMMUS, ingredients_entered: true });
      const alone = await run({ ingredients_entered: true });
      const off = await run({ ...HUMMUS, ingredients_entered: false });

      const notice =
        'No products found for category="en:hummus", excluded_allergen="en:sesame-seeds", ingredients_entered=true. Try broader terms, check tag IDs via off_browse_taxonomy, or remove some filters.';
      expect(filtered.structured.notice).toBe(notice);
      expect(filtered.text).toContain(`> ${mdInline(notice)}`);
      expect(alone.structured.notice).toBe(
        'No products found for ingredients_entered=true. Try broader terms or remove some filters.',
      );
      expect(String(off.structured.notice)).not.toContain('ingredients_entered');
    });

    describe('the exclusion note', () => {
      it('names the filter on a search carrying an exclusion without it', async () => {
        mockSearch(ONE_ROW);

        const both = await run({
          categories_tag: 'en:chocolates',
          exclude_allergens: ['en:nuts'],
          exclude_traces: ['en:nuts'],
        });

        expect(both.structured.exclusion_coverage).toBe(
          `An exclusion also passes every product with no allergen or trace data entered, which Open Food Facts cannot tell apart from a product free of the excluded allergens and traces, so a result here is not confirmed free of them. Check each product's ingredients_text, allergens_tags, and traces_tags with off_get_product before relying on it. ${NAMES_FILTER}`,
        );
      });

      it('says the list can still miss an allergen and trace data is entered apart from it, with the filter, on both surfaces', async () => {
        mockSearch(ONE_ROW);

        const allergens = await run({ ...HUMMUS, ingredients_entered: true });
        const both = await run({
          ...HUMMUS,
          exclude_traces: ['en:sesame-seeds'],
          ingredients_entered: true,
        });

        expect(allergens.structured.exclusion_coverage).toBe(FILTERED_ALLERGEN_NOTE);
        expect(allergens.text).toContain(`**Exclusions:** ${mdInline(FILTERED_ALLERGEN_NOTE)}`);
        expect(both.structured.exclusion_coverage).toBe(
          'ingredients_entered kept only products with an ingredient list entered, but that list can still name an allergen under a word Open Food Facts did not tag, and "may contain" trace data is entered apart from it, so a result here is not confirmed free of the excluded allergens and traces. Check each product\'s ingredients_text, allergens_tags, and traces_tags with off_get_product before relying on it.',
        );
      });

      it('carries the note on an empty result with the filter too', async () => {
        mockSearch(EMPTY);

        const { structured, text } = await run({ ...HUMMUS, ingredients_entered: true });

        expect(structured.exclusion_coverage).toBe(FILTERED_ALLERGEN_NOTE);
        expect(text).toContain(`**Exclusions:** ${mdInline(FILTERED_ALLERGEN_NOTE)}`);
      });

      it('adds no note when the filter is used without an exclusion, on both surfaces', async () => {
        mockSearch(ONE_ROW);

        const { structured, text } = await run({
          categories_tag: 'en:hummus',
          allergens_tag: 'en:sesame-seeds',
          ingredients_entered: true,
        });

        expect(structured).not.toHaveProperty('exclusion_coverage');
        expect(text).not.toContain('**Exclusions:**');
      });

      it('never calls a result free of an allergen, in any of its forms', async () => {
        mockSearch(ONE_ROW);

        for (const input of [
          HUMMUS,
          { ...HUMMUS, ingredients_entered: true },
          { exclude_traces: ['en:nuts'] },
          { exclude_traces: ['en:nuts'], ingredients_entered: true },
        ]) {
          const note = String((await run(input)).structured.exclusion_coverage);
          expect(note).toContain('is not confirmed free of');
          expect(note).toContain('off_get_product');
          expect(note).not.toMatch(/allergen-free|is free of|are free of/i);
        }
      });
    });

    describe('routing', () => {
      it('keeps a search carrying only tag filters and the filter on the tag path, past page 10 too', async () => {
        // No mirror: a tag-only page past 10 is refused by the live bound, never the text window.
        const result = await runToolContract(offSearchProductsTool, {
          ingredients_entered: true,
          page: 101,
          page_size: 100,
        });

        expect(result.structuredContent).toMatchObject({
          error: {
            message:
              'A search by tag filters alone is served through page 10 only, and page 101 was requested.',
          },
        });
        expect(mockMirrorIndexesIngredientsState).not.toHaveBeenCalled();
      });

      it('counts as a tag filter in the advice to re-run a text search without query', async () => {
        mockSearch(EMPTY);

        const filtered = await run({ query: 'hummus', ingredients_entered: true });
        const bare = await run({ query: 'hummus' });

        expect(filtered.structured.notice).toBe(
          `No products found for query="hummus", ingredients_entered=true. ${WORDS} The text index may not hold recently contributed products, so an empty result here does not settle whether a matching product has been contributed: re-run the same tag filters without query to read the live database, this server's local copy of the export, or the text index after HTTP 503, or call off_get_product when the barcode is known.`,
        );
        expect(String(bare.structured.notice)).toContain(
          'a search without query reads the live database',
        );
      });

      it('counts as a tag filter in the freshness note of a text answer', async () => {
        mockSearch(ONE_ROW);

        const { structured } = await run({ query: 'hummus', ingredients_entered: true });

        expect(structured.text_index_snapshot).toBe(
          `${INDEX_NOTE} The same tag filters without query read the live database, this server's local copy of the export, or the text index after HTTP 503 (check source, mirror_as_of and text_index_snapshot).`,
        );
      });

      it('counts as a tag filter in the route past an empty nutrient answer', async () => {
        mockSearch(EMPTY);
        const SUGARS = [{ nutrient: 'sugars', operator: 'lt', value: 5 }];

        const filtered = await run({ nutrient_filters: SUGARS, ingredients_entered: true });
        const bare = await run({ nutrient_filters: SUGARS });

        expect(String(filtered.structured.notice)).toContain(
          "Re-run this search without nutrient_filters, which reads the live database, this server's local copy of the export, or the text index after HTTP 503 (check source, mirror_as_of and text_index_snapshot)",
        );
        expect(String(bare.structured.notice)).toContain('First add tag filters');
      });
    });

    describe('the mirror gate', () => {
      const RELOAD_HINT =
        "Request page 10 or lower — at page_size 20 that reaches the first 200 matches — or retry once this server's local copy of the export completes the full reload that indexes which records have an ingredient list entered. Without ingredients_entered, the copy serves pages past 10 of a search whose every value it confirms.";

      it('serves page 11 from a ready mirror whose last full load indexed the state', async () => {
        mockMirrorReady.mockResolvedValue(true);
        mockMirrorIndexesIngredientsState.mockResolvedValue(true);
        mockSearch({
          source: 'off_mirror',
          mirrorAsOf: AS_OF,
          count: 352,
          page: 11,
          page_count: 1,
          page_size: 1,
          products: [{ code: '1234567890001' }],
        });

        const { params, structured } = await run({
          exclude_allergens: ['en:sesame-seeds'],
          ingredients_entered: true,
          page: 11,
          page_size: 1,
        });

        expect(params).toEqual({
          page: 11,
          page_size: 1,
          exclude_allergens: ['en:sesame-seeds'],
          ingredients_entered: true,
          tags_confirmed: true,
        });
        expect(structured).toMatchObject({ total: 352, source: 'off_mirror', mirror_as_of: AS_OF });
        expect(mockMirrorIndexesIngredientsState).toHaveBeenCalledOnce();
      });

      it('reads the filter as with no mirror until the mirror indexes the state, looking nothing up', async () => {
        mockSearch(EMPTY);
        const input = {
          categories_tag: 'Dark chocolates',
          ingredients_entered: true,
          page: 1,
          page_size: 20,
        };

        const noMirror = await run(input);
        mockMirrorReady.mockResolvedValue(true);
        mockSuggestTaxonomy.mockClear();
        const unindexed = await run(input);

        expect(unindexed.params).toEqual({
          page: 1,
          page_size: 20,
          categories_tag: 'Dark chocolates',
          ingredients_entered: true,
        });
        expect(unindexed).toEqual(noMirror);
        expect(mockSuggestTaxonomy).not.toHaveBeenCalled();
        expect(mockMirrorIndexesIngredientsState).toHaveBeenCalledOnce();
      });

      it('marks a text search carrying the filter for the mirror only once it indexes the state', async () => {
        mockSearch(EMPTY);
        mockMirrorReady.mockResolvedValue(true);
        const input = { query: 'hummus', ingredients_entered: true };

        const unindexed = await run(input);
        mockMirrorIndexesIngredientsState.mockResolvedValue(true);
        const indexed = await run(input);

        expect(unindexed.params).toEqual({
          page: 1,
          page_size: 20,
          query: 'hummus',
          ingredients_entered: true,
        });
        expect(indexed.params).toEqual({ ...unindexed.params, tags_confirmed: true });
      });

      it('refuses page 11 while the state is unindexed, naming ingredients_entered and the reload on both surfaces', async () => {
        mockMirrorReady.mockResolvedValue(true);

        const result = await runToolContract(offSearchProductsTool, {
          ...HUMMUS,
          ingredients_entered: true,
          page: 11,
          page_size: 20,
        });

        const message =
          "A search by tag filters alone is served through page 10 only when it reads the live database, and page 11 was requested: this server's local copy of the export serves a search carrying ingredients_entered only once a full reload has indexed which records have an ingredient list entered, and that reload has not completed.";
        const { error } = result.structuredContent as { error: { message: string; data: unknown } };
        expect(result.isError).toBe(true);
        expect(error.message).toBe(message);
        expect(error.data).toEqual({
          reason: 'page_out_of_range',
          page: 11,
          page_size: 20,
          max_page: 10,
          recovery: { hint: RELOAD_HINT },
          retryable: false,
        });
        expect(contractText(result)).toContain(message);
        expect(contractText(result)).toContain(RELOAD_HINT);
        expect(mockSearchProducts).not.toHaveBeenCalled();
        expect(mockSuggestTaxonomy).not.toHaveBeenCalled();
      });

      it('names both filters when neither Green-Score nor the state is indexed', async () => {
        mockMirrorReady.mockResolvedValue(true);

        const result = await runToolContract(offSearchProductsTool, {
          ecoscore_grade: 'a',
          ingredients_entered: true,
          page: 11,
          page_size: 20,
        });

        expect(result.structuredContent).toMatchObject({
          error: {
            message:
              "A search by tag filters alone is served through page 10 only when it reads the live database, and page 11 was requested: this server's local copy of the export serves a search carrying ecoscore_grade or ingredients_entered only once a full reload has indexed Green-Score and which records have an ingredient list entered, and that reload has not completed.",
            data: {
              recovery: {
                hint: "Request page 10 or lower — at page_size 20 that reaches the first 200 matches — or retry once this server's local copy of the export completes the full reload that indexes Green-Score and which records have an ingredient list entered. Without ecoscore_grade and ingredients_entered, the copy serves pages past 10 of a search whose every value it confirms.",
              },
            },
          },
        });
      });

      it('names only the filter still unindexed when the other is', async () => {
        mockMirrorReady.mockResolvedValue(true);
        mockMirrorIndexesGreenScore.mockResolvedValue(true);

        const result = await runToolContract(offSearchProductsTool, {
          ecoscore_grade: 'a',
          ingredients_entered: true,
          page: 11,
          page_size: 20,
        });

        expect(contractHint(result)).toBe(RELOAD_HINT);
      });

      it('refuses page 11 with no ready mirror by the live bound alone', async () => {
        const result = await runToolContract(offSearchProductsTool, {
          ingredients_entered: true,
          page: 11,
          page_size: 20,
        });

        expect(result.structuredContent).toMatchObject({
          error: {
            message:
              'A search by tag filters alone is served through page 10 only, and page 11 was requested.',
          },
        });
        expect(mockMirrorIndexesIngredientsState).not.toHaveBeenCalled();
      });

      it('asks about the state only for a search carrying ingredients_entered true over a ready mirror', async () => {
        mockMirrorReady.mockResolvedValue(true);
        mockSearch(EMPTY);

        await run({ nutrition_grade: 'a' });
        await run({ nutrition_grade: 'a', ingredients_entered: false });
        expect(mockMirrorIndexesIngredientsState).not.toHaveBeenCalled();
        await run({ nutrition_grade: 'a', ingredients_entered: true });

        expect(mockMirrorIndexesIngredientsState).toHaveBeenCalledOnce();
      });
    });

    describe('descriptions', () => {
      it('describes what the input keeps, what it leaves uncertain, and that false applies nothing', () => {
        const description = inputDescription('ingredients_entered');

        expect(description).toContain('"en:ingredients-completed"');
        expect(description).toContain('non-empty and holds no "?"');
        expect(description).toContain('exclude_allergens or exclude_traces');
        expect(description).toContain('"may contain" trace data is entered apart from the list');
        expect(description).toContain('off_get_product');
        expect(description).toContain('false or omitted applies no filter');
        expect(description).not.toMatch(/allergen-free/i);
      });

      it('names the reload a mirror needs for the input in the page description', () => {
        expect(inputDescription('page')).toContain(
          'ingredients_entered, and brands_tag only once a full reload of it has indexed, in turn, Green-Score, which records have an ingredient list entered',
        );
      });

      it('says when the exclusion note appears; the note carries its own terms (#108)', () => {
        const { enrichment } = offSearchProductsTool as unknown as {
          enrichment: Record<string, { description?: string }>;
        };
        expect(enrichment.exclusion_coverage?.description).toBe(
          'What an exclusion leaves unconfirmed; present only on searches carrying exclude_allergens or exclude_traces.',
        );
      });
    });
  });
});

// ── #79: the local mirror end to end ─────────────────────────────────────────

/**
 * The tool over the real Open Food Facts client, taxonomy service, and mirror store, against a
 * store at `OFF_MIRROR_PATH` written through the real write path (record builder, tag ids, the
 * store's batch upsert), with every upstream request answered by a stubbed fetch and recorded.
 * Modules are re-imported per test so the store path and the serving store's handle are fresh.
 */
describe('off_search_products on a local mirror, end to end (#79)', () => {
  const AS_OF = '2026-10-31T23:59:59.000Z';
  const globalFetch = global.fetch;
  const NOVA_4 = ['en:4-ultra-processed-food-and-drink-products'];
  const NOVA_3 = ['en:3-processed-foods'];

  /** A schema 1004 export line of a Nutella jar sold in France; `n` makes its 13-digit code. */
  function jar(n: number, fields: Record<string, unknown>): Record<string, unknown> {
    return {
      code: `50000000000${String(n).padStart(2, '0')}`,
      schema_version: 1004,
      lc: 'en',
      product_name: `Jar ${n}`,
      brands: 'Nutella',
      brands_tags: ['xx:nutella'],
      countries_tags: ['en:france'],
      categories_tags: ['en:spreads'],
      ...fields,
    };
  }

  /**
   * Twelve Nutella jars and one other brand. popularity_key ties at 100 (jars 3 and 4), and jar 12
   * has none; jars 1, 3, and 5 carry both labels, jars 1 and 2 declare milk, and jars 1–6 plus
   * the other brand are NOVA 4.
   */
  const LINES = [
    jar(1, {
      popularity_key: 120,
      labels_tags: ['en:organic', 'en:fair-trade'],
      allergens_tags: ['en:milk'],
      nova_groups_tags: NOVA_4,
    }),
    jar(2, {
      popularity_key: 110,
      labels_tags: ['en:organic'],
      allergens_tags: ['en:milk'],
      nova_groups_tags: NOVA_4,
    }),
    jar(3, {
      popularity_key: 100,
      labels_tags: ['en:organic', 'en:fair-trade'],
      nova_groups_tags: NOVA_4,
    }),
    jar(4, { popularity_key: 100, nova_groups_tags: NOVA_4 }),
    jar(5, {
      popularity_key: 90,
      labels_tags: ['en:fair-trade', 'en:organic'],
      nova_groups_tags: NOVA_4,
    }),
    jar(6, {
      popularity_key: 80,
      categories_tags: ['en:spreads', 'en:hazelnut-spreads'],
      nova_groups_tags: NOVA_4,
    }),
    jar(7, { popularity_key: 70, nova_groups_tags: NOVA_3 }),
    jar(8, { popularity_key: 60, nova_groups_tags: NOVA_3 }),
    jar(9, { popularity_key: 50, nova_groups_tags: NOVA_3 }),
    jar(10, { popularity_key: 40, nova_groups_tags: NOVA_3 }),
    jar(11, { popularity_key: 30, nova_groups_tags: NOVA_3 }),
    jar(12, { nova_groups_tags: NOVA_3 }),
    jar(13, {
      popularity_key: 200,
      brands: 'Ferrero',
      brands_tags: ['xx:ferrero'],
      nova_groups_tags: NOVA_4,
    }),
  ];
  const code = (n: number) => `50000000000${String(n).padStart(2, '0')}`;

  let dir: string;
  /** Host and path of every upstream request, in order. */
  let requests: string[];
  let tool: typeof import('@/mcp-server/tools/definitions/search-products.tool.js')['offSearchProductsTool'];
  let closeStore: (() => Promise<void>) | undefined;

  /**
   * Writes `lines` into a store at `path` as a sync page does; `completed` marks the sync done.
   * `load` stamps the rows at `rowVersion` and records a full load built at `loadVersion`; without
   * it rows are version 1 and no full load is recorded.
   */
  async function writeStore(
    path: string,
    lines: Record<string, unknown>[],
    completed: boolean,
    load?: { loadVersion: number; rowVersion: number },
  ) {
    const writer = openMirrorStore(path);
    try {
      const handle = await writer.raw();
      const records = lines.map((line) => {
        const record = buildMirrorRecord(line);
        if (!record) throw new Error(`Line ${String(line.code)} is not servable`);
        return record;
      });
      const ids = new TagIds().resolve(handle, new Set(records.flatMap((record) => record.tags)));
      await writer.applyBatch(
        records.map((record) => ({
          code: record.code,
          popularity_key: record.popularityKey,
          unique_scans_n: record.uniqueScansN,
          created_t: record.createdT,
          last_modified_t: record.lastModifiedT,
          generation: 1,
          record_version: load?.rowVersion ?? 1,
          tag_ids: JSON.stringify(
            [...new Set(record.tags.map((key) => ids.get(key) as number))].sort((a, b) => a - b),
          ),
          doc: JSON.stringify(record.doc),
          // The names index and nutrient values, as the ingester writes them (#97); a store's gate
          // reads only its last completed load's record version.
          names: null,
          name_terms: record.names,
          ...record.nutrients,
        })),
        [],
      );
      if (load) {
        writeMirrorLoad(handle, {
          generation: 1,
          loadedAt: AS_OF,
          recordVersion: load.loadVersion,
          skippedLines: 0,
        });
      }
      if (completed) {
        await writer.writeState({
          status: 'complete',
          completedAt: AS_OF,
          total: lines.length,
          checkpoint: encodeCheckpoint({ generation: 1, asOfSeconds: Date.parse(AS_OF) / 1000 }),
        });
      }
    } finally {
      await writer.close();
    }
  }

  /**
   * Loads the tool fresh over `mirrorPath` (unset when undefined), on the real service and its own
   * config, store handle, and budgets. The autocomplete confirms "Hazelnut spreads", a term naming
   * hummus as `en:hummus`, and each facet's known term, which the vocabulary's check asks for after
   * an empty lookup, and nothing else; a tag search and a text search answer with their recorded
   * live envelopes.
   */
  async function serve(mirrorPath: string | undefined): Promise<void> {
    vi.stubEnv('OFF_MIRROR_PATH', mirrorPath);
    vi.resetModules();
    const service = await import('@/services/openfoodfacts/openfoodfacts-service.js');
    const taxonomy = await import('@/services/taxonomy/taxonomy-service.js');
    const store = await import('@/services/mirror/mirror-store.js');
    ({ offSearchProductsTool: tool } = await import(
      '@/mcp-server/tools/definitions/search-products.tool.js'
    ));
    closeStore = store.closeMirrorStore;
    service.initOpenFoodFactsService();
    taxonomy.initTaxonomyService();
    requests = [];
    global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      // The text index date probe (a text-endpoint POST with no `q`) is not one of the requests
      // these cases count; it reads its date from the first of the hits below.
      const probe =
        url.pathname === '/search' &&
        typeof init?.body === 'string' &&
        !('q' in JSON.parse(init.body));
      if (!probe) requests.push(`${url.hostname}${url.pathname}`);
      if (url.pathname === '/autocomplete') {
        const q = url.searchParams.get('q') ?? '';
        const options =
          q === 'spain'
            ? [{ id: 'en:spain', text: 'Spain' }]
            : q === 'Hazelnut spreads'
              ? [{ id: 'en:hazelnut-spreads', text: 'Hazelnut spreads' }]
              : /hummus/i.test(q)
                ? [{ id: 'en:hummus', text: 'Hummus' }]
                : knownTermAnswer(url.searchParams.get('taxonomy_names') ?? '', q).map(
                    ({ id, name }) => ({ id, text: name }),
                  );
        return Response.json({ took: 1, timed_out: false, options });
      }
      return Response.json(
        url.hostname === 'search.openfoodfacts.org' ? TEXT_SEARCH_HITS : TAG_SEARCH_HITS,
      );
    }) as typeof fetch;
  }

  /** The pathnames of the recorded requests. */
  const paths = () => requests.map((request) => request.slice(request.indexOf('/')));

  /** One call through the contract runner: schema, handler, format, enrichment, error envelope. */
  async function call(input: Record<string, unknown>) {
    const result = await runToolContract(tool, input);
    const structured = result.structuredContent as Record<string, unknown> & {
      products?: { barcode: string }[];
    };
    return {
      result,
      structured,
      barcodes: (structured.products ?? []).map((product) => product.barcode),
      text: contractText(result),
    };
  }

  /** The handler's own refusal, as thrown. */
  async function refusalOf(input: Record<string, unknown>) {
    const error = (await captureError(
      tool.handler(tool.input.parse(input), createMockContext({ errors: tool.errors })),
    )) as { message: string; data: unknown };
    return { message: error.message, data: error.data };
  }

  const PAGE_11_REFUSAL = {
    message:
      'A search by tag filters alone is served through page 10 only, and page 11 was requested.',
    data: {
      reason: 'page_out_of_range',
      page: 11,
      page_size: 1,
      max_page: 10,
      recovery: {
        hint: 'Request page 10 or lower — at page_size 1 that reaches the first 10 matches — or narrow the filters or change sort_by to bring the products you need forward.',
      },
      retryable: false,
    },
  };

  // A mocked module is not re-evaluated after resetModules, so the service mock would keep the
  // first store and config it saw. The modules this group loads are the real ones; the static
  // bindings the rest of the file uses stay mocked.
  beforeAll(() => {
    vi.doUnmock('@/services/openfoodfacts/openfoodfacts-service.js');
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'off-search-mirror-'));
  });

  afterEach(async () => {
    await closeStore?.();
    closeStore = undefined;
    global.fetch = globalFetch;
    vi.unstubAllEnvs();
    vi.resetModules();
    await rm(dir, { recursive: true, force: true });
  });

  describe('with a ready store', () => {
    // Its last full load was built at record version 4, which keys every brand (#98).
    beforeEach(async () => {
      const path = join(dir, 'store.sqlite');
      await writeStore(path, LINES, true, { loadVersion: 4, rowVersion: 4 });
      await serve(path);
    });

    it('serves page 11 of a brand search with an exact total and last_page, sending nothing upstream', async () => {
      const { structured, barcodes, text } = await call({
        brands_tag: 'Nutella',
        page: 11,
        page_size: 1,
      });

      expect(structured).toMatchObject({
        total: 12,
        total_is_lower_bound: false,
        page: 11,
        page_size: 1,
        page_count: 1,
        last_page: 12,
        source: 'off_mirror',
        mirror_as_of: AS_OF,
        notice: 'Page 11 of 12. Use the page parameter to fetch subsequent pages.',
      });
      expect(barcodes).toEqual([code(11)]);
      expect(requests).toEqual([]);
      expect(text).toContain(`the copy reflects contributor edits through ${AS_OF}`);
      expect(text).toContain(`as of ${AS_OF})`);
      expect(text).not.toMatch(/reads? the live database/);
    });

    it('refuses a value asking to leave milk out where the store holds milk products (#126)', async () => {
      const declared = await call({ allergens_tag: 'milk' });
      expect(declared.structured).toMatchObject({ total: 2, source: 'off_mirror' });

      for (const allergens_tag of ['-milk', '-en:milk', '–milk', 'en:-milk', '"-milk"']) {
        for (const extra of [{}, { query: 'jar' }]) {
          const refused = await refusalOf({ allergens_tag, ...extra });
          expect(refused.data).toMatchObject({ reason: 'tag_operator' });
        }
      }
      const without = await call({ brands_tag: 'nutella', exclude_allergens: ['milk'] });
      expect(without.structured).toMatchObject({ total: 10, source: 'off_mirror' });
      expect(requests).toEqual([]);
    });

    it('reads a value the store cannot confirm live as one tag, its neighbours as typed (#126)', async () => {
      await call({ labels_tag: ['en:organic', 'bio, vrac'], categories_tag: 'en:spreads' });

      const url = vi
        .mocked(global.fetch)
        .mock.calls.map(([input]) => new URL(String(input)))
        .find(({ pathname }) => pathname === '/api/v2/search');
      expect(url?.searchParams.get('labels_tags')).toBe('en:organic,en:bio-vrac');
      expect(url?.searchParams.get('categories_tags')).toBe('en:spreads');
    });

    it('serves the last page inside the result window and refuses the next on both surfaces, sending nothing upstream', async () => {
      const inside = await call({ brands_tag: 'Nutella', page: 10_000, page_size: 1 });

      expect(inside.result.isError).toBeFalsy();
      expect(inside.structured).toMatchObject({
        total: 12,
        page: 10_000,
        page_count: 0,
        last_page: 12,
        source: 'off_mirror',
        notice:
          'Page 10000 is past the end of this result set — 12 matching products exist, but no page this deep holds any. Request page 12 or lower to reach them.',
      });

      const past = await call({ brands_tag: 'Nutella', page: 10_001, page_size: 1 });
      const message =
        "This server's local copy of the export serves only the first 10000 results of a search, and page 10001 at page_size 1 asks for result 10001.";
      const hint =
        'Request page 10000 or lower at page_size 1, or narrow the filters or change sort_by so the products you need fall inside the first 10000 results.';

      expect(past.result.isError).toBe(true);
      expect(past.structured).toMatchObject({
        error: {
          message,
          data: {
            reason: 'page_out_of_range',
            page: 10_001,
            page_size: 1,
            max_page: 10_000,
            result_window: 10_000,
            recovery: { hint },
            retryable: false,
          },
        },
      });
      expect(past.text).toContain(message);
      expect(past.text).toContain(hint);
      expect(requests).toEqual([]);
    });

    it('orders by the stored popularity_key by default, code breaking a tie and a missing value last', async () => {
      const { structured, barcodes } = await call({
        brands_tag: 'Nutella',
        page: 1,
        page_size: 50,
      });

      expect(barcodes).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(code));
      expect(structured).toMatchObject({ total: 12, last_page: 1, source: 'off_mirror' });
      expect(String(structured.mirror_snapshot)).toContain(
        "The default order follows each record's stored popularity_key",
      );
      expect(requests).toEqual([]);
    });

    it('sends a search it would serve to the text index once facets is added (#124)', async () => {
      const search = { brands_tag: 'Nutella', page: 1, page_size: 5 };
      const without = await call(search);
      expect(without.structured).toMatchObject({ total: 12, source: 'off_mirror' });
      expect(requests).toEqual([]);

      const counted = await call({ ...search, facets: ['nova_group'] });

      expect(requests).toEqual(['search.openfoodfacts.org/search']);
      expect(counted.structured).toMatchObject({ source: 'off_api' });
      expect(counted.structured).not.toHaveProperty('mirror_as_of');
      expect(String(counted.structured.text_index_snapshot)).toContain(
        'This server answers facets only from this index.',
      );
    });

    it.each(['xx:nutella', 'en:nutella'])(
      'matches brands_tag %j as the brand stored under xx:nutella, as a live search does',
      async (brand) => {
        const { structured, barcodes } = await call({ brands_tag: brand, page: 1, page_size: 50 });

        expect(barcodes).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(code));
        expect(structured).toMatchObject({ total: 12, source: 'off_mirror' });
        expect(requests).toEqual([]);
      },
    );

    it('drops products that declare an excluded allergen', async () => {
      const { structured, barcodes } = await call({
        brands_tag: 'Nutella',
        exclude_allergens: ['Milk'],
        page: 1,
        page_size: 50,
      });

      expect(barcodes).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(code));
      expect(structured).toMatchObject({ total: 10, source: 'off_mirror' });
      expect(structured.exclusion_coverage).toBeDefined();
      expect(requests).toEqual([]);
    });

    it('ANDs two labels_tag values', async () => {
      const { structured, barcodes } = await call({
        labels_tag: ['Organic', 'en:fair-trade'],
        page: 1,
        page_size: 50,
      });

      expect(barcodes).toEqual([1, 3, 5].map(code));
      expect(structured).toMatchObject({ total: 3, source: 'off_mirror' });
      expect(requests).toEqual([]);
    });

    it('matches nova_group "4" by the tag the export stores it under', async () => {
      const { structured, barcodes } = await call({ nova_group: '4', page: 1, page_size: 50 });

      expect(barcodes).toEqual([13, 1, 2, 3, 4, 5, 6].map(code));
      expect(structured).toMatchObject({ total: 7, source: 'off_mirror' });
      expect(requests).toEqual([]);
    });

    it('confirms a value through the live vocabulary, that lookup its only request', async () => {
      const { structured, barcodes } = await call({
        categories_tag: 'Hazelnut spreads',
        page: 1,
        page_size: 50,
      });

      expect(barcodes).toEqual([code(6)]);
      expect(structured).toMatchObject({ total: 1, source: 'off_mirror', mirror_as_of: AS_OF });
      expect(paths()).toEqual(['/autocomplete']);
    });

    it('searches live, as off_api and capped at page 10, for a value nothing confirms', async () => {
      const { structured, text } = await call({
        categories_tag: 'en:not-a-category',
        page: 1,
        page_size: 2,
      });

      expect(structured).toMatchObject({ total: 4581, last_page: 10, source: 'off_api' });
      expect(structured).not.toHaveProperty('mirror_as_of');
      expect(structured).not.toHaveProperty('mirror_snapshot');
      expect(text).toContain('**Source:** off_api (Open Food Facts)');
      // The empty lookup, the vocabulary's known-term check that makes it a miss, then the search.
      expect(paths()).toEqual(['/autocomplete', '/autocomplete', '/api/v2/search']);
      const searchUrl = new URL(String(vi.mocked(global.fetch).mock.calls[2]?.[0]));
      expect(searchUrl.searchParams.get('categories_tags')).toBe('en:not-a-category');
    });

    it('refuses page 11 of a search a value sends live, naming the value, sending no search', async () => {
      expect(
        await refusalOf({ categories_tag: 'en:not-a-category', page: 11, page_size: 1 }),
      ).toEqual({
        message:
          'A search by tag filters alone is served through page 10 only when it reads the live database, and page 11 was requested: this server\'s local copy of the export serves deeper pages only when it confirms every value, and categories_tag "en:not-a-category" went unconfirmed (no matching Open Food Facts tag was found).',
        data: {
          ...PAGE_11_REFUSAL.data,
          unconfirmed: [
            { field: 'categories_tag', value: 'en:not-a-category', reason: 'no_match' },
          ],
          recovery: {
            hint: 'No Open Food Facts tag matches categories_tag "en:not-a-category": correct or drop it so this server\'s local copy of the export can serve page 11, or request page 10 or lower — at page_size 1 that reaches the first 10 matches.',
          },
        },
      });
      // The empty lookup and the known-term check; no search.
      expect(paths()).toEqual(['/autocomplete', '/autocomplete']);
    });

    it('serves a query search and a nutrient_filters search live, never from the store', async () => {
      const byQuery = await call({ query: 'nutella', page: 1, page_size: 2 });
      const byNutrient = await call({
        nutrient_filters: [{ nutrient: 'sugars', operator: 'lte', value: 60 }],
        page: 1,
        page_size: 2,
      });

      expect(byQuery.structured.source).toBe('off_api');
      expect(byNutrient.structured.source).toBe('off_api');
      expect(byQuery.structured).not.toHaveProperty('mirror_as_of');
      expect(byNutrient.structured).not.toHaveProperty('mirror_snapshot');
      // Both are text searches answered by the recorded hits, never an error read as a result.
      expect(byQuery.result.isError).toBeFalsy();
      expect(byNutrient.result.isError).toBeFalsy();
      expect([byQuery.structured.total, byNutrient.structured.total]).toEqual([943, 943]);
      expect(byQuery.barcodes).toEqual(['9416470242016', '8000500179864']);
      // The date probe read the newest hit's last_modified_t, 1700446560 s.
      expect(byQuery.structured.text_index_as_of).toBe('2023-11-20T02:16:00.000Z');
      expect(paths()).toEqual(['/search', '/search']);
      expect(requests.every((request) => request.startsWith('search.openfoodfacts.org/'))).toBe(
        true,
      );
      const queries = vi
        .mocked(global.fetch)
        .mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as { q?: string })
        .flatMap(({ q }) => (q === undefined ? [] : [q]));
      expect(queries).toHaveLength(2);
      expect(queries[0]).toContain('nutella');
      expect(queries[1]).toContain('nutriments.sugars_100g:');
    });

    it('sends no text index date probe on a search the store serves, which carries neither field (#95)', async () => {
      const { structured, text } = await call({ brands_tag: 'Nutella', page: 1, page_size: 2 });

      expect(structured).toMatchObject({ source: 'off_mirror', mirror_as_of: AS_OF });
      expect(structured).not.toHaveProperty('text_index_as_of');
      expect(structured).not.toHaveProperty('text_index_snapshot');
      expect(text).not.toContain('Text index as of');
      // Not even the probe, which `requests` leaves out: nothing at all was sent.
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('serves an ingredient search from the text index, never the store, past page 10 too (#88)', async () => {
      const { result, structured } = await call({
        ingredients_tag: 'en:inulin',
        page: 11,
        page_size: 2,
      });

      expect(result.isError).toBeFalsy();
      expect(structured.source).toBe('off_api');
      expect(structured).not.toHaveProperty('mirror_as_of');
      expect(String(structured.text_index_snapshot)).toContain(
        'This server answers ingredients_tag only from this index.',
      );
      expect(paths()).toEqual(['/autocomplete', '/search']);
      const [, init] = vi.mocked(global.fetch).mock.calls[1] ?? [];
      expect(JSON.parse(String(init?.body))).toMatchObject({
        q: 'ingredients_tags:"en:inulin" -obsolete:true',
        page: 11,
        page_size: 2,
      });
    });
  });

  it.each([7, 8])('gates packager and store filters on full load v%d', async (loadVersion) => {
    const path = join(dir, 'stores.sqlite');
    const rows = ['Lidl', 'lidl', 'LIDL', 'Other'].map((name, i) =>
      jar(i + 1, {
        stores_tags: [name],
        emb_codes_tags:
          i === 2
            ? []
            : ['fr-38-409-001-ec', 'emb-38409b', ...(i === 1 ? [] : [`dk-m198-e${i ? 'f' : 'c'}`])],
      }),
    );
    await writeStore(path, rows, true, { loadVersion, rowVersion: 8 });
    await serve(path);
    if (loadVersion === 7) {
      const refused = await call({ store: 'Lidl', packager_code: 'EMB 38409B', page: 11 });
      expect(refused.text).toContain('packager_code');
      expect(refused.structured).toMatchObject({
        error: { data: { reason: 'page_out_of_range' } },
      });
      return;
    }
    expect((await call({ store: 'Lidl' })).structured).toMatchObject({
      source: 'off_mirror',
      total: 3,
    });
    expect((await call({ packager_code: 'EMB 38409B' })).structured.total).toBe(3);
    // One Danish plant, held under both the folded suffix and the one the pack prints.
    expect((await call({ packager_code: 'DK M198 EF' })).structured.total).toBe(2);
    expect(
      (await call({ store: 'Lidl', packager_code: 'FR 38.409.001 CE' })).structured.total,
    ).toBe(2);
  });

  describe('origin filters (#113)', () => {
    const origins = ['en:italy', 'en:spain'];
    const oils = [origins, origins.slice(0, 1), origins.slice(1), []].map((origins_tags, i) =>
      jar(i + 1, {
        ...(i === 0 && { code: '0070796602047' }),
        origins_tags,
        categories_tags: ['en:olive-oils'],
        countries_tags: ['en:united-states'],
      }),
    );
    const filters = {
      origins_tag: origins,
      categories_tag: 'en:olive-oils',
      countries_tag: 'en:united-states',
    };
    it('matches all origins, excluding records with one or neither', async () => {
      const path = join(dir, 'oils.sqlite');
      await writeStore(path, oils, true, { loadVersion: 6, rowVersion: 6 });
      await serve(path);
      const { structured, barcodes, text } = await call(filters);
      expect(structured).toMatchObject({ source: 'off_mirror', total: 1 });
      expect(barcodes).toEqual(['0070796602047']);
      expect(text).toContain('0070796602047');
      expect(paths()).toEqual(['/autocomplete', '/autocomplete']);
      expect((await call({ ...filters, page: 11 })).structured).toMatchObject({
        source: 'off_mirror',
        last_page: 1,
        page_count: 0,
      });
    });
    it.each([5, 6])(
      'keeps a v5 load with rows at v%d off origin searches only',
      async (rowVersion) => {
        const path = join(dir, 'reloading.sqlite');
        await writeStore(path, oils, true, { loadVersion: 5, rowVersion });
        await serve(path);
        expect((await call({ categories_tag: 'en:olive-oils' })).structured).toMatchObject({
          source: 'off_mirror',
          total: 4,
        });
        expect((await call(filters)).structured.source).toBe('off_api');
        const refused = await call({ ...filters, page: 11 });
        expect(refused.structured).toMatchObject({
          error: { data: { reason: 'page_out_of_range', max_page: 10 } },
        });
        expect(refused.text).toContain('origins_tag');
        expect((await call({ ...filters, query: 'jar', page: 11 })).structured).toHaveProperty(
          'text_index_snapshot',
        );
        expect(paths().filter((p) => p !== '/autocomplete')).toEqual(['/api/v2/search', '/search']);
      },
    );
  });

  describe('text and nutrient searches on a local store (#97)', () => {
    /** A schema 1004 export line named `name`; `n` makes its 13-digit code. */
    const item = (n: number, name: string, fields: Record<string, unknown> = {}) => ({
      code: `60000000000${String(n).padStart(2, '0')}`,
      schema_version: 1004,
      lc: 'en',
      product_name: name,
      countries_tags: ['en:france'],
      ...fields,
    });
    const sugars = (value: number) => ({
      nutrition: {
        aggregated_set: {
          preparation: 'as_sold',
          per: '100g',
          nutrients: { sugars: { value, unit: 'g' } },
        },
      },
    });
    const TEXT_LINES = [
      item(1, 'Soy sauce', { popularity_key: 900 }),
      item(2, 'Sauce tomate', { popularity_key: 800 }),
      item(3, 'Just Mayo', { popularity_key: 700 }),
      item(4, 'Mayo light', { popularity_key: 650 }),
      item(5, 'Macaroni and cheese', { popularity_key: 600 }),
      item(6, 'Macaroni cheese', { popularity_key: 590 }),
      // A popularity tie, ordered by code.
      item(8, 'Cookies', { popularity_key: 500 }),
      item(7, 'Cookie', { popularity_key: 500 }),
      item(9, 'Confiture de fraise', { popularity_key: 400 }),
      item(10, 'Confiture de fraises', { popularity_key: 390 }),
      item(11, 'Jus orange', { popularity_key: 300 }),
      item(12, 'Jus de pomme', { popularity_key: 290 }),
      item(13, 'Granola A', { popularity_key: 200, ...sugars(3.5) }),
      item(14, 'Granola B', { popularity_key: 190, ...sugars(3.6) }),
      item(15, 'Granola C', { popularity_key: 180 }),
      item(16, 'Potatoes', { popularity_key: 170 }),
      item(17, "Potatoes O'Brien", { popularity_key: 160 }),
    ];
    const at = (...ns: number[]) => ns.map((n) => `60000000000${String(n).padStart(2, '0')}`);
    const SUGARS_GT = (value: number) => [{ nutrient: 'sugars', operator: 'gt', value }];

    describe('whose last completed load is version 6', () => {
      beforeEach(async () => {
        const path = join(dir, 'v6.sqlite');
        await writeStore(path, TEXT_LINES, true, { loadVersion: 6, rowVersion: 6 });
        await serve(path);
      });

      it('serves a query from the store with an exact total, the default order, and no upstream request', async () => {
        const { structured, barcodes, text } = await call({ query: 'soy sauce' });

        expect(structured).toMatchObject({
          source: 'off_mirror',
          mirror_as_of: AS_OF,
          total: 2,
          total_is_lower_bound: false,
          last_page: 1,
        });
        // "soy" is a Spanish stop word, so the products of "sauce" alone, by popularity_key.
        expect(barcodes).toEqual(at(1, 2));
        expect(structured).not.toHaveProperty('text_index_snapshot');
        expect(structured).not.toHaveProperty('text_index_as_of');
        expect(String(structured.mirror_snapshot)).toContain(
          'The mirror checked the query against the product and generic names stored with each record',
        );
        expect(text).toContain(`**Source:** off_mirror`);
        expect(text).not.toContain('Text index');
        // Nothing upstream, the text index date probe included.
        expect(global.fetch).not.toHaveBeenCalled();
      });

      it.each<[string, number[]]>([
        ['½ sauce', [1, 2]],
        ['² sauce', [1, 2]],
        ['cookie Ⅳ', [7, 8]],
        ['just mayo', [3, 4]],
        ['macaroni and cheese', [5, 6]],
        ['cookie', [7, 8]],
        ['cookies', [7, 8]],
        ['confiture de fraise', [9, 10]],
        ["jus d'orange", [11]],
      ])('matches %s as the text index would, never requiring a stop word', async (query, ns) => {
        const { structured, barcodes } = await call({ query });

        expect(structured.source).toBe('off_mirror');
        expect(barcodes).toEqual(at(...ns));
        expect(structured.total).toBe(ns.length);
      });

      it.each(["'", '’', '‘', 'ʼ'])(
        'requires the name in Potatoes O%sBrien (#133)',
        async (mark) => {
          const { structured, text, barcodes } = await call({ query: `potatoes o${mark}brien` });
          expect(structured).toMatchObject({ source: 'off_mirror', total: 1 });
          expect(barcodes).toEqual(at(17));
          expect(text).toContain("Potatoes O'Brien");
          expect(global.fetch).not.toHaveBeenCalled();
        },
      );

      it('serves elided stop words locally past the default text budget', async () => {
        for (const word of ["l'a", 'l’a', "d'une", 'dell’un', 'the’s', 'it’s']) {
          for (const query of [`sauce ${word}`, `${word} ½ sauce soy`]) {
            const { structured, text, barcodes } = await call({ query });
            expect(structured.source).toBe('off_mirror');
            expect(text).toContain('**Source:** off_mirror');
            expect(barcodes).toEqual(at(1, 2));
          }
        }
        expect(global.fetch).not.toHaveBeenCalled();
      });

      it.each([
        ['½ soy', 'soy'],
        ['½', '½'],
        ["sauce l'and", "((-obsolete:true sauce l'and) OR (-obsolete:true sauce l’and))"],
        ['sauce with_the', '-obsolete:true sauce with_the'],
        ['sauce so.y', '-obsolete:true sauce so.y'],
        ['sauce s_o_y', '-obsolete:true sauce s_o_y'],
      ])('leaves %j to the text index intact after tokenization', async (query, q) => {
        const { structured, text } = await call({ query });
        expect(structured.source).toBe('off_api');
        expect(structured.notice).not.toEqual(expect.stringMatching(/stop word/i));
        expect(text).not.toMatch(/stop word/i);
        expect(paths()).toEqual(['/search']);
        expect(JSON.parse(String(vi.mocked(global.fetch).mock.calls[0]?.[1]?.body))).toMatchObject({
          q,
        });
      });

      it.each(['巧克力', 'ชาเขียว'])(
        'reads %s from the text index, which segments its script, dated as the text index is',
        async (query) => {
          const { structured } = await call({ query });

          expect(structured.source).toBe('off_api');
          expect(structured).not.toHaveProperty('mirror_as_of');
          expect(String(structured.text_index_snapshot)).toContain('text-search index');
          expect(paths()).toEqual(['/search']);
        },
      );

      it('reads a search carrying ingredients_tag from the text index', async () => {
        const { structured } = await call({ query: 'sauce', ingredients_tag: 'en:inulin' });

        expect(structured.source).toBe('off_api');
        expect(structured).toHaveProperty('text_index_snapshot');
        expect(paths().at(-1)).toBe('/search');
      });

      it('compares a nutrient bound as given against the stored value, on both surfaces', async () => {
        const { structured, barcodes, text } = await call({
          query: 'granola',
          nutrient_filters: SUGARS_GT(3.5),
        });

        // 3.5 is excluded, 3.6 kept, and the product storing no sugars is not matched.
        expect(barcodes).toEqual(at(14));
        expect(structured).toMatchObject({
          source: 'off_mirror',
          total: 1,
          products: [{ indexed_nutriments: { sugars_100g: 3.6 } }],
        });
        expect(String(structured.mirror_snapshot)).toContain(
          "The nutrient constraints (sugars > 3.5) were compared as given against each record's stored values, shown on each row as indexed_nutriments; a product storing no value for a constrained nutrient is not matched.",
        );
        expect(text).toContain(
          '**Indexed per 100 g, or per 100 ml for liquids:** sugars_100g 3.6 g',
        );
        expect(global.fetch).not.toHaveBeenCalled();
      });

      it('serves a nutrient-only search from the store', async () => {
        const { structured, barcodes } = await call({ nutrient_filters: SUGARS_GT(3.5) });

        expect(structured.source).toBe('off_mirror');
        expect(barcodes).toEqual(at(14));
        expect(global.fetch).not.toHaveBeenCalled();
      });

      it('gives an empty text answer its own notice, with no index causes and no compare route, on both surfaces', async () => {
        const words = await call({ query: 'zzqxwv' });
        const bound = await call({ query: 'granola', nutrient_filters: SUGARS_GT(50) });

        const WORDS =
          'A required word missing from the product name and generic name rules out a product. Try fewer or different words and express a category, label, or brand as categories_tag, labels_tag, or brands_tag.';
        const COPY =
          "This server's local copy of the export reflects edits through mirror_as_of, so a product contributed since is missing; call off_get_product when the barcode is known.";
        expect(words.structured).toMatchObject({ source: 'off_mirror', total: 0 });
        expect(words.structured.notice).toBe(
          `No products found for query="zzqxwv". ${WORDS} ${COPY}`,
        );
        expect(bound.structured.notice).toBe(
          `No products found for query="granola", nutrient="sugars>50". ${WORDS} The nutrient constraints (sugars > 50) were compared as given against the values stored with each record, and a product storing no value for a constrained nutrient does not match; relax or drop a bound to widen the result. ${COPY}`,
        );
        expect(bound.text).toContain(COPY);
        expect(bound.text).not.toContain('off_compare_products');
        expect(global.fetch).not.toHaveBeenCalled();
      });

      it("refuses a page past the copy's window as page_out_of_range (mirror_window)", async () => {
        expect((await refusalOf({ query: 'sauce', page: 10_001, page_size: 1 })).message).toBe(
          "This server's local copy of the export serves only the first 10000 results of a search, and page 10001 at page_size 1 asks for result 10001.",
        );
        expect(global.fetch).not.toHaveBeenCalled();
      });
    });

    it('spends no text-search budget slot on a search the store serves', async () => {
      const path = join(dir, 'v6.sqlite');
      await writeStore(path, TEXT_LINES, true, { loadVersion: 6, rowVersion: 6 });
      vi.stubEnv('OFF_RATE_LIMIT_TEXT_SEARCH', '1');
      await serve(path);

      for (const query of ['soy sauce', 'cookie', 'granola']) {
        expect((await call({ query })).structured.source).toBe('off_mirror');
      }
      // The one slot is still free for a search the text index answers, and spent by it.
      expect((await call({ query: '巧克力' })).structured.source).toBe('off_api');
      const spent = await call({ query: '巧克力' });
      expect(spent.result.isError).toBe(true);
      expect(spent.structured).toMatchObject({ error: { data: { reason: 'rate_limited' } } });
      expect(paths()).toEqual(['/search']);
    });

    it.each<[string, { loadVersion: number; rowVersion: number }, 'off_api' | 'off_mirror']>([
      ['a version-4 store', { loadVersion: 4, rowVersion: 4 }, 'off_api'],
      [
        'a version-4 store a reload has rewritten part-way at 5',
        { loadVersion: 4, rowVersion: 5 },
        'off_api',
      ],
      [
        'a version-5 store a reload has rewritten part-way at 6',
        { loadVersion: 5, rowVersion: 6 },
        'off_api',
      ],
      ['a version-6 store', { loadVersion: 6, rowVersion: 6 }, 'off_mirror'],
    ])('serves a query search on %s from %s', async (_label, load, source) => {
      const path = join(dir, 'gated.sqlite');
      await writeStore(path, TEXT_LINES, true, load);
      await serve(path);

      const { structured } = await call({ query: 'soy sauce', nutrient_filters: SUGARS_GT(0) });

      expect(structured.source).toBe(source);
      if (source === 'off_api') {
        expect(structured).toHaveProperty('text_index_snapshot');
        expect(paths()).toEqual(['/search']);
      } else {
        expect(global.fetch).not.toHaveBeenCalled();
      }
    });

    it('reads the text index, and logs, when the store fails the search', async () => {
      const path = join(dir, 'broken.sqlite');
      await writeStore(path, TEXT_LINES, true, { loadVersion: 6, rowVersion: 6 });
      const writer = openMirrorStore(path);
      try {
        (await writer.raw()).exec(`ALTER TABLE ${NAMES_FTS} RENAME TO unavailable_names`);
      } finally {
        await writer.close();
      }
      await serve(path);
      const ctx = createMockContext({ errors: tool.errors });

      const result = await tool.handler(tool.input.parse({ query: 'soy sauce' }), ctx);

      expect(result.source).toBe('off_api');
      expect(paths()).toEqual(['/search']);
      expect(
        (ctx.log as MockContextLogger).calls.filter(({ level }) => level === 'warning'),
      ).toEqual([
        {
          level: 'warning',
          msg: 'Mirror read failed — reading Open Food Facts live instead',
          data: expect.objectContaining({ operation: 'text search' }),
        },
      ]);
    });

    it('sends a text, a nutrient, and an ingredient search to the text index as exactly these requests, with OFF_MIRROR_PATH unset', async () => {
      await serve(undefined);

      await call({ query: 'soy sauce' });
      await call({ nutrient_filters: SUGARS_GT(3.5) });
      await call({ ingredients_tag: 'en:inulin' });

      const bodies = vi
        .mocked(global.fetch)
        .mock.calls.flatMap(([input, init]) =>
          new URL(String(input)).pathname === '/search' && 'q' in JSON.parse(String(init?.body))
            ? [JSON.parse(String(init?.body)) as Record<string, unknown>]
            : [],
        );
      const FIELDS = [
        'code',
        'product_name',
        'brands',
        'quantity',
        'nutriscore_grade',
        'nova_group',
        'environmental_score_grade',
        'categories',
        'completeness',
        'obsolete',
        'obsolete_since_date',
        'last_modified_t',
        'created_t',
      ];
      const langs = TEXT_SEARCH_LANGS;
      expect(bodies).toEqual([
        { q: '-obsolete:true soy sauce', langs, fields: FIELDS, page: 1, page_size: 20 },
        {
          q: 'nutriments.sugars_100g:{3.5 TO *} -obsolete:true',
          langs,
          fields: [...FIELDS, 'nutriments'],
          page: 1,
          page_size: 20,
          sort_by: '-popularity_key',
        },
        {
          q: 'ingredients_tags:"en:inulin" -obsolete:true',
          langs,
          fields: FIELDS,
          page: 1,
          page_size: 20,
          sort_by: '-popularity_key',
        },
      ]);
    });
  });

  describe('ingredients_entered (#106)', () => {
    /** A schema 1004 export line of a hummus; `n` makes its 13-digit code. */
    const hummus = (n: number, fields: Record<string, unknown>) => ({
      code: `70000000000${String(n).padStart(2, '0')}`,
      schema_version: 1004,
      lc: 'en',
      product_name: `Hummus ${n}`,
      categories_tags: ['en:hummus'],
      ...fields,
    });
    const fat = (value: number) => ({
      nutrition: {
        aggregated_set: {
          preparation: 'as_sold',
          per: '100g',
          nutrients: { fat: { value, unit: 'g' } },
        },
      },
    });
    const COMPLETED = {
      states_tags: ['en:ingredients-completed', 'en:nutrition-facts-completed'],
    };
    const TO_BE_COMPLETED = { states_tags: ['en:ingredients-to-be-completed'] };
    /**
     * Hummus with an ingredient list entered (1, 5, 6), one still to be completed (2, 7), one with
     * no states (4), and one whose list declares sesame (3); 6 and 7 are named "Classic hummus".
     */
    const HUMMUS_LINES = [
      hummus(1, {
        popularity_key: 90,
        ...COMPLETED,
        ...fat(8),
        allergens_tags: [],
        traces_tags: ['en:sesame-seeds'],
      }),
      hummus(2, { popularity_key: 80, ...TO_BE_COMPLETED, ...fat(9) }),
      hummus(3, {
        popularity_key: 70,
        ...COMPLETED,
        allergens_tags: ['en:sesame-seeds'],
        ...fat(7),
      }),
      hummus(4, { popularity_key: 60, ...fat(6) }),
      hummus(5, { popularity_key: 50, ...COMPLETED, ...fat(20) }),
      hummus(6, {
        popularity_key: 40,
        ...COMPLETED,
        product_name: 'Classic hummus',
        ...fat(5),
      }),
      hummus(7, {
        popularity_key: 30,
        ...TO_BE_COMPLETED,
        product_name: 'Classic hummus',
        ...fat(4),
      }),
    ];
    const at = (...ns: number[]) => ns.map((n) => `70000000000${String(n).padStart(2, '0')}`);
    /** The issue's free-from search: hummus, with sesame excluded. */
    const HUMMUS = { categories_tag: 'en:hummus', exclude_allergens: ['en:sesame-seeds'] };
    const FAT_BELOW_10 = [{ nutrient: 'fat', operator: 'lt', value: 10 }];
    const FILTERED_NOTE =
      'ingredients_entered kept only products with an ingredient list entered, but that list can still name an allergen under a word Open Food Facts did not tag, and "may contain" trace data is entered apart from it, so a result here is not confirmed free of the excluded allergens. Check each product\'s ingredients_text and allergens_tags with off_get_product before relying on it.';
    /** Every request sent other than a taxonomy lookup. */
    const searchRequests = () => requests.filter((request) => !request.endsWith('/autocomplete'));

    it('still serves v5 nutrient and ingredients state filters while a query needs v6', async () => {
      const path = join(dir, 'v5-hummus.sqlite');
      await writeStore(path, HUMMUS_LINES, true, { loadVersion: 5, rowVersion: 5 });
      await serve(path);
      const filters = { ingredients_entered: true, nutrient_filters: FAT_BELOW_10 };
      expect((await call(filters)).structured.source).toBe('off_mirror');
      expect((await call({ ...filters, query: 'classic' })).structured.source).toBe('off_api');
      expect(paths()).toEqual(['/search']);
    });

    describe('on a version-6 store', () => {
      beforeEach(async () => {
        const path = join(dir, 'v6-hummus.sqlite');
        await writeStore(path, HUMMUS_LINES, true, { loadVersion: 6, rowVersion: 6 });
        await serve(path);
      });

      it('uses the stored lists on a trace search with nutrient constraints, bypassing the store for exact keys (#141, #142)', async () => {
        const matched = await call({
          traces_tag: 'en:sesame-seeds',
          nutrient_filters: FAT_BELOW_10,
        });
        expect(matched.structured).toMatchObject({
          source: 'off_mirror',
          products: [
            {
              allergens_tags: [],
              traces_tags: ['en:sesame-seeds'],
              indexed_nutriments: { fat_100g: 8 },
            },
          ],
        });
        expect(matched.structured).not.toHaveProperty('exclusion_coverage');
        expect(matched.text).toContain('**Allergens:** []');
        expect(matched.text).toContain('**Traces:** en:sesame-seeds');
        expect(searchRequests()).toEqual([]);
        const exact = await call({ facet_filter: { facet: 'allergens', value: 'fr:Avoine' } });
        expect(exact.structured.source).toBe('off_api');
        expect(searchRequests()).toEqual(['search.openfoodfacts.org/search']);
      });

      it('serves the hummus search from the store, keeping only records with a list entered, on both surfaces', async () => {
        const without = await call(HUMMUS);
        const filtered = await call({ ...HUMMUS, ingredients_entered: true });

        expect(without.barcodes).toEqual(at(1, 2, 4, 5, 6, 7));
        expect(without.structured.source).toBe('off_mirror');
        expect(filtered.structured).toMatchObject({
          source: 'off_mirror',
          mirror_as_of: AS_OF,
          total: 3,
          total_is_lower_bound: false,
          last_page: 1,
          exclusion_coverage: FILTERED_NOTE,
        });
        expect(filtered.barcodes).toEqual(at(1, 5, 6));
        expect(filtered.text).toContain('**Source:** off_mirror');
        expect(filtered.text).toContain(`**Exclusions:** ${mdInline(FILTERED_NOTE)}`);
        expect(searchRequests()).toEqual([]);
      });

      it('serves the query and nutrient searches carrying the filter from the store', async () => {
        const byQuery = await call({ ...HUMMUS, query: 'classic' });
        const byQueryFiltered = await call({
          ...HUMMUS,
          query: 'classic',
          ingredients_entered: true,
        });
        const byFat = await call({ ...HUMMUS, nutrient_filters: FAT_BELOW_10 });
        const byFatFiltered = await call({
          ...HUMMUS,
          nutrient_filters: FAT_BELOW_10,
          ingredients_entered: true,
        });

        expect(byQuery.barcodes).toEqual(at(6, 7));
        expect(byQueryFiltered.barcodes).toEqual(at(6));
        expect(byFat.barcodes).toEqual(at(1, 2, 4, 6, 7));
        expect(byFatFiltered.barcodes).toEqual(at(1, 6));
        expect(byFatFiltered.structured).toMatchObject({
          source: 'off_mirror',
          total: 2,
          products: [
            { indexed_nutriments: { fat_100g: 8 } },
            { indexed_nutriments: { fat_100g: 5 } },
          ],
        });
        for (const run of [byQueryFiltered, byFatFiltered]) {
          expect(run.structured.source).toBe('off_mirror');
          expect(run.structured).not.toHaveProperty('text_index_snapshot');
        }
        expect(searchRequests()).toEqual([]);
      });

      it('serves page 11 of the filtered search from the store', async () => {
        const { result, structured } = await call({
          ...HUMMUS,
          ingredients_entered: true,
          page: 11,
          page_size: 1,
        });

        expect(result.isError).toBeFalsy();
        expect(structured).toMatchObject({
          source: 'off_mirror',
          total: 3,
          page: 11,
          page_count: 0,
          last_page: 3,
        });
        expect(searchRequests()).toEqual([]);
      });
    });

    describe('on a version-4 store', () => {
      beforeEach(async () => {
        const path = join(dir, 'v4-hummus.sqlite');
        await writeStore(path, HUMMUS_LINES, true, { loadVersion: 4, rowVersion: 4 });
        await serve(path);
      });

      it('reads the filtered search live with states_tags, where the same search without it is the store’s', async () => {
        const without = await call(HUMMUS);
        const filtered = await call({ ...HUMMUS, ingredients_entered: true });

        expect(without.structured.source).toBe('off_mirror');
        expect(filtered.structured.source).toBe('off_api');
        expect(filtered.structured).not.toHaveProperty('mirror_as_of');
        expect(searchRequests()).toEqual(['world.openfoodfacts.org/api/v2/search']);
        const url = vi
          .mocked(global.fetch)
          .mock.calls.map(([input]) => new URL(String(input)))
          .find(({ pathname }) => pathname === '/api/v2/search');
        expect(url?.searchParams.get('states_tags')).toBe('en:ingredients-completed');
        expect(url?.searchParams.get('categories_tags')).toBe('en:hummus');
        expect(url?.searchParams.get('allergens_tags')).toBe('-en:sesame-seeds');
      });

      it('refuses page 11 of the filtered search, naming ingredients_entered and the reload, sending nothing', async () => {
        expect(
          await refusalOf({ ...HUMMUS, ingredients_entered: true, page: 11, page_size: 1 }),
        ).toEqual({
          message:
            "A search by tag filters alone is served through page 10 only when it reads the live database, and page 11 was requested: this server's local copy of the export serves a search carrying ingredients_entered only once a full reload has indexed which records have an ingredient list entered, and that reload has not completed.",
          data: {
            ...PAGE_11_REFUSAL.data,
            recovery: {
              hint: "Request page 10 or lower — at page_size 1 that reaches the first 10 matches — or retry once this server's local copy of the export completes the full reload that indexes which records have an ingredient list entered. Without ingredients_entered, the copy serves pages past 10 of a search whose every value it confirms.",
            },
          },
        });
        expect(global.fetch).not.toHaveBeenCalled();
      });
    });

    it('sends the filter on the live URL and in the text query with OFF_MIRROR_PATH unset, and false sends what omitting it sends', async () => {
      await serve(undefined);

      for (const input of [
        HUMMUS,
        { ...HUMMUS, query: 'classic' },
        { ...HUMMUS, nutrient_filters: FAT_BELOW_10 },
      ]) {
        await call(input);
        await call({ ...input, ingredients_entered: false });
        await call({ ...input, ingredients_entered: true });
      }

      const sent = vi.mocked(global.fetch).mock.calls.flatMap(([input, init]) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/v2/search') return [url.toString()];
        if (url.pathname === '/search' && 'q' in JSON.parse(String(init?.body))) {
          return [String(init?.body)];
        }
        return [];
      });
      const FIELDS =
        'code%2Cproduct_name%2Cbrands%2Cquantity%2Cnutriscore_grade%2Cnova_group%2Cecoscore_grade%2Ccategories_tags%2Ccompleteness%2Cobsolete%2Cobsolete_since_date%2Clast_modified_t%2Ccreated_t%2Callergens_tags%2Ctraces_tags';
      const TAGS = 'categories_tags=en%3Ahummus&allergens_tags=-en%3Asesame-seeds';
      const CLAUSES = 'categories:"en:hummus" -allergens:"en:sesame-seeds"';
      const STATES_CLAUSES =
        'categories:"en:hummus" states:"en:ingredients-completed" -allergens:"en:sesame-seeds"';
      const q = (request: string | undefined) => JSON.parse(String(request)).q;

      expect(sent).toHaveLength(9);
      for (const i of [0, 3, 6]) expect(sent[i + 1]).toBe(sent[i]);
      expect(sent[0]).toBe(
        `https://world.openfoodfacts.org/api/v2/search?fields=${FIELDS}&${TAGS}&page=1&page_size=20`,
      );
      expect(sent[2]).toBe(
        `https://world.openfoodfacts.org/api/v2/search?fields=${FIELDS}&${TAGS}&states_tags=en%3Aingredients-completed&page=1&page_size=20`,
      );
      expect([q(sent[3]), q(sent[5])]).toEqual([
        `${CLAUSES} -obsolete:true classic`,
        `${STATES_CLAUSES} -obsolete:true classic`,
      ]);
      expect([q(sent[6]), q(sent[8])]).toEqual([
        `${CLAUSES} nutriments.fat_100g:{* TO 10} -obsolete:true`,
        `${STATES_CLAUSES} nutriments.fat_100g:{* TO 10} -obsolete:true`,
      ]);
    });
  });

  describe('brands by the key the store holds them under (#94, #98)', () => {
    /** A schema 1004 export line of one product stored under `brandTag`. */
    const branded = (code: string, brandTag: string) => ({
      code,
      schema_version: 1004,
      lc: 'en',
      product_name: `Product ${code}`,
      brands_tags: [brandTag],
    });
    /** `count` products numbered from `first` under the `prefix` code, each stored under `brandTag`. */
    const brandedRun = (prefix: string, first: number, count: number, brandTag: string) =>
      Array.from({ length: count }, (_, i) =>
        branded(`${prefix}${String(first + i).padStart(3, '0')}`, brandTag),
      );
    /**
     * Twelve products stored under the folded slug, one under an accent-keeping spelling, two more
     * brands, and twelve of the `kellogg-s kelloggs kellogg` entry, none under `kelloggs`: six under
     * its slug, four typed as a contributor entered it, two under the entry's other name.
     */
    const BRAND_LINES = [
      ...brandedRun('6000000000', 1, 12, 'xx:nestle'),
      branded('7000000000001', 'xx:café-bar'),
      branded('7000000000002', 'xx:løgismose'),
      branded('7000000000003', 'xx:όλυμπος'),
      ...brandedRun('8000000000', 1, 6, 'xx:kellogg-s'),
      ...brandedRun('8000000000', 7, 4, "xx:Kellogg's"),
      ...brandedRun('8000000000', 11, 2, 'xx:kellogg'),
    ];
    /** A full load built at record version 4, which keys every brand. */
    const KEYED = { loadVersion: 4, rowVersion: 4 };
    /** `7-Up` as the live tag path sends it: as given, then each key of its entry. */
    const SEVEN_UP_LIVE =
      '7-Up|xx:7-up!|xx:7up!|xx:seven-up!|xx:7-UP!|xx:7UP!|xx:Seven-Up!|xx:SEVEN-UP!|xx:7 up!|xx:7 Up!|xx:7 UP!|xx:seven up!|xx:Seven Up!|xx:SEVEN UP!';
    let path: string;

    beforeEach(async () => {
      path = join(dir, 'store.sqlite');
      await writeStore(path, BRAND_LINES, true, KEYED);
      await serve(path);
    });

    /** The query of each live tag search sent, in order. */
    const liveSearches = () =>
      vi
        .mocked(global.fetch)
        .mock.calls.map(([input]) => new URL(String(input)))
        .filter((candidate) => candidate.pathname === '/api/v2/search')
        .map((url) => Object.fromEntries(url.searchParams));
    /** The query of the one live tag search sent. */
    const liveSearch = () => liveSearches()[0];

    it('serves "Nestlé" from the store under nestle, page 11 included, sending nothing', async () => {
      const first = await call({ brands_tag: 'Nestlé', page: 1, page_size: 50 });
      const deep = await call({ brands_tag: 'Nestlé', page: 11, page_size: 1 });

      expect(first.structured).toMatchObject({ total: 12, source: 'off_mirror' });
      expect(deep.structured).toMatchObject({ total: 12, page: 11, source: 'off_mirror' });
      expect(deep.barcodes).toHaveLength(1);
      expect(requests).toEqual([]);
    });

    it.each([
      ['stored with an accent the fold drops, given as typed', 'café-bar'],
      ['under a key the fold leaves alone', 'Løgismose'],
      ['under the final-ς spelling a lowercase-typed name keeps, given all caps', 'ΌΛΥΜΠΟΣ'],
    ])('serves a brand the store holds %s', async (_label, brand) => {
      const { structured } = await call({ brands_tag: brand, page: 1, page_size: 50 });

      expect(structured).toMatchObject({ total: 1, source: 'off_mirror' });
      expect(requests).toEqual([]);
    });

    it('serves "kelloggs", held only through the other keys of its entry, page 11 included, sending nothing', async () => {
      const first = await call({ brands_tag: 'kelloggs', page: 1, page_size: 50 });
      const deep = await call({ brands_tag: 'kelloggs', page: 11, page_size: 1 });

      // Every spelling and synonym of the entry: the slug, the typed form, and `kellogg`.
      expect(first.structured).toMatchObject({ total: 12, source: 'off_mirror', last_page: 1 });
      expect([...first.barcodes].sort()).toEqual(
        Array.from({ length: 12 }, (_, i) => `8000000000${String(i + 1).padStart(3, '0')}`),
      );
      expect(deep.structured).toMatchObject({
        total: 12,
        page: 11,
        page_count: 1,
        last_page: 12,
        source: 'off_mirror',
        mirror_as_of: AS_OF,
      });
      expect(requests).toEqual([]);
    });

    it.each(["Kellogg's", 'KELLOGG', 'kellogg-s'])(
      'serves %j, another name of the same entry, the same 12 products',
      async (brand) => {
        const { structured } = await call({ brands_tag: brand, page: 1, page_size: 50 });

        expect(structured).toMatchObject({ total: 12, source: 'off_mirror' });
        expect(requests).toEqual([]);
      },
    );

    it('reads a brand the store holds under no key live, as given and under each key of its entry', async () => {
      const { structured } = await call({ brands_tag: '7-Up', page: 1, page_size: 2 });

      expect(structured).toMatchObject({ total: 4581, source: 'off_api' });
      expect(paths()).toEqual(['/api/v2/search']);
      expect(liveSearch()).toMatchObject({ brands_tags: SEVEN_UP_LIVE, page: '1', page_size: '2' });
    });

    it('refuses page 11 of an unheld brand after one live count read, naming its total', async () => {
      const refusal = await refusalOf({ brands_tag: '7-Up', page: 11, page_size: 1 });

      expect(refusal.data).toMatchObject({
        reason: 'page_out_of_range',
        brand: '7-Up',
        live_total: 4581,
        retryable: false,
      });
      expect(paths()).toEqual(['/api/v2/search']);
      expect(liveSearch()).toMatchObject({ brands_tags: SEVEN_UP_LIVE, page: '1', page_size: '1' });
    });

    it('sends the page-11 count read the same brands_tags the page read sends', async () => {
      await call({ brands_tag: '7-Up', page: 3, page_size: 2 });
      await refusalOf({ brands_tag: '7-Up', page: 11, page_size: 2 });

      const [pageRead, countRead] = liveSearches();
      expect(pageRead).toMatchObject({ brands_tags: SEVEN_UP_LIVE, page: '3', page_size: '2' });
      expect(countRead).toMatchObject({ brands_tags: SEVEN_UP_LIVE, page: '1', page_size: '1' });
      expect(liveSearches()).toHaveLength(2);
    });

    it('reads a brand that keys to nothing live, as its exact stored tag, with no store error', async () => {
      const ctx = createMockContext({ errors: tool.errors });

      const result = await tool.handler(
        tool.input.parse({ brands_tag: '™', page: 1, page_size: 2 }),
        ctx,
      );

      expect(result.source).toBe('off_api');
      expect(liveSearch()).toMatchObject({ brands_tags: 'xx:™!' });
      expect(
        (ctx.log as MockContextLogger).calls.filter(({ level }) => level === 'warning'),
      ).toEqual([]);
    });

    it('answers page 11 of an unheld brand empty, total 0, when the live count finds nothing', async () => {
      global.fetch = vi.fn(async (input: unknown) => {
        const url = new URL(String(input));
        requests.push(`${url.hostname}${url.pathname}`);
        return Response.json(TAG_SEARCH_EMPTY);
      }) as typeof fetch;

      const { result, structured } = await call({
        brands_tag: '7-Up',
        page: 11,
        page_size: 1,
      });

      expect(result.isError).toBeFalsy();
      expect(structured).toMatchObject({
        total: 0,
        page: 11,
        page_size: 1,
        products: [],
        source: 'off_api',
      });
      expect(paths()).toEqual(['/api/v2/search']);
    });

    it('reads a brand live, as given and under its key, when the brand check meets a store error, logging it', async () => {
      const writer = openMirrorStore(path);
      try {
        (await writer.raw()).exec('ALTER TABLE tags RENAME TO unavailable_tags');
      } finally {
        await writer.close();
      }
      const ctx = createMockContext({ errors: tool.errors });

      const result = await tool.handler(
        tool.input.parse({ brands_tag: 'Nestlé', page: 1, page_size: 2 }),
        ctx,
      );

      expect(result.source).toBe('off_api');
      expect(liveSearch()).toMatchObject({
        brands_tags: 'Nestlé|xx:nestle!|xx:nestlé!|xx:NESTLÉ!|xx:Nestle!|xx:NESTLE!',
      });
      expect(
        (ctx.log as MockContextLogger).calls.filter(({ level }) => level === 'warning'),
      ).toEqual([
        {
          level: 'warning',
          msg: 'Mirror read failed — reading Open Food Facts live instead',
          data: expect.objectContaining({ operation: 'brand check' }),
        },
      ]);
    });

    describe('before a full load has keyed every brand', () => {
      it.each<[string, { loadVersion: number; rowVersion: number } | undefined]>([
        ['no full load recorded', undefined],
        ['a load built at record version 3', { loadVersion: 3, rowVersion: 3 }],
        ['a version-3 load a reload has rewritten part-way', { loadVersion: 3, rowVersion: 4 }],
      ])(
        'reads a brand the store holds live with %s, and answers its page 11 from one live count naming the reload',
        async (_label, load) => {
          const unkeyedPath = join(dir, 'unkeyed.sqlite');
          await writeStore(unkeyedPath, BRAND_LINES, true, load);
          await serve(unkeyedPath);

          const { structured } = await call({ brands_tag: 'Nestlé', page: 1, page_size: 2 });
          const refusal = await refusalOf({ brands_tag: 'Nestlé', page: 11, page_size: 1 });

          expect(structured).toMatchObject({ total: 4581, source: 'off_api' });
          expect(liveSearches()).toEqual([
            expect.objectContaining({
              brands_tags: 'Nestlé|xx:nestle!|xx:nestlé!|xx:NESTLÉ!|xx:Nestle!|xx:NESTLE!',
              page: '1',
              page_size: '2',
            }),
            expect.objectContaining({
              brands_tags: 'Nestlé|xx:nestle!|xx:nestlé!|xx:NESTLÉ!|xx:Nestle!|xx:NESTLE!',
              page: '1',
              page_size: '1',
            }),
          ]);
          expect(refusal).toEqual({
            message:
              'A search by tag filters alone is served through page 10 only when it reads the live database, and page 11 was requested: this server\'s local copy of the export matches brands_tag "Nestlé" only once a full reload of it has keyed every brand, and that reload has not completed, so the search reads the live database, where it matches 4581 products.',
            data: {
              reason: 'page_out_of_range',
              page: 11,
              page_size: 1,
              max_page: 10,
              brand: 'Nestlé',
              live_total: 4581,
              retryable: false,
              recovery: {
                hint: "Request page 10 or lower — at page_size 1 that reaches the first 10 of the 4581 matches — or narrow the filters or change sort_by to bring the products you need forward. Once this server's local copy of the export completes the full reload that keys every brand, it serves pages past 10 of a search whose every value it confirms.",
              },
            },
          });
        },
      );

      it('serves the same store’s brand searches once a full load built at record version 4 completes', async () => {
        const keyedPath = join(dir, 'keyed.sqlite');
        await writeStore(keyedPath, BRAND_LINES, true, { loadVersion: 4, rowVersion: 4 });
        await serve(keyedPath);

        const { structured } = await call({ brands_tag: 'Nestlé', page: 11, page_size: 1 });

        expect(structured).toMatchObject({ total: 12, page: 11, source: 'off_mirror' });
        expect(requests).toEqual([]);
      });
    });
  });

  describe('row fields from the local copy (#92, #96)', () => {
    /**
     * Two Nutella pack sizes with the values and times Open Food Facts reported for them, a record
     * scoring above 1 with only a creation time, and one with an empty quantity, no score, and no
     * times. Rows are stamped record version 1.
     */
    const ROW_LINES = [
      jar(1, {
        popularity_key: 40,
        quantity: '400 g e',
        completeness: 0.9,
        created_t: 1_457_680_652,
        last_modified_t: 1_795_447_208,
      }),
      jar(2, {
        popularity_key: 30,
        quantity: '1 kg',
        completeness: 0.9,
        created_t: 1_532_452_519,
        last_modified_t: 1_794_902_892,
      }),
      jar(3, { popularity_key: 20, quantity: '300 g', completeness: 1.0875, created_t: 1 }),
      jar(4, { popularity_key: 10, quantity: '' }),
    ];

    beforeEach(async () => {
      const path = join(dir, 'store.sqlite');
      await writeStore(path, ROW_LINES, true);
      await serve(path);
    });

    /**
     * The jars' country, which the copy serves from any completed load. A brand search would read
     * live here: no full load built at record version 4 has keyed the brands of these rows.
     */
    const BY_COUNTRY = { countries_tag: 'en:france' };

    it('serves each row’s quantity and completeness from record-version-1 rows, on both surfaces', async () => {
      const { structured, text } = await call(BY_COUNTRY);
      const rows = (structured.products ?? []) as Record<string, unknown>[];

      expect(structured.source).toBe('off_mirror');
      expect(requests).toEqual([]);
      expect(rows.map((row) => [row.barcode, row.quantity, row.completeness])).toEqual([
        [code(1), '400 g e', 0.9],
        [code(2), '1 kg', 0.9],
        [code(3), '300 g', 1.0875],
        [code(4), undefined, undefined],
      ]);
      expect(Object.keys(rows[3] ?? {})).not.toContain('quantity');
      expect(Object.keys(rows[3] ?? {})).not.toContain('completeness');
      expect(text).toContain('**Quantity:** 400 g e');
      expect(text).toContain('**Quantity:** 1 kg');
      expect(text).toContain('**Data completeness:** 109% (exact 1.0875, high)');
      expect(text.match(/\*\*Data completeness:\*\*/g)).toHaveLength(3);
    });

    it('dates each row from its row’s columns, record version 1 included, on both surfaces', async () => {
      const { structured, text } = await call(BY_COUNTRY);
      const rows = (structured.products ?? []) as Record<string, unknown>[];

      expect(requests).toEqual([]);
      expect(rows.map((row) => [row.barcode, row.last_modified, row.created])).toEqual([
        [code(1), '2026-11-23T15:20:08.000Z', '2016-03-11T07:17:32.000Z'],
        [code(2), '2026-11-17T08:08:12.000Z', '2018-07-24T17:15:19.000Z'],
        [code(3), undefined, '1970-01-01T00:00:01.000Z'],
        [code(4), undefined, undefined],
      ]);
      expect(Object.keys(rows[2] ?? {})).not.toContain('last_modified');
      expect(Object.keys(rows[3] ?? {})).not.toContain('created');
      expect(text).toContain(
        '**Last modified:** 2026-11-23T15:20:08.000Z | **Created:** 2016-03-11T07:17:32.000Z',
      );
      expect(text).toContain('**Created:** 1970-01-01T00:00:01.000Z');
      expect(text.match(/\*\*Created:\*\*/g)).toHaveLength(3);
    });
  });

  describe('without a ready store', () => {
    it('refuses page 11 before any lookup when the store holds no completed sync', async () => {
      const path = join(dir, 'store.sqlite');
      await writeStore(path, LINES, false);
      await serve(path);

      expect(
        await refusalOf({ categories_tag: 'Hazelnut spreads', page: 11, page_size: 1 }),
      ).toEqual(PAGE_11_REFUSAL);
      expect(requests).toEqual([]);
    });

    it('refuses page 11 before any lookup with OFF_MIRROR_PATH unset', async () => {
      await serve(undefined);

      expect(
        await refusalOf({ categories_tag: 'Hazelnut spreads', page: 11, page_size: 1 }),
      ).toEqual(PAGE_11_REFUSAL);
      expect(requests).toEqual([]);
    });

    it('reads a tag-only search live, the brand as given and under its key, when the store holds no completed sync', async () => {
      const path = join(dir, 'store.sqlite');
      await writeStore(path, LINES, false);
      await serve(path);

      const { structured } = await call({ brands_tag: 'Nutella', page: 1, page_size: 2 });

      expect(structured.source).toBe('off_api');
      expect(paths()).toEqual(['/api/v2/search']);
      const searchUrl = new URL(String(vi.mocked(global.fetch).mock.calls[0]?.[0]));
      expect(searchUrl.searchParams.get('brands_tags')).toBe('Nutella|xx:nutella!|xx:NUTELLA!');
    });

    it('sends a brand that is its own key with typed spellings, with OFF_MIRROR_PATH unset', async () => {
      // A brand without synonyms can still occur under typed names.
      await serve(undefined);

      const { structured } = await call({ brands_tag: 'nutella', page: 1, page_size: 2 });

      expect(structured).toMatchObject({ total: 4581, source: 'off_api' });
      expect(paths()).toEqual(['/api/v2/search']);
      const searchUrl = new URL(String(vi.mocked(global.fetch).mock.calls[0]?.[0]));
      expect(`${searchUrl.origin}${searchUrl.pathname}`).toBe(
        'https://world.openfoodfacts.org/api/v2/search',
      );
      expect([...searchUrl.searchParams.keys()]).toEqual([
        'fields',
        'brands_tags',
        'page',
        'page_size',
      ]);
      expect(searchUrl.searchParams.get('brands_tags')).toBe('nutella|xx:Nutella!|xx:NUTELLA!');
      expect(searchUrl.searchParams.get('page')).toBe('1');
      expect(searchUrl.searchParams.get('page_size')).toBe('2');
    });
  });

  describe('grade filters (#85)', () => {
    /**
     * Five jars: Nutri-Score a, a, b, c, and none; Green-Score as filed for France a-plus, a, a, f,
     * and none, jar 3 showing its world grade b.
     */
    const GRADED = [
      jar(1, {
        popularity_key: 50,
        nutrition_grades_tags: ['a'],
        environmental_score_tags: ['a-plus'],
        environmental_score_grade: 'a-plus',
      }),
      jar(2, {
        popularity_key: 40,
        nutrition_grades_tags: ['a'],
        environmental_score_tags: ['a'],
        environmental_score_grade: 'a',
      }),
      jar(3, {
        popularity_key: 30,
        nutrition_grades_tags: ['b'],
        environmental_score_tags: ['a'],
        environmental_score_grade: 'b',
      }),
      jar(4, {
        popularity_key: 20,
        nutrition_grades_tags: ['c'],
        environmental_score_tags: ['f'],
        environmental_score_grade: 'f',
      }),
      jar(5, { popularity_key: 10 }),
    ];

    /** Serves a completed store of `GRADED`, its rows and full load as `load` gives them. */
    async function serveGraded(load?: { loadVersion: number; rowVersion: number }) {
      const path = join(dir, 'store.sqlite');
      await writeStore(path, GRADED, true, load);
      await serve(path);
    }

    it('serves any-of Nutri-Score from the store, its total the single grades summed, sending nothing', async () => {
      await serveGraded();

      const a = await call({ nutrition_grade: 'a', page: 1, page_size: 50 });
      const b = await call({ nutrition_grade: 'b', page: 1, page_size: 50 });
      const either = await call({ nutrition_grade: ['b', 'a'], page: 1, page_size: 50 });

      expect([a.structured.total, b.structured.total]).toEqual([2, 1]);
      expect(either.structured).toMatchObject({
        total: 3,
        total_is_lower_bound: false,
        source: 'off_mirror',
      });
      expect(either.barcodes).toEqual([1, 2, 3].map(code));
      expect(requests).toEqual([]);
    });

    it('compares France grades to live tag searches only, since HTTP 503 switches to indexed grades', async () => {
      await serveGraded({ loadVersion: 6, rowVersion: 6 });
      const { structured, text } = await call({ ecoscore_grade: 'a', query: 'Jar' });
      expect(structured.products?.[1]).toMatchObject({ ecoscore_grade: 'b' });
      expect(structured.mirror_snapshot).toContain('as a live tag-only search does');
      expect(text).toContain('as a live tag-only search does');
    });

    it('serves a Green-Score search from a store whose last full load indexed it, past the live page bound', async () => {
      await serveGraded({ loadVersion: 2, rowVersion: 2 });

      const first = await call({ ecoscore_grade: ['a-plus', 'a'], page: 1, page_size: 50 });
      const deep = await call({ ecoscore_grade: ['a-plus', 'a'], page: 11, page_size: 1 });

      expect(first.barcodes).toEqual([1, 2, 3].map(code));
      expect(first.structured.products?.[2]).toMatchObject({ ecoscore_grade: 'b' });
      expect(first.structured).toMatchObject({
        total: 3,
        source: 'off_mirror',
        mirror_as_of: AS_OF,
      });
      expect(deep.structured).toMatchObject({
        total: 3,
        page: 11,
        page_count: 0,
        last_page: 3,
        source: 'off_mirror',
      });
      expect(requests).toEqual([]);
    });

    it.each<[string, { loadVersion: number; rowVersion: number } | undefined]>([
      ['no full load recorded', undefined],
      ['a load built at record version 1', { loadVersion: 1, rowVersion: 1 }],
      ['a version-1 load a reload has rewritten part-way', { loadVersion: 1, rowVersion: 2 }],
    ])(
      'reads a Green-Score search live with %s, and refuses its page 11 naming ecoscore_grade',
      async (_label, load) => {
        await serveGraded(load);

        const { structured } = await call({ ecoscore_grade: 'a', page: 1, page_size: 2 });
        const refusal = await refusalOf({ ecoscore_grade: 'a', page: 11, page_size: 1 });

        expect(structured.source).toBe('off_api');
        expect(paths()).toEqual(['/api/v2/search']);
        const searchUrl = new URL(String(vi.mocked(global.fetch).mock.calls[0]?.[0]));
        expect(searchUrl.searchParams.get('environmental_score_tags')).toBe('a');
        expect(refusal.message).toContain(
          'serves a search carrying ecoscore_grade only once a full reload has indexed Green-Score',
        );
      },
    );

    it('serves a search without Green-Score from an older load, as before', async () => {
      await serveGraded({ loadVersion: 1, rowVersion: 1 });

      const { structured } = await call({ nutrition_grade: 'a', page: 11, page_size: 1 });

      expect(structured).toMatchObject({ total: 2, page: 11, source: 'off_mirror' });
      expect(requests).toEqual([]);
    });
  });
});
