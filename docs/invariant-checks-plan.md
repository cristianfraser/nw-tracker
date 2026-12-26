# Invariant checks: implementation plan

Plan of 2026-12-15 for the missing checks listed in `docs/invariants.md` §2, in the order of its §3.
Status 2026-12-15 (branch `worktree-invariant-s1-holdings`, not merged): S1 (both steps; the relaxed
gate dormant behind `import:fintual-wallet --holdings`), S2, S3, S6, S7, I1, I2, I3's cuotas half, I4
(the monthly vs daily chart identity), I8, Racional S4 / S5 and S10 (wave 7) are built; wave 8 is planned in §7c: I6 built, I7 built and judging from 2026-04 (picked 2026-12-16), I5 built and logging only until clean nights on the home server. Out: I3's owed-walk-vs-saldo half (no stored figure is proven equal to the walk). The sections below are the plan
as written; each built item says so where it is described.

Every check follows the shape of the Fintual cash check (`brokerBalances.ts`): record each read with
its verdict, notify once a difference stood unchanged for two reads (keyed, so it stays open), resolve
on agreement, and — where the source can explain a difference — read that evidence only when the
difference first appears (the wallet-list reconcile). Fail fast: a read that cannot be judged throws
or fails the step; nothing is guessed.

## 0. Corrections to `docs/invariants.md`

Read against the code on 2026-12-15:

- **S7, clarified (the inventory is right, the gap is narrow).** `mortgageLenderStatementApply.ts`
  compares the portal's `balance_uf` only against the last paid cuota (`credit.last_paid_cuota`, else
  the newest paid history row): `compareStored` adds a `balance_after` difference beyond
  `UF_TOLERANCE` when that cuota is stored, and any difference is an `IngestConflict` (step fails).
  Since the last paid cuota is normally stored, that runs on most visits. The gap: a ledger row after
  that cuota (a prepago entered by hand), or a last paid cuota not stored. See wave 2.
- **S2's "notify policy" is not the cash check's policy.** The AFC apply's own header says a small
  drift below the app is normal (commission charged in cuotas between cartolas), and a peso
  difference moves with the valor cuota every day, so "the same difference twice" never holds. It
  needs a band, or a comparison in cuotas. See wave 2.
- **S6 runs in the server, not in an ingest step** (`fintualRealAssetNav.ts` is imported by
  `globalSyncAll.ts`, `fintualApplyShared.ts` and `fintualPublicSeriePrice.ts`; the exact call site that
  emits the line is unverified), and its line already exempts cash in transit. Its
  streak has to live in its own table, and its trigger is the poll, not a run.
- **S3's field name** `trxClCashBalance` appears nowhere in the code; it comes from a capture.
  The query shape must be captured before it is built.
- **I1 is unverified.** One search found no units ≥ 0 guard outside options and the demo simulator;
  `positionGlance.ts` throws at read time when no open lots cover the units held, which is a partial,
  read-time guard. Confirm with a wider search before building.
- **S1 needs a second read.** The positions read the inventory cites is sent by `import:fintual-emails`
  **before** the mails are booked (it registers new symbols for them), so judging that read would see
  every new trade as missing. The judged read must come after the imports (§1.3).

## 1. Wave 1 — S1: Fintual shares held to the ledger

### 1.1 What is compared

**Fintual's figure:** `stocksPositionsV2.positions[].shares` per symbol (`ingest/src/fintual/positions.ts`,
decoded to a plain decimal string, up to 9 decimals; trade mails also print 9 decimals, e.g.
«0,004531176 acciones»).

**The app's figure: the units of the stock at Fintual.** One account holds a ticker across every broker,
so the app's figure is not the account's units but its **Fintual group**: `equityBrokerHoldings(accountId,
readYmd, null)` (`equityBrokerHoldings.ts`) groups the share units (`BROKERAGE_SHARE_UNITS_FLOW_KINDS`:
`fx_purchase`, `stock_buy`, `stock_sell`, `stock_split`) by the cash account on the other leg, and applies
a split to every group. The Fintual figure is the group whose cash account is Fintual USD
(`fintualUsdAccountId()`). Dividend reinvestments are `stock_buy` from Fintual USD (`fintualEmailImport.ts`),
so they count.

- A **null group** (a single-leg units row that is not a split) on an account with a Fintual group makes
  the per-broker split undefined: the check **throws** naming the account (fails the step). Verify first
  that none exist (§1.9).
- A **Fintual group funded from another account** (e.g. a trade against the Fintual peso balance) would be
  missed. Verify first that every Fintual trade is against Fintual USD; if not, the group set is "every cash
  account of `brokerAdapter("fintual")`", stated in code, not guessed.

**The rows compared:** the union of
1. every symbol Fintual lists, and
2. every stock account with a non-zero Fintual group on the read's Chile day (sold out at Fintual in the app
   but still listed would be in (1); held in the app but not listed is caught by (2), broker figure 0).

**Symbol → account:** `accountsWithEquityTickerAtBroker(symbol, fintualUsd)` (`accountEquityTicker.ts`):
- one → that account;
- none, but the symbol has holders elsewhere → the Fintual figure of the app is 0 (a missing first buy at
  Fintual), a mismatch with `account_id` null;
- none at all → mismatch with `account_id` null, «no account holds <symbol>»;
- several → throw (two accounts traded the ticker against Fintual: needs a person).

The symbol is matched to `accounts.equity_ticker` as is (upper case), the rule the wallet-list apply and the
mail planner already use. A symbol whose Fintual form differs from Yahoo's (a class share, `BRK.B` vs
`BRK-B`) would read as "no account": verify on the current holdings; if one exists, the mapping belongs in
`server/src/priceProviders/` (ticker-suffix rule of `check:conventions`), not here.

### 1.2 Tolerance

Units are `REAL`; mail units and Fintual's shares are 9-decimal; a split scales each group by a ratio.
Exact equality will not hold to the last bit, and the goals check's 0,001 is far too loose for stocks.

- **`HOLDING_SHARES_EPS = 1e-6` shares**: a millionth of a share is under a tenth of a cent for any share
  under US$1.000, far below a missed fractional trade (the mail fixtures in `brokerEmail.test.ts` carry
  buys of ~0,002 shares) and above float noise (~1e-12 over hundreds of rows).
