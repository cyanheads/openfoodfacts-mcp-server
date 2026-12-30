/**
 * @fileoverview Open Prices transport, page validation and budget boundaries.
 * @module tests/services/openprices/openprices-service.test
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  getOpenPricesService,
  initOpenPricesService,
} from '@/services/openprices/openprices-service.js';

const code = '3017620422003';
const request = { page: 1, page_size: 20 };
const fetchPage = vi.fn<typeof fetch>();
const lookup = (signal = new AbortController().signal) =>
  getOpenPricesService().page({ product_code: code }, request, signal);

beforeEach(() => {
  vi.stubGlobal('fetch', fetchPage.mockReset());
  vi.stubEnv('OFF_RATE_LIMIT_PRICES', '1');
  vi.stubEnv('OFF_PRICES_BASE_URL', 'https://prices.example');
  initOpenPricesService();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('charges failed attempts and frees the slot exactly a minute later', async () => {
  vi.useFakeTimers();
  fetchPage
    .mockRejectedValueOnce(new TypeError('private network details'))
    .mockResolvedValueOnce(Response.json({ page: 1, size: 20, total: 0, pages: 1, items: [] }));
  expect(await lookup()).toEqual({ status: 'failed', reason: 'upstream_error' });
  vi.advanceTimersByTime(59_001);
  expect(await lookup()).toEqual({ status: 'failed', reason: 'rate_limited', retryAfter: 1 });
  expect(fetchPage).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(999);
  expect(await lookup()).toEqual({ status: 'ok', total: 0, pages: 1, observations: [] });
  expect(fetchPage).toHaveBeenCalledTimes(2);
  const [url, options] = fetchPage.mock.calls[0]!;
  expect(String(url)).toBe(
    'https://prices.example/api/v1/prices?product_code=3017620422003&order_by=-date%2C-id&page=1&size=20',
  );
  expect(new Headers(options?.headers).get('user-agent')).toMatch(/^openfoodfacts-mcp-server\//);
  expect(options?.redirect).toBe('manual');
});

it.each(['https://proxy.example/open-prices', 'https://proxy.example/open-prices/'])(
  'keeps the path of the configured base URL: %s',
  async (base) => {
    vi.stubEnv('OFF_PRICES_BASE_URL', base);
    initOpenPricesService();
    fetchPage.mockResolvedValueOnce(
      Response.json({ page: 1, size: 20, total: 0, pages: 1, items: [] }),
    );
    await lookup();
    expect(String(fetchPage.mock.calls[0]![0])).toMatch(
      /^https:\/\/proxy\.example\/open-prices\/api\/v1\/prices\?product_code=/,
    );
  },
);

it.each([
  { items: null },
  { items: [], page: 2 },
  { items: [], size: 100 },
  { items: [], total: 1 },
  { items: [{ product_code: code, price: 1 }], total: 0 },
  { items: [{ product_code: '1234', price: 2 }] },
  { items: [{ product_code: code, price: null }] },
  { items: [null, 'bad', {}] },
])('rejects an unreadable page %j without reporting zero', async (body) => {
  fetchPage.mockResolvedValueOnce(Response.json({ page: 1, size: 20, ...body }));
  expect(await lookup()).toEqual({ status: 'failed', reason: 'upstream_error' });
});

it('keeps a sparse observation without assigning a currency or date', async () => {
  fetchPage.mockResolvedValueOnce(
    Response.json({
      page: 1,
      size: 20,
      items: [
        {
          product_code: code,
          price: 1.01,
          date: null,
          currency: null,
          price_is_discounted: false,
          location: { osm_name: 'Cora' },
        },
        {
          product_code: code,
          price: 0,
          product: { product_quantity: 500, product_quantity_unit: 'g' },
        },
        {
          product_code: code,
          price: 1.19,
          duplicate_of: null,
          location: { type: 'ONLINE', osm_name: null, website_url: 'https://shop.example' },
        },
        { product_code: code, price: 1.19, duplicate_of: 383261 },
      ],
    }),
  );
  expect(await lookup()).toEqual({
    status: 'ok',
    observations: [
      { amount: 1.01, discounted: false, store: 'Cora' },
      { amount: 0, quantity: '500 g' },
      { amount: 1.19, store: 'https://shop.example' },
      { amount: 1.19, duplicate: true },
    ],
  });
});

it('distinguishes a timed out body from caller cancellation', async () => {
  const response = Response.json({});
  vi.spyOn(response, 'json').mockRejectedValue(new DOMException('expired', 'TimeoutError'));
  fetchPage.mockResolvedValueOnce(response);
  expect(await lookup()).toEqual({ status: 'failed', reason: 'upstream_timeout' });
});

it('propagates cancellation through the fetch and body read', async () => {
  const controller = new AbortController();
  const stop = new Error('stop');
  fetchPage.mockImplementationOnce(async (_, options) => {
    controller.abort(stop);
    options?.signal?.throwIfAborted();
    return Response.json({});
  });
  await expect(lookup(controller.signal)).rejects.toBe(stop);
  await expect(lookup(controller.signal)).rejects.toBe(stop);
  expect(fetchPage).toHaveBeenCalledTimes(1);
});
