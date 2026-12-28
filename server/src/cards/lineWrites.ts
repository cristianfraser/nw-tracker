/**
 * The card-line write funnel (docs/untangle-plan.md F11): every write that inserts, deletes or
 * replaces a card's statement lines — a listing import (paste, feed, planted payment, receipt
 * line), a statement import (PDF, JSON, parsed CSV), a line deleted from the page, a dedupe or a
 * reconcile — runs as one card-line write (`lineWriteSession.ts`):
 *
 * 1. one transaction, framed by the payment-evidence guard (a converted card payment must still
 *    find its evidence when the write ends, whichever step removed a line);
 * 2. every line removed goes through `applyCardLinePlan` (`ccCrossImportDedupe.ts`): its evidence
 *    date read BEFORE the delete, a line folded into a kept one handing it its flow, category
 *    override and merchant rule; an open bucket the write left empty goes (`deleteEmptyOpenBuckets`),
 *    then the card's statement gaps are worked out from the statements that remain (`cardStatementGapsSettle.ts`);
 * 3. after the transaction, ONCE: the billing balances recomputed, then the valuations re-synced
 *    with the earliest evidence date the write touched (the contradicted daily stamps go with it);
 * 4. the follow-ups the write asked for (the facturado-financing links, the bank cupo judged again), and the expense deposit
 *    links re-synced from the lines the write left (`expenseAssignmentWrites.ts`).
 *
 * Nothing invalidates a cache by hand: the write-log triggers see the tables (docs/cache-registry.md).
 * Planners (the listing line planner, mirror, cupo gap, reconcile) only plan; the funnel applies their plans.
 */
import type { CcBucketsNotComingResult } from "./bucketsNotComing.js";
import { db } from "../db.js";
import { cardBillingCurrency } from "./cardCurrencies.js";
import { resettleCardBankCupo } from "../ccBankCupoConditions.js";
import { settleCardHistoryGaps } from "../historyGapCondition.js";
import { settleCardClosings } from "./cardClosedByHand.js";
import { dropPlantedPaymentsBilled, reportCardPaymentTies } from "./cardPaymentTies.js";
import { billingMonthForPlantedPayment, billingMonthForPlantedPurchase } from "./facturacion.js";
import { recomputeCcBillingMonthBalances } from "../ccBillingMonthBalancesRecompute.js";
import { upsertCreditCardValuationsFromLedger } from "../ccCreditCardValuations.js";
import { keepingCcPaymentEvidence } from "../ccPaymentMirrorEvidence.js";
import { applyCardLinePlan, applyCardLinePlanDetailed, type RefusedPlanMerge } from "../ccCrossImportDedupe.js";
import { applyFacturadoFinancingLinks } from "../ccFacturadoFinancingAuto.js";
import { syncCardToCardPaymentTransfers } from "../cardToCardPayments.js";
import { requestExpenseLinkSync } from "../expenseLinkSync.js";
// Registers the expense-link sync the finish asks for.
import "../expenseAssignmentWrites.js";
import { mergeListingStatements } from "../ccInstallmentLedgerMerge.js";
import { deleteEmptyOpenBuckets, ensurePrimaryOpenBucketsBeside } from "../ccOpenWebPasteRepair.js";
import type { CcImportFlowItem, SkippedCcImportFlowItem } from "../ccStatementsImport.js";
import {
  creditCardMasterMetaForAccount,
  listingStatements,
  newWebPasteBatchId,
  webPasteLineDedupeKey,
  webPasteListingDedupeKeys,
  type CcListingLine,
  type CcListingParseResult,
  type CcListingStatementsOpts,
} from "../ccWebPasteParse.js";
import { listedTwiceCandidates, listingRowsCountedOnOpenCycle, planListingLines, type ListingCountedRow, type ListingRowOutcome } from "./listingLinePlan.js";
import { loadListingLinePlanInput } from "./listingLinePlanLoad.js";
import { listingLinePlanReport, planOnLineFlow, plantedSamePurchasesOfPlan, type ListingLinePlanReport } from "./listingLinePlanApply.js";
import { applyWebPasteInstallmentFirstDueNudges, type CcInstallmentFirstDueNudge } from "../ccWebPasteInstallmentNudge.js";
import type { RecurringPendingResult } from "../ccRecurringPendingLines.js";
import { createImportBatch, type ImportBatchKind } from "../importBatches.js";
import { settleWaitingReceiptCardLines } from "../groceryReceiptCardLines.js";
import { isPlantingBatchKind, recordPlantedPaymentLine, type PlantedPaymentMatchResult } from "../ccPlantedPayments.js";
import { isPlantedChargeSource, type PlantedSamePurchase } from "../ccPlantedCharges.js";
import { accountProfileOptional } from "../accountProfile.js";
import type { RetiredCardLineAdoption } from "../flows/flowAdoption.js";
import {
  noteCardLineWritten,
  registerCardLineWriteFrame,
  withCardLineSession,
  type CardLinePlan,
  type CardLineWriteFrame,
} from "./lineWriteSession.js";

