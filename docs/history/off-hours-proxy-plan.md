# Off-hours prices for the Risky Norris / APV proxy (option B: an overlay)

Status: built (2026-12-08) on branch `claude/off-hours-prices-58c534` (on main `dff8e07d5`):
`rnProxyOffHours.ts`, the leg hook in `watchlistComposite.ts`, wiring in `accountPosition.ts`,
`holdingPrices.ts`, `accountTodayValue.ts`, `watchlistStats.ts`; tests `rnProxyOffHours.test.ts`.
Extends `docs/off-hours-prices-plan.md` (built, on main), which until then kept the proxy on
official prices. Open questions below were settled at their defaults.

## Goal

With the off-hours setting on and NYSE outside its regular session (`offHoursVariantActive`),
the Risky Norris and APV accounts move with the basket's off-hours trades, like Brokerage does:

> today's cuota = what shows today (the settled official cuota, or the held close)
> × basket at the latest off-hours trades ÷ basket at the official closes that value embeds

- **The dollar stays flat.** Fintual values a cuota at the Banco Central observado (an average of
  a market that closes 14:00 Chile); overnight there is no honest next value, so the overlay
  moves only the basket. No CLP=X enters the proxy.
- **Today only.** History, the pending-cuota hold per date (`riskyNorrisProxyAppliesOnYmd`),
  stored rows and the composition sync are untouched. The overlay is never stored.
- **Off = exactly as today.** Setting off, the demo or the regular session: the overlay is
  absent and every figure is byte-identical.
- **At the open** the live proxy takes over (the overlay is off in session); **when a cuota
  lands** it replaces whatever showed, as today.
