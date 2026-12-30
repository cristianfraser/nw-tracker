---
paths:
  - "server/src/cc*"
  - "server/src/cards/**"
  - "server/src/card*"
  - "server/src/refund*"
  - "server/src/creditCard*"
  - "server/src/recurring*"
  - "server/src/upcomingPayments*"
  - "server/src/additionalCard*"
  - "server/src/foreignCashCost*"
  - "server/src/flows/cardLine*"
  - "client/src/components/credit-card/**"
  - "client/src/components/liabilities/**"
  - "client/src/components/dashboard/UpcomingPaymentsPanel.tsx"
  - "ingest/src/cards/**"
  - "ingest/python/*cc*"
---

# Credit cards (nw-tracker)

> How each part works is in its module's header comment; this file holds what a change must keep, and why. A section
> named in «…» that is not in this file is in `AGENTS.md` or in the file its index names for it.

## CC chart / Pasivos convention

**What a card owes**

- **A card's value on any day, today included, is the owed walk**: the last anchor before that day plus the evidence
  dated after it (`ccOwedWalk.ts`). Never value today with the billing formula (facturado + cupo en cuotas − next
  cuota): it frames the same debt another way, and the gap between the two lands in today's change. The billing surfaces
  (Balance total, detalle por mes, cupo) keep that formula.
  - Before its first anchor a card that bills in another currency walks from zero; a peso card takes its billing
    balance, which the walk from zero does not reproduce.
  - **A month-end anchor is what was billed, plus the cuotas due after that month, plus what happened after the close.**
    Never subtract «cuota a pagar next mes» from it: the anchor ends up one cuota low.
- **Whatever adds, changes or removes dated card evidence, plans included, runs inside a card-line session and reports
  its earliest date** (`cards/lineWriteSession.ts`, `noteCardLineEvidence`; an edit reports the earlier of the old and
  new dates, a delete reads its date first). Daily stamps written after that date contradict the new evidence, and one
  left behind moves a whole import into today's change.
- **Nothing is stamped for today without a walk** (`ccCreditCardValuations.ts`): the card's value is read live, because
  a stamp would become the anchor every later walk starts from.
- **Re-stamping anchors by hand:** `server/scripts/restamp-cc-owed-anchors.ts`, report first, then `--apply`. It needs
  `NW_TRACKER_TEST_DB=<file>` or an explicit `--primary`, because importing `db.ts` migrates the database it opens, even
  to report.

**What a card costs**

- **A card's P/L is only its cost of financing, as a loss**: the bank's charges, the interest inside the cuotas and the
  fx move on unpaid foreign debt (`ccFinancingCostDaily.ts`). The flow is derived from the balance (`−Δowed + cost`),
  never summed from events, because a close splits the same debt again and that step is not a cost.
- **Interest has two dates on purpose.** The owed walk and the P/L take a plan's whole interest on the purchase date;
  «deuda en cuotas» takes it cuota by cuota as it is billed (`ccInstallmentInterestBillingEvents`).
- **Paying a card is not personal capital.** Card flows stay out of `/flows/deposits`, its reconciliation and «aportes
  acum.».
- **What counts as «Coste financiero» is the server's call** (`markFinancingCostLines`, from the line's stored kind).
  Never keep a copy of those rules in the client: the last one drifted.

**Card foreign debt: values follow the date's rate, costs keep the paid rate**

- **A card owes one sub-balance per currency it bills in**, each converted on its own (`cardValueInUnit.ts`). To read a
  card in dollars use `ccOwedByCurrencyAtYmd`, never its pesos divided by a rate. The `valuations` rows are a peso
  cache, one per anchor date, never a billing figure.
- **Three rates, each with its use:**
  - The value on a day: that day's rate, on the debt side (the asset side while the card is in credit).
  - The statement frame (what a document is worth, and the cupo): the stored mid on the pay-by minus one day
    (`debtFrameFxDateIso`), never a live rate.
  - What a facturación shows it cost: the rate it was paid at; today's while it is unpaid and not yet due; else the
    pay-by minus one (`ccFacturacionStreamRate.ts`). Its row, its bar and its expense lines read the same one, so the
    detail adds up to the row.
