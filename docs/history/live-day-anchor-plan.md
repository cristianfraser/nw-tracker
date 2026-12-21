# Live «Día» anchored on the session (plan, 2026-12-11)

Status: **built** and on `main` since 2026-12-11 (f6651ebc5; the Risky Norris / APV day 04780755a). The current rules are in `.claude/rules/market-data.md` and `valuation-series.md`.

## Why

Today every live day figure anchors on the Chile calendar: today's value minus the value at Chile
yesterday, net of today's flows (`priorDayYmd` in `dashboardAccounts.ts`). For a NYSE holding that
has two effects:

- From Chile midnight to the 09:30 New York open, «Día» reads 0, then jumps to the session's move.
- With off-hours prices on, a trade after the close counts in Chile-today. Between 16:00 New York
  and Chile midnight «Día» is the session's move plus the after-hours move; after midnight it is
  the after-hours move alone, which the session from 09:30 counts again. The same move shows
  under two days, and the live figure disagrees with the history the next morning (the history's
  day D is bar D close − bar D−1 close).

## The rule

1. **«Día» is the regular-session change.** For an account priced by a market with sessions, the
   live day runs from the prior session's official close to now, and rolls at the market's
   **open**: before the open (and on a closed day) it shows the last session's move. It reads the
   same with the off-hours setting on or off.
2. **Off-hours is a separate figure.** While the setting is on and a trade exists after the latest
   official close: latest trade − latest official close (× units, in the unit). It never extends
   the day; at the open it disappears and that move is part of the new session's «Día».
3. **Everything else keeps the Chile day**: dollar and peso cash (the forex day opens at Chile
   midnight), cards, the mortgage, book marks, fund cuotas priced by their publication (reserva,
   AFP, AFC) and crypto (24/7: no session to roll on; Robinhood also anchors crypto at midnight).
4. **History is untouched**: the daily series, its live last point, month, year, total and every
   chart keep the Chile calendar. Only the live day cells move.

Decisions taken (2026-12-11): no session-date label on «Día» (it may differ from the chart's last
bar before the open — accepted); net-worth «Día» sums each holding's own window (accepted); on the
1st of a month «Día» may show last month's session while «Mes» reads 0 (accepted, no label);
NYSE, Santiago and London move together.

Checked against the history rule for Monday → Tuesday (NYSE): at 15:00 «Día» = Mon live − Fri
close; 17:00 = Mon close − Fri close, off-hours = post trade − Mon close; 21:00 = same «Día»,
off-hours = overnight trade − Mon close; Tue 08:00 = same «Día», off-hours = pre-market − Mon
close; Tue 10:00 = Tue live − Mon close, no off-hours figure. Every move is counted once, in the
session the history gives it.

## One anchor function (`server/src/liveDayAnchor.ts`, new)

- `dayMarketOf(accountId): "nyse" | "santiago" | "london" | "chile_day"` from the account's
  holding (`accountHolding`): a stock or option by its (underlying's) registered `market_kind`
  (`crypto24` → `chile_day`); the Risky Norris / APV accounts while valued through the proxy →
  `nyse` (see below) — keyed by the account's declared series (`fund_series_key` on the proxy
  bucket), never by whether the proxy is in force right now, so the anchor cannot flip on a
  sync-state switch; everything else → `chile_day`.
