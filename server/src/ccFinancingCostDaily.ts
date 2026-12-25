/**
 * What a credit card actually COSTS, per day: the section-3 bank charges (intereses,
 * comisiones, impuestos) from the same statement evidence that drives the owed walk, dated on
 * the day they were charged, and the interest inside installment plans' cuotas, dated on the
 * purchase date (`ccInstallmentInterest.ts`).
 *
 * This is the card's P/L. Everything else that moves an owed balance — buying (borrowing),
 * paying, and the corrections the evidence anchors apply to our reconstruction of both — is
 * capital flow, so consumers derive the flow leg from the balance instead of summing events:
 *
 *   pl   = −financing                       (loss-negative, like the mortgage's cells)
 *   flow = −Δowed + financing               (capital into the debt is positive)
 *
 * which satisfies the liability identity `pl = prior_owed − owed − flow` exactly, on every
 * day, for every card. Deriving rather than summing matters because the stored anchors are
 * live-formula stamps: at a cierre the billing frame re-splits the same debt between facturado
 * and por-facturar and the balance steps by ~1M against a walk that saw no transaction (·1111,
 * 2026-06-19: +1.xxx.xxx). That is measurement noise in the buy/pay legs — attributing it to
 * "cost of financing" would be false. Only the charges the bank printed are cost.
 *
 * NOT a personal-capital source: card flows must stay out of `/flows/deposits`, the deposits
 * reconciliation, and the "aportes acum." companions — paying your own card moves wealth
 * between two accounts of one bucket, it does not add or remove any.
 */
import { cardBillingCurrency } from "./cards/cardCurrencies.js";
import { normalizedPostCloseLines } from "./ccBillingBalances.js";
import { ccInstallmentInterestWithCurrency } from "./ccInstallmentInterest.js";
import { historyTierMemo } from "./cacheRegistry.js";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import { roundToCurrency } from "./displayUnits.js";
import { ccPastRevaluationCostByDate, ccRevaluationCostByDate } from "./ccOwedWalk.js";
import type { CurrencyCode } from "./rates.js";
import { convertValue } from "./valueConvert.js";

/** A line of the owed walk's evidence stream, as the financing fold reads it (`normalizedPostCloseLines`). */
export type CcFinancingLineInput = {
  key: string;
  iso: string;
  /** A section-3 bank charge (intereses, comisiones, impuestos). */
  financing?: boolean;
  /** The line in the card's frame (statement frame); null when it bills nothing. */
  frame_value: number | null;
  /** The line in its own currency. */
  amount: number | null;
  currency: string;
};

/**
 * The bank's charges and plan interest per day in `unit` (pure): when `unit` is the card's frame,
 * each charge's frame value and the frame stream's plans' interest as they are, another stream's at
 * its purchase day's rate; in another unit each charge in the currency it was billed in and each
 * plan's interest in its plan's currency, converted once at its own day's rate at the debt side (`toUnit`: a charge adds to what is owed), so with the card's value
 * in that unit the derived flow is the evidence at each day's rate. Deduped by the owed walk's
 * keys, so a charge billed on both a web-paste and a PDF statement counts once. `throughYmd`
 * keeps only the charges dated on or before it, in another unit than the frame (a window that ends
 * before today reads no live rate; the frame's figures read none).
 */
export function financingChargesByDateInUnit(input: {
  lines: Iterable<CcFinancingLineInput>;
  /** The plans' interest, each in its plan's currency (`ccInstallmentInterestWithCurrency`; a plan is a contract in its statement's). */
  plans: readonly { iso: string; interest: number; currency: string }[];
  frame: string;
  unit: string;
  toUnit: (qty: number, from: string, iso: string) => number | null;
  throughYmd?: string | null;
  what: string;
}): Map<string, number> {
  const { frame, unit } = input;
  const throughYmd = input.throughYmd ?? null;
  const seen = new Set<string>();
  const byDate = new Map<string, number>();
  if (unit === frame) {
    for (const l of input.lines) {
      if (seen.has(l.key)) continue;
      seen.add(l.key);
      if (!l.financing) continue;
      if (l.frame_value == null || !Number.isFinite(l.frame_value) || l.frame_value === 0) continue;
      // Frame amounts with cents summed per day: to the frame's coin at each step.
      byDate.set(l.iso, roundToCurrency((byDate.get(l.iso) ?? 0) + l.frame_value, frame));
    }
    for (const plan of input.plans) {
      // A plan in another stream than the frame's: its interest at its purchase day's rate (debt side), like a charge in another unit.
      const v = plan.currency === frame ? plan.interest : input.toUnit(plan.interest, plan.currency, plan.iso);
      if (v == null || !Number.isFinite(v)) {
        throw new Error(`${input.what}: no ${plan.currency}→${frame} rate on or before ${plan.iso} for a plan's interest`);
      }
      byDate.set(plan.iso, roundToCurrency((byDate.get(plan.iso) ?? 0) + v, frame));
    }
    return byDate;
  }
  const add = (iso: string, qty: number, from: string) => {
    if (throughYmd != null && iso > throughYmd) return;
    const v = from === unit ? qty : input.toUnit(qty, from, iso);
    if (v == null || !Number.isFinite(v)) {
      throw new Error(`${input.what}: no ${from}→${unit} rate on or before ${iso} for a financing charge`);
    }
    byDate.set(iso, (byDate.get(iso) ?? 0) + v);
  };
  for (const l of input.lines) {
    if (seen.has(l.key)) continue;
    seen.add(l.key);
    if (!l.financing) continue;
    if (l.amount == null || !Number.isFinite(l.amount) || l.amount === 0) continue;
    add(l.iso, l.amount, l.currency);
  }
  for (const plan of input.plans) add(plan.iso, plan.interest, plan.currency);
  return byDate;
}

