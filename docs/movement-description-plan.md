# Movement descriptions: facts in data, the note is the user's

Status: plan (2026-12-05). Nothing built.

## Goal (user's words, 2026-12-05)

- **Description = linked hard data, detected automatically**: a bank transfer's counterpart, an
  expense's vendor and items, a broker row's operation. It comes from the row's document or from
  records it links to.
- **Note = the user's free text**: added by hand, linked to nothing, never read by code.
- Old rows end in the state the new writers would have produced (kind, description, clean note),
  not just a frozen copy of today's note. Every data change gets a dry run first.

## Today (measured on the 2026-12-02 copy of the live DB)

The note is the source of three things it should only describe:

1. **Evidence kind.** `flow_movements_ai` (spec `flows/flowTriggerSpecs.ts`
   `movementEvidenceKindSql`) and `flow_movements_evidence_au` (text only in `schemaBaseline.ts`)
   set `flow_evidence.source_kind`, `document_key` and `authority` from `note LIKE 'import:…'`.
   A note edit on a cartola row turns it `manual`, drops its listing facts and takes it out of the
   gastos lists.
2. **Description.** For every non-bank row, `stated_description = NEW.note`. A blank note gives a
   row with no name, and the checking statement throws (`expenseShownName.ts` `requireText`).
   This is why Fintual USD shows no movements: movement 11108 (2026-06-30, `savings_earnings`
   0,02 USD) has a NULL note. Of the 10 checking-page accounts only Fintual USD throws today.
3. **Importer identity.** Several importers find their own earlier rows by note text.

| evidence kind | rows | description = note | blank note |
|---|---|---|---|
| cartola | 1435 | 0 | 0 |
| manual | 1162 | 1146 | 16 |
| legacy_import | 263 | 263 | 0 |
| mail_rebuilt / daily_listing / mail_notice / cartola_anchor | 157 | 0 | 0 |
| broker_document | 22 | 22 | 0 |

Bank rows (cartola, daily listing, mail) already carry their listing's text in `stated_*`. The
≈1 430 others are the work.

**Kinds that exist only in the note.** 433 single-leg rows have `flow_kind` NULL (manual 213,
legacy 220): AFP / AFC cotizaciones, «Depto dividendo — cuota N», Buda / excel / DAP rows.
Most «manual» rows were written by an importer (AFP and AFC certificates, mortgage payments,
Fintual and Racional mails, repairs); only their note says so.

**Note readers on runtime paths** (server/src, scripts, ingest, client; tests and demo aside):

| where | reads |
|---|---|
| `checkingCartolaBalances.ts` (4 lookups), `movementWrites.ts` `deleteAccountMovementsByNote`, `checkingStatement.ts` | the ledger anchor by `import:cartola|anchor|` |
| `checkingPartialMovementsImport.ts` | a daily-listing row by `note = <key>` |
| `afcCertImport.ts` | a cotización / true-up by its note key |
| `fintualCertImport.ts` | a certificado row by `import:fintual|cert|movement` |
| `pensionAccountCertificatesApply.ts` | AFP ledger rows by `pensionLedgerNote` |
| `bankTransferNotices.ts` | mail-written rows (`import:<issuer>-mail|<sent at>`) |
| `flowsApi.ts` `withShownNames` | a flows row's name from its note |
| `scripts/propose-card-reimbursements.ts` | `--payer-note-token` |
| `flowsManualExpenses.ts` | `manual:` prefix on `expense_entries.note` (another table) |
| `merchantExpenseNotes.ts`, `ccExpenseDepositMatchNotes.ts` | guess / auto prefixes on expense notes (another table) |

`fintualWalletInterestApply.ts` already dedupes structurally (day + kind + cents); its note is
provenance only.

## Target model

- **`movements.note`**: the user's text. Writers leave it NULL unless a person typed it; no code
  branches on it; editing it changes nothing else.
- **`flow_evidence`** carries what the writer knows, stated explicitly at insert:
  - `source_kind`: what document or process wrote the row;
  - `document_key`: the importer's identity for the row (today in the note): e.g.
    `fintual-wallet:297264`, `afc-cotizacion:2019-05:2019-06-13`, `fintual-cert:<goal>:<day>`,
    `afp-ledger:<afp>:<day>`, `mail:<issuer>:<sent at>`, `cartola-anchor:<account>`;
  - `stated_description`: the text the document printed, when it printed one.
- **`flow_kind` on every row.** A row whose kind is only in its note gets a real kind (e.g. a
  pension contribution, a mortgage cuota).
