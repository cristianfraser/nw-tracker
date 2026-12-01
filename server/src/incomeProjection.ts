/**
 * Projected income of the month in progress: the salary a declared income regime (`income_regimes`,
 * `incomeRegimes.ts`) is expected to pay this month and has not paid yet, as a simulated payslip
 * (`simulatedPayslip.ts`). It is an estimate by design, shown apart from the real figures (a dashed
 * segment of the income line, «expected» amounts in the flows tables), for the current month only:
 * past months hold what happened, future months nothing.
 *
 * A regime's projection is replaced by the real money in two steps:
 * - the salary lands in the bank (`net_received`): a checking credit of this month near the
 *   simulated net — within {@link NET_RECEIVED_NAMED_TOLERANCE} when its text names the employer or
 *   reads as a payroll credit, within {@link NET_RECEIVED_ANY_TOLERANCE} whatever its text (a payroll
 *   processor pays under its own name) —, each credit clearing at most one regime (closest amount
 *   first, then the lower regime id). The net pay is real income from then on, so only the
 *   payslip's deductions stay projected;
 * - the month's payslip is on file for the regime (`payslipOnFileForRegime`: with one regime active,
 *   any Chilean salary payslip of the month): nothing is projected any more.
 * Past its pay day with neither, the projection stays and reads `late`.
 *
 * What stays projected: income = the net pay (until received) plus every deduction; expenses = the
 * deductions that are spending; deposits = the payroll savings only (the AFP's 10 %, the
 * unemployment insurance), which no other event records. A voluntary saving (an APV) is projected
 * income but not a projected deposit: its account's own deposit event counts it once it lands.
 *
 * A regime the month's data cannot simulate (`RegimeSimulationError`) is reported in `errors` and
 * left out; the rest of the projection stands.
 */
import { activeRegimesForMonth, expectedPayDay, payslipOnFileForRegime, regimeSalaryPayslipsOfMonth, simulateRegimePayslip } from "./incomeRegimes.js";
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

/** One regime's expected salary of the month in progress, and what of it is still projected (pesos). */
export type IncomeProjectionItem = {
  regime_id: number;
  employer_name: string;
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

/** A regime of the month the data cannot simulate, left out of the projection. */
export type IncomeProjectionError = { regime_id: number; employer_name: string; code: RegimeSimulationErrorCode; message: string };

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

/** Which regime (by id) each month's credit pays: greedy, closest amount first, then the lower regime id. */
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
  const payDay = expectedPayDay(month);
  const active = activeRegimesForMonth(month);
  const payslips = regimeSalaryPayslipsOfMonth(month);
  const simulated: { regime: (typeof active)[number]; payslip: SimulatedPayslip }[] = [];
  const errors: IncomeProjectionError[] = [];
  for (const regime of active) {
    if (payslipOnFileForRegime(regime, payslips, active.length)) continue;
    try {
      simulated.push({ regime, payslip: simulateRegimePayslip(regime, month) });
    } catch (e) {
      if (!(e instanceof RegimeSimulationError)) throw e;
      errors.push({ regime_id: regime.id, employer_name: regime.employer_name, code: e.code, message: e.message });
    }
  }
  const paid = assignNetCredits(
    simulated.map((s) => ({ id: s.regime.id, employer_name: s.regime.employer_name, net: s.payslip.net })),
    incomeLines.filter((l) => l.received_on.slice(0, 7) === month)
  );
  const items: IncomeProjectionItem[] = simulated.map(({ regime, payslip }) => {
    const netReceived = paid.has(regime.id);
    const deposits = payslip.payroll_savings;
    const expenses = payslip.expense_deductions;
    return {
      regime_id: regime.id,
      employer_name: regime.employer_name,
      period_month: month,
      expected_on: payDay,
      late: !netReceived && todayYmd > payDay,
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
