/**
 * @fileoverview Builds a throwaway database with the columns and triggers a names upgrade
 * reads from the two prior schemas. No version-6 definitions run before the test opens it.
 * @module tests/fixtures/mirror/pre-migration-3
 */
import { sqliteMirrorStore } from '@cyanheads/mcp-ts-core/mirror';
import { NUTRIENT_COLUMNS } from '@/services/mirror/mirror-store.js';

/** Schema 2 has neither names nor nutrient columns. Schema 3 holds v5 Porter postings. */
export function legacyStore(path: string, version: 2 | 3) {
  const nutrients = Object.fromEntries(NUTRIENT_COLUMNS.map((key) => [key, 'REAL']));
  return sqliteMirrorStore({
    path,
    version,
    table: 'products',
    primaryKey: 'code',
    columns: {
      code: 'TEXT',
      popularity_key: 'INTEGER',
      unique_scans_n: 'INTEGER',
      created_t: 'INTEGER',
      last_modified_t: 'INTEGER',
      generation: 'INTEGER',
      record_version: 'INTEGER',
      tag_ids: 'TEXT',
      doc: 'TEXT',
      ...(version === 3 && { names: 'TEXT', ...nutrients }),
    },
    migrations: [
      {
        version: 2,
        up(handle) {
          handle.exec(
            'CREATE TABLE mirror_load(id INTEGER PRIMARY KEY, generation INTEGER, loaded_at TEXT, record_version INTEGER, etag TEXT, skipped_lines INTEGER)',
          );
        },
      },
      ...(version === 3 ? [{ version: 3, up: legacyNames }] : []),
    ],
  });
}

function legacyNames(handle: import('@cyanheads/mcp-ts-core/mirror').SqliteHandle) {
  handle.exec(`CREATE TABLE product_search(rid INTEGER PRIMARY KEY, code TEXT, ${NUTRIENT_COLUMNS.map((key) => `${key} REAL`).join(', ')});
    CREATE VIRTUAL TABLE products_fts USING fts5(names, content='products', tokenize='porter unicode61 remove_diacritics 2');
    CREATE TRIGGER products_fts_ai AFTER INSERT ON products WHEN new.names IS NOT NULL BEGIN
      INSERT INTO products_fts(rowid,names) VALUES (new.rowid,new.names);
    END;
    CREATE TRIGGER products_fts_au AFTER UPDATE OF names ON products WHEN old.names IS NOT new.names BEGIN
      INSERT INTO products_fts(products_fts,rowid,names) SELECT 'delete',old.rowid,old.names WHERE old.names IS NOT NULL;
      INSERT INTO products_fts(rowid,names) SELECT new.rowid,new.names WHERE new.names IS NOT NULL;
    END;
    CREATE TRIGGER products_fts_ad AFTER DELETE ON products WHEN old.names IS NOT NULL BEGIN
      INSERT INTO products_fts(products_fts,rowid,names) VALUES ('delete',old.rowid,old.names);
    END;
    CREATE TRIGGER product_search_ai AFTER INSERT ON products BEGIN
      INSERT INTO product_search(rid,code) VALUES(new.rowid,new.code);
    END;
    CREATE TRIGGER product_search_ad AFTER DELETE ON products BEGIN
      DELETE FROM product_search WHERE rid=old.rowid;
    END;`);
}
