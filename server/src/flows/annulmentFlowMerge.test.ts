import { afterAll, describe, expect, it } from "vitest";
import { db } from "../db.js";
import { mergeFlowInto } from "./flowIdentity.js";
import { getVitestSantanderCcMasterAccountId } from "../test/vitestDbSeed.js";

const flows: number[] = [];
const annulments: number[] = [];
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
  flows.push(id);
  return id;
}
function newAnnulment(flowId: number): number {
  const accountId = getVitestSantanderCcMasterAccountId()!;
  const id = Number(
    db
      .prepare(
        `INSERT INTO cc_annulled_purchases (account_id, currency, amount_minor, merchant, purchase_date, annulled_on, basis, flow_id)
         VALUES (?, 'clp', 1234, 'VITEST ANNUL MERGE', '2037-01-05', '2037-01-06', 'manual', ?)`
      )
      .run(accountId, flowId).lastInsertRowid
  );
  annulments.push(id);
  return id;
}
const flowOf = (id: number) => (db.prepare(`SELECT flow_id AS f FROM cc_annulled_purchases WHERE id = ?`).get(id) as { f: number | null }).f;

afterAll(() => {
  for (const id of annulments) db.prepare(`DELETE FROM cc_annulled_purchases WHERE id = ?`).run(id);
  for (const id of flows) db.prepare(`DELETE FROM flows WHERE id = ?`).run(id);
});

describe("an annulment keeps a flow through flow merges", () => {
  it("mergeFlowInto repoints the annulment onto the surviving flow", () => {
    const from = newFlow();
    const into = newFlow();
    const annul = newAnnulment(from);
    mergeFlowInto(from, into, "to");
    expect(flowOf(annul)).toBe(into);
    expect(db.prepare(`SELECT 1 FROM flows WHERE id = ?`).get(from)).toBeUndefined();
  });

});
