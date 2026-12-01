import { cacheKeyCcBillingPart } from "./cacheFamilies.js";
import { isListingSourceKind } from "./ccStatementSourceKind.js";
import { getAggregationCached } from "./cacheRegistry.js";
import {
  cardLineFrameAmountAtStoredRate,
  cardLineNativeAmount,
  debtCardLineFrameAmount,
  debtFrameAmount,
  debtFramePerUnit,
  type DebtFrameRates,
} from "./ccExpenseAmountClp.js";
import { cardBillingCurrency, cardForeignCurrencies, requirePlanCurrency } from "./cards/cardCurrencies.js";
import {
  billedOneShotLines,
  debtEventLines,
  linesOfClose,
  planPurchaseEvents,
  withCcOneShotScanCache,
} from "./cards/purchases.js";
import {
  redundantInstallmentSummaryLineIds,
  type CcStatementLineForInstallmentTotals,
} from "./ccInstallmentLineDedupe.js";
import { normalizeTransactionDateIso, resolveInstallmentPayByIso } from "./ccInstallmentPayBy.js";
import { annulledPurchaseRowsForAccount } from "./ccAnnulledPurchasesRead.js";
import { planPrepaymentPayoffEvents } from "./ccPlanPrepaymentsRead.js";
import { ccTraspasoLinkedFrameByForeignLineId } from "./ccTraspasoDeudaLinks.js";
import { foreignBilledFromStatementLines } from "./ccForeignStatementBilled.js";
import { db } from "./db.js";
import { ccDerivedPayByRuleForAccount } from "./ccIssuerForAccount.js";
import { loadCreditCardBillingConfig } from "./cards/config.js";
import { ledgerFacturadoClpForBillingMonth } from "./ccInstallmentLedgerDb.js";
import { roundToCurrency } from "./displayUnits.js";
import { sameCoin } from "./matching/money.js";
import { convertCurrency } from "./rates.js";
import { statementDatesForFacturacion } from "./cards/facturacionByStatementDate.js";
import { isCardDebtTransferLine, isCardPaymentLine, isDivisasAbonoPaymentLine, requireHeaderPagoIso } from "./ccPaymentLines.js";
import { ddMmYyyyFromIso, parseDdMmYyToIso } from "nw-tracker-contracts";
import { requireStoredCardLineKind } from "./cards/lineKinds.js";

/**
 * One billing month of a card's stored snapshot (`cc_billing_month_metrics`, migration 320: one
 * row per metric and currency), pivoted: `facturado` and `saldo_total` per currency, the cupo in
 * the card's billing frame (`cardBillingCurrency`). The `_frame` fields are those maps' entries in
 * the frame currency.
 */
export type CcBillingMonthBalanceRow = {
  id: number;
  account_id: number;
  billing_month: string;
  as_of_date: string;
  as_of_kind: string;
  facturado_frame: number | null;
  cupo_utilizado_frame: number;
  saldo_total_frame: number;
  facturado_by_currency: Record<string, number>;
  saldo_total_by_currency: Record<string, number>;
  cupo_utilizado_by_currency: Record<string, number>;
};

const stmtPayByMetaByDate = db.prepare(
  `SELECT pay_by, period_to FROM cc_statements WHERE account_id = ? AND statement_date = ? LIMIT 1`
);

function isoAddDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The debt frame's FX date for a facturación paid by `payByIso`: the day before (see below). */
export function payByFxDateIso(payByIso: string): string {
  return isoAddDays(payByIso, -1);
}

/**
 * FX date for valuing USD credit-card charges as DEBT — the owed walk, month-end anchors, the
 * detalle / stored balances, open-month sums, payments and financing charges: the facturación
 * pay-by date minus one day. A foreign charge settles to CLP at pay-by, so this locks the rate
 * once that date passes (and floats on the latest rate before it), instead of drifting with the
 * statement-close rate. What a facturación SHOWS it cost (its row, the historial bars, its
 * expense lines) is the rate actually paid instead — `ccFacturacionForeignRate.ts`. Import
 * dedupe/matching keeps the raw statement-date FX (it only compares amounts).
 */
export function balanceUsdFxDateIso(accountId: number, statementDate: string): string | null {
  const meta = stmtPayByMetaByDate.get(accountId, statementDate) as
    | { pay_by: string | null; period_to: string | null }
    | undefined;
  const payByIso = resolveInstallmentPayByIso(
    {
      pay_by: meta?.pay_by ?? undefined,
      statement_date: statementDate,
      period_to: meta?.period_to ?? undefined,
    },
    () => ccDerivedPayByRuleForAccount(accountId)
  );
  return payByIso ? payByFxDateIso(payByIso) : parseDdMmYyToIso(statementDate);
}

function sumRevolvingLinesForAccountStatementDate(
  accountId: number,
  frame: string,
  statementDate: string,
  opts: { excludePayments?: boolean; excludeUsdDebtPaymentAbonos?: boolean },
  rates: DebtFrameRates | undefined
): number {
  const fxDateIso = balanceUsdFxDateIso(accountId, statementDate);
  let sum = 0;
  for (const r of billedOneShotLines(accountId, statementDate)) {
    if (isCardPaymentLine(r)) {
      // A named payment (PAGO, MONTO CANCELADO, ABONO) is never a charge; a divisas abono is left
      // out only for the open cycle.
      if (opts.excludeUsdDebtPaymentAbonos || (opts.excludePayments && !isDivisasAbonoPaymentLine(r))) continue;
    }
    // Null = the line bills nothing (a zero amount); a foreign line with no rate throws.
    const v = debtCardLineFrameAmount(
      { installment_flag: 0, amount: r.amount, currency: r.currency, cuota_amount: null },
      frame,
      fxDateIso,
      rates,
      `Account ${accountId} statement ${statementDate} line ${r.id}`
    );
    if (v != null) sum += v;
  }
  return sum;
}