- `diff = round9(app − broker)`; `status = |diff| ≤ EPS ? ok : mismatch`. The exact diff is stored, so the
  tolerance can be tightened to 1e-8 after a month of reads show the real noise (open question Q2).
- The streak compares the rounded `diff` (same rule as `nextMismatchStreak`, which can be reused as is).

### 1.3 Timing

- The judged read runs in **`import:fintual-wallet`** (atom `fintual-wallet`, `needs: ["broker-movements"]`:
  after the Fintual and Racional mail imports), right after the cash balance (`sendWalletBalance`). It runs
  in the nightly and every hourly poll, so two reads are about an hour apart: a mail that trails its fill by
  minutes is absorbed by the two-read streak, as for cash.
- The pre-mail `broker.positions` send in `import:fintual-emails` stays as it is: it registers symbols and
  names, and is never judged.
- **Pending orders (assumed, verify — §1.9):** an unfilled order should move no shares in
  `stocksPositionsV2` (the app books a trade only on its fill), so the holdings read is judged even when
  `pending_asset_buys > 0`; only the list reconcile skips on pending (as today). If Fintual counts a
  pending or partly filled order in `shares`, the holdings read must skip while anything is pending, like
  the list.
- **Day:** app units through the read's Chile day (`chileWallClockAt(read_at).ymd`), the cash check's rule.
  The mail planner dates a trade by the mail's Chile day (`eventChileYmd`), the list by the fill's
  (`fulfilledAt`); whether they can differ (a fill late in the evening, a mail after midnight) is to verify
  (§1.9). A one-day offset only matters for a read in that window and is absorbed by the two-read streak.

### 1.4 Contract: a new kind `broker.holdings` v1

Rather than a flag on `broker.positions` (which would make one kind both a registry write and a check,
and bump its version), a separate read kind, the shares twin of `broker.balances`:

`server/contracts/src/kinds/brokerHoldings.ts`

```ts
export const brokerHoldingsKind = defineIngestKind({
  kind: "broker.holdings",
  schema_version: 1,
  description: "The shares a broker states the account holds, per symbol, at one moment, after the movements were imported.",
  ref: "read",
  payload: z.object({
    broker: z.enum(["fintual", "racional"]),
    read_at: z.iso.datetime({ offset: true }),
    holdings: z.array(z.object({
      symbol: <same regex as broker.positions>,
      shares: z.string().regex(/^\d+(\.\d+)?$/),  // the broker.positions rule: sharesString is uncapped
    }).strict()).max(500).refine(<no symbol twice>),
  }).strict(),
});
```

- The share string is not capped at 9 decimals: `sharesString` (`positions.ts`) prints `String(shares)`,
  which may carry more; capping would refuse a valid read. The server compares at `HOLDING_SHARES_EPS`.
- An empty `holdings` list is valid (everything sold): every Fintual group in the app is then compared with 0.
- `BrokerHoldingVerdict` / `BrokerHoldingsApplyDetails` beside it (symbol, account_id | null, account_name |
  null, broker_shares, app_units, diff, status, streak, notified, resolved, `split_hint`, line).
- Registered in `INGEST_KINDS` (`server/contracts/src/kinds.ts`) and `INGEST_HANDLERS` (`ingestHandlers.ts`).
- The ingest side reuses `fetchFintualPositions()` and maps `{symbol, shares}`; the name is not sent.

### 1.5 Server: `server/src/brokerHoldings.ts` + migration

**Migration `432_broker_holding_reads.sql`** (432 = next after `431_broker_balance_reads.sql`; take the next
free number at build time):

```sql
CREATE TABLE broker_holding_reads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  broker TEXT NOT NULL CHECK (broker IN ('fintual', 'racional')),
  source_ref TEXT NOT NULL,
  read_at TEXT NOT NULL,
  symbol TEXT NOT NULL,
  account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,  -- null: no account at this broker
  broker_shares REAL NOT NULL,
  app_units REAL NOT NULL,
  diff REAL NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'mismatch')),
  streak INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX broker_holding_reads_symbol ON broker_holding_reads (broker, symbol, id);
```

A check log read only by the check: added to `UNLOGGED_TABLES` (`markInputTriggers.ts`) in the same commit;
no hook needed. A separate table rather than reusing `broker_balance_reads` (its `currency` and
`REFERENCES currencies` columns do not fit a symbol, and a union table would need a kind column every
reader filters on).

