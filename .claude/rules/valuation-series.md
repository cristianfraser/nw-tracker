---
paths:
  - "server/src/daily*"
  - "server/src/valuation*"
  - "server/src/account*"
  - "server/src/dashboard*"
  - "server/src/group*"
  - "server/src/nav*"
  - "server/src/portfolio*"
  - "server/src/benchmark*"
  - "server/src/period*"
  - "server/src/cache*"
  - "server/src/inversiones*"
  - "server/src/mark*"
  - "server/src/monthly*"
  - "server/src/stored*"
  - "server/src/timeseries*"
  - "server/src/irr*"
  - "server/src/detalle*"
  - "server/src/reference*"
  - "server/src/rentabilidad*"
  - "server/src/cash*"
  - "server/src/netWorth*"
  - "server/src/perf*"
  - "server/src/proportional*"
  - "client/src/portfolio*"
  - "client/src/group*"
  - "client/src/nav*"
  - "client/src/dailySeries*"
  - "client/src/components/charts/**"
---

# Valuation series, card metrics and returns (nw-tracker)

> How each part works is in its module's header comment; this file holds what a change must keep, and why.
> A section named in «…» that is not in this file is in `AGENTS.md` or in the file its index names for it.

## Daily series — calendar-day grid deltas (`dailySeries.ts`)

**Values and flows** (`dailySeries.ts`, `nodeValue.ts`, `rates.ts`, `accountValue.ts`)

- **One point per Chile calendar day, each account valued on its own mark.** A closed market is flat, so it needs no
  session-window bookkeeping. A missing leg gives null, never a 0.
- **One node-value rule** (`nodeValue.ts`): a node is Σ of its members' own values in the unit, less the linked cards'
  owed where it nets them. Never Σ pesos ÷ one rate.
- **The linked-card total enters a cash value only through `cashNetOfLinkedCreditCards`, signed, never clamped.** An
  overpaid card adds to cash. A clamp on one path only shows a phantom day change. The client never re-sums or converts
  it.
- **Node values and chart points are exact.** Only a total printed beside its parts is rounded to the unit's coin, with
  the parts apportioned to it (`coinApportionment.ts`). P/L inputs stay unrounded.
- **Every flow converts at its own date's rate** (`flowEventInUnit`, which throws on a missing rate), never a month's
  sum at the month-end rate. The deposits reconciliation instead reads a null amount and sets `fx_conversion_error`.
- **«Depositado», the aportes lines and dashboard deposits are personal capital only**
  (`movementCountsAsPersonalDeposit`): APV-A's state bonus is not a deposit. One no document names
  counts as one until the person says so (`stateBonuses.ts`).
- **Test fixtures that a USD reader converts must sit inside the test person's market window** (`TEST_MARKET_FROM` on);
  its ledger starts nineteen months before today and moves on, so a fixture in it is dated relative to today.
- **Cash and checking flows are their deposit events, never balance − interest**, which would book the fx move on money
  held as a contribution. So the cuenta de ahorro's month rows require the events too.
- **A debt entering or leaving a bucket is borrowing or repayment,** never a day's P/L.
- **A card's P/L is its cost of financing;** every other move of its balance is flow (`ccFinancingCostDaily.ts`).
- **An account is valued from the day money enters it.** The daily build throws otherwise (`fundedUnvaluedRun`). Fix the
  data with `server/scripts/value-accounts-from-first-deposit.ts` (report first). The one exception is a stock whose
  stored prices do not reach its first movement yet (`equityPriceHistory.ts`): a state on its row, which the next
  end-of-day sync ends by reading the whole stretch. Do not widen it to an account with a hole inside its prices.
- **A stored book mark carries forward with the net flows since its date** (`storedMarkFlowCarry.ts`), never a card or
  loan balance. Monthly-marked accounts therefore show P/L as steps; accepted.
- **Every one-step return comes from one rule** (`flowAdjustedPct` and the zero-close helpers in `perfKernel.ts`), with
  zero being the unit's coin. A group carries each emptied member's zero close. Don't write another formula.
