/**
 * A purchase a listing dropped and the bank listed again as another row: under the acquirer's or another store's
 * name, or as a purchase in cuotas. No merchant says it is the same one (`ccAnnulmentWriters.ts` settles those), so the
 * purchase would stand beside its re-listing, refunded.
 *
 * What says it is the day and the money: one charge of the same card, currency and amount, dated from the last listing that
 * showed the purchase (`last_listed_on`) to the one that dropped it, and first seen after that last listing
 * (`dropped_after_seq`). The bank dropped it somewhere between those two reads, however far apart they were. One already on
 * file then was listed beside the purchase, so it is another and the annulment is a real one. A re-listing may come days
 * later: its own date is what is held to the drop, not the day it is read. A plan counts by its total.
 *
 * One to one, and only when there is one way (`matching/onlyWay.ts`): otherwise the annulment stands, and while it is recent
 * a condition of the card names the rows. Runs at the end of every write of a listing or a statement, inside it.
 *
 * **Undone by the purchase itself.** What each side had filed is kept (`cc_relisted_purchases`): when the purchase is listed or
 * billed again under its own name beside the row it was joined to, they were two, and each gets back what was its own.
 */
import { addDaysIso, daysBetweenIso, LATE_DOCUMENT_RECENT_DAYS } from "nw-tracker-contracts";
import { raiseConditionOnce, resolveAppMessages } from "../appMessages.js";
import { planExpenseKey } from "../ccCrossImportDedupe.js";
import { resolveCcExpensePurchaseKey } from "../ccExpenseCategories.js";
import { bucketLinePurchaseIso } from "../ccFeedCuotaPurchases.js";
import type { CcRelistedAnnulment } from "../ccAnnulmentWriters.js";
import { deleteAnnulledPurchase, listAnnulledPurchases, type CcAnnulledPurchase } from "../ccAnnulledPurchases.js";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { db } from "../db.js";
import { toMinorIn } from "../displayUnits.js";
import { adoptFlow, rowFlowId } from "../flows/flowAdoption.js";
import { filedOnFlow, refileFlows, type FiledOnFlow } from "../flows/flowFiled.js";
import { compareArrival, flowArrival, maxFirstSeenSeq } from "../flows/flowFirstSeen.js";
import { answerToKeyWhenHolding, flowMergeConflict } from "../flows/mirrorLegFlows.js";
import { pairOnlyWay } from "../matching/onlyWay.js";
import { MATCH_WINDOWS } from "../matching/windows.js";
import { noteCardLineWritten } from "./lineWriteSession.js";
import { listPlansForLineMatching, merchantsMatchForCrossDedupe } from "./purchases.js";

export const cardRelistTieKey = (accountId: number): string => `card-payment-tie:${accountId}:relisted`;
export const CARD_RELIST_TIE_TITLE = "Several charges may be one the bank dropped and listed again";

/** A row that may be the dropped purchase listed again: a one-shot charge, or a plan (its line under it is the same row). */
type Relisting = { flow_id: number; row_id: number; kind: "line" | "statement_line" | "plan"; day: string; amount_minor: number; currency: string; merchant: string | null; plan_key?: string | null };

type LineRow = Omit<Relisting, "kind" | "day"> & { id: number; transaction_date: string | null; posting_date: string | null; source_kind: string };

const selLines = db.prepare<[number]>(
  `SELECT l.id, l.id AS row_id, l.flow_id, l.transaction_date, l.posting_date, l.amount_minor, l.currency, l.merchant, s.source_kind
   FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
   WHERE s.account_id = ? AND l.installment_flag = 0 AND l.amount_minor > 0 AND l.flow_id IS NOT NULL ORDER BY l.id`
);
const selHasParts = db.prepare(`SELECT 1 FROM flow_parts WHERE flow_id = ? LIMIT 1`);
const selDrops = db.prepare(`SELECT id, dropped_after_seq AS seq, last_listed_on FROM cc_annulled_purchases WHERE account_id = ? AND dropped_after_seq IS NOT NULL AND bank_credit = 0 AND flow_id IS NOT NULL`);
const selAccountName = db.prepare(`SELECT name FROM accounts WHERE id = ?`);

type Dropped = CcAnnulledPurchase & { flow_id: number; amount_minor: number; dropped_after_seq: number; dropped_from: string };

function droppedPurchases(accountId: number): Dropped[] {
  const dropOf = new Map((selDrops.all(accountId) as { id: number; seq: number; last_listed_on: string | null }[]).map((r) => [r.id, r]));
  if (dropOf.size === 0) return [];
  return listAnnulledPurchases(accountId).flatMap((a) => {
    const drop = dropOf.get(a.id);
    if (drop == null || a.flow_id == null) return [];
    // With no listing on record that showed it, only the day it was found missing is known.
    return [{ ...a, flow_id: a.flow_id, amount_minor: toMinorIn(a.amount, a.currency), dropped_after_seq: drop.seq, dropped_from: drop.last_listed_on ?? a.annulled_on }];
  });
}

