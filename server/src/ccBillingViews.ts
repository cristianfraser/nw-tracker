import {
  balanceUsdFxDateIso,
  incrementalChargesForBillingMonth,
  installmentPurchasesAfter,
  listCcBillingMonthBalances,
  facturadoFromStatement,
  openMonthForeignFacturado,
  payByFxDateIso,
  unbilledAtMonthEndAdjustments,
  foreignPaymentPaidStatementDateResolver,
  type CcBillingMonthBalanceRow,
  type CcOwedNative,
} from "./ccBillingBalances.js";
import { cardLineNativeAmount, debtCardLineFrameAmount, debtFrameAmount, debtFramePerUnit, debtFrameRates, REAL_DEBT_FRAME_RATES, type DebtFrameRates } from "./ccExpenseAmountClp.js";
import { cardBillingCurrency } from "./cards/cardCurrencies.js";
import {
  accountHasStatementsIn,
  cardForeignCurrencies,
  facturacionForeignRatesForAccount,
  type FacturacionForeignRateSource,
} from "./ccFacturacionForeignRate.js";
import { currencyMinorDigits, roundToCurrency, sumInCurrency } from "./displayUnits.js";
import { billedOneShotLines, withCcOneShotScanCache, planCount } from "./cards/purchases.js";
import {
  primaryStatementOfSlot,
  statementSlotsByBillingMonth,
  type CcStatementSlotByCurrency,
} from "./ccBillingStatementSlots.js";
import { ccLedgerMonthEndIso, creditCardInstallmentPaymentsByBillingMonth, installmentRemainingClpByCalendarMonth, liveCreditCardOutstandingClp } from "./ccInstallmentLedgerDb.js";
import { cardStoppedBilling } from "./cards/lifecycle.js";
import { billingMonthForManualLedgerPurchase, closeDateForBillingMonth, pdfClosedBillingMonthsForAccount, provisionallyClosedBillingMonthsForAccount } from "./cards/facturacion.js";
import { feedBillingCloseForMonth, type CcCloseSource } from "./cards/facturacion.js";
import type { CcCuotaPurchaseKind } from "./ccCuotaPurchaseKinds.js";
import { facturacionMonthByStatementDate, statementDatesForFacturacion } from "./cards/facturacionByStatementDate.js";
import { parseOpenWebPasteBillingMonth } from "./cards/openWebPasteSource.js";
import { linesOfStatement, openCycleCuotaPurchaseLines, type OpenCycleCuotaPurchaseLine } from "./cards/purchases.js";
import { isCardDebtTransferLine, isCardPaymentLine } from "./ccPaymentLines.js";
import { ymCompare } from "./calendarMonth.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { derivedPayByIso, resolveInstallmentPayByIso, statementLineDateIso } from "./ccInstallmentPayBy.js";
import { ccDerivedPayByRuleForAccount } from "./ccIssuerForAccount.js";
import { listCcStatementsForAccount, type CcStatementRow } from "./ccStatementsDb.js";
import type { CcInstallmentMonthRow } from "./cards/planTypes.js";
import { ddMmYyyyFromIso, parseDdMmYyToIso, addCalendarMonths } from "nw-tracker-contracts";
/**
 * A detalle row in the STATEMENT frame — what the billing-detail bundle builds and every internal
 * reader consumes: the month-end valuation anchors (`ccLedgerStatementClosingPointsFrame`), the
 * stored `cc_billing_month_metrics` snapshot, the «Cupo» card and the historial's billing-frame
 * fallback. A closed month's billed cuotas ride inside its facturado and its cupo is the plan
 * remainder after its close; facturado + cupo = balance. The month frame the table shows
 * ({@link CcBillingDetailMonthRow}) is overlaid outside the bundle, so nothing the bundle build
 * reaches can read it — the daily walk that produces it reads this bundle.
 */
export type CcBillingDetailStatementRow = {
  billing_month: string;
  as_of_date: string;
  as_of_kind: "statement" | "manual";
  /** Closed-statement facturado only; null when not yet closed. */
  total_facturado_actual: number | null;
  /** Same as actual for balance math (no manual estimate). */
  total_facturado: number | null;
  /**
   * Statement frame: the plan remainder after this facturación's close, the live cupo for the
   * open month (`ccCupoFrame`). What the statement prints as «cupo utilizado en cuotas».
   */
  cupo_statement: number;
  /** Ledger cuota due in the pay-by month (~10th of month after close). */
  cuota_a_pagar_next_mes: number;
  /**
   * Statement frame: facturado + `cupo_statement`, plus — on a closed month — the activity
   * dated through its calendar month-end that a later facturación bills. The month-end anchor.
   */
  balance_statement: number;
  /** Plan-only future month (no statement or balance evidence yet). */
  projected?: boolean;
  /**
   * Closed at the bank, statement not imported yet (see `isProvisionallyClosedBillingMonth`):
   * facturado is the feed's SALDO INICIAL when the feed observed the close, else the app's
   * estimate. Statement-framed like a closed month so the next month's roll starts from it.
   */
  provisional?: boolean;
};

/**
 * The «Detalle por mes» row the card and group payloads carry (the client DTO): the statement
 * frame plus the MONTH frame — the historial chart's two lines on the month's last day (today for
 * the current month, the plan tail after it), overlaid from the same sampled map the chart is
 * drawn from (`overlayBillingDetailMonthLines` in `creditCardChartSeries.ts`), so the table's
 * «Deuda en cuotas» and «Balance total» equal the chart point of the same month by construction.
 * Billed cuotas leave the plan debt on their pay-by (~10th of the next month), so a closed month
 * reads one billed cycle above its statement cupo here (·0901 2026-10: 5,6 M statement frame,
 * 7,5 M on the 31st).
 */
export type CcBillingDetailMonthRow = CcBillingDetailStatementRow & {
  /** Month frame: «deuda en cuotas» (the plan-debt walk) on the month's last day; null when the lines have none. */
  cupo_en_cuotas: number | null;
  /** Month frame: «saldo total» (the owed walk) on the month's last day; null when the lines have none. */
  balance_total: number | null;
};

export type CcFacturacionRow = {
  billing_month: string;
  close_date: string;
  close_date_iso: string;
  pay_by: string | null;
  pay_by_iso: string | null;
  /** Where the pay-by comes from: the statement's printed PAGAR HASTA, or derived from the close
   * (~10th of the next month) while no statement prints it — open and provisional months, and a
   * statement without the field. Null with no pay-by at all. */
  pay_by_source: "statement" | "derived" | null;
  /** What it billed in the card's billing currency itself (`cardBillingCurrency`). */
  facturado: number | null;
  /**
   * What the facturación billed in each foreign currency the card bills in (`cardForeignCurrencies`),
   * with its value in the billing currency and the rate it shows at (docs/any-currency-plan.md C3).
   */
  facturado_foreign: CcFacturadoForeign[];
  facturado_total: number | null;
  cuota_a_pagar: number | null;
  /**
   * «Deuda en cuotas» in the statement frame: the plan cuotas not yet billed after this
   * facturación's close plus the month's tagged cuota purchases of unknown count — what the
   * statement prints as «saldo capital cuotas». The same post-close rule on every row, the open
   * month included (never the live cupo, which still holds the cuotas the open close will bill);
   * null only on a card with no plan ledger.
   */
  deuda_en_cuotas: number | null;
  /** No imported PDF close yet — facturado = únicos + cuota a pagar. */
  is_open_month: boolean;
  /** Closed at the bank, statement pending (feed SALDO INICIAL or a passed announced close). */
  is_provisional_close: boolean;
  /**
   * A cycle after the open facturación that already holds purchases: on a Santander close day the
   * closing facturación is still the open one while a purchase dated that day bills the next. Not
   * open and not closed; from the day after the close it is the open facturación.
   */
  is_next_cycle: boolean;
  /** Where `close_date` comes from; `estimated` = config cycle, nothing published by the bank. */
  close_date_source: CcCloseSource;
  /** Provisional month with the bank's total: what the app had estimated for it (únicos + cuotas). */
  provisional_estimate_total: number | null;
};

/** A facturación's billing in one foreign currency. */
export type CcFacturadoForeign = {
  currency: string;
  /**
   * What it billed in the currency: null on a closed month with no statement in it; an open cycle
   * that has billed nothing in it yet reads 0.
   */
  amount: number | null;
  /** Its amount in the billing currency: at the rate it shows (`rate`) once rates apply, the debt frame (pay-by − 1) before. */
  billing_amount: number | null;
  /**
   * The rate the charges in this currency show at — `clp` and the expense lines: the rate actually
   * paid, today's while unpaid (`ccFacturacionForeignRate.ts`). Null on a card that never billed
   * in the currency, and on the rows before rates apply.
   */
  rate: number | null;
  rate_source: FacturacionForeignRateSource | null;
};

