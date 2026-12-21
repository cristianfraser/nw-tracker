# One-off code audit (2026-12-01)

Read-only audit of code written for one-time data repairs, and of guards against
stored states that no longer exist. Nothing was edited. Base: `main` at `2cf3d681`;
data checks ran with `sqlite3 -readonly` on a copy of the live database taken the
same day (at migration 397; 398–406 not yet deployed there).

**Owner's criterion (decided 2026-12-01):** new data enters correctly; history is
no longer repaired, rebuilt, re-parsed or re-imported. Stored rows are the record
(plus database snapshots and git history). If history ever needs surgery again, a
new script is written then.

**How to read the numbers.** Line counts are the auditors' `wc -l` figures or
estimates, tests and scripts included. "Verified" means a zero-row query on the
live copy plus a grep showing no other importer. Before deleting any item, repeat
both checks: other sessions are refactoring this code.

## Implemented (2026-12-02): branch `claude/one-off-cleanup`, not merged

Waves 1–4 each with a review and fixes, 9 commits on top of `ec7d0c49`: 622 files,
+3,769 / −31,371 lines. Every suite passes (server 683 files on a test database built
from the new baseline, client, ingest, contracts, Python, typecheck). Not done on
purpose: the paste/upload slots, the cartola xlsx fetch, the three uncalled routes
(never decided), test-only exports, `copyLegacyDemoPageviews`,
`repair-mortgage-min-uf.ts` and `repair-cc-payment-mirror-evidence-refs.ts` (live rows
still need them).

## Status on main as of `740f7a16` (2026-12-02, pushed)

**Done** by the installment session (`a33889d9` «Card code, wave 0b», ~8,400 lines
deleted; `cfc4770d` review): all of `server/scripts/archive/`; the card script-only
modules (`ccInstallmentDuplicateRepair`, `ccDuplicateExpenseLineRemoval`,
`ccDuplicateDownloadCopies`, `ccStatementPrune`, `cardLinesFromReceipts`) with their
scripts; ten more card repair scripts; `--replace-ledger` and `import-cc-parsed-to-db.ts`;
the `full` flag (contracts bumped); `matched_baseline_purchase_id` (migration 407);
dead exports `isTwinDedupeKey`, the modal-line and plan-prepayment exports; the root
`repair:cc-web-paste-pdf-reconcile` entry. The listing-restate waves also removed
`foldSiblingPlanFlow`, `handOverPlanRecords` and the truncated-merchant duplicate
planner, which this file had said to keep: they lost their last callers.

**Still open in the card area, walked past by those commits:**
- Pre-380 annulment branches (`ccAnnulmentWriters.ts` ~134/177, `ccAnnulledPurchaseManual.ts`
  ~137, `retiredCardLineTakeBack.test.ts` ~270) — wave 2 rewrote the file and kept them.
- `listing_other`: now also in the new `cards/listingLinePlanLoad.ts` (25 files in all).
- `cc_proxy_tickers`, `superseded_master_notes`, and the dead exports
  `listAllAnnulledPurchases`, `allAnnulledPurchaseRows`, `annulledPurchaseOwedEvents`,
  `paymentAbonosForBillingMonth`, `openMonthOtherStreamsFacturado`,
  `incrementalChargesForBillingMonth`, `ccUsdOwedRateClp`, `ccFinancingCostClpBetween`,
  `applyStatementLinePlan`.
- Broken package entries still there: root `import:mortgage-sheet`, server
  `backfill:checking-auto-match-categories`.

**New in the listing waves, same pattern as this audit:** `plansOnLineFlow` /
`nudges_skipped` (`cards/listingLinePlanApply.ts` ~144-155, `cards/lineWrites.ts` ~286)
tolerate «a flow holding several plans (legacy data)». The Dec 1 copy has 0 such flows,
but the pending data repair in `docs/history/listing-restate-plan.md` («Data repair of the
2026-12-01 state») gives four plans their own flows back, so this is the damaged state
it reports. After that repair runs, re-check on the live database and turn it into a
throw or delete it.

**Wait for the listing data repair before deleting:** `server/scripts/lib/copyDbScript.ts`
(the repair must rehearse on a snapshot copy) and `repair-cc-payment-mirror-evidence-refs.ts`.