- **The fx move on foreign debt is P/L, and a foreign payment counts at the pesos actually paid** (both the user's
  decisions). A payment made from a foreign cash account counts at what that money cost when it was bought, on a peso
  card only (`foreignCashCostLots.ts`).
  - A withdrawal from a broker reserves its money when it is requested, not when it lands. On such a day every other
    event of that account needs a time (`movement_event_times`, stamped from the broker's mails), else the walk throws.
- **Import dedupe and line matching keep the statement date's rate** (`cardLineFrameAmountAtStoredRate`): they compare
  amounts and never value debt.
- **Read a line's `amount` + `currency` (+ `cuota_amount`).** The two-slot peso and dollar view (`legacyAmountSlots`)
  exists only for stored fingerprints and identities and for sources that print it. A line is in its statement's
  currency, always.

**The billing frame**

- **A card's billing frame is its issuer's primary statement currency** (`cardBillingCurrency`), and it never moves with
  the display unit. Its other currencies are streams (`cardStreams`), built by the same rules.
  - **In the frame:** everything about billing — facturaciones, cupo, month detail, cuotas, historial, the glance,
    «Upcoming» rows, payment evidence, the bank cupo check, and the card page's daily chart in any unit. The client
    prints them with `formatCardBilling` and the payload's `billing_currency`.
  - **In the display unit:** the card's value and every group figure.
  - A peso value stands for a frame figure only on a peso card; a reader that relies on it calls
    `assertCardFrameIsHome`.
  - Financing links and card-to-card payments join cards of one frame only.
- **Cuota plans in any card currency: a plan is a contract in its statement's currency** (`cards/planStreamFrame.ts`).
  Build each stream in its own currency and convert once into the frame; match plans and lines in their own money.
  - `installment-h:` keys state the total without its currency, and flows are keyed by them, so the key cannot change.
    Two plans that would share one throw.
  - Tolerances are stated in pesos and scaled per currency (`cards/planScale.ts`).
- **The document's family decides how a statement reconciles, never its currency** (`statementLayoutFamily`). The parser
  and the import share the rules and their case files, so a change goes in both.
  - **A peso statement's printed opening is no running balance** (0 of 89 wide pairs and 7 of 18 compact ones close, 90
    of 91 international ones do), so it is never held to its successor's: with no printed total it stays unverified.
- **An open month that nets a credit shows 0 billed, but every balance reads the real net** (`OpenMonthStreams.net`):
  the month-end anchor, «Upcoming» and the cupo check.
- Still pesos and dollars only, by source: the Santander feed, the statement JSON, receipts and the paste. The PDF
  corpus has only `clp/` and `usd/`.

**Months, cuotas and the historial**

- **The installment schedule is facturación/statement months everywhere**: a cuota's month is the one that bills it,
  never the one that pays it, so nothing adds a month. The first one comes from printed evidence before any guess
  (`purchaseFirstDueYm`).
  - A plan entered by hand cannot start inside a facturación already closed without it: that statement is evidence too.
    The rule follows statements, never the calendar.
  - Schedule sums read `schedulePurchases` only: it leaves out the plans a nota cancelled and the ones prepaid.
- **A facturación closes when every currency it waits for has its statement**, or when a later close proves the missing
  one is not coming (`closedBillingMonthsFromStatements`). A lone dollar statement never advances the open month. The
  bucket of a statement that never comes is settled by the next card-line write (`cards/bucketsNotComing.ts`).
- **Months after the open one are projections in the pay frame**: cuotas leave the debt when they are paid, not when
  they are billed. Closed months stay in the statement frame. `latestBillingDetailRow` skips the projections; a new
  reader of the detail must too.
- **The historial's two lines are the daily walks sampled at month ends** (`ccHistorialLinesAtMonthEndsFrame`), so the
  monthly and the daily chart agree. Never compute them from billing figures. There is no «Saldo pasivos» line, because
  the Total carries it, and no financing-against-facturado chart.
- **A group's bars are the sum of its cards' bars**, never split again from merged facturaciones, which miss the cuotas
  of a card that has not billed that month yet. By day, a stack sits on the latest close among the cards that billed it.
- **The facturación proxy's earnings belong to the facturación that billed the money** (`ccInvestmentProxy.ts`), not to
  the purchase's month. It is served only for a card whose frame is the fund's currency.

**Closes, buckets and pay-bys**

- **Facturación closes come from the bank's evidence, not the config cycle** (`cards/facturacion.ts`): the statement,
  then the feed's SALDO INICIAL, then the next period a statement announces, then an estimate from the last known close
  day.
  - **Never «fix» the config cycle to the real close day.** It is the open buckets' `statement_date`, an identity: moved
    onto the real close, a bucket would collide with the incoming statement. What the app shows comes from
    `closeDateForBillingMonth`.
  - Santander starts the next cycle on the close day itself, BCI the day after. So on a Santander close day the open
    facturación is still the closing one while a new purchase already belongs to the next: file what a person enters by
    `billingMonthForPurchaseFromOpen`, not under the open month.
  - A payment the app plants late goes to the provisionally closed cycle it was made in, never to the open month
    (`billingMonthForPlantedPayment`): there the cupo would count it against the bill just closed. A receipt's planted
    purchase goes to its own cycle too, and moves when a later close says it is another (`misfiledPlantedCharges`).
  - The bank rolls its list the night after the close day, so a feed row goes to the later of the feed's month and its
    own cycle.
