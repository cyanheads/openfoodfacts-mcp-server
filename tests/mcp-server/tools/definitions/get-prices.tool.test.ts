/**
 * @fileoverview Contract through the HTTP boundary for Open Prices.
 * @module tests/mcp-server/tools/definitions/get-prices.tool.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as config from '@/config/server-config.js';
import { offGetPricesTool as tool } from '@/mcp-server/tools/definitions/get-prices.tool.js';
import { initOpenPricesService } from '@/services/openprices/openprices-service.js';
import { ACCEPTED_BARCODES, REJECTED_BARCODES } from '../../../fixtures/barcode-cases.js';

const fetchPage = vi.fn<typeof fetch>();
const code = '3017620422003';
const barcodes = [code];

beforeEach(() => {
  vi.stubGlobal('fetch', fetchPage.mockReset());
  vi.stubEnv('OFF_RATE_LIMIT_PRICES', '10');
  initOpenPricesService();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function call(input: z.input<typeof tool.input>) {
  const response = await runToolContract(tool, input);
  const data = tool.output.parse(response.structuredContent);
  const text = response.content
    ?.map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n');
  expect(text).toContain(JSON.stringify(data));
  return { data, text };
}

it('combines filters with alias resolution, per-code paging, clamping and sparse rows', async () => {
  const row = {
    price: 14.99,
    currency: 'USD',
    date: '2026-05-15',
    price_is_discounted: true,
    price_without_discount: 19.99,
    location: {
      osm_address_country_code: 'US',
      osm_name: 'Costco\n```',
      osm_address_city: 'Mountain View',
      owner: 'secret',
    },
    product: { quantity: '54 x 1 oz', comments: 'secret' },
    proof: { id: 'secret' },
    owner: 'secret',
    owner_comment: 'secret',
    product_code: '0028400692144',
  };
  fetchPage
    .mockResolvedValueOnce(
      Response.json({
        page: 2,
        size: 100,
        total: 104,
        pages: 2,
        items: [
          row,
          { ...row, product_code: '1234' },
          { ...row, date: '2026-05-14' },
          { ...row, location: { osm_address_country_code: 'CA' } },
        ],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        page: 2,
        size: 100,
        total: 101,
        pages: 2,
        items: [{ ...row, product_code: code, currency: 'EUR', price: 4.39 }],
      }),
    );
  const { data, text } = await call({
    barcodes: ['0 28400 69214 4', code, '0028400692144'],
    country_code: ' us ',
    date_from: '2026-05-15',
    page: 2,
    page_size: 101,
  });
  expect(fetchPage).toHaveBeenCalledTimes(2);
  const url = new URL(String(fetchPage.mock.calls[0]?.[0]));
  expect(url.pathname).toBe('/api/v1/prices');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    product_code: '0028400692144',
    order_by: '-date,-id',
    location__osm_address_country_code: 'US',
    date__gte: '2026-05-15',
    page: '2',
    size: '100',
  });
  expect(data).toMatchObject({
    country_code: 'US',
    date_from: '2026-05-15',
    has_more: false,
    aliases: [{ barcode: '028400692144', spellings: ['0028400692144'] }],
    results: [
      {
        barcode: '028400692144',
        product_code: '0028400692144',
        page: 2,
        page_size: 100,
        outcome: {
          status: 'ok',
          total: 104,
          pages: 2,
          skipped: 3,
          observations: [
            {
              amount: 14.99,
              currency: 'USD',
              date: '2026-05-15',
              discounted: true,
              amount_before_discount: 19.99,
              store: 'Costco\n```',
              city: 'Mountain View',
              country_code: 'US',
              quantity: '54 x 1 oz',
            },
          ],
        },
      },
      { barcode: code, outcome: { total: 101, observations: [{ currency: 'EUR', amount: 4.39 }] } },
    ],
  });
  expect(text).toContain('101');
  expect(text).toContain('Using 100');
  expect(text).toContain('unreadable');
  expect(text).not.toContain('secret');
});

it('keeps zero, unknown, past end and every failure distinct on both surfaces', async () => {
  fetchPage
    .mockResolvedValueOnce(Response.json({ page: 1, size: 20, items: [], total: 0, pages: 1 }))
    .mockResolvedValueOnce(Response.json({ page: 1, size: 20, items: [] }))
    .mockResolvedValueOnce(Response.json({ detail: 'Invalid page.' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ detail: 'secret' }, { status: 404 }))
    .mockResolvedValueOnce(
      new Response('secret', { status: 429, headers: { 'Retry-After': '13' } }),
    )
    .mockResolvedValueOnce(new Response('secret', { status: 504 }))
    .mockResolvedValueOnce(new Response('secret', { status: 503 }))
    .mockResolvedValueOnce(new Response('not json'));
  const { data, text } = await call({
    barcodes: ['1212', '1213', '1214', '1215', '1216', '1217', '1218', '1219'],
  });
  const outcomes = data.results.map((r) => r.outcome);
  expect(outcomes.slice(0, 3)).toEqual([
    { status: 'ok', observations: [], total: 0, pages: 1 },
    { status: 'ok', observations: [] },
    { status: 'past_end' },
  ]);
  expect(data).not.toHaveProperty('has_more');
  expect(outcomes.slice(3)).toMatchObject([
    {
      status: 'failed',
      reason: 'upstream_rejected',
      recovery: expect.stringMatching(/Check the barcode.*refusing/),
    },
    {
      status: 'failed',
      reason: 'rate_limited',
      retryAfter: 13,
      recovery: expect.stringContaining('Wait retryAfter'),
    },
    {
      status: 'failed',
      reason: 'upstream_timeout',
      recovery: expect.stringContaining('smaller page_size'),
    },
    {
      status: 'failed',
      reason: 'upstream_error',
      recovery: expect.stringContaining('brief pause'),
    },
    { status: 'failed', reason: 'upstream_error' },
  ]);
  expect(text).not.toContain('secret');
  expect(text).toContain('availability');
  expect(text).toContain('retry page 1');
});

it('preserves input order across GS1 candidates and aliases on either side of the cap', async () => {
  fetchPage.mockImplementation(async () =>
    Response.json({ page: 1, size: 20, total: 0, items: [] }),
  );
  const codes = [
    '0103017620422003',
    '103017620422003',
    ...Array.from({ length: 9 }, (_, i) => String(1212 + i)),
  ];
  const { data } = await call({
    barcodes: [...codes, '01212', '01220', ...Array<string>(87).fill('1212')],
  });
  expect(fetchPage).toHaveBeenCalledTimes(10);
  expect(data.results.map((r) => r.barcode)).toEqual(codes.slice(0, 10));
  expect(data.results.slice(0, 2).map((r) => r.product_code)).toEqual([
    '0103017620422003',
    '103017620422003',
  ]);
  expect(data.unprocessed).toEqual(['1220']);
  expect(data.aliases).toEqual([
    { barcode: '1212', spellings: ['01212'] },
    { barcode: '1220', spellings: ['01220'] },
  ]);
});

it('reports a later page based on a known total even when pages is absent', async () => {
  fetchPage.mockResolvedValueOnce(
    Response.json({ page: 1, size: 1, items: [{ product_code: code, price: 1 }], total: 2 }),
  );
  const { data, text } = await call({ barcodes, page_size: 1 });
  expect(data.has_more).toBe(true);
  expect(text).toContain('unknown');
});

it('shares barcode syntax and enforces page boundaries', () => {
  expect(tool.input.parse({ barcodes: ACCEPTED_BARCODES, page: 500 })).toMatchObject({
    page: 500,
    page_size: 20,
  });
  for (const barcode of REJECTED_BARCODES)
    expect(tool.input.safeParse({ barcodes: [barcode] }).success).toBe(false);
  for (const invalid of [
    { barcodes: [] },
    { barcodes: Array<string>(101).fill(code) },
    { page: 501 },
    { page: 0 },
    { page_size: 0 },
    { page_size: 2.5 },
    { country_code: 'USA' },
    { date_from: '2026-02-29' },
    { date_from: '0000-01-01' },
  ]) {
    expect(tool.input.safeParse({ barcodes, ...invalid }).success).toBe(false);
  }
});

it('retains repeats in the reported total and preserves their position on the page', async () => {
  fetchPage.mockResolvedValueOnce(
    Response.json({
      page: 1,
      size: 20,
      total: 2,
      pages: 1,
      items: [
        { product_code: code, price: 2, duplicate_of: 11 },
        { product_code: code, price: 2, duplicate_of: null },
      ],
    }),
  );
  const { data } = await call({ barcodes });
  expect(data.results[0]?.outcome).toEqual({
    status: 'ok',
    total: 2,
    pages: 1,
    observations: [{ amount: 2, duplicate: true }, { amount: 2 }],
  });
  expect(fetchPage).toHaveBeenCalledTimes(1);
});

it('refuses oversize pages with clamping disabled', async () => {
  vi.spyOn(config, 'activeServerConfig').mockReturnValue({
    ...config.activeServerConfig(),
    clampLimits: false,
  });
  const result = await runToolContract(tool, { barcodes, page_size: 101 });
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_arguments' } },
  });
  expect(fetchPage).not.toHaveBeenCalled();
});

const category_tag = 'en:tomatoes';
const currency = 'EUR';
const empty = { page: 1, size: 20, total: 0, items: [] };

it('reads barcode prices independently of category metadata', async () => {
  const row = { product_code: code, price: 1.25 };
  fetchPage.mockResolvedValueOnce(
    Response.json({
      page: 1,
      size: 20,
      items: [
        { ...row, origins_tags: 'en:france' },
        { ...row, labels_tags: [null] },
        { ...row, category_tag: 42 },
        { ...row, type: 42 },
        { ...row, type: 'CATEGORY' },
      ],
    }),
  );
  const { data, text } = await call({ barcodes });
  expect(data.results[0]?.outcome).toEqual({
    status: 'ok',
    skipped: 1,
    observations: Array.from({ length: 4 }, () => ({ amount: 1.25 })),
  });
  expect(text).not.toContain('en:france');
});

it('uses exact category rows, retains mixed units and discloses skipped rows', async () => {
  const row = {
    type: 'CATEGORY',
    category_tag,
    product_code: null,
    currency,
    date: '2026-01-01',
    location: { osm_address_country_code: 'FR' },
    price: 2,
    price_per: 'KILOGRAM',
    origins_tags: ['en:spain'],
    labels_tags: ['en:organic'],
    proof: 'secret',
  };
  fetchPage.mockResolvedValueOnce(
    Response.json({
      page: 2,
      size: 100,
      total: 203,
      items: [
        row,
        { ...row, price_per: 'UNIT', duplicate_of: 1 },
        { ...row, price_per: 'LITER' },
        { ...row, price_per: null, labels_tags: [], origins_tags: null },
        { ...row, category_tag: 'en:cherry-tomatoes' },
        { ...row, type: 'PRODUCT' },
        { ...row, product_code: code },
        { ...row, currency: 'USD' },
        { ...row, date: null },
        { ...row, location: null },
      ],
    }),
  );
  const { data, text } = await call({
    category_tag: ' en:tomatoes ',
    currency: ' eur ',
    country_code: 'fr',
    date_from: '2026-01-01',
    page: 2,
    page_size: 101,
  });
  expect(Object.fromEntries(new URL(String(fetchPage.mock.calls[0]?.[0])).searchParams)).toEqual({
    category_tag,
    currency,
    location__osm_address_country_code: 'FR',
    date__gte: '2026-01-01',
    page: '2',
    size: '100',
    order_by: '-date,-id',
  });
  expect(data).toMatchObject({
    results: [],
    has_more: true,
    currency,
    category: {
      category_tag,
      page: 2,
      page_size: 100,
      outcome: {
        status: 'ok',
        skipped: 6,
        total: 203,
        observations: [
          { price_per: 'KILOGRAM', origins_tags: ['en:spain'], labels_tags: ['en:organic'] },
          { price_per: 'UNIT', duplicate: true },
          { price_per: 'LITER' },
          { labels_tags: [] },
        ],
      },
    },
  });
  expect(text).not.toContain('secret');
  expect(text).toContain('Using 100');
  expect(text).toContain('unreadable');
});

it('reports empty, unknown, past end and failed category pages independently', async () => {
  fetchPage
    .mockResolvedValueOnce(Response.json(empty))
    .mockResolvedValueOnce(Response.json({ ...empty, total: null }))
    .mockResolvedValueOnce(Response.json({ detail: 'Invalid page.' }, { status: 404 }))
    .mockResolvedValueOnce(
      Response.json({ ...empty, total: 1, items: [{ product_code: code, price: 1 }] }),
    );
  expect((await call({ category_tag })).data).toMatchObject({
    has_more: false,
    category: { outcome: { status: 'ok', total: 0 } },
  });
  expect((await call({ category_tag })).data).not.toHaveProperty('has_more');
  expect((await call({ category_tag, page: 500 })).data).toMatchObject({
    has_more: false,
    category: { outcome: { status: 'past_end' } },
  });
  expect((await call({ category_tag })).data.category?.outcome).toMatchObject({
    status: 'failed',
    reason: 'upstream_error',
    recovery: expect.stringContaining('brief pause'),
  });
});

it('orders before paging and summarizes all matching originals in a separate read', async () => {
  const product_code = '0028400692144';
  const row = {
    product_code,
    price: 2.709,
    currency,
    date: '2026-01-01',
    location: { osm_address_country_code: 'FR' },
  };
  fetchPage
    .mockResolvedValueOnce(
      Response.json({
        page: 2,
        size: 3,
        total: 44,
        items: [{ ...row, duplicate_of: 9 }, row, { ...row, currency: 'USD' }],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({ price__count: 42, price__min: 2.709, price__max: 4.99, price__avg: 3.88 }),
    );
  const { data } = await call({
    barcodes: ['028400692144', product_code],
    currency,
    sort_by: 'price',
    include_summary: true,
    country_code: 'FR',
    date_from: row.date,
    page: 2,
    page_size: 3,
  });
  const filters = {
    product_code,
    currency,
    location__osm_address_country_code: 'FR',
    date__gte: row.date,
  };
  expect(
    fetchPage.mock.calls.map(([arg]) => {
      const url = new URL(String(arg));
      return [url.pathname, Object.fromEntries(url.searchParams)];
    }),
  ).toEqual([
    ['/api/v1/prices', { ...filters, order_by: 'price,-date,-id', page: '2', size: '3' }],
    ['/api/v1/prices/stats', { ...filters, duplicate_of__isnull: 'true' }],
  ]);
  expect(data).toMatchObject({
    currency,
    sort_by: 'price',
    has_more: true,
    results: [
      {
        outcome: {
          status: 'ok',
          total: 44,
          skipped: 1,
          observations: [{ duplicate: true, amount: 2.709 }, { amount: 2.709 }],
        },
        summary: { status: 'ok', count: 42, min: 2.709, max: 4.99, avg: 3.88 },
      },
    ],
  });
});

it('spends every remaining slot on pages before summaries and preserves failures', async () => {
  fetchPage.mockImplementation(async () => Response.json(empty));
  const { data } = await call({
    barcodes: Array.from({ length: 11 }, (_, i) => String(1212 + i)),
    currency,
    include_summary: true,
  });
  expect(fetchPage).toHaveBeenCalledTimes(10);
  expect(data.unprocessed).toEqual(['1222']);
  expect(data.results).toHaveLength(10);
  for (const result of data.results)
    expect(result).toMatchObject({
      outcome: { status: 'ok', total: 0 },
      summary: {
        status: 'unread',
        reason: 'rate_limited',
        retryAfter: expect.any(Number),
        recovery: expect.stringContaining('Wait'),
      },
    });
});

it('keeps zero statistics separate from missing or refused summaries', async () => {
  for (let i = 0; i < 5; i++) fetchPage.mockResolvedValueOnce(Response.json(empty));
  fetchPage
    .mockResolvedValueOnce(
      Response.json({ price__count: 0, price__min: null, price__max: null, price__avg: null }),
    )
    .mockResolvedValueOnce(
      Response.json({ price__count: 1, price__min: null, price__max: null, price__avg: null }),
    )
    .mockResolvedValueOnce(new Response('secret', { status: 504 }))
    .mockResolvedValueOnce(Response.json({ detail: 'Invalid page.' }, { status: 404 }))
    .mockResolvedValueOnce(
      new Response('secret', { status: 429, headers: { 'Retry-After': '21' } }),
    );
  const { data, text } = await call({
    barcodes: ['1212', '1213', '1214', '1215', '1216'],
    currency,
    include_summary: true,
  });
  const summaries = data.results.map((r) => r.summary);
  expect(summaries[0]).toEqual({ status: 'ok', count: 0 });
  expect(summaries.slice(1)).toMatchObject([
    { status: 'unread', reason: 'upstream_error' },
    { status: 'unread', reason: 'upstream_timeout' },
    { status: 'unread', reason: 'upstream_rejected' },
    { status: 'unread', reason: 'rate_limited', retryAfter: 21 },
  ]);
  expect(text).not.toContain('secret');
});

it('rejects ambiguous selectors and incomparable summaries before spending a slot', async () => {
  for (const args of [
    {},
    { category_tag, barcodes },
    { barcodes, sort_by: 'price' },
    { barcodes, include_summary: true },
    { category_tag, currency, sort_by: 'price' },
    { category_tag, currency, include_summary: true },
    { barcodes, currency: '$' },
  ] satisfies z.input<typeof tool.input>[]) {
    const response = await runToolContract(tool, args);
    expect(response.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_arguments' } },
    });
    if (!('currency' in args || 'include_summary' in args || 'sort_by' in args)) {
      expect(response.content?.[0]).toMatchObject({
        text: expect.stringMatching(/barcodes.*category_tag/),
      });
    }
  }
  expect(fetchPage).not.toHaveBeenCalled();
});

it('checks only the first spelling on confirmed zero totals', async () => {
  fetchPage
    .mockResolvedValueOnce(Response.json(empty))
    .mockResolvedValueOnce(Response.json(empty))
    .mockResolvedValueOnce(Response.json({ ...empty, total: null }))
    .mockResolvedValueOnce(Response.json({ detail: 'Invalid page.' }, { status: 404 }))
    .mockResolvedValueOnce(new Response('refused', { status: 403 }))
    .mockResolvedValueOnce(
      Response.json({ ...empty, total: 1, items: [{ product_code: '1234567890123', price: 1 }] }),
    );
  const { data, text } = await call({
    barcodes: [
      '3 017620 422004',
      '03017620422004',
      '1234567',
      '0000001234567',
      '987654321984',
      '98765432198412',
      '9876543219842',
      '1234567890123',
    ],
  });
  expect(data.results.map((row) => row.check_digit_valid)).toEqual([
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  expect(text).toContain('check_digit_valid');
  expect(fetchPage).toHaveBeenCalledTimes(6);
});
