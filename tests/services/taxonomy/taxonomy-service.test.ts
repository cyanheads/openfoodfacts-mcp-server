/**
 * @fileoverview Tests for the tag-value canonicalizer the text search path runs every tag filter
 * through (GH issue #39), the IDs a brand is sent under on each search path (GH issue #98), what a
 * tag value must hold to be sent (GH issue #118), the IDs the live search reads as one tag (GH issue
 * #126),
 * offline-sample and live-autocomplete resolution under the
 * exact-match rule, best-effort fallback (timed-out answers from GH issue #68, the retry deadline
 * from GH issue #72), the in-process cache, and caller cancellation (GH issue #60), including the
 * deadline of a caller that restarts a cancelled shared lookup (GH issue #75). Driven through
 * the real OpenFoodFactsService with a stubbed global fetch, so the rate limiter, retry
 * classification, and option parsing on the lookup path all run.
 * @module tests/services/taxonomy/taxonomy-service.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, type MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenFoodFactsService } from '@/services/openfoodfacts/openfoodfacts-service.js';
import { brandKey, brandKeys } from '@/services/taxonomy/brand-keys.js';
import { namesTag, tagIdOf } from '@/services/taxonomy/tag-id.js';
import { readTagOperators } from '@/services/taxonomy/tag-operators.js';
import {
  brandLiveIds,
  brandTextIds,
  namesBrand,
  slugTagValue,
  TaxonomyService,
  taxonomyLiveIds,
  taxonomyTextIds,
} from '@/services/taxonomy/taxonomy-service.js';
import {
  AUTOCOMPLETE_CREME,
  AUTOCOMPLETE_PLANT_BASED,
  AUTOCOMPLETE_TIMED_OUT,
} from '../../fixtures/upstream-envelopes.js';

/** Wrap a body + status in a minimal Response-like mock, as a real fetch would resolve. */
function mockResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response;
}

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

/** Whether a stubbed request asks for the known-present check's term. */
function asksKnownTerm(input: unknown): boolean {
  const url = new URL(String(input));
  return KNOWN_TERMS[url.searchParams.get('taxonomy_names') ?? ''] === url.searchParams.get('q');
}

/**
 * Stub the autocomplete endpoint with a fixed option list, from a vocabulary that answers: an
 * empty list is a genuine miss, so the check that follows it is answered with the known tag.
 */
function stubOptions(options: { id: string; text: string; name?: string }[]): void {
  global.fetch = vi.fn(async (input: unknown) =>
    mockResponse({
      took: 1,
      timed_out: false,
      options:
        options.length === 0 && asksKnownTerm(input)
          ? [{ id: 'en:known', text: 'Known', name: 'Known' }]
          : options,
    }),
  );
}

/** Stub the autocomplete endpoint as a vocabulary that answers nothing, its known term included. */
function stubSilentVocabulary(): void {
  global.fetch = vi.fn(async () => mockResponse({ took: 1, timed_out: false, options: [] }));
}

/** The autocomplete URL the stubbed fetch received on a given call. */
function lookupUrl(call = 0): URL {
  return new URL(String(vi.mocked(global.fetch).mock.calls[call]?.[0]));
}

/** The autocomplete `q` of every lookup sent, in order. */
function sentTerms(): (string | null)[] {
  return vi
    .mocked(global.fetch)
    .mock.calls.map(([url]) => new URL(String(url)).searchParams.get('q'));
}

