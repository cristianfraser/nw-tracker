# Verification layers plan (2026-12-08)

Status: waves 1 to 3 live on the home server (wave 3 deployed 2026-12-09 at `adf999123`); wave 4 built on branch `claude/verification-w4` (see each wave). Base: `main` at `7f13ddc51`. It follows a read-only audit of
the repo against seven layers (codebase shape, static analysis, testing, formal methods,
runtime, feedback loop, agent judgment), then a review of that audit against the code.

The order is by leverage: a check that nothing runs enforces nothing, so the feedback loop
comes first; then the checks that cost almost nothing; then types; then tests of the tests.
Each wave ends with a review and a pause. Items marked **spike** end in a go / no-go, not in a
commitment.

## Review of the audit: what it got wrong

| Audit said | What the code says |
|---|---|
| A healthy deploy auto-releases to the demo | Only with `NW_DEPLOY_RELEASE_DEMO=1` in the agent's environment; off by default (`scripts/server-deploy.sh`, `release_demo_after_deploy`). |
| The unused-code audit was done by hand | It was knip strict through `npx` plus an AST remover (2026-09-05), ending at 0 dead exports. The gap is that no knip config is committed and nothing runs it. |
| 443 `convention-ok` lines are a cheap escape hatch | Most are the reasoned native-currency annotations AGENTS.md asks for. The regex checker runs in 1 s and stays; no wholesale move to ESLint. |
| 893 casts, 693 non-null assertions | Those counts included `import { a as B }`. Recounted below. The largest class by far is SQLite rows typed by assertion. |
| No snapshot tests is a gap | Not a gap: the shared case files are the golden tests, and snapshots guard no stated behaviour. Not doing. |
| Bank captures could become replay fixtures | The captures are untracked personal data and the repo is public. Only synthetic or scrubbed fixtures can be committed. |
| Client ESLint is a working gate | Missed finding: **nothing runs `eslint`** (not the pre-push hook, not `npm run test`, not the deploy). Its error-level rules (the recharts boundary, unused variables) are enforced by nobody. Today it reports 0 errors, 132 warnings. |
| Dead legacy code lingers | The one-off cleanup (−31k lines) and its follow-ups are on `main`. What is left is tracked in `docs/untangle-plan.md` F19 and `docs/any-currency-plan.md` «Remaining work»; this plan does not repeat them. |

Confirmed as stated: no CI; the pre-push hook typechecks and runs `check:conventions` and no
test; the deploy agent runs no test and gates on `/api/health` only; no property-based,
mutation, fuzz or browser tests; no branded types; no lint on `server/` or `ingest/`.

## Measured (2026-12-08, production code, tests excluded)

| | server | client | ingest | contracts |
|---|---|---|---|---|
| `x as NamedType` casts | 507 | 139 | 151 | 2 |
| `.get()` / `.all()` results cast to a row type (inline `as { … }` types included, so not a subset of the row above) | 1 134 | 1 | 0 | 0 |
| Non-null `!` | ~1 430 | ~327 | ~501 | 9 |
| `as unknown as` | 16 | 18 | 7 | 0 |
| `any` | 8 | 1 | 0 | 0 |
| `JSON.parse(` | 47 | 13 | 53 | 3 |
| Errors if `noUncheckedIndexedAccess` is turned on | 85 | 89 | on | on |
| Errors if `exactOptionalPropertyTypes` is turned on | 153 | not run | — | — |

- Server with `noImplicitReturns` + `noFallthroughCasesInSwitch` + `noImplicitOverride`: 1 error.
- `catch` blocks that return `null` / `false` / `[]` / `0`: about 30, unclassified.
- Suite time (`docs/history/test-speed-plan.md`): server `npm run test` 90 s on the laptop,
  403 s on the home server at 4 forks.
- Day, month and currency types are plain aliases today (`CurrencyCode = string` in
  `rates.ts` and the contracts; `Ymd = string` only in the demo data).

## Environments and the machine (discussed 2026-12-08)

The code runs in four environments, and a test passing in one says less about the others:

| Environment | System | Runs |
|---|---|---|
| Laptop | macOS, Apple silicon | Development, the suites by hand |
| Home server | macOS Sequoia, Intel (13-inch 2019 MacBook Pro, quad-core i5, 8 GB) | The real server, ingest, the deploy agent |
| Hosted demo | Linux on Render | The server on synthetic data, no ingest |
| CI | Linux, if added | The suites |

What differs between macOS and Linux for this code: the `better-sqlite3` build, the poppler and
qpdf versions (`pdftotext` output; parsers only, which the demo never runs), filename case
(an import with the wrong case works on macOS and fails on Linux), timezone and locale
defaults. Node, npm packages and the Python packages are already pinned.

**The home server will be replaced; the hardware decides when.** Besides failing some day, this
model stays on Sequoia as far as is known (the next macOS drops it), so its updates end, and
after them current Chrome, which the Santander fetch needs. Replacements:

| Replacement | Work | Notes |
|---|---|---|
| Another Mac | Smallest: everything stays | Buys time; the same kind of dependency. Apple silicon needs the Python environments rebuilt. |
| A Linux box at home | Medium: the server is easy, ingest needs its macOS ties ported (below) | The banks keep seeing the home address; the data stays on the private network, so no login is needed. Runs on any cheap PC; with the server in an image a rebuild is quick. It does not remove sudden failure: that is W7.1–W7.2. |
| Cloud | Largest: the Linux work plus a login in front of real data | The banks would see a datacentre address; whether Santander accepts that is unknown. See the pending VPS migration notes. |

The server and client are already portable (the demo is the proof); they need a persistent
disk, a new backup target and, off the private network, authentication. Ingest is the part
tied to the Mac:

- the Santander fetch needs a real Chrome window (on Linux: a virtual display; untested);
- credentials are in the macOS Keychain;
- LaunchAgents schedule it;
- receipts arrive by AirDrop (to be replaced by uploads in the app, already the direction);
- Racional's passkey and liveness check are bound to the device;
- the Lider browser profile and the iCloud Drive backup folder.

Server and ingest talk over HTTP with a token, so they need not move together; the ingest
routes refuse a proxied request as remote today, so a split across machines needs that access
rule redesigned on purpose.

**One environment everywhere is reachable only with Linux at home.** One Dockerfile (Node,
poppler and qpdf pinned) can serve Render and CI now. The Mac cannot join it as it is: Docker
on macOS is a Linux virtual machine, ingest cannot live in it, and the live database must not
sit on a folder shared into it (slow, and file locking across that boundary is unreliable).
With a Linux home box the same image runs in all three places and a container reads the
database folder directly.

