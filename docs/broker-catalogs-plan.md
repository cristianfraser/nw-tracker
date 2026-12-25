# Racional's catalog and issuer countries

Plan of 2026-12-21. This turns a one-off analysis from the same day into ingest units. It follows
the Fintual catalog: `broker.catalog` v1, migration 465, ingest-sources.md «`broker.catalog`».

## Why

The one-off analysis read two things the app does not keep.

- **Racional's catalog: 11,321 assets.** About 11,000 overlap Fintual's US assets. The other 60 are
  Chilean (`market: CL`), including the Chilean-domiciled funds CFIETFUSA, CFISPETF, CFINASDAQ and
  others.
- **Each issuer's country, from SEC EDGAR.** For each ticker it gives the CIK, the state or country
  of incorporation and the forms it files. On each broker about 2,300 buyable assets are
  foreign-issued, mostly in the Cayman Islands, Canada, Israel, the BVI, the UK and Bermuda.

The tax page's US estate-tax meter decides situs from the ISIN, plus a hand-kept list of foreign
issuers behind a US ISIN (`FOREIGN_ISSUER_US_ISINS`: TSM, BABA, ASML). Any other such issuer counts
by mistake: an ADR the person buys tomorrow, or an unsponsored OTC ADR. The SEC facts let a source
make that decision.

Nothing here books money. Every phase stores a catalog fact or a classification.

## Spot checks on the analysis (2026-12-21)

| Ticker | Analysis class | Country | Situs |
| --- | --- | --- | --- |
| LIN | foreign company | Ireland | not US |
| CCJ | foreign private issuer (40-F) | — | not US |
| TSM | foreign private issuer | — | not US |
| ASML | foreign private issuer | Netherlands | not US |
| BABA | foreign company | Hong Kong | not US |
| SPY, IBIT | US company (trust registrant) | US | US |
| VOO, QQQ, VT, VXUS | US fund (SEC fund list) | US | US |
| GLD | trust / fund filer | US | US |
| AEFC | foreign company | Bermuda | not US |

All three entries of the hand list come out foreign, so the SEC facts can replace the list.

Two limits the plan has to handle:

- **The country can be wrong while the side is right.** BABA reads Hong Kong, which is the code its
  record carries; Alibaba is incorporated in the Cayman Islands. The US/foreign side is right; the
  printed country is the SEC record's.
- **The CIK names the registrant, not always the issuer.** AEFC is Aegon's US funding vehicle, a
  Delaware LLC whose notes Aegon (Bermuda) guarantees. Its SEC record reads Bermuda. A person needs a
  way to correct a fact (decision 4).

The analysis also had a class decided by name: «US-listed ETF missing from the SEC fund list». It
held about 760 buyable assets on Fintual, mostly ETFs launched recently (for example ENHE, ZTAX,
BBBB). No rule below reads a name.

## Decisions

1. **Ingest stores facts; the server derives situs.** Ingest sends what the SEC states:
   - the CIK, entity type and SIC;
   - `stateOfIncorporation`, as code and description;
   - the business address's country;
   - whether the CIK files 20-F, 40-F or 6-K;
   - for each ticker, its CIK, its exchange, and whether it is on the SEC's mutual fund and ETF
     list.

   The situs rules live in one server module, `issuerSitus.ts`, beside `usEstateTaxLaw.ts`, each
   rule with its source:
   - **Foreign:** a foreign incorporation code, or a 20-F / 40-F filer.
   - **US:** a US state code, or a ticker on the fund list.
   - **ETN:** an exchange-traded note from a non-US bank. It is the bank's debt, and the law is
     unsettled, so it is shown as «ambiguous», like the meter's other judgment calls.
   - **Unknown:** no incorporation code, no foreign form and not on the fund list. That covers
     some trust registrants and records with no incorporation field.

   An unknown is not guessed. The meter reads the ISIN with it (decision 3).
2. **The SEC read is keyed by ticker; the meter by ISIN.** A held instrument joins through its
   registry ticker. Warrants, units and rights (`-WS`, `.U`, a fifth letter W/R/U, …) map to their
   base symbol's CIK by the analysis's suffix rules, kept as a tested function. These rules only
   matter for the catalogs; held instruments are plain shares.
