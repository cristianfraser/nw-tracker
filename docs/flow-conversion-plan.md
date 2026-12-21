# One conversion for flows (no peso/dollar legs)

Status: plan, written 2026-12-01 against `main` 2ffb8ee0. Nothing built. To be implemented after
`worktree-salary-budget-month` is merged (both touch `server/src/flowsOverview.ts` and the flows
pipelines). Follows `docs/any-currency-plan.md` («Remaining work») and the value rule of
`docs/holdings-currency-plan.md`: an amount in its own currency, converted once, on its day, at the
side that applies.

## Why

A value already works that way (`accountValueAt` → `convertValue`). A flow does not: every flows
pipeline builds a peso leg and a dollar leg by hand and a reader picks one, so a display unit is
«pesos, or the dollars somebody pre-computed, or anything else converted from whichever leg the
builder marked». The symptom that started this: a projected peso income passed to
`requireFlowLegsInUnit` with `usd: null` works in pesos and euros and throws in dollars, because
null means «no rate on file», not «convert me». Every new flow source has to know that.

The pair logic itself is already data: `convertFlowOrNull` (`rates.ts`) asks the pair registry
whether a pair keeps bid/ask, it names no currency. What is special-cased is the SHAPE the callers
hand over (`clp` + `usd` slots) and four different ways of filling it.

## Inventory: four paths today

### Path A — deposit / capital events: `FlowEvent` + `flowEventInUnit` (`rates.ts`)

Shape `{occurred_on, amt (pesos, always), amt_usd?, amt_native?, native_currency?}`; `nativeFlowLeg`
fills the dollar slot or the native slot by a `currency === "usd"` test.

- Producers: `accountDeposits.ts` (merged deposit timeline; a foreign deposit's `amt` =
  `foreignCashToClpAt`: the stored SELL rate, rounded to the peso), `equityBrokerageCapitalFlows.ts`
  (capital events; reference pesos through `referenceAmountAtMid`), `depositInflowEvent.ts` (the
  type), `flowsDeposits.ts` (mortgage / property payments as `{occurred_on, amt: pago_clp}`).
- Consumers of `flowEventInUnit`: `flowsDeposits.ts` (rows, window sums, per-account nets),
  `dailySeries.ts`, `accountValuationTimeseries.ts`, `dashboardAccounts.ts`, `accountDetailBundle.ts`,
  `positionGlance.ts`, `basketGlance.ts`, `equityReturns.ts`,
  `groupMonthlyPerfConsolidation.ts`, `benchmarkComparison.ts`, `mortgagePrepaymentComparison.ts`,
  `exportWorkbook.ts`, `fxConversionWarningScan.ts`.
- Rule: pesos → `amt`; dollars → `amt_usd` when set, else `amt` at the buy rate; the native
  currency → `amt_native`; ANY OTHER unit → `amt` (the pesos) at the day's stored mid. Missing
  rate throws. Unrounded.
- Really needs: the event's own amount + currency, and the asset side on its day (see «Rule»).
- Leak: a dollar deposit in euros is its dollars → pesos at the sell rate → euros at the mid
  (dollars through pesos); a euro deposit in dollars is its pesos at the dollar buy rate.

### Path B — income and reconciliation lines: `FlowLegs` + `flowLegsInUnit` (`flowLegs.ts`)

Shape `{clp, usd | null | thunk, native?, native_amount?}`.

