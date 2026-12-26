---
paths:
  - "client/src/**"
---

# Client UI: grid, controls, loading states, tables (nw-tracker)

> How each part works is in its component's or stylesheet's comments; this file holds what a change must keep, and why.
> A section named in «…» that is not in this file is in `AGENTS.md` or in the file its index names for it.

## Page grid and tiles

**The grid** (`styles/tokens.css`, `shell.css`, `page-grid.css`, `cards.css`)

- **Two width lines for the whole app: 880 and 1440.** Media queries cannot read custom properties, so the numbers are
  literals in the stylesheets and constants in `useIsNarrowViewport.ts`; the two must agree. The content has 12 columns
  on both desktop tiers, so a tile's span never changes between them. The sidebar is outside the columns.
- **The document is the only scroller, and nothing in the content is wider than it.** A page that scrolls sideways is
  the error showing: never hide it behind an overflow box (`auto`, `hidden` or `clip`). A table shows its cards instead,
  a row list wraps; the one box allowed is in «UI tables — desktop/mobile sync».
  - With no scroll box, `position: sticky` in a page sticks to the viewport, under the fixed ticker:
    `top: calc(var(--market-ticker-height) + 1px)`.
- **Whatever a route renders is on the grid by itself**; a page root declares nothing. Only a container inside a page
  that holds tiles of its own says `.page-grid`.
- **Spacing is the scale `--space-1..10` (`tokens.css`): no literal `padding` / `margin` / `gap`** in CSS or inline
  styles (Recharts props and a few measured alignments excepted).
- **A theme's scrollbar may be drawn in HTML** (`scrollbars/drawnScrollbars.ts`: Firefox under Win95). Every computed
  `overflow: auto|scroll` box gets one by itself, so a box that must have none says `scrollbar-width: none`. The drawn
  page bar is a fixed strip the root's client box includes: what is fixed to the right edge reads `--page-bar-inset`
  (`pageScrollbarInset()` in script).
- **The big desktop's ticker sits beside the title and reserves no strip, unless the theme keeps the small desktop's
  bar there** (`--wide-ticker-*`, all of them).
- **Never make a page grid or a cards strip a size container:** `container-type` turns `subgrid` off. Query the
  content's `page-content` container, the dashboard's `rail`, or a frame inside the tile.
- **Each section is a `PageGridTile` with its heading inside it**, so the row gap is the only space between sections: no
  outside margins, and no inline margins or font sizes on sections.
- **Tiles are drawn in DOM order, never with CSS `order`**, so focus and screen readers follow what is seen. A tier with
  another order renders another order.
- **Every page's top padding is `--margin-top`**, so titles sit at one height and clear the ticker. Only the dashboard
  and the demo's About take it back, because their first row sits beside the ticker.

**Sidebar and accounts tree**

- A row's text sits on one column per depth, whatever comes before it: marks and chevrons hang in the margin
  (`AppSidebar.module.css`). The sidebar has no carets, rails or accent bars.
- **An account that holds nothing today is not in the nav tree**, nor is a retired card or one that stopped billing and
  owes nothing. The control panel's tree has every account and card, once each (`includeChartInactiveAccounts`), so it
  is where a missing one is found.
- **The control panel's accounts page is the accounts tree with controls on its rows** (`rowExtras` of
  `NavAccountsTree.tsx`). There is no separate list of accounts or groups.
- The viewer's open and closed choices are kept in localStorage under a versioned key, whose version went up when the
  defaults changed.
- The marks of the pills and the sidebar are imported directly, never lazily: a lazy one paints bare until its chunk
  arrives.

**Cards**

- **Cards have no chrome and touch each other**: no background, border or radius, and only a side inset on strip cards
  (`--card-pad-x`). The lines between them are per-card borders removed by a fixed count per tier, never `auto-fill`.
- A strip's block is four equal columns of its own, not the page's columns: with no gap, the page's gutters would make
  the outer cards narrower.
- **A card's title is a pill in its nav node's colour** (`color_rgb`), the colour its chart lines use.
- **A card shows the day, the month and the year at once**: there is no card period, and no balance change in its title.
  A day has no deposits figure.
