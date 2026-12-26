# Untangle plan: decision log (2026-11-06, merged 2026-11-07)

This is the one plan. It merges the app-wide untangle pass with
`docs/history/expense-identity-plan.md` (committed in `b00d88ca`), which this plan supersedes: the
expense plan's phases now live under F9 (stable expense identity), F10 (purchases module),
F11 (conversion keeps the line), F12 (row controls) and F20 (expense links).

Steps 1–3 of the untangle pass at HEAD `0347e461`. Nothing in the code has changed yet
apart from the expense plan's first pass (inline cuotas input and row-owned delete,
`b00d88ca`).
Steps 4 (fix) and 5 (check and repeat) come later. The user chose both extras for
step 4: **Comments** (remove comments that only restate the code) and **Tests** (remove
tests that wouldn't catch a real bug, fix the ones that fail without one). Do the extras
last, after the structural fixes, because the tests are the regression net.

Paths are relative to `server/src/` unless they start with `client/`, `ingest/`,
`server/contracts/` or `server/scripts/`. Line numbers are as of `0347e461`.

## The shape today

- **Server:** 524 files in one flat folder (`server/src/`), about 120k lines, with one
  **186-file import cycle**. `accountBucket.ts`, `fxRates.ts`, `movementTransfer.ts`,
  `ccBillingBalances.ts`, `movementBalanceCashAccounts.ts` and `aggregationCache.ts` each
  reach **309 files** transitively.
  - The main glue is `aggregationCache.ts:1,17-22`: the cache imports the modules it caches
    for (`checkingCartolaBalances`, `markSeriesStore`, `creditCardTree`,
    `portfolioGroupIndex`, and a type from `valuationTimeseries`). So every module that
    imports `historyTierMemo` pulls in the whole server.
  - The second glue is `accountBucket.ts:1-2`, which imports `portfolioGroupTree`.
- **Client:** a 9-file cycle (`navChartBuckets`, `navCardBreakdown`, `dashboardCardBreakdown`,
  `portfolioNavDashboardCards`, `groupPageShellFromNav`, `queries/hooks`,
  `useGroupInfoConsolidatedTables`, `portfolioDashboardBuckets`, `portfolioNavFromApi`).
  It is closed by a type declared in a hook file and by `hooks.ts:21` importing a placeholder
  builder.
- **Git co-change since 2026-08-01:**
  - `client/src/types/*` changed together with `server/src` in 118 of 119 commits.
  - `client/src/queries/keys.ts`, `hooks.ts` and `api.ts` changed together in 54 of 56 commits.
  - `index.ts` changed with `aggregationCache.ts` in 8 of 24 commits.
  - `GroupInfoPage` changed with `LiabilitiesGroupPage` in 38 of 50 commits.
  - `dashboardNavCardMetrics` changed with `dashboardAccounts` in 10 commits.
  - `ccBillingViews` changed with `ccBillingBalances` in 9 commits.

## Vocabulary (decided 2026-11-07)

A noun audit found the same words meaning several things (flow, deposit, contribution,
payment, purchase, split, entry, line) and the same things carrying several names. The model
below fixes the vocabulary that F9, F10 and F20 build on.

- **flow** — the base unit for money entering your net worth, moving between your accounts, or
  leaving it. It is one row with `from` and `to`, where each end is an account or an **outside
  party** (employer, merchant, family, the State, a bank, or «other / unknown»; one table that
  absorbs the vendor catalog, transfer counterparties, payslip employers and receipt payees).
  It carries the amount and currency on each side, units on each side (a stock buy, an AFP fund
  switch), and the bank's posting day on each side. There is no separate leg table. A flow may
  have **parts** (see F20).
- **kind** — what happened: salary, purchase, refund, card payment, transfer, pension
  cotización, state bonus, dividend, interest, fee, mortgage cuota, tax refund, return of
  capital, airdrop, opening balance, … Each kind belongs to one **class**: capital, return, cost, spending,
  income, internal or opening balance. A plain transfer takes its class from `from`/`to`.
- **cost vs spending** — cost is only what an account charges for holding money (broker fees,
  the AFP commission, card financing charges and plan interest). Everything you pay for is
  spending, tax and health included. Pre-tax or post-tax is not a field: it follows from
  `from` (health withheld on the payslip goes from the pre-tax account; the months paid out of
  pocket go from checking, same kind and category). Today's `pre_tax` flag on payslip lines and
  the Expenses page's «Include pre-tax expenses» box become a filter on the pre-tax account.
- **event** — a fact about an instrument that changes the units or identity of everyone who
  holds it, with no value moving: split, reverse split, bonus shares, ticker change, share-class
  conversion, the exchange ratio of a share-for-share merger, the units side of a spin-off
  (which also carries the cost-basis share for tax lots). One row per instrument, however many
  accounts hold it (`equity_splits` is already that table, generalised to an `instrument_events`
  table); each holder's unit change and the tax lots are derived from it, with no per-account
  row. Anything that moves value is a flow instead: a cash buyout or delisting payout is a sale,
  a return of capital is a flow whose kind lowers cost basis, an airdrop comes from outside as
  return, a fund merging or switched by law is a transfer between the two holdings (like the
  AFP fund switch), and the cash part of a mixed merger is a flow beside its event.
- **in / out / internal** — derived from `from`/`to` relative to any account or group, never
  stored. **Deposits** of a scope are the capital flows coming in, **withdrawals** the capital
  flows going out, and **P/L = Δvalue − capital flows**. Return (interest) is P/L; cost is
  neither P/L nor capital and is shown as its own figure per account.
- **evidence** — the documents recording a flow. The flow's amount, date and merchant follow
  the most trusted one: **statement**, then **bank listing** (the feed or a paste, which are
  the same listing, one fetched and one copied; a fuller merchant beats a cut one), then
  **manual**. The user's category, note and big group never move.
- **movement** — retired as a concept; today's `movements` rows become flows.
- **contribution / aporte** — not a term any more. A pension cotización and the state bonus
  are flows with their own kinds; seen from the retirement group they are deposits.
- **payment** — only money that pays a debt (card, mortgage, upcoming). A cuota a statement
  bills is a **cuota**, a processor or shop document is a **receipt**.
- **split** — only a stock split. A user's division of a flow is its **parts**.
- **place** — today's `expense_accounts`.

How the domains map:
- **Card purchase:** a flow from the card to outside on the purchase day, at the full
  principal (owed rises, the cash bucket drops). A card payment is a flow from checking to the
  card. Cuotas are only billing (when the bank asks to be paid) and the «Por cuota» spending
  view; the interest inside a plan is a cost flow on the purchase day. A nota de crédito is a
  refund from outside to the card that points at the purchase it annuls; the pair drops out of
  spending.
- **Payroll:** the employer pays the gross into a **pre-tax account** (a new «Pre-tax» bucket
  under Efectivo, next to checking and reserves). On the pay day it pays the net to checking,
  the cotización and AFC to the pension accounts (internal transfers), and tax and health to
  outside (spending). Everything is dated on the pay day, so its balance is 0 at the
  end of each payslip day.
- **Dividends:** a flow from the stock account to its broker's cash (as today), so the stock's
  return includes its dividend and the group sees it as internal. **Interest** comes from
  outside into cash and is return.
- **Opening balances** (checking anchors, the first valuations of old accounts): kind opening
  balance, kept out of deposits and P/L.
- **Units-only moves that move value** (AFC cartola true-ups, crypto send fees, the units-only
  `cash_fee` / `savings_earnings` rows) are cost or return flows with units and no money.
  A stock split is an event, not a flow: today's per-holder `stock_split` movements go.

## Bugs found along the way (verify, then fixed by the structural fixes below)

1. **UF series keep peso closes for cash.** `groupMonthlyPerfConsolidation.ts:242-248,268-270,303-305`
   compute the close as `unit === "usd" ? … : clp`, so the CLP cash, checking and cuenta de
   ahorro closes stay in pesos inside a UF series. Their flows are converted (:201). → F5.
2. **Refund marks are deleted when the cartola replaces a daily row.**
   `checking_expense_refunds.movement_id` is `ON DELETE CASCADE` (migration 217).
   `checkingCartolaPartialReconcile.ts:175,191` carries only the income state. The row's
   big group (`checking-mv:<id>`), its pieces and any manual deposit links are lost the same
   way. → F9.
3. **Deleting a card line from the UI skips the valuation re-sync and the stamp purge.**
   `ccStatementLineDelete.ts:11-42` only recomputes balances. AGENTS.md requires both steps
   on line deletions. → F11.
4. **The mark-input triggers miss four tables that marks read:** `cc_owed_anchors`,
   `cc_header_payment_legs`, `cc_feed_billing_closes` and `credit_card_account_config`
   (`markInputChangeTriggers211.ts:56-95`). → F2.
5. **The mark-input listener does not drop the monthly families.**
   `aggregationCache.ts:394-414` leaves out `account.monthly_perf|`,
   `group.consolidated_monthly|` and `group.valuation_closing_by_date|`, which the other
   funnels drop. → F2.
6. **`totals.liabilities_usd` is always 0** (`dashboardPagePayload.ts:41,122`). The client
   rebuilds it with another formula in `client/src/queries/fetchers.ts:95-141`. → F4, F12.
7. **A CMR web paste throws.** `ccWebPasteParse.ts:252` has no `cmr` entry. → F10.
8. **Twin outflows collapse into one claim.** `flowsCheckingGastos.ts:536`
   `netWorthCapitalLedgerOutflowPairKey` keys by account|day|pesos, the rule AGENTS.md says
   was dropped on 2026-09-28. Used by the reconciliation, `budaWallet.ts:172` and
   `flowsCheckingInflows.ts:269`. → F9.
9. **Demo payslips are checked against the wrong pension cap.** `demoData/render.ts:293`
   (cap table to 2022, then 81.6) disagrees with `demoData/simulate.ts:315` (to 2026). → F15.
10. **The demo's IGC table is incomplete.** `demoData/simulate.ts:596` stops at 30.4% (no
    35%/40% brackets), so the APV regime choice is wrong above 120 UTA. → F15.
11. **The shell fallback runner has fallen behind.** `ingest/daily-run.sh` lacks about 10
    steps the TS runner gained: AFC, AFP UNO, payslips/Buk/Previred, the mortgage sheet and
    card check, transfer mails, payment receipts, utility bills and the Fintual wallet.
    `switch-schedule.sh to-launchd` would silently drop them. → F13.
12. **Six mail fetchers use a raw IMAP `SINCE`**, exposed to the DST blind-day bug that
    `email/fetch.ts:179` fixed for brokers only: `santanderDocs.ts:185`, `liderBoletas.ts:60`,
    `liderStatements.ts:73`, `fintualDocs.ts:92`, `appleMail.ts:25`, `afcCartolas.ts:69`.
    → F13.
13. **Some edits don't refresh «Últimos gastos».** Manual expense save/delete and line
    pieces skip `latestExpensesAll` (`client/src/queries/mutations.ts:683,695,708`); the
    category, note and big-group edits do invalidate it. → F12.
14. **The mortgage cuota day is 10 in some places and 11 in others.**
    `ingestRunPolicy.ts:188` (11), `mortgageUfReminder.ts:32` (11), `mortgageUfReminder.ts:259`
    (`-10`), `upcomingPayments.ts:49` (10), `demoData/simulate.ts:845` (10). → F3.
15. **Card and flows routes turn every throw into a 400.** `routes/creditCard.ts` has about
    10 such handlers and `routes/flows.ts` has 27, so integrity throws never reach the JSON
    500 middleware. → F1.
16. **Every non-GET `/api` request empties the response caches and triggers a full warm**,
    including the ingest heartbeat (once a minute), deploy-agent polls, run reports and
    mark-read (`index.ts:101-120`). → F2.
17. **Converting a one-shot card line to cuotas deletes the line.**
    `convertStatementLineToInstallmentPurchase` deletes the statement line and creates a
    manual plan; removing a wrongly converted plan (`deleteManualCcInstallmentPurchase`)
    restores nothing, so the expense vanishes from the ledger and from gastos. A wrong count
    is editable (`PATCH /cc-purchases/:id`), a wrong conversion is not reversible. → F11.

## Fixes, each above the problems it solves

### F1 — Domain folders and one dependency direction

Lay `server/src` out by domain, with a declared direction: `core` (db, dates, formats,
rates, config) → `model` (account profiles, the nav tree) → domains (`cards`, `flows`,
`valuation`, `pensions`, `brokers`, `tax`, `payroll`, `realEstate`, `market`, `ingest`)
→ `views` (payload builders) → `http`. Every fix below moves its code into place. Add a
dependency check, the depcruise-style script used here, to `check:conventions`.

- The flat 524-file folder hides which files make up a feature.
- The 186-file cycle and the 309-file reach of core modules.
- The cache imports domain modules (`aggregationCache.ts:1,17-22`); `accountBucket.ts:1`
  imports the tree.
- `liveMarketQuotesSchedulerPolicy.ts:11` is a "pure" policy file that imports the sync module.
- The migration hooks in `db.ts:8-20` import live domain code (vendor matching), so
  migration 252 depends on the current code version. Freeze hook logic inside the hook.
- `usageDb.ts:6-7` imports `demoMode.ts`, which pulls in the demo generator; use the leaf
  `demoModeFlag.ts`.
- `ccYearMonth.ts:12` `addCalendarMonths` is a generic helper used by 24 non-card files.
- `ccExpenseCategories.ts` (1352 lines) is the general expense-category module, imported
  by 37 files, and it imports the installment ledger.
- `f22Draft.ts` (650 lines) exports `igcTax`, which `payslipChecks.ts:21` and
  `demoData/simulate.ts:7` import.
- `foreignShareTaxGains.ts:55` `monthBeforeYmd` is imported by five tax modules.
- `globalSyncAll.ts:89,104,115` and `globalSyncStale.ts:57` import runtime code from
  `server/scripts/`.
- Card and flows routes catch everything and answer 400 (bug 15). Only validated input
  should map to 400.
- The cycle `ccBillingBalances` ↔ `ccBillingViews` ↔ `ccOpenWebPastePdfReconcile`.
- `ccBillingBalances.ts` mixes the evidence stream, fx-date rules, open credits, the header
  facturado, the snapshot writer and a config writer (`:928`).

### F2 — Declared cache dependencies; the trigger log is the only write signal

Each cache family registers once: its key builder, the tables it reads, its account scope,
its live inputs, and whether an API write drops it. Invalidation walks that registry. The
mark-input log, applied after every write transaction, replaces hand calls.
`getAggregationCached` owns promise eviction, the in-transaction check and the
serialization mark. Trigger specs are frozen per migration, and each spec carries its own
reach-back and dependency rules.

- About 20 prefix strings are spelled again in about 15 files, for example
  `deptoLedgerFromMovements.ts:84`, `flowsOverview.ts:857`, `dailyReferenceLines.ts:60`
  and the `cc.billing_detail|` satellites (`ccBillingBalances.ts:296`,
  `ccCuotaRetirement.ts:66`, `ccInstallmentInterest.ts:49`, `ccOwedWalk.ts:181`).
- The all-time-high memo borrows the `daily.overview|` name to share its lifetime
  (`netWorthAllTimeHigh.ts:119`).
- There are three hand-listed funnels (`aggregationCache.ts:394-414,423-446,595-616`), and
  they have drifted (bug 5). `invalidateCcBillingDetail` is in fact the universal write funnel.
- A fourth funnel lives in the HTTP entry point (`index.ts:101-120`) and drops on machine
  traffic (bug 16).
- Writers invalidate by hand: `invalidateAggregationForAccountDate` (34 calls in 17 files),
  `clearCheckingBalanceCache` (27 calls in 12 files), and the market writers' own
  `invalidateMarketDataAggregations` calls (`globalSyncAll.ts:454,588,1387,1404`,
  `watchlist.ts:330`, `equitySplitsSync.ts:27`, `routes/market.ts:155`).
- Card tables are written without invalidation and rely on the caller:
  `ccBillingCloses.ts:134`, `ccFacturadoFinancingLinksDb`, `ccPlantedPayments`,
  `santanderBankCupo`, `ccStatementJsonSource`.
- Missing trigger tables (bug 4). The global sync state JSON is a valuation input that no
  trigger covers, hence `fintualValuationStateFingerprint` (`globalSyncAll.ts:1394-1405`).
- `flowsMortgageCarrying.ts:110-116` uses the cache as a fingerprint store.
- Each schema change replays today's spec list through old hooks with version filters
  (`markInputChangeTriggers211.ts:300-365`, `db.ts:240-260`). `SOURCE_RULES`
  (`markInputChanges.ts:69-82`) is a second table-keyed list that silently falls back to `{}`.
- `markInputChanges.ts:112` special-cases `{property, mortgage}` at the infra layer.
- The change log is pruned only when the warmer starts (`markInputChanges.ts:206`), so it
  grows without bound when `CACHE_WARM_ENABLED=0`.
- Promise-cache-and-evict is written three times (`dashboardPageBundle.ts:44`,
  `dashboardAccounts.ts:578`, `accountDetailBundle.ts:66`); one rejection discards every page.
- Unrelated responses share the bundle prefix just to inherit its lifetime
  (`aggregationCache.ts:280-340`, `sidebarNavChartBuckets.ts:64`, `dashboardAccounts.ts:260`).
- Each caller enforces "never cache inside a transaction" (`dashboardAccounts.ts:259`,
  `accountDetailBundle.ts:64`, `aggregationCache.ts:153,195,316`).
- Ad hoc caches outside the system: the checking 30 s TTL memo
  (`checkingCartolaBalances.ts:19-31`), group colours (`chartColorRgb.ts:83,183-188`, never
  cleared on balance change), `liabilitiesValuation.ts:22-51`, and
  `assetGroupTree.ts:125-180,244`.
- Hardcoded `["clp","usd","uf"]` (`aggregationCache.ts:523,531,681`) and nav slugs
  (`:500,667-672`).
- Serialization marking is opt-in per caller (`groupDailySeriesResponse.ts:43,210`,
  `creditCardGroupLedger.ts:344`, `creditCardInstallments.ts:313`).
- Six single-slot listeners are wired as import side effects (`dbStateMemo.ts:20`,
  `markInputChanges.ts:39,56`, `aggregationCache.ts:113`, `jobQueueSignal.ts:8`,
  `demoMarketActivity.ts:38`); the rate-independence resolver too
  (`accountMarkDailyCache.ts:59-67`).
- Three detectors of external writes: the warmer's `data_version` poll, the per-lookup
  check, and the mark-input log.
- Dimming changes are noticed only from the live-quotes tick (`syncDimmingWatch.ts:15`),
  and invalidate+publish is paired by hand (`liveMarketQuotesSync.ts:276-285`).
- Dead: deletes of families nothing builds (`account.month_close|`,
  `dashboard.portfolio_totals|`), `setAggregationCached`, and stale comments
  (`aggregationCache.ts:366-376`, `accountMarkDailyCache.ts:25`).

### F3 — One account profile, resolved once

Each account resolves once, memoized and invalidated by F2, to a profile: kind, holding
(currency or instrument), side (asset/debt), price source, quantity function, flow source,
book carry, whether today is valued differently, perf builder, and its **roles**
(checking member, broker cash per currency, the loan of property P with lender pattern
and cuota day, Buda wallet, Fintual goal with its series and public serie). Every value
stack, kind dispatch and role lookup reads the profile.

- There are five value ladders with different orders:
  - `accountMarkClpAtYmd.ts:110-250`
  - `accountTodayValue.ts:86-185`, with AFC ledger-first and AFP stored-first
  - `accountPosition.ts:217-350`
  - `valuationTimeseries.ts:402-429,832-854,1046-1100`
  - `liabilitiesValuation.ts:68-95` and `liabilityTree.ts:225-245`
- `isMarkValued` is written twice with different lists (`valuationTimeseries.ts:846-851`
  vs `:1080-1088`), and there is yet another list in `patchAccountLiveLastPoint` (`:801-808`).
- The kind → valuation rules are encoded three times (`holdings.ts:57-83`,
  `cuotaLedgerAccounts.ts:31-35`, `accountMarkClpAtYmd.ts:117-148`).
- Property and mortgage are said to hold UF (`holdings.ts:50-55`) but are valued in CLP
  (`accountValue.ts:57-65`, `accountMarkClpAtYmd.ts:189`).
- The liability check is copied: `holdings.ts:108`, `accountBucket.ts:51`,
  `valuationTimeseries.ts:179`, inline at `accountMarkClpAtYmd.ts:234`,
  `accountTodayValue.ts:166,179` and `dashboardAccounts.ts:371,414`.
- "No flow carry on liabilities" is enforced at three call sites instead of in
  `storedMarkFlowCarry.ts:15`.
- Four encodings of which coin (`accountPosition.ts:243,419`, `holdings.ts:60`,
  `cryptoValuation.ts:24-35,177`), and three crypto-account tests
  (`foreignShareTaxGains.ts:100`, `budaWallet.ts:44-47`, `cryptoValuation.ts:43`). Use
  `market_symbols.market_kind`.
- Two cash predicates for one fact (`accountTodayValue.ts:113,118` vs
  `accountMarkClpAtYmd.ts:153,157`). The USD predicate lives in `movementTransfer.ts:298-306`.
- The accounts⋈asset_groups lookup is repeated about 12 times
  (`accountMarkClpAtYmd.ts:67-79`, `accountPerformance.ts:304,709`,
  `valuationTimeseries.ts:316-353,779,2046`, `valuationLatest.ts:30`, …).
  `bucketSlugForAccount` and `bucketSlugForAccountId` are twins.
- Callers thread slug/import_key/name into `accountTodayValue.ts:199-230`.
- `monthlyPerfRowsForAccount` (`groupMonthlyPerfConsolidation.ts:323-346`) is another kind
  dispatch; `:340` hardcodes `cuenta_ahorro_vivienda`. There are three live-month policies
  (`:172-176,308`).
- The liability branch block is written three times in `accountPerformance.ts`
  (`:179-272`, `:340-482`, `:882-905`).
- `accountPosition.ts:64-66`: the `afp_override_*` fields carry every kind;
  `positionMarkFromMeta` (`:413-436`) has per-kind acceptance rules.
- The depto ledger is a singleton:
  - `deptoLedgerFromMovements.ts:48,58-66` (hardcoded import key, `LIMIT 1`).
  - `deptoAccountMarkClpAtYmd(kind)` takes no account id.
  - `valuationTimeseries.ts:932-951,1060` assumes one property; `dailySeries.ts:252-254`
    takes `mortgageIds[0]`; `dailyReferenceLines.ts:107-109` requires exactly one mortgage.
  - `accountDetailBundle.ts:208-212`, `mortgagePaymentCreate.ts:32-33,57`.
  - The legacy keys are copied at `loanPayments258.ts:25`, `seedLiabilitiesTree.ts:64` and
    `demoData/generate.ts:118-119`.
- Lenders are hardcoded (`expenseDepositLinks.ts:121-128`); the mortgage merchant SQL
  matches `%TOKU%` alone (`mortgageUfReminder.ts:186`, `mortgagePaymentCardMatch.ts:66`).
  The cuota day disagrees (bug 14).
- Roles are found by legacy import keys and private SQL in 13 files
  (`racionalMovementsImport.ts:47`, `fintualCertV2Reconcile` ×4, `mortgagePaymentCreate.ts:62,70`,
  `budaWallet.ts:22,41`, `racionalEmailImport.ts:47,68` with the legacy
  `import:excel|key=cuenta_corriente`, …). `FINTUAL_USD_IMPORT_KEY` is defined three times
  (`brokerDividendStatementApply.ts:32`, `fintualEmailImport.ts:37`,
  `fintualWalletInterestApply.ts:17`).
- Fintual goal tables: six parallel maps in two files (`fintualCertV2.ts:11-45`,
  `fintualPublicSeriePrice.ts:31-39`). The Risky Norris series set is copied six times
  (`riskyNorrisProxyMtm.ts:27-37`, `watchlistComposite.ts:21,51`,
  `fintualRiskyNorrisComposition.ts:245`, `marketSeries.ts:13`,
  `fintualPublicSeriePrice.ts:35-38`, `fintualCertV2.ts:35-36`).
- There are two definitions of "checking accounts" (`movementBalanceCashAccounts.ts:77` vs
  `:131`, with legacy fallbacks at `:96,138-160`).
- The `{afp, afc}`, `dap` and investment-bucket sets are copied (`flowsDeposits.ts:66,103`,
  `movementMirrorPairs.ts:100,103`, `flowsDepositsReconciliation.ts:144,150`,
  `checkingCartolaLoaders.ts:207`, `flowsPl.ts:28`, `checkingDescriptionPredicates.ts:22,38`).
- `payslipChecks.ts:20` imports the tree just to identify AFP credits; the USD contract is
  exempted by `liquido_currency` (`payslipChecks.ts:67-69`, `payrollTaxYear.ts:70`).
- Demo-only fallbacks in production valuation: `cuotaLedgerAccounts.ts:30-34` (AFP without
  a series → UNO-A) and `accountPosition.ts:333`.
- `afpUnoOfficialSync.ts:45-53` hardwires `uno`/`A`; it should follow the live account's
  `fund_series_key`, before the 2027 fund switch.
- The client re-derives labels, tickers and units kinds: `client/src/navAccountLabels.ts:4-29`
  (branches on notes), `client/src/pages/accountDetail/shared.ts:12-30` (`movementUnitsKind`
  always answers "shares"), and `kindFromBucketSlug` ×2.

### F4 — One loaded nav tree with roles as data

Load `portfolio_groups` once, with the Pasivos subtree attached at load time and the roles
as columns: nw bucket, investment root, `nets_linked_group_id`, property overlay, chart host.
Expose `nwBuckets()`, `bucketOfAccount()`, `investmentRoots()`, `node.accountIds({forTotals,
includeInactive})`, `nodeValue(node, date, unit)` (Σ account values + declared netting,
with one null and round rule, plus a series form) and `pageChartPlan(slug)`, which reads
no valuation. Bucket totals become `Record<slug, Amount>`. Keep asset groups only as the
behaviour kind and stop parsing `__`.

- The four NW buckets are a hardcoded literal in nine places (`assetGroupTree.ts:116`,
  `dashboardNavCardMetrics.ts:141`, `groupChartBuckets.ts:32`, `dashboardAccounts.ts:54`,
  `dashboardPagePayload.ts:23`, `portfolioGroupTree.ts:210`, `portfolioGroupValueAtDate.ts:18`,
  `valuationTimeseries.ts:2014`, `client/src/portfolioDashboardBuckets.ts:5`), plus wide
  per-bucket, per-unit payload fields. Net worth is the literal sum of the four buckets in
  three places.
- Five answers to "account → bucket" (`assetGroupTree.ts:127-180`,
  `portfolioGroupTree.ts:216-228,263-297`, `dashboardNavCardMetrics.ts:154-160`,
  `accountDetailBundle.ts:107-113`). "Deepest group" is computed by slug length instead of
  `primary_portfolio_group_id`.
- Two trees for one hierarchy: membership is regenerated from asset_groups every boot
  (`seedNavTree.ts:168-185,237-289`) while runtime still reads asset_groups by `LIKE`
  (`liabilityTabAccounts.ts:37`, `creditCardTree.ts:13`, `valuationTimeseries.ts:2094-2124`).
  The retirement subtree is hand-listed (`seedNavTree.ts:201-224`); the seed swallows errors
  (`:128-140,836-889`); retired slugs are deleted on every boot (`:66-67`).
  `SEED_ASSET_GROUPS` (`db.ts:131-175`) is a hand dump.
