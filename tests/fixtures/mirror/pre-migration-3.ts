/**
 * @fileoverview Statements that return a mirror store to the shape a build before migration 3 left
 * it in: no `products.names` or nutrient columns, no `products_fts`, no `product_search`, and none
 * of their triggers, stamped at schema version 2. Opening such a store runs migration 3.
 * @module tests/fixtures/mirror/pre-migration-3
 */

import { NUTRIENT_COLUMNS } from '@/services/mirror/mirror-store.js';

/** Run in order on a store at schema version 3. */
export const PRE_MIGRATION_3_SQL = [
  'DROP TRIGGER products_fts_ai',
  'DROP TRIGGER products_fts_au',
  'DROP TRIGGER products_fts_ad',
  'DROP TRIGGER product_search_ai',
  'DROP TRIGGER product_search_au',
  'DROP TRIGGER product_search_ad',
  'DROP TABLE products_fts',
  'DROP TABLE product_search',
  'ALTER TABLE products DROP COLUMN names',
  ...NUTRIENT_COLUMNS.map((column) => `ALTER TABLE products DROP COLUMN ${column}`),
  'UPDATE schema_version SET version = 2',
];
