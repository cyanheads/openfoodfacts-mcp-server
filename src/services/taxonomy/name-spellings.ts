/**
 * @fileoverview Typed spellings that can coexist with normalized search keys.
 * @module services/taxonomy/name-spellings
 */

import { brandKey } from './brand-keys.js';

/** Preserve mixed punctuation and add uniform forms without a product of per-word alternatives. */
export function apostropheSpellings(value: string): string[] {
  if (!/['’‘ʼ]/u.test(value)) return [value];
  const straight = value.replace(/[’‘ʼ]/gu, "'");
  return [...new Set([straight, straight.replaceAll("'", '’'), value])];
}

/** Preserve internal capitals. Only spaces and hyphens start a new word in a typed name. */
export function nameSpellings(value: string): string[] {
  const lower = value.toLowerCase();
  const initial = lower.replace(/(?:^|[ -])[^ -]/gu, (start) => start.toUpperCase());
  return [...new Set([value, lower, initial, value.toUpperCase()])].flatMap(apostropheSpellings);
}

/** Reconstruct word-final ς from a folded key using Unicode context, leaving internal σ intact. */
export function slugSpellings(key: string): string[] {
  if (!key.includes('σ')) return [key];
  return [...new Set([key, key.replaceAll('σ', 'Σ').toLowerCase()])];
}

/**
 * Every form one store name is searched under: as given, then its slug, which records saved before
 * schema 1004 hold in place of the name (`Trader Joe's` → `trader-joe-s`), then the slug spaced.
 */
export function storeSpellings(value: string): string[] {
  const keys = slugSpellings(brandKey(value));
  return [
    ...new Set(
      [value, ...keys, ...keys.map((key) => key.replaceAll('-', ' '))].flatMap(nameSpellings),
    ),
  ];
}