- **A return leaves out what cannot be valued or costed** (`valuationIncomplete.ts`): a goal known only from mails, a
  position whose prices do not reach its first movement, shares of unknown cost, dividends of earlier shares nothing
  counts. Values keep them; P/L, % and capital flows do not, and the payload names them (`valuation_incomplete`). Flows
  are dropped once, in the display deposit events; a new reader of a return's value legs subtracts
  `returnExcludedValueShare` itself, or the account reads as pure gain. Money such an account sends is still an inflow
  where it arrives.
- **One today value** (`accountTodayValue`) feeds the card, the account header, today's mark and every live point. Don't
  add a second value ladder for the header.

**Chart lines** (`dailySeries.ts`, `timeseriesTailClip.ts`, `accountValuationTimeseries.ts`)

- **Edge trims are display only:** P/L and totals read the untrimmed values. A bucket's aportes are summed from the
  untrimmed deposits, or a liquidated member's net deposits vanish from the line.
- **The daily and monthly lines trim alike** (leading empty run, one kept zero after a sell-out, aportes clipped with
  the value). So a sold-out account can read 0 monthly and null daily at a month-end.
- **A chart line reads the account's value at each date, never a forward-filled `valuations` row** without the flow
  carry, or the line goes stale after a deposit or liquidation.

**Home chart and day view** (`dashboardChartMarkTotals.ts`, `netWorthAllTimeHigh.ts`, `liveDayAnchor.ts`)

- **Monthly home chart values are the accounts' marks at month-ends,** the same ones the daily view sums. Never
  forward-fill monthly closings onto chart dates.
- **The live «Día» is each market's regular session, not the Chile day** (`liveDayAnchor.ts`). Off-hours trades stay out
  of a row's day change; a dashboard card's day is one figure that includes them.
- **A per-instrument day change is the last session's change,** on a closed day too, not a 0.
- **Marquee and watchlist convert every leg at its own date's fx** (`watchlistStats.ts`), so a USD ticker's day chip in
  pesos moves with the dollar as the account's «Día» does. Rate rows are never converted.

**CC per-day owed + daily extras** (`ccBillingBalances.ts`, `accountMarkClpAtYmd.ts`, `ccInstallmentDebtDaily.ts`)

- **Between anchors the owed walk is the anchor plus the signed line activity after it.**
- **The daily walk and daily netting pass `includeInstallmentPurchases`; the month-end writer must not.** Its
  cupo-based balance already holds contracts made after the close, so they would count twice.
- **A payment that a statement prints only in its header is synthesized,** or the walk only climbs.
- **A traspaso de deuda pair nets to exactly zero** (`ccTraspasoDeudaLinks.ts`): the abono is valued at what the cargo
  booked, not at a looked-up rate. A lone leg throws, so import both currency statements of that facturación.

**Daily views** (`groupDailySeries.ts`, `groupDailySeriesResponse.ts`, `dailyReferenceLines.ts`)

- **A group whose total nets the linked cards is netted in the response only.** The shared series behind the % chains
  and the overlays keeps the members' sum.
- **The 1D cell and the daily table's last row agree only where every member follows the Chile day;** the cell is the
  live day.
- **Chart-host reference overlays in day mode:** each source reads that group's own daily series. Keep the scope key
  (`pg:<slug>`), the row set and the options identical to the page's, or the key silently stops matching and both
  rebuild.
  - The overlays are data (`group_kind = 'reference'`), never a slug list, and both grains take the host from
    `chartHostSlugForValuationGroup`.
  - A source total is read on or before the host date. Don't intersect dates first: it drops a mid-month point.
  - A link reads its source net or gross (`link_gross`), the same at both grains.
  - Known gap: a month-end with no source row shows a stale monthly value while the daily marks the real one.

**Caches** (`cacheRegistry.ts`, `markSeriesStore.ts`, `accountMarkDailyCache.ts`, `markInputTriggers.ts`)

- **Mark-cache waterfall: a new table that a historical mark reads needs a trigger spec** in `markInputTriggers.ts`, in
  the same commit as its migration. A cached payload that starts reading an unlogged table needs it logged first.
