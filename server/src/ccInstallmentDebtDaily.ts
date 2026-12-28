/**
 * Daily «deuda en cuotas» for a CC master: +full contract value on each schedule purchase's
 * date, −each facturación's billed cuotas when that facturación is actually PAID (real payment
 * evidence, cuotas-first — see `ccCuotaRetirement.ts`), falling back to the pay-by date
 * (`facturaciones.pay_by_iso`; ~10th of the following month when a closed statement never printed
 * one) for evidence-less months and future cycles. Serves the daily historial chart alongside the
 * per-day owed walk — on a card's own page and, per billing frame (`…ForAccounts`), on the Pasivos
 * / credit-card group pages.
 *
 * In the card's billing frame (`cardBillingCurrency`, docs/history/card-billing-frame-plan.md): a plan is a
 * contract in its statement's currency (docs/history/card-statement-streams-plan.md §C), so the walk is one
 * sub-balance per plan currency — the frame stream's as it is, every other stream's converted at
 * each date's rate (debt side), as the owed walk values a card's sub-balances —; a pending cuota
 * purchase is its principal in the frame, and «saldo total» is the card's owed sub-balances valued in
 * the frame on the day ({@link cardOwedInFrameAtYmd}) — never its value in pesos.
 */
import { cardDebtKnownThrough, cardOwedUnknownOn, cardOwesNothingFrom, owedLessSettled } from "./cards/cardDebtKnown.js";
import { cardCurrencyUnknownOn } from "./cards/cardStatementGaps.js";
import { accountMarkClpAtYmd } from "./accountMarkClpAtYmd.js";
import { billingDetailCacheForAccount } from "./ccBillingDetailCache.js";
import {
  facturacionPlanCuotasByStream,
  facturadoOtherStreamIn,
  facturadoFromOpenMonthStatementLines,
  pendingCuotaPurchaseLines,
  type CcFacturacionRow,
} from "./ccBillingViews.js";
import {
  computeCuotaRetirements,
  listStreamPaymentEventsForAccount,
  type CuotaRetirementMonth,
} from "./ccCuotaRetirement.js";
import { planPrepaymentRows } from "./ccPlanPrepaymentsRead.js";
import { planRows } from "./cards/purchases.js";
import { ccLedgerMonthEndIso, listSchedulePurchaseEvents } from "./ccInstallmentLedgerDb.js";
import { billingMonthForManualLedgerPurchase } from "./cards/facturacion.js";
import { cardBillingCurrency, cardNonFramePlanCurrencies } from "./cards/cardCurrencies.js";
import { ccOwedByCurrencyAtYmd } from "./ccOwedWalk.js";
import {
  buildCcInstallmentDebtDailySeries,
  type CcHistorialMonthLines,
  type CcPlanDebtEvent,
} from "./creditCardChartSeries.js";
import { cardFrameOwedIn, cardValueInUnit } from "./cardValueInUnit.js";
import { currencyMinorDigits, isHomeCurrency, roundToCurrency } from "./displayUnits.js";
import { convertCurrency } from "./rates.js";
import { chileCalendarTodayYmd } from "./chileDate.js";

/** Future daily point of the installment plan simulation (the card's billing frame; past today, one per calendar day). */
export type CcPlanTailPoint = {
  as_of_date: string;
  /** Plan «deuda en cuotas» that day (continues the historical daily cupo walk). */
  plan_debt: number;
  /** Saldo total owed that day = plan debt + the open cycle's unpaid non-installment carry. */
  balance: number;
};

function tenthOfNextMonthIso(billingMonth: string): string | null {
  const m = /^(\d{4})-(\d{2})$/.exec(billingMonth);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const next = new Date(Date.UTC(y, mo, 10));
  return next.toISOString().slice(0, 10);
}

/**
 * What the card owes on `ymd` in its billing frame `frame`. A peso-frame card reads its value in
 * pesos (`accountMarkClpAtYmd`: the stored row, the live billing total) and nothing else — its
 * historial's one path. Any other frame reads its owed sub-balances on that day
 * (`ccOwedByCurrencyAtYmd`): the frame one as it is, each non-frame one at that day's rate into the
 * frame (debt side while owed, asset side while in credit; live today), the sum to the frame's coin
 * — so a dollar card's dollars need no peso rate. Null when the card has no value on the day (a
 * non-peso card: no anchor on or before it); another stream with no rate on file throws.
 */
