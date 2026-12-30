/**
 * @fileoverview Tests for the mirror's read queries against a real store built through the write
 * path: export lines (the live fixtures under `tests/fixtures/mirror/` and synthetic ones) through
 * the record builder, `TagIds`, and the store's batch upsert. Covers barcode lookup (hit, miss,
 * leading zeros, duplicates) and tag-only search: ANDed includes, any-of lists (driving, sought, and
 * excluded, on both page cuts), exclusions as absence, unknown values, brand keys and the stored
 * NOVA form, every sort key with nulls and ties, and paging to and past the last page with the
 * exact total; and which tags are held.
 * @module tests/services/mirror/mirror-queries.test
 */

import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MirrorStore, SqliteHandle } from '@cyanheads/mcp-ts-core/mirror';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TagIds } from '@/services/mirror/mirror-ingester.js';
import {
  getByCodes,
  heldTags,
  type MirrorTagFilter,
  type MirrorTagSearch,
  searchByTags,
} from '@/services/mirror/mirror-queries.js';
import {
  ensureNutrientIndexes,
  ensureSortIndexes,
  openMirrorStore,
  SORT_KEYS_INDEX,
  sortIndexName,
} from '@/services/mirror/mirror-store.js';
import { type MirrorTextMatch, mirrorTextMatch } from '@/services/mirror/mirror-text-query.js';
import { buildMirrorRecord } from '@/services/mirror/record-builder.js';
import { type NutrientFilter, SEARCH_SORTS } from '@/services/openfoodfacts/types.js';
import { partialSortIndexes } from '../../fixtures/mirror/partial-sort-indexes.js';

type Line = Record<string, unknown>;

/** The FTS5 match `query` reads as; throws for a query the mirror does not serve. */
function textMatch(query: string): MirrorTextMatch {
  const match = mirrorTextMatch(query);
  if (match === undefined) throw new Error(`${query} is not served`);
  return match;
}

const FIXTURE_DIR = new URL('../../fixtures/mirror/', import.meta.url);

/** The export line of every live fixture. */
const FIXTURE_LINES: Line[] = readdirSync(FIXTURE_DIR)
  .filter((file) => file.endsWith('.json'))
  .map(
    (file) => (JSON.parse(readFileSync(new URL(file, FIXTURE_DIR), 'utf8')) as { line: Line }).line,
  );

const fixtureLine = (code: string): Line => {
  const line = FIXTURE_LINES.find((candidate) => candidate.code === code);
  if (!line) throw new Error(`No fixture line for ${code}`);
  return line;
};

let dir: string;
let store: MirrorStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'off-mirror-queries-'));
  store = openMirrorStore(join(dir, 'store.sqlite'));
});

afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

/**
 * Writes export lines the way a sync page does: builder, tag ids, one batch upsert, each row stamped
 * with `recordVersion` as the record version that built it.
 */
async function write(lines: Line[], recordVersion = 1): Promise<void> {
  const handle = await store.raw();
  const records = lines.map((line) => {
    const record = buildMirrorRecord(line);
    if (!record) throw new Error(`Line ${String(line.code)} is not servable`);
    return record;
  });
  const ids = new TagIds().resolve(handle, new Set(records.flatMap((record) => record.tags)));
  await store.applyBatch(
    records.map((record) => ({
      code: record.code,
      popularity_key: record.popularityKey,
      unique_scans_n: record.uniqueScansN,
      nutriscore_score_opposite: record.nutriscoreScoreOpposite,
      ecoscore_score_fr: record.ecoscoreScoreFr,
      created_t: record.createdT,
      last_modified_t: record.lastModifiedT,
      generation: 1,
      record_version: recordVersion,
      tag_ids: JSON.stringify(
        [...new Set(record.tags.map((key) => ids.get(key) as number))].sort((a, b) => a - b),
      ),
      doc: JSON.stringify(record.doc),
      name_terms: record.names,
      ...record.nutrients,
    })),
    [],
  );
}

/** A synthetic schema 1004 export line; a sort key left out is one the record lacks. */
function line(code: string, fields: Line = {}): Line {
  return { code, schema_version: 1004, lc: 'en', product_name: `Product ${code}`, ...fields };
}

/** The join only the statement cutting a tag search page runs: its page's rows to their documents. */
const PAGE_JOIN = 'JOIN products p ON p.rowid = page.rid';

/** A reader whose handle records every statement prepared through it. */
async function recordingReader(): Promise<{
  reader: { raw: () => Promise<SqliteHandle> };
  statements: string[];
}> {
  const handle = await store.raw();
  const statements: string[] = [];
  const recording: SqliteHandle = {
    ...handle,
    prepare: <TRow>(sql: string) => {
      statements.push(sql);
      return handle.prepare<TRow>(sql);
    },
  };
  return { reader: { raw: async () => recording }, statements };
}

async function search(
  include: MirrorTagFilter[],
  options: Partial<Omit<MirrorTagSearch, 'include'>> = {},
): Promise<{ codes: string[]; total: number }> {
  const page = await searchByTags(store, {
    include,
    exclude: [],
    page: 1,
    pageSize: 50,
    ...options,
  });
  return { codes: page.docs.map((doc) => doc.code as string), total: page.total };
}

describe('searching by name language', () => {
  it('keeps apostrophes, decimals and other joiners inside a token except for actual elisions', async () => {
    await write(
      [
        line('30000007', {
          product_name: "Chicken'N Rib Seasoning",
          product_name_en: "Chicken'N Rib Seasoning",
        }),
        line('30000008', {
          product_name: 'Chicken',
          product_name_fr: 'L’orange',
          generic_name_it: "dell'arachide",
        }),
        line('30000009', { product_name: 'Lait 1,5% choco.latte milk_bar' }),
        line('30000010', { product_name: 'Lait 1 5 choco latte milk bar' }),
      ],
      6,
    );
    for (const [query, code] of [
      ['chicken', '30000008'],
      ["chicken'n", '30000007'],
      ['orange arachidi', '30000008'],
      ['dell’arachidi', '30000008'],
      ['1,5', '30000009'],
      ['choco.latte', '30000009'],
      ['milk_bar', '30000009'],
      ['1 5', '30000010'],
      ['milk', '30000010'],
    ] as const) {
      expect({ query, ...(await search([], { text: textMatch(query) })) }).toEqual({
        query,
        codes: [code],
        total: 1,
      });
    }
  });

  it('requires a joined phrase within one name but accepts separate words across fields', async () => {
    await write([
      line('30000001', { product_name: 'Choco.latte', generic_name_fr: 'Avoine' }),
      line('30000002', { product_name: 'Choco bio latte', generic_name_fr: 'Avoine' }),
    ]);
    await expect(search([], { text: textMatch('choco.latte avoine') })).resolves.toEqual({
      codes: ['30000001'],
      total: 1,
    });
  });

  it('analyzes both name families in their own languages even for identical translations', async () => {
    await write(
      [
        line('30000001', {
          product_name_en: 'Carrots',
          product_name_fr: 'Carrots',
          generic_name_it: 'Arachidi',
        }),
        line('30000002', { generic_name_fr: 'Carottes', product_name_it: 'Arachidi' }),
        line('30000003', { product_name_en: 'Carrots', generic_name_en: 'Arachidi' }),
        line('30000004', { product_name: 'Rojo', product_name_es: 'Rojo' }),
        line('30000005', { product_name_pt: 'Rojões' }),
        line('30000006', { product_name_fr: 'Carottes' }),
      ],
      6,
    );
    await expect(search([], { text: textMatch('carote') })).resolves.toEqual({
      codes: ['30000001', '30000002', '30000006'],
      total: 3,
    });
    for (const [page, codes] of [
      [1, ['30000001']],
      [2, ['30000002']],
      [3, []],
    ] as const) {
      await expect(
        search([], { text: textMatch("carote d'arachide"), pageSize: 1, page }),
      ).resolves.toEqual({ codes, total: 2 });
    }
    await expect(search([], { text: textMatch('Rojões') })).resolves.toEqual({
      codes: ['30000005'],
      total: 1,
    });
  });
});

