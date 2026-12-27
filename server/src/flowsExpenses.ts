import { requireStoredCardLineKind } from "./cards/lineKinds.js";
import { lineAmount, lineMoneyFromBuilderFields, withLineMoney } from "./lineMoney.js";
import { convertCurrency } from "./rates.js";
import { currencySmallestCoin, roundToCurrency, isHomeCurrency, sumStoredIn } from "./displayUnits.js";
import { cardBillingCurrency } from "./cards/cardCurrencies.js";
import { draftOwnAmount, draftOwnCurrency, nativePesosAtDay } from "./cards/planLineMoney.js";
import { apportionToCoin } from "./coinApportionment.js";
import { toWireExpenseLines } from "./wireExpenseLine.js";
import type {
  FlowCcExpenseLineRow as WireExpenseLine,
  LineRateSource,
  Money,
} from "nw-tracker-contracts/dto/flows";
import { cardLineFirstSeenByLineId } from "./flows/flowFirstSeen.js";
import { transferCounterpartiesByMovementSide } from "./bankTransferNotices.js";
import { expensePieceKeySuffix, parseExpenseKey } from "./expenseKeys.js";
import { withPaymentReceipts } from "./paymentProcessorReceipts.js";
import {
  buildAdditionalCardsSummary,
  type AdditionalCardsSummary,
} from "./additionalCardReimbursements.js";
import { monthKeyFromYmd } from "./calendarMonth.js";

import { isListingSourceKind } from "./ccStatementSourceKind.js";
import { facturacionMonthByStatementDate } from "./cards/facturacionByStatementDate.js";
import { billingDetailCacheForAccount } from "./ccBillingDetailCache.js";

import {



  categoryUniqueForExpenseLine,

  listCcExpenseCategories,

  loadCcExpenseCategoryMaps,

  isGenericTransferMerchantKey,
  normalizeCcExpenseMerchantKey,

  ADDITIONAL_CARD_CC_EXPENSE_SLUG,


  registerGenericUniquePurchaseMode,

  resolveCcExpenseCategory,

  resolveCcExpensePurchaseKey,

  SUBSCRIPTIONS_CC_EXPENSE_SLUG,

  installmentLedgerTotalForStatementLine,

  type CcExpenseCategoryRow,

} from "./ccExpenseCategories.js";
import {
  applyAdditionalCardNoCuentaForLine,
  isAdditionalCardExpenseLine,
  userDeclinedAutoCategoryForPurchase,
} from "./ccAdditionalCardExpenseMatch.js";

import { accountIdForLine, convertedLineIds, expenseEvidenceLines, feedCreatedPlanIds, planRows, supersededOneShotLineIds } from "./cards/purchases.js";
import { purchaseIdFromPlanGastosLineId } from "./ccInstallmentPlanGastosLines.js";
import { db } from "./db.js";

import {

  redundantInstallmentSummaryLineIds,

  type CcStatementLineForInstallmentTotals,

} from "./ccInstallmentLineDedupe.js";

import {
  cardLineFrameAmountWith,
  cardLineNativeAmount,
  type CcLineNativeInput,
} from "./ccLineFrameAmount.js";
import { facturacionPayByIsoResolver, facturacionStreamRateWithSourceResolver } from "./ccBillingViews.js";
import { streamPaymentLineFrameResolver, type CcStreamPaymentLine } from "./ccFacturacionStreamRate.js";
import { isSettlementCreditLine } from "./ccStreamStatementBilled.js";
import { expenseGastosAmountUsdAtDate } from "./flowMoneyAtDate.js";
import { loadCheckingExpenseRefunds } from "./checkingExpenseRefunds.js";
import { creditDescription } from "./outsideDeposits.js";



import { enrichFlowLinesWithOriginLabels } from "./ccExpenseOriginLabel.js";
import { withExpenseDisplayNames } from "./expenseDisplayNames.js";
import { withExpensePaymentNames } from "./expensePaymentNames.js";
import { withRecurringPaymentNames } from "./recurringLineNames.js";
import { generalRuleVendor, loadExpenseCategoryRules, specificRuleCategory, type CategoryRuleLink, type ExpenseCategoryRules } from "./expenseCategoryRules.js";
import { enrichFlowLinesWithPurchaseNotes } from "./ccExpensePurchaseNotes.js";
import {
  enrichFlowLinesWithBigGroups,
  listCcExpenseBigGroups,
  type CcExpenseBigGroupRow,
} from "./ccExpenseBigGroups.js";
import { dedupeFlowCcExpenseLines } from "./ccExpenseLineDedupe.js";
import {
  enrichLinesWithNotaDeCreditoPairing,
} from "./ccNotaDeCreditoPairing.js";
import { buildInstallmentPaymentGastosLines } from "./ccInstallmentPaymentGastosLines.js";
import { buildInstallmentPlanGastosLines } from "./ccInstallmentPlanGastosLines.js";
import { mergeInstallmentPurchaseTotalsIntoLines } from "./ccInstallmentPurchaseTotalLines.js";
import { applyCcFacturadoFinancingProjection } from "./ccFacturadoFinancingProjectionLines.js";
import {
  type CcExpenseLineRole,
  purchaseMonthFromLine,
} from "./ccExpensePeriodMonth.js";
import { parseDdMmYyToIso } from "nw-tracker-contracts";

import { cashWithdrawalExpenseLines } from "./cashWithdrawals.js";
import { buildCheckingGastosLinesForAccounts, foreignCheckingLineMoney } from "./flowsCheckingGastos.js";
import { listCheckingRoleAccountIds, loadDepositMatchCandidates, loadMovementBalanceCashCredits } from "./checkingCartolaLoaders.js";

import {
  enrichFlowLinesWithExpenseDepositLinks,
} from "./expenseDepositLinks.js";




import { listCreditCardMasterAccountIds } from "./creditCardTree.js";
import { loadManualExpenseGastosLineDrafts } from "./flowsManualExpenses.js";
import { loadPayslipExpenseLineDrafts } from "./payslipExpenseLines.js";
import { loadCcExpenseLineSplits } from "./ccExpenseLineSplits.js";
import { withExpenseLineFlowIds } from "./flows/flowIdentity.js";
import { withRefundLinks } from "./expenseRefundLinks.js";
import { dropPlanPrepaymentLines, markPlanPrepaymentCreditRefunds, refundPlanPrepaymentCredits } from "./ccPlanPrepaymentLines.js";
import { annulledPurchaseLineId, annulledPurchaseRowsForAccount } from "./ccAnnulledPurchasesRead.js";
import { resolvePurchaseKeyForGastosLine } from "./ccExpensePurchaseKey.js";
import { withExpenseLineShapes } from "./expenseLineShapes.js";
import { isGastosRefundLine } from "./gastosMesCounting.js";
import { isLinkableCardRefund, withCardRefundLinks } from "./cardRefundLinks.js";

export { listCreditCardMasterAccountIds };



export type {
  FlowCcExpenseLineSource,
  FlowCcExpenseLineRow,
  FlowCcExpenseLineRowDraft,
  FlowCcExpenseMonthRow,
  FlowCcExpenseChartPoint,
  FlowCcExpenseCategoryChartPoint,
} from "./expenseLineTypes.js";
import type {
  ExpenseLineBilled,
  ExpenseLineCardRefundLinked,
  ExpenseLineCosted,
  ExpenseLineCounterparted,
  ExpenseLineDepositLinked,
  ExpenseLineGrouped,
  ExpenseLineKeyed,
  ExpenseLineNamed,
  ExpenseLineNotaPaired,
  ExpenseLineOriginated,
  ExpenseLinePaymentNamed,
  ExpenseLinePieced,
  ExpenseLinePlanned,
  ExpenseLineProjected,
  ExpenseLineReceipted,
  ExpenseLineRecurring,
  ExpenseLineRefundLinked,
  ExpenseLineRuled,
  ExpenseLineScoped,
  ExpenseLineShaped,
  ExpenseLineWithFlow,
  ExpenseLineWithMoney,
  FlowCcExpenseLineRow,
  FlowCcExpenseLineRowDraft,
} from "./expenseLineTypes.js";


