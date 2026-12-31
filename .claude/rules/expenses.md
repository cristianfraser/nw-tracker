---
paths:
  - "server/src/flows*"
  - "server/src/flows/**"
  - "server/src/expense*"
  - "server/src/checking*"
  - "server/src/movement*"
  - "server/src/realEstate*"
  - "server/src/grocery*"
  - "server/src/matching/**"
  - "server/src/export*"
  - "server/src/latest*"
  - "server/src/place*"
  - "server/src/store*"
  - "server/src/monthPrecision*"
  - "server/src/vendor*"
  - "server/src/cc*Expense*"
  - "server/src/lineMoney*"
  - "server/src/wireExpenseLine*"
  - "server/src/bankMerchantName*"
  - "ingest/python/*grocery*"
  - "ingest/src/grocery/**"
  - "client/src/components/flows/**"
  - "client/src/components/groceries/**"
  - "client/src/components/real-estate/**"
  - "client/src/components/income/**"
  - "client/src/components/export/**"
---




# Expenses, checking and flows (nw-tracker)

> How each part works is in its module's header comment; this file holds what a change must keep, and why. A section
> named in «…» that is not in this file is in `AGENTS.md` or in the file its index names for it.

## Real-estate expenses (`/flows/expenses/real_estate`)

**Places and bills** (`flowsRealEstateExpenses.ts`, `flowsManualExpenses.ts`)

- **Tracked places are data** (`expense_accounts`), never a list of slugs in code. They are personal data: live database
  only.
- **A place bill is never counted twice.** It is an `expense_entries` row with `expense_account_id`, and the manual
  expenses leave those rows out (`expense_account_id IS NULL`): the charge that paid it is already an expense.
- **A bill exists only when a whole purchase backs it**: an assignment, or a bill mail paired with its charge. No amount
  is invented, and it takes a «Total» line, never a «Por cuota» piece.
- **A broken bill link is reported, never deleted on read** (`findInvalidRealEstateExpenseLinks`); only the page's
  unlink removes it.
- **The bulk link script never takes mortgage cash** (`suggest-real-estate-links.ts`).
- **Contribuciones bills are filed from their payment** (`contribucionesAutoBills.ts`), under the cuota's due month. A
  deleted bill stays deleted.

**By hand** (no code enforces these)

- **Electricity and building (HOA) bills go one month before their charge**: the consumption month.
- **A payment of several months is one bill with `months_covered`.** Metrogas bills two months.
- **A refunded payment is not a bill**: keep one bill for the charge that stood, and mark the refund in «bills».

**Mortgage and billed months**

