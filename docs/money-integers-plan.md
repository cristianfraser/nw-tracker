# Money as integers (minor units) — assessment and plan (2026-12-15)

Status: **phase 0 tool, phase 1 and step 1 of phases 2–4 (migrations 434–439: cards, the movements family, loans, payroll and dividends) built and rehearsed on a copy of real data (§6); step 2 done for every group (boundary swap; card ledger arithmetic in coins); step 3 (migration 440, the legacy columns dropped) and phase 5 built; `main` merged in (migrations renumbered 434–440) and the final real-data rehearsal passed (2026-12-16, §6); 441 guards `currencies.minor_digits`; the single merge to `main` is what is left; decisions in §9.** Read-only survey of the code at `c47d7ebef`; the live database
was not opened, so every «how many rows» question is a phase-0 audit below, not a finding.

The idea under review: store financial amounts as integers instead of doubles, do the server's
arithmetic on integers, and divide only when sending to the client (×100 for dollars and euros, ×1
for pesos, ×10 000 for the UF where it needs four decimals).

**Decision (2026-12-15): integer columns are the end state (option A), reached directly, table by
table.** Every column that holds an amount of money in its own currency becomes `<col>_minor INTEGER`,
in the smallest coin of its currency (`currencies.minor_digits`: pesos ×1, cents ×100, UF ×10 000),
and the database refuses anything else. Only amounts of money: prices, rates, quantities and converted
figures stay decimals (§2). What keeps each move small: each table moves with a temporary
**generated legacy column** under the old name (`amount` = `amount_minor` ÷ its scale, the
migration-319→324 precedent), so its readers keep working and read byte-identical numbers while the
writers switch; readers then move to integer arithmetic and the legacy column is dropped. The money
type (§4.1), from the cheaper option B described below, is the one piece of B the path needs; B's write guards and trigger guards are
not needed, since the column itself refuses a non-coin amount.

