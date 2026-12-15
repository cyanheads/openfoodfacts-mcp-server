/**
 * @fileoverview Tells a taxonomy tag value that names one tag from one that asks for something else.
 * `/api/v2/search` strips `<…>` from a `*_tags` parameter and trims it, then reads each comma as
 * "and", a leading `-` as "without this tag", and each `|` as "or" (`add_params_to_query` in
 * `lib/ProductOpener/Display.pm`), while a tag ID built from the same text drops those characters.
 * Pure text, no service dependency.
 * @module services/taxonomy/tag-operators
 */

import { LANGUAGE_PREFIX, namesTag, tagIdOf } from './tag-id.js';

/**
 * Marks that read as "not" in front of a name and that a tag ID drops, so a value led by one would
 * select the tag it asks to leave out. A Unicode minus or hyphen (U+2212, U+2010) is no such mark:
 * a tag ID keeps it, so the value names an unknown tag and matches nothing.
 */
const NEGATION_MARK = /[-–—!¬]/;

/** The negation marks in front of a name, with the spaces and invisible characters among them. */
const NEGATION_LEAD = /^[\s\p{Cc}\p{Default_Ignorable_Code_Point}!¬–—-]+/u;

/** Invisible characters a tag ID keeps some of, such as a word joiner. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu;

/** A comma or bar with another language-prefixed tag ID after it, negated or not. */
const LISTED_ID = /[,|][\s\p{Cc}\p{Default_Ignorable_Code_Point}!¬–—-]*[a-z]{2}:/iu;

/**
 * A leading hyphen, which `/api/v2/search` reads as "without this tag". U+0085 is whitespace to
 * Product Opener's trim and not to JavaScript's, so it can stand in front of the hyphen.
 */
const LEADING_HYPHEN = /^[\s\u0085]*-/;

/**
 * Whether `/api/v2/search` would split or cut a value, a brand in its exact form (`xx:<brand>!`)
 * too, so no request can name it as typed.
 */
export function breaksLiveSearch(value: string): boolean {
  return /[,|<>]/.test(value);
}

/** Whether `/api/v2/search` would strip, split, or negate `value` instead of reading it as one tag. */
export function holdsLiveSyntax(value: string): boolean {
  return LEADING_HYPHEN.test(value) || breaksLiveSearch(value);
}

/** The tags a value asks to require and to leave out, and whether any one of them would do. */
export type TagOperators = { include: string[]; exclude: string[]; anyOf: boolean };

/**
 * The name a leading negation mark stands in front of, or `undefined` when nothing negates `text`.
 * Whatever a tag ID drops can stand before the mark (`"-milk`, `,-milk`), since the mark is dropped
 * with it. A mark with a digit after it opens a percentage, as in the label "-50% de sucre".
 */
function negatedName(text: string): string | undefined {
  const mark = text.search(NEGATION_MARK);
  if (mark < 0 || tagIdOf(text.slice(0, mark).replace(INVISIBLE, ''), false) !== '') return;
  const name = text.slice(mark).replace(NEGATION_LEAD, '');
  return /^\p{Nd}/u.test(name) ? undefined : name;
}

/**
 * Reads a taxonomy value that is not one tag: one led by a negation mark (`-en:milk`, `–milk`), one
 * that lists tag IDs with a comma or bar (`en:a,en:b`), or one that negates a name after either
 * (`nuts,-milk`), a shape no taxonomy name has. Returns `undefined` for a value that is one tag,
 * other commas, bars, and hyphens included, since names hold them ("L-Glutamic acid, monosodium
 * salt").
 *
 * `negatedAfterPrefix` also reads a mark after the language prefix (`en:-milk`). A few stored tags
 * have that shape (`it:-schiacciatine`), so it is for a field whose value must never select what
 * it asks to leave out.
 */
export function readTagOperators(
  value: string,
  { negatedAfterPrefix = false } = {},
): TagOperators | undefined {
  /** The tag `text` leaves out, its language prefix kept, or `undefined` when it leaves none out. */
  const leftOut = (text: string): string | undefined => {
    const name = negatedName(text);
    const prefix = negatedAfterPrefix && LANGUAGE_PREFIX.exec(text)?.[0];
    if (name !== undefined || !prefix) return name;
    const prefixed = negatedName(text.slice(prefix.length));
    return prefixed && `${prefix}${prefixed}`;
  };

  /** Whether a name after a comma or bar is one to leave out: `nuts,-milk`, not `milk,-`. */
  const negatesLater = () =>
    value
      .split(/[,|]/)
      .slice(1)
      .some((part) => namesTag(leftOut(part) ?? ''));

  if (!LISTED_ID.test(value) && !negatesLater()) {
    const name = leftOut(value);
    return name === undefined ? undefined : { include: [], exclude: [name], anyOf: false };
  }

  const operators: TagOperators = { include: [], exclude: [], anyOf: value.includes('|') };
  for (const entry of value.split(',')) {
    const left = leftOut(entry.trim());
    for (const name of (left ?? entry).split('|')) {
      const alone = leftOut(name.trim());
      const tag = (alone ?? name).trim();
      if (!namesTag(tag)) continue;
      (left === undefined && alone === undefined ? operators.include : operators.exclude).push(tag);
    }
  }
  return operators;
}
