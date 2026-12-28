import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { importCheckingCartola } from "./checkingCartolaImport.js";
import type { ParsedCheckingCartola } from "./checkingCartolaParse.js";
import { insertMovement } from "./movementWrites.js";
import { redateMovementKeepingBankDay } from "./movementBankPostings.js";
import { deleteTempCardMaster } from "./test/tempCardMaster.js";
import { cartolaRowPurchaseKey, movementDescription } from "./bankRowFacts.js";
import { resolveExpenseKey } from "./flows/flowKeyResolve.js";
import { getFlowCategory, putFlowCategory } from "./flows/flowCategories.js";
import { checkingGastosMovementPurchaseKey } from "./flowsCheckingGastos.js";
import { listedFactsOfMovement, restoreMirrorLegListing } from "./movementListingFacts.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const PERIOD = "1803-07";

function createAccount(name: string): number {
  const group = db
    .prepare(
      `SELECT a.asset_group_id AS id FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id
       WHERE g.slug LIKE '%cuenta_corriente%' ORDER BY a.id LIMIT 1`
    )
    .get() as { id: number };
  const key = `import:panel|vitest-bank-row-facts-${name}`;
  return Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group.id, `Vitest · ${name}`, key, key).lastInsertRowid);
}

function cartola(): ParsedCheckingCartola {
  return {
    source_file: "vitest-bank-row-facts.xlsx",
    period_month: PERIOD,
    period_from: "1803-07-01",
    period_to: "1803-07-31",
    saldo_inicial_clp: 1_000_000,
    saldo_final_clp: 1_000_000 - 120_000,
    movements: [{ occurred_on: "1803-07-10", amount_clp: -120_000, branch: "Principal", description: "Pago Tarjeta Credito", document_no: "" }],
    skipped: [],
    notes: [],
  };
}

const category = () => (db.prepare(`SELECT id FROM cc_expense_categories ORDER BY id LIMIT 1`).get() as { id: number }).id;

describe("bank row facts", () => {
  let checking = 0;
  const extra: number[] = [];
  beforeEach(() => {
    checking = createAccount("checking");
  });
  afterEach(() => {
    for (const id of extra.splice(0)) db.prepare(`DELETE FROM movements WHERE id = ?`).run(id);
    db.prepare(`DELETE FROM movement_mirror_merges WHERE out_note LIKE '%VITEST BRF%'`).run();
    deleteTempCardMaster(checking);
  });

  it("a receipt-re-dated cartola row keeps its key: the category still resolves and a new assignment lands on it", () => {
    importCheckingCartola(checking, cartola());
    const row = (db.prepare(`SELECT id FROM movements WHERE account_id = ?`).get(checking) as { id: number }).id;
    const key = checkingGastosMovementPurchaseKey(row);
    expect(key).toBe(`checking-cartola:${checking}:${PERIOD}:1803-07-10:-120000:0`);
    putFlowCategory(checking, key, category(), "replace", "person");
    // A receipt says the payment was made the day before the bank posted it.
    redateMovementKeepingBankDay({ movementId: row, accountId: checking, occurredOn: "1803-07-09", bankPostedOn: "1803-07-10" });
    expect(cartolaRowPurchaseKey(row, checking)).toBe(key);
    expect(resolveExpenseKey(db, key)!.rows).toEqual([{ table: "movements", id: row }]);
    expect(getFlowCategory(checking, key)?.category_id).toBe(category());
    const other = (db.prepare(`SELECT id FROM cc_expense_categories ORDER BY id DESC LIMIT 1`).get() as { id: number }).id;
    putFlowCategory(checking, key, other, "replace", "person");
    expect(getFlowCategory(checking, key)?.category_id).toBe(other);
  });

  it("a movement whose facts do not read fails when it is asked for, not the others", () => {
    const fine = insertMovement({ accountId: checking, amount: -1, currency: "clp", occurredOn: "1803-07-02", note: "VITEST BRF fine", evidence: APP_EVIDENCE });
    const bad = insertMovement({ accountId: checking, amount: -2, currency: "clp", occurredOn: "1803-07-02", note: "VITEST BRF bad", evidence: APP_EVIDENCE });
    db.prepare(`DELETE FROM flow_evidence WHERE source_table = 'movements' AND source_row_id = ?`).run(bad);
    expect(movementDescription(fine)).toBe("VITEST BRF fine");
    expect(() => movementDescription(bad)).toThrow(new RegExp(`movement ${bad}: no evidence`));
  });

  it("a mirror undo restores a cartola leg kept with no position as it was kept", () => {
    const leg = insertMovement({
      accountId: checking,
      amount: -1000,
      currency: "clp",
      occurredOn: "1803-07-06",
      note: "VITEST BRF IN",
      evidence: { kind: "cartola", documentKey: `import:cartola|${PERIOD}|Ag|VITEST BRF IN|on:1803-07-06|amt:-1000` },
    });
    extra.push(leg);
    restoreMirrorLegListing(
      leg,
      { listed_on: "1803-07-06", listed_description: "VITEST BRF IN", listed_document_no: "", listed_period: PERIOD, listed_branch: "Ag", listed_position: null },
      db
    );
    expect(listedFactsOfMovement(leg, db)).toEqual({
      bank_day: "1803-07-06",
      description: "VITEST BRF IN",
      document_no: "",
      period_month: PERIOD,
      branch: "Ag",
      position: null,
    });
    // With no position it has no cartola identity: keyed by its id.
    expect(cartolaRowPurchaseKey(leg, checking)).toBeNull();
  });
});
