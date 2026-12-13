/**
 * @fileoverview Tests for the mirror store: the tag postings the triggers keep in step with
 * `products.tag_ids` and the plans of the statements those triggers and a full load's sweep run,
 * readiness (a completed sync AND products), whether Green-Score and brand keys are indexed (the
 * last full load's record version), the as-of time, the checkpoint encoding, the status
 * report and `mirror:verify`'s exit code, that an unset `OFF_MIRROR_PATH`, or one naming no file
 * (one that disappears after an open gave up included), builds no store, that the serving store
 * opens past a sync's write lock at its schema version, and how long its open waits on one when it
 * must migrate the store.
 * @module tests/services/mirror/mirror-store.test
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { MirrorRow, MirrorStore, SqliteHandle, SqlValue } from '@cyanheads/mcp-ts-core/mirror';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  exportLoad,
  type MirrorUpstream,
  parseExportCursor,
  TagIds,
} from '@/services/mirror/mirror-ingester.js';
import {
  decodeCheckpoint,
  encodeCheckpoint,
  ensureNutrientIndexes,
  ensureSortIndexes,
  indexesBrandKeys,
  indexesGreenScore,
  indexesNamesAndOrigins,
  indexesTextSearch,
  isMirrorReady,
  mirrorAsOf,
  NUTRIENT_COLUMNS,
  nutrientIndexName,
  openMirrorStore,
  readMirrorReport,
  SORT_COLUMNS,
  SORT_KEYS_INDEX,
  sortIndexName,
  writeMirrorLoad,
} from '@/services/mirror/mirror-store.js';
import { mirrorTextMatch } from '@/services/mirror/mirror-text-query.js';
import { compileNameMatch, searchNames } from '@/services/mirror/search-names.js';
import { partialSortIndexes } from '../../fixtures/mirror/partial-sort-indexes.js';
import { PRE_MIGRATION_2_SQL } from '../../fixtures/mirror/pre-migration-2.js';
import { legacyStore } from '../../fixtures/mirror/pre-migration-3.js';

let dir: string;
let path: string;
let store: MirrorStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'off-mirror-store-'));
  path = join(dir, 'store.sqlite');
  store = openMirrorStore(path);
});

afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

function row(code: string, tagIds: number[], extra: Partial<MirrorRow> = {}): MirrorRow {
  return {
    code,
    popularity_key: 1,
    unique_scans_n: null,
    created_t: 1,
    last_modified_t: 1,
    generation: 1,
    record_version: 1,
    tag_ids: JSON.stringify(tagIds),
    doc: '{}',
    ...extra,
  };
}

/** The plan SQLite picks for `sql`, one detail line per step. */
function queryPlan(handle: SqliteHandle, sql: string, params: SqlValue[] = []): string[] {
  return handle
    .prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params)
    .map((r) => r.detail);
}

/** A value to plan a trigger statement with, for each `products` column it reads as `old.`/`new.`. */
const TRIGGER_COLUMN_VALUES: ReadonlyMap<string, SqlValue> = new Map([
  ['code', 'A'],
  ['tag_ids', '[1,2]'],
  ['rowid', 1],
  ['name_terms', 'mainoat mainmilk'],
  ...NUTRIENT_COLUMNS.map((column): [string, SqlValue] => [column, 1.5]),
]);

/**
 * Every statement of every trigger on `products`, as the store holds it, with its plan: each
 * `old.`/`new.` column is bound as a parameter, which is how a trigger program sees it.
 */
