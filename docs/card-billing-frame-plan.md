# A card's billing frame is the card's own currency

Status: built, 2026-11-30 (waves 0–5; see «As built» at the end). The sections before it are the
plan as decided, kept as the record. Follows `docs/any-currency-plan.md` (whose «Remaining
work» left the card billing frame in pesos by design) and `docs/holdings-cards-plan.md`.
Superseded shapes — `facturado_foreign`, `CcOwedByCurrency.frame` + `foreign`, plans in the frame
currency, one mixed open bucket — were replaced by streams: `docs/card-statement-streams-plan.md`.

## Decision

Pesos are the billing frame of the Chilean cards only because their issuers declare pesos as their
primary currency. Nothing may assume it. Every card's facturaciones, cuotas, cupo, schedule, month
detail, history, lane and upcoming payments are totalled in **the card's frame currency** = its
issuer's `statement_currencies.primary` (`server/src/ccIssuers.ts`); the issuer's `secondary`
currencies are the card's foreign sides, by the rules the dollar side of a Chilean card follows
today. A dollar-only or euro-only card reads in its own currency with no peso side.

Two things stay apart everywhere:

- **The frame currency belongs to the card.** It comes from the card's data and never changes with
  anything the viewer selects. A figure in the frame is the same in every display unit.
- **The display unit belongs to the viewer.** It decides what sums across cards are expressed in
  and what converted figure is shown beside a native one. It never changes a card's figures.

## Today

Storage and value are per currency already: statement lines (`amount` + `currency`), the owed walk
and its anchors (`cc_owed_anchors`), `cc_billing_month_metrics`, `credit_card_cupos`, a card's value
in a unit (`cardValueInUnit.ts`). Statement closing is primary-driven already
(`cards/facturacion.ts`, `ccBillingStatementSlots.ts`, the open bucket in `ccWebPasteParse.ts`).

The billing frame is not:

- `CARD_BILLING_CURRENCY = HOME_CURRENCY` (`server/src/cards/cardCurrencies.ts:43`) is only a label
  stamped on payloads (`creditCardInstallments.ts:256,302,332`, `creditCardGroupLedger.ts:352,396`,
  `accountDetailBundle.ts:211`, `ccGroupLanes.ts:299`). The arithmetic never reads it: it asks
  `isHomeCurrency` / `HOME_CURRENCY` / the `clp` key directly, in about 60 places.
- A USD-only card today (traced for `lonestar`): its statement is «foreign», so the facturación row
  has `facturado` null and its dollars in `facturado_foreign` with `billing_amount` in pesos;
  `facturado_total`, the month detail, the historial and the cuota payload are pesos; its cupo reads
  null (`creditCardInstallments.ts:100` asks for the peso cupo); `ccOwedByCurrency` gives a `clp`
  block of zeros and `foreign.usd`; the lane keeps the billing side even at zero, hence
  «$0 + US$2.797,09» (`ccGroupLanes.ts:106`, `CreditCardGroupLanes.tsx:14-40`).
- Groups sum raw frame numbers with no conversion and no `unit` parameter (lanes, group ledger);
  the lanes throw when the billing currency is not pesos or when two billing cards differ
  (`ccGroupLanes.ts:96,101,296`), and the glance throws on a non-peso frame (`ccGlance.ts:145`).

### Inventory

Classes: **A** already agnostic · **N** peso by name only · **L** peso by logic · **S** peso in
storage.

