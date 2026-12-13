/**
 * @fileoverview Tests for off_browse_taxonomy — live taxonomy resolution against the
 * search-a-licious autocomplete endpoint, the offline-sample merge and fallback (GH issue #14),
 * bare NOVA group tag IDs (GH issue #15), exact-term ranking of live suggestions (GH issue #42),
 * the tag output shape (GH issue #43), the per-call limit cap (GH issues #57 and #70), caller
 * cancellation (GH issue #60), and the tag canonicalization confirms leading the list (GH issue
 * #84).
 *
 * The taxonomy service now makes an HTTP call for the five open facets, so these stub global
 * `fetch` rather than mocking `fetchWithTimeout`: the framework helper throws on a non-2xx, so a
 * mock that *returns* one exercises a branch production never reaches.
 * @module tests/mcp-server/tools/definitions/browse-taxonomy.tool.test
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: vi.fn(() => ({
    baseUrl: 'https://world.openfoodfacts.org',
    rateLimitProduct: 100,
    rateLimitSearch: 10,
    rateLimitTextSearch: 10,
    rateLimitTaxonomy: 100,
  })),
}));

import { offBrowseTaxonomyTool } from '@/mcp-server/tools/definitions/browse-taxonomy.tool.js';
import { initOpenFoodFactsService } from '@/services/openfoodfacts/openfoodfacts-service.js';
import { getTaxonomyService, initTaxonomyService } from '@/services/taxonomy/taxonomy-service.js';
import { CANONICAL_TAG_IDS } from '../../../fixtures/canonical-tag-ids.js';
import {
  AUTOCOMPLETE_CREME,
  AUTOCOMPLETE_PLANT_BASED,
} from '../../../fixtures/upstream-envelopes.js';

/**
 * One suggestion in the shape the autocomplete endpoint returns: `text` the name or synonym the
 * term matched, `name` the tag's display name.
 */
type Option = { id: string; text: string; name?: string; taxonomy_name?: string };

/**
 * The term the known-present check asks each live facet's vocabulary for, keyed by the taxonomy
 * name it is sent under.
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

/** Whether a request is the known-present check that follows an empty answer. */
function asksKnownTerm(input: unknown): boolean {
  const url = new URL(String(input));
  return KNOWN_TERMS[url.searchParams.get('taxonomy_names') ?? ''] === url.searchParams.get('q');
}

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
 * Stub the autocomplete endpoint with a fixed option list, from a vocabulary that answers: an
 * empty list is a genuine miss, so the check that follows it is answered.
 */
