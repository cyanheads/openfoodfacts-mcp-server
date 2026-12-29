/**
 * @fileoverview Tests for the tool surface the server registers, read as `tools/list` advertises
 * it: each definition's schema structure pinned to a snapshot, and the description rules every tool
 * shares — no sentence twice within one tool, and no per-100 g figure without its per-100 ml clause.
 * @module tests/mcp-server/tools/definitions/index.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { AnyToolDefinition } from '@cyanheads/mcp-ts-core/tools';
import { describe, expect, it } from 'vitest';
import { allToolDefinitions } from '@/mcp-server/tools/definitions/index.js';

const TOOLS: readonly AnyToolDefinition[] = allToolDefinitions;

/** A tool's advertised input and output JSON Schemas, the output carrying its enrichment fields. */
function advertisedSchemas(def: AnyToolDefinition): { input: unknown; output: unknown } {
  const output = def.enrichment ? def.output.extend(def.enrichment) : def.output;
  return {
    input: z.toJSONSchema(def.input, { io: 'input' }),
    output: z.toJSONSchema(output),
  };
}

/** `node` with every string `description` key removed at any depth: the schema's structure. */
function withoutDescriptions(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutDescriptions);
  if (node === null || typeof node !== 'object') return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key, value]) => !(key === 'description' && typeof value === 'string'))
      .map(([key, value]) => [key, withoutDescriptions(value)]),
  );
}

/**
 * Every description a tool advertises, each with the property it describes: the tool description,
 * each schema description, and each error `when`, which the framework prints as the description of
 * `error.data.reason`. A description under `items`, a union option, or a map value belongs to the
 * property that holds it.
 */
function describedTexts(def: AnyToolDefinition): { key: string; text: string }[] {
  const found: { key: string; text: string }[] = [{ key: '', text: def.description }];
  const walk = (node: unknown, key: string): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, key);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    for (const [name, value] of Object.entries(node)) {
      if (name === 'description' && typeof value === 'string') found.push({ key, text: value });
      else if (name === 'properties' && value !== null && typeof value === 'object') {
        for (const [property, child] of Object.entries(value)) walk(child, property);
      } else walk(value, key);
    }
  };
  const { input, output } = advertisedSchemas(def);
  walk(input, '');
  walk(output, '');
  for (const { when } of def.errors ?? []) found.push({ key: '', text: when });
  return found;
}

