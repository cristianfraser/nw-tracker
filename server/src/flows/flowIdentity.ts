/**
 * The flow identity at runtime (docs/untangle-flow-identity.md, F9 step 3). Every movement, card
 * line, plan and manual expense points at a flow (`flow_id`, written by the migration 279 triggers
 * for rows written later), and every assignment — category, «Único», note, big group, piece, link,
 * refund mark, income classification — hangs off a flow. During the transition the expense lines
 * still carry their key (`purchase_key`): a flow answers to the key it was born from
 * (`flows.legacy_key`), the readers join on it, and a write names its flow through
 * {@link ensureFlowForKey}. Adoption on arrival (step 4) replaces the key with the stored match.
 */
import type { Database } from "better-sqlite3";
import { db } from "../db.js";
import { expenseKeyParts, resolveExpenseKey, type FlowSourceRow } from "./flowKeyResolve.js";
import { carryFlowFirstSeen, flowArrival, olderArrival, setFlowArrival } from "./flowFirstSeen.js";
import { carryFlowEventTime } from "./flowEventTimes.js";
import { holdsSomethingSql } from "./flowTriggerSpecs.js";

export { expenseKeyParts };

/** A movement's flow (every movement has one: migration 279 and its triggers). */
export function movementFlowId(movementId: number, dbHandle: Database = db): number {
  const row = dbHandle.prepare(`SELECT flow_id FROM movements WHERE id = ?`).get(movementId) as { flow_id: number | null } | undefined;
  if (!row) throw Object.assign(new Error(`movement ${movementId} not found`), { status: 404 });
  if (row.flow_id == null) throw new Error(`movement ${movementId} has no flow`);
  return row.flow_id;
}

/** The flow that carries a key (any portion or piece of it); null when none does yet. */
export function flowIdForKey(key: string, dbHandle: Database = db): number | null {
  const parts = expenseKeyParts(key);
  if (!parts) throw new Error(`not an expense purchase key: «${key}»`);
  const row = dbHandle.prepare(`SELECT id FROM flows WHERE legacy_key = ?`).get(parts.flowKey) as { id: number } | undefined;
  return row?.id ?? null;
}

/**
 * The movement on `accountId` whose flow answers to a key (a cartola row's key names its row through
 * its flow; null when no flow carries the key or none of its rows is on that account).
 */
export function movementIdOnFlowOfKey(key: string, accountId: number, dbHandle: Database = db): number | null {
  const flowId = flowIdForKey(key, dbHandle);
  if (flowId == null) return null;
  const row = dbHandle
    .prepare(`SELECT MIN(id) AS id FROM movements WHERE flow_id = ? AND account_id = ?`)
    .get(flowId, accountId) as { id: number | null };
  return row.id;
}

/**
 * The flow of a row an expense key names. Every such row has one: the insert triggers (migrations
 * 279, 317) write it for movements, card lines, plans and manual expenses, and a key never names a
 * place bill (`expense_entries` with a place), the one row kind that carries none.
 */
function rowFlowId(row: FlowSourceRow, dbHandle: Database): number {
  const r = dbHandle.prepare(`SELECT flow_id FROM ${row.table} WHERE id = ?`).get(row.id) as { flow_id: number | null } | undefined;
  if (r?.flow_id == null) throw new Error(`${row.table} ${row.id} has no flow`);
  return r.flow_id;
}

/**
 * The flow a write names by its key: the flow that carries the key, else the flow of the rows the
 * key names, stamped with it (rows of the same key on flows of their own join the first). Throws
 * when the key names no row: an assignment must hang off something a document records.
 */
