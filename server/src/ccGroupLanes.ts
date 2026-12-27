/**
 * The credit-card group page (a credit-card liability group, `/liabilities/credit-card`): one lane
 * per card on a shared date axis (its owed amount, the open facturación's close and the pay-bys
 * ahead, its cupo), the group's totals, and «Upcoming payments». Each figure comes from the source
 * the card's own page or the home panel reads, so the three surfaces cannot drift; the client only
 * picks and places.
 *
 * - owed per currency, cupo and cuotas ahead: the card's glance (`ccGlance.ts`) — cupo used per
 *   side, `total_owed` (a single-currency card: the billing side's used), the cuota segments;
 * - the open facturación's close: the glance (the bill so far);
 * - payments: «Upcoming»'s rows (`upcomingPaymentRows`, `dashboardCcUpcomingPayments.ts`), what
 *   each facturación still owes — the latest closed one less payments and the credits the bank
 *   applies to it, the open one net of what the closed one carries (credits given back, an
 *   overpayment taken off), a non-frame amount at today's mid; a row owing nothing is not there;
 * - later cuotas: the card's «Cuotas por facturación» (`months` of the card payload), each
 *   facturación's billed cuotas (interest included) on its pay-by.
 *
 * «Upcoming payments» puts the payments and later cuotas on their pay month (an overdue bill in the
 * current month, as the home panel counts it), plus a next cycle's purchases on a close day. Cuota
 * purchases still waiting for their count have no schedule, so they are not in it.
 *
 * Units: every figure of a lane is in its card's frame (the card payload's `billing_currency`), the
 * same in every display unit, with the lane's owed sides in the display unit beside it
 * (`owed_in_unit`: each side at today's debt-side rate, `billingCurrencyConverter`, as the
 * Liabilities glance converts them). What sums across cards — the total row, each month's
 * total — is in the display unit: owed as each card's `owed_in_unit` (its frame total when the
 * frame is the unit), the payments, cuotas and cupo each card's frame amount at today's mid rate (as
 * «Upcoming» converts). A card whose frame is the unit is never converted, so with every frame
 * the unit the sums are the raw frame sums.
 */
import { openReplacement } from "./cards/cardReplacements.js";
import { addDaysIso, daysBetweenIso } from "nw-tracker-contracts";
import type {
  CcGlanceAmountDto,
  CcGroupLaneCardDto,
  CcGroupLaneEventDto,
  CcGroupLanesResponse,
  CcGroupNextPaymentDto,
  CcGroupUpcomingMonthDto,
} from "nw-tracker-contracts/dto/creditCard";
import { billingCurrencyConverter, buildCcGlanceForAccount, type CcGlance } from "./ccGlance.js";
import { billingDetailCacheForAccount } from "./ccBillingDetailCache.js";
import { facturacionPayByIsoResolver } from "./ccBillingViews.js";
import {
  cardPayments,
  upcomingPaymentLiveRate,
  upcomingPaymentRows,
  type CcUpcomingPaymentRow,
} from "./dashboardCcUpcomingPayments.js";
import { resolveCcMasterAccountIds } from "./creditCardGroupLedger.js";
import { cardHasGroupLane } from "./cards/lifecycle.js";
import { creditCardInstallmentsResponse } from "./creditCardInstallments.js";
import { listLiabilitiesTabAccountRows } from "./liabilityTabAccounts.js";
import { getAccountColorRgb } from "./chartColorRgb.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { roundToCurrency } from "./displayUnits.js";
import { convertCurrency, type CurrencyCode } from "./rates.js";
import { cacheKeyCcLanesGroup } from "./cacheFamilies.js";
import { getAggregationCached } from "./cacheRegistry.js";
import { markJsonResponseCacheable } from "./jsonResponse.js";
import { dbInTransaction } from "./db.js";

