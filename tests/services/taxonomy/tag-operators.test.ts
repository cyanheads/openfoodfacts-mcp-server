/**
 * @fileoverview Tests for telling a taxonomy tag value that names one tag from one that asks to
 * leave a tag out or to combine several (GH issue #126), and for spotting the characters
 * `/api/v2/search` would read as its own syntax.
 * @module tests/services/taxonomy/tag-operators.test
 */

import { describe, expect, it } from 'vitest';
import { holdsLiveSyntax, readTagOperators } from '@/services/taxonomy/tag-operators.js';

/** Characters written as escapes: each looks like another, or like nothing. */
const ZERO_WIDTH_SPACE = '\u200B';
const WORD_JOINER = '\u2060';
const NEXT_LINE = '\u0085';
const EN_DASH = '\u2013';
const EM_DASH = '\u2014';

/** A value that only leaves `name` out. */
const without = (...names: string[]) => ({ include: [], exclude: names, anyOf: false });

describe('readTagOperators', () => {
  it.each<[string, string]>([
    ['-en:milk', 'en:milk'],
    ['-milk', 'milk'],
    ['- milk', 'milk'],
    ['--milk', 'milk'],
    ['!milk', 'milk'],
    ['¬milk', 'milk'],
    [`${EN_DASH}milk`, 'milk'],
    [`${EM_DASH} en:milk`, 'en:milk'],
    [`${ZERO_WIDTH_SPACE}-milk`, 'milk'],
    [`${WORD_JOINER}-en:milk`, 'en:milk'],
    [`${NEXT_LINE}-milk`, 'milk'],
    // A tag ID drops what stands in front of the hyphen as well, so each of these is `en:milk`.
    [',-milk', 'milk'],
    ['"-milk', 'milk'],
    ['<>-milk', 'milk'],
    ['-🍫', '🍫'],
    ['-チーズ', 'チーズ'],
    ['-Milk, dried', 'Milk, dried'],
  ])('reads %j as leaving %j out', (value, name) => {
    expect(readTagOperators(value)).toEqual(without(name));
  });

  it.each<[string, ReturnType<typeof readTagOperators>]>([
    ['en:a,en:b', { include: ['en:a', 'en:b'], exclude: [], anyOf: false }],
    [
      'organic, EN:fair-trade',
      { include: ['organic', 'EN:fair-trade'], exclude: [], anyOf: false },
    ],
    ['en:a|en:b', { include: ['en:a', 'en:b'], exclude: [], anyOf: true }],
    ['en:nuts,-en:milk', { include: ['en:nuts'], exclude: ['en:milk'], anyOf: false }],
    [`en:nuts, ${EN_DASH}en:milk`, { include: ['en:nuts'], exclude: ['en:milk'], anyOf: false }],
    ['-en:nuts,-en:milk', { include: [], exclude: ['en:nuts', 'en:milk'], anyOf: false }],
    // Product Opener reads a negated `a|b` as neither, so both are left out.
    ['-en:nuts|en:milk', { include: [], exclude: ['en:nuts', 'en:milk'], anyOf: true }],
    // A part that names nothing is no tag to offer back.
    ['en:a,,!!!,en:b', { include: ['en:a', 'en:b'], exclude: [], anyOf: false }],
  ])('reads %j as a list', (value, operators) => {
    expect(readTagOperators(value)).toEqual(operators);
  });

  it.each([
    ['en:milk'],
    ['Milk'],
    ['L-Glutamic acid, monosodium salt'],
    ['Ginger and turmeric shots with orange, apple, and lemon'],
    ['Kefir 3,2%'],
    ['organic,fair-trade'],
    ['Bretagne, France'],
    ['Sulfites and SO2 > 10ppm'],
    ['CO<sub>2</sub>'],
    ['<cheeses>'],
    ['"De la région"'],
    ['%100 doğal'],
    ['-50% de sucre'],
    ['- 30% sugar'],
    [`${EN_DASH}10% MG`],
    ['-٥٠٪ سكر'],
    ['fr:-50% de sucre'],
    ['en:gluten-free'],
    ['semi-skimmed'],
    ['Yahoo!'],
    ['🥛-free'],
    ['黄豆，大豆，酱油'],
    ['チーズ'],
    ['🍫'],
    // A tag ID keeps a Unicode minus and these hyphens, so the value names an unknown tag.
    ['−milk'],
    ['‐milk'],
    ['‑milk'],
    ['－milk'],
    // Nor are these Product Opener's comma and bar.
    ['en:a，en:b'],
    ['en:a｜en:b'],
  ])('reads %j as one tag', (value) => {
    expect(readTagOperators(value)).toBeUndefined();
    expect(readTagOperators(value, { negatedAfterPrefix: true })).toBeUndefined();
  });

  it.each<[string, string]>([
    ['en:-milk', 'en:milk'],
    ['EN: - milk', 'EN:milk'],
    [`fr:${EN_DASH}lait`, 'fr:lait'],
    // A category 10 products carry as stored (2026-12-15), so only a field that excludes reads it so.
    ['it:-schiacciatine', 'it:schiacciatine'],
  ])('reads %j as leaving %j out only where asked to look past the prefix', (value, name) => {
    expect(readTagOperators(value)).toBeUndefined();
    expect(readTagOperators(value, { negatedAfterPrefix: true })).toEqual(without(name));
  });

  it.each<[string, ReturnType<typeof readTagOperators>]>([
    ['nuts,-milk', { include: ['nuts'], exclude: ['milk'], anyOf: false }],
    ['nuts, - milk', { include: ['nuts'], exclude: ['milk'], anyOf: false }],
    ['en:nuts,-milk', { include: ['en:nuts'], exclude: ['milk'], anyOf: false }],
    ['nuts|!milk', { include: ['nuts'], exclude: ['milk'], anyOf: true }],
    ['coconut,-milk', { include: ['coconut'], exclude: ['milk'], anyOf: false }],
  ])('reads %j as a list for the negated name after its separator', (value, operators) => {
    expect(readTagOperators(value)).toEqual(operators);
    expect(readTagOperators(value, { negatedAfterPrefix: true })).toEqual(operators);
  });

  it.each([['milk,-'], ['milk,-50%'], ['milk, eggs'], ['milk-,eggs']])(
    'reads %j as one tag: nothing after its comma is a negated name',
    (value) => {
      expect(readTagOperators(value)).toBeUndefined();
      expect(readTagOperators(value, { negatedAfterPrefix: true })).toBeUndefined();
    },
  );

  it('looks past the prefix of each listed tag too, where asked', () => {
    expect(readTagOperators('en:nuts, en:-milk')).toEqual({
      include: ['en:nuts', 'en:-milk'],
      exclude: [],
      anyOf: false,
    });
    expect(readTagOperators('en:nuts, en:-milk', { negatedAfterPrefix: true })).toEqual({
      include: ['en:nuts'],
      exclude: ['en:milk'],
      anyOf: false,
    });
  });
});