export function cardOwedInFrameAtYmd(accountId: number, ymd: string, frame: string): number | null {
  if (isHomeCurrency(frame)) {
    const clp = accountMarkClpAtYmd(accountId, ymd)?.value_clp;
    if (clp == null || !Number.isFinite(clp)) return null;
    return clp;
  }
  const mark = ccOwedByCurrencyAtYmd(accountId, ymd);
  if (mark == null) return null;
  return ccOwedValueInFrame(mark.owed, frame, ymd, accountId);
}

/**
 * Owed sub-balances valued in `frame` at `ymd`'s rate: the frame one as it is, every other at the
 * debt side (asset side when in credit), the sum to the frame's coin — `ccOwedValueClpWith` with the
 * frame in place of pesos. Null when a non-frame sub-balance has no rate.
 */
function ccOwedValueInFrame(owed: Readonly<Record<string, number>>, frame: string, ymd: string, accountId: number): number {
  const v = ccOwedValueInWith(owed, frame, (c, qty) =>
    c === frame ? 1 : convertCurrency(1, c, frame, ymd, { side: qty < 0 ? "asset" : "debt" })
  );
  if (v == null) {
    const missing = Object.entries(owed)
      .filter(([c, qty]) => qty !== 0 && c !== frame && convertCurrency(1, c, frame, ymd, { side: qty < 0 ? "asset" : "debt" }) == null)
      .map(([c]) => `${c.toUpperCase()}/${frame.toUpperCase()}`);
    throw new Error(`CC historial ${ymd}: card ${accountId} owes another stream with no ${missing.join(", ")} rate on or before ${ymd}`);
  }
  return v;
}

function ccOwedValueInWith(
  owed: Readonly<Record<string, number>>,
  frame: string,
  rateOf: (currency: string, qty: number) => number | null
): number | null {
  let sum = 0;
  for (const [c, qty] of Object.entries(owed)) {
    if (qty === 0) continue;
    const rate = rateOf(c, qty);
    if (rate == null) return null;
    sum += qty * rate;
  }
  return roundToCurrency(sum, frame);
}

/** Throws unless every master bills in `frame` (a sum of frame amounts needs one frame). */
function assertMastersInFrame(accountIds: readonly number[], frame: string, where: string): void {
  for (const id of accountIds) {
    const own = cardBillingCurrency(id);
    if (own !== frame) throw new Error(`${where}: card ${id} bills in ${own}, not ${frame}`);
  }
}

/** One plan stream's signed plan-debt events, in its currency. */
type CcPlanDebtStreamEvents = { currency: string; events: CcPlanDebtEvent[] };

/**
 * Signed daily plan-debt events for a CC master: `events`, the frame stream's (in its billing frame,
 * pending cuota purchases included), and `others`, every other plan stream's in its own currency
 * (docs/history/card-statement-streams-plan.md §C); null when the account has no schedule.
 */
