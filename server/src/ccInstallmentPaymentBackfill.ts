import { median } from "./median.js";
import { minorAmountSql } from "./moneySql.js";
import { requireCardCurrency } from "./cards/cardCurrencies.js";
import { roundToCurrency, toMinorIn } from "./displayUnits.js";
import { db } from "./db.js";
import { addCalendarMonths } from "nw-tracker-contracts";
import { paymentStatementMonthYm } from "./cards/statementMonth.js";

const SYNTH_PARSER_PREFIX = "synthetic:cuota-";

type PurchaseRow = {
  id: number;
  purchase_date: string;
  /** In `currency`, the plan's (its statement's). */
  total_amount: number;
  currency: string;
  cuotas_totales: number;
};

type PaymentRow = {
  pay_by_date: string;
  statement_date: string | null;
  statement_period_month: string | null;
  amount: number;
  cuota_current: number | null;
  cuota_total: number | null;
  parser_row_id: string | null;
};

function parseIsoDateUtcNoon(iso: string): number {
  const t = String(iso ?? "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0);
}

function formatIsoUtcMidnight(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const da = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${mo}-${da}`;
}

function interpolatePayBy(aIso: string, bIso: string, frac: number): string {
  const ta = parseIsoDateUtcNoon(aIso);
  const tb = parseIsoDateUtcNoon(bIso);
  if (!Number.isFinite(ta) || !Number.isFinite(tb) || ta >= tb) return aIso;
  const f = Math.min(0.999, Math.max(0.001, frac));
  return formatIsoUtcMidnight(Math.round(ta + (tb - ta) * f));
}

function medianPositive(nums: number[], currency: string): number {
  const positive = nums.filter((n) => n > 0);
  if (positive.length === 0) return 0;
  const middle = median(positive);
  return positive.length % 2 === 1 ? middle : roundToCurrency(middle, currency);
}

/**
 * For each given plan: remove its prior synthetic gap rows, then insert inferred payments for the
 * missing cuota indices 1..M where M = max(non-null cuota_current) ≤ cuotas_totales, so the
 * ledger reflects every installment up to the last one a statement printed (e.g. only 3/3 present
 * → backfill 1 and 2). An inferred cuota's billing month is counted from the nearest printed one (a
 * plan bills one cuota a facturación), so the plan's schedule starts in its real month; it has no
 * close, since the statement that billed it is not on file, and its pay-by is only a day in between.
 * Runs for the plans a write created or changed (the merge's plans, a count
 * edit), never as an account-wide pass.
 */
export function backfillMissingInstallmentPaymentsForPlans(planIds: readonly number[]): { inserted: number } {
  if (planIds.length === 0) return { inserted: 0 };
  const delSynth = db.prepare(`DELETE FROM cc_installment_payments WHERE purchase_id = ? AND parser_row_id LIKE ?`);
  const selPurchase = db.prepare(
    `SELECT id, account_id, purchase_date, ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency, cuotas_totales FROM cc_installment_purchases WHERE id = ?`
  );
  const purchases: PurchaseRow[] = [];
  for (const id of [...new Set(planIds)].sort((a, b) => a - b)) {
    const pr = selPurchase.get(id) as (PurchaseRow & { account_id: number }) | undefined;
    if (!pr) throw new Error(`installment gap fill: plan ${id} not found`);
    // Its cuotas are in the plan's currency, one the card bills in (a plan is a contract in its statement's).
    requireCardCurrency(pr.currency, pr.account_id, `installment gap fill (plan ${id})`);
    delSynth.run(id, `${SYNTH_PARSER_PREFIX}%`);
    purchases.push(pr);
  }

  const selPay = db.prepare(
    `SELECT pay_by_date, statement_date, statement_period_month, ${minorAmountSql("amount_minor", "currency")} AS amount, cuota_current, cuota_total, parser_row_id
     FROM cc_installment_payments WHERE purchase_id = ? ORDER BY pay_by_date, id`
  );

  const ins = db.prepare(
    `INSERT INTO cc_installment_payments (
       purchase_id, pay_by_date, statement_date, statement_period_month, source_pdf, amount_minor, currency, cuota_current, cuota_total, parser_row_id
     ) VALUES (@purchase_id, @pay_by_date, @statement_date, @statement_period_month, @source_pdf, @amount, @currency, @cuota_current, @cuota_total, @parser_row_id)`
  );

  let inserted = 0;

  for (const pr of purchases) {
    const rows = selPay.all(pr.id) as PaymentRow[];
    const byCuota = new Map<number, { pay_by_date: string; amount: number; billing_month: string | null }>();
    for (const r of rows) {
      const c = r.cuota_current;
      if (c == null || c <= 0) continue;
      const cur = byCuota.get(c);
      if (!cur || r.pay_by_date < cur.pay_by_date) {
        byCuota.set(c, { pay_by_date: r.pay_by_date, amount: r.amount, billing_month: paymentStatementMonthYm(r) });
      }
    }
    if (byCuota.size === 0) continue;

    const M = Math.min(pr.cuotas_totales, Math.max(...[...byCuota.keys()]));
    if (M <= 0) continue;

    const knownAmts = [...byCuota.values()].map((v) => v.amount);
    const amt = medianPositive(knownAmts, pr.currency);

    const usedPayBy = new Set(rows.map((r) => r.pay_by_date));

    const sortedKeys = [...byCuota.keys()].sort((a, b) => a - b);

    const allocatePayBy = (proposed: string): string => {
      let d = proposed;
      let guard = 0;
      while (usedPayBy.has(d) && guard++ < 120) {
        const ms = parseIsoDateUtcNoon(d);
        d = formatIsoUtcMidnight(ms + 86400000);
      }
      usedPayBy.add(d);
      return d;
    };

    for (let k = 1; k <= M; k++) {
      if (byCuota.has(k)) continue;

      let prevK = 0;
      for (const x of sortedKeys) {
        if (x < k) prevK = x;
      }
      let nextK = M + 1;
      for (const x of sortedKeys) {
        if (x > k) {
          nextK = x;
          break;
        }
      }

      const purchaseIso = String(pr.purchase_date ?? "").trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(purchaseIso)) {
        throw new Error(`installment gap fill: plan ${pr.id} has no purchase date to place cuota ${k} from`);
      }

      let payBy: string;
      if (prevK > 0 && nextK <= M) {
        const prevDate = byCuota.get(prevK)!.pay_by_date;
        const nextDate = byCuota.get(nextK)!.pay_by_date;
        const frac = (k - prevK) / (nextK - prevK);
        payBy = interpolatePayBy(prevDate, nextDate, frac);
      } else if (prevK === 0 && nextK <= M) {
        const frac = k / nextK;
        payBy = interpolatePayBy(purchaseIso, byCuota.get(nextK)!.pay_by_date, frac);
      } else if (prevK > 0 && nextK === M + 1) {
        const prevDate = byCuota.get(prevK)!.pay_by_date;
        const ta = parseIsoDateUtcNoon(prevDate);
        const span = M - prevK;
        const step = k - prevK;
        payBy = formatIsoUtcMidnight(ta + Math.round(86400000 * 31 * (step / Math.max(1, span))));
      } else {
        payBy = purchaseIso;
      }

      payBy = allocatePayBy(payBy);
      const printedK = prevK > 0 ? prevK : nextK;
      const printedMonth = byCuota.get(printedK)?.billing_month;
      if (!printedMonth) throw new Error(`installment gap fill: plan ${pr.id} cuota ${printedK} has no billing month to count cuota ${k} from`);

      ins.run({
        purchase_id: pr.id,
        pay_by_date: payBy,
        statement_date: null,
        statement_period_month: addCalendarMonths(printedMonth, k - printedK),
        source_pdf: "synthetic-gap-fill",
        amount: toMinorIn(amt, pr.currency),
        currency: pr.currency,
        cuota_current: k,
        cuota_total: pr.cuotas_totales,
        parser_row_id: `${SYNTH_PARSER_PREFIX}${k}`,
      });
      inserted += 1;
    }
  }

  return { inserted };
}
