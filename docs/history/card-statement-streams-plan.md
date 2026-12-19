# One statement model per card currency («streams»)

Status: built, 2026-12-01 (S0–S6; «As built» below). Follows `docs/history/card-billing-frame-plan.md`.
The rules as they stand are in `.claude/rules/cards.md`; the sections before «As built» are the plan
as written.

## Decisions (the owner's, 2026-11-30)

1. **One statement model for every currency.** A statement's billed total, cuota lines, plans,
   header payment and reconcile follow the rules the primary statement has today, whatever its
   currency. A statement with no cuotas has zero. Parallel logic is replaced, not kept beside it.
2. **A card's secondary side is the same model.** It can carry cuota plans in its own currency (a
   plan's currency is its statement's, no longer forced to the card's frame), with its own cuota a
   pagar and deuda en cuotas.
3. **A card's currency list creates one facturación stream per currency**, all built the same way.
   The card's totals stay in its primary currency (the frame), the other streams converted in by
   the rules already decided (statement frame: stored mid on pay-by − 1; what a facturación cost:
   the paid rate when the paying money left in the frame currency; values: per sub-balance at the
   date's rate).
4. **One open bucket per card currency and billing month.** A dollar line of the open cycle lives
   in the card's dollar bucket and is settled by the dollar statement. Existing lines move by
   migration, keeping ids, flows, categories and arrival stamps.
5. **The code says «currency».** Identifiers, DTO keys and comments stop saying peso / dollar /
   usd / clp / international / foreign where they mean «this statement's currency» or «another
   stream of the card». What is native to a source keeps its name and says why (the Santander
   feed, JSON and receipts have a peso and a dollar side; the parsed corpus's clp/ and usd/
   folders; the peso value cache in `valuations`).
6. Checks are exact already (`c0a84c19` and its fixes): no reconcile bands, plans settle at their
   last cuota, a cuota fits its plan by the issuer's split or the plan's own printed cuotas.

Hard constraint: the real cards (Santander, BCI, CMR: pesos primary, dollars secondary) must not
have a figure move, and every real import keeps working: the nightly feed, listings, statement
PDFs and JSON, the periodic full re-import of the parsed corpus.

## Facts that shape the work

- `facturadoFromStatement` (`server/src/ccBillingBalances.ts`) has two branches. The frame branch's
  line sums read every statement of that date (`billedOneShotLines`, `linesOfClose` in
  `cards/purchases.ts`), so a frame statement with no printed total also counts its
  other-currency twin's lines, converted.
- A close's twin statements and the open buckets of a month share `statement_date`;
  `facturacionMonthByStatementDate` relies on it.
- `cc_statements` is `UNIQUE(account_id, card_group, source_pdf, statement_date)`. A second bucket
  of a month needs its own `source_pdf`; today `listingStatements` (`ccWebPasteParse.ts`) writes
  `import:web-paste|open|<month>` in the card's primary currency.
- Every listing source (paste, feed, planted payments, Lider boletas, lender receipts, the manual
  payment task) goes `cards/lineWrites.ts` → `listingStatements`. Buckets are also created in
  `ccOpenWebPasteRepair.ts` and the repair moves of `cards/statementLinePlanLoad.ts`.
- Moving a line between buckets changes no identity: dedupe keys and expense keys hold no
  statement, stored kinds do not depend on the statement's currency, and every child row
  references the line id.
- The two reconcile families describe different documents. The national parser stores
  `deuda_total` = DEUDA TOTAL (installment debt included), `saldo_anterior` = SALDO ADEUDADO FINAL,
  `abono` = MONTO PAGADO, so «saldo + abono + compras = deuda» does not hold for a national
  statement by construction. The rule set is chosen by the document's layout family, never by
  currency and never by which header fields are present.
- **Layout and currency do not coincide on the real data:** 14 dollar statements of kind
  `statement_other` carry the `compact` layout (checked on the home copy, 2026-11-30). Choosing
  the family by layout moves them to the national rules; the replay decides whether that holds.
- The import fingerprint hashes the two-slot shape (`cards/statementStorage.ts`); changing its
  input re-fingerprints every stored statement. `ccStatementLineRules.json` is part of the parser
  version; editing it re-reads every PDF. Both are frozen in this work.
- The parity harness's `--renames` is a flat key rename; it cannot express
  `facturado_foreign[]` → `streams[]`.

## Design

**A. Streams.** The unit is (card, currency). `cardStreams(accountId)` in
`cards/cardCurrencies.ts`: the issuer's primary, its secondaries, then any other currency a
statement of the card is in; frame first. Per-stream builders: `streamStatementFacturado(stream,
statement)` (printed total, whatever its sign; else, when the statement has billing lines of its
own, those lines less settlement credits plus its own billed cuotas, whatever the sign of their
sum; else that stream's plan ledger month; else null), the statement slots, the open-month sums,
the provisional close, the facturaciones and billing-detail builders, `ccCupoFrame`, the plan
ledger months, cuota retirement, `ccOwedByCurrency`, the glance, upcoming payments. Each stream
accumulates pairs `{native, frame}`; the card's frame figure is the sum of per-entry frame values
(never «native total × one rate»: payments are valued at the rate of the facturación they paid),
and the native sums are the per-currency balances. With that the statement-frame split
(`ccStatementOwedByCurrencyByMonth`, `splitStatementFrameByCurrency`, `SPLIT_RATES`,
`DebtFrameRates`) is deleted, after both are shown equal for every card and month.

**B. Served shape.** A facturación row keeps `facturado_total`, `cuota_a_pagar` and
`deuda_en_cuotas` as frame totals and replaces `facturado` + `facturado_foreign[]` by
`streams[]`, frame first: `{currency, facturado, cuota_a_pagar, deuda_en_cuotas, billing_amount,
rate, rate_source}`. Historial bars: `facturado_rest`, `facturado_cuotas` (every stream's cuotas
in the frame), `other_streams_total` / `other_streams[]`. The glance's sides gain segments
wherever a side has cuotas or purchases. The cuota schedule keeps frame totals and adds
`by_currency`; active purchases gain `currency`. `CcOwedByCurrency` becomes
`{frame_currency, streams}`; stored cupo verdicts get a JSON migration. Lanes, upcoming payments
and Liabilities are per currency already. The harness gains `--reshape=<module>`.

**C. Plans in any card currency.** Writers require a currency the issuer declares, equal to the
statement currency of the plan's cuota lines. Readers group plans by currency: cupo en cuotas and
the schedule per stream (frame figure at the stored mid on that facturación's pay-by − 1; today's
mid for open and projected months), the plan-debt walk and «deuda en cuotas» as a sub-balance per
currency at each date's rate, plan interest in the plan's currency on its purchase date, expense
lines through `cards/planLineMoney.ts`, glance segments on the plan's side, the bank cupo's
remainder per currency, retirement against that currency's payments. Financing links and
card-to-card payments stay within the paid card's frame. `installment-h:` keys are unchanged; two
plans of one card in different currencies producing one key throw. A cuota line on the Santander
international JSON throws (the bank prints none).

**D. One bucket per currency.** Document `import:web-paste|open|<YYYY-MM>|<currency>` for every
currency, built and parsed only in `cards/openWebPasteSource.ts`. Buckets of a month share the
config `statement_date`. `listingStatements` keys buckets by month and line currency; the repair
and feed moves target the line's currency bucket; `planBucketSettlement` settles only buckets of
the statement's currency (the «settle per currency as each twin arrives» logic goes). A line's
currency is its statement's, asserted at write. Migration (marker SQL + hook, a row move, no
rebuild): rename every open bucket's document, find or create the sibling bucket for each line
whose currency differs from its statement's, move the line by `statement_id`, throw if any mixed
line is left.

**E. One reconcile.** `statementLayoutFamily(layout)`: `international_usd` → international,
`compact` / `wide` → national. One `sumParsedSections(rows, currency, family)`: one dedupe, cuota
lines counted the same everywhere (a billed cuota is a charge; 00/N, TCOM and periodic summaries
are not), sums rounded to the coin. Identities per family, as today's per currency.
`CcReconcileRow` carries `amount`, `cuota_amount`, `currency`. The Python parse check follows the
same rule.

**F. Header payments.** One reader `headerPaymentEvents(accountId, currency)` over
`cc_statements.monto_pagado_anterior` and `cc_header_payment_legs`, replacing the frame-only
queries.

**G. Names.** Neutral: the line-amount SQL helpers, the two-slot row, the pipeline fields
(`amount_clp`, `amount_usd`, `amount_usd_at_expense`), `facturado_foreign` and the `foreign*`
readers, the `…Clp` identifiers. Kept and annotated: the bank-account pipelines, the Santander
feed / JSON / receipts, the parsed corpus's folders, the fingerprint's slot shape (renamed as a
stored hash format, byte-identical), the line-rules file's keys, the peso `valuations` cache, and
the stored layout value `international_usd` (a document-layout fact, read only through
`statementLayoutFamily`).

## Sub-waves

| Wave | Scope | Migration | Proof | Order |
|---|---|---|---|---|
| S0 | Gates: harness `--reshape`; `scripts/replay-cc-statement-reconcile.ts`; `scripts/report-cc-stream-census.ts` (line × statement currency by kind; layout × currency; frame statements with no printed total co-dated with a twin that has lines; non-frame header payments; an open month whose side nets a credit) | — | Baselines and the census | First |
| S1 | Buckets per currency | marker + hook | Dump of every moved line (id, statement, flow, keys, kind, facturación month, arrival, overrides); captures identical; FK and integrity checks | After S0 |
| S1R | One reconcile, server and Python | — | Replay: no verdict changes | Parallel with S1 |
| S2 | Stream core, header payments; the split deleted | — | Native = split for every month; anchors, month metrics and valuations identical; captures identical | After S1; one owner |
| S3a | Served shape, client | verdict JSON | reshape(old) = new | After S2 |
| S3b | Plans in any card currency | — | Captures identical; billed-cuotas identity unchanged; a peso card with dollar cuotas and a dollar card with euro cuotas end to end | After S2 |
| S4 | Names | — | Renames map to identical captures; a dry corpus re-import rewrites 0 statements | Last code wave |
| S5 | Demo: cuota purchases on the dollar card and a euro card | — | Regenerated demo, invariants, frozen-day sweep | After S3b |
| S6 | Documents | — | — | Last |

## Risks

1. Fingerprint and line-rules churn would rewrite or re-read the whole corpus: both frozen; a dry
   re-import must rewrite nothing.
2. A frame statement with no printed total counts its twin's lines today; under one model it
   counts its own. Where the census finds one, a figure moves (a double count today).
3. The open-month clamp is one clamp on the frame sum of every currency; per stream it changes an
   open cycle whose other side nets a credit.
4. The bucket migration touches live listing data: rehearsed on a copy; the owner runs a corpus
   re-import on the main checkout before deploying.
5. The group ledger and historial merges read the old row shape in about twenty places; the
   reshape transform covers each.

## Open questions (answered)

1. Where the census finds frame statements with no printed total that count their twin's lines,
   may those months move to the one-model value? Yes: the census found one such facturación on the
   home copy; under one model it bills its own lines only and its month moved (the twin's line was
   counted twice before).
2. An open cycle whose other-currency side nets a credit: does that stream read zero (the primary
   rule, per stream) or negative (like a closed statement in credit)? Both — the displayed
   facturado reads zero per stream, every balance (anchors, the open roll, a provisional close's
   balance, what «Upcoming» reckons the open row owes from) the net.

## As built

| Wave | Commit | What deviated from the plan |
|---|---|---|
| S0 | `53d81618` Card stream gates: reconcile replay, stream census, reshape for the parity diff | — |
| S1R | `fd0498da` One statement reconcile: the rules follow the document's layout, cuota lines count the same in every currency | The 14 dollar `statement_other` statements with the `compact` layout reconcile by the national rules; the replay showed no verdict change (they are not gate-enforced). |
| S1 | `700b9d10` Card streams S1: one open bucket per card currency and billing month; review fixes `9a5b96c6` | Migration 400 (buckets per currency, lines moved by `statement_id`) and 401 (a moved line's evidence states its money). A bucket whose statement is not coming is settled by the bucket rule (`cards/bucketsNotComing.ts`), not in the plan. |
| S2 | `8bd9a11b` Card streams S2: every card currency is built by one statement model; the per-currency split is gone; review fixes `360767c2` | A credit is billed as printed or as its lines sum; the open-month clamp only shapes the display (question 2); a stale bucket is read once, in the open month. |
| S3b | `87e8ee1a` Card streams S3b: a cuota plan is in its statement's currency, any currency the card bills in; review fixes `002e8dc5` | Landed before S3a. One rate per facturación row and stream; converted parts add exactly (apportioned); the plan tail ends at zero. |
| S3a | `c84d9edb` Card streams S3a: a facturación row serves one object per card currency; API version 2; review fixes `ca127015`, `57417ffe` | Migration 402 rewrote the stored cupo verdicts to `streams`. A group's ledger rows and historial bars are built in the display unit from each member's streams (a stream natively in the unit at its own figures), so a group row is the sum of its streams in the unit and a bar adds up to its row. |
| S4 | `7be28c98` stream readers say stream, frame and currency; `26453c35` card code reads a line's `amount` and `currency`; review fixes `79661acc` | Became a rename plus a refactor of card code onto a line's `amount` + `currency`; the two-slot view (`legacyAmountSlots`) stays only where a stored format or a source needs it. A line's re-import identity carries its amount in every currency; one fingerprint path for stored rows. Left as a follow-up: the expense pipeline's `amount_usd_at_expense`, `installment_total_clp` and `clp_rate_source`, to become a neutral `values` map by unit (as `lineMoney.ts` serves on the wire) and an `installment_total` `Money`. |
| S5 | `de47d2e6` Demo: cuota plans on the dollar card and a euro card paid from the US checking | The demo's US chapter has three cards with cuotas (peso, `lonestar`, `euronova`). Its review moved the walk rule: a non-peso card's owed walk starts from zero on its opening eve (its first line or plan), so a plan is debt from its purchase day before the card's first anchor; peso-frame cards keep the billing balance there (the walk from zero moves the home copy's cards on those days). The `installments` issuer flag went (every issuer sells cuotas); a hand conversion takes the issuer's first-cuota timing when every kind shares it; import-sync coverage columns follow the statements' currencies. |
| S6 | (this documentation) | — |

## Before deploying

- On the home server, the owner runs `npm run audit:cc-parse -w nw-tracker-ingest`, then
  `npm run audit:cc-parse -w nw-tracker-ingest -- --adopt`: the reconcile changed (S1R), so the parser
  version changed.
- On the main checkout, a corpus re-import check (`npm run import:cc-parsed -w nw-tracker-server --
  --dry-run`): it must rewrite no statement.
- The demo needs regenerating at its next release (`npm run release:demo`); no new market asset
  is needed.
