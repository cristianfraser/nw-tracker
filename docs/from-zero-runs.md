# Setting up from zero: the trial runs

Each run starts from a fresh clone, an empty database and an empty `cfraser/`, and adds one
credential to the one before. What stops a run is a step the setup wizard must take, or a thing the
code must stop asking for. No personal value or figure is written here.

| Run | Adds | State |
|---|---|---|
| 1 | Gmail app password | done; a last full run after its fixes is pending |
| 2 | Santander and Lider logins | |
| 3 | Fintual | |
| 4 | Everything else | |

## Run 1: e-mail only

Builds: the checking account and each cuenta vista (one app account per account number, created by
its first cartola, ending at the newest printed balance), the term-deposit account with its ledger,
the card accounts (created by their statements), shipments, Apple and store receipts (waiting for
card charges), stored transfer notices and utility bills (matched to nothing). No broker or pension
account.

The only thing asked for beyond the mail password is the RUT, which opens every bank PDF.

A run must show: the dollar history loaded with no credentials; every cartola, card statement and
payment receipt found is read; each statement adds up to its printed totals; each receipt is paid from
the account it names; and a second run changes nothing.

What is still in the way:

| What stopped | Why | What it needs |
|---|---|---|
| A month missing from the mailed history | later cartolas of that account are refused for an opening-balance gap (the present is not affected) | the bank's site in run 2; the months around a gap may have to go in together |
| A broker's sale or dividend of shares bought before the first mail on file | the money is booked and the position created; the shares no mail states are recorded as missing (`position_opening_holdings`), counted only as far as the sales prove them, with no cost; the position's row and page say «history before <day> missing» and the broker has one condition (`position-opening:<broker>`). A split of such shares is still refused (`position_history_missing`) | the earlier shares: the purchase's own mail, the broker's signed-in read (its stated shares size them), or the position page's «shares held before» form, the only one that can state a cost |
| Fintual goals (funds, APV) | the mails print a goal's name, never its id or public serie, and some movements state no cuotas or have no mail (some state bonuses). The «certificado de transacciones» Fintual mails has all of it: it is read from the mail, declares each goal whose valor cuota proves one public serie, emptied ones too, completes the ledger and brings the prices from the first day (`fintualCertificadoApply.ts`) | the person asks for the certificado in Fintual's app, which nothing here can do; a notice says so while the mails name goals and none came. A goal it cannot prove stays a condition, declared by hand: `npm run fintual:declare-goal -w nw-tracker-server`. The reserve is told from an ordinary goal only by the signed-in read, and a state bonus the certificado prints as a transfer needs its mail |
| Fintual tax file | no UTM stored; UF and UTM are Banco Central series, which need credentials | those credentials, or the series from somewhere public, before any import |
| Setup | `npm run setup` asks for the inboxes, the RUT and each sign-in; it was written without a Mac and has not been run on one | a first run of it on the new Mac |
| Utility bills | no place for the service account | ask which home, once per service account |
| Mortgage receipt mails | a receipt needs the card the cuota is charged to; a mailbox without receipts needs nothing | answered in the setup's MetLife step, with the portal's sign-in on or off |

Defects found and fixed:

| Defect | Now |
|---|---|
| The broker mail's first run dropped every mail it found | fixed |
| Fintual and Racional mail answered 500 with no broker account | the cash accounts a mail states and the position a buy states are created from that mail; a row no mail can place is refused with a code and its mail is sent again |
| The Fintual mail import needed a signed-in session | the positions read is a step of its own, left out where nobody signed in |
| AFC cartola PDFs failed to open with no reason | every way the RUT is written is tried, qpdf's own words are kept and the PDF stays staged |
| A DJ 1929 file sent before the first dólar observado failed | it waits, and is sent again by itself |
| Statement passwords and account numbers had to be typed | passwords come from the RUT, numbers are read |
| Older statement layouts and one-part receipt mails were not read | read |
| A missing cartola stopped the newer ones | the newer ones are imported |
| With no `cc-cards.json` the card check skipped every statement and called it ok | every statement is checked |
| Card accounts and a Lider card's number had to be configured | accounts come from their statements, a replaced plastic joining the card it continues; the number comes from the mail that brought the statement |
| A failed card or receipt step held back the cartolas, or skipped the steps after it | the other steps still run, and the command fails at the end |
| The first card import failed for lack of a rate | an empty database loads the whole dollar history (from 2010) on its first market sync |
| The bank's card feed was refused, as nothing mapped its contract numbers to the cards | the map is learned from the bank's own documents (`card_contracts`) |
| The dollar account's number had to be declared | it comes from the bank's product summary, which creates the account too |
| An unreadable receipt failed the others | it fails only itself |
| A receipt did not say which account paid | it does, checking or cuenta vista |
| The "payments with no bank listing" check flagged payments whose bank documents are missing | it needs the account's documents to cover the days |

## Several inboxes

Mail can come from several mailboxes read as one stream (`cfraser/email-fetch.json`; its format is in
`ingest/src/email/emailConfig.ts`): for example a Gmail and a Proton one. Proton needs a paid plan and
the Proton Bridge app running on the computer, and the password stored is the one Bridge shows, not
the account's.

Untested with a real Proton mailbox: phrase search, and whether its "All Mail" includes spam.