- Membership is read five ways (`navTree.ts:166-186`, `dashboardNavCardMetrics.ts:458-480`,
  `groupChartBuckets.ts:203-223`, `navContextScope.ts:31-35`, navValueMap).
  `listAccountsForGroupTab` is a third source with legacy filters, and
  `dashboardComposition.ts:79-133` asserts the two sources agree.
  `portfolioGroupTree.ts:84-112` vs `:118-140` walk twice with different specials.
- Three "card masters" queries (`creditCardTree.ts:7-21`, `liabilityTabAccounts.ts:8-24`,
  `liabilityTree.ts:204-215`, the last without the superseded filter). The mortgage tab is
  picked by asset slug.
- Pasivos is spliced in by slug in three functions (`navTree.ts:397-478`), with lookup
  orders that disagree (`sidebarNavChartBuckets.ts:24-29`, `navContextScope.ts:40-46`).
  Root order is a convention (`dashboardNavCardMetrics.ts:684-692,828-857`). Two prune copies.
- Cash ↔ card netting is declared as data (`seedNavTree.ts:787-793`) but decided by slug in
  about ten places (`portfolioGroupValueAtDate.ts:105,127,260,300`,
  `valuationTimeseries.ts:1511,1707,1752`, `dashboardNavCardMetrics.ts:440-445`,
  `groupMonthlyPerfConsolidation.ts:566`, `dailyReferenceLines.ts:65-85`,
  `assetGroupTree.ts:102-108`, `liabilityTree.ts:210`, `cashEqsBucketNet.ts:63-66`,
  `dashboardPagePayload.ts:52-56`, `dashboardAccounts.ts:600-606`). A missing USD rate is
  handled three ways.
- The "Σ marks + net cards + round" loop is written six times (`portfolioGroupValueAtDate.ts:62-76,213-269,279-315`,
  `dashboardChartMarkTotals.ts:59-129`, `dashboardComposition.ts:180-206`,
  `dashboardOverviewDaily.ts:67-92`).
- One node has two values: card vs value map (`dashboardNavCardMetrics.ts:659-680` vs
  `navValueMap.ts:350-390`); consolidated-else-marks fallbacks (`portfolioGroupValueAtDate.ts:100-131`);
  non-finite counted as 0 (`:150-158`); today's USD point from a different path
  (`dashboardOverviewDaily.ts:111-129`).
- Shares are computed in CLP "because they are unit-invariant"
  (`dashboardComposition.ts:221-224`, `dashboardOverviewDaily.ts:132-133`), which
  contradicts the holdings side rule.
- "Inversiones = retirement + brokerage" is restated about seven times
  (`portfolioGroupTree.ts:231`, `netWorthConsolidation.ts:23`, `inversionesPerfSeries.ts:41-252`,
  `projections.ts:219-222`, `dashboardOverviewDaily.ts:128`, `routes/shared.ts:15`,
  `groupConsolidatedTables.ts:45-66`).
- The grouped-chart emission decision is written four times (`groupChartBuckets.ts:310-320`,
  `valuationTimeseries.ts:2262-2280`, `groupMonthlyPlSeries.ts:188-202`,
  `groupDailySeriesResponse.ts:55-73`) plus client copies (`client/src/navChartBuckets.ts:13-46`,
  `client/src/portfolioNavFromApi.ts:126-214`). There are three "flatten a hub" rules.
  The chart plan imports marks and the clock (`groupChartBuckets.ts:1-3,89-120`,
  `groupTabOrdering.ts:22-52`), and so does nav building (`navTree.ts:200-153,060-262`).
- The property overlay has three triggers (`groupDailySeriesResponse.ts:159-162,233`,
  `valuationTimeseries.ts:2353`). Coverage is built twice. The chart hosts are hardcoded
  (`portfolioGroupReference.ts:13-20`) though `chart_host_slug` is in the DB.
- Dead synthetic-id colour tables are copied on both sides (`chartColorRgb.ts:201-262`,
  `client/src/chartColors.ts:390-469`).
- Identity and pass-throughs: `portfolioGroupSlugForDashboardBucket`,
  `seriesAccountIdForGroupTab`, `consolidatedRowsForScope`. The legacy `group=`/`subgroup=`
  surface is unused by the client (`portfolioGroupTree.ts:299-344`, routes/dashboard,
  accounts, benchmarks, `GroupInfoBase.tsx:40`).
- `wealthPercentile.ts:9-12,129-130` relies on the property account storing net equity.
- `projections.ts:20-21` hardcodes the birth month and retirement age.

### F5 — Quantity × price × convert is the only value path; `rates.ts` the only conversion

Delete the producers that build pesos first, and make today just "today's price". Give
`rates.ts` a flow side (buy rate and UF per event) and move `TsUnit` there. Compute card
owed natively per currency and derive every frame from shared terms.

- Instrument price is computed in three places with different fallbacks
  (`accountPosition.ts:145-215,304-305`, `holdingPrices.ts:61-104`,
  `computeEquityMtmClp`/`computeCryptoMtmClp`), each with its own memo.
  `accountPosition.ts:187-192,273-278` duplicate `equityCloseEod`;
  `accountPosition.ts:239` drops `now`.
- Peso-first producers sit beside the native path: the `afp_override_*` marks,
  `valuationRawClpForAccount`, `monthEndCloseForPerformance` (`accountPerformance.ts:513-618`),
  `accountValueInUnitFromClp` wrapped three times, `usdCashBalanceClpAt`, and the chart
  building pesos then discarding them (`valuationTimeseries.ts:1100-1104`).
- Two flow-conversion rules: `convertTs` at the mid (`clpToUnitAt.ts:14-25`, used by
  `accountPerformance.ts:84-93`, `dailySeries.ts:552,585,641`,
  `groupMonthlyPerfConsolidation.ts:201`, `periodReturnsShortHorizon.ts:146`) vs
  `flowEventInUnit` at the buy rate.
- `netDepositFlowWindows` (`flowsDeposits.ts:254-288`) takes only clp|usd, so UF callers
  convert the window sum at the window end (five copies). Bug 1.
- `convertTs` returns pesos unchanged when the UF row is missing (`clpToUnitAt.ts:22`).
- `usdCashAccounts.ts:22-36` has its own sell-rate rule; `benchmarkComparison.ts:126-159`
  hand-rolls fx; `flowsOverviewCash.ts:99-127` converts with its own `fxRowOnOrBefore`.
- `fxRates.ts:59-66` has a fallback that can never run; the only live fallback reads a rate
  dated after the date asked. `monthEndOnly` has no callers.
- `valuationLatest.ts:75-89` falls back to a row dated after today.
- The CLP-leg SQL is copied inline (`flowsDepositsReconciliation.ts:197,276`,
  `flowsCheckingIncomeOverrides.ts:217`, `ccPaymentMirrors.ts:176`,
  `equityBrokerageCapitalFlows.ts:41`, `exportWorkbook.ts:121-127`).
- Card owed is computed five ways that share no terms (`ccOwedWalk.ts:131,147`,
  `ccOwedByCurrency.ts:60`, `ccBillingViews.ts:619`, `ccInstallmentDebtDaily.ts:310`, the
  live formula). The per-currency split runs through a mutable global (`ccExpenseAmountClp.ts:9-35`,
  set at `ccBillingViews.ts:624`) and three fake rates. `facturadoFromStatement` is copied
  three times (`ccBillingViews.ts:276-330,1050-1072`).
- `creditCardGroupLedger.ts:69-107` merges with `{...prev}` plus listed fields, so a new
  field takes the first member's value.
- `clpToUnitAt.ts:2` imports `TsUnit` from the 2600-line `valuationTimeseries.ts`, which
  re-exports `convertTs` back.

### F6 — One P/L kernel with days as atoms

`(value legs, flow events, kind sign rule) → day P/L`. Months, years and windows are
folds over days. The liability and card rules live in it once.

- "P/L = Δvalue − flow, flowAdjustedPct, endChargedFlow, groupStartFrameFlow" is written
  four times (`dailySeries.ts:579-588,650-675`, `groupMonthlyPerfConsolidation.ts:381-480`,
  `accountPerformance` reanchor + live row, `periodReturnsShortHorizon.ts:134-164`).
  `dailyPerfLevels.ts:46-68` re-anchors daily onto monthly because they don't add up.
- Four loops bucket deposit events into windows (`dailySeries.ts:187-268,294`,
  `flowsDeposits.ts:267`, `valuationTimeseries.ts:287`).
- The card flow identity is written twice (`dailySeries.ts:270-288`, `accountPerformance.ts:554-576`),
  and so are the mortgage flows (`dailySeries.ts:243-256`, `accountPerformance.ts:131-142`).
  Section-3 charges are summed twice (`creditCardPerformancePl.ts:17`,
  `ccFinancingCostDaily.ts:37`), held equal only by a verify script.
- `pickMonthlyPerfRowsByMonth` duplicates `collapseMonthlyPerfDuplicateCalendarMonths`
  (`accountPeriodMetrics.ts:13-35` vs `accountPerformance.ts:275-296`).
- Compounding is written three times (`benchmarkLevels.ts:253-272`, `periodPctDailyChain.ts:36-55`,
  `inversionesPerfSeries.ts:220-237`).
- `accountPerformance.ts:621-659` keeps a stale copy of the share-units flow kinds (missing
  `stock_split`). Share counts are computed twice (`brokerageFlowMovement.ts:55`,
  `brokerageEquityMtm.ts:77`), and so is the split ratio (`equityTaxLotEvents.ts:63-72` vs
  `equitySplits.ts`). The crypto and AFP inflow queries ignore transfer legs (`:661-697`).

### F7 — One shared formats module (in `server/contracts`)

Numbers (Chilean and US), dd/mm/yy, Spanish month names, RUT, account number, accent
folding, Chile-day arithmetic, merchant normalization, ISO and cents validators, MIME/HTML
text. Server, ingest and contracts import it; Python keeps only what the PDF parsers need,
pinned by case files in `server/contracts/data`.

- Chilean numbers: three sanctioned copies (`chileanNumber.ts`,
  `ingest/src/formats/chileanNumber.ts`, `ingest/python/statement_values.py:63,90`), plus
  ad hoc readers:
  - `brokerEmail.ts:152,163`
  - nine payment decoders
  - about 13 inline `.replace(/\./g,"")` copies across ingest
  - server copies: `syncRunLog.ts:133`, `afcCicSeries.ts:66-75`, `ufSiiSync.ts:23`,
    `bcentralApi.ts:57,67`
  - `ccStatementsImport.ts:19` guesses the style from separators (forbidden);
    `ccStatementImportReconcile.ts:84` swallows bad input to 0
- Dates: the ddMmYy copies, `checkingMovements.ts:43`, `cuentaVistaWebPasteParse.ts:11` (the
  cuenta-vista paste is still decoded on the server). `statementLineDateIso` has six local
  copies in card modules; `isoFromField` is written three times. About 14 private addDays and
  about 12 day-difference helpers (`checkingDescriptionPredicates.ts:196,203` return 999 on a
  bad date), although `chileCalendarAddDays` exists. The client `calendarMonth.ts` already
  diverges from the server's.
- Spanish month tables ×10; three HTML strippers; decodeEntities ×2; NFD folding in 17 files.
- RUT and account-number normalizers disagree (`bankTransferNotices.ts:46`,
  `utilityBillsApply.ts:74`, `vendorCatalogMatch.ts:42`, `bankAccountMovementsApply.ts:12`,
  `incomingWires.ts:67`, `bankAccountBalances.ts:22`).
- Merchant normalization: six trim/upper copies in card modules, « (T)» stripped three times,
  the Mercado Pago prefix twice, five or more merchant folds, a hardcoded 15 in place of
  `WEB_PASTE_MERCHANT_TRUNCATION_WIDTH` (`ccFeedCuotaPurchases.ts:71`).
- Contract validators: cents ×5, gross − withholding = net ×2, inline ISO regexes.
- `.env` is parsed three ways (`ingest/src/rootDotenv.ts:6`, `ingest/src/serverApi.ts:22`, the
  server's).

### F8 — Contracts own every shared schema, the client DTOs included

The API DTOs come from `server/contracts` (shared or generated) and carry a
`schema_version`. One client cache helper keys and validates on that version. Shared config
and file schemas (`cc-cards.json`, the line rules, the parser CSV columns, the Python →
TS JSON outputs) get a JSON Schema that Python validates against.

- `client/src/types/*` (3.5k lines) is a hand copy of the server DTOs (118 of 119 commits co-change).
- Four localStorage cache conventions with hand-bumped versions
  (`client/src/queries/dashboardNavSnapshotCache.ts:53-81`, now v16 with 13 legacy sweeps;
  `sidebarNavCache.ts:4`; `groupPageShellCache.ts:5,36`; `panelCache.ts` plus versions at
  call sites). There are also retired-key sweeps on boot.
- `ingest/python/cc_cards.py:23` mirrors `ccCardRegistry.ts:46`. The TS type lists
  Python-only keys and the server reads a `cfraser/` file at module load
  (`ccCardRegistry.ts:13-57`).
- The statement line rules JSON has a loader and predicates in each language
  (`ccStatementLineRules.ts:36`, `ingest/python/cc_statement_line_rules.py:45-125`).
- `CARD_PARSED_STATEMENT_COLUMNS` (`server/contracts/src/kinds/cardParsedStatements.ts:13`)
  must equal the Python `CSV_COLUMNS` and `demoData/render.ts` records.
- `ParsedPayrollRow`, `ParsedCheckingCartola` (×2: `ingest/src/santander/checkingCartolaXlsx.ts:88`,
  `checkingCartolaParse.ts:41`), grocery `parsed.json` and the mortgage sheet are re-declared
  across languages with no schema. The cartola saldo identity is written three times.
  `ingest/src/formats/commaCsv.ts` is a copy.
- The `X-Live-Inputs` grammar is copied in `client/src/liveInputs.ts`. The beacon path is
  hardcoded in `client/src/usagePageTiming.ts:20`. The i18n key lists are kept in sync by
  grep (`client/src/sidebarNavFromApi.ts:13-44`). `LIVE_DASHBOARD_REFETCH_MS` must match a
  server default.
- The processor slug is a free string in the contract
  (`server/contracts/src/kinds/paymentProcessorReceipts.ts:89`) while the server branches on
  slugs in nine tables (`paymentProcessorReceipts.ts:281-417,695`, `expenseDisplayNames.ts:83,90`).
  App Store has two slugs (`apple_app_store` vs `app_store`).

### F9 — One flow table with a stable id, documents as evidence

**The model** (see «Vocabulary»): every flow has a stable id. Documents (a pasted line, a feed
row, a statement line, a cartola row, a bank mail, a manual entry) are evidence attached to
it. A plan is a schedule overlay on a card purchase flow. Parts and links hang off the flow,
not off a source (F20). Scope, in one pass: today's `movements`, card statement and listing
lines, manual expenses (`expense_entries`), income (payslips, income overrides), and the
legacy `income_entries`. Today's `movements` already has the right shape (from, to, amount and
counter amount, units on each side), so it becomes the flow table, gaining the outside-party
ends, the kind's class and the evidence link; card lines become flows from the card to
outside.

A key derived from the document alone is not enough: it changes when a pending line is
restated (new date, amount or merchant), so the carry code would shrink but never go away,
and every new line-keyed table would still need adding to each mover. But adopting evidence
into an expense reliably needs a typed key module and provenance in columns, or the matching
would still parse strings in ~40 places. So those two are the first steps toward the entity:

1. **Typed key module** (pure refactor). One module builds and parses all ~12 key
   families. The legacy-key runtime fallbacks (`ccExpenseCategories.ts:297-370,413,996-1060`)
   are resolved in a migration and then fail loudly instead of guessing.
2. **Structured provenance columns.** A statement `source_kind` replaces the five `source_pdf`
   predicates (~40 prefix tests). The cartola movement identity, the deposit-match result,
   the mail and feed provenance and the AFC/Fintual row roles move out of notes into columns.
3. **Flow and evidence tables.** The flow table (id assigned at first sight) holds card,
   checking, manual and income flows; sources attach as evidence rows. Each existing
   assignment key becomes a flow whose first evidence is that legacy key, so every current
   assignment maps 1:1 with nothing lost. The outside-party table is created here from the
   vendor catalog, transfer counterparties, employers and receipt payees. Migrate the assignment tables (categories, «Único»
   rows, notes, big groups, line splits, real-estate links and rejections, deposit links,
   checking refunds, financing links) one at a time, as migration 235 did for big groups.
   Start with the checking ones hit by bugs 2 and 8: refunds, big groups, pieces, deposit links.
4. **Adoption on arrival.** A closing facturación, a cartola or a bank mail attaches its
   evidence to the existing flow instead of deleting and recreating it (precedent: the
   manual-to-pdf plan conversion when it is the contract's only row). Whether an expense is
   manual, feed or statement is derived from its evidence, never stored text.
5. **Delete the three re-key movers** (`ccExpenseCategoryPersist`, `ccExpenseLineRekey`,
   `checkingGastosCategoryPersist`), `carryCcExpenseAssignments`,
   `transferCheckingGastosCategoryFromMovementToNote` and `carryMovementKeyedIncomeState`,
   once no table references a line key.

**Matching: the same recognisers, a different outcome.** The candidate rules stay: the
bucket-to-statement reconcile (`webPasteLineMatchesStatementLine`: merchant, amount, date
within a day), the rekey ladder (`parser_row_id`, then identity, then twins in id order),
and checking's windows (signed amount, bank posting day, the daily row's note key, a
mail-written movement by exact signed pesos from the mail's day to six days after). They run
on F17's pairing helper. What changes:

- **The match is stored** as «this evidence belongs to flow X» and re-found through that
  record on every re-import. The identity ladder runs once per arriving piece of evidence, and
  again only when the parser changes a row's identity.
- **Ambiguity fails loudly.** After adoption a wrong guess merges two flows for good, so an
  ambiguous match is reported and left unpaired until resolved. Identical twins, where order
  cannot matter, are the one exception.
- **Each field has a declared authority.** Amount, date and merchant: statement over bank
  listing (feed or paste) over manual. The user's category, note, big group and parts never move.
- **Unmatched evidence has a defined state.** A bucket line inside the closed cycle that
  matches nothing retires its flow, unless a fuzzier rule pairs it with the statement's
  differently worded line. One outside the cycle re-targets to the next facturación. A later
  cycle's line needs nothing. The explicit carry cases («CONVENIO P.A.T.» → «SEG AUTO
  SANTANDER») become match rules with a fallback.
- **Every non-trivial pairing is reported** (fuzzy, restated, ambiguous) in the import result.

A closed facturación keeps replacing a bucket line and a manual plan with the statement's own
(the existing reconcile) until step 4 lands.

What the expense plan found in the same area:
- An expense's identity is whatever its source document calls it; 39 server files touch
  `purchase_key`, and every change of source (bucket line settled by its statement, manual
  plan replaced by its statement twin, daily checking row replaced by its cartola row,
  mail-written movement replaced by the bank's listing, re-import with a new `parser_row_id`)
  deletes and recreates the row and needs carry code afterwards.

- About 12 key families (`installment-h:`, `installment-pr:`, `installment:`, `line-pr:`,
  `line:`, `line-fallback:`, `checking-mv:`, `checking-cartola:`, mirror, `manual:`, `payslip:`,
  `#split:`) are built and parsed with `startsWith` in about 15 files. `installment-h:`,
  `line-fallback:` (with different normalizations), `manual:` and `#split:` are each built
  twice. `expenseDepositLinks.ts:606` parses `line-pr:` by its length in SQL.
  `ccExpenseCategories.ts:297-370,413,996-1060` tries legacy keys at runtime and silently
  falls back. `expenseCategoryRules.ts:29,54` duplicates its key format.
- `statement_line_id` means six different ids by producer (`ccExpensePurchaseKey.ts:24-66`).
- Three re-key mechanisms run in the same import (`ccExpenseCategoryPersist` snapshot/restore,
  `ccExpenseLineRekey`, `checkingGastosCategoryPersist`). Each new line-keyed table must be
  added to each mover (`ccExpenseLineRekey.ts:193`). The two real-estate-link movers have
  opposite conflict policies. Bugs 2 and 8.
- `expenseDepositLinks.ts:601` writes categories by volatile line id on every build.
- About 40 sites test `source_pdf` prefixes (`import:web-paste`, `|open|`,
  `import:santander-json|`), and five predicates share one body (`isPdfStatementSource`,
  `isRealStatement`, `isWebPasteSource`, `isWebPasteStatementSource`, and the different
  `isCcStatementPdfSource`). Exported prefix constants go unused.
- `auto:deposit-match|…` is written into the user's note and parsed back into links
  (`ccExpenseDepositMatchNotes.ts:17`, `expenseDepositLinks.ts:530,645`;
  `client/src/components/.../CreditCardDepositMatchedExpensesTable.tsx:20` branches on it).
- The cartola identity lives in the note (`checkingCartolaParse.ts:94,114,131`,
  `checkingDescriptionPredicates.ts:250,271`, `backfillCheckingAutoMatchCategories.ts:57-75`),
  as does the daily-feed grammar (`checkingCartolaPartialReconcile.ts:28`). The anchor `LIKE`
  is repeated in five files, the mail-rebuilt prefixes three times, and
  `checkingCartolaLoaders.ts:139` re-encodes a predicate in SQL.
  `accountImports.ts:320` replaces a month by note `LIKE`.
- Rows are identified by note: `budaWallet.ts:93`, `afcCertImport.ts:157,177,389,409,436`,
  `fintualCertImport.ts:146`, `groceryBranchLearning.ts:32,145` (raw_line prefix),
  `flowsManualExpenses.ts:67` (merchant taken from the note).
- `groceryReceiptKey` is written twice (`storeReceiptApply.ts:137-145`, `groceryReceiptKey178.ts`).

### F10 — One facturación module, one line classifier, issuer rules as data

A read-only `cards/facturacion` module owns cycle membership: closes, cycle bounds,
open/closed/provisional months, purchase → month, statement → month, lines → month and
first-cuota timing. One line classifier stamps each expense line with its kind (payment,
section 3, cuota reference, saldo inicial, refund, internal, spending) and its counts per
mode; every consumer reads the stamp. `CC_ISSUERS` holds every issuer rule (paste sign,
close-day offset, first-cuota timing per kind, section-3 layouts, reconcile tolerances, paste
card_group), keyed only by `config.issuer`. One lifecycle field replaces the four notions of
a dead card. Bank-description rules become one data table, with own-account identity read
from `bank_account_numbers`.

**One purchases module (the read side, expense plan phase 1).** `effectiveCardPurchases(accountId)`
(name decided by the audit below) returns each purchase as a plain one-shot line, a line with a
plan overlay, or a plan with no line (statement-owned plans, plans converted before F11's
change). Each reader asks for its own view: debt events, expenses, billed. The rule «a line
that has a plan counts once» lives only here. The interface is generic (an expense with its
evidence); the card version adds the plan overlay and checking adds none. Build cards first,
but the shape must fit checking, or F9 step 3 becomes a rewrite. Build it in F1's target
folder, not in `ccExpenseCategories.ts`. Migrate readers one at a time with payloads
byte-checked on a real-DB copy. A guard test fails when a reader sums `cc_statement_lines` or
`cc_installment_purchases` directly. It is done when no reader filters the two tables itself.

**Audit first (shared with F9, read-only).** List every reader of lines and plans and what it
needs: debt events (owed walk), billed estimate, cupo, gastos (Total and Por cuota), the
facturación proxy, schedules, checking gastos, income, deposit matching. The output is a
table in this file. It decides the module's API and shows which readers genuinely need a raw
table.

**`kind` is stored on the flow; the classifier keeps only what depends on mode or context.**
The flow's kind (and through it its class: capital, return, cost, spending, income, internal,
opening balance) is fixed at import or by the user: on cards it is derived once at import
from the sign and wording; on checking a credit's kind is the user's mark, which replaces
`checking_expense_refunds` and `checking_income_movement_overrides`. `movements.flow_kind`,
`markCardRefunds`, `isGastosRefundLine`, `markFinancingCostLines` and the separate kind
taxonomies (`MovementFlowType`, `DepositFlowKind`, `BrokerageFlowKind`, `MortgageFlowKind`,
`CryptoMovementKind`, `IncomeKind`, `CheckingIncomeKind`, `CcExpenseLineRole`) collapse into
the one kind list. A refund may point at the purchase it annuls (F20). The line classifier
keeps everything that depends on mode or context (counts per installment mode, the modal
section) and reads the stored kind; it never re-derives it. F19's deletions in this area
(`loadCheckingExpenseRefundMovementIds`, the wrappers) wait for the column.

- Facturación rules are spread over five modules (`ccManualBillingMonth.ts:1-274`,
  `ccBillingCloses.ts:307`, `ccBillingMonth.ts:62`, `ccOpenWebPastePdfReconcile.ts:356`,
  `ccInstallmentLedgerDb.ts:179`) with at least three statement-month rules
  (`ccBillingMonth.ts:39,48`, `ccInstallmentStatementMonth.ts:5,18`, `ccStatementsDb.ts:107`
  bypassed by raw SQL readers).
- The calendar month is misused as the billing month (`ccFacturadoFinancingAuto.ts:89`,
  `ccFacturadoFinancingProjectionLines.ts:75`, `ccInstallmentPaymentGastosLines.ts:160-163`,
  `ccBillingBalances.ts:820`, `ccManualBillingMonth.ts:204-210`, `ccBillingInactive.ts:41`).
- `purchaseFirstDueYm` has fallbacks to `"1970-01"`, plus an index-less cuota shortcut
  (`ccInstallmentLedgerDb.ts:189-243`). The BCI first-cuota rule exists only in comments.
  Three writers of `first_due_month` must each pair it by hand.
- The config cycle serves as both bucket identity and close estimate, is user-editable, and
  is read by eight modules with their own SQL, which disagree on a missing row
  (`ccBillingMonth.ts:22-36` defaults, `ccIssuerForAccount.ts:17` throws). The close offset
  is inferred with `?? 1` (`ccBillingCloses.ts:339`). The loop bounds are hardcoded
  (`ccManualBillingMonth.ts:110,166`).
- Payment predicates ×5 (`ccPaymentLines.ts:8,41`, `ccUsdStatementBilled.ts:9`,
  `ccPlantedPayments.ts:104`, `flowsExpenses.ts:1127`), plus SQL copies of the JSON rules
  (`ccPaymentMirrorEvidence.ts:113`, `ccTraspasoDeudaLinks.ts:48`) and writers that
  hardcode "PAGO"/"ABONO DE DIVISAS". The cuota-reference and saldo-inicial predicates sit
  outside the rules (`ccWebPasteParse.ts:85,95`, `ccInstallmentLineDedupe.ts:27-60`).
- "Counts toward gastos" has about six partial copies (`flowsExpensesGastos.ts:145`,
  `ccExpensePeriodMonth.ts:92`, `realEstateExpenseMatching.ts:44`, `ccExpenseCategories.ts:61,72`,
  `movementMirrorPairs.ts:115`, `flowsOverview.ts:187`, `additionalCardReimbursements.ts:68`).
  The mortgage-link probe plus carrying split is written five times
  (`flowsExpensesGastos.ts:216`, `flowsOverview.ts:195,224`, `flowsMortgageCarrying.ts:62`,
  `ccFacturadoFinancingProjectionLines.ts:235`). There are client copies
  (`client/src/ccExpenseLineBuckets.ts:4-27,110-168`,
  `client/src/components/.../CreditCardExpenseMonthModalSections.tsx:45-138`).