export type FlowsExpensesPayload = {

  /** The expenses scope's asset group slug (`credit_cards`: every card). */

  group_slug: string;

  account_ids: number[];

  categories: CcExpenseCategoryRow[];

  big_groups: CcExpenseBigGroupRow[];

  /** The lines as they go over the wire (`toWireExpenseLines`: money as `amount` + `converted` in the requested unit). */
  lines: WireExpenseLine[];

  /** Big groups some line carries, sorted: the Expenses page's default chart exclusion. */
  active_big_group_slugs: string[];

  /** Gastos by spending day: `GET /api/flows/expenses/spent` (`flowsExpensesSpent.ts`). */

  /**
   * `<account_id>|<billing_month>` → the facturación's PAGAR HASTA date (ISO). The Diario
   * gastos view places each cuota on the day its facturación is actually paid; billing
   * calendars live on the server, so the client never derives these.
   */
  cuota_pay_by_iso?: Record<string, string>;

  /** Additional-card charges (`no_cuenta`) vs the reimbursements paying them back. */
  additional_cards: AdditionalCardsSummary;

};



function isoFromDdMmYyyy(raw: string | null | undefined): string | null {

  const t = String(raw ?? "").trim();

  if (!t) return null;

  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;

  return parseDdMmYyToIso(t);

}



export function resolveExpenseMonth(
  purchaseOn: string | null,
  statementDateIso: string | null,
  billingMonth: string,
  opts?: { installment?: boolean }
): string {
  if (opts?.installment) return billingMonth;
  return (
    (purchaseOn ? monthKeyFromYmd(purchaseOn) : null) ??
    (statementDateIso ? monthKeyFromYmd(statementDateIso) : null) ??
    billingMonth
  );
}





/**
 * What a card statement line bills in its card's frame (`frame`), as the facturación counts it: a
 * line in the frame currency its own amount; a foreign one through `toFrame` (its facturación's
 * rate, {@link otherStreamAtFacturacionRate}, or what a foreign payment cost), rounded to the frame's
 * coin; with how the frame figure was reached. Null when the line bills nothing. Pure.
 */
export function cardLineBillingValue(
  row: CcLineNativeInput,
  frame: string,
  toFrame: (amount: number, currency: string) => { value: number; rate_source: LineRateSource }
): { billing: Money; rate_source: LineRateSource } | null {
  let rateSource: LineRateSource = "native";
  const value = cardLineFrameAmountWith(row, frame, (amount, currency) => {
    const r = toFrame(amount, currency);
    rateSource = r.rate_source;
    return roundToCurrency(r.value, frame);
  });
  if (value == null || value === 0) return null;
  return { billing: { value, currency: frame }, rate_source: rateSource };
}

/** A foreign amount at its facturación's rate (frame units per unit), unrounded, with the rate's source. */
export function otherStreamAtFacturacionRate(
  amount: number,
  rate: { frame_per_unit: number; source: LineRateSource }
): { value: number; rate_source: LineRateSource } {
  return { value: amount * rate.frame_per_unit, rate_source: rate.source };
}

/** `amount` of `currency` in `frame` at the stored mid of `day`, rounded to the frame's coin (throws on no rate). */
function frameAmountAtDay(amount: number, currency: string, frame: string, day: string, what: string): number {
  if (currency === frame) return roundToCurrency(amount, frame);
  const v = convertCurrency(amount, currency, frame, day, { side: "mid" });
  if (v == null || !Number.isFinite(v)) {
    throw new Error(`${what}: no ${currency.toUpperCase()}/${frame.toUpperCase()} rate on or before ${day}`);
  }
  return roundToCurrency(v, frame);
}

export function buildCcExpenseLines(
  accountIds: number[],
  opts?: { dedupeDisplay?: boolean }
): FlowCcExpenseLineRowDraft[] {
  return runToEnd(ccExpenseLinesInPhases(accountIds, opts));
}

/** Rows of the card lines' loop between two of its pauses (`ccExpenseLinesInPhases`). */
const CC_EXPENSE_LINE_ROWS_PER_PHASE = 100;

/**
 * {@link buildCcExpenseLines}, pausing (`yield`) between its phases and every
 * {@link CC_EXPENSE_LINE_ROWS_PER_PHASE} rows of its loop over the card lines: the cache warmer gives
 * the event loop back at a pause (`runExpenseLinePipelineInPieces`), the synchronous build runs on
 * through them (`runToEnd`), so both build the same lines in the same order.
 */
