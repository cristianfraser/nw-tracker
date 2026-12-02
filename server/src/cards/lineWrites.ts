/**
 * The card-line write funnel (docs/untangle-plan.md F11): every write that inserts, deletes or
 * replaces a card's statement lines — a listing import (paste, feed, planted payment, receipt
 * line), a statement import (PDF, JSON, parsed CSV), a line deleted from the page, a dedupe or a
 * reconcile — runs as one card-line write (`lineWriteSession.ts`):
 *
 * 1. one transaction, framed by the payment-evidence guard (a converted card payment must still
 *    find its evidence when the write ends, whichever step removed a line);
 * 2. every line removed goes through `applyCardLinePlan` (`ccCrossImportDedupe.ts`): its evidence
 *    date read BEFORE the delete, its expense assignments carried onto the line that replaces it;
 * 3. after the transaction, ONCE: the billing balances recomputed, then the valuations re-synced
 *    with the earliest evidence date the write touched (the contradicted daily stamps go with it);
 * 4. the follow-ups the write asked for (the facturado-financing links), and the expense deposit
 *    links re-synced from the lines the write left (`expenseAssignmentWrites.ts`).
 *
 * Nothing invalidates a cache by hand: the write-log triggers see the tables (docs/cache-registry.md).
 * Planners (dedupe, mirror, planted, recurring, reconcile) only plan; the funnel applies their plans.
 */
import type { CcBucketsNotComingResult } from "./bucketsNotComing.js";
import { db } from "../db.js";
import { cardBillingCurrency } from "./cardCurrencies.js";
import { recomputeCcBillingMonthBalances } from "../ccBillingMonthBalancesRecompute.js";
import { upsertCreditCardValuationsFromLedger } from "../ccCreditCardValuations.js";
import { keepingCcPaymentEvidence } from "../ccPaymentMirrorEvidence.js";
import { applyCardLinePlan, type RefusedPlanMerge } from "../ccCrossImportDedupe.js";
import type { TruncatedMerchantDedupeSkipped } from "../ccTruncatedMerchantDedupe.js";
import { applyFacturadoFinancingLinks } from "../ccFacturadoFinancingAuto.js";
import { syncCardToCardPaymentTransfers } from "../cardToCardPayments.js";
import { requestExpenseLinkSync } from "../expenseLinkSync.js";
// Registers the expense-link sync the finish asks for.
import "../expenseAssignmentWrites.js";
import type { CardCanonicalStatement } from "nw-tracker-contracts";
import { mergeListingStatements } from "../ccInstallmentLedgerMerge.js";
import { ensurePrimaryOpenBucketsBeside } from "../ccOpenWebPasteRepair.js";
import { importStatementDocuments, type StatementDocumentsImportResult } from "./statementLinePlanApply.js";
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
import { planListingLines, type ListingRowOutcome } from "./listingLinePlan.js";
import { loadListingLinePlanInput } from "./listingLinePlanLoad.js";
import { listingLinePlanReport, plansOnLineFlow, plantedSamePurchasesOfPlan, type ListingLinePlanReport } from "./listingLinePlanApply.js";
import { applyWebPasteInstallmentFirstDueNudges, type CcInstallmentFirstDueNudge } from "../ccWebPasteInstallmentNudge.js";
import type { RecurringPendingResult } from "../ccRecurringPendingLines.js";
import { createImportBatch, type ImportBatchKind } from "../importBatches.js";
import type { GroceryBranchLearningResult } from "../groceryBranchLearning.js";
import { recordPlantedPaymentLine, type PlantedPaymentMatchResult } from "../ccPlantedPayments.js";
import type { PlantedSamePurchase } from "../ccPlantedCharges.js";
import { accountProfileOptional } from "../accountProfile.js";
import type { RetiredCardLineAdoption } from "../flows/flowAdoption.js";
import {
  registerCardLineWriteFrame,
  withCardLineSession,
  type CardLinePlan,
  type CardLineWriteFrame,
} from "./lineWriteSession.js";

/** The funnel's frame (registered below; exported for the sequence test). */
export const CARD_LINE_WRITE_FRAME: CardLineWriteFrame = {
  transaction: (accountId, what, body) =>
    db.transaction(() => keepingCcPaymentEvidence(accountId, what, body))(),
  finish(accountId, evidenceFromYmd, followUps) {
    // The balance snapshot first: the valuation points are read from the billing detail, which
    // takes its months from that snapshot.
    recomputeCcBillingMonthBalances(accountId);
    upsertCreditCardValuationsFromLedger(accountId, { affectedEvidenceFromYmd: evidenceFromYmd });
    // A plan or a statement just landed may be the cuota purchase that paid another card's
    // facturado (or the facturado's close): link them, and plant the paid card's PAGO when no feed
    // of its own will show it.
    if (followUps.financingLinks) applyFacturadoFinancingLinks(plantFinancingPayment);
    // A card-to-card facturado payment is one transfer per part: keep them in step with the
    // records (a match just made, a charge or plan just changed or gone).
    syncCardToCardPaymentTransfers();
    requestExpenseLinkSync();
  },
};
registerCardLineWriteFrame(CARD_LINE_WRITE_FRAME);

