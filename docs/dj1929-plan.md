# DJ 1929 from the ledger, checked against the brokers' files

Status: phases 1–6 built (2026-12-19). Phase 0 done for Fintual.

What the build changed from the phases below (the rule is in `.claude/rules/tax.md`):

- **Scope is the F22's, not `FOREIGN_BROKER_COUNTRY`:** that list names only IBKR, so Fintual's
  and Racional's US securities would fall out. The builder reads the F22 draft's population
  (`foreignEquityAccounts`) and its dividends, sales and observado, and asserts it agrees.
- **The address is a table, `instrument_issuers`** (migration 454), not columns on the registry:
  `market_symbols`' write-log trigger lists every column.
- **A missing fact is a `blocked` payload, not a 409:** the page lists every missing fact with its
  command; only the CSV route refuses (open year, not built, no rows).
- **Phase 4:** the kind is `broker.dj1929_file` (a document ref, the file's sha256); the file is
  stored as `broker_dj1929_files` + `broker_dj1929_rows` (migration 455), keyed by broker and año
  tributario, other bytes replacing the rows (no `superseded/` folder: a correction mail lands
  beside the first file, the importer sends the newest per year, `newestDj1929Files`). The
  parser is `parseDj1929Csv` in the contracts (the inverse of `formatDj1929Csv`, one case file),
  not an ingest-only one; the file has no resumen to add up to, so the check is the strict layout.
  Fetch `npm run fetch:fintual-dj1929`, import `npm run import:dj1929-broker-files [-- --apply]`
  (ingest), neither wired into a poll yet (the mail comes once a year, late March). Racional's
  upload is not built: its layout is unseen.
- **Phase 5:** comparing at the app's own basis would differ every year: Fintual converts at the
  first observado of January and prices at the 30 December close (AT2026) or the 31st (AT2025).
  The comparer finds the basis that reproduces the file from the app's dollars and compares at it,
  naming it as a note (`rate`, `price_date`). Fintual's share count differs from the ledger's in
  the sixth decimal (a reinvested dividend), so the value's tolerance is 1 peso + 0,00001 share.
  Both real files (AT2025, AT2026) agree on a snapshot copy. Gains and losses are compared as the
  F22 frame states them, not re-converted. The condition is settled inside the import's
  transaction and in the nightly `ledger_integrity_check` (section `dj1929`), not a task of its own.
  Open: gains and losses are compared as the F22 frame states them (±1 peso), never at a broker's
  basis. Neither real file has a sale (both print 0), so how a broker converts a sale's result is
  unseen; the first year with a sale at a broker may differ for that reason alone, and the
  comparer then needs the broker's rule for it.

## Why

The SII's Declaración Jurada 1929 («operaciones en el exterior») lists every foreign investment a
Chilean resident held during the year: per asset its value on 31 December, its gains and losses
from sales, and the dividends it paid with the foreign tax withheld. Each broker mails a CSV in the
SII importer's format (Fintual: `dj1929_formato_sii.csv`, mail «Operación renta <year>: todo lo que
necesitas para declarar tus inversiones en Dólares y Acciones»; Racional sends its own), but each
file covers only that broker, and the SII's importer takes one file per declaration. Today the
owner merges them by hand, or types every row on screen.

The app already holds every holding, every sale's result and every dividend's gross and
withholding, across both brokers. It can write the one merged file itself. The brokers' files then
stop being the input and become what the app's file is checked against: a new «stated by a source»
comparison (docs/invariants.md §2), each broker's file against the app's rows for that broker.