- **Key a card's lines by label, never by position** (`DashboardCardBreakdown.tsx`): they are sorted by value, and a
  swap would remount both. Lines grow in and collapse out only between two live draws in one unit.
- **Only a strip card's balance and lines flash on a change.** Totals and P/L figures roll their digits, as every figure
  does on a unit switch. The flash is on trial: `NUMBER_CHANGE_FLASH_ENABLED` (`numberChangeEffect.ts`) turns it off
  everywhere.

**The dashboard** (`dashboardLayout.ts`)

- **`dashboardLayout.ts` is the one table of tiles, order and spans per tier.** Move a tile there, not in the page or
  the CSS; its test holds each tier's order to its rectangles.
- **The big desktop's main column and rail are two independent stacks**, never shared rows: a tall rail tile would leave
  a gap in the main one. «Últimos movimientos» fills what is left of the rail and scrolls inside, so it adds no height
  beyond its 12rem minimum.
- Two tiles that share a row render together, or the one left takes the whole row: never an empty half.
- The clocks, the activity feed and banner, and the phone's hero sparkline stay out of the demo's About preview
  (`dashboardFold.ts`).

**Group and account pages**

- **A group page's figures come from its members' own pages**, built and summed on the server in the display unit
  (`groupGlance.ts`, `mortgageGroupGlance.ts`, `realEstateGroupGlance.ts`, `liabilitiesGlance.ts`), so the pages cannot
  disagree. With one property, the real-estate page passes that property's block through untouched.
  - **Σ of loans, or of the two debt groups, is null when any one has no figure**, never a partial sum. Two cases leave
    the member out instead: a card with no figure for a period, and a property with no ledger, which is listed without
    figures.
- **The server says which page a group or account gets** (`investment_glance`, `cash_glance` and `basket` on the nav
  node; `position_glance` and `checking_glance` on the account). There is no generic group or account page: one that
  fits none throws.
- **An account page's sections are tiles of `AccountDetailSharedLayout`.** The credit-card, mortgage, real-estate and
  Liabilities group pages are their own pages, without the asset-group strip and charts; the Liabilities page links to
  the other two for history and payments, and recording a payment or projecting a payoff stays on the loan's page. For
  the cards see «The credit-card group page reads like a card page» in cards.md.
- **In a group's table, sold rows fold into «Liquidadas» and a long held list into «Otras»** (`foldLiquidated`,
  `foldOthers`). A fold's figures are the sums of its rows, and its percentages one daily series over their accounts,
  never an average. A cash group never folds.
- **The price of one unit (`unit_price`) exists only when everything under the row is one kind of unit** (shares, cuotas
  or coins). Different instruments of one kind average by units; two kinds make it null. The price in the instruments'
  own currency (`native`) is also null when they quote in several. No performance index is shown beside it: it would
  restate the total. A held account with units and no price today throws.
- A housing savings account's page has no performance surfaces, and the real-estate page shows no rent.
- A cash group shows no return, P/L or contributions, and its linked cards are a negative row, so the rows add up to the
  total.

**Motion and overlays**

