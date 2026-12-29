---
paths:
  - "server/src/globalSync*"
  - "server/src/live*"
  - "server/src/clockMoves*"
  - "server/src/schedulerKernel.ts"
  - "server/src/sync*"
  - "server/src/fx*"
  - "server/src/rates.ts"
  - "server/src/yahoo*"
  - "server/src/afp*"
  - "server/src/afc*"
  - "server/src/cmf*"
  - "server/src/fintual*"
  - "server/src/bcentral*"
  - "server/src/forexDay*"
  - "server/src/fundUnit*"
  - "server/src/ipc*"
  - "server/src/sii*"
  - "server/src/sp*"
  - "server/src/riskyNorris*"
  - "server/src/watchlist*"
  - "server/src/publisherSchedule*"
  - "server/src/outboundFetch*"
  - "server/src/cuotaLedger*"
  - "server/src/cache*"
  - "server/src/mark*"
  - "server/src/pensionLedger*"
  - "server/src/pensionCertificate*"
---


# Market data: sync and live quotes (nw-tracker)

> How each part works is in its module's header comment; this file holds what a change must keep, and why. A section
> named in «…» that is not in this file is in `AGENTS.md` or in the file its index names for it.

## Global sync scheduler

**Scheduler and jobs** (`schedulerKernel.ts`, `globalSyncScheduler.ts`, `globalSyncStale.ts`, `globalSyncStep.ts`)

- **A background job is a `ScheduledJob` and a sync source a row of `SYNC_SOURCES`**, never a timer or a list of its
  own.
- **Sync fetches go through `fetchOutboundText`**, which holds the timeout and Banco Central's rate gate.
- **A secondary dev server on the real database sets `BACKGROUND_JOBS_ENABLED=0`**: two schedulers run each due sync
  twice and race their writes.
- **The price sources only fetch in their step, and one transaction writes them all** (`writePreparedSyncSteps`). Every
  separate write drops the caches, and a page being built starts again. A new price source joins it. Holding the drops in the cache registry instead was tried and failed: the rows are
  already visible, so rebuilt entries mix with older ones.

**Stale, publisher lag and dimming** (`globalSyncStale.ts`, `publisherSchedule.ts`, `syncSourceSchedule.ts`)

- **Staleness of our own dims at any hour.** A publisher's lag dims only once the value is overdue, from the source's
  overdue hour, and on any later day until the value lands. A source with no overdue hour (the NYSE close, the UF)
  never dims for its publisher's lag.
- **The evening publish hour is one constant**, `EVENING_PUBLISH_HOUR_CHILE`, for Fintual, the AFP and the AFC.
- **A schedule is a pure function of its inputs**: the applied publish day is passed in, never read from the state file.
- **The Banco Central account is `.env`'s, else the Keychain item of `npm run setup`** (`bcentralCredentials.ts`, the one
  place that says whether there is one; `.env` wins and then no Keychain is asked).
- **Missing Banco Central credentials raise their own condition**: without them those sources are never stale, so
  nothing else would say so. It stays open on an install with no account: the euro and the IPC index have no other
  source.
- **A dry run of the whole sync writes nothing**: no rows, no state file, no goals snapshot.

**IPC, UF and Banco Central** (`ipcSeries.ts`, `bcentralApi.ts`, `siiOfficialIpc.ts`, `ufSiiSync.ts`,
`siiUfUtmSync.ts`, `siiObservadoSync.ts`, `bcentralObservado.ts`, `sbifSyncDb.ts`, `seriesNotSynced.ts`)

- **UF and UTM have one source at a time**: Banco Central's (`sbif_uf`, `sbif_utm`) when its credentials are set, the
  SII's tables (`sii_uf`, `sii_utm`) when they are not. Never run both, and never let one fill the other's gaps beyond
  the UF step's forward days, which it has always taken from the SII.
- **A UF day or UTM month is an exact figure, so a value that differs from the stored one throws** and nothing is
  written: it is a parse problem, never a revision. This is also the check when an install changes source.
- **Who published each row is in `rate_row_sources`, not a column**: the demo market asset carries `uf_daily` and
  `utm_daily` and is refused when their columns change.
- **The dólar observado follows the same rule** (`sbif_usd`, else `sii_observado`; `siiObservadoSync.ts`). The SII's
  table stores only the days it prints, never a filled one, and it can trail by days, so the source asks again every
  six hours, not every tick. The euro has no SII table.