- `liveDayAnchorYmd(accountId, now)`: `chile_day` → Chile today − 1; a market → the day before its
  display session (`nyseDisplaySessionYmd`, `londonDisplaySessionYmd`, a new
  `santiagoDisplaySessionYmd` — prior Chile business day before 09:30 Chile, today from the open,
  the last session on a closed day). The day before the session (not the prior session's date)
  keeps a weekend-dated flow out of the window; the value read on that day is still the prior
  session's close. Throws when the result is not before Chile today (Chile is ahead of New York
  and behind London's open, so it never should be).
- `liveDayAnchorsFor(accountIds, now)`: the per-account map every group reader takes.
- The function reports what it decides on: `noteDayAnchorRead(market)` (a live-input token
  `$anchor:<market>`, like `$mode`), so a cached entry is dropped when the anchor rolls.

**Risky Norris / APV.** Their value follows the NYSE session through the proxy and the
pending-cuota hold, and their per-date value (`riskyNorrisProxyAppliesOnYmd`,
`riskyNorrisProxyCuotaForMtm`) already values a date on the session it reflects. Before wiring
them to `nyse`, read that path and prove with tests: a normal Tuesday morning (Mon's move shown,
cuota published Mon evening or not), a US holiday Chile works (Thanksgiving: an fx-only valuation
day), a Chile holiday NYSE trades (held close), a weekend after a published Friday. If any case
gives a move twice or none, those accounts stay `chile_day` in this round.

**Invariant.** Before the open and on a closed day, a market account's «Día» equals the daily
series' P/L of its session day, in every unit. Checked against the code:

- Pesos: holds. Before the open a dollar stock's today value is the prior bar at the prior day's
  stored fx (market-data.md «Post-close hold…»: «equities from the open»), so «Día» = session
  close × session-day rate − anchor value = the session day's P/L.
- The stock's own currency (a dollar stock in USD): holds (no conversion).
- Any other unit (a dollar stock in EUR, a Santiago stock in USD): `todayValueInUnit` converts
  the native value at today's live rate (`convertValue`, `accountTodayValue.ts:312`), so before
  the open «Día» also carries today's fx move — the same move the history puts in today's row,
  counted twice. **Decided (2026-12-11): one fx rule for every unit** — a market account converts
  at its display session's stored rate until its market opens, as pesos already do. The shown
  value before the open freezes its rate in every unit, not only pesos; one pre-open fx rule
  replaces the pesos-only one (a consolidation).

## The figures

Per account row (`dashboardAccounts.ts`):

- `delta_day` = regular value now − value at `liveDayAnchorYmd` − flows in (anchor, today].
  The regular value is the account's today value outside the off-hours mode
  (`runInOffHoursMode(false, …)` around BOTH `getAccountPositionMeta` and `accountTodayValue`: the
  row builds the position first); the shown `current_value` stays the off-hours one while the
  setting is on. Verify it inside an `|oh:1` build (`runInCacheKeyVariant` pins the build's key
  variant; a nested switch must not store an entry under the wrong key). If it does not hold,
  compute the figure directly: units × (trade − official close), converted once.
- `off_hours_delta` (new, added field) = shown value − regular value, null when they are the same
  source (setting off, session open, no trade after the close, not a NYSE / proxy account).
- `pct_day` = one-step flow-adjusted % from the row's own legs (`flowAdjustedPct`: delta, prior,
  flow), not the daily chain: the chain's start is one date for a whole series and its live point
  carries the off-hours price. Month, year, total keep the chain.
- Cards (`ccFinancingCostBetweenInUnit`) and the mortgage keep the Chile day as now.

Groups: «Día» = Σ members' `delta_day`, the off-hours figure Σ `off_hours_delta`, the day % by
`groupPctFromLegs` over the members' day legs (already the rule's shape in
`dashboardNavCardMetrics.ts`); `chainedGroupPctResolver` stops answering `day`. The cash node's
linked cards stay on the Chile day.

## Readers that move onto the anchor (each computes «Chile yesterday» itself today)

1. `dashboardAccounts.ts:336` — `ctx.priorDayYmd` → per row; `netDepositFlowBetween` from it.
2. `groupGlance.ts:324` — `anchors.day` (cash glance day change) → per-account values at their
   anchors (a `nodeValue` taking a date per account, cards on the Chile day); `:424` day chain →
   the rows' legs.
3. `periodPctDailyChain.ts:36` — `chainPeriodStartYmd("day")` removed; `ChainPeriod` loses `day`.
4. `periodReturnsShortHorizon.ts:155` — the 1D cell takes per-account starts (1W stays 7 calendar
   days).