/** The row's entries, one per foreign currency the card bills in, from what each billed (absent: nothing). */
function facturadoForeignEntries(
  accountId: number,
  frame: string,
  billed: ReadonlyMap<string, { amount: number | null; frame: number | null }>
): CcFacturadoForeign[] {
  return cardForeignCurrencies(accountId, frame).map((currency) => {
    const b = billed.get(currency);
    return { currency, amount: b?.amount ?? null, billing_amount: b?.frame ?? null, rate: null, rate_source: null };
  });
}

/** The row's entry in `currency`, if the card bills in it. */
export function facturadoForeignIn(row: Pick<CcFacturacionRow, "facturado_foreign">, currency: string): CcFacturadoForeign | null {
  return row.facturado_foreign.find((f) => f.currency === currency) ?? null;
}

/**
 * A foreign amount valued as debt in the card's billing frame `frame` for a facturación paid by
 * `payByIso` (the stored mid of pay-by − 1, or the rate of a split pass), to the frame's coin. Null
 * when there is no pay-by or no rate on file.
 */
function foreignToFrameAsDebt(
  amount: number,
  currency: string,
  frame: string,
  payByIso: string | null,
  rates: DebtFrameRates | undefined
): number | null {
  if (!Number.isFinite(amount) || !payByIso) return null;
  const rate = debtFramePerUnit(currency, frame, payByFxDateIso(payByIso), rates);
  return rate == null ? null : roundToCurrency(amount * rate, frame);
}

function pickSnapshotRow(
  rows: CcBillingMonthBalanceRow[],
  billingMonth: string
): CcBillingMonthBalanceRow | null {
  const forMonth = rows.filter(
    (r) => r.billing_month === billingMonth && r.as_of_kind !== "month_end"
  );
  const statement = forMonth.find((r) => r.as_of_kind === "statement");
  if (statement) return statement;
  const manual = forMonth.find((r) => r.as_of_kind === "manual");
  return manual ?? null;
}

/**
 * Cupo en cuotas of a billing month. The live cupo — every cuota still unpaid, the ones just
 * billed included (the bank's «cupo utilizado en cuotas») — is the OPEN month's frame. A closed
 * month, by statement or provisionally, carries its billed cuotas inside facturado, so its cupo is
 * the plan remainder after it. The rule used to key on the calendar month, which handed a month
 * closed on the 24th the live figure until the 31st and counted its billed cuotas twice: the
 * provisionally closed 2026-09 ·0901 row read 1x,xx M against an 8,xx M owed walk (first cuotas
 * only on statement-closed months, whose later cuotas the live figure already treats as paid).
 *
 * The live figure learns a cuota was billed from the statement that prints it, so while a month is
 * only provisionally closed its cuotas still count as unbilled there. The open month subtracts them
 * (`provisionalBilledCuotas`): the bank moved them into that month's facturado at the close, and
 * without it the open row carried them on top of the provisional row that already bills them —
 * 2026-10 ·0901 read 7,xx M of cuota debt against September's 5,xx M until the September
 * statement arrived.
 *
 * One rule for every reader, through {@link ccCupoFrame}: the detalle, the stored
 * `cc_billing_month_metrics` snapshot (which copies the detalle's rows) and the month-end
 * valuation fallback. The last two used to carry their own copies keyed on the calendar month —
 * the double count above — one of them on the UTC month, which turns at 21:00 Chile.
 */
function cupoEnCuotasForBillingMonth(
  billingMonth: string,
  cupoLive: number,
  openBillingMonth: string | null,
  remainingAfterMonth: ReadonlyMap<string, number>,
  pendingCuotaPurchases: ReadonlyMap<string, number>,
  provisionalBilledCuotas: number
): number {
  // Feed-typed cuota purchases with no plan yet are installment debt from their purchase date:
  // all of them are part of the debt «now», and a closed month still owes its own in full
  // (nothing of a cuota comercio is billed in its cycle; a precio contado's first cuota, which is,
  // is the one small overlap left until the statement's plan replaces the line).
  if (openBillingMonth && billingMonth === openBillingMonth) {
    let pending = 0;
    for (const v of pendingCuotaPurchases.values()) pending += v;
    return Math.max(0, cupoLive - provisionalBilledCuotas) + pending;
  }
  return cupoAfterCloseForBillingMonth(billingMonth, remainingAfterMonth, pendingCuotaPurchases);
}

/**
 * The post-close rule of {@link cupoEnCuotasForBillingMonth} applied to any billing month, the
 * open one included: the plan remainder after the month's close plus that month's tagged cuota
 * purchases of unknown count — the «saldo capital cuotas» a statement of that close prints.
 */
function cupoAfterCloseForBillingMonth(
  billingMonth: string,
  remainingAfterMonth: ReadonlyMap<string, number>,
  pendingCuotaPurchases: ReadonlyMap<string, number>
): number {
  return (remainingAfterMonth.get(billingMonth) ?? 0) + (pendingCuotaPurchases.get(billingMonth) ?? 0);
}

/** What decides a card's billing months — open, provisionally closed — and each month's cupo en cuotas. */
export type CcCupoFrame = {
  /** The card stopped billing (`cardStoppedBilling`): no provisional months. */
  inactive: boolean;
  /** The open facturación (`billingMonthForManualLedgerPurchase`, from the bank's close evidence). */
  openBillingMonth: string | null;
  /** Closed at the bank, statement not imported yet. */
  provisionalMonths: Set<string>;
  /** Cupo en cuotas of a billing month ({@link cupoEnCuotasForBillingMonth}). */
  cupoEnCuotas: (billingMonth: string) => number;
  /**
   * The cuotas left unbilled after a billing month's close ({@link cupoAfterCloseForBillingMonth}):
   * equal to `cupoEnCuotas` on a closed month, the post-close rule instead of the live figure
   * on the open one — the facturaciones' «deuda en cuotas» column.
   */
  cupoAfterClose: (billingMonth: string) => number;
};

/**
 * The cupo frame of one card, in its billing frame (`cardBillingCurrency`; plan amounts are in it
 * by definition: each plan row states it, the plan readers refusing any other). `ledgerMonths` is the plan schedule by facturación,
 * full history (the detalle's cuota-a-pagar source): what a provisional close billed is read from it.
 */
export function ccCupoFrame(accountId: number, ledgerMonths: readonly CcInstallmentMonthRow[]): CcCupoFrame {
  const inactive = cardStoppedBilling(accountId);
  // Closed at the bank, statement pending: a row even without bucket lines, statement-framed.
  const provisionalMonths = inactive
    ? new Set<string>()
    : provisionallyClosedBillingMonthsForAccount(accountId);
  const openBillingMonth = billingMonthForManualLedgerPurchase(accountId);
  const cupoLive = liveCreditCardOutstandingClp(accountId) ?? 0;
  const remainingAfterMonth = installmentRemainingClpByCalendarMonth(accountId);
  const pendingCuotaPurchases = cuotaPurchaseLinesByBucketMonth(accountId);
  // Cuotas the bank billed at a close whose statement has not arrived (see the cupo rule).
  let provisionalBilledCuotas = 0;
  for (const bm of provisionalMonths) {
    if (openBillingMonth == null || bm < openBillingMonth) {
      provisionalBilledCuotas += cuotaAPagarNextMes(bm, ledgerMonths);
    }
  }
  // Plan amounts in the frame with cents: each figure to the frame's coin.
  const frame = cardBillingCurrency(accountId);
  return {
    inactive,
    openBillingMonth,
    provisionalMonths,
    cupoEnCuotas: (billingMonth) =>
      roundToCurrency(
        cupoEnCuotasForBillingMonth(
          billingMonth,
          cupoLive,
          openBillingMonth,
          remainingAfterMonth,
          pendingCuotaPurchases,
          provisionalBilledCuotas
        ),
        frame
      ),
    cupoAfterClose: (billingMonth) =>
      roundToCurrency(cupoAfterCloseForBillingMonth(billingMonth, remainingAfterMonth, pendingCuotaPurchases), frame),
  };
}

export type { CcStatementSlotByCurrency } from "./ccBillingStatementSlots.js";
export { statementSlotsByBillingMonth } from "./ccBillingStatementSlots.js";

/**
 * What a slot's statements billed: the frame statement's facturado (the card's billing frame,
 * `cardBillingCurrency`) and one entry per foreign statement.
 */
