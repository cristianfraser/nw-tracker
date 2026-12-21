# Next wave: rounding, tidy-up, push alerts, estate tax, grocery inflation

Plan of 2026-12-18, from a read-only brainstorm of the same day. All five waves are built (2026-12-18; each plan is in `docs/history/` but `push-alerts-plan.md`, whose P4 is the owner's). What stays live here is §3 and §4, the backlog.

Five pieces, each its own wave; one wave at a time, a pause for a «go» between them.

| Wave | What | Size | Plan |
|------|------|------|------|
| R | Money rounding through `roundToCurrency` / `sumStoredIn` | S | §1 below |
| T | Tidy-up: stale plan headers, seven built plans to `docs/history/`, a doubled notification | S–M | §2 below |
| P | Push alerts on the phone and an external heartbeat | S–M | `docs/push-alerts-plan.md` |
| E | US estate-tax exposure on the tax page | M | `docs/history/us-estate-tax-plan.md` |
| G | Personal grocery inflation index against total and food IPC | M–L | `docs/history/grocery-inflation-plan.md` |

Order: R and T first (small, no decisions left), then P (needs the owner's one-time setup: a healthchecks.io check and the ntfy app), then E, then G.

## 1. Wave R — money rounding through the currency helpers

The money-integers wave (migrations 434–441) moved **stored** amounts to whole coins; none of the
~55 `Math.round(x * 100) / 100` sites in `server/src` writes a `_minor` column (they are
computed values: quantity × price, check sums, tax worksheet lines), so it left them. The helper
for them exists: `roundToCurrency(value, code)` (`displayUnits.ts:105`, digits from the
`currencies` row, half up, never −0) and its sum `sumInCurrency`; stored amounts add with
`sumStoredIn`. Half-up on negatives is the repo's rule (`roundToMinor`), so the swap changes digits,
never the direction.

### R1. Peso values rounded to centavos → the currency's coin (behaviour change)

A peso has no centavos, so these values move to whole pesos (each by under $1):

- `accountPosition.ts:91, 151, 157, 245, 278, 333, 351, 406` — `mark_value_clp` and the cuota
  position: `roundToCurrency(x, HOME_CURRENCY)` (the field is pesos by definition).
- `holdingPrices.ts:63` `instrumentNativeValue` — a fund's value: `roundToCurrency(raw, h.quote)`, so
  the quote currency decides the digits (no more «a fund is pesos» assumption; every holding kind
  carries `quote`, `accountProfile.ts:32-34`). `holdingPrices.ts` importing `displayUnits.ts` must
  not add an import cycle (`scripts/check-deps.mjs`). Its JSDoc changes
  («rounded to its quote currency's coin»). Feeds `accountMarkDailyCache.ts:189`,
  `accountMarkClpAtYmd.ts:262`, `accountTodayValue.ts:164`.
- `accountTodayValue.ts:277` — `roundToCurrency(cuotas * px.price, px.currency)`.
- `afpUnoValuation.ts:68` — the AFP mark written to `valuations`: whole pesos from now on. Rows
  already stored keep their centavos (valuations allow decimals); no backfill.
- `fintualGoalNavs.ts:67` — the goal NAV stored as pesos.
- `fintualApplyShared.ts:384` — a key part: same rounding as the value it keys, or the keys stop
  matching (check what reads the joined string before changing it).
- `pensionAccountCertificatesApply.ts:134-135` — `app_pesos` / `diff_clp`.

Effects to expect: every fund / AFP / Fintual mark moves by under a peso, so the in-memory series
rebuild (the mark store keeps quantities, no stale stored cache); `npm run payload-diff` differs by
design on those fields — read the diff and confirm nothing else moved. Tests that pin centavos
(likely `afpUnoCuotasLedger`, `afcPositionCuotaLedger`, `emptyEquityPositionParity`,
`afpPositionImpliedUnits`, `retirementCountrySplit` and others found by grep) get their expected
values rounded, with the reason in the commit.

### R2. Dollar `cents` helpers → one rule (no behaviour change)

Local `cents` / `usdCents` helpers and inline roundings in the US tax and payroll code become
`roundToCurrency(x, "usd")` (`// convention-ok: US tax figures are dollars by law`), sums
`sumInCurrency(values, "usd")`:
`us1040/draft.ts:297`, `us1040/payload.ts:189, 218, 221, 251`, `us1040/dualStatus.ts:75, 80`,
`us1040/filed.ts:161, 166`, `us1040/qualifiedDividendsWorksheet.ts:53, 56`, `usW2.ts:60`,
`usSimulatedPayStub.ts:33`, `usRegimePays.ts:33`, `usLegalParameters.ts:256`, `usBankAccounts.ts:22`,
`payslipChecks.ts:208`, `f22/foreignIncome.ts:160, 232`, `taxFacts/options.ts:38` (its currency is
on the row: use it). `incomeProjection.ts:283` rounds in `p.currency`: `roundToCurrency(x, p.currency)`.
Trace each helper to its callers before writing `"usd"`: `payslipChecks.ts:208` and
`taxFacts/options.ts:38` were not traced; a figure whose currency is on its row reads it from there.
Where one module repeats the call many times, keep a one-line local alias over `roundToCurrency`,
not a second rounding rule.

### R3. A sum of stored amounts → `sumStoredIn`

`paymentProcessorReceipts.ts:597` adds stored receipt amounts then rounds to centavos:
`sumStoredIn(members.map(m => m.amount), r.currency)` — exact, and it throws on an amount that is
not a whole coin instead of hiding it.

### Left alone

Not money: `mortgagePaymentAnalytics.ts:117` (a rate in percent), `groceryProducts.ts:96` (a score),
`us1040/payload.ts:271` (months), `demoData/*` (synthetic prices, UF, fx — not coins). Outside the
server: `client/src/dashboardCardBreakdown.ts:366` (display decimals) and ingest
(`ingest/src/payments/*`, `fintual/wallet*.ts`), which has no `currencies` table to read — see Later.

Check: `cd server && npm run test`, `npm run check:conventions`, `npm run payload-diff`.

## 2. Wave T — tidy-up

### T1. Plan headers that lag the code

Rewrite the status line of each (what is built, what is still open, from the doc's own sections):

- `condition-triage-plan.md` — «Not built» → built (foundation 9d3b7e476, core 4b38fcccc, Activity
  UI 23df5b3db, worker df54e045a, registry 2a0886b96); open: the shadow period
  (`CONDITION_TRIAGE_SEND` off) and the families still rules-only.
- `off-hours-prices-plan.md` (untracked) — «Nothing built» → built (1fa2308fa, 54d5ccdb2,
  6b98239dd); open: Phase 0 observations, other venues.
- `holiday-calendars-plan.md` (untracked) — built (migration 418, d4c7c20c1, 1fb9bc0f5); open: the
  rail-dimming option (b), US/NYSE per-person calendars (verify both).
- `deliveries-plan.md` — «plan only» → D1–D3, eden, detection, D6 built; open: D4 Amazon, D5
  AliExpress, D6's live-API run.
- `money-integers-plan.md` — merged 0a86f7583 and deployed 2026-12-16.
- `card-pays-card-plan.md` — «building» → built (b0bf357dc); verify the cards.md rewrite step and
  that the Lider-only gate in `ccFacturadoFinancingAuto.ts` is gone.
- `market-data-model-plan.md` — «on branch markets-as-data» → merged.
- `santander-promos-calendar-plan.md` — «uncommitted» → committed (a1da9385c); the home-server dry
  run: done or still open (ask).
- `group-reference-value-plan.md` — «uncommitted» → committed (42dc11e27).
- `document-intake-plan.md` — no branch `claude/doc-intake` exists; 8efeb06ea («Inbox: a PDF is filed
  by its content») looks like the work. Check its phases, then re-header.

The untracked plans (off-hours, holiday-calendars, holidays-upstream, flow-conversion, standalone,
one-off-audit) are the owner's working files: edit their headers, commit them only on the owner's word.

### T2. Seven built plans to `docs/history/`

`us-income-regime`, `card-statement-streams`, `card-billing-frame`, `listing-restate`,
`market-data-model`, `santander-promos-calendar`, `group-reference-value` (all `-plan.md`) move with
`git mv`, and every reference is rewritten in the same commit: about 115 sites in code comments,
`AGENTS.md`, `.claude/rules/*.md`, migrations' comments, `ingest/python`, the client and other docs
(skip `.claude/worktrees/`). Done when `git grep -n 'docs/<name>-plan.md'` finds nothing for the
seven. Migration files: their comments change, their SQL does not (a migration is identified by its
filename; editing a comment in an applied migration is harmless but check `check:conventions`).
The rewrite touches files with the owner's uncommitted work (`docs/any-currency-plan.md`,
`client/src/api.ts`, the untracked plans): the commit names its paths (`git commit -- <paths>`) and
leaves that work out; an untracked plan's reference is fixed in the file and left uncommitted.

### T3. One cause, one notification

- **Santander latch.** A latched login raises `bank-login:santander` and the session step's failure
  raises `ingest-unit:nightly:<santander unit>` too (`ingestRunConditions.ts` `settleBankLogins` ~206
  and `raiseIngestUnitFailures` ~62; `everything-attention-plan.md:672-680`). Fix as the plan
  proposed: the step reports `failure: "latched"` (the step schema in the contracts, `runs.ts:245`,
  allows only `"log"` today), which is not a loud failure, so the unit raises nothing; the bank-login
  key carries it. A latched step is no pass either: it must not count toward
  `unitFailureCovered`, so it never resolves an open `ingest-unit` key of that unit. Ingest and
  server change together (one deploy restarts both).
- **Lider flapping.** `lider_state.latched` goes null ~20 h after a Turnstile latch and the null
  resolves `bank-login:lider` (~216-218), so a lasting block notifies every night. Resolve only on a
  run whose Lider outcome is `ok`.

### T4. Memory and loose ends

- Memory notes to correct: `project_money_integers` (done), `project_off_hours_prices` and
  `project_live_day_anchor` (check the position glance and accounts-table day cell for
  `off_hours_delta`), `project_bci_close_check` (2026-11-26 is past: ask the owner the answer, then
  delete or record it).
- `holidays-upstream-contribution-plan.md`: its branch lived in a scratchpad clone that may be gone;
  ask the owner whether to push it upstream or drop the doc.

## 3. Unbuilt items that already have a plan

Named in the brainstorm's backlog; each has its own plan doc, so they are not re-planned here. Open
question for the owner: a wave after G, or Later?

- Flow conversion through one path (any-currency phase D) — `docs/flow-conversion-plan.md`
  (untracked), `docs/any-currency-plan.md` «Remaining work».
- Calendar C3 (utility bills as events), C5 (Racional pending retiros, manual arrivals, tax refund),
  C6b (past months, expected-document dates) — `docs/calendar-plan.md`.
- Deliveries D4 (Amazon), D5 (AliExpress), D6's first live 17TRACK run — `docs/deliveries-plan.md`.
- W6: the stale-series check and the synthesizers — `docs/everything-attention-plan.md`.

## 4. Later (from the brainstorm, not planned)

Kept as candidates; each needs its own plan when picked.

**Bugs and small fixes**
- Export modal months from browser-local time (`client/src/components/export/ExportModal.tsx:15-29`,
  the year list :76): use the Chile day. Same in `client/src/placeholders/placeholderMonthRows.ts`.
- Ingest rounding sites (`ingest/src/payments/*`, `fintual/wallet*.ts`) onto the contracts'
  `roundToMinor` with the currency's digits.
- A pass not yet done: client fetch races on a unit switch, SQL month boundaries (`BETWEEN`).

**Ops**
- Weekly automated restore drill in the gate worktree (decrypt the newest mail, boot read-only,
  `payload-diff` against live).
- Disk-low, battery-health and unexpected-reboot conditions.
- Scraper «succeeded with no data» canary per source (row count, field fill).
- Invariants never notified: AFC balance (S2), MetLife `balance_uf` (S7), AFC last contribution (S9).
- Authenticated envelope for the backup (`age`), auth for non-loopback clients.

**Features on stored data**
- Subscription radar (`merchant_receipt_items`, `recurring_payment_patterns`, card cadence).
- Cuota true cost and prepay saving (`ccInstallmentInterest.ts` on a page) and promo-aware timing
  (`card_promotions`).
- Fx conversion cost vs the month's best day, the mid and the spread (`fx_daily_bid_ask`).
- Spending in UF / IPC-deflated pesos; utility-bill trends and spikes (`utility_bills`).
- Savings rate from payslips (`payslip_advances` has no reader).
- Merchant churn and «new this month».

**Finance**
- APV régimen A vs B optimizer; AFP fund A–E backtest and the 2027 generational fund.
- Monte Carlo and sequence-of-returns stress on `/projections`; FIRE number in UF.
- Forward-looking prepay-vs-invest; refinance alert on market mortgage rates.
- Tax-loss harvesting and Art. 107 timing; W-8BEN / withholding audit; fx exposure view.
- «Ask your finances» chat over the triage SQL MCP; a monthly written summary by mail.

**UX**
- Cmd-K palette over routes, accounts and vendors; installable PWA with the last net worth offline.
- Number provenance on hover (parts, fx rate, price age); a global «updated / sources failing» chip.
- Undo toast after writes; bulk recategorise with «remember for this vendor»; filters in the URL.
- `Modal.tsx` `aria-modal` and focus trap; chart text summaries.
- As-of-date scrubber over the whole app; a two-date «what changed» waterfall (market vs fx vs
  deposits vs debt); iOS widget / Shortcuts.