/** The plans' interest of a card, each in its plan's currency (its statement's, `planPrintedCuotaLines`). */
function planInterest(accountId: number): { iso: string; interest: number; currency: string }[] {
  return ccInstallmentInterestWithCurrency(accountId).map((p) => ({ iso: p.iso, interest: p.interest, currency: p.currency }));
}

/**
 * Financing cost per transaction date in the card's billing frame (`cardBillingCurrency`;
 * positive = cost): each charge's frame value and the plans' interest
 * ({@link financingChargesByDateInUnit} in the frame). Empty map for cards with no statements. The
 * underlying stream is memoized per account in the aggregation cache, so this is a cheap
 * in-memory fold.
 */
export function ccSection3FinancingFrameByDate(accountId: number): Map<string, number> {
  const frame = cardBillingCurrency(accountId);
  return ccChargesByDateInUnit(accountId, frame);
}

/** {@link financingChargesByDateInUnit} over the card's own evidence and plans. */
function ccChargesByDateInUnit(accountId: number, unit: CurrencyCode, throughYmd: string | null = null): Map<string, number> {
  const frame = cardBillingCurrency(accountId);
  const plans = planInterest(accountId);
  return financingChargesByDateInUnit({
    lines: normalizedPostCloseLines(accountId),
    plans,
    frame,
    unit,
    toUnit: (qty, from, iso) => convertValue(qty, from, unit, iso, "debt"),
    throughYmd,
    what: `card ${accountId}`,
  });
}

/**
 * The card's whole P/L as a cost per day (positive = loss) in `unit`: the bank's charges and plan
 * interest plus the fx revaluation of the sub-balances owed in another currency
 * (`ccRevaluationCostByDate`: in pesos the dollars owed — a loss when the peso falls — with each
 * dollar payment at the pesos actually paid; in dollars the pesos owed). With this cost the
 * derived flow `−Δowed + cost`, both in `unit`, is the evidence at each event's day rate, and
 * Σ of the days of a month is the month (the monthly rows read the same map).
 */
export function ccFinancingCostByDateInUnit(accountId: number, unit: CurrencyCode): Map<string, number> {
  const byDate = new Map(ccChargesByDateInUnit(accountId, unit));
  for (const [iso, cost] of ccRevaluationCostByDate(accountId, unit)) {
    byDate.set(iso, (byDate.get(iso) ?? 0) + cost);
  }
  return byDate;
}

/**
 * {@link ccFinancingCostByDateInUnit} through yesterday (Chile), kept in the history tier: every
 * closed month's window reads the same map, so a card's month rows fold its evidence once, not once
 * per month. A window ending on `toYmd` sums only the days up to it, which are the same entries, in
 * the same order, as a map cut at `toYmd`.
 */
function ccPastFinancingCostByDateInUnit(accountId: number, unit: CurrencyCode): ReadonlyMap<string, number> {
  const throughYmd = chileCalendarAddDays(chileCalendarTodayYmd(), -1);
  const memo = historyTierMemo<string, ReadonlyMap<string, number>>("cc_past_financing_cost");
  const key = `${accountId}|${unit}|${throughYmd}`;
  const hit = memo.get(key);
  if (hit) return hit;
  const byDate = new Map(ccChargesByDateInUnit(accountId, unit, throughYmd));
  for (const [iso, cost] of ccPastRevaluationCostByDate(accountId, unit)) {
    byDate.set(iso, (byDate.get(iso) ?? 0) + cost);
  }
  memo.set(key, byDate);
  return byDate;
}

/** {@link ccFinancingCostByDateInUnit} in pesos. */
export function ccFinancingCostClpByDate(accountId: number): Map<string, number> {
  return ccFinancingCostByDateInUnit(accountId, "clp");
}

/** Σ card cost (positive) in `unit` in the window `(fromYmd, toYmd]`: charges, plan interest and fx revaluation. */
export function ccFinancingCostBetweenInUnit(
  accountId: number,
  fromYmd: string,
  toYmd: string,
  unit: CurrencyCode
): number {
  // A window that ends before today reads evidence only — the charges through yesterday at their
  // own day's rate and the revaluation of past days, never today's live term —, so a closed
  // month's row can sit in the history tier. Same entries, same order, as the whole map.
  const byDate =
    toYmd < chileCalendarTodayYmd()
      ? ccPastFinancingCostByDateInUnit(accountId, unit)
      : ccFinancingCostByDateInUnit(accountId, unit);
  let sum = 0;
  for (const [iso, v] of byDate) {
    if (iso <= fromYmd || iso > toYmd) continue;
    sum += v;
  }
  return sum;
}