- **A provisional close (seen or announced, no statement yet) moves the open month but proves nothing about cuotas**:
  only a statement says which ones it billed. Whatever asks which cuotas were billed reads
  `lastPdfBillingMonthForAccount`; whatever asks which month is open reads `lastClosedBillingMonthForAccount`.
- **One open bucket per card currency and month**, its name built and read only in `cards/openWebPasteSource.ts`. Create
  one only when a line moves in: an empty one gives a retired card an open facturación every month, so a card write
  ends by dropping the ones it emptied (`deleteEmptyOpenBuckets`).
- **A statement settles its bucket by matching lines, never by a date window** (`planBucketSettlement`), and only the
  bucket of its own currency. A purchase inside the cycle that the bank did not bill is kept as annulled; one outside it
  moves to the open facturación. When several candidates fit, nothing is paired and the line is reported.
- **Which payments the documents bill is decided over all of them at once, never as each arrives**
  (`cards/cardPaymentPairing.ts`, asked by every writer): a header or a line holds one payment, and one that prints a
  payment's own day is that payment's. A payment that arrives can so take another's document, and the other's line is the
  one planted (`plantCardPayment.ts`). A planted payment no document bills goes on to the open facturación; only a
  receipt whose own statement is missing has no line (`paymentOnMissingStatement`), until that statement comes and bills
  it nowhere (`plantReceiptsNotBilled`).
  - Equal payments that fit fewer documents with no day to decide: as many planted lines stay as are unbilled, the later
    ones, and `card-payment-tie:<account>` asks a person. The statement is never refused: what is owed is right.
- **One rule says which facturación a line belongs to:** `facturacionMonthByStatementDate`. The sums, the expense lines'
  `billing_month` and the facturación modal all read it. Never keep a copy in the client.
- **A statement must bill exactly the SALDO INICIAL the feed saw** (`assertFeedClosesMatchStatements`); a difference
  throws, because one of the two was misread. A statement in the card's frame with no printed total is not compared: its
  lines are not what it billed.
- **A statement with no printed total bills its own lines** (`streamStatementFacturado`), a credit included. Payments on
  it settle the previous facturación, so they are never part of what it billed.
- **No document announces the next pay-by**, so an open or projected one is derived by the issuer's rule
  (`derivedPayByIso`) and shown «≈». The Santander JSON's `FechaVenc` is the current statement's own. The Chilean
  holidays must cover the years an estimate reaches, else it throws: run the `calendar.holidays` ingest.

**A facturado paid with another card**

- **Facturado financing links are written only by the matcher** (`ccFacturadoFinancingAuto.ts`), after a card import or
  a new plan. Any card can pay any card of its frame currency, on one of two proofs: the shop is a place the paid card's
  issuer takes payments, or the paid card shows one payment of the whole facturado that no account made. A tie writes
  nothing, and near misses are only reported.
- **A match is recorded once and then follows its purchases in place** (`replaceChargeWithPlan`,
  `restateCcFacturadoPayment`). While a complete match exists, restate it on the same link row: the payment transfers
  hang off that row, and a delete and re-record would write them again as new arrivals. Only a record with no purchase
  left and no match is dropped.
- **Financing cuotas match by exact `purchase_key`**, so a statement's cuota line must carry the same key, total
  included, as its plan's (`installmentLedgerTotalForStatementLine`). Finding the plan by identity alone breaks on twins
  with different totals.
- **The interest is what the financing plans bill above their own principal** (`planFinancingInterest`), never the
  cuotas less the facturado, nor less the financed lines: those read rounding, or the paid card's own cuotas, as
  interest.
- **On the Expenses page the financing cuotas are hidden, and the financed purchases stand for them**: in their own
  month in «Total», spread over the cuota months in «Por cuota» (`applyCcFacturadoFinancingProjection`). When only part
  was financed, only that part spreads.
- A PAGO is planted on the paid card only when it shows no payment of that amount; the bank's own replaces it.

**Cupo, detalle and facturaciones**

- **One cupo en cuotas rule** (`ccCupoFrame`), keyed on the open facturación, never the calendar month: a closed month's
  billed cuotas are already in its facturado and would count twice. **One purchase-cycle rule**
  (`billingMonthContainingPurchase`) for every reader that asks which facturación a purchase falls in.
