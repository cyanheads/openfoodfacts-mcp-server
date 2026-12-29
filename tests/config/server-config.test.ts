/**
 * @fileoverview Regression tests for the server config rate-limit defaults — pins each tier to the
 * per-IP ceiling Open Food Facts publishes (GH issue #21) and covers the env override an operator
 * needs on a shared outbound IP — for `OFF_CLAMP_LIMITS`, and for `OFF_MIRROR_PATH`, whose absence
 * keeps the mirror off.
 * @module tests/config/server-config.test
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
/** Load the framework dependency graph during collection, outside an individual test's deadline. */
import { getPricesConfig } from '@/config/server-config.js';

/** Every env var the config reads. Cleared per case so a caller's shell cannot colour a default. */
const CONFIG_ENV_VARS = [
  'OFF_BASE_URL',
  'OFF_PRICES_BASE_URL',
  'OFF_RATE_LIMIT_PRICES',
  'OFF_RATE_LIMIT_PRODUCT',
  'OFF_RATE_LIMIT_SEARCH',
  'OFF_RATE_LIMIT_TEXT_SEARCH',
  'OFF_RATE_LIMIT_TAXONOMY',
  'OFF_CLAMP_LIMITS',
  'OFF_MIRROR_PATH',
] as const;

/**
 * Imports a fresh copy of the config module and parses it. `getServerConfig` memoizes its result,
 * so each case needs its own module instance to observe the environment it just set.
 */
async function loadConfig() {
  vi.resetModules();
  const { getServerConfig } = await import('@/config/server-config.js');
  return getServerConfig();
}

describe('getServerConfig rate-limit defaults', () => {
  beforeEach(() => {
    for (const name of CONFIG_ENV_VARS) vi.stubEnv(name, undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('defaults product reads to the 15 req/min Open Food Facts publishes', async () => {
    // Open Food Facts documents 15 req/min/IP for `GET /api/v*/product` and answers an overrun
    // with an IP ban rather than a throttle, so the default must never sit above that ceiling.
    const config = await loadConfig();
    expect(config.rateLimitProduct).toBe(15);
  });

  it('defaults search to the 10 req/min Open Food Facts publishes', async () => {
    const config = await loadConfig();
    expect(config.rateLimitSearch).toBe(10);
  });

  it('keeps the prices host and budget independent of food reads', () => {
    vi.stubEnv('OFF_BASE_URL', 'https://food.example');
    vi.stubEnv('OFF_RATE_LIMIT_PRODUCT', '1');
    expect(getPricesConfig()).toEqual({
      baseUrl: 'https://prices.openfoodfacts.org',
      requestsPerMinute: 10,
    });
    vi.stubEnv('OFF_PRICES_BASE_URL', 'https://prices.example');
    vi.stubEnv('OFF_RATE_LIMIT_PRICES', '4');
    expect(getPricesConfig()).toEqual({ baseUrl: 'https://prices.example', requestsPerMinute: 4 });
  });

  it.each(['http://127.0.0.1:9999', 'http://localhost:9999', 'http://prices-proxy:8080/open'])(
    'accepts a prices host that is not a public domain: %s',
    (value) => {
      vi.stubEnv('OFF_PRICES_BASE_URL', value);
      expect(getPricesConfig().baseUrl).toBe(value);
    },
  );

  it.each([
    ['OFF_PRICES_BASE_URL', 'file:///prices'],
    ['OFF_PRICES_BASE_URL', 'prices.example'],
    ['OFF_RATE_LIMIT_PRICES', '0'],
  ])('rejects invalid %s', (name, value) => {
    vi.stubEnv(name, value);
    expect(getPricesConfig).toThrow(name);
  });

  it('defaults taxonomy resolution to 10 req/min', async () => {
    // search.openfoodfacts.org carries no published limit; the tier tracks the search figure as a
    // conservative stand-in rather than mirroring a documented number.
    const config = await loadConfig();
    expect(config.rateLimitTaxonomy).toBe(10);
  });

  it('defaults text search to 10 req/min', async () => {
    // Text searches call search.openfoodfacts.org, which the published 10 req/min does not name;
    // the tier takes the taxonomy tier's conservative stand-in.
    const config = await loadConfig();
    expect(config.rateLimitTextSearch).toBe(10);
  });

  it('lets an operator lower the product budget for a shared outbound IP', async () => {
    vi.stubEnv('OFF_RATE_LIMIT_PRODUCT', '5');
    const config = await loadConfig();
    expect(config.rateLimitProduct).toBe(5);
  });

  it('reads each search budget from its own variable', async () => {
    vi.stubEnv('OFF_RATE_LIMIT_SEARCH', '4');
    vi.stubEnv('OFF_RATE_LIMIT_TEXT_SEARCH', '3');
    const config = await loadConfig();
    expect(config.rateLimitSearch).toBe(4);
    expect(config.rateLimitTextSearch).toBe(3);
  });

  it.each([
    'OFF_RATE_LIMIT_PRODUCT',
    'OFF_RATE_LIMIT_SEARCH',
    'OFF_RATE_LIMIT_TEXT_SEARCH',
    'OFF_RATE_LIMIT_TAXONOMY',
  ])('rejects %s below one request per minute', async (name) => {
    vi.stubEnv(name, '0');
    await expect(loadConfig()).rejects.toThrow(name);
  });
});

describe('getServerConfig clamp switch', () => {
  beforeEach(() => {
    for (const name of CONFIG_ENV_VARS) vi.stubEnv(name, undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([
    [undefined, true],
    ['', true],
    ['true', true],
    ['false', false],
    ['0', false],
  ])('reads OFF_CLAMP_LIMITS %j as %j', async (value, expected) => {
    vi.stubEnv('OFF_CLAMP_LIMITS', value);
    const config = await loadConfig();
    expect(config.clampLimits).toBe(expected);
  });

  it('rejects an OFF_CLAMP_LIMITS that is no boolean', async () => {
    vi.stubEnv('OFF_CLAMP_LIMITS', 'sometimes');
    await expect(loadConfig()).rejects.toThrow('OFF_CLAMP_LIMITS');
  });

  it('serves the defaults to code that runs before the environment is parsed', async () => {
    vi.stubEnv('OFF_CLAMP_LIMITS', 'false');
    vi.resetModules();
    const { activeServerConfig, getServerConfig } = await import('@/config/server-config.js');
    expect(activeServerConfig().clampLimits).toBe(true);
    getServerConfig();
    expect(activeServerConfig().clampLimits).toBe(false);
  });
});

describe('getServerConfig mirror path', () => {
  beforeEach(() => {
    for (const name of CONFIG_ENV_VARS) vi.stubEnv(name, undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('leaves the mirror off when OFF_MIRROR_PATH is unset', async () => {
    const config = await loadConfig();
    expect(config.mirrorPath).toBeUndefined();
  });

  it('reads a blank OFF_MIRROR_PATH, as a host forwards an option left empty, as unset', async () => {
    vi.stubEnv('OFF_MIRROR_PATH', '');
    const config = await loadConfig();
    expect(config.mirrorPath).toBeUndefined();
  });

  it('takes the store path OFF_MIRROR_PATH names', async () => {
    vi.stubEnv('OFF_MIRROR_PATH', '/usr/src/app/.mirror/openfoodfacts.sqlite');
    const config = await loadConfig();
    expect(config.mirrorPath).toBe('/usr/src/app/.mirror/openfoodfacts.sqlite');
  });
});