export function ensureFlowForKey(key: string, dbHandle: Database = db): number {
  const found = flowIdForKey(key, dbHandle);
  if (found != null) return found;
  const resolved = resolveExpenseKey(dbHandle, key)!;
  if (resolved.rows.length === 0) throw new Error(`no expense carries «${key}»`);
  const keyless = new Map<number, FlowSourceRow[]>();
  for (const row of resolved.rows) {
    const f = rowFlowId(row, dbHandle);
    const isKeyless = (dbHandle.prepare(`SELECT legacy_key FROM flows WHERE id = ?`).get(f) as { legacy_key: string | null })
      .legacy_key == null;
    if (isKeyless) keyless.set(f, [...(keyless.get(f) ?? []), row]);
  }
  const [target, ...others] = [...keyless.keys()].sort((a, b) => a - b);
  if (target == null) {
    // Every row is evidence of a flow keyed otherwise (a cuota line of a plan named by its plan key):
    // the key gets a flow of its own, copied from the first row's.
    const first = resolved.rows[0]!;
    const src = rowFlowId(first, dbHandle);
    const created = Number(
      dbHandle
        .prepare(
          `INSERT INTO flows (kind, from_account_id, to_account_id, from_party_id, to_party_id, occurred_on, amount_minor, currency,
             counter_amount_minor, counter_currency, description, legacy_key)
           SELECT kind, from_account_id, to_account_id, from_party_id, to_party_id, occurred_on, amount_minor, currency,
             counter_amount_minor, counter_currency, description, ? FROM flows WHERE id = ?`
        )
        .run(resolved.flowKey, src).lastInsertRowid
    );
    // The key's flow arrived with the row it copies.
    const arrival = flowArrival(src, dbHandle);
    if (arrival.kind === "stamped") setFlowArrival(created, arrival, dbHandle);
    return created;
  }
  for (const other of others) joinKeylessFlow(other, keyless.get(other)!, target, dbHandle);
  dbHandle.prepare(`UPDATE flows SET legacy_key = ? WHERE id = ?`).run(resolved.flowKey, target);
  return target;
}

/** Moves the rows of a flow without a key onto the flow that answers to their key; the emptied flow goes. */
function joinKeylessFlow(other: number, rows: readonly FlowSourceRow[], target: number, dbHandle: Database): void {
  // The older arrival of the two, read before the rows move (`olderArrival`).
  const arrival = olderArrival(flowArrival(other, dbHandle), flowArrival(target, dbHandle));
  for (const row of rows) repointRow(row, target, dbHandle);
  // A facturado payment charge (migration 297) names the purchase by its flow: it follows it.
  dbHandle.prepare(`UPDATE cc_facturado_payment_charges SET flow_id = ? WHERE flow_id = ?`).run(target, other);
  carryFlowFirstSeen(other, target, dbHandle, arrival);
  carryFlowEventTime(other, target, dbHandle);
  // A refund link on the folded flow follows it (the target's own link stays).
  moveCardRefundLinks(other, target, "to", dbHandle);
  moveAnnulmentFlows(other, target, dbHandle);
  dbHandle.prepare(`DELETE FROM flows WHERE id = ? AND legacy_key IS NULL`).run(other);
}

/**
 * The rows of a flow's key that arrived after the flow got it (a plan's later cuota lines, once a bill
 * paired with the purchase or the user filed it): they join the flow, as they would have had they been
 * on file when the key was written, so the flows do not depend on the order the documents arrive in.
 * A row whose own flow holds something is left on it; a flow with no key has nothing to gather.
 */
export function joinLateRowsToKeyedFlow(flowId: number, dbHandle: Database = db): void {
  const flow = dbHandle.prepare(`SELECT legacy_key FROM flows WHERE id = ?`).get(flowId) as { legacy_key: string | null } | undefined;
  if (!flow) throw new Error(`flow ${flowId}: gone`);
  if (flow.legacy_key == null) return;
  const bare = dbHandle.prepare(`SELECT 1 FROM flows WHERE id = ? AND legacy_key IS NULL AND NOT (${holdsSomethingSql("flows.id")})`);
  const late = new Map<number, FlowSourceRow[]>();
  for (const row of resolveExpenseKey(dbHandle, flow.legacy_key)!.rows) {
    const own = rowFlowId(row, dbHandle);
    if (own !== flowId && bare.get(own) != null) late.set(own, [...(late.get(own) ?? []), row]);
  }
  for (const [own, rows] of late) joinKeylessFlow(own, rows, flowId, dbHandle);
}

/**
 * Refund links follow both their ends from one flow onto another. Of the refund's purchases, the preferred
 * flow's set stays when both flows carry one. A refund that names both flows as its purchases names one
 * after: the parts the person said add up, and a part not said on either leaves the sum not said. A link
 * the move would turn onto itself goes. Every path that folds a flow into another calls it before the fold
 * deletes `from`, or the links cascade away unseen.
 */
