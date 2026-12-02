# Card listings restate the rows on file

Status: built (waves 0, 0b, 1, 2 and 3), 2026-12-02; the data repair of the 2026-12-01 state is
not done (it needs the deploy and a new script, see the last section). Written 2026-12-01 against
`main` 9b2ca46c, reviewed once (corrections folded in). Wave 0 and 0b: 02159291, a33889d9, cfc4770d;
wave 1 for the Santander feed: «Wave 1 as built»; wave 2, every listing writer: «Wave 2 as built»;
wave 3, the docs. The sections before «Wave 1 as built» are the design record: where the code
differs, the «as built» sections win. Follows `docs/reimport-identity-audit.md` (2026-11-26), which moved card
**statements** to «plan, then restate in place» (`cards/statementLinePlan.ts`) and left card
**listings** on insert-then-clean-up.

«Listing» here means every write that goes through `insertLines` (`cards/lineWrites.ts`) and its
merge (`mergeListingStatements` → `importCcStatementsMerge`): the Santander feed, the Lider BCI
listing, hand pastes, grocery and lender receipts (planted charges), Santander payment receipts,
manual and financing payments (planted payments), and the re-insert of an annulment undone by hand
(`ccAnnulledPurchaseManual.ts`).

## The rule

**A purchase already on file is edited, never deleted and written again.** When a listing row is a
purchase the app already holds, that line is restated in place: it keeps its id, its flow (category,
note, big group, pieces, links, the cuota plan it was converted into) and its arrival stamp — the
moment the purchase entered the app — and takes the bank's current wording, day, amount and type. A
row that is no purchase on file gets a new line. **A complete listing's rows and the open cycle's
lines pair one to one**: N identical rows from the bank are N lines in the app, never fewer, never
more.

Deletions a listing may still make, each reported:

- a purchase the bank dropped (no row stands for it, in a currency the listing proves complete) →
  an annulment, which holds its flow (`ccAnnulledPurchases.ts`, unchanged);
- a stored line that is a second copy of another stored line of the same charge → a fold
  (`foldCardLineFlowInto`), earlier arrival's assignments winning, one to one;
- a credit or payment line the listing no longer shows (the mirror's `credit` kind, planted
  payments, payment evidence keys) → removed, reported, as today.

**Carry is not identity.** `CardLinePlan.carry` → `adoptReplacingCardLines` moves a flow onto another
line: the row id changes, it can be many-to-one, and it merges whatever both flows hold (on
2026-12-01 it merged two cuota plans onto one line). No listing pass keeps it once the planner lands.
*Done (2026-12-02, final review):* nothing built a carry once the planner landed, so the field, its
apply step (`replaceCardLines`, `adoptReplacingCardLines`) and the «carry» refusal kind were removed:
nothing carries a flow onto another line.

## Why: two incidents of 2026-12-01

**A Santander card, two pairs of identical cuota purchases.** Two identical purchases of amount A and
two of amount B at one shop, made the same day, each converted by hand to a 12-cuota plan (four
plans, four lines, four flows); the next day a one-shot of amount B at the same shop. The feed listed
them as `COMPRA NORMAL` under the merchant cut at 15 characters. Two days later the bank re-listed the
four cuota purchases as `N/CUOTAS PRECIO CONTADO` under the full merchant, dated a day later. The
listing merge:

1. wrote the re-listed rows as new lines: the one-shot key differs, and `plan_on_file` did not fire
   because the plans are dated the day before the re-dated rows (`planMatchesOneShotLine` requires
   equal days, `cards/purchases.ts:372`);
2. skipped one B row as a fuzzy duplicate of the next day's one-shot B line
   (`oneShotLineFuzzyMatchExists`, `ccCrossImportDedupe.ts:85`, used at `ccStatementsImport.ts:388-403`:
   a yes/no «some line of this day, amount and fuzzy merchant exists», nothing claimed);
3. the cut-name cleanup (`planTruncatedMerchantDuplicateLines`, `ccTruncatedMerchantDedupe.ts:160`,
   run by `runBucketPasses` at `ccInstallmentLedgerMerge.ts:752` after every listing write — and after
   every statement import, `cards/statementLinePlanApply.ts:518`) deleted five lines — the four
   converted ones and the one-shot B, whose bank name is the 15-character form — and carried each to
   its *closest* fuller line, many-to-one: both A plans onto one new A line, the second new A line
   left bare (read as a new, unconverted purchase asking for its cuota count), all three B flows onto
   the one B line written.

Bank: 6 rows. App: 3 lines; one real one-shot gone; two flows each holding two plans. The bank cupo
check read the app above the bank by A − B.

**The Lider BCI card, a grocery receipt.** The receipt's mail planted its card line under the
branch's bank name. Half an hour later the Lider site listed the same charge under the acquirer's
legal name. The planted-charge absorber did not take it: its merchant test
(`merchantsMatchForCrossDedupe`, `cards/purchases.ts:334`) knows that acquirer only through one
hard-coded branch alias (`plazaLyonMerchantsMatch`, :323-331), which needs the acquirer's word on both
sides. The row was inserted as a new line. The cupo gap (`planCupoGap`, `ccAnnulmentCupoGap.ts`) then
found the planted line unlisted, and `classifyUnlistedLines` (`ccFeedMirror.ts:196`) tests «a row of
the same shop at another amount within the window» (:215) **before** «a row of the same amount under
another name»: an earlier, different purchase at the same branch was in the listing, so the line
read as `re_settlement`, which never carries. It was deleted with `carry: []`, its bare flow with it;
the purchase re-arrived and jumped to the top of «Últimos movimientos». This is the audit's defect #1
by a second route (the audit fixed only the `restatement` branch; its test had no same-shop
neighbour). The feed mirror shares the classifier, so the Santander card has the same exposure.

## Inventory: listing paths that delete a line and let another row stand for it

