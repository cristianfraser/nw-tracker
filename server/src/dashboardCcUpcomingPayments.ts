import { openFacturacionCredits } from "./ccBillingBalances.js";
import { billingDetailCacheForAccount } from "./ccBillingDetailCache.js";
import { cardStoppedBilling } from "./cards/lifecycle.js";
import { facturacionBillUnknown, facturadoOtherStreamIn, facturacionNetByStream, type CcFacturacionRow } from "./ccBillingViews.js";
import { listCcPaymentEvidenceRows } from "./ccPaymentMirrorEvidence.js";
import { streamDebtPaymentsForAccount } from "./ccFacturacionStreamRate.js";
import { cardBillingCurrency, cardStreams } from "./cards/cardCurrencies.js";
import { roundToCurrency } from "./displayUnits.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { listCreditCardMasterAccountIds } from "./creditCardTree.js";
import { db } from "./db.js";
import { convertCurrency } from "./rates.js";
import { getLiabilitiesNavRootNode } from "./navTree.js";

/** One facturación still to pay (or still billing) in the cards' rows of the home «Upcoming» tile. */
export type CcUpcomingPaymentRow = {
  billing_month: string;
  close_date_iso: string;
  /** The close comes from the bank's own evidence (statement or feed SALDO INICIAL); false = announced or estimated. */
  close_observed: boolean;
  close_date_source: CcFacturacionRow["close_date_source"];
  pay_by_iso: string;
  pay_by_source: "statement" | "derived";
  /** The card's billing frame (`cardBillingCurrency`): the currency of `amount` and `billed`. */
  currency: string;
  /**
   * What is still owed on the facturación, in the card's frame: its frame amount less the frame
   * payments made since its close, plus each other stream less its payments, left at today's rate.
   */
  amount: number;
  /**
   * What is still owed per currency the facturación bills in, each to its smallest coin and ≥ 0.
   * `amount` is their frame total; a display unit converts each one (`upcomingMonthsInUnit`),
   * never another stream through the frame.
   */
  owed: Record<string, number>;
  /** The facturación's total in the card's frame (its other streams at their rate), as its facturaciones row shows it. */
  billed: number;
  /** Its statement in the frame is not on file: `amount`, `owed` and `billed` are the other streams' part. */
  incomplete?: true;
  /** Its pay-by has passed with something still owed. */
  overdue: boolean;
  /** The open facturación: its amount still grows until the close. */
  is_open_month: boolean;
  is_provisional_close: boolean;
};

/** One card's facturación inside a pay month. */
export type CcUpcomingPayment = {
  account_id: number;
  name: string;
  row: CcUpcomingPaymentRow;
};

/**
 * What is due in one pay month: the payments that make it up. Each card's row is in its own frame,
 * so the month has no total here (`upcomingMonthsInUnit` sums it in a display unit).
 */
export type CcUpcomingPaymentsMonth = {
  /** YYYY-MM of the pay-by; an overdue row is due now, so it falls in the current month. */
  pay_month: string;
  /** In card order (the cards' own order), each card's rows in facturación order. */
  payments: CcUpcomingPayment[];
};

export type CcUpcomingPaymentsBlock = {
  /** Pay months with something due, oldest first; empty = nothing to show (the panel hides). */
  months: CcUpcomingPaymentsMonth[];
  /** The Pasivos page's route, from the nav tree; null when the tree has no Pasivos root. */
  liabilities_route_path: string | null;
};

/** One payment of a card, in the currency of the debt it pays (to that currency's coin). */
export type CcCardPayment = { date_iso: string; amount: number };

/**
 * A card's payments per debt currency (its frame, and each non-frame currency it owes in), the
 * credits of its open facturación per currency (refunds, notas de crédito: positive totals, see
 * `openFacturacionCredits`) and what that open facturación's cycle nets to per currency, a credit
 * included (`facturacionNetByStream`; its row shows each stream clamped at zero, which would drop
 * a credit the closed facturación's reckoning gives back to it). No open facturación: both empty.
 */