| Area | Files | Class | What assumes pesos |
|---|---|---|---|
| Debt-frame conversion | `ccExpenseAmountClp.ts` | L | `debtFrameClpPerUnit` returns 1 for the home currency and converts everything else into `HOME_CURRENCY` at the stored mid; `cardLineAmountClpWith`; whole-peso `Math.round` |
| Statement lines, legacy view | `cards/lineAmountSql.ts` (since removed: card code reads a line's `amount` + `currency`), `cards/purchases.ts:733-849` | L | `lineAmountClpSql` (dollar line = 0, other = NULL), `s.currency='clp'` statement and payment queries, `l.currency <> 'clp'` |
| Post-close stream, balances | `ccBillingBalances.ts` | L | `normalizedPostCloseLines` (`clp` per entry; header-only payments read `currency='clp'` statements), `statementFrameEntryClp`, `openMonthForeignFacturado` (skips home lines), `openFacturacionCredits` (`{clp:0, usd:0}`), `facturadoFromStatement` (home vs foreign branch), `CcOwedNative` (`clp` key always present) |
| Stored month snapshot | `ccBillingBalances.ts:823-873`, `ccBillingMonthBalancesRecompute.ts:39-46,81` | L | `cupo_utilizado` / `saldo_total` always written under `'clp'`; accessors `facturado_clp`, `saldo_total_clp`, `cupo_utilizado_clp` |
| Facturaciones, month detail | `ccBillingViews.ts` | L | `slotFacturado`, `facturadoTotalClpForStatementSlot`, `applyFacturacionForeignRates` (`billing_amount = amount × clp_per_unit`), `openFacturacionRow` (`facturado = total − foreignClp`), `provisionalFacturado`, `paymentAbonosClpForBillingMonth`, `nextCycleOneShotNetClp`, the detail builder; the open-month clamp at `:447` clamps a sum that already mixes currencies |
| Statement-frame split | `ccBillingViews.ts:705-750` | L | Varies every non-home currency at 900/1000/1100; pesos are the residual (`owed.clp = Math.round(…)`) |
| Cupo | `ccCupoFrame` (`ccBillingViews.ts:277`), `creditCardInstallments.ts:100` | N / L | The frame's arithmetic is by name only; the configured cupo is looked up by `isHomeCurrency` |
| Bank cupo check | `ccBankCupoCheck.ts`, `ccOwedByCurrency.ts` | L | `CcOwedByCurrency` has a fixed `clp` block (facturado, plan remainder, lines) beside `foreign`; `foreign` is seeded with `usd` |
| Plan ledger and schedule | `ccInstallmentLedgerDb.ts`, `ccInstallmentInterest.ts`, `ccCuotaRetirement.ts`, `ccInstallmentDebtDaily.ts`, `ccInstallmentManual.ts`, the feed and prepayment writers | S | `cc_installment_purchases.total_amount_clp`, `cc_installment_payments.amount_clp`, `cc_plan_prepayments.amount_clp`, `cc_feed_installment_plans.stamp_tax_clp`, no currency column; retirement reads `currency='clp'` payments |
| Owed walk, anchors | `ccOwedWalk.ts`, `ccCreditCardValuations.ts` | L | The anchor writer always writes a `clp` row; `ccOwedNativeValueClp`; anchor order `clp, usd, …`; fallback `{clp, usd: 0}` |
| Card `valuations` rows | `ccCreditCardValuations.ts:87`, `linkedCreditCards.ts:162,187`, `ccOwedWalk.ts:109,292` | S (kept) | One CLP row per anchor date: the card's VALUE in pesos at that date's rate, a cache for group charts and the mark triggers. Not a billing figure |
| Foreign rate of a facturación | `ccFacturacionForeignRate.ts` | L | `cardForeignCurrencies` = card currencies − `HOME_CURRENCY`; `clp_per_unit`; `ForeignDebtPayment.clp`; divisas payments = `movements.currency='clp'` with a counter leg |
| Financing cost, fx P/L | `ccFinancingCostDaily.ts`, `ccOwedWalk.ts:191-312` | A / L | Built per display unit already; the charges map and plan interest start as pesos; a real-rate payment is `p.clp` |
| Glance | `ccGlance.ts` | L | Throws on a non-peso frame; main side = `owed.clp.total`; `remainderByMonth[].amount_clp`, `nextCycleOneShotNetClp` |
| «Próximos pagos» (cards) | `dashboardCcUpcomingPayments.ts`, `upcomingPayments.ts:657-763` | L | `amount_clp`, `billed_clp`, `total_clp`; `liveRate` is pesos per unit; payment evidence filtered to pesos; `owed` per currency is agnostic |
| Lanes | `ccGroupLanes.ts` | L | The three throws; raw sums; no `unit` |
| Group ledger | `creditCardGroupLedger.ts`, `creditCardChartSeries.ts` | L | Raw sums of members (`mergeFacturacionRow`, `mergeBillingDetail`, `mergeTotals`, `mergeCupo`, `sumBars`); no frame check, no `unit` |
| Historial lines and daily block | `ccInstallmentDebtDaily.ts`, `ccDailyHistorialBlock.ts` | L | Built in pesos (`accountMarkClpAtYmd`), converted to the series unit per day |
| Liabilities glance | `liabilitiesGlance.ts` | A | Takes `unit`; converts each owed currency on its own |
| Expense lines' card amounts | `flowsExpenses.ts`, `lineMoney.ts`, `ccExpenseLineBuckets.ts` | L | `amount_clp`, `installment_total_clp`, `value_clp` («pesos as the facturado counts them») |
| Facturado financing, card-to-card | `ccFacturadoFinancingAuto.ts`, `ccFacturadoFinancingProjectionLines.ts`, `cardToCardPayments.ts`, `cc_facturado_payment_charges.amount_clp` | L / S | «closed CLP facturado», peso purchases, `currency='clp'`; a dollar part throws |
| Facturación proxy | `ccInvestmentProxy.ts` | L | The proxy fund's price series is pesos |
| Import and reconcile | `ccStatementImportReconcile.ts:139-988`, `ccStatementsImport.ts:81`, `cards/statementLinePlan.ts:417,626`, `ccBillingCloses.ts:143` | L | `reconcileCurrencyFromRows` (first non-home, else pesos); the peso section rules keyed on `currency === "clp"` |
| `requireCardCurrency` | `cards/cardCurrencies.ts:15` | L | Lets pesos and dollars through for every card, whatever its issuer declares |
| Santander feed, JSON, receipts, paste | `cardUnbilledMovementsApply.ts`, `cardStatementApply.ts`, `contracts/src/kinds/cardUnbilledMovements.ts:92`, `ingest/src/**` | native | A peso and a dollar side by source; stays annotated |
| Contracts | `contracts/src/dto/creditCard.ts`, `dto/flows.ts:410,438,804`, `requests/creditCard.ts:7` | N | `billing_currency` is typed and documented already; `Money` «home currency» on the upcoming row; `installment_total_clp`, `value_clp`, `FinancingCandidateDto.amount_clp`, `ccPurchasePatchSchema.total_amount_clp` |
| Client, card page | `formatNative.ts:25` and its 9 callers (`CcInstallmentHistoryChart`, `CreditCardFacturacionModalSections`, `CreditCardExpenseLinesTable`, `CreditCardFacturadoFinancingManager`, `CreditCardFacturacionesTable`, `CreditCardDetallePorMesTable`, `CreditCardCuotaProgress`, `CreditCardActivePurchases`, `CreditCardSections`) | L | `formatCardBillingPesos` ignores the payload's `billing_currency`; «US$ X ($Y)» cell; chart labels «Facturado CLP» |
| Client, already on `billing_currency` | `CreditCardGlance.tsx`, `CreditCardGroupLanes.tsx`, `CcUpcomingPaymentsList.tsx`, `UpcomingPaymentsPanel.tsx` | A | |
| Client, other | `CreditCardLedgerSurfaces.tsx:80` (daily historial fetched with unit `"clp"`), `CreditCardConfigSection.tsx:44` (cupo form: a peso and a dollar input), three placeholders | L | |
| Demo | `demoData/generate.ts:219-227` | L | Writes a peso and a dollar cupo for every card, Lonestar included |

## Design

### What «frame currency» means

`cardBillingCurrency(accountId)` (`cards/cardCurrencies.ts`, replacing the constant) = the issuer's
primary. A card's currencies = primary + secondaries. A **foreign side** of a card is any currency
but its frame: a declared secondary, or a currency a line is in.

- **Frame amounts are never converted.** A line, statement, payment, plan or cupo in the frame
  currency counts as it is, rounded to the frame's coin (`roundToCurrency`, which for pesos is the
  `Math.round` of today).