type SlotFacturado = {
  /** The frame statement's facturado; null when the slot has none or it billed nothing. */
  frame: number | null;
  /** Each foreign statement: what it billed in its currency and that in the frame (debt frame). */
  foreign: Map<string, { amount: number; frame: number }>;
};

/**
 * Each statement of a slot through `facturadoFromStatement`. A foreign statement's frame value is
 * the debt frame of the FACTURACIÓN's pay-by (`payByIso`), else of the statement's own; an amount
 * with no rate on file either way throws — a total that left it out would read the month short.
 */
function slotFacturado(
  accountId: number,
  frame: string,
  slot: CcStatementSlotByCurrency,
  payByIso: string | null,
  rates: DebtFrameRates | undefined
): SlotFacturado {
  const out: SlotFacturado = { frame: null, foreign: new Map() };
  for (const [currency, st] of slot) {
    const derived = facturadoFromStatement(accountId, st.statement_date, st, rates);
    if (currency === frame) {
      out.frame = derived.frame;
      continue;
    }
    const amount = derived.amount ?? 0;
    const value = foreignToFrameAsDebt(amount, currency, frame, payByIso, rates) ?? derived.frame;
    if (value == null) {
      if (amount !== 0) {
        throw new Error(
          `Account ${accountId} statement ${st.statement_date}: no ${currency.toUpperCase()} debt-frame rate ` +
            `for its facturado (pay-by ${payByIso ?? "unknown"})`
        );
      }
      out.foreign.set(currency, { amount, frame: 0 });
      continue;
    }
    out.foreign.set(currency, { amount, frame: value });
  }
  return out;
}

/** What a billing-month statement slot billed in each currency a statement of it is in (0 when it billed none). */
export function facturadoByCurrencyForStatementSlot(accountId: number, slot: CcStatementSlotByCurrency): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [currency, st] of slot) {
    out[currency] = facturadoFromStatement(accountId, st.statement_date, st, REAL_DEBT_FRAME_RATES).amount ?? 0;
  }
  return out;
}

/**
 * Every currency's facturado of a billing month's imported statements, in the card's billing frame
 * `frame` (header or line-derived).
 */
function facturadoTotalForStatementSlot(
  accountId: number,
  frame: string,
  slot: CcStatementSlotByCurrency,
  rates: DebtFrameRates | undefined
): number | null {
  const primary = primaryStatementOfSlot(accountId, slot);
  if (!primary) return null;
  const { pay_by_iso: payByIso } = resolveFacturacionPayBy(accountId, slot, primary);
  const billed = slotFacturado(accountId, frame, slot, payByIso, rates);
  // A statement in credit bills a negative amount (`statementHeaderFacturado`): the total may be
  // 0 or below, and is still what the statements billed.
  if (billed.frame == null && billed.foreign.size === 0) return null;
  let total = billed.frame ?? 0;
  for (const f of billed.foreign.values()) total = roundToCurrency(total + f.frame, frame);
  return total;
}


/**
 * Sum PAGO / ABONO / ABONO DE DIVISAS lines in a billing month, in the card's billing frame
 * (`cardBillingCurrency`; DB stores payments as negative). A divisas abono is a line in the foreign
 * currency — it is valued through `debtCardLineFrameAmount` at `balanceUsdFxDateIso`, the exact helper + FX date the
 * open-cycle charge sums use, so the open-month balance roll (charges − payments) is unchanged
 * by classifying it as a payment instead of a negative charge.
 */
export function paymentAbonosForBillingMonth(
  accountId: number,
  billingMonth: string,
  rates?: DebtFrameRates
): number {
  const frame = cardBillingCurrency(accountId);
  let sum = 0;
  const dates = new Set(statementDatesForFacturacion(accountId, billingMonth));
  // A foreign payment cancels the foreign debt it paid at that debt's fx, as the owed walk values it
  // (`normalizedPostCloseLines`): at this statement's fx instead, the rolled balance read the
  // difference between the paid facturación's rate and today's as owed.
  const paidStatementDate = foreignPaymentPaidStatementDateResolver(accountId);
  for (const st of listCcStatementsForAccount(accountId)) {
    if (!dates.has(st.statement_date)) continue;
    const fxDateIso = balanceUsdFxDateIso(accountId, st.statement_date);
    const rows = linesOfStatement(st.id);
    for (const r of rows) {
      if (!isCardPaymentLine(r)) continue;
      const foreignPayment = r.currency !== frame && (r.amount ?? 0) < 0;
      const paymentIso = foreignPayment ? statementLineDateIso(r) : null;
      const paidDate = paymentIso ? paidStatementDate(r.currency, paymentIso) : null;
      const lineFxDateIso = paidDate ? balanceUsdFxDateIso(accountId, paidDate) : fxDateIso;
      // Null = a payment line of zero; a foreign payment with no rate throws.
      const v = debtCardLineFrameAmount(
        { installment_flag: 0, amount: r.amount, currency: r.currency, cuota_amount: null },
        frame,
        lineFxDateIso,
        rates,
        `Account ${accountId} statement ${st.statement_date} payment line ${r.id}`
      );
      if (v == null) continue;
      sum += Math.abs(v);
    }
  }
  return sum;
}

/** The open month's facturado before rounding: all lines in the frame less the pending cuota purchases, clamped once at zero. */
export function openMonthFacturadoFrameSum(charges: number, pendingCuotaPurchases: number): number {
  const net = charges - pendingCuotaPurchases;
  return net > 0 ? net : 0;
}

/**
 * Open-month facturado from imported statement lines only (matches facturación modal scope).
 * PAGOs are NOT netted here: a PAGO in the open cycle settles the *prior* facturación, so it
 * must not reduce this cycle's billed únicos. Pasted "últimos movimientos" always carry the
 * prior bill's PAGO (dated post-cierre → lands in the open web-paste bucket); netting it drove
 * the total negative and the clamp collapsed facturado to cuota-only. Matches the closed-month
 * convention (`facturadoFromStatement` = charges + cuotas, payment merchants excluded). Payments
 * belong to the balance roll-forward only (see `buildBillingDetailByMonthInner`). The ≥0 clamp
 * stays for the refund-heavy edge (non-payment negative lines still net inside the sum).
 * In the card's billing frame (`cardBillingCurrency`).
 */
export function facturadoFromOpenMonthStatementLines(
  accountId: number,
  billingMonth: string,
  rates?: DebtFrameRates
): number {
  const frame = cardBillingCurrency(accountId);
  // A cuota purchase the feed typed but whose plan is not known yet is not billed in its cycle
  // (cuota comercio: nothing; precio contado: one cuota of an unknown count) — `ccFeedCuotaPurchases.ts`.
  const pendingCuotaPurchases = cuotaPurchaseLinesByBucketMonth(accountId).get(billingMonth) ?? 0;
  // One ≥ 0 clamp on the frame-valued sum of every line (foreign lines converted with the debt-frame
  // rate) less the pending cuota purchases, on purpose and unchanged from the peso-only code: a
  // per-currency clamp would change what an open month with a foreign refund reads.
  return roundToCurrency(openMonthFacturadoFrameSum(incrementalChargesForBillingMonth(accountId, billingMonth, rates), pendingCuotaPurchases), frame);
}

/** A feed-typed cuota purchase still waiting for its plan: the count is not known yet. */
export type CcPendingCuotaPurchase = {
  statement_line_id: number;
  merchant: string | null;
  /** Purchase date (ISO) — installment debt from this day, like a plan's contract. */
  purchase_date: string;
  /** Full principal in the card's billing frame: what the feed listed, a foreign principal in its bucket's debt frame. */
  amount: number;
  kind: CcCuotaPurchaseKind;
  /** The open-bucket facturación the line sits in (`YYYY-MM`). */
  billing_month: string;
};

/**
 * Feed-typed cuota purchases whose plan is not known yet (`cuota_purchase_kind`, see
 * `ccFeedCuotaPurchases.ts`). A line a plan already supersedes is excluded — the plan carries it.
 * One list for every reader: the cupo figures, the daily «deuda en cuotas» walk, the projected
 * rows and the card page's «¿cuántas cuotas?» notice.
 */
export function pendingCuotaPurchaseLines(accountId: number): CcPendingCuotaPurchase[] {
  const frame = cardBillingCurrency(accountId);
  const out: CcPendingCuotaPurchase[] = [];
  for (const r of openCycleCuotaPurchaseLines(accountId)) {
    const bm = parseOpenWebPasteBillingMonth(r.source_pdf);
    if (!bm) continue;
    const purchaseDate =
      parseDdMmYyToIso(String(r.transaction_date ?? "")) ?? parseDdMmYyToIso(String(r.posting_date ?? ""));
    if (!purchaseDate) {
      throw new Error(`Cuota purchase line ${r.id} (${r.merchant ?? "?"}) has no parseable date`);
    }
    out.push({
      statement_line_id: r.id,
      merchant: r.merchant,
      purchase_date: purchaseDate,
      amount: pendingCuotaPrincipal(accountId, frame, r),
      kind: r.cuota_purchase_kind,
      billing_month: bm,
    });
  }
  return out;
}