function ccInstallmentDebtEvents(
  accountId: number
): { frame: string; events: CcPlanDebtEvent[]; others: CcPlanDebtStreamEvents[]; facturaciones: CcFacturacionRow[] } | null {
  const frame = cardBillingCurrency(accountId);
  const otherCurrencies = cardNonFramePlanCurrencies(accountId);
  const purchasesBy = new Map<string, { iso: string; amount: number }[]>([[frame, listSchedulePurchaseEvents(accountId, frame)]]);
  for (const c of otherCurrencies) purchasesBy.set(c, listSchedulePurchaseEvents(accountId, c));
  // A feed-typed cuota purchase whose count is not known yet is installment debt from its purchase
  // date like any contract, held flat: without a count no cuota can be scheduled or retired. When
  // its plan arrives (statement, or the count entered by hand) the line goes and the plan's own
  // purchase event takes over on the same date.
  const pending: CcPlanDebtEvent[] = pendingCuotaPurchaseLines(accountId).map((p) => ({
    iso: p.purchase_date,
    amount: roundToCurrency(p.amount, frame),
  }));
  const extraBy = new Map<string, CcPlanDebtEvent[]>([[frame, pending]]);
  // A prepaid plan is out of the schedule (`schedulePurchases`) but was plan debt from its purchase
  // day until the bank paid it off at once, in its own currency.
  const purchaseDayByPlan = new Map(planRows([accountId]).map((p) => [p.id, String(p.purchase_date).slice(0, 10)]));
  for (const r of planPrepaymentRows(accountId)) {
    const purchaseIso = purchaseDayByPlan.get(r.purchase_id);
    if (!purchaseIso) throw new Error(`prepaid plan ${r.purchase_id} has no purchase day`);
    if (r.currency !== frame && !otherCurrencies.includes(r.currency)) {
      throw new Error(`plan prepayment of plan ${r.purchase_id}: in ${r.currency.toUpperCase()}, a currency none of card ${accountId}'s plans is in`);
    }
    extraBy.set(r.currency, [...(extraBy.get(r.currency) ?? []), { iso: purchaseIso, amount: r.amount }, { iso: r.paid_on, amount: -r.amount }]);
  }
  const any = [...purchasesBy.values(), ...extraBy.values()].some((e) => e.length > 0);
  if (!any) return null;
  const { detail, facturaciones } = billingDetailCacheForAccount(accountId);
  const factByMonth = new Map(facturaciones.map((f) => [f.billing_month, f] as const));

  // Retirement months: every detail month (cuota drops) plus facturación-only months
  // (payment capacity — a zero-cuota facturado still absorbs its own payment so the
  // attribution cannot spill it onto a later month's cuotas). Each stream's cuotas retire against
  // that stream's payments (`ccCuotaRetirement.ts`), its facturado the capacity.
  const streamEvents = (currency: string): CcPlanDebtEvent[] => {
    const months: CuotaRetirementMonth[] = [];
    const seen = new Set<string>();
    const monthInput = (billingMonth: string, cuota: number): CuotaRetirementMonth => {
      const f = factByMonth.get(billingMonth);
      const closed = f != null && !f.is_open_month && !f.is_next_cycle;
      const facturado = !closed ? null : currency === frame ? (f.facturado ?? null) : (facturadoOtherStreamIn(f, currency)?.amount ?? null);
      return {
        month: billingMonth,
        cuota: Number.isFinite(cuota) && cuota > 0 ? roundToCurrency(cuota, currency) : 0,
        pay_by_iso: f?.pay_by_iso ?? tenthOfNextMonthIso(billingMonth),
        close_iso: closed ? (f.close_date_iso ?? null) : null,
        facturado,
      };
    };
    for (const d of detail) {
      // The row's cuota a pagar is every stream's in the frame: this stream's own, in its currency.
      const cuota = facturacionPlanCuotasByStream(accountId, d.billing_month, d.cuota_a_pagar_next_mes).get(currency) ?? 0;
      months.push(monthInput(d.billing_month, cuota));
      seen.add(d.billing_month);
    }
    for (const f of facturaciones) {
      if (!seen.has(f.billing_month)) months.push(monthInput(f.billing_month, 0));
    }
    const { drops } = computeCuotaRetirements(months, listStreamPaymentEventsForAccount(accountId, currency), currencyMinorDigits(currency));
    const events: CcPlanDebtEvent[] = [...(purchasesBy.get(currency) ?? []).map((p) => ({ ...p })), ...(extraBy.get(currency) ?? [])];
    for (const d of drops) events.push({ iso: d.iso, amount: -d.amount });
    return events;
  };
  return {
    frame,
    events: streamEvents(frame),
    others: otherCurrencies.map((currency) => ({ currency, events: streamEvents(currency) })),
    facturaciones,
  };
}

/** `qty` of plan debt in `currency` in the frame on `ymd`, at that day's debt-side rate (live today); throws with no rate. */
function planDebtInFrameAt(qty: number, currency: string, frame: string, ymd: string, accountId: number): number {
  if (qty === 0) return 0;
  const v = convertCurrency(qty, currency, frame, ymd, { side: qty < 0 ? "asset" : "debt" });
  if (v == null || !Number.isFinite(v)) {
    throw new Error(`CC plan debt ${ymd}: card ${accountId} has ${currency.toUpperCase()} cuota plans and no ${currency.toUpperCase()}/${frame.toUpperCase()} rate on or before ${ymd}`);
  }
  return v;
}

/**
 * A plan stream's events (in its `currency`) as events in the frame that walk its BALANCE valued on
 * `ymd`: after each day's events the stream's running native balance is valued at `ymd`'s rate
 * ({@link planDebtInFrameAt}: debt side while owed, asset side in credit) to the frame's coin, and the
 * day's event is the change of that value. The sum of the events up to any day is that day's balance
 * valued so — never a cuota drop valued at the other side of the debt it reduces —, and a stream
 * that ends at zero natively ends at exactly zero in the frame.
 */