function triggerPlans(handle: SqliteHandle): { name: string; plan: string[]; statement: string }[] {
  return handle
    .prepare<{ name: string; sql: string }>(
      "SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'products' ORDER BY name",
    )
    .all()
    .flatMap(({ name, sql }) => {
      const body = /\bBEGIN\b([\s\S]*)\bEND$/.exec(sql.trim())?.[1];
      if (body === undefined) throw new Error(`Trigger ${name} has no BEGIN … END body.`);
      return body
        .split(';')
        .map((text) => text.trim())
        .filter((text) => text !== '')
        .map((text) => {
          const params: SqlValue[] = [];
          const statement = text.replace(/\b(?:old|new)\.(\w+)/g, (_, column: string) => {
            const value = TRIGGER_COLUMN_VALUES.get(column);
            if (value === undefined)
              throw new Error(`No value to plan ${name} with for ${column}.`);
            params.push(value);
            return '?';
          });
          return { name, statement, plan: queryPlan(handle, statement, params) };
        });
    });
}

async function postings(): Promise<[number, string][]> {
  const handle = await store.raw();
  return handle
    .prepare<{ tag_id: number; code: string }>(
      'SELECT tag_id, code FROM product_tags ORDER BY tag_id, code',
    )
    .all()
    .map((r) => [r.tag_id, r.code]);
}

describe('tag postings', () => {
  it('follow each product through insert, a changed tag set, an unchanged one, and delete', async () => {
    await store.applyBatch([row('A', [1, 2]), row('B', [2])], []);
    expect(await postings()).toEqual([
      [1, 'A'],
      [2, 'A'],
      [2, 'B'],
    ]);

    await store.applyBatch([row('A', [2, 3]), row('B', [2], { doc: '{"x":1}' })], []);
    expect(await postings()).toEqual([
      [2, 'A'],
      [2, 'B'],
      [3, 'A'],
    ]);

    await store.applyBatch([], ['A']);
    expect(await postings()).toEqual([[2, 'B']]);
  });

  it('are maintained through primary-key seeks, never a scan, by every statement the triggers run', async () => {
    const plans = triggerPlans(await store.raw());

    const deletes = plans.filter(({ statement }) => /^DELETE\b/.test(statement));
    expect(deletes.map(({ name }) => name)).toEqual([
      'product_search_ad',
      'products_tags_ad',
      'products_tags_au',
    ]);
    for (const { name, plan } of deletes) {
      expect(plan.join(' | ')).toMatch(
        name === 'product_search_ad'
          ? /SEARCH product_search USING INTEGER PRIMARY KEY/
          : /SEARCH product_tags USING PRIMARY KEY/,
      );
    }
    for (const { name, plan } of plans) {
      expect({
        name,
        scans: plan.filter((d) => /^SCAN (products|product_tags|product_search)\b/.test(d)),
      }).toEqual({ name, scans: [] });
    }
  });
});

describe("a full load's sweep", () => {
  /** Port 9 on loopback: a sweep sends no request, and one that tried would fail, never go out. */
  const UNREACHABLE: MirrorUpstream = {
    exportUrl: 'http://127.0.0.1:9/data/openfoodfacts-products.jsonl.gz',
    deltaBaseUrl: 'http://127.0.0.1:9/data/delta/',
    requestGapMs: 0,
    userAgent: 'openfoodfacts-mcp-server/test',
  };

  it('reads products only through seeks, never a scan, in every statement it runs', async () => {
    await store.applyBatch([row('A', [1]), row('B', [1], { generation: 2 })], []);
    const handle = await store.raw();
    const prepared: string[] = [];
    const recording: SqliteHandle = {
      ...handle,
      prepare: <TRow>(sql: string) => {
        prepared.push(sql);
        return handle.prepare<TRow>(sql);
      },
    };
    const cursor = JSON.stringify({
      v: 1,
      generation: 2,
      phase: 'sweep',
      line: 0,
      maxModifiedT: 0,
      rowid: 0,
    });
    expect(parseExportCursor(cursor)).toMatchObject({ phase: 'sweep', generation: 2 });

    const pages = exportLoad(
      { mode: 'init', cursor, signal: new AbortController().signal },
      {
        builder: { MIRROR_RECORD_VERSION: 1, buildMirrorRecord: () => null },
        downloadPath: join(dir, 'export.jsonl.gz'),
        generation: 2,
        handle: recording,
        log: {},
        onLoaded: () => {},
        previousCheckpoint: undefined,
        previousRecordVersion: undefined,
        tags: new TagIds(),
        upstream: UNREACHABLE,
      },
    );
    const first = await pages.next();
    await pages.return(undefined);

    // The sweep ran: the row an earlier load stamped is its first page's tombstone.
    expect(first.value).toMatchObject({ tombstones: ['A'] });
    const reads = prepared.filter((sql) => /\bproducts\b/.test(sql));
    expect(reads).not.toEqual([]);
    for (const sql of reads) {
      const plan = queryPlan(
        handle,
        sql,
        Array.from(sql.matchAll(/\?/g), () => 0),
      );
      expect({ sql, notSeeks: plan.filter((d) => !d.startsWith('SEARCH ')) }).toEqual({
        sql,
        notSeeks: [],
      });
    }
  });
});