/**
 * A pending cuota purchase's principal in the card's billing frame `frame`: a frame line's amount
 * as listed, a line in any other currency in the debt frame of its bucket (`debtFrameAmount`, which
 * throws when no rate is on file — the cupo figures would otherwise carry the purchase as 0).
 */
function pendingCuotaPrincipal(accountId: number, frame: string, r: OpenCycleCuotaPurchaseLine): number {
  if (r.amount == null) throw new Error(`Cuota purchase line ${r.id} has no amount`);
  if (r.currency === frame) return Math.abs(r.amount);
  return debtFrameAmount(
    Math.abs(r.amount),
    r.currency,
    frame,
    balanceUsdFxDateIso(accountId, r.statement_date),
    REAL_DEBT_FRAME_RATES,
    `Account ${accountId} cuota purchase line ${r.id}`
  );
}

/** Σ of {@link pendingCuotaPurchaseLines} (in the card's billing frame) per open-bucket month. */
function cuotaPurchaseLinesByBucketMonth(accountId: number): Map<string, number> {
  const frame = cardBillingCurrency(accountId);
  const out = new Map<string, number>();
  for (const p of pendingCuotaPurchaseLines(accountId)) {
    out.set(p.billing_month, roundToCurrency((out.get(p.billing_month) ?? 0) + p.amount, frame));
  }
  return out;
}

/**
 * What a next-cycle facturación (a Santander close day's purchases, see `is_next_cycle`) adds to
 * the card's debt in its billing frame beside its payments: its one-shot lines in the frame
 * currency (`cardBillingCurrency`), credits netted and never
 * clamped — the same lines `ccOwedByCurrency` adds — less its feed-typed cuota purchases, which
 * the glance counts on their own. Payments and debt transfers stay out: they settle earlier
 * facturaciones, by date.
 */
export function nextCycleOneShotNet(accountId: number, billingMonth: string): number {
  const frame = cardBillingCurrency(accountId);
  let sum = 0;
  withCcOneShotScanCache(() => {
    for (const stmtDate of statementDatesForFacturacion(accountId, billingMonth)) {
      for (const r of billedOneShotLines(accountId, stmtDate)) {
        if (isCardPaymentLine(r) || isCardDebtTransferLine(r)) continue;
        const native = cardLineNativeAmount({ ...r, installment_flag: 0 });
        if (native && native.currency === frame) sum = roundToCurrency(sum + native.amount, frame);
      }
    }
  });
  // Frame amounts with cents: the net to the frame's coin (the glance's segments add it up).
  return roundToCurrency(sum - (cuotaPurchaseLinesByBucketMonth(accountId).get(billingMonth) ?? 0), frame);
}

/**
 * Open-month facturado: what is billed in THIS facturación cycle — charges/únicos billed so
 * far plus the cuota a pagar — not the prior balance rolled forward, and not net of the prior
 * bill's PAGO. Shared by Facturaciones and Detalle por mes so both views report the same facturado.
 */
function openMonthFacturadoTotal(
  accountId: number,
  billingMonth: string,
  cuotaAPagar: number,
  rates: DebtFrameRates | undefined
): number {
  const uniquo = facturadoFromOpenMonthStatementLines(accountId, billingMonth, rates);
  return roundToCurrency(uniquo + cuotaAPagar, cardBillingCurrency(accountId));
}


type ProvisionalFacturado = {
  /** `feed` = the bank's billed total (SALDO INICIAL); `estimate` = únicos + cuotas. */
  source: "feed" | "estimate";
  close_iso: string;
  close_ddmmyyyy: string;
  close_source: CcCloseSource;
  pay_by_iso: string | null;
  /** In the card's billing frame, as every figure here but the foreign amounts. */
  facturado: number;
  /**
   * What it billed per foreign currency, in that currency and in the frame: the feed's SALDO
   * INICIAL in each currency it states one, else the open cycle's lines in each currency.
   */
  foreign: Map<string, { amount: number | null; frame: number | null }>;
  total: number;
  /** The app's own estimate for the month (únicos billed so far + cuota a pagar). */
  estimate_total: number;
};

/**
 * The open cycle's foreign lines of a month as facturado entries: each currency a line bills in,
 * its amount and its value in the card's billing frame `frame` (to the frame's coin), left out
 * when both are 0.
 */
function openCycleForeignFacturado(
  accountId: number,
  frame: string,
  billingMonth: string,
  rates: DebtFrameRates | undefined
): Map<string, { amount: number; frame: number }> {
  const out = new Map<string, { amount: number; frame: number }>();
  for (const [currency, v] of openMonthForeignFacturado(accountId, billingMonth, rates)) {
    if (v.amount !== 0 || v.frame !== 0) out.set(currency, { amount: v.amount, frame: roundToCurrency(v.frame, frame) });
  }
  return out;
}

/**
 * Facturado of a provisionally closed month. When the feed observed the close, the bank already
 * stated the billed total per currency (SALDO INICIAL = «Monto total facturado», verified against
 * statements) and it replaces the app's estimate outright; a foreign side is valued as debt in the
 * card's billing frame (pay-by − 1) like a statement's — the facturaciones row then shows it at its own rate. When
 * only the announced close has passed, the estimate stands.
 */
function provisionalFacturado(
  accountId: number,
  frame: string,
  billingMonth: string,
  cuotaAPagar: number,
  rates: DebtFrameRates | undefined
): ProvisionalFacturado {
  const close = closeDateForBillingMonth(accountId, billingMonth);
  const pay_by_iso = derivedPayByIso(close.close_iso, ccDerivedPayByRuleForAccount(accountId));
  const estimate_total = openMonthFacturadoTotal(accountId, billingMonth, cuotaAPagar, rates);
  const base = {
    close_iso: close.close_iso,
    close_ddmmyyyy: close.close_ddmmyyyy,
    close_source: close.source,
    pay_by_iso,
    estimate_total,
  };
  const feed = feedBillingCloseForMonth(accountId, billingMonth);
  if (!feed) {
    const foreign = openCycleForeignFacturado(accountId, frame, billingMonth, rates);
    let foreignInFrame = 0;
    for (const v of foreign.values()) foreignInFrame = roundToCurrency(foreignInFrame + v.frame, frame);
    return {
      ...base,
      source: "estimate",
      facturado: roundToCurrency(estimate_total - foreignInFrame, frame),
      foreign,
      total: estimate_total,
    };
  }
  // The bank's figure per currency it stated one in; a currency the card bills in that the feed
  // did not state reads «unknown» (null), never 0.
  let facturado = 0;
  let total = 0;
  const foreign = new Map<string, { amount: number | null; frame: number | null }>(
    cardForeignCurrencies(accountId, frame).map((c): [string, { amount: number | null; frame: number | null }] => [c, { amount: null, frame: null }])
  );
  for (const [currency, amount] of Object.entries(feed.saldo_inicial)) {
    if (currency === frame) {
      facturado = roundToCurrency(amount, frame);
      total += facturado;
      continue;
    }
    const value = debtFrameAmount(
      amount,
      currency,
      frame,
      pay_by_iso ? payByFxDateIso(pay_by_iso) : null,
      rates,
      `Account ${accountId} ${billingMonth}: the feed-observed close's ${currency.toUpperCase()} SALDO INICIAL (pay-by ${pay_by_iso})`
    );
    foreign.set(currency, { amount, frame: value });
    total = roundToCurrency(total + value, frame);
  }
  return { ...base, source: "feed", facturado, foreign, total };
}

/**
 * Balance total for a billing month (Detalle por mes / historial / month-end valuation
 * anchors): facturado (which carries the cuotas billed at that close) + the plan remainder.
 *
 * The cupo term here is the plan remainder — cuotas with due month strictly AFTER the billing
 * month (`installmentRemainingClpByCalendarMonth`), for every month but the open one (see
 * `cupoEnCuotasForBillingMonth`) — so the just-billed cuota appears exactly once, inside
 * facturado. The pre-2026-08 form additionally subtracted
 * `cuota_a_pagar_next_mes`, a netting that assumes a cupo figure which still CONTAINS the
 * billed cuota (the bank's live «cupo utilizado en cuotas», which only frees it when the
 * payment posts); with the post-close remainder actually fed here it removed the billed
 * cuota twice, sinking every closed month-end anchor one cuota below true owed. Provably
 * wrong at the floor: after the 2025-01 facturación was paid in full (2025-01-31) the ·0781
 * anchor read $2.xxx.xxx — below the $3.xxx.xxx still owed in unbilled cuotas alone.
 */
