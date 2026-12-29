/**
 * @fileoverview The mirror's read queries — barcode lookup, tag search with an optional names match
 * and nutrient bounds, and which tags are held — over the store `mirror-store.ts` defines. The one
 * module that turns caller values into the store's keys and SQL:
 * a barcode through `barcodeLookupKey`, a tag filter through `toStoredTag` and `mirrorTagKey`.
 *
 * A tag search reads its matches as a stream of codes in code order: the rarest include's postings,
 * merged with each filter whose postings cost less to read whole than to seek (SQLite reads every
 * merged list once, in order, combining them with `INTERSECT` and `EXCEPT`), and a `product_tags`
 * primary-key seek per streamed code into each other filter. An include may be an any-of list of
 * tags: driving, its tags' postings are merged with `UNION`; otherwise it is sought, up to one seek
 * per tag, and never merged. An exclusion list is one exclusion per tag. It counts the stream, or,
 * with at most one include, of one tag, that include's postings (every product, with none) less
 * the union of the exclusions' postings within them, whichever reads less. Its page is cut
 * whichever of two ways costs less for that page: a walk of the sort key's index in search order
 * (from the end, for a page nearer the end), seeking every filter's postings for each product it
 * passes until it reaches the page; or the stream, its codes' sort keys taken from
 * `SORT_KEYS_INDEX` and ordered in a temporary B-tree. A walk costs what precedes the page, the
 * stream what it reads and what matches. Only the page's own documents are read. On a store still
 * missing an index, the cuts that do without it serve the same pages, slower.
 * @module services/mirror/mirror-queries
 */

import type { MirrorStore, SqliteHandle, SqlValue } from '@cyanheads/mcp-ts-core/mirror';
import {
  indexedNutrientKey,
  type NutrientField,
  type NutrientFilter,
  type NutrientOperator,
  type SearchParams,
} from '@/services/openfoodfacts/types.js';
import {
  NAMES_FTS,
  nutrientIndexName,
  SORT_KEYS_INDEX,
  type SortColumn,
  sortIndexName,
} from './mirror-store.js';
import type { MirrorTextMatch } from './mirror-text-query.js';
import {
  barcodeLookupKey,
  type MIRROR_TAG_FACETS,
  type MirrorRecord,
  mirrorTagKey,
  toStoredTag,
} from './record-builder.js';
import { compileNameMatch } from './search-names.js';

/** What the queries read the store through: `getMirrorStore()` satisfies it. */
type MirrorReader = Pick<MirrorStore, 'raw'>;

/** A stored product: the projected v2 JSON the record builder wrote, dated from its row as read. */
export type MirrorDoc = MirrorRecord['doc'];

/** A tag facet the store indexes, named as `MIRROR_TAG_FACETS` names it. */
export type MirrorTagFacet = (typeof MIRROR_TAG_FACETS)[number];

/**
 * One tag filter. `value` is canonical, as the taxonomy service's `canonicalizeTag` returns it; a
 * list matches a product carrying any of its values (a repeated value counts once), and an empty
 * list is no filter.
 */
export interface MirrorTagFilter {
  facet: MirrorTagFacet;
  value: string | readonly string[];
}

/** A sort key of the search tool, each a `products` column. */
export type MirrorSortKey = NonNullable<SearchParams['sort_by']>;

/** The `products` column each sort key orders by: the whitelist interpolated into ORDER BY. */
const SORT_KEY_COLUMNS = {
  popularity_key: 'popularity_key',
  unique_scans_n: 'unique_scans_n',
  created_t: 'created_t',
  last_modified_t: 'last_modified_t',
} as const satisfies Record<MirrorSortKey, SortColumn>;