/**
 * One-shot charges only (excludes PAGO / ABONO — those are subtracted in open-month roll-forward),
 * in the card's billing frame `frame`.
 */
function sumRevolvingChargesForStatementDate(
  accountId: number,
  frame: string,
  statementDate: string,
  rates: DebtFrameRates | undefined
): number {
  return sumRevolvingLinesForAccountStatementDate(accountId, frame, statementDate, { excludePayments: true }, rates);
}

/**
 * Open-cycle variant: additionally excludes «ABONO DE DIVISAS» — the USD-debt payment the daily
 * feed lands in the open web-paste bucket. Like the PAGO it settles the *prior* facturación, so
 * it must not net against this cycle's charges; `paymentAbonosForBillingMonth` counts it (at
 * the same FX this walk would have used) so the open-month balance roll (charges − payments) is
 * unchanged by the classification. Kept out of {@link sumRevolvingChargesForStatementDate}:
 * that summer also derives facturado for closed header-less legacy USD statements, whose
 * displayed history (and month-end valuation anchors) must not move.
 */
function sumOpenCycleChargesForStatementDate(
  accountId: number,
  frame: string,
  statementDate: string,
  rates: DebtFrameRates | undefined
): number {
  return sumRevolvingLinesForAccountStatementDate(
    accountId,
    frame,
    statementDate,
    { excludePayments: true, excludeUsdDebtPaymentAbonos: true },
    rates
  );
}

/**
 * Section-3 bank charge (interés, comisión, impuesto) rather than consumption or a payment —
 * the same test `ccSection3FinancingFrameByDate` sums for the financing
 * cost (at the same FX date), so the flow-based P/L and the monthly sum agree by construction. Refunds (NOTA DE
 * CREDITO, negative amounts) match the section-3 merchant patterns but are negative
 * consumption, not cost, hence the positive-amount guard on both currencies.
 */
function isFinancingChargeLine(r: { id: number; kind: string | null }): boolean {
  return requireStoredCardLineKind(r.kind, r.id) === "financing_charge";
}

/**
 * Net change, in the card's billing frame (`cardBillingCurrency`; each entry's `frame_value`), of
 * owed-changing events whose date falls AFTER a billing month's statement close
 * and ON/BEFORE the calendar month-end — i.e. activity that belongs to the live end-of-month
 * balance but is billed on a later statement: revolving charges (+) and payments (−, incl.
 * header-only pagados synthesized below). Per-month cuota billing lines stay excluded:
 * billing moves debt between facturado/por-facturar, it does not change what is owed.
 * Deduped across statement versions by dedupe key so a transaction billed on both a
 * web-paste and a PDF statement is counted once.
 *
 * `includeInstallmentPurchases` (daily owed walk + daily CC netting ONLY): adds installment
 * purchases at full contract value on their purchase date — cupo is consumed at purchase,
 * so the daily line ramps as you buy instead of stepping at the next anchor. The month-end
 * writer must NOT pass it: its `balance_total` is cupo-based at month-end and already
 * contains contracts made after the cierre (passing it double-counted them, +3.1M on the
 * 2026-06-30 anchor when first tried).
 *
 * Added to the statement-anchored `balance_total` so the Detalle por mes / chart show the true
 * end-of-month liability (e.g. a card paid off within its own closing cycle drops that month,
 * not the next). The statement anchor keeps the series drift-free across missing periods.
 */
export function postCloseLiveBalanceAdjustmentFrame(
  accountId: number,
  closeIso: string,
  monthEndIso: string,
  opts?: { includeInstallmentPurchases?: boolean }
): number {
  return postCloseLiveBalanceAdjustmentsFrame(accountId, [{ closeIso, monthEndIso }], opts)[0]!;
}

/**
 * Normalized non-installment line stream for post-close windows (the line's date — transaction,
 * else posting — dedupe key, signed amount in its currency and in the billing frame), memoized in the account's `cc_billing_parts` cache
 * family — dropped with the card's billing detail by the change log. Daily owed-on-date evaluates
 * one window per session, so the scan must not re-run per date.
 *
 * `financing` marks section-3 bank charges (intereses, comisiones, impuestos) using the same
 * predicate as the financing-cost metric. They are owed like any other charge — the balance walk
 * ignores the flag — but `ccFinancingCostDaily.ts` takes them out of the derived flow so that a
 * card's P/L is exactly its cost of financing.
 */
export type PostCloseStreamEntry = {
  iso: string;
  key: string;
  /**
   * The entry in the card's billing frame (`cardBillingCurrency`; a foreign amount at its
   * facturación's pay-by − 1), rounded to the frame's coin: what the evidence showed it cost — the
   * financing P/L and the frame sums (`postCloseLiveBalanceAdjustmentFrame`) read it. Null when the
   * foreign amount has no rate. A VALUE on a date reads {@link amount} in {@link currency} instead.
   */
  frame_value: number | null;
  /** The currency the evidence is stated in: a line, payment, header leg or traspaso leg in its own currency. */
  currency: string;
  /** Signed debt-positive amount in {@link currency} (dollars to the cent); null when unreadable. */
  amount: number | null;
  financing?: boolean;
  /**
   * `statement_date` (dd/mm/yyyy) of the statement row it sits on — a statement, an open bucket,
   * or the statement whose header carries the payment; null for an installment purchase event.
   * Which facturación that is, is `facturacionMonthByStatementDate`'s call.
   */
  statement_date: string | null;
};

