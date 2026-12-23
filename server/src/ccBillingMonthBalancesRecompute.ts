/**
 * The writer of a card's stored billing-month snapshot (`cc_billing_month_metrics`). It sits above
 * the billing views: the rows are written first and then take their cupo and saldo from the detalle
 * built from them. The row readers stay in `ccBillingBalances.ts`, below the views.
 */
import { billingDetailCacheForAccount } from "./ccBillingDetailCache.js";
import { facturadoByCurrencyForStatementSlot } from "./ccBillingViews.js";
import { cardBillingCurrency } from "./cards/cardCurrencies.js";
import { primaryStatementOfSlot, statementSlotsByBillingMonth } from "./ccBillingStatementSlots.js";
import { isListingSourceKind } from "./ccStatementSourceKind.js";
import { listCcStatementsForAccount } from "./ccStatementsDb.js";
import { billingMonthForManualLedgerPurchase } from "./cards/facturacion.js";
import { cardStoppedBilling } from "./cards/lifecycle.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";

type BalanceWrite = {
  /** The card's billing frame currency (`cardBillingCurrency`): the cupo and saldo total are written under it. */
  frame: string;
  billing_month: string;
  as_of_date: string;
  as_of_kind: string;
  facturado: Readonly<Record<string, number | null>>;
  saldo_total: Readonly<Record<string, number | null>>;
};

/** One stored row of the snapshot, the table's unique key and its amount. */
type MetricRow = {
  billing_month: string;
  as_of_date: string;
  as_of_kind: string;
  metric: string;
  currency: string;
  amount: number;
};

const metricKey = (r: Omit<MetricRow, "amount">): string =>
  `${r.billing_month}|${r.as_of_date}|${r.as_of_kind}|${r.metric}|${r.currency}`;

/** The rows that take their amount from the detalle: the cupo and saldo total in the billing frame. */
const fromDetalle = (r: Omit<MetricRow, "amount">, frame: string): boolean =>
  r.currency === frame && (r.metric === "cupo_utilizado" || r.metric === "saldo_total");

/**
 * A month's snapshot rows: facturado and saldo total per currency (a null entry writes nothing),
 * the cupo and saldo total in the billing frame 0 until set. Keyed as the table's unique key, a
 * later row replacing an earlier one (the writer upserts).
 */
function addBalanceRows(rows: Map<string, MetricRow>, b: BalanceWrite): void {
  const put = (metric: string, currency: string, amount: number | null) => {
    if (amount == null) return;
    const r = { billing_month: b.billing_month, as_of_date: b.as_of_date, as_of_kind: b.as_of_kind, metric, currency, amount };
    rows.set(metricKey(r), r);
  };
  for (const [c, v] of Object.entries(b.facturado)) put("facturado", c, v);
  // Set from the detalle once it can be built from these rows.
  put("cupo_utilizado", b.frame, 0);
  put("saldo_total", b.frame, 0);
  for (const [c, v] of Object.entries(b.saldo_total)) if (c !== b.frame) put("saldo_total", c, v);
}

/**
 * The snapshot's rows before the detalle sets the frame's cupo and saldo total: a row per statement
 * slot, as of its close, and — while no statement closes it — the open facturación's row, as of
 * today. Reads only; `months` are the billing months written.
 */
function snapshotRowsBeforeDetalle(accountId: number): { rows: Map<string, MetricRow>; months: Set<string>; n: number } {
  const frame = cardBillingCurrency(accountId);
  const statements = listCcStatementsForAccount(accountId);
  const rows = new Map<string, MetricRow>();
  const months = new Set<string>();
  let n = 0;

  for (const [billingMonth, slot] of statementSlotsByBillingMonth(accountId)) {
    const primary = primaryStatementOfSlot(accountId, slot);
    if (!primary?.statement_date_iso) continue;
    const asOfIso = primary.statement_date_iso;
    // Each currency the slot has a statement in: what it billed, and a non-frame statement's printed
    // deuda total. Only positive figures are stored.
    const positive = (v: number | null | undefined): number | null => (v != null && v > 0 ? v : null);
    const facturado: Record<string, number | null> = {};
    for (const [currency, billed] of Object.entries(facturadoByCurrencyForStatementSlot(accountId, slot))) {
      facturado[currency] = positive(billed);
    }
    const saldoTotal: Record<string, number | null> = {};
    for (const [currency, st] of slot) {
      if (currency !== frame) saldoTotal[currency] = positive(st.deuda_total);
    }

    addBalanceRows(rows, {
      frame,
      billing_month: billingMonth,
      as_of_date: asOfIso,
      as_of_kind: "statement",
      facturado,
      saldo_total: saldoTotal,
    });
    months.add(billingMonth);
    n += 1;
  }

  const today = chileCalendarTodayYmd();
  const openBm = billingMonthForManualLedgerPurchase(accountId);
  if (openBm && !cardStoppedBilling(accountId)) {
    const hasPdfForOpen = statements.some(
      (s) => s.billing_month === openBm && !isListingSourceKind(s.source_kind)
    );
    if (!hasPdfForOpen) {
      addBalanceRows(rows, {
        frame,
        billing_month: openBm,
        as_of_date: today,
        as_of_kind: "manual",
        facturado: {},
        saldo_total: {},
      });
      months.add(openBm);
      n += 1;
    }
  }
  return { rows, months, n };
}

