import { billingLinesOfStatement, supersededOneShotLineIds } from "./cards/purchases.js";
import { isCardDebtSettlementKind, requireStoredCardLineKind } from "./cards/lineKinds.js";
import { balanceUsdFxDateIso } from "./cards/debtFxDate.js";
import { isInstallmentContractSummaryMerchant, redundantInstallmentSummaryLineIds } from "./ccInstallmentLineDedupe.js";
import { currencyMinorDigits } from "./displayUnits.js";

/**
 * A settlement credit: a card line that pays billed debt — a credit (negative `amount`, in its own
 * currency) whose stored kind (`cards/lineKinds.ts`) is a payment (PAGO, MONTO CANCELADO, ABONO,
 * ABONO DE DIVISAS) or a traspaso de deuda leg. It settles the facturación before the one whose
 * statement prints it, so no statement bills it — in every currency of a card alike.
 */
export function isSettlementCreditLine(line: { id: number; kind: string | null; amount: number }): boolean {
  if (!(line.amount < 0)) return false;
  return isCardDebtSettlementKind(requireStoredCardLineKind(line.kind, line.id));
}

/**
 * What a statement bills by its OWN lines (docs/card-statement-streams-plan.md §A, one rule for
 * every currency of a card), in the statement's currency, to its coin: its one-shot lines — the
 * ones a plan supersedes (the plan bills them) and contract summaries («03 CUOTAS COMERC») left
 * out — net of credits, less its settlement credits ({@link isSettlementCreditLine}: the previous
 * facturación's payments), plus the cuotas its cuota lines bill (a positive cuota; a contract
 * summary a cuota line repeats left out). A line of zero bills nothing (the corpus stores an absent
 * amount as 0). Only its own lines, by `statement_id`: a co-dated statement in another currency, or
 * another bucket of the month, bills its own. A line in another currency than its statement throws
 * (a line is in its statement's currency).
 *
 * The figure the feed-close cross-check holds a non-frame statement to (`feedCrossCheckBilledReading`);
 * {@link statementOwnBilling} with the count of lines behind it.
 */
export function statementLinesBilled(statementId: number, currency: string): number {
  return statementOwnBilling(statementId, currency).amount;
}

/** What a statement bills by its own lines ({@link statementLinesBilled}) and how many of its lines bill it. */
export type StatementOwnBilling = {
  /** Signed, in the statement's currency, to its coin: a statement whose lines net a credit bills that credit. */
  amount: number;
  /** The lines the amount is made of (one-shot lines and billed cuotas); 0 = the statement has no billing line of its own. */
  lines: number;
};

/**
 * {@link statementLinesBilled} with the number of lines it is made of — what a statement that prints
 * no total bills (`streamStatementFacturado`): its own lines whatever the sign of their net when it
 * has any, else nothing to read from its lines.
 */
export function statementOwnBilling(statementId: number, currency: string): StatementOwnBilling {
  const rows = billingLinesOfStatement(statementId);
  const scale = 10 ** currencyMinorDigits(currency);
  if (rows.length === 0) return { amount: 0, lines: 0 };
  const { account_id: accountId, statement_date: statementDate } = rows[0]!;
  const superseded = supersededOneShotLineIds(accountId);
  const fxDateIso = balanceUsdFxDateIso(accountId, statementDate);
  const redundant = redundantInstallmentSummaryLineIds(
    rows.map((r) => ({
      statement_line_id: r.id,
      account_id: accountId,
      statement_date: statementDate,
      merchant: r.merchant,
      installment_flag: r.installment_flag,
      amount: r.amount,
      currency: r.currency,
      cuota_amount: r.cuota_amount,
      fx_date_iso: fxDateIso,
    }))
  );
  let minor = 0;
  let lines = 0;
  for (const r of rows) {
    if (r.currency !== currency) {
      const code = currency.toUpperCase();
      throw new Error(`${code} statement ${statementId}: line ${r.id} (${r.merchant ?? ""}) is in ${r.currency.toUpperCase()}, not ${code}`);
    }
    if (r.installment_flag === 1) {
      if (redundant.has(r.id)) continue;
      const cuota = r.cuota_amount;
      if (cuota != null && Number.isFinite(cuota) && cuota > 0) {
        minor += Math.round(cuota * scale);
        lines += 1;
      }
      continue;
    }
    if (superseded.has(r.id) || isInstallmentContractSummaryMerchant(r.merchant)) continue;
    const amount = r.amount;
    if (amount == null || !Number.isFinite(amount) || amount === 0) continue;
    if (isSettlementCreditLine({ id: r.id, kind: r.kind, amount })) continue;
    minor += Math.round(amount * scale);
    lines += 1;
  }
  return { amount: minor / scale, lines };
}