describe('getByCodes', () => {
  beforeEach(async () => {
    await write([
      fixtureLine('0030000010402'),
      fixtureLine('01723380'),
      fixtureLine('3175681026650'),
    ]);
  });

  it('returns the stored document of a barcode the store holds, with its row’s dates', async () => {
    const record = buildMirrorRecord(fixtureLine('3175681026650'));
    const docs = await getByCodes(store, ['3175681026650']);
    expect([...docs.keys()]).toEqual(['3175681026650']);
    expect(docs.get('3175681026650')).toEqual({
      ...record?.doc,
      created_t: record?.createdT,
      last_modified_t: record?.lastModifiedT,
    });
    expect(record?.createdT).toEqual(expect.any(Number));
    expect(record?.lastModifiedT).toEqual(expect.any(Number));
  });

  it('reads all rows during a mixed-version reload', async () => {
    await write([fixtureLine('0030000010402')], 2);

    const docs = await getByCodes(store, ['0030000010402', '3175681026650', '01723380']);

    expect([...docs.values()].map((doc) => doc.code)).toEqual([
      '0030000010402',
      '3175681026650',
      '01723380',
    ]);
  });

  it('has no entry for a barcode the store lacks, beside a hit', async () => {
    const docs = await getByCodes(store, ['4006381333931', '3175681026650']);
    expect(docs.has('4006381333931')).toBe(false);
    expect([...docs.keys()]).toEqual(['3175681026650']);
  });

  it('finds a code given with fewer or more leading zeros than the store keeps, keyed as given', async () => {
    const docs = await getByCodes(store, ['030000010402', '30000010402', '0000001723380']);
    expect([...docs.keys()]).toEqual(['030000010402', '30000010402', '0000001723380']);
    expect(docs.get('030000010402')?.code).toBe('0030000010402');
    expect(docs.get('30000010402')?.code).toBe('0030000010402');
    // A 13-digit code starting 00000 is the EAN-8 it pads.
    expect(docs.get('0000001723380')?.code).toBe('01723380');
  });

  it('finds an ordinary padded code one digit short of a GS1 candidate (#128)', async () => {
    await write([{ code: '13017620422000' }]);
    const docs = await getByCodes(store, ['013017620422000']);
    expect(docs.get('013017620422000')?.code).toBe('13017620422000');
  });

  it('defers GS1 candidates to live lookup despite a colliding stored code (#128)', async () => {
    await write([{ code: '103017620422003' }, { code: '10301762042200310' }]);
    const docs = await getByCodes(store, [
      '0103017620422003',
      '103017620422003',
      '010301762042200310',
      '0010301762042200310',
    ]);
    expect([...docs.keys()]).toEqual(['103017620422003', '0010301762042200310']);
  });

  it('accepts duplicate inputs, a miss among them', async () => {
    const docs = await getByCodes(store, [
      '01723380',
      '01723380',
      '9999999999994',
      '9999999999994',
    ]);
    expect([...docs.keys()]).toEqual(['01723380']);
    expect(docs.get('01723380')?.code).toBe('01723380');
  });

  it('returns an empty map for no barcodes', async () => {
    expect((await getByCodes(store, [])).size).toBe(0);
  });
});

describe('searchByTags filters', () => {
  beforeEach(async () => {
    await write([
      line('4000000000001', {
        popularity_key: 60,
        countries_tags: ['en:filterland'],
        labels_tags: ['en:organic', 'en:fair-trade'],
        allergens_tags: ['en:milk'],
      }),
      line('4000000000002', {
        popularity_key: 50,
        countries_tags: ['en:filterland'],
        labels_tags: ['en:organic'],
      }),
      line('4000000000003', {
        popularity_key: 40,
        countries_tags: ['en:filterland'],
        labels_tags: ['en:fair-trade', 'en:organic', 'en:vegan'],
        allergens_tags: ['en:nuts'],
      }),
      line('4000000000004', {
        popularity_key: 30,
        countries_tags: ['en:filterland', 'en:elsewhere'],
        labels_tags: ['en:vegan'],
        traces_tags: ['en:milk'],
      }),
      line('4000000000005', {
        popularity_key: 20,
        countries_tags: ['en:filterland', 'en:elsewhere'],
        labels_tags: ['en:organic'],
        allergens_tags: ['en:milk', 'en:nuts'],
      }),
    ]);
  });

  it('ANDs two labels', async () => {
    expect(
      await search([
        { facet: 'labels', value: 'en:fair-trade' },
        { facet: 'labels', value: 'en:vegan' },
      ]),
    ).toEqual({ codes: ['4000000000003'], total: 1 });
    expect(
      await search([
        { facet: 'labels', value: 'en:organic' },
        { facet: 'labels', value: 'en:fair-trade' },
      ]),
    ).toEqual({ codes: ['4000000000001', '4000000000003'], total: 2 });
  });

  it('ANDs includes across facets, whichever is listed first', async () => {
    const organic: MirrorTagFilter = { facet: 'labels', value: 'en:organic' };
    const elsewhere: MirrorTagFilter = { facet: 'countries', value: 'en:elsewhere' };
    const expected = { codes: ['4000000000005'], total: 1 };
    expect(await search([organic, elsewhere])).toEqual(expected);
    expect(await search([elsewhere, organic])).toEqual(expected);
  });

  it('answers a total of 0 for stored includes no product carries together', async () => {
    expect(
      await search([
        { facet: 'labels', value: 'en:fair-trade' },
        { facet: 'countries', value: 'en:elsewhere' },
      ]),
    ).toEqual({ codes: [], total: 0 });
  });

  it('treats an exclusion as the tag being absent from that facet', async () => {
    expect(
      await search([{ facet: 'labels', value: 'en:organic' }], {
        exclude: [{ facet: 'allergens', value: 'en:milk' }],
      }),
    ).toEqual({ codes: ['4000000000002', '4000000000003'], total: 2 });
    // 4000000000004 lists milk as a trace, not an allergen, so only the trace exclusion drops it.
    expect(
      await search([{ facet: 'countries', value: 'en:filterland' }], {
        exclude: [
          { facet: 'allergens', value: 'en:milk' },
          { facet: 'allergens', value: 'en:nuts' },
        ],
      }),
    ).toEqual({ codes: ['4000000000002', '4000000000004'], total: 2 });
    expect(
      await search([{ facet: 'countries', value: 'en:filterland' }], {
        exclude: [{ facet: 'traces', value: 'en:milk' }],
      }),
    ).toEqual({
      codes: ['4000000000001', '4000000000002', '4000000000003', '4000000000005'],
      total: 4,
    });
  });

  it('serves exclusions alone over every stored product', async () => {
    expect(await search([], { exclude: [{ facet: 'allergens', value: 'en:milk' }] })).toEqual({
      codes: ['4000000000002', '4000000000003', '4000000000004'],
      total: 3,
    });
  });

  it('answers an include no stored product carries with a total of 0, reading no posting', async () => {
    const { reader, statements } = await recordingReader();
    const page = await searchByTags(reader, {
      include: [
        { facet: 'labels', value: 'en:organic' },
        { facet: 'labels', value: 'en:not-a-label-anyone-uses' },
      ],
      exclude: [{ facet: 'allergens', value: 'en:milk' }],
      page: 1,
      pageSize: 50,
    });
    expect(page).toEqual({ total: 0, docs: [] });
    expect(statements.filter((sql) => sql.includes('product_tags'))).toEqual([]);

    // The same reader reads postings once every include is stored.
    await searchByTags(reader, {
      include: [{ facet: 'labels', value: 'en:organic' }],
      exclude: [],
      page: 1,
      pageSize: 50,
    });
    expect(statements.some((sql) => sql.includes('product_tags'))).toBe(true);
  });

  it('drops an exclusion no stored product carries', async () => {
    expect(
      await search([{ facet: 'labels', value: 'en:organic' }], {
        exclude: [{ facet: 'allergens', value: 'en:not-an-allergen-anyone-declares' }],
      }),
    ).toEqual({
      codes: ['4000000000001', '4000000000002', '4000000000003', '4000000000005'],
      total: 4,
    });
  });

  it('pages a search with several includes and an exclusion, to and past its last page', async () => {
    const include: MirrorTagFilter[] = [
      { facet: 'countries', value: 'en:filterland' },
      { facet: 'labels', value: 'en:organic' },
    ];
    const exclude: MirrorTagFilter[] = [{ facet: 'allergens', value: 'en:nuts' }];
    const pages = await Promise.all(
      [1, 2, 3].map((page) => search(include, { exclude, page, pageSize: 1 })),
    );
    expect(pages).toEqual([
      { codes: ['4000000000001'], total: 2 },
      { codes: ['4000000000002'], total: 2 },
      { codes: [], total: 2 },
    ]);
  });
});

