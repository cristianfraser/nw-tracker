/**
 * The credit-card page's «at a glance» block (`glance` on the card payload): the open facturación,
 * the previous one (paid, or what it still owes and by when) and the cupo per currency, with the
 * billing currency's used cupo split into the segments the page draws. Every figure is decided
 * here; the client only picks and formats.
 *
 * Sources, one definition each:
 * - the facturaciones rows (`billingDetailCacheForAccount`): the open facturación's amounts and
 *   close, the previous one's month, total, pay-by and provisional flag;
 * - «Upcoming» (`upcomingPaymentRows`, `dashboardCcUpcomingPayments.ts`): what each of the
 *   two still owes per currency — a closed facturación missing from its rows is paid;
 * - the cupo frame (`ccOwedByCurrency`): what the card uses per currency, the bank's «cupo
 *   utilizado» identity (closed facturado + unbilled plan principal + later lines), and the
 *   configured cupo per currency (`credit_card_cupos`); the bank's own snapshot is evidence for the
 *   nightly check and never drawn here;
 * - the plan remainder by billing month (`installmentRemainderByFacturacion`) per stream, each in
 *   its currency (a plan is a contract in its statement's currency): one cuota segment per month on
 *   the side of the plans' currency, the open month first.
 *
 * The billing currency is the card's frame (`cardBillingCurrency`): its figures count as they are,
 * every other currency is another stream.
 *
 * A side's segments (the billing currency's always, another side's when its stream has cuota plans or
 * it uses something, docs/history/card-statement-streams-plan.md §B) are the previous facturación's unpaid
 * part, the open cycle's purchases (its owed amount less the cuotas it bills, plus the cuota
 * purchases still waiting for their count) and the cuota months, each in the side's currency. They
 * must add up to the side's used cupo: a side where they do not has none (never a balancing segment), its page shows what it
 * owes in one piece, and the nightly check says so (`ccGlancePartsProblems`, `card-parts:`).
 */
import { daysBetweenIso } from "nw-tracker-contracts";
import type { CcCardPayments } from "./dashboardCcUpcomingPayments.js";
import {
  cardPayments,
  openAndLatestClosedFacturacion,
  upcomingPaymentLiveRate,
  upcomingPaymentRows,
} from "./dashboardCcUpcomingPayments.js";
import {
  facturacionRowPlanCuotasByStream,
  pendingCuotaPurchasesByStream,
  facturadoOtherStreamIn,
  nextCycleOneShotNet,
  type CcFacturacionRow,
  type CcPendingCuotaPurchase,
} from "./ccBillingViews.js";
import { billingDetailCacheForAccount } from "./ccBillingDetailCache.js";
import { getCreditCardAccountConfig } from "./ccAccountConfig.js";
import { ccOwedByCurrency, owedFrameStream, type CcOwedByCurrency } from "./ccOwedByCurrency.js";
import { installmentRemainderByFacturacion } from "./ccInstallmentLedgerDb.js";
import { cardHasOpenCycle } from "./cards/cardDebtKnown.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { roundToCurrency } from "./displayUnits.js";
import { cardBillingCurrency, cardNonFramePlanCurrencies, cardStreams } from "./cards/cardCurrencies.js";
import { convertCurrency } from "./rates.js";

export type CcGlanceAmount = { currency: string; amount: number };

export type CcGlanceSegment = {
  /**
   * `previous`: the previous facturación's unpaid part; `purchases`: the open cycle's (on a close day
   * also the next cycle's, its own month); `cuotas`: one billing month's plan cuotas.
   */
  kind: "previous" | "purchases" | "cuotas";
  /** The facturación the segment belongs to (`YYYY-MM`). */
  billing_month: string;
  amount: number;
  /** Its width on the bar: `amount` over the bar's scale. */
  share: number;
};