export function billingDetailBalance(
  facturado: number | null,
  cupoEnCuotas: number,
  /** The card's billing frame: the sum is rounded to its coin (a dollar balance to the cent). */
  frame: string
): number {
  return roundToCurrency((facturado ?? 0) + cupoEnCuotas, frame);
}

function cuotaAPagarNextMes(
  billingMonth: string,
  ledgerMonths: readonly CcInstallmentMonthRow[]
): number {
  // Plan months are statement/facturación months: the cuotas billed at this month's close
  // (payable ~10th of the next month) live at the billing month itself. The old +1 /
  // pay-by-month lookup read the NEXT cycle's cuotas — nearly equal for constant-cuota
  // plans, wrong at every plan start/end.
  const row = ledgerMonths.find((m) => m.month === billingMonth);
  return row && row.total > 0 ? row.total : 0;
}

export function buildBillingDetailByMonth(
  accountId: number,
  ledgerMonths: CcInstallmentMonthRow[] = [],
  rates?: DebtFrameRates
): CcBillingDetailStatementRow[] {
  // Memoize the account-level one-shot scans for this synchronous build (read-only).
  return withCcOneShotScanCache(() => buildBillingDetailByMonthInner(accountId, ledgerMonths, rates));
}

/**
 * The uniform stand-in rates of the split passes, in frame units per foreign unit: multiples of
 * 100 (10^SPLIT_RATE_EXACT_DIGITS), so an amount of a foreign currency with d minor digits converts
 * to an exact multiple of 10^(2 − d) frame units — a whole frame coin, no rounding, exactly while d
 * is at most the frame's minor digits + 2 (a cent-counted currency in a peso frame; up to four
 * digits in a cent-counted frame). {@link splitStatementFrameByCurrency} throws on a currency with
 * more.
 */
export const SPLIT_RATES = [900, 1000, 1100] as const;
/** Every {@link SPLIT_RATES} rate is a multiple of 10 to this power. */
const SPLIT_RATE_EXACT_DIGITS = 2;

/** One foreign currency's pass of the split: the balances by month with it at 900 and at 1100. */
export type StatementFrameSplitLeg = {
  currency: string;
  lo: ReadonlyMap<string, number>;
  hi: ReadonlyMap<string, number>;
};

/**
 * The pure core of {@link ccStatementOwedByCurrencyByMonth}: each month's balance in the frame
 * (`mid`, every foreign currency at 1000) split into one part per foreign currency — the slope of
 * its leg (`lo` at 900, `hi` at 1100), to that currency's coin — and the frame currency as the
 * residual, to the frame's coin. The balance must be affine in each rate: compared in the frame's
 * smallest coin, `hi − mid` must equal `mid − lo`, else this throws (naming `what`). The frame
 * comes first in each month's map.
 */
export function splitStatementFrameByCurrency(
  frame: string,
  mid: ReadonlyMap<string, number>,
  legs: readonly StatementFrameSplitLeg[],
  what: string
): Map<string, CcOwedNative> {
  const frameScale = 10 ** currencyMinorDigits(frame);
  for (const leg of legs) {
    const digits = currencyMinorDigits(leg.currency);
    if (digits > currencyMinorDigits(frame) + SPLIT_RATE_EXACT_DIGITS) {
      throw new Error(
        `${what}: ${leg.currency.toUpperCase()} is counted in ${digits} minor digits — at the split's stand-in rates ` +
          `(${SPLIT_RATES.join(" / ")}) its amounts do not convert exactly into ${frame.toUpperCase()} ` +
          `(${currencyMinorDigits(frame)} minor digits), so the statement frame cannot be split by currency`
      );
    }
  }
  const coins = (v: number): number => Math.round(v * frameScale);
  const out = new Map<string, CcOwedNative>();
  for (const [month, bMid] of mid) {
    const owed: CcOwedNative = { [frame]: 0 };
    let residual = bMid;
    for (const leg of legs) {
      const bLo = leg.lo.get(month);
      const bHi = leg.hi.get(month);
      if (bLo == null || bHi == null) {
        throw new Error(`${what} ${month}: the statement frame has the month at one rate and not another`);
      }
      if (coins(bHi) - coins(bMid) !== coins(bMid) - coins(bLo)) {
        throw new Error(
          `${what} ${month}: the statement-frame balance is not affine in the ${leg.currency.toUpperCase()} rate ` +
            `(${bLo} / ${bMid} / ${bHi} at ${SPLIT_RATES.join(" / ")}) — cannot split it by currency`
        );
      }
      const scale = 10 ** currencyMinorDigits(leg.currency);
      const amount =
        Math.round(((coins(bHi) - coins(bLo)) / frameScale / (SPLIT_RATES[2] - SPLIT_RATES[0])) * scale) / scale;
      owed[leg.currency] = amount;
      residual -= amount * SPLIT_RATES[1];
    }
    owed[frame] = roundToCurrency(residual, frame);
    out.set(month, owed);
  }
  return out;
}

/**
 * Each month's statement-frame balance (`balance_statement`, the month-end anchor) split into the
 * card's billing frame currency (`cardBillingCurrency`) and each foreign currency it is made of
 * (`cardForeignCurrencies`). The balance is built from frame amounts and from foreign amounts
 * converted at debt-frame rates, so it is affine in each currency's uniform rate r_c:
 * b = frame part + Σ amount_c · r_c. A base build with every foreign currency at 1000, and per
 * currency two builds with that one at 900 and 1100, give every part
 * ({@link splitStatementFrameByCurrency}); when a currency's three are not on one line (a clamp or
 * a branch that mixes the currencies) the split is not defined and this throws.
 */
export function ccStatementOwedByCurrencyByMonth(
  accountId: number,
  ledgerMonths: CcInstallmentMonthRow[]
): Map<string, CcOwedNative> {
  const frame = cardBillingCurrency(accountId);
  const currencies = cardForeignCurrencies(accountId, frame);
  const build = (rates: Map<string, number>) =>
    new Map(
      buildBillingDetailByMonth(accountId, ledgerMonths, debtFrameRates(rates)).map((row) => [row.billing_month, row.balance_statement])
    );
  const base = (over?: [string, number]) => {
    const rates = new Map(currencies.map((c) => [c, SPLIT_RATES[1] as number]));
    if (over) rates.set(over[0], over[1]);
    return rates;
  };
  const mid = build(base());
  const legs = currencies.map((c) => ({
    currency: c,
    lo: build(base([c, SPLIT_RATES[0]])),
    hi: build(base([c, SPLIT_RATES[2]])),
  }));
  return splitStatementFrameByCurrency(frame, mid, legs, `Account ${accountId}`);
}