/** The funnel's frame (registered below; exported for the sequence test). */
export const CARD_LINE_WRITE_FRAME: CardLineWriteFrame = {
  transaction: (accountId, what, body) =>
    db.transaction(() => {
      const result = keepingCcPaymentEvidence(accountId, what, body);
      // After every step: one may empty a bucket another one files a line in.
      if (deleteEmptyOpenBuckets(accountId) > 0) noteCardLineWritten(accountId);
      // Before the balances and today's stamp are worked out: they leave out a day the gaps say is unknown.
      settleCardHistoryGaps(accountId);
      return result;
    })(),
  finish(accountId, evidenceFromYmd, followUps) {
    // The balance snapshot first: the valuation points are read from the billing detail, which
    // takes its months from that snapshot.
    recomputeCcBillingMonthBalances(accountId);
    upsertCreditCardValuationsFromLedger(accountId, { affectedEvidenceFromYmd: evidenceFromYmd });
    // What a card owed after its last bill is read from the points just written.
    settleCardClosings();
    // A plan or a statement just landed may be the cuota purchase that paid another card's
    // facturado (or the facturado's close): link them, and plant the paid card's PAGO when no feed
    // of its own will show it.
    if (followUps.financingLinks) applyFacturadoFinancingLinks(plantFinancingPayment);
    // A card-to-card facturado payment is one transfer per part: keep them in step with the
    // records (a match just made, a charge or plan just changed or gone).
    syncCardToCardPaymentTransfers();
    if (followUps.depositLinks) requestExpenseLinkSync();
    // A statement or a listing just landed may cover a receipt, or name the store another one waits for.
    settleWaitingReceiptCardLines(accountId, insertLines);
    // A statement or a plan just landed is part of what the bank's latest reading is held to.
    if (followUps.financingLinks) resettleCardBankCupo(accountId);
  },
};
registerCardLineWriteFrame(CARD_LINE_WRITE_FRAME);

/**
 * The paid card's PAGO, planted and registered as a planted payment (`ccPlantedPayments.ts`): the
 * bank's own listing of it, under its wording and a few days later, restates it — a card with a
 * feed (the Lider card's listing, Santander's) would otherwise count the payment twice.
 */
export function plantFinancingPayment(accountId: number, parsed: CcListingParseResult): void {
  const planted = insertLines(accountId, parsed, "cc_financing_payment");
  const cardGroup = creditCardMasterMetaForAccount(accountId).cardGroup;
  // A facturado-financing PAGO pays a facturado, which is in the paid card's billing frame.
  const frame = cardBillingCurrency(accountId);
  for (const line of parsed.lines) {
    if (line.currency !== frame || line.amount >= 0) {
      throw new Error(
        `Account ${accountId}: a planted financing PAGO must be a credit in the card's billing frame (${frame.toUpperCase()})`
      );
    }
    recordPlantedPaymentLine(
      accountId,
      "cc_financing_payment",
      { currency: line.currency, amount: -line.amount, paid_on: line.transaction_date },
      webPasteLineDedupeKey(cardGroup, line),
      planted.inserted > 0
    );
  }
}

/** Runs `body` as one card-line write on the account (plan writers, repairs, scripts). */
export function cardLineWrite<T>(accountId: number, what: string, body: () => T): T {
  return withCardLineSession(accountId, what, body);
}

/** Applies a planner's plan as one card-line write; returns the lines deleted. */
export function applyLinePlan(accountId: number, what: string, plan: CardLinePlan): number {
  const empty = (xs: readonly unknown[] | undefined) => (xs ?? []).length === 0;
  if (empty(plan.deleteLineIds) && empty(plan.restate) && empty(plan.insert) && empty(plan.fold)) return 0;
  return withCardLineSession(accountId, what, () => applyCardLinePlan(accountId, plan));
}

