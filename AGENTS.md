# Agent notes (nw-tracker)

> **Installing the tracker on a person's Mac, for them to use it?** Follow `docs/install.md`, starting at «For AI
> assistants». The rules below are for work on the code, running it for that included.

> Global rules (fail fast, provenance, testing, i18n, commits) are in **GUIDELINES.md**. This file holds what applies in
> every area; each area has its own file under `.claude/rules/`. How a part works is in its module's header comment:
> these files hold what a change must keep, and why. Why a rule exists is in `docs/history/AGENTS-2026-11-12.md`.

## Topic rules (`.claude/rules/`)

Claude Code loads a topic file when a session reads a file matching its `paths:`. Scripts, database queries and `docs/`
match none, so **read an area's file before changing its code**. A section or rule named in «…» that you cannot place is
found with `grep -rn` in `.claude/rules/`.

- **`tax.md`** — Chilean F22, US Form 1040 and estate-tax meter, tax-year facts, legal parameters, tax residency,
  projections, wealth percentile. Read it before touching `server/src/f22/`, `us1040/`, `taxFacts/`,
  `legalParameters.ts`, `taxResidency.ts`, `projections.ts`, `wealthDistributions.ts` or the tax pages.
- **`cards.md`** — credit cards: what is owed, billing frames, facturaciones and closes, statements and listings,
  installment plans, refunds, annulments, additional cards.
- **`ingest-protocol.md`** — how ingest and server talk: envelope and kinds, access, retries, runs, the job queue,
  server tasks.
- **`ingest-sources.md`** — one entry per ingest kind and document source, the setup wizard and the source switches, the
  scheduled runs, the import rules per source.
- **`market-data.md`** — the sync scheduler and its sources, live quotes, the forex day, cache invalidation on price
  moves, the dashboard clocks.
- **`instruments.md`** — tickers, the instrument registry and price providers, options, quote currencies, foreign
  markets, splits, tax lots.
- **`valuation-series.md`** — the daily series and mark cache, nav card metrics, the net-worth tree, chart buckets, the
  Rentabilidad benchmark and % rule, Pasivos coverage.
- **`expenses.md`** — expense lines and categories, real-estate bills, the home tables, checking and MACH ledgers,
  groceries, mirror pairs, export, names and category rules, income regimes.
- **`client-ui.md`** — the page grid, per-surface controls, chart axes, the value map, the flows overview, loading
  states, headings, tables and row lists.
- **`demo-ops.md`** — the hosted demo, the usage and performance log, profiling.
- **`server-ops.md`** — the home server: deploy, test gate, rollback, backups, alerts. Read it before touching
  `scripts/` or a LaunchAgent.
- **`conditions.md`** — «Needs attention»: every condition key, its messages and the check that raises it.
- **`condition-triage.md`** — the triage of open conditions: families, tiers, fixes, running the worker.
- **`cache-warm.md`** — the dashboard cache warmer and the checks after a warm.

## Language and i18n

- **All user-facing text lives in `client/src/i18n/master.json`**, each leaf with `en` and `es`. `locales/*.json` are
  generated: after an edit run `npm run i18n:generate -w nw-tracker-client`, never edit them by hand. Add the key before
  the component that uses it.
- Keys are English dotted paths and code identifiers are English slugs. A label shown in several places comes from the
  helpers in `client/src/i18n/index.ts`; a nav node's label is the server's (`resolveNavTreeLabel`).
- **Never cache a translated or formatted string** in a memo or state without the language and the decimal separator in
  its dependencies: translate and format at render.
- **Numeric dates are ISO in every language** (`YYYY-MM-DD`, `YYYY-MM-DD HH:MM`). Month names go through
  `client/src/formatDateLabel.ts`.
- **Every number is formatted by `client/src/format.ts`**, and every typed number is read by its `parseNumberInput`,
  never by `Number()`, `parseFloat` or a replace. Prefills use `formatNumberInput`. The language and the decimal
  separator are independent settings.
