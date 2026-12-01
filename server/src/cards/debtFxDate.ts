import { db } from "../db.js";
import { resolveInstallmentPayByIso } from "../ccInstallmentPayBy.js";
import { ccDerivedPayByRuleForAccount } from "../ccIssuerForAccount.js";
import { addDaysIso, parseDdMmYyToIso } from "nw-tracker-contracts";

const stmtPayByMetaByDate = db.prepare(
  `SELECT pay_by, period_to FROM cc_statements WHERE account_id = ? AND statement_date = ? LIMIT 1`
);

/** The debt frame's FX date for a facturación paid by `payByIso`: the day before (see below). */
export function payByFxDateIso(payByIso: string): string {
  return addDaysIso(payByIso, -1);
}

/**
 * FX date for valuing a card's charges in another currency than its billing frame as DEBT — the
 * owed walk, month-end anchors, the detalle / stored balances, open-month sums, payments and
 * financing charges: the facturación pay-by date minus one day. A foreign charge settles at pay-by,
 * so this locks the rate once that date passes (and floats on the latest rate before it), instead
 * of drifting with the statement-close rate. What a facturación SHOWS it cost (its row, the
 * historial bars, its expense lines) is the rate actually paid instead — `ccFacturacionForeignRate.ts`.
 * Import dedupe/matching keeps the raw statement-date FX (it only compares amounts).
 */
export function balanceUsdFxDateIso(accountId: number, statementDate: string): string | null {
  const meta = stmtPayByMetaByDate.get(accountId, statementDate) as
    | { pay_by: string | null; period_to: string | null }
    | undefined;
  const payByIso = resolveInstallmentPayByIso(
    {
      pay_by: meta?.pay_by ?? undefined,
      statement_date: statementDate,
      period_to: meta?.period_to ?? undefined,
    },
    () => ccDerivedPayByRuleForAccount(accountId)
  );
  return payByIso ? payByFxDateIso(payByIso) : parseDdMmYyToIso(statementDate);
}
