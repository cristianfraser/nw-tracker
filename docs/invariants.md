# Invariants: what the app checks, and what nobody checks yet

Inventory of 2026-12-15. A check is read with the loop anatomy of the agent-harness guides:
**trigger** (what starts it), **goal** (the exact condition), **evidence** (the independent figure it is
held to), **exit** (what a failure does), **repairs** (whether it writes the fix itself).

Exits, weakest to strongest action:

- **report**: printed or logged; someone has to read it.
- **notify**: an app notification; a keyed one (`condition_key`) stays open until the condition ends.
- **fail step**: the run's step fails and the run notification lists it.
- **refuse**: the write is refused, nothing is stored (422 / `IngestConflict` / `CartolaImportRefusal`).
- **throw**: a payload builder throws; the surface shows an error (a 500), not an alert.
- **repair**: the check books what is missing when the evidence is unambiguous.

The Fintual dollar wallet showed the gap this file hunts: the API the ingest already called stated a
balance, nothing compared it with the ledger, and movements the mails missed went unseen. Section 2
lists the places with the same shape found on 2026-12-15.

## 1. Checked today

### Bank

| Check | Trigger | Goal | Evidence | Exit | Repairs | Code |
|---|---|---|---|---|---|---|
| Cartola opening / closing vs ledger | cartola import | ledger at DESDE = printed opening; at HASTA = printed closing | printed saldos | refuse (`ledger_opening`, `ledger_closing`) | no | `checkingCartolaLedgerGuard.ts` |
| Ledger drift / anchor would move | cartola import | the anchor the cartolas on file derive = the stored anchor | cartolas on file | refuse (`ledger_drift`, `anchor_would_move`) | no | `checkingCartolaLedgerGuard.ts` |
| Saldo identity and chain | cartola parse / import | printed saldos = the cartola's movements; opening = previous closing | the cartola | fail the file | no | `checkingCartolaSaldoValidation.ts` |
| Second document confirms the month | xlsx + PDF of one month | same rows, days, pesos, texts, saldos | the month on file | refuse, every difference listed | no | `checkingCartolaCrossCheck.ts` |
| Restatement keeps filed work | month re-import | no category or name lost; filed rows fold into one kept row | rows on file | refuse (`restatement_identity`) | carries categories / names | `checkingRestatementCarry.ts` |
| Hand movement vs cartola | `POST …/movements` | a write must not move the cartola-derived anchor | cartolas | refuse 409 | no | `checkingLedgerWriteGuard.ts` |
| Deposit-account balance | nightly + hourly on difference | ledger = bank's stated balance to the coin | bank product summary | notify `bank-balance:<account>:<currency>` | no | `bankAccountBalances.ts`, `ingestTasks.ts` |
| Transfer mails land | `transfer_notices_settle` | a mail-written movement is listed by the bank within 2 business days | bank listing | fail step (`overdue`, `redate_conflicts`) | writes from mail, re-dates | `bankTransferNotices.ts` |
| Incoming wires | `incoming_wires_settle` | a dollar withdrawal request gets its wire within 3 days of pay day | wire mails | fail step | books transfer + fee | `incomingWires.ts` |
| Pending arrivals | settle after import | promised money lands within 2 bank days of its day | movements | notify `pending-arrival:<id>` | lands on its movement | `pendingArrivals.ts` |
| Late documents | daily 09:00 | every cartola / statement month arrives by its late day | document matrix | notify `late-document:…` | no | `lateDocuments.ts` |

### Cards

