/**
 * The card lines a statement import removes without handing their identity to another row (no
 * restate or fold): a re-imported line with no pair, a bucket line the statement does not
 * carry and that cannot be annulled, a line two plans could take. Each is described before it goes
 * — its facts and what the user had filed on it — and carried in every statement import's result;
 * what a line still on file answers for once the write is done (a cuota's flow is its whole plan's)
 * is not lost. When something the user filed is, one notification says so, so an unattended nightly
 * import cannot lose it unnoticed.
 */
import { minorAmountSql } from "../moneySql.js";
import type { CardLineFiledAssignment, CardLineRemovedWithoutPair } from "nw-tracker-contracts";
import { db } from "../db.js";
import { insertAppMessage } from "../appMessages.js";
import { statementLineDateIso } from "../ccInstallmentPayBy.js";
import { cardLineFlowIds } from "../flows/cardLineAdoption.js";
import { isAdditionalCardExpenseLine } from "../ccAdditionalCardLine.js";
import { ADDITIONAL_CARD_CC_EXPENSE_SLUG, appFiledCategorySql } from "../ccExpenseCategories.js";

const selLine = db.prepare(
  `SELECT l.id, l.merchant, l.transaction_date, l.posting_date, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.currency FROM cc_statement_lines l WHERE l.id = ?`
);
const has = (sql: string) => {
  const st = db.prepare(sql);
  return (...args: number[]): boolean => st.get(...args) != null;
};
const selCategories = db.prepare(
  `SELECT c.slug FROM flow_categories f LEFT JOIN cc_expense_categories c ON c.id = f.category_id
   WHERE f.flow_id = ? AND NOT ${appFiledCategorySql("f")}`
);
const hasLineCategory = has(`SELECT 1 FROM cc_expense_line_categories WHERE statement_line_id = ? LIMIT 1`);
const selNotes = db.prepare(`SELECT notes FROM flow_notes WHERE flow_id = ? AND notes <> ''`);
const selPlastic = db.prepare(
  `SELECT l.origin_card_last4 AS origin, s.card_last4 AS card
   FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE l.id = ?`
);
const hasBigGroup = has(`SELECT 1 FROM flow_big_groups WHERE flow_id = ? LIMIT 1`);
const hasPieces = has(`SELECT 1 FROM flow_parts WHERE flow_id = ? LIMIT 1`);
const hasLinks = has(
  `SELECT 1 FROM flow_links WHERE flow_id = ?
   UNION ALL SELECT 1 FROM card_refund_links WHERE flow_id = ? OR purchase_flow_id = ? LIMIT 1`
);
const flowHasLinks = (flowId: number): boolean => hasLinks(flowId, flowId, flowId);

/**
 * What the user filed on a card line: on the flow its key's rows answer to, its own flow, its
 * per-line category. What the importer writes is left out: the additional cardholder's automatic
 * «Único» (`additional_card` on a line charged to another plastic than the statement's,
 * `isAdditionalCardExpenseLine`). What carries no mark is counted: a per-line category override (the user's, or one
 * a vendor-catalog change kept), a category or big group copied from a kept twin.
 */
export function cardLineFiledAssignments(lineId: number): CardLineFiledAssignment[] {
  const { keyed, own } = cardLineFlowIds(lineId);
  const filed: CardLineFiledAssignment[] = [];
  const notes = keyed != null ? (selNotes.all(keyed) as { notes: string }[]).map((n) => n.notes) : [];
  const plastic = selPlastic.get(lineId) as { origin: string | null; card: string | null } | undefined;
  const autoAdditionalCard = plastic != null && isAdditionalCardExpenseLine(plastic.origin, plastic.card);
  const categories = keyed != null ? (selCategories.all(keyed) as { slug: string | null }[]) : [];
  const userCategory = categories.some((c) => !(autoAdditionalCard && c.slug === ADDITIONAL_CARD_CC_EXPENSE_SLUG));
  if (userCategory || hasLineCategory(lineId)) filed.push("category");
  if (notes.some((n) => String(n).trim() !== "")) filed.push("note");
  if (keyed != null && hasBigGroup(keyed)) filed.push("big_group");
  if (own != null && hasPieces(own)) filed.push("pieces");
  if ((own != null && flowHasLinks(own)) || (keyed != null && keyed !== own && flowHasLinks(keyed))) filed.push("links");
  return filed;
}

/** What tells, once a described line is gone, whether another holds what was filed on it: the flows it answered to, and its own category. */
const heldBy = new WeakMap<CardLineRemovedWithoutPair, { flows: number[]; lineCategory: number | null }>();
const selLinesOfFlow = db.prepare(`SELECT id FROM cc_statement_lines WHERE flow_id = ?`);
const selLineCategory = db.prepare(`SELECT category_id FROM cc_expense_line_categories WHERE statement_line_id = ?`);
const selCategoryOf = db.prepare(
  `SELECT COALESCE((SELECT category_id FROM cc_expense_line_categories WHERE statement_line_id = @line),
                   (SELECT category_id FROM flow_categories WHERE flow_id = @flow)) AS category_id`
);