/** Each written month's detalle row: its cupo en cuotas and balance total, in the billing frame. */
function detalleFigures(accountId: number, months: ReadonlySet<string>): Map<string, { cupo: number; balance: number }> {
  const detailByMonth = new Map(
    billingDetailCacheForAccount(accountId).detail.map((r) => [r.billing_month, r])
  );
  const out = new Map<string, { cupo: number; balance: number }>();
  for (const billingMonth of months) {
    const row = detailByMonth.get(billingMonth);
    if (!row) {
      throw new Error(
        `Account ${accountId}: stored billing month ${billingMonth} has no detalle row to take its cupo and saldo from`
      );
    }
    out.set(billingMonth, { cupo: row.cupo_statement, balance: row.balance_statement });
  }
  return out;
}

const selStored = db.prepare(
  `SELECT id, billing_month, as_of_date, as_of_kind, metric, currency, amount
   FROM cc_billing_month_metrics WHERE account_id = ?`
);
const insMetric = db.prepare(`
  INSERT INTO cc_billing_month_metrics (account_id, billing_month, as_of_date, as_of_kind, metric, currency, amount)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);
const setMetricAmount = db.prepare(`UPDATE cc_billing_month_metrics SET amount = ? WHERE id = ?`);
const delMetric = db.prepare(`DELETE FROM cc_billing_month_metrics WHERE id = ?`);

type StoredMetricRow = MetricRow & { id: number };

const storedRows = (accountId: number): Map<string, StoredMetricRow> =>
  new Map((selStored.all(accountId) as StoredMetricRow[]).map((r) => [metricKey(r), r]));

/**
 * Brings one card's stored `cc_billing_month_metrics` snapshot up to date: a row per statement slot,
 * as of its close, and — while no statement closes it — the open facturación's row, as of today.
 * Facturado is per currency, the slot's own (`facturadoByCurrencyForStatementSlot`); a non-frame
 * `saldo_total` is that currency's statement's printed deuda total. Cupo en cuotas and saldo total
 * (under the card's billing frame currency, `cardBillingCurrency`) are the detalle row
 * the card page shows for that month (`billingDetailCacheForAccount`), so the snapshot cannot
 * drift from it: it used to carry its own cupo rule — keyed on the calendar month, the
 * double count `cupoEnCuotasForBillingMonth` describes — and a saldo of cupo + the statement's
 * revolving lines net of the previous bill's payment, which read negative on paid-off months.
 * The detalle reads these rows back (the open month's row keeps that month in the table before
 * any line lands in it), hence the order: rows first, then the detalle built from them. It does not
 * read the frame's cupo and saldo amounts, which come from it.
 *
 * Only the rows that differ are written: each logs its card and its close (`markInputTriggers.ts`),
 * and the caches keep what is older. Rewriting every month would name the card's first one.
 */
export function recomputeCcBillingMonthBalances(accountId: number): number {
  const frame = cardBillingCurrency(accountId);
  const planned = snapshotRowsBeforeDetalle(accountId);
  const stored = storedRows(accountId);
  const gone = [...stored].filter(([key]) => !planned.rows.has(key)).map(([, r]) => r);
  const added = [...planned.rows].filter(([key]) => !stored.has(key)).map(([, r]) => r);
  const restated = [...planned.rows].filter(([key, r]) => {
    const s = stored.get(key);
    return s != null && !fromDetalle(r, frame) && s.amount !== r.amount;
  });
  if (gone.length === 0 && added.length === 0 && restated.length === 0) {
    writeDetalleFigures(accountId, frame, planned.months);
    return planned.n;
  }
  db.transaction(() => {
    for (const r of gone) delMetric.run(r.id);
    for (const r of added) {
      insMetric.run(accountId, r.billing_month, r.as_of_date, r.as_of_kind, r.metric, r.currency, r.amount);
    }
    for (const [key, r] of restated) setMetricAmount.run(r.amount, stored.get(key)!.id);
    writeDetalleFigures(accountId, frame, planned.months);
  })();
  return planned.n;
}

/** The frame's cupo and saldo total of each month, from the detalle built from the rows on file. */
function writeDetalleFigures(accountId: number, frame: string, months: ReadonlySet<string>): void {
  const figures = detalleFigures(accountId, months);
  const changes: { id: number; amount: number }[] = [];
  for (const r of storedRows(accountId).values()) {
    if (!fromDetalle(r, frame)) continue;
    const f = figures.get(r.billing_month);
    if (!f) throw new Error(`Account ${accountId}: stored billing month ${r.billing_month} is not one of the snapshot's`);
    const amount = r.metric === "cupo_utilizado" ? f.cupo : f.balance;
    if (r.amount !== amount) changes.push({ id: r.id, amount });
  }
  if (changes.length === 0) return;
  db.transaction(() => {
    for (const c of changes) setMetricAmount.run(c.amount, c.id);
  })();
}