Fintual's guide: https://ayuda.fintual.cl/es/articles/7010875-guia-paso-a-paso-para-completar-la-declaracion-1929
(its planilla: https://ayuda.fintual.cl/es/articles/7011262-entendiendo-la-planilla-de-tus-inversiones-en-acciones).

## What a 1929 row holds (from Fintual's guide)

All in Sección B («Datos de los informados»); the «Cuadro resumen final» totals it.

| Row | Operación | Fields |
|---|---|---|
| An asset | «13.- Ganancias de capital» | name, tax id, country, relación «99» (none), participación 0, monto actualizado al 31.12 (value on 31 December), rentas del exterior (gains on sales), pérdidas en el exterior (losses on sales) |
| A dividend payer | «10.- Dividendos» | name, tax id, country, domicilio, ciudad, rentas del exterior (dividends received), impuesto pagado en el exterior (tax withheld) |

The guide also says that every foreign investment goes in one declaration (a broker's file alone
means a rectificación later), and that the 1929 should be filed before the F22 in April, since the
F22 carries the same foreign income. It gives 30 June as the deadline. Its own dates conflict, so
check the date against the SII's calendar each year.

## What the app has and lacks

Has:

- **Holdings on 31 December:** each foreign holding's units and value (`accountHoldingQtyAt`,
  `holdingPriceAt`, `holdingPositionsOn`).
- **Sale results:** each foreign share sale (`foreignShareGainsForYear`, `f22/foreignShares.ts`),
  priced under the F22's default frame (`usd_31dic`, Oficio 3748/2021; `clp_ipc` beside it).
- **Dividends:** gross, withholding and withholding country per dividend (`dividendFacts`,
  `movement_dividend_details`), and which payer the cash came through (`taxFacts/payers.ts`).
- **Country:** from the registry's ISIN (`isinCountry`), which the US estate-tax meter already
  requires for every held stock.
- **The 31-Dec observado** the F22 converts with (`yearEndObservado`).

Lacks:

1. **The issuer's domicilio and ciudad** (dividend rows only). These become instrument fields, set
   once per ticker by hand. The «tax id» Fintual prints is the security's CUSIP, which a US ISIN
   carries (`US` + CUSIP + check digit), so it comes from the registry's ISIN (phase 0 found this).
2. ~~The SII importer's CSV layout~~ — read from Fintual's files in phase 0 (§ Layout).
3. **The brokers' files themselves**, as stored readings.

## Phases

### 0. Learn the format (by hand, no code)

- **Done 2026-12-19 for Fintual** (§ Layout); Racional's first file comes for AT2027. Pull the
  brokers' 1929 files from the owner's mail. Read each whole: column order, separators, number format (Chilean thousands? whole
  pesos?), encoding, header row, how a holding with no sales and a dividend-only payer are written,
  how the tax id and country are spelled (code or name).
