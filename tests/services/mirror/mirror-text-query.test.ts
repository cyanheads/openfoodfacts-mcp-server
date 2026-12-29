/**
 * @fileoverview Tests for the mirror's reading of a text query (#97): stop words of any searched
 * language dropped, joined words intact for per-language analysis, Han, Kana, and Thai
 * left to 2.x, no-word and all-stop-word queries never turned into an empty match, and a scan
 * linear in the query's length.
 * @module tests/services/mirror/mirror-text-query.test
 */

import { describe, expect, it } from 'vitest';
import { isStopWord, mirrorTextMatch } from '@/services/mirror/mirror-text-query.js';
import { compileNameMatch, searchNames } from '@/services/mirror/search-names.js';
import { TEXT_SEARCH_LANGS } from '@/services/openfoodfacts/text-search-langs.js';

describe('language-specific name terms', () => {
  it('searches both name families in every requested language and retains every copy', () => {
    const fields: Record<string, string> = {};
    for (const lang of TEXT_SEARCH_LANGS) {
      const suffix = lang === 'main' ? '' : `_${lang}`;
      fields[`product_name${suffix}`] = '123456';
      fields[`generic_name${suffix}`] = '654321';
    }
    const projected = searchNames(fields)?.split(' z ');
    expect(projected).toHaveLength(64);
    const match = mirrorTextMatch('123456 654321');
    if (!match) throw new Error('Missing numeric query');
    const compiled = compileNameMatch(match);
    for (const lang of TEXT_SEARCH_LANGS) {
      for (const term of ['123456', '654321']) {
        expect(projected).toContain(lang + term);
        expect(compiled).toContain(`"${lang}${term}"`);
      }
    }
  });

  it.each(['Мʼясо Мідій', "М'ясо Криля", 'М’ясо'])(
    'finds %s from a query typed with U+02BC',
    (name) => {
      const terms = searchNames({ product_name: name })?.split(' ') ?? [];
      const compiled = compileNameMatch(mirrorTextMatch('мʼясо')!);
      expect(terms.some((term) => compiled.includes(`"${term}"`))).toBe(true);
    },
  );

  it.each([
    ['en', 'Farmer’s', 'farmer'],
    ['de', 'Häuser', 'haus'],
    ['de', 'Haeuser', 'haus'],
    ['pt', 'Corações', 'coraca'],
    ['it', 'mele', 'mele'],
    ['it', 'arachidi', 'arachid'],
    ['es', 'rojo', 'rojo'],
    ['es', 'luces', 'luz'],
    ['nl', 'kind', 'kinder'],
    ['ar', 'التفاح', 'تفاح'],
    ['fa', 'کیک', 'كيك'],
    ['lv', 'maizes', 'maiz'],
    ['bg', 'хлябове', 'хляб'],
    ['bn', 'আমগুলো', 'আম'],
    ['hi', 'दूध', 'दुध'],
    ['gl', 'casas', 'cas'],
  ])('applies the %s analyzer to %s', (lang, name, stem) => {
    expect(searchNames({ [`product_name_${lang}`]: name })).toBe(lang + stem);
  });
});

