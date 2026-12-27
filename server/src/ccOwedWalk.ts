/**
 * A credit card's owed balance on any date — including **today** — from the same frame: the last
 * anchor plus the signed evidence dated after it (charges +, PAGOs −, installment contracts at
 * full value on their purchase date).
 *
 * Per currency (docs/history/holdings-cards-plan.md, docs/any-currency-plan.md C3): the anchors
 * (`cc_owed_anchors`) and the evidence are kept in the currency the bank states them in — pesos,
 * dollars to the cent, any other currency to its smallest coin — and the value in pesos is each
 * sub-balance converted on its own at the date's rate (`convertCurrency`, debt side: a non-frame debt
 * at the buy rate; a currency the card is in credit in at the asset side; a peso sub-balance as it
 * is). An unpaid non-frame debt therefore follows the peso until it is paid. The value is pesos
 * whatever the card's billing frame: it is what the `valuations` cache and `accountMarkClpAtYmd`
 * hold (docs/history/card-billing-frame-plan.md). A card with no per-currency anchor (no plan ledger: the
 * anchor writer never ran for it) walks its CLP `valuations` rows as peso anchors — only a card
 * whose billing frame is pesos, for whom those values are its peso sub-balance.
 *
 * Today used to be valued by the live billing formula instead (facturado + cupo en cuotas −
 * cuota a pagar next mes). That is a different framing of the same debt, so the whole gap
 * between the two landed in today's delta: on 2026-07-23, with no purchase made that day,
 * ·6666 showed +1x.xxx — exactly one TGR cuota (9x.xxx ÷ 6) that the billing frame counts and
 * the evidence walk does not. Valuing today the same way as every other day makes a day with
 * no evidence read 0 by construction.
 *
 * The live billing formula still drives the billing surfaces (Balance total, detalle por mes),
 * where the billing frame is the point.
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import {
  addStoredToCcOwedMinor,
  addToCcOwed,
  ccOwedIn,
  emptyCcOwed,
  normalizedInstallmentPurchaseEvents,
  normalizedPostCloseLines,
  postCloseNativeAdjustment,
  sumCcOwed,
  type CcOwedMinor,
  type CcOwedNative,
} from "./ccBillingBalances.js";
import { streamDebtPaymentsForAccount } from "./ccFacturacionStreamRate.js";
import { cardOwedUnknownOn } from "./cards/cardReplacements.js";
import { cardCurrencyUnknownOn } from "./cards/cardStatementGaps.js";
import { assertCardFrameIsHome, cardBillingCurrency, cardStreams } from "./cards/cardCurrencies.js";
import { cacheKeyCcBillingPart } from "./cacheFamilies.js";
import { getAggregationCached } from "./cacheRegistry.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { lastOnOrBefore } from "./datedRows.js";
import { db } from "./db.js";
import { dbStateMemo } from "./dbStateMemo.js";
import { convertCurrency, convertFlow, type CurrencyCode } from "./rates.js";
import { fromMinorIn, HOME_CURRENCY, isHomeCurrency, roundToCurrency, roundToMinorIn } from "./displayUnits.js";
import { convertValue } from "./valueConvert.js";
import { assertValuationCurrency } from "./valuationValue.js";

export type CcOwedWalkMark = { value_clp: number; as_of_date: string };

/**
 * The currency of a card's VALUE on a date (`ccOwedNativeValueClp`, the walk marks): pesos, because
 * the card's `valuations` rows and `accountMarkClpAtYmd` are a peso cache by design — not its
 * billing frame (docs/history/card-billing-frame-plan.md, «The card's `valuations` rows stay one peso row
 * per anchor date»).
 */
const CARD_VALUE_CURRENCY: CurrencyCode = HOME_CURRENCY; // convention-ok: the card's value cache (valuations, accountMarkClpAtYmd) is pesos by design

/** Owed per currency on a date, with the anchor the walk started from. */
export type CcOwedByCurrencyMark = { owed: CcOwedNative; as_of_date: string };

