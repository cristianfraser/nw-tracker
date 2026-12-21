# Dashboard redesign, mobile first: plan

Status: **built** 2026-12-19 and 20 (9656035a4, df1a1af47 and the follow-ups to 6a3234243). The current rules are in `.claude/rules/client-ui.md` «Page grid and tiles»; where this file differs, they win. Mockups: `docs/mockups/dashboard-mobile/` (index.html; the
decisions are page F, `f-round2.html`; BRIEF.md holds the first round and a design review).

## Decisions (from the mockup rounds)

- **Glance (A6):** on the phone, net worth is a full-width hero with a 30-day sparkline. The buckets sit in two
  columns. Each card shows its value, the day change and the month change, nothing more. A card's groups
  (Stocks, APV, Centro, …) expand in place, and an opened group stays open on the device.
- **Changes ($ / % / Both, B2):** this is a display setting with three choices, not a quick toggle. The % has
  one decimal and no sign; colour and ▲▼ give the direction. In «%» alone the chip keeps a small ▲▼, so
  direction never rests on colour alone. In «Both», a peso change of a million or more is written short
  (1,22M / 131k, with the format a setting). The chip style is B2. Parentheses (B1) and plain text (B3) stay
  open as alternatives until the build.
- **Year and total (C4):** a tap on a card opens a bottom sheet with every period (deposits, P/L, %), the
  groups and «Open page ›». A card tap has this one meaning.
- **Phone order (C1, the two lists flipped):** clock line → attention banner → hero → buckets → Latest
  movements → Upcoming → Flows → the charts → the tables (folded) → accounts.
- **Clocks (D1, reduced):** each clock shows the city, the UTC offset and HH:MM, with no seconds. A clock
  dims while its market is closed, and its market details sit in a tooltip. Which clocks show is a
  setting: the owner gets Santiago and New York; the demo person also gets Seoul. On desktop they fill gap ①
  (right of Investments in the first card row); on the phone they are one line under the ticker: each
  clock its own width, spread evenly (`space-evenly`) while they all fit, else a marquee slower than the ticker
  (20 px/s against its 42), decided before paint from the clocks at their widest time.
- **Activity:** on desktop, a short feed in gap ② (right of «Flows» in the rail). On the phone, only a
  banner while a condition is open. The clock line and the banner are one strip, glued together and out
  to the window's edges, and scroll with the page. Only the ticker
  (and the bottom dock) are fixed.
- **Order mechanism:** the page renders its tiles in the current tier's order (not CSS `order`), so focus
  and screen-reader order always match what is drawn.

## Phase 0 — the tile table drives the render order

Today `GroupInfoBase` composes the dashboard from fixed slots (`charts`, `rail`, `pairs`, `allocation`, then
the tables, export and accounts), and `dashboardLayout.ts` describes that one DOM order for every tier
(«nothing reorders tiles»).

1. **A tier hook.** `useLayoutTier(): "l" | "s" | "m"` on `useSyncExternalStore` over two media queries
   (the 880 line already in `useIsNarrowViewport.ts`, and 1440). It is synchronous on the first render, so
   there is no flash of the desktop order on a phone. Put it next to `useIsNarrowViewport`, sharing its
   constant, and add the 1440 constant beside it. That file's comment («nothing in JS reads it») changes.
2. **One tile list.** The dashboard hands `GroupInfoBase` a list of `{ id: DashboardTileId, node }`
   instead of slots. `dashboardLayout.ts` gains `DASHBOARD_ORDER: Record<Tier, DashboardTileId[]>` and the
   tier's grouping: on `l` the band is two stacks (`page-main` holds the strip and the net-worth chart,
   `page-rail` holds the rail tiles), and below the band come the pairs, the allocation stack, the tables
   and the accounts. `s` and `m` are flat stacks in their own order. The `GRID` rects stay the
   single description per tier, and the order arrays are checked against them by a test (same ids, `y`
   ascending).
3. **Keys and identity.** Every tile keeps a stable `key` = its id, so React moves rather than remounts
   tiles within one parent. Crossing 1440 moves rail tiles between the `page-rail` wrapper and the flat
   grid, which remounts them once (charts replay their entrance). That's accepted: it happens only on a
   resize or a rotation.