/**
 * The paid card's PAGO, planted and registered as a planted payment (`ccPlantedPayments.ts`): the
 * bank's own listing of it, under its wording and a few days later, replaces it — a card with a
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
  if (empty(plan.deleteLineIds) && empty(plan.carry) && empty(plan.restate) && empty(plan.insert) && empty(plan.fold)) return 0;
  return withCardLineSession(accountId, what, () => applyCardLinePlan(accountId, plan));
}

/** Deletes card lines (the page's delete, a repair): read-before-delete, guarded, re-synced. */
export function deleteLines(
  accountId: number,
  lineIds: readonly number[],
  opts: { what: string; carry?: CardLinePlan["carry"] }
): number {
  return applyLinePlan(accountId, opts.what, { deleteLineIds: lineIds, carry: opts.carry ?? [] });
}

/**
 * Canonical statements (PDF, JSON, the parsed corpus, an estimate): they restate the stored copies
 * of the same statements (`replaceStatementKeys`) and the open bucket they bill — rows on file stay
 * and take the document's line, only what differs is written (`statementLinePlanApply.ts`); the
 * plans and the bucket follow. A document already on file as it states writes nothing.
 */
export function replaceStatementLines(
  accountId: number,
  statements: readonly CardCanonicalStatement[],
  opts: { replaceStatementKeys: Set<string> }
): StatementDocumentsImportResult {
  return importStatementDocuments(accountId, statements, {
    replaceStatementKeys: opts.replaceStatementKeys,
  });
}

function assertCreditCardAccount(accountId: number): void {
  if (accountProfileOptional(accountId)?.kind !== "credit_card") throw new Error("Account is not a credit card");
}

/** A listing written through the listing line planner (`listingLinePlan.ts`; the Santander feed in wave 1). */
export type InsertLinesRestateOpts = {
  /** The listing's window start (its close on record), or null: fuzzy pairing reads open-bucket lines from it on. */
  windowStartIso: string | null;
  /** The currencies the listing proves complete (the cross-name and cross-amount pass runs only there). */
  provedCurrencies: ReadonlySet<string>;
};

/**
 * A card's listing lines — the manual paste, the Santander feed, a planted payment, a receipt's
 * line — into its open buckets. Every listing source produces `CcListingLine[]` (debt-positive), and
 * every behaviour that matters downstream (dedupe keys, installment overlap, first-due nudges, the
 * batch log) lives here so the entry points cannot drift apart.
 *
 * @param batchKind `import_batches` kind, so a fetched import is distinguishable from a pasted one.
 */