- **One curve, `--ease-out`** (`EASE_OUT` in `motion.ts` for scripts; the phone's drawer has `--ease-drawer`), never
  `ease-in`. Interface motion stays under 300 ms, an exit is quicker than its entrance, and nothing animates on every
  page load.
- **Under reduced motion everything fades in place**, without moving or scaling.
- **A scroll the app makes passes `programmaticScrollBehavior()` (`motion.ts`), never `"smooth"`**: a theme may want no
  glide (`--scroll-motion`).
- **Every modal overlay is `ModalDrawer`**: a modal on the desktop, a drawer on a phone, or a centred window there too
  where the theme says so (`--dialog-phone`; `--dialog-title-bar` moves subtitle and previous / next into the body). What opens above one must be
  inside its `<dialog>`, which `AnchoredPopover` does.
- **A message box's icon is `icon` on `ConfirmDialog` / `ModalDrawer`** (`ui/DialogIcon.tsx`), never a default: a
  confirm that destroys something says `warning`. A drawer with one keeps its buttons in `footer`.
- Buttons shrink a little while pressed (`base.css`), except those with `aria-expanded`. A wide row button without it
  opts out with `scale: none`.
- A transition that only serves `:hover` goes inside `@media (hover: hover) and (pointer: fine)`.
- **A theme may answer no resting pointer** (`--pointer-feedback: select`, win95). Every `:hover` rule is switched off
  at build (`postcss-pointer-feedback.mjs`; one that reads data is preceded by a `pointer-reading` comment), so a
  control that only hover reveals needs a `select` rule, and hover state set from JS reads `pointerFeedback.ts`.
- **A theme may mark any focus, a clicked control too** (win95; the «focus» entry and the hooks in `styles/tokens.css`):
  a checkbox's or radio's label text goes in a `[data-focus-label]` element, never a bare text node, and a module rule
  that draws a bevelled face or a selection fill sets `--focus-inset` / `--focus-mark`.

## Per-surface display controls

**Período and Rango** (`surfaceDisplayPrefs.ts`, `SurfaceControls.tsx`, `timeRange.ts`)

- **Período and Rango belong to each chart or table, never to the app.** The sidebar's controls hold only what is
  global: the display unit and off-hours prices.
- **A stored field is only what the viewer picked;** a missing one, or a Rango the surface no longer offers, reads as
  the surface's default, so a new default reaches everyone who never chose. A stored Diario reads as month where there
  is no Diario. No sync between tabs, on purpose.
- Charts by month and year only, and the home net-worth chart, offer a year and up (`LONG_RANGE_OPTIONS`).
- **A Rango of N days ends today and includes it, on the client and the server alike** (`timeRangeCutoffYmd`). Clip only
  through `clipPointsToTimeRange` or `clipRowsToTimeRange`.
- **Período tables always cover the full history, Diario included, and have no Rango.** An «en el rango» total beside
  one follows the chart's Rango.
- **A yearly chart cuts the months at the Rango first and rolls them up after** (`clipMonthsThenRollup`), so its first
  year is partial and the yearly bars add up to the monthly ones. So chart payloads carry no yearly rows
  (the tables' come from the server). A running level takes its year-end value, never a sum (`levelKeys`, `accumKey`).

**Axes** (`chartLayout.ts`)

- **Every value chart's Y axis starts at 0**, or spans 0 with mixed signs (`buildNiceYAxis`). There are three
  exceptions: the Rates page and the groceries inflation chart (`buildNiceYAxisPositiveBand`: a quote or an index is
  about the move, and an UF axis from 0 is a flat line), and the wealth percentile's log axis, which cannot hold 0.
- **X ticks are phased on January, and multi-year ones on round years**, whatever month the series starts in. Only the
  first and last points may sit off that phase. Known and left: on a daily chart whose first month is partial, that
  month's tick sits on the first day drawn, not on the 1st.

**Composition chart** (`proportionalSeries.ts`, `dashboardComposition.ts`)

- **Composition is a 100 % stacked area at every grain, never a pie**, built on the server. A negative member counts as
  0; a date with nothing positive is empty.
- **It shows one level only.** Home: the level below the big buckets, where a grouping with no bucket of its own
  (Inversiones) is replaced by its children. A group page: its direct children, whatever «Agrupado» says. A leaf page:
  its accounts.
- **Exactly one line carries the linked cards' netting**, the one whose node declares it (`nodeNetsLinkedCards`), as in
  the value map. The builder throws otherwise, and when an account is in two lines or in none.

**Value map, «Mapa»** (`navValueMap.ts`, `treemapLayout.ts`, `ValueTreemap.tsx`)

- **The server sends one tree and the page draws its own subtree;** a group the tree has no node for (inside a proxy
  basket, worth 0, or a holding inside a frame that nets to a debt) gets a map of its own. Each account is in exactly one
  tile, and every frame adds up to the coin: buckets to their cards, the root to net worth.
- **A node's area is what it nets to, either sign, and the server decides what is inside it.** Worth more than 0: its
  holdings and its debts, sharing the frame in proportion. Nets to a debt: only what is worth less than 0, so the frame
  is the debt left over. Worth 0: left out, still counted above. So tile areas do not add up to net worth, and a tile
  inside a frame is not at the scale of one outside it.
- **A debt is drawn where it is netted:** the linked cards in the highest node that nets them (the groups under it stay
  raw, as their own cards are), a property's loan beside the property, whose tile is then equity plus what the loan
  owes. The card above still shows equity. Money owed takes no return colour and prints its amount where a holding
  prints its %.
- **The root is never hidden and never throws for its value.** With nothing to draw the server says why (`empty`:
  nothing valued, or it nets to exactly 0) and the page shows that line.
- Colours are set against fixed bounds per period from the server, so they compare from day to day. Rango does not
  apply: the map has its own day, month or year.
- During a unit switch the map keeps drawing the payload on screen; it never falls back to the composition chart.
- The layout is ours because Recharts' `Treemap` cannot reserve a frame's header. A tile's label shows only when it fits
  whole.
- **A group whose accounts all sit on one proxy basket is drawn as that basket's holdings** (`proxyBasketBreakdown.ts`),
  under the fund's own tickers, with a neutral «Otros» for the rest of the fund. A holding's colour is its return over
  the days the fund held it. A basket with no stated sleeve weight, a missing price, or a period that starts before the
  first basket throws.

**Flows overview** (`flowsOverview.ts`; its header defines every figure)

- **The server builds every figure; the client picks rows and adds them field by field.** Each derived figure is a
  linear sum of the others, so a sum of rows is right and the client has no copy of the formulas.
- **`cash_unexplained` is shown on /flows, never forced to zero.** It is a checking movement no other figure counts, or
  the spread between a dollar flow's mid rate and the sell rate. The home card leaves it, the fx on cash and the
  contributions outside the payslip out.
- **Cash leaves when a card is paid, not when it is used.** Accounts under Checking accounts are cash: their own events
  are not deposits, and their own P/L is an expense or `cash_fx`, never `pl`.
- **An APV deduction counts as income only when its deposit is on file** (`payslipSavingsCounted`). Without it the money
  is already in that account's P/L and would count twice.
- **The mortgage's interest and insurance are an expense**, so they come out of the property's deposit and go back into
  its P/L. The overview, the deposits page and the P/L page read one list of them (`flowsMortgageCarrying.ts`).
- **The P/L page and the overview's P/L are one builder** (`flowsPl.ts`): brokerage, retirement, cash without checking,
  and real estate. The deposits page's total is the overview's deposits plus the contributions outside the payslip,
  month by month.
- The deposits page splits by the account credited (`isPreTaxDepositRow`), not by the payslip.
- The cached inputs outlive a live-quote tick unless the dollar rate their lines used has moved. The payloads built on
  them do not.

**Projected salary** (`incomeProjection.ts`, `flowsIncomeLine.ts`)

- **A declared income regime projects the salary of the month in progress only**, and never on day rows. `projected_*`
  is the estimate, `expected_*` is real plus projected; no measured figure ever includes it.
- **Only income, expenses, savings and deposits read `expected_*`.** P/L, the cash change, the change in net worth and
  an opened row's sums are real.
- **An estimate is always marked:** italic with a hint in text, dashed on the income line, a lighter bar for expenses
  and deposits. The home card's trailing window is the one exception, plain numbers on purpose.
- The lighter bar is a series of its own, not a per-point `Cell`, so it also works in the hand-drawn styles.
- `income_projection` can hold only `errors`: never assume a salary in it. Word an error by its code
  (`incomeRegimeErrors.ts`), never with the server's English `message`.

## Loading states

**What a page shows while it waits** (`Loadable.tsx`, `pageShapeReady.ts`)

- **No view is ever replaced by a loading screen, and nothing says «Cargando…».** Each component draws its frame with
  what it has (the payload it drew last, else zero placeholders or an empty table) and dims. The only loading text is a
  button's label while its change is being saved. This holds where `--loading-indicator` is `dim` (the default): a
  theme may set it to `busy` for period loading feedback («Loading…», a block bar, the hourglass).
- **The page body dims as a whole only until its main figure is in, in the unit asked for** (`mainFigureLoading` of
  `GroupInfoBase`). After that each section dims on its own query, so a loaded section never waits for another.
- A Período or Rango control stays clickable while its chart is dimmed.
- **A background refetch never dims and never hides data.** Every price move invalidates the queries, so dimming on
  `isFetching` would dim everything all the time; `isLoading` is wrong too, being false over placeholder data. Dim on
  the held query's `loading`, or `queryShowsLoading` for a raw one. An error replaces the content only when there is no
  data (the held query's `error`, or `queryLoadError` for a raw one), so a server restart does not blank a page.
- **Loading is not absence.** A subview is hidden only when the server says there is none (a `null`, an empty loaded
  list, a missing capability); a pending query must not read as that. The two never share a message: `ChartEmptyState`
  draws an empty box while loading and «no data» after.
- Gate «not found», «load failed» and redirects on the nav query having settled.

**Frames that do not move**

- **Where the shape is known before the data, the frame is the loaded layout**, at the loaded height: sections the data
  cannot remove are all drawn, an empty one at zero, and a line or control the data only fills or enables is drawn blank
  or disabled.
- **The nav tree decides each page's shape**, so the first render waits up to half a second for it
  (`waitForSidebarNav`). While it is still out, a group or account page draws only its blank title, never a guessed
  layout that would swap; the dashboard draws nameless cards (`coldPageShape.ts`).
  - What a frame needs to know goes on the nav tree, from values stored at yesterday's close (`glance_rows`,
    `card_order_value`, `navGlanceOrder.ts`), so the cached tree is the same all day. Rows then move on arrival only
    when today's prices changed the ranking.
- **The strip's figures start blank, not at zero** (`cardReveal.tsx`), so nothing rolls up from 0.
- **A capability is a button in the page's end row, not a tile**, so its arrival moves nothing. A section only the data
  can decide goes last on its page.
- Accepted: the card, mortgage and P/L sections of a group that turns out to have none may still pop out, since the nav
  tree cannot tell.
- **Nothing is painted from browser storage**: every page start is a cold start. A stored copy cost a full extra render
  and delayed the live figures. `localStorage` holds preferences, never payloads.

**Chunks** (`lazyChunks.ts`, `lazyCharts.tsx`)

- **The entry chunk carries no recharts.** The dashboard, group, Pasivos and account pages and the flows and panel
  layouts are in it, and reach charts only through `lazyCharts.tsx`. Every other page is a chunk registered in
  `lazyChunks.ts`, fetched once the first page is idle.

**A switch of unit, period, page or filter** (`heldUnitPayload.ts`, `useHeldX` in `queries/hooks.ts`)

- **What is on screen stays, dimmed and in its own unit, until the new payload lands.** It is never converted, and never
  replaced by zeros once something was drawn. Another group or account starts empty.
- **Format with the shown payload's unit, never the picker's.** `displayUnit` from the context is for requests and the
  picker only. An expense line with no unit throws; there is no fallback.
- **Each call site passes its own stable `surface` id.** Two surfaces that ask different keys of one entity must not
  share one.
- **Only `live` may be written back** with `setQueryData`: the payload on screen may be the other unit's.
- An in-place patch does not make a copy fresh: copies are dated by their fetch (`fetchedAt`), never by `dataUpdatedAt`.
- Raw list queries hold with `sameEntityPlaceholder` instead.

**Charts**

- **Chart paints and sizes are theme tokens** (the «charts» list in `styles/tokens.css`): write a paint as
  `var(--chart-x, <today's value>)`, never a bare literal; read a number or a trait from `chartTheme.tsx`, never
  `getComputedStyle` in a component, and a component that measures tick text calls `useChartTheme()` or its gutter keeps
  the old theme's width. A series' colour is `seriesColor(<meaning>, <own>)`, and one stored in the data (entity,
  category) goes through `entityCss` or `dataColor`, never straight into `rgb(…)`: a theme maps both, and a filled mark
  (area, bar, chip, swatch) wraps it in `dataFill`, a line or text does not.
- **No `:has(…) *`, no `:has(…)::placeholder` and no image cursor on the root**, in any theme's rules: Chrome or Safari
  then restyles the whole page for every text added anywhere, and Recharts adds one per axis label it measures (the
  dashboard froze 10–20 s). Set a property at the `:has` and ask for it in `@container style()` (the hourglass in
  `win95.css`), or write an attribute. `:has(> x) > y` costs too, `x ~ y` does not.
- **A Diario chart never draws the monthly data.** With no daily payload on hand it shows its empty frame; never write
  `dailyBlock ?? monthlyBlock`.
- **The chart wrappers own every animation** (`AppLineChart`, `AppComposedChart`; `stableChartInputs.ts`,
  `chartEntrance.ts`). A consumer states at most `entranceMs` and `animationKey` (the shown unit). They exist because
  Recharts restarts its animation on any new array or formatter, so an unwrapped chart animates again on every price
  move.
  - Formatters and arrays can therefore be passed inline. A derived value that a chart or a memo reads keeps its
    identity with `useStructuralValue`.
  - Chart end labels sit on a `ReferenceDot`, not on an Area's `label`, which hides while the series animates.
- **The dashboard's and the group pages' charts follow live prices every five minutes** (`liveChartCadence.ts`), so a
  last point may trail the figure beside it. Any other change passes at once.
  - Hold together, as one memoized value, everything the chart must read together (points, unit, markers), never its
    controls, title or `loading`, and memoize the chart component. A query that only charts read goes in
    `CHART_CADENCE_QUERY_ROOTS`.

**Patched packages** (`patches/`; each patch says why in its own comments)

- **Check each patch on any upgrade of its package.** Recharts' can go once a release carries
  recharts/recharts#8350; on React 19 it has no visible effect. Without `@number-flow/react`'s, every number measures
  itself on mount, and a static one in a hidden subtree shows blank digits. Without `number-flow`'s, Safari never
  frees a finished digit animation (Chrome does, so only a WebKit heap shows it).

## Tooltips

- **A chart's floating tooltip is `ChartTooltip`; everything else is `Tooltip`.** `ChartTooltip` sits under the hovered
  point, or in a window against a side of the app where the theme's `--chart-tooltip-placement` is `docked`: a
  hand-rolled chart hover takes `DockedChartTooltip` for that. Nothing inside a `Tooltip` can be
  clicked: a card with controls is an `AnchoredPopover`.
- **No native `title` for a hint on a value or an icon**: it does not reach a keyboard, a touch screen or a screen
  reader. `title` stays for the full text of a cell cut with «…» and inside chart SVGs.

## UI headings

- **A page's `h1` is drawn only by `PageTitleRow`**, in the error and pending branches too, as the page's first element.
  The demo's About and the error boundary have their own.
- **Heading levels are the outline** (a page section `h2`, the surfaces in it `h3`), and their look comes from
  `base.css`: never set a heading's size, weight or colour in a component. A chart title keeps the `h2` look at any
  level through `.chart-panel-title`.

## UI tables — desktop/mobile sync

**Tables** (`ColumnTable.tsx`, `Table.tsx`, `tables.css`)

- **A table with a desktop and a card rendering comes from one column list** (`ColumnTable`), so the two cannot drift; a
  hand-paired one keeps both side by side and changes both in the same edit.
- **Each table states the width below which it shows its cards** (`cardsBelow`, in rem at the default spacing; it moves
  with the cell padding tokens). It is the desktop columns'
  narrowest width (`min-content`), the widest over every page of the table in Spanish and English with real data, plus
  10 %, rounded up to a whole rem. **Measure it again when a table gains a column**; never at runtime, which made
  Firefox flash the scrollbar. The accounts table's 48rem was never measured.
- **Never fix overflow with a scroll box.** The exceptions are an opened row's copy line (`RowCopyLine`: one line,
  whole) and the watchlist's heat grid (the rates page draws the same one), which on a phone, and the watchlist's
  also on the narrowest desktops, scrolls inside its own box under a pinned symbol. Card blocks at the content's edge clip
  instead (`.cards-strip`), because a rolling number's mask spills a few pixels.
- **After a layout change, check that the document's scrollWidth equals its clientWidth** at 375, 599, 600, 879, 880,
  1024, 1279, 1280, 1439, 1440, 1600 and 1920, and on iOS Safari in the Simulator: Chrome's phone emulation does not
  show Safari's CSS gaps.
- **One container per `@container` rule, never a list of them**: Safari drops the whole rule. A list whose breakpoint
  depends on its kind states it as the frame's `font-size` and queries `1em`.

**Row lists**

- **A row whose click opens or goes somewhere carries `data-row-click`** (no text selection, `styles/base.css`), and
  what it opens **starts with `RowCopyLine`**, built from the row's own formatted values; the opened panel says
  `data-row-detail`, or it is painted and cleared as the row. A fold or a section head, whose body is more rows, has the attribute and no line.
  Nothing may read the page's selection to tell a tap from a drag: a press on such a row leaves a selection standing.
- **A list of rows on a field carries `data-select-list`** (`listSelection.ts`): under `select` its rows are selectable
  and arrows are trapped in it. A row that is not an `li`, `tr` or `role="row"` says `data-select-row`. Never track
  selection per list, and cards are not rows.
- **A list that is one rendering at every width wraps by a container query on its frame, never by measuring the drawn
  rows**: measuring after each render flips the rows on every refetch and makes Firefox flash the scrollbar.
- A label is never centred on the end of a lane's axis: it sticks out past the page (`CreditCardGroupLanes.tsx`).
- **Every figure names itself to a screen reader**, and on hover where no label is drawn; a header row over the columns
  is visual only. An amount never breaks across lines; its percentage goes under it. A null figure is «—» once loaded
  and blank only while loading.
- Rows line up as subgrids of their list, never as `display: contents` list items.
- **An action sits beside a row's toggle, never inside it**: a button cannot hold another.
- **Rows that open in place** (`OpenRows.tsx`) are the one list for the app messages and the Activity, Documents and
  Usage panels. A log line has no status word.
- **The server decides the rows, their order and their sums; the client only looks them up**: the income months' lines,
  the deposit and bill months, the reconciliation's sections, the document matrix's cell states, the job queue's order.
  A placeholder that lists the server's sections keeps the server's order, or its tiles swap places when the data lands.
- **Rentabilidad is a row list, never a table** (`PeriodReturnsTable.tsx`). A period with neither a % nor a P/L is left
  out, and the Total draws no difference bar, since it would dwarf the rest.

**Expense lines and card plans** (`CreditCardExpenseLinesTable.tsx`, `CreditCardActivePurchases.tsx`)

- **A tool with controls opens in place under the row's toolbar, one at a time**, never as a floating popover. The
  plans' ⋯ panel is the expense row's.
- A line that waits on the user has a red dot, and what it waits for comes first in its panel.
- Only a hand-entered plan can be deleted: a statement's comes back with the next import. Completed plans have no table.

**Flows** (`FlowRows.tsx`, `flowsApi.ts`)

- **A transfer between two accounts of the page shows once**: the origin's row, unsigned, with a type that names no
  side, and the filters match either account. One that leaves the group keeps its sign.
- **The server names a movement's type and the client words it** (`flowTypeNames.ts`). The contracts keep the same words
  for the search and the XLSX export; a test holds them equal to `master.json`.
- A movement of nothing (no amount, no units) has no direction; any other whose direction cannot be told throws.
- An opened period of the flows overview shows three sums that add up; savings is a subtotal and is not added again.

**Income page** (`components/income/`)

- **An employer has one payslip per month**, whatever contracts it pays: the tile prints it only under the contract in
  force on pay day. The preview sends the edited regime's `id`, so it combines with the employer's other contracts; the
  save body never carries it.
- A payslip's printed lines are pesos whatever the unit, with the gross in the unit under them.
- Income kinds and payroll groups have one colour list (`incomeColors.ts`), shared by the lists and the charts. No
  deduction is amber, which is severance's, or orange, which is too close to it.
