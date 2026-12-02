import { putFlowCategory } from "./flows/flowCategories.js";
import {
  findOneShotLinesOfPlan,
  findPlanForOneShotLine,
  merchantsMatchForCrossDedupe,
  oneShotLinesSupersededByPlans,
  purchaseDateIsoFromLine,
} from "./cards/purchases.js";
import { db } from "./db.js";
import { compareArrival, flowArrival, recordCardLineFlowFirstSeen } from "./flows/flowFirstSeen.js";
import { ensureFlowForKey, flowIdForKey, mergeFlowInto } from "./flows/flowIdentity.js";
import { WHOLE_FLOW_PIECE } from "./flows/flowKeyedAssignments.js";
import { keepEvidenceAsHistory } from "./flows/flowEvidence.js";
import { insertAppMessage } from "./appMessages.js";
import {
  foldCardLineFlowInto,
  insertStoredCardLine,
  restateCardLineRow,
  storedDocumentLine,
  takeBackRetiredCardLineFlows,
} from "./cards/lineRowWrites.js";
import type { RetiredCardLineAdoption } from "./flows/flowAdoption.js";
import {
  isGenericTransferMerchantKey,
  normalizeCcExpenseMerchantKey,
  planPurchaseKey,
} from "./ccExpenseCategories.js";
import { generalRuleCategoryIdReaching, hasGeneralRule, setExpenseCategoryRule } from "./expenseCategoryRules.js";
import { purchaseAmountsMatch } from "./matching/installmentAmount.js";
import { normalizeTransactionDateIso } from "./ccInstallmentPayBy.js";
import { adoptReplacingCardLines, type CardLineAdoptionResult } from "./flows/cardLineAdoption.js";
import { noteCardLineEvidence, noteCardLineWritten, requireCardLineSession, type CardLinePlan } from "./cards/lineWriteSession.js";
import { isHomeCurrency } from "nw-tracker-contracts/dto/apiConstants";

export const selLineCategory = db.prepare<[number]>(
  `SELECT category_id FROM cc_expense_line_categories WHERE statement_line_id = ?`
);

export const upsertUniqueCat = {
  run: (account: number, key: string | null, category: number | null) => {
    if (key == null) throw new Error(`account ${account}: a plan with no expense key`);
    return putFlowCategory(account, key, category, "keep");
  },
};

export { purchaseAmountsMatch };

export function shouldSkipOneShotStatementImport(
  accountId: number,
  merchant: string | null,
  purchaseDateIso: string | null,
  amount: number,
  /** The line's currency: only a plan in it stands for the line. */
  currency: string
): boolean {
  return findPlanForOneShotLine(accountId, merchant, purchaseDateIso, amount, currency) != null;
}

const dbOneShotCandidates = db.prepare<[number, string, number]>(
  `SELECT l.id, l.merchant, l.transaction_date, l.posting_date
   FROM cc_statement_lines l
   JOIN cc_statements s ON s.id = l.statement_id
   WHERE s.account_id = ? AND l.installment_flag = 0 AND l.currency = ? AND l.amount = ?`
);

/**
 * The currencies the truncated-merchant fuzzy scan reads: peso lines only (the national
 * listings' cut merchant names, which it catches); a line in any other currency is never a fuzzy
 * duplicate.
 */
export function fuzzyDuplicateScanCovers(currency: string): boolean {
  return isHomeCurrency(currency);
}

/**
 * Returns true when an existing one-shot line has the same date, the same amount in the same
 * currency ({@link fuzzyDuplicateScanCovers}), and a
 * fuzzy-matching merchant — catches re-imports where the bank truncated the merchant name.
 * `excludeLineIds`: the lines this import has written into the same statement. Two lines one
 * statement prints are two charges, so a line written from it a moment ago is never the same
 * purchase: «CASTANO 890» and «CASTANO LAS CONDES 890» of 08/09/2017 are both on the 22/09/2017
 * ·0274 statement, which only adds up with both. A line already on file (a re-import of the
 * statement) still counts.
 */
export function oneShotLineFuzzyMatchExists(
  accountId: number,
  merchant: string | null,
  purchaseDateIso: string | null,
  amount: number,
  currency: string,
  opts?: { excludeLineIds?: ReadonlySet<number> }
): boolean {
  return oneShotLineFuzzyMatchId(accountId, merchant, purchaseDateIso, amount, currency, opts) != null;
}

/**
 * {@link oneShotLineFuzzyMatchExists}, returning the matched line's id so the caller can claim it
 * (one stored line stands for at most one incoming row): `excludeLineIds` also carries the lines
 * already claimed or held by another row's exact key.
 */
