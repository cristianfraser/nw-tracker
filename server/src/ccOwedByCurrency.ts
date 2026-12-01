import { ymCompare } from "./calendarMonth.js";
import { billingDetailCacheForAccount } from "./ccBillingDetailCache.js";
import { facturacionNetByStream } from "./ccBillingViews.js";
import { cardLineNativeAmount } from "./ccExpenseAmountClp.js";
import { roundToCurrency } from "./displayUnits.js";
import { cardBillingCurrency, cardNonFramePlanCurrencies, cardStreams } from "./cards/cardCurrencies.js";
import { installmentRemainderAfterFacturacionClp } from "./ccInstallmentLedgerDb.js";
import { cardStoppedBilling } from "./cards/lifecycle.js";
import { findLines, supersededOneShotLineIds } from "./cards/purchases.js";
import { closeDateForBillingMonth, lastClosedBillingMonthForAccount, lastPdfBillingMonthForAccount } from "./cards/facturacion.js";
import { annulledOwedAtYmd } from "./ccAnnulledPurchasesRead.js";
import { facturacionMonthByStatementDate } from "./cards/facturacionByStatementDate.js";

/**
 * What a card owes in each currency, in the frame of the bank's own «cupo utilizado» (Santander's
 * product summary, `cc_bank_cupo_snapshots`): the latest closed facturación's billed total, plus
 * the plan cuotas no close has billed yet (in the card's billing frame only — a plan is a contract
 * in the frame), plus every line filed under a later facturación — charges positive, payments and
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
  /** The card's billing frame currency (`cardBillingCurrency`) and what it owes in it, to its coin. */
  frame: CcFrameOwed;
  /**
   * Each other stream of the card (`cardStreams` after the frame — dollars for the Chilean issuers —,
   * and every currency its latest closed facturación bills or a later line is in), to the currency's
   * coin, with its own plan remainder when it has plans (docs/card-statement-streams-plan.md §C: a
   * plan is a contract in its statement's currency, and the bank states the cupo per currency).
   */
  foreign: Record<string, CcForeignOwed>;
};

export type CcFrameOwed = {
  currency: string;
  facturado: number;
  installment_remainder: number;
  /** Unbilled cuotas behind `installment_remainder` (the report shows the count). */
  remaining_cuotas: number;
  open_cycle_lines: number;
  total: number;
};

export type CcForeignOwed = {
  facturado: number;
  open_cycle_lines: number;
  total: number;
  /** The stream's plan cuotas no close has billed yet, in its currency; present only on a stream with cuota plans. */
  installment_remainder?: number;
  /** Unbilled cuotas behind `installment_remainder`; present with it. */
  remaining_cuotas?: number;
};

/** The entry of `currency` (all zeros when the card owes nothing in it). */
export function foreignOwedIn(owed: CcOwedByCurrency, currency: string): CcForeignOwed {
  return owed.foreign[currency] ?? { facturado: 0, open_cycle_lines: 0, total: 0 };
}