/**
 * What a postings cut pays per match to read its sort key and order it, in the sort-index entries
 * (each with its posting seek) a walk reads in the same time: from `SORT_KEYS_INDEX`, which the
 * stream's code order reads nearly in sequence, or, on a store that lacks it, from the product row.
 * Measured on the full 4.9M-product export (Bun, warm cache, pages of 50): a walk entry costs
 * 0.32–0.38 µs near the start of the order and 0.41–1.02 µs through the middle of a 1.29M-product
 * tag; a match costs 0.39–0.76 µs on that tag (offset 0 to 500,000) and 0.41–1.16 µs on tags of
 * 3,700–87,000 products through the index, 3.4–4.2 µs through product rows, and 57 µs once those
 * rows have left the page cache.
 */
const MATCH_COST = { indexed: 1.5, row: 10 } as const;

/**
 * Postings a merge reads in code order in the time of one posting seek, measured as `MATCH_COST`
 * is: 0.052–0.065 µs per posting merged against 0.33 µs per seek. A seek costs a walk entry.
 */
const POSTINGS_PER_SEEK = 5;

/**
 * A search by tag filters, and optionally by a text match and nutrient constraints. A store serves
 * nutrients and states from record version 5, names and origins from version 6, stores and packagers from version 8.
 */
export interface MirrorTagSearch {
  /** Filters a product must match none of. */
  exclude: readonly MirrorTagFilter[];
  /** Filters a product must all match. */
  include: readonly MirrorTagFilter[];
  /**
   * Per-100 values a product must meet, every one, each compared as given against the value the
   * row stores; a product storing no value for a constrained nutrient does not match.
   */
  nutrients?: readonly NutrientFilter[] | undefined;
  /** 1-based. */
  page: number;
  pageSize: number;
  /** Defaults to `popularity_key`, the `sort_by` Product Opener applies when given none. */
  sortBy?: MirrorSortKey | undefined;
  /** Names a product must match (`mirrorTextMatch`). */
  text?: MirrorTextMatch | undefined;
}

/** One page of a search. */
export interface MirrorTagPage {
  /** The page's products, each dated from its row (`datedDoc`), in sort order; empty on a page past the last. */
  docs: MirrorDoc[];
  /** Every product the filters match, exact. */
  total: number;
}

/**
 * A product row as a barcode lookup reads it: its doc, dated from the row (`datedDoc`), and the
 * `MIRROR_RECORD_VERSION` the row was built with, which a reload in progress leaves older on the
 * rows it has not yet rewritten.
 */
export interface StoredProduct {
  doc: MirrorDoc;
  recordVersion: number;
}

/** A product row's document and date columns, as both reads select them. */
interface DatedRow {
  created_t: number | null;
  doc: string;
  last_modified_t: number | null;
}

/**
 * A stored product as a v2 read returns it: the doc the record builder projected, plus `created_t`
 * and `last_modified_t` from the row's columns, each where it holds a number. The doc never stores
 * the dates, and every row has carried both columns since the store's first version, so a row of
 * any record version is dated alike.
 */
function datedDoc(row: DatedRow): MirrorDoc {
  const doc: MirrorDoc = JSON.parse(row.doc);
  if (row.created_t !== null) doc.created_t = row.created_t;
  if (row.last_modified_t !== null) doc.last_modified_t = row.last_modified_t;
  return doc;
}

/**
 * Looks up ordinary barcodes by their stored code, deferring GS1 candidates to live reads.
 * `030000010402` finds the product stored as `0030000010402`. The map holds an entry for each
 * hit, keyed by the barcode as given. Inputs that normalize to one code share one parsed row.
 */
export async function getByCodes(
  store: MirrorReader,
  codes: readonly string[],
): Promise<Map<string, StoredProduct>> {
  const keys = new Map<string, string>();
  for (const code of codes) {
    const key = barcodeLookupKey(code);
    if (key !== undefined) keys.set(code, key);
  }
  if (keys.size === 0) return new Map();
  const handle = await store.raw();
  const stored = new Map(
    handle
      .prepare<DatedRow & { code: string; record_version: number }>(
        'SELECT code, doc, record_version, created_t, last_modified_t FROM products WHERE code IN (SELECT value FROM json_each(?))',
      )
      .all(JSON.stringify([...new Set(keys.values())]))
      .map((row): [string, StoredProduct] => [
        row.code,
        { doc: datedDoc(row), recordVersion: row.record_version },
      ]),
  );
  const found = new Map<string, StoredProduct>();
  for (const [code, key] of keys) {
    const product = stored.get(key);
    if (product !== undefined) found.set(code, product);
  }
  return found;
}