- **Mortgage rows are read-only ledger derivations, never stored**: regular cuotas only. Pie and prepayments are capital
  and stay out (user's choice), and the movement's `amount` is an equity mark, not cash. Amortization is saving, not
  cost.
- **Billed-period framing lives on this page only**; `/flows/expenses` uses real dates.
- **DFL-2 places and F22** are in `f22/rentals.ts` and tax.md. The `rent` income kind requires its place.

## Expense subcategories

- **One level only**; a deeper parent throws. Categories the code names by slug (`bills`, `no_cuenta`) stay top-level.
- **Gasto del mes is built on the server** (`flowsExpensesGastos.ts`): the flows overview only picks and clips.
- **The client never holds every expense line** (`flowsExpenseLineLists.ts`): each list asks for its own, with exactly
  one selector, and only the `uncategorized` list is paged.

**What counts and on which day** (`flowsExpensesGastos.ts`, `flowsExpensesSpent.ts`, `expenseLineDay.ts`)

- **What a line adds to spend is one rule, `gastosShareOfLine`**: what counts toward gasto del mes, and of a mortgage
  payment its carrying cost only (amortization is saving).
- **Two bases, each labelled (user decision)**: the Expenses page totals by the day spent (`expenses.spent.basis`), the
  Flows overview by month of purchase with cuotas in the month billed (`flows.overview.expensesBasis`). The same month
  can differ between them.
- **What adds up spending reads `spendingLines(lines)`**, where a linked refund is in its purchases' months; cash, card
  debt and the list as received read the lines themselves (cards.md, «Two views of one line»).

## Manual expenses, line pieces and big groups (`expenseLinePieces.ts`)

- **A big group belongs to the expense, keyed by its purchase key alone** (`setCcExpensePurchaseBigGroup`); categories
  and notes are also keyed by account. Payroll deductions take no group.
- **Manual expenses** are for spending no bank or card shows, in any core currency. A place bill stays in pesos, and its
  readers throw otherwise (`placeBillAmount.ts`).
- **A line piece** splits a purchase line, never a deposit-paired portion. Pieces never exceed their line, are never
  dated before it, and are in its currency.
- **A piece's `seq` is its key for life**: removing it drops its big group and note.

## Home dashboard tables: wealth flows, latest expenses, Rentabilidad

**«Flujos de patrimonio»** (`checkingSpendingMovements.ts`)

- **Only the home page leaves spending out** (`exclude_spending`). A movement goes only when every gastos line of it
  counts toward spend.

**«Últimos movimientos»** (`latestMovements.ts`, `latestMovementOrder.ts`, `flows/flowFirstSeen.ts`)

- **It is a feed of what reached the app**: a row keeps its own date, and its place comes from the write stamp alone, so
  it never changes place once listed. Never order it by the run, the row's day or a document's time.
- **A card credit is dated by when it arrived, not by its printed transaction date** (`movementOn`, annulments
  excepted): the bank often prints the original purchase's day.
- **A cuota plan's monthly billing is never a new movement.** A cuota purchase is listed once, at its whole price.
- **When two flows become one, the older arrival stays** (`olderArrival`, the one rule every carry uses). A re-imported
  line must never date an old credit today.
- **A row re-derived from money already on file is no arrival**: a row that splits a booked stretch, or is written in the
  place of one that goes, takes its arrival (`movementArrivesAs`, `bookedArrivalOn`), read before that row is deleted:
  the stamp goes with it. Never decide it by the row's age. What the booked rows did not cover is new, however near it
  is: a period after the last one booked, a second payment beside a restated one. The commission or gain that lands
  the unemployment fund on a statement's balance is older only as far as the contributions of its months are
  (`historyArrival`): new for the newest statement of months followed as they were paid.
- **`movement_event_times` belongs to the dollar lot walk**: do not write other sources there.
- **A movement is listed once**: the expense, income or card payment row that owns its flow wins over the ledger row.
  Mortgage legs and ledger anchors are left out.
- **A credit is money in only when the pipeline marks it as spending coming back** (refund or annulment); any other card
  credit is neutral. «no cuenta» says nothing about direction (`expenseLineDirection`).

## MACH account rebuilt from its mails

- **MACH is a peso cash account under Checking accounts**, so its rows count as expenses and income. It has no
  statements.
- **A top-up from a card is a `carga_tarjeta` transfer, and that card line is set to internal transfer line by line** (a
  line's own category beats the merchant rule), so it is not spent twice.
- **The rows are the record**: the script that built them from the mails is gone.

## Lider boletas → grocery catalog

**Documents and identity** (`storeReceiptApply.ts`, `grocery_receipt_parse.py`)

- **A receipt is identified by `receipt_key`, never by its document.** Email and PDF outrank a photo, an equal rank is
  first writer wins, and an identity that resolves to another document's row throws.
- **The parsers reconcile items, discounts and payments to the peso** and fail on any difference; a discount under no
  item never changes an item's price.
- **The printed local date is the purchase date**, never the mail's UTC date.
- **A photo the OCR misreads is repaired in `ocr.corrected.txt`** (`grocery_receipt_text.py`).

**Card lines** (`storeReceiptApply.ts`, `groceryBranchLearning.ts`)

- **Card money is per chain.** Lider writes a line only when paid with its card and inside the open facturación; closed
  months belong to the statement. Jumbo and Easy are linked to the feed's line and never write one.
- **A written line carries the bank's exact merchant for the branch**, so the feed and statement dedupe against it. Each
  printed rendering of a branch is its own key.
- **An unknown branch is never guessed**: the receipt waits as `pending_branch` until the bank's
  line of any receipt of that branch teaches it, a closed month's included (`groceryReceiptCardLines.ts`).
- **A learned name is derived from every receipt and line on file, never kept from the first one**
  (`relearnGroceryBranches`): unclear or contradicting evidence takes it back, with the lines planted under it. A wrong
  name is money: the feed recognises a planted line by it, and would add the purchase a second time.
- **A purchase the statement of its closed month does not bill is annulled**, as the settlement of a planted line does,
  also when the receipt comes after the statement.
- **A receipt and its line are paired at read, never stored by line id** (`groceryReceiptCardCharges.ts`): a statement
  import replaces the ids.

**Catalog** (`groceryProducts.ts`, `ProductPicker.tsx`)

- **Items stamp their `product_id`**, so re-pointing an alias never rewrites history. A merge is an identity statement:
  it restamps every item, manual ones included.
- **A package's content is stored in the small canonical unit**, so changing the display unit never rewrites it. A
  change of dimension clears it.
- **The server dedupes exact product names only**; the picker folds accents and case so as not to create a
  near-duplicate (`productPickTarget`).

## Checking / cuenta vista ledger anchor

**The anchor** (`checkingCartolaBalances.ts`, `checkingCartolaLedgerGuard.ts`, `checkingLedgerWriteGuard.ts`)

- **A checking balance is derived from movements**, plus one synthetic anchor that carries the opening balance.
- **An anchor on file is pinned and never moves to absorb a discrepancy**: an anchor that follows the data cannot detect
  bad data. Only its day moves, and only back: a mail or a receipt can date a row the bank filed after the anchor on
  or before it, and recording the bank's day (`recordBankPosting`) then puts the anchor the day before the row. A row
  with no such posting moves nothing, and the checks report it.
- **To repair a ledger off its cartolas, follow `CHECKING_LEDGER_REPAIR`**, which the errors print. Afterwards every
  month of the month table must read ledger = cartola: forcing a later month than the one off re-derives the anchor
  around the error.
- **A hand movement that would move the derived anchor is refused** (`guardCheckingLedgerWrite`); drift already there is
  reported, never blamed on the write.
- **The derivation uses the balance reader's accounting** (`signedClpDeltaForAccountMovement`), or the anchor disagrees
  with what is shown.
- **A transfer row has `account_id` NULL**: every balance or anchor helper must take `from_account_id` and
  `to_account_id` into account.
- **Months with no cartola between two on file are crossed by a `history_gap` entry** (`bankHistoryGaps.ts`): it is in
  every balance and is no expense, income, transfer leg or listed movement. History missing before the first cartola
  is the anchor's.

**Days** (`movementBankPostings.ts`, `movementTransfer.ts`)

- **`occurred_on` is when the money moved; the bank's filing day is a posting** (`movement_bank_postings`). Whatever
  reconciles against a bank document reads the posting day (`BANK_POSTED_ON_SQL`); everything else reads `occurred_on`.
  A writer that learns a bank date calls `recordBankPosting`.
- **A row dated after today counts from today** (`displayLedgerCutoffYmd`), but reconciliation stays strict on bank
  dates. Equity unit walks are not covered.
- **Do not add «skip events after today» caps in deposit readers**: they create the opposite phantom P/L.

**Rows** (`bankRowFacts.ts`, `movementListingFacts.ts`, `checkingCartolaLoaders.ts`, `checkingBankCharges.ts`)

- **Runtime reads a bank row's text from its evidence, never its note.** The document a movement comes from is its
  writer's to state (`evidence`, `flows/movementEvidence.ts`): a write with none throws, and one that states no document
  is a hand entry whatever its note says. A test that writes a row by raw SQL states it too (`stateFixtureDocuments`).
- **A transfer's evidence is the bank line that lists it**, whichever document came first (`transferBankLine.ts`): a
  cartola's before a daily listing's, then the paying account's. So `source_kind = 'cartola'` includes transfers: a reader
  that wants an account's own rows filters `account_id`. A transfer a person entered keeps their words.
- **A note the app words itself describes nothing**: its writer says so (`GENERATED_EVIDENCE`), and the row is named by
  its type, never by the note, an id or an import key.
- **Rows of one day are ordered by `compareSameDay`, never by id** (`sameDayOrder.ts`): an id says only which document was
  read first. Not yet in the tax-lot walks, where the order decides figures.
- **One source for a checking account's movements** (`listCheckingMovements`): callers never read a document, and
  nothing is counted twice.
- **A row restated by a cartola keeps its flow**, with everything filed on it. Per-row evidence readers filter
  `source_table`, or they read the restated history too.
- **The bank's own charges are `cash_fee`**: they are the account's P/L, not withdrawals, and Gastos still lists them.
- **Foreign checking accounts' rows are expense and income lines too**, at the day's rate, with no deposit matching.
- **The checking page is every cash ledger's page** (`checkingStatement.ts`): its walk must end on the shown balance or
  it throws.

**Deposit matching** (`checkingCartolaLoaders.ts`, `depositDebitPairs.ts`, `flowsCheckingGastos.ts`)

- **Which debit paid a deposit is decided over all of them at once** (`depositDebitPairs.ts`), never line by line: one
  way to pair them or a person's, on the reconciliation page. The panel's reach counts as competition there. A new
  matcher asks `pairOnlyWay` (`matching/onlyWay.ts`). Only a splittable kind takes several wires against one lump sum.
  Of rows nothing tells apart no one is asked: the first of the statement is taken, never the first written.
- **A match the app withdraws, or cannot prove, is offered to a person** (`DebitDepositPlan.unproved`), or its debit
  would turn into spending with nothing said.
- **A bank mail speaks for a line only when it can be no other line's** (`NoticeCounterpart.certain`): on one of two
  equal lines it neither names the account nor rules it out. When both have their mail, each has its own: a wire sent
  later is never listed on an earlier day, and which of two alike lines of one day has which mail changes nothing.
- **Reading the lines writes no category.** One the app filed says nothing a person did: ask `appFiledCategorySql` or
  `set_by`, never whether a row exists, or the result depends on what was read first.
- **The deposits linked to a debit never take more pesos than it has** (`flows/debitClaims.ts`): every writer of a
  `funded_deposit` link calls `claimDebit`, which throws. The sync runs on reads, so a pass that plans links asks
  `debitCanFund` first. A link a person made takes its debit and its deposit out of every search, and the app's link gives
  way to it. Look a debit's links up by flow, never by purchase key: the two portions have different keys.
- **A debit a person linked whole is a deposit by its link, never by its text** (`splitOfHandLinkedDebit`), and that is
  never stored as its category, or it would outlive the link. The line stays on the portion the link is filed on, with
  its notes, and a spending category a person filed on the debit wins. Linked for part, it stays one line as filed,
  except beside a splittable deposit.
- **A checking credit counts as an internal arrival only when both sides print the client's own traspaso**: any other
  credit was funded by nobody here.
- **Money whose other side is on file is never paired by amount and day** (`matching/capitalReturns.ts`): a transfer
  row, a deposit link or a kind other than a withdrawal's explains it, and only what is left is searched, each
  withdrawal for one credit. A credit that fits several institutions and names none stays income and waits for a person.
  A credit whose printed RUT is another person's is never searched for (`creditsOfOtherPeople`): it is income, whatever
  own money of its pesos moved that week. An own transfer only one line shows stays income until it is paired in the
  mirrors panel, and `oneSidedOwnTransfers.ts` lists it.
- **A credit that may be a wire to a fund, sent back, is income until a person says so**: nothing on file proves it. The
  reconciliation page offers it, as it offers every credit that fits a withdrawal (`CapitalReturnOffers`), and accepts
  only what it offers. A refusal is a refused mirror pair.
- **The answer stays a `funded_deposit` link, never one transfer** (`handReturnLinks.ts`): a transfer has one day and one
  arrival, and a wire may come weeks later or in parts. The link has no `purchase_key`, so a reader keyed by purchase
  must leave it out; both its ends leave the mirror pool and every other search. A bank row that goes hands the answer to
  the row kept for its money (`moveHandReturnAnswer`); where it cannot, a trigger takes the whole answer back, never half of
  it, and the person is told (`withdrawalAnswers.ts`): who removes such a link on purpose calls `forgetWithdrawalAnswer`
  first. Ends in two months leave each month off by what they share: `unexplainedKnownCostsByMonth` counts it.
- **A savings withdrawal taken in cash may be linked to cash deposits of other amounts** (`cashWithdrawals.ts`), only
  when a person opens that choice: no figure ties them, so none is ever offered, near or searched further. A link's
  `payment_clp` is what the two share, restated on every link when a deposit is added or removed; the rest of the withdrawal is an expense line of the savings account, and the rest of the deposit is income, also of a deposit a
  person kept out of income: the exclusion waits on file until the link is undone, or the month would not add up.
  Read a linked credit's pesos through `restOfLinkedCredits`, or the shared part counts twice.
- **A savings deposit is presumed to come from an own account until a person says someone else paid it in**
  (`outsideDeposits.ts`). The mark is the income classification a checking credit has, not a state of its own: undoing it
  deletes the classification whole, and excluding the row is undoing it. The row stays a `deposit`, so the account's
  value, deposits and returns never read the mark. A linked deposit cannot be marked, and a marked one is no candidate
  of the matcher or the mirror pairs until it is undone.

## Historical mirror pairs + movement search

**Mirror pairs** (`movementMirrorPairs.ts`, `movementMirrorConvert.ts`, `flows/mirrorLegFlows.ts`)

- **A pair is one transfer instead of two legs**: the originals are kept in `movement_mirror_merges`, and undo is
  `undoMirrorConversion`. Both undo routes refuse the pair; undoing one a person confirmed (`confirmedMirrorPairs.ts`)
  also drops the deposit link between its rows, or the credit would stay explained and out of every other pair. The
  restored credit has no income override, so it counts as income: the panel says so.
- **A savings account's day is its month's end, not a day**: a credit inside the month ranks before a nearer one of the
  next month (`closeness`), and a card payment's pair still has no undo route.
- **A pair converts by itself (`automaticMirrorSettle.ts`) only when the bank prints both sides as the client's own
  traspaso, when a person linked the two (a withdrawal linked to its bank credit stays a link, «Deposit matching»), when the line names the term deposit (ingest-sources.md «Term deposits»), or when a line or its mail names the other account and no other that does fits**,
  never as a "high" one: amount and day alone also paired rows a person then refused. A line that says nothing is
  no rival of one that names the account. Across a month end only a fund's or a broker's pair does it, inside
  the matcher's five days; between bank accounts that waits for a person. **The account is named by its number or its
  institution, never by the owner's RUT**, and each side proves it is a transfer's: a bank line by its print
  (`bankPrintsTransfer`: a mail may sit on a cash withdrawal), any other row by moving units the money's way, or, on
  a savings account and a broker's peso cash, by stating `deposit` / `withdrawal`. Before widening a class,
  `scripts/benchmark-mirror-pairs.ts` must end with zero wrong.
- **A pair made because a line names the account or the deposit is judged again on every settle** and withdrawn, unrefused, when a
  later row fits it too: otherwise the result depends on which document came first.
- **Undoing an automatic pair rejects it**, and a rejection moves with a row another folds into: lost, the next import
  would make the pair again.
- **The transfer keeps the legs' flow identity**, so what a person filed survives. Legs that cannot share one flow are
  left alone, never merged by dropping a record.
- **Same-day siblings cannot be told apart by amount and date**: they are ambiguous, never auto-chosen, unless nothing on
  file tells them apart (`interchangeableRows.ts`), when any choice is the same. A pair that converts by itself also asks
  for as many equal rows on both sides.
- **The deposits reconciliation calls a transfer into checking linked only on a bank document** (`transferBankEvidence.ts`):
  one that a mail or a person wrote stays unlinked, with the reason.
- **A debit a person linked to a deposit is no rival of another debit and converts with no other row.** One that fits an
  inflow nothing else could be is listed blocked, where the person can take the link back (`handDepositLinks.ts`).
- **What a person classified is never a leg** (income, a checking debit categorized as spending); the other exclusions
  are in the `movementMirrorPairs.ts` header. Legs in two currencies never pair.
- **Date each side of a transfer as its valuation evidence moves** (`accountDeposits.ts`): a month-precision leg keeps
  its date from before the merge, every other leg the transfer's. The wrong day draws a phantom P/L couplet.

**Card payments** (`ccPaymentMirrors.ts`, `ccPaymentMirrorEvidence.ts`, `cards/headerPayments.ts`)

- **A checking debit and the card's payment evidence become one `pago_tarjeta` transfer**, dated the day a receipt
  stated for the debit, else the card's credit day. A tie pairs nothing.
- **A card payment's transfer and its card evidence may be on different days**: whatever finds a card's payment line
  or header from a transfer reads the card's credit day (`cardCreditedOnSql`), never the transfer's `occurred_on`. Net
  worth then shows the payment as cash gone and debt not yet credited for the days between.
- **The card leg of a card transfer emits no deposit or aportes event** (card flows come from the statements); the cash
  leg still emits its withdrawal.
- **A debit marked as a refund, linked to a bill or split into pieces is not converted.**
- **An overdraft-line payment («Traspaso … a Línea Crédito») is not a card payment**, though it stays internal in
  checking gastos.
- **A converted payment is found by the payment, never by a line id**, and a card write that would remove a paired
  payment throws.
- **The stored header payment legs are the only record** (`cc_header_payment_legs`): the scripts that wrote them are
  gone.

**Movement search** (`flowsApi.ts`)

- **It lives in the flows tables and covers movements only**; card lines are searched from the Expenses page.

## XLSX export (account / group pages)

- **Closings, P/L and aportes are in the requested unit; the movements sheet keeps each stored leg**, never converted
  (`exportWorkbook.ts`).

## What an expense row shows: names, money, payment names, category rules

**Names** (`expenseShownName.ts`, `expenseDisplayNames.ts`, `vendorCatalog.ts`, `expensePaymentNames.ts`)

- **The server builds the one shown name**; the client only words it.
- **Display names are display only**: `merchant` stays the bank's text, which rules and matchers read.
- **A card payment is named from payment records, never bank text**, and ambiguity names nothing.
- **Every vendor catalog change goes through `applyVendorCatalogChange`**: a new name changes the vendor key, and
  category rules must follow it.
- **The user's own catalog entries stay in the untracked `cfraser/vendor-catalog.json`** (`load-vendor-catalog.ts`).

**An expense line's money** (`lineMoney.ts`, `wireExpenseLine.ts`)

- **An expense line's money is its own currency**, with the server's conversion beside it. The client never converts.
- **A line's pesos are read on the server** (`linePesos`), never from the wire.
- **A peso document (utility bill, demo place bill) matches only peso lines.** Real-estate bills and declared recurring
  payments still read a dollar line's pesos.

**Category rules** (`expenseCategoryRules.ts`)

- **Rules are global and keyed on the vendor.** Precedence: the line's own «Único», then the specific rule (vendor and
  link), then the general one.
- **Every writer of `flow_categories` says who files it** (`set_by`): what the app may undo by itself is only its own.
- **A category change on an additional-card line is always its own «Único»** (`ownCategoryOnly`): such lines never
  change a shared rule.
- **A cartola restatement never loses a category**: what cannot be kept refuses the cartola
  (`checkingRestatementCarry.ts`).

## Income regime and projected income (`incomeRegimes.ts`, `simulatedPayslip.ts`, `incomeProjection.ts`)

**Regimes** (`usRegimePays.ts`, `usBankCalendar.ts`)

- **`jurisdiction` is the payroll's, never the person's tax residency.** A `us` regime pays every 14 days on the US bank
  calendar, not the stock market's.
- **One payslip per employer and month**: several contracts of an employer are its segments, so caps and brackets apply
  once.
- **Matching reads the legal `employer_name`**; `short_name` is display only.
- **The simulation is an estimate that mirrors `payslipChecks.ts`.**

**Projection**

- **Only the month in progress is projected**, and a projection is never part of a real leg: P/L, cash and net worth
  stay real.
- **A credit clears at most one payslip**, and a payslip on file ends the projection.
- **Projected deposits are payroll savings only** (US: the 401(k) and HSA deferrals). A voluntary saving (APV) is
  projected income but never a projected deposit: its own deposit event counts it.
- **A payslip that cannot be simulated is reported, never fails the overview.**