export type CcGlanceSide = {
  currency: string;
  /** What the card uses of its cupo in this currency (the cupo frame, `ccOwedByCurrency`). */
  used: number;
  /** The configured cupo; null when none is configured (an unconfigured cupo is not 0). */
  total: number | null;
  /** `total − used`; null without a configured cupo. */
  free: number | null;
  /** `used` over the bar's scale (the cupo, or `used` itself when it is larger or unconfigured). */
  used_share: number;
  /**
   * The side's segments in its currency, left to right (zero amounts left out): the billing currency's
   * always, any other side's when its stream has cuota plans or it uses something; else null, as for a
   * side whose parts do not add up ({@link ccGlancePartsProblems}).
   */
  segments: CcGlanceSegment[] | null;
  /**
   * The bracket over the open facturación's part of the bar (its purchases and its month's cuotas),
   * billing currency only: where it starts and how wide it is on the bar, and its label (the open
   * facturación's billing-currency amount; null on a single-currency card, whose large figure says it).
   */
  bracket: { start_share: number; share: number; amount: number | null } | null;
};

export type CcGlance = {
  billing_currency: string;
  open: {
    billing_month: string;
    /** The facturación so far, everything in the billing currency. */
    total: number;
    /** Its amount per currency side, billing currency first (shown only on a multi-currency card). */
    amounts: CcGlanceAmount[];
    close_iso: string;
    /** Calendar days from today (Chile) to the close. */
    days_to_close: number;
  };
  previous: {
    billing_month: string;
    /** Its total in the billing currency (the paid line shows it). */
    total: number;
    /** Its statement in the billing currency is not on file: `total` and `owed` are the part known, and `paid` is about that part. */
    incomplete?: true;
    /** Nothing left to pay. */
    paid: boolean;
    /** What it still owes per currency, billing currency first, owed currencies only; empty when paid. */
    owed: CcGlanceAmount[];
    pay_by_iso: string;
    /** Calendar days from today (Chile) to the pay-by: negative when overdue. */
    days_to_pay_by: number;
    is_provisional_close: boolean;
  } | null;
  /** One entry per currency side, billing currency first. */
  sides: CcGlanceSide[];
  /** Σ of every side's used in the billing currency, at today's debt rate; null on a single-currency card. */
  total_owed: number | null;
};

export type CcGlanceInputs = {
  accountId: number;
  billingCurrency: string;
  today: string;
  facturaciones: readonly CcFacturacionRow[];
  payments: CcCardPayments;
  /** Today's mid, billing-currency units per unit (what «Upcoming» values a non-frame amount still owed at). */
  liveRate: (currency: string) => number;
  owed: CcOwedByCurrency;
  /** The frame stream's unbilled plan principal by billing month after the latest close (`installmentRemainderByFacturacion`), in the billing currency. */
  remainderByMonth: readonly { billing_month: string; amount: number }[];
  /**
   * The plan cuotas the open facturación bills per stream, each in its currency
   * (`facturacionRowPlanCuotasByStream`): the open cycle's purchases segment of a side is what it owes
   * less its own cuotas.
   */
  openCuotas: ReadonlyMap<string, number>;
  /**
   * Every other stream with cuota plans: its unbilled plan principal by billing month after the
   * latest close, in its currency — that side gets segments of its own (previous, purchases, cuotas).
   */
  streamRemainders: ReadonlyMap<string, readonly { billing_month: string; amount: number }[]>;
  /** The frame stream's feed-typed cuota purchases of unknown count (open-bucket month, principal in the frame currency). */
  pendingCuotaPurchases: readonly Pick<CcPendingCuotaPurchase, "billing_month" | "amount">[];
  /**
   * The next cycle's net one-shot frame amount per month (`nextCycleOneShotNet`, a Santander close
   * day): never clamped, so the segments add up to the cupo frame's lines.
   */
  nextCycles: readonly { billing_month: string; net: number }[];
  /**
   * {@link CcGlanceInputs.pendingCuotaPurchases} and {@link CcGlanceInputs.nextCycles} of every other
   * stream with cuota plans (each in its currency): its side's segments count them as the frame
   * side's do (absent: none).
   */
  streamPendingCuotaPurchases?: ReadonlyMap<string, readonly Pick<CcPendingCuotaPurchase, "billing_month" | "amount">[]>;
  streamNextCycles?: ReadonlyMap<string, readonly { billing_month: string; net: number }[]>;
  /** The configured cupo per currency, the issuer's currencies first (`getCreditCardAccountConfig().cupo`). */
  cupos: readonly { currency: string; value: number | null }[];
  /** `qty` of `currency` in the billing currency at today's debt-side rate (credit at the asset side). */
  toBillingCurrency: (qty: number, currency: string) => number;
};

