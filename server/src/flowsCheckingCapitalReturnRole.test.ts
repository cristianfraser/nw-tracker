/** Which money leaving an account can explain a bank credit as a capital return. Synthetic accounts in 1812, each case rolled back. */
import { describe, expect, it } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { listCheckingRoleAccountIds } from "./checkingCartolaLoaders.js";
import { db } from "./db.js";
import { buildFlowsCheckingIncomePayload, loadCapitalReturnClaims } from "./flowsCheckingInflows.js";
import { classifyDepositsReconciliation } from "./flowsDepositsReconciliation.js";
import { rolledBack } from "./ingestReceiver.js";
import { insertMovement } from "./movementWrites.js";
import { stateListingFactsOfFixtures } from "./test/dailyListingFacts.js";

const AMOUNT = 76_543;
let seq = 0;

function account(groupSlug: string): number {
  const key = `import:panel|vitest-capital-return-${++seq}`;
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).pluck().get(groupSlug);
  return Number(
    db
      .prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`)
      .run(group, `vitest-capital-return-${seq}`, key, key).lastInsertRowid
  );
}

/** The wallet comes before the fund, so its rows are the first a match would reach. */
const world = (fn: (w: { bank: number; wallet: number; fund: number }) => void) => () => {
  try {
    rolledBack(() => {
      clearAggregationCache();
      const leaf = "cash_eqs__checking_accounts__vitest_capital_return__clp";
      const parent = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__checking_accounts'`).pluck().get();
      db.prepare(`INSERT INTO asset_groups (parent_id, slug, label, sort_order) VALUES (?, ?, 'Vitest wallet', 99)`).run(parent, leaf);
      fn({
        bank: account("cash_eqs__cuenta_corriente"),
        wallet: account(leaf),
        fund: account("brokerage_mutual_funds__fintual_risky_norris"),
      });
    });
  } finally {
    clearAggregationCache();
  }
};

/** A cartola's credit that prints no sender: the text the filter reads as a possible fund wire. */
function credit(accountId: number, day: string): number {
  const note = `import:cartola|${day.slice(0, 7)}|Agustinas|0111111111 Transf.|on:${day}|amt:${AMOUNT}|idx:${++seq}`;
  const id = insertMovement({ accountId, amount: AMOUNT, currency: "clp", occurredOn: day, note });
  stateListingFactsOfFixtures();
  return id;
}
const purchase = (accountId: number, day: string): number =>
  insertMovement({ accountId, amount: -AMOUNT, currency: "clp", occurredOn: day, note: `import:mach-mail|${day} 10:00|Compra en COMERCIO INVENTADO` });
const withdrawal = (accountId: number, day: string): number =>
  insertMovement({ accountId, amount: -AMOUNT, currency: "clp", occurredOn: day, note: "vitest capital return", unitsDelta: -3.5 });

/** «income», or the reason the filter leaves the credit out. */
function verdict(movementId: number): string | null {
  const income = buildFlowsCheckingIncomePayload();
  if (income.lines.some((l) => l.movement_id === movementId)) return "income";
  return income.filtered_lines.find((l) => l.movement_id === movementId)?.filter_reason ?? null;
}
const redemptions = (accountId: number) =>
  classifyDepositsReconciliation().redemptions.filter((r) => r.account_id === accountId).map((r) => r.status);

describe("a bank credit of the same pesos as money that left another account", () => {
  it("stays income when the money left a checking wallet", world(({ bank, wallet }) => {
    expect(listCheckingRoleAccountIds().has(wallet)).toBe(true);
    purchase(wallet, "1812-03-10");
    expect(verdict(credit(bank, "1812-03-12"))).toBe("income");
  }));

  it("is a fund's withdrawal, whatever a wallet spent on the same days", world(({ bank, wallet, fund }) => {
    purchase(wallet, "1812-03-10");
    withdrawal(fund, "1812-03-11");
    const id = credit(bank, "1812-03-12");
    expect(verdict(id)).toBe("net_worth_capital_return");
    expect(loadCapitalReturnClaims().byCredit.get(id)).toMatch(new RegExp(`^${fund}\\|`));
    expect(redemptions(fund)).toEqual(["linked"]);
    expect(redemptions(wallet)).toEqual([]);
  }));

  it("takes one of two withdrawals and leaves the other", world(({ bank, fund }) => {
    withdrawal(fund, "1812-03-10");
    withdrawal(fund, "1812-03-11");
    expect(verdict(credit(bank, "1812-03-12"))).toBe("net_worth_capital_return");
    expect(redemptions(fund).filter((s) => s === "linked")).toHaveLength(1);
  }));

  it("is income when another credit took the only withdrawal", world(({ bank, wallet, fund }) => {
    purchase(wallet, "1812-03-10");
    withdrawal(fund, "1812-03-10");
    const verdicts = [credit(bank, "1812-03-11"), credit(bank, "1812-03-12")].map(verdict);
    expect(verdicts.sort()).toEqual(["income", "net_worth_capital_return"]);
  }));
});
