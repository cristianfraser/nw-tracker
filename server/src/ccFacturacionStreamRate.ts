import { minorAmountSql } from "./moneySql.js";
import { isForeignCashAccountIn } from "./foreignCashAccounts.js";
import { debtFrameFxDateIso, payByFxDateIso } from "./ccBillingBalances.js";
import {
  cardCreditedOnSql,
  listCcPaymentEvidenceRows,
  listCcPaymentPairings,
  type CcPaymentPairing,
} from "./ccPaymentMirrorEvidence.js";
import { ccTraspasoLinkedFrameByOtherStreamLineId, traspasoToLegInFrame } from "./ccTraspasoDeudaLinks.js";
import { currencyMinorDigits, isHomeCurrency, roundToCurrency } from "./displayUnits.js";
import { chileWallClockAt } from "./chileDate.js";
import { db } from "./db.js";
import { traspasoOtherStreamLegs } from "./cards/purchases.js";
import { convertCurrency } from "./rates.js";
import { debtFramePerUnit } from "./ccLineFrameAmount.js";
import { cardBillingCurrency } from "./cards/cardCurrencies.js";

import { foreignOutflowPesoCostByMovement } from "./foreignCashCostLots.js";
import { addCalendarMonths, parseDdMmYyToIso } from "nw-tracker-contracts";

/**
 * Per non-frame currency a card bills in (docs/any-currency-plan.md C3), into the card's billing
 * frame (`cardBillingCurrency`): `paid` = the rate the facturación's debt in that currency was
 * actually paid at, in frame units; `live` = still unpaid and its pay-by is ahead, so today's rate;
 * `pay_by` = its pay-by passed with no payment on file (an older facturación paid by means the data
 * does not record), valued like its debt (pay-by − 1).
 */
export type FacturacionStreamRateSource = "paid" | "pay_by" | "live";

export type FacturacionStreamRate = {
  /** Units of the card's frame currency per unit of the non-frame currency. */
  frame_per_unit: number;
  source: FacturacionStreamRateSource;
  /** Amount, in the non-frame currency, of the payments behind a `paid` rate (0 otherwise). */
  paid_amount: number;
};

/**
 * One payment of a card's debt in a non-frame currency: the amount it paid of that debt, and what
 * actually left for it (`paid`, in the currency it left in — docs/history/card-billing-frame-plan.md
 * decision 6). It gives the facturación a paid rate only when `paid` is in the card's frame.
 */
export type StreamDebtPayment = { date_iso: string; amount: number; paid: { amount: number; currency: string } };

type FacturacionWindowRow = {
  billing_month: string;
  close_date_iso: string;
  pay_by_iso: string | null;
};

/** The facturaciones by close; two on one close could not tell whose payments follow it. */
function sortedByDistinctClose<T extends FacturacionWindowRow>(facturaciones: readonly T[]): T[] {
  const sorted = [...facturaciones].sort((a, b) => a.close_date_iso.localeCompare(b.close_date_iso));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.close_date_iso === sorted[i - 1]!.close_date_iso) {
      throw new Error(
        `facturaciones ${sorted[i - 1]!.billing_month} and ${sorted[i]!.billing_month} share the close ${sorted[i]!.close_date_iso}`
      );
    }
  }
  return sorted;
}

/**
 * The facturación a dollar debt payment made on `dateIso` pays: the last one closed before that
 * day — payments after close M and up to close M+1 pay what M billed, so a payment on a close day
 * pays the previous facturación. Null before the first close. `sorted` by close.
 */
function facturacionPaidOn<T extends FacturacionWindowRow>(sorted: readonly T[], dateIso: string): T | null {
  let paid: T | null = null;
  for (const f of sorted) {
    if (f.close_date_iso >= dateIso) break;
    paid = f;
  }
  return paid;
}

