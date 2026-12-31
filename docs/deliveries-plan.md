# Deliveries: goods on their way, on the calendar

Status: **built in part** (2026-12-01 → 12-16): D1 + D2 (80c7c9b93), D2b EDEN (f3e4e467b), D3
Mercado Libre (99fb826b4), detection of unread senders (dff8e07d5), D6 17TRACK (0e6e40656, 18f5cb40c),
then the parcel rows and the carrier form (c14f25ce6, d1e00ea63). Open: D4 Amazon, D5 AliExpress,
and D6's first run against the live 17TRACK API (`SHIPMENT_TRACKING_17TRACK_ENABLED` is off by
default). The current rules are `.claude/rules/ingest-sources.md` «Deliveries». Part of the calendar
(docs/calendar-plan.md): a new event kind beside payments, salary and money arrivals.

Goal: when something bought online is on its way, the calendar shows it on the day it is expected —
per shipment, with the date as the store or the carrier states it, updated when they change it, and
closed when it is delivered. Purchases split into several shipments show as several deliveries.

The repo is public: this plan names stores and carriers, never order numbers, tracking numbers,
names or addresses. Tests use synthetic fixtures.

## 1. What was checked (2026-12-01)

### 1.1 What the app reads today

The app already fetches and decodes order mails from many stores, but **only to explain a card
charge** (`payment.processor_receipts` v3, `ingest/src/payments/paymentReceiptMails.ts`,
`server/src/paymentProcessorReceipts.ts`; App Store mails through `merchant.purchase_document`,
`server/src/merchantPurchaseDocumentApply.ts`):

- `payment_processor_receipts` (migration 215 and later): one row per mail (message id), amount,
  `order_ref`, payee; `payment_receipt_charges` splits a MercadoLibre order across sellers. Paired
  with card lines when expense lines are built (`withPaymentReceipts`), never stored.
- Decoders exist for miCoca-Cola («Hemos recibido tu pedido … con éxito»), Amazon (order
  confirmations and shipment mails — one receipt per shipment, because Amazon charges per
  shipment), MercadoLibre («Compraste …»), Shopify shops, adidas, Club Dominó and others.
- Shipping and «preparing» mails are decoded to null on purpose (no amounts), e.g. DispatchTrack's
  miCoca-Cola mails.
- **Nothing stores** a delivery date, a shipment, a carrier, a tracking number or a delivery
  status. There is no order entity (`order_ref` is text on a receipt) and a receipt is written once,
  so nothing can record a date that changes.

### 1.2 What the mails state, by store

Read from the mailbox (Aug–Dec 2026) and the staged mail archive (`cfraser/payment-receipt-mails/`):

