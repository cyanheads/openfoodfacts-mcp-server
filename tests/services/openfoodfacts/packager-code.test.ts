/**
 * @fileoverview Printed packager marks and their stored IDs.
 * @module tests/services/openfoodfacts/packager-code
 */
import { expect, it } from 'vitest';
import { packagerTag, packagerTags } from '@/services/openfoodfacts/packager-code.js';

it.each([
  ['FR 38.409.001 CE', 'fr-38-409-001-ec'],
  ['France 384091 CE', 'fr-38-409-001-ec'],
  ['FR 38.409.01 CE', 'fr-38-409-001-ec'],
  ['FR 38.409 CE', 'fr-38-409-ec'],
  ['EMB 38409B', 'emb-38409b'],
  ['E 38.409-B', 'emb-38409b'],
  ['em-b-89263001-ec', 'em-b-89263001-ec'],
  ['UK DZ/71.31 EC', 'uk-dz7131-ec'],
  ['ES 12.06648/C CE', 'es-12-06648-c-ec'],
  ['Nº RGSEAA: 21.21552/SE', 'es-21-21552-se-ec'],
  ['LU L-2 CE', 'lu-l2-ec'],
  ['RS 731', 'rs-731-ec'],
  ['DE BY 123 EG', 'de-by-123-ec'],
  ['EE 321 EÜ', 'ee-321-ec'],
  ['FR-004-026', 'fr-004-026'],
])('packager and store search normalizes %s', (mark, tag) => {
  expect(packagerTag(mark)).toBe(tag);
  expect(packagerTag(tag)).toBe(tag);
});

/**
 * Product Opener folds EC, CE, EG and WE into one key but stores these countries' own suffix as
 * typed, so one plant is held under both: hu-292-es and hu-292-ec, lt-53-04-eb and lt-53-11-ec.
 */
it.each([
  ['HU 292 ES', ['hu-292-es', 'hu-292-ec']],
  ['HU 292 EK', ['hu-292-ec', 'hu-292-es']],
  ['DK M198 EF', ['dk-m198-ef', 'dk-m198-ec']],
  ['LT 53-04 EB', ['lt-53-04-eb', 'lt-53-04-ec']],
  ['MT MP008 KE', ['mt-mp008-ke', 'mt-mp008-ec']],
  ['mt-dp002ke', ['mt-dp002ke', 'mt-dp002-ec', 'mt-dp002-ke']],
  ['SI M-123 ES', ['si-m-123-es', 'si-m-123-ec']],
  ['FR 38.409.001 CE', ['fr-38-409-001-ec']],
  ['ES 12.06648/C CE', ['es-12-06648-c-ec']],
  ['DE BY 123 EG', ['de-by-123-ec']],
  ['EMB 38409B', ['emb-38409b']],
  ['HU 292', ['hu-292']],
  ['silac-es', ['silac-es']],
])('packager search reaches every key %s is stored under', (mark, tags) => {
  expect(packagerTags(mark)).toEqual(tags);
});