- **Money prints from its currency's row** (`formatMoney`, `formatCurrency`): never write a formatter for one currency.
  A figure that is one currency by nature uses its named wrapper in `client/src/formatNative.ts`, a card's figures
  `formatCardBilling`.
- **«Is this pesos?» is `isHomeCurrency`**, never a comparison with a literal.
- **`npm run check:conventions` enforces the mechanical rules** and its header lists them. A justified hit says why on
  its line: `// convention-ok: <reason>`, or `// json-ok: <reason>` for a raw `JSON.parse`. Its patterns match text, so
  a rule also holds where it does not look. `JSON_PARSE_PENDING` may only shrink.
- **`server/contracts` is the only code the workspaces share**, and import cycles may only shrink
  (`scripts/check-deps.mjs`; after a change that removes one, run it with `--write-baseline`).
- Shared formats (numbers, days, months, RUT, account numbers, merchant text) live in `server/contracts/src/formats/`,
  each pinned by a case file in `server/contracts/data/` that the Python parsers assert too: change the rule and its
  cases together.

## Fail fast and provenance — app specifics

- **Notes are for humans.** Runtime never branches on a note's text. Machine state has its own column or table
  (`movements.flow_kind`, `accounts.import_key`, `loan_payments`, `credit_card_account_config`, …).
- **An account is found by `accounts.import_key`**, which every creator writes; `notes` repeats it for people. A card is
  found by its plastic (`resolveMasterAccountIdForImportCardLast4`), and an account by its role (`accountRoles.ts`), never
  by a private lookup.
- **A group's or an account's colour is stored when it is created** (`defaultColors.ts`), from the one palette in
  `server/contracts/src/defaultPalette.ts`: a new creator calls it, and no workspace keeps a colour list of its own. At the
  end of each ingest run, by hand or not, the colours still on their default (`default_color_rgb`) are dealt again: they follow from the set
  of accounts, never from which came first (documents arrive in any order) nor from a row id. NULL there is a picked colour
  or an older one, and only a person's request changes it (`recolorDefaults.ts`; clearing an account's gives it a default). An import that changes an account's
  `import_key` or asset group does it inside `keepingDefaultAccountColor`. A group's NULL colour is a choice («follow my
  largest member»), not a missing value: its accounts take their tones from its parent's.
- **An account is drawn in `getAccountColorRgb` (`accountDrawnColors.ts`), never in its `color_rgb` read off the row**: a
  crowded bucket's small accounts are muted there, by one rank for every page. Only a picker shows the stored one.
- **Payloads have no top-level `source`**: the client always reads the database. How a row entered is its `origin`
  (`dataOrigin.ts`).

## Import sources vs runtime

- **Files under `cfraser/` are import inputs only.** Requests, valuation and sync read the database, and missing data is
  an error or «run the import», never a file read. Only `server/scripts/` and the import helpers read those files.
- The one exception is the import-sync documents page: the server resolves the file from its column and month, never
  from a path the client sends, and the real path must stay inside that kind's folders.
- The personal pipeline's notes are in untracked `PARSERS.md` and `cfraser/PARSERS-history.md`. The home server's copies
  are the ones its nightly backup mail keeps: edit them there, or copy a laptop edit to it.

## Money and currencies

**Storage** (`moneySql.ts`, `movementAmounts.ts`, `docs/any-currency-plan.md`)

- **An amount of money is a whole number of its currency's coins**, in `<column>_minor INTEGER` beside its currency. SQL
  reads it with `minorAmountSql`; TypeScript writes it with `toMinorIn` (exact) or `roundToMinorIn` (a computed figure)
  and adds stored amounts with `sumStoredIn`. Decimals stay for rates, prices, quantities and caches of converted
  values.