/**
 * A foreign payment pays the facturación that closed before it, whose debt the month-end anchor
 * values at that facturación's debt fx: valued at its own statement's fx instead, the payment of a
 * large foreign debt read the month's fx move as owed (·0161 2021-11: 3.xxx,xx USD at 839 vs the debt
 * at 803, −1xx.xxx between the anchor and the walk). Same pairing as `facturacionPaidOn`: the latest
 * statement in that currency closed strictly before the payment. Returns the statement_date
 * (dd/mm/yyyy) of the facturación a payment in `currency` dated `paymentIso` paid, or null when none
 * closed before it.
 */
export function foreignPaymentPaidStatementDateResolver(
  accountId: number
): (currency: string, paymentIso: string) => string | null {
  const closesByCurrency = new Map<string, { date: string; iso: string }[]>();
  const closesIn = (currency: string): { date: string; iso: string }[] => {
    let closes = closesByCurrency.get(currency);
    if (!closes) {
      closes = (
        db
          .prepare(
            `SELECT DISTINCT statement_date FROM cc_statements
             WHERE account_id = ? AND currency = ? AND source_kind NOT IN ('listing_open', 'listing_other')`
          )
          .all(accountId, currency) as { statement_date: string }[]
      )
        .map((r) => ({ date: r.statement_date, iso: parseDdMmYyToIso(r.statement_date) }))
        .filter((r): r is { date: string; iso: string } => r.iso != null)
        .sort((a, b) => a.iso.localeCompare(b.iso));
      closesByCurrency.set(currency, closes);
    }
    return closes;
  };
  return (currency: string, paymentIso: string): string | null => {
    let hit: string | null = null;
    for (const c of closesIn(currency)) {
      if (c.iso < paymentIso) hit = c.date;
      else break;
    }
    return hit;
  };
}