/**
 * The rate each facturación SHOWS its charges in one non-frame currency at, in the card's frame
 * (`opts.frame`) — its row, the historial bars and its expense lines (the facturación modal), so
 * the lines add up to the row. A payment of that debt belongs to the facturación whose close it
 * follows ({@link facturacionPaidOn}); it states a real rate only when what left for it was in the
 * frame (`paid.currency === frame`). Those payments' weighted rate (Σ frame paid ÷ Σ amount) is the
 * facturación's rate; without any, today's rate while the pay-by is still ahead (the pay-by day
 * included), else the pay-by − 1 debt rate. Pure: the payments and rates (frame units per unit)
 * come in from the caller.
 */
export function facturacionStreamRates(
  facturaciones: readonly FacturacionWindowRow[],
  payments: readonly StreamDebtPayment[],
  opts: { frame: string; todayYmd: string; payByRate: (payByIso: string) => number; liveRate: () => number }
): Map<string, FacturacionStreamRate> {
  const sorted = sortedByDistinctClose(facturaciones);
  const paidByMonth = new Map<string, { frame: number; amount: number }>();
  for (const p of payments) {
    // A payment whose money left in another currency than the frame states no rate into it: the
    // day's rate values it (docs/history/card-billing-frame-plan.md decision 6).
    if (p.paid.currency !== opts.frame) continue;
    const f = facturacionPaidOn(sorted, p.date_iso);
    // A payment of a facturación that is not on file says nothing about the rate of the one before it.
    if (!f || paysFacturacionNotOnFile(sorted, f, p.date_iso)) continue;
    const paid = paidByMonth.get(f.billing_month) ?? { frame: 0, amount: 0 };
    paid.frame += p.paid.amount;
    paid.amount += p.amount;
    paidByMonth.set(f.billing_month, paid);
  }
  let live: number | null = null;
  const out = new Map<string, FacturacionStreamRate>();
  for (const f of sorted) {
    const paid = paidByMonth.get(f.billing_month);
    if (paid && paid.amount > 0) {
      out.set(f.billing_month, { frame_per_unit: paid.frame / paid.amount, source: "paid", paid_amount: paid.amount });
    } else if (f.pay_by_iso != null && f.pay_by_iso < opts.todayYmd) {
      out.set(f.billing_month, { frame_per_unit: opts.payByRate(f.pay_by_iso), source: "pay_by", paid_amount: 0 });
    } else {
      live ??= opts.liveRate();
      out.set(f.billing_month, { frame_per_unit: live, source: "live", paid_amount: 0 });
    }
  }
  return out;
}

// A divisas purchase: a `pago_tarjeta` whose counter leg is the non-frame amount the card was
// credited, whatever currency its from-leg left in (the card's frame, or any other). On the card's
// credit day, the day of its line, so both fall in one facturación's window.
const stmtDivisasPayments = db.prepare(
  `SELECT m.id, ${cardCreditedOnSql("m")} AS date_iso, ${minorAmountSql("m.amount_minor", "m.currency")} AS paid_amount, m.currency AS paid_currency, ${minorAmountSql("m.counter_amount_minor", "m.counter_currency")} AS amount
   FROM movements m
   WHERE m.flow_kind = 'pago_tarjeta' AND m.to_account_id = ?
     AND m.counter_currency = ?`
);

const stmtForeignCashPayments = db.prepare(
  `SELECT id, from_account_id, occurred_on AS date_iso, ${minorAmountSql("amount_minor", "currency")} AS amount
   FROM movements
   WHERE flow_kind = 'pago_tarjeta' AND to_account_id = ? AND account_id IS NULL
     AND currency = ? AND counter_currency IS NULL`
);