describe('searchByTags any-of lists', () => {
  const grade = (value: string | readonly string[]): MirrorTagFilter => ({
    facet: 'nutrition_grades',
    value,
  });
  const gradeland: MirrorTagFilter = { facet: 'countries', value: 'en:gradeland' };

  beforeEach(async () => {
    await write([
      line('6000000000001', {
        popularity_key: 60,
        countries_tags: ['en:gradeland'],
        nutrition_grades_tags: ['a'],
      }),
      line('6000000000002', {
        popularity_key: 50,
        countries_tags: ['en:gradeland'],
        nutrition_grades_tags: ['b'],
      }),
      line('6000000000003', {
        popularity_key: 40,
        countries_tags: ['en:gradeland'],
        nutrition_grades_tags: ['c'],
      }),
      // Two grades on one product: the store indexes what the export holds.
      line('6000000000004', {
        popularity_key: 30,
        countries_tags: ['en:gradeland'],
        nutrition_grades_tags: ['a', 'b'],
      }),
      line('6000000000005', { popularity_key: 20, nutrition_grades_tags: ['e'] }),
      line('6000000000006', { popularity_key: 10, countries_tags: ['en:gradeland'] }),
    ]);
  });

  it('matches a product carrying any value of a list, one carrying two of them once', async () => {
    expect(await search([grade(['a', 'b'])])).toEqual({
      codes: ['6000000000001', '6000000000002', '6000000000004'],
      total: 3,
    });
  });

  it('totals a list of values no product shares as their single totals summed', async () => {
    const b = await search([grade('b')]);
    const c = await search([grade('c')]);
    const either = await search([grade(['b', 'c'])]);
    expect(either).toEqual({
      codes: ['6000000000002', '6000000000003', '6000000000004'],
      total: 3,
    });
    expect(either.total).toBe(b.total + c.total);
  });

  it.each([
    ['a one-value list', ['a']],
    ['a list repeating one value', ['a', 'a']],
  ])('serves %s exactly as that value, through the same statements', async (_label, value) => {
    const scalar = await recordingReader();
    const listed = await recordingReader();
    const run = (reader: { raw: () => Promise<SqliteHandle> }, filter: MirrorTagFilter) =>
      searchByTags(reader, {
        include: [filter, gradeland],
        exclude: [],
        page: 1,
        pageSize: 50,
      });
    const expected = await run(scalar.reader, grade('a'));
    const page = await run(listed.reader, grade(value));
    expect(page.docs.map((doc) => doc.code)).toEqual(['6000000000001', '6000000000004']);
    expect(page).toEqual(expected);
    expect(listed.statements).toEqual(scalar.statements);
  });

  it('treats an empty list as no filter, as an include or an exclusion', async () => {
    const everyGradeland = {
      codes: ['6000000000001', '6000000000002', '6000000000003', '6000000000004', '6000000000006'],
      total: 5,
    };
    expect(await search([grade([]), gradeland])).toEqual(everyGradeland);
    expect(await search([gradeland], { exclude: [grade([])] })).toEqual(everyGradeland);
    expect(await search([grade([])])).toEqual(await search([]));
    expect((await search([grade([])])).total).toBe(6);
  });

  it('takes from an include list the values an exclusion on its facet names', async () => {
    expect(await search([grade(['a', 'b'])], { exclude: [grade('b')] })).toEqual({
      codes: ['6000000000001'],
      total: 1,
    });
  });

  it('excludes a product carrying any value of an exclusion list, as one exclusion per value', async () => {
    const listed = await recordingReader();
    const each = await recordingReader();
    const run = (reader: { raw: () => Promise<SqliteHandle> }, exclude: MirrorTagFilter[]) =>
      searchByTags(reader, { include: [gradeland], exclude, page: 1, pageSize: 50 });
    const page = await run(listed.reader, [grade(['a', 'b'])]);
    expect(page.docs.map((doc) => doc.code)).toEqual(['6000000000003', '6000000000006']);
    expect(page.total).toBe(2);
    expect(page).toEqual(await run(each.reader, [grade('a'), grade('b')]));
    expect(listed.statements).toEqual(each.statements);
  });

  it('drops the values of a list no product carries, and answers 0 for a list holding none', async () => {
    expect(await search([grade(['a', 'not-a-grade'])])).toEqual({
      codes: ['6000000000001', '6000000000004'],
      total: 2,
    });

    const { reader, statements } = await recordingReader();
    const page = await searchByTags(reader, {
      include: [grade(['not-a-grade', 'nor-this']), gradeland],
      exclude: [grade('c')],
      page: 1,
      pageSize: 50,
    });
    expect(page).toEqual({ total: 0, docs: [] });
    expect(statements.filter((sql) => sql.includes('product_tags'))).toEqual([]);
  });

  it('reads a list given twice, in either order, once', async () => {
    const once = await recordingReader();
    const twice = await recordingReader();
    const run = (reader: { raw: () => Promise<SqliteHandle> }, include: MirrorTagFilter[]) =>
      searchByTags(reader, { include, exclude: [], page: 1, pageSize: 50 });
    const page = await run(twice.reader, [grade(['a', 'b']), grade(['b', 'a'])]);
    expect(page.total).toBe(3);
    expect(page).toEqual(await run(once.reader, [grade(['a', 'b'])]));
    expect(twice.statements).toEqual(once.statements);
  });
});

describe('searchByTags on the live fixtures', () => {
  beforeEach(async () => {
    await write(FIXTURE_LINES);
  });

  it('finds a brand by its canonical slug under the stored xx: form', async () => {
    expect(await search([{ facet: 'brands', value: 'betty-crocker' }])).toEqual({
      // Both have popularity_key 1, so code breaks the tie.
      codes: ['0016000289994', '0016000490949'],
      total: 2,
    });
  });

  it.each(['Florida Crystals', 'florida-crystals', 'xx:FLORIDA CRYSTALS', 'en:Florida crystals'])(
    'finds a brand typed into a schema 1004 record by any spelling (#98): %j',
    async (given) => {
      expect(await search([{ facet: 'brands', value: given }])).toEqual({
        codes: ['0075779920002'],
        total: 1,
      });
    },
  );

  it('finds a brand stored prefixed on one record and bare on an older one under one key (#98)', async () => {
    const found = await search([{ facet: 'brands', value: 'de-nigris' }]);
    expect(found.total).toBe(2);
    expect([...found.codes].sort()).toEqual(['0008295661012', '0008295661098']);
  });

  it('finds NOVA group 4 by its digit, counting every product stored with it', async () => {
    const nova4 = FIXTURE_LINES.filter((fixture) =>
      (fixture.nova_groups_tags as string[] | undefined)?.includes(
        'en:4-ultra-processed-food-and-drink-products',
      ),
    ).map((fixture) => fixture.code as string);
    const found = await search([{ facet: 'nova_groups', value: '4' }]);
    expect(found.total).toBe(16);
    expect(nova4).toHaveLength(16);
    expect([...found.codes].sort()).toEqual([...nova4].sort());
    expect(found.codes[0]).toBe('7613035530799');
  });
});

describe('best-first score order', () => {
  it.each([
    ['nutriscore_score', ['4003', '4001', '4004', '4002', '4005']],
    ['ecoscore_score', ['4002', '4001', '4003', '4004', '4005']],
  ] as const)(
    'pages %s through ties and missing values with and without indexes',
    async (sortBy, expected) => {
      const tags = { countries_tags: ['en:france'] };
      await write([
        line('4005', tags),
        line('4004', { ...tags, nutriscore_score: 0, environmental_score_score: -2 }),
        line('4002', {
          ...tags,
          nutriscore_score: 3,
          environmental_score_score: 94,
          environmental_score_data: { scores: { world: 4, fr: 94 } },
        }),
        line('4003', { ...tags, nutriscore_score: -9, environmental_score_score: 80 }),
        line('4001', { ...tags, nutriscore_score: 0, environmental_score_score: 80 }),
      ]);
      for (const indexed of [false, true]) {
        if (indexed) await ensureSortIndexes(await store.raw());
        for (const include of [[], [{ facet: 'countries', value: 'en:france' }]] as const) {
          const pages = await Promise.all(
            [1, 2, 3, 4].map((page) => search([...include], { sortBy, page, pageSize: 2 })),
          );
          expect(pages.flatMap((page) => page.codes)).toEqual(expected);
          expect(pages.map((page) => page.total)).toEqual([5, 5, 5, 5]);
          expect(pages[3]?.codes).toEqual([]);
        }
      }
    },
  );
});

describe('searchByTags order and paging', () => {
  const sortland: MirrorTagFilter[] = [{ facet: 'countries', value: 'en:sortland' }];

  beforeEach(async () => {
    // Written out of code order; each key has a tie, and each key is missing from some product.
    await write([
      line('3000000000003', {
        countries_tags: ['en:sortland'],
        popularity_key: 50,
        created_t: 300,
        last_modified_t: 700,
      }),
      line('3000000000001', {
        countries_tags: ['en:sortland'],
        popularity_key: 50,
        unique_scans_n: 7,
        last_modified_t: 900,
      }),
      line('3000000000005', {
        countries_tags: ['en:sortland'],
        unique_scans_n: 7,
        created_t: 300,
        last_modified_t: 900,
      }),
      line('3000000000002', {
        countries_tags: ['en:sortland'],
        popularity_key: 90,
        unique_scans_n: 2,
        created_t: 100,
      }),
      line('3000000000004', {
        countries_tags: ['en:sortland'],
        popularity_key: 10,
        created_t: 300,
        last_modified_t: 700,
      }),
    ]);
  });

  it.each([
    [
      'popularity_key',
      ['3000000000002', '3000000000001', '3000000000003', '3000000000004', '3000000000005'],
    ],
    [
      'unique_scans_n',
      ['3000000000001', '3000000000005', '3000000000002', '3000000000003', '3000000000004'],
    ],
    [
      'created_t',
      ['3000000000003', '3000000000004', '3000000000005', '3000000000002', '3000000000001'],
    ],
    [
      'last_modified_t',
      ['3000000000001', '3000000000005', '3000000000003', '3000000000004', '3000000000002'],
    ],
  ] as const)(
    'sorts by %s descending, missing values last, code ascending on ties',
    async (sortBy, codes) => {
      expect(await search(sortland, { sortBy })).toEqual({ codes, total: 5 });
    },
  );

  it('defaults to popularity_key', async () => {
    expect((await search(sortland)).codes).toEqual([
      '3000000000002',
      '3000000000001',
      '3000000000003',
      '3000000000004',
      '3000000000005',
    ]);
  });

  it('serves the first, a middle, and the last page with the exact total, and an empty page past it', async () => {
    const pages = await Promise.all(
      [1, 2, 3, 4, 40].map((page) => search(sortland, { page, pageSize: 2 })),
    );
    expect(pages).toEqual([
      { codes: ['3000000000002', '3000000000001'], total: 5 },
      { codes: ['3000000000003', '3000000000004'], total: 5 },
      { codes: ['3000000000005'], total: 5 },
      { codes: [], total: 5 },
      { codes: [], total: 5 },
    ]);
  });

  it('pages a sort with ties and missing values without repeating or skipping a product', async () => {
    const pages = await Promise.all(
      [1, 2, 3].map((page) => search(sortland, { sortBy: 'created_t', page, pageSize: 2 })),
    );
    expect(pages.map((page) => page.codes)).toEqual([
      ['3000000000003', '3000000000004'],
      ['3000000000005', '3000000000002'],
      ['3000000000001'],
    ]);
  });

  it('returns each document as the builder projected it, with the date its row’s column holds', async () => {
    const page = await searchByTags(store, {
      include: sortland,
      exclude: [],
      page: 1,
      pageSize: 1,
    });
    expect(page.docs).toEqual([
      {
        ...buildMirrorRecord(
          line('3000000000002', {
            countries_tags: ['en:sortland'],
            popularity_key: 90,
            unique_scans_n: 2,
            created_t: 100,
          }),
        )?.doc,
        created_t: 100,
      },
    ]);
  });
});

