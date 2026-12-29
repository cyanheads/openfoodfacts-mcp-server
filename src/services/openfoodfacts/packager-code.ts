/**
 * @fileoverview One printed establishment mark as an Open Food Facts emb_codes tag.
 * @module services/openfoodfacts/packager-code
 */
import { tagIdOf } from '@/services/taxonomy/tag-id.js';

/** Product Opener PackagerCodes.pm normalizes national formats before building a tag ID. */
export function packagerTag(mark: string): string {
  const slug = tagIdOf(mark.replaceAll('//', ''), true);
  const emb = /^(?:emb|e)(?=-?\d)/.exec(slug);
  if (emb) {
    const id = slug.slice(emb[0].length).replaceAll('-', '');
    if (/^\d{2,}[a-z]*$/.test(id)) return `emb-${id}`;
  }
  const code = slug.replace(/^france/, 'fr').replace(/^n(?:o)?-?rgseaa-?/, 'es-');
  const suffix = /(?:eec|ce|ec|eg|we|ek|ey|eu|eü)$/.exec(code);
  const body = (suffix ? code.slice(0, -suffix[0].length) : code).replace(/-$/, '');
  const country = body.slice(0, 2);
  const number = body.slice(2).replace(/^-/, '');
  const joined = number.replaceAll('-', '');
  if (country === 'rs' && /^\d[\d-]*$/.test(number)) return `rs-${number}-ec`;
  if (country === 'es') {
    const parts = /^(\d{2})-?(\d+)-?([a-z]+)$/.exec(number);
    if (parts) return `es-${parts[1]}-${parts[2]}-${parts[3]}-ec`;
  }
  if (!suffix || !/^[a-z]{2}$/.test(country) || !number) return slug;
  if (country === 'fr' && /^\d+$/.test(joined)) {
    const area = joined.slice(0, 2);
    const town = joined.slice(2, 5);
    const plant = joined.slice(5);
    const site = plant.length > 0 ? plant.padStart(3, '0') : '';
    return ['fr', area, town, site, 'ec'].filter(Boolean).join('-');
  }
  if (country === 'uk' || (country === 'lu' && /^[a-z]-\d+$/.test(number)))
    return `${country}-${joined}-ec`;
  return `${country}-${number}-ec`;
}

/** Countries whose own suffix Product Opener stores as typed, beside the `-ec` it folds the rest into. */
const NATIONAL_SUFFIXES: ReadonlyMap<string, string> = new Map([
  ['cz', 'es'],
  ['dk', 'ef'],
  ['hu', 'es'],
  ['lt', 'eb'],
  ['mt', 'ke'],
  ['si', 'es'],
  ['sk', 'es'],
]);

/** Every tag one printed mark can be stored under: its own, then the same number under the other suffix. */
export function packagerTags(mark: string): string[] {
  const tag = packagerTag(mark);
  const country = tag.slice(0, 2);
  const national = NATIONAL_SUFFIXES.get(country);
  const suffix = national && [national, 'ec'].find((end) => tag.endsWith(end));
  const number = suffix && tag.slice(2, -suffix.length).replace(/^-|-$/g, '');
  if (!number || !/\d/.test(number)) return [tag];
  return [...new Set([tag, `${country}-${number}-ec`, `${country}-${number}-${national}`])];
}