**How to get Linux now: a virtual machine on the Mac, not a direct install.** Installing Linux
on the live machine means wiping production and porting all of ingest at once, with no way
back; this model also has Apple's T2 chip, which needs a patched kernel for keyboard, Wi-Fi
and disk. An x86 virtual machine (UTM, or VMware Fusion) runs at near-native speed on the same
architecture as Render and costs nothing. **8 GB is the limit:** the live server, Chrome and a
virtual machine do not all fit comfortably, so the machine is a staging tool (about 3 GB,
started when needed), not a second production. If the test gate ends up in it, measure with 2
forks and keep it out of the ingest runs' hours. A used small PC with 16 GB is the next step
when the virtual machine has proved the Santander login.

## Decisions needed before wave 1

**D1. Where the test gate runs.** Sessions push straight to `main` and a push is a deploy, so a
pull-request gate does not fit. **Decided 2026-12-08: B, the home server runs it natively**
(built in wave 1; A can still be added on top). Options:

| | How | Cost |
|---|---|---|
| A. GitHub Actions | Every suite on each push to `main`, in the Docker image; on green it fast-forwards a `verified` branch; the deploy agent follows `origin/verified` instead of `origin/main` (pure git, the read-only deploy key is enough, same pattern as `demo`). | No money (public repo, standard runners). A deploy waits for CI (minutes) and depends on GitHub; an urgent fix with CI down needs a documented override. The suites must first pass on Linux (W1.1). Logs are public. A workflow with write access to one branch. Proves the demo's environment, not the Mac's (parsers run on another poppler). |
| B. Home server, native | The deploy agent checks the new commit out into a second worktree (the live checkout untouched), runs `npm ci` there when a package file changed, then every suite; a pass enqueues the deploy, a failure raises a notification and that commit is never deployed. | ~7 min of 4 cores per deploy on the machine that serves the app and runs ingest (lower priority, wait while an ingest run is in flight; pushes during a run collapse to the newest). A red `main` blocks deploys. No porting, no outside dependency, nothing public. Proves production's environment, parsers included; the demo's Linux build stays unproven until Render builds it, as today. |
| C. Home server, in the Linux virtual machine | As B, with the suites run inside the image in the virtual machine. | Proves the demo's environment with no GitHub dependency, but needs W1.1 and fits badly in 8 GB. Natural once the home box is Linux, where B and C become the same thing. |
| D. Pre-push hook | The hook runs the suites. | 90 s+ per push against a 30 s budget, multiplied by parallel sessions; nothing stops a `--no-verify`. Not considered further. |

A and B can be combined: CI gates everything and the home server also runs the Python parser
tests before deploying, since only those depend on its own tools.

**The demo follows the same gate.** Today `release:demo` releases the tip of `origin/main` and
only checks the commit is on `main`, so an untested commit can reach the demo.

- Under A: it releases from `verified`. That means «passed the tests», not «ran healthy at
  home»; `verified` only ever moves forward (a late run for an older commit must not move it
  back).
- Under B or C: the release script asks the home server which commit it runs (`/api/health`
  reports it) and refuses a commit that is not that one or an ancestor of it. No new branch,
  no write credential; releasing stays manual; the opt-in release after a healthy deploy
  satisfies it by construction. The script must reach the home server from where it runs.

**D2. A lint rule for `req.body` casts.** Wave 2 of the 2026-11-26 review left 0 of them and
`parseBody` is the rule for every new route. A rule here guards a live convention, but it is
close to «a guard against removed code coming back», which is not wanted. Default: no rule.

**D3. How far the stricter index checking goes.** `noUncheckedIndexedAccess` on server (85) and
client (89) is in W2. `exactOptionalPropertyTypes` (153 on server) is left out unless asked.

**D4. Whether the spikes of W4 (mutation, browser smoke, parser fuzz) are wanted at all.**

## Wave 1 — the feedback loop (layer 6)

Steps 1 and 2 depend on D1: under B there is no Linux run and no workflow, and step 2 is the
second worktree and the test run in `scripts/server-deploy.sh` plus the release check above.

**Status (2026-12-08, D1 = B): live on the home server since 07617192.** Step 1 does not apply.
Step 2: `scripts/gate.sh` (the list, `npm run gate`), `scripts/deploy-gate.sh` (one commit, in the
second worktree), the gate in `scripts/server-deploy.sh` (`--retest`, `--skip-tests`), the
home-server check in `scripts/release-demo.sh` (`RELEASE_DEMO_HOME_URL`,
`--without-home-server`). Step 3: the client lint is a gate step; not in the pre-push hook.
Rehearsed in a throwaway clone with a stand-in gate command (red, red again, retest, job
running, green, a passed commit waiting while main moves; the four release refusals). Measured
on the home server by hand (`scripts/deploy-gate.sh` on 07617192, clean worktree): passed in
417 s (typecheck 27, client lint 53, contracts 8, ingest 36, Python 21, client 33, server
238), 537 s with the first `npm ci`. The first trial found one test that failed only under
that machine's load (a fixed 100 ms wait for a killed process, `ingest/src/runner/steps.test.ts`),
fixed. Still to see: the «red commit does not deploy, green one does» pair on the real agent;
the first push after 07617192 is the gate's first run there.

1. **Prove the suites run on Linux** (A or C)**.** In the image (W7.3): Node 24.18.0, `npm ci`, generate the test
   database (`generate-demo-data.ts --test`: confirm it needs no network), the four Vitest
   suites, `test:python` (needs poppler and qpdf; nine test files shell out), `uv sync
   --frozen`. Things to check: `better-sqlite3` builds; the per-fork clone falls back to a
   plain copy off APFS (`COPYFILE_FICLONE`), so measure it; tests that depend on the machine's
   timezone; `pdftotext` output differing by poppler version. Fix what fails as test bugs.
   Done when: one clean run, with its time.
2. **The gate** (per D1): typecheck ×4, `check:conventions`, client `eslint` (errors
   only), server / client / ingest / contracts Vitest, Python tests. Random file order stays.
   Done when: a red commit does not deploy and a green one does, both seen once.
3. **Run what already exists.** Client `npm run lint` joins the gate. Add it to the pre-push
   hook only if the measured time fits the 30 s budget.
4. **Docs:** AGENTS.md «Server runtime modes» (what the agent follows, the override), the
   pre-push paragraph, and the home-server memory note.

## Wave 2 — static checks that are nearly free (layer 2)

