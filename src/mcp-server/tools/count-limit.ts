/**
 * @fileoverview The caller-sized counts: `limit` of off_browse_taxonomy and `page_size` of
 * off_search_products and off_get_prices. With OFF_CLAMP_LIMITS on, a count above what one call returns
 * is served at that cap, logged, and counted on `openfoodfacts.limit.clamped`, and the tool's notice
 * says so; off, the schema advertises its largest cap as `maximum` and rejects anything above it.
 * @module mcp-server/tools/count-limit
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { z } from '@cyanheads/mcp-ts-core';
import { ATTR_MCP_TOOL_NAME, createCounter } from '@cyanheads/mcp-ts-core/utils';
import { activeServerConfig } from '@/config/server-config.js';

interface CountInputOptions {
  /** The count a call that omits the field gets. */
  default: number;
  /** The field's description, which follows the switch. */
  describe: (clamping: boolean) => string;
  /** The field's name, for the refusals that name it. */
  field: 'limit' | 'page_size';
  /** The most any call returns, advertised and enforced only while not clamping. */
  max: number;
  /** The refusal of a count above `max`, naming every cap that can apply to the field. */
  overMax: string;
}

/**
 * Binds to the global meter on each `add`, so module scope is safe: it records once `createApp()`
 * has started telemetry, and is a no-op before.
 */
const clampedCounter = createCounter(
  'openfoodfacts.limit.clamped',
  'Tool calls whose count above the cap was served at the cap',
  '{calls}',
);

/** True while a count above a cap is served at the cap rather than rejected. */
export function clampsOverCap(): boolean {
  return activeServerConfig().clampLimits;
}

/**
 * A count input: a whole number from 1, whose `maximum` and description follow OFF_CLAMP_LIMITS on
 * every parse and every JSON Schema emission. Not `.int()`, which would advertise and enforce a
 * maximum of 2^53 - 1 on a value the handler clamps.
 */
export function countInput({
  field,
  max,
  default: fallback,
  overMax,
  describe,
}: CountInputOptions) {
  const whole = `Send ${field} as a whole number, not a fractional one.`;
  return (
    z
      .number()
      .multipleOf(1, whole)
      // multipleOf tolerates float noise (20.000000000000004). It stays for what it advertises; this
      // closes the gap, only where it passed, so 1.5 reports once.
      .refine(Number.isInteger, { error: whole, when: ({ issues }) => issues.length === 0 })
      .min(1)
      .check(({ value, issues }) => {
        if (clampsOverCap() || value <= max) return;
        issues.push({
          code: 'too_big',
          origin: 'number',
          maximum: max,
          inclusive: true,
          input: value,
          message: overMax,
        });
      })
      .default(fallback)
      .meta({
        get maximum() {
          return clampsOverCap() ? undefined : max;
        },
        get description() {
          return describe(clampsOverCap());
        },
      })
  );
}

/**
 * The count to serve: the caller's, or `cap` for a larger one, which logs one info line and adds 1
 * to `openfoodfacts.limit.clamped` for the tool. Disclosing the cut is the tool's, which knows what
 * the next call is. Call it once per tool call, before any upstream request.
 */
export function serveCount(
  ctx: Context,
  { tool, requested, cap }: { tool: string; requested: number; cap: number },
): number {
  if (requested <= cap) return requested;
  ctx.log.info('Count above the cap served at the cap', { tool, requested, served: cap });
  clampedCounter.add(1, { [ATTR_MCP_TOOL_NAME]: tool });
  return cap;
}