/** What was filed on a removed line that no line of its flows holds now. Read after the write. */
function filedAndLost(r: CardLineRemovedWithoutPair): CardLineFiledAssignment[] {
  if (r.filed.length === 0) return r.filed;
  const by = heldBy.get(r);
  if (!by) throw new Error(`removed card line ${r.line_id}: described elsewhere`);
  const bearers = by.flows.flatMap((f) => (selLinesOfFlow.all(f) as { id: number }[]).map((l) => l.id));
  const held = new Set(bearers.flatMap(cardLineFiledAssignments));
  // Its own category is not the flow's: only a line in that same category holds it.
  const categoryHeld = (id: number): boolean =>
    (selCategoryOf.get({ line: id, flow: cardLineFlowIds(id).keyed }) as { category_id: number | null }).category_id === by.lineCategory;
  if (by.lineCategory != null && !bearers.some(categoryHeld)) held.delete("category");
  return r.filed.filter((f) => !held.has(f));
}

/** A line about to be removed without a pair, described while it is still on file. */
export function describeRemovedCardLine(
  lineId: number,
  reason: CardLineRemovedWithoutPair["reason"],
  ambiguity: CardLineRemovedWithoutPair["ambiguity"]
): CardLineRemovedWithoutPair {
  const l = selLine.get(lineId) as
    | { id: number; merchant: string | null; transaction_date: string | null; posting_date: string | null; amount: number; currency: string }
    | undefined;
  if (!l) throw new Error(`removed card line ${lineId}: not on file`);
  const removed: CardLineRemovedWithoutPair = {
    line_id: l.id,
    merchant: l.merchant,
    date: statementLineDateIso(l),
    amount: l.amount,
    currency: l.currency,
    reason,
    ambiguity,
    filed: cardLineFiledAssignments(lineId),
  };
  const { keyed, own } = cardLineFlowIds(lineId);
  heldBy.set(removed, {
    flows: [...new Set([keyed, own].filter((f) => f != null))],
    lineCategory: (selLineCategory.get(lineId) as { category_id: number } | undefined)?.category_id ?? null,
  });
  return removed;
}

/** What each reason says to a person, in the notification. */
const REASON_TEXT: Record<CardLineRemovedWithoutPair["reason"], string> = {
  replaced_statement_line_gone: "the statement imported again no longer prints it",
  settled_by_statement: "the statement of its month bills it as another line",
  not_annullable: "the statement does not carry it, and it cannot be kept as an annulled purchase",
  payment_not_on_statement: "a payment to the card that the statement does not carry",
  payment_in_statement_header: "the statement states this payment in its summary, not as a line",
  covered_by_plan: "it belongs to a purchase in cuotas",
  another_shape: "the statement prints it in another form",
};

/** One report line per removed line, as the importers print them. */
export function removedCardLineReport(r: CardLineRemovedWithoutPair): string {
  return (
    `removed without a pair: line ${r.line_id} «${r.merchant ?? "?"}» ${r.date ?? "?"} ${r.amount} ${r.currency} — ${r.reason}` +
    (r.ambiguity ? ` (${r.ambiguity.replace(/_/g, " ")})` : "") +
    (r.filed.length > 0 ? `; lost what was filed: ${r.filed.join(", ")}` : "; nothing filed on it")
  );
}

export const REMOVED_WITH_FILED_TITLE = "Card lines removed with what was filed on them";

/**
 * Once the write is done: each line's `filed` keeps what was really lost, and one notification names
 * the lines that lost something; none when nothing was.
 */
export function notifyRemovedCardLinesWithFiled(accountId: number, removed: readonly CardLineRemovedWithoutPair[]): void {
  for (const r of removed) r.filed = filedAndLost(r);
  const filed = removed.filter((r) => r.filed.length > 0);
  if (filed.length === 0) return;
  const lines = filed.map(
    (r) =>
      `«${r.merchant ?? "?"}» of ${r.date ?? "?"} (${r.amount} ${r.currency}): ${r.filed.join(", ")} — ${REASON_TEXT[r.reason]}` +
      (r.ambiguity ? ` (${r.ambiguity.replace(/_/g, " ")})` : "")
  );
  insertAppMessage(
    "notification",
    REMOVED_WITH_FILED_TITLE,
    `A statement import on card account ${accountId} removed ${filed.length} line(s) no other row could take over, ` +
      `and with them what was filed on them:\n${lines.join("\n")}`
  );
}