**Status (2026-12-08): done, merged to `main`.** The gate takes about 110 s on the laptop.

- Item 1 done: the four workspaces share `strict`, `noUncheckedIndexedAccess`,
  `noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noUnusedLocals`
  (measured: server 90 errors, client 96, ingest 1). Fixed by narrowing or a naming throw
  (server `requireAt.ts`, client `paletteAt`); CSS-module class maps are typed
  `string | undefined` where they only feed `className`. Added while here: the client's
  `typecheck` also runs the build config (`tsconfig.build.json` has no Node types; the deploy
  of 9dc05713 failed on exactly that and the plain typecheck could not see it).
- Item 2 done: `knip.config.ts` at the root (one config, a block per workspace), `npm run knip`, a
  gate step and a pre-push step (4 s). It started at 1 unused file, 52 exports, 22 exported types, 2 unused
  dependencies (`zod` in ingest, `@tanstack/eslint-plugin-query` in the client); now zero.
  Four names stay exported with `@public` and the reason. knip 6 no longer reports the inline
  `import("./types").X` false positives; modules only tests import are still never reported.
- Item 3 done: `eslint.config.js` in `server/` and `ingest/` with the four rules, both gate
  steps (laptop: ingest 4 s, server 17 s). Findings were 12 unused parameters or locals, 7
  unused `eslint-disable` comments and one non-exhaustive switch (a switch with a `default`
  counts as exhaustive); **no floating or misused promise anywhere**.
- Item 4 settled without code changes: the four `react-hooks` rules stay at «warn». The count
  is 41, not 132 (set-state-in-effect 14, refs 20, preserve-manual-memoization 6, purity 1; the
  other 86 warnings are `react-refresh/only-export-components`). Each fix changes when a
  component renders or measures and needs a look in the browser; a rule moves to error when
  its count reaches zero.
- Item 5 done: `type="number"` inputs (chart axes exempt) and a package script calling `tsc`
  outside `scripts/tsc.mjs`, both with zero hits; the `type="number"` sentence left AGENTS.md.
- Measured on the home server (the branch merged with `main`, a worktree of its own, fresh
  `npm ci`): passed in 561 s; ingest lint 19, server lint 101, knip 13, server tests 250.
- knip also runs in the pre-push hook (3,8 s for the whole hook on the laptop).
- Seen on the real agent the same night: dff8e07d tested in 364 s, passed and deployed. The
  red half of the pair is still unseen there.

1. **Server compiler flags:** `noImplicitReturns`, `noFallthroughCasesInSwitch`,
   `noImplicitOverride` (1 error), then `noUncheckedIndexedAccess` on server and client (174
   errors). Fix each by narrowing or by a throw naming the missing element, never by adding
   `!`. Done when: all four workspaces share the same strict set.
2. **knip, committed.** A config per workspace, run in CI (not pre-push). Start from the
   2026-09-05 configuration and its two known blind spots: modules imported only by tests are
   never reported, and `import("./types").X` inline type imports are false positives. Done
   when: it reports zero and a new unused export fails CI.
3. **ESLint for `server/` and `ingest/`,** small and type-aware: `no-floating-promises`,
   `no-misused-promises`, `switch-exhaustiveness-check`, `no-unused-vars`. Floating promises
   are the one class the fail-fast rules cannot catch at runtime without killing the process.
   Measure the run first; it goes to CI, and to pre-push only if it fits.
4. **The four `react-hooks` rules now at «warn»** (132 warnings): for each rule, fix and
   promote to error, or turn it off with the reason. The findings are already read in
   `docs/react-doctor-audit-2026-12.md`; this item only settles the lint level.
5. **Prose rules a tool can decide,** added to `check-conventions.mjs` (it stays regex, 1 s):
   `type="number"` inputs; a `tsc` call in a package script that bypasses `scripts/tsc.mjs`.
   Each added rule removes its sentence from AGENTS.md (see W6).

## Wave 3 — types and shape (layer 1)