5. `accountPeriodMarks.ts:120` — the `dtd` branch of `priorCloseFromPerfRows` (no caller asks for
   `dtd`): deleted with `PeriodAnchor`'s `dtd`.
6. `proxyBasketBreakdown.ts:190` — the holdings' day window → the NYSE anchor.
7. `periodReturnsDaily.ts:29` — re-chains every short-horizon cell from its one
   `window_start_date`, which would overwrite the per-account 1D: the 1D cell keeps the legs' %.
8. `benchmarkComparison.ts:285` — the benchmark's 1D: the benchmark instrument's own session
   window (its own market's anchor), beside the scope's legs-based 1D.
9. `dashboardNwBucketTotals.ts:28` — the headline's `prior_closes.day_end`: one date for net
   worth → the sum of each account's value at its own anchor (`day_end` stays as the Chile date
   for display only, or goes).
10. `watchlistStats.ts:250` / `:379` — the chips' `day_prior` (see Chips).

Deliberately Chile yesterday and left so (ordering by yesterday's close, not a day figure), but
computed three times → one `orderingCloseYmd(now)`: `groupChartBuckets.ts:105`,
`groupTabOrdering.ts:34`, `navGlanceOrder.ts:78`.

Follow automatically: the value map's day colour (`row_pct`), the position glance día bars
(`positionGlance.ts:372` reads the row), the nav cards, the strip.

**Chips** (marquee, watchlist, glance quote): the regular chip's change is the ticker's session
change against the same close the account reads; the off-hours chip (`equityOffHoursTodayQuote`)
changes from «the close before the trade's session» (today's 20:00 roll) to the latest official
close, so a card and its chip agree. **Closed days:** `displayDayPct` (`tickerDayDisplay.ts`)
forces a chip to 0 on a day its market is closed («a Saturday marquee shows SPY 0,00 %»), while
the card would show Friday's session all weekend. One rule: the session rule wins — a chip on a
closed day shows the last session's change (as Yahoo does), and the hard 0 goes.

## Other consolidations found

**Standing rule for this work (user, 2026-12-11):** any logic found computed in more than one
place while doing it — anchor-related or not — is consolidated into one function, each in its
own commit ahead of the behaviour change it would otherwise complicate, and added to this list.
The ones found so far:

- `periodAnchorDates.ts`: `priorCalendarMonthKeyFromToday` and `priorCalendarMonthKey` are the same
  function → one.
- The `{day, month, year}` anchor record is built in four places (`dashboardAccounts.ts` ctx,
  `groupGlance.ts`, `proxyBasketBreakdown.ts`, `dashboardNwBucketTotals.ts`) → one
  `periodAnchors(today)` for month and year beside the per-account day.
- Prior year-end: `inversionesPerfSeries.ts:78` (`priorYearEndYmd`) and `accountPeriodMarks.ts:109`
  rebuild `priorPeriodEndYmd("ytd")` → use it.
- `accountPeriodMarks.ts`: the `ytd` branch repeats `monthEndCloseFromPerfRows`'s «latest close on
  or before» walk → one helper.
- `periodPctDailyChain.ts`: the `import_key` lookup + ref building is written three times → one.
- Previous close: `equityQuote.ts` (four builders), `liveMarketQuotesSync.ts`
  (`priorCloseForLiveSession` / `…NonSession`) and the off-hours quote each find «the close
  before». Readers move to one `sessionPreviousClose(ticker, now)` = stored close on or before the
  ticker's day anchor. The writer may keep Yahoo's figure on the stored row, but no reader picks
  it over the stored close without a test showing they agree (split days).
- Session edges: `offHoursSessionEdges.ts` is a NYSE-only edge job. It becomes one
  `marketSessionEdges.ts` job for the three markets' opens (NYSE 09:30 New York, Santiago 09:30
  Chile, London 08:00 London) and the NYSE 16:05 close edge, with the off-hours variant drop as
  one of its subscribers and the day-anchor roll (publish `$anchor:<market>`, drop what read it)
  as another.
