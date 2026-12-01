/**
 * Migration 388: a hand-made plan's flow answers to its id; statement twins sharing one flow each
 * get their own, with the shared flow's category copied; a shared flow naming one purchase refuses.
 * The hook runs on the test's own card only (the fork's database is shared with other files).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "../db.js";
import { clearAggregationCache } from "../cacheRegistry.js";
import { createTempCardMaster, deleteTempCardMaster } from "../test/tempCardMaster.js";
import { listCcExpenseCategories } from "../ccExpenseCategories.js";
import { runPlanKeysPerPurchase388 } from "./planKeysPerPurchase388.js";

let card = 0;
beforeEach(() => {
  card = createTempCardMaster({ issuer: "santander", last4: "6363", key: "vitest-mig388" });
});
afterEach(() => {
  deleteTempCardMaster(card);
  db.prepare(`DELETE FROM flows WHERE from_account_id = ? OR to_account_id = ?`).run(card, card);
  clearAggregationCache();
});

function plan(canonical: string, source: "manual" | "pdf", twin = 0): number {
  return Number(
    db
      .prepare(
        `INSERT INTO cc_installment_purchases (account_id, card_group, canonical_row_id, purchase_date, total_amount, currency, cuotas_totales, merchant, source, twin_index)
         VALUES (?, 'santander', ?, '2026-05-05', 60000, 'clp', 6, 'VITEST MIG388 SHOP', ?, ?)`
      )
      .run(card, canonical, source, twin).lastInsertRowid
  );
}
const flowOf = (id: number) => (db.prepare(`SELECT flow_id FROM cc_installment_purchases WHERE id = ?`).get(id) as { flow_id: number }).flow_id;
const keyOf = (flow: number) => (db.prepare(`SELECT legacy_key FROM flows WHERE id = ?`).get(flow) as { legacy_key: string | null }).legacy_key;
const identityKey = () => `installment-h:${card}:2026-05-05:6:60000:VITEST MIG388 SHOP`;

/** Twin plans as they were before the migration: one flow, under their shared identity key. */
function sharedTwins(): [number, number] {
  const first = plan("vitest-mig388-t0", "pdf", 0);
  const second = plan("vitest-mig388-t1", "pdf", 1);
  const shared = flowOf(first);
  const own = flowOf(second);
  db.prepare(`UPDATE cc_installment_purchases SET flow_id = ? WHERE id = ?`).run(shared, second);
  db.prepare(`UPDATE flow_evidence SET flow_id = ? WHERE source_table = 'cc_installment_purchases' AND source_row_id = ?`).run(shared, second);
  db.prepare(`DELETE FROM flows WHERE id = ?`).run(own);
  db.prepare(`UPDATE flows SET legacy_key = ? WHERE id = ?`).run(identityKey(), shared);
  return [first, second];
}

describe("migration 388", () => {
  it("keys a hand-made plan's flow by its id", () => {
    const id = plan("vitest-mig388-manual", "manual");
    db.prepare(`UPDATE flows SET legacy_key = ? WHERE id = ?`).run(identityKey(), flowOf(id));

    runPlanKeysPerPurchase388(db, [card], "total_amount");

    expect(keyOf(flowOf(id))).toBe(`installment:${id}`);
  });

  it("gives each later statement twin a flow of its own, with the category copied", () => {
    const [first, second] = sharedTwins();
    const category = (listCcExpenseCategories() as { id: number; slug: string }[]).find((c) => c.slug === "supermarket")!.id;
    db.prepare(`INSERT INTO flow_categories (flow_id, portion, piece_seq, account_id, category_id) VALUES (?, 'gastos', -1, ?, ?)`).run(
      flowOf(first),
      card,
      category
    );

    runPlanKeysPerPurchase388(db, [card], "total_amount");

    expect(flowOf(first)).not.toBe(flowOf(second));
    expect(keyOf(flowOf(first))).toBe(identityKey());
    expect(keyOf(flowOf(second))).toBe(`${identityKey()}#twin:1`);
    for (const id of [first, second]) {
      expect(db.prepare(`SELECT category_id FROM flow_categories WHERE flow_id = ?`).get(flowOf(id))).toEqual({ category_id: category });
    }
  });

  it("refuses a shared twin flow holding a piece, which names one purchase", () => {
    const [first] = sharedTwins();
    const category = (listCcExpenseCategories() as { id: number; slug: string }[]).find((c) => c.slug === "supermarket")!.id;
    db.prepare(`INSERT INTO flow_parts (flow_id, kind, seq, amount, category_id) VALUES (?, 'piece', 1, 1000, ?)`).run(flowOf(first), category);

    expect(() => runPlanKeysPerPurchase388(db, [card], "total_amount")).toThrow(/flow_parts/);
  });
});