/** Billing currency first, then the rest in the order given. */
function billingFirst<T extends { currency: string }>(entries: readonly T[], billing: string): T[] {
  return [...entries.filter((e) => e.currency === billing), ...entries.filter((e) => e.currency !== billing)];
}

/** A side whose parts do not add up to what it uses: drawn whole, and reported by the nightly check (`card-parts:`). */
export type CcGlancePartsProblem = { currency: string; detail: string };

/** The block for one card; null when it has no open facturación (a card that stopped billing). */
export function ccGlanceFromInputs(inp: CcGlanceInputs): CcGlance | null {
  return glanceWithProblems(inp)?.glance ?? null;
}

/** {@link ccGlanceFromInputs} with the sides whose parts do not add up. */
function glanceWithProblems(inp: CcGlanceInputs): { glance: CcGlance; problems: CcGlancePartsProblem[] } | null {
  const problems: CcGlancePartsProblem[] = [];
  const billing = inp.billingCurrency;
  const { open, latestClosed } = openAndLatestClosedFacturacion(inp.facturaciones);
  if (!open) return null;
  if (open.facturado == null || open.facturado_total == null) {
    throw new Error(`Account ${inp.accountId}: open facturación ${open.billing_month} has no facturado`);
  }

  const rows = upcomingPaymentRows(inp.facturaciones, inp.payments, inp.today, billing, inp.liveRate);
  const owedOf = (f: CcFacturacionRow | null): Record<string, number> =>
    (f && rows.find((r) => r.billing_month === f.billing_month)?.owed) || {};
  const openOwed = owedOf(open);
  const closedOwed = owedOf(latestClosed);

  // Sides: the billing currency, then every currency with a configured cupo or something used in it.
  const usedBy = new Map<string, number>([[billing, owedFrameStream(inp.owed).total]]);
  for (const st of inp.owed.streams) usedBy.set(st.currency, st.total);
  const cupoBy = new Map(inp.cupos.map((c) => [c.currency, c.value]));
  const sideCurrencies = [billing];
  for (const c of [...inp.cupos.map((e) => e.currency), ...usedBy.keys()]) {
    if (sideCurrencies.includes(c)) continue;
    if ((cupoBy.get(c) ?? null) != null || (usedBy.get(c) ?? 0) !== 0) sideCurrencies.push(c);
  }
  const multi = sideCurrencies.length > 1;

  // The billing currency's segments.
  const lastClosed = inp.owed.last_closed_billing_month;
  if ((latestClosed?.billing_month ?? null) !== lastClosed) {
    throw new Error(
      `Account ${inp.accountId}: the cupo frame's last close ${lastClosed ?? "none"} is not the facturación ` +
        `before the open one (${latestClosed?.billing_month ?? "none"})`
    );
  }
  const frame = sideSegments(inp, {
    currency: billing,
    remainder: inp.remainderByMonth,
    pendingCuotaPurchases: inp.pendingCuotaPurchases,
    nextCycles: inp.nextCycles,
    used: owedFrameStream(inp.owed).total,
    closedOwed,
    openOwed,
    latestClosed,
    open,
  });

  const sides: CcGlanceSide[] = sideCurrencies.map((currency) => {
    const used = usedBy.get(currency) ?? 0;
    const total = cupoBy.get(currency) ?? null;
    const scale = Math.max(total ?? 0, used);
    const share = (amount: number): number => (scale > 0 ? amount / scale : 0);
    const side: CcGlanceSide = {
      currency,
      used,
      total,
      free: total == null ? null : roundToCurrency(total - used, currency),
      used_share: share(used),
      segments: null,
      bracket: null,
    };
    if (currency !== billing) {
      // Every side with cuota plans or something it uses is built by the one rule (a side in credit has no segments).
      const remainder = inp.streamRemainders.get(currency);
      if (remainder || used > 0) {
        const parts = sideSegments(inp, {
          currency,
          remainder: remainder ?? [],
          pendingCuotaPurchases: inp.streamPendingCuotaPurchases?.get(currency) ?? [],
          nextCycles: inp.streamNextCycles?.get(currency) ?? [],
          used,
          closedOwed,
          openOwed,
          latestClosed,
          open,
        });
        if ("problem" in parts) problems.push({ currency, detail: parts.problem });
        else side.segments = parts.segments.map((s) => ({ ...s, share: share(s.amount) }));
      }
      return side;
    }
    if ("problem" in frame) {
      problems.push({ currency, detail: frame.problem });
      return side;
    }
    side.segments = frame.segments.map((s) => ({ ...s, share: share(s.amount) }));
    // The bracket spans the open facturación's segments: its purchases and its own month's cuotas.
    let start = 0;
    let width = 0;
    let started = false;
    for (const s of side.segments) {
      const inOpen = (s.kind === "purchases" || s.kind === "cuotas") && s.billing_month === open.billing_month;
      if (inOpen) {
        started = true;
        width += s.share;
      } else if (!started) {
        start += s.share;
      }
    }
    side.bracket = started ? { start_share: start, share: width, amount: multi ? open.facturado : null } : null;
    return side;
  });

  const otherStreamAmounts = (f: CcFacturacionRow): CcGlanceAmount[] =>
    sideCurrencies
      .filter((c) => c !== billing)
      .map((c) => ({ currency: c, amount: roundToCurrency(facturadoOtherStreamIn(f, c)?.amount ?? 0, c) }));

  let previous: CcGlance["previous"] = null;
  if (latestClosed) {
    if (latestClosed.pay_by_iso == null) {
      throw new Error(`Account ${inp.accountId}: facturación ${latestClosed.billing_month} has no pay-by date`);
    }
    const owed = billingFirst(
      Object.entries(closedOwed)
        .filter(([, amount]) => amount > 0)
        .map(([currency, amount]) => ({ currency, amount })),
      billing
    );
    previous = {
      billing_month: latestClosed.billing_month,
      total: latestClosed.facturado_total ?? 0,
      ...(latestClosed.facturado_incomplete ? { incomplete: true as const } : {}),
      paid: owed.length === 0,
      owed,
      pay_by_iso: latestClosed.pay_by_iso,
      days_to_pay_by: daysBetweenIso(inp.today, latestClosed.pay_by_iso),
      is_provisional_close: latestClosed.is_provisional_close,
    };
  }

  const total_owed = multi
    ? roundToCurrency(
        sides.reduce((s, side) => s + (side.currency === billing ? side.used : inp.toBillingCurrency(side.used, side.currency)), 0),
        billing
      )
    : null;

  const glance: CcGlance = {
    billing_currency: billing,
    open: {
      billing_month: open.billing_month,
      total: open.facturado_total,
      amounts: [{ currency: billing, amount: open.facturado }, ...otherStreamAmounts(open)],
      close_iso: open.close_date_iso,
      days_to_close: daysBetweenIso(inp.today, open.close_date_iso),
    },
    previous,
    sides,
    total_owed,
  };
  return { glance, problems };
}

