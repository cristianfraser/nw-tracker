# Card listings restate the rows on file

Status: plan, written 2026-12-01 against `main` 9b2ca46c, reviewed once (corrections folded in).
Nothing built. Follows `docs/reimport-identity-audit.md` (2026-11-26), which moved card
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
| Feed mirror, re-settlement | same | delete, no carry | restate at the new amount when one to one (pieces that no longer fit: refuse that pair, report) |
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
5. **Cross-name, cross-amount** (only in a currency the listing proves complete): same amount under
   another name within the window (`restatement`), then the same shop at another amount
   (`re_settlement`), each `mutual_unique` among non-interchangeable candidates.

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
+ every listed unbilled row, to the peso — the identity the cupo check already computes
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
   before the same shop at another amount (re-settlement), but only rows that were already listed
   before this import can make a line a re-settlement (after the insert every row has a line, so
   «paired» alone would abolish the branch). The restatement carry stays limited to the one free row
   of its amount, so it cannot carry onto another shop's equal-amount row the listing shows twice.
2. Planted-charge absorber: a planted receipt line absorbs a listing row under the acquirer's name
   only through a learned mapping (`grocery_branch_merchants`: chain, branch → the bank's name),
   same card, amount to the coin, the planted day window, one to one; the hard-coded alias goes. An
   unknown acquirer name absorbs nothing (no merchant test-free match).
3. `planTruncatedMerchantDuplicateLines`: one to one (twins in id order), open cycle only, never a
   line under a plan. Pairs whose description types differ are still paired (leaving both lines would
   double-count until wave 1) but carry only when neither flow holds a plan; otherwise both stay and
   the pair is reported.
4. Refuse plan merges: a delete whose carry would put two plans on one flow (or a plan's flow onto a
   line under another plan) is refused as a whole — the delete and the carry together — reported;
   `applyCardLinePlanDetailed` checks before deleting (it deletes independently of the carry today).
   Also reached by `removeLines` and the duplicate-removal callers.
5. `tagFeedCuotaPurchaseLines`: skip a line under a plan.
6. Fuzzy skip: exact-key holders are reserved listing-wide first; then a fuzzy match claims its line,
   so one stored line absorbs at most one row (the lender-receipt case keeps working: its planted
   line absorbs its one row).

**Wave 1 — the planner** for the Santander feed: passes 1–5, the invariant, the later steps on the
pairing map, `runBucketPasses` without the cut-name pass for listing writes (statement imports already
restate their buckets).

**Wave 2** — every other `insertLines` writer through the planner: the Lider BCI listing with its cupo
proof, hand pastes, receipts, planted payments, recurring pending, the manual annulment undo; plan
supersede keeps hand and feed plans' lines.

**Wave 3** — docs: `.claude/rules/cards.md` («Listings never replace a row» → «Listings restate the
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

## Decisions (owner, 2026-12-01)

- A plan keeps the day it was bought; a restated line keeps its arrival (the moment the purchase
  entered the app).
- Every listing proves itself per currency; the Lider BCI listing by its cupo identity.
- The Lider cause is confirmed (2026-12-01, `classifyUnlistedLines` on the night's listing rows
  and the deleted receipt line, in an in-memory database): as listed it returns `re_settlement`
  with no `listedAs`; without the earlier same-branch row it returns `restatement` with `listedAs`
  the acquirer's row, i.e. the carry the audit's fix intended.