- **The detalle table shows the month frame, as its chart does; the facturaciones table shows the statement frame.** A
  closed month differs between them by one billed cycle, and that is right.
  - The month frame is laid over the rows when the response is assembled (`overlayBillingDetailMonthLines`), from the
    sample the chart was drawn with; a group's from its own sample, never its cards' sum.
  - **Never sample those lines inside `billingDetailCacheForAccount`:** the daily walk reads that bundle, and the
    anchors are written from it.
- **The open facturación has a row from the day after the close, with or without lines**, and reads 0, not «—». «—»
  means there is no statement in that currency, or no proxy for the card.

**What is due**

- **The cards' rows of «Upcoming» show what is still owed, not what was billed** (`upcomingPaymentRows`). Payments and
  the open cycle's credits come off the closed bill first, as the bank does, and only the latest closed one can owe.
- **The home «Upcoming» tile (es «Calendario») covers every payment due** (`upcomingPayments.ts`), and `/calendar` maps
  the same items (`collectUpcomingPaymentItems`), so the two cannot disagree: a new kind of payment is added there. An
  event is made only in `buildCalendarEvents`.
  - **An open facturación is listed by its pay-by only after its close date has passed**, and until then it is in no
    month's total (`cardPayByListed`). The card group's lanes and the Liabilities list do keep it.
  - An amount no document states is an estimate («≈»). The mortgage shows one figure, the loan's usual pace; its minimum
    and maximum are for the hover, never drawn as a range or added up.
  - Contribuciones: a bill row outside the four due months is another payment to the Tesorería, not a cuota.
  - Currencies are added only after converting each at today's mid (`upcomingMonthsInUnit`).
- **Declared payments** (`recurringPaymentMatch.ts`): a manual one is listed until a line pays it; an automatic one,
  charged to a card, never is. A payment before the declaration is never asked for.
  - **Some automatic charges list first under one name and post days later under another**, for the same pesos. Put both
    names as patterns of one entry; the listing planner then settles the pair (`ccRecurringPendingLines.ts`). It works
    only for an entry in UF with an amount tolerance.

**The credit-card group page reads like a card page**

- **Every figure on it comes from the source the card's own page or «Upcoming» reads** (`ccGroupLanes.ts`), so the pages
  cannot drift. It has no asset-group strip, valuation or share chart. A lane's `owed_in_unit` converts the sides at
  today's rate, and is not the account page's owed walk. The Liabilities page adds up the same lanes
  (`liabilitiesGlance.ts`).
- **Each lane is in its card's frame; only what sums across cards is in the display unit.** The ledger converts each
  card before merging, and a figure already in the unit is never converted.
- Cuota purchases still waiting for their count have no schedule, so they are not in «Upcoming payments».
- **A card has stopped billing only after a full cycle with nothing on file** (`cardStoppedBilling`). Right after a
  close, an idle card has no open bucket, and the bill just closed is the one being paid.
- **A card leaves the sidebar when it is retired, or when it stopped billing and owes nothing** (`cardIdleSettled`),
  a card a payment or a person's word settled included. It
  stays in its group's totals, charts and ledger. An idle card also stays a leaf of the chart tree, so the group's chart
  buckets do not change the day it goes idle; a retired one does not.
  - «Owes nothing» is a finding from the owed walk. A card in credit, or with no walk, stays. Never ask the displayed
    balance: it reads a live rate, which a `dbStateMemo` may not.

**A purchase keeps its row, whoever states it**

- **A statement keeps the rows on file: plan, then restate** (`cards/statementLinePlan.ts`, applied by
  `importStatementDocuments`). A line on file that the statement bills is edited in place: same id, flow, category,
  note, big group, pieces and arrival, with the statement's wording, day and amount. Never delete lines and write them
  again, not even in a re-import.
  - What the planner cannot pair one to one fails that document before anything is written. The one exception is a
    re-imported group of identical lines whose count changed: the vanished ones are removed and reported.
  - On a parser fix, a changed amount pairs only when one line went and one came for that day, currency and merchant. A
    different merchant at the same amount never pairs: a dropped phantom line would hand its category to an unrelated
    purchase.
  - **A line has one counterpart, given once**: a later pass never pairs again what the bucket's settlement decided (two
    passes that disagreed on twins spelled two ways joined both charges, and the close could not import). Twins pair by
    the shop's name, then in print order; when no name decides and the rows hold different things (a category, a
    receipt, a refund), the import throws.
  - Every line removed with no row to take its identity is reported (`cards/removedCardLines.ts`), and notified when the
    user had filed something on it. A new way of removing a line reports there too.
  - A document already on file as it states writes nothing (`statementPlanWritesNothing`).
