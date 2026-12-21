# Off-hours US stock prices: one server setting, a session icon where they show

Status: **built** — phase 1 (off-hours trades stored apart, 483a0bb9d) and phases 2+3 (the
setting, the price rule and its flags, 6ca845cbf), 2026-12-07; the Risky Norris / APV accounts
follow the basket's off-hours trades (1fa2308fa, 2026-12-08); the off-hours figure on the group
glance and the cards (54d5ccdb2, 6b98239dd, 2026-12-11). Open: the Phase 0 observations, and
venues other than the US overnight session.

## Goal

From 2026-12-06 US exchanges trade 23 hours a day, five days a week (Nasdaq, NYSE Arca, Cboe
EDGX, 24X):

| ET | Session |
|---|---|
| 04:00–09:30 | pre-market |
| 09:30–16:00 | regular |
| 16:00–20:00 | post-market |
| 20:00–04:00 | overnight, counts toward the next trade date |

Friday 20:00 → Sunday 20:00 is closed. (Until 2026-12-08 the plan had a 20:00–21:00 pause and
an overnight from 21:00; Phase 0 showed Yahoo's overnight session runs 20:00–04:00 unbroken, so
the clock was widened, see «Verdict» below.)

1. **One server-side setting, «off-hours prices»** (on / off). Off = everything exactly as now:
   same figures, and no extra cache drops or tab refetches from off-hours trades.
2. **On:** outside the regular session, today's value of a US stock (`market_kind` `nyse`) uses
   the latest off-hours trade instead of the last official close. That covers the dashboard, net
   worth, group pages, account pages, day P/L, the marquee, the watchlist and each chart's live
   point.
3. **Every figure that used an off-hours price shows its session icon (sunrise, moonrise or moon; see «Decided»); the number itself is not dimmed.** This
   applies on the dashboard, the group pages and the account pages, and a tooltip names the
   session and the trade time.
4. **Both variants stay cached.** The selected one is kept fresh as now. The other is kept
   present but refreshed only every 15 min, so a switch shows figures at once and then catches
   up.

## What does not change, whatever the setting

- **The official 16:00 close stays the day's close.** It is what `equity_daily` stores, and it
  anchors history, the daily series' past days, closing prices, tax lots, dividends and the
  Rentabilidad table.
- **The Risky Norris / APV proxy itself stays on official closes** (`riskyNorrisProxyMtm.ts`),
  because it estimates a cuota that Fintual values at the 16:00 closes. Today's figure is then
  overlaid with the basket's off-hours trades (built later: docs/history/off-hours-proxy-plan.md,
  `rnProxyOffHours.ts`), and those accounts show the moon while it applies.
- **Santiago, London and crypto are unchanged.** Santiago and London have no off-hours session
  in this plan, and crypto already trades around the clock.
- **The demo is forced off** (`deploymentProfile()`: read-only, half a CPU).

## The dollar for an off-hours mark

The mark's date is the Chile day, and its fx follows the existing paired-fx rule (`rates.ts`,
`shouldUseLivePairQuote`):

- **Post-market (16:00–20:00 ET) and the pause:** the Chile day's USD/CLP is live until
  17:05 NY, then that day's stored close.
- **Overnight before Chile midnight** (21:00–22:00 ET in December; the gap shifts with the two
  DST calendars): still that day's stored close.
- **Overnight after Chile midnight:** a new Chile day, whose forex day is open, so the overnight
  price is converted at the **live** USD/CLP of the new day.
  - Today the pre-open branch pins the prior day's stored fx (the «known asymmetry» in
    market-data.md); with the setting on, an off-hours mark uses the mark date's rate like every
    other branch.
  - With the setting off, nothing changes.

## What is there today (2026-12-06)

- **Stream** (`yahooPriceStream.ts`, `yahooPricingData.ts`):
  - field 7 `marketHours` is decoded as 0 pre, 1 regular, 2 post, 3 extended;
  - an absent field 7 reads as 0 (`pre`, the protobuf default) and any other value silently
    becomes `extended`;
  - `streamTickInSession` keeps only `regular` ticks inside the NYSE session clock;
  - the watchdog (3 min without a frame) and the coverage window run on the regular-session
    clock only.
- **Poll** (`fetchYahooLiveQuote`, `equityYahooEod.ts`):
  - reads chart `meta.regularMarketPrice` and `regularMarketTime` every 5 min outside the
    session;
  - a missing `regularMarketTime` falls back to `Date.now()`, a canonical-field fallback to
    remove.
- **Storage:** `live_market_quotes (symbol, kind, value, currency, session_ymd, previous_value,
  fetched_at)`. There is no session column and no trade time, and `fetched_at` moves on every
  re-stamp.