- **A foreign side converts into the frame by today's rules, with the frame in place of pesos:**
  in the statement frame, the stored mid of the pair on the facturación's pay-by − 1
  (`balanceUsdFxDateIso`, through `rates.ts`: direct pair, else via USD, else via CLP); what a
  facturación shows it cost, the paid rate where a payment states it, today's mid while unpaid, the
  pay-by − 1 mid once past due with none on file; the value on a date, each sub-balance at that
  date's rate, debt side while owed and asset side while in credit.
- **The statement-frame split** (`ccStatementOwedByCurrencyByMonth`) varies every currency but the
  frame and leaves the frame as the residual. The stand-in rates stay 900 / 1000 / 1100 frame units
  per foreign unit: a two-decimal amount times any of them is exact in every frame, so the affine
  check keeps holding.
- **A payment's real cost is what left, in the currency it left in**
  (`ForeignDebtPayment.paid = {amount, currency}` instead of `.clp`). For a frame card it becomes a
  paid rate only when that currency is the frame; otherwise the day's rate applies (see decision 6).
- **Plans are contracts in the frame currency.** Until wave 4 the plan tables hold pesos only, so a
  plan on a card whose frame is not pesos throws at write and at read.
- **The card's `valuations` rows stay one peso row per anchor date.** They are the card's value at
  that date's rate, a cache the group charts and mark triggers read; the frame does not touch them.
  `cc_owed_anchors` writes the frame currency's row always (today: the peso row always).