1. **SQL row shapes (spike, the largest type hole).** 1 134 statements cast their result to a
   row type the compiler cannot check. Spike: a script that finds static SQL literals with
   their cast type, prepares each against a database built from the schema baseline, and
   compares `stmt.columns()` with the type's keys (missing column, extra key). Whether
   nullability can be checked too (it probably needs each column's `table_info`) is part of
   the spike. Go if it covers most statements without annotations; dynamic SQL is listed, not
   checked. If it goes: a CI check, and fix what it
   finds. No-go fallback: row types generated per table from the baseline.
2. **Branded day and month (spike).** `Ymd` and `YearMonth` as brands in the contracts'
   formats, produced only by the zod day/month schemas and the day-arithmetic helpers. Pilot
   in one area (`rates.ts` / `valueConvert.ts` and their callers). Go if the pilot needs few
   casts at its edges; then spread area by area. `CurrencyCode` stays a string: a currency
   is a `currencies` row by design, and its check is `requireCardCurrency` and the foreign
   keys.
3. **`JSON.parse` sites** (116): each one either parses through a zod schema or is listed
   with the reason it reads trusted data it wrote itself.
4. **The ~30 swallowing `catch` blocks:** classify each against GUIDELINES (validation
   message, optional feature, infrastructure retry, typed not-found) and fix the ones that
   are business-logic fallbacks.
5. **A codemod harness.** `ts-morph` as a dev dependency and one documented entry point for
   repo-wide edits; the first uses are W2.1's index fixes and W3.2's spread. The scratch AST
   remover of 2026-09-05 is the model.

**Status (2026-12-09): built on branch `claude/verification-w3`, not merged.** Gate on the
branch: passed, 95 s on the laptop (the new step adds about 3 s).

1. **SQL row shapes: go, built.** `server/scripts/check-sql-row-shapes.ts`
   (`npm run check:sql-rows -w nw-tracker-server`, a gate step after knip; 3 s on the laptop). It
   reads the server with ts-morph, finds every `prepare(sql).get|all|iterate(…) as T` in
   `server/src` (1 340 statements), resolves the SQL when it is known at compile time (literals,
   templates of constants, `IN (${…})` lists, optional fragments taken with the fragment in),
   prepares it against a database built anew from the baseline plus migrations, and fails on a
   key of `T` the statement does not select. Coverage: 1 177 checked (88 %); 64 dynamic (built
   from a function call or a runtime table name), 81 not cast (mostly existence checks), 16 cast
   to a keyless type (`Record<string, unknown>`), 2 plucked, 3 on another database (marked
   `// sql-rows-ok: <reason>`). Found and fixed: 10 statements that cast a narrow select to the
   whole movement row (30 keys never selected; none read today, by luck). The delta functions of
   `movementTransfer.ts` now take the columns they read (`MovementClpDeltaRow`,
   `MovementNativeDeltaRow`, `MovementUnitsDeltaRow`), so the compiler holds the reader and the
   script holds the statement. **Nullability: not enforced.** `stmt.columns()` names the origin
   table and column of a plain column, so `table_info` can say whether it may be NULL, but a
   `WHERE x IS NOT NULL`, an inner join or a text primary key makes most of the 226 candidates
   false (`--report` lists them, with the 153 selected columns no type names). Not built: the
   remaining 64 dynamic statements and the per-table generated row types (the no-go fallback,
   not needed).
2. **Branded day and month: no-go as scoped.** The pilot (branch
   `worktree-agent-af41f6b7bde92263a`, commit `53efd098`, WIP, server typecheck red) branded the
   contracts' helpers and schemas cheaply, but `Ymd` parameters on `rates.ts` /
   `valueConvert.ts` gave 412 server errors in 176 files (166 of them test literals) and 34 in
   ingest, and fixing three files raised the count. It caught no wrong value in the server. One
   finding in the contracts: `parseDdMmYyToIso` accepts an impossible day (31/02), not fixed
   here (the Python parsers share its case file). If it is tried again: brand the producers (the
   schemas, `chileDate`, the day arithmetic, the stored-rate row types), keep consumers'
   parameters `string` until their callers are branded, give tests a `d("2025-01-02")` helper
   first, and go one leaf area at a time.
3. **`JSON.parse`: 120 sites, rule enforced.** `parseJsonWith(schema, text, what)` in the
   contracts' formats (13 sites use it); every other raw `JSON.parse` in the four `src` trees
   carries `// json-ok: <reason>` (91 sites) or is one of the 17 external-input reads listed in
   `JSON_PARSE_PENDING` (`scripts/check-conventions.mjs`, rule 16; the list may only shrink). Four
   readers of parser output now go through the contracts' schemas that only the Python tests
   used (payroll index, both cartola files in ingest and in the server, staged grocery
   receipts); each schema was first run over the stored files on the laptop and on the home
   server (1 + 2 + 114 files, 121 skipped rows: no failure). **Open:** the 17 pending sites
   (Santander statement JSON and card feed, Lider feed, MetLife, Racional, Yahoo, Bolsa, Banco
   Central, Fintual, three config files): each needs a schema written from real captures and
   run over them before it is wired.
4. **Swallowing `catch` blocks: 440 catch sites read, 5 fixed, the rest classified.** Typed
   result 151, best effort 185, validation 29, infrastructure 26, typed not-found 7, HTTP
   answer 22; business fallback 6, too wide 5, undecided 9 (the list with reasons was a
   scratch file, not kept). Fixed: the live-quotes scheduler's `next()` (its catch hid a
   failing read from the scheduler's own report and retry), the root `.env` stat (an unreadable
   file read as none), the groceries page's three failed reads shown as empty and its ignored
   brands refresh, the entity colour picker's fallback to the old colour. **Second pass, on the
   user's call (2026-12-09):** a failed bulk category or big-group write, and a failed «new big
   group», now show their error beside the control (the mutations only rolled back); the
   groceries page closes a product's detail only on 404 (`ApiStatusError` in the client's
   `api.ts`; a missing product answers 404, it was a 500) and shows any other failure;
   `readKeychainItemModifiedAt` returns null only when `security` exits 44 (no such item) and
   throws otherwise (not exercised on the home server yet: its first nightly is the test); a
   card whose other-currency statement the Santander step could not read is a notice in the run
   report; a corrupt global-sync state file or Banco Central gate file still starts empty but
   raises a notification; `listCcStatementsMissingPeriodTo` filters by statement kind instead of
   by a swallowed throw (traced: its one caller runs `assertAllCcStatementPdfsResolvable` right
   after, so no PDF row was ever hidden; on the live data only open buckets lack a period).
   **Left as they are:** `fintualApiLib.ts` (a corrupt session file means logging in again: a
   login cache) and `expenseDepositLinks.ts` (a typed, narrow catch: the matcher declines to
   guess between same-day same-amount deposits).
5. **Codemod entry point: built.** `ts-morph` (root dev dependency) and `npm run codemod --
   <workspace> <transform> [--write]` (`scripts/codemod.ts`, transforms in `scripts/codemods/`,
   dry run by default). No transform is kept: the row-shape check is ts-morph's first user.

## Wave 4 — tests of behaviour and of the tests (layer 3)