**Follow-up round (2026-12-02), branch `claude/card-oneoff-cleanup` (22a02ff4 + b80fa306,
not merged, ~1,950 lines deleted):** pre-380 annulment arms (now throws), `cc_proxy_tickers`,
the dead billing/annulment exports, the card-streams parity harness with
`incrementalChargesForBillingMonth` and `lib/ccParsedCommaCsv.ts`, the two broken package
entries, `listing_other` (TS kind and SQL lists; the generated column unchanged, a stored
one now throws), `link-cc-usd-header-abono-legs.ts`, `relink-cc-traspaso-deuda.ts`.
Counts from a fresh copy (2026-12-02 02:42, migration 407, after the live listing repair).
The listing data repair was applied live with a deleted scratch script.

Left from that round:
- `plansOnLineFlow` / `nudges_skipped`: repair done, live count 0 — ready to become a throw.
- `superseded_master_notes`: the strict schema still sees the key in the real
  `cfraser/cc-cards.json` (laptop, home server, backup copy); drop it there first.
- `applyStatementLinePlan`: only tests that apply hand-made invalid plans use it.
- The `proxyTickers` parameter: a test seam for `ccInvestmentProxy.test.ts`.
- `listing_other` generated column: changing it is a virtual-column drop/re-add, no
  table rebuild.
- (Review commit fab5c1e1: `lib/copyDbScript.ts` and `LISTING_SOURCE_KINDS_SQL` deleted too;
  `mergeFlowInto` and `ensureFlowForKey`'s keyless fold now repoint
  `cc_annulled_purchases.flow_id` before deleting a flow, so a merge can no longer leave an
  annulment without a flow.)
- Python `matched_excel_row` column and a docstring naming `import:cc-parsed` / `--full`
  (wave 3: a parser edit triggers the nightly audit once).
- Historical docs naming deleted scripts (left alone).

**Numbers that moved:** a re-squash now covers migrations up to 407 (adds the
`dropMatchedBaseline407` hook). All zero-row checks in this file ran on the Dec 1 copy
at migration 397, before these commits.

| Wave | What | Lines (approx.) | Blocked by |
|---|---|---|---|
| 1 | Dead regardless of the criterion | 11,000 | nothing |
| 2 | Dead under the criterion | 11,000 | two checks on the home server |
| 3 | Old-layout parser code | 1,000–1,200 | three mechanism changes |
| 4 | Schema re-squash at 406 | 11,500 | baseline script work, deploy order |

## Wave 1 — dead regardless of the criterion

### Scripts

- **`server/scripts/archive/`** (33 scripts + 1 JSON, 3,990 lines). Excluded from the
  typecheck, imported by nothing, 7 files already import modules that no longer exist.
  Unlocks in `server/src`: `backfillCcCrossImportDedupe` (ccCrossImportDedupe.ts),
  `backfillMissingInstallmentPaymentsForAccount` (ccInstallmentPaymentBackfill.ts),
  `upsertAfpSpotValuation` (afpUnoValuation.ts), `daysBetweenYmd`
  (checkingDescriptionPredicates.ts), `readGoalsSnapshot` (fintualApiLib.ts).
- **Applied one-off scripts in `server/scripts/`** (~4,100 lines):
  `build-mach-account-from-mails`, `apply-mach-app-history`,
  `rebuild-checking-gap-from-mails`, `import-cmr-statements`,
  `estimate-cc-missing-usd-statements`, `remove-cc-cuota-billing-lines`,
  `remove-cc-intl-extraction-artifacts`, `remove-redundant-deposit-mirror-links`,
  `tag-checking-bank-charges`, `backfill-cc-printed-facturado`,
  `backfill-rn-composition-history`, `import-cmf-rn-composition`,
  `retire-cuenta-ahorro-mirrors`, `cross-check-loan-payment-history`,
  `report-expense-category-rule-migration`, `backfill-pension-contribution-periods`,
  `repair-cc-statement-metadata`, `prune-future-month-end-valuations`,
  `probe-bcentral-series`, `link-cc-usd-header-abono-legs`,
  `repair-drip-dividend-splits`, `afc-cuota-ledger-derive`,
  `redate-forward-posted-checking-rows`, `fetch-sii-uf-daily` + `lib/ufSiiDailyPath.ts`.