- **Readers:**
  - `shouldUseLiveEquityQuote` is live only during 09:30–16:00;
  - `equityHeldSessionQuote` holds the session's last print from 16:05 until the closing
    price is stored;
  - otherwise readers use the stored close;
  - the choke points are `holdingPriceAt` (`holdingPrices.ts`), `equityTodayNativeValue`
    (`brokerageEquityMtm.ts`), `equityBrokeragePositionMeta`, `accountTodayValue`
    (`accountTodayValue.ts`) and the quote resolver (marquee / watchlist).
- **Dependencies:** a live-quote write publishes moves by ticker (`noteLiveQuotesChanged`), and
  the gates report the ticker whatever they decide (`noteLiveTickerRead`). An entry that read a
  ticker is dropped on that ticker's move, and a tab refetches when its `X-Live-Inputs` name it.
- **Settings storage:** `app_settings` is a *logged* table (`markInputTriggers.ts`). A write
  is a valuation-table write in `dropForChanges` (`cacheRegistry.ts`), which drops the history
  tier and every family whole. It must **not** hold this setting, or a switch would drop both
  variants.
- **Dimming precedent:**
  - `sync_stale` on `DashboardAccountRow` and `NavCardValueDto`;
  - the nav card's flag is set when every row in its subtree is stale
    (`dashboardNavCardMetrics.ts:568`);
  - rendered as opacity 0.38 (`DashboardCardValue.module.css .syncStale`,
    `DashboardCardBreakdown.module.css .rowStale`).

## Phase 0: observe (no code)

1. **Tonight, 23:47 Chile (21:47 ET):**
   - SPY / QQQ chart meta;
   - daily bar timestamps (`range=5d`);
   - minute bars with `includePrePost=true`;
   - ~3 min of stream frames decoded by a standalone script that reads field 7 raw (absent vs
     value), since the repo decoder can't tell absent from 0 or name an unknown code.

   This answers whether overnight trades reach Yahoo's stream, which code they carry, whether
   `regularMarketPrice` / `regularMarketTime` stay on the regular session, and whether bar dates
   moved.
2. **Monday before 16:00 ET** and **Monday after the close / Tuesday:** repeat, and check that
   Monday's `equity_daily` close equals the official close with no bar re-dated. The 21-day
   `ON CONFLICT … DO UPDATE` in `brokerageEquityMtm.ts` would rewrite history silently
   otherwise.

**Findings, Sun 2026-12-06 21:47–21:51 ET** (first overnight session; scripts and logs were
in the session scratchpad):
- **Chart meta stays on the regular session.** SPY `regularMarketPrice` 728.08 at Fri 16:00:00
  ET (QQQ 654.41 at 16:00:01), the same as at 14:45 ET; `currentTradingPeriod` lists only
  `pre` / `regular` / `post` for Fri 12-04 and has no overnight period.
- **Daily bars are still dated at the NY session start** (09:30 ET, 11-30 → 12-04), and there
  is no bar for Monday yet.
- **Minute bars (`includePrePost=true`) have no overnight data.** They run Fri 04:00 →
  19:59 ET, and there is nothing after 20:00 ET or on Sunday. Polling cannot be the overnight
  source.
- **The stream carries overnight trades, with field 7 = `4`** (a new code; 0–3 as before). In
  3 min there were 38 ticks for SPY and QQQ, all `f7=4`, dated Sun 21:48–21:50 ET (SPY
  726.78–727.10, QQQ 652.57–653.06). The repo decoder turns 4 into `extended`, so
  `streamTickInSession` drops them today. AAPL sent one tick replaying its Fri 16:00:01 close
  with `f7=1` (`regular`), which the session clock gate rejects. Field 27 equals field 7 (4).
  Fields 8 / 12 (and 46 / 47) are the change % and change against Friday's regular close.
- Chart requests from curl with a Mac Chrome User-Agent got 429 responses; the repo's
  `BROWSER_USER_AGENT` with `Accept: application/json` got 200 responses.

So Phase 1 decodes 4 as `overnight`, and the overnight source is the stream only.

**Findings, Mon 2026-12-07 15:17–15:19 ET** (regular session):
- **Chart meta is live on the regular session.** SPY `regularMarketPrice` 720.11 at 15:17:08
  ET, QQQ 643.35 at 15:17:13 ET. `currentTradingPeriod` is Monday's pre / regular / post, still
  with no overnight period. `chartPreviousClose` is the close before the 5-day window (Nov 30:
  SPY 732.92, QQQ 658.15), not Friday's close, as before.
- **Monday's bar is dated 2026-12-07 09:30 ET.** It is not dated at Sunday 21:00 even though
  Sunday night's overnight trades count toward Monday. The Dec 1–4 bars are unchanged: SPY
  Dec 4 is still 728.08 and QQQ still 654.41, with the same volumes.
- **Minute bars still have no overnight data.** Monday's run 04:00 → 15:17 ET, and there is
  nothing from Sunday 21:00 → Monday 04:00.