- Checking descriptions: four regex unions for "own transfer"
  (`checkingDescriptionPredicates.ts:137,153,300,315`). `INTERNAL_TRANSFER_RE` (`:64`)
  hardcodes the owner's name. `CC_PAYMENT_DESC_RE` sits beside `isCcPaymentMerchant`. A
  duplicate Fintual regex appears at `:84,87`. The DAP bounds are fitted to single documents
  (`:181-188`). `fondo_reserva` has its own matching mode (`flowsCheckingGastos.ts:335,832`).
  `DepositMatchCandidate.category_slug` holds account kinds.
- The issuer is encoded six ways (config, card_group strings, parser_layout prefix,
  import_key, registry last4s, `santanderAccountMap.ts:69`). `card_group ?? "A"` appears in
  about ten places. The paste-group compatibility rule exists in one module only
  (`ccManualInstallmentStatementReconcile.ts:417-469`). `isSantanderWebPasteGroup` keys the
  sign on card_group. Bug 7.
- A dead card means four different things (`ccBillingInactive.ts:25`, `ccNavRetired.ts:4`,
  `ccConsolidatedCards.ts:36-50`, `accountChartInactive`), used inconsistently.
- Reconcile tolerances depend on the issuer (`ccStatementImportReconcile.ts:247,293,357`).
  `ccStatementSection3.ts:89-97` detects the issuer from the layout.
- `ccCrossImportDedupe.ts:52,81`: a single-merchant special (`plazaLyonMerchantsMatch`),
  and BCI suffix stripping applied to every issuer.
- Mortgage card merchants (see F3).
- 44 server files read `cc_statement_lines` and 21 read `cc_installment_purchases`, each
  filtering on its own. The one shared list (`pendingCuotaPurchaseLines`,
  `schedulePurchases`; 28 references) covers only part of it.

### F11 — Write funnels per aggregate, and a pure read pipeline

Each aggregate gets one write funnel (card lines inserted, deleted or replaced; movements;
expense assignments). The funnel reads evidence dates, carries assignments, guards payment
evidence, upserts valuations and recomputes once, then lets F2 invalidate. Dedupe, mirror,
planted, recurring and manual modules only *plan* changes. The expense-line pipeline
becomes a declared, typed sequence of pure steps. Deposit-link, category and mirror syncing
move into the write funnels, so a GET never writes.

**Conversion to cuotas keeps the line (expense plan phase 2, bug 17).** It runs through the
card-line funnel. The plan links to its line (`source_line_id` on the plan, or
`converted_plan_id` on the line); conversion creates the plan and no longer deletes the line
(precedent: a bucket line tagged with `cuota_purchase_kind` stays on file and counts as
installment debt until its plan arrives). F10's purchases module resolves line + plan to one
expense: debt counted once, gastos «Total» shows the line once at full price, the «N cuotas»
detail comes from the plan. Undo = delete the plan; the link goes with it and the line is live
again with its category, note and big group untouched. Count edit = the existing PATCH. Expense
lines carry `installment_purchase_id` and `installment_source`, so a row knows whether its plan
is editable (`manual`) or frozen (statement-owned). Plans converted before this have no line to
link and stay as they are. Done when convert, change count and remove are lossless on a copy of
the real DB.

- The delete sequence is repeated by hand (`ccCrossImportDedupe.ts:413-438`,
  `ccFeedMirror.ts:175-178`, `ccInstallmentManual.ts:195-243` in two orders, `accountImports.ts:107-117`,
  three scripts). Bug 3.
- One feed import recomputes three or four times (`ccInstallmentLedgerMerge.ts:456-461,616-631`,
  `accountImports.ts:112-116`, `cardUnbilledMovementsApply.ts:246-247`).
- Post-write hooks are split by entry point (`ccInstallmentLedgerMerge.ts:560-640`,
  `accountImports.ts:97-108`, `cardUnbilledMovementsApply.ts:230-271`); a PDF import skips the
  bucket hooks.
- `carryCcExpenseAssignments` is called by hand in four places. The payment-evidence guard
  protects only two of the delete paths.
- `ccInstallmentPaymentBackfill.ts:35-133` runs on every merge, synthesizing payments with
  an interpolated pay-by, a median amount and a `"2000-01-01"` default.
- Decorator order is load-bearing but stated only in comments (`flowsExpenses.ts:1032-1046`).
  The no-cards branch is a different pipeline (`:1159-1177`).
  `syncExpenseDepositLinksFromGastosLines` writes during a GET (`:1034`,
  `expenseDepositLinks.ts:601,793-810`). Mirror drafts load before the re-sync (`:1175`).
- `realEstateExpenseMatching.ts:65` builds the whole Expenses payload to filter lines,
  reached from `upcomingPayments` and `utilityBillsApply`.
  `ingestHandlers.ts:222` does the same on every receipt send.
- Cartola: one document, three apply paths (`bankAccountStatementsApply.ts:61`,
  `accountImports.ts:258,303`); the uploads skip `finishCartolaImportRun` and the
  count-based replace rule.
- There are two category-assign implementations (`flowsCheckingGastos.ts:172`,
  `ccExpenseCategories.ts:1294`).

### F12 — The client renders; server shapes, resources and page hooks are declared once

The server sends what the client derives: per line, its period month, modal section and
counts flags; per view, its stack order; per nav node, its breakdown lines (property gross,
mortgage pairing), card/hub role, route and opened value-map children; per series, its role
and colour; per account, its label, ticker and units kind. On the client, each query is one
**resource definition** (key + fetch + entity length + what invalidates it), and mutations
declare the resources they touch. There is one `usePortfolioPageData`/surface hook built on
`queryShowsLoading`, one column table that renders both desktop and mobile, and one
`usePersistedPref` with one period type.

**Expense rows own their controls (expense plan phase 3).** The server sends per-line
capability flags (`can_delete`, `can_make_installment`, `can_edit_installment`,
`can_edit_pieces`) instead of the row reading `ln.web_paste` and the source. The cuotas
control sits on the row for plain lines and manual plans (convert, edit the count, remove);
statement-owned plans and facturado lines show only the note. The «Compra en cuotas · N
cuotas» superscript leaves the full-price row and «N cuotas» goes in the ⓘ card (reuse
`installmentPurchaseTotalLabel`, shortened to «{{count}} cuotas»); per-cuota rows keep
`3/6 · $270.000`. «Desglosar» (pieces) moves into the row so every surface has it, the
dashboard included (today only the expenses month modal passes `onEditPieces`); pieces stay
off installment lines. Already done in `b00d88ca`: the inline count input next to the
«¿cuántas?» prompt (modal removed), and Delete and convert owned by the row
(`DeleteLineButton`, `CuotasInline`).

- The client copies of rules listed under F4 and F10. Also:
  - `client/src/ccExpensePeriodMonth.ts` ("keep in sync", half dead)
  - `ccExpenseCategories.ts:103-139` (stack order)
  - `fetchers.ts:89-141` (sums rows and rebuilds totals, bug 6)
  - `dashboardCardBreakdown.ts:139-158,256-330` (property gross on the client, mortgage
    matched by name)
  - `ValueTreemap.tsx:34-47`
  - `pages/accountDetail/shared.ts:42-45` (`mayHavePeriodReturns`, already differs from the server)
  - `ProductConfigPanel.tsx:18`, `GroceriesPage.tsx:23`
  - `i18n/index.ts:54-74` and the bucket and category lists in five files
  - `chartColors.ts:280-477` (colours by name substring, special ids)
  - `portfolioDashboardBuckets.ts:5-50` (route table)
  - `App.tsx:127-160` routes duplicate `route_path`; two route deny-lists disagree
  - slug branches in `liabilitiesPageKind.ts`, `LiabilitiesGroupPage.tsx:136-140,485,499`,
    `portfolioNavDashboardCards.ts:54-186`, `PortfolioNavChildDetailCards.tsx:56`,
    `PortfolioNavEntityCardsStrip.tsx:180`, `groupPageChartViews.ts:36-47`
  - `client/src/ccYearlyRollup.ts:52,83`, `ccDailyHistorial.ts:28`
  - the reference-line predicate is written twice (`chartColors.ts:328-332`,
    `ValuationLineCharts.tsx:678-682`)
- The keys/hooks/api triple (56 commits). The `entityKeyLength` magic numbers
  (`displayUnitQueries.ts:45`). The flows filter fields are spelled out six times on the
  client (`hooks.ts:802-870`, `api.ts:370-445`) plus once on the server. There are 27 inline
  keys, some stale (`EntityColorPicker.tsx:35-40`). Invalidation lists disagree (bug 13,
  `mutations.ts:93-131,825`). Mutations live in two files. The `"nw-messages-read"` window
  event is redundant. Errors are swallowed in two places (`fetchers.ts:177`,
  `useGroupInfoConsolidatedTables.ts:72-76`). Redundant polling (`displayUnitQueries.ts:48`,
  `hooks.ts:340`). The client-build reload rides on the price poll. `api.ts:42-110` has two
  error paths.
- `GroupInfoPage.tsx:116-200`, `LiabilitiesGroupPage.tsx:120-190` and
  `DashboardPage.tsx:134-182` share a drifting 70-line block. The loading predicate is
  inlined in about ten files. "Diario waits for its own payload" is written five times.
  Surface ids fall back to `"pending"`.
- There are 18 hand-paired desktop/mobile tables (TaxReturnPage, GroceriesPage,
  MirrorPairsPanelPage, CreditCardSections + CreditCardPurchaseMobileCard with hardcoded
  colSpans), next to the newer responsive row lists.
- Four localStorage pref hooks; a raw `"open"` value written into the JSON surface namespace
  (`PortfolioNavAccountsSummaryTable.tsx:114`); four period unions and three clamps.
- `GroupInfoBase.tsx:30-100`: eight dashboard-only props, two props with no caller, one
  always-true prop.
- The 9-file cycle.

### F13 — Ingest: one receiver framework, one mail fetcher, structured run steps

The ingest route stores each envelope's ref + hash once, applies one duplicate/conflict
rule, and runs dry-run at the request level inside a rolled-back transaction. It returns a
typed outcome with a retry flag, so handlers no longer pick statuses. Mail fetching has one
fetcher (All Mail, DST-safe `SINCE`, ledger, attachments) and one staged-file sender; sources
only declare predicates. Steps return structured results instead of stdout regexes and
decision files. Retire the shell fallback. Inside the server, card sources share one
canonical debt-positive line model, converted from the parser CSV once in ingest. One
resolver maps a document to its account.

- The store-once rule is written five ways with two error channels
  (`bankTransferNotices.ts:452`, `incomingWires.ts:182`, `paymentProcessorReceipts.ts:122`,
  `utilityBillsApply.ts:188`, `merchantPurchaseDocumentApply.ts:74`). `bankAccountBalances.ts:29`
  doesn't compare the payload.
- Statuses are decided per handler from different signals (`ingestHandlers.ts:110-255`). The
  feeder reads `details` (`ingest/src/santander/importPaymentReceiptsMain.ts:56`).
- `apply` is a field inside 13 payloads, with five dry-run strategies
  (`afcCertImport.ts:525,631`, `mortgageSheetPaymentsApply.ts:55,213`,
  `fintualCertImport.ts:296`, `cardStatementApply.ts:156`, `incomingWires.ts:439-443`, …).
- DB ids and one-time options inside a document contract
  (`server/contracts/src/kinds/unemploymentFundDocuments.ts:77,84`). `recheck` serves one task;
  `cc_manual_payment` sits outside `INGEST_TASK_NAMES`.
- `broker.movements` dispatches on `broker === "fintual"` (`ingestHandlers.ts:179`,
  `brokerMovements.ts:104`).
- The loopback/bearer check exists on both sides (`ingestAuth.ts:27,34`,
  `ingest/src/service/feederServer.ts:43,51`). Ports are hardcoded on both sides. The timeout
  table has one entry.
- Seven IMAP fetchers re-implement what `archiveMails` already generalizes; `SINCE` is raw
  (bug 12); mailbox choice varies; `DEFAULT_WINDOW_DAYS = 45` ×6. The generic archiver lives
  in a Santander-named file, and generic MIME helpers in `santanderDocs.ts:100,147`. The
  send → archive loop is rewritten per Main, with `imported/` vs `processed/` drift.
- Runners: `ingest/src/runner/nightly.ts:5` claims parity with `daily-run.sh` (bug 11).
  `runnerScripts.ts:9` uses pgrep as a mutex. Step gates are regexes over child stdout
  (`ingest/src/runner/hourly.ts:32-50`, `steps.ts:73`, matching `console.log` lines in five
  producers). A decision is passed through a file (`runRequest.ts:54`). The Santander gap is
  written three times with two values (`ingestRunPolicy.ts:95`, `ingest/src/runner/runRequest.ts:19`,
  `ingest/src/runGuard.ts:14`). There are 44 pass-through root npm scripts. A new nightly
  input spans about ten files.
- Canonical card kinds are converted back to bank and parser shapes: the sign round trip
  (`cardListingLines.ts:18`, `ccPaymentLines.ts:81,85`), every source turned into
  `CcStatementCsvRecord` (`santanderStatementImport.ts:119`, `ccWebPasteParse.ts:145`,
  `demoData/render.ts`), and `card.parsed_statements` as a second kind for one concept.
  Contract enums are remapped (`cardListingLines.ts:6`).
- Five account resolvers for documents (`bankAccountMovementsApply.ts:31,37`,
  `santanderAccountMap.ts`, the AFC payload `account_id`, `liveAfpUnoAccountId`).
- `ingest/src/grocery/stagedReceipts.ts` must know the server's ownership rule.

### F14 — One scheduler kernel, one source table, one config module

One scheduler kernel provides wall-clock slots or intervals, suspend detection, a network
grace period, a bounded retry budget, an in-flight guard, and enabled/awake gates. Sync
sources become one data table from which the union type, arrays, status rows, schedule
and runner are derived, with one generic business-day publisher schedule
(`{publishHour, lagBusinessDays}`). There is one outbound fetch helper with policy (UA,
timeout, decode, gate) and one typed config module that parses each env var once with one
truthiness rule and a defined default order. A deployment profile is injected at boot
instead of demo checks in leaf modules. Job kinds own their dispatcher, resources and
ingest-kind mapping.

- There are two wake/retry implementations (`globalSyncSchedulerPolicy.ts:17-79`,
  `liveMarketQuotesSchedulerPolicy.ts:13-58`) and two scheduler shells
  (`globalSyncScheduler.ts:239-311`, `liveMarketQuotesScheduler.ts:64-131`). Four wake
  strategies run on one machine. Two 30 s intervals drive one queue
  (`ingestRunScheduler.ts:46`, `jobQueueExecutor.ts:33`). The backfill and the dimming check
  ride on the quotes tick.
- Each sync source is named in at least five places (`globalSyncStale.ts:88,105,186,414-447,620-770`,
  `syncSourceSchedule.ts:326`, `globalSyncAll.ts:1337`, a CHECK constraint).
  `globalSyncAll.ts` is 1,414 lines and imports 35 modules. `shouldRunSyncSource` is a
  wrapper.
- The SP schedule is written twice (`afpUnoOfficialSync.ts:62-110` ≡ `afcCicSeries.ts:218-268`);
  publisher lag three times (`globalSyncStale.ts:246-262,545-570,584-596`); the 18:00 constant
  three times (`afcCicSeries.ts:38`, `afpUnoOfficialSync.ts:37`, `fintualPublishDate.ts:10`),
  with a per-source `if` map (`globalSyncStale.ts:599-603`) and per-source state fields.
- Fetch boilerplate is repeated in eight sync modules, with raw `fetch` calls, duplicate
  Yahoo UAs and URLs, and SP fetch twins (`afcCicSeries.ts:134-150`, `spAfpFundUnits.ts:136-150`).
- `globalSyncAll.ts:972-996`: UF from SII when BCentral is incomplete, with no provenance,
  and swallowed errors. A dead guard (`sbifSyncDb.ts:185-199`). An ignored option
  (`sbifMonthlyPublication.ts:58`). `sbifApiGate.ts:25-84` swallows errors, sleeps
  in-process, and keeps its state in a file.
- About 65 env vars are parsed by five or more helpers (`globalSyncScheduler.ts:94-104`,
  `liveMarketQuotesConfig.ts:7-25`, `sbifApiGate.ts:44`, `serverLog.ts:12-20`,
  `backgroundJobsEnv.ts:22`, `usageLog.ts:53`). "Off" is spelled four ways. The umbrella list
  drifts (`backgroundJobsEnv.ts:14-20`). The demo and background defaults race on call order
  (`index.ts:55-60`). Some flags are read once, others re-read `.env` live.
- Demo checks are spread through leaf modules (`demoMarketActivity.ts:17` in every scheduler,
  `globalSyncStale.ts:193,767`, `afpUnoOfficialSync.ts:47`, `afcCicSeries.ts:208-210` vs
  `DEMO_SYNC_DISABLED_SOURCES`).
- The job-kind ↔ ingest-kind mapping is written four times (`ingestRunScheduler.ts:159-167`,
  `jobQueueExecutor.ts:52-58`, `jobQueueView.ts:69,121,135`, `jobQueue.ts:23-24`).
  Resource strings are duplicated. `max_attempts` is never read. The executor depends on the
  ingest flag (`jobQueueExecutor.ts:104`) and uses `if (isIngestJob)` despite a dispatch
  field (`:95-96`). Run extras touch four places and import domain applies
  (`ingestRunScheduler.ts:22-24,120-136`). `sweepLostIngestRuns` still runs for pre-queue
  rows. There are stale comments (`ingestRunScheduler.ts:264`).
- Seven middlewares each classify requests their own way (`apiRequestsInFlight.ts:46-51`,
  `usageLog.ts:244-252`, `liveInputsHeader.ts:19-23`, `jsonResponse.ts:141`,
  `httpSecurity.ts:51-52`, `demoAnalytics.ts:190-196`, `index.ts:103-105`). Untyped
  `res.locals` side channels (`jsonResponse.ts:126`, `liveInputsHeader.ts:28,42`) make the
  middleware order load-bearing. The serializer sets the live-inputs header (`jsonResponse.ts:3,108`).
- The warmers re-list client queries and route strings (`visitedPagesWarm.ts:56-205`,
  `rentabilidadDailyWarm.ts:23`); `usageDb.ts:18` applies a migration outside the runner.
- `client/src/useLiveQuotesStampInvalidation.ts:34-35` (see F12).

### F15 — Legal parameters as one dated source; the demo calls the real writers

Put the IGC and IUSC tables, the caps, the AFP/AFC/health/mandatory rates, the IMM, the
independent contributions and the reajuste rounding in one leaf module or table. One
reajuste service (`ipcReajustePct`, `decemberReajuste → {toMonth, provisional}`) lives with
`siiOfficialIpc.ts`, and the F22 identities live in one place. The demo generator
computes with that source, writes its Previred parameters from it, and calls the real
writers and rules (`commitMortgagePayment`, `derivedPayByIso`, `billingMonthContainingPurchase`,
the key builders, the Buda wallet by key, the series-key helpers).

- The demo copies rules:
  - pension caps ×2 (bug 9)
  - payslip arithmetic (`simulate.ts:1283-1316` vs `payslipChecks.ts:105-133`)
  - AFP rates (`simulate.ts:322`, `render.ts:305-309`)
  - IGC (bug 10, `simulate.ts:596`)
  - IUSC with a year clamp (`simulate.ts:311`)
  - honorarios rates (`:582-588`)
  - AFC rates three ways
  - `cardPayBy` (`:304`) and `closeForPurchase` with the Santander rule for every card (`:519-522`)
  - `writeMortgage` hand-writing ledger rows (`generate.ts:256-329`) with hardcoded insurance (`:322-323`)
  - `MORTGAGE_MERCHANT` (`:184`) tied to the lender list
  - the Buda wallet without its key (`generate.ts:94`)
  - legacy keys (`:118-119`), literal series keys (`simulate.ts:599-600`), the UF→IPC
    identity (`generate.ts:167-183`)
  - a third payslip writer (`:225-254`) and AFC notes (`:356-384`)
  - hardcoded values (`generate.ts:120-128,189,386,418`), year fallbacks (`simulate.ts:315,1277`)
- The IPC reajuste is written six times with different rounding (`cryptoTaxGains.ts:62-82`,
  `usdFxTaxGains.ts:151-160`, `art107TaxGains.ts:65-111`, `foreignShareTaxGains.ts:69-117`,
  `f22AppEstimates.ts:24-26,74-75`, `payrollTaxYear.ts:79-82`). `round1` ×4. The
  provisional-year test is written four times.
- The F22 identities exist twice (`siiF22Compacto.ts:72-89`, `f22Draft.ts:111,548`).
- "Taxable pay" and "health up to 7%" are decided three times (`payslipChecks.ts:105-133`,
  `payrollTaxYear.ts:47-62`, `payrollBreakdown.ts`). The health rate is defined twice
  (`payrollTaxYear.ts:20`, `payslipChecks.ts:43`), and so is the mandatory pension rate
  (`payslipLineKinds.ts:92`, `payslipChecks.ts:44`).
- `fx_daily_bcentral` is read under two meanings (`usdCashTaxLotEvents.ts:62-72` vs
  `fxObservadoFrame.ts:18-56`, plus `foreignShareTaxGains.ts:89`).
- `f22Draft.ts:49,52` and `f22DraftPayload.ts:10` import parsers and engines for a helper
  or a date. `siiF22Compacto`/`siiInformedDj` are document decoders that belong in ingest.
- `cryptoTaxGains.ts:71` taxes only Buda-funded coins.
- There are two bill-kind vocabularies (`realEstateExpenseMerchants.ts:3-11` vs
  `utility.bill` services) with a translator. `realEstateExpenseMerchants.ts:43` uses
  undocumented reverse containment. `upcomingPayments.ts:434-439` re-expands `months_covered`.
  `upcomingPayments.ts:40,465-680` owns recurring CRUD inside a read aggregator, and
  recurring payments are split across five modules.

### F16 — A broker adapter

`{cashAccountId(currency), equityAccountId(ticker), planDeposit, dividendPairingWindow,
splitHandler}`, with deposit-from-mail and dividend pairing written once against it.

- Deposit-from-mail is written twice (`racionalEmailImport.ts:145-207`, `fintualEmailImport.ts:260-288`).
  Dividend pairing exists per broker (`racionalMovementsImport.ts:517,547`,
  `brokerDividendStatementApply.ts:102`). `fintualRow`/`racionalRow` are near copies
  (`brokerNotificationsApply.ts:37-103`). There are broker branches
  (`brokerNotificationsApply.ts:115-182`). The ±5-day window is a constant ×4.
  `brokerSplitNotifications.ts:77-83` couples to Racional and hardcodes the 7 days.
  `incomingWires.ts:31,44,70` depends on the Fintual planner. `fintualEmailImport.ts:67-73`
  holds a regex table of holdings.

### F17 — A matching kit

One Chile-day module (from F7), one one-to-one pairing helper (nearest day, twins in order,
ambiguity reported), and one table of match windows per relation, so each relation has a
single matcher.

- Day windows per source pair: ±1, ≤4, 0..5, 0..7, −3..+5, ±2 days (`ccOpenWebPastePdfReconcile.ts:295`,
  `ccTruncatedMerchantDedupe.ts:60`, `ccFeedMirror.ts:43`, `ccPaymentMirrors.ts:45`,
  `ccPlantedPayments.ts:39`, `ccRecurringPendingLines.ts:20`, `ccFacturadoFinancingAuto.ts:173`,
  `ccManualInstallmentStatementReconcile.ts:288`), each with its own money equality.
- Internal-transfer gaps of 7/5/8/14 days (`flowsDepositsReconciliation.ts:205`, which runs
  its own pairing; `movementMirrorPairs.ts:97`; `flowsCheckingGastos.ts:523,832`;
  `expenseDepositLinks.ts:619`).
- Mortgage cuota ↔ card line is paired twice (±14 days stored vs 0–3 days at read time;
  `expenseDepositLinks.ts:35,727`, `mortgagePaymentCardMatch.ts:27`).
- `ccRecurringPendingLines.ts:33-45` copies `recurringPaymentMatch.ts:118-164` and diverges.
  The recurring matcher is fed different candidate sets (`upcomingPayments.ts:476-477`,
  `recurringLineNames.ts:33`).
- Receipt window and tolerance are written twice (`paymentProcessorReceipts.ts:355,433`,
  `merchantExpenseNotes.ts:50-52`). `ccCrossImportDedupe.ts:120-126` "mirrors"
  `ccInstallmentPurchaseTotalLines.ts:123`; `ccInstallmentPaymentGastosLines.ts:100` copies
  the stem logic.
- Dedupe keys are built independently (`ccDedupeKey.ts:16` plus Python,
  `santanderStatementImport.ts:47,87,166`, `#dupN` written in four places and parsed in one).
- `utilityBillsApply.ts:79` relies on the +0..+2 window in `realEstateExpenseMatching.ts:24-25`.

### F18 — Separate runtime from repairs

Move the Fintual runtime modules from `server/scripts/` into `server/src`. Move applied
one-offs, the `src` modules only they use, and their npm entries out of the typechecked
tree (into an archive folder, or delete them; git keeps the history). The remaining
document-decoding scripts (CMR, SII, Buda, CMF, MACH) become ingest decoders that send kinds.

- `globalSyncAll.ts:89,104,115` and `globalSyncStale.ts:57` import `server/scripts/fintual*`.
- At least 18 self-declared applied one-offs and about 15 scripts with no references. The
  `/private/tmp/…/scripts-ingest-audit.txt` table from this pass lists last commits and
  references; regenerate it before acting.
- Stale npm entries, including `backfill:additional-card-no-cuenta`, which tags `no_cuenta`
  although migration 217 replaced it with `additional_card` (`backfillAdditionalCardNoCuenta.ts`
  has no importer).
- `src` modules used only by scripts: `pensionCertificateChain`, `ccBilledCuotasIdentity`,
  `creditCardPerformancePl`, `ccParsedCommaCsv`, `equityBolsaSantiagoEod`, `siiF22Compacto`,
  `ufSiiDailyPath`. `measure-pasivos-tick.ts` imports `src/index.ts`.
- Scripts write the DB outside the ingest API (`import-cmr-statements`, `import-sii-tax-year`,
  `import-buda-trade-details`, `import-cmf-rn-composition`, `build-mach-account-from-mails`,
  `rebuild-checking-gap-from-mails`, `apply-mach-app-history`). Two scripts hardcode
  account ids.
- Every domain refactor drags one-offs along (`188e6cb0` edited 11 of them).

### F19 — Delete what nothing uses

Do this after F1–F18, re-checking callers with grep (scripts and tests included).

- **Valuation:**
  - `MergePairOpts` (`valuationTimeseries.ts:307-401,856-863,989-1200`)
  - the SPY/VEA branch (`brokerageEquityMtm.ts:230-253`)
  - `accountHistoricalMarkClpAtYmdUncached`
  - unused parameters (`cuotaLedgerAccounts.ts:31`, `valuationTimeseries.ts:130`,
    `accountValue.ts:48`)
  - the alias `isFintualCertV2ValuationNotes`
  - pass-throughs `applyLiveCloseToCurrentMonthPerfRows` and `patchLiveAfpMarksOnPoints`
    (misnamed), and its twin
  - test-only helpers: `computeLatestDisplayedEquityClp`, `computeEquityMtmClpDisplaySync`,
    `computeCryptoMtmClpCachedLive`, `computeCryptoMtmClpDisplaySync`, `rates.ts:180`
  - `accountPosition.ts:309-314` (an assert that only reads)
  - the dead card dispatch and the doubled stored read in `accountTodayValue.ts:159-183`