/** What the card owes in `currency`, whichever side it is: the frame's total or a foreign one's. */
export function ccOwedTotalIn(owed: CcOwedByCurrency, currency: string): number {
  return currency === owed.frame.currency ? owed.frame.total : foreignOwedIn(owed, currency).total;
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
 * stream's total to its coin. The frame stream is the `frame` block, every other one a `foreign`
 * entry (which states its remainder only when it has plans).
 */
export function assembleCcOwedByCurrency(inp: CcOwedByCurrencyInputs): CcOwedByCurrency {
  const { frame } = inp;
  const linesByStream = new Map<string, number>();
  for (const l of inp.lines) {
    linesByStream.set(l.currency, (linesByStream.get(l.currency) ?? 0) + roundToCurrency(l.amount, l.currency));
  }
  const remainder = inp.installment_remainder.amount;
  const block = (currency: string, planRemainder: number) => {
    const facturado = roundToCurrency(inp.facturado.get(currency) ?? 0, currency);
    const lines = roundToCurrency(linesByStream.get(currency) ?? 0, currency);
    return { facturado, open_cycle_lines: lines, total: roundToCurrency(facturado + planRemainder + lines, currency) };
  };

  const foreign: Record<string, CcForeignOwed> = {};
  const others = inp.other_remainders ?? new Map<string, { amount: number; cuotas: number }>();
  const currencies = [...inp.streams, ...inp.facturado.keys(), ...linesByStream.keys(), ...others.keys()];
  for (const currency of new Set(currencies.filter((c) => c !== frame))) {
    const plans = others.get(currency);
    foreign[currency] = plans
      ? { ...block(currency, plans.amount), installment_remainder: plans.amount, remaining_cuotas: plans.cuotas }
      : block(currency, 0);
  }

  const frameBlock = block(frame, remainder);
  return {
    account_id: inp.account_id,
    last_closed_billing_month: inp.last_closed_billing_month,
    close_iso: inp.close_iso,
    frame: {
      currency: frame,
      facturado: frameBlock.facturado,
      installment_remainder: remainder,
      remaining_cuotas: inp.installment_remainder.cuotas,
      open_cycle_lines: frameBlock.open_cycle_lines,
      total: frameBlock.total,
    },
    foreign,
  };
}

export function ccOwedByCurrency(accountId: number, asOfIso: string): CcOwedByCurrency {
  const frame = cardBillingCurrency(accountId);
  // A card that stopped billing has no facturación after its last statement (its announced next
  // close passes with nothing to bill), so its last statement is its last close.
  const lastClosed = cardStoppedBilling(accountId)
    ? lastPdfBillingMonthForAccount(accountId)
    : lastClosedBillingMonthForAccount(accountId, asOfIso);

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

  // The lines of every later facturación, by the one rule that files a statement's lines under a
  // facturación (a stale bucket's leftovers belong to the open month). Cuota lines stay out: the
  // plans carry them in the remainder; so does a one-shot line a plan stands for (a line converted
  // to cuotas stays on file under its plan, `supersededOneShotLineIds`). A line is in its own
  // currency (migration 319).
  const monthByDate = facturacionMonthByStatementDate(accountId);
  const lines: { currency: string; amount: number }[] = [];
  for (const r of findLines({ accountId, excludeLineIds: supersededOneShotLineIds(accountId) })) {
    const bm = monthByDate.get(r.statement_date);
    if (!bm) throw new Error(`Account ${accountId}: statement ${r.statement_date} belongs to no facturación`);
    if (lastClosed && ymCompare(bm, lastClosed) <= 0) continue;
    if (r.installment_flag === 1) continue;
    const native = cardLineNativeAmount({ ...r, installment_flag: 0 });
    if (!native) continue;
    lines.push(native);
  }

  // A purchase the bank annulled before billing it: the bank's cupo held it from its purchase day
  // until it dropped it from the listing (`cc_annulled_purchases`).
  for (const [currency, amount] of annulledOwedAtYmd(accountId, asOfIso)) lines.push({ currency, amount });

  // The plan remainder per stream, each in its currency (a plan is a contract in its statement's).
  const remainder = installmentRemainderAfterFacturacionClp(accountId, lastClosed, asOfIso, frame);
  const otherRemainders = new Map<string, { amount: number; cuotas: number }>();
  for (const currency of cardNonFramePlanCurrencies(accountId)) {
    const r = installmentRemainderAfterFacturacionClp(accountId, lastClosed, asOfIso, currency);
    otherRemainders.set(currency, { amount: r.amount_clp, cuotas: r.cuotas });
  }

  return assembleCcOwedByCurrency({
    account_id: accountId,
    last_closed_billing_month: lastClosed,
    close_iso: lastClosed ? closeDateForBillingMonth(accountId, lastClosed).close_iso : null,
    frame,
    streams: cardStreams(accountId).map((s) => s.currency),
    facturado,
    lines,
    installment_remainder: { amount: remainder.amount_clp, cuotas: remainder.cuotas },
    other_remainders: otherRemainders,
  });
}