/** {@link applyLinePlan}, also returning the merges it refused (each refusal is notified as it happens). */
export function applyLinePlanReportingRefusals(accountId: number, what: string, plan: CardLinePlan): RefusedPlanMerge[] {
  const empty = (xs: readonly unknown[] | undefined) => (xs ?? []).length === 0;
  if (empty(plan.deleteLineIds) && empty(plan.restate) && empty(plan.insert) && empty(plan.fold) && empty(plan.foldOntoPlans)) return [];
  return withCardLineSession(accountId, what, () => applyCardLinePlanDetailed(accountId, plan).refused_plan_merges);
}

/** Deletes card lines (the page's delete, a repair): read-before-delete, guarded, re-synced. */
export function deleteLines(accountId: number, lineIds: readonly number[], opts: { what: string }): number {
  return applyLinePlan(accountId, opts.what, { deleteLineIds: lineIds });
}

function assertCreditCardAccount(accountId: number): void {
  if (accountProfileOptional(accountId)?.kind !== "credit_card") throw new Error("Account is not a credit card");
}

/** How a listing proves itself (`cards/listingLinePlan.ts`): the window it covers and the currencies it lists completely. */
export type InsertLinesListingOpts = {
  /** The listing's window start (its close on record), or null: fuzzy pairing reads every open-bucket line of the open cycle. */
  windowStartIso: string | null;
  /** The currencies the listing proves complete (the cross-name pass runs only there). */
  provedCurrencies: ReadonlySet<string>;
  /**
   * A listing that proves itself by what the app will count (the Lider site's cupo identity): given
   * the rows the plan leaves counted on the open cycle (`listingRowsCountedOnOpenCycle`, planned with
   * `provedCurrencies` alone), the currencies proved; the listing is planned again with them.
   */
  prove?: (counted: readonly ListingCountedRow[]) => ReadonlySet<string>;
};

/**
 * A card's listing lines — the manual paste, a card feed, a planted payment, a receipt's line, an
 * annulment undone by hand — into its open buckets. Every listing source produces
 * `CcListingLine[]` (debt-positive) and goes through the listing line planner
 * (`cards/listingLinePlan.ts`) before anything is written: a row a purchase on file already is
 * restates that line in place (its id, flow and arrival kept); the rest are inserted or named skips.
 * Every behaviour that matters downstream (dedupe keys, installment overlap, first-due nudges, the
 * batch log) lives here so the entry points cannot drift apart.
 *
 * A planting source (a receipt's charge, a manual or financing payment: `isPlantedChargeSource`,
 * `isPlantingBatchKind`) and an annulment undone by hand never restate a line on file: a row a line
 * already stands for is a `held_by_line` skip, the bank's wording kept.
 *
 * @param batchKind `import_batches` kind, so a fetched import is distinguishable from a pasted one.
 */