describe('record dates from the row’s columns (#96)', () => {
  const ORGANIC = [{ facet: 'labels', value: 'en:organic' }] satisfies MirrorTagFilter[];

  beforeEach(async () => {
    await write([
      line('3000000000001', {
        labels_tags: ['en:organic'],
        popularity_key: 3,
        created_t: 1_415_566_933,
        last_modified_t: 1_689_265_890,
      }),
      line('3000000000002', {
        labels_tags: ['en:organic'],
        popularity_key: 2,
        created_t: 1_532_452_519,
      }),
      line('3000000000003', { labels_tags: ['en:organic'], popularity_key: 1 }),
    ]);
  });

  it('never stores a date in the doc, so the column is the only place a read can take one from', () => {
    const record = buildMirrorRecord(
      line('3000000000001', { created_t: 1_415_566_933, last_modified_t: 1_689_265_890 }),
    );
    expect(record).toMatchObject({ createdT: 1_415_566_933, lastModifiedT: 1_689_265_890 });
    expect(record?.doc).not.toHaveProperty('created_t');
    expect(record?.doc).not.toHaveProperty('last_modified_t');
  });

  it('gives a barcode lookup each date its row’s column holds, under the v2 field name', async () => {
    const docs = await getByCodes(store, ['3000000000001', '3000000000002', '3000000000003']);

    expect(docs.get('3000000000001')).toMatchObject({
      created_t: 1_415_566_933,
      last_modified_t: 1_689_265_890,
    });
    expect(docs.get('3000000000002')).toMatchObject({ created_t: 1_532_452_519 });
    // A null column is a date the record lacks: no key, never 0.
    expect(docs.get('3000000000002')).not.toHaveProperty('last_modified_t');
    expect(docs.get('3000000000003')).not.toHaveProperty('created_t');
    expect(docs.get('3000000000003')).not.toHaveProperty('last_modified_t');
  });

  it('dates a row of any record version alike', async () => {
    await write([line('3000000000002', { created_t: 1_532_452_519 })], 2);

    const docs = await getByCodes(store, ['3000000000001', '3000000000002']);

    expect(docs.get('3000000000001')).toMatchObject({
      created_t: 1_415_566_933,
      last_modified_t: 1_689_265_890,
    });
    expect(docs.get('3000000000002')).toMatchObject({ created_t: 1_532_452_519 });
  });

  it('gives every document on a tag search page its row’s dates, the cut from either end alike', async () => {
    const dates = (docs: Record<string, unknown>[]) =>
      docs.map((doc) => [doc.code, doc.created_t, doc.last_modified_t]);
    const first = await searchByTags(store, {
      include: ORGANIC,
      exclude: [],
      page: 1,
      pageSize: 2,
    });
    // The last page is cut from the end of the order.
    const last = await searchByTags(store, { include: ORGANIC, exclude: [], page: 3, pageSize: 1 });

    expect(dates(first.docs)).toEqual([
      ['3000000000001', 1_415_566_933, 1_689_265_890],
      ['3000000000002', 1_532_452_519, undefined],
    ]);
    expect(first.docs[1]).not.toHaveProperty('last_modified_t');
    expect(dates(last.docs)).toEqual([['3000000000003', undefined, undefined]]);
    expect(Object.keys(last.docs[0] ?? {})).not.toContain('created_t');
  });
});

