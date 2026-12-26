/**
 * Interest a card charges inside an installment plan's cuotas — a cost of financing like the
 * section-3 charges, so the card's P/L counts it (`ccFinancingCostClpByDate`).
 *
 * A plan's `total_amount` is the sum of its printed cuotas; each statement cuota line prints
 * the purchase's principal (its `amount`, in the plan's currency — the card's billing frame) and the
 * plan's rate (`interest_rate_text`). Every figure here is in the plan's currency, rounded to its
 * coin (`roundToCurrency`: whole pesos on a peso card, cents on a dollar one). The interest
 * is total − principal, read only when the statement prints a rate above zero: a 0% plan's total
 * can sit a few pesos off its principal from cuota rounding (BCI rounds each cuota up), which is
 * not interest. A plan no statement has printed yet (hand-entered, or created from the card feed,
 * which shows the principal only) has no interest until its first statement does.
 *
 * Dated on the purchase date: the owed walk adds the plan's whole total that day
 * (`normalizedInstallmentPurchaseEvents`), so booking the interest the same day keeps the
 * derived flow (−Δowed + financing) at the principal.
 */
import { cacheKeyCcBillingPart } from "./cacheFamilies.js";
import { getAggregationCached } from "./cacheRegistry.js";
import { normalizeTransactionDateIso } from "./ccInstallmentPayBy.js";
import { closeDateForBillingMonth } from "./cards/facturacion.js";
import { db } from "./db.js";
import { planPrintedCuotaLines } from "./cards/purchases.js";
import { addStoredIn, currencyMinorDigits } from "./displayUnits.js";
import { parseDdMmYyToIso, addCalendarMonths } from "nw-tracker-contracts";

export type CcInstallmentInterest = {
  purchase_id: number;
  /** ISO purchase date. */
  iso: string;
  /** In the plan's currency (its statement's: `planCurrencyById`), as are `total` and `interest`. */
  principal: number;
  total: number;
  interest: number;
  rate_text: string;
};

/** «3,09 %», «0,00% (T)», «0,00» → percent. Throws on anything else. */
export function printedInstallmentRatePct(text: string): number {
  const m = /^\s*(\d+(?:,\d+)?)\s*%?/.exec(text);
  if (!m) throw new Error(`unreadable installment rate «${text}»`);
  return Number(m[1]!.replace(",", "."));
}

type LineRow = {
  purchase_id: number;
  purchase_date: string;
  total_amount: number;
  currency: string;
  principal: number | null;
  rate_text: string | null;
};

/** The one principal a plan's printed cuota lines state (each line prints it); throws when they disagree. */
function principalOfPrintedCuotaLines(purchaseId: number, lines: readonly { principal: number | null }[]): number {
  const principals = new Set(lines.map((l) => l.principal));
  if (principals.size !== 1 || lines[0]!.principal == null) {
    throw new Error(`installment plan ${purchaseId}: its cuota lines print different principals`);
  }
  return lines[0]!.principal!;
}

/**
 * The principal the bank holds for each plan of the account its statements have printed: every
 * cuota line prints it (its `amount`, «Monto operación», in the plan's currency). It is the bank's «saldo capital cuotas»
 * base, which is not always `total_amount`: BCI stores «Total a pagar» = N × cuota, a few
 * pesos above the principal (say a principal of 17.993 billed as 18 × 1.000 = 18.000), and an interest
 * plan's total carries its interest. A plan no statement has printed is absent (its principal is
 * its total). A plan whose lines disagree is listed by id in `conflicting` for the reader to refuse.
 */
export function ccInstallmentPrintedPrincipalByPlan(accountId: number): {
  principal: Map<number, number>;
  conflicting: Set<number>;
} {
  return getAggregationCached(cacheKeyCcBillingPart(accountId, `inst_printed_principal`), () => {
    const byPlan = new Map<number, { principal: number | null; currency: string }[]>();
    for (const r of planPrintedCuotaLines(accountId)) {
      byPlan.set(r.purchase_id, [...(byPlan.get(r.purchase_id) ?? []), r]);
    }
    const principal = new Map<number, number>();
    const conflicting = new Set<number>();
    for (const [purchaseId, lines] of byPlan) {
      const stated = new Set(lines.map((l) => l.principal));
      if (stated.size === 1 && lines[0]!.principal != null) {
        principal.set(purchaseId, lines[0]!.principal);
      } else conflicting.add(purchaseId);
    }
    return { principal, conflicting };
  });
}