| Check | Trigger | Goal | Evidence | Exit | Repairs | Code |
|---|---|---|---|---|---|---|
| Statement reconcile | statement import (and the parser before it) | parsed lines = printed totals to the coin, per layout family | the statement's printed figures | refuse 422 `statement_not_reconciled` | no | `ccStatementImportReconcile.ts`, `cc_statement_reconcile.py` |
| Feed close vs statement | card merge / feed import | statement bills exactly the feed's SALDO INICIAL | card feed | throw, nothing written | no | `ccBillingCloses.ts` |
| One statement per facturación | every card write / read | no two statements for one billing month | statements | throw | no | `cards/facturacion.ts` |
| Bank cupo | nightly + hourly on difference | bank «cupo utilizado» = app's owed per currency | bank product summary | notify `bank-cupo:<account>:<currency>` | no | `ccBankCupoCheck.ts` |
| Listing cupo identity (Lider) | Lider listing import | site cupo = facturado + cuotas + listed rows | site's cupo | unproved currency held back; after-write miss reported | no | `ccListingCupoIdentity.ts` |
| Card-line plan | listing / statement write | every row paired, inserted or skipped by name; nothing claimed twice | the plan | throw; refused merges notified | no | `cards/statementLinePlan.ts` |
| Synthesized card payments | every pipeline run | a receipt-synthesized payment is in the paying account's bank documents once they cover the 2 business days after it (manual: a card line within 5) | listing reads and cartola periods (`bankDataCoverage.ts`) | fail step | no | `santanderSyntheticCcPayments.ts`, `ccManualPayments.ts` |
| Payment mirrors | nightly | checking debit and card credit pair exactly (ambiguity blocks) | feeds | report | converts to transfer | `ccPaymentMirrors.ts` |
| Billed cuotas | by hand | printed cuotas = `cuota_a_pagar` per closed facturación | statements | report (script) | no | `server/scripts/verify-cc-billed-cuotas.ts` |

### Brokers

| Check | Trigger | Goal | Evidence | Exit | Repairs | Code |
|---|---|---|---|---|---|---|
| Broker cash vs ledger | `import:fintual-wallet` (Fintual dollars only) | ledger = stated cash to the coin | `stocksWallet.balance` | notify `broker-balance:<account>:<currency>` after two equal reads | no | `brokerBalances.ts` |
| Broker shares vs ledger | `import:fintual-wallet` (Fintual only) | units traded against the broker's dollar cash = stated shares per symbol, within 1e-6 | `stocksPositionsV2` | notify `broker-holding:<broker>:<symbol>` after two equal reads; a whole ratio named as a split | no | `brokerHoldings.ts` |
| Fintual wallet list | a cash or shares difference no list was compared for yet (`list_compared`); `--reconcile` | every listed movement pairs with one ledger row; list sum = balance; a paired trade's shares = the fill's | Fintual's movement lists | step notices | books what is missing after the last agreeing cash read | `fintualWalletListApply.ts` |
| Unbookable broker mail | broker mail import | every notification books or is a named problem | mail | fail step | no | `brokerNotificationsApply.ts` |
| Dividend statement | `broker.dividend_statement` | each printed dividend pairs one `dividend_payout` at its net (±5 days) | Alpaca cartola / certificado | conflict, fail step | no | `brokerDividendStatementApply.ts` |
| Dividend gross / withholding | dividend detail write | gross − withholding = movement | movement | throw | no | `movementDividendDetails.ts` |
| Split notice | Racional split mail | whole ratio, ledger holds «before» the day before | ledger | conflict | records the split | `brokerSplitNotifications.ts` |
| DJ 1929 vs the broker's file | `broker.dj1929_file` import; nightly `ledger_integrity_check` (section `dj1929`) for every year with a file and no filed F22 | the app's Sección B rows at each broker = the broker's file per tax id and field, at the basis the broker used (the stored observado and close day that reproduce its figures from the app's dollars; dividends rounded each, 1 peso per dividend; value 1 peso + 0,00001 share); one-sided rows differ | the broker's DJ 1929 importer file | notify `dj1929-broker:<broker>:<tax year>`; a year not built is not compared | no | `dj1929/brokerCompare.ts`, `dj1929/brokerCheck.ts` |
| DJ 1890 vs the app's bank interest | `term_deposit.certificate` import; `scripts/import-sii-tax-year.ts`; nightly `ledger_integrity_check` (section `bank_interest`) for every year with a DJ 1890 | real interest updated to December, positive and negative apart: the ledger's deposit periods + marked savings interest = the SII's totals = the certificates' totals + savings interest; each certified period = the app's formula (exact) | the SII's DJ 1890 and the bank's certificate | notify `bank-interest:<tax year>`, naming the sides that differ; the F22 keeps the SII's figure | no | `f22/bankInterestCheck.ts` |
| Fintual goal shares / NAV | Fintual poll | goals NAV = shares + pending; ledger cuotas vs shares | goals API | **report** (log line) | no | `fintualRealAssetNav.ts` |

