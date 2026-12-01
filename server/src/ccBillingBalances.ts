import { cacheKeyCcBillingPart } from "./cacheFamilies.js";
import { isListingSourceKind } from "./ccStatementSourceKind.js";
import { getAggregationCached } from "./cacheRegistry.js";
import {
  cardLineFrameAmountAtStoredRate,
  cardLineNativeAmount,
  debtCardLineFrameAmount,
  debtFrameAmount,
  debtFramePerUnit,
} from "./ccLineFrameAmount.js";
import { cardBillingCurrency, cardStreams, type CardStream } from "./cards/cardCurrencies.js";
import { planStreamAmountInFrame } from "./cards/planStreamFrame.js";
import { billingMonthContainingPurchase } from "./cards/facturacion.js";
import {
  billedOneShotLines,
  debtEventLines,
  linesOfStatement,
  planPurchaseEvents,
  withCcOneShotScanCache,
} from "./cards/purchases.js";
import { normalizeTransactionDateIso } from "./ccInstallmentPayBy.js";
import { annulledPurchaseRowsForAccount } from "./ccAnnulledPurchasesRead.js";
import { planPrepaymentPayoffEvents } from "./ccPlanPrepaymentsRead.js";
import { ccTraspasoLinkedFrameByOtherStreamLineId } from "./ccTraspasoDeudaLinks.js";
import { statementOwnBilling } from "./ccStreamStatementBilled.js";
import { db } from "./db.js";
import { loadCreditCardBillingConfig } from "./cards/config.js";
import { ledgerFacturadoForBillingMonth } from "./ccInstallmentLedgerDb.js";
import { roundToCurrency } from "./displayUnits.js";
import { sameCoin } from "./matching/money.js";
import { convertCurrency } from "./rates.js";
import { statementDatesForFacturacion } from "./cards/facturacionByStatementDate.js";
import { isCardDebtTransferLine, isCardPaymentLine } from "./ccPaymentLines.js";
import { parseDdMmYyToIso } from "nw-tracker-contracts";
import { requireStoredCardLineKind } from "./cards/lineKinds.js";
import { debtFrameFxDateIso } from "./cards/debtFxDate.js";
import { headerCarriedByBodyLine, headerPaymentEvents, statementPaymentKey } from "./cards/headerPayments.js";
import { listCcStatementsForAccount } from "./ccStatementsDb.js";
import { statementLineDateIso } from "./ccInstallmentPayBy.js";

export { debtFrameFxDateIso, payByFxDateIso } from "./cards/debtFxDate.js";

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
   * The entry in the card's billing frame (`cardBillingCurrency`; a non-frame amount at its
   * facturación's pay-by − 1), rounded to the frame's coin: what the evidence showed it cost — the
   * financing P/L and the frame sums (`postCloseLiveBalanceAdjustmentFrame`) read it. Null when a
   * non-frame line's amount has no rate (a header payment or a dated leg with none throws). A VALUE on a
   * date reads {@link amount} in {@link currency} instead.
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
 * A non-frame payment pays the facturación that closed before it, whose debt the month-end anchor
 * values at that facturación's debt fx: valued at its own statement's fx instead, the payment of a
 * large non-frame debt read the month's fx move as owed (·0161 2021-11: 3.xxx,xx USD at 839 vs the debt
 * at 803, −1xx.xxx between the anchor and the walk). Same pairing as `facturacionPaidOn`: the latest
 * statement in that currency closed strictly before the payment. Returns the statement_date
 * (dd/mm/yyyy) of the facturación a payment in `currency` dated `paymentIso` paid, or null when none
 * closed before it.
 */
