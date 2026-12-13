/**
 * @fileoverview Statements that return a mirror store's `mirror_load` to the shape a build before
 * migration 2 left it in, without `etag` or `skipped_lines`, and stamp the store at schema version
 * 1. The migrations write on open, so this store queues behind a write lock that a store
 * at the current schema version opens past.
 * @module tests/fixtures/mirror/pre-migration-2
 */

/** Run in order on a store at the current schema version. */
export const PRE_MIGRATION_2_SQL = [
  'ALTER TABLE mirror_load RENAME TO saved_load',
  'CREATE TABLE mirror_load (id INTEGER PRIMARY KEY CHECK (id = 1), generation INTEGER NOT NULL, loaded_at TEXT NOT NULL, record_version INTEGER NOT NULL)',
  'INSERT INTO mirror_load SELECT id, generation, loaded_at, record_version FROM saved_load',
  'UPDATE schema_version SET version = 1',
] as const;