- **Neither source publishes the observado on a day the banks are closed** (weekends, holidays, 31 December). Through
  `observadoRule.ts` such a day reads the last bank day's row, and a stored row of such a day is ignored: it was filled
  from a market close. The proxy's frame, the rates page and the 1929's broker comparison still read the raw rows. A bank
  day missing inside the series throws; one after the newest row is not published yet and carries it for a week (a
  year's end is in tax.md). `npm run report:year-end-observado -w nw-tracker-server -- <db>` lists
  the rows and holes of a database without writing to it.
- **There is no hand entry of a day**: a late SII table is carried, and it prints whole years, so it leaves no hole.
- **An empty rate table is a state, a hole is an error**: a reader of a series never loaded throws
  `SeriesNotSyncedError` (409 `series_not_synced`); the home page and the calendar leave out what is priced in UF and
  say so (`uf_status`). A missing day inside a loaded series still throws plainly.
- **The SII serves 2013 onward** (earlier years answer 404), so a new install's UF and UTM start there, the dollar's in
  2010. Older years need Banco Central's backfills.
- **The official IPC is always the SII's**, loaded inside `sbif_ipc` with credentials and by `sii_ipc` without. It is
  checked against the UF, so `sii_ipc` runs after `sii_uf`.
- **The IPC index and variation print plain decimals and are read by `parseUsNumber`**, never `parseBcentralNumber`,
  which reads the dot as thousands.
- **A stored IPC month that differs is a revision or rebase and is never spliced on.** Reload with
  `npm run backfill:sbif-utm-ipc -w nw-tracker-server -- --replace-ipc`.
- **The spliced IPC is not the INE's official variation in every month.** A tax reajuste that must follow the SII reads
  `ipc_official_monthly`, never `ipc_daily`.

**The AFP account's ledger and price** (`afpUnoOfficialSync.ts`, `afpDisplayFrame.ts`, `pensionLedgerShape.ts`,
`spAfpFundUnits.ts`, `afpAccounts.ts`)

- **The price is the Superintendencia de Pensiones' official valor cuota**, never a uno.cl homepage scrape or Quetalmi,
  which wrote a 00:00 frame. The demo reads UNO's own API, since the SP refuses its host.
- **`pension_fund_unit_official` is not logged on purpose**: accounts read the display rows derived into
  `fund_unit_daily`. Logged, each sync dropped the whole history tier.
- **The display series shows a business day's value from the next business day**, the day it is published. A pending
  value is never written ahead as a carry.
- **One account per fund manager and fund**, priced by the series in `accounts.fund_series_key`, found by its import key
  and created by its first certificates (`afpAccounts.ts`). Neither code comes from a list: a manager is the SP file's
  column, a fund the code the certificate prints, and a pair the SP has no value for is refused by name.
- **The sync follows the accounts, not UNO**: every AFP account that still holds cuotas. An emptied one keeps its last
  price. The source id stays `afp_uno`, since its stored run state is keyed on it.
- **A fund switch is one transfer with both cuota counts** (`afp_fund_switch`). The sending fund's series ends on its
  sale price's day, so money in transit keeps exactly the pesos that left.
- **A change of manager is the same transfer**, matched one to one within 30 days: by the cuotas and seller's price the
  new manager's certificate states, or, only when it states none, by equal pesos, never because each side is the only
  one open. Real sides
  differ by up to 2 %, so without that certificate most wait. An unmatched side writes no movement: it waits in
  `pension_open_transfers`, which every balance check must count.
- **Two arrivals or departures of one account and day are two sides, told apart by their cuotas** (a balance in two
  funds may reach one; none seen yet); two alike fail the read.
- **A proven whole life is one account of the present manager** (`pension_account_stays`, `pensionWholeHistory.ts`): only
  on an install where no other pension account holds rows, from the month of joining, every row at one manager's price
  and nothing left over. Otherwise what came before is the opening below. Each stay keeps the cuotas and price its rows
  print; the account's own series (`…__whole`) joins the managers' prices.
- **Its change of manager is one row of no money** (`pension_manager_change`) that swaps cuotas: never income, a deposit
  or a transfer. A reader that adds `units_delta` over years adds cuotas of different funds.
- **An arrival is an opening balance only when no other manager's account held units before its day, or its certificate
  states it left a manager with no account here in any fund** (told by the official price, never guessed between two
  nor with a manager's value of those days missing). **Even so it waits while an account still counts units from before
  it**, its own manager's included (the owner's call: it may be the same money, which is counted once). An opening
  (`pension_arrival_openings`) stays a candidate: decided in the settle from what is on file, never in the read,
  or the order of the documents would show.