describe('searchByTags cuts', () => {
  const SORT_KEYS = ['popularity_key', 'unique_scans_n', 'created_t', 'last_modified_t'] as const;
  type SortKey = (typeof SORT_KEYS)[number];

  // 240 products: `en:common` on two in three, `en:pair` on every other one, `en:few` on one in
  // eight (each also `en:pair`), `en:rare` on two, the allergen `en:x` on one in five. Every sort key
  // has ties and products lacking it.
  const lines: Line[] = Array.from({ length: 240 }, (_, i) =>
    line(`5${String(i).padStart(12, '0')}`, {
      labels_tags: [
        ...(i % 3 !== 0 ? ['en:common'] : []),
        ...(i % 2 === 0 ? ['en:pair'] : []),
        ...(i % 8 === 2 ? ['en:few'] : []),
        ...(i === 17 || i === 200 ? ['en:rare'] : []),
      ],
      ...(i % 5 === 0 && { allergens_tags: ['en:x'] }),
      ...(i % 11 !== 0 && { popularity_key: (i * 37) % 13 }),
      ...(i % 4 !== 0 && { unique_scans_n: (i * 7) % 5 }),
      created_t: 1_000 + (i % 9),
      ...(i % 6 !== 0 && { last_modified_t: 2_000 + ((i * 11) % 17) }),
    }),
  );
  const labeled = (label: string) => (l: Line) => (l.labels_tags as string[]).includes(label);
  const common: MirrorTagFilter = { facet: 'labels', value: 'en:common' };
  const pair: MirrorTagFilter = { facet: 'labels', value: 'en:pair' };
  const rare: MirrorTagFilter = { facet: 'labels', value: 'en:rare' };
  const few: MirrorTagFilter = { facet: 'labels', value: 'en:few' };
  const x: MirrorTagFilter = { facet: 'allergens', value: 'en:x' };
  const hasX = (l: Line) => l.allergens_tags !== undefined;
  /** An any-of list of labels, and the lines it selects. */
  const anyOf = (...labels: string[]): MirrorTagFilter => ({ facet: 'labels', value: labels });
  const labeledAny =
    (...labels: string[]) =>
    (l: Line) =>
      labels.some((label) => labeled(label)(l));

  /** The codes `keep` selects, in search order, computed from the lines alone. */
  function expected(keep: (l: Line) => boolean, sortBy: SortKey): string[] {
    const key = (l: Line) => l[sortBy] as number | undefined;
    return lines
      .filter(keep)
      .sort((a, b) => {
        const ka = key(a);
        const kb = key(b);
        if (ka !== kb) {
          if (ka === undefined) return 1;
          if (kb === undefined) return -1;
          return kb - ka;
        }
        return String(a.code) < String(b.code) ? -1 : 1;
      })
      .map((l) => String(l.code));
  }

  const cases: [string, MirrorTagFilter[], MirrorTagFilter[], (l: Line) => boolean][] = [
    ['a common include', [common], [], labeled('en:common')],
    [
      'two includes and an exclusion',
      [common, pair],
      [x],
      (l) => labeled('en:common')(l) && labeled('en:pair')(l) && !hasX(l),
    ],
    ['a rare include', [rare], [], labeled('en:rare')],
    ['an exclusion alone', [], [x], (l) => !hasX(l)],
    // Overlapping exclusions, one shorter and one longer than what they exclude from.
    [
      'an include less two overlapping exclusions',
      [pair],
      [x, common],
      (l) => labeled('en:pair')(l) && !hasX(l) && !labeled('en:common')(l),
    ],
    [
      'a rare include less a common exclusion',
      [rare],
      [common],
      (l) => labeled('en:rare')(l) && !labeled('en:common')(l),
    ],
    ['two overlapping exclusions alone', [], [x, pair], (l) => !hasX(l) && !labeled('en:pair')(l)],
    // A driver near one include's size and the exclusion's, and far below the other include's.
    [
      'three includes of unlike sizes and an exclusion',
      [common, few, pair],
      [x],
      (l) => labeled('en:common')(l) && labeled('en:few')(l) && labeled('en:pair')(l) && !hasX(l),
    ],
    // Any-of lists, driving, sought, merged beside, and excluded.
    ['a list alone', [anyOf('en:rare', 'en:few')], [], labeledAny('en:rare', 'en:few')],
    // Every `en:few` product is also `en:pair`: each is counted once.
    [
      'a list of overlapping values less an exclusion',
      [anyOf('en:few', 'en:pair')],
      [x],
      (l) => labeledAny('en:few', 'en:pair')(l) && !hasX(l),
    ],
    // Rare enough that subtracting it from the include's postings would read least, but a list's
    // summed postings count the 30 products carrying both values twice: the stream counts it.
    [
      'a list of overlapping values less a rare exclusion',
      [anyOf('en:few', 'en:pair')],
      [rare],
      (l) => labeledAny('en:few', 'en:pair')(l) && !labeled('en:rare')(l),
    ],
    [
      'a list, an include merged with it, and an exclusion',
      [anyOf('en:rare', 'en:few'), pair],
      [x],
      (l) => labeledAny('en:rare', 'en:few')(l) && labeled('en:pair')(l) && !hasX(l),
    ],
    [
      'an include and a list it seeks',
      [few, anyOf('en:common', 'en:rare')],
      [],
      (l) => labeled('en:few')(l) && labeledAny('en:common', 'en:rare')(l),
    ],
    [
      'an include less an exclusion list',
      [pair],
      [anyOf('en:rare', 'en:few')],
      (l) => labeled('en:pair')(l) && !labeledAny('en:rare', 'en:few')(l),
    ],
    [
      'an exclusion list alone',
      [],
      [anyOf('en:common', 'en:rare')],
      (l) => !labeledAny('en:common', 'en:rare')(l),
    ],
  ];

  async function indexedReader() {
    await ensureSortIndexes(await store.raw());
    return recordingReader();
  }

  /** The statement that cut the page: the one reading documents. */
  const pageStatement = (statements: string[]) =>
    statements.find((sql) => sql.includes(PAGE_JOIN)) ?? '';

  /** The statements that counted matches: every count but one tag's postings and every product. */
  const matchCounts = (statements: string[]) =>
    statements.filter(
      (sql) =>
        sql.startsWith('SELECT COUNT(*) AS n FROM') &&
        sql !== 'SELECT COUNT(*) AS n FROM product_tags WHERE tag_id = ?' &&
        sql !== 'SELECT COUNT(*) AS n FROM products',
    );

  /** What `EXPLAIN QUERY PLAN` reports for `sql`, each parameter bound to 0. */
  async function queryPlan(sql: string): Promise<string[]> {
    const handle = await store.raw();
    return handle
      .prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...Array.from(sql.matchAll(/\?/g), () => 0))
      .map((row) => row.detail);
  }

  const POSTINGS_OF = 'SELECT code FROM product_tags WHERE tag_id = ?';

  beforeEach(async () => {
    await write(lines);
  });

  it('walks the sort index forward for an early page of a common include', async () => {
    const { reader, statements } = await indexedReader();
    const page = await searchByTags(reader, {
      include: [common],
      exclude: [],
      page: 2,
      pageSize: 10,
    });
    const order = expected(labeled('en:common'), 'popularity_key');
    expect(page).toMatchObject({ total: order.length });
    expect(page.docs.map((doc) => doc.code)).toEqual(order.slice(10, 20));
    const cut = pageStatement(statements);
    expect(cut).toContain('INDEXED BY products_popularity_key_sort');
    expect(cut).toContain('ORDER BY w.popularity_key DESC NULLS LAST, w.code');
  });

  it('walks the sort index from its end for a page past the middle, short last page included', async () => {
    const order = expected(labeled('en:common'), 'created_t');
    const last = Math.ceil(order.length / 15);
    for (const pageNumber of [last - 1, last]) {
      const { reader, statements } = await indexedReader();
      const page = await searchByTags(reader, {
        include: [common],
        exclude: [],
        page: pageNumber,
        pageSize: 15,
        sortBy: 'created_t',
      });
      expect(page.docs.map((doc) => doc.code)).toEqual(
        order.slice((pageNumber - 1) * 15, pageNumber * 15),
      );
      const cut = pageStatement(statements);
      expect(cut).toContain('INDEXED BY products_created_t_sort');
      expect(cut).toContain('ORDER BY w.created_t ASC NULLS FIRST, w.code DESC');
    }
    expect(order.length % 15).not.toBe(0);
  });

  it('reads the postings of an include few products carry, their sort keys from the sort-keys index', async () => {
    const { reader, statements } = await indexedReader();
    const page = await searchByTags(reader, {
      include: [rare],
      exclude: [],
      page: 1,
      pageSize: 10,
    });
    expect(page).toMatchObject({ total: 2 });
    expect(page.docs.map((doc) => doc.code)).toEqual(
      expected(labeled('en:rare'), 'popularity_key'),
    );
    expect(pageStatement(statements)).toContain(
      'FROM product_tags d CROSS JOIN products w INDEXED BY products_code_sort_keys ON w.code = d.code',
    );
  });

  it('reads sort keys from the product rows on a store that lacks the sort-keys index', async () => {
    partialSortIndexes(await store.raw(), [SORT_KEYS_INDEX]);
    const { reader, statements } = await recordingReader();
    const page = await searchByTags(reader, {
      include: [rare, common],
      exclude: [x],
      page: 1,
      pageSize: 10,
    });
    expect(page.docs.map((doc) => doc.code)).toEqual(
      expected(
        (l) => labeled('en:rare')(l) && labeled('en:common')(l) && !hasX(l),
        'popularity_key',
      ),
    );
    expect(pageStatement(statements)).toContain(
      'FROM product_tags d CROSS JOIN products w ON w.code = d.code',
    );
  });

  it('walks the sort index for a search no include drives', async () => {
    const { reader, statements } = await indexedReader();
    const page = await searchByTags(reader, { include: [], exclude: [x], page: 3, pageSize: 10 });
    expect(page.docs.map((doc) => doc.code)).toEqual(
      expected((l) => !hasX(l), 'popularity_key').slice(20, 30),
    );
    expect(pageStatement(statements)).toContain('INDEXED BY products_popularity_key_sort');
  });

  it('reads postings, or scans with no include, on a store that lacks the sort index', async () => {
    partialSortIndexes(await store.raw(), [sortIndexName('popularity_key')]);
    const driven = await recordingReader();
    const page = await searchByTags(driven.reader, {
      include: [common],
      exclude: [],
      page: 1,
      pageSize: 10,
    });
    expect(page.docs.map((doc) => doc.code)).toEqual(
      expected(labeled('en:common'), 'popularity_key').slice(0, 10),
    );
    expect(pageStatement(driven.statements)).toContain(
      'FROM product_tags d CROSS JOIN products w INDEXED BY products_code_sort_keys',
    );

    const undriven = await recordingReader();
    const unordered = await searchByTags(undriven.reader, {
      include: [],
      exclude: [x],
      page: 1,
      pageSize: 10,
    });
    expect(unordered.docs.map((doc) => doc.code)).toEqual(
      expected((l) => !hasX(l), 'popularity_key').slice(0, 10),
    );
    const cut = pageStatement(undriven.statements);
    expect(cut).toContain('FROM products w');
    expect(cut).not.toContain('INDEXED BY');
  });

  it('counts includes and an exclusion of like sizes in one ordered pass over their postings', async () => {
    const { reader, statements } = await indexedReader();
    const page = await searchByTags(reader, {
      include: [common, pair],
      exclude: [x],
      page: 1,
      pageSize: 10,
    });
    const keep = (l: Line) => labeled('en:common')(l) && labeled('en:pair')(l) && !hasX(l);
    expect(page.total).toBe(expected(keep, 'popularity_key').length);
    // pair (120) drives; common (160) and x (48) are merged with it, none sought.
    const counts = matchCounts(statements);
    expect(counts).toEqual([
      `SELECT COUNT(*) AS n FROM (${POSTINGS_OF} INTERSECT ${POSTINGS_OF} EXCEPT ${POSTINGS_OF}) AS d`,
    ]);
    const plan = await queryPlan(counts[0] as string);
    expect(plan).toEqual(expect.arrayContaining(['MERGE (INTERSECT)', 'MERGE (EXCEPT)']));
    expect(plan.join('\n')).not.toMatch(/TEMP B-TREE|SCAN product_tags/);
  });

  it('seeks an include whose postings outnumber the driving one’s many times over', async () => {
    const { reader, statements } = await indexedReader();
    const page = await searchByTags(reader, {
      include: [common, rare],
      exclude: [],
      page: 1,
      pageSize: 10,
    });
    expect(page.total).toBe(
      lines.filter((l) => labeled('en:common')(l) && labeled('en:rare')(l)).length,
    );
    // rare (2) drives; common (160) is sought once per rare posting, never read whole.
    expect(matchCounts(statements)).toEqual([
      'SELECT COUNT(*) AS n FROM product_tags d WHERE d.tag_id = ? AND EXISTS (SELECT 1 FROM product_tags i WHERE i.tag_id = ? AND i.code = d.code)',
    ]);
  });

  it('merges the filters near the driving include’s size and seeks the rest, in one count', async () => {
    const { reader, statements } = await indexedReader();
    const page = await searchByTags(reader, {
      include: [common, few, pair],
      exclude: [x],
      page: 1,
      pageSize: 10,
    });
    const keep = (l: Line) =>
      labeled('en:common')(l) && labeled('en:few')(l) && labeled('en:pair')(l) && !hasX(l);
    expect(page.total).toBe(lines.filter(keep).length);
    // few (30) drives; pair (120) and x (48) are merged, common (160) sought.
    expect(matchCounts(statements)).toEqual([
      `SELECT COUNT(*) AS n FROM (${POSTINGS_OF} INTERSECT ${POSTINGS_OF} EXCEPT ${POSTINGS_OF}) AS d WHERE EXISTS (SELECT 1 FROM product_tags i WHERE i.tag_id = ? AND i.code = d.code)`,
    ]);
  });

  it('counts what exclusions take away as one union of their postings', async () => {
    const included = await indexedReader();
    const less = await searchByTags(included.reader, {
      include: [pair],
      exclude: [x, common],
      page: 1,
      pageSize: 10,
    });
    expect(less.total).toBe(
      lines.filter((l) => labeled('en:pair')(l) && !hasX(l) && !labeled('en:common')(l)).length,
    );
    // pair's 120 postings, less x ∪ common within them.
    expect(matchCounts(included.statements)).toEqual([
      `SELECT COUNT(*) AS n FROM (${POSTINGS_OF} UNION ${POSTINGS_OF} INTERSECT ${POSTINGS_OF}) AS d`,
    ]);

    // The union reaches every posting of its lists: common (160) is merged with rare ∪ x (50),
    // though five times rare's 2 alone would have it sought.
    const wide = await recordingReader();
    const fewer = await searchByTags(wide.reader, {
      include: [common],
      exclude: [rare, x],
      page: 1,
      pageSize: 10,
    });
    expect(fewer.total).toBe(
      lines.filter((l) => labeled('en:common')(l) && !labeled('en:rare')(l) && !hasX(l)).length,
    );
    expect(matchCounts(wide.statements)).toEqual([
      `SELECT COUNT(*) AS n FROM (${POSTINGS_OF} UNION ${POSTINGS_OF} INTERSECT ${POSTINGS_OF}) AS d`,
    ]);

    const alone = await recordingReader();
    const rest = await searchByTags(alone.reader, {
      include: [],
      exclude: [x, pair],
      page: 1,
      pageSize: 10,
    });
    expect(rest.total).toBe(lines.filter((l) => !hasX(l) && !labeled('en:pair')(l)).length);
    expect(matchCounts(alone.statements)).toEqual([
      `SELECT COUNT(*) AS n FROM (${POSTINGS_OF} UNION ${POSTINGS_OF}) AS d`,
    ]);
    expect(await queryPlan(matchCounts(alone.statements)[0] as string)).toContain('MERGE (UNION)');
  });

  it('counts an include few products carry directly, seeking an exclusion far larger than it', async () => {
    const { reader, statements } = await indexedReader();
    const page = await searchByTags(reader, {
      include: [rare],
      exclude: [common],
      page: 1,
      pageSize: 10,
    });
    expect(page.total).toBe(
      lines.filter((l) => labeled('en:rare')(l) && !labeled('en:common')(l)).length,
    );
    expect(matchCounts(statements)).toEqual([
      'SELECT COUNT(*) AS n FROM product_tags d WHERE d.tag_id = ? AND NOT EXISTS (SELECT 1 FROM product_tags x WHERE x.tag_id = ? AND x.code = d.code)',
    ]);
  });

  it('walks a page when the postings cut would seek an include once per driving posting', async () => {
    // few (30) drives and common (160) is sought for each of its postings, which costs more than a
    // walk past 4 of the 20 matches spread through 240 products.
    const { reader, statements } = await indexedReader();
    const page = await searchByTags(reader, {
      include: [few, common],
      exclude: [],
      page: 1,
      pageSize: 4,
    });
    const order = expected(
      (l) => labeled('en:few')(l) && labeled('en:common')(l),
      'popularity_key',
    );
    expect(page).toMatchObject({ total: 20 });
    expect(page.docs.map((doc) => doc.code)).toEqual(order.slice(0, 4));
    expect(pageStatement(statements)).toContain('INDEXED BY products_popularity_key_sort');
  });

  it('cuts a page from the merged postings of two includes when a walk would pass many products', async () => {
    const { reader, statements } = await indexedReader();
    const page = await searchByTags(reader, {
      include: [pair, few],
      exclude: [],
      page: 1,
      pageSize: 20,
    });
    const order = expected((l) => labeled('en:pair')(l) && labeled('en:few')(l), 'popularity_key');
    expect(page).toMatchObject({ total: order.length });
    expect(page.docs.map((doc) => doc.code)).toEqual(order.slice(0, 20));
    expect(pageStatement(statements)).toContain(
      `FROM (${POSTINGS_OF} INTERSECT ${POSTINGS_OF}) AS d CROSS JOIN products w INDEXED BY products_code_sort_keys ON w.code = d.code`,
    );
  });

  it('walks that page instead on a store lacking the sort-keys index, whose sort keys cost a product row each', async () => {
    // The same 30 matches: their merged postings cost 30 entries and a walk to 20 passes 160. Sort
    // keys from the sort-keys index bring the postings cut to 75; from product rows, to 330.
    partialSortIndexes(await store.raw(), [SORT_KEYS_INDEX]);
    const { reader, statements } = await recordingReader();
    const page = await searchByTags(reader, {
      include: [pair, few],
      exclude: [],
      page: 1,
      pageSize: 20,
    });
    const order = expected((l) => labeled('en:pair')(l) && labeled('en:few')(l), 'popularity_key');
    expect(page).toMatchObject({ total: 30 });
    expect(order).toHaveLength(30);
    expect(page.docs.map((doc) => doc.code)).toEqual(order.slice(0, 20));
    const cut = pageStatement(statements);
    expect(cut).toContain('FROM products w INDEXED BY products_popularity_key_sort');
    expect(cut).not.toContain('CROSS JOIN');
  });

  /**
   * Serves every page by popularity through one recording reader, the one past the last included,
   * each checked against the lines; returns the statements that served them and the total.
   */
  async function everyPage(
    include: MirrorTagFilter[],
    keep: (l: Line) => boolean,
    pageSize: number,
  ): Promise<{ cuts: string[]; statements: string[]; total: number }> {
    const { reader, statements } = await indexedReader();
    const order = expected(keep, 'popularity_key');
    const last = Math.ceil(order.length / pageSize);
    for (let pageNumber = 1; pageNumber <= last + 1; pageNumber++) {
      const page = await searchByTags(reader, { include, exclude: [], page: pageNumber, pageSize });
      expect(page.total).toBe(order.length);
      expect(page.docs.map((doc) => doc.code)).toEqual(
        order.slice((pageNumber - 1) * pageSize, pageNumber * pageSize),
      );
    }
    const cuts = statements.filter((sql) => sql.includes(PAGE_JOIN));
    return { cuts, statements, total: order.length };
  }

  it('cuts the pages of a driving list both ways, reading its values’ postings as one union', async () => {
    const { cuts, statements, total } = await everyPage(
      [anyOf('en:rare', 'en:few')],
      labeledAny('en:rare', 'en:few'),
      7,
    );
    expect(total).toBe(32);
    // A walk serves the pages nearest either end of the 32 matches, the postings those between.
    expect(
      cuts.filter((sql) =>
        sql.includes(
          'FROM products w INDEXED BY products_popularity_key_sort WHERE EXISTS (SELECT 1 FROM product_tags i WHERE i.tag_id IN (?, ?) AND i.code = w.code)',
        ),
      ),
    ).toHaveLength(2);
    expect(
      cuts.filter((sql) =>
        sql.includes(
          `FROM (${POSTINGS_OF} UNION ${POSTINGS_OF}) AS d CROSS JOIN products w INDEXED BY products_code_sort_keys ON w.code = d.code`,
        ),
      ),
    ).toHaveLength(3);
    const counts = [...new Set(matchCounts(statements))];
    expect(counts).toEqual([
      `SELECT COUNT(*) AS n FROM (${POSTINGS_OF} UNION ${POSTINGS_OF}) AS d`,
    ]);
    const plan = await queryPlan(counts[0] as string);
    expect(plan).toContain('MERGE (UNION)');
    expect(plan.join('\n')).not.toMatch(/TEMP B-TREE|SCAN product_tags/);
  });

  it('cuts the pages of a sought list both ways, seeking its values per driving posting', async () => {
    const sought =
      'EXISTS (SELECT 1 FROM product_tags i WHERE i.tag_id IN (?, ?) AND i.code = d.code)';
    const { cuts, statements, total } = await everyPage(
      [few, anyOf('en:common', 'en:rare')],
      (l) => labeled('en:few')(l) && labeledAny('en:common', 'en:rare')(l),
      4,
    );
    expect(total).toBe(20);
    // few (30) drives; the walk serves the first and last of the five pages.
    expect(
      cuts.filter((sql) =>
        sql.includes(
          'FROM products w INDEXED BY products_popularity_key_sort WHERE EXISTS (SELECT 1 FROM product_tags i WHERE i.tag_id = ? AND i.code = w.code) AND EXISTS (SELECT 1 FROM product_tags i WHERE i.tag_id IN (?, ?) AND i.code = w.code)',
        ),
      ),
    ).toHaveLength(2);
    expect(
      cuts.filter((sql) =>
        sql.includes(
          `FROM product_tags d CROSS JOIN products w INDEXED BY products_code_sort_keys ON w.code = d.code WHERE d.tag_id = ? AND ${sought}`,
        ),
      ),
    ).toHaveLength(3);
    const counts = [...new Set(matchCounts(statements))];
    expect(counts).toEqual([
      `SELECT COUNT(*) AS n FROM product_tags d WHERE d.tag_id = ? AND ${sought}`,
    ]);
    expect((await queryPlan(counts[0] as string)).join('\n')).not.toMatch(
      /TEMP B-TREE|SCAN product_tags/,
    );
  });

  it('seeks a list beside a driving include where a single filter of its size is merged', async () => {
    // few (30) drives, and a filter of up to 150 postings costs less to merge than to seek: pair
    // (120) alone is merged, rare ∪ pair (122) sought.
    const single = await indexedReader();
    await searchByTags(single.reader, { include: [few, pair], exclude: [], page: 1, pageSize: 10 });
    expect(matchCounts(single.statements)).toEqual([
      `SELECT COUNT(*) AS n FROM (${POSTINGS_OF} INTERSECT ${POSTINGS_OF}) AS d`,
    ]);

    const listed = await recordingReader();
    const page = await searchByTags(listed.reader, {
      include: [few, anyOf('en:rare', 'en:pair')],
      exclude: [],
      page: 1,
      pageSize: 10,
    });
    expect(page.total).toBe(30);
    const counts = matchCounts(listed.statements);
    expect(counts).toEqual([
      'SELECT COUNT(*) AS n FROM product_tags d WHERE d.tag_id = ? AND EXISTS (SELECT 1 FROM product_tags i WHERE i.tag_id IN (?, ?) AND i.code = d.code)',
    ]);
    expect((await queryPlan(counts[0] as string)).join('\n')).not.toMatch(
      /TEMP B-TREE|SCAN product_tags/,
    );
  });

  it('merges single filters with a driving list in one ordered pass over their postings', async () => {
    const { reader, statements } = await indexedReader();
    const page = await searchByTags(reader, {
      include: [anyOf('en:rare', 'en:few'), pair],
      exclude: [x],
      page: 1,
      pageSize: 10,
    });
    expect(page.total).toBe(
      lines.filter((l) => labeledAny('en:rare', 'en:few')(l) && labeled('en:pair')(l) && !hasX(l))
        .length,
    );
    // rare ∪ few (32) drives; pair (120) and x (48) are merged with it, none sought.
    const counts = matchCounts(statements);
    expect(counts).toEqual([
      `SELECT COUNT(*) AS n FROM (${POSTINGS_OF} UNION ${POSTINGS_OF} INTERSECT ${POSTINGS_OF} EXCEPT ${POSTINGS_OF}) AS d`,
    ]);
    const plan = await queryPlan(counts[0] as string);
    expect(plan).toEqual(
      expect.arrayContaining(['MERGE (UNION)', 'MERGE (INTERSECT)', 'MERGE (EXCEPT)']),
    );
    expect(plan.join('\n')).not.toMatch(/TEMP B-TREE|SCAN product_tags/);
  });

  it('ranks a list by every value’s postings summed, so a single include below the sum drives it', async () => {
    // few ∪ pair sums to 150 postings, more than x's 48, though few alone (30) carries fewer: x
    // drives, and the list is sought for each x posting.
    const { reader, statements } = await indexedReader();
    const page = await searchByTags(reader, {
      include: [anyOf('en:few', 'en:pair'), x],
      exclude: [],
      page: 1,
      pageSize: 10,
    });
    const keep = (l: Line) => labeledAny('en:few', 'en:pair')(l) && hasX(l);
    expect(page.total).toBe(24);
    expect(page.docs.map((doc) => doc.code)).toEqual(expected(keep, 'popularity_key').slice(0, 10));
    expect(matchCounts(statements)).toEqual([
      'SELECT COUNT(*) AS n FROM product_tags d WHERE d.tag_id = ? AND EXISTS (SELECT 1 FROM product_tags i WHERE i.tag_id IN (?, ?) AND i.code = d.code)',
    ]);
  });

  it.each([
    ['with the sort indexes', true],
    ['without them', false],
  ])(
    'serves every page of every sort key in the order computed from the lines, %s',
    async (_label, indexed) => {
      const { reader, statements } = await (indexed ? indexedReader() : recordingReader());
      const pageSize = 7;
      for (const sortBy of SORT_KEYS) {
        for (const [, include, exclude, keep] of cases) {
          const order = expected(keep, sortBy);
          const last = Math.ceil(order.length / pageSize);
          for (let pageNumber = 1; pageNumber <= last + 1; pageNumber++) {
            const page = await searchByTags(reader, {
              include,
              exclude,
              page: pageNumber,
              pageSize,
              sortBy,
            });
            expect(page.total).toBe(order.length);
            expect(page.docs.map((doc) => doc.code)).toEqual(
              order.slice((pageNumber - 1) * pageSize, pageNumber * pageSize),
            );
          }
        }
      }
      // Each cut ran: the loop covers every side of the plan choice it can reach.
      const cuts = statements.filter((sql) => sql.includes(PAGE_JOIN));
      const ran = (fragment: string) => cuts.some((sql) => sql.includes(fragment));
      expect(ran('CROSS JOIN')).toBe(true);
      expect(ran('INDEXED BY')).toBe(indexed);
      expect(ran('ASC NULLS FIRST')).toBe(true);
      expect(ran('DESC NULLS LAST, w.code')).toBe(true);
      // And each way of counting: merged postings, a union of exclusions, a sought exclusion.
      const counted = (fragment: string) =>
        matchCounts(statements).some((sql) => sql.includes(fragment));
      expect(counted(' INTERSECT ')).toBe(true);
      expect(counted(' UNION ')).toBe(true);
      expect(counted('NOT EXISTS')).toBe(true);
    },
  );
});