export function insertLines(
  accountId: number,
  parsed: CcListingParseResult,
  batchKind: ImportBatchKind = "cc_web_paste",
  opts?: CcListingStatementsOpts & {
    /** A bank listing's proof (the card feeds); unset: no window start, no currency proved. */
    listing?: InsertLinesListingOpts;
    /** A hand paste: a row cut at 15 characters never restates a line holding the full name. */
    paste?: boolean;
    /** An annulment undone by hand (`ccAnnulledPurchaseManual.ts`): only this standing annulment pairs, with the row of this key, and no line is restated. */
    relistAnnulment?: { id: number; rowKey: string };
  }
) {
  assertCreditCardAccount(accountId);
  const meta = creditCardMasterMetaForAccount(accountId);

  if (parsed.lines.length === 0) {
    // An empty listing counts nothing: its proof reads the app's terms alone.
    opts?.listing?.prove?.([]);
    return {
      batch_id: null,
      lines_parsed: 0,
      inserted: 0,
      skipped_duplicate: 0,
      skipped_installment_overlap: 0,
      skipped_cuota_billing: 0,
      skipped_saldo_inicial: 0,
      skipped_planted_same_purchase: [] as PlantedSamePurchase[],
      retired_flows_taken_back: [] as RetiredCardLineAdoption[],
      inserted_flows: [] as CcImportFlowItem[],
      skipped_flows: [] as SkippedCcImportFlowItem[],
      planted_payments: { replaced: [], confirmed_in_place: [], ambiguous: [] } as PlantedPaymentMatchResult,
      installment_first_due_nudges: [] as CcInstallmentFirstDueNudge[],
      refused_plan_merges: [] as RefusedPlanMerge[],
      statements_not_coming: { settled: [], annulled: [], moved: [], folded_onto_plan: [], removed_without_pair: [] } as CcBucketsNotComingResult,
      recurring_pending: { replaced: [], ambiguous: [] } as RecurringPendingResult,
      listing_plan: null as ListingLinePlanReport | null,
      listing_plan_outcomes: [] as ListingRowOutcome[],
      row_line_ids: {} as Record<string, number>,
      parse_errors: parsed.errors,
    };
  }

  const restates = !isPlantedChargeSource(batchKind) && !isPlantingBatchKind(batchKind) && opts?.relistAnnulment == null;
  return withCardLineSession(accountId, `listing import (${batchKind})`, () => {
    const batchId = newWebPasteBatchId();
    const plantedMonth = isPlantingBatchKind(batchKind) ? billingMonthForPlantedPayment : isPlantedChargeSource(batchKind) ? billingMonthForPlantedPurchase : null;
    const { statements, skipped_cuota_billing, skipped_saldo_inicial } = listingStatements(
      accountId,
      meta.cardGroup,
      meta.cardLast4,
      parsed.lines,
      plantedMonth ? { ...opts, lineBillingMonths: parsed.lines.map((l) => plantedMonth(accountId, l.transaction_date)) } : opts
    );
    // The rows by their one-shot key (`#dupN` by occurrence), the planner's row identity.
    const rowKeys = webPasteListingDedupeKeys(meta.cardGroup, parsed.lines);
    const rowsByKey = new Map<string, CcListingLine>(rowKeys.map((k, i) => [k, parsed.lines[i]!]));
    const input = loadListingLinePlanInput(accountId, statements, rowsByKey, {
      windowStartIso: opts?.listing?.windowStartIso ?? null,
      provedCurrencies: opts?.listing?.provedCurrencies ?? new Set<string>(),
      paste: opts?.paste === true,
      restates,
      ...(opts?.relistAnnulment != null ? { relist: { annulmentId: opts.relistAnnulment.id, rowKey: opts.relistAnnulment.rowKey } } : {}),
    });
    let listingPlan = { input, plan: planListingLines(input) };
    // A proof read from the plan itself: the rows it counts are the same with or without the proof
    // (only pass 5 reads it, and it only restates rows that are inserted otherwise, onto lines no
    // plan holds), so planning again with the currencies it proves changes no counted row.
    const prove = opts?.listing?.prove;
    if (prove) {
      let counted = listingRowsCountedOnOpenCycle(input, listingPlan.plan);
      let proved = prove(counted);
      // A purchase the listing shows twice (two names, one day, one amount; one row already on a
      // line): where the bank's cupo counts it once — the identity fails with the row and holds
      // without it — the second row is a `listed_twice` skip, and the currency is proved.
      const twice = new Set<string>();
      const candidates = listedTwiceCandidates(input, listingPlan.plan).filter((c) => !proved.has(c.currency) && !input.proved_currencies.has(c.currency));
      for (const currency of [...new Set(candidates.map((c) => c.currency))].sort()) {
        const ofCurrency = candidates.filter((c) => c.currency === currency);
        if (ofCurrency.length !== 1) continue;
        const without = counted.filter((r) => r.row_key !== ofCurrency[0]!.row_key);
        if (prove(without).has(currency)) twice.add(ofCurrency[0]!.row_key);
      }
      if (twice.size > 0) {
        const twiceInput = { ...input, listed_twice: twice };
        listingPlan = { input: twiceInput, plan: planListingLines(twiceInput) };
        const expected = counted.filter((r) => !twice.has(r.row_key));
        counted = listingRowsCountedOnOpenCycle(twiceInput, listingPlan.plan);
        const keys = (rows: readonly ListingCountedRow[]) => rows.map((r) => r.row_key).sort().join("\n");
        if (keys(counted) !== keys(expected)) {
          throw new Error(`listing line plan (account ${accountId}): skipping a row listed twice changed which other rows the app counts — a planner bug, nothing written`);
        }
      }
      // The proof's last reading is the one the caller keeps: the final counted rows.
      if (candidates.length > 0) proved = prove(counted);
      const base = listingPlan.input;
      const all = new Set([...base.proved_currencies, ...proved]);
      if (all.size > base.proved_currencies.size) {
        const provedInput = { ...base, proved_currencies: all };
        listingPlan = { input: provedInput, plan: planListingLines(provedInput) };
        const keys = (rows: readonly ListingCountedRow[]) => rows.map((r) => r.row_key).sort().join("\n");
        if (keys(listingRowsCountedOnOpenCycle(provedInput, listingPlan.plan)) !== keys(counted)) {
          throw new Error(`listing line plan (account ${accountId}): the proof changed which rows the app counts — a planner bug, nothing written`);
        }
      }
    }
    const merged = mergeListingStatements(accountId, statements, {
      listingBatchKind: batchKind,
      ...(opts?.listingOrder ? { listingOrder: opts.listingOrder } : {}),
      listingPlan,
    });
    if (!isPlantingBatchKind(batchKind)) {
      dropPlantedPaymentsBilled(accountId);
      reportCardPaymentTies(accountId);
    }
    // A bucket in another currency than the card's primary has its month's primary bucket beside it.
    ensurePrimaryOpenBucketsBeside(accountId, statements.map((st) => st.document));

    // A pasted line that re-lists a manual plan's upcoming cuota is import-skipped as an overlap,
    // but it is evidence of the plan's real first-cuota month. Pin it (write-once) so the open
    // facturación and the projected months bill the cuota in the right cycle. The planned listing
    // names each row's plan: through its line's flow, the plan it was skipped for, none for a new line.
    const outcomes = new Map<string, ListingRowOutcome>(listingPlan.plan.rows.map((o) => [o.row_key, o]));
    const keyOfRow = new Map<CcListingLine, string>(rowKeys.map((k, i) => [parsed.lines[i]!, k]));
    const firstDueNudges = applyWebPasteInstallmentFirstDueNudges(accountId, parsed.lines, (line) => {
      const o = outcomes.get(keyOfRow.get(line) ?? "");
      if (!o) return "facts";
      if (o.kind === "restate") return planOnLineFlow(o.line_id);
      if (o.kind === "insert") return null;
      return o.reason === "plan_on_file" ? o.plan_id : "facts";
    });
    const listingPlanReport = listingLinePlanReport(listingPlan.input, listingPlan.plan, merged.statements.lines_moved);

    // Per-line arrays stay out of the batch log — counters only.
    const {
      inserted_flows,
      skipped_flows,
      retired_flows_taken_back,
      row_line_ids: _rowLineIds,
      lines_moved: _linesMoved,
      ...statementCounters
    } = merged.statements;
    const planted_same_purchase = plantedSamePurchasesOfPlan(listingPlan.input, listingPlan.plan);
    const batch_id = createImportBatch(batchKind, `web-paste|${batchId}`, {
      account_id: accountId,
      lines_parsed: parsed.lines.length,
      ...statementCounters,
      skipped_cuota_billing: skipped_cuota_billing.length,
      skipped_saldo_inicial: skipped_saldo_inicial.length,
      skipped_planted_same_purchase: planted_same_purchase.length,
      retired_flows_taken_back,
      ledger: merged.ledger,
      installment_first_due_nudges: firstDueNudges,
      refused_plan_merges: merged.bucket.refused_plan_merges,
      statements_not_coming: merged.bucket.statements_not_coming,
      planted_payments: merged.settled.planted_payments,
      recurring_pending: merged.settled.recurring_pending,
      listing_plan: listingPlanReport,
      parse_errors: parsed.errors,
    });

    return {
      batch_id,
      lines_parsed: parsed.lines.length,
      inserted: merged.statements.linesInserted,
      skipped_duplicate: merged.statements.linesSkippedDuplicate,
      skipped_installment_overlap: merged.statements.linesSkippedInstallmentOverlap,
      skipped_cuota_billing: skipped_cuota_billing.length,
      skipped_saldo_inicial: skipped_saldo_inicial.length,
      skipped_planted_same_purchase: planted_same_purchase,
      retired_flows_taken_back,
      overlap_removed: merged.overlap_removed ?? 0,
      installment_first_due_nudges: firstDueNudges,
      refused_plan_merges: merged.bucket.refused_plan_merges,
      statements_not_coming: merged.bucket.statements_not_coming,
      planted_payments: merged.settled.planted_payments,
      recurring_pending: merged.settled.recurring_pending,
      listing_plan: listingPlanReport,
      /** The plan's outcome per row, in the listing's order (the writers that need to know what became of their row). */
      listing_plan_outcomes: listingPlan.plan.rows,
      row_line_ids: Object.fromEntries(merged.statements.row_line_ids) as Record<string, number>,
      inserted_flows,
      skipped_flows: [
        ...skipped_flows,
        ...skipped_cuota_billing.map((f) => ({ ...f, reason: "cuota_billing" as const })),
        ...skipped_saldo_inicial.map((f) => ({ ...f, reason: "saldo_inicial" as const })),
      ],
      parse_errors: parsed.errors,
    };
  });
}

/** The facturado-financing pass on its own (the card feed's last step, after every card's write). */
export function runFinancingLinks(): void {
  applyFacturadoFinancingLinks(plantFinancingPayment);
  syncCardToCardPaymentTransfers();
}