export function normalizedPostCloseLines(accountId: number): PostCloseStreamEntry[] {
  return getAggregationCached(cacheKeyCcBillingPart(accountId, `postclose_lines`), () => {
    const frame = cardBillingCurrency(accountId);
    const rows = debtEventLines(accountId);

    const fxDateByStatementDate = new Map<string, string | null>();
    const fxDateFor = (statementDate: string): string | null => {
      if (!fxDateByStatementDate.has(statementDate)) {
        fxDateByStatementDate.set(statementDate, balanceUsdFxDateIso(accountId, statementDate));
      }
      return fxDateByStatementDate.get(statementDate) ?? null;
    };
    // A foreign payment is valued at the debt fx of the facturación it paid
    // (`foreignPaymentPaidStatementDateResolver`).
    const paidFacturacionStatementDate = foreignPaymentPaidStatementDateResolver(accountId);

    // A linked traspaso-de-deuda foreign abono carries minus what its cargo twin is booked at — the
    // pair is one debt reclassification and must net to exactly zero, never an fx estimate.
    // Unlinked traspaso legs (web-paste pastes, twin statement not imported) keep the fx
    // conversion below until the PDF import links the real pair.
    const traspasoFrameByLineIdByCurrency = new Map<string, Map<number, number>>();
    const linkedTraspasoFrame = (lineId: number, currency: string): number | undefined => {
      let byLine = traspasoFrameByLineIdByCurrency.get(currency);
      if (!byLine) {
        byLine = ccTraspasoLinkedFrameByForeignLineId(accountId, currency, frame, fxDateFor);
        traspasoFrameByLineIdByCurrency.set(currency, byLine);
      }
      return byLine.get(lineId);
    };

    // The frame value stays null when FX/amount is unresolvable — the line still consumes its dedupe key
    // inside a window (same as the single-window loop did).
    const lines: PostCloseStreamEntry[] = [];
    // The lines come with their debt day (`debtEventLines`: superseded lines and contract summaries
    // out, a backdated posting at its statement's close). Each is read in its own currency.
    for (const r of rows) {
      const iso = r.iso;
      const native = cardLineNativeAmount({ installment_flag: 0, amount: r.amount, currency: r.currency, cuota_amount: null });
      const key = r.dedupe_key ?? `${iso}|${r.merchant}|${r.currency}|${r.amount}`;
      const financing = isFinancingChargeLine(r) ? { financing: true } : {};
      if (r.currency === frame) {
        const v = native != null ? roundToCurrency(native.amount, frame) : null;
        lines.push({ iso, key, frame_value: v, currency: r.currency, amount: v, ...financing, statement_date: r.statement_date });
        continue;
      }
      // A foreign line: its frame value in the debt frame of its facturación — of the facturación it
      // paid when it is a payment —, or what its traspaso's cargo is booked at.
      const linkedFrame = linkedTraspasoFrame(r.id, r.currency);
      const payment = native != null && native.amount < 0 && isCardPaymentLine(r);
      const paidStatementDate = payment ? paidFacturacionStatementDate(r.currency, iso) : null;
      const frameValue =
        linkedFrame != null
          ? -linkedFrame
          : cardLineFrameAmountAtStoredRate(
              { installment_flag: 0, amount: r.amount, currency: r.currency, cuota_amount: null },
              frame,
              fxDateFor(paidStatementDate ?? r.statement_date)
            );
      lines.push({
        iso,
        key,
        frame_value: frameValue,
        currency: r.currency,
        amount: native?.amount ?? null,
        ...financing,
        statement_date: r.statement_date,
      });
    }

    // Header-only payments (current Santander format, the frame currency's statement): the previous facturación's
    // MONTO CANCELADO is statement meta, never a line — the parser drops the pagado-
    // anterior row by design and only the header carries the amount, with the printed
    // payment date stored alongside (migration 166). Synthesize the PAGO event so the
    // between-anchors daily walk sees payments, not just charges. Legacy statements that
    // DO carry the payment as a real line are skipped (no double count); duplicate
    // statement versions collapse on the shared synthetic key.
    const hdrPagos = db
      .prepare(
        `SELECT statement_date, monto_pagado_anterior AS amt,
                monto_pagado_anterior_date AS pago_iso
         FROM cc_statements
         WHERE account_id = ? AND currency = ?
           AND monto_pagado_anterior IS NOT NULL AND monto_pagado_anterior_date IS NOT NULL`
      )
      .all(accountId, frame) as { statement_date: string; amt: number; pago_iso: string }[];
    for (const s of hdrPagos) {
      const amtAbs = Math.abs(s.amt);
      if (!Number.isFinite(amtAbs) || amtAbs === 0) continue;
      const pagoIso = requireHeaderPagoIso(s.statement_date, s.pago_iso);
      // The same payment to the frame's coin (`< 1` read «to the peso» and let a dollar line a
      // dollar off pass as the header's payment).
      const covered = lines.some(
        (l) => l.iso === pagoIso && l.frame_value != null && sameCoin(l.frame_value, -amtAbs, frame)
      );
      if (covered) continue;
      lines.push({
        iso: pagoIso,
        key: `hdr-pago|${pagoIso}|${amtAbs}`,
        frame_value: -amtAbs,
        currency: frame,
        amount: -amtAbs,
        statement_date: s.statement_date,
      });
    }

    // The dated legs of header payments a statement printed without a date (migration 213):
    // payments like the dated ones above, which the walk and the month-end anchors otherwise
    // never subtracted. A leg is the bank-debit remainder of its header, never a printed line.
    // A foreign leg (migration 218: an old international statement's header abono) is a payment in
    // its currency like the lines above, valued at the debt fx of the facturación it paid.
    const legs = db
      .prepare(`SELECT statement_close_iso, currency, paid_on, amount FROM cc_header_payment_legs WHERE account_id = ?`)
      .all(accountId) as { statement_close_iso: string; currency: string; paid_on: string; amount: number }[];
    for (const g of legs) {
      const statementDate = ddMmYyyyFromIso(g.statement_close_iso);
      const inFrame = g.currency === frame;
      let v: number | null = g.amount;
      if (!inFrame) {
        const rate = debtFramePerUnit(g.currency, frame, fxDateFor(paidFacturacionStatementDate(g.currency, g.paid_on) ?? statementDate));
        v = rate != null ? g.amount * rate : null;
      }
      lines.push({
        iso: g.paid_on,
        key: `hdr-leg|${g.statement_close_iso}|${inFrame ? "" : `${g.currency}|`}${g.paid_on}|${g.amount}`,
        frame_value: v != null ? -v : null,
        currency: g.currency,
        amount: -g.amount,
        statement_date: statementDate,
      });
    }

    // Card purchases the bank annulled before billing them (`cc_annulled_purchases`): the card owed
    // the amount from the purchase day until the day the bank dropped it. Two events with no
    // statement row (`statement_date` null, like an installment purchase event): the billing readers
    // that file entries by statement never see them, and neither is a financing charge, so the
    // derived flow carries both and the card's P/L stays 0. A foreign amount is valued at the
    // purchase day's debt rate into the frame on both legs so the pair nets to exactly zero there.
    for (const a of annulledPurchaseRowsForAccount(accountId)) {
      const frameValue =
        a.currency === frame
          ? roundToCurrency(a.amount, frame)
          : (() => {
              const v = convertCurrency(a.amount, a.currency, frame, a.purchase_date, { side: "debt" });
              if (v == null || !Number.isFinite(v)) {
                throw new Error(`annulled purchase ${a.id}: no ${a.currency}→${frame} debt rate on ${a.purchase_date}`);
              }
              return roundToCurrency(v, frame);
            })();
      lines.push({
        iso: a.purchase_date,
        key: `annulled|${a.id}|purchase`,
        frame_value: frameValue,
        currency: a.currency,
        amount: a.amount,
        statement_date: null,
      });
      // A purchase the bank later refunded with a real credit: that statement line is its refund.
      if (!a.bank_credit) {
        lines.push({
          iso: a.annulled_on,
          key: `annulled|${a.id}|annulment`,
          frame_value: -frameValue,
          currency: a.currency,
          amount: -a.amount,
          statement_date: null,
        });
      }
    }

    return lines;
  });
}

/**
 * Installment purchases as owed events: +full contract value on the purchase date (cupo is
 * consumed at purchase), in the card's billing frame (a plan is a contract in the frame: its rows
 * state it, `planRows` / `requirePlanCurrency`). Consumed only by the daily owed walk / daily CC netting between
 * stored anchors — anchors already carry outstanding cuota principal (cupo-based), and the
 * walk resets at every anchor, so there is no double count. The superseded one-shot lines
 * are dropped from the line stream (they duplicate these contracts) and a nota-cancelled
 * plan self-corrects via its NOTA DE CREDITO revolving line.
 */