function streamBalanceEventsInFrame(
  events: readonly CcPlanDebtEvent[],
  currency: string,
  frame: string,
  ymd: string,
  accountId: number
): CcPlanDebtEvent[] {
  const byDay = new Map<string, number>();
  for (const e of events) byDay.set(e.iso, (byDay.get(e.iso) ?? 0) + e.amount);
  const out: CcPlanDebtEvent[] = [];
  let balance = 0;
  let valued = 0;
  for (const iso of [...byDay.keys()].sort()) {
    balance = roundToCurrency(balance + byDay.get(iso)!, currency);
    const v = roundToCurrency(planDebtInFrameAt(balance, currency, frame, ymd, accountId), frame);
    out.push({ iso, amount: roundToCurrency(v - valued, frame) });
    valued = v;
  }
  return out;
}

/** What is left of a stream's plan debt on `day`: nothing once what the card owed in its currency is settled. */
const settledTo = (accountId: number, day: string, currency: string, debt: number): number => owedLessSettled(accountId, day, { [currency]: debt })[currency]!;

/**
 * Per-day plan debt in the card's billing frame, aligned with `datesAsc`; null when the account has
 * no schedule. The frame stream's walk plus every other plan stream's sub-balance at each date's
 * rate, to the frame's coin — the rule a card's value follows for a one-shot purchase of that stream
 * too (its owed sub-balance at the date's rate, `cardOwedInFrameAtYmd`), so a plan and a one-shot
 * line of one stream are valued alike on every day. Null on a day the card's debt is not known.
 */
export function ccInstallmentDebtDailyFrame(
  accountId: number,
  datesAsc: readonly string[]
): (number | null)[] | null {
  const loaded = ccInstallmentDebtEvents(accountId);
  if (loaded == null) return null;
  const own = buildCcInstallmentDebtDailySeries(datesAsc, loaded.events, loaded.frame).map((v, i) => {
    const day = datesAsc[i]!;
    return v == null || cardOwedUnknownOn(accountId, day) ? null : settledTo(accountId, day, loaded.frame, v);
  });
  if (loaded.others.length === 0) return own;
  const others = loaded.others.map((o) => ({ currency: o.currency, series: buildCcInstallmentDebtDailySeries(datesAsc, o.events, o.currency) }));
  return datesAsc.map((d, i) => {
    if (cardOwedUnknownOn(accountId, d)) return null;
    let v: number | null = own[i] ?? null;
    for (const o of others) {
      if (cardCurrencyUnknownOn(accountId, o.currency, d)) continue;
      const q = o.series[i];
      if (q == null) continue;
      v = (v ?? 0) + planDebtInFrameAt(settledTo(accountId, d, o.currency, q), o.currency, loaded.frame, d, accountId);
    }
    return v == null ? null : roundToCurrency(v, loaded.frame);
  });
}

/** Calendar days strictly after `fromYmd` through `toYmd` inclusive (empty when `toYmd <= fromYmd`). */
function calendarDaysAfter(fromYmd: string, toYmd: string): string[] {
  const out: string[] = [];
  const end = Date.parse(`${toYmd}T00:00:00Z`);
  let t = Date.parse(`${fromYmd}T00:00:00Z`) + 86_400_000;
  if (!Number.isFinite(end) || !Number.isFinite(t)) return out;
  while (t <= end) {
    out.push(new Date(t).toISOString().slice(0, 10));
    t += 86_400_000;
  }
  return out;
}

/**
 * A closed facturación still ahead of its pay-by: the part of today's carry that is its unpaid
 * rest leaves on ITS pay-by, not the open facturación's.
 */
export type CcTailClosedFacturacion = {
  payByIso: string;
  /**
   * The open cycle's own non-installment charges so far, in the card's billing frame — the rest
   * of the carry is the closed one's. Feed-typed cuota purchases are left out: they ride in the
   * plan debt, not the carry.
   */
  openCycleCharges: number;
};

/**
 * Layer the saldo-total carry onto a future plan-debt walk, every figure in the card's billing
 * `frame` (to its coin). `series[0]` is the walk value at `todayYmd`; `series[1..]` align with
 * `futureDatesAsc`. The unpaid non-installment amount (`owedToday − planDebtToday`, frozen at today) rides on top until it is paid, then the
 * balance line coincides with the plan-debt line — the same identity the monthly projected rows
 * carry (balance_total = cupo once facturado is null).
 *
 * Between a close and that facturación's pay-by the carry holds two cycles: the closed one's
 * unpaid facturado and the open cycle's new charges. With `closed`, the open cycle's charges
 * (clamped to the carry) ride until the open pay-by and the rest leaves on the closed pay-by;
 * without it the whole carry leaves on the open pay-by. The single drop used to hold the closed
 * facturado a month too long — 2026-09 ·3333, closed 24/09 and due 10/10, projected ~1,xx M of
 * September's únicos as owed until the October pay-by (10/11). A payment made early shrinks the
 * carry and so the closed part, which is why the split reads it from today's owed.
 */