- **Listings edit the rows on file too** (`cards/listingLinePlan.ts`; its header lists the passes in order). Every
  source goes through `insertLines`: feed, paste, receipt, planted payment.
  - **The same shop at another amount is never restated**: a settled pre-authorization and a new purchase beside a
    voided one look the same. The row is inserted.
  - **The same amount under another name pairs only in a currency the listing proves complete.**
  - Ambiguity pairs nothing, inserts the rows and is reported. It never fails the import.
  - A receipt, a planted payment or an undone annulment never rewords a line on file: the bank's wording stays.
- **A plan keeps the day it was bought.** When the bank re-dates the line, the line follows and the plan's
  `purchase_date` and `first_due_month` stay. Find a plan from its line by the flow, never by equal days.
- **When two rows are one charge, one folds into the other** (`foldCardLineFlowInto`) and the earlier arrival's
  category, note and group win, whichever row stays. A merge that would put two plans on one flow is refused whole and
  notified.
- **Outside the flow live a line's own category override (keyed by line id) and the merchant rules (keyed by vendor).**
  A new path that folds or rewords lines must carry both (`carryMerchantRule`).
- **A new line takes back the flow its document left retired** (`takeBackRetiredCardLineFlow`), so what was filed on a
  deleted line returns with it. It needs the exact document key and a single candidate; never a standing annulment's
  flow, and never for a cuota line, whose flow is its plan's.

**What a listing proves, and what it may remove**

- **A listing that arrives late adds only what it alone knows** (`cards/olderListing.ts`): read before a close whose statement
  is on file, or before a listing already applied. Never let one reach the mirror, the cupo gap or a restate: it would
  book the statement's purchases again under the shop's legal name and delete newer lines. A new step of
  `applyCardListing` that judges the present skips it (`older`), and gets a two-order test (`test/cardDocuments.ts`).
- **A line missing from a listing counts as dropped only in a currency the listing proves complete.** Santander proves
  it by its SALDO INICIAL or the cupo identity (`feedMirrorCurrencies`), Lider BCI by the cupo identity alone
  (`ccListingCupoIdentity.ts`). A tab that failed to load proves nothing.
- **SALDO INICIAL proves the close, not that every later row is listed.** So when the session also read the bank's cupo,
  that must agree before a dropped purchase is annulled (`feedDropAgreesWithBankCupo`). If it does not, nothing in that
  currency is annulled and the listing is reported short: a notice, never a failed import, that ends with the card's
  next listing that is not short.
- The mirror (`ccFeedMirror.ts`) touches only the open cycle, never payments, and never a line under a plan. Too many
  removals on one card throw instead (`MIRROR_MAX_DELETIONS`).
- **The Lider site can list one purchase twice while it settles**, under the acquirer's name and the store's. The second
  row is skipped only when the bank's cupo counts the purchase once (`listedTwiceCandidates`). It also lists each billed
  cuota again at its purchase day; those rows are the plan's.

**Annulled purchases**

- **Annulled card purchases are kept, never deleted** (`ccAnnulledPurchases.ts`). A bank that voids an unbilled purchase
  drops it from its list and posts no credit. The app keeps the purchase on its day and a refund of the same amount on
  the day it was dropped, so spending nets to 0 and the card's past balances stay right. Billing figures never see
  either.
- An annulment holds its flow, so a purchase that is listed or billed again gets back its category, note and arrival
  (`settleRelistedAnnulments`, `planAnnulmentSettlements`). When no single listed row stands for it, the annulment is
  left standing and reported.
- **A dropped purchase the bank lists again under another name or in cuotas is known by its date**
  (`cards/renamedRelistings.ts`): one charge, or one plan's total, of the same amount dated from the last listing that
  showed the purchase to the one that dropped it, first seen after the former. One listed beside the purchase is another
  purchase and the annulment is real. Two that fit are never chosen between (`card-payment-tie:<account>:relisted`). The
  join is undone when the purchase is listed under its own name after all, so a new table that hangs off a card
  purchase's flow is added to `flows/flowFiled.ts` too.
- **A cupo gap annuls only when the difference moved by exactly one unlisted charge** since the bank and the app last
  agreed (`ccAnnulmentCupoGap.ts`). The difference itself is no proof: a card can carry a few stable pesos from cuota
  rounding. A planted receipt charge the bank may still list is never annulled.
- The user can undo only an annulment made by hand.
- Not built: annulling by itself a purchase in cuotas that the bank drops. The user annuls its line, which removes the
  plan.

