/**
 * What is filed on two flows before one folds into the other, kept so the fold can be undone (`cards/renamedRelistings.ts`).
 * `mergeFlowInto` keeps one row where both have one; a snapshot of each side is what tells them apart again.
 *
 * Undoing never overrides what was filed since: a row goes back only while it reads as it did, and the row it had replaced
 * returns only to a place that is free. A link, a refund mark or a split removed since is not brought back.
 */
import type { Database } from "better-sqlite3";
import { db } from "../db.js";

type Row = Record<string, string | number | null>;
export type FiledOnFlow = Record<string, Row[]>;

/** `returns`: a row the fold dropped is written again; of the others, only rows still there move. */
const FILED: readonly { table: string; flow: string; returns: boolean }[] = [
  { table: "flow_first_seen", flow: "flow_id", returns: true },
  { table: "flow_categories", flow: "flow_id", returns: true },
  { table: "flow_big_groups", flow: "flow_id", returns: true },
  { table: "flow_notes", flow: "flow_id", returns: true },
  { table: "flow_parts", flow: "flow_id", returns: false },
  { table: "flow_links", flow: "flow_id", returns: false },
  { table: "flow_links", flow: "counterpart_flow_id", returns: false },
  { table: "flow_link_rejections", flow: "flow_id", returns: false },
  { table: "flow_refunds", flow: "flow_id", returns: false },
  { table: "flow_income_overrides", flow: "flow_id", returns: false },
  { table: "card_refund_links", flow: "flow_id", returns: false },
  { table: "card_refund_links", flow: "purchase_flow_id", returns: false },
  { table: "card_payment_receipt_claims", flow: "flow_id", returns: false },
  { table: "cc_facturado_payment_charges", flow: "flow_id", returns: false },
];
const nameOf = (f: (typeof FILED)[number]): string => `${f.table}.${f.flow}`;

/** The rows of a table on a flow, without the column that names it. */
function rowsOn({ table, flow }: { table: string; flow: string }, flowId: number, dbHandle: Database): Row[] {
  return (dbHandle.prepare(`SELECT * FROM ${table} WHERE ${flow} = ?`).all(flowId) as Row[]).map(({ [flow]: _flow, ...rest }) => rest);
}

export function filedOnFlow(flowId: number, dbHandle: Database = db): FiledOnFlow {
  return Object.fromEntries(FILED.flatMap((f) => {
    const rows = rowsOn(f, flowId, dbHandle);
    return rows.length === 0 ? [] : [[nameOf(f), rows]];
  }));
}

/** Whether what a row names is still on file: a category or a big group may have been deleted since. */
function namesWhatExists(table: string, row: Row, dbHandle: Database): boolean {
  if (table === "flow_categories") return row.category_id == null || dbHandle.prepare(`SELECT 1 FROM cc_expense_categories WHERE id = ?`).get(row.category_id) != null;
  if (table === "flow_big_groups") return dbHandle.prepare(`SELECT 1 FROM cc_expense_big_groups WHERE slug = ?`).get(row.group_slug) != null;
  return true;
}

/**
 * Splits what `joined` carries again: `to` gets what was `moved`'s, `joined` what was its own (`kept`). `to` is a flow just
 * opened: what it carries by itself gives way.
 */
export function refileFlows(joined: number, to: number, before: { moved: FiledOnFlow; kept: FiledOnFlow }, dbHandle: Database = db): void {
  for (const f of FILED) {
    const { table, flow, returns } = f;
    const insert = (verb: string, flowId: number, row: Row) => {
      if (!namesWhatExists(table, row, dbHandle)) return;
      const columns = Object.keys(row);
      dbHandle
        .prepare(`${verb} INTO ${table} (${[flow, ...columns].join(", ")}) VALUES (${["?", ...columns.map(() => "?")].join(", ")})`)
        .run(flowId, ...columns.map((c) => row[c] ?? null));
    };
    for (const row of before.moved[nameOf(f)] ?? []) {
      const same = Object.keys(row).map((c) => `${c} IS ?`).join(" AND ");
      const moved = dbHandle.prepare(`UPDATE OR REPLACE ${table} SET ${flow} = ? WHERE ${flow} = ? AND ${same}`).run(to, joined, ...Object.values(row));
      if (moved.changes === 0 && returns) insert("INSERT OR REPLACE", to, row);
    }
    // A purchase on file before the stamps has none, and the one its new line was given says it arrived now.
    if (table === "flow_first_seen" && before.moved[nameOf(f)] == null) dbHandle.prepare(`DELETE FROM flow_first_seen WHERE flow_id = ?`).run(to);
    if (returns) for (const row of before.kept[nameOf(f)] ?? []) insert("INSERT OR IGNORE", joined, row);
  }
}
