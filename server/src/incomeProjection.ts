/**
 * Projected income of the month in progress: the salary declared income regimes (`income_regimes`,
 * `incomeRegimes.ts`) are expected to pay this month and have not paid yet, as ONE simulated payslip
 * per employer (`payslipGroupsForMonth`, `simulatedPayslip.ts`): an employer's regimes paying days
 * of the month (a fixed term to the 7th, an indefinite contract from the 8th) are the segments of
 * one payslip, one item, one net, one pay day. It is an estimate by design, shown apart from the
 * real figures (a dashed segment of the income line, «expected» amounts in the flows tables), for
 * the current month only: past months hold what happened, future months nothing. In a start or end
 * month the payslip pays the days its regimes pay (`regimeDaysPaid`, 30-day payroll month), still
 * expected on the month's pay day (`groupExpectedPayDay`); the matching below compares with that
 * payslip's net and `late` with that day.
 *
 * An employer's projection is replaced by the real money in two steps:
 * - the salary lands in the bank (`net_received`): a checking credit of this month near the
 *   simulated net — within {@link NET_RECEIVED_NAMED_TOLERANCE} when its text names the employer or
 *   reads as a payroll credit, within {@link NET_RECEIVED_ANY_TOLERANCE} whatever its text (a payroll
 *   processor pays under its own name) —, each credit clearing at most one payslip (closest amount
 *   first, then the lower regime id of the regime in force at pay day). The net pay is real income
 *   from then on, so only the payslip's deductions stay projected;
 * - the month's payslip is on file for the employer (`payslipOnFileForRegime` on any of its regimes:
 *   with one employer's payslip expected, any Chilean salary payslip of the month): nothing is
 *   projected any more.
 * Past its pay day with neither, the projection stays and reads `late`.
 *
 * What stays projected: income = the net pay (until received) plus every deduction; expenses = the
 * deductions that are spending; deposits = the payroll savings only (the AFP's 10 %, the
 * unemployment insurance), which no other event records. A voluntary saving (an APV) is projected
 * income but not a projected deposit: its account's own deposit event counts it once it lands.
 *
 * A payslip the month's data cannot simulate (`RegimeSimulationError`) is reported in `errors` once,
 * under the regime in force at pay day, and left out; the rest of the projection stands.
 */
import { activeRegimesForMonth, payslipGroupsForMonth, payslipOnFileForRegime, regimeDisplayName, regimeSalaryPayslipsOfMonth, simulatePayslipGroup } from "./incomeRegimes.js";
import type { RegimeSimulationErrorCode } from "nw-tracker-contracts/dto/incomeRegimes";
import { noteMatchesPayrollEmployer } from "./payrollWorkEarningsLinking.js";
import { RegimeSimulationError, type SimulatedPayslip } from "./simulatedPayslip.js";

// The simulated payslip's types live beside the simulation (one module the store and the projection
// both read without a cycle); they are part of this module's interface.
export type { SimulatedPayslip, SimulatedPayslipLine } from "./simulatedPayslip.js";

/**
 * A credit whose text names the employer (or reads as a payroll credit) clears a regime's net pay
 * when within this share of the simulated net: the estimate's own error (a month's bonus, a
 * different UF or tax) — while a small reimbursement or a mid-month advance from the employer stays
 * far below it.
 */
export const NET_RECEIVED_NAMED_TOLERANCE = 0.2;

/** A credit that names nobody clears a regime's net pay only this close to it (a payroll processor's transfer). */
export const NET_RECEIVED_ANY_TOLERANCE = 0.02;

/** One employer's expected salary of the month in progress (its one payslip), and what of it is still projected (pesos). */
export type IncomeProjectionItem = {
  /** The regime in force at pay day (the payslip's last segment). */
  regime_id: number;
  /** Every regime the payslip pays, in start order. */
  regime_ids: number[];
  employer_name: string;
  /** The employer as a person is shown it (`regimeDisplayName`); matching reads `employer_name`. */
  display_name: string;
  period_month: string;
  expected_on: string;
  /** Past its pay day with no salary credit and no payslip. */
  late: boolean;
  /** The salary credit is in the bank; only the payslip's deductions are still projected. */
  net_received: boolean;
  payslip: SimulatedPayslip;
  /**
   * Still projected: income (net pay unless received, plus every deduction), the gastos part and
   * the deposits part (the payroll savings only; an APV is income, never a projected deposit).
   */
  income: number;
  expenses: number;
  deposits: number;
};