1. **Property-based tests with `fast-check`,** where a rule holds for every input:
   - contracts formats: day arithmetic inverses, `dd/mm/yy` ↔ ISO, accent folding idempotent,
     RUT check digit;
   - client `parseNumberInput` / `formatNumberInput` round trip under both separators, and
     the one ambiguous case decided by the setting;
   - `rates.ts` / `valueConvert.ts`: a direct pair and the path through USD or CLP agree; a
     round trip loses at most the spread; the debt side mirrors the asset side;
   - `snapshotRetention.ts` (contracts formats; was the server's `dbSnapshotRetention.ts`): never drops the newest, one per day then one per month;
   - ingest decoders: any JSON either decodes or throws the decoder's named error, never a
     `TypeError`.
2. **Model-based test of the job queue and the deploy claim** (`fast-check` commands against
   a small model): enqueue, claim, heartbeat, lease lapse, stale after 15 min, complete,
   lost. This is the stand-in for layer 4.
3. **Payload diff as the standard refactor check.** `dump-api-payloads.mjs` /
   `diff-api-payloads.mjs` on the synthetic database, base against head, documented in
   AGENTS.md as the proof for a «no behaviour change» commit. On demand, not in CI.
4. **Mutation testing (spike, on demand, never a gate).** Stryker with the Vitest runner on
   `movementAmounts.ts`, `rates.ts`, `valueConvert.ts`, `cardValueInUnit.ts` and the depto
   ledger ordering. Output: the surviving mutants, each turned into a test or judged
   equivalent. Go on to other modules only if the first run finds real holes.
5. **Browser smoke (spike).** One Playwright run against the synthetic database and a built
   client: every nav route, both languages, each core unit; fails on a console error, an
   error boundary, a failed request or hardcoded-locale text. The client has 110 test files
   for 468 sources, so this is its cheapest wide check. In CI if it stays under a few minutes.
6. **Parser fuzz (spike).** Python parsers over synthetic statement text with mutated lines:
   the result is a named parse error or a statement whose sums reconcile; never a hang or a
   silently short statement.

**Status (2026-12-09): built on branch `claude/verification-w4`, not merged; the findings below
were then fixed on the same branch, except the ones marked open.** Only the
property tests, the queue model and the tests the mutation run asked for are in the gate (they
are ordinary Vitest files); the other four tools run on demand. Gate on the branch: passed, 96–111 s
on the laptop (95 s before; the wave adds about 15 s, mostly the ingest and server property
files). One gate run failed on `marketSymbols.test.ts`: `basketGlance.test.ts` left its two
tickers in `market_display_series`, so whenever both files ran in that order in one fork (about
one run in sixteen on eight forks) the registry check failed. Older than this wave; fixed here
(the basket test removes those rows), and the pair passes in that order with
`NW_TRACKER_TEST_FORKS=1`.

1. **Property tests: built.** `fast-check` in the four workspaces, one fixed seed (20261209) set
   in each workspace's Vitest setup, so a run is repeatable; `NW_FC_SEED=<int>|random` and
   `NW_FC_RUNS` override it (an invalid value throws). 200 runs per property (server 100).
   Contracts 50 properties, client 23, server (rates, valueConvert, snapshot retention), ingest
   13 decoder files. **Found and fixed (each property now states the corrected rule):**
   - contracts: `parseDdMmYyToIso` refuses a day its month does not have (31/02; the Python twin
     too); `hasAtMostCents` holds for large amounts and for sums and differences of cent amounts (an
     absolute tolerance, or one relative to the amount when that is larger);
     `parseOptionalChileanInteger` never answers −0; `decodeHtmlEntities` leaves a numeric
     reference past the Unicode range as printed. Not defects, stated as the rule: a four-digit
     year outside 1990–2038 is a token pypdf glued to the date and reads as its first two
     digits (pinned by the shared case file); `isIsoDate` refuses years 0000–0099;
   - ingest decoders: a null row, a field that is no list or a file that is no object throws
     the decoder's named error (`santander/cardFeed`, `lider/cardFeed`,
     `santander/statementJson`, `racional/movements`); a Racional row with a day that is no
     ISO day, or a liquidation or fill with a figure that is no finite number, throws (random
     seeds found the fill case); `decodeSeroval` throws on a string or number node with no
     value; `fintual/positions` refuses a share count with no plain decimal form;
     `walletInterest` refuses a credit that rounds to 0 cents and a `createdAt` that is no ISO
     instant; `dhl` refuses an offset past 23:59 and an instant out of range. Left as is: a
     Santander statement body whose `Matriz` is no list reads as no lines (an empty answer
     cannot be told from it without a real capture), and the code-to-kind tables are plain
     objects, so a code named like an inherited key («constructor») resolves instead of
     being refused;
   - server: snapshot retention always keeps the newest snapshot, also with `monthly: false`
     and every snapshot older than the daily window. Client: no counterexample.
2. **Queue model: built, and it found a bug, fixed.** `server/src/jobQueue.model.test.ts`
   (commands against a model; every queue function takes `now`). `heartbeatJob` revived a job
   whose lease had lapsed, so a deploy could be claimed beside a run the queue had already
   given up on; a heartbeat past the lease now answers false (409 «past its lease (lost)»).
   One scheduler test heartbeated a nightly once after 30 minutes and relied on the revival; it
   now heartbeats every minute, as the service does (lease 5 minutes).
   Noted: the draining branch of `pickNextJobs` is redundant today; «lost is final» is false by
   design (a late report is accepted).
3. **Payload diff: built.** `npm run payload-diff -- [<base ref>]` (`scripts/payload-diff.sh`):
   the base ref in a temporary worktree and this checkout, each serving its own copy of the
   test database at the same time, every GET payload compared. Exit 0 identical, 1 differ, 2
   could not run. It refuses a base whose `package-lock.json` differs. Proof run (HEAD against
   itself): 953 payloads, 0 differ.
4. **Mutation testing: go, on demand.** Stryker 10 with the Vitest runner, not a saved
   dependency (`server/stryker.config.mjs` has the commands; `server/vitest.stryker.config.ts`
   runs only the test files that import a target). First pass: `movementAmounts.ts` 40 %
   (it had no test file), `valueConvert.ts` 79 %, `cardValueInUnit.ts` 56 %, the depto ledger
   ordering 55 %, `rates.ts` 75 %. Nearly every survivor was a missing test, none a production
   bug; 37 tests in four files took them to 97 %, 86 %, 81 %, 93 % and 84 % (the `rates.ts`
   second pass covered only the line ranges with survivors). Left alive: memo and cache
   mutants (equivalent) and guards the schema's CHECKs make unreachable. The four real ones
   left by the first pass now have tests: a card with an owed walk (`cardValueInUnit.ts` 36,
   43) and a live quote dated today (`rates.ts` 501, 530: a flow of today uses the stored
   rate). Cost: about 25 min
   for `rates.ts` alone, 40 min for the five. Next candidates: `movementTransfer.ts`,
   `ccLineFrameAmount.ts`, `cardStreams`.
5. **Browser smoke: built, not in the gate.** `npm run browser-smoke`
   (`scripts/browser-smoke.mjs`, `playwright-core` with the system Chrome, no browser
   download): routes discovered from the nav tree, accounts and panel pages; 53 routes, 141
   loads, 125 s on the laptop, no real failure. Known: the groceries page's receipt-photos
   read answers 503 without the ingest service. The hardcoded-locale check is a warning only
   (data labels make it noisy). Estimated 8–10 min on the home server, so it stays on demand.
6. **Parser fuzz: built; still red on two open questions.**
   `ingest/python/parser_fuzz.py` (standard library, seven parsers; seeds 1–3 × 3 000: no
   hang). **Found and fixed:** a card statement read with no rows under a printed total is
   withheld (the reconcile takes the family from the parser that read it); the Santander
   national `incomplete_parse` exemption is gone, so a short reading is checked like any
   other; a negative TOTAL OPERACIONES is checked, as the import checks it; a BCI PAGO credit
   in the operaciones section, a section-3 PAGO that is no credit and a PAGO with no readable
   amount fail their statement by name; payroll `parse_uf_amount` raises a named error. A
   statement printing no total, and a dollar statement whose compras print below zero, stay
   unchecked on purpose (the import's `no_header_totals` and its compras rule; the fuzzer's
   oracle knows both). **Open (they need a real statement to decide):** a dollar statement is
   named from the card line in its text, so one that lost its title is read by the national
   parser or filed as excluded, unchecked (63–79 cases per seed); a BCI PAGO line printed
   outside both sections is never read (5–6 per seed). Cartolas, groceries, payroll and the
   Santander national statement: no finding on the three seeds.

