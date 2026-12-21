# «Últimos movimientos» flow-first: every movement, one row per flow

Status: plan (2026-12-21). Nothing built.

## Goal

«Últimos movimientos» becomes the one feed of what reached the app: every expense line it lists
today, plus every movement on any account (trades, dividends, AFP and AFC credits, fx exchanges,
transfers between own accounts, broker cash moves). It takes in every row of the home «Flujos de
patrimonio» table, which stays on home unchanged as the searchable all-accounts history (decided
2026-12-21: the two overlap on purpose — one is the newest arrivals, the other the filterable
ledger).

Unchanged rules (expenses.md «Últimos movimientos»):

- **The order is the write stamp alone** (`flow_first_seen`: `first_seen_at`, then
  `first_seen_seq`, then id; unstamped rows after every stamped one, by day). A movement recorded
  days after its date (the AFP credit of 2026-12-16 written later) still lands on top.
- **A row shows its official date** (`on`). The stamp only sorts. No date logic changes.
- **Market P/L is not a row.** Nothing without a flow is listed: a price move has no flow.

## Today

Three builders, concatenated and ranked by stamp (`latestMovementRowsKeyed`, `latestMovements.ts`):

| Kind | Source | Ranked by |
|------|--------|-----------|
| `expense` | «Total»-mode `buildFlowsExpenseLines` lines (`listedAsLatestMovement`) | the line's flow |
| `card_payment` | `pago_tarjeta` transfers into a card master (`latestCardPayments.ts`) | the movement's flow |
| `income` | `cachedFlowsIncome` (checking credits + hand-entered income) | the movement's flow; manual income has none |

Home «Flujos de patrimonio» (`buildGroupFlows(net_worth, …, { excludeSpending })`, `flowsApi.ts`):
every movement of every net-worth account. A movement between two accounts on the page shows
once, from its origin. Checking movements whose every line counts as spending are left out
(`checkingSpendingMovementKeys`).

**The two lists share more than card payments.** These rows appear in both today:

- card payments (an internal transfer in the flows table);
- income credits on checking (a deposit row in the flows table);
- checking lines the Expenses page lists but doesn't count: own transfers, «no cuenta», deposits
  into investments (expense lines in one, movements in the other).

Concatenating the flows table onto the latest list would list each of these twice. So the merge
needs one identity, and the flow is it: expense lines, card payments, checking income and
movements all carry a `flow_id`, and the stamp already belongs to the flow.

## Design: rank flows, then dress each one

1. **Candidates.** Collect every listable flow from four sources, each giving zero or one
   *presentation* per flow:
   - card payments (`card_payment`);
   - income (`income`);
   - expense lines that pass `listedAsLatestMovement` (`expense`);
   - **new:** every movement on any account (`movement`), from `listAccountMovementsForApiBulk`
     over all accounts, with an internal transfer folded to one row from its origin (the
     `assembleFlowRowsRaw` rule).
2. **One row per flow.** When several sources present the same flow, the most specific one wins:
   `card_payment` > `income` > `expense` > `movement`. A `movement` row appears only for a flow no
   other source lists. A flow presented twice *by the same source* is a bug: throw, naming the flow
   (for example two expense lines on one flow). Check first: card-to-card facturado shows both card
   lines today, which must be two flows.
3. **Rank.** The existing comparator (`latestMovementOrder.ts`) over the flows' stamps, unchanged.
   Hand-entered income (no flow) keeps its own key and ranks as unstamped, as today.
4. **Window.** The newest 100, `has_more` as today. `arrival_key` stays `flow:<id>`.

Every movement has a flow (the `flow_movements_ai` trigger). A movement without one throws: no
fallback key.

### The new `movement` row

`kind: "movement"`, `on` = the movement's `occurred_on`, `movement: LatestLedgerMovement`:

- the accounts (origin → target, as the flows table prints them: «ANT → Fintual USD»,
  «→ UNO-A»), with each account's bucket;
