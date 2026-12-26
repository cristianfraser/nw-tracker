/** Each peso of a withdrawal taken in cash keeps one meaning, whatever was deposited of it. Synthetic, each run rolled back. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { confirmCashWithdrawal, removeCashDeposit, undoCapitalReturn } from "./capitalReturnAnswers.js";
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
    fc.assert(
      fc.property(pesos, fc.array(fc.record({ amount: pesos, day: fc.constantFrom("2024-04-20", "2024-05-15", "2024-06-20") }), { maxLength: 4 }), fc.nat(), (taken, deposited, pick) => {
        // A deposit of its very pesos is paired without a person, and so may a set of them be.
        const sums = deposited.reduce<number[]>((s, d) => [...s, ...s.map((x) => x + d.amount)], [0]);
        fc.pre(!sums.includes(taken));
        rolledBack(() => {
          const [bank, savings] = [account("cash_eqs__cuenta_corriente"), account("cash_eqs__cuenta_ahorro_vivienda")];
          const figures = () => {
            clearAggregationCache();
            const lines = buildFlowsExpensesPayload("clp").lines.filter((l) => l.account_id === savings);
            const income = buildFlowsCheckingIncomePayload().lines.filter((l) => l.account_id === bank);
            return { expense: lines.reduce((s, l) => s + l.amount.value, 0), income: income.reduce((s, l) => s + l.amount_clp, 0) };
          };
          const residuals = () => {
            clearAggregationCache();
            const by = new Map(unexplainedFlowsByMonth().map((m) => [m.month, Math.round(m.residual)]));
            return ["2024-04", "2024-05", "2024-06"].flatMap((m) => by.get(m) ?? []);
          };
          // The overview states no figure for the first month of a ledger that goes on.
          const listed = (amount: number, occurred_on: string) => {
            const row = { occurred_on, amount_clp: amount, description: "Deposito En Efectivo", document_no: "" };
            return insertBankPesoMovement({ accountId: bank, amount, occurredOn: occurred_on, note: partialMovementNote(row), flowKind: null, listed: dailyListingFacts(row) });
          };
          for (const earlierDay of ["2024-03-10", "2024-06-10"]) listed(1_000, earlierDay);
          const [before, earlier] = [residuals(), figures().income];
          const out = insertSavingsRow({ accountId: savings, amount: -taken, currency: "clp", occurredOn: "2024-05-31", note: "vitest cash property" }, "withdrawal");
          const deposits = deposited.map((d) => ({ id: listed(d.amount, d.day), amount: d.amount }));
          clearAggregationCache();
          const tables = () => ["movements", "flow_links", "flow_cash_withdrawals", "flow_withdrawal_answers", "flow_categories", "flow_parts"].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all());
          const rows = tables();
          const all = deposits.reduce((s, d) => s + d.amount, 0);
          /** The deposits said so far; one is added only while they leave something of the withdrawal. */
          const said: typeof deposits = [];
          const sum = () => said.reduce((s, d) => s + d.amount, 0);
          const holds = () => {
            const shared = Math.min(taken, sum());
            expect(figures()).toEqual({ expense: taken - shared, income: earlier + all - shared });
            expect(residuals()).toEqual(before);
          };
          expect(before).toHaveLength(3);
          if (deposits.length === 0) expect(confirmCashWithdrawal(out, null)).toEqual({ shared_clp: 0 });
          for (const d of deposits) {
            if (sum() >= taken) break;
            said.push(d);
            clearAggregationCache();
            expect(confirmCashWithdrawal(out, d.id)).toEqual({ shared_clp: Math.min(taken, sum()) });
          }
          holds();
          if (said.length > 1) {
            const [gone] = said.splice(pick % said.length, 1);
            expect(removeCashDeposit(out, gone!.id)).toEqual({ shared_clp: Math.min(taken, sum()) });
            holds();
          }
          undoCapitalReturn(out);
          expect(tables()).toEqual(rows);
        });
        clearAggregationCache();
      }),
      // Each run builds the payloads of the whole test person several times.
      {
        // The examples are counted among them.
        numRuns: 9,
        examples: [
          [90_000, [], 0],
          [90_000, [{ amount: 60_000, day: "2024-06-20" }], 0],
          [90_000, [{ amount: 100_000, day: "2024-06-20" }], 0],
          [90_000, [{ amount: 30_000, day: "2024-04-20" }, { amount: 20_000, day: "2024-05-15" }, { amount: 70_000, day: "2024-06-20" }], 1],
        ],
      }
    );
  }, 240_000);
});
