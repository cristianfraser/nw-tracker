# Income regimes beyond Chile: a US W-2 regime and per-pay-date projections

Status: W1–W5 built (2026-12-01).

## Why

A declared income regime (migration 398, `incomeRegimes.ts`, `simulatedPayslip.ts`,
`incomeProjection.ts`; rules in `.claude/rules/expenses.md` «Income regime and projected income»)
simulates the month in progress' payslip and shows it as expected income until the real salary
lands. It only knows a Chilean salaried job: monthly, paid on the month's last bank day, AFP,
Isapre, gratificación, pesos. The demo person's job today is a US W-2 job in Austin (biweekly
stubs, federal withholding, FICA, 401(k), a cafeteria plan, dollars), so the demo can show no
projection, and neither could a real person working abroad.

## Decisions

1. **A regime describes the job, not the person's tax residency.** Its fields:
   - *arrangement*: `employee` (this plan) or `contractor` (deferred); part-time is a lower salary,
     not a kind of its own;
   - *pay schedule*: when money lands — Chile monthly on the last bank day, or US biweekly from an
     anchor pay date;
   - *payroll jurisdiction*: `cl` | `us` — which simulator computes the deductions and which
     elections the regime carries (AFP, Isapre, gratificación vs W-4, 401(k), cafeteria plan);
   - *currency*: the salary's (pesos for `cl`, dollars for `us`).
2. **Deductions follow the payroll that pays, never the declared tax residency.** Residency
   (`taxResidency.ts`) is a declared date for the yearly F22 / 1040; withholding is what the
   employer's payroll does. The demo's own history shows why: as a Deel contractor (2022-10 →
   2024-03) he was a Chilean resident paid in dollars with nothing withheld, and the residency date
   (2024-04-15) and the first US stub (2024-04-19) only happen to be days apart. Residency may later
   prefill the jurisdiction in the form; it never decides deductions.
3. **An intra-company transfer is two regimes of one employer**, the Chilean one ending the day
   before the US one starts. Salary, currency, cadence, legal entity (RUT vs EIN) and elections all
   change; only the name stays. `sameEmployer` / `payslipGroupsForMonth` already join one
   employer's regimes; a month with a `cl` and a `us` regime of one employer is two payslips (one
   per jurisdiction), never one payslip with two segments.
4. **One US simulator, in `src`.** The demo's stub math (`demoData/usPayroll.ts`: `usPayStub`,
   the year-to-date state) moves to `server/src/usSimulatedPayStub.ts`, pure, taking the regime's
   values instead of a `UsW2Job`; the demo generator calls it. Same pattern as the Chilean
   simulator mirroring `payslipChecks.ts`: the projection and the stubs the demo writes can never
   disagree.

## What exists today (facts the plan builds on)

- `income_regimes` CHECKs `pay_period = 'monthly'`, `pay_day_rule = 'last_business_day'`,
  `contract_type IN ('indefinite','fixed_term')`, and has NOT NULL `gratification` and
  `pension_fund` (migration 398). `income_regime_lines` cascades from it; both carry write-log
  triggers (hook `runIncomeRegimes398`).
- `payroll_work_earnings` already stores US stubs: `jurisdiction` `us`, `pay_period` `biweekly`,
  `pay_date`, `w4_filing_status`, the EIN in `employer_rut` (migration 298); line kinds are
  per jurisdiction (`payslipLineKinds.ts`, `payslipLineKindJurisdiction`).
- `payslipExpenseLines.ts` already classifies a US stub: federal, Social Security and Medicare →
  «Impuestos»; medical, dental, vision → «Salud»; 401(k) and HSA → savings.
- US law lives in `usLegalParameters.ts` (`usTaxYear`, `usPercentageMethodWithholding`,
  `usSupplementalWithholding`, `usSocialSecurityTax`, `usMedicareTax`, `US_PAY_PERIODS_PER_YEAR`).