export type CcCardPayments = {
  paid: Readonly<Record<string, readonly CcCardPayment[]>>;
  open_credits: Readonly<Record<string, number>>;
  open_net: Readonly<Record<string, number>>;
};

function paidAfter(payments: readonly CcCardPayment[] | undefined, closeIso: string): number {
  let sum = 0;
  for (const p of payments ?? []) if (p.date_iso > closeIso) sum += p.amount;
  return sum;
}

/** What a facturación billed outside the card's frame, in it: all that is known of one whose total is not. */
export function otherStreamsTotal(f: CcFacturacionRow): number {
  return f.facturado_other_streams.reduce((sum, e) => sum + (e.billing_amount ?? 0), 0);
}

/** The other streams a row of the card can owe in (any currency but its frame): its rows' entries, its payments' and credits'. */
function foreignCurrenciesOf(facturaciones: readonly CcFacturacionRow[], payments: CcCardPayments, frame: string): string[] {
  const out = new Set<string>();
  for (const f of facturaciones) for (const e of f.facturado_other_streams) out.add(e.currency);
  for (const c of [...Object.keys(payments.paid), ...Object.keys(payments.open_credits), ...Object.keys(payments.open_net)]) out.add(c);
  out.delete(frame);
  return [...out];
}

/**
 * The open facturación (the latest one still open) and the latest one before it. A card with no
 * close on record reads every month as open, so only the latest open one is.
 */
export function openAndLatestClosedFacturacion<T extends Pick<CcFacturacionRow, "close_date_iso" | "is_open_month">>(
  facturaciones: readonly T[]
): { open: T | null; latestClosed: T | null } {
  const byClose = [...facturaciones].sort((a, b) => a.close_date_iso.localeCompare(b.close_date_iso));
  let open: T | null = null;
  for (const f of byClose) if (f.is_open_month) open = f;
  let latestClosed: T | null = null;
  for (const f of byClose) {
    if (f === open) break;
    latestClosed = f;
  }
  return { open, latestClosed };
}

/**
 * The rows of one card the panel shows: the open facturación and the latest one before it (closed
 * by statement or provisionally), each with what is still owed on it; a row owing nothing is left out.
 *
 * Per currency (a dollar payment pays dollars, a euro payment euros), what the latest closed
 * facturación still owes is its amount less the payments made after its close and the credits the
 * open cycle has received (a nota de crédito after the close lowers what is left to pay, as the bank
 * applies it). The bank's next statement bills whatever an earlier facturación left unpaid, so only
 * the latest closed one can be owed. The open facturación's cycle net (`payments.open_net`, never
 * its clamped displayed facturado) already nets its credits, so it gets back the ones the closed one used and loses what payments and credits put above the
 * closed one's amount (a credit the bank carries into the cycle). A closed facturación still owing
 * after its pay-by stays, marked overdue, until the next close bills it. Everything is in the card's
 * billing frame `frame` (`cardBillingCurrency`): a non-frame currency still owed is valued at
 * `liveRate(currency)` (what it costs today, frame units per unit). Plan-only projected months are
 * not facturaciones rows, so they never appear.
 */
