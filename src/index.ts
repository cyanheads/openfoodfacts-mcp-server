#!/usr/bin/env node
/**
 * @fileoverview openfoodfacts-mcp-server MCP server entry point.
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';
import { allToolDefinitions } from './mcp-server/tools/definitions/index.js';
import {
  startMirrorRefreshSchedule,
  stopMirrorRefreshSchedule,
} from './services/mirror/mirror-scheduler.js';
import { closeMirrorStore } from './services/mirror/mirror-store.js';
import { initOpenFoodFactsService } from './services/openfoodfacts/openfoodfacts-service.js';
import { initOpenPricesService } from './services/openprices/openprices-service.js';
import { initTaxonomyService } from './services/taxonomy/taxonomy-service.js';

await createApp({
  name: 'openfoodfacts-mcp-server',
  title: 'openfoodfacts-mcp-server',
  tools: allToolDefinitions,
  skills: 'skills',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  instructions:
    'Open Food Facts covers over 3 million crowd-sourced packaged foods. Use off_get_product for one barcode (4–40 digits). To find a barcode, use off_search_products with a name, tags, store or packager code. Start with off_browse_taxonomy when you have a category or label and need its tag ID. Use off_compare_products to compare nutrition and off_get_prices for shelf and receipt observations by barcode or exact category. Keep currencies and units separate. Missing data leaves the answer unknown, including whether a product is available or an allergen is present. A barcode can identify a withdrawn product or a record in a sister database. For prepared-only nutrition, stored_as_sold reports the separate read of stored figures. Nutri-Score, NOVA and Green-Score are computed from contributor records and can have regional caveats. No key required. Cite Open Food Facts and, for prices, Open Prices under ODbL 1.0.',
  sessionMode: 'stateless',
  async setup() {
    initOpenFoodFactsService();
    initOpenPricesService();
    initTaxonomyService();
    await startMirrorRefreshSchedule();
  },
  async teardown() {
    await stopMirrorRefreshSchedule();
    await closeMirrorStore();
  },
});