// The frame first, then pesos, dollars and the rest by code: a peso card's maps keep the order
// they always had (pesos, dollars, …).
const ANCHOR_CURRENCY_ORDER_SQL = `CASE WHEN currency = @frame THEN 0 WHEN currency = 'clp' THEN 1 WHEN currency = 'usd' THEN 2 ELSE 3 END, currency`;
// Every anchor of a card. The frame needs no rank here: `emptyCcOwed` already holds its key first.
const stmtNativeAnchors = db.prepare(
  `SELECT as_of_date, currency, amount FROM cc_owed_anchors WHERE account_id = ?
   ORDER BY as_of_date, CASE WHEN currency = 'clp' THEN 1 WHEN currency = 'usd' THEN 2 ELSE 3 END, currency`
);
// Kept: the peso `valuations` rows are the card's value cache (one peso row per anchor date).
const stmtClpAnchorBefore = db.prepare(
  `SELECT as_of_date, value AS value_clp, currency FROM valuations
   WHERE account_id = ? AND as_of_date < ?
   ORDER BY as_of_date DESC LIMIT 1`
);
const stmtClpAnchorOnOrBefore = db.prepare(
  `SELECT as_of_date, value AS value_clp, currency FROM valuations
   WHERE account_id = ? AND as_of_date <= ?
   ORDER BY as_of_date DESC LIMIT 1`
);

/** One anchor date of a card with what it states per currency. */
type AnchorDay = { date: string; rows: readonly { currency: string; amount: number }[] };

/**
 * A card's per-currency anchors, ascending by date: read once per database state (a build walks
 * every card on every day), dropped by any write or a logged write of another connection.
 */
function nativeAnchorDays(accountId: number): readonly AnchorDay[] {
  return dbStateMemo("cc_owed_anchor_days", accountId, () => {
    const out: { date: string; rows: { currency: string; amount: number }[] }[] = [];
    for (const r of stmtNativeAnchors.all(accountId) as { as_of_date: string; currency: string; amount: number }[]) {
      let last = out.at(-1);
      if (last?.date !== r.as_of_date) {
        last = { date: r.as_of_date, rows: [] };
        out.push(last);
      }
      last.rows.push({ currency: r.currency, amount: r.amount });
    }
    return out;
  });
}

/** Whether the card has per-currency anchors (the anchor writer has run for it). */
export function ccHasNativeOwedAnchors(accountId: number): boolean {
  return nativeAnchorDays(accountId).length > 0;
}

function nativeAnchorOwed(frame: string, anchor: AnchorDay): CcOwedNative {
  const out = emptyCcOwed(frame);
  for (const r of anchor.rows) addToCcOwed(out, r.currency, r.amount);
  return out;
}

/**
 * A card with no per-currency anchors walks its peso `valuations` rows as anchors of its peso
 * sub-balance. That holds only for a card whose billing frame is pesos: for any other a peso
 * valuation is its value, not a sub-balance it owes, so this throws naming the card.
 */
function assertPesoValuationAnchors(accountId: number, where: string): void {
  assertCardFrameIsHome(accountId, `${where} (its peso valuations read as anchors: it has no per-currency anchor)`);
}

/**
 * What the card owes in each currency at `asOfYmd`, walked from the newest anchor on or before it
 * — strictly before when `strictlyBefore` (today's stamp is derived from this, so the walk for
 * that date must never start at it). With no such anchor a card billing in another currency than
 * pesos walks from zero on the eve of its opening (`cardOpeningEve`: its first dated line or plan),
 * so a line or a plan is debt from its own day in its own currency; null before the opening and for
 * a card with nothing on file. A peso-frame card reads null before its first anchor: its readers
 * take the billing balance there (`creditCardBillingBalanceTotalClpAsOf`), which the walk from zero
 * does not reproduce (the home copy's cards move on the days before their first anchor). Null too on a day
 * whose debt is not known (`cards/cardReplacements.ts`); a currency other than the frame's with no statement for the day
 * is left out.
 */
