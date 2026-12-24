/**
 * Reads what the listing line planner (`listingLinePlan.ts`, pure) needs from the card on file:
 * the listing's rows (its bucket statements, each line with the keys the import computes), the
 * card's lines it can relate to (every open bucket line, every line holding one of the rows' keys,
 * the peso statement lines of the rows' amounts), its plans, its standing annulments and, for a
 * payment being planted, the card's other payments of that money and the ones its statements state
 * only in their header.
 */
import { wholeMinorIn } from "../displayUnits.js";
import { minorAmountSql } from "../moneySql.js";
import { cardStatementKey, normalizeMerchantText, type CardCanonicalStatement } from "nw-tracker-contracts";
import { db } from "../db.js";
import { canonicalLineDedupeKeys, storedStatementColumns, takeBatchDedupeKeys } from "./statementStorage.js";
import { parseOpenWebPasteBillingMonth } from "./openWebPasteSource.js";
import { isStaleOpenBucket } from "./facturacionByStatementDate.js";
import { billingMonthForManualLedgerPurchase, pdfClosedBillingMonthsForAccount } from "./facturacion.js";
import { listPlansForLineMatching, purchaseDateIsoFromLine } from "./purchases.js";
import { listAnnulledPurchases } from "../ccAnnulledPurchases.js";
import { listingType } from "../ccTruncatedMerchantDedupe.js";
import { MATCH_WINDOWS } from "../matching/windows.js";
import { sameCoin } from "../matching/money.js";
import { FLOW_KIND_PAGO_TARJETA } from "../movementFlowType.js";
import { cardCreditedOnSql, listCcPaymentEvidenceRows } from "../ccPaymentMirrorEvidence.js";
import { isPaymentLikeCreditMerchant } from "../ccPlantedPayments.js";
import { recurringPendingRule } from "../ccRecurringPendingLines.js";
import { fuzzyDuplicateScanCovers } from "./fuzzyDuplicateScan.js";
import type { CcListingLine } from "../ccWebPasteParse.js";
import type {
  ListingLinePlanInput,
  ListingLineRole,
  ListingPlanFileLine,
  ListingPlanPayment,
  ListingPlanRow,
} from "./listingLinePlan.js";

type LineRow = {
  id: number;
  statement_id: number;
  dedupe_key: string | null;
  currency: string;
  amount: number | null;
  merchant: string | null;
  transaction_date: string | null;
  posting_date: string | null;
  installment_flag: number;
  cuota_purchase_kind: string | null;
  raw_line: string | null;
  source_kind: string;
  source_pdf: string;
  under_plan: 0 | 1;
  planted_charge: 0 | 1;
  planted_payment: 0 | 1;
  prepayment: 0 | 1;
  pp_currency: string | null;
  pp_amount: number | null;
  pp_paid_on: string | null;
};

const LINE_COLUMNS = `
  l.id, l.statement_id, l.dedupe_key, l.currency, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.merchant, l.transaction_date, l.posting_date,
  l.installment_flag, l.cuota_purchase_kind, l.raw_line, s.source_kind, s.source_pdf,
  EXISTS (SELECT 1 FROM cc_installment_purchases p WHERE p.flow_id = l.flow_id) AS under_plan,
  EXISTS (SELECT 1 FROM cc_planted_charge_lines pc WHERE pc.line_id = l.id) AS planted_charge,
  EXISTS (SELECT 1 FROM cc_planted_payment_lines pp WHERE pp.line_id = l.id) AS planted_payment,
  (SELECT pp.currency FROM cc_planted_payment_lines pp WHERE pp.line_id = l.id) AS pp_currency,
  (SELECT ${minorAmountSql("pp.amount_minor", "pp.currency")} FROM cc_planted_payment_lines pp WHERE pp.line_id = l.id) AS pp_amount,
  (SELECT pp.paid_on FROM cc_planted_payment_lines pp WHERE pp.line_id = l.id) AS pp_paid_on,
  EXISTS (SELECT 1 FROM cc_plan_prepayments pr WHERE pr.line_id = l.id OR pr.credit_line_id = l.id) AS prepayment`;