export function streamPaymentPaidStatementDateResolver(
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
        fxDateByStatementDate.set(statementDate, debtFrameFxDateIso(accountId, statementDate));
      }
      return fxDateByStatementDate.get(statementDate) ?? null;
    };
    // A non-frame payment is valued at the debt fx of the facturación it paid
    // (`streamPaymentPaidStatementDateResolver`).
    const paidFacturacionStatementDate = streamPaymentPaidStatementDateResolver(accountId);

    // A linked traspaso-de-deuda non-frame abono carries minus what its cargo twin is booked at — the
    // pair is one debt reclassification and must net to exactly zero, never an fx estimate.
    // Unlinked traspaso legs (web-paste pastes, twin statement not imported) keep the fx
    // conversion below until the PDF import links the real pair.
    const traspasoFrameByLineIdByCurrency = new Map<string, Map<number, number>>();
    const linkedTraspasoFrame = (lineId: number, currency: string): number | undefined => {
      let byLine = traspasoFrameByLineIdByCurrency.get(currency);
      if (!byLine) {
        byLine = ccTraspasoLinkedFrameByOtherStreamLineId(accountId, currency, frame, fxDateFor);
        traspasoFrameByLineIdByCurrency.set(currency, byLine);
      }
      return byLine.get(lineId);
    };

    // The frame value stays null when FX/amount is unresolvable — the line still consumes its dedupe key
    // inside a window (same as the single-window loop did).
    const lines: PostCloseStreamEntry[] = [];
    // The payments the statements' bodies carry (`statementPaymentKey`): a header one of them repeats
    // is not a second payment (`headerCarriedByBodyLine`).
    const bodyPayments = new Set<string>();
    // The lines come with their debt day (`debtEventLines`: superseded lines and contract summaries
    // out, a backdated posting at its statement's close). Each is read in its own currency.
    for (const r of rows) {
      const iso = r.iso;
      const native = cardLineNativeAmount({ installment_flag: 0, amount: r.amount, currency: r.currency, cuota_amount: null });
      const key = r.dedupe_key ?? `${iso}|${r.merchant}|${r.currency}|${r.amount}`;
      const financing = isFinancingChargeLine(r) ? { financing: true } : {};
      if (native != null && native.amount < 0 && isCardPaymentLine(r)) bodyPayments.add(statementPaymentKey(r.statement_id, r.currency, native.amount));
      if (r.currency === frame) {
        const v = native != null ? roundToCurrency(native.amount, frame) : null;
        lines.push({ iso, key, frame_value: v, currency: r.currency, amount: v, ...financing, statement_date: r.statement_date });
        continue;
      }
      // A non-frame line: its frame value in the debt frame of its facturación — of the facturación it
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

    // Header payments, every stream by one rule (`headerPaymentEvents`, docs/card-statement-streams-plan.md §F).
    // A dated header (current Santander format): the previous facturación's MONTO CANCELADO is
    // statement meta, never a line — the parser drops the pagado-anterior row by design and only the
    // header carries the amount, with the printed payment date stored alongside (migration 166).
    // Synthesize the PAGO event so the between-anchors daily walk sees payments, not just charges.
    // A header a line of the stream's currency carries is skipped (no double count): a line on its
    // date, or a payment line of its own statement whatever date that prints; duplicate statement
    // versions collapse on the shared synthetic key. A header
    // in another currency than the frame is valued like a payment line of it: at the debt fx of the
    // facturación it paid.
    const { headers, legs } = headerPaymentEvents(accountId, null, { dated: true });
    for (const h of headers) {
      const pagoIso = h.paid_on!;
      const amtAbs = h.amount;
      // The same payment to the stream's coin (`< 1` read «to the peso» and let a dollar line a
      // dollar off pass as the header's payment).
      const covered = lines.some(
        (l) => l.iso === pagoIso && l.currency === h.currency && l.amount != null && sameCoin(l.amount, -amtAbs, h.currency)
      );
      if (covered || headerCarriedByBodyLine(h, bodyPayments)) continue;
      const inFrame = h.currency === frame;
      // A header in another stream with no rate on file throws (`debtFrameAmount`): left out of the
      // frame figure, the frame and per-stream balances would part without a word.
      const v = inFrame
        ? amtAbs
        : debtFrameAmount(
            amtAbs,
            h.currency,
            frame,
            fxDateFor(paidFacturacionStatementDate(h.currency, pagoIso) ?? h.statement_date),
            `Account ${accountId} statement ${h.statement_id} (${h.statement_date}): the ${h.currency.toUpperCase()} header payment of ${pagoIso}`
          );
      lines.push({
        iso: pagoIso,
        key: `hdr-pago|${inFrame ? "" : `${h.currency}|`}${pagoIso}|${amtAbs}`,
        frame_value: -v,
        currency: h.currency,
        amount: -amtAbs,
        statement_date: h.statement_date,
      });
    }

    // The dated legs of header payments a statement printed without a date (migration 213):
    // payments like the dated ones above, which the walk and the month-end anchors otherwise
    // never subtracted. A leg is the bank-debit remainder of its header, never a printed line.
    // A leg in another currency than the frame (migration 218: an old international statement's
    // header abono) is a payment in its currency like the lines above, valued at the debt fx of the
    // facturación it paid.
    for (const g of legs) {
      const statementDate = g.statement_date;
      const inFrame = g.currency === frame;
      let v = g.amount;
      if (!inFrame) {
        const fxDateIso = fxDateFor(paidFacturacionStatementDate(g.currency, g.paid_on) ?? statementDate);
        const rate = debtFramePerUnit(g.currency, frame, fxDateIso);
        if (rate == null) {
          throw new Error(
            `Account ${accountId} header payment leg ${g.leg_id} (close ${g.statement_close_iso}, paid ${g.paid_on}): ` +
              `no ${g.currency.toUpperCase()}/${frame.toUpperCase()} rate on or before ${fxDateIso ?? "an unknown date"}`
          );
        }
        v = g.amount * rate;
      }
      lines.push({
        iso: g.paid_on,
        key: `hdr-leg|${g.statement_close_iso}|${inFrame ? "" : `${g.currency}|`}${g.paid_on}|${g.amount}`,
        frame_value: -v,
        currency: g.currency,
        amount: -g.amount,
        statement_date: statementDate,
      });
    }

    // Card purchases the bank annulled before billing them (`cc_annulled_purchases`): the card owed
    // the amount from the purchase day until the day the bank dropped it. Two events with no
    // statement row (`statement_date` null, like an installment purchase event): the billing readers
    // that file entries by statement never see them, and neither is a financing charge, so the
    // derived flow carries both and the card's P/L stays 0. A non-frame amount is valued at the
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
 * consumed at purchase), in the plan's currency — a plan is a contract in its statement's currency,
 * so a dollar plan on a peso card is debt of the dollar sub-balance (docs/card-statement-streams-plan.md
 * §C) —, with its statement-frame value (`frame_value`: as it is in the frame stream, else at the
 * stored mid on the pay-by − 1 of the facturación its purchase falls in, `planStreamAmountInFrame`).
 * Consumed only by the daily owed walk / daily CC netting between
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
      // A plan of another stream is valued as a one-shot line of that stream bought the same day: at
      // the statement frame of the facturación that day falls in (a one-shot line's is its statement's,
      // `debtCardLineFrameAmount` in `normalizedPostCloseLines`), and only until the walk's next anchor,
      // which re-values the remainder in its own month's statement frame (`ccCupoFrame`).
      const frameValue = (amount: number, currency: string, iso: string, what: string): number =>
        currency === frame
          ? amount
          : planStreamAmountInFrame(accountId, currency, amount, billingMonthContainingPurchase(accountId, iso), `Account ${accountId} ${what}`, frame);
      for (const pu of purchases) {
        const iso = normalizeTransactionDateIso(pu.purchase_date);
        if (!iso) continue;
        const amt = roundToCurrency(pu.total_amount, pu.currency);
        if (!Number.isFinite(amt) || amt === 0) continue;
        const key = `inst-purchase|${pu.id}`;
        events.push({ iso, key, frame_value: frameValue(amt, pu.currency, iso, key), currency: pu.currency, amount: amt, statement_date: null });
      }
      // A plan the bank paid off at once leaves the plan frame on that day, in its currency; its
      // prepayment line is billed (`ccPlanPrepaymentsRead.ts`).
      for (const e of planPrepaymentPayoffEvents(accountId)) {
        events.push({ ...e, frame_value: frameValue(e.amount, e.currency, e.iso, e.key) });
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
  windows: readonly { billingMonth: string; monthEndIso: string }[]
): number[] {
  return unbilledAtMonthEndAdjustmentsByCurrency(accountId, billedMonthByStatementDate, windows).map((w) => w.frame);
}