function* ccExpenseLinesInPhases(
  accountIds: number[],
  opts?: { dedupeDisplay?: boolean }
): Generator<void, FlowCcExpenseLineRowDraft[], void> {
  const dedupeDisplay = opts?.dedupeDisplay !== false;

  const { lineOverrides, merchantRules, uniquePurchases, uniquePurchaseModeKeys } =

    loadCcExpenseCategoryMaps(accountIds);



  const userClearedUniqueAtLoad = new Set(uniquePurchaseModeKeys);

  yield;
  const dbLines = expenseEvidenceLines(accountIds);
  yield;
  const firstSeenByLineId = cardLineFirstSeenByLineId();



  const supersededByInstallmentPurchases = new Set<number>();

  for (const accountId of accountIds) {

    // A line converted to cuotas stays: it is the row of its plan's purchase in «Total» mode.
    const converted = convertedLineIds(accountId);

    for (const id of supersededOneShotLineIds(accountId)) {

      if (!converted.has(id)) supersededByInstallmentPurchases.add(id);

    }

  }



  yield;
  const redundantSummaryIds = redundantInstallmentSummaryLineIds(

    dbLines.map((r) => {

      const fxDateIso = isoFromDdMmYyyy(r.statement_date);

      return {

        statement_line_id: r.statement_line_id,

        account_id: r.account_id,

        statement_date: r.statement_date,

        merchant: r.merchant,

        installment_flag: r.installment_flag,

        amount: r.amount,

        currency: r.currency,

        cuota_amount: r.cuota_amount,

        nro_cuota_current: r.nro_cuota_current,

        nro_cuota_total: r.nro_cuota_total,

        fx_date_iso: fxDateIso,

      } satisfies CcStatementLineForInstallmentTotals;

    })

  );



  yield;
  const lines: FlowCcExpenseLineRowDraft[] = [];

  const facturacionMonthsByAccount = new Map<number, Map<string, string>>();
  const facturacionMonthsFor = (accountId: number): Map<string, string> => {
    let months = facturacionMonthsByAccount.get(accountId);
    if (!months) facturacionMonthsByAccount.set(accountId, (months = facturacionMonthByStatementDate(accountId)));
    return months;
  };
  // A line in a foreign currency shows at the rate its facturación's debt in that currency was
  // paid (today's while unpaid) — the rate the facturación's row carries — so the facturación
  // modal's lines add up to its row.
  const streamRateResolvers = new Map<string, ReturnType<typeof facturacionStreamRateWithSourceResolver>>();
  const streamRateWithSourceFor = (accountId: number, currency: string, billingMonth: string) => {
    const k = `${accountId}|${currency}`;
    let resolve = streamRateResolvers.get(k);
    if (!resolve) {
      resolve = facturacionStreamRateWithSourceResolver(accountId, currency, billingDetailCacheForAccount(accountId).facturaciones);
      streamRateResolvers.set(k, resolve);
    }
    return resolve(billingMonth);
  };
  // A foreign payment pays the facturación before the statement that prints it, so it shows what
  // was actually paid for it in the card's frame instead (`streamPaymentLineFrameResolver`).
  const streamPaymentFrameResolvers = new Map<string, (line: CcStreamPaymentLine) => number>();
  const streamPaymentFrameFor = (accountId: number, currency: string, line: CcStreamPaymentLine): number => {
    const k = `${accountId}|${currency}`;
    let resolve = streamPaymentFrameResolvers.get(k);
    if (!resolve) {
      resolve = streamPaymentLineFrameResolver(
        accountId,
        currency,
        billingDetailCacheForAccount(accountId).facturaciones,
        (billingMonth) => streamRateWithSourceFor(accountId, currency, billingMonth).frame_per_unit
      );
      streamPaymentFrameResolvers.set(k, resolve);
    }
    return resolve(line);
  };



  let rowsSincePause = 0;
  for (const row of dbLines) {
    if (++rowsSincePause === CC_EXPENSE_LINE_ROWS_PER_PHASE) {
      rowsSincePause = 0;
      yield;
    }

    if (redundantSummaryIds.has(row.statement_line_id)) continue;

    if (supersededByInstallmentPurchases.has(row.statement_line_id)) continue;



    const statementDateIso = isoFromDdMmYyyy(row.statement_date);

    if (!statementDateIso) continue;



    const billingMonth = facturacionMonthsFor(row.account_id).get(row.statement_date);

    if (!billingMonth) continue;



    const purchaseOn =

      isoFromDdMmYyyy(row.transaction_date) ?? isoFromDdMmYyyy(row.posting_date);

    // The line in its card's billing frame as the facturación counts it: a frame line as stored, a
    // foreign one at its facturación's rate (`frame_per_unit`), a foreign payment at what was paid
    // for it. `frameRateSource` records how a foreign line reached the frame.
    const frame = cardBillingCurrency(row.account_id);
    const billed = cardLineBillingValue(row, frame, (foreign, currency) => {
      if (isSettlementCreditLine({ id: row.statement_line_id, kind: row.kind, amount: foreign })) {
        const value = streamPaymentFrameFor(row.account_id, currency, {
          statement_line_id: row.statement_line_id,
          date_iso: purchaseOn,
          amount: foreign,
        });
        return { value, rate_source: "paid" };
      }
      return otherStreamAtFacturacionRate(foreign, streamRateWithSourceFor(row.account_id, currency, billingMonth));
    });

    if (billed == null) continue;
    const frameAmount = billed.billing.value;
    const frameRateSource = billed.rate_source;

    const native = cardLineNativeAmount(row)!;
    const amountUsd = native.currency === "usd" ? native.amount : null; // convention-ok: dollars keep their legacy path (fx_daily rates, US$ labels) for byte parity, docs/any-currency-plan.md C3
    // A line in a third currency states its own money; pesos and dollars keep the legacy fields.
    const thirdCurrencyAmount =
      !isHomeCurrency(native.currency) && native.currency !== "usd" ? { value: native.amount, currency: native.currency } : null; // convention-ok: dollars keep their legacy path (fx_daily rates, US$ labels) for byte parity, docs/any-currency-plan.md C3

    const expenseFxDate = purchaseOn ?? statementDateIso;
    // The line's pesos (`amount_clp`, what the gastos pipeline and peso documents read). On a peso
    // frame they are the frame figure itself, reached as the frame was. On any other frame the
    // line's own money in pesos: a peso line its own amount, any other its native amount at the
    // line's day mid (`billing_value` keeps the frame figure the facturación counts).
    const pesoFrame = isHomeCurrency(frame);
    const amount = pesoFrame
      ? frameAmount
      : isHomeCurrency(native.currency)
        ? native.amount
        : nativePesosAtDay(native.amount, native.currency, expenseFxDate, `card line ${row.statement_line_id}`);
    const clpRateSource: LineRateSource = pesoFrame ? frameRateSource : isHomeCurrency(native.currency) ? "native" : "day";
    const amountUsdAtExpense =
      amount == null
        ? null
        : expenseGastosAmountUsdAtDate(amount, amountUsd, expenseFxDate);

    const isInstallment = row.installment_flag === 1;
    const expenseMonth = resolveExpenseMonth(purchaseOn, statementDateIso, billingMonth, {
      installment: isInstallment,
    });
    const purchaseMonth = purchaseMonthFromLine(purchaseOn, expenseMonth);
    const lineRole: CcExpenseLineRole = isInstallment ? "installment_cuota" : "purchase";
    const installmentTotalClp = isInstallment
      ? installmentLedgerTotalForStatementLine({
          accountId: row.account_id,
          purchaseDateIso: purchaseOn ?? null,
          cuotasTotales: row.nro_cuota_total,
          merchant: row.merchant,
          parserRowId: row.parser_row_id,
          lineCuota: { amount: row.cuota_amount, currency: row.currency },
        })
      : null;

    const merchantKey = normalizeCcExpenseMerchantKey(row.merchant);

    const purchaseKey = resolveCcExpensePurchaseKey(row.statement_line_id);

    registerGenericUniquePurchaseMode(
      row.account_id,
      purchaseKey,
      merchantKey,
      uniquePurchaseModeKeys,
      { statementLineId: row.statement_line_id }
    );

    const categoryResolution = resolveCcExpenseCategory({

      statementLineId: row.statement_line_id,

      accountId: row.account_id,

      merchantKey,

      purchaseKey,

      lineOverrides,

      merchantRules,

      uniquePurchases,

      uniquePurchaseModeKeys,

    });
    const categorySlug = categoryResolution.slug;

    let resolvedCategorySlug = categorySlug;
    let categoryUnique = categoryUniqueForExpenseLine(
      row.account_id,
      purchaseKey,
      merchantKey,
      uniquePurchases,
      uniquePurchaseModeKeys
    );

    const purchaseMapKey = `${row.account_id}|${purchaseKey}`;
    const userClearedUnique = userClearedUniqueAtLoad.has(purchaseMapKey);
    const existingUniqueSlug = uniquePurchases.get(purchaseMapKey);
    if (
      !isInstallment &&
      isAdditionalCardExpenseLine(row.origin_card_last4, row.primary_card_last4) &&
      !userClearedUnique &&
      existingUniqueSlug == null &&
      !userDeclinedAutoCategoryForPurchase(row.account_id, purchaseKey)
    ) {
      const additionalCard = applyAdditionalCardNoCuentaForLine({
        accountId: row.account_id,
        statementLineId: row.statement_line_id,
        originCardLast4: row.origin_card_last4,
        primaryCardLast4: row.primary_card_last4,
        skipIfUserCleared: true,
      });
      if (additionalCard.applied) {
        resolvedCategorySlug = ADDITIONAL_CARD_CC_EXPENSE_SLUG;
        categoryUnique = true;
        uniquePurchases.set(purchaseMapKey, ADDITIONAL_CARD_CC_EXPENSE_SLUG);
      }
    }



    lines.push({

      source: "cc",

      statement_line_id: row.statement_line_id,

      account_id: row.account_id,

      expense_month: expenseMonth,

      billing_month: billingMonth,

      web_paste: isListingSourceKind(row.source_kind),

      purchase_month: purchaseMonth,

      line_role: lineRole,

      occurred_on: statementDateIso,

      purchase_on: purchaseOn,

      posting_on: isoFromDdMmYyyy(row.posting_date),

      first_seen_on: firstSeenByLineId.get(row.statement_line_id) ?? null,

      statement_date: row.statement_date,

      amount_clp: amount,

      amount_usd: amountUsd,

      ...(row.statement_currency === "usd" && row.amount_orig != null // convention-ok: the Santander international (dollar) statement prints an original-currency amount (ccOriginCurrency.ts); no other statement does
        ? { amount_orig: row.amount_orig, amount_orig_currency: origCurrencyLabel(row.orig_currency) }
        : {}),

      amount_usd_at_expense: amountUsdAtExpense,

      clp_rate_source: clpRateSource,

      billing_value: billed.billing,

      // Off a peso frame the line's value in its frame unit is the facturación's figure, not its
      // pesos converted back (the «line money» step reads this hint).
      ...(pesoFrame ? {} : { billing_rate_source: frameRateSource }),

      ...(thirdCurrencyAmount ? { amount: thirdCurrencyAmount } : {}),

      merchant: row.merchant,

      cc_line_kind: requireStoredCardLineKind(row.kind, row.statement_line_id),

      installment_flag: isInstallment ? 1 : 0,

      installment_total_clp: installmentTotalClp,

      nro_cuota_current: row.nro_cuota_current,

      nro_cuota_total: row.nro_cuota_total,

      merchant_key: merchantKey,

      category_slug: resolvedCategorySlug,

      category_unique: categoryUnique,

      ...(categoryResolution.fromBankName && resolvedCategorySlug === categorySlug ? { category_from_bank_name: true as const } : {}),

      origin_card_last4: row.origin_card_last4,

      primary_card_last4: row.primary_card_last4,

      ...(row.cuota_purchase_kind ? { cuota_purchase_kind: row.cuota_purchase_kind } : {}),


    });

  }

  yield;
  const statementLines = dedupeDisplay ? dedupeFlowCcExpenseLines(lines) : lines;
  yield;
  const paymentGastosLines = buildInstallmentPaymentGastosLines(accountIds, statementLines);
  const withPaymentCuotas = [...statementLines, ...paymentGastosLines];
  yield;
  const planGastosLines = buildInstallmentPlanGastosLines(accountIds, withPaymentCuotas);
  const withLedgerCuotas = [...withPaymentCuotas, ...planGastosLines];
  yield;
  const cuotaLines = dedupeDisplay ? dedupeFlowCcExpenseLines(withLedgerCuotas) : withLedgerCuotas;
  yield;
  const merged = withPlanLinesInFrame(
    mergeInstallmentPurchaseTotalsIntoLines(cuotaLines, accountIds, {
      lineOverrides,
      merchantRules,
      uniquePurchases,
      uniquePurchaseModeKeys,
    })
  );
  yield;
  return [
    ...merged,
    ...annulledPurchaseLineDrafts(accountIds, { lineOverrides, merchantRules, uniquePurchases, uniquePurchaseModeKeys }),
  ];
}