### Pension, AFC, payroll, mortgage, utilities

| Check | Trigger | Goal | Evidence | Exit | Repairs | Code |
|---|---|---|---|---|---|---|
| AFP certificates vs ledger | nightly when cuotas differ | each certificate row has its ledger row; total = stated balance | UNO certificates | fail step | writes missing rows when nothing disagrees; the first read creates the account and its opening row | `pensionAccountCertificatesApply.ts` |
| AFP stated value | every AFP read | app value = UNO pesos to 1 peso | UNO home balance | fail step | no | `pensionAccountCertificatesApply.ts` |
| AFC documents | `import:afc-cert`, mailed cartolas | cartola identity; certificate cotizaciones = cartola's; one balance per day | AFC PDFs | refuse beside a certificate; else notify `unemployment-fund-statements-waiting` | cotizaciones + true-ups, or the stated balances | `afcCertImport.ts`, `unemploymentFundStatements.ts` |
| AFC withdrawals | every bank or AFC import | Σ AFC payments in the bank = the cartola's withdrawals, per stretch | AFC cartola | notify `unemployment-fund-withdrawals-differ` | the remainder, as a withdrawal with no destination | `unemploymentFundPayments.ts` |
| AFC contribution overdue | nightly from the 14th | the month's contribution is credited | AFC certificate | fail step when overdue | no | `ingestRunPolicy.ts` |
| AFC balance | nightly read | ledger cuotas = AFC saldo ÷ valor cuota, within 0,25 %; same credited month | AFC home | notified after two reads | books the commission as provisional | `unemploymentFundBalanceApply.ts` |
| Payslip recompute | every payslip read | AFP, health, AFC, tax recompute to the printed lines | law + Previred parameters | report («Revisión») | no | `payslipChecks.ts` |
| Payslip sums | parse | lines = totals; haberes − descuentos = líquido | the payslip | fail | no | `parse-payroll-liquidaciones.py` |
| Payslip deposit | payslip import | each payslip pairs one deposit | checking | exit 1 | links | `payslipsApply.ts` |
| Mortgage lender statement | MetLife read | each paid cuota's parts, day and balance chain = ledger | lender portal | conflict, nothing written | writes the paid cuotas the ledger lacks; a reading no loan takes waits | `mortgageLenderStatementApply.ts` |
| Mortgage cuota ↔ card line | nightly | each cuota has its card line and back, within 5 business days | card lines | fail step | no | `mortgagePaymentCardMatch.ts` |
| Prepago sequencing | ledger build | a prepago never raises the balance | ledger | throw | no | `deptoDividendosLedger.ts` |
| Utility bills | `utility_bills_settle` | each bill finds its one charge in its window | card / checking charges | fail step (conflict; overdue nightly) | creates the bill row | `utilityBillsApply.ts` |
| Resends | every stored-once kind | a resend states the same content | stored row | conflict | no | `ingestReceiver.ts` |

### Market data