function moveCardRefundLinks(from: number, to: number, prefer: "from" | "to", dbHandle: Database): void {
  const run = (sql: string, ...flows: number[]) => dbHandle.prepare(sql).run(...flows);
  run(`DELETE FROM card_refund_links WHERE (flow_id = ? AND purchase_flow_id = ?) OR (flow_id = ? AND purchase_flow_id = ?)`, from, to, to, from);
  const holds = (flow: number) => dbHandle.prepare(`SELECT 1 FROM card_refund_links WHERE flow_id = ?`).get(flow) != null;
  if (holds(from) && holds(to)) run(`DELETE FROM card_refund_links WHERE flow_id = ?`, prefer === "from" ? to : from);
  run(`UPDATE card_refund_links SET flow_id = ? WHERE flow_id = ?`, to, from);
  // SET reads the row as it was, so a NULL part on either side makes the sum NULL (and its currency with it).
  run(
    `UPDATE card_refund_links SET amount_minor = card_refund_links.amount_minor + x.amount_minor,
       currency = CASE WHEN x.amount_minor IS NULL THEN NULL ELSE card_refund_links.currency END,
       created_at = MIN(card_refund_links.created_at, x.created_at)
     FROM card_refund_links x WHERE card_refund_links.purchase_flow_id = ? AND x.purchase_flow_id = ? AND x.flow_id = card_refund_links.flow_id`,
    to,
    from
  );
  run(
    `DELETE FROM card_refund_links WHERE purchase_flow_id = ? AND flow_id IN (SELECT flow_id FROM card_refund_links WHERE purchase_flow_id = ?)`,
    from,
    to
  );
  run(`UPDATE card_refund_links SET purchase_flow_id = ? WHERE purchase_flow_id = ?`, to, from);
}

/**
 * An annulled card purchase (migration 332) holds its flow: when the flow folds into another, the
 * annulment names the survivor, or its `flow_id` would be set to NULL by the delete and the relist
 * settle and the manual undo would throw. Every path that deletes a folded flow calls it first.
 */
function moveAnnulmentFlows(from: number, to: number, dbHandle: Database): void {
  dbHandle.prepare(`UPDATE cc_annulled_purchases SET flow_id = ? WHERE flow_id = ?`).run(to, from);
  // So does a dropped purchase that was joined to the row listed in its place (`cards/renamedRelistings.ts`).
  dbHandle.prepare(`UPDATE cc_relisted_purchases SET flow_id = ? WHERE flow_id = ?`).run(to, from);
}

function repointRow(row: FlowSourceRow, flowId: number, dbHandle: Database): void {
  dbHandle.prepare(`UPDATE ${row.table} SET flow_id = ? WHERE id = ?`).run(flowId, row.id);
  dbHandle.prepare(`UPDATE flow_evidence SET flow_id = ? WHERE source_table = ? AND source_row_id = ?`).run(flowId, row.table, row.id);
}

/**
 * The assignment tables on a flow and what a merge does when both flows carry a row: `prefer` keeps
 * the preferred flow's row, `throw` refuses (two claims on one thing). Each assignment migration adds
 * its table.
 */
type FlowAssignmentTable = { table: string; onConflict: "prefer" | "throw" };
export const FLOW_ASSIGNMENT_TABLES: readonly FlowAssignmentTable[] = [
  { table: "flow_refunds", onConflict: "throw" },
  { table: "flow_income_overrides", onConflict: "throw" },
  { table: "flow_cash_withdrawals", onConflict: "prefer" },
  { table: "flow_withdrawal_answers", onConflict: "prefer" },
];

/**
 * Moves every assignment of flow `from` onto `to`, then deletes `from`; on a conflict the row of
 * the `prefer`red flow stays (or the merge throws, per table).
 */
