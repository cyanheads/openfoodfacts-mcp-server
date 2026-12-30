/**
 * @fileoverview Open Prices pages and summaries share a rolling request budget.
 * @module services/openprices/openprices-service
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { httpErrorFromResponse } from '@cyanheads/mcp-ts-core/utils';
import { getPricesConfig } from '@/config/server-config.js';
import { USER_AGENT } from '@/services/openfoodfacts/user-agent.js';

const Page = z.object({
  page: z.int().positive(),
  size: z.int().positive(),
  pages: z.int().nonnegative().nullish(),
  total: z.int().nonnegative().nullish(),
  items: z.array(z.unknown()),
});

const InvalidPage = z.object({ detail: z.literal('Invalid page.') });
const label = z.string().nullish();
const Statistics = z.union([
  z.object({
    price__count: z.literal(0),
    price__min: z.null(),
    price__max: z.null(),
    price__avg: z.null(),
  }),
  z
    .object({
      price__count: z.int().positive(),
      price__min: z.number(),
      price__max: z.number(),
      price__avg: z.number(),
    })
    .refine((row) => row.price__min <= row.price__max),
]);

// Project only fields about the observation, shop and package. Never forward nested records.
const Observation = z.object({
  type: z.unknown().optional(),
  product_code: label,
  price: z.number(),
  currency: label,
  date: z.iso.date().nullish(),
  price_is_discounted: z.boolean().nullish(),
  price_without_discount: z.number().nullish(),
  price_per: label,
  duplicate_of: z.number().nullish(),
  product: z
    .object({
      quantity: label,
      product_quantity: z.number().nullish(),
      product_quantity_unit: label,
    })
    .nullish(),
  location: z
    .object({
      osm_name: label,
      website_url: label,
      osm_address_city: label,
      osm_address_country_code: label,
    })
    .nullish(),
});

const CategoryFields = z.object({
  type: z.literal('CATEGORY').nullish(),
  category_tag: z.string(),
  origins_tags: z.array(z.string()).nullish(),
  labels_tags: z.array(z.string()).nullish(),
});

type Target = { product_code: string } | { category_tag: string };

interface Filters {
  country_code?: string | undefined;
  currency?: string | undefined;
  date_from?: string | undefined;
}

interface PriceQuery extends Filters {
  page: number;
  page_size: number;
  sort_by?: 'date' | 'price' | undefined;
}

function failure(
  reason: 'upstream_error' | 'upstream_timeout' | 'upstream_rejected' | 'rate_limited',
  retryAfter?: number,
) {
  return { status: 'failed' as const, reason, ...(retryAfter !== undefined && { retryAfter }) };
}

function readPage(body: unknown, target: Target, query: PriceQuery) {
  const envelope = Page.safeParse(body);
  if (!envelope.success) return failure('upstream_error');
  const { page, size, total, pages, items } = envelope.data;
  const offset = (page - 1) * size;
  if (
    page !== query.page ||
    size !== query.page_size ||
    items.length > size ||
    (pages != null && page > pages) ||
    (total != null && (offset + items.length > total || (items.length === 0 && total !== 0)))
  )
    return failure('upstream_error');

  const observations = items.flatMap((item) => {
    const parsed = Observation.safeParse(item);
    if (!parsed.success) return [];
    const row = parsed.data;
    let category: z.infer<typeof CategoryFields> | undefined;
    if ('category_tag' in target) {
      if (row.product_code != null) return [];
      category = CategoryFields.safeParse(item).data;
      if (category?.category_tag !== target.category_tag) return [];
    } else if (row.product_code !== target.product_code || row.type === 'CATEGORY') return [];
    if (query.currency && row.currency !== query.currency) return [];
    const { location, product } = row;
    const country = location?.osm_address_country_code;
    if (query.country_code && country?.toUpperCase() !== query.country_code) return [];
    if (query.date_from && (!row.date || row.date < query.date_from)) return [];
    // An online shop has no map record, so its website is the only name it has.
    const store = location?.osm_name || location?.website_url;
    const quantity =
      product?.quantity ||
      (product?.product_quantity != null && product.product_quantity_unit
        ? `${product.product_quantity} ${product.product_quantity_unit}`
        : undefined);
    return [
      {
        amount: row.price,
        ...(row.currency && { currency: row.currency }),
        ...(row.date && { date: row.date }),
        ...(row.price_is_discounted != null && { discounted: row.price_is_discounted }),
        ...(row.price_without_discount != null && {
          amount_before_discount: row.price_without_discount,
        }),
        ...(row.price_per && { price_per: row.price_per }),
        ...(category?.origins_tags && { origins_tags: category.origins_tags }),
        ...(category?.labels_tags && { labels_tags: category.labels_tags }),
        ...(store && { store }),
        ...(location?.osm_address_city && { city: location.osm_address_city }),
        ...(country && { country_code: country }),
        ...(quantity && { quantity }),
        ...(row.duplicate_of != null && { duplicate: true }),
      },
    ];
  });
  if (items.length && !observations.length) return failure('upstream_error');
  const skipped = items.length - observations.length;
  return {
    status: 'ok' as const,
    observations,
    ...(total != null && { total }),
    ...(pages != null && { pages }),
    ...(skipped && { skipped }),
  };
}

function createService({ baseUrl, requestsPerMinute }: ReturnType<typeof getPricesConfig>) {
  const recent: number[] = [];
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/api/v1/prices`;
  async function request(url: URL, signal: AbortSignal) {
    signal.throwIfAborted();
    const now = Date.now();
    while (recent[0] !== undefined && recent[0] <= now - 60_000) recent.shift();
    const oldest = recent[0];
    if (oldest !== undefined && recent.length >= requestsPerMinute) {
      return failure('rate_limited', Math.ceil((oldest + 60_000 - now) / 1000));
    }
    // A retry would spend a sibling's slot.
    recent.push(now);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    let body: unknown;
    let response: Response;
    try {
      response = await fetch(url, {
        signal: deadline,
        redirect: 'manual',
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      });
      if (!response.ok && response.status !== 404) {
        const error = await httpErrorFromResponse(response, {
          captureBody: false,
          service: 'Open Prices',
        });
        await response.body?.cancel();
        if (error.code === JsonRpcErrorCode.RateLimited) {
          const wait = error.data?.retryAfter;
          return failure('rate_limited', typeof wait === 'number' ? wait : undefined);
        }
        if (error.code === JsonRpcErrorCode.Timeout) return failure('upstream_timeout');
        return failure(
          response.status < 500 || response.status === 501 ? 'upstream_rejected' : 'upstream_error',
        );
      }
      body = await response.json();
    } catch (error) {
      signal.throwIfAborted();
      if (deadline.aborted || (error instanceof Error && error.name === 'TimeoutError'))
        return failure('upstream_timeout');
      if (error instanceof Error && error.name === 'AbortError') throw error;
      return failure('upstream_error');
    }
    signal.throwIfAborted();
    return { status: response.status, body };
  }

  function filter(url: URL, query: Filters) {
    if (query.country_code)
      url.searchParams.set('location__osm_address_country_code', query.country_code);
    if (query.date_from) url.searchParams.set('date__gte', query.date_from);
    if (query.currency) url.searchParams.set('currency', query.currency);
  }

  return {
    async page(target: Target, query: PriceQuery, signal: AbortSignal) {
      const url = new URL(endpoint);
      if ('product_code' in target) url.searchParams.set('product_code', target.product_code);
      else url.searchParams.set('category_tag', target.category_tag);
      url.searchParams.set('order_by', query.sort_by === 'price' ? 'price,-date,-id' : '-date,-id');
      url.searchParams.set('page', String(query.page));
      url.searchParams.set('size', String(query.page_size));
      filter(url, query);
      const result = await request(url, signal);
      if (result.status === 'failed') return result;
      if (result.status === 404) {
        return InvalidPage.safeParse(result.body).success
          ? { status: 'past_end' as const }
          : failure('upstream_rejected');
      }
      return readPage(result.body, target, query);
    },
    async summary(code: string, query: Filters & { currency: string }, signal: AbortSignal) {
      const url = new URL(`${endpoint}/stats`);
      url.searchParams.set('product_code', code);
      filter(url, query);
      url.searchParams.set('duplicate_of__isnull', 'true');
      const result = await request(url, signal);
      if (result.status === 'failed') return result;
      if (result.status === 404) return failure('upstream_rejected');
      const stats = Statistics.safeParse(result.body);
      if (!stats.success) return failure('upstream_error');
      const { price__count: count, price__min: min, price__max: max, price__avg: avg } = stats.data;
      return { status: 'ok' as const, count, ...(min !== null && { min, max, avg }) };
    },
  };
}

let service: ReturnType<typeof createService> | undefined;

/** Parse the independent Open Prices settings at startup. */
export function initOpenPricesService() {
  service = createService(getPricesConfig());
}

/** Shared across calls so the rolling budget counts every request this server sends. */
export function getOpenPricesService() {
  if (!service) throw new Error('Open Prices service has not been initialized.');
  return service;
}