**`applyBrokerHoldings(payload, sourceRef)`** (runs in the receiver's transaction):
1. Resolve the broker's cash account (`brokerAdapter(broker).cashAccountId("usd")`); build the union of §1.1.
2. Per row: `app_units` from the Fintual group, `broker_shares = Number(shares)`, diff, status, streak from
   the previous read of `(broker, symbol)`; insert the row.
3. **Condition key `broker-holding:<broker>:<symbol>`** (symbol, not account: the row may have no account,
   and one account is shared across brokers). Exported as `brokerHoldingConditionKey` beside the title
   `BROKER_HOLDING_DIFFERS_TITLE = "Broker shares differ from the app"`.
4. `ok` → `resolveAppMessages(key)`; `streak === 2` → one notification naming symbol, account, both figures,
   the diff and the hint below.
5. **Split hint:** when both figures are > 0 and `broker / app` is within 1e-6 of a whole ratio or its
   inverse (2, 3, 1/2…), the verdict and the notification say «a split of N:1 not recorded?» — a hint for a
   person; nothing is booked (`brokerSplitNotifications.ts` books splits only from Racional's mails).
6. Racional: the contract accepts it, but `applyBrokerHoldings` throws for a broker without a reader until
   wave 6 (no silent default).

`details.verdicts[].line` is printed by the feeder, like the cash verdicts.

### 1.6 A difference reads the wallet list

`importWalletMain.ts` after the change:

```
interest → cash balance (verdicts) → holdings (verdicts)
if forceReconcile or any cash or holding verdict is a mismatch with streak 1:
    reconcileWalletList(positions)       // positions from the holdings read
    if written > 0: send cash balance and holdings again
```

Three changes on the server side of the list (`fintualWalletListApply.ts`):

1. **Units of paired trades are compared.** `candidatesOf` pairs buys and sells by ticker, legs and cents,
   never by units, so a buy booked with the wrong shares pairs as a duplicate. After claiming, each paired
   `buy` / `sell` whose ledger units differ from the list's by more than `HOLDING_SHARES_EPS` is a problem
   («movement N books X shares, Fintual's fill states Y»). Report only — restating units is open question Q4.
2. **The write gate for trades and dividends.** Today a listed movement is writable only after the last
   agreeing **cash** read. A missed dividend with its reinvestment nets to zero dollars, so cash keeps agreeing
   and the pair would never be writable. Proposed gate per movement:
   - interest, dollar purchase: after the last agreeing cash read (unchanged);
   - buy, sell, dividend of symbol T: after the **earlier** of the last agreeing cash read and the last
     agreeing holdings read of T (both agreed at some point after which the gap opened). With no agreeing
     holdings read of T on file (or no agreeing cash read), nothing of T is writable — the cash rule.
3. **Trades written under the relaxed gate must prove themselves in shares.** The list payload gains an
   optional `holdings` (only with `wallet_balance`; optional, so `broker.movements` stays v3). After the
   writes, still inside the transaction, the apply recomputes the Fintual group of every symbol it wrote a
   trade or dividend for: when one symbol's units are not Fintual's shares, that symbol's writes roll back
   (savepoint per symbol) and the result says why. Cash is left out of the proof on purpose: today the apply
   books what it can while other rows stay `open` (a withdrawal waiting for its wire) or `manual`, so the
   ledger cannot equal the balance after a partial booking, and a cash-wide proof would discard valid writes
   until the wire lands. Interest and dollar purchases keep today's cash gate and no proof.
   **Built 2026-12-15** (`fintualWalletListApply.ts`). `import:fintual-wallet --holdings` sends `holdings`
   from `stocksPositionsV2` beside the list (without them when that read fails); the runs do not pass it
   yet, so the gate stays dormant until the shares check has run notify-only for a while (Q3). A symbol whose only relaxed
   rows are dividends is not relaxed (a dividend moves no shares, so the proof cannot judge it); a symbol
   absent from `holdings` counts as 0 shares, as `broker.holdings` does. Not proven: that the relaxed
   writes net to zero dollars — a booking that does not is seen by the balance read sent again after it.

4. **A difference must be compared once, even when the list is skipped.** Today the list is read only on a
   streak-1 verdict, and `reconcileWalletList` returns 0 without comparing when anything is pending; the next
   read is streak 2, so that difference never gets its list read. **This hole is in the shipped cash path
   too** (a finding, fixed in this wave). Rule: a difference is reconciled until one list was actually
   compared for it — the feeder reads the list on any mismatch whose difference has no compared list yet.
   The server states it: each verdict carries `list_compared: boolean` (a `broker_balance_reads` /
   `broker_holding_reads` column `list_compared_at`, stamped when a `broker.movements` list with
   `wallet_balance` is applied after that read with the same difference), and the feeder reconciles when
   any mismatch says `false`.

A difference the list cannot explain stays a notification: a split (hint above), a non-wallet transfer of
shares (ACAT — the list decoder already throws on ACAT activity), or a hand-entered row.

### 1.7 Ingest changes

- `ingest/src/fintual/importWalletMain.ts`: `sendHoldings()` after `sendWalletBalance()`; reconcile trigger
  as in §1.6; exit status unchanged (a difference never fails the step; a read or send failure does).
- No new atom: the step already has the right `needs` and cadence. Its label («Fintual wallet interest») can
  become «Fintual wallet» (atoms.ts) — cosmetic.

### 1.8 Tests

All on synthetic fixtures (prefixed accounts, cleaned in `afterAll`; `cd server && npm run test`):

- `server/src/brokerHoldings.test.ts`: agree; mismatch streak 1 → 2 notifies once → agreeing read resolves;
  a changing diff restarts the streak; app holds units Fintual does not list (broker 0); Fintual lists a
  symbol no account holds; a symbol held only against another broker's cash counts 0 at Fintual; a split
  scales the Fintual group; the split hint; a null group throws; two accounts traded against Fintual throws;
  the EPS boundary; dry run rolls back rows and notifications.
- `fintualWalletListApply.test.ts`: units disagreement on a paired buy is a problem; a dividend + reinvestment
  pair with agreeing cash is written under the new gate; a symbol whose written trades would not make its
  units agree is rolled back while another symbol's writes stay; nothing of T is written with no agreeing
  holdings read of T; a pending list leaves `list_compared` false and the next mismatch read reconciles.
- Contract: `broker.holdings` refuses a duplicate symbol and a 10-decimal share string;
  `broker.movements` with `holdings` but no `wallet_balance` is refused.
- Ingest: none new for decoding (`positions.test.ts` covers it); a test of the reconcile trigger if
  `importWalletMain`'s decision is pulled into a pure function (it is inline today; pull it out).

### 1.9 Verify first (before writing code)

On the home server's database, read-only:
1. Every stock trade against Fintual is against Fintual USD (no `stock_buy` / `stock_sell` /
   `fx_purchase` between a stock account and another Fintual account).
2. No stock account with a Fintual group has a single-leg units row other than `stock_split`.
3. Every symbol `stocksPositionsV2` lists today equals the `equity_ticker` of its account.
4. That `stocksPositionsV2` leaves pending and partly filled orders out of `shares` (place nothing: read it
   while an order is pending, the next time one is).
5. Whether a trade's mail day and its fill day can differ (compare `occurred_on` of mail-booked trades with
   the list's `fulfilledAt` days in a `--reconcile` report).
6. A report-only dry run (`import:fintual-wallet` without `--apply` once the code exists, or a one-off
   script) of today's diffs per symbol: expected all within 1e-6; anything else is a data fix first,
   so the check does not open a notification on day one.

### 1.10 Docs

- `.claude/rules/ingest-sources.md`: a `broker.holdings` v1 entry after `broker.balances`; the
  `broker.movements` Fintual entry (units compared, the new gate, all-or-nothing with `holdings`).
- `AGENTS.md`: `broker-holding:<broker>:<symbol>` in the condition-key list.
- `docs/invariants.md`: S1 moves to §1 Brokers.

**Cost:** one to two days — one kind, one table plus the `list_compared_at` column on
`broker_balance_reads`, one apply module, four changes in the list apply, one feeder function, tests.
The lost-trigger fix (§1.6 item 4) can ship first on its own: it fixes the shipped cash path. **Risk:** the null-group and symbol-form cases (verify first); the relaxed gate
(mitigated by the all-or-nothing proof).

## 2. Wave 2 — S2, S6, S7: stored differences get the notify policy

A shared helper first: the streak rule of `brokerBalances.ts` (`nextMismatchStreak`, notify at 2, resolve on
ok) is reused by three more checks. Extract `server/src/differenceStreak.ts` (`judgeDifference({key, title,
previous, diff, withinTolerance, body}) → {status, streak, notified, resolved}`) and move the cash and
holdings checks onto it in the same commit (no behaviour change; `payload-diff` is not needed, the tests
are).

### S2 — AFC balance (`unemploymentFundBalanceApply.ts`)

- **Shape:** compare in **cuotas**, not pesos: stated pesos ÷ the AFC valor cuota vs the ledger's cuotas
  (`afc_cic` series). Price moves drop out; the commission drift is a slow cuota loss. **Which day's valor
  cuota the AFC's saldo uses is unknown** (the read day, the previous business day, the last published):
  a wrong day brings back a price-sized difference, so this is verified before the band is chosen.
  Status `ok` within a band (proposed 0,05 % of the cuotas, or the commission of one month — open Q6);
  outside it, two reads in a row (nightly) with a difference within 1 % of the previous one → notify
  `unemployment-fund:<account>`; ok resolves. A cartola true-up brings it back to ok.
- **Files:** `unemploymentFundBalanceApply.ts`; migration adding `status`, `streak` (and `difference_cuotas`)
  to `unemployment_fund_reads`.
- **Risk:** `unemployment_fund_reads` is **write-logged** (it has `write_log_*` triggers): adding columns needs
  the trigger reinstall hook (`migrationHooks/tableTriggerReinstall.ts`) and the spec change in
  `markInputTriggers.ts` — or, if nothing derived reads it, move it to `UNLOGGED_TABLES` in that migration.
  Verify who reads the table first.
- **Verify first:** whether the AFC home states cuotas (then compare those directly); the size of a normal
  month's drift from the stored reads.
- **S9 rides along:** the read already carries `last_contribution_month`; comparing it with
  `latestUnemploymentFundContributionPeriod()` is a second verdict on the same row (cheap; overlaps the
  existing overdue-contribution step — decide whether it replaces it).

### S6 — Fintual goal shares (`fintualRealAssetNav.ts`)

- **Shape:** the line it logs today becomes a verdict per goal: `ledger cuotas − Fintual shares` beyond
  `SHARES_MISMATCH_UNITS` with **no cash in transit** is a mismatch; in transit it is not judged (streak
  unchanged). Notify at streak 2, key `fintual-goal-shares:<account>`; ok resolves. The NAV identity
  (goals NAV = shares + pending, `MISMATCH_CLP`) is a second verdict, key `fintual-goal-nav:<account>`.
- **Files:** `fintualRealAssetNav.ts`, its caller in the global sync; a table `fintual_goal_reads` (unlogged)
  for the streak. No ingest change: it runs in the server's Fintual poll.
- **Risk:** messages from the global sync carry no job (`jobId: null`), as the other sync messages.
  Cadence is the poll's, so "two reads" may be minutes apart: require the two reads on different Chile
  days, or a minimum gap (open Q7).
- **Verify first:** how often the line fires today in `cfraser/server.log` on the home server (the user reads it).

### S7 — MetLife balance after the last paid cuota (`mortgageLenderStatementApply.ts`)

- **Shape:** the existing per-cuota comparison stays. Added: when the ledger has rows after the last paid
  cuota (a prepago) or the last paid cuota is not stored, compare `credit.balance_uf` with the ledger's
  newest `credito_restante_uf` on the read day; beyond `UF_TOLERANCE` → a difference in the same conflict
  (fails the step), or a keyed notification `mortgage-balance:<loan>` if a failed step every visit is too
  loud (open Q8).
- **Risk:** right after a payment the portal blanks the last-paid fields while the balance already counts it
  (seen 2026-11-11) — the newest-history-row fallback already handles that; the new comparison must use the
  same "which cuota is last" decision.
- **Verify first:** whether any loan has a ledger row after its last portal-paid cuota today.

**Cost of wave 2:** ~1 day. S2's migration is the riskiest part (logged table).

## 3. Wave 3 — I1, I2, I8: one nightly integrity task

One server task, **`ledger_integrity_check`**, beside the others in `server/src/ingestTasks.ts`, three
sections each with its own condition keys. Answers the task shape (`{task, ok, report, notices?,
problems?}`): findings go to `notices` (listed in the run message, step passing) and to keyed
notifications; `ok: false` only when the check cannot run. Touches:
- `server/contracts/src/tasks.ts` (`INGEST_TASK_NAMES` and the doc comment), `ingestTasks.ts`;
- `ingest/src/runner/atoms.ts`: a `serverTaskAtom("ledger_integrity_check", …)` with a DAILY form and a
  stored label of its own (labels are stored state; `atoms.test.ts` pins them unique), `needs` on what the
  nightly writes (`broker-movements`, `checking-lines`, `card-lines`);
- the unit that runs it in `server/contracts/src/runUnits.ts` (`DAILY_POLL_UNITS`, stage `close`) and the
  daily runner's declaration (`LanePlan` refuses a unit not in the table), with `lanes.test.ts` /
  `runRequest.test.ts` following;
- `ingest-protocol.md` «Server tasks», `ingest-sources.md` where the nightly's steps are listed.

- **I1 units ≥ 0.** For every account whose holding is units (stocks, coins, fund cuotas, AFP/AFC cuotas;
  `accountHolding(id)`), one ordered scan of its unit rows (`unitsDeltaForAccountMovement`, transfer legs
  through `transferToLegUnits` / `transferFromLegUnits`), splits applied; the first day the running units go
  below −1e-9 is a finding. Keyed `negative-units:<account>`, resolved when the scan is clean. Per-broker
  groups (`equityBrokerHoldings`) too: a sale at one broker of shares bought at another is a finding of its
  own (`negative-units:<account>:<cash account>`). Cost: one query of unit rows, linear.
  **Verify first:** the wider search for an existing guard (§0); run it report-only once — historic
  oversells, if any, are data fixes before the alarm goes live.
- **I2 cartola anchor.** For every cartola account: `getCartolaDerivedAnchor` = `storedCheckingLedgerAnchor`
  (`checkingCartolaBalances.ts`), else keyed `checking-anchor:<account>`. Cost: the import-time guard's own
  functions, one call each. **Verify first:** their exact signatures and that the derivation is
  side-effect free (no `ensure…` writes).
- **I8 links.** `PRAGMA foreign_key_check` (cheap; any row is a finding, key `foreign-keys`) and the
  text links: every `purchase_key` stored in a link table resolves to its movement or card line. Files
  holding `purchase_key` include `ccFacturadoFinancingLinksDb.ts`, `checkingRestatementIdentity.ts`,
  `merchantExpenseNotes.ts`, `recurringLineNames.ts`. **Verify first:** list every table with a text key
  that names a row elsewhere and its format; the resolver must be the one the readers use (no second
  parser).

Exit: findings are keyed notifications (they stay open until fixed); the step itself fails only when the
task cannot run. Dry run reports only. **Cost:** ~1 day. **Risk:** findings on day one from history —
hence the report-only first run.

## 4. Wave 4 — S3: Fintual's peso balance

- **Shape:** a second entry in the `broker.balances` send, currency `clp`; the server side already handles it
  (`brokerBalances.ts`: `pesosOrDollars`, `clpCashBalanceClpAt`, the Fintual CLP account via
  `brokerAdapter("fintual").cashAccountId("clp")`). Same streak, key `broker-balance:<account>:clp`.
- **Files:** `ingest/src/fintual/walletBalance.ts` (the decoder allows only USD today: add a peso decoder
  for its own field rather than loosening the dollar one), `importWalletMain.ts`.
- **Risk:** a peso deposit received but not yet converted (`stocksDomesticBankDeposits` without
  `forexOrder.executedAt`) — which side counts it while in transit decides whether the ledger can agree;
  a peso-side list reconcile does not exist (differences are notify-only).
- **Verify first:** capture the query that states the peso balance (the field name comes from a capture
  only); compare it by hand with the Fintual CLP ledger over a few days with a deposit in flight.
- **Cost:** half a day after the capture.

## 5. Wave 5 — I3, I4: history guards

- **I3 card history.** A nightly server task `card_history_check`: for every closed facturación, the owed
  walk at its close (`ccOwedByCurrencyAtYmd` per stream) = the statement's printed saldo per currency, and
  billed cuotas = `cuota_a_pagar` (port `server/scripts/verify-cc-billed-cuotas.ts` into `server/src/`, the
  script then calls it). Keyed `card-history:<account>:<billing month>`. **Risk:** known by-design
  differences (a nota-cancelled plan) — they need a structured marker on the row, never a skip list in
  code. **Verify first:** run the existing script on every card; record which differences are by design
  and whether a column already says so. **Cost:** 1–2 days.
- **I4 series identity.** After each warm (`dashboardCacheWarmer.ts`), for each core unit: on every past
  day of the daily series, Σ buckets = net worth, and the net-worth card = the series' last point. Runs
  on the warmed payloads (no rebuild), in slices like the warm itself. Keyed `series-identity:<unit>`.
  **Risk:** event-loop holds on the demo (keep it off there or slice it); float tolerance per unit
  (`zeroCloseEps(unit)`). **Verify first:** that the warmed bundle carries both series at full length.
  **Cost:** 1 day.

## 6. Wave 6 — S4, S5: Racional

Both need a reader the scheduled crawl does not have: Racional states `cashInAccount` / `buyingPower` and
holdings only in a home server function a supervised `--capture` has received; the crawl reads labels only.

1. Capture the function's answer (supervised `fetch:racional -- --capture` on the server), keep it in the
   captures folder, and write a decoder that throws on any changed shape.
2. **S4:** send `broker.balances` broker `racional` (the contract and `brokerBalances.ts` already accept it;
   `brokerAdapter("racional").cashAccountId`). **S5:** send `broker.holdings` broker `racional` (wave 1's
   kind), with the Racional cash account as the group (`equityBrokerHoldings` already separates brokers).
3. No list reconcile at first: Racional's movements come from the crawl, which already runs when mails
   nudge it; a difference could set the crawl's decision (`racionalFetchDecision`) instead — open Q9.

**Risk:** the passkey/liveness session (a reader that needs a supervised login is not unattended).
**Cost:** 1–2 days after the capture.

**Built 2026-12-15, unattended.** A look at the live app on 2026-12-15 settled Q9: the home asks its server
for the cash and the positions whenever it is opened from the app's menu, as «Movimientos» does, so the
scheduled crawl (on its kept session) reads them with no person. The positions step (`openHoldings`)
goes «Movimientos» → «Inicio» and decodes both answers (`holdingsRead.ts`, shapes seen that day; any other
shape throws); `import:racional-movements` sends the newest staged read as `broker.balances` and
`broker.holdings` after the movements. The check runs only on nights the crawl runs; no list reconcile.

## 7. Not planned here

S8 (pending buys), S10 (payslip deductions vs credited contributions), S11 (statement minimum and due
date), I5 (cache canary), I6 (P/L identity), I7 (unexplained rows) stay in `docs/invariants.md` §2 for a
later plan; S9 rides with S2.

## 7b. Wave 7 — the §7 items, read against the code on 2026-12-15

- **S10, built** as a section of `ledger_integrity_check` (`contributionCredits.ts`): every salary
  payslip month whose AFP or AFC line deducted a contribution must have that month in
  `pension_contribution_periods` on an `afp` / `afc` account. Judged from the third month after the
  period (Previred's 13th, the AFP's price day and the certificate read) and from the fund's first
  credited month on file (older months were never read from a certificate). Keyed
  `contribution-credit:<afp|afc>:<month>`. The amount is not judged: an AFP ledger row nets a day's
  contributions with its commissions, so the deduction's pesos are not the row's (the income page's
  `pension_credited` check stays the place to compare them). A report-only run on the synthetic test
  database: 19 months, no finding. **Before merge:** a dry run of the task on a snapshot of the live
  database, to see which old months it raises (an employer change, a month the certificates never covered).
- **S9 rode with S2** (built: `unemployment-fund-month:<account>`, the newest credited month); S10 covers
  every older month.
- **S8, dropped.** Fintual's `pendingAssetBuysAmount` is kept in the balance read's `stated`, but the app
  holds no record of pending orders to compare it with: a buy is booked when its mail arrives. The figure
  already explains a balance difference for a person (it rides in the verdict).
- **S11, half by construction.** «Upcoming» takes a card's due date from the statement's `pay_by` (a
  derived one is marked «≈»), so the date cannot disagree. The minimum payment is parsed by no reader
  (neither the PDF parser nor the Santander JSON keeps it): the check needs a parser field first, in
  Python and the contract. Left for a later plan.
- **I5 cache canary, I6 P/L identity, I7 unexplained rows** need a design of their own (I5: which payload
  and unit each night, and the warm's event-loop budget; I6: whether the perf kernel builds P/L as
  Δvalue − flows, in which case it holds by construction like I4's «Σ buckets»; I7: a baseline for the
  real «sin explicar», which the demo takes from its story). Proposed as wave 8, after go.
- **I3's saldo half** still needs an identity proven on live data (a snapshot run of the owed walk
  against every stored printed saldo, measuring which differences are by design).

## 7c. Wave 8 — I5, I6, I7 (planned 2026-12-15, not built)

Read against the code on 2026-12-15. All three run where I4 runs or beside the nightly integrity task.
Never on the demo, and never under `BACKGROUND_JOBS_ENABLED=0`. Each one notifies through
`settleDifference`: a difference must stand for two reads before it notifies, it has its own key,
and it resolves when the figures agree again.

### I6 — the month's P/L, summed from days vs the monthly row (do first: cheapest, reads cached payloads)

**Built 2026-12-15** (`plIdentity.ts`, after the day's first full warm). It differs from the plan
below in these ways:
- **Cost.** The warm keeps only each day's packed % (`dailyPctSeries.ts`), not `pl`. So the check
  builds each group's full-history daily series uncached, reduces it to month sums at once, and
  yields between scopes. It runs once per Chile day, not after every warm. On the demo person it
  took 1,3 s cold over every scope and 54 ms once the history tier is warm.
- **Scopes.** Every Rentabilidad group (`rentabilidadGroupSlugs`) and every Pasivos group
  (`liability_group`). The first version left out every group holding a debt account; the probes
  had found:
  - The daily series took a new loan's or a card's **opening balance as a loss on its first day**,
    which the monthly rows count as borrowing. It showed on the Pasivos group pages' daily P/L (test
    person: −434.670 on a card's first day; demo person: the second mortgage, −163,9 M, and a card).
    **Fixed in its own commit** (`dailySeries.ts`): the day a debt enters or leaves a bucket, its
    balance is a flow — a card through `ccDerivedFlows` (a missing mark reads as nothing owed), any
    other debt by the step from or to no value.
  - **A debt member's first months differ by convention, and are set aside**: from the month of its
    first daily value through the month of its first monthly row. The monthly rows open a debt with a
    row that has no prior close. A mortgage's first row has P/L 0 while its days after the
    disbursement carry the UF move and interest (demo: 483.780 pesos on the second loan's first
    month). A card's first row carries its whole cost since its opening, so a card opened late in a
    month puts that month's cost in the next row while its days keep it in its own month (demo: the
    euro card opened on 2025-05-25, its May cost 8.257 pesos in June's row). Both cost sides agree
    (`ccFinancingCostByDateInUnit` summed over the days = `ccFinancingCostBetweenInUnit`).
- **Probe results** (per-account and per-group, test person and demo person, CLP / USD / EUR): every
  account and every group agrees to 1e-9 outside a debt member's first months. With the Pasivos
  groups in, the demo person checks 1 980 months per unit (1 707 before) in 1,8 s cold.


**What holds by construction.** Every P/L in the app is `periodPl` (`perfKernel.ts`), that is
Δvalue − flow: the daily series per day (`dailySeries.ts`), the monthly rows (`accountPerformance.ts`,
`groupMonthlyPerfConsolidation.ts`) and the short horizons. So "P/L = Δvalue − flows" cannot fail
inside one builder. That is the same situation as I4's «Σ buckets», which is why that half was dropped.

**What can still fail.** The two grains build their flows separately:
- the monthly row's `netFlow` comes from the month's deposit events per account;
- the daily series' `accFlows` comes from the same events, bucketed by day on the series grid.

For a closed month, Σ of the daily `pl` over the month's days equals the monthly `nominal_pl` exactly
when:
- the two month-end values agree, which I4 already checks for net worth and the invested line; and
- the two flow sums agree.

So once I4 holds, an I6 difference isolates the flows side: an event counted on one grain and not the
other, a flow dated outside its month on the grid (the bank posting day, forward-posted rows), or a
transfer leg bucketed on its settlement day (the ±X couplet that `loadTransferLegSignedFlowEvents`
avoids).

**Check.**
- *When:* after each full warm, beside I4 (`seriesIdentity.ts`), reading only cached payloads, for
  every warmed unit.
- *Inputs:* the net-worth group's consolidated monthly rows (the period-returns payload's monthly
  input) and the group daily series that Rentabilidad chains (`rentabilidadDailyWarm.ts`).
- *Scope:* every closed month the daily window fully covers.
- *Tolerance:* the month's day count × `zeroCloseEps(unit)`, because each daily P/L is rounded to the coin.
- *Key:* `pl-identity:<unit>`. The body lists each month that differs, with both figures and their
  difference.
- *Drill-down on a finding:* the same comparison per member account (`monthlyPerfForAccountId` against
  the account's daily series) names the account. It runs only on a finding, so the usual cost stays
  one read of two cached payloads.

**Verify first.**
- On the test database: the per-account daily `pl` must sum to the monthly row's `nominal_pl` for every
  account kind. Cards are the risky case: `cardPeriodLegs` derives the flow from the owed balance, so
  check whether the daily series does the same.
- Any account kind where the two grains differ by design (a card, the mortgage, a month-precision
  account) is listed and excluded *in code with its reason*, never by tolerance.
- Then do a dry run on a snapshot of live data.

**Cost:** milliseconds (two cached payloads). **Risk:** low.

### I7 — «sin explicar» stays explained (second)

**Built 2026-12-15, dormant** (`flowsUnexplained.ts`, section `unexplained` of `ledger_integrity_check`).
It differs from the plan below in these ways:
- **Shared rule.** `unexplainedKnownCostsByMonth` / `unexplainedFlowsByMonth` hold the two known costs;
  the demo invariant (`checkCashExplained`) now reads them, so both judge by one rule.
- **Cartola gate.** A month is judged once every cartola account (checking, cuenta vista) has its
  cartola import (`checking_cartola_imports`), counting from the account's first cartola on, as the
  import-sync matrix expects them: an account with none (the synthetic person's cuenta vista) asks for
  nothing. Not the late-document day: the matrix build reads the document folders, and the stored
  import is what says the month's rows are in.
- **One read decides.** Like the other integrity sections, a finding notifies at once and resolves
  when no longer found. The plan's two-read rule guards against a source that lags the app; here the
  month is judged only once its cartolas are in, so a second read would show the same figure.
- **Start month.** `UNEXPLAINED_FLOWS_START_MONTH` is null: the section judges nothing. Step 1 is the
  user's: on the home server, on a snapshot copy, run
  `NW_TRACKER_TEST_DB=<copy> BACKGROUND_JOBS_ENABLED=0 npx tsx scripts/report-unexplained-flows.ts`
  (from `server/`, once this branch is on `main`). It lists each month's «sin explicar», cash fx, known
  costs, residual, whether its cartolas are on file, and the earliest month from which every judged
  month is within the tolerance. The chosen month (and the tolerance, 1.000 pesos unless the report
  shows a by-design residue) is then written in code with the report's date.
- **Probes** (`report-unexplained-flows.ts`). Test person: 19 closed months, every cartola on file,
  every residual 0. Demo person: 130 closed months, every cartola on file, worst residual 4 pesos.

**What the figure is.** `flowsOverview.ts` already computes, per month:

`cash_unexplained = cash_change − (savings − deposits + card_spent − card_paid + cash_fx)`

It is shown in the app and never forced to zero.

**What the demo does.** The demo holds each month to a known residue (`demoData/invariants.ts`,
`checkCashExplained`), with two parts:
- the bank's spread on conversions between two checking accounts;
- the half spread on dollar flows the legs count at the day's mid while the dollars are held at the
  sell rate.

Both parts are computed from movements and the app's own rates, not from the story. So the same code
applies to real data.

**Check.**
- *Shared code:* move the known-cost computation to a shared module (`flowsUnexplainedKnownCosts.ts`).
  The demo invariant and the real check then read one rule.
- *Where:* a new section of `ledger_integrity_check`, `unexplained`.
- *What it judges:* each closed month's residual in pesos, i.e. `cash_unexplained` minus the known
  costs.
- *When a month is judged:* only once every cartola account's cartola for that month is on file (the
  import-sync coverage, the late-documents rule: the 25th of the following month), and only from a
  start month on.
- *Notify:* when |residual| > tolerance, after two reads.
- *Key:* `unexplained-flows:<month>`.

**Baseline (the open part).** Real history holds months the pipeline rebuilt (MACH from mails, early
cartolas, months before the dollar account existed), and their residue is not known.
- Step 1 is a report-only run on a snapshot of live data, on the home server, listing the residual
  per month.
- The user then picks the start month (the first month after which every residual is rounding) and the
  tolerance. Recommendation: 1.000 pesos, as on the demo, unless the report shows a by-design residue.
- Both are stated in code with the report's date. No stored table is needed: a month's verdict comes
  from the overview at read time, and the two-read rule lives in the section's open keys.

**Cost:** one flows-overview build in pesos (already warmed) plus the movement scan the demo invariant
does (seconds on the real data). **Risk:** medium. The baseline decides whether the check is quiet.

### I5 — cache canary (last; the heaviest)

**Built 2026-12-16, logging only** (`cacheCanary.ts`, `scripts/cache-canary.ts`). It differs from the
plan below in these ways:
- **When.** Not right after the daily snapshot: the snapshot is the first backup tick of a Chile day,
  minutes after the rollover dropped every cache that bakes in «today», so the cached side would be a
  fresh rebuild and the canary would mostly repeat I4. It runs at 23:20 Chile instead, when the
  caches have lived a whole day of writes, with a snapshot of its own (`createDbSnapshot` into
  `server/data/cache-canary/`, emptied every night, outside snapshot retention and `cfraser/`).
- **The served side.** The server reads the payloads through their cached getters. A live tick drops
  the home bundle and the daily overview whenever a held price moves (coins move all night, and the
  warmer does not rebuild on ticks), so a cache-only read would miss most nights; a rebuild on a miss
  stands on what survives every tick — the history tier and the mark store, the layers the canary is
  for. The verdict says whether each payload was cached or rebuilt (`peekAggregationCached`). A
  server up less than 3 hours is inconclusive: its caches are no older than a cold build, so an
  agreement would prove nothing.
- **What is compared.** The home bundle's monthly overview and Inversiones class combo before the
  current month, and the overview-daily window (1 096 days, the home page's) before today: every
  numeric field of every point, money to two of the unit's coins, fractions to 1e-9. The plan's net-worth
  consolidated rows are replaced by the Inversiones consolidation the combo is built from: it is what
  the home bundle caches.
- **Same state on both sides.** The change log's head is read before the cached side and after the
  snapshot; the child reports its own head and day. Any difference makes the night inconclusive: no
  verdict, never a mismatch.
- **Verdicts.** Every night logs its verdict, with the server's uptime and which payloads were cached. A conclusive difference notifies (`cache-canary:<unit>`,
  one read decides: the night compares one exact state, so a second read adds nothing; an agreeing
  night resolves it) only once `CACHE_CANARY_NOTIFIES` is on. That waits for clean nights on the home
  server, since by-design differences between a warm and a cold build can only be found on real data.
- **Positive control** (`cacheCanary.test.ts`): a past movement written on the server's own
  connection, its change-log rows deleted. The cached figures stay as they were, a cold build moves,
  and the comparison reports the daily net worth. A write through the app leaves it quiet.
- **Probes** (`runCacheCanary` end to end, snapshot and child included). Test person: 13 560 figures
  per unit, every unit equal, about 0,8 s a night. Demo person: 16 044 figures per unit, every unit
  equal, about 4 s a night; the cold child alone 3 s, about 400 MB resident at its peak.
- **Still to measure on the home server:** the child's wall time and peak memory on a copy of the live
  database (`/usr/bin/time -l` on `scripts/cache-canary.ts`, its header says how).


**What it catches.** A cached payload that a missing invalidation left stale: the cache families and
change log (`cacheRegistry.ts`), the history-tier memos, and the per-account mark store
(`markSeriesStore.ts`). I4 catches one kind of this (the mark store against direct marks); I5 catches
the rest by comparing against a build that starts with nothing cached.

**Where the fresh build runs.** In a child process, not in the server, for two reasons:
- an in-process fresh build would have to bypass every memo layer, and only some families have
  `bypassInTransaction`;
- a cold build is the boot warm's size (60–79 s on the home server), which the event-loop budget
  («Requests go first», `warmSlicer`) does not allow in one go.

The demo-market publish already runs its loader in a child process on a scratch database, so there is
precedent.

**Sequence, once a night, right after the daily snapshot:**
1. In the same tick as the snapshot (no write in between), the server serializes the **past-only part**
   of the payloads it holds cached for tonight's unit (rotating CLP, USD, EUR, one a night):
   - the monthly overview points before the current month;
   - the overview-daily window's days before today;
   - the net-worth group's consolidated monthly rows of closed months.

   It writes these to a scratch file with the snapshot's name and the change log's head id. Live
   quotes and today's rates touch none of them.
2. It starts a child process (`scripts/cache-canary.ts`) with `NW_TRACKER_TEST_DB` set to a **copy** of
   the snapshot under `server/data/` (never the live file; the same code, so no migration is pending)
   and `BACKGROUND_JOBS_ENABLED=0`. The child builds the same payloads cold at the same `today` and
   writes the same serialization.
3. The server compares the two at the unit's two coins (the I4 tolerance), deletes the copy, and
   settles `cache-canary:<unit>`. A difference notifies after two nights (one per unit rotation, so the
   streak is kept per unit). The body names each payload, date and line that differs.

**Verify first.**
- On the test database, mutate a past movement through a raw SQL write that skips the change log.
  The canary must report it (the positive control).
- A normal write through the app must leave it quiet.
- Measure the child's wall time and peak memory on a copy of the live database on the home server.

**Cost:** one cold build a night in a separate process (about a minute), plus one copy of the database.
**Risk:** medium. Equality has to hold exactly on past days, so any by-design difference between a warm
and a cold build (a memo that legitimately keeps an older rate) must be found and stated in code first.

### Order, and what this wave adds to `docs/invariants.md`

The order is I6, then I7 (the report first, then the check after the user picks the start month), then
I5. Each one marks its row in `docs/invariants.md` as built and adds its key to AGENTS.md's condition
key list.

Open questions, each with its recommendation:
- **I6 units:** every warmed unit, or pesos only? Recommendation: every unit, as I4 does. A flow
  converted at a different rate on the two grains shows only in a foreign unit.
- **I7 start month and tolerance:** decided after the report: 2026-04 (report of 2026-12-16 on that day's snapshot), 1.000 pesos.
- **I5 rotation:** one unit a night, or all three? Recommendation: one a night, to keep a third of the
  memory and time; a stale entry usually shows in every unit.

## 8. Open questions for the user, with recommendations

Each question is followed by the recommendation (2026-12-15); the user's answers decide.

1. **S1 kind:** a new `broker.holdings` kind or judging a flag on `broker.positions`?
   **Recommended: the new kind.** `broker.positions` runs before the mails and registers symbols; a flag
   would give one kind two meanings, and a mistaken flag would raise false alarms. A separate kind keeps
   each read single-purpose and mirrors `broker.balances`.
2. **S1 tolerance:** start at 1e-6 shares and tighten later, or require 1e-9 from the start?
   **Recommended: 1e-6 first.** Mails and Fintual print 9 decimals, but units are floats and splits multiply
   by a ratio; 1e-9 risks a day-one alarm for float noise. The exact diff is stored: after a month, tighten
   to 1e-8 if every read sits below it. One report-only run before the alarm goes live (§1.9).
3. **S1 write gate:** the relaxed gate for trades and dividends, or cash-gated writes only (shares-only
   differences notify-only)?
   **Recommended: the relaxed gate, shipped second.** Without it a dividend plus its reinvestment can never
   be booked (cash agrees, nothing is written). The per-symbol shares proof (§1.6 item 3) undoes any
   booking that does not make the shares agree. Ship it after a week of S1 running notify-only, so the real
   differences are seen before anything writes.
4. **Units restatement:** when the list's fill states other shares than a mail-booked row, report or restate?
   **Recommended: report only for now.** Restating changes the row's value history and its tax lots, and
   overrides what the mail stated. Fintual's fill is better evidence than the mail, so restating may be right
   later; if differences turn out frequent and always rounding, add it then, limited to mail-written rows.
5. **Split hint:** report a near-whole ratio, or also book the split?
   **Recommended: report only.** A ratio is a guess; a split must be booked on its day, across every broker
   holding the stock, and agree with the price history (`equitySplits.ts`). Booking it from a ratio alone
   breaks fail-fast; splits are rare enough for a person to enter.
6. **S2 band:** compare the AFC in cuotas with a band of ~0,05 %, or another threshold?
   **Recommended: cuotas, with the band sized from data.** First confirm which day's valor cuota the AFC's
   saldo uses; then set the band at about two months of the commission drift measured in the stored reads,
   so a missed contribution (a whole month's cuotas) stays far outside it. A fixed 0,05 % chosen now is a guess.
   **Decided 2026-12-20:** the saldo is priced at the valor cuota of the second Chile business day before
   the read (`afcSaldoPriceDay`); the band is 0,25 % — the true-ups on file are 0,133–0,137 % per
   four-month period, and the longest normal stretch without one is a period plus the mail lag (~0,19 %).
7. **S6 cadence:** two reads on different Chile days, or a minimum gap of hours?
   **Recommended: different Chile days.** The poll runs often; two reads minutes apart prove nothing (the
   mail-lag argument). At most one alarm a day; the in-transit exemption stays.
8. **S7 exit:** a failed step on every visit, or a keyed notification?
   **Recommended: a keyed notification** for the new balance comparison. A hand-entered prepago the portal
   has not caught up with would otherwise fail every visit until it does; a notification stays open and
   resolves itself on agreement. Differences inside the portal reading keep failing the step, as today.
9. **S4/S5:** a periodic supervised capture of the Racional home function, or wait for an unattended read?
   **Recommended: wait for an unattended read.** A check that needs a supervised capture runs when someone
   remembers, and a rarely run check gives false comfort. If the crawl can never read these figures, run the
   comparison by hand at each supervised login, outside the nightly.
10. **Wave 3 exit:** keyed notifications with the step passing, or fail the nightly step while a finding is open?
    **Recommended: keyed notifications, step passing.** The findings concern history; tonight's run does
    not make them worse, and a step failing every night until old data is fixed would make a red nightly
    mean nothing. The step fails only when the check cannot run; one report-only run first clears history.
