# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.8.0](changelog/0.8.x/0.8.0.md) — 2026-12-29 · ⚠️ Breaking

Sort foods by Nutri-Score or Green-Score points, resolve food tags across languages and compare barcode prices in one currency.

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-12-29

Adds off_get_prices for prices recorded in Open Prices. Searches filter by store and packager code, count tags in facets, show allergens beside each match and leave out withdrawn products.

## [0.6.1](changelog/0.6.x/0.6.1.md) — 2026-12-26

Equivalent barcode spellings share a comparison slot. Search notices explain when stop words may leave the match count unchanged.

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-12-15 · ⚠️ Breaking

Grade counts across all matches, text-search pages up to 1,000 rows, offset paging for taxonomy lookups, and one tag per filter value. Breaking: text searches at page_size above 100 repage, and tag values that list or negate tags, or hold no letter or digit, are refused.

## [0.5.2](changelog/0.5.x/0.5.2.md) — 2026-12-13

Multilingual search, ingredient origins and NOVA markers

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-11-30 · 🛡️ Security

off_search_products answers query and nutrient_filters searches from the local mirror, filters to records with an ingredient list via ingredients_entered, and gets its own text-search rate limit; taxonomy lookups work against search-a-licious 2.x again.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-11-24 · ⚠️ Breaking

off_search_products text searches work again on search-a-licious 2.x; brand spellings and Open Food Facts brand synonyms match on the mirror, live, and text paths; mirror freshness notes bound computed values and removals. outside_constraints is removed.

## [0.4.5](changelog/0.4.x/0.4.5.md) — 2026-11-24

off_get_product returns the ingredients text in every language with the label photos, score points, and record dates; off_search_products rows add quantity, completeness, and dates and the text index is dated; brand names with accents match; total carbohydrates are reported as their own nutrient.

## [0.4.4](changelog/0.4.x/0.4.4.md) — 2026-11-08

Grade filters take one value or a list and gain a Green-Score filter, off_search_products filters by ingredient, off_get_product returns generic_name and nutrient_levels, pages hold up to 100 results, and off_browse_taxonomy lists the tag a term names first.

## [0.4.3](changelog/0.4.x/0.4.3.md) — 2026-11-02

Fixes the local mirror citing a `mirror_as_of` newer than rows a full reload had already rewritten to an older export, and refuses a full load that stamped no product instead of sweeping the whole store.

## [0.4.2](changelog/0.4.x/0.4.2.md) — 2026-11-01

Adds an optional local mirror of the Open Food Facts export that serves barcode reads and tag-only searches, reads a record's stored as-sold figures when a product read returns only prepared ones, and names why a taxonomy lookup failed, with the wait in whole seconds.

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-10-30

Checks every nutrient-filtered row against the caller bounds, caps each read with a total retry deadline, treats a flagged search timeout and a dropped connection as declared failures, labels prepared figures on product reads, adds prepared and carbohydrate figures to comparisons, and returns up to 200 taxonomy tags.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-10-28

Publishes the openfoodfacts-guide Agent Skill over MCP, renders search notices as block quotes with escaped caller text, and moves to mcp-ts-core 0.13.18 (MCP SDK 2.4; a 0.13.16 HTTP per-request memory leak fixed).

## [0.3.9](changelog/0.3.x/0.3.9.md) — 2026-10-25

Product text and images render through the shared Markdown helpers.

## [0.3.8](changelog/0.3.x/0.3.8.md) — 2026-10-13

Open Food Facts read fixes: text search treats punctuation inside a word as part of it, malformed upstream bodies fail as retryable upstream_error, liquids are labeled per 100 ml, and over-cap page_size, barcodes, and limit are served bounded instead of rejected.

## [0.3.7](changelog/0.3.x/0.3.7.md) — 2026-10-08

Moves to mcp-ts-core 0.13.14: tool calls repair numeric and boolean strings, lone strings for lists, and integers sent for strings, error results carry their request ID, and the registry's HTTP install entry now starts the HTTP transport.

## [0.3.6](changelog/0.3.x/0.3.6.md) — 2026-09-22

