import type { Database as DatabaseType } from "better-sqlite3";

/**
 * Migration 388 hook: one flow per card purchase in cuotas.
 *
 * 1. A plan not from a statement (`source = 'manual'`) answers to `installment:<id>`: its flow's key
 *    becomes that (from its `installment-h:` identity key, or from no key). A flow such a plan shares
 *    with another plan is refused.
 * 2. Statement plans of identical purchases on one statement (`twin_index` 0, 1, …) that share one
 *    flow under their identity key: the first keeps it; each later twin gets a flow of its own,
 *    answering to `<identity key>#twin:<n>`, with its plan row, the cuota lines paid against it
 *    (`cc_installment_payments`) and their evidence, a copy of the shared flow's whole-purchase
 *    category, note and big group, and its arrival and stated event time. A shared flow holding anything that names one
 *    purchase (pieces, links, refunds, refund links, facturado charges, income overrides) is refused:
 *    the migration cannot tell which twin it belongs to.
 *
 * Pure (no `db` import — the module graph is still initializing); keys are built here, as they were
 * spelled when the migration was written. `onlyAccounts` limits the work to those cards (a test's own
 * fixtures); the migration runs it over every card. `planTotalColumn` names the plan's total as the
 * database holds it: `total_amount_clp` when the migration runs (before 396), `total_amount` for a
 * test running it on a current database.
 */
export function runPlanKeysPerPurchase388(
  dbi: DatabaseType,
  onlyAccounts?: readonly number[],
  planTotalColumn: "total_amount_clp" | "total_amount" = "total_amount_clp"
): void {
  const scope = onlyAccounts == null ? "" : ` AND account_id IN (${onlyAccounts.map(Number).join(",") || "NULL"})`;
  keyHandMadePlansById(dbi, scope);
  splitStatementTwinFlows(dbi, scope, planTotalColumn);
}

const WHOLE_FLOW_PIECE = -1;

function flowKey(dbi: DatabaseType, flowId: number): string | null {
  const row = dbi.prepare(`SELECT legacy_key FROM flows WHERE id = ?`).get(flowId) as { legacy_key: string | null } | undefined;
  if (!row) throw new Error(`migration 388: flow ${flowId} does not exist`);
  return row.legacy_key;
}

function keyHandMadePlansById(dbi: DatabaseType, scope: string): void {
  const plans = dbi
    .prepare(`SELECT id, flow_id FROM cc_installment_purchases WHERE source = 'manual'${scope} ORDER BY id`)
    .all() as { id: number; flow_id: number | null }[];
  for (const plan of plans) {
    if (plan.flow_id == null) throw new Error(`migration 388: plan ${plan.id} has no flow`);
    const sharing = dbi
      .prepare(`SELECT id FROM cc_installment_purchases WHERE flow_id = ? AND id <> ?`)
      .all(plan.flow_id, plan.id) as { id: number }[];
    if (sharing.length > 0) {
      throw new Error(`migration 388: plan ${plan.id} (not from a statement) shares flow ${plan.flow_id} with plans ${sharing.map((p) => p.id).join(", ")}`);
    }
    const key = `installment:${plan.id}`;
    const holder = dbi.prepare(`SELECT id FROM flows WHERE legacy_key = ? AND id <> ?`).get(key, plan.flow_id) as { id: number } | undefined;
    if (holder) throw new Error(`migration 388: flow ${holder.id} already answers to ${key}`);
    const current = flowKey(dbi, plan.flow_id);
    if (current != null && !current.startsWith("installment-h:") && current !== key) {
      throw new Error(`migration 388: plan ${plan.id}'s flow ${plan.flow_id} answers to ${current}`);
    }
    dbi.prepare(`UPDATE flows SET legacy_key = ? WHERE id = ?`).run(key, plan.flow_id);
  }
}

/** Tables whose rows on a flow name one purchase: a shared twin flow holding any cannot be split. */
const ONE_PURCHASE_TABLES: readonly { table: string; column: string }[] = [
  { table: "flow_parts", column: "flow_id" },
  { table: "flow_links", column: "flow_id" },
  { table: "flow_link_rejections", column: "flow_id" },
  { table: "flow_refunds", column: "flow_id" },
  { table: "flow_income_overrides", column: "flow_id" },
  { table: "cc_facturado_payment_charges", column: "flow_id" },
  { table: "card_refund_links", column: "flow_id" },
  { table: "card_refund_links", column: "purchase_flow_id" },
];