export function ccOwedByCurrencyAtYmd(
  accountId: number,
  asOfYmd: string,
  opts?: { strictlyBefore?: boolean }
): CcOwedByCurrencyMark | null {
  if (cardOwedUnknownOn(accountId, asOfYmd)) return null;
  const mark = ccOwedOnFileAtYmd(accountId, asOfYmd, opts);
  return mark && { ...mark, owed: knownOwed(accountId, asOfYmd, mark.owed) };
}

/** What is owed on `ymd` less the currencies whose statement of that day is missing (`cards/cardStatementGaps.ts`). */
function knownOwed(accountId: number, ymd: string, owed: CcOwedNative): CcOwedNative {
  const unknown = Object.keys(owed).filter((c) => cardCurrencyUnknownOn(accountId, c, ymd));
  if (unknown.length === 0) return owed;
  return Object.fromEntries(Object.entries(owed).filter(([c]) => !unknown.includes(c)));
}

/** {@link ccOwedByCurrencyAtYmd} by what is on file, for a card that may have been replaced too: only to tell whether that matters. */
export function ccOwedOnFileAtYmd(accountId: number, asOfYmd: string, opts?: { strictlyBefore?: boolean }): CcOwedByCurrencyMark | null {
  const strict = opts?.strictlyBefore ?? asOfYmd >= chileCalendarTodayYmd();
  const frame = cardBillingCurrency(accountId);
  const anchorDays = nativeAnchorDays(accountId);
  if (anchorDays.length > 0) {
    const anchor = lastOnOrBefore(anchorDays, asOfYmd, { strictlyBefore: strict });
    if (!anchor) return ccOwedFromOpening(accountId, frame, asOfYmd);
    const d = anchor.date;
    const adj = postCloseNativeAdjustment(accountId, d, asOfYmd, { includeInstallmentPurchases: true });
    return { owed: sumCcOwed(frame, nativeAnchorOwed(frame, anchor), adj), as_of_date: d };
  }
  const row = (strict ? stmtClpAnchorBefore : stmtClpAnchorOnOrBefore).get(accountId, asOfYmd) as
    | { as_of_date: string; value_clp: number; currency: string }
    | undefined;
  if (!row) return ccOwedFromOpening(accountId, frame, asOfYmd);
  assertPesoValuationAnchors(accountId, "ccOwedByCurrencyAtYmd");
  assertValuationCurrency(row.currency, frame, "ccOwedByCurrencyAtYmd");
  if (!Number.isFinite(row.value_clp)) return null;
  const adj = postCloseNativeAdjustment(accountId, row.as_of_date, asOfYmd, {
    includeInstallmentPurchases: true,
  });
  return { owed: sumCcOwed(frame, { [frame]: row.value_clp }, adj), as_of_date: row.as_of_date };
}

/**
 * The eve of a card's opening: the day before its first dated evidence (a statement line or a cuota
 * plan's purchase, the walk's own entries), where the walk starts from an implicit zero anchor.
 * Null for a card with nothing on file.
 */
function cardOpeningEve(accountId: number): string | null {
  let first: string | null = null;
  for (const e of [...normalizedPostCloseLines(accountId), ...normalizedInstallmentPurchaseEvents(accountId)]) {
    if (e.amount != null && (first == null || e.iso < first)) first = e.iso;
  }
  return first == null ? null : addDaysIso(first, -1);
}

/** {@link ccOwedByCurrencyAtYmd} with no anchor on file before the date: the walk from zero on the card's opening eve. */
function ccOwedFromOpening(accountId: number, frame: string, asOfYmd: string): CcOwedByCurrencyMark | null {
  if (isHomeCurrency(frame)) return null;
  const eve = cardOpeningEve(accountId);
  if (eve == null || asOfYmd <= eve) return null;
  return { owed: postCloseNativeAdjustment(accountId, eve, asOfYmd, { includeInstallmentPurchases: true }), as_of_date: eve };
}

/**
 * Pesos per unit a card's sub-balance in `currency` is valued at on `ymd`: the buy rate for a debt,
 * the sell rate for a credit; 1 for a peso sub-balance.
 */