- **Source modules only those scripts use** (~935 lines):
  `loanPaymentHistoryCrossCheck.ts` + test, `forwardPostedCheckingRedate.ts` and the
  re-dating block of `checkingForwardPostedRows.test.ts`,
  `insertManualFundedDepositLink` / `linkedFundedDepositOf` (expenseDepositLinks.ts),
  `chileFutureMonthEndPlaceholderYmd` (chileDate.ts), `revalueAfpAccountFromCuotas`.
- **`server/data/uf-sii-daily.csv`** (3,083 committed data lines): nothing reads it.
- **Broken package entries:** root `import:mortgage-sheet` and
  `repair:cc-web-paste-pdf-reconcile`; server `backfill:checking-auto-match-categories`.
  Each points at a file that is gone.

### Guards and leftovers in `server/src` (non-card, ~620 lines)

Each has 0 rows in the guarded state and no current writer.

- `assertNoDividendUsdRows` (equityBrokerageCapitalFlows.ts) — per-load query for a
  flow kind retired in August.
- Per-account document upload scaffold: `accountDocumentRegistry.ts` (empty list),
  `importAccountDocument` (always throws), route `POST /api/accounts/:id/imports/document`,
  the client function and the slot in `AccountImportPanel.tsx`.
- `LEGACY_FINTUAL_SERIES` (fintualGoals.ts) and its readers in `marketSeries.ts`,
  `watchlistComposite.ts`, `watchlist.ts`, `marketDisplaySeries.ts`.
- The `gap_mirror` expense-key family (`synthetic-checking-gap-mirror:`) in
  `expenseKeys.ts`, `ccExpensePurchaseKey.ts`, `flows/flowKeyResolve.ts`, and
  `listBudaAbonosWithoutRealOutflowLink` (budaWallet.ts).
- `consolidateAfpUnoDisplaySeries` (watchlist.ts) — runs on every sync; move the two
  flag updates into `BUILTIN_INSTRUMENTS`.
- Excel-era `import:excel|afc-flow` handling in `afcCertImport.ts`.
- `ExpenseDepositLinkSource` `"synthetic"`; `csv_path` on the mortgage ledger DTO;
  the unreachable `stock_buy` arm in `movementUnitsPolicy.ts`; the `buda-abono|` and
  `ahorro-split|` note exclusions in `movementMirrorPairs.ts`.
- `ensureRetirementCountryAssetGroups` (db.ts) — move its 8 rows into
  `SEED_ASSET_GROUPS`.
- `copyLegacyDemoPageviews` (usageDb.ts) — check the demo's analytics file first.
- `asyncHandler` (routes/shared.ts): unwrap its 16 call sites.
- About 40 exports with no reference anywhere (full list in the session's audit
  report): e.g. `LISTED_SOURCE_KINDS`, `markSeriesStoreSize`, `requireExpenseKey`,
  `fintualGoalIdFromPollRow`, `isOwnerTransferDescription` and six regex exports in
  `checkingDescriptionPredicates.ts`, `matchWindow`, `moveBillLink`, `updateFlowCategory`.

### Card code (~300 lines)

- Annulment "flow gone, recorded before migration 380" branches
  (`ccAnnulmentWriters.ts`, `ccAnnulledPurchaseManual.ts`,
  `cards/statementLinePlanApply.ts`): the annulments table is empty on the live copy;
  replace with a throw.
- `listing_other` statement kind (`ccStatementSourceKind.ts` and 29 SQL lists):
  0 rows, no writer. Needs a migration for the generated column.
- `cc_proxy_tickers` setting (`ccInvestmentProxy.ts`) and the optional `proxyTickers`
  parameter: never written, never passed.
- `superseded_master_notes` in the card registry schema; column
  `cc_installment_purchases.matched_baseline_purchase_id` (0 of 71 rows set).
- Dead exports: `planFeedMirror`, `planPrepaymentLineIds`, `planPrepaymentCreditLines`,
  `listAllAnnulledPurchases`, `allAnnulledPurchaseRows`, `annulledPurchaseOwedEvents`,
  `paymentAbonosForBillingMonth`, `openMonthOtherStreamsFacturado`, `ccUsdOwedRateClp`,
  `ccFinancingCostClpBetween`, `purchaseModalLines`, `installmentModalLines`,
  `isTwinDedupeKey`. Retarget their tests to the live callers.

