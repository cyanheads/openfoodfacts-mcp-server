/**
 * @fileoverview A store whose sync stopped before building every sort index.
 * @module tests/fixtures/mirror/partial-sort-indexes
 */
import type { SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { SORT_COLUMNS, SORT_KEYS_INDEX, sortIndexName } from '@/services/mirror/mirror-store.js';

/** Build all sort indexes except the ones listed as missing. */
export function partialSortIndexes(handle: SqliteHandle, missing: readonly string[]): void {
  for (const column of SORT_COLUMNS) {
    const name = sortIndexName(column);
    if (!missing.includes(name))
      handle.exec(`CREATE INDEX ${name} ON products(${column} DESC, code)`);
  }
  if (!missing.includes(SORT_KEYS_INDEX)) {
    handle.exec(`CREATE INDEX ${SORT_KEYS_INDEX} ON products(code, ${SORT_COLUMNS.join(', ')})`);
  }
}
