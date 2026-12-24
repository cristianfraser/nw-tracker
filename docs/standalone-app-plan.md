# Standalone app (Electron) — plan

Status: plan, 2026-11-12. Nothing built.

## What this is

A macOS app that holds the client, the server and the ingest service. A new user enters the
passwords for Santander, AFP UNO, AFC, Fintual and Gmail. The app then finds that user's accounts,
downloads the documents those sources still serve, and builds today's net worth plus whatever
history the documents allow.

It is a distribution concept, not a replacement: the home server stays the primary for the author.
The audience is the author (testing setup from scratch) and perhaps a friend who installs it for
himself. It is not a product handed to the public, so scraping, signing and Google's OAuth
review stay out of scope.

## Decisions (2026-11-12)

| Question | Decision |
|---|---|
| Replaces the home server | No. Same repo, another build target |
| Platform | macOS only |
| Logins | Best UX: passwords entered once in the app; the site shows only when it asks for something |
| Background runs | Secondary. **Opening the app syncs**: today's net worth and account values first, history after |
| History goal | Cards and checking from the first mailed document, plus one opening balance before it. AFP, AFC and Fintual as close to exact as their certificates allow. Everything else entered by hand later |
| Python parsers | Bundled, not ported |
| Banco Central rates | Served by the author's home server (see «Market data»), no Banco Central account per user |
| Later | Fintoc as a sturdier bank source (see «Later») |

## What a new user gets, by source

Cash is covered: the cuenta corriente (pesos and dollars), the cuenta vista and the Fintual
balance all come from these sources. What is not: accounts at other places (BancoEstado
savings, MACH, Racional, Buda), the property and its mortgage, crypto, physical cash.

| Source | Today's value (on open) | History | Expected result |
|---|---|---|---|
| Santander cards | product summary cupo utilizado, open-cycle feed | statement JSON (how many extractos back: unknown), statement PDFs in Gmail | owed from the first mailed statement |
| Santander checking (CLP, USD), cuenta vista | product summary balances | últimos movimientos xlsx, monthly cartolas in Gmail | from the first cartola, one opening balance before it |
| AFP UNO | home-page balance (`pension_account.balance`) | movements certificate (full history in one PDF), the Superintendencia's official valor cuota | ≈ exact, earlier fund managers included through the certificate's transfer rows |
| AFC | sucursal virtual balance (`unemployment_fund.balance`) | paid-contributions certificate (whole history), cartolas by mail | ≈ exact; commissions before the first cartola unknown |
| Fintual | goals NAV | certificado de transacciones CSV | ≈ exact. **No automated login exists** (the poll reads a pasted cookie) |
| Gmail | — | transfer notices, receipts, broker mails, BCI statements, payslips | detail, not balances |

## Architecture