export function buildCcInstallmentPlanTail(
  frame: string,
  todayYmd: string,
  futureDatesAsc: readonly string[],
  events: readonly CcPlanDebtEvent[],
  owedToday: number | null,
  openPayByIso: string | null,
  closed: CcTailClosedFacturacion | null = null
): CcPlanTailPoint[] {
  if (futureDatesAsc.length === 0) return [];
  const coin = (v: number) => roundToCurrency(v, frame);
  const series = buildCcInstallmentDebtDailySeries([todayYmd, ...futureDatesAsc], events, frame);
  const planDebtToday = series[0] ?? 0;
  const carry =
    owedToday != null && Number.isFinite(owedToday) ? Math.max(0, coin(owedToday - planDebtToday)) : 0;
  const openCarry = closed != null ? Math.min(carry, Math.max(0, coin(closed.openCycleCharges))) : carry;
  const closedCarry = coin(carry - openCarry);
  return futureDatesAsc.map((d, i) => {
    const planDebt = series[i + 1] ?? 0;
    const owedOpen = openPayByIso != null && d < openPayByIso ? openCarry : 0;
    const owedClosed = closed != null && d < closed.payByIso ? closedCarry : 0;
    return { as_of_date: d, plan_debt: planDebt, balance: coin(planDebt + owedOpen + owedClosed) };
  });
}

/** Per-master plan events (in its billing frame) plus the plan's end (the final cuota's pay-by / paid date). */
type CcPlanTailEvents = {
  accountId: number;
  frame: string;
  events: CcPlanDebtEvent[];
  facturaciones: CcFacturacionRow[];
  planEndYmd: string;
};

function ccPlanTailEvents(accountId: number): CcPlanTailEvents | null {
  // Nothing to come is known of a card whose debt is not, and one that owes nothing has nothing to come.
  if (cardDebtKnownThrough(accountId) != null || cardOwesNothingFrom(accountId) != null) return null;
  const loaded = ccInstallmentDebtEvents(accountId);
  if (loaded == null) return null;
  // The future has no rate: every other plan stream counts in the frame at today's (the tail's first
  // point is today's walk, at today's rate), as a balance — see `streamBalanceEventsInFrame`.
  const today = chileCalendarTodayYmd();
  const events = [
    ...loaded.events,
    ...loaded.others.flatMap((o) => streamBalanceEventsInFrame(o.events, o.currency, loaded.frame, today, accountId)),
  ];
  const planEndYmd = events.reduce((max, e) => (e.iso > max ? e.iso : max), "");
  return { accountId, frame: loaded.frame, events, facturaciones: loaded.facturaciones, planEndYmd };
}

/**
 * One master's tail over a shared future grid, in its billing frame: owed today = the owed walk
 * valued in the frame ({@link cardOwedInFrameAtYmd}), the same frame as the plan events it rides
 * on (never the card's value in pesos).
 */
function ccPlanTailOnGrid(
  member: CcPlanTailEvents,
  todayYmd: string,
  futureDatesAsc: readonly string[]
): CcPlanTailPoint[] {
  const openBm = billingMonthForManualLedgerPurchase(member.accountId);
  const openPayByIso =
    (openBm ? member.facturaciones.find((f) => f.billing_month === openBm)?.pay_by_iso : null) ??
    (openBm ? tenthOfNextMonthIso(openBm) : null);
  const owedToday = cardOwedInFrameAtYmd(member.accountId, todayYmd, member.frame);
  return buildCcInstallmentPlanTail(
    member.frame,
    todayYmd,
    futureDatesAsc,
    member.events,
    owedToday,
    openPayByIso,
    closedFacturacionAheadOfPayBy(member, openBm, todayYmd)
  );
}

/**
 * The latest facturación before the open one whose pay-by is still ahead of today (closed by its
 * statement or provisionally), with the open cycle's charges that split the carry against it.
 * null once that pay-by has passed: a facturado still unpaid after it has no better date than
 * the open one's.
 */