/**
 * Serves one page of a search: products matching every `include` filter (a list: any of its
 * values), no `exclude` filter (a list: none of its values), the `text` match, and every
 * `nutrients` bound, ordered by `sortBy` descending,
 * products lacking it last as a live search places them, `code` ascending breaking ties.
 * `total` is exact and every page is servable; a page past the last returns no products and the
 * same total. An include none of whose values a stored product carries matches nothing, so the
 * search answers a total of 0 without reading a posting; a value no stored product carries is
 * otherwise dropped, from a list or as an exclusion. A list repeated, in any order, is read once.
 * With no include at all, every stored product is a candidate.
 *
 * Count, page, and documents are read in one transaction, so they describe one state of the store
 * while a refresh writes to it.
 */
export async function searchByTags(
  store: MirrorReader,
  search: MirrorTagSearch,
): Promise<MirrorTagPage> {
  const handle = await store.raw();
  const column = SORT_KEY_COLUMNS[search.sortBy ?? 'popularity_key'];
  const offset = (search.page - 1) * search.pageSize;
  const includeLists = [
    ...new Map(
      search.include
        .map(storedKeys)
        .filter((keys) => keys.length > 0)
        .map((keys) => [JSON.stringify(keys), keys]),
    ).values(),
  ];
  // Excluding a list excludes each of its values.
  const excludeKeys = new Set(search.exclude.flatMap(storedKeys));

  return handle.transaction(() => {
    const idOf = tagIds(handle, [...includeLists.flat(), ...excludeKeys]);
    const included: number[][] = [];
    for (const keys of includeLists) {
      const ids = keys.flatMap((key) => idOf.get(key) ?? []);
      if (ids.length === 0) return { total: 0, docs: [] };
      included.push(ids);
    }
    const withPostings = (ids: readonly number[]): PostingList => ({
      ids,
      postings: ids.reduce((sum, id) => sum + postingCount(handle, id), 0),
    });
    const excluded = [...excludeKeys].flatMap((key) => {
      const id = idOf.get(key);
      return id === undefined ? [] : [withPostings([id])];
    });

    // Rarest include first: it drives the stream, and a walk checks it first.
    const ranked = included.map(withPostings).sort((a, b) => a.postings - b.postings);
    const extra = {
      text: search.text === undefined ? undefined : compileNameMatch(search.text),
      nutrients: search.nutrients ?? [],
    };
    let matches: MatchStream | undefined;
    let total: number;
    if (extra.text === undefined && extra.nutrients.length === 0) {
      const [driver, ...others] = ranked;
      matches = driver === undefined ? undefined : matchStream([driver], others, excluded);
      total = countMatches(handle, ranked, excluded, matches);
    } else {
      const planned = constrainedStream(handle, ranked, excluded, extra);
      if (planned === undefined) return { total: 0, docs: [] };
      matches = planned;
      total = streamCount(handle, matches);
    }
    if (offset >= total) return { total, docs: [] };

    // A page nearer the end is cut from the end of the order, where fewer matches precede it.
    const forwardNeed = Math.min(offset + search.pageSize, total);
    const reverse = total - offset < forwardNeed;
    const plan = planCut(handle, {
      column,
      matches,
      need: reverse ? total - offset : forwardNeed,
      total,
    });
    const cut: MatchSource =
      plan.kind === 'postings'
        ? { from: plan.from, clauses: plan.matches.clauses, params: plan.matches.params }
        : {
            from: plan.from,
            ...joinChecks(
              checks(
                'w.code',
                ranked.map(({ ids }) => ids),
                excluded.flatMap(({ ids }) => ids),
              ),
              extraChecks('w.rowid', undefined, extra),
            ),
          };

    /**
     * The page is cut over sort keys alone, then joined to its documents and dates: a document
     * read inside the cut would be read for every product the cut passes over, not only the page's.
     */
    const docs = handle
      .prepare<DatedRow>(
        `SELECT p.doc, p.created_t, p.last_modified_t FROM (
           SELECT w.rowid AS rid, w.${column} AS sort_key, w.code AS code
           FROM ${cut.from}${whereOf(cut.clauses)}
           ORDER BY ${reverse ? `w.${column} ASC NULLS FIRST, w.code DESC` : `w.${column} DESC NULLS LAST, w.code`}
           LIMIT ? OFFSET ?
         ) AS page
         JOIN products p ON p.rowid = page.rid
         ORDER BY page.sort_key DESC NULLS LAST, page.code`,
      )
      .all(
        ...cut.params,
        reverse ? Math.min(search.pageSize, total - offset) : search.pageSize,
        reverse ? Math.max(0, total - offset - search.pageSize) : offset,
      )
      .map(datedDoc);
    return { total, docs };
  });
}

