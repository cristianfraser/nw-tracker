/**
 * The user's side of annulled card purchases (`ccAnnulledPurchases.ts`): marking an open-bucket
 * purchase as annulled by the bank, and undoing a manual mark. Both are card-line writes through the
 * funnel, so the owed walk, billing balances and valuations re-sync from the dates they touch.
 */
import { chileCalendarTodayYmd } from "./chileDate.js";
import { InputError } from "./inputError.js";
import { db } from "./db.js";
import { isListingSourceKind } from "./ccStatementSourceKind.js";
import { normalizeTransactionDateIso } from "./ccInstallmentPayBy.js";
import { planOfConvertedLine } from "./cards/purchases.js";
import { deleteManualCcInstallmentPurchase } from "./ccInstallmentManual.js";
import { resolveCcExpensePurchaseKey } from "./ccExpenseCategories.js";
import { applyLinePlan, cardLineWrite, insertLines } from "./cards/lineWrites.js";
import { adoptFlow, flowExists, rowFlowId } from "./flows/flowAdoption.js";
import { flowArrival, maxFirstSeenSeq, setFlowArrival } from "./flows/flowFirstSeen.js";
import { webPasteLineDedupeKey, type CcListingLine } from "./ccWebPasteParse.js";
import { creditCardMasterMetaForAccount } from "./ccWebPasteParse.js";
import { ccCardRegistry } from "./ccCardRegistry.js";
import {
  annulOpenBucketLines,
  annulledPurchaseById,
  deleteAnnulledPurchase,
  listAnnulledPurchases,
  type CcAnnulledPurchase,
} from "./ccAnnulledPurchases.js";

/** A request the current state forbids (the bank's evidence decided the annulment): 409. */
export class AnnulmentConflictError extends Error {}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Marks an open-bucket one-shot charge as annulled by the bank on `annulledOn` (basis `manual`). */
export function markAnnulledPurchaseManually(accountId: number, lineId: number, annulledOn: string): CcAnnulledPurchase {
  if (!ISO_DAY.test(annulledOn)) throw new InputError("annulled_on must be an ISO day (YYYY-MM-DD)");
  if (annulledOn > chileCalendarTodayYmd()) throw new InputError("annulled_on cannot be after today");
  const line = db
    .prepare(
      `SELECT l.id, l.transaction_date, l.posting_date, l.amount, l.installment_flag, s.account_id, s.source_kind,
              EXISTS (SELECT 1 FROM cc_installment_purchases p WHERE p.flow_id = l.flow_id) AS under_plan
       FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE l.id = ?`
    )
    .get(lineId) as
    | {
        id: number;
        transaction_date: string | null;
        posting_date: string | null;
        amount: number | null;
        installment_flag: number;
        account_id: number;
        source_kind: string;
        under_plan: 0 | 1;
      }
    | undefined;
  if (!line) throw new InputError("statement line not found");
  if (line.account_id !== accountId) throw new InputError("statement line not on this account");
  if (!isListingSourceKind(line.source_kind)) throw new InputError("only lines of an open listing bucket can be annulled");
  if (line.installment_flag) throw new InputError("a cuota line cannot be annulled");
  // A line converted to cuotas is its plan's purchase: the bank voiding it voids the plan too, so a
  // hand-made plan is undone in the same write; a plan a statement owns is the bank's, not voidable here.
  const convertedInto = line.under_plan ? planOfConvertedLine(lineId) : null;
  if (line.under_plan && convertedInto == null) {
    throw new InputError("a purchase in cuotas a statement billed cannot be annulled");
  }
  if (line.amount == null || !(line.amount > 0)) throw new InputError("only a charge can be annulled");
  const purchaseDate =
    normalizeTransactionDateIso(line.transaction_date ?? "") ?? normalizeTransactionDateIso(line.posting_date ?? "");
  if (!purchaseDate) throw new InputError("the line has no readable purchase date");
  if (annulledOn < purchaseDate) throw new InputError(`annulled_on cannot be before the purchase day ${purchaseDate}`);
  const key = resolveCcExpensePurchaseKey(lineId);
  if (listAnnulledPurchases(accountId).some((a) => a.purchase_key === key)) {
    throw new InputError("this purchase is already annulled");
  }

  return cardLineWrite(accountId, `annulling statement line ${lineId}`, () => {
    if (convertedInto != null) deleteManualCcInstallmentPurchase(accountId, convertedInto, { bankVoided: true });
    const { plan, annulled } = annulOpenBucketLines(accountId, [lineId], { annulledOn, basis: "manual", evidence: null });
    applyLinePlan(accountId, `annulling statement line ${lineId}`, plan);
    return annulled[0]!;
  });
}

