# Markets as data: one session engine, any exchange — plan (2026-12-15)

Status: **built, phases 1–6, and on `main`** (branch `markets-as-data` fast-forwarded to 00c23d20d on 2026-12-16; migrations 442, 443 and 445). Decisions
taken at the recommendations: C keep the Chile bank-day calendar for Santiago, D keep the ids with
`calendar_code`, F declared leaf names. E (dividends in won / yen at a dollar broker) is deferred: the
demo holds the Asian stocks without dividends. Before the next demo release the home server must publish
a new market asset (the spec grew by five tickers and their pairs). The rule set now lives in
`.claude/rules/instruments.md` («Asian markets») and `market-data.md`; the rest of this file is the plan
as written.

Originally: **plan, nothing built; unblocked.** It waited for `docs/history/money-integers-plan.md` (the user's
instruction, 2026-12-15), which is on `main` since 2026-12-16 (migrations 434–441). §8 lists where the
two plans meet. Survey of the code at `c47d7ebef`, rechecked 2026-12-16 at `73edfa7e4`: of the files
this plan touches only `holidayCalendarsApply.ts` changed (the feriados.cl check is now one condition
per year, `holiday-check:<year>`; §2.3 adds the session write beside it) and `displayUnits.ts` gained
the money helpers (§8).

The question behind it: the demo should hold Korean (later Japanese and Hong Kong) stocks — a
semiconductor / memory play (SK hynix `000660.KS`, Samsung Electronics `005930.KS`) — so an evening
visitor sees one market live while New York, London and Santiago sit on their closes. Today each
market is hand-written code; adding three more would repeat the London work (docs/demo-app-features-plan.md
§2) three times. This plan turns a market into a database row read by one generic session engine,
then adds Korea as data.

---

## 1. What a market is today

The database holds one fact per ticker: `market_symbols.market_kind`, constrained to
`('nyse', 'santiago', 'london', 'crypto24')` (migration 303). Everything that gives a kind meaning is
code:

