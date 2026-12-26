/** Which money leaving an account can explain a bank credit as a capital return. Synthetic accounts in 1812, each case rolled back. */
import { describe, expect, it } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { accountWithRoleOptional } from "./accountRoles.js";
import { listCheckingRoleAccountIds } from "./checkingCartolaLoaders.js";
import { db } from "./db.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { buildFlowsCheckingIncomePayload, loadCapitalReturnClaims } from "./flowsCheckingInflows.js";
import { classifyDepositsReconciliation } from "./flowsDepositsReconciliation.js";
import { rolledBack } from "./ingestReceiver.js";
import { upsertCheckingIncomeMovementOverride } from "./flowsCheckingIncomeOverrides.js";
import { insertMovement, promoteSingleLegToTransfer } from "./movementWrites.js";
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
function credit(accountId: number, day: string, text = "0111111111 Transf."): number {
  const note = `import:cartola|${day.slice(0, 7)}|Agustinas|${text}|on:${day}|amt:${AMOUNT}|idx:${++seq}`;
  const id = insertMovement({ accountId, amount: AMOUNT, currency: "clp", occurredOn: day, note });
  stateListingFactsOfFixtures();
  return id;
}
const purchase = (accountId: number, day: string): number =>
  insertMovement({ accountId, amount: -AMOUNT, currency: "clp", occurredOn: day, note: `import:mach-mail|${day} 10:00|Compra en COMERCIO INVENTADO` });
const withdrawal = (accountId: number, day: string, flowKind: string | null = null): number =>
  insertMovement({ accountId, amount: -AMOUNT, currency: "clp", occurredOn: day, note: "vitest capital return", unitsDelta: -3.5, flowKind });
/** The install's Buda wallet, or a new one. */
function budaWallet(): number {
  const existing = accountWithRoleOptional("buda_wallet");
  if (existing != null) return existing;
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'brokerage_crypto__buda_clp'`).pluck().get();
  const key = "import:buda|key=buda_clp";
  return Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, 'Vitest Buda', ?, ?)`).run(group, key, key).lastInsertRowid);
}
function walletRow(accountId: number, day: string, kind: "retiro" | "buy"): number {
  const id = insertMovement({ accountId, amount: -AMOUNT, currency: "clp", occurredOn: day, note: "vitest capital return" });
  db.prepare(`INSERT INTO buda_wallet_movement_kinds (movement_id, kind) VALUES (?, ?)`).run(id, kind);
  return id;
}

/** «income», or the reason the filter leaves the credit out. */
function verdict(movementId: number): string | null {
  const income = buildFlowsCheckingIncomePayload();
  if (income.lines.some((l) => l.movement_id === movementId)) return "income";
  return income.filtered_lines.find((l) => l.movement_id === movementId)?.filter_reason ?? null;
}
const redemptions = (accountId: number) =>
  classifyDepositsReconciliation().redemptions.filter((r) => r.account_id === accountId && r.occurred_on.startsWith("1812")).map((r) => r.status);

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

describe("money whose other side is on file", () => {
  it("is not searched for: a withdrawal stored as a transfer into checking explains no other credit", world(({ bank, fund }) => {
    const id = withdrawal(fund, "1812-03-03");
    promoteSingleLegToTransfer(id, { fromAccountId: fund, toAccountId: bank, note: "vitest capital return", unitsDelta: -3.5, occurredOn: null });
    expect(verdict(credit(bank, "1812-03-09"))).toBe("income");
    expect(loadCapitalReturnClaims().outflowKeys.size).toBe(0);
  }));

  it("is the credit a deposit link names, though another credit is nearer and neither text says a fund", world(({ bank, fund }) => {
    const id = withdrawal(fund, "1812-03-03");
    const own = credit(bank, "1812-04-28", "0222222222 Transf. PERSONA INVENTADA");
    const near = credit(bank, "1812-03-04");
    db.prepare(
      `INSERT INTO flow_links (flow_id, portion, piece_seq, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source)
       VALUES (?, 'gastos', 0, 'funded_deposit', ?, ?, ?, 0, 'manual')`
    ).run(movementFlowId(id), movementFlowId(own), bank, AMOUNT);
    expect([own, near].map(verdict)).toEqual(["net_worth_capital_return", "income"]);
    expect(redemptions(fund)).toEqual(["linked"]);
  }));

  it("is another investment's deposit when the link says so: no bank credit is missing", world(({ bank, fund }) => {
    const id = withdrawal(fund, "1812-03-10");
    const other = account("cash_eqs__fondo_reserva");
    const deposit = insertMovement({ accountId: other, amount: AMOUNT, currency: "clp", occurredOn: "1812-04-20", note: "vitest capital return", unitsDelta: 3.5 });
    db.prepare(
      `INSERT INTO flow_links (flow_id, portion, piece_seq, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source)
       VALUES (?, 'gastos', 0, 'funded_deposit', ?, ?, ?, 0, 'manual')`
    ).run(movementFlowId(id), movementFlowId(deposit), other, AMOUNT);
    expect(verdict(credit(bank, "1812-03-11"))).toBe("income");
    expect(redemptions(fund)).toEqual(["resolved_internal_transfer"]);
  }));

  it("is not a move inside the account: only a withdrawal leaves it", world(({ bank, fund }) => {
    withdrawal(fund, "1812-03-10", "afp_fund_switch");
    const id = credit(bank, "1812-03-11");
    expect(verdict(id)).toBe("income");
    expect(redemptions(fund)).toEqual([]);
    withdrawal(fund, "1812-03-10", "withdrawal");
    expect(verdict(id)).toBe("net_worth_capital_return");
  }));

  it("is not a coin bought with the Buda wallet's pesos", world(({ bank }) => {
    const wallet = budaWallet();
    walletRow(wallet, "1812-03-10", "buy");
    const id = credit(bank, "1812-03-11");
    expect(verdict(id)).toBe("income");
    expect(redemptions(wallet)).toEqual([]);
    walletRow(wallet, "1812-03-10", "retiro");
    expect(verdict(id)).toBe("net_worth_capital_return");
    expect(redemptions(wallet)).toEqual(["linked"]);
  }));
});