For the record, the assessment that led here: integers remove the coin rounding on amounts in their
own currency (roughly a third to a half of today's rounding code, §3) and nothing on converted
figures; a cheaper option (B, integer arithmetic over `REAL` columns checked at the write seams) gets
most of that, but only the database refuses bad data from every writer (scripts, migrations, a hand
edit), which decided it.

---

## 1. What is stored today

### Money columns (all `REAL` unless noted)

| Table | Columns | Currency from |
|---|---|---|
| `movements` | `amount`, `counter_amount` | `currency`, `counter_currency` |
| `valuations` | `value` (any currency; card rows are a peso value cache) | `currency` |
| `cc_statement_lines` | `amount`, `cuota_amount`, `amount_orig` | `currency`, `orig_currency` |
| `cc_installment_purchases` / `_payments` / `cc_plan_prepayments` | `total_amount` / `amount` / `amount` | `currency` |
| `cc_feed_installment_plans` | `stamp_tax` | `stamp_tax_currency` |
| `cc_owed_anchors`, `cc_billing_month_metrics`, `credit_card_cupos`, `cc_feed_billing_close_amounts` | `amount` | `currency` |
| `cc_traspaso_deuda_links` | `from_amount`, `to_amount` | `from_currency`, `to_currency` |
| `cc_manual_payments`, `cc_planted_payment_lines`, `cc_header_payment_legs`, `cc_annulled_purchases` | `amount` | `currency` |
| `cc_statements` | `monto_facturado`, `monto_pagado_anterior`, `saldo_anterior`, … | `currency` |
| `loan_payments` | `balance_after`, `min_payment`, `max_payment` (loan currency, UF); `principal`, `extra_principal`, `interest`, `insurance_*`, `prepayment_charge` (payment currency, pesos) | `loan_currency`, `payment_currency` |
| `movement_mirror_merges` | `out_amount`, `in_amount` | `out_currency`, `in_currency` |
| `movement_dividend_details` | `gross_amount`, `withholding_amount`, `per_share_amount` | `currency` |
| `payroll_work_earnings` | `liquido` REAL; **`base_salary_clp` … `total_descuentos_clp` already `INTEGER`** | `liquido_currency` |
| `payslip_lines`, `f22_settlements`, `us_f1040_settlements`, `pending_arrivals`, synthetic-transfer tables, `expense_entries`, `flow_parts`, `flows` | `amount` / `amount_clp` | various |
| `transfer_notice_movements` | **`amount INTEGER`** (pesos) | — |

Column types confirmed in the baseline for every row above (`cc_owed_anchors`, `cc_feed_billing_close_amounts`,
`cc_header_payment_legs`, `cc_annulled_purchases`, `expense_entries`, `flow_parts`, `flows` included: all
`amount REAL`). About 40 `amount`-like `REAL` columns (`grep 'amount REAL'` in `server/src/schemaBaseline.ts` finds
28 plain `amount REAL` alone). Pesos stored as `REAL` are exact (a double holds every integer below
2^53 ≈ 9·10^15), so the problem is never the pesos column: it is cents, and what is computed from it.

### Quantities, prices and rates (all `REAL`)

- Quantities: `movements.units_delta` / `counter_units_delta` (shares, fund cuotas, coins; **`REAL`**,
  not decimal text),
  `valuations.units_snapshot`, `crypto_trade_details.units` / `fee_amount` (fee in btc/eth: a
  coin quantity, not a `currencies` row), `movement_dividend_details.position_qty`.
- Prices and rates: `fx_daily.clp_per_usd`, `fx_daily_bid_ask`, `fx_rates.mid`, `uf_daily.clp_per_uf`,
  `eur_daily.clp_per_eur`, `fund_unit_daily.unit_value`, `equity_daily.close`, `live_market_quotes`,
  `crypto_trade_details.price`.

### The currency's scale already exists

`currencies.minor_digits` (CLP 0, USD 2, EUR 2, UF 4; `CHECK BETWEEN 0 AND 4`) and
`display_digits` (UF 2; else null = `minor_digits`), migration 364. Server: `currencyMinorDigits`,
`roundToCurrency`, `sumInCurrency`, `currencySmallestCoin` (`server/src/displayUnits.ts:93–124`);
client: `formatMoney(m, { precision: "full" | digits })` reads the same rows from `GET /api/currencies`.

### Integer islands that already exist

Minor units are already the identity of money in keys and matching, each written separately:

- `server/src/matching/money.ts:9` `sameCoin` (via `roundToCurrency`).
- `server/src/ccAnnulmentWriters.ts:47` `coin(amount, currency)` = `Math.round(amount × 10^digits)`.
- `server/contracts/src/formats/numbers.ts:71` `toCents`, `:81` `hasAtMostCents` (ingest `centsSchema`,
  `formats/schemas.ts:15`).
- `server/src/expenseKeys.ts:101` plan totals in minor units; `cards/planScale.ts`;
  `flows/cartolaRowKey.ts` (a cartola row's signed amount in minor units); `flows/cardLineAdoption.ts:86`
  (`<currency>:<minor units>`); `ccPaymentMirrorEvidence.ts:49`; `foreignCashLotWalk.ts:40,225`
  (FIFO slices in minor units).
- `server/src/coinApportionment.ts:20` `inCoins` (largest-remainder apportionment in coins).

That is the strongest argument for a money type: the concept is in the code six or seven times under
different names.

## 2. Kinds of numbers — which should be integers

| Kind | Examples | Integer? | Why |
|---|---|---|---|
| **Amount of money in its currency** | a movement, a card line, a cuota, a cupo, a loan payment part, a payslip line, a valuation in its currency | **Yes**: minor units, scale = `minor_digits` | Banks state them to the coin; every sum, difference and equality of them is exact in integers |
| **Quantity of an instrument** | shares (8 decimals), fund cuotas (4 at Fintual, more elsewhere), BTC (8), ETH (up to 18) | **Not now** | Scale is per instrument, not per currency; ETH at 18 decimals overflows 2^53 as an integer. Needs a per-instrument scale or decimal text — a separate question |
| **Price or rate** | USD/CLP, the UF's peso value, a valor cuota, a close, EUR/USD | **No** | Not money: a ratio. Published precision varies by source; it is only ever multiplied, and the product is rounded once |
| **Converted figure** | a dollar line in pesos, a card's foreign stream in its frame, any value in the display unit | **No** (rounded once to the target coin when served) | `amount × rate` is not an integer; it becomes money only after one rounding |
| **Derived ratio** | %, IRR, P/L %, coverage, shares of a total | **No** | Inherently non-integer |

**One scale per currency, not per use case.** `minor_digits` is the scale; «show the UF with 2» is
already `display_digits`. Anything that seems to need more digits than its currency's coin is a
price or rate, not money.

### The UF, directly

The UF is two different things in this app:

1. **A money amount denominated in UF** — the mortgage balance, minimum/maximum payment, a plan in UF,
   an Isapre plan in UF, `valuations` appraisal rows. These are money: integer ten-thousandths of a
   UF (`minor_digits` 4), so UF 1.234,5678 is stored as `12345678`. Display still prints 2 decimals.
2. **The UF as a rate** — `uf_daily.clp_per_uf`, the pesos one UF is worth on a day. A rate: stays a
   decimal. (It happens to be published to 2 decimals, so it could be integer centipesos per UF, but
   nothing gains: it is only ever multiplied.)

The depto ledger's «pago in UF to 5 decimals» (`server/src/deptoLedgerFromMovements.ts:12, :80`) is a
**derived** figure (pesos ÷ UF día), not stored money; it stays a computed decimal at 5 digits (§9,
decision 4).

## 3. Where floating point bites today

Evidence that the cost is real (each a comment or a fix in the code):

- `server/src/displayUnits.ts:111` — «1643,28 + 37,1 is 1680,3799999999999», hence `sumInCurrency`
  rounding at every step; `:102` — «120,44 − 120,34 − 0,1» rounds to −0, hence `+ 0`.
- `client/src/format.ts:590` — «19,99 × 100 is 1998,9999999999998», which refused a typed 19,99; fixed
  by reading decimal digits (`amountFitsCoin`).
- `server/src/taxFacts/fundHoldings.ts:55` — a full redemption of cuotas left ≈ 1e-12 units, which made
  Form 8621 see a fund as held (`EMPTY_POSITION_UNITS = 1e-6`). A **quantity** bug: integers for money
  would not fix it.
- `server/contracts/src/formats/numbers.ts:77` — `hasAtMostCents` needs a relative epsilon to tell a
  third decimal from float noise.
- `server/src/coinApportionment.ts:20` — `inCoins` snaps «within 1e-7 of a whole coin».
- `server/src/ccGlance.ts:342`, `creditCardChartSeries.ts:67`, `ccNotaDeCreditoPairing.ts:47`,
  `dashboardNavCardMetrics.ts:580`, `racionalMovementsImport.ts:273` — each says a cent sum carries
  float noise.
- Commits: `adda2a54e` «Card amounts with cents: sums round to the coin at each step…» (35 files, +788),
  `706b37cda` (glance segment sums), `6c9498a5b` (nota pairing keys on the rounded amount),
  `c0a84c197` «checked to the coin: no reconcile bands» (30 files). These came with the any-currency
  work: once cards bill dollars and euros as their own streams, cent arithmetic is everywhere.

Volume (non-test files under `server/src`, `server/contracts/src`, `client/src`, `ingest/src`):
`roundToCurrency(` 273, `sumInCurrency(` 18, `sameCoin(` 25, `currencySmallestCoin(` 14,
`Math.round(` 729, `toFixed(` 106; 46 `Math.abs(a − b) < ε` compares in `server/src` (ε from 1e-12 to
0,5).

**Classification of a sample** (every ninth `roundToCurrency` call in `server/src`, 30 sites, each read
from its one line, so the split is approximate):

- **Native amounts — integers would remove the rounding (≈ 14):** `ccPaymentMirrorEvidence.ts:120`,
  `ccBillingViews.ts:872` (native part), `creditCardChartSeries.ts:68`,
  `ccStatementImportReconcile.ts:226`, `ccAnnulmentCupoGap.ts:189`, `ccBillingBalances.ts:623`,
  `cardToCardPayments.ts:190`, `ccInstallmentInterest.ts:122`, `ccGroupLanes.ts:129`,
  `ccOwedWalk.ts:458`, `ccInstallmentLedgerDb.ts:946`, `ccInstallmentDebtDaily.ts:147`,
  `checkingStatement.ts:479`, `cards/purchases.ts:409`.
- **Converted or display-unit values, or a tolerance — integers change nothing (≈ 13):** `ccBillingViews.ts:196`
  (`amount × rate`), `:626`, `:1124`, `:1535` (frame figures with converted streams),
  `flowsExpenses.ts:704`, `creditCardGroupLedger.ts:722`, `ccInstallmentDebtDaily.ts:595`,
  `liabilitiesGlance.ts:182`, `projections.ts:531`, `flowsExpensesSpent.ts:497`, `flowsOverview.ts:730`,
  `calendar/calendarPayload.ts:184`, `ccInstallmentLedgerDb.ts:1252`, `matching/installmentAmount.ts:23`
  (a 2 % band, stays).
- **Ambiguous (a card frame figure, native only while the card bills one stream):**
  `dashboardCcUpcomingPayments.ts:180`, `ccCreditCardValuations.ts:159`.

The tolerance compares split the same way: native amount matches (`paymentProcessorReceipts.ts:362`,
`fintualEmailImport.ts:152`, `payrollWorkEarningsLinking.ts:201`, `merchantExpenseNotes.ts:173`,
`payrollBreakdown.ts:192`, `flowsDeposits.ts:118`) would become integer equality; price/series
compares (`fundUnitDaily.ts:221`, `spAfpFundUnits.ts:128`, `globalSyncAll.ts:829,916`,
`equitySplits.ts:150`, `afpUnoOfficialSync.ts:120`) and ratio guards (`perfKernel.ts:47`,
`referenceCoverage.ts:79`, `timeseriesTailClip.ts:66`) stay.

So integers would retire roughly a third to a half of the coin rounding — the card-ledger half, which is where the
recent bugs were. The rest (conversions) needs one rounding when a converted figure becomes a
served figure, whatever the storage type.

## 4. Design

### 4.1 A money type in the contracts

`server/contracts/src/formats/money.ts` (shared by server, ingest and client; pure on the digits). Built in
phase 1: `isWholeCoin`, `roundToMinor`, `toMinor`, `fromMinor`, and on the server the wrappers by code
`roundToMinorIn` / `fromMinorIn` (`displayUnits.ts`). The rest of the sketch below is added with its
first caller (step 2 of a table), so nothing unused ships:

```ts
/** An amount in its currency's smallest coin (pesos, cents, ten-thousandths of a UF). */
export type Minor = number & { readonly __minor: unique symbol };
export interface MinorMoney { minor: Minor; currency: string }

toMinor(value: number, digits: number): Minor     // throws unless value is a whole coin (decimal-digit check, as amountFitsCoin)
roundToMinor(value: number, digits: number): Minor // the one rounding of a computed figure (Math.round, half up, as today)
fromMinor(m: Minor, digits: number): number       // the only division
addMinor / sumMinor / negMinor / sameMinor / compareMinor // on MinorMoney: throw on a currency mismatch
convertMinor(m, fromDigits, rate, toDigits): Minor // amount × rate, rounded once into the target coin
apportionMinor(total, weights): Minor[]           // largest remainder (today's coinApportionment)
```

- A plain `number`, branded — **no BigInt**. Money in minor units stays far below 2^53 (9·10^15 cents
  is 90 trillion dollars; 9·10^15 ten-thousandths of a UF is 900 billion UF). BigInt would not cross
  `better-sqlite3` (returns numbers unless `safeIntegers`), JSON or the client without conversions
  everywhere. `toMinor` asserts `Number.isSafeInteger`.
- Arithmetic takes `MinorMoney` (amount + currency) and throws when the currencies differ, so USD
  cents never add to UF ten-thousandths; a bare `Minor` is only for code that already holds one currency.
- The digits come from the `currencies` row (`currencyMinorDigits`); the type never hardcodes 100.
- Replaces, not adds: `sumInCurrency`, `sameCoin`, `coin()`, `toCents`, `hasAtMostCents`/`centsSchema`
  (→ `toMinor` against the currency), `inCoins`, `planKeyTotal`, the cartola key's minor units and the
  FIFO slices' units become one definition (the consolidation rule).
- `roundToCurrency` stays for converted figures (or becomes `fromMinor(roundToMinor(…))`).

### 4.2 Where the division happens

The server computes display shapes (GUIDELINES); the client only picks and formats. So **the wire
format stays decimal**: payload builders produce `Minor` internally and call `fromMinor` when they
build the DTO. No `API_VERSION` bump, no client change, `Money { value, currency }` unchanged. A
wire in minor units would only move the division into `formatMoney` and touch every client figure for
no gain.

### 4.3 SQL

- `SUM(amount)` over a currency's rows: exact on integer storage; on `REAL` storage exact for pesos
  and, for cents, exact enough to round once (`ROUND(SUM(amount) × 100)` read as `Minor`). Seven
  `SUM(…amount…)` sites today (`ccOwedWalk.ts:368`, `flows/loanPaymentParts.ts:147,152`,
  `fintualGoalUnits.ts:11,15` (units), `demoData/invariants.ts`).
- SQL that reads amounts by value and would change with the scale: `MOVEMENT_CLP_LEG_SQL` /
  `MOVEMENT_USD_LEG_SQL` (`movementAmounts.ts:82–87`), the flow triggers (`flows/flowTriggerSpecs.ts`:
  sign tests, `abs(amount)` copied into evidence), `cc_line_kind_native` (`cardLineKindFunction.ts`),
  the mark-input triggers (`markInputTriggers.ts`), every `CHECK (amount > 0)`. Sign tests survive a
  scale change; anything that copies or compares a value does not.
- SQLite affinity trap: an `INTEGER` column happily stores `1.5` as `REAL` unless the table is `STRICT`
  or carries `CHECK (typeof(amount_minor) = 'integer')`. Any integer column needs one of the two.

### 4.4 Ingest and Python

Ingest payloads carry decimal numbers validated by `centsSchema` / `currencyAmountSchema`
(`formats/schemas.ts:15,28`). The Python parsers already parse with `Decimal`
(`ingest/python/statement_values.py`) and emit floats. Keep the envelope decimal; the server converts
at receipt with `toMinor`, which throws on a non-coin amount (today a `hasAtMostCents` refusal). The
envelope stays decimal (§9, decision 6).

### 4.5 The mixed-scale hazard

During any gradual move, `amount` meaning cents in one table and units in another is a silent ×100
bug — a risk the value+currency refactor never had, since it added new columns. Rules:

- An integer column is named for it (`amount_minor`, `total_minor`, …); `amount` never changes meaning.
- Readers type it as `Minor` (`check:sql-rows` row shapes name the column); `check:conventions` gets a
  rule: no arithmetic between a `Minor` and a plain number outside `money.ts`.

## 5. The path to integer columns

### 5.1 One table's move, in three steps

**Step 1 — storage (one migration, no reader changes).** Rebuild the table with foreign keys off
(`FOREIGN_KEYS_OFF_MIGRATIONS`, `PRAGMA foreign_key_check` inside the transaction):

```sql
amount_minor INTEGER NOT NULL CHECK (typeof(amount_minor) = 'integer'),
amount REAL GENERATED ALWAYS AS (
  amount_minor * 1.0 / CASE currency WHEN 'clp' THEN 1 WHEN 'usd' THEN 100 WHEN 'eur' THEN 100 WHEN 'uf' THEN 10000 END
) VIRTUAL NOT NULL,
```

No `ELSE`: a currency the CASE does not know gives a NULL amount, which `NOT NULL` refuses (a nullable
amount carries `CHECK (amount_minor IS NULL OR <case> IS NOT NULL)` instead).

**Built (the pattern every step 1 follows):** `server/src/migrationHooks/moneyMinorRebuild.ts` —
`minorAmountColumnsSql` writes the two column definitions, `rebuildWithMinorColumns` does the whole
rebuild from a hook (the migration file is a commented `SELECT 1`, as 424): refuses non-coin rows and
unknown currencies naming them, copies with `CAST(ROUND(x × scale) AS INTEGER)`, reads every row back
through the generated column before the old table goes and **counts the rows whose stored double
differs from their coins' double** (a whole coin such as 1680,3799999999999, which reads back 1680,38 —
the one place the old and new bytes differ, reported per column), drops and renames with
`legacy_alter_table` on (other tables' triggers name the table; the modern rename re-parses them while
it is gone and fails), keeps an AUTOINCREMENT table's `sqlite_sequence` high-water mark (the drop
removes it), refuses to drop a table other tables reference while foreign keys are on (the drop would
delete their rows through the cascades, which `foreign_key_check` cannot see), re-creates indexes and triggers in their original order, with only the
`mark_input_*` / `write_log_*` comparisons moved to `_minor` (a flow trigger copying `NEW.amount` into
`flows` keeps reading the generated column), and asserts the scales agree with `currencies`. Each hook logs one line per table (`logMinorRebuild`:
rows moved, non-canonical doubles per column), which the real-data rehearsal reads.
`pragma_table_info` does not list a generated column (`table_xinfo` does), so the write-log builder and
`triggersCurrent.test.ts` see `amount_minor` and the mark specs' `watch` lists name `amount_minor` from
step 1: step 3 needs no trigger change. Unit test: `moneyMinorRebuild.test.ts` (in-memory database).
**Pilot:** migration 434, `credit_card_cupos` (hook `cardCuposMinor434.ts`; writer `ccAccountConfig.ts`
through `toMinorIn`; the demo generator and five test fixtures, dollar fixtures written as
`toMinorIn(5000, "usd")` so the scale stays visible — a bare rename would be 100× off and no CHECK
catches it). After editing an applied migration, delete `server/data/nw-tracker.test.db*`: the base
records it as applied and keeps the old shape.
**Card ledger:** migration 435 (`cardLedgerMinor435.ts`, foreign keys off: `cc_installment_purchases`
has cascading children) moves the plans, their payments, prepayments and feed provenance
(`stamp_tax`), manual and planted payments, header payment legs, annulled purchases, traspaso links,
the feed close amounts and the facturado payment charges; each table keeps its column order (the
integer where the amount was) and its constraints, a UNIQUE naming the amount names the integer.
Every writer stores through `toMinorIn` (the values are parsed figures or already rounded to the
coin, so a fraction is a bug that throws). Checked: per-table schema diff (columns, foreign keys and
their actions, indexes, triggers, sequences equal but for the generated column), no `SELECT *`
reader, no trigger `UPDATE OF` a moved column. The demo data holds rows only in the plans and their
payments (pesos), so payload-diff exercises those two; the other nine move empty there and are
proven by the real-data rehearsal.
**Statements:** migration 436 (`cardStatementsMinor436.ts`) moves the six header amounts of
`cc_statements` and a line's `amount` and `cuota_amount` (all nullable); `amount_orig` stays a decimal
(its `orig_currency` is any code the bank prints, not a `currencies` row, so it has no scale). Writers:
`storedDocumentLine` rows keep amounts in the currency and `cards/lineRowWrites.ts` binds the coins
(a restate that changes an amount or the currency writes both, or the generated amount would rescale);
the header upsert in `ccStatementsImport.ts` the same. The rebuild also rewrites a trigger's
`UPDATE OF` list (`cc_statement_lines_kind_au` re-derives a line's kind when its amount changes: keyed on
the generated column it would never fire again). Checked as 435, every table with rows in the demo.