- The projection (`currentMonthIncomeProjection`) builds one item per employer and month, matches
  the month's checking credits by `amount_clp` only, and treats any monthly Chilean salary payslip
  of the period as «on file» (`regimeSalaryPayslipsOfMonth` filters `jurisdiction = 'cl'`).
  `flowsOverview.ts` converts each item's figures from pesos into the display unit
  (`incomeProjectionInUnit`).

## The model

### Schema (migration 404; 403 is taken by pending arrivals)

`income_regimes` is rebuilt (a CHECK changes), so the migration goes in
`FOREIGN_KEYS_OFF_MIGRATIONS` (`income_regime_lines` references it) and its hook reinstalls the
write-log triggers of both tables (`reinstallTableTriggersInOrder`):

- `jurisdiction TEXT NOT NULL DEFAULT 'cl' CHECK (jurisdiction IN ('cl','us'))`;
- `pay_period` allows `monthly` | `biweekly`; `pay_day_rule` allows `last_business_day` |
  `anchor`; new `pay_anchor_date` (an ISO day, required with `anchor`, null otherwise);
- CHECKs per jurisdiction: `cl` = monthly + last business day, `contract_type`, `gratification`
  and `pension_fund` required, currency pesos; `us` = biweekly + anchor, those three null,
  currency dollars, `health_plan_*` null;