function splitStatementTwinFlows(dbi: DatabaseType, scope: string, planTotalColumn: string): void {
  const shared = dbi
    .prepare(
      `SELECT flow_id FROM cc_installment_purchases WHERE flow_id IS NOT NULL${scope} GROUP BY flow_id HAVING COUNT(*) > 1 ORDER BY flow_id`
    )
    .all() as { flow_id: number }[];
  for (const { flow_id: flowId } of shared) {
    const plans = dbi
      .prepare(
        `SELECT id, source, twin_index, account_id, purchase_date, ${planTotalColumn} AS total_amount_clp, cuotas_totales, merchant
         FROM cc_installment_purchases WHERE flow_id = ? ORDER BY twin_index, id`
      )
      .all(flowId) as {
      id: number;
      source: string;
      twin_index: number;
      account_id: number;
      purchase_date: string;
      total_amount_clp: number;
      cuotas_totales: number;
      merchant: string | null;
    }[];
    const first = plans[0]!;
    const twinsOfOnePurchase = plans.every(
      (p, i) =>
        p.source !== "manual" &&
        p.twin_index === i &&
        p.account_id === first.account_id &&
        p.purchase_date === first.purchase_date &&
        p.total_amount_clp === first.total_amount_clp &&
        p.cuotas_totales === first.cuotas_totales &&
        p.merchant === first.merchant
    );
    if (!twinsOfOnePurchase) {
      throw new Error(`migration 388: flow ${flowId} is shared by plans ${plans.map((p) => p.id).join(", ")}, which are not identical statement twins`);
    }
    const key = flowKey(dbi, flowId);
    if (key == null || !key.startsWith("installment-h:") || key.includes("#")) {
      throw new Error(`migration 388: twin flow ${flowId} answers to ${key ?? "no key"}`);
    }
    for (const { table, column } of ONE_PURCHASE_TABLES) {
      const n = (dbi.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${column} = ?`).get(flowId) as { c: number }).c;
      if (n > 0) throw new Error(`migration 388: twin flow ${flowId} has ${n} ${table} row(s); move them to the right twin's plan first`);
    }
    for (const twin of plans.slice(1)) splitTwinOff(dbi, flowId, `${key}#twin:${twin.twin_index}`, twin.id);
  }
}

function splitTwinOff(dbi: DatabaseType, sharedFlow: number, key: string, planId: number): void {
  const own = Number(
    dbi
      .prepare(
        `INSERT INTO flows (kind, from_account_id, to_account_id, from_party_id, to_party_id, occurred_on, amount, currency,
           counter_amount, counter_currency, description, legacy_key)
         SELECT kind, from_account_id, to_account_id, from_party_id, to_party_id, occurred_on, amount, currency,
           counter_amount, counter_currency, description, ? FROM flows WHERE id = ?`
      )
      .run(key, sharedFlow).lastInsertRowid
  );
  const lines = (
    dbi
      .prepare(
        `SELECT DISTINCT l.id FROM cc_statement_lines l
         JOIN cc_installment_payments pay ON pay.parser_row_id = l.parser_row_id
         WHERE l.installment_flag = 1 AND l.flow_id = ? AND pay.purchase_id = ?`
      )
      .all(sharedFlow, planId) as { id: number }[]
  ).map((l) => l.id);
  const moveRow = (table: string, id: number) => {
    dbi.prepare(`UPDATE ${table} SET flow_id = ? WHERE id = ?`).run(own, id);
    dbi.prepare(`UPDATE flow_evidence SET flow_id = ? WHERE source_table = ? AND source_row_id = ?`).run(own, table, id);
  };
  moveRow("cc_installment_purchases", planId);
  for (const id of lines) moveRow("cc_statement_lines", id);
  for (const table of ["flow_categories", "flow_notes", "flow_big_groups"]) {
    const cols = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name);
    const select = cols.map((c) => (c === "flow_id" ? "?" : c)).join(", ");
    dbi
      .prepare(`INSERT INTO ${table} (${cols.join(", ")}) SELECT ${select} FROM ${table} WHERE flow_id = ? AND piece_seq = ?`)
      .run(own, sharedFlow, WHOLE_FLOW_PIECE);
  }
  dbi
    .prepare(
      `INSERT INTO flow_first_seen (flow_id, first_seen_on, first_seen_at, first_seen_seq)
       SELECT ?, first_seen_on, first_seen_at, first_seen_seq FROM flow_first_seen WHERE flow_id = ?`
    )
    .run(own, sharedFlow);
  dbi
    .prepare(
      `INSERT INTO flow_event_times (flow_id, occurred_at, source, source_ref)
       SELECT ?, occurred_at, source, source_ref FROM flow_event_times WHERE flow_id = ?`
    )
    .run(own, sharedFlow);
}