describe('sort indexes', () => {
  const ALL = [...SORT_COLUMNS.map(sortIndexName), SORT_KEYS_INDEX];

  /** The indexes on `products` the store holds beyond its primary key, by name. */
  function productIndexes(handle: SqliteHandle): string[] {
    return handle
      .prepare<{ name: string }>(
        "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'products' AND sql IS NOT NULL ORDER BY name",
      )
      .all()
      .map((r) => r.name);
  }

  it('are never built by opening a store, a populated one included', async () => {
    await store.applyBatch([row('A', [1]), row('B', [])], []);
    await store.close();
    store = openMirrorStore(path);
    expect(productIndexes(await store.raw())).toEqual([]);
  });

  it('are built once each by ensureSortIndexes, which builds only the ones missing', async () => {
    await store.applyBatch([row('A', [1]), row('B', [], { popularity_key: 9 })], []);
    const handle = await store.raw();
    expect(await ensureSortIndexes(handle)).toEqual(ALL);
    expect(productIndexes(handle)).toEqual([...ALL].sort());
    expect(await ensureSortIndexes(handle)).toEqual([]);
  });

  it('completes a partial set of sort indexes', async () => {
    await store.applyBatch([row('A', [1]), row('B', [], { popularity_key: 9 })], []);
    const handle = await store.raw();
    partialSortIndexes(handle, ['products_created_t_sort', SORT_KEYS_INDEX]);
    expect(await ensureSortIndexes(handle)).toEqual(['products_created_t_sort', SORT_KEYS_INDEX]);
    expect(productIndexes(handle)).toEqual([...ALL].sort());
  });

  it('list products in search order, so a walk of one reads no product row and sorts nothing', async () => {
    const handle = await store.raw();
    await ensureSortIndexes(handle);
    for (const column of SORT_COLUMNS) {
      for (const order of [
        `${column} DESC NULLS LAST, code`,
        `${column} ASC NULLS FIRST, code DESC`,
      ]) {
        const plan = handle
          .prepare<{ detail: string }>(
            `EXPLAIN QUERY PLAN SELECT rowid, ${column}, code FROM products INDEXED BY ${sortIndexName(column)} ORDER BY ${order} LIMIT 10`,
          )
          .all()
          .map((r) => r.detail);
        expect(plan).toEqual([`SCAN products USING COVERING INDEX ${sortIndexName(column)}`]);
      }
    }
  });

  it('give a code every sort key without its product row', async () => {
    const handle = await store.raw();
    await ensureSortIndexes(handle);
    const plan = handle
      .prepare<{ detail: string }>(
        `EXPLAIN QUERY PLAN SELECT rowid, ${SORT_COLUMNS.join(', ')} FROM products INDEXED BY ${SORT_KEYS_INDEX} WHERE code = ?`,
      )
      .all('A')
      .map((r) => r.detail);
    expect(plan).toEqual([`SEARCH products USING COVERING INDEX ${SORT_KEYS_INDEX} (code=?)`]);
  });
});