- **A currency's `minor_digits` never changes**: every stored amount is a count of its coins. A trigger refuses it.
- **Store `amount` + `currency`, never one column per currency**, and throw on a currency a reader does not expect. A
  new currency is a row of `currencies`, not a branch in code. Change old code when you touch it, not in one sweep.
- **What a movement's legs mean is decided only in `movementAmounts.ts`, and its signs and units in
  `movementTransfer.ts`.** Pesos on one leg are signed; a transfer is positive; other single-leg currencies are
  positive with the direction in `flow_kind`.
- **Every write to `movements` goes through `movementWrites.ts`**; a test fails on a raw one.
- **A flow kind never names a currency**; the movement does. A trade or dividend settles in the cash account's currency,
  whatever the stock quotes in, and a conversion is its own `fx_exchange`.
- A foreign cash account must declare its `cash_currency`, and is read through `cashCurrency.ts` and
  `foreignCashAccounts.ts`.
- Card currencies are in cards.md. Still only pesos and dollars: option tax lots, split notifications, the broker
  dividend statement, the Santander statement JSON, the card paste, the receipt handlers.

**An account's value** (`accountValue.ts`, `holdings.ts`, `holdingPrices.ts`, `valueConvert.ts`, `rates.ts`,
`docs/holdings-currency-plan.md`)

- **A value is what the account holds, converted once into the unit asked for.** Never build pesos and convert them
  back. A sum in a unit adds each account's value in that unit, never total pesos divided by one rate.
- **The rate is the side of the spread that closes the position**: an asset at what selling gets, a debt at what buying
  it back costs. Only dollar and peso have a spread.
- **Flows are not values**: each converts at its own day's stored rate (`convertFlow`), never a live one.
- **`accountTodayValue` is the one value for today.** Every surface reads it, so a card, a chart's last point and a
  table row agree.
- For an amount that is not one account's value use `clpToUnitAt`; for an account's pesos, `accountValueInUnitFromClp`.
- **A card's value reaches a unit only through `cardValueInUnit.ts`**, each currency it owes on its own.
- **A `valuations` row is a quantity in its own currency.** A generic reader converts it on its own date; one that
  expects a currency asserts it. A property's rows are appraisals, not its value: its value is net equity from the
  ledger, and a mortgage has none.
- The daily cache stores quantities, not converted values, so one series serves every unit (`markSeriesStore.ts`).

**Display units** (`displayUnits.ts`)

- **Any core currency is a display unit once its rates are on file** (`displayUnitCodes`): what offers, warms or loops
  over units reads that list, and what validates a movement's currency reads `coreCurrencyCodes`. A payload is built in
  the one unit the request names (`?unit=`): no `*_usd` twins, no fixed `Record` of units, no branch on a unit outside
  `rates.ts` and `valueConvert.ts`.
- Some figures stay in their own currency whatever the unit: a card's billing frame, the tax returns, groceries, bid and
  ask gaps, each rate on the rates page.
- «Zero» is the unit's smallest coin (`zeroCloseEps`), not a fixed number.

**Property and mortgage** (`deptoLedgerFromMovements.ts`, `deptoDividendosLedger.ts`)

- **There can be several properties and loans**: loop over `propertyLoanPairs()`, never assume one.
- **`loan_payments` stores only what the bank states**; everything derived is computed at read. The one exception is a
  balance the lender has not stated, marked `balance_derived` (`loanPaymentBalanceSource.ts`).
- **A loan is stated in the currency its `loan_payments` rows name, and a property in its appraisal's**: any currency
  with a stored rate, the two need not match, and the UF is no special case. Its cuotas are charged in the currency
  their movements name, a third one. The ledger's `_uf` fields are in the loan's currency and its `_clp` fields in the
  payment currency, whatever the names say: reach pesos through `paymentAmountInPesos`, at the payment's day. An
  appraisal in another currency than the loan's is converted on each day read (`appraisalInLoanCurrency`), never once
  at its date. Still pesos only: pairing a cuota with its bank line (`flow_links` stores pesos), so a cuota charged in
  another currency leaves its bank line a whole expense.
