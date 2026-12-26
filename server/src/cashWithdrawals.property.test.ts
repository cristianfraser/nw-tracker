/** Each peso of a withdrawal taken in cash keeps one meaning, whatever was deposited of it. Synthetic, each run rolled back. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { confirmCashWithdrawal, undoCapitalReturn } from "./capitalReturnAnswers.js";
import { db } from "./db.js";
import { buildFlowsCheckingIncomePayload } from "./flowsCheckingInflows.js";
import { buildFlowsExpensesPayload } from "./flowsExpenses.js";
import { unexplainedFlowsByMonth } from "./flowsUnexplained.js";
import { rolledBack } from "./ingestReceiver.js";
import { dailyListingFacts } from "./movementListingFacts.js";
import { insertBankPesoMovement } from "./movementWrites.js";
import { partialMovementNote } from "./partialBankMovement.js";
import { insertSavingsRow } from "./savingsRows.js";

const pesos = fc.integer({ min: 1, max: 5_000_000 });

describe("a withdrawal taken in cash", () => {
  it("is shared, spent and added to the peso, leaves its months explained, and undone leaves no trace", () => {
    const account = (slug: string) => {
      const key = `import:panel|vitest-cash-property-${slug}`;
      const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).pluck().get(slug);
      return Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group, `vitest-cash-property ${slug}`, key, key).lastInsertRowid);
    };
    const residuals = () => {
      clearAggregationCache();
      const by = new Map(unexplainedFlowsByMonth().map((m) => [m.month, Math.round(m.residual)]));
      return ["2024-05", "2024-06"].map((m) => by.get(m) ?? 0);
    };
    const before = residuals();
    fc.assert(
      fc.property(pesos, fc.option(pesos), fc.constantFrom("2024-05-15", "2024-06-20"), (taken, deposited, day) => {
        // A deposit of its very pesos is paired without a person.
        fc.pre(taken !== deposited);
        rolledBack(() => {
          const [bank, savings] = [account("cash_eqs__cuenta_corriente"), account("cash_eqs__cuenta_ahorro_vivienda")];
          const figures = () => {
            clearAggregationCache();
            const lines = buildFlowsExpensesPayload("clp").lines.filter((l) => l.account_id === savings);
            const income = buildFlowsCheckingIncomePayload().lines.filter((l) => l.account_id === bank);
            return { expense: lines.reduce((s, l) => s + l.amount.value, 0), income: income.reduce((s, l) => s + l.amount_clp, 0) };
          };
          const out = insertSavingsRow({ accountId: savings, amount: -taken, currency: "clp", occurredOn: "2024-05-31", note: "vitest cash property" }, "withdrawal");
          const listed = { occurred_on: day, amount_clp: deposited ?? 0, description: "Deposito En Efectivo", document_no: "" };
          const inn = deposited == null ? null : insertBankPesoMovement({ accountId: bank, amount: deposited, occurredOn: day, note: partialMovementNote(listed), flowKind: null, listed: dailyListingFacts(listed) });
          clearAggregationCache();
          const tables = () => ["movements", "flow_links", "flow_cash_withdrawals", "flow_categories"].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all());
          const rows = tables();
          const shared = Math.min(taken, deposited ?? 0);
          expect(confirmCashWithdrawal(out, inn)).toEqual({ shared_clp: shared });
          expect(figures()).toEqual({ expense: taken - shared, income: (deposited ?? 0) - shared });
          expect(residuals()).toEqual(before);
          undoCapitalReturn(out);
          expect(tables()).toEqual(rows);
        });
        clearAggregationCache();
      }),
      // Each run builds the payloads of the whole test person three times.
      { numRuns: 4 }
    );
  });
});
