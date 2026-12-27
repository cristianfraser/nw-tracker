/**
 * The open bucket of a currency whose statement is not coming (docs/history/card-statement-streams-plan.md
 * S1 follow-up). A statement settles only the buckets of its own currency, so a month that closes
 * with one of its currencies' statements proven not coming (`pdfClosedBillingMonthsForAccount`: the
 * bank closed a later facturación, or that side was never required) would leave that currency's
 * bucket of the month to nothing: stale, read into the open month for good. The same rule every
 * bucket follows when its statement arrives settles it, with no statement line to match: each line
 * inside the closed cycle is kept as an annulled purchase (basis `statement_close`, on the close
 * day), a line outside it moves to the open facturación's bucket of its currency, and a line that
 * cannot be annulled (a payment, a credit, a cuota line) goes, reported, or folds into the one plan
 * that covers it (`planBucketSettlement`, the statement planner's own settlement).
 *
 * Runs inside every card-line write (`runBucketPasses`), so the write that observes the later close
 * — a statement, a feed close, a listing — settles it; an announced close passing with time is
 * settled by the next write. Idempotent: a settled bucket is empty.
 */
import { minorAmountSql } from "../moneySql.js";
import { db } from "../db.js";
import { listCcStatementsForAccount, type CcStatementRow } from "../ccStatementsDb.js";
import { isStatementSourceKind } from "../ccStatementSourceKind.js";
import { billingMonthForManualLedgerPurchase, nextPeriodStartIsoForBillingMonth, pdfClosedBillingMonthsForAccount } from "./facturacion.js";
import { parseOpenWebPasteBucket } from "./openWebPasteSource.js";
import { closedPeriodIsoRange, planBucketSettlement, type SettledLine } from "../ccOpenWebPastePdfReconcile.js";
import { listPlantedPaymentLines, paymentOnMissingStatement } from "../ccPlantedPayments.js";
import { planPrepaymentRows } from "../ccPlanPrepaymentsRead.js";
import { findPlanForOneShotLine, plansCoveringOneShotLine } from "./purchases.js";
import { requireStoredCardLineKind, unannullableReason } from "./lineKinds.js";
import { annulOpenBucketLines } from "../ccAnnulledPurchases.js";
import { applyCardLinePlan } from "../ccCrossImportDedupe.js";
import { moveOpenBucketLinesToBillingMonth } from "../ccOpenWebPasteRepair.js";
import { describeRemovedCardLine, notifyRemovedCardLinesWithFiled } from "./removedCardLines.js";
import { noteCardLineWritten } from "./lineWriteSession.js";
import type { CardLineRemovedWithoutPair } from "nw-tracker-contracts";
import type { PlanPrepaymentLineRole } from "../ccOpenWebPastePdfReconcile.js";

export type CcBucketsNotComingResult = {
  /** Each settled bucket: its month and currency, and the statement whose close settled it. */
  settled: { billing_month: string; currency: string; close: string; evidence: string }[];
  /** Lines kept as annulled purchases. */
  annulled: number[];
  /** Lines moved to the open facturación's bucket. */
  moved: number[];
  /** Lines folded into the one plan that covers them. */
  folded_onto_plan: number[];
  /** Lines removed without handing their identity on (also notified when something was filed on them). */
  removed_without_pair: CardLineRemovedWithoutPair[];
};

type BucketLine = SettledLine & { kind: string | null; cuota_purchase_kind: string | null };

const selBucketLines = db.prepare<[number]>(
  `SELECT id, merchant, transaction_date, posting_date, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, installment_flag, origin_card_last4, kind, cuota_purchase_kind
   FROM cc_statement_lines WHERE statement_id = ? ORDER BY transaction_date, id`
);

/** Settle every open bucket whose month closed without a statement of the bucket's currency. */
export function settleBucketsOfStatementsNotComing(accountId: number): CcBucketsNotComingResult {
  const out: CcBucketsNotComingResult = { settled: [], annulled: [], moved: [], folded_onto_plan: [], removed_without_pair: [] };
  const statements = listCcStatementsForAccount(accountId);
  const candidates = statements.filter((st) => st.source_kind === "listing_open");
  if (candidates.length === 0) return out;
  const closed = pdfClosedBillingMonthsForAccount(accountId);
  // A receipt's payment planted before a later statement arrived: that close counts it already, and
  // the statement that lists it is missing (it would have settled the line). Gone, as if the receipt came after.
  const counted = listPlantedPaymentLines(accountId).filter((p) => p.source === "cc_santander_receipt" && paymentOnMissingStatement(accountId, p.currency, p.paid_on));
  if (counted.length > 0) {
    out.removed_without_pair.push(...counted.map((p) => describeRemovedCardLine(p.line_id, "payment_not_on_statement", null)));
    applyCardLinePlan(accountId, { deleteLineIds: counted.map((p) => p.line_id), foldOntoPlans: [] });
    noteCardLineWritten(accountId);
    notifyRemovedCardLinesWithFiled(accountId, out.removed_without_pair);
  }
  const removedSoFar = out.removed_without_pair.length;
  const openBm = billingMonthForManualLedgerPurchase(accountId);
  if (openBm == null) return out;

  for (const bucket of candidates) {
    const { month, currency } = parseOpenWebPasteBucket(bucket.source_pdf)!;
    if (!closed.has(month) || month >= openBm) continue;
    const monthStatements = statements.filter((st) => st.billing_month === month && isStatementSourceKind(st.source_kind));
    // Its own statement settles it (the statement planner), never this pass.
    if (monthStatements.some((st) => st.currency === currency)) continue;
    const lines = (selBucketLines.all(bucket.id) as (Omit<BucketLine, "installment_flag"> & { installment_flag: number })[]).map(
      (l): BucketLine => ({ ...l, installment_flag: l.installment_flag !== 0 })
    );
    if (lines.length === 0) continue;
    const closedPeriod = closedPeriodIsoRange(monthStatements);
    if (closedPeriod == null) continue;
    const settled = settleOne(accountId, bucket, month, currency, lines, monthStatements, statements, closedPeriod, openBm, out);
    if (settled) {
      out.settled.push({ billing_month: month, currency, close: closedPeriod.to, evidence: evidenceOf(monthStatements) });
    }
  }
  notifyRemovedCardLinesWithFiled(accountId, out.removed_without_pair.slice(removedSoFar));
  return out;
}