/**
 * A card's payments of its debt in `currency` (any other stream of its billing frame `frame`), each
 * with what actually left for it (`paid`):
 * - the divisas purchases paired with its ABONO DE DIVISAS lines (`pago_tarjeta` transfers with a
 *   counter leg in `currency`): the amount that left, in the currency it left in — the frame's
 *   gives the facturación its paid rate; any other (euros bought with pesos for a dollar card)
 *   still pays the debt but states no rate into the frame, so the day's rate values it
 *   (docs/history/card-billing-frame-plan.md decision 6);
 * - the payments made in `currency` from a foreign cash account holding it (`pago_tarjeta` in the
 *   currency with no counter leg): on a peso frame, the pesos that money cost (traced by
 *   `foreignCashCostLots.ts`; money of unknown cost states none, like the next case); on any other frame, the non-frame amount itself — the tracer prices
 *   tax lots in pesos, which is no rate into another frame, so the day's rate applies
 *   (docs/history/card-billing-frame-plan.md decision 6);
 * - the traspasos de deuda out of it (the bank moving that debt onto the card's main statement at
 *   its own rate, `cc_traspaso_deuda_links`): the cargo leg in the frame.
 */
export function streamDebtPaymentsForAccount(
  accountId: number,
  currency: string,
  frame: string = cardBillingCurrency(accountId)
): StreamDebtPayment[] {
  if (currency === frame) {
    throw new Error(`streamDebtPaymentsForAccount: ${frame.toUpperCase()} is card ${accountId}'s billing frame, not another stream`);
  }
  const out: StreamDebtPayment[] = [];
  const code = currency.toUpperCase();
  for (const r of stmtDivisasPayments.all(accountId, currency) as {
    id: number;
    date_iso: string;
    paid_amount: number;
    paid_currency: string;
    amount: number | null;
  }[]) {
    if (!(r.paid_amount > 0) || r.amount == null || !(r.amount > 0)) {
      throw new Error(
        `pago_tarjeta movement ${r.id}: a ${code} payment needs a positive ${r.paid_currency.toUpperCase()} amount and ${code}`
      );
    }
    out.push({ date_iso: r.date_iso, amount: r.amount, paid: { amount: r.paid_amount, currency: r.paid_currency } });
  }
  const cashPayments = stmtForeignCashPayments.all(accountId, currency) as {
    id: number;
    from_account_id: number | null;
    date_iso: string;
    amount: number;
  }[];
  if (cashPayments.length > 0) {
    // The tracer's cost is in pesos (the home currency): a real rate into the frame only when the
    // frame is pesos. On another frame each payment states the non-frame amount that left.
    const tracedCostIsFrame = isHomeCurrency(frame);
    const costs = tracedCostIsFrame ? foreignOutflowPesoCostByMovement() : null;
    const scale = 10 ** currencyMinorDigits(currency);
    for (const r of cashPayments) {
      if (r.from_account_id == null || !isForeignCashAccountIn(r.from_account_id, currency)) {
        throw new Error(`pago_tarjeta movement ${r.id}: a payment in ${code} must leave a ${code} cash account`);
      }
      if (!(r.amount > 0)) throw new Error(`pago_tarjeta movement ${r.id}: a ${code} payment needs a positive amount`);
      if (costs == null) {
        out.push({ date_iso: r.date_iso, amount: r.amount, paid: { amount: r.amount, currency } });
        continue;
      }
      const cost = costs.get(r.id);
      if (!cost) throw new Error(`pago_tarjeta movement ${r.id}: the ${code} cost tracer did not price it`);
      if (cost.currency !== currency || Math.round(cost.amount * scale) !== Math.round(r.amount * scale)) {
        throw new Error(`pago_tarjeta movement ${r.id}: priced ${cost.amount} ${cost.currency.toUpperCase()} for a ${code} ${r.amount} payment`);
      }
      if (cost.clp == null) {
        // Paid with money held before the first document on file (`cashOpeningBalances.ts`): what it cost is
        // unknown, so the payment states no rate into the frame, like one that left in another currency.
        out.push({ date_iso: r.date_iso, amount: r.amount, paid: { amount: r.amount, currency } });
        continue;
      }
      out.push({ date_iso: r.date_iso, amount: r.amount, paid: { amount: cost.clp, currency: frame } });
    }
  }
  for (const r of traspasoOtherStreamLegs(accountId, currency)) {
    const date_iso = parseDdMmYyToIso(String(r.transaction_date ?? ""));
    if (!date_iso) {
      throw new Error(`traspaso link ${r.link_id}: unparsable ${code} line date ${JSON.stringify(r.transaction_date)}`);
    }
    const frameAmount = traspasoToLegInFrame(
      { amount: r.to_amount, currency: r.to_currency },
      frame,
      r.to_currency === frame ? null : debtFrameFxDateIso(accountId, r.statement_date),
      `traspaso link ${r.link_id}`
    );
    out.push({ date_iso, amount: r.amount, paid: { amount: frameAmount, currency: frame } });
  }
  return out;
}