export function ccOwedRateClp(currency: CurrencyCode, owed: number, ymd: string): number | null {
  return convertCurrency(1, currency, CARD_VALUE_CURRENCY, ymd, { side: owed < 0 ? "asset" : "debt" });
}

/** Pesos per unit of a sub-balance of `qty` in `currency` (`ccOwedRateClp` at a date); null when not on file. */
export type CcOwedRateLookup = (currency: CurrencyCode, qty: number) => number | null;

/**
 * The pure core of {@link ccOwedNativeValueClp}: every non-zero sub-balance converted on its own at
 * `rateOf` — no currency is special, a peso one converts at 1 —, the sum to the peso. Null when a
 * sub-balance has no rate.
 */
export function ccOwedValueClpWith(owed: Readonly<CcOwedNative>, rateOf: CcOwedRateLookup): number | null {
  let sum = 0;
  for (const [c, qty] of Object.entries(owed)) {
    if (qty === 0) continue;
    const rate = rateOf(c, qty);
    if (rate == null) return null;
    sum += qty * rate;
  }
  return roundToCurrency(sum, CARD_VALUE_CURRENCY);
}

/** {@link ccOwedValueClpWith}, throwing `what` and the sub-balances that have no rate instead of null. */
export function ccOwedValueClpOrThrowWith(owed: Readonly<CcOwedNative>, rateOf: CcOwedRateLookup, what: string): number {
  const v = ccOwedValueClpWith(owed, rateOf);
  if (v != null) return v;
  const unrated = Object.entries(owed)
    .filter(([c, q]) => q !== 0 && rateOf(c, q) == null)
    .map(([c, q]) => `${q} ${c}`)
    .join(", ");
  throw new Error(`${what}: no rate into ${CARD_VALUE_CURRENCY} to value ${unrated} of card debt`);
}

/** A per-currency owed in pesos at `ymd`'s rate (the card's value). Null when a sub-balance has no rate on file. */
export function ccOwedNativeValueClp(owed: Readonly<CcOwedNative>, ymd: string): number | null {
  return ccOwedValueClpWith(owed, (c, qty) => ccOwedRateClp(c, qty, ymd));
}

/** Owed in pesos at `asOfYmd` (see {@link ccOwedByCurrencyAtYmd}); `as_of_date` is the anchor's. */
export function ccOwedClpAtYmd(
  accountId: number,
  asOfYmd: string,
  opts?: { strictlyBefore?: boolean }
): CcOwedWalkMark | null {
  const mark = ccOwedByCurrencyAtYmd(accountId, asOfYmd, opts);
  if (!mark) return null;
  const value_clp = ccOwedNativeValueClp(mark.owed, asOfYmd);
  return value_clp == null ? null : { value_clp, as_of_date: mark.as_of_date };
}

/**
 * Owed at `asOfYmd` walked from the newest anchor **strictly before** it, so writing a stamp
 * for that same date can never make the walk circular (the stamp is derived from this).
 * `as_of_date` reports the anchor the walk started from, matching the historical branch.
 */
export function ccOwedWalkClpAtYmd(accountId: number, asOfYmd: string): CcOwedWalkMark | null {
  return ccOwedClpAtYmd(accountId, asOfYmd, { strictlyBefore: true });
}