/** The month's statement the annulments name as their evidence (the close that proved the rest not coming is a later one). */
function evidenceOf(monthStatements: readonly CcStatementRow[]): string {
  return monthStatements[0]!.source_pdf;
}

function settleOne(
  accountId: number,
  bucket: CcStatementRow,
  month: string,
  currency: string,
  lines: readonly BucketLine[],
  monthStatements: readonly CcStatementRow[],
  statements: readonly CcStatementRow[],
  closedPeriod: { from: string; to: string },
  openBm: string,
  out: CcBucketsNotComingResult
): boolean {
  const byId = new Map(lines.map((l) => [l.id, l]));
  const prepaymentRoles = new Map<number, PlanPrepaymentLineRole>();
  const pendingPrepaymentCredits: number[] = [];
  for (const r of planPrepaymentRows(accountId)) {
    if (r.credit_line_id == null) pendingPrepaymentCredits.push(r.amount);
    if (r.line_id != null) prepaymentRoles.set(r.line_id, "prepayment");
    if (r.credit_line_id != null) prepaymentRoles.set(r.credit_line_id, "credit");
  }
  const plan = planBucketSettlement<BucketLine>({
    billingMonth: month,
    statementCurrencies: new Set([currency]),
    closedPeriod,
    nextStart: nextPeriodStartIsoForBillingMonth(accountId, month, statements).iso,
    // No statement of this currency: nothing on it to match.
    statementLines: [],
    buckets: [{ billingMonth: month, currency, sourceKind: bucket.source_kind, lines }],
    planted: new Map(listPlantedPaymentLines(accountId).map((p) => [p.line_id, p])),
    // One a person entered is theirs to delete: it goes on to the open facturación.
    unbilledPayments: new Set(listPlantedPaymentLines(accountId).filter((p) => p.source === "cc_manual_payment").map((p) => p.line_id)),
    prepaymentRoles,
    // No statement line, so no twins to tell apart.
    filedSignature: () => null,
    cuotaPurchaseKind: (id) => byId.get(id)?.cuota_purchase_kind ?? null,
    planCoversOneShot: (merchant, iso, amount, currency) => findPlanForOneShotLine(accountId, merchant, iso, amount, currency) != null,
    documentPlans: [],
    lineKind: (id) => requireStoredCardLineKind(byId.get(id)?.kind, id),
    pendingPrepaymentCredits,
  });
  if (plan.toDelete.length === 0 && plan.toMove.length === 0) return false;

  const annulIds = new Set(plan.toAnnul.map((a) => a.id));
  const several = new Set(plan.severalCandidates);
  const foldOntoPlans: { fromLineId: number; planId: number }[] = [];
  const removed: number[] = [];
  for (const id of plan.toDelete) {
    if (annulIds.has(id)) continue;
    const plans = plansCoveringOneShotLine(accountId, id);
    if (plans.length === 1) {
      foldOntoPlans.push({ fromLineId: id, planId: plans[0]!.id });
      continue;
    }
    // Described while it is still on file.
    out.removed_without_pair.push(
      describeRemovedCardLine(id, plans.length > 1 ? "covered_by_plan" : unannullableReason(requireStoredCardLineKind(byId.get(id)?.kind, id)), plans.length > 1 || several.has(id) ? "several_candidates" : null)
    );
    removed.push(id);
  }
  // Annulled purchases are recorded before their lines go (they snapshot them).
  for (const a of plan.toAnnul) {
    annulOpenBucketLines(accountId, [a.id], { annulledOn: a.annulledOn, basis: "statement_close", evidence: evidenceOf(monthStatements) });
  }
  applyCardLinePlan(accountId, { deleteLineIds: [...annulIds, ...removed, ...foldOntoPlans.map((f) => f.fromLineId)], foldOntoPlans });
  moveOpenBucketLinesToBillingMonth(accountId, plan.toMove, openBm);
  noteCardLineWritten(accountId);
  out.annulled.push(...annulIds);
  out.moved.push(...plan.toMove);
  out.folded_onto_plan.push(...foldOntoPlans.map((f) => f.fromLineId));
  return true;
}