export function oneShotLineFuzzyMatchId(
  accountId: number,
  merchant: string | null,
  purchaseDateIso: string | null,
  amount: number,
  currency: string,
  opts?: { excludeLineIds?: ReadonlySet<number> }
): number | null {
  if (!purchaseDateIso || !fuzzyDuplicateScanCovers(currency) || amount <= 0) return null;
  const rows = dbOneShotCandidates.all(accountId, currency, amount) as {
    id: number;
    merchant: string | null;
    transaction_date: string | null;
    posting_date: string | null;
  }[];
  return oneShotFuzzyMatchAmong(rows, merchant, purchaseDateIso, opts?.excludeLineIds)?.id ?? null;
}

/**
 * The first of `candidates` (one-shot lines of the same amount and currency, in id order) that is the same
 * purchase by {@link oneShotLineFuzzyMatchExists}'s rule: the same purchase day and a fuzzy-matching
 * merchant. Pure.
 */
export function oneShotFuzzyMatchAmong<L extends { id: number; merchant: string | null; transaction_date: string | null; posting_date: string | null }>(
  candidates: readonly L[],
  merchant: string | null,
  purchaseDateIso: string,
  excludeLineIds?: ReadonlySet<number>
): L | null {
  for (const row of candidates) {
    if (excludeLineIds?.has(row.id)) continue;
    const rowDateIso = purchaseDateIsoFromLine(row.transaction_date, row.posting_date);
    if (rowDateIso !== purchaseDateIso) continue;
    if (merchantsMatchForCrossDedupe(row.merchant, merchant)) return row;
  }
  return null;
}

const delLines = db.prepare(`DELETE FROM cc_statement_lines WHERE id = ?`);

/**
 * Earliest transaction date among these lines — read BEFORE deleting them. Removing evidence
 * changes past balances just as adding it does, so the stamps written after that date are
 * contradicted too.
 */
export function earliestTransactionDateForLineIds(lineIds: number[]): string | null {
  let out: string | null = null;
  const sel = db.prepare(`SELECT transaction_date FROM cc_statement_lines WHERE id = ?`);
  for (const id of lineIds) {
    const row = sel.get(id) as { transaction_date: string | null } | undefined;
    const iso = normalizeTransactionDateIso(row?.transaction_date ?? null);
    if (iso && (out == null || iso < out)) out = iso;
  }
  return out;
}

/**
 * The funnel's one plan step (`cards/lineWrites.ts`): only inside a card-line write on the
 * account. Reads the evidence date of the lines it deletes BEFORE deleting (afterwards the rows are
 * gone) and notes it, so the write re-syncs the valuations from it; a restated line notes both its
 * old and its new day, an inserted line its day. In order: restates each line a document line
 * restates in place (`cards/lineRowWrites.ts`; a merchant rule follows a new merchant name), inserts
 * the document lines (stamped in the plan's order when they are new movements), folds each line
 * into its kept line (its flow, its category override and merchant rule follow), carries each
 * replaced line's expense assignments onto the line that replaces it, folds each superseded line's
 * flow into its plan's ({@link foldLineFlowOntoPlan}), deletes (the deleted and the folded lines). Throws when a line is not
 * on the account. Returns the lines deleted.
 */
