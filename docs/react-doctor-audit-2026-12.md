# React Doctor audit — 2026-12-05

Scan: from `client/`, `npx react-doctor@latest . --no-telemetry --no-supply-chain --yes`
(resolved to 0.9.23) at `1884efffc` — React 19.3, recharts 3.11, no React Compiler. One
project, full scope, no time budget. **322 findings in 144 files: 11 errors, 311 warnings.**
Raw report: add `--json --json-out <file>`.

Every error, every Bugs/Security finding and every index key was read in the code; the a11y
and micro-perf groups were not. Verdicts: **fix** (real bug or real waste),
**check** (same class as a confirmed one, each site needs a look), **keep** (deliberate,
documented in the code), **false positive** (the rule misreads the code), **noise** (a
style/size metric, not a bug).

## Fix — confirmed bugs

| # | Where | What | Fix |
|---|-------|------|-----|
| F1 | `pages/DemoHomePage.tsx` `useDeviceTilt` | On iOS the `deviceorientation` listener is added in the `requestPermission()` promise. If the effect is cleaned up (About → Dashboard, `active` false) before the visitor answers, `listen()` runs after cleanup: a leaked listener writing CSS vars on a frame that should be at rest. | `let cancelled = false` set in cleanup; `listen()` checks it. |
| F2 | `credit-card/CreditCardUnclassifiedExpensesTable.tsx:25` | `useEffect(() => setPage(1), [includePreTax])`: the render after the toggle requests page N of the *new* list before the reset lands (an extra request, and a page that may not exist). | Reset during render (`{list, page}` state keyed by `includePreTax`) or key the table on the toggle. |

## Minor — real but cosmetic (one stale render, no wrong request)

`no-adjust-state-on-prop-change`, the other 10 findings in 7 files, each read:
- `ExpenseLinePiecesDialog:59`, `IncomeRegimeDialog:82-84`, `RealEstatePlaceDfl2Modal:17`:
  a dialog re-seeds its form in an effect on open / new target, so the first frame after a
  reopen can show the previous form. Fix by keying the form on the target (remount) — tidy,
  low value.
- `CheckingLedgerAnchorForm:37-38`: re-seeds the inputs whenever the anchor objects change.
  react-query's structural sharing keeps identity on an unchanged refetch, so typed text is
  only overwritten when the anchor really changed — acceptable.
- `CreditCardDepositMatchedExpensesTable:60` (clamps the page when the list shrinks),
  `ProjectionsAssumptions:131` (opens groups with errors), `chartEntrance.ts:87` (an
  entrance state machine): intended, one extra render.

`exhaustive-deps`, 4 findings: `CoverageLineChart:281`, `ProportionalAreaChart:98`,
`usePortfolioPageData:82` depend on `x?.series ?? []` / `?? []` — a fresh array only in the
empty/no-data case, so the memo re-runs only when there is nothing to draw. Not a bug.
`CreditCardExpenseLinesTable:155`: `ruleLink` is a new object each render, so
`persistCategory` is a new callback each render — only matters if a memoized child receives
it. Micro.

## Index keys (29) — read

