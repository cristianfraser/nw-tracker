import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { ymCompare } from "./calendarMonth.js";
import { billingDetailCacheForAccount } from "./ccBillingDetailCache.js";
import { facturacionNetByStream } from "./ccBillingViews.js";
import { cardLineNativeAmount } from "./ccLineFrameAmount.js";
import { roundToCurrency } from "./displayUnits.js";
import { cardBillingCurrency, cardNonFramePlanCurrencies, cardStreams } from "./cards/cardCurrencies.js";
import { installmentRemainderAfterFacturacion } from "./ccInstallmentLedgerDb.js";
import { cardStoppedBilling } from "./cards/lifecycle.js";
import { findLines, supersededOneShotLineIds } from "./cards/purchases.js";
import { closeDateForBillingMonth, lastClosedBillingMonthForAccount, lastPdfBillingMonthForAccount } from "./cards/facturacion.js";
import { annulledOwedAtYmd } from "./ccAnnulledPurchasesRead.js";
import { statementLineDateIso } from "./ccInstallmentPayBy.js";
import { facturacionMonthByStatementDate } from "./cards/facturacionByStatementDate.js";

/**
 * What a card owes in each currency, in the frame of the bank's own «cupo utilizado» (Santander's
 * product summary, `cc_bank_cupo_snapshots`): the latest closed facturación's billed total, plus
 * the plan cuotas no close has billed yet (each stream's own: a plan is a contract in its
 * statement's currency), plus every line filed under a later facturación — charges positive, payments and
 * notas negative, so a payment of the closed bill nets it here rather than in the first term.
 *
 * The bank's side of the same identity, verified on the 2026-08-05 and 2026-09-26 feeds:
 * utilizado = SALDO INICIAL (the closed facturación's total) + saldo capital cuotas + the feed's
 * unbilled rows. The app counts each purchase once either way: a cuota purchase of the open cycle
 * is a plan (its feed row imports as an installment overlap) or, while its count is unknown, a
 * tagged line at full principal.
 */
export type CcOwedByCurrency = {
  account_id: number;
  /** Latest facturación the bank closed (statement or provisional); null before the first. */
  last_closed_billing_month: string | null;
  close_iso: string | null;
  /** The card's billing frame currency (`cardBillingCurrency`): the first stream's. */
  frame_currency: string;
  /**
   * What the card owes per stream, each in its currency to its coin (docs/history/card-statement-streams-plan.md
   * §B: every stream is the same object): the frame stream first, then every other stream of the card
   * (`cardStreams`) and every currency its latest closed facturación bills or a later line is in, by code.
   */
  streams: CcOwedStream[];
};

/** One stream's owed, in its currency. */
export type CcOwedStream = {
  currency: string;
  /** What the latest closed facturación billed in it, net. */
  facturado: number;
  /** Its plan cuotas no close has billed yet (0 on a stream without plans). */
  installment_remainder: number;
  /** Unbilled cuotas behind `installment_remainder` (the report shows the count). */
  remaining_cuotas: number;
  /** Every later line in it (charges positive, payments and notas negative). */
  open_cycle_lines: number;
  total: number;
};

/** The stream of `currency` (all zeros when the card owes nothing in it). */
export function owedStreamIn(owed: CcOwedByCurrency, currency: string): CcOwedStream {
  return (
    owed.streams.find((st) => st.currency === currency) ?? {
      currency,
      facturado: 0,
      installment_remainder: 0,
      remaining_cuotas: 0,
      open_cycle_lines: 0,
      total: 0,
    }
  );
}

/** What the card owes in `currency`. */
export function ccOwedTotalIn(owed: CcOwedByCurrency, currency: string): number {
  return owedStreamIn(owed, currency).total;
}

/** The frame stream (always the first). */
export function owedFrameStream(owed: CcOwedByCurrency): CcOwedStream {
  const first = owed.streams[0];
  if (first?.currency !== owed.frame_currency) throw new Error(`Account ${owed.account_id}: owed streams do not start with the frame ${owed.frame_currency}`);
  return first;
}