/**
 * The card's fx P/L as a COST (positive = loss) per day, in `unit`: each sub-balance the card
 * owes in another currency than `unit`, re-valued from the previous day's rate to this day's —
 * `owed_c(d−1) · (R_c(d) − R_c(d−1))`, `R_c` the rate of currency `c` into `unit` at the side the
 * sub-balance is valued at (debt while owed, asset while in credit; a day the side flips uses
 * each day's own). In pesos that is every non-frame sub-balance (the peso one is the unit); in
 * dollars the peso one and any other (the dollars are dollars). With the value `V(d) = Σ_c owed_c(d) · R_c(d)`,
 * `V(d) − V(d−1)` is the day's evidence at the day's rate plus this term, so the card's derived
 * flow (`−ΔV + cost`) is the evidence and its P/L carries the revaluation.
 *
 * **A dollar payment counts at the pesos actually paid** (in any unit but dollars, where the
 * dollars are the payment): where a payment of the
 * dollar debt has its real rate on file (`streamDebtPaymentsForAccount`: the divisas purchase paired
 * with it, a traspaso de deuda's peso leg, the traced cost of dollars paid from a USD cash
 * account), the payment day's term adds `pesos paid − dollars paid · R(d)`: the paid dollars are
 * revalued to the real rate instead of the day's, so their fx P/L that day is
 * `dollars · (real rate − R(d−1))` and the payment's flow is the pesos paid. A facturación's
 * whole currency P/L is then the pesos paid less its charges' pesos when made. In general the
 * payment counts at what left for it (`StreamDebtPayment.paid`, in the currency it left in: the
 * card's frame), converted into `unit` as a flow of the day. A payment with no real rate on file
 * (one that left in the debt's own currency) keeps the day's.
 *
 * Past days are memoized with the card's other satellites (dropped with its billing detail);
 * today's term reads the live rate on each call.
 */
export function ccRevaluationCostByDate(accountId: number, unit: CurrencyCode): Map<string, number> {
  const today = chileCalendarTodayYmd();
  const past = pastRevaluation(accountId, unit, today);
  const out = new Map(past.byDate);
  if (past.lastPast != null && !cardOwedUnknownOn(accountId, today) && !cardOwedUnknownOn(accountId, past.lastPastDay!)) {
    const cur: CcOwedNative = ccOwedByCurrencyAtYmd(accountId, today)?.owed ?? emptyCcOwed(cardBillingCurrency(accountId));
    const term = revaluationTerm(accountId, unit, past.lastPast, cur, past.lastPastDay!, today, past.paymentsByDay.get(today));
    if (term != null && term !== 0) out.set(today, term);
  }
  return out;
}

/**
 * {@link ccRevaluationCostByDate} over the days before Chile today alone: stored rates only, no
 * live rate read (a window that ends before today, such as a closed month's row).
 */
export function ccPastRevaluationCostByDate(accountId: number, unit: CurrencyCode): ReadonlyMap<string, number> {
  return pastRevaluation(accountId, unit, chileCalendarTodayYmd()).byDate;
}

function pastRevaluation(accountId: number, unit: CurrencyCode, today: string): RevaluationPast {
  return getAggregationCached(cacheKeyCcBillingPart(accountId, `reval|${unit}|${today}`), () =>
    buildRevaluation(accountId, unit, today)
  );
}

/** Rate of one `c` into `unit` on `day` at the side a sub-balance of `qty` is valued at. */
function subBalanceRate(c: CurrencyCode, unit: CurrencyCode, qty: number, day: string): number | null {
  return convertValue(1, c, unit, day, qty < 0 ? "asset" : "debt");
}

/**
 * Per non-frame currency, what was paid of it that day with a real rate on file, by the currency the
 * money left in: the amount of the debt paid and what left for it (`StreamDebtPayment.paid`).
 */
type RealRatePayments = Map<string, Map<string, { amount: number; paid: number }>>;