describe("one bank credit and the withdrawals of two institutions", () => {
  it("is income, and both withdrawals wait for a person", world(({ bank, fund }) => {
    const wallet = budaWallet();
    withdrawal(fund, "1812-03-10");
    walletRow(wallet, "1812-03-11", "retiro");
    const id = credit(bank, "1812-03-11");
    expect(verdict(id)).toBe("income");
    expect([...redemptions(fund), ...redemptions(wallet)]).toEqual(["unlinked_for_person", "unlinked_for_person"]);
    // A person says the credit is income: nothing waits on it any more.
    upsertCheckingIncomeMovementOverride(id, { force_include: true });
    expect([...redemptions(fund), ...redemptions(wallet)]).not.toContain("unlinked_for_person");
  }));

  it("is the withdrawal of the one its text names", world(({ bank, fund }) => {
    const wallet = budaWallet();
    withdrawal(fund, "1812-03-11");
    walletRow(wallet, "1812-03-05", "retiro");
    expect(verdict(credit(bank, "1812-03-11", "0123456785 Transf. BUDA COM SPA"))).toBe("net_worth_capital_return");
    expect(redemptions(wallet)).toEqual(["linked"]);
    expect(redemptions(fund)).not.toContain("linked");
  }));

  it("is one withdrawal in parts, unless each part is a withdrawal by itself", world(({ bank, fund }) => {
    const double = insertMovement({ accountId: fund, amount: -2 * AMOUNT, currency: "clp", occurredOn: "1812-03-10", note: "vitest capital return", unitsDelta: -7 });
    const parts = [credit(bank, "1812-03-11"), credit(bank, "1812-03-11")];
    const taken = () => parts.map((id) => loadCapitalReturnClaims().byCredit.get(id));
    const whole = `${fund}|flow:${movementFlowId(double)}`;
    expect(taken()).toEqual([whole, whole]);
    withdrawal(fund, "1812-03-10");
    expect(taken()).toEqual([whole, whole]);
    withdrawal(fund, "1812-03-10");
    expect(taken()).not.toContain(whole);
    expect(new Set(taken()).size).toBe(2);
  }));

  it("takes no withdrawal when a person already said what the credit is", world(({ bank, fund }) => {
    withdrawal(fund, "1812-03-10");
    const id = credit(bank, "1812-03-11");
    upsertCheckingIncomeMovementOverride(id, { force_include: true });
    expect(verdict(id)).toBe("income");
    expect(redemptions(fund)).not.toContain("linked");
  }));
});

describe("a savings account dated by month, and credits kept out of income", () => {
  it("pairs a cash deposit of the same calendar month, before or after the row's day", world(({ bank }) => {
    const savings = account("cash_eqs__cuenta_ahorro_vivienda");
    insertMovement({ accountId: savings, amount: -AMOUNT, currency: "clp", occurredOn: "1812-03-31", note: "vitest capital return" });
    expect(verdict(credit(bank, "1812-04-01", "Depósito en Efectivo"))).toBe("income");
    expect(verdict(credit(bank, "1812-03-04", "Depósito en Efectivo"))).toBe("net_worth_capital_return");
    expect(redemptions(savings)).toEqual(["linked"]);
  }));

  it("links the withdrawal of a credit the user keeps out of income, after the credits that would be income", world(({ bank, fund }) => {
    withdrawal(fund, "1812-03-10");
    const aside = credit(bank, "1812-03-10");
    upsertCheckingIncomeMovementOverride(aside, { excluded: true });
    expect(loadCapitalReturnClaims().byCredit.has(aside)).toBe(true);
    expect(redemptions(fund)).toEqual(["linked"]);
    expect(verdict(credit(bank, "1812-03-12"))).toBe("net_worth_capital_return");
    expect(loadCapitalReturnClaims().byCredit.has(aside)).toBe(false);
  }));
});

describe("a wire to a fund the bank sent back", () => {
  it("explains one credit of its pesos, and none once it funded a deposit", world(({ bank, fund }) => {
    const text = "0111111111 Transf a FINTUAL ADMINISTRADORA G";
    const wire = insertMovement({ accountId: bank, amount: -AMOUNT, currency: "clp", occurredOn: "1812-03-10", note: `import:cartola|1812-03|Agustinas|${text}|on:1812-03-10|amt:${-AMOUNT}|idx:${++seq}` });
    const credits = ["1812-03-11", "1812-03-12"].map((day) => credit(bank, day, "ABONO TRANSFERENCIA ELECTRONICA"));
    expect(credits.map(verdict)).toEqual(["net_worth_capital_return", "income"]);
    const deposit = insertMovement({ accountId: fund, amount: AMOUNT, currency: "clp", occurredOn: "1812-03-10", note: "vitest capital return", unitsDelta: 3.5 });
    db.prepare(
      `INSERT INTO flow_links (flow_id, portion, piece_seq, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source)
       VALUES (?, 'gastos', 0, 'funded_deposit', ?, ?, ?, 0, 'manual')`
    ).run(movementFlowId(wire), movementFlowId(deposit), fund, AMOUNT);
    expect(credits.map(verdict)).toEqual(["income", "income"]);
  }));
});