const selLineFlow = db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`);

/** How a refused merge would have joined two flows. */
export type RefusedPlanMergeKind = "carry" | "fold" | "fold_onto_plan";

/**
 * A merge refused because it would put two cuota plans on one flow: the from line stays, unmerged.
 * `to_line_id` is the line it would have joined (null for a fold onto a plan), `to_plan_id` the plan
 * it would have joined (fold onto a plan only); `plan_ids` every plan the merge would have united.
 */
export type RefusedPlanMerge = {
  kind: RefusedPlanMergeKind;
  from_line_id: number;
  to_line_id: number | null;
  to_plan_id: number | null;
  plan_ids: number[];
};

const selPlanOfFlow = db.prepare(`SELECT id FROM cc_installment_purchases WHERE flow_id = ? ORDER BY id`);

/**
 * One check over every way a plan puts a line's flow into another's: `carry`, `fold` and
 * `foldOntoPlans`. A merge whose from line's flow holds a cuota plan (`cc_installment_purchases.flow_id`)
 * is refused when its target (a line whose flow holds another plan, or the plan a fold names) is a
 * different plan, or when two such merges land on one target line with different plans: either
 * would leave one flow holding two plans and a line bare. A refused merge is dropped from the plan
 * and so is every other entry (delete, carry, fold, fold onto a plan) of its from line: the line
 * stays whole, reported.
 */
function refusePlanMerges(plan: CardLinePlan): {
  carry: CardLinePlan["carry"];
  fold: NonNullable<CardLinePlan["fold"]>;
  foldOntoPlans: NonNullable<CardLinePlan["foldOntoPlans"]>;
  refused: RefusedPlanMerge[];
} {
  const carry = plan.carry;
  const fold = plan.fold ?? [];
  const foldOntoPlans = plan.foldOntoPlans ?? [];
  const plansOfLine = (lineId: number): number[] => {
    const flowId = (selLineFlow.get(lineId) as { flow_id: number | null } | undefined)?.flow_id;
    return flowId == null ? [] : (selPlanOfFlow.all(flowId) as { id: number }[]).map((r) => r.id);
  };
  type Merge = { kind: RefusedPlanMergeKind; from: number; toLine: number | null; toPlan: number | null };
  const merges: Merge[] = [
    ...carry.map((c) => ({ kind: "carry" as const, from: c.fromLineId, toLine: c.toLineId, toPlan: null })),
    ...fold.map((f) => ({ kind: "fold" as const, from: f.fromLineId, toLine: f.intoLineId, toPlan: null })),
    ...foldOntoPlans.map((f) => ({ kind: "fold_onto_plan" as const, from: f.fromLineId, toLine: null, toPlan: f.planId })),
  ];
  const refusedPlans = new Map<Merge, number[]>();
  const landingOnLine = new Map<number, { merge: Merge; plans: number[] }[]>();
  for (const m of merges) {
    const fromPlans = plansOfLine(m.from);
    if (fromPlans.length === 0) continue;
    const toPlans = m.toPlan != null ? [m.toPlan] : plansOfLine(m.toLine!);
    const others = toPlans.filter((p) => !fromPlans.includes(p));
    if (others.length > 0) {
      refusedPlans.set(m, [...new Set([...fromPlans, ...others])]);
      continue;
    }
    if (m.toLine == null) continue;
    const list = landingOnLine.get(m.toLine) ?? [];
    list.push({ merge: m, plans: fromPlans });
    landingOnLine.set(m.toLine, list);
  }
  for (const list of landingOnLine.values()) {
    const distinct = new Set(list.flatMap((l) => l.plans));
    if (list.length < 2 || distinct.size < 2) continue;
    for (const l of list) refusedPlans.set(l.merge, [...distinct]);
  }
  const refused: RefusedPlanMerge[] = [...refusedPlans].map(([m, plan_ids]) => ({
    kind: m.kind,
    from_line_id: m.from,
    to_line_id: m.toLine,
    to_plan_id: m.toPlan,
    plan_ids,
  }));
  const refusedFrom = new Set(refused.map((r) => r.from_line_id));
  return {
    carry: carry.filter((c) => !refusedFrom.has(c.fromLineId)),
    fold: fold.filter((f) => !refusedFrom.has(f.fromLineId)),
    foldOntoPlans: foldOntoPlans.filter((f) => !refusedFrom.has(f.fromLineId)),
    refused,
  };
}

export const PLAN_MERGE_REFUSED_TITLE = "Card line merge refused";

const selLineLabel = db.prepare(`SELECT merchant, transaction_date, posting_date, amount, currency FROM cc_statement_lines WHERE id = ?`);

function lineLabel(lineId: number): string {
  const l = selLineLabel.get(lineId) as
    | { merchant: string | null; transaction_date: string | null; posting_date: string | null; amount: number | null; currency: string }
    | undefined;
  return l ? `line ${lineId} «${l.merchant ?? "?"}» of ${l.transaction_date ?? l.posting_date ?? "?"} (${l.amount} ${l.currency})` : `line ${lineId}`;
}

/** One notification for the merges one write refused (none when it refused nothing). */
function notifyRefusedPlanMerges(accountId: number, refused: readonly RefusedPlanMerge[]): void {
  if (refused.length === 0) return;
  const lines = refused.map(
    (r) =>
      `${lineLabel(r.from_line_id)} ${r.kind === "fold_onto_plan" ? `onto plan ${r.to_plan_id}` : `${r.kind === "fold" ? "folded" : "carried"} into ${lineLabel(r.to_line_id!)}`}` +
      ` — would unite cuota plans ${r.plan_ids.join(", ")}`
  );
  insertAppMessage(
    "notification",
    PLAN_MERGE_REFUSED_TITLE,
    `A card-line write on card account ${accountId} refused ${refused.length} merge(s) that would have put two cuota plans on one flow; ` +
      `the lines stay as they were:\n${lines.join("\n")}`
  );
}

export function applyCardLinePlan(accountId: number, plan: CardLinePlan): number {
  return applyCardLinePlanDetailed(accountId, plan).deleted;
}

/** {@link applyCardLinePlan}, also returning the ids of the lines it inserted (in the plan's order). */
export function applyCardLinePlanDetailed(
  accountId: number,
  plan: CardLinePlan
): {
  deleted: number;
  inserted: number[];
  pieces_dropped: CardLinePiecesDropped[];
  retired_flows_taken_back: RetiredCardLineAdoption[];
  refused_plan_merges: RefusedPlanMerge[];
} {
  requireCardLineSession(accountId, "a line delete");
  const restates = plan.restate ?? [];
  const inserts = plan.insert ?? [];
  const { carry, fold: folds, foldOntoPlans, refused: refused_plan_merges } = refusePlanMerges(plan);
  const refusedFrom = new Set(refused_plan_merges.map((r) => r.from_line_id));
  const ids = [...new Set([...plan.deleteLineIds, ...folds.map((f) => f.fromLineId)])].filter((id) => !refusedFrom.has(id));
  notifyRefusedPlanMerges(accountId, refused_plan_merges);
  if (ids.length === 0 && carry.length === 0 && restates.length === 0 && inserts.length === 0 && foldOntoPlans.length === 0) {
    return { deleted: 0, inserted: [], pieces_dropped: [], retired_flows_taken_back: [], refused_plan_merges };
  }
  if (ids.length > 0) {
    const owners = db
      .prepare(
        `SELECT l.id, s.account_id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
         WHERE l.id IN (${ids.map(() => "?").join(",")})`
      )
      .all(...ids) as { id: number; account_id: number }[];
    const foreign = owners.filter((o) => o.account_id !== accountId).map((o) => o.id);
    if (foreign.length > 0) {
      throw new Error(`card line write on account ${accountId}: lines ${foreign.join(", ")} are on another card`);
    }
  }
  if (ids.length > 0 || carry.length > 0) noteCardLineEvidence(accountId, earliestTransactionDateForLineIds(ids));
  // Restates: the row stays and takes the document line; evidence moved on both its old and new day.
  for (const r of restates) {
    const row = storedDocumentLine(r.statementId, r.statement, r.line, r.dedupeKey, `restate of card line ${r.lineId}`);
    const { before, changed, moneyOrDayChanged } = restateCardLineRow(r.lineId, accountId, row);
    if (!changed) continue;
    if (moneyOrDayChanged) {
      noteCardLineEvidence(accountId, normalizeTransactionDateIso(before.transaction_date) ?? normalizeTransactionDateIso(before.posting_date));
      noteCardLineEvidence(accountId, r.line.transaction_date ?? r.line.posting_date);
    } else {
      noteCardLineWritten(accountId);
    }
    carryMerchantRule(accountId, before.merchant, row.merchant as string | null);
  }
  // Inserts, stamped in the plan's order (a statement prints oldest first).
  const inserted: number[] = [];
  const stamped: number[] = [];
  for (const i of inserts) {
    const id = insertStoredCardLine(storedDocumentLine(i.statementId, i.statement, i.line, i.dedupeKey, `card line insert (${i.statement.document})`));
    inserted.push(id);
    if (i.stamp) stamped.push(id);
    noteCardLineEvidence(accountId, i.line.transaction_date ?? i.line.posting_date);
  }
  for (const id of stamped) recordCardLineFlowFirstSeen(id);
  // A new arrival that is an earlier incarnation of a line this card deleted takes its retired flow
  // back (after its stamp: the older arrival stays). An unstamped insert is no new arrival (a
  // statement's cuota line, a billed annulment, which takes the annulment's flow itself).
  const retired_flows_taken_back = takeBackRetiredCardLineFlows(stamped);
  // Folds: the flow into the kept line's, then what names the line by id outside the flow.
  const lineCategory = db.prepare(`SELECT category_id FROM cc_expense_line_categories WHERE statement_line_id = ?`);
  for (const f of folds) {
    const from = (db.prepare(`SELECT merchant FROM cc_statement_lines WHERE id = ?`).get(f.fromLineId) as { merchant: string | null } | undefined);
    const into = (db.prepare(`SELECT merchant FROM cc_statement_lines WHERE id = ?`).get(f.intoLineId) as { merchant: string | null } | undefined);
    if (!from || !into) throw new Error(`card line fold ${f.fromLineId} → ${f.intoLineId}: a line is gone`);
    foldCardLineFlowInto(f.fromLineId, f.intoLineId, accountId);
    const cat = lineCategory.get(f.fromLineId) as { category_id: number } | undefined;
    if (cat && lineCategory.get(f.intoLineId) == null) {
      db.prepare(`INSERT INTO cc_expense_line_categories (statement_line_id, category_id) VALUES (?, ?)`).run(f.intoLineId, cat.category_id);
    }
    carryMerchantRule(accountId, from.merchant, into.merchant);
  }
  replaceCardLines(carry);
  const pieces_dropped: CardLinePiecesDropped[] = [];
  for (const a of foldOntoPlans) {
    const dropped = foldLineFlowOntoPlan(accountId, a.fromLineId, a.planId);
    if (dropped) pieces_dropped.push(dropped);
  }
  let n = 0;
  for (const id of ids) n += delLines.run(id).changes;
  return { deleted: n, inserted, pieces_dropped, retired_flows_taken_back, refused_plan_merges };
}

export type CcCrossImportDedupePlan = CardLinePlan & { removed_line_ids: number[] };

const selPlanForKey = db.prepare(
  `SELECT id, flow_id, source, twin_index, purchase_date, total_amount, currency, cuotas_totales, merchant FROM cc_installment_purchases WHERE id = ? AND account_id = ?`
);
const selFlowHasParts = db.prepare(`SELECT 1 FROM flow_parts WHERE flow_id = ? LIMIT 1`);

/** The expense key a plan's lines carry (its «Total» line and its cuota lines): {@link planPurchaseKey}. */
export function planExpenseKey(
  accountId: number,
  plan: {
    id: number;
    source: string;
    twin_index: number;
    purchase_date: string;
    cuotas_totales: number;
    total_amount: number;
    currency: string;
    merchant: string | null;
  }
): string | null {
  return planPurchaseKey(accountId, plan);
}

/** Pieces a line carried when its cuota plan replaced it: dropped, and reported. */
export type CardLinePiecesDropped = {
  line_id: number;
  plan_id: number;
  merchant: string | null;
  /** The line's purchase day as stored (dd/mm/yyyy). */
  transaction_date: string | null;
  amount: number;
  currency: string;
  /** Each piece's amount, in the line's currency. */
  pieces: number[];
};

const PIECES_DROPPED_TITLE = "Card line pieces dropped";

/**
 * A line's pieces go when its cuota plan replaces it: they split one charge by day and category, a
 * plan bills by cuota, and the plan's cuota lines would read pieces of the plan's flow as pieces of
 * each cuota. The piece-level rows (a piece's category, note, big group, link) go with them. An
 * unattended import must not stall on it, so the plan is written, everything else folds, and the
 * drop is reported (the import result and a notification, so the user can split the plan's
 * purchase again). The two user-driven paths refuse instead ({@link cardLineHasPieces}).
 */
function dropLinePieces(lineFlow: number, lineId: number, planId: number): CardLinePiecesDropped | null {
  const pieces = db.prepare(`SELECT amount FROM flow_parts WHERE flow_id = ? AND kind = 'piece' ORDER BY seq`).all(lineFlow) as { amount: number }[];
  if (pieces.length === 0 && selFlowHasParts.get(lineFlow) == null) return null;
  const line = db
    .prepare(`SELECT merchant, transaction_date, posting_date, amount, currency FROM cc_statement_lines WHERE id = ?`)
    .get(lineId) as { merchant: string | null; transaction_date: string | null; posting_date: string | null; amount: number; currency: string };
  db.prepare(`DELETE FROM flow_parts WHERE flow_id = ?`).run(lineFlow);
  for (const table of ["flow_categories", "flow_notes", "flow_big_groups", "flow_links", "flow_link_rejections"]) {
    const hasPiece = (db.prepare(`SELECT 1 FROM pragma_table_info(?) WHERE name = 'piece_seq'`).get(table) as unknown) != null;
    if (hasPiece) db.prepare(`DELETE FROM ${table} WHERE flow_id = ? AND piece_seq <> ?`).run(lineFlow, WHOLE_FLOW_PIECE);
  }
  const dropped: CardLinePiecesDropped = {
    line_id: lineId,
    plan_id: planId,
    merchant: line.merchant,
    transaction_date: line.transaction_date ?? line.posting_date,
    amount: line.amount,
    currency: line.currency,
    pieces: pieces.map((p) => p.amount),
  };
  insertAppMessage(
    "notification",
    PIECES_DROPPED_TITLE,
    `«${dropped.merchant ?? "?"}» of ${dropped.transaction_date ?? "?"} (${dropped.amount} ${dropped.currency}) is now a cuota plan, ` +
      `which takes no pieces: its pieces (${dropped.pieces.join(", ")}) were removed. Its category, note and big group moved to the plan.`
  );
  return dropped;
}

/**
 * A one-shot line its cuota plan replaces (the purchase listed before its plan existed) hands the
 * plan its whole flow before the line goes: the arrival, the «Único» category, the note, the big
 * group, the links (`mergeFlowInto`). The plan's side is the flow its lines are read by: the flow
 * that answers to the plan's `installment-h:` key, found or made by the one function that owns
 * that choice (`ensureFlowForKey`: the key's rows on flows of their own — the plan, its cuota lines
 * — join one of them). The expense lines and «Últimos movimientos» read a plan row through that
 * flow (`withExpenseLineFlowIds`: the key first). A plan row still on a flow of its own (a twin plan
 * written after its key had a flow) joins the key's flow, so the plan is read and remembered
 * (`withTakenRenderings`) on one flow. A plan with no key (no merchant to key it) keeps its own
 * flow: only the arrival is readable there.
 *
 * On a conflict the earlier arrival's assignments win (ties: the plan's), the fold rule of every
 * other path: what the user filed first was filed on the purchase as they first saw it. A plan
 * written new is stamped now, so a listed line's assignments win over it; a plan on file before the
 * line (a hand-entered plan whose purchase a late listing repeats) keeps its own. Several lines of
 * one plan (a pre-authorisation listed twice) fold one by one, so the earliest of them all wins and
 * the older arrival stays whatever the order.
 *
 * Pieces are dropped and reported ({@link dropLinePieces}). The line's per-line category override
 * (keyed by line id, so it would cascade away with the line) becomes the plan's «Único» row when the
 * plan has none — after the fold, so an «Único» row the line carried (which outranks its override)
 * is the one that stays. Call before deleting the line.
 *
 * A line converted to cuotas (`lineStays`) folds the same way but stays on file under its plan
 * (the one-shot line on its flow): the line row moves onto the plan's flow with everything filed on it, so the
 * purchase is one flow whichever way its plan arrived, and deleting the plan leaves the line with
 * what was filed on that flow. Its listing evidence stays live (the row is still there).
 */
export function foldLineFlowOntoPlan(
  accountId: number,
  lineId: number,
  planId: number,
  opts?: { lineStays?: boolean }
): CardLinePiecesDropped | null {
  const planRow = () =>
    selPlanForKey.get(planId, accountId) as
      | { id: number; flow_id: number | null; source: string; twin_index: number; purchase_date: string; total_amount: number; currency: string; cuotas_totales: number; merchant: string | null }
      | undefined;
  const plan = planRow();
  if (!plan) throw new Error(`card line ${lineId}: plan ${planId} is not on account ${accountId}`);
  const lineFlow = (selLineFlow.get(lineId) as { flow_id: number | null } | undefined)?.flow_id;
  if (lineFlow == null || plan.flow_id == null) throw new Error(`line ${lineId} / plan ${planId}: no flow`);
  const dropped = dropLinePieces(lineFlow, lineId, planId);
  const key = planExpenseKey(accountId, plan);
  let target = plan.flow_id;
  if (key != null) {
    target = flowIdForKey(key) ?? ensureFlowForKey(key);
    const planFlow = planRow()!.flow_id!;
    const planFlowKeyed = (db.prepare(`SELECT legacy_key FROM flows WHERE id = ?`).get(planFlow) as { legacy_key: string | null }).legacy_key != null;
    if (planFlow !== target && !planFlowKeyed) mergeFlowInto(planFlow, target, "to");
  }
  if (lineFlow !== target) {
    const prefer = compareArrival(flowArrival(lineFlow), flowArrival(target)) < 0 ? "from" : "to";
    mergeFlowInto(lineFlow, target, prefer);
    // The listing's evidence stays on the plan's flow as history (a line that stays keeps it live).
    if (!opts?.lineStays) keepEvidenceAsHistory(db, "cc_statement_lines", lineId);
  }
  const cat = selLineCategory.get(lineId) as { category_id: number } | undefined;
  if (key != null && cat?.category_id != null) upsertUniqueCat.run(accountId, key, cat.category_id);
  return dropped;
}

const selPlan = selPlanForKey;
type PlanRow = { id: number; flow_id: number; source: string; twin_index: number; purchase_date: string; total_amount: number; currency: string; cuotas_totales: number; merchant: string | null };

/**
 * Folds a sibling plan's flow into the kept plan's, before the sibling is deleted: the flow that
 * answers to the plan's `installment-h:` key (found or made by `ensureFlowForKey`); a plan with no
 * key folds into the kept plan's own flow. The earlier arrival's assignments win.
 */
export function foldSiblingPlanFlow(accountId: number, keptId: number, siblingId: number): void {
  const kept = selPlan.get(keptId, accountId) as PlanRow | undefined;
  const sib = selPlan.get(siblingId, accountId) as PlanRow | undefined;
  if (!kept || !sib) throw new Error(`plans ${keptId} / ${siblingId} are not on account ${accountId}`);
  const key = planExpenseKey(accountId, kept);
  const target = key != null ? (flowIdForKey(key) ?? ensureFlowForKey(key)) : kept.flow_id;
  // The kept plan's own flow (a twin written after its key had a flow) joins the key's.
  const keptFlow = (selPlan.get(keptId, accountId) as PlanRow).flow_id;
  if (keptFlow !== target && (db.prepare(`SELECT legacy_key FROM flows WHERE id = ?`).get(keptFlow) as { legacy_key: string | null }).legacy_key == null) {
    mergeFlowInto(keptFlow, target, "to");
  }
  const sibFlow = (selPlan.get(siblingId, accountId) as PlanRow).flow_id;
  if (sibFlow !== target) {
    const prefer = compareArrival(flowArrival(sibFlow), flowArrival(target)) < 0 ? "from" : "to";
    mergeFlowInto(sibFlow, target, prefer);
  }
  keepEvidenceAsHistory(db, "cc_installment_purchases", siblingId);
}


/**
 * The records that name a plan by its id (a bank prepayment, the feed's provenance row) go with it
 * when the plan is replaced by another of the same purchase. They move to the kept plan when it has
 * none; when both have one, the sibling's cannot move and the caller's write throws (nothing is
 * written), naming both plans.
 */
export function handOverPlanRecords(accountId: number, keptId: number, siblingId: number): void {
  for (const table of ["cc_plan_prepayments", "cc_feed_installment_plans"]) {
    const sib = db.prepare(`SELECT 1 FROM ${table} WHERE purchase_id = ?`).get(siblingId);
    if (!sib) continue;
    if (db.prepare(`SELECT 1 FROM ${table} WHERE purchase_id = ?`).get(keptId)) {
      throw new Error(`account ${accountId}: plans ${keptId} and ${siblingId} both carry a ${table} record; delete the one that is not the real one first`);
    }
    db.prepare(`UPDATE ${table} SET purchase_id = ? WHERE purchase_id = ?`).run(keptId, siblingId);
  }
}

/** Whether a card line's flow carries pieces (`flow_parts`). */
export function cardLineHasPieces(lineId: number): boolean {
  const lineFlow = (selLineFlow.get(lineId) as { flow_id: number | null } | undefined)?.flow_id;
  return lineFlow != null && selFlowHasParts.get(lineFlow) != null;
}

/**
 * The one-shot lines a plan supersedes (the line its purchase was listed as): a plan for each. The
 * lines are the funnel's to delete, and each line's flow folds into its plan's
 * ({@link foldLineFlowOntoPlan}: the purchase arrived when it was first listed, and what was filed
 * on it stays). A line a plan was converted from (the one-shot line on the plan's flow) stays:
 * the plan overlays it.
 */
export function planOneShotLinesSupersededByInstallmentPurchases(accountId: number): CcCrossImportDedupePlan {
  const sourceLineByPlan = sourceLinesOfPlans(accountId);
  const ids: number[] = [];
  const foldOntoPlans: { fromLineId: number; planId: number }[] = [];
  for (const [lineId, purchase] of supersededLinesLessPlanSources(oneShotLinesSupersededByPlans(accountId), sourceLineByPlan)) {
    ids.push(lineId);
    foldOntoPlans.push({ fromLineId: lineId, planId: purchase.id });
  }
  return { removed_line_ids: ids, deleteLineIds: ids, carry: [], foldOntoPlans };
}

/**
 * The superseded lines a plan settles (pure): a plan converted from a line has its line — another
 * line of the same facts is another purchase (identical twins of one day), never this plan's to
 * settle — and the line a plan was converted from stays (the plan overlays it).
 */
export function supersededLinesLessPlanSources<P extends { id: number }>(
  superseded: ReadonlyMap<number, P>,
  sourceLineByPlan: ReadonlyMap<number, number>
): [number, P][] {
  const kept = new Set(sourceLineByPlan.values());
  return [...superseded].filter(([lineId, purchase]) => !kept.has(lineId) && !sourceLineByPlan.has(purchase.id));
}

/**
 * Plan id → the line it was converted from, on the account: the one-shot line on the own flow of a
 * plan not from a statement (a conversion leaves it there; every other path deletes a superseded
 * line). The plan overlays it, nothing deletes it. Once a statement takes the plan over, the line is
 * that statement plan's superseded purchase line, which folds into it (its own flow) and goes, as
 * every superseded line does.
 */
export function sourceLinesOfPlans(accountId: number): Map<number, number> {
  return new Map(
    (
      db
        .prepare(
          `SELECT p.id, MIN(l.id) AS line_id
           FROM cc_installment_purchases p
           JOIN cc_statement_lines l ON l.flow_id = p.flow_id AND l.installment_flag = 0
           WHERE p.account_id = ? AND p.source = 'manual'
           GROUP BY p.id`
        )
        .all(accountId) as { id: number; line_id: number }[]
    ).map((r) => [r.id, r.line_id])
  );
}

/** The one-shot lines of one plan's purchase (a hand-entered plan settling its listed line). */
export function planOneShotLinesForInstallmentPurchase(accountId: number, purchaseId: number): CardLinePlan {
  const purchase = db
    .prepare(
      `SELECT id, purchase_date, total_amount, currency, cuotas_totales, merchant, twin_index
       FROM cc_installment_purchases WHERE id = ? AND account_id = ?`
    )
    .get(purchaseId, accountId) as { id: number } | undefined;
  if (!purchase) return { deleteLineIds: [], carry: [] };
  const lineIds = findOneShotLinesOfPlan(accountId, purchase);
  return { deleteLineIds: lineIds, carry: [], foldOntoPlans: lineIds.map((fromLineId) => ({ fromLineId, planId: purchase.id })) };
}

export function backfillCcCrossImportDedupe(
  apply: (accountId: number, plan: CardLinePlan) => number,
  accountId?: number
): {
  accounts: number;
  removed_total: number;
  by_account: { account_id: number; removed_count: number; removed_line_ids: number[] }[];
} {
  const accountIds =
    accountId != null
      ? [accountId]
      : (
          db
            .prepare(
              `SELECT DISTINCT account_id AS id FROM cc_installment_purchases
               UNION
               SELECT DISTINCT s.account_id AS id FROM cc_statements s`
            )
            .all() as { id: number }[]
        ).map((r) => r.id);

  const by_account: {
    account_id: number;
    removed_count: number;
    removed_line_ids: number[];
  }[] = [];
  let removed_total = 0;
  for (const id of accountIds) {
    const plan = planOneShotLinesSupersededByInstallmentPurchases(id);
    const removed_count = apply(id, plan);
    if (removed_count > 0) {
      by_account.push({ account_id: id, removed_count, removed_line_ids: plan.removed_line_ids });
      removed_total += removed_count;
    }
  }
  return { accounts: accountIds.length, removed_total, by_account };
}

export type CardLineReplacementResult = {
  adoption: CardLineAdoptionResult;
  /** Per-line category overrides copied onto the replacing line. */
  line_categories_copied: number;
  /** Merchant rules added under the replacing line's merchant name. */
  merchant_rules_copied: { account_id: number; from: string; to: string }[];
};

/**
 * Each replaced line's replacement takes over its flow (`adoptReplacingCardLines`), and two things
 * outside the flow follow too (the carry rules, F17): a per-line category override (keyed by line
 * id, so it would cascade away with the deleted line), and a merchant rule. The statement prints the
 * merchant under another name than the paste («FARMACIA CENTRAL (T)» for «FARMACIA CENTRAL» on
 * BCI), so a rule on the pasted name stops applying the day the statement arrives; when no rule
 * reaches the statement's name, the same rule is added under it — which also covers that merchant's
 * later statement lines. Call before deleting the `from` lines.
 */
export function replaceCardLines(pairs: readonly { fromLineId: number; toLineId: number }[]): CardLineReplacementResult | null {
  if (pairs.length === 0) return null;
  const out: CardLineReplacementResult = {
    adoption: adoptReplacingCardLines(pairs),
    line_categories_copied: 0,
    merchant_rules_copied: [],
  };
  const line = db.prepare(
    `SELECT l.id, l.merchant, s.account_id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE l.id = ?`
  );
  const lineCategory = db.prepare(`SELECT category_id FROM cc_expense_line_categories WHERE statement_line_id = ?`);
  const insertLineCategory = db.prepare(`INSERT INTO cc_expense_line_categories (statement_line_id, category_id) VALUES (?, ?)`);
  for (const p of pairs) {
    const from = line.get(p.fromLineId) as { id: number; merchant: string | null; account_id: number };
    const to = line.get(p.toLineId) as { id: number; merchant: string | null; account_id: number };
    const fromLine = lineCategory.get(from.id) as { category_id: number } | undefined;
    if (fromLine && lineCategory.get(to.id) == null) {
      insertLineCategory.run(to.id, fromLine.category_id);
      out.line_categories_copied += 1;
    }
    const copied = carryMerchantRule(to.account_id, from.merchant, to.merchant);
    if (copied) out.merchant_rules_copied.push(copied);
  }
  return out;
}

/**
 * Rules are global and keyed on the vendor: a line now printed under another vendor (a replacing
 * line, a restated or folded one) gets the rule the old name had, when no rule reaches the new name.
 */
export function carryMerchantRule(
  accountId: number,
  fromMerchant: string | null,
  toMerchant: string | null
): { account_id: number; from: string; to: string } | null {
  const fromKey = normalizeCcExpenseMerchantKey(fromMerchant);
  const toKey = normalizeCcExpenseMerchantKey(toMerchant);
  if (!fromKey || !toKey || fromKey === toKey || isGenericTransferMerchantKey(toKey)) return null;
  const fromCategoryId = generalRuleCategoryIdReaching(fromKey);
  if (fromCategoryId == null || hasGeneralRule(toKey)) return null;
  setExpenseCategoryRule(toKey, null, fromCategoryId);
  return { account_id: accountId, from: fromKey, to: toKey };
}
