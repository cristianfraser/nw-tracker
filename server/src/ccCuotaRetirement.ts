/**
 * When a facturación's billed cuotas actually LEAVE the «deuda en cuotas» line.
 *
 * The schedule frame drops a cycle's cuotas at its pay-by (PAGAR HASTA), but the real
 * payment usually lands days earlier — the bank frees «cupo utilizado en cuotas» the day
 * the payment posts, so between the payment and the pay-by the schedule frame overstates
 * installment debt and the daily chart showed «deuda en cuotas» ABOVE «saldo total»
 * (payments 2025-01-31, 2026-02-27, … on the ·0781 master). This module dates each
 * facturación's cuota drop at the real payment when statement evidence exists, and
 * falls back to the pay-by when it does not — so an evidence-less month behaves exactly
 * as before.
 *
 * Attribution (a payment is not labeled with its facturación):
 *   1. Exact pass: a payment whose amount equals a closed facturación's facturado
 *      (oldest such, close on/before the payment date) pays that facturación wholly.
 *      Exact-first prevents the off-by-one cascade an evidence hole would cause: with
 *      accumulate-only, one undated payment (fact 2025-10) makes every later payment
 *      land one facturación back.
 *   2. Accumulate pass: remaining payments (partial/multi-leg months, e.g. the Feb-2025
 *      8.xxx.xxx paid 3M + 3M + 2.xxx.xxx) fill the oldest closed facturación with
 *      capacity left, spilling forward.
 *   Within a facturación the cuota component retires FIRST (cuotas-first): it is the only
 *   whole-coin rule that keeps saldo total ≥ deuda en cuotas mid-cycle — cuotas-last
 *   recreates the crossing as soon as cumulative payments exceed facturado − cuota.
 *   A payment dated after the pay-by retires late (frame-consistent with the owed walk);
 *   leftover money with no closed facturación to pay is discarded.
 *
 * Every amount is in one stream's currency (docs/card-statement-streams-plan.md §C: a plan is a
 * contract in its statement's currency, so each stream's cuotas retire against that stream's
 * payments — a dollar stream's ABONO DE DIVISAS), and the arithmetic is in that currency's smallest
 * coin (whole pesos, a dollar or euro stream's cents).
 */
import { minorAmountSql } from "./moneySql.js";
import { cacheKeyCcBillingPart } from "./cacheFamilies.js";
import { getAggregationCached } from "./cacheRegistry.js";
import { normalizeTransactionDateIso } from "./ccInstallmentPayBy.js";
import { paymentLinesInStream } from "./cards/purchases.js";
import { headerCarriedByBodyLine, headerPaymentEvents, statementPaymentKey } from "./cards/headerPayments.js";
import { db } from "./db.js";
import { cardBillingCurrency } from "./cards/cardCurrencies.js";
import { roundToCurrency } from "./displayUnits.js";

/** A dated payment of a stream's billed debt, in the stream's currency. */
export type StreamPaymentEvent = { iso: string; amount: number };

export type CuotaRetirementMonth = {
  /** Billing month (YYYY-MM). */
  month: string;
  /** Plan cuotas billed at this month's close (0 for capacity-only months), in the stream's currency. */
  cuota: number;
  /** Fallback drop date (PAGAR HASTA / derived ~10th); null = month cannot drop at all. */
  pay_by_iso: string | null;
  /** Statement close date; null = not closed (open/projected/manual) — never evidence-paid. */
  close_iso: string | null;
  /** The stream's statement's facturado (payment capacity); null = header unknown, capacity clamps to the cuota. */
  facturado: number | null;
};

export type CuotaRetirementResult = {
  /** Dated cuota drops (positive, in the stream's currency) for the daily deuda-en-cuotas walk. */
  drops: { iso: string; amount: number }[];
  /** Billing month → date its cuota component fully retired via payment evidence. */
  retired_on_by_month: Map<string, string>;
};

/**
 * Dated payments of billed debt in one stream of a CC master (`currency`; the cuota retirement reads
 * each stream's for that stream's plans): payment lines (stored kind
 * `card_payment` — PAGO, MONTO CANCELADO, ABONO, as the open-month sums read it) of the stream's
 * statements, plus its dated header payments and the dated legs of its undated ones
 * (`headerPaymentEvents`, one reader for every stream: an undated header is invisible here). The
 * mirror-pair evidence collector (`ccPaymentMirrors.ts`) reads the same lines and headers through
 * the same predicate and date readers. Versions and the legacy line+header double-description of
 * one payment collapse on (date, amount), lines preferred; a header a payment line of its own
 * statement carries is that line's payment whatever date each prints. Everything is in the stream's currency:
 * a payment in another stream never pays this one's facturado.
 */
export function listStreamPaymentEventsForAccount(accountId: number, currency: string): StreamPaymentEvent[] {
  return getAggregationCached(cacheKeyCcBillingPart(accountId, `pago_events|${currency}`), () => {
    const lineRows = paymentLinesInStream(accountId, currency);
    const { headers, legs } = headerPaymentEvents(accountId, currency, { dated: true });

    const byKey = new Map<string, StreamPaymentEvent>();
    // A header a payment line of its own statement carries is that line's payment (`headerCarriedByBodyLine`).
    const bodyPayments = new Set(lineRows.map((r) => statementPaymentKey(r.statement_id, currency, r.amount)));
    for (const r of lineRows) {
      const iso = normalizeTransactionDateIso(r.transaction_date);
      if (!iso) continue;
      const amount = roundToCurrency(Math.abs(r.amount), currency);
      if (amount === 0) continue;
      const key = `${iso}|${amount}`;
      if (!byKey.has(key)) byKey.set(key, { iso, amount });
    }
    for (const h of headers) {
      if (headerCarriedByBodyLine(h, bodyPayments)) continue;
      const iso = h.paid_on!;
      const key = `${iso}|${h.amount}`;
      if (!byKey.has(key)) byKey.set(key, { iso, amount: h.amount });
    }
    for (const r of legs) {
      const key = `${r.paid_on}|${r.amount}`;
      if (!byKey.has(key)) byKey.set(key, { iso: r.paid_on, amount: r.amount });
    }
    return [...byKey.values()].sort((a, b) => a.iso.localeCompare(b.iso));
  });
}

