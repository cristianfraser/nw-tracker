import { afterAll, describe, expect, it } from "vitest";
import { db } from "../db.js";
import { mergeFlowInto } from "./flowIdentity.js";

/** Throwaway flows shaped like an existing one (so every constraint holds), removed in afterAll. */
const created: number[] = [];
function newFlow(): number {
  const id = Number(
    db
      .prepare(
        `INSERT INTO flows (kind, from_account_id, to_account_id, from_party_id, to_party_id, occurred_on, amount_minor, currency)
         SELECT kind, from_account_id, to_account_id, from_party_id, to_party_id, occurred_on, amount_minor, currency
         FROM flows ORDER BY id LIMIT 1`
      )
      .run().lastInsertRowid
  );
  created.push(id);
  return id;
}

const linkOf = (refundFlow: number) =>
  (db.prepare(`SELECT purchase_flow_id AS p FROM card_refund_links WHERE flow_id = ?`).get(refundFlow) as { p: number } | undefined)?.p;

afterAll(() => {
  for (const id of created) db.prepare(`DELETE FROM flows WHERE id = ?`).run(id);
});

describe("card refund links follow flow merges", () => {
  it("moves the refund's end and the purchase's end to the surviving flow", () => {
    const refund = newFlow();
    const purchase = newFlow();
    const survivor = newFlow();
    db.prepare(`INSERT INTO card_refund_links (flow_id, purchase_flow_id) VALUES (?, ?)`).run(refund, purchase);

    mergeFlowInto(purchase, survivor, "to");
    expect(linkOf(refund)).toBe(survivor);

    const refundAgain = newFlow();
    mergeFlowInto(refund, refundAgain, "to");
    expect(linkOf(refund)).toBeUndefined();
    expect(linkOf(refundAgain)).toBe(survivor);
  });

  it("drops a link a merge turns onto itself", () => {
    const refund = newFlow();
    const purchase = newFlow();
    db.prepare(`INSERT INTO card_refund_links (flow_id, purchase_flow_id) VALUES (?, ?)`).run(refund, purchase);
    mergeFlowInto(purchase, refund, "to");
    expect(linkOf(refund)).toBeUndefined();
  });

  const linksOf = (refundFlow: number) =>
    db.prepare(`SELECT purchase_flow_id AS p, amount_minor AS a, currency AS c FROM card_refund_links WHERE flow_id = ? ORDER BY purchase_flow_id`).all(refundFlow);
  const link = (refund: number, purchase: number, amount: number | null) =>
    db.prepare(`INSERT INTO card_refund_links (flow_id, purchase_flow_id, amount_minor, currency) VALUES (?, ?, ?, ?)`).run(refund, purchase, amount, amount == null ? null : "clp");

  it("adds up what a refund pays two purchases that turn out to be one, and leaves it unsaid when either part was", () => {
    for (const [a, b, sum] of [[300, 200, 500], [300, null, null], [null, 200, null], [null, null, null]] as const) {
      const [refund, one, two] = [newFlow(), newFlow(), newFlow()];
      link(refund, one, a);
      link(refund, two, b);
      mergeFlowInto(one, two, "to");
      expect(linksOf(refund)).toEqual([{ p: two, a: sum, c: sum == null ? null : "clp" }]);
    }
  });

  it("keeps the preferred flow's purchases whole when both flows of a refund name some", () => {
    const [older, newer, a, b, c] = [newFlow(), newFlow(), newFlow(), newFlow(), newFlow()];
    link(older, a, 100);
    link(older, b, null);
    link(newer, c, null);
    mergeFlowInto(older, newer, "from");
    expect(linksOf(newer)).toEqual([{ p: a, a: 100, c: "clp" }, { p: b, a: null, c: null }]);
  });
});
