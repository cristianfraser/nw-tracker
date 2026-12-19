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
 *
 * **A US W-2 regime projects each pay date** (docs/history/us-income-regime-plan.md, W3; `usRegimePays.ts`):
 * one item per biweekly pay landing in the month that no stub on file is, its stub simulated in the
 * regime's currency (dollars). The same two steps replace it, per pay: a credit held in its currency
 * (the income line's own dollars, never a converted amount) on or after its pay date − {@link
 * US_NET_RECEIVED_EARLY_DAYS} days, within the same tolerances; or the stub on file. Its deductions
 * split as a real stub's (`payslipExpenseLines.ts`): taxes and health premiums are expenses, the
 * 401(k) and HSA deferrals the deposits. A regime whose pay falls in a year the US law table does
 * not list is reported in `errors` once.
 *
 * Each item states its figures in its own currency; the flows overview converts each one.
 */
import { roundToCurrency } from "./displayUnits.js";
import { addDaysIso } from "nw-tracker-contracts";
import { isHomeCurrency } from "nw-tracker-contracts/dto/apiConstants";
import { activeRegimesForMonth, isClRegime, listIncomeRegimes, payslipGroupsForMonth, payslipOnFileForRegime, regimeDisplayName, regimeSalaryPayslipsOfMonth, simulatePayslipGroup } from "./incomeRegimes.js";
import type { RegimeSimulationErrorCode } from "nw-tracker-contracts/dto/incomeRegimes";
import { noteMatchesPayrollEmployer } from "./payrollWorkEarningsLinking.js";
import { RegimeSimulationError, type SimulatedPayslip } from "./simulatedPayslip.js";
import { usRegimePaysOfMonth, usStubDeductionParts } from "./usRegimePays.js";
import type { SimulatedUsPayStub } from "./usSimulatedPayStub.js";

// The simulated payslip's types live beside the simulation (one module the store and the projection
// both read without a cycle); they are part of this module's interface.
export type { SimulatedPayslip } from "./simulatedPayslip.js";

/**
 * A credit whose text names the employer (or reads as a payroll credit) clears a regime's net pay
 * when within this share of the simulated net: the estimate's own error (a month's bonus, a
 * different UF or tax) — while a small reimbursement or a mid-month advance from the employer stays
 * far below it.
 */
export const NET_RECEIVED_NAMED_TOLERANCE = 0.2;

/** A credit that names nobody clears a regime's net pay only this close to it (a payroll processor's transfer). */
export const NET_RECEIVED_ANY_TOLERANCE = 0.02;

/** A US pay's credit counts from this many days before its pay date (a direct deposit landing early). */
export const US_NET_RECEIVED_EARLY_DAYS = 2;

type ProjectionItemCommon = {
  /** The regime in force at pay day (a Chilean payslip's last segment; a US pay's regime). */
  regime_id: number;
  /** Every regime the payslip pays, in start order (a US pay: its regime). */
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
  /** The credit that paid the net: its movement, its day and its amount in `currency` (null while `net_received` is false). */
  received: { movement_id: number; on: string; amount: { value: number; currency: string } } | null;
  /** The currency every figure of the item is in (the regime's). */
  currency: string;
  gross: number;
  deductions: number;
  net: number;
  /**
   * Still projected: income (net pay unless received, plus every deduction), the gastos part and
   * the deposits part (the payroll savings only; an APV is income, never a projected deposit).
   */
  income: number;
  expenses: number;
  deposits: number;
};

/** One employer's expected Chilean payslip of the month in progress. */
export type ClIncomeProjectionItem = ProjectionItemCommon & { jurisdiction: "cl"; payslip: SimulatedPayslip };
/** One expected pay of a US W-2 regime in the month in progress. */
export type UsIncomeProjectionItem = ProjectionItemCommon & { jurisdiction: "us"; stub: SimulatedUsPayStub };
export type IncomeProjectionItem = ClIncomeProjectionItem | UsIncomeProjectionItem;

/** An employer's payslip of the month the data cannot simulate, left out of the projection (named by the regime in force at pay day). */
export type IncomeProjectionError = { regime_id: number; employer_name: string; display_name: string; code: RegimeSimulationErrorCode; message: string };