/**
 * {@link unbilledAtMonthEndAdjustments} per window: the frame sum (each entry's frame value) and the
 * same entries per currency, each in the currency it is stated in (unrounded).
 */
export function unbilledAtMonthEndAdjustmentsByCurrency(
  accountId: number,
  billedMonthByStatementDate: ReadonlyMap<string, string>,
  windows: readonly { billingMonth: string; monthEndIso: string }[]
): { frame: number; native: CcOwedNative }[] {
  if (windows.length === 0) return [];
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
    const native: CcOwedNative = {};
    for (const e of entries) {
      if (e.iso > w.monthEndIso || seen.has(e.key)) continue;
      const billed = firstBilled.get(e.key) ?? null;
      if (billed != null && billed <= w.billingMonth) continue;
      seen.add(e.key);
      if (e.frame_value != null) sum += e.frame_value;
      if (e.amount != null) addToCcOwed(native, e.currency, e.amount);
    }
    return { frame: sum, native };
  });
}

/**
 * A figure of one stream of a card (docs/card-statement-streams-plan.md §A): in the stream's own
 * currency (`native`) and in the card's billing frame (`frame`). A card's frame figure is the sum of
 * its streams' frame values, each entry valued at its own rate (never a native total × one rate);
 * the native sums are the per-currency balances.
 */
