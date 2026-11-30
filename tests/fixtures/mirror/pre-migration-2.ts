/**
 * @fileoverview Statements that return a mirror store to the shape a build before migration 2 left
 * it in: `mirror_load` without `etag` or `skipped_lines`, stamped at schema version 1. Opening such
 * a store writes (migration 2's two `ALTER`s and its stamp), so the open queues behind another
 * connection's write lock, which a store at its schema version opens past.
 * @module tests/fixtures/mirror/pre-migration-2
 */

/** Run in order on a store at schema version 2. */
export const PRE_MIGRATION_2_SQL = [
  'ALTER TABLE mirror_load DROP COLUMN etag',
  'ALTER TABLE mirror_load DROP COLUMN skipped_lines',
  'UPDATE schema_version SET version = 1',
] as const;