Not doing: snapshot tests (see the review); more contract tests (the case files shared with
Python, `dtoContractParity` and the JSON schemas already cover it).

## Wave 5 — runtime (layer 5)

1. **Synthetic replay fixtures for the scrapers.** A local scrubber that turns a capture into
   a fixture with the same shape and invented values, reviewed by hand before commit (public
   repo). Start with the sources that broke most recently (Santander login and listing, Lider
   listing).
2. **One clock seam (check first).** List the modules that read the system clock directly. If
   they are few, route them through one function so schedulers and Chile-day rules can be
   tested at a chosen instant. This is as far as deterministic simulation goes here.

**Status (2026-12-09).**

- **5.1 built.** `npm run scrub:capture -w nw-tracker-ingest -- --kind=<kind> --in=<capture>
  --out=<fixture> [--seed=N]` (`ingest/src/replay/`): four kinds — `santander.card_feed` (the staged
  feed file, with its cupo and balance rows), `lider.card_feed`, `santander.statement_json`
  (national + international twin), `santander.usd_checking`. It reads a capture's shape and invents
  every value: each key path has a class in a table per kind (enum on an explicit list, date,
  amount format, digits, merchant, filler, dropped), an unknown key or an off-list enum aborts
  naming the path, rows are cut to one per variant, what the decoders check is rebuilt (closes,
  signs, the dollar balance chain, account numbers agreeing), and a leak check refuses an output
  that repeats a source value or a run of four or more of its digits or letters. Its own tests run
  in the gate on hand-written fakes. A replay test feeds a fixture to the real decoder and asserts
  the payload parses under its contract and the identities hold; no stored expected payloads.
- **What a replay cannot catch.** The recent breakages were in the browser, not the decoders: the
  Santander sign-in answer's timing and its two-step page, the Lider blank page shell and
  Turnstile. The captures hold screenshots and page text only, so none of those is replayable. A
  fixture catches decoder drift: a new code or key, a sign or amount format, a null header.
  Follow-up, not built: save the page's HTML on a failed login, so a selector change can be
  replayed.
- **Not covered:** Lider dollar rows (the one capture lists none), the Tibco fallback of the
  dollar account, statement records in `--capture` format. The fixtures were made from the
  laptop's copies, which end 2026-11-13.
- **5.2 not built.** About 394 direct clock reads in 155 files (server 257, ingest 135; another
  105 `datetime('now')` in SQL), so not «few». A seam exists in practice: «today in Chile» is
  `chileCalendarTodayYmd` (188 callers), about 110 call sites are `now` parameters with a default, the
  job queue and the schedulers' ticks take the instant as an argument, and
  `schedulerKernel.test.ts` runs the kernel at a chosen instant with fake timers (55 test files do).
  Optional, small: the five copies of `chileToday()` in ingest's mail commands could be one.

Already in place and left as is: fail-fast throws and boot checks, snapshots that prove
themselves, condition-keyed notifications, the nightly `check:*` server tasks, the usage and
performance log, env flags, health-gated deploy with rollback.

Not doing: canary releases (one user, one server; snapshot + health gate + rollback is the
equivalent); distributed tracing.

## Layer 4 — formal methods: not doing

No TLA+, Lean / Coq or SMT. The one concurrent protocol (job queue and deploy claim) gets the
model-based test of W4.2; design by contract is the fail-fast rule already in force.

## Wave 6 — shrink the prose (layer 7)

After each wave, every rule in AGENTS.md, GUIDELINES.md and `.claude/rules/` that a tool now
decides is cut to one line naming the tool. Judgment keeps only what no tool can decide.
No evals: there is no model in the product to evaluate.

**Status (2026-12-09): done.** The rules a tool decides were all in AGENTS.md; GUIDELINES.md
names no tool by design, and the topic files under `.claude/rules/` mention a check twice, each
already one sentence. AGENTS.md went from 74 277 to 71 984 bytes.