/**
 * The segments of one side, in its currency (docs/history/card-statement-streams-plan.md §C: every side whose
 * stream has cuota plans is built by this one rule, the frame side always): the previous
 * facturación's unpaid part, the open cycle's purchases (what it owes less its own cuotas, plus its
 * feed-typed cuota purchases of unknown count, which it does not owe as a bill), the stream's cuota
 * months and the next cycle's purchases (a Santander close day; a next cycle whose credits outweigh
 * its purchases lowers the open cycle's purchases first, then the previous facturación's unpaid
 * part), zero amounts left out. They must add up to the side's used cupo: with a difference, or a
 * negative segment (an open-cycle credit larger than the previous facturación's unpaid part, on a side
 * with cuotas billing in the open month), the side has no segments and says why.
 */
function sideSegments(
  inp: CcGlanceInputs,
  s: {
    currency: string;
    remainder: readonly { billing_month: string; amount: number }[];
    pendingCuotaPurchases: readonly Pick<CcPendingCuotaPurchase, "billing_month" | "amount">[];
    nextCycles: readonly { billing_month: string; net: number }[];
    used: number;
    closedOwed: Record<string, number>;
    openOwed: Record<string, number>;
    latestClosed: CcFacturacionRow | null;
    open: CcFacturacionRow;
  }
): { segments: Omit<CcGlanceSegment, "share">[] } | { problem: string } {
  const { currency, latestClosed, open } = s;
  const lastClosed = inp.owed.last_closed_billing_month;
  // Sums of amounts in a currency with cents carry float noise: every step rounds to the side's coin.
  const toCoin = (v: number): number => roundToCurrency(v, currency);
  const previousUnpaid = toCoin(s.closedOwed[currency] ?? 0);
  const taggedCuotaPurchases = s.pendingCuotaPurchases
    .filter((p) => lastClosed == null || p.billing_month > lastClosed)
    .reduce((acc, p) => acc + p.amount, 0);
  const purchases = toCoin((s.openOwed[currency] ?? 0) - (inp.openCuotas.get(currency) ?? 0) + taggedCuotaPurchases);
  const segAmounts: Omit<CcGlanceSegment, "share">[] = [];
  if (previousUnpaid !== 0 && latestClosed) {
    segAmounts.push({ kind: "previous", billing_month: latestClosed.billing_month, amount: previousUnpaid });
  }
  if (purchases !== 0) segAmounts.push({ kind: "purchases", billing_month: open.billing_month, amount: purchases });
  for (const m of s.remainder) if (m.amount !== 0) segAmounts.push({ kind: "cuotas", billing_month: m.billing_month, amount: m.amount });
  // On a Santander close day a purchase dated that day already bills the next cycle: its own
  // purchases segment, right after the open facturación's segments (outside its bracket). A
  // cycle whose credits outweigh its purchases lowers what is owed before it: the open cycle's
  // purchases first, then the previous facturación's unpaid part.
  for (const next of s.nextCycles) {
    if (next.net > 0) {
      let at = 0;
      segAmounts.forEach((seg, i) => {
        if (seg.kind === "previous" || seg.billing_month === open.billing_month) at = i + 1;
      });
      segAmounts.splice(at, 0, { kind: "purchases", billing_month: next.billing_month, amount: next.net });
      continue;
    }
    let credit = -next.net;
    for (const kind of ["purchases", "previous"] as const) {
      const seg = segAmounts.find((x) => x.kind === kind && (kind === "previous" || x.billing_month === open.billing_month));
      if (!seg || credit === 0) continue;
      const used = Math.min(seg.amount, credit);
      seg.amount = toCoin(seg.amount - used);
      credit = toCoin(credit - used);
    }
    if (credit !== 0) {
      return { problem: `the next cycle ${next.billing_month}'s ${currency.toUpperCase()} credits (${-next.net}) exceed the open and previous facturaciones` };
    }
  }
  for (let i = segAmounts.length - 1; i >= 0; i--) if (segAmounts[i]!.amount === 0) segAmounts.splice(i, 1);
  const negative = segAmounts.find((x) => x.amount < 0);
  if (negative) {
    return { problem: `the ${currency.toUpperCase()} part «${negative.kind}» of ${negative.billing_month} is negative (${negative.amount})` };
  }
  const segSum = toCoin(segAmounts.reduce((acc, x) => acc + x.amount, 0));
  if (segSum !== toCoin(s.used)) {
    return {
      problem:
        `the ${currency.toUpperCase()} parts add up to ${segSum} ` +
        `(${segAmounts.map((x) => `${x.kind} ${x.billing_month} ${x.amount}`).join(", ")}), but the card owes ${s.used}`,
    };
  }
  return { segments: segAmounts };
}

