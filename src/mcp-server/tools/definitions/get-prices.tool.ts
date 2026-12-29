/**
 * @fileoverview Independent pages of Open Prices observations by barcode.
 * @module mcp-server/tools/definitions/get-prices
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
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
  barcode: z.string().describe('First input spelling, with spacing removed.'),
  product_code: z.string().describe('Normalized code used for the Open Prices lookup.'),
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

/** Read a separate page for each product so high coverage cannot crowd out a sibling. */
export const offGetPricesTool = tool('off_get_prices', {
  title: 'Get Observed Food Prices',
  description:
    'Look up shelf and receipt prices from Open Prices by barcode. Each product has its own page. Undated observations can precede dated observations, which run newest first with descending observation ID for ties. Keep currencies and package sizes separate. Coverage varies by product, country and date. Missing observations say nothing about availability. Cite Open Prices by Open Food Facts.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    barcodes: barcodeList(1).describe(
      `Supply 1–100 barcodes such as ["3017620422003"]. Fetch the first ${BARCODE_CAP} distinct products. Leading-zero aliases share a lookup except possible GS1 codes starting with 01 followed by at least 14 digits, which are read literally.`,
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
      .describe('Page to retrieve separately for each barcode, 1–500. Defaults to 1.'),
    page_size: countInput({
      field: 'page_size',
      default: 20,
      max: PAGE_SIZE_CAP,
      overMax: 'Send page_size at most 100 and advance page for more observations.',
      describe: (clamping) =>
        `Observations per barcode, default 20. ${clamping ? 'Larger requests than 100 are served at 100 with a notice.' : 'Maximum 100.'}`,
    }),
  }),
  output: z.object({
    country_code: z.string().optional().describe('Shop country filter, if supplied.'),
    date_from: z.string().optional().describe('Inclusive start date, if supplied.'),
    results: z
      .array(
        z
          .object({
            ...pageFields,
            outcome: z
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
                      .describe(
                        'Unreadable or mismatched observations excluded on this page, if any.',
                      ),
                  })
                  .describe('A page returned by Open Prices.'),
                z
                  .object({
                    status: z
                      .literal('past_end')
                      .describe('Page past the end. Total unknown. Try page 1.'),
                  })
                  .describe('Open Prices reported an invalid page.'),
                z
                  .object({
                    status: z
                      .literal('failed')
                      .describe('No usable page. Counts and coverage unknown.'),
                    reason: z
                      .enum([
                        'upstream_error',
                        'upstream_timeout',
                        'upstream_rejected',
                        'rate_limited',
                      ])
                      .describe('Why this price lookup failed.'),
                    recovery: z.string().describe('Next step for this barcode.'),
                    retryAfter: z
                      .int()
                      .optional()
                      .describe('Seconds to wait before retrying, when known.'),
                  })
                  .describe('One failed lookup. Other products retain their results.'),
              ])
              .describe('Outcome for this page.'),
          })
          .describe('One barcode lookup.'),
      )
      .describe('One outcome per selected barcode, in first-seen order.'),
    aliases: barcodeAliases,
    has_more: z
      .boolean()
      .optional()
      .describe(
        'Whether any product has a later page, even beyond page 500. Absent if no later page is confirmed and some counts are unknown. At page 500, narrow the filters or increase page_size and restart at page 1.',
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
      when: 'Open Prices is unavailable or returns an unreadable page for a barcode',
      recovery: 'Retry only the failed barcode after a brief pause.',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      thrownBy: 'service',
      retryable: true,
      when: 'Open Prices times out for a barcode',
      recovery: 'Retry the timed out barcode with a smaller page_size.',
    },
    {
      reason: 'upstream_rejected',
      code: JsonRpcErrorCode.InternalError,
      thrownBy: 'service',
      retryable: false,
      when: 'Open Prices refuses the lookup or redirects it',
      recovery:
        'Check the barcode and filters. If both are right, Open Prices is refusing this server and a repeat will fail too.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      retryable: true,
      when: 'The local Open Prices budget is exhausted or Open Prices returns HTTP 429',
      recovery:
        'Wait retryAfter seconds or about a minute if absent, then retry only the affected barcodes.',
    },
  ],
  async handler(input, ctx) {
    const lookup = getOpenPricesService();
    const { selected, aliases, unprocessed } = groupBarcodes(input.barcodes);
    const page_size = serveCount(ctx, {
      tool: 'off_get_prices',
      requested: input.page_size,
      cap: PAGE_SIZE_CAP,
    });
    const { country_code, date_from, page } = input;
    const filters = { ...(country_code && { country_code }), ...(date_from && { date_from }) };
    const query = { ...filters, page, page_size };
    const results = await Promise.all(
      selected.map(async ({ barcode, key }) => {
        const outcome = await lookup(key, query, ctx.signal);
        return {
          barcode,
          product_code: key,
          page,
          page_size,
          outcome:
            outcome.status === 'failed'
              ? { ...outcome, recovery: ctx.recoveryFor(outcome.reason).recovery.hint }
              : outcome,
        };
      }),
    );
    ctx.signal.throwIfAborted();
    const notices: string[] = [];
    if (page_size !== input.page_size)
      notices.push(
        `Requested page_size ${input.page_size} exceeds the cap. Using ${page_size} per barcode.`,
      );
    const outcomes = results.map(({ outcome }) => outcome);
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
        'An empty page says nothing about availability. Check the barcode or broaden the filters. Only total 0 confirms no matches.',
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
