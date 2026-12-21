# Personal grocery inflation index against IPC

Plan of 2026-12-18 (wave G of `docs/next-wave-plan.md`). **Built** 2026-12-18 (85e9e30b3 the tile, 9678759b2 the demo's prices). The current rules are in `.claude/rules/expenses.md`.

## Why

The Lider and Jumbo receipts give the price of every product the owner actually buys, month after
month (`grocery_receipt_items`, linked to the catalog `grocery_products`). Nothing compares those
prices with official inflation. This plan builds a monthly index of the owner's own basket and draws
it against the total IPC and the food IPC (division 01 «Alimentos y bebidas no alcohólicas»), with
the products whose price per unit moved most and a hint where a smaller package hides a price rise.

## Decisions (2026-12-18)

1. **Both IPC series from the start**: total (`ipc_daily`, already synced) and food (new, G0).
2. **Method: chained Jevons** — each month, the geometric mean of the price relatives of the
   products bought in both that month and the previous one, chained, rebased to 100 at the first
   month both the basket and IPC have. Needs no base-period quantities and survives a changing basket
   (the INE uses it at the elementary level).
3. **Price paid as the headline** (net of line discounts); the list-price index as a second line.
   Receipt-level discounts (Mi Club, coupons, `receipt_discount_clp`) stay out: they are not a
   product's price.
4. **Coverage rule**: a month counts when at least 5 products match the previous month and they
   carry at least 30 % of the month's classified spend; otherwise it is null and the chain holds
   across it. Each month's coverage is in the payload; unclassified spend (`product_id` NULL) is shown
   as a warning, never priced.

## G0. Food IPC

- Find the Banco Central BDE series of the IPC division 01 at base 2023 (the total is
  `G073.IPC.IND.2023.M`, `bcentralSeries.ts:29-33`) and its spliced history; confirm it publishes the
  same way as the total (fetched and checked against the published variation like
  `fetchIpcMonthsVerified`, `bcentralApi.ts:291`).
- A migration (the next free number at build time): `ipc_division_monthly(division TEXT, date TEXT, ipc_index REAL, PRIMARY KEY
  (division, date))` — a division column, so another division later is rows, not a table. Cache
  family and mark-input trigger entries beside `ipc_daily`'s (`cacheFamilies.ts:93`,
  `markInputTriggers.ts:410`) only if a cached payload reads it.
- A sync step next to `sbif_ipc` in `globalSyncAll.ts`, with its own `sync:<source>` failure streak.
- Demo: synthetic division-01 rows in `demoData/market.ts` beside the total IPC, a little above it.
  If the demo's real market reads IPC from the published market asset, the new table needs a new
  asset schema and a publish from the home server before the next demo release (demo-ops.md).

## G1. Server

`server/src/groceryInflation.ts`:

- Per product per month: the spend-weighted mean price per normalized unit, from line total minus
  line discount over normalized quantity (`normalizedUnitPrice`, `groceryProducts.ts:480`; weighed
  items per kg). A product with no normalized price but one package size uses the package price; a
  product whose content is unknown and whose packages differ is left out (listed in the payload).
- The two indexes (paid, list), the IPC total and food rebased to the same first month, cumulative
  change and 12-month change where 12 months exist; the series end at the last month all inputs have
  (IPC lags about a month).
- Movers: per product, the change in price per unit from its first to its latest month bought (and
  latest vs previous purchase), sorted by change; a **shrinkflation hint** when products merged into
  one catalog entry show a smaller content (`grocery_product_aliases.content`) at the same or a higher
  package price.
- Route `GET /api/groceries/inflation` (`routes/groceries.ts`). Pesos are native here (groceries are
  not converted to the display unit, AGENTS.md «Native currencies are not display units»).

## G2. Client

A `PageGridTile` on `GroceriesPage.tsx` above «products»: a line chart of the basket index (paid,
list) against IPC total and food, all at 100 at the start (a new chart component; `GroceryPriceChart`
is one line), the coverage per month on hover, and a movers table (desktop table and mobile cards
together) linking to each product page. Copy in `master.json`; numbers through `format.ts`.

## G3. Demo

The demo's ~20-product catalog moves with the UF (`demoData/groceryReceipts.ts` `priceAt` :97), so
its index would track the UF in a smooth line. Give products their own steps (a few rises above
inflation, one cheaper, one package shrink merged into the same product) so the tile tells a story;
the demo window is 12 months (2023-04 → 2024-03).

## Tests

Jevons chaining over a gap month, the coverage rule nulling a month, paid vs list with a discounted
line, a weighed item per kg, the shrinkflation hint, the rebase to the first common month — synthetic
fixtures, prefixed and cleaned up. The food IPC fetch's variation check like the total's.
