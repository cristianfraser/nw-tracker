/**
 * What only the server can hold a payslip read by its columns to: the month's income tax and pension cap, whose
 * figures (UTM, UF, tables) are here. Two amounts exchanged on one side add up, so a tax the pay does not give is the
 * only sign of it. A doubt sends the payslip to its person (`payslipsApply.ts`, `payslipUpload.ts`), whose word settles
 * it: a remote zone's deduction or pay of another month moves the tax too. With no figure for the month there is none.
 */
import type { PayslipForm, PayslipProblem } from "nw-tracker-contracts";
import { monthEndUtcYmd } from "./calendarMonth.js";
import { db } from "./db.js";
import { IGC_TABLE_AT2018_FIRST_TAX_YEAR, iuscTax, pensionCapOnOrBefore } from "./legalParameters.js";
import { iuscTaxableClp, payslipHaberIsTaxable, type ClPayslipLineKind } from "./payslipLineKinds.js";

type Judged = Pick<PayslipForm, "period_month" | "kind" | "taxable_base"> & { lines: readonly (Omit<PayslipForm["lines"][number], "kind"> & { kind: ClPayslipLineKind | null })[] };

/** Room for rounding and for a payroll system's own table. */
const TAX_SLACK = { share: 0.01, pesos: 100 };
/** The cap is the year's, and the UF the payslip uses is of a day the app does not know. */
const CAP_SLACK = 0.04;

export function payslipDoubts({ period_month: month, kind, taxable_base: base, lines }: Judged): PayslipProblem[] {
  if (kind !== "salary" || lines.some((l) => l.kind === null)) return [];
  const taken = (...kinds: ClPayslipLineKind[]) => lines.reduce((s, l) => (l.kind !== null && kinds.includes(l.kind) ? s + l.amount : s), 0);
  const pay = lines.reduce((s, l) => (payslipHaberIsTaxable(l) ? s + l.amount : s), 0);
  const out: PayslipProblem[] = [];

  if (base !== null && base < pay) {
    const uf = (db.prepare(`SELECT clp_per_uf FROM uf_daily WHERE date <= ? AND date >= ? ORDER BY date DESC LIMIT 1`).get(monthEndUtcYmd(month), `${month}-01`) as { clp_per_uf: number } | undefined)?.clp_per_uf;
    const cap = pensionCapOnOrBefore(Number(month.slice(0, 4)));
    if (uf !== undefined && cap !== null && Math.abs(base - cap * uf) > cap * uf * CAP_SLACK) out.push({ code: "taxable_base", items: [] });
  }

  const utm = (db.prepare(`SELECT utm_clp FROM utm_daily WHERE substr(date, 1, 7) = ?`).get(month) as { utm_clp: number } | undefined)?.utm_clp;
  const year = Number(month.slice(0, 4));
  if (utm !== undefined && year + 1 >= IGC_TABLE_AT2018_FIRST_TAX_YEAR && taken("pension") > 0) {
    const taxable = iuscTaxableClp({ taxablePay: pay, pension: taken("pension"), healthPaid: taken("health", "health_additional"), unemployment: taken("unemployment"), taxableBase: base ?? pay });
    const most = iuscTax(taxable, utm, year);
    // An APV lowers the tax or not, by the regime chosen, which the payslip does not say.
    const least = iuscTax(taxable - taken("voluntary_pension"), utm, year);
    const slack = Math.max(TAX_SLACK.pesos, most * TAX_SLACK.share);
    const tax = taken("income_tax");
    if (tax < least - slack || tax > most + slack) out.push({ code: "income_tax", items: [] });
  }
  return out;
}