describe('holdsLiveSyntax', () => {
  it.each([
    ['-50% de sucre'],
    // Product Opener trims U+0085 and JavaScript does not, so this reaches its parser hyphen-led.
    [`${NEXT_LINE}-50% de sucre`],
    ['Kefir 3,2%'],
    ['a|b'],
    ['<cheeses>'],
    ['SO2 > 10ppm'],
  ])('finds it in %j', (value) => {
    expect(holdsLiveSyntax(value)).toBe(true);
  });

  it.each([
    ['en:gluten-free'],
    ['fr:-50% de sucre'],
    [`${EN_DASH}10% MG`],
    // Product Opener does not trim a zero-width space, so this value is not hyphen-led to it.
    [`${ZERO_WIDTH_SPACE}-50% de sucre`],
    ['黄豆，大豆'],
    ['🍫'],
  ])('finds none in %j', (value) => {
    expect(holdsLiveSyntax(value)).toBe(false);
  });
});

/** The least thread CPU of five calls, in ms: a pause only ever adds to one. */
function cpuMs(run: () => unknown): number {
  let least = Number.POSITIVE_INFINITY;
  for (let sample = 0; sample < 5; sample++) {
    const start = process.threadCpuUsage();
    run();
    const used = process.threadCpuUsage(start);
    least = Math.min(least, (used.user + used.system) / 1000);
  }
  return least;
}

describe('reading operators out of caller-sized text', () => {
  /**
   * A tag value has no length bound but the transport's. Each shape is the worst case of one scan:
   * an opener with no closer, a run two parts of a pattern could share, or breaks throughout. The
   * budget is generous for linear work at 320k characters and far under a quadratic's, which would
   * cost 4,096 times the 5k call.
   */
  it.each([
    ['a long hyphen run', (n: number) => `${'-'.repeat(n)}a`],
    ['a long hyphen run before a digit', (n: number) => `${'-'.repeat(n)}1`],
    ['one comma, then spaces with no ID', (n: number) => `a,${' '.repeat(n)}b`],
    ['commas with no ID', (n: number) => ', '.repeat(n / 2)],
    ['commas before hyphens', (n: number) => 'a,-'.repeat(n / 3)],
    ['IDs throughout', (n: number) => 'en:a,'.repeat(n / 5)],
    ['invisible characters, no hyphen', (n: number) => `${ZERO_WIDTH_SPACE.repeat(n)}a`],
    ['unclosed angle brackets', (n: number) => '<'.repeat(n)],
    ['one long line ending in a break', (n: number) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['breaks throughout', (n: number) => '  \r\n'.repeat(n / 4)],
  ])(
    'stays linear over %s',
    (_shape, build) => {
      for (const n of [5_000, 20_000, 80_000, 320_000]) {
        const value = build(n);
        const spent = cpuMs(() => {
          readTagOperators(value, { negatedAfterPrefix: true });
          holdsLiveSyntax(value);
        });
        expect(spent, `${n} characters`).toBeLessThan(5 + n * 0.002);
      }
    },
    0,
  );
});
