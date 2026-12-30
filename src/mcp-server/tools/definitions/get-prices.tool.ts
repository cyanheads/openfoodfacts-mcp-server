/**
 * @fileoverview Open Prices observations by barcode or exact category, with optional barcode statistics.
 * @module mcp-server/tools/definitions/get-prices
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { hasCheckDigitMismatch } from '@/mcp-server/tools/barcode-check-digit.js';
import {
  BARCODE_CAP,
  barcodeAliases,
  barcodeList,
  groupBarcodes,
} from '@/mcp-server/tools/barcode-groups.js';
import { countInput, serveCount } from '@/mcp-server/tools/count-limit.js';
import { getOpenPricesService } from '@/services/openprices/openprices-service.js';
import { mdCodeFence } from '@/utils/markdown.js';

const PAGE_SIZE_CAP = 100;
const pageFields = {
  page: z.int().describe('Requested page, starting at 1.'),
  page_size: z.int().describe('Number of observations requested after clamping.'),
};

const observation = z
  .object({
    amount: z.number().describe('Observed price in the stated currency.'),
    currency: z
      .string()
      .optional()
      .describe(
        'Original currency code, when recorded. Do not compare an amount with unknown currency.',
      ),
    date: z
      .string()
      .optional()
      .describe('Observation date, YYYY-MM-DD. Open Prices can place undated entries first.'),
    discounted: z
      .boolean()
      .optional()
      .describe('Whether the observed price was discounted, if known.'),
    amount_before_discount: z
      .number()
      .optional()
      .describe('Undiscounted price in the same currency, when recorded.'),
    price_per: z.string().optional().describe('Pricing basis, when recorded.'),
    origins_tags: z
      .array(z.string().describe('Origin tag ID.'))
      .optional()
      .describe('Recorded origins of a category observation.'),
    labels_tags: z
      .array(z.string().describe('Label tag ID.'))
      .optional()
      .describe('Recorded labels such as en:organic on a category observation.'),
    store: z
      .string()
      .optional()
      .describe('Shop name, or website for an online shop, when recorded.'),
    city: z.string().optional().describe('Shop city, when recorded.'),
    country_code: z.string().optional().describe('Shop country code, when recorded.'),
    quantity: z
      .string()
      .optional()
      .describe('Package quantity from the product record, when known.'),
    duplicate: z
      .boolean()
      .optional()
      .describe(
        'True when Open Prices marks this as a repeat of another observation. Leave it out when counting or averaging.',
      ),
  })
  .describe('One recorded price without currency conversion.');

const failureReason = z.enum([
  'upstream_error',
  'upstream_timeout',
  'upstream_rejected',
  'rate_limited',
]);

const pageOutcome = z
  .discriminatedUnion('status', [
    z
      .object({
        status: z.literal('ok').describe('The requested page was read.'),
        total: z
          .int()
          .optional()
          .describe(
            'Matching observations across pages, including any unreadable rows. Unknown when absent.',
          ),
        pages: z
          .int()
          .optional()
          .describe(
            'Page count reported by Open Prices, if known. Only pages through 500 are accessible.',
          ),
        observations: z
          .array(observation)
          .describe(
            'Readable observations in Open Prices order. Only total 0 confirms no matches.',
          ),
        skipped: z
          .int()
          .optional()
          .describe('Unreadable or mismatched observations excluded on this page, if any.'),
      })
      .describe('A page returned by Open Prices.'),
    z
      .object({
        status: z.literal('past_end').describe('Page past the end. Total unknown. Try page 1.'),
      })
      .describe('Open Prices reported an invalid page.'),
    z
      .object({
        status: z.literal('failed').describe('No usable page. Counts and coverage unknown.'),
        reason: failureReason.describe('Why this price lookup failed.'),
        recovery: z.string().describe('Next step for this lookup.'),
        retryAfter: z.int().optional().describe('Seconds to wait before retrying, when known.'),
      })
      .describe('One failed lookup. Other lookups retain their results.'),
  ])
  .meta({ id: 'OpenPricesPage', description: 'Outcome for this page.' });

const summary = z
  .discriminatedUnion('status', [
    z
      .object({
        status: z.literal('ok').describe('The statistics request succeeded.'),
        count: z
          .int()
          .describe('Matching observations excluding marked duplicates across all pages.'),
        min: z.number().optional().describe('Lowest recorded price when count is positive.'),
        max: z.number().optional().describe('Highest recorded price when count is positive.'),
        avg: z.number().optional().describe('Mean reported by Open Prices when count is positive.'),
      })
      .describe('Statistics for the requested currency and filters.'),
    z
      .object({
        status: z
          .literal('unread')
          .describe('Statistics unavailable. The page outcome stands independently.'),
        reason: failureReason.describe('Why statistics could not be read.'),
        recovery: z.string().describe('How to retry this summary.'),
        retryAfter: z
          .int()
          .optional()
          .describe('Wait this many seconds before requesting statistics again.'),
      })
      .describe('A failed attempt to read statistics.'),
  ])
  .optional()
  .describe('Per-product statistics, only when requested.');

/** Read a separate page for each product so high coverage cannot crowd out a sibling. */
export const offGetPricesTool = tool('off_get_prices', {
  title: 'Get Observed Food Prices',
  description:
    'Look up shelf and receipt prices from Open Prices. Supply either barcodes (one page per product) or category_tag for loose goods. Compare only the same known currency, package size and pricing basis. Categories can mix KILOGRAM, UNIT and LITER even in one currency. Coverage varies by product or category, country and date. Missing observations say nothing about availability. Cite Open Prices by Open Food Facts.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z
    .object({
      barcodes: barcodeList(1)
        .optional()
        .describe(
          `Supply 1–100 barcodes such as ["3017620422003"]. Fetch the first ${BARCODE_CAP} distinct products. Leading-zero aliases share a lookup except possible GS1 codes starting with 01 followed by at least 14 digits, which are read literally.`,
        ),
      category_tag: z
        .string()
        .trim()
        .regex(
          /^[a-zA-Z]{2}:[^\s,|:]+$/,
          'Use one category ID from off_browse_taxonomy, such as en:tomatoes.',
        )
        .optional()
        .describe(
          'Exact category ID from off_browse_taxonomy (facet categories), such as en:tomatoes. Excludes subcategories like en:cherry-tomatoes and packaged products tagged as tomatoes.',
        ),
      currency: z
        .string()
        .trim()
        .regex(/^[a-zA-Z]{3}$/)
        .toUpperCase()
        .optional()
        .describe('Three-letter ISO 4217 currency code, e.g. EUR. Omit for all currencies.'),
      sort_by: z
        .enum(['date', 'price'])
        .default('date')
        .describe(
          'Date puts undated entries first when present, then newest first with descending observation ID for ties. Price requires barcodes and currency and sorts cheapest first, then by date and ID. Pair price with date_from to exclude old offers.',
        ),
      include_summary: z
        .boolean()
        .default(false)
        .describe(
          'Request min, max, average and count for each barcode in one currency, excluding repeats. Each summary costs one extra request from the shared Open Prices budget after the page reads.',
        ),
      country_code: z
        .string()
        .trim()
        .regex(/^[a-zA-Z]{2}$/)
        .toUpperCase()
        .optional()
        .describe(
          'Two-letter shop country code, e.g. FR. Leaves out online shops, which record no country. Omit for all countries.',
        ),
      date_from: z.iso
        .date()
        .refine((date) => !date.startsWith('0000'), 'Use a date from year 0001.')
        .optional()
        .describe(
          'Inclusive first observation date, YYYY-MM-DD. Leaves out undated observations. Omit for all dates.',
        ),
      page: z
        .int()
        .min(1)
        .max(500)
        .default(1)
        .describe('Page for each barcode or the category, 1–500. Defaults to 1.'),
      page_size: countInput({
        field: 'page_size',
        default: 20,
        max: PAGE_SIZE_CAP,
        overMax: 'Send page_size at most 100 and advance page for more observations.',
        describe: (clamping) =>
          `Observations per page, default 20. ${clamping ? 'Larger requests than 100 are served at 100 with a notice.' : 'Maximum 100.'}`,
      }),
    })
    .refine(
      ({ barcodes, category_tag }) => Boolean(barcodes) !== Boolean(category_tag),
      'Supply exactly one of barcodes or category_tag.',
    )
    .refine(
      ({ category_tag, sort_by, include_summary, currency }) =>
        (!include_summary && sort_by === 'date') || (!category_tag && Boolean(currency)),
      'Price sorting and include_summary require barcodes and currency. Categories can mix units.',
    ),
  output: z.object({
    currency: z.string().optional().describe('Currency filter, if supplied.'),
    sort_by: z
      .literal('price')
      .optional()
      .describe('Present for cheapest-first ordering. Otherwise ordered by date.'),
    category: z
      .object({
        category_tag: z.string().describe('Exact category requested.'),
        page: z.int().describe('Requested category page number.'),
        page_size: z.int().describe('Effective category page size.'),
        outcome: pageOutcome,
      })
      .optional()
      .describe('Category lookup, present only when results is empty.'),
    country_code: z.string().optional().describe('Shop country filter, if supplied.'),
    date_from: z.string().optional().describe('Inclusive start date, if supplied.'),
    results: z
      .array(
        z
          .object({
            barcode: z.string().describe('First input spelling, with spacing removed.'),
            product_code: z.string().describe('Normalized code used for the Open Prices lookup.'),
            check_digit_valid: z
              .literal(false)
              .optional()
              .describe(
                'The first spelling has 12–14 digits and failed the GS1 check with zero matching prices. Reread all digits. This cannot establish whether a product exists.',
              ),
            ...pageFields,
            outcome: pageOutcome,
            summary,
          })
          .describe('One barcode lookup.'),
      )
      .describe('One outcome per selected barcode, in first-seen order.'),
    aliases: barcodeAliases,
    has_more: z
      .boolean()
      .optional()
      .describe(
        'Whether any lookup has a later page, even beyond page 500. Absent if no later page is confirmed and some counts are unknown. At page 500, narrow the filters or increase page_size and restart at page 1.',
      ),
    unprocessed: z
      .array(z.string().describe('First spelling of an unprocessed code.'))
      .optional()
      .describe('Distinct barcodes past the tenth. Request these in another call.'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe('Page size adjustment, incomplete coverage or guidance for empty pages.'),
  },
  errors: [
    {
      reason: 'upstream_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      retryable: true,
      when: 'Open Prices is unavailable or returns an unreadable page or summary',
      recovery: 'Retry only the failed lookup after a brief pause.',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      retryable: true,
      when: 'Open Prices times out during a lookup',
      recovery: 'Retry the timed out lookup. For a page, use a smaller page_size.',
    },
    {
      reason: 'upstream_rejected',
      code: JsonRpcErrorCode.InternalError,
      thrownBy: 'service',
      retryable: false,
      when: 'Open Prices refuses the lookup or redirects it',
      recovery:
        'Check the barcode or category and the filters. If both are right, Open Prices is refusing this server and a repeat will fail too.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      retryable: true,
      when: 'The local Open Prices budget is exhausted or Open Prices returns HTTP 429',
      recovery:
        'Wait retryAfter seconds or about a minute if absent, then retry only the affected lookups in smaller batches.',
    },
  ],
  async handler(input, ctx) {
    const lookup = getOpenPricesService();
    const { selected, aliases, unprocessed } = groupBarcodes(input.barcodes ?? []);
    const page_size = serveCount(ctx, {
      tool: 'off_get_prices',
      requested: input.page_size,
      cap: PAGE_SIZE_CAP,
    });
    const { country_code, date_from, page, category_tag, currency, sort_by } = input;
    const filters = {
      ...(country_code && { country_code }),
      ...(date_from && { date_from }),
      ...(currency && { currency }),
    };
    const query = { ...filters, page, page_size, sort_by };
    const readPage = async (target: Parameters<typeof lookup.page>[0]) => {
      const outcome = await lookup.page(target, query, ctx.signal);
      return {
        page,
        page_size,
        outcome:
          outcome.status === 'failed'
            ? { ...outcome, recovery: ctx.recoveryFor(outcome.reason).recovery.hint }
            : outcome,
      };
    };
    const category = category_tag
      ? { category_tag, ...(await readPage({ category_tag })) }
      : undefined;
    const pagesByCode = await Promise.all(
      selected.map(async ({ barcode, key: product_code }) => {
        const result = await readPage({ product_code });
        const missing = result.outcome.status === 'ok' && result.outcome.total === 0;
        return {
          barcode,
          product_code,
          ...result,
          ...(missing && hasCheckDigitMismatch(barcode) && { check_digit_valid: false as const }),
        };
      }),
    );
    ctx.signal.throwIfAborted();
    // A full batch has first claim on all ten default slots, even when summaries are requested.
    const results = await Promise.all(
      pagesByCode.map(async (result) => {
        if (!input.include_summary || !currency) return result;
        const stats = await lookup.summary(
          result.product_code,
          { ...filters, currency },
          ctx.signal,
        );
        return {
          ...result,
          summary:
            stats.status === 'failed'
              ? {
                  ...stats,
                  status: 'unread' as const,
                  recovery: ctx.recoveryFor(stats.reason).recovery.hint,
                }
              : stats,
        };
      }),
    );
    ctx.signal.throwIfAborted();
    const notices: string[] = [];
    if (page_size !== input.page_size)
      notices.push(
        `Requested page_size ${input.page_size} exceeds the cap. Using ${page_size} per page.`,
      );
    const outcomes = category ? [category.outcome] : results.map(({ outcome }) => outcome);
    const pages = outcomes.filter((outcome) => outcome.status === 'ok');
    if (outcomes.some((r) => r.status === 'past_end'))
      notices.push('For past_end, retry page 1 to check the total.');
    if (pages.some((p) => p.observations.some((o) => !o.date || !o.currency)))
      notices.push(
        'Some dates or currencies are unknown. Undated observations can appear first. Compare only amounts in the same known currency.',
      );
    if (pages.some((p) => p.skipped))
      notices.push(
        'Some observations were unreadable or did not match. See skipped for the count.',
      );
    if (pages.some((p) => !p.observations.length))
      notices.push(
        'An empty page says nothing about availability. Check the barcode or category or broaden the filters. Only total 0 confirms no matches.',
      );
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    const more = outcomes.map((result) => {
      if (result.status === 'past_end') return false;
      if (result.status === 'failed') return null;
      if (result.pages !== undefined) return page < result.pages;
      return result.total === undefined ? null : page * page_size < result.total;
    });
    const has_more = more.includes(true) || (more.includes(null) ? undefined : false);
    return {
      ...filters,
      ...(sort_by === 'price' && { sort_by }),
      ...(category && { category }),
      results,
      ...(has_more !== undefined && { has_more }),
      ...(aliases.length && { aliases }),
      ...(unprocessed.length && { unprocessed }),
    };
  },
  // A fenced record keeps contributor-entered store and quantity text lossless, including line breaks.
  format: (result) => [
    { type: 'text', text: `## Open Prices\n\n${mdCodeFence(JSON.stringify(result))}` },
  ],
});