- Filled by a migration hook (pure TS, inside the migration transaction) that reads every row, asserts
  it is within float noise of a whole coin of its currency (`toMinor`), and throws naming the first
  rows that are not — never a silent rounding. Phase 0 (§6) finds them beforehand.
- The generated column reads back exactly the double the `REAL` column held (checked: 1999 → 19.99,
  164328 → 1643.28, 12345678 → 1234.5678, −12044 → −120.44 on SQLite 3.49, the version the server
  ships), so every `SELECT amount` — readers, triggers, `MOVEMENT_CLP_LEG_SQL`, `cc_line_kind_native`,
  views — is unchanged. Generated columns cannot be written, so step 1 includes the writers.
- **The scale in the CASE** is the one place a currency's digits are restated. It is a frozen, versioned
  list (`MINOR_SCALES_V1`: clp, usd, eur, uf, plus krw and jpy at 0 digits and hkd at 2 ahead of
  their `currencies` rows, which docs/market-data-model-plan.md adds) each migration names, so a fresh database and a migrated one build the same
  column; every rebuild asserts the `currencies` rows agree with it and refuses a row in a currency the
  version lacks. A new currency is a new version plus a rebuild of each moved table that must take it;
  until then the rebuild refuses a row in that currency. There is no boot check: no code writes
  `minor_digits`. The CASE lives only in the generated columns, which step 3 drops; the constraints
  never state the list (a nullable `_minor` column only requires a currency beside a value, so after
  440 a new currency is a `currencies` row). Generated columns cannot read another table, so it cannot
  join `currencies`.