- **Stream:** in 2 min there were 358 ticks (SPY 118, QQQ 119, AAPL 121), all with field 7 =
  `1`. None had 4 and none was absent. The frames now also carry fields 9 and 22, which were
  not there overnight.

**Findings, Mon 2026-12-07 20:43–20:45 ET** (after post-market; Phase 1–5 deployed at c3e7a85a,
migrations 421–422 applied on the home server):
- **Chart meta holds the official close**, not a post-market price. SPY 721.14 and QQQ 644.16,
  both at 16:00:00 ET. `currentTradingPeriod` is unchanged, with no overnight period.
- **Monday's daily bar is dated 2026-12-07 09:30 ET**, with nothing re-dated (Dec 1–4 closes
  are unchanged). Its `close` and `adjclose` are **null** (open / high / low / volume are
  filled), so the close at this hour comes only from the meta (`enrichNyseEodSeriesFromMeta`).
- **Minute bars** start Monday at 04:00 ET and end at 19:59 ET. The Sunday overnight is not in
  them.
- **Yahoo revised the close after the bell.** The app's regular SPY rows read 721.19 (stamped
  16:00) from 16:01 to 16:30 ET, then 721.14 from 16:35 ET on. The home server's
  `equity_daily` SPY 2026-12-07 = **721.19**, written in that window and not yet corrected.
  This happened before off-hours and has nothing to do with it. The 21-day `DO UPDATE` upsert
  is what would correct it later; check Tuesday whether it did. Nov 27 – Dec 4 rows equal the
  bar closes (728.32, 732.92, 739.05, 738.86, 739.18, 728.08), so nothing was rewritten. QQQ
  has no `equity_daily` rows (not held).
- **The stream sends trades during the 20:00–21:00 ET "pause"** with field 7 = `4`. In 90 s
  there were 8 ticks (SPY 720.55–720.65, QQQ 644.00–644.15, AAPL 348.67) at 20:43–20:44 ET.
  The deployed build stores none after 19:58 ET (no off-hours row after 00:58 UTC), so its
  session clock drops overnight-coded ticks before 21:00 ET. The Sunday overnight rows ran
  06:14 → 08:59 UTC (01:14 → 03:59 ET; storing began at the deploy). Decide whether code-4
  ticks from 20:00 ET count as overnight, or keep 21:00 as the start and accept the gap.

**Findings, Mon 2026-12-07 20:43–20:45 ET** (after post-market, in what the plan calls the
20:00–21:00 pause; home server read over ssh, read-only):
- **Chart meta holds the official close.** SPY `regularMarketPrice` 721.14 and QQQ 644.16, both
  at 16:00:00 ET. No post-market price is in them. `currentTradingPeriod` is unchanged:
  pre / regular / post only.
- **Monday's daily bar is dated 2026-12-07 09:30 ET, and its close is `null`.** Open, high, low
  and volume are filled, but close and adjclose are not, so it cannot equal `regularMarketPrice`
  yet. The Dec 1–4 bars are unchanged.
- **Minute bars start Monday 04:00 ET** (not Sunday 21:00) and end at 19:58 / 19:59 ET.
- **The stream trades through the «pause».** In 90 s there were 8 ticks, all with field 7 = `4`
  (overnight), dated 20:43–20:44 ET (SPY 720.55–720.65, QQQ 644.00–644.15). Code 2 did not
  appear, since post-market had ended.
  - So Yahoo's overnight session starts at 20:00 ET, not 21:00. The venue feeding it seems to
    open at 20:00, as Blue Ocean does; worth confirming.
  - `nyseOffHoursSessionAt` returns null for 20:00–21:00, so `offHoursStreamTick` drops these
    ticks. On the home server the latest stored SPY off-hours row is post-market 719.95–720.00
    at 19:58 ET, and nothing after 20:00 is stored.
  - **Open:** widen the overnight window to 20:00–04:00, counting toward the next trading day,
    if tonight's 21:00+ ticks continue the same series.
- **Stored close ≠ official close.** The home server's `equity_daily` SPY 2026-12-07 row is
  **721.19**, while the official close (`regularMarketPrice`, and the app's own regular
  `live_market_quotes` row traded 16:00:00) is **721.14**.
  - The row came from the 18:05 Chile (16:05 ET) `stocks_nyse` run, when Yahoo's bar close was
    still missing and the meta must have shown a last print of 721.19 before the closing auction
    price landed. This predates off-hours; Tuesday's check sees whether the 21-day
    `DO UPDATE` corrects it.
  - The Nov 30 – Dec 4 rows equal the daily bar closes (732.92, 739.05, 738.86, 739.18, 728.08),
    so nothing was silently rewritten.
  - QQQ has no `equity_daily` rows (not held).
  - The home server's setting is off (`display_settings.off_hours_prices = 0`), and off-hours
    rows are still stored, as designed.