### Ingest, Python, client (~950 lines)

- Inbox step «Restore false -CORRUPT credit-card PDF names»
  (`inbox/pipelineMain.ts`), `restore-cc-corrupt-pdfs.py` and its package entries:
  no such file exists any more.
- `check-cc-statement-parse.py` and `check:cc-parse` (superseded by `audit:cc-parse`).
- `LEGACY_INBOX_DIR` fallback in the organizer and the qpdf repair script.
- Excel baseline matching in `parse-cc-statement-pdfs.py` (~200 lines): it reads a
  CSV that no longer exists, so it always returns nothing. Goes with the
  `baseline_match` contract column and `matched_baseline_purchase_id` above.
- `decodePaymentReceiptMail`, `LiderMovementRow` (unused).
- Client: `pages/accountDetail/deptoAccountSummary.ts` + test (432 lines, no importer
  but the test), `dataOrigin.ts`, `chartShapeFromLoadedDashboardBundle`,
  `SERVER_VALUE_MAP_LABEL_KEYS`. `client/tsconfig.tsbuildinfo` is a tracked build
  artifact.
- Untracked leftovers of the retired spreadsheet pipeline: `.venv-numbers/`,
  `cfraser.numbers`, `cfraser.xlsx` (33 MB).

## Wave 2 — dead under the criterion

### History-repair scripts and the modules only they use (~7,500 lines)

- **Card repair modules** (0 rows in each repaired state):
  `ccInstallmentDuplicateRepair.ts`, `ccDuplicateDownloadCopies.ts`,
  `ccDuplicateExpenseLineRemoval.ts`, `ccStatementPrune.ts`,
  `cardLinesFromReceipts.ts`, with their tests and scripts
  (`repair-cc-installment-duplicate-purchases`, `remove-cc-duplicate-download-statements`,
  `backfill-cc-duplicate-expense-lines`, `list-missing-cc-statement-pdfs`,
  `estimate-card-lines-from-receipts`). Keep `foldSiblingPlanFlow`,
  `handOverPlanRecords` and `foldLineFlowOntoPlan` (live callers).
- **Other card history scripts:** `repair-cc-installment-twin-plans`,
  `repair-cc-payment-mirror-evidence-refs`, `relabel-cc-line-origin-currency`,
  `remove-cc-merchant-duplicate-lines` (script only; its planner is live),
  `repair-cc-statement-source-pdf-names`, `import-missing-cc-usd-statements`,
  `backfill-cc-valuations-from-installment-ledger`, `relink-cc-traspaso-deuda`,
  `sync-card-to-card-payments`, `report-cc-same-month-statements`.
- **Non-card:** `split-afp-ledger-into-fund-accounts` + `lib/pensionCertificateChain.ts`
  + its test + the ingest CLI `parse:afp-uno-certificate`;
  `rebuild-crypto-ledger-from-buda`; `import-buda-trade-details`;
  `repair-mirror-merge-legs` + `swapMirrorConversionLeg`; `rebuild-payslips`;
  `unpromote-checking-credit`; `repair-flow-first-seen-window` +
  `flows/flowFirstSeenWindowRepair.ts` + test; `match-app-store-notes`;
  `reconcile-real-estate-expense-links`; `check-buda-buffer-crossings` +
  `budaBufferCrossings.ts`; ingest CLIs `fetch:santander-mail-archive` and
  `dump:checking-listings`.
- **Finished-plan diagnostics and the card-streams parity harness** (both plans are
  built, no open step uses them): `capture-card-payloads`,
  `replay-cc-statement-reconcile`, `report-cc-stream-census`, `parity-reshape/`,
  `lib/copyDbScript.ts`, `measure-day-vs-month-pl`, `dump-valuation-branches`,
  `measure-pasivos-tick`, `replay-job-queue`, `report-us-schedule-inputs`,
  `capture-tax-payloads`, and the manual duplicates of global-sync sources
  (`sync-equity-eod`, `sync-fintual-rn-composition`).

### Re-import machinery in live modules (~1,750 lines)

- **`--replace-ledger`** (~615 lines): `removeStaleStatementPlans` and the
  `replaceLedger` / `withheld` branches in `ccInstallmentLedgerMerge.ts`, the option
  on `statementLinePlanApply.ts` and `cards/lineWrites.ts`,
  `ccLedgerRebuildKeepsPlans.test.ts`, and `server/scripts/import-cc-parsed-to-db.ts`
  with its `import:cc-parsed` entries. Every live caller passes `replaceLedger: false`.