**Purchases in cuotas**

- **The Santander feed lists a cuota purchase at its full principal, and its type says when cuota 1 bills**
  (`ccCuotaPurchaseKinds.ts`): «CUOTA COMERCIO» at the close after the purchase's cycle, «PRECIO CONTADO» at the cycle's
  own close. BCI bills in its own cycle.
  - The count is stated in the type or read from the stamp tax, which works up to 11 cuotas (`cuotaCountFromStampTax`).
    With a count the import creates the plan, which the user cannot edit or undo, because the bank states it.
  - **Without a count the line is only tagged** (`cuota_purchase_kind`) and asks «¿Cuántas cuotas?». It is debt in full
    from its day, but not part of the facturación's estimate. Every reader of cuota debt adds
    `pendingCuotaPurchaseLines`. A precio contado's first cuota counts twice until the statement brings the plan: known
    and accepted.
  - The hand-entered default (first cuota in the purchase's own cycle) is right for BCI and precio contado; the feed's
    row corrects it (`applyWebPasteInstallmentFirstDueNudges`). A plan with cuotas already on a statement is never
    moved.
- **A one-shot line its cuota plan replaces hands the plan its flow** (`foldLineFlowOntoPlan`). A plan made by hand or
  by the feed keeps its listed line, when one is on file, and that line is the movement: lists show it, the plan is the
  data behind it. A statement's plan keeps none.
  - **The line on a plan's flow is the plan's, by id.** An identical purchase beside it is a separate purchase. Sums
    leave out exactly the plan's own line, through `cards/purchases.ts`; never match plan and line again by day and
    amount.
  - A plan takes one line per rendering of its purchase (`oneShotLinesSupersededAmong`): two identical lines are two
    charges. But a row listed after the plan is on file, which no line of the plan takes, is skipped as the plan's
    purchase, even if it is a genuine twin: the two look the same.
  - A plan has no pieces. By hand, a line with pieces is refused; an import drops them and notifies.
  - One control changes the count or turns the plan back into one charge (`setStatementLineCuotas`).
- **One flow per purchase in cuotas; a plan's key says which** (`planPurchaseKey`): a plan not from a statement answers
  to its id, a statement's plan to its identity. So nothing merges hand-made plans by their facts, and a statement takes
  one over by the payment linked to it (`reconcileManualInstallmentPurchasesForStatements`).
- **A category given to a cuota never spreads to another plan** (`installmentPurchaseSiblingStatementLines`). When
  look-alike lines belong to plans of different totals, only that line is filed and the case is reported.
- **Same-statement twin installment purchases** are told apart only by print order (`twin_index`,
  `groupInstallmentLoanChains`). After changing how plans are built, run `npx tsx scripts/verify-cc-billed-cuotas.ts`
  from `server/`: each closed facturación's printed cuotas must equal its `cuota_a_pagar`, plans cancelled by a nota
  aside. The nightly ledger check asks the same.
- **A 00/N row stores its principal** as the amount and the cuota in the cuota field, in every layout. With the cuota as
  the amount, a hand-entered plan would not match and the purchase would count twice. The import throws when a
  hand-entered plan stays unmatched beside a statement plan with its identity.
- **A plan the bank prepaid** (`ccPlanPrepayments.ts`): the feed's «PREPAGO EN CUOTAS» moves debt from the plan to the
  open bill and is never new debt or spending; the «NOTA DE CREDITO» beside it is the purchase's refund. The prepayment
  must fit exactly one unbilled plan, else the import throws and the document stays staged. The statement prints both
  under those words, not the shop's name, so match them by wording (`planPrepaymentLineMatchesStatementLine`).

## Card accounts come from their statements (`cards/newPlastics.ts`)

- **The links between plastics are read only from the statements sent**, so a canonical `card.statement` send carries
  the whole corpus: from a part of it, a replacement plastic becomes a second card.
- **With the linking statement missing, two printed facts prove two plastics are one card:** the old one's movements
  printed on a statement of the new one, or two purchases in cuotas that go on from one to the next (one alone can be
  split evenly between two cards). Without either they stay two accounts, never joined by a guess, and a `card-account-split` notice asks a person until the older one
  is known to owe nothing (`cardIdleSettled`: a card that only stopped billing is not).
- **A join is irreversible and moves whole accounts, so the import does one only when nothing is in doubt**
  (`cardsWithSeveralAccounts`): not when all that links them is that both billed nothing, nor when an account holds
  another card's plastic. Two accounts that billed at once are never joined, not even by a person.
- **A contract number is no such proof:** the bank has listed a plastic under another card's dormant contract.
- **While two accounts may be one card, or are proved one and not joined, what the older one owes after its last bill is not known**
  (`cards/cardReplacements.ts`, `card_replacements`): every reader of owed or of plans to come answers null, not 0, so no
  total counts it. A new reader asks `cardOwedUnknownOn` or `cardDebtKnownThrough` (`cards/cardDebtKnown.ts`). The import's own question «does it still
  owe?» reads the figures on file (`cardOwesNothingToday`), or a pair would open and close at every run. A person's «two
  cards» is stored there too, and beats any later proof. The owner's two choices are constants there: whether the import
  joins on proof unasked, and whether a proven pair's debt is unknown.
- **A billing month with no statement between two on file is a gap per currency** (`cards/cardStatementGaps.ts`), found
  from the periods the statements print, never the calendar. Only zeros on both sides prove a month had no bill: two equal
  balances do not (one subscription bills the same every month), and the peso «previous balance» is not the last bill.
  - **Inside a gap what the card owes in that currency is unknown.** In the billing currency that is the whole card
    (`cardOwedUnknownOn`; not `openReplacement`, which means «from here on»), in another only its part
    (`cardCurrencyUnknownOn`). It is known again on the first day of the next bill, walked back from that bill's month
    end. A card whose month-end values are written apart from its
    statements keeps them.
  - **A card whose statements stopped while it owed is unknown from its last one on** (`statementsStopped`), once the next
    is too late to be news (`documentLateIsRecent`): until then the late-document notice speaks and the balance walks on.
    A card that owed nothing stays at zero, since no statement is what is expected of it, and a recent bank reading of
    its cupo counts as an answer. Its open month and payments to come go too: ask `cardHasOpenCycle`, not
    `cardStoppedBilling`, before showing them.
  - **Two things end that, and both are read through `cardOwesNothingFrom`**: the one transfer to the card of all it owed
    (`cardPaidInFull.ts`), and a person's «closed on» (`cardClosedByHand.ts`), which any later document of the card beats.
    A checking debit names no card and settles none: another card whose documents are missing could be the one it paid.
    Neither writes an anchor or a stamp: a zero on file would outlive the payment or the mark.
  - **A total without a card's debt is marked wherever it is shown** (`cards/cardDebtGaps.ts`): a new chart or table
    that sums or nets a card sends `card_debt_gaps` or `card_debt`. The debt leaving and returning is a flow, never P/L.
- **Closing the `card-account-split` notice by hand settles nothing**: it states a fact, so it stays listed with its
  question, and the debt stays unknown until an answer or a join.
- **Accounts proved one, or that a person says are one, are joined into the older plastic's** (`joinCardAccounts.ts`),
  and the next import must leave the ledger a full import writes. A new column that names an account moves by itself if
  it has a foreign key; without one it goes in `ACCOUNT_COLUMNS_WITHOUT_KEY`. A condition key that names a
  card account by its id goes in `dropDerived`: the join ends it, and the next check raises what still holds.
- **No account is made for a plastic with no statement in its issuer's primary currency**, one that was refused included.
- **A later plastic is not the account's `card_last4`** (that stays the first one's): resolve a statement's last4 with
  `resolveMasterAccountIdForImportCardLast4`.