/**
 * The lines of a cuota plan outside its card's frame (docs/history/card-statement-streams-plan.md §C: a plan
 * is a contract in its statement's currency) in the frame: the plan line builders state a plan
 * line's money in its plan's currency (`planLineMoney`, its `billing_value` in that currency); its
 * figure in the card's frame is that amount at its facturación's rate for that stream — the rate the
 * facturación's row shows (`facturacionStreamRateWithSourceResolver`), so the modal's lines add up to
 * the row as a statement line of that stream does —, and on a peso frame its pesos are that figure
 * too (a statement line's rule). Every other line as it is.
 *
 * Then the cuota lines of each (card, facturación, stream outside the frame) — the plan's scheduled
 * cuotas and the statement's printed ones alike — are apportioned to that stream's cuotas converted
 * once at that rate (`apportionToCoin`): the row counts them so in its `cuota_a_pagar` and
 * `billing_amount` (`facturacionRowStreamCuotaInFrame`), and the lines add up to it exactly.
 */
function withPlanLinesInFrame(lines: FlowCcExpenseLineRowDraft[]): FlowCcExpenseLineRowDraft[] {
  const frames = new Map<number, string>();
  const frameOf = (accountId: number): string => {
    let frame = frames.get(accountId);
    if (frame == null) frames.set(accountId, (frame = cardBillingCurrency(accountId)));
    return frame;
  };
  const resolvers = new Map<string, ReturnType<typeof facturacionStreamRateWithSourceResolver>>();
  const rateOf = (accountId: number, currency: string, billingMonth: string) => {
    const k = `${accountId}|${currency}`;
    let resolve = resolvers.get(k);
    if (!resolve) {
      resolve = facturacionStreamRateWithSourceResolver(accountId, currency, billingDetailCacheForAccount(accountId).facturaciones);
      resolvers.set(k, resolve);
    }
    return resolve(billingMonth);
  };
  /** `l` with its frame figure `billing` (reached at `source`): on a peso frame its pesos too. */
  const withFrameFigure = (l: FlowCcExpenseLineRowDraft, frame: string, billing: number, source: LineRateSource): FlowCcExpenseLineRowDraft => {
    const pesoFrame = isHomeCurrency(frame);
    const day = l.purchase_on ?? l.occurred_on;
    // On a peso frame the pesos ARE the frame figure (no rate hint: `lineMoney.ts`), as on a statement
    // line of the card's dollar stream; off it the frame figure rides as the billing value's hint.
    return {
      ...l,
      ...(pesoFrame
        ? {
            amount_clp: billing,
            clp_rate_source: source,
            amount_usd_at_expense: day ? expenseGastosAmountUsdAtDate(billing, l.amount_usd ?? null, day) : l.amount_usd_at_expense,
            billing_rate_source: undefined,
          }
        : { billing_rate_source: source }),
      billing_value: { value: billing, currency: frame },
    };
  };
  const converted = lines.map((l) => {
    if (l.source !== "cc" || l.billing_value == null) return l;
    const frame = frameOf(l.account_id);
    const { currency, value } = l.billing_value;
    if (currency === frame) return l;
    const rate = rateOf(l.account_id, currency, l.billing_month);
    return withFrameFigure(l, frame, roundToCurrency(value * rate.frame_per_unit, frame), rate.source);
  });

  // The cuota lines of a (card, facturación, stream outside the frame), apportioned to the stream's cuotas in the frame.
  const groups = new Map<string, number[]>();
  converted.forEach((l, i) => {
    if (l.source !== "cc" || l.line_role !== "installment_cuota" || l.billing_value == null) return;
    const frame = frameOf(l.account_id);
    const currency = draftOwnCurrency(l);
    if (currency === frame) return;
    if (l.billing_value.currency !== frame) throw new Error(`cuota line ${l.statement_line_id}: its billing value is in ${l.billing_value.currency}, not its card's frame ${frame}`);
    const k = `${l.account_id}|${currency}|${l.billing_month}`;
    const at = groups.get(k);
    if (at) at.push(i);
    else groups.set(k, [i]);
  });
  for (const at of groups.values()) {
    const first = converted[at[0]!]!;
    const frame = frameOf(first.account_id);
    const currency = draftOwnCurrency(first);
    const rate = rateOf(first.account_id, currency, first.billing_month);
    const own = at.map((i) => draftOwnAmount(converted[i]!));
    const total = roundToCurrency(roundToCurrency(own.reduce((s, v) => s + v, 0), currency) * rate.frame_per_unit, frame);
    const parts = apportionToCoin(own.map((v) => v * rate.frame_per_unit), frame, { total }).parts;
    at.forEach((i, j) => {
      const l = converted[i]!;
      const value = parts[j]!;
      if (value !== l.billing_value!.value) converted[i] = withFrameFigure(l, frame, value, rate.source);
    });
  }
  return converted;
}

/**
 * The two expense lines of each card purchase the bank annulled before billing it
 * (`cc_annulled_purchases`): the purchase on its own day and its annulment — a refund of the same
 * amount on the day the bank dropped it, in the same category — so the category nets what was
 * spent against what never was. The purchase keeps the key its bucket line carried (its «Único»
 * category, note, big group and flow answer to it); the annulment has a key of its own and is no
 * line anyone can categorize. Neither is on a statement, so the facturación modal never lists them.
 * Both are valued at the purchase day's rate, so the pair nets to exactly zero in every unit.
 */
function annulledPurchaseLineDrafts(
  accountIds: readonly number[],
  maps: Pick<ReturnType<typeof loadCcExpenseCategoryMaps>, "lineOverrides" | "merchantRules" | "uniquePurchases" | "uniquePurchaseModeKeys">
): FlowCcExpenseLineRowDraft[] {
  const out: FlowCcExpenseLineRowDraft[] = [];
  for (const accountId of accountIds) {
    for (const a of annulledPurchaseRowsForAccount(accountId)) {
      const merchantKey = normalizeCcExpenseMerchantKey(a.merchant);
      const resolution = resolveCcExpenseCategory({
        statementLineId: annulledPurchaseLineId(a.id, "purchase"),
        accountId,
        merchantKey,
        purchaseKey: a.purchase_key,
        ...maps,
      });
      const categoryUnique = categoryUniqueForExpenseLine(
        accountId,
        a.purchase_key,
        merchantKey,
        maps.uniquePurchases,
        maps.uniquePurchaseModeKeys
      );
      const home = isHomeCurrency(a.currency);
      const clpAbs = home
        ? Math.round(a.amount)
        : (() => {
            const v = convertCurrency(a.amount, a.currency, "clp", a.purchase_date, { side: "mid" });
            if (v == null || !Number.isFinite(v)) {
              throw new Error(`annulled purchase ${a.id}: no ${a.currency}→clp rate on or before ${a.purchase_date}`);
            }
            return Math.round(v);
          })();
      const usdAbs = a.currency === "usd" ? a.amount : null; // convention-ok: dollars keep their legacy path (fx_daily rates, US$ labels), as card dollar lines do
      const thirdCurrency = !home && a.currency !== "usd"; // convention-ok: dollars keep their legacy path (fx_daily rates, US$ labels), as card dollar lines do
      // Never billed, but a card line: its value in the card's frame at the purchase day's mid.
      const frame = cardBillingCurrency(accountId);
      const frameAbs = frameAmountAtDay(a.amount, a.currency, frame, a.purchase_date, `annulled purchase ${a.id}`);
      const leg = (sign: 1 | -1, day: string, role: "purchase" | "annulment"): FlowCcExpenseLineRowDraft => {
        const month = monthKeyFromYmd(day);
        const clp = sign * clpAbs;
        return {
          source: "cc",
          statement_line_id: annulledPurchaseLineId(a.id, role),
          account_id: accountId,
          expense_month: month,
          billing_month: month,
          purchase_month: month,
          line_role: "purchase",
          occurred_on: day,
          purchase_on: day,
          statement_date: "",
          amount_clp: clp,
          amount_usd: usdAbs == null ? null : sign * usdAbs,
          amount_usd_at_expense: expenseGastosAmountUsdAtDate(clp, usdAbs == null ? null : sign * usdAbs, a.purchase_date),
          clp_rate_source: "day",
          billing_value: { value: sign * frameAbs, currency: frame },
          ...(isHomeCurrency(frame) ? {} : { billing_rate_source: a.currency === frame ? ("native" as const) : ("day" as const) }),
          ...(thirdCurrency ? { amount: { value: sign * a.amount, currency: a.currency } } : {}),
          merchant: a.merchant,
          merchant_key: merchantKey,
          category_slug: resolution.slug,
          category_unique: categoryUnique,
          // No `category_from_bank_name`: a receipt or specific rule must not move the purchase away
          // from its annulment.
          installment_flag: 0,
          nro_cuota_current: null,
          nro_cuota_total: null,
          origin_card_last4: a.origin_card_last4,
          primary_card_last4: null,
          ...(role === "purchase"
            ? { annulled: { annulled_purchase_id: a.id, annulled_on: a.annulled_on, basis: a.basis } }
            : {
                card_refund: true as const,
                annulment: { annulled_purchase_id: a.id, purchase_date: a.purchase_date },
                refund_of_line_id: annulledPurchaseLineId(a.id, "purchase"),
              }),
        };
      };
      out.push(leg(1, a.purchase_date, "purchase"));
      // A purchase the bank later refunded with a real credit line: that line is its refund.
      if (!a.bank_credit) out.push(leg(-1, a.annulled_on, "annulment"));
    }
  }
  return out;
}