export function normalizedInstallmentPurchaseEvents(
  accountId: number
): { iso: string; key: string; frame_value: number; currency: string; amount: number; statement_date: null }[] {
  return getAggregationCached(
    cacheKeyCcBillingPart(accountId, `instpurchase_events`),
    () => {
      const frame = cardBillingCurrency(accountId);
      const purchases = planPurchaseEvents(accountId);
      const events: { iso: string; key: string; frame_value: number; currency: string; amount: number; statement_date: null }[] = [];
      for (const pu of purchases) {
        const iso = normalizeTransactionDateIso(pu.purchase_date);
        if (!iso) continue;
        const amt = roundToCurrency(pu.total_amount, frame);
        if (!Number.isFinite(amt) || amt === 0) continue;
        events.push({ iso, key: `inst-purchase|${pu.id}`, frame_value: amt, currency: frame, amount: amt, statement_date: null });
      }
      // A plan the bank paid off at once leaves the plan frame on that day; its prepayment line is
      // billed (`ccPlanPrepaymentsRead.ts`).
      for (const e of planPrepaymentPayoffEvents(accountId)) {
        events.push({ ...e, currency: requirePlanCurrency(accountId, e.currency, `plan prepayment ${e.key}`, frame) });
      }
      return events;
    }
  );
}

/**
 * Batch form of {@link postCloseLiveBalanceAdjustmentFrame}: one (memoized) line scan for the
 * account, reused across every (close, month-end] window — the detalle builder calls this
 * once per account instead of re-scanning all lines per billing month.
 */
function postCloseLiveBalanceAdjustmentsFrame(
  accountId: number,
  windows: readonly { closeIso: string; monthEndIso: string }[],
  opts?: { includeInstallmentPurchases?: boolean }
): number[] {
  if (windows.length === 0) return [];
  const anyActive = windows.some(
    (w) => w.closeIso && w.monthEndIso && w.closeIso < w.monthEndIso
  );
  if (!anyActive) return windows.map(() => 0);

  const lines = opts?.includeInstallmentPurchases
    ? [...normalizedPostCloseLines(accountId), ...normalizedInstallmentPurchaseEvents(accountId)]
    : normalizedPostCloseLines(accountId);

  return windows.map((w) => {
    if (!w.closeIso || !w.monthEndIso || w.closeIso >= w.monthEndIso) return 0;
    const seen = new Set<string>();
    let sum = 0;
    for (const l of lines) {
      if (l.iso <= w.closeIso || l.iso > w.monthEndIso) continue;
      if (seen.has(l.key)) continue;
      seen.add(l.key);
      if (l.frame_value != null) sum += l.frame_value;
    }
    return sum;
  });
}

/**
 * An entry's value in the statement frame (the card's billing frame `frame`): its debt-frame value,
 * or — in a split pass (`rates` given) — its native amount at its currency's rate there, so the
 * cached stream (built at the real rates) can serve the pass. A currency the pass has no rate for
 * keeps its debt-frame value.
 */
function statementFrameEntry(e: PostCloseStreamEntry, frame: string, rates: DebtFrameRates | undefined): number | null {
  if (rates == null) return e.frame_value;
  if (e.currency === frame) return e.amount;
  const rate = rates.get(e.currency);
  if (rate == null) return e.frame_value;
  return e.amount == null ? null : roundToCurrency(e.amount * rate, frame);
}

/**
 * What a card owes per currency (docs/any-currency-plan.md, Phase C3;
 * docs/card-billing-frame-plan.md): one entry per currency it owes in — its billing frame
 * (`cardBillingCurrency`) always, first; any other currency once an anchor or a line names it —
 * each to that currency's smallest coin. A currency with no entry owes 0.
 */
export type CcOwedNative = Record<string, number>;

/** An owed of nothing: the frame currency's 0, its one entry. */
export function emptyCcOwed(frame: string): CcOwedNative {
  return { [frame]: 0 };
}

/** What `owed` owes in `currency` (0 when it has no entry). */
export function ccOwedIn(owed: Readonly<CcOwedNative>, currency: string): number {
  return owed[currency] ?? 0;
}

/** Adds `amount` of `currency` to `owed` in place. */
export function addToCcOwed(owed: CcOwedNative, currency: string, amount: number): void {
  owed[currency] = (owed[currency] ?? 0) + amount;
}

/** Each entry of `owed` rounded to its currency's smallest coin (`frame` first, then in entry order). */
export function roundCcOwed(frame: string, owed: Readonly<CcOwedNative>): CcOwedNative {
  const out: CcOwedNative = emptyCcOwed(frame);
  for (const [c, v] of Object.entries(owed)) out[c] = roundToCurrency(v, c);
  return out;
}

/** The sum of two owed maps, each entry rounded (`frame` first, then `a`'s currencies, then `b`'s). */
export function sumCcOwed(frame: string, a: Readonly<CcOwedNative>, b: Readonly<CcOwedNative>): CcOwedNative {
  const out: CcOwedNative = emptyCcOwed(frame);
  for (const c of new Set([...Object.keys(a), ...Object.keys(b)])) out[c] = roundToCurrency(ccOwedIn(a, c) + ccOwedIn(b, c), c);
  return out;
}

/**
 * The native change of what a card owes in `(fromIso, toIso]`, per currency: the same evidence and
 * dedupe as {@link postCloseLiveBalanceAdjustmentsFrame}, each entry in the currency it is stated in
 * (the card's frame first).
 * `includeInstallmentPurchases` as there (the walk passes it).
 */
