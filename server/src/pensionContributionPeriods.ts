/**
 * The payroll month(s) a pension / unemployment / APV contribution pays
 * (`pension_contribution_periods`, migration 223). Written where the contribution is written (the
 * AFP certificate read, the AFC certificate import, the AFP ledger rebuild); a payslip's
 * contributions are the movements whose period is the payslip's month.
 */
import { db } from "./db.js";

const RE_PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;

export function recordContributionPeriods(movementId: number, periods: readonly string[]): void {
  if (periods.length === 0) throw new Error(`contribution periods: movement ${movementId} pays no month`);
  const insert = db.prepare(`INSERT OR IGNORE INTO pension_contribution_periods (movement_id, period_month) VALUES (?, ?)`);
  for (const p of periods) {
    if (!RE_PERIOD.test(p)) throw new Error(`contribution periods: «${p}» is not a YYYY-MM month (movement ${movementId})`);
    insert.run(movementId, p);
  }
}