/** Days the axis shows before today, so today and a just-overdue pay-by sit inside it. */
const AXIS_LEAD_DAYS = 3;
/** The axis reaches the latest open bill's pay-by, at least this far … */
const AXIS_MIN_DAYS = 30;
/** … and at most this far. */
const AXIS_MAX_DAYS = 62;
/** Tick spacing from today. */
const TICK_DAYS = 14;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export type CcGroupLaneCardInput = {
  accountId: number;
  name: string;
  colorRgb: string;
  /** The card's glance; its `billing_currency` is the card's frame (the card payload's). */
  glance: CcGlance;
  /** «Upcoming»'s rows of the card ({@link lanePaymentsOfUpcomingRows}): what each facturación still owes, in the card's frame. */
  payments: readonly CcGroupLanePaymentInput[];
  /** The open facturación's pay-by (`facturacionPayByIsoResolver`), which the glance does not carry. */
  openPayByIso: string;
  /** The facturación's pay-by (ISO) for any billing month: a next cycle's, on a close day. */
  payByIso: (billingMonth: string) => string;
  /** «Cuotas por facturación» (`months` of the card payload): each facturación's billed cuotas and pay-by. */
  cuotaMonths: readonly { month: string; total: number; pay_by_date: string }[];
};

/** One of a card's payments still owed, in `currency`, which must be the card's frame. */
export type CcGroupLanePaymentInput = {
  billing_month: string;
  pay_by_iso: string;
  amount: number;
  currency: string;
  overdue: boolean;
  is_open_month: boolean;
};

/** A card's «Upcoming» rows as lane payments: each row's frame amount, named by its currency. */
export function lanePaymentsOfUpcomingRows(rows: readonly CcUpcomingPaymentRow[]): CcGroupLanePaymentInput[] {
  return rows.map((r) => ({
    billing_month: r.billing_month,
    pay_by_iso: r.pay_by_iso,
    amount: r.amount,
    currency: r.currency,
    overdue: r.overdue,
    is_open_month: r.is_open_month,
  }));
}

/**
 * The display unit the group's sums are in, and the conversions into it (unrounded): a card's frame
 * amount at today's mid rate, and an owed quantity of any currency at today's debt-side rate
 * (asset side for a side in credit). Neither is asked for a card whose frame is the unit.
 */
export type CcGroupLanesUnit = {
  unit: string;
  midToUnit: (amount: number, from: string) => number;
  debtToUnit: (qty: number, currency: string) => number;
};

type Payment = { billing_month: string; pay_by_iso: string; amount: number; estimate: boolean; overdue: boolean; kind: "billed" | "open" };

/** Σ per currency of the cards' owed; the billing currencies first, another currency only when owed. */
function sumAmounts(lists: readonly (readonly CcGlanceAmountDto[])[], frames: ReadonlySet<string>): CcGlanceAmountDto[] {
  const by = new Map<string, number>();
  for (const list of lists) for (const a of list) by.set(a.currency, (by.get(a.currency) ?? 0) + a.amount);
  const entries = [...by.entries()]
    .map(([currency, amount]) => ({ currency, amount: roundToCurrency(amount, currency) }))
    .filter((a) => frames.has(a.currency) || a.amount !== 0);
  return [...entries.filter((a) => frames.has(a.currency)), ...entries.filter((a) => !frames.has(a.currency))];
}

/**
 * The lanes payload from each card's sources (pure: the DB readers are in `ccGroupLanesResponse`).
 * Each lane stays in its card's frame (`glance.billing_currency`); what sums across cards is in
 * `rates.unit`, each card's frame amount converted on its own. A card whose frame is the unit is
 * never converted nor re-rounded.
 */