- the US elections in their own table, one row per `us` regime (`income_regime_us_elections`,
  cascade): `w4_filing_status` (`single` | `married_jointly`), `retirement_401k_rate`,
  `employer_match_rate`, and per pay period `medical`, `dental_vision`, `hsa` (amounts in the
  regime's currency). Its own table keeps the Chilean columns from growing US nulls, and it is
  where later elections (Roth 401(k), FSA, state withholding) go.
- `base_salary` stays the salary: monthly for `cl`, **annual** for `us` (the stub divides by the
  periods per year, as the employer's payroll does). The column comment says so; readers branch on
  the jurisdiction, never on the amount.

`income_regime_lines` stays Chilean for now (`us` regimes have none; the store refuses them).

### The US simulator (`server/src/usSimulatedPayStub.ts`)

Pure: `simulateUsPayStub({ payDate, frequency, annualSalary, supplemental, elections: { w4,
retirement401kRate, employerMatchRate, medical, dentalVision, hsa }, ytd })` → the stub (lines with
their US kinds, gross, deductions, net) and the year to date after it; the arithmetic the demo's
`usPayStub` had, rounded to the cent. `supplemental` is the check's bonus amount: the demo passes
its March bonus, a regime passes 0 until bonuses are in scope (see Deferred).

**Year to date** is read, not carried: `usPayrollYtdOnFile(ein, payDate)` (`usPayStubsOnFile.ts`,
the stub loader the 1040 draft also reads) sums the employer's US stubs on file earlier in the pay
date's year by the W-2 rule's roles (`usStubWageParts`, `usW2.ts`; `usPayrollYtdFromStubs`): FICA
wages = gross − cafeteria, supplemental = supplemental pay plus any regular shortfall the pre-tax
deductions left, deferrals = pre-tax and Roth 401(k). The projection adds the stubs it simulated
earlier in the same month. Without it the Social Security wage cap and the 401(k) limit would be
wrong late in the year.

### Pay dates

`anchor` + every 14 days. A pay date falling on a US bank holiday is paid the business day
before. **Open question:** the demo uses the NYSE calendar (`isNyseTradingDay`), which differs from
the Federal Reserve's (Columbus Day and Veterans Day banks close, the market opens; Good Friday the
reverse). Proposal: add the Federal Reserve holidays to `marketHolidays.ts` as their own list and
use it here and in the demo.

### Projection per pay date

`currentMonthIncomeProjection` builds items per **expected pay**, not per employer-month:

- `cl` regimes: unchanged — one payslip per employer and month.
- `us` regimes: one item per pay date in the month (two or three), each its own stub.
- An item carries its `currency` and every figure in it; the sums leave the pesos-only shape and
  `flowsOverview.ts` converts each item from its own currency at today's rate
  (`incomeLineLegs` with `amount_usd` for a dollar item).
- **Net received:** a dollar item matches the month's credits held in dollars — the income
  line's `native` amount when its currency is the item's (`flowsCheckingInflows.ts`), never the
  converted `amount_usd` — on or after its pay date − 2 days, with the same
  tolerances (±20 % naming the employer or reading as payroll, ±2 % otherwise), each credit
  clearing one item.
- **On file:** a US stub of the same employer whose `pay_date` is the item's pay date (± 3 days),
  per item. The Chilean rule («any monthly salary payslip of the month when one group is
  expected») stays for `cl` only.
- **Late:** past its own pay date with neither.
- New simulation error codes: `no_us_tax_year` (the pay date's year is not in `US_TAX_YEARS`).

The overview contract adds `pay_date` (= `expected_on`) and `currency` to each
`income_projection.salaries[]` entry; `segments` / `days_paid` are null on a `us` item. Added
fields only, so no `API_VERSION` bump unless the pesos-only sums are removed from the DTO (they
are internal today; check before W3).

### Store, routes, form

- `validateIncomeRegimeInput` branches on `jurisdiction`; requests become a discriminated union
  (`server/contracts/src/requests/incomeRegimes.ts`).
- `GET /api/income/regimes` shows a `us` regime with its month's simulated stubs (a list, one per
  pay date); `POST /simulate` previews the same.
- The client form (`client/src/incomeRegimeForm.ts`) picks the jurisdiction first and shows that
  jurisdiction's fields; i18n keys in `master.json` (both languages), dollar amounts through
  `formatMoney`.
- `regimePrefillFromLatestPayslip` stays Chilean (a US prefill is deferred).

### Demo

The generator declares the US job as a regime after the payslips are written: annual salary in
effect today (`usAnnualSalary`), anchor `firstPayDate`, the job's W-4 and elections. A new
invariant: each pay date of the month after `today` is projected, and its stub equals, to the
cent, the stub the demo's own schedule would write on that day. Past ones are on file, so they
are not projected. The Chilean jobs stay undeclared (they ended), so the demo has one employer in
the projection, as decided.

## Waves

1. **W1 — simulator extraction. Built.** `usSimulatedPayStub.ts` (`simulateUsPayStub`,
   `usPayrollYtdFromStubs`), `usPayStubsOnFile.ts` (`loadUsPayStubsOfYear`, moved out of the 1040
   draft, and `usPayrollYtdOnFile`); `demoData/usPayroll.ts` calls the simulator. The rebuilt demo's
   US stubs (623 lines: labels, kinds, amounts) are identical to the build before; tests
   `usSimulatedPayStub.test.ts` (the year to date read back equals the one carried, through the
   wage base and the 401(k) limit) and `usPayStubsOnFile.test.ts` (by EIN, from stubs written
   through `employment.payslips`).
2. **W2 — schema and store. Built.** Migration 404 (rebuild with foreign keys off, write-log
   triggers reinstalled by `migrationHooks/incomeRegimeJurisdiction404.ts`) and
   `income_regime_us_elections`; the store's union types (`ClIncomeRegime` | `UsIncomeRegime`),
   `validateUsRegime` (dollars, an EIN normalized to «NN-NNNNNNN», the anchor on the regime's days,
   the elections' ranges); request schemas and DTO discriminated on `jurisdiction`, required, so
   `API_VERSION` is 3; the employer rule per jurisdiction (a RUT and an EIN under one name are a
   transfer). Until W3 the grouping, simulation, projection, calendar and prefill read Chilean
   regimes only and a US regime's view carries no simulation; until W4 the client lists Chilean
   regimes only. Rehearsed on a demo build at migration 403 with a stored Chilean regime and a
   line: carried with its id and timestamp, `foreign_key_check` clean.
3. **W3 — projection. Built.** `usBankCalendar.ts` (the Federal Reserve's holidays by rule,
   `usPayDateOn`, `usBiweeklyPayDates`; the demo's stubs moved onto it, so Good Friday is now a pay
   day and Christmas 2026 is paid on the 24th), `usRegimePays.ts` (a regime's pays of a month, on
   file within 3 days or simulated from the year to date), `incomeProjection.ts` items per pay in
   their own currency (no projection-level sums), credits matched in their own currency from the
   pay date − 2 days, `no_us_tax_year`; the overview converts each item (DTO v5) and the calendar
   shows each pay (v3); a US regime's view lists its month's `us_pays`. Tests: the calendar rules,
   two pays of July 2025 (July 4 landing on the 3rd), a dollar credit clearing one and a peso
   credit not, a stub on file, a year the law table lacks beside a Chilean payslip. Not built: a
   month with three pays and the transfer month are covered by the rules, not by their own test;
   the overview's conversion of a dollar item has no test of its own (the payload reads the real
   today, and the law table ends in 2026).
4. **W4 — client. Built.** The dialog's payroll picker and US fields (`incomeRegimeForm.ts`:
   `withJurisdiction`, the US body with rates as fractions, the US fields a server message names),
   the tile listing every regime with a US one's pays (`UsRegimePaysView`), i18n in both languages;
   tested in `incomeRegimeForm.test.ts` and in the browser on a copy of the demo build (declared,
   previewed, saved, edited back; the overview's two December pays). The home flows card reads the
   expected figures as before.
   **Review fixes (independent review of W1–W3):** a credit is the pay of its own date first (one
   regime's pays can net the same); a pay landing in the month before the regime's start (a holiday
   on the start) is projected (no days gate for US regimes); a stub dated across New Year still
   counts as on file; the anchor hint says the scheduled date. Left as is: one malformed US stub on
   file fails the projection whole (fail fast, the project's rule), and the demo's pay dates now
   include a pay scheduled just after the build day that lands on or before it (money that landed).
5. **W5 — demo. Built.** `demoData/incomeRegimes.ts`: the job held today declared through the
   store; `checkDemoIncomeRegime` in the invariants replays the story's stubs and holds each pay
   after `today` in the month to the story's gross, net and deductions (a bonus pay on its regular
   gross only, the month's later pays then skipped). Built for 2026-12-01 (the 11th and the 24th
   projected); a synthetic build dated 2026-03-04 (the 13th carrying the bonus) raised nothing from
   the check (that build fails two US-card checks of its own, a past-date build's, unrelated).
   `US_TAX_YEARS` lists 2027 (added 2026-12-01 from Rev. Proc. 2026-35, SSA's 2027 determinations,
   Notice 2026-66 and Rev. Proc. 2026-24; the withholding standard deduction provisional until
   Pub. 15-T (2027) is out). Each year needs the same before January 1.

W1 stands alone and can go first; W2 → W3 → W4 in order; W5 needs W3.

## Deferred

- Contractor regimes (an invoice, no deductions; the Deel years).
- Bonuses and supplemental pay in a projected stub (the demo's March bonus would be missed in that
  month's projection until then).
- Semi-monthly schedules, state income tax (Texas has none), Roth 401(k), FSA.
- Prefilling a US regime from the newest US stub, and pre-selecting the jurisdiction from the
  declared tax residency.

## Questions for the user

1. The US bank-holiday calendar for pay dates: add the Federal Reserve list (proposed), or keep
   the NYSE calendar as the demo does?
2. Is the annual salary the right figure to declare for `us` (what the offer letter states), or do
   you want the per-period amount?
3. Should the March bonus be in scope for W3 (one bonus line per year, in a named month), so the
   demo's March projection is right?