/** Run a call to settlement with the retry backoff collapsed onto fake timers. */
async function onFakeTimers<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  try {
    const pending = run();
    pending.catch(() => undefined);
    await vi.runAllTimersAsync();
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

/** A taxonomy service over a real Open Food Facts client with the given taxonomy budget. */
function makeTaxonomy(rateLimitTaxonomy = 100): TaxonomyService {
  return new TaxonomyService(
    new OpenFoodFactsService({
      baseUrl: 'https://world.openfoodfacts.org',
      rateLimitProduct: 100,
      rateLimitSearch: 100,
      rateLimitTextSearch: 100,
      rateLimitTaxonomy,
      clampLimits: true,
    }),
  );
}

describe('TaxonomyService.canonicalizeTag', () => {
  const globalFetch = global.fetch;
  let taxonomy: TaxonomyService;
  let ctx: ReturnType<typeof createMockContext>;

  beforeEach(() => {
    taxonomy = makeTaxonomy();
    ctx = createMockContext();
    stubOptions([]);
  });

  afterEach(() => {
    global.fetch = globalFetch;
    vi.restoreAllMocks();
  });

  describe('offline sample', () => {
    it.each([
      ['labels', 'en:organic', 'en:organic'],
      ['labels', 'EN:Organic', 'en:organic'],
      ['labels', 'Organic', 'en:organic'],
      ['labels', ' fair trade ', 'en:fair-trade'],
      ['countries', 'United States', 'en:united-states'],
      ['allergens', 'en:peanuts', 'en:peanuts'],
      ['categories', 'en:breakfast-cereals', 'en:breakfast-cereals'],
      // By display name alone, since neither value slugs to the ID; the second reads the name's
      // hyphen ("Mono- and diglycerides") as a space.
      ['additives', 'E330 citric acid', 'en:e330'],
      ['additives', 'e471 mono and diglycerides of fatty acids', 'en:e471'],
    ] as const)('resolves %s %j to %s without a lookup', async (facet, input, id) => {
      await expect(taxonomy.canonicalizeTag(facet, input, ctx)).resolves.toEqual({
        value: id,
        resolution: 'vocabulary',
      });
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('does not resolve through a browse alias, which is wider than a synonym', async () => {
      // "shellfish" finds en:crustaceans when browsing, but it is not the tag's name.
      await expect(taxonomy.canonicalizeTag('allergens', 'shellfish', ctx)).resolves.toEqual({
        value: 'en:shellfish',
        resolution: 'normalized',
        reason: 'no_match',
      });
      // The empty answer is a miss once the vocabulary answers its known term.
      expect(sentTerms()).toEqual(['shellfish', 'kiwi', 'shellfish']);
    });
  });

  describe('live autocomplete', () => {
    it('accepts an exact origin synonym but leaves its prefix unconfirmed', async () => {
      stubOptions([{ id: 'en:italy', text: 'Italia', name: 'Italy' }]);
      expect(await taxonomy.canonicalizeTag('origins', 'ital', ctx)).toEqual({
        resolution: 'normalized',
        value: 'en:ital',
        reason: 'no_match',
      });
      expect(await taxonomy.canonicalizeTag('origins', 'Italia', ctx)).toEqual({
        resolution: 'vocabulary',
        value: 'en:italy',
      });
      expect(lookupUrl().searchParams.get('taxonomy_names')).toBe('origins');
    });

    it('accepts the option whose name equals the value — a synonym (live response for "US")', async () => {
      stubOptions([
        { id: 'en:united-states', text: 'US' },
        { id: 'en:soviet-union', text: 'USSR' },
      ]);

      await expect(taxonomy.canonicalizeTag('countries', 'US', ctx)).resolves.toEqual({
        value: 'en:united-states',
        resolution: 'vocabulary',
      });
      const url = lookupUrl();
      expect(url.pathname).toBe('/autocomplete');
      expect(url.searchParams.get('taxonomy_names')).toBe('countries');
      expect(url.searchParams.get('q')).toBe('US');
    });

    it('strips the language prefix to look up a singular (live response for "peanut")', async () => {
      stubOptions([{ id: 'en:peanuts', text: 'peanut' }]);

      await expect(taxonomy.canonicalizeTag('allergens', 'en:peanut', ctx)).resolves.toEqual({
        value: 'en:peanuts',
        resolution: 'vocabulary',
      });
      expect(lookupUrl().searchParams.get('taxonomy_names')).toBe('allergens');
      expect(lookupUrl().searchParams.get('q')).toBe('peanut');
    });

    it('reads hyphens as spaces when comparing a value to an option name', async () => {
      stubOptions([
        { id: 'en:soy-sauce-mixes', text: 'Soy sauce mixes' },
        { id: 'en:soy-sauces', text: 'Soy sauce' },
      ]);

      await expect(taxonomy.canonicalizeTag('categories', 'en:soy-sauce', ctx)).resolves.toEqual({
        value: 'en:soy-sauces',
        resolution: 'vocabulary',
      });
      expect(lookupUrl().searchParams.get('q')).toBe('soy sauce');
    });

    it('accepts the option whose ID equals the value ahead of a name match', async () => {
      stubOptions([
        { id: 'en:hummus-dips', text: 'Hummus' },
        { id: 'en:hummus', text: 'Hummus spreads' },
      ]);

      await expect(taxonomy.canonicalizeTag('categories', 'en:hummus', ctx)).resolves.toEqual({
        value: 'en:hummus',
        resolution: 'vocabulary',
      });
    });

    /**
     * A vocabulary ID built from a name written in lowercase ends in ς, while an all-caps value
     * slugs one character at a time to σ, so only the whole-string lowercase of the value reaches
     * it. Named options would confirm the value by name; these match by ID alone.
     */
    it('confirms an all-caps value ending in Σ by the ID a whole-string lowercase gives it, in one lookup', async () => {
      stubOptions([{ id: 'el:σαλατες', text: 'Salads' }]);

      await expect(taxonomy.canonicalizeTag('categories', 'EL:ΣΑΛΑΤΕΣ', ctx)).resolves.toEqual({
        value: 'el:σαλατες',
        resolution: 'vocabulary',
      });
      expect(global.fetch).toHaveBeenCalledOnce();
    });

    it('prefers the ID a value slugs to one character at a time when the vocabulary holds both', async () => {
      stubOptions([
        { id: 'el:σαλατες', text: 'Salads' },
        { id: 'el:σαλατεσ', text: 'Salad mixes' },
      ]);

      await expect(taxonomy.canonicalizeTag('categories', 'EL:ΣΑΛΑΤΕΣ', ctx)).resolves.toEqual({
        value: 'el:σαλατεσ',
        resolution: 'vocabulary',
      });
    });

    it('leaves an all-caps value ending in Σ that nothing confirms under the ID it slugs to one character at a time', async () => {
      stubOptions([{ id: 'en:salads', text: 'Salads' }]);

      await expect(taxonomy.canonicalizeTag('categories', 'EL:ΣΑΛΑΤΕΣ', ctx)).resolves.toEqual({
        value: 'el:σαλατεσ',
        resolution: 'normalized',
        reason: 'no_match',
      });
    });

    it('rejects a prefix or partial match (live compounds for "chocolate" in categories)', async () => {
      // The live pool answers compounds and tags whose English name merely contains the word.
      stubOptions([
        { id: 'en:chocolate-advent-calendars', text: 'Chocolate Advent calendars' },
        { id: 'en:milk-chocolates', text: 'Milk chocolates' },
      ]);

      await expect(taxonomy.canonicalizeTag('categories', 'en:chocolate', ctx)).resolves.toEqual({
        value: 'en:chocolate',
        resolution: 'normalized',
        reason: 'no_match',
      });
    });

    it('resolves the singular to the plural tag the live pool holds, past the compounds', async () => {
      // Live 2026-09-23: the autocomplete lists en:chocolates among 114 options, behind compounds,
      // and Product Opener counts categories_tags=en:chocolate exactly as en:chocolates (32,689).
      stubOptions([
        { id: 'en:chocolate-advent-calendars', text: 'Chocolate Advent calendars' },
        { id: 'en:chocolates', text: 'chocolate products' },
      ]);

      await expect(taxonomy.canonicalizeTag('categories', 'en:chocolate', ctx)).resolves.toEqual({
        value: 'en:chocolates',
        resolution: 'vocabulary',
      });
    });

    it('confirms a tag past the first 200 suggestions, sharing the whole-answer size (#70)', async () => {
      // Synthetic: a 650-suggestion answer with the tag 229th, as search-a-licious 1.x answered an
      // E-number term with the whole additive vocabulary.
      const vocabulary = Array.from({ length: 650 }, (_, i) =>
        i === 228 ? { id: 'en:e314', text: 'E 314' } : { id: `en:zz-${i}`, text: `Filler ${i}` },
      );
      global.fetch = vi.fn(async (input: unknown) =>
        mockResponse({
          took: 1,
          timed_out: false,
          options: vocabulary.slice(0, Number(new URL(String(input)).searchParams.get('size'))),
        }),
      );

      await expect(taxonomy.canonicalizeTag('additives', 'en:e314', ctx)).resolves.toEqual({
        value: 'en:e314',
        resolution: 'vocabulary',
      });
      expect(lookupUrl().searchParams.get('size')).toBe('2000');
    });

    it('accepts a name match ahead of a plural', async () => {
      stubOptions([
        { id: 'en:nuts', text: 'Nuts' },
        { id: 'en:tree-nuts', text: 'nut' },
      ]);

      await expect(taxonomy.canonicalizeTag('allergens', 'nut', ctx)).resolves.toEqual({
        value: 'en:tree-nuts',
        resolution: 'vocabulary',
      });
    });

    it('accepts the option whose ID is the value plus "s" (live response for "nut")', async () => {
      stubOptions([{ id: 'en:nuts', text: 'Nuts' }]);

      await expect(taxonomy.canonicalizeTag('allergens', 'en:nut', ctx)).resolves.toEqual({
        value: 'en:nuts',
        resolution: 'vocabulary',
      });
      expect(lookupUrl().searchParams.get('q')).toBe('nut');
    });

    it('accepts the option whose ID is the value plus "es"', async () => {
      stubOptions([
        { id: 'en:tomato-sauces', text: 'Tomato sauces' },
        { id: 'en:tomatoes', text: 'Tomatoes' },
      ]);

      await expect(taxonomy.canonicalizeTag('categories', 'Tomato', ctx)).resolves.toEqual({
        value: 'en:tomatoes',
        resolution: 'vocabulary',
      });
    });

    it('adds "es" only where English does, so a truncated word does not resolve', async () => {
      // Live 2026-09-23: the autocomplete answers `ric` with en:rice and en:rices and `chees` with
      // en:cheeses, while Product Opener counts categories_tags=en:ric as 0 — a typo, not a plural.
      stubOptions([
        { id: 'en:rice', text: 'Rice' },
        { id: 'en:rices', text: 'Rices' },
        { id: 'en:cheeses', text: 'Cheeses' },
        { id: 'en:peaches', text: 'Peaches' },
      ]);

      await expect(taxonomy.canonicalizeTag('categories', 'en:ric', ctx)).resolves.toMatchObject({
        value: 'en:ric',
        resolution: 'normalized',
      });
      await expect(taxonomy.canonicalizeTag('categories', 'en:chees', ctx)).resolves.toMatchObject({
        value: 'en:chees',
        resolution: 'normalized',
      });
      await expect(taxonomy.canonicalizeTag('categories', 'en:peach', ctx)).resolves.toEqual({
        value: 'en:peaches',
        resolution: 'vocabulary',
      });
    });

    it('accepts no other suffix and no shorter stem', async () => {
      stubOptions([
        { id: 'en:nuts', text: 'Nuts' },
        { id: 'en:nutmegs', text: 'Nutmeg' },
      ]);

      await expect(taxonomy.canonicalizeTag('allergens', 'en:nu', ctx)).resolves.toMatchObject({
        value: 'en:nu',
        resolution: 'normalized',
      });
      await expect(taxonomy.canonicalizeTag('allergens', 'en:nutmeg', ctx)).resolves.toEqual({
        value: 'en:nutmegs',
        resolution: 'vocabulary',
      });
      await expect(taxonomy.canonicalizeTag('allergens', 'en:nutme', ctx)).resolves.toMatchObject({
        resolution: 'normalized',
      });
    });

    it('rejects a longer name that only starts with the value', async () => {
      stubOptions([{ id: 'en:soviet-union', text: 'USSR' }]);

      await expect(taxonomy.canonicalizeTag('countries', 'US', ctx)).resolves.toMatchObject({
        value: 'en:us',
        resolution: 'normalized',
        reason: 'no_match',
      });
    });

    it('normalizes an unmatched value the way Product Opener would store it', async () => {
      await expect(taxonomy.canonicalizeTag('countries', 'Never Land', ctx)).resolves.toEqual({
        value: 'en:never-land',
        resolution: 'normalized',
        reason: 'no_match',
      });
      await expect(
        taxonomy.canonicalizeTag('categories', 'FR:Confitures de fraises', ctx),
      ).resolves.toMatchObject({ value: 'fr:confitures-de-fraises', reason: 'no_match' });
    });
  });

  describe('ingredients (#88)', () => {
    it.each([
      // Live 2026-11-08, from the ingredients taxonomy. ID equality confirms the first two; the
      // third is the name rule, on the synonym text the live answer gives en:egg.
      ['inulin', 'en:inulin', [{ id: 'en:inulin', text: 'inulin' }]],
      [
        'oat',
        'en:oat',
        [
          { id: 'en:oat', text: 'Oat' },
          { id: 'en:oat-fibre', text: 'Oat fibre' },
          { id: 'en:e322a', text: 'Oat lecithin' },
          { id: 'en:oat-oil', text: 'oat oil' },
        ],
      ],
      [
        'eggs',
        'en:egg',
        [
          { id: 'en:eggs-from-switzerland', text: 'Eggs from Switzerland' },
          {
            id: 'en:eggs-yolk-powder-from-free-range-hens',
            text: 'Eggs yolk powder from free range hens',
          },
          { id: 'en:egg', text: 'eggs' },
          { id: 'en:eggs-from-caged-hens', text: 'eggs from caged hens' },
          { id: 'en:egg-yolk', text: 'eggs yolk' },
          { id: 'en:egg-yolk-powder', text: 'eggs yolk powder' },
        ],
      ],
    ] as const)(
      'confirms %j as %s against the live ingredient taxonomy',
      async (term, id, options) => {
        stubOptions([...options]);

        await expect(taxonomy.canonicalizeTag('ingredients', term, ctx)).resolves.toEqual({
          value: id,
          resolution: 'vocabulary',
        });
        expect(global.fetch).toHaveBeenCalledOnce();
        expect(lookupUrl().searchParams.get('taxonomy_names')).toBe('ingredients');
        expect(lookupUrl().searchParams.get('q')).toBe(term);
      },
    );

    it('leaves the plural "oats" unconfirmed: the live answer is empty and no singular is tried', async () => {
      // Live 2026-11-30: the autocomplete answers `oats` with no options, and the text index counts
      // ingredients_tags:"en:oats" as 0 where en:oat matches thousands.
      stubOptions([]);

      await expect(taxonomy.canonicalizeTag('ingredients', 'oats', ctx)).resolves.toEqual({
        value: 'en:oats',
        resolution: 'normalized',
        reason: 'no_match',
      });
      // The second request is the known-present check, not a singular.
      expect(sentTerms()).toEqual(['oats', 'inulin', 'oats']);
    });

    it('checks no offline sample, so a value the allergen sample holds is still looked up', async () => {
      stubOptions([{ id: 'en:egg', text: 'eggs' }]);

      await expect(taxonomy.canonicalizeTag('allergens', 'eggs', ctx)).resolves.toEqual({
        value: 'en:eggs',
        resolution: 'vocabulary',
      });
      expect(global.fetch).not.toHaveBeenCalled();

      await expect(taxonomy.canonicalizeTag('ingredients', 'eggs', ctx)).resolves.toEqual({
        value: 'en:egg',
        resolution: 'vocabulary',
      });
      expect(global.fetch).toHaveBeenCalledOnce();
      expect(lookupUrl().searchParams.get('taxonomy_names')).toBe('ingredients');
    });
  });

  describe('best effort', () => {
    it('falls back to the normalized value when the lookup is refused, and never throws', async () => {
      global.fetch = vi.fn(async () => mockResponse({ detail: 'refused' }, 400));

      await expect(taxonomy.canonicalizeTag('countries', 'US', ctx)).resolves.toEqual({
        value: 'en:us',
        resolution: 'normalized',
        reason: 'lookup_failed',
        cause: 'unavailable',
      });
    });

    it('falls back without sending anything once the taxonomy budget is spent (#77)', async () => {
      const budgeted = makeTaxonomy(1);
      stubOptions([]);
      vi.useFakeTimers();
      try {
        await budgeted.canonicalizeTag('countries', 'Never Land', ctx);
        await expect(budgeted.canonicalizeTag('countries', 'Atlantis', ctx)).resolves.toEqual({
          value: 'en:atlantis',
          resolution: 'normalized',
          reason: 'lookup_failed',
          cause: 'budget_spent',
          // The budget's own wait: the one slot frees a whole window after it was spent.
          retryAfter: 60,
        });
      } finally {
        vi.useRealTimers();
      }
      expect(global.fetch).toHaveBeenCalledOnce();
    });

    it.each([
      ['a 503', 'unavailable', () => mockResponse('unavailable', 503)],
      [
        'an unreachable upstream',
        'unavailable',
        () => Promise.reject(new TypeError('Unable to connect.')),
      ],
      ['an upstream 429', 'rate_limited', () => mockResponse({ detail: 'slow down' }, 429)],
    ] as const)('reads %s as lookup_failed with cause %s (#77)', async (_label, cause, answer) => {
      global.fetch = vi.fn(async () => answer());

      const refused = await onFakeTimers(() =>
        taxonomy.canonicalizeTag('allergens', 'en:kiwi', ctx),
      );

      // No Retry-After was sent, so no wait is invented.
      expect(refused).toEqual({
        value: 'en:kiwi',
        resolution: 'normalized',
        reason: 'lookup_failed',
        cause,
      });
      expect(global.fetch).toHaveBeenCalledTimes(4);
    });

    it.each([
      ['delta-seconds', '60', 60],
      // 44.75 s left at the pinned clock, rounded up.
      ['an HTTP-date', 'Sun, 01 Nov 2026 12:00:45 GMT', 45],
    ])(
      'carries the wait of an upstream 429 whose Retry-After is %s, sent once (#77)',
      async (_label, retryAfter, seconds) => {
        global.fetch = vi.fn(async () => {
          const response = mockResponse({ detail: 'slow down' }, 429);
          response.headers.set('retry-after', retryAfter);
          return response;
        });
        vi.useFakeTimers({ now: Date.parse('2026-11-01T12:00:00.250Z') });
        let refused: unknown;
        try {
          const pending = taxonomy.canonicalizeTag('allergens', 'en:kiwi', ctx);
          pending.catch(() => undefined);
          await vi.runAllTimersAsync();
          refused = await pending;
        } finally {
          vi.useRealTimers();
        }

        expect(refused).toEqual({
          value: 'en:kiwi',
          resolution: 'normalized',
          reason: 'lookup_failed',
          cause: 'rate_limited',
          retryAfter: seconds,
        });
        // A wait past withRetry's 30 s ceiling fails the lookup at once instead of sleeping it out.
        expect(global.fetch).toHaveBeenCalledOnce();
      },
    );

    it('does not cache a failed lookup, so the next search retries it', async () => {
      global.fetch = vi.fn(async () => mockResponse({ detail: 'refused' }, 400));
      await taxonomy.canonicalizeTag('countries', 'US', ctx);

      stubOptions([{ id: 'en:united-states', text: 'US' }]);
      await expect(taxonomy.canonicalizeTag('countries', 'US', ctx)).resolves.toMatchObject({
        value: 'en:united-states',
      });
      expect(global.fetch).toHaveBeenCalledOnce();
    });

    it('reads a timed-out autocomplete as lookup_failed, never no_match, and caches nothing (#68)', async () => {
      global.fetch = vi.fn(async () => mockResponse(AUTOCOMPLETE_TIMED_OUT));

      const refused = await onFakeTimers(() =>
        taxonomy.canonicalizeTag('allergens', 'en:kiwi', ctx),
      );

      expect(refused).toEqual({
        value: 'en:kiwi',
        resolution: 'normalized',
        reason: 'lookup_failed',
        cause: 'unavailable',
      });
      expect(global.fetch).toHaveBeenCalledTimes(4);

      // A cached answer would resolve without this stub ever being called.
      stubOptions([{ id: 'en:kiwi', text: 'Kiwi' }]);
      await expect(taxonomy.canonicalizeTag('allergens', 'en:kiwi', ctx)).resolves.toEqual({
        value: 'en:kiwi',
        resolution: 'vocabulary',
      });
      expect(global.fetch).toHaveBeenCalledOnce();
    });

    it('reads a lookup past its retry deadline as lookup_failed and caches nothing (#72)', async () => {
      global.fetch = vi.fn(
        (_input: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          }),
      ) as typeof fetch;
      vi.useFakeTimers();
      let settledAtMs = -1;
      try {
        const start = Date.now();
        const pending = taxonomy.canonicalizeTag('allergens', 'en:kiwi', ctx).then((result) => {
          settledAtMs = Date.now() - start;
          return result;
        });
        await vi.advanceTimersByTimeAsync(120_000);

        await expect(pending).resolves.toEqual({
          value: 'en:kiwi',
          resolution: 'normalized',
          reason: 'lookup_failed',
          cause: 'unavailable',
        });
      } finally {
        vi.useRealTimers();
      }
      expect(settledAtMs).toBe(20_000);

      stubOptions([{ id: 'en:kiwi', text: 'Kiwi' }]);
      await expect(taxonomy.canonicalizeTag('allergens', 'en:kiwi', ctx)).resolves.toEqual({
        value: 'en:kiwi',
        resolution: 'vocabulary',
      });
      expect(global.fetch).toHaveBeenCalledOnce();
    });
  });

  describe('cache', () => {
    describe('translated names that share a slug but differ in punctuation', () => {
      beforeEach(() => {
        global.fetch = vi.fn(async (input: unknown) => {
          const params = new URL(String(input)).searchParams;
          const options = asksKnownTerm(input)
            ? [{ id: 'en:kiwi', text: 'kiwi' }]
            : params.has('langs')
              ? [{ id: 'en:milk', text: 'lait' }]
              : [];
          return mockResponse({ took: 1, timed_out: false, options });
        });
      });

      const confirmed = { value: 'en:milk', resolution: 'vocabulary' };
      const unconfirmed = { value: 'en:lait', resolution: 'normalized', reason: 'no_match' };
      it.each(['lait!', 'lait\u0000', 'lait.'])('keeps %s separate from lait', async (other) => {
        const lookup = (name: string) => taxonomy.canonicalizeTag('allergens', name, ctx);
        expect(await lookup(other)).toEqual(unconfirmed);
        expect(await lookup('lait')).toEqual(confirmed);
        taxonomy = makeTaxonomy();
        expect(await lookup('lait')).toEqual(confirmed);
        expect(await lookup(other)).toEqual(unconfirmed);
        taxonomy = makeTaxonomy();
        expect(await Promise.all([lookup(other), lookup('lait')])).toEqual([
          unconfirmed,
          confirmed,
        ]);
      });
    });

    it('answers a repeated value from the cache, case-insensitively', async () => {
      stubOptions([{ id: 'en:united-states', text: 'US' }]);

      await taxonomy.canonicalizeTag('countries', 'US', ctx);
      await expect(taxonomy.canonicalizeTag('countries', 'us', ctx)).resolves.toMatchObject({
        value: 'en:united-states',
      });
      expect(global.fetch).toHaveBeenCalledOnce();
    });

    it('caches a definite no-match too', async () => {
      await taxonomy.canonicalizeTag('countries', 'Never Land', ctx);
      await taxonomy.canonicalizeTag('countries', 'Never Land', ctx);

      // The lookup and its known-present check, and nothing for the repeat.
      expect(sentTerms()).toEqual(['Never Land', 'kenya', 'Never Land']);
    });

    it('shares one lookup between concurrent calls for the same value', async () => {
      stubOptions([{ id: 'en:united-states', text: 'US' }]);

      const [first, second] = await Promise.all([
        taxonomy.canonicalizeTag('countries', 'US', ctx),
        taxonomy.canonicalizeTag('countries', ' us ', ctx),
      ]);

      expect(first).toEqual({ value: 'en:united-states', resolution: 'vocabulary' });
      expect(second).toEqual(first);
      expect(global.fetch).toHaveBeenCalledOnce();
    });

    it('shares a failed concurrent lookup too, but still retries it afterwards', async () => {
      global.fetch = vi.fn(async () => mockResponse({ detail: 'refused' }, 400));

      const results = await Promise.all([
        taxonomy.canonicalizeTag('countries', 'US', ctx),
        taxonomy.canonicalizeTag('countries', 'US', ctx),
      ]);
      expect(results.map((r) => r.resolution === 'normalized' && r.reason)).toEqual([
        'lookup_failed',
        'lookup_failed',
      ]);
      expect(global.fetch).toHaveBeenCalledOnce();

      stubOptions([{ id: 'en:united-states', text: 'US' }]);
      await expect(taxonomy.canonicalizeTag('countries', 'US', ctx)).resolves.toMatchObject({
        value: 'en:united-states',
      });
      expect(global.fetch).toHaveBeenCalledOnce();
    });

    it('keys the cache per facet', async () => {
      await taxonomy.canonicalizeTag('countries', 'Never Land', ctx);
      await taxonomy.canonicalizeTag('labels', 'Never Land', ctx);

      // Each facet checks its own vocabulary too.
      expect(sentTerms()).toEqual([
        'Never Land',
        'kenya',
        'Never Land',
        'Never Land',
        'demeter',
        'Never Land',
      ]);
      expect(lookupUrl(3).searchParams.get('taxonomy_names')).toBe('labels');
    });

    /**
     * `EL:ΣΑΛΑΤΕΣ` and a typed `el:σαλατεσ` normalize to the same ID, `el:σαλατεσ`, but only the
     * all-caps value also carries the final-ς ID `el:σαλατες`, so one vocabulary answer confirms it
     * and not the other. Neither answer may decide the other's, whichever is looked up first.
     */
    describe('values that share a normalized ID but not a final-ς ID', () => {
      const allCaps = 'EL:ΣΑΛΑΤΕΣ';
      const typed = 'el:σαλατεσ';
      const confirmed = { value: 'el:σαλατες', resolution: 'vocabulary' };
      const unconfirmed = { value: 'el:σαλατεσ', resolution: 'normalized', reason: 'no_match' };

      beforeEach(() => stubOptions([{ id: 'el:σαλατες', text: 'Salads' }]));

      it.each([
        ['A then B', [allCaps, typed], [confirmed, unconfirmed], ['ΣΑΛΑΤΕΣ', 'σαλατεσ', 'σαλατεσ']],
        ['B then A', [typed, allCaps], [unconfirmed, confirmed], ['σαλατεσ', 'σαλατεσ', 'ΣΑΛΑΤΕΣ']],
        ['A alone', [allCaps], [confirmed], ['ΣΑΛΑΤΕΣ']],
        ['B alone', [typed], [unconfirmed], ['σαλατεσ', 'σαλατεσ']],
      ])(
        '%s: each value gets its own answer from its own lookup',
        async (_order, values, expected, terms) => {
          const results: unknown[] = [];
          for (const value of values) {
            results.push(await taxonomy.canonicalizeTag('categories', value, ctx));
          }

          expect(results).toEqual(expected);
          expect(sentTerms()).toEqual(terms);
        },
      );

      it('gives each its own answer when both are looked up at once', async () => {
        const results = await Promise.all([
          taxonomy.canonicalizeTag('categories', allCaps, ctx),
          taxonomy.canonicalizeTag('categories', typed, ctx),
        ]);

        expect(results).toEqual([confirmed, unconfirmed]);
        expect(global.fetch).toHaveBeenCalledTimes(3);
      });

      it('still shares one lookup between two values whose IDs match', async () => {
        // `el:σαλατεΣ` has both IDs too: `el:σαλατεσ`, then `el:σαλατες`.
        await taxonomy.canonicalizeTag('categories', allCaps, ctx);
        await expect(taxonomy.canonicalizeTag('categories', 'el:σαλατεΣ', ctx)).resolves.toEqual(
          confirmed,
        );
        expect(global.fetch).toHaveBeenCalledOnce();

        taxonomy = makeTaxonomy();
        vi.mocked(global.fetch).mockClear();
        const results = await Promise.all([
          taxonomy.canonicalizeTag('categories', allCaps, ctx),
          taxonomy.canonicalizeTag('categories', 'el:σαλατεΣ', ctx),
        ]);
        expect(results).toEqual([confirmed, confirmed]);
        expect(global.fetch).toHaveBeenCalledOnce();
      });
    });

    it('stays bounded, evicting the oldest entry first', async () => {
      taxonomy = makeTaxonomy(10_000);
      for (let i = 0; i <= 500; i++) await taxonomy.canonicalizeTag('countries', `place ${i}`, ctx);
      // 501 English misses and multilingual retries, and one known-present check.
      expect(global.fetch).toHaveBeenCalledTimes(1003);

      // The newest entry is still cached; the first one was evicted and is looked up again.
      await taxonomy.canonicalizeTag('countries', 'place 500', ctx);
      expect(global.fetch).toHaveBeenCalledTimes(1003);
      await taxonomy.canonicalizeTag('countries', 'place 0', ctx);
      expect(global.fetch).toHaveBeenCalledTimes(1005);
    });
  });
});

describe('TaxonomyService.search — fallback notice by cause (#77)', () => {
  const globalFetch = global.fetch;
  /** The offline-sample sentence every fallback notice carries for `cheese` in categories. */
  const SAMPLE =
    "These 2 result(s) come from this server's offline sample of 73 entries, so a term the sample does not cover reads as no match here even when the tag exists upstream.";

  afterEach(() => {
    global.fetch = globalFetch;
    vi.restoreAllMocks();
  });

  it('opens with the spent budget and its wait, and sends nothing', async () => {
    const taxonomy = makeTaxonomy(1);
    stubOptions([{ id: 'en:hummus', text: 'Hummus' }]);
    vi.useFakeTimers();
    let notice: string | undefined;
    let tags: string[] = [];
    try {
      await taxonomy.search('categories', 'hummus', 20, createMockContext());
      const second = await taxonomy.search('categories', 'cheese', 20, createMockContext());
      notice = second.notice;
      tags = second.tags.map((tag) => tag.id);
    } finally {
      vi.useRealTimers();
    }

    expect(tags).toEqual(['en:cheeses', 'en:fresh-cheeses']);
    expect(notice).toBe(
      `This server's own per-minute taxonomy budget is spent, so nothing was sent to Open Food Facts and the live categories vocabulary went unchecked. ${SAMPLE} A lookup slot frees in about 60 s; retry then for an authoritative answer.`,
    );
    expect(global.fetch).toHaveBeenCalledOnce();
  });

  it('names the upstream rate limit, not an unreachable vocabulary, for a 429', async () => {
    const taxonomy = makeTaxonomy();
    global.fetch = vi.fn(async () => mockResponse({ detail: 'slow down' }, 429));

    const result = await onFakeTimers(() =>
      taxonomy.search('categories', 'cheese', 20, createMockContext()),
    );

    expect(result.notice).toBe(
      `Open Food Facts is rate-limiting this server's taxonomy lookups (HTTP 429), so the live categories vocabulary went unchecked. ${SAMPLE} Retry in about a minute for an authoritative answer.`,
    );
  });

  it('names the wait a 429 asked for when it carries a Retry-After', async () => {
    const taxonomy = makeTaxonomy();
    global.fetch = vi.fn(async () => {
      const response = mockResponse({ detail: 'slow down' }, 429);
      response.headers.set('retry-after', '60');
      return response;
    });

    const result = await onFakeTimers(() =>
      taxonomy.search('categories', 'cheese', 20, createMockContext()),
    );

    expect(result.tags.map((tag) => tag.id)).toEqual(['en:cheeses', 'en:fresh-cheeses']);
    expect(result.notice).toBe(
      `Open Food Facts is rate-limiting this server's taxonomy lookups (HTTP 429), so the live categories vocabulary went unchecked. ${SAMPLE} Open Food Facts asked for a wait of 60 s; retry then for an authoritative answer.`,
    );
    expect(global.fetch).toHaveBeenCalledOnce();
  });

  it('keeps the unreachable-vocabulary wording, with its cause, for an outage', async () => {
    const taxonomy = makeTaxonomy();
    global.fetch = vi.fn(async () => mockResponse('unavailable', 503));

    const result = await onFakeTimers(() =>
      taxonomy.search('categories', 'cheese', 20, createMockContext()),
    );

    expect(result.notice).toBe(
      `The live Open Food Facts categories vocabulary could not be reached or gave no usable answer (Open Food Facts is unavailable (HTTP 503): unavailable (failed after 4 attempts)). ${SAMPLE} Retry for an authoritative answer.`,
    );
  });

  it('answers from the sample, saying the vocabulary answered nothing for a term it holds, when the known term is empty too (#105)', async () => {
    const taxonomy = makeTaxonomy();
    const ctx = createMockContext();
    stubSilentVocabulary();

    const result = await taxonomy.search('categories', 'cheese', 20, ctx);

    expect(result.tags.map((tag) => tag.id)).toEqual(['en:cheeses', 'en:fresh-cheeses']);
    expect(result.notice).toBe(
      `The live Open Food Facts categories vocabulary could not be reached or gave no usable answer (it answered nothing, even for "skyr", a term it holds). ${SAMPLE} Retry for an authoritative answer.`,
    );
    expect(sentTerms()).toEqual(['cheese', 'skyr']);
    const logged = (ctx.log as MockContextLogger).calls.filter(({ level }) => level === 'error');
    expect(logged).toHaveLength(1);
    expect(logged[0]?.msg).toContain('answered nothing, even for a term it holds');
  });

  it('says what went unchecked when the budget refuses the check after an empty answer (#105)', async () => {
    const taxonomy = makeTaxonomy(1);
    stubOptions([]);
    vi.useFakeTimers();
    let notice: string | undefined;
    try {
      ({ notice } = await taxonomy.search('categories', 'zork', 20, createMockContext()));
    } finally {
      vi.useRealTimers();
    }

    expect(notice).toBe(
      "This server's own per-minute taxonomy budget is spent, so the live categories vocabulary, which answered nothing for this term, could not be checked against a term it holds. These 0 result(s) come from this server's offline sample of 73 entries, so a term the sample does not cover reads as no match here even when the tag exists upstream. A lookup slot frees in about 60 s; retry then for an authoritative answer.",
    );
    expect(sentTerms()).toEqual(['zork']);
  });

  describe('for ingredients, which has no offline sample (#88)', () => {
    /** What every ingredients fallback says in place of the sample sentence. */
    const LIVE_ONLY =
      'No ingredients tags are listed, because this facet resolves only against the live vocabulary: the empty list does not mean the term has no tag.';

    it.each([
      {
        cause: 'a spent budget',
        budget: 1,
        answer: async () => mockResponse({ took: 1, timed_out: false, options: [] }),
        notice: `This server's own per-minute taxonomy budget is spent, so nothing was sent to Open Food Facts and the live ingredients vocabulary went unchecked. ${LIVE_ONLY} A lookup slot frees in about 60 s; retry then for an authoritative answer.`,
      },
      {
        cause: 'an upstream 429',
        budget: 100,
        answer: async () => mockResponse({ detail: 'slow down' }, 429),
        notice: `Open Food Facts is rate-limiting this server's taxonomy lookups (HTTP 429), so the live ingredients vocabulary went unchecked. ${LIVE_ONLY} Retry in about a minute for an authoritative answer.`,
      },
      {
        cause: 'an outage',
        budget: 100,
        answer: async () => mockResponse('unavailable', 503),
        notice: `The live Open Food Facts ingredients vocabulary could not be reached or gave no usable answer (Open Food Facts is unavailable (HTTP 503): unavailable (failed after 4 attempts)). ${LIVE_ONLY} Retry for an authoritative answer.`,
      },
    ])(
      'names $cause and lists nothing, describing no sample',
      async ({ budget, answer, notice }) => {
        const taxonomy = makeTaxonomy(budget);
        global.fetch = vi.fn(answer);

        const result = await onFakeTimers(async () => {
          // A one-slot budget is spent by a first lookup, so the second is refused locally.
          if (budget === 1) await taxonomy.search('ingredients', 'whey', 20, createMockContext());
          return await taxonomy.search('ingredients', 'inulin', 20, createMockContext());
        });

        expect(result).toEqual({ facet: 'ingredients', tags: [], lookup_failed: true, notice });
        expect(result.notice).not.toContain('offline');
      },
    );
  });
});

describe('TaxonomyService.search — the no-term and no-match notices', () => {
  const globalFetch = global.fetch;

  afterEach(() => {
    global.fetch = globalFetch;
    vi.restoreAllMocks();
  });

  it('names the offline sample and its size for a sampled facet with no term', async () => {
    const taxonomy = makeTaxonomy();
    stubOptions([]);

    const result = await taxonomy.search('categories', undefined, 20, createMockContext());

    expect(result.tags).toHaveLength(20);
    expect(result.matched_in_facet).toBe(73);
    expect(result.notice).toBe(
      "This is this server's offline categories sample (73 entries), not the Open Food Facts categories taxonomy, which is far larger and cannot be listed in full — pass a search term to resolve one against the live vocabulary.",
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  /** The no-match notice's matching advice, which every live facet carries. */
  const ADVICE =
    'in the Open Food Facts vocabulary, which completes a term from the start of a tag\'s name or one of its synonyms: try fewer words, from the start of the name you mean ("hummus" rather than "hummus dip")';

  it.each([
    [
      'categories',
      '; note also that many category tags are plural ("kombucha" resolves to en:kombuchas)',
    ],
    ['labels', ''],
    ['allergens', ''],
    ['additives', '; note also that additives are listed by E-number ("e171" resolves to en:e171)'],
    ['countries', ''],
    [
      'ingredients',
      '; note also that ingredient IDs are singular ("oats" finds nothing, "oat" resolves to en:oat)',
    ],
  ] as const)(
    'gives the %s no-match notice its own hint, and no whole-word rule (#105)',
    async (facet, hint) => {
      const taxonomy = makeTaxonomy();
      stubOptions([]);

      const result = await taxonomy.search(facet, 'zork', 20, createMockContext());

      expect(result).toEqual({
        facet,
        tags: [],
        matched_in_facet: 0,
        notice: `No ${facet} tag matched "zork" ${ADVICE}${hint}.`,
      });
      expect(result.notice).not.toContain('whole words');
    },
  );

  describe('for ingredients, which has no offline sample (#88)', () => {
    const NO_TERM =
      'Open Food Facts cannot list the ingredients vocabulary without a search term, so no tags are returned — pass a search term to resolve one against the live vocabulary (ingredient IDs are singular: "oat" resolves to en:oat).';

    it.each([undefined, '', '   '])(
      'returns no tags for term %j and asks for one, sending nothing',
      async (term) => {
        const taxonomy = makeTaxonomy();
        stubOptions([]);

        await expect(
          taxonomy.search('ingredients', term, 20, createMockContext()),
        ).resolves.toEqual({
          facet: 'ingredients',
          tags: [],
          notice: NO_TERM,
        });
        expect(global.fetch).not.toHaveBeenCalled();
      },
    );

    it('closes the no-match notice with the singular hint in place of the plural one', async () => {
      const taxonomy = makeTaxonomy();
      stubOptions([]);

      await expect(
        taxonomy.search('ingredients', 'oats', 20, createMockContext()),
      ).resolves.toEqual({
        facet: 'ingredients',
        tags: [],
        matched_in_facet: 0,
        notice: `No ingredients tag matched "oats" ${ADVICE}; note also that ingredient IDs are singular ("oats" finds nothing, "oat" resolves to en:oat).`,
      });
      expect(lookupUrl().searchParams.get('taxonomy_names')).toBe('ingredients');
    });

    it('leads with the tag the live answer names, lifting en:egg from third, the rest in upstream order', async () => {
      // Live 2026-11-08 for `eggs`: rankExactTagFirst promotes nothing (no en:eggs, en:eggss or
      // en:eggses), and the accept rule confirms en:egg by its synonym text "eggs".
      const taxonomy = makeTaxonomy();
      stubOptions([
        { id: 'en:eggs-from-switzerland', text: 'Eggs from Switzerland' },
        {
          id: 'en:eggs-yolk-powder-from-free-range-hens',
          text: 'Eggs yolk powder from free range hens',
        },
        { id: 'en:egg', text: 'eggs' },
        { id: 'en:eggs-from-caged-hens', text: 'eggs from caged hens' },
        { id: 'en:egg-yolk', text: 'eggs yolk' },
        { id: 'en:egg-yolk-powder', text: 'eggs yolk powder' },
      ]);

      const result = await taxonomy.search('ingredients', 'eggs', 20, createMockContext());

      expect(result.tags.map((tag) => tag.id)).toEqual([
        'en:egg',
        'en:eggs-from-switzerland',
        'en:eggs-yolk-powder-from-free-range-hens',
        'en:eggs-from-caged-hens',
        'en:egg-yolk',
        'en:egg-yolk-powder',
      ]);
      expect(result.tags[0]).toEqual({ id: 'en:egg', name: 'eggs' });
      expect(result.matched_in_facet).toBe(6);
      expect(result).not.toHaveProperty('notice');
      expect(global.fetch).toHaveBeenCalledOnce();
    });

    it('adds and counts the tag the live answer confirms where the substring gate drops it', async () => {
      // Synthetic: the tag ID drops the fraction sign as a separator, while the gate keeps it as a
      // digit the ID and the text lack, so the gate drops the one option, which the accept rule
      // confirms by its ID. With no sample to take the entry from, it is listed as the live answer
      // gave it.
      const taxonomy = makeTaxonomy();
      const term = '½ semi skimmed milk';
      stubOptions([{ id: 'en:semi-skimmed-milk', text: 'semi-skimmed milk' }]);

      await expect(taxonomy.search('ingredients', term, 20, createMockContext())).resolves.toEqual({
        facet: 'ingredients',
        tags: [{ id: 'en:semi-skimmed-milk', name: 'semi-skimmed milk' }],
        matched_in_facet: 1,
      });
      expect(global.fetch).toHaveBeenCalledOnce();
      // Browsing agrees with filtering on the same term.
      await expect(
        taxonomy.canonicalizeTag('ingredients', term, createMockContext()),
      ).resolves.toEqual({ value: 'en:semi-skimmed-milk', resolution: 'vocabulary' });
    });
  });
});

describe('TaxonomyService.search — accents and separators folded as 2.x folds them (#105)', () => {
  const globalFetch = global.fetch;

  afterEach(() => {
    global.fetch = globalFetch;
    vi.restoreAllMocks();
  });

  /** Every `creme` completion, as browsing lists each: its ID and display name. */
  const CREME_TAGS = [
    { id: 'en:creme-brulee', name: 'Crème brûlée' },
    { id: 'en:cremes-fraiches', name: 'Crèmes fraîches' },
    { id: 'en:chestnut-spreads', name: 'Chestnut spreads' },
    { id: 'en:creme-fraiche-substitutes', name: 'Crème fraîche substitutes' },
    { id: 'en:light-custard-cream-with-vanilla', name: 'Light custard cream with vanilla' },
  ];

  it.each([
    // "crème anglaise" carries the term only with its accent folded.
    ['creme', 'the completions whose text spells it with an accent'],
    // "Creme de marrons" carries the term only with the term's accent folded.
    ['crème', 'the completions whose text spells it without one'],
  ])('keeps every completion of %j, %s', async (term) => {
    const taxonomy = makeTaxonomy();
    stubOptions(AUTOCOMPLETE_CREME.options);

    await expect(taxonomy.search('categories', term, 20, createMockContext())).resolves.toEqual({
      facet: 'categories',
      tags: CREME_TAGS,
      matched_in_facet: 5,
    });
  });

  /** The `plant based` completions after the sample's matches, in upstream order. */
  const PLANT_BASED_LIVE = [
    { id: 'en:vegan-pizzas', name: 'Vegan pizzas' },
    { id: 'en:vegetable-oils', name: 'Vegetable oils' },
    { id: 'en:plant-based-pates', name: 'Plant-based pâtés' },
    { id: 'en:plant-based-skagenroror', name: 'Plant-based skagenröror' },
    { id: 'en:vegan-sausages-from-tofu', name: 'Vegan sausages from tofu' },
  ];
  /** The sample's two entries a `plant based` term matches, in the sample's order. */
  const PLANT_BASED_SAMPLE = [
    { id: 'en:plant-based-milk-alternatives', name: 'Plant-based milk alternatives' },
    { id: 'en:plant-based-foods', name: 'Plant-based foods' },
  ];

  it('keeps the hyphenated completions of "plant based", and matches the sample the same way', async () => {
    const taxonomy = makeTaxonomy();
    stubOptions(AUTOCOMPLETE_PLANT_BASED.options);

    await expect(
      taxonomy.search('categories', 'plant based', 20, createMockContext()),
    ).resolves.toEqual({
      facet: 'categories',
      // en:plant-based is the tag the term names, so it leads.
      tags: [
        { id: 'en:plant-based', name: 'plant-based' },
        ...PLANT_BASED_SAMPLE,
        ...PLANT_BASED_LIVE,
      ],
      matched_in_facet: 8,
    });
  });

  it('reads "plantbased" as 2.x does, with the separator dropped, from the start of a word', async () => {
    // Live 2026-11-30 `plantbased` answered the same 55 options `plant based` did.
    const taxonomy = makeTaxonomy();
    stubOptions(AUTOCOMPLETE_PLANT_BASED.options);

    const result = await taxonomy.search('categories', 'plantbased', 20, createMockContext());

    expect(result).toEqual({
      facet: 'categories',
      // No tag is named by the term, so the sample block leads and the live answer follows.
      tags: [
        ...PLANT_BASED_SAMPLE,
        { id: 'en:plant-based', name: 'plant-based' },
        ...PLANT_BASED_LIVE,
      ],
      matched_in_facet: 8,
    });
  });

  it('joins no words the term does not span: "sand" finds en:sandwiches, not "Fruits and …"', async () => {
    const taxonomy = makeTaxonomy();
    stubOptions([]);

    const result = await taxonomy.search('categories', 'sand', 20, createMockContext());

    expect(result.tags).toEqual([{ id: 'en:sandwiches', name: 'Sandwiches' }]);
  });

  it('lists a match that only folding finds, without confirming it as the canonical tag', async () => {
    // The accept rule stays exact: the term names the tag only with the accent its synonym carries.
    const anglaise = AUTOCOMPLETE_CREME.options.filter(
      (option) => option.id === 'en:light-custard-cream-with-vanilla',
    );
    const taxonomy = makeTaxonomy();
    stubOptions(anglaise);

    await expect(
      taxonomy.search('categories', 'creme anglaise', 20, createMockContext()),
    ).resolves.toEqual({
      facet: 'categories',
      tags: [
        { id: 'en:light-custard-cream-with-vanilla', name: 'Light custard cream with vanilla' },
      ],
      matched_in_facet: 1,
    });
    await expect(
      taxonomy.canonicalizeTag('categories', 'creme anglaise', createMockContext()),
    ).resolves.toEqual({
      value: 'en:creme-anglaise',
      resolution: 'normalized',
      reason: 'no_match',
    });
    await expect(
      taxonomy.canonicalizeTag('categories', 'crème anglaise', createMockContext()),
    ).resolves.toEqual({ value: 'en:light-custard-cream-with-vanilla', resolution: 'vocabulary' });
  });

  it('matches nothing with a term that folds to no letter or digit', async () => {
    // Every NOVA group's name carries the dash; read as a separator, it leaves no term to match.
    const taxonomy = makeTaxonomy();

    await expect(taxonomy.search('nova_groups', '—', 20, createMockContext())).resolves.toEqual({
      facet: 'nova_groups',
      tags: [],
      total_in_facet: 4,
      matched_in_facet: 0,
      notice:
        'No nova_groups tag matched "—". The facet is complete: omit search to list all 4 of its tags.',
    });
  });

  it('matches a closed facet across the separators it reads alike ("nova-1")', async () => {
    const taxonomy = makeTaxonomy();

    const result = await taxonomy.search('nova_groups', 'nova-1', 20, createMockContext());

    expect(result.tags.map((tag) => tag.id)).toEqual(['1']);
  });
});

describe('TaxonomyService.search — the closed facets (#116)', () => {
  const ids = async (facet: 'nova_groups' | 'nutrition_grades', term?: string, limit = 20) => {
    const { tags } = await makeTaxonomy().search(facet, term, limit, createMockContext());
    return tags.map((tag) => tag.id);
  };

  it.each([
    ['nova_groups', '1', ['1']],
    ['nova_groups', '2', ['2']],
    ['nova_groups', '3', ['3']],
    ['nova_groups', '4', ['4']],
    ['nova_groups', 'ultra-processed', ['4']],
    ['nutrition_grades', 'nutri-score e', ['e']],
    ['nutrition_grades', 'highest', ['a']],
    ['nutrition_grades', 'average', ['c', 'd']],
    // Each folds to a letter without being an ID, so it matches the descriptions.
    ['nutrition_grades', 'é', ['a', 'b', 'c', 'd', 'e']],
    ['nutrition_grades', 'a+', ['a', 'b', 'c', 'd', 'e']],
  ] as const)('answers %s %j from the descriptions with %j', async (facet, term, expected) => {
    await expect(ids(facet, term)).resolves.toEqual(expected);
  });

  it.each([
    ['nova_groups', ['1', '2', '3', '4']],
    ['nutrition_grades', ['a', 'b', 'c', 'd', 'e']],
  ] as const)('lists the whole of %s without a term, with no notice', async (facet, expected) => {
    const result = await makeTaxonomy().search(facet, undefined, 20, createMockContext());

    expect(result.tags.map((tag) => tag.id)).toEqual(expected);
    expect(result).not.toHaveProperty('notice');
  });

  it.each([
    { id: 'a', name: 'Nutri-Score A — Highest nutritional quality' },
    { id: 'b', name: 'Nutri-Score B — Good nutritional quality' },
    { id: 'c', name: 'Nutri-Score C — Average nutritional quality' },
    { id: 'd', name: 'Nutri-Score D — Below average nutritional quality' },
    { id: 'e', name: 'Nutri-Score E — Lowest nutritional quality' },
  ])('answers the ID $id alone, in either case or padded, at any limit', async (grade) => {
    const taxonomy = makeTaxonomy();
    for (const term of [grade.id, grade.id.toUpperCase(), ` ${grade.id}\t`]) {
      for (const limit of [1, 20]) {
        const result = await taxonomy.search('nutrition_grades', term, limit, createMockContext());
        expect(result, `${JSON.stringify(term)} at limit ${limit}`).toEqual({
          facet: 'nutrition_grades',
          tags: [grade],
          total_in_facet: 5,
          matched_in_facet: 1,
        });
      }
    }
  });

  it.each([
    ['nova_groups', '5', 4],
    ['nova_groups', 'en:4', 4],
    ['nutrition_grades', 'unknown', 5],
    ['nutrition_grades', 'grade e', 5],
    ['nutrition_grades', 'ee', 5],
  ] as const)('says %s is complete when %j matches nothing', async (facet, term, size) => {
    await expect(
      makeTaxonomy().search(facet, ` ${term} `, 20, createMockContext()),
    ).resolves.toEqual({
      facet,
      tags: [],
      total_in_facet: size,
      matched_in_facet: 0,
      notice: `No ${facet} tag matched "${term}". The facet is complete: omit search to list all ${size} of its tags.`,
    });
  });
});

describe('TaxonomyService.search — paging (#121)', () => {
  const globalFetch = global.fetch;

  afterEach(() => {
    global.fetch = globalFetch;
    vi.restoreAllMocks();
  });

  /** The page at `offset`, as its tag IDs and what the service says of the list. */
  async function page(
    taxonomy: TaxonomyService,
    [facet, term]: [Parameters<TaxonomyService['search']>[0], string?],
    offset: number,
    limit: number,
  ) {
    const { tags, ...rest } = await taxonomy.search(
      facet,
      term,
      limit,
      createMockContext(),
      offset,
    );
    return { ids: tags.map((tag) => tag.id), ...rest };
  }

  it('pages one ranked list across the named tag, the sample, and the live matches, one lookup a page', async () => {
    const taxonomy = makeTaxonomy();
    stubOptions([
      { id: 'en:milk-chocolates', text: 'Milk chocolates' },
      { id: 'en:milks', text: 'Milks' },
      { id: 'en:whole-milks', text: 'Whole milks' },
    ]);

    const pages = [];
    for (const offset of [0, 2, 4]) {
      pages.push(await page(taxonomy, ['categories', 'milk'], offset, 2));
    }

    // en:milks, the plural the answer confirms, leads the first page and returns on no other.
    expect(pages).toEqual([
      {
        ids: ['en:milks', 'en:fermented-milk-products'],
        facet: 'categories',
        matched_in_facet: 5,
      },
      {
        ids: ['en:plant-based-milk-alternatives', 'en:milk-chocolates'],
        facet: 'categories',
        matched_in_facet: 5,
      },
      { ids: ['en:whole-milks'], facet: 'categories', matched_in_facet: 5 },
    ]);
    expect(sentTerms()).toEqual(['milk', 'milk', 'milk']);
  });

  it.each([5, 6, 1e15])(
    'lists nothing at offset %d of five matches, and still counts them',
    async (offset) => {
      const taxonomy = makeTaxonomy();
      stubOptions([1, 2, 3, 4, 5].map((n) => ({ id: `en:zork-${n}`, text: `Zork ${n}` })));

      await expect(page(taxonomy, ['categories', 'zork'], offset, 2)).resolves.toEqual({
        ids: [],
        facet: 'categories',
        matched_in_facet: 5,
      });
    },
  );

  // A lookup asks for 2,000 suggestions and the endpoint has no offset, so an answer that long may
  // be cut, and nothing in it says so.
  it.each([
    [1999, undefined],
    [
      2000,
      'Open Food Facts answered "zork" with 2000 suggestions, the most one lookup asks for, so this list and its count may leave tags out. Narrow the search term with a more specific word.',
    ],
  ])('says whether an answer of %d suggestions may be cut', async (size, notice) => {
    const taxonomy = makeTaxonomy();
    stubOptions(
      Array.from({ length: size }, (_, n) => ({ id: `en:zork-${n}`, text: `Zork ${n}` })),
    );

    await expect(page(taxonomy, ['categories', 'zork'], size - 1, 20)).resolves.toEqual({
      ids: [`en:zork-${size - 1}`],
      facet: 'categories',
      matched_in_facet: size,
      ...(notice && { notice }),
    });
  });

  it('says both that nothing matched and that the answer may be cut', async () => {
    const taxonomy = makeTaxonomy();
    stubOptions(
      Array.from({ length: 2000 }, (_, n) => ({ id: `en:other-${n}`, text: `Other ${n}` })),
    );

    const { matched_in_facet, notice } = await page(taxonomy, ['categories', 'zork'], 0, 20);
    expect(matched_in_facet).toBe(0);
    expect(notice).toMatch(
      /^No categories tag matched "zork" .* with 2000 suggestions, the most one/,
    );
  });

  it('pages the closed facets and the reference lists without a request', async () => {
    const taxonomy = makeTaxonomy();
    stubOptions([]);

    await expect(page(taxonomy, ['nova_groups'], 2, 20)).resolves.toEqual({
      ids: ['3', '4'],
      facet: 'nova_groups',
      total_in_facet: 4,
      matched_in_facet: 4,
    });
    await expect(page(taxonomy, ['nutrition_grades', 'average'], 1, 20)).resolves.toMatchObject({
      ids: ['d'],
      matched_in_facet: 2,
    });
    await expect(page(taxonomy, ['categories'], 70, 20)).resolves.toEqual({
      ids: ['en:vinegars', 'en:whipped-creams', 'en:wholemeal-breads'],
      facet: 'categories',
      matched_in_facet: 73,
      notice: expect.stringContaining("This is this server's offline categories sample"),
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it.each([
    { offset: 0, ids: ['en:fermented-milk-products', 'en:milks'] },
    { offset: 2, ids: ['en:plant-based-milk-alternatives'] },
    { offset: 200, ids: [] },
  ])(
    'marks a failed lookup at offset $offset, counting the sample it pages instead',
    async ({ offset, ids }) => {
      const taxonomy = makeTaxonomy();
      global.fetch = vi.fn(async () => mockResponse('unavailable', 503));

      await expect(
        onFakeTimers(() => page(taxonomy, ['categories', 'milk'], offset, 2)),
      ).resolves.toEqual({
        ids,
        facet: 'categories',
        lookup_failed: true,
        matched_in_facet: 3,
        notice: `The live Open Food Facts categories vocabulary could not be reached or gave no usable answer (Open Food Facts is unavailable (HTTP 503): unavailable (failed after 4 attempts)). These ${ids.length} result(s) come from this server's offline sample of 73 entries, so a term the sample does not cover reads as no match here even when the tag exists upstream. Retry for an authoritative answer.`,
      });
    },
  );

  it('counts nothing when a lookup fails on a term the sample holds nothing for', async () => {
    const taxonomy = makeTaxonomy();
    global.fetch = vi.fn(async () => mockResponse('unavailable', 503));

    const result = await onFakeTimers(() => page(taxonomy, ['categories', 'kombucha'], 0, 20));

    expect(result).toMatchObject({ ids: [], lookup_failed: true });
    expect(result.notice).toContain('a term the sample does not cover reads as no match here');
    // A count of 0 belongs to a vocabulary that answered.
    expect(result).not.toHaveProperty('matched_in_facet');
  });

  it.each(['origins', 'ingredients'] as const)(
    'counts nothing for %s, which has no sample, when a lookup fails or no term is given',
    async (facet) => {
      const taxonomy = makeTaxonomy();
      stubSilentVocabulary();

      const failed = await page(taxonomy, [facet, 'a'], 200, 200);
      expect(failed).toMatchObject({ ids: [], lookup_failed: true });
      expect(failed.notice).toContain('the empty list does not mean the term has no tag');
      expect(failed).not.toHaveProperty('matched_in_facet');

      const termless = await page(taxonomy, [facet], 200, 200);
      expect(termless).toMatchObject({ ids: [], facet });
      expect(termless.notice).toContain('without a search term');
      expect(termless).not.toHaveProperty('matched_in_facet');
      expect(termless).not.toHaveProperty('lookup_failed');
    },
  );
});

describe('TaxonomyService — the known-present check after an empty answer (#105)', () => {
  const globalFetch = global.fetch;
  const VERDICT_TTL_MS = 5 * 60_000;
  const noMatch = (value: string) => ({ value, resolution: 'normalized', reason: 'no_match' });
  const unavailable = (value: string) => ({
    value,
    resolution: 'normalized',
    reason: 'lookup_failed',
    cause: 'unavailable',
  });
  /** How many of the requests sent were the countries vocabulary's known-present check. */
  const checksSent = () => sentTerms().filter((term) => term === 'kenya').length;

  /**
   * Stubs the autocomplete: every term's own lookup answers nothing after `lookupDelayMs[term]`
   * (at once when unlisted), and each known-present check stays in flight until `answerCheck`
   * releases it or its signal aborts. `checkEntered` resolves when a check is in flight.
   */
  function stubPendingCheck(lookupDelayMs: Record<string, number> = {}) {
    const releases: ((options: unknown[]) => void)[] = [];
    let entered: () => void = () => undefined;
    const checkEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    global.fetch = vi.fn((input: unknown, init?: RequestInit) => {
      const term = new URL(String(input)).searchParams.get('q') ?? '';
      if (!asksKnownTerm(input)) {
        const answer = mockResponse({ took: 1, timed_out: false, options: [] });
        const delayMs = lookupDelayMs[term];
        return delayMs === undefined
          ? Promise.resolve(answer)
          : new Promise<Response>((resolve) => setTimeout(() => resolve(answer), delayMs));
      }
      entered();
      return new Promise<Response>((resolve, reject) => {
        const release = (options: unknown[]) =>
          resolve(mockResponse({ took: 1, timed_out: false, options }));
        releases.push(release);
        init?.signal?.addEventListener('abort', () => {
          releases.splice(releases.indexOf(release), 1);
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    }) as typeof fetch;
    return {
      checkEntered,
      /** Answers the oldest check still in flight. */
      answerCheck: (options: unknown[] = [{ id: 'en:kenya', text: 'Kenya' }]) =>
        releases.shift()?.(options),
    };
  }

  afterEach(() => {
    global.fetch = globalFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['categories', 'skyr'],
    ['labels', 'demeter'],
    ['allergens', 'kiwi'],
    ['additives', 'e171'],
    ['countries', 'kenya'],
    ['ingredients', 'inulin'],
  ] as const)(
    'looks %s up under its plural 2.x name, and checks it with %j',
    async (facet, known) => {
      stubOptions([]);

      await expect(
        makeTaxonomy().canonicalizeTag(facet, 'zzqx', createMockContext()),
      ).resolves.toEqual(noMatch('en:zzqx'));

      const names = vi
        .mocked(global.fetch)
        .mock.calls.map(([url]) => new URL(String(url)).searchParams.get('taxonomy_names'));
      expect(names).toEqual([facet, facet, facet]);
      expect(sentTerms()).toEqual(['zzqx', known, 'zzqx']);
    },
  );

  it('reads an empty answer as lookup_failed / unavailable when the known term answers nothing too, caching nothing and logging an error', async () => {
    const taxonomy = makeTaxonomy();
    const ctx = createMockContext();
    stubSilentVocabulary();

    await expect(taxonomy.canonicalizeTag('allergens', 'en:mango', ctx)).resolves.toEqual(
      unavailable('en:mango'),
    );
    expect(sentTerms()).toEqual(['mango', 'kiwi']);
    const logged = (ctx.log as MockContextLogger).calls.filter(({ level }) => level === 'error');
    expect(logged).toHaveLength(1);
    expect(logged[0]?.data).toMatchObject({
      facet: 'allergens',
      value: 'en:mango',
      cause: 'unavailable',
    });

    // Not cached: the next call asks the vocabulary again.
    stubOptions([{ id: 'en:mango', text: 'Mango' }]);
    await expect(taxonomy.canonicalizeTag('allergens', 'en:mango', ctx)).resolves.toEqual({
      value: 'en:mango',
      resolution: 'vocabulary',
    });
    expect(global.fetch).toHaveBeenCalledOnce();
  });

  it('keeps a silent verdict for its period: a later empty lookup reads unavailable with no second check', async () => {
    const taxonomy = makeTaxonomy();
    stubSilentVocabulary();
    vi.useFakeTimers();

    await expect(
      taxonomy.canonicalizeTag('countries', 'Never Land', createMockContext()),
    ).resolves.toEqual(unavailable('en:never-land'));
    await vi.advanceTimersByTimeAsync(VERDICT_TTL_MS - 1);
    await expect(
      taxonomy.canonicalizeTag('countries', 'Atlantis', createMockContext()),
    ).resolves.toEqual(unavailable('en:atlantis'));

    expect(sentTerms()).toEqual(['Never Land', 'kenya', 'Atlantis']);
  });

  it('leaves the empty answer no_match, cached, when the check answers, and checks again only once the verdict expires', async () => {
    const taxonomy = makeTaxonomy();
    const ctx = createMockContext();
    stubOptions([]);
    vi.useFakeTimers();

    await expect(taxonomy.canonicalizeTag('countries', 'Never Land', ctx)).resolves.toEqual(
      noMatch('en:never-land'),
    );
    await taxonomy.canonicalizeTag('countries', 'Never Land', ctx);
    await vi.advanceTimersByTimeAsync(VERDICT_TTL_MS - 1);
    await expect(taxonomy.canonicalizeTag('countries', 'Atlantis', ctx)).resolves.toEqual(
      noMatch('en:atlantis'),
    );
    expect(sentTerms()).toEqual(['Never Land', 'kenya', 'Never Land', 'Atlantis', 'Atlantis']);

    await vi.advanceTimersByTimeAsync(1);
    await taxonomy.canonicalizeTag('countries', 'El Dorado', ctx);
    expect(sentTerms()).toEqual([
      'Never Land',
      'kenya',
      'Never Land',
      'Atlantis',
      'Atlantis',
      'El Dorado',
      'kenya',
      'El Dorado',
    ]);
  });

  it('takes an answer with suggestions as the verdict, until it expires', async () => {
    const taxonomy = makeTaxonomy();
    const ctx = createMockContext();
    // A vocabulary that answers `US` and nothing else, its known term included: a check sent
    // here would read as silent.
    global.fetch = vi.fn(async (input: unknown) =>
      mockResponse({
        took: 1,
        timed_out: false,
        options:
          new URL(String(input)).searchParams.get('q') === 'US'
            ? [{ id: 'en:united-states', text: 'US' }]
            : [],
      }),
    );
    vi.useFakeTimers();

    await taxonomy.canonicalizeTag('countries', 'US', ctx);
    await expect(taxonomy.canonicalizeTag('countries', 'Never Land', ctx)).resolves.toEqual(
      noMatch('en:never-land'),
    );
    expect(sentTerms()).toEqual(['US', 'Never Land', 'Never Land']);

    await vi.advanceTimersByTimeAsync(VERDICT_TTL_MS);
    await expect(taxonomy.canonicalizeTag('countries', 'Atlantis', ctx)).resolves.toEqual(
      unavailable('en:atlantis'),
    );
    expect(sentTerms()).toEqual(['US', 'Never Land', 'Never Land', 'Atlantis', 'kenya']);
  });

  it('leaves the value lookup_failed / budget_spent when the budget refuses the check, caching nothing', async () => {
    const taxonomy = makeTaxonomy(1);
    const ctx = createMockContext();
    stubOptions([]);
    vi.useFakeTimers();

    await expect(taxonomy.canonicalizeTag('countries', 'Never Land', ctx)).resolves.toEqual({
      value: 'en:never-land',
      resolution: 'normalized',
      reason: 'lookup_failed',
      cause: 'budget_spent',
      retryAfter: 60,
    });
    // The check was refused before anything was sent.
    expect(sentTerms()).toEqual(['Never Land']);

    // Nothing cached and no verdict settled: once the slot frees, the value is looked up again.
    await vi.advanceTimersByTimeAsync(60_001);
    await taxonomy.canonicalizeTag('countries', 'Never Land', ctx);
    expect(sentTerms()).toEqual(['Never Land', 'Never Land']);
  });

  it('ends the call as cancelled when the caller aborts during the check, caching nothing', async () => {
    const taxonomy = makeTaxonomy();
    const { checkEntered, answerCheck } = stubPendingCheck();
    const controller = new AbortController();

    const pending = taxonomy.canonicalizeTag(
      'countries',
      'Never Land',
      createMockContext({ signal: controller.signal }),
    );
    pending.catch(() => undefined);
    await checkEntered;
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });

    // No verdict and no answer were kept: the next caller looks the value up and checks again.
    const next = taxonomy.canonicalizeTag('countries', 'Never Land', createMockContext());
    await vi.waitFor(() => expect(checksSent()).toBe(2));
    answerCheck();
    await expect(next).resolves.toEqual(noMatch('en:never-land'));
    expect(sentTerms()).toEqual(['Never Land', 'kenya', 'Never Land', 'kenya', 'Never Land']);
  });

  it('shares one check between concurrent empty lookups on one facet', async () => {
    const taxonomy = makeTaxonomy();
    const { checkEntered, answerCheck } = stubPendingCheck();
    const ctx = createMockContext();

    const first = taxonomy.canonicalizeTag('countries', 'Never Land', ctx);
    await checkEntered;
    const second = taxonomy.canonicalizeTag('countries', 'Atlantis', ctx);
    await vi.waitFor(() => expect(sentTerms()).toContain('Atlantis'));
    answerCheck();

    await expect(Promise.all([first, second])).resolves.toEqual([
      noMatch('en:never-land'),
      noMatch('en:atlantis'),
    ]);
    expect(checksSent()).toBe(1);
  });

  it('keeps the cancellation of the caller that started a check from the one sharing it, which checks again', async () => {
    const taxonomy = makeTaxonomy();
    const { checkEntered, answerCheck } = stubPendingCheck();
    const controller = new AbortController();

    const starter = taxonomy.canonicalizeTag(
      'countries',
      'Never Land',
      createMockContext({ signal: controller.signal }),
    );
    starter.catch(() => undefined);
    await checkEntered;
    const sharer = taxonomy.canonicalizeTag('countries', 'Atlantis', createMockContext());
    await vi.waitFor(() => expect(sentTerms()).toContain('Atlantis'));
    controller.abort();

    await expect(starter).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    await vi.waitFor(() => expect(checksSent()).toBe(2));
    answerCheck();
    await expect(sharer).resolves.toEqual(noMatch('en:atlantis'));
  });

  it("sends the check within what is left of the caller's lookup deadline", async () => {
    const taxonomy = makeTaxonomy();
    stubPendingCheck({ 'Never Land': 15_000 });
    vi.useFakeTimers();
    let settledAtMs = -1;
    const start = Date.now();
    const pending = taxonomy
      .canonicalizeTag('countries', 'Never Land', createMockContext())
      .then((result) => {
        settledAtMs = Date.now() - start;
        return result;
      });

    await vi.advanceTimersByTimeAsync(120_000);

    await expect(pending).resolves.toEqual(unavailable('en:never-land'));
    expect(settledAtMs).toBe(20_000);
  });

  it("stops a caller waiting on another caller's check at its own deadline, leaving the check to its starter", async () => {
    const taxonomy = makeTaxonomy();
    // `Atlantis` is looked up first and answers just before its deadline; `Never Land`, looked up
    // 18 s later, answers at once and starts the check, under its own later deadline.
    const { answerCheck } = stubPendingCheck({ Atlantis: 19_000 });
    vi.useFakeTimers();
    const start = Date.now();
    const settledAt: Record<string, number> = {};
    const track = (value: string) =>
      taxonomy.canonicalizeTag('countries', value, createMockContext()).then((result) => {
        settledAt[value] = Date.now() - start;
        return result;
      });

    const late = track('Atlantis');
    await vi.advanceTimersByTimeAsync(18_000);
    const early = track('Never Land');
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(late).resolves.toEqual(unavailable('en:atlantis'));
    expect(settledAt.Atlantis).toBe(20_000);
    expect(settledAt).not.toHaveProperty('Never Land');

    answerCheck();
    await expect(early).resolves.toEqual(noMatch('en:never-land'));
    expect(checksSent()).toBe(1);
  });
});

describe('TaxonomyService — caller cancellation (#60)', () => {
  const globalFetch = global.fetch;
  /** Resolves when the stubbed autocomplete fetch has been entered and is holding its request open. */
  let fetchEntered: Promise<void>;

  /**
   * Stubs the autocomplete with a request that stays in flight until its signal aborts, then
   * rejects the way a real fetch does. Calls after the first answer `options` at once, so a second
   * caller's own lookup can complete.
   */
  function stubHangingThen(options: { id: string; text: string }[] = []): void {
    let entered: () => void = () => undefined;
    fetchEntered = new Promise((resolve) => {
      entered = resolve;
    });
    let calls = 0;
    global.fetch = vi.fn((_input: unknown, init?: RequestInit) => {
      calls += 1;
      if (calls > 1) {
        return Promise.resolve(mockResponse({ took: 1, timed_out: false, options }));
      }
      entered();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted.', 'AbortError')),
        );
      });
    }) as typeof fetch;
  }

  /** Starts `run`, aborts the controller once the lookup is in flight, and returns its rejection. */
  async function abortMidFetch(
    controller: AbortController,
    run: () => Promise<unknown>,
  ): Promise<unknown> {
    const pending = run();
    pending.catch(() => undefined);
    await fetchEntered;
    controller.abort();
    return pending.then(
      () => {
        throw new Error('Expected the aborted call to reject.');
      },
      (error: unknown) => error,
    );
  }

  afterEach(() => {
    global.fetch = globalFetch;
    vi.restoreAllMocks();
  });

  it('ends canonicalizeTag as cancelled, never as lookup_failed, and retries nothing', async () => {
    const taxonomy = makeTaxonomy();
    stubHangingThen();
    const controller = new AbortController();

    const error = await abortMidFetch(controller, () =>
      taxonomy.canonicalizeTag(
        'countries',
        'Never Land',
        createMockContext({ signal: controller.signal }),
      ),
    );

    expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(global.fetch).toHaveBeenCalledOnce();
  });

  it('caches nothing for a cancelled lookup, so the next caller asks the vocabulary', async () => {
    const taxonomy = makeTaxonomy();
    stubHangingThen([{ id: 'en:united-states', text: 'US' }]);
    const controller = new AbortController();
    await abortMidFetch(controller, () =>
      taxonomy.canonicalizeTag('countries', 'US', createMockContext({ signal: controller.signal })),
    );

    await expect(taxonomy.canonicalizeTag('countries', 'US', createMockContext())).resolves.toEqual(
      { value: 'en:united-states', resolution: 'vocabulary' },
    );
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps one caller's cancellation from the callers sharing its lookup, replacing it once", async () => {
    const taxonomy = makeTaxonomy();
    stubHangingThen([{ id: 'en:united-states', text: 'US' }]);
    const controller = new AbortController();
    const owner = taxonomy.canonicalizeTag(
      'countries',
      'US',
      createMockContext({ signal: controller.signal }),
    );
    owner.catch(() => undefined);
    await fetchEntered;
    // Each joins the lookup the first caller started, then sees it end in that caller's cancellation.
    const joiners = Array.from({ length: 4 }, () =>
      taxonomy.canonicalizeTag('countries', 'US', createMockContext()),
    );
    controller.abort();

    await expect(owner).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    await expect(Promise.all(joiners)).resolves.toEqual(
      Array.from({ length: 4 }, () => ({ value: 'en:united-states', resolution: 'vocabulary' })),
    );
    // The cancelled request, then one replacement shared by every caller still waiting.
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  describe('a joiner restarting a cancelled lookup (#75)', () => {
    const UNCHECKED = {
      value: 'en:kiwi',
      resolution: 'normalized',
      reason: 'lookup_failed',
      cause: 'unavailable',
    };

    /** Every request stays in flight until its signal aborts, then rejects with the abort reason. */
    function stubHung(): void {
      global.fetch = vi.fn(
        (_input: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          }),
      ) as typeof fetch;
    }

    /** Starts a lookup of `en:kiwi` now and reports how it settled, timed from its own call. */
    function startLookup(
      taxonomy: TaxonomyService,
      signal?: AbortSignal,
    ): Promise<{ afterMs: number; value?: unknown; error?: unknown }> {
      const startedAt = Date.now();
      return taxonomy
        .canonicalizeTag('allergens', 'en:kiwi', createMockContext(signal ? { signal } : {}))
        .then(
          (value) => ({ afterMs: Date.now() - startedAt, value }),
          (error: unknown) => ({ afterMs: Date.now() - startedAt, error }),
        );
    }

    beforeEach(() => {
      stubHung();
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([19_999, 100])(
      'settles a joiner within its own 20 s when the lookup it joined is cancelled at %i ms',
      async (cancelAtMs) => {
        const taxonomy = makeTaxonomy();
        const controller = new AbortController();
        const owner = startLookup(taxonomy, controller.signal);
        await vi.advanceTimersByTimeAsync(1);
        const joiner = startLookup(taxonomy);
        await vi.advanceTimersByTimeAsync(cancelAtMs - 1);
        controller.abort();
        await vi.advanceTimersByTimeAsync(120_000);

        await expect(owner).resolves.toMatchObject({
          error: { code: JsonRpcErrorCode.RequestCancelled },
        });
        await expect(joiner).resolves.toEqual({ afterMs: 20_000, value: UNCHECKED });
      },
    );

    it('settles a later joiner within its own 20 s when the restarted lookup is cancelled too', async () => {
      const taxonomy = makeTaxonomy();
      const first = new AbortController();
      const second = new AbortController();
      const a = startLookup(taxonomy, first.signal);
      await vi.advanceTimersByTimeAsync(1);
      const b = startLookup(taxonomy, second.signal);
      await vi.advanceTimersByTimeAsync(1);
      const c = startLookup(taxonomy);
      await vi.advanceTimersByTimeAsync(98);
      // At 100 ms: b, the first joiner back, restarts the lookup and c joins the restart.
      first.abort();
      await vi.advanceTimersByTimeAsync(9_900);
      // At 10,000 ms: c restarts it with what is left of its own 20 s.
      second.abort();
      await vi.advanceTimersByTimeAsync(120_000);

      for (const cancelled of [a, b]) {
        await expect(cancelled).resolves.toMatchObject({
          error: { code: JsonRpcErrorCode.RequestCancelled },
        });
      }
      await expect(c).resolves.toEqual({ afterMs: 20_000, value: UNCHECKED });
      // One lookup in flight at a time: the original, b's restart, and c's.
      expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    it('ends a joiner its own caller cancels at once, leaving the shared lookup to its starter', async () => {
      const taxonomy = makeTaxonomy();
      const controller = new AbortController();
      const owner = startLookup(taxonomy);
      await vi.advanceTimersByTimeAsync(1);
      const joiner = startLookup(taxonomy, controller.signal);
      await vi.advanceTimersByTimeAsync(99);
      controller.abort();
      await vi.advanceTimersByTimeAsync(120_000);

      // Its own cancellation, when it landed: never the shared lookup's lookup_failed 20 s later.
      const settled = await joiner;
      expect(settled.afterMs).toBe(99);
      expect(settled.error).toBe(controller.signal.reason);
      expect(settled).not.toHaveProperty('value');
      // The starter's lookup runs on, two attempts in its 20 s, and nothing restarts it.
      await expect(owner).resolves.toEqual({ afterMs: 20_000, value: UNCHECKED });
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    it('ends a joiner with nothing left of its 20 s as lookup_failed, sending no request', async () => {
      const taxonomy = makeTaxonomy();
      const controller = new AbortController();
      let requestsAtCancel = -1;
      // Armed before the lookup's own deadline timer, so the cancellation lands first at 20 s.
      setTimeout(() => {
        requestsAtCancel = vi.mocked(global.fetch).mock.calls.length;
        controller.abort();
      }, 20_000);
      const owner = startLookup(taxonomy, controller.signal);
      const joiner = startLookup(taxonomy);
      await vi.advanceTimersByTimeAsync(120_000);

      await expect(owner).resolves.toMatchObject({
        error: { code: JsonRpcErrorCode.RequestCancelled },
      });
      await expect(joiner).resolves.toEqual({ afterMs: 20_000, value: UNCHECKED });
      expect(global.fetch).toHaveBeenCalledTimes(requestsAtCancel);
    });
  });

  it('ends search() as cancelled, never as the offline fallback', async () => {
    const taxonomy = makeTaxonomy();
    stubHangingThen();
    const controller = new AbortController();

    const error = await abortMidFetch(controller, () =>
      taxonomy.search('categories', 'lentil', 20, createMockContext({ signal: controller.signal })),
    );

    expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(global.fetch).toHaveBeenCalledOnce();
  });

  it('keeps the offline fallback for an upstream failure that is not a cancellation', async () => {
    const taxonomy = makeTaxonomy();
    global.fetch = vi.fn(async () => mockResponse({ detail: 'refused' }, 400));

    const result = await taxonomy.search('categories', 'cheese', 20, createMockContext());

    expect(result.tags.map((tag) => tag.id)).toEqual(['en:cheeses', 'en:fresh-cheeses']);
    expect(result.notice).toContain('could not be reached or gave no usable answer');
  });

  describe.each([
    ['a timed-out answer', () => mockResponse(AUTOCOMPLETE_TIMED_OUT)],
    ['a 503', () => mockResponse('unavailable', 503)],
  ])('an abort during the backoff after %s', (_label, answer) => {
    /** Runs `run` until its first attempt failed and it is sleeping, then aborts the controller. */
    async function abortDuringBackoff(
      controller: AbortController,
      run: () => Promise<unknown>,
    ): Promise<unknown> {
      global.fetch = vi.fn(async () => answer());
      vi.useFakeTimers();
      try {
        const settled = run().then(
          () => {
            throw new Error('Expected the aborted call to reject.');
          },
          (error: unknown) => error,
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(global.fetch).toHaveBeenCalledOnce();

        controller.abort();
        await vi.advanceTimersByTimeAsync(0);
        return await settled;
      } finally {
        vi.useRealTimers();
      }
    }

    it('ends canonicalizeTag as cancelled, never as lookup_failed, and caches nothing', async () => {
      const taxonomy = makeTaxonomy();
      const controller = new AbortController();

      const error = await abortDuringBackoff(controller, () =>
        taxonomy.canonicalizeTag(
          'allergens',
          'en:kiwi',
          createMockContext({ signal: controller.signal }),
        ),
      );

      expect(error).toMatchObject({ name: 'AbortError' });
      expect(global.fetch).toHaveBeenCalledOnce();

      stubOptions([{ id: 'en:kiwi', text: 'Kiwi' }]);
      await expect(
        taxonomy.canonicalizeTag('allergens', 'en:kiwi', createMockContext()),
      ).resolves.toEqual({ value: 'en:kiwi', resolution: 'vocabulary' });
    });

    it('ends search() as cancelled, never as the offline sample', async () => {
      const taxonomy = makeTaxonomy();
      const controller = new AbortController();

      const error = await abortDuringBackoff(controller, () =>
        taxonomy.search(
          'categories',
          'cheese',
          20,
          createMockContext({ signal: controller.signal }),
        ),
      );

      expect(error).toMatchObject({ name: 'AbortError' });
      expect(global.fetch).toHaveBeenCalledOnce();
    });
  });

  describe('an abort in a retried attempt (#72)', () => {
    /** Answers 503, then holds the retry open and aborts the controller from inside it. */
    function stub503ThenAbort(controller: AbortController): void {
      let calls = 0;
      global.fetch = vi.fn((_input: unknown, init?: RequestInit) => {
        calls += 1;
        if (calls === 1) return Promise.resolve(mockResponse('unavailable', 503));
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError')),
          );
          controller.abort();
        });
      }) as typeof fetch;
    }

    it('ends canonicalizeTag as cancelled on the second attempt', async () => {
      const taxonomy = makeTaxonomy();
      const controller = new AbortController();
      stub503ThenAbort(controller);

      const error = await onFakeTimers(() =>
        taxonomy
          .canonicalizeTag('allergens', 'en:kiwi', createMockContext({ signal: controller.signal }))
          .then(
            () => {
              throw new Error('Expected the aborted call to reject.');
            },
            (rejection: unknown) => rejection,
          ),
      );

      expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      expect((error as Error).message).toContain('was aborted');
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    it('ends search() as cancelled on the second attempt', async () => {
      const taxonomy = makeTaxonomy();
      const controller = new AbortController();
      stub503ThenAbort(controller);

      const error = await onFakeTimers(() =>
        taxonomy
          .search('categories', 'cheese', 20, createMockContext({ signal: controller.signal }))
          .then(
            () => {
              throw new Error('Expected the aborted call to reject.');
            },
            (rejection: unknown) => rejection,
          ),
      );

      expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      expect((error as Error).message).toContain('was aborted');
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });
  });
});

describe('slugTagValue', () => {
  it('keeps letters outside ASCII and lowercases them', () => {
    expect(slugTagValue('ÉPICERIE Fine')).toBe('épicerie-fine');
    expect(slugTagValue('Шоколад')).toBe('шоколад');
  });

  it('collapses runs of separators and trims them from both ends', () => {
    expect(slugTagValue(' -- a  //  b -- ')).toBe('a-b');
  });

  it('lowercases one character at a time, so a final capital sigma becomes σ, as Perl lc does', () => {
    expect(slugTagValue('ΟΛΥΜΠΟΣ')).toBe('ολυμποσ');
    expect(slugTagValue('ΣΟΦΟΣ ΚΑΦΕΣ')).toBe('σοφοσ-καφεσ');
    // A lowercase final sigma typed as such stays one.
    expect(slugTagValue('ολυμπος')).toBe('ολυμπος');
  });

  it('keeps every accent, as the default normalization does for taxonomy values', () => {
    expect(slugTagValue('Côte d’Or')).toBe('côte-d-or');
    expect(slugTagValue('Meßmer Kærgården')).toBe('meßmer-kærgården');
  });
});

/**
 * Brands as printed and the tag Product Opener stores each under (the text index's `brands`,
 * 2026-11-24): the `xx` slug folds a fixed list of Latin letters and keeps every other mark.
 */
const STORED_BRAND_TAGS: [string, string][] = [
  ['Nutella', 'nutella'],
  ["Ben & Jerry's", 'ben-jerry-s'],
  ['M.&M.', 'm-m'],
  ['Nestlé', 'nestle'],
  ['Häagen-Dazs', 'haagen-dazs'],
  ['Meßmer', 'messmer'],
  ['Kærgården', 'kaergarden'],
  ['Cœur de Lion', 'coeur-de-lion'],
  ['Côte d’Or', 'cote-d-or'],
  ['Çaykur', 'caykur'],
  ['Kinh Đô', 'kinh-đo'],
  ['ΟΛΥΜΠΟΣ', 'ολυμποσ'],
  ['Løgismose', 'løgismose'],
  ['Łowicz', 'łowicz'],
  ['Vĩnh Hảo', 'vĩnh-hảo'],
  ['Δέλτα', 'δέλτα'],
  ['Красный Октябрь', 'красный-октябрь'],
  ['Весёлый молочник', 'весёлый-молочник'],
  ['ブルボン', 'ブルボン'],
  ['농심', '농심'],
  ['康师傅', '康师傅'],
  ['المراعي', 'المراعي'],
  ["Kellogg's", 'kellogg-s'],
  ["M&M's", 'm-m-s'],
  ['Dr. Oetker', 'dr-oetker'],
  ['Ţară Şcoală Ăla', 'tara-scoala-ala'],
  ['xx:nutella', 'nutella'],
  ['en:nutella', 'nutella'],
  ["FR:Ben & Jerry's", 'ben-jerry-s'],
];

describe('brand IDs on both search paths (#98)', () => {
  it.each(['Tesco', 'tesco', 'xx:TESCO'])('covers typed capitals for %s (#136)', (value) => {
    expect(brandTextIds(value).sort()).toEqual(['tesco', 'xx:TESCO', 'xx:Tesco', 'xx:tesco']);
  });

  it.each(['‘', 'ʼ', '’', "'"])('matches both stored apostrophes for %s (#137)', (mark) => {
    expect(brandTextIds(`Ben & Jerry${mark}s`)).toEqual(
      expect.arrayContaining(["xx:Ben & Jerry's", 'xx:Ben & Jerry’s', 'ben-jerry-s']),
    );
  });

  it.each(STORED_BRAND_TAGS)(
    'reaches %j under %j, the tag Product Opener stores, on the live tag path and the text path',
    (input, stored) => {
      expect(brandLiveIds(input)).toContain(stored === input ? input : `xx:${stored}!`);
      expect(brandTextIds(input)).toEqual(expect.arrayContaining([stored, `xx:${stored}`]));
    },
  );
});

describe('brandLiveIds', () => {
  it.each([
    ['nutella', ['nutella', 'xx:Nutella!', 'xx:NUTELLA!']],
    ['heinz', ['heinz', 'xx:Heinz!', 'xx:HEINZ!']],
    ['nutell', ['nutell', 'xx:Nutell!', 'xx:NUTELL!']],
    ['ブルボン', ['ブルボン']],
  ])('sends %j with its exact typed variants', (brand, ids) => {
    expect(brandLiveIds(brand)).toEqual(ids);
  });

  it.each<[string, string[]]>([
    // Live 2026-11-24: 16 products as given, 23 with the key beside it.
    [
      'Красный Октябрь',
      [
        'Красный Октябрь',
        'xx:красный-октябрь!',
        'xx:красный октябрь!',
        'xx:КРАСНЫЙ ОКТЯБРЬ!',
        'xx:Красный-Октябрь!',
        'xx:КРАСНЫЙ-ОКТЯБРЬ!',
      ],
    ],
    ['  Nutella  ', ['Nutella', 'xx:nutella!', 'xx:NUTELLA!']],
    ['xx:nutella', ['xx:nutella', 'xx:nutella!', 'xx:Nutella!', 'xx:NUTELLA!']],
    ['ΌΛΥΜΠΟΣ', ['ΌΛΥΜΠΟΣ', 'xx:όλυμποσ!', 'xx:όλυμπος!', 'xx:Όλυμπος!', 'xx:Όλυμποσ!']],
  ])('sends %j as given, then its key as an exact stored tag', (input, ids) => {
    expect(brandLiveIds(input)).toEqual(ids);
  });

  it.each<[string, string[]]>([
    [
      '7-Up',
      [
        '7-Up',
        'xx:7-up!',
        'xx:7up!',
        'xx:seven-up!',
        'xx:7-UP!',
        'xx:7UP!',
        'xx:Seven-Up!',
        'xx:SEVEN-UP!',
        'xx:7 up!',
        'xx:7 Up!',
        'xx:7 UP!',
        'xx:seven up!',
        'xx:Seven Up!',
        'xx:SEVEN UP!',
      ],
    ],
    [
      '7 Up',
      [
        '7 Up',
        'xx:7-up!',
        'xx:7up!',
        'xx:seven-up!',
        'xx:7 up!',
        'xx:7 UP!',
        'xx:7-Up!',
        'xx:7-UP!',
        'xx:7UP!',
        'xx:Seven-Up!',
        'xx:SEVEN-UP!',
        'xx:seven up!',
        'xx:Seven Up!',
        'xx:SEVEN UP!',
      ],
    ],
    [
      'Seven Up',
      [
        'Seven Up',
        'xx:seven-up!',
        'xx:7up!',
        'xx:7-up!',
        'xx:seven up!',
        'xx:SEVEN UP!',
        'xx:Seven-Up!',
        'xx:SEVEN-UP!',
        'xx:7UP!',
        'xx:7-Up!',
        'xx:7-UP!',
        'xx:7 up!',
        'xx:7 Up!',
        'xx:7 UP!',
      ],
    ],
    [
      '7up',
      [
        '7up',
        'xx:7-up!',
        'xx:seven-up!',
        'xx:7UP!',
        'xx:7-Up!',
        'xx:7-UP!',
        'xx:Seven-Up!',
        'xx:SEVEN-UP!',
        'xx:7 up!',
        'xx:7 Up!',
        'xx:7 UP!',
        'xx:seven up!',
        'xx:Seven Up!',
        'xx:SEVEN UP!',
      ],
    ],
    [
      'Andechser',
      [
        'Andechser',
        'xx:andechser!',
        'xx:andechser-natur!',
        'xx:ANDECHSER!',
        'xx:Andechser-Natur!',
        'xx:ANDECHSER-NATUR!',
        'xx:andechser natur!',
        'xx:Andechser Natur!',
        'xx:ANDECHSER NATUR!',
      ],
    ],
    [
      'kelloggs',
      [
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
      ],
    ],
  ])('sends %j as given, then every key of its brand entry that differs from it', (input, ids) => {
    expect(brandLiveIds(input)).toEqual(ids);
  });

  it.each<[string, string]>([
    // Live 2026-12-15 the text index held 13 products under the brand `-`.
    ['-', 'xx:-!'],
    ['™', 'xx:™!'],
    ['xx:-', 'xx:-!'],
    ['!!!', 'xx:!!!!'],
  ])('sends %j, which keys to nothing, as its exact stored tag (#118)', (brand, id) => {
    expect(brandLiveIds(brand)).toEqual([id]);
  });

  it.each<[string, string[]]>([
    ['-196', ['xx:-196!', 'xx:196!']],
    ['-PLOSION', ['xx:-PLOSION!', 'xx:plosion!']],
    // Product Opener reads the prefix first. Also match the exact contributor spelling.
    ['xx:-196', ['xx:-196', 'xx:196!', 'xx:-196!']],
  ])('sends %j, a hyphen-led brand, so the hyphen never negates (#126)', (brand, ids) => {
    expect(brandLiveIds(brand)).toEqual(ids);
  });

  it.each<[string, string[]]>([
    ['Dolce, Gusto', ['xx:dolce-gusto!', 'xx:nescafe-dolce-gusto!', 'xx:by-nescafe-dolce-gusto!']],
    ['GOOD | PROTEIN', ['xx:good-protein!']],
    ['Salt <b> Straw', ['xx:salt-b-straw!']],
    ['-a,b', ['xx:a-b!']],
  ])(
    'sends %j under its keys alone, since the live search would split or cut it (#126)',
    (brand, ids) => {
      expect(brandLiveIds(brand)).toEqual(ids);
    },
  );
});

describe('what a tag value must hold to be sent (#118)', () => {
  it.each([
    ['-'],
    [','],
    ['!!!'],
    ['en:'],
    ['en:-'],
    ['<>'],
    ['|'],
    ['%'],
    ['…'],
    ['\u200B'],
    ['FR: ™'],
  ])('finds no tag in %j', (value) => {
    expect(namesTag(value)).toBe(false);
  });

  it.each([['en:milk'], ['0'], ['🍫'], ['チーズ'], ['。'], ['<cheeses>'], ['-50%'], ['en:-milk']])(
    'finds a tag in %j',
    (value) => {
      expect(namesTag(value)).toBe(true);
    },
  );

  it.each([['xx:'], [' en: '], ['xx:\u200B'], [','], ['|'], ['-|'], ['xx:,'], ['<>'], ['<']])(
    'finds no brand in %j, a bare prefix or punctuation the live search would split or cut',
    (value) => {
      expect(namesBrand(value)).toBe(false);
    },
  );

  it.each([['-'], ['™'], ['xx:-'], ['!!!'], ['🍫'], ['Nutella'], ['Dolce, Gusto'], ['a|b']])(
    'finds a brand in %j',
    (value) => {
      expect(namesBrand(value)).toBe(true);
    },
  );
});

describe('taxonomyLiveIds', () => {
  it.each([
    ['en:milk'],
    ['Milk'],
    ['🍫'],
    ['チーズ'],
    ['黄豆，大豆，酱油'],
    ['fr:-50% de sucre'],
    ['it:-schiacciatine'],
    ['EL:ΣΑΛΑΤΕΣ'],
  ])('sends %j as typed, which Product Opener canonicalizes itself (#126)', (value) => {
    expect(taxonomyLiveIds(value)).toEqual([value]);
  });

  it.each<[string, string[]]>([
    ['<cheeses>', ['en:cheeses']],
    ['L-Glutamic acid, monosodium salt', ['en:l-glutamic-acid-monosodium-salt']],
    ['-50% de sucre', ['en:50-de-sucre']],
    ['\u0085-50% de sucre', ['en:50-de-sucre']],
    ['organic,fair-trade', ['en:organic-fair-trade']],
    ['fr:Kéfir 2,5 %', ['fr:kéfir-2-5']],
    ['CO<sub>2</sub>', ['en:co-sub-2-sub']],
    ['a|b', ['en:a-b']],
    ['EL:ΣΑΛΑΤΕΣ, ΦΡΟΥΤΑ', ['el:σαλατεσ-φρουτα', 'el:σαλατες-φρουτα']],
  ])('sends %j as the IDs the text index gets, never as syntax (#126)', (value, ids) => {
    expect(taxonomyLiveIds(value)).toEqual(ids);
  });
});

/**
 * How `/api/v2/search` reads a `*_tags` parameter: `remove_tags_and_quote`, then
 * `add_params_to_query` (Product Opener, lib/ProductOpener/Text.pm and Display.pm, 2026-12-14).
 * Perl's `\s` holds U+0085 and not U+FEFF, the reverse of JavaScript's, and its `split` drops
 * trailing empty fields.
 */
function productOpenerClauses(param: string): { negated: boolean; anyOf: string[] }[] {
  const PERL_SPACE =
    '[\\t-\\r \\u0085\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000]';
  const text = param
    .replace(/<[^>]*>/g, '')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(new RegExp(`^${PERL_SPACE}+|${PERL_SPACE}+$`, 'g'), '');
  const tags = text.split(',');
  while (tags.at(-1) === '') tags.pop();
  return tags.map((tag) => ({
    negated: tag.startsWith('-'),
    anyOf: tag.replace(/^-/, '').split('|'),
  }));
}

describe('a value as /api/v2/search reads it (#126)', () => {
  it('parses the operators Product Opener documents', () => {
    expect(productOpenerClauses('a,b|c,-d')).toEqual([
      { negated: false, anyOf: ['a'] },
      { negated: false, anyOf: ['b', 'c'] },
      { negated: true, anyOf: ['d'] },
    ]);
    expect(productOpenerClauses('<cheeses>')).toEqual([]);
    expect(productOpenerClauses('\u0085-milk')).toEqual([{ negated: true, anyOf: ['milk'] }]);
  });

  /**
   * Every ID sent must arrive as one required clause whose alternatives are those IDs: none
   * dropped, split, negated, or cut. The values are random runs of the characters that parser
   * reads, those that look like them, and letters of several scripts.
   */
  describe('reads every ID a value is sent under as one clause', () => {
    const PIECES = [
      ...'-,|<>!:. aenxb1½%"&’',
      '🍫',
      'é',
      'ー',
      'Σ',
      '\u200B',
      '\u2060',
      '\u0085',
      '\u0301',
      '\u2212',
      '\u2013',
      '\uFF0C',
      '\uFF5C',
      '\n',
      'en:',
      'xx:',
    ];
    // Park and Miller's generator, so a failure names the same value on every run.
    let state = 20261214;
    const next = (bound: number) => {
      state = (state * 48271) % 2147483647;
      return state % bound;
    };
    // Draw once in seed order so a partition keeps the same cases regardless of test scheduling.
    const groups = Array.from({ length: 10 }, (_, index) => ({
      index,
      values: Array.from({ length: 4_000 }, () =>
        Array.from({ length: 1 + next(8) }, () => PIECES[next(PIECES.length)])
          .join('')
          .trim(),
      ),
    }));
    it.each(groups)('preserves each alternative in group $index', ({ values }) => {
      const unspaced = (text: string) => text.replace(/[\s\u0085]/g, '');
      const mangled: string[] = [];
      let sent = 0;
      for (const value of values) {
        const sendable = [
          ...(namesTag(value) && !readTagOperators(value) ? [taxonomyLiveIds(value)] : []),
          ...(namesBrand(value) ? [brandLiveIds(value)] : []),
        ];
        for (const ids of sendable) {
          sent++;
          const clauses = productOpenerClauses(ids.join('|'));
          const whole =
            clauses.length === 1 &&
            clauses[0]?.negated === false &&
            clauses[0].anyOf.length === ids.length &&
            unspaced(clauses[0].anyOf.join('|')) ===
              unspaced(ids.join('|')).replace(/"/g, '&quot;');
          if (!whole) mangled.push(`${JSON.stringify(value)} -> ${ids.join('|')}`);
        }
      }
      expect(mangled).toEqual([]);
      expect(sent).toBeGreaterThan(values.length);
    });
  });
});

describe('brandTextIds', () => {
  it.each<[string, string[]]>([
    // Live 2026-11-24: Heinz under `xx:heinz` (3,157) and bare `heinz` (523).
    ['heinz', ['xx:heinz', 'heinz', 'xx:Heinz', 'xx:HEINZ']],
    // Live 2026-11-24: 16 under the typed form, 7 under the slug.
    [
      'Красный Октябрь',
      [
        'xx:Красный Октябрь',
        'красный-октябрь',
        'xx:красный-октябрь',
        'xx:красный октябрь',
        'xx:КРАСНЫЙ ОКТЯБРЬ',
        'xx:Красный-Октябрь',
        'xx:КРАСНЫЙ-ОКТЯБРЬ',
      ],
    ],
    [
      'xx:Красный Октябрь',
      [
        'xx:Красный Октябрь',
        'красный-октябрь',
        'xx:красный-октябрь',
        'xx:красный октябрь',
        'xx:КРАСНЫЙ ОКТЯБРЬ',
        'xx:Красный-Октябрь',
        'xx:КРАСНЫЙ-ОКТЯБРЬ',
      ],
    ],
    [
      "en:Ben & Jerry's",
      [
        "xx:Ben & Jerry's",
        'ben-jerry-s',
        'xx:ben-jerry-s',
        'xx:Ben & Jerry’s',
        "xx:ben & jerry's",
        'xx:ben & jerry’s',
        "xx:BEN & JERRY'S",
        'xx:BEN & JERRY’S',
        'xx:Ben-Jerry-S',
        'xx:BEN-JERRY-S',
        'xx:ben jerry s',
        'xx:Ben Jerry S',
        'xx:BEN JERRY S',
      ],
    ],
  ])('sends %j as typed under xx:, then its key bare and under xx:', (input, ids) => {
    expect(brandTextIds(input)).toEqual(ids);
  });

  it('sends every key of a brand entry, bare and under xx:', () => {
    expect(brandTextIds('7-Up')).toEqual([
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
    ]);
    expect(brandTextIds('Andechser')).toEqual([
      'xx:Andechser',
      'andechser',
      'xx:andechser',
      'andechser-natur',
      'xx:andechser-natur',
      'xx:ANDECHSER',
      'xx:Andechser-Natur',
      'xx:ANDECHSER-NATUR',
      'xx:andechser natur',
      'xx:Andechser Natur',
      'xx:ANDECHSER NATUR',
    ]);
  });

  /**
   * A key folds sigma, but a stored slug keeps the `ς` of a name typed in lowercase: live
   * 2026-11-24 the index holds 10 Όλυμπος products under `όλυμπος` and none under `όλυμποσ`.
   */
  it.each<[string, string[]]>([
    [
      'ΌΛΥΜΠΟΣ',
      ['xx:ΌΛΥΜΠΟΣ', 'όλυμποσ', 'xx:όλυμποσ', 'όλυμπος', 'xx:όλυμπος', 'xx:Όλυμπος', 'xx:Όλυμποσ'],
    ],
    [
      'Όλυμπος',
      ['xx:Όλυμπος', 'όλυμποσ', 'xx:όλυμποσ', 'όλυμπος', 'xx:όλυμπος', 'xx:ΌΛΥΜΠΟΣ', 'xx:Όλυμποσ'],
    ],
    [
      'xx:ΣΟΦΟΣ ΚΑΦΕΣ',
      [
        'xx:ΣΟΦΟΣ ΚΑΦΕΣ',
        'σοφοσ-καφεσ',
        'xx:σοφοσ-καφεσ',
        'σοφος-καφες',
        'xx:σοφος-καφες',
        'xx:σοφος καφες',
        'xx:Σοφος Καφες',
        'xx:Σοφοσ-Καφεσ',
        'xx:ΣΟΦΟΣ-ΚΑΦΕΣ',
        'xx:σοφοσ καφεσ',
        'xx:Σοφοσ Καφεσ',
      ],
    ],
  ])('sends %j also under the final-ς spelling of its key', (input, ids) => {
    expect(brandTextIds(input)).toEqual(ids);
  });

  it.each([
    // A sigma that opens a word, or sits inside one, is never final.
    ['ΜΑΣΤΙΧΑ', ['xx:ΜΑΣΤΙΧΑ', 'μαστιχα', 'xx:μαστιχα', 'xx:Μαστιχα']],
    ['Σ', ['xx:Σ', 'σ', 'xx:σ']],
  ])('sends %j under one spelling of its key when no sigma ends a word', (input, ids) => {
    expect(brandTextIds(input)).toEqual(ids);
  });

  it.each([
    ['™', ['xx:™']],
    ['xx:', ['xx:']],
  ])(
    'sends %j, which keys to nothing, under its typed form alone, never an empty group',
    (input, ids) => {
      expect(brandTextIds(input)).toEqual(ids);
    },
  );

  it('matches no entry by part of a name: nutell keys to itself alone', () => {
    expect(brandTextIds('nutell')).toEqual(['xx:nutell', 'nutell', 'xx:Nutell', 'xx:NUTELL']);
  });
});

describe('taxonomyTextIds', () => {
  /**
   * A taxonomy value nothing confirmed goes to the text index under the ID Product Opener would
   * normalize it to, which lowercases one character at a time, and under the ID of its whole-string
   * lowercase when that spells it differently: a record whose tag came from text typed in lowercase
   * carries the final `ς` (`el:σαλατες`), one typed in capitals the `σ` (`el:σαλατεσ`).
   */
  it.each([
    ['EL:ΣΑΛΑΤΕΣ', ['el:σαλατεσ', 'el:σαλατες']],
    ['el:ΣΑΛΑΤΕΣ', ['el:σαλατεσ', 'el:σαλατες']],
    // No language prefix reads as English, as Product Opener normalizes it.
    ['ΒΙΟΛΟΓΙΚΟΣ', ['en:βιολογικοσ', 'en:βιολογικος']],
    ['el:ΣΑΛΑΤΕΣ ΦΡΟΥΤΩΝ', ['el:σαλατεσ-φρουτων', 'el:σαλατες-φρουτων']],
    ['  EL:ΣΑΛΑΤΕΣ  ', ['el:σαλατεσ', 'el:σαλατες']],
  ])(
    'sends %j under its normalized ID, then the final-ς ID a whole-string lowercase gives',
    (input, ids) => {
      expect(taxonomyTextIds(input)).toEqual(ids);
    },
  );

  it.each([
    ['el:σαλάτες', 'el:σαλάτες'],
    ['el:σαλατεσ', 'el:σαλατεσ'],
    // A capital sigma inside a word lowercases to σ either way.
    ['EL:ΜΑΣΤΙΧΑ', 'el:μαστιχα'],
    ['EN:Organic', 'en:organic'],
    ['US', 'en:us'],
  ])('sends %j under one ID when both lowercasings agree', (input, id) => {
    expect(taxonomyTextIds(input)).toEqual([id]);
  });
});

/**
 * Per-call thread CPU in ms: the least of five samples, each a batch of calls run until it has
 * spent 5 ms, so a garbage-collection pause, which only adds time, and the timer's resolution on a
 * small input never read as growth.
 */
function cpuMsPerCall(run: () => void): number {
  let least = Number.POSITIVE_INFINITY;
  for (let sample = 0; sample < 5; sample++) {
    const start = process.threadCpuUsage();
    let calls = 0;
    let spentMs = 0;
    do {
      run();
      calls++;
      const used = process.threadCpuUsage(start);
      spentMs = (used.user + used.system) / 1000;
    } while (spentMs < 5);
    least = Math.min(least, spentMs / calls);
  }
  return least;
}

describe('brand slug timing', () => {
  /**
   * The brand reaches the slug with no length bound but the transport's: 1 MiB over HTTP, none on
   * stdio. Doubles the input from 5k to 320k characters, bounding CPU at each size before the next
   * runs, so a quadratic fails in seconds. The 5k baseline is timed again beside each size and the
   * full span asserts on the least growth across those pairs, since a baseline timed once can run on
   * a faster core than a later size.
   */
  it.each([
    ['one long line ending in a break', (n: number) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['breaks throughout', (n: number) => '  \r\n'.repeat(n / 4)],
    ['a long dash run', (n: number) => '-'.repeat(n)],
    ['dots between letters', (n: number) => 'a.'.repeat(n / 2)],
    ['mixed apostrophes', (n: number) => "a’b'cʼ".repeat(n / 6)],
    ['folded letters that expand', (n: number) => 'ßœæ'.repeat(n / 3)],
    ['capital sigmas', (n: number) => 'Σ'.repeat(n)],
    // A whole-string lowercase looks past case-ignorable marks on both sides of each capital sigma.
    ['capital sigmas between combining marks', (n: number) => 'Σ́́'.repeat(n / 3)],
    ['combining marks only', (n: number) => '́'.repeat(n)],
    ['decomposed accents', (n: number) => 'é'.repeat(n / 2)],
    ['repeated language prefixes', (n: number) => 'xx:'.repeat(n / 3)],
    // Each one is folded to σ in a brand key, and spelled ς again for the text index.
    ['small final sigmas', (n: number) => 'ος '.repeat(n / 3)],
    ['small final sigmas between combining marks', (n: number) => 'ος́́ '.repeat(n / 5)],
  ])(
    'slugs %s in linear time',
    (_shape, build) => {
      /**
       * Every key and ID a brand is looked up or sent under: its brand keys, synonyms included,
       * and the IDs the live tag path and the text index match it under.
       */
      const slugAll = (text: string) => {
        brandKeys(text);
        brandLiveIds(text);
        brandTextIds(text);
      };
      const baseline = build(5_000);
      const baselines: number[] = [];
      let largest = 0;
      for (let n = 10_000; n <= 320_000; n *= 2) {
        const input = build(n);
        baselines.push(cpuMsPerCall(() => slugAll(baseline)));
        largest = cpuMsPerCall(() => slugAll(input));
        // 2 µs per character plus a floor: generous for linear work, far under a quadratic's.
        expect(largest).toBeLessThan(5 + n * 0.002);
      }
      // 64× the input: linear stays near 64×, quadratic would reach 4,096×.
      expect(largest / Math.max(...baselines)).toBeLessThan(256);
    },
    0,
  );
});

describe('browse term folding timing (#105)', () => {
  /**
   * A browse term reaches the fold with no length bound but the transport's. It is folded once per
   * call and matched against short vocabulary texts, so a closed facet, which sends nothing, times
   * the fold alone. Same doubling, bounds, and baseline pairing as the brand slug timing above.
   */
  it.each([
    ['one long line ending in a break', (n: number) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['breaks throughout', (n: number) => '  \r\n'.repeat(n / 4)],
    ['a long dash run', (n: number) => '-'.repeat(n)],
    ['words a separator apart', (n: number) => 'nova-1 '.repeat(n / 7)],
    ['precomposed accents', (n: number) => 'é'.repeat(n)],
    ['decomposed accents', (n: number) => 'é'.repeat(n / 2)],
    ['combining marks only', (n: number) => '́'.repeat(n)],
    ['folded letters that expand', (n: number) => 'ßœæ'.repeat(n / 3)],
  ])(
    'folds %s in linear time',
    (_shape, build) => {
      const taxonomy = makeTaxonomy();
      const ctx = createMockContext();
      // A closed facet settles synchronously: the call's whole cost is spent before it returns.
      const browse = (term: string) => void taxonomy.search('nova_groups', term, 20, ctx);
      const baseline = build(5_000);
      const baselines: number[] = [];
      let largest = 0;
      for (let n = 10_000; n <= 320_000; n *= 2) {
        const input = build(n);
        baselines.push(cpuMsPerCall(() => browse(baseline)));
        largest = cpuMsPerCall(() => browse(input));
        expect(largest).toBeLessThan(5 + n * 0.002);
      }
      expect(largest / Math.max(...baselines)).toBeLessThan(256);
    },
    0,
  );
});

describe('normalization under the stream-safe bound (UAX #15)', () => {
  /**
   * Combining-mark runs are capped at 30 before normalizing (UAX #15 Stream-Safe Text Format), so
   * text whose runs stay under the cap — all real text — keeps the tag ID and brand key it had.
   */
  it.each([
    ['Crème Brûlée', 'crème-brûlée', ['en:crème-brûlée'], 'creme-brulee'],
    ['Pâtes à tartiner', 'pâtes-à-tartiner', ['en:pâtes-à-tartiner'], 'pates-a-tartiner'],
    ['ΌΛΥΜΠΟΣ', 'όλυμποσ', ['en:όλυμποσ', 'en:όλυμπος'], 'όλυμποσ'],
    ['EL:ΣΑΛΑΤΕΣ', 'el-σαλατεσ', ['el:σαλατεσ', 'el:σαλατες'], 'σαλατεσ'],
    ['Σαλάτες', 'σαλάτες', ['en:σαλάτες'], 'σαλάτεσ'],
    ['Phở Bò Tái', 'phở-bò-tái', ['en:phở-bò-tái'], 'phở-bo-tai'],
    ['Nước mắm', 'nước-mắm', ['en:nước-mắm'], 'nước-mắm'],
    // Decomposed input, its stacked marks out of canonical order: NFC composes them.
    ['Việt Nam', 'việt-nam', ['en:việt-nam'], 'việt-nam'],
    ['नमस्ते', 'नमस्ते', ['en:नमस्ते'], 'नमस्ते'],
    ['น้ำปลา', 'น้ำปลา', ['en:น้ำปลา'], 'น้ำปลา'],
    ['Nestlé', 'nestlé', ['en:nestlé'], 'nestle'],
    ['Häagen-Dazs', 'häagen-dazs', ['en:häagen-dazs'], 'haagen-dazs'],
    ['Źabka', 'źabka', ['en:źabka'], 'źabka'],
    ['Lögismose', 'lögismose', ['en:lögismose'], 'logismose'],
  ])('keeps %j its tag ID, text IDs, and brand key', (text, id, textIds, key) => {
    expect(tagIdOf(text, false)).toBe(id);
    expect(taxonomyTextIds(text)).toEqual(textIds);
    expect(brandKey(text)).toBe(key);
  });

  /**
   * Every whole-string normalization caller-sized text reaches: a brand's keys and the IDs each
   * search path sends it under, and a taxonomy value's text IDs and slug. Same doubling, bounds,
   * and baseline pairing as the brand slug timing above.
   */
  it.each([
    ['one long line ending in a break', (n: number) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['breaks throughout', (n: number) => '  \r\n'.repeat(n / 4)],
    ['text held to the stream-safe bound', (n: number) => `a${'̖́'.repeat(n / 2)}`],
  ])(
    'normalizes %s in linear time',
    (_shape, build) => {
      const normalizeAll = (text: string) => {
        brandKeys(text);
        brandLiveIds(text);
        brandTextIds(text);
        taxonomyTextIds(text);
        slugTagValue(text);
      };
      const baseline = build(5_000);
      const baselines: number[] = [];
      let largest = 0;
      for (let n = 10_000; n <= 320_000; n *= 2) {
        const input = build(n);
        baselines.push(cpuMsPerCall(() => normalizeAll(baseline)));
        largest = cpuMsPerCall(() => normalizeAll(input));
        expect(largest).toBeLessThan(5 + n * 0.002);
      }
      expect(largest / Math.max(...baselines)).toBeLessThan(256);
    },
    0,
  );
});