/** An employer's payslip of the month the data cannot simulate, left out of the projection (named by the regime in force at pay day). */
export type IncomeProjectionError = { regime_id: number; employer_name: string; display_name: string; code: RegimeSimulationErrorCode; message: string };

/** The month in progress' projection in pesos: its items and their sums, and the regimes that could not be simulated. */
export type IncomeProjection = {
  period_month: string;
  items: IncomeProjectionItem[];
  income: number;
  expenses: number;
  deposits: number;
  errors: IncomeProjectionError[];
};

/** A checking credit as the projection reads it (the income payload's lines). */
export type ProjectionIncomeLine = { movement_id: number; received_on: string; description: string; amount_clp: number };

/** Which payslip (by its regime in force at pay day) each month's credit pays: greedy, closest amount first, then the lower regime id. */
function assignNetCredits(
  regimes: readonly { id: number; employer_name: string; net: number }[],
  credits: readonly ProjectionIncomeLine[]
): Set<number> {
  const pairs: { regimeId: number; movementId: number; distance: number }[] = [];
  for (const r of regimes) {
    for (const c of credits) {
      const distance = Math.abs(c.amount_clp - r.net);
      const named = noteMatchesPayrollEmployer("", c.description, r.employer_name);
      if (distance <= r.net * NET_RECEIVED_ANY_TOLERANCE || (named && distance <= r.net * NET_RECEIVED_NAMED_TOLERANCE)) {
        pairs.push({ regimeId: r.id, movementId: c.movement_id, distance });
      }
    }
  }
  pairs.sort((a, b) => a.distance - b.distance || a.regimeId - b.regimeId || a.movementId - b.movementId);
  const paid = new Set<number>();
  const used = new Set<number>();
  for (const p of pairs) {
    if (paid.has(p.regimeId) || used.has(p.movementId)) continue;
    paid.add(p.regimeId);
    used.add(p.movementId);
  }
  return paid;
}

/**
 * The projection of the month of `todayYmd`: null when no regime expects a salary this month (or
 * every expected salary's payslip is on file) and none failed to simulate.
 */
export function currentMonthIncomeProjection(
  todayYmd: string,
  incomeLines: readonly ProjectionIncomeLine[]
): IncomeProjection | null {
  const month = todayYmd.slice(0, 7);
  const groups = payslipGroupsForMonth(activeRegimesForMonth(month), month);
  const payslips = regimeSalaryPayslipsOfMonth(month);
  const simulated: { regimes: (typeof groups)[number]["regimes"]; payslip: SimulatedPayslip }[] = [];
  const errors: IncomeProjectionError[] = [];
  for (const group of groups) {
    if (group.regimes.some((r) => payslipOnFileForRegime(r, payslips, groups.length))) continue;
    const inForce = group.regimes.at(-1)!;
    try {
      simulated.push({ regimes: group.regimes, payslip: simulatePayslipGroup(group, month) });
    } catch (e) {
      if (!(e instanceof RegimeSimulationError)) throw e;
      errors.push({ regime_id: inForce.id, employer_name: inForce.employer_name, display_name: regimeDisplayName(inForce), code: e.code, message: e.message });
    }
  }
  const paid = assignNetCredits(
    simulated.map((s) => ({ id: s.regimes.at(-1)!.id, employer_name: s.regimes.at(-1)!.employer_name, net: s.payslip.net })),
    incomeLines.filter((l) => l.received_on.slice(0, 7) === month)
  );
  const items: IncomeProjectionItem[] = simulated.map(({ regimes, payslip }) => {
    const inForce = regimes.at(-1)!;
    const netReceived = paid.has(inForce.id);
    const deposits = payslip.payroll_savings;
    const expenses = payslip.expense_deductions;
    return {
      regime_id: inForce.id,
      regime_ids: regimes.map((r) => r.id),
      employer_name: inForce.employer_name,
      display_name: regimeDisplayName(inForce),
      period_month: month,
      expected_on: payslip.pay_day,
      late: !netReceived && todayYmd > payslip.pay_day,
      net_received: netReceived,
      payslip,
      income: (netReceived ? 0 : payslip.net) + payslip.expense_deductions + payslip.payroll_savings + payslip.voluntary_savings,
      expenses,
      deposits,
    };
  });
  if (items.length === 0 && errors.length === 0) return null;
  return {
    period_month: month,
    items,
    income: items.reduce((s, i) => s + i.income, 0),
    expenses: items.reduce((s, i) => s + i.expenses, 0),
    deposits: items.reduce((s, i) => s + i.deposits, 0),
    errors,
  };
}