- **Electron main process**: supervisor, menu-bar icon, the window, login item (optional).
- **Server**: Node child process (Electron's Node), SQLite at
  `~/Library/Application Support/<app>/nw.db`, serving the built client (`SERVE_CLIENT_DIST=1`).
  `better-sqlite3` rebuilt for Electron's ABI.
- **Ingest service**: second child process; data root = app support folder
  (`CFRASER_CSV_DIR` already relocates `ingest/src/paths.ts`'s root). Server and ingest on random
  localhost ports with an `INGEST_TOKEN` generated at first run.
- **Logins**: keep Playwright driving the system Chrome for v1 (it is what works today; Santander
  refuses headless). The window is hidden while a login goes through and comes forward when the
  site asks for a second factor, a captcha or a new-device confirmation. Mailed codes reuse
  `ingest/src/email/codeMail.ts` (ClaveÚnica, MetLife already do). Electron's own Chromium
  (no Chrome install needed) is a later option.
- **Credentials**: macOS Keychain, as now (`ingest/src/keychain.ts`), written by a setup screen.
- **Native tools bundled**: a standalone Python with `ingest/python/.pdf_deps` (58 MB),
  `pdftotext` (poppler), `qpdf`, Tesseract with the pinned `eng.traineddata`
  (`ocr_tessdata.py` checks its hash), the Swift OCR helper built at packaging time.
- **Signing**: ad-hoc for a friend (open with right-click once). A Developer ID only if it goes wider.

## Market data

Keyless and reachable from a home connection: Yahoo, the Superintendencia de Pensiones, AFP UNO's
API, CoinGecko, the SII's pages (since 2026-12 the UF, the UTM, the official IPC and the dólar observado: `sii_uf`, `sii_utm`, `sii_ipc`, `sii_observado`), the
CMF. Banco Central (observado dollar, EUR/CLP, IPC index) needs credentials.

The home server already publishes these nightly: the demo-market asset on the GitHub release
`demo-market` carries `fx_daily_bcentral`, `eur_daily`, `uf_daily`, `utm_daily`, `ipc_daily`
(`DEMO_MARKET_TABLES`). The app downloads it on open and imports the rate tables only, never the
demo's equity closes. To add: `ipc_official_monthly`, UF published ahead of today, and a version
the app checks. A stale or missing asset falls back to the user's own Banco Central credentials.
A GitHub release rather than an endpoint on the Render demo: no new public API, no dependency on
Render being up, and the publish job exists. Before handing it to a friend, read Banco Central's
terms for redistributing BDE series.

## Phases

### Phase 0 — new-user replay (headless, no Electron)

Run the whole setup from nothing on the laptop, against the author's real credentials, into a
scratch folder, and compare with a copy of the live database.

- Scratch root for ingest (`CFRASER_CSV_DIR`), scratch DB for the server (`NW_TRACKER_TEST_DB`),
  `BACKGROUND_JOBS_ENABLED=0`, its own ports. Login latches and staging live under the root, so
  nothing touches `cfraser/`.
- **Santander collides with the home server's hourly balance poll**: one bank session can end
  another. Run it right after an :30 poll, or pause the home server's poll for the run.
- Learn, per source, what is downloadable and how far back:
  - how many extractos the statement JSON serves;
  - whether the private site still offers past cartolas or statements;
  - how far back Gmail holds `mensajeria@santander.cl`'s statements and cartolas;
  - how the full-history AFP movements certificate is requested (the nightly read asks for 12 months);
  - how Fintual's certificado is requested and whether its login now asks for a mailed code.
- Compare per account: today's value, month-end values, first date with data. Write the
  coverage table back into this plan.
- Expect fail-fast errors where the code assumes accounts declared beforehand. Each one is
  a Phase 1 item.

### Phase 1 — discovery, and config in the database

Today accounts exist before any import: by `import_key`, `cfraser/cc-cards.json`,
`organize-identifiers.json`, `*-fetch.json`, `bank_account_numbers`, the vendor catalog
(60 ingest files and 9 server files name `cfraser/`).

- **Settings in tables**: login identifiers, card registry, account numbers, mail senders move
  from `cfraser/*.json` into the database, written by the setup screens. The JSON files stay as
  the author's import path until the home server moves too.
- **Discovery per source, then confirm**:
  - Santander product summary (`cruceProductosOnline`): card contracts and plastics → card
    masters and the card registry; `CCC` pesos and dollars, `CCM` → checking accounts and
    `bank_account_numbers`;
  - AFP UNO certificate → one account per fund manager and the switches
    (`pensionCertificateChain.ts`);
  - AFC → the AFC account on the `afc_cic` series;
  - Fintual goals → fund accounts (`fund_series_key`) and the Fintual CLP balance.

  The user names them and places them in the tree. Creation goes through the functions the panel
  and the demo generator use (`createPanelAccount`, `seedNavTree`).
- The author's one-off history (excel-era keys, the 2019 checking rebuild, Buda, MACH, CMR, the
  depto sheet) stays out of the new-user path.

### Phase 2 — opening the app syncs

- On open, in parallel, about a minute: the Santander product summary (`--balance-poll`, ~30 s),
  the AFP UNO balance, the AFC balance and the Fintual goals NAV. Move the Fintual goals poll from
  the server into ingest and add its login.
- **A balance read has to set today's value, not only check it.** Today these reads compare the
  bank with the ledger and notify on a difference. For a new user whose documents do not reach
  back far enough, the bank's figure is the value: the ledger's opening balance is derived so
  that today equals it (the cartola anchor already works that way, `ensureCheckingLedgerAnchor`).
  Rule per kind: checking and Fintual CLP by the anchor, cards by the cupo utilizado until the
  first statement, AFP and AFC by their certificates with the value check.
- Show the figures as they arrive, each with its «as of»; then the document reads (statements,
  cartolas, mail backfill) in the background with progress.

### Phase 3 — Electron shell

Packaging of the above: processes, window, menu-bar icon, setup screens (credentials, discovery,
confirmation), progress, a «Sync now», logs. Size estimate: Electron ~250 MB plus Python and
binaries ~150 MB.

### Phase 4 — a friend's install

A fresh Mac with someone else's accounts. His data will hit what the author's never did (another
AFP, other Santander products, cards of other issuers): the fail-fast errors are the point.
A «report a problem» bundle carrying logs without personal data.

## Later

- **Fintoc** (Chilean open-banking API): balances and movements by API instead of scraping,
  with the user linking the bank in Fintoc's widget. It needs a Fintoc account and is priced per
  link. It would be another feeder sending the canonical kinds (`bank_account.movements`,
  `card.unbilled_movements`, …); the server would not change.
- More sources in setup: BCI (statements by mail already), Racional, Buda, MetLife, Buk.
- Nightly runs while the app is closed (login item plus the job queue).