const selOpenBucketLines = db.prepare(
  `SELECT ${LINE_COLUMNS} FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
   WHERE s.account_id = ? AND s.source_kind = 'listing_open' ORDER BY l.id`
);
const selKeyHolders = db.prepare(
  `SELECT ${LINE_COLUMNS} FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
   WHERE s.account_id = ? AND l.dedupe_key IN (SELECT value FROM json_each(?)) ORDER BY l.id`
);
// The statement lines of the rows' currencies and amounts: a charge a statement already bills (same day,
// amount, merchant; only the currencies the fuzzy duplicate scan reads), or a payment being planted.
const selStatementLinesOfAmounts = db.prepare(
  `SELECT ${LINE_COLUMNS} FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
   WHERE s.account_id = ? AND s.source_kind != 'listing_open' AND l.installment_flag = 0
     AND l.currency = ? AND l.amount_minor IN (SELECT value FROM json_each(?)) ORDER BY l.id`
);

// The card's payments on file: every `pago_tarjeta` transfer into it, in the currency of the debt it
// paid (the counter leg of a divisas payment).
const selPaymentsIntoCard = db.prepare(
  `SELECT m.id, ${cardCreditedOnSql("m")} AS paid_on, COALESCE(m.counter_currency, m.currency) AS currency,
          CASE WHEN m.counter_currency IS NULL THEN ${minorAmountSql("m.amount_minor", "m.currency")}
               ELSE ${minorAmountSql("m.counter_amount_minor", "m.counter_currency")} END AS amount
   FROM movements m
   WHERE m.to_account_id = ? AND m.account_id IS NULL AND m.flow_kind = ?
   ORDER BY m.id DESC`
);

/**
 * The card's payments on file of the money the rows being planted pay, each row's own left out: a
 * planting writer writes its transfer first, so a row's own payment is the newest of its day.
 */
function otherPaymentsOfPlantedRows(accountId: number, planted: readonly ListingPlanRow[]): ListingPlanPayment[] {
  if (planted.length === 0) return [];
  const onFile = (selPaymentsIntoCard.all(accountId, FLOW_KIND_PAGO_TARJETA) as { id: number; paid_on: string; currency: string; amount: number }[]).map(
    (p) => ({ ...p, own: false })
  );
  const pays = (r: ListingPlanRow, p: { currency: string; amount: number }) => p.currency === r.currency && sameCoin(p.amount, -r.amount, r.currency);
  for (const r of planted) {
    const own = onFile.find((p) => !p.own && p.paid_on === r.date && pays(r, p));
    if (own) own.own = true;
  }
  return onFile
    .filter((p) => !p.own && planted.some((r) => pays(r, p)))
    .map((p) => ({ currency: p.currency, amount: p.amount, paid_on: p.paid_on }));
}

function lineRole(r: LineRow): ListingLineRole {
  if (r.planted_payment) return "planted_payment";
  if (r.prepayment) return "prepayment";
  if (r.amount == null || !(r.amount > 0)) return "credit";
  if (r.planted_charge) return "planted_charge";
  return "charge";
}

/**
 * The planner's input for a listing about to be written into `statements` (`listingStatements`'
 * buckets): `rowsByKey` names each canonical line's listing row by its one-shot key.
 */