function loadCheckingGastosLinesForExpenses(): FlowCcExpenseLineRowDraft[] {
  return runToEnd(checkingGastosLinesForExpenses());
}

/**
 * The checking accounts' expense lines, pausing between its inputs (the deposits a debit can fund,
 * the credits, the category maps), the lines and the refunds: one matching pass over every account
 * with one shared set of deposits, so it is never split by account.
 */
function* checkingGastosLinesForExpenses(): Generator<void, FlowCcExpenseLineRowDraft[], void> {
  // The peso checking members and the dollar checking accounts (a US bank account's debits).
  const accountIds = [...listCheckingRoleAccountIds()];
  const cash = cashWithdrawalExpenseLines();
  if (accountIds.length === 0) return cash;

  const depositCandidates = loadDepositMatchCandidates();
  yield;
  const checkingCredits = loadMovementBalanceCashCredits();
  const { merchantRules, uniquePurchases, uniquePurchaseModeKeys } =
    loadCcExpenseCategoryMaps(accountIds);
  yield;
  const lines = buildCheckingGastosLinesForAccounts(accountIds, {
    merchantRules,
    uniquePurchases,
    uniquePurchaseModeKeys,
    depositCandidates,
    checkingCredits,
  });
  yield;
  return [...lines, ...cash, ...checkingExpenseRefundLineDrafts()];
}

/**
 * Each refund (`checkingExpenseRefunds.ts`) is a negative gastos line in its category, dated the day
 * the money arrived, so the category nets what was spent against what came back.
 */
function checkingExpenseRefundLineDrafts(): FlowCcExpenseLineRowDraft[] {
  return loadCheckingExpenseRefunds().map((r) => {
    const month = monthKeyFromYmd(r.received_on);
    const description = creditDescription(r.movement_id, r.account_id);
    return {
      source: "checking",
      statement_line_id: r.movement_id,
      account_id: r.account_id,
      expense_month: month,
      billing_month: month,
      purchase_month: month,
      line_role: "purchase",
      occurred_on: r.received_on,
      purchase_on: r.received_on,
      statement_date: "",
      amount_clp: -r.amount_clp,
      // A foreign account's refund is in its own currency, as its gastos lines are.
      ...(r.native == null
        ? { amount_usd: null, amount_usd_at_expense: expenseGastosAmountUsdAtDate(-r.amount_clp, null, r.received_on) }
        : foreignCheckingLineMoney({ currency: r.native.currency, amount_native: r.native.amount, amount_usd: r.amount_usd! }, -1)),
      merchant: description || null,
      installment_flag: 0,
      nro_cuota_current: null,
      nro_cuota_total: null,
      merchant_key: normalizeCcExpenseMerchantKey(description),
      category_slug: r.category_slug,
      category_unique: true,
      origin_card_last4: null,
      primary_card_last4: null,
      checking_refund: true,
    };
  });
}

/**
 * Read-only finalized checking gastos lines (resolved purchase keys + purchase notes) for
 * consumers that need the matcher's view of checking outflows WITHOUT the
 * `syncExpenseDepositLinksFromGastosLines` side effect — syncing from a checking-only subset
 * would wipe the CC-derived auto links. Used by the deposits reconciliation to classify
 * manually-asserted `deposits` outflows.
 */
export function loadFinalizedCheckingGastosLinesReadOnly(): ExpenseLineKeyed[] {
  return enrichFlowLinesWithPurchaseNotes(
    expandLineSplitsInDrafts(loadCheckingGastosLinesForExpenses())
  );
}

/**
 * A card or checking line split into pieces (`flow_parts`): each piece is its own line,
 * in its category, on the day it was spent (the line's day when it names none). Pieces need not
 * cover the line — a cash withdrawal spent on several things, part of it never accounted for — so
 * what they leave stays the line's own expense, on its own day; they may not add up to more than
 * the line (one peso of rounding aside). Only a purchase line takes pieces, and a checking
 * movement's deposit-paired portion never does.
 */
export function expandLineSplitsInDrafts(
  drafts: readonly ExpenseLineNotaPaired[]
): ExpenseLinePieced[] {
  const splitsMap = loadCcExpenseLineSplits();
  if (splitsMap.size === 0) return [...drafts];

  const result: ExpenseLinePieced[] = [];
  for (const draft of drafts) {
    const splits =
      (draft.source === "cc" || draft.source === "checking") && draft.checking_purchase_portion !== "deposit"
        ? splitsMap.get(`${draft.source}:${draft.statement_line_id}`)
        : undefined;
    if (!splits || splits.length === 0) {
      result.push(draft);
      continue;
    }
    const ref = `${draft.source}:${draft.statement_line_id}`;
    if (draft.line_role !== "purchase") {
      throw new Error(`line pieces on ${ref}: only a purchase line takes pieces (line_role ${draft.line_role})`);
    }
    // A piece is held in its line's own currency (the currency of the line's flow): a peso line's
    // pieces are pesos, a dollar line's are dollars to the cent.
    const native = lineMoneyFromBuilderFields(draft).amount;
    for (const split of splits) {
      if (split.currency !== native.currency) {
        throw new Error(`line pieces on ${ref} are in ${split.currency}, the line is in ${native.currency}`);
      }
    }
    const coin = currencySmallestCoin(native.currency);
    const piecesTotal = sumStoredIn(
      splits.map((p) => p.amount),
      native.currency
    );
    if (piecesTotal > native.value + coin) {
      throw new Error(`line pieces on ${ref} add up to ${piecesTotal} ${native.currency}, more than the line's ${native.value}`);
    }
    if (native.value === 0) throw new Error(`cannot split ${ref}: its amount is 0`);
    // The line's other figures allocate by the piece's share of its own amount, at the parent's
    // rates: the shares of a fully split line sum back to the parent's.
    const share = (parent: number | null | undefined, part: number): number | null =>
      parent == null ? null : parent * (part / native.value);
    // A peso line's pieces are their own pesos; a piece of a line in any other currency takes its
    // share of the line's pesos.
    const pesoLine = isHomeCurrency(native.currency);
    const pesosOf = (part: number): number => (pesoLine ? part : Math.round(share(draft.amount_clp, part)!));
    // A card line's frame figure splits the same way: a line in its frame currency by the pieces'
    // own amounts, any other by its share; what they leave is the remainder's.
    const billing = draft.billing_value;
    const billingOf = (part: number): Money | undefined =>
      billing == null
        ? undefined
        : {
            value: native.currency === billing.currency ? part : roundToCurrency(share(billing.value, part)!, billing.currency),
            currency: billing.currency,
          };
    const { category_from_bank_name: _fromBankName, ...parent } = draft;
    let piecesClp = 0;
    let piecesBilling = 0;
    for (const split of splits) {
      const day = split.spent_on;
      const month = day ? monthKeyFromYmd(day) : null;
      const pieceClp = pesosOf(split.amount);
      piecesClp += pieceClp;
      const pieceBilling = billingOf(split.amount);
      if (pieceBilling) piecesBilling += pieceBilling.value;
      result.push({
        ...parent,
        ...(day && month
          ? { occurred_on: day, purchase_on: day, expense_month: month, purchase_month: month }
          : {}),
        amount_clp: pieceClp,
        ...(pieceBilling ? { billing_value: pieceBilling } : {}),
        amount_usd: share(draft.amount_usd, split.amount),
        // A peso line's dollars are read on the day the piece was spent; a dollar line's are fixed.
        amount_usd_at_expense:
          day && pesoLine
            ? expenseGastosAmountUsdAtDate(pieceClp, null, day)
            : share(draft.amount_usd_at_expense, split.amount),
        category_slug: split.category_slug,
        category_unique: true,
        split_purchase_key_suffix: expensePieceKeySuffix(split.seq),
        piece_seq: split.seq,
      });
    }
    const remainder = roundToCurrency(native.value - piecesTotal, native.currency);
    if (remainder > coin) {
      result.push({
        ...draft,
        amount_clp: draft.amount_clp - piecesClp,
        ...(billing ? { billing_value: { value: roundToCurrency(billing.value - piecesBilling, billing.currency), currency: billing.currency } } : {}),
        amount_usd: share(draft.amount_usd, remainder),
        amount_usd_at_expense: share(draft.amount_usd_at_expense, remainder),
        pieces_remainder: true,
      });
    }
  }
  return result;
}

