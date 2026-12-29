/**
 * @fileoverview Barcode batches shared by product comparisons and price lookups.
 * @module mcp-server/tools/barcode-groups
 */

import { z } from '@cyanheads/mcp-ts-core';
import { barcodeLookupKey } from '@/services/mirror/record-builder.js';
import {
  BARCODE_PATTERN,
  BARCODE_PATTERN_MESSAGE,
  stripBarcodeSpacing,
} from '@/services/openfoodfacts/types.js';

/** Maximum distinct reads in a batch, after all aliases have been assigned. */
export const BARCODE_CAP = 10;

/** Accept the complete list up to the input ceiling, including duplicates and aliases. */
export function barcodeList(min: 1 | 2) {
  return z
    .array(
      z
        .string()
        .overwrite(stripBarcodeSpacing)
        .regex(BARCODE_PATTERN, BARCODE_PATTERN_MESSAGE)
        .describe('Product barcode, digits only: 4–40 digits after any leading zeros.'),
    )
    .min(min)
    .max(100);
}

/** First spelling and its alternatives, even when that group was never fetched. */
export const barcodeAliases = z
  .array(
    z
      .object({
        barcode: z.string().describe('First input spelling for this group, digits only.'),
        spellings: z
          .array(z.string().describe('Alternative input spelling, digits only.'))
          .describe('Distinct alternatives in input order, excluding the first spelling.'),
      })
      .describe('One barcode and the spellings that share its outcome.'),
  )
  .optional()
  .describe(
    'Other leading-zero spellings grouped by the first spelling, including for missing, failed and unprocessed barcodes. Absent when no spellings merged.',
  );

/** A possible GS1 code stays literal. A normalized key of 16+ digits never starts with zero. */
export function groupBarcodes(barcodes: string[]) {
  const groups = new Map<string, { barcode: string; spellings: string[] }>();
  for (const code of new Set(barcodes)) {
    const key = barcodeLookupKey(code) ?? code;
    const group = groups.get(key);
    if (group) group.spellings.push(code);
    else groups.set(key, { barcode: code, spellings: [] });
  }
  const ordered = [...groups.entries()];
  return {
    selected: ordered.slice(0, BARCODE_CAP).map(([key, { barcode }]) => ({ key, barcode })),
    unprocessed: ordered.slice(BARCODE_CAP).map(([, { barcode }]) => barcode),
    aliases: [...groups.values()].filter(({ spellings }) => spellings.length > 0),
  };
}