/** Sentence breaks: after a full stop before a capital, quote, or bracket, but never after "e.g.". */
const SENTENCE_BREAK = /(?<!\be\.g\.|\bi\.e\.)(?<=[.!?])\s+(?=[A-Z"([])/;

/**
 * A sentence as two repeats of it compare: lowercased, with every unit word replaced and, on a
 * nutrient field (a key ending in `_100g` or `_serving`), the nutrient its key names
 * (`saturated_fat_100g` names "saturated fat"), so a sentence restated field by field under each
 * nutrient's name counts as one sentence.
 */
function comparable(sentence: string, key: string): string {
  const nutrient = /^(.+?)(?:_prepared)?_(?:100g|serving)$/.exec(key)?.[1];
  let text = sentence.toLowerCase();
  for (const word of nutrient?.split('_') ?? []) {
    text = text.replace(new RegExp(`\\b${word}\\b`, 'g'), '<n>');
  }
  return text.replace(/\b(?:grams|kcal|kilocalories)\b/g, '<u>');
}

/** A field's own nutrient name and unit and nothing more ("Saturated fat in grams."), free to repeat. */
const NUTRIENT_LABEL = /^[A-Z][a-z]+(?: [a-z]+)*,? in (?:grams|kcal)\.$/;

/** The sentences a tool advertises more than once, apart from bare nutrient labels. */
function repeatedSentences(def: AnyToolDefinition): string[] {
  const groups = new Map<string, string[]>();
  for (const { key, text } of describedTexts(def)) {
    for (const raw of text.split(SENTENCE_BREAK)) {
      const sentence = raw.trim();
      if (sentence === '') continue;
      const id = comparable(sentence, key);
      groups.set(id, [...(groups.get(id) ?? []), sentence]);
    }
  }
  return [...groups.values()]
    .filter((group) => group.length > 1 && !group.every((s) => NUTRIENT_LABEL.test(s)))
    .map((group) => `${group.length}× ${group[0]}`);
}

/**
 * A per-100 g claim with no per-100 ml clause after it, in any spelling of the unit ("100g",
 * "100 g", "100-g", "100 grams"). Field names such as `sugars_100g` pass.
 */
const BARE_PER_100_G = /(?<![_\d])100[ -]?g(?:rams?)?\b(?!, or per 100 ml for liquids)/i;

describe('the advertised tool surface (#108)', () => {
  it('registers the five tools', () => {
    expect(TOOLS.map(({ name }) => name)).toEqual([
      'off_get_product',
      'off_search_products',
      'off_compare_products',
      'off_browse_taxonomy',
      'off_get_prices',
    ]);
  });

  it('keeps every tool schema structure pinned to the snapshot', async () => {
    const structure = Object.fromEntries(
      TOOLS.map((def) => {
        const { input, output } = advertisedSchemas(def);
        return [
          def.name,
          {
            input: withoutDescriptions(input),
            output: withoutDescriptions(output),
            errors: (def.errors ?? []).map(({ reason, code }) => ({ reason, code })),
          },
        ];
      }),
    );
    // `.snap`, not `.json`: Biome formats every JSON file under tests/ and would rewrap this one.
    await expect(`${JSON.stringify(structure, null, 2)}\n`).toMatchFileSnapshot(
      './__snapshots__/tool-structure.snap',
    );
  });

  it('reads a description stripped from any depth as structure, and keeps a property named description', () => {
    expect(
      withoutDescriptions({
        description: 'Gone.',
        properties: {
          description: { type: 'string', description: 'Gone too.' },
          rows: { items: [{ type: 'number', description: 'And this.' }] },
        },
      }),
    ).toEqual({
      properties: { description: { type: 'string' }, rows: { items: [{ type: 'number' }] } },
    });
  });

  it.each(TOOLS.map((def) => [def.name, def] as const))(
    '%s advertises no sentence twice, apart from a field’s own nutrient name and unit',
    (_, def) => {
      expect(repeatedSentences(def)).toEqual([]);
    },
  );

  it('counts a sentence restated under each nutrient’s name as one sentence, and a bare label as none', () => {
    const def = {
      ...TOOLS[0],
      description: 'One.',
      errors: [],
      enrichment: undefined,
      input: z.object({}),
      output: z.object({
        fat_100g: z
          .number()
          .describe('Total fat in grams. Absent when Open Food Facts has no fat figure.'),
        sugars_100g: z
          .number()
          .describe('Total sugars in grams. Absent when Open Food Facts has no sugars figure.'),
        prepared: z.object({ fat_100g: z.number().describe('Total fat in grams.') }),
      }),
    } as unknown as AnyToolDefinition;
    expect(repeatedSentences(def)).toEqual(['2× Absent when Open Food Facts has no fat figure.']);
  });

  it('splits sentences at a full stop, but not inside "e.g."', () => {
    expect('A tag (e.g. "en:milk"). Next one.'.split(SENTENCE_BREAK)).toEqual([
      'A tag (e.g. "en:milk").',
      'Next one.',
    ]);
  });

  it('flags every spelling of a bare per-100 g claim, and only those', () => {
    for (const bare of [
      'per 100g',
      'per 100 g',
      'per 100-g',
      'per-100 g',
      'per 100 grams',
      'per 100 gram',
      'per 100 Grams',
    ]) {
      expect(bare).toMatch(BARE_PER_100_G);
    }
    for (const qualified of [
      'per 100 g, or per 100 ml for liquids',
      'per 100 grams, or per 100 ml for liquids',
      'sugars_100g',
      '1100 g',
      '100 ml',
    ]) {
      expect(qualified).not.toMatch(BARE_PER_100_G);
    }
  });

  it.each(TOOLS.map((def) => [def.name, def] as const))(
    '%s never says per 100 g alone in any advertised description (#51)',
    (_, def) => {
      for (const { text } of describedTexts(def)) expect(text).not.toMatch(BARE_PER_100_G);
    },
  );
});