export type StreamPair = { native: number; frame: number };

/** Adds `pair` to the stream `currency` of `into` (an absent stream starts at 0). */
export function addStreamPair(into: Map<string, StreamPair>, currency: string, pair: StreamPair): void {
  const cur = into.get(currency) ?? { native: 0, frame: 0 };
  into.set(currency, { native: cur.native + pair.native, frame: cur.frame + pair.frame });
}

/** Σ of the frame values of `byStream`. */
export function streamsFrameSum(byStream: ReadonlyMap<string, StreamPair>): number {
  let sum = 0;
  for (const p of byStream.values()) sum += p.frame;
  return sum;
}

/**
 * The open-cycle one-shot lines of a billing month (its statement dates, `statementDatesForFacturacion`:
 * every bucket and statement of the month, each stream's own lines) that `keep` keeps, per stream: each
 * line in its own currency, to that currency's coin at every step, and in the card's billing frame
 * (a line of another stream at its statement's debt fx, `debtFrameAmount`, which throws when no
 * rate is on file), to the frame's coin at every step. A line of zero bills nothing.
 */
function openCycleLinesByStream(
  accountId: number,
  billingMonth: string,
  keep: (r: { id: number; kind: string | null }) => boolean
): Map<string, StreamPair> {
  const frame = cardBillingCurrency(accountId);
  const out = new Map<string, StreamPair>();
  withCcOneShotScanCache(() => {
    for (const statementDate of statementDatesForFacturacion(accountId, billingMonth)) {
      const fxDateIso = debtFrameFxDateIso(accountId, statementDate);
      for (const r of billedOneShotLines(accountId, statementDate)) {
        if (!keep(r)) continue;
        const native = cardLineNativeAmount({ installment_flag: 0, amount: r.amount, currency: r.currency, cuota_amount: null });
        if (!native) continue;
        const value =
          native.currency === frame
            ? roundToCurrency(native.amount, frame)
            : debtFrameAmount(native.amount, native.currency, frame, fxDateIso, `Account ${accountId} statement ${statementDate} line ${r.id}`);
        const cur = out.get(native.currency) ?? { native: 0, frame: 0 };
        out.set(native.currency, {
          native: roundToCurrency(cur.native + native.amount, native.currency),
          frame: roundToCurrency(cur.frame + value, frame),
        });
      }
    }
  });
  return out;
}

/**
 * Open-cycle charges billed so far in a billing month, per stream (each in its currency and in the
 * card's billing frame, {@link openCycleLinesByStream}). Payment lines — PAGO / MONTO CANCELADO /
 * ABONO DE DIVISAS (stored kind `card_payment`) — are EXCLUDED: a payment in the open cycle settles
 * the *prior* facturación, so it must not reduce this cycle's billed amount (the feed's divisas abono
 * drove the open month to −US$xxx,xx on ·0781, 2026-08). Payments belong to the balance roll-forward
 * only ({@link openCyclePaymentsByStream}). Non-payment negative lines (refunds, notas de crédito)
 * still net in. The open month's facturado (`openMonthStreamFacturado`) and its balance roll read it.
 */
export function openCycleChargesByStream(accountId: number, billingMonth: string): Map<string, StreamPair> {
  return openCycleLinesByStream(accountId, billingMonth, (r) => !isCardPaymentLine(r));
}

/**
 * Σ of {@link openCycleChargesByStream} in the card's billing frame (`cardBillingCurrency`): every
 * stream's charges of the open cycle, each line at its own debt fx.
 */
export function incrementalChargesForBillingMonth(accountId: number, billingMonth: string): number {
  return streamsFrameSum(openCycleChargesByStream(accountId, billingMonth));
}

/**
 * Installment plans bought after `afterIso` (exclusive), per stream (the plan's currency) — each in
 * its currency and in the frame — at the value the owed walk adds them
 * (`normalizedInstallmentPurchaseEvents`: the plan's total on its purchase date). The open month's
 * balance roll-forward adds them beside the cycle's lines: a cuota purchase is debt from the day
 * it is made, and once a line becomes a plan it leaves the line sums (a converted or feed-created
 * plan supersedes its purchase row). The bound is the closed month's CALENDAR month-end, not its
 * close: that month's balance already carries every plan bought through its month-end (its cupo
 * is the plan remainder by calendar month), so a plan bought between the close and the month-end
 * (·0101, 28/09/2026) is already in it. In the frame stream (a plan is a contract in the frame).
 */