- Write the layout down here (§ Layout, to fill) with the SII's own importer spec if the SII
  publishes one for the 1929 («formato de importación»; look under the DJ's instructions).
- Make a synthetic fixture of each broker's file: same shape, invented values
  (`scrub:capture`'s fail-closed rule, read by hand before committing).
- Settle the open questions below that the files answer (the conversion rule above all).

### 1. Registry: address per instrument

- Tax id = the CUSIP inside a US ISIN, the ISIN itself for any other (`dj1929TaxIdOfIsin`,
  contracts `formats/cusip.ts`, pinned by a case file; question 10).
- Migration: `instruments.issuer_domicile`, `issuer_city` (nullable text), with the audit trail
  the ISIN has.
- `npm run instrument:set-issuer -w nw-tracker-server` (report-first like `instrument:set-isin`;
  no arguments lists the foreign instruments held in any year that lack one).
- A foreign instrument the 1929 needs without them makes the builder throw, naming the tickers
  (the estate meter's `UsEstateIsinMissingError` shape: a 409 the page words with the command).

### 2. The builder (`server/src/dj1929/`)

Pure over facts, like the F22 blocks: `buildDj1929(incomeYear) → { rows, totals }`.

- **In scope:** what the rule in one place (`dj1929Scope.ts`) decides. Start: every holding of an
  instrument whose ISIN country is not Chile, held at a foreign payer
  (`FOREIGN_BROKER_COUNTRY`), with a balance at any time in the year (Fintual's «mantuviste saldo
  durante el año»); a resident year only (`residencyForIncomeYear`: a non-resident year has no
  1929; a departure year covers the resident window — confirm). Open questions below for cash,
  coins, London ETFs and US retirement accounts.
- **Asset row per instrument** (summed across brokers holding it): value on 31 December at the
  31-Dec observado, gains and losses as the F22's sale results under its default frame, summed
  separately (gains positive, losses positive).
- **Dividend row per payer instrument:** gross and withholding at the observado the F22's
  dividends use (`f22/dividends.ts`). A dividend without its gross / withholding detail throws, as
  it is pending on the F22 (no estimate on a sworn declaration).
- **Each row keeps its brokers** (`by_broker`: the same figures per broker), for phase 4.
- **Held to the F22 in the same build** (`assertDj1929AgreesWithF22`): Σ gains − Σ losses = the
  F22's foreign share total (`foreignShares.totalClp[defaultMode]`); Σ dividends and Σ withholding
  = the foreign dividends the F22 declares (1104 / 748 parts). A difference throws: both read the
  same facts, so it is a bug.

### 3. Export and the page

- `GET /api/tax-return/dj1929?tax_year=` → the payload (rows, totals, brokers, comparison of
  phase 4); `GET /api/tax-return/dj1929.csv?tax_year=` → the file in the SII importer's layout
  (a contracts formatter, pinned by the phase-0 fixtures: the app's file for the fixture's facts
  must equal the fixture byte for byte).
- Tax return page: a «DJ 1929» section (folded, last among the F22 sections; `TaxDetailList`, one
  row per 1929 row, server-built), with «Download CSV». The year rule is the page's: the open year
  is provisional (latest observado), said in the section, and its CSV is refused until the year
  closes.
- i18n keys for the section; `formatF22Pesos` for figures.

### 4. The brokers' files as stored readings

- **Fetch:** the broker mail connector stages the attachment (Fintual's subject; Racional's from
  phase 0) into `cfraser/dj1929-broker-files/<broker>/<tax year>/`, ledger key = message id. One
  file per broker and year; a second one with other bytes (a broker's correction) supersedes the
  first, kept under `superseded/`.
- **Parse and store:** ingest kind `broker.dj1929` (`ingest-protocol.md`), a parser in
  `ingest/src/brokers/` against the fixtures, rows into `broker_dj1929_rows(broker, tax_year,
  operation, tax_id, name, country, fields…, source_file, message_id)` (migration). A file whose
  rows do not add up to its own resumen throws (fail fast at import).
- A hand upload for a file that came another way goes through the account's upload, never the
  inbox (`project_inbox_no_hand_drops`).
- **Issuer addresses come from these files, approved by the owner** (owner's decisions,
  2026-12-19): a dividend row's domicile and city are offered for its security when it has none,
  matched by the tax id to the registry ISIN — the import reports it `missing` and writes nothing,
  and the triage's `reminder:` rules offer it as a fix on the Activity page (no match: the row is
  reported, nothing offered). An address already
  on file that a broker prints differently is a finding, not an overwrite; `instrument:set-issuer`
  stays for a payer no broker file covers. A broker's tax id for a non-US security is read the
  same way and answers open question 10.

### 5. The invariant

- **Compare per broker:** each broker's stored rows against the app's `by_broker` rows for that
  broker, keyed by tax id (else ISIN, else name — decided in phase 0), field by field: value on
  31 December, gains, losses, dividends, withholding. Rows on one side only are differences too
  (a holding the app has and the broker does not report, or the reverse).
- **Tolerance:** decided in phase 0 from the first comparison (1 peso of rounding per field is the
  starting guess). A systematic difference (the broker converts at another rate) is a finding to
  settle once, by law, not a tolerance.
- **Show:** the DJ 1929 section gets an «informed» column per broker, amber where it differs (the
  F22 rows' `informed_differs` rule; the server sets `differs`, the client picks).
- **Notify:** `dj1929-broker:<broker>:<tax year>` («DJ 1929 differs from <broker>'s file»),
  raised once while open when a stored file differs, resolved by a rebuild that agrees (a new
  file, a ledger fix). Triage tier `rules` with no rule at first.
- **Run:** after each broker-file import and nightly in `ledger_integrity_check` for the last
  closed year while it is still unfiled (a ledger change after the file arrived can open it).
- Docs: a row in docs/invariants.md §1 «Brokers», the condition key in AGENTS.md's list, the
  section in `.claude/rules/tax.md`.

### 6. Demo

Built (2026-12-19): the demo's dollar broker account carries `broker_cash` `racional|usd`, and the
generator writes Racional's file for each closed resident year with rows there (AT2019–AT2024) from
the app's own per-broker rows (`dj1929AppRowsByBroker`) on Fintual's basis (the first observado of
January, each dividend rounded on its own), through the real receiver; every one agrees, with the
rate note. The US payers' issuer addresses are declared instrument facts. Not done: a differing row
in the worst-case data (the page's amber state was checked once with a synthetic file instead).
AT2024 builds since the Irish ETFs print their ISIN (question 10, 2026-12-19). The demo opens on
AT2027, a non-resident year: the comparison is under AT2019–AT2024.

## Open questions (answer from the files, the SII, or the owner)

1. **Conversion — Fintual's rule found, the year-end observado is not settled.** Checked
   2026-12-19 against the ledger (AT2026, read-only on the home server). Fintual reproduces to the
   peso with ONE rate for the whole file, the observado the SII lists for **2 January** of the next
   year (the first one after 31 December): the value on 31 December = units × the **30 December**
   close (not the 31st's) × that rate; each dividend's gross and withholding × that same rate
   (not the payment day's), rounded per dividend, then summed. The SII's own table
   (`sii.cl/valores_y_fechas/dolar/dolar<year>.htm`) has no value for 31 December 2025 (a bank
   holiday) and 911,18 for the 30th. **The app's `fx_daily_bcentral` has a 31 December 2025 row
   the SII's table does not** (its 26, 29 and 30 December rows match the SII's), and the F22's
   `yearEndObservado` (`f22/year.ts`, «on or before 31 December») reads that row. So three
   candidates for «the observado at 31 December»: the app's 31 December row, the SII's last
   listed day of the year (30 December), and Fintual's first day of the next year. Settle which
   the law means before the builder exists — it moves the F22's foreign figures too. Fintual's
   closing price is its own choice: the app values at the 31 December close and reports the
   difference.

   **Traced (2026-12-19).** The 31 December row is the Banco Central's own: `sbif_usd` stores
   series `F073.TCO.PRE.Z.D` as the API serves it, keyed by publication date
   (`fxObservadoFrame.ts`). That series has an observation dated 31 December in every year,
   weekends included (2022 a Saturday, 2023 a Sunday), equal to none of the days around it; the
   SII's table has 31 December blank in 2022, 2023, 2024 and 2025, and lists everything else the
   same. So the Banco Central publishes a year-end observado the SII's table leaves out. Fintual
   is consistent across AT2025 and AT2026 on the rate (the observado dated the first banking day
   of January, formed by the last banking day's trades), not on the price (the 31 December close
   in AT2025, the 30th in AT2026). The year-end observado the app reads and the one Fintual reads
   differ: by 0,02 %, 0,85 %, 0,31 % and 0,80 % at the ends of 2022 to 2025.

   **What the texts say (read 2026-12-19).** The AT2026 F22 instructions for línea 12 (code 1104,
   `sii.cl/servicios_online/renta/2026/archivos/l12_instruccion.pdf`, §12.3) give no date: «La
   conversión a moneda nacional … se deberán determinar conforme lo dispuesto en el artículo 41 A
   de la LIR, cuyas instrucciones se impartieron mediante la Circular N° 31 de 2021». Circular 31
   §1.3.2.2 (already quoted in `f22/foreignIncome.ts`): a taxpayer without books converts at the
   «paridad cambiaria vigente al término del ejercicio». No SII page found states a peso figure
   for the dollar at 31 December; the 1929's own instructions were not reachable (the SII's
   instructions index answered 404). Fintual's help articles state no rate either, but its
   `detalle_operaciones.xlsx` does: «Tasa de cambio a CLP» 907,13 on every 2025 dividend (the
   observado dated 2 January 2026), while its foreign-currency sheet prices each day at the
   observado dated that day (publication-date keyed, as the app stores them).

   **Reading.** «Vigente al término del ejercicio» is the observado in force on 31 December: the
   one the Banco Central published that day, which is what the app reads (`fx_daily_bcentral` on
   or before 31 December). The 2 January value only comes into force after the year ended, and
   the SII's table leaves 31 December blank as a bank holiday, not because nothing was in force.
   So the app keeps its rule, and a broker file converted at another rate is a finding the
   comparison names («converted at the observado of <date>»), not a difference to chase row by
   row. Unconfirmed until an SII text or ruling says it outright: keep this paragraph's sources
   beside the rule in `.claude/rules/tax.md` when the builder lands, and ask an adviser before
   filing if the owner wants certainty.
2. **Gains frame:** `usd_31dic` (the F22 default) or `clp_ipc`; the 1929 should state what the
   F22 declares.
3. **Dollar cash at a foreign broker** (Fintual USD, Racional USD) and its interest: a 1929 row?
4. **London ETFs** (Irish-domiciled, ISIN `IE…`): in scope, country Ireland.
5. **US retirement accounts and the HSA** in a resident year (if any are held then): in scope?
6. **Coins on a foreign exchange:** none today (Buda is Chilean); out of scope until one exists.
7. **Departure / arrival years:** which window the 1929 covers.
8. **Key between files:** the tax id column (Fintual prints the CUSIP; Racional's file unseen).
9. **Several brokers holding one instrument:** one asset row summed, or one per broker? The SII
   row is per foreign entity, so one summed is the guess; the files may show otherwise.

10. **A non-US security's tax id** (an Irish ETF): ISIN, or its own country's number?
11. **Which day dates a dividend.** Fintual dates each dividend by its record date (its
    `detalle_operaciones.xlsx`); the ledger books it on the payment day, which the F22 reads. The
    two fall in different years when the record date is in December and the payment in January.
    (Fintual's AT2025 file has no dividend row, rightly: the position opened in December 2024 and
    its first record date was 31 January 2025.)

### What the texts say, and a recommendation per question (researched 2026-12-19)

Sources read: the SII's DJ 1929 instructions (AT2025,
`sii.cl/declaraciones_juradas/suplemento/2025/instruccionesDJ1929.pdf`; AT2021 the same on
these points), Circular 31 de 2021 (art. 41 A / 41 B), SII FAQs 6953 and 6962, Res. Ex. 123/2025
(deadline), Fintual's help articles (7010875 «guía paso a paso … 1929», 7011262, 8991767, 13764983)
and Racional's (6010953 «paso a paso para declarar mis stocks», 7183034, 6104285, 9247904). Every
decision below, taken or deferred, is checked again in the tax season (§ «Tax season review»).

1. **Rate.** The 1929's own instructions now say it outright (Sección B): «el tipo de cambio o
   paridad vigente al 31 de diciembre del año respectivo que se informa, según publicación del
   Banco Central de Chile», for every amount of the section (values, rentas, taxes). That is the
   app's rule (the Banco Central's observado dated 31 December). Racional says «dólar observado a
   fin de año» without a date; Fintual's files use the one dated the first banking day of January.
   **Recommendation: keep the app's rule**; a broker's other rate stays a basis note, as built.
2. **Gains frame.** The 1929 has no frame of its own: «Rentas del exterior» takes the gain, «Pérdidas
   en el exterior» the loss, both in pesos at the 31 December rate. Art. 41 B N°3 (reproduced in
   Circular 31): a taxpayer outside the corrección monetaria regime computes the gain on foreign
   shares by art. 41 inciso segundo — the IPC reajuste behind the F22's `clp_ipc` frame; the
   `usd_31dic` frame rests on Oficios 3748 and 2620 de 2021 (`f22/foreignShares.ts`). Racional
   computes FIFO in pesos; neither broker mentions IPC. **Recommendation: keep the 1929 equal to
   what the F22 declares** (its default frame, the lower of the two), as built; settle the frame on
   the F22's side, not here. The first year with a sale at a broker shows which frame it used.
3. **Dollar cash at a broker.** Racional: «La DJ 1929 solo considera operaciones, por lo que no
   incluye el saldo en dólares», and lists operación 11 «Intereses» with a Tax-ID «solo SWEEP/cash».
   SII FAQ 6953 puts a foreign *bank account* in the 1929 under code 21 (its balance at year end);
   it says nothing of broker cash. **Recommendation: no row for the balance; an operación 11 row
   for sweep interest.** The interest was already booked (`savings_earnings` on Fintual USD by the
   wallet feed, on Racional USD by the crawl); what was missing was the F22: both brokers read as
   Chilean, so 1104 left it out. **Done 2026-12-19:** a broker cash's `interestCountry`
   (`BROKER_CASH_INTEREST_COUNTRY`, `taxFacts/payers.ts`) puts their dollar interest in 1104; the
   open AT2027 draft gains its 1104 interest; no filed year and no 1040 moves.
   **Operación 11, built 2026-12-19:** the SII's row (`instruccionesDJ1929.pdf` AT2025) names the
   entity «pagadora de la renta», its Tax-ID «que tuviera» and country, no domicile or city (those
   are for operations 5, 9, 10 and 21), the gross in «Rentas del exterior»; Racional's help prints
   the instrument name, a Tax-ID and an address marked «Solo SWEEP» and names no payer (its
   custodian is unconfirmed; one third-party page says DriveWealth). So the payer is a fact
   (`dj1929_interest_payers`, migration 456, keyed `broker:<slug>` / `bank:<issuer>` by who stands
   behind the account), never derived: set by hand (`npm run dj1929:set-interest-payer -w
   nw-tracker-server`, report-first; no arguments lists the payers) or approved from a broker file's
   interest row when none is on file (the import reports it `missing` and the triage offers it as a
   fix: a broker may print its sweep instrument, «SWEEP/cash», as the payer; a differing one is
   reported, never overwritten). The build
   writes one row per payer of the F22's foreign interest lines (dollars summed, × the year-end
   observado; no address, no tax paid) and is `blocked` (`interest_payer_missing`) until each payer
   has one; the brokers' files carry interest rows (an empty tax id allowed, address optional,
   field 19 optional), and the comparer holds a broker's interest rows, summed, against the app's
   interest at that broker, each credit rounded at the basis rate, within 1 peso per credit,
   matched by operation (the names differ: the app's payer, the broker's «SWEEP»). Bank interest
   is never compared. Left for the tax season: the payer's name and tax id as Racional's file
   prints them (and Fintual's, if its AT2027 file has an interest row: if it has none while the app
   has interest at Fintual, the comparison differs on that row — decide then whether that is a
   broker omission or a reason to compare interest only when the file lists it).
4. **London / Irish ETFs.** In scope: «inversiones, cualquiera sea su naturaleza» in shares or
   cuotas of a foreign entity; country `IE`. See 10 for the tax id.
5. **US retirement accounts and the HSA.** No text names them; the scope words are broad and the
   only pension carve-out is the Chilean AFPs'. **Recommendation: leave them out** while no
   resident year holds one (the owner's do not; the demo's are in non-resident years); if one
   ever does, ask an adviser before building it.
6. **Coins on a foreign exchange.** Unchanged: none held; out of scope until one is.
7. **Departure / arrival years.** Obliged: «contribuyentes con domicilio o residencia en Chile»
   (instructions II.1.a, FAQ 6962); no text splits a year. **Recommendation: keep `not_built`**
   for a split year; it touches only the demo person. Build it only if the owner's residency
   ever changes, with an adviser.
8. **Key between files.** Fintual prints the CUSIP in «Tax-ID»; Racional's file is still unseen
   (its help names only the column). Racional ships «reporte-operaciones-stocks-<year>.csv» in the
   app («Declaración en Chile») and by mail before 15 April, says «Agrega una fila por operación»
   and «No edites el archivo CSV». **Recommendation: keep the tax id, then the name**; read the
   first real Racional file in the tax season and pin it as a fixture.
9. **One instrument at two brokers.** The SII is silent (a row = operación + entity). Fintual tells
   the client to «agregar nuevas filas en la Sección B según te hayan informado las otras
   instituciones» — appending, which would give one row per broker. **Recommendation: keep one
   row per entity, summed** (what the row is), and look in the tax season whether both brokers report the
   same security; if they do and the SII's importer refuses a repeated entity, that decides it.
10. **A non-US security's tax id.** The instructions: «el código de identificación tributaria que
    tuviera la entidad extranjera» — the entity's, if it has one; nothing names the ISIN. Brokers
    print a security identifier for US shares (the CUSIP, not the issuer's EIN), so they read the
    column as the security's id. **Recommendation: print the ISIN for a non-US security** (it
    unblocks LIN, CCJ, CSPX and VWRA), confirmed or replaced by what Fintual prints for LIN in its
    AT2027 file. **Built 2026-12-19** (`dj1929TaxIdOfIsin`; country = the ISIN's prefix; a broker
    file's row matches the registry by the same id). If Fintual prints another id for LIN, its
    AT2027 comparison differs on that row: follow the file then.
11. **Which day dates a dividend.** Rentas are «percibidas o devengadas»; Circular 31 converts on
    «el día en que se han percibido o devengado». A person's global complementario is on what was
    received. **Recommendation: keep the payment day** (the F22's); a broker that dates by record
    date is a difference to read in the tax season, only in a year with a December record date paid in
    January.

Deadline: 30 June of the año tributario (Res. Ex. 123/2025 for AT2026; AT2027's Res. 135/2026 not
confirmed). The SII's importer layout is not published as a text found here; the fixtures stand in.

## Tax season review (AT2027)

Two reminders on the home server raise these as «Needs attention» (`reminders.ts`, AGENTS.md
«Reminders»), each with the year's live state, and the triage offers the facts the brokers' files
state as fixes to approve (`reminder:` rules):

```
npm run reminder -w nw-tracker-server -- --add --on=2027-03-01 --title="DJ 1929 AT2027: set what blocks it" --text="Pre-tax season: set what the app's DJ 1929 for AT2027 still lacks (docs/dj1929-plan.md «Tax season review»)." --check=dj1929:2027 --resolve=when_clear --apply
npm run reminder -w nw-tracker-server -- --add --on=2027-04-01 --title="DJ 1929 AT2027: tax season review" --text="Fintual and Racional files in? Go over «Tax season review» in docs/dj1929-plan.md before filing (deadline 30 June)." --check=dj1929:2027 --apply
```

Pre-tax season (now → March): set what blocks the open year (`interest_payer_missing` for each
payer the F22's foreign interest names, issuers, dividend detail), so the year builds the day it
closes. Tax season: when both brokers' files are in — Fintual's mail around 30 March, Racional's
before 15 April — and before filing (deadline 30 June), check again every decision above, the
taken ones too:

- **Rates:** which observado each broker used this year (the page's basis note: date and rate),
  and the close date for the value; whether the app's 31 December observado still matches the
  SII's instruction text for AT2027.
- **Racional's file:** its layout against the fixture (field count, Tax-ID, «una fila por
  operación»), whether it lists sweep interest (operación 11) — its Nombre, Tax-ID, País, whether
  it fills the address the SII leaves blank and what it puts in field 19 —, and whether it agrees.
  Its interest row fills `broker:racional`'s payer when none was set — check that what it filled
  names an entity (the help suggests it prints the instrument, «SWEEP/cash», which the SII's
  «entidad pagadora» is not) before downloading the app's file; one set by hand is kept and the
  importer prints the difference without failing (question 3).
- **Interest-only file:** a broker file with interest rows and no asset or dividend row gives the
  comparer no row to find its basis from, so a broker converting at January's rate reads as
  differing; look at it then.
- **Interest rows:** whether Fintual's file lists its sweep interest (operación 11); whether the
  SII's importer accepts an interest row with an empty tax id (the bank's, if it has none on file);
  each broker's interest against the app's at its basis (question 3).
- **LIN** in Fintual's file: what it prints as Tax-ID (question 10) and the country.
- **Gains:** any sale at a broker in 2026 — which frame its file used (question 2).
- **Overlap:** a security at both brokers, and how the merged file should carry it (question 9).
- **Dividends:** any December record date paid in January (question 11).
- **Texts:** the AT2027 1929 instructions and Res. 135/2026 for anything new.

## Layout (phase 0, 2026-12-19)

Read from the owner's two Fintual files (AT2025 `dj1929_formato_sii_2024.csv`, AT2026
`dj1929_formato_sii.csv`; mails «Operación Renta 2025 por tus inversiones» 2025-04-03 and
«Operación Renta 2026 por tus inversiones en Fintual» 2026-03-31, from `hola@fintual.com`, each
beside a `detalle_operaciones*.xlsx`). ASCII, CRLF line ends, `;` separated, **no header row**,
19 fields per row, amounts whole pesos with no thousands mark, the participación with a dot
decimal. Example rows (invented values):

```
13;;SPDR S&P 500 ETF Trust;78462F103;US;;;99;000.00;512345;0;;0;;;;;;
10;;SPDR S&P 500 ETF Trust;78462F103;US;State Street Bank and Trust Company One Lincoln Street Boston, MA 02211 USA;Boston;99;000.00;;5432;;;;;;;;812
```

| # | Field | Asset row (13) | Dividend row (10) |
|---|---|---|---|
| 1 | Operación | `13` ganancias de capital | `10` dividendos |
| 2 | ? (always empty) | | |
| 3 | Nombre | the fund's name | same |
| 4 | Tax id | CUSIP | same |
| 5 | País | ISO 2 (`US`) | same |
| 6 | Domicilio | empty | the issuer's address, one line |
| 7 | Ciudad | empty | city |
| 8 | Relación | `99` | `99` |
| 9 | Participación | `000.00` | `000.00` |
| 10 | Monto actualizado al 31.12 | value on 31 December | empty |
| 11 | Rentas del exterior | gains on sales (`0` with none) | dividends received (gross) |
| 12 | ? | empty | empty |
| 13 | Pérdidas en el exterior | losses on sales (`0` with none) | empty |
| 14–18 | ? | empty | empty |
| 19 | Impuesto pagado en el exterior | empty | tax withheld |

The empty fields (2, 12, 14–18) are the SII's; their names come from the SII's importer spec for
the 1929 (still to find). One asset row per security even with no sales; a dividend row only for a
payer that paid. The conversion rule is not visible in the file: the first comparison against the
ledger (value on 31 December ÷ units, dividends ÷ their dollars) shows the rate Fintual used.

**Racional:** no AT2026 file. Its Stocks product started in March 2026 (its 2026-03-25 tax mail:
files downloadable in the app under «Mi Cuenta > Inversiones > Declaración de impuestos Stocks»,
plus a mail with the figures before 10 April). AT2027 is the first year with two brokers, so the
first merged file, and the first year Racional's layout can be read.