/**
 * The block for a card master as of today (Chile day), from the DB, in the card's frame
 * (`cardBillingCurrency`); null for a card with no open cycle to show
 * (`cardHasOpenCycle`, the «Upcoming» rule).
 */
export function buildCcGlanceForAccount(accountId: number): CcGlance | null {
  return glanceWithProblemsForAccount(accountId)?.glance ?? null;
}

/** The sides of a card's block whose parts do not add up, as of today; none for a card with no open cycle. */
export function ccGlancePartsProblems(accountId: number): CcGlancePartsProblem[] {
  return glanceWithProblemsForAccount(accountId)?.problems ?? [];
}

function glanceWithProblemsForAccount(accountId: number): { glance: CcGlance; problems: CcGlancePartsProblem[] } | null {
  if (!cardHasOpenCycle(accountId)) return null;
  const billingCurrency = cardBillingCurrency(accountId);
  const today = chileCalendarTodayYmd();
  const facturaciones = billingDetailCacheForAccount(accountId).facturaciones;
  const owed = ccOwedByCurrency(accountId, today);
  // Every other side (each stream after the frame's and any currency the card owes in) counts its own.
  const otherSides = [...new Set([...cardStreams(accountId).map((st) => st.currency), ...owed.streams.map((st) => st.currency)])].filter(
    (c) => c !== billingCurrency
  );
  // Each side's feed-typed cuota purchases (in its currency) and next-cycle purchases.
  const pendingByMonth = pendingCuotaPurchasesByStream(accountId);
  const pendingOf = (currency: string): { billing_month: string; amount: number }[] =>
    [...pendingByMonth].flatMap(([billing_month, byStream]) => {
      const p = byStream.get(currency);
      return p ? [{ billing_month, amount: p.native }] : [];
    });
  const nextCyclesOf = (currency: string): { billing_month: string; net: number }[] =>
    facturaciones
      .filter((f) => f.is_next_cycle)
      .map((f) => ({ billing_month: f.billing_month, net: nextCycleOneShotNet(accountId, f.billing_month, currency) }));
  return glanceWithProblems({
    accountId,
    billingCurrency,
    today,
    facturaciones,
    payments: cardPayments(accountId, facturaciones),
    liveRate: upcomingPaymentLiveRate(today, billingCurrency),
    owed,
    remainderByMonth: installmentRemainderByFacturacion(accountId, owed.last_closed_billing_month, today, billingCurrency).map((m) => ({
      billing_month: m.billing_month,
      amount: m.amount,
    })),
    openCuotas: openCuotasOf(accountId, facturaciones),
    streamRemainders: new Map(
      cardNonFramePlanCurrencies(accountId).map((currency) => [
        currency,
        installmentRemainderByFacturacion(accountId, owed.last_closed_billing_month, today, currency).map((m) => ({
          billing_month: m.billing_month,
          amount: m.amount,
        })),
      ])
    ),
    pendingCuotaPurchases: pendingOf(billingCurrency),
    nextCycles: nextCyclesOf(billingCurrency),
    streamPendingCuotaPurchases: new Map(otherSides.map((c) => [c, pendingOf(c)])),
    streamNextCycles: new Map(otherSides.map((c) => [c, nextCyclesOf(c)])),
    cupos: getCreditCardAccountConfig(accountId).cupo,
    toBillingCurrency: billingCurrencyConverter(today, billingCurrency),
  });
}

/** The open facturación's plan cuotas per stream (none without an open row). */
function openCuotasOf(accountId: number, facturaciones: readonly CcFacturacionRow[]): Map<string, number> {
  const { open } = openAndLatestClosedFacturacion(facturaciones);
  return open ? facturacionRowPlanCuotasByStream(accountId, open) : new Map();
}

/**
 * `qty` of `currency` in the billing currency at `today`'s debt-side rate (credit at the asset
 * side): the conversion the glance totals a card's sides with (`total_owed`), and the Liabilities page
 * values the cards' owed with (`liabilitiesGlance.ts`).
 */
export function billingCurrencyConverter(today: string, billingCurrency: string): (qty: number, currency: string) => number {
  return (qty, currency) => {
    if (currency === billingCurrency) return qty;
    const v = convertCurrency(qty, currency, billingCurrency, today, { side: qty < 0 ? "asset" : "debt" });
    if (v == null) throw new Error(`No ${currency.toUpperCase()}/${billingCurrency.toUpperCase()} rate for ${today}`);
    return v;
  };
}
