# Building an installation again from its documents

A sign-in is not what a trial run tests: reading, sorting and importing the documents is. A replay
takes the raw documents an installation kept under `cfraser/`, starts an empty database and runs the
product's own full poll over them (`REPLAY_STEPS` says what each step does instead of its fetch),
with the network blocked. Options and exit status: the header of `ingest/src/documentReplay/replayMain.ts`.

```
npm run replay:documents -w nw-tracker-ingest -- --capture=<cfraser folder> --reference-db=<nw-tracker.db> --out=<folder>
npm run replay:documents -w nw-tracker-ingest -- --compare=<a.json>,<b.json>
```

The capture is a copy: an installation's own `cfraser/` is refused. The product has no replay setting: only the
replay's command lines load `stepPreload.ts`, which puts the captured mails in the mailbox's place and the
kept fund-name lookups in Yahoo's. A site whose answers were kept (`rawReadings.ts`) is read with its command's own `--stored`.

`own_money_pairing` counts, by family, the owner's moves between two accounts that are one transfer or linked, that a
free checking row could still be the other side of (`for_a_person`), and that have none (`unpaired`), split by what is on
file of the other side: no such account, a history gap the app states over those days (between two statements, or before the
first: `other_side_history_missing`), no document of those days and no such gap (`other_side_not_covered`: nothing says which
account it is, or that it is one on file), a card payment on days one card's statements cover without listing it
(`maybe_a_card_not_held`: it may have paid another card on file, or one the app does not hold), one that has not arrived yet, or everything. A line between checking accounts counts when the app itself lists it (`oneSidedOwnTransfers.ts`).
`both_sides_on_file` needs the documents of **every** account the line may mean, so a line that names none of several stays under
missing history while one of them lacks those days. Compare it with the installation's own summary: an empty install that
pairs less than the live one is a rule a person has been standing in for. The app's rules read the app's own database, so
the summary computes this on a copy, brought up to this version's schema and deleted after.

`waiting_trades`, each reason a problem: broker trades read and not booked, by reason and month (`waitingBrokerTrades.ts` lists the reasons, and
what leaves nothing to count). `portfolio_purchase` waits until about a month after the whole portfolio is sold, so a replay of an installation that still holds one always ends non-zero;
so may one with `--gaps` that lost what a trade needs. `fund_name:lookup_failed` means no usable kept answer; a site reached for is its own problem.
`unbooked_documents` counts what the notices left open at the end (`payslip-unread`, `racional-unread`) say was read and not booked, by kind: each a problem.

`sources_with_nothing_captured` and `kinds_not_sent` say what the capture lacks (`captureCoverage.ts`): each reader of a site
or a key with nothing kept, and each kind the server never took, by its answers to the replay's commands (`recordAnswers.mjs`; a conflict is a refusal), per source where
two feed one kind, with a reason. `not_captured` is a problem while the source is in use (`sourcesInUse`): switched on in the captured `setup.json`
or in the reference database, since a trial's switches can be off for what the installation has; on file there, where no switch is known.
A source switched off in both is listed and no problem. `captured_not_sent` and `refused` always are problems. The other reasons are
accepted (`AcceptedGap`, and `left_out_by_selection`). A source whose documents were sent and that left no
account, while the reference has one, is a problem too. The mail counts as one source: which senders write to a person differs.

`accounts_without_a_reader` lists the reference's accounts that no document makes, by reason and kind, all accepted (`accountsWithoutReader`):
a property and its loan are entered by hand (`entered_by_hand`), and nothing reads a card of an issuer other than Santander and
Lider BCI, or a cash account of another bank (`no_reader`). They come back only by hand. `documents_never_sent` lists the kinds of
document captured that nothing sends by design.

`failed_steps` names the steps whose last run failed, with their failure code: each is a problem, also when no later poll ran it again. One that failed and then succeeded shows only in the run log.

The summary holds counts and kinds only, and no date but months (of `waiting_trades`, and the first and last of each kind of document); a name (a file no rule takes, a host reached for) goes to the screen. The work folder holds personal documents and is deleted at the
end unless `--keep` is given.

## What a replay is not

- **The database is empty of the person, not of prices.** The reference database gives the public
  prices, rates and symbol facts, which the server fetches in a real installation. Which symbols it
  holds is personal, and it must be the capture's own installation: a symbol it lacks makes the server
  reach for its provider, and the replay fails.
- **It is not empty of what the person answered** about their deposits (`PERSON_ANSWER_TABLES`): an answer names a deposit
  by its day, pesos and cuotas, so it is booked when the documents bring the deposit, and nobody is asked again.
- **Fintual's public series are the reference's own goals'**: their prices prove a goal of the certificado, but not
  that no other serie of Fintual's whole list has them too.
- **A fund name nobody looked up while its answers were kept is not looked up**: unless a dividend mail prints its ticker or
  a kept Fintual wallet list states its trades, they wait. The app asks no question yet: that takes three failed lookups an hour apart, longer than a replay.
- **A site's readings are sent as they stand at the end**: the newest account, positions, balances and Buda history, not
  each one of its day (AFP UNO's certificates and MetLife's readings go one by one). A run's comparisons of
  those figures with the ledger are therefore not counted in the summary.
- **Fetching is not exercised** for those sources either: signing in, walking the pages, renewing a session, and
  deciding whether AFP UNO's certificates, or Fintual's list of movements, have to be read.
- **The server runs with its background jobs off.** The queue's own code queues, dispatches and
  completes each run (`server/scripts/document-replay.ts`), but no scheduler tick, price sync, reminder,
  late-document check, condition triage, cache warm or canary runs between them, and no ingest service (heartbeat, lost runs).
