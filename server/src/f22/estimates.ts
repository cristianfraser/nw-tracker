/**
 * Estimates, from the ledger, of the F22 codes third parties report in March (DJ 1894 fund
 * redemptions, DJ 1898 / Certificado N°20 mortgage interest) — used by the draft only for a year
 * with neither a filed form nor informed DJs (the open year, or one never filed). Amounts are
 * «actualizados» to December with the SII year-end factor of their month (one decimal, ≥ 0).
 *
 * Fund redemptions (codes 155 / 1869, losses 169): the Fintual goals outside APV
 * (`fund_series_key` fintual_cert_*, not apv_*), FIFO as Fintual computes it, each lot's cost
 * reajustado by the official IPC from the month before the purchase to the month before the
 * redemption. Checked against DJ 1894 for one year: the redemptions equal the redeemed plus the reinvested
 * amounts Fintual reported, and the gain came within 1% of the reported one.
 *
 * Mortgage interest (codes 750 / 751): every `loan_payments` loan row's interest, prepayments
 * included (interest effectively paid). One year came within 2% of what the lender reported.
 */
import { db } from "../db.js";
import { FINTUAL_NAMED_GOAL_IMPORT_KEY_PREFIX } from "../fintualNamedGoals.js";
import { wholeYearWindow, windowWithinYear, type DateWindow } from "../dateWindow.js";
import { ipcReajuste, monthBeforeYmd } from "../siiOfficialIpc.js";
import { fundDisposalFacts, fundLotAccounts } from "../taxFacts/disposals.js";
import { loanPaymentFacts } from "../taxFacts/loans.js";

type Pct = (fromMonth: string, toMonth: string) => number;

function yearEndPct(): { pct: Pct; toMonth: (incomeYear: number) => string } {
  const ipc = ipcReajuste({ round: true, floorAtZero: true });
  return { pct: ipc.pct, toMonth: (y) => ipc.december(y).toMonth };
}

/** One redemption of the estimate: its proceeds, its FIFO cost reajustado and the result actualizado to December. */
export type FundRedemption = { date: string; accountName: string; proceedsClp: number; costClp: number; resultClp: number };

export type FundRedemptionEstimate = { redemptionsClp: number; gainClp: number; lossClp: number; redemptions: FundRedemption[] };

/** The series of the Fintual goals outside APV (`fintual_goals`): the fund redemptions DJ 1894 reports (APV redemptions are not). */
function nonApvGoalSeriesKeys(): Set<string> {
  return new Set((db.prepare(`SELECT series_key FROM fintual_goals WHERE apv = 0`).all() as { series_key: string }[]).map((r) => r.series_key));
}

/** A goal known only from its mails (`fintualNamedGoals.ts`) that moved money in the window: no fund, no cuotas, so no estimate. */
export type FundGoalNotEstimated = { accountId: number; accountName: string; firstDay: string };

/**
 * The goals the estimate cannot cover until they are declared: nothing states their fund, so not
 * even whether DJ 1894 reports them. Stated beside the estimate, never left out in silence.
 */
export function fundGoalsNotEstimated(incomeYear: number, window: DateWindow = wholeYearWindow(incomeYear)): FundGoalNotEstimated[] {
  const inYear = windowWithinYear(incomeYear, window);
  if (!inYear) return [];
  return (
    db
      .prepare(
        `SELECT a.id AS accountId, a.name AS accountName, MIN(substr(m.occurred_on, 1, 10)) AS firstDay
         FROM fintual_named_goals g
         JOIN accounts a ON a.id = g.account_id AND a.import_key LIKE '${FINTUAL_NAMED_GOAL_IMPORT_KEY_PREFIX}%'
         JOIN movements m ON a.id IN (m.account_id, m.from_account_id, m.to_account_id)
         WHERE substr(m.occurred_on, 1, 10) BETWEEN ? AND ?
         GROUP BY a.id ORDER BY a.name, a.import_key`
      )
      .all(inYear.fromYmd, inYear.throughYmd) as FundGoalNotEstimated[]
  );
}

export function fundRedemptionGainsForYear(incomeYear: number, window: DateWindow = wholeYearWindow(incomeYear)): FundRedemptionEstimate {
  const { pct, toMonth } = yearEndPct();
  const inYear = windowWithinYear(incomeYear, window);
  const goalSeries = nonApvGoalSeriesKeys();
  const accounts = fundLotAccounts().filter((a) => goalSeries.has(a.seriesKey));
  let redemptions = 0;
  let gain = 0;
  let loss = 0;
  const items: FundRedemption[] = [];
  for (const d of inYear ? fundDisposalFacts(inYear, { method: "fifo", accounts }) : []) {
    const cost = d.slices.reduce((s, x) => s + x.cost * (1 + pct(monthBeforeYmd(x.acquiredOn), monthBeforeYmd(d.date)) / 100), 0);
    const result = (d.proceeds - cost) * (1 + pct(monthBeforeYmd(d.date), toMonth(incomeYear)) / 100);
    redemptions += d.proceeds;
    items.push({ date: d.date, accountName: d.accountName, proceedsClp: Math.round(d.proceeds), costClp: Math.round(cost), resultClp: Math.round(result) });
    if (result >= 0) gain += result;
    else loss -= result;
  }
  return { redemptionsClp: Math.round(redemptions), gainClp: Math.round(gain), lossClp: Math.round(loss), redemptions: items };
}

/**
 * The mortgage interest paid in the year, reajustada to December: every loan's, or one loan's when
 * `loanAccountId` is given (each lender files its own DJ 1898; the art. 55 bis cap applies to the sum).
 */
export function mortgageInterestForYear(
  incomeYear: number,
  loanAccountId?: number,
  window: DateWindow = wholeYearWindow(incomeYear)
): number {
  const { pct, toMonth } = yearEndPct();
  const inYear = windowWithinYear(incomeYear, window);
  const inWindow = (inYear ? loanPaymentFacts(inYear, loanAccountId) : []).filter((p) => p.interest != null);
  for (const p of inWindow) {
    if (p.currency !== "clp") throw new Error(`mortgage interest ${p.date}: paid in ${p.currency}, expected pesos`); // convention-ok: the lender bills a Chilean mortgage in pesos
  }
  return Math.round(inWindow.reduce((s, p) => s + p.interest! * (1 + pct(monthBeforeYmd(p.date), toMonth(incomeYear)) / 100), 0));
}

/** Art. 55 bis: the lesser of the interest and 8 UTA, reduced proportionally between 90 and 150 UTA of gross income. */
export function mortgageInterestDeduction(interestClp: number, grossIncomeClp: number, utaClp: number): number {
  const capped = Math.min(interestClp, 8 * utaClp);
  const rbaUta = grossIncomeClp / utaClp;
  if (rbaUta <= 90) return Math.round(capped);
  if (rbaUta > 150) return 0;
  return Math.round((capped * (250 - 1.667 * rbaUta)) / 100);
}
