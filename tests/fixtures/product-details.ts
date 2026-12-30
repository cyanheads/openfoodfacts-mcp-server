/**
 * @fileoverview Additional v2 product fields for the mirror captures.
 * @module tests/fixtures/product-details
 */
import { readFileSync } from 'node:fs';

/** Captured 2026-12-29 by barcode, retaining only the Green-Score inputs consumed by the tool. */
export const details: Record<string, Record<string, unknown>> = JSON.parse(
  readFileSync(new URL('./product-details.json', import.meta.url), 'utf8'),
);