/**
 * A `FROM` source and the `WHERE` clauses that select a search's matches, with their parameters in
 * the order the two bind them.
 */
interface MatchSource {
  clauses: string[];
  from: string;
  params: SqlValue[];
}

/**
 * The stored tags a filter names (any of them, for a list) and their postings summed: the products
 * carrying the tag, for one, and at most that many for several, as a product can carry two.
 */
interface PostingList {
  ids: readonly number[];
  postings: number;
}

/**
 * Codes in code order, as a source whose code column is `d.code`, with what reading them costs in
 * sort-index entries. `count` is how many it yields, when that is known without reading them.
 */
interface MatchStream extends MatchSource {
  cost: number;
  count?: number;
}

/**
 * The codes in any tag of `base`'s posting lists (at least one), in a tag of every `include`'s, and
 * in no `exclude`'s. A filter of one tag whose postings cost no more to read whole than seeking
 * every base posting in them is merged: SQLite reads each merged list once, in code order, and
 * combines them as it goes, `UNION` across the base's tags, then `INTERSECT` and `EXCEPT`. Every
 * other filter is sought: for each code the merge yields, a posting seek into each tag it names
 * until one holds the code. A list of several tags beside the base is never merged: read as one
 * term, its postings arrive in code order only tag by tag, and SQLite sorts them in a temporary
 * B-tree before it can merge them.
 */
function matchStream(
  base: readonly PostingList[],
  include: readonly PostingList[],
  exclude: readonly PostingList[],
): MatchStream {
  const reach = postingsOf(base);
  const merged = ({ ids, postings }: PostingList) =>
    ids.length === 1 && postings <= reach * POSTINGS_PER_SEEK;
  const mergedIn = include.filter(merged);
  const mergedOut = exclude.filter(merged);
  const read = [...base, ...mergedIn, ...mergedOut];
  const sought = checks(
    'd.code',
    include.filter((list) => !merged(list)).map(({ ids }) => ids),
    exclude.filter((list) => !merged(list)).flatMap(({ ids }) => ids),
  );
  const cost = postingsOf(read) / POSTINGS_PER_SEEK + (sought.clauses.length > 0 ? reach : 0);
  const only = read.length === 1 && read[0]?.ids.length === 1 ? read[0] : undefined;
  if (only !== undefined) {
    return {
      from: 'product_tags d',
      clauses: ['d.tag_id = ?', ...sought.clauses],
      params: [...only.ids, ...sought.params],
      cost,
      ...(sought.clauses.length === 0 && { count: only.postings }),
    };
  }
  const postings = 'SELECT code FROM product_tags WHERE tag_id = ?';
  const compound = [
    base.flatMap(({ ids }) => ids.map(() => postings)).join(' UNION '),
    ...mergedIn.map(() => `INTERSECT ${postings}`),
    ...mergedOut.map(() => `EXCEPT ${postings}`),
  ].join(' ');
  return {
    from: `(${compound}) AS d`,
    clauses: sought.clauses,
    params: [...read.flatMap(({ ids }) => ids), ...sought.params],
    cost,
  };
}