| Check | Trigger | Goal | Evidence | Exit | Repairs | Code |
|---|---|---|---|---|---|---|
| IPC vs its variation | sync | index ratio = published variation | BCentral variation series | throw | no | `bcentralApi.ts`, `ipcSeries.ts` |
| Official IPC vs UF | sync | SII variation = UF growth | `uf_daily` | throw | no | `siiOfficialIpc.ts` |
| Fintual cuota vs official serie | after every Fintual poll | evening cuota = public serie within 1e-4 | public serie | step error | corrects the bar | `fintualPublicSeriePrice.ts` |
| Risky Norris self-check | composition sync | previous anchor's prediction = official cuota within 40 bp | official cuota | step error | no | `fintualRiskyNorrisComposition.ts` |
| CMF vs Fintual basket | nightly while the month is missing | same tickers, weights within 3 points | CMF filing | step error | records the basket | `cmfRnPortfolioSync.ts` |
| Split-like price moves | EOD / live write | no ~1.6× move without a recorded split | neighbour closes | throw / not written | heals unadjusted closes | `equitySplits.ts` |
| Quote currency | London write / watchlist add | Yahoo's currency = registered | Yahoo meta | refuse | no | `priceProviders/yahoo.ts` |
| Holidays vs feriados.cl | monthly | stored public days = feriados.cl | feriados.cl | notify (keyless) | replaces the window | `holidayCalendarsApply.ts` |
| Sync source failing | each sync attempt | a source does not fail for 12 h | outcomes | notify `sync:<source>` | no | `syncSourceFailures.ts` |

### Valuation and display (read time)

| Check | Goal | Exit | Code |
|---|---|---|---|
| Value map | each nav node = its headline card to the coin; root = Σ buckets (today only) | throw | `navValueMap.ts` |
| Group glance | rows sum to the group's value; no account twice | throw | `groupGlance.ts` |
| Card ledger | facturación bars = total; other streams = frame figure | throw | `creditCardGroupLedger.ts` |
| Depto glance | months = year P/L; month P/L same on both surfaces | throw | `deptoGlance.ts` |
| Cash currency | each account has one cash currency agreeing with its leaf | throw | `cashCurrency.ts` |
| Placement | every account sits in its bucket's nav item | refuse to boot | `accountPlacement.ts` |
| Flow trigger | installed trigger = the code's spec | refuse to boot | `flows/flowTriggerCheck.ts` |
| F22 / 1040 identities | form arithmetic holds | violations listed / throw | `f22/identities.ts`, `us1040/identities.ts` |

### Only on synthetic data (they do not protect the live database)

The demo invariants (`demoData/invariants.ts`: units never negative, broker cash never negative, card
statements bill their charges, «sin explicar» bounded), the cache-equals-rebuild tests, Σ buckets = net
worth in the daily series, and the property tests.

## 2. Not checked yet

Each row was confirmed absent by searching the code on 2026-12-15. «Cost» is what is missing:
**compare** = the figure is already fetched or stored, only a comparison and a notification are missing.

### Stated by a source, never compared (the Fintual-wallet shape)