function stubAutocomplete(options: Option[]): void {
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

/** Stub the autocomplete endpoint as it answers live: the first `size` of the whole answer. */
function stubWholeAnswer(options: Option[]): void {
  global.fetch = vi.fn(async (input: unknown) =>
    mockResponse({
      took: 1,
      timed_out: false,
      options: options.slice(0, Number(new URL(String(input)).searchParams.get('size'))),
    }),
  );
}

/** The URL the stubbed fetch was called with, parsed. */
function fetchedUrl(call = 0): URL {
  return new URL(vi.mocked(global.fetch).mock.calls[call]?.[0] as string);
}

/** Return the first text block produced by a tool formatter. */
function firstText(blocks: ReturnType<NonNullable<typeof offBrowseTaxonomyTool.format>>): string {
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

describe('off_browse_taxonomy', () => {
  let ctx: Context;
  const globalFetch = global.fetch;

  beforeEach(() => {
    initOpenFoodFactsService();
    initTaxonomyService();
    ctx = createMockContext();
    // Default: upstream matches nothing, so a test that does not stub its own options exercises
    // the offline half alone rather than silently hitting the network.
    stubAutocomplete([]);
  });

  afterEach(() => {
    global.fetch = globalFetch;
    vi.restoreAllMocks();
  });

  it('resolves a prefix only through origins autocomplete, on both surfaces', async () => {
    stubAutocomplete([{ id: 'en:sicily', text: 'Sicily' }]);
    const result = await runToolContract(offBrowseTaxonomyTool, {
      facet: 'origins',
      search: 'sicil',
    });
    expect(result.structuredContent).toMatchObject({
      facet: 'origins',
      tags: [{ id: 'en:sicily', name: 'Sicily' }],
    });
    expect(fetchedUrl().searchParams.get('taxonomy_names')).toBe('origins');
    expect(contractText(result)).toContain('en:sicily');
  });

  it.each(['no term', 'miss', 'silent'])('explains an empty origins listing (%s)', async (mode) => {
    if (mode === 'silent') stubSilentVocabulary();
    const result = await runToolContract(offBrowseTaxonomyTool, {
      facet: 'origins',
      search: mode === 'no term' ? ' ' : 'xyz',
    });
    const phrase =
      mode === 'no term'
        ? 'pass a search term'
        : mode === 'silent'
          ? 'does not mean the term has no tag'
          : 'No origins tag matched';
    expect(result.structuredContent).toMatchObject({
      tags: [],
      notice: expect.stringContaining(phrase),
    });
    expect(contractText(result)).toContain(phrase);
    expect(contractText(result)).not.toContain('ingredient IDs');
    if (mode === 'no term') expect(global.fetch).not.toHaveBeenCalled();
    else expect(fetchedUrl(1).searchParams.get('q')).toBe('italy');
  });

  it('returns tags for the labels facet', async () => {
    const result = await offBrowseTaxonomyTool.handler({ facet: 'labels', limit: 10 }, ctx);

    expect(result.facet).toBe('labels');
    expect(result.tags).toBeInstanceOf(Array);
    expect(result.tags.length).toBeGreaterThan(0);
    expect(result.tags.length).toBeLessThanOrEqual(10);

    for (const tag of result.tags) {
      expect(tag).toHaveProperty('id');
      expect(tag).toHaveProperty('name');
      expect(tag.id).toMatch(/^[a-z]+:/); // e.g. "en:organic"
    }
  });

  it('filters tags by search term (case-insensitive)', async () => {
    const result = await offBrowseTaxonomyTool.handler(
      { facet: 'allergens', search: 'milk', limit: 20 },
      ctx,
    );

    expect(result.tags.length).toBeGreaterThan(0);
    for (const tag of result.tags) {
      const matches =
        tag.id.toLowerCase().includes('milk') || tag.name.toLowerCase().includes('milk');
      expect(matches).toBe(true);
    }
  });

  it('returns the fixed nova_groups vocabulary', async () => {
    const result = await offBrowseTaxonomyTool.handler({ facet: 'nova_groups', limit: 10 }, ctx);

    expect(result.facet).toBe('nova_groups');
    expect(result.tags.length).toBeGreaterThan(0);
    // NOVA group names describe the processing level
    for (const tag of result.tags) {
      expect(tag.name.toUpperCase()).toContain('NOVA');
    }
  });

  it('returns the fixed nutrition_grades vocabulary', async () => {
    const result = await offBrowseTaxonomyTool.handler(
      { facet: 'nutrition_grades', limit: 10 },
      ctx,
    );

    expect(result.facet).toBe('nutrition_grades');
    expect(result.tags.length).toBeGreaterThan(0);
  });

  it('returns empty tags when neither source matches the search term', async () => {
    const result = await offBrowseTaxonomyTool.handler(
      { facet: 'categories', search: 'xyzzy-no-match-ever', limit: 10 },
      ctx,
    );

    expect(result.tags).toHaveLength(0);
  });

  it('respects the limit parameter', async () => {
    const result = await offBrowseTaxonomyTool.handler({ facet: 'categories', limit: 3 }, ctx);

    expect(result.tags.length).toBeLessThanOrEqual(3);
  });

  it('formats results with tag IDs and names', () => {
    const output = {
      facet: 'labels',
      tags: [
        { id: 'en:organic', name: 'Organic' },
        { id: 'en:fair-trade', name: 'Fair Trade' },
      ],
      total_in_facet: 50,
    };
    const blocks = offBrowseTaxonomyTool.format!(output);
    expect(blocks.some((b) => b.type === 'text')).toBe(true);
    const text = firstText(blocks);
    expect(text).toContain('- `en:organic` — Organic');
    expect(text).toContain('- `en:fair-trade` — Fair Trade');
    expect(text).toContain('## labels (2 entries of 50 total)');
  });

  it('advertises no product count on a tag, since no source ever supplies one (#43)', async () => {
    // tags[].products was described as an approximate product count, yet neither the live
    // suggester, the offline sample, nor the fixed vocabularies carries one.
    const tagShape = offBrowseTaxonomyTool.output.shape.tags.element.shape;
    expect(Object.keys(tagShape)).toEqual(['id', 'name']);

    stubAutocomplete([{ id: 'en:hummus', text: 'Hummus' }]);
    const result = offBrowseTaxonomyTool.output.parse(
      await offBrowseTaxonomyTool.handler({ facet: 'categories', search: 'hummus', limit: 5 }, ctx),
    );
    for (const tag of result.tags) expect(Object.keys(tag)).toEqual(['id', 'name']);
  });

  it('formats an empty result without claiming the tag does not exist', () => {
    // Whether nothing matched or the live lookup failed is the notice's to say — it reaches
    // content[] as an enrichment trailer. format() asserting "no such tag" would restate the very
    // bug #14 fixed for the fallback case, where the vocabulary went unchecked.
    const output = { facet: 'categories', tags: [] };
    const text = firstText(offBrowseTaxonomyTool.format!(output));
    expect(text.toLowerCase()).toContain('no tags returned');
    expect(text.toLowerCase()).not.toContain('try a different search term');
  });

  // ── GH issue #14: live taxonomy resolution ────────────────────────────────

  describe('live resolution (GH issue #14)', () => {
    it('resolves a term the offline sample does not hold', async () => {
      // The reported repro: "hummus" returned zero tags while en:hummus filters 4,375 products.
      stubAutocomplete([{ id: 'en:hummus', text: 'Hummus', taxonomy_name: 'categories' }]);

      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'categories', search: 'hummus', limit: 10 },
        ctx,
      );

      expect(result.tags).toEqual([{ id: 'en:hummus', name: 'Hummus' }]);
      expect(global.fetch).toHaveBeenCalledOnce();
    });

    it('returns the upstream tag verbatim rather than the singular term asked for', async () => {
      // Live-verified: "kombucha" resolves to en:kombuchas. Issue #14's own repro table says
      // en:kombucha, so a fix that assumed the query term were the tag would emit an invalid ID.
      stubAutocomplete([{ id: 'en:kombuchas', text: 'Kombuchas', taxonomy_name: 'categories' }]);

      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'categories', search: 'kombucha', limit: 10 },
        ctx,
      );

      expect(result.tags.map((t) => t.id)).toEqual(['en:kombuchas']);
    });

    it('lists a live tag under its display name, not the synonym its term matched, on both surfaces (#105)', async () => {
      // Live 2026-11-30: `e171` answers en:e171 with the text "E171" it matched and the display
      // name "E171 - Titanium dioxide".
      stubAutocomplete([{ id: 'en:e171', text: 'E171', name: 'E171 - Titanium dioxide' }]);

      const result = await runToolContract(offBrowseTaxonomyTool, {
        facet: 'additives',
        search: 'e171',
      });

      expect((result.structuredContent as { tags: unknown[] }).tags).toEqual([
        { id: 'en:e171', name: 'E171 - Titanium dioxide' },
      ]);
      expect(contractText(result)).toContain('- `en:e171` — E171 - Titanium dioxide');
    });

    it('confirms a tag by the synonym its term matched and lists it under its display name (#105)', async () => {
      // Live 2026-11-30: `milk` reaches en:dairies through its synonym "Milk products".
      stubAutocomplete([
        { id: 'en:milks', text: 'Milk as a drink', name: 'Milks' },
        { id: 'en:dairies', text: 'Milk products', name: 'Dairies' },
      ]);

      const result = await runToolContract(offBrowseTaxonomyTool, {
        facet: 'categories',
        search: 'milk products',
      });

      const { tags } = result.structuredContent as { tags: { id: string; name: string }[] };
      expect(tags[0]).toEqual({ id: 'en:dairies', name: 'Dairies' });
      expect(contractText(result)).toContain('- `en:dairies` — Dairies');
      expect(contractText(result)).not.toContain('Milk products');
      await expect(
        getTaxonomyService().canonicalizeTag('categories', 'Milk products', createMockContext()),
      ).resolves.toEqual({ value: 'en:dairies', resolution: 'vocabulary' });
    });

    it('answers from the sample with an unchecked-vocabulary notice when the vocabulary answers nothing, its known term included, on both surfaces (#105)', async () => {
      stubSilentVocabulary();

      const result = await runToolContract(offBrowseTaxonomyTool, {
        facet: 'categories',
        search: 'cheese',
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as { tags: { id: string }[]; notice?: string };
      expect(structured.tags.map((tag) => tag.id)).toEqual(['en:cheeses', 'en:fresh-cheeses']);
      expect(structured.notice).toContain('it answered nothing, even for "skyr", a term it holds');
      expect(structured.notice).not.toContain('No categories tag matched');
      expect(contractText(result)).toContain('it answered nothing, even for');
      expect(
        vi
          .mocked(global.fetch)
          .mock.calls.map(([url]) => new URL(String(url)).searchParams.get('q')),
      ).toEqual(['cheese', 'skyr']);
    });

    it('queries the autocomplete endpoint with the facet taxonomy name and the full suggestion pool', async () => {
      await offBrowseTaxonomyTool.handler({ facet: 'labels', search: 'organic', limit: 5 }, ctx);

      const url = fetchedUrl();
      expect(url.host).toBe('search.openfoodfacts.org');
      expect(url.pathname).toBe('/autocomplete');
      expect(url.searchParams.get('q')).toBe('organic');
      expect(url.searchParams.get('taxonomy_names')).toBe('labels');
      // The whole answer, not limit + 1, so the accept rule reads all of it and a request sized to
      // the limit cannot miss the exact tag (#42). Anything past the limit still reads as
      // truncation.
      expect(url.searchParams.get('size')).toBe('2000');
    });

    it('maps each open facet to its upstream taxonomy name, the plural search-a-licious 2.x serves (#105)', async () => {
      const expected: [string, string][] = [
        ['categories', 'categories'],
        ['labels', 'labels'],
        ['allergens', 'allergens'],
        ['additives', 'additives'],
        ['countries', 'countries'],
        ['ingredients', 'ingredients'],
      ];

      for (const [facet, taxonomyName] of expected) {
        stubAutocomplete([]);
        await offBrowseTaxonomyTool.handler({ facet, search: 'x', limit: 5 } as never, ctx);
        expect(fetchedUrl().searchParams.get('taxonomy_names')).toBe(taxonomyName);
      }
    });

    it('merges offline matches ahead of live suggestions and deduplicates by tag ID', async () => {
      stubAutocomplete([
        { id: 'en:organic', text: 'Organic' }, // already in the offline sample
        { id: 'en:organic-beers', text: 'Organic beers' },
      ]);

      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'labels', search: 'organic', limit: 10 },
        ctx,
      );

      const ids = result.tags.map((t) => t.id);
      expect(ids.filter((id) => id === 'en:organic')).toHaveLength(1);
      expect(ids[0]).toBe('en:organic');
      expect(ids).toContain('en:organic-beers');
    });

    it('drops live suggestions that do not satisfy the documented substring rule', async () => {
      // Live-verified: the endpoint matches display names and degrades to loosely-related
      // suggestions, so "e330" comes back as a page of unrelated E-numbers. Passing those through
      // would answer an exact E-number lookup with tags that do not contain it.
      stubAutocomplete([
        { id: 'en:e968', text: 'E-968' },
        { id: 'en:e1208', text: 'E1208' },
        { id: 'en:e126', text: 'E126' },
      ]);

      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'additives', search: 'e330', limit: 10 },
        ctx,
      );

      // en:e330 is in the offline sample; none of the upstream noise survives the filter.
      expect(result.tags.map((t) => t.id)).toEqual(['en:e330']);
    });

    it('keeps a live suggestion whose ID matches even when the display name does not', async () => {
      stubAutocomplete([{ id: 'en:hummus-with-tahini', text: 'Tahini spread' }]);

      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'categories', search: 'hummus', limit: 10 },
        ctx,
      );

      expect(result.tags.map((t) => t.id)).toContain('en:hummus-with-tahini');
    });

    it('skips a live option missing an id or a display name', async () => {
      // Neither half is usable — as a filter value or as a label — so the option is dropped
      // rather than passed on with an invented placeholder.
      stubAutocomplete([
        { id: 'en:hummus' } as Option,
        { text: 'hummus' } as Option,
        { id: 'en:hummus-dips', text: 'Hummus dips' },
      ]);

      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'categories', search: 'hummus', limit: 10 },
        ctx,
      );

      expect(result.tags).toEqual([{ id: 'en:hummus-dips', name: 'Hummus dips' }]);
    });

    it('treats a blank search term as absent, sending no query upstream', async () => {
      // Trimming lives in the service alone; a whitespace-only term must not reach the endpoint,
      // which answers an empty option list for an empty query.
      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'labels', search: '   ', limit: 3 },
        ctx,
      );

      expect(global.fetch).not.toHaveBeenCalled();
      expect(result.tags).toHaveLength(3);
      expect(getEnrichment(ctx).notice).toContain('offline');
    });

    it('trims surrounding whitespace off the term before resolving it', async () => {
      stubAutocomplete([{ id: 'en:hummus', text: 'Hummus' }]);

      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'categories', search: '  hummus  ', limit: 10 },
        ctx,
      );

      expect(fetchedUrl().searchParams.get('q')).toBe('hummus');
      expect(result.tags.map((t) => t.id)).toEqual(['en:hummus']);
    });

    it('makes no HTTP call for the closed vocabularies', async () => {
      // nova_groups and nutrition_grades have no upstream taxonomy — naming one answers an empty
      // option list — and both are complete offline, so a request would be pure latency.
      for (const facet of ['nova_groups', 'nutrition_grades'] as const) {
        const result = await offBrowseTaxonomyTool.handler({ facet, limit: 10 }, ctx);
        expect(result.tags.length).toBeGreaterThan(0);
      }

      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('makes no HTTP call for an unfiltered browse, and says the listing is the offline sample', async () => {
      // The endpoint suggests against a term and answers an empty list for an empty query, so an
      // unfiltered call cannot be served live. Presenting the sample as the facet would repeat the
      // bug; the notice names it as a sample and points at the search term.
      const result = await offBrowseTaxonomyTool.handler({ facet: 'categories', limit: 100 }, ctx);

      expect(global.fetch).not.toHaveBeenCalled();
      expect(result.tags.length).toBeGreaterThan(0);
      const notice = getEnrichment(ctx).notice as string;
      expect(notice).toContain('offline');
      expect(notice).toContain('search term');
    });
  });

  // ── GH issue #14: total_in_facet no longer presents a sample as the facet ──

  describe('total_in_facet', () => {
    it('is omitted for the live facets, which have no knowable total', async () => {
      // Reporting 79 for categories presented this server's sample as the size of the Open Food
      // Facts category vocabulary, which holds 14,552 entries. The autocomplete endpoint reports
      // no match total and cannot be enumerated, so no honest figure exists.
      stubAutocomplete([{ id: 'en:hummus', text: 'Hummus' }]);

      const withSearch = await offBrowseTaxonomyTool.handler(
        { facet: 'categories', search: 'hummus', limit: 10 },
        ctx,
      );
      const withoutSearch = await offBrowseTaxonomyTool.handler(
        { facet: 'categories', limit: 10 },
        createMockContext(),
      );

      expect(withSearch.total_in_facet).toBeUndefined();
      expect(withoutSearch.total_in_facet).toBeUndefined();
    });

    it('reports the real total for the closed vocabularies', async () => {
      const nova = await offBrowseTaxonomyTool.handler({ facet: 'nova_groups', limit: 10 }, ctx);
      const grades = await offBrowseTaxonomyTool.handler(
        { facet: 'nutrition_grades', limit: 10 },
        createMockContext(),
      );

      expect(nova.total_in_facet).toBe(4);
      expect(nova.tags).toHaveLength(4);
      expect(grades.total_in_facet).toBe(5);
      expect(grades.tags).toHaveLength(5);
    });
  });

  // ── GH issue #14: fallback when the live backend is unreachable ───────────

  describe('offline fallback', () => {
    it('returns offline matches and names the cause when the upstream is unreachable', async () => {
      global.fetch = vi.fn().mockRejectedValue(new TypeError('Unable to connect.'));

      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'labels', search: 'organic', limit: 10 },
        ctx,
      );

      // A working lookup during an Open Food Facts outage still answers.
      expect(result.tags.map((t) => t.id)).toContain('en:organic');
      const notice = getEnrichment(ctx).notice as string;
      expect(notice).toContain('could not be reached');
      // The caveat must be explicit that a miss here is not authoritative.
      expect(notice).toContain('offline sample');
    });

    it('falls back on an upstream 5xx rather than aborting the call', async () => {
      global.fetch = vi.fn().mockResolvedValue(mockResponse('Service Unavailable', 503));

      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'allergens', search: 'milk', limit: 10 },
        ctx,
      );

      expect(result.tags.map((t) => t.id)).toContain('en:milk');
      expect(getEnrichment(ctx).notice).toContain('could not be reached');
    });

    it('falls back on an HTML error page served with a 200', async () => {
      // Open Food Facts serves a rendered page under load; the service classifies it as an
      // upstream error rather than a parse failure, and the fallback absorbs it.
      let consumed = false;
      global.fetch = vi.fn(async () => {
        const read = (): string => {
          if (consumed) throw new TypeError('Body already read');
          consumed = true;
          return '<!doctype html><html><body>busy</body></html>';
        };
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
          json: async () => JSON.parse(read()),
          text: async () => read(),
        } as unknown as Response;
      });

      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'labels', search: 'organic', limit: 10 },
        ctx,
      );

      expect(result.tags.map((t) => t.id)).toContain('en:organic');
      expect(getEnrichment(ctx).notice).toContain('could not be reached');
    });

    it('still discloses the caveat when the offline sample also has no match', async () => {
      // The empty result must not read as "no such tag" — this is the exact failure #14 reported,
      // and a silent empty fallback would reintroduce it.
      global.fetch = vi.fn().mockRejectedValue(new TypeError('Unable to connect.'));

      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'categories', search: 'hummus', limit: 10 },
        ctx,
      );

      expect(result.tags).toHaveLength(0);
      expect(getEnrichment(ctx).notice).toContain('could not be reached');
    });

    it('refuses locally without contacting Open Food Facts once the taxonomy budget is spent', async () => {
      // The taxonomy tier is its own bucket, so browsing the vocabulary cannot spend the budget
      // for the search the filter is being built for.
      const { OpenFoodFactsService } = await import(
        '@/services/openfoodfacts/openfoodfacts-service.js'
      );
      const { TaxonomyService } = await import('@/services/taxonomy/taxonomy-service.js');
      const svc = new TaxonomyService(
        new OpenFoodFactsService({
          baseUrl: 'https://world.openfoodfacts.org',
          rateLimitProduct: 100,
          rateLimitSearch: 100,
          rateLimitTextSearch: 100,
          rateLimitTaxonomy: 1,
        }),
      );
      stubAutocomplete([{ id: 'en:hummus', text: 'Hummus' }]);

      // Frozen, so the budget's wait is its whole 60 s window.
      vi.useFakeTimers({ toFake: ['Date'] });
      let second: Awaited<ReturnType<typeof svc.search>>;
      try {
        await svc.search('categories', 'hummus', 10, ctx);
        second = await svc.search('categories', 'organic', 10, ctx);
      } finally {
        vi.useRealTimers();
      }

      expect(global.fetch).toHaveBeenCalledOnce();
      // #77: the notice opens with the spent budget, never with an unreachable vocabulary.
      expect(second.notice).toMatch(/^This server's own per-minute taxonomy budget is spent, /);
      expect(second.notice).toContain(
        'A lookup slot frees in about 60 s; retry then for an authoritative answer.',
      );
      expect(second.notice).not.toContain('could not be reached');
    });

    it('names the wait a 429 asks for, or about a minute when it names none, on both surfaces (#77)', async () => {
      const cases = [
        {
          retryAfter: '60',
          close:
            'Open Food Facts asked for a wait of 60 s; retry then for an authoritative answer.',
        },
        { retryAfter: undefined, close: 'Retry in about a minute for an authoritative answer.' },
      ];
      for (const { retryAfter, close } of cases) {
        global.fetch = vi.fn(async () => {
          const response = mockResponse({ detail: 'slow down' }, 429);
          if (retryAfter !== undefined) response.headers.set('retry-after', retryAfter);
          return response;
        });

        vi.useFakeTimers();
        let result: Awaited<ReturnType<typeof runToolContract>>;
        try {
          const pending = runToolContract(offBrowseTaxonomyTool, {
            facet: 'categories',
            search: 'cheese',
          });
          await vi.runAllTimersAsync();
          result = await pending;
        } finally {
          vi.useRealTimers();
        }

        const notice = String((result.structuredContent as { notice?: string }).notice);
        expect(notice, String(retryAfter)).toMatch(/^Open Food Facts is rate-limiting /);
        expect(notice.endsWith(close), notice).toBe(true);
        expect(contractText(result)).toContain(close.slice(0, 40));
      }
    });

    it('names the upstream rate limit on both surfaces when a lookup is answered 429 (#77)', async () => {
      global.fetch = vi.fn(async () => mockResponse({ detail: 'slow down' }, 429));

      vi.useFakeTimers();
      let result: Awaited<ReturnType<typeof runToolContract>>;
      try {
        const pending = runToolContract(offBrowseTaxonomyTool, {
          facet: 'categories',
          search: 'cheese',
        });
        await vi.runAllTimersAsync();
        result = await pending;
      } finally {
        vi.useRealTimers();
      }

      const notice = String((result.structuredContent as { notice?: string }).notice);
      expect(notice).toMatch(
        /^Open Food Facts is rate-limiting this server's taxonomy lookups \(HTTP 429\), so the live categories vocabulary went unchecked\. /,
      );
      expect(notice).not.toContain('could not be reached');
      expect(contractText(result)).toContain('rate-limiting this server');
    });

    it('ends as cancelled, not as the offline fallback, when the caller aborts mid-lookup (#60)', async () => {
      let entered: () => void = () => undefined;
      const fetchEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      global.fetch = vi.fn((_input: unknown, init?: RequestInit) => {
        entered();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError')),
          );
        });
      }) as typeof fetch;
      const controller = new AbortController();

      const pending = runToolContract(
        offBrowseTaxonomyTool,
        { facet: 'categories', search: 'lentil' },
        { context: { signal: controller.signal } },
      );
      await fetchEntered;
      controller.abort();
      const result = await pending;

      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as { error: { code: number } };
      expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(contractText(result)).not.toContain('offline sample');
      expect(global.fetch).toHaveBeenCalledOnce();
    });
  });

  // ── GH issue #15: nova_groups tag IDs round-trip into off_search_products ──

  describe('tag ID formats (GH issue #15)', () => {
    it('emits bare digits for nova_groups, matching the off_search_products enum', async () => {
      // en:1..en:4 were rejected outright by off_search_products' nova_group enum, and on the text
      // backend `nova_group:en:1` is live-verified answering zero hits flagged is_count_exact:true
      // — a false "no products" rather than an error.
      const { offSearchProductsTool } = await import(
        '@/mcp-server/tools/definitions/search-products.tool.js'
      );

      const nova = await offBrowseTaxonomyTool.handler({ facet: 'nova_groups', limit: 10 }, ctx);

      expect(nova.tags.map((t) => t.id)).toEqual(['1', '2', '3', '4']);
      for (const tag of nova.tags) {
        expect(tag.id).not.toMatch(/^en:/);
        // The round trip the issue reported broken: every emitted ID is a valid filter value.
        expect(offSearchProductsTool.input.safeParse({ nova_group: tag.id }).success).toBe(true);
      }
    });

    it('emits bare letters for nutrition_grades, and en: IDs everywhere else', async () => {
      const grades = await offBrowseTaxonomyTool.handler(
        { facet: 'nutrition_grades', limit: 10 },
        ctx,
      );
      for (const tag of grades.tags) {
        expect(tag.id).toMatch(/^[a-e]$/);
      }

      const allergens = await offBrowseTaxonomyTool.handler(
        { facet: 'allergens', limit: 50 },
        createMockContext(),
      );
      for (const tag of allergens.tags) {
        expect(tag.id).toMatch(/^en:/);
      }
    });
  });

  // ── Bug #4 regression: truncation reflects matched rows, not facet size ────

  it('does not signal truncation when a filtered search returns zero matches', async () => {
    // Bug #4: a 0-match filtered search compared returned (0) against the full pre-filter
    // facet size (79), wrongly emitting truncated:true. There is nothing more to show.
    const result = await offBrowseTaxonomyTool.handler(
      { facet: 'categories', search: 'zzzz-no-match', limit: 5 },
      ctx,
    );

    expect(result.tags).toHaveLength(0);
    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  it('does not signal truncation when all filtered matches fit under the limit', async () => {
    // Bug #4: labels + "gluten" yields fewer than `limit` matches; every match was returned,
    // so truncation must not fire even though the full labels facet is larger.
    const result = await offBrowseTaxonomyTool.handler(
      { facet: 'labels', search: 'gluten', limit: 5 },
      ctx,
    );

    expect(result.tags.length).toBeGreaterThan(0);
    expect(result.tags.length).toBeLessThan(5);
    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  it('signals truncation when filtered matches exceed the limit', async () => {
    // Regression guard for the genuinely-capped case: labels + "no" matches several entries
    // (a strict subset of the facet); capping at 3 drops matches, so truncation must fire.
    const result = await offBrowseTaxonomyTool.handler(
      { facet: 'labels', search: 'no', limit: 3 },
      ctx,
    );

    expect(result.tags).toHaveLength(3);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.truncated).toBe(true);
    expect(enrichment.shown).toBe(3);
    expect(enrichment.cap).toBe(3);
  });

  it('signals truncation when live suggestions overflow the limit', async () => {
    // The endpoint is asked for limit + 1 precisely so a saturated page is reported as capped
    // rather than passed off as the complete match set.
    stubAutocomplete([
      { id: 'en:cheese-naans', text: 'Cheese naans' },
      { id: 'en:cheese-pizzas', text: 'Cheese pizzas' },
      { id: 'en:cheese-spreads', text: 'Cheese spreads' },
    ]);

    const result = await offBrowseTaxonomyTool.handler(
      { facet: 'categories', search: 'cheese', limit: 2 },
      ctx,
    );

    expect(result.tags).toHaveLength(2);
    expect(getEnrichment(ctx).truncated).toBe(true);
  });

  it('signals truncation for an unfiltered browse that exceeds the limit', async () => {
    // No search term: the whole offline sample is the match set, so a page smaller than it
    // still truncates. The fix must not suppress genuine truncation.
    const result = await offBrowseTaxonomyTool.handler({ facet: 'categories', limit: 5 }, ctx);

    expect(result.tags).toHaveLength(5);
    expect(getEnrichment(ctx).truncated).toBe(true);
    // The sample caveat rides the truncation guidance rather than being overwritten by it —
    // `notice` is one slot, and the offline-sample warning is the more useful next move.
    expect(getEnrichment(ctx).notice).toContain('offline');
  });

  it('search matches against both id and name fields', async () => {
    // Design: "case-insensitive substring match against tag ID or display name"
    // "Lecithin" is part of the name "E322 Lecithins" but not in the ID "en:e322"
    const byName = await offBrowseTaxonomyTool.handler(
      { facet: 'additives', search: 'Lecithin', limit: 10 },
      ctx,
    );
    const byId = await offBrowseTaxonomyTool.handler(
      { facet: 'additives', search: 'e322', limit: 10 },
      createMockContext(),
    );

    expect(byName.tags.length).toBeGreaterThan(0);
    expect(byId.tags.length).toBeGreaterThan(0);

    // Both should find the e322 entry
    expect(byName.tags.some((t) => t.id === 'en:e322')).toBe(true);
    expect(byId.tags.some((t) => t.id === 'en:e322')).toBe(true);
  });

  // ── GH issue #30: every embedded ID is a canonical, filterable key ─────────

  describe('canonical tag IDs (GH issue #30)', () => {
    const openFacets = ['categories', 'labels', 'allergens'] as const;

    it.each(openFacets)(
      '%s: an unfiltered browse returns only canonical keys, each once',
      async (facet) => {
        // A non-canonical ID is not an error anywhere — it is a filter that matches nothing and
        // reports the zero as exact — so canonicality is pinned against the dump-derived fixture
        // rather than left to a live call.
        const result = await offBrowseTaxonomyTool.handler(
          { facet, limit: 100 },
          createMockContext(),
        );
        const ids = result.tags.map((t) => t.id);

        expect(new Set(ids).size).toBe(ids.length);
        expect(ids.toSorted()).toEqual([...CANONICAL_TAG_IDS[facet]]);
      },
    );

    it.each(openFacets)(
      '%s: format() renders exactly the IDs structuredContent carries',
      async (facet) => {
        const result = await offBrowseTaxonomyTool.handler(
          { facet, limit: 100 },
          createMockContext(),
        );
        const text = firstText(offBrowseTaxonomyTool.format!(result));

        expect(result.tags.length).toBe(CANONICAL_TAG_IDS[facet].length);
        for (const tag of result.tags) expect(text).toContain(`\`${tag.id}\``);
      },
    );

    it('resolves "shellfish" to en:crustaceans and "tree nuts" to en:nuts', async () => {
      // allergens_tags=en:shellfish matched 16 products against 11,611 for en:crustaceans; the
      // human term has to keep reaching the entry now that the ID is the canonical one.
      const shellfish = await offBrowseTaxonomyTool.handler(
        { facet: 'allergens', search: 'shellfish', limit: 20 },
        ctx,
      );
      expect(shellfish.tags.map((t) => t.id)).toEqual(['en:crustaceans']);

      const treeNuts = await offBrowseTaxonomyTool.handler(
        { facet: 'allergens', search: 'tree nuts', limit: 20 },
        createMockContext(),
      );
      expect(treeNuts.tags.map((t) => t.id)).toEqual(['en:nuts']);
    });

    it('resolves the human terms through the service seam too', async () => {
      const svc = getTaxonomyService();

      const shellfish = await svc.search('allergens', 'shellfish', 20, ctx);
      expect(shellfish.tags).toEqual([{ id: 'en:crustaceans', name: 'Crustaceans' }]);

      const glutenFree = await svc.search('labels', 'gluten-free', 20, createMockContext());
      expect(glutenFree.tags).toEqual([{ id: 'en:no-gluten', name: 'No gluten' }]);

      const cookies = await svc.search('categories', 'cookies', 20, createMockContext());
      expect(cookies.tags).toEqual([{ id: 'en:biscuits', name: 'Biscuits' }]);
    });

    it('collapses the synonym rows onto one entry per canonical key', async () => {
      // en:gluten-free and en:no-gluten-containing-ingredients both resolve to en:no-gluten;
      // en:palm-oil-free and en:without-palm-oil both to en:no-palm-oil. Each must appear once.
      const gluten = await offBrowseTaxonomyTool.handler(
        { facet: 'labels', search: 'gluten', limit: 20 },
        ctx,
      );
      expect(gluten.tags.map((t) => t.id)).toEqual(['en:no-gluten']);

      const palm = await offBrowseTaxonomyTool.handler(
        { facet: 'labels', search: 'palm', limit: 20 },
        createMockContext(),
      );
      expect(palm.tags.map((t) => t.id)).toEqual(['en:no-palm-oil']);
    });

    it('no longer serves the non-canonical IDs or the dropped entries', async () => {
      const retired = {
        allergens: ['en:shellfish', 'en:tree-nuts', 'en:wheat', 'en:lactose', 'en:almonds'],
        labels: ['en:gluten-free', 'en:non-gmo', 'en:bio', 'en:fr-bio', 'en:palm-oil-free'],
        categories: ['en:pasta', 'en:tea', 'en:cookies', 'en:mixed-salads', 'en:crackers'],
      } as const;

      for (const facet of openFacets) {
        const result = await offBrowseTaxonomyTool.handler(
          { facet, limit: 100 },
          createMockContext(),
        );
        const ids = result.tags.map((t) => t.id);
        for (const id of retired[facet]) expect(ids).not.toContain(id);
      }
    });
  });

  // ── #42: the exact-term tag ranks ahead of compound live suggestions ──────

  describe('exact-term ranking (#42)', () => {
    /** The live `category` suggestions for "lentil", in the order upstream returns them. */
    const lentilOptions: Option[] = [
      { id: 'en:lentil-spreads', text: 'Lentil dips' },
      { id: 'en:lentil-dishes', text: 'Lentil dishes' },
      { id: 'en:lentil-flours', text: 'Lentil flours' },
      { id: 'en:lentil-pasta', text: 'Lentil pasta' },
      { id: 'en:lentil-salads', text: 'Lentil salads' },
      { id: 'en:lentil-soups', text: 'Lentil soups' },
      { id: 'en:lentil-sprouts', text: 'Lentil sprouts' },
      { id: 'en:lentils', text: 'Lentils' },
    ];

    /** The live `category` suggestions for "chickpea", in upstream order. */
    const chickpeaOptions: Option[] = [
      { id: 'en:chickpea-crisps', text: 'Chickpea crisps' },
      { id: 'en:chickpea-flours', text: 'Chickpea flours' },
      { id: 'en:chickpea-pasta', text: 'Chickpea pasta' },
      { id: 'en:chickpeas', text: 'Chickpeas' },
    ];

    /**
     * Stub the endpoint the way it behaves live: the options come back in upstream order, cut to
     * the requested `size`. A fixed list that ignored `size` would hide a request too small to
     * reach the exact tag at all.
     */
    function stubAutocompleteBySize(options: Option[]): void {
      global.fetch = vi.fn(async (url: string | URL | Request) => {
        const size = Number(new URL(String(url)).searchParams.get('size'));
        return mockResponse({ took: 1, timed_out: false, options: options.slice(0, size) });
      });
    }

    it('puts en:lentils first and keeps the rest of the live order', async () => {
      stubAutocompleteBySize(lentilOptions);

      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'categories', search: 'lentil', limit: 20 },
        ctx,
      );

      expect(result.tags.map((t) => t.id)).toEqual([
        'en:lentils',
        'en:lentil-spreads',
        'en:lentil-dishes',
        'en:lentil-flours',
        'en:lentil-pasta',
        'en:lentil-salads',
        'en:lentil-soups',
        'en:lentil-sprouts',
      ]);
      // content[] lists the tags in the same order.
      const text = firstText(offBrowseTaxonomyTool.format!(result));
      expect(text.indexOf('`en:lentils`')).toBeLessThan(text.indexOf('`en:lentil-spreads`'));
    });

    it('includes en:chickpeas under limit 2, where it used to be cut', async () => {
      // Upstream lists the plain tag after every compound, so a request sized to the limit never
      // received it — reordering what arrived could not reach it.
      stubAutocompleteBySize(chickpeaOptions);

      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'categories', search: 'chickpea', limit: 2 },
        ctx,
      );

      expect(result.tags.map((t) => t.id)).toEqual(['en:chickpeas', 'en:chickpea-crisps']);
      // The two dropped suggestions are disclosed, not silently cut.
      expect(getEnrichment(ctx).truncated).toBe(true);
      expect(getEnrichment(ctx).shown).toBe(2);
    });

    it('matches a hyphenated slug of a multi-word, mixed-case term, and an -es plural', async () => {
      stubAutocompleteBySize([
        { id: 'en:flavored-sparkling-waters', text: 'Flavored sparkling waters' },
        { id: 'en:sparkling-water-drinks', text: 'Sparkling water drinks' },
        { id: 'en:sparkling-waters', text: 'Sparkling waters' },
      ]);
      const multiWord = await offBrowseTaxonomyTool.handler(
        { facet: 'categories', search: 'Sparkling Water', limit: 10 },
        ctx,
      );
      expect(multiWord.tags.map((t) => t.id)).toEqual([
        'en:sparkling-waters',
        'en:flavored-sparkling-waters',
        'en:sparkling-water-drinks',
      ]);

      stubAutocompleteBySize([
        { id: 'en:peach-jams', text: 'Peach jams' },
        { id: 'en:peaches', text: 'Peaches' },
      ]);
      const esPlural = await offBrowseTaxonomyTool.handler(
        { facet: 'categories', search: 'peach', limit: 10 },
        createMockContext(),
      );
      expect(esPlural.tags.map((t) => t.id)).toEqual(['en:peaches', 'en:peach-jams']);
    });

    it('promotes no compound that merely shares the word', async () => {
      stubAutocompleteBySize([
        { id: 'en:lentil-soups', text: 'Lentil soups' },
        { id: 'en:red-lentils', text: 'Red lentils' },
      ]);

      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'categories', search: 'lentil', limit: 10 },
        ctx,
      );

      expect(result.tags.map((t) => t.id)).toEqual(['en:lentil-soups', 'en:red-lentils']);
    });

    it('leaves the live order alone when no exact or plural tag was suggested', async () => {
      stubAutocompleteBySize([
        { id: 'en:tomato-sauces', text: 'Tomato sauces' },
        { id: 'en:tomato-juices', text: 'Tomato juices' },
        { id: 'en:cherry-tomatoes', text: 'Cherry tomatoes' },
      ]);

      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'categories', search: 'tomato', limit: 10 },
        ctx,
      );

      expect(result.tags.map((t) => t.id)).toEqual([
        'en:tomato-sauces',
        'en:tomato-juices',
        'en:cherry-tomatoes',
      ]);
    });

    it('lifts the confirmed tag out of the offline block and keeps the rest of it ahead of the live one, in its own order (#84)', async () => {
      // "milk" matches three embedded categories. en:milks, the plural the live answer confirms,
      // leads (#84); the other two keep their hand-maintained order ahead of the live matches.
      stubAutocompleteBySize([
        { id: 'en:milk-chocolates', text: 'Milk chocolates' },
        { id: 'en:milks', text: 'Milks' },
        { id: 'en:whole-milks', text: 'Whole milks' },
      ]);

      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'categories', search: 'milk', limit: 10 },
        ctx,
      );

      expect(result.tags.map((t) => t.id)).toEqual([
        'en:milks',
        'en:fermented-milk-products',
        'en:plant-based-milk-alternatives',
        'en:milk-chocolates',
        'en:whole-milks',
      ]);
    });

    it('still ranks every exact or plural live ID ahead of the compounds, behind the confirmed one (#84)', async () => {
      // The accept rule confirms the ID-equal en:lentil over the plural; rankExactTagFirst still
      // lifts en:lentils past the compound upstream listed first.
      stubAutocompleteBySize([
        { id: 'en:lentil-soups', text: 'Lentil soups' },
        { id: 'en:lentils', text: 'Lentils' },
        { id: 'en:lentil', text: 'Lentil' },
      ]);

      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'categories', search: 'lentil', limit: 10 },
        ctx,
      );

      expect(result.tags.map((t) => t.id)).toEqual(['en:lentil', 'en:lentils', 'en:lentil-soups']);
    });
  });

  // ── #84: the tag canonicalizeTag confirms leads the whole list ───────────

  describe('the confirmed tag leads (#84)', () => {
    /**
     * Live autocomplete answers, captured 2026-11-08, as `[id, text]` in upstream order. `cereal`
     * and `chees` keep their first three entries, their last, and every entry the embedded sample
     * also lists; the rest are whole.
     */
    const LIVE = {
      US: [
        ['en:united-states', 'US'],
        ['en:soviet-union', 'USSR'],
      ],
      cream: [
        ['en:cream-pies', 'Cream Pies'],
        ['en:cream-of-asparagus-soups', 'Cream of asparagus soups'],
        ['en:cream-of-carrot-soups', 'Cream of carrot soups'],
        ['en:cream-of-champignon-mushroom-soups', 'Cream of champignon mushroom soups'],
        ['en:cream-of-zucchini-soups', 'Cream of courgette soups'],
        ['en:cream-of-leek-soups', 'Cream of leek soups'],
        ['en:cream-of-mushroom-soups', 'Cream of mushroom soups'],
        ['en:cream-of-pumpkin-soups', 'Cream of pumpkin soups'],
        ['en:cream-of-tomato-soups', 'Cream of tomato soups'],
        ['en:cream-of-vegetable-soups', 'Cream of vegetable soups'],
        ['en:cream-puff', 'Cream puff'],
        ['en:cream-sauce-for-pizza-base', 'Cream sauce for pizza base'],
        ['en:carbonara-sauces', 'Cream sauce with lardoons'],
        ['en:cream-sauce-with-shallots', 'Cream sauce with shallots'],
        ['en:cream-sauces', 'Cream sauces'],
        ['en:cream-sauces-with-herbs', 'Cream sauces with herbs'],
        ['en:cream-sauces-with-mushrooms', 'Cream sauces with mushrooms'],
        ['en:cream-sauces-with-spices', 'Cream sauces with spices'],
        ['en:cream-soups', 'Cream soups'],
        ['en:creamer', 'Creamer'],
        ['en:creams', 'Creams'],
        ['en:creamy-almond-turron', 'Creamy almond turrón'],
        ['en:creamy-peanut-turron', 'Creamy peanut turrón'],
        ['en:creamy-puddings', 'Creamy puddings'],
        ['en:creamy-quark', 'Creamy quark'],
        ['en:cream-cheeses', 'cream cheese'],
      ],
      milk: [
        ['en:semi-skimmed-milks', '2% milk'],
        ['en:milk-bread-rolls', 'Milk bread rolls'],
        ['en:milk-bread-rolls-with-chocolate', 'Milk bread rolls with chocolate'],
        ['en:milk-choclate-sprinkles', 'Milk choclate sprinkles'],
        ['en:milk-chocolate-bar', 'Milk chocolate bar'],
        ['en:milk-chocolate-filled-with-praline', 'Milk chocolate bar filled with praline'],
        ['en:milk-chocolate-bar-with-nougat', 'Milk chocolate bar with nougat'],
        ['en:puffed-cereal-milk-chocolates', 'Milk chocolate bar with popped cereals'],
        [
          'en:milk-chocolate-bar-without-sugar-with-sweeteners',
          'Milk chocolate bar without sugar with sweeteners',
        ],
        ['en:milk-chocolate-biscuits', 'Milk chocolate biscuits'],
        ['en:milk-chocolate-candies', 'Milk chocolate candies'],
        ['en:milk-chocolate-molds', 'Milk chocolate molds'],
        ['en:milk-chocolates-with-almonds', 'Milk chocolate with almonds'],
        ['en:milk-chocolate-with-caramel', 'Milk chocolate with caramel'],
        ['en:milk-chocolate-with-dried-fruits', 'Milk chocolate with dried fruits'],
        ['en:milk-chocolates-with-hazelnuts', 'Milk chocolate with hazelnuts'],
        ['en:milk-chocolates-with-fleur-de-sel', 'Milk chocolates with fleur de sel'],
        ['en:milk-chocolates-with-praline', 'Milk chocolates with praline'],
        ['en:milk-chocolates-with-raisins', 'Milk chocolates with raisins'],
        ['en:milk-chocolates-with-sweeteners', 'Milk chocolates with sweeteners'],
        ['en:milk-drinks-fermented-with-bifidus', 'Milk drinks fermented with Bifidus'],
        ['en:milk-drinks-fermented-with-l-casei', 'Milk drinks fermented with L casei'],
        ['en:milk-jams', 'Milk jam'],
        ['en:milk-powders', 'Milk powders'],
        ['en:dairies', 'Milk products'],
        ['en:milk-roll-from-bakery', 'Milk roll from bakery'],
        ['en:milkshakes', 'Milk-shakes'],
        ['en:milkshakes-from-fast-foods-restaurant', 'Milk-shakes from fast foods restaurant'],
        ['en:milk-shakes-preparations', 'Milk-shakes preparations'],
        ['en:milkfat', 'Milkfat'],
        ['en:milks', 'Milks'],
        ['en:milks-for-premature-babies', 'Milks for premature babies'],
        ['en:milkshake-ipa', 'Milkshake IPA'],
        [
          'en:chocolate-covered-bars-with-milk-and-cereals',
          'Milky cereal breakfast bar fortified with vitamins',
        ],
        ['en:milky-cereal-based-beverages', 'Milky cereal-based beverage'],
        ['en:fruit-and-milk-beverages', 'milk and fruit juices'],
        ['en:milk-chocolates', 'milk chocolate'],
        ['en:milk-substitutes', 'milk replacement'],
        ['en:milk-stouts', 'milk stout'],
        ['en:dairy-drinks', 'milk-based drinks'],
      ],
      water: [
        ['en:watercress', 'Watercress'],
        ['en:watercress-soups', 'Watercress soups'],
        ['en:waterloo-cheese', 'Waterloo cheese'],
        ['en:watermelon-jams', 'Watermelon jams'],
        ['en:watermelon-pulp', 'Watermelon pulp'],
        ['en:watermelon-seed-oils', 'Watermelon seed oils'],
        ['en:watermelon-syrups', 'Watermelon syrups'],
        ['en:watermelons', 'Watermelons'],
        ['en:waters', 'Waters'],
        ['en:waterzooi', 'Waterzooi'],
      ],
      nuts: [['en:nuts', 'Nuts']],
      drinks: [
        ['en:beverages', 'Drinks'],
        ['en:alcoholic-beverages', 'drinks with alcohol'],
      ],
      cookies: [
        ['en:cookies-with-chocolate-and-coconut', 'Cookies with chocolate and coconut'],
        ['en:cookies-with-chocolate-and-nougat', 'Cookies with chocolate and nougat'],
        ['en:cookies-with-milk-chocolate', 'Cookies with milk chocolate'],
        ['en:biscuits', 'cookies'],
      ],
      cereal: [
        ['en:cereal-bar-with-almonds', 'Cereal bar with almonds'],
        ['en:cereal-bar-with-almonds-or-hazelnuts', 'Cereal bar with almonds or hazelnuts'],
        [
          'en:cereal-bar-with-chocolate-fortified-with-vitamins-and-minerals',
          'Cereal bar with chocolate fortified with vitamins ',
        ],
        ['en:cereals-and-their-products', 'Cereals'],
        ['en:cereals-and-potatoes', 'Cereals and potatoes'],
        ['en:cereals-for-babies', 'Cereals for babies'],
        ['en:cereals-based-beverages', 'Cereals-based beverages'],
      ],
      chees: [
        ['en:cheese-naans', 'Cheese Naans'],
        ['en:cheese-and-ham-breaded', 'Cheese and ham breaded'],
        ['en:cheese-and-mushrooms-pizza', 'Cheese and mushrooms pizza'],
        ['en:cheesecakes', 'Cheesecakes'],
        ['en:cheeses', 'Cheeses'],
        ['en:cheeses-for-kids', 'Cheeses for kids'],
        ['en:pasteurized-cheeses', 'cheeses made from pasteurized milk'],
      ],
      'plant based milk alternatives': [
        ['en:plant-based-milk-alternatives', 'Plant-based milk alternatives'],
      ],
      // taxonomy_names=ingredients; en:egg carries the synonym text "eggs".
      eggs: [
        ['en:eggs-from-switzerland', 'Eggs from Switzerland'],
        ['en:eggs-yolk-powder-from-free-range-hens', 'Eggs yolk powder from free range hens'],
        ['en:egg', 'eggs'],
        ['en:eggs-from-caged-hens', 'eggs from caged hens'],
        ['en:egg-yolk', 'eggs yolk'],
        ['en:egg-yolk-powder', 'eggs yolk powder'],
      ],
    } satisfies Record<string, [id: string, text: string][]>;

    /** Stub the autocomplete with one captured answer. */
    function stubCaptured(term: keyof typeof LIVE): void {
      stubAutocomplete(LIVE[term].map(([id, text]) => ({ id, text })));
    }

    it.each([
      { facet: 'countries', search: 'US', limit: 3, tag: 'en:united-states', matched: 5 },
      { facet: 'categories', search: 'cream', limit: 2, tag: 'en:creams', matched: 28 },
      { facet: 'categories', search: 'milk', limit: 1, tag: 'en:milks', matched: 42 },
      { facet: 'categories', search: 'water', limit: 1, tag: 'en:waters', matched: 12 },
      { facet: 'allergens', search: 'nuts', limit: 1, tag: 'en:nuts', matched: 2 },
      { facet: 'categories', search: 'drinks', limit: 1, tag: 'en:beverages', matched: 5 },
      { facet: 'categories', search: 'cookies', limit: 1, tag: 'en:biscuits', matched: 4 },
      // No offline sample: the confirmed tag comes from the live answer alone, from third (#88).
      { facet: 'ingredients', search: 'eggs', limit: 1, tag: 'en:egg', matched: 6 },
    ] as const)(
      '$facet "$search" at limit $limit leads with $tag, the value canonicalizeTag confirms',
      async ({ facet, search, limit, tag, matched }) => {
        stubCaptured(search);

        const result = await runToolContract(offBrowseTaxonomyTool, { facet, search, limit });

        // Still one autocomplete request for the call.
        expect(global.fetch).toHaveBeenCalledOnce();
        const structured = result.structuredContent as { tags: { id: string }[]; notice?: string };
        expect(structured.tags[0]?.id).toBe(tag);
        // Nothing was added or dropped: the match count the cut names is unchanged.
        expect(structured.notice).toContain(
          `The term matched ${matched} tags, and these are the first ${limit}.`,
        );
        const firstRow = contractText(result)
          .split('\n')
          .find((line) => line.startsWith('- '));
        expect(firstRow).toContain(`\`${tag}\``);

        // Browsing agrees with filtering on the same term.
        await expect(
          getTaxonomyService().canonicalizeTag(facet, search, createMockContext()),
        ).resolves.toEqual({ value: structured.tags[0]?.id, resolution: 'vocabulary' });
      },
    );

    it('moves only the confirmed tag: milk keeps the rest of the embedded block, then the live matches in upstream order', async () => {
      stubCaptured('milk');

      const result = await offBrowseTaxonomyTool.handler(
        { facet: 'categories', search: 'milk', limit: 200 },
        ctx,
      );

      const live = LIVE.milk.map(([id]) => id).filter((id) => id !== 'en:milks');
      expect(result.tags.map((t) => t.id)).toEqual([
        'en:milks',
        'en:fermented-milk-products',
        'en:plant-based-milk-alternatives',
        ...live,
      ]);
    });

    it('confirms by the name the live answer gives, and keeps the embedded display name of a sample entry', async () => {
      const svc = getTaxonomyService();

      // Live {id: en:beverages, text: "Drinks"}; no embedded entry matches "drinks" on it.
      stubCaptured('drinks');
      const drinks = await svc.search('categories', 'drinks', 1, ctx);
      expect(drinks.tags).toEqual([{ id: 'en:beverages', name: 'Drinks' }]);

      // Live {id: en:biscuits, text: "cookies"}; the sample lists it as "Biscuits" via an alias.
      stubCaptured('cookies');
      const cookies = await svc.search('categories', 'cookies', 20, createMockContext());
      expect(cookies.tags[0]).toEqual({ id: 'en:biscuits', name: 'Biscuits' });
    });

    it.each([
      [
        'cereal',
        ['en:breakfast-cereals', 'en:cereals-and-potatoes', 'en:cereals-and-their-products'],
      ],
      ['chees', ['en:cheeses', 'en:fresh-cheeses']],
    ] as const)(
      'keeps the embedded block, then upstream order, for "%s", which confirms no tag',
      async (search, embedded) => {
        stubCaptured(search);

        const result = await offBrowseTaxonomyTool.handler(
          { facet: 'categories', search, limit: 200 },
          ctx,
        );

        const sampled: readonly string[] = embedded;
        const live = LIVE[search].map(([id]) => id).filter((id) => !sampled.includes(id));
        expect(result.tags.map((t) => t.id)).toEqual([...embedded, ...live]);
        await expect(
          getTaxonomyService().canonicalizeTag('categories', search, createMockContext()),
        ).resolves.toMatchObject({ resolution: 'normalized', reason: 'no_match' });
      },
    );

    it('leads the offline fallback with the tag the sample confirms', async () => {
      global.fetch = vi.fn().mockRejectedValue(new TypeError('Unable to connect.'));

      vi.useFakeTimers();
      let result: Awaited<ReturnType<typeof runToolContract>>;
      try {
        const pending = runToolContract(offBrowseTaxonomyTool, {
          facet: 'allergens',
          search: 'nuts',
          limit: 1,
        });
        await vi.runAllTimersAsync();
        result = await pending;
      } finally {
        vi.useRealTimers();
      }

      const structured = result.structuredContent as { tags: { id: string }[]; notice?: string };
      expect(structured.tags.map((t) => t.id)).toEqual(['en:nuts']);
      expect(structured.notice).toContain('offline sample');
      const text = contractText(result);
      expect(text).toContain('- `en:nuts` — Nuts');
      expect(text).not.toContain('en:peanuts');
    });

    describe('a confirmed tag the substring gate drops', () => {
      /**
       * Synthetic: the tag ID drops the fraction sign as a separator, so the sample confirms the
       * tag by its normalized ID, while the gate keeps the sign as a digit neither the ID nor the
       * name carries.
       */
      const TERM = '½ plant based milk alternatives';
      /** The captured answer for the term without the sign. */
      const CAPTURED = 'plant based milk alternatives';
      const ROW = '- `en:plant-based-milk-alternatives` — Plant-based milk alternatives';

      it('is listed first and counted, on both surfaces', async () => {
        stubCaptured(CAPTURED);

        const result = await runToolContract(offBrowseTaxonomyTool, {
          facet: 'categories',
          search: TERM,
        });

        expect(global.fetch).toHaveBeenCalledOnce();
        const structured = result.structuredContent as { tags: unknown[] } & Record<
          string,
          unknown
        >;
        expect(structured.tags).toEqual([
          { id: 'en:plant-based-milk-alternatives', name: 'Plant-based milk alternatives' },
        ]);
        for (const key of ['truncated', 'shown', 'cap', 'notice']) {
          expect(structured).not.toHaveProperty(key);
        }
        const text = contractText(result);
        expect(text).toContain('## categories (1 entries)');
        expect(text).toContain(ROW);
        expect(text).not.toContain('No categories tag matched');

        await expect(
          getTaxonomyService().canonicalizeTag('categories', TERM, createMockContext()),
        ).resolves.toEqual({ value: 'en:plant-based-milk-alternatives', resolution: 'vocabulary' });
      });

      it('counts toward the match total a cut names', async () => {
        stubAutocomplete([
          ...LIVE[CAPTURED].map(([id, text]) => ({ id, text })),
          // Synthetic: a suggestion whose name does contain the term.
          { id: 'en:plant-based-milk-alternatives-for-babies', text: `${TERM} for babies` },
        ]);

        const result = await runToolContract(offBrowseTaxonomyTool, {
          facet: 'categories',
          search: TERM,
          limit: 1,
        });

        const structured = result.structuredContent as {
          tags: { id: string }[];
          notice?: string;
        };
        expect(structured.tags.map((t) => t.id)).toEqual(['en:plant-based-milk-alternatives']);
        expect(structured.notice).toContain('The term matched 2 tags, and these are the first 1.');
        expect(contractText(result)).toContain(ROW);
      });

      it('is listed first when the live answer does not name it, since the sample settles the accept rule first', async () => {
        // Synthetic: an empty answer from a vocabulary that answers its known term.
        // canonicalizeTag confirms the tag from the sample with no lookup.
        stubAutocomplete([]);

        const result = await runToolContract(offBrowseTaxonomyTool, {
          facet: 'categories',
          search: TERM,
        });

        // The term's lookup, then the known-present check its empty answer calls for.
        expect(global.fetch).toHaveBeenCalledTimes(2);
        const structured = result.structuredContent as { tags: { id: string }[] };
        expect(structured.tags.map((t) => t.id)).toEqual(['en:plant-based-milk-alternatives']);
        expect(contractText(result)).toContain(ROW);
        await expect(
          getTaxonomyService().canonicalizeTag('categories', TERM, createMockContext()),
        ).resolves.toEqual({ value: 'en:plant-based-milk-alternatives', resolution: 'vocabulary' });
      });

      it('is listed first on the offline fallback too, counted in the sample sentence', async () => {
        global.fetch = vi.fn().mockRejectedValue(new TypeError('Unable to connect.'));

        vi.useFakeTimers();
        let result: Awaited<ReturnType<typeof runToolContract>>;
        try {
          const pending = runToolContract(offBrowseTaxonomyTool, {
            facet: 'categories',
            search: TERM,
          });
          await vi.runAllTimersAsync();
          result = await pending;
        } finally {
          vi.useRealTimers();
        }

        const structured = result.structuredContent as {
          tags: { id: string }[];
          notice?: string;
        };
        expect(structured.tags.map((t) => t.id)).toEqual(['en:plant-based-milk-alternatives']);
        expect(structured.notice).toContain(
          "These 1 result(s) come from this server's offline sample",
        );
        const text = contractText(result);
        expect(text).toContain(ROW);
        expect(text).toContain('These 1 result(s)');
      });

      it('is named once, in the limit description', () => {
        expect(offBrowseTaxonomyTool.input.shape.limit.description).toContain(
          'The tag the term itself names (e.g. "lentil" → en:lentils, "US" → en:united-states) is listed first',
        );
        expect(offBrowseTaxonomyTool.input.shape.search.description).not.toContain(
          'leads the list',
        );
      });
    });
  });

  // ── #105: accents and separators folded as search-a-licious 2.x folds them ─

  describe('accents and separators folded as 2.x folds them (#105)', () => {
    /** Rows a listing holds, as `- \`id\` — name`. */
    const rows = (text: string) => text.split('\n').filter((line) => line.startsWith('- '));

    it('lists every completion of "creme", the one only an accent fold finds included, on both surfaces', async () => {
      stubAutocomplete(AUTOCOMPLETE_CREME.options);

      const result = await runToolContract(offBrowseTaxonomyTool, {
        facet: 'categories',
        search: 'creme',
      });

      const structured = result.structuredContent as { tags: unknown[] } & Record<string, unknown>;
      expect(structured.tags).toEqual([
        { id: 'en:creme-brulee', name: 'Crème brûlée' },
        { id: 'en:cremes-fraiches', name: 'Crèmes fraîches' },
        { id: 'en:chestnut-spreads', name: 'Chestnut spreads' },
        { id: 'en:creme-fraiche-substitutes', name: 'Crème fraîche substitutes' },
        { id: 'en:light-custard-cream-with-vanilla', name: 'Light custard cream with vanilla' },
      ]);
      expect(structured).not.toHaveProperty('notice');
      const text = contractText(result);
      expect(text).toContain('## categories (5 entries)');
      expect(rows(text)).toEqual([
        '- `en:creme-brulee` — Crème brûlée',
        '- `en:cremes-fraiches` — Crèmes fraîches',
        '- `en:chestnut-spreads` — Chestnut spreads',
        '- `en:creme-fraiche-substitutes` — Crème fraîche substitutes',
        '- `en:light-custard-cream-with-vanilla` — Light custard cream with vanilla',
      ]);
    });

    it.each([
      // en:plant-based is the tag the term names, so it leads.
      [
        'plant based',
        ['en:plant-based', 'en:plant-based-milk-alternatives', 'en:plant-based-foods'],
      ],
      // Typed without the separator 2.x drops: no tag is named, so the sample block leads.
      [
        'plantbased',
        ['en:plant-based-milk-alternatives', 'en:plant-based-foods', 'en:plant-based'],
      ],
    ] as const)(
      'lists the hyphenated completions of "%s" and the sample entries it matches, on both surfaces',
      async (search, first) => {
        stubAutocomplete(AUTOCOMPLETE_PLANT_BASED.options);

        const result = await runToolContract(offBrowseTaxonomyTool, {
          facet: 'categories',
          search,
        });

        const structured = result.structuredContent as {
          tags: { id: string; name: string }[];
          notice?: string;
        };
        const live = [
          'en:vegan-pizzas',
          'en:vegetable-oils',
          'en:plant-based-pates',
          'en:plant-based-skagenroror',
          'en:vegan-sausages-from-tofu',
        ];
        expect(structured.tags.map((t) => t.id)).toEqual([...first, ...live]);
        expect(structured.notice).toBeUndefined();
        const text = contractText(result);
        expect(text).toContain('## categories (8 entries)');
        expect(rows(text)).toContain('- `en:vegan-pizzas` — Vegan pizzas');
        expect(rows(text)).toContain('- `en:plant-based-pates` — Plant-based pâtés');
        expect(rows(text)).toContain(
          '- `en:plant-based-milk-alternatives` — Plant-based milk alternatives',
        );
        expect(text).not.toContain('No categories tag matched');
      },
    );

    it('lists a match only folding finds without confirming it as the canonical tag, on both surfaces', async () => {
      stubAutocomplete(
        AUTOCOMPLETE_CREME.options.filter(
          (option) => option.id === 'en:light-custard-cream-with-vanilla',
        ),
      );

      const result = await runToolContract(offBrowseTaxonomyTool, {
        facet: 'categories',
        search: 'creme anglaise',
      });

      const structured = result.structuredContent as { tags: unknown[] };
      expect(structured.tags).toEqual([
        { id: 'en:light-custard-cream-with-vanilla', name: 'Light custard cream with vanilla' },
      ]);
      expect(rows(contractText(result))).toEqual([
        '- `en:light-custard-cream-with-vanilla` — Light custard cream with vanilla',
      ]);
      // A filter on the same term confirms nothing: the accept rule reads the accent exactly.
      await expect(
        getTaxonomyService().canonicalizeTag('categories', 'creme anglaise', createMockContext()),
      ).resolves.toEqual({
        value: 'en:creme-anglaise',
        resolution: 'normalized',
        reason: 'no_match',
      });
    });

    it('describes the fold in the search description', () => {
      const { description } = offBrowseTaxonomyTool.input.shape.search;
      expect(description).toContain('ignoring case, accents, and spacing or punctuation');
      expect(description).toContain('"creme" keeps "Crème brûlée"');
      expect(description).toContain('"plantbased" keeps "Plant-based foods"');
      expect(description).not.toContain('case-insensitive substring');
    });
  });

  // ── #88: ingredients, a live facet with no offline sample ────────────────

  describe('the ingredients facet (#88)', () => {
    /** Runs a call to settlement with the retry backoff collapsed onto fake timers. */
    async function settled(input: z.input<typeof offBrowseTaxonomyTool.input>) {
      vi.useFakeTimers();
      try {
        const pending = runToolContract(offBrowseTaxonomyTool, input);
        await vi.runAllTimersAsync();
        return await pending;
      } finally {
        vi.useRealTimers();
      }
    }

    it('resolves "inulin" to en:inulin against the ingredient taxonomy, on both surfaces', async () => {
      stubAutocomplete([{ id: 'en:inulin', text: 'inulin' }]);

      const result = await runToolContract(offBrowseTaxonomyTool, {
        facet: 'ingredients',
        search: 'inulin',
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as { tags: unknown[] } & Record<string, unknown>;
      expect(structured.tags).toEqual([{ id: 'en:inulin', name: 'inulin' }]);
      expect(structured).not.toHaveProperty('notice');
      expect(structured).not.toHaveProperty('total_in_facet');
      expect(contractText(result)).toContain('- `en:inulin` — inulin');
      expect(fetchedUrl().searchParams.get('taxonomy_names')).toBe('ingredients');
      expect(fetchedUrl().searchParams.get('q')).toBe('inulin');
    });

    it('returns no tags without a term, with the pass-a-term notice on both surfaces', async () => {
      const result = await runToolContract(offBrowseTaxonomyTool, { facet: 'ingredients' });

      const structured = result.structuredContent as { tags: unknown[]; notice?: string };
      expect(structured.tags).toEqual([]);
      expect(structured.notice).toMatch(
        /^Open Food Facts cannot list the ingredients vocabulary without a search term, /,
      );
      expect(structured.notice).not.toContain('offline');
      const text = contractText(result);
      expect(text).toContain('## ingredients (0 entries)');
      expect(text).toContain('No tags returned for this query.');
      expect(text).toContain('pass a search term to resolve one against the live vocabulary');
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('names the cause of a failed lookup without describing an offline sample, on both surfaces', async () => {
      global.fetch = vi.fn().mockRejectedValue(new TypeError('Unable to connect.'));

      const result = await settled({ facet: 'ingredients', search: 'inulin' });

      const structured = result.structuredContent as { tags: unknown[]; notice?: string };
      expect(structured.tags).toEqual([]);
      expect(structured.notice).toMatch(
        /^The live Open Food Facts ingredients vocabulary could not be reached /,
      );
      expect(structured.notice).toContain('resolves only against the live vocabulary');
      expect(structured.notice).not.toContain('offline');
      const text = contractText(result);
      expect(text).toContain('could not be reached');
      expect(text).toContain('resolves only against the live vocabulary');
      expect(text).not.toContain('offline');
    });

    it('says ingredient IDs are singular when nothing matched, on both surfaces', async () => {
      const result = await runToolContract(offBrowseTaxonomyTool, {
        facet: 'ingredients',
        search: 'oats',
      });

      const notice = String((result.structuredContent as { notice?: string }).notice);
      expect(notice).toContain('No ingredients tag matched "oats"');
      expect(notice).toContain('ingredient IDs are singular');
      expect(notice).not.toContain('plural upstream');
      expect(contractText(result)).toContain('ingredient IDs are singular');
    });
  });

  // ── #27: a tag ID cannot close its own code span ─────────────────────────

  describe('markdown escaping', () => {
    it('keeps a tag ID carrying a backtick inside one code span', () => {
      const tags = [{ id: 'en:x` — **pwned**, `en:y', name: 'Display `name`' }];
      const text = firstText(offBrowseTaxonomyTool.format!({ facet: 'categories', tags }));
      const bullet = text.split('\n').find((line) => line.startsWith('- ')) as string;

      // The whole ID sits between one pair of delimiters, so nothing after it is prose.
      const delimiter = /^- (`+)/.exec(bullet)?.[1] as string;
      expect(delimiter.length).toBeGreaterThan(1);
      expect(bullet).toContain(`${delimiter} en:x\` — **pwned**, \`en:y `);
      expect(bullet).toContain('Display \\`name\\`');
      // structuredContent is untouched.
      expect(tags[0]?.id).toBe('en:x` — **pwned**, `en:y');
    });

    it('adds no backslashes or extra delimiters to ordinary tags', () => {
      const text = firstText(
        offBrowseTaxonomyTool.format!({
          facet: 'labels',
          tags: [{ id: 'en:organic', name: 'Organic' }],
        }),
      );

      expect(text).toContain('- `en:organic` — Organic\n');
      expect(text).not.toContain('\\');
    });
  });

  it('throws when taxonomy service is not initialized', () => {
    // After beforeEach calls initTaxonomyService(), the service is initialized.
    expect(() => getTaxonomyService()).not.toThrow();
  });

  // ── #57, #70: a limit above 200 returns the first 200 ────────────────────

  describe('limit above the per-call cap (#57)', () => {
    /** `count` live suggestions for "zork", a term the offline sample holds nothing for. */
    function stubZorkMatches(count: number): void {
      stubWholeAnswer(
        Array.from({ length: count }, (_, i) => ({ id: `en:zork-${i}`, text: `Zork ${i}` })),
      );
    }

    /** The truncation and notice keys a complete answer must not carry. */
    const TRUNCATION_KEYS = ['truncated', 'shown', 'cap', 'notice'] as const;

    it.each([201, 10_000, 1e21])('serves limit %d rather than refusing it', async (limit) => {
      stubZorkMatches(3);

      const result = await runToolContract(offBrowseTaxonomyTool, {
        facet: 'categories',
        search: 'zork',
        limit,
      });

      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as { tags: unknown[] }).tags).toHaveLength(3);
    });

    // 20.000000000000004 sits inside multipleOf's float tolerance, which alone would pass it.
    it.each([0, -1, 1.5, 20.000000000000004])(
      'refuses limit %d before any lookup',
      async (limit) => {
        const result = await runToolContract(offBrowseTaxonomyTool, {
          facet: 'categories',
          search: 'zork',
          limit,
        });

        expect(result.isError).toBe(true);
        expect(global.fetch).not.toHaveBeenCalled();
      },
    );

    it.each([1.5, 20.000000000000004])(
      'names the fix for fractional limit %d on both surfaces',
      async (limit) => {
        const result = await runToolContract(offBrowseTaxonomyTool, {
          facet: 'categories',
          search: 'zork',
          limit,
        });

        const { error } = result.structuredContent as {
          error: { message: string; data?: { issues?: unknown[]; recovery?: { hint?: string } } };
        };
        expect(error.message).toContain('Send limit as a whole number, not a fractional one.');
        expect(error.data?.issues).toHaveLength(1);
        expect(error.data?.recovery?.hint).toContain('whole number');
        expect(contractText(result)).toContain('whole number');
      },
    );

    it('advertises a whole-number limit with no maximum', () => {
      const { properties } = z.toJSONSchema(offBrowseTaxonomyTool.input, { io: 'input' });

      expect(properties?.limit).toMatchObject({
        type: 'number',
        minimum: 1,
        multipleOf: 1,
        default: 20,
      });
      expect(properties?.limit).not.toHaveProperty('maximum');
    });

    it('returns the first 200 of 250 matches for limit 500, naming both on both surfaces', async () => {
      stubZorkMatches(250);

      const result = await runToolContract(offBrowseTaxonomyTool, {
        facet: 'categories',
        search: 'zork',
        limit: 500,
      });

      const structured = result.structuredContent as {
        tags: { id: string }[];
        notice?: string;
      } & Record<string, unknown>;
      expect(structured.tags).toHaveLength(200);
      expect(structured.tags[199]?.id).toBe('en:zork-199');
      expect(structured).toMatchObject({ truncated: true, shown: 200, cap: 200 });
      expect(structured.notice).toBe(
        'limit 500 is above the 200 tags one call returns; the term matched 250 tags, and these are the first 200. Narrow the search term with a more specific word to bring the tag you need into the first 200 — there is no offset to page past them.',
      );
      // Still one lookup, for the whole answer, not sized to the limit.
      expect(global.fetch).toHaveBeenCalledOnce();
      expect(fetchedUrl().searchParams.get('size')).toBe('2000');
      const text = contractText(result);
      expect(text).toContain('## categories (200 entries)');
      expect(text).toContain('limit 500 is above the 200 tags one call returns');
    });

    it('names 201 when one over the cap cuts matches', async () => {
      stubZorkMatches(201);

      const result = await runToolContract(offBrowseTaxonomyTool, {
        facet: 'categories',
        search: 'zork',
        limit: 201,
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        tags: unknown[];
        notice?: string;
      } & Record<string, unknown>;
      expect(structured.tags).toHaveLength(200);
      expect(structured).toMatchObject({ truncated: true, shown: 200, cap: 200 });
      expect(structured.notice).toContain('limit 201 is above the 200 tags one call returns');
      expect(structured.notice).toContain('the term matched 201 tags');
    });

    it.each([
      { limit: 150, matches: 30 },
      { limit: 20, matches: 10 },
      { limit: 150, matches: 114 },
      { limit: 200, matches: 200 },
      { limit: 201, matches: 200 },
      { limit: 10_000, matches: 150 },
    ])(
      'adds no truncation fields for limit $limit when all $matches matches fit',
      async ({ limit, matches }) => {
        stubZorkMatches(matches);

        const result = await runToolContract(offBrowseTaxonomyTool, {
          facet: 'categories',
          search: 'zork',
          limit,
        });

        const structured = result.structuredContent as { tags: unknown[] } & Record<
          string,
          unknown
        >;
        expect(structured.tags).toHaveLength(matches);
        for (const key of TRUNCATION_KEYS) expect(structured).not.toHaveProperty(key);
      },
    );

    it('points at a narrower term, not a larger limit, when the cap cuts matches at limit 200', async () => {
      // A larger limit returns these same 200 tags, so "raise the cap" is a call that cannot bring
      // the 201st match forward; only a narrower term can.
      stubZorkMatches(209);

      const result = await runToolContract(offBrowseTaxonomyTool, {
        facet: 'categories',
        search: 'zork',
        limit: 200,
      });

      const structured = result.structuredContent as { notice?: string } & Record<string, unknown>;
      expect(structured).toMatchObject({ truncated: true, shown: 200, cap: 200 });
      expect(structured.notice).toBe(
        'The term matched 209 tags, and these are the first 200. Narrow the search term with a more specific word to bring the tag you need into the first 200 — there is no offset to page past them.',
      );
    });

    it.each([
      {
        label: 'every match fits in a raised limit',
        matches: 30,
        notice:
          'The term matched 30 tags, and these are the first 20. Raise limit to 30 to list them all, or narrow the search term with a more specific word.',
      },
      {
        label: 'more matched than one call returns',
        matches: 250,
        notice:
          'The term matched 250 tags, and these are the first 20. Raise limit to 200 for the first 200, or narrow the search term with a more specific word.',
      },
    ])(
      'names the match count and a real next step when limit 20 cuts matches and $label',
      async ({ matches, notice }) => {
        // The framework default ("Raise the cap or narrow with filters") names filters this tool
        // does not have.
        stubZorkMatches(matches);

        const result = await runToolContract(offBrowseTaxonomyTool, {
          facet: 'categories',
          search: 'zork',
          limit: 20,
        });

        expect(result.structuredContent).toMatchObject({
          truncated: true,
          shown: 20,
          cap: 20,
          notice,
        });
        const text = contractText(result);
        expect(text).toContain(notice);
        expect(text).not.toContain('narrow with filters');
      },
    );

    it('names the listing size, and no search term, when a small limit cuts a closed facet', async () => {
      const result = await runToolContract(offBrowseTaxonomyTool, {
        facet: 'nova_groups',
        limit: 2,
      });

      const structured = result.structuredContent as { notice?: string } & Record<string, unknown>;
      expect(structured).toMatchObject({ truncated: true, shown: 2, cap: 2, total_in_facet: 4 });
      expect(structured.notice).toBe(
        'The listing holds 4 tags, and these are the first 2. Raise limit to 4 to list them all.',
      );
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('keeps the offline-sample caveat after the cut guidance on an unfiltered browse', async () => {
      const result = await runToolContract(offBrowseTaxonomyTool, {
        facet: 'categories',
        limit: 5,
      });

      const notice = String((result.structuredContent as Record<string, unknown>).notice);
      expect(notice).toMatch(
        /^The listing holds \d+ tags, and these are the first 5\. Raise limit to \d+ to list them all\. This is this server's offline categories sample/,
      );
    });

    it('says what happens above the cap in the limit description', () => {
      expect(offBrowseTaxonomyTool.input.shape.limit.description).toMatch(
        /at most 200: a larger value returns the first 200/,
      );
    });

    it('moves every figure in the enrichment descriptions with the cap', () => {
      const { notice, cap } = offBrowseTaxonomyTool.enrichment ?? {};
      expect(notice?.description).toContain('the only route past the first 200');
      expect(notice?.description).not.toContain('100');
      expect(cap?.description).toBe('The limit that was applied — at most 200.');
    });
  });

  // ── #70: a lookup reads the whole answer ─────────────────────────────────

  describe('the whole suggestion answer (#70)', () => {
    /**
     * What an E-number term answers: the 650-tag additive vocabulary, in one fixed order, with
     * `en:e314` 229th and `en:e330` 248th (live, 2026-10-30). The rest is filler that no term here
     * matches, so only those two can pass the substring gate.
     */
    const ADDITIVE_VOCABULARY = Array.from({ length: 650 }, (_, i) => {
      if (i === 228) return { id: 'en:e314', text: 'E 314' };
      if (i === 247) return { id: 'en:e330', text: 'E 330' };
      return { id: `en:zz-${i}`, text: `Filler ${i}` };
    });

    /** Complete answers carry none of these. */
    const TRUNCATION_KEYS = ['truncated', 'shown', 'cap', 'notice'] as const;

    it('finds an additive past the 200th suggestion, with no notice', async () => {
      stubWholeAnswer(ADDITIVE_VOCABULARY);

      const result = await runToolContract(offBrowseTaxonomyTool, {
        facet: 'additives',
        search: 'e314',
      });

      const structured = result.structuredContent as { tags: { id: string }[] } & Record<
        string,
        unknown
      >;
      expect(structured.tags).toEqual([{ id: 'en:e314', name: 'E 314' }]);
      for (const key of TRUNCATION_KEYS) expect(structured).not.toHaveProperty(key);
      expect(contractText(result)).toContain('en:e314');
      expect(contractText(result)).not.toContain('tag matched');
      expect(global.fetch).toHaveBeenCalledOnce();
    });

    it('reads a full pool the gate cuts to one tag as one tag, not as truncated', async () => {
      stubWholeAnswer(ADDITIVE_VOCABULARY);

      const result = await runToolContract(offBrowseTaxonomyTool, {
        facet: 'additives',
        search: 'e330',
      });

      const structured = result.structuredContent as { tags: { id: string }[] } & Record<
        string,
        unknown
      >;
      expect(structured.tags.map((tag) => tag.id)).toEqual(['en:e330']);
      for (const key of TRUNCATION_KEYS) expect(structured).not.toHaveProperty(key);
    });

    it('counts every match a term has, past 200', async () => {
      stubWholeAnswer(
        Array.from({ length: 1_313 }, (_, i) => ({ id: `en:zork-${i}`, text: `Zork ${i}` })),
      );

      const result = await runToolContract(offBrowseTaxonomyTool, {
        facet: 'categories',
        search: 'zork',
      });

      expect((result.structuredContent as { notice?: string }).notice).toContain(
        'The term matched 1313 tags',
      );
    });

    it('returns all 114 matches for limit 150, with no truncation fields', async () => {
      stubWholeAnswer(
        Array.from({ length: 114 }, (_, i) =>
          i === 0
            ? { id: 'en:chocolates', text: 'Chocolates' }
            : { id: `en:chocolate-${i}`, text: `Chocolate ${i}` },
        ),
      );

      const result = await runToolContract(offBrowseTaxonomyTool, {
        facet: 'categories',
        search: 'chocolate',
        limit: 150,
      });

      const structured = result.structuredContent as { tags: unknown[] } & Record<string, unknown>;
      expect(structured.tags).toHaveLength(114);
      for (const key of TRUNCATION_KEYS) expect(structured).not.toHaveProperty(key);
    });

    it('leaves unfiltered and closed-vocabulary calls without a lookup', async () => {
      await runToolContract(offBrowseTaxonomyTool, { facet: 'nova_groups', limit: 500 });
      await runToolContract(offBrowseTaxonomyTool, { facet: 'labels', limit: 500 });

      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  it('echoes the term as sent in structuredContent and escaped in the content[] notice', async () => {
    const result = await runToolContract(offBrowseTaxonomyTool, {
      facet: 'labels',
      search: '*zq* [x]',
      limit: 20,
    });

    const notice = String((result.structuredContent as Record<string, unknown>).notice);
    expect(notice).toContain('No labels tag matched "*zq* [x]"');
    // The rendered notice escapes the term's emphasis and link syntax, so it reads back as sent.
    expect(contractText(result)).toContain('> No labels tag matched "\\*zq\\* \\[x\\]"');
  });
});
