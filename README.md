<div align="center">
  <h1>@cyanheads/openfoodfacts-mcp-server</h1>
  <p><b>Look up packaged foods by barcode, search by ingredients or nutrition, compare products, browse food tags, and check reported prices from Open Prices. STDIO or Streamable HTTP.</b>
  <div>5 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.8.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/openfoodfacts-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/openfoodfacts-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/openfoodfacts-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0%2B-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/openfoodfacts-mcp-server/releases/latest/download/openfoodfacts-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22openfoodfacts-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fopenfoodfacts-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://openfoodfacts.caseyjhand.com/mcp](https://openfoodfacts.caseyjhand.com/mcp)

</div>

---

## Overview

Look up packaged foods in [Open Food Facts](https://world.openfoodfacts.org/) by barcode, name or ingredient. Compare nutrition across packs, inspect the evidence behind a grade and check recorded shelf and receipt prices from [Open Prices](https://prices.openfoodfacts.org/).

### Tools

| Tool | Description |
|:-----|:------------|
| `off_get_product` | Read ingredients, allergens and traces, nutrition, packaging parts, score components, quality checks, stores and packager marks by barcode |
| `off_search_products` | Find foods by name, tag, store, packager mark or nutrient threshold (per 100 g, or per 100 ml for liquids). Rank by score and count grades and tags across the matches |
| `off_compare_products` | Compare up to 10 products per call by barcode on nutrition (per 100 g, or per 100 ml for liquids), Nutri-Score, NOVA, and Green-Score |
| `off_browse_taxonomy` | Resolve a term to a tag ID, inspect related tags and check additive classifications |
| `off_get_prices` | Look up prices by barcode or exact produce category and summarize a barcode’s prices in one currency |

### Skills

| Skill | Description |
|:------|:------------|
| `openfoodfacts-guide` | Judgment for calling the tools: allergy checks that never overclaim, choosing among a product's barcodes, where tag IDs come from, grade ranges, free-from searches, price comparisons and request budgets. Served over MCP as `skill://openfoodfacts-guide/SKILL.md` and shipped in the plugin, npm package, and `.mcpb` bundle. |

## Capability reference

### `off_get_product` <sub>tool</sub>

- `barcode` is 4–40 digits after any leading zeros; whitespace and invisible characters are removed first (always at the ends, between digits when 14 digits or fewer remain), so `3 017620 422003` reads as `3017620422003`, and the response echoes the digits; optional `fields` trims the response and pulls in what a field depends on (`nutriments` brings the serving size, quantity, and unit, and `serving_quantity` and `serving_quantity_unit` each bring the other plus the serving size; `ingredients_text` and `ingredients_text_languages` each bring `lang`, and `nova_markers` brings `nova_group`), with `requested_fields` echoing what was fetched
- Returns `product_name` and `generic_name` (what the product is, in its main language), ingredients (raw text in the record's main language, named by `lang`, which can be a contributor's translation; `ingredients_text_languages` with the text in every language entered; the `image_ingredients_url` and `image_nutrition_url` label photos to check it against; and a parsed tree up to three levels deep with `percent` and `percent_estimate`), `allergens_tags`, `traces_tags`, `additives_tags`, `ingredients_analysis_tags` (vegan, vegetarian, palm-oil verdicts), `nutriscore_grade` with `nutriscore_score` (the points behind it, which rank products of one kind only), `nova_group` with `nova_markers`, `ecoscore_grade` (Green-Score) with `ecoscore_score`, `nutrient_levels` (Open Food Facts' low, moderate, or high for fat, saturated fat, sugars, and salt, with a `basis` of `as_sold` or `prepared` naming the figures it judged; `fields: ["nutrient_levels"]` brings `nutriments` for that reason), `nutriments` (per serving, and per 100 g, or per 100 ml for liquids; `carbohydrates_100g` and the separate `carbohydrates_total_100g`, which includes fiber, are different nutrients and never derived from each other), category/label/packaging/origin/country tags, `image_url`, `completeness` (it can exceed 1), and `last_modified` and `created` as ISO 8601 times
- `nutriments.modifiers` maps a nutrient, spelled as `additional_100g` spells it (`energy_kcal`, `saturated_fat`, `sugars_prepared`), to the modifier Open Food Facts stores with its figures: `~` (about: entered that way, traces recorded as 0, estimated, or computed) or a bound from the label (`<`, `≤`, `>`, `≥`), where the figure is the limit and not the amount. One entry covers the per-100 and per-serving figures, and the text prints it before the number (`<0.5g`). A figure with no entry is as entered; a nutrient marked as having no figure (`-`) is left out
- Each ingredient's `percent` is the share Open Food Facts parsed. It can rescale a nested share or derive it from grams. The estimate is independent. For example, `13% (~13.5%)` gives the parsed share first. Check the label photo for the printed figure
- `nova_markers` lists the group, source and tag of each marker, including groups below the final classification. An empty list means Open Food Facts reported no markers. An omitted field gives no answer
- Request `nutriscore_components` to see how each input contributed to the score. This also selects the grade and points. A missing input value can still have zero points. The scoring class, when known, distinguishes water, other beverages, cheese, red meat, fats/oils/nuts/seeds and general foods.
- Selecting `nutriscore_grade` also requests `nutriscore_version` and `nutriscore_grade_2021`. Compare the two grades before attributing a difference on the pack to a data error.
- Request `ecoscore_components` for the basis of a known Green-Score, its world adjustments and warnings, and France’s points when available. The Agribalyse figure `co2_total` is a category average in kg CO₂e per kg of food. The reported score accounts for bonus caps.
- `packaging_components` lists the recorded parts in order. The free-text `packaging_tags` can disagree. Multiply either measured or specified grams per empty unit by the recorded number of units for that part. An empty list means no parts were entered. `packaging_complete` is the contributor’s completeness flag.
- `data_quality_tags` also selects `data_quality_errors_tags` and `data_quality_warnings_tags`. Either severity can be requested separately. An explicit empty array means no entries were reported in that group. An omitted list is unknown.
- `traces_tags: ["en:none"]` means the label states no traces. An empty array means no trace data was entered. A missing food record fails as `not_found`. When the barcode belongs to a sister database, `data.product_type` names the type, such as `beauty`. On an ordinary miss, `check_digit_valid: false` flags a GS1 mismatch on 12–14 digits. Reread the entire code. A match is always returned, even when the check digit fails.
- `taken_off_market: true` flags a withdrawn product, even on a narrow `fields` request. `taken_off_market_since` preserves the date as supplied. Absence of the flag does not establish availability.
- Open Food Facts returns one preparation state of the nutrition per read. A read of prepared-product figures puts them under keys ending in `_prepared` in `additional_100g` and `additional_serving`, and prints them in "as prepared" sections. When a read returns only prepared figures, one more product read fetches the single as-sold set the record stores (`/api/v3.5` `fields=nutrition.input_sets`) and fills the named as-sold fields per 100 g, or per 100 ml for liquids, with no as-sold per-serving figure; `nutriments.stored_as_sold` reports `read`, `none` (the record stores no usable set), or `unread` with a `reason`, an `error`, and, when the failure named a wait, `retryAfter` in whole seconds (the call itself still succeeds). Other reads send nothing extra
- `source` (`off_api` or `off_mirror`) names where the product was read; a barcode a [local mirror](#local-export-mirror) holds is read from it with no upstream request, with `mirror_as_of` (the time up to which the copy reflects every product contributed or edited on Open Food Facts) and a `mirror_snapshot` note, and the stored as-sold set comes from the same stored record.

---

### `off_search_products` <sub>tool</sub>

- `query` searches product and generic names in up to 24 words. A hyphen separates words, so `milk-chocolate` requires both. A stop word such as `soy` can narrow a search on its own but become optional alongside a filter or another word. If the notice names `soy`, the total can include products whose names lack it. Use `categories_tag` for a product class or `ingredients_tag` for a required ingredient
- A name such as `O'Brien` stays significant beside another word on the mirror. Text searches try straight and curly apostrophes. For `brands_tag`, common letter cases and spaced or hyphenated keys are included. Supply internal capitals such as `McCain` as printed.
- Use `packager_code` with a printed establishment mark (`FR 38.409.001 CE`) or the corresponding `emb_codes_tags` value (`fr-38-409-001-ec`). Use `store` for a retailer name. Both `emb_codes_tags` and `stores_tags` are available on product reads. A match records the mark or a contributor's undated store report. It establishes neither recall status nor current stock. Greek store names match both final sigma spellings of the slug.
- Searches exclude withdrawn products before counting. On the text index, a lone symbol or a query made entirely of optional words (`O'Brien` is one) without other filters can still include them. Check status on the rows. A mirror can also lag behind withdrawals.
- Combine `query` with the tag filters `categories_tag`, `brands_tag`, `labels_tag` (up to 10), `origins_tag` (up to 10), `allergens_tag`, `traces_tag`, `ingredients_analysis_tag`, `ingredients_tag` (up to 10, all of which must appear), `additives_tag`, `nutrition_grade`, `nova_group`, `ecoscore_grade` (Green-Score), `countries_tag`, the `exclude_allergens`, `exclude_traces`, `exclude_ingredients` and `exclude_additives` lists (up to 14 each), `ingredients_entered` (`true` keeps only products with an ingredient list entered), and up to 18 `nutrient_filters` (per 100 g, or per 100 ml for liquids), all combined as AND. Use `facets` for counts and `sort_by` for ordering
- `nutrition_grade`, `nova_group`, and `ecoscore_grade` each take one grade or an array matching any of them (`["a", "b"]` for Nutri-Score B or better), where a `labels_tag` array requires all of its values; `ecoscore_grade` `a` excludes `a-plus`. A grade filter keeps the same search route. All routes filter by France’s Green-Score. Text-index rows show France’s grade and points. The `ecoscore_grade` facet counts products by French grade. Live database and mirror rows, product reads and comparisons show world values.
- Use `sort_by: "nutriscore_score"` to rank foods of one kind by lowest points first. `sort_by: "ecoscore_score"` ranks by highest French points first, even when the displayed world points differ. Both `nutriscore_score` and `ecoscore_score` appear on rows when recorded.
- `page_size` (alias `limit`, supply only one) defaults to 20 and is served at up to 1,000 per call on a search carrying `query`, `nutrient_filters`, `ingredients_tag`, `exclude_ingredients`, `facet_filter`, or `facets`, and at up to 100 on a search by tag filters alone, whichever backend answers it. A larger value is served at that cap and flagged in `page_size_capped` (`OFF_CLAMP_LIMITS=false` rejects it instead), and `page` and `last_page` count pages of the size served. A size that does not divide 10,000 ends short of the last results a text or local-copy search serves, and the answer names the page and size that hold the rest. A page of 1,000 rows is large: 331 KB of `structuredContent` and 355 KB of text for `query: "chocolate"`, 701 KB and 740 KB for nine nutrient bounds (live 2026-12-15, one sample each). Rows carry `barcode`, `product_name`, `brands`, `quantity` (which tells pack sizes of one product apart), `nutriscore_grade`, `nova_group`, `ecoscore_grade`, `categories_tags`, `completeness`, and `last_modified` and `created` as ISO 8601 times (on a text search, the indexed revision's), plus `total`, `total_is_lower_bound`, `last_page`, `omitted`, and `truncated` (more matches beyond this page). Exclusions add `exclusion_coverage`, since records with missing tags can pass; `nutrient_filters` add `indexed_nutriments` (the index values the filters were compared against, which can differ from `off_get_product`)
- Each `nutrient_filters` bound is sent as given and compared as a decimal (`sugars gt 3.5` excludes 3.5 and keeps 3.6), for all nine nutrients. On a text-index answer a constraint reaches only records whose index entry carries that nutrient, and many entries carry none even when the record `off_get_product` reads has them, so a product meeting the constraint can be missing and an empty result does not show that none exists. An empty answer from the text index names that coverage gap and prints a route to the products: re-run the search without `nutrient_filters` and check up to 10 of its barcodes per `off_compare_products` call against the constraints (a sodium bound on `sodium_100g`, a column of its own that is never converted from salt), adding tag filters first when the constraints were the only filter. A search the [local mirror](#local-export-mirror) serves compares each bound against the record's stored value instead
- `ingredients_entered: true` keeps only records Open Food Facts marks `en:ingredients-completed` (a non-empty main-language ingredient text holding no `?`), on the live tag path, the text index, and the mirror. Use it with exclusions to skip incomplete ingredient lists. It narrows without certifying: an entered list can still name an allergen Open Food Facts did not tag, and "may contain" trace data is entered apart from the list, so `exclusion_coverage` still sends the caller to `off_get_product`. `false` or omitted applies no filter
- Allergen and trace filters return each row’s `allergens_tags` and `traces_tags` when available, from the same source as the match. An excluded allergen can still appear under traces. A missing or empty list gives no assurance of absence. Check `ingredients_text` on the product and the label itself.
- `ingredients_tag` takes canonical ingredient IDs (`en:inulin`; resolve one with `off_browse_taxonomy` facet `ingredients`, where IDs are singular), and products can carry parent tags alongside the specific ingredient, so `en:vegetable` matches a product listing carrot. Like `exclude_ingredients`, it is answered only by the text index, with or without `query`, since the mirror indexes no ingredients and the live tag path stops at page 10
- `origins_tag` requires every listed ingredient origin. For example, use `countries_tag: "en:united-states"` and `origins_tag: ["en:italy", "en:spain"]` for products sold in the US with both origins recorded. Products with no recorded origin cannot match
- Exclude one or more confirmed tags with `exclude_ingredients` or `exclude_additives`. A parent excludes products tagged with that parent, including descendants when the parent is recorded. Missing tags can let products through. An unknown, ambiguous or unchecked exclusion fails as `unrecognized_exclusion`.
- A tag value is one tag. Leave allergens and traces out with `exclude_allergens` / `exclude_traces`, and require several labels, origins, or ingredients with an array; a value that leads with `-`, `!`, or a dash, or joins tags with a comma or `|`, is refused as `tag_operator`, and a value or `query` with nothing searchable in it as `no_searchable_term`, before any request
- Check `notice` even when the text index returns products. It identifies any filter the vocabulary could not confirm and the ID searched. Resolve that input before relying on the total.
- `facets` counts grades for `nova_group`, `nutrition_grade`, and `ecoscore_grade` and returns, as `facets.<name>`, how many of all the matches hold each grade (`counts[]` of `value` and `count`, in grade order, then `unknown` and `not-applicable`) and `without_value`, the matches holding none, the same on every page. A grade filter narrows its own counts. `facets` is no filter, so it needs another search parameter; only the text index counts, so the search is never read from the live database or the mirror, and `ecoscore_grade` matches and counts the French grade each row shows. `without_value` is left out, with the reason in `notice`, when `total` is clipped at 10,000, the counts are not exact, or the index counted a key that is no grade; a grade whose counts cannot be read is left out and named
- To count tags, request `additives`, `labels`, `allergens`, `categories` or `countries` in `facets`. The index can return only the top buckets. `margin`, when supplied, bounds how far each count can fall short. Tag counts overlap, so there is no `without_value` for them. To inspect one bucket add `facet_filter: {"facet":"allergens","value":"fr:Avoine"}` to the same filters, copying `value` exactly.
- `query`, `nutrient_filters`, `ingredients_tag`, `exclude_ingredients`, `facet_filter`, or `facets` searches a text index that lags the live database and serves its first 10,000 results; with no `query` it orders by `popularity_key`. It combines with `additives_tag`. Tag-only searches read the live database through page 10. On HTTP 503 from the live results request the server switches to the text index, keeping the filters and page 10 limit. By default both backends order by `popularity_key`, each by its own values, so a switch between pages can still repeat or skip products. `text_index_snapshot` identifies index answers and `text_index_as_of` dates the newest indexed record when known
- A [local mirror](#local-export-mirror) serves eligible searches with exact totals through the first 10,000 results. A mirror hit spends no search slot, sends no index date probe, and carries no `text_index_*` fields. Its default order is `popularity_key`, then barcode, without relevance ranking. A page past any of these limits fails as `page_out_of_range`; for a brand the mirror holds no product under, page 11 or later sends one live count, which answers a page the live matches end before as empty with that total and refuses one they reach into, naming the brand and the live total
- `source` (`off_api` or `off_mirror`) names where the answer was read; from the mirror it also carries `mirror_as_of` and a `mirror_snapshot` note, and the default order and `sort_by` `popularity_key` and `unique_scans_n` follow the values stored with each record, which can differ from a live search, which ranks by its current scan counts

---

### `off_compare_products` <sub>tool</sub>

- Send 2–100 `barcodes`, spaced as in `off_get_product`. The first 10 distinct codes are compared in input order. The rest appear in `unprocessed` without a lookup
- Equivalent leading-zero spellings share one slot. For `["030000010402", "0030000010402"]`, the row uses `030000010402` and `aliases` contains `{"barcode":"030000010402","spellings":["0030000010402"]}`. The mapping also covers missing, failed and unprocessed barcodes. Codes starting with `01` followed by at least 14 digits stay distinct unless repeated exactly, since the prefix can identify a GS1 code
- Rows carry `found`, `nutriscore_grade` and `nutriscore_score`, `nova_group`, `ecoscore_grade` and `ecoscore_score` (the points behind each grade; Nutri-Score points break a grade tie only between products of one kind), energy, fat, saturated fat, carbohydrates, `carbohydrates_total_100g` (total carbohydrates including fiber, a separate nutrient), sugars, salt, `sodium_100g` (its own Open Food Facts figure, shown as stored and never converted from salt, so the two can disagree), protein, and fiber (per 100 g, or per 100 ml for liquids), and `completeness`; missing values stay absent, never imputed
- `modifiers` on the row, and inside `prepared`, carries the modifier of each compared figure that has one, keyed without `_100g` (`energy_kcal`, `sugars`, `sodium`), read as in `off_get_product`; the tables print it before the number (`<0.5`), and a figure with no entry is as entered
- A read of prepared-product figures adds a `prepared` object on the row with the same columns, read from the `*_prepared_100g` keys and never substituted for an as-sold figure. A row whose read returned only prepared figures gets the same stored as-sold read as `off_get_product`, once every barcode's product read has settled, and reports it as `stored_as_sold` (`read`, `none`, or `unread`, which never moves the barcode into `failed`). A row with as-sold figures appears in the as-sold table, a row with `prepared` in the "as prepared" table, and a row with both appears in both
- Each row carries `source` (`off_api` or `off_mirror`), and `mirror_as_of` for a row read from a [local mirror](#local-export-mirror), so one comparison can mix the two; a `mirror_snapshot` note appears when any row came from it. An ordinary miss can include `check_digit_valid: false` on its row.
- `not_found` lists codes without a food record. A row with `product_type` identifies a product in a sister database, which the text names. `failed` lists fetches that failed, each with a `reason` and, when the failure named a wait, `retryAfter` in whole seconds. A failed barcode gets no row and never blocks the rest.

---

### `off_browse_taxonomy` <sub>tool</sub>

- `facet` is one of `categories`, `labels`, `allergens`, `additives`, `countries`, `origins`, `ingredients`, `nova_groups`, `nutrition_grades`; Open Food Facts completes `search` from the start of a tag's name or synonym, ignoring case, accents, and spacing or punctuation, and results are listed under their display names; the reference list matches the same way on the tag ID, name, and synonym ("shellfish" → `en:crustaceans`, "creme" → "Crème brûlée"). The tag the term itself names (`US` → `en:united-states`) is listed first; `limit` (default 20) returns up to 2,000 per call, and a larger value is served at 2,000 with a notice (`OFF_CLAMP_LIMITS=false` rejects it instead); `offset` pages a longer list, and `next_offset` names the next page. Each page repeats the lookup, which can spend several of the 10 taxonomy requests per minute, and a `matched` that differs from the page before means the list changed: start over at offset 0. Each lookup asks for up to 2,000 suggestions, so the match count is exact below that size; an answer of 2,000 carries a notice that tags may be left out, and `matched` is then a lower bound
- Returns `tags[]` of `id` and `name`, where `id` goes to `off_search_products` unchanged, `matched` (the size of the list the page was cut from), and `next_offset` while entries remain; `nova_groups` and `nutrition_grades` come back complete with `total_in_facet`, and a `search` equal to one entry's ID (`e`, `4`, in either case) returns that entry alone
- The seven open facets resolve against the live Open Food Facts taxonomy. Five fall back to a small offline sample, with a `notice`, when it is unavailable or answers nothing even for a term it holds, and omitting `search` returns only that sample. `origins` and `ingredients` need a search term and have no offline sample. A failed lookup returns a notice distinct from a genuine miss.
- English matches take priority. When browsing finds nothing, the server tries the languages used in product search. For example, `{"facet":"labels","search":"sans gluten"}` finds `en:no-gluten`. For tag confirmation the second lookup requires a unique exact match. A prefix suggestion alone cannot confirm an exclusion.
- Set `details: true` to fetch parents and children for open facets and recorded additive classes, EFSA evaluation and overexposure risk for additives. Pages hold up to 100 tags in this mode. Follow `next_offset` and inspect `notice` for unread details. Risk concerns population intake. A missing risk level is unknown.

---

### `off_get_prices` <sub>tool</sub>

```json
{"barcodes":["3017620422003","5449000000996"],"country_code":"FR","date_from":"2026-01-01","page_size":5}
```

- Send 1–100 barcodes. The first ten distinct codes get a lookup each. The same spacing and alias rules as `off_compare_products` apply. See `aliases` for alternate spellings and send `unprocessed` in a separate call.
- For loose goods send `category_tag` instead, using a category ID from `off_browse_taxonomy`. For example, `{"category_tag":"en:tomatoes","country_code":"FR","currency":"EUR"}` returns `category.outcome` with `results: []`. The match excludes subcategories. Check `price_per` before comparing rows. Even one category and currency can mix kilograms and individual units. Check recorded origins and labels too.
- `country_code` filters by the shop's two-letter country code. `date_from` is inclusive. `page` (1–500) and `page_size` (20 by default, up to 100) apply to each barcode separately, so every product returns its own page. By default dated observations run newest first. Undated rows can appear first. `country_code` leaves out online shops and `date_from` leaves out undated rows, since neither records the value to compare.
- Filter either lookup by `currency` (e.g. `EUR`). For barcodes with a currency, `sort_by: "price"` shows the cheapest first. Pair it with `date_from` to avoid stale offers. `include_summary: true` adds count, minimum, maximum and average across matching pages, excluding repeats. Pages use the request budget first. An `unread` summary leaves observations intact.
- Check each `results[].outcome` or `category.outcome`. On `ok`, compare amounts only in a known common currency and on the same quantity basis. A zero total means no matching observations. On `past_end`, go back to page 1 to get the total. On `failed`, follow the returned recovery advice. `duplicate: true` marks a row Open Prices links to another record of the same price, so leave it out of counts and averages. On a barcode with total zero, `check_digit_valid: false` flags a mismatch. Filters can also leave no prices. Missing prices say nothing about stock.
- Cite Open Prices by Open Food Facts. The tool leaves out proof images, contributor names and comments.

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Open Food Facts-specific:

- No API key; the identifying `User-Agent` Open Food Facts' terms require is built in
- Per-endpoint request budgets (product 15/min, tag-only search on `/api/v2/search` 10/min, text search on `search.openfoodfacts.org` 10/min, taxonomy 10/min, prices 10/min); a 503 from a live tag results request switches backends immediately. Each price lookup makes a single attempt. Other transient failures retry up to 4 attempts within a total deadline of 35 s for a product or search read and 20 s for a taxonomy lookup (one caller's search that canonicalizes a tag first can spend 55 s), after which the read fails as `upstream_timeout`, or `rate_limited` when its last finished attempt answered 429
- The stored as-sold read for a prepared-only product spends the product budget, so a barcode can take two product reads, and has its own 20 s deadline: a call settles within 35 s + 20 s = 55 s, and an unread set never fails the call or the row
- Optional [local export mirror](#local-export-mirror) (`OFF_MIRROR_PATH`): barcode reads and confirmed tag-only, `query`, and `nutrient_filters` searches served from a SQLite copy of the export that daily deltas update with contributor edits and a full reload, about every 30 days, updates with recomputed values and removals; a result names its `source` and, from the mirror, the time it reflects edits through
- Nutriments normalized from hyphenated keys (`energy-kcal_100g` → `energy_kcal_100g`), with `additional_100g` / `additional_serving` maps that label each nutrient with its unit
- Tag filters take canonical IDs (`en:organic`, `en:no-gluten`); on text searches a case variant or synonym is canonicalized first (`US` → `en:united-states`), while `brands_tag` takes a brand name or slug, slugged the way Open Food Facts slugs it (`Nestlé` → `nestle`) and matched together with every other name its Open Food Facts brand entry lists (`7-Up`, `7up`, and `Seven Up` share search keys). The live database and text index also match the supplied spelling, so totals can differ
- Every field is contributor-entered, so a missing one means not yet recorded, except that a product read returning only prepared-product nutrition is followed by a read of the as-sold figures the record stores, reported as `stored_as_sold`; Nutri-Score, NOVA, and Green-Score are Open Food Facts' own computed grades, returned as-is, and carry regional formula caveats

Agent-friendly output:

- Per-serving nutrition carries its denominator: `serving_size`, `serving_quantity`, `serving_quantity_unit`, and a note when none is recorded
- Graceful partial failure: `off_compare_products` returns resolved rows alongside `not_found` and `failed`
- Explicit count bounds: `total_is_lower_bound`, `last_page`, and `omitted` on searches
- Typed failures: each carries a declared `reason` (`upstream_error`, `upstream_timeout`, `upstream_rejected`, `rate_limited`, plus per-tool input reasons) and a recovery hint; an incomplete upstream response is a retryable `upstream_error`, or `upstream_timeout` when search flags a timeout, never an empty result or a not-found

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http openfoodfacts-mcp-server https://openfoodfacts.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add openfoodfacts-mcp-server -- npx -y @cyanheads/openfoodfacts-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "openfoodfacts-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/openfoodfacts-mcp-server"]
    }
  }
}
```

No API key or account is needed: the server identifies itself to Open Food Facts with its own `User-Agent`. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---------|:------------|:--------|
| `OFF_BASE_URL` | Open Food Facts API base URL. | `https://world.openfoodfacts.org` |
| `OFF_PRICES_BASE_URL` | Open Prices API base URL. | `https://prices.openfoodfacts.org` |
| `OFF_RATE_LIMIT_PRICES` | Open Prices requests per minute. Each barcode or category page costs one request and each requested barcode summary costs another. | `10` |
| `OFF_RATE_LIMIT_PRODUCT` | Product read budget (requests/min). The default is Open Food Facts' published per-IP limit; lower it on a shared outbound IP. | `15` |
| `OFF_RATE_LIMIT_SEARCH` | Tag-only search budget (requests/min), for `/api/v2/search`. The default is Open Food Facts' published per-IP limit. | `10` |
| `OFF_RATE_LIMIT_TEXT_SEARCH` | Text search budget (requests/min), for `search.openfoodfacts.org`: searches carrying a query, nutrient filters, an ingredient filter, facets or an exact facet filter, plus tag searches after a live HTTP 503. The text index date probe behind `text_index_as_of` draws on it only while two slots are free, and each probe (at most one per 6 hours, or per 15 minutes while it keeps failing) counts against it. | `10` |
| `OFF_RATE_LIMIT_TAXONOMY` | Taxonomy lookup budget (requests/min), shared by autocomplete, multilingual lookups, page details, tag confirmation, and exclusion checks. | `10` |
| `OFF_CLAMP_LIMITS` | Serves an `off_browse_taxonomy` `limit` or a `page_size` in `off_search_products` or `off_get_prices` above its cap at the cap, with a notice. Set to `false` to advertise the caps and reject anything above them. | `true` |
| `OFF_MIRROR_PATH` | Path of the [local export mirror](#local-export-mirror)'s SQLite file. Unset disables the mirror. Works from a source checkout or the Docker image only. | unset |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`). | `info` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result, redacted by key name and capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`). A secret inside a free-form value is not redacted. | `false` |
| `OTEL_ENABLED` | Enable [OpenTelemetry instrumentation](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/openfoodfacts-mcp-server.git
  cd openfoodfacts-mcp-server && bun install
  cp .env.example .env   # optional: override rate limits or the base URL
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -p 3010:3010 ghcr.io/cyanheads/openfoodfacts-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/openfoodfacts-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/openfoodfacts-mcp-server:latest"]`. To build locally, `docker build -t openfoodfacts-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

#### Local export mirror

Setting `OFF_MIRROR_PATH` keeps a local SQLite copy of the Open Food Facts export. `off_get_product` and `off_compare_products` read by barcode, using the live API for a miss or a code starting with `01` followed by at least 14 digits. Open Food Facts can read that prefix as a GS1 application identifier. A search can use the mirror when every tag is confirmed and the mirror holds any requested brand under at least one of its keys.

**Rebuild on upgrade.** Run `bun run mirror:init` when the record version changes. Record version 9 adds score ordering, Green-Score details, the earlier Nutri-Score and packaging parts. An existing copy remains readable during the reload. Rows awaiting rewrite can lack those fields, sort as unscored or be missed by filters on newer data.

Different query words can match different name fields. The mirror and text search both skip standalone number symbols beside a word, so `½ milk` searches for `milk`. The text index handles Han, Kana and Thai, queries with no required word, joined words the mirror cannot safely drop, and searches with `ingredients_tag`, `exclude_ingredients`, `facet_filter` or `facets`. Reads use the upstream routes until the first load completes and the store holds products. A store error also sends the read upstream.

The copy reflects contributor edits through `mirror_as_of`; computed values (grades, nutrient levels, ingredient analysis, additives, allergens and traces, completeness, data-quality tags) reach it with the record's next edit or the next full reload, and removals, withdrawals and moves to sister databases can lag until that reload, so a search matches the values stored with each record. Record dates come from the stored row. The mirror scripts need a checkout or the Docker image, so the npm install and `.mcpb` bundle stay live-only.

In the image, mount a volume at the store directory, `/usr/src/app/.mirror`, set `OFF_MIRROR_PATH` to a file in it, and build the store once with `docker exec`:

```sh
docker run -d --name openfoodfacts-mcp-server -p 3010:3010 \
  -v off-mirror:/usr/src/app/.mirror \
  -e OFF_MIRROR_PATH=/usr/src/app/.mirror/openfoodfacts.sqlite \
  ghcr.io/cyanheads/openfoodfacts-mcp-server:latest

docker exec openfoodfacts-mcp-server bun run mirror:init     # full load of the export, then the deltas since; re-run after an interrupt to resume
docker exec openfoodfacts-mcp-server bun run mirror:status   # health, product count, and the as-of time answers cite
docker exec openfoodfacts-mcp-server bun run mirror:verify   # status plus SQLite's integrity check
docker exec openfoodfacts-mcp-server bun run mirror:refresh  # one delta pass by hand
```

Allow space for the export download beside the database during a full load. Once `OFF_MIRROR_PATH` is set the server refreshes the mirror itself every three hours, at minute 30 of the server's local time: it applies each new daily delta, and reloads the whole export when the last full load is 30 days old and the export has changed since, because deltas select records by their last edit, so they never carry a deleted product or a value Open Food Facts recomputes without an edit (grades, ingredient analysis, allergens, completeness, and the rest the `mirror_snapshot` note names), and whenever the last full load was built by an older record version. An export or delta line that is not valid JSON, or runs past 16 MiB, is skipped and logged by line number, and `mirror:status` prints how many the last full load skipped. An export that builds no product at all is refused before it deletes anything (`export_no_products`): the mirror keeps serving what it holds, and each refresh downloads the export again, applying no delta, until an export that lists products replaces it. While a reload runs, `mirror_as_of` can drop below the last delta's end, to a time the rewritten products reflect, until the load completes and the deltas re-apply. `mirror:status` and `mirror:verify` exit non-zero unless a sync has completed and the store holds products. From a checkout, run the same `bun run mirror:*` scripts with `OFF_MIRROR_PATH` set in `.env`.

## Project structure

| Directory | Purpose |
|:----------|:--------|
| `src/index.ts` | `createApp()` entry point — registers tools and the published skills, and inits services. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`). |
| `src/services/openfoodfacts` | Open Food Facts API client — HTTP, rate limiting, retry, field normalization. |
| `src/services/openprices` | Open Prices client, request budget and observation fields. |
| `src/services/mirror` | Local export mirror — SQLite store, record builder, export and delta ingester, tag, text, and nutrient search queries, and the refresh schedule. |
| `scripts/mirror-*.ts` | `mirror:init`, `mirror:refresh`, `mirror:status`, and `mirror:verify`. |
| `scripts/brands-sync.ts` | `brands:sync`, which regenerates the brand synonym table from Open Food Facts' brands taxonomy. |
| `src/services/taxonomy` | Tag vocabulary — live resolution, offline sample, tag-value canonicalization, and brand keys. |
| `src/utils` | Markdown escaping for contributor-entered values in text output. |
| `skills/` | Published Agent Skills for the agents that call the tools. |
| `tests/` | Unit and integration tests mirroring `src/`. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools via the barrel in `src/mcp-server/tools/definitions/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome — see [`CONTRIBUTING.md`](./.github/CONTRIBUTING.md) for the forms and what makes a report actionable. Report vulnerabilities through [private disclosure](./.github/SECURITY.md), never a public issue. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details. Open Food Facts data is released under the [Open Database License (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/1.0/); downstream use must cite [Open Food Facts](https://world.openfoodfacts.org/).