/**
 * Undoes a manual annulment: the purchase is listed again in the open bucket through the listing line
 * planner, the path a paste takes (`insertLines` with `relistAnnulment`): the annulment is the
 * purchase of its own row (`row_key`, pass 1b, before any fuzzy pass), so the row is written as a new line under the annulment's key —
 * its expense key (and with it category, note, big group and receipt) the one the row stored — and
 * the line takes the annulment's flow, arrival among it; then the annulment goes. A `#dupN` twin is
 * re-listed with its N siblings, which stand on their lines on file (`held_by_line`: nothing restated).
 */
export function undoManualAnnulledPurchase(accountId: number, annulId: number): void {
  const row = annulledPurchaseById(annulId);
  if (!row || row.account_id !== accountId) throw new InputError("annulled purchase not found on this account");
  if (row.basis !== "manual") {
    throw new AnnulmentConflictError(`the annulment was decided by the bank's evidence (${row.basis}) and cannot be undone by hand`);
  }
  if (row.currency !== "clp" && row.currency !== "usd") throw new InputError(`cannot re-list a ${row.currency} purchase`); // convention-ok: the bank's web table is in pesos or dollars only
  const currency = row.currency;
  const { cardGroup } = creditCardMasterMetaForAccount(accountId);
  const line: CcListingLine = {
    transaction_date: row.purchase_date,
    merchant: row.merchant,
    currency,
    amount: row.amount,
    raw_line: row.merchant,
    ...(row.origin_card_last4 && ccCardRegistry().additional_card_last4s.includes(row.origin_card_last4) ? { holder: "additional" as const } : {}),
  };
  const base = webPasteLineDedupeKey(cardGroup, line);
  const dup = row.dedupe_key && row.dedupe_key.startsWith(`${base}#dup`) ? Number(row.dedupe_key.slice(base.length + 4)) : 0;
  if (row.dedupe_key && row.dedupe_key !== base && !(dup > 0)) {
    throw new Error(`annulled purchase ${annulId}: stored dedupe key «${row.dedupe_key}» does not derive from its line`);
  }

  cardLineWrite(accountId, `undoing annulled purchase ${annulId}`, () => {
    const stampsSinceSeq = maxFirstSeenSeq();
    const wanted = row.dedupe_key ?? base;
    const res = insertLines(accountId, { lines: Array.from({ length: dup + 1 }, () => ({ ...line })), errors: [] }, "cc_web_paste", {
      relistAnnulment: { id: annulId, rowKey: wanted },
    });
    const outcome = res.listing_plan_outcomes.find((o) => o.row_key === wanted);
    const lineId = res.row_line_ids[wanted];
    if (outcome?.kind !== "insert" || outcome.annulment_id !== annulId || lineId == null) {
      throw new Error(
        `annulled purchase ${annulId}: the listing planner did not re-list it as its own line (${outcome ? JSON.stringify(outcome) : "no outcome"}) — ` +
          `another line on file stands for its row`
      );
    }
    const back = [{ id: lineId }];
    const key = resolveCcExpensePurchaseKey(back[0]!.id);
    if (key !== row.purchase_key) {
      throw new Error(`annulled purchase ${annulId}: the re-listed line's expense key «${key}» differs from the stored «${row.purchase_key}»`);
    }
    // The re-listed line is the purchase the app first saw: it takes the annulment's flow (its arrival among it).
    const arriving = rowFlowId("cc_statement_lines", back[0]!.id);
    if (flowExists(row.flow_id) && arriving != null && arriving !== row.flow_id) {
      adoptFlow({ survivor: row.flow_id, arriving }, { prefer: "survivor", key, previousKey: row.purchase_key });
    } else if (!flowExists(row.flow_id) && arriving != null) {
      // An annulment whose flow is gone (recorded before migration 380 held it): the purchase was on
      // file before, so the stamp the re-listing wrote goes (`settleRelistedAnnulments`, the same rule).
      const arrival = flowArrival(arriving);
      if (arrival.kind === "stamped" && arrival.stamp.seq != null && arrival.stamp.seq > stampsSinceSeq) {
        setFlowArrival(arriving, { kind: "before_stamps" });
      }
    }
    // Last: the line holds the purchase's flow now.
    deleteAnnulledPurchase(annulId);
  });
}