export function installmentPurchasesAfter(accountId: number, afterIso: string): Map<string, StreamPair> {
  const out = new Map<string, StreamPair>();
  for (const e of normalizedInstallmentPurchaseEvents(accountId)) {
    if (e.iso > afterIso) addStreamPair(out, e.currency, { native: e.amount, frame: e.frame_value });
  }
  return out;
}

/**
 * The open cycle's charges of each stream but the frame's, in that currency and in the card's billing
 * frame (`frame`, `cardBillingCurrency`): {@link openCycleChargesByStream} without the frame stream
 * — the parts of the open month's facturado in another currency (the facturación row's
 * `facturado_other_streams` entries).
 */
export function openMonthOtherStreamsFacturado(
  accountId: number,
  billingMonth: string
): Map<string, { amount: number; frame: number }> {
  const frame = cardBillingCurrency(accountId);
  const out = new Map<string, { amount: number; frame: number }>();
  for (const [currency, p] of openCycleChargesByStream(accountId, billingMonth)) {
    if (currency !== frame) out.set(currency, { amount: p.native, frame: p.frame });
  }
  return out;
}

/**
 * The credits of an open facturación (refunds, notas de crédito — negative one-shot lines that
 * are not payments, divisas abonos or traspasos de deuda), positive, per stream (every stream of the
 * card, `cardStreams`, the frame first, 0 when none; any other currency a line is in): what its
 * facturado nets that a card's still-owed reckoning applies to the previous facturación first, as the
 * bank does (`dashboardCcUpcomingPayments.ts`).
 */
export function openFacturacionCredits(accountId: number, billingMonth: string): Record<string, number> {
  const credits: Record<string, number> = {};
  for (const s of cardStreams(accountId)) credits[s.currency] = 0;
  withCcOneShotScanCache(() => {
    for (const stmtDate of statementDatesForFacturacion(accountId, billingMonth)) {
      for (const r of billedOneShotLines(accountId, stmtDate)) {
        if (isCardPaymentLine(r) || isCardDebtTransferLine(r)) continue;
        const native = cardLineNativeAmount({ ...r, installment_flag: 0 });
        if (!native) continue;
        const amount = roundToCurrency(native.amount, native.currency);
        if (amount < 0) credits[native.currency] = (credits[native.currency] ?? 0) - amount;
      }
    }
  });
  return Object.fromEntries(Object.entries(credits).map(([c, v]) => [c, roundToCurrency(v, c)]));
}

/**
 * The one-shot net of a billing month's lines in one stream (`currency`): charges and credits, payments
 * and debt transfers left out (they settle earlier facturaciones, by date), each line to the
 * currency's coin, never clamped — what a next-cycle facturación adds to the card's debt in that
 * stream (`nextCycleOneShotNet` in `ccBillingViews.ts`).
 */
export function oneShotNetInStream(accountId: number, billingMonth: string, currency: string): number {
  let sum = 0;
  withCcOneShotScanCache(() => {
    for (const stmtDate of statementDatesForFacturacion(accountId, billingMonth)) {
      for (const r of billedOneShotLines(accountId, stmtDate)) {
        if (isCardPaymentLine(r) || isCardDebtTransferLine(r)) continue;
        const native = cardLineNativeAmount({ ...r, installment_flag: 0 });
        if (native && native.currency === currency) sum = roundToCurrency(sum + native.amount, currency);
      }
    }
  });
  return sum;
}

/**
 * The payments filed under a billing month (PAGO / ABONO / ABONO DE DIVISAS lines of its
 * statements, stored kind `card_payment`), per stream, positive: in the stream's currency and in the
 * card's billing frame. A payment in another currency than the frame cancels the debt it paid at
 * that debt's fx, as the owed walk values it (`normalizedPostCloseLines`): the debt fx of the
 * latest statement of its currency closed before it (`streamPaymentPaidStatementDateResolver`),
 * else its own statement's — at this statement's fx instead, the rolled balance read the difference
 * between the paid facturación's rate and today's as owed. A payment of zero counts nothing; one
 * with no rate throws.
 */