const datedInDrop = (a: Dropped, day: string): boolean => day >= a.dropped_from && day <= a.annulled_on;

function pairRelistings(accountId: number) {
  const dropped = droppedPurchases(accountId);
  if (dropped.length === 0) return { pairs: [], open: [] };
  const inSomeDrop = (day: string) => dropped.some((a) => datedInDrop(a, day));
  const byFlow = new Map<number, Relisting>();
  for (const l of selLines.all(accountId) as LineRow[]) {
    const day = bucketLinePurchaseIso(l);
    if (day != null && inSomeDrop(day)) byFlow.set(l.flow_id, { ...l, day, kind: l.source_kind === "listing_open" ? "line" : "statement_line" });
  }
  // One per purchase: a hand-entered plan and its statement twin are one.
  for (const p of listPlansForLineMatching(accountId)) {
    const flow_id = rowFlowId("cc_installment_purchases", p.id);
    if (flow_id == null || !(byFlow.has(flow_id) || inSomeDrop(p.purchase_date))) continue;
    byFlow.set(flow_id, { flow_id, row_id: p.id, kind: "plan", day: p.purchase_date, amount_minor: toMinorIn(p.total_amount, p.currency), currency: p.currency, merchant: p.merchant, plan_key: planExpenseKey(accountId, p) });
  }
  const rows = [...byFlow.values()].sort((a, b) => a.flow_id - b.flow_id);
  const firstSeen = (flowId: number): number => {
    const arrival = flowArrival(flowId);
    return arrival.kind === "stamped" ? (arrival.stamp.seq ?? 0) : 0;
  };
  const { pairs, open } = pairOnlyWay(dropped, {
    fits: (a) =>
      rows.filter((r) => r.flow_id !== a.flow_id && datedInDrop(a, r.day) && r.currency === a.currency && r.amount_minor === a.amount_minor && firstSeen(r.flow_id) > a.dropped_after_seq),
    compareLefts: (a, b) => a.id - b.id,
    compareRights: (a, b) => a.flow_id - b.flow_id,
    decided: () => false,
  });
  // A plan takes no purchase split into pieces: which piece each cuota pays is a person's. Nor are two that each have
  // their own bill, refund mark or payment one purchase.
  const unplaceable = (p: (typeof pairs)[number]) =>
    (p.right.kind === "plan" && selHasParts.get(p.left.flow_id) != null) || flowMergeConflict(p.left.flow_id, p.right.flow_id) != null;
  return {
    pairs: pairs.filter((p) => !unplaceable(p)),
    open: [...open, ...pairs.filter(unplaceable).map((p) => ({ lefts: [p.left], rights: [p.right] }))],
  };
}

