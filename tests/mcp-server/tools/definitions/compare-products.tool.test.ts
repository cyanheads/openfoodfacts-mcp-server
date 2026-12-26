/**
 * @fileoverview Tests for off_compare_products tool.
 * @module tests/mcp-server/tools/definitions/compare-products.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  internalError,
  JsonRpcErrorCode,
  McpError,
  rateLimited,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/openfoodfacts/openfoodfacts-service.js', () => ({
  getOpenFoodFactsService: vi.fn(),
}));

import {
  offCompareProductsTool,
  settleStoredAsSold,
} from '@/mcp-server/tools/definitions/compare-products.tool.js';
import {
  getOpenFoodFactsService,
  type ProductRead,
} from '@/services/openfoodfacts/openfoodfacts-service.js';
import {
  PRODUCT_FIELD_NAMES,
  type RawNutriments,
  type RawProduct,
} from '@/services/openfoodfacts/types.js';
import { v2Capture, v35Capture } from '../../../fixtures/as-sold-captures.js';
import { ACCEPTED_BARCODES, REJECTED_BARCODES } from '../../../fixtures/barcode-cases.js';
import { PRODUCT_FOUND, PRODUCT_NOT_FOUND_404 } from '../../../fixtures/upstream-envelopes.js';

const mockGetProductFields = vi.fn();
const mockReadStoredAsSold = vi.fn();

/** A live read of `product`, as the service's product reads resolve one. */
function liveRead(product: RawProduct): ProductRead {
  return { source: 'off_api', product };
}

/** The as-of time the local export mirror cites in these tests. */
const MIRROR_AS_OF = '2026-11-01T06:25:32.000Z';

/**
 * A read of `product` the local export mirror served as of `mirrorAsOf`. Its stored sets are left
 * out: the stored-set read is stubbed, and what it selects from them is the service's to test.
 */
function mirrorRead(product: RawProduct, mirrorAsOf = MIRROR_AS_OF): ProductRead {
  return { source: 'off_mirror', mirrorAsOf, product, storedSets: undefined };
}

/** Create the contract-bearing context wired by the production handler factory. */
function createToolContext() {
  return createMockContext({ errors: offCompareProductsTool.errors });
}

/** The recovery this tool's contract declares for a reason — what a failed entry closes with. */
function declaredRecovery(reason: string): string {
  const recovery = offCompareProductsTool.errors?.find((e) => e.reason === reason)?.recovery;
  if (!recovery) throw new Error(`off_compare_products declares no reason ${reason}.`);
  return recovery;
}

/** Return the first text block produced by the tool formatter. */
function firstText(blocks: ReturnType<NonNullable<typeof offCompareProductsTool.format>>): string {
  const block = blocks[0];
  if (block?.type !== 'text') throw new Error('Expected the formatter to return text.');
  return block.text;
}

/** Concatenates every text block of a `runToolContract` result — format() output plus trailer. */
function contractText(result: { content?: { type: string; text?: string }[] }): string {
  return (result.content ?? [])
    .map((block) => (block.type === 'text' ? (block.text ?? '') : ''))
    .join('\n');
}

/**
 * The table printed under `heading`, one record per row keyed by column header, in column order.
 * Undefined when the heading is not printed, so "no such table" and "an empty one" stay distinct.
 */
function tableUnder(text: string, heading: string): Record<string, string>[] | undefined {
  const lines = text.split('\n');
  const at = lines.indexOf(heading);
  if (at === -1) return;
  const cells = (line: string): string[] =>
    line
      .slice(1, -1)
      .split(/(?<!\\)\|/)
      .map((cell) => cell.trim());
  const end = lines.findIndex((line, i) => i > at && !line.startsWith('|'));
  const [header = '', , ...rows] = lines.slice(at + 1, end === -1 ? undefined : end);
  const columns = cells(header);
  return rows.map((row) => {
    const values = cells(row);
    return Object.fromEntries(columns.map((column, i) => [column, values[i] ?? '']));
  });
}

/** The per-100 keys of 7310100605412, as sold, from the v2 product route. */
const LINGUINE = {
  product_name: 'Gluten-Free Linguine Pasta',
  nutriments: {
    'added-sugars_100g': 0,
    carbohydrates_100g: 75,
    'energy-kcal_100g': 359.5,
    'energy-kj_100g': 1524,
    energy_100g: 1524,
    fat_100g: 2.5,
    fiber_100g: 2.5,
    proteins_100g: 8,
    salt_100g: 0.03,
    'saturated-fat_100g': 1,
    sodium_100g: 0.012,
    sugars_100g: 1,
  },
};

/** The per-100 keys of 8076809545440, as sold, from the v2 product route. */
const SPAGHETTI = {
  product_name: 'Spaghetti senza glutine mais riso',
  nutriments: {
    carbohydrates_100g: 79,
    'energy-kcal_100g': 358,
    'energy-kj_100g': 1517.8,
    energy_100g: 1517.8,
    fat_100g: 1.5,
    fiber_100g: 1.1,
    proteins_100g: 6.5,
    salt_100g: 0.01,
    'saturated-fat_100g': 0.3,
    sodium_100g: 0.004,
    starch_100g: 0,
    sugars_100g: 0.5,
  },
};

/**
 * 0076808003888 (Barilla Gluten Free Spaghetti) from the v2 product route: carbohydrates-total and
 * no carbohydrates, Nutri-Score b on 1 point, Green-Score a on 78.
 */
const BARILLA = {
  product_name: 'Gluten Free Spaghetti',
  brands: 'Barilla',
  nutriscore_grade: 'b',
  nutriscore_score: 1,
  nova_group: 4,
  ecoscore_grade: 'a',
  ecoscore_score: 78,
  nutriments: {
    'carbohydrates-total_100g': 77.6027162890769,
    'energy-kcal_100g': 335.102638521014,
    fat_100g: 1.76369809747902,
    fiber_100g: 3.52739619495804,
    proteins_100g: 7.05479238991608,
    salt_100g: 0,
    'saturated-fat_100g': 0,
    sugars_100g: 0,
  },
};

/**
 * 0857183005007 (Banza Penne) from the v2 product route: carbohydrates holding the US label's total
 * (fiber 12.5 g) and no carbohydrates-total, Nutri-Score a on -8 points, no Green-Score points.
 */
const BANZA = {
  product_name: 'Banza Penne Made From Chickpeas',
  brands: 'Banza',
  nutriscore_grade: 'a',
  nutriscore_score: -8,
  nova_group: 4,
  ecoscore_grade: 'unknown',
  nutriments: {
    carbohydrates_100g: 60.7142857142857,
    'energy-kcal_100g': 339.285714285714,
    fat_100g: 5.35714285714286,
    fiber_100g: 12.5,
    proteins_100g: 19.6428571428571,
    salt_100g: 0.491071428571427,
    'saturated-fat_100g': 0,
    sugars_100g: 1.78571428571429,
  },
};

/**
 * The per-100 and per-serving keys of 7613035530799 from the v2 product route. The read carries the
 * prepared set alone: the record stores as-sold figures too, 327 kcal among them, and API v2 returns
 * one preparation state per record.
 */
const NESQUIK = {
  product_name: 'NESQUIK Moins de Sucres',
  brands: 'Société des Produits Nestlé S.A.',
  nutriments: {
    calcium_prepared_100g: 0.12,
    calcium_prepared_serving: 0.252,
    carbohydrates_prepared_100g: 7.6,
    carbohydrates_prepared_serving: 16,
    'energy-kcal_prepared_100g': 68,
    'energy-kcal_prepared_serving': 143,
    'energy-kj_prepared_100g': 287,
    'energy-kj_prepared_serving': 603,
    energy_prepared_100g: 287,
    energy_prepared_serving: 603,
    fat_prepared_100g: 1.9,
    fat_prepared_serving: 3.99,
    fiber_prepared_100g: 1.9,
    fiber_prepared_serving: 3.99,
    proteins_prepared_100g: 3.8,
    proteins_prepared_serving: 7.98,
    salt_prepared_100g: 0.12,
    salt_prepared_serving: 0.252,
    'saturated-fat_prepared_100g': 1.1,
    'saturated-fat_prepared_serving': 2.31,
    sodium_prepared_100g: 0.048,
    sodium_prepared_serving: 0.101,
    sugars_prepared_100g: 6.3,
    sugars_prepared_serving: 13.2,
  },
};

/** What the stored sets of 7613035530799 yield for its as-sold fields (#73), as stored in order. */
const NESQUIK_STORED = {
  status: 'read',
  nutriments: {
    alcohol_100g: 0,
    'energy-kcal_100g': 327,
    'energy-kj_100g': 1370,
    fat_100g: 5.4,
    'saturated-fat_100g': 2.2,
    energy_100g: 1370,
  },
};

/** The NESQUIK row's label, as every table and note prints it. */
const NESQUIK_LABEL = 'NESQUIK Moins de Sucres (Société des Produits Nestlé S.A.)';

/** The opening line of the list of rows whose stored set went unread (#73). */
const UNREAD_HEADING =
  '**Stored set unread** — these rows show only the prepared figures their read returned, and their records can still hold as-sold ones:';

/** Wrap a JSON body + status in a minimal Response-like mock, as a real fetch would resolve. */
function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/**
 * Serve the tool from the real service, so a test can run checks that live in its fetch path —
 * the module-wide stub above bypasses them. Pair it with a stubbed global fetch.
 */
async function useRealService(rateLimitProduct = 100): Promise<void> {
  const { OpenFoodFactsService } = await vi.importActual<
    typeof import('@/services/openfoodfacts/openfoodfacts-service.js')
  >('@/services/openfoodfacts/openfoodfacts-service.js');
  vi.mocked(getOpenFoodFactsService).mockReturnValue(
    new OpenFoodFactsService({
      baseUrl: 'https://world.openfoodfacts.org',
      rateLimitProduct,
      rateLimitSearch: 100,
      rateLimitTextSearch: 100,
      rateLimitTaxonomy: 100,
      clampLimits: true,
    }),
  );
}