One real (visual) bug: `DashboardCardBreakdown` keyed rows by label + index, and the rows
are sorted by value, so a price move that swaps two rows remounted both and lost their
change flash. Fixed: keyed by label and its occurrence. The rest are display-only lists,
fixed sets, or fully controlled forms (the income regime form's lines could carry an `id`
for focus after a middle removal — optional); `PdfPreview` pages re-render on a new
document (`doc` is in the page's effect deps).

## Keep — deliberate render-time ref writes (8 errors)

`no-ref-current-in-render` flags:
- **Latest-value refs** (`LatestMovementsTable:163`, `GroceriesPage:83`, `DemoHomePage:241`):
  the classic `ref.current = prop` pattern. Safe in practice; React 19 has `useEffectEvent`,
  which is the sanctioned replacement — optional cleanup.
- **Render caches** (`useStructuralValue.ts:17`, `cardReveal.tsx:25`, `ProductPicker.tsx:73`):
  idempotent writes (structural sharing, a sticky flag, a reset on an empty value); a
  discarded render leaves a value that is equal or harmless.
- **`stableChartInputs.ts:163,178`** is *not* idempotent: render stamps an animation window
  from `performance.now()` and bumps `slot.epoch` on running series. A replayed render (StrictMode
  dev, a concurrent render thrown away) can open the window from a render that never committed
  or bump an epoch twice — worst case a series remounts without its tween. Rare and visual only;
  moving it out of render is a real refactor of the chart stability layer.
- No React Compiler is configured, so these patterns do not change compiled output.

**Your call:** these 8 are 8 of the 11 errors. Proposed: `useEffectEvent` for the three
latest-value refs (cheap, clears 3 errors), keep the render caches with a per-line
suppression and reason, and leave `stableChartInputs` as is unless the animation glitch is
ever seen.

## False positives

- `effect-needs-cleanup` `usagePageTiming.ts:80` (returns a cleanup that clears both timers and
  the subscription, StrictMode-aware) and `DemoHomePage.tsx:146` (both observers disconnected).
- `no-fetch-in-effect` `clientBuild.ts:241,246`, `usagePageTiming.ts:80`: fire-and-forget
  health probe / beacon, not data loading.
- `exhaustive-deps` `ChartTooltip.tsx:174`: no deps on purpose, epsilon-guarded (commented).
- `no-unsafe-json-parse` `DemoTour.tsx:122`: parses its own `JSON.stringify` key.
- `no-derived-useState` `MortgagePaymentForm.tsx:121`: schema defaults seed an editable form.
- `insecure-crypto-risk` `AthMarker.tsx:275`, `roughShapes.tsx:1527`: `Math.random` seeds a
  sketch pen, not security.
- `query-mutation-missing-invalidation` `mutations.ts:774`: the simulate preview stores nothing.
- `no-side-effect-in-state-updater-function` `AppSidebar.tsx:62` (callers :258, :266, :340):
  the updaters write the same `next` to localStorage that they return; a double invoke writes
  the same value twice. Harmless (could move out for hygiene).
- `server-sequential-independent-await` `mutations.ts:78`: the two patches could run in
  parallel, but they are cancel-and-patch on separate query sets — micro, leave.
- `async-await-in-loop` (6): `lazyChunks.ts:42` is sequential on purpose (doc comment); the
  movement forms post rows one by one — check whether order matters before parallelizing.
- `prefer-dynamic-import` (27, all recharts in `components/charts/`): the chart engine is
  already one lazy chunk (`lazyChunks.ts`, `chartsBundle.ts`); the rule cannot see it.

## Noise — not bugs

- `no-high-complexity-react-function` (74), `no-giant-component` (12): size metrics.
- `only-export-components` (71): Fast Refresh only (dev reloads); not a runtime issue.
- `js-set-map-lookups` (8), `js-index-maps` (3), `js-hoist-intl` (2), `rerender-*` (4),
  `no-eager-new-in-use-state-initializer` (1): micro-perf; worth it only on hot lists.

## Accessibility (47 warnings, unverified) — separate pass

`prefer-tag-over-role` (31), `control-has-associated-label` (7), click/key and
static-interaction rules (5), `prefer-html-dialog` / `dialog-has-accessible-name` (2). Real
but not bugs in behaviour; a dedicated a11y pass, since label fixes touch `master.json`.

## Proposed order

1. F1, F2 (small, isolated).
2. The 8 ref errors as you decide above.
3. Read the 28 index-key sites; fix the ones that reorder with DOM state.
4. Optional tidy: key the three dialogs instead of re-seeding in effects.
5. A `doctor.config` that turns off the noise rules and `prefer-dynamic-import`, so a re-scan
   shows only actionable findings (and could gate CI / the pre-push later).
6. Separate a11y pass.

## Outcome (2026-12-05)

Re-scan: **0 errors**, 308 warnings (was 11 / 311).
- F1 fixed (`cancelled` flag in `useDeviceTilt`); F2 fixed (the page resets in render
  whenever the toggle changes).
- Latest-value refs: `LatestMovementsTable` and `DemoHomePage` use `useEffectEvent`;
  `GroceriesPage.openHistory` reads `historyProductId` directly (it is an event handler,
  where `useEffectEvent` does not apply).
- Render caches and `stableChartInputs`: per-line `react-doctor-disable-next-line` with the
  reason; `useStructuralValue` also takes an `eslint-disable-line react-hooks/refs` (that lint
  error was there before).
- The 3 `effect-needs-cleanup` false positives: suppressed per line, naming the cleanup.
- Index keys: `DashboardCardBreakdown` fixed (above); 28 left as they are.
- Of the 11 errors: 3 removed by code (`useEffectEvent` ×2, `GroceriesPage`), 8 suppressed
  per line with a reason (5 render caches, 3 `effect-needs-cleanup` false positives).
- Not done: the micro-perf, a11y and size/Fast-Refresh warnings, and a `doctor.config`.

## Warnings pass (2026-12-05)

Re-scan: **0 errors, 0 warnings** (`npm run doctor -w nw-tracker-client`, which fails on any
warning). `client/doctor.config.json` turns off the size metrics, `only-export-components` and
`prefer-dynamic-import` (see «Noise» above); every other rule is on.
- Row lists are `<ul role="list">` / `<li>` (flows, perf detail, flows month / P/L account rows,
  real-estate bills, open rows, mirror pairs, expense lines and the refund-candidate picker);
  the flows overview and P/L period rows are real `<button>`s.
- Effect resets moved into render (checking anchor form, deposit-matched page clamp, income
  regime dialog, projections assumptions, DFL-2 modal); index keys replaced by stable ids
  where a row can move (pieces dialog, income regime lines, import slots).
- Labels through i18n; `Modal` names its dialog with `useId()`; micro-perf fixes (Set/Map
  lookups, hoisted formatters, `Promise.all` for the two independent patches).
- What is left is suppressed per line with its reason (sequential writes on purpose,
  `Math.random` pen seeds, fixed-set index keys, deliberate render caches).
- A review of the diff found one layout regression (refund candidates no longer filled the
  list once wrapped in `<li>`), fixed with `width: 100%`, plus three minor labels.