/** Postings across `lists`. */
function postingsOf(lists: readonly PostingList[]): number {
  return lists.reduce((sum, { postings }) => sum + postings, 0);
}

/**
 * Every match, exact: what `matches` yields, or, with at most one include, of one tag, that
 * include's postings (every product, with none) less the union of the exclusions' postings within
 * them, whichever reads less. The subtraction reads an include's postings only where it merges
 * them. A list's summed postings count twice a product carrying two of its tags, so a list is
 * counted from the stream.
 */
function countMatches(
  handle: SqliteHandle,
  ranked: readonly PostingList[],
  excluded: readonly PostingList[],
  matches: MatchStream | undefined,
): number {
  const exactPostings = ranked.length === 0 || (ranked.length === 1 && ranked[0]?.ids.length === 1);
  if (exactPostings && excluded.length > 0) {
    const removed = matchStream(excluded, ranked, []);
    if (matches === undefined || removed.cost <= matches.cost) {
      return (ranked[0]?.postings ?? productCount(handle)) - streamCount(handle, removed);
    }
  }
  return matches === undefined ? productCount(handle) : streamCount(handle, matches);
}

/** How many codes `stream` yields. */
function streamCount(handle: SqliteHandle, stream: MatchStream): number {
  return (
    stream.count ??
    countOf(
      handle,
      `SELECT COUNT(*) AS n FROM ${stream.from}${whereOf(stream.clauses)}`,
      stream.params,
    )
  );
}

/** Every stored product. */
function productCount(handle: SqliteHandle): number {
  return countOf(handle, 'SELECT COUNT(*) AS n FROM products', []);
}

/**
 * Posting seeks on the product `code` names: per include, into each of its tags (`IN` for a list,
 * which any of them satisfies), and per excluded tag.
 */
function checks(
  code: string,
  included: readonly (readonly number[])[],
  excluded: readonly number[],
): Omit<MatchSource, 'from'> {
  const tagIn = (ids: readonly number[]) =>
    ids.length === 1 ? '= ?' : `IN (${ids.map(() => '?').join(', ')})`;
  return {
    clauses: [
      ...included.map(
        (ids) =>
          `EXISTS (SELECT 1 FROM product_tags i WHERE i.tag_id ${tagIn(ids)} AND i.code = ${code})`,
      ),
      ...excluded.map(
        () => `NOT EXISTS (SELECT 1 FROM product_tags x WHERE x.tag_id = ? AND x.code = ${code})`,
      ),
    ],
    params: [...included.flat(), ...excluded],
  };
}

/** A search's constraints beyond its tags: a names match and per-100 nutrient bounds. */
interface ExtraConstraints {
  nutrients: readonly NutrientFilter[];
  text: string | undefined;
}

/** The SQL comparison each nutrient operator names: the whitelist interpolated into `WHERE`. */
const NUTRIENT_COMPARISONS = {
  lt: '<',
  lte: '<=',
  gt: '>',
  gte: '>=',
} as const satisfies Record<NutrientOperator, string>;

/** The partial index over the `product_search` column of `nutrient`. */
function nutrientIndexOf(nutrient: NutrientField): string {
  return nutrientIndexName(indexedNutrientKey(nutrient));
}

/** `<source>.<column> <op> ?` for one nutrient bound, its value compared as given. */
function nutrientClause(source: string, { nutrient, operator }: NutrientFilter): string {
  return `${source}.${indexedNutrientKey(nutrient)} ${NUTRIENT_COMPARISONS[operator]} ?`;
}