- `CHECK (amount > 0)` and similar become checks on `amount_minor`; indexes on `amount` move.
- Triggers re-created in order (`tableTriggerReinstall.ts`, `movementFlowTrigger.ts`;
  `triggersCurrent.test.ts`, the trigger builders and the baseline-only triggers in
  `schemaBaseline.ts`); the next baseline squash picks the new shape up.
- **Writers** write `amount_minor` from `toMinor(value, currency)` (throws on a non-coin amount). For
  `movements` that is `movementWrites.ts` alone (`movementWritesGuard.test.ts` already holds every
  write there); for card lines `cards/lineWrites.ts` / `lineRowWrites.ts`; elsewhere each table's
  writers, found by `grep` and by the column being unwritable (any missed `INSERT … amount` fails at
  once). The demo generator and the Vitest person write through the same seams or are updated with it.
- Proof: `npm run payload-diff` identical — the script now builds its input database with the BASE
  commit's generator, so the head migrates a populated database at the base's migrations (before,
  both sides shared the test database, and a migration commit could not be compared) — plus the migration rehearsed on a snapshot copy on the
  home server (row counts, trigger order, `foreign_key_check`, `integrity_check`, the same payloads
  dumped before and after and compared), as Phase B of the any-currency plan did.

**Step 2 — readers on integers (code only, any number of commits).** Readers select `amount_minor`
and work in `MinorMoney` (§4.1): sums, differences, equality, keys, matchers; converted figures go
through `convertMinor` (one rounding into the target coin); payload builders call `fromMinor`. SQL
sums over one currency become `SUM(amount_minor)`, exact. Proof: payload-diff identical where the old
code rounded at every step; where it rounded only at the end, one-coin differences are possible and
each is **listed and explained** in its commit; the snapshot-copy dump compared too.