- **Infra:**
  - `setAggregationCached`
  - the dead deletes
  - `resetUsageDbForTest`
  - test-only `inFlightApiRequests` and `stopGlobalSyncScheduler`
  - five unused `heavyWork` labels (and the registry enforces nothing)
- **Nav:**
  - the dead `listAccountsForGroupTab` branches (`valuationTimeseries.ts:2094-2124`)
  - `accountBelongsToDashboardBucket` (test-only)
  - a duplicate `getDashboardLayoutCards` call and its unseeded fallback
  - the legacy subgroup surface
- **Cards:**
  - `ccStatementsPayloadForAccount`, `ccInstallmentPlanTailClp`, `CC_ISSUER_SLUGS`
  - exports used only in their own file: `postCloseLiveBalanceAdjustmentsClp`,
    `announcedCloseIsoForBillingMonth`, `openMonthFacturadoTotalClp`,
    `cuotaPurchaseLinesClpByBucketMonth`, `facturadoTotalClpForStatementSlot`
  - test-only `ccUsdRevaluationCostClpByDate`, `insertLineSplits`, `lineMatchesGastosPeriodMonth`
  - pass-throughs `SANTANDER_CC_IMPORT_REDIRECT_LAST4`, `periodToIsoForBillingMonth`,
    `paymentBillingMonth`
  - the `annual_interest_pct`/`schedule_offset_months` columns the server always sets to 0
    (`CreditCardSections.tsx:180-204`, `CreditCardPurchaseMobileCard.tsx:77-94`)
- **Flows:**
  - `installmentLedgerTotalForIdentity`, `flowsDepositsNetInPeriodByAccount`,
    `loadCheckingExpenseRefundMovementIds`, `listMovementDividendDetails`
  - wrappers `countsTowardCcExpenseTotals`, `primaryCreditCardExpensesGroupSlug`
  - the script-only `matchCardReimbursements` in a request-path module
  - the server-side English `CATEGORY_LABEL` (`flowsDeposits.ts:58`) and Spanish units labels
    (`movementUnitsPolicy.ts:47`), which move to i18n
- **Domain:**
  - `pensionLedgerShape.ts` `factor` (always 1)
  - `afcCertImport` `replace_excel_rows`/`drop_movement_ids`
  - `jobQueue` `max_attempts`
- **Client:**
  - `chartMovingAverage.ts`
  - `brokerageGroupLabel` and `dashboardBucketLabel` (AGENTS.md still recommends the first)
  - `valueMapReadyForUnit`, `RAIL_TILES`, `DASHBOARD_TILE_ORDER`, `BILLS_CC_EXPENSE_SLUG`
  - `groupTabAggregation.ts`
  - `collectNavBucketCoverageKeys` and `ccExpenseCategorySlugAtLevel` (test-only)
  - `cardMainBalanceFromMetrics`, `titleBalanceDeltaNumberFlowParts`
  - the identity function in `flowsDisplay.ts:8`, the duplicate `mutations.ts:29-38`, the
    twin `ccExpenseLineBuckets.ts:77,83`
  - the legacy cache sweeps
  - the three-place eager chart registration (`chartsBundle.ts`, `lazyCharts.tsx`)
- **Ingest:**
  - `racional/steps.ts:244` `rowKey` (pass-through)
  - the dead test file `ccWebPastePdfRowsMatch.test.ts`
  - the shell runner leftovers (`record-daily-run.ts`, `record-email-run.ts`,
    `daily-run-ran-recently.ts`, `run-lib.sh`, two timed plists) once F13 retires the fallback

### F20 — Parts and links on a flow, and the behaviour changes of the flow model

**Unlike F1–F19, this changes behaviour**, so it gets its own rehearsal and is listed apart
from the bug fixes. It comes after F4–F6 (or the netting rule becomes a third copy), F9 step 3
(the flow id) and F17 (the pairing helper).

**Parts.** A flow may have parts, each with its own kind, amount and category, adding up to
the flow (fail fast otherwise). They replace three mechanisms:
- a user's pieces of a line (`cc_expense_line_splits`, «Desglosar»);
- the mortgage dividendo's split: amortización is an internal transfer into the property,
  interest and insurance are spending (today `mortgage_parts` and `flowsMortgageCarrying`);
- the deposit matcher's splittable reserva pool.

**Links.** One table `(flow_id, kind, counterpart, amount)` for what a flow points at: the
deposit a card line or checking debit funded, the mortgage cuota it paid, the facturado a
plan financed (`cc_facturado_financing_links`), the purchase a refund annuls. It replaces
`expense_deposit_links` and the two pairings of mortgage cuota ↔ card line (±14 days stored,
0–3 days at read time). The deposit matcher's pool includes card lines as well as checking
debits; the one-claim-per-deposit rule stays, with the claim key on the deposit's flow.
A link's amount defaults to the whole flow, and a flow's links never add up to more than it.

**Data surgery: the cuenta de ahorro.** The spreadsheet only had monthly totals into the
cuenta de ahorro, and `cuenta_ahorro_deposit_splits` split each month into family and own
pesos. Each split month becomes two real flows, and the table goes:
- the family part: a flow from outside (family) into the cuenta de ahorro, on the month-end
  date (the only date recorded);
- your part: a flow from checking into the cuenta de ahorro. If a real cartola debit is
  linked to it today, that debit becomes this flow, re-pointed to the cuenta de ahorro, and
  the synthetic mirror (`checking_gap_deposit_mirrors`) is dropped. Only a month with no
  cartola keeps its mirror, as a real flow.
- A month funded entirely by one side gets only that side's flow.

Report-first script on a copy of the real DB; check that every month's total, the ahorro
balance on every date and the checking balance on every date are unchanged.

**Instrument events.** `equity_splits` becomes `instrument_events` (kind, instrument, date,
ratio, and for a spin-off the new instrument and the cost-basis share). Share counts, holder
positions and tax lots derive unit changes from it; the per-holder `stock_split` movements
are deleted, with every holder's share count checked unchanged on every date.

**Behaviour changes:**
- **Cost leaves P/L and spending.** Broker fees, the AFP commission, card financing charges
  and plan interest are cost: not P/L, not deposits, not spending. Each account gets a cost
  figure (the sum of its cost flows); a card's P/L becomes 0 on ordinary days. On the Expenses
  page cost is its own total beside spending («Coste financiero»), not inside it. On the flows
  overview cost is counted under expenses, so `cash_unexplained` stays 0.
- **Payroll goes through the pre-tax account** (the «Pre-tax» bucket under Efectivo). The
  pension cotización and AFC become internal transfers, so net worth sees the gross pay as
  income and the retirement group sees the cotización as a deposit. Tax and health are
  spending. The payslip expense lines (`payslipExpenseLines.ts`) and their add-back to income
  in the overview become ordinary flows out of the pre-tax account.
- **Card-funded capital flows are dated on the card line's day.** The cash bucket is checking
  and savings minus the linked cards' owed (`cashNetOfLinkedCreditCards`), so a card purchase
  leaves the bucket on the purchase day; paying the card is internal. A card-funded transfer
  is a capital flow only when its destination is outside the bucket the card nets in: into
  MACH nothing counts as capital (the hand-categorised top-up lines go away); into brokerage
  it is a deposit on that day.
- **Opening balances** stop counting as deposits wherever they did.

Not yet verified: today card flows are kept out of `/flows/deposits` and the deposits
reconciliation, and the dating rule above is derived from the bucket frame, not from every
reader. Rehearse on a real-DB copy: the cash bucket's daily P/L stays 0 on a purchase day,
`cash_unexplained` stays 0, and every other change in payloads is one of the changes listed
above.

## Special cases that the redesign keeps

These encode real external facts and stay, documented where they are:
- Per-chain grocery card rules (`storeReceiptApply.ts:204-247`).
- The Santander 14:00 posting cutoff and forward-dated rows.
- The SP and Fintual publication hours (as one constant set, F14).
- The SII base-change bridge in the IPC reajuste (F15).
- The Chrome download capture.

## Suggested order for step 4

**Safe now, independent of the sequence** (no identity or write-path change): the label
change («N cuotas» in the ⓘ card, no superscript on the full-price row), «Desglosar» in the
row, the bug 3 fix (Delete is now reachable from the dashboard row) and the bug 13
invalidations.

Then, with F1's dependency check first so later moves can't reintroduce cycles. Each step
leaves tests green on its own, and every step is proven on a copy of the real DB with
before/after payloads (bundles, flows overview, expenses, card ledgers, group and daily
series). Tests use synthetic fixtures only (`cd server && npm run test`).

1. F7 formats, F8 contracts/DTOs (the foundations nearly everything else imports).
2. F2 cache registry (removes the infra → domain edges and bugs 4, 5, 16). New reads register
   their dependencies from here on.
3. F3 account profile, then F5 conversion, then F6 P/L kernel.
4. F4 nav tree.
5. Expenses and cards, in this order:
   1. The F9/F10 audit (one table, shared).
   2. F9 steps 1–2: the typed key module and the provenance columns.
   3. F10: the purchases module (read side), the line classifier with the stored `kind`, the
      facturación module, issuer rules as data.
   4. F11: the card-line write funnel and the pure read pipeline, then conversion keeps the
      line (bug 17).
   5. F17: the pairing helper and the window table.
   6. F9 steps 3–5: the flow, evidence and outside-party tables, adoption on arrival,
      deleting the movers.
      Besides the payload comparison, compare every assignment (category, «Único», note, big
      group, split, link) one by one against what the current carry code produces; each
      difference is listed as a bug or an intended improvement.
6. F12 client (once the server sends the shapes), including the expense row capability flags.
7. F13 ingest, F14 schedulers/config, F15 legal params and demo, F16 brokers.
8. F20: parts and links, the cuenta de ahorro surgery, then the behaviour changes (cost out of
   P/L and spending, instrument events, the pre-tax account, card-funded capital flows, opening balances), each
   with its own rehearsal.
9. F18 scripts, F19 deletions.
10. Extras: Comments, then Tests.
11. Step 5: re-run the area reviewers, the dependency graph and the full test suites.

## Execution plan (2026-11-07)

### Where the work runs

- **Integration branch `untangle`**, cut from `main` at the commit that adds this file. Each
  stream works in its own git worktree on `ut-<stream>`, branched from `untangle`, and
  is merged back into `untangle` once its checks pass. `main` only moves at wave boundaries:
  a wave is merged to `main` when `untangle` is green and a real-DB rehearsal (where the wave
  needs one) shows only the changes the wave intended. Pushing `main` deploys to the home
  server, which snapshots the database first.
- **This laptop has no live database** (`server/data/nw-tracker.db` here is a 1,4 MB copy
  from 2026-10-31; the real one and its daily snapshots are on the home server). Unit tests
  run on the synthetic Vitest person. Every «byte-check on a copy of the real DB» step needs a
  snapshot copied from the server first (`scp` the newest `server/data/snapshots/*.db`, open it
  with `BACKGROUND_JOBS_ENABLED=0 NW_TRACKER_TEST_DB=…`).
- **Checks every stream runs before merge:** `npm run typecheck` (root; includes
  `check:conventions`), `cd server && npm run test`, `npm run test -w nw-tracker-client`,
  `npm run test -w nw-tracker-ingest`, `npm run test:python -w nw-tracker-ingest` when Python
  moved, and `node scripts/check-deps.mjs` once F1 lands. A worktree needs `npm ci` once
  (the root postinstall applies the Recharts patch) and generates its own test DB on the
  first server test run.
- **Conflicts are avoided by file ownership, not by luck:** each stream's brief names the
  folders and files it owns; a stream that needs a change in another stream's files asks for it
  (a one-line note in its report) instead of making it. Streams in the same wave own disjoint
  files.

### Waves

**Wave 1 — independent areas, in parallel (5 streams).** Disjoint files; none depends on another.