**Findings, Tue 2026-12-08 06:53–06:55 ET** (pre-market, after Monday night's overnight
session; home server read over ssh, read-only):
- **Chart meta still holds Monday's official close.** SPY 721.14 and QQQ 644.16, both at Mon
  16:00:00 ET. `currentTradingPeriod` is Tuesday's pre / regular / post, still with no
  overnight period.
- **Monday's daily bar is still dated 2026-12-07 09:30 ET**, and its close is now filled:
  SPY 721.14, QQQ 644.16, equal to the meta. No Tuesday bar has appeared, so the overnight
  trades did not create an early bar. Dec 1–4 are unchanged.
- **Minute bars have no overnight data.** Tuesday's run from 04:00 ET to 06:52 ET, and there
  is nothing from Mon 21:00 → Tue 04:00.
- **Stream:** pre-market carries field 7 = `0`, present rather than absent. In 90 s there were
  2 QQQ ticks (648.59, 648.50) with `f7=0` and none for SPY (a quiet minute; the server's own
  stream stored SPY pre-market rows at 06:42–06:51 ET).
- **Home server, `live_market_quotes`:** it holds Monday's regular row (session 2026-12-07,
  721.14, previous 728.08, traded 16:00:00 ET, re-stamped every 5 min) beside Tuesday's
  pre-market rows (session 2026-12-08, latest 724.14 at 06:51:21 ET). Off-hours SPY rows by
  session:
  - Monday post-market: 230 rows, 16:00 → 19:58 ET.
  - Overnight counted toward Tuesday: 324 rows, **21:00** → 03:57 ET. The session continues
    from 21:00 with no change of code, and nothing between 20:00 and 21:00 is stored.
  - Tuesday pre-market: 147 rows from 04:00 ET.
  The setting is still off.