- **Only the full poll runs, asked for by hand.** A real first run also has the mail poll and the regular
  poll in between, whose units import in another order.
- **Everything is read today, in one go.** A first mail read takes months over several runs; here every
  cached mail is there at once, already decoded. Deadlines and what the server asks a run for follow today's date:
  the AFC's readings are sent only from the day of the month its contribution is looked for, MetLife's only when a quote or a receipt's cuota is missing.
- **The settings are today's**: the wizard is not run, and a file marked «not a statement» later is marked from the start.
- **macOS only**: `sandbox-exec` is the wall for Python and every other tool; the Node guard beside it
  records an attempt that the code would have caught and hidden.
- Sign-ins, page readers and PDF passwords are not exercised: a filed PDF is already decrypted.

## What cannot come back without a sign-in

| Source | Kept | Lost |
|---|---|---|
| Fintual | the certificates and cartolas, its mails, and since readings are kept (built 2026-12-26) the goals, the positions, the wallet (one reading a day for a month, then one a month) and the last two catalogs; the certificate of transactions Fintual mailed or a person installed | what the site stated before that |
| AFP UNO | since then the account of each read; since 2026-12-29 the certificates of every read, fewer once others state all they do (`certificateRetention.ts`); every período once the whole history was read (below) | without that read, the history before the last twelve months |
| Buda's API | since 2026-12-29 the last two reads, each the whole history, and an older one while Buda refuses them a list it gave that one | nothing the last read stated; the orders of a market Buda no longer lists |
| AFC | certificate, cartolas, and since then the balance the site states | the commission the app reckons between two cartolas |
| MetLife | the portal's answers of every read, receipt mails while cached | nothing it has read, but a loan is entered by hand: until it is, its readings only wait for it |
| Fund names without a ticker | since then the answers of each lookup | earlier lookups |
| Santander promotions, carriers' readings, SEC issuers | nothing: none states a figure of the person's | all |

**Fintual's certificate of transactions** goes through the inbox, and the poll's own step applies it (`fintualCertificado`): with Fintual's
public prices it proves each goal's series and declares the goal, with no goals reading. One it cannot prove stays a condition, and the
replay ends non-zero saying so.

**AFP certificates are found by what they print**, under any name in `cfraser/afp-uno-certs/`. A pair whose day kept no
reading of the account is sent alone, once a pair of the whole life went before it. The next kept account checks them:
if the ledger does not reach its balance, a pair is missing and the AFP step is in the summary's `failed_steps`.

**The whole history** is in the first read of a new installation, and comes back as one account through every manager.
On one that already had its ledger it is read once, by hand, first without `--apply`:

```
npm run fetch:afp-uno -w nw-tracker-ingest -- --whole-history
npm run fetch:afp-uno -w nw-tracker-ingest -- --whole-history --apply
```

The first signs in, keeps both certificates of every período in `cfraser/afp-uno-certs/whole-<instant>-*.pdf` beside
`afp-uno-readings/account-<instant>.jsonl`, and reports what the server would write. The second sends the kept files, with
no sign-in; `--again` asks the site for a new read, kept beside the first. A replay sends the newest whole history first, then the days read after it. Both PDFs can also be downloaded from the
AFP's site and uploaded in the app.
`--apply` also stores the official prices of those years, which the replay takes from the reference database.
The files are all a replay needs of the site.

A problem the server names keeps every row from being written and burns nothing: once it is settled the same command
judges the files again. Only the prices, and the account of a fund that had none, stay after a refusal; both runs name
them. Certificates sent alone that are refused on an installation with no account leave neither. A período the command itself finds on one list alone stops nothing: `--apply` still writes. Files whose rows were
all accepted are answered `duplicate` from then on.

A checking listing (`checking-ultimos-movimientos/imported/`) is dated by its file's time: copy a capture with the times kept (`scp -p`,
`cp -p`), or it is refused. A backup restored with `tar -xf` (`docs/restore.md`) has them.

**Buda** may be on file twice, in files put by hand and in a reading of its API. A replay sends both: the server knows an
event stated by the other route, whichever arrives first. A kept reading is never sent as the scheduled one, which would
wait for a person after the files.

**Mails** are kept for good since 2026-12-29 (`mailCache.ts`); before, one that no search returned for 120 days was
deleted. A replay also gets a mail its source's search no longer returns, if the source still takes its subject. The cache
is in no backup: after a lost disk, only what the mailboxes still hold comes back.

**Payslips** of layouts the parser no longer reads exist only as stored readings
(`payroll-parsing-output/per-pdf/<SHA-256 of the PDF>.json`), so a capture must hold that folder. A reading comes with the
payslip whose bytes and path it names; one that contradicts its own file name stops the replay, and one of no captured
payslip is named as left out. A payslip that has one is not parsed: a replay tests the parser only on those that have none.
One a person corrected or typed is such a reading too (`*.typed.json` with no PDF), and what they said of an employer's
labels is in `payslip-answers.json`: a replay asks none of it again.

## State outside the database

A copy of `cfraser/` on an empty database imports little: these files say a document was already handled,
so a capture never takes them (`DOCUMENT_RULES` in `capture.ts` lists what it takes, and anything else
is named in the output). `.scraper-documents.json`, the `imported/` and `archive/` folders, the
`imported.json` and `parsed.json` stamps, `.recorded.json`, `.waiting.json`, `.racional-waiting.json`, `.sent.json`, `mail-cursor/`, `mail-pending/`,
`mail-first-read/`, `.broker-email-state.json`, `.cartola-pending.json`, `inbox-organize-manifest.json`, the
card parser's output folder, the payslip parser's index and the Lider card numbers learned in `cc-cards.json`.