/** A card line that pays its debt in a non-frame currency, with its amount in that currency. */
export type CcStreamPaymentLine = { statement_line_id: number; date_iso: string | null; amount: number };

/**
 * Whether a payment on `dateIso` may pay a facturación that is not on file: it is dated before the first
 * close known, or after the close that followed `paid`, in a run of months with no facturación on file.
 * `sorted` by close. A month after the last one on file is no gap: it has not closed, or its statement
 * is on its way.
 */
function paysFacturacionNotOnFile<T extends FacturacionWindowRow>(sorted: readonly T[], paid: T | null, dateIso: string): boolean {
  if (!paid) return true;
  const next = sorted[sorted.indexOf(paid) + 1];
  const missingMonth = addCalendarMonths(paid.billing_month, 1);
  if (!next || next.billing_month <= missingMonth) return false;
  // The missing facturación closed about a month after the one before it.
  return dateIso.slice(0, 7) > missingMonth || (dateIso.startsWith(missingMonth) && dateIso.slice(8) > paid.close_date_iso.slice(8));
}

/**
 * What a non-frame payment line in `currency` (a settlement credit, `isSettlementCreditLine` in `ccStreamStatementBilled.ts`)
 * shows in the card's billing frame (`cardBillingCurrency`): what was actually paid for it. It is
 * printed on the statement after the facturación it pays, so the rate of the facturación whose
 * statement prints it is the wrong one. In order:
 * - a divisas purchase paired with the line's payment: its pesos, on a peso frame only — a pairing
 *   is a peso transfer (`listCcPaymentPairings` throws on any other), so on another frame its pesos
 *   are no frame amount and the line falls to the facturación's rate. The line must be divisas
 *   payment evidence (`listCcPaymentEvidenceRows`: an ABONO DE DIVISAS no traspaso claims) and the
 *   converted payment the one with its card, date and dollars — whichever statement row printed
 *   that payment when it was paired;
 * - a traspaso de deuda's abono (`cc_traspaso_deuda_links`): minus what its cargo is booked at in
 *   the frame, as the owed walk values it;
 * - otherwise the rate of the facturación it paid ({@link facturacionPaidOn} — the window that
 *   facturación's paid rate sums over), `facturacionRate` being the rate its row shows (frame units
 *   per unit), rounded to the frame's coin;
 * - when that facturación is not on file ({@link paysFacturacionNotOnFile}), what was paid for it is not
 *   known: the line keeps its own day's rate and says so (`rate_source: "day"`), until the statement arrives.
 * A line with no date throws.
 */
