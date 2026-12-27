import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cancelledInstallmentPurchaseIdsForAccount } from "./ccInstallmentLedgerDb.js";
import { listCcStatementsForAccount } from "./ccStatementsDb.js";
import { db } from "./db.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";

/**
 * The card lookups kept for a transaction's length (`historyOrTransactionMemo`): a write inside the
 * transaction, a savepoint taken back and the transaction's own rollback are each seen by the next read.
 */
describe("card lookups inside a transaction", () => {
  let card: number;
  beforeAll(() => {
    card = createTempCardMaster({ issuer: "santander", last4: "7719", key: "vitest-tx-memos" });
  });
  afterAll(() => deleteTempCardMaster(card));

  const statement = (day: string): number =>
    Number(
      db
        .prepare(`INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, currency) VALUES (?, 'vitest', ?, ?, 'clp')`)
        .run(card, `vitest-tx-${day}.pdf`, day).lastInsertRowid
    );
  const plan = (): number =>
    Number(
      db
        .prepare(
          `INSERT INTO cc_installment_purchases (account_id, card_group, canonical_row_id, purchase_date, total_amount_minor, currency, cuotas_totales, merchant)
           VALUES (?, 'vitest', 'vitest-tx-plan', '2037-01-10', 120000, 'clp', 3, 'VITEST STORE')`
        )
        .run(card).lastInsertRowid
    );
  const nota = (statementId: number) =>
    db
      .prepare(
        `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, dedupe_key)
         VALUES (?, '20/01/2037', 'NOTA DE CREDITO', -120000, 'clp', 0, 'vitest-tx-nota')`
      )
      .run(statementId);
  const days = () => listCcStatementsForAccount(card).map((s) => s.statement_date);
  const cancelled = () => [...cancelledInstallmentPurchaseIdsForAccount(card)];
  const undone = (body: () => void) =>
    expect(() =>
      db.transaction(() => {
        body();
        throw new Error("undo");
      })()
    ).toThrow("undo");

  it("sees a statement, a plan and the credit that annuls it as each is written, and none after the rollback", () => {
    expect([days(), cancelled()]).toEqual([[], []]);
    undone(() => {
      expect([days(), cancelled()]).toEqual([[], []]);
      const id = statement("25/01/2037");
      expect(days()).toEqual(["25/01/2037"]);
      const planId = plan();
      expect(cancelled()).toEqual([]);
      nota(id);
      expect(cancelled()).toEqual([planId]);
      db.prepare(`DELETE FROM cc_statement_lines WHERE statement_id = ?`).run(id);
      expect(cancelled()).toEqual([]);
      nota(id);
      expect(cancelled()).toEqual([planId]);
    });
    expect([days(), cancelled()]).toEqual([[], []]);
    // The next transaction hands the same change-log ids out again.
    undone(() => {
      statement("25/02/2037");
      expect([days(), cancelled()]).toEqual([["25/02/2037"], []]);
    });
  });

  it("forgets what a savepoint taken back had written, by a nested transaction or by hand", () => {
    undone(() => {
      const id = statement("25/01/2037");
      const planId = plan();
      expect(cancelled()).toEqual([]);
      undone(() => {
        nota(id);
        statement("25/02/2037");
        expect([days().length, cancelled()]).toEqual([2, [planId]]);
      });
      expect([days(), cancelled()]).toEqual([["25/01/2037"], []]);
      db.exec("SAVEPOINT vitest_tx_memos");
      nota(id);
      expect(cancelled()).toEqual([planId]);
      db.exec("ROLLBACK TO vitest_tx_memos");
      db.exec("RELEASE vitest_tx_memos");
      expect(cancelled()).toEqual([]);
      // As many log rows as the savepoint took back, saying something else.
      statement("25/03/2037");
      expect(days()).toHaveLength(2);
    });
  });
});