const insJoined = db.prepare(
  `INSERT INTO cc_relisted_purchases (account_id, flow_id, currency, amount_minor, merchant, purchase_date, settled_after_seq, filed_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
);
const selJoined = db.prepare(
  `SELECT id, flow_id, currency, amount_minor, merchant, purchase_date, settled_after_seq, filed_json FROM cc_relisted_purchases WHERE account_id = ? ORDER BY id`
);
const delJoined = db.prepare(`DELETE FROM cc_relisted_purchases WHERE id = ?`);
/** A category the app filed by itself gives way to one a person filed on the other flow, in the same place. */
const dropAutomaticCategories = db.prepare(
  `DELETE FROM flow_categories WHERE flow_id = @preferred AND set_by = 'automatic' AND EXISTS (SELECT 1 FROM flow_categories o
     WHERE o.flow_id = @other AND o.set_by = 'person' AND o.portion = flow_categories.portion AND o.piece_seq = flow_categories.piece_seq)`
);

type Joined = { id: number; flow_id: number; currency: string; amount_minor: number; merchant: string; purchase_date: string; settled_after_seq: number; filed_json: string };

/** Takes apart the joins whose purchase was listed or billed under its own name since; returns how many. */
function undoRelistingsListedAgain(accountId: number): number {
  const joined = selJoined.all(accountId) as Joined[];
  if (joined.length === 0) return 0;
  const lines = (selLines.all(accountId) as LineRow[]).flatMap((l) => {
    const day = bucketLinePurchaseIso(l);
    const arrival = flowArrival(l.flow_id);
    return day == null || arrival.kind !== "stamped" ? [] : [{ ...l, day, seq: arrival.stamp.seq ?? 0 }];
  });
  const near = MATCH_WINDOWS.feed_mirror.daysAfter;
  const { pairs } = pairOnlyWay(joined, {
    fits: (j) =>
      lines.filter(
        (l) =>
          l.flow_id !== j.flow_id && l.seq > j.settled_after_seq && l.currency === j.currency && l.amount_minor === j.amount_minor &&
          Math.abs(daysBetweenIso(j.purchase_date, l.day)) <= near && merchantsMatchForCrossDedupe(j.merchant, l.merchant)
      ),
    compareLefts: (a, b) => a.id - b.id,
    compareRights: (a, b) => a.id - b.id,
    decided: () => false,
  });
  for (const { left: j, right: line } of pairs) {
    // json-ok: this module wrote it (`settleRenamedRelistings`)
    const before = JSON.parse(j.filed_json) as { moved: FiledOnFlow; kept: FiledOnFlow };
    refileFlows(j.flow_id, line.flow_id, before);
    answerToKeyWhenHolding(line.flow_id, resolveCcExpensePurchaseKey(line.row_id), db);
    delJoined.run(j.id);
    console.log(`card account ${accountId}: the purchase of ${j.purchase_date} joined to another row is listed under its own name again, so they are two`);
  }
  return pairs.length;
}

/** The dropped purchases that a row listed since is: each goes, and the row takes its flow. */
export function settleRenamedRelistings(accountId: number): CcRelistedAnnulment[] {
  if (undoRelistingsListedAgain(accountId) > 0) noteCardLineWritten(accountId);
  const { pairs } = pairRelistings(accountId);
  for (const { left: a, right: row } of pairs) {
    const key = row.kind === "plan" ? row.plan_key : resolveCcExpensePurchaseKey(row.row_id);
    if (key == null) throw new Error(`dropped purchase ${a.id}: ${row.kind} ${row.row_id} has no expense key`);
    const prefer = compareArrival(flowArrival(a.flow_id), flowArrival(row.flow_id)) < 0 ? "arriving" : "survivor";
    const filed = JSON.stringify({ moved: filedOnFlow(a.flow_id), kept: filedOnFlow(row.flow_id) });
    const [preferred, other] = prefer === "arriving" ? [a.flow_id, row.flow_id] : [row.flow_id, a.flow_id];
    dropAutomaticCategories.run({ preferred, other });
    adoptFlow({ survivor: row.flow_id, arriving: a.flow_id }, { prefer, key, previousKey: a.purchase_key });
    insJoined.run(accountId, row.flow_id, a.currency, a.amount_minor, a.merchant, a.purchase_date, maxFirstSeenSeq(), filed);
    deleteAnnulledPurchase(a.id);
  }
  if (pairs.length > 0) noteCardLineWritten(accountId);
  reportRelistTies(accountId);
  return pairs.map(({ left: a, right: row }) => ({
    annulled_purchase_id: a.id,
    merchant: a.merchant,
    amount: a.amount,
    currency: a.currency,
    purchase_date: a.purchase_date,
    outcome: row.kind,
    row_id: row.row_id,
    reason: null,
  }));
}

export function reportRelistTies(accountId: number): void {
  const since = addDaysIso(chileCalendarTodayYmd(), -LATE_DOCUMENT_RECENT_DAYS);
  const ties = pairRelistings(accountId).open.filter((g) => g.lefts.some((a) => a.annulled_on >= since));
  if (ties.length === 0) {
    resolveAppMessages(cardRelistTieKey(accountId));
    return;
  }
  const { name } = selAccountName.get(accountId) as { name: string };
  const drop = (a: Dropped) => `«${a.merchant}» of ${a.purchase_date}, dropped on ${a.annulled_on}`;
  const relisted = (r: Relisting) => `«${r.merchant ?? "no name"}» of ${r.day}`;
  raiseConditionOnce(
    cardRelistTieKey(accountId),
    CARD_RELIST_TIE_TITLE,
    `The bank stopped listing a purchase of «${name}» and lists, dated between the last list that showed it and the first without it, charges of the same amount that may be it under another name. The app cannot tell, so it keeps the purchase with its refund beside them. ` +
      `What the card owes is right either way; the purchase and its refund may be shown once too often. The next document that leaves one candidate ends this. If they are different purchases, close it.\n` +
      ties.map((g) => `${g.lefts[0]!.amount} ${g.lefts[0]!.currency.toUpperCase()}: ${g.lefts.map(drop).join("; ")}. Candidates: ${g.rights.map(relisted).join("; ")}.`).join("\n"),
    { facts: ties.flatMap((g) => [...g.lefts.map(drop), ...g.rights.map(relisted)]) }
  );
}