/**
 * The line a set of pieces breaks down (`PUT /api/flows/expenses/line-pieces`): a card or
 * checking purchase line, its gastos portion for a checking movement. Throws when there is none.
 */
export function expenseLineDraftForPieces(
  source: "cc" | "checking",
  lineId: number
): FlowCcExpenseLineRowDraft & { purchase_key: string } {
  let drafts: FlowCcExpenseLineRowDraft[];
  if (source === "checking") {
    drafts = loadCheckingGastosLinesForExpenses();
  } else {
    drafts = buildCcExpenseLines([accountIdForLine(lineId)]);
  }
  const matches = drafts.filter(
    (d) => d.statement_line_id === lineId && d.checking_purchase_portion !== "deposit"
  );
  if (matches.length !== 1) {
    throw new Error(`${source} line ${lineId}: ${matches.length} expense lines, expected one`);
  }
  const draft = matches[0]!;
  if (draft.line_role !== "purchase" || draft.amount_clp <= 0) {
    throw new Error(`${source} line ${lineId} is not a purchase with an amount, it takes no pieces`);
  }
  return { ...draft, purchase_key: resolvePurchaseKeyForGastosLine(draft) };
}

/**
 * One step of the expense-line read pipeline: lines in, lines out, pure — it reads, never writes
 * ({@link buildFlowsExpenseLines} throws naming the step that did). This is the step as the runner
 * holds it, its stages erased; {@link ExpenseLineSteps} carries them.
 */
export type ExpenseLineStep = {
  name: string;
  run: (lines: never[]) => unknown[];
};

/**
 * Steps that take lines of stage `In` (a draft, `expenseLineTypes.ts`) to lines of stage `Out`, in
 * order. Built only by {@link expenseLineSteps}, which types each step's input as the stage the step
 * before it returned: a step that reads a field only a later step sets does not build.
 */
export type ExpenseLineSteps<In, Out> = readonly ExpenseLineStep[] & {
  readonly stages?: { in: (line: In) => void; out: Out };
};

class ExpenseLineStepChain<In, Out> {
  constructor(readonly steps: ExpenseLineSteps<In, Out>) {}

  /** The chain with one more step, run on the lines this chain returns; `Next` is the stage it returns. */
  then<Next>(name: string, run: (lines: Out[]) => Next[]): ExpenseLineStepChain<In, Next> {
    const step: ExpenseLineStep = { name, run };
    return new ExpenseLineStepChain<In, Next>([...this.steps, step]);
  }
}

function expenseLineSteps<In>(): ExpenseLineStepChain<In, In> {
  return new ExpenseLineStepChain<In, In>([]);
}

/**
 * The expense-line pipeline, in its order (each step reads what an earlier one set; the stage
 * types of `expenseLineTypes.ts` hold each step to it):
 * - nota pairing before the card refunds (a paired nota is no refund);
 * - pieces before notes (a piece carries its own note key);
 * - big groups and origin labels on the final keys;
 * - deposit links, counterparties and receipts before the names and categories they decide;
 * - refund links last among the names: a refund copies its purchase's final names and receipt;
 * - the prepayment lines out first, their refund credits netted against the plan's purchase after
 *   the categories are final (`ccPlanPrepaymentLines.ts`);
 * - the subscription category before the specific rules (which drop the bank-name marker);
 * - the facturado-financing projection on the categorized lines, the financing-cost stamp last
 *   (it drops the internal kind marker);
 * - the card refunds the user linked to a purchase once the lines have their flows and money.
 *
 * The steps up to the purchase notes are their own chain: the deposit-link sync reads those lines.
 */
const STEPS_THROUGH_PURCHASE_NOTES = expenseLineSteps<FlowCcExpenseLineRowDraft>()
  .then("plan prepayment lines", dropPlanPrepaymentLines)
  .then<ExpenseLineNotaPaired>("nota de crédito pairing", enrichLinesWithNotaDeCreditoPairing)
  .then("plan prepayment credit links", markPlanPrepaymentCreditRefunds)
  .then("card refunds", markCardRefunds)
  .then<ExpenseLinePieced>("line pieces", expandLineSplitsInDrafts)
  .then<ExpenseLineKeyed>("purchase notes", enrichFlowLinesWithPurchaseNotes);

const EXPENSE_LINE_STEP_CHAIN = STEPS_THROUGH_PURCHASE_NOTES
  .then<ExpenseLineGrouped>("big groups", enrichFlowLinesWithBigGroups)
  .then<ExpenseLineOriginated>("origin labels", enrichFlowLinesWithOriginLabels)
  .then<ExpenseLinePlanned>("installment plans", withInstallmentPlans)
  .then<ExpenseLineDepositLinked>("expense deposit links", enrichFlowLinesWithExpenseDepositLinks)
  .then<ExpenseLineCounterparted>("transfer counterparties", enrichFlowLinesWithTransferCounterparties)
  .then<ExpenseLineReceipted>("payment receipts", withPaymentReceipts)
  .then<ExpenseLineRecurring>("recurring payment names", withRecurringPaymentNames)
  .then("subscription category", withSubscriptionCategory)
  .then<ExpenseLineNamed>("display names", withExpenseDisplayNames)
  .then<ExpenseLinePaymentNamed>("payment names", (lines) => withExpensePaymentNames(lines))
  .then<ExpenseLineRuled>("specific category rules", withSpecificCategoryRules)
  .then<ExpenseLineScoped>("plan prepayment refunds", refundPlanPrepaymentCredits)
  .then<ExpenseLineRefundLinked>("refund links", withRefundLinks)
  .then<ExpenseLineProjected>("facturado financing projection", (lines) => applyCcFacturadoFinancingProjection(lines))
  .then<ExpenseLineCosted>("financing cost lines", markFinancingCostLines)
  .then<ExpenseLineWithFlow>("flow ids", (lines) => withExpenseLineFlowIds(lines))
  .then<ExpenseLineWithMoney>("line money", withLineMoney)
  .then<ExpenseLineBilled>("card billing values", withCardBillingValues)
  .then<ExpenseLineCardRefundLinked>("card refund links", (lines) => withCardRefundLinks(lines))
  .then<ExpenseLineShaped>("line shapes", (lines) =>
    withExpenseLineShapes(lines, { isGastosRefundLine, isLinkableCardRefund, cardBillingCurrency })
  );

export const EXPENSE_LINE_STEPS: ExpenseLineSteps<FlowCcExpenseLineRowDraft, ExpenseLineShaped> =
  EXPENSE_LINE_STEP_CHAIN.steps;

/**
 * A plan's own lines name their plan and its owner ({@link FlowCcExpenseLineRow.installment_source}):
 * its synthetic rows by their id, a line converted to cuotas (its «Total» row) by the plan's key.
 */
