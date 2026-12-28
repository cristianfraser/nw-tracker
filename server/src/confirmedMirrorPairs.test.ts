import { describe, expect, it } from "vitest";
import { settleAutomaticMirrorPairs } from "./automaticMirrorSettle.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { listAutomaticMirrorPairs, listConfirmedMirrorPairs, undoConfirmedMirrorPair } from "./confirmedMirrorPairs.js";
import { db } from "./db.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { rolledBack } from "./ingestReceiver.js";
import { convertMirrorPairs, MirrorConvertStaleError } from "./movementMirrorConvert.js";
import { listMirrorPairCandidates } from "./movementMirrorPairs.js";

/** Synthetic accounts in 1812, each case in a rolled-back transaction. */
const AMOUNT = 73_219;
let seq = 0;
function account(groupSlug: string): number {
  const key = `import:panel|vitest-confirmed-${++seq}`;
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).pluck().get(groupSlug);
  return Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group, `vitest-confirmed-${seq}`, key, key).lastInsertRowid);
}
type World = { bank: number; savings: number };
const world = (fn: (w: World) => void) => () => {
  try {
    rolledBack(() => {
      clearAggregationCache();
      fn({ bank: account("cash_eqs__cuenta_corriente"), savings: account("cash_eqs__cuenta_ahorro_vivienda") });
    });
  } finally {
    clearAggregationCache();
  }
};
const row = (accountId: number, day: string, amount: number): number =>
  Number(db.prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, ?, 'clp', ?, 'vitest confirmed')`).run(accountId, amount, day).lastInsertRowid);
const confirm = (out: number, inn: number): number => {
  const [made] = convertMirrorPairs([{ out_movement_id: out, in_movement_id: inn }]).converted;
  if (made == null) throw new Error("not converted");
  return made.transfer_movement_id;
};
const listed = (transfer: number) => {
  const pair = listConfirmedMirrorPairs().find((p) => p.transfer_movement_id === transfer);
  if (pair == null) throw new Error(`transfer ${transfer} is not listed`);
  return pair;
};
const daysOf = (accountId: number) => db.prepare(`SELECT occurred_on FROM movements WHERE account_id = ? ORDER BY occurred_on`).pluck().all(accountId);
const transferDays = (w: World) => db.prepare(`SELECT occurred_on FROM movements WHERE from_account_id = ? AND to_account_id = ?`).pluck().all(w.savings, w.bank);

describe("a leg stamped with its month's end", () => {
  it("is offered a credit inside the month before a nearer one of the next, and a person may take either", world((w) => {
    const out = row(w.savings, "1812-02-29", -AMOUNT);
    const [inside, later, after] = [row(w.bank, "1812-02-05", AMOUNT), row(w.bank, "1812-02-20", AMOUNT), row(w.bank, "1812-03-02", AMOUNT)];
    const offer = listMirrorPairCandidates().find((c) => c.out.movement_id === out);
    expect([offer?.in.movement_id, ...(offer?.in_alternatives.map((a) => a.leg.movement_id) ?? [])]).toEqual([later, inside, after]);
    expect(offer?.confidence).toBe("ambiguous");
    confirm(out, after);
    expect(transferDays(w)).toEqual(["1812-03-02"]);
  }));
});

describe("the confirmed list", () => {
  it("reads two transfers of one day in the same order, whichever was filed first", () => {
    const orders = [[1, 2], [2, 1]].map((sizes) => {
      let amounts: number[] = [];
      world((w) => {
        for (const n of sizes) confirm(row(w.savings, "1812-05-04", -AMOUNT * n), row(w.bank, "1812-05-04", AMOUNT * n));
        amounts = listConfirmedMirrorPairs().filter((p) => p.out.account_id === w.savings).map((p) => p.in.amount);
      })();
      return amounts;
    });
    expect(orders[0]).toHaveLength(2);
    expect(orders[1]).toEqual(orders[0]);
  });
});

describe("undoing a pair a person confirmed", () => {
  it("gives both rows back, refuses the pair and drops the link that made it", world((w) => {
    const [out, inn] = [row(w.savings, "1812-02-29", -AMOUNT), row(w.bank, "1812-02-20", AMOUNT)];
    const transfer = confirm(out, inn);
    // A link a person had made between the two, kept by the conversion.
    db.prepare(
      `INSERT INTO movement_mirror_merge_links (transfer_movement_id, portion, piece_seq, account_id, payment_clp, amortization_clp, created_at) VALUES (?, 'gastos', -1, ?, ?, 0, '1812-03-01')`
    ).run(transfer, w.bank, AMOUNT);
    expect(listAutomaticMirrorPairs().some((p) => p.transfer_movement_id === transfer)).toBe(false);
    expect([listed(transfer).out.occurred_on, listed(transfer).in.occurred_on]).toEqual(["1812-02-29", "1812-02-20"]);
    const legs = undoConfirmedMirrorPair(transfer, null);
    expect(legs.transfer_movement_id).toBeNull();
    expect([daysOf(w.savings), daysOf(w.bank), transferDays(w)]).toEqual([["1812-02-29"], ["1812-02-20"], []]);
    const [outFlow, inFlow] = [movementFlowId(legs.out_movement_id), movementFlowId(legs.in_movement_id)];
    expect(db.prepare(`SELECT 1 FROM flow_links WHERE flow_id = ? AND counterpart_flow_id = ?`).get(outFlow, inFlow)).toBeUndefined();
    settleAutomaticMirrorPairs();
    expect(transferDays(w)).toEqual([]);
    expect(listMirrorPairCandidates().some((c) => c.out.movement_id === legs.out_movement_id)).toBe(false);
  }));

  it("pairs the withdrawal with another credit in one step, or changes nothing", world((w) => {
    const [out, wrong, right] = [row(w.savings, "1812-02-29", -AMOUNT), row(w.bank, "1812-03-02", AMOUNT), row(w.bank, "1812-02-20", AMOUNT)];
    const elsewhere = row(w.bank, "1812-06-20", AMOUNT);
    const transfer = confirm(out, wrong);
    expect(listed(transfer).other_inflows.map((l) => l.movement_id)).toEqual([right]);
    expect(() => undoConfirmedMirrorPair(transfer, elsewhere)).toThrow(MirrorConvertStaleError);
    expect(transferDays(w)).toEqual(["1812-03-02"]);
    const redone = undoConfirmedMirrorPair(transfer, right);
    expect(transferDays(w)).toEqual(["1812-02-20"]);
    expect(daysOf(w.bank)).toEqual(["1812-03-02", "1812-06-20"]);
    expect(listed(redone.transfer_movement_id!).in.occurred_on).toBe("1812-02-20");
  }));

  it("is refused for a transfer nobody made from a pair", world((w) => {
    const plain = Number(db.prepare(`INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, occurred_on) VALUES (?, ?, ?, 'clp', '1812-02-20')`).run(w.savings, w.bank, AMOUNT).lastInsertRowid);
    expect(() => undoConfirmedMirrorPair(plain, null)).toThrow(/no transfer a person made/);
  }));
});