| Path | Where | Today | Under the rule |
|---|---|---|---|
| Cut-name / pending-authorization dedupe | `ccTruncatedMerchantDedupe.ts:160-207`; run by `runBucketPasses` after every listing write and every statement import; also `server/scripts/remove-cc-merchant-duplicate-lines.ts` | delete the shorter line, carry to the closest fuller one, many-to-one, all months, lines under a plan included | the planner pairs the row with the stored line and restates it; the pass is retired from the passes (the script keeps a one-to-one version) |
| Fuzzy duplicate skip | `ccCrossImportDedupe.ts:85-121`, `ccStatementsImport.ts:388-403` | skip a row when some line of the day, amount and fuzzy merchant exists; nothing claimed | the planner's claiming passes; `mortgagePaymentReceiptsApply.ts` relies on it (a lender's name cut by the site) and moves with it |
| Feed mirror, restatement | `ccFeedMirror.ts:273-306` | delete + carry when exactly one row restates | already paired by the planner: restated, never reaches the mirror |
| Feed mirror, re-settlement | same | delete, no carry | unchanged: the planner never restates the same shop at another amount (a settled pre-authorization and a voided purchase beside a new one at the shop read alike; see «Wave 1 as built») |
| Feed mirror, credit | same | delete, no carry | unchanged (reported) |
| Feed mirror, dropped | `ccAnnulmentWriters.ts:62-78` | annul (flow kept) | unchanged |
| Cupo gap, `toRemove` | `cardUnbilledMovementsApply.ts:402-405` | delete, carry only on the restatement branch | gone: pairing happens before insert; the cupo gap keeps only `toAnnul` |
| Planted payment replaced by the bank's | `ccPlantedPayments.ts:330-331` | delete planted, carry to the bank's line | restate the planted line with the bank's wording; its `cc_planted_payment_lines` registration goes, as confirm-in-place does today (a kept registration would pair again) |
| Planted charge (boleta, lender receipt) | `ccPlantedCharges.ts`, `ccStatementsImport.ts:408` | bank row skipped, planted line stays | already keeps the line; the matcher learns the acquirer's name per branch (see wave 0.2) |
| Recurring pending (one automatic charge listed under a pending name, then a posted one) | `ccRecurringPendingLines.ts:121-122` | delete the pending line, carry to the posted one | the two-name rule becomes a planner pass (both proved and unproved listings): restate the pending line as the posted row; when both rows are listed together, fold |
| Plan supersedes a one-shot line (hand and feed plans) | `ccCrossImportDedupe.ts:431,479`, `ccInstallmentLedgerMerge.ts:698,853` | delete the line, fold its flow onto the plan | the line stays as the plan's line (`lineStays`, as a conversion does); statement plans keep the fold (their row is synthetic by design) |
| Feed plan over its line | `ccFeedCuotaPurchases.ts:168-188` | line stays | unchanged; the line-less branch goes once pairing finds the line |
| Feed cuota tag | `ccFeedCuotaPurchases.ts:222-244` | in-place update, no check for a line under a plan | skip a line under a plan |
| Annulment undone by hand | `ccAnnulledPurchaseManual.ts:115` | re-inserts the line, `#dup` occurrence + 1 | through the planner (its row is a stored annulment, pass 3) |
| Relisted annulment | `ccAnnulmentWriters.ts:126,178` | new line, annulment's flow handed over | fed by the planner's pairing (pass 3); the flow survives (the line id was already gone) |
| Feed close move-forward | `applyFeedClose` (`moveOpenBucketLinesByDedupeKey`) | moves bucket lines by exact dedupe key | moves the planner's paired line, whatever its key was |
| Bucket moves | `ccOpenWebPasteRepair.ts` | in-place | unchanged |

`docs/reimport-identity-audit.md` «Paths that keep identity» says the listing merge never deletes and
counts carry as keeping identity. Both are corrected when this lands.

## Design

### A listing line planner (`server/src/cards/listingLinePlan.ts`, pure)

Called by `insertLines` (so by every listing writer) before any write, like the statement planner.
Inputs: the listing's rows (print order, occurrence, description type), the card's stored lines of
the open cycle (open buckets on or after the window start; earlier buckets by exact key only), its
plans and which lines are «the plan's line», standing annulments, planted charges and payments, and
the listing's completeness proof per currency. Output: a `ListingLinePlan` = the `CardLinePlan` it
writes (`restate`, `insert`, `fold`, `deleteLineIds` only for the allowed deletions) plus the
annulments to write, the named skips and the row → line pairing map, applied inside one
`cardLineWrite` by `applyCardLinePlanDetailed` and the annulment writer.

**Pairing passes**, in this order. Each claims on both sides; identical rows and identical lines
form equivalence classes (same day, amount, merchant text, type) and pair in order within a class —
interchangeable, not ambiguous (`pairOneToOne` with `mutual_unique` would call 2 × 2 twins
ambiguous, so classes are paired first and `mutual_unique` applies between non-interchangeable
candidates only).

1. **Exact key, for the whole listing first** (`webPasteListingDedupeKeys`, `#dupN` by occurrence):
   the same row again. Nothing written (the origin card patched, as today). Every exact-key holder is
   reserved before any fuzzy pass, so a fuzzy pass never takes a line another row holds by key.
2. **Lines under a plan ↔ cuota-typed rows**: a line that is a plan's line pairs first with a row
   typed as a cuota purchase (`N/CUOTAS …`, `CUOTA COMERCIO`) of its currency and amount, merchant
   matching (equal, a 15-character cut, pending/settled), within the restate window.
3. **Same purchase, reworded**: same currency, amount and description type, merchant matching, then
   any type; nearest day first. (In the incident: the B one-shot line pairs the `COMPRA NORMAL` B row,
   not a same-day `N/CUOTAS` B row that pass 2 already gave to a plan's line.)
4. **Planted charges and payments, standing annulments, recurring pending**: the planted line,
   annulment or pending line is the row's line. A planted charge stays as planted (its receipt names
   it; the bank row is a named skip); a planted payment and a pending line are restated with the
   bank's wording; a standing annulment is settled onto the row (`settleRelistedAnnulments`' rule,
   fed by this pairing).
5. **Cross-name** (only in a currency the listing proves complete): same amount under another name
   within the window (`restatement`), `mutual_unique` among non-interchangeable candidates. (The
   same shop at another amount was planned here as `re_settlement`; wave 1 dropped it, see «Wave 1
   as built».)