| Piece | Where | Per market |
|---|---|---|
| The kind | `EquityMarketKind` (`equityQuote.ts:28`), `MarketSymbolKind`, the `market_kind` CHECK; on the wire in `dto/accounts.ts:277` (`market_kind`, worded by the client through i18n in `PositionGlance.tsx:170`) and `SessionMarket` (`contracts/src/liveInputs.ts:28`, the `$anchor:<market>` live-input tokens) | a value |
| Clock and session | `nyseSession.ts`, `londonSession.ts`, the Chile wall clock (`chileDate.ts`) | a file each |
| Trading days | `holiday_calendars` / `holidays` (migration 417; ingest kind `calendar.holidays`, Python `holidays` library, applied by `holidayCalendars/holidayCalendarsApply.ts`) for **Chile and NYSE**; `LSE_CLOSED_YMD` still a static set in `marketHolidays.ts` (2023–2027; holiday-calendars-plan «Later» moves it to the library) | NYSE/Chile data, LSE code |
| Readers that branch | `equityQuote.ts`, `equityEodSync.ts`, `equityYahooEod.ts`, `liveDayAnchor.ts`, `watchlistStats.ts`, `accountSyncSources.ts`, `demoData/market.ts` (switches ending in `unknownEquityMarketKind`; ~10 `case "london"`), plus 4 `=== "santiago"` tests | a branch each |
| Session edges | `marketSessionEdges.ts`: each market's open edge rolls its live day anchor; the NYSE-only off-hours variant edges (09:30 / 16:05 New York) | a scheduled edge each |
| Live quotes | stream gate `streamTickInSession`, poll cadence (`nextLiveQuotesTickAtMs`: 2 min while a priced market is in session), held print after the close (`equitySessionClosedForDay`, `equityHeldSessionQuote`) | a branch each |
| EOD sync | `stocks_nyse` (from 16:05 New York, settled by Yahoo's own bar), `stocks_santiago` (17:10 Chile), `stocks_london` (16:40 London) — `syncSourceIds.ts`, `SYNC_SOURCES` in `globalSyncStale.ts`, `globalSyncAll.ts`, `globalSyncScheduler.ts`, `syncRunLog.ts`, `globalSyncState.ts`, `routes/sync.ts`, i18n `importSync.sync.sources.*` | a source each |
| Yahoo mapping | `priceProviders/yahoo.ts`: `exchangeTimezoneName → market_kind` | a mapping each |
| Watchlist EOD lists | `listWatchlist{Nyse,Santiago,London,…}TickersForEodSync` (`watchlist.ts`) | a function each |
| Demo market | the synthetic writer's trading-day skip, `DEMO_TICKERS`, `EQUITY_ANCHORS`, the published market asset's spec | per market |

Account ↔ source links are not stored (migration 409 dropped `account_sync_sources`); they are read at
request time by `inferSyncSourcesForAccount`.

Santiago's session today follows the **Chile bank-day calendar** (`isChileBusinessDay`, 09:30–17:05),
not a Bolsa calendar. Past their coverage, the calendars behave differently today: NYSE throws
(«run the calendar.holidays ingest»), Chile's bank-day predicate reads later days as weekdays, LSE
reads days outside 2023–2027 as weekdays.

## 2. Target model

### 2.1 Ids stay; the calendar is a column

The four ids stay exactly as they are (`nyse`, `santiago`, `london`, `crypto24`) and new markets get
ids of the same kind (`seoul`, `tokyo`, `hong_kong`). The ids are on the wire (`market_kind`,
`SessionMarket`, `$anchor:<market>`) and in stored state (sync source ids, failure streaks, condition
keys), so keeping them means no `API_VERSION` bump, no stored-id migration and no Chile bank calendar
labelled «XSGO». A new id is an additive change: the DTO union and the client's i18n keys
(`accountDetail.positionGlance.market.<id>`, sync source labels) grow with it.

### 2.2 Tables

```
markets (
  id TEXT PRIMARY KEY,                 -- nyse, santiago, london, crypto24, seoul, …
  calendar_code TEXT,                  -- XNYS, XLON, XKRX…; null for santiago (Chile bank days) and crypto24
  time_zone TEXT NOT NULL,             -- IANA: America/New_York, Asia/Seoul, …
  always_open INTEGER NOT NULL,        -- 1 for crypto24 (no session rows)
  eod_due_local TEXT,                  -- local time the EOD run is due after the close: nyse 16:05, london 16:40, santiago 17:10
  off_hours_quotes INTEGER NOT NULL,   -- 1 for nyse only (the off-hours setting and its cache variant)
  past_coverage TEXT NOT NULL CHECK (past_coverage IN ('throw', 'weekdays')),  -- today's behaviour, per market
  covered_from TEXT, covered_through TEXT
)

market_sessions (
  market TEXT NOT NULL REFERENCES markets(id),
  session_date TEXT NOT NULL,          -- the exchange's own local date
  open_utc TEXT NOT NULL, close_utc TEXT NOT NULL,
  break_start_utc TEXT, break_end_utc TEXT,   -- Tokyo 11:30–12:30, Hong Kong 12:00–13:00; null elsewhere
  PRIMARY KEY (market, session_date)
)

market_yahoo_zones (time_zone TEXT, exchange TEXT, market TEXT REFERENCES markets(id))  -- registration
```

- Inside coverage, a day with no row is closed. Half days and late opens (KRX opens 10:00 on the
  university exam day) are other times on the row — no special cases.
- `market_symbols.market_kind` keeps its name and its values; its CHECK becomes a foreign key to
  `markets(id)` (table rebuild, foreign keys off; **both** triggers naming `market_kind` —
  `mark_input_market_symbols_au` and `write_log_market_symbols_au` — re-created in order).
- `exchange` stays provenance; the calendar is a property of the market, not the venue (every US
  venue is `nyse`), which keeps migration 306's reason for dropping `mic` intact.

### 2.3 One write path keeps sessions in step with holidays

`market_sessions` is the only answer to «does market X trade on day D, and when». `holidays` stays
what names days on the calendar UI, and Chile's bank-day predicate stays on `holidays` (not a market).

So a holiday change never leaves sessions stale: **`holidayCalendarsApply` regenerates the sessions
of every market derived from that calendar in the same transaction** (NYSE from the NYSE holidays
until phase 3; Santiago from the Chile holidays for as long as decision C keeps it there). Once a
market's sessions come from a session library (phase 3), the same ingest writes them and checks NYSE
against `holidays` (every NYSE holiday a weekday without a session and vice versa), failing the run on
a disagreement.

### 2.4 One session engine

`marketSession.ts` replaces `nyseSession.ts`, `londonSession.ts` and the per-kind switches:

```ts
sessionOn(market, localYmd): Session | null
sessionAt(market, instant): { session: Session; phase: "pre" | "open" | "break" | "closed_after" } | null
lastClosedSession(market, instant): Session      // EOD resolver, held print
previousSession(market, session): Session        // live prior close, watchlist 1W anchor
sessionsBack(market, instant, n): Session[]
eodDueAt(market, session): instant
chileDayOf(market, session): Ymd                 // §3
```

- Reads an in-memory copy of `market_sessions` (loaded once, reloaded on the calendar ingest's
  logged write), as `marketHolidays.ts` loads `holidays` today; hot predicates never query per call.
  Under Vitest it follows the shared-module rules: read at call time, reset per file.
- Past coverage it does what `markets.past_coverage` says (today's behaviour per market, so phase 2 is
  identical); new markets get `throw`.
- `crypto24` (`always_open`) is open always and dated on the UTC day, as today.
- **A leftover id branch must not compile silently.** Market ids are branded (`MarketId`, built only
  from the table), and `check:conventions` refuses a string literal of a market id compared with
  `===` outside `marketSession.ts` and the seed (a `market === "santiago"` would otherwise compile and
  fall through to the else branch).

### 2.5 EOD sync per market

The three sources keep their ids. Their logic becomes one function parameterized by market
(`stocks_<id>`: due at `eodDueAt` of the last session, carry-over until caught up, capped at the due
session, dividends and splits read; NYSE keeps «settled only by Yahoo's own daily bar»). A new market
adds `stocks_<id>` with no new code; labels from i18n by id, times from the row's `time_zone`
(`SyncWallTime.timeZone` already carries it); the watchlist EOD lists become one query by market.

### 2.6 Session edges and live quotes

`marketSessionEdges.ts` schedules every market's open edge (live day anchor) from `market_sessions`;
a break is a held print like the close. The off-hours variant stays on markets with
`off_hours_quotes` (NYSE). `streamTickInSession`, the poll cadence and the held print ask the engine.

### 2.7 Registration

`priceProviders/yahoo.ts` maps `exchangeTimezoneName` (plus `exchange` where a zone has two calendars)
through `market_yahoo_zones`; an unknown zone is refused, naming the table.

### 2.8 Currencies

KRW (0 digits, `₩`), JPY (0, `¥`), HKD (2, `HK$`) as `currencies` rows, `tier = 'on_demand'` (not
display units: `displayUnits.ts` lists the core tier only). Yahoo's pairs are dollar-based: `KRW=X` =
won per dollar, so the row is `pair_base` usd, `pair_quote` krw — the reverse of EUR's row (`EURUSD=X`,
base eur). Known gaps (phase 0 confirms the full list):

- `fxPairsSync.loadedFxPairs` loads **core-tier pairs only**: widen to every pair some holding or
  watchlist symbol needs; check nothing assumes `code = pair_base`.
- `fxLive.ts` gives live rates to core pairs only, inside the **forex day** (a weekday before 17:05
  New York). At 22:00 Chile the forex day is closed anyway, so a live KRW quote converts at the
  stored day closes (KRW/USD, USD/CLP) — phase 0 checks that `rates.ts` reads a non-live pair's
  stored close for today instead of throwing.
- Fx coverage (`fxCoverage.ts`), the warmers, `rates.ts` routing (direct, via USD, via CLP).
- Trades settle in the cash account's currency whatever the stock quotes in
  (`validateTradeSettlement`), so IBKR's dollar cash buys a KRW stock with no counter leg.
  `equity_dividends` already takes any currency (`currency REFERENCES currencies`; `equityDividends.ts`
  stamps each row with the symbol's quote currency), so a KRW dividend per share stores as market
  data; the cash dividend is a movement in the cash account's currency (dollars at IBKR), converted
  from shares × KRW per share at the day's rate by whoever writes it (decision E).

## 3. The blocking question: sessions that straddle Chile midnight

Every market today trades inside one Chile day. Asian sessions do not:

| Market | Local session | Chile, summer (UTC−3) | Chile, winter (UTC−4) |
|---|---|---|---|
| Seoul | 09:00–15:30 | 21:00 (day − 1) – 03:30 | 20:00 (day − 1) – 02:30 |
| Tokyo | 09:00–15:30, break 11:30–12:30 | 21:00 (day − 1) – 03:30 | 20:00 (day − 1) – 02:30 |
| Hong Kong | 09:30–16:00, break 12:00–13:00 | 22:30 (day − 1) – 05:00 | 21:30 (day − 1) – 04:00 |

What the app already decided (docs/history/live-day-anchor-plan.md, docs/off-hours-prices-plan.md, AGENTS
«An account's value»):

- **Today's value** reads the live quote while the market is in session (no off-hours setting
  involved: that is NYSE's pre/post trading, a different thing).
- **«Día» rolls at each market's open**: the live day runs from the prior session's official close to
  now, before the open it shows the last session's move. It is not the Chile day.
- **History keeps the Chile calendar**: the daily series, its live last point, month, year, total.
  A stored bar is dated by its exchange's date.

Applied to Seoul's session dated the 16th (opens 21:00 Chile on the 15th):

- **21:00–24:00 on the 15th:** the session is open, so today's value is live and «Día» = live − Seoul
  close of the 15th. **The Korean stocks move in the evening window** — the point of the request. The
  chart's live last point (Chile day 15) carries that live value.
- **00:00 on the 16th:** Chile day 15 becomes history. Its stored point reads the bar on or before
  the 15th = Seoul's close of the 15th, **not** the live value it showed at 23:59. The chart's 15th
  point moves back at midnight; the move reappears on the 16th's point. «Día» does not change at
  midnight (anchored on the session).
- **03:30:** the held print; from `eod_due_local` the bar of the 16th is stored under the 16th. Stored
  history never runs ahead of Chile today.

That midnight step is the one new thing. It is the same kind of mismatch the anchor plan accepted
(«Día» may differ from the chart's last bar before the open), but on the chart itself, so it was a
decision (B). **Decided 2026-12-15: B1.**

- **B1 (chosen): bar date = exchange date, mapped to the same Chile day; today's live point is
  the live quote.** Above. Every move is counted once in history (on the session's own date); the
  live last point between the open and Chile midnight shows a move the history files under tomorrow.
- **B2: a straddling session values the Chile day it opens on** (`chileDayOf` = open's Chile date):
  the 23:59 live point and the stored 15th point agree, but the 15th's point stays live until 03:30
  on the 16th (history past Chile midnight is no longer settled; the history tier's day boundary and
  the warm schedule change), and Seoul's bar of the 16th is filed under Chile's 15th.
- **B3: Asian holdings show no live value before Chile midnight** (held close until 00:00). Simple,
  no midnight step — and the evening window shows nothing, which defeats the purpose.

Phase 0 audits every reader that compares a bar date with Chile today under B1 and lists each change:
the EOD display rule «latest bar ≤ Chile today» (`equityQuote.ts:272`), series capped at the due
session, grids that never pass today, `holdingPriceAt` / `accountTodayValue`, the history tier's
boundary, `market_day` in the daily series, the watchlist 1W anchor, the dependency tokens
(`$anchor:<market>`) and the warmer's 00:05 Chile rebuild (the midnight step must drop what read the
live point).

## 4. Phases

**Phase 0 — research and pins (read-only).**

- Session library: `exchange_calendars` 4.13 (PyPI; Python ≥ 3.10, < 4; numpy, pandas,
  korean_lunar_calendar) lists XNYS, XLON, XSGO, XKRX, XTKS, XHKG with breaks, early closes and late
  opens. Check it installs in the Intel `ingest/python/.venv` (Python 3.13, uv, `uv sync --frozen`)
  and the gate worktree's venv; compare it with the NYSE and LSE lists on file (2025-01-09, the
  coronation day). Fallback: `holidays.financial_holidays` for the days plus per-market default times
  in `markets`.
- Yahoo, checked 2026-12-15: `000660.KS`, `005930.KS` quote KRW, zone `Asia/Seoul`, exchange `KSC`,
  monthly history from 2000; `8035.T` JPY `Asia/Tokyo`; `0981.HK` HKD `Asia/Hong_Kong`. Still to check:
  daily bar timestamps (for `yahooBarYmdFromUnix`), whether the price stream
  (`streamer.finance.yahoo.com`) serves `.KS` symbols and with what delay, and the poll's
  `regularMarketPrice` during the session.
- The §3 audit under rule B1.
- Currency audit (§2.8): every core-only or `code = pair_base` assumption; what converts a live KRW
  quote at 22:00 Chile.
- An inventory of every remaining per-market branch (client included: `tickerDayDisplay.ts`'s
  calendars, `PositionGlance`), to size phase 2.

**Phase 1 — tables, seeded to reproduce today exactly.** Migration: `markets`, `market_sessions`,
`market_yahoo_zones`. The hook seeds the four markets with today's behaviour: NYSE sessions from the
NYSE `holidays` rows over their coverage (`past_coverage = 'throw'`), Santiago from Chile business
days 09:30–17:05 Chile (`'weekdays'`), London 2023–2027 from `LSE_CLOSED_YMD` with the 24/31 Dec half
days as full sessions (`'weekdays'`), crypto24 always open; the times today's code uses.
`holidayCalendarsApply` regenerates the derived sessions from here on (§2.3). Migrations after 407 run
on fresh databases, so the Vitest base and the demo build get the same rows with no Python. Nothing
reads the tables yet.

**Phase 2 — the engine, readers moved, behaviour identical.** `marketSession.ts`, every per-market
reader moved (§1), the session edges and live gates from the table, the branded id and the convention
rule (§2.4); `market_symbols` rebuilt with the foreign key.

Proof, in order:
1. **An equivalence run before the old code is deleted:** a one-off test that, for every market and
   every minute boundary that matters (each session's open, close, close + grace, EOD due time, Chile
   midnight, the forex day end) across the covered range and a year either side, asks the old
   predicates (`isNyseRegularSessionOpen`, `isLondonTradingDay`, `equitySessionClosedForDay`,
   `equitySessionYmdForTicker`, `priorLondonSessionYmd`, …) and the engine, and fails on any
   difference. `payload-diff` runs at one instant and cannot prove session gates.
2. `npm run payload-diff` identical (the payload side).
3. Then `nyseSession.ts`, `londonSession.ts`, `LSE_CLOSED_YMD` and the per-kind switches are deleted.

**Phase 3 — real calendars, as listed changes.** The calendar ingest (or a sibling kind
`calendar.sessions`) writes `market_sessions` for nyse and london from the session library and extends
coverage yearly; a coverage end notifies early (a condition key). Each behaviour change is its own
commit with its diff listed: NYSE early closes (the day after Thanksgiving, 24 December), LSE half
days, 2025-01-09, history before 2024. Santiago moves to the Bolsa calendar only if decision C says so.

**Phase 4 — EOD sync per market** (§2.5) and the sync panel by market.

**Phase 5 — Korea.** `markets` row `seoul` (`calendar_code` XKRX, sessions from the library,
`past_coverage = 'throw'`), `market_yahoo_zones` `Asia/Seoul`, the KRW row and its pair (§2.8), the
rule of §3 in place. Demo: `DEMO_TICKERS` + `000660.KS` and `005930.KS` (`market_kind: "seoul"`,
`quote_currency: "krw"`, display names per decision F), `EQUITY_ANCHORS` for the synthetic market
(skipping non-XKRX days), a story beat at IBKR (dollar cash buys a memory position, whole shares, no
dividend until decision E), `invariants.ts`'s net-worth band rechecked. The market asset's spec grows:
**publish a new asset from the home server before the next demo release**
(docs/history/demo-market-publish-plan.md). Rehearse the evening window (21:00–00:30 Chile) on a demo
database before release.

**Phase 6 — Japan and Hong Kong**, each a row plus demo tickers (`8035.T` Tokyo Electron, `6857.T`
Advantest; `0981.HK` SMIC); the lunch break exercised (Tokyo 11:30 local: held print, 12:30 live
again).

## 5. Checks

- Phase 2: the equivalence run clean, payload-diff identical, an unknown market id throws, a
  `=== "santiago"` outside the engine fails `check:conventions`.
- A Seoul weekday under rule B1: 21:30 Chile — live quote, «Día» against the prior Seoul close; 23:59 —
  the chart's last point live; 00:05 — the previous day's point back on its bar, «Día» unchanged;
  03:45 — held print; from close + due time the bar stored under its exchange date; a Korean holiday
  flat with a 0 «Día».
- The calendar ingest fails on an NYSE disagreement between `holidays` and `market_sessions`.
- The demo build with the new asset; `invariants.ts` passes.

## 6. Decisions for the user

- **A. Zero-digit currencies vs money-integers (§8). Settled**, and since 2026-12-16 moot: that
  plan's migration 440 drops the generated columns and their frozen scale list, so after its merge a
  new currency is a `currencies` row with the right `minor_digits`, nothing more (§8).
- **B. The evening window** (§3): B1 (live in the evening, the chart's day point steps back at Chile
  midnight), B2 (the session values the Chile day it opens on), B3 (no live value before midnight).
  **Decided 2026-12-15: B1** — live in the evening; the chart's day point steps back at Chile
  midnight, accepted.
- **C. Santiago's calendar:** keep the Chile bank-day calendar (today) or move to the Bolsa's own
  sessions (XSGO). Recommended: keep through phase 2 (identical proof), decide with phase 3's diff.
- **D. Market ids:** keep today's ids plus a `calendar_code` column (§2.1, recommended: no API bump, no
  stored-id migration), or rename to calendar codes (an `API_VERSION` bump and a state migration).
- **E. Korean dividends:** storage no longer blocks them (§2.8). In the demo story or not: Samsung and
  SK hynix pay quarterly; the story's dividend movement at IBKR is in dollars, so the generator converts
  shares × KRW per share at the day's rate (the broker dividend statement is still dollars-only, which
  fits a dollar account). Recommended: yes, from phase 5, so the demo shows a foreign-currency dividend
  landing in dollar cash.
- **F. Leaf names for numeric tickers:** declared names («SK hynix», «Samsung Electronics») or the codes.

## 7. Risks

- **A silent default is the failure mode** (the London plan's lesson): a reader left on a
  `santiago ? … : nyse` ternary prices a new market on New York hours. The branded id and the
  convention rule (§2.4) catch it; deleting the per-kind files catches the rest.
- **Sessions that straddle Chile midnight** (§3) are new for the whole valuation stack: the riskiest
  part, rehearsed in the evening Chile window on the demo database before release.
- **Coverage ends** make pricing throw at a year's turn when the ingest stops (intended); it must
  notify well before.
- **A heavier ingest venv** (pandas) on the home server and in the gate worktree.
- **Demo asset ordering:** a release before the new asset is published fails the Render build (by
  design).

## 8. Interaction with `docs/history/money-integers-plan.md`

- **Order:** that plan is on `main` (2026-12-16); nothing here waits on it any more.
- **The scale of a stored amount (decision A, moot).** The money rebuilds 434–439 carried a frozen scale list (`MINOR_SCALES_V1`, `moneyMinorRebuild.ts`:
  `clp 1, usd 100, eur 100, uf 10000, krw 1, jpy 1, hkd 100`) only in the transitional generated
  columns; its phase 5 took the list out of the constraints, and migration 440 drops the generated
  columns. From then on a moved amount is `<column>_minor` ÷ 10^`currencies.minor_digits`, read at
  query time (`minorAmountSql`, `server/src/moneySql.ts`). So phase 5 here adds KRW, JPY and HKD as
  plain `currencies` rows — **krw 0, jpy 0, hkd 2** — and any later currency is a row too.
- **`minor_digits` is fixed.** Once a `_minor` row exists in a currency, changing its `minor_digits`
  would rescale every stored amount in it silently (×10 per digit). Migration 441 (asked for by this
  plan) refuses it: trigger `currencies_minor_digits_fixed_bu`,
  text from `CURRENCY_MINOR_DIGITS_FIXED_TRIGGER` (`moneySql.ts`), held by `triggersCurrent.test.ts`;
  a rescale is its own migration (drop the trigger, rescale, set the digits, re-create it). Inserting
  a row is unaffected, so phase 5 here inserts each currency with its final digits and needs nothing
  more.
- **What stays decimal there stays decimal here:** prices (`equity_daily.close` in KRW), dividends per
  share (`equity_dividends`), rates (`fx_rates`), converted figures. A Korean trade's cash leg is in the
  cash account's currency (dollars at IBKR), so the demo story stores no KRW amount as money unless a
  KRW cash account exists. Any money a writer stores goes through `toMinorIn` (`displayUnits.ts`),
  which throws on a figure that is not a whole coin: a KRW or JPY amount must be whole won or yen, and
  a dollar dividend converted from KRW per share is rounded to the cent (`roundToMinorIn`) before it is
  written.
- **Its quantities follow-up (its decision 5)** puts a per-instrument scale on `market_symbols`, which
  phase 2 here rebuilds. Whichever runs second adds its change in its own rebuild; if both are in
  flight, one rebuild carries both. KRX shares are whole shares.
- **Migration numbers:** phase 1's migration is the next free number after `main`'s last (441 at
  2026-12-16); never renumber one already applied anywhere.