/** Plans of the account whose statement prints a rate above zero, with their interest. */
export function ccInstallmentInterestForAccount(accountId: number): CcInstallmentInterest[] {
  return getAggregationCached(cacheKeyCcBillingPart(accountId, `inst_interest`), () => {
    const rows: LineRow[] = planPrintedCuotaLines(accountId);
    const byPlan = new Map<number, LineRow[]>();
    for (const r of rows) byPlan.set(r.purchase_id, [...(byPlan.get(r.purchase_id) ?? []), r]);

    const out: CcInstallmentInterest[] = [];
    for (const [purchaseId, lines] of byPlan) {
      const rated = lines.filter((l) => l.rate_text != null && l.rate_text.trim() !== "");
      const positive = rated.filter((l) => printedInstallmentRatePct(l.rate_text!) > 0);
      if (positive.length === 0) continue;
      if (positive.length !== rated.length) {
        throw new Error(`installment plan ${purchaseId}: its statements print both a zero and a positive rate`);
      }
      const principal = principalOfPrintedCuotaLines(purchaseId, lines);
      const currency = lines[0]!.currency;
      const total = lines[0]!.total_amount;
      const interest = addStoredIn(total, -principal, currency);
      if (!(interest > 0)) {
        throw new Error(
          `installment plan ${purchaseId}: printed rate ${positive[0]!.rate_text} but total ${total} ` +
            `is not above the principal ${principal}`
        );
      }
      const iso = normalizeTransactionDateIso(lines[0]!.purchase_date);
      if (!iso) throw new Error(`installment plan ${purchaseId}: unreadable purchase date ${lines[0]!.purchase_date}`);
      out.push({
        purchase_id: purchaseId,
        iso,
        principal,
        total,
        interest,
        rate_text: positive[0]!.rate_text!,
      });
    }
    return out;
  });
}

/**
 * {@link ccInstallmentInterestForAccount} with each plan's currency (its statement's): the readers
 * that put interest into a stream or a unit (the financing cost, the plan-debt walk).
 */
export function ccInstallmentInterestWithCurrency(accountId: number): (CcInstallmentInterest & { currency: string })[] {
  const currencyOf = new Map(planPrintedCuotaLines(accountId).map((r) => [r.purchase_id, r.currency] as const));
  return ccInstallmentInterestForAccount(accountId).map((p) => {
    const currency = currencyOf.get(p.purchase_id);
    if (currency == null) throw new Error(`installment plan ${p.purchase_id}: interest with no printed cuota line`);
    return { ...p, currency };
  });
}

/**
 * When a plan's interest becomes debt, cuota by cuota: each cuota bills its share of the interest
 * (the total split evenly, the remainder on the last cuota) at the close of the statement that
 * bills it — the printed close for a billed cuota, the projected close of its month for one not
 * billed yet or billed by a statement that is not on file (its row is the gap fill's, with no close). The bank's owed counts a plan's principal from the purchase and each cuota's interest
 * once billed, so the «deuda en cuotas» walk adds the principal on the purchase date
 * (`listSchedulePurchaseEvents`) and these events after; the retirement still removes whole cuotas,
 * so principal + interest − cuotas nets to zero. Amounts in the plans' `currency` (a plan's is its
 * statement's; the caller reads one stream's plans), split in its smallest coin.
 */
export function ccInstallmentInterestBillingEvents(
  accountId: number,
  currency: string,
  onlyPurchaseIds?: ReadonlySet<number>
): { iso: string; amount: number }[] {
  const plans = ccInstallmentInterestForAccount(accountId).filter(
    (p) => onlyPurchaseIds == null || onlyPurchaseIds.has(p.purchase_id)
  );
  if (plans.length === 0) return [];
  const coin = 10 ** currencyMinorDigits(currency);
  const rowsStmt = db.prepare(
    `SELECT cuota_current, cuota_total, statement_date, statement_period_month
     FROM cc_installment_payments
     WHERE purchase_id = ? AND cuota_current IS NOT NULL AND cuota_current >= 1
       AND (parser_row_id IS NULL OR parser_row_id NOT LIKE 'synthetic:%')`
  );
  const out: { iso: string; amount: number }[] = [];
  for (const plan of plans) {
    const rows = rowsStmt.all(plan.purchase_id) as {
      cuota_current: number;
      cuota_total: number;
      statement_date: string | null;
      statement_period_month: string | null;
    }[];
    if (rows.length === 0) throw new Error(`installment plan ${plan.purchase_id}: printed interest but no billed cuota`);
    const n = rows[0]!.cuota_total;
    const anchor = rows[0]!;
    if (!anchor.statement_period_month) {
      throw new Error(`installment plan ${plan.purchase_id}: cuota ${anchor.cuota_current} has no statement month`);
    }
    const closeByCuota = new Map<number, string>();
    for (const r of rows) {
      const iso = r.statement_date ? parseDdMmYyToIso(r.statement_date) : null;
      if (!iso) throw new Error(`installment plan ${plan.purchase_id}: cuota ${r.cuota_current} has no statement close`);
      closeByCuota.set(r.cuota_current, iso);
    }
    for (let k = 1; k <= n; k++) {
      const minor = Math.round(plan.interest * coin);
      const share = (Math.round((minor * k) / n) - Math.round((minor * (k - 1)) / n)) / coin;
      if (share === 0) continue;
      const iso =
        closeByCuota.get(k) ??
        closeDateForBillingMonth(
          accountId,
          addCalendarMonths(anchor.statement_period_month, k - anchor.cuota_current)
        ).close_iso;
      out.push({ iso, amount: share });
    }
  }
  return out;
}