describe('heldTags (#98)', () => {
  /** One product stored under each brand tag given. */
  const brandLine = (code: string, ...brands: string[]) => line(code, { brands_tags: brands });

  beforeEach(async () => {
    await write([
      brandLine('81000001', 'xx:nestle'),
      brandLine('81000002', 'xx:kellogg-s'),
      brandLine('81000003', 'xx:gone'),
      brandLine('81000004', 'xx:7up', 'xx:seven-up'),
      line('81000005', { labels_tags: ['en:organic'] }),
    ]);
    // The ingester keeps the tags row of a brand whose last product has left the store.
    await store.applyBatch([], ['81000003']);
  });

  it('answers each value some stored product carries, in the order given', async () => {
    await expect(heldTags(store, 'brands', ['kelloggs', 'kellogg-s', 'nestle'])).resolves.toEqual([
      'kellogg-s',
      'nestle',
    ]);
    await expect(heldTags(store, 'brands', ['nestle', 'kelloggs', 'kellogg-s'])).resolves.toEqual([
      'nestle',
      'kellogg-s',
    ]);
  });

  it('answers every held key of a brand, past the first', async () => {
    await expect(heldTags(store, 'brands', ['7up', '7-up', 'seven-up'])).resolves.toEqual([
      '7up',
      'seven-up',
    ]);
  });

  it('counts a tags row no product carries any more as not held', async () => {
    const handle = await store.raw();
    expect(
      handle.prepare<{ id: number }>('SELECT id FROM tags WHERE key = ?').get('brands:xx:gone'),
    ).toBeTruthy();

    await expect(heldTags(store, 'brands', ['gone'])).resolves.toEqual([]);
    await expect(heldTags(store, 'brands', ['gone', 'nestle'])).resolves.toEqual(['nestle']);
  });

  it('answers no value when none is held, or none is given', async () => {
    await expect(heldTags(store, 'brands', ['kelloggs', 'kellogg'])).resolves.toEqual([]);
    await expect(heldTags(store, 'brands', [])).resolves.toEqual([]);
  });

  it('matches a value under the facet it is asked for alone', async () => {
    await expect(heldTags(store, 'labels', ['nestle'])).resolves.toEqual([]);
    await expect(heldTags(store, 'brands', ['en:organic', 'organic'])).resolves.toEqual([]);
    await expect(heldTags(store, 'labels', ['en:organic'])).resolves.toEqual(['en:organic']);
  });

  it('prepares one statement that seeks the tag and one posting by index, scanning neither table', async () => {
    const { reader, statements } = await recordingReader();
    await expect(heldTags(reader, 'brands', ['nestle', 'kellogg-s', 'gone'])).resolves.toEqual([
      'nestle',
      'kellogg-s',
    ]);
    const [sql = ''] = statements;
    const handle = await store.raw();

    const plan = handle
      .prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
      .all('brands:xx:nestle')
      .map((row) => row.detail);

    expect(statements).toHaveLength(1);
    // The outer SELECT has no FROM, which SQLite reports as a scan of one constant row.
    expect(plan.filter((detail) => /\bSCAN\b/.test(detail))).toEqual(['SCAN CONSTANT ROW']);
    expect(plan).toContainEqual(expect.stringMatching(/^SEARCH tags USING .*INDEX .*\(key=\?\)$/));
    expect(plan).toContainEqual(
      expect.stringMatching(/^SEARCH product_tags USING PRIMARY KEY \(tag_id=\?\)$/),
    );
  });

  it('holds a brand under any spelling, the store keying each stored spelling alike', async () => {
    await write([
      brandLine('81000011', 'xx:Красный Октябрь'),
      brandLine('81000012', 'xx:Красный октябрь'),
      brandLine('81000013', 'xx:красный-октябрь'),
      brandLine('81000014', 'красный-октябрь'),
    ]);
    const spellings = ['Красный Октябрь', 'красный-октябрь', 'Красный октябрь', 'КРАСНЫЙ ОКТЯБРЬ'];
    await expect(heldTags(store, 'brands', spellings)).resolves.toEqual(spellings);
    for (const spelling of spellings) {
      await expect(search([{ facet: 'brands', value: spelling }])).resolves.toEqual({
        codes: ['81000011', '81000012', '81000013', '81000014'],
        total: 4,
      });
    }
  });

  it('holds no brand that slugs to nothing, and serves it no product', async () => {
    await expect(heldTags(store, 'brands', ['™', '  '])).resolves.toEqual([]);
    await expect(search([{ facet: 'brands', value: '™' }])).resolves.toEqual({
      codes: [],
      total: 0,
    });
  });

  it('holds a brand the search then serves as one any-of filter over its held keys', async () => {
    const keys = ['7up', '7-up', 'seven-up'];
    const held = await heldTags(store, 'brands', keys);
    expect(held.length).toBeGreaterThan(0);
    // The product stored under two of the keys counts once.
    await expect(search([{ facet: 'brands', value: keys }])).resolves.toEqual({
      codes: ['81000004'],
      total: 1,
    });
    await expect(search([{ facet: 'brands', value: held }])).resolves.toEqual({
      codes: ['81000004'],
      total: 1,
    });
  });
});

