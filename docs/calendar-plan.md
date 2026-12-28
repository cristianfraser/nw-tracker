# Calendar: what is coming up, by date

Status (2026-12-01): C0, C1 and C2 are built (the calendar page, pending arrivals, arrivals and the expected salary on the calendar and the home tile); C3–C5 are not. 2026-12-02: C6a is built (past events of the month in progress stay on their day, status `done`, DTO v8; §2.8); C6b (past months) is not.

The page's layout (§2.6) was redesigned on 2026-12-01 as month rows: each month its grid (`MonthGrid`, shared with the Expenses calendar) beside its days, three months asked first and the rest of the horizon when scrolled to; events carry `color_rgb` (DTO v4). Mockups: `docs/mockups/calendar-mockups-round2.html` (R1). Payments made stay on their day (DTO v5, `paidEvents` in `calendarEvents.ts`): in the month in progress a past day carries each card payment, loan payment, gastos comunes / contribuciones bill and declared payment on the day it was made (status `paid`, outside «to pay», summed in the month's `paid_total`); they still leave «Upcoming». Later facturaciones' cuotas are on the calendar too (DTO v6, `laterCuotaEvents`): for each facturación after a card's open one, the cuotas already scheduled to bill in it, on its pay-by, as an estimated `card_payment` with detail `cuotas_only` (the card group lanes' rule; never on the closed or open facturación, whose amounts hold their cuotas). The same figure is that facturación's close amount (`cardCloseEvents`, detail `cuotas_only`, never in a total), as the open close carries its bill so far; a later close with no cuotas has no amount.

Goal: one page that shows what is coming, by date — payments due (card facturaciones and their
pay-by, mortgage cuotas, bills, declared payments), card closes, Chile bank holidays, the expected
pay day, and **money already asked for that has not arrived** (a requested Fintual retiro: «$X from
<goal>, expected on the Nth»). The same events feed the home «Upcoming» tile, so the two
cannot disagree.

## 1. What exists today

### 1.1 Payments due

| Surface | Builder | Shape |
| --- | --- | --- |
| Home «Upcoming» (`UpcomingPaymentsPanel.tsx`) | `buildUpcomingPayments(today, unit)` in `server/src/upcomingPayments.ts`, served as the page bundle's `upcoming_payments` (schema 9) | `months[] { pay_month, total (unit), items[] }` over `UPCOMING_PAYMENTS_HORIZON_MONTHS` (6). Item: `key`, `kind` (`card` \| `mortgage` \| `hoa` \| `contribuciones` \| `recurring`), `name`, `due_iso`, `due_kind` (`by` \| `on`), `amount` (`Money`, own currency), `amount_in_unit`, `bounds` (mortgage min/max), `estimated`, `overdue`, `due_soon`, `detail`, `route_path`, `card` (the facturación row: close ISO, `close_observed`, `pay_by_source`, open / provisional flags, `billed`, `owed` by currency). Plus `automatic_recurring[]` (card-charged declared payments: paid / overdue / upcoming, never listed as due). |
| Card rows inside it | `buildDashboardCcUpcomingPayments()` (`dashboardCcUpcomingPayments.ts`) | Per active card: the open facturación and the latest closed one, each with what it still owes. Rows owing nothing are omitted. |
| Card group «Upcoming payments» (`CcUpcomingPaymentsList`) | `ccGroupLanes.ts`, `GET /api/portfolio-groups/:slug/cc-lanes?unit=` | `upcoming_months[]` with `by_card[]`: the same two rows per card **plus every later facturación's cuotas on its pay-by** (from the card payload's «Cuotas por facturación»). Lanes also carry `events[]` (`close` \| `pay_by`, dated, with the bill so far). |
| Liabilities «Upcoming payments» (`LiabilitiesUpcomingList`) | `liabilitiesGlance.ts` | The lanes' `by_card` plus `mortgageUpcomingMonthsByLoan(today, unit)` (the home panel's mortgage items, by loan). |

Sources inside `buildUpcomingPayments`: `mortgageUpcomingItems` (every cuota from the next unpaid,
on its best UF day, at the usual pace; fixed only when a lender quote is stored and equals the
minimum), `hoaUpcomingItems`, `contribucionesUpcomingItems`, `recurringSection`
(`recurring_payments`, matched in `recurringPaymentMatch.ts`). All items are collected into one
array and then grouped by `groupUpcomingByMonth`; an item leaves once paid; an unpaid one past its
date is `overdue` and sits in the current month.

Not in any upcoming surface today:

- **Utility bills.** `utility_bills` (migration 244) stores each electricity / gas / water /
  internet bill at mail time with `due_on`, `amount` and `settled_at`. Only `hoa` statements reach
  «Upcoming». An unsettled bill with a future `due_on` is a dated, fixed payment the app
  already knows.
- **Later facturaciones' cuotas** are on the card group and Liabilities pages but not on the home
  tile (which shows what is owed now, two rows per card).

### 1.2 Card closes

`ccBillingCloses.ts`: `closeEvidenceForBillingMonth` (statement → feed SALDO INICIAL → announced
«próximo período» → estimate from the latest known close day), `closeDateForBillingMonth` for
displayed and projected months, `close_date_source` on facturación rows, `close_observed` on the
upcoming row. The lanes already emit the open facturación's close as an event with the bill so far.

### 1.3 Expected pay day

`incomeRegimes.ts` `expectedPayDay(month)` = `lastChileBankDayOfMonth(month)`
(`checkingCartolaMonthBounds.ts`). `currentMonthIncomeProjection(today, incomeLines)`
(`incomeProjection.ts`) returns, for the month in progress only, one item per employer:
`expected_on`, `late`, `net_received`, the simulated payslip (gross / deductions / net) and
`errors[]`. It is served on the flows overview as `income_projection` (in the unit, via
`incomeProjectionInUnit` in `flowsOverview.ts`). Past months hold what happened; future months
project nothing.