| # | Stated figure | Should equal | Cost | Silent error it catches |
|---|---|---|---|---|
| S2 | AFC saldo (`unemployment_fund_reads.difference_clp`, stored every night) | the AFC account's value | compare (notify policy) | a missed contribution or fund drift, later absorbed silently by a cartola true-up |
| S3 (built: `decodeFintualPesoBalance`; shape confirmed 2026-12-16: root `trxClCashBalance { amountClp error }`, `amountClp` a string) | Fintual peso balance `trxClCashBalance` (same `/gql/`, a root field beside `stocksWallet`) | Fintual CLP cash | one field | peso deposits and retiros the mails missed |
| S4 (built: `import:racional-movements` sends the crawl's home cash answer as `broker.balances`) | Racional `cashInAccount` | Racional USD | — | missed Racional dividends, deposits, liquidation caja |
| S5 (built: the home positions answer as `broker.holdings`) | Racional `amountOfShares` per ticker | units per stock traded against Racional USD | — | as S1 |
| S6 | Fintual goal shares vs ledger cuotas, goals NAV vs shares (computed each poll, logged) | each other | compare (notify policy) | a goal whose cuotas drift with no cash in transit |
| S7 | MetLife `balance_uf` (read every portal visit; compared only when a paid cuota is matched) | the ledger's balance | compare | an extra prepayment, or a row edited after it was confirmed |
| S8 | Fintual `pendingAssetBuysAmount` (stored beside the balance) | pending orders | compare | a buy placed or cancelled with no mail |
| S9 | AFC `fechaUltimaCotizacion` | newest credited contribution period | compare | a deducted contribution never credited |
| S10 (built: `ledger_integrity_check`, a deducted month with no credit; the amount is not judged) | Payslip AFP / AFC deductions | contributions credited at UNO / AFC that month | compare | an employer that deducted and did not pay in |
| S11 | Card statement minimum payment and due date | «Upcoming» | parse + compare | a wrong due date or minimum |

### Internal identities, never checked at runtime

| # | Identity | Where it would run | Cost | Silent error it catches |
|---|---|---|---|---|
| I1 (built: `ledger_integrity_check`) | units held ≥ 0 per stock, coin, fund and cuota account, every day (only options are guarded) | nightly task, one scan | low | a missing buy, doubled sale, split applied twice |
| I2 (built: `ledger_integrity_check`) | cartola-derived anchor = stored anchor for every cartola account (today only re-checked when someone writes) | nightly task; both functions exist (`checkingCartolaBalances.ts`) | low | a checking balance drifting from the bank's statements |
| I3 (cuotas half built in `ledger_integrity_check`; the saldo half needs an identity proven on live data) | card owed walk at every past close = that statement's saldo; billed cuotas = `cuota_a_pagar` (a script by hand today) | nightly task | medium | a later restate, annulment or prepayment changing an old Pasivos figure |
| I4 (built as monthly vs daily overview at past month-ends, `seriesIdentity.ts`; «Σ buckets = net worth» holds by construction) | Σ buckets = net worth on every past day; the net-worth card = the series' last point (the value map covers today) | nightly after the warm | medium | a chart that disagrees with its own total on past days |
| I5 | a cached payload = a fresh build (a canary) — **built, logging only** (`cacheCanary.ts`, a child process on a snapshot at 23:20 Chile; notifies once `CACHE_CANARY_NOTIFIES` is on) | nightly, one unit a night | high | stale money from a missing invalidation |
| I6 | a closed month's daily P/L sums to its monthly row (P/L itself is Δvalue − flow by construction) — **built** (`plIdentity.ts`, once a day after the warm; Rentabilidad and Pasivos groups; a debt member's first months set aside) | nightly | medium | flows double-counted or missed in Rentabilidad |
| I7 | a closed month's flows-overview «sin explicar», less the known conversion costs, is rounding — **built** (`flowsUnexplained.ts`, a `ledger_integrity_check` section; judges from `UNEXPLAINED_FLOWS_START_MONTH`, 2026-04, picked from `scripts/report-unexplained-flows.ts`; the demo invariant reads the same rule) | nightly | low | money moving with no explanation |
| I8 (built: `ledger_integrity_check`, links = `flow_evidence` rows) | text links (`purchase_key` naming a movement or line) resolve; `PRAGMA foreign_key_check` outside migrations | boot or nightly | low | categories or links silently dropping out of totals |

## 3. Order of work

1. **S1 Fintual shares**: built (`broker.holdings`, `brokerHoldings.ts`, migration 432); moved to §1.
   Its second step is built too, dormant until `import:fintual-wallet --holdings` is run: the wallet list
   then carries the shares Fintual states, and a buy, sell or
   dividend the cash gate holds back is booked when the symbol's shares agreed earlier and its units come out
   equal to Fintual's (`fintualWalletListApply.ts`; `docs/invariant-checks-plan.md` §1.6 item 3).
2. **S2 + S6 + S7**: figures already stored or computed; each needs only the «notify once a difference
   stood for two reads» policy (`broker-balance:` is the template).
3. **I1 + I2 + I8**: cheap nightly server tasks beside `cc_bank_cupo_check` (`ingestTasks.ts`).
4. **S3**: one more field on the Fintual wallet read, `broker.balances` already takes any currency.
5. **I3 + I4**: medium, but they guard history that only the import-time checks look at.
6. **S4 / S5**: built 2026-12-15: the crawl opens «Inicio» inside the app and reads the cash and positions answers (`ingest/src/racional/holdingsRead.ts`); judged only on nights the crawl runs.

A check that finds a difference should say which side to read next (the wallet reconcile's shape):
the evidence that can explain the difference, read only when the difference appears.
