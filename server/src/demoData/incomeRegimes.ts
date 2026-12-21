/**
 * The demo person's declared income regime (docs/history/us-income-regime-plan.md, W5): the US W-2 job he
 * holds today, declared as the user declares it on the income page — the employer and its EIN, the
 * first pay period's start, a scheduled pay date of the job (its first), the annual salary in effect
 * today and the job's W-4 and benefit elections — so the income page, the home «Flujos» card and the
 * calendar show the rest of the month's pays as expected income.
 *
 * `checkDemoIncomeRegime` holds the projection to the story: each pay of the month still to come is
 * projected, and its stub equals, to the cent, the one the story's payroll (`usPayroll.ts`) would
 * write that day. A regime projects no bonus, so a pay carrying the story's bonus is compared without
 * it, and the pays after it in the month (whose year to date the bonus moves) are not compared.
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { monthEndUtcYmd } from "nw-tracker-contracts";
import { createIncomeRegime, listIncomeRegimes } from "../incomeRegimes.js";
import { currentMonthIncomeProjection } from "../incomeProjection.js";
import { monthOf, type Person, type UsW2Job, type Ymd } from "./person.js";
import { newUsPayrollYtd, usAnnualSalary, usPayDates, usPayStub } from "./usPayroll.js";

/** The US W-2 job held on `today` (null: none). */
function jobHeldOn(person: Person, today: Ymd): UsW2Job | null {
  const month = monthOf(today);
  return person.usJobs.find((j) => month >= j.from && (j.to == null || month <= j.to)) ?? null;
}

/** Declares the job held today as a US income regime; returns its id (null: no job held). */
export function declareDemoIncomeRegime(person: Person, today: Ymd): number | null {
  const job = jobHeldOn(person, today);
  if (!job) return null;
  const regime = createIncomeRegime({
    jurisdiction: "us",
    employer_name: job.employer,
    employer_rut: job.ein,
    // The first pay period's Monday: the story's stubs pay the two weeks ending five days before the pay date.
    starts_on: addDaysIso(job.firstPayDate, -18),
    ends_on: job.to == null ? null : monthEndUtcYmd(job.to),
    pay_anchor_date: job.firstPayDate,
    base_salary: usAnnualSalary(job, today),
    currency: "usd", // convention-ok: a US W-2 payroll pays dollars
    us_elections: {
      w4_filing_status: job.w4FilingStatus,
      retirement_401k_rate: job.retirement401kRate,
      employer_match_rate: job.employerMatchRate,
      medical: job.medicalUsd,
      dental_vision: job.dentalVisionUsd,
      hsa: job.hsaUsd,
    },
  });
  return regime.id;
}

/** Problems with the declared regime's projection against the story's payroll (none: an empty list). */
export function checkDemoIncomeRegime(person: Person, today: Ymd): string[] {
  const job = jobHeldOn(person, today);
  const declared = listIncomeRegimes().filter((r) => r.jurisdiction === "us");
  if (!job) return declared.length === 0 ? [] : [`income regime: ${declared.length} declared with no US job held`];
  const regime = declared.find((r) => r.employer_rut === job.ein);
  if (!regime || declared.length !== 1) return [`income regime: expected one declared regime for ${job.employer}, found ${declared.length}`];

  // The story's stubs through the month's end, replayed from the first (the year to date carries).
  const month = monthOf(today);
  const ytd = newUsPayrollYtd();
  const ahead = usPayDates(job, monthEndUtcYmd(month))
    .map((date) => usPayStub(job, date, ytd))
    .filter((s) => monthOf(s.payDate) === month && s.payDate > today);

  const projection = currentMonthIncomeProjection(today, []);
  const problems: string[] = [];
  for (const e of projection?.errors ?? []) problems.push(`income regime: ${e.employer_name}: ${e.code} (${e.message})`);
  const items = (projection?.items ?? []).filter((i) => i.regime_id === regime.id);
  const label = (xs: readonly { payDate?: string; expected_on?: string }[]) => xs.map((x) => x.payDate ?? x.expected_on).join(", ");
  if (items.length !== ahead.length || items.some((it, i) => it.expected_on !== ahead[i]!.payDate)) {
    problems.push(`income regime: projects pays [${label(items)}], the story pays [${label(ahead)}] after ${today}`);
    return problems;
  }
  for (const [i, story] of ahead.entries()) {
    const item = items[i]!;
    // The story's bonus is no part of a regime's projection: compare that pay without it, and stop there.
    const gross = Math.round((story.gross - story.bonus) * 100) / 100;
    if (item.gross !== gross) problems.push(`income regime: ${story.payDate} projected gross ${item.gross}, the story's ${gross}`);
    if (story.bonus > 0) break;
    if (item.net !== story.net || item.deductions !== story.deductions) {
      problems.push(`income regime: ${story.payDate} projected net ${item.net} / deductions ${item.deductions}, the story's ${story.net} / ${story.deductions}`);
    }
  }
  return problems;
}