- **A transfer the matcher made is judged again on every read** (`pension_manager_transfer_matches`) and goes back to two
  waiting sides when another side fits it by either proof, so the order of the documents does not matter. One a person
  entered, or filed something on, stays; a filed one that would not be made now raises `pension-pair-contradicted:`.
- **A generational fund (2027) needs no code here, but the SP's page must publish it**: on 2026-12-25 it took one-letter
  fund codes only, and answers any other with a comment (`UnpublishedFundError`).

**AFC, Fondo de Cesantía** (`afcCicSeries.ts`, `afcCertImport.ts`, ingest's `afc/documents.ts`)

- **The SP is the authority**: a differing stored valor cuota is replaced and noted.
- **The expected row is the business day before the latest publish day**, not before today, or every weekend dims it.
- **Today's AFC value reads its cuota ledger before its stored rows**, which are the older benchmark, not a mark. The
  AFP keeps stored rows first.
- **An `afc` account with no series key is not modeled in cuotas** and keeps the stored marks. Any other cuota-ledger
  account without one throws.
- **Until its first certificate the account is its mailed statements' balances** (`unemploymentFundStatements.ts`): one
  valuation per printed balance, and what moved it dated that same day, or the mark's flow carry would raise the value
  before a document states it. Setting the series key is the switch to units, one way.
- **A change no statement explains is brought forward, never gain**: the balance before the first one, a missing one.
- **Statement-written movements are told by `unemployment_fund_statement_movements`** and derived again from the stored
  statements on every send. They record no contribution period: a statement prints the month of payment, not the
  period, and the missing-contribution check reads periods.
- **The AFC's payment in the bank is the withdrawal** (`unemploymentFundPayments.ts`), told by the printed RUT
  (`unemployment_fund_bank_identities`), and the statement that prints it months later only confirms it: a statement row
  is written for what no movement explains. A total that disagrees keeps the statement's balance and raises
  `unemployment-fund-withdrawals-differ`.
- **A payment may exceed the last stated balance** by what came in since: the excess is brought forward on the payment's
  day, or the value would go below zero.
- **A cuota ledger is any kind in `CUOTA_LEDGER_KINDS`**, the US fund accounts too.
- **The ledger is rebuilt from the AFC documents** by `npm run import:afc-cert` (flags in
  `ingest/src/afc/importDocumentsMain.ts`). Without `--apply` it rolls back after its report. A changed contribution
  amount is a mismatch, never overwritten.
- **A cartola true-up is P/L, never capital**, and is refused when the period's contributions in the ledger differ from
  the cartola's total: it must not absorb a missing one as commission. Months before the certificate's first payment or
  after its last are the statement's own, until a certificate reaches them.
- **A withdrawal the account's next stored valuation shows as emptying it closes with exactly the cuotas held.**
- **Full price history:** `npm run backfill:afc-cic -w nw-tracker-server`.

**Fintual** (`fintualGoalsApply.ts`, `fintualGoalsReadRequest.ts`, `fintualRealAssetNav.ts`, `fintualPublicSeriePrice.ts`, `fundUnitDaily.ts`,
`fintualGoalNavs.ts`, `fintualGoalChecks.ts`)

- **A closure day older than the applied one never moves the sync state back**: only that day's cuotas are written.
- **The server never asks Fintual for what is the person's.** Ingest reads the goals (`broker.goals`); the sync only
  asks for that read, every 15 minutes while the source is stale. The ask is no success: the read is recorded when it
  arrives, or as a failed attempt from the run's report (`fintualGoalsRead.ts`). What the server still fetches names
  nobody: official serie prices, the list of series, the Risky Norris basket.
- **A goals read is judged on the clock it was made at** (`read_at`), never the server's, and an older one than the last
  applied changes nothing: the state holds one day, not a history.
- **The sync saves only the state fields it changed** (`saveGlobalSyncStateChanges`): a goals read can be applied while
  it waits on the network.
- **A goal read from the web has no second statement of its NAV**, so its `nav` check is left unjudged.
- **Valor cuota is Fintual's valuation divided by Fintual's own share count**, never by the ledger's cuotas, which lag
  while cash is in transit.
- **A goal with no Fintual price this poll writes nothing.** Never infer one from NAV and cuotas.
- **A missed day is a stand-in at the next published value, never a carry of the previous one**, which moves the missed
  day's whole change into the next day's P/L. The official public serie replaces it.
- **A published bar the official serie corrects beyond tolerance is a step error**: the evening derivation was wrong.
  By hand, report first: `npm run fintual:backfill-cert-fund-units` (flags in its header).
- **A live goal is matched by its id only.** Only the certificado import may fall back to the name.
- **The tracked goals are rows** (`fintual_goals`, `fintualGoals.ts`), never a list in code: an install has none until
  one is declared (`fintualGoalDeclare.ts`), which creates its account under `import:fintual|goal=<goal id>`. The goals
  from before the table keep `import:fintual|cert|key=…`, so a goal's key is told by `isFintualGoalImportKey`, never by
  one prefix. Nothing declares a goal from a mail's body: none prints the goal's id or its public serie. A mail that names
  a goal no account carries creates a valueless account under `import:fintual|goal-name=<name key>`
  (`fintualNamedGoals.ts`), which is not a goal key: declaring the goal of that name (or of a confirmed other name) gives the account the goal's key.
  Its `fintual_named_goals` row stays; only while the account is still known by name may its cuotas sum below zero
  without a throw (`negative-units:<account>` says so), so declare such a goal with its deposits on file (its certificado).
- **The sync declares an untracked goal only once a price proves its serie** (`fintualGoalDiscovery.ts`): its own
  valor cuota of every closure day the polls saw against those days' official prices of every Chilean serie of its tax
  kind, one serie alone on all of them and at least five days. The comparison has a tolerance, so one day proves
  nothing, and a day that disagrees is never dropped. Never pick the serie from the goal's or the fund's name, and never
  fail the poll for a goal it cannot prove: that goal stays a note. The certificado proves a goal the same way, one that
  holds no cuotas today included («The certificado only adds»); with no certificado such a goal is declared by hand.
- **The daily check of the official prices looks back its own window, and once to a goal's first movement**
  (`fintualSeriesMissingEarlyPrices`), for a goal just declared.
- **A certificate's scratch price is the `cert_scratch` column**, never read from the note: display readers skip it and
  have no fallback.

**Equity and crypto closes** (`equityEodSync.ts`)

- **Crypto closes are dated in UTC** and only a completed UTC day is stored.
- **A NYSE close is settled only by Yahoo's own daily bar.** The chart meta stands in until then, since it can be a
  print from before the closing auction. Santiago and London have no meta path, and their post-auction behaviour was not
  measured.

**Risky Norris proxy** (`riskyNorrisProxyMtm.ts`, `rnProxyValuationDay.ts`, `fxObservadoFrame.ts`)

- **The proxy is framed on the NYSE session day, never the Chile calendar day**, which rolls before New York's does.
- **The pending-cuota hold reads the series' own published rows, never the sync state**, which also asks whether today's
  positions reconcile. It applies per date: every day of a held block has the same value, so its day P/L is 0.
- **A US holiday that Chile works is a valuation day that moves by fx alone.**
- **The proxy's fx is the dólar observado frame, not Yahoo's close**: a Fintual cuota embeds Chile's interbank dollar.
  Every other dollar account keeps the live rate. Never carry the last published observado past a pending estimate.
- **The observado frame is a live input only while its window is open.** A closed window's average is prints on file,
  and a pending day's prints outlive the quote retention (`pendingInterbankWindows`).
- **The composition anchor is the cuota's own session, never Fintual's positions date** (`resolveCompositionAnchor`).
- **The SPXS to SPY mapping is pricing only**: the stored basket keeps Fintual's own tickers (the fund holds no SPY).
- **`anchor_fx_clp` is informational**: nothing prices from it.
- **The composition slots measure when Fintual publishes** (`rnCompositionSlots.ts`): trim them once the log shows it.

**Watchlist composite** (`watchlistComposite.ts`)

- **A day is blanked only on `NoPriceForDayError` for that day**: anchor, gap and stale-sync errors throw.

## Live market quotes (intraday)

**Poll and stream** (`liveMarketQuotesScheduler.ts`, `liveMarketQuotesSync.ts`, `yahooPriceStream.ts`,
`liveQuotesFlushPolicy.ts`)

- **Request handlers read `live_market_quotes` only**, never Yahoo. `GET /api/watchlist` never fetches history either.
- **A flash means a real move** (the user's choice): the stream writes changed prices at a bounded pace, since each
  write rebuilds caches.
- **Ticks sit on wall-clock multiples of the cadence**: a timer from boot shows yesterday's close into the session.
- **A wholesale poll failure retries, a partial one never does** (Yahoo throttling), and neither does a thrown sync.
- **Manual sync:** `npm run live-quotes:sync -w nw-tracker-server`.
- **Env:** `LIVE_QUOTES_STREAM_ENABLED=0` means polling only. `config.ts` lists the rest.

**The day a price belongs to** (`equityQuote.ts`, `rates.ts`, `liveDayAnchor.ts`)

- **After the close and in a lunch break, hold the session's last print** until the day's bar is stored or the market's
  local midnight. Without it readers take the previous bar and show a 0 day P/L.
- **A today mark converts at the mark date's rate in every branch**: live while its fx day is open, the stored close
  after. Never price today's bar at the stored row on or before today: between the NYSE close and the fx day end that
  is yesterday's rate.
- **Before a market opens, its accounts convert at the prior session's rate.** Dollar cash floats from Chile midnight.

**Cache invalidation and what a response read** (`cacheDependencies.ts`, `liveInputsHeader.ts`,
`liveQuotesStamp.ts`, `cacheRegistry.ts`)

- **A new reader of `live_market_quotes` reports through `noteLiveTickerRead` or `noteLiveFxRead`**, or its cache
  survives the tick.
- **A switch decided by the clock or the sync state reports what it would read whatever it decides**, or entries cached
  before it survive every tick and read 0 day P/L.
- **Read live prices only where they are shown.** Group-page order is by yesterday's close, an account page builds only
  its own dashboard row, and an empty position or chart-inactive check reads no quote. Otherwise pages refetch on every
  tick.
- **The clock switches where today's price comes from and writes no row, so each switch is announced**: a market phase
  change (`marketSessionEdges.ts`), a live quote aging out and the fx day end (`liveQuoteExpiry.ts`). A cached account
  row has no age limit, so a silent switch leaves it apart from the card built beside it and the value map throws. Both
  also run at request entry when due (`clockMoves.ts`): a new such switch joins one of them.
- **A response that read a market's live day anchor names `$anchor:<market>`** and is refetched when it rolls.
- **A person's own API write is not announced to the stamp** (`runAsOwnWrite`): that client refetches what it touched.
- **A process-lifetime memo of database state belongs in `dbStateMemo`**, never a plain `Map`.
- **To find where a response reads live prices**, record the stack of each `noteLiveTickerRead` call while building it.
- **A new cache is a family and a key builder, with no invalidation call.** A new table needs change-log triggers
  (`docs/cache-registry.md`).

**Off-hours prices** (`offHoursPrices.ts`, `marketSessionEdges.ts`, `rnProxyOffHours.ts`)

- **Off-hours trades are stored apart and never read as regular prices.** They are stored with the setting off too, so
  a switch finds them. The demo stores none.
- **With the setting off the cache keys are the bare ones**, so it builds exactly what it built before.
- **Options and the benchmark's own levels stay on official prices.**
- **The Risky Norris overlay is today only, with the dollar flat, and never on the goals NAV**, which holds cash in
  transit that does not move with the basket.

**Forex day and pairs** (`forexDay.ts`, `fxLive.ts`, `fxYahooEodSync.ts`, `rates.ts`)

- **The fx day ends at 17:05 New York and weekends read Friday's close.** No weekend rows are stored.
- **A day's fx close is write-once.** Yahoo's daily bar is a different print and only fills days never observed.
- **The buy and sell inferred for a payment day are stored by the global sync** (`storeInferredBidAskOfPaymentDays`), after
  the day's close: no request writes a rate.
- **The dólar observado is stored apart**, in `fx_daily_bcentral`, from the market rate in `fx_daily`.
- **Every core pair has a live rate**, on one session, the dollar's fx day, so figures in two currencies read the same
  day. Between the day end and the stored close, today reads the session's last live row, never yesterday's close.
- **A flow dated today converts at the stored rate**, so the history part of the daily series reads no live input.
- **Today's EUR/CLP is EUR/USD times USD/CLP** while EUR/USD has a quote dated today, since `eur_daily` is a day late.
- **Only an empty `fx_daily` loads the whole dollar history by itself**, at its first sync; a card import needs the
  rates of its old days, so that sync runs before the first import.
- **By hand:** `npm run backfill:yahoo-fx-usd -w nw-tracker-server` fills gaps only, and `backfill:sbif-fx-eur` loads
  the observado and the euro.

## Dashboard clocks (`dashboardClocks.ts`)

- **The client does no market arithmetic**: it ticks the time and re-reads at the next edge.
- **A clock closes at the exchange's own close**, without the close grace, which is for prices.
- **A new market needs its `MARKET_LABELS` entry**, or `marketLabel` throws.
- **`unknown` is the one place an uncovered day of a `throw`-coverage market is read as a state**, checked before asking
  for session times, never with a catch.
