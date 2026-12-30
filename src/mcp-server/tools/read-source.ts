/**
 * @fileoverview Source labels and freshness notes shared by the product tools.
 * @module mcp-server/tools/read-source
 */

import type { ReadSource } from '@/services/openfoodfacts/openfoodfacts-service.js';
import { mdInline } from '@/utils/markdown.js';

/** Public names for product field selection. */
export const RENAMED_FIELDS = {
  last_modified_t: 'last_modified',
  created_t: 'created',
  nova_groups_markers: 'nova_markers',
  nutriscore_data: 'nutriscore_components',
  nutriscore_2021_tags: 'nutriscore_grade_2021',
  ecoscore_data: 'ecoscore_components',
  packagings: 'packaging_components',
  packagings_complete: 'packaging_complete',
  obsolete: 'taken_off_market',
  obsolete_since_date: 'taken_off_market_since',
} as const;

/** Whether this upstream key has a public alias. */
export const isRenamed = (field: string): field is keyof typeof RENAMED_FIELDS =>
  Object.hasOwn(RENAMED_FIELDS, field);

/** How the text surface names each answer's source. */
const SOURCE_LABELS = {
  off_api: 'Open Food Facts',
  off_mirror: "this server's local copy of the Open Food Facts export",
} as const satisfies Record<ReadSource['source'], string>;

/** A source as the text names it: its value, its label, and the as-of time of a copy. */
function sourceLabel(source: ReadSource['source'], mirrorAsOf: string | undefined): string {
  return `${source} (${SOURCE_LABELS[source]}${mirrorAsOf === undefined ? '' : `, as of ${mirrorAsOf}`})`;
}

/** Where the answer was read, closing every text-surface branch. */
export function sourceLine(source: ReadSource['source'], mirrorAsOf: string | undefined): string {
  return `**Source:** ${sourceLabel(source, mirrorAsOf)}`;
}

/** One source of a multi-row answer, as of when, and the barcodes of the rows it answered. */
export type SourceGroup = {
  source: ReadSource['source'];
  mirrorAsOf: string | undefined;
  barcodes: string[];
};

/**
 * Where the rows of a multi-row answer were read, in one line: `sourceLine` when every row shares
 * one source, else each source followed by the barcodes it answered.
 */
export function sourcesLine([first, ...rest]: readonly [SourceGroup, ...SourceGroup[]]): string {
  if (rest.length === 0) return sourceLine(first.source, first.mirrorAsOf);
  const parts = [first, ...rest].map(
    (group) => `${sourceLabel(group.source, group.mirrorAsOf)} for ${group.barcodes.join(', ')}`,
  );
  return `**Source:** ${parts.join('; ')}`;
}

/**
 * The freshness note of an answer the local copy served. `read` names what came from it ("These
 * results come"), and `missed` what the copy cannot show of an edit made after `mirrorAsOf`.
 *
 * Contributor edits reach the copy through `mirrorAsOf` because each daily delta selects records
 * by `last_modified_t`. Open Food Facts also recomputes derived values in batch runs that move only
 * `last_updated_t`, which no delta selects, and a removed product is in no delta at all, so both
 * reach the copy only with a full reload: the note bounds the computed values by that instead.
 */
export function mirrorCopyNote(read: string, mirrorAsOf: string, missed: string): string {
  return `${read} from ${SOURCE_LABELS.off_mirror}, not the live database: the copy reflects contributor edits through ${mirrorAsOf}, so ${missed}; computed values (Nutri-Score, NOVA group, Green-Score, nutrient levels, estimated nutrients, parsed ingredients and their analysis, additives, allergens and traces, completeness, data-quality tags) are as of the record's last edit or the copy's last full reload (about every 30 days), whichever is later; and a product removed, taken off the market or moved to a sister database since that reload can still be shown.`;
}

/**
 * The `content[]` line of a `mirror_snapshot` enrichment field. The note is authored prose rather
 * than a value to copy, so it renders as a labelled sentence instead of the framework's code span.
 */
export function mirrorSnapshotTrailer(note: string | undefined): string {
  return `**Mirror freshness:** ${mdInline(String(note))}`;
}