export function openCyclePaymentsByStream(accountId: number, billingMonth: string): Map<string, StreamPair> {
  const frame = cardBillingCurrency(accountId);
  const out = new Map<string, StreamPair>();
  const dates = new Set(statementDatesForFacturacion(accountId, billingMonth));
  const paidStatementDate = streamPaymentPaidStatementDateResolver(accountId);
  for (const st of listCcStatementsForAccount(accountId)) {
    if (!dates.has(st.statement_date)) continue;
    const fxDateIso = debtFrameFxDateIso(accountId, st.statement_date);
    for (const r of linesOfStatement(st.id)) {
      if (!isCardPaymentLine(r)) continue;
      const native = cardLineNativeAmount({ installment_flag: 0, amount: r.amount, currency: r.currency, cuota_amount: null });
      if (!native) continue;
      const otherStreamPayment = r.currency !== frame && (r.amount ?? 0) < 0;
      const paymentIso = otherStreamPayment ? statementLineDateIso(r) : null;
      const paidDate = paymentIso ? paidStatementDate(r.currency, paymentIso) : null;
      const lineFxDateIso = paidDate ? debtFrameFxDateIso(accountId, paidDate) : fxDateIso;
      const v = debtCardLineFrameAmount(
        { installment_flag: 0, amount: r.amount, currency: r.currency, cuota_amount: null },
        frame,
        lineFxDateIso,
        `Account ${accountId} statement ${st.statement_date} payment line ${r.id}`
      );
      if (v == null) continue;
      addStreamPair(out, native.currency, { native: Math.abs(native.amount), frame: Math.abs(v) });
    }
  }
  return out;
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
  /** In `currency`, signed; null when the statement prints no total, has no billing line of its own and its plans bill nothing. */
  amount: number | null;
  /** In the frame, to its coin; null with `amount`, or for an amount in another currency whose debt-frame rate is not on file. */
  frame: number | null;
};

/**
 * What a stream's plans bill in a billing month: the stream's plan-ledger month, in its currency (a
 * plan is a contract in its statement's currency, docs/card-statement-streams-plan.md §C).
 */
function streamLedgerFacturadoForBillingMonth(stream: CardStream, billingMonth: string): number {
  return ledgerFacturadoForBillingMonth(stream.accountId, billingMonth, stream.currency);
}

/**
 * What a statement of a stream billed (docs/card-statement-streams-plan.md §A: one model for every
 * currency of a card; «a statement billed what it printed, credit included»):
 * 1. its printed total, whatever its sign;
 * 2. else, when it has billing lines of its own (`statementOwnBilling`, by `statement_id`: its
 *    one-shot lines less settlement credits, plus its billed cuotas — a co-dated statement of
 *    another stream bills its own), their signed sum, whatever its sign: a period whose only line
 *    is a refund billed that credit;
 * 3. else, when it is a statement (not a listing), the stream's plan-ledger month, when it bills
 *    something;
 * 4. else null: nothing to read.
 * The frame value: the amount itself in the frame stream, else at the debt fx of the statement's own
 * pay-by (`debtFrameFxDateIso`).
 */
export function streamStatementFacturado(
  stream: CardStream,
  stmt: { id: number; currency: string; statement_date: string; monto_facturado: number | null; source_kind: string; billing_month: string | null }
): StatementFacturado {
  const { accountId, currency } = stream;
  if (stmt.currency !== currency) {
    throw new Error(`Account ${accountId}: statement ${stmt.id} is in ${stmt.currency.toUpperCase()}, not in the ${currency.toUpperCase()} stream`);
  }
  const frame = cardBillingCurrency(accountId);
  const header = statementHeaderFacturado(stmt);
  let amount: number | null = null;
  if (header != null) {
    amount = roundToCurrency(header, currency);
  } else {
    const own = statementOwnBilling(stmt.id, currency);
    if (own.lines > 0) {
      amount = own.amount;
    } else if (!isListingSourceKind(stmt.source_kind) && stmt.billing_month) {
      // The statement's own facturación (`billingMonthForCcStatement`, stamped by the loader).
      const ledger = streamLedgerFacturadoForBillingMonth(stream, stmt.billing_month);
      if (ledger > 0) amount = ledger;
    }
  }
  if (amount == null) return { currency, amount: null, frame: null };
  if (stream.frame) return { currency, amount, frame: amount };
  const rate = debtFramePerUnit(currency, frame, debtFrameFxDateIso(accountId, stmt.statement_date));
  return { currency, amount, frame: rate != null ? roundToCurrency(amount * rate, frame) : null };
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