/** The inputs of {@link ccOwedByCurrency}, read from the card's billing state. */
export type CcOwedByCurrencyInputs = {
  account_id: number;
  last_closed_billing_month: string | null;
  close_iso: string | null;
  /** The card's billing frame currency (its frame stream's). */
  frame: string;
  /** The card's streams' currencies (`cardStreams`, the frame first): each gets an entry, even at zero. */
  streams: readonly string[];
  /** What the latest closed facturación billed, per currency (the frame's included); none before the first close. */
  facturado: ReadonlyMap<string, number>;
  /** Every later line and annulled purchase, each in its own currency (signed). */
  lines: readonly { currency: string; amount: number }[];
  /** The frame stream's plan cuotas no close has billed yet, in the frame. */
  installment_remainder: { amount: number; cuotas: number };
  /** Every other stream's with cuota plans (its currency's), each in its currency. */
  other_remainders?: ReadonlyMap<string, { amount: number; cuotas: number }>;
};

/**
 * The pure core of {@link ccOwedByCurrency}, one rule per stream: what its latest closed facturación
 * billed in it, plus its later lines (each to the stream's coin, as the bank books it, then summed),
 * plus the stream's own plan remainder (a plan is a contract in its statement's currency); each
 * stream's total to its coin. Every stream is one object, the frame's first.
 */
export function assembleCcOwedByCurrency(inp: CcOwedByCurrencyInputs): CcOwedByCurrency {
  const { frame } = inp;
  const linesByStream = new Map<string, number>();
  for (const l of inp.lines) {
    linesByStream.set(l.currency, (linesByStream.get(l.currency) ?? 0) + roundToCurrency(l.amount, l.currency));
  }
  const remainders = new Map(inp.other_remainders ?? []);
  remainders.set(frame, inp.installment_remainder);
  const stream = (currency: string): CcOwedStream => {
    const facturado = roundToCurrency(inp.facturado.get(currency) ?? 0, currency);
    const lines = roundToCurrency(linesByStream.get(currency) ?? 0, currency);
    const plans = remainders.get(currency) ?? { amount: 0, cuotas: 0 };
    return {
      currency,
      facturado,
      installment_remainder: plans.amount,
      remaining_cuotas: plans.cuotas,
      open_cycle_lines: lines,
      total: roundToCurrency(facturado + plans.amount + lines, currency),
    };
  };
  const others = [...inp.streams, ...inp.facturado.keys(), ...linesByStream.keys(), ...remainders.keys()].filter((c) => c !== frame);
  return {
    account_id: inp.account_id,
    last_closed_billing_month: inp.last_closed_billing_month,
    close_iso: inp.close_iso,
    frame_currency: frame,
    streams: [stream(frame), ...[...new Set(others)].sort().map(stream)],
  };
}

/**
 * The latest facturación closed by `asOfIso`. A card that stopped billing has none after its last
 * statement (its announced next close passes with nothing to bill), so its last statement is its last close.
 */
function lastClosedAsOf(accountId: number, asOfIso: string): string | null {
  return cardStoppedBilling(accountId) ? lastPdfBillingMonthForAccount(accountId) : lastClosedBillingMonthForAccount(accountId, asOfIso);
}

/**
 * The lines of every facturación later than `lastClosed`, by the one rule that files a statement's
 * lines under a facturación (a stale bucket's leftovers belong to the open month). Cuota lines stay
 * out: the plans carry them in the remainder; so does a one-shot line a plan stands for (a line
 * converted to cuotas stays on file under its plan, `supersededOneShotLineIds`). A line is in its own
 * currency (migration 319).
 */