- **The shown name is built from data, never the note**, in order:
  1. a bank row's printed description (as today, through the vendor catalog);
  2. linked records: the counterpart account of a transfer, the `loan_payments` cuota, the
     `pension_contribution_periods` período and employer, the dividend's ticker;
  3. the `flow_kind` label plus the account (e.g. «Ganancia · Fintual USD»).

  The note is drawn beside the name as the user's line. Step 3 is how the kind names the row,
  not a fallback: the kind is the canonical fact, and a free-text description is optional.

## Phases

**0. Unbreak the page (small; can ship alone).** Name a row with no stated description from
its kind and accounts (step 3 above) instead of throwing. Client: a failed statement query
shows an error, not «Ningún movimiento coincide». Fixes Fintual USD without touching data.

**1. Writers state the facts.** `insertMovement` (`movementWrites.ts`, the one insert choke point,
23 writer files) takes an explicit `evidence: {kind, documentKey, description?}`. The insert
trigger still creates the flow and the evidence row. `insertMovement` then sets that row's kind,
key and description in the same transaction. To decide: whether that update is enough, or
whether the trigger reads the values from somewhere other than the note. Check against the spec
and the boot trigger check (`flowTriggerCheck.ts`). The demo generator and its invariants state
kinds the same way.

**2. Readers move to the data.** Each reader in the table above reads `document_key`,
`source_kind` or a linked table. `withShownNames` uses the name rule. The anchor is found by its
evidence kind. `propose-card-reimbursements.ts` matches the counterparty from the transfer
notice, not note text.

**3. Note edits touch only the note.** A migration re-creates `flow_movements_evidence_au`
without the reclassification or the description copy. Its current text comes from
`schemaBaseline.ts`, and the table's triggers are re-created in order
(`tableTriggerReinstall.ts`). The insert trigger's spec changes to match.
New `source_kind` values (if any: e.g. a pension certificate, a repair) change the CHECK, which
needs a table rebuild with foreign keys off (`FOREIGN_KEYS_OFF_MIGRATIONS`).

**4. Backfill to the final state, dry run first.** A script parses each old note once, which turns
the provenance into data. For every movement it derives:
- `flow_kind` for the 433 rows without one, from the linked table where one exists (cuota,
  pension period), else from the note's known shapes;
- `source_kind` and `document_key` as the new writers would state them;
- `stated_description` from linked data / the printed text;
- the cleaned note: machine prefixes and keys removed, a person's text kept, empty → NULL.

The dry run runs on a fresh copy of the live DB and reports per bucket: the old shown name vs
the new, kind changes, evidence-kind changes, note before / after, keys written. It also lists
any importer that would no longer recognise a row it wrote (re-run each importer in report mode
after the backfill and expect zero new rows). Apply on the home server after a `db:snapshot`.

**Out of scope here:** expense notes (`expense_entries.note`, the card-line note tables) follow
the same principle, but are another table set. A later pass, using this plan's model.

## Review additions (2026-12-05)

