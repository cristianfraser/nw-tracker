/**
 * S10 (docs/invariants.md): a salary payslip whose AFP or AFC line deducted a contribution must have
 * that month credited at the fund (`pension_contribution_periods` on an `afp` / `afc` account). An
 * employer that deducted and never paid in shows nowhere else: the payslip and the fund balance are
 * each right on their own. A section of the nightly ledger integrity check (`ledgerIntegrity.ts`).
 *
 * Judged only where an answer is due and on file:
 * - from the third month after the period (the employer pays by the 13th of the next month, the AFP
 *   prices the credit days later and the certificate read follows; a credit landing later is a
 *   finding that resolves itself);
 * - from the fund's first credited month on file: older months were never read from a certificate.
 *
 * Whether the credit is the right amount is not judged here: a credit is netted with the same day's
 * commissions on the AFP ledger, so its pesos are not the deduction's (the income page's
 * `pension_credited` check compares them for a person).
 */
import { addCalendarMonths } from "nw-tracker-contracts/formats/months";
import { accountProfileOptional } from "./accountProfile.js";
import { db } from "./db.js";
import { minorAmountSql } from "./moneySql.js";

export type ContributionFund = "afp" | "afc";

export type MissingContributionCredit = { fund: ContributionFund; period_month: string; deducted: number };

const LINE_KIND: Record<ContributionFund, string> = { afp: "pension", afc: "unemployment" };

/** First calendar month whose credit a period must show by: the third after it (2026-09 → 2026-12). */
export function contributionCreditDueMonth(periodMonth: string): string {
  return addCalendarMonths(periodMonth, 3);
}

/** The payslip months that deducted a contribution no fund credited, as of `todayYmd`. */
export function missingContributionCredits(todayYmd: string): MissingContributionCredit[] {
  const thisMonth = todayYmd.slice(0, 7);
  const credited: Record<ContributionFund, Set<string>> = { afp: new Set(), afc: new Set() };
  const rows = db
    .prepare(`SELECT p.period_month, m.account_id FROM pension_contribution_periods p JOIN movements m ON m.id = p.movement_id WHERE m.account_id IS NOT NULL`)
    .all() as { period_month: string; account_id: number }[];
  for (const r of rows) {
    const kind = accountProfileOptional(r.account_id)?.kind;
    if (kind === "afp" || kind === "afc") credited[kind].add(r.period_month);
  }

  const out: MissingContributionCredit[] = [];
  for (const fund of ["afp", "afc"] as const) {
    const firstCredited = [...credited[fund]].sort()[0];
    if (firstCredited == null) continue;
    const deducted = db
      .prepare(
        `SELECT w.period_month, SUM(${minorAmountSql("l.amount_minor", "w.liquido_currency")}) AS deducted FROM payroll_work_earnings w JOIN payslip_lines l ON l.payslip_id = w.id
          WHERE w.jurisdiction = 'cl' AND w.earning_type = 'salary' AND l.side = 'descuento' AND l.kind = ?
          GROUP BY w.period_month HAVING SUM(l.amount_minor) > 0 ORDER BY w.period_month`
      )
      .all(LINE_KIND[fund]) as { period_month: string; deducted: number }[];
    for (const d of deducted) {
      if (d.period_month < firstCredited || contributionCreditDueMonth(d.period_month) > thisMonth) continue;
      if (!credited[fund].has(d.period_month)) out.push({ fund, period_month: d.period_month, deducted: d.deducted });
    }
  }
  return out;
}