off_search_products now requires every query word to match across 31 languages, gains allergen/trace exclusions and a vegan/vegetarian/palm-oil filter, and off_get_product accepts the full range of barcodes Open Food Facts serves.

## [0.3.5](changelog/0.3.x/0.3.5.md) — 2026-09-22

The HTTP status now decides retryability, off_get_product carries nested sub-ingredients up to three levels, off_browse_taxonomy ranks the exact-term tag first, and four output descriptions are corrected.

## [0.3.4](changelog/0.3.x/0.3.4.md) — 2026-09-17

Field-subset dependency expansion, three new product fields, escaped Markdown rendering, per-request rate-limit charging, and a trimmed error-data contract on off_get_product.

## [0.3.3](changelog/0.3.x/0.3.3.md) — 2026-09-17

Canonical taxonomy IDs, numeric nutrient search filters, text-index freshness disclosure, and exhausted-page detection on off_search_products.

## [0.3.2](changelog/0.3.x/0.3.2.md) — 2026-08-24

Adopt @cyanheads/mcp-ts-core ^0.12.3 with SDK v2, MCP 2026-07-28 compatibility, and strict rejection of unknown root input keys.

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-07-26

OFF_RATE_LIMIT_PRODUCT now defaults to 15/min, the per-IP ceiling Open Food Facts publishes for product reads, down from a default that permitted 6.6x that rate.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-07-26

off_browse_taxonomy resolves search terms against the live Open Food Facts taxonomy instead of a 79-entry embedded list, and nova_groups tag IDs are now bare digits that round-trip into off_search_products.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-07-26 · ⚠️ Breaking

BREAKING: off_get_product drops the unreachable found field and makes product required. Nutriments now cover every upstream nutrient via additional_100g/additional_serving, per-serving figures carry serving_size, and format() reaches full parity with structuredContent.

## [0.1.10](changelog/0.1.x/0.1.10.md) — 2026-07-26

Add allergens_tag/additives_tag search filters, correct the brands_tag exact-match description, and stop reporting the text backend's clipped 10,000-result count as an exact total.

## [0.1.9](changelog/0.1.x/0.1.9.md) — 2026-07-26

Declare typed reasons (upstream_error, upstream_timeout, upstream_rejected, rate_limited) across the service layer, split off_compare_products failures from not_found, pre-flight the text-search 10k-result window, and adopt mcp-ts-core ^0.11.0.

## [0.1.8](changelog/0.1.x/0.1.8.md) — 2026-07-05

Combine free-text queries with tag filters in off_search_products via a single search-a-licious Lucene query, escape free text against injection, rewrite tool descriptions to drop implementation details, and derive USER_AGENT from package.json.

## [0.1.7](changelog/0.1.x/0.1.7.md) — 2026-07-05

Fix off_search_products score-filter query params, off_browse_taxonomy false truncation on filtered searches, and off_get_product field-subset rendering; adopt mcp-ts-core ^0.10.12, clearing a transitive js-yaml DoS advisory.

## [0.1.6](changelog/0.1.x/0.1.6.md) — 2026-06-20

Adopt @cyanheads/mcp-ts-core ^0.10.9: two new static devcheck guards (dependency specifiers, plugin marketplace manifests), re-synced vendored skills, and dependency refresh.

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-06-15

Run the release:github script under bun instead of tsx, which is not installed.

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-06-12

Adopt @cyanheads/mcp-ts-core ^0.10.6: truncation disclosure on search and taxonomy, explicit server identity, MCPB bundle hardening, and Docker healthcheck.

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-06-04

off_search_products: add sort_by parameter and ecoscore_grade (Green-Score) to search result rows.

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-06-02

Adopt @cyanheads/mcp-ts-core ^0.9.21 — per-request log context fix, secret-stripped error messages, and fail-fast retry behavior.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-05-30

Public hosted endpoint at https://openfoodfacts.caseyjhand.com/mcp — connect via Streamable HTTP without installing.

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-05-30

Initial release — 4 tools for barcode lookup, product search, side-by-side comparison, and taxonomy browsing across the Open Food Facts database (3M+ products, keyless, ODbL 1.0).