export function postCloseNativeAdjustment(
  accountId: number,
  fromIso: string,
  toIso: string,
  opts?: { includeInstallmentPurchases?: boolean }
): CcOwedNative {
  const frame = cardBillingCurrency(accountId);
  const out: CcOwedNative = emptyCcOwed(frame);
  if (!fromIso || !toIso || fromIso >= toIso) return out;
  const lines: readonly PostCloseStreamEntry[] = opts?.includeInstallmentPurchases
    ? [...normalizedPostCloseLines(accountId), ...normalizedInstallmentPurchaseEvents(accountId)]
    : normalizedPostCloseLines(accountId);
  const seen = new Set<string>();
  for (const l of lines) {
    if (l.iso <= fromIso || l.iso > toIso) continue;
    if (seen.has(l.key)) continue;
    seen.add(l.key);
    if (l.amount == null) continue;
    addToCcOwed(out, l.currency, l.amount);
  }
  return roundCcOwed(frame, out);
}

/**
 * What a closed facturación's month-end owes beyond its statement, in the card's billing frame
 * (`cardBillingCurrency`): every charge and payment dated
 * on or before the month-end that a later facturación bills, or none yet. Picked by billing, not by
 * date: a Santander purchase dated the close day bills next month (its next cycle starts ON the
 * close day), and a purchase dated days before the close can bill a statement late (·0161,
 * 21/02/2023 → March); a date window starting the day after the close left both out of the
 * month-end anchor, and the daily walk, which resets to the anchor, carried the shortfall to the
 * next one. A line's facturación is its statement row's (`billedMonthByStatementDate`, from
 * `facturacionMonthByStatementDate`, so a provisional month's bucket is billed by that month and a
 * stale bucket by the open one); a line on several statement versions counts as billed by the
 * earliest. A backdated line carries its statement's close as its date (`normalizedPostCloseLines`),
 * so it is billed by then and never counts here. The daily walk's window starts at its anchor's date, not at a close
 * (`postCloseLiveBalanceAdjustmentsFrame`).
 */
export function unbilledAtMonthEndAdjustments(
  accountId: number,
  billedMonthByStatementDate: ReadonlyMap<string, string>,
  windows: readonly { billingMonth: string; monthEndIso: string }[],
  rates?: DebtFrameRates
): number[] {
  if (windows.length === 0) return [];
  const frame = cardBillingCurrency(accountId);
  const entries = normalizedPostCloseLines(accountId);
  const firstBilled = new Map<string, string | null>();
  for (const e of entries) {
    let bm: string | null = null;
    if (e.statement_date != null) {
      bm = billedMonthByStatementDate.get(e.statement_date) ?? null;
      if (bm == null) throw new Error(`Account ${accountId}: no facturación for statement date ${e.statement_date}`);
    }
    const prev = firstBilled.get(e.key);
    if (!firstBilled.has(e.key) || (bm != null && (prev == null || bm < prev))) firstBilled.set(e.key, bm);
  }
  return windows.map((w) => {
    const seen = new Set<string>();
    let sum = 0;
    for (const e of entries) {
      if (e.iso > w.monthEndIso || seen.has(e.key)) continue;
      const billed = firstBilled.get(e.key) ?? null;
      if (billed != null && billed <= w.billingMonth) continue;
      seen.add(e.key);
      const v = statementFrameEntry(e, frame, rates);
      if (v != null) sum += v;
    }
    return sum;
  });
}

/**
 * Σ revolving charges in a billing month (its statement dates, `statementDatesForFacturacion`), in
 * the card's billing frame (`cardBillingCurrency`).
 * Open-month only (facturado display + balance roll-forward), so payment lines — PAGO / MONTO
 * CANCELADO / ABONO DE DIVISAS — are excluded: they settle the prior facturación, not this cycle's
 * charges. Non-payment negative lines (refunds, notas de crédito) still net inside the sum.
 */
export function incrementalChargesForBillingMonth(
  accountId: number,
  billingMonth: string,
  rates?: DebtFrameRates
): number {
  const frame = cardBillingCurrency(accountId);
  let sum = 0;
  for (const stmtDate of statementDatesForFacturacion(accountId, billingMonth)) {
    sum += sumOpenCycleChargesForStatementDate(accountId, frame, stmtDate, rates);
  }
  return sum;
}

/**
 * Installment plans bought after `afterIso` (exclusive), at the value the owed walk adds them
 * (`normalizedInstallmentPurchaseEvents`: the plan's total on its purchase date). The open month's
 * balance roll-forward adds them beside the cycle's lines: a cuota purchase is debt from the day
 * it is made, and once a line becomes a plan it leaves the line sums (a converted or feed-created
 * plan supersedes its purchase row). The bound is the closed month's CALENDAR month-end, not its
 * close: that month's balance already carries every plan bought through its month-end (its cupo
 * is the plan remainder by calendar month), so a plan bought between the close and the month-end
 * (·0101, 28/09/2026) is already in it.
 */
export function installmentPurchasesAfter(accountId: number, afterIso: string): number {
  let sum = 0;
  for (const e of normalizedInstallmentPurchaseEvents(accountId)) {
    if (e.iso > afterIso) sum += e.frame_value;
  }
  return sum;
}