/** The month in progress' projection: its items, each in its own currency, and the regimes that could not be simulated. */
export type IncomeProjection = {
  period_month: string;
  items: IncomeProjectionItem[];
  errors: IncomeProjectionError[];
};

/** A checking credit as the projection reads it (the income payload's lines). */
export type ProjectionIncomeLine = {
  movement_id: number;
  received_on: string;
  description: string;
  amount_clp: number;
  /** The credit's own dollars on a dollar account; null for a peso credit. */
  amount_usd: number | null;
  /** A credit in a third currency: its own amount. */
  native?: { currency: string; amount: number };
};

/** The credit's own amount in `currency`, or null when the credit is not held in it (never a converted amount). */
function creditAmountIn(line: ProjectionIncomeLine, currency: string): number | null {
  if (isHomeCurrency(currency)) return line.amount_usd == null && line.native == null ? line.amount_clp : null;
  if (line.native) return line.native.currency === currency ? line.native.amount : null;
  return currency === "usd" ? line.amount_usd : null; // convention-ok: an income line carries a dollar account's own dollars in amount_usd
}

type NetToMatch = {
  key: string;
  order: number;
  employer_name: string;
  net: number;
  currency: string;
  from: string | null;
  /** A US pay's date: a credit nearer it in days is its pay before an earlier pay of the same regime. Null for a Chilean payslip. */
  pay_date: string | null;
};

const DAY_MS = 86_400_000;

/**
 * Which credit pays each item (by key), of the month's credits: greedy, nearest a US pay's date first (one regime's
 * pays share a net, so the date tells them apart; 0 for a Chilean payslip), then the closest amount,
 * then the item's order.
 */
function assignNetCredits(
  items: readonly NetToMatch[],
  credits: readonly ProjectionIncomeLine[]
): Map<string, { movement_id: number; on: string; amount: { value: number; currency: string } }> {
  const pairs: { key: string; order: number; movementId: number; on: string; amount: { value: number; currency: string }; distance: number; days: number }[] = [];
  for (const it of items) {
    for (const c of credits) {
      if (it.from != null && c.received_on < it.from) continue;
      const amount = creditAmountIn(c, it.currency);
      if (amount == null) continue;
      const distance = Math.abs(amount - it.net);
      const named = noteMatchesPayrollEmployer("", c.description, it.employer_name);
      if (distance <= it.net * NET_RECEIVED_ANY_TOLERANCE || (named && distance <= it.net * NET_RECEIVED_NAMED_TOLERANCE)) {
        const days = it.pay_date == null ? 0 : Math.abs(Date.parse(c.received_on) - Date.parse(it.pay_date)) / DAY_MS;
        pairs.push({ key: it.key, order: it.order, movementId: c.movement_id, on: c.received_on, amount: { value: amount, currency: it.currency }, distance, days });
      }
    }
  }
  pairs.sort((a, b) => a.days - b.days || a.distance - b.distance || a.order - b.order || a.movementId - b.movementId);
  const paid = new Map<string, { movement_id: number; on: string; amount: { value: number; currency: string } }>();
  const used = new Set<number>();
  for (const p of pairs) {
    if (paid.has(p.key) || used.has(p.movementId)) continue;
    paid.set(p.key, { movement_id: p.movementId, on: p.on, amount: p.amount });
    used.add(p.movementId);
  }
  return paid;
}

type Pending =
  | { jurisdiction: "cl"; regimes: { id: number; employer_name: string; short_name: string | null }[]; currency: string; payslip: SimulatedPayslip }
  | { jurisdiction: "us"; regime: { id: number; employer_name: string; short_name: string | null }; currency: string; stub: SimulatedUsPayStub };

/**
 * The projection of the month of `todayYmd`: null when no regime expects a salary this month (or
 * every expected salary is on file) and none failed to simulate.
 */