describe('mirrorTextMatch', () => {
  it('keeps Turkish suffix analysis in the names index', () => {
    expect(searchNames({ product_name_tr: "Ve'süt" })).toBe(searchNames({ product_name_tr: 'Ve' }));
  });

  it.each(["o'brien", 'o’boy', "de'longhi", "ve'süt"])('requires distinctive %s (#133)', (word) => {
    expect(mirrorTextMatch(`rocky ${word}`)).toEqual(['rocky', word]);
  });

  it.each(['‘', 'ʼ'])('joins a pasted %s within a word (#137)', (mark) => {
    expect(mirrorTextMatch(`jerry${mark}s cookie`)).toEqual(["jerry's", 'cookie']);
  });

  it.each([
    ['½ milk', ['milk']],
    ['² milk', ['milk']],
    ['Rocky Ⅳ', ['rocky']],
    ['½ ٣', ['٣']],
    ['½ soy', undefined],
    ['Ⅳ', undefined],
    ['½.²', undefined],
  ])('requires only words sent for %j (#131)', (query, match) => {
    expect(mirrorTextMatch(query)).toEqual(match);
  });

  it.each([
    'so.y',
    's_o_y',
    '_soy',
    'with_the',
    'with.the',
    "s'oy",
    'so’y',
    "don't",
    "soy's",
    "l'and",
    "a'b",
  ])('never drops %j and answers for rocky alone (#129)', (word) => {
    expect(mirrorTextMatch(`rocky ${word}`)).toBeUndefined();
  });

  it.each(["l'a", 'l’a', "d'une", 'dell’un', "nell'una", 'd’an', "the's", 'it’s'])(
    'keeps the mirror answer when one analyzer makes %s a stop word',
    (word) => {
      expect(mirrorTextMatch(`rocky ${word}`)).toEqual(['rocky']);
      expect(mirrorTextMatch(`${word} ½ rocky soy`)).toEqual(['rocky']);
      expect(mirrorTextMatch(word)).toBeUndefined();
    },
  );

  it.each([
    ['soy sauce', ['sauce']],
    ['just mayo', ['mayo']],
    ['macaroni and cheese', ['macaroni', 'cheese']],
    ['confiture de fraise', ['confiture', 'fraise']],
    ["jus d'orange", ["d'orange"]],
    ["rocky l'eau", ['rocky', "l'eau"]],
    ["rocky c'est", ['rocky', "c'est"]],
    ["farmer's market", ["farmer's", 'market']],
    ['Cookies', ['cookies']],
    ['lait 1,5%', ['lait', '1,5']],
    ['1½ milk', ['1½', 'milk']],
    ['١٫٥', ['١', '٥']],
    ['٣,٥', ['٣,٥']],
    ['Ⅳ.rocky', ['ⅳ.rocky']],
    ['½_milk', ['½_milk']],
    ['jus d’orange', ['d’orange']],
    ["rocky d'un", ['rocky']],
    ['milk-chocolate', ['milk', 'chocolate']],
    ['AND OR NOT milk', ['milk']],
  ])('keeps the required words of %j intact', (query, match) => {
    expect(mirrorTextMatch(query)).toEqual(match);
  });

  it('drops a word that is a stop word in any searched language, not only the five largest', () => {
    for (const word of ['with', 'ja', 'és', 'и', 've', 'agus', 'og', 'não', 'just', 'soy']) {
      expect({ word, stop: isStopWord(word) }).toEqual({ word, stop: true });
    }
    expect(isStopWord('mayo')).toBe(false);
    for (const word of ['so.y', 's_o_y', 'with_the', 'dunes', 'lin', "so'y"]) {
      expect(isStopWord(word)).toBe(false);
    }
  });

  it.each(['巧克力', 'ชาเขียว', 'matcha 抹茶', 'カレー'])(
    'leaves %j to 2.x: its script has no separators to split on',
    (query) => {
      expect(mirrorTextMatch(query)).toBeUndefined();
    },
  );

  it('leaves a query of stop words alone to 2.x rather than matching every product', () => {
    for (const query of ['the', 'de la', 'and the', "l'a"]) {
      expect({ query, match: mirrorTextMatch(query) }).toEqual({ query, match: undefined });
    }
  });

  it('leaves a query with no word to 2.x, never building an empty match', () => {
    for (const query of ['%%%', '', '  ', '_ _']) {
      expect({ query, match: mirrorTextMatch(query) }).toEqual({ query, match: undefined });
    }
  });
});

/** Least CPU milliseconds per call of `run` across three samples, each batched past 20 ms. */
function cpuMs(run: () => void): number {
  let best = Number.POSITIVE_INFINITY;
  for (let sample = 0; sample < 3; sample += 1) {
    const start = process.threadCpuUsage();
    let runs = 0;
    let spentMs = 0;
    do {
      run();
      runs += 1;
      const used = process.threadCpuUsage(start);
      spentMs = (used.user + used.system) / 1000;
    } while (spentMs < 20);
    best = Math.min(best, spentMs / runs);
  }
  return best;
}

describe('query scanner timing', () => {
  /**
   * Each shape: its builder for a size. The scan's joiners (`'`, `.`, a decimal `,`) and an elided
   * word's split are the costliest steps, so two shapes repeat them; the timing body is
   * synchronous, so vitest's timeout is off and the per-size CPU bound stops a super-linear scan.
   */
  const shapes: [string, (size: number) => string][] = [
    ['one long line ending in a break', (size) => `${"§1 d'x".repeat(size / 6)}\ny`],
    ['breaks throughout', (size) => '  \r\n'.repeat(size / 4)],
    ['one joined word', (size) => `${"a'".repeat(size / 2)}b`],
    ['ambiguous joined parts', (size) => `${'a_'.repeat(size / 2)}a`],
    ['one long run ending in a joiner', (size) => `${'1'.repeat(size)}_`],
    ['a long digit run with decimal commas', (size) => `${'1,'.repeat(size / 2)}1`],
  ];

  it.each(shapes)('reads a query in linear time: %s', { timeout: 0 }, (_, build) => {
    const sizes = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
    const timed = (size: number) => {
      const query = build(size);
      const ms = cpuMs(() => {
        mirrorTextMatch(query);
      });
      expect(ms).toBeLessThan(5 + query.length * 0.002);
      return ms;
    };
    const [smallest, largest] = [sizes[0] as number, sizes.at(-1) as number];
    let slowestBaseMs = timed(smallest);
    for (const size of sizes.slice(1, -1)) timed(size);
    // The engine can compile the short query's path partway through while the long one still runs on
    // the slower path, so the least time at the largest size is divided by the slowest baseline.
    let largestMs = Number.POSITIVE_INFINITY;
    for (let pair = 0; pair < 3 && largestMs / slowestBaseMs >= 256; pair += 1) {
      largestMs = Math.min(largestMs, timed(largest));
      slowestBaseMs = Math.max(slowestBaseMs, timed(smallest));
    }
    expect(largestMs / slowestBaseMs).toBeLessThan(256);
  });
});
