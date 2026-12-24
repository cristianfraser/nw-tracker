# nw-tracker

An automated net-worth and expense tracker for the Chilean market. It connects to banks, card
issuers, brokers, pension funds and mailboxes, imports each statement as it arrives, checks it
against the source's own totals, and values every account daily: brokerage, retirement (AFP/AFC),
crypto, real estate, cash, credit cards and the mortgage, consolidated into one dashboard with
daily history, returns, cash flow and long-range projections.

**Live demo:** [nw-demo.crfrsr.io](https://nw-demo.crfrsr.io/?src=github)

> The demo shows a fictional person's finances, generated as documents and imported the same way
> real ones are, at real market prices. It is open to anyone; a few edits are allowed and are
> undone after a while.

## What it does

- **Multi-asset consolidation** across CLP / USD / UF, with per-account and per-group history.
- **Market data sync** — equities and crypto (Yahoo / CoinGecko), UF and USD/CLP FX,
  intraday live quotes for current-day mark-to-market.
- **Credit cards** — statement parsing, installment tracking, and "owed on date" liability
  curves.
- **Projections** — real (today's-money) accumulation to retirement plus drawdown strategies.
- **Expenses and income** — every card and bank line categorized, refunds netted, receipts
  and transfer notices matched to the charges they explain.

## How data arrives

```
Sources  →  Ingest service  →  Server  →  Client
```

- **Sources:** bank statements and daily movements, card statements and unbilled listings,
  broker and pension-fund documents, mail (payment receipts, transfer notices, payslips,
  utility bills) and market data (prices, exchange rates, UF).
- **Ingest service** (`ingest/`): signs in to each source, fetches, reads PDFs and spreadsheets
  (TypeScript plus Python PDF parsers) and decodes everything into canonical, bank-agnostic
  payloads. It never opens the database.
- **Contracts** (`server/contracts/`): the one package both sides share — a typed envelope and a
  registry of versioned kinds (`card.statement`, `bank_account.movements`, `broker.notifications`,
  …), validated before any handler runs.
- **Server** (`server/`): the only database writer. `POST /api/ingest/<kind>` applies a payload
  idempotently (a repeat is a `duplicate`, a disagreement a `conflict`); a scheduler queues the
  nightly run and hourly polls as jobs that wait for one another instead of overlapping; every
  import is reconciled against the source's own totals and balances, and a mismatch fails loudly
  or raises a notification rather than being papered over.
- **Client** (`client/`): shows what the server computed; it never re-sums or re-derives a figure.

## Stack

- **Monorepo** — npm workspaces (`server`, `client`, `ingest`, `server/contracts`), Node 24,
  TypeScript throughout; Python for the PDF parsers.
- **Server** — Express + better-sqlite3 (SQLite), synchronous migrations.
- **Client** — React + Vite, TanStack Query, Recharts, react-aria-components, i18next
  (English and Spanish).
- **Ingest** — Playwright (bank sessions), IMAP (mail), poppler / qpdf (PDFs).

## Setting up your own tracker

On a Mac (passwords are kept in its Keychain), with Node 24.18.0, `brew install poppler qpdf` and the
Python environment of `ingest/README.md`:

```bash
git clone https://github.com/cristianfraser/nw-tracker.git && cd nw-tracker
```

```bash
npm ci
```

```bash
npm run setup
```

`npm run setup` asks, in the terminal, which sources you use (mail inboxes first, then your RUT, the
bank, cards, brokers and funds), stores each password in the Keychain, and keeps one on/off switch per
source in `cfraser/setup.json`. Every source can be skipped. Run it again to change one: it shows what
is set and never a password. The accounts are then created from the documents each source brings.

A switch covers a site's sign-in only: with mail on, whatever a bank, broker or lender mails you is read,
whether or not the tracker signs in to its site. A source is on only once you answered yes for it: if you
close the wizard half-way, the ones it did not reach stay off and show as "not set up yet". The server
learns the switches from the next run and stops asking for the sources that are off. (An installation
with no `cfraser/setup.json` at all runs every source.)

**Mortgage:** the wizard asks whether you have one and with which lender. Only MetLife is read by itself
(the receipts it mails for a payment made with a card, and its portal). A property and its loan at any other
lender are added by hand in the app (Control panel, Accounts, "New property"), and on the loan's page you
declare how the payment shows at the bank, so each one is tied to the loan.

**AFC:** the wizard asks whether you sign in to its site with the AFC's own password or with ClaveÚnica,
and keeps that one. The statements the AFC mails are imported with mail alone, but each one needs the
contributions of its period, which only the site's certificate lists: until the tracker signs in there
(or you import a downloaded certificate with `npm run import:afc-cert -w nw-tracker-ingest`), a mailed
statement waits and changes nothing.

**Banco Central (optional):** with a BDE account, setup keeps its password in the Keychain and the server
reads the observed dollar and euro, the CPI index and older UF and UTM from it. Without one, UF, UTM and
the official CPI come from the SII. `BCENTRAL_EMAIL` and `BCENTRAL_PASSWORD` in `.env` are read first.

**Fintual:** setup keeps its e-mail and password in the Keychain and signs in once, in a Chrome window, to
get the session the dollar wallet's reads need; the session is kept in the Keychain too. When it expires,
sign in again with `npm run fetch:fintual-session -w nw-tracker-ingest`. That sign-in has not finished a
run against the real site yet (`ingest/src/fintual/sessionBrowser.ts` says what is unverified). The goals the
app tracks are a table in code (`server/src/fintualGoals.ts`).

## Running locally

```bash
npm install
npm run dev:server   # API on :3001
npm run dev:client   # Vite dev server on :5173
```

Tests run per-workspace:

```bash
cd server && npm run test
```

See `AGENTS.md` for architecture and conventions; each area's detail is in its topic file under `.claude/rules/`, listed at the top of `AGENTS.md`.