3. **The meter, for a held stock whose ISIN names the US.**
   - **Foreign by SEC facts:** excluded (`foreign_issuer_us_isin`, as today).
   - **US, or unknown:** counted. A US ISIN on a security with no foreign SEC fact is a US
     security; that is the meter's rule today, minus the hand list.
   - **ETN:** ambiguous, with a new reason, `etn_issuer_debt`.
   - **No SEC record for the ticker:** the request answers 409 `sec_facts_missing` with the
     tickers, like `isin_missing` today (`routes/taxReturn.ts`). The F22 and 1040 are unaffected.
     An unsponsored OTC ADR has a US ISIN and no SEC filer, so it must stop here, not count. The fix
     is to run the read, or to set an override.

   A foreign ISIN, like LIN's Irish one, is still decided by the ISIN alone. `FOREIGN_ISSUER_US_ISINS`
   is deleted; its three entries become cases in the rules' test, built from fixtures and never the
   live data.
4. **Overrides are their own table.** `issuer_situs_overrides(ticker, situs, country, source_note,
   recorded_at)` is set by `npm run instrument:set-situs` (report first, `--apply`). The SEC read
   never touches it. An override wins over the SEC facts, and the meter shows that it was set by
   hand. This replaces the hand list as the way to correct a fact.
5. **Unlogged tables, because nothing caches the meter.** `sec_issuers` and `sec_tickers` are read
   by `buildUsEstateExposure`, which is computed on each request and held in no cache family
   (checked: `routes/taxReturn.ts` calls it directly). The override table is written by hand and
   logged like any fact table. If the meter is ever cached, the SEC tables must be logged in the
   same commit.