- **The `full` flag** (~30 lines) across the server option, the contract, the ingest
  pipeline and `NW_TRACKER_FULL_REIMPORT`. It only bypasses the fingerprint skip.
- **Checking ledger rebuild and wipe** (~400 lines beyond wave 1):
  `rebuildCheckingLedgerFromCartolas`, `CheckingLedgerRebuildRefused`, the `rebuild`
  frame in `checkingCartolaLedgerGuard.ts`, `wipeCheckingAccountData`, their scripts,
  the rebuild test blocks, and `--write-payload` in `importCartolasMain.ts`. Keep
  `importCartolaList`, the guard, the cross-check, `replaceMonth` and the restatement
  carry: the monthly cartola uses them.
- **Racional dividends-API file path** (~370 lines across server, ingest and the
  `broker.movements` contract; needs a schema version bump). Condition: the home
  server's `cfraser/racional-movements/` holds no un-imported `dividends-*.json`.
- **Always-on apply gates** (~150 lines): `runner/runGates.ts` and the `*Apply`
  options. Condition: the installed ingest plist on the home server sets all five to 1.

### Not deletable, although the first pass suggested it

- (Moved to delete, owner's decision 2026-12-01:) `backfill-crypto-movement-kinds.ts`,
  `deduceCryptoMovementKinds` and `writeCryptoMovementKinds` go with the Buda
  rebuilder. The next Buda movement gets a new importer that writes the kind itself;
  change the throw in `loadCryptoMovementKinds` so it no longer names the script. See
  the first bug below: until then, a crypto movement entered through the app has no kind.
- `ccInstallmentPaymentBackfill.ts` (`…ForPlans`): 0 synthetic rows today, but it is
  called on every ledger merge and when a manual plan's cuota count changes.
- Legacy card groups, the consolidation redirect, header-payment handling,
  `patchCcLineOriginCardOnDedupeHit`, `ccOpenWebPasteRepair.ts`, the cross-import
  dedupe core, the fingerprint skip: 2026 statements use all of them.
- Read side of `cc_header_payment_legs`, the `estimate` source classifier and the CMR
  issuer row: stored history needs them to display.
- Scripts named in runtime error messages or run by the deploy
  (`register-market-symbols`, `record-equity-split`, the market-history bootstraps,
  `value-accounts-from-first-deposit`), `set-owner-identity.ts` (only writer of
  `owner_identity`), `propose-card-reimbursements.ts`, `verify-cc-billed-cuotas.ts`
  (demo invariants), the `restamp-cc-*` scripts while card walk changes continue.

## Wave 3 — old-layout parser code (~1,000–1,200 lines)

Measured from the parse cache on the laptop, which is stale (last written
2026-10-28); confirm on the home server before cutting.

- Card parser, reachable only from layouts no 2026 statement used (~313 lines):
  the worldmember filter block, `_try_parse_compact_payment_line`, the
  `wide_master_tcom_cuotas_tasa` pair, the flat-OCR parsers in `cc_pdf_ocr.py`.
  No 2026 statement needed OCR. The compact, wide and international parsers are all
  live.
- Payslips: formats not used since 2020 (`dealsy`, `nuevo_chile`, `axity`,
  `unholster_scan`, `finiquito_scan`; 417 lines + 36 in `detect_format`).
  `talana_buk` was last used 2026-04.
- Checking cartola: the stacked layout (2018–2021, ~98 lines) and the OCR path
  (~146 lines).

Three mechanisms re-read history today and must change first:

1. The nightly `audit:cc-parse --if-stale` re-parses every accepted old statement on
   a parser change and fails once per version. Remove the step and `run_parse_audit`
   (117 lines), or mark accepted entries frozen.
2. The reconcile runs over every cached statement on each parse run; a reconcile
   edit can withhold an old statement. Skip frozen statements.
3. The payslip parser has no acceptance: a version change re-parses every payslip,
   and one failure blocks the whole import. Its version hash also covers
   `cc_pdf_ocr.py`, so a card-OCR edit invalidates every payslip cache. Add a cutoff
   to `list_pdf_paths` and decouple the hash. The server keeps payslips absent from
   a payload.

Old PDFs must stay in the corpus walk: cross-statement dedupe flags and
`canonical_row_id` depend on it, so excluding them would re-import the 2026
statements.

## Wave 4 — schema re-squash at 406 (~11,500 lines)

Deletes 230 migration files (4,464 lines), ~80 hook files and 14 hook tests
(~6,900), the hook wiring in `db.ts` (~250) and the frozen trigger specs in
`markInputTriggers.ts` and `flows/flowTriggerSpecs.ts` (~400).

Prerequisites:

- `regenerate-schema-baseline.ts` throws on triggers. It must emit them in
  `sqlite_master` order (order is load-bearing) with the exact text the boot check
  compares.
- Reference rows must be carried into the baseline or a seed: benchmarks,
  `cc_expense_categories`, `art107_instruments`, `vendor_catalog` and
  `expense_category_rules`, `asset_groups` `brokerage_opciones`, the SPY
  `market_symbols` row, `currencies`, `outside_parties`, account and nav-tree roles,
  and the 8 existing seed files. This list is grep-derived; settle it by comparing a
  fresh database before and after.
- Keep `247_usage_log.sql` (read by filename in `usageDb.ts`),
  `tableTriggerReinstall.ts` and `movementFlowTrigger317.ts`.
- Rehome what tests and scripts import from hooks: `bankRowFacts373`,
  `evidenceListingFacts371`, `flowRetireDeleteTriggerSql`.
- Deploy 398–406 to the home server first; a squashed build would skip them silently.
- Every snapshot between migrations 156 and 405 then needs its old commit to restore.

## Bugs found along the way

- **No create path writes a crypto movement's kind.** `loadCryptoMovementKinds`
  throws when a coin movement has none, and only the backfill script and the demo
  generator write kinds. A new Buda movement entered through the app breaks the
  tax-lot reader for that account.
- **`depositCutoffForSnapshotRow`** (accountValuationTimeseries.ts) treats any
  valuation dated on the 1st as a legacy month label. 9 live rows on 3 accounts are
  real marks dated the 1st.
- **`useMarketTickerMarquee.ts`** compares `series_key` with a value the live row
  never has.
- **`ensureAccountSyncSourcesSeeded`** only seeds an empty table, so accounts created
  later get no links.
- **Machine state in note text:** 139 `import:buda|` movement notes and 470
  `auto:additional-card|` flow notes are branched on at runtime. These need a
  structured column before the checks can go.
- **`repair-mortgage-min-uf.ts`:** 3 loan-leg `loan_payments` rows still have a NULL
  `min_payment`. Fix the rows before deleting the script.
- **`repair-cc-payment-mirror-evidence-refs.ts`:** 19 stale `in_statement_line_id`
  references remain. Run it once before deleting it.

## Still open for the owner

- Manual paste and upload slots (four import routes, their client slots, ingest
  `cards/webPaste.ts`; 300+ lines). Last used 2026-10-11 for the card paste,
  July–August for the others.
- The cartola xlsx fetch behind `NW_TRACKER_CARTOLA_XLSX_FETCH` (~680 lines, off).
- Three uncalled API routes: `POST /api/accounts/:id/option-assignments`,
  `GET`/`POST /api/equity-splits`, `POST /api/panel/cache/aggregation/clear`.

## Docs to fix when the code goes

- `PARSERS.md`: the `cripto-coin-only-wdw` "(verify)" note (the checks are already
  gone), the mentions of `replace-stale-cc-statement-copies.ts`,
  `repair-cc-web-paste-pdf-reconcile.ts` and `reconcileOpenWebPasteAfterPdfClose`,
  `server/scripts/.pdf_deps/`, and every section that names a deleted script.
- `.claude/rules/cards.md` (repair-script bullets, the `--replace-ledger` bullet),
  `ingest-sources.md` (ledger wipe, deliberate repair, redate, `import:cc-parsed`),
  `expenses.md` (MACH rebuild, backfill sentences).
- `ingest/README.md`: the Racional section describes the retired app.
- `docs/scripts-audit-2026-11.md` lists about 25 scripts that no longer exist.
- AGENTS.md cites `openMonthOtherStreamsFacturado` and
  `listNyseEquityTickersForEodSync`, which nothing calls.