function closedFacturacionAheadOfPayBy(
  member: CcPlanTailEvents,
  openBm: string | null,
  todayYmd: string
): CcTailClosedFacturacion | null {
  if (openBm == null) return null;
  const latestClosed = member.facturaciones
    .filter((f) => f.billing_month < openBm)
    .reduce<CcFacturacionRow | null>(
      (best, f) => (best == null || f.billing_month > best.billing_month ? f : best),
      null
    );
  const payByIso = latestClosed?.pay_by_iso ?? null;
  if (payByIso == null || payByIso <= todayYmd) return null;
  return {
    payByIso,
    openCycleCharges: facturadoFromOpenMonthStatementLines(member.accountId, openBm),
  };
}

/**
 * Σ of index-aligned nullable daily series: null on a day where EVERY member is null (before
 * any member's first event), else the sum of the finite members — the same `sumNullable`
 * convention the merged monthly ledger applies per month. Throws on a length mismatch: the
 * members must share one grid.
 */
export function sumNullableDailySeries(
  members: readonly (readonly (number | null)[])[],
  length: number
): (number | null)[] {
  for (const m of members) {
    if (m.length !== length) {
      throw new Error(`sumNullableDailySeries: member length ${m.length} != grid ${length}`);
    }
  }
  const out: (number | null)[] = [];
  for (let i = 0; i < length; i++) {
    let sum = 0;
    let any = false;
    for (const m of members) {
      const v = m[i];
      if (typeof v === "number" && Number.isFinite(v)) {
        sum += v;
        any = true;
      }
    }
    out.push(any ? sum : null);
  }
  return out;
}

/** Σ of per-master plan tails built over ONE shared future grid (throws when the grids differ). */
export function sumCcPlanTails(tails: readonly (readonly CcPlanTailPoint[])[]): CcPlanTailPoint[] {
  const first = tails[0];
  if (!first) return [];
  return first.map((p0, i) => {
    let planDebt = 0;
    let balance = 0;
    for (const tail of tails) {
      const p = tail[i];
      if (p == null || p.as_of_date !== p0.as_of_date) {
        throw new Error(`sumCcPlanTails: member grids differ at ${p0.as_of_date}`);
      }
      planDebt += p.plan_debt;
      balance += p.balance;
    }
    return { as_of_date: p0.as_of_date, plan_debt: planDebt, balance };
  });
}

/**
 * Per-day plan debt summed over several CC masters that the caller groups as billing in `frame`
 * (a Pasivos / credit-card group page sums one frame at a time, by its members' `billing_currency`),
 * rounded to its coin: members without a schedule contribute
 * nothing; null when NO member has one. Aligned with `datesAsc` like the single-master series.
 */
export function ccInstallmentDebtDailyFrameForAccounts(
  accountIds: readonly number[],
  frame: string,
  datesAsc: readonly string[]
): (number | null)[] | null {
  const members: (number | null)[][] = [];
  for (const id of accountIds) {
    const s = ccInstallmentDebtDailyFrame(id, datesAsc);
    if (s) members.push(s);
  }
  if (members.length === 0) return null;
  return sumNullableDailySeries(members, datesAsc.length).map((v) => (v == null ? null : roundToCurrency(v, frame)));
}

export type { CcHistorialMonthLines } from "./creditCardChartSeries.js";

/**
 * The monthly historial's two lines in the billing `frame` the given masters share, read from the
 * daily data the day chart draws, summed over them: «saldo total» (the owed walk valued in the
 * frame, {@link cardOwedInFrameAtYmd}) and «deuda en cuotas» (the plan-debt walk) on each month's
 * last day — today for the current calendar month — so the monthly and daily charts show the same
 * numbers on the same day and the cuota line can never sit above the saldo in one and not the
 * other. Days after today come from the plan tail (`ccInstallmentPlanTailFrameForAccounts`, which
 * continues the owed walk until the last pay-by; after it, the plan debt). `months` ascending;
 * null when no master has an owed value or a schedule on any sampled day.
 */
