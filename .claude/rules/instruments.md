---
paths:
  - "server/src/equity*"
  - "server/src/stockSplitRows*"
  - "server/src/splitNotice*"
  - "server/src/crypto*"
  - "server/src/option*"
  - "server/src/market*"
  - "server/src/instrument*"
  - "server/src/ticker*"
  - "server/src/taxLots*"
  - "server/src/*TaxLotEvents*"
  - "server/src/priceProviders/**"
  - "server/src/london*"
  - "server/src/accountEquityTicker.ts"
  - "server/src/test/instrument*"
  - "server/src/test/london*"
  - "client/src/panelAccounts/**"
---

# Instruments: tickers, registry, options, markets (nw-tracker)

> How each part works is in its module's header comment; this file holds what a change must keep, and why. A section
> named in «…» that is not in this file is in `AGENTS.md` or in the file its index names for it.

## Equity / crypto tickers (`accounts.equity_ticker`)

**Accounts and tickers** (`accountEquityTicker.ts`, `equityBrokerHoldings.ts`)

- **The ticker is the account's `equity_ticker`** (Yahoo spelling), never parsed from notes or slugs.
- **An importer turns a broker's ticker into an account through `accountIdForEquityTicker`**, which never creates one.
  A ticker usually has one account across brokers (the broker is only the cash leg); several holders resolve only by
  the broker's cash account, else it throws.

**Crypto** (`cryptoValuation.ts`, `cryptoMovementKinds.ts`, `cryptoTaxLotEvents.ts`)

- **Buda's history (`exchange.account_history`, ingest-sources.md) writes the Bitcoin, Ether and peso wallet ledgers**, and
  never restates a row on file. There are no synthetic checking mirrors.
- **Coins received (`coin_in`) have no cost until someone knows it**: a lot of unknown cost, out of every return, and a tax
  year that uses it is refused. Never value them at the market or match them to an earlier send.
- **Crypto has no stored valuations**: units × close × fx only, and a missing close or rate throws.
- **Whatever writes a coin movement records its kind (`crypto_movement_kinds`) in the same transaction.**
- **Lots leave commissions out by default** (cost = paid − commission, proceeds = received + commission): the SII does
  not allow the deduction.

**Watchlist and index symbols** (`watchlist.ts`, `priceProviders/yahooSymbol.ts`)

- **A manual symbol is described by Yahoo before it is added.** Symbol search and describe are the only Yahoo calls on
  a request path, each a person's own action or an ingest handler's `prepare` (an unregistered instrument a broker's
  document names: a failed lookup holds that row, and waits longer each time before it asks again
  (`importLookups.ts`)); display reads are DB-only. «Could not ask» (`ProviderNotAskedError`) is never told as «does
  not know».
- **An index has no quote currency** (NULL in the registry, the bars and the live quote): it is shown unconverted, and
  `equityQuoteCurrency` throws on it.

**Stock splits** (`equitySplits.ts`, `stockSplitRows.ts`, `brokerSplitNotifications.ts`, `splitNoticeCondition.ts`)

- **Stored prices are split-adjusted; share counts are as held**, with a `stock_split` movement per holder. Value the
  shares of a day with `equityAsTradedClose`, never the stored close.
- **What stores a stretch of closes records the splits of the same read** (`recordYahooSplits`): the closes come already
  adjusted, so nothing shows a missing one, and the shares of a position bought before it stay too few.
- **A `stock_split` row is derived from the ledger, never stated:** `movementWrites.ts` settles it on every write to the
  position, so purchases go in as the shares bought that day, in any order. What a broker's notice states is kept apart
  (`equity_split_notices`), and a ledger that stops agreeing is the condition `split-notice:`, not a rewritten count nor
  a failed mail step (a notice that never agreed is still a conflict: nothing else holds it; one that states more shares than the ledger
  holds waits `PENDING_LIMIT_DAYS` first, since the mails of earlier purchases may come after it). A
  reader that sizes `opening_units` takes the ratio from `equity_splits`, never the row, whose size includes them.
- **A split-like price move with no split recorded is refused**, not valued against the old share count: a broker can
  announce a split before Yahoo lists it. By hand (report first): `npm run equity:record-split -w nw-tracker-server`.

## Instrument registry and price providers (`marketSymbols.ts`, `priceProviders/`)

- **Instrument facts are registered (`market_symbols`), never read from the ticker's spelling.** An unregistered ticker
  throws; `npm run register:market-symbols -w nw-tracker-server` (report first) registers it.
- **A stored series is never reframed**: a registration that changes the market or currency of a ticker with bars
  throws.
- **No exchange code column.** `market_kind` is the fact; holding declarations to Yahoo's venue label breaks the
  demo-market publish (every US venue is `nyse`).