- Producers: `flowsCheckingInflows.ts` — `incomeLineLegs` / `incomeLineUsdLeg` over lines carrying
  `amount_clp`, `amount_usd`, `native?` (`FlowCheckingIncomeLine`, `FlowManualIncomeLine`,
  `FlowFilteredCheckingIncomeLine`, excluded and refund lines); `loadManualIncomeEntries` turns an
  entry's `amount` + `currency` into both legs with `convertFlow` and then forgets the currency;
  foreign checking credits come from `listForeignCheckingMovements`
  (`checkingCartolaLoaders.ts`: `amount_clp`, `amount_usd` via `foreignCheckingAmountIn`, stored
  mid); `workEarningInUnit` builds legs from `liquido_clp` / `liquido_usd` / `linked_amount_clp`
  (`flowsPayrollWorkEarnings.ts` rows). `flowsDepositsReconciliation.ts` — rows, redemptions and
  manual assertions carry `amount_clp` + `amount_usd` (`clpToUsdAtDate`, or `foreignDepositUsd`
  for a foreign deposit) + `native?`, turned into legs by its `inUnit`.
- Consumers: `flowsCheckingInflows.ts` (`incomeLineInUnit`, `workEarningInUnit`,
  `flowsCheckingIncomeListsInUnit` → `GET /api/income`), `flowsDepositsReconciliation.ts`
  (`inUnit`), `flowsOverview.ts` (`incomeLineAmount`, `workEarningSalaryAmount` through
  `requireFlowLegsInUnit`; on the salary branch also the income projection).
- Rule: pesos → `clp`; dollars → `usd` as given (own dollars, else pesos at the buy rate rounded to
  5 decimals by `clpToUsdAtDate`; null = no rate); any other unit → the own leg at the day's mid
  through `convertCurrency` WITHOUT `storedOnly` (a flow of today reads the live rate here, and
  only here). Null on a missing rate; `requireFlowLegsInUnit` throws.
- Really needs: the line's amount + currency. The pesos are needed beside it only by the peso
  matchers (income filters, deposit pairing, `isPreTaxDepositRow`), which are peso-native rules.

### Path C — own amount through `convertFlow` directly

Already the target shape: `cardPaymentInUnit` (`flowsOverviewCash.ts`, `CardPaymentFromChecking`
`{amount, currency}`), `deptoGlance.ts` (loan payments in their `payment_currency`), `ccOwedWalk.ts`
(a foreign payment's paid amount), `flowsManualExpenses.ts`, `loadManualIncomeEntries`; with a
literal source currency: `accountValuationTimeseries.ts` (`pago_clp`), `dailySeries.ts` (pesos →
UF), `payrollBreakdown.ts` (a per-million rate), `flowMoneyAtDate.ts`. Rule: same currency as
is; pesos → dollars at the buy rate; anything else the day's stored mid (dollars → pesos
included); throws.

### Path D — expense lines: `lineMoney.ts`

Builders set `amount_clp`, `amount_usd` (own dollars), `amount_usd_at_expense`
(`expenseGastosAmountUsdAtDate`: own dollars, else `clpToUsdAtDate`), optional `amount` (a stated
`Money`), `clp_rate_source`. Producers of the dollar field: `flowsExpenses.ts`,
`flowsCheckingGastos.ts`, `flowsManualExpenses.ts`, `payslipExpenseLines.ts`,
`cards/planLineMoney.ts`, `ccFacturadoFinancingProjectionLines.ts`; `latestCardPayments.ts` builds
`values` by hand. `withLineMoney` records `values.clp` / `values.usd`; `lineConvertedIn` returns
those for pesos and dollars (null when absent — the `convention-ok` line) and derives any other
unit at the day's mid (not `storedOnly`) from the own amount, or from the pesos when they came
from a facturación rate (`paid` / `live` / `pay_by`). Consumers: `lineValueIn` / `linePesos` /
`lineConvertedForWire` in `flowsExpensesGastos.ts` (throws on null), `flowsOverview.ts`,
`flowsExpenseLineLists.ts`, `wireExpenseLine.ts`, `flowsRealEstateExpenses.ts`,
`additionalCardReimbursements.ts`, `upcomingPayments.ts`, `payslipExpenseLines.ts`, and the peso
matchers (`realEstateExpenseMatching.ts`, `utilityBillsApply.ts`, `contribucionesAutoBills.ts`).