4. **The fold** (`dashboardFold.ts`, `FoldPart`). Which tiles count as the first screen becomes per tier
   and comes from the same table. On `m` the first screen is the strip, Latest movements and Upcoming; the
   net-worth chart moves below the fold, so its daily payload is no longer fetched before the phone shows.
   That's a load-time win to measure (`DEBUG_PERF`, the usage log's page timing).
5. **Group pages** keep their `layout.arrange` path untouched; only the dashboard (rail) branch changes.

Done when: the desktop tiers render exactly as today and `npm run payload-diff` shows no change; on `m`
the order is C1-flipped; focus order follows it.

## Phase 1 — the phone glance

1. **Two-column strip on `m`.** The bucket cards go to two columns below 880 (they're half width at
   390 px, about 177 px; the fit test is in BRIEF.md). The net-worth card spans both columns as the hero.
   A container query on the card's width falls back to one card per row when a 12-digit balance no longer
   fits (larger text, or a 320 px phone).
2. **Card rows on `m`.** Value, then «Day» and «Month» lines with readable keys (contrast checked, real
   text for VoiceOver, not 9 px grey). The year and total rows and the deposits column are not rendered on
   `m` (they live in the sheet, phase 3). The desktop card is unchanged apart from phase 2.
3. **Hero sparkline.** The server serves net worth over the chosen window (default a year; 1M / 3M / 6M /
   1Y, cycled by tapping its label) as a small block (points in the unit, built from the daily series the overview already caches). The client only
   draws it, with no client slicing of the big series (GUIDELINES: the server shapes). It sits on the
   charts' slow clock (`liveChartCadence.ts`).