/**
 * The names match and nutrient bounds as checks on the product whose `products.rowid` is `rid`:
 * the match as membership in its rowids, which SQLite reads once per statement into a temporary
 * index, and the bounds against that product's `product_search` row, or against `source`'s
 * columns when `source` is that row already. Neither reads a `products` row.
 */
function extraChecks(
  rid: string,
  source: string | undefined,
  { text, nutrients }: ExtraConstraints,
): Omit<MatchSource, 'from'> {
  const clauses: string[] = [];
  const params: SqlValue[] = [];
  if (nutrients.length > 0) {
    if (source === undefined) {
      clauses.push(
        `EXISTS (SELECT 1 FROM product_search n WHERE n.rid = ${rid} AND ${nutrients.map((filter) => nutrientClause('n', filter)).join(' AND ')})`,
      );
    } else {
      clauses.push(...nutrients.map((filter) => nutrientClause(source, filter)));
    }
    params.push(...nutrients.map(({ value }) => value));
  }
  if (text !== undefined) {
    clauses.push(`${rid} IN (SELECT rowid FROM ${NAMES_FTS} WHERE ${NAMES_FTS} MATCH ?)`);
    params.push(text);
  }
  return { clauses, params };
}

/** Two sets of clauses, the first's before the second's, and their parameters in that order. */
function joinChecks(
  first: Omit<MatchSource, 'from'>,
  second: Omit<MatchSource, 'from'>,
): Omit<MatchSource, 'from'> {
  return {
    clauses: [...first.clauses, ...second.clauses],
    params: [...first.params, ...second.params],
  };
}

/**
 * The match stream of a search carrying a names match or nutrient bounds, driven by whichever of
 * its constraints selects the fewest products: the rarest include's postings, the names match (its
 * rowids, each mapped to its code by `product_search`), or a nutrient bound read from its partial
 * index; every other constraint is a check on each product the driver yields. With none of those
 * (no include, and no nutrient index to read a bound from), it reads every `product_search` row.
 * `undefined` when the driver selects nothing, so the search matches nothing.
 *
 * A bound is sized by counting its index range only up to the smallest other driver, so an
 * unselective bound costs no more than the driver chosen instead. The stream's codes arrive in
 * code order from postings and in rowid order otherwise; a postings cut orders them by sort key
 * either way.
 */