- **`flows.description` is a third copy of the note.** The flow insert trigger
  (`movementFlowValues`, `flowTriggerSpecs.ts`) writes `NEW.note` into `flows.description`, as it
  does into `flow_evidence.stated_description` (3 039 flows with a movement, 16 empty on the
  2026-12-02 copy). Phase 1 must decide what `flows.description` is (the linked-data
  description, written by the writer like the evidence's, or dropped) and trace its readers
  (flows tables' names) before phase 2. It has the same blank-note failure as the statement.
- **`document_key` already has a meaning: flow adoption** (`flowAdoption.ts`,
  `flows.retired_document_key`): a bank row that comes back takes over the flow retired under its
  key. Giving AFC, Fintual and AFP rows a key makes them adopt retired flows too. Wanted, but a
  behaviour change: state it, test it, and settle uniqueness (per source kind and account) in the
  dry run.
- **Backfill order.** `flow_movements_evidence_au` fires on any note update: it reclassifies the
  row `manual` and wipes its listing facts. The trigger migration (phase 3) must be applied before,
  or in the same migration as, the note cleanup (phase 4); otherwise cleaning notes turns every
  cartola row into a `manual` one.
- **Cartola identity is the note text** (`movementDocumentKeySql`: `document_key = note` for
  cartola, daily-listing and anchor rows; `checkingPartialMovementsImport.ts` looks rows up by
  `note = ?`). Phase 1 for the bank importers states the key as `document_key` and stops writing
  it into the note in the same change. Existing rows already hold the key in their evidence.
- **Note cleanup rule.** A note is kept (as the user's text) only when it matches no known
  importer shape. The dry run lists those rows for the user to confirm; every matched prefix
  or key is removed (empty → NULL).
- **Dry run also compares shown names on every cash-ledger account page** (old vs new), and runs
  every importer in report mode afterwards, expecting zero new rows.
- **Tests and fixtures:** the demo generator, its invariants and the test fixtures that write
  notes or classify by them state kinds and keys explicitly (`bankNoteFacts.ts`,
  `dailyListingFacts.ts` in `server/src/test/`).

## Related: stamp-tax card lines read as purchases (from the movement-source session, 2026-12-05)

The same principle applies to card lines: the line's kind should come from the type the
document states, not from merchant text.

**Symptom (user-confirmed).** «Últimos movimientos» shows «Lider Express (Plaza Lyon) ·
Supermercado · $3.262 · 2026-12-03». The row is really Santander ·7817's «IMPTO. DECRETO LEY
3475» (stamp tax) on a same-day «cuota comercio» purchase of 1.235.509.

**Cause.**
- The Santander feed gives the tax row the purchase's merchant. The type survives only in
  `raw_line` (feed `Descripcion`).
- `ingest/src/santander/cardFeed.ts` `pairStampTaxes` recognises the row
  (`STAMP_TAX_FEED_TYPE`, `cuotaPurchases.ts`), but only uses it for the purchase's cuota count
  and `stamp_tax_clp`. The row itself passes through as a plain purchase.
- `cards/lineKinds.ts` then takes the kind from the store's merchant, so the row becomes
  `card_purchase`, categorized as Supermercado and named «Lider Express».
- Santander PDFs print the same tax under merchant «IMPTO. DECRETO LEY 3475 …» and store it as
  `financing_charge`, so the feed and the statement disagree on the same charge.
- BCI: «IMPUESTO DL 3475 C. CONTADO» is `card_purchase` from both the listing and the PDF.
  `ccStatementSection3.ts` treats it as section 3 only under SECTION3 layouts, and no merchant
  rule matches it.

**Measured on the 2026-12-02 copy:** DL 3475 lines are `financing_charge` 30 (PDF 27, other 3)
and `card_purchase` 4 (listing 1, PDF 3). The 2026-12-03 rows are newer than that copy; count
them again on the live DB.

**Fix.**
1. **Ingest:** a feed row whose `Descripcion` is the stamp-tax type is sent as a line whose kind
   is `financing_charge`, stated explicitly; the merchant text plays no part. Its wording should
   match the PDF line's, so the statement reconcile pairs feed line and PDF line without a wording
   restate (cards.md «A statement keeps the rows on file»). The cuota count stays derived.
2. **Line rules** (`server/contracts/data/ccStatementLineRules.json`, the Python rules, case
   file `ccStatementLineSectionCases.json`): «IMPUESTO DL 3475 …» is a financing charge in every
   layout.
3. **Display:** `financing_charge` lines are already financing cost (`markFinancingCostLines`).
   Check that they take no merchant category or vendor name. If needed, add an i18n label
   «Impuesto de timbres (DL 3475)» with the purchase's merchant as secondary text.
4. **Repair** the existing `card_purchase` DL 3475 rows through the card-line write paths
   (re-import, or a migration hook), never a raw UPDATE. Then check that the cupo check still
   reads bank = app on ·7817 and ·1015.
5. **Tests:** a feed stamp-tax row carrying the purchase's merchant becomes `financing_charge`,
   with the cuota count still derived; a rule case for «IMPUESTO DL 3475 C. CONTADO».

**The purchase is a card payment, and it is already detected (answered 2026-12-05).** The
1.235.509 «CUOTA COMERCIO EXPRESS PLAZA LYON» is Santander ·7817 paying the Lider ·1015
facturado of 2026-11 (1.235.509) at a Lider Express till, in 3 cuotas. Live DB: plan 180
(`source = manual`, created 2026-12-04) → financing link 15 (account 42, billing month 2026-11,
created by the matcher 2026-12-04 02:33) → card-to-card transfer 13171 (32 → 42, `pago_tarjeta`).
«Últimos movimientos» shows it as a `card_payment` row. Only the stamp-tax line is wrong.
**Further fix:** the stamp tax is the financing cost of that payment, so a financing-charge line
paired with a `finances_facturado` plan is named for the payment it finances (e.g. «Impuesto de
timbres · Pago Lider ·1015»), never for the store.

## Open questions

- New `source_kind` values, or fold certificates and repairs into existing ones? (Each new value
  is a `flow_evidence` rebuild.)
- `document_key` uniqueness: is a unique index per (source_kind, document_key) safe on the live
  data? (The dry run can answer it.)
- Hand-entered rows: the form keeps a single «note» field; the name comes from kind + counterpart
  (user decision 2026-12-05).