- **«Día»** behaves like Brokerage's: today's overlaid value against yesterday's mark. Before
  Chile midnight that is the previous calendar day's mark (Friday's cuota on a Monday night),
  after midnight the cuota of the session just closed, so the after-hours move shows on both
  days (same as Brokerage, see the off-hours plan's «Day P/L»).

## What is there (from the code, 2026-12-08)

- Today's value of an RN/APV account has **two routes, no single choke point**:
  - **A, position meta:** `fintualCertPositionMeta` (`accountPosition.ts` ~73–158) sets
    `px` / `pxDay` from `riskyNorrisProxyCuotaForMtm` when `shouldUseRiskyNorrisProxyMtm`, else
    `latestFundUnitRowOnOrBefore`; `mark_value_clp = cuotas × px`. Feeds `accountTodayValue`
    (`fintual_goal` case), so the dashboard row, account bundle, charts' live point, perf, group
    perf, `accountValue`, the group glance value.
  - **B, `holdingPriceAt` → `fundPriceAt(isToday=true)`** (`holdingPrices.ts` ~89–107): the
    position glance and group glance unit price. History goes `fundPriceAt(isToday=false)`
    through the memoized history tier.
- **The chip** (`compositeLiveStats`, `watchlistComposite.ts` ~237; wrapped by
  `nativeForComposite`, `watchlistStats.ts` ~357) values the held valuation day
  (`heldProxyValuationDayYmd`) with `preferLive: true` against the prior valuation day, RN only
  (no APV scaling), and carries no off-hours flags.
- **Basket:** `proxyClpFromMeta` = `anchor_fund_unit_clp × basketReturn(composition_date → D) ×
  fx(D)/fx(composition_date)`; `basketReturnForHoldings` = Σ w·px(D)/px(anchor) ÷ Σ w; legs from
  `priceUsdForTickerOnYmd` (live via `resolveEquityQuote` only with `preferLive` in the session
  day, else `equityCloseEod` = the `equity_daily` bar on or before D). APV = RN × anchorApv /
  anchorRn when the anchors differ.
- **Tickers:** the holdings are stored by pricing ticker (SPXS → SPY, `holdingsForPricing`), and
  the stream already subscribes to them (`listWatchlistEquitySeriesKeys` unions the basket) and
  writes their off-hours rows as one unit (`basket:<bucket>`) when they are `nyse` EQUITY/ETF.
- **Reader:** `equityOffHoursTodayQuote(ticker, now)` (`equityQuote.ts` ~337): the latest
  off-hours trade after the latest official close, with `session` / `traded_at`; null when not
  `nyse`, the variant is inactive, or there is no such trade. Notes `$mode` for every nyse ticker
  whatever it decides, and `<TICKER>@OH` + the ticker when active.
- **Flags:** `AccountTodayValue.price_session` / `price_traded_at` exist but only the stock case
  fills them; the row copies them (`dashboardAccounts.ts` ~558), and the nav card
  (`offHoursOf`, `dashboardNavCardMetrics.ts` ~581) and group glance (`groupGlance.ts` ~476) pick
  the latest trade under them, so a fund row that carries them needs no card or glance change.

## Phase 0: check the data (read-only, on the home server; needs the user's OK, gates Phase 1)

- `market_symbols` for every `watchlist_composite_holdings` ticker: all `nyse`, USD, EQUITY or
  ETF? A basket leg that is not is a leg that never moves overnight (factor 1); list them and
  their weight. If a large weight cannot trade off-hours, stop and report.
- `live_market_quotes` with `price_session <> 'regular'` for the basket tickers over a night and
  a pre-market: how many legs (by weight) trade, how often. Says how much of the move the overlay
  sees.

**Result (2026-12-08 23:19 Chile, read-only on the home server's database): go.**
- All 9 basket legs are `nyse` / ETF / USD: SPYM 20,4 %, FTEC 17,0 %, QNDX 17,0 %, AVDV 10,1 %,
  SPY 8,9 %, SOXQ 8,8 %, IAUM 6,7 %, VGK 5,7 %, XLE 5,4 %. No leg is excluded by the gate.
- Since Monday's close (21:00 UTC), every leg but AVDV traded: 90 % of the weight. Overnight
  the legs trading minutes ago were SPYM, QNDX, SPY, IAUM and XLE (58 %); FTEC, SOXQ and VGK
  (32 %) last traded in the post-market; AVDV (10 %) only shows pre-market trades. Counts are a
  floor (rows older than 48 h are pruned, each symbol's latest off-hours row kept).
- The EOD bar lands with the 18:05 Chile sync (`stocks_nyse`, 5 min after the close): Monday's
  bars for all 9 are in. So the «Seen, not in scope» window below is about a minute a day.

## Phase 1: one overlay seam (server)

New module `server/src/rnProxyOffHours.ts`:

```ts
export type RnOffHoursOverlay = { ratio: number; session: OffHoursSession; traded_at: string };
/** null when the variant is inactive or no basket leg traded after the latest close. */
export function rnProxyOffHoursOverlay(now: Date, baseDay: string): RnOffHoursOverlay | null
```

- **Notes first, whatever it decides:** call `equityOffHoursTodayQuote(t, now)` for every
  basket ticker before any early return, so `$mode` (and, when active, `<T>@OH` + `T`) are on
  every entry that read the RN/APV value. Without this a switch or a write drops nothing and the
  value map refuses (the 2026-11-26 and 2026-12-07 errors).
- **One leg hook, two uses.** `basketReturnForHoldings` gets a leg-price hook (no second
  formula): a leg reads its off-hours trade when it has one after the latest close, else its
  usual price (a leg with no trade does not move).
  - **Where we compute the basket ourselves** (the held proxy: close → cuota, a pending hold;
    and the chip), the off-hours legs go straight into that basket call. No ratio, so no base to
    get wrong: the untraded legs read exactly what they read today.
  - **Where the shown value is Fintual's official cuota** (settled), it is multiplied by
    ratio = basket(off legs) ÷ basket(close legs), both over the same weights and anchor
    (Σ w·px/anchor, drift included). The close legs are the closes the cuota embeds: those of
    S = the last NYSE session on or before D, D = `heldProxyValuationDayYmd(now)` (on a US
    holiday Chile works D is the holiday, which has no bar; S is the session before it).
    `equityCloseEod` reads `trade_date <= D` (`stmtEodClose`), so the leg must check its bar is
    dated S; else it takes S's held print (`equityHeldSessionQuote`); else it throws. By the
    time a cuota settles (evening) the EOD bar has landed, so the throw should be unreachable;
    it is fail-fast, never a ratio against the wrong close.
- **Session / trade time:** those of the latest `traded_at` among the legs that traded (the same
  rule the card uses).
- **Gate:** `offHoursVariantActive(now)` false → null (after the notes). Series:
  `isRiskyNorrisProxyMtmSeries` only (RN and APV; Reserva and every other fund untouched).

Applied in exactly two places, both today-only:
1. `fintualCertPositionMeta`: the held proxy is computed with the off-hours legs; the official
   cuota is multiplied by the ratio; either way `out.price_session` / `out.price_traded_at` set. Not applied on the goals-NAV
   fallback (`goalsCuotaUnreconciled`): that figure includes cash in transit, which does not move
   with the basket — the row then shows the NAV without the moon.
2. `fundPriceAt(isToday=true)`: the same rule, `session` / `traded_at` on the `HoldingPrice`
   (so position and group glance unit prices match the row). `isToday=false` untouched.

Both read through one helper (`rnTodayCuotaWithOverlay(series, now)`, which picks proxy or
cuota and applies the rule) so they cannot drift.

## Phase 2: carry the flags

- `liveFintualCertDisplayValueClp` returns the flags; the `fintual_goal` case of
  `accountTodayValue` passes them to `done()` (today only `clpRaw(live, true)`), so
  `AccountTodayValue.price_session` / `price_traded_at` → dashboard row → nav card / glance (no
  change there: `offHoursOf` already picks them up). The Retiro card and the APV rows then get
  the moon.
- Position glance: the quote takes the row's flags already (`priceFlags`).

## Phase 3: the chip

`compositeLiveStats` with the variant active: the held-day proxy computed with the off-hours
legs (the same hook; the chip's own `preferLive` legs stay what they are for untraded legs, so
nothing is counted twice); `day_pct` stays against the prior
valuation day; `nativeForComposite` sets `off_hours: {session, traded_at}` so the marquee and
watchlist draw the icon (`marketDisplaySeries.offHoursFlags`). Variant inactive: unchanged.

## Phase 4: tests (`cd server && npm run test`)

Fixtures: `declareTestInstrument`, `seedClose`, `seedOffHours`, `setOffHoursPricesSetting`
(`offHoursSetting.test.ts`); the basket stubs and dependency-node checks of
`riskyNorrisProxyMtm.test.ts`; `buildDashboardAccountRow` / bundle cold-vs-warm of
`offHoursCacheVariant.test.ts`. Fixed clocks in December (New York UTC−5).

1. Setting off: the overlay is null and an RN/APV row is byte-identical to today's build; the
   node still notes `$mode`.
2. Settled cuota + post-market trades on two legs: value = cuota × the hand-computed ratio;
   flags = the latest trade; the third (untraded) leg contributes factor 1.
3. Held close (after the close, cuota not settled; and a Chile-holiday pending hold): held
   proxy × ratio, base read through the proxy's own leg.
4. Settled cuota whose base bar is missing for D: throws.
5. Regular session: no overlay; the live proxy unchanged.
6. History: yesterday's mark unchanged with the setting on (history tier, no `now`).
7. APV and RN move by the same ratio; the chip moves by the same basket move as the RN account
   (not the same value: proxy and official cuota differ by tracking error).
8. Cache: switch on → the RN row moves and carries the flags; an off-hours basket write with the
   setting off drops only the `|oh:1` copy (the 949d0c0c6 rule), the bare row stays identical;
   the bundle's value map resolves (Retiro card = Σ rows).
9. Goals-NAV fallback: no overlay, no flags.
10. US holiday Chile works, cuota settled: the close legs are the previous session's bars; no
    throw.
11. Settled cuota, D's bar missing but its held print present: the held print is the base.

Then in the app (dev server on test data or a snapshot, `BACKGROUND_JOBS_ENABLED=0`): the APV
rows, the Retiro card, the APV account page and the RN chip draw the icon and dim as Brokerage
does.

## Phase 5: docs

- `docs/off-hours-prices-plan.md`: the «What does not change» proxy bullet and the «Official on
  purpose» line → the proxy follows off-hours trades through this overlay.
- `.claude/rules/market-data.md`: the off-hours bullet's last sentence and the Risky Norris
  bullet (a sentence on the overlay: today-only, fx flat, base = the embedded closes).
- `equityQuote.ts` comment above `resolveEquityQuote` («the Risky Norris proxy stays on
  official closes»).

## Decided

- Option B (2026-12-08, user): overlay on what shows, fx flat; not a next-cuota prediction.

## Open questions

1. Goals-NAV fallback: leave it without the overlay (default) or overlay only its cuota part.
2. Chip: overlay it too (default, so the marquee and the accounts agree) or keep the chip official.
3. Chip anchor overnight: stock chips' off-hours change is against the session just closed
   (`previous_close`), the RN chip's `day_pct` against the valuation day before the held one.
   Default: keep the RN chip's anchor (it then shows the session + after-hours); alternative:
   align with the stock chips.

## Seen, not in scope

- The held proxy between the close and the EOD bar reads `equityCloseEod(D)` = the bar on or
  before D, i.e. the previous session's close until D's bar lands. Phase 0: the bar lands at the
  18:05 Chile sync and the live proxy runs until 16:05 New York (= 18:05 Chile in December), so
  the window is the sync's own run time, seconds to a minute. Nothing to fix now.