describe('isMirrorReady', () => {
  it('is false until a sync completes, and false for a completed sync with no products', async () => {
    expect(await isMirrorReady(store)).toBe(false);
    await store.writeState({
      status: 'complete',
      completedAt: '2026-11-01T00:00:00.000Z',
      total: 0,
    });
    expect(await isMirrorReady(store)).toBe(false);
  });

  it('is true for a completed sync with products, and stays true through a failed refresh', async () => {
    await store.applyBatch([row('A', [])], []);
    expect(await isMirrorReady(store)).toBe(false);
    await store.writeState({
      status: 'complete',
      completedAt: '2026-11-01T00:00:00.000Z',
      total: 1,
    });
    expect(await isMirrorReady(store)).toBe(true);
    await store.writeState({ status: 'error', error: 'HTTP 503' });
    expect(await isMirrorReady(store)).toBe(true);
  });
});

describe('indexesGreenScore', () => {
  const fullLoad = (recordVersion: number) => ({
    generation: 1,
    loadedAt: '2026-11-08T00:00:00.000Z',
    recordVersion,
    skippedLines: 0,
  });

  it('is false before a full load completes, though rows built at version 2 are stored', async () => {
    await store.applyBatch([row('A', [], { record_version: 2 })], []);
    expect(await indexesGreenScore(store)).toBe(false);
  });

  it('is false after a load built at version 1, while a reload has rewritten rows at version 2', async () => {
    writeMirrorLoad(await store.raw(), fullLoad(1));
    await store.applyBatch([row('A', [], { record_version: 1 })], []);
    expect(await indexesGreenScore(store)).toBe(false);
    await store.applyBatch([row('B', [], { record_version: 2 })], []);
    expect(await indexesGreenScore(store)).toBe(false);
  });

  it.each([2, 3])('is true once a full load built at version %i completes', async (version) => {
    writeMirrorLoad(await store.raw(), fullLoad(version));
    expect(await indexesGreenScore(store)).toBe(true);
  });
});

describe('indexesBrandKeys (#98)', () => {
  const fullLoad = (recordVersion: number) => ({
    generation: 1,
    loadedAt: '2026-11-08T00:00:00.000Z',
    recordVersion,
    skippedLines: 0,
  });

  it('is false before a full load completes, though rows built at version 4 are stored', async () => {
    await store.applyBatch([row('A', [], { record_version: 4 })], []);
    expect(await indexesBrandKeys(store)).toBe(false);
  });

  it('is false after a load built at version 3, while a reload has rewritten rows at version 4', async () => {
    writeMirrorLoad(await store.raw(), fullLoad(3));
    await store.applyBatch([row('A', [], { record_version: 3 })], []);
    expect(await indexesBrandKeys(store)).toBe(false);
    await store.applyBatch([row('B', [], { record_version: 4 })], []);
    expect(await indexesBrandKeys(store)).toBe(false);
  });

  it.each([1, 2, 3])('is false after a full load built at version %i', async (version) => {
    writeMirrorLoad(await store.raw(), fullLoad(version));
    expect(await indexesBrandKeys(store)).toBe(false);
    // The Green-Score gate answers on the same load, from its own version.
    expect(await indexesGreenScore(store)).toBe(version >= 2);
  });

  it.each([4, 5])('is true once a full load built at version %i completes', async (version) => {
    writeMirrorLoad(await store.raw(), fullLoad(version));
    expect(await indexesBrandKeys(store)).toBe(true);
  });
});

describe('checkpoint', () => {
  it('orders by generation first, so a reload can move the as-of time back', () => {
    const older = encodeCheckpoint({ generation: 1, asOfSeconds: 1_793_514_332 });
    const reloaded = encodeCheckpoint({ generation: 2, asOfSeconds: 1_793_500_000 });
    expect(older).toBe('000001:001793514332');
    expect(reloaded > older).toBe(true);
    expect(decodeCheckpoint(reloaded)).toEqual({ generation: 2, asOfSeconds: 1_793_500_000 });
  });

  it('rejects a value this module did not write', () => {
    expect(() => decodeCheckpoint('2026-11-01T00:00:00Z')).toThrow('not <generation>:<epoch>');
  });

  it('gives mirrorAsOf the ISO time of its as-of half, or nothing before a load', async () => {
    expect(await mirrorAsOf(store)).toBeUndefined();
    await store.writeState({
      status: 'complete',
      checkpoint: encodeCheckpoint({ generation: 3, asOfSeconds: 1_793_514_332 }),
    });
    expect(await mirrorAsOf(store)).toBe('2026-11-01T06:25:32.000Z');
  });
});