- the type (the flows table's `flow_type` label: «Venta acciones», «Dividendo», «Depósito CLP»);
- the shown name (`withShownNames`: the same name rule as the flows table);
- the amount native and in the display unit (the expense rows' `formatLineAmount` shape), and the
  counter leg for an fx exchange («$X → US$Y»);
- `units_delta` where a holding moves (shares bought or sold).

Built in the server payload; the client only draws (GUIDELINES «The server computes display
shapes»).

### Direction

`direction` keeps its three values. One new field, `neutral_tone: "in" | null`, colours a neutral
row's icon green when cash comes back into an own account from something else the user owns.

| Movement | `direction` | `neutral_tone` |
|----------|-------------|----------------|
| Deposit into an account from outside (AFP/AFC credit, a salary into checking that isn't already `income`, a state bonus) | `in` | — |
| Withdrawal to outside | `out` | — |
| Dividend (equity → cash) | `in` | — |
| Stock sale (equity → cash), coin sale, fund redemption | `neutral` | `in` |
| Stock buy, DRIP reinvestment, fund subscription | `neutral` | null |
| Transfer between own accounts, fx exchange | `neutral` | null |
| Mortgage payment | `out`, `pays_debt` (like a card payment from a bank) | — |

Expense, income and card-payment rows keep their direction rules (`expenseLineDirection`,
`cardPaymentDirection`). The table is decided per `flow_kind` in one function, never by note text.

## Phases

**F1 — server: flow identity and the `movement` source.**
`latestMovementRowsKeyed` builds the candidates map keyed by flow, applies the precedence, then
ranks. Add the `movement` source and its direction function. Contracts: the `LatestMovementRow`
union gains `movement`, plus `neutral_tone`; bump `DTO_SCHEMA_VERSIONS.latest_movements` and
`API_VERSION` (a client that doesn't know the kind would misdraw it). The part cache
(`dashboard.page_bundle|part|latest_movements|…`) already drops on movement writes through the
change log. Check that the warmer step's time stays flat: the movements bulk read is one query,
but the internal-transfer fold walks every account.
Tests (synthetic fixtures, prefixed): a trade, a dividend, an AFP deposit, an own transfer and an
fx exchange each list once; a card payment and a checking income list once under their own kind,
not as `movement`; a movement stamped after its date ranks by the stamp and shows its date;
precedence for a flow two sources present; a throw for a flow one source presents twice.

**F2 — client: draw the `movement` row.**
In `LatestMovementsTable` / `CreditCardExpenseLinesTable`: the account pair, the type tag and the
amount (with units for a trade), on desktop and mobile in the same edit (GUIDELINES «Parallel
renderings»). The neutral icon takes a green variant for `neutral_tone: "in"`. Copy in
`master.json` (es + en). The ⋯ panel opens the movement's evidence, like a card payment's. The
arrival animation and the two-step window need no change (rows are rows).

**F3 — docs and demo.**
expenses.md states the new sources, the precedence and the direction table. The demo's generated
data should show at least one trade, dividend and pension credit near the top. The demo invariants
(`demoData/invariants.ts`) that read the latest list count the new kind.

## Decided (2026-12-21)

1. **Buys** are plain `neutral` (no tint). Only a sale gets the green neutral.
2. **DRIP pairs** list both rows (the dividend `in`, then the buy `neutral`): both are real
   ledger movements.
3. **Unstamped tail:** no change. Stamped rows fill the 100-row window.

4. **The home «Flujos de patrimonio» table stays** on home as it is (filters, every page of
   history, `exclude_spending` unchanged). Its rows also appear in «Últimos movimientos»; that
   overlap is accepted.

## F1 as built (2026-12-21)

- **The three existing sources stay as they were**; the `movement` source fills in around them.
  A ledger movement lists only when no expense line (listed or not: cuota and split lines count,
  so a plan's cuota never brings its movement in), income credit or card payment owns its flow.
  So there is no precedence table: the owned-flow set is the precedence.
- **Mortgage cuota and prepago legs (`loan_payments`) are left out**, not shown as «out, pays
  debt»: the cash already lists as its card or checking expense line, and the property leg is an
  equity mark.
- **Ledger anchors (`cartola_anchor`) are left out**: an opening balance is not a movement.
- **A movement with no rate into the unit throws** (`convertFlow`), like every other flow read.
- The order log labels `movement` rows.
- Tests: `server/src/latestLedgerMovements.test.ts` (synthetic accounts: a pension credit, an own
  transfer, a sale, a dividend, a late-written fee and an anchor; the direction table).
  An fx exchange and a card payment are covered by the direction table and the owned-flow rule,
  not by fixtures of their own.

## F2 as built (2026-12-21)

- `LedgerMovementRow` (`client/src/components/dashboard/LatestMovementsTable.tsx`) draws the row in
  the expense rows' grid, one rendering at every width (the list has no separate mobile table).
  The origin is the account icon of the account it moved on (a transfer: its origin); the pill is
  the flows table's `flow_type_name`; the vendor cell is «from → to» (or the account) with the
  movement's name as its note; the amount is unsigned in its own currency (converted in the unit
  beside it), «+» on money in, the units it moved as a superscript.
- `neutral_tone: "in"` draws the neutral arrows in `--positive` with their own tooltip
  (`dashboard.latestMovements.direction.neutralIn`).
- **No ⋯ panel:** a ledger movement has no evidence lines of its own to open (a card payment's
  panel lists its PAGO and paying lines). Revisit if a movement ever carries lines.
- **Done (2026-12-21):** the type is no longer the server's Spanish text: rows carry
  `flow_type_name` (key + currency codes) and both lists word it in the UI language
  (`flowTypeNameText`; `latest_movements` v12, API version 14).
- Test: `client/src/components/dashboard/LedgerMovementRow.test.ts`.