export function loadListingLinePlanInput(
  accountId: number,
  statements: readonly CardCanonicalStatement[],
  rowsByKey: ReadonlyMap<string, CcListingLine>,
  opts: {
    windowStartIso: string | null;
    provedCurrencies: ReadonlySet<string>;
    paste: boolean;
    /** False for a writer that never restates a line on file (`ListingLinePlanInput.restates`). */
    restates: boolean;
    /** An annulment undone by hand: only this standing annulment may be re-listed, by this row. */
    relist?: { annulmentId: number; rowKey: string };
  }
): ListingLinePlanInput {
  const rows: ListingPlanRow[] = [];
  for (const statement of statements) {
    const cardGroup = storedStatementColumns(statement).card_group;
    const bucketMonth = parseOpenWebPasteBillingMonth(statement.document);
    if (!bucketMonth) throw new Error(`listing line plan: ${statement.document} is no open bucket`);
    const seen = new Set<string>();
    for (const line of statement.lines) {
      const key = line.document.dedupe_key;
      if (!key) throw new Error(`listing line plan: a line of ${statement.document} has no one-shot key`);
      const listed = rowsByKey.get(key);
      if (!listed) throw new Error(`listing line plan: no listing row has the key «${key}»`);
      const taken = takeBatchDedupeKeys(seen, canonicalLineDedupeKeys(cardGroup, line));
      const date = line.transaction_date ?? line.posting_date;
      if (!date) throw new Error(`listing line plan: row «${key}» has no day`);
      rows.push({
        key,
        keys: taken === "repeat" ? [] : taken,
        statement_key: cardStatementKey(statement),
        bucket_month: bucketMonth,
        currency: line.currency,
        amount: line.amount,
        merchant: line.merchant ?? "",
        date,
        type: listed.cuota_purchase?.kind ?? listingType(null, listed.raw_line),
        role: listed.plan_prepayment ? "prepayment" : line.amount > 0 ? "charge" : "credit",
        repeat: taken === "repeat",
        payment_like: isPaymentLikeCreditMerchant(line.merchant),
      });
    }
  }

  const plantedRows = opts.restates ? [] : rows.filter((r) => r.role === "credit" && r.payment_like);
  const openBillingMonth = billingMonthForManualLedgerPurchase(accountId);
  const pdfClosed = pdfClosedBillingMonthsForAccount(accountId);
  const byId = new Map<number, LineRow>();
  for (const r of selOpenBucketLines.all(accountId) as LineRow[]) byId.set(r.id, r);
  const keys = [...new Set(rows.flatMap((r) => r.keys))];
  if (keys.length > 0) for (const r of selKeyHolders.all(accountId, JSON.stringify(keys)) as LineRow[]) byId.set(r.id, r);
  const scannedAmounts = new Map<string, Set<number>>();
  for (const r of rows) {
    const plantedPayment = !opts.restates && r.role === "credit" && r.payment_like;
    if (!plantedPayment && (!fuzzyDuplicateScanCovers(r.currency) || !(r.amount > 0))) continue;
    // A stored line is a whole coin: an amount between two coins matches none.
    const minor = wholeMinorIn(r.amount, r.currency);
    if (minor == null) continue;
    const set = scannedAmounts.get(r.currency) ?? new Set<number>();
    set.add(minor);
    scannedAmounts.set(r.currency, set);
  }
  for (const [currency, amounts] of scannedAmounts) {
    for (const r of selStatementLinesOfAmounts.all(accountId, currency, JSON.stringify([...amounts])) as LineRow[]) byId.set(r.id, r);
  }

  const lines: ListingPlanFileLine[] = [...byId.values()]
    .sort((a, b) => a.id - b.id)
    .map((r) => {
      const open = r.source_kind === "listing_open";
      const date = purchaseDateIsoFromLine(r.transaction_date, r.posting_date);
      const stale = open && isStaleOpenBucket(r, openBillingMonth, pdfClosed);
      return {
        id: r.id,
        statement_id: r.statement_id,
        // An older paste is a closed document: written as it is, like a statement.
        source: open ? "listing" : "statement",
        bucket_month: open ? parseOpenWebPasteBillingMonth(r.source_pdf) : null,
        in_window: open && !stale && date != null && (opts.windowStartIso == null || date >= opts.windowStartIso),
        dedupe_key: r.dedupe_key,
        currency: r.currency,
        amount: r.amount ?? 0,
        merchant: r.merchant == null ? null : normalizeMerchantText(r.merchant) === "" ? null : r.merchant,
        date,
        type: listingType(r.cuota_purchase_kind, r.raw_line),
        role: lineRole(r),
        under_plan: r.under_plan === 1,
        installment: r.installment_flag === 1,
        planted_payment:
          r.planted_payment && r.pp_currency != null && r.pp_amount != null && r.pp_paid_on != null
            ? { currency: r.pp_currency, amount: r.pp_amount, paid_on: r.pp_paid_on }
            : null,
      };
    });

  return {
    account_id: accountId,
    rows,
    lines,
    plans: listPlansForLineMatching(accountId),
    annulments: listAnnulledPurchases(accountId)
      .filter((a) => opts.relist == null || a.id === opts.relist.annulmentId)
      .map((a) => ({
      id: a.id,
      currency: a.currency,
      amount: a.amount,
      merchant: a.merchant,
      purchase_date: a.purchase_date,
    })),
    proved_currencies: opts.provedCurrencies,
    window_days: MATCH_WINDOWS.feed_mirror.daysAfter,
    planted_window: MATCH_WINDOWS.planted_charge,
    other_payments: otherPaymentsOfPlantedRows(accountId, plantedRows),
    header_payments:
      plantedRows.length === 0
        ? []
        : listCcPaymentEvidenceRows(accountId)
            .filter((e) => e.kind === "header")
            .map((e) => ({ currency: e.currency, amount: e.amount, paid_on: e.pago_iso })),
    paste: opts.paste,
    restates: opts.restates,
    relist: opts.relist ? { row_key: opts.relist.rowKey, annulment_id: opts.relist.annulmentId } : null,
    recurring_pending: opts.restates ? recurringPendingRule() : null,
  };
}