export function ccGroupLanesFromInputs(
  cardsIn: readonly CcGroupLaneCardInput[],
  rates: CcGroupLanesUnit,
  today: string
): CcGroupLanesResponse {
  const { unit } = rates;
  const roundUnit = (v: number) => roundToCurrency(v, unit);
  /** A frame amount in the unit: as it is when the frame is the unit, else at today's mid. */
  const inUnit = (amount: number, frame: string): number => (frame === unit ? amount : roundUnit(rates.midToUnit(amount, frame)));

  const perCard = cardsIn.map((c) => {
    const g = c.glance;
    const frame = g.billing_currency;
    const round = (v: number) => roundToCurrency(v, frame);
    const main = g.sides[0];
    if (!main || main.currency !== frame) throw new Error(`Account ${c.accountId}: glance has no ${frame} side first`);
    const owed = g.sides
      .filter((s) => s.currency === frame || s.used !== 0)
      .map((s) => ({ currency: s.currency, amount: s.used }));
    const owedTotal = g.total_owed ?? main.used;
    const segments = main.segments ?? [];
    const cuotasAhead = round(segments.filter((s) => s.kind === "cuotas").reduce((a, s) => a + s.amount, 0));

    // The payments still owed, by date (an overdue one first), then a next cycle's bill on a close day.
    for (const r of c.payments) {
      if (r.currency !== frame) {
        throw new Error(
          `Account ${c.accountId}: payment ${r.billing_month} is in ${r.currency.toUpperCase()}, not the card's frame ${frame.toUpperCase()}`
        );
      }
    }
    const payments: Payment[] = c.payments
      .filter((r) => r.amount > 0)
      .map((r) => ({
        billing_month: r.billing_month,
        pay_by_iso: r.pay_by_iso,
        amount: r.amount,
        estimate: r.is_open_month,
        overdue: r.overdue,
        kind: r.is_open_month ? ("open" as const) : ("billed" as const),
      }));
    for (const s of segments) {
      if (s.kind === "purchases" && s.billing_month > g.open.billing_month && s.amount > 0) {
        payments.push({ billing_month: s.billing_month, pay_by_iso: c.payByIso(s.billing_month), amount: s.amount, estimate: true, overdue: false, kind: "open" });
      }
    }
    payments.sort((a, b) => a.pay_by_iso.localeCompare(b.pay_by_iso));

    const laterCuotas = c.cuotaMonths.filter((m) => m.month > g.open.billing_month && m.total > 0);
    for (const m of laterCuotas) {
      if (!ISO_DAY.test(m.pay_by_date)) throw new Error(`Account ${c.accountId}: cuota month ${m.month} pay-by «${m.pay_by_date}» is not a day`);
    }

    const cupo =
      main.total != null && main.total > 0 ? { used: main.used, total: main.total, used_share: main.used / main.total } : null;
    // The lane's own owed sides in the unit at today's debt rate, when the unit is not the frame (in it, the frame total says it).
    const owedInUnit = frame === unit ? null : roundUnit(owed.reduce((a, s) => a + rates.debtToUnit(s.amount, s.currency), 0));
    return { c, g, frame, owed, owedTotal, owedInUnit, cuotasAhead, payments, laterCuotas, cupo };
  });

  // The axis: from a few days before today to the latest open bill's pay-by, within bounds.
  const latestOpenPayBy = perCard.reduce((m, p) => Math.max(m, daysBetweenIso(today, p.c.openPayByIso)), 0);
  const endDays = Math.min(AXIS_MAX_DAYS, Math.max(AXIS_MIN_DAYS, latestOpenPayBy + 1));
  const span = endDays + AXIS_LEAD_DAYS;
  const share = (days: number) => (Math.min(endDays, Math.max(-AXIS_LEAD_DAYS, days)) + AXIS_LEAD_DAYS) / span;
  const ticks: { iso: string; share: number }[] = [];
  for (let d = 0; d <= endDays; d += TICK_DAYS) ticks.push({ iso: addDaysIso(today, d), share: share(d) });

  const nextOf = (accountId: number, p: Payment): CcGroupNextPaymentDto => ({
    account_id: accountId,
    billing_month: p.billing_month,
    pay_by_iso: p.pay_by_iso,
    days: daysBetweenIso(today, p.pay_by_iso),
    amount: p.amount,
    estimate: p.estimate,
  });

  const lanes = perCard.map((p) => {
    const events: CcGroupLaneEventDto[] = [];
    const closeDays = daysBetweenIso(today, p.g.open.close_iso);
    events.push({
      kind: "close",
      billing_month: p.g.open.billing_month,
      iso: p.g.open.close_iso,
      days: closeDays,
      share: share(closeDays),
      amount: p.g.open.total,
      estimate: false,
    });
    for (const pay of p.payments) {
      const days = daysBetweenIso(today, pay.pay_by_iso);
      events.push({ kind: "pay_by", billing_month: pay.billing_month, iso: pay.pay_by_iso, days, share: share(days), amount: pay.amount, estimate: pay.estimate });
    }
    const inWindow = events
      .filter((e) => e.days <= endDays)
      .sort((a, b) => a.iso.localeCompare(b.iso) || (a.kind === "close" ? -1 : 1));
    const first = p.payments[0];
    const card: CcGroupLaneCardDto = {
      account_id: p.c.accountId,
      name: p.c.name,
      color_rgb: p.c.colorRgb,
      billing_currency: p.frame,
      owed: p.owed,
      owed_total: p.owedTotal,
      owed_in_unit: p.owedInUnit,
      previous: p.g.previous ? { billing_month: p.g.previous.billing_month, paid: p.g.previous.paid } : null,
      cuotas_ahead: p.cuotasAhead,
      cupo: p.cupo,
      next_payment: first ? nextOf(p.c.accountId, first) : null,
      events: inWindow,
    };
    return { card, p };
  });
  // By next payment's date, idle cards last (in the Pasivos order they came in).
  lanes.sort((x, y) => {
    const a = x.card;
    const b = y.card;
    if (a.next_payment == null || b.next_payment == null) return (a.next_payment == null ? 1 : 0) - (b.next_payment == null ? 1 : 0);
    return a.next_payment.pay_by_iso.localeCompare(b.next_payment.pay_by_iso);
  });
  const cards = lanes.map((l) => l.card);
  const frameOf = new Map(cards.map((c) => [c.account_id, c.billing_currency]));

  // «Upcoming payments»: each payment and each later facturación's cuotas on its pay month.
  const todayMonth = today.slice(0, 7);
  type Part = { account_id: number; kind: "billed" | "open" | "cuotas"; amount: number };
  const months = new Map<string, Part[]>();
  const add = (month: string, account_id: number, kind: Part["kind"], amount: number) => {
    if (amount === 0) return;
    const round = (v: number) => roundToCurrency(v, frameOf.get(account_id)!);
    const parts = months.get(month) ?? [];
    const same = parts.find((x) => x.account_id === account_id && x.kind === kind);
    if (same) same.amount = round(same.amount + amount);
    else parts.push({ account_id, kind, amount });
    months.set(month, parts);
  };
  for (const p of perCard) {
    for (const pay of p.payments) add(pay.overdue ? todayMonth : pay.pay_by_iso.slice(0, 7), p.c.accountId, pay.kind, pay.amount);
    for (const m of p.laterCuotas) add(m.pay_by_date.slice(0, 7), p.c.accountId, "cuotas", m.total);
  }
  const cardOrder = new Map(cards.map((c, i) => [c.account_id, i]));
  const kindOrder = { billed: 0, open: 1, cuotas: 2 } as const;
  const upcoming_months: CcGroupUpcomingMonthDto[] = [...months.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, rawParts]) => {
      rawParts.sort((a, b) => cardOrder.get(a.account_id)! - cardOrder.get(b.account_id)! || kindOrder[a.kind] - kindOrder[b.kind]);
      const parts: CcGroupUpcomingMonthDto["parts"] = rawParts.map((x) => {
        const currency = frameOf.get(x.account_id)!;
        return { ...x, currency, amount_in_unit: inUnit(x.amount, currency) };
      });
      const sums: { account_id: number; amount: number; currency: string; estimate: boolean }[] = [];
      for (const x of parts) {
        const last = sums[sums.length - 1];
        if (last && last.account_id === x.account_id) {
          last.amount = roundToCurrency(last.amount + x.amount, x.currency);
          last.estimate ||= x.kind === "open";
        } else {
          sums.push({ account_id: x.account_id, amount: x.amount, currency: x.currency, estimate: x.kind === "open" });
        }
      }
      const by_card: CcGroupUpcomingMonthDto["by_card"] = sums.map((v) => ({
        account_id: v.account_id,
        amount: v.amount,
        currency: v.currency,
        amount_in_unit: inUnit(v.amount, v.currency),
        estimate: v.estimate,
      }));
      return { month, total: roundUnit(by_card.reduce((a, x) => a + x.amount_in_unit, 0)), parts, by_card };
    });

  const allCupo = cards.every((c) => c.cupo != null) && cards.length > 0;
  const cupoUsed = roundUnit(cards.reduce((a, c) => a + (c.cupo ? inUnit(c.cupo.used, c.billing_currency) : 0), 0));
  const cupoTotal = roundUnit(cards.reduce((a, c) => a + (c.cupo ? inUnit(c.cupo.total, c.billing_currency) : 0), 0));
  const firstNext = cards.find((c) => c.next_payment != null);
  const owedInUnitOf = (c: CcGroupLaneCardDto, p: (typeof perCard)[number]): number =>
    c.billing_currency === unit ? c.owed_total : p.owedInUnit!;
  return {
    unit,
    today_iso: today,
    axis: {
      start_iso: addDaysIso(today, -AXIS_LEAD_DAYS),
      end_iso: addDaysIso(today, endDays),
      days: span,
      today_share: share(0),
      ticks,
    },
    total: {
      owed: sumAmounts(cards.map((c) => c.owed), new Set(cards.map((c) => c.billing_currency))),
      owed_total: roundUnit(lanes.reduce((a, l) => a + owedInUnitOf(l.card, l.p), 0)),
      cuotas_ahead: roundUnit(cards.reduce((a, c) => a + inUnit(c.cuotas_ahead, c.billing_currency), 0)),
      cupo: allCupo ? { used: cupoUsed, total: cupoTotal, used_share: cupoUsed / cupoTotal } : null,
      next_payment:
        firstNext?.next_payment != null
          ? { ...firstNext.next_payment, amount: inUnit(firstNext.next_payment.amount, firstNext.billing_currency) }
          : null,
    },
    cards,
    upcoming_months,
  };
}