- **A Lider receipt prints no plastic**, so `liderMasterAccountId` takes the account billing on the purchase day. With
  none, or two alike, the receipt is stored: a recent one waits for its card line, an old one stops.

## Open-month CC bucket — cut and pending renderings

- **The same charge reaches the open month in two wordings:** a hand paste and the feed's pending rows cut the shop's
  name at exactly 15 characters, the settled row prints it whole, often a day later and with a terminal code. The
  listing planner pairs them before writing (`listingMerchantsMatch`, `ccTruncatedMerchantDedupe.ts`); never add a
  clean-up pass after the write.
- **A hand paste never restates a fuller line:** the next feed would flip it back.
- **The listing's type is part of the pairing** (`listingType`), read from its slot in the raw row, never from the
  shop's name. So an ordinary purchase is not taken for the copy of a cuota purchase of the same amount.
- **Santander's feed can list one charge twice** with the shop's name written two ways, or a pending row and its settled
  one a day apart under the same name. Both stay as lines, on purpose, because a real repeat looks the same; the
  statement settles them.
- **The feed's «CUOT: … OPER: …» rows never import**, whether or not their plan is on file: they re-list a cuota the
  schedule already bills. They are reported, not dropped silently (`isCcCuotaBillingReferenceMerchant`).

## CMR Falabella card, and what differs by issuer (`ccIssuers.ts`)

