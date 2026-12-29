/**
 * @fileoverview Server-specific configuration for the Open Food Facts MCP server.
 * @module config/server-config
 */

import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

/**
 * Rate-limit defaults sit at the per-IP ceilings Open Food Facts publishes, not above them: 15
 * req/min for product reads (`GET /api/v2/product/…`) and 10 req/min for search
 * (`GET /api/v2/search`, which only tag-only searches call). The documented consequence of
 * exceeding either is an IP ban rather than a throttle, so there is no headroom to spend. A shared
 * outbound IP needs a lower number than the published one — that is what the env vars are for,
 * alongside operators running their own Product Opener instance who can raise them.
 *
 * Each number counts upstream HTTP requests, not tool calls: a slot is charged per attempt from
 * inside the retry boundary, so a retried request spends its own slot and the configured figure is
 * what Open Food Facts can actually see from this server. When a budget runs out mid-sequence the
 * retries stop and the caller gets the declared `rate_limited` failure with the wait until a slot
 * frees.
 *
 * The taxonomy and text-search tiers are covered by neither published figure: both call
 * search.openfoodfacts.org (search-a-licious), a separate deployment the published limits do not
 * name and for which no limit is documented. Each defaults to the search tier's figure as a
 * conservative stand-in, so by default that host sees at most 20 requests a minute from this server.
 */
const ServerConfigSchema = z.object({
  baseUrl: z
    .string()
    .default('https://world.openfoodfacts.org')
    .describe('Open Food Facts API base URL'),
  rateLimitProduct: z.coerce
    .number()
    .int()
    .min(1)
    .default(15)
    .describe('Product read rate limit (requests/min)'),
  rateLimitSearch: z.coerce
    .number()
    .int()
    .min(1)
    .default(10)
    .describe('Tag-only search rate limit (requests/min), for /api/v2/search'),
  rateLimitTextSearch: z.coerce
    .number()
    .int()
    .min(1)
    .default(10)
    .describe(
      'Text search requests per minute on search.openfoodfacts.org, covering queries, nutrient and ingredient filters, facets, exact facet filters, fallback after HTTP 503 and the index date probe.',
    ),
  rateLimitTaxonomy: z.coerce
    .number()
    .int()
    .min(1)
    .default(10)
    .describe('Taxonomy resolution rate limit (requests/min)'),
  clampLimits: z
    .stringbool()
    .default(true)
    .describe(
      'Serves an off_browse_taxonomy limit or off_search_products or off_get_prices page_size above the cap at the cap, with a notice saying so, instead of rejecting it. False advertises and enforces the caps.',
    ),
  /**
   * Unset means no mirror: no store opens and no refresh is scheduled. The `mirror:*` scripts build
   * the store, and they run only from a checkout or the Docker image, so the variable appears in no
   * npm-facing manifest.
   */
  mirrorPath: z
    .string()
    .min(1)
    .optional()
    .describe('Local export mirror store path (SQLite file); unset disables the mirror'),
});

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

/** Every field at its default: the config before `setup()` parses the environment. */
const SERVER_DEFAULTS: ServerConfig = ServerConfigSchema.parse({});

let _config: ServerConfig | undefined;

/** Lazy-parsed server config from environment variables. */
export function getServerConfig(): ServerConfig {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    baseUrl: 'OFF_BASE_URL',
    rateLimitProduct: 'OFF_RATE_LIMIT_PRODUCT',
    rateLimitSearch: 'OFF_RATE_LIMIT_SEARCH',
    rateLimitTextSearch: 'OFF_RATE_LIMIT_TEXT_SEARCH',
    rateLimitTaxonomy: 'OFF_RATE_LIMIT_TAXONOMY',
    clampLimits: 'OFF_CLAMP_LIMITS',
    mirrorPath: 'OFF_MIRROR_PATH',
  });
  return _config;
}

/**
 * The parsed config, or the defaults until something has parsed the environment. For code that can
 * run while modules load, such as a schema getter `tool()` reads: a parse there would fail outside
 * the startup error report, and under Node it would miss a `.env` that `createApp()` has not loaded.
 */
export function activeServerConfig(): ServerConfig {
  return _config ?? SERVER_DEFAULTS;
}

/** Open Prices runs independently. Its default budget allows one full batch per minute. */
export function getPricesConfig() {
  return parseEnvConfig(
    z.object({
      baseUrl: z.url({ protocol: /^https?$/ }).default('https://prices.openfoodfacts.org'),
      requestsPerMinute: z.coerce.number().int().positive().default(10),
    }),
    { baseUrl: 'OFF_PRICES_BASE_URL', requestsPerMinute: 'OFF_RATE_LIMIT_PRICES' },
  );
}