/**
 * `GET /api/portfolio-groups/:slug/cc-lanes?unit=`: the cards the group ledger merges
 * (`resolveCcMasterAccountIds`) that still bill — a card that stopped billing has no glance, as on
 * its own page and in «Upcoming», and is not on the page. Each lane is in its card's frame
 * (the card payload's `billing_currency`); the sums across cards are in `unit`. A group with no
 * billing card is an empty payload.
 */
export function ccGroupLanesResponse(portfolioGroupSlug: string, unit: CurrencyCode): CcGroupLanesResponse {
  if (dbInTransaction()) return buildCcGroupLanes(portfolioGroupSlug, unit);
  return getAggregationCached(cacheKeyCcLanesGroup(portfolioGroupSlug, unit), () =>
    markJsonResponseCacheable(buildCcGroupLanes(portfolioGroupSlug, unit))
  );
}

function buildCcGroupLanes(portfolioGroupSlug: string, unit: CurrencyCode): CcGroupLanesResponse {
  const today = chileCalendarTodayYmd();
  const ids = resolveCcMasterAccountIds(portfolioGroupSlug);
  const names = new Map(listLiabilitiesTabAccountRows("credit_card").map((r) => [r.account_id, r.name]));
  const inputs: CcGroupLaneCardInput[] = [];
  const owed_unknown: NonNullable<CcGroupLanesResponse["owed_unknown"]> = [];
  for (const accountId of ids) {
    const replacement = openReplacement(accountId);
    if (replacement != null) {
      const name = names.get(accountId);
      if (name == null) throw new Error(`Account ${accountId}: not a credit-card liability account`);
      owed_unknown.push({ account_id: accountId, name, after: replacement.known_through, newer_last4: replacement.newer_last4 });
    }
    // The rule the nav states on each card leaf (`has_cc_lane`), which frames the pending rows.
    if (!cardHasGroupLane(accountId)) continue;
    const ledger = creditCardInstallmentsResponse(accountId);
    const glance = buildCcGlanceForAccount(accountId);
    if (glance == null) throw new Error(`Credit-card lanes: card ${accountId} has a lane but no glance`);
    const name = names.get(accountId);
    if (name == null) throw new Error(`Account ${accountId}: not a credit-card liability account`);
    const facturaciones = billingDetailCacheForAccount(accountId).facturaciones;
    const payByIso = facturacionPayByIsoResolver(accountId, facturaciones);
    inputs.push({
      accountId,
      name,
      colorRgb: getAccountColorRgb(accountId),
      glance,
      // «Upcoming»'s rows total in the card's frame (the glance's billing currency).
      payments: lanePaymentsOfUpcomingRows(
        upcomingPaymentRows(
          facturaciones,
          cardPayments(accountId, facturaciones),
          today,
          glance.billing_currency,
          upcomingPaymentLiveRate(today, glance.billing_currency)
        )
      ),
      openPayByIso: payByIso(glance.open.billing_month),
      payByIso,
      cuotaMonths: ledger.months,
    });
  }
  const lanes = ccGroupLanesFromInputs(
    inputs,
    {
      unit,
      debtToUnit: billingCurrencyConverter(today, unit),
      midToUnit: (amount, from) => {
        const v = convertCurrency(amount, from, unit, today, { side: "mid" });
        if (v == null || !Number.isFinite(v)) throw new Error(`Credit-card lanes: no ${from}→${unit} rate on or before ${today}`);
        return v;
      },
    },
    today
  );
  return owed_unknown.length > 0 ? { ...lanes, owed_unknown } : lanes;
}