describe('readMirrorReport', () => {
  it('reports rows, readiness, the as-of time, the last sync, and the bytes on disk', async () => {
    await store.applyBatch([row('A', [1]), row('B', [])], []);
    await store.writeState({
      status: 'complete',
      completedAt: '2026-11-01T07:00:00.000Z',
      total: 2,
      checkpoint: encodeCheckpoint({ generation: 1, asOfSeconds: 1_793_514_332 }),
    });
    const report = await readMirrorReport(store, path);
    expect(report).toMatchObject({
      status: 'complete',
      ready: true,
      products: 2,
      lastSyncAt: '2026-11-01T07:00:00.000Z',
      asOf: '2026-11-01T06:25:32.000Z',
    });
    expect(report.storeBytes).toBeGreaterThan(0);
    expect(report.lock).toBeUndefined();
    expect(report.load).toBeUndefined();
  });
});

describe('mirror:verify', () => {
  async function verify(): Promise<{ code: number | null; stderr: string; stdout: string }> {
    const bun = process.versions.bun ? process.execPath : 'bun';
    const child = spawn(bun, ['run', 'scripts/mirror-status.ts', '--verify'], {
      env: { ...process.env, OFF_MIRROR_PATH: path },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const [code] = (await once(child, 'close')) as [number | null];
    return { code, stdout, stderr };
  }

  it('fails on a completed store that holds no products', { timeout: 60_000 }, async () => {
    await store.writeState({
      status: 'complete',
      completedAt: '2026-11-01T07:00:00.000Z',
      total: 0,
    });

    const result = await verify();

    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/^ready {10}no$/m);
    expect(result.stdout).toMatch(/^integrity {6}ok$/m);
    expect(result.stderr).toContain(
      'Not ready: the last sync completed but the store holds no products.',
    );
  });

  it('passes once that store holds a product', { timeout: 60_000 }, async () => {
    await store.applyBatch([row('A', [])], []);
    await store.writeState({
      status: 'complete',
      completedAt: '2026-11-01T07:00:00.000Z',
      total: 1,
    });

    const result = await verify();

    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^ready {10}yes$/m);
    expect(result.stdout).toMatch(/^integrity {6}ok$/m);
  });

  it('prints the last full load with the export lines it skipped', {
    timeout: 60_000,
  }, async () => {
    await store.applyBatch([row('A', [])], []);
    await store.writeState({ status: 'complete', completedAt: '2026-11-01T07:00:00.000Z' });
    writeMirrorLoad(await store.raw(), {
      generation: 3,
      loadedAt: '2026-11-01T06:00:00.000Z',
      recordVersion: 1,
      etag: '"e3"',
      skippedLines: 2,
    });

    const result = await verify();

    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(
      /^last full load 2026-11-01T06:00:00\.000Z \(generation 3, record version 1, 2 export lines skipped\)$/m,
    );
  });
});