function buildBillingDetailByMonthInner(
  accountId: number,
  ledgerMonths: CcInstallmentMonthRow[],
  rates: DebtFrameRates | undefined
): CcBillingDetailStatementRow[] {
  const balances = listCcBillingMonthBalances(accountId).filter(
    (r) => r.as_of_kind !== "month_end"
  );
  const frame = cardBillingCurrency(accountId);
  const slots = statementSlotsByBillingMonth(accountId);
  const pdfClosed = pdfClosedBillingMonthsForAccount(accountId);
  const cupoFrame = ccCupoFrame(accountId, ledgerMonths);
  const { inactive, provisionalMonths } = cupoFrame;
  const months = new Set<string>();
  for (const r of balances) {
    months.add(r.billing_month);
  }
  for (const bm of slots.keys()) {
    months.add(bm);
  }
  for (const bm of provisionalMonths) {
    months.add(bm);
  }
  // The open facturación is a row from the day the bank closes the previous one: its snapshot row
  // is written on the next card write (`recomputeCcBillingMonthBalances`) and its bucket when a
  // line lands, so the morning after a close neither exists yet — the month then read as a plan
  // projection, and «Balance total» fell back to the provisional month's statement frame.
  const openBillingMonth = inactive ? null : cupoFrame.openBillingMonth;
  if (openBillingMonth) {
    months.add(openBillingMonth);
  }

  const lastStatementBillingMonth =
    inactive && slots.size > 0
      ? [...slots.keys()].sort((a, b) => a.localeCompare(b)).at(-1) ?? null
      : null;

  const openBmRoll = cupoFrame.openBillingMonth;
  const out: CcBillingDetailStatementRow[] = [];
  for (const billingMonth of months) {
    const slot = slots.get(billingMonth);
    const primary = slot ? primaryStatementOfSlot(accountId, slot) : null;
    if (inactive) {
      if (!primary) continue;
      if (
        lastStatementBillingMonth &&
        billingMonth.localeCompare(lastStatementBillingMonth) > 0
      ) {
        continue;
      }
    }
    const snap = pickSnapshotRow(balances, billingMonth);
    const isOpenMonth = billingMonth === openBillingMonth;
    if (!snap && !primary && !provisionalMonths.has(billingMonth) && !isOpenMonth) continue;

    const fromStatement = slot ? facturadoTotalForStatementSlot(accountId, frame, slot, rates) : null;
    const fromBalance =
      snap?.as_of_kind === "statement" &&
      snap.facturado_frame != null &&
      snap.facturado_frame > 0
        ? snap.facturado_frame
        : null;
    let totalFacturado = fromStatement ?? fromBalance;

    const hasPdfClose = pdfClosed.has(billingMonth);
    const cuotaNext = cuotaAPagarNextMes(billingMonth, ledgerMonths);
    const provisional =
      !hasPdfClose && provisionalMonths.has(billingMonth)
        ? provisionalFacturado(accountId, frame, billingMonth, cuotaNext, rates)
        : null;
    if (provisional) {
      // Closed at the bank: the billed total (the feed's, else the estimate) at the real close.
      totalFacturado = provisional.total;
    } else if (!hasPdfClose && !inactive) {
      // Open month: facturado is what is billed this cycle (matches Facturaciones), not the
      // prior balance rolled forward.
      totalFacturado = openMonthFacturadoTotal(accountId, billingMonth, cuotaNext, rates);
    }

    // The open month is `manual` with or without its bucket or snapshot row; without either it is
    // as of today, the day the snapshot writer would stamp it.
    const kind: "statement" | "manual" = provisional
      ? "statement"
      : !hasPdfClose && (primary != null || isOpenMonth)
        ? "manual"
        : primary != null
          ? "statement"
          : snap?.as_of_kind === "manual"
            ? "manual"
            : "statement";
    const asOfDate =
      provisional?.close_iso ??
      primary?.statement_date_iso ??
      snap?.as_of_date ??
      (isOpenMonth ? chileCalendarTodayYmd() : `${billingMonth}-01`);

    const cupo = cupoFrame.cupoEnCuotas(billingMonth);
    const balanceTotal = billingDetailBalance(totalFacturado, cupo, frame);
    out.push({
      billing_month: billingMonth,
      as_of_date: asOfDate,
      as_of_kind: kind,
      total_facturado_actual: totalFacturado,
      total_facturado: totalFacturado,
      cupo_statement: cupo,
      cuota_a_pagar_next_mes: cuotaNext,
      balance_statement: balanceTotal,
      ...(provisional ? { provisional: true } : {}),
    });
  }

  // Roll the most-recently-closed month's balance into the open month.
  // Balance = the closed month's balance + (charges this cycle + cuota plans bought after its calendar
  // month-end − payments this cycle) — the same events the daily owed walk adds.
  // This means: before any PAGO row is imported, open month mirrors the closed balance.
  if (openBmRoll && !inactive) {
    const openIdx = out.findIndex((r) => r.billing_month === openBmRoll);
    if (openIdx >= 0) {
      const priorClosed = out
        .filter((r) => r.billing_month < openBmRoll && r.as_of_kind === "statement")
        .sort((a, b) => b.billing_month.localeCompare(a.billing_month))[0];
      if (priorClosed) {
        const netCharges =
          incrementalChargesForBillingMonth(accountId, openBmRoll, rates) +
          installmentPurchasesAfter(accountId, ccLedgerMonthEndIso(priorClosed.billing_month)) -
          paymentAbonosForBillingMonth(accountId, openBmRoll, rates);
        out[openIdx]!.balance_statement = roundToCurrency(priorClosed.balance_statement + netCharges, frame);
      }
    }
  }

  const withProjected = appendProjectedBillingDetailRows(
    accountId,
    ledgerMonths,
    slots,
    out
  );

  // Live end-of-month balance: closed statement months carry their statement-close anchor plus any
  // activity dated after the close but on/before the calendar month-end (charges +, payments −),
  // billed on a later statement. Runs after the open-month rollforward so its base stays the anchor
  // (no double-counting). The open month is already live via its rollforward; projected rows have
  // no lines so the adjustment is 0.
  const statementRows = withProjected.filter(
    (row) => row.as_of_kind === "statement" && /^\d{4}-\d{2}-\d{2}$/.test(row.as_of_date)
  );
  const adjustments = unbilledAtMonthEndAdjustments(
    accountId,
    facturacionMonthByStatementDate(accountId),
    statementRows.map((row) => ({
      billingMonth: row.billing_month,
      monthEndIso: ccLedgerMonthEndIso(row.billing_month),
    })),
    rates
  );
  statementRows.forEach((row, i) => {
    const adj = adjustments[i]!;
    if (adj !== 0) row.balance_statement = roundToCurrency(row.balance_statement + adj, frame);
  });

  withProjected.sort((a, b) => b.billing_month.localeCompare(a.billing_month));
  return withProjected;
}

/**
 * Future billing months: plan cupo + cuota schedule. Months after the open facturación have
 * no facturado (null — nothing billed yet) and saldo = cuotas still OWED at that month-end
 * (pay frame): billing at the close (~20th) is a reclassification, the money leaves on the
 * pay-by (~10th of the next month), so month-end owed = the remainder after the PREVIOUS
 * month's close. The series steps down one facturación per month and lands on a trailing
 * zero month once the final cuota's pay-by has passed.
 */
function appendProjectedBillingDetailRows(
  accountId: number,
  ledgerMonths: CcInstallmentMonthRow[],
  slots: Map<string, CcStatementSlotByCurrency>,
  existing: CcBillingDetailStatementRow[]
): CcBillingDetailStatementRow[] {
  if (planCount(accountId) === 0 || existing.length === 0) {
    return existing;
  }

  const existingMonths = new Set(existing.map((r) => r.billing_month));
  const lastDetalleYm = [...existingMonths].sort((a, b) => b.localeCompare(a))[0]!;
  const payByMonth = creditCardInstallmentPaymentsByBillingMonth(accountId);
  const remainingByMonth = installmentRemainingClpByCalendarMonth(accountId);

  /** Cuotas still owed at month-end `ym`: the plan remainder after (ym − 1)'s close. */
  const owedAtMonthEnd = (ym: string): number =>
    remainingByMonth.get(addCalendarMonths(ym, -1)) ?? 0;
  // A month is worth projecting while a cuota bills at its close, something is still owed at
  // its month-end, or the previous month-end owed something (the trailing month landing at 0).
  const monthHasProjectedData = (ym: string): boolean =>
    (payByMonth.get(ym) ?? 0) > 0 ||
    owedAtMonthEnd(ym) > 0 ||
    owedAtMonthEnd(addCalendarMonths(ym, -1)) > 0;

  const candidateMonths = new Set<string>();
  for (const ym of [...payByMonth.keys(), ...remainingByMonth.keys()]) {
    candidateMonths.add(ym);
    candidateMonths.add(addCalendarMonths(ym, 1));
  }
  let maxProjectedYm: string | null = null;
  for (const ym of candidateMonths) {
    if (ymCompare(ym, lastDetalleYm) <= 0) continue;
    if (!monthHasProjectedData(ym)) continue;
    if (maxProjectedYm == null || ymCompare(ym, maxProjectedYm) > 0) {
      maxProjectedYm = ym;
    }
  }
  if (maxProjectedYm == null) return existing;

  // A cuota purchase whose count is not known yet has no schedule: it stays installment debt, flat,
  // until its plan replaces it — the daily walk carries it the same way, so the charts agree.
  let pendingCuotaPurchases = 0;
  for (const v of cuotaPurchaseLinesByBucketMonth(accountId).values()) pendingCuotaPurchases += v;

  const projected: CcBillingDetailStatementRow[] = [];
  for (const ym of [...candidateMonths].sort(ymCompare)) {
    if (ymCompare(ym, lastDetalleYm) <= 0) continue;
    if (ymCompare(ym, maxProjectedYm) > 0) continue;
    if (existingMonths.has(ym)) continue;
    if (!monthHasProjectedData(ym)) continue;

    const cupo = owedAtMonthEnd(ym) + pendingCuotaPurchases;
    const cuotaNext = cuotaAPagarNextMes(ym, ledgerMonths);
    projected.push({
      billing_month: ym,
      as_of_date: `${ym}-01`,
      as_of_kind: "manual",
      total_facturado_actual: null,
      total_facturado: null,
      cupo_statement: cupo,
      cuota_a_pagar_next_mes: cuotaNext,
      balance_statement: billingDetailBalance(null, cupo, cardBillingCurrency(accountId)),
      projected: true,
    });
  }

  return projected.length > 0 ? [...existing, ...projected] : existing;
}