| Store | At purchase | Later | Delivered |
| --- | --- | --- | --- |
| miCoca-Cola | «Fecha de entrega dd/mm/yyyy»: an exact day, in the confirmation the app already decodes | DispatchTrack «… ha sido despachado, ¡Prepárate para recibirlo hoy!» with a tracking widget link | DispatchTrack «Ya entregamos tu pedido …» |
| Apple Store (Chile) | «Envío N: … Entrega: Mié 2 Dic»: a day per shipment, no year | «Tu pedido está en camino»: «Enviado(s) <day>», «Transportista DHL SUPPLY CHAIN CHILE SA», «Número de referencia <n>», a link `store.apple.com/trackshipment/<order>/<n>` — **no delivery date** | none |
| Amazon | «Arriving <Month> <d>» per item: one order may show several days | shipment mails | in the shipment mails' status |
| MercadoLibre | «Llega el lunes» (a weekday) or «Llega entre el 16 y 20 de octubre» (a range) | — | «Llegó tu compra» |
| AliExpress | one checkout becomes several orders, each «order shipped» apart | «Paquete <n>» mails: «en tu país», «en aduanas», «en camino» (a package may not map 1:1 to an order) | «Paquete <n> entregado» |
| EDEN (two senders) | Sandbag's shop (`orders@sandbaguk.com`): «Order <n> confirmed», the order day as mm/dd/yyyy and the items, **no delivery date** | Sandbag «A shipment from order <n> is on the way»: «Fulfilled Items: a / b» per item, «shipped via <carrier>», the tracking number; Emerald Fulfillment's Shopify mails (`eden@emeraldfulfillment.com`): «<carrier> tracking number: <n>», «Items in this shipment … × q» | Emerald «A shipment from order <n> has been delivered» (Sandbag's not seen yet) |

DispatchTrack's order number is miCoca-Cola's with the dash removed («<n>-01» → «<n>01»), so the
two sources join without guessing.

### 1.3 Carrier tracking

- **DHL Supply Chain Chile (Apple's carrier).** Apple's «trackshipment» link redirects to
  `mysctrackandtrace.dhl.com/cview/search?c=CL&lang=ES&num=<n>`. That page reads a public JSON
  endpoint: `GET https://mysctrackandtrace.dhl.com/cv/orders/v2/pub?country=CL&lang=ES&query=<n>&page=1&pageSize=20`
  (the page adds empty `period`, `business_partner_id`, `sortBy`, `sortTrend`, plus `maxsize=1000`,
  `use_global_fallback=true`, `pagesCount=1`). A plain server request — no cookie, no key —
  answers 200 JSON: `orders[]` with `order_number`, `status_code` (e.g. `CREATED`),
  `estimated_time_of_arrival` + `estimated_time_of_arrival_tz`, `placed`, and `status_object[]`
  (events: `status_type` Current / planned, `status_datetime` when it happened, `event_alt_description`,
  `lifecycle_sequence`). It also returns names and the delivery address, which the app must drop.
  Checked on a real shipment: the estimated arrival was the day before the order mail's date — the
  change the store page showed and no mail stated.
- **DHL's main tracker and 17TRACK do not know these numbers** (not found with auto-detect, nor with
  «DHL» chosen; 17TRACK lists «DHL Supply Chain APAC» only). So an aggregator cannot be the only
  path.
- **Aggregators** (17TRACK, AfterShip) detect the carrier from a number and cover the other carriers
  these stores use (AliExpress's Cainiao, Chilexpress, Starken, Blue Express, Correos de Chile,
  Amazon's carriers). 17TRACK's free tier is about 50 numbers a month (unverified against its API
  terms); a number is paid once and its updates are included. Kept as a later fallback.

## 2. Design

### 2.1 Model

Three tables, written at import from structured fields (GUIDELINES: free text is provenance, never
state):

```sql
CREATE TABLE purchase_orders (
  id INTEGER PRIMARY KEY,
  store TEXT NOT NULL,                 -- 'micoca_cola' | 'apple_store' | 'amazon' | 'mercadolibre' | 'aliexpress' | …
  order_ref TEXT NOT NULL,             -- as the store prints it
  ordered_on TEXT NOT NULL,            -- Chile day
  source_ref TEXT NOT NULL,            -- the mail that created it (message id)
  UNIQUE (store, order_ref)
);

CREATE TABLE shipments (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  shipment_ref TEXT NOT NULL,          -- «Envío N», an item group, a package number
  label TEXT NOT NULL,                 -- what is in it, for humans («HomePod mini», «2 items»)
  carrier TEXT,                        -- a slug from the carrier registry; null = not known yet
  tracking_ref TEXT,                   -- the carrier's number; null = none stated
  tracking_enabled INTEGER NOT NULL DEFAULT 1 CHECK (tracking_enabled IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('expected', 'in_transit', 'delivered', 'cancelled', 'unconfirmed')),
  delivered_on TEXT,
  closed_by TEXT CHECK (closed_by IN ('mail', 'carrier', 'hand', 'expired')),
  UNIQUE (order_id, shipment_ref),
  CHECK ((state IN ('delivered', 'cancelled')) = (closed_by IS NOT NULL))
);

-- Every date anyone stated for a shipment, never overwritten.
CREATE TABLE shipment_date_readings (
  id INTEGER PRIMARY KEY,
  shipment_id INTEGER NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('store_mail', 'courier_mail', 'carrier', 'hand')),
  source_ref TEXT NOT NULL,            -- message id, carrier read stamp, or 'hand:<id>'
  read_at TEXT NOT NULL,               -- ISO UTC
  date_from TEXT NOT NULL,             -- a day, or a range's first day
  date_to TEXT NOT NULL,               -- = date_from for a day
  precision TEXT NOT NULL CHECK (precision IN ('day', 'range', 'weekday')),
  status_code TEXT,                    -- the carrier's, as read
  UNIQUE (shipment_id, source, source_ref)
);
```

- **Splits are shipments.** An Apple order with three «Envío» blocks, Amazon items with different
  «Arriving» days, AliExpress orders from one checkout: one shipment each. A package that carries
  several AliExpress orders is a later refinement (C6).
- **The shown date is the latest reading**, by `read_at`, whatever its source; a hand reading wins
  until a later reading from any source arrives. The calendar shows «1 Dec (was 2 Dec)» from the
  previous distinct reading.
- **Dates without a year** («Mié 2 Dic», «Arriving April 28») are the next such date on or after the
  mail's Chile day; «Llega el lunes» is the next Monday after it (`precision: 'weekday'`); a range
  keeps both ends. A case file pins these readings for ingest and server.
- **The money link** stays the existing one: an order's charge is found by the receipt matcher
  (`order_ref`); a delivery never touches flows, balances or valuations.

### 2.2 Sources

- **Store mails** (ingest decoders, a new kind `purchase.shipments` v1, one per mail: `{store,
  order_ref, ordered_on, shipments: [{shipment_ref, label, date: {from, to, precision} | null,
  carrier?, tracking_ref?}], status?: 'shipped' | 'delivered' | 'cancelled'}`). Decoders extend the
  ones that already parse these mails; the receipt decode is unchanged. Shipping and delivered mails
  that are null today decode into this kind.
- **Courier mails** (DispatchTrack): «despachado … recibirlo hoy» = a day reading for the mail's
  day + `in_transit`; «Ya entregamos» = delivered.
- **Carrier readers** (§2.3).
- **By hand** (`POST /api/shipments/:id/date`, `…/delivered`, `…/cancel`, `…/tracking`; typed
  bodies in contracts `requests/`, `writeHandler`): a date reading with source `hand`, close it,
  or set carrier and number.

### 2.3 Carrier tracking

- **A carrier registry** (`server/src/carriers/`): one reader per carrier, `read(trackingRef) →
  {status: expected | in_transit | delivered | exception, eta: {from, to} | null, events[]}` or a
  thrown error naming the carrier. Readers live in **ingest** (they read the outside world;
  `ingest/src/carriers/`) and send `shipment.tracking` reads to the server, which records
  readings. First reader: **`dhl_supply_chain_cl`** over the `cv/orders/v2/pub` endpoint above:
  `estimated_time_of_arrival` with its offset → a Chile day; `status_code` mapped to the four
  states (an unknown code throws, so a change on DHL's side fails the step instead of guessing); the
  current event's time; nothing else kept (names, address and the business-partner id are dropped
  in the reader, never sent).
- **What the carrier says, on the row** (`shipment.tracking` v2, migration 430): each read also
  carries a `stage` (`SHIPMENT_STAGES`) and the `last_event` (instant + city, never the event text),
  stored on the shipment (an `unknown` read keeps the stage; an older event never replaces a newer
  one). The calendar and «Upcoming» row shows the ETA, else the event's age («upd. 3 h ago», amber
  once 4 Chile days old: `stale`, from the server); its value slot names a stage that is not plain
  moving, else the event's city, else «sent» / «ordered». Actions (Arrived today, Set date, Won't
  come) open on a line under the row: the ⋯ shares the value cell on hover, a tap opens them on
  touch. «Carrier and number» sets the carrier (or none, which 17TRACK reads while it is on), the
  number and whether it is tracked, from the detail's `tracking` and `GET /api/shipments/carriers`.