export function ccHistorialLinesAtMonthEndsFrame(
  accountIds: readonly number[],
  frame: string,
  months: readonly string[],
  todayYmd: string
): Map<string, CcHistorialMonthLines> | null {
  assertMastersInFrame(accountIds, frame, "ccHistorialLinesAtMonthEndsFrame");
  const currentYm = todayYmd.slice(0, 7);
  const dates = months.map((m) => (m === currentYm ? todayYmd : ccLedgerMonthEndIso(m)));
  // The plan-debt walk is defined on every day, future ones included (a tagged cuota purchase of
  // unknown count stays flat after every plan has settled).
  const tail = dates.some((d) => d > todayYmd) ? ccInstallmentPlanTailFrameForAccounts(accountIds, frame, todayYmd) : null;
  const tailByDate = new Map((tail ?? []).map((p) => [p.as_of_date, p] as const));
  const lines = historialMonthLinesFromDaily({
    frame,
    months,
    dates,
    todayYmd,
    planDebt: ccInstallmentDebtDailyFrameForAccounts(accountIds, frame, dates),
    owedOn: (d) => {
      let sum: number | null = null;
      for (const id of accountIds) {
        const v = cardOwedInFrameAtYmd(id, d, frame);
        if (v != null) sum = (sum ?? 0) + v;
      }
      return sum;
    },
    tailBalanceOn: (d) => tailByDate.get(d)?.balance ?? null,
  });
  // No line at all makes the chart draw the bills' own balances: right for a card with no daily data, not for one whose debt is not known.
  return lines ?? (accountIds.some((id) => cardDebtKnownThrough(id) != null) ? new Map(months.map((m) => [m, { balance: null, plan_debt: null }])) : null);
}

/**
 * The pure core of {@link ccHistorialLinesAtMonthEndsFrame}, every figure in `frame`: on each
 * month's sampled day (`dates`, index-aligned with `months`) «deuda en cuotas» is the plan-debt
 * walk and «saldo total» the owed in the frame (`owedOn`) through today, the plan tail's saldo
 * (`tailBalanceOn`) after it — past the tail, the plan debt. Saldo to the frame's coin. Null when
 * no month has either line.
 */
export function historialMonthLinesFromDaily(input: {
  frame: string;
  months: readonly string[];
  dates: readonly string[];
  todayYmd: string;
  planDebt: readonly (number | null)[] | null;
  owedOn: (ymd: string) => number | null;
  tailBalanceOn: (ymd: string) => number | null;
}): Map<string, CcHistorialMonthLines> | null {
  const { frame, months, dates, todayYmd } = input;
  const out = new Map<string, CcHistorialMonthLines>();
  let any = false;
  months.forEach((m, i) => {
    const d = dates[i]!;
    const planDebt = input.planDebt?.[i] ?? null;
    // After today: the tail's saldo, which continues the owed walk until the last pay-by; past it
    // every facturación is paid and what is still owed is the plan debt.
    const balance = d <= todayYmd ? input.owedOn(d) : (input.tailBalanceOn(d) ?? planDebt);
    if (balance != null || planDebt != null) any = true;
    out.set(m, { balance: balance != null ? roundToCurrency(balance, frame) : null, plan_debt: planDebt });
  });
  return any ? out : null;
}

/** A group member: its id and its billing frame (the card payload's `billing_currency`). */
export type CcFramedMaster = { accountId: number; frame: string };

/**
 * {@link ccHistorialLinesAtMonthEndsFrame} in a display unit, for a group whose cards may bill in
 * different currencies: «saldo total» = Σ each card's value walk in `unit` on the day, as Pasivos
 * values it (`accountMarkClpAtYmd` → `cardValueInUnit`: each sub-balance at the day's rate, debt
 * side); «deuda en cuotas» = each frame's plan-debt walk converted on the day as the day-period
 * historial converts it (`cardFrameOwedIn`); a day after today, each frame's plan tail likewise.
 * The cards of one frame are summed in it before converting; a frame that is the unit is never
 * converted, so with every frame the unit this equals the frame sum.
 */