describe('off_compare_products', () => {
  const globalFetch = global.fetch;
  let ctx: ReturnType<typeof createToolContext>;

  beforeEach(() => {
    mockGetProductFields.mockReset();
    mockReadStoredAsSold.mockReset();
    // A row whose read holds only prepared figures gets a stored-set read (#73). A test with such a
    // row names the outcome; anywhere else the follow-up must not run, so it fails the call loudly.
    mockReadStoredAsSold.mockRejectedValue(new Error('Unexpected stored as-sold read'));
    vi.mocked(getOpenFoodFactsService).mockReturnValue({
      getProductFields: mockGetProductFields,
      readStoredAsSold: mockReadStoredAsSold,
    } as never);
    ctx = createToolContext();
  });

  afterEach(() => {
    global.fetch = globalFetch;
    // A test that freezes the clock must not hand the frozen clock to the next one.
    vi.useRealTimers();
  });

  it('returns comparison rows for two found products', async () => {
    mockGetProductFields
      .mockResolvedValueOnce(
        liveRead({
          product_name: 'Nutella',
          brands: 'Ferrero',
          nutriscore_grade: 'e',
          nova_group: 4,
          ecoscore_grade: 'c',
          completeness: 0.85,
          nutriments: { 'energy-kcal_100g': 539, fat_100g: 30.9, sugars_100g: 56.3 },
        }),
      )
      .mockResolvedValueOnce(
        liveRead({
          product_name: 'Peanut Butter',
          brands: 'Skippy',
          nutriscore_grade: 'c',
          nova_group: 3,
          ecoscore_grade: 'b',
          completeness: 0.72,
          nutriments: { 'energy-kcal_100g': 580, fat_100g: 50, sugars_100g: 8 },
        }),
      );

    const result = await offCompareProductsTool.handler(
      { barcodes: ['3017620422003', '7622210100146'] },
      ctx,
    );

    expect(result.succeeded).toBe(2);
    expect(result.not_found).toHaveLength(0);
    expect(result.products).toHaveLength(2);

    const nutella = result.products[0];
    expect(nutella?.product_name).toBe('Nutella');
    expect(nutella?.nutriscore_grade).toBe('e');
    expect(nutella?.ecoscore_grade).toBe('c');
    expect(nutella?.completeness).toBe(0.85);
    expect(nutella?.energy_kcal_100g).toBe(539);
  });

  it('marks missing barcodes as not_found without throwing', async () => {
    mockGetProductFields
      .mockResolvedValueOnce(
        liveRead({
          product_name: 'Nutella',
          nutriscore_grade: 'e',
          ecoscore_grade: 'c',
          completeness: 0.85,
          nutriments: { 'energy-kcal_100g': 539 },
        }),
      )
      .mockResolvedValueOnce(null); // not found

    const result = await offCompareProductsTool.handler(
      { barcodes: ['3017620422003', '0000000000000'] },
      ctx,
    );

    expect(result.succeeded).toBe(1);
    expect(result.not_found).toContain('0000000000000');
    expect(result.products.find((p) => p.barcode === '0000000000000')?.found).toBe(false);
  });

  it('handles sparse upstream payload per product', async () => {
    // Product with no nutriments or scores
    mockGetProductFields
      .mockResolvedValueOnce(liveRead({ product_name: 'Sparse A' }))
      .mockResolvedValueOnce(liveRead({ product_name: 'Sparse B', nutriscore_grade: 'b' }));

    const result = await offCompareProductsTool.handler(
      { barcodes: ['1111111111111', '2222222222222'] },
      ctx,
    );

    expect(result.succeeded).toBe(2);
    expect(result.products[0]?.nutriscore_grade).toBeUndefined();
    expect(result.products[1]?.nutriscore_grade).toBe('b');
  });

  it('formats comparison table with nutriscore, ecoscore, and completeness columns', () => {
    const output = {
      products: [
        {
          barcode: '3017620422003',
          product_name: 'Nutella',
          brands: 'Ferrero',
          found: true,
          nutriscore_grade: 'e',
          nova_group: 4,
          ecoscore_grade: 'c',
          completeness: 0.85,
          energy_kcal_100g: 539,
          fat_100g: 30.9,
          sugars_100g: 56.3,
        },
        {
          barcode: '7622210100146',
          product_name: 'Peanut Butter',
          found: true,
          nutriscore_grade: 'c',
          ecoscore_grade: 'b',
          completeness: 0.72,
          energy_kcal_100g: 580,
        },
      ],
      succeeded: 2,
      not_found: [],
    };
    const blocks = offCompareProductsTool.format!(output);
    expect(blocks.some((b) => b.type === 'text')).toBe(true);
    const text = firstText(blocks);
    expect(text).toContain('Nutella');
    expect(text).toContain('Peanut Butter');
    // nutriscore_grade values (not uppercased)
    expect(text).toContain('e');
    expect(text).toContain('c');
    // ecoscore_grade values
    expect(text).toContain('b');
    // completeness column present
    expect(text).toContain('85%');
    // nutrition values
    expect(text).toContain('539');
  });

  it('renders the exact completeness scalar alongside the rounded percentage', () => {
    // #9 regression: the table rendered only Math.round(completeness * 100), so 0.7875 and 0.79
    // both read as "79%" while structuredContent carried the exact value. Re-calling returns the
    // same rounded string, so a text-only client had no path to the scalar.
    const output = {
      products: [
        { barcode: '3017620422003', product_name: 'Nutella', found: true, completeness: 0.7875 },
      ],
      succeeded: 1,
      not_found: [],
    };
    const text = firstText(offCompareProductsTool.format!(output));

    expect(text).toContain('79%');
    expect(text).toContain('0.7875');
  });

  it('reads a completeness sent as a numeric string as the score, on both surfaces (#92)', async () => {
    mockGetProductFields
      .mockResolvedValueOnce(liveRead({ product_name: 'String score', completeness: '0.65' }))
      .mockResolvedValueOnce(liveRead({ product_name: 'Number score', completeness: 0.72 }));

    const result = await runToolContract(offCompareProductsTool, {
      barcodes: ['5053990161669', '7622210100146'],
    });

    const { products } = result.structuredContent as { products: { completeness?: number }[] };
    expect(products.map(({ completeness }) => completeness)).toEqual([0.65, 0.72]);
    expect(contractText(result)).toContain('| 65% (0.65) |');
  });

  it('formats result with not_found barcodes listed', () => {
    const output = {
      products: [
        { barcode: '0000000000000', found: false },
        { barcode: '1111111111111', found: false },
      ],
      succeeded: 0,
      not_found: ['0000000000000', '1111111111111'],
    };
    const blocks = offCompareProductsTool.format!(output);
    const text = firstText(blocks);
    expect(text).toContain('0000000000000');
    expect(text.toLowerCase()).toContain('not found');
  });

  // ── mixed found + not-found barcodes ──────────────────────────────────────

  it('correctly separates found and not_found in a mixed batch', async () => {
    // Design: "When 3 of 5 barcodes resolve and 2 are not found, the caller gets a comparison
    // table for the 3 found products plus a not_found list."
    mockGetProductFields
      .mockResolvedValueOnce(
        liveRead({ product_name: 'Product A', nutriscore_grade: 'a', nutriments: {} }),
      )
      .mockResolvedValueOnce(null) // not found
      .mockResolvedValueOnce(
        liveRead({ product_name: 'Product C', nutriscore_grade: 'c', nutriments: {} }),
      )
      .mockResolvedValueOnce(null) // not found
      .mockResolvedValueOnce(
        liveRead({ product_name: 'Product E', nutriscore_grade: 'b', nutriments: {} }),
      );

    const result = await offCompareProductsTool.handler(
      {
        barcodes: [
          '1111111111111',
          '2222222222222',
          '3333333333333',
          '4444444444444',
          '5555555555555',
        ],
      },
      ctx,
    );

    expect(result.succeeded).toBe(3);
    expect(result.not_found).toHaveLength(2);
    expect(result.not_found).toContain('2222222222222');
    expect(result.not_found).toContain('4444444444444');
    expect(result.products).toHaveLength(5); // all rows present, found or not

    // Products preserve input order
    expect(result.products[0]?.product_name).toBe('Product A');
    expect(result.products[0]?.found).toBe(true);
    expect(result.products[1]?.found).toBe(false);
    expect(result.products[2]?.product_name).toBe('Product C');
    expect(result.products[3]?.found).toBe(false);
    expect(result.products[4]?.product_name).toBe('Product E');
  });

  it('not_found barcodes in the output have found=false and no nutrition fields', async () => {
    // Design: comparison rows for not-found products have {barcode, found: false} — no fabricated
    // nutrition zeros or undefined scores.
    mockGetProductFields
      .mockResolvedValueOnce(
        liveRead({
          product_name: 'Found Product',
          nutriscore_grade: 'b',
          nutriments: { 'energy-kcal_100g': 300 },
        }),
      )
      .mockResolvedValueOnce(null);

    const result = await offCompareProductsTool.handler(
      { barcodes: ['1111111111111', '9999999999999'] },
      ctx,
    );

    const notFoundRow = result.products.find((p) => p.barcode === '9999999999999');
    expect(notFoundRow?.found).toBe(false);
    expect(notFoundRow?.product_name).toBeUndefined();
    expect(notFoundRow?.nutriscore_grade).toBeUndefined();
    expect(notFoundRow?.energy_kcal_100g).toBeUndefined();
    expect(notFoundRow?.fat_100g).toBeUndefined();
  });

  // ── rejected fetches are failures, never not_found (GH issue #11) ─────────

  it('reports a rejected fetch in failed and keeps the rows that resolved', async () => {
    // Only a resolved null means "no contributor record". A rejection means the barcode was never
    // checked, so it must not enter not_found — and the barcode that did resolve must survive.
    mockGetProductFields
      .mockResolvedValueOnce(liveRead({ product_name: 'Good Product', nutriments: {} }))
      .mockRejectedValueOnce(
        serviceUnavailable('Open Food Facts is unavailable (HTTP 503).', {
          reason: 'upstream_error',
        }),
      );

    const result = await offCompareProductsTool.handler(
      { barcodes: ['1111111111111', '2222222222222'] },
      ctx,
    );

    expect(result.succeeded).toBe(1);
    expect(result.products[0]?.product_name).toBe('Good Product');
    expect(result.not_found).toHaveLength(0);
    // The service raises only the reason; the hint is this tool's own declared recovery for it.
    expect(result.failed).toEqual([
      {
        barcode: '2222222222222',
        reason: 'upstream_error',
        error: `Open Food Facts is unavailable (HTTP 503). ${declaredRecovery('upstream_error')}`,
      },
    ]);
  });

  it('separates the recovery hint from a message that does not end in punctuation', async () => {
    // The upstream's own explanation is appended raw and rarely ends in a period; without a
    // separator the hint runs on from it as a single sentence.
    mockGetProductFields
      .mockResolvedValueOnce(liveRead({ product_name: 'Good Product', nutriments: {} }))
      .mockRejectedValueOnce(
        internalError('Open Food Facts refused the request (HTTP 400): page too deep', {
          reason: 'upstream_rejected',
        }),
      );

    const result = await offCompareProductsTool.handler(
      { barcodes: ['1111111111111', '2222222222222'] },
      ctx,
    );

    expect(result.failed?.[0]?.error).toBe(
      `Open Food Facts refused the request (HTTP 400): page too deep. ${declaredRecovery('upstream_rejected')}`,
    );
  });

  it('lists a barcode the real service saw refused with a hint that blames no barcode (#102)', async () => {
    await useRealService();
    global.fetch = vi.fn(async (input: unknown) =>
      String(input).includes('/api/v2/product/3017620422003.json')
        ? jsonResponse(PRODUCT_FOUND)
        : jsonResponse({ detail: 'fields must name <= 50 fields' }, 400),
    );

    const result = await runToolContract(offCompareProductsTool, {
      barcodes: ['3017620422003', '7622210100146'],
    });

    const declared = offCompareProductsTool.errors?.find((e) => e.reason === 'upstream_rejected');
    expect(declared).toMatchObject({ code: JsonRpcErrorCode.InternalError, retryable: false });
    expect(declared?.recovery).not.toMatch(/digit|correct/i);
    expect((result.structuredContent as { failed: unknown }).failed).toEqual([
      {
        barcode: '7622210100146',
        reason: 'upstream_rejected',
        error: `Open Food Facts refused the request (HTTP 400): fields must name <= 50 fields. ${declaredRecovery('upstream_rejected')}`,
      },
    ]);
    expect(contractText(result)).toContain('- 7622210100146 (upstream_rejected): ');
    // One request per barcode: the refusal was not retried.
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps a rate-limited barcode out of not_found and out of the comparison rows', async () => {
    // The local limiter refuses the second barcode outright. The already-fetched row is kept.
    mockGetProductFields
      .mockResolvedValueOnce(liveRead({ product_name: 'Good Product', nutriments: {} }))
      .mockRejectedValueOnce(
        rateLimited('openfoodfacts-mcp-server declined this product request.', {
          reason: 'rate_limited',
          retryAfter: 47,
        }),
      );

    const result = await offCompareProductsTool.handler(
      { barcodes: ['1111111111111', '2222222222222'] },
      ctx,
    );

    expect(result.succeeded).toBe(1);
    expect(result.not_found).toHaveLength(0);
    expect(result.failed?.[0]?.reason).toBe('rate_limited');
    // #76: the wait the failure carries rides the entry.
    expect(result.failed?.[0]?.retryAfter).toBe(47);
    expect(result.products.map((p) => p.barcode)).toEqual(['1111111111111']);
  });

  // ── #76: a rate-limited barcode names its wait on both surfaces ───────────

  describe('the wait on a rate-limited barcode (#76)', () => {
    const BARCODES = ['3017620422003', '7622210100146'];

    /** Answers every product read with HTTP 429, carrying `retryAfter` when one is given. */
    function answer429(retryAfter?: string): void {
      global.fetch = vi.fn(async () => {
        const response = jsonResponse({ status: 0, status_verbose: 'rate limited' }, 429);
        if (retryAfter !== undefined) response.headers.set('retry-after', retryAfter);
        return response;
      });
    }

    /** Runs a compare to settlement with the retry backoff collapsed onto fake timers. */
    async function compareOnFakeTimers(barcodes: string[]) {
      vi.useFakeTimers();
      try {
        const pending = runToolContract(offCompareProductsTool, { barcodes });
        await vi.runAllTimersAsync();
        return await pending;
      } finally {
        vi.useRealTimers();
      }
    }

    it("carries Open Food Facts' Retry-After on every failed entry and closes on the wait", async () => {
      await useRealService();
      answer429('60');

      const result = await compareOnFakeTimers(BARCODES);

      const { failed } = result.structuredContent as {
        failed: { barcode: string; reason: string; retryAfter?: number }[];
      };
      expect(
        failed.map(({ barcode, reason, retryAfter }) => [barcode, reason, retryAfter]),
      ).toEqual([
        ['3017620422003', 'rate_limited', 60],
        ['7622210100146', 'rate_limited', 60],
      ]);
      const text = contractText(result);
      expect(text).toContain('- 3017620422003 (rate_limited, retry after 60 s): ');
      expect(text).toContain('- 7622210100146 (rate_limited, retry after 60 s): ');
      expect(text).toContain(
        'No barcode could be checked — every fetch failed, so nothing was learned about these products. Retry them after 60 s.',
      );
      expect(text).not.toContain('once Open Food Facts is answering again');
    });

    it('closes an all-rate-limited batch on the longest of its waits', () => {
      const text = firstText(
        offCompareProductsTool.format!({
          products: [],
          succeeded: 0,
          not_found: [],
          failed: [
            {
              barcode: '3017620422003',
              reason: 'rate_limited',
              error: 'Slow down.',
              retryAfter: 12,
            },
            {
              barcode: '7622210100146',
              reason: 'rate_limited',
              error: 'Slow down.',
              retryAfter: 47,
            },
            { barcode: '5449000000996', reason: 'rate_limited', error: 'Slow down.' },
          ],
        }),
      );

      expect(text).toContain('Retry them after 47 s.');
      expect(text).toContain('- 5449000000996 (rate_limited): ');
    });

    it('keeps the outage closing line for a mixed batch, naming the wait only on its entry', () => {
      const text = firstText(
        offCompareProductsTool.format!({
          products: [],
          succeeded: 0,
          not_found: [],
          failed: [
            {
              barcode: '3017620422003',
              reason: 'rate_limited',
              error: 'Slow down.',
              retryAfter: 60,
            },
            { barcode: '7622210100146', reason: 'upstream_error', error: 'Down.' },
          ],
        }),
      );

      expect(text).toContain('- 3017620422003 (rate_limited, retry after 60 s): ');
      expect(text).toContain('Retry them once Open Food Facts is answering again.');
    });

    it('adds no retryAfter, and no wait, for a 429 without Retry-After', async () => {
      await useRealService();
      answer429();

      const result = await compareOnFakeTimers(BARCODES);

      const { failed } = result.structuredContent as { failed: Record<string, unknown>[] };
      expect(failed).toHaveLength(2);
      for (const entry of failed) expect(entry).not.toHaveProperty('retryAfter');
      const text = contractText(result);
      expect(text).toContain('- 3017620422003 (rate_limited): ');
      expect(text).toContain('Retry them once Open Food Facts is answering again.');
    });

    it("carries the wait this server's own product budget names for each barcode it refused", async () => {
      await useRealService(15);
      global.fetch = vi.fn(async () => jsonResponse({ status: 1, product: { product_name: 'x' } }));
      // Frozen, so the budget's wait is its whole 60 s window.
      vi.useFakeTimers({ toFake: ['Date'] });
      const batch = (from: number) => Array.from({ length: 10 }, (_, i) => String(from + i));
      await runToolContract(offCompareProductsTool, { barcodes: batch(3017620422000) });

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: batch(3017620423000),
      });

      const { failed } = result.structuredContent as {
        failed: { reason: string; error: string; retryAfter?: number }[];
      };
      expect(failed).toHaveLength(5);
      for (const entry of failed) {
        expect(entry.reason).toBe('rate_limited');
        expect(entry.retryAfter).toBe(60);
        expect(entry.error).toContain(`A slot frees in about ${entry.retryAfter}s.`);
      }
      expect(global.fetch).toHaveBeenCalledTimes(15);
    });

    it('rounds a wait that falls between whole seconds up to the next one, on both paths', async () => {
      // 600 ms into the budget's window, the oldest slot frees in 59.4 s: rounding it to the
      // nearest second (59) or down would have the caller retry before the slot frees.
      await useRealService(15);
      global.fetch = vi.fn(async () => jsonResponse({ status: 1, product: { product_name: 'x' } }));
      vi.useFakeTimers({ toFake: ['Date'], now: 0 });
      const batch = (from: number) => Array.from({ length: 10 }, (_, i) => String(from + i));
      await runToolContract(offCompareProductsTool, { barcodes: batch(3017620422000) });
      vi.setSystemTime(600);

      const budget = await runToolContract(offCompareProductsTool, {
        barcodes: batch(3017620423000),
      });

      const budgetFailed = (budget.structuredContent as { failed: { retryAfter?: number }[] })
        .failed;
      expect(budgetFailed.map(({ retryAfter }) => retryAfter)).toEqual([60, 60, 60, 60, 60]);
      expect(contractText(budget)).toContain('(rate_limited, retry after 60 s): ');
      expect(contractText(budget)).toContain('A slot frees in about 60s.');

      // An HTTP-date Retry-After 59.4 s ahead, past the retry ceiling, so each read fails at once.
      await useRealService();
      vi.setSystemTime(Date.parse('2026-11-01T00:00:00.600Z'));
      answer429('Sun, 01 Nov 2026 00:01:00 GMT');

      const upstream = await runToolContract(offCompareProductsTool, { barcodes: BARCODES });

      const upstreamFailed = (upstream.structuredContent as { failed: { retryAfter?: number }[] })
        .failed;
      expect(upstreamFailed.map(({ retryAfter }) => retryAfter)).toEqual([60, 60]);
      expect(contractText(upstream)).toContain('Retry them after 60 s.');
    });
  });

  it('describes a plain rejection without a contract reason as an upstream failure', async () => {
    mockGetProductFields
      .mockResolvedValueOnce(liveRead({ product_name: 'Good Product', nutriments: {} }))
      .mockRejectedValueOnce(new Error('Network timeout'));

    const result = await offCompareProductsTool.handler(
      { barcodes: ['1111111111111', '2222222222222'] },
      ctx,
    );

    expect(result.succeeded).toBe(1);
    expect(result.not_found).toHaveLength(0);
    expect(result.failed).toEqual([
      {
        barcode: '2222222222222',
        reason: 'upstream_error',
        error: `Network timeout. ${declaredRecovery('upstream_error')}`,
      },
    ]);
  });

  it('lists a malformed product envelope in failed, never in not_found (#54)', async () => {
    // The malformed-envelope check lives in the service's fetch path.
    await useRealService();
    const responses: Record<string, Response> = {
      '1000': jsonResponse({}),
      '1001': jsonResponse({ status: 1, status_verbose: 'product found' }),
      '3017620422003': jsonResponse(PRODUCT_FOUND),
      '2961836540127': jsonResponse(PRODUCT_NOT_FOUND_404, 404),
    };
    global.fetch = vi.fn(async (input: unknown) => {
      const barcode = /\/api\/v2\/product\/(\d+)\.json/.exec(String(input))?.[1] ?? '';
      const response = responses[barcode];
      if (!response) throw new Error(`Unrouted request: ${String(input)}`);
      return response;
    });

    vi.useFakeTimers();
    try {
      const pending = runToolContract(offCompareProductsTool, {
        barcodes: ['1000', '1001', '3017620422003', '2961836540127'],
      });
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result.isError).toBeFalsy();
      const output = result.structuredContent as {
        products: { barcode: string; found: boolean }[];
        not_found: string[];
        failed?: { barcode: string; reason: string; error: string }[];
      };
      expect(output.not_found).toEqual(['2961836540127']);
      expect(output.failed?.map((f) => [f.barcode, f.reason])).toEqual([
        ['1000', 'upstream_error'],
        ['1001', 'upstream_error'],
      ]);
      expect(output.failed?.[0]?.error).toContain('malformed');
      expect(output.products.map((p) => [p.barcode, p.found])).toEqual([
        ['3017620422003', true],
        ['2961836540127', false],
      ]);
      const text = contractText(result);
      expect(text).toContain('**Not found:** 2961836540127');
      expect(text).toMatch(/Fetch failed[\s\S]*1000[\s\S]*1001/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('omits failed entirely when every fetch completes', async () => {
    mockGetProductFields
      .mockResolvedValueOnce(liveRead({ product_name: 'Found', nutriments: {} }))
      .mockResolvedValueOnce(null);

    const result = await offCompareProductsTool.handler(
      { barcodes: ['1111111111111', '2222222222222'] },
      ctx,
    );

    expect(result.failed).toBeUndefined();
    expect(result.not_found).toEqual(['2222222222222']);
  });

  it('renders failed barcodes distinctly from not_found', () => {
    const blocks = offCompareProductsTool.format!({
      products: [
        { barcode: '1111111111111', product_name: 'Found', found: true },
        { barcode: '2222222222222', found: false },
      ],
      succeeded: 1,
      not_found: ['2222222222222'],
      failed: [
        { barcode: '3333333333333', reason: 'upstream_error', error: 'Open Food Facts is down.' },
      ],
    });
    const text = firstText(blocks);

    expect(text).toContain('not yet entered in Open Food Facts');
    expect(text).toContain('not checked, not confirmed missing');
    expect(text).toContain('3333333333333 (upstream_error)');
    // The header counts every barcode attempted, including the ones that failed.
    expect(text).toContain('(1/3 found)');
  });

  // ── #29: a zero-found batch reads off its settlement categories ───────────

  it('says no barcode was checked when every fetch failed', () => {
    // #29: the zero-found branch appended "No products found. Try off_get_product on individual
    // barcodes to verify." after saying the barcodes were not checked — three settlements
    // collapsed into one line that fits none of them.
    const text = firstText(
      offCompareProductsTool.format!({
        products: [],
        succeeded: 0,
        not_found: [],
        failed: [
          {
            barcode: '3017620422003',
            reason: 'upstream_error',
            error: 'Open Food Facts is unavailable. (failed after 4 attempts).',
          },
          {
            barcode: '7622210100146',
            reason: 'upstream_error',
            error: 'Open Food Facts is unavailable. (failed after 4 attempts).',
          },
        ],
      }),
    );

    expect(text).not.toContain('No products found');
    expect(text).not.toContain('off_get_product');
    expect(text).toContain('No barcode could be checked');
    // Retryable reasons — the recovery says to retry, and never that the products are missing.
    expect(text).toContain('Retry');
    expect(text).not.toMatch(/not yet entered|no contributor record/);
  });

  it('does not tell the caller to retry a batch Open Food Facts refused outright', () => {
    // upstream_rejected is declared non-retryable — the request as formed is refused again.
    const text = firstText(
      offCompareProductsTool.format!({
        products: [],
        succeeded: 0,
        not_found: [],
        failed: [
          { barcode: '3017620422003', reason: 'upstream_rejected', error: 'Refused (HTTP 400).' },
          { barcode: '7622210100146', reason: 'upstream_rejected', error: 'Refused (HTTP 400).' },
        ],
      }),
    );

    expect(text).not.toContain('No products found');
    expect(text).not.toMatch(/\bRetry\b/i);
    expect(text).toContain('No barcode could be checked');
    // The barcodes passed this server's checks; the refusal names none of them (#102).
    expect(text).not.toMatch(/digit/i);
  });

  it('states the absence of a contributor record when every barcode is not_found', () => {
    const text = firstText(
      offCompareProductsTool.format!({
        products: [
          { barcode: '00000000000001', found: false },
          { barcode: '00000000000002', found: false },
        ],
        succeeded: 0,
        not_found: ['00000000000001', '00000000000002'],
      }),
    );

    expect(text).not.toContain('No products found');
    expect(text).toContain('no contributor record');
    // Nothing may imply a fetch failed — Open Food Facts answered for every barcode.
    expect(text).not.toMatch(/could not be checked|not checked|failed/i);
  });

  it('states both settlements separately when a zero-found batch mixes them', () => {
    const text = firstText(
      offCompareProductsTool.format!({
        products: [{ barcode: '00000000000001', found: false }],
        succeeded: 0,
        not_found: ['00000000000001'],
        failed: [{ barcode: '3017620422003', reason: 'upstream_timeout', error: 'Timed out.' }],
      }),
    );

    expect(text).not.toContain('No products found');
    expect(text).toContain('no contributor record');
    expect(text).toContain('could not be checked');
  });

  it('leaves a batch with at least one found row unchanged', () => {
    const text = firstText(
      offCompareProductsTool.format!({
        products: [
          {
            barcode: '3017620422003',
            product_name: 'Nutella',
            found: true,
            nutriscore_grade: 'e',
            completeness: 0.4,
            energy_kcal_100g: 539,
          },
          { barcode: '00000000000001', found: false },
        ],
        succeeded: 1,
        not_found: ['00000000000001'],
        failed: [{ barcode: '7622210100146', reason: 'upstream_error', error: 'Down.' }],
      }),
    );

    expect(text).toContain('### Scores');
    expect(text).toContain('### Nutrition per 100 g / 100 ml');
    expect(text).toContain('Low completeness (< 50%)');
    expect(text).toContain('**Not found:** 00000000000001');
    expect(text).toContain('not checked, not confirmed missing');
    expect(text).not.toContain('No barcode could be checked');
  });

  // ── #27: table cells cannot add columns or end their row ──────────────────

  it('keeps a row whose values carry pipes and newlines inside its own columns', () => {
    const output = {
      products: [
        {
          barcode: '12345678',
          product_name: 'A | B',
          brands: 'C | D',
          found: true,
          nutriscore_grade: 'e|x',
          energy_kcal_100g: 539,
        },
        {
          barcode: '87654321',
          product_name: 'Line\nBreak',
          found: true,
          energy_kcal_100g: 100,
        },
      ],
      succeeded: 2,
      not_found: [],
    };
    const lines = firstText(offCompareProductsTool.format!(output)).split('\n');
    const pipes = (line: string): number => (line.match(/(?<!\\)\|/g) ?? []).length;

    const scoresHeader = lines.findIndex((line) => line.startsWith('| Product | Barcode |'));
    for (const row of lines.slice(scoresHeader, scoresHeader + 4)) {
      expect(pipes(row)).toBe(pipes(lines[scoresHeader] as string));
    }

    const nutritionHeader = lines.findIndex((line) => line.startsWith('| Product | Energy'));
    for (const row of lines.slice(nutritionHeader, nutritionHeader + 4)) {
      expect(pipes(row)).toBe(pipes(lines[nutritionHeader] as string));
    }

    // structuredContent keeps the raw values.
    expect(output.products[0]?.product_name).toBe('A | B');
    expect(output.products[1]?.product_name).toBe('Line\nBreak');
  });

  it('escapes the failed bullet and the low-completeness line', () => {
    const text = firstText(
      offCompareProductsTool.format!({
        products: [
          {
            barcode: '12345678',
            product_name: '*Low*',
            found: true,
            completeness: 0.2,
            energy_kcal_100g: 1,
          },
        ],
        succeeded: 1,
        not_found: [],
        failed: [{ barcode: '87654321', reason: 'upstream_rejected', error: 'Refused: <b>no</b>' }],
      }),
    );

    expect(text).toContain('Refused: \\<b>no\\</b>');
    expect(text).toContain('Low completeness (< 50%): \\*Low\\*');
  });

  it('adds no backslashes to ordinary rows', () => {
    const text = firstText(
      offCompareProductsTool.format!({
        products: [
          {
            barcode: '3017620422003',
            product_name: 'Nutella',
            brands: 'Ferrero',
            found: true,
            nutriscore_grade: 'e',
            energy_kcal_100g: 539,
          },
        ],
        succeeded: 1,
        not_found: [],
      }),
    );

    expect(text).not.toContain('\\');
  });

  // ── sparsity: missing nutrition fields ≠ zero ────────────────────────────

  it('preserves null nutrition fields without fabricating zeros for found products', async () => {
    // Design: "Missing nutrition data for any product is preserved as absent — comparisons are
    // not imputed."
    mockGetProductFields
      .mockResolvedValueOnce(
        liveRead({
          product_name: 'No Nutrition',
          nutriscore_grade: 'c',
          // nutriments omitted — contributor hasn't entered them
        }),
      )
      .mockResolvedValueOnce(
        liveRead({
          product_name: 'Has Nutrition',
          nutriscore_grade: 'a',
          nutriments: { 'energy-kcal_100g': 50, proteins_100g: 5 },
        }),
      );

    const result = await offCompareProductsTool.handler(
      { barcodes: ['1111111111111', '2222222222222'] },
      ctx,
    );

    const noNutrition = result.products[0];
    expect(noNutrition?.found).toBe(true);
    expect(noNutrition?.energy_kcal_100g).toBeUndefined();
    expect(noNutrition?.fat_100g).toBeUndefined();
    expect(noNutrition?.proteins_100g).toBeUndefined();

    const hasNutrition = result.products[1];
    expect(hasNutrition?.energy_kcal_100g).toBe(50);
    expect(hasNutrition?.proteins_100g).toBe(5);
  });

  it('formats mixed found/not-found comparison with "N/A" for absent nutrition', () => {
    // format() must render "N/A" for absent nutrition values, not "undefined" or zero
    const output = {
      products: [
        {
          barcode: '1111111111111',
          product_name: 'Found, No Nutrition',
          found: true,
          nutriscore_grade: 'c',
          // all nutrition fields absent
        },
        {
          barcode: '2222222222222',
          found: false,
        },
      ],
      succeeded: 1,
      not_found: ['2222222222222'],
    };
    const blocks = offCompareProductsTool.format!(output);
    const text = firstText(blocks);
    expect(text).toContain('N/A'); // absent nutrition rendered as N/A
    expect(text).not.toContain('undefined');
    expect(text).toContain('2222222222222'); // not_found barcode surfaced
  });

  it('describes the full Nutri-Score and Green-Score vocabularies (#43)', () => {
    // Upstream sends "unknown" and "not-applicable" for both grades, and the Green-Score runs
    // a-plus through f — all passed through as-is, so the descriptions have to name them.
    const row = offCompareProductsTool.output.shape.products.element.shape;
    for (const term of ['"unknown"', '"not-applicable"']) {
      expect(row.nutriscore_grade.description).toContain(term);
    }
    for (const term of ['"a-plus"', '"f"', '"unknown"', '"not-applicable"']) {
      expect(row.ecoscore_grade.description).toContain(term);
    }
  });

  // ── #46: barcodes Open Food Facts serves are accepted ─────────────────────

  describe('barcode input (#46)', () => {
    it.each(ACCEPTED_BARCODES)('accepts %s in a batch', (barcode) => {
      expect(
        offCompareProductsTool.input.safeParse({ barcodes: [barcode, '3017620422003'] }).success,
      ).toBe(true);
    });

    it.each(REJECTED_BARCODES)('rejects a batch carrying %j', (barcode) => {
      expect(
        offCompareProductsTool.input.safeParse({ barcodes: [barcode, '3017620422003'] }).success,
      ).toBe(false);
    });

    it('fetches a 7-digit barcode beside an EAN-13, in input order', async () => {
      mockGetProductFields
        .mockResolvedValueOnce(liveRead({ product_name: 'Short-code product' }))
        .mockResolvedValueOnce(liveRead({ product_name: 'Nutella' }));

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['6035215', '3017620422003'],
      });

      expect(result.isError).toBeFalsy();
      expect(mockGetProductFields.mock.calls.map((call) => call[0])).toEqual([
        '6035215',
        '3017620422003',
      ]);
      expect(
        (result.structuredContent as { products: { barcode: string }[] }).products.map(
          (row) => row.barcode,
        ),
      ).toEqual(['6035215', '3017620422003']);
    });

    it('describes every barcode field by the range Open Food Facts accepts', () => {
      const barcodes = offCompareProductsTool.input.shape.barcodes;
      const output = offCompareProductsTool.output.shape;
      const descriptions = [
        barcodes.element.description,
        output.products.element.shape.barcode.description,
        output.not_found.element.description,
        output.failed.unwrap().element.shape.barcode.description,
        output.unprocessed.unwrap().element.description,
      ];
      expect(barcodes.element.description).toContain('4–40 digits');
      for (const description of descriptions) {
        expect(description).not.toMatch(/EAN-13 or UPC|8–14/);
        // Each barcode returned is the digits compared, which a spaced input is not (#127).
        expect(description).toMatch(/digits/);
        expect(description).not.toMatch(/as provided/);
      }
    });

    // ── #127: a barcode typed as printed, or pasted with invisible characters ──

    it('compares two spellings of one barcode as one row from one read (#127)', async () => {
      mockGetProductFields.mockResolvedValue(liveRead({ product_name: 'Found', nutriments: {} }));

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['3 017620 422003', '3017620422003', '\u200e7622210449283\n', '0 30000 01040 2'],
      });

      expect(result.isError).toBeFalsy();
      const digits = ['3017620422003', '7622210449283', '030000010402'];
      expect(mockGetProductFields.mock.calls.map(([barcode]) => barcode)).toEqual(digits);
      const { products } = result.structuredContent as { products: { barcode: string }[] };
      expect(result.structuredContent).not.toHaveProperty('aliases');
      expect(contractText(result)).not.toContain('Barcode aliases');
      expect(products.map((row) => row.barcode)).toEqual(digits);
      expect(tableUnder(contractText(result), '### Scores')?.map((row) => row.Barcode)).toEqual(
        digits,
      );
    });

    it('names the digits of spaced barcodes in not_found, failed, and unprocessed (#127)', async () => {
      // 11 distinct EAN-13s, each with the spacing printed under its bars.
      const digits = Array.from({ length: 11 }, (_, i) => String(3_000_000_000_001 + i));
      const printed = digits.map((d) => `${d[0]} ${d.slice(1, 7)} ${d.slice(7)}`);
      mockGetProductFields
        .mockRejectedValueOnce(serviceUnavailable('Open Food Facts is unavailable.'))
        .mockResolvedValueOnce(null)
        .mockResolvedValue(liveRead({ product_name: 'Found', nutriments: {} }));

      const result = await runToolContract(offCompareProductsTool, { barcodes: printed });

      expect(result.structuredContent).toMatchObject({
        failed: [{ barcode: digits[0] }],
        not_found: [digits[1]],
        unprocessed: [digits[10]],
      });
      const text = contractText(result);
      expect(text).toContain(`- ${digits[0]} (upstream_error): `);
      expect(text).toContain(`**Not found:** ${digits[1]} (`);
      expect(text).toContain(`**Not compared (over the 10-barcode cap):** ${digits[10]} — `);
    });

    it('refuses a batch whose one string holds two barcodes, fetching none of it (#127)', async () => {
      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['3017620422003', '7622210449283 5449000000996'],
      });

      expect(result.isError).toBe(true);
      expect(contractText(result)).toContain(
        'Barcode must be digits only, 4–40 digits long after any leading zeros.',
      );
      expect(mockGetProductFields).not.toHaveBeenCalled();
    });

    it('advertises each barcode as a digits-only string with its pattern, byte for byte (#127)', () => {
      const { properties } = z.toJSONSchema(offCompareProductsTool.input, { io: 'input' });
      expect(JSON.stringify(properties)).toBe(
        String.raw`{"barcodes":{"minItems":2,"maxItems":100,"type":"array","items":{"type":"string","pattern":"^0*[1-9]\\d{3,39}$","description":"Product barcode, digits only: 4–40 digits after any leading zeros."},"description":"Barcodes in input order; two identical barcodes yield one row. Leading-zero variants share the first spelling (see aliases), except codes starting with 01 followed by at least 14 digits, which Open Food Facts may read as GS1. One call fetches at most 10 distinct barcodes: up to 100 are accepted, and those past the 10th distinct one are returned in unprocessed. Example: [\"3017620422003\", \"7622210449283\"]."}}`,
      );
    });
  });

  describe('barcode identity (#128)', () => {
    it('lists a heavily padded first spelling only once in the aliases for 100 inputs', async () => {
      const barcode = `${'0'.repeat(80_000)}1212`;
      const spellings = Array.from({ length: 99 }, (_, i) => `${'0'.repeat(i)}1212`);
      mockGetProductFields.mockResolvedValue(null);
      const result = await runToolContract(offCompareProductsTool, {
        barcodes: [barcode, ...spellings],
      });

      expect(mockGetProductFields).toHaveBeenCalledTimes(1);
      const { aliases } = offCompareProductsTool.output.parse(result.structuredContent);
      expect(aliases?.length).toBe(1);
      expect(aliases).toEqual([{ barcode, spellings }]);
      const text = contractText(result);
      expect(text).toContain(`- ${barcode} → ${spellings.join(', ')}`);
      expect(text.split(barcode)).toHaveLength(3); // Not found, then the alias group.
    });

    it.each([
      ['030000010402', '0030000010402'],
      ['0030000010402', '030000010402'],
      ['1212', '00001212'],
      ['6035215', '06035215'],
      ['3017620422003', '03017620422003'],
      ['13017620422000', '013017620422000'],
      ['356470016977305', '0356470016977305'],
      ['103017620422003', '00103017620422003'],
      ['5458913599654733609159', '05458913599654733609159'],
      ['1'.repeat(40), `000${'1'.repeat(40)}`],
    ])('reads %s once and maps %s to it', async (barcode, alias) => {
      mockGetProductFields.mockResolvedValue(liveRead({ product_name: 'Found' }));
      const result = await runToolContract(offCompareProductsTool, { barcodes: [barcode, alias] });

      expect(mockGetProductFields.mock.calls.map(([code]) => code)).toEqual([barcode]);
      expect(result.structuredContent).toMatchObject({
        succeeded: 1,
        products: [{ barcode, found: true }],
        aliases: [{ barcode, spellings: [alias] }],
      });
      const text = contractText(result);
      expect(text).toContain(`${barcode} → ${alias}`);
      expect(tableUnder(text, '### Scores')?.map((row) => row.Barcode)).toEqual([barcode]);
    });

    it('reports every distinct alias even with no found rows and inputs beyond the cap', async () => {
      const codes = [
        '030000010402',
        '6035215',
        '3001',
        '3002',
        '3003',
        '3004',
        '3005',
        '3006',
        '3007',
        '3008',
        '3017620422003',
      ];
      mockGetProductFields
        .mockRejectedValueOnce(serviceUnavailable('Unavailable'))
        .mockResolvedValue(null);
      const result = await runToolContract(offCompareProductsTool, {
        barcodes: [
          '0 30000 01040 2',
          '0030000010402',
          ...codes,
          '06035215',
          '0030000010402',
          '\u200e0 3017620 422003',
          '30000010402',
        ],
      });

      expect(mockGetProductFields.mock.calls.map(([code]) => code)).toEqual(codes.slice(0, 10));
      expect(result.structuredContent).toMatchObject({
        succeeded: 0,
        failed: [{ barcode: '030000010402', reason: 'upstream_error' }],
        not_found: codes.slice(1, 10),
        unprocessed: ['3017620422003'],
        aliases: [
          { barcode: '030000010402', spellings: ['0030000010402', '30000010402'] },
          { barcode: '6035215', spellings: ['06035215'] },
          { barcode: '3017620422003', spellings: ['03017620422003'] },
        ],
      });
      const text = contractText(result);
      expect(text).toContain('## Product Comparison (0/10 found)');
      expect(text).toContain(
        '- 030000010402 → 0030000010402, 30000010402\n- 6035215 → 06035215\n- 3017620422003 → 03017620422003',
      );
    });

    it('keeps GS1 candidates separate from the digits after their leading zero', async () => {
      mockGetProductFields.mockResolvedValue(null);
      const codes = [
        '0103017620422003',
        '103017620422003',
        '010301762042200310',
        '10301762042200310',
      ];
      const result = await runToolContract(offCompareProductsTool, {
        barcodes: [...codes, ...codes],
      });

      expect(mockGetProductFields.mock.calls.map(([code]) => code)).toEqual(codes);
      expect(result.structuredContent).toMatchObject({ not_found: codes });
      expect(result.structuredContent).not.toHaveProperty('aliases');
      expect(contractText(result)).toContain(`**Not found:** ${codes.join(', ')}`);
      expect(contractText(result)).not.toContain('Barcode aliases');
    });
  });

  // ── #57: barcodes past the 10th distinct one are listed, not fetched ─────

  describe('batches above the 10-barcode cap (#57)', () => {
    /** `count` distinct 13-digit barcodes, in order. */
    function barcodes(count: number): string[] {
      return Array.from({ length: count }, (_, i) => String(3_000_000_000_001 + i));
    }

    type CompareOutput = {
      products: { barcode: string; found: boolean }[];
      succeeded: number;
      not_found: string[];
      failed?: { barcode: string }[];
      unprocessed?: string[];
    };

    it('accepts up to 100 barcodes and rejects 101 before any fetch', async () => {
      expect(offCompareProductsTool.input.safeParse({ barcodes: barcodes(100) }).success).toBe(
        true,
      );
      const result = await runToolContract(offCompareProductsTool, { barcodes: barcodes(101) });
      expect(result.isError).toBe(true);
      expect(mockGetProductFields).not.toHaveBeenCalled();
    });

    it('fetches the first 10 of 11 barcodes and lists the 11th as unprocessed on both surfaces', async () => {
      mockGetProductFields.mockResolvedValue(liveRead({ product_name: 'Found', nutriments: {} }));
      const input = barcodes(11);

      const result = await runToolContract(offCompareProductsTool, { barcodes: input });

      expect(result.isError).toBeFalsy();
      expect(mockGetProductFields.mock.calls.map((call) => call[0])).toEqual(input.slice(0, 10));
      const output = result.structuredContent as CompareOutput;
      expect(output.unprocessed).toEqual([input[10]]);
      expect(output.products).toHaveLength(10);
      expect(output.succeeded).toBe(10);
      const text = contractText(result);
      expect(text).toContain('## Product Comparison (10/10 found)');
      expect(text).toContain(
        `**Not compared (over the 10-barcode cap):** ${input[10]} — look it up with off_get_product, or compare it with barcodes from this call in another off_compare_products call.`,
      );
    });

    it('names a follow-up compare call when several barcodes go unprocessed', () => {
      const text = firstText(
        offCompareProductsTool.format!({
          products: [{ barcode: '1111111111111', product_name: 'Found', found: true }],
          succeeded: 1,
          not_found: [],
          unprocessed: ['3000000000011', '3000000000012'],
        }),
      );

      expect(text).toContain(
        '**Not compared (over the 10-barcode cap):** 3000000000011, 3000000000012 — compare them in another off_compare_products call, up to 10 barcodes at a time.',
      );
    });

    it('adds no unprocessed key for a batch of exactly 10', async () => {
      mockGetProductFields.mockResolvedValue(liveRead({ product_name: 'Found', nutriments: {} }));

      const result = await runToolContract(offCompareProductsTool, { barcodes: barcodes(10) });

      expect(mockGetProductFields).toHaveBeenCalledTimes(10);
      expect(result.structuredContent).not.toHaveProperty('unprocessed');
      expect(contractText(result)).not.toContain('Not compared');
    });

    it('fetches a repeated barcode once, in one row, as the description says', async () => {
      mockGetProductFields.mockResolvedValue(liveRead({ product_name: 'Found', nutriments: {} }));
      const [a, b] = barcodes(2) as [string, string];

      const result = await runToolContract(offCompareProductsTool, { barcodes: [a, b, a] });

      expect(mockGetProductFields.mock.calls.map((call) => call[0])).toEqual([a, b]);
      const output = result.structuredContent as CompareOutput;
      expect(output.products.map((p) => p.barcode)).toEqual([a, b]);
      expect(output).not.toHaveProperty('unprocessed');
      expect(contractText(result)).toContain('## Product Comparison (2/2 found)');
      expect(offCompareProductsTool.description).toContain('two identical barcodes yield one row');
      expect(offCompareProductsTool.input.shape.barcodes.description).toContain(
        'two identical barcodes yield one row',
      );
    });

    it('keeps every distinct barcode in exactly one bucket when a repeat and the cap meet', async () => {
      // 12 entries, 11 distinct: the repeat takes no second slot, so the 10 fetched are the first
      // 10 distinct and only the 11th distinct barcode is left over.
      const distinct = barcodes(11);
      const input = [distinct[0], distinct[1], distinct[0], ...distinct.slice(2)] as string[];
      mockGetProductFields
        .mockRejectedValueOnce(serviceUnavailable('Open Food Facts is unavailable.'))
        .mockResolvedValueOnce(null)
        .mockResolvedValue(liveRead({ product_name: 'Found', nutriments: {} }));

      const result = await runToolContract(offCompareProductsTool, { barcodes: input });

      expect(mockGetProductFields.mock.calls.map((call) => call[0])).toEqual(distinct.slice(0, 10));
      const output = result.structuredContent as CompareOutput;
      expect(output.failed?.map((f) => f.barcode)).toEqual([distinct[0]]);
      expect(output.not_found).toEqual([distinct[1]]);
      expect(output.unprocessed).toEqual([distinct[10]]);
      expect(
        output.products.length + (output.failed?.length ?? 0) + (output.unprocessed?.length ?? 0),
      ).toBe(distinct.length);
      const buckets = [
        ...output.products.map((p) => p.barcode),
        ...(output.failed ?? []).map((f) => f.barcode),
        ...(output.unprocessed ?? []),
      ];
      expect(new Set(buckets).size).toBe(buckets.length);
      // The header counts the 10 compared — 8 found, 1 not found, 1 failed — never the unprocessed.
      expect(contractText(result)).toContain('## Product Comparison (8/10 found)');
    });

    it('spends no product-budget request on unprocessed barcodes', async () => {
      // A product budget of exactly 10 per minute: an 11th fetch would be refused by the local
      // limiter and land in failed.
      await useRealService(10);
      global.fetch = vi.fn(async () => jsonResponse(PRODUCT_FOUND));
      const input = barcodes(12);

      const result = await runToolContract(offCompareProductsTool, { barcodes: input });

      expect(global.fetch).toHaveBeenCalledTimes(10);
      const output = result.structuredContent as CompareOutput;
      expect(output.failed).toBeUndefined();
      expect(output.succeeded).toBe(10);
      expect(output.unprocessed).toEqual(input.slice(10));
    });

    it('scopes the zero-found summary to the barcodes compared', () => {
      const text = firstText(
        offCompareProductsTool.format!({
          products: [
            { barcode: '00000000000001', found: false },
            { barcode: '00000000000002', found: false },
          ],
          succeeded: 0,
          not_found: ['00000000000001', '00000000000002'],
          unprocessed: ['00000000000003'],
        }),
      );

      expect(text).toContain('## Product Comparison (0/2 found)');
      expect(text).toContain('answered for every barcode compared');
      expect(text).toContain('Not compared (over the 10-barcode cap)');
    });

    it('says what happens above the cap in the barcodes description', () => {
      expect(offCompareProductsTool.input.shape.barcodes.description).toMatch(
        /up to 100[^.]*unprocessed/,
      );
    });
  });

  // ── #51: per-100 figures are per 100 g, or per 100 ml for liquids ─────────

  describe('per-100 basis (#51)', () => {
    const BASIS = 'per 100 g, or per 100 ml for liquids';

    it('states the basis once, on the tool, each row, and its prepared object (#108)', () => {
      const products = offCompareProductsTool.output.shape.products;
      const row = products.element.shape;
      expect(offCompareProductsTool.description).toContain(BASIS);
      expect(offCompareProductsTool.description).not.toMatch(/kcal\/100 ?g/);
      expect(products.element.description).toContain(BASIS);
      expect(row.prepared.description).toContain(BASIS);
      for (const key of [
        'energy_kcal_100g',
        'fat_100g',
        'saturated_fat_100g',
        'carbohydrates_100g',
        'sugars_100g',
        'salt_100g',
        'sodium_100g',
        'proteins_100g',
        'fiber_100g',
      ] as const) {
        expect(row[key].description, key).not.toMatch(/per 100/);
      }
    });

    it('puts a drink and a solid under one per 100 g / 100 ml table, values unchanged', async () => {
      mockGetProductFields
        .mockResolvedValueOnce(
          liveRead({
            product_name: 'Coca-Cola Zero Sugar',
            brands: 'Coca-Cola',
            nutriments: { 'energy-kcal_100g': 0, salt_100g: 0.0246 },
          }),
        )
        .mockResolvedValueOnce(
          liveRead({
            product_name: 'Old Fashioned Oats',
            brands: 'Quaker',
            nutriments: { 'energy-kcal_100g': 375, salt_100g: 0 },
          }),
        );

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['0049000042566', '0030000010402'],
      });

      const rows = (result.structuredContent as { products: Record<string, unknown>[] }).products;
      expect(rows[0]).toEqual({
        barcode: '0049000042566',
        product_name: 'Coca-Cola Zero Sugar',
        brands: 'Coca-Cola',
        found: true,
        energy_kcal_100g: 0,
        salt_100g: 0.0246,
        source: 'off_api',
      });
      const text = contractText(result);
      expect(text).toContain('### Nutrition per 100 g / 100 ml');
      expect(text).not.toMatch(/per 100g/);
    });
  });

  // ── #56: every text row label carries the brand ───────────────────────────

  describe('row labels (#56)', () => {
    /** The table row whose first cell is `label`. */
    function rowsStartingWith(lines: string[], label: string): string[] {
      return lines.filter((line) => line.startsWith(`| ${label} |`));
    }

    it('labels a brand-only row "Barcode N (Brand)" in both tables and the note', async () => {
      // 0945666605636 as Open Food Facts returns it: a brand, no product name, low completeness.
      mockGetProductFields
        .mockResolvedValueOnce(liveRead({ brands: 'Nutella', completeness: 0.2 }))
        .mockResolvedValueOnce(
          liveRead({
            product_name: 'Old Fashioned Oats',
            brands: 'Quaker',
            completeness: 0.9,
            nutriments: { 'energy-kcal_100g': 375 },
          }),
        );

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['0945666605636', '0030000010402'],
      });

      // structuredContent is unchanged: the brand rides in brands, and no name is invented.
      const rows = (result.structuredContent as { products: Record<string, unknown>[] }).products;
      expect(rows[0]).toEqual({
        barcode: '0945666605636',
        brands: 'Nutella',
        found: true,
        completeness: 0.2,
        source: 'off_api',
      });
      const lines = contractText(result).split('\n');
      expect(rowsStartingWith(lines, 'Barcode 0945666605636 (Nutella)')).toHaveLength(2);
      expect(rowsStartingWith(lines, 'Old Fashioned Oats (Quaker)')).toHaveLength(2);
      expect(lines).toContain(
        '*Low completeness (< 50%): Barcode 0945666605636 (Nutella) — many fields may be missing.*',
      );
    });

    it('tells apart two rows that share a name but not a brand', () => {
      const lines = firstText(
        offCompareProductsTool.format!({
          products: [
            { barcode: '2003', product_name: 'Cola', brands: 'Brand A', found: true },
            { barcode: '2004', product_name: 'Cola', brands: 'Brand B', found: true },
          ],
          succeeded: 2,
          not_found: [],
        }),
      ).split('\n');

      const nutritionHeader = lines.findIndex((line) => line.startsWith('| Product | Energy'));
      const nutritionRows = lines.slice(nutritionHeader + 2, nutritionHeader + 4);
      expect(nutritionRows[0]).toMatch(/^\| Cola \(Brand A\) \|/);
      expect(nutritionRows[1]).toMatch(/^\| Cola \(Brand B\) \|/);
    });

    it('labels a row with neither name nor brand "Barcode N" everywhere', () => {
      const text = firstText(
        offCompareProductsTool.format!({
          products: [
            { barcode: '12345678', found: true, completeness: 0.1 },
            { barcode: '87654321', product_name: 'Named', found: true },
          ],
          succeeded: 2,
          not_found: [],
        }),
      );
      const lines = text.split('\n');

      expect(rowsStartingWith(lines, 'Barcode 12345678')).toHaveLength(2);
      expect(rowsStartingWith(lines, 'Named')).toHaveLength(2);
      expect(text).toContain('Low completeness (< 50%): Barcode 12345678 — many fields');
      expect(text).not.toContain('Barcode 12345678 (');
    });

    // Escaped backslash-first, a pipe after backslashes keeps an odd run ahead of it and stays
    // escaped; escaped pipe-first, the backslash escapes would pair off and leave a bare delimiter.
    it.each([
      ['a pipe or a newline', 'Acme | Co\nBrands', 'Acme \\| Co Brands', 'Acme \\| Co Brands'],
      [
        'a backslash before a pipe and one at its end',
        'Acme \\| Co\\',
        'Acme \\\\\\| Co\\\\',
        'Acme \\\\\\| Co\\\\',
      ],
    ])(
      'keeps a brand carrying %s inside its cell and on the note line',
      (_label, brands, cell, note) => {
        const output = {
          products: [
            { barcode: '12345678', brands, found: true, completeness: 0.1, energy_kcal_100g: 1 },
            { barcode: '87654321', product_name: 'Plain', found: true, energy_kcal_100g: 2 },
          ],
          succeeded: 2,
          not_found: [],
        };
        const lines = firstText(offCompareProductsTool.format!(output)).split('\n');
        /** Cell delimiters: pipes behind an even run of backslashes, none included. */
        const delimiters = (line: string): number =>
          (line.match(/(?<!\\)(?:\\\\)*\|/g) ?? []).length;

        for (const header of ['| Product | Barcode |', '| Product | Energy']) {
          const at = lines.findIndex((line) => line.startsWith(header));
          for (const row of lines.slice(at, at + 4)) {
            expect(delimiters(row)).toBe(delimiters(lines[at] as string));
          }
        }
        expect(rowsStartingWith(lines, `Barcode 12345678 (${cell})`)).toHaveLength(2);
        expect(lines).toContain(
          `*Low completeness (< 50%): Barcode 12345678 (${note}) — many fields may be missing.*`,
        );
        expect(output.products[0]?.brands).toBe(brands);
      },
    );
  });

  // ── the nutrition columns: one figure, one header, nothing derived ────────

  describe('nutrition columns', () => {
    const TABLE = '### Nutrition per 100 g / 100 ml';

    it('keeps every figure under its own header, and N/A where one is absent', () => {
      const text = firstText(
        offCompareProductsTool.format!({
          products: [
            {
              barcode: '12345678',
              product_name: 'Full',
              found: true,
              energy_kcal_100g: 1,
              fat_100g: 2,
              saturated_fat_100g: 3,
              sugars_100g: 4,
              salt_100g: 5,
              sodium_100g: 8,
              proteins_100g: 6,
              fiber_100g: 7,
            },
            { barcode: '87654321', product_name: 'Sparse', found: true, sugars_100g: 0 },
          ],
          succeeded: 2,
          not_found: [],
        }),
      );

      expect(tableUnder(text, TABLE)).toMatchObject([
        {
          Product: 'Full',
          'Energy (kcal)': '1',
          'Fat (g)': '2',
          'Sat. Fat (g)': '3',
          'Sugars (g)': '4',
          'Salt (g)': '5',
          'Sodium (g)': '8',
          'Protein (g)': '6',
          'Fiber (g)': '7',
        },
        {
          Product: 'Sparse',
          'Energy (kcal)': 'N/A',
          'Fat (g)': 'N/A',
          'Sat. Fat (g)': 'N/A',
          'Sugars (g)': '0',
          'Salt (g)': 'N/A',
          'Sodium (g)': 'N/A',
          'Protein (g)': 'N/A',
          'Fiber (g)': 'N/A',
        },
      ]);
    });

    it('leaves a non-numeric upstream figure absent rather than coercing it', async () => {
      mockGetProductFields.mockResolvedValue(
        liveRead({
          product_name: 'Strings',
          nutriments: { 'energy-kcal_100g': 10, fat_100g: '3.2', sugars_100g: '' },
        }),
      );

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['12345678', '87654321'],
      });

      const rows = (result.structuredContent as { products: Record<string, unknown>[] }).products;
      expect(rows[0]).toEqual({
        barcode: '12345678',
        product_name: 'Strings',
        found: true,
        energy_kcal_100g: 10,
        source: 'off_api',
      });
    });

    it('closes a batch with no prepared figures on the crowd-sourced footer', () => {
      const text = firstText(
        offCompareProductsTool.format!({
          products: [{ barcode: '12345678', found: true, energy_kcal_100g: 1 }],
          succeeded: 1,
          not_found: [],
        }),
      );

      expect(text.split('\n').at(-1)).toBe(
        '*Data: Open Food Facts (ODbL 1.0) — crowd-sourced. "N/A" = not yet entered.*',
      );
    });

    // ── #71: total carbohydrates ────────────────────────────────────────────

    it('carries both live carbohydrate figures on both surfaces, one fetch each (#71)', async () => {
      mockGetProductFields
        .mockResolvedValueOnce(liveRead(LINGUINE))
        .mockResolvedValueOnce(liveRead(SPAGHETTI));

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['7310100605412', '8076809545440'],
      });

      const rows = (result.structuredContent as { products: Record<string, unknown>[] }).products;
      expect(rows.map((row) => row.carbohydrates_100g)).toEqual([75, 79]);
      expect(rows.map((row) => row.sugars_100g)).toEqual([1, 0.5]);
      const table = tableUnder(contractText(result), TABLE);
      expect(table?.map((row) => row['Carbohydrates (g)'])).toEqual(['75', '79']);
      expect(mockGetProductFields).toHaveBeenCalledTimes(2);
    });

    it('prints Carbohydrates, then Total Carbs incl. Fiber, between Sat. Fat and Sugars (#71, #90)', () => {
      const text = firstText(
        offCompareProductsTool.format!({
          products: [{ barcode: '12345678', found: true, carbohydrates_100g: 75 }],
          succeeded: 1,
          not_found: [],
        }),
      );

      expect(Object.keys(tableUnder(text, TABLE)?.[0] ?? {})).toEqual([
        'Product',
        'Energy (kcal)',
        'Fat (g)',
        'Sat. Fat (g)',
        'Carbohydrates (g)',
        'Total Carbs incl. Fiber (g)',
        'Sugars (g)',
        'Salt (g)',
        'Sodium (g)',
        'Protein (g)',
        'Fiber (g)',
      ]);
    });

    it('never derives carbohydrates: no key leaves the field absent and the text N/A (#71)', async () => {
      mockGetProductFields.mockResolvedValue(
        liveRead({
          product_name: 'Sugars only',
          nutriments: { sugars_100g: 12, fiber_100g: 3 },
        }),
      );

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['12345678', '87654321'],
      });

      const rows = (result.structuredContent as { products: Record<string, unknown>[] }).products;
      expect(rows[0]).not.toHaveProperty('carbohydrates_100g');
      const table = tableUnder(contractText(result), TABLE);
      expect(table?.[0]?.['Carbohydrates (g)']).toBe('N/A');
    });

    it('leaves a non-numeric carbohydrate figure absent, like the other columns (#71)', async () => {
      mockGetProductFields
        .mockResolvedValueOnce(
          liveRead({
            product_name: 'String carbs',
            nutriments: { carbohydrates_100g: '75', sugars_100g: 1 },
          }),
        )
        .mockResolvedValueOnce(liveRead(LINGUINE));

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['12345678', '7310100605412'],
      });

      const rows = (result.structuredContent as { products: Record<string, unknown>[] }).products;
      expect(rows[0]).not.toHaveProperty('carbohydrates_100g');
      expect(rows[0]?.sugars_100g).toBe(1);
      expect(rows[1]?.carbohydrates_100g).toBe(75);
    });

    it('never fills as-sold carbohydrates from a prepared figure (#71)', async () => {
      mockGetProductFields
        .mockResolvedValueOnce(liveRead(NESQUIK))
        .mockResolvedValueOnce(liveRead(SPAGHETTI));
      // The record's stored as-sold set is read, and it holds no carbohydrate figure (#73).
      mockReadStoredAsSold.mockResolvedValue(NESQUIK_STORED);

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['7613035530799', '8076809545440'],
      });

      const rows = (result.structuredContent as { products: Record<string, unknown>[] }).products;
      expect(rows[0]?.energy_kcal_100g).toBe(327);
      expect(rows[0]).not.toHaveProperty('carbohydrates_100g');
      expect(rows[1]?.carbohydrates_100g).toBe(79);
    });

    it('names every compared nutrient in the tool description (#71, #90, #117)', () => {
      expect(offCompareProductsTool.description).toContain(
        'energy (kcal), fat, saturated fat, carbohydrates, total carbohydrates including fiber, sugars, salt, sodium, protein, and fiber',
      );
    });

    // ── #90: carbohydrates-total is its own nutrient and column ─────────────

    it('carries carbohydrates-total in its own field and column, never merged with carbohydrates (#90)', async () => {
      mockGetProductFields
        .mockResolvedValueOnce(liveRead(BARILLA))
        .mockResolvedValueOnce(liveRead(BANZA));

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['0076808003888', '0857183005007'],
      });

      const rows = (result.structuredContent as { products: Record<string, unknown>[] }).products;
      expect(rows[0]?.carbohydrates_total_100g).toBe(77.6027162890769);
      expect(rows[0]).not.toHaveProperty('carbohydrates_100g');
      expect(rows[1]?.carbohydrates_100g).toBe(60.7142857142857);
      expect(rows[1]).not.toHaveProperty('carbohydrates_total_100g');
      const table = tableUnder(contractText(result), TABLE);
      expect(
        table?.map((row) => [row['Carbohydrates (g)'], row['Total Carbs incl. Fiber (g)']]),
      ).toEqual([
        ['N/A', '77.6027162890769'],
        ['60.7142857142857', 'N/A'],
      ]);
    });

    it('reads a prepared total into prepared.carbohydrates_total_100g alone (#90)', async () => {
      mockGetProductFields
        .mockResolvedValueOnce(
          liveRead({
            product_name: 'Mix',
            nutriments: { carbohydrates_100g: 10, 'carbohydrates-total_prepared_100g': 12 },
          }),
        )
        .mockResolvedValueOnce(liveRead(LINGUINE));

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['12345678', '7310100605412'],
      });

      const rows = (result.structuredContent as { products: Record<string, unknown>[] }).products;
      expect(rows[0]?.prepared).toEqual({ carbohydrates_total_100g: 12 });
      expect(rows[0]).not.toHaveProperty('carbohydrates_total_100g');
      const prepared = tableUnder(
        contractText(result),
        '### Nutrition per 100 g / 100 ml, as prepared',
      );
      expect(prepared?.[0]?.['Total Carbs incl. Fiber (g)']).toBe('12');
    });

    it('fills the column from a stored as-sold set holding carbohydrates-total (#90)', async () => {
      mockGetProductFields
        .mockResolvedValueOnce(liveRead(NESQUIK))
        .mockResolvedValueOnce(liveRead(SPAGHETTI));
      mockReadStoredAsSold.mockResolvedValue({
        status: 'read',
        nutriments: { ...NESQUIK_STORED.nutriments, 'carbohydrates-total_100g': 70.1 },
      });

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['7613035530799', '8076809545440'],
      });

      const rows = (result.structuredContent as { products: Record<string, unknown>[] }).products;
      expect(rows[0]?.carbohydrates_total_100g).toBe(70.1);
      expect(rows[0]).not.toHaveProperty('carbohydrates_100g');
      const table = tableUnder(contractText(result), TABLE);
      expect(table?.[0]?.['Total Carbs incl. Fiber (g)']).toBe('70.1');
    });

    it('describes carbohydrates without calling it the total, on both figure sets (#90)', () => {
      const row = offCompareProductsTool.output.shape.products.element.shape;
      const prepared = row.prepared.unwrap().shape;
      for (const figures of [row, prepared]) {
        expect(figures.carbohydrates_100g.description).not.toMatch(/total carbohydrates/i);
        expect(figures.carbohydrates_total_100g.description).toMatch(/including fiber/);
      }
      // The note is stated once, on the as-sold column the prepared object shares (#108).
      expect(row.carbohydrates_100g.description).toContain('carbohydrates_total_100g');
    });

    // ── #117: sodium is its own column, never converted to or from salt ─────

    it('carries a sodium figure its salt disagrees with, under its own field and column (#117)', async () => {
      // 0009800800049 live: 0.25 g sodium beside 1.127 g salt, which converts to 0.451 g sodium.
      mockGetProductFields
        .mockResolvedValueOnce(
          liveRead({
            product_name: 'Hazelnut Spread + Breadsticks',
            nutriments: {
              'energy-kcal_100g': 500,
              salt_100g: 1.12730769230769,
              sodium_100g: 0.25,
              sodium_serving: 0.13,
              sodium_unit: 'g',
              sodium_value: 0.25,
            },
          }),
        )
        .mockResolvedValueOnce(
          liveRead({
            product_name: 'Nutella',
            nutriments: { salt_100g: 0.107, sodium_100g: 0.0428, sodium_modifier: '~' },
          }),
        );

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['0009800800049', '3017620422003'],
      });

      expect(result.isError).toBeFalsy();
      const rows = (result.structuredContent as { products: Record<string, unknown>[] }).products;
      expect(rows).toMatchObject([
        { salt_100g: 1.12730769230769, sodium_100g: 0.25 },
        { salt_100g: 0.107, sodium_100g: 0.0428, modifiers: { sodium: '~' } },
      ]);
      expect(rows[0]).not.toHaveProperty('modifiers');
      const table = tableUnder(contractText(result), TABLE);
      expect(table?.map((row) => [row['Salt (g)'], row['Sodium (g)']])).toEqual([
        ['1.12730769230769', '0.25'],
        ['0.107', '\\~0.0428'],
      ]);
      expect(mockGetProductFields).toHaveBeenCalledTimes(2);
    });

    it.each<[string, RawNutriments, number | undefined, number | undefined]>([
      ['salt alone', { salt_100g: 1 }, 1, undefined],
      ['sodium alone', { sodium_100g: 0.4 }, undefined, 0.4],
      // A legacy record: the entered value and unit sit beside the per-100 figure, always in grams.
      [
        'sodium entered as 164 mg',
        { sodium: 0.164, sodium_100g: 0.164, sodium_unit: 'mg', sodium_value: 164 },
        undefined,
        0.164,
      ],
      ['a reported zero', { salt_100g: 0, sodium_100g: 0 }, 0, 0],
      [
        'sodium under no per-100 key',
        { salt_100g: 1, sodium: 0.4, sodium_serving: 0.4, sodium_unit: 'mg', sodium_value: 400 },
        1,
        undefined,
      ],
      ['sodium as a string', { salt_100g: 1, sodium_100g: '0.4' }, 1, undefined],
      [
        'sodium marked "-", v2’s 0 for a missing value',
        { salt_100g: 1, sodium_100g: 0, sodium_modifier: '-' },
        1,
        undefined,
      ],
    ])(
      'reads %s as recorded, deriving neither from the other (#117)',
      async (_label, nutriments, salt, sodium) => {
        mockGetProductFields
          .mockResolvedValueOnce(liveRead({ product_name: 'Broth', nutriments }))
          .mockResolvedValueOnce(liveRead(SPAGHETTI));

        const result = await runToolContract(offCompareProductsTool, {
          barcodes: ['12345678', '8076809545440'],
        });

        const [row = {}] = (result.structuredContent as { products: Record<string, unknown>[] })
          .products;
        expect([row.salt_100g, row.sodium_100g]).toEqual([salt, sodium]);
        expect('sodium_100g' in row).toBe(sodium !== undefined);
        const text = contractText(result);
        const cells = tableUnder(text, TABLE)?.[0];
        expect([cells?.['Salt (g)'], cells?.['Sodium (g)']]).toEqual([
          String(salt ?? 'N/A'),
          String(sodium ?? 'N/A'),
        ]);
        // Absent is unknown, as the footer reads every N/A, never a zero.
        expect(text.split('\n').at(-1)).toContain('"N/A" = not yet entered');
      },
    );

    it('says on the as-sold field that sodium is not converted from salt (#117)', () => {
      const row = offCompareProductsTool.output.shape.products.element.shape;
      expect(row.sodium_100g.description).toMatch(
        /^Sodium in grams\. .*salt_100g.*never converted/,
      );
      expect(row.prepared.unwrap().shape.sodium_100g.description).toBe('Sodium in grams.');
    });
  });

  // ── #59: prepared figures keep to their own object and table ──────────────

  describe('prepared figures (#59)', () => {
    const AS_SOLD = '### Nutrition per 100 g / 100 ml';
    const AS_PREPARED = '### Nutrition per 100 g / 100 ml, as prepared';
    const ROW = offCompareProductsTool.output.shape.products.element.shape;

    /** The footer as printed when an "as prepared" table sits above it. */
    const SCOPED_FOOTER =
      '*Data: Open Food Facts (ODbL 1.0) — crowd-sourced. "N/A" outside the "as prepared" table = not yet entered.*';

    /** A stored-set read that ran out of time, as the service hands it back (#73). */
    const UNREAD_TIMEOUT = {
      status: 'unread',
      error: timeout('Open Food Facts did not respond within the 20 s retry deadline.', {
        reason: 'upstream_timeout',
      }),
    };

    /** One barcode's entry in the unread list for `UNREAD_TIMEOUT`. */
    const unreadTimeoutEntry = (barcode: string) =>
      `- ${barcode} (upstream_timeout): Open Food Facts did not respond within the 20 s retry deadline. Read the barcode again with off_get_product to fetch its stored as-sold figures.`;

    /** The note for rows whose records store no usable as-sold set. */
    const storedNoneNote = (labels: string) =>
      `*No stored as-sold set for ${labels} (stored set: none): Open Food Facts stores no entered as-sold figures for them that can be given per 100 g, or per 100 ml for liquids.*`;

    /** The barcodes whose stored set was read, in call order. */
    const storedReads = () => mockReadStoredAsSold.mock.calls.map(([barcode]) => barcode);

    /** Run two records through the tool and return both surfaces. */
    async function compareTwo(first: object, second: object) {
      mockGetProductFields
        .mockResolvedValueOnce(liveRead(first))
        .mockResolvedValueOnce(liveRead(second));
      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['7613035530799', '8076809545440'],
      });
      const { products } = result.structuredContent as { products: Record<string, unknown>[] };
      return { rows: products, text: contractText(result) };
    }

    it('splits a prepared-only row from an as-sold row across the two tables', async () => {
      mockReadStoredAsSold.mockResolvedValue({ status: 'none' });
      const { rows, text } = await compareTwo(NESQUIK, SPAGHETTI);

      expect(rows[0]).toEqual({
        barcode: '7613035530799',
        product_name: NESQUIK.product_name,
        brands: NESQUIK.brands,
        found: true,
        prepared: {
          energy_kcal_100g: 68,
          fat_100g: 1.9,
          saturated_fat_100g: 1.1,
          carbohydrates_100g: 7.6,
          sugars_100g: 6.3,
          salt_100g: 0.12,
          sodium_100g: 0.048,
          proteins_100g: 3.8,
          fiber_100g: 1.9,
        },
        stored_as_sold: { status: 'none' },
        source: 'off_api',
      });
      expect(rows[1]).not.toHaveProperty('prepared');
      expect(rows[1]?.energy_kcal_100g).toBe(358);
      // Only the prepared-only row's stored set is read.
      expect(storedReads()).toEqual(['7613035530799']);

      expect(tableUnder(text, AS_SOLD)?.map((row) => row.Product)).toEqual([
        SPAGHETTI.product_name,
      ]);
      expect(tableUnder(text, AS_PREPARED)).toEqual([
        {
          Product: NESQUIK_LABEL,
          'Energy (kcal)': '68',
          'Fat (g)': '1.9',
          'Sat. Fat (g)': '1.1',
          'Carbohydrates (g)': '7.6',
          'Total Carbs incl. Fiber (g)': 'N/A',
          'Sugars (g)': '6.3',
          'Salt (g)': '0.12',
          'Sodium (g)': '0.048',
          'Protein (g)': '3.8',
          'Fiber (g)': '1.9',
        },
      ]);
      // The Scores table still lists both.
      expect(tableUnder(text, '### Scores')).toHaveLength(2);
      expect(mockGetProductFields).toHaveBeenCalledTimes(2);
    });

    it('says the read returned no as-sold figures, never that the record has none', () => {
      // A row with prepared column figures, no as-sold column figure, and no stored_as_sold: a
      // read whose only as-sold figures fall outside the columns, as the test below shows.
      const text = firstText(
        offCompareProductsTool.format!({
          products: [
            {
              barcode: '7613035530799',
              product_name: NESQUIK.product_name,
              brands: NESQUIK.brands,
              found: true,
              prepared: { energy_kcal_100g: 68 },
            },
          ],
          succeeded: 1,
          not_found: [],
        }),
      );

      expect(text).toContain(
        '*This read returned no as-sold figures in the compared columns for NESQUIK Moins de Sucres (Société des Produits Nestlé S.A.). Open Food Facts returns one preparation state per read, so the record can still hold them.*',
      );
      expect(text).not.toMatch(/(record|product) (has|holds|carries) no/i);
    });

    /**
     * The stored set is read only for a read holding no as-sold figure at all, while the note counts
     * the compared columns alone, so it names the columns: a read whose as-sold figures all fall
     * outside them, beside prepared column figures, reaches the note from the handler.
     */
    it.each([
      ['an as-sold kJ figure', { 'energy-kj_100g': 1370, fat_prepared_100g: 1.9 }],
      ['an as-sold per-serving figure', { 'energy-kcal_serving': 80, fat_prepared_100g: 1.9 }],
    ])(
      'reaches the note from the handler for a read holding %s beside prepared columns',
      async (_label, nutriments) => {
        const { rows, text } = await compareTwo({ product_name: 'Legacy', nutriments }, SPAGHETTI);

        expect(storedReads()).toEqual([]);
        expect(rows[0]?.prepared).toEqual({ fat_100g: 1.9 });
        expect(rows[0]).not.toHaveProperty('stored_as_sold');
        expect(text).toContain(
          '*This read returned no as-sold figures in the compared columns for Legacy. Open Food Facts returns one preparation state per read, so the record can still hold them.*',
        );
      },
    );

    it.each([
      ['unread', UNREAD_TIMEOUT, ['', UNREAD_HEADING, unreadTimeoutEntry('7613035530799')]],
      ['none', { status: 'none' }, [storedNoneNote(NESQUIK_LABEL)]],
    ])(
      'says how the stored-set read went for a prepared-only row (stored set %s)',
      async (_status, read, statement) => {
        mockReadStoredAsSold.mockResolvedValue(read);
        const { text } = await compareTwo(NESQUIK, SPAGHETTI);
        const lines = text.split('\n');

        const at = lines.indexOf(statement[statement.length - 1] as string);
        expect(at).toBeGreaterThan(0);
        expect(lines.slice(at - statement.length + 1, at + 1)).toEqual(statement);
        expect(text).not.toContain('*This read returned no as-sold figures');
        expect(text).not.toMatch(/(record|product) (has|holds|carries) no/i);
      },
    );

    it('keeps a row whose stored set was read in the as-sold table when that set fills no compared column', async () => {
      // A stored set qualifies on any figure it yields, so the one read here holds kJ energy and
      // vitamin C, neither a compared column (energy is compared in kcal).
      mockReadStoredAsSold.mockResolvedValue({
        status: 'read',
        nutriments: { 'energy-kj_100g': 1370, energy_100g: 1370, 'vitamin-c_100g': 0.15 },
      });
      const { rows, text } = await compareTwo(NESQUIK, SPAGHETTI);

      expect(rows[0]).toMatchObject({ stored_as_sold: { status: 'read' }, source: 'off_api' });
      expect(rows[0]).not.toHaveProperty('energy_kcal_100g');
      // The record's stored as-sold set was read, so its N/As are "not yet entered" in that set,
      // as the footer says: the row sits in both tables, as any row whose stored set was read does.
      const asSold = tableUnder(text, AS_SOLD);
      expect(asSold?.map((row) => row.Product)).toEqual([NESQUIK_LABEL, SPAGHETTI.product_name]);
      expect(asSold?.[0]).toMatchObject({ 'Energy (kcal)': 'N/A', 'Fat (g)': 'N/A' });
      expect(tableUnder(text, AS_PREPARED)?.map((row) => row.Product)).toEqual([NESQUIK_LABEL]);
      expect(text).toContain(
        `*As-sold figures for ${NESQUIK_LABEL} come from the as-sold set each record stores (stored set: read), since the product read returned only prepared figures.*`,
      );
      expect(text).not.toContain('*This read returned no as-sold figures');
      expect(text.split('\n').at(-1)).toBe(SCOPED_FOOTER);
    });

    it('gives the "as prepared" table N/A wording true of it, scoping the footer', async () => {
      mockReadStoredAsSold.mockResolvedValue({ status: 'none' });
      const { text } = await compareTwo(
        { product_name: 'One figure', nutriments: { fat_prepared_100g: 1.9 } },
        SPAGHETTI,
      );
      const lines = text.split('\n');

      expect(lines).toContain('*In this table, "N/A" = no prepared figure in this read.*');
      expect(lines.at(-1)).toBe(SCOPED_FOOTER);
      expect(lines).not.toContain(
        '*Data: Open Food Facts (ODbL 1.0) — crowd-sourced. "N/A" = not yet entered.*',
      );
    });

    it('renders a row with one prepared figure, N/A in every other column', async () => {
      mockReadStoredAsSold.mockResolvedValue({ status: 'none' });
      const { rows, text } = await compareTwo(
        { product_name: 'One figure', nutriments: { fat_prepared_100g: 1.9 } },
        SPAGHETTI,
      );

      expect(rows[0]?.prepared).toEqual({ fat_100g: 1.9 });
      expect(tableUnder(text, AS_PREPARED)).toEqual([
        {
          Product: 'One figure',
          'Energy (kcal)': 'N/A',
          'Fat (g)': '1.9',
          'Sat. Fat (g)': 'N/A',
          'Carbohydrates (g)': 'N/A',
          'Total Carbs incl. Fiber (g)': 'N/A',
          'Sugars (g)': 'N/A',
          'Salt (g)': 'N/A',
          'Sodium (g)': 'N/A',
          'Protein (g)': 'N/A',
          'Fiber (g)': 'N/A',
        },
      ]);
    });

    it('prints no as-sold table when no prepared-only row had a stored set read', async () => {
      mockReadStoredAsSold.mockImplementation(async (barcode: string) =>
        barcode === '7613035530799' ? { status: 'none' } : UNREAD_TIMEOUT,
      );
      const { text } = await compareTwo(NESQUIK, {
        product_name: 'Cacao',
        nutriments: { 'energy-kcal_prepared_100g': 72 },
      });

      expect(tableUnder(text, AS_SOLD)).toBeUndefined();
      expect(tableUnder(text, AS_PREPARED)).toHaveLength(2);
      expect(tableUnder(text, '### Scores')).toHaveLength(2);
      expect(text.split('\n').at(-1)).toBe(SCOPED_FOOTER);
      const lines = text.split('\n');
      expect(lines).toContain(storedNoneNote(NESQUIK_LABEL));
      expect(lines).toContain(unreadTimeoutEntry('8076809545440'));
      expect(storedReads().sort()).toEqual(['7613035530799', '8076809545440']);
    });

    it('prints no "as prepared" table or wording when no row carries prepared figures', async () => {
      mockGetProductFields
        .mockResolvedValueOnce(liveRead(LINGUINE))
        .mockResolvedValueOnce(liveRead(SPAGHETTI));

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['7310100605412', '8076809545440'],
      });

      const rows = (result.structuredContent as { products: Record<string, unknown>[] }).products;
      expect(rows[0]).not.toHaveProperty('prepared');
      expect(rows[1]).not.toHaveProperty('prepared');
      const text = contractText(result);
      expect(tableUnder(text, AS_SOLD)).toHaveLength(2);
      expect(text).not.toMatch(/prepared/i);
      expect(text.split('\n').at(-1)).toBe(
        '*Data: Open Food Facts (ODbL 1.0) — crowd-sourced. "N/A" = not yet entered.*',
      );
    });

    it('keeps a row holding both states in both tables, with no read-only claim', async () => {
      mockReadStoredAsSold.mockResolvedValue({ status: 'none' });
      const { rows, text } = await compareTwo(
        {
          product_name: 'Both states',
          nutriments: { fat_100g: 30, fat_prepared_100g: 2, sugars_prepared_100g: 1 },
        },
        NESQUIK,
      );

      expect(rows[0]?.fat_100g).toBe(30);
      expect(rows[0]?.prepared).toEqual({ fat_100g: 2, sugars_100g: 1 });
      expect(tableUnder(text, AS_SOLD)?.map((row) => [row.Product, row['Fat (g)']])).toEqual([
        ['Both states', '30'],
      ]);
      expect(tableUnder(text, AS_PREPARED)?.[0]).toMatchObject({
        Product: 'Both states',
        'Fat (g)': '2',
        'Sugars (g)': '1',
      });
      // Only the prepared-only row has its stored set read, and only it is named in a note.
      expect(storedReads()).toEqual(['8076809545440']);
      expect(text).toContain(storedNoneNote(NESQUIK_LABEL));
      expect(text).not.toContain('for Both states');
    });

    it('reads no figure the prepared columns do not name', async () => {
      mockReadStoredAsSold.mockResolvedValue({ status: 'none' });
      const { rows } = await compareTwo(
        { product_name: 'kJ only', nutriments: { 'energy-kj_prepared_100g': 287 } },
        {
          product_name: 'kJ and fat',
          nutriments: { 'energy-kj_prepared_100g': 287, fat_prepared_100g: 2 },
        },
      );

      expect(rows[0]).not.toHaveProperty('prepared');
      expect(rows[1]?.prepared).toEqual({ fat_100g: 2 });
    });

    it('builds no prepared object from per-serving figures alone', async () => {
      mockReadStoredAsSold.mockResolvedValue({ status: 'none' });
      const { rows, text } = await compareTwo(
        {
          product_name: 'Serving only',
          nutriments: { 'energy-kcal_prepared_serving': 143, fat_prepared_serving: 3.99 },
        },
        SPAGHETTI,
      );

      expect(rows[0]).not.toHaveProperty('prepared');
      expect(tableUnder(text, AS_PREPARED)).toBeUndefined();
    });

    it('leaves a non-numeric prepared figure absent', async () => {
      mockReadStoredAsSold.mockResolvedValue({ status: 'none' });
      const { rows } = await compareTwo(
        {
          product_name: 'Strings',
          nutriments: { fat_prepared_100g: '1.9', sugars_prepared_100g: 6.3 },
        },
        SPAGHETTI,
      );

      expect(rows[0]?.prepared).toEqual({ sugars_100g: 6.3 });
    });

    it('keeps the settlement fields beside a prepared row', async () => {
      mockGetProductFields.mockImplementation(async (barcode: string) => {
        if (barcode === '7613035530799') return liveRead(NESQUIK);
        if (barcode === '8076809545440') return null;
        throw serviceUnavailable('Open Food Facts is down.');
      });
      mockReadStoredAsSold.mockResolvedValue({ status: 'none' });
      const failing = Array.from({ length: 10 }, (_, i) => String(1000000000001 + i));

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['7613035530799', '7613035530799', '8076809545440', ...failing],
      });

      const output = result.structuredContent as {
        products: { barcode: string; prepared?: object }[];
        not_found: string[];
        failed?: { barcode: string; reason: string }[];
        unprocessed?: string[];
      };
      expect(output.products.map((row) => row.barcode)).toEqual(['7613035530799', '8076809545440']);
      expect(output.products[0]?.prepared).toMatchObject({ energy_kcal_100g: 68 });
      expect(output.not_found).toEqual(['8076809545440']);
      expect(output.failed?.map((entry) => entry.barcode)).toEqual(failing.slice(0, 8));
      expect(output.unprocessed).toEqual(failing.slice(8));
      // One fetch per distinct barcode compared: the repeat and the unprocessed two cost none.
      expect(mockGetProductFields).toHaveBeenCalledTimes(10);
      // A stored-set read follows the found prepared-only row alone, never a missing or failed one.
      expect(storedReads()).toEqual(['7613035530799']);
    });

    it('adds nothing to a batch in which no barcode resolved', async () => {
      mockGetProductFields.mockResolvedValue(null);

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['12345678', '87654321'],
      });

      expect(result.isError).toBeFalsy();
      const { products } = result.structuredContent as { products: object[] };
      expect(products).toEqual([
        { barcode: '12345678', found: false },
        { barcode: '87654321', found: false },
      ]);
      expect(contractText(result)).toContain('holds no contributor record for any of them.');
    });

    it('escapes a prepared row label in its table and its note', async () => {
      mockReadStoredAsSold.mockResolvedValue({ status: 'none' });
      const { text } = await compareTwo(
        { product_name: 'A | B', nutriments: { fat_prepared_100g: 1 } },
        SPAGHETTI,
      );

      expect(tableUnder(text, AS_PREPARED)?.[0]?.Product).toBe('A \\| B');
      expect(text).toContain('No stored as-sold set for A \\| B (stored set: none)');
    });

    it('escapes the label of a row whose stored set was read in both tables and its note, raw in structuredContent', async () => {
      mockReadStoredAsSold.mockResolvedValue({ status: 'read', nutriments: { fat_100g: 5.4 } });
      const { rows, text } = await compareTwo(
        { product_name: 'A | *B*', nutriments: { fat_prepared_100g: 1 } },
        SPAGHETTI,
      );

      expect(rows[0]).toMatchObject({ product_name: 'A | *B*', fat_100g: 5.4 });
      expect(tableUnder(text, AS_SOLD)?.[0]?.Product).toBe('A \\| \\*B\\*');
      expect(tableUnder(text, AS_PREPARED)?.[0]?.Product).toBe('A \\| \\*B\\*');
      expect(text).toContain('*As-sold figures for A \\| \\*B\\* come from the as-sold set');
      expect(text).not.toContain('A | *B*');
    });

    it('holds exactly the as-sold column keys, each on the stated basis', () => {
      const prepared = ROW.prepared.unwrap().shape;
      const columns = [
        'energy_kcal_100g',
        'fat_100g',
        'saturated_fat_100g',
        'carbohydrates_100g',
        'carbohydrates_total_100g',
        'sugars_100g',
        'salt_100g',
        'sodium_100g',
        'proteins_100g',
        'fiber_100g',
      ] as const;

      expect(Object.keys(ROW).filter((key) => key.endsWith('_100g'))).toEqual(columns);
      // Beside the columns, the prepared object carries their modifiers (#120).
      expect(Object.keys(prepared)).toEqual([...columns, 'modifiers']);
      // The basis and the preparation state are stated once, on the prepared object (#108).
      expect(ROW.prepared.description).toContain(
        'Prepared-product figures per 100 g, or per 100 ml for liquids, on the as-sold columns',
      );
      for (const key of columns) expect(prepared[key].description, key).not.toMatch(/per 100/);
    });

    it('states on the schema and the tool that an as-sold absence is about the read', () => {
      // Since #73 a prepared-only read's as-sold fields come from the record's stored set; the row
      // states it once for every as-sold column (#108).
      const row = offCompareProductsTool.output.shape.products.element.description ?? '';
      expect(row).toContain(
        "when the product read returned only prepared figures they come from the record's stored as-sold set (see stored_as_sold)",
      );
      expect(row).toContain('or when that set was not read');
      expect(ROW.prepared.description).toContain('*_prepared_100g');
      expect(ROW.prepared.description).toContain('one preparation state per read');
      expect(offCompareProductsTool.description).toContain('prepared object');
    });
  });

  // ── #120: the modifier Open Food Facts stores with a figure ──

  describe('nutrient modifiers (#120)', () => {
    const AS_SOLD = '### Nutrition per 100 g / 100 ml';
    const AS_PREPARED = '### Nutrition per 100 g / 100 ml, as prepared';

    /** Compare `first` with a plain product and return both surfaces of the first row. */
    async function compareWithPlain(first: RawProduct) {
      mockGetProductFields
        .mockResolvedValueOnce(liveRead(first))
        .mockResolvedValueOnce(liveRead(SPAGHETTI));
      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['01723380', '8076809545440'],
      });
      expect(result.isError).toBeFalsy();
      const { products } = result.structuredContent as { products: Record<string, unknown>[] };
      expect(products[1]).not.toHaveProperty('modifiers');
      const text = contractText(result);
      return { row: products[0] ?? {}, text };
    }

    it('keys a prepared bound by plain name inside prepared, and shows it in its cell (01723380)', async () => {
      mockReadStoredAsSold.mockResolvedValue({ status: 'none' });

      const { row, text } = await compareWithPlain({
        product_name: 'Cup soup',
        nutriments: {
          fat_prepared_100g: 1.1,
          sugars_prepared_100g: 0.5,
          sugars_prepared_modifier: '<',
        },
      });

      expect(row.prepared).toEqual({
        fat_100g: 1.1,
        sugars_100g: 0.5,
        modifiers: { sugars: '<' },
      });
      expect(row).not.toHaveProperty('modifiers');
      expect(tableUnder(text, AS_PREPARED)?.[0]).toMatchObject({
        'Fat (g)': '1.1',
        'Sugars (g)': '<0.5',
      });
    });

    it('shows every modifier in its cell, escaped, and names each once on the row', async () => {
      const { row, text } = await compareWithPlain({
        product_name: 'Bar',
        nutriments: {
          'energy-kcal_100g': 362.9,
          'energy-kcal_modifier': '~',
          fat_100g: 0.5,
          fat_modifier: '<',
          'saturated-fat_100g': 0.1,
          'saturated-fat_modifier': '≤',
          proteins_100g: 20,
          proteins_modifier: '>',
          fiber_100g: 3,
          fiber_modifier: '≥',
          salt_100g: 1,
        },
      });

      expect(row).toMatchObject({ energy_kcal_100g: 362.9, fat_100g: 0.5, salt_100g: 1 });
      expect(row.modifiers).toEqual({
        energy_kcal: '~',
        fat: '<',
        saturated_fat: '≤',
        proteins: '>',
        fiber: '≥',
      });
      expect(tableUnder(text, AS_SOLD)?.[0]).toEqual({
        Product: 'Bar',
        'Energy (kcal)': '\\~362.9',
        'Fat (g)': '<0.5',
        'Sat. Fat (g)': '≤0.1',
        'Carbohydrates (g)': 'N/A',
        'Total Carbs incl. Fiber (g)': 'N/A',
        'Sugars (g)': 'N/A',
        'Salt (g)': '1',
        'Sodium (g)': 'N/A',
        'Protein (g)': '\\>20',
        'Fiber (g)': '≥3',
      });
    });

    it('names no modifier of a nutrient the comparison leaves out (00533522)', async () => {
      const { row, text } = await compareWithPlain({
        product_name: 'Juice',
        nutriments: {
          'added-sugars_100g': 0,
          'added-sugars_modifier': '~',
          'energy-kcal_100g': 32,
          'energy-kj_100g': 137.1,
          'energy-kj_modifier': '~',
          energy_100g: 137.1,
          energy_modifier: '~',
        },
      });

      expect(row.energy_kcal_100g).toBe(32);
      expect(row).not.toHaveProperty('modifiers');
      expect(text).not.toContain('~');
    });

    it('carries the modifiers of a stored as-sold set on the row, apart from the prepared ones', async () => {
      mockReadStoredAsSold.mockResolvedValue({
        status: 'read',
        nutriments: { salt_100g: 0.2, salt_modifier: '~', sugars_100g: 17 },
      });

      const { row, text } = await compareWithPlain({
        product_name: 'Cocoa',
        nutriments: { salt_prepared_100g: 0.1, sugars_prepared_100g: 9 },
      });

      expect(row).toMatchObject({ salt_100g: 0.2, sugars_100g: 17, modifiers: { salt: '~' } });
      expect(row.prepared).toEqual({ salt_100g: 0.1, sugars_100g: 9 });
      expect(tableUnder(text, AS_SOLD)?.[0]).toMatchObject({
        'Salt (g)': '\\~0.2',
        'Sugars (g)': '17',
      });
      expect(tableUnder(text, AS_PREPARED)?.[0]?.['Salt (g)']).toBe('0.1');
    });

    it('shows N/A for a nutrient marked "-", whose figure is v2’s 0 for a missing value', async () => {
      const { row, text } = await compareWithPlain({
        product_name: 'Bar',
        nutriments: { fat_100g: 0, fat_modifier: '-', salt_100g: 0 },
      });

      expect(row).not.toHaveProperty('fat_100g');
      expect(row).not.toHaveProperty('modifiers');
      expect(tableUnder(text, AS_SOLD)?.[0]).toMatchObject({ 'Fat (g)': 'N/A', 'Salt (g)': '0' });
    });

    it('says what each modifier means once, on the row, and keys both maps by the compared nutrients', () => {
      const row = offCompareProductsTool.output.shape.products.element.shape;
      const prepared = row.prepared.unwrap().shape;

      for (const modifier of ['"~"', '"<"', '"≤"', '">"', '"≥"']) {
        expect(row.modifiers.description).toContain(modifier);
      }
      expect(row.modifiers.description).toContain('mirror_fields_unread');
      expect(prepared.modifiers.description).toContain("the row's own modifiers");
      // Spelled as off_get_product spells a nutrient, never as the figure's own field.
      for (const modifiers of [row.modifiers, prepared.modifiers]) {
        expect(Object.keys(modifiers.unwrap().shape)).toEqual([
          'energy_kcal',
          'fat',
          'saturated_fat',
          'carbohydrates',
          'carbohydrates_total',
          'sugars',
          'salt',
          'sodium',
          'proteins',
          'fiber',
        ]);
      }
    });
  });

  // ── #73: a prepared-only row is followed by a read of its stored as-sold set ──

  describe('stored as-sold sets (#73)', () => {
    const AS_SOLD = '### Nutrition per 100 g / 100 ml';
    const AS_PREPARED = '### Nutrition per 100 g / 100 ml, as prepared';
    const RATE_LIMITED_HINT =
      'Wait the seconds in retryAfter, or about a minute when it is absent, then read the barcode again with off_get_product to fetch its stored as-sold figures.';

    /** The two prepared-only captures and the as-sold one, labelled as their rows print. */
    const NESQUIK_CODE = '7613035530799';
    const POULAIN = '3664346306027';
    const NUTELLA = '3017620422003';
    const POULAIN_LABEL = '1848 (Poulain)';

    /** One answer: held until its signal aborts, or a JSON body with a status, optionally late. */
    type Answer = 'hang' | { status: number; body: unknown; afterMs?: number };

    /** A request the fake saw: when on the clock, which API version, and the barcode. */
    type Sent = { atMs: number; api: 'v2' | 'v3.5'; code: string };

    /**
     * Route each request by API version and barcode, serving its answers in order and repeating the
     * last. `onSend` runs as a request goes out, so a test can abort once its requests are in
     * flight. An unrouted request is still recorded, so the request counts show it.
     */
    function routeFetch(
      answers: Record<'v2' | 'v3.5', Record<string, Answer[]>>,
      onSend?: (sent: Sent, all: Sent[]) => void,
    ): Sent[] {
      const sent: Sent[] = [];
      const served = new Map<string, number>();
      global.fetch = vi.fn((input: unknown, init?: RequestInit) => {
        const { pathname } = new URL(String(input));
        const api = pathname.startsWith('/api/v3.5/') ? 'v3.5' : 'v2';
        const code = (pathname.split('/').at(-1) ?? '').replace(/\.json$/, '');
        const request: Sent = { atMs: Date.now(), api, code };
        sent.push(request);
        const queue = answers[api][code];
        if (!queue) return Promise.reject(new Error(`Unrouted ${api} request for ${code}`));
        const n = served.get(`${api} ${code}`) ?? 0;
        served.set(`${api} ${code}`, n + 1);
        const answer = queue[Math.min(n, queue.length - 1)] as Answer;
        return new Promise<Response>((resolve, reject) => {
          const signal = init?.signal as AbortSignal;
          signal.addEventListener('abort', () => reject(signal.reason));
          onSend?.(request, sent);
          if (answer === 'hang') return;
          const respond = () =>
            resolve(
              new Response(JSON.stringify(answer.body), {
                status: answer.status,
                headers: { 'content-type': 'application/json' },
              }),
            );
          if (answer.afterMs === undefined) respond();
          else setTimeout(respond, answer.afterMs);
        });
      }) as typeof fetch;
      return sent;
    }

    /** Every capture answering at once; no v3.5 route for the as-sold record. */
    function captures(): Record<'v2' | 'v3.5', Record<string, Answer[]>> {
      return {
        v2: {
          [NESQUIK_CODE]: [{ status: 200, body: v2Capture(NESQUIK_CODE) }],
          [POULAIN]: [{ status: 200, body: v2Capture(POULAIN) }],
          [NUTELLA]: [{ status: 200, body: v2Capture(NUTELLA) }],
        },
        'v3.5': {
          [NESQUIK_CODE]: [{ status: 200, body: v35Capture(NESQUIK_CODE) }],
          [POULAIN]: [{ status: 200, body: v35Capture(POULAIN) }],
        },
      };
    }

    type Row = {
      barcode: string;
      energy_kcal_100g?: number;
      sugars_100g?: number;
      prepared?: { energy_kcal_100g?: number };
      stored_as_sold?: { status: string; reason?: string; error?: string; retryAfter?: number };
    };
    type Output = {
      products: Row[];
      failed?: unknown[];
      error?: { code: number; message: string };
    };

    /** Run a compare on fake timers from 0 ms with jitter off, reporting when it settled. */
    async function clockedCompare(
      answers: Record<'v2' | 'v3.5', Record<string, Answer[]>>,
    ): Promise<{ output: Output; isError: unknown; settledAtMs: number; sent: Sent[] }> {
      vi.useFakeTimers({ now: 0 });
      const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
      try {
        const sent = routeFetch(answers);
        const pending = runToolContract(offCompareProductsTool, {
          barcodes: [NESQUIK_CODE, POULAIN, NUTELLA],
        }).then((result) => ({ result, settledAtMs: Date.now() }));
        await vi.advanceTimersByTimeAsync(200_000);
        const { result, settledAtMs } = await pending;
        return {
          output: result.structuredContent as Output,
          isError: result.isError,
          settledAtMs,
          sent,
        };
      } finally {
        random.mockRestore();
        vi.useRealTimers();
      }
    }

    describe('settleStoredAsSold', () => {
      it.each([
        [
          serviceUnavailable('Open Food Facts is unavailable (HTTP 503)', {
            reason: 'upstream_error',
          }),
          'upstream_error',
          'Open Food Facts is unavailable (HTTP 503). Read the barcode again with off_get_product after a brief pause to fetch its stored as-sold figures.',
        ],
        [
          timeout('Open Food Facts did not respond within the 20 s retry deadline.', {
            reason: 'upstream_timeout',
          }),
          'upstream_timeout',
          'Open Food Facts did not respond within the 20 s retry deadline. Read the barcode again with off_get_product to fetch its stored as-sold figures.',
        ],
        [
          internalError('Open Food Facts refused the request (HTTP 400)', {
            reason: 'upstream_rejected',
          }),
          'upstream_rejected',
          'Open Food Facts refused the request (HTTP 400). Do not repeat the read unchanged: Open Food Facts refused it as formed, so the prepared figures are what this call can report.',
        ],
        [
          rateLimited('Open Food Facts is rate-limiting this client (HTTP 429)', {
            reason: 'rate_limited',
          }),
          'rate_limited',
          `Open Food Facts is rate-limiting this client (HTTP 429). ${RATE_LIMITED_HINT}`,
        ],
        [
          new McpError(JsonRpcErrorCode.InternalError, 'Unclassified failure'),
          'upstream_error',
          'Unclassified failure. Read the barcode again with off_get_product after a brief pause to fetch its stored as-sold figures.',
        ],
      ])('leaves the product as read beside an unread entry: %s', (error, reason, message) => {
        const product = { product_name: 'Cocoa', nutriments: { fat_prepared_100g: 2 } };

        const settled = settleStoredAsSold(NESQUIK_CODE, product, { status: 'unread', error });

        expect(settled.product).toBe(product);
        // Shaped like a failed entry, less the barcode its holder already carries.
        expect(settled.stored_as_sold).toEqual({ status: 'unread', reason, error: message });
      });

      // The rows above name no wait and carry no retryAfter; this one names a wait.
      it('carries the wait a failure names', () => {
        const product = { nutriments: { fat_prepared_100g: 2 } };
        const waited = settleStoredAsSold(NESQUIK_CODE, product, {
          status: 'unread',
          error: rateLimited('Slow down.', { reason: 'rate_limited', retryAfter: 30 }),
        });

        expect(waited.stored_as_sold).toEqual({
          status: 'unread',
          reason: 'rate_limited',
          error: `Slow down. ${RATE_LIMITED_HINT}`,
          retryAfter: 30,
        });
      });
    });

    it('renders each outcome on both surfaces, none of them a failed fetch', async () => {
      const prepared = (name: string) => ({
        product_name: name,
        nutriments: { 'energy-kcal_prepared_100g': 68, fat_prepared_100g: 1.9 },
      });
      mockGetProductFields.mockImplementation(async (barcode: string) =>
        liveRead(
          prepared(
            { '11111111': 'Cocoa read', '22222222': 'Cocoa none' }[barcode] ?? 'Cocoa unread',
          ),
        ),
      );
      mockReadStoredAsSold.mockImplementation(async (barcode: string) => {
        if (barcode === '11111111') {
          return { status: 'read', nutriments: { 'energy-kcal_100g': 327, fat_100g: 5.4 } };
        }
        if (barcode === '22222222') return { status: 'none' };
        return {
          status: 'unread',
          error: rateLimited('Open Food Facts is rate-limiting this client (HTTP 429): *slow*', {
            reason: 'rate_limited',
            retryAfter: 30,
          }),
        };
      });

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['11111111', '22222222', '33333333'],
      });

      expect(result.isError).toBeFalsy();
      const output = result.structuredContent as Output & { succeeded: number };
      const preparedFigures = { energy_kcal_100g: 68, fat_100g: 1.9 };
      expect(output.products).toEqual([
        {
          barcode: '11111111',
          product_name: 'Cocoa read',
          found: true,
          energy_kcal_100g: 327,
          fat_100g: 5.4,
          prepared: preparedFigures,
          stored_as_sold: { status: 'read' },
          source: 'off_api',
        },
        {
          barcode: '22222222',
          product_name: 'Cocoa none',
          found: true,
          prepared: preparedFigures,
          stored_as_sold: { status: 'none' },
          source: 'off_api',
        },
        {
          barcode: '33333333',
          product_name: 'Cocoa unread',
          found: true,
          prepared: preparedFigures,
          stored_as_sold: {
            status: 'unread',
            reason: 'rate_limited',
            error: `Open Food Facts is rate-limiting this client (HTTP 429): *slow*. ${RATE_LIMITED_HINT}`,
            retryAfter: 30,
          },
          source: 'off_api',
        },
      ]);
      expect(output.succeeded).toBe(3);
      expect(output).not.toHaveProperty('failed');

      const text = contractText(result);
      const lines = text.split('\n');
      expect(
        tableUnder(text, AS_SOLD)?.map((row) => [
          row.Product,
          row['Energy (kcal)'],
          row['Fat (g)'],
        ]),
      ).toEqual([['Cocoa read', '327', '5.4']]);
      expect(tableUnder(text, AS_PREPARED)?.map((row) => row.Product)).toEqual([
        'Cocoa read',
        'Cocoa none',
        'Cocoa unread',
      ]);
      expect(lines).toContain(
        '*As-sold figures for Cocoa read come from the as-sold set each record stores (stored set: read), since the product read returned only prepared figures.*',
      );
      expect(lines).toContain(
        '*No stored as-sold set for Cocoa none (stored set: none): Open Food Facts stores no entered as-sold figures for them that can be given per 100 g, or per 100 ml for liquids.*',
      );
      const unreadAt = lines.indexOf(UNREAD_HEADING);
      expect(unreadAt).toBeGreaterThan(0);
      expect(lines.slice(unreadAt + 1, unreadAt + 2)).toEqual([
        `- 33333333 (rate_limited, retry after 30 s): Open Food Facts is rate-limiting this client (HTTP 429): \\*slow\\*. ${RATE_LIMITED_HINT}`,
      ]);
      expect(text).not.toContain('Fetch failed');
      expect(text).not.toContain('*This read returned no as-sold figures');
      expect(lines.at(-1)).toBe(
        '*Data: Open Food Facts (ODbL 1.0) — crowd-sourced. "N/A" outside the "as prepared" table = not yet entered.*',
      );
    });

    describe('through the service', () => {
      beforeEach(async () => {
        await useRealService();
      });

      it('sends exactly 5 product requests for two prepared-only barcodes and an as-sold one', async () => {
        const sent = routeFetch(captures());

        const result = await runToolContract(offCompareProductsTool, {
          barcodes: [NESQUIK_CODE, POULAIN, NUTELLA],
        });

        expect(result.isError).toBeFalsy();
        expect(sent.map(({ api, code }) => `${api} ${code}`).sort()).toEqual([
          `v2 ${NUTELLA}`,
          `v2 ${POULAIN}`,
          `v2 ${NESQUIK_CODE}`,
          `v3.5 ${POULAIN}`,
          `v3.5 ${NESQUIK_CODE}`,
        ]);
        const output = result.structuredContent as Output;
        expect(
          output.products.map((row) => [
            row.barcode,
            row.energy_kcal_100g,
            row.sugars_100g,
            row.prepared?.energy_kcal_100g,
            row.stored_as_sold,
          ]),
        ).toEqual([
          [NESQUIK_CODE, 327, undefined, 68, { status: 'read' }],
          [POULAIN, 148, 17, 355, { status: 'read' }],
          [NUTELLA, 539, 56.3, undefined, undefined],
        ]);
        expect(output.products[2]).not.toHaveProperty('stored_as_sold');
        expect(output).not.toHaveProperty('failed');

        const text = contractText(result);
        expect(
          tableUnder(text, AS_SOLD)?.map((row) => [
            row.Product,
            row['Energy (kcal)'],
            row['Sugars (g)'],
          ]),
        ).toEqual([
          [NESQUIK_LABEL, '327', 'N/A'],
          [POULAIN_LABEL, '148', '17'],
          ['Nutella (Nutella, Ferrero)', '539', '56.3'],
        ]);
        expect(
          tableUnder(text, AS_PREPARED)?.map((row) => [row.Product, row['Energy (kcal)']]),
        ).toEqual([
          [NESQUIK_LABEL, '68'],
          [POULAIN_LABEL, '355'],
        ]);
        expect(text).toContain(
          `*As-sold figures for ${NESQUIK_LABEL}, ${POULAIN_LABEL} come from the as-sold set each record stores (stored set: read), since the product read returned only prepared figures.*`,
        );
      });

      it('fills sodium from the prepared figures and the stored as-sold set, modifiers included (#117)', async () => {
        const sent = routeFetch(captures());

        const result = await runToolContract(offCompareProductsTool, {
          barcodes: [NESQUIK_CODE, POULAIN, NUTELLA],
        });

        // The column costs no request: the same 5 the other columns need.
        expect(sent).toHaveLength(5);
        const { products } = result.structuredContent as { products: Record<string, unknown>[] };
        expect(products).toMatchObject([
          { prepared: { sodium_100g: 0.048 }, stored_as_sold: { status: 'read' } },
          { sodium_100g: 0.088, modifiers: { sodium: '~' }, prepared: { sodium_100g: 0.012 } },
          { sodium_100g: 0.0428, modifiers: { sodium: '~' } },
        ]);
        // The stored as-sold set of 7613035530799 holds neither salt nor sodium.
        expect(products[0]).not.toHaveProperty('sodium_100g');
        const text = contractText(result);
        const sodiumCells = (heading: string) =>
          tableUnder(text, heading)?.map((row) => [row.Product, row['Sodium (g)']]);
        expect(sodiumCells(AS_SOLD)).toEqual([
          [NESQUIK_LABEL, 'N/A'],
          [POULAIN_LABEL, '\\~0.088'],
          ['Nutella (Nutella, Ferrero)', '\\~0.0428'],
        ]);
        expect(sodiumCells(AS_PREPARED)).toEqual([
          [NESQUIK_LABEL, '0.048'],
          [POULAIN_LABEL, '0.012'],
        ]);
      });

      it.each([
        ['88 mg', { value: 88, unit: 'mg' }, 0.088],
        ['88000 µg', { value: 88_000, unit: 'µg' }, 0.088],
        ['4 % DV, which has no gram value', { value: 4, unit: '% DV' }, undefined],
      ])(
        'serves a stored sodium entered as %s in grams or not at all (#117)',
        async (_label, sodium, grams) => {
          const answers = captures();
          const body = v35Capture(POULAIN);
          for (const set of body.product.nutrition.input_sets) {
            if (set.preparation === 'as_sold' && set.source === 'packaging') {
              set.nutrients = { ...(set.nutrients as object), sodium };
            }
          }
          answers['v3.5'][POULAIN] = [{ status: 200, body }];
          routeFetch(answers);

          const result = await runToolContract(offCompareProductsTool, {
            barcodes: [POULAIN, NUTELLA],
          });

          const [row] = (result.structuredContent as { products: Record<string, unknown>[] })
            .products;
          // Its salt, 0.22 g, stays as entered and fills nothing.
          expect([row?.salt_100g, row?.sodium_100g]).toEqual([0.22, grams]);
          expect(tableUnder(contractText(result), AS_SOLD)?.[0]?.['Sodium (g)']).toBe(
            String(grams ?? 'N/A'),
          );
        },
      );

      /**
       * The as-sold record's v2 read answers at 34.999 s: 15 s stall, 0.5 s backoff, 15 s stall,
       * 1 s backoff, 3.499 s. Both stored-set reads wait for it, so a v2 retry's late budget slot
       * is never taken by a follow-up started beside it.
       */
      const SLOW_V2: Answer[] = [
        'hang',
        'hang',
        { status: 200, body: v2Capture(NUTELLA), afterMs: 3_499 },
      ];

      it('starts both stored-set reads only after the slow third read settles', async () => {
        const answers = captures();
        answers.v2[NUTELLA] = SLOW_V2;

        const { output, isError, settledAtMs, sent } = await clockedCompare(answers);

        expect(isError).toBeFalsy();
        // Sorted: reads fired together reach a fetch stub in an order the runtime picks.
        expect(
          sent
            .filter(({ api }) => api === 'v2')
            .map(({ code, atMs }) => [code, atMs])
            .sort(),
        ).toEqual([
          [NUTELLA, 0],
          [NUTELLA, 15_500],
          [NUTELLA, 31_500],
          [POULAIN, 0],
          [NESQUIK_CODE, 0],
        ]);
        expect(
          sent
            .filter(({ api }) => api === 'v3.5')
            .map(({ code, atMs }) => [code, atMs])
            .sort(),
        ).toEqual([
          [POULAIN, 34_999],
          [NESQUIK_CODE, 34_999],
        ]);
        expect(settledAtMs).toBe(34_999);
        expect(output.products.map((row) => row.stored_as_sold?.status)).toEqual([
          'read',
          'read',
          undefined,
        ]);
      });

      it('settles by 55 s when the stored sets behind a slow read never answer, failing no row', async () => {
        const answers = captures();
        answers.v2[NUTELLA] = SLOW_V2;
        answers['v3.5'] = { [NESQUIK_CODE]: ['hang'], [POULAIN]: ['hang'] };

        const { output, isError, settledAtMs, sent } = await clockedCompare(answers);

        expect(isError).toBeFalsy();
        expect(settledAtMs).toBe(54_999);
        expect(
          sent
            .filter(({ api }) => api === 'v3.5')
            .map(({ atMs }) => atMs)
            .sort(),
        ).toEqual([34_999, 34_999, 50_499, 50_499]);
        expect(
          output.products.map((row) => [row.stored_as_sold?.status, row.stored_as_sold?.reason]),
        ).toEqual([
          ['unread', 'upstream_timeout'],
          ['unread', 'upstream_timeout'],
          [undefined, undefined],
        ]);
        expect(output.products[1]?.prepared?.energy_kcal_100g).toBe(355);
        expect(output).not.toHaveProperty('failed');
      });

      it('spends the default 15 requests on ten reads and five prepared follow-ups despite aliases (#128)', async () => {
        await useRealService(15);
        const codes = Array.from({ length: 10 }, (_, i) => String(3000 + i));
        const answers = captures();
        for (const code of codes) {
          answers.v2[code] = [{ status: 200, body: v2Capture(NESQUIK_CODE) }];
          answers['v3.5'][code] = [{ status: 200, body: v35Capture(NESQUIK_CODE) }];
        }
        const sent = routeFetch(answers);
        vi.useFakeTimers({ toFake: ['Date'] });
        const result = await runToolContract(offCompareProductsTool, {
          barcodes: codes.flatMap((code) =>
            Array.from({ length: 10 }, (_, i) => '0'.repeat(i) + code),
          ),
        });

        expect(
          sent
            .filter(({ api }) => api === 'v2')
            .map(({ code }) => code)
            .sort(),
        ).toEqual(codes);
        const followUps = sent.filter(({ api }) => api === 'v3.5').map(({ code }) => code);
        expect(followUps).toHaveLength(5);
        expect(new Set(followUps).size).toBe(5);
        expect(codes).toEqual(expect.arrayContaining(followUps));
        const output = offCompareProductsTool.output.parse(result.structuredContent);
        expect(output.succeeded).toBe(10);
        expect(output.aliases).toHaveLength(10);
        expect(output.aliases?.flatMap((group) => group.spellings)).toHaveLength(90);
        expect(output).not.toHaveProperty('unprocessed');
        expect(output.products.filter((p) => p.stored_as_sold?.status === 'read')).toHaveLength(5);
        expect(
          output.products.filter(
            ({ stored_as_sold: stored }) =>
              stored?.status === 'unread' && stored.reason === 'rate_limited',
          ),
        ).toHaveLength(5);
        expect(contractText(result)).toContain('- 3009 → 03009, 003009');
      });

      it('leaves the follow-up the product budget refuses unread as rate_limited, never failed', async () => {
        await useRealService(4);
        const sent = routeFetch(captures());
        // Frozen, so the budget's wait is its whole 60 s window.
        vi.useFakeTimers({ toFake: ['Date'] });

        const result = await runToolContract(offCompareProductsTool, {
          barcodes: [NESQUIK_CODE, POULAIN, NUTELLA],
        });

        expect(result.isError).toBeFalsy();
        const output = result.structuredContent as Output;
        expect(output).not.toHaveProperty('failed');
        // Three v2 reads and one stored-set read spend the 4 slots; the other is refused locally.
        expect(sent.map(({ api }) => api).sort()).toEqual(['v2', 'v2', 'v2', 'v3.5']);
        const read = output.products.find((row) => row.stored_as_sold?.status === 'read');
        const refused = output.products.find((row) => row.stored_as_sold?.status === 'unread');
        expect(sent.filter(({ api }) => api === 'v3.5').map(({ code }) => code)).toEqual([
          read?.barcode,
        ]);
        expect(refused?.stored_as_sold).toEqual({
          status: 'unread',
          reason: 'rate_limited',
          error: `openfoodfacts-mcp-server declined this product request: its own client-side budget of 4 product requests/min is spent, so nothing was sent to Open Food Facts. A slot frees in about 60s. ${RATE_LIMITED_HINT}`,
          retryAfter: 60,
        });
        expect(refused).not.toHaveProperty('energy_kcal_100g');
        expect(refused?.prepared?.energy_kcal_100g).toBeGreaterThan(0);
        expect(contractText(result)).toContain(
          `- ${refused?.barcode} (rate_limited, retry after 60 s): openfoodfacts-mcp-server declined`,
        );
      });

      it('ends as RequestCancelled when the caller aborts during the stored-set reads', async () => {
        const controller = new AbortController();
        const answers = captures();
        answers['v3.5'] = { [NESQUIK_CODE]: ['hang'], [POULAIN]: ['hang'] };
        const sent = routeFetch(answers, (_request, all) => {
          if (all.filter(({ api }) => api === 'v3.5').length === 2) controller.abort();
        });

        const result = await runToolContract(
          offCompareProductsTool,
          { barcodes: [NESQUIK_CODE, POULAIN, NUTELLA] },
          { context: { signal: controller.signal, errors: offCompareProductsTool.errors } },
        );

        expect(result.isError).toBe(true);
        const { error } = result.structuredContent as Output;
        expect(error?.code).toBe(JsonRpcErrorCode.RequestCancelled);
        // The abort of the stored-set read itself, not a failure of this tool's own.
        const aborted = 'fetch GET https://world.openfoodfacts.org/…?… was aborted.';
        expect(error?.message).toBe(aborted);
        expect(contractText(result)).toContain(aborted);
        expect(JSON.stringify(result)).not.toContain('stored_as_sold');
        expect(JSON.stringify(result)).not.toContain('unread');
        expect(sent).toHaveLength(5);
      });
    });
  });

  // ── #93: the points behind the Nutri-Score and Green-Score grades ─────────

  describe('Nutri-Score and Green-Score points (#93)', () => {
    /** 0708953628134 (Lotus Foods Millet & Brown Rice Ramen) from the v2 product route. */
    const LOTUS = {
      product_name: 'Millet & Brown Rice Ramen Noodles',
      brands: 'Lotus Foods',
      nutriscore_grade: 'a',
      nutriscore_score: -3,
      nova_group: 1,
      ecoscore_grade: 'unknown',
    };

    /** The Nutri-Score and Green-Score cells of each Scores row, in row order. */
    function scoreCells(text: string): string[][] | undefined {
      return tableUnder(text, '### Scores')?.map((row) => [
        row['Nutri-Score'] ?? '',
        row['Green-Score'] ?? '',
      ]);
    }

    it('returns the points beside each grade on both surfaces (0857183005007, 0708953628134, 0076808003888)', async () => {
      mockGetProductFields
        .mockResolvedValueOnce(liveRead(BANZA))
        .mockResolvedValueOnce(liveRead(LOTUS))
        .mockResolvedValueOnce(liveRead(BARILLA));

      const result = await runToolContract(offCompareProductsTool, {
        barcodes: ['0857183005007', '0708953628134', '0076808003888'],
      });

      expect(result.isError).toBeFalsy();
      const rows = (result.structuredContent as { products: Record<string, unknown>[] }).products;
      expect(rows.map((row) => row.nutriscore_score)).toEqual([-8, -3, 1]);
      expect(rows.map((row) => row.ecoscore_score)).toEqual([undefined, undefined, 78]);
      expect(rows[0]).not.toHaveProperty('ecoscore_score');
      expect(rows[1]).not.toHaveProperty('ecoscore_score');
      expect(scoreCells(contractText(result))).toEqual([
        ['a (-8)', 'unknown'],
        ['a (-3)', 'unknown'],
        ['b (1)', 'a (78)'],
      ]);
    });

    it('asks for both points, among fields the local copy holds so a comparison can stay on it', async () => {
      mockGetProductFields.mockResolvedValue(liveRead(BARILLA));

      await offCompareProductsTool.handler({ barcodes: ['0076808003888', '0857183005007'] }, ctx);

      const fields = String(mockGetProductFields.mock.calls[0]?.[1]).split(',');
      expect(fields).toEqual(expect.arrayContaining(['nutriscore_score', 'ecoscore_score']));
      const held: readonly string[] = PRODUCT_FIELD_NAMES;
      expect(fields.filter((field) => !held.includes(field))).toEqual([]);
    });

    it('renders a grade alone without points, and points without a grade beside N/A', () => {
      const text = firstText(
        offCompareProductsTool.format!({
          products: [
            {
              barcode: '01723380',
              product_name: 'Turkey breast fillet portions',
              found: true,
              nutriscore_grade: 'unknown',
              ecoscore_grade: 'd',
              ecoscore_score: 35,
            },
            { barcode: '12345678', product_name: 'Points only', found: true, nutriscore_score: 4 },
          ],
          succeeded: 2,
          not_found: [],
        }),
      );

      expect(scoreCells(text)).toEqual([
        ['unknown', 'd (35)'],
        ['N/A (4)', 'N/A'],
      ]);
    });

    it('describes what the points rank and how far they run, on the rows and the tool', () => {
      const row = offCompareProductsTool.output.shape.products.element.shape;
      expect(row.nutriscore_score.description).toMatch(/lower is better/i);
      expect(row.nutriscore_score.description).toContain('beverages');
      expect(row.nutriscore_score.description).toContain('fats, oils, nuts, and seeds');
      expect(row.ecoscore_score.description).toMatch(/higher/i);
      expect(row.ecoscore_score.description).toContain('100');
      for (const field of [row.nutriscore_score, row.ecoscore_score]) {
        expect(field.description).toMatch(/never derived from/);
        expect(field.description).toContain('mirror_fields_unread');
      }
      expect(offCompareProductsTool.description).toMatch(/points/);
    });

    describe('a row the local copy holds from before it stored the points', () => {
      const UNREAD = {
        fields: ['nutriscore_score', 'ecoscore_score'],
        outcome: 'skipped',
      } as const;
      const NOTE =
        "nutriscore_score and ecoscore_score are absent because they were not read, not because Open Food Facts lacks them: this server's local copy of this product predates them, and no live read was sent for them; off_get_product reads them for this barcode.";
      const FOOTER_UNREAD =
        '*Data: Open Food Facts (ODbL 1.0) — crowd-sourced. "N/A" = not yet entered; unread fields = not read.*';

      it('serves the row without the points, naming them unread on both surfaces', async () => {
        const { nutriscore_score: _n, ecoscore_score: _e, ...stored } = BARILLA;
        mockGetProductFields
          .mockResolvedValueOnce({ ...mirrorRead(stored), unread: UNREAD })
          .mockResolvedValueOnce(liveRead(BANZA));

        const result = await runToolContract(offCompareProductsTool, {
          barcodes: ['0076808003888', '0857183005007'],
        });

        expect(result.isError).toBeFalsy();
        const rows = (result.structuredContent as { products: Record<string, unknown>[] }).products;
        expect(rows[0]).toMatchObject({
          source: 'off_mirror',
          nutriscore_grade: 'b',
          ecoscore_grade: 'a',
          mirror_fields_unread: NOTE,
        });
        expect(rows[0]).not.toHaveProperty('nutriscore_score');
        expect(rows[0]).not.toHaveProperty('ecoscore_score');
        expect(rows[1]).not.toHaveProperty('mirror_fields_unread');
        const text = contractText(result);
        expect(scoreCells(text)).toEqual([
          ['b', 'a'],
          ['a (-8)', 'unknown'],
        ]);
        const lines = text.split('\n');
        const at = lines.indexOf('**Unread fields:**');
        expect(at).toBeGreaterThan(-1);
        expect(lines[at - 1]?.startsWith('**Source:**')).toBe(true);
        expect(lines.slice(at + 1, at + 3)).toEqual([`- 0076808003888: ${NOTE}`, FOOTER_UNREAD]);
      });

      it('keeps the plain footer and no unread list when no row lacks a field', async () => {
        mockGetProductFields
          .mockResolvedValueOnce(mirrorRead(BARILLA))
          .mockResolvedValueOnce(liveRead(BANZA));

        const result = await runToolContract(offCompareProductsTool, {
          barcodes: ['0076808003888', '0857183005007'],
        });

        const rows = (result.structuredContent as { products: Record<string, unknown>[] }).products;
        for (const row of rows) expect(row).not.toHaveProperty('mirror_fields_unread');
        const text = contractText(result);
        expect(text).not.toContain('**Unread fields:**');
        expect(text).toContain(
          '*Data: Open Food Facts (ODbL 1.0) — crowd-sourced. "N/A" = not yet entered.*',
        );
      });

      it('describes mirror_fields_unread in off_get_product’s terms', () => {
        const row = offCompareProductsTool.output.shape.products.element.shape;
        expect(row.mirror_fields_unread.description).toContain('source is "off_mirror"');
        expect(row.mirror_fields_unread.description).toContain('not read rather than not entered');
      });
    });
  });

  // ── #79: where each row was read — the live API or the local export mirror ──

  describe('where each row was read (#79)', () => {
    const LATER = '2026-11-02T06:25:32.000Z';
    const FOOTER = '*Data: Open Food Facts (ODbL 1.0) — crowd-sourced. "N/A" = not yet entered.*';
    const LIVE_LABEL = 'off_api (Open Food Facts)';
    const mirrorLabel = (asOf: string) =>
      `off_mirror (this server's local copy of the Open Food Facts export, as of ${asOf})`;
    /** The mirrored rows' freshness note, citing `asOf` as the time edits are reflected through. */
    const noteThrough = (asOf: string) =>
      `The rows whose source is off_mirror come from this server's local copy of the Open Food Facts export, not the live database: the copy reflects contributor edits through ${asOf}, so a later one is not; computed values (Nutri-Score, NOVA group, Green-Score, nutrient levels, estimated nutrients, parsed ingredients and their analysis, additives, allergens and traces, completeness, data-quality tags) are as of the record's last edit or the copy's last full reload (about every 30 days), whichever is later; and a product removed since that reload can still be shown.`;
    const NOTE = noteThrough(MIRROR_AS_OF);
    const LINGUINE_CODE = '7310100605412';
    const SPAGHETTI_CODE = '8076809545440';

    /**
     * Compare the barcodes of `reads` in order, each answered by the read paired with it, and
     * return both surfaces. Pairs rather than an object, which would list integer-like barcodes
     * first.
     */
    async function compareReads(reads: [barcode: string, read: ProductRead | null][]) {
      const byBarcode = new Map(reads);
      mockGetProductFields.mockImplementation(async (barcode: string) => byBarcode.get(barcode));
      const result = await runToolContract(offCompareProductsTool, {
        barcodes: reads.map(([barcode]) => barcode),
      });
      const structured = result.structuredContent as {
        products: Record<string, unknown>[];
        mirror_snapshot?: string;
      };
      const text = contractText(result);
      return {
        structured,
        rows: structured.products,
        text,
        sourceLines: text.split('\n').filter((line) => line.startsWith('**Source:**')),
      };
    }

    it('marks every row of a live comparison off_api in one source line, with no note', async () => {
      const { structured, rows, text, sourceLines } = await compareReads([
        [LINGUINE_CODE, liveRead(LINGUINE)],
        [SPAGHETTI_CODE, liveRead(SPAGHETTI)],
      ]);

      expect(rows.map((row) => row.source)).toEqual(['off_api', 'off_api']);
      for (const row of rows) expect(row).not.toHaveProperty('mirror_as_of');
      expect(structured).not.toHaveProperty('mirror_snapshot');
      expect(sourceLines).toEqual([`**Source:** ${LIVE_LABEL}`]);
      expect(text.split('\n').slice(-2)).toEqual([`**Source:** ${LIVE_LABEL}`, FOOTER]);
      expect(text).not.toMatch(
        /off_mirror|local copy|Mirror freshness|computed values|full reload/,
      );
    });

    it('marks every row the mirror served in one source line with its as-of time, and one note', async () => {
      const { structured, rows, text, sourceLines } = await compareReads([
        [LINGUINE_CODE, mirrorRead(LINGUINE)],
        [SPAGHETTI_CODE, mirrorRead(SPAGHETTI)],
      ]);

      expect(rows.map((row) => [row.source, row.mirror_as_of])).toEqual([
        ['off_mirror', MIRROR_AS_OF],
        ['off_mirror', MIRROR_AS_OF],
      ]);
      expect(structured.mirror_snapshot).toBe(NOTE);
      // One line for the whole comparison: no barcode list when every row shares the source.
      expect(sourceLines).toEqual([`**Source:** ${mirrorLabel(MIRROR_AS_OF)}`]);
      const lines = text.split('\n');
      expect(lines.slice(-5)).toEqual([
        `**Source:** ${mirrorLabel(MIRROR_AS_OF)}`,
        FOOTER,
        '',
        '',
        `**Mirror freshness:** ${NOTE}`,
      ]);
    });

    it('names each source with the rows it answered when mirror and live rows mix', async () => {
      const nesquik = mirrorRead(NESQUIK);
      const cocoa = liveRead({
        product_name: 'Cacao',
        nutriments: { 'energy-kcal_prepared_100g': 72 },
      });
      mockReadStoredAsSold.mockResolvedValue({ status: 'none' });

      const { structured, rows, text, sourceLines } = await compareReads([
        [LINGUINE_CODE, mirrorRead(LINGUINE)],
        ['22222222', cocoa],
        ['7613035530799', nesquik],
        ['33333333', null],
      ]);

      expect(rows.map((row) => [row.barcode, row.source, row.mirror_as_of])).toEqual([
        [LINGUINE_CODE, 'off_mirror', MIRROR_AS_OF],
        ['22222222', 'off_api', undefined],
        ['7613035530799', 'off_mirror', MIRROR_AS_OF],
        ['33333333', undefined, undefined],
      ]);
      expect(rows[3]).toEqual({ barcode: '33333333', found: false });
      // Each prepared-only row's stored set is read from its own read: the copy for one, live for
      // the other.
      expect(
        new Map(mockReadStoredAsSold.mock.calls.map(([barcode, , read]) => [barcode, read])),
      ).toEqual(
        new Map<string, ProductRead>([
          ['22222222', cocoa],
          ['7613035530799', nesquik],
        ]),
      );
      expect(structured.mirror_snapshot).toBe(NOTE);
      expect(sourceLines).toEqual([
        `**Source:** ${mirrorLabel(MIRROR_AS_OF)} for ${LINGUINE_CODE}, 7613035530799; ${LIVE_LABEL} for 22222222`,
      ]);
      expect(text).toContain(`**Mirror freshness:** ${NOTE}`);
    });

    it('cites each as-of time when a refresh lands between two rows the mirror served', async () => {
      const { structured, text, sourceLines } = await compareReads([
        [LINGUINE_CODE, mirrorRead(LINGUINE)],
        [SPAGHETTI_CODE, mirrorRead(SPAGHETTI, LATER)],
      ]);

      expect(sourceLines).toEqual([
        `**Source:** ${mirrorLabel(MIRROR_AS_OF)} for ${LINGUINE_CODE}; ${mirrorLabel(LATER)} for ${SPAGHETTI_CODE}`,
      ]);
      const note = noteThrough('the mirror_as_of each row carries');
      expect(structured.mirror_snapshot).toBe(note);
      expect(text.split('\n').at(-1)).toBe(`**Mirror freshness:** ${note}`);
    });

    it('gives a comparison in which no barcode resolved no source line and no note', async () => {
      const { structured, rows, text } = await compareReads([
        ['12345678', null],
        ['87654321', null],
      ]);

      for (const row of rows) expect(row).not.toHaveProperty('source');
      expect(structured).not.toHaveProperty('mirror_snapshot');
      expect(text).not.toContain('**Source:**');
    });

    it('describes source, mirror_as_of, and the note in the search tool’s terms', () => {
      const { source, mirror_as_of } = offCompareProductsTool.output.shape.products.element.shape;
      expect(source.description).toContain(
        'Where this row was read: "off_api", Open Food Facts itself, or "off_mirror", this server\'s local copy of the Open Food Facts export',
      );
      expect(source.description).toContain('Present on every row whose found is true.');
      expect(mirror_as_of.description).toBe(
        'ISO 8601 time up to which the local copy reflects every product contributed or edited on Open Food Facts. Present only when source is "off_mirror".',
      );
      // The note carries its own terms, so its description says only when it appears (#108).
      expect(offCompareProductsTool.enrichment?.mirror_snapshot?.description).toBe(
        'Freshness caveats for the rows read from the local copy; present only when a row\'s source is "off_mirror".',
      );
    });
  });
});