- `nyseDisplaySessionYmd`: its after-close and in-session branches return the same thing → one.

## Client

- Card «Día» row and the account / glance day cells: an off-hours line under «Día» when
  `off_hours_delta` is non-null, with the existing `OffHoursMark` (session icon, New York time),
  i18n in `master.json`. Desktop and mobile renderings together.
- No label on «Día». Added fields only: no `API_VERSION` bump.
- The roll reaches open tabs: `$anchor:<market>` is a live-input token like `$mode` — named in
  `X-Live-Inputs` by every response that read it, published in the stamp's `moves` at each open,
  matched by the client's `queryReadsMovedPrice`. Without it a quiet Santiago ticker at 09:30
  leaves a tab on yesterday's move. The warmer rewarms the selected bundles at each edge.

## Phases

Every push to `main` deploys, so each phase must leave production no worse than before.

1. **Pure refactors, no number changes:** the duplicate date helpers, `periodAnchors`,
   `orderingCloseYmd`, the `import_key` ref helper, the `dtd` branch, `nyseDisplaySessionYmd`;
   `liveDayAnchor.ts` returning Chile yesterday for every account, every reader in the list
   calling it (group readers already taking per-account dates). Tests and history unchanged.
2. **Session anchors + off-hours split, one push** (phase 2 alone, with off-hours on, would make
   «Día» the session plus the off-hours move until the next open — worse than today): the market
   branches, `santiagoDisplaySessionYmd`, the edges job and `$anchor:<market>` end to end, the
   one-step day %, regular vs shown value, `off_hours_delta`, the previous-close reader swap, the
   chips' closed-day rule, the one pre-open fx rule for every unit, the client line.
3. **Risky Norris / APV on the proxy's valuation day** (built as `rn_proxy`, not raw `nyse`: the
   proxy's day is `heldProxyValuationDayYmd`, so an fx-only day — a US holiday Chile works — is a
   day of its own and its move is shown once; the basket tile reads the same anchor).
4. Rules: `market-data.md` (off-hours, edges, chips), `valuation-series.md` (nav card day),
   `client-ui.md` (card day row), and the «one definition of a period's return» text in
   `periodPctDailyChain.ts` (the day leaves the chain).

## Tests (synthetic fixtures)

- The Monday → Tuesday walk above, setting on and off, NYSE.
- Santiago before 09:30 Chile, London before 08:00 London, each on a trading day and a holiday.
- A weekend-dated deposit and buy (outside the window); a buy on the session day (a flow).
- Group «Día» = Σ members with mixed markets; group day % from legs; the cash node's cards.
- The 1st of a month before the open.
- `liveDayAnchorYmd` never ≥ Chile today, across DST changes in Chile, New York and London.
- The invariant: before the open and on Saturday, Sunday and a holiday, a market account's «Día»
  equals the daily series' P/L of its session day, in CLP, USD and EUR.
- A cached dashboard row is rebuilt, and a tab told, when the anchor rolls at the open with no
  price move.
- History unchanged: a one-off before/after comparison of the daily series, monthly rows and
  Rentabilidad month / year windows on a copy of the database — run, not committed.

Tests that pin today's identity («the card's day equals the daily series' today row») and what
each becomes — after the open it still holds; before the open and on closed days the card's day
is the session day's P/L: `dashboardNavCardMetrics.test.ts`, `dashboardRowsInEur.test.ts`,
`periodPctDailyChain.test.ts`, `periodReturnsShortHorizon.test.ts`, `periodReturnsDaily.test.ts`,
`positionGlance.test.ts`, `navValueMap.test.ts`, `groupConsolidatedTables.test.ts`,
`accountDetailBundle.periodReturns.test.ts`, `londonMarket.test.ts`, `dailySeries.test.ts`,
`tickerDayDisplay.test.ts` (the closed-day 0 goes).