export function upcomingPaymentRows(
  facturaciones: readonly CcFacturacionRow[],
  payments: CcCardPayments,
  todayYmd: string,
  frame: string,
  liveRate: (currency: string) => number
): CcUpcomingPaymentRow[] {
  const { open: openRow, latestClosed } = openAndLatestClosedFacturacion(facturaciones);
  const currencies = [frame, ...foreignCurrenciesOf(facturaciones, payments, frame)];

  const rates = new Map<string, number>();
  const inFrame = (currency: string, amount: number): number => {
    if (currency === frame) return amount;
    if (amount <= 0) return 0;
    let rate = rates.get(currency);
    if (rate == null) {
      rate = liveRate(currency);
      rates.set(currency, rate);
    }
    return roundToCurrency(amount * rate, frame);
  };
  // The row's frame amount is `facturado`; every other currency is another stream.
  const billedIn = (f: CcFacturacionRow, currency: string): number =>
    currency === frame ? (f.facturado ?? 0) : (facturadoOtherStreamIn(f, currency)?.amount ?? 0);
  const out: CcUpcomingPaymentRow[] = [];
  const push = (f: CcFacturacionRow, owedBy: ReadonlyMap<string, number>): void => {
    const owed: Record<string, number> = {};
    let amount = 0;
    for (const c of currencies) {
      owed[c] = Math.max(0, roundToCurrency(owedBy.get(c) ?? 0, c));
      amount += inFrame(c, owed[c]!);
    }
    if (amount <= 0) return;
    if (f.pay_by_iso == null || f.pay_by_source == null) {
      throw new Error(`Facturación ${f.billing_month} owes ${amount} and has no pay-by date`);
    }
    out.push({
      billing_month: f.billing_month,
      close_date_iso: f.close_date_iso,
      close_observed: f.close_date_source === "statement" || f.close_date_source === "feed",
      close_date_source: f.close_date_source,
      pay_by_iso: f.pay_by_iso,
      pay_by_source: f.pay_by_source,
      currency: frame,
      amount: roundToCurrency(amount, frame),
      owed,
      billed: roundToCurrency(f.facturado_total ?? otherStreamsTotal(f), frame),
      ...(facturacionBillUnknown(f, f.facturado) ? { incomplete: true as const } : {}),
      overdue: f.pay_by_iso < todayYmd,
      is_open_month: f.is_open_month,
      is_provisional_close: f.is_provisional_close,
    });
  };

  // What the open facturación gets back (its netted credits the closed one used) or loses (what
  // went above the closed one's amount): the open cycle's credits less the closed one's excess.
  const openAdjust = new Map<string, number>();
  if (latestClosed != null) {
    const owedClosed = new Map<string, number>();
    for (const c of currencies) {
      const credits = payments.open_credits[c] ?? 0;
      const owed = billedIn(latestClosed, c) - paidAfter(payments.paid[c], latestClosed.close_date_iso) - credits;
      owedClosed.set(c, owed);
      openAdjust.set(c, credits - Math.max(0, -owed));
    }
    push(latestClosed, owedClosed);
  }
  if (openRow) {
    if (openRow.pay_by_iso == null) throw new Error(`Open facturación ${openRow.billing_month} has no pay-by date`);
    // What the open cycle nets to, a credit included — never its displayed facturado, which clamps each
    // stream at zero: the closed row's reckoning already took the open cycle's credits, and gives
    // them back here (`openAdjust`).
    push(openRow, new Map(currencies.map((c) => [c, (payments.open_net[c] ?? 0) + (openAdjust.get(c) ?? 0)])));
  }
  return out;
}

/** Assembles the block from each card's rows (pure; the builder below feeds it from the DB). */
export function ccUpcomingPaymentsFromCards(
  cards: readonly {
    account_id: number;
    name: string;
    /** The card's billing frame (`cardBillingCurrency`). */
    frame: string;
    facturaciones: readonly CcFacturacionRow[];
    payments: CcCardPayments;
  }[],
  todayYmd: string,
  /** Today's mid of a currency in a frame (frame units per unit), {@link upcomingPaymentLiveRate}. */
  liveRate: (frame: string) => (currency: string) => number,
  liabilitiesRoutePath: string | null
): CcUpcomingPaymentsBlock {
  const byMonth = new Map<string, CcUpcomingPaymentsMonth>();
  const todayMonth = todayYmd.slice(0, 7);
  for (const card of cards) {
    for (const row of upcomingPaymentRows(card.facturaciones, card.payments, todayYmd, card.frame, liveRate(card.frame))) {
      const payMonth = row.overdue ? todayMonth : row.pay_by_iso.slice(0, 7);
      const month = byMonth.get(payMonth) ?? { pay_month: payMonth, payments: [] };
      month.payments.push({ account_id: card.account_id, name: card.name, row });
      byMonth.set(payMonth, month);
    }
  }
  const months = [...byMonth.values()].sort((a, b) => a.pay_month.localeCompare(b.pay_month));
  return { months, liabilities_route_path: liabilitiesRoutePath };
}