export function streamPaymentLineFrameResolver(
  accountId: number,
  currency: string,
  facturaciones: readonly FacturacionWindowRow[],
  facturacionRate: (billingMonth: string) => number
): (line: CcStreamPaymentLine) => { value: number; rate_source: "paid" | "day" } {
  const frame = cardBillingCurrency(accountId);
  const divisasByLine = new Map<number, CcPaymentPairing>();
  // Pairings are peso transfers: their amount is a frame amount only on a peso frame.
  if (isHomeCurrency(frame)) {
    const divisasByKey = new Map<string, CcPaymentPairing>();
    for (const p of listCcPaymentPairings(accountId)) {
      if (p.currency === currency) divisasByKey.set(p.key, p);
    }
    // Keyed by line id: a header row's id is a statement id, never a line's.
    for (const r of listCcPaymentEvidenceRows(accountId)) {
      if (r.kind !== "line") continue;
      const paired = r.currency === currency ? divisasByKey.get(r.key) : undefined;
      if (paired) divisasByLine.set(r.id, paired);
    }
  }
  const traspasoFrameByLine = ccTraspasoLinkedFrameByOtherStreamLineId(accountId, currency, frame, (statementDate) =>
    debtFrameFxDateIso(accountId, statementDate)
  );
  const sorted = sortedByDistinctClose(facturaciones);
  return (line) => {
    const divisas = divisasByLine.get(line.statement_line_id);
    if (divisas) return { value: -divisas.amount_clp, rate_source: "paid" };
    const traspasoFrame = traspasoFrameByLine.get(line.statement_line_id);
    if (traspasoFrame != null) return { value: -traspasoFrame, rate_source: "paid" };
    if (!line.date_iso) {
      throw new Error(`Account ${accountId}: ${currency.toUpperCase()} payment line ${line.statement_line_id} has no date`);
    }
    const paid = facturacionPaidOn(sorted, line.date_iso);
    if (!paid || paysFacturacionNotOnFile(sorted, paid, line.date_iso)) {
      const value = convertCurrency(line.amount, currency, frame, line.date_iso, { side: "mid" });
      if (value == null) {
        throw new Error(`Account ${accountId}: no ${currency.toUpperCase()}/${frame.toUpperCase()} rate on or before ${line.date_iso} for payment line ${line.statement_line_id}`);
      }
      return { value: roundToCurrency(value, frame), rate_source: "day" };
    }
    return { value: roundToCurrency(line.amount * facturacionRate(paid.billing_month), frame), rate_source: "paid" };
  };
}

/** Whether the card ever billed in `currency` — only then do its facturaciones need a rate for it. */
export function accountHasStatementsIn(accountId: number, currency: string): boolean {
  return stmtHasStatementIn.get(accountId, currency) != null;
}

const stmtHasStatementIn = db.prepare(`SELECT 1 FROM cc_statements WHERE account_id = ? AND currency = ? LIMIT 1`);

/**
 * {@link facturacionStreamRates} over the account's own payments in `currency`, at `now`'s Chile
 * date, into the card's billing frame (`cardBillingCurrency`).
 */
export function facturacionStreamRatesForAccount(
  accountId: number,
  currency: string,
  facturaciones: readonly FacturacionWindowRow[],
  now: Date = new Date()
): Map<string, FacturacionStreamRate> {
  const todayYmd = chileWallClockAt(now).ymd;
  const frame = cardBillingCurrency(accountId);
  const pair = `${currency.toUpperCase()}/${frame.toUpperCase()}`;
  return facturacionStreamRates(facturaciones, streamDebtPaymentsForAccount(accountId, currency, frame), {
    frame,
    todayYmd,
    payByRate: (payByIso) => {
      // The statement debt frame: the stored close of pay-by − 1, one path for every currency.
      const rate = debtFramePerUnit(currency, frame, payByFxDateIso(payByIso));
      if (rate == null) {
        throw new Error(`Account ${accountId}: no ${pair} rate on or before ${payByFxDateIso(payByIso)}`);
      }
      return rate;
    },
    liveRate: () => {
      // Today's rate at the mid (live where the walk has a live pair), as the pay-by rate is a mid.
      const rate = convertCurrency(1, currency, frame, todayYmd, { side: "mid", now });
      if (rate == null || !(rate > 0)) {
        throw new Error(`Account ${accountId}: no ${pair} rate for ${todayYmd}`);
      }
      return rate;
    },
  });
}
