/**
 * @fileoverview Seam tests for the caller-sized counts (`limit`, `page_size`): what each setting of
 * OFF_CLAMP_LIMITS advertises, accepts, and rejects, and what serving a count at its cap records.
 * The tools' own suites prove only that each is wired to this module.
 * @module tests/mcp-server/tools/count-limit.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const add = vi.hoisted(() => vi.fn());
vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
  createCounter: () => ({ add }),
}));

/** Load the framework dependency graph during collection, outside an individual test's deadline. */
beforeAll(async () => {
  await import('@/mcp-server/tools/count-limit.js');
}, 60_000);

/** The module and the config it reads, parsed with OFF_CLAMP_LIMITS at `value`. */
async function load(value: string | undefined) {
  vi.resetModules();
  vi.stubEnv('OFF_CLAMP_LIMITS', value);
  const { z } = await import('@cyanheads/mcp-ts-core');
  const { getServerConfig } = await import('@/config/server-config.js');
  const { countInput, serveCount } = await import('@/mcp-server/tools/count-limit.js');
  getServerConfig();
  const schema = z.object({
    limit: countInput({
      field: 'limit',
      max: 200,
      default: 20,
      overMax: 'limit is at most 200.',
      describe: (clamping) => (clamping ? 'Clamps at 200.' : 'At most 200.'),
    }),
  });
  return { schema, serveCount, json: () => z.toJSONSchema(schema, { io: 'input' }) };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  add.mockClear();
});

describe('countInput while clamping', () => {
  it('advertises a whole number from 1 with no maximum', async () => {
    const { json } = await load(undefined);
    expect(JSON.parse(JSON.stringify(json())).properties.limit).toStrictEqual({
      type: 'number',
      multipleOf: 1,
      minimum: 1,
      default: 20,
      description: 'Clamps at 200.',
    });
  });

  it.each([[1], [200], [201], [1e20]])('accepts %j', async (limit) => {
    const { schema } = await load('true');
    expect(schema.parse({ limit })).toEqual({ limit });
  });

  it('fills in the default', async () => {
    const { schema } = await load(undefined);
    expect(schema.parse({})).toEqual({ limit: 20 });
  });
});

describe('countInput while rejecting', () => {
  it('advertises the cap and the other description', async () => {
    const { json } = await load('false');
    expect(JSON.parse(JSON.stringify(json())).properties.limit).toStrictEqual({
      type: 'number',
      multipleOf: 1,
      minimum: 1,
      maximum: 200,
      default: 20,
      description: 'At most 200.',
    });
  });

  it('accepts the cap and rejects one above it in the given words', async () => {
    const { schema } = await load('false');
    expect(schema.parse({ limit: 200 })).toEqual({ limit: 200 });
    expect(schema.safeParse({ limit: 201 }).error?.issues).toMatchObject([
      { code: 'too_big', maximum: 200, path: ['limit'], message: 'limit is at most 200.' },
    ]);
  });
});

describe.each(['true', 'false'])('countInput with OFF_CLAMP_LIMITS=%s', (value) => {
  it.each([[1.5], [20.000000000000004]])('rejects %j once, as a fraction', async (limit) => {
    const { schema } = await load(value);
    expect(schema.safeParse({ limit }).error?.issues.map(({ message }) => message)).toEqual([
      'Send limit as a whole number, not a fractional one.',
    ]);
  });

  it.each([[0], [-1]])('rejects %j', async (limit) => {
    const { schema } = await load(value);
    expect(schema.safeParse({ limit }).success).toBe(false);
  });
});

describe('serveCount', () => {
  it('serves a count at or under the cap as given, recording nothing', async () => {
    const { serveCount } = await load(undefined);
    const ctx = createMockContext();
    const info = vi.spyOn(ctx.log, 'info');
    expect(serveCount(ctx, { tool: 'off_browse_taxonomy', requested: 200, cap: 200 })).toBe(200);
    expect(info).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it('serves a larger one at the cap, logged and counted for the tool', async () => {
    const { serveCount } = await load(undefined);
    const ctx = createMockContext();
    const info = vi.spyOn(ctx.log, 'info');
    expect(serveCount(ctx, { tool: 'off_browse_taxonomy', requested: 1e20, cap: 200 })).toBe(200);
    expect(info).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      tool: 'off_browse_taxonomy',
      requested: 1e20,
      served: 200,
    });
    expect(add).toHaveBeenCalledExactlyOnceWith(1, { 'mcp.tool.name': 'off_browse_taxonomy' });
  });
});