- **A live-quote tick rebuilds only today.** So no historical mark may read `live_market_quotes`, the live fx row or the
  clock beyond the Chile day. Only days before today are cached.
- **Build a new history-tier part with `buildHistoryTierValue`,** which throws when it read a live input. The per-date
  chart memo (`valuation_chart_past_value`) is not built under it: the equity value may consult the live-dollar gate
  even for a past day, so don't wrap it.
- **A history memo with no trim rule is dropped whole, which is always right.** Add a rule only if nothing dated from
  the change onward can be in a kept entry. `valuation_chart_grid` runs through today, `merged_deposit_maps` bakes today
  into display dates and `cc_past_financing_cost` is keyed by yesterday: none has one.
- **A trim rule reads only its own entries.** It runs inside the freshness check, where a read through a database memo
  runs the check again, without end at the day change.
- **The home net-worth chart's reference lines are one list** (`chartReferenceLevels`, `chartReferenceLines.ts`): the
  built-in US$ milestones and the ones a person added. A level converts from its own currency at each day's mid (a unit
  with a direct rate never crosses through pesos); the lines stay out of the legend, take no hover and don't scale the Y
  axis, and a theme may draw only some of them (`--chart-reference-lines`).

## Nav card metrics — server-side

**Card figures** (`dashboardNavCardMetrics.ts`, `accountPeriodMetrics.ts`, `groupMonthlyPerfConsolidation.ts`)

- **Balance, deposits, P/L, Δ and % of a nav node come from the server;** the client only picks
  (`portfolioNavDashboardCards.ts`) and throws on a missing node. Its one copy of a rule, the counts-toward-totals
  filter, is pinned by a case file that both suites read.
- **One month series per account, for every reader:** `monthlyPerfRowsForAccount` (or `monthlyPerfForAccountId`), picked
  by `pickMonthlyPerfRowsByMonth`. So card, chart bars and detalle agree to the coin. A new reader takes these rows.
- **Lifetime P/L is «P/L acum.», never current − deposits.** Where they differ, the series has a hole to fix.
- **In another unit, the peso's move stays inside P/L on every row, property included.** Never substitute pesos at
  today's rate. A unit is served only by its own payload; never synthesize USD from pesos.
- **A sold-out line keeps its zero** (`trailingZeroRunClipStartIndex`), or the liquidation month and its realized loss
  vanish.
- **No rows reads «—», not 0,** and an absent yearly figure is null, never 0.
- **The detalle tables' yearly rows and the class chart's yearly % come from the server** (`monthlyPerfRollup.ts`,
  `inversionesPerfSeries.ts`): a year's % is a compound of its months, not their sum.
- **Day P/L levels are anchored on the monthly rows** (`dailyPerfLevels.ts`). Net worth's daily P/L need not sum to the
  monthly one.
- **Membership comes from the tree, never slug prefixes** (`member_account_ids`): prefixes break on a managed
  portfolio's reparented leaves.
- **The server states a card breakdown's cut** (`stripBreakdownCap.ts`), nested lists included, and the client throws
  when its lines differ. The pending strip cuts by yesterday's order, so a card keeps its height when the data lands.

## Net-worth portfolio tree (`portfolio_groups`)

**The tree** (`portfolioGroupTree.ts`, `accountPlacement.ts`, `seedNavTree.ts`)

- **Sidebar, pages, dashboard and Panel share one tree** (`portfolio_group_items` from `net_worth`).
- **The code that creates, moves or renames an account places it** (`placeAccount`) in the same transaction. The boot
  seed never places or moves one and boot fails on a misplaced account, so a migration or script writes the membership.
- **Behaviour comes from the kind** (`accountKindSlugForAccountId`), never from parsing `__` in a slug. Bucket totals
  use the tree (`accountIdsInPortfolioGroupForTotals`), not `dashboard_bucket_slug` tags.
- **Credit cards sit directly under Pasivos › tarjeta de crédito; there are no issuer groups or pages.** A card's issuer
  is `credit_card_account_config.issuer`. A nav-retired card leaves the tree but stays in `member_account_ids`, tab rows
  and charts.