- **The ledger is a sequence of daily balances.** A prepayment that raises the balance fails; an ordinary cuota may
  raise it. Read a date's balance at that exact date, prepayments included: a month-end cutoff or a skipped prepayment
  drew false one-day jumps in equity and P/L.
- **A property or loan entered by hand is created under the keyed identities** (`realEstateSetup.ts`): the triggers
  give the roles, nothing writes `account_roles`. A loan needs its property (the ledger is the property's); a property
  with no loan has no ledger and so no value yet.
- A corrected minimum splits a hand-logged cuota's principal again; a cuota from the lender's portal changes only its
  minimum (`mortgagePaymentMinimumEdit.ts`).

## Server runtime modes (local vs hosted demo)

- **The home server is the primary** (`com.user.nw-tracker-server`, a LaunchAgent that depends on no terminal). It
  deploys each push to GitHub `main` that passes `npm run gate`, so a red `main` blocks every deploy: fix forward. The
  laptop runs no agents and no live database. Details in server-ops.md; rebuilding it from backups in `docs/restore.md`.
- **A failure someone should know about is a condition, not a one-off message**: it has a key listed in conditions.md, a
  tier in `TRIAGE_FAMILY_SPECS`, and the code that sees it end resolves it.
- **There is no login.** Locally the API is safe because it binds `127.0.0.1`; the demo is safe because its data is
  synthetic and `DEMO_MODE` refuses nearly every write. **Never put real data behind `DEMO_MODE`.**
- **Never weaken the request guards** (`httpSecurity.ts`): the host allowlist (DNS rebinding), the cross-site write
  guard, the CORS allowlist (never reflect an origin), case-sensitive routes (use `caseSensitiveRouter()`, else `/API/…`
  slips past them) and the frame guard. A request with a forwarding header counts as remote.
- **A breaking API change bumps `API_VERSION`** in the same commit: a renamed or removed route, field or parameter, or a
  body the server would now refuse or misread. An addition does not.
- An open tab reloads onto a new client build by itself, never under a form and only once the server answers
  (`client/src/clientBuild.ts`). A server serves the build it booted with.
- **Flags are read once at boot by `server/src/config.ts`**, so a change needs a restart, and a value it does not know
  refuses to boot. Code asks `deploymentProfile()`, never `DEMO_MODE`.
- **Agent dev servers set `BACKGROUND_JOBS_ENABLED=0`** (every `.claude/launch.json` entry), so they never sync, fetch
  or back up.
- **A write route reads its body with `parseBody(schema, req)`**, the schema in `server/contracts/src/requests/`; never
  cast `req.body`. Schemas state shape only: a rule that needs the database stays in the route or what it calls. A
  handler that rejects needs no wrapper (Express 5).
- Verbose logs: `DEBUG_VERBOSE=1`, or one of `DEBUG_HTTP`, `DEBUG_HTTP_OUT`, `DEBUG_DB` (with `DEBUG_DB_SLOW_MS`,
  `DEBUG_DB_ALL`) and `DEBUG_PERF`.

## Schema baseline (fresh DBs)

- **A new database is built from the generated `server/src/schemaBaseline.ts`; one that has run migrations never reads
  it.** New migrations are numbered above its last one. A database older than the baseline throws at boot: open it once
  with a commit from before the squash.
- **Never rename or renumber a migration that may have been applied**: it is known by its full filename and would run
  again.
- Migration SQL is split on every `;`, so triggers and data transforms go in a `POST_MIGRATION_HOOKS` entry
  (`server/src/migrationHooks/`), which imports nothing that opens the database.
- **Rebuilding a table that others reference needs `FOREIGN_KEYS_OFF_MIGRATIONS`**: with foreign keys on, `DROP TABLE`
  deletes the children.
- **SQLite fires a table's triggers newest first and the change log depends on the order**: re-create them through
  `tableTriggerReinstall.ts`, the flow trigger through `movementFlowTrigger.ts`. These have no builder, so copy their
  text from a freshly built database, not the baseline (520 changed the identity pair since):
  `card_to_card_payments_ad`, `account_roles_identity_ai` / `_au`, `account_roles_property_identity_ai` / `_au`,
  `flow_links_counterpart_movement_ad`, `flow_links_withdrawal_answer_ad`.
- `assetGroupSeed.ts` pins the id of a generated row: run the generator again in the same commit as a change to it.
- **A tsx script that imports `db.ts` applies pending migrations to whatever database it opens.** Check for untracked
  migrations first.

**To squash again** (from `server/`, once the home server has applied the newest migration): follow the header of
`scripts/regenerate-schema-baseline.ts`. Then delete the covered migrations and the hooks only they need. Compare a
fresh build with the old code's fresh build and with the live schema: `sqlite_master` text, trigger order, and every
table's rows (of the live database the schema only). Last, boot a copy of the live database and see that nothing
changes. Deleted migrations are in git: `git show 810ca4533^:server/migrations/<file>` for 408–468, `f3d0ed070^` for
older ones.

## Server Vitest (SQLite)

- **Tests never open `nw-tracker.db`** (warning in CLAUDE.md). They use a generated synthetic person in
  `server/data/nw-tracker.test.db`, which each fork clones. Delete that file to rebuild it when fixtures look missing;
  it is not refreshed by itself.
- **Every test must pass in any order**, because files share a process, its loaded modules and a database, and run
  shuffled (`server/vitest.config.ts`, `src/vitest.setup.ts`):
  - create your own prefixed fixtures and remove them in `afterAll`; never change rows you did not create;
  - pin dates so they stay in the month you mean: two `TODAY − n` dates can fall into one billing month;
  - stub globals with `vi.stubGlobal`, never by assignment, and restore any other module state yourself;
  - read env and other state when called, not once at import;
  - stop every timer and server the file starts.
- The ingest and client suites share processes too and have no module mocks: a first `vi.mock` there needs the server's
  two-project split.
- To find a leak, run every file through one process on a few seeds: `NW_TRACKER_TEST_FORKS=1` in `server/`, or
  `npx vitest run --maxWorkers=1 --sequence.seed=<n>` in `ingest/` or `client/`. Keep `pool: "forks"`:
  better-sqlite3 crashes in worker threads.
- **`npm run test` is the full check** (typecheck and Vitest). `npm run test:related -- <files>` is for quick feedback
  only: it misses what a migration, the demo generator, the baseline or a JSON fixture reaches.
- **Never call `tsc`**: `scripts/tsc.mjs` picks TypeScript 7, and `typescript` 5 stays only for the linters. Narrow an
  indexed read, or read it through a throw that names what is missing (`requireAt.ts`), never with `!` or a default.
- **Unused code fails the gate** (`npm run knip`). An export for a reader knip cannot see carries `@public` with the
  reason.
- **A row cast names the columns its statement selects**, never the whole table row
  (`npm run check:sql-rows -w nw-tracker-server`; its header has the exemption).
- A rule that holds for every input is a `*.property.test.ts` with `fast-check`; a failure prints its seed. A new
  job-queue rule goes in `jobQueue.model.test.ts`.
- The pre-push hook runs the typecheck, conventions and knip, no tests: the gate on the home server runs those. Fix what
  it reports, never skip it.
- **On demand, each documented in its own header:** `npm run payload-diff` (the proof that a commit changes no payload),
  `npm run browser-smoke`, `ingest/python/parser_fuzz.py`, `npm run scrub:capture -w nw-tracker-ingest` (read the
  fixture by hand before committing it), Stryker (`server/stryker.config.mjs`; delete `server/.stryker-tmp` after),
  `npm run codemod` for edits across the repo.