### Native figures and display-unit figures, surface by surface

| Surface | Native (card frame; same in every unit) | Display unit (changes with the picker) |
|---|---|---|
| Card page: glance, cupo, facturaciones, month detail, cuotas por facturación, active purchases, historial chart (month and day), facturación modal totals | Everything. Foreign sides show their own amount with the frame figure beside it («€40,00 (US$43,12)») | Only the account header and the valuation / performance blocks, as on any account page |
| Lane of one card (group page, Liabilities) | Owed per side, the frame total, cupo bar, last bill, next payment, cuota segments | The owed cell's main figure, when the unit is not the frame: `owed_in_unit` on top, what the card owes in its own currencies under it (user decision 2026-11-30) |
| Lanes total row | — | Total owed, cuotas ahead, next payment; cupo only when every card has one |
| Group «Upcoming payments» by month | Each card's part in its frame | The month total |
| Home «Próximos pagos» | Each row's amount and «de X» billed, in the card's frame (other sources keep their own currency) | The month total; the row's hover hint, as today |
| Group ledger: merged facturaciones, month detail, cuotas, historial | — (a member's own page is where its native figures are) | Every figure |
| Liabilities glance | — | Every figure (already so) |
| Expense lines | A line's `amount` in its own currency | `converted`, as today; the facturación modal total is the frame's |
| Pasivos value, charts, P/L | — | Unchanged: already per sub-balance in the unit |

Rates for the display-unit figures: **owed today** = each sub-balance into the unit at today's rate,
debt side (asset side in credit), the card's value as its page header states it; **payments ahead,
cuotas ahead, cupo** = today's mid, as «Próximos pagos» converts today; **a dated figure of the
past** (a closed facturación's total, a historial bar) = the stored mid on its close date; the
historial lines = each card's value walk in the unit on that date, so a group's line equals Pasivos.
A group in which the unit is every member's frame converts nothing.

The lanes' shared date axis carries dates only and is unaffected. A lane's owed cell lists the
frame side first and other sides only when non-zero, so a dollar-only card reads «US$2.797,09».

### Decisions (recommendation first; the ones marked **yours** need the user's word)

1. **Where the frame is declared — yours.** Recommended: the issuer row, read through
   `cardBillingCurrency`; no per-card column. A card never changes its frame: an issuer is the
   card's identity (`credit_card_master|<issuer>|<last4>`), and a product billed in another
   currency is another issuer row and another master. Alternative: a
   `credit_card_account_config.billing_currency` column, needed only if one issuer ever sells cards
   with different primaries; it can be added later without touching the readers.
2. **Group pages follow the display unit — yours.** Recommended as in the table: totals and merged
   rows in the unit, each lane native with the unit's value under it. Consequence for the user's
   own cards: with the unit CLP nothing moves; with the unit USD or EUR the credit-card group page,
   the Liabilities lanes' total row and the «Próximos pagos» month totals stop reading pesos and
   read the unit. Card pages do not move in any unit.
3. **Rates for group figures — yours.** Recommended as stated above (value at today's side rate,
   payments at today's mid, past figures at their close date's mid). Alternative for past
   facturaciones: the rate each was actually paid at, which needs a paid rate into every unit and
   is not worth it.
4. **A card accepts only the currencies its issuer declares — yours.** Recommended: yes
   (`requireCardCurrency` drops the «pesos and dollars for every card» pass). The Chilean issuers
   declare both, so nothing changes for them; a peso line on Lonestar or a dollar line on Euronova
   becomes `unsupported_currency`.
5. **Peso-named storage and keys.** Recommended: the plan tables get `amount` + `currency`
   (wave 4; the currency is the card's frame, asserted at write); DTO keys drop the suffix or
   become `Money` (`installment_total`, `billing_value`, the financing candidate's amount, the
   upcoming row's figures); server identifiers lose `Clp` as their files are touched;
   `formatCardBillingPesos` is deleted for `formatMoney` with the payload's `billing_currency`.
   `cc_billing_facturado_placeholders` (no writer) is dropped.
6. **Paid rate inside a non-peso frame.** Recommended: a paid rate exists when the payment left in
   the frame currency (a cross-currency `pago_tarjeta` from a frame-currency account, a traspaso's
   frame leg). A payment from a cash account in the foreign side's own currency uses the day's rate
   on a non-peso frame: its traced cost (`foreignCashCostLots.ts`) is the peso cost of tax lots,
   kept for peso frames only. No real card is affected.
7. **Financing links, card-to-card payments, the facturación proxy — yours.** Recommended: the
   facturado matcher and card-to-card transfers work between cards of the same frame currency
   (today's rule with «pesos» read as «the paid card's frame»); a cross-currency one stays refused.
   The proxy stays a peso-fund comparison and is served only for cards whose frame is the fund's
   currency (a card without a proxy reads «—», as now).
8. **Proof cases.** Lonestar (USD only) on the demo; Euronova (EUR only) in tests; one more
   fictional issuer for tests, `atlantic` (`primary: "usd"`, `secondary: ["eur"]`,
   `installments: true`), to prove a foreign side and a cuota plan inside a non-peso frame.
9. **What must not move.** For every peso-primary card: every card-page payload in every unit, the
   facturación modal lines, expense lines, gastos, flows overview, latest movements, the bank cupo
   report, the payment-mirror dry run, `verify-cc-billed-cuotas`, `verify-cc-financing-identity`,
   and row for row `cc_owed_anchors`, `cc_billing_month_metrics`, the card `valuations`. Group,
   lanes, Liabilities and home payloads byte-identical with the unit CLP (renamed keys mapped back).

## Waves

Each wave leaves main shippable. Parity runs on a copy of the home server's database (never the
live file: a script importing `db.ts` migrates what it opens).

### Wave 0 — harness and fixtures (no behaviour change)

- `server/scripts/capture-card-payloads.ts --db=<copy> --out=<dir>`: per card master the detail
  bundle, installments payload, billing-detail cache rows, glance, daily series and expense lines
  per facturación; per credit-card group the ledger, lanes and daily block; the Liabilities glance,
  the page bundle's `upcoming_payments`, gastos, flows overview, latest movements; each in CLP, USD
  and EUR; plus dumps of `cc_owed_anchors`, `cc_billing_month_metrics` and the card `valuations`.
  A diff mode maps renamed keys.
- `atlantic` in `CC_ISSUERS`; `server/src/test/tempCardMaster.ts` takes any issuer slug.
- Baseline captured from the database copy and from a generated demo database.

### Wave 1 — group surfaces in the display unit

All frames are still pesos, so this is «convert each member from its frame into the unit».

- Server: `ccGroupLanes.ts` (`?unit=`; each lane native plus `owed_in_unit`; total row, upcoming
  months in the unit; the one-currency throws removed; members read their own `billing_currency`),
  `creditCardGroupLedger.ts` and `creditCardChartSeries.ts` (convert each member's rows, bars and
  lines before merging; `?unit=`), `ccDailyHistorialBlock.ts` (group block per member),
  `liabilitiesGlance.ts` (reads the lanes in the unit), `upcomingPayments.ts` (month totals in the
  unit), `routes/accounts.ts`, cache keys by unit, the warmers' unit loop.
- Contracts: `CcGroupLanesResponse` and the group ledger gain `unit`; lane `owed_in_unit`.
- Client: `queries/hooks.ts` and keys pass the unit; `CreditCardGroupLanes.tsx`,
  `CcUpcomingPaymentsList.tsx`, `CreditCardGroupSection.tsx`, `CreditCardLedgerSurfaces.tsx`,
  `LiabilitiesPage.tsx`, `UpcomingPaymentsPanel.tsx`; desktop and phone renderings together.
- Tests: `ccGroupLanes.test.ts`, `creditCardGroupLedger.test.ts`, `liabilitiesGlance.test.ts`,
  `upcomingPayments.test.ts`, `ccGroupTotalMatchesCardsInvariant.test.ts` gain a USD-unit case
  (total = Σ members converted); the mixed-frame case is written here against two lane inputs.
- Parity: unit CLP byte-identical. In parallel: the client half of wave 2.

### Wave 2 — thread the frame through the core (frame still resolves to pesos)

`cardBillingCurrency` exists and returns the issuer's primary only behind one switch that still
answers pesos; every site below takes the frame instead of asking `isHomeCurrency`. Byte-identical
for every card, Lonestar's wrong figures included.

- 2a (one owner, first): `ccExpenseAmountClp.ts` → frame conversion (`debtFrameAmount`,
  `debtFramePerUnit`, `cardLineFrameAmount`), `cards/lineAmountSql.ts` (since removed) readers that mean «the
  frame's lines», `ccBillingBalances.ts`, `ccBillingViews.ts` (including the split and the
  open-month clamp, applied per currency), `ccBillingMonthBalancesRecompute.ts`,
  `ccOwedByCurrency.ts` (`frame` block + `foreign`), `ccOwedWalk.ts` and
  `ccCreditCardValuations.ts` (`CcOwedNative` keyed frame-first), `ccBankCupoCheck.ts`,
  `creditCardInstallments.ts:100`.
- Then in parallel, disjoint files:
  - 2b `ccFacturacionForeignRate.ts`, `ccForeignStatementBilled.ts`, `dashboardCcUpcomingPayments.ts`,
    `upcomingPayments.ts` (card rows), `ccGlance.ts`, `ccFinancingCostDaily.ts`.
  - 2c `ccInstallmentDebtDaily.ts`, `ccDailyHistorialBlock.ts` (card block in the frame),
    `creditCardChartSeries.ts`, `creditCardInstallments.ts`, `accountDetailBundle.ts`,
    `ccBillingDetailCache.ts`.
  - 2d `flowsExpenses.ts`, `lineMoney.ts`, `ccFacturadoFinancing*.ts`, `cardToCardPayments.ts`,
    `ccInvestmentProxy.ts`, DTO key renames in `dto/flows.ts`.
  - 2e client: delete `formatCardBillingPesos`; its 9 callers format with the payload's
    `billing_currency`; chart labels («Billed», «Billed (cuotas)», «Billed in other currencies»);
    the foreign cell; `CreditCardConfigSection.tsx` lists a cupo per issuer currency; the card
    page's daily historial is the card block (no unit sent); placeholders.
- Plans on a non-peso frame throw (`ccInstallmentLedgerDb.ts`, `ccInstallmentManual.ts`).
- Parity after each sub-wave: everything in decision 9.

### Wave 3 — flip, and the proof cases

- `cardBillingCurrency` answers the issuer's primary; `CARD_BILLING_CURRENCY` is deleted;
  `requireCardCurrency` per decision 4.
- `demoData/generate.ts`: a cupo per issuer currency only. Regenerate; `demoData/invariants.ts`
  `checkUsCard` gains the frame checks (facturado, cupo, lane and upcoming payment in dollars, no
  peso side anywhere in the card's payloads).
- `server/scripts/restamp-cc-owed-anchors.ts` covers a card whose frame is not pesos (drops the
  empty peso anchor rows, rebuilds its metrics). No real card qualifies; the Vitest and demo
  databases are regenerated.
- Tests rewritten to the frame: `ccAnyCurrencyCardPaths.test.ts`, `ccLonestarUsdCard.test.ts`,
  `ccEuroCardFacturacion.test.ts`, `ccEuroCardImport.test.ts`, `ccEuroCardOwed.test.ts`,
  `ccGlance.test.ts`, `ccCupoSnapshot.test.ts`. New, end to end through the real import: a
  dollar-only card and a euro-only card (facturación `facturado` in the frame and no foreign entry,
  month detail, cupo and bank cupo check, schedule, historial, glance, lane, «Próximos pagos»,
  expense lines, anchors with no peso row, value in CLP / USD / EUR unchanged from before the
  flip); an `atlantic` card with a euro side (split, paid rate per decision 6, fx P/L); a group of
  a peso, a dollar and a euro card in each unit.
- Parity: decision 9. The demo's and tests' non-peso cards are the only figures that move.
- The demo is released only when the user asks.

### Wave 4 — plans in any frame (storage)

- Migration (next free number; foreign keys off, `FOREIGN_KEYS_OFF_MIGRATIONS`; triggers
  reinstalled in order; baseline updated; rehearsed on a copy: row counts, `integrity_check`,
  `foreign_key_check`, trigger names and order): `cc_installment_purchases.total_amount_clp` →
  `total_amount` + `currency`; `cc_installment_payments.amount_clp` → `amount` + `currency`;
  `cc_plan_prepayments.amount_clp`, `cc_facturado_payment_charges.amount_clp`,
  `cc_feed_installment_plans.stamp_tax_clp` likewise; every currency `REFERENCES currencies(code)`,
  backfilled `clp`; `cc_billing_facturado_placeholders` dropped (and out of the baseline and
  `markInputTriggers.ts`).
- Readers and writers: `ccInstallmentLedgerDb.ts`, `ccInstallmentLedgerMerge.ts`,
  `ccInstallmentInterest.ts`, `ccCuotaRetirement.ts`, `ccInstallmentManual.ts`,
  `ccFeedCuotaPurchases.ts`, `ccPlanPrepayments*.ts`, `cards/purchases.ts`,
  `ccManualInstallmentStatementReconcile.ts`, `ccOpenWebPastePdfReconcile.ts`; the plan's currency
  must equal the card's frame or the write throws. `requests/creditCard.ts`: `total_amount`.
- Tests: an `atlantic` card with a cuota plan (schedule, cupo en cuotas, plan interest, retirement,
  a statement taking a hand-made plan over); `verify-cc-billed-cuotas` unchanged on the copy.
- Independent of wave 3's content once wave 2 has landed; run after it.

### Wave 5 — edges and documents

- `ccStatementImportReconcile.ts`: the section rules are chosen by «is this the card's primary
  statement» where they mean that, and stay keyed on the Chilean layouts where they describe a
  layout (annotated). `ccBillingCloses.ts:143` likewise.
- Decision 7's rules in `ccFacturadoFinancingAuto.ts`, `cardToCardPayments.ts`,
  `ccInvestmentProxy.ts`.
- `scripts/check-conventions.mjs`: rule 8's text no longer names «a card's billing pesos»; the
  remaining `convention-ok` lines in the card area are source-native ones (the Santander feed,
  JSON, receipts and paste; the parsed corpus's folders).
- `.claude/rules/cards.md`, `AGENTS.md` («Card storage per currency», «Display units are
  currencies», the conventions paragraph), `docs/any-currency-plan.md` «Remaining work».

## Risks

- **Wave 2a is wide** (the billing core is read by anchors, the walk, the cupo check and every
  card payload). Mitigation: no behaviour change by construction, parity after every commit, one
  owner.
- **The affine split** must keep holding once the open-month clamp applies per currency; the
  writer throws when it does not, so a mistake stops the import instead of writing a wrong anchor.
- **Rounding.** `roundToCurrency(x, "clp")` is `Math.round(x)`; frames with cents round sums that
  were whole pesos before. Peso parity catches a slip; the new cards' tests pin cents.
- **Stored derived rows of non-peso cards** (empty peso anchors, metrics under `clp`) exist only in
  generated databases; both are regenerated in wave 3.
- **Group payloads per unit** add cache entries and warm steps (three units per group). The group
  ledger is built from the members' cached bundles, so the extra work is the conversion.
- **Other sessions are redesigning the Liabilities and credit-card group pages.** Wave 1 touches
  the same client files; it should land after those merges or be coordinated with them.
- **Migration in wave 4** rebuilds tables other tables reference; with foreign keys on, a
  `DROP TABLE` would delete children. The runner's `foreign_key_check` and the rehearsal cover it.

## As built

All waves landed on 2026-11-30, on branch `claude/card-billing-frame-plan-e29cc2`.

| Wave | Commits | Delivered |
|---|---|---|
| 0 | `bd29d9cf` | `server/scripts/capture-card-payloads.ts` (`--db=<copy>`, `--out`, `--now` freezing the clock, `--diff`, `--renames`; refuses the real and test databases and an output folder inside the repo); the `atlantic` test issuer |
| 1 | `469fcbea`, `a2531a46` | `cc-lanes` and `cc-ledger` take `?unit=`: lanes native with `billing_currency` and `owed_in_unit`, total row, upcoming months and the merged ledger in the unit; the group day block per member frame; daily and monthly group bars at one rate, a missing rate throws; Liabilities glance reads the lanes' total; home «Próximos pagos» month totals in the unit (`upcoming_payments` schema 9); cache keys and warmers per unit |
| 2e (client) | `1b7e0884` | `formatCardBillingPesos` deleted; card figures print through `formatCardBilling` with the payload's `billing_currency`; chart labels «Facturado» / «Facturado (cuotas)» / «Facturado en otras monedas»; cupo form one input per issuer currency |
| 2a–2d | `e4b43602`, `b36619fb`, `e036687b`, `4bf909ff`, `bc25d5d2` | The billing core, owed map, walk, anchors (`cc_owed_anchors`: the frame row always), metrics and the bank cupo check (`CcOwedByCurrency.frame` + `foreign`; migration 395 rewrites stored verdicts' `owed.clp`) key on the frame; payments, glance, paid rate, financing cost and historial in the frame; expense lines carry `billing_value` / `installment_total` (`Money`), the facturación selector serves `facturacion_totals`; payment evidence, financing links and plan writes follow the frame |
| 3 | `5338ce88`, `d821f6ed` | `cardBillingCurrency` answers the issuer's primary; `requireCardCurrency` per decision 4; demo cupos per issuer currency; dollar-only and euro-only cards proven end to end through the import; non-peso lines keep their own money; payment names and the historial owed follow the frame |
| 4 + 5 | `41513149`, `0239adf2`, `706b37cd` | Migration 396: plan tables `amount` + `currency` (`stamp_tax` + `stamp_tax_currency`), `cc_billing_facturado_placeholders` dropped; `requirePlanCurrency` / `assertPlanRowsInFrame`; cuota splits in minor units; tolerances per currency scale (`cards/planScale.ts`); plan keys state the total in minor units (peso keys unchanged); plan lines in the plan's currency (`cards/planLineMoney.ts`); decision 7's rules; the conventions text; the glance's segment sums rounded to the frame's coin |

**Where the build departed from the plan.**

- Wave 2 threaded the frame behind one switch answering pesos, as planned (byte-identical for
  every card); wave 3 flipped the switch and rewrote the non-peso cards' tests.
- **The open-month clamp stayed one clamp** on the frame-valued sum of every currency, not one per
  currency: a per-currency clamp would change what an open month with a foreign refund reads
  (`e036687b`). The affine split still holds.
- **`owed_in_unit` is the lane's own owed sides at today's debt-side rate** (asset side for a side
  in credit), summed and rounded to the unit's coin — not the account value of the page header,
  so the lane and its total row always agree.
- **The card page's daily historial block is served in the frame** (`cc_currency`) whatever unit
  the series is asked in; a group's block is in the unit.
- Migration 395 (stored cupo verdicts) was not in the plan; 396 is wave 4's.
- `hasBillingLedger` writes anchors for every card whose frame is not pesos, plans or not: its peso
  valuation is no anchor of its per-currency walk.
- The statement reconcile's layout rules are untouched: a dollar statement reconciles by the
  international layout.

**Parity.** On a copy of the home database every captured payload and every derived table
(`cc_owed_anchors`, `cc_billing_month_metrics`, the card `valuations`, before and after the derived
writers re-ran) was identical after each wave, renamed keys mapped with `--renames`. On the
generated demo, peso cards were identical; the US card moved to dollars (its fictional facturado
and cupo now read US$) with its peso value unchanged.

**Known limits.**

- A dollar statement is reconciled by the international layout, which does not check cuota
  sections (`ccStatementImportReconcile.ts` keys its section rules on the Chilean national layout
  on purpose).
- The Santander feed, statement JSON, receipts and paste pipelines stay a peso and a dollar side by
  source.
- The open facturación row computes its frame figure as its total minus the unclamped foreign part
  (unchanged from before).
- The open-month facturado keeps one clamp on the frame-valued sum of all currencies, on purpose.

**What a later change should watch.**

- Group payloads are cached and warmed per display unit (three per group): a new group surface
  needs its unit in the cache key and the warmer's loop.
- Migrations 395 and 396 are not rollback-safe: a deploy rolled back past them leaves the rewritten
  verdicts and the renamed plan columns in place; restore the `before-deploy-<sha>` snapshot by
  hand if the old code must run.