function withInstallmentPlans(lines: readonly ExpenseLineOriginated[]): ExpenseLinePlanned[] {
  const convertedRowPlan = (l: ExpenseLineOriginated): number | null => {
    if (l.source !== "cc" || l.statement_line_id <= 0 || l.line_role !== "installment_purchase_total") return null;
    const key = parseExpenseKey(l.purchase_key);
    return key?.kind === "installment" ? key.purchaseId : null;
  };
  if (!lines.some((l) => (l.source === "cc" && l.statement_line_id < 0) || convertedRowPlan(l) != null)) return [...lines];
  // A plan the card feed created is the bank's, like a statement's: not the user's to edit or undo.
  const fromFeed = feedCreatedPlanIds();
  const sourceById = new Map(
    planRows().map((p) => [p.id, p.source !== "manual" ? ("statement" as const) : fromFeed.has(p.id) ? ("feed" as const) : ("manual" as const)])
  );
  return lines.map((l) => {
    const converted = convertedRowPlan(l);
    if (l.source !== "cc" || (l.statement_line_id >= 0 && converted == null)) return l;
    const planId = converted ?? purchaseIdFromPlanGastosLineId(l.statement_line_id) ?? -l.statement_line_id;
    const owner = sourceById.get(planId);
    return owner ? { ...l, installment_purchase_id: planId, installment_source: owner } : l;
  });
}

const selTotalChanges = db.prepare(`SELECT total_changes() AS n`);

export function runExpenseLineSteps<In, Out>(drafts: readonly In[], steps: ExpenseLineSteps<In, Out>): Out[] {
  let lines: readonly unknown[] = drafts;
  for (const step of steps) lines = runExpenseLineStep(lines, step);
  return linesOfLastStage(lines, steps);
}

/**
 * What the steps returned, as their last stage: {@link expenseLineSteps} built them so that each
 * step took the stage the one before it returned — the one place the stages are read back.
 */
function linesOfLastStage<In, Out>(lines: readonly unknown[], _steps: ExpenseLineSteps<In, Out>): Out[] {
  return lines as Out[];
}

function runExpenseLineStep(lines: readonly unknown[], step: ExpenseLineStep): unknown[] {
  const before = (selTotalChanges.get() as { n: number }).n;
  // The chain typed `lines` as this step's input stage (`ExpenseLineSteps`).
  const out = step.run(lines as never[]);
  if ((selTotalChanges.get() as { n: number }).n !== before) {
    throw new Error(`expense lines: the «${step.name}» step wrote to the database — the read pipeline only reads`);
  }
  return out;
}

/** A build that pauses (`yield`) between its pieces, run through to its result. */
function runToEnd<R>(build: Generator<void, R, void>): R {
  for (;;) {
    const step = build.next();
    if (step.done) return step.value;
  }
}

type ExpenseLineDraftSource = () => Generator<void, FlowCcExpenseLineRowDraft[], void>;

/**
 * The expense-line drafts by source, in order: card lines (none without cards; pausing between
 * its phases), checking, manual, payslip.
 */
function expenseLineDraftSources(accountIds: readonly number[]): ExpenseLineDraftSource[] {
  return [
    function* () {
      return accountIds.length > 0 ? yield* ccExpenseLinesInPhases([...accountIds]) : [];
    },
    checkingGastosLinesForExpenses,
    function* () {
      return loadManualExpenseGastosLineDrafts();
    },
    function* () {
      return loadPayslipExpenseLineDrafts();
    },
  ];
}

/** Every expense-line draft: card lines (none without cards), checking, manual, payslip. */
function expenseLineDrafts(accountIds: readonly number[]): FlowCcExpenseLineRowDraft[] {
  return expenseLineDraftSources(accountIds).flatMap((source) => runToEnd(source()));
}

/**
 * The lines the expense deposit-link sync reads (`expenseAssignmentWrites.ts`, after a write):
 * every line through the pipeline's steps up to the purchase notes.
 */
export function expenseLinesForDepositLinkSync(): ExpenseLineKeyed[] {
  return runExpenseLineSteps(expenseLineDrafts(listCreditCardMasterAccountIds()), STEPS_THROUGH_PURCHASE_NOTES.steps);
}

/**
 * {@link expenseLinesForDepositLinkSync}, the same lines, built source by source and step by step
 * with `between()` awaited after each. The caller checks nothing was written in the gaps.
 */
export function expenseLinesForDepositLinkSyncInPieces(between: () => Promise<void>): Promise<ExpenseLineKeyed[]> {
  return runExpenseLinePipelineInPieces(listCreditCardMasterAccountIds(), STEPS_THROUGH_PURCHASE_NOTES.steps, between);
}

/**
 * The drafts source by source (the card lines at each of their pauses too), then the steps one by
 * one, awaiting `between()` after each piece.
 */
async function runExpenseLinePipelineInPieces<Out>(
  accountIds: readonly number[],
  steps: ExpenseLineSteps<FlowCcExpenseLineRowDraft, Out>,
  between: () => Promise<void>
): Promise<Out[]> {
  const drafts: FlowCcExpenseLineRowDraft[] = [];
  for (const source of expenseLineDraftSources(accountIds)) {
    const build = source();
    for (;;) {
      const step = build.next();
      if (step.done) {
        drafts.push(...step.value);
        break;
      }
      await between();
    }
    await between();
  }
  let lines: readonly unknown[] = drafts;
  for (const step of steps) {
    lines = runExpenseLineStep(lines, step);
    await between();
  }
  return linesOfLastStage(lines, steps);
}

/**
 * A specific category rule (vendor + the line's store, app or recipient) places a line whose category
 * only the bank's name decided — the general rule, a subscription document, or nothing; a category
 * set on the line itself stays. Runs once the line's link is known. The marker is dropped, and what a
 * change of the general rule would do to the line is stated instead: the vendor a change here writes
 * (`category_vendor`), and whether the line follows that rule (`category_by_rule`).
 */
export function withSpecificCategoryRules<
  L extends Pick<ExpenseLinePaymentNamed, "source" | "category_slug" | "category_unique" | "merchant" | "merchant_key"> &
    Partial<
      Pick<
        ExpenseLinePaymentNamed,
        "category_from_bank_name" | "payment_receipt" | "checking_refund" | "piece_seq" | "origin_card_last4" | "primary_card_last4"
      >
    > & { category_link?: CategoryRuleLink }
>(lines: L[]): L[] {
  const rules = loadExpenseCategoryRules();
  return lines.map((l) => {
    const { category_from_bank_name: fromBankName, ...rest } = l;
    const slug = fromBankName && l.category_link && l.merchant ? specificRuleCategory(rules, l.merchant, l.category_link) : null;
    const vendor = categoryRuleVendorOfLine(rules, l);
    const byRule = vendor != null && fromBankName && !slug && !l.category_unique && !l.payment_receipt?.subscription;
    return {
      ...rest,
      ...(slug ? { category_slug: slug, category_specific: true } : {}),
      ...(vendor != null ? { category_vendor: vendor } : {}),
      ...(byRule ? { category_by_rule: true } : {}),
    } as L;
  });
}

/**
 * The vendor whose general rule a category change on this line writes, or null: a refund, a piece and
 * an additional cardholder's line take their category as their own, and no rule reaches a generic
 * transfer.
 */
function categoryRuleVendorOfLine(
  rules: ExpenseCategoryRules,
  l: Pick<FlowCcExpenseLineRow, "source" | "merchant_key"> &
    Partial<Pick<FlowCcExpenseLineRow, "checking_refund" | "piece_seq" | "origin_card_last4" | "primary_card_last4">>
): string | null {
  if ((l.source !== "cc" && l.source !== "checking") || l.checking_refund || l.piece_seq != null || !l.merchant_key) return null;
  if (isGenericTransferMerchantKey(l.merchant_key)) return null;
  if (isAdditionalCardExpenseLine(l.origin_card_last4 ?? null, l.primary_card_last4 ?? null)) return null;
  return generalRuleVendor(rules, l.merchant_key);
}

/**
 * A charge a document shows is a subscription's (a renewing App Store item, Uber One) reads
 * «Suscripciones» when only the bank's name for it decided its category — a merchant rule or none:
 * the document names the real vendor, the bank only the processor («UBER» covers rides and Uber
 * One alike). A category set on the line itself, or an «Único» row, stays. The marker stays for
 * `withSpecificCategoryRules`, which drops it.
 */
export function withSubscriptionCategory<L extends { category_slug: string; category_from_bank_name?: true; payment_receipt?: { subscription: boolean } }>(
  lines: L[]
): L[] {
  return lines.map((l) => {
    if (!l.category_from_bank_name || !l.payment_receipt?.subscription) return l;
    return { ...l, category_slug: SUBSCRIPTIONS_CC_EXPENSE_SLUG };
  });
}