export function insertLines(
  accountId: number,
  parsed: CcListingParseResult,
  batchKind: ImportBatchKind = "cc_web_paste",
  opts?: CcListingStatementsOpts & {
    /**
     * Plan the listing before writing it (`cards/listingLinePlan.ts`): every row a purchase on file
     * already is restates that line in place; the rest are inserted or named skips.
     */
    restate?: InsertLinesRestateOpts;
  }
) {
  assertCreditCardAccount(accountId);
  const meta = creditCardMasterMetaForAccount(accountId);

  if (parsed.lines.length === 0) {
    return {
      batch_id: null,
      lines_parsed: 0,
      inserted: 0,
      skipped_duplicate: 0,
      skipped_cuota_billing: 0,
      skipped_saldo_inicial: 0,
      skipped_planted_same_purchase: [] as PlantedSamePurchase[],
      retired_flows_taken_back: [] as RetiredCardLineAdoption[],
      inserted_flows: [] as CcImportFlowItem[],
      skipped_flows: [] as SkippedCcImportFlowItem[],
      grocery_branch_learning: { learned: [], ambiguous: [] } as GroceryBranchLearningResult,
      planted_payments: { replaced: [], confirmed_in_place: [], ambiguous: [], removed_from_date: null } as PlantedPaymentMatchResult,
      installment_first_due_nudges: [] as CcInstallmentFirstDueNudge[],
      truncated_merchant_dedupe: [] as string[],
      truncated_merchant_skipped: [] as TruncatedMerchantDedupeSkipped[],
      refused_plan_merges: [] as RefusedPlanMerge[],
      statements_not_coming: { settled: [], annulled: [], moved: [], folded_onto_plan: [], removed_without_pair: [] } as CcBucketsNotComingResult,
      recurring_pending: { replaced: [], ambiguous: [], removed_from_date: null } as RecurringPendingResult,
      listing_plan: null as ListingLinePlanReport | null,
      row_line_ids: {} as Record<string, number>,
      parse_errors: parsed.errors,
    };
  }

  return withCardLineSession(accountId, `listing import (${batchKind})`, () => {
    const batchId = newWebPasteBatchId();
    const { statements, skipped_cuota_billing, skipped_saldo_inicial } = listingStatements(
      accountId,
      meta.cardGroup,
      meta.cardLast4,
      parsed.lines,
      opts
    );
    // The rows by their one-shot key (`#dupN` by occurrence), the planner's row identity.
    const rowKeys = webPasteListingDedupeKeys(meta.cardGroup, parsed.lines);
    const rowsByKey = new Map<string, CcListingLine>(rowKeys.map((k, i) => [k, parsed.lines[i]!]));
    let listingPlan: { input: ReturnType<typeof loadListingLinePlanInput>; plan: ReturnType<typeof planListingLines> } | null = null;
    if (opts?.restate) {
      const input = loadListingLinePlanInput(accountId, statements, rowsByKey, { ...opts.restate, paste: false });
      listingPlan = { input, plan: planListingLines(input) };
    }
    const merged = mergeListingStatements(accountId, statements, {
      listingBatchKind: batchKind,
      ...(opts?.listingOrder ? { listingOrder: opts.listingOrder } : {}),
      ...(listingPlan ? { listingPlan } : {}),
    });
    // A bucket in another currency than the card's primary has its month's primary bucket beside it.
    ensurePrimaryOpenBucketsBeside(accountId, statements.map((st) => st.document));

    // A pasted line that re-lists a manual plan's upcoming cuota is import-skipped as an overlap,
    // but it is evidence of the plan's real first-cuota month. Pin it (write-once) so the open
    // facturación and the projected months bill the cuota in the right cycle. A planned listing
    // names each row's plan: through its line's flow, the plan it was skipped for, none for a new line.
    const outcomes = new Map<string, ListingRowOutcome>((listingPlan?.plan.rows ?? []).map((o) => [o.row_key, o]));
    const keyOfRow = new Map<CcListingLine, string>(rowKeys.map((k, i) => [parsed.lines[i]!, k]));
    const nudgesSkipped: ListingLinePlanReport["nudges_skipped"] = [];
    const firstDueNudges = applyWebPasteInstallmentFirstDueNudges(
      accountId,
      parsed.lines,
      listingPlan
        ? (line) => {
            const o = outcomes.get(keyOfRow.get(line) ?? "");
            if (!o) return "facts";
            if (o.kind === "restate") {
              // A flow holding several plans (legacy data) names no one plan: reported, the row not nudged.
              const plans = plansOnLineFlow(o.line_id);
              if (plans.length > 1) {
                nudgesSkipped.push({ row_key: o.row_key, line_id: o.line_id, plan_ids: plans });
                return null;
              }
              return plans[0] ?? null;
            }
            if (o.kind === "insert") return null;
            return o.reason === "plan_on_file" ? o.plan_id : "facts";
          }
        : undefined
    );
    const listingPlanReport = listingPlan
      ? listingLinePlanReport(listingPlan.input, listingPlan.plan, merged.statements.lines_moved, nudgesSkipped)
      : null;

    // Per-line arrays stay out of the batch log — counters only.
    const {
      inserted_flows,
      skipped_flows,
      planted_same_purchase: plantedByAbsorber,
      retired_flows_taken_back,
      row_line_ids: _rowLineIds,
      lines_moved: _linesMoved,
      ...statementCounters
    } = merged.statements;
    // A planned listing's planted-charge skips are the planner's (the merge's absorber does not run).
    const planted_same_purchase = [...plantedByAbsorber, ...(listingPlan ? plantedSamePurchasesOfPlan(listingPlan.input, listingPlan.plan) : [])];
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
      truncated_merchant_dedupe: merged.bucket.truncated_merchant_dedupe,
      truncated_merchant_skipped: merged.bucket.truncated_merchant_skipped,
      refused_plan_merges: merged.bucket.refused_plan_merges,
      statements_not_coming: merged.bucket.statements_not_coming,
      planted_payments: merged.bucket.planted_payments,
      recurring_pending: merged.bucket.recurring_pending,
      grocery_branch_learning: merged.grocery_branch_learning,
      listing_plan: listingPlanReport,
      parse_errors: parsed.errors,
    });

    return {
      batch_id,
      lines_parsed: parsed.lines.length,
      inserted: merged.statements.linesInserted,
      skipped_duplicate: merged.statements.linesSkippedDuplicate,
      skipped_fuzzy_duplicate: merged.statements.linesSkippedFuzzyDuplicate,
      skipped_installment_overlap: merged.statements.linesSkippedInstallmentOverlap,
      skipped_cuota_billing: skipped_cuota_billing.length,
      skipped_saldo_inicial: skipped_saldo_inicial.length,
      skipped_planted_same_purchase: planted_same_purchase,
      retired_flows_taken_back,
      overlap_removed: merged.overlap_removed ?? 0,
      installment_first_due_nudges: firstDueNudges,
      truncated_merchant_dedupe: merged.bucket.truncated_merchant_dedupe,
      truncated_merchant_skipped: merged.bucket.truncated_merchant_skipped,
      refused_plan_merges: merged.bucket.refused_plan_merges,
      statements_not_coming: merged.bucket.statements_not_coming,
      planted_payments: merged.bucket.planted_payments,
      recurring_pending: merged.bucket.recurring_pending,
      grocery_branch_learning: merged.grocery_branch_learning,
      listing_plan: listingPlanReport,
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