Step 2 runs in two kinds of commit, kept apart. A **boundary swap** moves a reader's SQL onto the
coins and converts at the edge (`minorAmountSql(minor, currency)`, `moneySql.ts`: coins ÷ 10^digits of
the row's currency, the same double the generated column gave), so the TypeScript is unchanged and
the proof is payload-diff with **0 differences**. **Arithmetic in integers** (sums, matchers, keys in
`MinorMoney`) may move a figure by a coin, each difference listed. The default test person holds no
loan payments and two dividends, so each swap is also diffed on a full demo database
(`PAYLOAD_DIFF_DB=<abs path>`). Done: the loans, payroll and dividends group as a boundary swap
(`loanPaymentRowSql` / `loanPaymentMoneySql` in `deptoDividendosLedger.ts`; the payslip net and the
dividend breakdown through `minorAmountSql`): payload-diff identical on the test person (953 files)
and a full demo database (1759 files); no runtime SQL names those legacy columns.

**Scope (user decision 2026-12-16):** every other group's step 2 is a boundary swap too, with one
exception: the card ledger's arithmetic (owed walk, facturado and cuota sums, payment matching) moves
to `MinorMoney` in commits of its own, each coin difference listed. Order: cards (SQL swap, then the
ledger arithmetic), then the movements family (shared seams first: `MOVEMENT_CLP_LEG_SQL`,
`movementAmounts.ts`), then the step 3 drops.

**Step 3 — drop the legacy column (one migration).** When nothing reads `amount` (`grep`, plus a
`check:conventions` rule naming the migrated columns), rebuild without it — as migration 324 dropped
the card lines' generated peso and dollar columns. Proof: payload-diff identical.

**Order across groups: every step 1, then the step 2s, then the step 3s.** A card table's legacy
column cannot be dropped while a trigger copies it into a table that has no `_minor` column yet (the
plan flow triggers copy `NEW.total_amount` into `flows.amount` and `flow_evidence.stated_amount`).

### 5.2 Order

1. **Card tables** (where the cent arithmetic and the recent coin fixes are): `cc_statement_lines`
   (`amount`, `cuota_amount`, `amount_orig` in `orig_currency`), `cc_installment_purchases`,
   `cc_installment_payments`, `cc_plan_prepayments`, `cc_feed_installment_plans.stamp_tax`,
   `cc_manual_payments`, `cc_planted_payment_lines`, `cc_header_payment_legs`, `cc_annulled_purchases`,
   `cc_traspaso_deuda_links`, `credit_card_cupos`, `cc_feed_billing_close_amounts`, `cc_statements`'
   header amounts, `cc_facturado_payment_charges`.
   Last within the group: `cuota_amount` and the statement headers (nullable, the likeliest to hold
   non-coin rows). `amount_orig` only if `orig_currency` is held to `currencies` (else it has no scale
   and stays out).
2. **Movements family** (flow triggers): `movements` (`amount`, `counter_amount`), `flows`,
   `flow_evidence.stated_amount` (in `stated_currency`), `flow_parts`, `movement_mirror_merges` (`out_amount`,
   `in_amount`; its listed facts carry no amount), `expense_entries`, `income_entries`, the synthetic-transfer
   tables, `pending_arrivals`, `f22_settlements`, `us_f1040_settlements`.
3. **Loans, payroll, dividends:** `loan_payments` (UF balances in ten-thousandths, peso parts in
   pesos), `payroll_work_earnings.liquido` (the `*_clp` columns are already integers), `payslip_lines`,
   `movement_dividend_details.gross_amount` / `withholding_amount`.
Out of scope (§9, decisions 1 and 2): **derived and cached money stays a decimal cache** —
`valuations` (a card's peso cache at a day's rate, units × price, appraisals), `cc_owed_anchors` and
`cc_billing_month_metrics` (frame figures that include converted streams): they are computed, not
stated, and rounding them on write would change stored bytes for no gain; their readers convert to
`MinorMoney` with `roundToMinor` where they meet stated money. Prices and rates (`fx_*`, `uf_daily`, `eur_daily`, `fund_unit_daily`, `equity_daily`,
`live_market_quotes`, `crypto_trade_details.price`, `per_share_amount` — a price), quantities
(`units_delta`, `counter_units_delta`, `units_snapshot`, `crypto_trade_details.units` / `fee_amount`,
`position_qty`).

## 6. Phases

**Phase 0 — audit (read-only, on a snapshot copy on the home server, never the live file).** A script
(`server/scripts/audit-money-precision.ts`, report only, opened with `NW_TRACKER_TEST_DB=<copy>`
since importing `db.ts` migrates what it opens) that, per money column in §5.2, counts rows whose
amount is not a whole coin of its currency, the largest error, and the largest magnitude (all must be
safe integers in minor units). Run it on the test and demo databases too: the generators will meet the
same checks. Expected suspects: `cc_statement_lines.cuota_amount` (a cuota split), card peso cache
rows, `loan_payments` peso parts, old scanned payslips. Each row off the coin is a data decision
(repair it, or the column is not stated money), per the fail-fast rule — never a tolerance in the
migration.

**Phase 0 — built:** `server/scripts/audit-money-precision.ts --db=<absolute path> [--json]` (read-only
open, never imports `db.ts`; whole-coin test = the money module's `isWholeCoin`). On the synthetic test
database every audited column is whole coins. **Still to run on a snapshot copy on the home server** —
the result decides decision 1 per column before any step 1.

**Phase 1 — the money module — built** (`server/contracts/src/formats/money.ts`, §4.1). Case file
`server/contracts/data/moneyMinorCases.json` (rounding as `Math.round`, half up; negatives; −0; the
float cases of §3; `fromMinor` divides, since `1999 × 0,01` is not `19,99`), asserted by the contracts'
suite only: no Python code implements the rule (Python's `round` is banker's rounding; a Python
`to_minor` would need `Decimal` with `ROUND_HALF_UP` toward +∞ to agree). Property tests: a count of
coins goes to an amount and back unchanged; the coins of a sum of up to ten coin amounts are the sum of
their coins. Existing islands now call it, with the same rounding (`roundToMinor`, never the throwing
`toMinor`, since they are fed computed figures): `sameCoin`, the annulment `coin`, the cuota split, plan
keys (`planKeyTotal`, plan identity totals), the cartola row key, the payment evidence key, the card
line identity, the origin-currency check, the broker wallet and wire cents, the FIFO slices
(`foreignCashLotWalk`'s own `toMinor` / `fromMinor` removed) and `hasAtMostCents` (now `isWholeCoin(…, 2)`;
`toCents` removed). Left alone on purpose: `roundToCurrency`, `sumInCurrency` and the half-coin
tolerances (their callers pass converted figures), the `Math.round(x * 100) / 100` rounding of computed
tax and payslip figures, `coinApportionment` (`apportionMinor` comes with its first step-2 caller).
Proof: payload-diff against `c47d7ebef`.

**Phase 2 — card tables:** step 1 for the group (built: `credit_card_cupos`, migration 434, and the card
ledger, migration 435, statements and lines, migration 436; payload-diff against the previous commit
identical, 953 files), then step 2 (the card
ledger: `ccBillingViews`, `ccBillingBalances`, `ccOwedWalk`, `ccGlance`, plan schedules and keys, the
matchers in `matching/`, payment evidence keys), then step 3. Step 2's boundary swap is built: every SQL reader of
the card tables' legacy columns selects `<col>_minor` through `minorAmountSql` under the old name
(the column lists, `WHERE` comparisons, `SUM`s, the statement header check, the stored-line restate
check, two scripts); nothing outside the three card triggers reads a legacy card column (a test run on
a base with those columns dropped and the triggers rewritten onto the coins passes); payload-diff
identical on the test database (953 files) and on a full demo database (1759). The ledger arithmetic
is built too, in four commits: the card SQL compares and sums `<col>_minor` (currency-scoped filters;
plan-total matches with no currency filter keep the decimal compare), the owed walk sums in coins
(`CcOwedMinor`; every anchor on file is a whole coin), the native side of the facturado and cuota
sums adds stored coins (`addStoredIn`, `sumStoredIn`, which throw on an amount that is not a whole
coin; frame figures keep rounding to the frame's coin), and the card keys count coins through
`roundToMinorIn`. Each with payload-diff 0 on both databases: every one of those sums already
rounded at each step, so no coin moved. The snapshot comparison on real data is still to run.

**Phase 3 — movements family**, same three steps (the flow triggers read `amount` through step 2 and
move to `amount_minor` before step 3).

Step 1 runs in two migrations. **437, the leaves** (built; no other table's trigger writes into them):
`f22_settlements` (pesos by law, a fixed-currency generated column), `us_f1040_settlements` (dollars),
the two synthetic-transfer tables (`amount_clp`, pesos by source), `pending_arrivals`, `expense_entries`,
`income_entries` (their own flow triggers read `NEW.amount`, which the generated column serves) and
`movement_mirror_merges`; payload-diff against the previous commit identical (953 files; 42 mirror
merges and one F22 settlement migrated in the comparison, the other tables empty in the demo, checked by
the per-table schema diff and the tests). The real-data audit (2026-12-15, a copy of that night's
server snapshot) found every column of the group on the coin except a few monthly totals of the retired
Excel import (the spreadsheet's unrounded sums, under half a peso each), copied into their flows and
evidence; 437 rounds them to the peso first (decision 1, repaired in the data; half up, decision 3), and
the hook run on that copy rounded exactly those, moved every table with no non-coin row and kept
integrity and foreign keys. **438, the core** (built): `movements`, `flows`, `flow_evidence` and
`flow_parts` together, since the flow insert triggers of the five source tables (`flowTriggerSpecs.ts`)
write `flows` and `flow_evidence`, and a generated column cannot be inserted into: the specs now write
`amount_minor` / `counter_amount_minor` / `stated_amount_minor` from each source's own integer (its
currency is the flow's; a card line in another currency than its statement states 0, as before), and
438 reinstalls all five in their places (the baseline-only `flow_movements_evidence_au` and
`flow_links_counterpart_movement_ad` write no amount). The same audit found `movements` (amount and
counter amount), `flow_parts` and `flow_evidence` on the coin once those totals are rounded, and
`flow_evidence.stated_currency` always set. **`flow_parts` moved whole, with no legacy column** (user
decision 2026-12-15): a part has no currency of its own (its flow's), which a generated column cannot
read, so the table keeps `amount_minor` only, its readers divide by the flow's coin
(`flowPartAmountSql`, `flows/flowParts.ts`), and a flow holding parts never changes currency
(`assertFlowPartsKeepCurrency`; a merge moves parts only between flows of one currency; loan payment
parts are written only on peso flows). The rebuild helper takes a parent-row currency for such a
column (`currency: {parent}`, `legacy: false`, refusing a trigger that still reads the old name).
Rehearsed on a copy of the 2026-12-15 server snapshot, 434→438 chained through the migration runner:
every table moved with no non-coin row; per currency the row counts of movements, flows, evidence and
parts are unchanged and the sums too, except the peso flows and evidence by the rounded Excel
totals (a few pesos); the five flow insert and delete triggers equal the specs, the boot check passes,
integrity and foreign keys hold, and a peso movement and a dollar counter leg written through
`insertMovement` (rolled back) give their flow and evidence in coins.

Step 2 is built (the boundary swap): every reader of the family's tables reads `<col>_minor` through
`minorAmountSql` under the old name — the shared seams first (`MOVEMENT_AMOUNT_COLUMNS_SQL`,
`MOVEMENT_CLP_LEG_SQL`, `MOVEMENT_USD_LEG_SQL`, `CARTOLA_KEY_COLUMNS_SQL`, `LISTED_FACTS_COLUMNS_SQL`,
`placeBillPesosSql`), then every statement literal, and `SELECT *` reads add the money columns;
non-zero and sign filters compare the stored coins. The inventory (the legacy columns dropped on a
scratch copy of the test database, the triggers rewritten onto `_minor`, the suite run with a logger on
every missing column) ends with no reader; the scanner misses fragments outside a `FROM` and
double-quoted SQL, which the inventory found. The movements triggers still read the legacy columns
until step 3. Payload-diff 0 on the test and demo databases.

**Phase 4 — loans, payroll, dividends.** Step 1 is **439** (built): `loan_payments` (balance, minimum
and maximum in the loan's currency, the UF at 4 decimals; principal, extra principal, interest, both
insurances and the prepayment charge in the payment currency), `payroll_work_earnings.liquido`,
`payslip_lines.amount` and `movement_dividend_details` gross and withholding (`per_share_amount` and
`position_qty` stay decimals: a price and a quantity, not money). **`payslip_lines` moved whole, like
`flow_parts`**: a line has no currency of its own (its payslip's `liquido_currency`), so the table keeps
`amount_minor` only and every reader goes through `PAYSLIP_LINES_SQL` (`payslipLines.ts`), which
serves the old columns with the amount in the payslip's currency; a re-import that would change a
payslip's currency throws. Writers: `insertLoanPaymentRow` and the minimum edit (`loanPaymentMinor`),
the payslip upsert, the dividend detail writer, the demo generator (its mortgage minimum and maximum
now rounded to the UF's 4 decimals, not 5). A typed UF figure finer than 4 decimals (minimum, maximum,
stated balance) is an input error (`requireLoanCoins`). The real-data audit found every column on the
coin. Rehearsed on a copy of the 2026-12-15 server snapshot, 434→439: every value of the four tables
read back identical (loan rows, payslips, their lines in pesos and dollars, dividends), the
payslip id sequence kept, integrity and foreign keys hold, every loan row rewritten through
`insertLoanPaymentRow` and every dividend re-sent through its writer (unchanged) and rewritten read
back equal, and the payroll breakdown builds in pesos and dollars (rolled back).

**Step 3, every group at once: 440** (built). Every reader reads the coins after step 2, so one
migration drops the 47 generated decimal columns of 434–439. Its hook first moves what the schema
still read through them: the card line kind triggers (no builder before; now `cards/lineKindTriggers.ts`,
held by `triggersCurrent.test.ts`), the card line and movement flow insert triggers (their builders
read `amount_minor`), and the F22 settlement identity index; then `ALTER TABLE … DROP COLUMN` per
column (SQLite refuses a drop a trigger, index or CHECK still names) and a check that no generated
money column is left. No row moves. The full suite on the dropped schema, the `server/scripts` SQL
prepared against it (one pre-existing break, `backfill-fx-bid-ask-from-movements.ts`, which reads
`amount_clp`, gone since migration 169), payload-diff 0 on the test and demo databases. The real-data
run is the final rehearsal's. `main` numbered its own 432 and 433 meanwhile (the invariant checks, deployed): the branch's migrations were renumbered to 434–440 at the merge of `main` into the branch, before any was applied to a real database.

**Phase 5 — cleanup** (built). There was never a boot check (see
§5). The CASE scale is gone with the generated columns: the nullable `_minor` columns of 434–439 had
carried it into a CHECK that refused any currency outside `MINOR_SCALES_V1`, which outlived 440 (a
GBP card line would have been refused); `minorAmountColumnsSql` now writes `CHECK (<col>_minor IS NULL
OR <currency> IS NOT NULL)` instead, a change to migrations applied only to rebuildable copies (the
test and demo databases, the deleted rehearsal copies), and the rebuild itself still refuses a row in
a currency the version lacks. `flow_evidence.stated_currency` is the one scaled currency column with no
foreign key to `currencies`: its writers copy the currency of a source row that has one. AGENTS.md
(«Deferred: value + currency refactor», a «Money is stored in whole coins» entry) and
`.claude/rules/cards.md` state the integer columns.

**`roundToCurrency` only for figures that are not exact** (built). Of 261 call sites, each was
classified by tracing its operands, and 44 calls are gone: a value just read from `_minor` (the call
deleted) or an exact sum or difference of stored amounts in one currency (now `addStoredIn` /
`sumStoredIn`, which
throw on an amount off the coin: the checking statement's walk, month totals and hidden net, a plan's
interest as total − printed principal, pieces' total, the next cycle's one-shot net, a facturado
payment's running sum); everything else kept (217 left) — a conversion at a rate, a division or
split, a percentage, a frame figure holding a converted stream, parsed input before it is stored, or
an operand not traceable to stored amounts alone (kept when in doubt). Payload-diff 0 on both
databases; the final rehearsal runs every payload on real data, where a moved sum would throw on an
amount the synthetic data lacks.

**Landing: one merge, after the last phase (user decision 2026-12-15).** Every phase is committed on
the branch `worktree-money-integers`; nothing reaches `main` (and so the home server) before the whole
plan is done. The merge is preceded by the **real-data rehearsal**, on the home server, on a snapshot
copy (never the live file):

1. `server/scripts/audit-money-precision.ts --db=<copy>` — no stated column off the coin (else decision 1
   first). Run it at the start of the work too: it decides which columns migrate. The script and the
   money module exist only on this branch, so running it on the home server needs the branch there
   (a push, after the privacy scan, with the user's OK; or the two files copied). The step-1 hooks
   throw on the same rows inside the migration, so an early audit avoids rework, it does not guard.
2. `PAYLOAD_DIFF_DB=<copy> npm run payload-diff -- origin/main` from a checkout of the branch — the
   base (`main`) and the branch each serve their own copy of the snapshot, the branch applying every
   migration of the plan, and every GET payload is compared. Identical except the one-coin differences
   each step-2 commit listed, which must be the only ones.
3. On the migrated copy: `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, trigger order
   (`triggersCurrent.test.ts`'s check run against it), row counts per table equal to the snapshot's.

**Run on 2026-12-16** (branch at `e0dd6e644`, a copy of that night's live database taken with the
SQLite backup API, at `main`'s migration 433; everything deleted from the server afterwards):

1. The audit: every stated money column on the coin except the Excel monthly totals migration 437
   rounds (the same rows the 2026-12-15 audit found).
2. The payload diff against `origin/main` (`b77f70201`), 1509 files: only the expense list differs, by
   those totals, each now a whole peso and under half a peso from its old figure (and the dump index by
   that file's size). A first run also showed one pension account's euro value for today differing; it
   did not come back on a second full run, and the same account's today value, built in-process by both
   commits on copies of the snapshot, was identical in every unit: a difference of when the two servers
   built that point, not of the code. The home server's system `sqlite3` (Apple's 3.43.2) cannot
   `VACUUM INTO` a database with a generated column (`cc_statements.source_kind`), so the rehearsal's
   copy of `payload-diff.sh` made its copies through better-sqlite3 (a follow-up for the script).
3. On the migrated copy: `integrity_check` ok, no foreign-key violation, the same 516 triggers by name,
   `triggersCurrent.test.ts` passing against it, the same tables with the same row counts (except the
   change log, which the rounding writes, and `schema_migrations`), no generated column left but
   `cc_statements.source_kind`, and every rebuild logging 0 non-canonical values. The nightly ledger
   integrity check, run dry by both commits on copies, gives identical results with no findings.

**441, after the rehearsal** (a suggestion of the market-data plan, 2026-12-16): a BEFORE trigger on
`currencies.minor_digits` refuses a change (`CURRENCY_MINOR_DIGITS_FIXED_TRIGGER`, `moneySql.ts`, held
to its text by `triggersCurrent.test.ts`): every stored `_minor` is a count of coins of the digits it
reads at query time, so a changed digit count would rescale every stored amount of the currency
silently. A deliberate rescale is a migration that drops the trigger, rescales the currency's columns,
sets the digits and creates it again. It writes no row; payload-diff against `origin/main` 0.

The rehearsal on a copy is the comparison. The `before-deploy-<sha>` snapshot the deploy takes is the
only way back after the merge: the database is never restored automatically, and restoring it loses
every write made since.

**A long branch against a busy `main`:** merge `main` into the branch often. A migration numbered on
`main` meanwhile collides with the branch's (renumber the branch's, never one already applied
anywhere), and payload-diff refuses a base whose `package-lock.json` differs.

The synthetic test database proves each commit (payload-diff per commit, the gate); only the snapshot
proves the migrations on rows the synthetic data does not have (old imports, hand edits).

## 7. Risks

- **Mixed scales:** `amount` and `amount_minor` must never be confused. The legacy column keeps the
  old meaning until it is dropped, the new one carries the scale in its name, and step 3 drops the old
  name entirely, so a reader can only ever meet one meaning per name.
- **Keys stated in minor units must stay byte-identical** (plan keys, cartola row keys, payment
  evidence keys, line identities): flows answer to them. Phase 1 replaces their helpers with `toMinor`
  of the same rounding; the key fixtures must not move.
- **Table rebuilds** of FK-referenced tables (`movements`, `cc_statement_lines`, plans): foreign keys
  off or `DROP TABLE` cascade-deletes children; the runner's `foreign_key_check` catches a violation.
  Trigger order must survive every rebuild.
- **Rounding mode:** `Math.round` rounds half up (−2,5 → −2, −0,5 → −0); kept. A switch to half away
  from zero is a separate, listed change after auditing computed half-coins (cuota splits,
  apportionment).
- **Converted figures are not money:** a frame figure that includes a converted stream stays a
  rounded decimal; forcing it through `toMinor` throws (correctly). The code must say which it holds.
- **The CASE scale:** gone with the generated columns (440); the constraints never carry the list.
- **Quantities untouched:** the fund-holdings residue (§3) is not fixed by this plan (§9, decision 5).

## 8. Cost

- Phase 0–1: a few sessions, no stored byte changes.
- Each table group's step 1: a migration, its hook, writers, triggers, rehearsal — about a session per
  group, more for `movements` (flow triggers). Step 2: the bulk of the work, spread over many commits;
  the card ledger is the largest piece. Step 3: small.
- In total several weeks, comparable to the value+currency refactor; each step ships on its own and
  the app works between steps.

## 9. Decisions (2026-12-15)

1. **Amounts the audit finds off the coin: decided by what the column is.** A column a document or a
   person states (a bank line, a payslip line, a cuota) is stated money: its off-coin rows are a parsing
   or import bug, repaired at the source before the table's migration (fail fast). A column computed per
   unit or per rate (`per_share_amount`, a cuota split if the audit shows one, a peso cache) is
   reclassified as a price or derived figure and left out of the migration. Phase 0 sorts every §5.2
   column into one of the two before its step 1.
2. **`valuations`, `cc_owed_anchors` and `cc_billing_month_metrics` stay decimal caches** (§5.2): they
   are computed at a day's rate, not stated.
3. **Rounding stays half up (`Math.round`).** Every key on file was built with it, so plan keys,
   cartola row keys and payment evidence keys stay byte-identical and phase 1 can prove identical. A
   switch to half away from zero only if a real case shows the app disagreeing with a bank, as its own
   listed change.
4. **The depto ledger's UF pago stays at 5 decimals.** It is computed (pesos ÷ the day's UF), never
   stored, so no migration touches it; it was given 5 decimals on purpose.
5. **Quantities get a per-instrument scale in a separate plan, after this one.** Not needed for money.
   The scale belongs to the instrument (shares, fund cuotas, coins), capped at 9 decimals so a quantity
   stays a safe integer (about 9 million units at 9 decimals); ETH's native 18 decimals do not fit, and
   9 cover what is on file.
6. **Ingest payloads stay decimal.** The server converts at receipt with `toMinor`, which refuses a
   non-coin amount, so a minor-unit envelope adds no protection and would touch the contracts, the
   Python parsers, schema versions and the replay fixtures. Revisit only if a source starts sending
   minor units natively.