6. **Racional's catalog rides the Racional session, and waits for it.**
   - **Not on its own:** a due catalog never opens a session. It runs only on a night when the
     movements crawl is already signed in, after the crawl, in the same browser. A due catalog waits
     for that night.
   - **How the call is made:** the search is a server function (`_serverFn/<hash>`, seroval, with a
     hash that changes each build). It is a GET whose query string carries the session's Firebase
     ID token (`context.token`). The crawl drives the app's search box once and recognises the
     answer by its shape, the way `appData.ts` does. Inside the page, it rebuilds the URL with each
     prefix from that captured request and calls `fetch` there, so the token never leaves the page.
   - **No token in any record:** the catalog calls are kept out of the trace's recorded API calls,
     the captures and every log line. The network log already drops query strings; a test asserts
     that the recorded-calls writer drops these calls.
   - **Token expiry:** the token lasts an hour. The walk (about 1,900 calls at the analysis's pace)
     ran under that. A token that expires mid-walk ends the walk as incomplete; it is not refreshed
     outside the page.
   - **Walk and schedule:** two-letter prefixes, 50 results a call, paging by `offset`. At most once
     every 28 days.
   - **Failure is quiet** (`failure: "log"`): a broken catalog never fails the Racional unit or
     holds up a movements read.
7. **One table for both brokers.**
   - **Migration** (the next free number when built; other sessions hold uncommitted ones): widen
     `broker_catalog_assets` to `racional`, and add nullable `asset_type` (EQUITY, ETF, ADR, ETN)
     and `market` (US, CL). Fintual states neither, so both stay null for it.
   - **Contract:** `broker.catalog` v2, with a two-value broker enum and both fields optional.
   - **No name lookup for Racional:** its mails print the ticker beside the name.

## Phases

**C1 — SEC issuer facts (ingest + server).**
- **Read.** `fetch:sec-issuers` (`ingest/src/sec/`) reads `company_tickers_exchange.json` and
  `company_tickers_mf.json`, then the submissions record of each CIK in scope that was never read or
  was read more than 180 days ago. At most 8 requests a second.
- **Contact.** The SEC asks for a contact in the User-Agent. It comes from `SEC_USER_AGENT` in the
  root `.env`, else from setup, and is never committed. Without it the step reads nothing and a notice stands.
- **Scope, one of two (to choose):**
  - **(a) Registry only:** the instrument registry's equity tickers, asked of the server through a
    task, `sec_issuer_tickers`. That is tens of records, and all C2 needs.
  - **(b) Registry and both catalogs:** about 6,100 records the first time (about 13 minutes), then
    only new or stale ones. Needed only by C4.
- **Kind** `security.issuers` v1, sent as one `read`: `{read_at, issuers: [{cik, …facts}],
  tickers: [{symbol, cik, exchange, fund}]}`, stored in `sec_issuers` and `sec_tickers`. A ticker's
  row follows the latest read.
- **Schedule.** A full-poll unit, «SEC issuers», at most every 28 days, and whenever the registry
  holds a ticker with no row.

**C2 — the meter reads the facts (server).**
- **Rules and meter.** `issuerSitus.ts` holds decision 1. `usEstateExposure.ts` follows decisions 3
  and 4. The override table and its script are added.
- **Copy.** New reason `etn_issuer_debt` and the `sec_facts_missing` 409 get `master.json` copy, in
  both languages.
- **API version.** `API_VERSION` stays: the change only adds a reason value and an error code.
- **Demo and test databases.** Neither runs sources, so both generators seed `sec_issuers` and
  `sec_tickers` for every ticker their person holds, from a committed synthetic file (the demo
  person holds AAPL, AMD, INTC, LNG, MSFT, NVDA, OILK, SPY and ZM, plus non-US ISINs). Check whether
  the demo's market asset must carry these rows or the generator writes them. Without the seed the
  tax page answers 409 on the demo, and the gate's browser smoke fails.
- **Before deploying.** On a snapshot copy, every held US-ISIN stock must have facts or an
  override, and TSM, BABA and ASML must still be excluded. C1 must have run on the home server
  first.

**C3 — Racional's catalog (ingest + server).**
- **Server.** The migration and `broker.catalog` v2 (decision 7), and `racional` in the apply.
- **Ingest.** `ingest/src/racional/catalog.ts` implements decision 6. The Racional unit's fetch calls
  it when `cfraser/.racional-catalog-state.json` says it is due.
- **Test data.** A synthetic search answer, made through `scrub:capture`. No real answer is
  committed.
- **Not yet verified.** On 2026-12-21 the search box was driven by hand in a signed-in Chrome. Whether
  the unattended session reaches it, and by which route, is checked on the home server with a
  supervised `fetch:racional -- --capture`.

**C4 (optional) — a page that uses the facts.** «What each broker sells, by issuer country and
estate-tax situs», with filters for country, situs, buyable and market. The server builds the groups
and counts; the client only picks. It needs C1's scope (b) and C3. Build it only if wanted: C2 is
the phase that changes a figure.

## Order and size

- **C1 and C3 are independent.** C1 needs no browser; C3 needs the home server's Racional session.
- **C2 deploys after C1 has run on the home server**, with its demo and test seed in the same commit.
- **Rough size:** C1 (a) half a day, or about a day for (b); C2 about a day with the seed; C3 about a
  day, including the supervised check. C4 is not estimated.

## Not doing

- **ISINs from the SEC.** EDGAR states none; the registry's ISIN stays Yahoo's or hand-set.
- **Other countries' registries** (SEDAR, Companies House). For every US-listed issuer, the SEC's
  incorporation field already names a foreign country or a foreign form.
- **Fintual's three Irish funds that cannot be bought** (SASU, IHYMXX, EMBMXXN). Their origin is
  unconfirmed, and nothing depends on it.

## Built (2026-12-21), and where it departs from the plan

- **C1.** Migration 467, kind `security.issuers` v1, unit `sec-issuers`. No server task picks the
  CIKs: ingest reads every registrant of the exchange file (7 938 on 2026-12-21), at most 2 000
  fetched a run and each again after 180 days, so the first reads take four nights (largest registrants first), or one run by hand with `--limit`.
- **C2.** The meter reads `issuerSitusOfTicker`; `FOREIGN_ISSUER_US_ISINS` is gone. No `etn_issuer_debt`
  reason: a foreign bank's ETN is foreign by its SEC facts, and a US bank's counts as US, which is
  what the meter already did for any US stock. `instrument:set-situs` writes corrections. The
  demo and Vitest people declare their US holdings' facts in `demoData/market.ts`.
- **C3.** `broker.catalog` stays v1 with `asset_type` and `market` optional. The walk runs inside
  the crawl, 4 searches at a time; the search box's selector is unverified until the supervised run.
- **C4.** `/panel/catalogs` (hidden on the demo), `GET /api/broker-catalogs/issuers?market=&buyable=`.
  The US group is sent by count only; every other group lists its assets.