- **`CC_ISSUERS` is the one list of issuers** and holds the rules a statement does not print: its currencies, cuota
  timing and split, pay-by, next cycle's first day, listing. A new rule that differs by bank goes there.
- **A month closes when each currency it waits for has its statement**, or the bank has closed a later month without it
  (`closedBillingMonthsFromStatements`). A card waits for a secondary currency only once a statement in it was imported.
- **Two different closes of one currency in one calendar month throw** (`assertOneStatementPerFacturacion`), on write
  and on read. Merging them would lose a facturación. Rows with the same close are copies of one statement.
- **A card's month ends come from its statements, plans or not** (`cardHasBillingLedger`); with no statement at all its
  debt reads «unknown», never zero.
- **The CMR card (retired) keeps month-end values nothing recomputes**: they are the only ones with no anchor beside
  them (`cc_owed_anchors`), which is how the ledger knows them. They were written once by a script as the running sum
  of its lines, since its payments settle the same period's purchases, which the billing detail does not model. Do not
  re-derive them.
- Lonestar (dollars) and Euronova (euros) are fictional banks of the demo. They are the test of every rule that must not
  assume pesos: `ccLonestarUsdCard.test.ts`, `ccFrameCardsEndToEnd.test.ts`, `ccWalkFromOpening.test.ts`.

## Refunds inside gastos; additional-card reimbursements

- **Money that comes back for a spending is a negative line in its category, never income.**
  - **A checking credit is a refund only when the user marks it** (`checkingExpenseRefunds.ts`), and its category lives
    on the mark.
  - **A card credit is one by itself** (`markCardRefunds`), unless it is a payment, an abono de divisas, a debt transfer
    or a nota paired with its purchase. Readers ask the line's stored `kind` (`ccPaymentLines.ts`), never the shop's
    name.
- **Only the user says which purchases a refund pays back** (`cardRefundLinks.ts`), a card credit's or a marked
  deposit's: it comes with no reference, so a card credit's single likely candidate is only suggested. A pairing the
  bank's own data decided is not the user's to undo.
  - **A linked part lowers spending where its purchase counts** (its month or its cuotas, its category and group); the
    unlinked rest stays in the refund's month. The category filed on the refund is kept for that rest and for an undo.
  - **Two views of one line** (`refundPlacement.ts`): what adds up SPENDING reads `spendingLines(lines)`; what adds up a
    card, an account or a statement reads the line as received. A new reader must choose, or its months disagree.
  - The overview's cash and net worth follow the money, not the purchase: `refunds_moved` is the difference.
  - A link whose purchase is gone, on another card or filed outside spending («no cuenta») shows as broken on the row,
    counts in the refund's own month, and never fails the expense pipeline. A refund filed outside spending counts no
    link while it is so. Else net worth would move with a link, or spending would lose a part.
  - **Fold one flow into another only through `mergeFlowInto`**, which moves its links; else they are deleted with the
    old flow.
- **An additional cardholder's charges are «Tarjeta adicional»** (`additional_card`), and that person's wires back are
  refunds in the same category, so it nets to what is still owed (`additionalCardReimbursements.ts`), by the day each
  wire came even when it is linked. A charge the user
  moves to another category is the user's own spending.
  - **A feed row that names no holder means «not stated»**: a restated line keeps the card it has, and only a new line
    takes the main card. A row that says «additional» names no plastic: it is stored under the additional card in use, or
    under `UNNAMED_ADDITIONAL_CARD` while none is known, and never fails the listing. The statement line that bills it
    teaches the plastic (`cards/additionalCardPlastics.ts`); one a statement merely prints teaches nothing, since it may
    be the holder's older or newer one.
  - New wires are marked by hand, after each cartola:
    `npx tsx scripts/propose-card-reimbursements.ts --payer-note-token=<token>` from `server/`, then again with
    `--apply`.

## Card-to-card facturado payments

- **A facturado paid with another card is one transfer per part of its payment record**, a charge or a plan
  (`cardToCardPayments.ts`). The transfers follow the record after every card write and at boot; neither is edited by
  hand. Both cards' lines stay as evidence.
- **Every reader of money skips it**: no deposit, no cash, nothing owed or gained. A new reader of `pago_tarjeta`
  transfers must too.
- **It stays one flow when its source changes** (a re-import, a charge that became a plan, a new date), so it keeps its
  place in «Últimos movimientos» and what was filed on it. Rewrite it through the sync, never by delete and insert.
- It is in the paid card's frame currency; a part in any other currency throws.
- **The nightly mirror must not pair a checking debit with a PAGO that one of these explains**
  (`cardToCardPaymentEvidenceClaim`): the same pesos would be counted as cash paid.