- **`equity_daily` is unchanged and still wrong for Monday.** SPY 2026-12-07 is **721.19**
  against the official 721.14 (Yahoo's bar now agrees with 721.14). Nov 30 – Dec 4 are
  unchanged (732.92, 739.05, 738.86, 739.18, 728.08). The change log has no `equity_daily` SPY
  write since Monday 16:05 ET (the 21:55 ET rows are the crypto EOD), so the 21-day upsert has
  not run again. Its next chance is Tuesday's 16:05 ET `stocks_nyse` run; check after it.

**Verdict.** Phases 1–5 are already built and deployed, and nothing observed contradicts
them:
- **Guards stay as they are.** Bars stay dated 09:30 ET (the 04:00–20:00 re-dated-bar guard
  holds), and `regularMarketTime` stays at 16:00:00 through post-market, overnight and
  pre-market (the 09:30–16:10 guard holds). The overnight session never moved either.
- **One change to decide: the overnight window.** Yahoo's code-4 session starts at 20:00 ET
  and runs unbroken to 04:00, so the 20:00–21:00 «pause» drops an hour of real overnight
  trades.
- **One bug outside off-hours: the EOD close.** The 16:05 ET run took a last print from before
  the closing auction (721.19) while the bar's close was still null. The time guard cannot
  catch it, since the meta time reads 16:00. Whether the next run corrects it decides if it
  is a one-day blemish or needs a fix (for example, waiting for the bar's own close).

**Decided 2026-12-08:** the overnight window starts at 20:00 ET (`nyseOffHoursSessionAt`), matching
Yahoo's code-4 session; the 20:00–21:00 pause is gone.

**Gate:**
- If the stream carries no overnight trades, overnight needs another source (the poll's minute
  bars with `includePrePost=true`, if Phase 0 shows they carry them), or the plan ships
  pre-market and post-market only.
- Pre-market and post-market can be built either way: those sessions already exist.

## Phase 1: store off-hours trades apart (server)

- **Migration** on `live_market_quotes` (`ADD COLUMN`, no rebuild; an unlogged bookkeeping
  table, so it is not in the change log):
  - `price_session TEXT NOT NULL DEFAULT 'regular' CHECK (price_session IN
    ('regular','pre','post','overnight'))`;
  - `traded_at TEXT` is the trade time from the tick or bar, never the fetch time. It decides
    «newer than the last official close» and is what the tooltip shows. A re-stamp moves
    `fetched_at` only.
- **`session_ymd` of an off-hours row is its trade date:**
  - pre-market and post-market rows: that NY day;
  - overnight rows: the **next** trade date, including those traded 21:00–24:00 ET on day D
    (computed with `nextNyseSessionYmd`, holidays included).
- **Stream:**
  - decode `marketHours` to `pre` / `regular` / `post` / the overnight code Phase 0 finds;
  - an unknown code becomes `unknown` and is dropped, with one keyless notification per code
    per process (a one-shot finding: nothing would resolve a keyed condition). Throwing would
    drop the socket into a reconnect loop;
  - a NYSE off-hours tick inside its own session window is written as its own row with that
    `price_session` and `traded_at`, under the same flush policy (30 s per moved unit, flush
    gap), and only while the setting is on. With it off, nothing is stored, and «Off = exactly
    as now» holds for load too;
  - the watchdog and coverage extend to the off-hours windows while the setting is on, so a dead
    socket overnight reconnects. While nothing trades, the poll backstop re-reads the latest
    off-hours trade, or an icon would sit on a stale price.
- **Regular readers read regular rows only:**
  - `getLatestLiveEquityQuoteRow` and the held print (`equityHeldSessionQuote`) filter
    `price_session = 'regular'`;
  - the closing-price fallback (`enrichNyseEodSeriesFromMeta`) never sees off-hours rows;
  - this keeps the official close exactly as now.
- **New reader** `getLatestOffHoursEquityQuoteRow(ticker)` (`liveMarketQuotesDb.ts`).
- **Off-hours moves get their own live input.**
  - A write of an off-hours row publishes its move as `<ticker>@oh` (e.g. `SPY@oh`), never as
    the ticker:
    - `noteLiveQuotesChanged` → `tickers` entries with the suffix;
    - the `X-Live-Inputs` token is `SPY@oh`;
    - the dependency node records `noteLiveOffHoursRead(ticker)`.
  - Only the setting-ON price branch reports `@oh`. So with the setting off, an overnight trade
    drops no cache and refetches no tab, and the OFF variant never reads `@oh`.
- **Guards** (fail fast, in line with GUIDELINES):
  - `fetchYahooLiveQuote` throws when a NYSE `regularMarketTime` is missing or outside about
    09:30–16:10 New York on a trading day; readers keep the stored close and the per-ticker
    error is recorded;
  - the same check in `enrichNyseEodSeriesFromMeta`;
  - `parseYahooDailyCloseSeries` throws on repeated or out-of-order bar dates.
- **Retention:** `LIVE_QUOTES_RETENTION_HOURS` (48 h) is unchanged; off-hours rows go with the
  rest.

**Built (wave 1, 2026-12-07), and where it differs from the text above:**
- Migration 421 adds `price_session` / `traded_at` and a partial index on off-hours rows.
  Regular rows (poll and stream) carry `traded_at` too.
- The setting is read through `offHoursPricesEnabled()` (`offHoursPrices.ts`), which returns
  false until Phase 2 stores it. So nothing off-hours is written yet in production.
- The input key is upper case, `SPY@OH`: every ticker path upper-cases.
- Code 3 (`extended`) stays known and is dropped quietly. Any other unknown code is `unknown`.
- Field 7 is trusted only when it names the window the tick's own time falls in
  (`nyseOffHoursSessionAt`). The overnight window runs only into a trading day that starts the
  next calendar day: no session on Friday night or the night before a holiday.
- Off-hours stream state is apart from the regular state, has no re-stamps and covers nothing,
  so the poll keeps re-reading the official close.
- **No off-hours poll backstop:** chart meta and minute bars carry no overnight data (Phase 0).
  Instead, the off-hours reader has no freshness cutoff (its `traded_at` decides), and pruning
  spares each symbol's latest off-hours row, since the weekend is longer than the 48 h retention.
- `previous_value` of an off-hours row is null: Phase 3 measures against the stored official
  close.
- **Guards, scoped by a probe on Mon 2026-12-07 00:07 ET:**
  - SPY `regularMarketTime` was Fri 16:00. `^GSPC` was Fri 16:45, and `DX-Y.NYB` was Sun 23:57.
  - So the 09:30–16:10 window applies only to NYSE `EQUITY` / `ETF` charts (`meta.instrumentType`).
  - A missing `regularMarketTime` throws for every symbol.
  - A daily series whose dates repeat or go back throws.
  - A NYSE stock bar stamped outside 04:00–20:00 of a trading day throws. This is the re-dated bar
    guard: a Monday bar stamped Sunday 21:00 would otherwise be dated Sunday and dropped silently.
  - Daily bars were still stamped 09:30 ET, with no duplicates for SPY, `^GSPC`, DX-Y.NYB,
    `^VIX`, BTC-USD, CLP=X, EURUSD=X, CFIETFIPSA.SN or CSPX.L.

## Phase 2: the setting

- **Storage:** a new **unlogged** one-row table, `display_settings (off_hours_prices INTEGER NOT
  NULL CHECK (off_hours_prices IN (0, 1)))`, seeded 0.
  - It is kept out of `markInputTriggers` like `live_market_quotes`, so a switch drops nothing.
  - `offHoursPricesEnabled()` returns false under `deploymentProfile().demo`.
- **Route:** `PUT /api/settings/off-hours-prices` with body `{ enabled: boolean }`.
  - zod schema in `server/contracts/src/requests/settings.ts`, read with `parseBody` inside
    `writeHandler`.
  - The demo's read-only middleware refuses it.
  - The current value is on a small `GET /api/settings/off-hours-prices`, read by the toggle.
- **How tabs learn of a switch:**
  - the route publishes a stamp move of a new kind, `mode` (`noteLiveQuotesChanged(at, {mode:
    true})`, `GET /api/live-quotes/stamp` → `moves.mode`);
  - the client invalidates every query whose inputs name a mode token (below), so other tabs
    and devices follow within the 5-s stamp poll;
  - the switching tab invalidates them itself in the mutation's `onSuccess`, since a person's
    own write is not announced back to it (`runAsOwnWrite`).
- **No `API_VERSION` bump:** added routes and fields only.

## Phase 3: one price rule, a session on every figure

- **One choke point, `equityTodayPrice(ticker, now)`** (`equityQuote.ts`), returns
  `{ price, previous_close, session: 'regular' | 'pre' | 'post' | 'overnight' | 'close',
  traded_at }`:
  - **setting off, or not a NYSE ticker:** today's rule unchanged (`session` `regular` while
    live, else `close`);
  - **setting on, regular session open:** the live regular price (`regular`);
  - **setting on, outside the regular session:** the latest off-hours row whose `traded_at` is
    after the last official close, with its `session`; else the official close (`close`, no
    moon);
  - **weekend (Fri 20:00 → Sun 20:00) and holidays:** hold the last off-hours trade,
    still flagged with its session (the tooltip shows «Post-market, Fri 19:58»). Open question 2
    below.
- **The gate reports what it would read whatever it decides** (market-data rule «every switch
  decided by the clock … reports what it would read»): the ticker always, and `<ticker>@oh` in
  the ON variant outside the session.
- `holdingPriceAt`, `equityTodayNativeValue`, `equityBrokeragePositionMeta`,
  `accountTodayValue` and the quote resolver all go through it. `accountTodayValue` gains
  `price_session` next to `priced_on`.
- **Day P/L:** today's value against the previous official close, as brokers show it. After
  the close, «Día» includes the post-market or overnight move. Tomorrow's «Día» starts from
  today's close, so that move appears again then, and stored history keeps only the closes.
  Open question 3.
- **Payload flags** (server computes, client picks):
  - `DashboardAccountRow.price_session?: 'pre' | 'post' | 'overnight' | null` (null = regular
    or official close), plus `price_traded_at?: string | null`;
  - `NavCardValueDto.off_hours: boolean`, true when **any** row in the subtree is priced
    off-hours, since the total includes it (unlike `sync_stale`'s «every»), plus
    `off_hours_session`, the session of its most recent off-hours trade (for the icon and tooltip);
  - the group page payloads (`group_shell`, the accounts tables, `GroupGlance`) and the account
    page bundle (`buildDashboardAccountRow`) carry the same fields;
  - marquee and watchlist quotes carry `session` and `traded_at`.
- **Charts:** each chart's live point uses the same price, and the series payload carries
  `live_point_session` (decorating the chart is open question 4).

## Phase 4: two cached variants, the unselected one refreshed slowly

The two modes give the same figures during the regular session and for any account with no US
stock, so only some entries need two variants.

- **Which key, decided before the build** (a key cannot depend on what the build reads):
  - an entry family that can read a NYSE today price (the page bundles, account rows, nav card
    metrics, value map, daily series' live tail, marquee / watchlist) gets a mode segment
    `…|oh:0` / `…|oh:1` **whenever the NYSE regular session is not open**
    (`isNyseRegularSessionOpen(now)` at lookup, so the key moves with the clock);
  - during the session it keeps one key for both modes;
  - families that read no price (sidebar, messages, flows lists, expenses) never get a segment.
- **Clock boundaries:**
  - at 09:30 and 16:00 ET (and on a holiday's day boundaries) the key changes, so lookups
    simply miss and rebuild;
  - the warmer gets a clock trigger at those instants to rebuild the selected variant's bundles
    at once; old-key entries are evicted then;
  - with OFF selected no price moves at 16:00, so without this trigger nothing would rebuild
    until the first request;
  - every response names a mode token (`$mode`) in its `X-Live-Inputs` while its key carries a
    segment, so a `moves.mode` refetches exactly those.
- **Requests** read the mode from `display_settings`; the client never sends it.
- **Selected variant:** warmed exactly as now (boot, 00:05, data changes, in-process
  invalidations), and dropped by its price moves as now.
- **Unselected variant: present, refreshed on a timer, ignoring price moves.**
  - It is built by the warmer's slow lane every **15 min** (after the selected lane is idle,
    same `apiRequestsInFlight` and `warmSlicer` rules). Its dependency node links no live-price
    inputs (no tickers, no `@oh`, no `$fx`), so ticks never drop it.
  - **Data writes still drop it** (the change log is not about prices), and the next slow-lane
    pass rebuilds it.
  - Its entries are marked `slow: true` with `built_at`.
- **A switch:**
  1. The setting flips and `moves.mode` is published.
  2. Requests now read the newly selected variant's keys, which hold the slow-lane copies
     (≤ 15 min old), so figures appear at once.
  3. A request that hits a `slow` entry serves it and triggers its rebuild with live
     dependencies (stale-while-revalidate). The warmer rebuilds the selected bundles at once,
     and when the rebuilt entries land the next stamp poll refetches.
  4. The other variant becomes the slow one on the next slow-lane pass.
  5. If a data write dropped the slow copy in between, the switch rebuilds cold, and the
     client's held-payload mechanism (`heldUnitPayload.ts`) shows the previous mode dimmed
     until it lands.
- **Cost:** the slow lane builds the unselected bundles for every core unit (CLP, USD, EUR) at
  most 4×/hour, and only outside the regular session (inside it the variants share keys). Each
  pass is logged like other warm steps, and the cadence is tuned from that log.

## Phase 5: client

- **Toggle:** in `AppDisplayPreferencesBar.tsx`, next to the currency picker: a moon toggle
  with tooltip «Precios fuera de horario» / «Off-hours prices».
  - Server state: the mutation writes it; `onSuccess` invalidates the `$mode` queries; other
    tabs follow via `moves.mode`.
  - Hidden on the demo.
- **Icon:** `components/icons/MoonIcon.tsx`, same pattern as the existing icons.
- **Decoration:** wherever a figure carries `price_session` / `off_hours`, show the session icon (see «Decided») in
  its own colour (`--off-hours`, a pale moonlight lavender); the number keeps its normal look.
  - The icon takes no room beside a figure that lines up with others (`OffHoursMarked`,
    absolutely positioned): raised after a headline value (`sup`: card balances, the position
    page's value, the ticker, where it sits above the line clear of the day change) or left of a
    right-aligned figure (`gutter`: breakdown lines, the group glance's «hoy», the watchlist,
    whose price column keeps a fixed left gutter for it). In running text it is in the flow
    (`inline`: the position page's «US$711,25 ☾ Post-market · 18:41 NY», which names the session
    instead of «at the NYSE close»).
  - A sync-stale line keeps the sync dim (0.38), icon included.
  - Surfaces: dashboard cards and breakdown rows (`DashboardCardValue`,
    `DashboardCardBreakdown`), the accounts tables (`PortfolioNavAccountsSummaryTable`,
    `PortfolioNavChildDetailCards`), the group page (`GroupGlance`, group tables) and the
    account page header and row.
- **Desktop table and mobile card change together** (GUIDELINES «Parallel renderings»).
- **Tooltip:** «Post-market · 18:42 NY» / «Overnight · 23:14 NY» / «Pre-market · 07:05 NY».
  - Strings go in `client/src/i18n/master.json` (es + en), then `npm run i18n:generate -w
    nw-tracker-client`.
  - Time formatted by the shared helpers as `HH:MM`, never cached without language in deps.
- **`liveInputs.ts`:** understand `@oh` ticker tokens and `$mode`.

## Phase 6: tests (always `cd server && npm run test`)

- **Synthetic fixtures** (prefixed): a NYSE ticker, `live_market_quotes` rows per session with
  `traded_at`, `equity_daily` closes.
- **`equityTodayPrice` per clock slot** (pre, regular, post, pause, overnight before and after
  Chile midnight, weekend, holiday), setting on and off, including «off-hours trade older than
  the close → close».
- **Overnight rows:** `session_ymd` = next trade date, across a holiday.
- **Regular readers ignore off-hours rows:** the held print and the closing-price fallback.
- **Setting off:** an off-hours write drops no entry and publishes no move; an ON-variant entry
  is dropped by `@oh` moves only.
- **Stream decode:** an unknown code gives one keyless notification and keeps the socket.
- **Guards:** missing or out-of-hours `regularMarketTime` throws; repeated or out-of-order bar
  dates throw.
- **Flags:** `NavCardValueDto.off_hours` is true when any subtree row is off-hours.
- **Caches:**
  - during the session both modes share one key, and outside it they split;
  - a slow entry survives a tick but not a data write;
  - a switch serves the slow copy, then rebuilds it with live dependencies;
  - writing `display_settings` drops nothing.
- **Demo profile:** the setting reads off, and the route is refused.

## Built (phases 2–5, 2026-12-07), and where it differs from the text above

- **Setting** (6ca845cb): migration 422 `display_settings`; `GET/PUT /api/settings/off-hours-prices`
  (`{enabled, available}`; the PUT is 403 `demo_read_only` on the demo). A switch drops nothing: it
  publishes a `{mode: true}` move, and every response that read the mode (`$mode`, noted for every
  NYSE ticker read) refetches.
- **Keys:** OFF uses the bare keys, never an `|oh:0` suffix, so the setting off builds exactly the
  keys it built before. The `|oh:1` variant applies only while the setting is on and the session is
  closed, to `liveTick: "affected"` families and the live tier.
- **Price rule:** `equityOffHoursTodayQuote` = the latest off-hours trade made after the latest
  official 16:00 close; `previous_close` = the prior session's bar, else that session's regular
  print. While the variant is active it also notes the regular ticker, so a regular tick still
  drops it.
- **Official on purpose:** the benchmark (`benchmarkLevels`) and options. The Risky Norris proxy
  reads official closes and is overlaid today by docs/history/off-hours-proxy-plan.md.
- **Variant edges** (b6c8efb0, `offHoursSessionEdges.ts`): a job at 09:30 and 16:05 New York drops
  the `|oh:1` variant whatever the setting (not gated on the cache warmer, off on the demo); with
  the setting on it also publishes a mode move and asks the warmer for a rewarm.
- **Slow lane** (`dashboardCacheWarmer.ts`): every 15 min outside the session it builds the
  unselected mode's account rows and home bundle. **Deviation:** those copies keep their live
  dependencies (no tick-immune `slow` entries), so a tick can drop them and a switch then rebuilds
  cold. Timers run `outsideOffHoursMode`, so no timer inherits the slow lane's mode.
- **Client** (phase 5 commit): the display bar's moon (`aria-pressed`, hidden when the setting is
  unavailable); the session icon (sunrise pre, moonrise post, moon overnight) with «{session} ·
  HH:MM NY» on strip cards, breakdown lines (a group line: the latest trade among its accounts),
  the group accounts table (desktop and cards) and the position page's price; the number is not
  dimmed (2026-12-07 follow-up: icon in `--off-hours`, positioned so it takes no room). Chart live points stay undecorated (open question 4).
- **Review fixes:** a cache build runs pinned to the variant its key was looked up under
  (`runInCacheKeyVariant`), so a build crossing 16:05 or a switch stores what its key names; the
  stream stores off-hours trades whatever the setting (not on the demo). With the setting off a
  write is announced to nobody (no stamp move, no drop: tested), and the slow lane drops and
  rebuilds its ON copy when one arrived, so a switch reads trades at most 15 min old. The marquee
  chips, watchlist prices and investment glance rows (`GroupGlance` «hoy», the latest trade under
  the row) carry the icon too.
- **Seen in a browser** (synthetic preview DB, one seeded overnight SPY trade): strip cards,
  breakdown lines, summary cards, the Acciones glance and the moon switch on and off, at 1440 and
  375 px (no sideways scroll).
- **Decided, not changed:** an overnight trade between 21:00 New York and Chile midnight values
  Chile's today (the live value), though it counts toward the next NYSE session; a newer
  `traded_at` at the same price publishes nothing, so the tooltip's time can lag until the price
  moves; the session-edge job dropping a few ms early only leaves `|oh:1` entries no lookup reads
  until the next edge drops them.
- **Decided by the user (2026-12-07): the wave-1 Yahoo guards stay hard errors, setting on or
  off** (a missing or out-of-window `regularMarketTime`, a re-dated, repeated or backward bar): a
  late print stops that ticker's poll or EOD sync until it is looked at, by design.
- **Known, not fixed here:** a tick that rebuilds the home bundle on cached inputs drops
  `fx_coverage.conversion_warnings` (pre-existing, setting off too).

## Open questions

1. **Overnight source.** Phase 0 decides whether Yahoo's stream carries overnight trades and
   with which code.
2. **Pause and weekend.** Default: hold the last off-hours trade with its session icon and its day in
   the tooltip. Alternative: fall back to the official close (no icon) whenever nothing is
   trading.
3. **Day P/L after the close.** Default: one «Día» against the previous close (broker
   convention; the move counts tonight and again tomorrow). Alternative: split into the
   official day change plus a separate off-hours part.
4. **Charts' live point.** Default: priced the same way and undecorated. Alternative: the session icon
   marker on the last point.
5. **Slow-lane cadence:** 15 min to start, then tune from the warm log.

## Decided

- **All off-hours sessions use the latest trade** (2026-12-06): pre-market, post-market and
  overnight.
- **One icon per session** (2026-12-06), chosen from the payload's `price_session`:

  | Session | ET | Icon |
  |---|---|---|
  | post-market | 16:00–20:00 | moonrise (`MoonriseIcon`: a crescent rising over a horizon line) |
  | overnight | 20:00–04:00 | moon (`MoonIcon`: crescent) |
  | pre-market | 04:00–09:30 | sunrise (`SunriseIcon`: half sun with rays over a horizon line, an up arrow) |

  - The weekend holds the icon of the held trade's session (a Friday 19:58 trade keeps
    the moonrise).
  - The tooltip still names the session and time.
  - The icons must stay distinguishable at the row size (~12 px): crescent vs rayed disc, and
    the horizon line only on the two transition icons. Check them in both themes before wiring.
  - **A nav card mixing sessions** (rare: only around the boundaries) shows the icon of its
    most recent trade.
  - **Toggle:** keeps the moon (`MoonIcon`).