export function ccHistorialLinesAtMonthEndsInUnit(
  members: readonly CcFramedMaster[],
  months: readonly string[],
  todayYmd: string,
  unit: string
): Map<string, CcHistorialMonthLines> | null {
  const currentYm = todayYmd.slice(0, 7);
  const dates = months.map((m) => (m === currentYm ? todayYmd : ccLedgerMonthEndIso(m)));
  const byFrame = new Map<string, number[]>();
  for (const m of members) byFrame.set(m.frame, [...(byFrame.get(m.frame) ?? []), m.accountId]);
  const future = dates.some((d) => d > todayYmd);
  const gridEnd = future && byFrame.size > 1 ? ccInstallmentPlanEndYmd(members.map((m) => m.accountId)) : undefined;
  const frames = [...byFrame.entries()].map(([frame, ids]) => {
    const tail = future ? ccInstallmentPlanTailFrameForAccounts(ids, frame, todayYmd, gridEnd || undefined) : null;
    return {
      frame,
      ids,
      debt: ccInstallmentDebtDailyFrameForAccounts(ids, frame, dates),
      tailByDate: new Map((tail ?? []).map((p) => [p.as_of_date, p] as const)),
    };
  });
  const inUnit = (v: number, frame: string, d: string): number => {
    const out = cardFrameOwedIn(v, frame, unit, d);
    if (out == null || !Number.isFinite(out)) throw new Error(`CC historial ${d}: no ${frame}→${unit} rate`);
    return frame === unit ? out : roundToCurrency(out, unit);
  };

  const out = new Map<string, CcHistorialMonthLines>();
  let any = false;
  months.forEach((m, i) => {
    const d = dates[i]!;
    let planDebt: number | null = null;
    let balance: number | null = null;
    for (const f of frames) {
      const debt = f.debt?.[i] ?? null;
      if (debt != null) planDebt = (planDebt ?? 0) + inUnit(debt, f.frame, d);
      if (d > todayYmd) {
        // The tail's saldo, which continues the owed walk until the last pay-by; past it every
        // facturación is paid and what is still owed is the plan debt.
        const owed = f.tailByDate.get(d)?.balance ?? debt;
        if (owed != null) balance = (balance ?? 0) + inUnit(owed, f.frame, d);
      }
    }
    if (d <= todayYmd) {
      for (const { accountId } of members) {
        const clp = accountMarkClpAtYmd(accountId, d)?.value_clp;
        if (clp == null || !Number.isFinite(clp)) continue;
        const v = cardValueInUnit(accountId, clp, d, unit);
        if (v == null || !Number.isFinite(v)) throw new Error(`CC historial ${d}: account ${accountId} has no value in ${unit}`);
        balance = (balance ?? 0) + v;
      }
    }
    if (balance != null || planDebt != null) any = true;
    out.set(m, { balance: balance != null ? roundToCurrency(balance, unit) : null, plan_debt: planDebt });
  });
  return any ? out : null;
}

/** The latest plan end (final cuota's pay-by) over the masters' schedules; "" when none has one. */
export function ccInstallmentPlanEndYmd(accountIds: readonly number[]): string {
  let end = "";
  for (const id of accountIds) {
    const m = ccPlanTailEvents(id);
    if (m && m.planEndYmd > end) end = m.planEndYmd;
  }
  return end;
}

/**
 * Future daily tail (`today+1 .. plan_end`) of the installment simulation summed over several
 * CC masters that all bill in `frame` (in it), so a group page's daily historial covers the same
 * window as its monthly/yearly forms. `plan_end` = the LATEST member's last scheduled cuota pay-by;
 * null when no member has a schedule or every plan has already settled (no pay-by after today).
 * Every member with a schedule walks the shared grid — a settled member's plan debt is 0
 * throughout but its open cycle's unpaid carry still rides until its own pay-by, which is what
 * keeps the group's today→tomorrow seam continuous (its owed is part of today's summed point).
 * Members with no schedule at all are not modeled (as on their own page, which draws no daily
 * historial for them).
 */
export function ccInstallmentPlanTailFrameForAccounts(
  accountIds: readonly number[],
  frame: string,
  todayYmd: string,
  /**
   * The grid's last day when the caller sums several of these tails (a group whose cards bill in
   * different currencies): the latest plan end over all of them ({@link ccInstallmentPlanEndYmd}).
   */
  gridEndYmd?: string
): CcPlanTailPoint[] | null {
  const members: CcPlanTailEvents[] = [];
  for (const id of accountIds) {
    const m = ccPlanTailEvents(id);
    if (m) members.push(m);
  }
  const ownEnd = members.reduce((max, m) => (m.planEndYmd > max ? m.planEndYmd : max), "");
  if (gridEndYmd != null && ownEnd > gridEndYmd) {
    throw new Error(`ccInstallmentPlanTailFrameForAccounts: a plan ends ${ownEnd}, after the grid's ${gridEndYmd}`);
  }
  const planEnd = gridEndYmd ?? ownEnd;
  // Settled everywhere → no tail, and no owed-walk read for any member (today's CC mark is
  // the one expensive leg here, so it is only resolved once a tail is actually drawn).
  if (members.length === 0 || planEnd <= todayYmd) return null;
  const futureDates = calendarDaysAfter(todayYmd, planEnd);
  const coin = (v: number) => roundToCurrency(v, frame);
  return sumCcPlanTails(members.map((m) => ccPlanTailOnGrid(m, todayYmd, futureDates))).map((p) => ({
    as_of_date: p.as_of_date,
    plan_debt: coin(p.plan_debt),
    balance: coin(p.balance),
  }));
}
