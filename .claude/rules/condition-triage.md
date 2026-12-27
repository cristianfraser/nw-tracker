---
paths:
  - "server/src/conditionTriage/**"
  - "server/src/routes/conditions*"
  - "server/scripts/condition-triage*"
  - "server/scripts/conditionTriage/**"
  - "server/contracts/src/requests/condition*"
  - "server/contracts/src/triage*"
  - "scripts/condition-triage.sh"
  - "scripts/install-triage-*.sh"
  - "client/src/components/messages/*riage*"
---

# Condition triage (nw-tracker)

> How each part works is in its module's header comment; this file holds what a change must keep, and why.
> A section named in «…» that is not in this file is in `AGENTS.md` or in the file its index names for it.

## Condition triage (`server/src/conditionTriage/`, `docs/condition-triage-plan.md`)

**Flags and families**

- `CONDITION_TRIAGE_ENABLED`, `CONDITION_TRIAGE_AUTO_APPLY` and the worker's `CONDITION_TRIAGE_SEND` are off by default.
  The first two are always off on the demo.
- The server does not investigate: a worker claims the `condition.triage` job. Its routes are under the ingest access
  rules.
- An episode is a key's one open notification. Findings and attempts belong to it, and one is stale when the
  condition was raised again after its snapshot (`raised_count`, `created_at`), never by comparing ids.
- **Every condition family has a tier in `TRIAGE_FAMILY_SPECS`** (contracts), matched by longest prefix: `synthetic`
  (rules, then a reproduction and the model), `rules` (coded rules, nothing sent) or `none` (never picked, with its
  reason). A family's module is `families/<family>.ts`, mapped in `families/index.ts`.
- **Never triage the triage**: its own key, its pick job's runs and its worker's errors are tier `none`, or it loops.
- **A rule never branches on an error's or finding's wording**: it reads stored classes, codes and columns.
- **With `SEND` off (the shadow period) nothing reaches the model**: reproductions are saved as shadow records, and
  only `rules` findings are written.

**Family rules** (the order and thresholds are in each module's header)

- **`ingest-unit:` rules** (`families/ingestUnit.ts`): they read a step's `failure_class`, not its problems or
  notices. An unclassified failure fires none unless it repeats.
- **`broker-mail:` rules** (`families/brokerMail.ts`): a mail figure that matches a booked movement or an open
  difference is a `code_bug` in the classifier, prepared as a template fix (below).
- **`grocery-receipt:` rules** (`families/groceryReceipt.ts`): the server keeps no per-card read time, so the newest
  applied card listing document stands for it.
- **`reminder:` rules** (`families/reminder.ts`): only a reminder with a check has anything to read. Facts come from a
  broker's own file, each guarded by the value on file.

**Privacy**

- **The model runs as the macOS user `nwtriage`**, so it cannot reach the owner's checkout, live database, `.env` or
  `cfraser/`. `ANTHROPIC_*` is stripped from its environment, and its SQL tool is read-only on the `repro-*.db` copies.
- **The worker's server code runs on a work copy**, in a child process that is told the live database it must never
  open (`CONDITION_TRIAGE_LIVE_DB`).
- **The worker runs from a worktree without `cfraser/`, `.env` or `PARSERS.md`** and refuses beside them.
- Work copies go in the triage folder, never the snapshots folder or `cfraser/`. Review captures hold real figures:
  never the repo, `cfraser/` or the backups. The server serves a capture only by a name its review row holds.
- A shadow record is privacy-checked before it is kept.
- **A mail template fix sees only a scrubbed copy** (`investigate/mailScrub.ts`), and any leak refuses it. A template
  word missing from `MAIL_VOCABULARY` makes a fix that does not read the real mail, and nothing checks that before
  deploy. Add the word, never a name.
- **No scrubbed number is derived from a real one**: the seed and the code are public, so it could be worked back.

**Fixes** (`apply.ts`, `factActions.ts`, `ladder.ts`)

- A movement fix goes through the hand-entry path under `expect_absent`, and a fact fix through the fact's setter
  under `expect_current`. An option does one or the other, never both.
- A by-hand option carries no `pattern`, so it never counts toward the ladder.
- Undo of a fact fix restores the old value only while the fact is still what the fix wrote.
- **A kind of fix becomes automatic only when the user switches it**, after enough confirmed fixes in a row. It stays
  within its amount and share caps and a limit of 3 a day. An action in a currency other than the cap's is always
  asked. A kind that sets facts has no caps. An undo, an unconfirmed fix or a failed proof sends it back to asking.

**Running the worker** (home server)

- `scripts/condition-triage.sh` moves the worktree to the deployed commit and runs one job.
- Once, by hand: `scripts/install-triage-user.sh <main checkout>`, then `scripts/install-triage-agent.sh` from the
  `<repo>-triage` worktree. Its header lists the plist settings to set, among them the server's `INGEST_TOKEN`.
- The model's token is the Keychain item `nw-tracker-claude`. `CONDITION_TRIAGE_MODEL` picks the model.
- `CONDITION_TRIAGE_CLONE_REMOTE` (server) names the triage clone. Without it «Take the fix» offers no commands.