function revaluationTerm(
  accountId: number,
  unit: CurrencyCode,
  prev: Readonly<CcOwedNative>,
  cur: Readonly<CcOwedNative>,
  prevDay: string,
  day: string,
  paid: RealRatePayments | undefined
): number | null {
  // A sub-balance on no document on either day has no revaluation between them.
  const skip = (c: string) => c === unit || cardCurrencyUnknownOn(accountId, c, day) || cardCurrencyUnknownOn(accountId, c, prevDay);
  let term = 0;
  // Each sub-balance the card owes in another currency than the unit (the card's NATIVE
  // currencies, what its statements bill in — not display units).
  for (const [c, owedPrev] of Object.entries(prev)) {
    if (skip(c)) continue;
    if (owedPrev !== 0) {
      const rPrev = subBalanceRate(c, unit, owedPrev, prevDay);
      const rCur = subBalanceRate(c, unit, ccOwedIn(cur, c), day);
      if (rPrev == null || rCur == null) return null;
      term += owedPrev * rCur - owedPrev * rPrev;
    }
  }
  for (const [c, byPaidCurrency] of paid ?? []) {
    if (skip(c)) continue;
    for (const [paidCurrency, p] of byPaidCurrency) {
      if (p.amount === 0) continue;
      // The paid amount leaves the debt at what actually left for it, in `unit`: that money as a
      // flow of the day (identity when it left in the unit), against the amount at the day's rate.
      const rCur = subBalanceRate(c, unit, ccOwedIn(cur, c), day);
      if (rCur == null) return null;
      term += convertFlow(p.paid, paidCurrency, unit, day) - p.amount * rCur;
    }
  }
  return term;
}

type RevaluationPast = {
  byDate: Map<string, number>;
  lastPastDay: string | null;
  lastPast: CcOwedNative | null;
  paymentsByDay: Map<string, RealRatePayments>;
};

/**
 * The card's walk anchors per currency: the native ones, else its CLP `valuations` rows as peso
 * anchors (a card whose billing frame is pesos only — see `assertPesoValuationAnchors`).
 */
function walkAnchorsBefore(accountId: number, today: string): { as_of_date: string; owed: CcOwedNative }[] {
  const anchors = storedWalkAnchorsBefore(accountId, today);
  // A non-peso card's walk starts from zero on its opening eve when its evidence predates its first
  // anchor (`ccOwedFromOpening`), so those days revalue too.
  const frame = cardBillingCurrency(accountId);
  const eve = isHomeCurrency(frame) ? null : cardOpeningEve(accountId);
  if (eve != null && eve < today && (anchors.length === 0 || eve < anchors[0]!.as_of_date)) {
    anchors.unshift({ as_of_date: eve, owed: emptyCcOwed(frame) });
  }
  return anchors;
}

function storedWalkAnchorsBefore(accountId: number, today: string): { as_of_date: string; owed: CcOwedNative }[] {
  const frame = cardBillingCurrency(accountId);
  if (ccHasNativeOwedAnchors(accountId)) {
    const rows = db
      .prepare(
        `SELECT as_of_date, currency, SUM(amount) AS amount FROM cc_owed_anchors
         WHERE account_id = @account_id AND as_of_date < @today GROUP BY as_of_date, currency
         ORDER BY as_of_date, ${ANCHOR_CURRENCY_ORDER_SQL}`
      )
      .all({ account_id: accountId, today, frame }) as { as_of_date: string; currency: string; amount: number }[];
    const out: { as_of_date: string; owed: CcOwedNative }[] = [];
    for (const r of rows) {
      let last = out.at(-1);
      if (last?.as_of_date !== r.as_of_date) {
        last = { as_of_date: r.as_of_date, owed: emptyCcOwed(frame) };
        out.push(last);
      }
      addToCcOwed(last.owed, r.currency, r.amount);
    }
    return out;
  }
  const rows = db
    .prepare(
      `SELECT as_of_date, value, currency FROM valuations WHERE account_id = ? AND as_of_date < ? ORDER BY as_of_date`
    )
    .all(accountId, today) as { as_of_date: string; value: number; currency: string }[];
  if (rows.length > 0) assertPesoValuationAnchors(accountId, "ccRevaluationCostByDate");
  return rows
    .filter((r) => Number.isFinite(r.value))
    .map((r) => {
      assertValuationCurrency(r.currency, frame, "ccRevaluationCostByDate peso anchors");
      return { as_of_date: r.as_of_date, owed: { [frame]: r.value } };
    });
}

/**
 * The payments of each non-frame debt with a real rate on file (`streamDebtPaymentsForAccount`), per
 * day: what left for each, in the card's frame. A payment whose money left in another currency
 * (the debt's own, or pesos buying euros for a dollar card) states no rate into the frame
 * (decision 6 of docs/history/card-billing-frame-plan.md) and keeps the day's.
 */