- **An ISIN is never erased by a re-registration** and is checked when stated. No provider states one: the owner sets it
  (`npm run instrument:set-isin -w nw-tracker-server`); the US estate meter needs it.
- **Pence (`GBp`) is refused by name**: a hundredth of a pound is not a currency.

## Options (contracts as accounts)

`optionContracts.ts`, `optionPosition.ts`, `optionAssignment.ts`, `optionTaxLotEvents.ts`

- **A listed series is its own account, with `equity_ticker` NULL**, so equity sync and the watchlist never see it.
  Contracts are signed: a short's value is negative. Only dollar-quoted underlyings.
- **The price is intrinsic value from the underlying's close; time value is not priced** (no history source). A missing
  close throws; no book mark stands in.
- **A premium is capital**, out of the contract when received and into it when paid, mirrored on the cash account so it
  cancels in the bucket. Expiry and assignment move no money.
- **A new instrument's cash leg needs its own capital rule**: `loadForeignCashCapitalSortFlows` throws on an unlisted
  kind, and it must never read as a deposit.
- **Short lots are declared, never inferred**: a `dispose` with no long lot throws.
- **Assignment has no gain of its own**: the premium adjusts the share trade's cost or proceeds.
- **F22**: an option movement in a Chilean-resident window throws (Ley 20.544 is not modelled).
- **Open:** no route calls `assignOptionContract` (only the demo generator does), and there is no live chain price.
- **The demo's wheel is a story, not a pricing model** (`demoData/optionsWheel.ts`): the outcome comes from the close at
  expiry, and no assignment is forced or prevented.

## Quote currency / Santiago (`.SN`) tickers

- **Stored bars and live quotes carry the registered quote currency; readers throw on a mismatch**: fix the rows.
- **A peso-quoted holding is units × close with no fx.** USD composites throw on it.
- **Santiago runs on the Chile calendar, as its own sync source**: NYSE's calendar misses US holidays that are Chilean
  business days.
- **A Chile holiday missing from the `chile` calendar leaves `stocks_santiago` stale** (election days are hand-kept,
  «`calendar.holidays`»).

## Asian markets: Seoul, Tokyo, Hong Kong

- **Their currencies (KRW, JPY, HKD) are `on_demand`, never display units.** A market with no registered instrument is
  inert.
- **A session that opens in the Chile evening is dated the next day** (`liveDayAnchor.ts`): its «Día» starts from
  Chile today read `settled` (the stored bar and rate, never the live price).
- **No cash dividends from these markets in the demo yet**: a won or yen dividend at a dollar broker needs F22 and 1040
  withholding paths that do not exist.

## London market (LSE) tickers

**Markets and sessions** (`marketSession.ts`, `marketCalendars/`, `syncSourceIds.ts`)

- **A market is a row, not code.** Readers ask the row's fields; code that is New York by nature names `NYSE`.
- **Every exchange but New York is one EOD rule.** A new exchange is:
  - a `markets` row and its `market_yahoo_zones` row, plus its quote currency in `currencies` if new;
  - its sessions: its calendar code in `SESSION_CALENDARS` (`ingest/src/holidays/fetchMain.ts`) and in a regenerated
    `marketCalendars/sessionsSeed.json`;
  - a `MARKET_EOD_SOURCES` entry, the `SyncSourceId` literal and its i18n label;
  - its id in `MARKET_IDS` (`scripts/check-conventions.mjs`).

**Currencies**

- **Every London EOD write checks Yahoo's printed currency against the registered one**: the LSE lists the same fund in
  pence, dollars and euros.
- **Still peso/dollar-only, throwing on others:** a broker split's cash account, the proxy basket (USD), art. 107
  (CLP), option tax lots (USD).
- **No lot walk or tax builder breaks a tie of one day by movement id** (the order documents arrived in):
  `sameDayOrder.ts` orders them by stated time, then by what the rows say. Lists built per account go by its name.
- **Shares held before the first document are a tax lot of unknown cost** (`opening_units`, `costUnknown`): FIFO
  consumes them like any lot, and a return that would report a sale of them throws `TaxLotCostUnknownError` (409
  `cost_basis_unknown`). Never give them a cost of zero or a market price: only a person's entry with its purchase day
  and cost makes the lot known.
- **Foreign currency a broker held before its first document is a lot of unknown cost too** (`opening_balance`,
  `ForeignLotSlice.costUnknown`). Only the F22 exchange result of a year that disposes of it needs its pesos, and it throws
  `ForeignCashCostUnknownError` (the same 409). A card payment made with it states no rate into the card's frame and
  keeps the day's: a throw there took the card's daily P/L, and the dashboard with it, down. A stock bought with
  it does not: its basis is its own dollars. A new reader of slice `clp` must check `costUnknown` first.
- **`equity_dividends` is per-share market data in the quote currency**, read by the benchmarks; a holder's cash
  dividend is a movement in the cash account's currency.
