# Many accounts: pages that stay readable with dozens of positions

Status: **built** (9469da175, 2026-12-14), all four changes.

A stress test with many accounts (70 stocks, 14 properties and their loans, many cards; worktree
`break-ui-fixes`, database `server/data/nw-tracker.breakui-many.db`) left every page fitting the
screen but some unreadable: lists of 70 lines, a stacked chart of 70 bands in repeating colours,
a month of 18 payments. Four changes, each built on the server (the client only picks, per
GUIDELINES «The server computes display shapes»), each with its rule in `.claude/rules/`.

## 3. Liabilities «Upcoming payments» (built first)

- **Height:** beside the coverage chart (from 880) the list is as tall as the chart and scrolls
  inside its panel, the credit-card group page's rule (`CcUpcomingPaymentsList.module.css`).
- **Density:** a month listing three loan cuotas or more carries `loans_folded`
  (`{count, amount, estimate}`, `foldUpcomingLoans` in `liabilitiesGlance.ts`); the list shows one
  «Mortgages (n)» line, striped in the loans' colours, that opens into each loan's cuota. The bar
  keeps every part.

## 1. Home strip: a card lists at most a few lines

Today the breakdown lines are built on the client (`navCardBreakdown.ts`,
`dashboardCardBreakdown.ts`) from the dashboard rows and the nav tree. The cap needs a sum of what
it leaves out, so the server states it:

- Each card's breakdown shows at most `STRIP_BREAKDOWN_MAX_LINES` (6) top-level blocks, in the
  order the card already ranks them; the rest is one closing line «+N more · $X» linking to the
  group page. The server emits, per nav node in `card_metrics_by_slug`, the tail's count and value
  (Σ of the left-out blocks' head values, the value the line would have shown) — the client only
  cuts and draws.
- The pending frame applies the same cap from the nav tree (ranked by `card_order_value` / the
  leaves' order), so the card keeps its height when the bundle lands.
- Real estate: past the cap, a property and its loan are one net-equity line.

## 2. Glance tables: «Others (n)»

Beside «Liquidated (n)» (`foldLiquidated`, `groupGlance.ts`), an investment glance list with more
than `GROUP_GLANCE_HELD_MAX` (15) held rows shows the heaviest 14 and folds the rest into one
`kind: "others"` row (value, share, P/L, aportes and period figures summed over its members, its
sparkline and % from its members' daily returns like the liquidated row), opening in place. The
pending table (`glance_rows`, `navGlanceOrder.ts`) folds the same way, by yesterday's value. Cash
glances are unchanged.

## 4. Per-position charts: a band budget

«Value by position», the composition chart and «P/L mensual» stack the page's chart buckets
(`groupChartBuckets.ts`). One rule for every shape of tree (a flat list of stocks, plays inside
plays, sub-groups beside loose stocks):

- The page's bands are its direct chart children (a sub-group one band, a loose account one band:
  `stripChartBucketNavNodes`), at most `CHART_BAND_BUDGET` (12).
- More than that: the heaviest 11 keep their band and the rest is one grey «Others (n)» band
  (a synthetic bucket whose members are theirs; the tooltip names them). The total line is copied
  as before, so bands add up to the card.
- Ranking is by each band's peak value over the series in pesos (so a position sold years ago is
  not hidden in «Others» for the years it was large), the same in every display unit.
- Fewer than the budget and a sub-group that fits: the plan that is one level deeper today
  (`navChartBucketNavNodesUngrouped`) opens the heaviest sub-groups first while the count stays
  within the budget.
- The same plan feeds valuation, proportional, P/L bars and the daily series, so a band means the
  same thing in the three charts.

## Checks

Before/after captures with normal and worst-case data in the break-ui report, the probe over every
route, `cd server && npm run test`, the client suite, `npm run check:conventions`.