/**
 * Open-cycle foreign charges billed so far, per currency, in that currency and in the card's billing
 * frame (`frame`, `cardBillingCurrency`) — used to split the open month's facturado into its frame
 * part and one part per foreign currency. Reads the same statement dates as
 * {@link incrementalChargesForBillingMonth} and keeps the lines in another currency than the frame,
 * each in its own (`amount` + `currency`, migration 319; a dollar line
 * in a peso bucket is a dollar line). Payment lines (PAGO / MONTO CANCELADO / ABONO DE DIVISAS) are
 * EXCLUDED — same rule as the frame side (`facturadoFromOpenMonthStatementLines`): a payment in
 * the open cycle settles the *prior* facturación, so it must not reduce this cycle's billed amount
 * (the feed's divisas abono drove the open month to −US$xxx,xx on ·0781, 2026-08). Payments belong
 * to the balance roll-forward only. Non-payment negative lines (refunds) still net in. A line of
 * zero bills nothing (the corpus stores an absent amount as 0). The frame values are the debt
 * frame's (`debtFrameAmount`: the facturación's pay-by − 1, or the rates of a split pass).
 */
export function openMonthForeignFacturado(
  accountId: number,
  billingMonth: string,
  rates?: DebtFrameRates
): Map<string, { amount: number; frame: number }> {
  const frame = cardBillingCurrency(accountId);
  const out = new Map<string, { amount: number; frame: number }>();
  const addStatement = (statementDate: string) => {
    const fxDateIso = balanceUsdFxDateIso(accountId, statementDate);
    for (const r of billedOneShotLines(accountId, statementDate)) {
      if (isCardPaymentLine(r)) continue;
      if (r.currency === frame) continue; // a frame line — not part of the foreign split
      const native = cardLineNativeAmount({ installment_flag: 0, amount: r.amount, currency: r.currency, cuota_amount: null });
      if (!native) continue;
      const entry = out.get(native.currency) ?? { amount: 0, frame: 0 };
      // The amount in its own currency, to its coin at each step (cents summed carry float noise).
      entry.amount = roundToCurrency(entry.amount + native.amount, native.currency);
      entry.frame = roundToCurrency(
        entry.frame +
          debtFrameAmount(
            native.amount,
            native.currency,
            frame,
            fxDateIso,
            rates,
            `Account ${accountId} statement ${statementDate} line ${r.id}`
          ),
        frame
      );
      out.set(native.currency, entry);
    }
  };
  withCcOneShotScanCache(() => {
    for (const stmtDate of statementDatesForFacturacion(accountId, billingMonth)) addStatement(stmtDate);
  });
  return out;
}

/**
 * The credits of an open facturación (refunds, notas de crédito — negative one-shot lines that
 * are not payments, divisas abonos or traspasos de deuda), positive, per currency (the card's
 * billing frame first and each of its foreign currencies always present — `cardForeignCurrencies`
 * —, any other currency a line is in): what its facturado
 * nets ({@link openMonthForeignFacturado} for a foreign currency, the open-cycle charge sum for the frame)
 * that a card's still-owed reckoning applies to the previous facturación first, as the bank
 * does (`dashboardCcUpcomingPayments.ts`).
 */
export function openFacturacionCredits(accountId: number, billingMonth: string): Record<string, number> {
  const frame = cardBillingCurrency(accountId);
  const credits: Record<string, number> = { [frame]: 0 };
  for (const c of cardForeignCurrencies(accountId, frame)) credits[c] = 0;
  withCcOneShotScanCache(() => {
    for (const stmtDate of statementDatesForFacturacion(accountId, billingMonth)) {
      for (const r of billedOneShotLines(accountId, stmtDate)) {
        if (isCardPaymentLine(r) || isCardDebtTransferLine(r)) continue;
        const native = cardLineNativeAmount({ ...r, installment_flag: 0 });
        if (!native) continue;
        const amount = native.currency === frame ? roundToCurrency(native.amount, frame) : native.amount;
        if (amount < 0) credits[native.currency] = (credits[native.currency] ?? 0) - amount;
      }
    }
  });
  return Object.fromEntries(Object.entries(credits).map(([c, v]) => [c, roundToCurrency(v, c)]));
}

function installmentCuotaDueForAccountStatementDate(
  accountId: number,
  frame: string,
  statementDate: string,
  rates: DebtFrameRates | undefined
): number {
  const fxDateIso = balanceUsdFxDateIso(accountId, statementDate);
  const rows = linesOfClose(accountId, statementDate);

  const forDedupe: CcStatementLineForInstallmentTotals[] = rows.map((r) => ({
    statement_line_id: r.id,
    account_id: accountId,
    statement_date: statementDate,
    merchant: r.merchant,
    installment_flag: r.installment_flag,
    amount: r.amount,
    currency: r.currency,
    cuota_amount: r.cuota_amount,
    fx_date_iso: fxDateIso,
  }));
  const redundant = redundantInstallmentSummaryLineIds(forDedupe);

  let sum = 0;
  for (const r of rows) {
    if (redundant.has(r.id)) continue;
    if (r.installment_flag !== 1) continue;
    const cuota = debtCardLineFrameAmount(
      { installment_flag: 1, amount: r.amount, currency: r.currency, cuota_amount: r.cuota_amount },
      frame,
      fxDateIso,
      rates,
      `Account ${accountId} statement ${statementDate} cuota line ${r.id}`
    );
    if (cuota != null && cuota > 0) sum += cuota;
  }
  return sum;
}

/**
 * What a statement's header says it billed: «Monto total facturado a pagar» as printed, whatever
 * the sign — a period that ended in credit bills a negative amount (·0161: the peso statement of
 * 2018-06-25, −2xx.xxx, and six dollar ones), one with nothing to pay 0. Null only when the
 * statement prints none (open buckets, web pastes), which falls back to its lines. Reading ≤ 0 as
 * «no header» had left every credit out of the month-end anchors.
 */