/**
 * Re-values each facturación's foreign sides at the rate they show — the rate actually paid,
 * today's while unpaid (`ccFacturacionForeignRate.ts`) — instead of the debt frame the builder uses
 * (pay-by − 1, which the detalle, the owed walk and the month-end anchors keep). `facturado` (the
 * billing frame's side) is untouched, so the total is the frame side plus the re-valued foreign sides.
 */
function applyFacturacionForeignRates(accountId: number, rows: CcFacturacionRow[]): void {
  const frame = cardBillingCurrency(accountId);
  for (const currency of cardForeignCurrencies(accountId, frame)) {
    if (!accountHasStatementsIn(accountId, currency)) continue;
    const rates = facturacionForeignRatesForAccount(accountId, currency, rows);
    for (const row of rows) {
      const rate = rates.get(row.billing_month);
      if (!rate) throw new Error(`Account ${accountId}: no ${currency.toUpperCase()} rate for facturación ${row.billing_month}`);
      const entry = facturadoForeignIn(row, currency)!;
      entry.rate = rate.frame_per_unit;
      entry.rate_source = rate.source;
      if (entry.amount == null) continue;
      entry.billing_amount = roundToCurrency(entry.amount * rate.frame_per_unit, frame);
      const total = sumInCurrency([row.facturado ?? 0, ...row.facturado_foreign.map((f) => f.billing_amount ?? 0)], frame);
      row.facturado_total = row.facturado_total == null && total <= 0 ? null : total;
    }
  }
}

/** Explicit PDF pay_by when present; else derived from the close by the issuer's rule (see ccInstallmentPayBy). */
function resolveFacturacionPayBy(
  accountId: number,
  slot: CcStatementSlotByCurrency,
  primary: CcStatementRow
): { pay_by: string | null; pay_by_iso: string | null; pay_by_source: CcFacturacionRow["pay_by_source"] } {
  for (const st of [primary, ...slot.values()]) {
    if (!st) continue;
    const explicit = String(st.pay_by ?? "").trim();
    if (explicit) {
      return {
        pay_by: explicit,
        pay_by_iso: parseDdMmYyToIso(explicit),
        pay_by_source: "statement",
      };
    }
  }
  const payByIso = resolveInstallmentPayByIso(
    {
      statement_date: primary.statement_date_iso ?? primary.statement_date,
      period_to: primary.period_to ?? undefined,
    },
    () => ccDerivedPayByRuleForAccount(accountId)
  );
  if (!payByIso) return { pay_by: null, pay_by_iso: null, pay_by_source: null };
  return { pay_by: ddMmYyyyFromIso(payByIso), pay_by_iso: payByIso, pay_by_source: "derived" };
}

export function buildFacturaciones(
  accountId: number,
  ledgerMonths: CcInstallmentMonthRow[]
): CcFacturacionRow[] {
  return withFacturacionForeignRates(accountId, buildFacturacionesWithoutForeignRates(accountId, ledgerMonths));
}

/**
 * The facturaciones without the rates their foreign charges show at (each `facturado_foreign`
 * entry's `rate_clp` / `rate_source` null, its `clp` and `facturado_total` in the debt frame):
 * everything but the part an unpaid facturación reads from today's live rate. The billing-detail
 * cache keeps it apart (`ccBillingDetailCache.ts`), so a tick that moves a rate re-applies only the rates.
 */
export function buildFacturacionesWithoutForeignRates(
  accountId: number,
  ledgerMonths: CcInstallmentMonthRow[]
): CcFacturacionRow[] {
  return withCcOneShotScanCache(() => buildFacturacionesInner(accountId, ledgerMonths));
}

/** Copies of `rows` with the rates their foreign charges show at applied (`applyFacturacionForeignRates`). */
export function withFacturacionForeignRates(accountId: number, rows: readonly CcFacturacionRow[]): CcFacturacionRow[] {
  const out = rows.map((r) => ({ ...r, facturado_foreign: r.facturado_foreign.map((f) => ({ ...f })) }));
  applyFacturacionForeignRates(accountId, out);
  return out;
}

/**
 * Each facturación's pay-by (ISO), as the facturaciones table shows it: a statement-closed month's
 * printed PAGAR HASTA (else derived from its close), an open or provisionally closed month's 10th
 * after its best published close. A month the table has no row for yet (the open month before any
 * bucket or statement has landed in it, while a stale bucket's leftovers already belong to it, see
 * `facturacionMonthByStatementDate`) resolves the way its open row would. Throws when a facturación
 * has no resolvable pay-by, so nothing dated by it drops out silently.
 */
export function facturacionPayByIsoResolver(
  accountId: number,
  facturaciones: readonly Pick<CcFacturacionRow, "billing_month" | "pay_by_iso">[]
): (billingMonth: string) => string {
  const byMonth = new Map<string, string | null>(
    facturaciones.map((f) => [f.billing_month, f.pay_by_iso])
  );
  return (billingMonth) => {
    if (!byMonth.has(billingMonth)) {
      const close = closeDateForBillingMonth(accountId, billingMonth);
      byMonth.set(billingMonth, derivedPayByIso(close.close_iso, ccDerivedPayByRuleForAccount(accountId)));
    }
    const iso = byMonth.get(billingMonth);
    if (!iso) {
      throw new Error(`Account ${accountId}: facturación ${billingMonth} has no resolvable pay-by date`);
    }
    return iso;
  };
}

/**
 * The rate a facturación's lines in `currency` show at: its row's entry `rate_clp`, so its expense
 * lines add up to the row. A month the table has no row for yet (the open month before any bucket
 * lands in it, while a stale bucket's leftovers already belong to it) gets the rate its open row
 * would carry. Throws on a card that never billed in the currency (it has no rate).
 */
export function facturacionForeignRateResolver(
  accountId: number,
  currency: string,
  facturaciones: readonly CcFacturacionRow[]
): (billingMonth: string) => number {
  const resolve = facturacionForeignRateWithSourceResolver(accountId, currency, facturaciones);
  return (billingMonth) => resolve(billingMonth).frame_per_unit;
}

/** {@link facturacionForeignRateResolver} with the rate's source (paid, live, pay_by), for a line's converted amount. */
export function facturacionForeignRateWithSourceResolver(
  accountId: number,
  currency: string,
  facturaciones: readonly CcFacturacionRow[]
): (billingMonth: string) => { frame_per_unit: number; source: FacturacionForeignRateSource } {
  const byMonth = new Map<string, { frame_per_unit: number | null; source: FacturacionForeignRateSource | null }>(
    facturaciones.map((f) => {
      const e = facturadoForeignIn(f, currency);
      return [f.billing_month, { frame_per_unit: e?.rate ?? null, source: e?.rate_source ?? null }];
    })
  );
  return (billingMonth) => {
    if (!byMonth.has(billingMonth)) {
      const close = closeDateForBillingMonth(accountId, billingMonth).close_iso;
      const rates = facturacionForeignRatesForAccount(accountId, currency, [
        ...facturaciones,
        {
          billing_month: billingMonth,
          close_date_iso: close,
          pay_by_iso: derivedPayByIso(close, ccDerivedPayByRuleForAccount(accountId)),
        },
      ]);
      const r = rates.get(billingMonth)!;
      byMonth.set(billingMonth, { frame_per_unit: r.frame_per_unit, source: r.source });
    }
    const rate = byMonth.get(billingMonth)!;
    if (rate.frame_per_unit == null || rate.source == null) {
      throw new Error(
        `Account ${accountId}: facturación ${billingMonth} has no ${currency.toUpperCase()} rate for its ${currency.toUpperCase()} lines`
      );
    }
    return { frame_per_unit: rate.frame_per_unit, source: rate.source };
  };
}