describe('text, nutrient, and states search (#97, #106)', () => {
  const sugars = (value: number) => ({
    nutrition: {
      aggregated_set: {
        preparation: 'as_sold',
        per: '100g',
        nutrients: { sugars: { value, unit: 'g' } },
      },
    },
  });
  /**
   * 40 products: names cycle through four, popularity rises with the index while codes ascend, so
   * the default order runs against code order, a sugars figure on every product but the multiples
   * of 5, `en:ingredients-completed` on the even ones, and the US on every third.
   */
  const NAMES = ['Soy sauce', 'Chocolate cookies', 'Jus orange', 'Confiture de fraises'];
  const CORPUS: Line[] = Array.from({ length: 40 }, (_, i) =>
    line(String(10_000_000 + i), {
      product_name: NAMES[i % 4],
      popularity_key: i,
      ...(i % 5 !== 0 && sugars(i === 6 ? 3.5 : i === 7 ? 3.6 : i / 10)),
      states_tags: i % 2 === 0 ? ['en:ingredients-completed'] : ['en:ingredients-to-be-completed'],
      countries_tags: i % 3 === 0 ? ['en:united-states'] : ['en:france'],
    }),
  );
  /** The codes of the products at `indexes`, in the order given. */
  const at = (...indexes: number[]) => indexes.map((i) => String(CORPUS[i]?.code));
  /** The codes of the products `keep` selects, in the default order: most popular first. */
  const codesWhere = (keep: (i: number) => boolean) =>
    CORPUS.flatMap((l, i) => (keep(i) ? [String(l.code)] : [])).reverse();

  async function find(
    options: Partial<MirrorTagSearch> & { include?: MirrorTagFilter[] },
  ): Promise<{ codes: string[]; total: number }> {
    const page = await searchByTags(store, {
      include: [],
      exclude: [],
      page: 1,
      pageSize: 50,
      ...options,
    });
    return { codes: page.docs.map((doc) => String(doc.code)), total: page.total };
  }

  beforeEach(async () => {
    await write(CORPUS, 6);
    const handle = await store.raw();
    await ensureSortIndexes(handle);
    await ensureNutrientIndexes(handle);
  });

  it('matches the products of the non-stop words, in popularity then code order, with an exact total', async () => {
    const sauce = codesWhere((i) => i % 4 === 0);
    await expect(find({ text: textMatch('soy sauce') })).resolves.toEqual({
      codes: sauce,
      total: 10,
    });
    await expect(find({ text: textMatch('cookie') })).resolves.toEqual(
      await find({ text: textMatch('cookies') }),
    );
    await expect(find({ text: textMatch('confiture de fraise') })).resolves.toMatchObject({
      total: 10,
    });
    await expect(find({ text: textMatch("jus d'orange") })).resolves.toMatchObject({ total: 10 });
    await expect(find({ text: textMatch('sauce chocolate') })).resolves.toEqual({
      codes: [],
      total: 0,
    });
  });

  it('compares a nutrient bound as given: gt 3.5 excludes 3.5 and keeps 3.6', async () => {
    const bound: NutrientFilter[] = [{ nutrient: 'sugars', operator: 'gt', value: 3.5 }];
    const { codes, total } = await find({ nutrients: bound });
    expect(codes).not.toContain(String(CORPUS[6]?.code));
    expect(codes).toContain(String(CORPUS[7]?.code));
    expect(codes).toEqual(codesWhere((i) => i % 5 !== 0 && i !== 6 && (i === 7 || i / 10 > 3.5)));
    expect(total).toBe(codes.length);
    const gte = await find({ nutrients: [{ nutrient: 'sugars', operator: 'gte', value: 3.5 }] });
    expect(gte.codes).toContain(String(CORPUS[6]?.code));
  });

  const FRANCE: MirrorTagFilter = { facet: 'countries', value: 'en:france' };
  const US: MirrorTagFilter = { facet: 'countries', value: 'en:united-states' };
  const COMPLETED: MirrorTagFilter = { facet: 'states', value: 'en:ingredients-completed' };
  const SUGARS_LT_3: NutrientFilter = { nutrient: 'sugars', operator: 'lt', value: 3 };
  const SUGARS_GT_3_5: NutrientFilter = { nutrient: 'sugars', operator: 'gt', value: 3.5 };

  /**
   * Each case drives the search from a different constraint, the one selecting fewest products: the
   * names match (10) under France (26) and a sugars bound (22); the sugars bound (5), with and
   * without the names match; and the US postings (14), under a sugars bound counting as many. Each
   * answer is non-empty, so a constraint dropped or bound to the wrong parameter changes it.
   */
  it.each<[string, Parameters<typeof find>[0], number[]]>([
    [
      'the names match',
      {
        text: textMatch('cookies'),
        nutrients: [SUGARS_LT_3],
        include: [FRANCE],
        exclude: [COMPLETED],
      },
      [29, 17, 13, 1],
    ],
    [
      'a nutrient bound, the names match checked',
      {
        text: textMatch('cookies'),
        nutrients: [SUGARS_GT_3_5],
        include: [FRANCE],
        exclude: [COMPLETED],
      },
      [37],
    ],
    [
      'a nutrient bound, tags checked',
      { nutrients: [SUGARS_GT_3_5], include: [FRANCE], exclude: [COMPLETED] },
      [37, 7],
    ],
    [
      'tag postings, a nutrient bound checked',
      { nutrients: [SUGARS_LT_3], include: [US], exclude: [COMPLETED] },
      [27, 21, 9, 3],
    ],
  ])(
    'combines text, nutrient, tag, states, and exclusion constraints driven by %s',
    async (_, search, indexes) => {
      await expect(find(search)).resolves.toEqual({ codes: at(...indexes), total: indexes.length });
    },
  );

  it('cuts every sort key and page of a names match under an exclusion', async () => {
    const search = { text: textMatch('cookies'), exclude: [US] };
    // Cookies sold outside the US: 1, 5, 13, 17, 25, 29, 37.
    await expect(find(search)).resolves.toEqual({
      codes: at(37, 29, 25, 17, 13, 5, 1),
      total: 7,
    });
    for (const sortBy of SEARCH_SORTS) {
      // No line carries the other sort keys, so those orders fall back to the code.
      await expect(find({ ...search, sortBy, pageSize: 2, page: 2 })).resolves.toEqual({
        codes: sortBy === 'popularity_key' ? at(25, 17) : at(13, 17),
        total: 7,
      });
    }
    await expect(find({ ...search, page: 99, pageSize: 10 })).resolves.toEqual({
      codes: [],
      total: 7,
    });
  });

  it('filters on en:ingredients-completed alone, and matches nothing for a state it never indexes', async () => {
    await expect(
      find({ include: [{ facet: 'states', value: 'en:ingredients-completed' }] }),
    ).resolves.toEqual({ codes: codesWhere((i) => i % 2 === 0), total: 20 });
    await expect(
      find({ include: [{ facet: 'states', value: 'en:ingredients-to-be-completed' }] }),
    ).resolves.toEqual({ codes: [], total: 0 });
  });

  it('reads no product row per match: only the page joins products for its documents', async () => {
    const { reader, statements } = await recordingReader();
    await searchByTags(reader, {
      include: [{ facet: 'countries', value: 'en:france' }],
      exclude: [],
      page: 1,
      pageSize: 5,
      text: textMatch('sauce'),
      nutrients: [{ nutrient: 'sugars', operator: 'lt', value: 10 }],
    });
    const handle = await store.raw();
    // The page's own documents, and the one-seek `MAX(rowid)` bound a cut plans with, read rows.
    const perMatch = statements.filter((s) => !s.includes(PAGE_JOIN) && !s.includes('MAX(rowid)'));
    expect(perMatch.some((sql) => sql.includes('products_fts'))).toBe(true);
    for (const sql of perMatch) {
      const plan = handle
        .prepare<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...Array.from(sql.matchAll(/\?/g), () => 1))
        .map((r) => r.detail);
      // `products` is read as itself or as `w` or `r`; only through a covering index.
      expect({
        sql,
        rows: plan.filter(
          (d) => /^(SCAN|SEARCH) (products|w|r)\b/.test(d) && !d.includes('COVERING INDEX'),
        ),
      }).toEqual({ sql, rows: [] });
    }
  });

  it('keeps the tag-only call shape: no text or nutrients reads exactly what it read before', async () => {
    const { reader, statements } = await recordingReader();
    await searchByTags(reader, {
      include: [{ facet: 'countries', value: 'en:france' }],
      exclude: [],
      page: 1,
      pageSize: 5,
    });
    expect(statements.some((sql) => /products_fts|product_search/.test(sql))).toBe(false);
  });
});