- **A managed portfolio is one bucket under Acciones, its fee caja included.** Filed apart, the fee reads as a huge loss
  on a tiny cash account.
  - A new one is data: an asset group, the leaves reparented under it and a `portfolio_groups` row.
  - The Racional fee import needs exactly one caja, a `brokerage_cash__caja_*` leaf or the one the import creates in
    Acciones (`portfolioCajaClpAccountId`); a second
    portfolio needs that lookup keyed on the bucket.
  - Each account is in at most one group. Credit-card and liability groups hold sub-groups or accounts, not both.
- **Broker cash balances are cash, not investments:** they sit under Efectivo, so buying a stock with them is an aporte
  into Brokerage and sale proceeds a withdrawal. Portfolio cajas stay in Brokerage.
- **A card line's label is the account's name;** no kind-slug short labels.

## Group page charts — server-side "Agrupado" bucketing

**Grouped series** (`groupChartBuckets.ts`, `valuationTimeseries.ts`, `groupMonthlyPlSeries.ts`)

- **The server builds grouped lines and bars; the client never re-aggregates.** Totals are copied verbatim from the
  unclipped block and each block is clipped for display on its own.
- **The tail clip is display only** (`timeseriesTailClip.ts`): it never rewrites an aggregate, so don't sum clipped
  series.
- **Bucket members come from the tree** (`member_account_ids` on Pasivos), never name heuristics.
- **Past the band budget (`CHART_BAND_BUDGET`) the rest is one «Others (n)» band,** in every chart and the skeleton
  alike (`pageChartPlan`), so bands still add up to the Total.
- **Order and band ranking read yesterday's close, never live prices:** the plan feeds the cached sidebar nav.

## Rentabilidad benchmark row (`benchmarkLevels.ts`, `benchmarkComparison.ts`)

**Period %** (`periodPctDailyChain.ts`, `periodReturnsDaily.ts`, `dailyPctSeries.ts`)

- **A period's % is the scope's daily flow-adjusted returns compounded;** the live day alone is one step from its legs.
  A one-step % over a longer period counts a mid-period flow from its first day. Liability-only
  scopes keep the one-step rule.
- **% readers hold only each day's pct** (`dailyPctSeries.ts`), never the cached full daily payload, which exhausted the
  demo instance's heap. `server/scripts/profile-cache-memory.ts` shows what a warm retains.

**Comparison** (`benchmarkComparison.ts`, `irr.ts`, `mortgagePrepaymentComparison.ts`)

- **The benchmark row is a shadow portfolio:** the window's starting value and the same flows on the same days. It ends
  when the real scope reaches zero, and a benchmark with no level leaves the cell empty, never a guess.
- **Money-weighted return is the IRR, never Modified Dietz,** which inflates on long windows with large flows both ways.
- **A new benchmark of an existing kind is a `benchmarks` row, not code;** a mortgage's is not a row but each loan's own
  rate (`loanBenchmarks.ts`), so the list may start with none.
- **Sanity check:** the SPY account against the SPY benchmark differs by tens of pesos over YTD and 1A (ex-date against
  pay-date reinvestment).

## Pasivos liabilities coverage (`referenceCoverage.ts`)

**Coverage chart** (`referenceCoverage.ts`, `CoverageLineChart.tsx`)

- **Coverage is each reference line ÷ everything owed** (mortgage plus cards). Its links are gross (`link_gross`), so
  the cards count once, in the debt, and 100 % is the day the money clears everything.
- **Server-built at both grains and data-driven:** only where a page hosts reference lines and holds a liability
  account. The amount view's debt bands must add up to the total owed.
- **While a card's debt is unknown the total owed lacks it**, so the chart hatches those days (`reference_coverage_gaps`),
  as the card's own chart does (`statement_gaps`, `cc_statement_gaps`) and every total's (`card_debt_gaps`): one mark, `StatementGapAreas.tsx`.
- **The axis is capped and the lines are drawn clamped to it;** the tooltip reads the true values. `allowDataOverflow`
  is no substitute: the line leaves the plot.