function realRatePaymentsByDay(accountId: number): Map<string, RealRatePayments> {
  const out = new Map<string, RealRatePayments>();
  const frame = cardBillingCurrency(accountId);
  for (const { currency } of cardStreams(accountId).filter((s) => !s.frame)) {
    for (const p of streamDebtPaymentsForAccount(accountId, currency, frame)) {
      if (p.paid.currency !== frame) continue;
      const day = out.get(p.date_iso) ?? new Map();
      const byPaid = day.get(currency) ?? new Map<string, { amount: number; paid: number }>();
      const prev = byPaid.get(p.paid.currency) ?? { amount: 0, paid: 0 };
      byPaid.set(p.paid.currency, { amount: prev.amount + p.amount, paid: prev.paid + p.paid.amount });
      day.set(currency, byPaid);
      out.set(p.date_iso, day);
    }
  }
  return out;
}

/** Every day from the first anchor through yesterday, swept once: the walk per currency per day, then its revaluation. */
function buildRevaluation(accountId: number, unit: CurrencyCode, today: string): RevaluationPast {
  const byDate = new Map<string, number>();
  const frame = cardBillingCurrency(accountId);
  const anchors = walkAnchorsBefore(accountId, today);
  if (anchors.length === 0) return { byDate, lastPastDay: null, lastPast: null, paymentsByDay: new Map() };
  const entries = [...normalizedPostCloseLines(accountId), ...normalizedInstallmentPurchaseEvents(accountId)]
    .filter((e) => e.amount != null)
    .sort((a, b) => a.iso.localeCompare(b.iso));
  const paymentsByDay = realRatePaymentsByDay(accountId);

  // owed_c(d) for d in [first anchor, yesterday]: the anchor on or before d plus the deduped
  // evidence in (anchor, d] — the walk's own rule (`postCloseNativeAdjustment`), swept window by
  // window.
  const owedByDay: { day: string; owed: CcOwedNative }[] = [];
  const yesterday = addDaysIso(today, -1);
  let entryIdx = 0;
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i]!;
    const end = i + 1 < anchors.length ? addDaysIso(anchors[i + 1]!.as_of_date, -1) : yesterday;
    while (entryIdx < entries.length && entries[entryIdx]!.iso <= a.as_of_date) entryIdx++;
    const seen = new Set<string>();
    const adj: CcOwedMinor = emptyCcOwed(frame);
    let j = entryIdx;
    for (let d = a.as_of_date; d <= end; d = addDaysIso(d, 1)) {
      if (d > a.as_of_date) {
        while (j < entries.length && entries[j]!.iso <= d) {
          const e = entries[j]!;
          if (!seen.has(e.key)) {
            seen.add(e.key);
            addStoredToCcOwedMinor(adj, e.currency, e.amount!);
          }
          j++;
        }
      }
      const owed: CcOwedNative = emptyCcOwed(frame);
      for (const c of new Set([...Object.keys(a.owed), ...Object.keys(adj)])) {
        owed[c] = fromMinorIn(roundToMinorIn(ccOwedIn(a.owed, c), c) + (adj[c] ?? 0), c);
      }
      owedByDay.push({ day: d, owed });
    }
  }
  for (let i = 1; i < owedByDay.length; i++) {
    const prev = owedByDay[i - 1]!;
    const cur = owedByDay[i]!;
    // A debt that is not known on either day has no revaluation between them.
    if (cardOwedUnknownOn(accountId, cur.day) || cardOwedUnknownOn(accountId, prev.day)) continue;
    const term = revaluationTerm(accountId, unit, prev.owed, cur.owed, prev.day, cur.day, paymentsByDay.get(cur.day));
    if (term != null && term !== 0) byDate.set(cur.day, term);
  }
  const last = owedByDay.at(-1)!;
  return { byDate, lastPastDay: last.day, lastPast: last.owed, paymentsByDay };
}