Really needs: the line's `Money`, the day, and — for a card line billed in another currency — the
figure its facturación counted (already `billing_value` + `billing_rate_source`), which is a
recorded amount, not a conversion.

### What the wire carries

No flows DTO carries `amount_usd` / `liquido_usd` / `amt_usd`: income, reconciliation and deposit
rows go out as one `amount` in the unit, expense lines as `amount` + `converted`. The legs are
server construction data, so no stage needs an `API_VERSION` bump unless a figure is consciously
changed.

## The two dollar behaviours, and what they really are

1. **A flow that moved dollars shows its own dollars.** Not dollar-specific: Path A does it for
   `amt_native`, Path B for `native_amount`, Path D for `amount.currency === unit`. Target: a flow
   in the unit's currency is returned as is — for every currency. Extended to **recorded legs**:
   a cross-currency movement (`fx_exchange`, a divisas card payment: `amount` + `counter_amount`)
   and a card line's `billing_value` are money that really moved or was billed in a second
   currency; in that currency the flow reads the recorded figure, never a rate.
2. **Pesos → dollars at the buy rate.** `convertFlowOrNull` → `flowBuyRate` →
   `pairBidAskOnOrBefore(…).ask`, for the quote → base direction of a pair with `bidAsk`
   (`pairKeepsBidAsk`). The other direction is inconsistent today: deposit events price dollars →
   pesos at the stored SELL rate (`foreignCashToClpAt`: `pairBidAskOnOrBefore(…).bid`), while
   income / expense lines and card payments use the mid (`foreignCheckingAmountIn`, `convertFlow`).

Both directions of the deposit path are one rule: **the asset side** — pesos → dollars at the ask,
dollars → pesos at the bid — which is exactly the side the account's VALUE converts at, so a
deposit and the balance it becomes read the same figure in every unit and the deposit day shows
no spread as P/L. That is the rule AGENTS.md states for values («spread side = what closes the
position»); pairs without bid/ask (UF, EUR/CLP, EUR/USD) read their mid on every side, so nothing
is special about them.

### Target rule

> A flow is an amount in its own currency on its own day. In a unit: itself when the unit is its
> currency; its recorded leg when the movement recorded one in that unit; else converted once,
> from its own currency, at the stored rate on or before its day, at the asset side (a payment of
> debt: the debt side). Never through a third currency the walk does not need, never a live rate,
> never dropped: a missing rate throws.

«Stored» stays: a flow of today converts at the stored rate so history-tier values read no live
input (market-data.md «Every core pair has a live rate»). Paths B and D reading the live mid for a
today flow in euros is a bug this removes.

## Target shape

In `rates.ts` (beside `convertFlow`; `valueConvert.ts` stays values-only):

```ts
type FlowSide = "asset" | "debt";
/** A flow: its own amount, and what the movement recorded in other currencies (real legs only). */
type FlowAmount = { value: number; currency: CurrencyCode; recorded?: readonly Money[] };

flowInUnitOrNull(flow, ymd, unit, side = "asset"): number | null
flowInUnit(flow, ymd, unit, side = "asset"): number   // throws, naming day, pair and amount
```

- `convertFlow` / `convertFlowOrNull` become the conversion step inside it, taking the side:
  a pair with bid/ask reads `pairBidAskOnOrBefore` (ask or bid by side and direction, memoized as
  `flowBuyRate` is today, per side), any other the stored mid through the walk. Callers outside
  `rates.ts` stop calling them with a hand-picked source currency; they call `flowInUnit`.
- `flowEventInUnit` becomes `flowInUnit(eventAmount(e), e.occurred_on, unit)` once `FlowEvent`
  carries `{amt, currency}` plus its peso reference as a recorded leg where one was really paid;
  then it is deleted with `nativeFlowLeg`, `amt_usd`, `amt_native`, `native_currency`.