| Stream | Fixes | Owns | Model |
|---|---|---|---|
| `core-formats` | F7 (module + server callers), F1 (dependency-check script added to `check:conventions`, baseline = today's graph, forbids new core→domain edges and new cycles) | `server/contracts/src/formats/**`, `server/contracts/data/*cases.json`, `scripts/check-deps.mjs`, the server callers it migrates (`chileanNumber`, date/month/RUT/accent helpers, merchant normalizers, `ccYearMonth` → core) | opus |
| `infra-schedulers` | F14 (scheduler kernel, sync-source table, fetch helper, config module, deployment profile, job kinds, one request classifier) | `globalSync*`, `liveMarketQuotes*`, `yahooPriceStream`, `jobQueue*`, `ingestRun*`, `dbBackupScheduler`, `dashboardCacheWarmer`, `visitedPagesWarm`, `rentabilidadDailyWarm`, `syncDimmingWatch`, `backgroundJobsEnv`, `demoMode*`, `demoMarketActivity`, `httpSecurity`, `usageLog`, `apiRequestsInFlight`, `liveInputsHeader`, `jsonResponse`, `index.ts` middleware order, `afpUnoOfficialSync` / `afcCicSeries` / `fintualPublishDate` schedule parts, the market sync fetchers | opus |
| `ingest-boundary` | F13 except the canonical card-line model (that is `cards-identity`, wave 3): receiver framework in `routes/ingest.ts` + `ingestHandlers`, one mail fetcher, structured step results, retire the shell fallback, ingest callers onto the formats module once `core-formats` has merged (else keep the ingest copy and leave a note) | `ingest/**`, `server/contracts/src/{kinds,tasks,client,runs}.ts`, `server/src/ingest*.ts`, `server/src/routes/ingest.ts`, the `*Apply.ts` receivers' store-once/dry-run plumbing (not their domain logic) | opus |
| `domain-legal-demo` | F15 (legal parameters module, reajuste service, F22 identities once, demo calls the real writers), F16 (broker adapter) | `f22*`, `art107*`, `*TaxGains`, `taxLots`, `payroll*`, `payslip*`, `siiOfficialIpc`, `demoData/**`, `broker*`, `fintual{Email,Cert,Wallet,Withdrawal}*`, `racional*Import`, `incomingWires` | opus |
| `scripts-cleanup` | F18, plus the part of F19 that is dead today (no caller anywhere, verified by grep over `server/`, `client/`, `ingest/`, tests and `package.json`) | `server/scripts/**`, `server/package.json` scripts, `client/src/chartMovingAverage.ts`, `server/src/{backfillAdditionalCardNoCuenta,rentasEsporadicas}.ts`, the script-only `src` modules named in F18 (move, don't delete) | sonnet |

**Wave 1 status (2026-11-07): merged into `untangle`.** All five streams landed (scripts-cleanup,
domain-legal-demo, core-formats, infra-schedulers, ingest-boundary, in that order), each merged
with the previous ones and re-checked: typecheck + conventions + check-deps ok (baseline
rewritten once for the four files the wave moved or created inside the existing cycle),
contracts 108, client 503, ingest 481, Python ok, server 3017 passing with only the two fragile
tests failing (see «Notes between streams»). Not merged to `main`; `main` holds only the plan
docs. Before the wave-1 merge to `main`: the deploy notes under «Notes between streams» (strict
env parsing, migration 269, retired shell runners and plists, ingest + server deploy together).

**Wave 2 — the core, mostly serial.** Starts when wave 1 has merged into `untangle`.

| Stream | Fixes | Notes | Model |
|---|---|---|---|
| `cache-registry` | F2 | Touches every writer's invalidation call; runs alone first. Bugs 4, 5, 16. | opus |
| `valuation-core` | F3 → F5 → F6, in that order | One stream: the account profile, then quantity × price × convert with `rates.ts` as the one conversion, then the P/L kernel. Bug 1. Needs a real-DB snapshot for the byte-check. | fable (design) with opus for the mechanical migrations |
| `nav-tree` | F4 | Overlaps `valuation-core` on `valuationTimeseries.ts`, `dashboard*`: run after F3 merges, in parallel with F5/F6, owning the tree, nav, dashboard and group payload files. Bug 6. | opus |
| `contracts-dtos` | F8 | Shared DTOs with `schema_version`, one client cache helper, JSON Schema for the Python outputs. Parallel with the above (owns `server/contracts/src/dto/**`, `client/src/types/**`, `client/src/queries/*Cache.ts`, `ingest/python` schema checks). | opus |

**Wave 2 status (2026-11-07): merged into `untangle`.** Order landed: `contracts-dtos` (73fdcf25), `cache-registry`
(f42ff786), `valuation-core` step 1 / F3 (b025f118), steps 2+3 / F5+F6 (d93f611b), `nav-tree` (844694fb). Final
checks on the merged branch: typecheck + conventions + check-deps ok (largest cycle 169 → 99 files, 205 → 144 files
in cycles; baseline rewritten at each shrink), contracts 113, client 509, ingest 481, Python ok, server **3028 passing,
0 failing** (F6 made the two fragile tests deterministic). Every stream proved itself on a copy of the real DB
(dumps of 100–490 payloads before/after). Not merged to `main`.

Behaviour changes accepted in wave 2 (each measured on the real copy; the user has not reviewed them yet):
- F2 `9dc088b5`: reads no longer write. The cuenta-de-ahorro split mirrors and the expense deposit links were
  deleted and re-inserted on every read (ids moved, the lines just built missed their synthetic deposit links,
  every read dropped every cache). Keeping the rows moves `pct_total` / `pct_year` on 3 accounts and the
  Inversiones card, one flows month's P/L and the liabilities daily overlay. Revert = old figures + a cache
  that drops on every read.
- F5 bug 1 and its sibling: UF series convert every flow per event (the five window-end copies are gone) and
  the ledger-cash UF closes are values in UF, not pesos. UF figures only.
- F5 (c): card payments in the dollar flows overview convert at the buy rate like every other flow (they used
  the mid): up to US$22 a month, Σ|cash_unexplained| slightly down.
- F6 item 5: `stock_units_inflow` now reads transfer legs too (one stock's split shares, the two AFP fund-switch
  credits); no value or P/L moved.
- F4 bug 6: `totals.liabilities_usd` is the Pasivos root's own dollar total (was always 0).
- F8: the App Store receipt processor slug is `apple_app_store` on the wire (`app_store` was a runtime rename).
- F2/F3/F4 added migrations 270 (`mark_input_changes.kind`, write-log triggers on every cached table), 271
  (`account_roles`, seeded from today's import keys and tree placement), 272 (role columns on `portfolio_groups`,
  filled from today's slugs). The seed is a no-op on the real copy.

**Wave 3 — flows and cards, serial with one parallel audit.** Starts after wave 2.

1. `audit` (read-only, sonnet): every reader of lines and plans, what each needs. **Done
   2026-11-07: `docs/untangle-audit-line-readers.md`** — 109 readers (63 card-line, 13 plan,
   9 loader consumers, 24 checking/income/deposit). The module must offer nine views: debt
   events; billed/open-cycle lines with a `source_kind` stamp; expense lines (Total and Por
   cuota, checking without the plan overlay); plan schedule; payment evidence; financing and
   proxy filters; a `findLines` merchant/amount search for the matchers; checking bank
   movements plus capital events; and the write funnels. About 40 of the 63 line readers need
   only a flow view plus an id. Raw-table readers: the importer and the
   dedupe/reconcile/re-key family, the plan writers and the payment↔line join on
   `parser_row_id`, the payment-evidence and traspaso-link readers, and the checking importers.
   Only three plan readers want a plan with no line. Some rows were classified from SQL
   snippets rather than function bodies (marked in the Src column) — verify before building.
2. `flow-identity-1` (opus): F9 steps 1–2 — typed key module, provenance columns.
3. `cards-rules` (opus): F10 — purchases module, line classifier with the stored kind,
   facturación module, issuer rules as data.
4. `write-funnels` (opus): F11 — card-line funnel, pure read pipeline, conversion keeps the
   line (bug 17), the three cartola apply paths → one. Bug 3.
5. `matching-kit` (sonnet): F17 — pairing helper and window table, each matcher moved onto it.
6. `flow-identity-2` (fable): F9 steps 3–5 — flow, evidence and outside-party tables, adoption
   on arrival, delete the movers. Bugs 2, 8. Full assignment-by-assignment comparison on a
   real-DB snapshot.
7. `cards-canonical` (opus): the canonical card-line model from F13.

**Wave 4 — client and behaviour changes, in parallel.**

| Stream | Fixes | Model |
|---|---|---|
| `client` | F12 — server sends the shapes the client derives, resource definitions, one page-data hook, one column table, `usePersistedPref`; the 9-file cycle. Bug 13. | opus |
| `flow-model` | F20 — parts, links, the cuenta de ahorro surgery, instrument events, then the behaviour changes one at a time (cost out of P/L and spending, the pre-tax account, card-funded capital flows, opening balances), each rehearsed on a real-DB snapshot | fable |

**Wave 3 status (2026-11-08): merged into `untangle`.** Order landed: `matching-kit` (22d66d66, partial — the window
table everywhere, `pairOneToOne` on 3 of ~9 matchers), `flow-identity-1` (c0170dd1; F9 steps 1–2: `expenseKeys.ts`,
the generated `cc_statements.source_kind`, structured `deposit_match`, `expense_entries.merchant`, migrations 273–275;
the movement provenance deferred), `cards-rules` in two parts (a43ac528, ce006bcf; F10 complete: `server/src/cards/**`
with every purchases view, `facturacion.ts`, `lineKinds.ts` + stored `cc_statement_lines.kind` (migration 276),
`lifecycle.ts`, issuer data, `bankDescriptions` + `owner_identity` (277), `contracts/flowKinds.ts`; raw-table readers
down to the writers), `write-funnels` (c5ab5c57; F11: `cards/lineWrites.ts` + `lineWriteSession`, `movementWrites.ts`,
`expenseAssignmentWrites.ts`, `expenseLinkSync.ts`, `source_line_id` (278), the declared `EXPENSE_LINE_STEPS` with a
no-write guard, `writeHandler` / `InputError`; bugs 3, 15, 17), `flow-identity-2a` in two parts (aa97230e, 6cd33793;
F9 step 3: `flows`, `flow_evidence`, `outside_parties` (279), every assignment table on the flow — refunds, income
overrides, big groups, parts, links (deposit, bill, financing), notes, categories (280–289); bugs 2, 8),
`flow-identity-2b` (d01d49db; F9 steps 4–5: `flows/flowAdoption.ts`, `flowRetirement.ts` (290), evidence kinds (291),
the re-key movers deleted), `cards-canonical` (F13's card part: `contracts/cards/canonicalLine.ts`, one conversion per
source, `card.statement` v3 with `card.parsed_statements` v2 accepted one release, `cards/documentAccount.ts`,
fingerprints over stored rows (292)). Final checks: typecheck + conventions + check-deps ok (largest cycle 74 → 71
files, 111 in cycles), contracts 126, client 475, ingest 489, Python ok, server **3216 passing, 0 failing**.

**Wave 4 status (2026-11-08): merged into `untangle`, F20 stopped early by design.** `client` (3267eeea; F12: the
server sends every shape the client derived — `expenseLineShapes.ts`, `can_*` flags, nav labels / tickers / units
kind, `has_period_returns`, `loan_account_id`; `queries/resources.ts`, `usePortfolioPageData`, `ColumnTable`,
`usePersistedPref`; the 9-file client cycle gone; bugs 6, 13). `flow-model` (1abe29a1; one change: the mortgage card
match reads the stored cuota link) — every other F20 change is blocked on data decisions, see «Notes from waves 3–4».

Behaviour changes accepted in waves 3–4 (measured on the real copy; the user has not reviewed them yet):
- F11: re-uploading an already-imported cartola month no longer merges extra rows (the count-based replace rule on
  every path); `replaceMonth` is `force_reimport`.
- F9 step 3: 7 redemptions in the deposits reconciliation are `resolved_internal_transfer` (mirror-merge from-legs
  out of the cuenta de ahorro whose month-end leg never matched the old account|day|pesos key); `category_unique`
  reads true on 165 lines whose «Único» row existed only under a legacy key (migration 273).
- F9 step 4 (bug 2): the 2 refund marks a forced cartola month re-import used to lose are kept.
- F12: `can_make_installment` is true on every plain one-shot card line (~6 200 on the real data; 23 under the old
  feed/paste-only rule) — the plan's «plain lines»; conversion is lossless since F11. **User to confirm or tighten.**
- F20: 2 mortgage cuotas that read unmatched now match (one hand-made link whose card amount differs from the
  ledger's, one card charge 6 days before the ledger day); `card_lines_without_payment` lost those 2.
- cards-canonical: every `import_fingerprint` re-derived (migration 292); 4 older statements of one card re-import
  once on the first nightly with the same content.

**Wave 5 — closing, serial.** `deletions` (F19, sonnet) → `comments` (sonnet, the Comments
extra) → `tests` (opus, the Tests extra: remove tests that repeat the implementation or cannot
fail, rewrite internals-bound ones to behaviour) → `review` (the eight area reviewers again,
sonnet, read-only; the dependency graph; the full suites) → merge `untangle` into `main`.

**Wave 5 status (2026-11-09): merged into `untangle`.** In order: `deletions` (F19, 284272e9: about a third of
the list was already gone; kept with a caller: the legacy group/subgroup surface, `groupTabAggregation.ts`, the
chart registration, `jobQueue.max_attempts`), `can_make_installment` back to open-cycle or bank-tagged lines
(c664c082, the user's choice), `comments` (70c34860; the Comments extra, plus the dependency guard it found
pointing at the deleted `aggregationCache.ts`, 18cd43f6), `flow-model-2` (F20 second pass A–C, migrations
293–295, f8927bf1 with the 270-hook fix for fresh databases), `tests` (the Tests extra; the two fragile tests
fixed at their root) and a privacy pass (afd8bc84). Final checks on the merged tip: typecheck + conventions +
check-deps ok (1178 files, largest cycle 37, 102 files in cycles), contracts 7 / 126, client 84 / 469, ingest
57 / 481, Python ok, server **477 files / 3148 tests passing on a fresh test DB** (66 empty or
implementation-restating tests removed, see «Notes from wave 5»). The read-only area review ran on f8927bf1
(«Notes from wave 5»). Next: merge `main` (which gained the demo's About page meanwhile) into `untangle`, re-run
the suites, merge into `main` and deploy with the wave 1–5 deploy notes.

### Agent briefs, in common

Every brief carries: the fix sections of this file it implements (by name, with the file
read first), the files it owns, the checks to run, the rule that a change outside its files
is a note not an edit, the GUIDELINES rules (fail fast, no fallbacks, free text is
provenance, server computes / client picks, tests on synthetic fixtures only), the commit
convention (small commits on the stream branch, no co-author trailer), and the report shape:
what changed, what was left as a note for another stream, the check results verbatim.

### Risks

- A worktree has no `cfraser/` and no `PARSERS.md`; nothing in the test suites needs them.
- The repo is public: no personal values in code, fixtures or commit messages, and a scan of
  `origin/main..HEAD` before every push.
- Wave 2 and the rehearsals need a real-DB snapshot on this machine; fetch one from the
  server before wave 2 starts.

## Notes between streams (wave 1 → later waves)

Left by wave-1 streams for the owner of the file; pick them up in the wave that owns it.

- `ingestRunPolicy.ts`: import `MORTGAGE_CUOTA_DAY` from `mortgageCuotaDay.ts` instead of its
  own constant (F14 / infra).
- `budaWallet.ts`: export `BUDA_ACCOUNT_IMPORT_KEY`; the demo keeps a copy until then (F3 roles).
- `equitySplits.ts`: export `SAME_SPLIT_WINDOW_DAYS`; `brokerSplitNotifications` keeps a copy (F20 events).
- `ccIssuers.ts` (F10): each issuer's close-day rule as data; until then the demo's
  `closeForPurchase` and its rendered `next_period_from` use the Santander rule for both cards.
- `expenseDepositLinks.ts` (F3): the lender list becomes loan data; the demo now asserts
  against it.
- `seedLiabilitiesTree.ts`, `loanPayments258.ts`: still hard-code the mortgage import key (F3).
- `siiF22Compacto` / `siiInformedDj`: document decoders that belong in ingest (F13 wave 3);
  `f22Draft` imports `observadoOnOrBefore` from `usdCashTaxLotEvents` for a helper (F7/F5);
  `cryptoTaxGains` taxes only Buda-funded coins (F3 roles).
- The AFP import-key builder (`import:afp|afp=…`) lives in the demo; `kind=fund` has no builder (F3).
- `generate.ts` hard-coded cupos and colours, and the AFC note writer, are untouched (F9 provenance).
- The legal tables end in 2026: from December 2027 the demo throws until 2027's caps and
  minimum wage are added (`legalParameters.ts`).
- `ingest/src/runner/runRequest.ts`: import `SANTANDER_MIN_GAP_AFTER_ATTEMPT_MINUTES` from
  `nw-tracker-contracts` and drop the local 35 (F13).
- `demoAnalytics.ts` `isCountableRequest` should read `requestContext(req).kind`; `ingestAuth.ts`
  still reads `env.DEMO_MODE` directly instead of `deploymentProfile().demo` (F13).
- `requestDropsResponseCaches` still drops the response caches on ingest kind/task applies because
  some writers (utility bills, receipts) reach no cache funnel; once F2 registers their
  invalidation, machine requests drop nothing.
- Left by F14 for later: `globalSyncAll.ts`'s SII fallback for UF (swallows errors);
  `sbifApiGate`'s file state and in-process sleep; `usageDb.ts` applying a migration outside the
  runner; the warmers re-listing client queries; `yahooPriceStream` reconnect timers off the kernel.
- **Deploy note (F14):** env parsing is strict now — `1/true/yes` on, `0/false/no` off, unset =
  default, any other value stops the boot; `CACHE_WARM_ENABLED=false` now disables (it used not
  to). Check the installed plists and `render.yaml` before the wave-1 merge to `main`.
- ingest: `ingest/src/formats/*` still name the old case-file paths in comments;
  `statement_values.py` / `cc_statement_line_rules.py` docstrings too (editing them re-parses
  the corpus — do it with the next parser change). AGENTS.md «One parser per format» still
  names `server/src/test/*.json`. `ccStatementsImport.parseUsdAmount` takes both «16,42» (Python
  CSV) and «16.42» (`santanderStatementImport` `toFixed`); declaring one style changes the
  import fingerprints (F13 canonical card lines). `bcentralApi.parseBcentralNumber`: raw format
  unconfirmed. `chileCalendarAddDays`, the `statementLineDateIso` / `isoFromField` copies, the
  Mercado Pago prefix and the `payslipLineKinds` / `fintualCertV2` folds are still local (F10/F3).
- Account numbers now compare on digits everywhere (`bankAccountBalances` used an exact match);
  RUTs drop leading zeros on both sides; the contract cents checks tolerate float noise (they
  rejected 1.17 before). Verify on the first server deploy that the balance checks still pair.
- A Fintual deposit mail whose account cannot be resolved is a reported `requires_manual` row
  (Racional's convention), no longer a throw.
- F13 left: `ingestRunPolicy.ts` and `index.ts` should import the Santander gap and the default
  port from contracts; `applyBrokerSplitNotifications(…, apply)` is always `true` now (drop the
  parameter); `applyParsedCcStatements` keeps `dryRun` for `import-cc-parsed-to-db.ts` and the demo
  (F13 canonical lines); `claveUnica/codeMail.ts` still reads INBOX (fine: it polls a code mailed
  seconds earlier); Racional and statement archiving keep their own multi-file moves; the 44 root
  pass-through npm scripts stay (runners no longer use them). **Formats checklist for the ingest
  copies** (F7 follow-up, wave 2 or 3): `ingest/src/formats/*`, `brokers/brokerEmail.ts`,
  `racional/{movements,steps}.ts`, `cards/webPaste.ts`, `fintual/certificado.ts`,
  `santander/{checkingCartolaXlsx,checkingUsdFeed,paymentReceipts,transferMails,cardFeed}.ts`,
  `afc/documents.ts`, `afpUno/certificates.ts`, `apple/appStoreMail.ts`, `wires/incomingWireMails.ts`,
  `payroll/previredIndicators.ts`, `utilities/utilityBillMails.ts`, `bancochile/transferMails.ts`,
  `payments/*Mails.ts`.
- **Deploy note (F13):** migration `269_ingest_documents.sql` (the receiver's document ledger);
  `dry_run` is now an envelope field and `apply` left 13 payloads with a `schema_version` bump,
  so the ingest service and the server deploy together (same commit — the deploy script restarts
  both when `ingest/` or contracts changed). The shell runners, `run-lib.sh`, the two timed plists
  and the server `record:*` scripts are deleted: check the server's `~/Library/LaunchAgents` holds
  no `com.user.nw-tracker-daily` / `-email-hourly` any more. A handler fault now rolls back the
  whole document; a transfer-notices or utility-bill send with nothing new answers `applied`
  (`new_* = 0`) instead of `duplicate`.
- **Fragile tests** (fail or flake on a freshly generated test DB on unmodified `main`, so not
  caused by any stream): `dashboardCcCardVsDetalle.test.ts` «the day P/L in dollars …» fails
  every time; `ccGroupTotalMatchesCardsInvariant.test.ts` flakes (2026-11-30 total vs Σ cards).
  Both read today's date and the live fx frame. Owner: the Tests extra (wave 5), or F6 if the
  P/L kernel makes them deterministic first.

### Notes from wave 2 (for waves 3–5)

- **AGENTS.md is stale on:** the cache funnels («A tick drops only…», «Mark-cache waterfall», «Cache
  invalidation», «Response caches» — `docs/cache-registry.md` is current), `panelCache.ts` and the nav-snapshot
  v16 key (now `persistedPayloadCache.ts`, `nw:cache:<name>:v<n>`), `verify-cc-financing-identity.ts` (now
  `ccFinancingIdentity.test.ts`), «One parser per format» case-file paths. Rewrite in wave 5 with the Comments extra.
- **F4 left for a later pass** (needs F5's single value path, now merged): `nodeValue` + its series form (the six
  Σ-marks loops still read different value sources and missing-rate rules), the two node values (card vs value
  map), coverage built once, the dead colour tables (`chartColorRgb.ts`), the pass-throughs, `wealthPercentile` /
  `projections` hard-codes, `navContextScope`'s lookup on inactive-filtered trees, `pageChartPlan` still ordering by
  yesterday's marks. `accountBucketKindSlug` still parses `__` (needs a kind column on `asset_groups`).
  `createPanelAccount.ts` / `fintualCertImport.ts` place accounts through `seedNavTree()` instead of writing membership.
  `routes/accounts.ts`, `routes/benchmarks.ts`: drop `group=`/`subgroup=`, then delete `resolvePortfolioGroupSlugForLegacyTab`
  and `normalizeLegacyTabSubgroup`.
- **F5 left:** `ccOwedTerms.ts` and the uniform-rate global in `ccExpenseAmountClp.ts` (the statement rate must be
  threaded through the facturación module — wave 3 `cards-rules`); the `afp_override_*` producers in
  `accountPosition.ts` (their price fallbacks differ from `holdingPriceAt`'s — moving them changes today's marks;
  decide in F12/F8 whether to rename the DTO fields); the sell-rate rule in `usdCashAccounts.ts` (it also prices
  dollar deposit events and interest); `equityTaxLotEvents` derives the split ratio from shares held.
- **F6:** Σ(day P/L) equals the monthly row to the peso on 39 of 40 accounts in every month; the mortgage differs in
  its first month (552.289 max). Folding months from days is a documented change for wave 4 (`flow-model`) once the
  mortgage's first-month flow is understood. The three liability blocks in `accountPerformance.ts` still exist.
- **F3:** `afpUnoOfficialSync.ts` still hard-wires UNO/A (the live account is defined by that very series);
  `ingestRunPolicy.ts` should import `MORTGAGE_CUOTA_DAY`; `dailySeries.ts:252` should read the property/loan pair
  through `accountsWithRole`. `checking_member` and `portfolio_caja` are derived from placement, not stored (a
  stored copy goes stale on create/move).
- **F8:** the parser's `CSV_COLUMNS` and `cc_statement_line_rules.py` `_KEYS` stay literals pinned by tests
  (reading the JSON changes the parse-cache hash — do it with the next parser change); ingest's `ParsedPayrollRow`,
  `ParsedReceipt`, `MortgageSheetRead`, `CartolaPdfEntry` should import the contracts types; the ×3 cartola saldo
  identity and `commaCsv.ts` are untouched; `expenseDisplayNames` `FOOD_DELIVERY_RECEIPTS` lists `rappi`, not a
  known slug; the account DTO should carry `units_kind`, label and ticker from the profile (then the client's
  `navAccountLabels` / `shared.ts` derivations go — F12); `dto/dashboard.ts` `totals.liabilities_usd` should be
  `number | null`, bucket totals a per-slug record.
- **Client (wave 4):** `fetchers.ts:95-141` should read `totals.liabilities_usd`; `portfolioDashboardBuckets.ts`
  hard-codes the buckets; `dashboard.cards.inversiones` (a label stored on the real DB) is missing from `master.json`.
- **F2:** `jobQueueSignal.ts` and `demoMarketActivity.ts` register from start functions (left); the Fintual state
  fingerprint and the flows live-dollar input stay explicit (no table holds that state);
  `fx_coverage.conversion_warnings` in the USD bundle depends on what was cached (predates the stream).
- **Deploy note (wave 2):** migrations 270–272 run on the first boot; the client caches are empty once after the
  deploy (new key scheme); `docs/cache-registry.md` is the operator's reference for what drops what.

### Notes from waves 3–4 (for wave 5 and after)

- **User decisions that block the rest of F20** (`docs/untangle-flow-model.md`): (a) one regular mortgage cuota whose
  stated parts exceed the stated payment by <0,1 % (a formula-era sheet row) — the fail-fast parts rule cannot land
  until its figures are settled; (b) 28 of the 33 mirrored cuenta-de-ahorro months fall in months whose corriente
  cartola prints no debit of those pesos — the money's real source must be stated before the surgery (5 pure-family,
  6 with a real debit linked and 1 tax refund are mechanical). Not started: instrument events (the share-count
  readers), cost out of P/L and spending (`perfKernel` must take capital and cost apart), the pre-tax account (payslip
  lines have no flows yet), card-day capital flows, opening balances. Claim rule decided and documented, not coded:
  the checking debit claims first, a card line only a deposit no debit claimed; on the real copy 0 deposits fit both.
- **F9 leftovers:** `flows.legacy_key` and `flowIdForKey` stay — every keyed reader and the Expenses `purchase_key`
  join on the key and the client sends keys; after the replay the flow ids agree with the keys, so readers can switch
  to the row's `flow_id` (routes accept `flow_id` then; `client` kept `purchase_key`). `cc_expense_line_categories`
  stays keyed by line id (4 of 33 rows sit on cuota lines whose flow is the plan's). Still note-derived: the cartola
  identity and daily-feed grammar used for matching, the month replace by `note LIKE` (`accountImports:320`), and the
  note-identified rows in `budaWallet`, `afcCertImport`, `fintualCertImport`, `groceryBranchLearning`; 27 test files
  insert notes directly (`test/flowFixtures.ts` exists). 89 stored notes still contain an old `auto:deposit-match`
  line (display text only). The pairing strategies F17 kept as `first` (feed mirror, manual plan) were not exercised
  by the replay.
- **F17 leftovers:** `pairOneToOne` adopted by the feed mirror, the mortgage pairing and the reconciliation only;
  `bankTransferNotices`, `incomingWires`, `flowsCheckingGastos`, `expenseDepositLinks`, `movementMirrorPairs`, the
  planted-payment and recurring matchers and `groceryBranchLearning` read `MATCH_WINDOWS` but keep their loops.
  `MATCH_WINDOWS.mortgage_cuota_card_line` is read only by its test now (F20). `equitySplits.ts:172` /
  `brokerSplitNotifications.ts:22` should read `MATCH_WINDOWS.same_split`. The Python dedupe-key builder is still its
  own copy (`ccDedupeKeyCases.json` would re-parse the corpus). `ccStatementsImport` / `ccInstallmentLedgerMerge`
  keep their own `#dup` handling instead of `ccDedupeKey`.
- **F10 leftovers:** `ccFacturadoFinancingProjectionLines` keeps its counts check (differs on nota-annulled purchases,
  60 lines); `movementMirrorPairs` NON_SPENDING list is a different definition; the BCI suffix strip still applies to
  every issuer; `cardStoppedBilling` stays a reader beside the lifecycle enum (a nav-retired card may still bill).
- **F11 leftovers:** ~18 movement writers (routes/movements, the mirror converters, broker and mail importers, the
  receipt re-date) are not on `movementWrites` yet; `purchases.ts` should pair a plan with its `source_line_id`
  one-to-one (readers still hide an identical same-day sibling of a converted line); `storeReceiptApply` /
  `santanderCcPaymentReceipts` should import `insertLines` from `cards/lineWrites`.
- **F12 leftovers (need server fields first):** the gastos stack order (depends on the client's Rango clip), the
  value-map opening rule (depth from the page root), the slug branches in `liabilitiesPageKind` / cash parent /
  `groupPageChartViews`, `chartColors`, the i18n and category lists, `ccYearlyRollup` / `ccDailyHistorial`, the
  routes in `App.tsx`; `refetchInterval` stays (ingest writes are not on the price stamp); MirrorPairs, Groceries,
  ProductConfig, AdditionalCards, CreditCardSections and the mortgage / CC tables stay on hand-paired tables; the
  dashboard «Δ mensual por clase» title controls overflow 17 px at 375 (pre-existing). Server: `listCcExpenseCategories`
  should send a counts-toward-totals flag (then `CC_EXPENSE_TOTALS_EXCLUDED_SLUGS` goes); `brokerageAcciones.ts`
  `DashboardAccountStats` should type `nav_label`, `has_period_returns`, `loan_account_id`; `seedNavTree` should name
  `dashboard.cards.inversiones` so `master.json` can carry it.
- **DTOs:** `dto/flows.ts` wants optional `flow_id`; `dto/dashboard.ts` `totals.liabilities_usd` → `number | null`,
  bucket totals a per-slug record; `dto/mortgage.ts` no longer produces the `ambiguous` card-match status.
- **cards-canonical trade-off:** the fingerprint no longer sees parser-only fields the ledger does not store (plan
  principal columns, parser layout, canonical row id) — a parser change touching only those needs `--full`.
- **AGENTS.md is stale on** (the wave-5 Comments pass rewrites them): the cache sections (wave 2), «A re-imported
  line keeps its expense assignments» (`ccExpenseLineRekey` is gone), the per-writer recompute / upsert sequences
  (F11's funnel), «Ingest API» `card.parsed_statements` / `card.statement` and the web-paste sign text, «CC statement
  import is incremental», `creditCardBillingDetailInactive` / `isNavRetiredCcMaster` (lifecycle), `panelCache.ts` /
  the nav-snapshot key, `verify-cc-financing-identity.ts`, «One parser per format» paths.
- **Deploy notes (waves 3–4):** migrations 273–292 run on the first boot (273 rewrites legacy keys, 279–291 build
  the flow tables and drop the old assignment tables, 292 re-derives the fingerprints); `card.statement` v3 — the
  ingest service and the server deploy together; the client caches start empty (wave 2's key scheme); check the
  mortgage page's «Tarjeta» column once (2 cuotas changed); the `dashboardCcCardVsDetalle` test is deterministic now,
  `ccGroupTotalMatchesCardsInvariant` still flakes order-dependently on a fresh test DB (passes alone) — Tests extra.

### Notes from wave 5 (for the merge into `main` and after)

- **F20 second pass landed A–C, D not reached** (`docs/untangle-flow-model.md` «Second pass»): A1 the lender's
  dividend history cross-checks the ledger cuota by cuota (`server/scripts/cross-check-loan-payment-history.ts`,
  report-first; 24 of 29 cuotas agreed, the 5 differences were the user's decisions and are corrected or accepted);
  A2 `flow_parts.kind` (migration 293) and the mortgage dividendo's parts on the property-leg flow; A3
  `loan_payments.prepayment_charge` from the paid liquidation, the prepago cash legs linked with a `bank_fee` part;
  A4 the 2025 interest certificate agrees month by month once the charge is apart; B migration 294 drops
  `checking_gap_deposit_mirrors` and `cuenta_ahorro_deposit_splits` (seven deposits linked to their real debits by
  `server/scripts/retire-cuenta-ahorro-mirrors.ts`; the rest stay unlinked deposits — the user's decision: history is
  not recreated); C `server/scripts/estimate-card-lines-from-receipts.ts` writes `import:estimate|receipts|<month>`
  statements from unpaired store / App Store receipts in statement-less months (evidence kind `estimate`,
  migration 295; 15 new statements and 4 rebuilt 2019 statements itemized on the real copy). Not started: cost out
  of P/L and spending, the pre-tax account, card-day capital flows, opening balances, instrument events.
- **F20 follow-ups:** 98 App Store receipts name a plastic the card registry does not know (69 in statement months)
  — add it to the registry if it is the user's and rerun the estimate script; `expenseKeys.ts` `gap_mirror` key
  kind and the negative-line-id mirror branch in `ccExpensePurchaseKey.ts` are dead; `f22AppEstimates.ts` reads
  `loan_payments.interest`, so its 751 figure moves by the prepago charges (intended). `flows.legacy_key` and the
  F9/F11/F17 leftovers of «Notes from waves 3–4» stand.
- **Tests extra:** 123 tests asserted nothing on the synthetic person (they looked up real-DB rows and returned
  early); 66 server, 4 client and 2 ingest/contracts tests removed, ~65 rewritten onto the person's accounts
  (`test/tempCardMaster.ts`, `flowFixtures`); three stale expectations surfaced and were fixed in the tests. The
  flaky `ccGroupTotalMatchesCardsInvariant` was files restoring `valuations` but not `cc_owed_anchors` /
  `cc_billing_month_balances` (`vitest.setup.ts` now restores the three and warns when a file changes card lines
  or movements of accounts it did not create); `dashboardCardClosingReconcile` rounded a difference instead of
  the rounded totals. Still internals-bound: `liveTickIncrementalRebuild`, `visitedPagesWarm`, `syncDimmingWatch`,
  `dashboardAccountRowCache`, `markInputChanges`; timing-sensitive: `apiRequestsInFlight`, `feederServer`,
  `usageLog`. Behaviour left with no synthetic coverage: the multi-card primary-CLP statement pick, the manual-plan
  category transfer on reconcile, the RE card inputs, the depto mortgage paths. Possible bug: the removed
  `ccOpenWebPasteRepair` «PDF reconcile ignores stale open-bucket lines» case fails on the person's card (parsed
  operaciones read one line against the header).
- **Review (step 5, read-only; full report kept outside the repo):** check-deps 1178 files, largest cycle 37 (was
  71 after wave 4, 186 at the start), 102 files in cycles (111 / 205). Ranked follow-ups: (1) ~20 `INSERT INTO
  movements` sites outside `movementWrites.ts` (routes/movements, the mirror converters, mortgagePaymentCreate,
  importers, the demo); (2) 8 route handlers still catch → 400 with the message (bug 15) in routes/creditCard,
  usage, flows, mortgage, market; (3) 8 payment readers still classify by merchant regex though the line kind is
  stored; (4) 57 hand-written `invalidateQueries` in ~17 client files outside `queries/resources.ts`; (5)
  note-string branches in `accountRowProfileFields.ts`, `afpUnoValuation.ts`, `fintualFundUnitDaily.ts`,
  `merchantExpenseNotes.ts`; (6) `credit_card_master|` prefix branching in `accountChartInactive.ts`,
  `creditCardTree.ts`, `navTreeModel.ts` and the `__` slug parsing in `accountProfile` / `accountBucket` /
  `portfolioGroupTree`; (7) `fxRates.ts` null-returning conversions and `ccBillingViews` `usdToClpAsDebt` beside
  `rates.ts`; (8) ingest's three number-parser copies; (9) the «migration not applied» / `return {}` swallows in
  `checkingCartolaBalances`, `checkingCartolaImport`, `checkingCartolaMonthSummary`, `globalSyncState`,
  `sbifApiGate`; (10) migration hooks out of the flat folder and `expenseCategoryRulesMigration` off live vendor
  code; then the folder moves. Also: 20 files read `process.env` outside `config.ts`; client re-summing in
  `ccYearlyRollup`, `DepositsReconciliationPage`, `ccExpenseLineBuckets`; `RatesPage` hardcoded "No data".
- **Comments extra:** stale names fixed, the AGENTS.md cache / re-import / card-statement / snapshot sections
  rewritten; Python comments untouched (parse-cache version). Dead code it noticed: `deptoDividendosLedger.ts`
  csv naming from the old staging table, `legacyNoteBackfills.ts` reading the dropped `depto_dividendos_sheet_rows`
  (frozen hook), script-only exports in `chileDate.ts` / `checkingDescriptionPredicates.ts` / `afpUnoValuation.ts`,
  `server/data/uf-sii-daily.csv` unread, `cfraserPaths.ts` legacy `cfraser/pdfs` fallback, `ccBillingViews.ts`
  `cuota_a_pagar_next_mes_clp` still carried.
- **Privacy:** production comments and an archived fixture carried relatives' names and RUT digits (also on
  `origin/main` and in its history); masked in afd8bc84. The history itself is the user's call.
- **Deploy notes (wave 5):** migrations 293–295 run on the first boot (293 rebuilds `flow_parts` with `kind` and
  seeds the loan parts, 294 drops the two deposit tables, 295 adds the `estimate` evidence kind); the 270 hook now
  skips logged tables a later migration dropped (a fresh database never creates them). **Three report-first
  scripts must then be run on the live database, in this order**, each without `--apply` first:
  `cross-check-loan-payment-history.ts --xlsx=<the lender's history> --plan=<the coordinator's plan> --liquidations=<dir>
  --certificate=<pdf>`, `retire-cuenta-ahorro-mirrors.ts --plan=<the same plan>` (the migration drops the tables, the
  script writes the seven links), `estimate-card-lines-from-receipts.ts --since=2016-01 --anchor=<json>` (with the
  two receipt ids the rehearsal excluded) — the plan files live outside the repo with the coordinator. The user's
  `cfraser/mortgage-sheet.json` on the server needs the 11 `accepted_differences` entries (laptop copy updated,
  backup in `~/Documents/backups/nw-tracker/`). `can_make_installment` is back to open-cycle or bank-tagged lines.
  The deposits reconciliation no longer has `linked_synthetic` / `resolved_family_funded` statuses. The ingest
  service and the server deploy together (unchanged contracts since wave 4, but the same commit). Migration 277
  seeds no owner row any more (the owner's name was a literal in a public migration): on the live database run
  `npx tsx scripts/set-owner-identity.ts --name-pattern=<as the bank prints the owner>` once after the first boot,
  or the checking own-transfer rules match nothing.

## Open decisions

- The name and API of the purchases module (the audit decides).
- The claim rule for a deposit funded by a card line beside a same-pesos checking debit is decided
  (`docs/untangle-flow-model.md`: the debit claims first) but not coded in the matcher.
- Whether to rewrite the public history for the relatives' names and RUT digits masked in wave 5.
- Where the receipt-estimated statements show in the UI (they carry the `import:estimate|` source like the
  2019 rebuild's `import:santander-mail|` ones; the card page labels neither yet).

## Follow-up waves (2026-11-15)

Waves 1–5 are in `main` (2026-11-09). This section re-checks the leftover notes above against the code
323 commits later and plans waves 6–11. Where it disagrees with a note above, this section is current.

### State (2026-11-14, `main` at `4454ad99`)

- `node scripts/check-deps.mjs`: 1344 files, 6879 edges (baseline 6849), largest cycle 37, 101 files in
  cycles. Twelve cycles: expenses 37 (hubs `ccExpenseCategories`, `flowsExpenses`), valuation 25
  (`accountMarkClpAtYmd`, `accountValue`, `navTree`), sync/watchlist 10, ingest payments 7,
  `movementUnitsPolicy` 4, importSync 4, ingest email 3, `portfolioGroupTree` 3, and four pairs
  (`ingest config↔paths`, `movementTransfer↔brokerageFlowMovement`, `fxRates↔fxLive`,
  `checkingCartolaPartialReconcile↔checkingPartialMovementsImport`).
- `server/src` holds 603 files in the flat folder (743 with `cards/`, `flows/`, `f22/`, `us1040/`,
  `taxFacts/`, `matching/`, `priceProviders/`, `routes/`, `demoData/`).

### Status of each fix

| Fix | Status | Left |
|---|---|---|
| F1 | partly | 603 flat files; 12 cycles; 10 catch-all 400s in 5 route files; 45 migration hooks, about 10 importing live domain code |
| F2 | done | 7 `invalidateMarketDataAggregations` and 2 `clearAggregationCache` hand calls stay (same-connection sync writes) |
| F3 | done | `__` slug parsing in 4 files; `credit_card_master\|` tests in 4 |
| F4 | partly | 7 «Σ marks + net cards» loops; four-bucket literals in 6 files; synthetic colour tables; `seedNavTree()` places accounts; legacy `group=`/`subgroup=` |
| F5 | done, leftovers | `fxRates.ts` (34 importers); the `clpToUnitAt.ts` shim; the dollar debt-frame path; the `uniformDebtRates` global; `afp_override_*` |
| F6 | done, leftover | liability blocks in `accountPerformance.ts`; `periodPl` takes one flow number |
| F7 | partly | ingest keeps 3 copied format files and 22 inline number parsers in 18 files |
| F8 | done, leftover | ingest re-declares `ParsedPayrollRow`, `ParsedReceipt`, `CartolaPdfEntry` |
| F9 | partly | `purchase_key` on the wire (45 server files; no `flow_id` in routes or client); `legacy_key`; `cc_expense_line_categories` by line id; note-derived identity (25 `note LIKE` in 8 files); `movements` beside `flows` |
| F10 | done, leftover | about 12 callers classify payments by merchant, not the stored `kind` |
| F11 | partly | card lines on the funnel; 35 raw `INSERT INTO movements` in 20 files |
| F12 | partly | 67 `invalidateQueries` in 19 files; 12 hand-paired tables; about 128 slug literals; routes in `App.tsx`; `RatesPage` strings |
| F13 | done | 3 Mains keep their own archive loop |
| F14 | done, leftover | 46 `process.env` reads in 25 files; the sync/watchlist cycle |
| F15, F16, F18, F19, Comments, Tests | done | |
| F17 | partly | `pairOneToOne` in 3 modules; 13 keep their loops |
| F20 | partly | cost out of P/L, pre-tax account, card-day capital flows, opening balances, instrument events not started |

### Corrections to the notes above

- **F20 cost:** a card's P/L is the fx move on its unpaid foreign debt (`ccRevaluationCostByDate`, the
  user's decision of 2026-11-02); section-3 charges and plan interest become cost. A peso-only card
  reads 0 on ordinary days. `periodPl` must receive capital and cost apart first.
- **F20 pre-tax account:** both jurisdictions. Chile: cotización and AFC are internal transfers, tax
  and health spending. US: 401(k) and HSA deferrals are internal transfers, FICA, withholding and
  premiums spending. `taxFacts/`, `f22/`, `us1040/` keep reading payslips directly. Payslip readers:
  22 files; the `pre_tax` surface: 13 server files and the client.
- **F20 instrument events:** only facts about an instrument (split, ticker change, spin-off, merger
  ratio). `option_expire` / `option_assign` stay per-holder rows. 15 files read `stock_split`.
- **F20 opening balances:** done with `docs/standalone-app-plan.md` phase 2 (derived opening anchors).
- **F5:** the dollar sell-rate rule lives in `foreignCashAccounts.ts` (`usdCashAccounts.ts` is gone);
  `ccOwedTerms.ts` was never created; `usdToClpAsDebt` and `debtFrameClpPerUsd` are a dollar-only
  twin of `debtFrameClpPerUnit` and go in wave 9.
- **F3 lenders:** done (`lenderMerchantPatterns()` from the `lender_pattern` roles).
- **F8 `ccCardRegistry`:** a lazy memoized read now; moving it to the database is the standalone plan's phase 1.
- **F9 «movements become flows»:** as built, `flows` is an identity table and the `flow_movements_ai`
  trigger mirrors each movement. Migrations 317 and 318 had to re-create the trigger (317 because
  migrated databases carried one without the option kinds). The merge is a wave 11 decision.
- **F11:** modules added since the merge use the card-line funnel but write movements directly
  (`cardToCardPayments`, `optionAssignment`).
- **F1:** the annulment, prepayment, planted-charge, card-to-card and mortgage-lender modules were added to the flat folder.
- **AGENTS.md:** rule text is moving to `.claude/rules/<topic>.md` (`docs/agents-split-plan.md`). The
  notes above that call AGENTS.md stale on the cache, re-import and card-statement sections now point
  at `market-data.md`, `valuation-series.md` and `cards.md`.

### How the waves run

- Integration branch `untangle-2` (worktree `.claude/worktrees/untangle-2`), one worktree per stream
  on `ut-<stream>` cut from it. `main` moves once per wave; the user says go per wave.
- A stream owns the files its row names. In another stream's file it may change an import line only;
  anything else is a note in its report.
- Streams do not edit `AGENTS.md`, `.claude/rules/`, this file or `scripts/check-deps.baseline.json`.
  The coordinator regenerates the baseline and does one docs pass per wave, in the topic file of the area.
- New or moved code names money as `amount` + `currency`; no new `convention-ok` marks.
- Checks: `npm run typecheck` (root), `cd server && npm run test`, `npm run test -w nw-tracker-client`,
  `npm run test -w nw-tracker-ingest`, `node scripts/check-deps.mjs`.
- From wave 7 on, a copy of the live database for before/after payload dumps in CLP, USD and EUR.

### Wave 6 — mechanical, five streams in parallel

| Stream | Does | Owns | Done when |
|---|---|---|---|
| `ut-ingest-leafs` | cut the 3 ingest cycles; the contracts formats replace `ingest/src/formats/{chileanNumber,ddMmYy,cartolaMovementDate}.ts` and the inline number parsers; parsed-output types come from contracts | `ingest/src/**` | 12 fewer files in cycles; ingest tests pass; no Python file touched |
| `ut-small-cycles` | cut the server cycles of 10, 4, 4, 3, 2, 2, 2; drop `group=`/`subgroup=` and its two resolvers | the files of those cycles, `routes/accounts.ts`, `routes/benchmarks.ts` | 27 fewer files in cycles |
| `ut-routes-failfast` | the 10 catch-all 400s onto `writeHandler` / `InputError`; the `catch {}` / `return {}` swallows; `process.env` reads into `config.ts` | `routes/{market,mortgage,usage,creditCard,flows}.ts`, the catch blocks of `checkingCartola{Balances,Import,MonthSummary}.ts`, `globalSyncState.ts`, `sbifApiGate.ts`, `config.ts`, the env readers except hooks and `db.ts` | no catch-all 400 left |
| `ut-hooks-freeze` | the migration hooks in one folder, frozen from live domain code where the logic is small; the two misnamed exports; a boot check that the installed `flow_movements_ai` trigger equals the current spec | `db.ts`, the hook files | a fresh test database has the same schema; server suite passes |
| `ut-client-resources` | `invalidateQueries` through `queries/resources.ts`; `RatesPage` strings through i18n | `client/src/**` | none left outside `queries/` |

**Wave 6 status (2026-11-15): merged into `untangle-2`, not into `main`.** No merge conflicts.
`ut-ingest-leafs` (cycles cut with leaves `bankName.ts`, `email/emailConfig.ts`,
`payments/paymentProcessor.ts`; the three copied format files deleted; about a dozen decoders on the
contracts parsers; parsed-output types from contracts), `ut-client-resources` (every invalidation
through `queries/resources.ts`; `RatesPage` strings in i18n, pair titles built from codes),
`ut-small-cycles` (seven cycles cut with leaves `globalSyncSchedulerSignal.ts`,
`marketDisplaySeriesTypes.ts`, `movementAccountRow.ts`, `importSyncDocumentTypes.ts`,
`brokerageFlowSignedAmount.ts`, `fxStoredRates.ts`, `partialBankMovement.ts`; `group=`/`subgroup=`
gone from `/api/accounts` and `/api/benchmark-comparison`), `ut-hooks-freeze` (48 hook files in
`server/src/migrationHooks/`; `cardLineKindFunction.ts` and `flows/flowTriggerSpecs.ts` split out as
runtime modules; hooks 292, 293, 305 frozen; `flows/flowTriggerCheck.ts` at boot), `ut-routes-failfast`
(typed `InputError` in the route and domain validation throws; swallows removed; `LIVE_ENV_VARS`
accessors in `config.ts`). Merged tip: typecheck and conventions ok; check-deps 1356 files, largest
cycle 37, **62 files in cycles** (was 101); client 477, ingest 481, contracts 133 passing; server 3705 of 3707
passing (the two failures are the pre-existing `ccBillingViews.test.ts` ones under «Open from wave 6»). A fresh database has a byte-identical `sqlite_master` before and after the hook move.

Behaviour changes in wave 6 (the user has not reviewed them yet):
- A sync-state or Banco Central gate file that exists but cannot be read throws; a corrupt one is
  moved aside to `.corrupt-<ts>` and logged. Both read as empty before.
- `SERVE_CLIENT_DIST`, `INGEST_ALLOW_REMOTE` and the ingest reader's `DEMO_MODE` follow `parseEnvFlag`:
  `true` / `yes` also turn them on, any other value stops the boot (they were `=== "1"`).
- The mortgage form answers 500, not 400, on a missing UF rate or a prior row without its appraisal;
  card config answers 400 on an unknown currency or one the card does not bill in (was 500).
- The Racional amount reader and the Previred indicator reader throw on a malformed token
  (a lone «$.», «1.,5») where they read a number.
- `/api/accounts` ignores a stray `?group=`; `/api/benchmark-comparison` ignores `subgroup`.
- Boot throws when the installed `flow_movements_ai` trigger differs from the current spec.
- A new flow part kind needs its own migration (hook 293 holds a frozen kind list).

Deploy notes (wave 6): before `main` reaches the home server, compare the live database's
`flow_movements_ai` trigger with `currentFlowInsertTriggerSql("movements")` on a copy (a difference
fails the health check and rolls the deploy back; the fix is a migration calling
`reinstallMovementFlowInsertTrigger`); check the installed plists and the Render environment hold `1`
or `0` in the three flags above. The ingest service and the server deploy together.

Open from wave 6:
- `ccBillingViews.test.ts` fails two tests on the synthetic person at the wave's base commit too
  (the open card month's balance is 8 pesos off `accountTodayValue`, 345516 vs 345524). Not caused by
  the wave; the card area should look at it.
- `POST /api/watchlist` still answers every throw 400 (409 on «already»): `watchlist.ts` needs typed errors.
- Docs to repoint in the one docs pass after the AGENTS split: the hook file paths
  (`cardLineKind276.ts`, `rentalPlaces300.ts`, `expenseAmountCurrency316.ts`, `tableTriggerReinstall.ts`,
  `flows/movementFlowTrigger317.ts`, `flowTables279.ts`, `legacyNoteBackfills.ts`), the deleted ingest
  format copies (`.claude/rules/ingest-sources.md`), the legacy `?group=&subgroup=` line, and the
  renamed hook exports.

### Wave 7 — write funnels and stored kinds (three in parallel, then one)

| Stream | Does | Done when |
|---|---|---|
| `ut-movement-writes` | the 35 raw inserts through `movementWrites.ts`, which gains a general `amount` + `currency` insert (today only `insertBankPesoMovement`); a guard test | identical payloads; each importer idempotent; demo invariants pass |
| `ut-payment-kind` | payment readers use `cc_statement_lines.kind`; the `uniformDebtRates` global becomes a parameter keyed by currency | a report shows kind and merchant rule never disagree; identical card payloads |
| `ut-client-tables` | the 12 hand-paired tables onto `ColumnTable` | screenshots at 375 / 880 / 1440 |
| then `ut-matching-2` | `pairOneToOne` for planted payments, planted charges, recurring pending lines; `MATCH_WINDOWS.same_split`; money compared to the currency's coin | stored pairings identical |

**Wave 7 status (2026-11-15): merged into `untangle-2`, not into `main`.** No merge conflicts.
Rehearsed on a copy of the live database of 2026-11-15 with `scripts/dump-api-payloads.mjs` /
`scripts/diff-api-payloads.mjs` (1530 GET payloads in CLP, USD and EUR; two cold runs of the same
code diff clean).
- `ut-movement-writes`: every INSERT, UPDATE and DELETE on `movements` in runtime `server/src` goes
  through `movementWrites.ts` (`insertMovement` with `amount` + `currency`, the counter leg and units;
  the delete and restate shapes in use); `movementWritesGuard.test.ts` fails on a raw write. 0 of
  1531 payload files differ; the generated `movements`, `flows`, `flow_evidence`, posting, loan-payment
  and mirror tables are byte-identical for the test and demo persons.
- `ut-payment-kind`: stored-line readers read `cc_statement_lines.kind` (`isCardPaymentLine`,
  `isCardDebtTransferLine`, `isDivisasAbonoPaymentLine` in `ccPaymentLines.ts`); the SQL `LIKE` on the
  abono wording is gone; the `uniformDebtRates` global is gone (`DebtFrameRates`, a map by currency,
  passed down). On the live copy kind and merchant rule agree on all 254 payment lines and all 18
  traspaso lines. 0 payload files differ; a full re-stamp of the card anchors is byte-identical
  (`cc_owed_anchors` and the cards' `valuations`) with the old and the new code.
- `ut-client-tables`: 15 tables in 9 components on `ColumnTable` (which gained `cardClassName`,
  `headerProps`, the index in `rowKey`, `rowExpansion`). Compared with the old client on the live
  copy at 1440 and 375 px over eight pages: same rows and text, no new overflow.
- `ut-matching-2`: planted payments, planted charges and recurring pending listings pair through
  `pairOneToOne` (new strategy `mutual_unique`; `matching/money.ts` `sameCoin`); each keeps a property
  test against «the pre-wave-7 rule»; `MATCH_WINDOWS.same_split` read by both split writers;
  `mortgage_cuota_card_line` deleted. 0 payload files differ.
Merged tip: typecheck and conventions ok; check-deps 1358 files, largest cycle 37, 62 files in
cycles; client 479, ingest 481, contracts 133 passing; server 3733 of 3735 at the merge (both fixed below).

Behaviour changes in wave 7 (the user has not reviewed them yet):
- The additional-cards table and the four grocery tables carry `table--parallel-mobile`: their
  cards are styled and they flip to cards when the desktop columns do not fit.
- `insertMovement` refuses a malformed row with its own message before SQLite's CHECK would, and
  refuses a non-finite amount.
- `statementFrameEntryClp` looks a split-pass rate up by the entry's own currency (it read the dollar
  slot); only a card billing a third currency is affected, and only the test issuer does.
- Planted charges compare amounts to the currency's coin (pesos to the peso; they compared to the cent).

Fixed after the wave (2026-11-15, same branch; server suite 3737 of 3737):
- The open card month stays in the statement frame; the two `ccBillingViews.test.ts` assertions now
  state the invariant they meant — with every foreign currency at one stand-in rate
  (`debtFrameRates`), the open row's balance equals the card's owed today per currency
  (`ccOwedByCurrencyAtYmd`): pesos + Σ foreign × rate. Peso-exact on the synthetic card.
- `GET /api/flows/expenses/real-estate/property-accounts` reads the `property` role
  (`listPropertyAccounts` in `accountRoles.ts`); its SQL named a column that does not exist.
- `mortgagePrepaymentComparison.ts` counts a prepago's `prepayment_charge` among its parts (all three
  prepagos on the live copy failed the parts check without it and pass with it); the charge is part of
  what was paid above the minimum and pays nothing down.
On the live copy only those two endpoints' payloads changed (500 → 200); the one non-200 left is the
expected `no_us_tax_year` 404.

Found on the live copy, outside the wave:
- `/api/flows/deposits?unit=clp` returns `fx_conversion_warnings` on the first request after a start
  and none on a warm server: the payload depends on cache state.
- The offline demo generator (`generate-demo-data.ts` with the synthetic market) exits 1 in its last
  step on an installment-plan consistency error, at the wave's base commit too.
- Three pages overflow sideways at 375 px on the old client too: home by 9 px, Flows P/L by 86 px
  (its per-bucket tables have no cards), groceries by 40 px.

Rehearsal notes: a worktree has no `server/data/.global-sync-state.json`, and without it every
historical Chile holiday is valued through today's proxy basket (the dashboard and daily endpoints
answer 500); the rehearsal installs a small synthetic one. The dump follows the wall clock, so the
baseline and the after-dump must be taken on the same Chile day. Not checked: the tables at 880 px
and their interactive parts (sort headers, month modals, the receipt detail row, pagination).

### Wave 8 — the two big cycles, then node values

| Stream | Does | Done when |
|---|---|---|
| `ut-cycle-expenses` | break the 37-file cycle (types and leaf predicates out of the two hubs) | largest cycle ≤ 10 |
| `ut-cycle-valuation` | break the 25-file cycle; delete the `clpToUnitAt.ts` shim; the liability blocks into the kernel | ≤ 15 files in cycles overall |
| then `ut-node-value` | one `nodeValue(node, date, unit)` and its series form for the 7 netting loops; buckets from the tree; placement without `seedNavTree()` | identical payloads in every unit, or each difference listed |

**Wave 8 status (2026-11-15): merged into `untangle-2`, not into `main`.** No merge conflicts. Every
stream left the 1531 live-copy payload files identical (CLP, USD, EUR) and the server suite green.
- `ut-cycle-expenses`: the 37-file cycle is gone. Leaves `expenseLineTypes.ts`, `gastosMesCounting.ts`,
  `ccAdditionalCardNoteText.ts`, `ccAccountKind.ts`, `cards/openWebPasteSource.ts`,
  `depositInflowEvent.ts`, `budaAccounts.ts`; `recomputeCcBillingMonthBalances` moved above the billing
  views into `ccBillingMonthBalancesRecompute.ts` (its importers follow; five archived scripts still
  name the old file).
- `ut-cycle-valuation`: the 25-file cycle is gone. Leaves `periodAnchorDates.ts`,
  `accountPerformanceTypes.ts`, `groupPerfTypes.ts`, `navTreeTypes.ts`, `linkedCreditCards.ts`; the
  per-account half of `valuationTimeseries.ts` (2342 → 1290 lines) is `accountValuationTimeseries.ts`;
  `clpToUnitAt.ts` deleted; `liabilityPctMonth` in `perfKernel.ts`.
- `ut-node-value`: `server/src/nodeValue.ts` (`nodeValue`, `nodeValuesAtDates`,
  `nodeValueSeriesOnGrid`, `nodeValueSeriesFromSums`, the kernel `nodeValueFromSum`,
  `nodeNetsLinkedCards`) with the differences between the old loops as a named policy
  (`source`, `members`, `empty`, `missingCardRate`, `rounding`, `now`); nine call sites moved onto it,
  each with the policy that reproduces its output; no endpoint got slower. The four-bucket literal is
  gone from `flowsDeposits`, `fxConversionWarningScan`, `fxBidAskGaps`, `checkingCartolaLoaders`.
Merged tip: typecheck and conventions ok; **check-deps 1372 files, 0 files in cycles** (the baseline
is 0, so a new cycle fails the check); client 479, ingest 481, contracts 133, server 3757 passing.

Decisions the node-value policy exposes (each measured on the live copy by flipping the policy; none applied):
1. A missing linked-card rate: three sites skip the netting silently, others throw or return null.
   One rule `throw` moves no payload today.
2. The prior-day closes re-read a peso mark into the unit; `value_in_unit` like the rest moves no payload.
3. Three sites pass their own `now`; dropping it moves 10 files in the last float digits.
4. Rounding: the daily overview rounds to the unit's coin, the monthly overview, value map and
   reference lines do not; `unit_coin` everywhere moves 35 files by sub-coin digits.
5. An empty node reads 0, null, or null unless it nets; `null_unless_netted` everywhere needs nullable
   bucket types and moves the leading days of buckets that start after the portfolio.
6. Both `cash_eqs` and `cash_savings` carry the netting role, so line builders need
   `isCashSavingsNavNode` to net once: declare it on one node.
7. The member filters `counted` and `real_counted` give the same output: keep one.
8. The headline reads the consolidated monthly closing first and Σ members as fallback; charts read
   Σ marks. One quantity would be Σ member values always.

Left by wave 8: `netLinkedCreditCardFromCashConsolidated` (a tenth netting loop; converting it needs
the netting primitives moved from `cashEqsBucketNet.ts` into `nodeValue.ts`); the inline Σ in
`dailySeries.ts`; `synthetic_group_color_rgb` (served in 9 payloads, read by no client file, its ids
match no served line — removing it changes those payloads); the three-slug set in
`checkingDescriptionPredicates.ts` («deposit targets that are not cash», no role says it);
`inversionesPerfSeries.ts` (retirement and brokerage are in the wire shape); the mortgage and card
blocks of `accountPerformance.ts` that encode more than the kernel's side rule (the mortgage's first
month, the depto ledger as flow source, `liabilityPctMonth`'s fixed threshold); account placement
without `seedNavTree()` (needs a `placeAccount` in the creating transaction and a boot seed that
stops regenerating membership).

### Wave 8b — one node-value rule, dead guards (three in parallel; before wave 9)

Before wave 9 so that its rounding and clock differences are reviewed alone (wave 9 may move dollar
figures; the payload baseline is retaken after 8b), and so `ut-card-currency` finds one netting call
site. Not started.

| Stream | Does | Done when |
|---|---|---|
| `ut-node-value-2` | the policy decisions below; the netting primitives of `cashEqsBucketNet.ts` into `nodeValue.ts`, with `netLinkedCreditCardFromCashConsolidated` and the inline Σ of `dailySeries.ts` on it; `synthetic_group_color_rgb` deleted (9 payloads lose an unread field); the three-slug set of `checkingDescriptionPredicates.ts` as a role (one migration); the five archived scripts' import path | every reader passes the same policy, or the difference is a decision listed here; each payload difference listed |
| `ut-placement` | `placeAccount` in the creating transaction (`createPanelAccount.ts`, `fintualCertImport.ts`); the boot seed stops regenerating membership | no `seedNavTree()` call outside boot; identical nav payloads |
| `ut-dead-guards` | the guards under «Removable now» below, the row fixes under «Needs the rows fixed first» as migrations, the route and state-file items | each removal listed with its count check; identical payloads except where a row fix says otherwise |

Node-value decisions for `ut-node-value-2` (numbers as in the wave 8 list):

| # | One rule | Payloads that move |
|---|---|---|
| 1 | a missing linked-card rate throws; also `linkedCcOffsetAt` (`cashEqsBucketNet.ts`, returns 0), `dashboardPagePayload.ts:64` (`?? 0`) | none |
| 2 | prior-day closes read `value_in_unit` | none |
| 6 | the netting role on one node; `isCashSavingsNavNode` goes | none (one migration) |
| 7 | one member filter | none |
| 3 | no caller `now` | 10 files, last float digits |
| 4 | `unit_coin` rounding everywhere | 35 files, sub-coin digits |
| 5 | `null_unless_netted` everywhere | measured report first, then a yes |
| 8 | the headline reads Σ member values, like the charts | measured report first, then a yes |

Where the `skip` came from (git history): the peso code subtracted the cards unconditionally; the
guard arrived with the dollar twin (before `3eec0eaa`, generalised by `2e277a21`, `87a933ff`) and
always meant «the conversion returned nothing, carry on un-netted». «No linked card» was always a
separate test. It is a silent fallback, unreachable in pesos.

Open with decision 1, not a deletion: a member whose value is null because a rate or a price is
missing drops out of a node's sum exactly like an account that did not exist yet (`nodeValue.ts`,
`accountValue.ts`, `accountMarkClpAtYmd.ts`, `accountMarkDailyCache.ts`, `accountTodayValue.ts`,
`accountValuationTimeseries.ts`, `groupMonthlyPerfConsolidation.ts`, `valuationTimeseries.ts`,
`dailySeries.ts`). `convertValue` and `holdingPriceAt` would have to report «no rate» apart from
«nothing held». Needs each rate table and each ticker's first price day checked against the first
holding day, on the live, demo and test databases.

#### Guards audit (2026-11-15, read-only, `main` at `ea0d4bed`)

Three audits (value side; cards, flows, movements; imports, routes, ingest, client). File and line
for every item are in the session notes (`obsolete-guards-{valuation,cards-flows,imports-client}.md`);
the counts below were read on the live copy of 2026-11-15. Items not marked «count» are the audits'
reading of the code, to be re-proved by the stream that removes them.

**Removable now — the stored state is gone (count 0 on the live copy):**

- The retired aggregate stocks account (`import:excel|key=stocks`, leaf `individual_stocks`): the
  filter in about 12 files (`dashboardAccounts`, `fxBidAskGaps`, `fxConversionWarningScan`,
  `valuationTimeseries`, `accountDetailBundle`, `flowsDeposits`, `checkingCartolaLoaders`,
  `routes/accounts.ts`, …) and `LEGACY_EQUITY_LEAF_KINDS`.
- Mortgage stored-valuation fallbacks (`accountMarkClpAtYmd`, `accountTodayValue`, `valuationLatest`,
  `liabilitiesValuation`); add the mortgage refusal to `POST /api/accounts/:id/valuations`.
- `deleteLegacyOpeningMovements` on every anchor sync (`checkingCartolaBalances.ts`).
- The AFC true-up legacy note keys (`afcCertImport.ts`).
- `note NOT LIKE 'import:excel%'` on `income_entries` (`flowsCheckingInflows.ts`).
- A superseded card resolved from `import_key` and the registry file (`cards/lifecycle.ts`).
- The legacy-account arms of the Fintual goals poll (`matchGoalToImportNotes`, the
  `!isFintualCertV2AccountNotes` arms and `cleanupMistakenPollDayFintualValuations` in
  `fintualApplyShared.ts`, `fintualRealAssetNav.ts`, `accountSyncSources.ts`,
  `accountFundSeriesKey.ts`): no such account exists. Still to check: every goal id of the last
  snapshot is in `FINTUAL_GOALS`, and the goal-map file names no `import:excel` key.
- `fintual_goal` decided by key prefix where the role is read on the next line (`accountProfile.ts`,
  `accountChartInactive.ts`).
- AFP / AFC «no series» defaults (`accountProfile.ts`); check the demo and test databases too.
- The cash ledgers' non-finite fallback to a stored mark (`accountMarkClpAtYmd.ts`).
- The `flow_id` null skip (`flows/flowIdentity.ts`) for movements, card lines and plans.
- Card line currency guessed from the dollar twin (`ccAnnulmentWriters`, `ccFeedMirror`,
  `ccFeedCuotaPurchases`, `ccOpenWebPastePdfReconcile`, `flowsExpenses.ts:787`): the line stores its
  currency and none is a third one.

**Removable now — provable from the code:**

- Value core: the `allFinite` branch of `portfolioGroupValueAtDate.ts`; the `storedTodayTail`
  fallbacks for a property and a card and the duplicated coin block (`accountTodayValue.ts`); the
  card `bookMark` after the same read returned nothing; `isHomeCurrency(unit) ? markClpAt :
  accountValueAt` (`accountMarkDailyCache.ts`); the bucket slug in the mark-series key and the unused
  fields and parameters that carry it; `ensureBidAskForPaymentDate`, the mid fallback beside it and
  the `buy_rate_missing` code; the `sqlite_master` probe of `accountSyncSources.ts`; `> 0` re-checks
  on stored rates (CHECK constraints); a malformed `asOfYmd` read as today (`accountPosition.ts`).
- `FacturadoClpResolver` and its twice-declared type: a direct import closes no cycle now (confirm
  with `check-deps`). The other injection hooks stay: `registerCardLineWriteFrame`,
  `registerExpenseLinkSync`, the sync scheduler signal and the cache listener each close a cycle if
  imported directly. Stale «cycle» comments: `cards/lineWriteSession.ts`, `expenseLinkSync.ts`,
  `cards/purchases.ts`, `monthPrecisionAccountKinds.ts`, `accountSyncSources.ts`, `db.ts`.
- Hand-rolled coin comparisons beside `sameCoin` (`ccFeedMirror`, `ccAnnulmentWriters`,
  `ccFeedCuotaPurchases`); movement shape checks the table's constraints forbid
  (`movementTransfer.ts` `absAmount` on stored rows, `isMovementTransferRow`); `movementClpLegOrZero`
  where the SQL already selected a peso leg (`expenseDepositLinks`, `ccPaymentMirrors`,
  `checkingExpenseRefunds`) → `requireMovementClp`; `flowsPl.ts` a non-finite `nominal_pl` read as 0
  where the chart builder throws; `ccParsedStatementsApply.ts` last4 parsed from `import_key`.
- `db.ts` `execMigrationSql` swallowing «duplicate column name»: no migration adds a baseline column.
- Routes: 500s answered by hand, which skip the terminal log (`routes/flows.ts`, `routes/market.ts`
  twice, `routes/accounts.ts`); catch-all 4xx in `routes/sync.ts` (three, status chosen by message
  text), `routes/movementMirrors.ts`, `routes/jobs.ts`, `POST /api/watchlist`; the dead `equity_eod`
  sync source; enum query params that default on garbage; `ingestAuth.ts` reading `DEMO_MODE` live.
- State files wave 6 did not reach: `fintualApiLib.ts` `loadGoalIdOverrides`, `globalSyncStale.ts`
  `readFintualLastCheckedAt`; ingest `runGuard.ts` (a corrupt file disables the bank-traffic guard),
  `documentLedger.ts`, `email/fetch.ts`.
- Ingest `runner/runRequest.ts` reads its seven gates with `=== "1"`: one strict flag parser in
  contracts, shared with the server's.
- `cfraserPaths.ts`: two exports with no importer; the `CFRASER_CSV_DIR` probe (check the env on the
  home server first).
- Client: the dead `group` / `subgroup` parameters (`api.ts`, `queries/keys.ts`,
  `portfolioNavFromApi.ts`); the `usd-fine` unit; `?? []` / `?? 0` on fields the contract requires
  (`NavTreeNodeDto.children` at 10 sites, `stock_units_inflow`, `purchases_completed`); the coverage
  fallback of `LiabilitiesGroupPage.tsx`; `VITE_DEMO_MODE` read six ways.

**Needs the rows fixed first (count on the live copy):**

| Guard | Rows | Fix |
|---|---|---|
| `Total mensual (Gasto)` / `synthetic:` expense rows hidden by text (`flowsManualExpenses.ts`) | 78 / 79 | delete or mark them in a migration |
| `flow_id` null on `expense_entries` | 299 | check they are the rows above, then backfill |
| the legacy `usd` key of stored cupo-check details (`ccBankCupoCheck.ts`) | 820 | rewrite once |
| a timestamp stripped from message titles at render (`MessagesTable.tsx`) | 106 | rewrite once |
| materialized `mid_spread_inferred` bid/ask rows (`rates.ts`, `fxBidAsk.ts`) | 1456 | delete, with the request-time writer in `fxBidAskGaps.ts` |
| the card pre-anchor path (`linkedCreditCards`, `accountMarkClpAtYmd`, `cardValueInUnit`, `ccOwedWalk`) | 1 card with valuations and no anchors | look at that card |

Not counted yet: `cc_proxy_tickers` (no row on the live copy, so the default is the only path);
accounts whose leaf has no `kind_slug` (the `parent__kind` parsing in three files);
`credit_card_master|` tests against the profile kind; coin-leaf accounts without a ticker;
`SBIF_*` env fallbacks; the demo analytics hand migration; `expenseDepositLinks.ts` catch-and-continue
(narrow it and count the throws on a copy); the client's three-payload fallback chains
(`deptoAccountSummary.ts`, `CreditCardSummaryCards.tsx`); the legacy localStorage key of
`projectionsOverrides.ts`.

**Goes with a later stream (add to its description):**

- Wave 9 `ut-card-currency`: the skip-on-null billing sums (`ccBillingBalances.ts:133, 718, 782,
  316-350, 812`; `ccBillingViews.ts:192, 364, 371, 416, 950, 1142`) — null means a zero amount (10
  lines, legitimate) and also a missing rate; `?? 0` on the peso/dollar view in about 12 files, where
  a third-currency line reads null; the two-slot cascade of `ccExpenseAmountClp.ts`;
  `isFinancingChargeLine` and `isCcTraspasoDeudaMerchant` on stored lines (the kind says it).
- Wave 9 `ut-bank-currency`: `flowsDepositsReconciliation.ts:363` (a third-currency deposit reads 0
  pesos), `checkingTransferLegReconcile.ts:44`; `racionalEmailImport.ts` and `brokerAdapter.ts`
  `catch { return null }`.
- Wave 9 `ut-dto-money`: the `amount_usd` twins of the expense piece split; `AccountImportPanel.tsx`,
  `MortgagePaymentForm.tsx`.
- Wave 10 `ut-flow-id`: `legacy_key` / `flowIdForKey` fallbacks, `line_fallback_missing`, the
  `synthetic:%` parser-row tests.
- Wave 10 `ut-movement-provenance`: card-payment debits recognised by regexes on `movements.note`
  (`ccPaymentMirrors.ts`); the trigger's nine `note LIKE` arms for `source_kind`
  (`flows/flowTriggerSpecs.ts`). (`auto:user-declined-auto-category` moved to the column
  `flow_notes.declines_auto_category`, migration 411.)
- Wave 10 `ut-client-slugs`: 51 slug literals; the mortgage loans found by slug substring in
  `LiabilitiesGroupPage.tsx`; the marquee labels chosen by slug.
- Typed input errors: `createPanelAccount.ts` and `optionAssignment` mark errors with a `status`
  property, which keeps four route catches alive.
- Client re-summing, beyond the three files of the backlog: `flowsDisplay.ts`
  (`rollupChartPointsByYear`), `flowsOverviewRows.ts`, `ExpensesPage.tsx`, `expenseDepositLinks.ts`,
  `ccExpenseCategories.ts`, `ValueTreemap.tsx`, `UsTaxReturnSections.tsx`,
  `dashboardTimeseriesYearly.ts`.

**Keep (looked like guards, are rules):** `requireStoredCardLineKind`; `isDivisasAbonoPaymentLine`;
merchant classifiers on rows not stored yet; `valuationValue.ts` `isCurrencyCode`;
`flows/flowTriggerCheck.ts`; the scheduler, telemetry and network catches; per-document report rows
of the importers; `dashboardNavSnapshotCache.ts` shape check; the optional card-ledger fields.

Docs pass: AGENTS.md still names `setRateIndependentAccountsResolver` (gone; the series carries
`rate_independent`).

#### Wave 8b status (2026-11-15, merged on `untangle-2`)

Run as four streams: `ut-node-value-2`, `ut-dead-guards-server`, `ut-dead-guards-edges` in parallel
(the dead-guards stream was split so no file had two owners), then `ut-placement` (it shares
`seedNavTree.ts` with the first). Merged tip: typecheck and conventions ok; check-deps 1378 files,
0 files in cycles; server 3776, client 481, ingest 491, contracts 148 passing. Live-copy rehearsal
of the merged tip against a same-hour dump of the base: 19 of 1531 files differ, all intended (9
lose `synthetic_group_color_rgb`, 9 move in the last float digit from decision 3, the index's byte
counts); `ut-placement` on top: 0 differ. Migrations 336, 337, 341, 346.

Node-value decisions, as they ended:

| # | Result |
|---|---|
| 1 | Applied. A missing linked-card rate throws everywhere (`missingCardRate` is gone), also `linkedCcOffsetAt`, `convertLinkedCc`, the footer, the value map's card input, `dashboardPagePayload.ts`. Cards owing nothing need no rate. |
| 2 | Applied. One value source (`accountValueAt`); `peso_mark_reframed` deleted. |
| 7 | Applied. One member filter. |
| 6 | Applied. The netting is declared on `cash_savings` only (migration 336); a net-worth bucket nets through the declaring node inside it (`nettingGroupOf`); `isCashSavingsNavNode` deleted. |
| 3 | Applied. No caller `now`. 9 files move in the last float digit. |
| 4 | **Not applied.** Flipping the policy moves 232 files, not 35, and breaks equalities: a total that is Σ rounded parts stops matching the headline beside it (up to about a coin). Rounding belongs where a figure and its total are assembled, not in the node policy. Open decision. |
| 5 | Measured: 0 payloads move with `null_unless_netted` everywhere — ledger accounts read 0 before their first movement, so the empty rule almost never fires. Collapsing it is free on this data (check the demo and test persons); it needs `BucketValues`, three `DashboardOverviewDailyPoint` fields and the value map's basis nullable. |
| 8 | Measured: Σ members always moves 44 files (usd, eur) in the last float digit, only under `prior_closes`; consolidated closing vs Σ members is identical or sub-coin on every close of every bucket. Safe to apply. |

Member-null question: 0 reads over 40 accounts × 3912 days × 3 units return null while a quantity
is held (no missing rate, no missing price; today's live reads not counted). Nothing to fix on this
data; the split of «no rate» from «nothing held» stays a design note.

Also done by `ut-node-value-2`: the netting primitives and the last two loops are on `nodeValue.ts`
(`cashEqsBucketNet.ts` keeps the footer and the consolidated helper); the mark-series cache is keyed
by account id; `synthetic_group_color_rgb` deleted; `portfolio_groups.investment_deposit_target`
(migration 337) replaces the three-slug set.

`ut-placement`: `server/src/accountPlacement.ts` (`placeAccount`, `removeAccountPlacement`,
`placeAllAccounts`, `assertAccountsPlaced`); panel create/update, the Fintual certificado import,
`POST` / `DELETE /api/accounts` place in their own transaction; the seed creates groups, links,
overlays and the Pasivos subtree only; boot asserts every account is placed. Stored membership
equalled the seed's derivation on the live copy, the Vitest person and the demo, so no migration.

Audit claims the streams corrected:

- The 79 `synthetic:` expense rows are real, shown gastos lines: they stay (only the note branch
  went). The 78 `Total mensual (Gasto)` rows are retired excel totals; deleting them moves
  `GET /api/expenses` (no client caller) and three fx bid/ask gaps — not shipped, a decision.
- The 299 `expense_entries` without a flow are the place bills, flow-less by design.
- The 1456 `mid_spread_inferred` rows cannot be deleted: 57 no longer equal today's mid ± spread,
  101 sit on days with no `fx_daily` row. Kept; the global sync writes them, no request does.
- The legacy Fintual goal map on the laptop names `import:excel` keys for all four goals; they are
  inert now (accounts resolve by the certificado key).
- The message titles: the 106 rows are old log rows outside what the endpoint returns, so the
  payload did not move.
- All 40 accounts sit on a leaf with no `portfolio_groups.kind_slug`: the `parent__kind` parsing is
  the live path. The kind belongs on the leaf (`asset_groups.kind_slug`), with 47 call sites.

Behaviour changes (deploy notes):

- The ingest service refuses to start when a gate holds anything but `1/true/yes/0/false/no`/unset
  (`INGEST_RUN_DRY`, `NW_TRACKER_{FINTUAL,RACIONAL,STATEMENT_JSON,AFP_UNO,AFC}_APPLY`,
  `NW_TRACKER_FULL_REIMPORT`); `true`/`yes` now mean on. `INGEST_SERVICE_PORT` must be a port.
  The flag rule lives in contracts (`formats/flags.ts`).
- A corrupt state file throws where it read as empty: ingest `.scraper-run-state.json`,
  `.scraper-documents.json`, `.broker-email-state.json`; the server's Fintual goals snapshot (a 500
  on `/api/sync/status`) and goal map. Check they parse on the home server before deploying.
- The Fintual poll fails its step on a live goal that is not tracked or has no certificado account
  (was skipped with a warning): a new goal must be added to `fintualGoals.ts`.
- Boot fails on an account a bucket holds but that has no membership row. Anything that moves an
  account or adds a bucket outside the app (a migration, a script) writes the membership itself.
- A migration re-adding an existing column fails (was skipped and recorded).
- Routes: a watchlist symbol Yahoo cannot describe answers 502 (was 400); non-input failures in
  generic merchants, card-payment mirror convert and job complete answer a logged 500 (were
  400/409); `perf_levels`, `exclude_spending`, `personal_only`, `granularity`, messages `kind`
  answer 400 on an unknown value; `POST …/valuations` refuses a mortgage; the `equity_eod` source
  answers 400.
- New throws where a fallback was: a stored mortgage valuation, a non-finite card owed or cash
  balance, a certificado key without the `fintual_goal` role, an AFP account without a series, a
  coin leaf without a ticker, a third-currency line in the listing bucket, a malformed as-of day, a
  non-finite `nominal_pl`, a card master without `card_last4`, any non-ambiguity error in the
  deposit-link sync, a non-finite peso bucket.

Left by wave 8b:

- Decisions 4, 5 and 8 → wave 8c (decided: exact chart series, rounding with apportionment where parts sit beside a total); the net-worth group page's own total
  is un-netted, unlike the overview (found by decision 6).
- The read-time placement check in `loadNavTreeModel`: 72 test files insert accounts straight onto
  leaves; needs a shared «insert and place» fixture helper first. `seedLiabilitiesTree` and
  `linkExpenseAccounts` still re-derive on every boot. The account-bucket list is a hand list
  (`takes_accounts` / `linked_while_holding` columns would make it data).
- The AFC «no series» default (the Vitest person's AFC account has none; fix the generator).
- Typed input errors in `createPanelAccount.ts`, `optionAssignment`, `checkingExpenseRefunds.ts`;
  `buy_rate_missing` is recorded nowhere but still typed (contracts, `FxCoverageBanner.tsx`);
  `ccCardRegistry().superseded_master_notes` has no runtime reader; `coin()` in
  `ccAnnulmentWriters.ts`; `ingest/src/{afc,metlife}/fetchMain.ts` default `--min-interval` on
  garbage; `globalSyncState.ts` still rewrites `equity_eod`; unused `bucketSlug` / `opts` on
  `monthEndCloseClpForAccount` and optional slug fields on `MarkSeriesAccountRef`.
- The one retired card with valuations and no owed anchors keeps the pre-anchor path alive.
- The demo person's generator fails in `writeIngestHistory` (an installment plan whose billed cuotas
  cover its principal with one left to bill); present before this wave.
- Docs pass: `.claude/rules/valuation-series.md` (netting rule's home, `bucketValueInUnitAt` without
  `now`, month-end mark arguments, `primary_portfolio_group_id` set by `placeAccount`,
  `linkBucketSubtree`, the legacy `?group=` line); AGENTS.md (flag rule in contracts);
  `.claude/rules/ingest-protocol.md` and `ingest/README.md` (gates read at service start);
  `docs/history/afp-fund-accounts-plan.md`, `docs/history/demo-us-chapter-plan.md`, `docs/holdings-currency-plan.md`
  (names of deleted seed functions, «UNO Fondo A when undeclared»).

### Wave 8c — the last node-value decisions (one stream; before wave 9)

`ut-node-value-3`, alone, on the files of `ut-node-value-2`. Decided 2026-11-15. The payload
baseline is retaken after it, before wave 9.

| Step | Does | Expected payloads |
|---|---|---|
| 1 | Decision 8: the headline reads Σ member values always; the «consolidated closing first» path goes | 44 files (usd, eur), last float digit, under `prior_closes` |
| 2 | Decision 5: one empty rule, `null_unless_netted`; `BucketValues`, the three nullable `DashboardOverviewDailyPoint` fields (contracts and client), the value map's basis and `byGroup.value` become nullable. First check the Vitest and demo persons give the same answer as the live copy | none on the live copy |
| 3 | Decision 4, chart series: node values are exact; the daily overview stops rounding (it is the one site that does); `rounding` leaves the node policy | the daily overview's files, sub-coin |
| 4 | Decision 4, parts beside a total: first count the builders that serve parts next to their total in a unit (headline buckets, value map, composition rows, any other). Each rounds the total to the unit's coin, then spreads the leftover across the parts (the peso headline's apportionment helper, made unit-generic) so the parts add up to the total exactly | those tiles and rows, under a coin; every part-sum equals its total |

Rules for step 4: P/L inputs stay unrounded (rounding them moved `pct_total` by up to 0.12 on small
dollar balances); a chart point is never apportioned; the rehearsal asserts, for every changed
payload, Σ parts = total to the coin and |Δ| under one coin per path. Also here, since it is the
same code: decide whether the net-worth group page's own total nets the cards like the overview.

#### Wave 8c status (2026-11-15, merged on `untangle-2`)

`ut-node-value-3`, five commits, no migration, no client file. Merged tip: typecheck and
conventions ok; 0 files in cycles; server 3788, client 481, ingest 491, contracts 148 passing.
Live-copy rehearsal against the wave 8b dump: 65 of 1531 files differ, all intended. The wave 9
baseline is `/private/tmp/ut-wave7/baseline-w9` (the merged tip, 2026-11-15).

- Step 1: the headline reads Σ member values (`bucketValueInUnitAtRaw`); the consolidated-closing
  path left `portfolioGroupValueAtDate.ts`. 44 files, last float digit, under `prior_closes`.
- Step 2: one empty rule; `empty` left the policy; `BucketValues`, the apportionment, the wide peso
  shape, the daily liabilities map and the value map's basis are nullable (the DTO fields already
  were). 0 files on the live copy. **A person with an empty bucket does change:** on the Vitest
  person (no property) the real-estate bucket, its card and its allocation row read null where they
  read 0 (the card prints the existing «—»), and the value map in usd/eur has values where the
  empty leaf used to null the whole map.
- Step 3: node values are exact; `rounding` left the policy (`NodeValuePolicy` is
  `{ netsLinkedCards }`). The daily overview was not the only rounding site: the monthly peso chart
  totals and the composition lines rounded too. 12 files; everything under a coin except the daily
  overview's `net_worth`, which was Σ of four rounded buckets and is now the exact sum (up to about
  1.3 pesos), and projection outputs that flip by exactly one peso from a sub-peso seed.
- Step 4: `server/src/coinApportionment.ts` `apportionToCoin(parts, unit, { total? })` (largest
  remainder, coin from `currencies`, null parts take no share, throws on a total the parts do not
  round to). Done for the headline in every unit — today and the day, month and year closes through
  one function — its cards, the allocation rows, and the value map (`settleMapToCoins`: bucket
  frames take the headline's cards, each frame is apportioned over its children, each leaf over its
  listed accounts; a frame a coin or more from its headline bucket throws). 55 files, all under a
  coin except `prior_closes.day` in eur (one cent on three figures: they were rounded half-up apart).
  Checked on the dump: Σ buckets = net worth, card = bucket, map root = headline, Σ children = frame.

Behaviour changes: a node with no member value is null where it was 0; a netting node asks for the
cards' rate on every date, also where its members have no value (a new possible throw, not seen on
the three datasets); a consolidated cash row with no prior closing gets 0 less the cards' owed; the
wealth percentile throws on a year-end with no net worth.

Left by wave 8c:

- Parts beside a total, not done: card metrics below bucket level and the `accounts[].current_value`
  rows under a table total (needs a display value apart from `current_value`, a P/L input;
  `sumRowValues` still has its own empty rule); the cash card's `linked_balances` footer; the
  `liabilities_breakdown` beside the Pasivos root (total and parts come from different valuation
  paths: one source first).
- Printed precision: usd/eur cards print at adaptive precision, each on its own, so the payload
  adds up at the cent while printed whole-dollar figures can still miss by one. Client formatting.
- Fixed after the wave (2026-11-15): the day table's closing was the members' sum on the three
  groups whose total nets the linked cards (cash savings, Efectivo, net worth), while the month
  and year rows net it. The first reading («adds the liabilities' owed as positive») was wrong:
  the net-worth daily scope holds no debt account. `/api/daily-series?portfolio_group=` now nets
  the closing (and `delta`, the baseline) in the response only (`withLinkedCardsNetted`,
  `groupSubtreeHoldsNettingNode`); flow, P/L, %, the account lines and the shared series behind
  the % chains are unchanged. Rehearsal: 10 payload files differ (3 groups × units), those paths
  only. Still open: the monthly `valuation-timeseries?portfolio_group=net_worth` (no client
  caller) is un-netted; the % base of a netting group is the members' sum.
- The Vitest person answers 500 on `/api/benchmark-comparison?…portfolio_group=net_worth`.
- Test isolation: a test file that deletes a placed account with raw SQL leaves `sort_order` gaps
  for the files after it (one test settled; the shared «insert and place» fixture helper of wave 8b
  would end it).
- Docs pass: `.claude/rules/valuation-series.md` («same rounding», `apportionedBucketClpAt` /
  `consolidatedBucketValueClpAt`, «Unrounded; callers round once at the end»,
  `dashboardBucketDayPriorCloses`, the «Month-grain trap» sentence).

### Wave 9 — currency agnostic (one first, three in parallel, one last)

The codebase is ours to change: a dollar figure may move by a peso where the legacy dollar path and
`rates.ts` disagree, with each difference listed in the rehearsal.

| Stream | Does | Done when |
|---|---|---|
| `ut-fx-rates` (first) | `fxRates.ts` into `rates.ts`; bid/ask per pair (`BID_ASK_FOREIGN_CURRENCY`); the dollar sell-rate rule in `foreignCashAccounts.ts`; the 34 importers | no importer of `fxRates.ts` |
| `ut-card-currency` | one debt-frame path (`usdToClpAsDebt`, `debtFrameClpPerUsd` go); `facturado_foreign` only; owed per currency in «Upcoming»; the statement JSON apply, listing, receipt, planted-payment, traspaso, header-leg and manual-payment paths take any currency the issuer declares; a provisional close per currency; `usdDebtPaymentsForAccount` per currency | the euro-card and dollar-primary fixtures pass through every path |
| `ut-trade-currency` | trades, dividends, option premiums and a split's cash leg settle in the cash account's currency (`equity_dividends` CHECK); the movement create API and the cash form take any core currency; the legacy `usd` leaf slugs; broker withdrawal requests | a euro-settled trade fixture values and reports P/L |
| `ut-bank-currency` | the mirror-merge `_clp` columns renamed; the deposits reconciliation per currency; the `usd_account_feed` batch kind | identical reconciliation and mirror payloads |
| then `ut-dto-money` | `_clp` / `_usd` DTO keys that are not a legal or source-format fact become `{value, currency}` (card billing frame, upcoming payments, real estate, payroll, mortgage); `afp_override_*` renamed; upcoming items rounded by currency; the client reads follow | `convention-ok` marks only on legal and source-format facts |

#### Wave 9 status (2026-11-15, merged on `untangle-2`)

Six streams: `ut-fx-rates` first, `ut-card-currency` ∥ `ut-trade-currency` ∥ `ut-bank-currency`, then
`ut-dto-money` ∥ `ut-currency-seams` (three seams the middle streams each left in another's file).
Checks on the merged tip: typecheck and conventions ok, 0 files in import cycles (7015 edges; the
check-deps baseline is not rewritten), server 574 files / 3834 tests, client 495, ingest 491,
contracts 148. The first full server run on the merged tip failed while a dev server and Vite ran
in the same worktree; the rerun alone passed; the failing test was not captured.

Rehearsal on the live copy, each step against the dump before it: fx-rates 0 files differ; card,
trade, bank together 29 (28 `accounts_N_detail-bundle`: `summary.movement_create.cash_currency`
added; the index); dto-money 208, every renamed value equal after mapping old keys to new (43,950
compared, 0 unequal) except the declared rounding (below); currency-seams 2 (`accounts.json`:
`accounts[].cash_currency` added; the index). Migrations 359 (mirror-merge table rebuilt as
`out_amount` + `out_currency`, `in_amount` + `in_currency`; 702 rows before and after) and 360
(batch kind `usd_account_feed` → `foreign_account_feed`, 38 rows).

Done:

- Rates: `fxRates.ts` and `fxStoredRates.ts` deleted; `rates.ts` reads every pair from one registry
  (`storedPairRate`, `pairRateOnOrBefore`, `convertFlow`, `referenceAmountAtMid`, `pairKeepsBidAsk`,
  `pairBidAskOnOrBefore`); `foreignCashToClpAt` takes any cash currency; `fxLive.ts` knows live rows only.
- Cards: one frame path (`debtFrameClpPerUnit`; `usdToClpAsDebt`, `debtFrameClpPerUsd` and the
  two-slot cascade deleted); billing sums throw on a foreign amount with no rate; facturado, saldo,
  post-close evidence, provisional close, manual and planted payments, listing lines per currency;
  a financing charge is the stored kind. Fixtures: a euro card and a dollar-primary card.
- Trades: `stock_buy` / `stock_sell` / `dividend_payout` and option premiums settle in the cash
  account's currency (`validateTradeSettlement`), whatever the stock quotes in; a dividend into
  peso cash is accepted; the create API takes any core currency; one cash form
  (`AccountCashMovementsForm`) and the stock form post the chosen cash account's currency;
  broker withdrawal requests carry their currency. Fixture: a euro-settled trade.
- Bank: mirror merges store amount + currency per leg; the deposits reconciliation prices a
  foreign deposit at its own amount; one transfer-leg finder by currency.
- DTOs: upcoming payments are `Money` (schema 7), the card frame's keys lost `_clp` beside one
  `billing_currency`, place bills carry `currency`, the work-earning row lost its peso/dollar
  twins, `afp_override_*` → `mark_*`, `OptionAssignmentResult.amount` + `currency`, the fx
  warning code `reference_rate`. `convention-ok` marks in the dto folder: 278 → 218 (119 in `taxReturn.ts`).

Behaviour changes:

- A `stock_buy` / `stock_sell` without an amount is a 400 (it was accepted for a dollar stock).
- The stock form refuses the whole batch with a message when a row lacks a date or a trade its
  cash account (such rows used to be dropped silently).
- A card's statement-frame sum throws on a foreign amount with no rate (it used to skip it).
- Upcoming-payment `*_in_unit` figures are rounded to the unit's coin (usd/eur move < 0,01).
- `cc_manual_payment` over HTTP takes any currency the issuer declares; refusals are 422 from `requireCardCurrency`.
- A reconciliation inflow that is neither pesos nor a foreign deposit throws (it read 0 pesos).
- An older client on a new server finds no `_clp` card or real-estate keys: server and client deploy together.

Decisions left open:

- The card frame converts at the stored mid, not the debt side the plan named: the debt side of
  USD/CLP is the ask and would move peso figures by half the spread.
- Two rules value dollars: cash at the latest stored sell rate of any age; everything else at the
  bid observed that day or later, else mid less half the spread.
- `convertFlow`'s buy rate applies to a direct pair only (uf → clp → usd stays at the mid on both hops).
- The card frame DTO is flat keys beside `billing_currency`, not a `Money` per field.

Not done (still pesos and dollars):

- Cards: the statement JSON apply, the receipt paths, the traspaso pairing writer, the feed mirror,
  the feed close payload and the cupo check; 12 `?? 0` on the peso/dollar line view; the open
  bucket is created as a peso statement; the client formats the frame through `formatCardBillingPesos`.
- Trades: the leaf slug still names a cash account's currency (the declaration must agree; ~24
  fixtures insert undeclared leaves — needs the shared fixture helper); option tax lots, split
  notifications and the broker dividend statement are dollars.
- Bank: a foreign single-leg redemption is not in the reconciliation; internal transfers pair by
  rounded pesos; the cartola balance columns, `insertBankPesoMovement` and the anchor writers.
- DTOs: the mortgage family (~40 keys, several also DB columns or ingest fields), the expense
  piece's `amount_usd` twins, the card-payment mirror `amount_clp`.
- Rates: the dollar write path of `liveMarketQuotesSync.ts`; direct SQL on `fx_daily` / `uf_daily`
  in `watchlistStats.ts`, `ccInvestmentProxy.ts`, `us1040/fx.ts`.

Browser check (an agent, synthetic person, desktop and 375 px): home «Upcoming», a card page
in three period modes, Pasivos, income, both cash forms and the stock form (a deposit and a buy
submitted) render and work. Found, none from this wave unless said:

- The card page prints the raw key `account.creditCard.payByRule.ledger` (copy removed on main, 2026-11-12).
- A card's nav card shows «—» for deposits in usd/eur where pesos show 0 (`deposits: null`; the
  same in the pre-wave dump).
- `/real_estate` for a person without property requests a daily series that answers 404, four times.
- Wave 9 copy: the cash form's empty-date message is the add-account form's; its counterpart list
  shows other-currency accounts without a code; the stock form prints «Shares (units_delta)» and a
  new row defaults to a peso deposit on a dollar stock.
- A parser note from the card stream: `parseDdMmYyToIso("30/04/2039")` returned a 2020 date.
- Port 3299 holds a week-old server from the `untangle-client` worktree.

Docs pass owed (stale lines listed in the stream reports): `AGENTS.md` 32, 58–60, 66;
`.claude/rules/cards.md`, `instruments.md`, `market-data.md`, `valuation-series.md`, `expenses.md`,
`ingest-sources.md`, `client-ui.md`.

#### Wave 9 leftovers (2026-11-15, merged on `untangle-2`)

Waves 6–9 were pushed and deployed first (home server on `48d243d7`, 2026-11-15 22:57: six
migrations applied, no error in the server log, the first hourly ingest run on the new code clean,
16 steps). Then four streams in parallel: `ut-mortgage-money`, `ut-card-import-currency`,
`ut-form-copy`, `ut-docs-pass`. Checks on the merged tip: typecheck and conventions ok, 0 files in
import cycles, server 576 files / 3856 tests, client 499, ingest 491, contracts 148. Rehearsal
against the dump of the code before them: 11 payload files differ — 8 `accounts_N_detail-bundle`
and 2 mortgage-ledger payloads (the renames below; 25,050 values equal after mapping old keys to
new, 0 unequal) and `accounts.json` (`accounts[].ledger_currency` added). No migration.

Done:

- Mortgage payloads: a key ending `_loan` is in `loan_currency` (what the lender states: UF), one
  ending `_pay` in `payment_currency` (pesos), both named on rows, meta, scenarios, the form schema
  and the preview; a lone figure is `Money`. One edge mapper (`mortgageLedgerDto.ts`); the ledger
  in memory, the DB columns and the lender import keep their names. The payment form's body is
  typed (`MortgagePaymentInputDto`, `pago_pay`, `min_loan`, …). `convention-ok` in the dto folder: 218 → 182.
- Card import: a traspaso pairs the leg in the issuer's primary currency with one in any other,
  its implied rate within a factor of 1,25 of the stored mid at the close (the fixed 300–3000 band
  is gone); the statement JSON apply takes any declared currency («primary side» carries the
  header, any other side is lines only); the 12 `?? 0` sites read the line's own amount and
  currency; the open bucket is created in the issuer's primary currency; feed close, mirror proof
  and cupo gap are maps by currency on the server; a receipt carries its currency.
- Forms and display: the cash form has its own incomplete-row message, counterpart lists show each
  account's currency and offer only accounts that can be that leg (`ledger_currency` on
  `GET /api/accounts`), the empty text lists the kinds offered; the stock form's labels, default
  row kind (a stock buy) and hint; the card page no longer renders the removed pay-by-rule note and
  prints ISO billing dates; a group with no accounts requests no daily series; two rates-page fixes.
- Docs: `AGENTS.md` and the ten topic files checked name by name against the code (3,474 names,
  159 gone, 115 fixed, 44 left on purpose) and the rules whose meaning changed rewritten.

Behaviour changes:

- Server and client deploy together: no `_clp` / `_uf` mortgage keys on the wire; a payment body
  under the old keys is a 400.
- A traspaso more than a factor of 1,25 from the stored rate of its close, or with no stored rate,
  throws at import. The nine links on the live copy sit at 1,02–1,07.
- A foreign cuota line or pending cuota purchase with no stored rate throws (it read 0); a dollar
  cuota line is compared with manual plans at its converted pesos (it never matched). The live copy
  has no non-peso cuota line.
- `card.statement` in an undeclared currency is `unsupported_currency`; a declared third one is written.
- `GET /api/accounts` reads every account's profile: an account with an invalid profile fails the list.

Left:

- Mortgage: `ExpenseDepositLinkDto` (`payment_clp`, `amortization_clp`, `carrying_clp`; two are
  `flow_links` columns and the rename runs through a card file); `closing_balance_uf` /
  `uf_clp_day` on the monthly performance row; the form and table copy still says CLP / UF; the
  ledger in memory is one fixed pair (UF loan, peso payments).
- Cards: the feed close and receipt wire contracts (`billed_clp` / `billed_usd`, `amount_clp` /
  `amount_usd`); cuota plans are peso contracts and the reconcile row is two slots; `cardLineKind`'s
  two-slot input; the client's `formatCardBillingPesos`; no issuer fixture with a listing feed and
  a second currency, so `applyCardStatement` is not run end to end in a third currency.
- Small: the server still emits `pay_by_rule_i18n_key`; the facturaciones DTO still carries the
  unread dd/mm dates; `AccountUnitsFlowForm` / `AccountBookMovementsForm` filter counterparts by
  slug; a stock form's deposit row says «CLP amount» on a dollar stock; `ccManualPaymentMain.ts`
  (ingest) refuses a currency other than pesos or dollars.
- Found by the docs pass, in code: dead code after migration 294 (`listBudaAbonosWithoutRealOutflowLink`,
  the `checking_gap_deposit_mirrors` entries in `markInputTriggers.ts`, `EXPENSE_KEY_PREFIXES.gap_mirror`,
  two unarchived scripts); comments naming removed things (`lineMoney.ts`, `flowsMortgageCarrying.ts`,
  `accountPerformance.ts`, `ccDailyHistorialBlock.ts`, `dashboardChartMarkTotals.ts`); four files
  import `accountValueInUnitFromClp` under its old name; `dashboardCcUpcomingPayments.ts` keeps
  `amount_clp` / `billed_clp` inside.
- Docs sentences left because the code did not settle them: «Not yet on the rule: the deposits
  reconciliation, and UF window flows» (valuation-series); the London market's «still peso/dollar-only»
  list (instruments); «full-history daily series in both units»; the Fintual publisher lag's «two
  scheduler intervals»; «Own copies remain in …» (ingest-sources); the mark-cache trim windows;
  «debt fx» in the dollar payment bullets (expenses) — the rate is the stored mid; the crypto
  missing-close readers. `PARSERS.md` (untracked) still names removed functions.
- The README's «known 500s on `/api/mortgage-prepayment-comparison`» no longer hold (fixed in the note).

### Wave 10 — optional structural, each needs a yes

`ut-flow-id` (`flow_id` on the wire, `legacy_key` retired, line categories on the flow),
`ut-movement-provenance` (cartola, daily-feed and mail identity out of notes), `ut-folders` (the flat
folder by domain, one domain per commit, alone; also rewrites the topic files' `paths:` globs),
`ut-client-slugs` (slug branches and colour-by-name, with the server fields they need).

### Wave 11 — behaviour and schema, each its own rehearsal and decision

Cost out of P/L and the pre-tax account (as corrected above), and the `movements` → `flows` merge:
105 server files read `movements`, 33 foreign keys reference it. It needs wave 7's single writer first;
decide after wave 8.

### Dropped (with what is given up)

- Instrument events: one split on file; the first spin-off or merger reopens it.
- Card-day capital flows and the card-line claim rule: no case on the real data.
- The other nine `pairOneToOne` adoptions (transfer notices, wires, the deposit matcher, mirror pairs,
  receipts, bills, …): each keeps its own ambiguity handling.

### Backlog: refactors for later waves

Kept here so each wave adds what it finds. Not scheduled.

- `valuationTimeseries.ts` (2342 lines, fan-out 52), `flowsCheckingGastos.ts` (1583), `globalSyncAll.ts`
  (1443), `flowsExpenses.ts` (1407, fan-out 59), `ccBillingViews.ts` (1288), `ccInstallmentLedgerDb.ts`
  (1270), `cards/purchases.ts` (1208), `seedNavTree.ts` (1049), `movementUnitsPolicy.ts` (1045): split by concern.
- `db.ts` fan-in 337 and fan-out 51: the connection apart from migrations and seeds.
- `chileDate.ts` fan-in 158: into the contracts formats.
- The ~128 nav slug literals on the client and the four-bucket literals on the server.
- `credit_card_master|` import-key tests (4 files) and `__` slug parsing (4 files, 3 SQL `LIKE`s): a
  kind column on `asset_groups`, the issuer from `credit_card_account_config`.
- Note-text branches left after wave 10: `afpUnoValuation.ts`, `fintualFundUnitDaily.ts`,
  `merchantExpenseNotes.ts`, `afcCertImport.ts`, `fintualCertImport.ts`, `budaWallet.ts`,
  `checkingDescriptionPredicates.ts`, `checkingCartola{Balances,Import}.ts`.
- 7 `UPDATE cc_statement_lines` sites in 5 files and the importer's own insert / delete, outside `cards/lineWrites.ts`.
- Merchant-string payment writers (`"PAGO"`, `"ABONO DE DIVISAS"` literals in 3 writers) onto the stored kind.
- Routes hardcoded in `client/src/App.tsx` beside the server's `route_path`.
- localStorage readers outside `usePersistedPref` (sidebar, tour, wealth percentile, projections, the three preference files).
- Ingest: `santander/importStatementsMain.ts`, `afpUno/fetchMain.ts`, `grocery/inbox.ts` onto `sendStaged`;
  `commaCsv.ts` has no contracts counterpart; 55 pass-through root npm scripts.
- Ports 3001 / 5173 / 4173 hardcoded in `server/src/config.ts`, `client/vite.config.ts`, `client/src/api.ts`.
- `DTO_SCHEMA_VERSIONS` covers 5 persisted payloads; the other DTO files carry none.
- Client re-summing: `ccYearlyRollup.ts`, `DepositsReconciliationPage` total, `ccExpenseLineBuckets.ts`
  (`CC_EXPENSE_TOTALS_EXCLUDED_SLUGS`, `sumLineAmountsClp`).
- Internals-bound tests (`liveTickIncrementalRebuild`, `visitedPagesWarm`, `syncDimmingWatch`,
  `dashboardAccountRowCache`, `markInputChanges`) and the behaviours with no synthetic coverage listed in «Notes from wave 5».

Found by wave 6:

- `db.ts` (fan-out 53) is three things: the connection and wrappers, the baseline and seeds, the
  migration runner with its hook table (which could be `migrationHooks/index.ts`).
- About 14 `run…NNN` hooks live inside `markInputTriggers.ts` beside the living
  `CURRENT_MARK_INPUT_SPECS`; nearly every hook imports `writeLogTriggerSql` from it.
- `flows/flowTriggerSpecs.ts` is true only for the movement, card-line and plan triggers
  (`manualFlowValues` / `incomeFlowValues` are stale against what migration 316 installed); the boot
  check should cover every flow trigger once each has one current definition. (Since migration 397:
  `FLOW_SOURCES` states every installed insert trigger, `FLOW_SOURCES_279` is the frozen list the
  early hooks install, and `triggersCurrent.test.ts` holds every mark, write-log and flow trigger to
  its builder; the boot check still covers only the movements trigger.) A unit test pinning
  the SQL generated from `LEGACY_FLOW_KIND_MAP` would catch a new kind in CI.
- Hooks 252, 279, 280 and the vendor-catalog hooks still run live key and vendor code. A baseline
  squash to about 335 would retire most of `migrationHooks/`.
- `fxRates.ts` is three unrelated things (re-exports of stored and live dollar rates, peso↔dollar
  payment conversion, UF readers); `fxStoredRates.ts` is the leaf. Wave 9 `ut-fx-rates`.
- `portfolioGroupTree.ts` is mostly thin wrappers over `navTreeModel`. No route reads `group=`/`subgroup=`
  and no client caller passes them (the parameters in `api.ts` are dead, wave 8b); `api_subgroup`
  is read as a page-kind fact on both sides (`liabilitiesPageKind.ts`, `groupPageChartViews.ts`,
  `valuationTimeseries.ts`, `groupChartBuckets.ts`), so it stays until `ut-client-slugs`.
- The watchlist ticker-list readers that `globalSyncAll` and `equityEodSync` import sit in
  `watchlist.ts` beside CRUD and the Yahoo backfill; `globalSyncStale.ts` mixes the source table, the
  stale rules and the forced state; `importSyncDocumentFilePath.ts` (592 lines) mixes paths, cartola
  readers and coverage months; `brokerageFlowMovement.ts` has a mid-file import.
- `routes/accounts.ts` `GET /api/accounts` has inline SQL with a legacy stocks filter.
- `checkingExpenseRefunds.ts` marks input errors with `Object.assign(new Error, {status})`; redundant
  `try { … } catch { res.status(500) }` wrappers in `routes/market.ts` and `routes/flows.ts`.
- The «read a JSON state file, move a corrupt one aside» code is written three times
  (`globalSyncState`, `sbifApiGate`, `demoMarketPublishJob`); the saves write in place, not temp + rename.
- `cfraserPaths.resolveCfraserCsvDir` probes for a retired CSV; `fintualApiLib.loadRootDotenv`
  duplicates `rootDotenv.ts`; the legacy `SBIF_*` gate names.
- Client: `panelAccounts()` invalidates `dashboard("clp")` and `dashboard("usd")` by name; the account
  forms invalidate only the current unit's bundles and never the daily series or group pages (one
  `accountChanged(id)` resource); `MortgagePaymentForm` and `CheckingLedgerAnchorForm` skip
  `accountFlowsAll`; inline `useMutation` in the account and panel forms; mutation hooks in
  `queries/hooks.ts`; `RatesPage` passes pre-translated labels down two levels.
- Ingest: one strict `parseChileanPesos` in contracts for the seven private «whole pesos, dot-grouped»
  helpers and one «either grouping mark» reader for the three copies (`cardFeed`, `webPaste`,
  `appStoreMail`), each acceptance difference decided; the `fail` / `need` helpers re-declared per
  decoder; dd/mm/yyyy built by hand in four decoders; `email/fetch.ts` mixes the fetch with staging
  paths; `parsedCartolaPdfEntrySchema.skipped` should carry the `CartolaSkippedRow` shape.

Found by wave 7:

- Movements: 13 live scripts under `server/scripts/` write `movements` with raw SQL (the guard covers
  `server/src`); each writer repeats «insert the movement, then its side row» by hand (loan payments,
  mirror merges, contribution periods, synthetic-transfer records, dividend details,
  `card_to_card_payments`, `option_assignments`) — one paired writer per aggregate;
  `convertMirrorPairs` and `convertCcPaymentMirrors` duplicate one sequence; the checking anchor is
  written by two near-identical upserts; `deleteAccountMovementsByNote` finds anchor and cartola-month
  rows by note prefix (`flow_evidence.source_kind` could); units arrive as strings from the broker
  planners and numbers elsewhere; `repointMovementReferences` updates `payroll_work_earnings`;
  `movementWrite` sessions are used by 7 writers only (wrapping the rest adds a deposit-link sync).
- Card kinds: `card_payment` cannot tell a divisas abono from a named payment (117 lines on the live
  copy), hence `isDivisasAbonoPaymentLine`; `expensePaymentNames.isPaymentLine` stays on text because
  `markFinancingCostLines` drops the line kind before finished lines reach it and `latestMovements`;
  `isFinancingChargeLine` in `ccBillingBalances.ts` re-derives the kind from the merchant;
  `ccExpenseCategories.ts` has 4 traspaso-merchant tests on stored lines;
  `isPaymentLikeCreditMerchant` is wider than the classifier (a credit opening with PAGO / ABONO is
  stored `card_refund`); `ccFeedCuotaPurchases.ts` `CcOpenBucketLine` belongs to no stream.
- Matching: the recurring occurrence matcher is sequential (each occurrence's expected pesos depend
  on earlier decisions) and needs a helper mode for that; `ccPlantedCharges.absorb` is asked one line
  at a time because the importer decides as it goes; `ccPaymentMirrors` (fx band),
  `ccFacturadoFinancingAuto` (subset sums) and the receipt matchers (split charges, guesses) need a
  sum or band matcher; `equitySplits.ts` keeps `SPLIT_GUARD_MAX_GAP_DAYS`.
- Client tables: `ColumnTable` needs a column shown in both renderings (the mirror-pairs checkbox), a
  bare unlabelled card cell (active plans), a merged desktop cell built from sub-fields (the
  dividendos sheet); `ProductConfigPanel` needs its per-row form state lifted; the three income line
  tables and the Flows P/L per-bucket tables are raw tables with no cards; `PaginatedTable` +
  `useClientPagination` + `ColumnTable` is repeated seven times; `GroceriesPage` fetches outside
  react-query; two `colFacturadoTotal` keys. Desktop and mobile disagree in about a dozen places
  (a field in one only: barcode, alias count, city; muted in one only; the dividendos subtotals).
- Rehearsal: `server/data/.global-sync-state.json` has no env override, so a worktree or a fresh
  checkout cannot serve the daily surfaces without a hand-made file.

Found by wave 8:

- Hubs to split by concern: `ccExpenseCategories.ts` (slug constants, merchant-key normalisation,
  category resolution, purchase-key resolution, assignment writes); `flowsExpenses.ts` (the 500-line
  card-line builder, the step pipeline, the split expansion, the payload); `ccBillingBalances.ts`
  (the owed-line stream, the fx-date helpers, the snapshot reader, and `patchCreditCardBillingConfig`,
  a config write `ccAccountConfig.ts` imports the whole file for); `flowsCheckingGastos.ts` (deposit
  and capital-return matching beside line building; `checkingGastosMovementPurchaseKey` belongs with
  the keys); `checkingCartolaLoaders.ts` (foreign-checking readers, the deposit-match pool, the
  cartola loaders); `ccWebPasteParse.ts` hosts a card lookup and imports the importer;
  `ccAdditionalCardExpenseMatch.ts` carries the «user declined auto category» note helpers.
- Re-export seams left so outside files did not change, each retired by pointing its importers at
  the leaf: `flowsExpenses`, `ccExpenseOriginLabel`, `expenseDisplayNames`, `ccNotaDeCreditoPairing`,
  `expenseDepositLinks`, `flowsExpensesGastos`, `ccAccountConfig`, `accountDeposits`, `budaWallet`,
  `liabilityTree`, `navTree`, `groupChartBuckets`, `groupMonthlyPerfConsolidation`,
  `accountPeriodMarks`, `valuationTimeseries`.
- `accountChartInactive.ts` reads `monthlyPerfForAccountId` for its tail test, so the nav tree sits on
  the whole monthly performance stack; `accountPerformance.ts` builds first-month and later-month rows
  in two near-parallel functions; `GROUP_TAB_VAL_TOTAL` is declared twice;
  `accountValuationTimeseries.ts` carries per-kind date augmenters and the depto overlay constants.
- `dailySeries.ts` imports `isCreditCardAccountId` through `ccAccountConfig.ts` (the billing stack);
  `expenseLineTypes.ts` imports `PaymentReceiptDto` from `paymentProcessorReceipts.ts` (could come
  from contracts); `budaAccounts.ts` finds coin accounts by an asset-group slug `LIKE`.
- Three member listings feed one node-value function (`listAccountsForDashboardBucket`,
  `listAccountsForGroupTab`, the composition rows): one `node.members()` from `navTreeModel`.
  `slugMarkTotalsAtDatesClp` / `slugValueInUnitAt` are wrappers that differ only in policy.

### Backlog: ledger amounts as integer minor units (considered 2026-11-15, not scheduled)

Asked after wave 9: handle money as integers (cents) and divide only for display, to avoid
floating-point arithmetic. Recorded for later; nothing is decided.

What it can and cannot cover:

- Ledger facts (a movement, a card line, a cuota, a payment, a bank balance) are exact amounts a
  source printed: integer sums are exact and equality needs no tolerance.
- Derived values stay floating point under any design: a holding is units × price × rate, chart
  series, P/L and returns are exact and unrounded by decision (wave 8c), a converted amount is a
  division by a rate.

State when considered: money columns are `REAL`; `currencies.minor_digits` is 0 for pesos, 2 for
dollars and euros, 4 for UF; every movement on the live copy is a whole coin of its currency
(checked on `movements` only, not card lines or the other money tables); most rows are pesos,
exact in `REAL`; about 205 server files call a rounding function.

Two options:

| Option | Does | Gives | Costs |
|---|---|---|---|
| A. `Money` at the boundary | a server type (integer minor units + currency) for ledger sums and comparisons; decimals converted at one read and one write boundary; a write-time check that a stored amount is a whole coin of its currency | exact ledger arithmetic in code, tolerances and scattered rounding gone, a fractional amount refused at the door | SQL-side sums still add decimals; no table changes |
| B. Integer storage | every money column on about 20 tables rebuilt as integer minor units; SQL, ingest contract, Python parsers, scripts follow | exact sums in SQL too; the column cannot hold a fraction | a missed or doubled ×100 is a silent 100× error; an integer means nothing without its currency's scale (1, 100, 10 000), in every raw query; changing a currency's coin size becomes a data migration |

Reading at the time: A first; B only if the app comes to hold many accounts in two-decimal
currencies with heavy SQL-side aggregation, or a reconciliation bug traces back to decimal storage.

First step for either: a read-only audit of where rounding and tolerances sit (which are ledger
arithmetic, which are derived values), and the whole-coin check extended to every money table on
a live copy, so the scope is measured.

### Backlog: what is still not currency agnostic after wave 9

Source and legal facts stay as they are (the F22 in pesos, the 1040 in dollars, a cartola in pesos, the
UF as an index). These are code limits to come back to, most needing a real case to test against:

- Peso-native value paths: the AFP and Fintual marks (`afp_override_value_clp`), the depto ledger's
  pesos behind a UF loan, book marks with a flow carry (a non-peso book mark with a carry window throws).
- Card: Chilean cuota plans, the stamp tax and the cuota split are pesos only; the cupo «used» figure
  mixes pesos with dollars at the debt frame; `cc_feed_billing_closes` is Santander's two currencies.
- Feeds whose source has a peso and a dollar side decode into two slots (Santander feed, product
  summary, receipts; Lider's listing): the decoders could emit `{amount, currency}` lines only.
- Brokers: Fintual and Racional cash and mails are pesos and dollars; the Risky Norris proxy basket
  is dollars; option underlyings must quote dollars; art. 107 is pesos; pence (`GBp`) is refused.
- Tax lots: the dollar postures (`oficio_2573` / `oficio_2390`) for other currencies; the 1040 translates through dollars.
- Payroll: a liquidación is pesos and a stub or contractor wire dollars (`liquido_currency`); a third payroll currency has no path.
- Declared recurring payments: pesos or UF only. Place bills: pesos by CHECK. Groceries: pesos.
- Projections: EUR uses the USD inflation default. USD milestones are fixed in dollars by design.
- The demo story's money is pesos and dollars.
- Client: `formatNative.ts` wrappers and the ~360 `_clp` / `_usd` field reads that remain after `ut-dto-money` (tax pages, groceries).

Found by wave 6 (fold into the wave 9 streams where they fit):

- Server ledger: `signedClpDeltaForAccountMovement`, `sumClpThroughDate`, `sumClpThroughDisplayDate`
  beside the native readers; `signedAmountClpForBrokerageFlow` takes a peso and an unused dollar leg;
  `stockTradeQuoteCurrency` returns `"usd" | "clp"`; `transferInputLeg(input, "clp" | "usd")`;
  `PartialBankMovement.amount_clp` and the checking note key that embeds pesos;
  `checking_cartola_imports.saldo_*_clp` and the peso-only anchors; `accountClpCashFlows`.
- Rates: `fxStoredRates.ts` (`FxRow.clp_per_usd`), `clpToUsdAtPayment`, the dollar-only twins in
  `fxLive.ts` (`fxForLiveMtm`, `shouldUseLiveFxQuote`, `fetchYahooLiveUsdClpPerUsd`), `/api/fx`,
  `/api/fx/latest`, `/api/fx/bid-ask`.
- Flow triggers and card SQL: `movementOutgoingSql` branches on `currency <> 'clp'`; the plan, manual
  and income flow values hardcode `'clp'`; `cc_line_kind` takes a peso and a dollar slot;
  `cashCurrency318` declares a cash currency for the `clp` and `usd` leaf kinds only; loan payment
  parts and `flow_parts` for loans are pesos.
- Mortgage: every input and output of `mortgagePaymentCompute` / `mortgagePaymentCreate` is `*_clp` /
  `*_uf`, with a peso tolerance.
- Client: one cash form per currency (`AccountClpCashMovementsForm`, `AccountUsdCashMovementsForm`);
  `CheckingLedgerAnchorForm` posts `amount_clp`; the rates page is a fixed list of charts and
  footnotes, not driven by `/api/currencies` or the stored pairs; `FxBidAskGapsTable` is USD/CLP.
- Ingest decoders with a peso and a dollar slot or a `"clp" | "usd"` union: `racional/movements.ts`,
  `racional/steps.ts`, `santander/cardFeed.ts`, `santander/paymentReceipts.ts`, `cards/webPaste.ts`,
  `apple/appStoreMail.ts`, `brokers/brokerEmail.ts`, the peso-only payment and transfer decoders
  (`stayMails.ts` is the one with a currency table); the Python output shapes are `*_clp`
  (payslip, grocery receipt, cartola entry).

Found by wave 7:

- Movement writers that are pesos only or hardcode a currency: `insertBankPesoMovement` and both
  checking anchor writers; `mortgagePaymentCreate`; `cardToCardPayments` (a dollar part throws);
  `ccPaymentMirrors` and `santanderCcPaymentReceipts` (the from-leg is always pesos, the receipt path
  knows only dollars); `incomingWires`, `fintualWalletInterestApply`, `optionAssignment` (dollars);
  the mail-written transfer movements, `pensionAccountCertificatesApply`, `afcCertImport`,
  `fintualCertImport` (pesos); `routes/movements.ts` supersedes imported checking rows only for a
  peso transfer; the demo generator's `counterUsd` / `counterClp` fields.
- Card readers: `normalizedPostCloseLines` (traspaso links, header payments and legs are peso/dollar;
  `usdPaymentPaidStatementDateResolver`); `facturadoFromStatement` and the slot readers
  (`facturado_clp` / `facturado_usd`); `provisionalFacturado` (`saldo_inicial_clp` / `_usd`);
  `ccFeedMirror` and `ccPlantedPayments` typed `"clp" | "usd"`; `clpPaymentLines`, `ccCuotaRetirement`
  and the financing matcher's payment readers (pesos); `BilledLine` and `DebtEventLine` carry the four
  legacy peso/dollar columns beside `amount` + `currency`; `ccRecurringPendingLines` and
  `recurringPaymentMatch` (peso lines, UF or peso entries).
- Client tables still on `_clp` columns: the facturaciones, detalle por mes, card plans and cuotas
  tables, the mortgage tables (UF + pesos), groceries, the mirror-pairs card payments,
  `CheckingCartolaMonthTable`.

Found by wave 8:

- Node values: the linked-card total is always pesos (`linkedCreditCards.ts`), so a card's dollar
  sub-balance goes dollars → pesos → unit; composition values are built in pesos only; the value map
  keeps a peso basis for visibility and order in every unit; the headline's largest-remainder
  apportionment exists only for the home currency; `dashboardOverviewDaily` builds the peso series
  for another unit to drive a peso-threshold leading-null test; `buildDashboardBucketValueTotals`
  returns `<bucket>_clp` for the wealth percentile.
- Valuation series: `chartValueInUnit` and the depto lines start from pesos; data keys
  `depto_hipoteca_saldo_clp` / `depto_valor_total_clp`; the mortgage rows' `uf_clp_day`.
- Expense types: `FlowCcExpenseLineRow` keeps `amount_clp`, `amount_usd`, `amount_usd_at_expense`,
  `installment_total_clp` beside `amount`; `ExpenseDepositLinkDto` is pesos; `DepositInflowEvent`
  has `amt` in pesos, a dollar `amt_usd` beside the generic native leg, and
  `capital_kind: "clp_wire" | "usd_reference"`; the month rows and chart points carry bare numbers.
- `ccBillingMonthBalancesRecompute.ts` writes cupo and saldo total for pesos only and reads the
  foreign saldo from the dollar slot.
