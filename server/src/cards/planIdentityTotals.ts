/**
 * Which plan total a statement cuota line with no ledger payment row stands for, by its purchase
 * identity — the one rule the line builder (`installmentLedgerTotalForStatementLine`,
 * `ccExpenseCategories.ts`, which stamps the line's total and builds its key) and the key resolver
 * (`flows/flowKeyResolve.ts`, which finds the lines a stored no-total key names) both read, so a
 * flow's stored key and the key computed for its line never pick different plans. Takes the
 * database handle (the resolver reads through its own) and imports only leaf modules.
 *
 * The candidates are the statement plans of the identity (account, purchase day, cuota count,
 * merchant): a plan not from a statement (`source = 'manual'`) answers to its id
 * (`installment:<id>`), never to an identity, so it is no candidate. Twin plans of identical
 * purchases share one total and their printed cuotas.
 */
import { minorAmountSql } from "../moneySql.js";
import { fromMinor, roundToMinor } from "nw-tracker-contracts/formats/money";
import type { Database as DatabaseType } from "better-sqlite3";
import { normalizeMerchantText } from "nw-tracker-contracts";
import { printedCuotaFitsPlan, type CcCuotaSplitRule } from "./cuotaSplit.js";

/** One distinct total among an identity's statement plans, with every cuota statements printed for the plans of that total. */
export type IdentityPlanTotal = {
  /** The total in its currency's minor units (the key's figure, `planKeyTotal`). */
  total_minor: number;
  /** The total rounded to its currency's coin. */
  total: number;
  currency: string;
  printed_cuotas: number[];
};

/** The distinct totals of the statement plans of one purchase identity, in plan id order. */
export function identityPlanTotals(
  dbi: DatabaseType,
  identity: { accountId: number; purchaseIso: string; cuotasTotales: number; merchantKey: string },
  minorDigits: (currency: string) => number
): IdentityPlanTotal[] {
  const plans = (
    dbi
      .prepare(
        `SELECT id, ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency, merchant FROM cc_installment_purchases
         WHERE account_id = ? AND date(purchase_date) = date(?) AND cuotas_totales = ? AND source <> 'manual'
         ORDER BY id`
      )
      .all(identity.accountId, identity.purchaseIso, identity.cuotasTotales) as {
      id: number;
      total_amount: number;
      currency: string;
      merchant: string | null;
    }[]
  ).filter((p) => normalizeMerchantText(p.merchant) === identity.merchantKey);
  const printed = dbi.prepare(`SELECT ${minorAmountSql("amount_minor", "currency")} AS amount FROM cc_installment_payments WHERE purchase_id = ? AND cuota_current >= 1`);
  const byTotal = new Map<string, IdentityPlanTotal>();
  for (const p of plans) {
    const digits = minorDigits(p.currency);
    const total_minor = roundToMinor(p.total_amount, digits);
    const key = `${p.currency}|${total_minor}`;
    const entry = byTotal.get(key) ?? { total_minor, total: fromMinor(total_minor, digits), currency: p.currency, printed_cuotas: [] };
    entry.printed_cuotas.push(...(printed.all(p.id) as { amount: number }[]).map((r) => r.amount));
    byTotal.set(key, entry);
  }
  return [...byTotal.values()];
}

/**
 * The total a cuota line with no ledger payment row stands for, among its identity's totals
 * ({@link identityPlanTotals}): the one total when there is one; among several, the unique one of
 * which the line's printed cuota (in the line's own currency, which must be the plan's) is a cuota —
 * printed for its plans, or given by the issuer's split of it, to the coin (`printedCuotaFitsPlan`).
 * Null otherwise: the line keeps the identity-only key.
 */
export function identityPlanTotalForCuotaLine(
  totals: readonly IdentityPlanTotal[],
  lineCuota: { amount: number | null | undefined; currency: string },
  cuotasTotales: number,
  split: CcCuotaSplitRule,
  minorDigits: (currency: string) => number
): IdentityPlanTotal | null {
  if (totals.length === 1) return totals[0]!;
  const cuota = lineCuota.amount;
  if (totals.length < 2 || cuota == null || !Number.isFinite(cuota) || !(cuota > 0)) return null;
  const fits = totals.filter(
    (t) =>
      t.currency === lineCuota.currency &&
      printedCuotaFitsPlan(
        { total: t.total, cuotas: cuotasTotales, split, printedCuotas: t.printed_cuotas },
        cuota,
        minorDigits(t.currency)
      )
  );
  return fits.length === 1 ? fits[0]! : null;
}