Then a paired line is **restated** (`restateCardLineRow`): id, flow, arrival stamp and event time
kept; `dedupe_key` / `parser_row_id` take the row's; the listing's earlier evidence kept as
`restated:` history. An unpaired row is **inserted** and stamped. An unpaired stored line goes to the
mirror in a proved currency — which keeps its exclusions (lines under a plan, payment lines) and
`MIRROR_MAX_DELETIONS` — and stays in an unproved one.

**A hand paste never restates a fuller line's wording or key.** A pasted row cut at 15 characters
that pairs a line holding the full name restates nothing (the next feed would flip it back); it is a
named skip.

**Real ambiguity pairs nothing**: the row is inserted, the stored line stays for the mirror, and the
case is reported. The import does not fail on it — a refused feed would also block the close record,
the cupo capture, planted-payment confirmation and prepayments every hour.

**Across a close.** The restate window never pairs a row with a line of a closed facturación's bucket
except by exact key (pass 1); a restated line whose new day falls in another cycle moves bucket
through the existing routing (`feedLineBillingMonths`), and the feed's SALDO INICIAL hard check and
the provisional close read the lines after the restate, as they read inserted lines today.

### Every listing proves itself per currency

So the cross-name pass and the mirror run on every card (owner's decision). The Santander feed proves
a currency by its SALDO INICIAL row or the cupo identity (`feedMirrorCurrencies`). The Lider BCI
listing states no close, so its proof is the cupo identity alone: the site's «cupo utilizado»
(captured with every listing) equals the last close's facturado on record + the cuotas por facturar
+ every listed unbilled row the app will count (as built: not a plan's re-listed cuota, see «Wave 2
as built»), to the peso — the identity the cupo check already computes
(`app = facturado + cuotas por facturar + later lines`). The mirror's window start for a card with no
feed close is its latest statement close. A listing whose identity does not hold proves nothing for
that currency and runs passes 1–4 only. After the write, the same identity read against the app is
the import's end-to-end check: a proved listing that leaves the app's cupo off the bank's is reported
as a planner fault (not thrown: the bank's figure can lag its list by minutes).

### Lines under a plan

A line converted to cuotas, or a feed plan's line, is «the plan's line» by id on the plan's flow. The
planner pairs it (pass 2) and restates it; nothing re-tags it (`cuota_purchase_kind`), creates a plan
over it or offers it for conversion.

**A plan keeps the day it was bought** (owner's decision): when the bank re-dates the row, the
line's stored day follows the bank, but the plan's `purchase_date` (part of its expense key and twin
index) and `first_due_month` stay, and the line keeps its arrival stamp. A plan is therefore found
from its line by the flow, never by equal days: `planMatchesOneShotLine`, the statement planner's
`plan_on_file` and the listing merge's `shouldSkipOneShotStatementImport` resolve a paired line's
plan through its flow first and fall back to the facts only for a row the planner did not pair.

`restateCardLineRow` ends with `adoptFlow` under the line's `line-pr:` key; on a plan's line that
would re-key the plan's flow (`installment:<id>`). The restate of a plan's line keeps the plan's key:
guarded in `restateCardLineRow`, with a test.

### The invariant, asserted twice

In the planner and again after the apply, inside the card-line write, per currency:

- **Row side:** every listing row is exactly one of: paired (restated or unchanged), inserted, or a
  named skip — cuota-billing reference, SALDO INICIAL, a row a statement line already holds
  (installment overlap, the one-cuota re-listing), a plan-prepayment or its credit note, a planted
  charge's bank row, a hand paste's cut row over a fuller line.
- **Line side:** in a proved currency, the open cycle's charge lines after the apply = paired rows +
  inserted rows + lines kept by rule (a plan's line whose row the bank shows as its cuota purchase
  counts as paired; payment and credit lines; lines of an unproved currency).
- No stored line and no row is claimed twice.

A violation throws, writing nothing: it can only be a planner bug.

### Later steps read the pairing

Every step that re-matches rows to lines today takes the planner's row → line map instead, so no
step can pair differently from the write: `createPlansForFeedCuotaPurchases`,
`tagFeedCuotaPurchaseLines`, `recordPlanPrepayments` (`ccPlanPrepayments.ts:122`),
`findRelistedAnnulments` / `settleRelistedAnnulments` (`ccAnnulmentWriters.ts:126`),
`applyWebPasteInstallmentFirstDueNudges`, the feed close's move-forward, `planOpenBucketMirror` and
the cupo gap.

## Waves

**Wave 0 — narrow fixes, before the planner** (each with a test reproducing its incident). Each is a
stopgap; the planner replaces 0.1, 0.3 and 0.6.

1. `classifyUnlistedLines`: a row of the same amount under another name (restatement) is tested
   before the same shop at another amount (re-settlement), and a row counts for either only when its
   paired line ARRIVED AFTER the unlisted line (`lineArrivedAfter`: `flow_first_seen` order, line id
   as the last resort; independent of which import wrote the row): a row whose line was on file
   before is another purchase already accounted for (in the Lider incident, the earlier same-branch
   purchase), and a voided line never carries onto an unrelated older same-amount line. The
   restatement carry stays limited to the one free row of its amount.
2. Planted-charge absorber under the acquirer's name: **moved to wave 2** (planner pass 4). No data
   links a receipt's branch to the acquirer's legal name yet (`grocery_branch_merchants` holds the
   bank's branch name), and a match without a merchant test would absorb any equal-amount charge.
   With 0.1 the receipt line's flow is carried onto the bank's line, which keeps its arrival.
3. `planTruncatedMerchantDuplicateLines`: one to one (twins in id order), open cycle only, never a
   line under a plan. Pairs whose description types differ are NOT removed (removing would delete a
   real one-shot beside a cuota purchase of its amount): both lines stay and the pair is reported
   (`truncated_merchant_skipped`, in the batch log and the import result) until the planner. The
   type is read from the `Descripcion` slot right after the date in `raw_line`, never the merchant.
4. Refuse plan merges: a delete whose carry would put two plans on one flow (or a plan's flow onto a
   line under another plan) is refused as a whole — the delete and the carry together — reported;
   `applyCardLinePlanDetailed` checks before deleting (it deletes independently of the carry today),
   over carry, `fold` and `foldOntoPlans` alike (a refused line loses all its entries), and raises
   one «Card line merge refused» notification per write that refused something; the bucket passes
   also return the list (`refused_plan_merges`, batch log and result).
   Also reached by `removeLines` and the duplicate-removal callers.
5. `tagFeedCuotaPurchaseLines`: skip a line under a plan.
6. Fuzzy skip: exact-key holders are reserved listing-wide first; then a fuzzy match claims its line,
   so one stored line absorbs at most one row (the lender-receipt case keeps working: its planted
   line absorbs its one row).

**Wave 0b — delete one-off and re-import-only code** (before the planner, so wave 1 refactors less).
Source: the read-only audit of 2026-12-01, `docs/one-off-audit-2026-12.md` (untracked, main
checkout); line numbers are from `main` 2cf3d681 and may have moved.

*Owner's criterion (decided):* new data enters correctly; history is no longer repaired, rebuilt,
re-parsed or re-imported. Stored rows are the record. One-off repair scripts go, with the `src`
modules only they use. If history needs surgery again (this plan's own data repair included), a new
script is written then.

*Rules.*
- Re-verify before deleting: grep that nothing but the listed script/test imports the item, and
  re-run every zero-row check with `sqlite3 -readonly server/data/home-copy.db` (a copy of the live
  database; never a tsx script against a real database). A count that is not 0, or another importer,
  leaves the item in place, reported.
- Delete with each item its tests, `package.json` entries and doc sentences: `.claude/rules/cards.md`
  («Repair scripts keep a line's or plan's flow», «Repair scripts and plan-id records», the
  `--replace-ledger` bullet, and the sentences naming deleted scripts, ~lines 62 and 78),
  `.claude/rules/ingest-sources.md` and `PARSERS.md` (main checkout, untracked; re-copy to the
  backups) wherever they name a deleted script or `import:cc-parsed`; the matching entries in
  `server/src/cards/purchasesRawTableGuard.test.ts`.
- No regression guards for removed code. `cd server && npm run test` at the end. Report what was
  deleted and what was left, with reasons.

*A. Script-only modules* — module + test + script + npm entry:
1. `ccInstallmentDuplicateRepair.ts` + `scripts/repair-cc-installment-duplicate-purchases.ts` (+ the
   re-export/comment at `ccInstallmentLedgerDb.ts:14-15`). Check: zero groups of non-manual plans
   sharing (account, purchase_date, total_amount, cuotas_totales, twin_index, currency). Keep
   `foldSiblingPlanFlow`, `handOverPlanRecords`, `foldLineFlowOntoPlan` (the live ledger merge calls
   them).
2. `ccDuplicateExpenseLineRemoval.ts` + `scripts/backfill-cc-duplicate-expense-lines.ts`. Check: zero
   cross-statement line pairs with the same amount, currency, transaction_date and cuota number.
3. `ccDuplicateDownloadCopies.ts` + `scripts/remove-cc-duplicate-download-statements.ts`. Check: zero
   statements with the misread-copy signature.
4. `ccStatementPrune.ts` + `scripts/list-missing-cc-statement-pdfs.ts` (no route, receiver or runner
   imports it).
5. `cardLinesFromReceipts.ts` + `scripts/estimate-card-lines-from-receipts.ts` (writes
   `import:estimate` statements; none will be written again). Keep the `estimate` classifier in
   `flows/flowTriggerSpecs.ts` and `cards/lineRowWrites.ts` (stored rows need it).
6. In `ccCrossImportDedupe.ts`: `backfillCcCrossImportDedupe` (~491-526, only an archive script calls
   it) and `earliestTransactionDateForLineIds` (~130-154, only remove-* scripts call it). Keep the rest
   of the file (every import runs it).
7. Scripts with no module of their own: `repair-cc-installment-twin-plans.ts` (and the hint naming it
   in `ccInstallmentLedgerMerge.ts` ~240), `remove-cc-merchant-duplicate-lines.ts`,
   `remove-cc-cuota-billing-lines.ts`, `remove-cc-intl-extraction-artifacts.ts`,
   `relabel-cc-line-origin-currency.ts`, `repair-cc-statement-source-pdf-names.ts`,
   `repair-cc-statement-metadata.ts`, `import-missing-cc-usd-statements.ts`,
   `backfill-cc-valuations-from-installment-ledger.ts`, `backfill-cc-printed-facturado.ts`. Keep
   `planTruncatedMerchantDuplicateRemoval`, `isCcCuotaBillingReferenceMerchant`,
   `assertTwinPlansStartTogether` (live).
8. `server/scripts/archive/`: the installment scripts (backfill-cc-installment-gaps,
   repair-cc-manual-installment-twins, move-cc-installments-between-cards,
   verify-account-installments, repair-cc-purchase-key-refs, repair-cc-misparsed-cuota-fija-lines,
   backfill-cc-cross-import-dedupe) and `backfillMissingInstallmentPaymentsForAccount` in
   `ccInstallmentPaymentBackfill.ts`. The whole archive folder is dead (not typechecked, no importer):
   take all of it if no other session is working there.

*B. Re-import machinery inside live modules:*
9. `--replace-ledger`: in `ccInstallmentLedgerMerge.ts`, `removeStaleStatementPlans` with
   `planIdReferences` and `planDay` (~302-400), the `replaceLedger` and `withheld` branches (~416-417,
   489-503, 552, 596, 686-690), `withheldDocuments` / `stale_plans_retired_with_assignments` in the
   option and result types; the `replaceLedger` option on `cards/statementLinePlanApply.ts` and
   `cards/lineWrites.ts`; `ccLedgerRebuildKeepsPlans.test.ts`; `server/scripts/import-cc-parsed-to-db.ts`
   and the `import:cc-parsed` entries in the root and server `package.json`. Evidence: every live
   caller passes `replaceLedger: false`; only that script and that test set it. Check
   `scripts/lib/ccParsedCommaCsv.ts` for remaining callers before deleting it.
10. The `full` flag (from-scratch pass): it only bypasses the fingerprint skip in
    `ccParsedStatementsApply.ts` (~137). Remove it from `ApplyParsedCcStatementsOptions`, the contract
    (`cardParsedStatements.ts`) and ingest (`parsedStatements.ts`, `importParsedStatementsMain.ts`,
    `inbox/pipelineMain.ts`, `runner/nightly.ts`, `runGates.ts` `NW_TRACKER_FULL_REIMPORT`,
    `runRequest.ts`, their test fixtures). A contract change: bump what the ingest protocol requires.

*C. Dead state and exports:*
11. `cc_installment_purchases.matched_baseline_purchase_id`: 0 of 71 rows set, no writer. Fed by the
    parsed CSV's `baseline_match`, from Excel-baseline matching in
    `ingest/python/parse-cc-statement-pdfs.py` against a CSV that no longer exists
    (`load_baseline_rows` always returns []). Drop the column (migration), its reads in
    `ccInstallmentLedgerMerge.ts` (~424-607) and `baseline_match` from the contracts column set.
    Editing the Python parser changes the parser version, so the nightly parser audit re-reads every
    old statement once: do the Python part only with that audit's result checked afterwards;
    otherwise leave the Python and report it.
    *Done (2026-12-02):* the column and its server reads are gone (migration 407). The Python parser
    is left as it is — `parse-cc-statement-pdfs.py` still fills its `matched_excel_row`
    column (always empty) and the contracts' column set still names it, because
    editing the parser bumps its version and re-reads every statement; the owner decides when.
12. Exports with no production importer: `isTwinDedupeKey` (`ccDedupeKey.ts`), `purchaseModalLines`
    and `installmentModalLines` (`ccExpensePeriodMonth.ts`), `planPrepaymentLineIds` and
    `planPrepaymentCreditLines` (`ccPlanPrepaymentsRead.ts`).

*D. Not deleted:*
- `ccInstallmentPaymentBackfill.ts` `backfillMissingInstallmentPaymentsForPlans`: 0 `synthetic:`
  payment rows today, but it runs on every ledger merge and when a hand plan's `cuotas_totales`
  changes. If a later wave removes those callers, the file, its test and every
  `parser_row_id LIKE 'synthetic:%'` filter go together (`ccExpenseCategories.ts`,
  `ccInstallmentLedgerMerge.ts` ~220, `cards/lineRowWrites.ts`, `cards/oneShotLineKey.ts`,
  `cards/statementLinePlan.ts`, `flows/flowKeyResolve.ts`, `flows/flowAdoption.ts`,
  `flows/cardLineAdoption.ts`, `scripts/lib/ccBilledCuotasIdentity.ts`). No writer of synthetic
  statement-LINE ids exists, so the line-level filters are dead either way.
- `patchCcLineOriginCardOnDedupeHit` (`ccExpenseLineDedupe.ts` ~243-269): runs on every listing
  dedupe hit; its returned line id drives additional-card tagging.
- `ccExpenseLineDedupe.ts` display dedupe (~91-235): the half that dedupes against plan/cuota lines
  is not verified dead.
- Legacy card groups (`ccCardGroupOrDefault`, `ccCardGroupsCompatible`), the consolidation redirect,
  header-payment handling, `ccOpenWebPasteRepair.ts`, the fingerprint skip, `replaceStatementKeys`:
  2026 statements use all of them.
- `scripts/repair-cc-payment-mirror-evidence-refs.ts`: 19 stale references remain on the live copy;
  the owner runs it once on the home server first.
- `scripts/verify-cc-billed-cuotas.ts` and `lib/ccBilledCuotasIdentity.ts`: imported by
  `demoData/invariants.ts` and 2 tests.

Wave 0 touched `ccTruncatedMerchantDedupe.ts`, whose script `remove-cc-merchant-duplicate-lines.ts` is
in item 7: the planner function stays (the bucket passes call it), the script goes.

**Wave 1 — the planner** for the Santander feed: passes 1–5, the invariant, the later steps on the
pairing map, `runBucketPasses` without the cut-name pass for listing writes (statement imports already
restate their buckets).

**Wave 1 as built (2026-12-02).** `cards/listingLinePlan.ts` (pure planner + invariant),
`cards/listingLinePlanLoad.ts` (its input), `cards/listingLinePlanApply.ts` (the post-apply check,
the report, `planOnLineFlow`). `insertLines(…, { restate: { windowStartIso, provedCurrencies } })`
plans; `importCcStatementsMerge` with `listingPlan` restates, inserts or skips each row as planned
(its dedupe, plan-overlap, fuzzy and planted-charge checks do not run); `applyCardListing` takes that
path for batch kind `cc_santander_fetch` only. Where the code differs from the design above, and why:

- *Pass order.* 1 exact key; 2 plan lines ↔ cuota-typed rows; 3 reworded (same type, then any type),
  then 3b: a peso row a statement line already holds by same day, amount and merchant is a
  `statement_line` skip (the old fuzzy duplicate's statement half — the plan's row side names it);
  4a planted charges, 4b standing annulments, 4c `plan_on_file` (facts, only plans whose own line no
  row of this listing took, each plan once; it also applies to a row blocked as ambiguous, since
  inserting a plan's purchase would count it twice); 5 restatement. Passes 2–4 pair
  nearest day first (one tier per day); pass 5 pairs over the whole window with no day tiers, as the
  design says (two rows of the amount on different days are ambiguous even when one is same-day).
- *Ambiguity blocks both sides* for every later pass: the rows are inserted, the lines go unpaired.
- *Identical rows over lines that differ only by a plan, a tag or pieces.* A class of identical rows
  that fits several line classes (a line's class also says whether it is a plan's line), each wanted
  by no other row class, with no more lines in all than rows, takes them all: rows in print order,
  lines in id order — the rows are identical, so which row takes which line does not matter. Without
  it, two identical purchases with one converted to cuotas, both re-dated by the bank, read as
  ambiguous: one row was skipped as the plan's purchase (4c) and the other inserted beside the plain
  line (a duplicate charge until the statement in an unproved currency; the mirror deleted the plain
  line in a proved one). More lines than rows is a real choice, still ambiguous.
- *No re-settlement restate.* The same shop at another amount is never restated: a row at another
  amount may be the settlement of a pre-authorization or a new purchase at the shop beside one the
  bank voided (an Uber 5.000 voided, a new Uber 7.300 two days later), and the listing cannot tell
  them apart; restating the voided line onto the new purchase would keep the new purchase from ever
  arriving. Such a line is left unpaired and the row inserted, stamped as an arrival; in a proved
  currency the mirror's `re_settlement` verdict deletes the line with no carry, as before wave 1.
  The cost, accepted: a genuine settlement also arrives as a new line and what was filed on the
  pre-authorization does not follow it.
- *Known limit: twins on consecutive days both re-dated by one day can swap identities.* Purchases
  of one shop and amount on D (line L1) and D+1 (line L2), both re-listed a day later: the row of
  D+1 takes L2 by its exact key (pass 1), and the row of D+2 takes L1 in pass 3. Each row stands on
  a line and nothing is inserted or lost, but L1 (bought on D) now states D+2 and L2 states D+1, so
  what was filed on each purchase reads under the other's day.
- *A flow holding several plans* (legacy data): the first-cuota nudge cannot name the plan of a row
  restated onto its line, so it skips that row and the plan result reports it (`nudges_skipped`);
  never a throw on the hourly feed.
- *A re-listed annulment whose written line a later pass removed* (the bucket passes run before the
  annulments settle) is left standing and reported, never a throw.
- *What the fuzzy passes read.* Rows and lines that are charges only (positive one-shot); payments,
  credits, plan prepayments (rows flagged `plan_prepayment`, lines registered in
  `cc_plan_prepayments`) and planted payments pair by exact key only. A prepayment row is inserted (it
  is a normal bucket line, `.claude/rules/cards.md` «A plan the bank prepaid»), not a named skip as the
  row-side list above says. Pass 5 never takes a line under a plan. A line of an older paste
  (`listing_other`) is a closed document: a row holding its key is a `statement_line` skip.
- *Still wave 2:* planted payments (`replacePlantedPaymentLinesFromImport`) and recurring pending
  (`planRecurringPendingReplacement`) stay bucket passes; the planner leaves their lines to them.
- *Feed close.* `applyFeedClose` no longer moves lines by key on this path: the restate moves the
  paired line into the row's bucket (`lines_moved_forward` = those moves), except a line already in a
  later month's bucket, which keeps its statement (as the old move never moved a line back).
- *The mirror and the cupo gap* read the planner's row → line map (`pairBucketWithFeed`'s
  `rowLines`), so they see exactly the lines the planner left unpaired. A line left unpaired whose
  restating row another line already stands for (a pending listing beside its posted row, both on
  file) is still deleted with the carry (`plan.carry`) and the cupo gap keeps `toRemove`: in
  substance a fold of a second copy, to become one in wave 2.
- *First-cuota nudge.* Through the pairing, a re-listed hand-made plan's line now reaches
  `applyWebPasteInstallmentFirstDueNudges`, whose type rule pins `first_due_month` from the row's
  type and the plan's OWN purchase day. Kept: it is the bank's evidence of the cycle, never driven by
  the re-dated row's day (the owner's «a plan keeps its days» read as «re-dating never moves them»).
  In the incident's shape (precio contado) it pins the month the manual guess already billed in.
- *Twin annulments.* Two identical rows re-listing two identical annulments settle in order (they
  are interchangeable), where the old matcher left both standing.
- *The invariant after the apply* runs inside the card-line write right after the rows are written
  (before the plan ledger, the overlap pass and the bucket passes, which may still remove a row's
  line by rule, e.g. a statement plan's overlap fold). A key a line held before the import may stay on
  a second line (legacy data), so the post-apply check refuses only a key a line took in this write.
- *The `restateCardLineRow` guard* (a plan's line keeps the plan's key) holds for statement restates
  too.
- *The hand-paste rule* is in the planner (`paste` input, skip `paste_cut_of_fuller`); no writer sets
  it until wave 2.
- *The window* is `MATCH_WINDOWS.feed_mirror` (4 days) for passes 2, 3, 4b and 5, `planted_charge`
  for 4a.

**Wave 2** — every other `insertLines` writer through the planner: the Lider BCI listing with its cupo
proof, hand pastes, receipts, planted payments, recurring pending, the manual annulment undo; plan
supersede keeps hand and feed plans' lines.

**Wave 2 as built (2026-12-02).** `insertLines` always plans (`loadListingLinePlanInput` →
`planListingLines` → `mergeListingStatements`); `importCcStatementsMerge` requires the plan and writes
exactly what it says. Where the code differs from the design above, and why:

- *Who restates.* A bank listing (the card feeds, a hand paste) restates the line a row stands for.
  A planting source (`cc_lider_boleta`, `cc_lender_receipt`, `cc_santander_receipt`,
  `cc_manual_payment`, `cc_financing_payment`) and an annulment undone by hand never restate:
  the planner input's `restates: false` turns every pairing with a line on file into a
  `held_by_line` skip (the bank's wording and raw text stay; the receipt or the payment writes
  nothing, as the old dedupe and fuzzy skips did). They pair no planted payment and no recurring
  pending listing (those are the bank's listing's to settle), take no planted charge (pass 4a is
  the bank's later listing of a receipt; another receipt of the money is another purchase) and run
  no cross-name pass. Their reworded pass (3) reaches only lines of the row's own day, the old
  same-day fuzzy skip's reach: a receipt for a second purchase at the same shop and amount days
  after a bank line is its own line.
- *The Lider BCI listing's proof* (`ccListingCupoIdentity.ts`): for a card with no feed close on
  record, per currency the bank reported a cupo in, `facturado + installment_remainder` of
  `ccOwedByCurrency` on the capture's Chile day (the cupo check's terms) + the listed rows the app
  will count once they are written (to the coin) must equal the site's cupo utilizado. The rows
  counted are the plan's (`listingRowsCountedOnOpenCycle`, read the way `ccOwedByCurrency` reads
  the open cycle): an inserted row; a row restated onto, or held by, a line that is no plan's and no
  installment line; a `planted_charge` or `paste_cut_of_fuller` skip (its line is on file); each
  filed under a month after the app's latest close. Not counted: a repeat, a `statement_line`
  skip, a `plan_on_file` skip (the Lider site re-lists each billed cuota of a plan at its purchase
  day: the plan's remainder already carries it), a row restated onto a plan's line, a
  `recurring_pending` skip. `insertLines` plans once with no currency proved, hands the counted rows
  to the proof (`InsertLinesListingOpts.prove`), and plans again with the currencies it proves —
  pass 5, the only pass that reads the proof, only restates rows that are inserted otherwise onto
  lines no plan holds, so the counted set is the same (asserted: a difference throws). The window start is the app's latest close
  (`ccOwedByCurrency.close_iso`: a statement close, or a provisional/announced one whose facturado the
  identity read — the plan's «latest statement close», widened to the close the identity itself
  used). After the write, every proved currency is read again against the app (`ccOwedTotalIn`);
  a difference is reported as `cupo_identity[].fault` (result, contract detail, the Lider importer's
  log), never thrown (a receipt's line the bank does not count yet reads as one). A capture with no
  bank cupo proves nothing (no `ccOwedByCurrency` read). The mirror thus runs on the Lider card; it
  sees only the open cycle's lines no row stands on, and a receipt's planted charge the site does
  not list yet, inside `MATCH_WINDOWS.planted_charge` after its day, is never annulled as dropped
  (`plantedChargeMayStillBeListed`; the cupo gap reports it `planted_not_listed_yet`).
- *Planted charge* (pass 4a): stays as planted, the bank's row a `planted_charge` skip (the wave-1
  rule, unchanged). `grocery_branch_learning` and the read-time receipt pairing
  (`groceryReceiptCardCharges.ts`: by day and pesos, merchant only as a tie-break) are untouched.
  **A receipt under the acquirer's name**: in a proved currency pass 5 restates the planted line with
  the bank's wording (id, flow, arrival kept; the next listing then holds it by exact key, so an
  unproved hour never duplicates it). In an unproved currency nothing matches without a merchant
  link: the row is inserted and reported (`listing_plan.unproved_same_amount`); when the bank's cupo
  is in hand and the gap moved by exactly that line since it last agreed, the cupo gap folds the
  planted line into the bank's (`restatement_folded`: the receipt's assignments and arrival win, the
  surviving line id is the bank row's). Without a cupo reference both lines stay until the statement
  settles the bucket.
- *Planted payment* (pass 4d, `plantedPaymentFits`): restated with the bank's row; after the write
  `settlePlantedPaymentsOfListing` drops its registration and confirms a manual payment.
  `replaced[].bank_line_id` is the planted line's own id now. Exact-key pairs report as
  `confirmed_in_place`. Interchangeable planted lines (same day and money) pair in order, not
  ambiguous. A payment planted after the bank already listed it: the bank's row stands on its own
  payment line by exact key, so 4d also takes such a row, and the planted line folds into the
  bank's line (`ListingLinePlan.folds`, reason `planted_payment`; settled before the fold, reported
  in `replaced[]` with the bank's line id).
- *Recurring pending* (pass 4e, `recurringPendingRule` over `recurringPendingFits`): runs in proved
  and unproved currencies, only for bank listings. Pending side: an in-window plain charge line
  (free, or held by its own row's exact key) or a new row; posted side: a row (free, or on its own
  line by key); `mutual_unique`. Outcomes: the posted row restates the pending line (`restated`); both
  on file as lines → the pending line folds into the posted row's line after the rows are written
  (`ListingLinePlan.folds`, `foldCardLineFlowInto`, `folded`); a pending row listed beside its posted
  row is a `recurring_pending` skip (`row_skipped` when no pending line existed). Nothing folds into
  a cuota plan's line: a posted row on a plan's line leaves both lines (`left_plan_line`, reported;
  the invariant refuses such a fold). The bucket pass
  `planRecurringPendingReplacement` is gone, so a statement import no longer runs it (its bucket
  settlement handles the pending line by matching).
- *Manual annulment undo*: the planner input lists only that annulment and names its row
  (`relist`: the annulment's own key); that row is the annulment's purchase right after pass 1
  (pass 1b), before any fuzzy pass, so a twin's line on file never holds it; it must come out
  `insert` with that annulment, else the undo throws (a user action, never
  the hourly path). The annulment row is deleted after its flow is handed over (no longer before
  the insert), so the take-back never sees the flow as free.
- *Plan supersede.* `planOneShotLinesSupersededByInstallmentPurchases(…, { keepManualPlanLines })`
  and `planOneShotLinesForInstallmentPurchase`: a hand-made or feed plan (`source = 'manual'`) with no
  line of its own keeps its earliest superseded line as its line (`foldOntoPlans[].lineStays`, as a
  conversion); other renderings fold and go. Listing writes and hand-entered plans pass `true`;
  **statement imports pass `false`** (the statement planner's own superseded set,
  `statementLinePlan.ts`, removes those lines and the apply asserts exactly that set is gone — keeping
  a line there would need the statement planner to treat it as a plan's line through its bucket
  settlement; left as is).
- *Mirror and cupo gap.* A restatement one row stands for folds into that row's line (`plan.fold`,
  `CardLinePlan.carry` empty on every listing path). The cupo gap keeps `toAnnul`, gains `toFold`
  (`restatement_folded`); a restatement two rows could stand for or a re-settlement writes nothing
  (`restatement_left`, reported) — before, it deleted the line. The mirror still deletes a
  re-settlement and an ambiguous restatement (the wave-1 rule, unchanged).
- *Retired.* `importCcStatementsMerge`'s dedupe-key, plan-overlap, fuzzy and planted-charge-absorber
  branches (`ccLineDedupeKeyExistsOnAccount`, `shouldSkipOneShotStatementImport`,
  `oneShotLineFuzzyMatchExists/Id`, `plantedChargeAbsorber`/`absorberForPlanted`); the bucket passes
  for cut names (`planTruncatedMerchantDuplicate*`, `isTruncatedMerchantOf`, windows
  `truncated_merchant` / `pending_authorization`), planted payments
  (`replacePlantedPaymentLinesFromImport`, `pairPaymentsWithPlanted`) and recurring pending — for
  statement imports too: a statement settles its bucket by matching and folds several rows of one
  charge (`statementLinePlan.ts`), so nothing needed them; `runBucketPasses` is only the
  statements-not-coming pass and lost its options (`cutNamePass` is gone). The feed close's
  move-forward (`moveOpenBucketLinesByDedupeKey`), `findRelistedAnnulments`, `lastCardLineId`, and the
  fact-matching fallbacks of `pairBucketWithFeed`, `createPlansForFeedCuotaPurchases`,
  `tagFeedCuotaPurchaseLines`, `recordPlanPrepayments` and `settleRelistedAnnulments` (the row → line
  map is required). Kept for statements: `fuzzyDuplicateScanCovers`, `oneShotFuzzyMatchAmong`,
  `patchCcLineOriginCardOnDedupeHit`; `isPendingAuthorizationOf` and `listingType` for the planner.
- *Stored key.* A listing row is stored under its own key (pesos as listed, any other currency in its
  smallest coin): a euro line used to be stored under the computed key of its truncated amount; such
  a line on file is still found by that key (pass 1 reads every key) and restated under the row's.

**Wave 3 (built 2026-12-02)** — docs: `.claude/rules/cards.md` («Listings never replace a row» → «Listings restate the
rows on file»; the truncated-merchant section rewritten), `.claude/rules/ingest-sources.md`
(`card.unbilled_movements`, the Lider listing), `docs/reimport-identity-audit.md` («Paths that keep
identity»).

## Tests

Payloads from `server/src/test/cardListingPayloads.ts`; synthetic fixtures only.

- The pure planner, in the style of `cards/statementLinePlan.test.ts`: twins re-dated, reworded and
  re-typed; a converted line re-listed as a cuota purchase; a one-shot beside cuota purchases of its
  amount on the same day; three identical rows → three lines; a 15-character cut; a pending → settled
  pair; a hand paste's cut row over a fuller line; an ambiguous pair reported, not failed; the
  invariant's row and line sides.
- The Santander two-twin-pairs scenario end to end, beside `ccFeedCuotaPurchases.test.ts` and
  `ccInstallmentConvertTwins.test.ts`: one plan per line, plan days unchanged, arrivals unchanged,
  the plan's key unchanged by the restate, the cupo identity holds.
- The Lider receipt scenario with a same-branch purchase at another amount in the listing
  (`bciCardListing.test.ts`, `ccPlantedCharges.pairing.test.ts`): the planted line keeps its flow.
- Wave 0 guards in `ccTruncatedMerchantDedupe.test.ts`, `ccCrossImportDedupe.test.ts`,
  `flows/cardLineAdoption.test.ts`, the classifier's test file, the lender-receipt tests.

## Data repair of the 2026-12-01 state (after wave 0 is deployed)

Wave 0 first: otherwise the next hourly feed deletes a restored one-shot line again. The state drifts
every hour (tags, feed plans, annulments may land on the new lines), so the repair is planned at run
time, with the ingest runs paused, in one transaction.

1. Snapshot. Read the original flows from the last snapshot before the damaging feed import: each
   line's flow, arrival stamp, «Único» rows, note, big group, and each plan's key and `twin_index`.
2. Rebuild, do not split: a `mergeFlowInto` cannot be undone, so each of the four plans gets its own
   flow back as the snapshot held it (key, arrival, assignments), on its own `N/CUOTAS` line; the bare
   A line's flow is folded into the plan flow it takes. Re-insert the missing one-shot B under the
   bank's **current** key with its original flow and arrival; insert the missing `N/CUOTAS` B line.
   Clear `cuota_purchase_kind` on the four plans' lines. The plans keep their own purchase day.
3. The Lider receipt line held nothing and went with its flow: the bank's line keeps its record.
   Its arrival stamp reads the bank's listing, not the receipt's; setting it back to the receipt's is
   open (owner's call).
4. Purge today-stamps from the earliest touched day, recompute billing, then
   `check:cc-bank-cupo -- --recheck`: bank = app on both cards.

As a report-first script under `server/scripts/`, its work in functions under `server/src`. A script
that imports `db.js` applies pending migrations to whatever it opens: run it against a snapshot copy
first, and against the live database only with no pending migrations.

**Done 2026-12-02** (after the deploy of 740f7a16), by a one-off scratch script deleted after use
(owner's decision: history surgery gets its own script, never kept): the next feed on the new code
inserted the two missing lines; the script then put each of the four hand-made plans alone on its own
line's flow (key `installment:<id>`, the snapshot's arrival), set the one-shot's arrival back to its
original day and cleared the cuota tags. Rehearsed on a copy of the live database first (snapshot
`before-card-plan-repair` on the server). `check:cc-bank-cupo -- --recheck` reads bank = app on every
card. The Lider receipt line's arrival stays as it is (owner: a one-off).

**After the repair:** re-check on the live database that no flow holds more than one cuota plan
(`SELECT flow_id FROM cc_installment_purchases GROUP BY flow_id HAVING count(*) > 1`), then turn the
legacy-data tolerance `plansOnLineFlow` / `nudges_skipped` (`cards/listingLinePlanApply.ts`,
`cards/lineWrites.ts`) into a throw, or delete it. Checked 2026-12-02 on a fresh copy of the live
database (migration 407, after the repair): 0 such flows.

## Decisions (owner, 2026-12-01)

- A plan keeps the day it was bought; a restated line keeps its arrival (the moment the purchase
  entered the app).
- Every listing proves itself per currency; the Lider BCI listing by its cupo identity.
- The Lider cause is confirmed (2026-12-01, `classifyUnlistedLines` on the night's listing rows
  and the deleted receipt line, in an in-memory database): as listed it returns `re_settlement`
  with no `listedAs`; without the earlier same-branch row it returns `restatement` with `listedAs`
  the acquirer's row, i.e. the carry the audit's fix intended.