function origCurrencyLabel(c: string | null): "clp" | "usd" | null { // convention-ok: the statement prints an origin amount only on dollar statements, labeled pesos or dollars
  if (c == null) return null;
  if (c === "clp" || c === "usd") return c;
  throw new Error(`cc_statement_lines.orig_currency ${c}: only clp / usd are labeled (ccOriginCurrency.ts)`);
}

/** A checking line's counterparty (statement_line_id is the movement id for checking lines). */
function enrichFlowLinesWithTransferCounterparties(lines: ExpenseLineDepositLinked[]): ExpenseLineCounterparted[] {
  const byMovementSide = transferCounterpartiesByMovementSide();
  return lines.map((l) => {
    if (l.source !== "checking") return l;
    const counterparty = byMovementSide.get(`${l.statement_line_id}|${l.account_id}`);
    return counterparty ? { ...l, transfer_counterparty: counterparty } : l;
  });
}

/**
 * `<account_id>|<billing_month>` → PAGAR HASTA (ISO) for every facturación of every CC master.
 * The gastos Diario view lands each cuota on its facturación's pay-by day — the one the
 * facturaciones table shows (`facturacionPayByIsoResolver`: printed, else derived from the close;
 * a facturación with none throws there).
 */
export function cuotaPayByIsoByAccountBillingMonth(accountIds: readonly number[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const accountId of accountIds) {
    const { facturaciones } = billingDetailCacheForAccount(accountId);
    const payByIsoFor = facturacionPayByIsoResolver(accountId, facturaciones);
    for (const f of facturaciones) {
      out[`${accountId}|${f.billing_month}`] = payByIsoFor(f.billing_month);
    }
  }
  return out;
}

/**
 * Card credits that are spending coming back count negatively in their category, like checking
 * refunds (2026-10-27): every negative card line except a payment of the card (PAGO, MONTO
 * CANCELADO, ABONO …), an ABONO DE DIVISAS, a traspaso de deuda and a nota de crédito paired with
 * the purchase it annuls (the pair nets out of gastos on its own). Their category decides the
 * rest: one in no_cuenta or an internal transfer stays out of the totals.
 */
export function markCardRefunds<L extends ExpenseLineNotaPaired>(lines: readonly L[]): L[] {
  return lines.map((l) => {
    if (l.source !== "cc" || l.line_role !== "purchase" || l.cc_line_kind !== "card_refund") return l;
    if (l.nota_credito_role === "matched_nota" || l.nota_credito_role === "annulled_purchase") return l;
    return { ...l, card_refund: true as const };
  });
}

/**
 * Stamps the card lines the bank charged as financing (2026-10-28): a line whose stored kind is
 * `financing_charge` — a positive one-shot section-3 charge by the statement-line rules the card's
 * P/L reads (`isClp/UsdSection3FinancingChargeMerchant`, `ccStatementLineRules.json`; decided once
 * at import, `cards/lineKinds.ts`). The client kept its own copy of those rules, which had drifted
 * (the CMR card's «Servicio Administracion» / «Impuesto ITE» read as Gastos). The last step of the
 * pipeline: it also drops the internal kind marker.
 */
export function markFinancingCostLines<L extends ExpenseLineProjected>(
  lines: readonly L[]
): (Omit<L, "cc_line_kind"> & { is_financing_cost?: true })[] {
  return lines.map((l) => {
    const { cc_line_kind: kind, ...rest } = l;
    if (kind === undefined) return l;
    return kind === "financing_charge" && l.source === "cc" ? { ...rest, is_financing_cost: true as const } : rest;
  });
}

/**
 * Every card line states its value in its card's billing frame (`billing_value`) and a cuota line
 * its plan's total there (`installment_total`). A statement line (and its pieces) carries the value
 * its builder computed, and so does every line of a card whose frame is not pesos — a plan's cuotas
 * and «Total» row and a financed purchase's slices are built in the plan's currency, the card's
 * frame (`cards/planLineMoney.ts`). On a peso card those plan lines are built in pesos, which ARE
 * their frame value: this step states it. A card line off a peso frame with no billing value, or a
 * peso line whose pesos and frame value differ (a step changed one without the other), throws.
 * `installment_total_clp` is the plan's total in its currency — the frame. Non-card lines have no
 * billing figure.
 */
export function withCardBillingValues<L extends ExpenseLineWithMoney>(lines: readonly L[]): (L & Pick<ExpenseLineBilled, "installment_total">)[] {
  const frames = new Map<number, string>();
  const frameOf = (accountId: number): string => {
    let frame = frames.get(accountId);
    if (frame == null) frames.set(accountId, (frame = cardBillingCurrency(accountId)));
    return frame;
  };
  return lines.map((l) => {
    const { installment_total_clp: planTotal } = l;
    if (l.source !== "cc") {
      if (l.billing_value != null) throw new Error(`${l.source} line ${l.statement_line_id}: a billing value on a line that is no card's`);
      return l;
    }
    const frame = frameOf(l.account_id);
    const what = `card line ${l.statement_line_id} (account ${l.account_id})`;
    let billing = l.billing_value;
    if (billing != null) {
      if (billing.currency !== frame) throw new Error(`${what}: billing value in ${billing.currency}, the card bills in ${frame}`);
      if (isHomeCurrency(frame) && billing.value !== l.amount_clp) {
        throw new Error(`${what}: billing value ${billing.value} ≠ its pesos ${l.amount_clp} on a peso frame (a step changed one without the other)`);
      }
    } else {
      if (!isHomeCurrency(frame)) throw new Error(`${what}: no billing value on a card that bills in ${frame} (its builder states one)`);
      billing = { value: l.amount_clp, currency: frame };
    }
    // The plan total is in the plan's currency, the line's own (a plan is a contract in its
    // statement's currency): another stream's at its facturación's rate, like its billing value.
    const own = lineAmount(l).currency;
    const installment_total =
      planTotal == null
        ? null
        : own === frame
          ? { value: planTotal, currency: frame }
          : {
              value: roundToCurrency(
                planTotal *
                  facturacionStreamRateWithSourceResolver(l.account_id, own, billingDetailCacheForAccount(l.account_id).facturaciones)(l.billing_month)
                    .frame_per_unit,
                frame
              ),
              currency: frame,
            };
    return { ...l, billing_value: billing, installment_total };
  });
}

/** Whether a line was deducted from a payslip before the pay reached the account (the `pre_tax` flag). */
export function isPreTaxExpenseLine(line: Pick<FlowCcExpenseLineRow, "source">): boolean {
  return line.source === "payslip";
}

/** Every gastos line the Expenses page lists: card, checking, manual, mirror and payslip lines. */
export function buildFlowsExpenseLines(accountIds: readonly number[] = listCreditCardMasterAccountIds()): FlowCcExpenseLineRow[] {
  return runExpenseLineSteps(expenseLineDrafts(accountIds), EXPENSE_LINE_STEPS);
}

/**
 * {@link buildFlowsExpenseLines}, the same lines, built source by source and step by step with
 * `between()` awaited after each (the cache warmer's yield points, `warmAggregationInPieces`).
 */
export function buildFlowsExpenseLinesInPieces(
  accountIds: readonly number[],
  between: () => Promise<void>
): Promise<FlowCcExpenseLineRow[]> {
  return runExpenseLinePipelineInPieces(accountIds, EXPENSE_LINE_STEPS, between);
}

export function buildFlowsExpensesPayload(unit: string = "clp"): FlowsExpensesPayload {
  const accountIds = listCreditCardMasterAccountIds();
  return flowsExpensesPayloadFromLines(accountIds, buildFlowsExpenseLines(accountIds), unit);
}

/** The Expenses page payload around already-built lines (`buildFlowsExpenseLines(accountIds)`). */
export function flowsExpensesPayloadFromLines(
  accountIds: number[],
  lines: FlowCcExpenseLineRow[],
  unit: string = "clp"
): FlowsExpensesPayload {
  return {
    group_slug: "credit_cards",
    account_ids: accountIds,
    categories: listCcExpenseCategories(),
    big_groups: listCcExpenseBigGroups(),
    lines: toWireExpenseLines(lines, unit),
    active_big_group_slugs: [...new Set(lines.flatMap((l) => (l.big_group_slug ? [l.big_group_slug] : [])))].sort(),
    ...(accountIds.length > 0 ? { cuota_pay_by_iso: cuotaPayByIsoByAccountBillingMonth(accountIds) } : {}),
    additional_cards: buildAdditionalCardsSummary(lines, unit),
  };
}