4. **Expandable groups.** This reuses `breakdownOpenChoices.ts` (localStorage
   `nw-tracker.cardBreakdownOpen.v1`, already keyed by the group's route). On `m` the breakdown starts
   folded to its group rows. A row tap (the whole row is the target) opens it in place and stops the
   card's sheet tap. The open state is shared with the sheet and with desktop.
5. ~~Credit-card card: «due in N days · 22 / 25».~~ Built, then removed at review (2026-12-19): the
   Upcoming tile already says it.

## Phase 2 — the change display ($ / % / Both)

1. **The %.** The card shows the nav node's chained period %, the same number as the Rentabilidad and
   accounts table (`row_pct` / `parent_pct`, `periodPctDailyChain.ts`). Pick the variant that matches the
   metrics the card shows (`child` ↔ `row_pct`, `parent` ↔ `parent_pct`), and check that rule against
   Rentabilidad's cells in a test. The live day's % is the one-step rule already used for the live row.
   Liabilities show no % (their P/L is a cost: the one-step rule's exception, valuation-series.md). A
   null % prints «—». No % is computed in the client.
2. **Settings** (`DisplayPreferencesContext`, localStorage like the number format):
   - `changeDisplay: "abs" | "pct" | "both"`. The default is «both» everywhere.
   - `shortAmounts`: 1,2M / 1,22M / 1,219M / 1,2 MM / off. The default is 1,22M.
   - `pctDecimals`: 0 / 1 / 2. The default is 1.
   The /panel/settings «Display» section shows them as lines in its existing style.
3. **Formatting.** Short amounts and the one-decimal unsigned % go through `format.ts` helpers
   (`formatShortChange`, `formatPctChange`), with the separator preference applied. Short only applies to
   currencies whose changes run past 7 digits (pesos): `display_digits` and magnitude decide it, never
   `unit === "clp"`. The hero balance is always full. `check:conventions` already forbids ad-hoc
   formatting.
4. **Where it applies:** the strip cards (desktop and phone), the sheet, and the hero. The accounts table
   and Rentabilidad keep their own columns.
5. **Parallel renderings change together:** the desktop card and the phone card are two renderings of one
   payload, so every phase-2 change lands in both in the same commit (GUIDELINES).

## Phase 3 — the card sheet (C4)

- A bottom sheet on `m`, and a centred modal on desktop, opened by a card tap or click. It holds the value,
  a table of Day / Month / Year / Total × deposits, P/L and % in the chosen display, the groups (open
  state shared), and «Open page ›» (the group's route).
- All the figures are the payload's `child` / `parent` metrics and pct cells already on the card, with no
  new fetch.
- Accessibility: a dialog with a focus trap, Escape and a swipe down to close, a ≥44 px close target, and
  the motion curves from `tokens.css` (`--ease-drawer`) with a reduced-motion stop.

## Phase 4 — clocks

1. **Storage:** a server table `dashboard_clocks(id, position, label, time_zone, market_id NULL REFERENCES
   markets(id), shown)` (a new migration). The clocks are the person's, not the device's, so the demo person's
   Seoul is a seed row of the demo generator (`generate-demo-data.ts`). The owner's database is seeded
   with Santiago (market `santiago`) and New York (`nyse`). Seoul uses the existing `seoul` market (phase 4b).
2. **API:** `GET /api/dashboard/clocks` returns the rows plus, per row with a market, the session state now
   (open / closed, the next open or close as ISO, pre/post where the market has them). It's computed by
   `marketSession.ts`, so holidays are included. Edits go through `PUT /api/dashboard/clocks` (the full
   ordered list; zod schema in `contracts/requests/dashboardClocks.ts`; refused on the demo, which is
   read-only).
3. **Client:** the clocks tick on a client minute timer (aligned to the minute, no seconds) using
   `Intl.DateTimeFormat` with the row's time zone (the time of day, not a number format). The UTC label
   comes from the zone at render, so daylight time follows. A clock is dimmed while its market is closed
   (re-read at the next edge the API gave, no polling). Desktop: gap ①, small, top right of the first card
   row. Phone: one line under the ticker that scrolls with the page. Tooltip: market name, state, «closes
   16:00 (in 3 h 30)» / «opens Mon 09:00», and the local date where it differs.
4. **Settings:** a «Clocks» section in /panel/settings. Each row has a drag handle, the city, UTC, a market
   picker (the server's `markets` rows) and a show switch, with × to remove. «Add a city…» searches a
   fixed list of time zones with city names (i18n), plus the market where one is known.

## Phase 4b — Seoul (already a market)

- The KRX is already a market: `seoul` (migration 445, `migrationHooks/asianMarkets445.ts`: `XKRX`
  sessions on file from exchange_calendars, 09:00–15:30, `day_basis` `session`, `past_coverage` `throw`),
  beside `tokyo` and `hong_kong`. The `.KS` symbols already read it (`seoulMarket.test.ts`). Nothing to
  add: the demo person's clock seed is Santiago (`santiago`), New York (`nyse`), Seoul (`seoul`).
- The clocks API needs the session state for days past the sessions on file: a `throw` market asked about
  a day outside its coverage is an error, so the API must report «no session data» for that clock (not
  dimmed, a tooltip saying so) rather than crash the dashboard. That's the one place the API catches it:
  a user-facing optional feature, not a business fallback.

## Phase 5 — activity

- **Desktop feed (gap ②):** the open conditions first (from `GET /api/messages/attention`), then the last
  runs (nightly, hourly, deploy) as one line each. Capped at the «Flows» block's height (3–5 rows), with
  «Activity ↗» going to /panel/activity. Resolve stays on that page.
- **Phone banner:** shown only while `open` is non-empty. It's one line: the count and the first titles,
  a ≥44 px tap target going to /panel/activity. It scrolls with the page under the ticker.
- Both read the same query the sidebar badge reads, so the counts agree.

## Phase 6 — finish

- i18n: every new label in `master.json` (es + en), then `npm run i18n:generate`. Spanish lengths have to
  fit the half-width cards («Bienes raíces», «Jubilación»).
- `npm run browser-smoke` (every route, both languages, each unit) and the phone viewport by hand on the
  home server.
- Tests: the order arrays against `GRID`, the tier hook, the short-amount and % helpers (case file), the
  clocks API (session state at a holiday and at the close grace), and the sheet's figures equal to the
  card's.
- The comment in `dashboardLayout.ts` and AGENTS/client-ui.md «Page grid and tiles» change to say that the
  tiers render their own order from the table.

## Decided 2026-12-19 (the plan's open questions)

1. The change display defaults to «Both» on every device, the phone included.
2. The % is the B2 chip.
3. The short format is 1,22M (two decimals; 131k under a million).
4. The card sheet is on desktop too, as a centred modal opened by a card click. The phone gets the bottom
   sheet.
5. The sparkline shows 30 days by default and can stretch up to a year: a tap on its label cycles
   1M / 3M / 6M / 1Y, remembered like a surface control (`home.hero`). The server serves the chosen window
   (`?days=`, capped at 365) from the daily series it already caches.
6. Weekends keep the current logic: the cards are unchanged (the Day row shows what it shows today). No
   closed-market variant.
7. The Seoul clock dims by the existing `seoul` market (migration 445); no new market is needed (4b below).