function constrainedStream(
  handle: SqliteHandle,
  ranked: readonly PostingList[],
  excluded: readonly PostingList[],
  extra: ExtraConstraints,
): MatchStream | undefined {
  const tagChecks = (code: string) =>
    checks(
      code,
      ranked.map(({ ids }) => ids),
      excluded.flatMap(({ ids }) => ids),
    );
  const [rarest, ...others] = ranked;
  let best:
    | { kind: 'scan'; size: number }
    | { kind: 'tags'; size: number; driver: PostingList }
    | { kind: 'text'; size: number; text: string }
    | { kind: 'nutrient'; size: number; at: number; driver: NutrientFilter } =
    rarest === undefined
      ? { kind: 'scan', size: Number.POSITIVE_INFINITY }
      : { kind: 'tags', size: rarest.postings, driver: rarest };
  if (extra.text !== undefined) {
    const textCount = countOf(
      handle,
      `SELECT COUNT(*) AS n FROM ${NAMES_FTS} WHERE ${NAMES_FTS} MATCH ?`,
      [extra.text],
    );
    if (textCount === 0) return;
    if (textCount < best.size) best = { kind: 'text', size: textCount, text: extra.text };
  }
  const indexed = presentIndexes(
    handle,
    extra.nutrients.map(({ nutrient }) => nutrientIndexOf(nutrient)),
  );
  for (const [at, filter] of extra.nutrients.entries()) {
    const index = nutrientIndexOf(filter.nutrient);
    if (!indexed.has(index)) continue;
    const cap = Number.isFinite(best.size) ? best.size : -1;
    const size = countOf(
      handle,
      `SELECT COUNT(*) AS n FROM (SELECT 1 FROM product_search d INDEXED BY ${index} WHERE ${nutrientClause('d', filter)} LIMIT ?)`,
      [filter.value, cap],
    );
    if (size === 0) return;
    if (size < best.size) best = { kind: 'nutrient', size, at, driver: filter };
  }

  switch (best.kind) {
    case 'tags': {
      const base = matchStream([best.driver], others, excluded);
      const checked = extraChecks('r.rowid', undefined, extra);
      return {
        // The covering primary-key index gives each code's rowid without its row.
        from: `${base.from} CROSS JOIN products r ON r.code = d.code`,
        clauses: [...base.clauses, ...checked.clauses],
        params: [...base.params, ...checked.params],
        cost: base.cost + best.size,
      };
    }
    case 'text': {
      const checked = joinChecks(
        tagChecks('d.code'),
        extraChecks('d.rid', 'd', { ...extra, text: undefined }),
      );
      return {
        from: `${NAMES_FTS} f CROSS JOIN product_search d ON d.rid = f.rowid`,
        clauses: [`${NAMES_FTS} MATCH ?`, ...checked.clauses],
        params: [best.text, ...checked.params],
        cost: best.size * (checked.clauses.length > 0 ? 2 : 1),
        ...(checked.clauses.length === 0 && { count: best.size }),
      };
    }
    case 'nutrient': {
      const { at, driver } = best;
      const rest = extra.nutrients.toSpliced(at, 1);
      const checked = joinChecks(
        tagChecks('d.code'),
        extraChecks('d.rid', 'd', { text: extra.text, nutrients: rest }),
      );
      return {
        from: `product_search d INDEXED BY ${nutrientIndexOf(driver.nutrient)}`,
        clauses: [nutrientClause('d', driver), ...checked.clauses],
        params: [driver.value, ...checked.params],
        cost: best.size * (checked.clauses.length > 0 ? 2 : 1),
        ...(checked.clauses.length === 0 && { count: best.size }),
      };
    }
    case 'scan': {
      const checked = joinChecks(tagChecks('d.code'), extraChecks('d.rid', 'd', extra));
      return {
        from: 'product_search d',
        clauses: checked.clauses,
        params: checked.params,
        cost: productCount(handle) * 2,
      };
    }
  }
}