export function mergeFlowInto(from: number, to: number, prefer: "from" | "to", dbHandle: Database = db): void {
  if (from === to) return;
  // When the purchase first reached the ledger: the older arrival of the two, read before the
  // evidence moves (`olderArrival`).
  const arrival = olderArrival(flowArrival(from, dbHandle), flowArrival(to, dbHandle));
  for (const { table, onConflict } of FLOW_ASSIGNMENT_TABLES) {
    const fromRows = dbHandle.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE flow_id = ?`).get(from) as { c: number };
    if (fromRows.c === 0) continue;
    const cols = (dbHandle.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name);
    const select = cols.map((c) => (c === "flow_id" ? "?" : c)).join(", ");
    if (onConflict === "throw") {
      dbHandle.prepare(`INSERT INTO ${table} (${cols.join(", ")}) SELECT ${select} FROM ${table} WHERE flow_id = ?`).run(to, from);
    } else {
      const verb = prefer === "from" ? "INSERT OR REPLACE" : "INSERT OR IGNORE";
      dbHandle.prepare(`${verb} INTO ${table} (${cols.join(", ")}) SELECT ${select} FROM ${table} WHERE flow_id = ?`).run(to, from);
    }
    dbHandle.prepare(`DELETE FROM ${table} WHERE flow_id = ?`).run(from);
  }
  for (const t of ["movements", "cc_statement_lines", "cc_installment_purchases", "expense_entries", "income_entries"]) {
    dbHandle.prepare(`UPDATE ${t} SET flow_id = ? WHERE flow_id = ?`).run(to, from);
  }
  dbHandle.prepare(`UPDATE flow_evidence SET flow_id = ? WHERE flow_id = ?`).run(to, from);
  // The merged flow's own links move by row (the rowid, their read order, stays): a bill pairs with
  // one purchase, so a survivor already linked to another bill makes the update fail (the one
  // bill-move policy, docs/untangle-flow-identity.md); a refusal the survivor already carries stays.
  dbHandle.prepare(`UPDATE flow_links SET flow_id = ? WHERE flow_id = ?`).run(to, from);
  dbHandle.prepare(`UPDATE OR IGNORE flow_link_rejections SET flow_id = ? WHERE flow_id = ?`).run(to, from);
  // What the contribuciones task did with the payment follows it (a mark the survivor has stays).
  dbHandle.prepare(`UPDATE OR IGNORE flow_contribuciones_marks SET flow_id = ? WHERE flow_id = ?`).run(to, from);
  // The receipt that stands for a card payment follows it (a debit folded into its transfer); two
  // receipts on the two flows claim one payment, and the update fails.
  dbHandle.prepare(`UPDATE card_payment_receipt_claims SET flow_id = ? WHERE flow_id = ?`).run(to, from);
  // A facturado payment charge (migration 297) follows its purchase; two charges of one record on
  // the two flows are one purchase claimed twice, and the update fails.
  dbHandle.prepare(`UPDATE cc_facturado_payment_charges SET flow_id = ? WHERE flow_id = ?`).run(to, from);
  // A declined automatic category (`flow_notes.declines_auto_category`) on either flow's note row
  // of a portion and piece holds on the one that stays.
  dbHandle
    .prepare(
      `UPDATE flow_notes SET declines_auto_category = 1 WHERE flow_id IN (?, ?) AND declines_auto_category = 0
         AND EXISTS (SELECT 1 FROM flow_notes x WHERE x.flow_id IN (?, ?) AND x.portion = flow_notes.portion
           AND x.piece_seq = flow_notes.piece_seq AND x.declines_auto_category = 1)`
    )
    .run(from, to, from, to);
  // A note row that holds only that flag (`notes = ''`) takes the other flow's text on its slot, so
  // the preference below never drops a note for an empty row.
  dbHandle
    .prepare(
      `UPDATE flow_notes SET notes = (SELECT x.notes FROM flow_notes x WHERE x.flow_id IN (?, ?) AND x.flow_id <> flow_notes.flow_id
           AND x.portion = flow_notes.portion AND x.piece_seq = flow_notes.piece_seq AND x.notes <> '')
         WHERE flow_id IN (?, ?) AND notes = '' AND EXISTS (SELECT 1 FROM flow_notes x WHERE x.flow_id IN (?, ?)
           AND x.flow_id <> flow_notes.flow_id AND x.portion = flow_notes.portion AND x.piece_seq = flow_notes.piece_seq AND x.notes <> '')`
    )
    .run(from, to, from, to, from, to);
  // Key-named rows (a category, a big group, a note) on a flow, portion and piece: the preferred
  // flow's row stays.
  for (const table of ["flow_categories", "flow_big_groups", "flow_notes"]) {
    if (prefer === "from") {
      dbHandle
        .prepare(
          `DELETE FROM ${table} WHERE flow_id = ? AND EXISTS (SELECT 1 FROM ${table} x
             WHERE x.flow_id = ? AND x.portion = ${table}.portion AND x.piece_seq = ${table}.piece_seq)`
        )
        .run(to, from);
    }
    dbHandle.prepare(`UPDATE OR IGNORE ${table} SET flow_id = ? WHERE flow_id = ?`).run(to, from);
    dbHandle.prepare(`DELETE FROM ${table} WHERE flow_id = ?`).run(from);
  }
  // Pieces are one set per flow: the preferred flow's set stays.
  const hasParts = (f: number) => dbHandle.prepare(`SELECT 1 FROM flow_parts WHERE flow_id = ?`).get(f) != null;
  if (hasParts(from)) {
    if (prefer === "from") dbHandle.prepare(`DELETE FROM flow_parts WHERE flow_id = ?`).run(to);
    if (!hasParts(to)) {
      const currencyOf = (f: number) => (dbHandle.prepare(`SELECT currency FROM flows WHERE id = ?`).get(f) as { currency: string }).currency;
      // Parts are counted in their flow's currency (migration 438): they move only between flows of one currency.
      if (currencyOf(from) !== currencyOf(to)) {
        throw new Error(`flow ${from} → ${to}: parts counted in ${currencyOf(from)} cannot move to a ${currencyOf(to)} flow`);
      }
      dbHandle.prepare(`UPDATE flow_parts SET flow_id = ? WHERE flow_id = ?`).run(to, from);
    }
    dbHandle.prepare(`DELETE FROM flow_parts WHERE flow_id = ?`).run(from);
  }
  moveCardRefundLinks(from, to, prefer, dbHandle);
  moveAnnulmentFlows(from, to, dbHandle);
  // A link that points at the merged flow (a deposit a purchase funded) points at the survivor.
  dbHandle.prepare(`UPDATE OR IGNORE flow_links SET counterpart_flow_id = ? WHERE counterpart_flow_id = ?`).run(to, from);
  carryFlowFirstSeen(from, to, dbHandle, arrival);
  carryFlowEventTime(from, to, dbHandle);
  dbHandle.prepare(`DELETE FROM flows WHERE id = ?`).run(from);
}

/**
 * A row that replaces another under a new flow (a manual transfer that is the money a bank row
 * listed: `checkingTransferLegReconcile.ts`) takes over its flow: the new row's own flow is merged
 * into the old one (the old flow's assignments win: the user made them), and the old flow answers to
 * the new row's key — the refund mark, the income classification and every key-named assignment
 * follow the flow instead of being dropped with the old row.
 */
export function adoptMovementFlow(fromMovementId: number, toMovementId: number, newKey: string, dbHandle: Database = db): void {
  const flowOf = (id: number) =>
    (dbHandle.prepare(`SELECT flow_id FROM movements WHERE id = ?`).get(id) as { flow_id: number | null } | undefined)?.flow_id ?? null;
  const from = flowOf(fromMovementId);
  const to = flowOf(toMovementId);
  if (from == null || to == null) throw new Error(`movements ${fromMovementId} / ${toMovementId}: no flow`);
  if (from === to) return;
  // The surviving flow is the old row's; a flow already answering to the new key folds into it.
  const parts = expenseKeyParts(newKey);
  if (!parts) throw new Error(`not an expense purchase key: «${newKey}»`);
  const holder = flowIdForKey(parts.flowKey, dbHandle);
  mergeFlowInto(to, from, "to", dbHandle);
  if (holder != null && holder !== from && holder !== to) mergeFlowInto(holder, from, "to", dbHandle);
  dbHandle.prepare(`UPDATE flows SET legacy_key = ? WHERE id = ?`).run(parts.flowKey, from);
}

/**
 * The flow each expense line is (`flow_id` on the Expenses lines, F9 step 3): the flow its key
 * names, else the flow of the row it was built from (a card line, a plan's own line, a checking
 * movement, a manual expense); none for a payslip deduction (no flow in step 3).
 */
export function withExpenseLineFlowIds<
  L extends { source: string; statement_line_id: number; purchase_key: string; installment_purchase_id?: number }
>(lines: readonly L[], dbHandle: Database = db): (L & { flow_id?: number })[] {
  const byKey = new Map(
    (dbHandle.prepare(`SELECT legacy_key AS k, id FROM flows WHERE legacy_key IS NOT NULL`).all() as { k: string; id: number }[]).map(
      (r) => [r.k, r.id]
    )
  );
  const rowFlows = (table: string) =>
    new Map(
      (dbHandle.prepare(`SELECT id, flow_id FROM ${table} WHERE flow_id IS NOT NULL`).all() as { id: number; flow_id: number }[]).map(
        (r) => [r.id, r.flow_id]
      )
    );
  const lines_ = rowFlows("cc_statement_lines");
  const movements = rowFlows("movements");
  const plans = rowFlows("cc_installment_purchases");
  const entries = rowFlows("expense_entries");
  return lines.map((l) => {
    const keyed = byKey.get(expenseKeyParts(l.purchase_key)?.flowKey ?? "");
    let flowId = keyed;
    if (flowId == null) {
      if (l.source === "cc") {
        flowId = l.statement_line_id > 0 ? lines_.get(l.statement_line_id) : plans.get(l.installment_purchase_id ?? -1);
      } else if (l.source === "checking") {
        flowId = movements.get(l.statement_line_id);
      } else if (l.source === "manual") {
        flowId = entries.get(l.statement_line_id);
      }
    }
    return flowId == null ? { ...l } : { ...l, flow_id: flowId };
  });
}