export function currentMonthIncomeProjection(todayYmd: string, incomeLines: readonly ProjectionIncomeLine[]): IncomeProjection | null {
  const month = todayYmd.slice(0, 7);
  const pending: Pending[] = [];
  const errors: IncomeProjectionError[] = [];

  // Chilean regimes: one payslip per employer and month.
  const groups = payslipGroupsForMonth(activeRegimesForMonth(month), month);
  const payslips = regimeSalaryPayslipsOfMonth(month);
  for (const group of groups) {
    if (group.regimes.some((r) => payslipOnFileForRegime(r, payslips, groups.length))) continue;
    const inForce = group.regimes.at(-1)!;
    try {
      pending.push({ jurisdiction: "cl", regimes: group.regimes, currency: inForce.currency, payslip: simulatePayslipGroup(group, month) });
    } catch (e) {
      if (!(e instanceof RegimeSimulationError)) throw e;
      errors.push({ regime_id: inForce.id, employer_name: inForce.employer_name, display_name: regimeDisplayName(inForce), code: e.code, message: e.message });
    }
  }

  // US regimes: one item per pay date landing in the month and not on file.
  for (const regime of listIncomeRegimes()) {
    // No days gate: a pay scheduled on the start may land in the month before it (a holiday).
    if (isClRegime(regime)) continue;
    try {
      for (const pay of usRegimePaysOfMonth(regime, month)) {
        if (!pay.on_file) pending.push({ jurisdiction: "us", regime, currency: regime.currency, stub: pay.stub });
      }
    } catch (e) {
      if (!(e instanceof RegimeSimulationError)) throw e;
      errors.push({ regime_id: regime.id, employer_name: regime.employer_name, display_name: regimeDisplayName(regime), code: e.code, message: e.message });
    }
  }

  const keyOf = (p: Pending) => (p.jurisdiction === "cl" ? `cl|${p.regimes.at(-1)!.id}` : `us|${p.regime.id}|${p.stub.payDate}`);
  const regimeIdOf = (p: Pending) => (p.jurisdiction === "cl" ? p.regimes.at(-1)!.id : p.regime.id);
  const paid = assignNetCredits(
    pending.map((p) => ({
      key: keyOf(p),
      order: regimeIdOf(p),
      employer_name: p.jurisdiction === "cl" ? p.regimes.at(-1)!.employer_name : p.regime.employer_name,
      net: p.jurisdiction === "cl" ? p.payslip.net : p.stub.net,
      currency: p.currency,
      from: p.jurisdiction === "cl" ? null : addDaysIso(p.stub.payDate, -US_NET_RECEIVED_EARLY_DAYS),
      pay_date: p.jurisdiction === "cl" ? null : p.stub.payDate,
    })),
    incomeLines.filter((l) => l.received_on.slice(0, 7) === month)
  );

  const items: IncomeProjectionItem[] = pending.map((p): IncomeProjectionItem => {
    const received = paid.get(keyOf(p)) ?? null;
    const netReceived = received != null;
    if (p.jurisdiction === "cl") {
      const inForce = p.regimes.at(-1)!;
      const { payslip } = p;
      return {
        jurisdiction: "cl",
        regime_id: inForce.id,
        regime_ids: p.regimes.map((r) => r.id),
        employer_name: inForce.employer_name,
        display_name: regimeDisplayName(inForce),
        period_month: month,
        expected_on: payslip.pay_day,
        late: !netReceived && todayYmd > payslip.pay_day,
        net_received: netReceived,
        received,
        currency: p.currency,
        gross: payslip.gross,
        deductions: payslip.deductions,
        net: payslip.net,
        income: (netReceived ? 0 : payslip.net) + payslip.expense_deductions + payslip.payroll_savings + payslip.voluntary_savings,
        expenses: payslip.expense_deductions,
        deposits: payslip.payroll_savings,
        payslip,
      };
    }
    const { stub } = p;
    const parts = usStubDeductionParts(stub);
    return {
      jurisdiction: "us",
      regime_id: p.regime.id,
      regime_ids: [p.regime.id],
      employer_name: p.regime.employer_name,
      display_name: regimeDisplayName(p.regime),
      period_month: month,
      expected_on: stub.payDate,
      late: !netReceived && todayYmd > stub.payDate,
      net_received: netReceived,
      received,
      currency: p.currency,
      gross: stub.gross,
      deductions: stub.deductions,
      net: stub.net,
      income: roundToCurrency((netReceived ? 0 : stub.net) + stub.deductions, p.currency),
      expenses: parts.expenses,
      deposits: parts.savings,
      stub,
    };
  });
  items.sort((a, b) => a.expected_on.localeCompare(b.expected_on) || a.regime_id - b.regime_id);
  if (items.length === 0 && errors.length === 0) return null;
  return { period_month: month, items, errors };
}
