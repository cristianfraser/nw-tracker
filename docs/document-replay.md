# Building an installation again from its documents

A sign-in is not what a trial run tests: reading, sorting and importing the documents is. A replay
takes the raw documents an installation kept under `cfraser/`, starts an empty database and runs the
product's own full poll over them (`REPLAY_STEPS` says what each step does instead of its fetch),
with the network blocked. Options and exit status: the header of `ingest/src/documentReplay/replayMain.ts`.

```
npm run replay:documents -w nw-tracker-ingest -- --capture=<cfraser folder> --reference-db=<nw-tracker.db> --out=<folder>
npm run replay:documents -w nw-tracker-ingest -- --compare=<a.json>,<b.json>
```

The summary holds counts and kinds only. Its work folder holds personal documents and is deleted at the
end unless `--keep` is given.

## What a replay is not

- **The database is empty of the person, not of prices.** The reference database gives the public
  prices, rates and symbol facts, which the server fetches in a real installation. Which symbols it
  holds is personal, and it must be the capture's own installation: a symbol it lacks makes the server
  reach for its provider, and the replay fails.
- **A fund name without a ticker is not looked up**, so its trades wait as a question in the app.
- **The server runs with its background jobs off.** The queue's own code queues, dispatches and
  completes each run (`server/scripts/document-replay.ts`), but no scheduler tick or sync runs between them.
- **macOS only**: `sandbox-exec` is the wall for Python and every other tool; the Node guard beside it
  records an attempt that the code would have caught and hidden.
- Sign-ins, page readers and PDF passwords are not exercised: a filed PDF is already decrypted.

## What cannot come back without a sign-in

| Source | Kept | Lost |
|---|---|---|
| Fintual | the certificates and cartolas, its mails | positions, wallet, catalog |
| AFP UNO | nothing usable: its certificates are sent with the account the site states, which is only in memory | contributions, balance |
| AFC | certificate and cartolas | the balance the site states |
| MetLife | receipt mails, while cached | the portal's payments |
| Santander promotions, carriers' readings, SEC issuers | nothing | all |

A cached mail unseen for 120 days is pruned (`mailCache.ts`), so an older installation gives back
fewer mails than it imported.

## State outside the database

A copy of `cfraser/` on an empty database imports little: these files say a document was already handled,
so a capture never takes them (`DOCUMENT_RULES` in `capture.ts` lists what it takes, and anything else
is named in the output). `.scraper-documents.json`, the `imported/` and `archive/` folders, the
`imported.json` and `parsed.json` stamps, `.recorded.json`, `.sent.json`, `mail-cursor/`, `mail-pending/`,
`mail-first-read/`, `.broker-email-state.json`, `.cartola-pending.json`, `inbox-organize-manifest.json`, the
parsers' output folders and the Lider card numbers learned in `cc-cards.json`.