describe('getMirrorStore', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('builds nothing when OFF_MIRROR_PATH is unset', async () => {
    vi.stubEnv('OFF_MIRROR_PATH', undefined);
    vi.resetModules();
    const { getMirrorStore } = await import('@/services/mirror/mirror-store.js');
    expect(getMirrorStore()).toBeUndefined();
  });

  it('builds nothing and creates no file or directory while OFF_MIRROR_PATH names no file', async () => {
    const volume = join(dir, 'unmounted');
    const served = join(volume, 'served.sqlite');
    vi.stubEnv('OFF_MIRROR_PATH', served);
    vi.resetModules();
    const { getMirrorStore } = await import('@/services/mirror/mirror-store.js');

    expect(getMirrorStore()).toBeUndefined();
    expect(getMirrorStore()).toBeUndefined();
    expect(existsSync(volume)).toBe(false);
  });

  it('builds one lazy store once the file exists, as mirror:init leaves it, and keeps it', async () => {
    const served = join(dir, 'served.sqlite');
    vi.stubEnv('OFF_MIRROR_PATH', served);
    vi.resetModules();
    const {
      closeMirrorStore,
      getMirrorStore,
      isMirrorReady: ready,
    } = await import('@/services/mirror/mirror-store.js');
    expect(getMirrorStore()).toBeUndefined();
    const built = openMirrorStore(served);
    await built.raw();
    await built.close();

    const first = getMirrorStore();
    expect(first).toBeDefined();
    expect(getMirrorStore()).toBe(first);
    expect(await ready(first as MirrorStore)).toBe(false);
    await closeMirrorStore();
    expect(getMirrorStore()).not.toBe(first);
    await closeMirrorStore();
  });

  const busyTimeout = (handle: SqliteHandle) =>
    handle.prepare<{ timeout: number }>('PRAGMA busy_timeout').get()?.timeout;

  it("opens a sync's store to wait out another connection's lock for the framework's 5 s", async () => {
    expect(busyTimeout(await store.raw())).toBe(5_000);
  });

  it('opens a store at its schema version while a sync holds the write lock, writing nothing', async () => {
    const writer = await store.raw();
    vi.stubEnv('OFF_MIRROR_PATH', path);
    vi.resetModules();
    const {
      closeMirrorStore,
      getMirrorStore,
      isMirrorReady: ready,
    } = await import('@/services/mirror/mirror-store.js');

    writer.exec('BEGIN IMMEDIATE');
    try {
      await expect(ready(getMirrorStore() as MirrorStore)).resolves.toBe(false);
    } finally {
      writer.exec('ROLLBACK');
    }
    await closeMirrorStore();
  });

  it('waits at most 250 ms on a sync write lock its open must write past, retrying the open on the next call', async () => {
    const writer = await store.raw();
    vi.stubEnv('OFF_MIRROR_PATH', path);
    vi.resetModules();
    const {
      closeMirrorStore,
      getMirrorStore,
      isMirrorReady: ready,
      SERVING_BUSY_TIMEOUT_MS,
    } = await import('@/services/mirror/mirror-store.js');

    expect(SERVING_BUSY_TIMEOUT_MS).toBe(250);
    expect(busyTimeout(await (getMirrorStore() as MirrorStore).raw())).toBe(250);
    await closeMirrorStore();

    // A store built before migration 2, whose open must migrate it, meets a sync's page
    // transaction, held: the serving open gives up on it rather than waiting it out.
    for (const sql of PRE_MIGRATION_2_SQL) writer.exec(sql);
    writer.exec('BEGIN IMMEDIATE');
    const serving = getMirrorStore() as MirrorStore;
    try {
      await expect(ready(serving)).rejects.toMatchObject({
        code: JsonRpcErrorCode.DatabaseError,
        message: 'Failed to initialize mirror store "store.sqlite".',
      });
    } finally {
      writer.exec('ROLLBACK');
    }
    expect(getMirrorStore()).toBe(serving);
    await expect(ready(serving)).resolves.toBe(false);
    expect(
      (await serving.raw())
        .prepare<{ version: number }>('SELECT version FROM schema_version')
        .get(),
    ).toEqual({ version: 4 });
    await closeMirrorStore();
  });

  it('builds nothing and creates no file or directory once its file disappears after an open gave up', async () => {
    const volume = join(dir, 'volume');
    const served = join(volume, 'served.sqlite');
    const built = openMirrorStore(served);
    const writer = await built.raw();
    vi.stubEnv('OFF_MIRROR_PATH', served);
    vi.resetModules();
    const {
      closeMirrorStore,
      getMirrorStore,
      isMirrorReady: ready,
    } = await import('@/services/mirror/mirror-store.js');

    // The first serving open, which must migrate a store built before migration 2, gives up on a
    // sync's held write lock, so the store never opens.
    for (const sql of PRE_MIGRATION_2_SQL) writer.exec(sql);
    writer.exec('BEGIN IMMEDIATE');
    const serving = getMirrorStore() as MirrorStore;
    try {
      await expect(ready(serving)).rejects.toMatchObject({ code: JsonRpcErrorCode.DatabaseError });
    } finally {
      writer.exec('ROLLBACK');
    }
    await built.close();
    // The volume goes away, as an unmount or an operator's rm leaves it.
    await rm(volume, { recursive: true, force: true });

    expect(getMirrorStore()).toBeUndefined();
    expect(getMirrorStore()).toBeUndefined();
    expect(existsSync(volume)).toBe(false);
    await closeMirrorStore();
  });
});