- `FlowLegs`, `flowLegsInUnit`, `requireFlowLegsInUnit` (`flowLegs.ts`), `clpToUsdAtDate`,
  `expenseGastosAmountUsdAtDate` (`flowMoneyAtDate.ts`), `incomeLineLegs`, `incomeLineUsdLeg`,
  `foreignDepositUsd`, `foreignCheckingAmountIn` are deleted.
- Lines carry `amount: Money` from their builder. Income and reconciliation rows keep a private
  `pesos` only where a peso matcher reads it (named for the matcher, not as a display leg).
- `lineMoney.ts`: `values` holds only recorded figures (`billing_value` with its rate source; a
  card dollar line's facturación pesos); `lineConvertedIn` = recorded figure in the unit, else
  `flowInUnitOrNull(amount, day, unit)` with source `day` / `native`. The
  `isHomeCurrency(unit) || unit === "usd"` early return goes.

## Stages

Each stage ships alone. «Parity» = `scripts/dump-api-payloads.mjs --units=clp,usd,eur` against a
dev server (`BACKGROUND_JOBS_ENABLED=0`) over a copy of the live database, before and after,
compared with `scripts/diff-api-payloads.mjs`: byte-identical unless the stage lists an expected
difference; plus `cd server && npm run test`. The dump leaves out the XLSX export: where a stage
names it, its Aportes sheet is compared by hand (or by `exportWorkbook`'s tests).

**F0 — pin today's figures (tests only).** One table-driven test (`flowInUnit.test.ts`, synthetic
rates incl. an observed bid/ask row, an inferred one, a weekend, a day with no rate) recording what
each path returns today for: peso flow, dollar flow, euro flow × units CLP / USD / EUR × past day /
today. It documents the divergences below as current behaviour, so later stages flip named
expectations instead of discovering them. Existing pins: `flowsInEur.test.ts`,
`flowsOverview.test.ts`, `flowsDeposits.test.ts`, `flowsDepositsReconciliation.test.ts`,
`flowsCheckingInflows.test.ts`, `flowsManualExpenseCurrency.test.ts`, `flowMoneyAtDate.test.ts`,
`foreignDepositEur.test.ts`, `foreignCheckingEur.test.ts`, `foreignCashEur.test.ts`,
`ledgerCashUsdFlows.test.ts`, `fxBidAsk.test.ts`, `ratesStoredPair.test.ts`,
`flowsExpensesGastos.test.ts`, `flowsExpenses.test.ts`.

**F1 — the function, no caller moved.** `FlowAmount`, `flowInUnit(OrNull)`, the side on
`convertFlow`. To keep parity while callers migrate, the function takes a private, named legacy
option per divergence (D1–D4 below); each is removed by the stage that settles it. Verification:
F0's table passes through the new function with the legacy options on; no payload moves.

**F2 — income lines and payslips (Path B, part 1).** Income line types carry `amount: Money`
(+ `pesos` for the filters); `loadManualIncomeEntries` keeps the entry's currency;
`listForeignCheckingMovements` returns `amount` + `currency` (+ pesos for the peso views);
`workEarningInUnit`, `incomeLineAmount`, `workEarningSalaryAmount` and the income projection call
`flowInUnit`. `amount_usd` leaves the income types; `incomeLineLegs` / `incomeLineUsdLeg` go.
Parity: `/api/income`, `/api/flows/overview`, latest movements, in three units. Expected
differences if D2 / D3 are accepted here: sub-cent dollars on peso income, today's euro figure.

**F3 — deposits reconciliation (Path B, part 2).** Rows carry `amount: Money` + matcher pesos;
`fx_conversion_error` is set where `flowInUnitOrNull` returns null (the one surface that reports
instead of throwing — unchanged). `flowLegs.ts` is deleted. Parity:
`/api/flows/deposits/reconciliation`.

**F4 — expense lines (Path D).** Builders state `amount: Money` and stop computing
`amount_usd_at_expense`; `MoneyFields` loses `amount_usd` / `amount_usd_at_expense`; in-pipeline
matchers that read `amount_usd` (card dollar pairing, refunds, pieces) read `amount`. Largest
stage by files (the six producers above, `expenseLineTypes.ts`, `wireExpenseLine.ts`,
`latestCardPayments.ts`); split by producer if needed — `lineMoneyFromBuilderFields` accepts both
shapes until the last one moves. `flowMoneyAtDate.ts` is deleted. Parity: gastos, spent, lines
lists (every selector), facturación modal totals, overview, latest movements, real-estate
expenses, XLSX export.

**F5 — deposit events (Path A).** `FlowEvent` → `{occurred_on, amount: Money, recorded?}`;
producers stop pricing pesos (`foreignCashToClpAt` leaves `accountDeposits.ts` /
`equityBrokerageCapitalFlows.ts`; the flow function's asset side gives the same bid). Peso-only
readers of `amt` (`isPreTaxDepositRow`, `FlowDepositRow.amount_clp`, pension pairing, the daily
grid's peso sums) call `flowInUnit(e, day, HOME_CURRENCY)`. Fourteen consumer files, mechanical.
Expected differences (D4): a dollar event in euros, a euro event in dollars. Parity in CLP and USD
must be exact: the daily series, period returns, account bundles, dashboard rows, deposits, P/L,
export — this is the stage that can move P/L, so it also diffs
`server/scripts/dump-valuation-perf.ts`.

**F6 — close.** Delete the legacy options and dead helpers; AGENTS.md («Display units are
currencies», «Spread side», «Cash in any currency», expenses.md «An expense line's money») restated
with the one rule; `docs/any-currency-plan.md` marks its Phase A leftover («an income line's
legacy `amount_usd` leg») done. New `check:conventions` rules, no baseline:

- `amount_usd` / `amount_usd_at_expense` / `amt_usd` / `liquido_usd` / `usd_leg` as a property key
  in `server/src/flows*.ts`, `lineMoney.ts`, `expenseLineTypes.ts`, `accountDeposits.ts`,
  `depositInflowEvent.ts`, `equityBrokerageCapitalFlows.ts` (`flowsPayrollWorkEarnings.ts`
  allowlisted while `payroll_work_earnings` stays as stored, with its reason);
- `convertFlow(` / `convertFlowOrNull(` / `convertCurrency(` with a string-literal currency
  argument outside `rates.ts`, `valueConvert.ts`, tests (`HOME_CURRENCY` is fine: a peso-native
  rule says so by name; today's hits — `accountValuationTimeseries.ts`, `payrollBreakdown.ts`,
  `foreignCheckingAmountIn` — move to `flowInUnit` in their stage, `dailySeries.ts`'s UF line
  keeps its annotation);
- the `convention-ok` lines of `flowLegs.ts:31`, `lineMoney.ts:124`, `flowsCheckingInflows.ts:415`,
  `flowsCheckingGastos.ts:1237`, `flowsManualExpenses.ts:80`, `flowsExpenses.ts:449–452 / 700–701`
  are gone with their code (the rule already fails an un-annotated `unit === "usd"`).

Order: F0 → F1, then F2, F3, F4, F5 in any order (F2 before F3 keeps `flowLegs.ts` deletion in one
place), F6 last. F2 conflicts with the salary-budget branch if started before its merge.

## Divergences today = decisions for the owner

- **D1 — a foreign flow in pesos: sell rate or mid?** Deposits use the sell rate; income / expense
  lines of a foreign checking account, manual foreign expenses and dollar card payments use the
  mid. Recommended: asset side everywhere (one rule; a US salary and the dollar balance it lands in
  agree). Effect: those lines' pesos drop by half the spread (`FX_BID_ASK_SPREAD_CLP` / 2 per
  dollar, or the observed sell row). Card dollar lines are untouched (their pesos are the
  facturación's). Alternative: keep the mid for lines as a named side (`"reference"`), two rules.
- **D2 — rounding of derived dollars.** `clpToUsdAtDate` rounds each line to 5 decimals;
  `convertFlow` does not. Recommended: unrounded, round at display. Effect: sums move in the
  sixth decimal; a served per-line dollar figure can differ in its last printed digit only if a
  consumer prints more than 5 decimals (none found).
- **D3 — a flow of today in a third currency.** Paths B and D read the live mid; A and C the
  stored. Recommended: stored everywhere (the documented rule). Effect: today's income / expense
  lines in euros stop moving intraday; `X-Live-Inputs` of those responses loses `$fx:EUR_USD`.
- **D4 — third-currency views of foreign deposits.** Path A goes through pesos (sell then mid).
  Recommended: own currency converted once. Effect: EUR figures of dollar deposits and USD figures
  of euro deposits move by about half the dollar spread; P/L in EUR for dollar accounts moves with
  them. CLP and USD views of peso and dollar flows do not move.
- **D5 — a card dollar line in a third currency** derives from its facturación pesos (keeping
  `paid` / `live` / `pay_by`), not from its dollars. Recommended: keep — it is a recorded figure
  and the modal's totals depend on it; listed so it is a choice, not an accident.
- **D6 — which bid/ask row a flow reads.** Flows read `pairBidAskOnOrBefore` (the latest row,
  whatever its age when observed); values read `storedQuote` (an observed row only when dated on or
  after the day's mid row, else mid ± half spread). On days after an old observed purchase the two
  differ, so «deposit = value on its day» is not exact today. Out of scope unless the owner wants
  it; if unified, flows should take the value rule and every dollar figure of a peso flow on such
  days moves — a separate, measured change.

## Risks

- **Rounding.** Pesos are rounded at build time today (`Math.round` in producers) and the
  generic path converts unrounded; peso matchers compare within 0,5. Keep the matcher pesos
  rounded where they are compared; round display amounts once with `roundToCurrency`. Parity diffs
  catch a moved coin; sums of unrounded vs rounded legs are the likely source.
- **Missing rate.** Three behaviours: throw (`flowEventInUnit`, `convertFlow`, gastos), null
  (`flowLegsInUnit`, `lineValueIn`), flag (`fx_conversion_error`). Lazy thunks in `FlowLegs.usd`
  mean a peso line on a day with no dollar rate is fine in pesos today; eager producers
  (`loadManualIncomeEntries`, `listForeignCheckingMovements`) throw in every unit. The target
  converts only for the requested unit, so a missing dollar rate no longer breaks a peso or euro
  payload — a behaviour change in the lenient direction; `fxCoverage.ts` already reports the gap.
- **Caches.** Unit-keyed payload families (`flows.overview|`, the page bundles) are unaffected in
  key shape. `flows.overview.inputs|` and the expense-lines aggregation hold unit-independent
  lines: after F4 they must hold no per-unit figure but recorded ones (a `WeakMap` memo per line,
  as `derived` in `lineMoney.ts`, stays valid because lines are immutable per cache entry). The
  flow-rate memo (`flow_buy_rate|…` in the history tier) gains the side in its key.
- **Live rate.** After D3 the only live input a flows payload reads is the unpaid facturación's
  `live` rate (declared input, unchanged) and values on the same response. Check with
  `noteLiveFxRead` stacks that F2 / F4 removed the reads rather than moved them.
- **Client.** No field renamed on the wire. Figures that change by decision (D1–D4) need no
  `API_VERSION` bump. `GET /api/income` and reconciliation `amount: null` stays possible only on
  the reconciliation; income rows become non-null (a missing rate throws) — the client's null
  branches for income can go in the same stage.
- **Demo and tests.** `generate-demo-data.ts` writes no legs (it writes movements); the test
  person's rates include observed bid/ask rows — check F0's fixture covers D6's case so the stages
  do not silently depend on it.
- **Other branches.** Any open worktree that adds a `FlowLegs` producer (the salary-budget
  projection) is migrated in F2; after F3 a stale branch fails to compile, which is the intent.