function buildFacturacionesInner(
  accountId: number,
  ledgerMonths: CcInstallmentMonthRow[]
): CcFacturacionRow[] {
  const frame = cardBillingCurrency(accountId);
  const byMonth = statementSlotsByBillingMonth(accountId);
  const pdfClosed = pdfClosedBillingMonthsForAccount(accountId);
  // The detalle's cupo frame: a card that stopped billing has no statement pending, so a close it no
  // longer bills is not a provisional facturación (without that gate the retired ·0161 read
  // December 2025 as «provisoria» for good — its November statement announced that close), and
  // each facturación's «deuda en cuotas» is the frame's post-close rule.
  const cupoFrame = ccCupoFrame(accountId, ledgerMonths);
  const { provisionalMonths } = cupoFrame;
  const hasPlanLedger = planCount(accountId) > 0;
  const deudaEnCuotas = (billingMonth: string): number | null =>
    hasPlanLedger ? cupoFrame.cupoAfterClose(billingMonth) : null;

  const out: CcFacturacionRow[] = [];
  for (const [billingMonth, slot] of byMonth) {
    const primary = primaryStatementOfSlot(accountId, slot);
    if (!primary) continue;

    const { pay_by, pay_by_iso: payByIso, pay_by_source } = resolveFacturacionPayBy(accountId, slot, primary);
    const billed = slotFacturado(accountId, frame, slot, payByIso, REAL_DEBT_FRAME_RATES);
    const facturado = billed.frame;
    const billedForeign = billed.foreign;
    const cuotaAPagarNext = cuotaAPagarNextMes(billingMonth, ledgerMonths);
    const cuotaAPagar = cuotaAPagarNext > 0 ? cuotaAPagarNext : null;
    const facturadoTotal = facturadoTotalForStatementSlot(accountId, frame, slot, REAL_DEBT_FRAME_RATES);
    const hasPdfClose = pdfClosed.has(billingMonth);
    if (!hasPdfClose && provisionalMonths.has(billingMonth)) {
      out.push(
        provisionalFacturacionRow(accountId, frame, billingMonth, cuotaAPagarNext, deudaEnCuotas(billingMonth))
      );
      continue;
    }
    if (!hasPdfClose) {
      // The open month's bucket: the row reads the month, not the bucket (see `openFacturacionRow`).
      // A bucket after the open month is the next cycle (a Santander close-day purchase).
      const nextCycle = cupoFrame.openBillingMonth != null && ymCompare(billingMonth, cupoFrame.openBillingMonth) > 0;
      out.push(
        openFacturacionRow(accountId, frame, billingMonth, cuotaAPagarNext, deudaEnCuotas(billingMonth), billedForeign, nextCycle)
      );
      continue;
    }

    out.push({
      billing_month: billingMonth,
      close_date: primary.statement_date,
      close_date_iso: primary.statement_date_iso,
      pay_by,
      pay_by_iso: payByIso,
      pay_by_source,
      facturado,
      facturado_foreign: facturadoForeignEntries(accountId, frame, billedForeign),
      facturado_total: facturadoTotal,
      cuota_a_pagar: cuotaAPagar,
      deuda_en_cuotas: deudaEnCuotas(billingMonth),
      is_open_month: false,
      is_provisional_close: false,
      is_next_cycle: false,
      close_date_source: "statement",
      provisional_estimate_total: null,
    });
  }
  // A provisional month with no bucket lines still closed at the bank.
  for (const billingMonth of provisionalMonths) {
    if (byMonth.has(billingMonth)) continue;
    out.push(
      provisionalFacturacionRow(
        accountId,
        frame,
        billingMonth,
        cuotaAPagarNextMes(billingMonth, ledgerMonths),
        deudaEnCuotas(billingMonth)
      )
    );
  }
  // The open facturación exists from the day the bank closes the previous one, lines or not: the
  // bucket is created only when a line lands in it (`repairMisplacedOpenWebPasteBuckets`), so until
  // then the month has no slot — and the summary card read no «facturación abierta» the morning
  // after a close. The card's billed cuotas are its facturado for now.
  const openBm = cupoFrame.openBillingMonth;
  if (openBm && !cupoFrame.inactive && !byMonth.has(openBm) && !pdfClosed.has(openBm)) {
    out.push(
      openFacturacionRow(accountId, frame, openBm, cuotaAPagarNextMes(openBm, ledgerMonths), deudaEnCuotas(openBm), new Map())
    );
  }

  out.sort((a, b) => b.billing_month.localeCompare(a.billing_month));
  return out;
}

/**
 * The open month's facturación row, with or without a bucket. Its figures are the MONTH's, never
 * a slot's: «facturado» is what is billed in THIS cycle — únicos billed so far plus the cuota a
 * pagar (`openMonthFacturadoTotal`, the detalle's helper, so both views report the same
 * facturado), the dollar charges billed so far split out as the US$ bar — and both sums read every
 * statement date filed under the month (`statementDatesForFacturacion`: the bucket, a stale bucket's
 * leftovers), so a month with no bucket yet reads 0 únicos. An open month's bucket is keyed by the
 * config close (an identity, see `statementCloseDdMmYyyyForBillingMonth`); what the row shows is
 * the best published close — the previous statement's announced next period — and the pay-by
 * derived from that. `slotForeign` is the bucket's own header derivation per foreign currency, kept when the
 * open cycle has no line in that currency (the slot path's rule); empty without a bucket. A
 * foreign side of the open cycle is never «—»: a cycle that has billed nothing in a currency so
 * far has billed 0 of it (a null amount means a closed month with no statement in it), so both
 * of its fields read 0 until a line lands.
 */
function openFacturacionRow(
  accountId: number,
  frame: string,
  billingMonth: string,
  cuotaAPagarNext: number,
  deudaEnCuotas: number | null,
  slotForeign: ReadonlyMap<string, { amount: number; frame: number }>,
  nextCycle = false
): CcFacturacionRow {
  const cuotaAPagar = cuotaAPagarNext > 0 ? cuotaAPagarNext : null;
  const facturadoTotal = openMonthFacturadoTotal(accountId, billingMonth, cuotaAPagar ?? 0, REAL_DEBT_FRAME_RATES);
  // What the open cycle bills per foreign currency: its lines in that currency (manually-entered
  // purchases too), split out of the total so each shows as its own stacked bar instead of being
  // lumped into the frame's facturado; a currency no line has landed in yet bills 0 (or the bucket's own
  // header derivation in that currency — the slot path's rule).
  const lines = openCycleForeignFacturado(accountId, frame, billingMonth, REAL_DEBT_FRAME_RATES);
  // Every currency counts in the split, the card's or not (a foreign bucket's own header too).
  const billed = new Map(
    [...new Set([...slotForeign.keys(), ...cardForeignCurrencies(accountId, frame), ...lines.keys()])].map(
      (c): [string, { amount: number; frame: number }] => [c, lines.get(c) ?? slotForeign.get(c) ?? { amount: 0, frame: 0 }]
    )
  );
  let foreignInFrame = 0;
  for (const v of billed.values()) foreignInFrame = roundToCurrency(foreignInFrame + v.frame, frame);
  const close = closeDateForBillingMonth(accountId, billingMonth);
  const payByIso = derivedPayByIso(close.close_iso, ccDerivedPayByRuleForAccount(accountId));
  return {
    billing_month: billingMonth,
    close_date: close.close_ddmmyyyy,
    close_date_iso: close.close_iso,
    pay_by: payByIso ? ddMmYyyyFromIso(payByIso) : null,
    pay_by_iso: payByIso,
    pay_by_source: payByIso ? "derived" : null,
    facturado: roundToCurrency(facturadoTotal - foreignInFrame, frame),
    facturado_foreign: facturadoForeignEntries(accountId, frame, billed),
    facturado_total: facturadoTotal,
    cuota_a_pagar: cuotaAPagar,
    deuda_en_cuotas: deudaEnCuotas,
    is_open_month: !nextCycle,
    is_provisional_close: false,
    is_next_cycle: nextCycle,
    close_date_source: close.source,
    provisional_estimate_total: null,
  };
}

function provisionalFacturacionRow(
  accountId: number,
  frame: string,
  billingMonth: string,
  cuotaAPagarNext: number,
  deudaEnCuotas: number | null
): CcFacturacionRow {
  const pv = provisionalFacturado(accountId, frame, billingMonth, cuotaAPagarNext, REAL_DEBT_FRAME_RATES);
  return {
    billing_month: billingMonth,
    close_date: pv.close_ddmmyyyy,
    close_date_iso: pv.close_iso,
    pay_by: pv.pay_by_iso ? ddMmYyyyFromIso(pv.pay_by_iso) : null,
    pay_by_iso: pv.pay_by_iso,
    pay_by_source: pv.pay_by_iso ? "derived" : null,
    facturado: pv.facturado,
    facturado_foreign: facturadoForeignEntries(accountId, frame, pv.foreign),
    facturado_total: pv.total,
    cuota_a_pagar: cuotaAPagarNext > 0 ? cuotaAPagarNext : null,
    deuda_en_cuotas: deudaEnCuotas,
    is_open_month: false,
    is_provisional_close: true,
    is_next_cycle: false,
    close_date_source: pv.close_source,
    provisional_estimate_total: pv.source === "feed" ? pv.estimate_total : null,
  };
}