/**
 * Facturado header by statement close date (ISO) of one stream of a CC master (`currency`) — the
 * payment capacity source for callers that assemble retirement months without the facturaciones
 * view (the installment months builder, which the billing-detail cache builds ON TOP of —
 * reading the view from there would recurse). The stream's statements, in its currency: a stream's
 * cuotas retire against its own payments (docs/card-statement-streams-plan.md §C).
 */
export function streamFacturadoByCloseIso(accountId: number, currency: string): Map<string, number> {
  // The frame stream keeps its cache key (`clp_facturado_by_close`, docs/card-billing-frame-plan.md).
  const part = currency === cardBillingCurrency(accountId) ? `clp_facturado_by_close` : `facturado_by_close|${currency}`;
  return getAggregationCached(
    cacheKeyCcBillingPart(accountId, part),
    () => {
      const rows = db
        .prepare(
          `SELECT statement_date, ${minorAmountSql("monto_facturado_minor", "currency")} AS amt
           FROM cc_statements
           WHERE account_id = ? AND currency = ?
             AND ${minorAmountSql("monto_facturado_minor", "currency")} IS NOT NULL AND ${minorAmountSql("monto_facturado_minor", "currency")} > 0`
        )
        .all(accountId, currency) as { statement_date: string; amt: number }[];
      const out = new Map<string, number>();
      for (const r of rows) {
        const iso = normalizeTransactionDateIso(r.statement_date);
        if (!iso) continue;
        if (!out.has(iso)) out.set(iso, roundToCurrency(r.amt, currency));
      }
      return out;
    }
  );
}

/**
 * Pure retirement computation — see the module doc for the attribution rules. `minorDigits`: the
 * frame currency's (0 for pesos, 2 for dollars); the arithmetic runs in its smallest coin.
 */
export function computeCuotaRetirements(
  months: readonly CuotaRetirementMonth[],
  payments: readonly StreamPaymentEvent[],
  minorDigits: number
): CuotaRetirementResult {
  const coin = 10 ** minorDigits;
  const toCoins = (x: number) => Math.round(x * coin);
  const ms = months
    .map((m) => ({
      month: m.month,
      payByIso: m.pay_by_iso,
      closeIso: m.close_iso,
      cuotaLeft: Math.max(0, toCoins(m.cuota)),
      // A payment can never cover more than the facturado; an unknown header still must
      // let an attributed payment retire the cuota it bills.
      capacityLeft: Math.max(m.facturado != null ? toCoins(m.facturado) : 0, Math.max(0, toCoins(m.cuota))),
      evidenceRetiredOn: null as string | null,
    }))
    .sort((a, b) => a.month.localeCompare(b.month));
  const pays = [...payments]
    .filter((p) => Number.isFinite(p.amount) && p.amount > 0)
    .sort((a, b) => a.iso.localeCompare(b.iso))
    .map((p) => ({ iso: p.iso, coins: toCoins(p.amount) }));

  const drops: { iso: string; amount: number }[] = [];
  const retire = (m: (typeof ms)[number], iso: string, coins: number): void => {
    if (coins <= 0) return;
    drops.push({ iso, amount: coins / coin });
    m.cuotaLeft -= coins;
    if (m.cuotaLeft <= 0) m.evidenceRetiredOn = iso;
  };

  // Pass 1 — a payment equal to a facturado to the coin claims that facturación wholly (no band:
  // none of the 234 real payments sat 1–2 coins off one, 2026-11-30).
  const exactMatched = new Set<(typeof pays)[number]>();
  for (const p of pays) {
    const m = ms.find(
      (x) =>
        x.closeIso != null &&
        x.closeIso <= p.iso &&
        x.capacityLeft > 0 &&
        x.capacityLeft === p.coins
    );
    if (!m) continue;
    exactMatched.add(p);
    retire(m, p.iso, Math.min(m.cuotaLeft, p.coins));
    m.capacityLeft = 0;
  }

  // Pass 2 — partial/multi-leg payments accumulate oldest-first, cuotas-first.
  for (const p of pays) {
    if (exactMatched.has(p)) continue;
    let amt = p.coins;
    for (const m of ms) {
      if (amt <= 0) break;
      if (m.closeIso == null || m.closeIso > p.iso || m.capacityLeft <= 0) continue;
      const applied = Math.min(amt, m.capacityLeft);
      retire(m, p.iso, Math.min(m.cuotaLeft, applied));
      m.capacityLeft -= applied;
      amt -= applied;
    }
  }

  // Remainders (no evidence, or evidence short of the cuota) keep the schedule frame.
  const retired_on_by_month = new Map<string, string>();
  for (const m of ms) {
    if (m.cuotaLeft > 0) {
      if (m.payByIso != null) drops.push({ iso: m.payByIso, amount: m.cuotaLeft / coin });
      continue;
    }
    if (m.evidenceRetiredOn != null) retired_on_by_month.set(m.month, m.evidenceRetiredOn);
  }
  return { drops, retired_on_by_month };
}