- **Which carrier:** the store mail when it names it (Apple prints the carrier and the number;
  Apple's `trackshipment` link redirects to the carrier's page, which confirms it); else none. A
  shipment with a number and no known carrier raises one notification («Which carrier is this?»,
  condition key `shipment-carrier:<id>`) offering the registry's carriers, «set the date yourself»
  and «stop tracking»; the answer is stored on the shipment. An aggregator (17TRACK) is a later
  reader for carriers with no reader of their own, never the first path.
- **Polling:** the hourly run gets a step `track:shipments` (after the mail imports): the server
  lists shipments `expected` / `in_transit` with a carrier, a number and tracking on (a task,
  `GET`-shaped, `server/src/ingestTasks.ts` style); ingest reads each, at most once an hour per
  shipment, and sends the reads. A read that changes the date or the status becomes a reading; a
  read equal to the latest adds nothing. Stops on delivered or cancelled only; once `unconfirmed` (two
  days past the latest reading's date) it is read daily while it stays open. One failing carrier fails its shipments' reads and the
  step reports it; the other shipments still update. Past its tracking window a shipment is not
  read at all (below).
- **17TRACK (built 2026-12-08, `ingest/src/carriers/track17.ts`).** With
  `SHIPMENT_TRACKING_17TRACK_ENABLED=1` in the server's environment (default off, never on the demo)
  `shipments_to_track` lists a number with no carrier of its own for the reader `track17`
  (`TRACKING_READERS` in the contracts; the shipment's carrier stays null) and no carrier question
  is raised for it. The reader asks `gettrackinfo` and registers the number (just the number; 17TRACK
  detects the carrier) only when 17TRACK says it is not registered, because a registration spends
  quota: since 2026-01-07 a new account gets 200 numbers once (no monthly allowance); reads are
  free, and 17TRACK keeps following a registered number by itself (every 6–12 h; it stops 15 days
  after delivery or 30 without news). Status: NotFound / InfoReceived → expected; InTransit,
  AvailableForPickup, OutForDelivery, DeliveryFailure → in transit; Delivered → delivered on its
  event's day; Exception, Expired → exception. Only an estimated arrival whose `source` is
  «Official» (the carrier's) is a reading; 17TRACK's own modelled estimate is not. A guessed carrier
  (`origin` 3) is a notice; a number 17TRACK cannot place (-18019903) is sent as a failure with
  `carrier_unknown`, which raises «Which carrier is this?» (a successful read resolves it). Key:
  Keychain service `nw-tracker-17track`, account `api` (the account's Security Key). The quota's
  terms page could not be read on 2026-12-08 (HTTP 403).
- **A printed carrier name can name 17TRACK's carrier (2026-12-09, migration 427).** 17TRACK's
  detection does not place a fresh label of a small forwarder: EDEN's «shipped via Renewal Logistics»
  number (an Asendia USA / ePost Global label, «GPSISP…US») was refused as -18019903 the day after
  it shipped, while Asendia's own tracker, Parcels and 17TRACK with the carrier chosen (Asendia USA,
  100016) all read it. `track17_printed_carriers` maps a printed carrier name (`printedCarrierKey`:
  accents folded, spaces collapsed, lowercase) to a 17TRACK carrier code; `shipments_to_track` lists
  it as `track17_carrier`, and the reader registers the number under it (reads stay by number
  alone). A mapped carrier 17TRACK still cannot place fails the step (the mapping is wrong), never
  a carrier question; nor is it asked about while 17TRACK is off. A new mapping is a migration row.
- **Tracking window (migration 506).** A shipment with no news (mail, carrier event, carrier or
  number set by hand) for 90 days (`TRACKING_WINDOW_DAYS`: DHL purges most tracking numbers
  about then) is marked `tracking_window_passed_on`: not read, not asked about.
  The marking runs with `shipments_to_track`, rolled back on `dry_run`. The delivery's actions say why
  a number is not read (`unread`).
- **What leaves the app:** only the tracking number, to that carrier's own endpoint (or, later, to
  an aggregator the user turned on). Tracking is per shipment (`tracking_enabled`); a store whose
  mails carry no number is never tracked.

### 2.4 States and closing

- `expected` → `in_transit` (a shipped mail, a carrier status) → `delivered` (a delivered mail, a
  carrier status, or by hand). `cancelled` from a store mail or by hand.
- **No delivered signal** (Apple without a carrier read, MercadoLibre without «Llegó»): two days
  past the shown date the shipment reads `unconfirmed` on the calendar (muted, «not confirmed»), no
  notification; it stays on the calendar until it is closed (a mail, the carrier, or by hand from the
  event's ⋯: «Arrived today» / «Won't come»). A shipment nobody dated yet is listed apart, under «No date yet» above the months (the payloads' `undated`; 2026-12-08), on no day and in no total. Deliveries never
  raise «late» notifications: they are not money.
- **Unknown outcome:** a shipment whose latest news and promised day both ended a tracking window before today
  is on file and not listed, whenever its mails were imported; newer news lists it again.

### 2.5 On the calendar

- New event kind **`delivery`**, direction `none`, `counts_in_totals: false`, built in
  `calendarEvents.ts` from a reader `listOpenShipments(today)` (one reader, like
  `listPendingArrivals`). Date = the shown reading's day (a range: its first day, `date_kind: 'by'`
  to its last, shown «16–20 Oct»); `date_certainty`: `expected` for a store or carrier reading,
  `estimated` for a weekday or a range, `fixed` for a hand date. Name = the store, detail = the
  label («HomePod mini»), and «was <old day>» when the date moved; route = the order's card line
  when the receipt matcher found it, else none.
- Calendar page only. The home «Upcoming» tile stays about money.
- The calendar DTO adds the kind and a `{ kind: "delivery"; label; previous_date | null; status }`
  detail; i18n under `calendar.delivery.*`.

## 3. Phases

| Phase | What |
| --- | --- |
| **D1** | Tables + `purchase.shipments` kind + miCoca-Cola (confirmation's «Fecha de entrega», DispatchTrack «hoy» and «entregamos»). The calendar event kind and page rendering. By-hand date / delivered / cancel. |
| **D2** | Apple: «Envío N … Entrega» per shipment, the shipping mail's carrier and number; the DHL Supply Chain Chile reader and the hourly `track:shipments` step. |
| **D3** | MercadoLibre: weekday and range readings, «Llegó tu compra». Built 2026-12-08 (store `mercadolibre`, migration 426): «Compraste», «en camino», «Ya puedes retirar», «Recibiste / Llegó tu compra»; the purchase id is only in the mails' links (the archive keeps the links a source asks for, `ArchiveSpec.link`); one shipment per purchase, closed by its first delivered mail (a purchase from several sellers is several packages the order mail does not name). The pickup point's «código de seguimiento» is not sent as a tracking number. |
| **D4** | Amazon. Steps 1–2 built 2026-12-27 (store `amazon`, migration 585): the order mail («Ordered: …», «Ordered N items: …») makes the order and one shipment with Amazon's «Arriving» estimate; «Shipped: …» is shipped with its own day. No mail prints a tracking number or carrier. **Step 3 (built 2026-12-31, not yet scheduled; first live run supervised)** polls Amazon's track page («View order», the page with «Track package») for each open Amazon shipment until it holds a tracking number, and reads two things from it: the carrier and number (stored once; the carriers' own readers take over and Amazon is polled no more), and the «Arriving <date>» line, which Amazon changes, so each poll adds a date reading while the shipment has no number (an updating ETA, not only the mail's first estimate). Once a carrier read dates it, that reading is the later one. Amazon sends no «Delivered» mail, so a carrier read is what closes a shipment. The page's markup or JSON call is to be captured from the first real order whose «Shipped» mail has arrived (no Claude in Chrome; the sign-in is the person's). Open: the new «Shipped» layout (not seen yet), orders split into several packages (the server stops: no single shipment is named). |
| **D5** | AliExpress: orders from one checkout, «Paquete» status mails; packages mapped to orders where the mail says so. |
| **D2b** | EDEN, both senders (built 2026-12-08, store `eden`, migration 425): undated until a carrier or a person dates it; the printed carriers (Renewal Logistics, DHL Express) have no reader of their own: each maps to a 17TRACK code (migrations 427, 506), so neither raises «Which carrier is this?». |
| **Detection** | Built 2026-12-08: the «Shipment check» step reports, as notices, new shipping-subject mails from senders no source reads (stream `shipment-mails/unread`, one notice per sender, each mail once). No ignore table: add one only if a sender keeps reporting noise. |
| **D6** | Aggregator fallback (17TRACK) for numbers no reader covers, behind an explicit setting. Built 2026-12-08 (reader `track17`, below); not yet run against the live API. |

Recommended first slice: **D1 + D2**. miCoca-Cola is the cheapest (the date is in a mail the app
already decodes, and the courier mails close it); Apple exercises splits, a changing date and the
carrier reader — the case that started this plan.

## 4. Open questions (recommendation first)

1. **Polling cadence:** hourly while `in_transit` or due within two days, otherwise once a day.
   Alternative: hourly always (a few shipments, negligible load).
2. **Unconfirmed shipments:** decided 2026-12-08: muted two days past their date and kept until
   closed (by hand from the calendar or «Upcoming»); never hidden automatically.
3. **Aggregator:** none until a carrier without a reader shows up in practice.
4. **History of closed shipments:** keep the rows (they explain a card line later: «delivered 1 Dec»);
   show nothing past ones on the calendar. (Changing, owner 2026-12-02: a delivered shipment stays
   on its `delivered_on` day, `done`; a cancelled one shows nothing. docs/calendar-plan.md §2.8, C6a.)

## 5. Risks

- **The DHL Supply Chain endpoint is not a published API**: it can change or start asking for a
  token. The reader throws on an unexpected shape or status code, the step fails, the shipment keeps
  its last reading. Tests run on a synthetic fixture of the response shape.
- **Store mail layouts change** (Fintual's did twice in a year): a decoder that cannot read a date
  leaves the shipment without one, never a guessed day; the receipt decode is independent.
- **Year inference** around New Year: pinned by cases.
- **Personal data in responses:** carrier answers carry names and addresses; readers drop them
  before anything is sent to the server or written to disk, and fixtures are synthetic.
- **Terms of use:** DHL's tracking terms restrict third parties; here the reader is the recipient
  tracking their own shipment, one read an hour at most.
