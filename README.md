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

**Install it on your Mac:** [docs/install.md](docs/install.md). An AI assistant asked to install it: follow that file,
and its section "For AI assistants" first.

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

**[docs/install.md](docs/install.md)** is the checklist, from an empty Mac to the running app, with what it can and
cannot read. In short, on a Mac with Apple's command line tools, Homebrew and nvm:

```bash
git clone https://github.com/cristianfraser/nw-tracker.git ~/nw-tracker && cd ~/nw-tracker
scripts/install.sh     # checks this Mac and installs what is missing
npm run setup          # your sources and their passwords
npm start              # the app, on http://127.0.0.1:3001
```

`npm run setup` and `npm start` check the packages, Node, the PDF tools and the Python environment first, and stop with
the command that fixes what is missing; Chrome is asked for where a source that signs in with it is on.
`npm start -- --check` prints what a start would do and what is missing, and starts nothing.

**Lider BCI** alone needs a second Python environment, which `npm run setup` or `npm start` installs by itself
(a few minutes, once). Its site asks to verify you are human, which the app passes by itself unless you
switch that off (`ingest/README.md`, "Lider BCI").

**`npm run setup`** asks and saves your answers; it imports nothing. On the way it opens your mailbox to check
the password, signs in to Fintual and downloads what reads Lider BCI's site, each only if you say yes to it.
**`npm start`** is the whole app in one terminal:
it builds the pages when they are missing or out of date, then runs the server (the API and the pages, on
<http://127.0.0.1:3001>, this computer only), the ingest service that fetches and imports, and the
schedule that asks it to. It prints the address to open, the sources that are on, and one line whenever
what it is doing changes. **Ctrl+C** in that terminal, or closing its window, stops everything, browsers of
a fetch under way included. Nothing is restarted by itself: if one part stops, the rest is stopped and the
terminal names the log to read (`cfraser/server.log`, `cfraser/ingest-service.log`). Nothing runs while the
terminal is closed, so leave it open, or start it again later: a run that was missed is made at the next
start.

**The first start** makes the first import by itself, in this order, each step shown in the terminal and
under "Activity" on the app's first page:

1. The market data: the dollar's history since 2010, UF and UTM, prices. A minute or two. The import
   waits for the dollar history, since a dollar amount cannot be stored without its day's rate.
2. The full sources poll: the holiday calendars, then the mail (statements, cartolas, payslips, broker
   mails, receipts, transfer notices, bills and deliveries, each from the beginning of its mail on this
   first read), then each sign-in that is on, then the imports.

Expect the first poll to take from ten minutes to well over an hour, by how much mail there is. Each mail
step reads its history month by month, oldest first, for about five minutes a run; the mail polls that
follow, minutes apart, go on where it stopped. The terminal and "Activity" say how far it is ("first read
of your mail: 38 of 120 months done"), and stopping the app loses nothing. An old mail that cannot be read
is set aside, listed under "Needs attention" and tried again every day. The app is usable meanwhile and
fills in as accounts are created from the documents. A step that needs you
(a bank asking to confirm a sign-in, a session that must be opened by hand, a document nothing could
place) does not block the others: it fails by itself and shows under "Needs attention" with what to do.

**Where your data lives.** `cfraser/` holds the documents fetched, the settings and the logs;
`server/data/nw-tracker.db` is the database. Neither is in git. Passwords are only in the Keychain, under
`nw-tracker-*` names that every install on the Mac shares: a second one (a trial copy) reads and can overwrite them.

**Changing sources later:** run `npm run setup` again. It shows what is set and changes only what you
pick; the running app takes it up at its next run, with no restart.

**Backups.** The database is copied every day to `server/data/snapshots/` on the same disk. Copies that
leave the computer (the encrypted database mailed to your first Gmail inbox, and `cfraser/` to Google
Drive) are **off for a new installation**. To turn them on:

1. Choose a passphrase and keep it in a password manager too: a copy cannot be opened without it.
   `security add-generic-password -s nw-tracker-db-backup -a passphrase -w` (it asks for it twice).
2. For the Drive copy, once: `npm run backup:drive-auth -w nw-tracker-ingest`.
3. `npm run setup`, "Backups off this computer", answer yes (Enter is a no until you have answered; run again, Enter keeps your answer).

`docs/restore.md` says how a copy is restored.

`npm run setup` asks, in the terminal, which sources you use (mail inboxes first, then your RUT, the
bank, cards, brokers and funds), stores each password in the Keychain, and keeps one on/off switch per
source in `cfraser/setup.json`. A Gmail inbox takes an app password, not your own: turn on 2-Step Verification,
then create one at <https://myaccount.google.com/apppasswords>. Every source can be skipped. Run it again to
change one: it shows what is set and never a password. The accounts are then created from the documents each
source brings.

A switch covers a site's sign-in only: with mail on, whatever a bank, broker or lender mails you is read,
whether or not the tracker signs in to its site. A source is on only once you answered yes for it: if you
close the wizard half-way, the ones it did not reach stay off and show as "not set up yet". The server
learns the switches from the next run and stops asking for the sources that are off. (An installation
with no `cfraser/setup.json` at all runs every source.)

**Mortgage:** the wizard asks whether you have one and with which lender. Only MetLife is read by itself
(the receipts and prepayment simulations it mails, and its portal). The property and its loan are added by
hand in the app in every case (Control panel, Accounts, "New property"): what MetLife sent before that is kept
and applied then. For any other lender, you declare on the loan's page how the payment shows at the bank, so
each one is tied to the loan.

**AFC:** the wizard asks whether you sign in to its site with the AFC's own password or with ClaveÚnica,
and keeps that one. With mail alone, the statements the AFC mails create the account and set its balance,
which stays the same from one statement to the next. Once the tracker signs in there (or you import a
downloaded certificate with `npm run import:afc-cert -w nw-tracker-ingest`), the same account holds every
contribution on its day and its exact value.

**Banco Central (optional):** with a BDE account, setup keeps its password in the Keychain and the server
reads the observed dollar and euro, the CPI index and older UF and UTM from it. Without one, UF, UTM and
the official CPI come from the SII. `BCENTRAL_EMAIL` and `BCENTRAL_PASSWORD` in `.env` are read first.

**Buda (optional):** the crypto exchange is read with an API key you create in your account's settings on its site.
Make it a **read-only** key: Buda has no way to ask what a key may do, so setup cannot check it. The app only makes
read requests. `npm run fetch:buda -w nw-tracker-ingest` shows what it would write, without writing. To store a new key
later without going through the setup, run `npm run setup:buda`, on the Mac itself. If the tracker already holds Buda
movements from another source, the nightly run writes nothing until you have run the fetch once with `-- --apply`.

**SEC contact e-mail (optional):** the US estate-tax page needs to know who issues each US-listed security,
which the SEC publishes. The SEC asks every program that reads its site to name a contact e-mail, so setup asks
for one and sends it with each of those requests. Without one, those records are not read. Enter is a no until you have
answered; run again, Enter keeps your answer and the e-mail saved.
`SEC_USER_AGENT` in `.env` (`<app name> <e-mail>`) is read first.

**Fintual:** setup keeps its e-mail and password in the Keychain and signs in once, in a Chrome window, to
get the session that the goals', the dollar wallet's and the asset list's reads need; the session is kept in
the Keychain too, and the reads renew it. Fintual mails a code at each sign-in, which the tracker reads from
your inbox, so set up the mail first. When the session ends the tracker signs in again by itself, at most once
in 12 hours; when «Needs attention» asks for it, sign in with `npm run fetch:fintual-session -w nw-tracker-ingest`. The goals the
app tracks are a table in code (`server/src/fintualGoals.ts`).

## Running locally

`npm start` is for using the tracker. To work on the code, run the two development servers instead;
they start no ingest service and no schedule, so nothing is fetched:

```bash
npm ci
npm run dev:server   # API on :3001
npm run dev:client   # Vite dev server on :5173
```

Tests run per-workspace:

```bash
cd server && npm run test
```

Something fails, or you have a fix to send: [CONTRIBUTING.md](CONTRIBUTING.md).

See `AGENTS.md` for architecture and conventions; each area's detail is in its topic file under `.claude/rules/`, listed at the top of `AGENTS.md`.

## Licence

Copyright (C) 2026 Cristian Fraser

This program is open source under the GNU Affero General Public License, version 3 only ([LICENSE](LICENSE)). Anyone may
use, change and share it, also for money, and whoever shares a changed version or offers one over a network must give its
users the source under the same licence. It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY;
without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.

The fonts and some icon drawings are other people's and keep their own licences: `client/src/fonts/` (files beside them) and
[THIRD_PARTY_ICONS.md](THIRD_PARTY_ICONS.md).