### 1.4 Bank days and holidays

`marketHolidays.ts`: static sets, `isChileHoliday`, `isChileBusinessDay`,
`prior/nextChileBusinessDayYmd`. **`CHILE_CLOSED_YMD` lists 2025 and 2026 only, dates without
names.** Every forward estimate that crosses into 2027 (a derived Santander pay-by, January's pay
day, a retiro's settlement day) already depends on it; the rule in cards.md says the table «must
cover the years a forward estimate needs». Today is 2026-12-01, so this is due regardless of the
calendar.

### 1.5 Documents and runs

- `lateDocuments.ts` / `documentLateDays.ts`: a cartola is late from the 25th of the next month, a
  card statement from the 7th (`documentLateOn(kind, month)`), checked daily at 09:00 against the
  import-sync coverage. This gives an «expected by» date per (account, kind, currency, month).
- MetLife: the next cuota's quote appears on the loan's cuota day and is read hourly until stored
  (`mortgage_lender_quotes`). It is not an event of its own: it turns the mortgage item from «≈»
  into a stated figure.
- Scheduled ingest runs (nightly 22:00, hourly) live on the Activity page.

### 1.6 Money on its way: what the app knows today

**Fintual peso retiro.** Two mails:

1. At request time: subject «Pediste retirar de/desde <goal>». Today `brokerEmail.ts` classifies it
   as `withdrawal_requested` with `is_transaction: false` and **reads nothing from it**
   (`{ kind: "withdrawal_requested", is_transaction: false, re: /^Pediste retirar/i }`); the server
   drops it. Checked against the staged mails of Aug–Oct 2026 (`cfraser/broker-emails/`): the body
   states everything needed, in two layouts.
   - To the bank: the amount in pesos, the goal, the request day and time, «Lo recibirás el
     <weekday> <d> de <month> antes de las 18:00 en tu cuenta <n> del Banco <bank>», «Puedes
     cancelarlo … antes del <d> de <month> a las 11:59», «Se retirará de: <fund name>».
   - To the Fintual balance (since 2026-09-27): the same, with «Quedará disponible para invertir en
     Fintual el <weekday> <d> de <month> antes de las 18:00» and «El monto final podría variar
     según el valor cuota de los fondos al día de cierre».
   The printed dates carry no year (the dollar reader already solves this with `nextDayOfMonth`).
2. At payment: «Pagamos tu retiro de <goal>» (amount, pay time, destination account, fund, cuotas).
   `import:fintual-emails` writes the goal → account transfer at once
   (`fintual_synthetic_retiro_transfers`, promotion of a bank credit already on file, the
   `superseded_by_transfer` skip, the overdue check). Retiros to the balance go goal → «Fintual
   CLP».

Observed settlement (the conservative fund, 16 request/payment pairs): requested before 12:00 on a
bank day → paid the next bank day; otherwise the second bank day; paid between 11:00 and 16:00.
**The plan never computes this**: the mail states the day, and another fund's delay is whatever its
mail says.

**Cancellation (checked in the mailbox, 2026-12-01).** Fintual mails one: subject «Solicitud de
retiro cancelada» (seen 2025-11-05). Its title states the goal, the request's day and minute and the
amount («El retiro de fondos de tu objetivo "<goal>" que solicitaste el 5 de noviembre a las 12:47
de $ 450.000 ha quedado cancelado»); the body adds «Número de Orden» and «Fecha de Orden» with the
full date, year and offset. The request mail prints the same day and minute («El miércoles 05 de
noviembre a las 12:47 nos pediste…»), so a cancellation pairs with its request by goal + request
minute + amount. That day shows the usual pattern: cancel a request and ask again for another
amount minutes later. The mailbox also holds an older request subject, «Pediste un retiro de
<goal>» (2024), beside «Pediste retirar de / desde <goal>»; the reader takes all three. The
cancellation is not in `cfraser/broker-emails/` today (the classifier does not know it), so the
fetch must start keeping it.

**Fintual dollar withdrawal.** Already structured: «Retiro en dólares confirmado» →
`broker_withdrawal_requests` (migration 228: `requested_at`, gross, net, `destination_account`,
`due_on`), booked by `bookIncomingWires()` when the banks' wire mails arrive
(`incoming_wire_bookings`); a request 3 days past its pay day with no wire fails the step. The
foreign-cash cost tracer reserves the gross FIFO at `requested_at` (`foreignCashLotWalk.ts`). So a
pending record exists for dollars; nothing shows it to the user.

**Racional.** The crawl sees a Retiro as `pending-withdrawal` (`status: "pending"`) until the money
lands about two days later, then `withdrawal`. The list key strips `pending-`. No expected day is
printed. The crawl runs only when a nudge opens it, so a pending row may be seen late or not at all.

**Transfers between own accounts.** `bankTransferNotices.ts` already writes the movement from the
bank's mail on the mail's day and confirms it when the listing arrives. That money is in the
ledger, not pending; nothing to add.

**Tax refund.** `f22_settlements` records how a filed return was settled, after the fact. Nothing
states an expected refund ahead of time.

## 2. Design

### 2.1 Event model

One type, built on the server, in the contracts (`server/contracts/src/dto/calendar.ts`):

```ts
type CalendarEventKind =
  | "card_payment"      // a facturación's pay-by, what it still owes
  | "card_close"        // a facturación's close; amount = the bill so far (not a payment)
  | "mortgage"          // a cuota
  | "bill"              // gastos comunes, contribuciones, a utility bill
  | "declared_payment"  // recurring_payments, manual
  | "automatic_charge"  // recurring_payments, card-charged (inside the card's bill already)
  | "salary"            // a regime's expected pay
  | "arrival"           // money requested, not landed yet
  | "holiday"           // a Chile bank holiday
  | "document";         // a cartola or statement expected by a day (phase C4)

type Certainty = "fixed" | "expected" | "estimated";

interface CalendarEventDto {
  key: string;                       // stable: "<kind>|<source ids>"
  kind: CalendarEventKind;
  date: string;                      // ISO day the event sits on
  date_kind: "on" | "by";            // a day it happens, or a deadline
  date_certainty: Certainty;
  direction: "out" | "in" | "none";  // money leaving, arriving, or neither
  amount: Money | null;              // own currency; null for a holiday or a document
  amount_in_unit: number | null;     // today's mid, rounded to the unit's coin
  amount_certainty: Certainty | null;
  counts_in_totals: boolean;         // false: card_close, automatic_charge, holiday, document
  status: "upcoming" | "today" | "tomorrow" | "overdue" | "late";
  name: string;                      // card, place, employer, goal, holiday (i18n key for a holiday)
  detail: CalendarEventDetail | null; // the union «Upcoming» uses, plus arrival and salary details
  route_path: string | null;
  source: { type: "upcoming_payment" | "card_facturacion" | "income_projection"
                 | "pending_arrival" | "holiday_table" | "document_coverage"; ref: string };
}
```

Certainty, one meaning each, applied to the date and to the amount separately:

- `fixed`: a document states it (a printed PAGAR HASTA, a statement close, a stored bill, a
  lender quote that is the cuota, a declared due day, a holiday).
- `expected`: someone promised it or a rule the app holds says it (a broker's «lo recibirás el…»,
  an announced close, the pay day rule, a peso retiro's amount).
- `estimated`: the app worked it out (a derived pay-by, a close from the last known close day, the
  mortgage at the usual pace, last month's gastos comunes, a UF-projected amount, a simulated net
  salary, a retiro whose «monto final podría variar»).

The existing flags map onto it without new rules: `estimated: true` → `amount_certainty:
"estimated"`; `pay_by_source: "derived"` → `date_certainty: "estimated"`; `close_observed` → `fixed`,
an announced close → `expected`, an estimated one → `estimated`. The client draws `estimated` as
«≈» (as today) and `expected` as the italic `.estimate` style the flows card uses for projected
figures.

Day totals and month totals are the server's: `out_total` and `in_total` in the unit, over events
with `counts_in_totals`. A card close's «bill so far» and an automatic charge are informational
(the money is counted on the card's pay-by).

### 2.2 One builder

New `server/src/calendar/` (a leaf: imports the source modules, imported only by its route and by
the surfaces that read it):

- `calendarEvents.ts` — `buildCalendarEvents(today, unit, range): CalendarEvent[]`, the only place
  an event is made. It adapts, never recomputes:
  - payments: `upcomingPayments.ts` gets one exported `collectUpcomingPaymentItems(today,
    horizonEnd, uf)` (the body of `buildUpcomingPayments` before grouping). `buildUpcomingPayments`
    becomes «collect, group, convert»; the calendar maps the same items to events. A test asserts
    that for the same day and unit every `upcoming_payments` item is a calendar event with the same
    key, date and amounts.
  - card closes: the card facturación rows the upcoming rows are already built from
    (`billingDetailCacheForAccount(...).facturaciones`): the open row's close and, for the horizon,
    `closeDateForBillingMonth` of the projected months, with `close_date_source` as certainty.
  - later cuotas (phase C4): the lanes' `upcoming_months[].by_card` parts that are cuotas of later
    facturaciones, as `card_payment` events with `amount_certainty: "estimated"`.
  - salary: `currentMonthIncomeProjection` as the flows overview serves it (read from the cached
    overview inputs, never a second simulation): one `salary` event per item on `expected_on`,
    amount = the simulated net, `late` → status `late`, omitted once `net_received` or the payslip
    is on file. A regime the server could not simulate yields no event; the page shows the same
    one-line pointer to the income page the home card shows.
  - arrivals: `pendingArrivals.ts` (2.3).
  - holidays: the Chile table (2.5).
  - utility bills (phase C3) and documents (phase C4).
- `calendarPayload.ts` — groups events into the served shape (2.4) and converts to the unit with the
  rule `upcomingMonthsInUnit` has (today's mid, each currency on its own, rounded to the coin).

`buildUpcomingPayments` keeps its DTO in C1 (no client change to the tile). From C2 it also takes
its arrivals from `buildCalendarEvents`, so the tile, the calendar and the flows projection read
one object each for a figure: the pay day and the net from `income_projection`, a payment from the
upcoming items, an arrival from `pending_arrivals`.

### 2.3 Pending arrivals

A pending arrival is a **record of a promise, not a movement**. It writes nothing to `movements`,
so it is in no balance, flow, valuation or P/L: until it lands the goal still holds the cuotas (and
their NAV keeps moving), and the bank account does not have the money.

New table (migration, next free number; currency references `currencies(code)`, accounts reference
`accounts(id)`):

```sql
CREATE TABLE pending_arrivals (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,              -- 'fintual_mail' | 'racional_crawl' | 'manual' | 'tax_refund'
  source_ref TEXT NOT NULL,          -- message id, list key, or a generated id for a manual one
  requested_at TEXT NOT NULL,        -- ISO UTC
  from_account_id INTEGER REFERENCES accounts(id),   -- the goal / wallet; null when outside the app
  from_label TEXT NOT NULL,          -- provenance for humans (goal and fund name as printed)
  to_account_id INTEGER REFERENCES accounts(id),     -- null = not resolved (see below)
  amount REAL NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL REFERENCES currencies(code),
  amount_final INTEGER NOT NULL CHECK (amount_final IN (0, 1)),
  expected_on TEXT NOT NULL,
  expected_on_stated INTEGER NOT NULL CHECK (expected_on_stated IN (0, 1)),
  cancel_until TEXT,                 -- ISO UTC; null when not stated
  state TEXT NOT NULL CHECK (state IN ('pending', 'landed', 'cancelled', 'expired')),
  landed_movement_id INTEGER REFERENCES movements(id) ON DELETE SET NULL,
  resolved_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (source, source_ref)
);
```

Rules:

- **Written at import time, from structured fields.** `brokerEmail.ts` gives the «Pediste retirar»
  matcher a `read`: amount, `goal_name` (subject), `fund_name`, `destination_account` or `paid_to:
  "broker_balance"`, `due_on` (the printed day and month, the next such date from the mail's Chile
  day), `cancel_until`, `amount_final` (false for the balance layout). A mail missing any field
  stays incomplete and is listed for a person, as the dollar reader does; it never guesses.
  `broker.notifications` gets a schema version with the added fields.
- **Accounts are resolved once, at write.** `from_account_id` by the goal name through the Fintual
  adapter's goal lookup (the one `withdrawal_paid` uses); `to_account_id` by the printed number in
  `bank_account_numbers` (`retiroDestinationAccount`), or «Fintual CLP» for the balance. An unknown
  number is `requires_manual` (the step reports it), as for a paid retiro.
- **Cancelled by Fintual's mail.** `brokerEmail.ts` gets a `withdrawal_cancelled` kind for
  «Solicitud de retiro cancelada» (goal, request day and minute, amount, order number, order date
  with year). The server sets the one pending arrival of that goal, amount and request minute to
  `cancelled`; none or several is reported for a person, nothing changed. A cancellation that
  arrives before its request (the resend order is not guaranteed) is kept until the request lands
  in the same batch or a later one.
- **Resolved by the event that lands it, never by text.** When `applyFintualNotifications` writes,
  promotes or matches a `withdrawal_paid` transfer, it is paired with the only arrival it can answer of the
  same goal, destination and amount (to the peso; a balance retiro, `amount_final = 0`, within
  ±2 %) requested on or before the pay day and due at most a week before it, one to one, and stores
  `landed_movement_id`. All pairs are made again on every apply (`pendingArrivals.ts`).
- **Dollars keep their table.** `broker_withdrawal_requests` stays as it is (the cost tracer and the
  wire booking read it). Storing a request also writes its `pending_arrivals` row (net amount,
  `expected_on = due_on`); `bookIncomingWires` resolves it with the booking's
  `transfer_movement_id`. One reader, `listPendingArrivals(today)`, for every surface.
- **Late, cancelled, expired.** Past `expected_on` with no landing the arrival is `late` (status on
  the event, drawn like an overdue payment). Two Chile bank days past it, one notification under
  condition key `pending-arrival:<id>`, resolved when it lands or is closed by hand. `POST
  /api/pending-arrivals/:id/cancel` (typed body, `writeHandler`) sets `cancelled` by hand, for a
  source with no cancellation mail (a manual arrival, a dollar request whose cancellation layout is
  unseen). Nothing auto-cancels a live one by time. The existing failing step for a dollar request
  3 days late stays.
- **First import of old mails.** The staged set is resent whole each run, so the first run with the
  new reader sees every historical request. Each is paired with its paid transfer already in the
  ledger by the same rule and stored `landed`; one with no match whose `expected_on` is more than
  10 days before the run is stored `expired` and listed in the step's details, with no
  notification.
- **Caches.** The table is written by ingest and by one API route: it joins the change log's
  tables (`cacheRegistry.ts` / `cacheFamilies.ts`) under a family the calendar and the home bundle
  read.

Same shape for other in-transit money:

| Source | Request known from | Expected day | Lands when |
| --- | --- | --- | --- |
| Fintual pesos to bank | «Pediste retirar» mail | stated | «Pagamos tu retiro» transfer |
| Fintual pesos to balance | same, other layout | stated, amount not final | goal → Fintual CLP transfer |
| Fintual dollars | «Retiro en dólares confirmado» (stored today) | stated | wire booking |
| Racional Retiro (phase C5) | crawl row `pending-withdrawal` | request day + 2 bank days, `estimated` | the same list key reads `withdrawal` and its movement is booked |
| Manual (phase C5) | a small form: amount, account, day, label | stated by the user | closed by hand, or linked to a credit the user picks |
| Tax refund (phase C5) | a manual arrival with source `tax_refund` | the user's | the F22 settlement row's movement |

Own transfers across a bank day are out: the mail already wrote the movement.

### 2.4 Route and DTO

`GET /api/calendar?unit=<code>&from=YYYY-MM&months=<1..12>` (default: the current month, 6 months,
the «Upcoming» horizon). Additive: no `API_VERSION` bump. `DTO_SCHEMA_VERSIONS.calendar = 1`.

```ts
interface CalendarDto {
  schema_version: number;
  unit: string;
  today: string;
  months: {
    month: string;                      // YYYY-MM
    out_total: number; in_total: number; // unit
    days: {
      date: string;
      weekday: 1 | 2 | 3 | 4 | 5 | 6 | 7; // ISO, Monday first
      bank_day: boolean;
      holiday: { key: string } | null;   // i18n key of its name
      out_total: number; in_total: number;
      events: CalendarEventDto[];        // overdue and late first, then by kind order, then name
    }[];                                 // every day of the month, so the grid needs no date maths
  }[];
  overdue: CalendarEventDto[];           // unpaid past their date, also placed on today
  income_projection_errors: number;      // > 0: one line linking to the income page
}
```

Past days of the current month carry holidays only: a paid payment leaves the list, as on the tile.
(Superseded: since DTO v5 a past day carries the payments made on it; §2.8 extends that to every
event that happened, and to past months.) Overdue payments and late arrivals sit on today (the tile's rule: they count in the current month).

Cache: `calendar|<unit>|<from>|<months>`, day- and data-version-fresh, dropped by the families its
sources read and, like the home bundle's upcoming block, by any API write (bill rows and declared
payments are outside the aggregation funnels). Not warmed in C1; the default window joins the
warmer if the first build is slow (it reuses the cards' cached billing bundles and the cached flows
overview inputs).

### 2.5 Holidays

- Extend the Chile list through 2028 and give each date a name key. Proposed home:
  `server/contracts/data/chileHolidays.json` (`[{ date, key }]`), read by `marketHolidays.ts`
  (the set is built from it, so one list), names in `master.json` under `calendar.holidays.*`.
- A forward reader asking about a year the list does not cover throws (`isChileBusinessDay` with a
  covered-through year), so a missing year is an error at once and not a silent weekday.
- NYSE and London closures stay market data; they are not calendar events in this plan.

### 2.6 The page

- **Route** `/calendar`, a sidebar link (`seedNavTree.ts`, `sidebar_section: "link"`) placed right
  after the «Flujos» group and before «Proyecciones»; label key `sidebar.calendar` («Calendario» /
  «Calendar»).
- **One rendering at every width: an agenda.** A row list by day, grouped under month headings with
  the month's «to pay» and «arriving» totals in the unit. A day row: the date (ISO day number,
  weekday initial, «today» / «tomorrow»), then one line per event — a kind mark, the name linking
  to its page, the detail (facturación month, cuota n/N, goal), the amount in the unit with
  the amount as stated (its own currency) on hover, «≈» or italic by certainty, red for overdue / late. Days with no
  event are not listed, except holidays, which are a quiet line of their own. Arrivals and salary
  read with a leading «+» and sit above payments within a day.
- **From 880, a month grid beside the agenda** (grid 5 columns | agenda 7; on the big desktop the
  same). The grid is an overview and a navigator, not a second copy of the data: each cell shows
  the day number, a non-bank-day shade, and up to three marks by kind (out, in, close); a cell is a
  button that scrolls the agenda to its day. Month controls («‹ ›», «Today») move the grid; the
  agenda is continuous over the horizon. On a phone the grid is the same component at full width
  above the agenda (seven narrow columns fit the four-column phone grid as one tile), collapsed to
  the current week with a button to open the month.
- **Tiles** (`PageGridTile`): the head (next seven days: to pay, arriving, both in the unit), the
  grid, the agenda. Headings inside their tiles; no outside margins.
- **Loading.** The page draws its layout at once: the grid's frame comes from dates alone, the
  agenda is an empty dimmed list (`Loadable`), figures blank until the payload is in. The query is
  a held unit query (`useHeldUnitQuery`), so a unit switch keeps the previous payload dimmed in its
  own unit. No `isFetching`, no loading text.
- **i18n and formats.** Every string in `master.json` (`calendar.*`: kinds, statuses, totals,
  empty state «Nothing coming up», holiday names). Numeric dates ISO; month names through
  `formatDateLabel.ts`; weekday initials are a new helper there (the conventions check forbids date
  name tables elsewhere), read from i18n at render. Amounts through `formatMoney` /
  `formatCardBilling` for a card's frame figures.
- **Relation to «Upcoming».** The tile stays on the home page with the same two months. From
  C2 its month cards also list arrivals and the expected salary of the month as «+» rows (not in
  the month's «to pay» total), and «Show more» becomes a link to `/calendar` (the modal goes: one
  place to see every month). The card group and Liabilities lists keep their own payloads; in C4
  the calendar's later-cuota events are read from the lanes so the three agree.
- **Arrivals elsewhere (C5).** The goal's page and the destination account's page show one line
  each for a pending arrival («On its way: $X to <account>, expected <date>»), from the same reader.

### 2.7 Deliberately out

- A projected cash balance by day (today's cash + arrivals − payments). It is the natural next
  step and the event model allows it (`direction`, `counts_in_totals`), but it needs a decision on
  which payments leave checking and which are card charges. Not in this plan's phases.
- Ingest runs and sync schedules (Activity page), market holidays, dividend dates, option expiries,
  subscription renewals, tax-filing deadlines. Each could become a kind later.
- Editing an event on the calendar. Declared payments keep their form; the calendar links to it.
- An ICS export or reminders by mail / push.
- Any balance, flow or valuation effect of a pending arrival.
- Deliveries of goods bought online: planned apart in `docs/deliveries-plan.md` (a `delivery`
  event kind fed by store mails and carrier tracking).

### 2.8 Past events and past months (owner, 2026-12-02)

**The rule.** An event that happened stays on its day. A past day shows everything that happened
on it, not only what was paid; the month in progress shows its past days in full, and a past month
can be asked for like any other. What is still open (an unpaid payment, a late arrival, a late or
unconfirmed delivery) keeps sitting on today, as now. This replaces «past days hold only what was
paid» (§2.4, DTO v5) and the deliveries plan's «show nothing past ones» (deliveries-plan §4.4).

**Today (2026-12-02), what leaves a past day of the month in progress:**

| Kind | Now | Where it drops |
| --- | --- | --- |
| card payment, mortgage, bill (gastos comunes, contribuciones), declared and automatic payments | kept, `paid` | — (`paidEvents`) |
| holiday | kept | — |
| delivery | gone once delivered or cancelled | `listOpenShipments` reads `expected` / `in_transit` only |
| card close | gone the day after | `cardCloseEvents` skips `date < today` |
| salary | gone once received | `salaryEvents` skips `net_received`; nothing stands for a received salary |
| arrival | gone once landed | `listPendingArrivals` lists `pending` only |
| later cuotas | — | forward only by nature: once billed and paid they are a card payment |

And the payload drops anything on a past day whose status is not `paid` (`calendarPayload.ts`: «a
past day holds only what was paid on it»); the page draws a past day the same way. Seen live: two
Apple shipments delivered on 2026-12-01 (closed by the carrier read) vanished from the calendar.

**Status.** One new value, `done`: something that happened on its day. `paid` stays for money that
left (DTO v5); a salary or an arrival that landed is `done` with `direction: "in"`, a close or a
delivery `done` with `direction: "none"` — the client words each by kind and direction
(«received», «closed», «delivered»), so the status does not repeat what kind and direction say. A
cancelled or expired shipment or arrival shows nothing (it did not happen).

**Past events, by kind — each from the structured record that states it, never re-matched:**

- **Deliveries** (`listDeliveredShipments(from, to)` beside `listOpenShipments`): `shipments`
  `delivered`, on `delivered_on` (never null: migration 405's CHECK and the tracking contract), the
  store and label as now. Date certainty by how it closed: `fixed` from the carrier or by hand,
  `expected` from a mail (the mail's day, `shipments.ts` close by mail).
- **Card closes** (`closedFacturacionEvents`, beside `cardCloseEvents`): the cached billing detail's
  closed facturaciones on their close day, `done`, the billed total as an informational amount
  (`fixed` from a statement or feed close, `estimated` for a provisional close without the bank's
  figure). Boundary so the two never emit one key: forward builder `date >= today`, this one
  `date < today` and not the open facturación. An open facturación whose estimated close passed
  with no bank evidence shows nothing until the evidence arrives, then `done` on the real day.
- **Salary** (`receivedSalaryEvents`, beside `salaryEvents`): `payroll_work_earnings` rows with a
  `movement_id` (the structured link of a payslip to the credit that paid it), on the movement's
  day (`wire_received_on` for a wire), amount `liquido` in `liquido_currency`, `done`, `in`. For the
  month in progress before the payslip is on file, the projection's own match: `assignNetCredits`
  (`incomeProjection.ts`) returns item key → credit line instead of a key set, and the item carries
  `received_movement_id` / `received_on` / the credit's amount — the tolerance match is never re-run
  on history. A received salary with neither (no payslip linked, no projection match) shows nothing.
- **Arrivals** (`listLandedArrivals(from, to)` beside `listPendingArrivals`): `pending_arrivals`
  `landed` with a `landed_movement_id`, on that movement's day, amount = its to-leg in its own
  currency (`movementAmounts.ts` / `transferToLegUnits` rules), `done`, `in`. A landed row whose
  movement is gone (`ON DELETE SET NULL`, a re-import rewrote the transfer) or that was landed
  without one is not shown, and counted in the payload (`landed_without_movement`) so the gap is
  visible, never guessed.
- **Payments** (`paidEvents`): unchanged readers, window = the range's days through today instead
  of «the month in progress through today». Card payment evidence and the depto ledger are
  whole-history. Declared and automatic payments: `matchRecurringPayments` already decides every
  occurrence from 400 days before the declaration (`recurringPaymentMatch.ts`); only the `exposed`
  list hides older ones. Past months read one new accessor over the decided occurrences (`paid`, on
  `matched.purchase_on`), leaving `exposed` and the tile untouched. Before declaration − 400 days
  there is nothing, by design.
- **Cards for history**: `listCreditCardMasterAccountIds` drops superseded masters and the builders
  skip `cardStoppedBilling`; past windows read every master (superseded and stopped included), for
  closes and payments alike, or old cards silently go missing from history.
- **Holidays**: the table (`covered_from_year` 2025 → 2030). Earlier years read today as «no
  holidays» (`marketHolidays.ts`); the calendar's reader (`chileHolidayKey` and the day's
  `bank_day`) throws before `covered_from_year` as it does after `covered_through_year`, and the
  route answers 400 naming the first covered month. Extend the list backwards when a month before it
  is wanted, not up front.

**The home tile stays as it is.** «Upcoming» calls `salaryEvents`, `pendingArrivalEvents`,
`cardCloseEvents` and `deliveryEvents` (`upcomingIncoming.ts`) and places anything dated before
today in the current month. Every `done` event comes from its own builder, called only by
`buildCalendarEvents`; the forward builders keep their output exactly.

**The payload.** A past day keeps every event whose status is `paid` or `done`; anything else dated
before today is placed on today (overdue, late, an unconfirmed delivery) or not built. A past event
converts into the unit **on its own day** (`convertFlow` rules: the day's stored rate), not at
today's mid as forward events do, so a month's figures agree with the flows pages. When the window
lies wholly before today, the forward builders and `collectUpcomingPaymentItems` are not run:
`out_total`, `in_total` and `overdue` are empty by construction, no special case.

**Totals.** `paid_total` counts only money that left cash: a bill, declared payment or cuota paid
with a card line is shown `paid` on its day but excluded from the total (the card's payment counts
it), as `automatic_charge` already is; a card-to-card payment likewise. No `received_total`:
received income is the flows card's figure, and a landed retiro is an own transfer, not income.

**Past months.** `GET /api/calendar?from=` accepts a month before the current one (still at most 12
per request, lower bound the holiday list). Cache key unchanged (`calendar|<unit>|<from>|<months>`),
day- and data-version-fresh, not warmed.

**The page.** Past days draw `done` events as paid ones are drawn (muted, a tick, the kind's word).
The month strip gains earlier months: scrolling above the current month asks for the three before
it (a held query, like the later window). The month in progress stays the landing position.
`compareCalendarEvents`' urgency order and the client's `paid` checks learn `done`; i18n keys for
the new words in `master.json`.

**DTO.** `CalendarEventStatus` + `done`; `landed_without_movement`; `from` accepts the past. Bump
`DTO_SCHEMA_VERSIONS.calendar` only: a widened response enum and a wider accepted `from` are
additive (AGENTS: `API_VERSION` is for renamed or removed fields and refused bodies); an old tab
draws a past event unticked until it reloads at its next navigation.

### 2.9 Ranges (2026-12-03, docs/history/santander-promos-calendar-plan.md §4)

Current state (calendar v9, `upcoming_payments` v14, `API_VERSION` 6):

- **Event model.** `CalendarEventDto.date` stays the true first day, never clipped; `date_to` is the last day (= `date` for a one-day event) and `ongoing` says it started before today (Chile) and is still valid today, both set by `calendarEventsInUnit` (builders state only a range's `range_to`). A delivery's last day moved from `detail.date_to` to the top-level `date_to`. New kind `promotion` (source `card_promotion`, key `promotion:<id>`): direction `none`, no amount, never in a total, `route_path` the bank's page (an external address: the client opens it in a new tab), `detail { kind: "promotion", issuer, installments }`, name the title as printed; client copy by i18n (`calendar.kinds.promotion`, `calendar.issuers.<issuer>`).
- **Promotions** (`promotionEvents`, `calendarEvents.ts`): rows of one `source_url` whose ranges overlap are one promotion, only the newest by id shows (an extension read in place); a null `valid_from` starts on the Chile day of `first_seen_at` (date `estimated`); a row first seen after it ended throws. An ended promotion stays as status `done` while it overlaps the window (the month in progress); a running one reads `today`.
- **Selection by overlap.** A range belongs to every month it overlaps, so a promotion from 11-27 to 12-31 shows in December.
- **Page.** A range is not in any day's `events` (a delivery window keeps its list row too). `CalendarMonthDto.ranges` carries each overlapping range once (`{ key, event, shown_from, shown_to }`, clipped to the month); `CalendarDayDto.range_keys` the keys covering the day. The grid draws a band per key on each covered day (accent tint, neutral for a delivery; the first shown day carries the short label), and the day list names a promotion on its first shown day, its last day and today.
- **Tile.** «Upcoming» lists no promotion row (its notes are card closes and deliveries); the ranges are the ruler's lanes (P3, built): `upcoming_payments.timeline` (`UpcomingTimelineDto`, `calendar/upcomingTimeline.ts`, built in `withUpcomingIncoming` from the merged months and `promotionEvents` + `deliveryEvents`; `buildUpcomingPayments` alone fills it with payment ticks). The ruler spans the lists' first two months (this month and the next when empty); every position is a fraction of its width, computed here: `months`, `weekends`, `holidays` (Chile's, a red line each), `axis`, `today_at`; `ticks` one per (day, kind payment / incoming / close / delivery) with `ratio` (the day's payments in the unit over the busiest day's), `row_keys` (the list rows it stands for), `stack`, `soon`, `late`; `lanes` (at most three, ongoing first, then by first day) with `left` / `width` clipped to the ruler, `clipped_start` / `clipped_end`, `row` (packed so bars do not meet), `days_left`, `starts_in_days` (both for the hover), `route_path` + `external`; `more_lanes` counts the rest (the client links «+N más» to `/calendar`). A lane is a promotion not yet ended, or a delivery window of more than a day that is not late; no range = no lane rows, the ticks stay. The client (`UpcomingRuler.tsx`) only draws (a lane's name stays in its bar, cut with an ellipsis, the bar's title giving it whole); hovering a tick or a delivery lane lights its list rows and a row lights its tick.
- The synthetic person (demo and Vitest) has one ongoing promotion (`writeDemoCardPromotion`).

## 3. Phases

| Phase | What | Touches | Depends on |
| --- | --- | --- | --- |
| **C0** | Chile holidays through 2028 with names, one list; a forward read past the list throws. Extract `collectUpcomingPaymentItems` (no behaviour change; parity test on the served `upcoming_payments`). | `marketHolidays.ts`, contracts data, `upcomingPayments.ts`, tests | — |
| **C1 (first slice)** | The event model, `buildCalendarEvents` over what exists (payments, card closes, salary, holidays), `GET /api/calendar`, the `/calendar` page as an agenda, the sidebar link, i18n. No migration, no ingest change, read-only (works on the demo). | new `server/src/calendar/`, contracts DTO, route, client page, `seedNavTree.ts`, `master.json` | C0 |
| **C2** | Pending arrivals for Fintual: migration, the «Pediste retirar» / «Pediste un retiro» reader and the «Solicitud de retiro cancelada» reader with a contract version, write / resolve / late / cancel, the dollar requests' rows, the first-import pairing; `arrival` events on the calendar; the home tile's «+» rows and its link to the calendar. | migration, `brokerEmail.ts`, contracts kind, `brokerNotificationsApply.ts`, `incomingWires.ts`, `pendingArrivals.ts`, cache families, `UpcomingPaymentsPanel.tsx` | C1 (DTO only) |
| **C3** | Utility bills as `bill` events (unsettled `utility_bills` with a `due_on`), on the calendar and the tile. Guard against a declared payment for the same bill (a `recurring_payments` entry whose patterns match the provider: one of the two, decided at build, reported when both exist). | `calendarEvents.ts`, `upcomingPayments.ts` | C1 |
| **C4** | The month grid; later facturaciones' cuotas from the lanes; `document` events (cartola / statement expected by, from the coverage's `missing` cells and `documentLateOn`). | client, `calendarEvents.ts` | C1 |
| **C5** | Racional pending Retiros, manual arrivals and the tax refund, arrival lines on account pages, a demo story with one pending arrival (`demoData`). | ingest crawl contract, form + route, account bundles, generator | C2 |
| **C6a** | Past events in the month in progress (§2.8): status `done`; delivered shipments, closed facturaciones, received salaries (payslip link; the projection's match returning its credit), landed arrivals, each from its own builder; the payload's past-day rule; the page's wording; deliveries-plan §4.4 rewritten. No migration. | `calendarEvents.ts`, `calendarPayload.ts`, `shipments.ts`, `pendingArrivals.ts`, `incomeProjection.ts`, contracts DTO, `CalendarPage.tsx`, `master.json` | C2, deliveries D1 |
| **C6b** | Past months: `from` before the current month, per-day conversion of past events, every master card for history, the recurring accessor over decided occurrences, `paid_total` counting cash only, the holiday reader throwing before its first year, earlier months in the page's strip. | `calendarPayload.ts`, `calendarEvents.ts`, `recurringPaymentMatch.ts` / `upcomingPayments.ts`, `creditCardTree.ts`, `marketHolidays.ts`, `CalendarPage.tsx` | C6a |

Recommended first slice: **C0 + C1**. It fixes the event model against real data before a table is
designed around it, ships without touching ingest or the database, and C0 is needed in December
whatever happens. C2 is independent of the page apart from the DTO, so it can go first if the
retiro line on the home tile matters more than the page; in that case the event type and
`pendingArrivals.ts` are built first and the tile reads them directly.

Checks per phase: `cd server && npm run test` (never `npx vitest` from the root), the client's
`npm run test`, `npm run check:conventions`; C2's migration follows the runner rules (no triggers
in SQL, table also added to the baseline regeneration when squashed).

## 4. Decisions (owner, 2026-12-01)

1. **Cancelled retiros:** Fintual mails «Solicitud de retiro cancelada» (found in the mailbox, see
   §1.6). C2 reads it and sets the arrival `cancelled`; the hand button stays for sources without
   such a mail.
2. **Salary beyond the month in progress:** the current month's date and net from the projection;
   later months show the pay day alone, with no amount.
3. **«Show more»:** the modal gives way to a link to `/calendar` (C2).
4. **Retiro to the Fintual balance:** an arrival into «Fintual CLP», amount `estimated`.
5. **Late arrival:** one notification two Chile bank days past the expected day (condition key
   `pending-arrival:<id>`), resolved on landing or cancel.
6. **Later cuotas and utility bills:** later facturaciones' cuotas on the calendar as estimated
   card payments (C4); utility bills on the calendar and on the home tile (C3).

Still open, recommendations taken unless the owner says otherwise:

7. **Agenda first, grid in C4** (the agenda is the phone rendering and carries the amounts).
8. **Arrivals on the home tile** inside the month cards as «+» rows, in date order, out of the «to
   pay» total.
9. **Card closes:** the open facturación's (evidence-backed) plus projected closes for the horizon,
   marked «≈».
10. **Sidebar:** a top-level link after «Flujos».
11. **Holiday names:** `server/contracts/data/chileHolidays.json`, read by `marketHolidays.ts`.
12. **Build order:** C0 + C1 first, or C2 first — not answered yet.
13. **An open facturación shows its close, not its pay-by** (owner, 2026-12-02): while a card's
    facturación is open and its close date is today or later, «Upcoming» and the calendar list
    only its close (the bill so far, in no total); from the day after the close date its pay-by is
    listed with what it owes and counts in its pay month's total (`cardPayByListed`,
    `upcomingPayments.ts`). By the date, not the bank's evidence: a close the app only estimates
    still reads open after its day, and its pay-by must not vanish meanwhile. Later facturaciones'
    cuotas stay on their pay-by (`laterCuotaEvents`). The card pages keep the open row.

## 5. Risks

- **Two lists drifting.** The calendar and «Upcoming» showing different amounts for one
  payment. Held by the shared collect function and the parity test; C4's later cuotas are read
  from the lanes, never rebuilt.
- **Holiday coverage.** A horizon into a year the list lacks would treat holidays as bank days
  (wrong pay day, wrong derived pay-by). C0 makes it throw.
- **An arrival that never resolves.** A cancelled request with no mail, or a paid mail whose amount
  differs (balance retiros). Held by `late` + one notification + the cancel button, and the ±2 %
  rule only where the mail says the amount may vary.
- **Mail layout changes.** Fintual changed the request layout once in two months (2026-09-27). An
  unreadable request is incomplete and reported, never guessed; the paid mail still books the
  transfer, so the ledger is unaffected — only the calendar misses the arrival.
- **Year inference on a printed day.** «El viernes 7 de agosto» has no year; a request mailed on
  30 December for 2 January must roll over. Covered by reading «the next such date from the mail's
  day» and a case test.
- **Resent mail sets.** Every run resends the whole staged set; `(source, source_ref)` uniqueness
  and the first-import pairing keep it idempotent. A resolved arrival must not reopen on a resend.
- **Cost of the build.** The calendar reads the cards' billing bundles and the flows overview's
  income lines. Both are cached; a cold build pays the flows inputs once. If that shows on the page,
  the default window joins the warmer.
- **Two cards closing or several events on one day on a phone.** The agenda handles any count; the
  grid caps marks at three and the agenda carries the rest.
- **Personal data.** Goal names, account numbers and amounts stay in the database and `cfraser/`;
  tests use synthetic fixtures (a `demo:*` goal, generated message ids), and nothing from the real
  mails is committed.
- **Unverified here.** The dollar withdrawal's cancellation layout (only a peso one was seen);
  whether the hourly run always fetches a
  request mail before its payment (with next-day settlement the pending window can be under a
  day); Racional's «two days» for a Retiro; that every historical request pairs with a paid
  transfer on the home server's full mail set (the laptop's staged copies end 2026-10-29).