| Was | Tool that decides it | Now |
|---|---|---|
| «Enforced by `check:conventions`»: the list of every pattern flagged (W2.5's `type="number"` sentence among them) | `scripts/check-conventions.mjs` (its header; each failure names the replacement) | one bullet: the script, what it covers by name, the two escape hatches |
| «Dependency guard»: how the import graph is built, what it prints | `scripts/check-deps.mjs` | one bullet: the boundary, cycles only shrink, `--write-baseline` |
| «Typechecker»: why `tsc` is never called directly (W2.5), the six strict flags | `check-conventions.mjs` (package scripts), the four `tsconfig.json` | the wrapper, and the judgment rule for an indexed read |
| «Lint and unused code»: each ESLint rule and its reason, what knip reports, how the SQL row check prepares statements | `eslint.config.js` ×2, `knip.config.ts`, `server/scripts/check-sql-row-shapes.ts` | the commands, and what to do about a hit |

Kept, since no tool decides them: which formatter or helper to use (now its own bullet,
«Currency in code»), the shared formats, the escape hatches and their reasons, the pre-push
budget and the `--no-verify` rule, the on-demand checks. The convention patterns are text
matches, so the number-formatting, i18n and ticker rules keep their prose where they are stated.

## Wave 7 — a replaceable machine

Independent of the other waves; items 1–2 can go first, since sudden failure is the nearer
risk than aging out.

1. **Check what leaves the machine today** (verify, nothing assumed): the database (snapshots
   are on the server's own disk; the copy in iCloud Drive keeps 3 days), the untracked
   `cfraser/` tree (documents, stored parser readings, config files), the Keychain items and
   `.env`. Done when: each has a named copy off the machine and a date.
   **Checked 2026-12-09 (read-only, both machines): nothing has a current copy off the
   server.** Not done; the gaps below are the work.

   | Thing | On the server | Off the server | Finding |
   |---|---|---|---|
   | Database | Live file (106 MB); 45 snapshots on the same disk (3,4 GB), newest the day's last deploy | The iCloud Drive folder holds the last three daily snapshots | **None of the three is uploaded** (each reads «needs upload»; iCloud's last completed sync was 2026-12-04). The account has about 280 MB free and the three files need 317 MB, so the folder cannot fit what retention keeps. No failure is raised: the copy into the folder succeeds, the upload is iCloud's. |
   | Older daily snapshots | `~/Documents/backups/nw-tracker` on the server: one per day 2026-10-30 → 2026-12-02 (1,8 GB), the second-copy folder before it moved to iCloud | None | Same disk; nothing prunes it any more. |
   | `cfraser/` | 2,1 GB, 35 753 files; 1,5 GB of it browser profiles, the rest documents, stored readings, captures, config and logs | The laptop's `cfraser/` (1,4 GB, 17 633 files) | The laptop's tree is the development copy from before the move (2026-10-30) plus what work there touched; it is not a backup of the server's. No job copies the server's tree anywhere; no Time Machine destination on either machine. |
   | Keychain | Ten `nw-tracker-*` items | The laptop has nine of them (no `nw-tracker-17track`), from before the move | Whether the laptop's values are still the current ones is not checked (a clave changed since would differ). No export exists; the passwords are also wherever the owner keeps them. |
   | `.env` | 15 keys | The laptop's `.env` is another file (fewer keys) | No copy of the server's. |
   | `PARSERS.md`, `cfraser/PARSERS-history.md` | The server's `PARSERS.md` is the untrimmed one of 2026-10-27; no history file | Current versions only in the laptop's checkout | The backup folder CLAUDE.md and AGENTS.md name (`~/Documents/backups/nw-tracker/`, also for the squashed migrations) does not exist on the laptop, and on the server holds only database files and `vendor-catalog.json`. |
   | Racional's device passkey, the browser profiles' sessions | In the profiles | — | Bound to the device by design: a restore signs in again (supervised for Racional). Not a gap to close, a step of the rehearsal. |

   To close, in order of what is lost if the disk dies tonight: (a) a second copy of the
   database that really leaves the machine (more iCloud space, or another target; plus a
   check that reads the upload state, since a full account fails silently); (b) a nightly copy
   of `cfraser/` without the browser profiles, captures and logs (about 400 MB) to the same
   place; (c) `.env` and the notes files with it; (d) the Keychain items written down in the
   owner's password manager, with the date; (e) the docs' backup path made true or corrected.

   **(a) built 2026-12-14, first copy stored that day** (unit run, 100,9 MB → 6,4 MB, restore
   proven, read back from Gmail): the daily poll's unit «Database backup
   mail» (`npm run backup:db-mail -w nw-tracker-ingest`, `ingest/src/backup/`) takes the newest
   snapshot (any label; older than 30 h fails the step), `xz -9e` (~106 MB → ~6,6 MB), encrypts
   it with `openssl enc -aes-256-cbc -md sha256 -pbkdf2 -iter 600000` (passphrase: Keychain
   `nw-tracker-db-backup` / `passphrase` on the server, and the owner's password manager), opens
   it again the way the mail says before anything leaves, and writes it with IMAP APPEND into
   the Gmail label `nw-tracker-backups` (no mail sent); the stored attachment is downloaded and
   must hash like the archive; the label keeps one copy per day for 30 days, then one per month
   (the server's retention rule, now in the contracts), older ones moved to Trash. The mail's
   text carries the restore commands and both sha256s. A rerun finds the stored copy and sends
   nothing; a mail past 15 MB is a step notice. Before the first nightly: create the Keychain
   item on the server (and save the passphrase), then a supervised
   `npm run backup:db-mail -w nw-tracker-ingest -- --dry-run` and one real run there. Still open
   under (a): the iCloud folder can go once a few nightly copies are in Gmail; the restore from a
   mail is part of item 2.

   **(c) built 2026-12-14:** the same mail carries a second sealed attachment, a tar of `.env`,
   `PARSERS.md` and every top-level `cfraser/*.json` / `*.md` (config, stored cartola readings,
   notes; under 1 MB), with its own restore commands. (d) the Keychain items in the password
   manager: done by the owner 2026-12-14.

   **(b) built 2026-12-14, waiting for Drive access:** measured on the server that day, the kept
   part of `cfraser/` (no browser profiles, traces, captures, diagnostics, mail cache or logs) is
   5 216 files, 349 MB, 132 MB packed with `xz -6` on all cores in 32 s (`xz -9` on one core:
   22 min, barely smaller: PDFs and photos do not compress); 4,3 MB changed in a day, 22 MB in a
   week. So `backup:cfraser` uploads a sealed full copy weekly and a change set (by sha256, with
   deletions) the other nights to Google Drive, scope `drive.file`, retention as the snapshots
   (ingest-sources.md). Before its first run the owner creates the OAuth client and runs
   `backup:drive-auth` on the server. **First copy 2026-12-14** (nightly run 1941:
   `20261214-221152-cfraser-full.tar`, 5 222 files, 337 MB → 122 MB sealed, restore proven, read
   back from Drive). OAuth project `nw-tracker-backup`, published «In production»; its privacy
   page is crfrsr.io/privacy/.

   **(e) done 2026-12-14:** the docs no longer name `~/Documents/backups/nw-tracker/` as a backup.
   `PARSERS.md` and `cfraser/PARSERS-history.md`: the laptop's current versions copied to the
   server (its untrimmed 2026-10-27 `PARSERS.md` kept as `cfraser/PARSERS.untrimmed-2026-10-27.md`),
   where the nightly mail keeps them; laptop edits are copied there. The squashed migrations: in git
   at the squash commit's parent (`f3d0ed070^`); no folder held them. The pre-scrub history bundle
   the demo notes named was found on neither machine.
2. **Restore rehearsal.** Rebuild the server on another machine from the backups alone and
   write down what was missing. Done when: it serves the latest snapshot and the list of gaps
   is closed.
   **Rehearsed 2026-12-15 on the laptop** (fresh clone of `main` at 9469da17 in
   `../nw-tracker-restore`, `npm ci`, nothing taken from the server or the laptop's own
   `cfraser/`): the newest Gmail backup mail (snapshot `20261214-215909-before-deploy-44749322`)
   and the Drive full copy, downloaded by hand; the passphrase typed from the password manager
   into the laptop's Keychain. Both mail archives decrypt with the mail's own commands and hash
   as the mail states; the `cfraser/` full unpacks to 5 222 files, every one matching its
   manifest's sha256 and size; the config tar's `cfraser/` files equal the full's. Booted with
   `BACKGROUND_JOBS_ENABLED=0 SERVE_CLIENT_DIST=1 PORT=3091`: migrations up to date (410),
   health ok, the client served, the home bundle, accounts and «Needs attention» answer, and
   the document coverage equals the live server's cell for cell (1 976 cells, same state and
   file each); a cartola PDF opens. So the data comes back whole. Gaps found:

   | Gap | What a rebuilt server would lack | Closed 2026-12-15 by |
   |---|---|---|
   | `SERVE_CLIENT_DIST=1` set only in the server's installed plist | No client: the API answers, `/` is 404 | In the tracked `server/com.user.nw-tracker-server.plist` |
   | The tracked plists carried the laptop's paths; the installers copied them as they were, so each machine's copy was edited by hand | Agents that point at a folder and a Node that do not exist | The tracked server and ingest plists are templates (`__REPO_ROOT__`, `__PATH__`) filled by `scripts/agent-plist.sh` from the checkout and this shell's Node, MacPorts first |
   | `INGEST_SCHEDULER_ENABLED` only in the installed plist | No daily or hourly poll, silently | A runbook step (`ingest/switch-schedule.sh to-server` sets it); every reinstall keeps it |
   | `NW_TRACKER_PARALLEL_BANK_SESSIONS` only in the installed ingest plist, and `switch-schedule.sh` copied the tracked plist over it | Bank sessions one after another (also after any reinstall, today) | The ingest installer keeps the run gates (`INGEST_RUN_DRY`, `NW_TRACKER_PARALLEL_*`) of the installed copy; the runbook names the home server's value |
   | `server/data/fintual-goal-map.json` (goal id → account, read by `fintualApiLib.ts`) in no backup | The Fintual API imports | In the config tar when present (`OPTIONAL_CONFIG_FILES`, `dbBackupArchive.ts`) |
   | No restore runbook; the Drive copy carries no instructions and its iteration count is only in its Drive app properties | Time and guesswork on the day | `docs/restore.md` (copies, decrypt, unpack order, manifest check, first boot read-only, agents, Keychain items, supervised sign-ins); the mail's text names it and the Drive folder |
   | Unpack order: the config tar (21:59) and the `cfraser/` full (22:11) overlap; the newer must win | A stale stored reading | In the runbook: config tar, then the full, then its change set |
   | Change-set restore not rehearsed (Drive held only the full) | — | **Open:** repeat steps 3–4 of the runbook once a change set exists |

   The server's installed plists change only when an installer runs there again; nothing in the
   deploy rewrites them.

   Not gaps, steps of a real restore: the Keychain items re-entered from the password manager
   (12 `nw-tracker-*` on the server: 17track, afc, afp-uno, buk, clave-unica, db-backup, gmail,
   google-drive, lider, metlife, racional, santander; `google-drive` by `backup:drive-auth`, which
   needs the OAuth client's id and secret); browser sessions signed in again (Racional's passkey
   supervised); MacPorts poppler / qpdf, `uv sync` and the Scrapling venv; the three agents
   installed. Left out on purpose: `server/data/snapshots-kept/` (181 MB of hand-kept pre-repair
   snapshots from November). The data lost is what happened after the newest snapshot (up to a
   day; most of it the next poll fetches again).
3. **A Docker image for the server and client** (Node, poppler, qpdf pinned), used by Render
   and by whatever gate D1 picks; runnable on the laptop to reproduce a failure.
4. **The Santander login from Linux.** In a virtual machine on the home network, Chrome under
   a display, a supervised login. This settles the largest unknown before any purchase.
5. **Port ingest's macOS ties one at a time,** the ones that are improvements anyway first:
   receipt uploads in the app in place of AirDrop; secrets read from a store that is not only
   the Keychain; schedules that are not only LaunchAgents; then each fetcher, moved when it
   works on Linux while the Mac keeps running the rest.
6. **The Linux home box** (a purchase, the owner's call): the server in the image with its
   database on the box's own disk, ingest beside it. From then on production, CI and the demo
   share one environment, and a later move to the cloud is moving a container plus a login.

## Coverage: every item of the list

| Item | Verdict |
|---|---|
| 1. Types, illegal states, refinement types | W2.1, W3.1, W3.2, W3.3 |
| 1. Refactoring, deep modules, boundaries | In place and tracked elsewhere: `docs/untangle-plan.md`, `check-deps.mjs` |
| 1. Codemods on the syntax tree | W3.5 |
| 1. Deleting dead code and legacy APIs | One-off cleanup merged; untangle F19; kept at zero by W2.2 |
| 2. Type checking | In place (TypeScript 7 strict); tightened in W2.1 |
| 2. Custom lint rules | W2.3, W2.4, W2.5; client rules start running in W1.3 |
| 2. Formatters | Not doing (no Prettier, by choice) |
| 2. Import-boundary and dependency rules | In place (`check-deps.mjs`, the recharts rule once W1.3 runs it) |
| 2. Dead code and unused exports | W2.2 |
| 3. Integration tests | In place (the bulk of the suites) |
| 3. End-to-end tests | W4.5 (spike) |
| 3. Snapshot and golden tests | Golden case files in place; snapshots not doing |
| 3. Property-based testing, fuzzing | W4.1, W4.6 (spike) |
| 3. Model-based, differential, contract tests | W4.2, W4.3; contract tests in place |
| 3. Mutation testing | W4.4 (spike) |
| 4. TLA+, proof assistants, SMT | Not doing; W4.2 stands in |
| 4. Design by contract | In place (fail-fast throws, boot checks) |
| 5. Runtime verification, assertions, invariants | In place |
| 5. Deterministic simulation, record and replay | W5.1, W5.2 |
| 5. Observability, feature flags | In place |
| 5. Canary releases | Not doing |
| 6. CI gates | W1 |
| 6. Hermetic and reproducible builds | In place (`.nvmrc`, lockfile + `npm ci`, `uv sync --frozen`); one image in W7.3, one environment in W7.6 |
| 6. Sandboxed environments | In place (a database clone per fork, `BACKGROUND_JOBS_ENABLED=0` dev servers); CI adds a clean machine |
| 6. Fast test loops | In place (`test:related`, 90 s full run, 6 s pre-push) |
| 6. Evals | Not doing |
| 7. Rules, skills, prompts, review | W6 |

## Where each check runs

| Check | Pre-push (30 s) | CI | On demand |
|---|---|---|---|
| Typecheck ×4, `check:conventions` | yes | yes | |
| ESLint client / server / ingest | if it fits | yes | |
| Vitest ×4, Python tests | | yes | `npm run test` |
| knip, SQL row shapes | | yes | |
| Property tests, queue model | | yes (Vitest) | |
| Browser smoke | | no (8–10 min there) | yes |
| Payload diff, mutation, fuzz | | | yes |

## House rules this plan keeps

No Prettier. No check whose only job is to stop removed code from coming back. Tests use the
synthetic test database and their own fixtures. No personal data in committed fixtures or
workflow files. Subagents on Sonnet unless a step needs more. Pause after each wave.