describe('the names index and product_search (#97)', () => {
  const nutrients = (sugars: number | null) =>
    Object.fromEntries(
      NUTRIENT_COLUMNS.map((column) => [column, column === 'sugars_100g' ? sugars : null]),
    );
  const named = (code: string, names: string | null, sugars: number | null = null) =>
    row(code, [], { name_terms: searchNames({ product_name: names }), ...nutrients(sugars) });

  async function ftsDataBytes(handle: SqliteHandle): Promise<number> {
    return (
      handle
        .prepare<{ bytes: number }>(
          'SELECT COALESCE(SUM(length(block)), 0) AS bytes FROM products_fts_v6_data',
        )
        .get()?.bytes ?? 0
    );
  }
  const integrity = (handle: SqliteHandle) =>
    handle.exec("INSERT INTO products_fts_v6(products_fts_v6, rank) VALUES ('integrity-check', 1)");
  const matches = (handle: SqliteHandle, match: string) =>
    handle
      .prepare<{ code: string }>(
        'SELECT s.code FROM products_fts_v6 f JOIN product_search s ON s.rid = f.rowid WHERE products_fts_v6 MATCH ? ORDER BY s.code',
      )
      .all(compileNameMatch(mirrorTextMatch(match)!))
      .map(({ code }) => code);

  it('upgrades a populated store built before migration 3 with DDL alone, then fills both from the reload', async () => {
    store = legacyStore(path, 2);
    await store.applyBatch([row('A', []), row('B', [])], []);
    await store.close();

    store = openMirrorStore(path);
    const handle = await store.raw();
    expect(handle.prepare('SELECT version FROM schema_version').get()).toEqual({ version: 4 });
    // Nothing indexed and no product_search row until the reload rewrites each row.
    expect(matches(handle, 'oat')).toEqual([]);
    expect(handle.prepare('SELECT COUNT(*) AS n FROM product_search').get()).toEqual({ n: 0 });
    // B's rewrite carries no name and no nutrient: it still gains its product_search row.
    await store.applyBatch([named('A', 'Oat milk\nAvoine', 3.6), named('B', null)], []);
    integrity(handle);
    expect(matches(handle, '"oats"')).toEqual(['A']);
    expect(
      handle.prepare('SELECT code, sugars_100g FROM product_search ORDER BY code').all(),
    ).toEqual([
      { code: 'A', sugars_100g: 3.6 },
      { code: 'B', sugars_100g: null },
    ]);
  });

  it('migrates populated v5 names without reading them as new terms or deleting absent postings', async () => {
    store = legacyStore(path, 3);
    await store.applyBatch(
      [
        row('A', [], { names: 'Carrots', record_version: 5 }),
        row('B', [], { names: 'Butter', record_version: 5 }),
      ],
      [],
    );
    const old = await store.raw();
    const load = { generation: 1, loadedAt: '2026-11-08T00:00:00.000Z', skippedLines: 0 };
    writeMirrorLoad(old, { ...load, recordVersion: 5 });
    await store.close();
    store = openMirrorStore(path);
    const handle = await store.raw();
    expect(handle.prepare('SELECT names,name_terms FROM products ORDER BY code').all()).toEqual([
      { names: 'Carrots', name_terms: null },
      { names: 'Butter', name_terms: null },
    ]);
    expect(
      handle
        .prepare("SELECT count(*) AS n FROM products_fts WHERE products_fts MATCH 'carrots'")
        .get(),
    ).toEqual({ n: 1 });
    expect(matches(handle, 'carrots')).toEqual([]);
    expect(await indexesNamesAndOrigins(store)).toBe(false);
    expect(await indexesTextSearch(store)).toBe(true);
    integrity(handle);
    await store.applyBatch(
      [
        row('A', [], {
          record_version: 6,
          names: null,
          name_terms: searchNames({ product_name_fr: 'Carrots' }),
        }),
      ],
      ['B'],
    );
    integrity(handle);
    expect(matches(handle, 'carote')).toEqual(['A']);
    expect(
      handle
        .prepare(
          "SELECT count(*) AS n FROM products_fts WHERE products_fts MATCH 'carrots OR butter'",
        )
        .get(),
    ).toEqual({ n: 0 });
    expect(await indexesNamesAndOrigins(store)).toBe(false);
    writeMirrorLoad(handle, { ...load, recordVersion: 6 });
    expect(await indexesNamesAndOrigins(store)).toBe(true);
  });

  it('leaves the index bytes unchanged on an unchanged rewrite, follows a changed name, and drops a deleted product', async () => {
    const handle = await store.raw();
    await store.applyBatch(
      Array.from({ length: 50 }, (_, i) => named(`P${i}`, `Chocolate bar ${i}\nCookies`, i / 10)),
      [],
    );
    const before = await ftsDataBytes(handle);
    await store.applyBatch(
      Array.from({ length: 50 }, (_, i) => named(`P${i}`, `Chocolate bar ${i}\nCookies`, i / 10)),
      [],
    );
    expect(await ftsDataBytes(handle)).toBe(before);
    await store.applyBatch([named('P1', 'Peanut butter', 0.1), named('P2', null, 9)], ['P3']);
    integrity(handle);
    expect(matches(handle, '"cookie"')).toHaveLength(47);
    expect(matches(handle, '"peanut" AND "butter"')).toEqual(['P1']);
    expect(
      handle.prepare("SELECT sugars_100g FROM product_search WHERE code = 'P2'").get(),
    ).toEqual({ sugars_100g: 9 });
    expect(handle.prepare("SELECT 1 FROM product_search WHERE code = 'P3'").get()).toBeFalsy();
  });

  it('builds the nine partial nutrient indexes once each, which answer a bound without a scan', async () => {
    const handle = await store.raw();
    const names = NUTRIENT_COLUMNS.map(nutrientIndexName);
    expect(await ensureNutrientIndexes(handle)).toEqual(names);
    expect(await ensureNutrientIndexes(handle)).toEqual([]);
    expect(
      queryPlan(
        handle,
        'SELECT COUNT(*) FROM product_search d INDEXED BY product_search_sugars_100g WHERE d.sugars_100g > ?',
        [3.5],
      ),
    ).toEqual(['SEARCH d USING COVERING INDEX product_search_sugars_100g (sugars_100g>?)']);
  });

  it('serves nutrients and states only once a full load at record version 5 or later has completed', async () => {
    expect(await indexesNamesAndOrigins(store)).toBe(false);
    expect(await indexesTextSearch(store)).toBe(false);
    const handle = await store.raw();
    const load = { generation: 1, loadedAt: '2026-11-30T00:00:00.000Z', skippedLines: 0 };
    writeMirrorLoad(handle, { ...load, recordVersion: 4 });
    expect(await indexesTextSearch(store)).toBe(false);
    writeMirrorLoad(handle, { ...load, recordVersion: 5 });
    expect(await indexesTextSearch(store)).toBe(true);
    writeMirrorLoad(handle, { ...load, recordVersion: 6 });
    expect(await indexesTextSearch(store)).toBe(true);
  });
});