/**
 * A card's payments: the frame payments the card's own lines and statement headers show
 * (`listCcPaymentEvidenceRows` in the card's frame currency, one per payment — a line and the
 * header naming the same payment share a key), each other stream's debt payments
 * (`streamDebtPaymentsForAccount`: divisas purchases, payments from a cash account in that
 * currency, traspasos de deuda) and the open facturación's credits.
 */
export function cardPayments(accountId: number, facturaciones: readonly CcFacturacionRow[]): CcCardPayments {
  const frame = cardBillingCurrency(accountId);
  const framePaid: CcCardPayment[] = [];
  const seen = new Set<string>();
  for (const e of listCcPaymentEvidenceRows(accountId)) {
    if (e.currency !== frame || seen.has(e.key)) continue;
    seen.add(e.key);
    framePaid.push({ date_iso: e.pago_iso, amount: e.amount });
  }
  const paid: Record<string, CcCardPayment[]> = { [frame]: framePaid };
  for (const { currency } of cardStreams(accountId).filter((s) => !s.frame)) {
    paid[currency] = streamDebtPaymentsForAccount(accountId, currency, frame).map((p) => ({ date_iso: p.date_iso, amount: p.amount }));
  }
  const { open } = openAndLatestClosedFacturacion(facturaciones);
  const open_credits = open ? openFacturacionCredits(accountId, open.billing_month) : {};
  const open_net = open ? facturacionNetByStream(accountId, open) : {};
  return { paid, open_credits, open_net };
}

const accountNameStmt = db.prepare(`SELECT name FROM accounts WHERE id = ?`);

/**
 * The cards' rows of the home «Upcoming» tile: per active card master (retired and superseded
 * cards never appear — the detalle's `cardStoppedBilling` rule), the facturaciones
 * still owed, read from the same cached rows the card page's facturaciones table shows
 * (`billingDetailCacheForAccount`) less the payments made since, each card in its own frame.
 */
export function buildDashboardCcUpcomingPayments(): CcUpcomingPaymentsBlock {
  const cards: {
    account_id: number;
    name: string;
    frame: string;
    facturaciones: readonly CcFacturacionRow[];
    payments: CcCardPayments;
  }[] = [];
  for (const accountId of listCreditCardMasterAccountIds()) {
    if (cardStoppedBilling(accountId)) continue;
    const row = accountNameStmt.get(accountId) as { name: string } | undefined;
    if (!row) throw new Error(`Credit-card master ${accountId} not found`);
    const facturaciones = billingDetailCacheForAccount(accountId).facturaciones;
    cards.push({
      account_id: accountId,
      name: row.name,
      frame: cardBillingCurrency(accountId),
      facturaciones,
      payments: cardPayments(accountId, facturaciones),
    });
  }
  const today = chileCalendarTodayYmd();
  return ccUpcomingPaymentsFromCards(
    cards,
    today,
    (frame) => upcomingPaymentLiveRate(today, frame),
    getLiabilitiesNavRootNode()?.route_path ?? null
  );
}

/**
 * The rate a non-frame amount still owed is valued at in the card's frame `frame`: today's mid (live
 * while the fx day is open), through `rates.ts` — frame units per unit of `currency`.
 */
export function upcomingPaymentLiveRate(today: string, frame: string): (currency: string) => number {
  return (currency) => {
    const rate = convertCurrency(1, currency, frame, today, { side: "mid" });
    if (rate == null || !(rate > 0)) throw new Error(`No ${currency.toUpperCase()}/${frame.toUpperCase()} rate for ${today}`);
    return rate;
  };
}