export function statementHeaderFacturado(stmt: { monto_facturado: number | null }): number | null {
  return stmt.monto_facturado != null && Number.isFinite(stmt.monto_facturado) ? stmt.monto_facturado : null;
}

/**
 * What one statement billed: the amount in the statement's own currency and its value in the
 * card's billing frame (`cardBillingCurrency`).
 */
export type StatementFacturado = {
  currency: string;
  /** In `currency`; null when a frame statement prints no total and its lines and plans bill nothing. */
  amount: number | null;
  /** In the frame, to its coin; null with `amount`, or for a foreign amount whose debt-frame rate is not on file. */
  frame: number | null;
};

/**
 * What a statement billed. A statement in another currency than the card's billing frame bills
 * its printed total, else what its own lines bill (the Santander international JSON prints none),
 * valued in the debt frame of its own pay-by. A statement in the frame currency bills its printed
 * total, else its one-shot lines plus the cuotas of its close, else the plan ledger's month.
 */
export function facturadoFromStatement(
  accountId: number,
  statementDate: string,
  stmt: { id: number; currency: string; monto_facturado: number | null; source_kind: string; billing_month: string | null },
  rates?: DebtFrameRates
): StatementFacturado {
  const frame = cardBillingCurrency(accountId);
  const headerMonto = statementHeaderFacturado(stmt);
  if (stmt.currency !== frame) {
    const amount = headerMonto ?? foreignBilledFromStatementLines(stmt.id, stmt.currency);
    const rate = debtFramePerUnit(stmt.currency, frame, balanceUsdFxDateIso(accountId, statementDate), rates);
    return { currency: stmt.currency, amount, frame: rate != null ? roundToCurrency(amount * rate, frame) : null };
  }
  if (headerMonto != null) {
    const v = roundToCurrency(headerMonto, frame);
    return { currency: stmt.currency, amount: v, frame: v };
  }
  const revolving = sumRevolvingChargesForStatementDate(accountId, frame, statementDate, rates);
  const cuota = installmentCuotaDueForAccountStatementDate(accountId, frame, statementDate, rates);
  let v = revolving + cuota;
  if (v <= 0) {
    if (!isListingSourceKind(stmt.source_kind)) {
      // The statement's own facturación (`billingMonthForCcStatement`, stamped by the loader).
      const billingMonth = stmt.billing_month;
      if (billingMonth) {
        v = ledgerFacturadoClpForBillingMonth(accountId, billingMonth);
      }
    }
  }
  const billed = v > 0 ? v : null;
  return { currency: stmt.currency, amount: billed, frame: billed };
}

export function listCcBillingMonthBalances(accountId: number): CcBillingMonthBalanceRow[] {
  const rows = db
    .prepare(
      `SELECT id, billing_month, as_of_date, as_of_kind, metric, currency, amount
       FROM cc_billing_month_metrics WHERE account_id = ? ORDER BY id`
    )
    .all(accountId) as {
    id: number;
    billing_month: string;
    as_of_date: string;
    as_of_kind: string;
    metric: string;
    currency: string;
    amount: number;
  }[];
  const byKey = new Map<string, CcBillingMonthBalanceRow>();
  for (const r of rows) {
    const key = `${r.billing_month}|${r.as_of_date}|${r.as_of_kind}`;
    let row = byKey.get(key);
    if (!row) {
      row = {
        id: r.id,
        account_id: accountId,
        billing_month: r.billing_month,
        as_of_date: r.as_of_date,
        as_of_kind: r.as_of_kind,
        facturado_frame: null,
        cupo_utilizado_frame: 0,
        saldo_total_frame: 0,
        facturado_by_currency: {},
        saldo_total_by_currency: {},
        cupo_utilizado_by_currency: {},
      };
      byKey.set(key, row);
    }
    if (r.metric === "facturado") row.facturado_by_currency[r.currency] = r.amount;
    else if (r.metric === "saldo_total") row.saldo_total_by_currency[r.currency] = r.amount;
    else if (r.metric === "cupo_utilizado") row.cupo_utilizado_by_currency[r.currency] = r.amount;
    else throw new Error(`Account ${accountId}: billing-month metric ${r.metric} has no reader`);
  }
  const out = [...byKey.values()];
  const frame = cardBillingCurrency(accountId);
  for (const row of out) {
    row.facturado_frame = row.facturado_by_currency[frame] ?? null;
    row.saldo_total_frame = row.saldo_total_by_currency[frame] ?? 0;
    row.cupo_utilizado_frame = row.cupo_utilizado_by_currency[frame] ?? 0;
  }
  // The old table's order: month and as-of descending, ties by insertion.
  return out.sort(
    (a, b) => b.billing_month.localeCompare(a.billing_month) || b.as_of_date.localeCompare(a.as_of_date) || a.id - b.id
  );
}

export function patchCreditCardBillingConfig(
  accountId: number,
  patch: { billing_cycle_start_day?: number; billing_cycle_end_day?: number | null }
): void {
  const cur = loadCreditCardBillingConfig(accountId);
  const start = patch.billing_cycle_start_day ?? cur.billing_cycle_start_day;
  const end =
    patch.billing_cycle_end_day !== undefined
      ? patch.billing_cycle_end_day
      : cur.billing_cycle_end_day;
  db.prepare(
    `INSERT INTO credit_card_account_config (account_id, billing_cycle_start_day, billing_cycle_end_day)
     VALUES (?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET
       billing_cycle_start_day = excluded.billing_cycle_start_day,
       billing_cycle_end_day = excluded.billing_cycle_end_day`
  ).run(accountId, start, end ?? null);
}
