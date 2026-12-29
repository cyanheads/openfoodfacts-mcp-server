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