function linesAfterClose(accountId: number, lastClosed: string | null): { line_id: number; day: string | null; currency: string; amount: number }[] {
  const monthByDate = facturacionMonthByStatementDate(accountId);
  const lines: { line_id: number; day: string | null; currency: string; amount: number }[] = [];
  for (const r of findLines({ accountId, excludeLineIds: supersededOneShotLineIds(accountId) })) {
    const bm = monthByDate.get(r.statement_date);
    if (!bm) throw new Error(`Account ${accountId}: statement ${r.statement_date} belongs to no facturación`);
    if (lastClosed && ymCompare(bm, lastClosed) <= 0) continue;
    if (r.installment_flag === 1) continue;
    const native = cardLineNativeAmount({ ...r, installment_flag: 0 });
    if (!native) continue;
    lines.push({ line_id: r.line_id, day: statementLineDateIso(r), ...native });
  }
  return lines;
}

/**
 * The part of {@link ccOwedByCurrency}'s figures dated `ymd` or later, per currency: the open lines
 * and the plans bought that day. A bank reading taken during `ymd` may hold them or not.
 */
export function ccOwedDatedFrom(accountId: number, ymd: string): Record<string, number> {
  const lastClosed = lastClosedAsOf(accountId, ymd);
  const out: Record<string, number> = {};
  const add = (currency: string, amount: number) => {
    out[currency] = roundToCurrency((out[currency] ?? 0) + amount, currency);
  };
  for (const l of linesAfterClose(accountId, lastClosed)) {
    if (l.day == null) throw new Error(`Account ${accountId}: card line ${l.line_id} has no day`);
    if (l.day >= ymd) add(l.currency, roundToCurrency(l.amount, l.currency));
  }
  const before = addDaysIso(ymd, -1);
  for (const currency of [cardBillingCurrency(accountId), ...cardNonFramePlanCurrencies(accountId)]) {
    const through = (day: string) => installmentRemainderAfterFacturacion(accountId, lastClosed, day, currency).amount;
    add(currency, through(ymd) - through(before));
  }
  return out;
}

export function ccOwedByCurrency(accountId: number, asOfIso: string): CcOwedByCurrency {
  const frame = cardBillingCurrency(accountId);
  const lastClosed = lastClosedAsOf(accountId, asOfIso);

  const facturado = new Map<string, number>();
  if (lastClosed) {
    const row = billingDetailCacheForAccount(accountId).facturaciones.find(
      (f) => f.billing_month === lastClosed
    );
    if (!row) {
      throw new Error(`Account ${accountId}: no facturación row for the closed month ${lastClosed}`);
    }
    // What it nets to per stream, a credit included (`facturacionNetByStream`: a provisional close the
    // app estimated is read net, not as its row's clamped figure); a stream the facturación never
    // billed carries no figure: nothing owed in it.
    for (const [currency, amount] of Object.entries(facturacionNetByStream(accountId, row))) facturado.set(currency, amount);
  }

  const lines: { currency: string; amount: number }[] = linesAfterClose(accountId, lastClosed);

  // A purchase the bank annulled before billing it: the bank's cupo held it from its purchase day
  // until it dropped it from the listing (`cc_annulled_purchases`).
  for (const [currency, amount] of annulledOwedAtYmd(accountId, asOfIso)) lines.push({ currency, amount });

  // The plan remainder per stream, each in its currency (a plan is a contract in its statement's).
  const remainder = installmentRemainderAfterFacturacion(accountId, lastClosed, asOfIso, frame);
  const otherRemainders = new Map<string, { amount: number; cuotas: number }>();
  for (const currency of cardNonFramePlanCurrencies(accountId)) {
    const r = installmentRemainderAfterFacturacion(accountId, lastClosed, asOfIso, currency);
    otherRemainders.set(currency, { amount: r.amount, cuotas: r.cuotas });
  }

  return assembleCcOwedByCurrency({
    account_id: accountId,
    last_closed_billing_month: lastClosed,
    close_iso: lastClosed ? closeDateForBillingMonth(accountId, lastClosed).close_iso : null,
    frame,
    streams: cardStreams(accountId).map((s) => s.currency),
    facturado,
    lines,
    installment_remainder: { amount: remainder.amount, cuotas: remainder.cuotas },
    other_remainders: otherRemainders,
  });
}