/** Which of `names` the store holds as indexes. */
function presentIndexes(handle: SqliteHandle, names: readonly string[]): Set<string> {
  if (names.length === 0) return new Set();
  return new Set(
    handle
      .prepare<{ name: string }>(
        "SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify(names))
      .map(({ name }) => name),
  );
}

/**
 * How a page is cut, with the `FROM` source it reads. `walk` reads the sort key's index in search
 * order (or from its end), seeking every filter's postings for each product it passes, until it
 * reaches the page. `postings` reads the match stream and orders every match's sort key in a
 * temporary B-tree. `scan` orders every product that way: a search no include drives, on a store
 * that lacks the sort index.
 */
type CutPlan =
  | { from: string; kind: 'postings'; matches: MatchStream }
  | { from: string; kind: 'scan' | 'walk' };

/** What a cut's cost depends on. */
interface CutShape {
  column: SortColumn;
  /** The match stream the driving include leads; none without an include. */
  matches: MatchStream | undefined;
  /** Matches the cut reads, in the direction it reads them, through the end of the page. */
  need: number;
  /** Matches, exact, at least 1. */
  total: number;
}

/**
 * Picks the cheaper cut, in sort-index entries read. Matches spread evenly through the sort order
 * put a walk at `need × products ÷ total` entries; the postings cut costs what its stream reads,
 * plus every match's sort key at `MATCH_COST`. A store missing an index leaves the cuts that do
 * without it.
 */
function planCut(handle: SqliteHandle, shape: CutShape): CutPlan {
  const sortIndex = sortIndexName(shape.column);
  const present = presentIndexes(handle, [sortIndex, SORT_KEYS_INDEX]);
  const walk: CutPlan = { kind: 'walk', from: `products w INDEXED BY ${sortIndex}` };
  const { matches } = shape;
  if (matches === undefined) {
    return present.has(sortIndex) ? walk : { kind: 'scan', from: 'products w' };
  }
  const keyed = present.has(SORT_KEYS_INDEX);
  /**
   * CROSS JOIN keeps the stream the outer loop: left to choose, the planner may walk a sort
   * index, and it reads sort keys from the product row unless told the index that holds them.
   */
  const postings: CutPlan = {
    kind: 'postings',
    from: `${matches.from} CROSS JOIN products w${keyed ? ` INDEXED BY ${SORT_KEYS_INDEX}` : ''} ON w.code = d.code`,
    matches,
  };
  if (!present.has(sortIndex)) return postings;
  // MAX(rowid) bounds the product count from above in one seek; COUNT(*) reads every row.
  const products =
    handle.prepare<{ last: number | null }>('SELECT MAX(rowid) AS last FROM products').get()
      ?.last ?? 0;
  const walkCost = (shape.need * products) / shape.total;
  const postingsCost = matches.cost + shape.total * (keyed ? MATCH_COST.indexed : MATCH_COST.row);
  return walkCost <= postingsCost ? walk : postings;
}

/** ` WHERE` over `clauses`, or nothing for none. */
function whereOf(clauses: readonly string[]): string {
  return clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
}

/** A filter's `tags.key`s, one per distinct value, sorted; none for an empty list. */
function storedKeys({ facet, value }: MirrorTagFilter): string[] {
  const values = typeof value === 'string' ? [value] : value;
  return [...new Set(values.map((v) => mirrorTagKey(facet, toStoredTag(facet, v))))].sort();
}

/**
 * `tags.id` of each key the store holds; a key it lacks has no entry. One seek per key keeps the
 * plan off the statistics: given `ANALYZE` figures for a small `tags` table, the planner answers an
 * `IN (json_each)` list with a scan.
 */
function tagIds(handle: SqliteHandle, keys: readonly string[]): Map<string, number> {
  const select = handle.prepare<{ id: number }>('SELECT id FROM tags WHERE key = ?');
  const ids = new Map<string, number>();
  for (const key of keys) {
    // bun:sqlite answers a miss with null, better-sqlite3 with undefined.
    const row = select.get(key);
    if (row != null) ids.set(key, row.id);
  }
  return ids;
}

/** Products carrying the tag: a range scan of its postings. */
function postingCount(handle: SqliteHandle, tagId: number): number {
  return countOf(handle, 'SELECT COUNT(*) AS n FROM product_tags WHERE tag_id = ?', [tagId]);
}

/** Runs a `SELECT COUNT(*) AS n …`, which yields exactly one row. */
function countOf(handle: SqliteHandle, sql: string, params: readonly SqlValue[]): number {
  return handle.prepare<{ n: number }>(sql).get(...params)?.n ?? 0;
}

/**
 * The `values` (canonical, as `MirrorTagFilter.value` is) some stored product carries under
 * `facet`, in the order given; empty when none is. A brand is held when any of its keys is, and a
 * search sends the mirror those keys as one any-of filter. Per value, one `tags` seek and one
 * posting seek: a `tags` row is not enough, since the ingester keeps the row of a tag whose last
 * product has left.
 */
export async function heldTags(
  store: MirrorReader,
  facet: MirrorTagFacet,
  values: readonly string[],
): Promise<string[]> {
  const handle = await store.raw();
  const held = handle.prepare<{ held: number }>(
    'SELECT EXISTS (SELECT 1 FROM product_tags WHERE tag_id = (SELECT id FROM tags WHERE key = ?)) AS held',
  );
  return values.filter(
    (value) => held.get(mirrorTagKey(facet, toStoredTag(facet, value)))?.held === 1,
  );
}
